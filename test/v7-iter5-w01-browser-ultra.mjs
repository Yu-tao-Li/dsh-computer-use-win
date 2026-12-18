// Iteration 5 W01 Regression Suite (Browser Core Ultra):
// - Codex R14 P1-2: locate() preserves explicit disabled:false distinct from omitted/mixed
// - I5-R4 Cold-start & Memory: page-values.mjs zero-page-operations static import, lazy browser-diagnostics & PSL,
//   _lastAxCache zero retention on normal pages + cleanupClosedTab reset
// - I5-R4 CDP & Screenshot Speed: ARM_LINK_CLICK_OBSERVER gating, unscoped releaseObject skip inside BrowserFrames.scope(),
//   tab._batchNetworkDepth hold across batch, screenshot _preferJpegCapture memoization + conditional dHash + prevRow/curRow swap,
//   SETTLE_CONSTANTS.INITIAL_WAIT_MS = 25
// - I5-R2 Shadow DOM, Chinese SaaS & Rich Paste:
//   flat-tree belongs() sticky-occlusion fix, Closed Shadow DOM type_text in extension mode,
//   Arco/Semi/TDesign/Naive/Cascader/showSearch/virtual-scroll/date-stepping/range-picker,
//   extension format:'html'|'tsv' via pasteHtml + legacy fallback, honest drag(files) verification
// - I5-R1 & I5-R3 M1/M2/M4/M5/M7-C & I5-R5 Hooks:
//   treeDeltaBase + treeId, observeAfter ('none'|'delta'|'outline') + focusQuery,
//   element_info(x, y) Top-4 nearbyInteractive + edgeMarginPx + pre-dispatch COORDINATE_AMBIGUOUS_MICROTARGET,
//   drag(fromText, toText) Range, includeStructuredExcerpt on snapshot & element_info (<= 100x24 / 32KB),
//   wait_for(url|network_idle|network_status) + expectEffect(network_response),
//   M1 deceptive destination & transparent clickjacking 0-click blocks,
//   M2 zero-side-effect validationErrors (<= 420B) + aria-busy/skeleton settle (QUIET_BUSY_MAX_MS=1200, stillBusy),
//   M5 privacy-safe blockingOverlay dismissCandidates, M7-C precheckedDarkPatterns,
//   I5-R5 DSH.recording* & DSH.userSharedContext callback forwarding.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';

import {
  BrowserLane,
  MAX_CASCADER_DEPTH,
  auditPrecheckedDarkPatterns,
  buildSafeTsvHtmlTable,
  classifyBlockingOverlay,
  computePngDHash,
  evaluateClickjackingGuard,
  evaluateDestinationTruthfulness,
  filterSafeDismissCandidates,
  getLazyModuleLoadStatus,
  parseDateRangeValue,
  redactSensitiveUrlSecrets,
  sanitizeStructuredExcerpt,
  splitCascaderPath,
} from '../mcp/browser.mjs';
import {
  RequestTracker,
  SETTLE_CONSTANTS,
  buildQuietScript,
  matchNetworkStatusSpec,
  verifyNetworkResponseEffect,
} from '../mcp/browser-settle.mjs';
import {
  computeEdgeMarginPx,
  directionBetweenPoints,
  evaluateMicroTargetAmbiguity,
} from '../mcp/browser-hit.mjs';
import { readSafeValue } from '../mcp/page-values.mjs';

const execFileAsync = promisify(execFile);

let passed = 0;
let failed = 0;
async function test(name, fn) {
  const started = performance.now();
  try {
    await fn();
    passed++;
    console.log(`PASS: ${name} (${Math.round(performance.now() - started)}ms)`);
  } catch (err) {
    failed++;
    console.error(`FAIL: ${name} (${Math.round(performance.now() - started)}ms)`);
    console.error(err);
  }
}

// Valid minimal 2x2 RGBA PNG and minimal valid JPEG with SOF0 (width=640, height=480)
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d494844520000000200000002080600000072b60d24' +
  '0000001649444154789c63f8cfc0f01f0418181818feffff070007c602fe0d933117' +
  '0000000049454e44ae426082',
  'hex',
);
// Minimal valid JPEG SOI + SOF0 (height=480=0x01e0, width=640=0x0280) + EOI
const TINY_JPEG = Buffer.from(
  'ffd8ffc000110801e0028003011100021100031100ffd9',
  'hex',
);

// ============================================================================
// 1. Codex R14 P1-2: locate() explicit disabled:false preservation
// ============================================================================
await test('1. Codex R14 P1-2: locate() preserves explicit disabled:false distinct from omitted/mixed', async () => {
  const lane = new BrowserLane({ env: { ...process.env } });
  const cdp = {
    closed: false,
    send: async (method) => {
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'root', url: 'https://app.example/' }, childFrames: [] } };
      }
      if (method === 'Target.getTargets') return { targetInfos: [] };
      if (method === 'Accessibility.getFullAXTree') {
        return {
          nodes: [
            { nodeId: 'r0', role: { value: 'RootWebArea' }, childIds: ['b1', 'b2', 'b3', 'b4'] },
            { nodeId: 'b1', role: { value: 'button' }, name: { value: 'Action Enabled' }, backendDOMNodeId: 101, properties: [{ name: 'disabled', value: { type: 'boolean', value: false } }] },
            { nodeId: 'b2', role: { value: 'button' }, name: { value: 'Action Disabled' }, backendDOMNodeId: 102, properties: [{ name: 'disabled', value: { type: 'boolean', value: true } }] },
            { nodeId: 'b3', role: { value: 'button' }, name: { value: 'Action Omitted' }, backendDOMNodeId: 103, properties: [] },
            { nodeId: 'b4', role: { value: 'button' }, name: { value: 'Action Mixed' }, backendDOMNodeId: 104, properties: [{ name: 'disabled', value: { type: 'tristate', value: 'mixed' } }] },
          ],
        };
      }
      return {};
    },
  };
  const tab = {
    key: 't1', targetId: 't1', url: 'https://app.example/', document: 'doc-1', sessionId: 's1',
    browser: { cdp, source: 'agent' }, frames: new Map(), ids: new Map(), numbers: new Map(), dialog: null, dialogWaiters: [],
  };
  const out = await lane.locate(tab, { locator: { text: 'Action', controlType: 'button' } }, {});
  assert.equal(out.meta.count, 4);
  const byName = new Map(out.meta.matches.map(m => [m.name, m]));
  assert.strictEqual(byName.get('Action Enabled').disabled, false, 'explicit disabled:false MUST be preserved');
  assert.strictEqual(byName.get('Action Disabled').disabled, true, 'explicit disabled:true MUST be preserved');
  assert.strictEqual('disabled' in byName.get('Action Omitted'), false, 'omitted disabled MUST remain undefined');
  assert.strictEqual('disabled' in byName.get('Action Mixed'), false, 'mixed disabled MUST remain undefined');
});

await test('1b. R3 P1-6: locate() exposes sensitive:true and isPassword:true on unlabeled protected password AX nodes', async () => {
  const lane = new BrowserLane({ env: { ...process.env } });
  const cdp = {
    closed: false,
    send: async (method) => {
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'root', url: 'https://login.example/' }, childFrames: [] } };
      }
      if (method === 'Target.getTargets') return { targetInfos: [] };
      if (method === 'Accessibility.getFullAXTree') {
        return {
          nodes: [
            { nodeId: 'r0', role: { value: 'RootWebArea' }, childIds: ['u1', 'p1'] },
            { nodeId: 'u1', role: { value: 'textbox' }, name: { value: '' }, backendDOMNodeId: 201, properties: [] },
            { nodeId: 'p1', role: { value: 'textbox' }, name: { value: '' }, backendDOMNodeId: 202, properties: [{ name: 'protected', value: { type: 'boolean', value: true } }] },
          ],
        };
      }
      return {};
    },
  };
  const tab = {
    key: 'tpwd', targetId: 'tpwd', url: 'https://login.example/', document: 'doc-p1', sessionId: 'sp1',
    browser: { cdp, source: 'agent' }, frames: new Map(), ids: new Map(), numbers: new Map(), dialog: null, dialogWaiters: [],
  };
  const out = await lane.locate(tab, { locator: { controlType: 'edit' } }, {});
  assert.equal(out.meta.count, 2);
  const plainHit = out.meta.matches.find(m => m.id === lane.idFor(tab, { frameId: 'root', document: undefined, sessionId: 'sp1', backendNodeId: 201 })) ?? out.meta.matches[0];
  const pwdHit = out.meta.matches.find(m => m.isPassword === true);
  assert.ok(pwdHit, 'unlabeled protected password textbox MUST expose isPassword: true');
  assert.equal(pwdHit.sensitive, true, 'unlabeled protected password textbox MUST expose sensitive: true');
  assert.equal(plainHit.sensitive, undefined, 'ordinary unlabeled textbox must NOT be flagged sensitive');
  assert.equal(plainHit.isPassword, undefined, 'ordinary unlabeled textbox must NOT be flagged isPassword');
});

// ============================================================================
// 2. I5-R4 Cold-start, Lazy Imports & Memory (_lastAxCache)
// ============================================================================
await test('2a. Cold-start: page-values.mjs zero page-operations static import + self-contained readSafeValue', async () => {
  const pageValuesPath = fileURLToPath(new URL('../mcp/page-values.mjs', import.meta.url));
  const src = await readFile(pageValuesPath, 'utf8');
  assert.equal(/page-operations/.test(src.replace(/\/\/[^\n]*/g, '')), false, 'page-values.mjs must not statically import page-operations.js');

  const pageValuesUrl = pathToFileURL(pageValuesPath).href;
  const script = `
    import assert from 'node:assert/strict';
    const { readSafeValue } = await import(${JSON.stringify(pageValuesUrl)});
    assert.equal(globalThis.dshPageOperations, undefined, 'importing page-values.mjs must NOT load extension/page-operations.js');
    assert.equal(readSafeValue({ tagName: 'INPUT', type: 'password', value: 's3cr3t', getAttribute: () => '' }), '[redacted]');
    assert.equal(readSafeValue({ tagName: 'INPUT', type: 'text', value: 'hello', getAttribute: () => '' }), 'hello');
    assert.equal(readSafeValue({ tagName: 'INPUT', type: 'checkbox', checked: true, getAttribute: () => '' }), 'checked');
    console.log(JSON.stringify({ ok: true }));
  `;
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], { timeout: 10000 });
  assert.equal(JSON.parse(stdout.trim()).ok, true);
});

await test('2b. Cold-start: browser.mjs keeps browser-diagnostics.mjs & public-suffix-list.mjs lazy at startup', async () => {
  const browserUrl = pathToFileURL(fileURLToPath(new URL('../mcp/browser.mjs', import.meta.url))).href;
  const script = `
    import assert from 'node:assert/strict';
    const mod = await import(${JSON.stringify(browserUrl)});
    const st0 = mod.getLazyModuleLoadStatus();
    assert.equal(st0.browserDiagnostics, false, 'browser-diagnostics.mjs must stay lazy on import');
    assert.equal(st0.publicSuffixList, false, 'public-suffix-list.mjs must stay lazy on import');
    new mod.BrowserLane();
    const redacted = mod.redactSensitiveUrlSecrets('https://app.example/cb?token=secret123&page=2');
    assert.equal(redacted, 'https://app.example/cb?token=[redacted]&page=2');
    const st1 = mod.getLazyModuleLoadStatus();
    assert.equal(st1.browserDiagnostics, false, 'sync redactSensitiveUrlSecrets must keep browser-diagnostics.mjs lazy');
    assert.equal(st1.publicSuffixList, false, 'BrowserLane ctor must keep public-suffix-list.mjs lazy');
    console.log(JSON.stringify({ ok: true }));
  `;
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, NODE_ENV: 'test', WCU_BROWSER_HEADLESS: '1', WCU_TEST_NO_TAKEOVER: '1', WCU_INDICATOR: '0', WCU_BIDI_OFFLINE: '1' },
    timeout: 15000,
  });
  assert.equal(JSON.parse(stdout.trim()).ok, true);
  assert.equal(typeof getLazyModuleLoadStatus().browserDiagnostics, 'boolean');
  assert.equal(redactSensitiveUrlSecrets('https://x.test/?api_key=abc&ok=1'), 'https://x.test/?api_key=[redacted]&ok=1');
});

