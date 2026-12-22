// Wave 6A Browser Core Hardening & Codex Round-3 (R3-01/R3-03/R3-04/R3-05) Unit & Protocol Test Suite
// Zero third-party dependencies; pure deterministic unit + mock CDP/BiDi tests (no heavy GUI).
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';

import { BrowserLane, redactSensitiveUrlSecrets } from '../mcp/browser.mjs';
import { BidiBrowserLane, createBidiSensitiveBlockError } from '../mcp/browser-bidi.mjs';
import { BrowserFrames } from '../mcp/browser-frames.mjs';
import {
  budgetBrowserOutline,
  buildOutline,
  nodeLine,
  shouldSkipSecondRedaction,
} from '../mcp/browser-outline.mjs';
import {
  DiagnosticsRingBuffer,
  evaluateActionVerification,
  normalizeRichTextValue,
  valuesEquivalent,
} from '../mcp/browser-diagnostics.mjs';
import {
  clipQuadToViewport,
  isQuadComfortablyInViewport,
  sampleQuadPoints,
} from '../mcp/browser-hit.mjs';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// ============================================================================
// 1. W6R-02: frames.forget & tab teardown zero-leak verification
// ============================================================================
test('Target.targetDestroyed and evictDeadBrowser invoke frames.forget and release timers/waiters/maps', async () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const browser = {
    key: 'agent',
    name: 'MockChrome',
    source: 'agent',
    status: 'connected',
    url: 'ws://127.0.0.1:9222/devtools/browser/leak-test',
    cdp: { closed: false, send: async () => ({}) },
  };
  lane.browsers.set(browser.url, browser);

  const tab1 = lane.tabFor(browser, { targetId: 'tgt-leak-1', title: 'Leak1', url: 'https://app.example/1' });
  tab1.sessionId = 'sess-leak-1';
  tab1.document = 'doc-1';
  lane.bySession.set(tab1.sessionId, tab1);
  tab1.frames = new Map([['f-main', { id: 'f-main', sessionId: tab1.sessionId, document: 'doc-1' }]]);
  lane.frames.sessions.set('sub-sess-1', { tab: tab1, frameId: 'f-sub-1' });
  lane.frames.objects.set('wcu-object-1', { tab: tab1, frameId: 'f-main', document: 'doc-1', sessionId: tab1.sessionId, raw: 'raw-1' });
  lane.idFor(tab1, 101);
  tab1.last = { url: tab1.url, lines: new Map([['k1', { text: 'a' }]]), outlineHash: 'h1' };
  let restFired = false;
  tab1.restTimer = setTimeout(() => { restFired = true; }, 60000);
  let loadResolved = false;
  let dialogResolved = false;
  tab1.loadWaiters.push(() => { loadResolved = true; });
  tab1.dialogWaiters.push(() => { dialogResolved = true; });

  // Simulate Target.targetDestroyed
  lane.onEvent(browser, { method: 'Target.targetDestroyed', params: { targetId: 'tgt-leak-1' } });
  assert.equal(tab1.closed, true);
  assert.equal(lane.tabs.has(tab1.key), false);
  assert.equal(lane.byTarget.has('tgt-leak-1'), false);
  assert.equal(lane.bySession.has('sess-leak-1'), false);
  assert.equal(lane.frames.sessions.size, 0, 'frames.forget must clear subframe sessions for destroyed tab');
  assert.equal(lane.frames.objects.size, 0, 'frames.forget must clear object wrappers for destroyed tab');
  assert.equal(tab1.frames.size, 0);
  assert.equal(tab1.ids.size, 0);
  assert.equal(tab1.numbers.size, 0);
  assert.equal(tab1.last, null);
  assert.equal(tab1.restTimer, null);
  assert.equal(restFired, false);
  assert.equal(loadResolved, true, 'loadWaiters must be drained on tab destroy');
  assert.equal(dialogResolved, true, 'dialogWaiters must be drained on tab destroy');

  // Now verify evictDeadBrowser also calls frames.forget
  const tab2 = lane.tabFor(browser, { targetId: 'tgt-leak-2', title: 'Leak2', url: 'https://app.example/2' });
  tab2.sessionId = 'sess-leak-2';
  lane.bySession.set(tab2.sessionId, tab2);
  lane.frames.sessions.set('sub-sess-2', { tab: tab2, frameId: 'f-sub-2' });
  lane.frames.objects.set('wcu-object-2', { tab: tab2, frameId: 'f-main', document: 'doc-2', sessionId: tab2.sessionId, raw: 'raw-2' });
  lane.evictDeadBrowser(browser, { provenDead: true, reason: 'process exited' });
  assert.equal(lane.frames.sessions.size, 0, 'evictDeadBrowser must forget FrameRouter sessions');
  assert.equal(lane.frames.objects.size, 0, 'evictDeadBrowser must forget FrameRouter objects');
  assert.equal(lane.tabs.size, 0);
});

// ============================================================================
// 2. W-02 & W6R-04 #4: OOPIF scroll offset, Shadow DOM iframe fallback, >64 frames, fault tolerance
// ============================================================================
test('BrowserFrames rootPoint normalizes OOPIF scroll offset via getContentQuads and document-space getBoxModel fallback', async () => {
  const mkFramesHarness = ({ useContentQuads, boxInDocumentSpace }) => {
    let lastHitArgs = null;
    const lane = {
      env: process.env,
      session: async tab => tab.sessionId,
      isAllowedInTabBrowser: () => ({ allowed: true }),
    };
    const frames = new BrowserFrames(lane);
    const tab = {
      key: 't1',
      sessionId: 'root-sess',
      mainFrameId: 'main',
      frames: new Map([
        ['main', { id: 'main', parentId: null, sessionId: 'root-sess', rendererRoot: 'main', document: 'd-main', url: 'https://parent.test/' }],
        ['child', { id: 'child', parentId: 'main', sessionId: 'oopif-sess', rendererRoot: 'child', document: 'd-child', url: 'https://pay.test/form', world: 7 }],
      ]),
      browser: {
        source: 'agent',
        cdp: {
          send: async (method, params, sessionId) => {
            if (method === 'DOM.getFrameOwner') return { backendNodeId: 500 };
            if (method === 'DOM.getContentQuads') {
              if (!useContentQuads) throw new Error('no content quads');
              // Viewport-relative quad when scrolled by pageY=800 (doc top=1000 -> viewport top=200)
              return { quads: [[100, 200, 500, 200, 500, 400, 100, 400]] };
            }
            if (method === 'DOM.getBoxModel') {
              const y0 = boxInDocumentSpace ? 1000 : 200;
              return { model: { content: [100, y0, 500, y0, 500, y0 + 200, 100, y0 + 200] } };
            }
            if (method === 'Page.getLayoutMetrics') {
              return { cssLayoutViewport: { pageX: 0, pageY: 800, clientWidth: 1280, clientHeight: 720 } };
            }
            if (method === 'Runtime.evaluate' && sessionId === 'oopif-sess') {
              return { result: { value: { width: 400, height: 200 } } };
            }
            if (method === 'DOM.getNodeForLocation') {
              lastHitArgs = params;
              return { backendNodeId: 500, frameId: 'main' };
            }
            return {};
          },
        },
      },
    };
    return { frames, tab, getLastHit: () => lastHitArgs };
  };

  // Case A: getContentQuads returns viewport coords [100, 200..400]; local point (200, 100) -> root viewport (300, 300), hitAt adds pageY=800 -> (300, 1100)
  {
    const { frames, tab, getLastHit } = mkFramesHarness({ useContentQuads: true, boxInDocumentSpace: true });
    const node = { frameId: 'child', document: 'd-child', sessionId: 'oopif-sess', backendNodeId: 99 };
    const pt = await frames.rootPoint(tab, node, { x: 200, y: 100 }, { check: true });
    assert.deepEqual(pt, { x: 300, y: 300 });
    assert.deepEqual({ x: getLastHit().x, y: getLastHit().y }, { x: 300, y: 1100 });
  }

  // Case B: getContentQuads unavailable, DOM.getBoxModel returns document coords (y=1000..1200 with pageY=800) -> subtracted to viewport y=200..400
  {
    const { frames, tab, getLastHit } = mkFramesHarness({ useContentQuads: false, boxInDocumentSpace: true });
    const node = { frameId: 'child', document: 'd-child', sessionId: 'oopif-sess', backendNodeId: 99 };
    const pt = await frames.rootPoint(tab, node, { x: 200, y: 100 }, { check: true });
    assert.deepEqual(pt, { x: 300, y: 300 });
    assert.deepEqual({ x: getLastHit().x, y: getLastHit().y }, { x: 300, y: 1100 });
  }

  // Case C: getContentQuads unavailable, modern Chromium DOM.getBoxModel already returns viewport coords (y=200..400) -> NOT double-subtracted!
  {
    const { frames, tab } = mkFramesHarness({ useContentQuads: false, boxInDocumentSpace: false });
    const node = { frameId: 'child', document: 'd-child', sessionId: 'oopif-sess', backendNodeId: 99 };
    const pt = await frames.rootPoint(tab, node, { x: 200, y: 100 }, { check: true });
    assert.deepEqual(pt, { x: 300, y: 300 });
  }
});

