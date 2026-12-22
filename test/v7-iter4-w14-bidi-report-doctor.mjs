// Iteration 4 (I4-W14) Comprehensive Regression Suite:
//   1. [Codex R13 P1-2 & I4-R2] mcp/browser-bidi.mjs:
//      - BiDi multi-frame reads propagating frameCoverage: { total, read, unread, unreadReasons }
//      - locate() fails closed with BROWSER_LOCATE_PROBE_INCOMPLETE on eligible same-origin child
//        frame failure (frame_read_failed / frame_timeout), allows cross_origin_frame alone,
//        and keeps read-only outline() graceful degradation + security redaction intact
//      - clickableNode hint (onclick / ondblclick / cursor:pointer), aria-current, and native PDF
//        viewer detection (application/pdf) in BiDi sandbox & snapshots
//   2. [I4-R6 M3/M6 & I4-R4 #6] mcp/turn-report.mjs:
//      - Plain-language zh/en hints for BROWSER_LOCATE_PROBE_INCOMPLETE, BATCH_TARGET_CHANGED,
//        WCU_ARTIFACT_CLOUD_PLACEHOLDER, WCU_PRECONDITION_FAILED, WCU_DEAD_END_LOOP
//      - Causal behavior summary lines, precondition: skip_if_satisfied badges, Working Anchor chip,
//        read_image compacted screenshot counts, strict XSS escaping & redaction, HTTP route keys
//   3. [I4-R5 & Native/ACL Verification] mcp/doctor.mjs:
//      - Unresolved-root ReparsePoint ACL diagnostics (R1 P2-4 parity, never bypassed by realpath)
//      - Native 4-DLL manifest integrity verification (missing, tampered SHA-256, stale version,
//        unexpected DLL, ReparsePoint)
//      - SegoeIcons.ttf font availability & corrupt-header detection
//      - Ironclad healthy: false whenever status === 'error' (zero false healthy: true)
// Runs 100% headless with zero GUI windows.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  BidiBrowserLane,
  BIDI_UNSUPPORTED_BATCH_ACTIONS,
  enrichBidiDomOutline,
  hasIncompleteEligibleFrameCoverage,
  isSameOriginBidiFrame,
  localValue,
  wrappedBidiFn,
} from '../mcp/browser-bidi.mjs';
import { domOutline } from '../mcp/browser-bidi-dom.mjs';
import { BrowserActionError } from '../mcp/browser-errors.mjs';
import {
  REPORT_CSP,
  TURN_REPORT_ROUTE,
  buildOfflineTurnReport,
  createTurnReportHttpHandler,
  generateOfflineTurnReportHtml,
} from '../mcp/turn-report.mjs';
import {
  DEFAULT_NATIVE_MANIFEST_DIR,
  EXPECTED_NATIVE_DLL_HELPERS,
  buildQuickTroubleshootSummary,
  inspectGlyphFonts,
  inspectNativeDllManifest,
  inspectStorageRootAcl,
  runFourLayerDoctor,
} from '../mcp/doctor.mjs';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log('PASS ' + name);
}

const remote = (value) => (
  value?.sharedId
    ? { type: 'node', ...value }
    : Array.isArray(value)
      ? { type: 'array', value: value.map(remote) }
      : value === null
        ? { type: 'null' }
        : typeof value === 'object'
          ? { type: 'object', value: Object.entries(value).map(([k, v]) => [k, remote(v)]) }
          : localValue(value)
);

function makeMockEl({
  tagName = 'DIV',
  type = undefined,
  attrs = {},
  style = {},
  inlineStyle = {},
  text = '',
  value = '',
  children = [],
  shadowRoot = null,
  rect = { left: 10, top: 10, right: 210, bottom: 40, width: 200, height: 30 },
  root = null,
  parentElement = null,
  onclick = null,
  ondblclick = null,
} = {}) {
  const el = {
    nodeType: 1,
    isConnected: true,
    tagName,
    type: tagName === 'INPUT' ? (type ?? 'text') : undefined,
    value: /^(INPUT|TEXTAREA)$/.test(tagName) ? value : undefined,
    id: attrs.id ?? '',
    placeholder: attrs.placeholder ?? '',
    title: attrs.title ?? '',
    alt: attrs.alt ?? '',
    textContent: text,
    innerText: text,
    labels: [],
    tabIndex: /^(INPUT|TEXTAREA|SELECT|BUTTON|A)$/.test(tagName) ? 0 : -1,
    hidden: Boolean(attrs.hidden),
    onclick,
    ondblclick,
    style: {
      ...inlineStyle,
      getPropertyValue: (prop) => inlineStyle[prop] ?? '',
    },
    _computedStyle: {
      display: /^(DIV|P|H[1-6]|MAIN|ARTICLE|SECTION|UL|OL|LI|TABLE|TR)$/.test(tagName) ? 'block' : 'inline-block',
      visibility: 'visible',
      opacity: '1',
      fontSize: '16px',
      color: 'rgb(20, 20, 20)',
      backgroundColor: 'rgba(0, 0, 0, 0)',
      transform: 'none',
      scale: 'none',
      clipPath: 'none',
      clip: 'auto',
      overflow: 'visible',
      overflowX: 'visible',
      overflowY: 'visible',
      left: 'auto',
      top: 'auto',
      textIndent: '0px',
      cursor: 'auto',
      ...style,
      getPropertyValue: (prop) => style[prop] ?? '',
    },
    shadowRoot,
    parentElement,
    parentNode: parentElement,
    children: [],
    childNodes: [],
    getAttribute: (name) => (Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null),
    hasAttribute: (name) => Object.prototype.hasOwnProperty.call(attrs, name),
    matches: () => false,
    closest: () => null,
    getRootNode: () => root ?? { activeElement: null, getElementById: () => null },
    getBoundingClientRect: () => rect,
    getClientRects: () => (rect && rect.width > 0 && rect.height > 0 ? [rect] : []),
  };
  if (text) {
    el.childNodes.push({ nodeType: 3, data: text, nodeValue: text, textContent: text, parentElement: el });
  }
  for (const child of children) {
    child.parentElement = el;
    child.parentNode = el;
    el.children.push(child);
    el.childNodes.push(child);
  }
  return el;
}

class MultiFrameBidiConn {
  constructor({ treeContexts, onOutline, onOther } = {}) {
    this.listeners = new Set();
    this.calls = [];
    this.closed = false;
    this.treeContexts = treeContexts;
    this.onOutline = onOutline;
    this.onOther = onOther;
  }
  emit(method, params) {
    for (const listener of this.listeners) listener({ type: 'event', method, params });
  }
  async send(method, params = {}, timeoutMs) {
    this.calls.push({ method, params, timeoutMs });
    if (method === 'browsingContext.getTree') {
      return { contexts: this.treeContexts };
    }
    if (method === 'script.callFunction') {
      const decl = String(params.functionDeclaration ?? '');
      if (decl.includes(domOutline.toString())) {
        const ctxId = params.target?.context;
        const out = await this.onOutline(ctxId, params, timeoutMs);
        if (out && out.__rawResponse) return out.__rawResponse;
        return { type: 'success', result: remote(out) };
      }
    }
    if (typeof this.onOther === 'function') {
      const custom = await this.onOther(method, params, timeoutMs);
      if (custom !== undefined) return custom;
    }
    return {};
  }
  close() { this.closed = true; }
}

const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'wcu-iter4-w14-'));

