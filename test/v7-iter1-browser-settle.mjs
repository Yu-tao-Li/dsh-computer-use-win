// Iteration 1 Regression Test Suite:
// 1. settle() 3000+2000ms double-wait fix & RequestTracker budget enforcement
// 2. extension_020 redacted request metadata (streamingHint, endpointKey, hasContentLength, streamingMime)
// 3. JS dialog handling (skip click observer/releaseObject stall, allow activate_window, clarified messages)
// 4. invoke(expand|collapse) confirmation, changes() depth + re-parent detection, elementInfo backend,
//    webMcpCacheKey hash invariance, benign no_business_confirmation diagnostics skip
// 5. keypress.thenKeys pre-validation + deadlineMs enforcement + BiDi BROWSER_BIDI_UNSUPPORTED rejection
// Zero third-party dependencies; deterministic unit tests.
import assert from 'node:assert/strict';

import { BrowserLane } from '../mcp/browser.mjs';
import { BidiBrowserLane } from '../mcp/browser-bidi.mjs';
import {
  RequestTracker,
  SETTLE_CONSTANTS,
  classifyNetworkRequest,
  shouldWaitForRequest,
} from '../mcp/browser-settle.mjs';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function makeMockBrowser(overrides = {}) {
  return {
    key: 'dsh',
    name: 'MockChrome',
    source: 'agent',
    status: 'connected',
    url: 'ws://127.0.0.1:9222/devtools/browser/iter1-mock',
    cdp: { closed: false, send: async () => ({}) },
    ...overrides,
  };
}

function makeMockTab(lane, browser, overrides = {}) {
  const tab = lane.tabFor(browser, {
    targetId: overrides.targetId ?? `tgt-${Math.random().toString(36).slice(2, 8)}`,
    title: overrides.title ?? 'Iter1 Fixture',
    url: overrides.url ?? 'https://app.example.test/page',
    ...(overrides.documentVersion !== undefined ? { documentVersion: overrides.documentVersion } : {}),
  });
  tab.sessionId = overrides.sessionId ?? `sess-${tab.key}`;
  tab.mainFrameId = overrides.mainFrameId ?? `frame-${tab.key}`;
  tab.document = overrides.document ?? `doc-${tab.key}`;
  tab.opened = true;
  tab.ids ??= new Map();
  tab.byNode ??= new Map();
  tab.last ??= { url: tab.url, outlineHash: 'h-init', lines: new Map(), controls: [] };
  lane.bySession.set(tab.sessionId, tab);
  Object.assign(tab, overrides);
  return tab;
}

// ============================================================================
// Group 1: settle() double-wait fix & RequestTracker budget enforcement
// ============================================================================

test('G1.1: computeWaitBudgetMs computes remaining budget from entry.startedAt when enforceBudget=true', () => {
  const tracker = new RequestTracker();
  tracker.beginAction();
  const t0 = 10000;

  tracker.onRequestWillBeSent({
    requestId: 'get-1',
    type: 'Fetch',
    request: { method: 'GET', url: 'https://app.example.test/api/data' },
  }, t0);

  // Without enforceBudget: full budget preserved for legacy callers.
  assert.equal(tracker.computeWaitBudgetMs(t0 + 1500), SETTLE_CONSTANTS.NET_READ_XHR_BUDGET_MS);
  // With enforceBudget: exact remaining budget from entry.startedAt.
  assert.equal(tracker.computeWaitBudgetMs(t0 + 1500, { enforceBudget: true }), 500);
  assert.equal(tracker.computeWaitBudgetMs(t0 + 1999, { enforceBudget: true }), 1);
  assert.equal(tracker.computeWaitBudgetMs(t0 + 2000, { enforceBudget: true }), 0);
  assert.equal(tracker.hasBlockingRequests(t0 + 2000, { enforceBudget: true }), false);

  // Newer POST adds its own remaining 2500ms budget without extending expired GET.
  tracker.onRequestWillBeSent({
    requestId: 'post-1',
    type: 'XHR',
    request: { method: 'POST', url: 'https://app.example.test/api/save' },
  }, t0 + 1500);
  assert.equal(tracker.computeWaitBudgetMs(t0 + 2000, { enforceBudget: true }), 2000);
  assert.equal(tracker.computeWaitBudgetMs(t0 + 4000, { enforceBudget: true }), 0);
});

test('G1.2: onWaitBudgetExpired marks expired non-mutating GET entries streaming=true while keeping fresh GETs & pending POSTs', () => {
  const tracker = new RequestTracker();
  tracker.beginAction();
  const t0 = 20000;

  // Stuck GET with URL and no response -> streaming=true + memorized as long-poll.
  const stuckGet = tracker.onRequestWillBeSent({
    requestId: 'stuck-get',
    type: 'Fetch',
    request: { method: 'GET', url: 'https://app.example.test/api/feed' },
  }, t0);

  // Stuck GET without URL (e.g. extension_012) -> streaming=true, not memorized.
  const opaqueGet = tracker.onRequestWillBeSent({
    requestId: 'opaque-get',
    type: 'XHR',
    method: 'GET',
  }, t0);

  // Stuck GET that received headers (Content-Length present) and stalled mid-body -> streaming=true, not memorized.
  const stalledBodyGet = tracker.onRequestWillBeSent({
    requestId: 'stalled-body',
    type: 'Fetch',
    request: { method: 'GET', url: 'https://app.example.test/api/blob' },
  }, t0);
  tracker.onResponseReceived({
    requestId: 'stalled-body',
    response: { status: 200, mimeType: 'application/json', headers: { 'Content-Length': '1024' } },
  }, t0 + 50);

  // Fresh GET started just 200ms before expiry -> must NOT be prematurely marked streaming.
  const freshGet = tracker.onRequestWillBeSent({
    requestId: 'fresh-get',
    type: 'Fetch',
    request: { method: 'GET', url: 'https://app.example.test/api/recent' },
  }, t0 + 1850);

  // Mutating POST -> must be marked pending=true, NEVER streaming=true.
  const slowPost = tracker.onRequestWillBeSent({
    requestId: 'slow-post',
    type: 'Fetch',
    request: { method: 'POST', url: 'https://app.example.test/api/commit' },
  }, t0);

  const learned = tracker.onWaitBudgetExpired(t0 + 2050);

  assert.equal(stuckGet.streaming, true);
  assert.equal(opaqueGet.streaming, true);
  assert.equal(stalledBodyGet.streaming, true);
  assert.equal(freshGet.streaming, false, 'fresh GET below budget must not be prematurely marked streaming');
  assert.equal(slowPost.streaming, false, 'POST must never be marked streaming');
  assert.equal(slowPost.pending, true, 'POST must be marked pending');
  assert.deepEqual(learned, ['https://app.example.test/api/feed']);

  // Finish freshGet and slowPost; stuck GETs must no longer block even WITHOUT enforceBudget!
  tracker.onLoadingFinished('fresh-get');
  tracker.onLoadingFinished('slow-post');
  assert.equal(tracker.hasBlockingRequests(t0 + 2100), false, 'expired GETs marked streaming must not re-block subsequent calls');
});

test('Extension settle uses the negotiated quiet operation for each action', async () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const browser = makeMockBrowser({ key: 'ext', source: 'extension', extCaps: { pageOpsLevel: 3 } });
  const tab = makeMockTab(lane, browser, { loadSeq: 1, loading: false, domReady: true });
  const ops = globalThis.dshPageOperations.expressions;
  const observed = [];
  lane.send = async (_tab, method, params) => {
    if (method === 'Runtime.evaluate') observed.push(params.expression);
    return { result: { value: true } };
  };
  for (const [level, action, expected] of [
    [3, 'click', 'quietV2'], [4, 'invoke', 'quietV2'], [4, 'scroll', 'quietL1'],
    [2, 'click', 'quiet'], [1, 'scroll', 'quiet'],
  ]) {
    browser.extCaps.pageOpsLevel = level;
    await lane.settle(tab, {}, tab.loadSeq, { action });
    assert.equal(observed.length, 1);
    assert.ok(observed.pop() === ops[expected], `level ${level} ${action} should use ${expected}`);
  }
});

test('G1.3: settle() exits early on broken <img> (domReady=true, loading=true) and skips duplicate second load()', async () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const browser = makeMockBrowser();
  const tab = makeMockTab(lane, browser, { loadSeq: 2, loading: true, domReady: true });
  // Stub quiet script to resolve immediately.
  lane.send = async () => ({ result: { value: { reason: 'quiet', transientNotices: [] } } });

  const t0 = Date.now();
  await lane.settle(tab, {}, 1, { tier: 'L2' });
  const elapsed = Date.now() - t0;

  // Expect ~40ms initial + 350ms grace = ~390ms (definitely < 1200ms; old double-wait was 700ms-6000ms).
  assert.ok(elapsed < 1200, `settle() with broken <img> (no XHR) must exit after brief grace, took ${elapsed}ms`);
});