test('BrowserFrames readAX attaches Shadow DOM iframe to parent RootWebArea, truncates >64 frames gracefully, and survives dead child frames', async () => {
  const lane = {
    env: process.env,
    session: async tab => tab.sessionId,
    isAllowedInTabBrowser: () => ({ allowed: true }),
  };
  const frames = new BrowserFrames(lane);

  // Build 70 child frames + one Shadow DOM iframe whose owner backendNodeId is missing from parent AX tree + one failing child frame
  const childFrames = Array.from({ length: 70 }, (_, idx) => ({
    frame: { id: `sub-${idx}`, parentId: 'main', loaderId: `l-${idx}`, url: `https://example.test/f/${idx}` },
    childFrames: [],
  }));
  const tab = {
    key: 't-shadow',
    sessionId: 'root-sess',
    mainFrameId: 'main',
    browser: {
      source: 'agent',
      cdp: {
        send: async (method, params) => {
          if (method === 'Target.getTargets') return { targetInfos: [] };
          if (method === 'Page.getFrameTree') {
            return {
              frameTree: {
                frame: { id: 'main', loaderId: 'l-main', url: 'https://example.test/' },
                childFrames,
              },
            };
          }
          if (method === 'Accessibility.getFullAXTree') {
            if (params.frameId === 'main') {
              return {
                nodes: [
                  { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Main Host' }, backendDOMNodeId: 10, childIds: ['2'] },
                  { nodeId: '2', role: { value: 'button' }, name: { value: 'MainBtn' }, backendDOMNodeId: 11 },
                ],
              };
            }
            if (params.frameId === 'sub-0') {
              // Shadow DOM iframe child tree
              return {
                nodes: [
                  { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'ShadowIframeDoc' }, backendDOMNodeId: 20, childIds: ['2'] },
                  { nodeId: '2', role: { value: 'button' }, name: { value: 'ShadowIframePayBtn' }, backendDOMNodeId: 21 },
                ],
              };
            }
            if (params.frameId === 'sub-1') {
              throw new Error('No frame with given id');
            }
            return { nodes: [{ nodeId: '1', role: { value: 'RootWebArea' }, name: { value: `Doc ${params.frameId}` } }] };
          }
          if (method === 'DOM.getFrameOwner') {
            if (params.frameId === 'sub-0') return { backendNodeId: 99999 }; // not in parent AX (inside Shadow DOM!)
            if (params.frameId === 'sub-2') throw new Error('Frame owner detached');
            return { backendNodeId: 88888 };
          }
          if (method === 'Page.createIsolatedWorld') {
            if (params.frameId === 'sub-1') throw new Error('Execution context destroyed');
            return { executionContextId: 42 };
          }
          if (method === 'Runtime.evaluate') {
            if (params.expression.includes('hasFocus')) return { result: { value: false } };
            return { result: { value: 'focused-ok' } };
          }
          return {};
        },
      },
    },
  };

  // Must NOT throw BROWSER_FRAME_LIMIT despite 71 frames (1 main + 70 children)
  const ax = await frames.readAX(tab, {});
  assert.equal(ax.frames, 64, 'frames must be capped cleanly at 64');
  assert.ok(ax.coverage.unreadReasons.includes('frame_limit_reached'));
  assert.ok(ax.coverage.unreadReasons.includes('frame_read_failed'));
  assert.ok(ax.coverage.detachedFrameOwnerFallback >= 1, 'Shadow DOM iframe must record detachedFrameOwnerFallback');

  // Outline must include ShadowIframePayBtn (not silently dropped!)
  const ol = buildOutline(ax.nodes, ref => (ref ? `t:${ref.frameId}:${ref.backendNodeId}` : ''), 500);
  const fullText = ol.allLines.map(l => l.text).join('\n');
  assert.ok(fullText.includes('MainBtn'));
  assert.ok(fullText.includes('ShadowIframePayBtn'), 'Shadow DOM embedded iframe button must survive in outline');

  // focusedValue must tolerate failing child frame via Promise.allSettled
  const fv = await frames.focusedValue(tab, '"focused-ok"');
  assert.equal(fv.result.value, 'focused-ok');
});

// ============================================================================
// 3. W6R-04 #3: All-channel URL sensitive credential redaction
// ============================================================================
test('redactSensitiveUrlSecrets redacts OAuth fragment, query tokens, codes, JWTs, and userinfo while preserving benign params', () => {
  const oauthFrag = redactSensitiveUrlSecrets('https://app.example.com/cb#access_token=ya29.SECRET_ACCESS&token_type=Bearer&expires_in=3600&id_token=eyJhbGciOiJSUzI1NiJ9.payload.sig');
  assert.ok(!oauthFrag.includes('ya29.SECRET_ACCESS'));
  assert.ok(!oauthFrag.includes('eyJhbGciOiJSUzI1NiJ9'));
  assert.ok(oauthFrag.includes('access_token=[redacted]'));
  assert.ok(oauthFrag.includes('id_token=[redacted]'));
  assert.ok(oauthFrag.includes('expires_in=3600'));

  const hashRoute = redactSensitiveUrlSecrets('https://spa.example.com/#/oauth?code=4/0AX_SECRET_CODE&tab=orders');
  assert.ok(!hashRoute.includes('4/0AX_SECRET_CODE'));
  assert.ok(hashRoute.includes('code=[redacted]'));
  assert.ok(hashRoute.includes('tab=orders'));

  const queryMix = redactSensitiveUrlSecrets('https://alice:SuperPass@shop.example.com/search?q=headphones&page=2&token=TOK_999&api_key=KEY_888&ts=eyJhbGciOiJIUzI1NiJ9.abc.def#section-2');
  assert.ok(!queryMix.includes('SuperPass'));
  assert.ok(!queryMix.includes('TOK_999'));
  assert.ok(!queryMix.includes('KEY_888'));
  assert.ok(!queryMix.includes('eyJhbGciOiJIUzI1NiJ9'));
  assert.ok(queryMix.includes('q=headphones&page=2'), 'benign query params must stay readable');
  assert.ok(queryMix.endsWith('#section-2'), 'benign hash anchor must stay intact');

  // Verify BrowserLane.describeTab applies redaction to agent & new-tab URLs too
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'off' } });
  const agentBrowser = { key: 'agent', name: 'Chrome', source: 'agent' };
  const agentTab = lane.tabFor(agentBrowser, {
    targetId: 'tgt-url-1',
    title: 'OAuth Done',
    url: 'https://portal.example/app?code=OAUTH_CODE_123&view=list#access_token=ACCESS_999',
  });
  agentTab.opened = true;
  const shown = lane.describeTab(agentTab);
  assert.ok(!shown.url.includes('OAUTH_CODE_123'));
  assert.ok(!shown.url.includes('ACCESS_999'));
  assert.ok(shown.url.includes('view=list'));
  assert.ok(shown.url.includes('code=[redacted]'));
  assert.ok(shown.url.includes('access_token=[redacted]'));
});

// ============================================================================
// 4. W-01: AX redaction concurrency limit, skip dshChecked/dshRedacted, filter empty/non-sensitive roles
// ============================================================================
test('redactNodes skips dshChecked/dshRedacted, filters empty & non-sensitive roles, and enforces concurrency <= 8', async () => {
  // Pure helper contract
  assert.equal(shouldSkipSecondRedaction({ dshRedacted: true }, { trustedExtensionRedaction: true }), true);
  assert.equal(shouldSkipSecondRedaction({ dshChecked: true }, { trustedExtensionRedaction: true }), true);
  assert.equal(shouldSkipSecondRedaction({ dshRedactionChecked: true }, { trustedExtensionRedaction: true }), true);
  assert.equal(shouldSkipSecondRedaction({ dshChecked: true }, { trustedExtensionRedaction: false }), false, 'untrusted extension must NEVER skip');
  assert.equal(shouldSkipSecondRedaction({ value: { value: '[redacted]' } }, { trustedExtensionRedaction: true }), false, 'raw string must NEVER skip');

  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'off' } });
  let inFlight = 0;
  let maxConcurrent = 0;
  let describeCalls = 0;

  const makeTab = (source, trustedRedaction) => {
    const browser = {
      key: source,
      name: 'Mock',
      source,
      status: 'connected',
      extCaps: { trustedRedaction },
      cdp: {
        closed: false,
        send: async (method, params) => {
          if (method === 'DOM.describeNode') {
            describeCalls++;
            inFlight++;
            if (inFlight > maxConcurrent) maxConcurrent = inFlight;
            await new Promise(r => setTimeout(r, 8));
            inFlight--;
            const isPwd = params.backendNodeId === 9001;
            return { node: { attributes: isPwd ? ['type', 'password'] : ['type', 'text'] } };
          }
          return {};
        },
      },
    };
    const tab = lane.tabFor(browser, { targetId: `tgt-red-${source}-${trustedRedaction}`, title: 'Form', url: 'https://erp.test/form' });
    tab.sessionId = `sess-red-${source}-${trustedRedaction}`;
    return tab;
  };

  // Build 120 nodes: 40 empty inputs, 30 sliders/options, 20 dshChecked safe nodes, 5 dshRedacted, 24 normal textboxes, 1 real password
  const mkNodes = () => [
    ...Array.from({ length: 40 }, (_, i) => ({ nodeId: `e${i}`, role: { value: 'textbox' }, value: { value: '' }, backendDOMNodeId: 100 + i })),
    ...Array.from({ length: 30 }, (_, i) => ({ nodeId: `s${i}`, role: { value: i % 2 === 0 ? 'slider' : 'option' }, value: { value: '50' }, backendDOMNodeId: 200 + i })),
    ...Array.from({ length: 20 }, (_, i) => ({ nodeId: `c${i}`, role: { value: 'textbox' }, value: { value: `Safe ${i}` }, dshChecked: true, backendDOMNodeId: 300 + i })),
    ...Array.from({ length: 5 }, (_, i) => ({ nodeId: `r${i}`, role: { value: 'textbox' }, value: { value: '[redacted]' }, dshRedacted: true, backendDOMNodeId: 400 + i })),
    ...Array.from({ length: 24 }, (_, i) => ({ nodeId: `n${i}`, role: { value: 'textbox' }, value: { value: `Val ${i}` }, backendDOMNodeId: 500 + i })),
    { nodeId: 'pwd', role: { value: 'textbox' }, value: { value: 'TopSecret!' }, backendDOMNodeId: 9001 },
  ];

  // Trusted extension 0.2.0: skips 40 empty + 30 slider/option + 20 dshChecked + 5 dshRedacted -> only 25 describeNode calls, peak concurrency <= 8
  const extTab = makeTab('extension', 1);
  const extNodes = mkNodes();
  await lane.redactNodes(extTab, extNodes);
  assert.equal(describeCalls, 25, `expected 25 describeNode calls, got ${describeCalls}`);
  assert.ok(maxConcurrent <= 8 && maxConcurrent >= 2, `expected bounded concurrency 2..8, got ${maxConcurrent}`);
  assert.equal(extNodes.find(n => n.nodeId === 'pwd').value.value, '[redacted; length=10]');
  assert.equal(extNodes.find(n => n.nodeId === 'n0').value.value, 'Val 0');
  assert.equal(extNodes.find(n => n.nodeId === 'c0').value.value, 'Safe 0');

  // Direct CDP: ignores dshChecked/dshRedacted (page could never trust them) -> checks 20+5+24+1 = 50 nodes, still skips 40 empty + 30 slider/option
  describeCalls = 0;
  maxConcurrent = 0;
  const cdpTab = makeTab('agent', 0);
  const cdpNodes = mkNodes();
  await lane.redactNodes(cdpTab, cdpNodes);
  assert.equal(describeCalls, 50);
  assert.ok(maxConcurrent <= 8);
});

