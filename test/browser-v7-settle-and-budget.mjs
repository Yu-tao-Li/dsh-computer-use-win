// Unit tests for v0.7.0 Browser Settle & Outline Budget pure modules:
// browser-settle.mjs, browser-outline.mjs
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import {
  QUIET_SCRIPT_V2,
  RequestTracker,
  SETTLE_CONSTANTS,
  buildQuietScript,
  shouldWaitForRequest,
} from '../mcp/browser-settle.mjs';

import {
  BROWSER_ACTIONABLE_ROLES,
  BROWSER_ANCHOR_ROLES,
  budgetBrowserOutline,
  buildCoverageMeta,
  buildOutline,
  computeScrollMetrics,
  diffOutlineLines,
  formatLegacyRedactedPlaceholder,
  shouldSkipSecondRedaction,
  stableSyntheticKey,
} from '../mcp/browser-outline.mjs';

import { bytesOf, spill } from '../mcp/observation-budget.mjs';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// ============================================================================
// 1. browser-settle.mjs
// ============================================================================

test('SETTLE_CONSTANTS exposes expected frozen budgets and thresholds', () => {
  assert.equal(Object.isFrozen(SETTLE_CONSTANTS), true);
  assert.equal(SETTLE_CONSTANTS.NET_READ_XHR_BUDGET_MS, 2000);
  assert.equal(SETTLE_CONSTANTS.NET_MUTATION_XHR_BUDGET_MS, 2500);
  assert.equal(SETTLE_CONSTANTS.STREAM_BODY_GRACE_MS, 350);
  assert.equal(SETTLE_CONSTANTS.ERROR_BODY_GRACE_MS, 150);
  assert.equal(SETTLE_CONSTANTS.HEARTBEAT_WINDOW_MS, 15000);
  assert.equal(SETTLE_CONSTANTS.HEARTBEAT_MIN_COUNT, 3);
  assert.equal(SETTLE_CONSTANTS.LONG_POLL_TTL_MS, 300000);
  assert.equal(SETTLE_CONSTANTS.NOISE_BURST_WINDOW_MS, 150);
  assert.equal(SETTLE_CONSTANTS.NOISE_BURST_THRESHOLD, 6);
});

test('RequestTracker isolates preexisting connections by actionEpoch and filters resource types', () => {
  const tracker = new RequestTracker();
  const t0 = 1000;

  // Long-lived request opened BEFORE action
  tracker.onRequestWillBeSent({
    requestId: 'pre-1',
    type: 'Fetch',
    request: { method: 'GET', url: 'https://app.example/api/wait' },
  }, t0);
  assert.equal(tracker.hasBlockingRequests(t0 + 100), true);

  // Action begins -> epoch increments, preexisting connection is isolated
  tracker.beginAction();
  assert.equal(tracker.hasBlockingRequests(t0 + 200), false);

  // Non-blocking types (EventSource, WebSocket, Image, Script, Ping) auto-exempt
  for (const [i, type] of ['EventSource', 'WebSocket', 'Image', 'Script', 'Ping', 'Media'].entries()) {
    tracker.onRequestWillBeSent({
      requestId: `nb-${i}`,
      type,
      request: { method: 'GET', url: `https://app.example/r/${i}` },
    }, t0 + 250);
  }
  assert.equal(tracker.hasBlockingRequests(t0 + 260), false);

  // Only Document / XHR / Fetch enter blocking candidates
  tracker.onRequestWillBeSent({
    requestId: 'doc-1',
    type: 'Document',
    request: { method: 'GET', url: 'https://app.example/dashboard' },
  }, t0 + 300);
  assert.equal(tracker.hasBlockingRequests(t0 + 350), true);
  tracker.onLoadingFinished('doc-1');
  assert.equal(tracker.hasBlockingRequests(t0 + 360), false);
});