test('G1.4: settle() exits load() immediately once blocking XHR drains after domReady (no 3000ms lock)', async () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const browser = makeMockBrowser();
  const tab = makeMockTab(lane, browser, { loadSeq: 2, loading: true, domReady: true });
  lane.send = async () => ({ result: { value: { reason: 'quiet', transientNotices: [] } } });

  tab.requests.beginAction();
  tab.requests.onRequestWillBeSent({
    requestId: 'xhr-fast',
    type: 'Fetch',
    request: { method: 'GET', url: 'https://app.example.test/api/items' },
  });

  // XHR finishes after 500ms, while broken <img> keeps tab.loading === true forever.
  const timer = setTimeout(() => tab.requests.onLoadingFinished('xhr-fast'), 500);
  try {
    const t0 = Date.now();
    await lane.settle(tab, {}, 1, { tier: 'L2' });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed >= 450, `expected to wait for 500ms XHR, elapsed=${elapsed}ms`);
    assert.ok(elapsed < 1300, `settle() must exit promptly after XHR finishes instead of locking 3000ms, took ${elapsed}ms`);
  } finally {
    clearTimeout(timer);
  }
});

test('G1.5: settle() shares single GET budget across load() + waitRequests() and marks stuck GET streaming=true', async () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const browser = makeMockBrowser();
  const tab = makeMockTab(lane, browser, { loadSeq: 2, loading: true, domReady: true });
  lane.send = async () => ({ result: { value: { reason: 'quiet', transientNotices: [] } } });

  tab.requests.beginAction();
  const startedAt = Date.now() - 1200; // Already 1200ms old -> only ~800ms left of 2000ms budget!
  const stuckEntry = tab.requests.onRequestWillBeSent({
    requestId: 'stuck-get-nav',
    type: 'Fetch',
    request: { method: 'GET', url: 'https://app.example.test/api/hang' },
  }, startedAt);

  const t0 = Date.now();
  await lane.settle(tab, {}, 1, { tier: 'L2' });
  const elapsed = Date.now() - t0;

  // Remaining budget is ~800ms; must NOT lock 3000ms + 2000ms = 5000ms!
  assert.ok(elapsed < 1800, `settle() must enforce remaining budget from startedAt, took ${elapsed}ms`);
  assert.equal(stuckEntry.streaming, true, 'stuck GET must be marked streaming=true after budget expiry');
  assert.equal(tab.requests.hasBlockingRequests(Date.now()), false, 'subsequent checks must not re-block on stuck GET');
});

test('G1.6: settle() DOES run second load() when a NEW navigation starts during waitRequests()', async () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const browser = makeMockBrowser();
  const tab = makeMockTab(lane, browser, { loadSeq: 1, loading: false, domReady: true });
  lane.send = async () => ({ result: { value: { reason: 'quiet', transientNotices: [] } } });

  tab.requests.beginAction();
  tab.requests.onRequestWillBeSent({
    requestId: 'xhr-triggers-nav',
    type: 'Fetch',
    request: { method: 'POST', url: 'https://app.example.test/api/login' },
  });

  let secondNavFinished = false;
  // At 80ms XHR finishes AND triggers a brand-new navigation (loadSeq 1 -> 2, loading=true, domReady=false).
  // At 260ms the new navigation finishes (loading=false, domReady=true).
  const t1 = setTimeout(() => {
    tab.loadSeq = 2;
    tab.loading = true;
    tab.domReady = false;
    tab.requests.onLoadingFinished('xhr-triggers-nav');
  }, 80);
  const t2 = setTimeout(() => {
    secondNavFinished = true;
    tab.loading = false;
    tab.domReady = true;
    for (const wake of [...tab.loadWaiters]) wake();
  }, 260);

  try {
    await lane.settle(tab, {}, 1, { tier: 'L2' });
    assert.equal(secondNavFinished, true, 'second load() must run and wait for newly started navigation');
  } finally {
    clearTimeout(t1);
    clearTimeout(t2);
  }
});

// ============================================================================
// Group 2: extension_020 redacted request metadata in browser-settle.mjs
// ============================================================================

test('G2.1: extension_020 streamingHint exempts redacted streaming/telemetry requests immediately', () => {
  const tracker = new RequestTracker();
  tracker.beginAction();
  const t0 = 30000;

  const hinted = tracker.onRequestWillBeSent({
    requestId: 'ext-stream-1',
    type: 'Fetch',
    method: 'GET',
    streamingHint: true,
    endpointKey: 'a1b2c3d4e5f60708',
  }, t0);
  assert.equal(hinted.streaming, true);
  assert.equal(hinted.exemptReason, 'streaming_hint');
  assert.equal(hinted.urlPathKey, 'a1b2c3d4e5f60708');
  assert.equal(tracker.hasBlockingRequests(t0 + 10), false);

  // Even during soft-nav, a Script with streamingHint=true must NOT block.
  tracker.markSoftNavigation('https://app.example.test/route', t0);
  const hintedScript = classifyNetworkRequest(
    { requestId: 'ext-s1', type: 'Script', method: 'GET', streamingHint: true, endpointKey: 'ff00aa1122334455' },
    { now: t0 + 20, softNavActive: true },
  );
  assert.equal(hintedScript.streaming, true);
});

test('G2.2: extension_020 endpointKey triggers heartbeat cadence & long-poll memory for GET, NEVER for POST', () => {
  const tracker = new RequestTracker();
  const base = 40000;

  // 3 redacted GET heartbeats sharing endpointKey within 15s -> 3rd exempted!
  const hbKey = '1122334455667788';
  tracker.beginAction();
  const h1 = tracker.onRequestWillBeSent({ requestId: 'eh1', type: 'Fetch', method: 'GET', endpointKey: hbKey }, base);
  assert.equal(h1.streaming, false);
  assert.equal(h1.urlPathKey, hbKey);
  tracker.onLoadingFinished('eh1');

  tracker.beginAction();
  const h2 = tracker.onRequestWillBeSent({ requestId: 'eh2', type: 'Fetch', method: 'GET', endpointKey: hbKey }, base + 2000);
  assert.equal(h2.streaming, false);
  tracker.onLoadingFinished('eh2');

  tracker.beginAction();
  const h3 = tracker.onRequestWillBeSent({ requestId: 'eh3', type: 'Fetch', method: 'GET', endpointKey: hbKey }, base + 4000);
  assert.equal(h3.streaming, true);
  assert.equal(h3.exemptReason, 'heartbeat_cadence');
  tracker.onLoadingFinished('eh3');

  // Redacted GET long-poll using endpointKey -> learned on budget expiry -> next GET auto-exempted!
  const lpKey = 'deadbeefcafebabe';
  tracker.beginAction();
  const lp1 = tracker.onRequestWillBeSent({ requestId: 'elp1', type: 'XHR', method: 'GET', endpointKey: lpKey }, base + 20000);
  assert.equal(lp1.streaming, false);
  const learned = tracker.onWaitBudgetExpired(base + 22000);
  assert.deepEqual(learned, [lpKey]);
  assert.equal(lp1.streaming, true);
  tracker.onLoadingFinished('elp1');

  tracker.beginAction();
  const lp2 = tracker.onRequestWillBeSent({ requestId: 'elp2', type: 'XHR', method: 'GET', endpointKey: lpKey }, base + 25000);
  assert.equal(lp2.streaming, true);
  assert.equal(lp2.exemptReason, 'known_long_poll');
  tracker.onLoadingFinished('elp2');

  // Mutating POST with endpointKey MUST NEVER exempt via heartbeat or long-poll!
  const postKey = '9988776655443322';
  for (let i = 0; i < 4; i++) {
    tracker.beginAction();
    const p = tracker.onRequestWillBeSent({ requestId: `ep-${i}`, type: 'Fetch', method: 'POST', endpointKey: postKey }, base + 40000 + i * 500);
    assert.equal(p.streaming, false, `POST #${i + 1} with endpointKey must never be exempted`);
    tracker.onWaitBudgetExpired(base + 40000 + i * 500 + 2600);
    assert.equal(p.pending, true);
    assert.equal(p.streaming, false);
    tracker.onLoadingFinished(`ep-${i}`);
  }
});

