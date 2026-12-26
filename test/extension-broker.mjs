import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createExtensionBroker, brokerHandshakeMac, BROKER_ERROR_CODES } from '../mcp/extension-broker.mjs';
import { serveExtension, handshakeMac } from '../mcp/browser-extension.mjs';

const makePipePath = tag =>
  process.platform === 'win32'
    ? `\\\\.\\pipe\\wcu-broker-test-${tag}-${randomBytes(6).toString('hex')}`
    : `/tmp/wcu-broker-test-${tag}-${randomBytes(6).toString('hex')}.sock`;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// ============================================================================
// 1. Primary + Secondary mutual HMAC handshake, Per-Tab isolation & borrow boundary
// ============================================================================
{
  const pipePath = makePipePath('mux');
  const secret = randomBytes(32);
  const secondaryAttachments = [];
  const dispatchedCommands = [];

  const primary = createExtensionBroker({
    pipePath,
    secret,
    hostSessionId: 'primary-sess',
    onSecondaryAttach: info => secondaryAttachments.push(info),
    onCommand: async cmd => {
      if (cmd.method === 'Target.activateTarget') throw new Error('Target.activateTarget: TAB_LEASED_BY_OTHER_SESSION: primary-secret');
      dispatchedCommands.push(cmd);
      return { ok: true, echoedTabId: cmd.tabId, seenSession: cmd.hostSessionId, method: cmd.method };
    },
  });

  const startP = await primary.start();
  assert.equal(startP.role, 'primary');

  // Secondary with WRONG secret must be rejected with AUTH_DENIED
  const badSecondary = createExtensionBroker({
    pipePath,
    secret: randomBytes(32),
    hostSessionId: 'stranger-sess',
  });
  await assert.rejects(
    badSecondary.start(),
    err => err.code === BROKER_ERROR_CODES.AUTH_DENIED,
    'Wrong secret must be rejected',
  );
  await badSecondary.close();

  // Legitimate Secondary attaches to Primary via mutual HMAC
  const secondary = createExtensionBroker({
    pipePath,
    secret,
    hostSessionId: 'secondary-sess',
  });
  const startS = await secondary.start();
  assert.equal(startS.role, 'secondary');
  assert.equal(secondaryAttachments.length, 1);
  assert.equal(secondaryAttachments[0].hostSessionId, 'secondary-sess');

  // Primary borrows and locks tab 101: Secondary MUST NOT reuse Primary's user tab borrow or lock
  primary.registerBorrowedTab('primary-sess', 101);
  const pLock101 = primary.acquireTabLock('primary-sess', 101);
  assert.equal(pLock101.ok, true);
  assert.equal(primary.canSessionUseBorrowedTab('primary-sess', 101), true);
  assert.equal(primary.canSessionUseBorrowedTab('secondary-sess', 101), false, 'Secondary must never reuse Primary tab borrow');

  await assert.rejects(
    secondary.sendCommand({ tabId: 101, method: 'Page.navigate', params: { url: 'https://example.test' }, isWrite: true }),
    err => err.code === BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION,
    'Secondary operating Primary-locked/borrowed tab must be rejected',
  );
  assert.equal(dispatchedCommands.length, 0, 'Blocked command must not reach extension');

  // Even after Primary releases the transient lock, Primary's borrowed tab remains isolated from Secondary
  primary.releaseTabLock('primary-sess', 101);
  await assert.rejects(
    secondary.sendCommand({ tabId: 101, method: 'DOM.describeNode', params: { backendNodeId: 1 } }),
    err => err.code === BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION,
    'Secondary must still be blocked from Primary borrowed tab',
  );

  // Secondary can freely operate a separate tab 202 with its own hostSessionId
  const res202 = await secondary.sendCommand({
    tabId: 202,
    method: 'Page.getFrameTree',
    params: {},
    isWrite: false,
  });
  assert.equal(res202.ok, true);
  assert.equal(res202.echoedTabId, 202);
  assert.equal(res202.seenSession, 'secondary-sess');

  // While Secondary holds tab 202 lock, Primary cannot steal it
  const pSteal202 = primary.acquireTabLock('primary-sess', 202);
  assert.equal(pSteal202.ok, false);
  assert.equal(pSteal202.errorCode, BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION);

  // Closing Secondary releases its locks so Primary can acquire tab 202
  await assert.rejects(secondary.sendCommand({tabId:202, method:'Target.activateTarget',params:{},isWrite:false}),
    e => e.code === BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION && !e.message.includes('primary-secret'));
  await secondary.close();
  await sleep(50);
  const pAfterClose = primary.acquireTabLock('primary-sess', 202);
  assert.equal(pAfterClose.ok, true);

  await primary.close();
}

