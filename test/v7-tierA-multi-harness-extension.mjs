// Regression tests for standalone browser-extension auto-connect, Primary/Secondary
// multi-harness browser proxying, DSH.hostIdentity propagation + UI rendering, and
// real-filename shared_extension_host doctor detection.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { serveExtension, handshakeMac } from '../mcp/browser-extension.mjs';
import { BROKER_ERROR_CODES, createExtensionBroker, sanitizeBrokerHostIdentity } from '../mcp/extension-broker.mjs';
import { BrowserLane } from '../mcp/browser.mjs';
import { TakeoverControl } from '../mcp/takeover.mjs';
import { CURATED_HARNESS_BRANDS, resolveStartupIdentity } from '../mcp/harness-brand.mjs';
import { runStandaloneDoctor } from '../mcp/settings-web.mjs';
import { runInstallerDoctor } from '../harness/install-harness.mjs';
import { createCompanionController } from '../extension/library.js';
import { makePrivateTemp } from './private-temp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const makePipePath = tag =>
  process.platform === 'win32'
    ? `\\\\.\\pipe\\wcu-test-mh-${tag}-${randomBytes(5).toString('hex')}`
    : `/tmp/wcu-test-mh-${tag}-${randomBytes(5).toString('hex')}.sock`;

async function waitUntil(pred, timeoutMs = 4000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = pred();
    if (val) return val;
    await sleep(stepMs);
  }
  return pred();
}

// ============================================================================
// 1. Primary + Secondary multi-harness browser proxy + DSH.hostIdentity E2E
// ============================================================================
{
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'wcu-mh-ext-'));
  const pipe = makePipePath('proxy');
  const secret = randomBytes(32);
  const secretFile = path.join(tmpDir, 'secret');
  await writeFile(secretFile, secret);

  const identityUpdates = [];
  const extSeenCommands = [];
  let primarySocket = null;

  const primary = serveExtension({
    pipe,
    secretFile,
    hostSessionId: 'dsh-primary-1',
    hostIdentity: CURATED_HARNESS_BRANDS.dsh,
    enableBrokerMux: true,
    onBrowser: ({ socket }) => { primarySocket = socket; },
  });
  await waitUntil(() => primary.broker.role === 'primary');

  // Connect mock extension host with realistic sequential ext-1 session numbering
  const extClient = net.connect(pipe);
  extClient.setEncoding('utf8');
  let extReady = false;
  let extBuf = '';
  let extSessionSeq = 0;
  const hostNonce = randomBytes(32).toString('hex');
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
          nonce: hostNonce,
          mac: handshakeMac(secret, 'host', msg.nonce, hostNonce),
          extension: { id: 'ext-v020', version: '0.2.0', tabPolicy: 1, brokerMux: 1, handoffSync: 1, workflowRecording: 1, librarySearch: 1, profile: 'edge-prof-1', product: 'Edge/135.0' },
        }) + '\n');
      } else if (msg.type === 'welcome') {
        extReady = true;
      } else if (msg.id === undefined && msg.method === 'DSH.hostIdentity') {
        identityUpdates.push(msg.params);
      } else if (msg.id !== undefined && typeof msg.method === 'string') {
        extSeenCommands.push(msg);
        if (msg.method === 'Browser.getVersion') {
          extClient.write(JSON.stringify({ id: msg.id, result: { product: 'Edg/135.0', userAgent: 'MockEdge' } }) + '\n');
        } else if (msg.method === 'Target.getTargets') {
          extClient.write(JSON.stringify({ id: msg.id, result: { targetInfos: [{ targetId: 'tab-77', type: 'page', title: 'Example', url: 'https://example.com/' }] } }) + '\n');
        } else if (msg.method === 'Target.attachToTarget') {
          extClient.write(JSON.stringify({ id: msg.id, result: { sessionId: `ext-${++extSessionSeq}` } }) + '\n');
        } else if (msg.method === 'Target.detachFromTarget') {
          extClient.write(JSON.stringify({ id: msg.id, result: {} }) + '\n');
        } else {
          extClient.write(JSON.stringify({ id: msg.id, result: { ok: true, echoSession: msg.hostSessionId, echoTabSession: msg.sessionId ?? null } }) + '\n');
        }
      }
    }
  });

  await waitUntil(() => extReady && primarySocket && identityUpdates.length >= 1);
  assert.equal(identityUpdates[0].hosts.length, 1);
  assert.equal(identityUpdates[0].hosts[0].id, 'dsh');
  assert.equal(identityUpdates[0].hosts[0].name, 'DeepSeek Harness');
  assert.equal(identityUpdates[0].hosts[0].role, 'primary');

  // Attach Antigravity as Secondary on the SAME pipe
  const secondaryBrowsers = [];
  const secondary = serveExtension({
    pipe,
    secretFile,
    hostSessionId: 'ag-secondary-1',
    hostIdentity: CURATED_HARNESS_BRANDS.antigravity,
    enableBrokerMux: true,
    retryMs: 80,
    onBrowser: info => { secondaryBrowsers.push(info); },
  });

  await waitUntil(() => secondary.broker.role === 'secondary' && secondaryBrowsers.length === 1 && identityUpdates.length >= 2);
  assert.equal(secondaryBrowsers[0].isSecondaryProxy, true);
  assert.equal(secondaryBrowsers[0].hello?.extension?.version, '0.2.0');
  // P1-3: Global single-slot UI capabilities must be stripped when announced to Secondary
  assert.equal(secondaryBrowsers[0].hello?.extension?.handoffSync, 0);
  assert.equal(secondaryBrowsers[0].hello?.extension?.workflowRecording, 0);
  assert.equal(secondaryBrowsers[0].hello?.extension?.librarySearch, 0);

  // Extension received both DeepSeek Harness (primary) and Antigravity (secondary)
  const dualHosts = identityUpdates[identityUpdates.length - 1].hosts;
  assert.equal(dualHosts.length, 2);
  assert.deepEqual(dualHosts.map(h => [h.id, h.name, h.role]), [
    ['dsh', 'DeepSeek Harness', 'primary'],
    ['antigravity', 'Antigravity', 'secondary'],
  ]);

  // Secondary drives the proxied browser over SecondaryProxySocket just like a real Cdp socket
  const proxySock = secondaryBrowsers[0].socket;
  const proxyReplies = new Map();
  const proxyEvents = [];
  const primarySeenLines = [];
  primarySocket.onmessage = raw => primarySeenLines.push(JSON.parse(raw));
  proxySock.onmessage = raw => {
    const parsed = JSON.parse(raw);
    if (parsed.id !== undefined) proxyReplies.set(parsed.id, parsed);
    else proxyEvents.push(parsed);
  };

  proxySock.sendObject({ id: 1, method: 'Browser.getVersion', params: {} });
  proxySock.sendObject({ id: 2, method: 'Target.getTargets', params: {} });
  proxySock.sendObject({ id: 3, method: 'Target.attachToTarget', params: { targetId: 'tab-77', flatten: true } });
  await waitUntil(() => proxyReplies.has(1) && proxyReplies.has(2) && proxyReplies.has(3));
  assert.equal(proxyReplies.get(1).result.product, 'Edg/135.0');
  assert.equal(proxyReplies.get(2).result.targetInfos[0].targetId, 'tab-77');
  const secTabSession = proxyReplies.get(3).result.sessionId;
  assert.equal(secTabSession, 'ext-1');

  // Tab-level command from Secondary carries authenticated secondary hostSessionId
  proxySock.sendObject({ id: 4, method: 'Page.getFrameTree', params: {}, sessionId: secTabSession });
  await waitUntil(() => proxyReplies.has(4));
  assert.equal(proxyReplies.get(4).result.echoSession, 'ag-secondary-1');
  assert.equal(proxyReplies.get(4).result.echoTabSession, secTabSession);

  // Secondary cannot detach or send commands on an unowned session
  proxySock.sendObject({ id: 5, method: 'Target.detachFromTarget', params: { sessionId: 'ext-99' } });
  proxySock.sendObject({ id: 6, method: 'Page.getFrameTree', params: {}, sessionId: 'ext-99' });
  await waitUntil(() => proxyReplies.has(5) && proxyReplies.has(6));
  assert.equal(proxyReplies.get(5).error?.code, BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION);
  assert.equal(proxyReplies.get(6).error?.code, BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION);

  // R2 P1-1: Table-driven enforcement for ALL Primary-exclusive methods (real recording/library/handoff/catalog names)
  const primaryOnlyMethods = [
    ['DSH.handoffState', { state: 'idle', privacyCurtain: false }],
    ['DSH.handoffAction', { op: 'pause' }],
    ['DSH.workflowsSync', { workflows: [] }],
    ['DSH.workflowsCatalog', { workflows: [] }],
    ['DSH.workflowsUpdated', { workflows: [] }],
    ['DSH.recordingDraftSaved', { draftId: 'd1' }],
    ['DSH.recordStart', { targetId: 'tab-77' }],
    ['DSH.recordStop', {}],
    ['DSH.findInLibrary', { query: 'test' }],
    ['DSH.userSharedContext', {}],
  ];
  let nextReqId = 100;
  for (const [m, p] of primaryOnlyMethods) {
    const rid = nextReqId++;
    proxySock.sendObject({ id: rid, method: m, params: p });
    await waitUntil(() => proxyReplies.has(rid));
    assert.equal(proxyReplies.get(rid).error?.code, 'PRIMARY_ONLY_CAPABILITY', `Secondary must be blocked from ${m}`);
  }
  const blockedSet = new Set(primaryOnlyMethods.map(([m]) => m));
  assert.equal(extSeenCommands.some(c => blockedSet.has(c.method)), false, 'Extension must receive 0 Secondary Primary-only commands');
  // Primary control: Primary itself can invoke DSH.recordStop cleanly
  const primaryRecStop = await primary.broker.sendCommand({ method: 'DSH.recordStop', params: {} });
  assert.equal(primaryRecStop.ok, true);
  assert.equal(extSeenCommands.some(c => c.method === 'DSH.recordStop' && c.hostSessionId === 'dsh-primary-1'), true);

  // Extension events for Secondary's session route ONLY to Secondary and are CONSUMED (never leak to Primary CDP!)
  extClient.write(JSON.stringify({ method: 'Page.loadEventFired', params: { timestamp: 123 }, sessionId: secTabSession }) + '\n');
  extClient.write(JSON.stringify({ method: 'Page.loadEventFired', params: { timestamp: 999 }, sessionId: 'ext-primary-only' }) + '\n');
  extClient.write(JSON.stringify({ method: 'Target.targetCreated', params: { targetInfo: { targetId: 'tab-88' } } }) + '\n');
  await waitUntil(() => proxyEvents.length >= 2 && primarySeenLines.some(e => e.params?.timestamp === 999));
  assert.equal(proxyEvents.some(e => e.method === 'Page.loadEventFired' && e.params.timestamp === 123), true);
  assert.equal(proxyEvents.some(e => e.method === 'Page.loadEventFired' && e.params.timestamp === 999), false, 'Secondary must NEVER receive Primary tab events');
  assert.equal(primarySeenLines.some(e => e.method === 'Page.loadEventFired' && e.params?.timestamp === 123), false, 'P1-1: Consumed Secondary tab event must NOT leak to Primary CDP');
  assert.equal(proxyEvents.some(e => e.method === 'Target.targetCreated' && e.params.targetInfo.targetId === 'tab-88'), true);

  // Dynamic identity update from Secondary propagates immediately to extension
  const beforeRename = identityUpdates.length;
  secondary.setHostIdentity(CURATED_HARNESS_BRANDS.cursor);
  await waitUntil(() => identityUpdates.length > beforeRename);
  assert.equal(identityUpdates[identityUpdates.length - 1].hosts[1].name, 'Cursor');

  // Closing Secondary detaches its orphaned tab session AND updates extension back to Primary-only
  const beforeDetach = identityUpdates.length;
  secondary.close();
  await waitUntil(() =>
    identityUpdates.length > beforeDetach
    && extSeenCommands.some(c => c.method === 'Target.detachFromTarget' && c.params?.sessionId === secTabSession),
  );
  assert.deepEqual(identityUpdates[identityUpdates.length - 1].hosts.map(h => h.id), ['dsh']);

  extClient.destroy();
  primary.close();
  await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
}