test('G2.3: extension_020 onResponseReceived consumes top-level hasContentLength and streamingMime without headers', () => {
  const tracker = new RequestTracker();
  tracker.beginAction();
  const t0 = 50000;

  // 1. Redacted 200 GET with explicit hasContentLength: true -> MUST NOT prematurely exempt at 350ms!
  const fixedGet = tracker.onRequestWillBeSent({ requestId: 'r-fixed', type: 'Fetch', method: 'GET', endpointKey: 'aaaa1111' }, t0);
  tracker.onResponseReceived({
    requestId: 'r-fixed',
    status: 200,
    statusClass: '2xx',
    streamingMime: false,
    hasContentLength: true,
  }, t0 + 20);
  assert.equal(fixedGet.hasContentLength, true);
  assert.equal(shouldWaitForRequest(fixedGet, t0 + 20 + 500), true, 'hasContentLength=true must NOT take 350ms streaming grace');
  tracker.onLoadingFinished('r-fixed');

  // 2. Redacted 200 GET with explicit hasContentLength: false -> exempts at >= 350ms!
  const chunkedGet = tracker.onRequestWillBeSent({ requestId: 'r-chunk', type: 'Fetch', method: 'GET', endpointKey: 'bbbb2222' }, t0 + 100);
  tracker.onResponseReceived({
    requestId: 'r-chunk',
    status: 200,
    statusClass: '2xx',
    streamingMime: false,
    hasContentLength: false,
  }, t0 + 120);
  assert.equal(chunkedGet.hasContentLength, false);
  assert.equal(shouldWaitForRequest(chunkedGet, t0 + 120 + 200), true);
  assert.equal(shouldWaitForRequest(chunkedGet, t0 + 120 + 350), false);
  assert.equal(chunkedGet.exemptReason, 'streaming_body');
  tracker.onLoadingFinished('r-chunk');

  // 3. Redacted 200 POST with hasContentLength: false -> STILL never exempts at 350ms!
  const chunkedPost = tracker.onRequestWillBeSent({ requestId: 'r-post', type: 'Fetch', method: 'POST', endpointKey: 'cccc3333' }, t0 + 200);
  tracker.onResponseReceived({
    requestId: 'r-post',
    status: 200,
    statusClass: '2xx',
    streamingMime: false,
    hasContentLength: false,
  }, t0 + 220);
  assert.equal(shouldWaitForRequest(chunkedPost, t0 + 220 + 500), true, 'POST with hasContentLength=false must keep mutation budget');
  tracker.onLoadingFinished('r-post');

  // 4. Redacted streamingMime: true (even if mimeType omitted) -> instant mime_sse exemption!
  const sseExt = tracker.onRequestWillBeSent({ requestId: 'r-sse', type: 'Fetch', method: 'POST', endpointKey: 'dddd4444' }, t0 + 300);
  tracker.onResponseReceived({
    requestId: 'r-sse',
    status: 200,
    statusClass: '2xx',
    streamingMime: true,
    hasContentLength: false,
  }, t0 + 310);
  assert.equal(sseExt.streaming, true);
  assert.equal(sseExt.exemptReason, 'mime_sse');
  assert.equal(tracker.hasBlockingRequests(t0 + 315), false);
});

// ============================================================================
// Group 3: JS Dialog Handling in browser.mjs
// ============================================================================

test('G3.1: click triggering JS dialog skips FINISH_LINK_CLICK_OBSERVER & Runtime.releaseObject (no 2.0s stall) and clarifies DIALOG_NOTE', async () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const browser = makeMockBrowser();
  const tab = makeMockTab(lane, browser, { url: 'https://app.example.test/dialog-page' });
  tab.ids.set(1, 1001);
  tab.byNode.set(1001, 1);

  const postMouseRpcMethods = [];
  let mouseFired = false;

  lane.findTab = async () => tab;
  lane.nodeFor = (_t, idx) => (idx === 1 ? 1001 : undefined);
  lane.idFor = (_t, bnode) => (bnode === 1001 ? `${tab.key}:1` : `${tab.key}:0`);
  lane.guardPage = () => {};
  lane.reveal = async () => {};
  lane.frames = {
    validate: async () => {},
    intercept: async () => {},
    setNetworkEnabled: async () => {},
    focusedValue: async () => ({ result: { value: { connected: true, sensitive: false } } }),
  };
  lane.resolveAndProbeElement = async () => ({
    objectId: 'obj-btn-1',
    probe: {
      ok: true,
      connected: true,
      disabled: false,
      isOption: false,
      sensitive: false,
      meta: { tag: 'button', tagName: 'BUTTON', role: 'button', accessibleName: 'Delete Item' },
    },
  });
  lane.pointFor = async () => ({ x: 50, y: 50 });
  lane.pointAt = async () => {};
  lane.send = async (_t, method, params) => {
    if (!mouseFired && method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration || '').includes('observed')) {
      return { result: { objectId: 'obs-handle-1' } };
    }
    if (mouseFired) {
      postMouseRpcMethods.push(method);
      // Simulate a hanging CDP renderer if called during an open JS dialog!
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
    return {};
  };
  lane.mouse = async () => {
    mouseFired = true;
    tab.dialog = { type: 'confirm', message: 'Confirm delete?' };
    for (const wake of [...tab.dialogWaiters]) wake();
  };
  lane.fetchDiagnostics = async () => null;

  const t0 = Date.now();
  const res = await lane.runPage('click', { browserTab: tab.key, elementId: `${tab.key}:1` }, {});
  const elapsed = Date.now() - t0;

  assert.equal(res.meta.ok, true);
  assert.deepEqual(res.meta.dialog, { type: 'confirm', message: 'Confirm delete?' });
  assert.equal(postMouseRpcMethods.length, 0, `must skip FINISH_LINK_CLICK_OBSERVER and Runtime.releaseObject when dialog opens, got: ${postMouseRpcMethods}`);
  assert.ok(elapsed < 400, `dialog-triggering click must not stall 2.0s, took ${elapsed}ms`);
  assert.match(res.meta.verificationNote, /keypress Enter.*native browser accept.*OK\/确定/);
});

test('G3.2: activate_window succeeds while tab.dialog is open; blocked actions explain native browser accept', async () => {
  const cdpCalls = [];
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const browser = makeMockBrowser({
    cdp: {
      closed: false,
      send: async (method, params) => {
        cdpCalls.push({ method, params });
        return {};
      },
    },
  });
  const tab = makeMockTab(lane, browser, { targetId: 'tgt-dlg-1', url: 'https://app.example.test/alert' });
  tab.dialog = { type: 'alert', message: 'Saved!' };

  // 1. activate_window is allowed during an open JS dialog and calls Target.activateTarget.
  const actRes = await lane.runTabAction('activate_window', { browserTab: tab.key }, {}, { tabs: new Set() }, tab, null, false);
  assert.equal(actRes.meta.ok, true);
  assert.equal(actRes.meta.activated, true);
  assert.equal(actRes.meta.v7.outcome, 'confirmed');
  assert.ok(cdpCalls.some(c => c.method === 'Target.activateTarget' && c.params.targetId === 'tgt-dlg-1'));

  // 2. Other actions (e.g., tree) remain blocked with BROWSER_DIALOG_OPEN clarifying OK/确定 accept semantics.
  await assert.rejects(
    () => lane.runTabAction('tree', { browserTab: tab.key }, {}, { tabs: new Set() }, tab, null, false),
    err => {
      assert.match(err.message, /BROWSER_DIALOG_OPEN/);
      assert.match(err.message, /native browser accept.*OK\/确定/);
      return true;
    },
  );
});

// ============================================================================
// Group 4: invoke confirmation, changes() diff, elementInfo, webMcpCacheKey, diagnostics skip
// ============================================================================