// ============================================================================
// 5. W-05, W-10, W-12 & W6R-04 #6: Rich-text normalization, opt-in includeDiagnostics & extension _diagErrSeq
// ============================================================================
test('valuesEquivalent normalizes rich text, evaluateActionVerification handles proxy editors & cleared file inputs, DiagnosticsRingBuffer supports opt-in sanitized details', async () => {
  assert.equal(normalizeRichTextValue('Hello\u00a0World\u200b\ufeff\n\nLine 2\n'), 'Hello World\nLine 2');
  assert.equal(valuesEquivalent('editable', 'Hello World\nLine 2', 'Hello\u00a0World\u200b\n\nLine 2\n'), true);
  assert.equal(valuesEquivalent('text', 'Hello World', 'Hello\u00a0World'), false, 'plain text input remains strict');
  assert.equal(valuesEquivalent('aria_checkbox', 'true', 'checked'), true);

  const proxyRes = evaluateActionVerification({
    action: 'type_text',
    dispatch: 'sent',
    typedText: 'hello',
    beforeValue: '',
    afterValue: '',
    proxyEditorInput: true,
  });
  assert.equal(proxyRes.reason, 'proxy_editor_consumed_input');

  const clearedFileRes = evaluateActionVerification({
    action: 'set_value',
    kind: 'file',
    dispatch: 'sent',
    expectedValue: '/tmp/report.csv',
    settledValue: '',
    fileInputClearedByPage: true,
  });
  assert.equal(clearedFileRes.verification, 'observed');
  assert.equal(clearedFileRes.valueMatch, true);
  assert.equal(clearedFileRes.reason, 'file_input_consumed_by_page');

  // DiagnosticsRingBuffer: default snapshot() has zero URLs/messages; snapshotDetails() returns sanitized details
  const buf = new DiagnosticsRingBuffer({ windowMs: 10000, maxDetailEntries: 5 });
  buf.recordNetwork({
    resourceType: 'Fetch',
    status: 500,
    method: 'POST',
    url: 'https://api.example.com/users/507f1f77bcf86cd799439011/orders?token=SECRET_Q',
    errorText: 'net::ERR_FAILED Bearer eyJhbGciOiJIUzI1NiJ9.aaa.bbb',
  });
  buf.recordConsole({
    level: 'error',
    errorKind: 'TypeError',
    message: 'Failed for user@corp.com with password=mySecret999 order 12345678',
  });

  const aggOnly = buf.snapshot();
  assert.equal(aggOnly.details, undefined, 'default snapshot() must remain aggregate-only');
  assert.ok(!JSON.stringify(aggOnly).includes('api.example.com'));

  const withDetails = buf.snapshot(undefined, { includeDetails: true });
  assert.ok(withDetails.details);
  assert.equal(withDetails.details.networkErrors.length, 1);
  assert.equal(withDetails.details.networkErrors[0].url, 'https://api.example.com/users/[redacted]/orders');
  assert.ok(!JSON.stringify(withDetails).includes('SECRET_Q'));
  assert.ok(!JSON.stringify(withDetails).includes('eyJhbGciOiJIUzI1NiJ9'));
  assert.ok(!JSON.stringify(withDetails).includes('user@corp.com'));
  assert.ok(!JSON.stringify(withDetails).includes('mySecret999'));
  assert.ok(!JSON.stringify(withDetails).includes('12345678'));
  assert.ok(withDetails.details.consoleMessages[0].message.includes('[redacted]'));

  // Privacy curtain hides opt-in details too
  buf.setPrivacyCurtain(true);
  assert.equal(buf.snapshot(undefined, { includeDetails: true }).details, undefined);

  // Extension channel diagnostic errors MUST increment tab._diagErrSeq (W-12)
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'off' } });
  const extBrowser = { key: 'bext', name: 'Chrome (ext)', source: 'extension', status: 'connected', cdp: { closed: false, send: async () => ({}) } };
  const extTab = lane.tabFor(extBrowser, { targetId: 'ext-diag-1', title: 'Ext', url: 'https://app.test' });
  extTab.sessionId = 'sess-ext-diag';
  lane.bySession.set(extTab.sessionId, extTab);
  assert.equal(extTab._diagErrSeq, 0);
  lane.onEvent(extBrowser, { sessionId: extTab.sessionId, method: 'Network.responseReceived', params: { type: 'Fetch', statusClass: '5xx' } });
  assert.equal(extTab._diagErrSeq, 1);
  lane.onEvent(extBrowser, { sessionId: extTab.sessionId, method: 'Network.loadingFailed', params: { type: 'XHR' } });
  assert.equal(extTab._diagErrSeq, 2);
  lane.onEvent(extBrowser, { sessionId: extTab.sessionId, method: 'Runtime.exceptionThrown', params: { exceptionDetails: { exception: { className: 'TypeError' } } } });
  assert.equal(extTab._diagErrSeq, 3);
  lane.onEvent(extBrowser, { sessionId: extTab.sessionId, method: 'DSH.errorTick', params: {} });
  assert.equal(extTab._diagErrSeq, 4);
});

// ============================================================================
// 6. W-11 & W6R-02: viewportIds priority, single spill, ARIA states in nodeLine
// ============================================================================
test('budgetBrowserOutline prioritizes viewportIds over earlier offscreen main controls, spills at most once, and nodeLine outputs extended ARIA states', async () => {
  // Extended ARIA states
  const ariaLine = nodeLine({
    role: { value: 'button' },
    properties: [
      { name: 'pressed', value: { value: 'true' } },
      { name: 'invalid', value: { value: 'true' } },
      { name: 'readonly', value: { value: true } },
      { name: 'required', value: { value: true } },
      { name: 'busy', value: { value: true } },
      { name: 'haspopup', value: { value: 'listbox' } },
    ],
  }, 'Filter');
  for (const tok of ['pressed', 'readonly', 'required', 'invalid', 'busy', 'haspopup=listbox']) {
    assert.ok(ariaLine.includes(tok), `nodeLine should include ${tok}, got: ${ariaLine}`);
  }

  // 1,200-line outline; target button at row 900 is inside viewportIds
  const lines = [{ key: 'main', id: 't1:1', depth: 0, role: 'main', text: 'main "Catalog"' }];
  for (let i = 0; i < 400; i++) {
    const rowId = `t1:${100 + i * 3}`;
    const btnId = `t1:${101 + i * 3}`;
    lines.push({ key: rowId, id: rowId, depth: 1, role: 'row', text: 'row' });
    lines.push({ key: `txt-${i}`, id: '', depth: 2, role: 'StaticText', text: `text "Item SKU-${i}"`, plain: `Item SKU-${i}` });
    lines.push({ key: btnId, id: btnId, depth: 2, role: 'button', text: `button "Buy ${i}"` });
  }
  const targetRow = 300;
  const targetBtnId = `t1:${101 + targetRow * 3}`;
  let saveCalls = 0;
  const res = await budgetBrowserOutline(lines, {
    header: 'tab t1 · Chrome · "Catalog" · https://shop.test',
    maxLines: 60,
    maxBytes: 4000,
    viewportIds: new Set([targetBtnId]),
    save: async () => { saveCalls++; return '/tmp/fake-spill.json'; },
  });
  assert.ok(res.text.includes(`Buy ${targetRow}`), 'in-viewport button at line ~900 must be preserved over offscreen earlier controls');
  assert.ok(res.text.includes(`Item SKU-${targetRow}`), 'parent row identifying label must be preserved with viewport button');
  assert.ok(saveCalls <= 1, `save() must be called at most once across Pass 1 -> Pass 2, got ${saveCalls}`);
});

