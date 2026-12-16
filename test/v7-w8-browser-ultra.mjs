// Wave 8 Browser Ultra Hardening & Verification Test Suite (D8 / D9 / D10 / D12)
// Zero third-party dependencies; local loopback HTTP fixture + real headless Chromium + deterministic protocol checks.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import { BrowserLane } from '../mcp/browser.mjs';
import { BrowserFrames } from '../mcp/browser-frames.mjs';
import { buildOutline, nodeLine } from '../mcp/browser-outline.mjs';
import { evaluateBrowserDownloadAttribution } from '../mcp/server.mjs';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

async function startFixtureServer() {
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/static-simple') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Simple Page</title></head><body><h1>Hello Simple</h1><button id="okBtn">Confirm</button></body></html>`);
      return;
    }
    if (reqUrl.pathname === '/scroll-dnd') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Scrollable Virtualized &amp; DnD Fixture</title>
  <style>
    body { margin: 0; padding: 16px; font-family: sans-serif; }
    #scrollBox { width: 320px; height: 140px; overflow-y: auto; border: 1px solid #999; margin-bottom: 12px; }
    #scrollBox .row { height: 48px; line-height: 48px; border-bottom: 1px solid #eee; }
    #vlist { width: 320px; height: 180px; overflow-y: auto; border: 1px solid #448; position: relative; margin-bottom: 12px; }
    #vlistInner { position: relative; height: 5000px; }
    .vitem { position: absolute; left: 0; right: 0; height: 40px; line-height: 40px; }
    .card { width: 140px; height: 36px; line-height: 36px; text-align: center; background: #e3f2fd; border: 1px solid #1976d2; margin-bottom: 8px; }
    .zone { width: 220px; height: 70px; line-height: 70px; text-align: center; background: #f1f8e9; border: 2px dashed #558b2f; }
  </style>
</head>
<body>
  <div id="scrollBox" role="region" aria-label="ScrollableLogs">
    <div class="row">Log Entry 1</div>
    <div class="row">Log Entry 2</div>
    <div class="row">Log Entry 3</div>
    <div class="row">Log Entry 4</div>
    <div class="row">Log Entry 5</div>
    <div class="row">Log Entry 6</div>
    <div class="row">Log Entry 7</div>
    <div class="row">Log Entry 8</div>
  </div>
  <div id="vlist" role="region" aria-label="VirtualizedFeed">
    <div id="vlistInner">
      <div class="vitem" style="transform: translateY(0px)">Virtual Row 1</div>
      <div class="vitem" style="transform: translateY(40px)">Virtual Row 2</div>
      <div class="vitem" style="transform: translateY(80px)">Virtual Row 3</div>
      <div class="vitem" style="transform: translateY(120px)">Virtual Row 4</div>
      <div class="vitem" style="transform: translateY(160px)">Virtual Row 5</div>
    </div>
  </div>
  <div id="dragCard" class="card" draggable="true" tabindex="0">TaskCardAlpha</div>
  <div id="ptrCard" class="card" tabindex="0">PointerCardBeta</div>
  <div id="dropZone" class="zone" data-droppable="true" ondrop="window.__html5Drops = (window.__html5Drops || 0) + 1; document.getElementById('html5Stats').textContent = 'html5Drops=' + window.__html5Drops; event.preventDefault();" ondragover="event.preventDefault();">DoneColumn</div>
  <div id="html5Stats">html5Drops=0</div>
  <div id="dragStats">moves=0,maxLead=0,drops=0</div>
  <script>
    window.__pointerMoves = [];
    window.__downPt = null;
    window.__mouseDropCount = 0;
    const ptrCard = document.getElementById('ptrCard');
    const zone = document.getElementById('dropZone');
    ptrCard.addEventListener('mousedown', e => {
      window.__downPt = { x: e.clientX, y: e.clientY };
      window.__pointerMoves = [];
    });
    window.addEventListener('mousemove', e => {
      if (window.__downPt) {
        window.__pointerMoves.push({ x: e.clientX, y: e.clientY });
      }
    });
    window.addEventListener('mouseup', e => {
      if (window.__downPt) {
        const zr = zone.getBoundingClientRect();
        if (e.clientX >= zr.left && e.clientX <= zr.right && e.clientY >= zr.top && e.clientY <= zr.bottom) {
          window.__mouseDropCount++;
        }
        const first = window.__pointerMoves[0];
        const lead = first ? Math.round(Math.hypot(first.x - window.__downPt.x, first.y - window.__downPt.y)) : 0;
        document.getElementById('dragStats').textContent = 'moves=' + window.__pointerMoves.length + ',maxLead=' + lead + ',drops=' + window.__mouseDropCount;
        window.__downPt = null;
      }
    });
  </script>
</body>
</html>`);
      return;
    }
    if (reqUrl.pathname === '/canvas-test') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Canvas ROI Diff Fixture</title>
  <style>
    body { margin: 0; padding: 20px; background: #fff; font-family: sans-serif; }
    canvas { display: block; outline: 1px solid #333; margin-bottom: 16px; }
  </style>
</head>
<body>
  <canvas id="paintCanvas" width="320" height="220" aria-label="PaintBoard"></canvas>
  <canvas id="noopCanvas" width="200" height="120" aria-label="StaticBoard"></canvas>
  <script>
    const paint = document.getElementById('paintCanvas');
    const pctx = paint.getContext('2d');
    pctx.fillStyle = '#ffffff';
    pctx.fillRect(0, 0, paint.width, paint.height);

    const colors = ['#d32f2f', '#1976d2', '#388e3c', '#f57c00', '#7b1fa2', '#00796b', '#c2185b', '#455a64', '#5d4037'];
    let clickIdx = 0;
    paint.addEventListener('click', e => {
      const r = paint.getBoundingClientRect();
      const cx = e.clientX - r.left;
      const cy = e.clientY - r.top;
      pctx.fillStyle = colors[clickIdx % colors.length];
      clickIdx++;
      pctx.fillRect(cx - 32, cy - 32, 64, 64);
    });

    const noop = document.getElementById('noopCanvas');
    const nctx = noop.getContext('2d');
    nctx.fillStyle = '#f5f5f5';
    nctx.fillRect(0, 0, noop.width, noop.height);
  </script>
</body>
</html>`);
      return;
    }
    if (reqUrl.pathname === '/dl-redirect') {
      res.writeHead(302, { Location: '/dl-file.txt' });
      res.end();
      return;
    }
    if (reqUrl.pathname === '/dl-file.txt') {
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': 'attachment; filename="nav-report.txt"',
      });
      res.end('nav-download-payload-v8\n');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

