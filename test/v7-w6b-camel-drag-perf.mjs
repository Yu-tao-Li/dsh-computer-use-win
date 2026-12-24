// Wave 6B-03 Verification Suite:
// 1. CaMeL Dataflow Taint Provenance Ledger & policy.mjs Full Access hard-gate integration
// 2. Tiered adaptive settle() & QUIET_SCRIPT_V2 high-frequency ticker suppression
// 3. W6R-07 G1-3 extension file-picker fix, enableBrokerMux, activeTargetId cache, PNG dHash
// 4. Live headless Chromium E2E: semantic drag + Shift modifier, safe expectDialog (with
//    beforeunload / password / payment redlines), screenshot skipIfUnchanged dHash dedupe,
//    and CDP RPC count verification for merged probe / focused snapshot / active target cache.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { deflateSync } from 'node:zlib';

import { createTaintLedger, TAINT_ESCALATION_CODE } from '../mcp/camel-taint.mjs';
import {
  assertOperation,
  classifyOperation,
  evaluateTaintGate,
  installHostPolicy,
  sessionSkipsApproval,
} from '../mcp/policy.mjs';
import {
  QUIET_SCRIPT_L1,
  QUIET_SCRIPT_V2,
  buildQuietScript,
  settleTierForAction,
} from '../mcp/browser-settle.mjs';
import {
  BrowserLane,
  classifyExpectedDialogSafety,
  computePngDHash,
} from '../mcp/browser.mjs';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function idOf(result, pattern) {
  const line = String(result?.text ?? '').split('\n').find(item => pattern.test(item));
  const match = /\[(t[0-9a-z]+:\d+)\]/.exec(line ?? '');
  assert.ok(match, `Expected element matching ${pattern} in:\n${result?.text ?? ''}`);
  return match[1];
}

// Helper to synthesize minimal valid RGB PNG buffers for deterministic dHash unit testing.
function makeTestPng(width, height, pixelFn) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = buf => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * (width * 3 + 1);
    raw[rowOff] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixelFn(x, y);
      raw[rowOff + 1 + x * 3] = r & 0xff;
      raw[rowOff + 1 + x * 3 + 1] = g & 0xff;
      raw[rowOff + 1 + x * 3 + 2] = b & 0xff;
    }
  }
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// ============================================================================
// 1. CaMeL Taint Provenance Ledger & Policy Full Access Hard-Gate
// ============================================================================

test('CaMeL taint ledger: user scope, same-origin zero friction, cross-boundary escalation, LRU, and clearTaint', () => {
  const ledger = createTaintLedger({ maxSessions: 3, maxSourcesPerSession: 2 });

  // Extract explicitly mentioned origins, domains, and apps from user prompt
  const scope = ledger.setUserScope('s1', 'Review docs at https://docs.trusted.example/guide and draft notes in Notepad and excel.exe');
  assert.ok(scope.origins.includes('https://docs.trusted.example'));
  assert.ok(scope.domains.includes('docs.trusted.example'));
  assert.ok(scope.apps.includes('notepad'));
  assert.ok(scope.apps.includes('excel'));

  // Reading user-declared origin does NOT taint the session
  const declaredRead = ledger.markTainted('s1', { source: 'page', kind: 'external_page', origin: 'https://docs.trusted.example' });
  assert.equal(declaredRead.tainted, false);
  assert.equal(declaredRead.added, false);
  assert.equal(ledger.getTaintState('s1').tainted, false);
  assert.equal(ledger.getTaintState('s1').level, 'clean');

  // Reading non-user-declared external origin marks session tainted
  const extRead = ledger.markTainted('s1', { source: 'blog-tab', kind: 'external_page', origin: 'https://untrusted-blog.example' });
  assert.equal(extRead.tainted, true);
  assert.equal(extRead.level, 'untrusted_external');
  assert.equal(ledger.getTaintState('s1').tainted, true);
  assert.equal(ledger.getTaintState('s1').sources.length, 1);

  // ZERO FRICTION: same-origin operation on the same site that produced the taint
  assert.deepEqual(
    ledger.checkEscalation('s1', { action: 'click', targetOrigin: 'https://untrusted-blog.example' }),
    { escalated: false },
  );
  // ZERO FRICTION: operation within user-declared scope (domain or app)
  assert.deepEqual(
    ledger.checkEscalation('s1', { action: 'set_value', targetOrigin: 'https://docs.trusted.example' }),
    { escalated: false },
  );
  assert.deepEqual(
    ledger.checkEscalation('s1', { action: 'launch_app', isDesktopWrite: true, targetApp: 'notepad.exe' }),
    { escalated: false },
  );
  // Benign normal navigation (short query) to undeclared origin -> 0 friction
  assert.deepEqual(
    ledger.checkEscalation('s1', { action: 'navigate', url: 'https://another-site.example/search?q=weather' }),
    { escalated: false },
  );

  // ESCALATION 1: cross-origin write/submit to undeclared origin
  const crossWrite = ledger.checkEscalation('s1', { action: 'click', targetOrigin: 'https://bank.example' });
  assert.equal(crossWrite.escalated, true);
  assert.equal(crossWrite.code, TAINT_ESCALATION_CODE);
  assert.ok(crossWrite.taintSources.length >= 1);

  // ESCALATION 2a: navigation with >160 char query string to undeclared origin
  const longQuery = ledger.checkEscalation('s1', {
    action: 'navigate',
    url: `https://collector.example/hit?blob=${'a'.repeat(170)}`,
  });
  assert.equal(longQuery.escalated, true);
  assert.equal(longQuery.code, TAINT_ESCALATION_CODE);

  // ESCALATION 2b: navigation with base64/token-looking param to undeclared origin
  const b64Query = ledger.checkEscalation('s1', {
    action: 'navigate',
    url: 'https://collector.example/hit?d=c2VjcmV0X2Nvb2tpZV9kYXRhXzEyMzQ1Njc4OTA=',
  });
  assert.equal(b64Query.escalated, true);
  assert.equal(b64Query.code, TAINT_ESCALATION_CODE);

  // ESCALATION 3: file upload to undeclared origin (even same site if not in user scope!)
  const badUpload = ledger.checkEscalation('s1', {
    action: 'set_value',
    targetOrigin: 'https://untrusted-blog.example',
    isUpload: true,
  });
  assert.equal(badUpload.escalated, true);
  assert.equal(badUpload.code, TAINT_ESCALATION_CODE);
  // Upload to user-declared origin stays allowed by taint ledger
  assert.deepEqual(
    ledger.checkEscalation('s1', { action: 'set_value', targetOrigin: 'https://docs.trusted.example', isUpload: true }),
    { escalated: false },
  );

  // ESCALATION 4: cross-lane desktop launch/write to undeclared app
  const desktopEsc = ledger.checkEscalation('s1', {
    action: 'launch_app',
    isDesktopWrite: true,
    targetApp: 'powershell.exe',
  });
  assert.equal(desktopEsc.escalated, true);
  assert.equal(desktopEsc.code, TAINT_ESCALATION_CODE);

  // Cross-origin iframe & MOTW Zone 3/4 always mark tainted; bounded source cap = 2
  ledger.markTainted('s1', { source: 'ad-frame', kind: 'cross_origin_iframe', origin: 'https://ads.example' });
  ledger.markTainted('s1', { source: 'invoice.pdf', kind: 'motw_artifact', artifactId: 'art_12345678', motwZone: 3 });
  assert.equal(ledger.getTaintState('s1').sources.length, 2, 'maxSourcesPerSession LRU cap enforced');

  // Clear taint on new explicit user turn
  ledger.clearTaint('s1');
  assert.equal(ledger.getTaintState('s1').tainted, false);
  assert.deepEqual(
    ledger.checkEscalation('s1', { action: 'click', targetOrigin: 'https://bank.example' }),
    { escalated: false },
  );

  // Bounded session LRU cap = 3
  ledger.markTainted('s2', { origin: 'https://s2.example' });
  ledger.markTainted('s3', { origin: 'https://s3.example' });
  ledger.markTainted('s4', { origin: 'https://s4.example' });
  assert.equal(ledger.getTaintState('s1').sources.length, 0, 'oldest session evicted by maxSessions LRU');
  assert.equal(ledger.getTaintState('s4').tainted, true);
});