// ============================================================================
// 7. R3-04: Hidden plain text filtering vs legitimate assistive labels, Chinese & Emoji
// ============================================================================
test('R3-04: buildOutline filters visually hidden plain text while strictly preserving assistive labels, Chinese text, and combined Emoji', () => {
  const nodes = [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'R3-04 Fixture' }, childIds: ['2', '3', '4', '5', '6', '7', '8', '9', '10', '11'] },
    // Visible transparent-bg Chinese + combined Emoji + flags
    { nodeId: '2', role: { value: 'paragraph' }, backendDOMNodeId: 102, childIds: ['2t'] },
    { nodeId: '2t', role: { value: 'StaticText' }, name: { value: '透明底中文正常可见 👨‍👩‍👧‍👦 👩🏽‍💻 🇨🇳 🇺🇸' }, backendDOMNodeId: 1020 },
    // 5 hidden plain-text paragraphs (opacity:0, clip-path:inset(100%), offscreen, color:transparent, transform:scale(0))
    { nodeId: '3', role: { value: 'paragraph' }, backendDOMNodeId: 103, childIds: ['3t'] },
    { nodeId: '3t', role: { value: 'StaticText' }, name: { value: 'HIDDEN_OPACITY_MARKER' }, backendDOMNodeId: 1030 },
    { nodeId: '4', role: { value: 'paragraph' }, backendDOMNodeId: 104, childIds: ['4t'] },
    { nodeId: '4t', role: { value: 'StaticText' }, name: { value: 'HIDDEN_CLIP_MARKER' }, backendDOMNodeId: 1040 },
    { nodeId: '5', role: { value: 'paragraph' }, backendDOMNodeId: 105, childIds: ['5t'] },
    { nodeId: '5t', role: { value: 'StaticText' }, name: { value: 'HIDDEN_OFFSCREEN_MARKER' }, backendDOMNodeId: 1050 },
    { nodeId: '6', role: { value: 'paragraph' }, backendDOMNodeId: 106, childIds: ['6t'] },
    { nodeId: '6t', role: { value: 'StaticText' }, name: { value: 'HIDDEN_TRANSPARENT_MARKER' }, backendDOMNodeId: 1060 },
    { nodeId: '7', role: { value: 'paragraph' }, backendDOMNodeId: 107, childIds: ['7t'] },
    { nodeId: '7t', role: { value: 'StaticText' }, name: { value: 'HIDDEN_SCALE_ZERO_MARKER' }, backendDOMNodeId: 1070 },
    // Direct backendNodeId match (e.g., overlapping text hidden paragraph)
    { nodeId: '8', role: { value: 'paragraph' }, backendDOMNodeId: 108, childIds: ['8t'] },
    { nodeId: '8t', role: { value: 'StaticText' }, name: { value: 'DUPLICATE_TEXT' }, backendDOMNodeId: 1080 },
    { nodeId: '9', role: { value: 'paragraph' }, backendDOMNodeId: 109, childIds: ['9t'] },
    { nodeId: '9t', role: { value: 'StaticText' }, name: { value: 'DUPLICATE_TEXT' }, backendDOMNodeId: 1090 },
    // Legitimate assistive labels on interactive controls (MUST BE PRESERVED!)
    { nodeId: '10', role: { value: 'button' }, name: { value: '关闭弹窗 Close Dialog' }, backendDOMNodeId: 110, childIds: ['10t'] },
    { nodeId: '10t', role: { value: 'StaticText' }, name: { value: '关闭弹窗 Close Dialog' }, backendDOMNodeId: 1100 },
    { nodeId: '11', role: { value: 'textbox' }, name: { value: '电子邮箱地址' }, backendDOMNodeId: 111 },
  ];

  const hiddenPlainTexts = new Map([
    ['HIDDEN_OPACITY_MARKER', 1],
    ['HIDDEN_CLIP_MARKER', 1],
    ['HIDDEN_OFFSCREEN_MARKER', 1],
    ['HIDDEN_TRANSPARENT_MARKER', 1],
    ['HIDDEN_SCALE_ZERO_MARKER', 1],
  ]);
  const hiddenBackendNodeIds = new Set([108]);

  const ol = buildOutline(nodes, b => (b ? `t1:${b}` : ''), 500, { hiddenPlainTexts, hiddenBackendNodeIds });
  const text = ol.allLines.map(l => l.text).join('\n');

  assert.ok(text.includes('透明底中文正常可见 👨‍👩‍👧‍👦 👩🏽‍💻 🇨🇳 🇺🇸'), 'visible Chinese + combined Emoji + flags must stay verbatim');
  for (const hidden of ['HIDDEN_OPACITY_MARKER', 'HIDDEN_CLIP_MARKER', 'HIDDEN_OFFSCREEN_MARKER', 'HIDDEN_TRANSPARENT_MARKER', 'HIDDEN_SCALE_ZERO_MARKER']) {
    assert.ok(!text.includes(hidden), `default outline must filter ${hidden}`);
  }
  // Duplicate text: hidden node 108 filtered, visible node 109 kept!
  assert.equal(ol.allLines.filter(l => l.plain === 'DUPLICATE_TEXT').length, 1, 'only the hidden duplicate occurrence should be filtered');
  // Assistive labels on button & textbox preserved
  assert.ok(text.includes('button "关闭弹窗 Close Dialog"'), 'button assistive name must be preserved');
  assert.ok(text.includes('textbox "电子邮箱地址"'), 'sr-only label naming textbox must be preserved');
  assert.ok(ol.filteredHiddenTextCount >= 6);
});

// ============================================================================
// 8. R3-01 & R3-05: BiDi unified sensitive guard, trace sanitization, batchState, findTab, scroll_until cross-page stop
// ============================================================================
test('R3-01 & R3-05: BiDi tabs enforce HIGH_RISK_CLASS_A, zero-plaintext trace, batchState, BROWSER_BIDI_UNSUPPORTED, and scroll_until pageChanged hard stop', async () => {
  const traceDir = await mkdtemp(path.join(os.tmpdir(), 'wcu-w6-bidi-trace-'));
  try {
    const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on', WCU_CONTROL_DIR: traceDir } });
    const bidiTab = {
      key: 'tff1234567890abcd',
      context: 'ctx-ff-1',
      ids: new Map([[1, 'sh-pwd'], [2, 'sh-normal'], [3, 'sh-btn']]),
      byShared: new Map([['sh-pwd', 1], ['sh-normal', 2], ['sh-btn', 3]]),
      url: 'https://bank.example/login?token=FF_SECRET_TOK',
      title: 'Bank Login',
      dialog: null,
      closed: false,
    };

    let dispatchedActions = [];
    let currentFocused = 'sh-pwd';
    let currentDocToken = 'doc-tok-1';
    let currentUrl = bidiTab.url;
    let scrollYVal = 0;
    let simulateNavOnScroll = null;

    const mockBidi = {
      key: 'bffmock',
      tabs: new Map([[bidiTab.key, bidiTab]]),
      connection: { closed: false },
      describe: t => ({ id: t.key, title: t.title, url: t.url, browser: 'bffmock' }),
      refresh: async () => {},
      call: async (tab, fn, fnArgs = [], sharedId) => {
        const src = String(fn);
        if (src.includes('__dshBidiDocToken')) {
          return { url: currentUrl, title: tab.title, docToken: currentDocToken };
        }
        if (src.includes('bidiInspectSensitiveTarget')) {
          const target = sharedId ?? currentFocused;
          if (target === 'sh-pwd') {
            return { connected: true, sensitive: true, isField: true, tag: 'input', role: 'textbox', inputType: 'password', name: 'password', id: 'pwd', ariaLabel: 'Password' };
          }
          if (target === 'sh-normal') {
            return { connected: true, sensitive: false, isField: true, tag: 'input', role: 'textbox', inputType: 'text', name: 'username', id: 'user', ariaLabel: 'Username' };
          }
          return { connected: true, sensitive: false, isField: false, tag: 'button', role: 'button', buttonText: 'Submit' };
        }
        if (src.includes('bidiScrollMetrics')) {
          return { x: 0, y: scrollYVal, atTop: scrollYVal <= 2, atBottom: scrollYVal >= 2000, clipBox: { left: 0, top: 0, right: 1280, bottom: 720 } };
        }
        if (src.includes('bidiScrollStep')) {
          scrollYVal += Number(fnArgs[1] || 0);
          if (simulateNavOnScroll === 'replace') {
            currentDocToken = 'doc-tok-2';
            currentUrl = 'https://bank.example/login?token=FF_SECRET_TOK';
            tab.url = currentUrl;
          } else if (simulateNavOnScroll === 'pushState') {
            currentUrl = 'https://bank.example/account/dashboard';
            tab.url = currentUrl;
          }
          return [0, scrollYVal];
        }
        if (src.includes('bidiCheckElementVisibleAndRow')) {
          return { visible: scrollYVal >= 800, rowKey: 'ROW-9', text: 'ROW-9 Target Item' };
        }
        return null;
      },
      outline: async tab => ({
        title: tab.title,
        url: tab.url,
        rows: [
          { id: `${tab.key}:3`, role: 'button', name: 'Target Item', value: '', states: [] },
        ],
        lines: [`[${tab.key}:3] button "Target Item"`],
        truncated: false,
        iframes: 0,
      }),
      run: async (action, args) => {
        dispatchedActions.push({ action, args });
        if (action === 'locate') throw new Error('BROWSER_BIDI_UNSUPPORTED: locate is not supported');
        if (action === 'click' && args.elementId === `${bidiTab.key}:1`) currentFocused = 'sh-pwd';
        if (action === 'click' && args.elementId === `${bidiTab.key}:2`) currentFocused = 'sh-normal';
        if (action === 'snapshot' || action === 'tree') {
          return {
            meta: { ok: true, action, channel: 'browser', backend: 'bidi', tab: mockBidi.describe(bidiTab), v7: { v: 1, backend: 'bidi', dispatch: 'not_sent', outcome: 'confirmed', downgraded: ['bidi_iframes_skipped'] } },
            text: `Tab [${bidiTab.key}] "Bank Login" ${bidiTab.url}\n[${bidiTab.key}:address] address\n[${bidiTab.key}:3] button "Submit"`,
          };
        }
        return { meta: { ok: true, action, channel: 'browser', backend: 'bidi', tab: mockBidi.describe(bidiTab) }, text: '' };
      },
    };
    lane.bidiBackend = async () => mockBidi;
    lane.bidi = mockBidi;

    const req = { traceScope: { sessionId: 'sess-ff', turn: 1 } };

    // R3-01a: Clicking password field succeeds and marks sensitive focus + manual_barrier in turn trace
    await lane.run('click', { elementId: `${bidiTab.key}:1` }, req);
    assert.equal(dispatchedActions.length, 1);

    // R3-01b: set_value, type_text, keypress ('a', 'Enter') on password field MUST ALL be rejected pre-dispatch with HIGH_RISK_CLASS_A and 0 dispatches!
    dispatchedActions = [];
    for (const [act, aArgs] of [
      ['set_value', { elementId: `${bidiTab.key}:1`, value: 'MySecretPwd!' }],
      ['type_text', { browserTab: bidiTab.key, text: 'MySecretPwd!' }],
      ['keypress', { browserTab: bidiTab.key, keys: ['a'] }],
      ['keypress', { browserTab: bidiTab.key, keys: ['Enter'] }],
    ]) {
      let caught = null;
      try { await lane.run(act, aArgs, req); } catch (e) { caught = e; }
      assert.ok(caught, `BiDi ${act} on password field must throw HIGH_RISK_CLASS_A`);
      assert.equal(caught.code, 'HIGH_RISK_CLASS_A');
      assert.equal(caught.v7?.dispatch, 'not_sent');
      assert.equal(caught.v7?.outcome, 'rejected');
    }
    assert.equal(dispatchedActions.length, 0, 'ZERO sensitive input events may reach Firefox BiDi');

    // Escape is still allowed to dismiss/exit
    await lane.run('keypress', { browserTab: bidiTab.key, keys: ['Escape'] }, req);
    assert.equal(dispatchedActions.length, 1);

    // Normal field succeeds as positive control!
    dispatchedActions = [];
    await lane.run('click', { elementId: `${bidiTab.key}:2` }, req);
    await lane.run('set_value', { elementId: `${bidiTab.key}:2`, value: 'alice_user' }, req);
    await lane.run('type_text', { browserTab: bidiTab.key, text: '123' }, req);
    await lane.run('keypress', { browserTab: bidiTab.key, keys: ['Enter'] }, req);
    assert.equal(dispatchedActions.length, 4, 'normal non-sensitive field must work normally in Firefox BiDi');

    // Verify turn-trace.jsonl has manual_barrier, ZERO plaintext password, ZERO printable keys!
    const traceRaw = await readFile(path.join(traceDir, 'turn-trace.jsonl'), 'utf8');
    const traceRecords = traceRaw.trim().split('\n').map(l => JSON.parse(l));
    assert.ok(traceRecords.some(r => r.sensitive === true && r.barrierType === 'manual_barrier'), 'trace must record manual_barrier for sensitive password field');
    assert.ok(!traceRaw.includes('MySecretPwd!'), 'trace must NEVER contain password plaintext');
    assert.ok(!traceRaw.includes('alice_user'), 'trace must NEVER contain set_value plaintext');
    assert.ok(!traceRaw.includes('FF_SECRET_TOK'), 'trace must NEVER contain raw URL token');
    assert.ok(!traceRecords.some(r => r.action === 'keypress' && r.key === 'a'), 'trace must NEVER contain printable keypress');

    // R3-04 BiDi viewMode='content' graceful downgrade when DOM extraction unavailable/returns null
    const snapContent = await lane.run('snapshot', { browserTab: bidiTab.key, viewMode: 'content' }, req);
    assert.equal(snapContent.meta.viewMode, 'content');
    assert.equal(snapContent.meta.viewModeDegraded, true);
    assert.ok(snapContent.meta.v7.downgraded.includes('content_view_unsupported'));
    assert.ok(!snapContent.meta.tab.url.includes('FF_SECRET_TOK'), 'BiDi tab URL token must be redacted');

    // R3-05a: findTab on existing BiDi tab throws BROWSER_BIDI_UNSUPPORTED (NEVER BROWSER_TAB_NOT_FOUND!)
    let findTabErr = null;
    try { await lane.findTab(bidiTab.key, req); } catch (e) { findTabErr = e; }
    assert.ok(findTabErr);
    assert.equal(findTabErr.code, 'BROWSER_BIDI_UNSUPPORTED');

    // R3-05b: batchState on existing BiDi tab succeeds and returns live state
    const bs = await lane.batchState({ browserTab: bidiTab.key }, req);
    assert.equal(bs.backend, 'bidi');
    assert.equal(bs.url, currentUrl);
    assert.equal(bs.document, 'doc-tok-1');
    assert.equal(bs.closed, false);

    // R3-05c: scroll_until succeeds on BiDi when scrolling reveals target
    scrollYVal = 0;
    simulateNavOnScroll = null;
    const foundScroll = await lane.run('scroll_until', { browserTab: bidiTab.key, find: { text: 'Target Item' }, deltaY: 450, maxScrolls: 5 }, req);
    assert.equal(foundScroll.meta.matched, true);
    assert.equal(foundScroll.meta.elementId, `${bidiTab.key}:3`);
    assert.equal(foundScroll.meta.scrollsPerformed, 2);

    // R3-05d: scroll_until hard-stops with pageChanged=true on location.replace (docToken change)
    scrollYVal = 0;
    simulateNavOnScroll = 'replace';
    const navReplace = await lane.run('scroll_until', { browserTab: bidiTab.key, find: { text: 'Target Item' }, deltaY: 450, maxScrolls: 5 }, req);
    assert.equal(navReplace.meta.matched, false);
    assert.equal(navReplace.meta.pageChanged, true);
    assert.equal(navReplace.meta.reason, 'page_changed_during_scroll');
    assert.equal(navReplace.meta.scrollsPerformed, 1);

    // R3-05e: scroll_until hard-stops with pageChanged=true on pushState (pathname change)
    scrollYVal = 0;
    currentUrl = 'https://bank.example/catalog/list';
    bidiTab.url = currentUrl;
    simulateNavOnScroll = 'pushState';
    const navPush = await lane.run('scroll_until', { browserTab: bidiTab.key, find: { text: 'Target Item' }, deltaY: 450, maxScrolls: 5 }, req);
    assert.equal(navPush.meta.matched, false);
    assert.equal(navPush.meta.pageChanged, true);
    assert.equal(navPush.meta.reason, 'page_changed_during_scroll');
    assert.equal(navPush.meta.scrollsPerformed, 1);
  } finally {
    await rm(traceDir, { recursive: true, force: true }).catch(() => {});
  }
});