test('RequestTracker exempts Accept SSE & GET/HEAD streaming/telemetry URLs, NEVER mutating HTTP verbs by URL regex', () => {
  const tracker = new RequestTracker();
  tracker.beginAction();
  const t0 = 5000;

  // Accept: text/event-stream exempts immediately
  const sseReq = tracker.onRequestWillBeSent({
    requestId: 'sse-accept',
    type: 'Fetch',
    request: { method: 'GET', url: 'https://app.example/api/chat', headers: { Accept: 'text/event-stream' } },
  }, t0);
  assert.equal(sseReq.streaming, true);
  assert.equal(sseReq.exemptReason, 'accept_sse');

  // GET /api/events and HEAD /telemetry are exempt
  const getStream = tracker.onRequestWillBeSent({
    requestId: 'get-stream',
    type: 'Fetch',
    request: { method: 'GET', url: 'https://app.example/api/events?channel=1' },
  }, t0);
  assert.equal(getStream.streaming, true);
  assert.equal(getStream.exemptReason, 'streaming_url');

  const headTelemetry = tracker.onRequestWillBeSent({
    requestId: 'head-tel',
    type: 'XHR',
    request: { method: 'HEAD', url: 'https://app.example/telemetry/ping' },
  }, t0);
  assert.equal(headTelemetry.streaming, true);
  assert.equal(headTelemetry.exemptReason, 'telemetry_url');

  assert.equal(tracker.hasBlockingRequests(t0 + 10), false);

  // CRITICAL SECURITY / RELIABILITY CONTRACT:
  // POST / PUT / PATCH / DELETE must NEVER be exempted by URL regex (streaming or telemetry)!
  for (const [idx, [method, url]] of [
    ['POST', 'https://app.example/api/events'],
    ['PUT', 'https://app.example/api/stream/123'],
    ['PATCH', 'https://app.example/api/metrics/config'],
    ['DELETE', 'https://app.example/api/telemetry/456'],
  ].entries()) {
    const entry = tracker.onRequestWillBeSent({
      requestId: `mut-${idx}`,
      type: 'Fetch',
      request: { method, url },
    }, t0 + 20);
    assert.equal(entry.streaming, false, `${method} ${url} must NOT be exempted by URL regex`);
    assert.equal(entry.exemptReason, null);
    assert.equal(shouldWaitForRequest(entry, t0 + 100), true);
  }
  assert.equal(tracker.hasBlockingRequests(t0 + 100), true);
  assert.equal(tracker.computeWaitBudgetMs(t0 + 100), SETTLE_CONSTANTS.NET_MUTATION_XHR_BUDGET_MS);
});