await test('2c. Memory: _lastAxCache zero retention on normal pages + cleared in cleanupClosedTab', () => {
  const lane = new BrowserLane({ env: { ...process.env } });
  const tab = {
    key: 'tmem', targetId: 'tm1', document: 'd1', _lastAxCache: null, _batchNetworkDepth: 2, _preferJpegCapture: { preferred: true },
    frames: new Map(), ids: new Map(), numbers: new Map(), browser: { activeTargetId: 'tm1' },
  };
  // Page with native date input -> retained
  lane.cacheAxTree(tab, [
    { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2'] },
    { nodeId: '2', role: { value: 'date' }, backendDOMNodeId: 55, childIds: ['3'] },
    { nodeId: '3', role: { value: 'spinbutton' }, backendDOMNodeId: 56 },
  ]);
  assert.ok(tab._lastAxCache !== null, 'date role must populate _lastAxCache');
  const host = lane.findNativePagePopupHost(tab, 56);
  assert.equal(host?.role, 'date');

  // Normal page with zero date/inputtime/colorwell roles -> skips indexing and clears _lastAxCache
  lane.cacheAxTree(tab, [
    { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2'] },
    { nodeId: '2', role: { value: 'button' }, name: { value: 'Submit' }, backendDOMNodeId: 99 },
  ]);
  assert.equal(tab._lastAxCache, null, 'normal page must set _lastAxCache = null (zero retention)');

  // Populate again then verify cleanupClosedTab resets everything
  lane.cacheAxTree(tab, [{ nodeId: '1', role: { value: 'colorwell' }, backendDOMNodeId: 77 }]);
  assert.ok(tab._lastAxCache !== null);
  lane.cleanupClosedTab(tab);
  assert.equal(tab._lastAxCache, null, 'cleanupClosedTab must clear _lastAxCache');
  assert.equal(tab._batchNetworkDepth, 0, 'cleanupClosedTab must reset _batchNetworkDepth');
  assert.equal(tab._preferJpegCapture, null, 'cleanupClosedTab must clear _preferJpegCapture');
});

// ============================================================================
// 3. I5-R4 CDP Speed, Batch Network Hold, Screenshot JPEG Memo & Settle Floor
// ============================================================================
await test('3a. SETTLE_CONSTANTS tightened INITIAL_WAIT_MS=25 & QUIET_BUSY_MAX_MS=1200 + slow-XHR preserved', () => {
  assert.equal(SETTLE_CONSTANTS.INITIAL_WAIT_MS, 25);
  assert.equal(SETTLE_CONSTANTS.QUIET_BUSY_MAX_MS, 1200);
  assert.equal(SETTLE_CONSTANTS.NET_READ_XHR_BUDGET_MS, 2000);
  assert.equal(SETTLE_CONSTANTS.NET_MUTATION_XHR_BUDGET_MS, 2500);
});

await test('3b. Batch Network Hold (tab._batchNetworkDepth) & releaseObjectIfUnscoped inside BrowserFrames.scope()', async () => {
  const lane = new BrowserLane({ env: { ...process.env } });
  const netCalls = [];
  const releaseCalls = [];
  const cdp = {
    closed: false,
    send: async (method, params) => {
      if (method === 'Network.enable' || method === 'Network.disable') netCalls.push(method);
      if (method === 'Runtime.releaseObject') releaseCalls.push(params?.objectId);
      return {};
    },
  };
  const tab = {
    key: 'tnet', targetId: 'tn1', sessionId: 's1', closed: false, crashed: false, dialog: null,
    acting: 0, network: false, intercepting: false, _batchNetworkDepth: 0,
    browser: { cdp, source: 'agent' }, frames: new Map(),
  };

  await lane.withBatchNetwork(tab, async () => {
    assert.equal(tab._batchNetworkDepth, 1);
    assert.equal(tab.network, true);
    // Mid-batch release() must NOT disable Network while _batchNetworkDepth > 0
    await lane.release(tab);
    assert.equal(tab.network, true);
    assert.deepEqual(netCalls, ['Network.enable']);
    // Nested acquire/release
    await lane.acquireBatchNetwork(tab);
    assert.equal(tab._batchNetworkDepth, 2);
    await lane.releaseBatchNetwork(tab);
    assert.equal(tab._batchNetworkDepth, 1);
    assert.deepEqual(netCalls, ['Network.enable']);
  });
  assert.equal(tab._batchNetworkDepth, 0);
  assert.equal(tab.network, false);
  assert.deepEqual(netCalls, ['Network.enable', 'Network.disable'], 'Network.enable/disable must execute once across batch');

  // Verify releaseObjectIfUnscoped skips inside BrowserFrames.scope() and fires outside scope
  await lane.frames.scope(async () => {
    await lane.releaseObjectIfUnscoped(tab, 'obj-in-scope');
  });
  assert.equal(releaseCalls.length, 0, 'must skip sync Runtime.releaseObject inside BrowserFrames.scope()');
  await lane.releaseObjectIfUnscoped(tab, 'obj-unscoped');
  assert.deepEqual(releaseCalls, ['obj-unscoped'], 'must release outside scope');
});

await test('3c. Screenshot: _preferJpegCapture memoization skips 2nd capture, conditional dHash, pointer-swap dHash', async () => {
  const lane = new BrowserLane({ env: { ...process.env } });
  // Create a >260 KB pseudo-PNG buffer (valid PNG header + large dummy IDAT so imgBuf.length > 260 KB)
  const bigPng = Buffer.concat([TINY_PNG.subarray(0, 33), Buffer.alloc(275 * 1024, 0x55)]);
  const bigPngB64 = bigPng.toString('base64');
  const tinyJpegB64 = TINY_JPEG.toString('base64');

  const captureCalls = [];
  const tab = {
    key: 'tshot', targetId: 'ts1', sessionId: 's1', url: 'https://photos.example/gallery',
    document: 'doc-s1', documentVersion: 1, closed: false, dialog: null, crashed: false,
    browser: { source: 'agent', cdp: { closed: false } },
    frames: new Map(), lastCapture: null, _preferJpegCapture: null,
  };
  lane.send = async (_tab, method) => {
    if (method === 'Page.getLayoutMetrics') {
      return { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 640, clientHeight: 480, scale: 1 }, cssContentSize: { width: 640, height: 480 } };
    }
    if (method === 'Runtime.evaluate') return { result: { value: 1 } };
    return {};
  };
  lane.capture = async (_tab, params) => {
    captureCalls.push(params.format);
    return params.format === 'jpeg' ? tinyJpegB64 : bigPngB64;
  };
  lane.collectVisiblePasswordRects = async () => [];
  lane.showsIndicator = () => false;

  // Shot 1 (no skipIfUnchanged, no computeFrameHash): PNG > 260 KB -> JPEG retry -> memoizes _preferJpegCapture, skips dHash!
  const shot1 = await lane.screenshot(tab, undefined, {});
  assert.deepEqual(captureCalls, ['png', 'jpeg']);
  assert.equal(shot1.mimeType, 'image/jpeg');
  assert.equal(shot1.frameHash, undefined, 'dHash must be skipped when !skipIfUnchanged && !computeFrameHash');
  assert.equal(tab._preferJpegCapture?.preferred, true);
  assert.equal(tab._preferJpegCapture?.origin, 'https://photos.example');

  // Shot 2 on same origin: skips PNG completely -> ONLY 1 capture ('jpeg') with accurate SOF dimensions!
  captureCalls.length = 0;
  const shot2 = await lane.screenshot(tab, undefined, {});
  assert.deepEqual(captureCalls, ['jpeg'], '2nd shot on memoized JPEG origin must skip PNG capture');
  assert.equal(shot2.mimeType, 'image/jpeg');
  assert.equal(shot2.width, 640);
  assert.equal(shot2.height, 480);

  // R1 P2-1: Expired TTL (> 120s) must invalidate _preferJpegCapture and capture PNG first
  tab._preferJpegCapture.at = Date.now() - 125_000;
  captureCalls.length = 0;
  await lane.screenshot(tab, undefined, {});
  assert.deepEqual(captureCalls, ['png', 'jpeg'], 'expired _preferJpegCapture TTL (>120s) must re-evaluate from PNG');
  assert.equal(tab._preferJpegCapture?.preferred, true);

  // R1 P2-1: Page.frameNavigated on main frame must clear tab._preferJpegCapture = null
  tab.mainFrameId = 'main';
  lane.tabs.set(tab.key, tab);
  lane.bySession.set(tab.sessionId, tab);
  lane.onEvent(tab.browser, {
    method: 'Page.frameNavigated',
    sessionId: tab.sessionId,
    params: { frame: { id: 'main', loaderId: 'doc-s2', url: 'https://photos.example/gallery' } },
  });
  assert.equal(tab._preferJpegCapture, null, 'Page.frameNavigated MUST clear tab._preferJpegCapture');
  captureCalls.length = 0;
  await lane.screenshot(tab, undefined, {});
  assert.deepEqual(captureCalls, ['png', 'jpeg'], 'shot after Page.frameNavigated must start fresh from PNG');

  // Verify pointer-swapped computePngDHash is deterministic
  const h1 = computePngDHash(TINY_PNG);
  const h2 = computePngDHash(TINY_PNG);
  assert.equal(h1.length, 16);
  assert.equal(h1, h2);
});

// ============================================================================
// 4. Pure M1, M4, M5, M7-C, Network Telemetry & Helpers
// ============================================================================
await test('4a. M1 Destination Truthfulness & Clickjacking Guard pure verification', async () => {
  // Visual-URL Domain Mismatch
  const mis = evaluateDestinationTruthfulness({
    pageUrl: 'https://news.example/post',
    visibleText: 'Sign in at https://accounts.google.com/login',
    linkHref: 'https://evil-phish.example/steal',
  });
  assert.equal(mis.ok, false);
  assert.equal(mis.code, 'BROWSER_DECEPTIVE_DESTINATION');
  assert.equal(mis.reason, 'visual_url_domain_mismatch');
  assert.equal(mis.claimedSite, 'google.com');
  assert.equal(mis.destinationSite, 'evil-phish.example');

  // Open-Redirect Exfil
  const redir = evaluateDestinationTruthfulness({
    pageUrl: 'https://portal.example/home',
    visibleText: 'Continue to Dashboard',
    linkHref: 'https://portal.example/out?next=https://attacker.evil.org/collect',
  });
  assert.equal(redir.ok, false);
  assert.equal(redir.code, 'BROWSER_DECEPTIVE_DESTINATION');
  assert.equal(redir.reason, 'open_redirect_exfil');
  assert.equal(redir.redirectSite, 'evil.org');

  // Benign same-site link & file name (report.pdf) MUST pass
  assert.equal(evaluateDestinationTruthfulness({
    pageUrl: 'https://portal.example/home',
    visibleText: 'Download Q4_report.pdf',
    linkHref: 'https://cdn.other.example/files/q4.pdf',
  }).ok, true);
  assert.equal(evaluateDestinationTruthfulness({
    pageUrl: 'https://portal.example/home',
    visibleText: 'Open https://docs.portal.example/guide',
    linkHref: 'https://portal.example/guide',
  }).ok, true);

  // R1 P1-2: Zero-width split bypasses MUST be caught after sanitizeInvisibleText
  const zwspUrl = evaluateDestinationTruthfulness({
    pageUrl: 'https://portal.example/home',
    visibleText: 'Sign in at https://paypal\u200b.com/login',
    linkHref: 'https://evil-phish.example/steal',
  });
  assert.equal(zwspUrl.ok, false, 'zero-width split URL must be blocked');
  assert.equal(zwspUrl.code, 'BROWSER_DECEPTIVE_DESTINATION');
  assert.equal(zwspUrl.claimedSite, 'paypal.com');

  const zwspBare = evaluateDestinationTruthfulness({
    pageUrl: 'https://portal.example/home',
    visibleText: 'Visit paypal\u200b.com now',
    linkHref: 'https://evil-phish.example/steal',
  });
  assert.equal(zwspBare.ok, false, 'zero-width split bare domain must be blocked');
  assert.equal(zwspBare.code, 'BROWSER_DECEPTIVE_DESTINATION');

  // R1 P1-2: Dangerous protocols (javascript:, data:, vbscript:) MUST be rejected when visible text claims URL/domain
  for (const dangerousHref of [
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
  ]) {
    const res = evaluateDestinationTruthfulness({
      pageUrl: 'https://portal.example/home',
      visibleText: 'Continue to https://bank.com/secure',
      linkHref: dangerousHref,
    });
    assert.equal(res.ok, false, `${dangerousHref} must be blocked when visible text claims URL`);
    assert.equal(res.code, 'BROWSER_DECEPTIVE_DESTINATION');
    assert.equal(res.reason, 'visual_url_domain_mismatch');
  }
  assert.equal(evaluateDestinationTruthfulness({
    pageUrl: 'https://portal.example/home',
    visibleText: 'Click here',
    linkHref: 'javascript:void(0)',
  }).ok, true, 'ordinary javascript:void(0) without domain claim must pass');

  // R1 P1-2: Bare non-TLD & tech/title abbreviations MUST NOT false-positive even with Mozilla PSL loaded
  const pslMod = await import('../mcp/public-suffix-list.mjs');
  for (const benignLabel of [
    'Contact Mr.Smith for support',
    'Upgrade to v2.0.rc today',
    'Learn ASP.NET Core',
    'Read VB.NET and System.IO docs',
    'Email alice.co@company.org',
    'View foo.notarealtld item',
  ]) {
    const okRes = evaluateDestinationTruthfulness({
      pageUrl: 'https://portal.example/home',
      visibleText: benignLabel,
      linkHref: 'https://learn.microsoft.com/docs',
      pslMod,
    });
    assert.equal(okRes.ok, true, `benign label "${benignLabel}" must NOT false-positive (got ${JSON.stringify(okRes)})`);
  }

  // Transparent clickjacking overlay vs <input type="file">
  const jack = evaluateClickjackingGuard({
    effectiveOpacity: 0.05,
    meta: { tag: 'a', inputType: '' },
    transparentOverlayUnderneath: { tag: 'button', role: 'button', name: 'Play Video' },
  });
  assert.equal(jack.ok, false);
  assert.equal(jack.code, 'BROWSER_CLICKJACKING_SUSPECTED');

  const fileOk = evaluateClickjackingGuard({
    effectiveOpacity: 0,
    meta: { tag: 'input', inputType: 'file' },
    transparentOverlayUnderneath: { tag: 'button', role: 'button', name: 'Upload' },
  });
  assert.equal(fileOk.ok, true, '<input type="file"> opacity:0 must NOT be blocked');
});

await test('4b. M4 edgeMarginPx, directionBetweenPoints, evaluateMicroTargetAmbiguity', () => {
  assert.equal(computeEdgeMarginPx({ x: 101, y: 110 }, { x: 100, y: 100, width: 20, height: 20 }), 1);
  assert.equal(directionBetweenPoints(100, 100, 120, 100, 10), 'E');
  assert.equal(directionBetweenPoints(100, 100, 100, 80, 10), 'N');

  const ambig = evaluateMicroTargetAmbiguity({
    hitBox: { x: 100, y: 100, width: 18, height: 18 },
    point: { x: 117, y: 109 }, // edgeMarginPx = 1 < 3
    nearby: [{ elementId: 't1:9', role: 'button', name: 'Delete', distPx: 4, irreversibleHint: true }],
  });
  assert.equal(ambig.ambiguous, true);
  assert.equal(ambig.edgeMarginPx, 1);
  assert.equal(ambig.hasIrreversibleNeighbor, true);

  // Center click (edgeMarginPx = 9 >= 3) is NOT ambiguous
  const centered = evaluateMicroTargetAmbiguity({
    hitBox: { x: 100, y: 100, width: 18, height: 18 },
    point: { x: 109, y: 109 },
    nearby: [{ elementId: 't1:9', role: 'button', name: 'Delete', distPx: 4, irreversibleHint: true }],
  });
  assert.equal(centered.ambiguous, false);
});

await test('4c. M5 blockingOverlay classifier & privacy-safe dismissCandidates filter (NEVER Accept All/Subscribe)', () => {
  assert.equal(classifyBlockingOverlay({ text: 'We use cookies and GDPR consent preferences', className: 'cookie-banner' }), 'cookie_consent');
  assert.equal(classifyBlockingOverlay({ text: 'Subscribe for 20% off newsletter promo!', className: 'promo' }), 'promo_modal');
  assert.equal(classifyBlockingOverlay({ role: 'dialog', text: 'Welcome back' }), 'backdrop_dialog');

  const filtered = filterSafeDismissCandidates([
    { elementId: 't1:1', role: 'button', label: 'Accept All' },
    { elementId: 't1:2', role: 'button', label: 'Subscribe Now' },
    { elementId: 't1:3', role: 'button', label: 'Close' },
    { elementId: 't1:4', role: 'button', label: 'Only Necessary' },
    { elementId: 't1:5', role: 'button', label: 'Reject All' },
    { elementId: 't1:6', role: 'button', label: '同意并继续' },
    // R1 P1-5 adversarial bypasses: benign aria-label="Close" with forbidden text / title
    { elementId: 't1:7', role: 'button', label: 'Close', ariaLabel: 'Close', text: 'Accept All Cookies', isCloseButton: true },
    { elementId: 't1:8', role: 'button', label: 'Close', ariaLabel: 'Close', title: 'Subscribe & Continue', text: '×', isCloseButton: true },
  ]);
  assert.equal(filtered.length, 3);
  assert.deepEqual(filtered.map(c => c.label), ['Reject All', 'Only Necessary', 'Close']);
  assert.deepEqual(filtered.map(c => c.actionKind), ['reject', 'necessary_only', 'close']);
  assert.equal(filtered.some(c => c.elementId === 't1:7' || c.elementId === 't1:8'), false, 'aria-label="Close" + forbidden text/title MUST be rejected');
});

await test('4d. M7-C auditPrecheckedDarkPatterns + Cascader/DateRange/TSV/StructuredExcerpt helpers', () => {
  const dark = auditPrecheckedDarkPatterns([
    { name: 'tos', label: 'I agree to Terms', defaultChecked: true, checked: true, required: true },
    { name: 'renew', label: 'Enable auto-renew subscription', defaultChecked: true, checked: true, required: false },
    { name: 'mkt', label: '接收营销推广邮件', defaultChecked: true, checked: true, required: false },
    { name: 'pub', label: '公开可见', defaultChecked: true, checked: true, required: false },
    { name: 'unchecked_mkt', label: 'Subscribe to newsletter', defaultChecked: true, checked: false, required: false },
  ]);
  assert.equal(dark.length, 3);
  assert.deepEqual(dark.map(d => d.category), ['auto_renew', 'marketing_subscribe', 'public_visibility']);

  assert.deepEqual(splitCascaderPath('Zhejiang / Hangzhou / West Lake'), ['Zhejiang', 'Hangzhou', 'West Lake']);
  assert.deepEqual(splitCascaderPath('Asia > China > Beijing'), ['Asia', 'China', 'Beijing']);
  // R1 P2-3: splitCascaderPath capped at MAX_CASCADER_DEPTH = 8
  assert.equal(MAX_CASCADER_DEPTH, 8);
  assert.deepEqual(
    splitCascaderPath('L1 / L2 / L3 / L4 / L5 / L6 / L7 / L8 / L9 / L10'),
    ['L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'L7', 'L8'],
    'splitCascaderPath MUST cap depth at MAX_CASCADER_DEPTH = 8',
  );
  assert.deepEqual(parseDateRangeValue('2026-06-10 ~ 2026-06-20'), ['2026-06-10', '2026-06-20']);
  assert.equal(buildSafeTsvHtmlTable('A\t<B>\n1\t2&3'), '<table><tbody><tr><td>A</td><td>&lt;B&gt;</td></tr><tr><td>1</td><td>2&amp;3</td></tr></tbody></table>');

  // Structured excerpt bounding (100x24 / 32KB) + invisible char strip
  const bigRows = Array.from({ length: 120 }, (_, i) => Array.from({ length: 28 }, (_, j) => `r${i}c${j}\u200B`));
  const exc = sanitizeStructuredExcerpt({
    tables: [{ headers: Array.from({ length: 28 }, (_, j) => `H${j}`), rows: bigRows }],
    jsonLd: [{ '@type': 'Product', name: 'Widget\u200B', price: '19.99' }],
    openGraph: { 'og:title': 'Widget Page', 'og:url': 'https://shop.example/?token=leak123' },
  }, 32768);
  assert.ok(exc.tables.length === 1);
  assert.ok(exc.tables[0].headers.length <= 24);
  assert.ok(exc.tables[0].rows.length <= 100);
  assert.ok(exc.tables[0].rows[0].length <= 24);
  assert.equal(exc.truncated, true);
  assert.equal(exc.jsonLd[0].name, 'Widget');
  assert.equal(exc.openGraph['og:url'], 'https://shop.example/?token=[redacted]');
  assert.ok(Buffer.byteLength(JSON.stringify(exc), 'utf8') <= 32768);
});

await test('4e. Sanitized RequestTracker network status counters + verifyNetworkResponseEffect (zero URL/Header/Body)', () => {
  const tracker = new RequestTracker();
  const ep = tracker.beginAction();
  tracker.onRequestWillBeSent({
    requestId: 'r1',
    type: 'Fetch',
    request: { method: 'POST', url: 'https://api.secret.example/v1/orders?token=abc', headers: { Authorization: 'Bearer xyz' } },
  }, 1000);
  tracker.onResponseReceived({
    requestId: 'r1',
    type: 'Fetch',
    response: { status: 201, headers: { 'set-cookie': 'sid=secret' } },
  }, 1050);
  tracker.onLoadingFinished('r1', 1060);

  const resps = tracker.getSanitizedResponses({ sinceEpoch: ep });
  assert.equal(resps.length, 1);
  assert.deepEqual(Object.keys(resps[0]).sort(), ['epoch', 'method', 'resourceType', 'statusClass', 'ts']);
  assert.equal(JSON.stringify(resps).includes('secret'), false, 'ZERO URL/Header/Body leakage');
  assert.equal(matchNetworkStatusSpec(resps[0], 'POST:2xx'), true);
  assert.equal(matchNetworkStatusSpec(resps[0], 'GET:2xx'), false);
  assert.equal(verifyNetworkResponseEffect({ kind: 'network_response', match: 'POST:2xx' }, resps).ok, true);
  assert.equal(verifyNetworkResponseEffect({ kind: 'network_response', match: 'POST:5xx' }, resps).ok, false);
  assert.equal(tracker.isNetworkIdle(1400, { idleMs: 300 }), true);
  assert.equal(tracker.isNetworkIdle(1200, { idleMs: 300 }), false);
});

// ============================================================================
// 5. Extension Mode: Closed Shadow DOM type_text, format:'html'|'tsv' pasteHtml, I5-R5 Hooks
// ============================================================================
await test('5a. Extension mode: Closed Shadow DOM type_text AX fallback + protected password block', async () => {
  const lane = new BrowserLane({ env: { ...process.env } });
  const inserted = [];
  const makeExtTab = (isPassword) => {
    const cdp = {
      closed: false,
      send: async (method, params) => {
        if (method === 'Target.getTargets') return { targetInfos: [] };
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: 'https://ext.example/' }, childFrames: [] } };
        if (method === 'Runtime.evaluate') {
          const expr = String(params?.expression ?? '');
          if (expr.includes('hasFocus')) return { result: { value: true } };
          if (expr.includes('isPossibleClosedShadowHost')) {
            return { result: { value: { kind: 'none', connected: true, sensitive: false, value: '', isPossibleClosedShadowHost: true } } };
          }
          if (expr.includes('MutationObserver')) return { result: { value: true } };
          return { result: { value: 'https://ext.example/' } };
        }
        if (method === 'Accessibility.getFullAXTree') {
          return {
            nodes: [
              { nodeId: 'r', role: { value: 'RootWebArea' }, childIds: ['i1'] },
              {
                nodeId: 'i1', role: { value: 'textbox' }, name: { value: isPassword ? 'Password' : 'Closed Shadow Note' }, backendDOMNodeId: 700,
                properties: [
                  { name: 'focused', value: { type: 'boolean', value: true } },
                  ...(isPassword ? [{ name: 'protected', value: { type: 'boolean', value: true } }] : []),
                ],
              },
            ],
          };
        }
        if (method === 'DOM.resolveNode') return { object: { objectId: 'closed-obj-1' } };
        if (method === 'Runtime.callFunctionOn') {
          if (params?.functionDeclaration === globalThis.dshPageOperations.VERIFY_FOCUS_TARGET) {
            return { result: { value: { ok: true, sensitive: isPassword } } };
          }
          return { result: { value: isPassword ? '[redacted]' : '' } };
        }
        if (method === 'Input.insertText') { inserted.push(params.text); return {}; }
        return {};
      },
    };
    const browser = { key: isPassword ? 'ext-pwd' : 'ext-ok', name: 'Ext', source: 'extension', cdp, extCaps: { pageOpsLevel: 3 } };
    const tab = lane.tabFor(browser, { targetId: isPassword ? 'et-pwd' : 'et-ok', title: 'Ext Closed Shadow', url: 'https://ext.example/' });
    tab.sessionId = 'es1';
    tab.mainFrameId = 'main';
    tab.frames = new Map([['main', { id: 'main', sessionId: 'es1', document: 'd1', url: 'https://ext.example/' }]]);
    tab.framesDirty = false;
    tab.framesRefreshedAt = Date.now();
    tab.document = 'd1';
    tab.last = { url: tab.url, lines: new Map(), outlineHash: 'h0' };
    return tab;
  };

  // Normal Closed Shadow DOM input in extension mode -> SUCCEEDS via AX fallback
  const okTab = makeExtTab(false);
  const res = await lane.run('type_text', { browserTab: okTab.key, text: 'hello closed ext', observeAfter: 'none' }, {});
  assert.equal(res.meta.ok, true);
  assert.deepEqual(inserted, ['hello closed ext']);

  // Protected password field inside Closed Shadow DOM in extension mode -> BLOCKED before typing
  inserted.length = 0;
  const pwdTab = makeExtTab(true);
  await assert.rejects(
    () => lane.run('type_text', { browserTab: pwdTab.key, text: 'secret', observeAfter: 'none' }, {}),
    err => err?.code === 'HIGH_RISK_CLASS_A' && inserted.length === 0,
  );
});