test('G4.1: invoke(expand|collapse) re-reads aria-expanded / details.open after click and sets v7.outcome=confirmed only when target state reached', async () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const browser = makeMockBrowser();
  const tab = makeMockTab(lane, browser, { url: 'https://app.example.test/accordion' });
  tab.ids.set(10, 5001);
  tab.byNode.set(5001, 10);

  let preState = { ariaExpanded: 'false' };
  let postExpandedValue = true;
  let clicks = 0;

  lane.findTab = async () => tab;
  lane.nodeFor = (_t, idx) => (idx === 10 ? 5001 : undefined);
  lane.idFor = (_t, bnode) => (bnode === 5001 ? `${tab.key}:10` : `${tab.key}:0`);
  lane.guardPage = () => {};
  lane.reveal = async () => {};
  lane.frames = {
    validate: async () => {},
    intercept: async () => {},
    setNetworkEnabled: async () => {},
    focusedValue: async () => ({ result: { value: { connected: true, sensitive: false } } }),
  };
  lane.resolveAndProbeElement = async () => ({
    objectId: 'obj-acc-1',
    probe: {
      ok: true,
      connected: true,
      disabled: false,
      isOption: false,
      sensitive: false,
      ...preState,
      meta: { tag: 'button', tagName: 'BUTTON', role: 'button', accessibleName: 'Toggle Section' },
    },
  });
  lane.pointFor = async () => ({ x: 100, y: 60 });
  lane.pointAt = async () => {};
  lane.mouse = async () => { clicks++; };
  lane.settle = async () => ({ pendingMutation: false });
  lane.call = async (_t, _obj, fnSrc) => {
    if (String(fnSrc).includes('aria-expanded')) return postExpandedValue;
    return null;
  };
  lane.send = async () => ({});
  lane.outline = async () => ({
    title: 'Accordion',
    url: tab.url,
    outlineHash: 'h-stable',
    lines: [{ key: `${tab.key}:10`, id: `${tab.key}:10`, depth: 0, text: 'button "Toggle Section"' }],
    allLines: [{ key: `${tab.key}:10`, id: `${tab.key}:10`, depth: 0, text: 'button "Toggle Section"' }],
  });
  lane.fetchDiagnostics = async () => null;

  // 1. expand click succeeds -> aria-expanded flips to true -> v7.outcome === 'confirmed'!
  preState = { ariaExpanded: 'false' };
  postExpandedValue = true;
  const expRes = await lane.runPage('invoke', { browserTab: tab.key, elementId: `${tab.key}:10`, action: 'expand' }, {});
  assert.equal(clicks, 1);
  assert.equal(expRes.meta.expanded, true);
  assert.equal(expRes.meta.v7.outcome, 'confirmed');
  assert.equal(expRes.meta.v7.reason, 'expanded_confirmed');
  assert.notEqual(expRes.meta.v7.noVisibleEffect, true);

  // 2. collapse click succeeds -> details.open / aria-expanded flips to false -> v7.outcome === 'confirmed'!
  preState = { detailsOpen: true };
  postExpandedValue = false;
  const colRes = await lane.runPage('invoke', { browserTab: tab.key, elementId: `${tab.key}:10`, action: 'collapse' }, {});
  assert.equal(clicks, 2);
  assert.equal(colRes.meta.expanded, false);
  assert.equal(colRes.meta.v7.outcome, 'confirmed');
  assert.equal(colRes.meta.v7.reason, 'collapsed_confirmed');

  // 3. expand click does NOT change state (still false) -> v7.outcome MUST stay 'unconfirmed'!
  preState = { ariaExpanded: 'false' };
  postExpandedValue = false;
  const failExp = await lane.runPage('invoke', { browserTab: tab.key, elementId: `${tab.key}:10`, action: 'expand' }, {});
  assert.equal(clicks, 3);
  assert.equal(failExp.meta.expanded, false);
  assert.equal(failExp.meta.v7.outcome, 'unconfirmed');

  // 4. Extension tab path: DOM.describeNode re-reads <details open> -> v7.outcome === 'confirmed'!
  const extBrowser = makeMockBrowser({ key: 'ext', source: 'extension', extCaps: { pageOpsLevel: 2 } });
  const extTab = makeMockTab(lane, extBrowser, { url: 'https://app.example.test/details-ext' });
  extTab.ids.set(11, 5002);
  extTab.byNode.set(5002, 11);
  let detailsOpenAttr = false;
  lane.findTab = async () => extTab;
  lane.nodeFor = (_t, idx) => (idx === 11 ? 5002 : undefined);
  lane.idFor = (_t, bnode) => (bnode === 5002 ? `${extTab.key}:11` : `${extTab.key}:0`);
  lane.resolveElement = async () => 'obj-det-1';
  lane.refuseDisabled = async () => {};
  lane.chooseOption = async () => null;
  lane.describeNode = async () => 'details "Specs"';
  lane.collectTraceTargetMeta = async () => ({ tag: 'details', tagName: 'DETAILS', role: 'group', accessibleName: 'Specs' });
  lane.frames.markDirty = () => {};
  lane.mouse = async () => { detailsOpenAttr = true; };
  lane.send = async (_t, method) => {
    if (method === 'DOM.describeNode') {
      return { node: { nodeName: 'DETAILS', attributes: detailsOpenAttr ? ['open', ''] : [] } };
    }
    return {};
  };
  const extExpRes = await lane.runPage('invoke', { browserTab: extTab.key, elementId: `${extTab.key}:11`, action: 'expand' }, {});
  assert.equal(extExpRes.meta.expanded, true);
  assert.equal(extExpRes.meta.v7.outcome, 'confirmed');
  assert.equal(extExpRes.meta.v7.reason, 'expanded_confirmed');
});

test('G4.2: changes() preserves relative indentation depth and detects re-parented moves via parentAnchor / parentIndex', () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const browser = makeMockBrowser();
  const tab = makeMockTab(lane, browser, { url: 'https://app.example.test/board', title: 'Board' });

  // Part A: Relative indentation preserved for nested additions & removals.
  const baseLines = [
    { key: 't1:1', id: 't1:1', depth: 1, parentIndex: -1, text: 'main "Workspace"' },
    { key: 't1:2', id: 't1:2', depth: 2, parentIndex: 0, text: 'button "Open Modal"' },
    { key: 't1:3', id: 't1:3', depth: 2, parentIndex: 0, text: 'region "Backlog"' },
    { key: 't1:4', id: 't1:4', depth: 2, parentIndex: 0, text: 'region "Done"' },
    { key: 't1:5', id: 't1:5', depth: 3, parentIndex: 2, text: 'button "Task Alpha"' },
  ];
  lane.remember(tab, { lines: baseLines, allLines: baseLines });

  const withModal = [
    ...baseLines,
    { key: 't1:20', id: 't1:20', depth: 3, parentIndex: 0, text: 'dialog "Confirm"' },
    { key: 't1:21', id: 't1:21', depth: 4, parentIndex: 5, text: 'text "Proceed?"' },
    { key: 't1:22', id: 't1:22', depth: 5, parentIndex: 6, text: 'button "Yes"' },
  ];
  const modalDiff = lane.changes(tab, { lines: withModal, allLines: withModal });
  assert.equal(modalDiff.mode, 'diff');
  const diffLines = modalDiff.text.split('\n');
  assert.ok(diffLines.includes('+ [t1:20] dialog "Confirm"'), `expected depth-0 root addition:\n${modalDiff.text}`);
  assert.ok(diffLines.includes('+   [t1:21] text "Proceed?"'), `expected relative depth-1 indent:\n${modalDiff.text}`);
  assert.ok(diffLines.includes('+     [t1:22] button "Yes"'), `expected relative depth-2 indent:\n${modalDiff.text}`);

  // Part B: Re-parented move detected via parentIndex (derived parentAnchor 't1:3' -> 't1:4'), same text & depth!
  lane.remember(tab, { lines: baseLines, allLines: baseLines });
  const reparentedByIndex = [
    { key: 't1:1', id: 't1:1', depth: 1, parentIndex: -1, text: 'main "Workspace"' },
    { key: 't1:2', id: 't1:2', depth: 2, parentIndex: 0, text: 'button "Open Modal"' },
    { key: 't1:3', id: 't1:3', depth: 2, parentIndex: 0, text: 'region "Backlog"' },
    { key: 't1:4', id: 't1:4', depth: 2, parentIndex: 0, text: 'region "Done"' },
    { key: 't1:5', id: 't1:5', depth: 3, parentIndex: 3, text: 'button "Task Alpha"' }, // moved from parentIndex 2 (t1:3) -> 3 (t1:4)
  ];
  const moveDiff = lane.changes(tab, { lines: reparentedByIndex, allLines: reparentedByIndex });
  assert.equal(moveDiff.mode, 'diff', 're-parented move must NOT report unchanged');
  assert.match(moveDiff.text, /0 added, 1 changed, 0 removed/);
  assert.match(moveDiff.text, /~ \[t1:5\] button "Task Alpha"/);

  // Part C: Explicit parentAnchor change detected even when array order, key, depth, and text are identical.
  const explicitBefore = [
    { key: 't1:50', id: 't1:50', depth: 2, parentAnchor: 't1:10', text: 'button "Card X"' },
  ];
  const explicitAfter = [
    { key: 't1:50', id: 't1:50', depth: 2, parentAnchor: 't1:20', text: 'button "Card X"' },
  ];
  lane.remember(tab, { lines: explicitBefore, allLines: explicitBefore });
  const explicitMove = lane.changes(tab, { lines: explicitAfter, allLines: explicitAfter });
  assert.equal(explicitMove.mode, 'diff', 'explicit parentAnchor move must be detected as diff');
  assert.match(explicitMove.text, /0 added, 1 changed, 0 removed/);
  assert.match(explicitMove.text, /~ \[t1:50\] button "Card X"/);
});