test('RequestTracker handles onResponseReceived SSE, 350ms chunked grace, and 150ms 4xx/5xx grace', () => {
  const tracker = new RequestTracker();
  tracker.beginAction();
  const t0 = 10000;

  // 1. MIME text/event-stream -> instant exempt
  tracker.onRequestWillBeSent({
    requestId: 'mime-sse',
    type: 'Fetch',
    request: { method: 'POST', url: 'https://app.example/api/generate' },
  }, t0);
  assert.equal(tracker.hasBlockingRequests(t0 + 10), true);
  tracker.onResponseReceived({
    requestId: 'mime-sse',
    response: { status: 200, mimeType: 'text/event-stream', headers: {} },
  }, t0 + 20);
  assert.equal(tracker.hasBlockingRequests(t0 + 25), false);

  // 2. Chunked 200 GET without Content-Length -> waits < 350ms, exempts >= 350ms
  tracker.onRequestWillBeSent({
    requestId: 'chunked-get-1',
    type: 'Fetch',
    request: { method: 'GET', url: 'https://app.example/api/tokens' },
  }, t0 + 100);
  tracker.onResponseReceived({
    requestId: 'chunked-get-1',
    response: { status: 200, mimeType: 'application/json', headers: { 'Transfer-Encoding': 'chunked' } },
  }, t0 + 150);
  assert.equal(tracker.hasBlockingRequests(t0 + 150 + 200), true, 'GET still within 350ms grace');
  assert.equal(tracker.hasBlockingRequests(t0 + 150 + 350), false, 'GET exempt after 350ms chunked grace');

  // 2b. P1-7 regression: slow mutating POST/PUT/PATCH/DELETE with 200 application/json & NO Content-Length
  // MUST NEVER take the 350ms streaming grace; MUST keep full 2500ms budget and mark pending on expiry!
  for (const [idx, method] of ['POST', 'PUT', 'PATCH', 'DELETE'].entries()) {
    const tStart = t0 + 300 + idx * 10;
    const reqId = `slow-mut-${method}`;
    const entry = tracker.onRequestWillBeSent({
      requestId: reqId,
      type: 'Fetch',
      request: { method, url: `https://app.example/api/commit-${idx}` },
    }, tStart);
    tracker.onResponseReceived({
      requestId: reqId,
      response: { status: 200, mimeType: 'application/json', headers: {} },
    }, tStart + 20);
    assert.equal(shouldWaitForRequest(entry, tStart + 20 + 349), true, `${method} must block at 349ms`);
    assert.equal(shouldWaitForRequest(entry, tStart + 20 + 350), true, `${method} must NOT exempt at 350ms without streaming MIME`);
    assert.equal(shouldWaitForRequest(entry, tStart + 20 + 1500), true, `${method} must still block at 1500ms`);
    assert.equal(tracker.computeWaitBudgetMs(tStart + 20 + 350), SETTLE_CONSTANTS.NET_MUTATION_XHR_BUDGET_MS);
    tracker.onWaitBudgetExpired(tStart + 2600);
    assert.equal(entry.pending, true, `${method} must be marked pending after wait budget expires`);
    assert.equal(tracker.hasPendingMutations(tStart + 2600), true);
    tracker.onLoadingFinished(reqId);
  }

  // 2c. POST with explicit streaming MIME (ndjson / stream+json) DOES exempt immediately
  for (const [idx, mimeType] of ['application/x-ndjson', 'application/stream+json'].entries()) {
    const reqId = `post-stream-${idx}`;
    tracker.onRequestWillBeSent({
      requestId: reqId,
      type: 'Fetch',
      request: { method: 'POST', url: `https://app.example/api/stream-${idx}` },
    }, t0 + 800);
    tracker.onResponseReceived({
      requestId: reqId,
      response: { status: 200, mimeType, headers: {} },
    }, t0 + 810);
    assert.equal(tracker.hasBlockingRequests(t0 + 815), false, `POST with explicit ${mimeType} must exempt immediately`);
    tracker.onLoadingFinished(reqId);
  }

  // 3. 500 error response -> waits < 150ms, exempts >= 150ms
  tracker.onRequestWillBeSent({
    requestId: 'err-500',
    type: 'XHR',
    request: { method: 'POST', url: 'https://app.example/api/save' },
  }, t0 + 1000);
  tracker.onResponseReceived({
    requestId: 'err-500',
    response: { status: 500, mimeType: 'application/json', headers: { 'Content-Length': '42' } },
  }, t0 + 1020);
  assert.equal(tracker.hasBlockingRequests(t0 + 1020 + 100), true, 'still within 150ms error grace');
  assert.equal(tracker.hasBlockingRequests(t0 + 1020 + 150), false, 'exempt after 150ms error grace');
});