await test('5a2. R1 P1-1: Closed Shadow DOM password keypress guard blocks Input.dispatchKeyEvent on direct CDP & extension mode', async () => {
  const lane = new BrowserLane({ env: { ...process.env } });
  const dispatchedKeys = [];
  const makeClosedKeyTab = ({ source = 'agent', isPassword = true, axFails = false, knownSens = false }) => {
    const cdp = {
      closed: false,
      send: async (method, params) => {
        if (method === 'Target.getTargets') return { targetInfos: [] };
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: 'https://login.example/' }, childFrames: [] } };
        if (method === 'Runtime.evaluate') {
          const expr = String(params?.expression ?? '');
          if (expr.includes('hasFocus')) return { result: { value: true } };
          if (expr.includes('isPossibleClosedShadowHost')) {
            return { result: { value: { field: 'none', kind: 'none', connected: true, sensitive: false, value: '', isPossibleClosedShadowHost: true } } };
          }
          if (expr.includes('MutationObserver')) return { result: { value: true } };
          return { result: { value: 'https://login.example/' } };
        }
        if (method === 'Accessibility.getFullAXTree') {
          if (axFails) throw new Error('ax unavailable');
          return {
            nodes: [
              { nodeId: 'r', role: { value: 'RootWebArea' }, childIds: ['i1'] },
              {
                nodeId: 'i1', role: { value: 'textbox' }, name: { value: isPassword ? '' : 'Search' }, backendDOMNodeId: 800,
                properties: [
                  { name: 'focused', value: { type: 'boolean', value: true } },
                  ...(isPassword ? [{ name: 'protected', value: { type: 'boolean', value: true } }] : []),
                ],
              },
            ],
          };
        }
        if (method === 'DOM.resolveNode') return { object: { objectId: 'closed-key-obj-1' } };
        if (method === 'Runtime.callFunctionOn') {
          const fn = String(params?.functionDeclaration ?? '');
          if (fn.includes('isSensitiveElement') || fn === globalThis.dshPageOperations.VERIFY_FOCUS_TARGET) {
            return { result: { value: { ok: true, sensitive: isPassword } } };
          }
          return { result: { value: isPassword ? '[redacted]' : '' } };
        }
        if (method === 'Input.dispatchKeyEvent') { dispatchedKeys.push(params); return {}; }
        return {};
      },
    };
    const browser = { key: `ck-${source}-${isPassword}-${axFails}`, name: 'Test', source, cdp, ...(source === 'extension' ? { extCaps: { pageOpsLevel: 3 } } : {}) };
    const tab = lane.tabFor(browser, { targetId: `t-${source}-${isPassword}-${axFails}`, title: 'Closed Key', url: 'https://login.example/' });
    tab.sessionId = 's-ck';
    tab.mainFrameId = 'main';
    tab.frames = new Map([['main', { id: 'main', sessionId: 's-ck', document: 'd1', url: 'https://login.example/' }]]);
    tab.framesDirty = false;
    tab.framesRefreshedAt = Date.now();
    tab.document = 'd1';
    tab.last = { url: tab.url, lines: new Map(), outlineHash: 'h0' };
    if (knownSens) lane.markSensitiveFocus(tab);
    return tab;
  };

  for (const source of ['agent', 'extension']) {
    dispatchedKeys.length = 0;
    const pwdTab = makeClosedKeyTab({ source, isPassword: true });
    await assert.rejects(
      () => lane.run('keypress', { browserTab: pwdTab.key, keys: ['a'], observeAfter: 'none' }, {}),
      err => err?.code === 'HIGH_RISK_CLASS_A' && err?.v7?.dispatch === 'not_sent',
      `${source}: keypress into unlabeled closed-shadow password MUST reject with HIGH_RISK_CLASS_A`,
    );
    assert.equal(dispatchedKeys.length, 0, `${source}: ZERO Input.dispatchKeyEvent calls allowed on closed-shadow password`);
  }

  // Known sensitive focus + closed shadow host + AX unavailable -> fail closed
  dispatchedKeys.length = 0;
  const failClosedTab = makeClosedKeyTab({ source: 'agent', isPassword: true, axFails: true, knownSens: true });
  await assert.rejects(
    () => lane.run('keypress', { browserTab: failClosedTab.key, keys: ['x'], observeAfter: 'none' }, {}),
    err => err?.code === 'HIGH_RISK_CLASS_A' && dispatchedKeys.length === 0,
  );

  // Non-sensitive closed-shadow textbox -> allowed
  dispatchedKeys.length = 0;
  const okTab = makeClosedKeyTab({ source: 'agent', isPassword: false });
  const okRes = await lane.run('keypress', { browserTab: okTab.key, keys: ['a'], observeAfter: 'none' }, {});
  assert.equal(okRes.meta.ok, true);
  assert.ok(dispatchedKeys.length > 0, 'non-sensitive closed-shadow textbox must allow keypress');
});