test('G4.3: elementInfo() includes backend: this.backendOf(tab) for both CDP and extension_020', async () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const cdpBrowser = makeMockBrowser({ source: 'agent' });
  const cdpTab = makeMockTab(lane, cdpBrowser);
  const extBrowser = makeMockBrowser({ key: 'ext', source: 'extension', extCaps: { pageOpsLevel: 3, diagnosticsSummary: 1 } });
  const extTab = makeMockTab(lane, extBrowser);

  lane.resolveElement = async () => 'obj-el-1';
  lane.call = async () => ({ tag: 'button', text: 'Save', domId: 'save-btn' });
  lane.describeNode = async () => 'button "Save"';

  const cdpInfo = await lane.elementInfo(cdpTab, 42);
  assert.equal(cdpInfo.meta.ok, true);
  assert.equal(cdpInfo.meta.backend, 'cdp');

  const extInfo = await lane.elementInfo(extTab, 42);
  assert.equal(extInfo.meta.ok, true);
  assert.equal(extInfo.meta.backend, 'extension_020');
});

test('G4.4: webMcpCacheKey ignores #hash fragment changes while invalidating on pathname or search changes', async () => {
  let evalCalls = 0;
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const browser = makeMockBrowser({
    cdp: {
      closed: false,
      send: async method => {
        if (method === 'Runtime.evaluate') {
          evalCalls++;
          return { result: { value: { detected: true, toolCount: 1, toolNames: ['lookup_doc'] } } };
        }
        return {};
      },
    },
  });
  const tab = makeMockTab(lane, browser, { url: 'https://spa.example.test/docs?v=1#section-a', document: 'doc-1' });

  // 1. Cache key strips #hash, preserves origin + pathname + search.
  const k1 = lane.webMcpCacheKey({ url: 'https://spa.example.test/docs?v=1#section-a', documentVersion: 1, document: 'doc-1' });
  const k2 = lane.webMcpCacheKey({ url: 'https://spa.example.test/docs?v=1#section-b', documentVersion: 1, document: 'doc-1' });
  const kSearch = lane.webMcpCacheKey({ url: 'https://spa.example.test/docs?v=2#section-b', documentVersion: 1, document: 'doc-1' });
  const kPath = lane.webMcpCacheKey({ url: 'https://spa.example.test/other?v=1#section-b', documentVersion: 1, document: 'doc-1' });
  assert.equal(k1, k2, 'hash-only change must produce identical webMcpCacheKey');
  assert.notEqual(k1, kSearch, 'query search change must invalidate webMcpCacheKey');
  assert.notEqual(k1, kPath, 'pathname change must invalidate webMcpCacheKey');

  // 2. Initial probe populates cache; SPA hash jump via Target.targetInfoChanged MUST NOT flush cache or re-probe!
  const p1 = await lane.probeTabWebMcp(tab);
  assert.equal(p1.detected, true);
  assert.equal(evalCalls, 1);

  lane.onEvent(browser, {
    method: 'Target.targetInfoChanged',
    params: { targetInfo: { targetId: tab.targetId, title: tab.title, url: 'https://spa.example.test/docs?v=1#section-b' } },
  });
  assert.equal(tab.url, 'https://spa.example.test/docs?v=1#section-b');
  assert.ok(tab._webMcpCacheKey, 'hash-only Target.targetInfoChanged must keep _webMcpCacheKey');

  const p2 = await lane.probeTabWebMcp(tab);
  assert.equal(p2.detected, true);
  assert.equal(evalCalls, 1, 'hash jump must hit WebMCP cache with 0 extra RPCs');

  const pCacheOnly = await lane.probeTabWebMcp(tab, { cacheOnly: true });
  assert.equal(pCacheOnly.detected, true, 'cacheOnly must recognize cached metadata across #hash jump');

  // 3. Query search change DOES flush cache and re-probe!
  lane.onEvent(browser, {
    method: 'Target.targetInfoChanged',
    params: { targetInfo: { targetId: tab.targetId, title: tab.title, url: 'https://spa.example.test/docs?v=2#section-b' } },
  });
  assert.equal(tab._webMcpCacheKey, null, 'search query change must flush _webMcpCacheKey');
  await lane.probeTabWebMcp(tab);
  assert.equal(evalCalls, 2);
});

test('G4.5: fetchDiagnostics() RPC is skipped on benign no_business_confirmation (!hadActionDiagError) but called when error occurred or no_observed_effect', async () => {
  let diagSummaryRpcCalls = 0;
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const browser = makeMockBrowser({
    key: 'ext',
    source: 'extension',
    extCaps: { pageOpsLevel: 3, diagnosticsSummary: 1 },
    cdp: {
      closed: false,
      send: async method => {
        if (method === 'DSH.diagnosticsSummary') {
          diagSummaryRpcCalls++;
          return { summary: { windowMs: 1000, truncated: false, droppedCount: 0, network: [{ resourceType: 'Fetch', status: 500, count: 1 }], console: [] } };
        }
        return {};
      },
    },
  });
  const tab = makeMockTab(lane, browser, { url: 'https://app.example.test/diag' });
  tab.ids.set(1, 7001);
  tab.byNode.set(7001, 1);

  let outlineVersion = 0;
  let bumpDiagError = false;
  let keepOutlineUnchanged = false;

  lane.findTab = async () => tab;
  lane.nodeFor = (_t, idx) => (idx === 1 ? 7001 : undefined);
  lane.idFor = (_t, bnode) => (bnode === 7001 ? `${tab.key}:1` : `${tab.key}:0`);
  lane.guardPage = () => {};
  lane.reveal = async () => {};
  lane.frames = {
    validate: async () => {},
    intercept: async () => {},
    setNetworkEnabled: async () => {},
    markDirty: () => {},
    focusedValue: async () => ({ result: { value: { connected: true, sensitive: false } } }),
  };
  lane.resolveElement = async () => 'obj-ext-1';
  lane.resolveAndProbeElement = async () => ({
    objectId: 'obj-ext-1',
    probe: {
      ok: true,
      connected: true,
      disabled: false,
      isOption: false,
      sensitive: false,
      meta: { tag: 'button', tagName: 'BUTTON', role: 'button', accessibleName: 'Refresh' },
    },
  });
  lane.pointFor = async () => ({ x: 40, y: 40 });
  lane.pointAt = async () => {};
  lane.mouse = async () => {
    if (bumpDiagError) tab._diagErrSeq = (tab._diagErrSeq ?? 0) + 1;
  };
  lane.settle = async () => ({ pendingMutation: false });
  lane.outline = async () => {
    if (!keepOutlineUnchanged) outlineVersion++;
    const lines = [
      { key: `${tab.key}:1`, id: `${tab.key}:1`, depth: 0, text: `button "Refresh ${outlineVersion}"` },
      { key: `${tab.key}:2`, id: `${tab.key}:2`, depth: 0, text: 'text "Stable row 1"' },
      { key: `${tab.key}:3`, id: `${tab.key}:3`, depth: 0, text: 'text "Stable row 2"' },
    ];
    return { title: 'Diag Test', url: tab.url, lines, allLines: lines };
  };
  lane.remember(tab, await lane.outline());

  // 1. Benign click with page diff and NO diagnostic errors -> reason='no_business_confirmation', 0 DSH.diagnosticsSummary RPCs!
  bumpDiagError = false;
  keepOutlineUnchanged = false;
  const benignRes = await lane.runPage('click', { browserTab: tab.key, elementId: `${tab.key}:1` }, {});
  assert.equal(benignRes.meta.v7.reason, 'no_business_confirmation');
  assert.equal(diagSummaryRpcCalls, 0, 'benign no_business_confirmation with !hadActionDiagError must skip fetchDiagnostics RPC');

  // 2. Click WITH hadActionDiagError=true -> MUST call fetchDiagnostics RPC!
  bumpDiagError = true;
  keepOutlineUnchanged = false;
  const errRes = await lane.runPage('click', { browserTab: tab.key, elementId: `${tab.key}:1` }, {});
  assert.equal(errRes.meta.v7.reason, 'no_business_confirmation');
  assert.equal(diagSummaryRpcCalls, 1, 'hadActionDiagError=true must still fetch diagnostics');
  assert.ok(errRes.meta.v7.diagnostics, 'diagnostics should be attached when error occurred');

  // 3. Click with no_observed_effect (page unchanged) -> MUST still call fetchDiagnostics RPC!
  bumpDiagError = false;
  keepOutlineUnchanged = true;
  const noopRes = await lane.runPage('click', { browserTab: tab.key, elementId: `${tab.key}:1` }, {});
  assert.equal(noopRes.meta.v7.reason, 'no_observed_effect');
  assert.equal(diagSummaryRpcCalls, 2, 'no_observed_effect must still fetch diagnostics');
});