test('RequestTracker detects >=3 heartbeats in 15s, remembers 5m long-polls, and preserves 2000ms GET / 2500ms POST budgets', () => {
  const tracker = new RequestTracker();
  const base = 20000;

  // Heartbeat cadence: 3 GETs to same endpoint within 15s -> 3rd is exempted
  tracker.beginAction();
  const h1 = tracker.onRequestWillBeSent({ requestId: 'h1', type: 'Fetch', request: { method: 'GET', url: 'https://app.example/api/status?t=1' } }, base);
  assert.equal(h1.streaming, false);
  tracker.onLoadingFinished('h1');

  tracker.beginAction();
  const h2 = tracker.onRequestWillBeSent({ requestId: 'h2', type: 'Fetch', request: { method: 'GET', url: 'https://app.example/api/status?t=2' } }, base + 2000);
  assert.equal(h2.streaming, false);
  tracker.onLoadingFinished('h2');

  tracker.beginAction();
  const h3 = tracker.onRequestWillBeSent({ requestId: 'h3', type: 'Fetch', request: { method: 'GET', url: 'https://app.example/api/status?t=3' } }, base + 4000);
  assert.equal(h3.streaming, true);
  assert.equal(h3.exemptReason, 'heartbeat_cadence');

  // Ordinary slow GET (1500ms) keeps 2000ms budget; ordinary slow POST (2200ms) keeps 2500ms budget
  tracker.beginAction();
  const slowGet = tracker.onRequestWillBeSent({ requestId: 'slow-get', type: 'Fetch', request: { method: 'GET', url: 'https://app.example/api/report' } }, base + 30000);
  assert.equal(shouldWaitForRequest(slowGet, base + 31500), true, 'slow GET must still be waited at 1500ms');
  assert.equal(tracker.computeWaitBudgetMs(base + 31500), 2000);
  // Wait budget expires after >= 1800ms without response -> learned as known long-poll for 5 min
  tracker.onWaitBudgetExpired(base + 32000);
  tracker.onLoadingFinished('slow-get');

  // Next GET within 5 minutes -> instant known_long_poll exemption
  tracker.beginAction();
  const lpHit = tracker.onRequestWillBeSent({ requestId: 'lp-2', type: 'Fetch', request: { method: 'GET', url: 'https://app.example/api/report' } }, base + 32000 + 60000);
  assert.equal(lpHit.streaming, true);
  assert.equal(lpHit.exemptReason, 'known_long_poll');
  tracker.onLoadingFinished('lp-2');

  // After 5 minute TTL expires -> no longer exempted as known_long_poll
  tracker.beginAction();
  const lpExpired = tracker.onRequestWillBeSent({ requestId: 'lp-3', type: 'Fetch', request: { method: 'GET', url: 'https://app.example/api/report' } }, base + 32000 + 300001);
  assert.equal(lpExpired.streaming, false);
  tracker.onLoadingFinished('lp-3');

  // Slow POST keeps 2500ms budget and is NOT learned as long-poll
  tracker.beginAction();
  const slowPost = tracker.onRequestWillBeSent({ requestId: 'slow-post', type: 'Fetch', request: { method: 'POST', url: 'https://app.example/api/submit' } }, base + 400000);
  assert.equal(shouldWaitForRequest(slowPost, base + 402200), true, 'slow POST must still be waited at 2200ms');
  assert.equal(tracker.computeWaitBudgetMs(base + 402200), 2500);
  tracker.onWaitBudgetExpired(base + 402600);
  tracker.onLoadingFinished('slow-post');

  tracker.beginAction();
  const nextPost = tracker.onRequestWillBeSent({ requestId: 'slow-post-2', type: 'Fetch', request: { method: 'POST', url: 'https://app.example/api/submit' } }, base + 403000);
  assert.equal(nextPost.streaming, false, 'POST endpoints must never be memoized as long-poll');
});