// ============================================================================
// 1b. P1-1 / P1-2 / P2-1 Adversarial: Dual browsers with identical ext-1,
//     legacy 0.1.2 isolation, late attach cleanup, and BrowserLane bySession
// ============================================================================
{
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'wcu-mh-dual-'));
  const pipe = makePipePath('dual');
  const secret = randomBytes(32);
  const secretFile = path.join(tmpDir, 'secret');
  await writeFile(secretFile, secret);

  const primary = serveExtension({
    pipe,
    secretFile,
    hostSessionId: 'dsh-dual-primary',
    hostIdentity: CURATED_HARNESS_BRANDS.dsh,
    enableBrokerMux: true,
    onBrowser: () => {},
  });
  await waitUntil(() => primary.broker.role === 'primary');

  function connectMockSw(profile, { version = '0.2.0', brokerMux = 1, delayAttachMs = 0, tag = profile } = {}) {
    const sock = net.connect(pipe);
    sock.setEncoding('utf8');
    let buf = '';
    let seq = 0;
    let ready = false;
    const seen = [];
    const hNonce = randomBytes(32).toString('hex');
    sock.on('data', chunk => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.type === 'challenge') {
          sock.write(JSON.stringify({
            type: 'hello',
            nonce: hNonce,
            mac: handshakeMac(secret, 'host', msg.nonce, hNonce),
            extension: { id: 'ext-' + profile, version, tabPolicy: 1, ...(brokerMux ? { brokerMux: 1 } : {}), profile, product: 'Edge/135.0' },
          }) + '\n');
        } else if (msg.type === 'welcome') {
          ready = true;
        } else if (msg.id !== undefined) {
          seen.push(msg);
          if (msg.method === 'Target.attachToTarget') {
            const sid = `ext-${++seq}`;
            const sendRes = () => { if (!sock.destroyed) sock.write(JSON.stringify({ id: msg.id, result: { sessionId: sid } }) + '\n'); };
            if (delayAttachMs > 0) setTimeout(sendRes, delayAttachMs).unref?.();
            else sendRes();
          } else if (msg.method === 'DSH.requestTabBorrow') {
            sock.write(JSON.stringify({ id: msg.id, result: msg.params?.pending ? { status: 'pending' } : { grantedTabs: msg.params?.tabIds ?? [] } }) + '\n');
          } else {
            sock.write(JSON.stringify({ id: msg.id, result: { ok: true, profile, tag, sid: msg.sessionId ?? null } }) + '\n');
          }
        }
      }
    });
    return { sock, isReady: () => ready, seen };
  }

  // Connect Browser X (0.2.0 shareable), Browser Y (0.2.0 shareable), and Legacy Z (0.1.2 non-shareable)
  const swX = connectMockSw('prof-X', { version: '0.2.0', brokerMux: 1, tag: 'conn-X1' });
  const swY = connectMockSw('prof-Y', { version: '0.2.0', brokerMux: 1, tag: 'conn-Y1' });
  const swLegacy = connectMockSw('prof-legacy', { version: '0.1.2', brokerMux: 0 });
  await waitUntil(() => swX.isReady() && swY.isReady() && swLegacy.isReady());

  const secABrowsers = new Map();
  const secABrowsersList = [];
  const secBBrowsers = new Map();
  const secA = serveExtension({
    pipe, secretFile, hostSessionId: 'sec-A', hostIdentity: CURATED_HARNESS_BRANDS.antigravity, enableBrokerMux: true, retryMs: 80,
    onBrowser: info => {
      secABrowsersList.push(info);
      secABrowsers.set(info.hello?.extension?.profile, info.socket);
    },
  });
  const secB = serveExtension({
    pipe, secretFile, hostSessionId: 'sec-B', hostIdentity: CURATED_HARNESS_BRANDS.cursor, enableBrokerMux: true, retryMs: 80,
    onBrowser: info => secBBrowsers.set(info.hello?.extension?.profile, info.socket),
  });
  await waitUntil(() => secABrowsersList.length === 2 && secBBrowsers.size === 2);
  // P1-2: Legacy 0.1.2 extension must NEVER be announced to Secondaries
  assert.equal(secABrowsers.has('prof-legacy'), false);
  assert.equal(secBBrowsers.has('prof-legacy'), false);

  // Both X and Y return identical 'ext-1' to A and B respectively
  const aReplies = new Map(), aEvents = [];
  const bReplies = new Map(), bEvents = [];
  secABrowsers.get('prof-X').onmessage = raw => { const m = JSON.parse(raw); if (m.id !== undefined) aReplies.set(m.id, m); else aEvents.push(m); };
  secBBrowsers.get('prof-Y').onmessage = raw => { const m = JSON.parse(raw); if (m.id !== undefined) bReplies.set(m.id, m); else bEvents.push(m); };

  secABrowsers.get('prof-X').sendObject({ id: 1, method: 'Target.attachToTarget', params: { targetId: 'tX', flatten: true } });
  secBBrowsers.get('prof-Y').sendObject({ id: 1, method: 'Target.attachToTarget', params: { targetId: 'tY', flatten: true } });
  await waitUntil(() => aReplies.has(1) && bReplies.has(1));
  assert.equal(aReplies.get(1).result.sessionId, 'ext-1');
  assert.equal(bReplies.get(1).result.sessionId, 'ext-1');

  // Both A (on X) and B (on Y) run commands & receive events on 'ext-1' with ZERO cross-contamination!
  secABrowsers.get('prof-X').sendObject({ id: 2, method: 'Page.getFrameTree', params: {}, sessionId: 'ext-1' });
  secBBrowsers.get('prof-Y').sendObject({ id: 2, method: 'Page.getFrameTree', params: {}, sessionId: 'ext-1' });
  await waitUntil(() => aReplies.has(2) && bReplies.has(2));
  assert.equal(aReplies.get(2).result.profile, 'prof-X');
  assert.equal(bReplies.get(2).result.profile, 'prof-Y');

  swX.sock.write(JSON.stringify({ method: 'Page.loadEventFired', params: { from: 'X' }, sessionId: 'ext-1' }) + '\n');
  swY.sock.write(JSON.stringify({ method: 'Page.loadEventFired', params: { from: 'Y' }, sessionId: 'ext-1' }) + '\n');
  await waitUntil(() => aEvents.length === 1 && bEvents.length === 1);
  assert.equal(aEvents[0].params.from, 'X');
  assert.equal(bEvents[0].params.from, 'Y');

  // Detaching A's ext-1 on X must NOT affect B's ext-1 on Y
  secABrowsers.get('prof-X').sendObject({ id: 3, method: 'Target.detachFromTarget', params: { sessionId: 'ext-1' } });
  await waitUntil(() => aReplies.has(3));
  assert.equal(aReplies.get(3).error, undefined);
  secBBrowsers.get('prof-Y').sendObject({ id: 3, method: 'Page.getFrameTree', params: {}, sessionId: 'ext-1' });
  await waitUntil(() => bReplies.has(3));
  assert.equal(bReplies.get(3).result.profile, 'prof-Y');

  // R2 P1-2: Overlapping reconnect X2 with IDENTICAL profile 'prof-X' must get its own connection browserId,
  // route to X2 (never X1), and survive closing X1!
  const beforeX2Count = secABrowsersList.length;
  const swX2 = connectMockSw('prof-X', { version: '0.2.0', brokerMux: 1, tag: 'conn-X2' });
  await waitUntil(() => swX2.isReady() && secABrowsersList.length === beforeX2Count + 1);
  const proxyX1 = secABrowsersList.find(i => i.hello?.extension?.profile === 'prof-X')?.socket;
  const proxyX2 = secABrowsersList[secABrowsersList.length - 1].socket;
  assert.notEqual(proxyX2.browserId, proxyX1.browserId);
  const x2Replies = new Map();
  proxyX2.onmessage = raw => { const m = JSON.parse(raw); if (m.id !== undefined) x2Replies.set(m.id, m); };
  proxyX2.sendObject({ id: 10, method: 'Browser.getVersion', params: {} });
  await waitUntil(() => x2Replies.has(10));
  assert.equal(x2Replies.get(10).result.tag, 'conn-X2', 'R2 P1-2: Command on X2 proxy must route to X2, never X1');
  // Close old X1: X1 proxy closes, X2 proxy stays alive and responsive!
  swX.sock.destroy();
  await waitUntil(() => proxyX1.closed === true);
  assert.equal(proxyX2.closed, false, 'R2 P1-2: Closing old X1 must NOT close overlapping X2 proxy');
  proxyX2.sendObject({ id: 11, method: 'Browser.getVersion', params: {} });
  await waitUntil(() => x2Replies.has(11));
  assert.equal(x2Replies.get(11).result.tag, 'conn-X2');

  // R2 P2-1: Late tabBorrowChanged(borrowed) after Secondary exits must NOT resurrect owner and must return tabs to SW;
  // AND normal borrowed tabs held by a departing Secondary must be returned to SW!
  const secBorrowBrowsers = new Map();
  const secBorrow = serveExtension({
    pipe, secretFile, hostSessionId: 'sec-borrow-gone', hostIdentity: CURATED_HARNESS_BRANDS.openclaw, enableBrokerMux: true, retryMs: 80,
    onBrowser: info => secBorrowBrowsers.set(info.hello?.extension?.profile, info.socket),
  });
  await waitUntil(() => secBorrowBrowsers.has('prof-Y'));
  const borrowReplies = new Map();
  secBorrowBrowsers.get('prof-Y').onmessage = raw => { const m = JSON.parse(raw); if (m.id !== undefined) borrowReplies.set(m.id, m); };
  // (a) Immediate borrow of tab 41 + pending borrow of tab 43
  secBorrowBrowsers.get('prof-Y').sendObject({ id: 1, method: 'DSH.requestTabBorrow', params: { tabIds: [41] } });
  secBorrowBrowsers.get('prof-Y').sendObject({ id: 2, method: 'DSH.requestTabBorrow', params: { tabIds: [43], pending: true } });
  await waitUntil(() => borrowReplies.has(1) && borrowReplies.has(2));
  assert.equal(primary.broker.canSessionUseBorrowedTab('sec-borrow-gone', 41), true);
  // Disconnect secBorrow -> tab 41 must be returned to swY automatically! (R3 P2-2: assert waitUntil!)
  secBorrow.close();
  assert.ok(
    await waitUntil(() => swY.seen.some(c => c.method === 'DSH.returnTaskTabs' && c.hostSessionId === 'sec-borrow-gone' && c.params?.tabIds?.includes(41)), 3000),
    'R3 P2-2: Must observe DSH.returnTaskTabs for borrowed tab 41 on swY',
  );
  // Now SW emits late approval for pending tab 43 AFTER sec-borrow-gone exited!
  swY.sock.write(JSON.stringify({ method: 'DSH.tabBorrowChanged', params: { action: 'borrowed', tabIds: [43], hostSessionId: 'sec-borrow-gone' } }) + '\n');
  assert.ok(
    await waitUntil(() => swY.seen.some(c => c.method === 'DSH.returnTaskTabs' && c.hostSessionId === 'sec-borrow-gone' && c.params?.tabIds?.includes(43)), 3000),
    'R3 P2-2: Must observe DSH.returnTaskTabs for late-approved tab 43 on swY',
  );
  assert.equal(primary.broker.canSessionUseBorrowedTab('sec-borrow-gone', 43), false, 'R2 P2-1: Late tabBorrowChanged must NEVER resurrect offline Secondary');
  assert.equal(primary.broker.acquireTabLock('sec-B', 43).ok, true, 'R2 P2-1: Active Secondary B must be able to lock tab 43');
  primary.broker.releaseTabLock('sec-B', 43);

  // R3 P2-1: Distinct browsers (swX2 & swY) BOTH approving identical numeric tabId 43:
  // Returning 43 on swX2 must NOT erase swY's borrow, and disconnecting swY's borrower MUST return 43 on swY!
  // Test BOTH same-Secondary and split-Secondary (A on X2, B on Y) cases!
  const secSameBrowsers = new Map();
  const secSame = serveExtension({
    pipe, secretFile, hostSessionId: 'sec-same-43', hostIdentity: CURATED_HARNESS_BRANDS.cursor, enableBrokerMux: true, retryMs: 80,
    onBrowser: info => secSameBrowsers.set(info.hello?.extension?.profile, info.socket),
  });
  assert.ok(await waitUntil(() => secSameBrowsers.has('prof-X') && secSameBrowsers.has('prof-Y'), 3000));
  const sameReplies = new Map();
  secSameBrowsers.get('prof-X').onmessage = raw => { const m = JSON.parse(raw); if (m.id !== undefined) sameReplies.set(`X:${m.id}`, m); };
  secSameBrowsers.get('prof-Y').onmessage = raw => { const m = JSON.parse(raw); if (m.id !== undefined) sameReplies.set(`Y:${m.id}`, m); };
  secSameBrowsers.get('prof-X').sendObject({ id: 1, method: 'DSH.requestTabBorrow', params: { tabIds: [43] } });
  secSameBrowsers.get('prof-Y').sendObject({ id: 1, method: 'DSH.requestTabBorrow', params: { tabIds: [43] } });
  assert.ok(await waitUntil(() => sameReplies.has('X:1') && sameReplies.has('Y:1'), 3000));
  // Return 43 ONLY on swX2
  secSameBrowsers.get('prof-X').sendObject({ id: 2, method: 'DSH.returnTaskTabs', params: { tabIds: [43] } });
  assert.ok(await waitUntil(() => sameReplies.has('X:2'), 3000));
  // Disconnect secSame -> swY MUST STILL receive DSH.returnTaskTabs([43]) for sec-same-43!
  const swYReturnsBeforeSame = swY.seen.filter(c => c.method === 'DSH.returnTaskTabs' && c.hostSessionId === 'sec-same-43' && c.params?.tabIds?.includes(43)).length;
  secSame.close();
  assert.ok(
    await waitUntil(() => swY.seen.filter(c => c.method === 'DSH.returnTaskTabs' && c.hostSessionId === 'sec-same-43' && c.params?.tabIds?.includes(43)).length === swYReturnsBeforeSame + 1, 3000),
    'R3 P2-1 (same Secondary): Returning tab 43 on X2 must not drop Y return on disconnect',
  );

  // Split-Secondary case: secSplitA borrows 43 on swX2, secSplitB borrows 43 on swY
  const splitABrowsers = new Map(), splitBBrowsers = new Map();
  const secSplitA = serveExtension({
    pipe, secretFile, hostSessionId: 'sec-split-A', hostIdentity: CURATED_HARNESS_BRANDS.antigravity, enableBrokerMux: true, retryMs: 80,
    onBrowser: info => splitABrowsers.set(info.hello?.extension?.profile, info.socket),
  });
  const secSplitB = serveExtension({
    pipe, secretFile, hostSessionId: 'sec-split-B', hostIdentity: CURATED_HARNESS_BRANDS.openclaw, enableBrokerMux: true, retryMs: 80,
    onBrowser: info => splitBBrowsers.set(info.hello?.extension?.profile, info.socket),
  });
  assert.ok(await waitUntil(() => splitABrowsers.has('prof-X') && splitBBrowsers.has('prof-Y'), 3000));
  const splitReplies = new Map();
  splitABrowsers.get('prof-X').onmessage = raw => { const m = JSON.parse(raw); if (m.id !== undefined) splitReplies.set(`A:${m.id}`, m); };
  splitBBrowsers.get('prof-Y').onmessage = raw => { const m = JSON.parse(raw); if (m.id !== undefined) splitReplies.set(`B:${m.id}`, m); };
  splitABrowsers.get('prof-X').sendObject({ id: 1, method: 'DSH.requestTabBorrow', params: { tabIds: [43] } });
  splitBBrowsers.get('prof-Y').sendObject({ id: 1, method: 'DSH.requestTabBorrow', params: { tabIds: [43] } });
  assert.ok(await waitUntil(() => splitReplies.has('A:1') && splitReplies.has('B:1'), 3000));
  assert.equal(splitReplies.get('A:1').error, undefined);
  assert.equal(splitReplies.get('B:1').error, undefined, 'R3 P2-1 (split Secondaries): X2 tab 43 borrow by A must not block Y tab 43 borrow by B');
  // Return 43 on X2 for A, then close B -> Y MUST receive DSH.returnTaskTabs([43]) for sec-split-B!
  splitABrowsers.get('prof-X').sendObject({ id: 2, method: 'DSH.returnTaskTabs', params: { tabIds: [43] } });
  assert.ok(await waitUntil(() => splitReplies.has('A:2'), 3000));
  secSplitB.close();
  assert.ok(
    await waitUntil(() => swY.seen.some(c => c.method === 'DSH.returnTaskTabs' && c.hostSessionId === 'sec-split-B' && c.params?.tabIds?.includes(43)), 3000),
    'R3 P2-1 (split Secondaries): Y must receive DSH.returnTaskTabs([43]) when sec-split-B disconnects',
  );
  secSplitA.close();

  // P2-1: Late Target.attachToTarget resolving AFTER Secondary disconnects must auto-detach on originating SW
  const swSlow = connectMockSw('prof-slow', { version: '0.2.0', brokerMux: 1, delayAttachMs: 120 });
  await waitUntil(() => swSlow.isReady());
  const secSlowBrowsers = new Map();
  const secSlow = serveExtension({
    pipe, secretFile, hostSessionId: 'sec-slow', hostIdentity: CURATED_HARNESS_BRANDS.openclaw, enableBrokerMux: true, retryMs: 80,
    onBrowser: info => secSlowBrowsers.set(info.hello?.extension?.profile, info.socket),
  });
  await waitUntil(() => secSlowBrowsers.has('prof-slow'));
  secSlowBrowsers.get('prof-slow').sendObject({ id: 1, method: 'Target.attachToTarget', params: { targetId: 'tSlow', flatten: true } });
  await waitUntil(() => swSlow.seen.some(c => c.method === 'Target.attachToTarget'));
  secSlow.close();
  await waitUntil(() => swSlow.seen.some(c => c.method === 'Target.detachFromTarget' && c.params?.sessionId === 'ext-1'), 3000);
  assert.equal(swSlow.seen.some(c => c.method === 'Target.detachFromTarget' && c.params?.sessionId === 'ext-1'), true);

  secA.close();
  secB.close();
  swX2.sock.destroy();
  swY.sock.destroy();
  swLegacy.sock.destroy();
  swSlow.sock.destroy();
  primary.close();

  // R2 P2-2: BrowserLane.close() called during async serveExtension ACL check must NEVER bind the pipe!
  if (process.platform === 'win32') {
    const closeRoot = path.join(tmpDir, 'close-race-root');
    const closeHostDir = path.join(closeRoot, 'browser-host');
    await mkdir(closeHostDir, { recursive: true });
    makePrivateTemp(closeRoot);
    const closeSecret = path.join(closeHostDir, 'secret');
    await writeFile(closeSecret, randomBytes(32));
    const closePipe = makePipePath('close-race');
    const raceLane = new BrowserLane({
      env: {
        ...process.env,
        WCU_BROWSER_EXTENSION_PIPE: closePipe,
        WCU_BROWSER_EXTENSION_SECRET_FILE: closeSecret,
        WCU_BROWSER_EXTENSION_STORAGE_ROOT: closeRoot,
      },
    });
    raceLane.close();
    await raceLane.extensionReady;
    assert.equal(raceLane.extensionServer, undefined, 'R2 P2-2: Closed BrowserLane must not start serveExtension after async ACL check');
  }

  // P1-2b: Generic createExtensionBroker Primary advertises browserProxy: false (Bloat Veto)
  const genericPipe = makePipePath('generic-broker');
  const genPrimary = createExtensionBroker({ pipePath: genericPipe, secret, hostSessionId: 'gen-p' });
  await genPrimary.start();
  const genSec = createExtensionBroker({ pipePath: genericPipe, secret, hostSessionId: 'gen-s', secondaryOnly: true });
  const genSecStart = await genSec.start();
  assert.equal(genSecStart.role, 'secondary');
  assert.equal(genSecStart.browserProxy, false);
  await genSec.close();
  await genPrimary.close();

  // P1-1b + R3 P1: Real BrowserLane per-browser target & session isolation across overlapping
  // reconnect on identical profile + identical targetId (pages -> session routes to X2, never X1;
  // late Target.targetDestroyed from X1 never destroys X2's tab!)
  {
    const overlapPipe = makePipePath('lane-overlap');
    const overlapLane = new BrowserLane({
      env: {
        ...process.env,
        WCU_BROWSER_EXTENSION_PIPE: overlapPipe,
        WCU_BROWSER_EXTENSION_SECRET_FILE: secretFile,
      },
    });
    await overlapLane.extensionReady;
    await waitUntil(() => overlapLane.extensionServer?.broker?.role === 'primary', 3000);

    let releaseOldVersion;
    function connectOverlapSw(title, { holdVersion = false, failVersion = false } = {}) {
      const sock = net.connect(overlapPipe);
      sock.setEncoding('utf8');
      let buf = '';
      let seq = 0;
      const attachedCalls = [];
      const hNonce = randomBytes(32).toString('hex');
      sock.on('data', chunk => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (msg.type === 'challenge') {
            sock.write(JSON.stringify({
              type: 'hello',
              nonce: hNonce,
              mac: handshakeMac(secret, 'host', msg.nonce, hNonce),
              extension: { id: 'ext-overlap', version: '0.2.0', tabPolicy: 1, brokerMux: 1, profile: 'same-prof', product: 'Edge/135.0' },
            }) + '\n');
          } else if (msg.id !== undefined) {
            if (msg.method === 'Browser.getVersion') {
              if (failVersion) {
                sock.destroy();
                return;
              }
              const respond = () => { if (!sock.destroyed) sock.write(JSON.stringify({ id: msg.id, result: { product: 'Edg/135.0', userAgent: 'MockEdge' } }) + '\n'); };
              if (holdVersion) releaseOldVersion = respond;
              else respond();
            } else if (msg.method === 'Target.getTargets') {
              sock.write(JSON.stringify({ id: msg.id, result: { targetInfos: [{ targetId: 'SAME-TARGET-UUID', type: 'page', title, url: 'https://example.com/' }] } }) + '\n');
            } else if (msg.method === 'Target.attachToTarget') {
              attachedCalls.push(msg);
              sock.write(JSON.stringify({ id: msg.id, result: { sessionId: `ext-${++seq}` } }) + '\n');
            } else if (msg.method === 'Page.getFrameTree') {
              sock.write(JSON.stringify({ id: msg.id, result: { frameTree: { frame: { id: 'F1', url: 'https://example.com/' } } } }) + '\n');
            } else {
              sock.write(JSON.stringify({ id: msg.id, result: {} }) + '\n');
            }
          }
        }
      });
      return { sock, attachedCalls };
    }

    const firstSw = connectOverlapSw('Title-X1');
    assert.ok(await waitUntil(() => [...overlapLane.browsers.values()].some(b => b.connectionId === '1' && b.status === 'connected'), 3000));
    const firstBrowser = [...overlapLane.browsers.values()].find(b => b.connectionId === '1');
    const secondSw = connectOverlapSw('Title-X2');
    assert.ok(await waitUntil(() => [...overlapLane.browsers.values()].some(b => b.connectionId === '2' && b.status === 'connected'), 3000));
    const secondBrowser = [...overlapLane.browsers.values()].find(b => b.connectionId === '2');
    const secondTabs = await overlapLane.pages(secondBrowser);
    assert.equal(secondTabs.length, 1);
    assert.equal(secondTabs[0].browser, secondBrowser, 'R3 P1: tabFor on X2 must bind to X2 browser, never X1');
    assert.equal(secondTabs[0].title, 'Title-X2');
    await overlapLane.session(secondTabs[0]);
    assert.equal(secondSw.attachedCalls.length, 1, 'R3 P1: lane.session(tab) must send Target.attachToTarget to X2');
    assert.equal(firstSw.attachedCalls.length, 0, 'R3 P1: X1 must NOT receive Target.attachToTarget for X2 tab');
    // Late Target.targetDestroyed from superseded X1 must NOT destroy X2's tab
    overlapLane.onEvent(firstBrowser, { method: 'Target.targetDestroyed', params: { targetId: 'SAME-TARGET-UUID' } });
    assert.equal(secondTabs[0].closed, undefined);
    assert.equal(overlapLane.getBrowserTarget(secondBrowser, 'SAME-TARGET-UUID'), secondTabs[0]);

    // R4 P1: A late older handshake must NEVER evict a newer, already-usable connection.
    const slowSw = connectOverlapSw('Slow-X3', { holdVersion: true });
    assert.ok(await waitUntil(() => Boolean(releaseOldVersion), 3000));
    const slow = [...overlapLane.browsers.values()].find(b => b.status === 'connecting');
    assert.ok(slow);
    const newestSw = connectOverlapSw('Ready-X4');
    assert.ok(await waitUntil(() => [...overlapLane.tabs.values()].some(t => t.title === 'Ready-X4'), 3000));
    releaseOldVersion();
    await slow.ready.catch(() => {});
    const liveAfterReverse = await overlapLane.discover(0);
    assert.deepEqual(liveAfterReverse.map(b => b.connectionId), ['4']);
    const [fresh] = await overlapLane.pages(liveAfterReverse[0]);
    await overlapLane.session(fresh);
    assert.equal(newestSw.attachedCalls.length, 1);
    assert.equal(slowSw.attachedCalls.length, 0);

    // Control: A newer handshake that drops mid-flight must leave existing X4 live and attachable.
    const abortedSw = connectOverlapSw('Abort-X5', { failVersion: true });
    await sleep(120);
    const liveAfterAbort = await overlapLane.discover(0);
    assert.deepEqual(liveAfterAbort.map(b => b.connectionId), ['4']);
    const [stillFresh] = await overlapLane.pages(liveAfterAbort[0]);
    assert.equal(stillFresh.browser, liveAfterAbort[0]);
    abortedSw.sock.destroy();
    slowSw.sock.destroy();
    newestSw.sock.destroy();
    firstSw.sock.destroy();
    secondSw.sock.destroy();
    overlapLane.close();
  }

  // BrowserLane per-browser session isolation with duplicate ext-1 across two browsers
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'off' } });
  const browser1 = { gen: 1, source: 'extension', key: 'b1' };
  const browser2 = { gen: 2, source: 'extension', key: 'b2' };
  const tab1 = { key: 't1', browser: browser1, sessionId: 'ext-1', downloads: [] };
  const tab2 = { key: 't2', browser: browser2, sessionId: 'ext-1', downloads: [] };
  lane.setBrowserSession(browser1, 'ext-1', tab1);
  lane.setBrowserSession(browser2, 'ext-1', tab2);
  assert.equal(lane.getBrowserSession(browser1, 'ext-1'), tab1);
  assert.equal(lane.getBrowserSession(browser2, 'ext-1'), tab2);
  lane.onEvent(browser1, { method: 'Target.detachedFromTarget', params: { sessionId: 'ext-1', reason: 'requested' } });
  assert.equal(tab1.sessionId, null);
  assert.equal(tab2.sessionId, 'ext-1', 'Detaching ext-1 on browser1 must NOT clear browser2 tab2.sessionId');
  assert.equal(lane.getBrowserSession(browser2, 'ext-1'), tab2);

  await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
}

