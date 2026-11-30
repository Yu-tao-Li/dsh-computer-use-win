// The pipe between the extension's native host and the server, without a
// browser: the prototype host runs as a child with stdio as the extension's
// native-messaging port. Covers both proofs of the handshake, a program that
// takes the pipe name first and poses as DSH, and a pipe still held by a
// stopping server.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync } from 'node:fs';
import { cp, mkdtemp, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serveExtension } from '../mcp/browser-extension.mjs';
import { compileWithCsc, cscPath } from '../mcp/browser-extension-install.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-extension-pipe-'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (check, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) { const value = check(); if (value) return value; } throw new Error('timed out'); };
const children = [];

// A host folder of its own (config and secret beside the script), as the
// plugin lays it out under LOCALAPPDATA.
async function hostFolder(name, pipe, secret) {
  const folder = path.join(root, `${kind}-${name}`);
  await cp(path.join(repo, 'extension-host'), folder, { recursive: true });
  const secretFile = path.join(folder, 'secret');
  await writeFile(secretFile, secret);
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
function startHost(folder) {
  if (kind === 'exe') copyFileSync(exe, path.join(folder, 'browser-host.exe'));
  const child = kind === 'exe' ? spawn(path.join(folder, 'browser-host.exe'), [], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true })
    : spawn(process.execPath, [path.join(folder, 'host.mjs')], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  children.push(child);
  const received = []; let input = Buffer.alloc(0);
  child.stdout.on('data', chunk => {
    input = Buffer.concat([input, chunk]);
    while (input.length >= 4 && input.length >= 4 + input.readUInt32LE(0)) {
      const size = input.readUInt32LE(0); received.push(JSON.parse(input.subarray(4, 4 + size).toString('utf8'))); input = input.subarray(4 + size);
    }
  });
  const send = message => { const body = Buffer.from(JSON.stringify(message)); const head = Buffer.alloc(4); head.writeUInt32LE(body.length); child.stdin.write(Buffer.concat([head, body])); };
  send({ type: 'extension-hello', id: 'pjibdllmlcihclpkkdagglpoghdnhdoi', product: 'Edg/158.0.0.0' });
  return { child, received, send };
}

try {
for (kind of hosts) {
  // 1. The right secret on both sides: the host says connected, and messages pass both ways.
  {
    const pipe = `\\\\.\\pipe\\wcu-extension-pipe-${randomBytes(6).toString('hex')}`;
    const secret = randomBytes(32);
    const { folder, secretFile } = await hostFolder('good', pipe, secret);
    const browsers = [];
    const server = serveExtension({ pipe, secretFile, onBrowser: browser => browsers.push(browser) });
    const host = startHost(folder);
    await until(() => host.received.some(message => message.type === 'state' && message.state === 'connected'));
    const [browser] = await until(() => browsers.length && browsers);
    assert.equal(browser.hello.extension.id, 'pjibdllmlcihclpkkdagglpoghdnhdoi');
    const lines = []; browser.socket.onmessage = line => lines.push(JSON.parse(line));
    host.send({ id: 1, result: { product: 'Edge' } });
    await until(() => lines.length);
    assert.deepEqual(lines[0], { id: 1, result: { product: 'Edge' } });
    browser.socket.send(JSON.stringify({ id: 2, method: 'Target.getTargets' }));
    await until(() => host.received.some(message => message.id === 2));
    server.close(); host.child.kill();
  }
  // 2. A program that holds the pipe name and does not know the secret gets
  // a hello but cannot pose as DSH: nothing it sends reaches the extension.
  {
    const pipe = `\\\\.\\pipe\\wcu-extension-pipe-${randomBytes(6).toString('hex')}`;
    const { folder } = await hostFolder('squatted', pipe, randomBytes(32));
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
    await sleep(500);
    assert.equal(host.received.some(message => message.state === 'connected'), false, 'The host must not call an impostor connected');
    assert.equal(host.received.some(message => message.id === 9), false, 'Nothing from an impostor reaches the extension');
    impostor.close(); host.child.kill();
  }
  // 3. A host with another secret is turned away.
  {
    const pipe = `\\\\.\\pipe\\wcu-extension-pipe-${randomBytes(6).toString('hex')}`;
    const { secretFile } = await hostFolder('server', pipe, randomBytes(32));
    const { folder } = await hostFolder('stranger', pipe, randomBytes(32));
    const browsers = [];
    const server = serveExtension({ pipe, secretFile, onBrowser: browser => browsers.push(browser) });
    const host = startHost(folder);
    await sleep(1500);
    assert.equal(browsers.length, 0, 'A host without the secret drives nothing');
    assert.equal(host.received.some(message => message.state === 'connected'), false);
    server.close(); host.child.kill();
  }
  // 4. The pipe is still held by a stopping server: the new one takes over
  // once it is free, and the host reconnects to it.
  {
    const pipe = `\\\\.\\pipe\\wcu-extension-pipe-${randomBytes(6).toString('hex')}`;
    const secret = randomBytes(32);
    const { folder, secretFile } = await hostFolder('handover', pipe, secret);
    const old = net.createServer(stream => stream.destroy());
    await new Promise(resolve => old.listen(pipe, resolve));
    const browsers = [];
    const errors = [];
    const server = serveExtension({ pipe, secretFile, retryMs: 200, onBrowser: browser => browsers.push(browser), onError: error => errors.push(error) });
    await sleep(500);
    await new Promise(resolve => old.close(resolve));
    const host = startHost(folder);
    await until(() => browsers.length);
    assert.deepEqual(errors, []);
    server.close(); host.child.kill();
  }
}
  console.log(JSON.stringify({ passed: true, hosts, bothProofs: true, impostorIgnored: true, strangerDenied: true, waitsForPipe: true }));
} finally {
  for (const child of children) child.kill();
}