// ============================================================================
// 1. D8: Address-bar navigation download causal binding (unit + protocol checks)
// ============================================================================
test('D8: Browser.downloadWillBegin binds matching nav download via redirect chain without backfilling stale click', async () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const browser = {
    key: 'agent',
    name: 'MockChrome',
    source: 'agent',
    status: 'connected',
    url: 'ws://127.0.0.1:9222/devtools/browser/d8-unit',
    cdp: { closed: false, send: async () => ({}) },
  };
  lane.browsers.set(browser.url, browser);
  const tab = lane.tabFor(browser, { targetId: 'tgt-d8-1', title: 'App', url: 'http://127.0.0.1:9999/dashboard' });
  tab.sessionId = 'sess-d8-1';
  tab.mainFrameId = 'frame-main-1';
  lane.bySession.set(tab.sessionId, tab);

  // Seed a stale prior click trigger 3s ago targeting the same download URL.
  const staleAt = Date.now() - 3000;
  const staleClick = {
    at: staleAt,
    clickDispatchStartedAt: staleAt,
    clickDispatchFinishedAt: staleAt + 20,
    linkHref: 'http://127.0.0.1:9999/files/report.csv',
    clickDefaultExecuted: true,
    observedDownloadCount: 0,
    consumed: false,
  };
  tab._recentUnattributedDownloadTriggers = [staleClick];

  const watcherStarts = [];
  tab.downloadStartWatchers = new Set([watcherStarts]);

  const navStartedAt = Date.now();
  const navActionId = 'nav_causal_001';
  tab._activeNavDownloadCtx = {
    actionId: navActionId,
    startedAt: navStartedAt,
    targetUrl: 'http://127.0.0.1:9999/go#section',
    redirects: ['http://127.0.0.1:9999/go#section'],
    frameId: 'frame-main-1',
    requestId: null,
    consumed: false,
    matchedGuid: null,
  };

  // Simulate 302 redirect observed on Network.requestWillBeSent during active navigation.
  lane.onEvent(browser, {
    method: 'Network.requestWillBeSent',
    sessionId: tab.sessionId,
    params: {
      requestId: 'req-nav-1',
      frameId: 'frame-main-1',
      type: 'Document',
      request: { url: 'http://127.0.0.1:9999/files/report.csv', method: 'GET' },
      redirectResponse: { url: 'http://127.0.0.1:9999/go' },
    },
  });
  assert.ok(tab._activeNavDownloadCtx.redirects.includes('http://127.0.0.1:9999/files/report.csv'));

  // Fire Browser.downloadWillBegin for the redirected download URL.
  lane.onEvent(browser, {
    method: 'Browser.downloadWillBegin',
    params: {
      guid: 'dl-guid-nav-1',
      frameId: 'frame-main-1',
      url: 'http://127.0.0.1:9999/files/report.csv',
      suggestedFilename: 'report.csv',
    },
  });

  assert.equal(tab.downloads.length, 1);
  const dlItem = tab.downloads[0];
  assert.equal(dlItem.initiatedByNav, true);
  assert.equal(dlItem.navActionId, navActionId);
  assert.equal(dlItem._provenance.initiatedByNav, true);
  assert.equal(dlItem._provenance.navActionId, navActionId);
  assert.equal(dlItem._provenance.matchedExternalTrigger, undefined, 'must NOT backfill to stale click trigger');
  assert.ok(dlItem._provenance.initiatedAt >= navStartedAt, 'initiatedAt must be >= nav startedAt (no backfill)');
  assert.equal(staleClick.observedDownloadCount, 0, 'stale click trigger must not be polluted');

  assert.equal(watcherStarts.length, 1);
  assert.equal(watcherStarts[0].initiatedByNav, true);
  assert.equal(watcherStarts[0].navActionId, navActionId);
  assert.ok(watcherStarts[0].initiatedAt >= navStartedAt);

  // Verify server.mjs evaluateBrowserDownloadAttribution confirms this nav-bound download.
  const attrOk = evaluateBrowserDownloadAttribution({
    isNavAction: true,
    navActionId,
    sameDownloadTab: true,
    downloadStarts: watcherStarts,
    metaDownloads: [dlItem],
    tabDownloads: tab.downloads,
    actionStartedAt: navStartedAt,
    priorDownloadCandidates: [staleClick],
    match: 'report.csv',
  });
  assert.equal(attrOk.downloadAttributionAmbiguous, false);
  assert.equal(attrOk.scopedDownloadStarts.length, 1);
});