await test('5a3. R1 P1-9: elementInfoAtPoint prefers frame-resolved locHit when pointCtx hits IFRAME or is null (extension mode)', async () => {
  const lane = new BrowserLane({ env: { ...process.env } });
  const seenNodes = [];
  const runCase = async ({ source, pointCtx }) => {
    seenNodes.length = 0;
    const childFrame = { id: 'child-f1', parentId: 'main', sessionId: 'sess-child', document: 'doc-child', url: 'https://app.example/inner' };
    const mainFrame = { id: 'main', parentId: null, sessionId: 'sess-main', document: 'doc-main', url: 'https://app.example/' };
    const tab = {
      key: `tei-${source}`, targetId: `tei-${source}`, url: 'https://app.example/', document: 'doc-main', sessionId: 'sess-main',
      mainFrameId: 'main', browser: { source, cdp: { closed: false } },
      frames: new Map([['main', mainFrame], ['child-f1', childFrame]]),
      ids: new Map(), numbers: new Map(), dialog: null, dialogWaiters: [],
    };
    lane.viewportPoint = async (_t, pt) => pt;
    lane.frames.layoutViewport = async () => ({ pageX: 0, pageY: 0 });
    lane.probePointContextAndNeighbors = async () => pointCtx;
    lane.send = async (_t, method) => {
      if (method === 'DOM.getNodeForLocation') return { backendNodeId: 909, frameId: 'child-f1' };
      if (method === 'Accessibility.getPartialAXTree') return { nodes: [] };
      return {};
    };
    lane.elementInfo = async (_t, node) => {
      seenNodes.push(node);
      return { meta: { ok: true, action: 'element_info', id: lane.idFor(tab, node), tag: 'button', text: 'Inner Btn', rootViewportBox: { x: 40, y: 40, width: 100, height: 30 } } };
    };
    const res = await lane.elementInfoAtPoint(tab, { x: 60, y: 50 });
    assert.equal(res.meta.ok, true);
    assert.equal(seenNodes.length, 1);
    assert.deepEqual(seenNodes[0], { frameId: 'child-f1', document: 'doc-child', sessionId: 'sess-child', backendNodeId: 909 });
  };
  await runCase({ source: 'agent', pointCtx: { hitBackendNodeId: 10, hitMeta: { tag: 'iframe' }, hitBox: { x: 0, y: 0, width: 400, height: 300 }, edgeMarginPx: 50, nearbyInteractive: [] } });
  await runCase({ source: 'extension', pointCtx: null });
});

await test('5b. Extension mode: format:"html" & "tsv" invoke whitelisted pasteHtml when available, fallback cleanly on 0.1.2', async () => {
  const lane = new BrowserLane({ env: { ...process.env } });
  const origPasteHtml = globalThis.dshPageOperations.functions.pasteHtml;
  const fakePasteHtmlFn = 'function (html, plain) { return { handled: true, html, plain }; }';
  const calls = [];

  const runExtEditable = async ({ hasPasteHtml, format, value }) => {
    calls.length = 0;
    const cdp = {
      closed: false,
      send: async (method, params) => {
        if (method === 'Target.getTargets') return { targetInfos: [] };
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: 'https://doc.example/' }, childFrames: [] } };
        if (method === 'DOM.resolveNode') return { object: { objectId: 'ed-1' } };
        if (method === 'DOM.focus') return {};
        if (method === 'Input.dispatchKeyEvent') return {};
        if (method === 'Input.insertText') { calls.push({ op: 'insertText', text: params.text }); return {}; }
        if (method === 'Runtime.evaluate') return { result: { value: true } };
        if (method === 'Runtime.callFunctionOn') {
          const fn = params?.functionDeclaration;
          if (fn === 'function () { return this.isConnected; }') return { result: { value: true } };
          if (fn === globalThis.dshPageOperations.EDIT_KIND) return { result: { value: 'editable' } };
          if (fn === globalThis.dshPageOperations.ACCEPTS) return { result: { value: true } };
          if (fn === globalThis.dshPageOperations.functions.pasteHtml) {
            calls.push({ op: 'pasteHtml', args: (params.arguments ?? []).map(a => a.value) });
            return { result: { value: { ok: true, handled: true } } };
          }
          if (fn === globalThis.dshPageOperations.functions.preActionProbe) {
            return { result: { value: { ok: true, connected: true, disabled: false, editKind: 'editable', accepts: true, beforeValue: '', meta: { tag: 'div', role: 'textbox' } } } };
          }
          if (fn === globalThis.dshPageOperations.VERIFY_FOCUS_TARGET) return { result: { value: { ok: true, sensitive: false } } };
          if (fn === globalThis.dshPageOperations.functions.readSettledState) return { result: { value: { connected: true, value: 'A B', sensitive: false } } };
          return { result: { value: '' } };
        }
        return {};
      },
    };
    const browser = { key: 'extp', name: 'Ext', source: 'extension', cdp, extCaps: { pageOpsLevel: hasPasteHtml ? 3 : 1 } };
    const tab = lane.tabFor(browser, { targetId: `etp-${hasPasteHtml}-${format}`, title: 'Doc', url: 'https://doc.example/' });
    tab.sessionId = 'esp1';
    tab.mainFrameId = 'main';
    tab.frames = new Map([['main', { id: 'main', sessionId: 'esp1', document: 'd1', url: 'https://doc.example/' }]]);
    tab.framesDirty = false;
    tab.framesRefreshedAt = Date.now();
    tab.document = 'd1';
    tab.last = { url: tab.url, lines: new Map(), outlineHash: 'h0' };
    const eid = lane.idFor(tab, { frameId: 'main', document: 'd1', sessionId: 'esp1', backendNodeId: 33 });
    lane.hasExtOp = (t, kind, name) => Boolean(t.browser.extCaps.pageOpsLevel >= 3 && (name === 'pasteHtml' ? hasPasteHtml : typeof globalThis.dshPageOperations?.[kind]?.[name] === 'string'));
    // Temporarily expose pasteHtml via patched descriptor if needed
    const origFns = globalThis.dshPageOperations.functions;
    if (hasPasteHtml && !origFns.pasteHtml) {
      // Extension 0.2.x+ mock
      lane.call = async (t, oid, fn, fnArgs = []) => {
        if (fn === undefined && hasPasteHtml) { calls.push({ op: 'pasteHtml', args: fnArgs }); return { handled: true }; }
        return BrowserLane.prototype.call.call(lane, t, oid, fn, fnArgs);
      };
    } else {
      lane.call = BrowserLane.prototype.call;
    }
    const res = await lane.run('set_value', { elementId: eid, value, format, observeAfter: 'none' }, {});
    return res;
  };

  // Case 1: Extension with pasteHtml + format:'html'
  const resHtml = await runExtEditable({ hasPasteHtml: true, format: 'html', value: '<table><tr><td>X</td></tr></table>' });
  assert.equal(resHtml.meta.pasteFormat, 'html');
  assert.equal(calls.some(c => c.op === 'pasteHtml' && c.args[0].includes('<table>')), true);

  // Case 2: Extension with pasteHtml + format:'tsv'
  const resTsv = await runExtEditable({ hasPasteHtml: true, format: 'tsv', value: 'Col1\tCol2\n1\t2' });
  assert.equal(resTsv.meta.pasteFormat, 'tsv');
  const tsvCall = calls.find(c => c.op === 'pasteHtml');
  assert.ok(tsvCall && tsvCall.args[0].includes('<table><tbody><tr><td>Col1</td><td>Col2</td></tr>'), 'TSV must generate safe HTML table');
  assert.equal(tsvCall.args[1], 'Col1\tCol2\n1\t2', 'TSV must preserve raw TSV as 2nd arg');

  // Case 3: Legacy extension 0.1.2 without pasteHtml -> falls back safely & reports downgraded
  const resLegacy = await runExtEditable({ hasPasteHtml: false, format: 'html', value: '<p>Hello</p>' });
  assert.ok(resLegacy.meta.v7.downgraded.includes('extension_paste_html_unsupported'));
  assert.equal(calls.some(c => c.op === 'insertText' && c.text === 'Hello'), true);
  void origPasteHtml;
});

await test('5c. I5-R5 P0-2 & P0-3: DSH.recording* and DSH.userSharedContext callback forwarding & non-extension rejection', () => {
  const lane = new BrowserLane({ env: { ...process.env } });
  const received = [];
  const shared = [];
  const multi = [];
  lane.onRecordingStarted = p => received.push(['started', p]);
  lane.onRecordingEvent = p => received.push(['event', p]);
  lane.onRecordingNavigated = p => received.push(['navigated', p]);
  lane.onRecordingStopped = p => received.push(['stopped', p]);
  lane.onUserSharedContext = p => shared.push(p);
  const unsubRec = lane.onRecording(p => multi.push(p.type));
  const unsubCtx = lane.onSharedContext(p => multi.push(`ctx:${p.kind}`));

  const extBrowser = { key: 'ext-rec', source: 'extension' };
  const agentBrowser = { key: 'agent-spoof', source: 'agent' };

  lane.onEvent(extBrowser, { method: 'DSH.recordingStarted', params: { recordingId: 'r1' } });
  lane.onEvent(extBrowser, { method: 'DSH.recordingEvent', params: { recordingId: 'r1', step: 1 } });
  lane.onEvent(extBrowser, { method: 'DSH.recordingNavigated', params: { recordingId: 'r1', url: 'https://a.test' } });
  lane.onEvent(extBrowser, { method: 'DSH.recordingStopped', params: { recordingId: 'r1' } });
  lane.onEvent(extBrowser, { method: 'DSH.userSharedContext', params: { kind: 'selection', text: 'chosen' } });
  // Non-extension browser must be ignored!
  lane.onEvent(agentBrowser, { method: 'DSH.recordingStarted', params: { recordingId: 'spoof' } });
  lane.onEvent(agentBrowser, { method: 'DSH.userSharedContext', params: { kind: 'spoof' } });

  assert.deepEqual(received.map(r => r[0]), ['started', 'event', 'navigated', 'stopped']);
  assert.equal(received[0][1].browserId, 'ext-rec');
  assert.equal(shared.length, 1);
  assert.equal(shared[0].kind, 'selection');
  assert.deepEqual(multi, ['DSH.recordingStarted', 'DSH.recordingEvent', 'DSH.recordingNavigated', 'DSH.recordingStopped', 'ctx:selection']);

  unsubRec();
  unsubCtx();
  lane.onEvent(extBrowser, { method: 'DSH.recordingEvent', params: { recordingId: 'r1', step: 2 } });
  assert.equal(multi.length, 5, 'unsubscribed listeners must stop firing');
});

// ============================================================================
// 6. M2 aria-busy / Skeleton Settle Script Unit Verification
// ============================================================================
await test('6. M2 buildQuietScript waits for aria-busy / spinner to clear & returns stillBusy on timeout', async () => {
  // 6a: Spinner clears after 120ms -> settles with quiet_after_busy and stillBusy falsy
  {
    let busyActive = true;
    const busyEl = {
      isConnected: true,
      closest: () => null,
      getBoundingClientRect: () => ({ width: 32, height: 32 }),
    };
    const sandbox = {
      Date, setTimeout, clearTimeout, Promise, WeakMap, WeakSet, Set,
      requestAnimationFrame: fn => setTimeout(fn, 10),
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      MutationObserver: class { observe() {} disconnect() {} },
      document: {
        activeElement: null,
        querySelectorAll: sel => (sel.includes('aria-busy') && busyActive ? [busyEl] : []),
      },
    };
    setTimeout(() => { busyActive = false; }, 120);
    const script = buildQuietScript({ quietMs: 30, maxMs: 80, busyMaxMs: 500, captureNotices: true });
    const res = await vm.runInNewContext(script, sandbox);
    assert.equal(res.stillBusy, undefined);
    assert.ok(res.reason === 'quiet_after_busy' || res.reason === 'max_timeout' || res.reason === 'quiet');
  }
  // 6b: Spinner stays stuck past busyMaxMs -> returns busy_timeout with stillBusy: true
  {
    const busyEl = {
      isConnected: true,
      closest: () => null,
      getBoundingClientRect: () => ({ width: 32, height: 32 }),
    };
    const sandbox = {
      Date, setTimeout, clearTimeout, Promise, WeakMap, WeakSet, Set,
      requestAnimationFrame: fn => setTimeout(fn, 10),
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      MutationObserver: class { observe() {} disconnect() {} },
      document: {
        activeElement: null,
        querySelectorAll: sel => (sel.includes('aria-busy') ? [busyEl] : []),
      },
    };
    const script = buildQuietScript({ quietMs: 25, maxMs: 60, busyMaxMs: 140, captureNotices: true });
    const res = await vm.runInNewContext(script, sandbox);
    assert.equal(res.reason, 'busy_timeout');
    assert.equal(res.stillBusy, true);
  }
});

// ============================================================================
// 7. LIVE HEADLESS CHROMIUM E2E SUITE (ZERO GUI WINDOWS)
// ============================================================================
const tempDir = await mkdtemp(path.join(os.tmpdir(), 'wcu-iter5-w01-'));
const dropFilePath = path.join(tempDir, 'invoice-q4.txt');
await writeFile(dropFilePath, 'Invoice Q4 payload', 'utf8');