test('QUIET_SCRIPT_V2 filters semantic attributes (no style/class) and trips noise breaker on 150ms/6 bursts', async () => {
  assert.equal(typeof QUIET_SCRIPT_V2, 'string');
  assert.ok(QUIET_SCRIPT_V2.includes('attributeFilter'));

  let observerConfig = null;
  let observerCb = null;
  let disconnected = false;
  let fakeTime = 1000;

  class FakeMutationObserver {
    constructor(cb) { observerCb = cb; }
    observe(_target, cfg) { observerConfig = cfg; }
    disconnect() { disconnected = true; }
  }

  const script = buildQuietScript({ quietMs: 80, maxMs: 450, burstWindowMs: 150, burstThreshold: 6 });
  const ctx = {
    MutationObserver: FakeMutationObserver,
    document: {},
    requestAnimationFrame: fn => setTimeout(fn, 1),
    setTimeout,
    clearTimeout,
    Date: { now: () => fakeTime },
  };
  const promise = vm.runInNewContext(script, ctx);

  // Wait a tick for observe() to be called
  await new Promise(r => setTimeout(r, 10));
  assert.ok(observerConfig, 'MutationObserver.observe must be called');
  assert.ok(Array.isArray(observerConfig.attributeFilter), 'must use semantic attributeFilter');
  assert.ok(observerConfig.attributeFilter.includes('disabled'));
  assert.ok(observerConfig.attributeFilter.includes('aria-busy'));
  assert.ok(!observerConfig.attributeFilter.includes('style'), 'style must be excluded');
  assert.ok(!observerConfig.attributeFilter.includes('class'), 'class must be excluded');

  // Fire 6 pure text noise mutations inside 100ms (< 150ms) -> noise breaker trips immediately!
  const textNode = { nodeType: 3, parentElement: { closest: () => null } };
  for (let i = 0; i < 6; i++) {
    fakeTime += 15;
    observerCb([{ type: 'characterData', target: textNode, addedNodes: [], removedNodes: [] }]);
  }
  const outcome = await promise;
  assert.equal(outcome, 'noise_bypassed');
  assert.equal(disconnected, true);

  // Verify interactive node insertion does NOT trip noise breaker
  let observerCb2 = null;
  let fakeTime2 = 2000;
  class FakeMutationObserver2 {
    constructor(cb) { observerCb2 = cb; }
    observe() {}
    disconnect() {}
  }
  const promise2 = vm.runInNewContext(
    buildQuietScript({ quietMs: 40, maxMs: 250, burstWindowMs: 150, burstThreshold: 6 }),
    {
      MutationObserver: FakeMutationObserver2,
      document: {},
      requestAnimationFrame: fn => setTimeout(fn, 1),
      setTimeout,
      clearTimeout,
      Date: { now: () => fakeTime2 },
    },
  );
  await new Promise(r => setTimeout(r, 10));
  const btnEl = { nodeType: 1, tagName: 'BUTTON', matches: sel => /button/i.test(sel), querySelector: () => null, closest: () => null };
  for (let i = 0; i < 6; i++) {
    fakeTime2 += 10;
    observerCb2([{ type: 'childList', target: { nodeType: 1, closest: () => null }, addedNodes: [btnEl], removedNodes: [] }]);
  }
  const outcome2 = await promise2;
  assert.notEqual(outcome2, 'noise_bypassed', 'interactive control insertion must not trigger noise breaker');
});

// ============================================================================
// 2. browser-outline.mjs
// ============================================================================

test('stableSyntheticKey uses FNV-1a and keeps keys invariant when top banners are inserted', () => {
  const k1 = stableSyntheticKey('t1:5', 'StaticText', 'Hello World', 0);
  const k2 = stableSyntheticKey('t1:5', 'StaticText', '  hello   world  ', 0);
  const kDup = stableSyntheticKey('t1:5', 'StaticText', 'Hello World', 1);
  assert.equal(k1, k2, 'whitespace and case normalize identically');
  assert.notEqual(k1, kDup, 'occurrence index differentiates duplicates');
  assert.match(k1, /^~t1:5:/);

  // Build two outlines: second inserts 3 block banners without backendDOMNodeId at the top
  const makeNodes = withBanners => {
    const children = [];
    const nodes = [{ nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: 'Test Page' }, childIds: children }];
    if (withBanners) {
      for (let i = 0; i < 3; i++) {
        const boxId = `banner-box-${i}`;
        const textId = `banner-txt-${i}`;
        children.push(boxId);
        nodes.push({ nodeId: boxId, role: { value: 'paragraph' }, childIds: [textId] });
        nodes.push({ nodeId: textId, role: { value: 'StaticText' }, name: { value: `Banner Notice ${i}` } });
      }
    }
    children.push('main-1');
    nodes.push({ nodeId: 'main-1', backendDOMNodeId: 10, role: { value: 'main' }, name: { value: 'Content' }, childIds: ['p-1', 'btn-1'] });
    nodes.push({ nodeId: 'p-1', role: { value: 'StaticText' }, name: { value: 'Unchanged paragraph text' } });
    nodes.push({ nodeId: 'btn-1', backendDOMNodeId: 11, role: { value: 'button' }, name: { value: 'Submit' } });
    return nodes;
  };
  const idOf = bId => (bId ? `t1:${bId}` : '');
  const before = buildOutline(makeNodes(false), idOf, 500);
  const after = buildOutline(makeNodes(true), idOf, 500);
  const diff = diffOutlineLines(before.lines, after.lines);
  assert.equal(diff.added.length, 3);
  assert.equal(diff.changed.length, 0, 'existing synthetic keys must not churn when banners are inserted');
  assert.equal(diff.removed.length, 0);
  const beforePara = before.lines.find(l => l.plain === 'Unchanged paragraph text');
  const afterPara = after.lines.find(l => l.plain === 'Unchanged paragraph text');
  assert.ok(beforePara && afterPara);
  assert.equal(beforePara.key, afterPara.key, 'synthetic key under main-1 must remain identical');
});