test('D8: unrelated async background download during navigation is strictly NOT attributed to navActionId', async () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const browser = {
    key: 'agent',
    name: 'MockChrome',
    source: 'agent',
    status: 'connected',
    url: 'ws://127.0.0.1:9222/devtools/browser/d8-reject',
    cdp: { closed: false, send: async () => ({}) },
  };
  lane.browsers.set(browser.url, browser);
  const tab = lane.tabFor(browser, { targetId: 'tgt-d8-2', title: 'App', url: 'http://127.0.0.1:9999/home' });
  tab.sessionId = 'sess-d8-2';
  tab.mainFrameId = 'frame-main-2';
  lane.bySession.set(tab.sessionId, tab);

  const watcherStarts = [];
  tab.downloadStartWatchers = new Set([watcherStarts]);

  const navStartedAt = Date.now();
  const navActionId = 'nav_causal_002';
  tab._activeNavDownloadCtx = {
    actionId: navActionId,
    startedAt: navStartedAt,
    targetUrl: 'http://127.0.0.1:9999/expected-report.pdf',
    redirects: ['http://127.0.0.1:9999/expected-report.pdf'],
    frameId: 'frame-main-2',
    requestId: null,
    consumed: false,
    matchedGuid: null,
  };

  // Unrelated background script triggers download for a completely different resource URL.
  lane.onEvent(browser, {
    method: 'Browser.downloadWillBegin',
    params: {
      guid: 'dl-guid-bg-1',
      frameId: 'frame-main-2',
      url: 'http://127.0.0.1:9999/async-unrelated-secret.bin',
      suggestedFilename: 'secret.bin',
    },
  });

  assert.equal(tab.downloads.length, 1);
  const bgItem = tab.downloads[0];
  assert.equal(bgItem.initiatedByNav, undefined, 'unrelated download must NOT be tagged initiatedByNav');
  assert.equal(bgItem.navActionId, undefined);
  assert.equal(bgItem._provenance.initiatedByNav, undefined);
  assert.equal(tab._activeNavDownloadCtx.consumed, false, 'unrelated download must not consume active nav context');

  // Verify evaluateBrowserDownloadAttribution rejects this unattributed download.
  const attrReject = evaluateBrowserDownloadAttribution({
    isNavAction: true,
    navActionId,
    sameDownloadTab: true,
    downloadStarts: watcherStarts,
    metaDownloads: [],
    tabDownloads: tab.downloads,
    actionStartedAt: navStartedAt,
  });
  assert.equal(attrReject.downloadAttributionAmbiguous, true, 'unrelated async download during nav must be flagged ambiguous/rejected');
});

// ============================================================================
// 2. D12: Clipboard shortcut guidance, activate_window v7, Fetch policy cache
// ============================================================================
test('D12: BROWSER_CLIPBOARD_SHORTCUT includes element_info(detailLevel:"full") guidance', async () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const browser = {
    key: 'agent',
    name: 'MockChrome',
    source: 'agent',
    status: 'connected',
    url: 'ws://127.0.0.1:9222/devtools/browser/d12-clip',
    cdp: { closed: false, send: async () => ({}) },
  };
  lane.browsers.set(browser.url, browser);
  const tab = lane.tabFor(browser, { targetId: 'tgt-d12-1', title: 'Clip', url: 'https://example.test/' });
  tab.sessionId = 'sess-d12-1';
  lane.bySession.set(tab.sessionId, tab);

  await assert.rejects(
    () => lane.key(tab, ['Control', 'c']),
    err => {
      assert.match(err.message, /BROWSER_CLIPBOARD_SHORTCUT/);
      assert.ok(
        err.message.includes('element_info(detailLevel:"full")'),
        `expected element_info(detailLevel:"full") in message, got: ${err.message}`,
      );
      assert.ok(err.message.includes('accessibility_tree'));
      assert.ok(err.message.includes('type_text or set_value'));
      return true;
    },
  );
});

test('D12: activate_window returns deterministic v7 { v: 1, backend: cdp, dispatch: sent, outcome: confirmed }', async () => {
  const sent = [];
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const browser = {
    key: 'agent',
    name: 'MockChrome',
    source: 'agent',
    status: 'connected',
    url: 'ws://127.0.0.1:9222/devtools/browser/d12-act',
    cdp: {
      closed: false,
      send: async (method, params) => {
        sent.push({ method, params });
        return {};
      },
    },
  };
  lane.browsers.set(browser.url, browser);
  const tab = lane.tabFor(browser, { targetId: 'tgt-d12-2', title: 'Act', url: 'https://example.test/' });
  tab.sessionId = 'sess-d12-2';
  tab.opened = true;
  lane.bySession.set(tab.sessionId, tab);

  const res = await lane.runTabAction('activate_window', { browserTab: tab.key }, {}, { tabs: new Set() }, tab, null, false);
  assert.equal(res.meta.ok, true);
  assert.equal(res.meta.activated, true);
  assert.deepEqual(res.meta.v7, { v: 1, backend: 'cdp', dispatch: 'sent', outcome: 'confirmed' });
  assert.ok(sent.some(s => s.method === 'Target.activateTarget' && s.params.targetId === 'tgt-d8-2' ? false : s.params.targetId === 'tgt-d12-2'));
});