// ============================================================================
// 9. R3-03: focusTabByKey strict session & browser ownership checks + child tab inheritance
// ============================================================================
test('R3-03: focusTabByKey enforces session_mismatch, browser_mismatch, requireSessionOwner, and child popup ownership inheritance', async () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  let bringCalls = 0;
  const browser = {
    key: 'agent',
    name: 'Chrome',
    source: 'agent',
    status: 'connected',
    cdp: { closed: false, send: async () => { bringCalls++; return {}; } },
  };
  const tabA = lane.tabFor(browser, { targetId: 'tgt-r3-a', title: 'A', url: 'https://a.test' });
  tabA.sessionId = 's-a';
  tabA.ownerSessionId = 'sess-A';
  const unownedTab = lane.tabFor(browser, { targetId: 'tgt-r3-u', title: 'U', url: 'https://u.test' });
  unownedTab.sessionId = 's-u';

  // Target.targetCreated popup inherits ownerSessionId from opener
  lane.onEvent(browser, {
    method: 'Target.targetCreated',
    params: { targetInfo: { targetId: 'tgt-r3-child', type: 'page', openerId: 'tgt-r3-a', title: 'Child', url: 'https://a.test/child' } },
  });
  const childTab = lane.byTarget.get('tgt-r3-child');
  assert.ok(childTab);
  assert.equal(childTab.ownerSessionId, 'sess-A', 'child popup must inherit opener ownerSessionId');

  // Cross-session rejected on both parent & child with 0 CDP calls
  assert.equal((await lane.focusTabByKey(tabA.key, { sessionId: 'sess-B' })).reason, 'session_mismatch');
  assert.equal((await lane.focusTabByKey(childTab.key, { sessionId: 'sess-B' })).reason, 'session_mismatch');
  assert.equal((await lane.focusTabByKey(tabA.key, { sessionId: '' })).reason, 'session_mismatch');
  assert.equal((await lane.focusTabByKey(tabA.key, { sessionId: 'sess-A', browserId: 'wrong-browser' })).reason, 'browser_mismatch');
  assert.equal((await lane.focusTabByKey(tabA.key, { sessionId: 'sess-A', browserId: '' })).reason, 'browser_mismatch');
  assert.equal((await lane.focusTabByKey(unownedTab.key, { sessionId: 'sess-A', requireSessionOwner: true })).reason, 'session_mismatch');
  assert.equal((await lane.focusTabByKey('tmissing1234', { sessionId: 'sess-A' })).reason, 'tab_not_found');
  assert.equal(bringCalls, 0, 'all rejected focusTabByKey calls must execute 0 CDP calls');

  // Same session + matching browser succeeds
  const okRes = await lane.focusTabByKey(tabA.key, { sessionId: 'sess-A', browserId: 'agent', requireSessionOwner: true });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.focused, true);
  assert.equal(bringCalls, 1);
});

// ============================================================================
// 10. W6R-04 #2/#5, W-07, W-08: capture focus suspend, fullPage bounds, sr-only 1x1 hit, Popper skip scrollIntoView
// ============================================================================
test('screenshot suspends/restores focus emulation, supports capped fullPage, sr-only 1x1 quad hits, and pointFor skips scrollIntoView when in viewport', async () => {
  // sr-only 1x1px quad allowed in clipQuadToViewport & sampleQuadPoints
  const srOnlyQuad = [100, 100, 101, 100, 101, 101, 100, 101];
  assert.ok(clipQuadToViewport(srOnlyQuad, 1280, 720).length >= 3, '1x1px sr-only control must not be discarded as invisible');
  const srPts = sampleQuadPoints(srOnlyQuad, { width: 1280, height: 720 });
  assert.equal(srPts.length, 1);
  assert.equal(clipQuadToViewport([100, 100, 100, 100, 100, 100, 100, 100], 1280, 720).length, 0, '0x0 degenerate quad stays empty');

  // Comfortably in viewport helper
  assert.equal(isQuadComfortablyInViewport([200, 180, 380, 180, 380, 216, 200, 216], 1280, 720), true);
  assert.equal(isQuadComfortablyInViewport([200, -50, 380, -50, 380, 10, 200, 10], 1280, 720), false);

  // Mock CDP to verify: (a) capture suspends & restores focus emulation, (b) fullPage caps >12000px & sets captureBeyondViewport, (c) pointFor skips scrollIntoViewIfNeeded
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'off' } });
  const cdpLog = [];
  // Minimal valid 24-byte PNG header with 800x600 IHDR dimensions
  const fakePng = Buffer.alloc(32);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(fakePng, 0);
  fakePng.writeUInt32BE(800, 16);
  fakePng.writeUInt32BE(600, 20);

  const browser = {
    key: 'agent',
    name: 'Mock',
    source: 'agent',
    status: 'connected',
    headless: false,
    cdp: {
      closed: false,
      send: async (method, params) => {
        cdpLog.push({ method, params });
        if (method === 'Page.getLayoutMetrics') {
          return {
            cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 720, scale: 1 },
            cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 720 },
            cssContentSize: { width: 1280, height: 25000 },
          };
        }
        if (method === 'Runtime.evaluate') return { result: { value: 1 } };
        if (method === 'Page.captureScreenshot') return { data: fakePng.toString('base64') };
        if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-1' } };
        if (method === 'Runtime.callFunctionOn') return { result: { value: true } };
        if (method === 'DOM.getContentQuads') return { quads: [[200, 180, 380, 180, 380, 216, 200, 216]] };
        if (method === 'DOM.getNodeForLocation') return { backendNodeId: 77 };
        return {};
      },
    },
  };
  const tab = lane.tabFor(browser, { targetId: 'tgt-shot-1', title: 'Shot', url: 'https://page.test' });
  tab.sessionId = 'sess-shot-1';
  tab.mainFrameId = 'main';
  tab.document = 'doc-shot';
  tab.frames = new Map([['main', { id: 'main', parentId: null, sessionId: tab.sessionId, document: 'doc-shot', url: tab.url }]]);

  // Verify controlled fullPage + Emulation.setFocusEmulationEnabled(false -> true)
  const shot = await lane.screenshot(tab, 1280, { fullPage: true });
  assert.equal(shot.fullPage, true);
  assert.equal(shot.fullPageTruncated, true, '25000px height must be capped at 12000px');
  const emulCalls = cdpLog.filter(c => c.method === 'Emulation.setFocusEmulationEnabled');
  assert.equal(emulCalls.length, 2);
  assert.equal(emulCalls[0].params.enabled, false, 'must suspend focus emulation before captureScreenshot');
  assert.equal(emulCalls[1].params.enabled, true, 'must restore focus emulation in finally');
  const capCall = cdpLog.find(c => c.method === 'Page.captureScreenshot');
  assert.equal(capCall.params.captureBeyondViewport, true);
  assert.equal(capCall.params.clip.height, 12000);

  // fullPage + clip conflict rejected
  await assert.rejects(() => lane.screenshot(tab, 1280, { fullPage: true, clip: { x: 0, y: 0, width: 100, height: 100 } }), /INVALID_ARGUMENTS/);

  // pointFor on already-visible Popper dropdown item must NOT call DOM.scrollIntoViewIfNeeded
  cdpLog.length = 0;
  const nodeRef = { frameId: 'main', document: 'doc-shot', sessionId: tab.sessionId, backendNodeId: 77 };
  await lane.pointFor(tab, nodeRef);
  assert.equal(cdpLog.some(c => c.method === 'DOM.scrollIntoViewIfNeeded'), false, 'already-visible element must skip scrollIntoViewIfNeeded');
});