// ============================================================================
// Group 5: keypress.thenKeys hardening (browser.mjs + browser-bidi.mjs)
// ============================================================================

test('G5.1: keypress.thenKeys pre-validates ALL chords before dispatching chord 0 (zero partial dispatch)', async () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const browser = makeMockBrowser();
  const tab = makeMockTab(lane, browser, { url: 'https://app.example.test/keys' });

  const dispatched = [];
  lane.findTab = async () => tab;
  lane.guardPage = () => {};
  lane.reveal = async () => {};
  lane.frames = {
    validate: async () => {},
    intercept: async () => {},
    setNetworkEnabled: async () => {},
    focusedValue: async () => ({ result: { value: { connected: true, sensitive: false } } }),
  };
  lane.key = async (_t, keys) => {
    dispatched.push(keys);
    return {};
  };

  // Invalid unknown key in chord 2 -> throws INVALID_ARGUMENTS before chord 0 is dispatched!
  await assert.rejects(
    () => lane.runPage('keypress', { browserTab: tab.key, keys: ['a'], thenKeys: [['b'], ['BogusKey99']] }, {}),
    /INVALID_ARGUMENTS.*unknown key/i,
  );
  assert.equal(dispatched.length, 0, 'invalid chord N must NOT partially dispatch chord 0');

  // Clipboard shortcut smuggled in chord 1 -> throws BROWSER_CLIPBOARD_SHORTCUT before chord 0 is dispatched!
  await assert.rejects(
    () => lane.runPage('keypress', { browserTab: tab.key, keys: ['a'], thenKeys: [['Control', 'c']] }, {}),
    /BROWSER_CLIPBOARD_SHORTCUT/,
  );
  assert.equal(dispatched.length, 0, 'clipboard shortcut in chord N must NOT partially dispatch chord 0');

  // Browser UI shortcut smuggled in chord 1 -> throws BROWSER_UI_SHORTCUT before chord 0 is dispatched!
  await assert.rejects(
    () => lane.runPage('keypress', { browserTab: tab.key, keys: ['a'], thenKeys: [['Control', 'w']] }, {}),
    /BROWSER_UI_SHORTCUT/,
  );
  assert.equal(dispatched.length, 0, 'browser UI shortcut in chord N must NOT partially dispatch chord 0');
});

test('G5.2: keypress.thenKeys enforces request.deadlineMs cleanly and caps inter-key sleep', async () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const browser = makeMockBrowser();
  const tab = makeMockTab(lane, browser, { url: 'https://app.example.test/keys-deadline' });

  const dispatched = [];
  lane.findTab = async () => tab;
  lane.guardPage = () => {};
  lane.reveal = async () => {};
  lane.frames = {
    validate: async () => {},
    intercept: async () => {},
    setNetworkEnabled: async () => {},
    focusedValue: async () => ({ result: { value: { connected: true, sensitive: false } } }),
  };
  lane.key = async (_t, keys) => {
    dispatched.push(keys);
    return {};
  };
  lane.settle = async () => ({ pendingMutation: false });
  lane.outline = async () => ({
    title: 'Keys',
    url: tab.url,
    outlineHash: 'h-keys',
    lines: [{ key: `${tab.key}:1`, id: `${tab.key}:1`, depth: 0, text: 'textbox "Input"' }],
    allLines: [{ key: `${tab.key}:1`, id: `${tab.key}:1`, depth: 0, text: 'textbox "Input"' }],
  });
  lane.fetchDiagnostics = async () => null;

  // 1. Short deadline (80ms) with long intervalMs (800ms) -> sends chord 0, caps sleep to deadline, stops with deadline_exceeded!
  const t0 = Date.now();
  const res = await lane.runPage(
    'keypress',
    { browserTab: tab.key, keys: ['a'], thenKeys: [['b'], ['c'], ['d']], intervalMs: 800 },
    { deadlineMs: Date.now() + 80 },
  );
  const elapsed = Date.now() - t0;

  assert.equal(res.meta.keysSent, 1, 'should send chord 0 before hitting deadline');
  assert.equal(res.meta.stoppedReason, 'deadline_exceeded');
  assert.equal(dispatched.length, 1);
  assert.ok(elapsed < 400, `inter-key sleep must be capped to deadlineMs, took ${elapsed}ms`);

  // 2. Already-expired deadline -> sends 0 keys and reports deadline_exceeded!
  dispatched.length = 0;
  const expiredRes = await lane.runPage(
    'keypress',
    { browserTab: tab.key, keys: ['a'], thenKeys: [['b']] },
    { deadlineMs: Date.now() - 10 },
  );
  assert.equal(expiredRes.meta.keysSent, 0);
  assert.equal(expiredRes.meta.stoppedReason, 'deadline_exceeded');
  assert.equal(dispatched.length, 0);
});

test('G5.3: BidiBrowserLane rejects keypress.thenKeys with structured BROWSER_BIDI_UNSUPPORTED (0 dispatches)', async () => {
  const bidi = new BidiBrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  let performCalls = 0;
  bidi.connection = {
    closed: false,
    send: async method => {
      if (method === 'input.performActions' || method === 'browsingContext.handleUserPrompt') performCalls++;
      return {};
    },
  };
  const tab = bidi.tabFor({ context: 'ctx-bidi-1' });
  tab.url = 'https://app.example.test/bidi';
  tab.title = 'BiDi Test';

  // 1. Direct assertBatchActionSupported check.
  assert.throws(
    () => bidi.assertBatchActionSupported('keypress', { keys: ['a'], thenKeys: [['b']] }),
    err => {
      assert.equal(err.code, 'BROWSER_BIDI_UNSUPPORTED');
      assert.equal(err.v7?.dispatch, 'not_sent');
      assert.equal(err.v7?.outcome, 'rejected');
      assert.equal(err.v7?.reason, 'keypress_then_keys_unsupported');
      return true;
    },
  );

  // 2. Full run('keypress', { browserTab, keys, thenKeys }) rejects pre-dispatch with 0 BiDi commands sent.
  await assert.rejects(
    () => bidi.run('keypress', { browserTab: tab.key, keys: ['a'], thenKeys: [['b']] }, {}),
    err => {
      assert.equal(err.code, 'BROWSER_BIDI_UNSUPPORTED');
      assert.equal(err.v7?.dispatch, 'not_sent');
      assert.equal(err.v7?.outcome, 'rejected');
      assert.equal(err.v7?.reason, 'keypress_then_keys_unsupported');
      return true;
    },
  );
  assert.equal(performCalls, 0, 'BiDi must NOT dispatch chord 0 or silently drop thenKeys');

  // 3. Open JS dialog + thenKeys also rejects with BROWSER_BIDI_UNSUPPORTED without accepting the dialog.
  tab.dialog = { type: 'alert', message: 'Wait' };
  await assert.rejects(
    () => bidi.run('keypress', { browserTab: tab.key, keys: ['Enter'], thenKeys: [['a']] }, {}),
    err => err.code === 'BROWSER_BIDI_UNSUPPORTED' && err.v7?.reason === 'keypress_then_keys_unsupported',
  );
  assert.equal(performCalls, 0, 'BiDi dialog path must NOT silently drop thenKeys');
});

// ============================================================================
// Group 6: Iter2 Fix 2A (slow-network still_navigating timeout resilience) &
//          Fix 2B (scroll_until near-boundary overscan auto-scrollIntoView)
// ============================================================================