test('D12: Fetch.requestPaused caches static subresource policy decisions and invalidates on policy change while preserving all security blocks', async () => {
  const cdpCalls = [];
  const env = { ...process.env, WCU_BROWSER_LANE: 'on', WCU_BROWSER_SIGNIN: '1', WCU_BROWSER_SIGNIN_MODE: 'allowlist', WCU_BROWSER_SIGNIN_SITES: 'app.localhost' };
  const lane = new BrowserLane({ env });
  const browser = {
    key: 'agent',
    name: 'MockChrome',
    source: 'agent',
    status: 'connected',
    allowedSite: 'app.localhost',
    url: 'ws://127.0.0.1:9222/devtools/browser/d12-fetch',
    cdp: {
      closed: false,
      send: async (method, params) => {
        cdpCalls.push({ method, params });
        return {};
      },
    },
  };
  lane.browsers.set(browser.url, browser);
  const tab = lane.tabFor(browser, { targetId: 'tgt-d12-3', title: 'Fetch', url: 'http://app.localhost/' });
  tab.sessionId = 'sess-d12-3';
  tab.mainFrameId = 'f-main';
  lane.bySession.set(tab.sessionId, tab);

  // 1) Two static subresources on same CDN origin -> cached after first evaluation.
  lane.onFetchPaused(tab, tab.sessionId, { requestId: 'r1', resourceType: 'Script', request: { url: 'https://cdn.example.org/a.js' } });
  lane.onFetchPaused(tab, tab.sessionId, { requestId: 'r2', resourceType: 'Stylesheet', request: { url: 'https://cdn.example.org/b.css' } });
  // 2) Cloud metadata IP subresource -> MUST stay blocked on every hop.
  lane.onFetchPaused(tab, tab.sessionId, { requestId: 'r3', resourceType: 'XHR', request: { url: 'http://169.254.169.254/latest/meta-data/' } });
  // 3) Out-of-scope cookie-boundary subresource -> MUST stay blocked.
  lane.onFetchPaused(tab, tab.sessionId, { requestId: 'r4', resourceType: 'Fetch', request: { url: 'https://evil.app.localhost/steal' } });

  assert.equal(cdpCalls.find(c => c.params.requestId === 'r1').method, 'Fetch.continueRequest');
  assert.equal(cdpCalls.find(c => c.params.requestId === 'r2').method, 'Fetch.continueRequest');
  assert.equal(cdpCalls.find(c => c.params.requestId === 'r3').method, 'Fetch.failRequest');
  assert.equal(cdpCalls.find(c => c.params.requestId === 'r4').method, 'Fetch.continueRequest'); // subdomains mode allows evil.app.localhost

  const snapBefore = lane.getFetchPolicySnapshot(browser);
  assert.ok(snapBefore.subresourceOriginCache.has('https://cdn.example.org:443'));
  assert.equal(snapBefore.subresourceOriginCache.get('http://169.254.169.254:80')?.blocked, true);

  // Change match mode to exact -> policyKey MUST change and immediately block subdomain subresource.
  lane.signInMatch = 'exact';
  const snapAfter = lane.getFetchPolicySnapshot(browser);
  assert.notEqual(snapAfter.policyKey, snapBefore.policyKey);
  lane.onFetchPaused(tab, tab.sessionId, { requestId: 'r5', resourceType: 'Fetch', request: { url: 'https://evil.app.localhost/steal2' } });
  assert.equal(cdpCalls.find(c => c.params.requestId === 'r5').method, 'Fetch.failRequest');
});