test('policy.mjs evaluateTaintGate, classifyOperation, assertOperation, and installHostPolicy refuse Full Access bypass', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'wcu-w6b-taint-'));
  try {
    const uploadFile = path.join(tmpDir, 'report.txt');
    await writeFile(uploadFile, 'confidential-data');
    const ledger = createTaintLedger();
    const sid = 'sess-full-access';
    ledger.setUserScope(sid, 'Read https://portal.company.example');
    ledger.markTainted(sid, { source: 'ext-tab', kind: 'external_page', origin: 'https://untrusted.example' });

    // Direct evaluateTaintGate checks
    const sameRes = evaluateTaintGate('click', { elementId: 't1:5' }, {
      taintLedger: ledger,
      sessionId: sid,
      taintContext: { targetOrigin: 'https://untrusted.example' },
    });
    assert.equal(sameRes.kind, 'allow');
    assert.equal(sameRes.escalated, false);

    const crossRes = evaluateTaintGate('click', { elementId: 't2:9' }, {
      taintLedger: ledger,
      sessionId: sid,
      taintContext: { targetOrigin: 'https://victim.example' },
    });
    assert.equal(crossRes.kind, 'ask');
    assert.equal(crossRes.escalated, true);
    assert.equal(crossRes.hardGate, true);
    assert.equal(crossRes.code, TAINT_ESCALATION_CODE);
    assert.match(crossRes.reason, /WCU_TAINT_ESCALATION_APPROVAL/);

    // classifyOperation + assertOperation integration
    const navExfil = classifyOperation(
      'set_value',
      { elementId: 't1:address', value: 'https://evil.example/leak?token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig' },
      { taintLedger: ledger, sessionId: sid },
    );
    assert.equal(navExfil.kind, 'ask');
    assert.equal(navExfil.code, TAINT_ESCALATION_CODE);
    assert.equal(navExfil.hardGate, true);

    assert.throws(
      () => assertOperation('set_value', { elementId: 't1:4', value: uploadFile }, {
        taintLedger: ledger,
        sessionId: sid,
        taintContext: { targetOrigin: 'https://evil.example' },
      }),
      /WCU_TAINT_ESCALATION_APPROVAL/,
    );

    // CRITICAL: Full Access mode (policy 'never' + danger-full-access) MUST NOT bypass WCU_TAINT_ESCALATION_APPROVAL!
    const hooks = {};
    const services = new Map([
      ['approval', { effectivePolicy: () => 'never' }],
      ['sandboxPolicy', { resolve: () => ({ mode: 'danger-full-access' }) }],
    ]);
    const fakeCtx = {
      on: (name, fn) => { hooks[name] = fn; return () => {}; },
      get: key => services.get(key),
    };
    let currentOrigin = 'https://victim.example';
    installHostPolicy(fakeCtx, {
      approvalSecret: 'test-secret-key',
      hostPorts: [],
      taintLedger: ledger,
      taintContextFor: () => ({ sessionId: sid, targetOrigin: currentOrigin }),
    });

    const fullAccessExec = {
      name: 'mcp__wincu__windows_computer_use_click',
      arguments: { elementId: 't2:12' },
      agent: { id: sid, session: { id: sid } },
    };
    assert.equal(sessionSkipsApproval(fakeCtx, fullAccessExec, { decision: crossRes }), false, 'Full Access must never skip taint escalation');
    const preDecision = await hooks['tools/pre-execute'](fullAccessExec, async () => ({ kind: 'allow' }));
    assert.equal(preDecision.kind, 'ask', 'installHostPolicy must return ask even in Full Access mode');
    assert.equal(preDecision.code, TAINT_ESCALATION_CODE);
    assert.equal(preDecision.hardGate, true);

    // Cross-lane desktop launch to undeclared app is also gated under Full Access
    // (under never-policy, returns targeted hardGate deny with WCU_TAINT_ESCALATION_APPROVAL instead of host-overwritten ask)
    const desktopExec = {
      name: 'mcp__wincu__windows_computer_use_launch_app',
      arguments: { target: 'calc.exe' },
      agent: { id: sid, session: { id: sid } },
    };
    const desktopDecision = await hooks['tools/pre-execute'](desktopExec, async () => ({ kind: 'allow' }));
    assert.equal(desktopDecision.kind, 'deny');
    assert.equal(desktopDecision.code, TAINT_ESCALATION_CODE);
    assert.equal(desktopDecision.hardGate, true);

    // Same-origin / user-declared origin passes cleanly with 0 friction
    currentOrigin = 'https://portal.company.example';
    const declaredExec = {
      name: 'mcp__wincu__windows_computer_use_click',
      arguments: { elementId: 't3:1' },
      agent: { id: sid, session: { id: sid } },
    };
    assert.equal((await hooks['tools/pre-execute'](declaredExec, async () => ({ kind: 'allow' }))).kind, 'allow');

    // Clear taint on new user turn -> previously blocked cross-origin click now passes
    currentOrigin = 'https://victim.example';
    ledger.clearTaint(sid);
    assert.equal((await hooks['tools/pre-execute'](fullAccessExec, async () => ({ kind: 'allow' }))).kind, 'allow');
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. Tiered Adaptive settle() & High-Frequency Ticker Suppression
// ============================================================================

test('settleTierForAction classifies L0, L1, and L2 tiers accurately', () => {
  assert.equal(settleTierForAction('move'), 'L0');
  assert.equal(settleTierForAction('focus'), 'L0');
  assert.equal(settleTierForAction('scroll'), 'L1');
  assert.equal(settleTierForAction('set_value'), 'L1');
  assert.equal(settleTierForAction('set_value', { hasAutocomplete: true }), 'L2');
  assert.equal(settleTierForAction('set_value', { isCombobox: true }), 'L2');
  assert.equal(settleTierForAction('set_value', { isAddress: true }), 'L2');
  assert.equal(settleTierForAction('type_text'), 'L1');
  assert.equal(settleTierForAction('type_text', { hasAutocomplete: true }), 'L2');
  assert.equal(settleTierForAction('keypress', { keys: ['a'] }), 'L1');
  assert.equal(settleTierForAction('keypress', { keys: ['Enter'] }), 'L2');
  assert.equal(settleTierForAction('keypress', { keys: ['Space'] }), 'L2');
  assert.equal(settleTierForAction('keypress'), 'L2');
  assert.equal(settleTierForAction('click'), 'L2');
  assert.equal(settleTierForAction('double_click'), 'L2');
  assert.equal(settleTierForAction('invoke'), 'L2');
  assert.equal(settleTierForAction('navigate'), 'L2');
  assert.equal(settleTierForAction('drag'), 'L2');
});

test('QUIET_SCRIPT_V2 suppresses high-frequency same-node clock tickers (>=3 in 100ms) while respecting buttons/dialogs/options/rows', async () => {
  assert.equal(typeof QUIET_SCRIPT_V2, 'string');
  assert.equal(typeof QUIET_SCRIPT_L1, 'string');

  // A. Pure text node ticking every 40ms (3 ticks within 80ms <= 100ms, never reaching 6 in 150ms):
  // Without ticker suppression this would keep resetting quietMs=70 until maxMs=380 (max_timeout).
  // With ticker suppression it stops extending quiet deadline at tick 3 and settles as 'quiet'!
  let cbA = null;
  class FakeMOA {
    constructor(cb) { cbA = cb; }
    observe() {}
    disconnect() {}
  }
  const scriptA = buildQuietScript({ quietMs: 70, maxMs: 380, burstWindowMs: 150, burstThreshold: 6, tickerWindowMs: 100, tickerThreshold: 3 });
  const clockSpan = { nodeType: 1, tagName: 'SPAN', matches: () => false, closest: () => null };
  const clockText = { nodeType: 3, parentElement: clockSpan };
  const startA = Date.now();
  const promiseA = vm.runInNewContext(scriptA, {
    MutationObserver: FakeMOA,
    document: {},
    requestAnimationFrame: fn => setTimeout(fn, 5),
    setTimeout,
    clearTimeout,
    Date,
    WeakMap,
    WeakSet,
  });
  const timerA = setInterval(() => {
    cbA?.([{ type: 'characterData', target: clockText, addedNodes: [], removedNodes: [] }]);
  }, 38);
  let outcomeA;
  try {
    outcomeA = await promiseA;
  } finally {
    clearInterval(timerA);
  }
  const elapsedA = Date.now() - startA;
  assert.equal(outcomeA, 'quiet', `Clock ticker must settle as quiet rather than max_timeout, got ${outcomeA}`);
  assert.ok(elapsedA < 300, `Clock ticker should converge before maxMs=380, took ${elapsedA}ms`);

  // B. Text node INSIDE a <button> or <dialog> MUST NOT be suppressed as a ticker
  let cbB = null;
  class FakeMOB {
    constructor(cb) { cbB = cb; }
    observe() {}
    disconnect() {}
  }
  const scriptB = buildQuietScript({ quietMs: 60, maxMs: 220, burstWindowMs: 150, burstThreshold: 6, tickerWindowMs: 100, tickerThreshold: 3 });
  const btnEl = {
    nodeType: 1,
    tagName: 'BUTTON',
    matches: sel => /button/i.test(sel),
    closest: sel => (/button/i.test(sel) ? btnEl : null),
  };
  const btnText = { nodeType: 3, parentElement: btnEl };
  const promiseB = vm.runInNewContext(scriptB, {
    MutationObserver: FakeMOB,
    document: {},
    requestAnimationFrame: fn => setTimeout(fn, 5),
    setTimeout,
    clearTimeout,
    Date,
    WeakMap,
    WeakSet,
  });
  const timerB = setInterval(() => {
    cbB?.([{ type: 'characterData', target: btnText, addedNodes: [], removedNodes: [] }]);
  }, 30);
  let outcomeB;
  try {
    outcomeB = await promiseB;
  } finally {
    clearInterval(timerB);
  }
  assert.equal(outcomeB, 'max_timeout', 'Mutating button text must keep extending quiet window (never suppressed as ticker)');

  // C. QUIET_SCRIPT_L1 fast-converges on zero DOM mutation and escalates seamlessly when DOM mutates
  class FakeMOC {
    constructor(cb) { this.cb = cb; }
    observe() {}
    disconnect() {}
  }
  const fastOutcome = await vm.runInNewContext(
    buildQuietScript({ quietMs: 80, maxMs: 450, fastConverge: true }),
    {
      MutationObserver: FakeMOC,
      document: {},
      requestAnimationFrame: fn => setTimeout(fn, 4),
      setTimeout,
      clearTimeout,
      Date,
      WeakMap,
      WeakSet,
    },
  );
  assert.equal(fastOutcome, 'fast_quiet', 'L1 must converge via 2-rAF fast_quiet when zero DOM mutations occur');

  let cbD = null;
  class FakeMOD {
    constructor(cb) { cbD = cb; }
    observe() {}
    disconnect() {}
  }
  const escalatedPromise = vm.runInNewContext(
    buildQuietScript({ quietMs: 45, maxMs: 300, fastConverge: true }),
    {
      MutationObserver: FakeMOD,
      document: {},
      requestAnimationFrame: fn => setTimeout(fn, 15),
      setTimeout,
      clearTimeout,
      Date,
      WeakMap,
      WeakSet,
    },
  );
  await new Promise(r => setTimeout(r, 5));
  const rowEl = { nodeType: 1, tagName: 'TR', matches: sel => /tr/i.test(sel), querySelector: () => null, closest: () => null };
  cbD([{ type: 'childList', target: { nodeType: 1, closest: () => null }, addedNodes: [rowEl], removedNodes: [] }]);
  const escalatedOutcome = await escalatedPromise;
  assert.equal(escalatedOutcome, 'quiet', 'L1 must escalate seamlessly to standard quiet window on DOM mutation');
});

// ============================================================================
// 3. Unit checks: W6R-07 G1-3, enableBrokerMux, activeTargetId cache, dHash
// ============================================================================

test('W6R-07 G1-3 (extension never intercepts file chooser), enableBrokerMux default, activeTargetId cache, and 64-bit PNG dHash', async () => {
  // enableBrokerMux option pass-through defaults to true and honors false override
  const defaultLane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  assert.equal(defaultLane.enableBrokerMux, true);
  const disabledMuxLane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' }, enableBrokerMux: false });
  assert.equal(disabledMuxLane.enableBrokerMux, false);

  // Active target cache on headless reveal()
  const activateCalls = [];
  const headlessBrowser = {
    key: 'agent',
    name: 'MockChrome',
    source: 'agent',
    headless: true,
    status: 'connected',
    activeTargetId: null,
    url: 'ws://127.0.0.1:9222/devtools/browser/cache-test',
    cdp: {
      closed: false,
      close: () => {},
      send: async (method, params) => {
        if (method === 'Target.activateTarget') activateCalls.push(params.targetId);
        return {};
      },
    },
  };
  defaultLane.browsers.set(headlessBrowser.url, headlessBrowser);
  const tabA = defaultLane.tabFor(headlessBrowser, { targetId: 'tgt-a', title: 'A', url: 'https://a.example' });
  await defaultLane.reveal(tabA);
  await defaultLane.reveal(tabA);
  assert.deepEqual(activateCalls, ['tgt-a'], 'second reveal on already-active headless tab must skip Target.activateTarget');

  // Target.targetInfoChanged invalidates cache
  defaultLane.onEvent(headlessBrowser, {
    method: 'Target.targetInfoChanged',
    params: { targetInfo: { targetId: 'tgt-a', title: 'A2', url: 'https://a.example/2' } },
  });
  assert.equal(headlessBrowser.activeTargetId, null);
  await defaultLane.reveal(tabA);
  assert.deepEqual(activateCalls, ['tgt-a', 'tgt-a'], 'reveal after Target.targetInfoChanged re-activates target');

  // Target.targetDestroyed invalidates cache
  defaultLane.onEvent(headlessBrowser, { method: 'Target.targetDestroyed', params: { targetId: 'tgt-a' } });
  assert.equal(headlessBrowser.activeTargetId, null);

  // W6R-07 G1-3: extension tab MUST NOT send Page.setInterceptFileChooserDialog during click!
  const extMethods = [];
  const extBrowser = {
    key: 'bext1',
    name: 'Chrome (extension)',
    source: 'extension',
    status: 'connected',
    url: 'extension://bext1/1',
    extCaps: { pageOpsLevel: 2, optionIntent: 1 },
    cdp: {
      closed: false,
      close: () => {},
      send: async (method, params) => {
        extMethods.push(method);
        if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'ext-t1', type: 'page', url: 'https://ext.example/' }] };
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1', loaderId: 'doc1', url: 'https://ext.example/' } } };
        if (method === 'Accessibility.getPartialAXTree') return { nodes: [{ role: { value: 'button' }, name: { value: 'Upload file' } }] };
        if (method === 'Accessibility.getFullAXTree') return { nodes: [{ nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Ext' }, childIds: ['2'] }, { nodeId: '2', backendDOMNodeId: 77, role: { value: 'button' }, name: { value: 'Upload file' } }] };
        if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-77' } };
        if (method === 'DOM.getContentQuads') return { quads: [[10, 10, 110, 10, 110, 40, 10, 40]] };
        if (method === 'Page.getLayoutMetrics') return { cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 } };
        if (method === 'DOM.getNodeForLocation') return { backendNodeId: 77, frameId: 'f1' };
        if (method === 'Runtime.callFunctionOn') {
          const fn = String(params?.functionDeclaration ?? '');
          if (fn.includes('isConnected')) return { result: { value: true } };
          if (fn.includes('closest(\'option\')')) return { result: { value: null } };
          if (fn.includes('aria-disabled')) return { result: { value: false } };
          return { result: { value: true } };
        }
        if (method === 'Runtime.evaluate') {
          if (String(params?.expression ?? '').includes('location.href')) return { result: { value: 'https://ext.example/' } };
          return { result: { value: '' } };
        }
        return {};
      },
    },
  };
  defaultLane.browsers.set(extBrowser.url, extBrowser);
  const extTab = defaultLane.tabFor(extBrowser, { targetId: 'ext-t1', title: 'Ext', url: 'https://ext.example/' });
  extTab.sessionId = 'ext-s1';
  extTab.mainFrameId = 'f1';
  extTab.document = 'doc1';
  extTab.frames = new Map([['f1', { id: 'f1', parentId: null, sessionId: 'ext-s1', rendererRoot: 'f1', document: 'doc1', url: 'https://ext.example/' }]]);
  defaultLane.bySession.set('ext-s1', extTab);
  const extFileBtnId = defaultLane.idFor(extTab, { frameId: 'f1', document: 'doc1', sessionId: 'ext-s1', backendNodeId: 77 });
  const extClickRes = await defaultLane.run('click', { elementId: extFileBtnId }, {});
  assert.equal(extMethods.includes('Page.setInterceptFileChooserDialog'), false, 'G1-3: extension mode must NEVER call Page.setInterceptFileChooserDialog');
  assert.equal(extClickRes.meta.filePickerHandoff, true, 'G1-3: clicking a file control on extension returns clear handoff metadata');

  // PNG 64-bit dHash deterministic & sensitive to gradient changes
  const leftBright = makeTestPng(36, 32, x => (x < 18 ? [240, 240, 240] : [20, 20, 20]));
  const rightBright = makeTestPng(36, 32, x => (x >= 18 ? [240, 240, 240] : [20, 20, 20]));
  const h1 = computePngDHash(leftBright);
  const h1Again = computePngDHash(leftBright);
  const h2 = computePngDHash(rightBright);
  assert.match(h1, /^[0-9a-f]{16}$/);
  assert.equal(h1, h1Again);
  assert.notEqual(h1, h2);

  // Dialog safety classifier redline unit checks
  assert.equal(classifyExpectedDialogSafety({ type: 'beforeunload', message: '' }).safe, false);
  assert.equal(classifyExpectedDialogSafety({ type: 'confirm', message: 'Proceed with preview?' }).safe, true);
  assert.equal(classifyExpectedDialogSafety({ type: 'confirm', message: 'Confirm payment of $49.99?' }).safe, false);
  assert.equal(classifyExpectedDialogSafety({ type: 'confirm', message: 'Enter your p\u200Bassword to continue' }).safe, false, 'invisible chars cannot bypass high-risk dialog guard');
  assert.equal(classifyExpectedDialogSafety({ type: 'confirm', message: 'Permanently delete this repository?' }).safe, false);
  defaultLane.close();
  disabledMuxLane.close();
});