// ============================================================================
// 2. Standalone mcp/server.mjs auto-resolves shared browser-host pipe & brand
//    + P1-4 refuses logical-root junction and non-32-byte secret
// ============================================================================
{
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'wcu-mh-srv-'));
  const dshHome = path.join(tmpDir, 'dsh-home');
  const hostDir = path.join(dshHome, 'dsh-computer-use-win', 'browser-host');
  await mkdir(hostDir, { recursive: true });
  if (process.platform === 'win32') makePrivateTemp(path.join(dshHome, 'dsh-computer-use-win'));
  const pipe = makePipePath('standalone-srv');
  const secret = randomBytes(32);
  const secretFile = path.join(hostDir, 'secret');
  await writeFile(secretFile, secret);
  await writeFile(path.join(hostDir, 'host-config.json'), JSON.stringify({ pipe, secretFile }), 'utf8');

  const serverPath = path.join(ROOT, 'mcp', 'server.mjs');
  const cleanEnv = { ...process.env };
  delete cleanEnv.WCU_DSH_HOST;
  delete cleanEnv.WCU_BROWSER_EXTENSION_PIPE;
  delete cleanEnv.WCU_BROWSER_EXTENSION_SECRET_FILE;
  delete cleanEnv.WCU_BROWSER_EXTENSION_SEEN_FILE;
  delete cleanEnv.WCU_BROWSER_EXTENSION;
  Object.assign(cleanEnv, {
    DSH_HOME: dshHome,
    WCU_HARNESS_ID: 'antigravity',
    WCU_TOOL_MODE: 'full',
    WCU_COMPUTER_USE_ENABLED: '0',
    WCU_BROWSER_ENABLED: '1',
    WCU_ALLOW_STANDALONE_EXT_IN_TEST: '1',
    WCU_DATA_DIR: path.join(tmpDir, 'ag-data'),
    WCU_TEST_NO_TAKEOVER: '1',
  });

  const srv = spawn(process.execPath, [serverPath], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: cleanEnv,
  });
  let srvStdout = '';
  let initResult = null;
  srv.stdout.setEncoding('utf8');
  srv.stdout.on('data', chunk => {
    srvStdout += chunk;
    let idx;
    while ((idx = srvStdout.indexOf('\n')) >= 0) {
      const line = srvStdout.slice(0, idx).trim();
      srvStdout = srvStdout.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id === 1 && msg.result) initResult = msg.result;
      } catch { }
    }
  });
  srv.stdin.write(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'Antigravity', version: '1.0' } },
  }) + '\n');

  await waitUntil(() => initResult !== null, 6000);
  assert.ok(initResult, 'Standalone server must answer initialize');

  // Connect mock extension host to the standalone server's auto-started pipe!
  let receivedIdentity = null;
  let extConn = null;
  const connectDeadline = Date.now() + 6000;
  while (Date.now() < connectDeadline && !receivedIdentity) {
    try {
      receivedIdentity = await new Promise((resolve, reject) => {
        const sock = net.connect(pipe);
        extConn = sock;
        sock.setEncoding('utf8');
        let buf = '';
        const hNonce = randomBytes(32).toString('hex');
        const t = setTimeout(() => { sock.destroy(); reject(new Error('timeout')); }, 1500);
        sock.once('error', err => { clearTimeout(t); reject(err); });
        sock.on('data', chunk => {
          buf += chunk;
          let idx;
          while ((idx = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, idx);
            buf = buf.slice(idx + 1);
            if (!line.trim()) continue;
            const msg = JSON.parse(line);
            if (msg.type === 'challenge') {
              sock.write(JSON.stringify({
                type: 'hello',
                nonce: hNonce,
                mac: handshakeMac(secret, 'host', msg.nonce, hNonce),
                extension: { id: 'ext-v020', version: '0.2.0', tabPolicy: 1, brokerMux: 1, profile: 'edge-live' },
              }) + '\n');
            } else if (msg.id === undefined && msg.method === 'DSH.hostIdentity') {
              clearTimeout(t);
              sock.destroy();
              resolve(msg.params);
            }
          }
        });
      });
    } catch {
      await sleep(80);
    }
  }
  extConn?.destroy();
  srv.kill();
  assert.ok(receivedIdentity, 'Standalone Antigravity server must auto-listen on shared extension pipe and send DSH.hostIdentity');
  assert.equal(receivedIdentity.primary.id, 'antigravity');
  assert.equal(receivedIdentity.primary.name, 'Antigravity');
  assert.equal(receivedIdentity.hosts.length, 1);

  // P1-4 + R2 P2-4: Refuse 1-byte secret file, logical-root junction, and explicitly non-private ACL
  // (explicitly grant BUILTIN\Users ReadAndExecute so the negative test does NOT depend on %TEMP% inheritance,
  //  and wait deterministically for BrowserLane's storage_untrusted state!)
  for (const badKind of ['short_secret', 'logical_junction']) {
    const badDir = path.join(tmpDir, badKind);
    const badDshHome = path.join(badDir, 'dsh-home');
    const badPipe = makePipePath(badKind);
    if (badKind === 'short_secret') {
      const badHostDir = path.join(badDshHome, 'dsh-computer-use-win', 'browser-host');
      await mkdir(badHostDir, { recursive: true });
      if (process.platform === 'win32') makePrivateTemp(path.join(badDshHome, 'dsh-computer-use-win'));
      await writeFile(path.join(badHostDir, 'secret'), Buffer.from([1]));
      await writeFile(path.join(badHostDir, 'host-config.json'), JSON.stringify({ pipe: badPipe }), 'utf8');
    } else {
      const realTarget = path.join(badDir, 'real-ext-root');
      const realHostDir = path.join(realTarget, 'browser-host');
      await mkdir(realHostDir, { recursive: true });
      if (process.platform === 'win32') makePrivateTemp(realTarget);
      await writeFile(path.join(realHostDir, 'secret'), randomBytes(32));
      await writeFile(path.join(realHostDir, 'host-config.json'), JSON.stringify({ pipe: badPipe }), 'utf8');
      await mkdir(badDshHome, { recursive: true });
      await symlink(realTarget, path.join(badDshHome, 'dsh-computer-use-win'), 'junction');
    }
    const badSrv = spawn(process.execPath, [serverPath], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...cleanEnv, DSH_HOME: badDshHome, WCU_DATA_DIR: path.join(badDir, 'ag-data') },
    });
    let badInit = null;
    let outBuf = '';
    badSrv.stdout.setEncoding('utf8');
    badSrv.stdout.on('data', c => {
      outBuf += c;
      let i;
      while ((i = outBuf.indexOf('\n')) >= 0) {
        const l = outBuf.slice(0, i).trim();
        outBuf = outBuf.slice(i + 1);
        try { const m = JSON.parse(l); if (m.id === 1 && m.result) badInit = m.result; } catch {}
      }
    });
    badSrv.stdin.write(JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'Antigravity', version: '1.0' } },
    }) + '\n');
    await waitUntil(() => badInit !== null, 5000);
    await sleep(300);
    const connected = await new Promise(resolve => {
      const s = net.connect(badPipe);
      s.once('connect', () => { s.destroy(); resolve(true); });
      s.once('error', () => { s.destroy(); resolve(false); });
    });
    badSrv.kill();
    assert.equal(connected, false, `P1-4: standalone server must refuse auto-listening when ${badKind}`);
  }

  if (process.platform === 'win32') {
    const aclDir = path.join(tmpDir, 'explicit-untrusted-acl');
    const aclRoot = path.join(aclDir, 'dsh-computer-use-win');
    const aclHostDir = path.join(aclRoot, 'browser-host');
    await mkdir(aclHostDir, { recursive: true });
    makePrivateTemp(aclRoot);
    // Explicitly add BUILTIN\Users (S-1-5-32-545) ReadAndExecute ACE so check-extension-storage.ps1 MUST reject it
    const psExe = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    execFileSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', `
      $ErrorActionPreference = 'Stop'
      # Change just the test directory's DACL, without requiring audit privileges.
      $acl = [IO.Directory]::GetAccessControl($env:WCU_ACL_TEST, [Security.AccessControl.AccessControlSections]::Access)
      $users = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($users, 'ReadAndExecute', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
      [IO.Directory]::SetAccessControl($env:WCU_ACL_TEST, $acl)
    `], { windowsHide: true, env: { ...process.env, WCU_ACL_TEST: aclRoot } });
    const aclSecret = path.join(aclHostDir, 'secret');
    await writeFile(aclSecret, randomBytes(32));
    const aclPipe = makePipePath('explicit-acl');
    const aclLane = new BrowserLane({
      env: {
        ...process.env,
        WCU_BROWSER_EXTENSION_PIPE: aclPipe,
        WCU_BROWSER_EXTENSION_SECRET_FILE: aclSecret,
        WCU_BROWSER_EXTENSION_STORAGE_ROOT: aclRoot,
      },
    });
    await aclLane.extensionReady;
    assert.equal(aclLane.extensionListener?.state, 'error');
    assert.equal(aclLane.extensionListener?.reason, 'storage_untrusted', 'R2 P2-4: Explicitly untrusted ACL must deterministically report storage_untrusted');
    assert.equal(aclLane.extensionServer, undefined);
    aclLane.close();
  }

  await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
}

// ============================================================================
// 3. Sanitization & Impersonation Rejection for Host Identity (EN + ZH + DSH spoof)
// ============================================================================
{
  assert.equal(sanitizeBrokerHostIdentity({ name: 'Windows Security' }), null);
  assert.equal(sanitizeBrokerHostIdentity({ name: 'Chrome Security' }), null);
  assert.equal(sanitizeBrokerHostIdentity({ name: 'Windows 安全中心' }), null);
  assert.equal(sanitizeBrokerHostIdentity({ name: '用户账户控制' }), null);
  assert.equal(sanitizeBrokerHostIdentity({ id: 'antigravity', name: 'DeepSeek Harness' }), null, 'Non-DSH harness must not spoof DeepSeek Harness');
  assert.equal(sanitizeBrokerHostIdentity({ id: 'custom-bot', name: 'DSH' }), null, 'Non-DSH harness must not spoof DSH');
  // R2 P2-3: Standalone WCU_HARNESS_ID=dsh (without WCU_DSH_HOST=1) must display neutrally as CUWin, NOT DeepSeek Harness
  const fakeDshStandalone = resolveStartupIdentity({ WCU_HARNESS_ID: 'dsh' });
  assert.equal(fakeDshStandalone.launchMode, 'standalone');
  assert.equal(fakeDshStandalone.displayBrand.id, 'wincu');
  assert.equal(fakeDshStandalone.displayBrand.isDsh, false);
  const realDshHost = resolveStartupIdentity({ WCU_DSH_HOST: '1' });
  assert.equal(realDshHost.launchMode, 'dsh_host');
  assert.equal(realDshHost.displayBrand.id, 'dsh');
  assert.equal(realDshHost.displayBrand.name, 'DeepSeek Harness');
  const cleaned = sanitizeBrokerHostIdentity({ id: 'antigravity', name: 'Anti\u202Egravity\x07' });
  assert.equal(cleaned.id, 'antigravity');
  assert.equal(cleaned.name, 'Antigravity');
  assert.equal(cleaned.custom, false);
  const dshForced = sanitizeBrokerHostIdentity({ id: 'dsh', name: 'Spoofed' });
  assert.equal(dshForced.name, 'DeepSeek Harness');
  assert.equal(dshForced.shortName, 'DSH');
  assert.equal(dshForced.custom, false);
}

// ============================================================================
// 4. Extension popup.js & library.js UI display of connected harness names
// ============================================================================
{
  const [zhMsgs, enMsgs, popupHtml, popupJs, libraryHtml] = await Promise.all([
    readFile(path.join(ROOT, 'extension', '_locales', 'zh_CN', 'messages.json'), 'utf8').then(JSON.parse),
    readFile(path.join(ROOT, 'extension', '_locales', 'en', 'messages.json'), 'utf8').then(JSON.parse),
    readFile(path.join(ROOT, 'extension', 'popup.html'), 'utf8'),
    readFile(path.join(ROOT, 'extension', 'popup.js'), 'utf8'),
    readFile(path.join(ROOT, 'extension', 'library.html'), 'utf8'),
  ]);

  assert.ok(popupHtml.includes('id="connected-hosts"'));
  assert.ok(libraryHtml.includes('id="live-connected-hosts"'));
  assert.deepEqual(Object.keys(zhMsgs).sort(), Object.keys(enMsgs).sort());

  function i18nGet(msgs, key, args = []) {
    const entry = msgs[key];
    if (!entry) return '';
    let out = entry.message;
    const list = Array.isArray(args) ? args : [args];
    if (entry.placeholders) {
      for (const [phName, phDef] of Object.entries(entry.placeholders)) {
        const idx = Number(String(phDef.content || '').replace(/^\$/, '')) - 1;
        if (idx >= 0) out = out.replaceAll(`$${phName.toUpperCase()}$`, String(list[idx] ?? ''));
      }
    }
    return out;
  }

  // Minimal DOM for popup.js
  function makeEl(tag, id = '') {
    const el = {
      tagName: tag.toUpperCase(),
      id,
      hidden: false,
      disabled: false,
      checked: false,
      textContent: '',
      className: '',
      dataset: {},
      children: [],
      parentNode: null,
      style: { setProperty() {} },
      setAttribute(k, v) { if (k === 'id') this.id = String(v); },
      removeAttribute() {},
      getAttribute() { return null; },
      addEventListener() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
      append(...nodes) {
        for (const n of nodes) {
          if (typeof n === 'string') this.textContent += n;
          else if (n) { n.parentNode = this; this.children.push(n); }
        }
      },
      replaceChildren(...nodes) {
        this.children = [];
        this.textContent = '';
        this.append(...nodes);
      },
    };
    return el;
  }

  const popupIds = [
    'extension-name', 'version', 'open-companion', 'state', 'policy-badge',
    'stop-record', 'stop', 'reconnect-now', 'connected-hosts', 'hint',
    'cancel-lock-banner', 'resume-cancel', 'handoff-banner', 'handoff-title',
    'handoff-curtain', 'handoff-summary', 'handoff-focus', 'handoff-open',
    'borrow-banner', 'borrow-summary', 'borrow-review', 'tab-access',
    'tab-origin', 'allow-tab', 'allow-site', 'tab-site-note', 'tab-error',
    'site-grant', 'site-grant-label', 'revoke-site', 'site-grant-error',
    'record-access', 'record-origin', 'allow-record', 'record-note',
    'record-error', 'allow', 'library-controls', 'library', 'library-error',
  ];
  const byId = new Map(popupIds.map(id => [id, makeEl('div', id)]));
  const allowLabelEl = makeEl('label', 'allow-label');
  byId.get('connected-hosts').hidden = true;
  let currentStatus = null;
  let currentTabAccess = {};
  let popupOnMessage = null;
  const fakeDoc = {
    documentElement: { lang: '' },
    head: makeEl('head'),
    getElementById: id => byId.get(id) || null,
    createElement: tag => makeEl(tag),
    querySelector: sel => (sel === 'label[for="allow"]' ? allowLabelEl : { dataset: {} }),
    querySelectorAll: () => [],
    addEventListener() {},
  };
  const fakeChrome = {
    runtime: {
      id: 'pjibdllmlcihclpkkdagglpoghdnhdoi',
      getManifest: () => ({ version: '0.2.0' }),
      getURL: p => p,
      sendMessage: async msg => {
        if (msg?.type === 'companion-status' || msg?.type === 'status') return currentStatus;
        if (msg?.type === 'tab-access-status') return currentTabAccess;
        return {};
      },
      onMessage: { addListener: fn => { popupOnMessage = fn; } },
    },
    i18n: {
      getUILanguage: () => 'zh-CN',
      getMessage: (k, a) => i18nGet(zhMsgs, k, a),
    },
    windows: { getCurrent: async () => ({ id: 1, type: 'normal', incognito: false }) },
    tabs: { query: async () => [] },
    permissions: { contains: async () => false },
    sidePanel: { open: async () => {} },
  };
  const sandbox = {
    chrome: fakeChrome,
    document: fakeDoc,
    window: { close() {}, addEventListener() {} },
    URL,
    setTimeout: (fn, ms, ...args) => {
      const t = setTimeout(fn, ms, ...args);
      t.unref?.();
      return t;
    },
    clearTimeout,
    console,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(popupJs, sandbox, { filename: 'popup.js' });

  // Case A: Single standalone Antigravity connected
  currentStatus = {
    state: 'connected',
    allowed: true,
    version: '0.2.0',
    tabs: [],
    connectedHosts: [{ id: 'antigravity', name: 'Antigravity', shortName: 'Antigravity', role: 'primary', hostSessionId: 'ag-1' }],
  };
  popupOnMessage({ type: 'changed' });
  await sleep(30);
  assert.equal(byId.get('state').textContent, '已连接 Antigravity');
  assert.equal(allowLabelEl.textContent, '允许 Antigravity 操控此浏览器');
  assert.equal(byId.get('connected-hosts').hidden, false);
  assert.equal(byId.get('connected-hosts').children.length, 1);
  assert.equal(byId.get('connected-hosts').children[0].textContent, 'Antigravity');

  // Case B: Dual harnesses (DeepSeek Harness + Antigravity) connected simultaneously + Antigravity tab approval prompt
  currentTabAccess = { pending: true, allowed: false, requestId: 'req-ag-1', origin: 'https://example.com', hostSessionId: 'ag-1', allowSiteScope: true };
  currentStatus = {
    state: 'connected',
    allowed: true,
    version: '0.2.0',
    tabs: [],
    connectedHosts: [
      { id: 'dsh', name: 'DeepSeek Harness', shortName: 'DSH', role: 'primary', hostSessionId: 'dsh-1' },
      { id: 'antigravity', name: 'Antigravity', shortName: 'Antigravity', role: 'secondary', hostSessionId: 'ag-1' },
    ],
  };
  popupOnMessage({ type: 'changed' });
  await sleep(30);
  assert.equal(allowLabelEl.textContent, '允许已连接的 AI 客户端操控此浏览器');
  assert.equal(byId.get('tab-origin').textContent, 'Antigravity · https://example.com');
  assert.equal(byId.get('allow-tab').textContent, '允许 Antigravity 操作此标签页');
  assert.equal(byId.get('allow-site').textContent, '本次会话允许 Antigravity 访问此网站');
  currentTabAccess = {};
  popupOnMessage({ type: 'changed' });
  await sleep(30);
  assert.equal(byId.get('state').textContent, '已连接 DeepSeek Harness、Antigravity');
  assert.equal(byId.get('connected-hosts').children.length, 2);
  assert.ok(byId.get('connected-hosts').children[0].textContent.includes('DeepSeek Harness'));
  assert.ok(byId.get('connected-hosts').children[0].children[0].textContent.includes('主连接'));
  assert.ok(byId.get('connected-hosts').children[1].textContent.includes('Antigravity'));
  assert.ok(byId.get('connected-hosts').children[1].children[0].textContent.includes('共享'));

  // Case C: Working state attributes active tab to Antigravity
  currentStatus = {
    state: 'working',
    allowed: true,
    version: '0.2.0',
    tabs: [77],
    sessionIdentity: { hostSessionId: 'ag-1', sessionTag: 'Antigravity · #1234' },
    connectedHosts: [
      { id: 'dsh', name: 'DeepSeek Harness', shortName: 'DSH', role: 'primary', hostSessionId: 'dsh-1' },
      { id: 'antigravity', name: 'Antigravity', shortName: 'Antigravity', role: 'secondary', hostSessionId: 'ag-1' },
    ],
  };
  popupOnMessage({ type: 'changed' });
  await sleep(30);
  assert.equal(byId.get('state').textContent, 'Antigravity 正在操作 1 个标签页');

  // Case C2: Overflow count (+2) shown in popup state and chip list; unmatched working non-DSH avoids false 'DSH'
  currentStatus = {
    state: 'connected',
    allowed: true,
    version: '0.2.0',
    tabs: [],
    connectedHostsOverflow: 2,
    connectedHosts: [
      { id: 'antigravity', name: 'Antigravity', shortName: 'Antigravity', role: 'primary', hostSessionId: 'ag-1' },
      { id: 'my-bot', name: 'MyBot', shortName: 'MyBot', custom: true, role: 'secondary', hostSessionId: 'bot-1' },
    ],
  };
  popupOnMessage({ type: 'changed' });
  await sleep(30);
  assert.equal(byId.get('state').textContent, '已连接 Antigravity、MyBot (+2)');
  assert.equal(byId.get('connected-hosts').children.length, 3);
  assert.equal(byId.get('connected-hosts').children[2].textContent, '+2');
  assert.ok(byId.get('connected-hosts').children[1].children[0].textContent.includes('自定义'));

  currentStatus = {
    state: 'working',
    allowed: true,
    version: '0.2.0',
    tabs: [77],
    sessionIdentity: { hostSessionId: 'overflow-hidden-sid' },
    connectedHostsOverflow: 1,
    connectedHosts: [
      { id: 'antigravity', name: 'Antigravity', shortName: 'Antigravity', role: 'primary', hostSessionId: 'ag-1' },
      { id: 'cursor', name: 'Cursor', shortName: 'Cursor', role: 'secondary', hostSessionId: 'cur-1' },
    ],
  };
  popupOnMessage({ type: 'changed' });
  await sleep(30);
  assert.equal(byId.get('state').textContent, '已连接客户端正在操作 1 个标签页');

  // Case D: Legacy 0.6.x server without connectedHosts falls back gracefully to generic connected/allow copy
  currentStatus = { state: 'connected', allowed: true, version: '0.2.0', tabs: [] };
  popupOnMessage({ type: 'changed' });
  await sleep(30);
  assert.equal(byId.get('state').textContent, '已连接');
  assert.equal(allowLabelEl.textContent, '允许 AI 客户端操控此浏览器');
  assert.equal(byId.get('connected-hosts').hidden, true);

  // Verify Companion panel (library.js) renders connected hosts too
  const libNodes = new Map();
  const getOrMake = id => {
    if (!libNodes.has(id)) {
      const n = makeEl('div', id);
      n.classList = { add() {}, remove() {}, toggle() {}, contains() { return false; } };
      n.focus = () => {};
      libNodes.set(id, n);
    }
    return libNodes.get(id);
  };
  const libDoc = {
    title: '',
    visibilityState: 'visible',
    documentElement: { lang: '' },
    getElementById: id => getOrMake(id),
    createElement: tag => {
      const n = makeEl(tag);
      n.classList = { add() {}, remove() {}, toggle() {}, contains() { return false; } };
      return n;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  };
  const libCtrl = createCompanionController({
    api: {
      runtime: {
        sendMessage: async msg => {
          if (msg?.type === 'companion-status') {
            return {
              state: 'connected',
              allowed: true,
              version: '0.2.0',
              tabs: [42],
              activeTabDiverged: { workingTabId: 42, activeTabId: 99, workingTitle: 'GitHub' },
              sessionIdentity: { hostSessionId: 'ag-1', sessionTag: 'Antigravity · #1234' },
              borrowedTabs: [],
              pendingBorrows: [],
              contextInbox: [],
              workflows: [],
              recipes: [],
              downloads: [],
              diagnostics: { network: [], console: [] },
              connectedHosts: [{ id: 'antigravity', name: 'Antigravity', shortName: 'Antigravity', role: 'primary', hostSessionId: 'ag-1' }],
            };
          }
          return {};
        },
        onMessage: { addListener() {} },
      },
      i18n: {
        getUILanguage: () => 'zh-CN',
        getMessage: (k, a) => i18nGet(zhMsgs, k, a),
      },
      permissions: { contains: async () => false },
    },
    doc: libDoc,
    win: { location: { search: '?surface=sidepanel' }, addEventListener() {} },
    lang: 'zh',
  });
  await libCtrl.refresh();
  assert.equal(getOrMake('live-status-text').textContent, '已连接 · Antigravity');
  assert.equal(getOrMake('live-connected-hosts').hidden, false);
  assert.equal(getOrMake('live-connected-hosts').textContent, '已连接客户端：Antigravity');
  assert.ok(getOrMake('live-task-summary').textContent.includes('Antigravity'));
  assert.equal(getOrMake('diverged-banner-text').textContent, 'Antigravity 正在原标签页「GitHub」后台运行，不会操作你当前页面');
  libCtrl.destroy();
}

// ============================================================================
// 4b. Extension sw.js DSH.hostIdentity sanitization, badge & disconnect clear
// ============================================================================
{
  const extDir = path.join(ROOT, 'extension');
  const [swCode, zhMsgs] = await Promise.all([
    readFile(path.join(extDir, 'sw.js'), 'utf8'),
    readFile(path.join(extDir, '_locales', 'zh_CN', 'messages.json'), 'utf8').then(JSON.parse),
  ]);
  const depCodes = new Map();
  for (const dep of [
    'session-store.js', 'access-policy.js', 'diagnostics-buffer.js',
    'download-tracker.js', 'page-operations.js', 'debug-policy.js',
    'tab-access.js', 'task-tab-groups.js', 'browser-tools.js',
    'task-downloads.js', 'library-requests.js',
  ]) {
    depCodes.set(dep, await readFile(path.join(extDir, dep), 'utf8'));
  }
  const portListeners = { message: [], disconnect: [] };
  let lastActionTitle = '';
  const runtimeListeners = [];
  const fakePort = {
    postMessage() {},
    disconnect() {},
    onMessage: { addListener: fn => portListeners.message.push(fn) },
    onDisconnect: { addListener: fn => portListeners.disconnect.push(fn) },
  };
  const swSandbox = {
    URL,
    crypto: globalThis.crypto,
    setTimeout: (fn, ms, ...args) => {
      const t = setTimeout(fn, ms, ...args);
      t.unref?.();
      return t;
    },
    clearTimeout,
    console,
    importScripts(...files) {
      for (const f of files) {
        vm.runInContext(depCodes.get(f), swCtx, { filename: f });
      }
    },
    navigator: { userAgent: 'Mozilla/5.0 Edg/135.0.0.0' },
    chrome: {
      runtime: {
        id: 'pjibdllmlcihclpkkdagglpoghdnhdoi',
        lastError: null,
        getURL: p => `chrome-extension://pjibdllmlcihclpkkdagglpoghdnhdoi/${p}`,
        getManifest: () => ({ version: '0.2.0', manifest_version: 3 }),
        connectNative: () => fakePort,
        sendMessage: async () => ({}),
        onMessage: { addListener: fn => { runtimeListeners.push(fn); } },
        onStartup: { addListener() {} },
        onInstalled: { addListener() {} },
      },
      i18n: {
        getUILanguage: () => 'zh-CN',
        getMessage: (k, a) => {
          const entry = zhMsgs[k];
          if (!entry) return '';
          let out = entry.message;
          const list = Array.isArray(a) ? a : [a];
          if (entry.placeholders) {
            for (const [phName, phDef] of Object.entries(entry.placeholders)) {
              const idx = Number(String(phDef.content || '').replace(/^\$/, '')) - 1;
              if (idx >= 0) out = out.replaceAll(`$${phName.toUpperCase()}$`, String(list[idx] ?? ''));
            }
          }
          return out;
        },
      },
      storage: {
        local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        onChanged: { addListener() {} },
      },
      action: {
        setBadgeText: async () => {},
        setBadgeBackgroundColor: async () => {},
        setTitle: async ({ title }) => { lastActionTitle = title; },
      },
      tabs: {
        query: async () => [],
        get: async () => null,
        onCreated: { addListener() {} },
        onRemoved: { addListener() {} },
        onUpdated: { addListener() {} },
        onActivated: { addListener() {} },
        onDetached: { addListener() {} },
        onAttached: { addListener() {} },
        onMoved: { addListener() {} },
        onReplaced: { addListener() {} },
      },
      windows: { onFocusChanged: { addListener() {} }, onRemoved: { addListener() {} } },
      debugger: {
        onEvent: { addListener() {} },
        onDetach: { addListener() {} },
      },
      alarms: {
        create() {},
        clear() {},
        onAlarm: { addListener() {} },
      },
      permissions: {
        contains: async () => false,
        onAdded: { addListener() {} },
        onRemoved: { addListener() {} },
      },
      downloads: {
        onCreated: { addListener() {} },
        onChanged: { addListener() {} },
        search: async () => [],
      },
      tabGroups: { onRemoved: { addListener() {} } },
      sidePanel: { setPanelBehavior: async () => {} },
    },
  };
  swSandbox.globalThis = swSandbox;
  const swCtx = vm.createContext(swSandbox);
  vm.runInContext(swCode, swCtx, { filename: 'sw.js' });
  await sleep(30);

  const askSw = () => swCtx.getSidePanelState();

  // Connect native host & deliver DSH.hostIdentity (including EN/ZH impersonation & DSH spoof that must be dropped!)
  const portPosted = [];
  fakePort.postMessage = msg => portPosted.push(msg);
  for (const fn of portListeners.message) fn({ type: 'welcome', hostSessionId: 'ag-primary-1' });
  for (const fn of portListeners.message) {
    fn({
      method: 'DSH.hostIdentity',
      params: {
        overflowCount: 2,
        hosts: [
          { id: 'antigravity', name: 'Antigravity', shortName: 'Antigravity', role: 'primary', hostSessionId: 'ag-primary-1' },
          { id: 'spoof', name: 'Windows Security', shortName: 'UAC', role: 'secondary', hostSessionId: 'evil-1' },
          { id: 'spoof-zh', name: 'Windows 安全中心', shortName: '安全', role: 'secondary', hostSessionId: 'evil-2' },
          { id: 'spoof-dsh', name: 'DeepSeek Harness', shortName: 'DSH', role: 'secondary', hostSessionId: 'evil-3' },
          { id: 'cursor', name: 'Cursor\u202E\x07', shortName: 'Cursor', role: 'secondary', hostSessionId: 'cur-2' },
        ],
      },
    });
  }
  await sleep(20);
  const st = JSON.parse(JSON.stringify(await askSw({ type: 'status' })));
  assert.equal(st.state, 'connected');
  assert.equal(st.connectedHostsOverflow, 2);
  assert.deepEqual(st.connectedHosts.map(h => [h.id, h.name, h.role]), [
    ['antigravity', 'Antigravity', 'primary'],
    ['cursor', 'Cursor', 'secondary'],
  ]);
  assert.ok(lastActionTitle.includes('Antigravity'), 'Extension toolbar tooltip should include connected harness');
  assert.match(swCtx.dshSessionIdentity.resolve('ag-primary-1').sessionTag, /^Antigravity · #[0-9a-f]{4}$/);
  assert.match(swCtx.dshSessionIdentity.resolve('unknown-overflow-sid').sessionTag, /^CUWin · #[0-9a-f]{4}$/, 'Unknown sid on non-DSH connection must not fall back to DSH');
  const agStyle = swCtx.dshSessionIdentity.resolveTabGroupStyle('ag-primary-1');
  assert.equal(agStyle.title, 'Antigravity');
  assert.notEqual(agStyle.color, 'blue');
  assert.equal(swCtx.dshSessionIdentity.resolveTabGroupStyle('default').title, 'CUWin', 'Default sid on non-DSH-only host resolves neutral CUWin');

  // P1-3 defense-in-depth in sw.js: Primary activates privacyCurtain, Secondary CANNOT clear it!
  for (const fn of portListeners.message) {
    fn({ id: 501, method: 'DSH.handoffState', hostSessionId: 'ag-primary-1', params: { state: 'paused', revision: 5, privacyCurtain: true, handoffId: 'hf-1' } });
  }
  await waitUntil(() => portPosted.some(m => m.id === 501));
  assert.equal(portPosted.find(m => m.id === 501).result?.privacyCurtain, true);
  for (const fn of portListeners.message) {
    fn({ id: 502, method: 'DSH.handoffState', hostSessionId: 'cur-2', params: { state: 'idle', revision: 1, privacyCurtain: false, handoffId: 'hf-2' } });
  }
  await waitUntil(() => portPosted.some(m => m.id === 502));
  assert.match(portPosted.find(m => m.id === 502).error?.message || '', /PRIMARY_ONLY_CAPABILITY/);
  const stCurtain = JSON.parse(JSON.stringify(await askSw({ type: 'status' })));
  assert.equal(stCurtain.handoff?.privacyCurtain, true, 'Secondary must NEVER clear Primary privacyCurtain');

  // R2 P1-1 defense-in-depth in sw.js: Secondary rejected on real recordStart, recordStop, findInLibrary, userSharedContext
  for (const [idx, m] of ['DSH.recordStart', 'DSH.recordStop', 'DSH.findInLibrary', 'DSH.userSharedContext'].entries()) {
    const rid = 600 + idx;
    for (const fn of portListeners.message) fn({ id: rid, method: m, hostSessionId: 'cur-2', params: {} });
    await waitUntil(() => portPosted.some(p => p.id === rid));
    assert.match(portPosted.find(p => p.id === rid).error?.message || '', /PRIMARY_ONLY_CAPABILITY/, `SW must reject Secondary ${m}`);
  }
  // Primary control: DSH.recordStop from Primary succeeds cleanly
  for (const fn of portListeners.message) fn({ id: 620, method: 'DSH.recordStop', hostSessionId: 'ag-primary-1', params: {} });
  await waitUntil(() => portPosted.some(p => p.id === 620));
  assert.equal(portPosted.find(p => p.id === 620).result?.stopped, false);

  // P2-2 regression: When Primary is DSH and >8 hosts overflow the list, an unlisted non-default sid
  // must resolve to neutral CUWin + its own non-blue tab group (NEVER misattributed to DSH / blue group).
  for (const fn of portListeners.message) fn({ type: 'welcome', hostSessionId: 'dsh-prim-1' });
  for (const fn of portListeners.message) {
    fn({
      method: 'DSH.hostIdentity',
      params: {
        overflowCount: 1,
        primary: { id: 'dsh', name: 'DeepSeek Harness', shortName: 'DSH', role: 'primary', hostSessionId: 'dsh-prim-1' },
        hosts: [
          { id: 'dsh', name: 'DeepSeek Harness', shortName: 'DSH', role: 'primary', hostSessionId: 'dsh-prim-1' },
          { id: 'cursor', name: 'Cursor', shortName: 'Cursor', role: 'secondary', hostSessionId: 'cur-a' },
        ],
      },
    });
  }
  await sleep(10);
  const dshIdent = swCtx.dshSessionIdentity.resolve('dsh-prim-1');
  assert.equal(dshIdent.isDsh, true);
  assert.equal(swCtx.dshSessionIdentity.resolveTabGroupStyle('dsh-prim-1').title, 'DSH');
  assert.equal(swCtx.dshSessionIdentity.resolveTabGroupStyle('dsh-prim-1').color, 'blue');
  const overflowIdent = swCtx.dshSessionIdentity.resolve('ag-overflow-9');
  assert.equal(overflowIdent.isDsh, false, 'Unlisted non-default sid under DSH Primary must NOT be attributed to DSH');
  assert.match(overflowIdent.sessionTag, /^CUWin · #[0-9a-f]{4}$/);
  const overflowGrp = swCtx.dshSessionIdentity.resolveTabGroupStyle('ag-overflow-9');
  assert.equal(overflowGrp.title, 'CUWin');
  assert.equal(overflowGrp.groupKey, 'sid:ag-overflow-9');
  assert.notEqual(overflowGrp.color, 'blue');

  // Reset clears connectedHosts cleanly
  for (const fn of portListeners.message) fn({ type: 'reset' });
  await sleep(10);
  const stReset = JSON.parse(JSON.stringify(await askSw({ type: 'status' })));
  assert.deepEqual(stReset.connectedHosts, []);

  // Re-populate then disconnect native port: must also clear connectedHosts
  for (const fn of portListeners.message) fn({ type: 'welcome', hostSessionId: 'ag-primary-1' });
  for (const fn of portListeners.message) {
    fn({
      method: 'DSH.hostIdentity',
      params: { hosts: [{ id: 'antigravity', name: 'Antigravity', shortName: 'Antigravity', role: 'primary', hostSessionId: 'ag-primary-1' }] },
    });
  }
  assert.equal((await askSw({ type: 'status' })).connectedHosts.length, 1);
  for (const fn of portListeners.disconnect) fn();
  await sleep(10);
  const stOff = JSON.parse(JSON.stringify(await askSw({ type: 'status' })));
  assert.equal(stOff.state, 'off');
  assert.deepEqual(stOff.connectedHosts, []);
}

// ============================================================================
// 5. Doctor shared_extension_host detects real native host filenames
// ============================================================================
{
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'wcu-mh-doc-'));
  const dshHome = path.join(tmpDir, 'dsh-home');
  const envEmpty = {
    ...process.env,
    DSH_HOME: dshHome,
    LOCALAPPDATA: path.join(tmpDir, 'local'),
    USERPROFILE: path.join(tmpDir, 'profile'),
    WCU_HARNESS_ID: 'antigravity',
    WCU_DATA_DIR: path.join(tmpDir, 'data'),
  };

  const docStandaloneEmpty = runStandaloneDoctor({ env: envEmpty });
  const checkStandaloneEmpty = docStandaloneEmpty.checks.find(c => c.id === 'shared_extension_host');
  assert.equal(checkStandaloneEmpty.ok, false);
  assert.equal(checkStandaloneEmpty.status, 'not_installed_yet');

  const docInstallerEmpty = await runInstallerDoctor({ env: envEmpty, runtimeRoot: ROOT });
  const checkInstallerEmpty = docInstallerEmpty.checks.find(c => c.id === 'shared_extension_host');
  assert.equal(checkInstallerEmpty.ok, false);
  assert.equal(checkInstallerEmpty.note, 'not_installed_yet');

  // Create real browser-host/com.dsh.computer_use.json (the actual file written by browser-extension-install.mjs)
  const hostDir = path.join(dshHome, 'dsh-computer-use-win', 'browser-host');
  await mkdir(hostDir, { recursive: true });
  await writeFile(path.join(hostDir, 'com.dsh.computer_use.json'), JSON.stringify({ name: 'com.dsh.computer_use' }), 'utf8');

  const docStandaloneOk = runStandaloneDoctor({ env: envEmpty });
  const checkStandaloneOk = docStandaloneOk.checks.find(c => c.id === 'shared_extension_host');
  assert.equal(checkStandaloneOk.ok, true);
  assert.equal(checkStandaloneOk.status, 'present');

  const docInstallerOk = await runInstallerDoctor({ env: envEmpty, runtimeRoot: ROOT });
  const checkInstallerOk = docInstallerOk.checks.find(c => c.id === 'shared_extension_host');
  assert.equal(checkInstallerOk.ok, true);
  assert.equal(checkInstallerOk.note, 'present');

  await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
}