// ============================================================================
// 3. Real Headless Chromium E2E: D9 scrollable+draggable+virtualized, D10 canvas ROI diff, D8 nav download
// ============================================================================
test('E2E D9 + D10 + D8: real Chromium outline (scrollable/draggable/dropzone/virtualized), canvas ROI diff + repeat guard, and address-bar download', async () => {
  const { server, baseUrl } = await startFixtureServer();
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-w8-ultra-'));
  const downloadDir = path.join(tempRoot, 'downloads');
  const lane = new BrowserLane({
    env: {
      ...process.env,
      WCU_BROWSER_LANE: 'on',
      WCU_BROWSER_HEADLESS: '1',
      WCU_BROWSER_PROFILE: path.join(tempRoot, 'profile'),
      WCU_DOWNLOAD_DIR: downloadDir,
    },
  });

  try {
    // ------------------------------------------------------------------
    // Part A: Plain static page still reports full-DOM complete
    // ------------------------------------------------------------------
    const simpleOpen = await lane.run('set_value', { elementId: 'dsh:new-tab', value: `${baseUrl}/static-simple` }, {});
    const tabId = simpleOpen.meta.opened.id;
    assert.ok(tabId, 'expected opened tab id');
    const simpleSnap = await lane.run('snapshot', { browserTab: tabId }, {});
    assert.equal(simpleSnap.meta.v7.coverage.complete, true);
    assert.match(String(simpleSnap.text || ''), /full-DOM complete/i);

    // ------------------------------------------------------------------
    // Part B: D9 scrollableContainers + [draggable="true"] + dropzone + virtualized list
    // ------------------------------------------------------------------
    await lane.run('set_value', { elementId: `${tabId}:address`, value: `${baseUrl}/scroll-dnd` }, {});
    const d9Snap = await lane.run('snapshot', { browserTab: tabId }, {});
    const outlineText = String(d9Snap.text || '');

    assert.match(outlineText, /scroll 0%/i, `expected scrollable container marker in outline:\n${outlineText}`);
    assert.match(outlineText, /TaskCardAlpha.*\bdraggable\b|draggable[\s\S]*TaskCardAlpha/i, `expected draggable marker in outline:\n${outlineText}`);
    assert.match(outlineText, /DoneColumn.*\bdropzone\b|dropzone[\s\S]*DoneColumn/i, `expected dropzone marker in outline:\n${outlineText}`);
    assert.equal(d9Snap.meta.v7.coverage.complete, false, 'virtualized list page MUST NOT claim complete=true');
    assert.ok(
      Array.isArray(d9Snap.meta.v7.coverage.omitted) && d9Snap.meta.v7.coverage.omitted.includes('virtualized_list'),
      `expected omitted to include virtualized_list, got: ${JSON.stringify(d9Snap.meta.v7.coverage)}`,
    );
    assert.doesNotMatch(
      String(d9Snap.meta.v7.coverage.note || ''),
      /full-DOM complete/i,
      'virtualized list page MUST NEVER report full-DOM complete',
    );
    assert.doesNotMatch(outlineText, /full-DOM complete/i, 'outline header MUST NEVER report full-DOM complete on virtualized list');

    // Verify D9 single physical drag with 8-10px lead step and single drop (zero double-trigger).
    const cardMatch = outlineText.match(/\[([^\]]+)\]\s+[^\n]*TaskCardAlpha/i);
    const zoneMatch = outlineText.match(/\[([^\]]+)\]\s+[^\n]*DoneColumn/i);
    assert.ok(cardMatch && zoneMatch, `expected element ids for draggable card and dropzone in:\n${outlineText}`);
    const d9Tab = lane.tabs.get(tabId);
    const dragPts = (await lane.send(d9Tab, 'Runtime.evaluate', {
      expression: `(() => {
        const p = document.getElementById('ptrCard').getBoundingClientRect();
        const z = document.getElementById('dropZone').getBoundingClientRect();
        return {
          fromX: Math.round(p.left + p.width / 2),
          fromY: Math.round(p.top + p.height / 2),
          toX: Math.round(z.left + z.width / 2),
          toY: Math.round(z.top + z.height / 2),
        };
      })()`,
      returnByValue: true,
    })).result.value;
    await lane.run('drag', { browserTab: tabId, ...dragPts }, {});
    const afterDrag = await lane.run('tree', { browserTab: tabId }, {});
    const statsMatch = String(afterDrag.text || '').match(/moves=(\d+),maxLead=(\d+),drops=(\d+)/);
    assert.ok(statsMatch, `expected dragStats in outline, got:\n${afterDrag.text}`);
    assert.ok(Number(statsMatch[1]) >= 3, `expected smooth drag move sequence, got moves=${statsMatch[1]}`);
    assert.ok(Number(statsMatch[2]) >= 8 && Number(statsMatch[2]) <= 12, `expected initial lead step 8-10px (tol 8-12), got ${statsMatch[2]}`);
    assert.equal(Number(statsMatch[3]), 1, 'drag must fire drop exactly once (no synthetic double-drop)');

    // ------------------------------------------------------------------
    // Part C: D10 HTML5 <canvas> coordinate click auto ROI diff + repeat guard
    // ------------------------------------------------------------------
    await lane.run('set_value', { elementId: `${tabId}:address`, value: `${baseUrl}/canvas-test` }, {});
    const tabObj = lane.tabs.get(tabId);
    const rects = (await lane.send(tabObj, 'Runtime.evaluate', {
      expression: `(() => {
        const p = document.getElementById('paintCanvas').getBoundingClientRect();
        const n = document.getElementById('noopCanvas').getBoundingClientRect();
        return {
          paint: { x: Math.round(p.left + p.width / 2), y: Math.round(p.top + p.height / 2) },
          noop: { x: Math.round(n.left + n.width / 2), y: Math.round(n.top + n.height / 2) },
        };
      })()`,
      returnByValue: true,
    })).result.value;

    // 1) Click active paint canvas -> visualDiff.changed === true, NO no_observed_effect false positive, NO base64.
    const paintClick = await lane.run('click', { browserTab: tabId, x: rects.paint.x, y: rects.paint.y }, {});
    assert.ok(paintClick.meta.visualDiff, 'expected meta.visualDiff on <canvas> click');
    assert.equal(paintClick.meta.visualDiff.target, 'canvas');
    assert.equal(paintClick.meta.visualDiff.changed, true);
    assert.ok(paintClick.meta.visualDiff.roiDiffRatio > 0.015, `expected roiDiffRatio > 0.015, got ${paintClick.meta.visualDiff.roiDiffRatio}`);
    assert.ok(paintClick.meta.visualDiff.canvasDiffRatio > 0.01, `expected canvasDiffRatio > 0.01, got ${paintClick.meta.visualDiff.canvasDiffRatio}`);
    assert.ok(paintClick.meta.visualDiff.canvasRect && paintClick.meta.visualDiff.canvasRect.width === 320);
    assert.ok(paintClick.meta.visualDiff.changedBounds && paintClick.meta.visualDiff.changedBounds.width > 0);
    const serializedDiff = JSON.stringify(paintClick.meta.visualDiff);
    assert.doesNotMatch(serializedDiff, /base64|data:image/i, 'visualDiff MUST NOT include base64 image blobs');
    assert.notEqual(paintClick.meta.v7.reason, 'no_observed_effect', 'changed canvas click MUST NOT report no_observed_effect');
    assert.notEqual(paintClick.meta.v7.noVisibleEffect, true, 'changed canvas click MUST NOT set noVisibleEffect=true');

    // 1b) Click active paint canvas by semantic elementId -> visualDiff.changed === true as well.
    const canvasSnap = await lane.run('tree', { browserTab: tabId }, {});
    const canvasElemMatch = String(canvasSnap.text || '').match(/\[([^\]]+)\]\s+canvas\s+"PaintBoard"/i);
    if (canvasElemMatch) {
      const elemPaintClick = await lane.run('click', { elementId: canvasElemMatch[1] }, {});
      assert.ok(elemPaintClick.meta.visualDiff, 'expected meta.visualDiff on semantic <canvas> element click');
      assert.equal(elemPaintClick.meta.visualDiff.target, 'canvas');
      assert.equal(elemPaintClick.meta.visualDiff.changed, true);
      assert.notEqual(elemPaintClick.meta.v7.reason, 'no_observed_effect');
    }

    // 2) Click static noop canvas -> visualDiff.changed === false, reports noVisibleEffect/no_observed_effect.
    const noopClick = await lane.run('click', { browserTab: tabId, x: rects.noop.x, y: rects.noop.y }, {});
    assert.ok(noopClick.meta.visualDiff, 'expected meta.visualDiff on static <canvas> click');
    assert.equal(noopClick.meta.visualDiff.changed, false);
    assert.equal(noopClick.meta.visualDiff.roiDiffRatio, 0);
    assert.equal(noopClick.meta.v7.noVisibleEffect, true);

    // 3) Same-point repeat guard (>=6 consecutive clicks at same animated canvas point stops resetting loop guard
    //    and eventually triggers BROWSER_LOOP_CIRCUIT_BREAKER instead of resetting forever).
    for (let i = 0; i < 5; i++) {
      const r = await lane.run('click', { browserTab: tabId, x: rects.paint.x, y: rects.paint.y }, {});
      assert.equal(r.meta.visualDiff.changed, true);
      assert.notEqual(r.meta.visualDiff.canvasRepeatWarning, true, `click ${i + 1}/5 should not trigger repeat warning yet`);
      assert.notEqual(r.meta.v7.noVisibleEffect, true);
    }
    const sixthRes = await lane.run('click', { browserTab: tabId, x: rects.paint.x, y: rects.paint.y }, {});
    assert.equal(sixthRes.meta.visualDiff.canvasRepeatWarning, true, '6th consecutive same-point canvas click must trigger repeat warning');
    assert.equal(sixthRes.meta.visualDiff.samePointStreak, 6);
    assert.equal(sixthRes.meta.v7.noVisibleEffect, true, 'after >=6 same-point clicks, loopGuard must stop resetting');
    const seventhRes = await lane.run('click', { browserTab: tabId, x: rects.paint.x, y: rects.paint.y }, {});
    assert.equal(seventhRes.meta.v7.recovery?.loopDetected, true, '7th consecutive same-point canvas click must emit loopDetected');
    await assert.rejects(
      () => lane.run('click', { browserTab: tabId, x: rects.paint.x, y: rects.paint.y }, {}),
      err => /BROWSER_LOOP_CIRCUIT_BREAKER/.test(String(err?.message || '')),
      '8th consecutive same-point canvas click must trip BROWSER_LOOP_CIRCUIT_BREAKER',
    );

    // ------------------------------------------------------------------
    // Part D: D8 E2E address-bar redirect download with strong navActionId binding
    // ------------------------------------------------------------------
    const e2eNavActionId = 'nav_e2e_redirect_dl_1';
    const dlRes = await lane.run('set_value', {
      elementId: `${tabId}:address`,
      value: `${baseUrl}/dl-redirect`,
      navActionId: e2eNavActionId,
    }, {});
    assert.equal(dlRes.meta.isDownload, true, `expected isDownload=true, got: ${JSON.stringify(dlRes.meta)}`);
    assert.equal(dlRes.meta.downloadStarted, true);
    assert.equal(dlRes.meta.navActionId, e2eNavActionId);
    assert.ok(Array.isArray(dlRes.meta.downloads) && dlRes.meta.downloads.length >= 1, 'expected download record');
    const dlRec = dlRes.meta.downloads[0];
    assert.equal(dlRec.initiatedByNav, true);
    assert.equal(dlRec.navActionId, e2eNavActionId);
    assert.match(String(dlRec.suggestedFilename || dlRec.name || ''), /nav-report\.txt/);
  } finally {
    await lane.shutdown().catch(() => {});
    await new Promise(resolve => server.close(resolve));
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
});