test('G6.1: tree/snapshot returns graceful stillLoading:true on Page.getFrameTree BROWSER_TIMEOUT while navigating, but still throws when idle', async () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const browser = makeMockBrowser();
  const tab = makeMockTab(lane, browser, {
    url: 'https://slow.example.test/prev',
    navigatingTo: 'https://slow.example.test/report?token=SECRET123',
    loading: true,
  });

  lane.findTab = async () => tab;
  lane.guardPage = () => {};
  lane.working = async () => {};
  lane.outline = async () => {
    throw new Error('BROWSER_TIMEOUT: Page.getFrameTree did not answer within 5000 ms');
  };

  // 1. tree during active slow navigation (tab.navigatingTo set) -> graceful non-throwing observation
  const treeRes = await lane.runPage('tree', { browserTab: tab.key }, {});
  assert.equal(treeRes.meta.ok, true);
  assert.equal(treeRes.meta.action, 'tree');
  assert.equal(treeRes.meta.channel, 'browser');
  assert.equal(treeRes.meta.stillLoading, true);
  assert.equal(treeRes.meta.lines, 0);
  assert.equal(treeRes.text, '');
  assert.ok(treeRes.meta.navigatingTo.startsWith('https://slow.example.test/report'));
  assert.ok(!treeRes.meta.navigatingTo.includes('SECRET123'), 'navigatingTo must redact sensitive URL tokens');
  assert.match(treeRes.meta.note, /still navigating/i);
  assert.equal(treeRes.meta.v7.outcome, 'pending');
  assert.equal(treeRes.meta.v7.reason, 'still_navigating');

  // 2. snapshot with tab.loading=true (even when tab.navigatingTo cleared) -> graceful non-throwing observation
  tab.navigatingTo = null;
  tab.loading = true;
  const snapRes = await lane.runPage('snapshot', { browserTab: tab.key, includeScreenshot: true }, {});
  assert.equal(snapRes.meta.ok, true);
  assert.equal(snapRes.meta.action, 'snapshot');
  assert.equal(snapRes.meta.stillLoading, true);
  assert.equal(snapRes.meta.navigatingTo, 'https://slow.example.test/prev');
  assert.equal(snapRes.meta.lines, 0);
  assert.equal(snapRes.screenshot, undefined, 'must not capture screenshot when outline timed out mid-navigation');

  // 3. Tab NOT mid-navigation (navigatingTo=null, loading=false) -> MUST still throw BROWSER_TIMEOUT!
  tab.navigatingTo = null;
  tab.loading = false;
  await assert.rejects(
    () => lane.runPage('tree', { browserTab: tab.key }, {}),
    /BROWSER_TIMEOUT: Page\.getFrameTree/,
  );

  // 4. Disconnected browser while navigating -> MUST reclassify as BROWSER_DISCONNECTED, not mask as stillLoading!
  tab.navigatingTo = 'https://slow.example.test/report';
  tab.loading = true;
  browser.cdp.closed = true;
  await assert.rejects(
    () => lane.runPage('tree', { browserTab: tab.key }, {}),
    /BROWSER_DISCONNECTED/,
  );
});

test('G6.2: waitFor() survives transient BROWSER_TIMEOUT during slow navigation until deadline and succeeds on commit', async () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const browser = makeMockBrowser();
  const tab = makeMockTab(lane, browser, {
    url: 'https://slow.example.test/old',
    navigatingTo: 'https://slow.example.test/dashboard',
    loading: true,
  });

  // 1. condition='text': 2 transient BROWSER_TIMEOUTs while navigating, then nav commits on attempt 3 -> observed!
  let textCalls = 0;
  lane.frames = {
    textContains: async () => {
      textCalls++;
      if (textCalls <= 2) {
        throw new Error('BROWSER_TIMEOUT: Page.getFrameTree did not answer within 5000 ms');
      }
      tab.navigatingTo = null;
      tab.loading = false;
      tab.url = 'https://slow.example.test/dashboard';
      return { result: { value: true } };
    },
  };

  const textRes = await lane.waitFor(
    tab,
    { condition: 'text', query: 'Dashboard Ready', appear: true, timeoutMs: 2000, intervalMs: 20 },
    {},
  );
  assert.equal(textRes.meta.ok, true);
  assert.equal(textRes.meta.verification, 'observed');
  assert.equal(textCalls, 3, 'waitFor(text) must retry past transient BROWSER_TIMEOUT errors');

  // 2. condition='element': transient BROWSER_TIMEOUT in find(), then nav commits on attempt 2 -> observed!
  tab.navigatingTo = 'https://slow.example.test/details';
  tab.loading = true;
  let findCalls = 0;
  lane.find = async () => {
    findCalls++;
    if (findCalls === 1) {
      throw new Error('BROWSER_TIMEOUT: AX read exceeded 5000 ms');
    }
    tab.navigatingTo = null;
    tab.loading = false;
    return { meta: { ok: true, count: 1, results: [{ id: `${tab.key}:9`, role: 'button', name: 'Continue' }] } };
  };

  const elemRes = await lane.waitFor(
    tab,
    { condition: 'element', query: 'Continue', appear: true, timeoutMs: 2000, intervalMs: 20 },
    {},
  );
  assert.equal(elemRes.meta.ok, true);
  assert.equal(elemRes.meta.verification, 'observed');
  assert.equal(findCalls, 2, 'waitFor(element) must retry past transient BROWSER_TIMEOUT errors');

  // 3. Full deadline expires while STILL navigating -> returns structured timeout with stillLoading & navigatingTo!
  tab.navigatingTo = 'https://slow.example.test/still-hung?api_key=TOPSECRET';
  tab.loading = true;
  let hungCalls = 0;
  lane.frames.textContains = async () => {
    hungCalls++;
    throw new Error('BROWSER_TIMEOUT: Page.getFrameTree did not answer within 5000 ms');
  };

  const timedOutNav = await lane.waitFor(
    tab,
    { condition: 'text', query: 'Never Arrives', appear: true, timeoutMs: 80, intervalMs: 20 },
    {},
  );
  assert.equal(timedOutNav.meta.ok, false);
  assert.equal(timedOutNav.meta.verification, 'timeout');
  assert.equal(timedOutNav.meta.stillLoading, true);
  assert.ok(timedOutNav.meta.navigatingTo.startsWith('https://slow.example.test/still-hung'));
  assert.ok(!timedOutNav.meta.navigatingTo.includes('TOPSECRET'), 'waitFor timeout must redact URL secrets');
  assert.match(timedOutNav.meta.note, /still navigating/i);
  assert.ok(hungCalls >= 2, `expected multiple retries before deadline, got ${hungCalls}`);

  // 4. Tab NOT navigating + persistent BROWSER_TIMEOUT past deadline -> MUST still throw BROWSER_TIMEOUT!
  tab.navigatingTo = null;
  tab.loading = false;
  await assert.rejects(
    () => lane.waitFor(
      tab,
      { condition: 'text', query: 'Hung Tab', appear: true, timeoutMs: 60, intervalMs: 20 },
      {},
    ),
    /BROWSER_TIMEOUT: Page\.getFrameTree/,
  );
});

