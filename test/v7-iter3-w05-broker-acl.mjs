// Iteration 3 Wave-3A (Iter3-W05) verification suite:
//   1. [B11 P0-1] Named-Pipe failover race protection (secondaryOnly + no black-hole Primary)
//   2. [B11 P0-2] Production borrowedTabsBySession isolation across Broker & Direct Primary LineSocket
//   3. [B10 P0]   welcome.hostSessionId + LineSocket sendObject / single-line fast path
//   4. [B11 P0-6] scripts/check-extension-storage.ps1 NTFS ACL hardening (ReparsePoint, 0xD0000000 generic mask, expanded targets)
//   5. [B11 P1-2] Secondary Broker sendCommand watchdog, 64 KiB handshake cap, initialBuffer residual frame
//   6. [B11 P1-3, P2-1, P2-2] #159 Vivaldi/Chromium/Beta-Dev-Canary/sibling User Data, % escaping, lstatSync secretFile,
//      transient launch-failed retry, SAFE_DIAG_REASONS/KNOWN_ERROR_CODES, host.mjs queue preservation & elevated/win32Error
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BROKER_ERROR_CODES,
  brokerHandshakeMac,
  createExtensionBroker,
  extractBorrowedTabIds,
  extractReturnedTabIds,
} from '../mcp/extension-broker.mjs';
import {
  LineSocket,
  handshakeMac,
  sanitizeHostDiag,
  serveExtension,
} from '../mcp/browser-extension.mjs';
import {
  buildHostCmdContent,
  createExtensionHostSetup,
  extensionBrowserForPath,
  installExtensionHost,
  portableProfileDirsFor,
} from '../mcp/browser-extension-install.mjs';
import { makePrivateTemp } from './private-temp.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-iter3-w05-'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (fn, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) {
    const val = await fn();
    if (val) return val;
  }
  throw new Error('Timed out waiting for condition');
};
const makePipe = tag =>
  process.platform === 'win32'
    ? `\\\\.\\pipe\\wcu-iter3-w05-${tag}-${randomBytes(6).toString('hex')}`
    : path.join(root, `${tag}-${randomBytes(6).toString('hex')}.sock`);

const activeChildren = [];
const results = {};

function connectMockExtensionPeer(pipePath, secret, onCommand) {
  const client = net.connect(pipePath);
  client.setEncoding('utf8');
  const hostNonce = randomBytes(32).toString('hex');
  let buf = '';
  let welcomeMsg = null;
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  client.on('error', err => rejectReady(err));
  client.on('data', chunk => {
    buf += chunk;
    for (let idx = buf.indexOf('\n'); idx >= 0; idx = buf.indexOf('\n')) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.type === 'challenge') {
        client.write(JSON.stringify({
          type: 'hello',
          nonce: hostNonce,
          mac: handshakeMac(secret, 'host', msg.nonce, hostNonce),
          extension: { id: 'pjibdllmlcihclpkkdagglpoghdnhdoi', version: '0.2.0', tabPolicy: 1, brokerMux: 1, taskBorrow: 1 },
        }) + '\n');
      } else if (msg.type === 'welcome') {
        welcomeMsg = msg;
        resolveReady(msg);
      } else if (msg.id !== undefined && typeof msg.method === 'string') {
        const reply = onCommand ? onCommand(msg) : { ok: true };
        if (reply !== undefined) {
          client.write(JSON.stringify({ id: msg.id, result: reply }) + '\n');
        }
      }
    }
  });
  return { client, ready, getWelcome: () => welcomeMsg };
}