// ============================================================================
// 6. Standalone burst keep-alive, dynamic tab groups & indicator/popup branding
// ============================================================================
{
  // 6a. TakeoverControl standaloneSessionActive bridges LLM thinking gaps & continues step count
  const prevNoTakeover = process.env.WCU_TEST_NO_TAKEOVER;
  process.env.WCU_TEST_NO_TAKEOVER = '1';
  const tc = new TakeoverControl({
    testMode: true,
    locale: 'zh',
    displayBrand: CURATED_HARNESS_BRANDS.antigravity,
    standaloneMode: true,
    standaloneLingerMs: 120,
    config: { progressOverlayEnabled: false, indicatorEnabled: false },
  });
  try {
    assert.equal(tc.standaloneSessionActive, false);
    const t1 = Symbol('s1');
    const r1 = tc.beginStandaloneTool(t1, { action: 'snapshot', laneMode: 'quiet_browser' });
    assert.equal(r1.step, 1);
    assert.equal(tc.standaloneSessionActive, true);
    tc.endStandaloneTool(t1, { ok: true });
    assert.equal(tc.standaloneSessionActive, true, 'standaloneSessionActive must stay true during linger window');
    const t2 = Symbol('s2');
    const r2 = tc.beginStandaloneTool(t2, { action: 'click', laneMode: 'quiet_browser' });
    assert.equal(r2.epoch, r1.epoch, 'Sequential call during linger must continue same burst epoch');
    assert.equal(r2.step, 2, 'Sequential call during linger must continue step counter');
    tc.endStandaloneTool(t2, { ok: true });
    await sleep(170);
    assert.equal(tc.standaloneSessionActive, false, 'standaloneSessionActive must clear after linger expires');
    const t3 = Symbol('s3');
    const r3 = tc.beginStandaloneTool(t3, { action: 'click', laneMode: 'quiet_browser' });
    assert.equal(r3.step, 1, 'New call after linger expiry starts a fresh burst');
    tc.endStandaloneTool(t3, { ok: true });
    assert.equal(tc.standaloneSessionActive, true);
    // P2-1 regression: stopLocal during linger + explicit resume WITHOUT new tool must stay inactive & start fresh epoch
    tc.stopLocal('test-stop');
    assert.equal(tc.standaloneSessionActive, false, 'stopLocal must immediately clear standaloneSessionActive');
    await tc.resumeStandaloneLocal();
    assert.equal(tc.standaloneSessionActive, false, 'Explicit resume without a new tool must NOT revive previous burst');
    const t4 = Symbol('s4');
    const r4 = tc.beginStandaloneTool(t4, { action: 'snapshot', laneMode: 'quiet_browser' });
    assert.ok(r4.epoch > r3.epoch, 'Post-stop resume must start a brand-new burst epoch');
    assert.equal(r4.step, 1, 'Post-stop resume must restart step counter at 1');
    tc.endStandaloneTool(t4, { ok: true });
  } finally {
    await tc.close();
    if (prevNoTakeover === undefined) delete process.env.WCU_TEST_NO_TAKEOVER;
    else process.env.WCU_TEST_NO_TAKEOVER = prevNoTakeover;
  }

  // 6b. BrowserLane.extensionInstructionText uses non-DSH brand name when standalone
  const laneAg = new BrowserLane({ env: { WCU_BROWSER_DISABLED: '1' }, hostIdentity: CURATED_HARNESS_BRANDS.antigravity });
  const laneDsh = new BrowserLane({ env: { WCU_BROWSER_DISABLED: '1' }, hostIdentity: CURATED_HARNESS_BRANDS.dsh });
  try {
    assert.match(laneAg.extensionInstructionText(), /Antigravity opened/);
    assert.match(laneAg.extensionInstructionText(), /stopped Antigravity/);
    assert.ok(!/\bDSH\b/.test(laneAg.extensionInstructionText()), 'Antigravity extension hint must not label itself DSH');
    assert.match(laneDsh.extensionInstructionText(), /DSH opened/);
  } finally {
    await laneAg.close();
    await laneDsh.close();
  }

  // 6c. Extension task-tab-groups creates separate Antigravity vs DSH tab groups & sw.js keeps non-DSH indicator tag
  const [debugPolicySrc, tabGroupsSrc] = await Promise.all([
    readFile(path.join(ROOT, 'extension', 'debug-policy.js'), 'utf8'),
    readFile(path.join(ROOT, 'extension', 'task-tab-groups.js'), 'utf8'),
  ]);
  const fakeTabs = new Map([
    [101, { id: 101, windowId: 1, groupId: -1, url: 'https://example.com/ag', pinned: false, incognito: false, index: 0 }],
    [102, { id: 102, windowId: 1, groupId: -1, url: 'https://example.com/dsh', pinned: false, incognito: false, index: 1 }],
    [103, { id: 103, windowId: 1, groupId: 50, url: 'https://example.com/user-grouped', pinned: false, incognito: false, index: 2 }],
  ]);
  const fakeGroups = new Map([
    [50, { id: 50, windowId: 1, title: 'UserGroup50', color: 'grey', shared: false }],
    [51, { id: 51, windowId: 1, title: 'UserGroup51', color: 'green', shared: false }],
  ]);
  const tabUpdatedListeners = [];
  const tabMovedListeners = [];
  const movedCalls = [];
  const groupedCalls = [];
  let nextGrp = 500;
  const grpCtx = vm.createContext({
    console,
    URL,
    chrome: {
      tabs: {
        get: async id => ({ ...fakeTabs.get(id) }),
        query: async ({ groupId, windowId }) => [...fakeTabs.values()].filter(t => t.groupId === groupId && t.windowId === windowId),
        move: async (id, props) => {
          movedCalls.push({ id, props });
          const t = fakeTabs.get(id);
          if (t && Number.isInteger(props?.index)) t.index = props.index;
          return t;
        },
        group: async ({ tabIds, groupId, createProperties }) => {
          const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
          let gid = groupId;
          if (gid === undefined) {
            gid = ++nextGrp;
            fakeGroups.set(gid, { id: gid, windowId: createProperties.windowId, title: '', color: 'grey', shared: false });
          }
          groupedCalls.push({ ids, gid });
          for (const id of ids) {
            const t = fakeTabs.get(id);
            if (t) t.groupId = gid;
          }
          return gid;
        },
        ungroup: async id => {
          const t = fakeTabs.get(id);
          if (t) t.groupId = -1;
        },
        onUpdated: { addListener: fn => tabUpdatedListeners.push(fn) },
        onDetached: { addListener: () => {} },
        onMoved: { addListener: fn => tabMovedListeners.push(fn) },
        onRemoved: { addListener: () => {} },
      },
      tabGroups: {
        get: async gid => {
          const g = fakeGroups.get(gid);
          if (!g) throw new Error('missing group');
          return { ...g };
        },
        update: async (gid, props) => {
          const g = fakeGroups.get(gid);
          Object.assign(g, props);
          return { ...g };
        },
      },
      windows: { onRemoved: { addListener: () => {} } },
    },
    dshSessionIdentity: {
      resolveTabGroupStyle: sid => (
        sid === 'ag-sec-1'
          ? { groupKey: 'brand:antigravity', title: 'Antigravity', color: 'purple' }
          : { groupKey: 'dsh', title: 'DSH', color: 'blue' }
      ),
    },
  });
  grpCtx.globalThis = grpCtx;
  vm.runInContext(debugPolicySrc, grpCtx, { filename: 'debug-policy.js' });
  vm.runInContext(tabGroupsSrc, grpCtx, { filename: 'task-tab-groups.js' });
  await grpCtx.dshTaskTabGroups.created(fakeTabs.get(101), 'ag-sec-1');
  await grpCtx.dshTaskTabGroups.created(fakeTabs.get(102), 'dsh-prim-1');
  const agGroup = fakeGroups.get(fakeTabs.get(101).groupId);
  const dshGroup = fakeGroups.get(fakeTabs.get(102).groupId);
  assert.ok(agGroup && dshGroup && agGroup.id !== dshGroup.id, 'Antigravity and DSH tabs must form distinct tab groups');
  assert.equal(agGroup.title, 'Antigravity');
  assert.equal(agGroup.color, 'purple');
  assert.equal(dshGroup.title, 'DSH');
  assert.equal(dshGroup.color, 'blue');
  await grpCtx.dshTaskTabGroups.release(101);
  assert.equal(fakeTabs.get(101).groupId, -1, 'Releasing Antigravity tab must cleanly ungroup its branded group');
  assert.equal(fakeTabs.get(102).groupId, dshGroup.id, 'Releasing Antigravity tab must leave DSH tab group untouched');

  // P2-3 regression: Borrowed tab already in user group 50, moved by user to group 51 -> return MUST preserve user's group 51!
  await grpCtx.dshTaskTabGroups.borrow(fakeTabs.get(103), { hostSessionId: 'ag-sec-1', taskId: 't-u' });
  assert.equal(fakeTabs.get(103).groupId, 50, 'Already-grouped user tab must never be stolen into task group');
  fakeTabs.get(103).groupId = 51;
  for (const fn of tabUpdatedListeners) fn(103, { groupId: 51 });
  const movesBefore = movedCalls.length;
  const groupsBefore = groupedCalls.length;
  await grpCtx.dshTaskTabGroups.returnBorrowed(103);
  assert.equal(fakeTabs.get(103).groupId, 51, 'Returning unmoved/user-regrouped tab must keep user group 51');
  assert.equal(movedCalls.length, movesBefore, 'Must NOT call chrome.tabs.move on unmoved user tab');
  assert.equal(groupedCalls.length, groupsBefore, 'Must NOT call chrome.tabs.group(50) overwriting user choice');

  // P1-1 regression: Download tracker pins originating hostSessionId across detach, tab reassignment, and no-attach explicit downloads
  const [dlTrackerSrc, taskDlSrc] = await Promise.all([
    readFile(path.join(ROOT, 'extension', 'download-tracker.js'), 'utf8'),
    readFile(path.join(ROOT, 'extension', 'task-downloads.js'), 'utf8'),
  ]);
  const dlUpdates = [];
  let chromeChangedListener = null;
  let nextDlId = 900;
  const dlCtx = vm.createContext({
    console,
    URL,
    Date,
    chrome: {
      permissions: { contains: async () => true },
      downloads: {
        download: async () => ++nextDlId,
        onChanged: { addListener: fn => { chromeChangedListener = fn; } },
      },
    },
  });
  dlCtx.globalThis = dlCtx;
  vm.runInContext(debugPolicySrc, dlCtx, { filename: 'debug-policy.js' });
  vm.runInContext(dlTrackerSrc, dlCtx, { filename: 'download-tracker.js' });
  vm.runInContext(taskDlSrc, dlCtx, { filename: 'task-downloads.js' });
  dlCtx.dshTaskDownloads.onUpdate(rec => dlUpdates.push(rec));
  // Explicit authorized download WITHOUT any attached debugger session on tab 201
  const expRec = await dlCtx.dshTaskDownloads.startAuthorizedDownload({
    taskId: 'dl-task-1',
    hostSessionId: 'sec-owner-a',
    tabId: 201,
    url: 'https://example.com/report.csv',
    suggestedFilename: 'report.csv',
    expectedOrigin: 'https://example.com',
    access: 'read_write',
  });
  assert.equal(expRec.hostSessionId, 'sec-owner-a');
  // Detach debugger on tab 201 then deliver completion via chrome.downloads.onChanged -> owner MUST stay sec-owner-a!
  dlCtx.dshTaskDownloads.forget(201, () => {}, 'detached');
  chromeChangedListener({ id: expRec.chromeDownloadId, filename: { current: 'report-detached.csv' }, state: { current: 'complete' } });
  const finalExp = dlUpdates.at(-1);
  assert.equal(finalExp?.hostSessionId, 'sec-owner-a', 'Explicit download owner must stay pinned after detach');
  assert.equal(finalExp?.transfer, 'completed');
  // CDP download preserves hostSessionId even on debugger detach ending tracking
  const cdpIntent = await dlCtx.dshTaskDownloads.arm(
    202,
    'Page.navigate',
    { url: 'https://example.com/file.bin' },
    async m => (m === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'f1', url: 'https://example.com/page' } } } : {}),
    () => true,
    'dl-task-2',
    { authorized: true, hostSessionId: 'sec-owner-a' },
  );
  dlCtx.dshTaskDownloads.event(202, 'Page.downloadWillBegin', { frameId: 'f1', guid: 'g-202', url: 'https://example.com/file.bin', suggestedFilename: 'file.bin' }, () => {});
  dlCtx.dshTaskDownloads.dispatched(cdpIntent, { isDownload: true, frameId: 'f1' }, true, () => {});
  assert.equal(dlUpdates.at(-1)?.hostSessionId, 'sec-owner-a');
  dlCtx.dshTaskDownloads.forget(202, () => {}, 'detached');
  assert.equal(dlUpdates.at(-1)?.hostSessionId, 'sec-owner-a', 'CDP detach-end update must preserve originating hostSessionId');
  assert.equal(dlUpdates.at(-1)?.tracking, 'ended');

  // 6d. SecondaryProxySocket forwards timeoutMs & Primary strictly isolates DSH.tabBorrowChanged / DSH.downloadUpdated (incl. offline & last-peer & contradictory owner)
  const pipeEvt = makePipePath('evt');
  const tmpEvt = await mkdtemp(path.join(os.tmpdir(), 'wcu-mh-evt-'));
  const secFileEvt = path.join(tmpEvt, 'secret');
  const secBytesEvt = randomBytes(32);
  await writeFile(secFileEvt, secBytesEvt);
  const seenTimeouts = [];
  const primarySeenEvents = [];
  const returnedToExt = [];
  let extSockEvt = null;
  let secEventsA = [];
  let secEventsB = [];
  const primaryEvt = serveExtension({
    pipe: pipeEvt,
    secretFile: secFileEvt,
    hostSessionId: 'prim-evt',
    hostIdentity: CURATED_HARNESS_BRANDS.dsh,
    enableBrokerMux: true,
    onBrowser: ({ socket }) => {
      extSockEvt = socket;
      socket.onmessage = raw => {
        try {
          const m = JSON.parse(raw);
          if (m.id === undefined) primarySeenEvents.push(m);
        } catch {}
      };
      const origSend = socket.sendBrokerCommand.bind(socket);
      socket.sendBrokerCommand = (opts, tMs) => {
        seenTimeouts.push({ method: opts?.method, timeoutMs: tMs });
        return origSend(opts, tMs);
      };
    },
  });
  await sleep(60);
  const fakeExtEvt = net.connect(pipeEvt);
  fakeExtEvt.setEncoding('utf8');
  let fBuf = '';
  let extHandshaked = false;
  fakeExtEvt.on('data', chunk => {
    fBuf += chunk;
    for (let idx = fBuf.indexOf('\n'); idx >= 0; idx = fBuf.indexOf('\n')) {
      const line = fBuf.slice(0, idx);
      fBuf = fBuf.slice(idx + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.type === 'challenge') {
        const cn = randomBytes(32).toString('hex');
        fakeExtEvt.write(JSON.stringify({
          type: 'hello',
          nonce: cn,
          mac: handshakeMac(secBytesEvt, 'host', msg.nonce, cn),
          extension: { id: 'ext-test', version: '0.2.0', tabPolicy: 1, brokerMux: 1, product: 'Edge/159.0.0.0', profile: 'p1' },
        }) + '\n');
      } else if (msg.type === 'welcome') {
        extHandshaked = true;
      } else if (msg.id !== undefined) {
        if (msg.method === 'DSH.returnTaskTabs') returnedToExt.push(msg);
        fakeExtEvt.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\n');
      }
    }
  });
  assert.ok(await waitUntil(() => extHandshaked && extSockEvt));
  const secEvtA = createExtensionBroker({
    pipePath: pipeEvt,
    secretFile: secFileEvt,
    hostSessionId: 'sec-evt-a',
    hostIdentity: CURATED_HARNESS_BRANDS.antigravity,
    secondaryOnly: true,
    onBrokerEvent: m => { if (m.type === 'broker-browser-event') secEventsA.push(m.event); },
  });
  const secEvtB = createExtensionBroker({
    pipePath: pipeEvt,
    secretFile: secFileEvt,
    hostSessionId: 'sec-evt-b',
    hostIdentity: CURATED_HARNESS_BRANDS.cursor,
    secondaryOnly: true,
    onBrokerEvent: m => { if (m.type === 'broker-browser-event') secEventsB.push(m.event); },
  });
  try {
    await secEvtA.start();
    await secEvtB.start();
    await secEvtA.sendCommand({ method: 'Page.captureScreenshot', params: {}, timeoutMs: 28000 });
    assert.equal(seenTimeouts.at(-1)?.timeoutMs, 28000, 'Secondary timeoutMs must propagate through Primary to LineSocket.sendBrokerCommand');
    fakeExtEvt.write(JSON.stringify({ method: 'DSH.tabBorrowChanged', params: { action: 'borrowed', tabIds: [77], hostSessionId: 'sec-evt-a' } }) + '\n');
    fakeExtEvt.write(JSON.stringify({ method: 'DSH.downloadUpdated', params: { hostSessionId: 'sec-evt-a', record: { id: 'dl-1', tabId: 77, hostSessionId: 'sec-evt-a' } } }) + '\n');
    assert.ok(await waitUntil(() => secEventsA.some(e => e.method === 'DSH.tabBorrowChanged') && secEventsA.some(e => e.method === 'DSH.downloadUpdated')));
    await sleep(50);
    assert.equal(secEventsB.filter(e => e.method === 'DSH.tabBorrowChanged' || e.method === 'DSH.downloadUpdated').length, 0, 'Scoped borrow/download events must NEVER leak to another Secondary');
    assert.equal(primarySeenEvents.filter(e => e.method === 'DSH.tabBorrowChanged' || e.method === 'DSH.downloadUpdated').length, 0, 'Secondary-owned events must NEVER reach Primary onmessage');

    // P1-2a: Contradictory outer vs record hostSessionId must be dropped (reaches NEITHER Primary NOR Secondary)
    fakeExtEvt.write(JSON.stringify({ method: 'DSH.downloadUpdated', params: { hostSessionId: 'prim-evt', record: { id: 'dl-bad', tabId: 77, hostSessionId: 'sec-evt-a' } } }) + '\n');
    await sleep(50);
    assert.equal(primarySeenEvents.filter(e => e.params?.record?.id === 'dl-bad').length, 0, 'Contradictory owner event must not reach Primary');
    assert.equal(secEventsA.filter(e => e.params?.record?.id === 'dl-bad').length, 0, 'Contradictory owner event must not reach Secondary');

    // Contradictory attribution cannot add or revoke a lease. Use a same-stream barrier.
    for (const [action, tab] of [['borrowed', 79], ['returned', 77]]) {
      fakeExtEvt.write(JSON.stringify({ method: 'DSH.tabBorrowChanged', params: { action, tabIds: [tab], hostSessionId: 'sec-evt-a', record: { hostSessionId: 'sec-evt-b' } } }) + '\n');
    }
    fakeExtEvt.write(JSON.stringify({ method: 'DSH.downloadUpdated', params: { hostSessionId: 'sec-evt-a', record: { id: 'after-conflict' } } }) + '\n');
    assert.ok(await waitUntil(() => secEventsA.some(e => e.params?.record?.id === 'after-conflict')));
    assert.equal(primaryEvt.broker.canSessionUseBorrowedTab('sec-evt-a', 79), false);
    assert.equal(primaryEvt.broker.canSessionUseBorrowedTab('sec-evt-a', 77), true);

    // P1-2b: Disconnect A (B still online) -> events for offline A must NOT fall back to Primary or B
    await secEvtA.close();
    assert.ok(await waitUntil(() => primaryEvt.broker.getSecondaryCount() === 1));
    fakeExtEvt.write(JSON.stringify({ method: 'DSH.downloadUpdated', params: { hostSessionId: 'sec-evt-a', record: { id: 'dl-offline-1', tabId: 77, hostSessionId: 'sec-evt-a' } } }) + '\n');
    fakeExtEvt.write(JSON.stringify({ method: 'DSH.tabBorrowChanged', params: { action: 'borrowed', tabIds: [78], hostSessionId: 'sec-evt-a' } }) + '\n');
    assert.ok(await waitUntil(() => returnedToExt.some(m => Array.isArray(m.params?.tabIds) && m.params.tabIds.includes(78))), 'Late borrow for offline Secondary must still trigger auto-return cleanup');
    await sleep(50);
    assert.equal(primarySeenEvents.filter(e => e.method === 'DSH.downloadUpdated' || e.method === 'DSH.tabBorrowChanged').length, 0, 'Offline Secondary event must NOT leak to Primary while B is online');
    assert.equal(secEventsB.filter(e => e.method === 'DSH.downloadUpdated' || e.method === 'DSH.tabBorrowChanged').length, 0);

    // P1-2c: Disconnect last Secondary B (secondaryClients.size === 0) -> events for offline A STILL must NOT fall back to Primary!
    await secEvtB.close();
    assert.ok(await waitUntil(() => primaryEvt.broker.getSecondaryCount() === 0));
    fakeExtEvt.write(JSON.stringify({ method: 'DSH.downloadUpdated', params: { hostSessionId: 'sec-evt-a', record: { id: 'dl-offline-2', tabId: 77, hostSessionId: 'sec-evt-a' } } }) + '\n');
    fakeExtEvt.write(JSON.stringify({ method: 'DSH.tabBorrowChanged', params: { action: 'returned', tabIds: [77], hostSessionId: 'sec-evt-a' } }) + '\n');
    await sleep(60);
    assert.equal(primarySeenEvents.filter(e => e.method === 'DSH.downloadUpdated' || e.method === 'DSH.tabBorrowChanged').length, 0, 'Offline Secondary event must NOT leak to Primary when zero Secondaries remain');

    // Control: Primary-owned and legacy default events still reach Primary normally
    fakeExtEvt.write(JSON.stringify({ method: 'DSH.downloadUpdated', params: { hostSessionId: 'prim-evt', record: { id: 'dl-prim-ok', tabId: 90, hostSessionId: 'prim-evt' } } }) + '\n');
    fakeExtEvt.write(JSON.stringify({ method: 'DSH.downloadUpdated', params: { record: { id: 'dl-legacy-ok', tabId: 91 } } }) + '\n');
    assert.ok(await waitUntil(() => primarySeenEvents.some(e => e.params?.record?.id === 'dl-prim-ok') && primarySeenEvents.some(e => e.params?.record?.id === 'dl-legacy-ok')));
  } finally {
    await secEvtA.close().catch(() => {});
    await secEvtB.close().catch(() => {});
    fakeExtEvt.destroy();
    primaryEvt.close();
    await rm(tmpEvt, { recursive: true, force: true }).catch(() => {});
  }
}

console.log(JSON.stringify({
  passed: true,
  suite: 'v7-tierA-multi-harness-extension',
  cases: [
    'primary-secondary-browser-proxy-and-host-identity-e2e',
    'standalone-server-auto-pipe-and-antigravity-identity',
    'host-identity-sanitization-and-anti-impersonation',
    'extension-popup-and-companion-connected-hosts-ui',
    'doctor-shared-extension-host-real-filenames',
    'standalone-keepalive-tab-groups-indicator-branding-and-event-routing',
  ],
}));