test('G6.3: scrollUntil brings mounted 16px-overscan target into view via scrollIntoView while strictly rejecting hidden & outside-container elements', async () => {
  const makeScrollHarness = ({ items, initialScrollTop = 12000, maxScrolls = 2, deltaY = 800, scrollHeight = 20000 }) => {
    const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
    const browser = makeMockBrowser();
    const tab = makeMockTab(lane, browser, { url: 'https://vlist.example.test/t05' });
    tab.ids.set(1, 9000);
    tab.byNode.set(9000, 1);

    const containerRect = { left: 20, top: 100, right: 420, bottom: 360, width: 400, height: 260 };
    const scrollIntoViewCalls = [];

    // Mock DOM container (T05: 260px height virtual list container).
    const containerEl = {
      nodeType: 1,
      isConnected: true,
      scrollTop: initialScrollTop,
      scrollLeft: 0,
      scrollHeight,
      clientHeight: 260,
      scrollWidth: 400,
      clientWidth: 400,
      _style: { overflowY: 'auto', overflowX: 'hidden', overflow: 'auto', display: 'block', visibility: 'visible' },
      getBoundingClientRect: () => ({ ...containerRect }),
      contains: target => Boolean(target && target._inContainer === true),
    };

    const objRegistry = new Map([['obj-container', containerEl]]);
    const domByBackendId = new Map();

    for (const spec of items) {
      const el = {
        nodeType: 1,
        isConnected: spec.isConnected !== false,
        _inContainer: spec.inContainer !== false,
        _absTop: spec.absTop,
        _height: spec.height ?? 36,
        _style: {
          display: spec.display ?? 'block',
          visibility: spec.visibility ?? 'visible',
          position: 'static',
        },
        innerText: spec.text,
        textContent: spec.text,
        getAttribute: attr => (attr === 'data-row-key' ? (spec.rowKey ?? null) : null),
        closest: () => el,
        contains: other => other === el,
        getRootNode: () => mockDoc,
        getBoundingClientRect() {
          if (this._style.display === 'none') {
            return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
          }
          const top = this._inContainer
            ? containerRect.top + (this._absTop - containerEl.scrollTop)
            : this._absTop;
          return {
            left: containerRect.left,
            top,
            right: containerRect.right,
            bottom: top + this._height,
            width: containerRect.width,
            height: this._height,
          };
        },
        scrollIntoView(opts) {
          scrollIntoViewCalls.push({ backendNodeId: spec.backendNodeId, opts });
          if (this._inContainer) {
            const rect = this.getBoundingClientRect();
            if (rect.bottom > containerRect.bottom) {
              containerEl.scrollTop += (rect.bottom - containerRect.bottom);
            } else if (rect.top < containerRect.top) {
              containerEl.scrollTop = Math.max(0, containerEl.scrollTop - (containerRect.top - rect.top));
            }
          }
        },
      };
      const objId = `obj-item-${spec.backendNodeId}`;
      objRegistry.set(objId, el);
      domByBackendId.set(spec.backendNodeId, { objId, el, spec });
    }

    const mockDoc = {
      elementFromPoint: (x, y) => {
        for (const { el } of domByBackendId.values()) {
          if (el._style.display === 'none' || el._style.visibility === 'hidden') continue;
          const r = el.getBoundingClientRect();
          if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return el;
        }
        return containerEl;
      },
    };
    const mockGetComputedStyle = node => node?._style ?? { display: 'block', visibility: 'visible', position: 'static', overflowY: 'visible', overflowX: 'visible', overflow: 'visible' };

    const evalFn = (objId, fnDeclaration, rawArgs = []) => {
      const target = objRegistry.get(objId);
      assert.ok(target, `unknown mock objectId: ${objId}`);
      const resolvedArgs = rawArgs.map(arg => (arg && typeof arg === 'object' && 'objectId' in arg ? objRegistry.get(arg.objectId) : arg?.value));
      const fn = new Function('getComputedStyle', 'innerWidth', 'innerHeight', 'document', `return (${fnDeclaration});`)(
        mockGetComputedStyle,
        1280,
        720,
        mockDoc,
      );
      return fn.apply(target, resolvedArgs);
    };

    lane.guardPage = () => {};
    lane.nodeFor = (_t, idx) => (idx === 1 ? 9000 : undefined);
    lane.resolveElement = async (_t, bNode) => (bNode === 9000 ? 'obj-container' : domByBackendId.get(bNode)?.objId ?? null);
    lane.pointFor = async () => ({ x: 220, y: 230 });
    lane.redactNodes = async () => {};
    lane.checkLocation = async () => {};
    lane.frames = {
      key: n => n,
      validate: async () => {},
      setNetworkEnabled: async () => {},
      readAX: async () => ({
        nodes: [
          { nodeId: 'root', role: { value: 'RootWebArea' }, childIds: items.map(it => `n-${it.backendNodeId}`) },
          ...items.map(it => ({
            nodeId: `n-${it.backendNodeId}`,
            backendDOMNodeId: it.backendNodeId,
            role: { value: 'listitem' },
            name: { value: it.text },
          })),
        ],
      }),
    };
    lane.call = async (_t, objId, fnSrc, fnArgs = []) => evalFn(objId, fnSrc, fnArgs.map(value => ({ value })));
    lane.send = async (_t, method, params = {}) => {
      if (method === 'Runtime.evaluate') {
        if (params.expression === 'location.href') return { result: { value: tab.url } };
        return { result: { value: { reason: 'quiet' } } };
      }
      if (method === 'DOM.resolveNode') {
        const rec = domByBackendId.get(params.backendNodeId);
        return rec ? { object: { objectId: rec.objId } } : {};
      }
      if (method === 'Runtime.callFunctionOn') {
        const value = evalFn(params.objectId, params.functionDeclaration, params.arguments ?? []);
        return { result: { value } };
      }
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseWheel') {
        const maxTop = Math.max(0, containerEl.scrollHeight - containerEl.clientHeight);
        containerEl.scrollTop = Math.max(0, Math.min(maxTop, containerEl.scrollTop + Number(params.deltaY || 0)));
        return {};
      }
      return {};
    };

    return { lane, tab, containerEl, scrollIntoViewCalls, maxScrolls, deltaY };
  };

  // Case 1 (exact T05 scenario): after scrolls reach scrollTop=12000 (viewport [12000,12260]),
  // Item #342 sits at absTop=12276 (just 16px below clip bottom!) -> auto-scrollIntoView brings it into view & matches!
  {
    const h = makeScrollHarness({
      initialScrollTop: 10400, // 2 scrolls of 800px -> scrollTop = 12000
      maxScrolls: 2,
      deltaY: 800,
      items: [
        { backendNodeId: 342, absTop: 12276, height: 36, rowKey: 'row-342', text: 'Item #342' },
      ],
    });
    const res = await h.lane.scrollUntil(h.tab, {
      containerElementId: `${h.tab.key}:1`,
      deltaY: 800,
      maxScrolls: 2,
      find: { text: 'Item #342' },
      stopAtBottom: true,
    }, {});
    assert.equal(res.meta.ok, true);
    assert.equal(res.meta.matched, true, 'mounted 16px-overscan Item #342 must be auto-scrolled into view and matched');
    assert.equal(res.meta.rowId, 'row-342');
    assert.equal(res.meta.scrollsPerformed, 2);
    assert.equal(h.scrollIntoViewCalls.length, 1);
    assert.deepEqual(h.scrollIntoViewCalls[0], {
      backendNodeId: 342,
      opts: { block: 'nearest', inline: 'nearest' },
    });
    assert.equal(h.containerEl.scrollTop, 12052, 'container scrollTop should advance by exact 52px (16px gap + 36px row)');
  }

  // Case 2: display:none hidden target inside container MUST be strictly rejected (0 scrollIntoView calls)!
  {
    const h = makeScrollHarness({
      initialScrollTop: 12000,
      maxScrolls: 2,
      deltaY: 800,
      items: [
        { backendNodeId: 501, absTop: 12276, height: 36, display: 'none', rowKey: 'row-hidden-display', text: 'Item #342' },
      ],
    });
    const res = await h.lane.scrollUntil(h.tab, {
      containerElementId: `${h.tab.key}:1`,
      deltaY: 800,
      maxScrolls: 2,
      find: { text: 'Item #342' },
      stopAtBottom: true,
    }, {});
    assert.equal(res.meta.matched, false, 'display:none element must NEVER false-match via overscan scrollIntoView');
    assert.equal(h.scrollIntoViewCalls.length, 0, 'scrollIntoView must NOT be called on display:none element');
  }

  // Case 3: visibility:hidden target inside container MUST be strictly rejected (0 scrollIntoView calls)!
  {
    const h = makeScrollHarness({
      initialScrollTop: 12000,
      maxScrolls: 2,
      deltaY: 800,
      items: [
        { backendNodeId: 502, absTop: 12276, height: 36, visibility: 'hidden', rowKey: 'row-hidden-vis', text: 'Item #342' },
      ],
    });
    const res = await h.lane.scrollUntil(h.tab, {
      containerElementId: `${h.tab.key}:1`,
      deltaY: 800,
      maxScrolls: 2,
      find: { text: 'Item #342' },
      stopAtBottom: true,
    }, {});
    assert.equal(res.meta.matched, false, 'visibility:hidden element must NEVER false-match');
    assert.equal(h.scrollIntoViewCalls.length, 0);
  }

  // Case 4: matching element OUTSIDE containerElementId MUST be strictly rejected (container membership check)!
  {
    const h = makeScrollHarness({
      initialScrollTop: 12000,
      maxScrolls: 2,
      deltaY: 800,
      items: [
        { backendNodeId: 503, absTop: 376, height: 36, inContainer: false, rowKey: 'outside-342', text: 'Item #342' },
      ],
    });
    const res = await h.lane.scrollUntil(h.tab, {
      containerElementId: `${h.tab.key}:1`,
      deltaY: 800,
      maxScrolls: 2,
      find: { text: 'Item #342' },
      stopAtBottom: true,
    }, {});
    assert.equal(res.meta.matched, false, 'element outside containerElementId must NEVER false-match');
    assert.equal(h.scrollIntoViewCalls.length, 0);
  }

  // Case 5: mounted element >1 viewport height below clipBox inside container IS brought into view on last scroll iteration!
  {
    const h = makeScrollHarness({
      initialScrollTop: 11200, // 1 scroll of 800 -> scrollTop=12000 (viewport [12000,12260]); item at 12700 is 440px (>260px) below!
      maxScrolls: 1,
      deltaY: 800,
      items: [
        { backendNodeId: 504, absTop: 12700, height: 36, rowKey: 'row-far-mounted', text: 'Item #399' },
      ],
    });
    const res = await h.lane.scrollUntil(h.tab, {
      containerElementId: `${h.tab.key}:1`,
      deltaY: 800,
      maxScrolls: 1,
      find: { text: 'Item #399' },
      stopAtBottom: true,
    }, {});
    assert.equal(res.meta.matched, true, 'mounted in-container target should be brought into view on last scroll iteration');
    assert.equal(res.meta.rowId, 'row-far-mounted');
    assert.equal(h.scrollIntoViewCalls.length, 1);
  }
});

// ============================================================================
// Runner
// ============================================================================
let passed = 0;
let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    passed++;
    console.log(`PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL: ${name}`);
    console.error(err?.stack || err);
  }
}
console.log(`\nSummary: ${passed} passed, ${failed} failed (total ${tests.length})`);
if (failed > 0) process.exit(1);