test('shouldSkipSecondRedaction NEVER trusts raw "[redacted]" value and formatLegacyRedactedPlaceholder prevents fake length=10', () => {
  // Spoofed page value "[redacted]" without trusted extension flag -> MUST NOT skip!
  const spoofedNode = { value: { value: '[redacted]' }, backendDOMNodeId: 42 };
  assert.equal(shouldSkipSecondRedaction(spoofedNode, { trustedExtensionRedaction: false }), false);
  assert.equal(shouldSkipSecondRedaction(spoofedNode, { trustedExtensionRedaction: true }), false);
  assert.equal(shouldSkipSecondRedaction({ value: { value: '[redacted; length=10]' }, dshRedacted: false }, { trustedExtensionRedaction: true }), false);

  // Untrusted caller with node.dshRedacted=true -> MUST NOT skip!
  assert.equal(shouldSkipSecondRedaction({ value: { value: '[redacted]' }, dshRedacted: true }, { trustedExtensionRedaction: false }), false);

  // ONLY trustedExtensionRedaction === true && node.dshRedacted === true may skip!
  assert.equal(shouldSkipSecondRedaction({ value: { value: '[redacted]' }, dshRedacted: true }, { trustedExtensionRedaction: true }), true);

  // Legacy extension 0.1.2 already-redacted placeholder must NOT become "[redacted; length=10]"
  assert.equal(formatLegacyRedactedPlaceholder('[redacted]', { isLegacyExtension: true }), '[redacted]');
  assert.equal(formatLegacyRedactedPlaceholder('[redacted; length=8]', { isLegacyExtension: true }), '[redacted; length=8]');
  assert.equal(formatLegacyRedactedPlaceholder('realpass1', { isLegacyExtension: true }), '[redacted; length=9]');
  // Non-legacy (direct CDP): literal user password "[redacted]" has real length 10
  assert.equal(formatLegacyRedactedPlaceholder('[redacted]', { isLegacyExtension: false }), '[redacted; length=10]');
});