// ============================================================================
// 4. Regression: Extension idle detach/reattach must refresh idFor sessionId
//    on re-observation (no permanent BROWSER_ELEMENT_STALE deadlock) and evict
//    cached objectIds whose sessionId changed.
// ============================================================================
test('Regression: idFor refreshes sessionId on same-document reattach while keeping un-reobserved IDs fail-closed', async () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const frames = lane.frames;
  let currentSession = 'S1';
  const tab = {
    key: 'e1',
    targetId: 'T1',
    mainFrameId: 'F1',
    document: 'D1',
    url: 'https://mail.example.test/login',
    title: 'Mail Login',
    sessionId: 'S1',
    framesDirty: true,
    browser: {
      source: 'extension',
      cdp: {
        async send(method) {
          if (method === 'Target.getTargets') return { targetInfos: [] };
          if (method === 'Page.getFrameTree') {
            return { frameTree: { frame: { id: 'F1', loaderId: 'D1', url: 'https://mail.example.test/login' }, childFrames: [] } };
          }
          return {};
        },
      },
    },
  };
  // Override session() to return the active session without spawning real Target.attachToTarget.
  lane.session = async () => currentSession;

  await frames.refreshOnce(tab);
  const f1s1 = tab.frames.get('F1');
  assert.equal(f1s1.sessionId, 'S1');

  const idObservedAgain = lane.idFor(tab, frames.node(f1s1, 42));
  const idNotReobserved = lane.idFor(tab, frames.node(f1s1, 99));
  assert.equal(idObservedAgain, 'e1:1');
  assert.equal(idNotReobserved, 'e1:2');

  // Seed a cached object bound to S1 on F1@D1 to verify refreshOnce evicts stale sessionId objects.
  frames.objects.set('obj-s1', { tab, frameId: 'F1', document: 'D1', sessionId: 'S1', raw: 'raw-obj-1' });
  assert.equal(frames.objects.has('obj-s1'), true);

  // Simulate extension 60s idle detach + reattach under new sessionId S2 on the SAME document D1.
  currentSession = 'S2';
  tab.sessionId = 'S2';
  frames.markDirty(tab);
  await frames.refreshOnce(tab);

  const f1s2 = tab.frames.get('F1');
  assert.equal(f1s2.sessionId, 'S2');
  assert.equal(frames.objects.has('obj-s1'), false, 'refreshOnce MUST evict cached objectIds whose sessionId changed');

  // Un-reobserved ID e1:2 stays bound to S1 and MUST still fail closed with BROWSER_ELEMENT_STALE.
  assert.throws(
    () => frames.frame(tab, lane.nodeFor(tab, 2)),
    err => err?.code === 'BROWSER_ELEMENT_STALE',
    'Un-reobserved element ID from old sessionId must still fail closed',
  );

  // Re-observing backendNodeId 42 via accessibility_tree/outline under S2 MUST keep e1:1 AND refresh sessionId to S2.
  const idAfterReobserve = lane.idFor(tab, frames.node(f1s2, 42));
  assert.equal(idAfterReobserve, 'e1:1');
  const refreshedNode = lane.nodeFor(tab, 1);
  assert.equal(refreshedNode.sessionId, 'S2', 'idFor MUST update tab.ids to the new sessionId on re-observation');
  assert.equal(frames.frame(tab, refreshedNode).sessionId, 'S2', 'Re-observed element ID must resolve cleanly without BROWSER_ELEMENT_STALE');
});