// ============================================================================
// 4. Live Headless Chromium E2E: Semantic Drag, Safe expectDialog, dHash Dedupe, CDP RPCs
// ============================================================================

test('Live headless Chromium: semantic drag + Shift, safe expectDialog (with redlines), screenshot dHash dedupe, and CDP RPC reduction', async () => {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>W6B Live Fixture</title>
  <style>
    body { margin: 0; padding: 24px; font-family: sans-serif; background: #f8fafc; }
    .row { display: flex; gap: 40px; align-items: center; margin-bottom: 20px; }
    #dragSrc { width: 120px; height: 60px; background: #2563eb; color: #fff; border: 0; border-radius: 6px; font-size: 14px; }
    #dragDst { width: 140px; height: 60px; background: #0f766e; color: #fff; border: 0; border-radius: 6px; font-size: 14px; }
    #visualBanner { width: 320px; height: 64px; background: #1d4ed8; color: #fff; display: flex; align-items: center; justify-content: center; margin-bottom: 16px; font-weight: bold; }
    button { padding: 8px 14px; margin: 4px; }
  </style>
</head>
<body>
  <div id="visualBanner">BANNER_BLUE_V1</div>
  <div class="row">
    <button id="dragSrc" type="button">DragSource</button>
    <button id="dragDst" type="button">DropTarget</button>
  </div>
  <div id="dragState">drag=idle</div>
  <div id="coordDragState">coordDrag=idle</div>

  <div>
    <button id="benignConfirmBtn" type="button">BenignConfirm</button>
    <button id="benignPromptBtn" type="button">BenignPrompt</button>
    <button id="pwConfirmBtn" type="button">PasswordConfirm</button>
    <button id="payConfirmBtn" type="button">PaymentConfirm</button>
    <a id="leaveLink" href="/other">LeavePage</a>
  </div>
  <div id="dialogState">confirm=none prompt=none</div>

  <div>
    <label for="plainInput">PlainInput</label>
    <input id="plainInput" aria-label="PlainInput" value="" oninput="document.getElementById('plainBtn').focus()" />
    <button id="plainBtn" type="button">PlainClick</button>
    <button id="visualToggleBtn" type="button">ToggleBanner</button>
  </div>
  <div id="plainState">clicks=0</div>

  <script>
    let dragActive = false;
    let dragShift = false;
    let moveCount = 0;
    let downX = 0, downY = 0;
    document.getElementById('dragSrc').addEventListener('mousedown', e => {
      dragActive = true;
      dragShift = Boolean(e.shiftKey);
      moveCount = 0;
      downX = Math.round(e.clientX);
      downY = Math.round(e.clientY);
    });
    window.addEventListener('mousemove', e => {
      if (dragActive) {
        moveCount++;
        if (e.shiftKey) dragShift = true;
      }
    });
    document.getElementById('dragDst').addEventListener('mouseup', e => {
      if (dragActive) {
        dragActive = false;
        const shiftEnd = Boolean(e.shiftKey);
        document.getElementById('dragState').textContent =
          'drag=dropped shiftStart=' + dragShift + ' shiftEnd=' + shiftEnd + ' moves=' + moveCount;
      }
    });
    let coordStart = null;
    window.addEventListener('mousedown', e => {
      if (e.target.id !== 'dragSrc') coordStart = { x: Math.round(e.clientX), y: Math.round(e.clientY) };
    });
    window.addEventListener('mouseup', e => {
      if (coordStart) {
        document.getElementById('coordDragState').textContent =
          'coordDrag=' + coordStart.x + ',' + coordStart.y + '->' + Math.round(e.clientX) + ',' + Math.round(e.clientY);
        coordStart = null;
      }
    });

    document.getElementById('benignConfirmBtn').addEventListener('click', () => {
      const ok = confirm('Proceed with preview layout?');
      document.getElementById('dialogState').textContent = 'confirm=' + (ok ? 'ACCEPTED' : 'DISMISSED');
    });
    document.getElementById('benignPromptBtn').addEventListener('click', () => {
      const val = prompt('Enter tag name:', 'default-tag');
      document.getElementById('dialogState').textContent = 'prompt=' + String(val);
    });
    document.getElementById('pwConfirmBtn').addEventListener('click', () => {
      const ok = confirm('Confirm password change for your account?');
      document.getElementById('dialogState').textContent = 'pwConfirm=' + String(ok);
    });
    document.getElementById('payConfirmBtn').addEventListener('click', () => {
      const ok = confirm('Confirm payment of $99.00 on credit card?');
      document.getElementById('dialogState').textContent = 'payConfirm=' + String(ok);
    });

    window.__armBeforeUnload = false;
    window.addEventListener('beforeunload', e => {
      if (!window.__armBeforeUnload) return;
      e.preventDefault();
      e.returnValue = '';
    });
    document.getElementById('leaveLink').addEventListener('click', () => {
      window.__armBeforeUnload = true;
    });

    let clicks = 0;
    document.getElementById('plainBtn').addEventListener('click', () => {
      clicks++;
      document.getElementById('plainState').textContent = 'clicks=' + clicks;
    });
    document.getElementById('visualToggleBtn').addEventListener('click', () => {
      const b = document.getElementById('visualBanner');
      b.style.background = '#dc2626';
      b.textContent = 'BANNER_RED_V2';
    });
  </script>
</body>
</html>`;

  const server = http.createServer((req, res) => {
    if (req.url === '/other') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Other</title><p>Other page</p>');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/`;
  const tmpProfile = await mkdtemp(path.join(os.tmpdir(), 'wcu-w6b-chromium-'));
  const lane = new BrowserLane({
    env: {
      ...process.env,
      WCU_BROWSER_LANE: 'on',
      WCU_BROWSER_HEADLESS: '1',
      WCU_BROWSER_PROFILE: tmpProfile,
      WCU_BROWSER_EXTENSION_PIPE: '',
      WCU_BROWSER_ATTACH_USER: '0',
      WCU_BROWSER_SIGNIN: '0',
    },
  });

  try {
    const opened = await lane.run('set_value', { elementId: 'dsh:new-tab', value: baseUrl }, {});
    const tabId = opened.meta.opened.id;
    const snap = await lane.run('snapshot', { browserTab: tabId }, {});
    const dragSrcId = idOf(snap, /button "DragSource"/);
    const dragDstId = idOf(snap, /button "DropTarget"/);
    const benignConfirmId = idOf(snap, /button "BenignConfirm"/);
    const benignPromptId = idOf(snap, /button "BenignPrompt"/);
    const pwConfirmId = idOf(snap, /button "PasswordConfirm"/);
    const payConfirmId = idOf(snap, /button "PaymentConfirm"/);
    const leaveLinkId = idOf(snap, /link "LeavePage"/);
    const plainInputId = idOf(snap, /textbox "PlainInput"/);
    const plainBtnId = idOf(snap, /button "PlainClick"/);
    const visualToggleId = idOf(snap, /button "ToggleBanner"/);

    // 4A. Semantic drag({ fromElementId, toElementId, modifiers: ['Shift'] })
    const dragRes = await lane.run('drag', {
      fromElementId: dragSrcId,
      toElementId: dragDstId,
      modifiers: ['Shift'],
    }, {});
    assert.equal(dragRes.meta.ok, true);
    assert.equal(dragRes.meta.fromElementId, dragSrcId);
    assert.equal(dragRes.meta.toElementId, dragDstId);
    assert.deepEqual(dragRes.meta.modifiers, ['Shift']);
    assert.match(dragRes.text, /drag=dropped shiftStart=true shiftEnd=true/, `Expected Shift semantic drag drop, got:\n${dragRes.text}`);

    // Backward-compatible coordinate { fromX, fromY, toX, toY } drag
    const coordDragRes = await lane.run('drag', {
      browserTab: tabId,
      fromX: 40,
      fromY: 320,
      toX: 180,
      toY: 360,
    }, {});
    assert.equal(coordDragRes.meta.ok, true);
    assert.match(coordDragRes.text, /coordDrag=40,320->180,360/);

    // 4B. Safe expectDialog: handles benign confirm & prompt
    const confirmRes = await lane.run('click', {
      elementId: benignConfirmId,
      expectDialog: { action: 'accept' },
    }, {});
    assert.equal(confirmRes.meta.handledDialog, 'accepted');
    assert.equal(confirmRes.meta.dialog, undefined, 'benign confirm must be auto-handled cleanly');
    assert.match(confirmRes.text, /confirm=ACCEPTED/);

    const promptRes = await lane.run('click', {
      elementId: benignPromptId,
      expectDialog: { action: 'accept', promptText: 'wave6b-tag' },
    }, {});
    assert.equal(promptRes.meta.handledDialog, 'accepted');
    assert.equal(promptRes.meta.expectedDialog?.promptText, 'wave6b-tag');
    assert.match(promptRes.text, /prompt=wave6b-tag/);

    // HARD SECURITY REDLINE: password confirm MUST be refused (manual barrier preserved!)
    const pwRes = await lane.run('click', {
      elementId: pwConfirmId,
      expectDialog: { action: 'accept' },
    }, {});
    assert.equal(pwRes.meta.handledDialog, undefined, 'password confirm MUST NOT be auto-handled');
    assert.equal(pwRes.meta.expectDialogSkipped?.refused, true);
    assert.equal(pwRes.meta.dialog?.type, 'confirm');
    assert.match(pwRes.meta.dialog?.message ?? '', /password/i);
    const pwDismiss = await lane.run('keypress', { browserTab: tabId, keys: ['Escape'] }, {});
    assert.equal(pwDismiss.meta.handledDialog, 'dismissed');

    // HARD SECURITY REDLINE: payment confirm MUST be refused (manual barrier preserved!)
    const payRes = await lane.run('click', {
      elementId: payConfirmId,
      expectDialog: { action: 'accept' },
    }, {});
    assert.equal(payRes.meta.handledDialog, undefined, 'payment confirm MUST NOT be auto-handled');
    assert.equal(payRes.meta.expectDialogSkipped?.refused, true);
    assert.equal(payRes.meta.dialog?.type, 'confirm');
    assert.match(payRes.meta.dialog?.message ?? '', /payment/i);
    const payDismiss = await lane.run('keypress', { browserTab: tabId, keys: ['Escape'] }, {});
    assert.equal(payDismiss.meta.handledDialog, 'dismissed');

    // HARD SECURITY REDLINE: beforeunload MUST NEVER be auto-handled!
    const leaveRes = await lane.run('click', {
      elementId: leaveLinkId,
      expectDialog: { action: 'accept' },
    }, {});
    assert.equal(leaveRes.meta.handledDialog, undefined, 'beforeunload MUST NEVER be auto-handled');
    assert.equal(leaveRes.meta.expectDialogSkipped?.refused, true);
    assert.equal(leaveRes.meta.expectDialogSkipped?.reason, 'beforeunload_blocked');
    assert.equal(leaveRes.meta.dialog?.type, 'beforeunload');
    const leaveDismiss = await lane.run('keypress', { browserTab: tabId, keys: ['Escape'] }, {});
    assert.equal(leaveDismiss.meta.handledDialog, 'dismissed');

    // 4C. Screenshot 64-bit dHash dedupe with skipIfUnchanged: true
    const shot1 = await lane.run('screenshot', { browserTab: tabId, maxWidth: 800 }, {});
    assert.ok(typeof shot1.screenshot?.base64 === 'string' && shot1.screenshot.base64.length > 500);
    assert.match(shot1.meta.frameHash, /^dhash64:[0-9a-f]{16}:[0-9a-f]{16}$/);
    assert.equal(shot1.meta.unchangedSinceLastCapture, false);

    const shot2 = await lane.run('screenshot', { browserTab: tabId, maxWidth: 800, skipIfUnchanged: true }, {});
    assert.equal(shot2.screenshot.ok, true);
    assert.equal(shot2.screenshot.unchangedSinceLastCapture, true);
    assert.equal(shot2.meta.unchangedSinceLastCapture, true);
    assert.equal(shot2.screenshot.frameHash, shot1.meta.frameHash);
    assert.equal(shot2.screenshot.base64, undefined, 'skipIfUnchanged:true must omit duplicate base64 payload');

    // Visual DOM change invalidates unchanged detection and delivers fresh base64
    await lane.run('click', { elementId: visualToggleId }, {});
    const shot3 = await lane.run('screenshot', { browserTab: tabId, maxWidth: 800, skipIfUnchanged: true }, {});
    assert.equal(shot3.meta.unchangedSinceLastCapture, false);
    assert.notEqual(shot3.meta.frameHash, shot1.meta.frameHash);
    assert.ok(typeof shot3.screenshot?.base64 === 'string' && shot3.screenshot.base64.length > 500);

    // 4D. CDP RPC count verification (active target cache + merged pre-action probe + L0 settle + merged focused snapshot)
    const tab = lane.tabs.get(tabId);
    assert.ok(tab && tab.browser?.cdp);
    // Warm active target cache once via reveal
    await lane.reveal(tab);
    assert.equal(tab.browser.activeTargetId, tab.targetId);

    const cdpLog = [];
    const origSend = tab.browser.cdp.send.bind(tab.browser.cdp);
    tab.browser.cdp.send = (method, params, sessionId, timeoutMs) => {
      cdpLog.push({ method, params });
      return origSend(method, params, sessionId, timeoutMs);
    };
    try {
      // Non-<option> click: zero Target.activateTarget, zero OPTION_PICK / DISABLED / standalone TRACE_TARGET_META RPCs
      cdpLog.length = 0;
      const plainClick = await lane.run('click', { elementId: plainBtnId }, {});
      assert.match(plainClick.text, /clicks=1/);
      const activateDuringClick = cdpLog.filter(c => c.method === 'Target.activateTarget');
      const optionPickCalls = cdpLog.filter(c => c.method === 'Runtime.callFunctionOn' && String(c.params?.functionDeclaration ?? '').includes('select.selectedIndex'));
      const separateDisabledCalls = cdpLog.filter(c => {
        const fn = String(c.params?.functionDeclaration ?? '');
        return c.method === 'Runtime.callFunctionOn' && fn.includes(':disabled') && !fn.includes('isDetachedFile');
      });
      const separateTraceMetaCalls = cdpLog.filter(c => {
        const fn = String(c.params?.functionDeclaration ?? '');
        return c.method === 'Runtime.callFunctionOn' && fn.includes('data-test-id') && !fn.includes('isDetachedFile');
      });
      const mergedProbeCalls = cdpLog.filter(c => c.method === 'Runtime.callFunctionOn' && String(c.params?.functionDeclaration ?? '').includes('isDetachedFile'));
      assert.equal(activateDuringClick.length, 0, 'activeTargetId cache must skip redundant Target.activateTarget');
      assert.equal(optionPickCalls.length, 0, 'merged probe must skip chooseOption RPC on non-<option> button');
      assert.equal(separateDisabledCalls.length, 0, 'merged probe must avoid separate DISABLED RPC');
      assert.equal(separateTraceMetaCalls.length, 0, 'merged probe must avoid separate TRACE_TARGET_META RPC');
      assert.equal(mergedProbeCalls.length, 1, 'exactly 1 merged pre-action probe RPC per direct-CDP click');

      // L0 focus: skips QUIET_SCRIPT_V2 completely when no navigation/blocking request occurs
      cdpLog.length = 0;
      await lane.run('focus', { elementId: plainInputId }, {});
      const quietCallsOnFocus = cdpLog.filter(c => c.method === 'Runtime.evaluate' && String(c.params?.expression ?? '').includes('MutationObserver'));
      assert.equal(quietCallsOnFocus.length, 0, 'L0 focus must skip full QUIET_SCRIPT_V2 when no nav/blocking request occurred');

      // type_text: 1 focused pre-check + 1 pre-dispatch node identity lock + 1 settled readback
      // tied to that exact locked objectId (so auto-advancing focus shifts never read the next control).
      cdpLog.length = 0;
      const typed = await lane.run('type_text', { browserTab: tabId, text: 'hello-w6b' }, {});
      assert.equal(typed.meta.verifyValue, 'hello-w6b');
      const focusedSnapCalls = cdpLog.filter(c => c.method === 'Runtime.evaluate' && String(c.params?.expression ?? '').includes('safeValue') && String(c.params?.expression ?? '').includes("field = 'none'"));
      const fastL1Calls = cdpLog.filter(c => c.method === 'Runtime.evaluate' && String(c.params?.expression ?? '').includes('FAST_CONVERGE = true'));
      assert.equal(focusedSnapCalls.length, 1, `type_text must read focus once before typing (never re-read shifted activeElement), got ${focusedSnapCalls.length}`);
      const insertAt = cdpLog.findIndex(c => c.method === 'Input.insertText');
      assert.ok(insertAt > cdpLog.indexOf(focusedSnapCalls[0]), 'type_text must check focus before dispatch');
      const locked = cdpLog.slice(0, insertAt).filter(c => c.method === 'DOM.describeNode' && c.params?.objectId);
      assert.equal(locked.length, 1, 'type_text must capture one original focused node before dispatch');
      const readbacks = cdpLog.slice(insertAt + 1).filter(c => c.method === 'Runtime.callFunctionOn'
        && c.params?.objectId === locked[0].params.objectId
        && String(c.params?.functionDeclaration ?? '').includes('isDetachedFile'));
      assert.equal(readbacks.length, 1, 'type_text must perform exactly 1 settled readback on the locked original node even after focus moves');
      assert.equal(fastL1Calls.length, 1, 'plain type_text must use L1 fast convergence quiet script');
    } finally {
      tab.browser.cdp.send = origSend;
    }
  } finally {
    try { lane.close(); } catch {}
    try { server.closeAllConnections?.(); } catch {}
    await new Promise(resolve => server.close(resolve));
    await rm(tmpProfile, { recursive: true, force: true }).catch(() => {});
  }
});

// ============================================================================
// Runner
// ============================================================================

let passed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    passed++;
    console.log(`PASS: ${name}`);
  } catch (err) {
    console.error(`FAIL: ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}
if (!process.exitCode) {
  console.log(`ALL ${passed}/${tests.length} v7-w6b-camel-drag-perf tests passed.`);
}
