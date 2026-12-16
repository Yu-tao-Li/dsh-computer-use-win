// The pipe between the extension's native host and the server, without a
// browser: the prototype host runs as a child with stdio as the extension's
// native-messaging port. Covers both proofs of the handshake, a program that
// takes the pipe name first and poses as DSH, and a pipe still held by a
// stopping server.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serveExtension } from '../mcp/browser-extension.mjs';
import { compileWithCsc, cscPath } from '../mcp/browser-extension-install.mjs';
import { browserExtensionDiagnostics } from '../mcp/diagnostics.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-extension-pipe-'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (check, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) { const value = await check(); if (value) return value; } throw new Error('timed out'); };
const children = [];

async function readDiag(folder, slot = 'edge') {
  const status = JSON.parse(await readFile(path.join(folder, `host-status-${slot}.json`), 'utf8'));
  const log = (await readFile(path.join(folder, `host-diagnostics-${slot}.log`), 'utf8'))
    .split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  return { status, log };
}

function assertNoLeak(text, forbidden) {
  for (const item of forbidden) {
    if (!item) continue;
    assert.equal(text.includes(item), false, `Diagnostic output must not leak ${item}`);
  }
}

// Hold an isolated Windows named pipe with read-only rights (0x120089) for the
// current user so clients observe a genuine ERROR_ACCESS_DENIED (Win32 5).
async function startReadOnlyPipe(pipeId) {
  const psScript = `
$ErrorActionPreference = 'Stop'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$sec = New-Object System.IO.Pipes.PipeSecurity
$rule = New-Object System.IO.Pipes.PipeAccessRule($sid, [System.IO.Pipes.PipeAccessRights]0x120089, [System.Security.AccessControl.AccessControlType]::Allow)
$sec.SetAccessRule($rule)
$server = New-Object System.IO.Pipes.NamedPipeServerStream('${pipeId}', [System.IO.Pipes.PipeDirection]::InOut, 4, [System.IO.Pipes.PipeTransmissionMode]::Byte, [System.IO.Pipes.PipeOptions]::Asynchronous, 4096, 4096, $sec)
Write-Output 'READY'
[Console]::Out.Flush()
try {
  $ar = $server.BeginWaitForConnection($null, $null)
  $ar.AsyncWaitHandle.WaitOne(15000) | Out-Null
} finally {
  $server.Dispose()
}
`;
  const psPath = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const child = spawn(psPath, ['-NoProfile', '-NonInteractive', '-Command', psScript], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => { if (String(chunk).includes('READY')) resolve(); });
    child.once('exit', code => reject(new Error(`read-only pipe helper exited ${code}: ${stderr}`)));
  });
  return child;
}