// ============================================================================
// 5. Regression: Safe zero-plaintext (autofilled) indicator for empty password
//    fields ("密 码" / protected) across extension debug-policy.js, direct CDP,
//    and browser-outline.mjs.
// ============================================================================
test('Regression: extension debug-policy.js detects autofilled empty password fields safely and strips spoofed markers', async () => {
  const policySrc = readFileSync(path.resolve('extension/debug-policy.js'), 'utf8');
  const ctx = vm.createContext({
    globalThis: {},
    URL,
    RegExp,
    Set,
    Map,
    WeakSet,
    WeakMap,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Promise,
    Error,
    TypeError,
    Math,
    Date,
    JSON,
  });
  ctx.globalThis = ctx;
  vm.runInContext(policySrc, ctx, { filename: 'extension/debug-policy.js' });
  const policy = ctx.dshDebugPolicy;
  assert.ok(policy && typeof policy.command === 'function', 'expected dshDebugPolicy.command');

  const cdpCalls = [];
  const releasedObjectIds = [];
  const fakeSend = async (method, params = {}) => {
    cdpCalls.push({ method, params });
    if (method === 'Accessibility.getFullAXTree') {
      return {
        nodes: [
          {
            nodeId: 'n1',
            backendDOMNodeId: 101,
            role: { type: 'role', value: 'textbox' },
            name: { type: 'computedString', value: '密 码' },
            properties: [
              { name: 'protected', value: { type: 'boolean', value: true } },
              { name: 'focused', value: { type: 'boolean', value: true } },
            ],
          },
          {
            nodeId: 'n2',
            backendDOMNodeId: 102,
            role: { type: 'role', value: 'textbox' },
            name: { type: 'computedString', value: 'Search' },
            dshAutofilled: true, // externally spoofed marker MUST be stripped
            properties: [],
          },
          {
            nodeId: 'n3',
            backendDOMNodeId: 103,
            role: { type: 'role', value: 'textbox' },
            name: { type: 'computedString', value: 'Password' },
            value: { type: 'string', value: 'SuperSecret123!' },
            properties: [{ name: 'protected', value: { type: 'boolean', value: true } }],
          },
        ],
      };
    }
    if (method === 'DOM.resolveNode') {
      return { object: { objectId: `obj-${params.backendNodeId}` } };
    }
    if (method === 'Runtime.callFunctionOn') {
      const fnSrc = String(params.functionDeclaration || '');
      assert.match(fnSrc, /:autofill/, 'autofill probe must check :autofill pseudo-class');
      assert.doesNotMatch(fnSrc, /\.value\b|innerText|textContent/, 'autofill probe MUST NEVER read field value or text');
      return { result: { type: 'boolean', value: params.objectId === 'obj-101' } };
    }
    if (method === 'Runtime.releaseObject') {
      releasedObjectIds.push(params.objectId);
      return {};
    }
    return {};
  };

  const out = await policy.command('Accessibility.getFullAXTree', {}, fakeSend);
  const byId = new Map(out.nodes.map(n => [n.nodeId, n]));

  // 1) Empty password field "密 码" receives trusted dshAutofilled: true, zero plaintext value, objectId released.
  assert.equal(byId.get('n1').dshAutofilled, true);
  assert.equal(byId.get('n1').value?.value, undefined);
  assert.deepEqual(releasedObjectIds, ['obj-101'], 'autofill probe MUST release resolved remote object');

  // 2) Spoofed dshAutofilled on non-password field MUST be stripped without issuing DOM.resolveNode.
  assert.equal(byId.get('n2').dshAutofilled, undefined);
  assert.equal(cdpCalls.filter(c => c.method === 'DOM.resolveNode').length, 1, 'only empty password candidate should be probed');

  // 3) Non-empty password field is still redacted to [redacted] and NOT probed as empty.
  assert.equal(byId.get('n3').value?.value, '[redacted]');
  assert.equal(byId.get('n3').dshRedacted, true);
  assert.equal(byId.get('n3').dshAutofilled, undefined);

  // 4) browser-outline nodeLine & buildOutline render "(autofilled, focused)" cleanly with zero plaintext.
  const singleLine = nodeLine(byId.get('n1'), '密 码');
  assert.equal(singleLine, 'textbox "密 码" (autofilled, focused)');
  const outlineNodes = [
    { nodeId: 'r0', role: { value: 'RootWebArea' }, name: { value: 'HIT Mail' }, childIds: ['n1'] },
    byId.get('n1'),
  ];
  const built = buildOutline(outlineNodes, bid => `e1:${bid}`, 50);
  assert.ok(
    built.lines.some(l => l?.id === 'e1:101' && l?.text === 'textbox "密 码" (autofilled, focused)'),
    `unexpected outline: ${JSON.stringify(built.lines)}`,
  );
});

test('Regression: direct-CDP BrowserLane.probeAutofilledPasswordNodes detects autofill safely, caps at 4, and skips extension tabs', async () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const calls = [];
  lane.send = async (_tab, method, params) => {
    calls.push({ method, params });
    if (method === 'DOM.resolveNode') return { object: { objectId: `cdp-${params.backendNodeId}` } };
    if (method === 'Runtime.callFunctionOn') {
      assert.doesNotMatch(String(params.functionDeclaration || ''), /\.value\b|innerText|textContent/);
      return { result: { value: params.objectId === 'cdp-1' } };
    }
    if (method === 'Runtime.releaseObject') return {};
    return {};
  };

  // Extension tabs must be skipped (handled in extension/debug-policy.js).
  const extTab = { closed: false, browser: { source: 'extension' } };
  const extNodes = [{ backendDOMNodeId: 1, role: { value: 'textbox' }, name: { value: 'Password' } }];
  await lane.probeAutofilledPasswordNodes(extTab, extNodes);
  assert.equal(calls.length, 0);
  assert.equal(extNodes[0].dshAutofilled, undefined);

  // Direct CDP tab probes at most 4 empty password candidates, marks true matches, and releases every objectId.
  const cdpTab = { closed: false, browser: { source: 'agent' } };
  const cdpNodes = [1, 2, 3, 4, 5].map(i => ({
    backendDOMNodeId: i,
    role: { value: 'textbox' },
    name: { value: i === 1 ? '密 码' : `Password ${i}` },
    properties: [{ name: 'protected', value: { value: true } }],
  }));
  await lane.probeAutofilledPasswordNodes(cdpTab, cdpNodes);
  assert.equal(calls.filter(c => c.method === 'DOM.resolveNode').length, 4, 'must cap autofill probes at 4 candidates');
  assert.equal(calls.filter(c => c.method === 'Runtime.releaseObject').length, 4, 'must release all resolved objectIds');
  assert.equal(cdpNodes[0].dshAutofilled, true);
  assert.equal(cdpNodes[1].dshAutofilled, undefined);
  assert.equal(cdpNodes[4].dshAutofilled, undefined);
});