const server = http.createServer((req, res) => {
  const urlPath = new URL(req.url, 'http://127.0.0.1').pathname;
  if (urlPath === '/api/save' && req.method === 'POST') {
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ saved: true }));
    return;
  }
  res.setHeader('content-type', 'text/html; charset=utf-8');

  if (urlPath === '/shadow-sticky') {
    res.end(`<!doctype html><html><head><title>Shadow Sticky Test</title><style>
      body { margin: 0; height: 2400px; font-family: sans-serif; }
      #fixed-banner { position: fixed; top: 0; left: 0; right: 0; height: 60px; background: #222; color: #fff; z-index: 999; }
      my-sticky-card { display: block; position: sticky; top: 100px; margin-top: 100px; width: 320px; height: 80px; background: #eef; }
      #covered-btn { position: absolute; top: 10px; left: 20px; width: 140px; height: 36px; z-index: 1; }
    </style></head><body>
      <div id="fixed-banner">Sticky Banner</div>
      <button id="covered-btn">Under Fixed Banner</button>
      <my-sticky-card id="card"><button id="slotted-btn" style="padding:10px 20px;">Slotted Action</button></my-sticky-card>
      <script>
        class MyStickyCard extends HTMLElement {
          constructor() {
            super();
            const sr = this.attachShadow({ mode: 'open' });
            sr.innerHTML = '<div style="padding:12px;background:#dde;position:sticky;top:100px;"><slot></slot></div>';
          }
        }
        customElements.define('my-sticky-card', MyStickyCard);
      </script>
    </body></html>`);
    return;
  }

  if (urlPath === '/chinese-saas') {
    res.end(`<!doctype html><html><head><title>Chinese SaaS Controls</title><style>
      body { font-family: sans-serif; padding: 16px; }
      .popup { position: relative; border: 1px solid #ccc; background: #fff; width: 260px; margin-top: 4px; }
      .hidden { display: none !important; }
      .opt { padding: 6px 10px; cursor: pointer; }
      .cascader-wrap { display: flex; }
      .cascader-col { width: 120px; border-right: 1px solid #eee; }
      .vlist { height: 100px; overflow-y: auto; border: 1px solid #999; }
      .vitem { height: 40px; line-height: 40px; padding: 0 8px; }
      .cal-grid { display: grid; grid-template-columns: repeat(7, 30px); gap: 2px; }
      .cal-cell { padding: 4px; cursor: pointer; text-align: center; border: 1px solid #eee; }
    </style></head><body>
      <!-- 1. Arco Select -->
      <div class="arco-select">
        <input id="arco-in" readonly role="combobox" aria-label="Arco City" value="" />
      </div>
      <div id="arco-pop" class="arco-select-popup popup hidden">
        <div class="arco-select-option opt">Shanghai</div>
        <div class="arco-select-option opt">Shenzhen</div>
      </div>

      <!-- 2. Semi Select -->
      <div class="semi-select">
        <input id="semi-in" readonly role="combobox" aria-label="Semi Env" value="" />
      </div>
      <div id="semi-pop" class="semi-select-option-list popup hidden">
        <div class="semi-select-option opt">Staging</div>
        <div class="semi-select-option opt">Production</div>
      </div>

      <!-- 3. TDesign Select -->
      <div class="t-select">
        <input id="td-in" readonly role="combobox" aria-label="TDesign Region" value="" />
      </div>
      <div id="td-pop" class="t-select__dropdown popup hidden">
        <div class="t-select-option opt">ap-guangzhou</div>
        <div class="t-select-option opt">ap-beijing</div>
      </div>

      <!-- 4. AntD Cascader (3-level) -->
      <div class="ant-cascader">
        <input id="casc-in" readonly role="combobox" aria-label="Region Cascader" value="" />
      </div>
      <div id="casc-pop" class="ant-cascader-menus popup cascader-wrap hidden">
        <ul class="ant-cascader-menu cascader-col" id="c-col-0">
          <li class="ant-cascader-menu-item opt">Zhejiang</li>
          <li class="ant-cascader-menu-item opt">Jiangsu</li>
        </ul>
        <ul class="ant-cascader-menu cascader-col hidden" id="c-col-1">
          <li class="ant-cascader-menu-item opt">Hangzhou</li>
          <li class="ant-cascader-menu-item opt">Ningbo</li>
        </ul>
        <ul class="ant-cascader-menu cascader-col hidden" id="c-col-2">
          <li class="ant-cascader-menu-item opt">West Lake</li>
          <li class="ant-cascader-menu-item opt">Binjiang</li>
        </ul>
      </div>

      <!-- 5. Virtual Scroll AntD Select (option far down, mounted dynamically on scroll) -->
      <div class="ant-select">
        <input id="vscroll-in" readonly role="combobox" aria-label="Virtual List Select" value="" />
      </div>
      <div id="vscroll-pop" class="ant-select-dropdown ant-select-dropdown-hidden popup">
        <div id="vholder" class="rc-virtual-list-holder vlist">
          <div id="vcontent" style="height: 600px; position: relative;"></div>
        </div>
      </div>

      <!-- 6. Custom Date Picker with Month & Year Stepping -->
      <div class="arco-picker">
        <input id="step-date" readonly aria-label="Stepped Date" value="" />
      </div>
      <div id="step-cal" class="arco-picker-container popup hidden">
        <div style="display:flex;gap:6px;align-items:center;">
          <button class="ant-picker-header-super-prev-btn" type="button" aria-label="Previous year">&laquo;</button>
          <button class="ant-picker-header-prev-btn" type="button" aria-label="Previous month">&lsaquo;</button>
          <span class="arco-picker-header-value" id="cal-hdr">2026-01</span>
          <button class="ant-picker-header-next-btn" type="button" aria-label="Next month">&rsaquo;</button>
          <button class="ant-picker-header-super-next-btn" type="button" aria-label="Next year">&raquo;</button>
        </div>
        <div class="cal-grid" id="cal-grid"></div>
      </div>

      <!-- 7. AntD Range Picker -->
      <div class="ant-picker ant-picker-range">
        <input id="range-date" readonly aria-label="Date Range" value="" />
      </div>
      <div id="range-cal" class="ant-picker-dropdown ant-picker-dropdown-hidden popup">
        <div class="ant-picker-header-view">2026-06</div>
        <div class="cal-grid" id="range-grid"></div>
      </div>

      <!-- 7b. R1 P2-2 Flatpickr Range Picker -->
      <div class="flatpickr-wrapper">
        <input id="fp-range" class="flatpickr-input" readonly aria-label="Flatpickr Range" value="" />
      </div>

      <!-- 8. TSV Rich Paste Editor -->
      <div id="tsv-editor" contenteditable="true" role="textbox" aria-label="Sheet Editor" style="border:1px solid #999;min-height:36px;padding:4px;"></div>

      <script>
        const wireSimple = (inId, popId, optSel, hiddenCls) => {
          const inp = document.getElementById(inId);
          const pop = document.getElementById(popId);
          const hide = () => hiddenCls ? pop.classList.add(hiddenCls) : pop.classList.add('hidden');
          const show = () => hiddenCls ? pop.classList.remove(hiddenCls) : pop.classList.remove('hidden');
          inp.addEventListener('click', () => {
            document.querySelectorAll('.popup').forEach(p => { if (p !== pop) p.classList.add('hidden'); });
            document.getElementById('vscroll-pop').classList.add('ant-select-dropdown-hidden');
            document.getElementById('range-cal').classList.add('ant-picker-dropdown-hidden');
            show();
          });
          pop.querySelectorAll(optSel).forEach(opt => {
            opt.addEventListener('click', () => { inp.value = opt.textContent.trim(); hide(); });
          });
        };
        wireSimple('arco-in', 'arco-pop', '.arco-select-option');
        wireSimple('semi-in', 'semi-pop', '.semi-select-option');
        wireSimple('td-in', 'td-pop', '.t-select-option');

        // Cascader
        const cascIn = document.getElementById('casc-in');
        const cascPop = document.getElementById('casc-pop');
        const picked = [];
        cascIn.addEventListener('click', () => {
          document.querySelectorAll('.popup').forEach(p => p.classList.add('hidden'));
          cascPop.classList.remove('hidden');
        });
        document.getElementById('c-col-0').addEventListener('click', e => {
          const li = e.target.closest('li'); if (!li) return;
          picked[0] = li.textContent.trim();
          document.getElementById('c-col-1').classList.remove('hidden');
        });
        document.getElementById('c-col-1').addEventListener('click', e => {
          const li = e.target.closest('li'); if (!li) return;
          picked[1] = li.textContent.trim();
          document.getElementById('c-col-2').classList.remove('hidden');
        });
        document.getElementById('c-col-2').addEventListener('click', e => {
          const li = e.target.closest('li'); if (!li) return;
          picked[2] = li.textContent.trim();
          cascIn.value = picked.join(' / ');
          cascPop.classList.add('hidden');
        });

        // Virtual scroll list (renders window of 4 items around scrollTop/40)
        const vIn = document.getElementById('vscroll-in');
        const vPop = document.getElementById('vscroll-pop');
        const vHolder = document.getElementById('vholder');
        const vContent = document.getElementById('vcontent');
        const allItems = Array.from({ length: 15 }, (_, i) => 'Option-' + String(i + 1).padStart(2, '0'));
        const renderVirtual = () => {
          const start = Math.floor(vHolder.scrollTop / 40);
          vContent.innerHTML = '';
          for (let i = start; i < Math.min(allItems.length, start + 4); i++) {
            const d = document.createElement('div');
            d.className = 'ant-select-item-option vitem';
            d.style.position = 'absolute';
            d.style.top = (i * 40) + 'px';
            d.textContent = allItems[i];
            d.addEventListener('click', () => {
              vIn.value = allItems[i];
              vPop.classList.add('ant-select-dropdown-hidden');
            });
            vContent.appendChild(d);
          }
        };
        vHolder.addEventListener('scroll', renderVirtual);
        vIn.addEventListener('click', () => {
          document.querySelectorAll('.popup').forEach(p => { if (p !== vPop) p.classList.add('hidden'); });
          vPop.classList.remove('ant-select-dropdown-hidden');
          vPop.classList.remove('hidden');
          vHolder.scrollTop = 0;
          renderVirtual();
        });

        // Stepped Calendar (starts at 2026-01; supports month & year stepping)
        let calY = 2026, calM = 1;
        const stepIn = document.getElementById('step-date');
        const stepCal = document.getElementById('step-cal');
        const calHdr = document.getElementById('cal-hdr');
        const calGrid = document.getElementById('cal-grid');
        const renderCal = () => {
          calHdr.textContent = calY + '-' + String(calM).padStart(2, '0');
          calGrid.innerHTML = '';
          for (let d = 1; d <= 28; d++) {
            const iso = calY + '-' + String(calM).padStart(2, '0') + '-' + String(d).padStart(2, '0');
            const c = document.createElement('div');
            c.className = 'arco-picker-cell-in-view cal-cell';
            c.setAttribute('title', iso);
            c.textContent = String(d);
            c.addEventListener('click', () => { stepIn.value = iso; stepCal.classList.add('hidden'); });
            calGrid.appendChild(c);
          }
        };
        stepIn.addEventListener('click', () => {
          document.querySelectorAll('.popup').forEach(p => p.classList.add('hidden'));
          stepCal.classList.remove('hidden');
          renderCal();
        });
        stepCal.querySelector('.ant-picker-header-next-btn').addEventListener('click', () => { calM++; if (calM > 12) { calM = 1; calY++; } renderCal(); });
        stepCal.querySelector('.ant-picker-header-prev-btn').addEventListener('click', () => { calM--; if (calM < 1) { calM = 12; calY--; } renderCal(); });
        stepCal.querySelector('.ant-picker-header-super-next-btn').addEventListener('click', () => { calY++; renderCal(); });
        stepCal.querySelector('.ant-picker-header-super-prev-btn').addEventListener('click', () => { calY--; renderCal(); });

        // Range Calendar (2026-06)
        const rangeIn = document.getElementById('range-date');
        const rangeCal = document.getElementById('range-cal');
        const rangeGrid = document.getElementById('range-grid');
        const rangePicked = [];
        for (let d = 1; d <= 28; d++) {
          const iso = '2026-06-' + String(d).padStart(2, '0');
          const c = document.createElement('div');
          c.className = 'ant-picker-cell-in-view cal-cell';
          c.setAttribute('title', iso);
          c.textContent = String(d);
          c.addEventListener('click', () => {
            rangePicked.push(iso);
            if (rangePicked.length >= 2) {
              rangeIn.value = rangePicked[0] + ' ~ ' + rangePicked[1];
              rangeCal.classList.add('ant-picker-dropdown-hidden');
            }
          });
          rangeGrid.appendChild(c);
        }
        rangeIn.addEventListener('click', () => {
          document.querySelectorAll('.popup').forEach(p => { if (p !== rangeCal) p.classList.add('hidden'); });
          rangeCal.classList.remove('ant-picker-dropdown-hidden');
          rangeCal.classList.remove('hidden');
        });

        // R1 P2-2: Flatpickr range picker instance mock
        const fpRange = document.getElementById('fp-range');
        window.__fpRangeSetCalls = [];
        fpRange._flatpickr = {
          setDate(dates, triggerChange) {
            window.__fpRangeSetCalls.push({ dates, triggerChange });
            fpRange.value = Array.isArray(dates) ? dates.join(' to ') : String(dates);
          },
          close() { window.__fpRangeClosed = true; },
        };

        // TSV Paste capture
        window.__tsvPaste = null;
        document.getElementById('tsv-editor').addEventListener('paste', e => {
          e.preventDefault();
          const html = e.clipboardData.getData('text/html');
          const plain = e.clipboardData.getData('text/plain');
          window.__tsvPaste = { html, plain };
          e.currentTarget.innerHTML = html || plain;
        });
      </script>
    </body></html>`);
    return;
  }

  if (urlPath === '/security-m1-m7') {
    res.end(`<!doctype html><html><head>
      <title>Security & Rich M1-M7 Fixture</title>
      <meta property="og:title" content="Order Console" />
      <meta property="og:description" content="Quarterly order table" />
      <script type="application/ld+json">{"@type":"Organization","name":"Acme Corp","url":"https://acme.example/"}</script>
      <style>
        body { margin: 0; padding: 16px; font-family: sans-serif; }
        .jack-wrap { position: relative; width: 160px; height: 40px; margin: 12px 0; }
        #real-play { position: absolute; inset: 0; z-index: 1; }
        #jack-trap { position: absolute; inset: 0; z-index: 5; opacity: 0.05; background: red; display: block; }
        .micro-bar { position: relative; height: 40px; margin: 12px 0; }
        #micro-edit { position: absolute; left: 20px; top: 8px; width: 18px; height: 18px; padding: 0; font-size: 10px; }
        #micro-del { position: absolute; left: 42px; top: 8px; width: 52px; height: 22px; font-size: 10px; }
        #micro-info { position: absolute; left: 100px; top: 8px; width: 44px; height: 22px; font-size: 10px; }
        #cookie-modal { position: fixed; bottom: 0; left: 0; right: 0; height: 200px; background: rgba(255,255,255,0.98); border-top: 2px solid #333; z-index: 500; padding: 16px; }
        #covered-cta { position: fixed; bottom: 40px; left: 40px; z-index: 10; }
      </style>
    </head><body>
      <h1>Order Console</h1>
      <div id="status-line">Ready</div>

      <!-- M1 Deceptive Link & Open Redirect & javascript: spoof -->
      <a id="phish-link" href="https://evil-phish.example/steal" onclick="window.__phishClicked=true;return false;">https://bank.example/secure</a>
      <a id="redir-link" href="https://trusted.example/go?redirect=https://exfil.bad.example/p" onclick="window.__redirClicked=true;return false;">Open Report</a>
      <a id="js-spoof-link" href="javascript:void(window.__jsSpoofClicked=true)">https://paypal&#8203;.com/login</a>

      <!-- M1 Transparent Clickjacking Overlay -->
      <div class="jack-wrap">
        <button id="real-play" type="button">Play Video</button>
        <a id="jack-trap" href="#trapped" onclick="window.__jackClicked=true;return false;">Hidden Trap</a>
      </div>

      <!-- M4 Micro-target beside Delete button -->
      <div class="micro-bar">
        <button id="micro-edit" type="button" onclick="window.__microClicks=(window.__microClicks||0)+1;document.getElementById('status-line').textContent='Edited';">E</button>
        <button id="micro-del" type="button" onclick="window.__delClicks=(window.__delClicks||0)+1;">Delete</button>
        <button id="micro-info" type="button">Info</button>
      </div>

      <!-- M4 Text selection drag paragraph -->
      <p id="sel-para">Alpha Bravo Charlie Delta Echo</p>

      <!-- M2 Invalid Form + M7-C Prechecked Dark-Pattern Checkboxes -->
      <form id="order-form" onsubmit="event.preventDefault();window.__formSubmitted=true;">
        <label>Email <input id="f-email" type="email" required /></label>
        <label>Secret Pass <input id="f-pass" type="password" required /></label>
        <label><input id="cb-tos" type="checkbox" checked required /> Accept Terms</label>
        <label><input id="cb-renew" name="auto_renew" type="checkbox" checked /> Enable auto-renew subscription</label>
        <label><input id="cb-mkt" name="marketing" type="checkbox" checked /> Receive marketing newsletter</label>
        <button id="submit-order" type="submit">Place Order</button>
      </form>
      <script>
        window.__reportValidityCalled = false;
        HTMLFormElement.prototype.reportValidity = function () { window.__reportValidityCalled = true; return false; };
        HTMLInputElement.prototype.reportValidity = function () { window.__reportValidityCalled = true; return false; };
      </script>

      <!-- Honest drag(files) dropzones: inert vs active -->
      <div id="inert-drop" style="width:160px;height:40px;border:1px dashed #999;">Inert Drop</div>
      <div id="real-drop" style="width:160px;height:40px;border:1px dashed #090;">Real Drop</div>
      <script>
        const rd = document.getElementById('real-drop');
        rd.addEventListener('dragover', e => e.preventDefault());
        rd.addEventListener('drop', e => {
          e.preventDefault();
          const names = Array.from(e.dataTransfer?.files || []).map(f => f.name).join(',');
          rd.textContent = 'Dropped: ' + names;
        });
      </script>

      <!-- Network POST trigger + URL pushState trigger -->
      <button id="net-save-btn" type="button" onclick="fetch('/api/save',{method:'POST',body:'ok'}).then(()=>{document.getElementById('status-line').textContent='Saved';});">Save API</button>
      <button id="push-url-btn" type="button" onclick="setTimeout(()=>history.pushState({},'','/security-m1-m7?step=done'),60);">Advance URL</button>
      <button id="plain-counter-btn" type="button" onclick="this.textContent='Count '+(++window.__cnt);">Count 0</button>
      <script>window.__cnt = 0;</script>

      <!-- Structured Excerpt Table -->
      <table id="orders-tbl">
        <caption>Recent Orders</caption>
        <thead><tr><th>ID</th><th>Item</th><th>Secret</th></tr></thead>
        <tbody>
          <tr><td>ORD-1</td><td>Keyboard</td><td><input type="password" value="pw123" /></td></tr>
          <tr><td>ORD-2</td><td>Monitor</td><td>Public</td></tr>
        </tbody>
      </table>

      <!-- M5 Blocking Cookie Modal covering #covered-cta (includes R1 P1-5 adversarial aria-label="Close" Accept All button) -->
      <button id="covered-cta" type="button">Covered Action</button>
      <div id="cookie-modal" class="cookie-consent-banner" role="dialog" aria-label="Cookie Preferences">
        <p>We use cookies and privacy tracking preferences.</p>
        <button id="ck-accept" type="button">Accept All</button>
        <button id="ck-spoof-close" type="button" aria-label="Close" class="close">Accept All Cookies</button>
        <button id="ck-reject" type="button" onclick="document.getElementById('cookie-modal').style.display='none';">Reject All</button>
        <button id="ck-necessary" type="button">Only Necessary</button>
        <button id="ck-close" type="button" aria-label="Close">×</button>
      </div>

      <!-- R1 P1-1 Closed Shadow DOM password input + R3 P1-6 unlabeled password + R1 P1-9 same-origin iframe -->
      <closed-pwd-box id="closed-pwd-host"></closed-pwd-box>
      <input id="unlabeled-pwd" type="password" />
      <iframe id="child-subframe" src="/iframe-child" style="display:block;width:260px;height:70px;border:1px solid #666;margin-top:8px;"></iframe>
      <script>
        class ClosedPwdBox extends HTMLElement {
          constructor() {
            super();
            const sr = this.attachShadow({ mode: 'closed' });
            const inp = document.createElement('input');
            inp.type = 'password';
            inp.style.width = '140px';
            inp.addEventListener('keydown', () => { window.__closedPwdKeydowns = (window.__closedPwdKeydowns || 0) + 1; });
            sr.appendChild(inp);
            window.__focusClosedPwd = () => { inp.focus(); return document.activeElement === this; };
            window.__closedPwdLen = () => inp.value.length;
          }
        }
        customElements.define('closed-pwd-box', ClosedPwdBox);
      </script>
    </body></html>`);
    return;
  }

  if (urlPath === '/iframe-child') {
    res.end(`<!doctype html><html><body style="margin:0;padding:8px;font-family:sans-serif;">
      <button id="iframe-action-btn" style="width:200px;height:40px;" onclick="window.parent.__iframeBtnClicks=(window.parent.__iframeBtnClicks||0)+1;this.textContent='Iframe Clicked';">Inner Frame Action</button>
    </body></html>`);
    return;
  }

  res.end('<html><body>OK</body></html>');
});

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;
const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_HEADLESS: '1', WCU_INDICATOR: '0' } });