// ============================================================================
// 2. Primary exit failover: in-flight Secondary commands fail with EXTENSION_BROKER_FAILOVER
//    and write commands are NEVER auto-resent
// ============================================================================
{
  const pipePath = makePipePath('failover');
  const secret = randomBytes(32);
  let writeDispatchCount = 0;
  let resolveCommandStarted;
  const commandStarted = new Promise(resolve => { resolveCommandStarted = resolve; });
  const failovers = [];

  const primary = createExtensionBroker({
    pipePath,
    secret,
    hostSessionId: 'primary-fail',
    onCommand: async cmd => {
      if (cmd.isWrite) writeDispatchCount++;
      resolveCommandStarted();
      // Hold in-flight until Primary exits
      return new Promise(() => {});
    },
  });
  await primary.start();

  const secondary = createExtensionBroker({
    pipePath,
    secret,
    hostSessionId: 'secondary-fail',
    onPrimaryFailover: info => failovers.push(info),
  });
  assert.equal((await secondary.start()).role, 'secondary');

  const inFlightWrite = secondary.sendCommand({
    tabId: 303,
    method: 'Input.insertText',
    params: { text: 'submit-once' },
    isWrite: true,
  });

  await commandStarted;
  assert.equal(writeDispatchCount, 1);

  // Crash / close Primary while Secondary write is in-flight
  await primary.close();

  await assert.rejects(
    inFlightWrite,
    err => err.code === BROKER_ERROR_CODES.EXTENSION_BROKER_FAILOVER && err.retried === false,
    'In-flight Secondary command must reject with EXTENSION_BROKER_FAILOVER and retried=false',
  );
  await sleep(60);
  assert.equal(writeDispatchCount, 1, 'In-flight write command must NEVER be auto-resent');
  assert.equal(failovers.length, 1);
  assert.equal(failovers[0].abortedWriteCount, 1);

  await secondary.close();

  // After old Primary exits, a successor broker can take over the same pipe as Primary
  // without replaying any aborted writes from the previous session.
  let successorDispatches = 0;
  const successor = createExtensionBroker({
    pipePath,
    secret,
    hostSessionId: 'successor-primary',
    onCommand: async cmd => {
      successorDispatches++;
      return { ok: true, method: cmd.method };
    },
  });
  const promoted = await successor.start();
  assert.equal(promoted.role, 'primary');
  await sleep(40);
  assert.equal(successorDispatches, 0, 'No stale writes from failed primary may be replayed');
  const freshRes = await successor.sendCommand({ tabId: 303, method: 'Page.getFrameTree', isWrite: false });
  assert.equal(freshRes.ok, true);
  assert.equal(successorDispatches, 1);
  await successor.close();
}

// ============================================================================
// 2b. Primary Broker preserves mutual HMAC compatibility with standard extension host
// ============================================================================
{
  const pipePath = makePipePath('ext-host');
  const secret = randomBytes(32);
  let browserHello = null;

  const primary = createExtensionBroker({
    pipePath,
    secret,
    hostSessionId: 'primary-with-host',
    onBrowser: ({ hello, socket }) => {
      browserHello = hello;
      socket.destroy();
    },
  });
  await primary.start();

  await new Promise((resolve, reject) => {
    const client = net.connect(pipePath);
    client.setEncoding('utf8');
    const hostNonce = randomBytes(32).toString('hex');
    let serverNonce = null;
    let buf = '';
    client.on('error', () => {});
    client.on('data', chunk => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.type === 'challenge') {
          serverNonce = msg.nonce;
          client.write(JSON.stringify({
            type: 'hello',
            nonce: hostNonce,
            mac: brokerHandshakeMac(secret, 'host', serverNonce, hostNonce),
            extension: { id: 'ext-v020', version: '0.2.0', tabPolicy: 1 },
          }) + '\n');
        } else if (msg.type === 'welcome') {
          try {
            assert.equal(msg.mac, brokerHandshakeMac(secret, 'server', hostNonce, serverNonce));
            client.destroy();
            resolve();
          } catch (e) {
            client.destroy();
            reject(e);
          }
        }
      }
    });
  });
  assert.equal(browserHello?.extension?.version, '0.2.0');
  await primary.close();
}