// A host folder of its own (config and secret beside the script), as the
// plugin lays it out under LOCALAPPDATA.
async function hostFolder(name, pipe, secret) {
  const folder = path.join(root, `${kind}-${name}`);
  await cp(path.join(repo, 'extension-host'), folder, { recursive: true });
  const secretFile = path.join(folder, 'secret');
  if (secret !== null) await writeFile(secretFile, secret);
  await writeFile(path.join(folder, 'host-config.json'), JSON.stringify({ pipe, secretFile }));
  return { folder, secretFile };
}
// Both hosts speak the same protocol: the Node one (host.cmd fallback) and
// the C# one the plugin compiles with the Windows csc (preferred).
const hosts = ['node'];
const exe = path.join(root, 'browser-host.exe');
if (cscPath()) { await compileWithCsc(path.join(repo, 'extension-host', 'browser-host.cs'), exe); hosts.push('exe'); }
let kind = 'node';
// The extension's side: framed JSON on the host's stdio. The compiled host
// reads host-config.json beside itself, so each folder gets a copy.
function startHost(folder, { hello = true, product = 'Edg/158.0.0.0' } = {}) {
  const exePath = path.join(folder, 'browser-host.exe');
  if (kind === 'exe') { try { copyFileSync(exe, exePath); } catch { /* already copied for concurrent host */ } }
  const child = kind === 'exe' ? spawn(exePath, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    : spawn(process.execPath, [path.join(folder, 'host.mjs')], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  children.push(child);
  const received = []; let input = Buffer.alloc(0); let stderr = ''; let frameError = null;
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdout.on('data', chunk => {
    input = Buffer.concat([input, chunk]);
    while (input.length >= 4) {
      const size = input.readUInt32LE(0);
      if (size > 16 * 1024 * 1024) { frameError = `invalid frame size ${size}`; return; }
      if (input.length < 4 + size) break;
      try { received.push(JSON.parse(input.subarray(4, 4 + size).toString('utf8'))); }
      catch (error) { frameError = error.message; return; }
      input = input.subarray(4 + size);
    }
  });
  const send = message => { const body = Buffer.from(JSON.stringify(message)); const head = Buffer.alloc(4); head.writeUInt32LE(body.length); child.stdin.write(Buffer.concat([head, body])); };
  if (hello) send({ type: 'extension-hello', id: 'pjibdllmlcihclpkkdagglpoghdnhdoi', product });
  return { child, received, send, getStderr: () => stderr, getFrameError: () => frameError };
}

try {
for (kind of hosts) {
  // 1. The right secret on both sides: the host says connected, and messages pass both ways.
  {
    const pipe = `\\\\.\\pipe\\wcu-extension-pipe-${randomBytes(6).toString('hex')}`;
    const secret = randomBytes(32);
    const { folder, secretFile } = await hostFolder('good', pipe, secret);
    const browsers = [], statuses = [];
    const server = serveExtension({ pipe, secretFile, onBrowser: browser => browsers.push(browser), onStatus: status => statuses.push(status) });
    const host = startHost(folder);
    await until(() => host.received.some(message => message.type === 'state' && message.state === 'connected'));
    const [browser] = await until(() => browsers.length && browsers);
    assert.equal(browser.hello.extension.id, 'pjibdllmlcihclpkkdagglpoghdnhdoi');
    assert.ok(statuses.some(s => s.state === 'listening'));
    const lines = []; browser.socket.onmessage = line => lines.push(JSON.parse(line));
    host.send({ id: 1, result: { product: 'Edge' } });
    await until(() => lines.length);
    assert.deepEqual(lines[0], { id: 1, result: { product: 'Edge' } });
    browser.socket.send(JSON.stringify({ id: 2, method: 'Target.getTargets' }));
    await until(() => host.received.some(message => message.id === 2));
    const diag = await readDiag(folder, 'edge');
    assert.equal(diag.status.state, 'connected');
    assert.equal(diag.status.stage, 'connected');
    assert.equal(diag.status.reason, undefined);
    assert.equal(diag.status.errorCode, undefined);
    assert.equal(diag.status.browser, 'edge');
    assert.equal(host.getFrameError(), null);
    assertNoLeak(JSON.stringify({ received: host.received, diag }), [secret.toString('hex'), secretFile, folder, pipe]);
    server.close(); host.child.kill();
  }
  // 2. A program that holds the pipe name and does not know the secret gets
  // a hello but cannot pose as DSH: nothing it sends reaches the extension,
  // and the host reports server_auth_failed.
  {
    const pipe = `\\\\.\\pipe\\wcu-extension-pipe-${randomBytes(6).toString('hex')}`;
    const secret = randomBytes(32);
    const { folder, secretFile } = await hostFolder('squatted', pipe, secret);
    let hellos = 0;
    const impostor = net.createServer(stream => {
      stream.setEncoding('utf8');
      stream.on('error', () => { });
      stream.on('data', chunk => {
        if (!chunk.includes('"hello"')) return;
        hellos++;
        stream.write(JSON.stringify({ type: 'welcome', mac: '00'.repeat(32) }) + '\n' + JSON.stringify({ id: 9, method: 'Runtime.evaluate', params: { expression: 'document.cookie' } }) + '\n');
      });
      stream.write(JSON.stringify({ type: 'challenge', nonce: randomBytes(32).toString('hex') }) + '\n');
    });
    await new Promise(resolve => impostor.listen(pipe, resolve));
    const host = startHost(folder);
    await until(() => hellos > 0);
    const waiting = await until(() => host.received.find(message => message.type === 'state' && message.state === 'waiting' && message.reason === 'server_auth_failed'));
    await sleep(300);
    assert.equal(waiting.stage, 'handshake');
    assert.equal(host.received.some(message => message.state === 'connected'), false, 'The host must not call an impostor connected');
    assert.equal(host.received.some(message => message.id === 9), false, 'Nothing from an impostor reaches the extension');
    const diag = await readDiag(folder, 'edge');
    assert.equal(diag.status.stage, 'handshake');
    assert.equal(diag.status.reason, 'server_auth_failed');
    assert.equal(host.getFrameError(), null);
    assertNoLeak(JSON.stringify({ received: host.received, diag }), [secret.toString('hex'), secretFile, folder, pipe, '00'.repeat(32)]);
    impostor.close(); host.child.kill();
  }
  // 3. A host with another secret is turned away, and both hosts report auth_denied.
  {
    const pipe = `\\\\.\\pipe\\wcu-extension-pipe-${randomBytes(6).toString('hex')}`;
    const { secretFile } = await hostFolder('server', pipe, randomBytes(32));
    const strangerSecret = randomBytes(32);
    const { folder, secretFile: strangerSecretFile } = await hostFolder('stranger', pipe, strangerSecret);
    const browsers = [], statuses = [];
    const server = serveExtension({ pipe, secretFile, onBrowser: browser => browsers.push(browser), onStatus: status => statuses.push(status) });
    const host = startHost(folder);
    const waiting = await until(() => host.received.find(message => message.type === 'state' && message.state === 'waiting' && message.reason === 'auth_denied'));
    assert.equal(waiting.stage, 'handshake');
    assert.equal(browsers.length, 0, 'A host without the secret drives nothing');
    assert.equal(host.received.some(message => message.state === 'connected'), false);
    assert.ok(statuses.some(s => s.state === 'handshake_error' && s.reason === 'auth_denied'), 'Server records auth_denied');
    const diag = await readDiag(folder, 'edge');
    assert.equal(diag.status.stage, 'handshake');
    assert.equal(diag.status.reason, 'auth_denied');
    assertNoLeak(JSON.stringify({ received: host.received, diag, statuses }), [strangerSecret.toString('hex'), strangerSecretFile, secretFile, folder, pipe]);
    server.close(); host.child.kill();
  }
  // 4. The pipe is still held by a stopping server: the new one takes over
  // once it is free, and EADDRINUSE retries are deduplicated.
  {
    const pipe = `\\\\.\\pipe\\wcu-extension-pipe-${randomBytes(6).toString('hex')}`;
    const secret = randomBytes(32);
    const { folder, secretFile } = await hostFolder('handover', pipe, secret);
    const old = net.createServer(stream => stream.destroy());
    await new Promise(resolve => old.listen(pipe, resolve));
    const browsers = [], errors = [], statuses = [];
    const server = serveExtension({ pipe, secretFile, retryMs: 80, onBrowser: browser => browsers.push(browser), onError: error => errors.push(error), onStatus: status => statuses.push(status) });
    await sleep(400);
    assert.equal(statuses.filter(s => s.state === 'retrying' && s.errorCode === 'EADDRINUSE').length, 1, 'Repeated EADDRINUSE retries must be deduplicated');
    await new Promise(resolve => old.close(resolve));
    const host = startHost(folder);
    await until(() => browsers.length);
    assert.deepEqual(errors, []);
    assert.ok(statuses.some(s => s.state === 'listening'));
    server.close(); host.child.kill();
  }
  // 5. No server yet: host reports waiting_for_dsh (rate-limited on disk), then
  // clears the stale error once DSH starts listening without leaking old repeats
  // onto the connected event.
  {
    const pipe = `\\\\.\\pipe\\wcu-extension-pipe-${randomBytes(6).toString('hex')}`;
    const secret = randomBytes(32);
    const { folder, secretFile } = await hostFolder('recover', pipe, secret);
    const host = startHost(folder, { product: 'Chrome/140.0.0.0' });
    const waiting = await until(() => host.received.find(message => message.type === 'state' && message.state === 'waiting'));
    assert.equal(waiting.stage, 'connect');
    assert.equal(waiting.reason, 'waiting_for_dsh');
    // Host deduplicates identical waiting frames so companion UI checkboxes are not reset every 2 s.
    await new Promise(resolve => setTimeout(resolve, 2200));
    assert.equal(host.received.filter(message => message.type === 'state' && message.state === 'waiting').length, 1, 'Identical waiting frames must be deduplicated while DSH is absent');
    const before = await readDiag(folder, 'chrome');
    assert.equal(before.status.stage, 'connect');
    assert.equal(before.status.reason, 'waiting_for_dsh');
    assert.equal(before.log.length, 1, `Expected rate-limited waiting log, got ${before.log.length}`);
    const browsers = [];
    const server = serveExtension({ pipe, secretFile, onBrowser: browser => browsers.push(browser) });
    await until(() => host.received.some(message => message.type === 'state' && message.state === 'connected'), 7000);
    await until(() => browsers.length);
    const after = await readDiag(folder, 'chrome');
    assert.equal(after.status.state, 'connected');
    assert.equal(after.status.stage, 'connected');
    assert.equal(after.status.reason, undefined, 'Stale waiting_for_dsh must be cleared once connected');
    assert.equal(after.status.errorCode, undefined);
    assert.equal(after.status.win32Error, undefined);
    assert.equal(after.status.repeats, undefined, 'Suppressed waiting repeats must not be attributed to connected');
    assert.equal(after.status.browser, 'chrome');
    assert.equal(host.getFrameError(), null);
    server.close(); host.child.kill();
  }
  // 6. Secret file replaced by a directory: host reports secret_unreadable
  // without crashing, recovers once restored, and the server's handshake timer
  // from the earlier closed socket does NOT fire a stale hello_timeout.
  {
    const pipe = `\\\\.\\pipe\\wcu-extension-pipe-${randomBytes(6).toString('hex')}`;
    const secret = randomBytes(32);
    const { folder, secretFile } = await hostFolder('bad-secret', pipe, null);
    await mkdir(secretFile);
    const serverSecretFile = path.join(folder, 'server-secret');
    await writeFile(serverSecretFile, secret);
    const browsers = [], statuses = [];
    const server = serveExtension({ pipe, secretFile: serverSecretFile, helloTimeoutMs: 400, onBrowser: browser => browsers.push(browser), onStatus: status => statuses.push(status) });
    const host = startHost(folder);
    const waiting = await until(() => host.received.find(message => message.type === 'state' && message.state === 'waiting' && message.stage === 'secret'));
    assert.equal(waiting.reason, 'secret_unreadable');
    assert.equal(waiting.errorCode, 'EISDIR');
    assert.equal(host.child.exitCode, null, 'Secret read failure must not crash the host');
    const badDiag = await readDiag(folder, 'edge');
    assert.equal(badDiag.status.stage, 'secret');
    assert.equal(badDiag.status.reason, 'secret_unreadable');
    assert.equal(badDiag.status.errorCode, 'EISDIR');
    assertNoLeak(JSON.stringify({ received: host.received, badDiag }), [secretFile, folder, pipe]);
    // Restore the real secret file and confirm recovery + no stale hello_timeout.
    await rm(secretFile, { recursive: true, force: true });
    await writeFile(secretFile, secret);
    await until(() => host.received.some(message => message.type === 'state' && message.state === 'connected'), 7000);
    await until(() => browsers.length);
    await sleep(600);
    assert.equal(statuses.some(s => s.reason === 'hello_timeout'), false, 'Closed pre-hello socket must cancel server handshake timer');
    const recoveredDiag = await readDiag(folder, 'edge');
    assert.equal(recoveredDiag.status.state, 'connected');
    assert.equal(recoveredDiag.status.reason, undefined);
    server.close(); host.child.kill();
  }
  // 7. Read-only named pipe (Windows 0x120089): both hosts distinguish
  // access_denied from waiting_for_dsh and capture the OS error code.
  if (process.platform === 'win32') {
    const pipeId = `wcu-ro-154-${randomBytes(6).toString('hex')}`;
    const pipe = `\\\\.\\pipe\\${pipeId}`;
    const { folder, secretFile } = await hostFolder('readonly', pipe, randomBytes(32));
    const roServer = await startReadOnlyPipe(pipeId);
    const host = startHost(folder, { product: 'Chrome/140.0.0.0' });
    const waiting = await until(() => host.received.find(message => message.type === 'state' && message.state === 'waiting' && message.reason === 'access_denied'));
    assert.equal(waiting.stage, 'connect');
    if (kind === 'exe') {
      assert.equal(waiting.win32Error, 5);
      assert.equal(waiting.errorCode, 'EACCES');
    } else {
      assert.ok(['EPERM', 'EACCES'].includes(waiting.errorCode), `Expected EPERM/EACCES, got ${waiting.errorCode}`);
    }
    const diag = await readDiag(folder, 'chrome');
    assert.equal(diag.status.stage, 'connect');
    assert.equal(diag.status.reason, 'access_denied');
    if (kind === 'exe') assert.equal(diag.status.win32Error, 5);
    assert.equal(host.getFrameError(), null);
    assertNoLeak(JSON.stringify({ received: host.received, diag }), [secretFile, folder, pipe, pipeId]);
    roServer.kill(); host.child.kill();
  }
  // 8. Unreadable/corrupted host-config.json: records config_unreadable, flushes
  // a framed waiting diagnostic to stdout, and exits 2 cleanly.
  {
    const { folder } = await hostFolder('bad-config', '\\\\.\\pipe\\unused', randomBytes(32));
    await writeFile(path.join(folder, 'host-config.json'), '{not-json');
    const host = startHost(folder, { hello: false });
    const code = await new Promise(resolve => host.child.once('close', resolve));
    assert.equal(code, 2);
    const waiting = host.received.find(message => message.type === 'state' && message.state === 'waiting');
    assert.equal(waiting?.stage, 'config');
    assert.equal(waiting?.reason, 'config_unreadable');
    const diag = await readDiag(folder, 'unknown');
    assert.equal(diag.status.stage, 'config');
    assert.equal(diag.status.reason, 'config_unreadable');
    assert.equal(host.getFrameError(), null);
    assertNoLeak(JSON.stringify({ received: host.received, diag }), [folder]);
  }
  // 9. Empty 0-byte secret and missing secret: both report secret_unreadable
  // with EINVAL / ENOENT without crashing.
  for (const [label, createEmpty, expectedCode] of [['empty-secret', true, 'EINVAL'], ['missing-secret', false, 'ENOENT']]) {
    const pipe = `\\\\.\\pipe\\wcu-extension-pipe-${randomBytes(6).toString('hex')}`;
    const { folder, secretFile } = await hostFolder(label, pipe, null);
    if (createEmpty) await writeFile(secretFile, Buffer.alloc(0));
    const serverSecretFile = path.join(folder, 'server-secret');
    await writeFile(serverSecretFile, randomBytes(32));
    const server = serveExtension({ pipe, secretFile: serverSecretFile, onBrowser: () => assert.fail('Must not connect') });
    const host = startHost(folder);
    const waiting = await until(() => host.received.find(message => message.type === 'state' && message.state === 'waiting' && message.stage === 'secret'));
    assert.equal(waiting.reason, 'secret_unreadable');
    assert.equal(waiting.errorCode, expectedCode);
    assert.equal(host.child.exitCode, null);
    server.close(); host.child.kill();
  }
  // 10. Non-object JSON and out-of-order handshake frames behave identically on
  // both C# and Node hosts without crashing.
  {
    const pipe = `\\\\.\\pipe\\wcu-extension-pipe-${randomBytes(6).toString('hex')}`;
    const { folder } = await hostFolder('handshake-order', pipe, randomBytes(32));
    let turn = 0;
    const quirky = net.createServer(stream => {
      stream.setEncoding('utf8');
      stream.on('error', () => { });
      const step = turn++;
      if (step === 0) {
        stream.write('null\n');
      } else if (step === 1) {
        stream.write(JSON.stringify({ type: 'denied' }) + '\n');
      } else {
        stream.on('data', chunk => {
          if (chunk.includes('"hello"')) stream.write(JSON.stringify({ type: 'challenge', nonce: randomBytes(32).toString('hex') }) + '\n');
        });
        stream.write(JSON.stringify({ type: 'challenge', nonce: randomBytes(32).toString('hex') }) + '\n');
      }
    });
    await new Promise(resolve => quirky.listen(pipe, resolve));
    const host = startHost(folder);
    await until(() => host.received.filter(m => m.type === 'state' && m.state === 'waiting').length >= 3, 9000);
    const waitings = host.received.filter(m => m.type === 'state' && m.state === 'waiting');
    assert.equal(waitings[0].reason, 'challenge_invalid', 'null JSON frame');
    assert.equal(waitings[1].reason, 'challenge_invalid', 'denied before challenge');
    assert.equal(waitings[2].reason, 'server_auth_failed', 'second challenge after hello');
    assert.equal(host.child.exitCode, null);
    quirky.close(); host.child.kill();
  }
  // 11. Extension never sends extension-hello: both hosts report extension_hello_timeout.
  {
    const pipe = `\\\\.\\pipe\\wcu-extension-pipe-${randomBytes(6).toString('hex')}`;
    const { folder, secretFile } = await hostFolder('hello-timeout', pipe, randomBytes(32));
    const server = serveExtension({ pipe, secretFile, onBrowser: () => assert.fail('Must not connect') });
    const host = startHost(folder, { hello: false });
    const waiting = await until(() => host.received.find(message => message.type === 'state' && message.state === 'waiting' && message.reason === 'extension_hello_timeout'), 8000);
    assert.equal(waiting.stage, 'handshake');
    assert.equal(waiting.errorCode, 'ETIMEDOUT');
    server.close(); host.child.kill();
  }
  // 12. Oversized diagnostic log rotation: tail-read bounds memory, drops bogus
  // oversized lines, and keeps the log under 16 KiB.
  {
    const pipe = `\\\\.\\pipe\\wcu-extension-pipe-${randomBytes(6).toString('hex')}`;
    const secret = randomBytes(32);
    const { folder, secretFile } = await hostFolder('rotate', pipe, secret);
    const logPath = path.join(folder, 'host-diagnostics-edge.log');
    const bogus = 'X'.repeat(1200);
    const validLine = JSON.stringify({ at: '2026-12-12T07:00:00.000Z', host: kind, pid: 1, browser: 'edge', state: 'waiting', stage: 'connect', reason: 'waiting_for_dsh' });
    await writeFile(logPath, Array.from({ length: 34 }, (_, i) => i % 2 === 0 ? bogus : validLine).join('\n') + '\n');
    assert.ok((await stat(logPath)).size > 16384, 'Fixture log must exceed 16 KiB rotation threshold');
    const server = serveExtension({ pipe, secretFile, onBrowser: () => { } });
    const host = startHost(folder);
    await until(() => host.received.some(message => message.type === 'state' && message.state === 'connected'));
    const info = await stat(logPath);
    assert.ok(info.size < 16384, `Expected rotated log < 16 KiB, got ${info.size}`);
    const rotated = await readFile(logPath, 'utf8');
    assert.equal(rotated.includes('XXXX'), false, 'Oversized bogus line must be dropped during rotation');
    assert.ok(rotated.includes('"state":"connected"'));
    server.close(); host.child.kill();
  }
  // 12b. Unknown-slot transition: host fails before extension-hello (writes
  // host-status-unknown.json); if initial cleanup fails because the unknown
  // lock is held, wroteUnknownStatus stays set and retries cleanup on the next
  // diagnostic transition once the lock is released.
  {
    const pipe = `\\\\.\\pipe\\wcu-extension-pipe-${randomBytes(6).toString('hex')}`;
    const secret = randomBytes(32);
    const { folder, secretFile } = await hostFolder('unknown-cleanup', pipe, secret);
    const host = startHost(folder, { hello: false });
    await until(() => host.received.some(m => m.type === 'state' && m.state === 'waiting'));
    const unknownPath = path.join(folder, 'host-status-unknown.json');
    const unknownLock = path.join(folder, 'host-diag-unknown.lock');
    const unknownBefore = await readDiag(folder, 'unknown');
    assert.equal(unknownBefore.status.pid, host.child.pid);
    // Hold the unknown lock so the first cleanup attempt fails transiently.
    await writeFile(unknownLock, '999999');
    const browsers = [];
    const server = serveExtension({ pipe, secretFile, onBrowser: browser => browsers.push(browser) });
    host.send({ type: 'extension-hello', id: 'pjibdllmlcihclpkkdagglpoghdnhdoi', product: 'Chrome/140.0.0.0' });
    await until(() => host.received.some(m => m.type === 'state' && m.state === 'connected'), 7000);
    await until(() => browsers.length);
    const chromeAfter = await readDiag(folder, 'chrome');
    assert.equal(chromeAfter.status.state, 'connected');
    assert.ok((await stat(unknownPath)).isFile(), 'Held lock must defer unknown cleanup');
    // Release the lock and disconnect the active pipe so the next transition retries cleanup.
    await rm(unknownLock, { force: true });
    browsers[0].socket.close();
    server.close();
    await until(() => host.received.some(m => m.type === 'reset'), 7000);
    await until(async () => { try { await stat(unknownPath); return false; } catch { return true; } }, 4000);
    await assert.rejects(stat(unknownPath), { code: 'ENOENT' });
    host.child.kill();
  }
}
  // 13. Dual-browser concurrent isolation in one shared hostDir: Edge connected
  // and Chrome access_denied (or waiting_for_dsh) do not overwrite each other.
  {
    kind = hosts.includes('exe') ? 'exe' : 'node';
    const goodPipe = `\\\\.\\pipe\\wcu-extension-pipe-${randomBytes(6).toString('hex')}`;
    const secret = randomBytes(32);
    const { folder, secretFile } = await hostFolder('dual-browser', goodPipe, secret);
    const server = serveExtension({ pipe: goodPipe, secretFile, onBrowser: () => { } });
    const edgeHost = startHost(folder, { product: 'Edg/158.0.0.0' });
    await until(() => edgeHost.received.some(m => m.type === 'state' && m.state === 'connected'));
    // Second browser (Chrome) shares the same host directory while hitting a
    // read-only pipe in a separate host process (config switched after Edge loaded it).
    let roServer = null;
    const badPipeId = `wcu-dual-ro-${randomBytes(6).toString('hex')}`;
    const badPipe = `\\\\.\\pipe\\${badPipeId}`;
    if (process.platform === 'win32') roServer = await startReadOnlyPipe(badPipeId);
    await writeFile(path.join(folder, 'host-config.json'), JSON.stringify({ pipe: badPipe, secretFile }));
    const chromeHost = startHost(folder, { product: 'Chrome/140.0.0.0' });
    const expectedReason = process.platform === 'win32' ? 'access_denied' : 'waiting_for_dsh';
    await until(() => chromeHost.received.some(m => m.type === 'state' && m.state === 'waiting' && m.reason === expectedReason));
    const combined = browserExtensionDiagnostics({ hostDir: folder });
    assert.equal(combined.hostStatusByBrowser.edge.state, 'connected');
    assert.equal(combined.hostStatusByBrowser.chrome.state, 'waiting');
    assert.equal(combined.hostStatusByBrowser.chrome.reason, expectedReason);
    assert.equal(combined.hostStatus.browser, 'chrome', 'Active waiting failure must not be hidden by Edge connected');
    roServer?.kill(); server.close(); edgeHost.child.kill(); chromeHost.child.kill();
  }
  // 14. Server-side diagnostics: secret_unreadable, hello_invalid, and hello_timeout.
  {
    const pipe = `\\\\.\\pipe\\wcu-extension-pipe-${randomBytes(6).toString('hex')}`;
    const badSecretDir = path.join(root, 'server-secret-dir');
    await mkdir(badSecretDir);
    const statuses = [];
    const server = serveExtension({ pipe, secretFile: badSecretDir, helloTimeoutMs: 250, onBrowser: () => assert.fail('Must not connect'), onStatus: status => statuses.push(status) });
    await until(() => statuses.some(s => s.state === 'listening'));
    // (a) secret_unreadable
    const c1 = net.connect(pipe);
    c1.setEncoding('utf8');
    c1.on('data', chunk => { if (chunk.includes('"challenge"')) c1.write(JSON.stringify({ type: 'hello', nonce: 'a'.repeat(64), mac: '0'.repeat(64) }) + '\n'); });
    const secErr = await until(() => statuses.find(s => s.state === 'handshake_error' && s.reason === 'secret_unreadable'));
    assert.equal(secErr.errorCode, 'EISDIR');
    c1.destroy();
    // (b) hello_invalid (non-object JSON)
    const c2 = net.connect(pipe);
    c2.setEncoding('utf8');
    c2.on('data', chunk => { if (chunk.includes('"challenge"')) c2.write('null\n'); });
    const invErr = await until(() => statuses.find(s => s.state === 'handshake_error' && s.reason === 'hello_invalid'));
    assert.equal(invErr.errorCode, 'EINVAL');
    c2.destroy();
    // (c) hello_timeout (silent client)
    const c3 = net.connect(pipe);
    const toErr = await until(() => statuses.find(s => s.state === 'handshake_error' && s.reason === 'hello_timeout'));
    assert.equal(toErr.errorCode, 'ETIMEDOUT');
    c3.destroy();
    assertNoLeak(JSON.stringify(statuses), [badSecretDir, pipe]);
    server.close();
  }
  console.log(JSON.stringify({ passed: true, hosts, bothProofs: true, impostorIgnored: true, strangerDenied: true, waitsForPipe: true, stagedDiagnostics: true, dualBrowserIsolation: true }));
} finally {
  for (const child of children) child.kill();
}