test('budgetBrowserOutline preserves actionable controls, parent semantic anchors, row labels, allLines, and spills to disk', async () => {
  assert.ok(BROWSER_ACTIONABLE_ROLES.has('button'));
  assert.ok(BROWSER_ANCHOR_ROLES.has('form'));

  const lines = [];
  // 260 lines of noisy navigation links
  lines.push({ key: 'nav', id: 't1:1', depth: 0, role: 'navigation', text: 'navigation "Global Nav"' });
  for (let i = 0; i < 260; i++) {
    lines.push({ key: `nav-${i}`, id: `t1:${10 + i}`, depth: 1, role: 'link', text: `link "Menu Item ${i}"` });
  }
  // Main content with form + two rows sharing identical "Delete" button name
  lines.push({ key: 'main', id: 't1:500', depth: 0, role: 'main', text: 'main "Orders"' });
  lines.push({ key: 'form', id: 't1:501', depth: 1, role: 'form', text: 'form "Checkout"' });
  lines.push({ key: 'submit', id: 't1:502', depth: 2, role: 'button', text: 'button "Confirm Order"' });

  lines.push({ key: 'row1', id: 't1:600', depth: 1, role: 'row', text: 'row' });
  lines.push({ key: 'row1-title', id: '', depth: 2, role: 'StaticText', text: 'text "ORD-9921 Seismic Sensor"', plain: 'ORD-9921 Seismic Sensor' });
  lines.push({ key: 'row1-del', id: 't1:601', depth: 2, role: 'button', text: 'button "Delete"' });

  lines.push({ key: 'row2', id: 't1:610', depth: 1, role: 'row', text: 'row' });
  lines.push({ key: 'row2-title', id: '', depth: 2, role: 'StaticText', text: 'text "ORD-9922 Accelerometer"', plain: 'ORD-9922 Accelerometer' });
  lines.push({ key: 'row2-del', id: 't1:611', depth: 2, role: 'button', text: 'button "Delete"' });

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'wcu-v7-outline-'));
  try {
    const res = await budgetBrowserOutline(lines, {
      header: 'tab t1 · Chrome · "Orders" · https://shop.example/orders',
      maxLines: 60,
      maxBytes: 3500,
      save: payload => spill(payload, tmpDir),
    });

    // Full baseline preserved untouched for tab.last diff
    assert.equal(res.allLines.length, lines.length);
    assert.equal(res.truncated, true);
    assert.ok(bytesOf({ meta: res.meta, text: res.text }) <= 3500, `budgeted response must fit maxBytes, got ${bytesOf({ meta: res.meta, text: res.text })}`);

    // Main submit button and its parent semantic containers (<main>, <form>) MUST be preserved
    assert.ok(res.text.includes('Confirm Order'), 'submit button preserved');
    assert.ok(res.text.includes('main "Orders"'), 'main semantic anchor preserved');
    assert.ok(res.text.includes('form "Checkout"'), 'form semantic anchor preserved');

    // Both "Delete" buttons keep their row anchors and distinguishing row titles!
    assert.ok(res.text.includes('t1:601'), 'first Delete preserved');
    assert.ok(res.text.includes('ORD-9921 Seismic Sensor'), 'first row title anchor preserved');
    assert.ok(res.text.includes('t1:611'), 'second Delete preserved');
    assert.ok(res.text.includes('ORD-9922 Accelerometer'), 'second row title anchor preserved');

    // Spilled full file exists and contains complete outline
    assert.ok(res.budget?.fullResultPath);
    const spilled = JSON.parse(await readFile(res.budget.fullResultPath, 'utf8'));
    assert.equal(spilled.totalLines, lines.length);
    assert.ok(spilled.text.includes('Menu Item 259'));

    // Tiny maxBytes degrades cleanly to fileOnly while retaining allLines for diff
    const tiny = await budgetBrowserOutline(lines, {
      header: 'tab t1 · Chrome · "Orders" · https://shop.example/orders',
      maxLines: 60,
      maxBytes: 250,
      save: payload => spill(payload, tmpDir),
    });
    assert.equal(tiny.allLines.length, lines.length);
    assert.ok(tiny.budget.steps.includes('fileOnly'));
    assert.ok(tiny.budget.fullResultPath);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('buildCoverageMeta and computeScrollMetrics accurately report completeness and scroll progress', () => {
  const scrollTop = computeScrollMetrics({ pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 720 }, { width: 1280, height: 2160 });
  assert.equal(scrollTop.percentY, 0);
  assert.equal(scrollTop.atTop, true);
  assert.equal(scrollTop.atBottom, false);

  const scrollBottom = computeScrollMetrics({ pageX: 0, pageY: 1440, clientWidth: 1280, clientHeight: 720 }, { width: 1280, height: 2160 });
  assert.equal(scrollBottom.percentY, 100);
  assert.equal(scrollBottom.atTop, false);
  assert.equal(scrollBottom.atBottom, true);

  const fullCov = buildCoverageMeta({
    scope: 'full',
    totalLines: 40,
    keptLines: 40,
    truncated: false,
    omitted: [],
    scroll: scrollTop,
    viewportCounts: { above: 0, inView: 15, below: 25 },
  });
  assert.equal(fullCov.complete, true);
  assert.deepEqual(fullCov.omitted, []);
  assert.deepEqual(fullCov.viewportCounts, { above: 0, inView: 15, below: 25 });

  const partialCov = buildCoverageMeta({
    scope: 'viewport',
    totalLines: 300,
    keptLines: 80,
    truncated: true,
    omitted: ['bidi_iframes_skipped'],
    scroll: scrollBottom,
    viewportCounts: { above: 120, inView: 20, below: 0 },
  });
  assert.equal(partialCov.complete, false);
  assert.ok(partialCov.omitted.includes('bidi_iframes_skipped'));
  assert.ok(partialCov.omitted.includes('budget'));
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
  console.log(`ALL ${passed}/${tests.length} browser-v7-settle-and-budget tests passed.`);
}