test('capture progressive backoff, hard 25s deadline, document/session pinning, and fail-fast error handling (virtual clock)', async () => {
  const flushMicrotasks = async (rounds = 8) => {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
  };
  const fakePng = Buffer.alloc(32);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(fakePng, 0);
  fakePng.writeUInt32BE(800, 16);
  fakePng.writeUInt32BE(600, 20);
  const fakeB64 = fakePng.toString('base64');

  const makeMockEnv = (onSend, { source = 'extension' } = {}) => {
    const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'off' } });
    const browser = {
      key: source === 'extension' ? 'ext' : 'agent',
      name: 'MockBrowser',
      source,
      status: 'connected',
      headless: false,
      cdp: { closed: false, send: onSend },
    };
    const tab = lane.tabFor(browser, { targetId: `tgt-cap-${Math.random().toString(36).slice(2)}`, title: 'Bg', url: 'https://bg.test/doc1' });
    tab.sessionId = 's1';
    lane.setBrowserSession(browser, 's1', tab);
    tab.mainFrameId = 'main';
    tab.document = 'doc1';
    tab.documentVersion = 1;
    tab.navSeq = 0;
    tab.frames = new Map([['main', { id: 'main', parentId: null, sessionId: 's1', document: 'doc1', url: tab.url }]]);
    return { lane, browser, tab };
  };

  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    // (a) Real default viewport schedule [500, 1000, 1500, 2000, 3000]: asks #1-#3 stay stalled,
    // ask #4 at t=3000ms wakes compositor and resolves ask #1; focus emulation suspends & restores once.
    {
      const emul = [];
      const capEvents = [];
      const resolvers = [];
      const t0 = Date.now();
      const { lane, tab } = makeMockEnv((method, params, sid, timeoutMs) => {
        if (method === 'Emulation.setFocusEmulationEnabled') {
          emul.push({ enabled: params.enabled, sid });
          return Promise.resolve({});
        }
        if (method === 'Page.captureScreenshot') {
          capEvents.push({ at: Date.now() - t0, sid, timeoutMs });
          return new Promise(resolve => {
            resolvers.push(resolve);
            if (resolvers.length === 4) {
              resolvers[0]({ data: fakeB64 });
            }
          });
        }
        return Promise.resolve({});
      });
      const promise = lane.capture(tab, { format: 'png' });
      await flushMicrotasks();
      assert.equal(capEvents.length, 1);
      assert.deepEqual(capEvents[0], { at: 0, sid: 's1', timeoutMs: 25000 });

      mock.timers.tick(500);
      await flushMicrotasks();
      assert.equal(capEvents.length, 2);
      assert.deepEqual(capEvents[1], { at: 500, sid: 's1', timeoutMs: 24500 });

      mock.timers.tick(1000);
      await flushMicrotasks();
      assert.equal(capEvents.length, 3);
      assert.deepEqual(capEvents[2], { at: 1500, sid: 's1', timeoutMs: 23500 });

      mock.timers.tick(1500);
      await flushMicrotasks();
      const out = await promise;
      assert.equal(out, fakeB64);
      assert.equal(capEvents.length, 4);
      assert.deepEqual(capEvents[3], { at: 3000, sid: 's1', timeoutMs: 22000 });
      assert.deepEqual(emul, [{ enabled: false, sid: 's1' }, { enabled: true, sid: 's1' }]);
    }

    // (b) Never-settling CDP requests hit the hard 25000ms screenshot-wait deadline (separate from
    // focus-emulation suspend latency), ignore late answers arriving after deadline, and restore focus on s1.
    {
      const emul = [];
      const capEvents = [];
      const lateResolvers = [];
      const t0 = Date.now();
      const { lane, tab } = makeMockEnv((method, params, sid, timeoutMs) => {
        if (method === 'Emulation.setFocusEmulationEnabled') {
          emul.push({ enabled: params.enabled, sid, at: Date.now() - t0 });
          if (params.enabled === false) {
            return new Promise(resolve => setTimeout(() => resolve({}), 400));
          }
          return Promise.resolve({});
        }
        if (method === 'Page.captureScreenshot') {
          capEvents.push({ at: Date.now() - t0, sid, timeoutMs });
          return new Promise(resolve => { lateResolvers.push(resolve); });
        }
        return Promise.resolve({});
      });
      let settled = false;
      let caught = null;
      const promise = lane.capture(tab, { format: 'png' }).then(
        () => { settled = true; },
        err => { settled = true; caught = err; },
      );
      await flushMicrotasks();
      // Focus suspend takes 400ms; screenshot budget starts AFTER focus suspend.
      mock.timers.tick(400);
      await flushMicrotasks();
      assert.equal(capEvents.length, 1);
      assert.deepEqual(capEvents[0], { at: 400, sid: 's1', timeoutMs: 25000 });

      // Advance through all 5 retries (total 6 asks at +0, +500, +1500, +3000, +5000, +8000).
      for (const step of [500, 1000, 1500, 2000, 3000]) {
        mock.timers.tick(step);
        await flushMicrotasks();
      }
      assert.deepEqual(capEvents.map(e => e.at - 400), [0, 500, 1500, 3000, 5000, 8000]);
      assert.deepEqual(capEvents.map(e => e.timeoutMs), [25000, 24500, 23500, 22000, 20000, 17000]);

      // Still waiting at 24999ms into screenshot budget (t = 400 + 24999).
      mock.timers.tick(16999);
      await flushMicrotasks();
      assert.equal(settled, false, 'must not time out before the 25000ms screenshot wait budget');

      // Exact hard deadline at +25000ms fires even though every CDP promise never settled.
      mock.timers.tick(1);
      await flushMicrotasks();
      await promise;
      assert.equal(settled, true);
      assert.match(String(caught?.message ?? ''), /BROWSER_TIMEOUT: Page\.captureScreenshot did not answer within 25000 ms/);
      assert.equal(capEvents.length, 6, 'must not send extra asks after maxAsks');
      assert.deepEqual(emul.map(e => [e.enabled, e.sid]), [[false, 's1'], [true, 's1']]);

      // Late resolution after deadline must be harmlessly ignored.
      for (const r of lateResolvers) r({ data: fakeB64 });
      await flushMicrotasks();
    }

    // (c) Navigation mid-capture (P1-1 forward + reverse):
    //   - Page.frameNavigated doc1->doc2 at 1180ms aborts immediately (no 1500ms retry sent to doc2)
    //   - Late doc1 response resolving after navigation is rejected, not delivered
    //   - Still-live session s1 restores focus emulation
    {
      const emul = [];
      const capEvents = [];
      const resolvers = [];
      const { lane, browser, tab } = makeMockEnv((method, params, sid) => {
        if (method === 'Emulation.setFocusEmulationEnabled') {
          emul.push({ enabled: params.enabled, sid });
          return Promise.resolve({});
        }
        if (method === 'Page.captureScreenshot') {
          capEvents.push({ doc: tab.document, sid });
          return new Promise(resolve => { resolvers.push(resolve); });
        }
        return Promise.resolve({});
      });
      let caught = null;
      const promise = lane.capture(tab, { format: 'png' }).catch(err => { caught = err; });
      await flushMicrotasks();
      mock.timers.tick(500);
      await flushMicrotasks();
      assert.equal(capEvents.length, 2);

      mock.timers.tick(680); // t = 1180ms
      lane.onEvent(browser, {
        method: 'Page.frameNavigated',
        sessionId: 's1',
        params: { frame: { id: 'main', loaderId: 'doc2', url: 'https://bg.test/doc2' } },
      });
      // Even if ask #1 resolves immediately after navigation, it must be rejected.
      resolvers[0]({ data: fakeB64 });
      await flushMicrotasks();
      await promise;
      assert.equal(caught?.code, 'BROWSER_VIEWPORT_CHANGED', 'navigation mid-capture must abort with VIEWPORT_CHANGED');
      assert.equal(capEvents.length, 2, 'must never dispatch retry #3 onto doc2');
      assert.deepEqual(emul, [{ enabled: false, sid: 's1' }, { enabled: true, sid: 's1' }]);

      // Advance past old retry & deadline windows to prove no stray retries fire.
      mock.timers.tick(30000);
      await flushMicrotasks();
      assert.equal(capEvents.length, 2);
    }

    // (d) Full screenshot() + adaptive JPEG recapture must NOT swallow navigation in JPEG catch
    {
      const largePng = Buffer.alloc(280 * 1024);
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(largePng, 0);
      largePng.writeUInt32BE(1280, 16);
      largePng.writeUInt32BE(720, 20);
      const largePngB64 = largePng.toString('base64');
      let capCalls = 0;
      let markJpegStarted;
      const jpegStarted = new Promise(resolve => { markJpegStarted = resolve; });
      const { lane, browser, tab } = makeMockEnv((method, params) => {
        if (method === 'Page.getLayoutMetrics') {
          return Promise.resolve({
            cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 720, scale: 1 },
            cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 720 },
            cssContentSize: { width: 1280, height: 720 },
          });
        }
        if (method === 'Runtime.evaluate') return Promise.resolve({ result: { value: 1 } });
        if (method === 'Page.captureScreenshot') {
          capCalls++;
          if (params.format === 'png') return Promise.resolve({ data: largePngB64 });
          markJpegStarted();
          return new Promise(() => {});
        }
        return Promise.resolve({});
      }, { source: 'agent' });
      let caught = null;
      const promise = lane.screenshot(tab, 1280, {}).catch(err => { caught = err; });
      await jpegStarted;
      await flushMicrotasks();
      mock.timers.tick(200);
      lane.onEvent(browser, {
        method: 'Page.frameNavigated',
        sessionId: 's1',
        params: { frame: { id: 'main', loaderId: 'doc2', url: 'https://bg.test/doc2' } },
      });
      await flushMicrotasks();
      await promise;
      assert.equal(capCalls, 2, 'PNG capture + JPEG recapture both attempted on doc1');
      assert.equal(caught?.code, 'BROWSER_VIEWPORT_CHANGED', 'navigation during JPEG recapture must abort screenshot instead of returning stale PNG');
    }

    // (e) Session detach mid-capture (P1-2): Target.detachedFromTarget at 1180ms aborts immediately,
    // triggers 0 Target.attachToTarget calls, 0 captures on any new session, and 0 focus-restore RPCs.
    {
      const emul = [];
      const capEvents = [];
      let attachCalls = 0;
      const { lane, browser, tab } = makeMockEnv((method, params, sid) => {
        if (method === 'Target.attachToTarget') {
          attachCalls++;
          return Promise.resolve({ sessionId: 's2' });
        }
        if (method === 'Emulation.setFocusEmulationEnabled') {
          emul.push({ enabled: params.enabled, sid });
          return Promise.resolve({});
        }
        if (method === 'Page.captureScreenshot') {
          capEvents.push({ sid });
          return new Promise(() => {});
        }
        return Promise.resolve({});
      });
      let caught = null;
      const promise = lane.capture(tab, { format: 'png' }).catch(err => { caught = err; });
      await flushMicrotasks();
      mock.timers.tick(500);
      await flushMicrotasks();
      assert.equal(capEvents.length, 2);

      mock.timers.tick(680); // t = 1180ms: detach s1 while tab.closed and cdp.closed stay false
      lane.onEvent(browser, {
        method: 'Target.detachedFromTarget',
        params: { sessionId: 's1', reason: 'target_detached' },
      });
      await flushMicrotasks();
      await promise;
      assert.equal(caught?.code, 'BROWSER_DISCONNECTED', 'detached session must abort capture with DISCONNECTED');
      assert.equal(attachCalls, 0, 'capture must NEVER auto-reattach via Target.attachToTarget');
      assert.equal(capEvents.length, 2, 'must not send retry #3 after detach');
      assert.deepEqual(emul, [{ enabled: false, sid: 's1' }], 'must not restore focus emulation after session detached');

      mock.timers.tick(30000);
      await flushMicrotasks();
      assert.equal(attachCalls, 0);
      assert.equal(capEvents.length, 2);
      assert.equal(emul.length, 1);
    }

    // (f) Non-timeout protocol error fails fast on ask #1 with zero retries and restores focus on s1
    {
      const emul = [];
      let captureCalls = 0;
      const { lane, tab } = makeMockEnv((method, params, sid) => {
        if (method === 'Emulation.setFocusEmulationEnabled') {
          emul.push({ enabled: params.enabled, sid });
          return Promise.resolve({});
        }
        if (method === 'Page.captureScreenshot') {
          captureCalls++;
          return Promise.reject(new Error('Page.captureScreenshot: Only screenshots from surface are allowed.'));
        }
        return Promise.resolve({});
      });
      await assert.rejects(
        () => lane.capture(tab, { format: 'png' }),
        /Only screenshots from surface are allowed/,
      );
      assert.equal(captureCalls, 1, 'non-timeout protocol error must not send overlapping retries');
      assert.deepEqual(emul, [{ enabled: false, sid: 's1' }, { enabled: true, sid: 's1' }]);
    }

    // (g) captureBeyondViewport uses gentler [2000, 3000, 4000] schedule (4 asks at 0, 2000, 5000, 9000ms)
    {
      const capTimes = [];
      const t0 = Date.now();
      const { lane, tab } = makeMockEnv((method) => {
        if (method === 'Emulation.setFocusEmulationEnabled') return Promise.resolve({});
        if (method === 'Page.captureScreenshot') {
          capTimes.push(Date.now() - t0);
          return capTimes.length === 4 ? Promise.resolve({ data: fakeB64 }) : new Promise(() => {});
        }
        return Promise.resolve({});
      });
      const promise = lane.capture(tab, { format: 'png', captureBeyondViewport: true });
      await flushMicrotasks();
      assert.deepEqual(capTimes, [0]);
      mock.timers.tick(1999);
      await flushMicrotasks();
      assert.deepEqual(capTimes, [0], 'fullPage must not fire retry #1 before 2000ms');
      mock.timers.tick(1);
      await flushMicrotasks();
      assert.deepEqual(capTimes, [0, 2000]);
      mock.timers.tick(3000);
      await flushMicrotasks();
      assert.deepEqual(capTimes, [0, 2000, 5000]);
      mock.timers.tick(4000);
      await flushMicrotasks();
      assert.equal(await promise, fakeB64);
      assert.deepEqual(capTimes, [0, 2000, 5000, 9000]);
    }

    // (h) P1-1: Navigation or detach during finally DSH.indicator('captured') must abort screenshot
    // on both normal and skipIfUnchanged paths (without delivering stale doc1 result or polluting caches)
    for (const scenario of [
      { name: 'normal+nav', skipIfUnchanged: false, ev: 'nav', expectCode: 'BROWSER_VIEWPORT_CHANGED' },
      { name: 'normal+detach', skipIfUnchanged: false, ev: 'detach', expectCode: 'BROWSER_DISCONNECTED' },
      { name: 'skipIfUnchanged+nav', skipIfUnchanged: true, ev: 'nav', expectCode: 'BROWSER_VIEWPORT_CHANGED' },
    ]) {
      let injectOnCaptured = !scenario.skipIfUnchanged;
      const { lane, browser, tab } = makeMockEnv((method, params) => {
        if (method === 'Page.getLayoutMetrics') {
          return Promise.resolve({
            cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600, scale: 1 },
            cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
            cssContentSize: { width: 800, height: 600 },
          });
        }
        if (method === 'Runtime.evaluate' || method === 'DSH.expression') return Promise.resolve({ result: { value: 1 } });
        if (method === 'Page.captureScreenshot') return Promise.resolve({ data: fakeB64 });
        if (method === 'DSH.indicator' && params?.status === 'captured' && injectOnCaptured) {
          if (scenario.ev === 'nav') {
            lane.onEvent(browser, {
              method: 'Page.frameNavigated',
              sessionId: 's1',
              params: { frame: { id: 'main', loaderId: 'doc2', url: 'https://bg.test/doc2' } },
            });
          } else {
            lane.onEvent(browser, {
              method: 'Target.detachedFromTarget',
              params: { sessionId: 's1', reason: 'target_detached' },
            });
          }
        }
        return Promise.resolve({});
      });
      if (scenario.skipIfUnchanged) {
        const warmup = await lane.screenshot(tab, 800, { skipIfUnchanged: true });
        assert.ok(warmup.base64, `${scenario.name}: warmup must return image`);
        injectOnCaptured = true;
      }
      let caught = null;
      await lane.screenshot(tab, 800, scenario.skipIfUnchanged ? { skipIfUnchanged: true } : {}).catch(err => { caught = err; });
      assert.equal(caught?.code, scenario.expectCode, `${scenario.name}: must reject after captured-indicator race`);
    }

    // (i) P1-2: Same-document SPA navigation (Page.navigatedWithinDocument) rejects image delivery
    // yet STILL sends DSH.indicator('captured') on the same live doc1/s1; cross-document navigation does NOT.
    for (const phase of ['during_hide', 'during_capture', 'cross_doc_during_capture']) {
      const indicatorStatuses = [];
      let attachCalls = 0;
      const { lane, browser, tab } = makeMockEnv((method, params) => {
        if (method === 'Target.attachToTarget') { attachCalls++; return Promise.resolve({ sessionId: 's2' }); }
        if (method === 'Page.getLayoutMetrics') {
          return Promise.resolve({
            cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600, scale: 1 },
            cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
            cssContentSize: { width: 800, height: 600 },
          });
        }
        if (method === 'Runtime.evaluate' || method === 'DSH.expression') return Promise.resolve({ result: { value: 1 } });
        if (method === 'DSH.indicator') {
          indicatorStatuses.push(params?.status);
          if (params?.status === 'capture' && phase === 'during_hide') {
            lane.onEvent(browser, {
              method: 'Page.navigatedWithinDocument',
              sessionId: 's1',
              params: { frameId: 'main', url: 'https://bg.test/doc1#spa' },
            });
          }
          return Promise.resolve({});
        }
        if (method === 'Page.captureScreenshot') {
          return new Promise(() => {
            if (phase === 'during_capture') {
              lane.onEvent(browser, {
                method: 'Page.navigatedWithinDocument',
                sessionId: 's1',
                params: { frameId: 'main', url: 'https://bg.test/doc1#spa2' },
              });
            } else if (phase === 'cross_doc_during_capture') {
              lane.onEvent(browser, {
                method: 'Page.frameNavigated',
                sessionId: 's1',
                params: { frame: { id: 'main', loaderId: 'doc2', url: 'https://bg.test/doc2' } },
              });
            }
          });
        }
        return Promise.resolve({});
      });
      let caught = null;
      await lane.screenshot(tab, 800, {}).catch(err => { caught = err; });
      assert.equal(caught?.code, 'BROWSER_VIEWPORT_CHANGED', `${phase}: must reject screenshot`);
      assert.equal(attachCalls, 0, `${phase}: must never auto-reattach`);
      if (phase === 'cross_doc_during_capture') {
        assert.deepEqual(indicatorStatuses, ['capture'], 'cross-document nav must not send captured to doc2');
      } else {
        assert.deepEqual(indicatorStatuses, ['capture', 'captured'], `${phase}: same-document nav must restore indicator`);
      }
    }

    // (j) P2: Target.targetCrashed wakes capture immediately (parity with Inspector.targetCrashed)
    for (const crashMethod of ['Target.targetCrashed', 'Inspector.targetCrashed']) {
      const emul = [];
      const t0 = Date.now();
      const { lane, browser, tab } = makeMockEnv((method, params, sid) => {
        if (method === 'Emulation.setFocusEmulationEnabled') {
          emul.push({ enabled: params.enabled, sid });
          return Promise.resolve({});
        }
        if (method === 'Page.captureScreenshot') return new Promise(() => {});
        return Promise.resolve({});
      });
      let caught = null;
      let doneAt = -1;
      const promise = lane.capture(tab, { format: 'png' }).catch(err => {
        caught = err;
        doneAt = Date.now() - t0;
      });
      await flushMicrotasks();
      for (const step of [500, 1000, 1500, 2000, 3000]) {
        mock.timers.tick(step);
        await flushMicrotasks();
      }
      mock.timers.tick(1); // t = 8001ms (after ask #6, long before 25000ms deadline)
      lane.onEvent(browser, crashMethod === 'Target.targetCrashed'
        ? { method: 'Target.targetCrashed', params: { targetId: tab.targetId, status: 'crashed', errorCode: 1 } }
        : { method: 'Inspector.targetCrashed', sessionId: 's1', params: {} });
      await flushMicrotasks();
      await promise;
      assert.equal(caught?.code, 'BROWSER_DISCONNECTED', `${crashMethod}: must reject with DISCONNECTED`);
      assert.equal(doneAt, 8001, `${crashMethod}: must wake immediately at t=8001ms instead of 25000ms`);
      assert.deepEqual(emul, [{ enabled: false, sid: 's1' }], `${crashMethod}: must not restore focus on crashed tab`);
      assert.equal(tab._captureWakes, undefined, `${crashMethod}: must clean up _captureWakes`);
    }
  } finally {
    mock.timers.reset();
  }
});