// ============================================================================
// 3. Legacy pipe (without role:'secondary' support) returns EXTENSION_PIPE_HELD_BY_OTHER_SESSION
// ============================================================================
{
  const pipePath = makePipePath('legacy');
  const secret = randomBytes(32);

  // Simulate legacy v0.6.11 serveExtension pipe: sends challenge without supportsSecondary,
  // and rejects hello with role:'secondary' using { type: 'denied' }.
  const legacyServer = net.createServer(stream => {
    stream.setEncoding('utf8');
    let buf = '';
    stream.on('error', () => {});
    stream.on('data', chunk => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx < 0) return;
      const msg = JSON.parse(buf.slice(0, idx));
      if (msg.role === 'secondary') {
        stream.end(JSON.stringify({ type: 'denied' }) + '\n');
      }
    });
    stream.write(JSON.stringify({ type: 'challenge', nonce: randomBytes(32).toString('hex') }) + '\n');
  });
  await new Promise(resolve => legacyServer.listen(pipePath, resolve));

  const secondary = createExtensionBroker({
    pipePath,
    secret,
    hostSessionId: 'secondary-legacy',
  });

  await assert.rejects(
    secondary.start(),
    err => err.code === BROKER_ERROR_CODES.EXTENSION_PIPE_HELD_BY_OTHER_SESSION,
    'Legacy pipe refusing role:secondary must report EXTENSION_PIPE_HELD_BY_OTHER_SESSION',
  );

  await secondary.close();
  await new Promise(resolve => legacyServer.close(resolve));
}

// ============================================================================
// 4. Impostor server with invalid server MAC is rejected by Secondary
// ============================================================================
{
  const pipePath = makePipePath('impostor');
  const secret = randomBytes(32);

  const impostor = net.createServer(stream => {
    stream.setEncoding('utf8');
    let buf = '';
    stream.on('error', () => {});
    stream.on('data', chunk => {
      buf += chunk;
      if (!buf.includes('\n')) return;
      stream.write(JSON.stringify({
        type: 'welcome',
        role: 'secondary',
        brokerVersion: 1,
        hostSessionId: 'secondary-check',
        mac: '00'.repeat(32),
      }) + '\n');
    });
    stream.write(JSON.stringify({
      type: 'challenge',
      nonce: randomBytes(32).toString('hex'),
      brokerVersion: 1,
      supportsSecondary: true,
    }) + '\n');
  });
  await new Promise(resolve => impostor.listen(pipePath, resolve));

  const secondary = createExtensionBroker({
    pipePath,
    secret,
    hostSessionId: 'secondary-check',
  });
  await assert.rejects(
    secondary.start(),
    err => err.code === BROKER_ERROR_CODES.SERVER_AUTH_FAILED,
    'Secondary must reject server with forged HMAC',
  );

  await secondary.close();
  await new Promise(resolve => impostor.close(resolve));
}