try {
  // ==========================================================================
  // 1. [B11 P0-1] secondaryOnly & Failover Race Protection (#154)
  // ==========================================================================
  {
    const pipePath = makePipe('sec-only');
    const secret = randomBytes(32);
    const failovers = [];
    const secOnly = createExtensionBroker({
      pipePath,
      secret,
      hostSessionId: 'sec-only-client',
      secondaryOnly: true,
      onPrimaryFailover: info => failovers.push(info),
    });
    await assert.rejects(
      secOnly.start(),
      err => err.code === BROKER_ERROR_CODES.EXTENSION_PIPE_HELD_BY_OTHER_SESSION,
      'secondaryOnly broker must NEVER bind as Primary when pipe is absent',
    );
    assert.notEqual(secOnly.role, 'primary', 'secondaryOnly broker must never transition to primary');
    await sleep(30);
    assert.equal(failovers.length, 0, 'Failed secondary handshake must not fire spurious onPrimaryFailover');
    await secOnly.close();

    // Pipe must remain completely free so a real Primary can listen immediately.
    const realPrimary = createExtensionBroker({ pipePath, secret, hostSessionId: 'real-primary' });
    assert.equal((await realPrimary.start()).role, 'primary');
    await realPrimary.close();

    // serveExtension failover race: Secondary promotes cleanly to a REAL Primary with onBrowser wired.
    const racePipe = makePipe('failover-promote');
    const raceSecret = randomBytes(32);
    const raceSecretFile = path.join(root, 'race-secret');
    await writeFile(raceSecretFile, raceSecret);

    const primaryA = serveExtension({
      pipe: racePipe,
      secretFile: raceSecretFile,
      hostSessionId: 'race-primary-a',
      enableBrokerMux: true,
      onBrowser: () => {},
    });
    await until(() => primaryA.broker.role === 'primary');

    const promotedBrowsers = [];
    const primaryB = serveExtension({
      pipe: racePipe,
      secretFile: raceSecretFile,
      hostSessionId: 'race-primary-b',
      enableBrokerMux: true,
      retryMs: 60,
      onBrowser: info => promotedBrowsers.push(info),
    });
    await until(() => primaryB.broker.role === 'secondary');

    // Close Primary A -> Primary B must promote to real Primary (never black-hole!)
    primaryA.close();
    await until(() => primaryB.broker.role === 'primary', 4000);

    // Connect a real extension peer to verify Primary B's onBrowser is actually wired (not black-holed).
    const peer = connectMockExtensionPeer(racePipe, raceSecret);
    const welcome = await peer.ready;
    assert.equal(welcome.hostSessionId, 'race-primary-b');
    await until(() => promotedBrowsers.length === 1);
    assert.equal(promotedBrowsers[0].broker.role, 'primary');

    peer.client.destroy();
    primaryB.close();
    results.p01SecondaryOnlyFailover = true;
  }

  // ==========================================================================
  // 2. [B11 P0-2] Production borrowedTabsBySession Cross-Session Isolation (#154)
  // ==========================================================================
  {
    // 2a. Extractor unit tests across all supported return shapes
    assert.deepEqual(extractBorrowedTabIds({ ok: true, status: 'granted', grantedTabs: [{ tabId: 11 }, { tabId: 12 }] }), [11, 12]);
    assert.deepEqual(extractBorrowedTabIds({ ok: true, status: 'pending', grantedTabs: [{ tabId: 13 }], pendingTabs: [{ tabId: 14 }] }), [13]);
    assert.deepEqual(extractBorrowedTabIds({ ok: false, status: 'denied', grantedTabs: [{ tabId: 15 }], tabId: 16 }), []);
    assert.deepEqual(extractBorrowedTabIds({ ok: true, tabId: 21 }), [21]);
    assert.deepEqual(extractBorrowedTabIds({ ok: true, tabIds: [22, 23] }), [22, 23]);
    assert.deepEqual(extractBorrowedTabIds({ ok: true, borrowed: [24, { tabId: 25 }] }), [24, 25]);
    assert.deepEqual(extractBorrowedTabIds({ ok: true, tabs: [{ tabId: 26, granted: true }, { tabId: 27, status: 'denied' }, { tabId: 28, status: 'pending' }] }), [26]);
    assert.deepEqual(extractReturnedTabIds({ ok: true, returnedTabIds: [11, 12] }, {}), [11, 12]);
    assert.deepEqual(extractReturnedTabIds({ ok: true, returnedTabIds: [] }, { tabIds: [11] }), []);
    assert.deepEqual(extractReturnedTabIds({ ok: true }, { tabIds: [31, 32] }), [31, 32]);

    // 2b. Standalone createExtensionBroker: borrow -> isolate -> partial return -> disconnect cleanup
    const brokerPipe = makePipe('borrow-broker');
    const brokerSecret = randomBytes(32);
    const primary = createExtensionBroker({
      pipePath: brokerPipe,
      secret: brokerSecret,
      hostSessionId: 'broker-primary',
      onCommand: async cmd => {
        if (cmd.method === 'DSH.requestTabBorrow') {
          return { ok: true, borrowed: [501], tabIds: [502] };
        }
        if (cmd.method === 'DSH.returnTaskTabs') {
          return { ok: true, returnedTabIds: [501] };
        }
        return { ok: true, tabId: cmd.tabId, sid: cmd.hostSessionId };
      },
    });
    await primary.start();
    const secA = createExtensionBroker({ pipePath: brokerPipe, secret: brokerSecret, hostSessionId: 'broker-sec-a', secondaryOnly: true });
    const secB = createExtensionBroker({ pipePath: brokerPipe, secret: brokerSecret, hostSessionId: 'broker-sec-b', secondaryOnly: true });
    await secA.start();
    await secB.start();

    await secA.sendCommand({ method: 'DSH.requestTabBorrow', params: { taskId: 't1', tabs: [{ tabId: 501 }, { tabId: 502 }] } });
    assert.equal(primary.canSessionUseBorrowedTab('broker-sec-a', 501), true);
    assert.equal(primary.canSessionUseBorrowedTab('broker-sec-a', 502), true);
    assert.equal(primary.canSessionUseBorrowedTab('broker-sec-b', 501), false);

    await assert.rejects(
      secB.sendCommand({ tabId: 501, method: 'Page.getFrameTree' }),
      err => err.code === BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION,
    );
    await assert.rejects(
      secB.sendCommand({ method: 'DSH.requestTabBorrow', params: { taskId: 't2', tabs: [{ tabId: 502 }] } }),
      err => err.code === BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION,
    );

    // Partial return frees 501 while keeping 502 leased to secA
    await secA.sendCommand({ method: 'DSH.returnTaskTabs', params: { taskId: 't1', tabIds: [501] } });
    assert.equal(primary.canSessionUseBorrowedTab('broker-sec-a', 501), false);
    assert.equal(primary.canSessionUseBorrowedTab('broker-sec-a', 502), true);
    const ok501 = await secB.sendCommand({ tabId: 501, method: 'Page.getFrameTree' });
    assert.equal(ok501.ok, true);

    // Disconnecting secA releases remaining borrowed tab 502
    await secA.close();
    await until(() => !primary.canSessionUseBorrowedTab('broker-sec-a', 502), 2000);
    const ok502 = await secB.sendCommand({ tabId: 502, method: 'Page.getFrameTree' });
    assert.equal(ok502.ok, true);

    await secB.close();
    await primary.close();

    // 2c. serveExtension production routing + Direct Primary LineSocket path (browser.mjs:9842/9899)
    const prodPipe = makePipe('borrow-prod');
    const prodSecret = randomBytes(32);
    const prodSecretFile = path.join(root, 'prod-secret');
    await writeFile(prodSecretFile, prodSecret);

    let browserInfo = null;
    const srv = serveExtension({
      pipe: prodPipe,
      secretFile: prodSecretFile,
      hostSessionId: 'prod-primary-sid',
      enableBrokerMux: true,
      onBrowser: info => { browserInfo = info; },
    });
    await until(() => srv.broker.role === 'primary');

    const peer = connectMockExtensionPeer(prodPipe, prodSecret, msg => {
      if (msg.method === 'DSH.requestTabBorrow') {
        const tabs = msg.params?.tabs ?? [];
        return {
          ok: true,
          status: 'granted',
          grantedTabs: tabs.map(t => ({ tabId: t.tabId, access: t.access || 'read_only' })),
          pendingTabs: [],
          deniedTabs: [],
        };
      }
      if (msg.method === 'DSH.returnTaskTabs') {
        return { ok: true, returnedTabIds: msg.params?.tabIds ?? [401], closedCount: 0 };
      }
      return { ok: true, echoedMethod: msg.method, echoedSid: msg.hostSessionId };
    });
    await peer.ready;
    await until(() => browserInfo !== null);
    assert.equal(typeof browserInfo.onTabBorrowed, 'function');
    assert.equal(typeof browserInfo.onTabReturned, 'function');

    const sec = createExtensionBroker({ pipePath: prodPipe, secretFile: prodSecretFile, hostSessionId: 'prod-sec-sid', secondaryOnly: true });
    await sec.start();

    // Direct Primary Cdp-style sendObject('DSH.requestTabBorrow') registers tab 401 automatically
    const directReplies = [];
    browserInfo.socket.onmessage = line => directReplies.push(JSON.parse(line));
    browserInfo.socket.sendObject({
      id: 70,
      method: 'DSH.requestTabBorrow',
      params: { taskId: 'direct-task', tabs: [{ tabId: 401, access: 'read_only' }] },
    });
    await until(() => directReplies.some(r => r.id === 70));
    assert.equal(srv.broker.canSessionUseBorrowedTab('prod-primary-sid', 401), true, 'Direct Primary borrow must populate borrowedTabsBySession');

    // Secondary must be blocked from Primary's direct-borrowed tab 401
    await assert.rejects(
      sec.sendCommand({ tabId: 401, method: 'DOM.describeNode', params: {} }),
      err => err.code === BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION,
    );

    // Direct Primary returnTaskTabs unregisters tab 401 symmetrically
    browserInfo.socket.sendObject({
      id: 71,
      method: 'DSH.returnTaskTabs',
      params: { taskId: 'direct-task', tabIds: [401] },
    });
    await until(() => directReplies.some(r => r.id === 71));
    assert.equal(srv.broker.canSessionUseBorrowedTab('prod-primary-sid', 401), false, 'Direct Primary returnTaskTabs must clear borrowedTabsBySession');

    // Now Secondary can borrow tab 402 through defaultRouteBrokerCommand
    const secBorrowRes = await sec.sendCommand({
      method: 'DSH.requestTabBorrow',
      params: { taskId: 'sec-task', tabs: [{ tabId: 402, access: 'read_write' }] },
    });
    assert.equal(secBorrowRes.ok, true);
    assert.equal(srv.broker.canSessionUseBorrowedTab('prod-sec-sid', 402), true);

    // Direct Primary trying to borrow Secondary's tab 402 is blocked immediately before hitting pipe
    assert.throws(
      () => browserInfo.socket.sendObject({
        id: 72,
        method: 'DSH.requestTabBorrow',
        params: { taskId: 'conflict', tabs: [{ tabId: 402 }] },
      }),
      err => err.code === BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION,
    );

    // Explicit callbacks + socket disconnect cleanup
    browserInfo.onTabBorrowed(409);
    assert.equal(srv.broker.canSessionUseBorrowedTab('prod-primary-sid', 409), true);
    peer.client.destroy();
    await until(() => !srv.broker.canSessionUseBorrowedTab('prod-primary-sid', 409), 2000);

    await sec.close();
    srv.close();
    results.p02ProductionBorrowIsolation = true;
  }

  // ==========================================================================
  // 3. [B10 P0] welcome.hostSessionId + LineSocket Single-Serialization Fast Path
  // ==========================================================================
  {
    const welcomePipe = makePipe('welcome-sid');
    const welcomeSecret = randomBytes(32);
    const welcomeSecretFile = path.join(root, 'welcome-secret');
    await writeFile(welcomeSecretFile, welcomeSecret);

    const srv = serveExtension({
      pipe: welcomePipe,
      secretFile: welcomeSecretFile,
      hostSessionId: 'welcome-sid-xyz',
      onBrowser: () => {},
    });
    await until(() => srv.broker.role === 'primary');
    const peer = connectMockExtensionPeer(welcomePipe, welcomeSecret);
    const welcome = await peer.ready;
    assert.equal(welcome.type, 'welcome');
    assert.equal(welcome.hostSessionId, 'welcome-sid-xyz', 'welcome frame must include Primary hostSessionId');
    peer.client.destroy();
    srv.close();

    // LineSocket.sendObject & LineSocket.send fast path + security checks
    const writtenChunks = [];
    const fakeStream = {
      destroyed: false,
      on: () => {},
      write: chunk => writtenChunks.push(chunk),
      destroy: () => {},
    };
    const sock = new LineSocket(fakeStream, '', { hostSessionId: 'fast-sess' });

    // sendObject does NOT mutate caller object and produces single-line JSON with hostSessionId
    const originalPayload = { id: 1, method: 'Target.getTargets', params: { filter: 'page' } };
    sock.sendObject(originalPayload);
    assert.equal('hostSessionId' in originalPayload, false, 'sendObject must not mutate caller payload');
    assert.equal(writtenChunks.length, 1);
    assert.ok(writtenChunks[0].endsWith('\n') && !writtenChunks[0].slice(0, -1).includes('\n'));
    assert.deepEqual(JSON.parse(writtenChunks[0]), { ...originalPayload, hostSessionId: 'fast-sess' });

    // send(singleLineJson) skips JSON.stringify on normal CDP messages while still attaching hostSessionId
    const origStringify = JSON.stringify;
    let stringifyCalls = 0;
    JSON.stringify = (...args) => { stringifyCalls++; return origStringify(...args); };
    try {
      sock.send('{"id":2,"method":"Page.getFrameTree","params":{}}');
      sock.send('{"id":3,"method":"Page.getFrameTree","params":{},"hostSessionId":"already-set"}');
    } finally {
      JSON.stringify = origStringify;
    }
    assert.equal(stringifyCalls, 0, 'Single-line non-translated JSON strings must skip redundant JSON.stringify');
    assert.deepEqual(JSON.parse(writtenChunks[1]), { id: 2, method: 'Page.getFrameTree', params: {}, hostSessionId: 'fast-sess' });
    assert.deepEqual(JSON.parse(writtenChunks[2]), { id: 3, method: 'Page.getFrameTree', params: {}, hostSessionId: 'already-set' });

    // Multi-line pretty JSON still collapses cleanly to single line
    sock.send('{\n  "id": 4,\n  "method": "DOM.getDocument",\n  "params": {}\n}');
    assert.equal(writtenChunks[3].slice(0, -1).includes('\n'), false, 'Multi-line input must be collapsed to one line');
    assert.deepEqual(JSON.parse(writtenChunks[3]), { id: 4, method: 'DOM.getDocument', params: {}, hostSessionId: 'fast-sess' });

    // Security: arbitrary Runtime.evaluate (including Unicode-escaped method name) MUST still be rejected!
    assert.throws(
      () => sock.send('{"id":5,"method":"Runtime\\u002eevaluate","params":{"expression":"alert(1)"}}'),
      /does not provide this page operation/,
    );
    assert.throws(
      () => sock.sendObject({ id: 6, method: 'Runtime.evaluate', params: { expression: 'alert(1)' } }),
      /does not provide this page operation/,
    );
    results.b10WelcomeAndLineSocket = true;
  }

  // ==========================================================================
  // 4. [B11 P0-6] scripts/check-extension-storage.ps1 NTFS ACL Hardening
  // ==========================================================================
  if (process.platform === 'win32') {
    const psExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const checkScript = path.join(repoRoot, 'scripts', 'check-extension-storage.ps1');

    // 4a. UTF-8 BOM + Windows PowerShell 5.1 AST syntax verification
    const rawPs = readFileSync(checkScript);
    assert.deepEqual([...rawPs.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'check-extension-storage.ps1 must preserve UTF-8 BOM');
    const parseCount = execFileSync(psExe, [
      '-NoProfile', '-NonInteractive', '-Command',
      `$e=$null; [Management.Automation.Language.Parser]::ParseFile($env:WCU_PS_FILE,[ref]$null,[ref]$e)|Out-Null; Write-Output $e.Count`,
    ], { windowsHide: true, encoding: 'utf8', env: { ...process.env, WCU_PS_FILE: checkScript } }).trim();
    assert.equal(parseCount, '0', 'check-extension-storage.ps1 must have 0 PowerShell 5.1 syntax errors');

    const runAclCheck = targetRoot => {
      try {
        execFileSync(psExe, [
          '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
          '-File', checkScript, '-Root', targetRoot,
        ], { windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        return { ok: true, stderr: '' };
      } catch (err) {
        return { ok: false, stderr: String(err.stderr || err.message || '') };
      }
    };

    // 4b. Clean private directory with all host artifacts passes
    const cleanRoot = path.join(root, 'acl-clean');
    mkdirSync(cleanRoot, { recursive: true });
    makePrivateTemp(cleanRoot);
    const cleanHost = path.join(cleanRoot, 'browser-host');
    mkdirSync(cleanHost, { recursive: true });
    mkdirSync(path.join(cleanRoot, 'browser-extension'), { recursive: true });
    for (const f of ['secret', 'host.mjs', 'host.cmd', 'host-config.json', 'com.dsh.computer_use.json', 'browser-host-a1b2c3d4e5f6.exe']) {
      writeFileSync(path.join(cleanHost, f), 'x'.repeat(32));
    }
    const cleanRes = runAclCheck(cleanRoot);
    assert.equal(cleanRes.ok, true, `Clean private NTFS dir must pass: ${cleanRes.stderr}`);

    // 4c. Win32 generic InheritOnly ACEs (GR=0x80000000, GW=0x40000000, GA=0x10000000) MUST be rejected!
    for (const [label, perm] of [['GenericRead', '(OI)(CI)(IO)(GR)'], ['GenericWrite', '(OI)(CI)(IO)(GW)'], ['GenericAll', '(OI)(CI)(IO)(GA)']]) {
      const genRoot = path.join(root, `acl-generic-${label}`);
      mkdirSync(genRoot, { recursive: true });
      makePrivateTemp(genRoot);
      execFileSync('icacls.exe', [genRoot, '/grant', `*S-1-1-0:${perm}`], { windowsHide: true });
      const res = runAclCheck(genRoot);
      assert.equal(res.ok, false, `InheritOnly ${label} ACE for Everyone must be rejected`);
      assert.match(res.stderr, /private NTFS/i);
    }

    // 4d. ReparsePoint (directory junction) on browser-host MUST be rejected!
    const rpRoot = path.join(root, 'acl-reparse');
    const rpTarget = path.join(root, 'acl-reparse-target');
    mkdirSync(rpRoot, { recursive: true });
    mkdirSync(rpTarget, { recursive: true });
    makePrivateTemp(rpRoot);
    makePrivateTemp(rpTarget);
    symlinkSync(rpTarget, path.join(rpRoot, 'browser-host'), 'junction');
    const rpRes = runAclCheck(rpRoot);
    assert.equal(rpRes.ok, false, 'Junction at browser-host must be rejected');
    assert.match(rpRes.stderr, /Reparse point/i);

    // 4e. Explicit untrusted Allow rule on each newly-covered file target MUST be rejected!
    for (const fileName of ['host.mjs', 'host.cmd', 'host-config.json', 'com.dsh.computer_use.json', 'browser-host-deadbeef1234.exe']) {
      const fRoot = path.join(root, `acl-file-${fileName.replace(/[^a-z0-9]/gi, '_')}`);
      const fHost = path.join(fRoot, 'browser-host');
      mkdirSync(fHost, { recursive: true });
      makePrivateTemp(fRoot);
      const targetFile = path.join(fHost, fileName);
      writeFileSync(targetFile, 'fixture');
      execFileSync('icacls.exe', [targetFile, '/grant', '*S-1-1-0:(R)'], { windowsHide: true });
      const res = runAclCheck(fRoot);
      assert.equal(res.ok, false, `Untrusted Allow rule on ${fileName} must be rejected`);
      assert.ok(res.stderr.includes(fileName), `Error should name ${fileName}, got: ${res.stderr}`);
    }

    results.p06NtfsAclHardening = true;
  }

  // ==========================================================================
  // 5. [B11 P1-2] Secondary Broker Watchdog + 64 KiB Cap + initialBuffer Split Frame
  // ==========================================================================
  {
    // 5a. initialBuffer residual split JSON frame right after welcome\n
    const splitPipe = makePipe('split-frame');
    const splitSecret = randomBytes(32);
    let serverSock = null;
    const splitServer = net.createServer(stream => {
      serverSock = stream;
      stream.setEncoding('utf8');
      const serverNonce = randomBytes(32).toString('hex');
      let buf = '';
      stream.on('error', () => {});
      stream.on('data', chunk => {
        buf += chunk;
        for (let idx = buf.indexOf('\n'); idx >= 0; idx = buf.indexOf('\n')) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (msg.type === 'hello' && msg.role === 'secondary') {
            const mac = brokerHandshakeMac(splitSecret, 'server-secondary', msg.nonce, serverNonce);
            // Send welcome\n + HALF of broker-response for id=1 in the SAME chunk!
            const welcomeLine = JSON.stringify({
              type: 'welcome',
              role: 'secondary',
              brokerVersion: 1,
              hostSessionId: msg.hostSessionId,
              mac,
            });
            const partialResponse = '{"type":"broker-response","id":1,"ok":true,"result":{"reassembled":';
            stream.write(`${welcomeLine}\n${partialResponse}`);
          } else if (msg.type === 'broker-command' && msg.id === 1) {
            // Complete the second half of the split JSON frame!
            stream.write('"yes-from-initialBuffer"}}\n');
          }
        }
      });
      stream.write(JSON.stringify({ type: 'challenge', nonce: serverNonce, brokerVersion: 1, supportsSecondary: true }) + '\n');
    });
    await new Promise(resolve => splitServer.listen(splitPipe, resolve));

    const splitSec = createExtensionBroker({
      pipePath: splitPipe,
      secret: splitSecret,
      hostSessionId: 'split-sec',
      secondaryOnly: true,
    });
    assert.equal((await splitSec.start()).role, 'secondary');
    const splitRes = await splitSec.sendCommand({ tabId: 10, method: 'Page.ping', params: {} });
    assert.deepEqual(splitRes, { reassembled: 'yes-from-initialBuffer' }, 'Partial JSON frame in leftover must be reassembled via initialBuffer');
    await splitSec.close();
    serverSock?.destroy();
    await new Promise(resolve => splitServer.close(resolve));

    // 5a-2. Primary-side attachSecondaryStreamOnPrimary initialBuffer split JSON frame right after hello\n
    const primarySplitPipe = makePipe('primary-split');
    const primarySplitSecret = randomBytes(32);
    const primarySplitBroker = createExtensionBroker({
      pipePath: primarySplitPipe,
      secret: primarySplitSecret,
      hostSessionId: 'primary-split-host',
      onCommand: async cmd => ({ ok: true, echoedMethod: cmd.method, echoedTab: cmd.tabId }),
    });
    await primarySplitBroker.start();
    const primarySplitReply = await new Promise((resolve, reject) => {
      const rawClient = net.connect(primarySplitPipe);
      rawClient.setEncoding('utf8');
      const clientNonce = randomBytes(32).toString('hex');
      let buf = '';
      let sentPart2 = false;
      rawClient.on('error', reject);
      rawClient.on('data', chunk => {
        buf += chunk;
        for (let idx = buf.indexOf('\n'); idx >= 0; idx = buf.indexOf('\n')) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (msg.type === 'challenge') {
            const helloLine = JSON.stringify({
              type: 'hello',
              role: 'secondary',
              hostSessionId: 'raw-split-sec',
              nonce: clientNonce,
              mac: brokerHandshakeMac(primarySplitSecret, 'secondary', msg.nonce, clientNonce),
            });
            // Pipeline half of a broker-command frame in the same write as hello\n
            rawClient.write(`${helloLine}\n{"type":"broker-command","id":99,"tabId":77,"method":`);
          } else if (msg.type === 'welcome' && !sentPart2) {
            sentPart2 = true;
            setTimeout(() => {
              rawClient.write('"Page.primarySplitOk","params":{}}\n');
            }, 25);
          } else if (msg.type === 'broker-response' && msg.id === 99) {
            rawClient.destroy();
            resolve(msg);
          }
        }
      });
    });
    assert.equal(primarySplitReply.ok, true);
    assert.deepEqual(primarySplitReply.result, { ok: true, echoedMethod: 'Page.primarySplitOk', echoedTab: 77 });
    await primarySplitBroker.close();

    // 5b. Handshake 64 KiB cap (no newline) rejects immediately with SERVER_AUTH_FAILED
    const floodPipe = makePipe('flood-64k');
    const floodServer = net.createServer(stream => {
      stream.on('error', () => {});
      stream.write('A'.repeat(70000));
    });
    await new Promise(resolve => floodServer.listen(floodPipe, resolve));

    const t0 = Date.now();
    const floodSec = createExtensionBroker({
      pipePath: floodPipe,
      secret: randomBytes(32),
      hostSessionId: 'flood-sec',
      secondaryOnly: true,
      helloTimeoutMs: 5000,
    });
    await assert.rejects(
      floodSec.start(),
      err => err.code === BROKER_ERROR_CODES.SERVER_AUTH_FAILED,
      'Oversized >64 KiB handshake without newline must reject immediately',
    );
    assert.ok(Date.now() - t0 < 2000, '64 KiB handshake rejection must not wait for 5s timeout');
    await floodSec.close();
    await new Promise(resolve => floodServer.close(resolve));

    // 5c. Secondary sendCommand local .unref() watchdog timeout (Math.max(timeoutMs, 1000) + 2000)
    const hangPipe = makePipe('watchdog');
    const hangSecret = randomBytes(32);
    const hangPrimary = createExtensionBroker({
      pipePath: hangPipe,
      secret: hangSecret,
      hostSessionId: 'hang-primary',
      onCommand: () => new Promise(() => {}), // Never resolves
    });
    await hangPrimary.start();
    const hangSec = createExtensionBroker({
      pipePath: hangPipe,
      secret: hangSecret,
      hostSessionId: 'hang-sec',
      secondaryOnly: true,
    });
    await hangSec.start();
    const wt0 = Date.now();
    await assert.rejects(
      hangSec.sendCommand({ tabId: 9, method: 'Page.hang', timeoutMs: 200, isWrite: true }),
      err => err.code === BROKER_ERROR_CODES.BROKER_COMMAND_TIMEOUT && err.retried === false,
      'Hung secondary sendCommand must reject via local watchdog with BROKER_COMMAND_TIMEOUT',
    );
    const elapsed = Date.now() - wt0;
    assert.ok(elapsed >= 2500 && elapsed < 6000, `Expected watchdog around 3000ms, got ${elapsed}ms`);
    await hangSec.close();
    await hangPrimary.close();

    results.p12WatchdogCapInitialBuffer = true;
  }

  // ==========================================================================
  // 6. [B11 P1-3, P2-1, P2-2] #159 Browsers, %, lstatSync, Diag Allowlist, host.mjs Queue/Fields
  // ==========================================================================
  {
    // 6a. extensionBrowserForPath: Vivaldi, Chromium exe, Chromium parent dir vs Chrome
    const bRoot = path.join(root, 'browsers');
    const makeBin = (relDir, exeName, dllName = 'chrome.dll') => {
      const dir = path.join(bRoot, relDir);
      mkdirSync(dir, { recursive: true });
      const exe = path.join(dir, exeName);
      writeFileSync(exe, 'fixture');
      writeFileSync(path.join(dir, dllName), 'fixture');
      return exe;
    };
    const vivaldiExe = makeBin('Vivaldi/Application', 'vivaldi.exe', 'vivaldi.dll');
    const chromiumExe = makeBin('MyBrowser', 'chromium.exe', 'chrome.dll');
    const chromiumAppChromeExe = makeBin('Chromium/Application', 'chrome.exe', 'chrome.dll');
    const ungoogledChromeExe = makeBin('ungoogled-chromium', 'chrome.exe', 'chrome.dll');
    const standardChromeExe = makeBin('Google/Chrome/Application', 'chrome.exe', 'chrome.dll');
    const operaExe = makeBin('Opera', 'opera.exe', 'opera_browser.dll');

    assert.equal(extensionBrowserForPath(vivaldiExe), 'chrome');
    assert.equal(extensionBrowserForPath(chromiumExe), 'chromium');
    assert.equal(extensionBrowserForPath(chromiumAppChromeExe), 'chromium');
    assert.equal(extensionBrowserForPath(ungoogledChromeExe), 'chromium');
    assert.equal(extensionBrowserForPath(standardChromeExe), 'chrome');
    assert.equal(extensionBrowserForPath(operaExe), null);

    // 6b. portableProfileDirsFor: Beta/Dev/Canary channels + sibling ../User Data
    const fakeLocal = path.join(root, 'channels-local');
    const expectedChromeChannels = [
      path.join(fakeLocal, 'Google', 'Chrome Beta', 'User Data'),
      path.join(fakeLocal, 'Google', 'Chrome Dev', 'User Data'),
      path.join(fakeLocal, 'Google', 'Chrome SxS', 'User Data'),
    ];
    const expectedEdgeChannels = [
      path.join(fakeLocal, 'Microsoft', 'Edge Beta', 'User Data'),
      path.join(fakeLocal, 'Microsoft', 'Edge Dev', 'User Data'),
      path.join(fakeLocal, 'Microsoft', 'Edge SxS', 'User Data'),
    ];
    for (const d of [...expectedChromeChannels, ...expectedEdgeChannels]) mkdirSync(d, { recursive: true });

    const foundChromeChannels = portableProfileDirsFor('chrome', { env: { LOCALAPPDATA: fakeLocal } });
    for (const d of expectedChromeChannels) {
      assert.ok(foundChromeChannels.some(p => path.resolve(p).toLowerCase() === path.resolve(d).toLowerCase()), `Missing Chrome channel: ${d}`);
    }
    const foundEdgeChannels = portableProfileDirsFor('edge', { env: { LOCALAPPDATA: fakeLocal } });
    for (const d of expectedEdgeChannels) {
      assert.ok(foundEdgeChannels.some(p => path.resolve(p).toLowerCase() === path.resolve(d).toLowerCase()), `Missing Edge channel: ${d}`);
    }

    // Sibling ../User Data for portable custom browser (no Chrome++ version.dll)
    const siblingRoot = path.join(root, 'PortableSibling');
    const siblingExe = makeBin('../PortableSibling/Application', 'chrome.exe', 'chrome.dll');
    const siblingUserData = path.join(siblingRoot, 'User Data');
    mkdirSync(siblingUserData, { recursive: true });
    const siblingFound = portableProfileDirsFor('chrome', {
      settings: { browserApp: 'custom', browserPath: siblingExe },
      includeStandard: false,
    });
    assert.deepEqual(siblingFound.map(p => path.resolve(p).toLowerCase()), [path.resolve(siblingUserData).toLowerCase()]);

    // 6c. buildHostCmdContent escapes % -> %% in executable only
    const pctCmd = buildHostCmdContent('C:\\Users\\100%Safe\\DSH Desktop.exe', { hostDir: 'C:\\Host' });
    assert.equal(pctCmd, '@set ELECTRON_RUN_AS_NODE=1&& "C:\\Users\\100%%Safe\\DSH Desktop.exe" "%~dp0host.mjs" %*\r\n');

    // 6d. installExtensionHost secretFile lstatSync rejects directories and junctions/symlinks
    const dirSecretLocal = path.join(root, 'secret-is-dir');
    const dirSecretPath = path.join(dirSecretLocal, 'dsh-computer-use-win', 'browser-host', 'secret');
    mkdirSync(dirSecretPath, { recursive: true });
    await assert.rejects(
      installExtensionHost({
        pluginRoot: repoRoot,
        localAppData: dirSecretLocal,
        hostName: 'com.dsh.computer_use.w05dir',
        browsers: [],
        native: false,
      }),
      err => err.code === 'EISDIR',
      'secretFile pointing to a directory must be rejected',
    );

    if (process.platform === 'win32') {
      const symSecretLocal = path.join(root, 'secret-is-junction');
      const symHostDir = path.join(symSecretLocal, 'dsh-computer-use-win', 'browser-host');
      const symTarget = path.join(root, 'secret-junc-target');
      mkdirSync(symHostDir, { recursive: true });
      mkdirSync(symTarget, { recursive: true });
      symlinkSync(symTarget, path.join(symHostDir, 'secret'), 'junction');
      await assert.rejects(
        installExtensionHost({
          pluginRoot: repoRoot,
          localAppData: symSecretLocal,
          hostName: 'com.dsh.computer_use.w05junc',
          browsers: [],
          native: false,
        }),
        err => err.code === 'ELOOP' || err.code === 'EISDIR',
        'secretFile reparse point/junction must be rejected via lstatSync',
      );
    }

    // 6e. createExtensionHostSetup: transient launch-failed does NOT lock out ensure() retries
    {
      let calls = 0;
      let mode = 'launch-failed';
      const coord = createExtensionHostSetup({
        browsersFor: () => ['chrome'],
        install: async () => {
          calls++;
          if (mode === 'launch-failed') return { nativeHostIssue: 'launch-failed', registrations: {} };
          if (mode === 'policy-blocked') return { nativeHostIssue: 'policy-blocked', registrations: {} };
          return { registrations: { chrome: 'added' } };
        },
      });
      await coord.ensure({});
      assert.equal(calls, 1);
      assert.equal((await coord.getResult())?.nativeHostIssue, 'launch-failed');
      mode = 'ok';
      await coord.ensure({});
      assert.equal(calls, 2, 'Transient launch-failed must allow subsequent ensure() to retry');
      assert.equal((await coord.getResult())?.registrations?.chrome, 'added');
    }

    // 6f. sanitizeHostDiag allowlist covers all new reasons and error codes
    for (const [reason, errorCode] of [
      ['frame_too_large', 'EMSGSIZE'],
      ['queue_overflow', 'EOVERFLOW'],
      ['host_exception', 'EIO'],
      ['invalid_extension_frame', 'EINVAL'],
      ['stdin_error', 'EIO'],
    ]) {
      const sanitized = sanitizeHostDiag({ state: 'waiting', stage: 'runtime', reason, errorCode, elevated: false, win32Error: 5, host: 'node' });
      assert.equal(sanitized.reason, reason);
      assert.equal(sanitized.errorCode, errorCode);
      assert.equal(sanitized.elevated, false);
      assert.equal(sanitized.win32Error, 5);
    }

    // 6g. extension-host/host.mjs: elevated + win32Error + toPipe preserved across brief disconnect
    {
      const hostDir = path.join(root, 'host-queue');
      mkdirSync(hostDir, { recursive: true });
      const pipe = makePipe('host-queue');
      const secret = randomBytes(32);
      const secretFile = path.join(hostDir, 'secret');
      await writeFile(secretFile, secret);
      await writeFile(path.join(hostDir, 'host.mjs'), await readFile(path.join(repoRoot, 'extension-host', 'host.mjs'), 'utf8'));
      await writeFile(path.join(hostDir, 'host-config.json'), JSON.stringify({ pipe, secretFile }));

      const child = spawn(process.execPath, [path.join(hostDir, 'host.mjs')], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      activeChildren.push(child);
      const received = [];
      let outBuf = Buffer.alloc(0);
      child.stdout.on('data', chunk => {
        outBuf = Buffer.concat([outBuf, chunk]);
        while (outBuf.length >= 4) {
          const size = outBuf.readUInt32LE(0);
          if (outBuf.length < 4 + size) break;
          received.push(JSON.parse(outBuf.subarray(4, 4 + size).toString('utf8')));
          outBuf = outBuf.subarray(4 + size);
        }
      });
      const sendNative = obj => {
        const body = Buffer.from(JSON.stringify(obj), 'utf8');
        const head = Buffer.alloc(4);
        head.writeUInt32LE(body.length, 0);
        child.stdin.write(Buffer.concat([head, body]));
      };

      sendNative({ type: 'extension-hello', id: 'pjibdllmlcihclpkkdagglpoghdnhdoi', product: 'Chrome/140.0.0.0' });
      const waitFrame = await until(() => received.find(m => m.type === 'state' && m.state === 'waiting'));
      assert.equal(typeof waitFrame.elevated, 'boolean', 'host.mjs waiting state must carry boolean elevated');
      if (process.platform === 'win32') {
        assert.equal(waitFrame.win32Error, 2, 'host.mjs waiting_for_dsh ENOENT must carry win32Error=2');
      }

      // Queue a message while DSH is absent, wait across at least one retry cycle, then start DSH
      sendNative({ id: 901, result: { buffered: 'survived-reconnect' } });
      await sleep(1400);

      const serverGot = [];
      let srvSocket = null;
      const srv = serveExtension({
        pipe,
        secretFile,
        hostSessionId: 'host-q-primary',
        onBrowser: ({ socket }) => {
          srvSocket = socket;
          socket.onmessage = line => serverGot.push(JSON.parse(line));
        },
      });
      const connFrame = await until(() => received.find(m => m.type === 'state' && m.state === 'connected'), 6000);
      assert.equal(typeof connFrame.elevated, 'boolean', 'host.mjs connected state must carry boolean elevated');
      assert.equal(connFrame.win32Error, undefined, 'connected state must not carry stale win32Error');
      assert.equal(connFrame.hostSessionId, 'host-q-primary', 'host.mjs must adopt welcome.hostSessionId');
      await until(() => serverGot.some(m => m.id === 901), 3000);
      assert.deepEqual(serverGot.find(m => m.id === 901), { id: 901, result: { buffered: 'survived-reconnect' } });

      // Active connection drops (wasReady === true) -> emits reset and clears any stale queue
      srvSocket?.close();
      srv.close();
      await until(() => received.some(m => m.type === 'reset'), 4000);

      // Overflowing > 64 messages while disconnected emits HOST_QUEUE_OVERFLOW and clears queue
      for (let i = 1; i <= 65; i++) {
        sendNative({ id: 1000 + i, result: { seq: i } });
      }
      await until(() => received.some(m => m.id === 1065 && /HOST_QUEUE_OVERFLOW/.test(m.error?.message || '')), 4000);
      const statusFile = JSON.parse(await readFile(path.join(hostDir, 'host-status-chrome.json'), 'utf8'));
      assert.equal(statusFile.reason, 'queue_overflow');
      assert.equal(statusFile.errorCode, 'EOVERFLOW');
      assert.equal(typeof statusFile.elevated, 'boolean');

      child.kill();
    }

    results.p13P21P22PortableDiagHost = true;
  }

  console.log(JSON.stringify({ passed: true, suite: 'v7-iter3-w05-broker-acl', ...results }));
} finally {
  for (const child of activeChildren) {
    try { child.kill(); } catch { }
  }
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