// ============================================================================
// 11. W6A-01 BidiBrowserLane native contract integration (zero-divergence sync)
// ============================================================================
test('W6A-01 integration: BrowserLane delegates batchState/scroll_until/unsupported/HIGH_RISK_CLASS_A/content cleanly to BidiBrowserLane', async () => {
  const traceDir = await mkdtemp(path.join(os.tmpdir(), 'wcu-w6-bidi-sync-'));
  try {
    const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on', WCU_CONTROL_DIR: traceDir } });
    let batchStateDelegated = 0;
    let scrollUntilDelegated = 0;
    let nativeSensitiveHit = 0;

    // Instantiate a genuine BidiBrowserLane and stub only its BiDi transport methods
    const fakeConn = {
      closed: false,
      listeners: new Set(),
      send: async () => ({}),
      close() { this.closed = true; },
    };
    const bidi = new BidiBrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' }, connection: fakeConn });
    const tab = bidi.tabFor({ context: 'ctx-sync-1', url: 'https://bank.example/auth?token=SUPER_SECRET#access_token=OAUTH_SECRET' });
    tab.docInstanceId = 'inst-1';
    tab.document = 'doc-1:inst-1';
    tab.ids.set(1, 'shared-pwd-sync');
    tab.byShared.set('shared-pwd-sync', 1);

    // Override transport-dependent methods while keeping genuine BidiBrowserLane contract methods intact
    bidi.batchState = async (args) => {
      batchStateDelegated++;
      assert.equal(args.browserTab, tab.key);
      return {
        url: tab.url,
        title: 'Bank',
        document: tab.document,
        docInstanceId: tab.docInstanceId,
        navSeq: 0,
        load: 0,
        loadSeq: 0,
        dialog: false,
        closed: false,
        windows: [tab.key],
        backend: 'bidi',
      };
    };
    bidi.scrollUntil = async () => {
      scrollUntilDelegated++;
      return {
        meta: {
          ok: true,
          action: 'scroll_until',
          channel: 'browser',
          backend: 'bidi',
          tab: bidi.describe(tab),
          matched: false,
          pageChanged: true,
          reason: 'page_changed_during_scroll',
          startUrl: 'https://bank.example/list?code=START_CODE',
          currentUrl: 'https://bank.example/other#access_token=END_TOK',
          scrollsPerformed: 1,
          atBottom: false,
        },
      };
    };
    const origRun = bidi.run.bind(bidi);
    bidi.run = async (action, args, request) => {
      if (action === 'scroll_until') return bidi.scrollUntil(tab, args, request);
      if (action === 'set_value' && args.elementId === `${tab.key}:1`) {
        nativeSensitiveHit++;
        bidi.markSensitiveFocus(tab);
        throw createBidiSensitiveBlockError({ action: 'set_value', detectionReason: 'password_input' });
      }
      if (action === 'snapshot' && args.viewMode === 'content') {
        return {
          meta: { ok: true, action: 'snapshot', channel: 'browser', backend: 'bidi', tab: bidi.describe(tab), viewMode: 'content', outlineSource: 'DOM content extraction' },
          text: `Tab [${tab.key}] "Bank" ${tab.url}\n[${tab.key}:address] address\nNative Firefox article`,
        };
      }
      if (action === 'locate' || args.expectRow !== undefined || args.viewportFingerprint !== undefined) {
        bidi.assertBatchActionSupported(action, args);
      }
      return origRun(action, args, request);
    };
    bidi.call = async () => ({ verified: true, sensitive: true, inputType: 'password', isField: true });

    lane.bidi = bidi;
    lane.bidiReady = Promise.resolve(bidi);
    const req = { sessionId: 'sess-sync-1', turn: 1 };

    // 1. batchState delegates directly to bidi.batchState
    const bs = await lane.batchState({ browserTab: tab.key }, req);
    assert.equal(batchStateDelegated, 1, 'BrowserLane.batchState must delegate to BidiBrowserLane.batchState');
    assert.equal(bs.docInstanceId, 'inst-1');
    assert.equal(bs.backend, 'bidi');

    // 2. scroll_until delegates to native bidi.scrollUntil and redacts URL secrets
    const su = await lane.run('scroll_until', { browserTab: tab.key, find: { text: 'X' } }, req);
    assert.equal(scrollUntilDelegated, 1, 'scroll_until must delegate to native BidiBrowserLane.scrollUntil');
    assert.equal(su.meta.pageChanged, true);
    assert.ok(!su.meta.startUrl.includes('START_CODE'), 'startUrl secret must be redacted');
    assert.ok(!su.meta.currentUrl.includes('END_TOK'), 'currentUrl secret must be redacted');
    assert.ok(!su.meta.tab.url.includes('SUPER_SECRET') && !su.meta.tab.url.includes('OAUTH_SECRET'), 'tab URL secrets must be redacted');

    // 3. Native BidiBrowserLane HIGH_RISK_CLASS_A is preserved verbatim, syncs sensitive focus, writes zero plaintext
    let sensErr = null;
    try {
      await lane.run('set_value', { elementId: `${tab.key}:1`, value: 'TopSecretPassword!' }, req);
    } catch (e) { sensErr = e; }
    assert.equal(nativeSensitiveHit, 1);
    assert.ok(sensErr);
    assert.equal(sensErr.code, 'HIGH_RISK_CLASS_A');
    assert.equal(sensErr.details?.barrierType, 'manual_barrier', 'must preserve W6A-01 barrierType=manual_barrier');
    assert.equal(bidi.isKnownSensitiveFocus(tab), true, 'must keep BidiBrowserLane docInstanceId-compatible sensitive focus');
    const traceRaw = await readFile(path.join(traceDir, 'turn-trace.jsonl'), 'utf8');
    assert.ok(!traceRaw.includes('TopSecretPassword!'), 'turn-trace must never store password plaintext');
    assert.ok(traceRaw.includes('"manual_barrier"'), 'turn-trace must record manual_barrier');

    // 4. Native viewMode='content' output from BidiBrowserLane is preserved (not overwritten) and URL-redacted
    const contentSnap = await lane.run('snapshot', { browserTab: tab.key, viewMode: 'content' }, req);
    assert.equal(contentSnap.meta.viewMode, 'content');
    assert.equal(contentSnap.meta.outlineSource, 'DOM content extraction');
    assert.ok(contentSnap.text.includes('Native Firefox article'));
    assert.ok(!contentSnap.text.includes('SUPER_SECRET') && !contentSnap.text.includes('OAUTH_SECRET'));

    // 5. Unsupported BiDi batch capabilities throw BROWSER_BIDI_UNSUPPORTED via assertBatchActionSupported
    for (const [act, a] of [
      ['locate', { browserTab: tab.key, target: 'Submit' }],
      ['click', { elementId: `${tab.key}:1`, expectRow: 'Row 1' }],
      ['click', { elementId: `${tab.key}:1`, viewportFingerprint: 'fp-1' }],
    ]) {
      let err = null;
      try { await lane.run(act, a, req); } catch (e) { err = e; }
      assert.ok(err, `${act} must reject on BiDi tab`);
      assert.equal(err.code, 'BROWSER_BIDI_UNSUPPORTED');
    }

    // 6. list_windows / annotateWindows redacts BiDi tab URL secrets too
    bidi.annotateWindows = async () => ({
      browserLane: { browsers: [{ id: bidi.key, backend: 'bidi', tabs: [bidi.describe(tab)] }] },
    });
    const annotated = await lane.annotateWindows({ windows: [] });
    const bidiEntry = annotated.browserLane.browsers.find(b => b.backend === 'bidi');
    assert.ok(bidiEntry);
    assert.ok(!bidiEntry.tabs[0].url.includes('SUPER_SECRET') && !bidiEntry.tabs[0].url.includes('OAUTH_SECRET'));
  } finally {
    await rm(traceDir, { recursive: true, force: true }).catch(() => {});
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
  console.log(`ALL ${passed}/${tests.length} v7-w6-browser-core-hardening tests passed.`);
}