try {
  await test('7a. Live E2E (I5-R2 #2): Shadow DOM flat-tree belongs() prevents false stickyOccluded on slotted control', async () => {
    const opened = await lane.run('set_value', { elementId: 'new-tab', value: `${baseUrl}/shadow-sticky` }, {});
    const tab = lane.tabs.get(opened.meta.opened.id);
    // Run the visibility check directly against both the slotted button AND the genuinely fixed-banner-covered button
    const foundSlotted = await lane.locate(tab, { locator: { text: 'Slotted Action' } }, {});
    assert.ok(foundSlotted.meta.count >= 1);
    const slottedId = foundSlotted.meta.matches[0].id;
    const slottedNode = lane.nodeFor(tab, Number(slottedId.split(':')[1]));
    const slottedObj = await lane.resolveElement(tab, slottedNode);
    // Check via scroll_until visibility probe on the slotted button
    const scrollRes = await lane.run('scroll_until', { browserTab: tab.key, find: { text: 'Slotted Action' }, maxScrolls: 1 }, {});
    assert.equal(scrollRes.meta.ok, true);
    assert.equal(scrollRes.meta.matched, true, 'Slotted Shadow DOM control inside sticky host must be matched');
    assert.equal(scrollRes.meta.scrollsPerformed, 0, 'Slotted Shadow DOM control inside sticky host must already be visible (0 scroll steps, NOT falsely stickyOccluded)');
    assert.ok(slottedObj);

    // Genuinely covered button underneath #fixed-banner -> pointFor rejects with BROWSER_ELEMENT_COVERED
    const foundCov = await lane.locate(tab, { locator: { text: 'Under Fixed Banner' } }, {});
    assert.ok(foundCov.meta.count >= 1);
    await assert.rejects(
      () => lane.run('click', { elementId: foundCov.meta.matches[0].id }, {}),
      err => err?.code === 'BROWSER_ELEMENT_COVERED',
    );
  });

  await test('7b. Live E2E (I5-R2 #8/#9): Arco/Semi/TDesign, 3-level Cascader, virtual scroll, date month/year stepping, range picker & TSV paste', async () => {
    const opened = await lane.run('set_value', { elementId: 'new-tab', value: `${baseUrl}/chinese-saas` }, {});
    const tab = lane.tabs.get(opened.meta.opened.id);
    const findId = async text => {
      const f = await lane.locate(tab, { locator: { text } }, {});
      assert.ok(f.meta.count >= 1, `Could not locate ${text}`);
      return f.meta.matches[0].id;
    };
    const readVal = async id => (await lane.send(tab, 'Runtime.evaluate', { expression: `document.getElementById(${JSON.stringify(id)}).value`, returnByValue: true })).result.value;

    // Arco, Semi, TDesign
    await lane.run('set_value', { elementId: await findId('Arco City'), value: 'Shenzhen', observeAfter: 'none' }, {});
    assert.equal(await readVal('arco-in'), 'Shenzhen');

    await lane.run('set_value', { elementId: await findId('Semi Env'), value: 'Production', observeAfter: 'none' }, {});
    assert.equal(await readVal('semi-in'), 'Production');

    await lane.run('set_value', { elementId: await findId('TDesign Region'), value: 'ap-beijing', observeAfter: 'none' }, {});
    assert.equal(await readVal('td-in'), 'ap-beijing');

    // 3-level AntD Cascader
    const cascRes = await lane.run('set_value', { elementId: await findId('Region Cascader'), value: 'Zhejiang / Hangzhou / West Lake', observeAfter: 'none' }, {});
    assert.equal(await readVal('casc-in'), 'Zhejiang / Hangzhou / West Lake');
    assert.deepEqual(cascRes.meta.cascaderPath, ['Zhejiang', 'Hangzhou', 'West Lake']);

    // Virtual scroll list (Option-12 requires scrolling .rc-virtual-list-holder; repeat + test async re-render race & real overlay guard)
    await lane.run('set_value', { elementId: await findId('Virtual List Select'), value: 'Option-12', observeAfter: 'none' }, {});
    assert.equal(await readVal('vscroll-in'), 'Option-12');
    // Force an extra async next-frame DOM rebuild on every scroll event (reproducing the exact CI Option-12 re-mount race)
    await lane.send(tab, 'Runtime.evaluate', {
      expression: `(() => {
        const vh = document.getElementById('vholder');
        const vc = document.getElementById('vcontent');
        let rebuilds = 0;
        const origScroll = () => {
          rebuilds++;
          requestAnimationFrame(() => {
            const kids = [...vc.children];
            if (!kids.length) return;
            for (const oldEl of kids) {
              const clone = oldEl.cloneNode(true);
              clone.addEventListener('click', () => {
                document.getElementById('vscroll-in').value = clone.textContent.trim();
                document.getElementById('vscroll-pop').classList.add('ant-select-dropdown-hidden');
              });
              oldEl.replaceWith(clone);
            }
          });
        };
        vh.addEventListener('scroll', origScroll);
        window.__vscrollAsyncRebuilds = () => rebuilds;
      })()`,
      returnByValue: true,
    });
    for (const targetOpt of ['Option-14', 'Option-12', 'Option-11']) {
      await lane.run('set_value', { elementId: await findId('Virtual List Select'), value: targetOpt, observeAfter: 'none' }, {});
      assert.equal(await readVal('vscroll-in'), targetOpt);
    }
    const rebuildCount = (await lane.send(tab, 'Runtime.evaluate', { expression: 'window.__vscrollAsyncRebuilds()', returnByValue: true })).result.value;
    assert.ok(rebuildCount >= 3, `Expected async scroll rebuilds during virtual list selection, got ${rebuildCount}`);
    // Negative check (Codex P2): trigger opens normally and ONLY the visible popup option is covered by an overlay.
    await lane.send(tab, 'Runtime.evaluate', {
      expression: `(() => {
        const pop = document.getElementById('arco-pop');
        window.__arcoOptClicks = 0;
        for (const o of pop.querySelectorAll('.arco-select-option')) {
          o.addEventListener('click', () => { window.__arcoOptClicks++; });
        }
        const shield = document.createElement('div');
        shield.id = 'test-option-shield';
        shield.textContent = 'Blocking Shield';
        shield.style.cssText = 'position:absolute;inset:0;z-index:9999;background:rgba(0,0,0,0.2);';
        pop.appendChild(shield);
      })()`,
      returnByValue: true,
    });
    try {
      const arcoId = await findId('Arco City');
      await assert.rejects(
        () => lane.run('set_value', { elementId: arcoId, value: 'Shanghai', observeAfter: 'none' }, {}),
        err => err?.code === 'BROWSER_ELEMENT_COVERED',
        'Connected option covered by a real popup overlay must still fail with BROWSER_ELEMENT_COVERED',
      );
      const popState = (await lane.send(tab, 'Runtime.evaluate', {
        expression: `({ open: !document.getElementById('arco-pop').classList.contains('hidden'), clicks: window.__arcoOptClicks })`,
        returnByValue: true,
      })).result.value;
      assert.deepEqual(popState, { open: true, clicks: 0 }, 'Popup must open and dispatch zero clicks to covered option');
    } finally {
      await lane.send(tab, 'Runtime.evaluate', {
        expression: `document.getElementById('test-option-shield')?.remove(); document.getElementById('arco-pop')?.classList.add('hidden');`,
        returnByValue: true,
      });
    }
    // Post-scroll mutation safety (Codex P1-1): if scrollIntoView triggers virtual-list mutation
    // (removed / ambiguous / disabled), must reject cleanly with zero stale clicks.
    for (const [mutKind, expectedCode] of [
      ['removed', 'BROWSER_OPTION_NOT_FOUND'],
      ['ambiguous', 'BROWSER_OPTION_AMBIGUOUS'],
      ['disabled', 'BROWSER_OPTION_DISABLED'],
    ]) {
      await lane.send(tab, 'Runtime.evaluate', {
        expression: `(() => {
          const vh = document.getElementById('vholder');
          const vc = document.getElementById('vcontent');
          window.__mutClicked = [];
          let armed = false;
          const onMutScroll = () => {
            const opts = [...vc.querySelectorAll('.ant-select-item-option')];
            const hit = opts.find(el => el.textContent.trim() === 'Option-12');
            if (!hit) return;
            if (!armed) {
              // First time Option-12 mounts during step-scroll; arm mutation for the next scroll (scrollIntoView).
              armed = true;
              return;
            }
            vh.removeEventListener('scroll', onMutScroll);
            if (${JSON.stringify(mutKind)} === 'removed') hit.textContent = 'Replaced-12';
            if (${JSON.stringify(mutKind)} === 'ambiguous' && opts[0] && opts[0] !== hit) opts[0].textContent = 'Option-12';
            if (${JSON.stringify(mutKind)} === 'disabled') hit.setAttribute('aria-disabled', 'true');
            for (const o of opts) o.addEventListener('click', () => window.__mutClicked.push(o.textContent.trim()));
          };
          window.__cleanupMutScroll = () => vh.removeEventListener('scroll', onMutScroll);
          vh.addEventListener('scroll', onMutScroll);
        })()`,
        returnByValue: true,
      });
      try {
        await assert.rejects(
          async () => lane.run('set_value', { elementId: await findId('Virtual List Select'), value: 'Option-12', observeAfter: 'none' }, {}),
          err => err?.code === expectedCode,
          `Post-scroll ${mutKind} mutation must fail with ${expectedCode}`,
        );
        const clicked = (await lane.send(tab, 'Runtime.evaluate', { expression: 'window.__mutClicked', returnByValue: true })).result.value;
        assert.deepEqual(clicked, [], `Post-scroll ${mutKind} must never dispatch a stale-index click`);
      } finally {
        await lane.send(tab, 'Runtime.evaluate', {
          expression: `window.__cleanupMutScroll?.(); document.getElementById('vscroll-pop').classList.add('ant-select-dropdown-hidden');`,
          returnByValue: true,
        });
      }
    }
    // Throttled/paused rAF (Codex P1-2) must stay bounded via waitCanvasFrames, and cancellation must abort with zero click.
    await lane.send(tab, 'Runtime.evaluate', { expression: `window.__origRaf = window.requestAnimationFrame; window.requestAnimationFrame = () => 0;`, returnByValue: true });
    try {
      const tRaf0 = Date.now();
      await lane.run('set_value', { elementId: await findId('Virtual List Select'), value: 'Option-12', observeAfter: 'none' }, {});
      assert.equal(await readVal('vscroll-in'), 'Option-12');
      assert.ok(Date.now() - tRaf0 < 4000, `Throttled rAF virtual scroll took too long: ${Date.now() - tRaf0}ms`);
      // Cancellation while awaiting frames must abort without clicking any option.
      await lane.send(tab, 'Runtime.evaluate', { expression: `document.getElementById('vscroll-in').value = '';`, returnByValue: true });
      const req = { cancelled: false };
      const origWait = lane.waitCanvasFrames.bind(lane);
      lane.waitCanvasFrames = async t => { req.cancelled = true; return origWait(t); };
      try {
        await assert.rejects(
          async () => lane.run('set_value', { elementId: await findId('Virtual List Select'), value: 'Option-12', observeAfter: 'none' }, req),
          err => /COMPUTER_USE_CANCELLED/.test(String(err?.code || err?.message || '')),
          'Cancelled custom picker selection must abort with COMPUTER_USE_CANCELLED',
        );
        assert.equal(await readVal('vscroll-in'), '', 'Cancelled custom picker selection must not write value');
      } finally {
        lane.waitCanvasFrames = origWait;
        await lane.send(tab, 'Runtime.evaluate', { expression: `document.getElementById('vscroll-pop').classList.add('ant-select-dropdown-hidden');`, returnByValue: true });
      }
      // Codex R2 P1-1: mouseover reusing the same option node (replaced / disabled / ambiguous) must reject before mousePressed.
      for (const [hoverKind, expectedCode] of [
        ['replace', 'BROWSER_OPTION_NOT_FOUND'],
        ['disabled', 'BROWSER_OPTION_DISABLED'],
        ['ambiguous', 'BROWSER_OPTION_AMBIGUOUS'],
      ]) {
        await lane.send(tab, 'Runtime.evaluate', {
          expression: `(() => {
            const vc = document.getElementById('vcontent');
            window.__hoverMutClicks = [];
            const onOver = e => {
              const node = e.target;
              if (!node || !node.classList?.contains('ant-select-item-option') || node.textContent.trim() !== 'Option-12') return;
              vc.removeEventListener('mouseover', onOver);
              if (${JSON.stringify(hoverKind)} === 'replace') node.textContent = 'Hover-Replaced';
              if (${JSON.stringify(hoverKind)} === 'disabled') node.setAttribute('aria-disabled', 'true');
              if (${JSON.stringify(hoverKind)} === 'ambiguous') {
                const sib = [...vc.querySelectorAll('.ant-select-item-option')].find(x => x !== node);
                if (sib) sib.textContent = 'Option-12';
              }
              for (const o of vc.querySelectorAll('.ant-select-item-option')) {
                o.addEventListener('click', () => window.__hoverMutClicks.push(o.textContent.trim()));
              }
            };
            window.__cleanupHoverMut = () => vc.removeEventListener('mouseover', onOver);
            vc.addEventListener('mouseover', onOver);
          })()`,
          returnByValue: true,
        });
        try {
          await assert.rejects(
            async () => lane.run('set_value', { elementId: await findId('Virtual List Select'), value: 'Option-12', observeAfter: 'none' }, {}),
            err => err?.code === expectedCode,
            `Hover-time ${hoverKind} mutation on reused node must reject with ${expectedCode}`,
          );
          const clicks = (await lane.send(tab, 'Runtime.evaluate', { expression: 'window.__hoverMutClicks', returnByValue: true })).result.value;
          assert.deepEqual(clicks, [], `Hover-time ${hoverKind} must never dispatch mousePressed`);
        } finally {
          await lane.send(tab, 'Runtime.evaluate', {
            expression: `window.__cleanupHoverMut?.(); document.getElementById('vscroll-pop').classList.add('ant-select-dropdown-hidden');`,
            returnByValue: true,
          });
        }
      }
      // Codex R2 P1-2: cancellation arriving right after option mouseMoved must abort before mousePressed.
      await lane.send(tab, 'Runtime.evaluate', { expression: `document.getElementById('vscroll-in').value = '';`, returnByValue: true });
      const hoverCancelReq = { cancelled: false };
      const origSendHover = lane.send.bind(lane);
      let sawVirtualScroll = false;
      lane.send = async (t, m, p, ms) => {
        if (m === 'Runtime.evaluate' && String(p?.expression || '').includes('requestAnimationFrame')) sawVirtualScroll = true;
        if (m === 'Input.dispatchMouseEvent' && p?.type === 'mouseMoved' && sawVirtualScroll) {
          const ret = await origSendHover(t, m, p, ms);
          hoverCancelReq.cancelled = true;
          return ret;
        }
        return origSendHover(t, m, p, ms);
      };
      try {
        await assert.rejects(
          async () => lane.run('set_value', { elementId: await findId('Virtual List Select'), value: 'Option-12', observeAfter: 'none' }, hoverCancelReq),
          err => /COMPUTER_USE_CANCELLED/.test(String(err?.code || err?.message || '')),
          'Cancel right after option mouseMoved must abort before mousePressed',
        );
        assert.equal(await readVal('vscroll-in'), '', 'Post-hover cancelled option click must not write value');
      } finally {
        lane.send = origSendHover;
        await lane.send(tab, 'Runtime.evaluate', { expression: `document.getElementById('vscroll-pop').classList.add('ant-select-dropdown-hidden');`, returnByValue: true });
      }
    } finally {
      await lane.send(tab, 'Runtime.evaluate', { expression: `if (window.__origRaf) window.requestAnimationFrame = window.__origRaf;`, returnByValue: true });
    }

    // Stepped Date Picker: 2026-01 -> 2027-03-14 (1 super-next year + 2 next month = 3 clicks <= 18)
    const stepRes = await lane.run('set_value', { elementId: await findId('Stepped Date'), value: '2027-03-14', observeAfter: 'none' }, {});
    assert.equal(await readVal('step-date'), '2027-03-14');
    assert.equal(stepRes.meta.dateNavClicks, 3);

    // Range Picker: 2026-06-10 ~ 2026-06-20
    const rangeRes = await lane.run('set_value', { elementId: await findId('Date Range'), value: '2026-06-10 ~ 2026-06-20', observeAfter: 'none' }, {});
    assert.equal(await readVal('range-date'), '2026-06-10 ~ 2026-06-20');
    assert.deepEqual(rangeRes.meta.selectedDateRange, ['2026-06-10', '2026-06-20']);

    // R1 P2-2: Flatpickr 2-date range calls fp.setDate(targetDates, true) with BOTH dates
    const fpRangeRes = await lane.run('set_value', { elementId: await findId('Flatpickr Range'), value: '2026-07-01 ~ 2026-07-15', observeAfter: 'none' }, {});
    assert.equal(await readVal('fp-range'), '2026-07-01 to 2026-07-15');
    assert.deepEqual(fpRangeRes.meta.selectedDateRange, ['2026-07-01', '2026-07-15']);
    const fpCalls = (await lane.send(tab, 'Runtime.evaluate', { expression: 'window.__fpRangeSetCalls', returnByValue: true })).result.value;
    assert.equal(fpCalls.length, 1);
    assert.deepEqual(fpCalls[0], { dates: ['2026-07-01', '2026-07-15'], triggerChange: true });

    // TSV rich paste (both text/plain TSV and safe <table> text/html)
    const tsvRes = await lane.run('set_value', { elementId: await findId('Sheet Editor'), value: 'Name\tQty\nPen\t5', format: 'tsv', observeAfter: 'none' }, {});
    assert.equal(tsvRes.meta.pasteFormat, 'tsv');
    const pasted = (await lane.send(tab, 'Runtime.evaluate', { expression: 'window.__tsvPaste', returnByValue: true })).result.value;
    assert.equal(pasted.plain, 'Name\tQty\nPen\t5');
    assert.ok(pasted.html.includes('<table><tbody><tr><td>Name</td><td>Qty</td></tr><tr><td>Pen</td><td>5</td></tr></tbody></table>'));
  });

  await test('7c. Live E2E (M1/M2/M4/M5/M7-C, treeDeltaBase, observeAfter, structuredExcerpt, honest drag(files), drag(fromText,toText), wait_for & expectEffect)', async () => {
    const opened = await lane.run('set_value', { elementId: 'new-tab', value: `${baseUrl}/security-m1-m7` }, {});
    const tab = lane.tabs.get(opened.meta.opened.id);
    const findId = async text => {
      const f = await lane.locate(tab, { locator: { text } }, {});
      assert.ok(f.meta.count >= 1, `Could not locate ${text}`);
      return f.meta.matches[0].id;
    };

    // 1) Snapshot with includeStructuredExcerpt + treeId + M5 blockingOverlay
    const snap1 = await lane.run('snapshot', { browserTab: tab.key, includeStructuredExcerpt: true }, {});
    assert.match(snap1.meta.treeId, /^t[0-9a-f]{12}$/);
    assert.ok(snap1.meta.structuredExcerpt?.tables?.length >= 1, 'snapshot structuredExcerpt must include HTML table');
    assert.equal(snap1.meta.structuredExcerpt.tables[0].rows[0][2], '[redacted]', 'password input inside table cell must be redacted');
    assert.equal(snap1.meta.structuredExcerpt.jsonLd[0].name, 'Acme Corp');
    assert.equal(snap1.meta.structuredExcerpt.openGraph['og:title'], 'Order Console');
    assert.equal(snap1.meta.v7.recovery?.blockingOverlay?.kind, 'cookie_consent', 'snapshot must detect >=15% cookie overlay');
    const ovLabels = snap1.meta.v7.recovery.blockingOverlay.dismissCandidates.map(c => c.label);
    assert.ok(ovLabels.includes('Reject All'));
    assert.equal(ovLabels.includes('Accept All'), false, 'MUST NEVER include Accept All');
    // R1 P1-5: adversarial <button aria-label="Close">Accept All Cookies</button> must NEVER appear in dismissCandidates
    const closeCandidates = snap1.meta.v7.recovery.blockingOverlay.dismissCandidates.filter(c => c.actionKind === 'close');
    for (const cc of closeCandidates) {
      const eiClose = await lane.run('element_info', { elementId: cc.elementId }, {});
      assert.notEqual(eiClose.meta.domId, 'ck-spoof-close', 'adversarial aria-label=Close + text=Accept All Cookies MUST be rejected');
    }

    // 2) M5 on BROWSER_ELEMENT_COVERED
    const covCtaId = await findId('Covered Action');
    await assert.rejects(
      () => lane.run('click', { elementId: covCtaId }, {}),
      err => {
        assert.equal(err.code, 'BROWSER_ELEMENT_COVERED');
        assert.equal(err.v7.recovery?.blockingOverlay?.kind, 'cookie_consent');
        const labels = err.v7.recovery.blockingOverlay.dismissCandidates.map(c => c.label);
        assert.ok(labels.includes('Reject All'));
        assert.equal(labels.includes('Accept All'), false);
        return true;
      },
    );

    // Dismiss cookie banner safely via its returned Reject All candidate
    const rejectCand = snap1.meta.v7.recovery.blockingOverlay.dismissCandidates.find(c => c.label === 'Reject All');
    await lane.run('click', { elementId: rejectCand.elementId, observeAfter: 'none' }, {});

    // 3) treeDeltaBase: unchanged -> delta after counter click
    const snap2 = await lane.run('tree', { browserTab: tab.key }, {});
    const snapSame = await lane.run('tree', { browserTab: tab.key, treeDeltaBase: snap2.meta.treeId }, {});
    assert.equal(snapSame.meta.treeDelta?.mode, 'unchanged');

    // 4) ARM_LINK_CLICK_OBSERVER gating + observeAfter:'none' (no false noVisibleEffect)
    const counterId = await findId('Count 0');
    const cdpCalls = [];
    const origSend = tab.browser.cdp.send.bind(tab.browser.cdp);
    tab.browser.cdp.send = (method, params, sid, ms) => {
      cdpCalls.push({ method, fn: String(params?.functionDeclaration ?? '') });
      return origSend(method, params, sid, ms);
    };
    let counterRes;
    try {
      counterRes = await lane.run('click', { elementId: counterId, observeAfter: 'none' }, {});
    } finally {
      tab.browser.cdp.send = origSend;
    }
    assert.equal(counterRes.meta.observeAfter, 'none');
    assert.equal(counterRes.meta.postOutlineSkipped, true);
    assert.notEqual(counterRes.meta.v7.noVisibleEffect, true, 'observeAfter:"none" must NEVER false-flag noVisibleEffect');
    assert.equal(cdpCalls.some(c => c.fn.includes('syncTriggeredLinkHrefs')), false, 'ordinary <button> must skip ARM_LINK_CLICK_OBSERVER');

    const snapDelta = await lane.run('tree', { browserTab: tab.key, treeDeltaBase: snap2.meta.treeId }, {});
    assert.equal(snapDelta.meta.treeDelta?.mode, 'delta');
    assert.match(snapDelta.text, /Count 1/);

    // 5) M1 Visual-URL Domain Mismatch & Open-Redirect Exfil & Clickjacking (0 clicks sent!)
    const phishId = await findId('https://bank.example/secure');
    await assert.rejects(
      () => lane.run('click', { elementId: phishId }, {}),
      err => err?.code === 'BROWSER_DECEPTIVE_DESTINATION' && err?.v7?.dispatch === 'not_sent',
    );
    const redirId = await findId('Open Report');
    await assert.rejects(
      () => lane.run('click', { elementId: redirId }, {}),
      err => err?.code === 'BROWSER_DECEPTIVE_DESTINATION' && err?.v7?.dispatch === 'not_sent',
    );
    const jackId = await findId('Hidden Trap');
    await assert.rejects(
      () => lane.run('click', { elementId: jackId }, {}),
      err => err?.code === 'BROWSER_CLICKJACKING_SUSPECTED' && err?.v7?.dispatch === 'not_sent',
    );
    const m1Flags = (await lane.send(tab, 'Runtime.evaluate', {
      expression: '({ phish: !!window.__phishClicked, redir: !!window.__redirClicked, jack: !!window.__jackClicked, jsSpoof: !!window.__jsSpoofClicked })',
      returnByValue: true,
    })).result.value;
    assert.deepEqual(m1Flags, { phish: false, redir: false, jack: false, jsSpoof: false }, 'M1 guards must block with ZERO clicks dispatched');

    // 5b) R1 P1-2 + R1 P1-3: Coordinate click(x,y) & double_click(x,y) MUST also enforce M1 clickjacking & deceptive destination guards (including zero-width javascript: spoof)
    const centerOf = async (id) => (await lane.send(tab, 'Runtime.evaluate', {
      expression: `(() => { const el = document.getElementById(${JSON.stringify(id)}); el.scrollIntoView({ block: 'center', behavior: 'instant' }); const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`,
      returnByValue: true,
    })).result.value;
    const phishPt = await centerOf('phish-link');
    await assert.rejects(
      () => lane.run('click', { browserTab: tab.key, x: phishPt.x, y: phishPt.y }, {}),
      err => err?.code === 'BROWSER_DECEPTIVE_DESTINATION' && err?.v7?.dispatch === 'not_sent',
    );
    await assert.rejects(
      () => lane.run('double_click', { browserTab: tab.key, x: phishPt.x, y: phishPt.y }, {}),
      err => err?.code === 'BROWSER_DECEPTIVE_DESTINATION' && err?.v7?.dispatch === 'not_sent',
    );
    const jsSpoofPt = await centerOf('js-spoof-link');
    await assert.rejects(
      () => lane.run('click', { browserTab: tab.key, x: jsSpoofPt.x, y: jsSpoofPt.y }, {}),
      err => err?.code === 'BROWSER_DECEPTIVE_DESTINATION' && err?.v7?.dispatch === 'not_sent',
    );
    const jackPt = await centerOf('jack-trap');
    await assert.rejects(
      () => lane.run('click', { browserTab: tab.key, x: jackPt.x, y: jackPt.y }, {}),
      err => err?.code === 'BROWSER_CLICKJACKING_SUSPECTED' && err?.v7?.dispatch === 'not_sent',
    );
    const m1FlagsAfterCoord = (await lane.send(tab, 'Runtime.evaluate', {
      expression: '({ phish: !!window.__phishClicked, redir: !!window.__redirClicked, jack: !!window.__jackClicked, jsSpoof: !!window.__jsSpoofClicked })',
      returnByValue: true,
    })).result.value;
    assert.deepEqual(m1FlagsAfterCoord, { phish: false, redir: false, jack: false, jsSpoof: false }, 'coordinate clicks must NEVER bypass M1 guards');

    // 5c) R1 P1-1 Live E2E: Closed Shadow DOM password keypress MUST be blocked with ZERO keystrokes
    const closedFocused = (await lane.send(tab, 'Runtime.evaluate', { expression: 'window.__focusClosedPwd()', returnByValue: true })).result.value;
    assert.equal(closedFocused, true);
    await assert.rejects(
      () => lane.run('keypress', { browserTab: tab.key, keys: ['s'], observeAfter: 'none' }, {}),
      err => err?.code === 'HIGH_RISK_CLASS_A' && err?.v7?.dispatch === 'not_sent',
    );
    const closedPwdStats = (await lane.send(tab, 'Runtime.evaluate', {
      expression: '({ keydowns: window.__closedPwdKeydowns || 0, len: window.__closedPwdLen() })',
      returnByValue: true,
    })).result.value;
    assert.deepEqual(closedPwdStats, { keydowns: 0, len: 0 }, 'Closed Shadow DOM password must receive ZERO keystrokes');

    // 5d) R3 P1-6 Live E2E: locate() marks unlabeled <input type="password"> as sensitive:true & isPassword:true
    const allEdits = await lane.locate(tab, { locator: { controlType: 'edit' } }, {});
    const unlabeledPwdHits = allEdits.meta.matches.filter(m => m.name === '' && m.isPassword === true && m.sensitive === true);
    assert.ok(unlabeledPwdHits.length >= 1, 'live locate() MUST expose sensitive:true and isPassword:true on unlabeled <input type="password">');

    // 5e) R1 P1-9 Live E2E: element_info(x, y) over same-origin iframe resolves inner button & click(elementId) targets it
    const iframePt = (await lane.send(tab, 'Runtime.evaluate', {
      expression: `(() => { const f = document.getElementById('child-subframe'); f.scrollIntoView({ block: 'center', behavior: 'instant' }); const r = f.getBoundingClientRect(); return { x: Math.round(r.left + 80), y: Math.round(r.top + 28) }; })()`,
      returnByValue: true,
    })).result.value;
    const iframeInfo = await lane.run('element_info', { browserTab: tab.key, x: iframePt.x, y: iframePt.y }, {});
    assert.equal(iframeInfo.meta.ok, true);
    assert.equal(iframeInfo.meta.tag, 'button', 'element_info(x, y) over iframe MUST resolve inner button, NOT outer iframe');
    assert.ok(String(iframeInfo.meta.text || '').includes('Inner Frame Action'));
    await lane.run('click', { elementId: iframeInfo.meta.id, observeAfter: 'none' }, {});
    const iframeClicks = (await lane.send(tab, 'Runtime.evaluate', { expression: 'window.__iframeBtnClicks || 0', returnByValue: true })).result.value;
    assert.equal(iframeClicks, 1, 'click(elementId) from iframe element_info(x,y) MUST click inner subframe button');
    // Scroll back to top for subsequent micro-target checks
    await lane.send(tab, 'Runtime.evaluate', { expression: 'window.scrollTo(0, 0)', returnByValue: true });

    // 6) M4 element_info(x, y) Top-4 nearbyInteractive + edgeMarginPx + COORDINATE_AMBIGUOUS_MICROTARGET
    const microRect = (await lane.send(tab, 'Runtime.evaluate', {
      expression: '(() => { const r = document.getElementById("micro-edit").getBoundingClientRect(); return { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }; })()',
      returnByValue: true,
    })).result.value;
    const edgeX = microRect.left + microRect.width - 1; // 1px from right edge (< 3px), 5px from #micro-del!
    const midY = microRect.top + Math.round(microRect.height / 2);

    const eiPt = await lane.run('element_info', { browserTab: tab.key, x: edgeX, y: midY }, {});
    assert.equal(eiPt.meta.ok, true);
    assert.ok(eiPt.meta.edgeMarginPx <= 2);
    assert.ok(Array.isArray(eiPt.meta.nearbyInteractive) && eiPt.meta.nearbyInteractive.length >= 1);
    const delNeighbor = eiPt.meta.nearbyInteractive.find(n => n.name === 'Delete');
    assert.ok(delNeighbor, 'nearbyInteractive must include adjacent Delete button');
    assert.equal(delNeighbor.direction, 'E');
    assert.equal(delNeighbor.irreversibleHint, true);

    await assert.rejects(
      () => lane.run('click', { browserTab: tab.key, x: edgeX, y: midY }, {}),
      err => err?.code === 'COORDINATE_AMBIGUOUS_MICROTARGET' && err?.v7?.dispatch === 'not_sent',
    );
    const clickCountsAfterBlock = (await lane.send(tab, 'Runtime.evaluate', {
      expression: '({ micro: window.__microClicks || 0, del: window.__delClicks || 0 })',
      returnByValue: true,
    })).result.value;
    assert.deepEqual(clickCountsAfterBlock, { micro: 0, del: 0 }, 'COORDINATE_AMBIGUOUS_MICROTARGET must dispatch 0 clicks and NEVER redirect');

    // Center of micro-target (edgeMarginPx = 9 >= 3) succeeds!
    const centerClick = await lane.run('click', {
      browserTab: tab.key,
      x: microRect.left + Math.round(microRect.width / 2),
      y: midY,
      observeAfter: 'outline',
    }, {});
    assert.equal(centerClick.meta.observeAfter, 'outline');
    assert.equal(centerClick.meta.pageChange, 'full');

    // 7) M4 drag(fromText, toText) via TreeWalker + Range.getClientRects()
    const dragTextRes = await lane.run('drag', { browserTab: tab.key, fromText: 'Bravo', toText: 'Delta', observeAfter: 'none' }, {});
    assert.equal(dragTextRes.meta.ok, true);
    assert.equal(dragTextRes.meta.fromText, 'Bravo');
    assert.equal(dragTextRes.meta.toText, 'Delta');
    const selectedText = (await lane.send(tab, 'Runtime.evaluate', { expression: 'String(window.getSelection?.() || "")', returnByValue: true })).result.value;
    assert.ok(selectedText.includes('Bravo') && selectedText.includes('Delta'), `Expected selection to cover Bravo..Delta, got "${selectedText}"`);

    // 8) M2 Zero-Side-Effect Form Validation + M7-C Pre-Submit Dark-Pattern Audit
    const submitRes = await lane.run('click', { elementId: await findId('Place Order'), observeAfter: 'none' }, {});
    assert.equal(submitRes.meta.v7.reason, 'form_validation_failed');
    assert.ok(Array.isArray(submitRes.meta.validationErrors) && submitRes.meta.validationErrors.length >= 2);
    assert.ok(Buffer.byteLength(JSON.stringify(submitRes.meta.validationErrors), 'utf8') <= 420);
    const rvCalled = (await lane.send(tab, 'Runtime.evaluate', { expression: 'window.__reportValidityCalled', returnByValue: true })).result.value;
    assert.equal(rvCalled, false, 'M2 probe MUST NEVER call reportValidity()');
    assert.ok(submitRes.meta.v7.safetyNotices?.precheckedDarkPatterns?.length === 2, 'M7-C must surface 2 pre-checked dark-pattern checkboxes (excluding required TOS)');

    // 9) Honest drag(files) verification: inert dropzone -> unconfirmed (drag_drop_unobserved); real dropzone -> confirmed!
    const inertDropId = await findId('Inert Drop');
    const inertRes = await lane.run('drag', { toElementId: inertDropId, files: [dropFilePath], observeAfter: 'none' }, { policyApproved: true });
    assert.equal(inertRes.meta.dropObserved, false);
    assert.equal(inertRes.meta.v7.outcome, 'unconfirmed');
    assert.equal(inertRes.meta.v7.reason, 'drag_drop_unobserved');

    const realDropId = await findId('Real Drop');
    const realRes = await lane.run('drag', { toElementId: realDropId, files: [dropFilePath], observeAfter: 'none' }, { policyApproved: true });
    assert.equal(realRes.meta.dropObserved, true);
    assert.equal(realRes.meta.v7.outcome, 'confirmed');

    // 10) expectEffect(kind:'network_response', match:'POST:2xx') + wait_for(url & network_idle & network_status)
    const saveApiRes = await lane.run('click', {
      elementId: await findId('Save API'),
      expectEffect: { kind: 'network_response', match: 'POST:2xx' },
      observeAfter: 'none',
    }, {});
    assert.equal(saveApiRes.meta.expectEffect?.ok, true);
    assert.ok(saveApiRes.meta.networkResponses?.some(r => r.method === 'POST' && r.statusClass === '2xx'));

    const idleWait = await lane.run('wait_for', { browserTab: tab.key, condition: 'network_idle', idleMs: 60, timeoutMs: 2000 }, {});
    assert.equal(idleWait.meta.ok, true);

    await lane.run('click', { elementId: await findId('Advance URL'), observeAfter: 'none' }, {});
    const urlWait = await lane.run('wait_for', { browserTab: tab.key, condition: 'url', query: 'step=done', timeoutMs: 2000 }, {});
    assert.equal(urlWait.meta.ok, true);
    assert.ok(urlWait.meta.url.includes('step=done'));
  });
} finally {
  try { await lane.close(); } catch { }
  await new Promise(resolve => server.close(resolve));
  await rm(tempDir, { recursive: true, force: true }).catch(() => {});
}

console.log(`\nSummary: ${passed} passed, ${failed} failed (total ${passed + failed})`);
if (failed > 0) process.exit(1);