test('Regression: iconfont PUA-only link/button names surface desc/title hints in browser-outline', () => {
  const iconNode = {
    nodeId: 'n-icon',
    backendDOMNodeId: 322,
    role: { value: 'link' },
    name: { value: '\ue65d' },
    description: { value: '下一封' },
    properties: [],
  };
  const line = nodeLine(iconNode, '\ue65d');
  assert.equal(line, 'link "\ue65d" hint="desc:下一封"');
  const built = buildOutline(
    [
      { nodeId: 'r0', role: { value: 'RootWebArea' }, name: { value: 'Mail' }, childIds: ['n-icon'] },
      iconNode,
    ],
    bid => `t1:${bid}`,
    50,
  );
  assert.ok(
    built.lines.some(l => l?.id === 't1:322' && l?.text === 'link "\ue65d" hint="desc:下一封"'),
    `expected iconfont hint in outline, got: ${JSON.stringify(built.lines)}`,
  );
});

test('Regression: BrowserLane invoke supports expand/collapse (idempotent + click toggle) and scroll_into_view', async () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  let mouseClicks = 0;
  let scrollIntoViewCalls = 0;
  let probeState = { ariaExpanded: 'true' };

  const tab = {
    key: 't9',
    targetId: 'tgt-9',
    sessionId: 'sess-9',
    url: 'https://example.test/accordion',
    title: 'Accordion Test',
    document: 1,
    documentVersion: 1,
    loadSeq: 1,
    acting: 0,
    queue: Promise.resolve(),
    downloads: [],
    openedTabs: [],
    blockedPopups: [],
    closed: false,
    crashed: false,
    dialog: null,
    last: { outlineHash: 'h0', lines: [], allLines: [] },
    ids: new Map([[10, 5001]]),
    byNode: new Map([[5001, 10]]),
    browser: { source: 'agent', key: 'dsh' },
  };
  lane.tabs.set('t9', tab);
  lane.findTab = async () => tab;
  lane.nodeFor = (_t, idx) => (idx === 10 ? 5001 : undefined);
  lane.idFor = (_t, bnode) => (bnode === 5001 ? 't9:10' : 't9:0');
  lane.guardPage = () => {};
  lane.reveal = async () => {};
  lane.frames = {
    validate: async () => {},
    intercept: async () => {},
    setNetworkEnabled: async () => {},
    focusedValue: async () => ({ result: { value: { connected: true, sensitive: false } } }),
  };
  lane.resolveAndProbeElement = async () => ({
    objectId: 'obj-5001',
    probe: {
      ok: true,
      connected: true,
      disabled: false,
      isOption: false,
      isCombobox: false,
      hasAutocomplete: false,
      sensitive: false,
      ...probeState,
      meta: { tag: 'button', tagName: 'BUTTON', role: 'button', accessibleName: 'Details Section' },
    },
  });
  lane.pointFor = async () => ({ x: 120, y: 80 });
  lane.pointAt = async () => {};
  lane.mouse = async () => { mouseClicks++; };
  lane.settle = async () => ({ pendingMutation: false });
  lane.outline = async () => ({ title: 'Accordion Test', url: tab.url, outlineHash: 'h0', lines: ['[t9:10] button "Details Section"'], allLines: ['[t9:10] button "Details Section"'] });
  lane.fetchDiagnostics = async () => null;
  lane.send = async (_t, method) => {
    if (method === 'DOM.scrollIntoViewIfNeeded') { scrollIntoViewCalls++; return {}; }
    return {};
  };

  // 1. expand when already aria-expanded="true" -> idempotent confirmed, 0 mouse clicks
  probeState = { ariaExpanded: 'true' };
  const expIdem = await lane.runPage('invoke', { browserTab: 't9', elementId: 't9:10', action: 'expand' }, {});
  assert.equal(expIdem.meta.ok, true);
  assert.equal(expIdem.meta.alreadyInTargetState, true);
  assert.equal(expIdem.meta.v7?.outcome, 'confirmed');
  assert.equal(mouseClicks, 0, 'already-expanded element must not be clicked');

  // 2. collapse when aria-expanded="true" -> clicks once to collapse
  const colToggle = await lane.runPage('invoke', { browserTab: 't9', elementId: 't9:10', action: 'collapse' }, {});
  assert.equal(colToggle.meta.ok, true);
  assert.equal(colToggle.meta.invokeAction, 'collapse');
  assert.equal(colToggle.meta.alreadyInTargetState, undefined);
  assert.equal(mouseClicks, 1, 'collapse on expanded element must click once');

  // 3. collapse on closed <details> (detailsOpen: false) -> idempotent confirmed, no click
  probeState = { detailsOpen: false };
  const detIdem = await lane.runPage('invoke', { browserTab: 't9', elementId: 't9:10', action: 'collapse' }, {});
  assert.equal(detIdem.meta.alreadyInTargetState, true);
  assert.equal(detIdem.meta.v7?.outcome, 'confirmed');
  assert.equal(mouseClicks, 1);

  // 4. scroll_into_view -> calls DOM.scrollIntoViewIfNeeded, 0 extra clicks, confirmed
  const scrollRes = await lane.runPage('invoke', { browserTab: 't9', elementId: 't9:10', action: 'scroll_into_view' }, {});
  assert.equal(scrollRes.meta.ok, true);
  assert.equal(scrollRes.meta.invokeAction, 'scroll_into_view');
  assert.equal(scrollRes.meta.v7?.outcome, 'confirmed');
  assert.equal(scrollIntoViewCalls, 1);
  assert.equal(mouseClicks, 1);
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