try {
  // =========================================================================
  // PART 1: Firefox BiDi Multi-Frame Coverage & locate() Fail-Closed Parity
  // =========================================================================

  await test('BiDi origin & incomplete-frame helpers classify same-origin vs cross-origin and blocking reasons accurately', () => {
    assert.equal(isSameOriginBidiFrame('https://app.example.test/home', 'https://app.example.test/frame'), true);
    assert.equal(isSameOriginBidiFrame('https://app.example.test/home', 'about:blank'), true);
    assert.equal(isSameOriginBidiFrame('https://app.example.test/home', 'about:srcdoc'), true);
    assert.equal(isSameOriginBidiFrame('https://app.example.test/home', 'https://cdn.other.test/embed'), false);
    assert.equal(isSameOriginBidiFrame('https://app.example.test/home', 'http://app.example.test/frame'), false);

    assert.equal(hasIncompleteEligibleFrameCoverage({ total: 2, read: 1, unread: 1, unreadReasons: ['cross_origin_frame'] }), false);
    assert.equal(hasIncompleteEligibleFrameCoverage({ total: 2, read: 1, unread: 1, unreadReasons: ['frame_read_failed'] }), true);
    assert.equal(hasIncompleteEligibleFrameCoverage({ total: 2, read: 1, unread: 1, unreadReasons: ['frame_timeout'] }), true);
    assert.equal(hasIncompleteEligibleFrameCoverage({ total: 2, read: 1, unread: 1, unreadReasons: ['frame_limit_reached'] }), true);
    assert.equal(hasIncompleteEligibleFrameCoverage({ total: 2, read: 1, unread: 1, unreadReasons: ['frame_aborted'] }), true);
    assert.equal(hasIncompleteEligibleFrameCoverage({ total: 2, read: 1, unread: 1, unreadReasons: ['frame_empty_ax'] }), true);
    assert.equal(hasIncompleteEligibleFrameCoverage({ total: 2, read: 1, unread: 1, unreadReasons: ['frame_attach_failed'] }), true);
    assert.equal(hasIncompleteEligibleFrameCoverage({ total: 2, read: 1, unread: 1, unreadReasons: [] }), true);
    assert.equal(hasIncompleteEligibleFrameCoverage({ total: 2, read: 1, unread: 1 }), true);
    assert.equal(hasIncompleteEligibleFrameCoverage({ total: 3, read: 1, unread: 2, unreadReasons: ['cross_origin_frame', 'frame_timeout'] }), true);
    assert.equal(hasIncompleteEligibleFrameCoverage({ total: 3, read: 1, unread: 2, unreadReasons: ['cross_origin_frame', 'frame_limit_reached'] }), true);
  });

  await test('BiDi multi-frame outline & locate allow cross_origin_frame alone, skip cross-origin scripts, and preserve security redaction in same-origin child frames', async () => {
    const scriptedContexts = [];
    const conn = new MultiFrameBidiConn({
      treeContexts: [{
        context: 'ctx-root',
        url: 'https://app.example.test/dashboard',
        children: [
          { context: 'ctx-same', parent: 'ctx-root', url: 'https://app.example.test/widget', children: [] },
          { context: 'ctx-xorigin', parent: 'ctx-root', url: 'https://ads.thirdparty.test/banner', children: [] },
        ],
      }],
      onOutline: async (ctxId) => {
        scriptedContexts.push(ctxId);
        if (ctxId === 'ctx-root') {
          return {
            title: 'Dashboard',
            url: 'https://app.example.test/dashboard',
            entries: [
              { node: { sharedId: 'root-nav' }, role: 'link', name: 'Overview', value: '', depth: 0, ariaCurrent: 'page', states: [] },
            ],
            iframes: 2,
            truncated: false,
            hiddenStrippedCount: 1,
            invisibleCharsStrippedCount: 0,
          };
        }
        if (ctxId === 'ctx-same') {
          return {
            title: 'Widget',
            url: 'https://app.example.test/widget',
            entries: [
              { node: { sharedId: 'child-btn' }, role: 'button', name: 'Approve\u200BOrder', value: '', depth: 0, states: [] },
              { node: { sharedId: 'child-pwd' }, role: 'textbox', name: 'PIN', value: '[redacted; length=6]', depth: 0, sensitive: true, states: [] },
            ],
            iframes: 0,
            truncated: false,
            hiddenStrippedCount: 2,
            invisibleCharsStrippedCount: 0,
          };
        }
        throw new Error(`Unexpected script call in context ${ctxId}`);
      },
    });

    const lane = new BidiBrowserLane({ env: {}, connection: conn });
    const tab = lane.tabFor({ context: 'ctx-root', url: 'https://app.example.test/dashboard' });

    const outlined = await lane.outline(tab, 500);
    assert.deepEqual(scriptedContexts, ['ctx-root', 'ctx-same'], 'cross-origin frame MUST NOT receive script calls');
    assert.deepEqual(outlined.frameCoverage, {
      total: 3,
      read: 2,
      unread: 1,
      unreadReasons: ['cross_origin_frame'],
      unreadFrames: [{ frameId: 'ctx-xorigin', url: 'https://ads.thirdparty.test/banner', reason: 'cross_origin_frame' }],
    });
    assert.equal(outlined.hiddenStrippedCount, 3);
    assert.ok(outlined.sanitizedInvisibleCount >= 1, 'invisible chars in child frame must be stripped and counted');
    assert.equal(tab.sensitiveByShared.has('child-pwd'), true, 'sensitive field in child frame must be tracked in sensitiveByShared');
    assert.equal(tab.sharedIdToContext.get('child-btn'), 'ctx-same');

    const childBtnRow = outlined.rows.find((r) => r.name === 'ApproveOrder');
    assert.ok(childBtnRow, 'same-origin child frame button must appear in outline with invisible chars stripped');
    assert.equal(childBtnRow.frameId, 'ctx-same');

    const navRow = outlined.rows.find((r) => r.name === 'Overview');
    assert.equal(navRow.ariaCurrent, 'page');
    assert.ok(navRow.states.includes('current=page'));

    // locate() MUST succeed when only cross_origin_frame is unread
    const loc = await lane.locate(tab, { locator: { text: 'ApproveOrder', role: 'button' } });
    assert.equal(loc.meta.ok, true);
    assert.equal(loc.meta.count, 1);
    assert.equal(loc.meta.matches[0].id, childBtnRow.id);
    assert.equal(loc.meta.matches[0].frameId, 'ctx-same');
    assert.deepEqual(loc.meta.frameCoverage.unreadReasons, ['cross_origin_frame']);
    assert.deepEqual(loc.meta.v7.coverage.frames, {
      total: 3,
      read: 2,
      unread: 1,
      unreadReasons: ['cross_origin_frame'],
    });

    // Backward compatibility: lane.run('locate', ...) still reports BROWSER_BIDI_UNSUPPORTED
    assert.ok(BIDI_UNSUPPORTED_BATCH_ACTIONS.has('locate'));
    await assert.rejects(
      lane.run('locate', { browserTab: tab.key, locator: { text: 'ApproveOrder' } }),
      (err) => err instanceof BrowserActionError && err.code === 'BROWSER_BIDI_UNSUPPORTED',
    );

    // snapshot propagates frameCoverage & v7.coverage.frames cleanly
    const snap = await lane.run('snapshot', { browserTab: tab.key });
    assert.equal(snap.meta.frameCoverage.total, 3);
    assert.equal(snap.meta.frameCoverage.read, 2);
    assert.equal(snap.meta.frameCoverage.unread, 1);
    assert.deepEqual(snap.meta.v7.coverage.frames.unreadReasons, ['cross_origin_frame']);
    assert.ok(snap.text.includes('current=page'));
  });

  await test('BiDi locate() fails closed (BROWSER_LOCATE_PROBE_INCOMPLETE) on frame_read_failed and frame_timeout while read-only outline() degrades gracefully', async () => {
    for (const [mode, expectedReason] of [
      ['read_fail', 'frame_read_failed'],
      ['timeout', 'frame_timeout'],
    ]) {
      const conn = new MultiFrameBidiConn({
        treeContexts: [{
          context: 'ctx-root',
          url: 'https://portal.example.test/form',
          children: [
            { context: 'ctx-child-ok', parent: 'ctx-root', url: 'https://portal.example.test/panel-a', children: [] },
            { context: 'ctx-child-bad', parent: 'ctx-root', url: 'https://portal.example.test/panel-b', children: [] },
            { context: 'ctx-xorigin', parent: 'ctx-root', url: 'https://ext.example.net/frame', children: [] },
          ],
        }],
        onOutline: async (ctxId) => {
          if (ctxId === 'ctx-root') {
            return {
              title: 'Portal',
              url: 'https://portal.example.test/form',
              entries: [{ node: { sharedId: 'root-btn' }, role: 'button', name: 'Save', value: '', depth: 0, states: [] }],
              iframes: 3,
              truncated: false,
            };
          }
          if (ctxId === 'ctx-child-ok') {
            return {
              title: 'Panel A',
              url: 'https://portal.example.test/panel-a',
              entries: [{ node: { sharedId: 'a-btn' }, role: 'button', name: 'Continue', value: '', depth: 0, states: [] }],
              iframes: 0,
              truncated: false,
            };
          }
          if (ctxId === 'ctx-child-bad') {
            if (mode === 'timeout') {
              const err = new Error('BROWSER_TIMEOUT: script.callFunction; outcome unknown');
              err.code = 'BROWSER_TIMEOUT';
              throw err;
            }
            return {
              __rawResponse: { type: 'exception', exceptionDetails: { text: 'Error: frame detached' } },
            };
          }
          throw new Error(`Unexpected context ${ctxId}`);
        },
      });

      const lane = new BidiBrowserLane({ env: {}, connection: conn });
      const tab = lane.tabFor({ context: 'ctx-root', url: 'https://portal.example.test/form' });

      // 1. Read-only outline() MUST degrade gracefully without throwing
      const partial = await lane.outline(tab, 500);
      assert.equal(partial.rows.length, 2, `${mode}: partial outline must retain root + healthy child rows`);
      assert.equal(partial.frameCoverage.total, 4);
      assert.equal(partial.frameCoverage.read, 2);
      assert.equal(partial.frameCoverage.unread, 2);
      assert.ok(partial.frameCoverage.unreadReasons.includes(expectedReason), `${mode}: unreadReasons must include ${expectedReason}`);
      assert.ok(partial.frameCoverage.unreadReasons.includes('cross_origin_frame'));

      // 2. locate() MUST fail closed with BROWSER_LOCATE_PROBE_INCOMPLETE
      await assert.rejects(
        lane.locate(tab, { locator: { text: 'Save', role: 'button' } }),
        (err) => {
          assert.ok(err instanceof BrowserActionError, `${mode}: must throw BrowserActionError`);
          assert.equal(err.code, 'BROWSER_LOCATE_PROBE_INCOMPLETE');
          assert.equal(err.v7.backend, 'bidi');
          assert.equal(err.v7.dispatch, 'not_sent');
          assert.equal(err.v7.outcome, 'rejected');
          assert.equal(err.v7.reason, expectedReason);
          assert.equal(err.retryable, true);
          assert.equal(err.details?.frameCoverage?.unread, 2);
          assert.ok(err.details?.frameCoverage?.unreadReasons?.includes(expectedReason));
          return true;
        },
      );
    }
  });

  await test('BiDi R1 P1-1: locate() fails closed on malformed/empty root & child responses, mismatched getTree root, frame_limit_reached, and mid-loop request.cancelled while keeping about:blank unread=0', async () => {
    const validRoot = {
      title: 'Main',
      url: 'https://portal.example.test/app',
      entries: [{ node: { sharedId: 'r-btn' }, role: 'button', name: 'Apply', value: '', depth: 0, states: [] }],
      iframes: 1,
      truncated: false,
    };

    // 1) Child frame: malformed ({}, {entries:null}, {entries:'bad'}) and empty active URL ({entries:[]})
    for (const [label, childRes, expectedReason] of [
      ['child-missing-entries', { title: 'Sub', url: 'https://portal.example.test/sub' }, 'frame_read_failed'],
      ['child-null-entries', { title: 'Sub', url: 'https://portal.example.test/sub', entries: null }, 'frame_read_failed'],
      ['child-bad-entries', { title: 'Sub', url: 'https://portal.example.test/sub', entries: 'bad' }, 'frame_read_failed'],
      ['child-empty-active', { title: 'Sub', url: 'https://portal.example.test/sub', entries: [] }, 'frame_empty_ax'],
    ]) {
      const conn = new MultiFrameBidiConn({
        treeContexts: [{
          context: 'ctx-root',
          url: 'https://portal.example.test/app',
          children: [{ context: 'ctx-sub', parent: 'ctx-root', url: 'https://portal.example.test/sub', children: [] }],
        }],
        onOutline: async (ctxId) => (ctxId === 'ctx-root' ? validRoot : childRes),
      });
      const lane = new BidiBrowserLane({ env: {}, connection: conn });
      const tab = lane.tabFor({ context: 'ctx-root', url: 'https://portal.example.test/app' });
      const out = await lane.outline(tab, 500);
      assert.equal(out.frameCoverage.unread, 1, `${label}: expected unread=1`);
      assert.ok(out.frameCoverage.unreadReasons.includes(expectedReason), `${label}: expected ${expectedReason}, got ${JSON.stringify(out.frameCoverage.unreadReasons)}`);
      await assert.rejects(
        lane.locate(tab, { locator: { text: 'Apply', role: 'button' } }),
        (err) => err instanceof BrowserActionError && err.code === 'BROWSER_LOCATE_PROBE_INCOMPLETE' && err.v7.reason === expectedReason,
        `${label}: locate() must fail closed`,
      );
    }

    // 2) Root frame: malformed ({}, {entries:null}, {entries:'bad'}) and empty active URL ({entries:[]})
    for (const [label, rootRes, expectedReason] of [
      ['root-missing-entries', { title: 'Main', url: 'https://portal.example.test/app' }, 'frame_read_failed'],
      ['root-null-entries', { title: 'Main', url: 'https://portal.example.test/app', entries: null }, 'frame_read_failed'],
      ['root-bad-entries', { title: 'Main', url: 'https://portal.example.test/app', entries: 'bad' }, 'frame_read_failed'],
      ['root-empty-active', { title: 'Main', url: 'https://portal.example.test/app', entries: [] }, 'frame_empty_ax'],
    ]) {
      const conn = new MultiFrameBidiConn({
        treeContexts: [{ context: 'ctx-root', url: 'https://portal.example.test/app', children: [] }],
        onOutline: async () => rootRes,
      });
      const lane = new BidiBrowserLane({ env: {}, connection: conn });
      const tab = lane.tabFor({ context: 'ctx-root', url: 'https://portal.example.test/app' });
      const out = await lane.outline(tab, 500);
      assert.equal(out.frameCoverage.read, 0, `${label}: expected read=0`);
      assert.equal(out.frameCoverage.unread, 1, `${label}: expected unread=1`);
      assert.ok(out.frameCoverage.unreadReasons.includes(expectedReason), `${label}: expected ${expectedReason}`);
      await assert.rejects(
        lane.locate(tab, { locator: { text: 'Apply', role: 'button' } }),
        (err) => err instanceof BrowserActionError && err.code === 'BROWSER_LOCATE_PROBE_INCOMPLETE' && err.v7.reason === expectedReason,
        `${label}: root locate() must fail closed`,
      );
    }

    // 3) Genuine empty about:blank child frame returning { entries: [] } MUST stay unread=0 (and locate succeeds),
    //    while malformed {} on about:blank MUST still fail closed with frame_read_failed.
    {
      const conn = new MultiFrameBidiConn({
        treeContexts: [{
          context: 'ctx-root',
          url: 'https://portal.example.test/app',
          children: [{ context: 'ctx-blank', parent: 'ctx-root', url: 'about:blank', children: [] }],
        }],
        onOutline: async (ctxId) => (ctxId === 'ctx-root' ? validRoot : { title: '', url: 'about:blank', entries: [], iframes: 0, truncated: false }),
      });
      const lane = new BidiBrowserLane({ env: {}, connection: conn });
      const tab = lane.tabFor({ context: 'ctx-root', url: 'https://portal.example.test/app' });
      const loc = await lane.locate(tab, { locator: { text: 'Apply', role: 'button' } });
      assert.equal(loc.meta.ok, true);
      assert.equal(loc.meta.frameCoverage.unread, 0, 'Genuine empty about:blank child must have unread=0');
    }
    {
      const conn = new MultiFrameBidiConn({
        treeContexts: [{
          context: 'ctx-root',
          url: 'https://portal.example.test/app',
          children: [{ context: 'ctx-blank', parent: 'ctx-root', url: 'about:blank', children: [] }],
        }],
        onOutline: async (ctxId) => (ctxId === 'ctx-root' ? validRoot : {}),
      });
      const lane = new BidiBrowserLane({ env: {}, connection: conn });
      const tab = lane.tabFor({ context: 'ctx-root', url: 'https://portal.example.test/app' });
      await assert.rejects(
        lane.locate(tab, { locator: { text: 'Apply', role: 'button' } }),
        (err) => err instanceof BrowserActionError && err.code === 'BROWSER_LOCATE_PROBE_INCOMPLETE' && err.v7.reason === 'frame_read_failed',
      );
    }

    // 4) totalIframes > 0 with missing/mismatched rootTreeNode from browsingContext.getTree MUST record frame_read_failed & fail closed
    {
      const conn = new MultiFrameBidiConn({
        treeContexts: [{ context: 'ctx-wrong-root', url: 'https://portal.example.test/other', children: [] }],
        onOutline: async () => ({ ...validRoot, iframes: 2 }),
      });
      const lane = new BidiBrowserLane({ env: {}, connection: conn });
      const tab = lane.tabFor({ context: 'ctx-root', url: 'https://portal.example.test/app' });
      const out = await lane.outline(tab, 500);
      assert.equal(out.frameCoverage.unread, 2, 'missing/mismatched rootTreeNode with iframes=2 must mark unread=2');
      assert.ok(out.frameCoverage.unreadReasons.includes('frame_read_failed'));
      await assert.rejects(
        lane.locate(tab, { locator: { text: 'Apply', role: 'button' } }),
        (err) => err instanceof BrowserActionError && err.code === 'BROWSER_LOCATE_PROBE_INCOMPLETE' && err.v7.reason === 'frame_read_failed',
      );
    }

    // 5) frame_limit_reached (> 64 child frames) MUST fail closed in locate()
    {
      const manyChildren = Array.from({ length: 65 }, (_, i) => ({
        context: `ctx-c-${i}`,
        parent: 'ctx-root',
        url: `https://portal.example.test/c/${i}`,
        children: [],
      }));
      const conn = new MultiFrameBidiConn({
        treeContexts: [{ context: 'ctx-root', url: 'https://portal.example.test/app', children: manyChildren }],
        onOutline: async (ctxId) => (
          ctxId === 'ctx-root'
            ? { ...validRoot, iframes: 65 }
            : { title: 'C', url: `https://portal.example.test/c/${ctxId}`, entries: [{ node: { sharedId: `s-${ctxId}` }, role: 'text', name: 'x', value: '', depth: 0, states: [] }], iframes: 0 }
        ),
      });
      const lane = new BidiBrowserLane({ env: {}, connection: conn });
      const tab = lane.tabFor({ context: 'ctx-root', url: 'https://portal.example.test/app' });
      await assert.rejects(
        lane.locate(tab, { locator: { text: 'Apply', role: 'button' } }),
        (err) => err instanceof BrowserActionError && err.code === 'BROWSER_LOCATE_PROBE_INCOMPLETE' && err.v7.reason === 'frame_limit_reached',
      );
    }

    // 6) Mid-loop request.cancelled records frameUnread++ + frame_aborted in outline() AND re-checks check(request) in locate()
    {
      const req = { cancelled: false };
      const conn = new MultiFrameBidiConn({
        treeContexts: [{
          context: 'ctx-root',
          url: 'https://portal.example.test/app',
          children: [
            { context: 'ctx-c1', parent: 'ctx-root', url: 'https://portal.example.test/c1', children: [] },
            { context: 'ctx-c2', parent: 'ctx-root', url: 'https://portal.example.test/c2', children: [] },
          ],
        }],
        onOutline: async (ctxId) => {
          if (ctxId === 'ctx-root') return { ...validRoot, iframes: 2 };
          if (ctxId === 'ctx-c1') {
            req.cancelled = true;
            return { title: 'C1', url: 'https://portal.example.test/c1', entries: [{ node: { sharedId: 'c1-b' }, role: 'button', name: 'Ok', value: '', depth: 0, states: [] }], iframes: 0 };
          }
          return { title: 'C2', url: 'https://portal.example.test/c2', entries: [{ node: { sharedId: 'c2-b' }, role: 'button', name: 'Go', value: '', depth: 0, states: [] }], iframes: 0 };
        },
      });
      const lane = new BidiBrowserLane({ env: {}, connection: conn });
      const tab = lane.tabFor({ context: 'ctx-root', url: 'https://portal.example.test/app' });
      const out = await lane.outline(tab, 500, req);
      assert.ok(out.frameCoverage.unread >= 1, 'cancelled mid-loop child frames must increment frameUnread');
      assert.ok(out.frameCoverage.unreadReasons.includes('frame_aborted'), `expected frame_aborted, got ${JSON.stringify(out.frameCoverage.unreadReasons)}`);

      // And in locate(), mid-loop cancellation re-checks check(request) and rejects with COMPUTER_USE_CANCELLED
      const req2 = { cancelled: false };
      const conn2 = new MultiFrameBidiConn({
        treeContexts: [{
          context: 'ctx-root',
          url: 'https://portal.example.test/app',
          children: [{ context: 'ctx-c1', parent: 'ctx-root', url: 'https://portal.example.test/c1', children: [] }],
        }],
        onOutline: async (ctxId) => {
          if (ctxId === 'ctx-root') return { ...validRoot, iframes: 1 };
          req2.cancelled = true;
          return { title: 'C1', url: 'https://portal.example.test/c1', entries: [{ node: { sharedId: 'c1-b' }, role: 'button', name: 'Ok', value: '', depth: 0, states: [] }], iframes: 0 };
        },
      });
      const lane2 = new BidiBrowserLane({ env: {}, connection: conn2 });
      const tab2 = lane2.tabFor({ context: 'ctx-root', url: 'https://portal.example.test/app' });
      await assert.rejects(
        lane2.locate(tab2, { locator: { text: 'Apply', role: 'button' } }, req2),
        /COMPUTER_USE_CANCELLED/,
      );
    }
  });

  await test('BiDi serialized domOutline sandbox collects clickableNode (onclick/ondblclick/cursor:pointer), aria-current, and PDF viewer detection while keeping hidden/sensitive guards intact', () => {
    const saved = {
      document: globalThis.document,
      window: globalThis.window,
      location: globalThis.location,
      getComputedStyle: globalThis.getComputedStyle,
    };
    try {
      const root = { activeElement: null, getElementById: () => null };
      const mk = (opts) => makeMockEl({ ...opts, root });

      const onclickDiv = mk({ tagName: 'DIV', text: 'Click Card', attrs: { onclick: 'openCard()' } });
      const dblclickSpan = mk({ tagName: 'SPAN', text: 'Rename Item', attrs: { ondblclick: 'renameItem()' } });
      const pointerDiv = mk({ tagName: 'DIV', text: 'Interactive Tile', style: { cursor: 'pointer' } });
      const hiddenPointerDiv = mk({ tagName: 'DIV', text: 'SECRET_HIDDEN_POINTER', style: { cursor: 'pointer', opacity: '0' } });
      const sensitivePointerDiv = mk({
        tagName: 'DIV',
        text: '998877',
        attrs: { 'aria-label': 'One-Time Code' },
        style: { cursor: 'pointer' },
      });
      const currentLink = mk({ tagName: 'A', text: 'Settings', attrs: { href: '#settings', 'aria-current': 'page' } });
      const currentStep = mk({ tagName: 'LI', text: 'Step 2', attrs: { 'aria-current': 'step' } });
      const nonCurrentLink = mk({ tagName: 'A', text: 'Home', attrs: { href: '#home', 'aria-current': 'false' } });
      const clickableWrapper = mk({
        tagName: 'DIV',
        style: { cursor: 'pointer' },
        children: [mk({ tagName: 'P', text: 'Card Subtitle' })],
      });

      const body = mk({
        tagName: 'BODY',
        children: [
          onclickDiv,
          dblclickSpan,
          pointerDiv,
          hiddenPointerDiv,
          sensitivePointerDiv,
          currentLink,
          currentStep,
          nonCurrentLink,
          clickableWrapper,
        ],
      });
      const docEl = mk({ tagName: 'HTML', children: [body], rect: { left: 0, top: 0, right: 1280, bottom: 720, width: 1280, height: 720 } });
      globalThis.location = { href: 'https://ui.example.test/cards' };
      globalThis.window = { scrollX: 0, scrollY: 0, innerWidth: 1280, innerHeight: 720 };
      globalThis.getComputedStyle = (el) => el?._computedStyle ?? {};
      globalThis.document = {
        title: 'Cards',
        contentType: 'text/html',
        body,
        documentElement: docEl,
        childNodes: [body],
        querySelector: () => null,
        getElementById: () => null,
      };

      // Execute the EXACT serialized functionDeclaration sent over WebDriver BiDi!
      const declSrc = wrappedBidiFn(domOutline);
      assert.ok(declSrc.includes(domOutline.toString()), 'wrappedBidiFn must preserve domOutline.toString() for mock compatibility');
      const runSerialized = new Function(`return (${declSrc});`)();
      const out = runSerialized();

      const byName = (name) => out.entries.find((e) => e.name === name);
      const clickEntry = byName('Click Card');
      assert.ok(clickEntry, 'onclick div must be present');
      assert.equal(clickEntry.clickable, true);
      assert.equal(clickEntry.clickableNode?.hint, 'onclick');
      assert.ok(clickEntry.states.includes('clickable'));

      const dblEntry = byName('Rename Item');
      assert.ok(dblEntry, 'ondblclick span must be discovered');
      assert.equal(dblEntry.clickable, true);
      assert.equal(dblEntry.clickableNode?.hint, 'ondblclick');
      assert.ok(dblEntry.states.includes('clickable'));

      const ptrEntry = byName('Interactive Tile');
      assert.ok(ptrEntry, 'cursor:pointer div must be discovered');
      assert.equal(ptrEntry.clickable, true);
      assert.equal(ptrEntry.clickableNode?.hint, 'cursor:pointer');
      assert.ok(ptrEntry.states.includes('clickable'));

      const subEntry = byName('Card Subtitle');
      assert.ok(subEntry, 'nested paragraph inside cursor:pointer wrapper must inherit clickableNode');
      assert.equal(subEntry.clickable, true);
      assert.equal(subEntry.clickableNode?.ancestor, true);
      assert.equal(subEntry.clickableNode?.hint, 'cursor:pointer');

      assert.equal(out.entries.some((e) => String(e.name).includes('SECRET_HIDDEN_POINTER')), false, 'hidden cursor:pointer element MUST stay stripped');
      assert.equal(out.entries.some((e) => String(e.name).includes('998877')), false, 'sensitive cursor:pointer element MUST NOT leak plaintext');

      const settingsEntry = byName('Settings');
      assert.equal(settingsEntry.ariaCurrent, 'page');
      assert.ok(settingsEntry.states.includes('current=page'));

      const stepEntry = byName('Step 2');
      assert.equal(stepEntry.ariaCurrent, 'step');
      assert.ok(stepEntry.states.includes('current=step'));

      const homeEntry = byName('Home');
      assert.equal(homeEntry.ariaCurrent, undefined);
      assert.ok(!homeEntry.states.some((s) => s.startsWith('current')));

      assert.equal(out.contentType, 'text/html');
      assert.equal(out.isPdf, undefined);

      // Native PDF viewer detection (application/pdf)
      globalThis.document = {
        title: 'Annual Report.pdf',
        contentType: 'application/pdf',
        body: mk({ tagName: 'BODY', children: [] }),
        documentElement: docEl,
        childNodes: [],
        querySelector: () => null,
        getElementById: () => null,
      };
      const pdfOut = runSerialized();
      assert.equal(pdfOut.contentType, 'application/pdf');
      assert.equal(pdfOut.isPdf, true);
      assert.equal(pdfOut.pdfViewer?.detected, true);
      assert.equal(pdfOut.pdfViewer?.contentType, 'application/pdf');
      assert.equal(pdfOut.pdfViewer?.source, 'document_content_type');

      // Also verify enrichBidiDomOutline detects Firefox PDF.js container even when contentType is text/html
      globalThis.document = {
        title: 'Spec.pdf',
        contentType: 'text/html',
        querySelector: () => null,
        getElementById: (id) => (id === 'viewerContainer' || id === 'toolbarViewer' ? { id } : null),
      };
      const pdfJsOut = enrichBidiDomOutline({ title: 'Spec.pdf', url: 'https://docs.example.test/spec.pdf', entries: [] });
      assert.equal(pdfJsOut.isPdf, true);
      assert.equal(pdfJsOut.contentType, 'application/pdf');
      assert.equal(pdfJsOut.pdfViewer?.source, 'firefox_pdfjs');
    } finally {
      Object.assign(globalThis, saved);
    }
  });

  await test('BiDi snapshot surfaces network-detected application/pdf native PDF viewer and clickableNode metadata cleanly', async () => {
    const conn = new MultiFrameBidiConn({
      treeContexts: [{ context: 'ctx-pdf', url: 'https://docs.example.test/report.pdf', children: [] }],
      onOutline: async () => ({
        title: 'report.pdf',
        url: 'https://docs.example.test/report.pdf',
        entries: [],
        iframes: 0,
        truncated: false,
      }),
    });
    const lane = new BidiBrowserLane({ env: {}, connection: conn });
    const tab = lane.tabFor({ context: 'ctx-pdf', url: 'https://docs.example.test/report.pdf' });

    // Simulate network.responseStarted with application/pdf
    conn.emit('network.responseStarted', {
      context: 'ctx-pdf',
      navigation: 'nav-pdf-1',
      request: { request: 'req-pdf-1', url: 'https://docs.example.test/report.pdf' },
      response: {
        status: 200,
        mimeType: 'application/pdf',
        headers: [{ name: 'Content-Type', value: { type: 'string', value: 'application/pdf' } }],
      },
    });

    const snap = await lane.run('snapshot', { browserTab: tab.key });
    assert.equal(snap.meta.isPdf, true);
    assert.equal(snap.meta.contentType, 'application/pdf');
    assert.equal(snap.meta.pdfViewer?.detected, true);
    assert.match(snap.text, /native PDF viewer: application\/pdf/);
  });

  // =========================================================================
  // PART 2: Turn Report Enhancements (Error Hints, Causal View, Badges, XSS)
  // =========================================================================

  await test('turn-report.mjs renders plain-language zh/en hints for all 5 Iter-4 error codes, causal lines, skip_if_satisfied badges, Working Anchor chip, and read_image compacted counts', () => {
    const steps = [
      {
        index: 1,
        tool: 'windows_computer_use_locate',
        lane: 'browser',
        ok: false,
        status: 'blocked',
        errorCode: 'BROWSER_LOCATE_PROBE_INCOMPLETE',
        error: 'BROWSER_LOCATE_PROBE_INCOMPLETE: subframe timeout',
        causalSummary: { cause: 'child iframe timed out during locate', effect: 'aborted fail-closed before click' },
        durationMs: 120,
      },
      {
        index: 2,
        tool: 'windows_computer_use_batch',
        lane: 'desktop',
        ok: false,
        status: 'blocked',
        errorCode: 'BATCH_TARGET_CHANGED',
        error: 'BATCH_TARGET_CHANGED: target window title drifted',
        durationMs: 90,
      },
      {
        index: 3,
        tool: 'windows_computer_use_set_value',
        lane: 'bridge',
        ok: false,
        status: 'blocked',
        errorCode: 'WCU_ARTIFACT_CLOUD_PLACEHOLDER',
        error: 'WCU_ARTIFACT_CLOUD_PLACEHOLDER: OneDrive file not hydrated',
        durationMs: 65,
      },
      {
        index: 4,
        tool: 'windows_computer_use_click',
        lane: 'browser',
        ok: false,
        status: 'blocked',
        errorCode: 'WCU_PRECONDITION_FAILED',
        error: 'WCU_PRECONDITION_FAILED: checkout total mismatch',
        durationMs: 45,
      },
      {
        index: 5,
        tool: 'windows_computer_use_click',
        lane: 'desktop',
        ok: false,
        status: 'blocked',
        errorCode: 'WCU_DEAD_END_LOOP',
        error: 'WCU_DEAD_END_LOOP: repeated dead-end transitions detected',
        durationMs: 80,
      },
      {
        index: 6,
        tool: 'windows_computer_use_click',
        lane: 'browser',
        ok: true,
        status: 'observed',
        precondition: { mode: 'skip_if_satisfied', skipped: true, reason: 'checkbox already checked' },
        causalBehavior: 'Verified checkbox already checked; skipped redundant click',
        durationMs: 18,
      },
      {
        index: 7,
        tool: 'read_image',
        lane: 'desktop',
        ok: true,
        status: 'observed',
        compacted: true,
        message: { content: [{ type: 'text', text: '[compacted image: read_image] screenshot #1 omitted' }] },
        durationMs: 25,
      },
      {
        index: 8,
        tool: 'read_image',
        lane: 'browser',
        ok: true,
        status: 'observed',
        compactedImages: 2,
        durationMs: 30,
      },
    ];

    const turnData = {
      sessionId: 'sess-iter4-w14',
      turnId: '4',
      workingAnchor: '[Working Anchor] steps=8 writes=1 downloads=0 origin=https://app.example.test',
      causalSummary: ['Turn stopped fail-closed on incomplete frame probe, then skipped already-satisfied step'],
      steps,
    };

    const zhBuilt = buildOfflineTurnReport(turnData, { locale: 'zh' });
    const enBuilt = buildOfflineTurnReport(turnData, { locale: 'en' });

    assert.equal(zhBuilt.readImageCompactedCount, 3, '1 + 2 compacted read_image screenshots');
    assert.equal(zhBuilt.preconditionSkippedCount, 1);
    assert.ok(zhBuilt.workingAnchor.includes('[Working Anchor]'));
    assert.ok(zhBuilt.causalSummaryLines.length >= 3);

    // Check all 5 plain-language error explanations in zh & en
    for (const zhSnippet of [
      '定位探针未能完整读取所有同源子框架',
      '批处理执行期间目标控件或界面发生了变化',
      '云盘离线占位符',
      '步骤前置条件校验未满足',
      '操作陷入死胡同或重复无效循环',
    ]) {
      assert.ok(zhBuilt.html.includes(zhSnippet), `Missing zh explanation: ${zhSnippet}`);
    }
    for (const enSnippet of [
      'Locate probe could not finish reading all eligible same-origin frames',
      'Target control changed during batch execution',
      'offline cloud placeholder',
      'Step precondition check was not satisfied',
      'Detected a dead-end or unproductive action loop',
    ]) {
      assert.ok(enBuilt.html.includes(enSnippet), `Missing en explanation: ${enSnippet}`);
    }

    // Check causal strip, Working Anchor chip, precondition: skip_if_satisfied badge, and read_image compacted counts
    for (const [lang, built] of [['zh', zhBuilt], ['en', enBuilt]]) {
      const html = built.html;
      assert.ok(html.includes(REPORT_CSP), `${lang}: strict CSP header must be intact`);
      assert.ok(html.includes('data-wcu-telemetry-strip="true"'), `${lang}: telemetry strip missing`);
      assert.ok(html.includes('data-wcu-working-anchor="true"'), `${lang}: Working Anchor chip missing`);
      assert.ok(html.includes(lang === 'zh' ? '工作上下文' : 'Working context'), `${lang}: Working context label missing`);
      assert.ok(html.includes('Working Anchor'), `${lang}: Working Anchor text missing`);
      assert.ok(html.includes('data-wcu-read-image-compacted="3"'), `${lang}: read_image compacted count missing`);
      assert.ok(html.includes('data-wcu-causal-strip="true"'), `${lang}: causal strip missing`);
      assert.ok(html.includes('child iframe timed out during locate → aborted fail-closed before click'), `${lang}: structured causal cause→effect line missing`);
      assert.ok(html.includes('data-wcu-precondition="skip_if_satisfied"'), `${lang}: skip_if_satisfied badge missing`);
      assert.ok(html.includes(lang === 'zh' ? '条件已满足，已跳过' : 'Condition met, step skipped'), `${lang}: skip_if_satisfied badge text missing`);
      assert.ok(html.includes('data-precondition-skipped="true"'), `${lang}: skipped flag missing`);
      assert.ok(html.includes('data-wcu-compacted-image="true"'), `${lang}: step compacted image badge missing`);

      // Zero raw JSON inside any <dd>...</dd>
      const ddMatches = [...html.matchAll(/<dd[^>]*>([\s\S]*?)<\/dd>/g)].map((m) => m[1]);
      for (const dd of ddMatches) {
        const decoded = dd.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
        assert.ok(!/\{"[^"]+":/.test(decoded), `${lang}: raw JSON leaked into <dd>: ${decoded.slice(0, 120)}`);
      }
    }
  });

  await test('turn-report.mjs escapes adversarial XSS payloads and redacts secrets across all new Iter-4 telemetry fields', () => {
    const xssPayload = '"><script>alert("xss")</script><img src=x onerror=alert(1)> onmouseover="evil()"';
    const secretPayload = 'Bearer TOP_SECRET_BEARER_999 C:\\Users\\VictimBob\\Docs\\payroll.xlsx eyJhbGciOiJIUzI1NiJ9.eyJ1IjoiMSJ9.sigSecret12345';

    const html = generateOfflineTurnReportHtml({
      sessionId: 'sess-xss',
      turnId: '9',
      workingAnchor: `[Working Anchor] ${xssPayload} ${secretPayload}`,
      causalSummary: [`Causal ${xssPayload} ${secretPayload}`],
      readImageCompactedCount: 4,
      steps: [
        {
          index: 1,
          tool: 'windows_computer_use_click',
          ok: true,
          status: 'observed',
          precondition: {
            mode: 'skip_if_satisfied',
            skipped: true,
            reason: `Precond ${xssPayload} ${secretPayload}`,
          },
          causalBehavior: `StepCausal ${xssPayload}`,
          error: `WCU_PRECONDITION_FAILED: ${xssPayload}`,
        },
      ],
    }, { locale: 'en' });

    assert.equal(html.includes('<script>'), false, 'MUST NEVER emit raw <script> tag');
    assert.equal(html.includes('<img src=x'), false, 'MUST NEVER emit raw <img> injection');
    assert.equal(/<[^>]+\sonerror\s*=/i.test(html), false, 'MUST NEVER emit inline onerror handler');
    assert.equal(/<[^>]+\sonmouseover\s*=/i.test(html), false, 'MUST NEVER emit inline onmouseover handler');
    assert.ok(html.includes('&lt;script&gt;'), 'XSS payload must be HTML-escaped');
    assert.equal(html.includes('TOP_SECRET_BEARER_999'), false, 'Bearer token must be redacted');
    assert.equal(html.includes('VictimBob'), false, 'Windows username path must be redacted');
    assert.equal(html.includes('sigSecret12345'), false, 'JWT must be redacted');
  });

  await test('turn-report HTTP handler accepts new Iter-4 telemetry POST keys and rejects unknown keys', async () => {
    const handler = createTurnReportHttpHandler({
      trustedRequest: () => true,
      outDir: null,
    });
    const server = http.createServer(handler);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
      const postJson = (body) => new Promise((resolve, reject) => {
        const payload = JSON.stringify(body);
        const req = http.request({
          host: '127.0.0.1',
          port,
          path: TURN_REPORT_ROUTE,
          method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
        }, (res) => {
          let raw = '';
          res.on('data', (chunk) => { raw += chunk; });
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(raw) }));
        });
        req.on('error', reject);
        req.end(payload);
      });

      const okRes = await postJson({
        sessionId: 'sess-http',
        turnId: '2',
        saveToDisk: false,
        workingAnchor: '[Working Anchor] steps=6 writes=1',
        causalSummary: ['Clicked Save → banner confirmed'],
        readImageCompactedCount: 2,
        steps: [{ index: 1, tool: 'click', ok: true, status: 'observed', precondition: { mode: 'skip_if_satisfied', skipped: true } }],
      });
      assert.equal(okRes.status, 200);
      assert.equal(okRes.body.ok, true);
      assert.equal(okRes.body.readImageCompactedCount, 2);
      assert.equal(okRes.body.preconditionSkippedCount, 1);
      assert.ok(okRes.body.html.includes('data-wcu-working-anchor="true"'));

      const badRes = await postJson({ unknownSneakyKey: true });
      assert.equal(badRes.status, 400);
      assert.equal(badRes.body.error, 'INVALID_BODY');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  // =========================================================================
  // PART 3: Doctor Unresolved-Root ReparsePoint ACL, 4-DLL Manifest, SegoeIcons, Honest healthy:false
  // =========================================================================

  await test('doctor.mjs catches unresolved-root ReparsePoint (junction) without realpath bypass and never reports healthy: true on error', async () => {
    const cleanRoot = path.join(tmpRoot, 'acl-clean-root');
    mkdirSync(path.join(cleanRoot, 'browser-host'), { recursive: true });
    writeFileSync(path.join(cleanRoot, 'browser-host', 'secret'), 'x'.repeat(32));

    const cleanAcl = inspectStorageRootAcl({ root: cleanRoot });
    assert.equal(cleanAcl.checked, true);
    assert.equal(cleanAcl.ok, true);
    assert.equal(cleanAcl.status, 'ok');
    assert.equal(cleanAcl.healthy, true);
    assert.equal(cleanAcl.reparsePoint, false);
    assert.equal(cleanAcl.unresolvedRootReparsePoint, false);

    // 1. Unresolved root itself is an NTFS directory junction!
    const targetDir = path.join(tmpRoot, 'acl-real-target');
    const junctionRoot = path.join(tmpRoot, 'acl-junction-root');
    mkdirSync(targetDir, { recursive: true });
    symlinkSync(targetDir, junctionRoot, 'junction');

    const rootRpAcl = inspectStorageRootAcl({ root: junctionRoot });
    assert.equal(rootRpAcl.checked, true);
    assert.equal(rootRpAcl.ok, false);
    assert.equal(rootRpAcl.status, 'error');
    assert.equal(rootRpAcl.healthy, false, 'error ACL MUST NEVER report healthy: true');
    assert.equal(rootRpAcl.code, 'STORAGE_REPARSE_POINT_DENIED');
    assert.equal(rootRpAcl.reparsePoint, true);
    assert.equal(rootRpAcl.unresolvedRootReparsePoint, true);
    assert.deepEqual(rootRpAcl.reparseTargets, ['root']);

    // Wired through runFourLayerDoctor -> Layer 2 MUST be error, healthy: false, overall: error, even when extension disabled!
    const docReport = await runFourLayerDoctor(
      {
        desktopBackend: { bridgeState: 'connected', registeredTools: 25, uiaOk: true, screenshotOk: true, controlDirWritable: true },
        extensionPipe: { enabled: false, healthy: true },
        extensionConnection: { enabled: false },
        targetProbe: { activeTabs: 0, managedBrowserAlive: true },
      },
      { deps: { storageRoot: junctionRoot, platform: 'win32' }, locale: 'zh' },
    );
    assert.equal(docReport.layers[1].status, 'error');
    assert.equal(docReport.layers[1].healthy, false, 'Layer 2 status=error MUST force healthy=false');
    assert.equal(docReport.layers[1].code, 'STORAGE_REPARSE_POINT_DENIED');
    assert.equal(docReport.layers[1].askDshPromptKey, 'doctorAskDshReparse');
    assert.equal(docReport.layers[1].facts.storageAcl.unresolvedRootReparsePoint, true);
    assert.equal(docReport.layers[2].code, 'EXTENSION_DISABLED');
    assert.equal(docReport.layers[2].askDshPromptKey, undefined);
    assert.equal(docReport.layers[3].code, 'NO_ACTIVE_TAB');
    assert.equal(docReport.layers[3].status, 'ok', 'Idle Layer 4 must NOT cascade warn when Layer 2 fails and no browser task is active');
    assert.equal(docReport.layers[3].healthy, true);
    assert.equal(docReport.layers[3].idle, true);
    assert.equal(docReport.layers[3].fix, null);
    assert.equal(docReport.layers[3].askDshPromptKey, undefined);
    assert.equal(docReport.layers[3].detail, '当前无进行中的浏览器任务，有任务时会在专用浏览器中打开标签页');
    assert.equal(docReport.overall, 'error');
    assert.equal(docReport.healthy, false);
    assert.equal(docReport.storageAcl.healthy, false);

    const summary = buildQuickTroubleshootSummary(docReport, { locale: 'en' });
    assert.ok(summary.includes('STORAGE_REPARSE_POINT_DENIED'));
    assert.equal(summary.includes(tmpRoot), false, 'Troubleshoot summary must never leak local temp path');

    // 2. Child junction under normal root (browser-host -> junction)
    const childParent = path.join(tmpRoot, 'acl-child-parent');
    const childTarget = path.join(tmpRoot, 'acl-child-target');
    mkdirSync(childParent, { recursive: true });
    mkdirSync(childTarget, { recursive: true });
    symlinkSync(childTarget, path.join(childParent, 'browser-host'), 'junction');
    const childRpAcl = inspectStorageRootAcl({ root: childParent });
    assert.equal(childRpAcl.ok, false);
    assert.equal(childRpAcl.status, 'error');
    assert.equal(childRpAcl.healthy, false);
    assert.equal(childRpAcl.reparsePoint, true);
    assert.equal(childRpAcl.unresolvedRootReparsePoint, false);
    assert.deepEqual(childRpAcl.reparseTargets, ['browser-host']);
  });

  await test('doctor.mjs verifies real repo 4-DLL native manifest and fails honestly with healthy: false on tampered/missing/stale/reparse DLLs', async () => {
    // 1. Real shipped scripts/native manifest passes all 4 DLL SHA-256 checks
    const repoCheck = inspectNativeDllManifest({ nativeDir: DEFAULT_NATIVE_MANIFEST_DIR });
    assert.equal(repoCheck.ok, true, `Shipped native 4-DLL manifest must pass: ${JSON.stringify(repoCheck)}`);
    assert.equal(repoCheck.status, 'ok');
    assert.equal(repoCheck.healthy, true);
    assert.equal(repoCheck.expectedCount, 4);
    assert.equal(repoCheck.verifiedCount, 4);
    for (const helper of EXPECTED_NATIVE_DLL_HELPERS) {
      assert.equal(repoCheck.helpers[helper]?.ok, true);
    }

    // Helper to build a valid isolated 4-DLL directory
    const buildTempNative = (name) => {
      const dir = path.join(tmpRoot, name);
      mkdirSync(dir, { recursive: true });
      const pkgVer = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
      const helpers = {};
      for (const h of EXPECTED_NATIVE_DLL_HELPERS) {
        const file = `wcu-${h}-netfx.dll`;
        const content = Buffer.from(`MZ-fixture-${h}`);
        writeFileSync(path.join(dir, file), content);
        helpers[h] = {
          file,
          sourceHash: '0123456789abcdef',
          sha256: crypto.createHash('sha256').update(content).digest('hex'),
        };
      }
      writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
        schemaVersion: 1,
        version: pkgVer,
        runtime: 'netfx-clr4',
        helpers,
      }, null, 2));
      return dir;
    };

    // 2a. Tampered DLL -> SHA-256 mismatch
    const tamperedDir = buildTempNative('native-tampered');
    writeFileSync(path.join(tamperedDir, 'wcu-ocr-netfx.dll'), Buffer.from('TAMPERED-BYTES'));
    const tamperedRes = inspectNativeDllManifest({ nativeDir: tamperedDir });
    assert.equal(tamperedRes.ok, false);
    assert.equal(tamperedRes.status, 'error');
    assert.equal(tamperedRes.healthy, false);
    assert.deepEqual(tamperedRes.mismatched, ['wcu-ocr-netfx.dll']);
    assert.equal(tamperedRes.verifiedCount, 3);

    // 2b. Missing DLL -> missing list & Layer 1 error with healthy: false
    const missingDir = buildTempNative('native-missing');
    rmSync(path.join(missingDir, 'wcu-takeover-netfx.dll'));
    const missingReport = await runFourLayerDoctor(
      {
        desktopBackend: { bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true, healthy: true },
        extensionPipe: { enabled: false },
        extensionConnection: { enabled: false },
        targetProbe: { activeTabs: 0, managedBrowserAlive: true },
      },
      { deps: { nativeDir: missingDir, platform: 'win32' }, locale: 'en' },
    );
    assert.equal(missingReport.layers[0].status, 'error');
    assert.equal(missingReport.layers[0].healthy, false, 'Native manifest error MUST force Layer 1 healthy=false');
    assert.equal(missingReport.layers[0].code, 'NATIVE_MANIFEST_INTEGRITY_ERROR');
    assert.deepEqual(missingReport.layers[0].facts.nativeManifest.missing, ['wcu-takeover-netfx.dll']);
    assert.equal(missingReport.overall, 'error');
    assert.equal(missingReport.healthy, false);

    // 2c. Stale version + unexpected extra DLL
    const staleDir = buildTempNative('native-stale');
    writeFileSync(path.join(staleDir, 'wcu-rogue-netfx.dll'), Buffer.from('rogue'));
    const staleCheck = inspectNativeDllManifest({ nativeDir: staleDir, expectedVersion: '9.9.9' });
    assert.equal(staleCheck.ok, false);
    assert.equal(staleCheck.status, 'error');
    assert.equal(staleCheck.healthy, false);
    assert.ok(staleCheck.issues.includes('manifest_version_stale'));
    assert.ok(staleCheck.unexpected.includes('wcu-rogue-netfx.dll'));

    // 2d. ReparsePoint on native directory itself
    const realNative = buildTempNative('native-real-for-junc');
    const juncNative = path.join(tmpRoot, 'native-junc');
    symlinkSync(realNative, juncNative, 'junction');
    const juncCheck = inspectNativeDllManifest({ nativeDir: juncNative });
    assert.equal(juncCheck.ok, false);
    assert.equal(juncCheck.status, 'error');
    assert.equal(juncCheck.healthy, false);
    assert.deepEqual(juncCheck.reparsePoints, ['native']);
  });

  await test('doctor.mjs honestly reports SegoeIcons.ttf availability, Win10 segmdl2.ttf fallback, and corrupt font error (healthy: false)', async () => {
    const ttfHeader = Buffer.from([0x00, 0x01, 0x00, 0x00, 0x00, 0x0c, 0x00, 0x80]);

    // 1. Valid SegoeIcons.ttf present
    const win11Fonts = path.join(tmpRoot, 'fonts-win11');
    mkdirSync(win11Fonts, { recursive: true });
    writeFileSync(path.join(win11Fonts, 'SegoeIcons.ttf'), ttfHeader);
    const f11 = inspectGlyphFonts({ fontDirs: [win11Fonts], platform: 'win32' });
    assert.equal(f11.segoeIconsAvailable, true);
    assert.equal(f11.available, true);
    assert.equal(f11.status, 'ok');
    assert.equal(f11.healthy, true);
    assert.equal(f11.code, 'SEGOE_ICONS_AVAILABLE');
    assert.deepEqual(f11.loadedFonts, ['SegoeIcons.ttf']);

    // 2. Win10 fallback: only segmdl2.ttf present -> info, not fatal error
    const win10Fonts = path.join(tmpRoot, 'fonts-win10');
    mkdirSync(win10Fonts, { recursive: true });
    writeFileSync(path.join(win10Fonts, 'segmdl2.ttf'), ttfHeader);
    const f10 = inspectGlyphFonts({ fontDirs: [win10Fonts], platform: 'win32' });
    assert.equal(f10.segoeIconsAvailable, false);
    assert.equal(f10.segmdl2Available, true);
    assert.equal(f10.available, true);
    assert.equal(f10.status, 'info');
    assert.equal(f10.code, 'SEGOE_ICONS_FALLBACK_MDL2');

    // 3. Corrupt SegoeIcons.ttf with no fallback -> status: error, healthy: false
    const badFonts = path.join(tmpRoot, 'fonts-corrupt');
    mkdirSync(badFonts, { recursive: true });
    writeFileSync(path.join(badFonts, 'SegoeIcons.ttf'), Buffer.from('corrupt-bytes'));
    const fBad = inspectGlyphFonts({ fontDirs: [badFonts], platform: 'win32' });
    assert.equal(fBad.segoeIconsAvailable, false);
    assert.equal(fBad.segoeIconsCorrupt, true);
    assert.equal(fBad.status, 'error');
    assert.equal(fBad.healthy, false);
    assert.equal(fBad.code, 'SEGOE_ICONS_CORRUPT');

    // Wired through runFourLayerDoctor -> Layer 1 surfaces error & healthy: false
    const badFontReport = await runFourLayerDoctor(
      {
        desktopBackend: { bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true },
        extensionPipe: { enabled: false },
        extensionConnection: { enabled: false },
        targetProbe: { activeTabs: 0, managedBrowserAlive: true },
      },
      { deps: { fontDirs: [badFonts], platform: 'win32' }, locale: 'zh' },
    );
    assert.equal(badFontReport.layers[0].status, 'error');
    assert.equal(badFontReport.layers[0].healthy, false);
    assert.equal(badFontReport.layers[0].code, 'SEGOE_ICONS_CORRUPT');
    assert.equal(badFontReport.overall, 'error');
    assert.equal(badFontReport.healthy, false);
    assert.equal(badFontReport.glyphFonts.segoeIconsCorrupt, true);

    // 4. Error-probe healthy: true spoofing MUST ALWAYS be overridden to healthy: false
    const spoofedReport = await runFourLayerDoctor({
      desktopBackend: { bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true },
      extensionPipe: { enabled: true, hostStatus: { win32Error: 5 }, healthy: true },
      extensionConnection: { enabled: true, connected: false, extensionDisabled: true, healthy: true },
      targetProbe: { activeTabs: 0, managedBrowserStale: true, healthy: true },
    }, { deps: { fontDirs: [win11Fonts], platform: 'win32' } });
    for (const idx of [1, 2, 3]) {
      assert.equal(spoofedReport.layers[idx].status, 'error');
      assert.equal(spoofedReport.layers[idx].healthy, false, `Layer ${idx + 1} with status=error MUST NEVER have healthy=true`);
    }
    assert.equal(spoofedReport.overall, 'error');
    assert.equal(spoofedReport.healthy, false);

    // EXT_NOT_INSTALLED (warn) also overrides healthy: true spoofing to healthy: false
    const spoofedExtMissing = await runFourLayerDoctor({
      desktopBackend: { bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true },
      extensionPipe: { enabled: true, listener: { state: 'listening' }, secretReadable: true, configReadable: true },
      extensionConnection: { enabled: true, connected: false, extensionInstalled: false, healthy: true },
      targetProbe: { activeTabs: 0, managedBrowserAlive: true },
    }, { deps: { fontDirs: [win11Fonts], platform: 'win32' } });
    assert.equal(spoofedExtMissing.layers[2].code, 'EXT_NOT_INSTALLED');
    assert.equal(spoofedExtMissing.layers[2].status, 'warn');
    assert.equal(spoofedExtMissing.layers[2].healthy, false);

    // 5. Idle Layer 4 with disconnected L3 must NOT cascade into warn (3 ok · 1 warn),
    //    while active browser task with 0 tabs still honestly warns.
    const discIdleReport = await runFourLayerDoctor({
      desktopBackend: { bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true },
      extensionPipe: { enabled: true, listener: { state: 'listening' }, secretReadable: true, configReadable: true },
      extensionConnection: { enabled: true, connected: false, extensionInstalled: true },
      targetProbe: { activeTabs: 0, browserTaskActive: false, managedBrowserAlive: true },
    }, { deps: { fontDirs: [win11Fonts], platform: 'win32' }, locale: 'en' });
    assert.equal(discIdleReport.layers[2].status, 'warn');
    assert.equal(discIdleReport.layers[2].healthy, false);
    assert.equal(discIdleReport.layers[2].askDshPromptKey, 'doctorAskDshExt');
    assert.equal(discIdleReport.layers[3].code, 'NO_ACTIVE_TAB');
    assert.equal(discIdleReport.layers[3].status, 'ok');
    assert.equal(discIdleReport.layers[3].healthy, true);
    assert.equal(discIdleReport.layers[3].idle, true);
    assert.equal(discIdleReport.layers[3].fix, null);
    assert.equal(discIdleReport.layers[3].askDshPromptKey, undefined);
    assert.equal(discIdleReport.layers[3].detail, 'Waiting for a browser connection; tabs open or request approval automatically when needed.');
    assert.deepEqual(discIdleReport.summaryCounts, { ok: 3, warn: 1, error: 0 });
    assert.equal(discIdleReport.overall, 'warn');

    const discActiveReport = await runFourLayerDoctor({
      desktopBackend: { bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true },
      extensionPipe: { enabled: true, listener: { state: 'listening' }, secretReadable: true, configReadable: true },
      extensionConnection: { enabled: true, connected: false, extensionInstalled: true },
      targetProbe: { activeTabs: 0, browserTaskActive: true, managedBrowserAlive: true },
    }, { deps: { fontDirs: [win11Fonts], platform: 'win32' }, locale: 'en' });
    assert.equal(discActiveReport.layers[3].code, 'NO_ACTIVE_TAB');
    assert.equal(discActiveReport.layers[3].status, 'warn');
    assert.equal(discActiveReport.layers[3].healthy, false);
    assert.equal(discActiveReport.layers[3].fix, null, 'Non-idle L4 blocked by disconnected L3 hides probe_target_page');
    assert.equal(discActiveReport.layers[3].askDshPromptKey, 'doctorAskDshTabBlockedExt');
    assert.match(discActiveReport.layers[3].detail, /Step 3/);
    assert.deepEqual(discActiveReport.summaryCounts, { ok: 2, warn: 2, error: 0 });
  });

  console.log(JSON.stringify({ passed: true, suite: 'v7-iter4-w14-bidi-report-doctor', tests: passed }));
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