// ============================================================================
// 5. P1-3 Two-process E2E integration: Primary serveExtension default onBrokerCommand
//    routes Secondary child-process commands to real extension pipe with LineSocket
//    hostSessionId propagation & strict Per-Tab cross-session isolation!
// ============================================================================
{
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'wcu-broker-e2e-'));
  const pipePath = makePipePath('two-proc-e2e');
  const secret = randomBytes(32);
  const secretFile = path.join(tmpDir, 'secret');
  await writeFile(secretFile, secret);

  const extSeenCommands = [];
  let primarySocket = null;
  const primary = serveExtension({
    pipe: pipePath,
    secretFile,
    hostSessionId: 'proc-primary-sess',
    enableBrokerMux: true,
    onBrowser: ({ socket }) => {
      primarySocket = socket;
    },
    // Intentionally OMIT onBrokerCommand to verify default built-in real routing!
  });
  for (let i = 0; i < 40 && primary.broker.role !== 'primary'; i++) await sleep(20);
  assert.equal(primary.broker.role, 'primary');

  // Connect a mock extension native-messaging peer speaking the real mutual HMAC protocol
  const extClient = net.connect(pipePath);
  extClient.setEncoding('utf8');
  let extReadyResolve;
  const extReady = new Promise(resolve => { extReadyResolve = resolve; });
  let extBuf = '';
  const extHostNonce = randomBytes(32).toString('hex');
  extClient.on('data', chunk => {
    extBuf += chunk;
    let idx;
    while ((idx = extBuf.indexOf('\n')) >= 0) {
      const line = extBuf.slice(0, idx);
      extBuf = extBuf.slice(idx + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.type === 'challenge') {
        extClient.write(JSON.stringify({
          type: 'hello',
          nonce: extHostNonce,
          mac: handshakeMac(secret, 'host', msg.nonce, extHostNonce),
          extension: { id: 'ext-e2e', version: '0.2.0', tabPolicy: 1, brokerMux: 1 },
        }) + '\n');
      } else if (msg.type === 'welcome') {
        extReadyResolve();
      } else if (msg.id !== undefined && typeof msg.method === 'string') {
        extSeenCommands.push(msg);
        if (msg.method === 'DSH.slowWrite') {
          // Hold in-flight to verify failover zero-retry
          continue;
        }
        if (msg.method === 'Target.attachToTarget') {
          extClient.write(JSON.stringify({ id: msg.id, result: { sessionId: msg.params?.targetId === 'uuid-102' ? 'ext-102' : 'ext-202' } }) + '\n');
          continue;
        }
        extClient.write(JSON.stringify({
          id: msg.id,
          result: {
            ok: true,
            echoMethod: msg.method,
            ...(msg.method === 'Target.getTargets' ? { targetInfos: [
              {targetId:'ext-tab-101'}, {targetId:'ext-tab-202'}, {tabId:303,leasedElsewhere:true}, {tabId:404,attached:true}, {targetId:'uuid-102',tabId:102,attached:true},
            ] } : {}),
            echoSession: msg.hostSessionId ?? 'MISSING',
            echoTabSession: msg.sessionId ?? null,
            echoParams: msg.params ?? {},
          },
        }) + '\n');
      }
    }
  });
  await extReady;
  for (let i = 0; i < 40 && !primarySocket; i++) await sleep(20);
  assert.ok(primarySocket, 'Primary must accept extension connection');

  // Verify Primary's LineSocket automatically attaches its real hostSessionId (NEVER 'default'!)
  const primaryReplies = [];
  primarySocket.onmessage = line => primaryReplies.push(JSON.parse(line));
  primarySocket.send(JSON.stringify({ id: 1, method: 'Target.getTargets', params: {} }));
  for (let i = 0; i < 40 && !primaryReplies.length; i++) await sleep(20);
  assert.equal(primaryReplies.length, 1);
  assert.equal(primaryReplies[0].result.echoSession, 'proc-primary-sess', 'P1-3: LineSocket must propagate real hostSessionId');

  primarySocket.sendObject({id:2, method:'Target.attachToTarget',params:{targetId:'uuid-102',flatten:true}});
  for (let i=0;i<40 && primaryReplies.length<2;i++) await sleep(20);
  assert.equal(primaryReplies[1]?.result.sessionId,'ext-102');
  primaryReplies.pop();

  // Primary borrows tab 101
  primary.broker.registerBorrowedTab('proc-primary-sess', 101);

  // Spawn an independent OS child process running Secondary broker over the real Named Pipe!
  const brokerModUrl = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../mcp/extension-broker.mjs')).href;
  const childScript = `
    import { createExtensionBroker } from ${JSON.stringify(brokerModUrl)};
    const sec = createExtensionBroker({
      pipePath: ${JSON.stringify(pipePath)},
      secretFile: ${JSON.stringify(secretFile)},
      hostSessionId: 'proc-secondary-sess',
    });
    const started = await sec.start();
    let blockedErr = null;
    try {
      await sec.sendCommand({
        tabId: 101,
        method: 'Page.getFrameTree',
        params: { hostSessionId: 'proc-primary-sess' },
        isWrite: false,
      });
    } catch (e) {
      blockedErr = { code: e.code, message: e.message };
    }
    const attached = await sec.sendCommand({
      tabId: 202,
      method: 'Target.attachToTarget',
      params: { targetId: 'tab-202', flatten: true },
      isWrite: false,
    });
    const okRes = await sec.sendCommand({
      tabId: 202,
      sessionId: attached.sessionId,
      method: 'Target.getTargets',
      params: { hostSessionId: 'proc-primary-sess' },
      isWrite: false,
    });
    await sec.close();
    console.log(JSON.stringify({ role: started.role, blockedErr, okRes }));
  `;
  const childOut = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.once('error', reject);
    child.once('exit', code => {
      if (code !== 0) reject(new Error(`Secondary child exited ${code}: ${stderr}\n${stdout}`));
      else resolve(stdout.trim());
    });
  });

  const parsed = JSON.parse(childOut);
  assert.equal(parsed.role, 'secondary');
  assert.equal(parsed.blockedErr?.code, BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION, 'Secondary child must be blocked from Primary borrowed tab 101');
  assert.equal(parsed.okRes?.ok, true, 'Secondary child command must route through Primary default onBrokerCommand to extension');
  assert.equal(parsed.okRes?.echoMethod, 'Target.getTargets');
  assert.doesNotMatch(parsed.blockedErr.message, /proc-primary/);
  assert.deepEqual(parsed.okRes.targetInfos.map(x => !!x.leasedElsewhere), [true,false,true,false,true]);
  assert.equal(parsed.okRes?.echoSession, 'proc-secondary-sess', 'Primary must bind authenticated secondary hostSessionId and ignore spoofed params.hostSessionId');
  assert.equal(parsed.okRes?.echoTabSession, 'ext-202');
  // Primary's own Cdp onmessage must NOT have received the secondary broker response!
  assert.equal(primaryReplies.length, 1, 'Primary LineSocket.onmessage must not receive secondary broker responses');
  // Extension must NEVER have seen the blocked tab 101 command
  assert.equal(extSeenCommands.some(c => c.method === 'Page.getFrameTree'), false);
  primarySocket.sendObject({id:3, method:'Target.detachFromTarget',params:{sessionId:'ext-102'}});
  primarySocket.sendObject({id:4, method:'Target.getTargets',params:{}});
  for (let i=0;i<40 && primaryReplies.length<3;i++) await sleep(20);
  assert.deepEqual(primaryReplies[2].result.targetInfos.map(x=>!!x.leasedElsewhere),[false,false,true,false,false]);
  assert.equal(primarySocket.attachedTargets.size,0);
  // The primary uses LineSocket, not executePrimaryBrokerCommand.
  for (const borrowed of [true,false]) {
    if (borrowed) assert.ok(primary.broker.registerBorrowedTab('another-client',404).ok);
    else assert.ok(primary.broker.unregisterBorrowedTab('another-client',404));
    const id = borrowed ? 5 : 6;
    primarySocket.sendObject({id, method:'Target.getTargets',params:{}});
    for (let i=0;i<40 && primaryReplies.at(-1)?.id!==id;i++) await sleep(20);
    assert.equal(primaryReplies.at(-1).id,id);
    assert.equal(Boolean(primaryReplies.at(-1).result.targetInfos[3].leasedElsewhere),borrowed);
  }

  extClient.destroy();
  primary.close();
  await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
}

console.log(JSON.stringify({
  passed: true,
  suite: 'extension-broker',
  cases: ['mutual-hmac-and-tab-isolation', 'failover-no-write-retry', 'legacy-pipe-occupied', 'impostor-rejected', 'two-process-default-broker-routing-e2e'],
}));
