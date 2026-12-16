// Iteration 3 Wave-3A (Iter3-W02): Browser Core, CDP, Frames, Settle & Loop Guard regressions.
// Strictly headless / mock-driven (no host GUI windows).
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { BrowserLane } from '../mcp/browser.mjs';
import { BrowserFrames } from '../mcp/browser-frames.mjs';
import { createLoopGuard, hasVisibleEffect } from '../mcp/browser-loop-guard.mjs';
import { buildOutline, renderOutline, shouldRenderOutlineId } from '../mcp/browser-outline.mjs';
import { domElement } from '../mcp/browser-bidi-dom.mjs';
import { BidiBrowserLane } from '../mcp/browser-bidi.mjs';
import { serveExtension, handshakeMac, createExtensionBroker } from '../mcp/browser-extension.mjs';
import net from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import vm from 'node:vm';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function makeMockBrowser(overrides = {}) {
  return {
    key: overrides.key ?? 'agent',
    name: overrides.name ?? 'Mock Chrome (agent)',
    source: overrides.source ?? 'agent',
    status: 'connected',
    pid: process.pid,
    pidNs: 'win32',
    cdp: {
      closed: false,
      send: async () => ({}),
      ...(overrides.cdp ?? {}),
    },
    ...overrides,
  };
}

function makeMockTab(lane, browser, overrides = {}) {
  const tab = lane.tabFor(browser, {
    targetId: overrides.targetId ?? `tgt-${Math.random().toString(16).slice(2, 10)}`,
    title: overrides.title ?? 'Mock Page',
    url: overrides.url ?? 'https://app.example.test/page',
  });
  tab.sessionId = overrides.sessionId ?? `sess-${tab.key}`;
  tab.mainFrameId = overrides.mainFrameId ?? tab.targetId;
  tab.document = overrides.document ?? 'doc-1';
  tab.documentVersion = overrides.documentVersion ?? 1;
  tab.frames = new Map([[tab.mainFrameId, {
    id: tab.mainFrameId,
    parentId: null,
    sessionId: tab.sessionId,
    rendererRoot: tab.mainFrameId,
    document: tab.document,
    url: tab.url,
  }]]);
  tab.framesDirty = false;
  tab.framesRefreshedEpoch = tab.frameTreeEpoch ?? 0;
  tab.framesRefreshedAt = Date.now();
  Object.assign(tab, overrides);
  return tab;
}

function makeScrollTestHarness({
  items,
  initialScrollTop = 12000,
  scrollHeight = 20000,
  clientHeight = 260,
  onScrollIntoView = null,
  wheelMovesContainer = true,
  initialWindowScrollY = 0,
  shiftWindowOnScrollIntoView = false,
} = {}) {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const browser = makeMockBrowser();
  const tab = makeMockTab(lane, browser, { url: 'https://vlist.example.test/list' });
  tab.ids.set(1, 9000);
  tab.numbers.set(9000, 1);

  const containerRect = { left: 20, top: 100, right: 420, bottom: 100 + clientHeight, width: 400, height: clientHeight };
  const resolvedObjIds = [];
  const releasedObjIds = [];
  const scrollIntoViewCalls = [];
  let readAxCalls = 0;

  const containerEl = {
    nodeType: 1,
    isConnected: true,
    scrollTop: initialScrollTop,
    scrollLeft: 0,
    scrollHeight,
    clientHeight,
    scrollWidth: 400,
    clientWidth: 400,
    _style: { overflowY: 'auto', overflowX: 'hidden', overflow: 'auto', display: 'block', visibility: 'visible' },
    getBoundingClientRect: () => ({ ...containerRect }),
    contains: target => Boolean(target && target._inContainer === true),
  };

  const docScroller = {
    nodeType: 1,
    scrollTop: initialWindowScrollY,
    scrollLeft: 0,
    scrollHeight: 4000,
    clientHeight: 720,
  };
  const mockWin = {
    get scrollX() { return docScroller.scrollLeft; },
    get scrollY() { return docScroller.scrollTop; },
    scrollTo(opts) {
      if (opts && typeof opts === 'object') {
        if (typeof opts.left === 'number') docScroller.scrollLeft = opts.left;
        if (typeof opts.top === 'number') docScroller.scrollTop = opts.top;
      }
    },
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
      _rowKey: spec.rowKey ?? null,
      _style: {
        display: spec.display ?? 'block',
        visibility: spec.visibility ?? 'visible',
        position: 'static',
      },
      innerText: spec.text,
      textContent: spec.text,
      getAttribute(attr) {
        return attr === 'data-row-key' ? this._rowKey : null;
      },
      closest() { return this; },
      contains(other) { return other === this; },
      getRootNode() { return mockDoc; },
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
        if (shiftWindowOnScrollIntoView) {
          docScroller.scrollTop += 350;
        }
        if (this._inContainer) {
          const rect = this.getBoundingClientRect();
          if (rect.bottom > containerRect.bottom) {
            containerEl.scrollTop += (rect.bottom - containerRect.bottom);
          } else if (rect.top < containerRect.top) {
            containerEl.scrollTop = Math.max(0, containerEl.scrollTop - (containerRect.top - rect.top));
          }
        }
        if (typeof onScrollIntoView === 'function') {
          onScrollIntoView({ el: this, spec, containerEl });
        }
      },
    };
    const objId = `obj-item-${spec.backendNodeId}`;
    objRegistry.set(objId, el);
    domByBackendId.set(spec.backendNodeId, { objId, el, spec });
  }

  const mockDoc = {
    scrollingElement: docScroller,
    documentElement: docScroller,
    body: docScroller,
    elementFromPoint(x, y) {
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
    const fn = new Function('getComputedStyle', 'innerWidth', 'innerHeight', 'document', 'window', `return (${fnDeclaration});`)(
      mockGetComputedStyle,
      1280,
      720,
      mockDoc,
      mockWin,
    );
    return fn.apply(target, resolvedArgs);
  };

  lane.guardPage = () => {};
  lane.nodeFor = (_t, idx) => (idx === 1 ? 9000 : undefined);
  lane.resolveElement = async (_t, bNode) => (bNode === 9000 ? 'obj-container' : domByBackendId.get(bNode)?.objId ?? null);
  lane.pointFor = async () => ({ x: 220, y: 230 });
  lane.redactNodes = async () => {};
  lane.checkLocation = async () => {};
  let scopeCount = 0;
  lane.frames = {
    key: n => n,
    validate: async () => {},
    setNetworkEnabled: async () => {},
    scope: async fn => {
      scopeCount++;
      return fn();
    },
    readAX: async () => {
      readAxCalls++;
      return {
        nodes: [
          { nodeId: 'root', role: { value: 'RootWebArea' }, childIds: items.map(it => `n-${it.backendNodeId}`) },
          ...items.map(it => {
            const liveEl = domByBackendId.get(it.backendNodeId)?.el;
            return {
              nodeId: `n-${it.backendNodeId}`,
              backendDOMNodeId: it.backendNodeId,
              role: { value: 'listitem' },
              name: { value: liveEl ? liveEl.innerText : it.text },
            };
          }),
        ],
      };
    },
  };
  lane.call = async (_t, objId, fnSrc, fnArgs = []) => evalFn(objId, fnSrc, fnArgs.map(value => ({ value })));
  lane.send = async (_t, method, params = {}) => {
    if (method === 'Runtime.evaluate') {
      if (params.expression === 'location.href') return { result: { value: tab.url } };
      return { result: { value: { reason: 'quiet' } } };
    }
    if (method === 'DOM.resolveNode') {
      const rec = domByBackendId.get(params.backendNodeId);
      if (rec) {
        resolvedObjIds.push(rec.objId);
        return { object: { objectId: rec.objId } };
      }
      return {};
    }
    if (method === 'Runtime.releaseObject') {
      releasedObjIds.push(params.objectId);
      return {};
    }
    if (method === 'Runtime.callFunctionOn') {
      const value = params.awaitPromise
        ? await evalFn(params.objectId, params.functionDeclaration, params.arguments ?? [])
        : evalFn(params.objectId, params.functionDeclaration, params.arguments ?? []);
      return { result: { value } };
    }
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseWheel') {
      if (wheelMovesContainer) {
        const maxTop = Math.max(0, containerEl.scrollHeight - containerEl.clientHeight);
        containerEl.scrollTop = Math.max(0, Math.min(maxTop, containerEl.scrollTop + Number(params.deltaY || 0)));
      }
      return {};
    }
    return {};
  };

  return {
    lane,
    tab,
    containerEl,
    docScroller,
    resolvedObjIds,
    releasedObjIds,
    scrollIntoViewCalls,
    getReadAxCalls: () => readAxCalls,
    getScopeCount: () => scopeCount,
  };
}

// ============================================================================
// 1. Codex P1-2: Virtual list recycling negative cases + B15 P2-3
// ============================================================================
test('1a. Codex P1-2 negative #1: overscan node recycled with changed rowKey during scrollIntoView is rejected', async () => {
  const h = makeScrollTestHarness({
    initialScrollTop: 12000,
    items: [
      { backendNodeId: 342, absTop: 12276, height: 36, rowKey: 'row-342', text: 'Item #342' },
    ],
    onScrollIntoView: ({ el }) => {
      // Simulate virtualizer keeping same backend DOM node but recycling it to a different rowKey.
      el._rowKey = 'row-999';
      el.innerText = 'Item #999';
      el.textContent = 'Item #999';
    },
  });
  const res = await h.lane.scrollUntil(h.tab, {
    containerElementId: `${h.tab.key}:1`,
    deltaY: 400,
    maxScrolls: 1,
    find: { text: 'Item #342' },
    stopAtBottom: true,
  }, {});
  assert.equal(res.meta.ok, true);
  assert.equal(res.meta.matched, false, 'recycled overscan node with changed rowKey MUST NOT match');
  assert.equal(res.meta.elementId, null);
  assert.equal(h.resolvedObjIds.length, h.releasedObjIds.length, 'every resolved RemoteObject must be released');
});

test('1b. Codex P1-2 negative #2: overscan node recycled with SAME rowKey but changed AX text is rejected via fresh readAX', async () => {
  const h = makeScrollTestHarness({
    initialScrollTop: 12000,
    items: [
      { backendNodeId: 343, absTop: 12276, height: 36, rowKey: 'slot-stable', text: 'Item #343' },
    ],
    onScrollIntoView: ({ el }) => {
      // Virtualizer keeps SAME backend DOM node AND SAME rowKey ('slot-stable'), but swaps text content!
      el.innerText = 'Recycled Row #888';
      el.textContent = 'Recycled Row #888';
    },
  });
  const res = await h.lane.scrollUntil(h.tab, {
    containerElementId: `${h.tab.key}:1`,
    deltaY: 400,
    maxScrolls: 1,
    find: { text: 'Item #343' },
    stopAtBottom: true,
  }, {});
  assert.equal(res.meta.ok, true);
  assert.equal(res.meta.matched, false, 'recycled overscan node with unchanged rowKey but changed text MUST be rejected after fresh AX recheck');
  assert.ok(h.getReadAxCalls() >= 2, 'must re-read AX tree to confirm backendDOMNodeId still hits axLocator');
  assert.equal(h.resolvedObjIds.length, h.releasedObjIds.length, 'every resolved RemoteObject must be released');
});

test('1c. B15 P2-3(a)(b): overscan match restores outer document scroll, releases RemoteObjects, and runs per-iteration frames.scope', async () => {
  const h = makeScrollTestHarness({
    initialScrollTop: 11200,
    initialWindowScrollY: 120,
    shiftWindowOnScrollIntoView: true,
    items: [
      { backendNodeId: 344, absTop: 12276, height: 36, rowKey: 'row-344', text: 'Item #344' },
    ],
  });
  const res = await h.lane.scrollUntil(h.tab, {
    containerElementId: `${h.tab.key}:1`,
    deltaY: 800,
    maxScrolls: 2,
    find: { text: 'Item #344' },
    stopAtBottom: true,
  }, {});
  assert.equal(res.meta.matched, true);
  assert.equal(res.meta.rowId, 'row-344');
  assert.equal(h.docScroller.scrollTop, 120, 'SCROLL_ELEMENT_INTO_VIEW_FN must not shift outer document viewport when scrolling inside containerEl');
  assert.equal(h.resolvedObjIds.length, h.releasedObjIds.length, 'zero RemoteObject leaks in findVisibleMatch');
  assert.ok(h.getScopeCount() >= 2, `expected per-iteration frames.scope calls, got ${h.getScopeCount()}`);
});

test('1d. B15 P2-3(c): upward scroll_until (deltaY < 0) from atBottom=true uses !atTop and scrolls up via fallback', async () => {
  // Start at very bottom (scrollTop = 1740, scrollHeight = 2000, clientHeight = 260 => atBottom = true, atTop = false).
  // Disable wheel movement so performOneScroll MUST take the !atEdgeInDirection fallback (SCROLL_CONTAINER_STEP_FN)!
  const h = makeScrollTestHarness({
    initialScrollTop: 1740,
    scrollHeight: 2000,
    clientHeight: 260,
    wheelMovesContainer: false,
    items: [
      { backendNodeId: 701, absTop: 200, height: 36, rowKey: 'row-top', text: 'Top Target Row' },
    ],
  });
  const res = await h.lane.scrollUntil(h.tab, {
    containerElementId: `${h.tab.key}:1`,
    deltaY: -600,
    maxScrolls: 5,
    find: { text: 'Top Target Row' },
    stopAtBottom: true,
  }, {});
  assert.equal(res.meta.ok, true);
  assert.equal(res.meta.matched, true, 'upward scroll_until from atBottom=true must trigger fallback scroll using !atTop');
  assert.equal(res.meta.rowId, 'row-top');
  assert.ok(res.meta.scrollsPerformed >= 2 && h.containerEl.scrollTop < 1740, `expected container to scroll upward, got scrollTop=${h.containerEl.scrollTop}`);
});

// ============================================================================
// 2. B10 P0: Extension Level-3 chooseOption (selectComboboxOption) reads extPicked.chose
// ============================================================================
test('2. B10 P0: Extension Level-3 selectComboboxOption prefers extPicked.chose over args.value', async () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const browser = makeMockBrowser({
    source: 'extension',
    extCaps: { pageOpsLevel: 3, optionIntent: 1 },
  });
  const tab = makeMockTab(lane, browser, { url: 'https://form.example.test/' });
  tab.ids.set(1, 501);
  tab.numbers.set(501, 1);
  tab.last = { url: tab.url, outlineHash: 'h0', lines: new Map() };

  lane.guardPage = () => {};
  lane.frames.validate = async () => {};
  lane.frames.refresh = async () => [...tab.frames.values()];
  lane.frames.setNetworkEnabled = async () => {};
  lane.checkLocation = async () => {};
  lane.settle = async () => ({ pendingMutation: false });
  lane.resolveAndProbeElement = async () => ({
    objectId: 'obj-combo',
    probe: {
      editKind: 'custom_picker',
      accepts: true,
      hasLabelControl: false,
      beforeValue: 'Canada',
      meta: { tag: 'button', role: 'combobox', accessibleName: 'Country' },
    },
  });
  lane.send = async (_t, method, params = {}) => {
    if (method === 'Runtime.callFunctionOn' && params.functionDeclaration === globalThis.dshPageOperations.functions.selectComboboxOption) {
      return { result: { value: { ok: true, chose: 'United States', value: 'US' } } };
    }
    return {};
  };
  lane.call = async (_t, _obj, fn) => {
    if (fn === globalThis.dshPageOperations.functions.readSettledState) {
      return { connected: true, value: 'United States', sensitive: false };
    }
    return null;
  };

  const res = await lane.act(
    tab,
    'set_value',
    { elementId: `${tab.key}:1`, value: 'US', matchBy: 'value' },
    { batchSuppressObservation: true },
    501,
    false,
    tab.document,
  );
  assert.equal(res.meta.ok, true);
  assert.equal(res.meta.selectedOption, 'United States', 'must read extPicked.chose instead of falling back to raw args.value');
  assert.equal(res.meta.verification, 'observed', 'settled readback must match extPicked.chose ("United States")');
  assert.equal(res.meta.v7.reason, 'local_value_observed', 'must not trigger settled_value_mismatch when chose differs from raw args.value');
});

// ============================================================================
// 3. B10 P0: OOPIF readAX bounded concurrency (<= 4) & single-frame timeout degradation
// ============================================================================
test('3. B10 P0: BrowserFrames.readAX bounds child OOPIF concurrency to 4 and degrades timed-out/failed subframes into unreadFrames', async () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const frames = new BrowserFrames(lane);
  let inFlightChildren = 0;
  let maxInFlightChildren = 0;

  const rootFrame = { id: 'f-root', parentId: null, sessionId: 's-root', rendererRoot: 'f-root', document: 'd-root', url: 'https://main.test/' };
  const childFrames = Array.from({ length: 8 }, (_, idx) => ({
    id: `f-child-${idx}`,
    parentId: 'f-root',
    sessionId: `s-child-${idx}`,
    rendererRoot: `f-child-${idx}`,
    document: `d-child-${idx}`,
    url: `https://sub${idx}.test/`,
  }));

  const browser = makeMockBrowser({
    cdp: {
      closed: false,
      send: async (method, params, sessionId) => {
        if (method === 'Accessibility.getFullAXTree') {
          if (params.frameId === 'f-root') {
            return {
              nodes: [
                { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Main App' }, childIds: ['2'] },
                { nodeId: '2', role: { value: 'button' }, name: { value: 'Main Action' }, backendDOMNodeId: 10 },
              ],
            };
          }
          inFlightChildren++;
          maxInFlightChildren = Math.max(maxInFlightChildren, inFlightChildren);
          try {
            if (params.frameId === 'f-child-2') {
              // Hang past single-frame timeout cap (80ms)
              await new Promise(resolve => setTimeout(resolve, 600));
              return { nodes: [] };
            }
            if (params.frameId === 'f-child-5') {
              throw new Error('Target crashed in subframe');
            }
            await new Promise(resolve => setTimeout(resolve, 25));
            return {
              nodes: [
                { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: `Sub ${params.frameId}` }, childIds: ['2'] },
                { nodeId: '2', role: { value: 'link' }, name: { value: `Link ${params.frameId}` }, backendDOMNodeId: 100 },
              ],
            };
          } finally {
            inFlightChildren--;
          }
        }
        if (method === 'DOM.getFrameOwner') {
          return { backendNodeId: 500 };
        }
        return {};
      },
    },
  });

  const tab = makeMockTab(lane, browser, {
    mainFrameId: 'f-root',
    sessionId: 's-root',
    frames: new Map([rootFrame, ...childFrames].map(f => [f.id, f])),
    frameCoverage: { total: 9, read: 9, unread: 0, unreadReasons: [] },
  });
  frames.refresh = async () => [rootFrame, ...childFrames];

  const t0 = Date.now();
  const ax = await frames.readAX(tab, {}, { timeoutMs: 3000, subframeTimeoutMs: 80 });
  const elapsed = Date.now() - t0;

  assert.ok(elapsed < 500, `hung OOPIF must be bounded by subframeTimeoutMs (80ms), elapsed=${elapsed}ms`);
  assert.ok(maxInFlightChildren <= 4, `child OOPIF concurrency must be <= 4, observed ${maxInFlightChildren}`);
  assert.ok(ax.nodes.some(n => n.name?.value === 'Main Action'), 'main frame AX nodes must be preserved');
  assert.ok(ax.nodes.some(n => n.name?.value === 'Link f-child-0'), 'healthy child OOPIFs must be preserved');
  assert.ok(!ax.nodes.some(n => n.name?.value === 'Link f-child-2'), 'timed-out child OOPIF must be degraded');
  assert.ok(Array.isArray(ax.unreadFrames) && ax.unreadFrames.length === 2, `expected 2 unreadFrames, got ${JSON.stringify(ax.unreadFrames)}`);
  assert.ok(ax.unreadFrames.some(u => u.frameId === 'f-child-2' && u.reason === 'frame_timeout'));
  assert.ok(ax.unreadFrames.some(u => u.frameId === 'f-child-5' && u.reason === 'frame_read_failed'));
  assert.ok(ax.coverage.unreadReasons.includes('frame_timeout'));
  assert.ok(ax.coverage.unreadReasons.includes('frame_read_failed'));
  assert.equal(ax.coverage.read, 7);
  assert.equal(ax.coverage.unread, 2);
});

// ============================================================================
// 4. B10 P0: attachSession slow-loading page is NOT misdiagnosed as BROWSER_DIALOG_OPEN
// ============================================================================
test('4. B10 P0: attachSession keeps slow-loading tab (>1.5s) attached without false BROWSER_DIALOG_OPEN, while catching real dialogs', async () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  let detachCount = 0;
  const slowBrowser = makeMockBrowser({
    cdp: {
      closed: false,
      send: async (method) => {
        if (method === 'Target.attachToTarget') return { sessionId: 'sess-slow-1' };
        if (method === 'Target.detachFromTarget') { detachCount++; return {}; }
        if (method === 'Page.enable') return {};
        if (method === 'Page.getFrameTree') {
          await new Promise(resolve => setTimeout(resolve, 1680)); // > 1500ms ATTACH_DIALOG_PROBE_MS
          return { frameTree: { frame: { id: 'f-slow', loaderId: 'doc-slow', url: 'https://slow.example.test/' } } };
        }
        if (method === 'Target.getTargetInfo') {
          return { targetInfo: { targetId: 'tgt-slow', url: 'https://slow.example.test/', title: 'Loading...' } };
        }
        return {};
      },
    },
  });
  const slowTab = lane.tabFor(slowBrowser, { targetId: 'tgt-slow', title: 'Loading...', url: 'https://slow.example.test/' });
  slowTab.loading = true;
  const sid = await lane.attachSession(slowTab);
  assert.equal(sid, 'sess-slow-1', 'slow-loading page must finish attachSession cleanly');
  assert.equal(detachCount, 0, 'slow-loading page must NEVER be falsely detached');
  assert.equal(slowTab.sessionId, 'sess-slow-1');

  // Case B: real Page.javascriptDialogOpening arrives during attach -> stays attached with tab.dialog populated.
  let dialogDetachCount = 0;
  const dlgBrowser = makeMockBrowser({
    key: 'agent-dlg',
    cdp: {
      closed: false,
      send: async (method) => {
        if (method === 'Target.attachToTarget') return { sessionId: 'sess-dlg-1' };
        if (method === 'Target.detachFromTarget') { dialogDetachCount++; return {}; }
        if (method === 'Page.enable') {
          setTimeout(() => {
            lane.onEvent(dlgBrowser, {
              method: 'Page.javascriptDialogOpening',
              sessionId: 'sess-dlg-1',
              params: { type: 'alert', message: 'Real alert' },
            });
          }, 60);
          return new Promise(() => {}); // stalls like blocked renderer
        }
        return {};
      },
    },
  });
  const dlgTab = lane.tabFor(dlgBrowser, { targetId: 'tgt-dlg', title: 'Alert', url: 'https://dlg.example.test/' });
  const dlgSid = await lane.attachSession(dlgTab);
  assert.equal(dlgSid, 'sess-dlg-1');
  assert.equal(dialogDetachCount, 0, 'real dialog attach must keep session attached so keypress can dismiss it');
  assert.equal(dlgTab.dialog?.message, 'Real alert');
});

// ============================================================================
// 5. B10 P0: V8 Inspector RemoteObject objectGroup tagging on returnByValue:false
// ============================================================================
test('5. B10 P0: BrowserFrames.prepare tags returnByValue:false evaluate/callFunctionOn with objectGroup (CDP only) and cleans releaseObject', async () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const frames = new BrowserFrames(lane);
  const cdpBrowser = makeMockBrowser({ source: 'agent' });
  const extBrowser = makeMockBrowser({ key: 'ext-1', source: 'extension' });
  const cdpTab = makeMockTab(lane, cdpBrowser);
  const extTab = makeMockTab(lane, extBrowser);

  await frames.scope(async () => {
    const evalPrep = frames.prepare(cdpTab, 'Runtime.evaluate', { expression: 'document.body', returnByValue: false });
    assert.match(String(evalPrep.params.objectGroup || ''), /^wcu-call-\d+$/, 'CDP Runtime.evaluate(returnByValue:false) must receive scope objectGroup');

    const callPrep = frames.prepare(cdpTab, 'Runtime.callFunctionOn', { functionDeclaration: 'function(){return this;}', returnByValue: false });
    assert.match(String(callPrep.params.objectGroup || ''), /^wcu-call-\d+$/, 'CDP Runtime.callFunctionOn(returnByValue:false) must receive scope objectGroup');

    const valPrep = frames.prepare(cdpTab, 'Runtime.evaluate', { expression: '1+1', returnByValue: true });
    assert.equal(valPrep.params.objectGroup, undefined, 'returnByValue:true does not need objectGroup');

    // Extension debug-policy.js forbids unexpected keys on DSH.expression / DSH.elementFunction.
    const extCallPrep = frames.prepare(extTab, 'Runtime.callFunctionOn', { functionDeclaration: 'fn', returnByValue: false });
    assert.equal(extCallPrep.params.objectGroup, undefined, 'extension tab must NOT inject objectGroup into Runtime.callFunctionOn');
    const extResolvePrep = frames.prepare(extTab, 'DOM.resolveNode', { backendNodeId: 12 });
    assert.match(String(extResolvePrep.params.objectGroup || ''), /^wcu-call-\d+$/, 'extension DOM.resolveNode keeps objectGroup');

    // Wrapping & explicit Runtime.releaseObject cleans up frames.objects entry.
    const wrapped = frames.wrap(cdpTab, 'Runtime.evaluate', { result: { objectId: 'raw-v8-1' } }, cdpTab.frames.get(cdpTab.mainFrameId));
    const virtId = wrapped.result.objectId;
    assert.ok(frames.objects.has(virtId));
    const relPrep = frames.prepare(cdpTab, 'Runtime.releaseObject', { objectId: virtId });
    assert.equal(relPrep.params.objectId, 'raw-v8-1');
    assert.equal(frames.objects.has(virtId), false, 'Runtime.releaseObject must evict entry from frames.objects');
  });
});

// ============================================================================
// 6. B06/B10/B15: batch readAX skip, waitFor deadlineMs + slow SPA, stillLoading screenshotPromise, describeNode PUA, syncUserTabs debounce, markDirty
// ============================================================================
test('6a. B15 P2-1: waitFor honors request.deadlineMs, passes remaining budget to readAX/textContains, and returns structured timeout for slow SPA', async () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const browser = makeMockBrowser();
  const tab = makeMockTab(lane, browser, { url: 'https://spa.example.test/', loading: false, navigatingTo: null });

  // Case 1: request.deadlineMs caps waitFor even when args.timeoutMs is huge (10000ms).
  let seenBudget = null;
  lane.frames = {
    textContains: async (_t, _q, opts) => {
      seenBudget = opts;
      await new Promise(resolve => setTimeout(resolve, 600));
      return { result: { value: false } };
    },
  };
  const t0 = Date.now();
  const res = await lane.waitFor(
    tab,
    { condition: 'text', query: 'SPA Ready', appear: true, timeoutMs: 10000, intervalMs: 30 },
    { deadlineMs: Date.now() + 90 },
  );
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 400, `waitFor must stop at request.deadlineMs (~90ms), elapsed=${elapsed}ms`);
  assert.ok(seenBudget && seenBudget.timeoutMs <= 100, `remaining budget must be forwarded to textContains, got ${JSON.stringify(seenBudget)}`);
  assert.equal(res.meta.ok, false);
  assert.equal(res.meta.verification, 'timeout', 'slow SPA (!loading && !navigatingTo) timeout must return structured buildTimeoutResult');

  // Case 2: slow SPA condition='element' where readAX exceeds waitFor timeoutMs -> structured timeout (NOT bare BROWSER_TIMEOUT).
  let seenReadAxOpts = null;
  lane.frames = {
    readAX: async (_t, _req, opts) => {
      seenReadAxOpts = opts;
      await new Promise(resolve => setTimeout(resolve, 400));
      return { nodes: [] };
    },
  };
  const t1 = Date.now();
  const elemRes = await lane.waitFor(
    tab,
    { condition: 'element', query: 'Loaded Button', appear: true, timeoutMs: 80, intervalMs: 20 },
    {},
  );
  const elapsed2 = Date.now() - t1;
  assert.ok(elapsed2 < 350, `waitFor(element) must stop at timeoutMs (~80ms), elapsed=${elapsed2}ms`);
  assert.ok(seenReadAxOpts && seenReadAxOpts.timeoutMs <= 90, `remaining budget must be forwarded to readAX, got ${JSON.stringify(seenReadAxOpts)}`);
  assert.equal(elemRes.meta.ok, false);
  assert.equal(elemRes.meta.verification, 'timeout');
});

test('6b. B15 P2-2: snapshot stillLoading early return swallows rejected in-flight screenshotPromise with 0 unhandled rejections', async () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const browser = makeMockBrowser();
  const tab = makeMockTab(lane, browser, { url: 'https://nav.example.test/', loading: true, navigatingTo: 'https://nav.example.test/next' });
  lane.guardPage = () => {};
  lane.working = async () => {};

  let rejectShot;
  lane.screenshot = () => new Promise((_, reject) => { rejectShot = reject; });
  lane.outline = async (_tab, _maxNodes, _req, opts) => {
    opts.onLayoutReady?.({ vp: { width: 1280, height: 720 } });
    throw new Error('BROWSER_TIMEOUT: AX read exceeded 5000 ms');
  };

  const unhandled = [];
  const onUnhandled = err => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  try {
    const res = await lane.runTabAction('snapshot', { browserTab: tab.key, includeScreenshot: true }, {}, { tabs: new Set() }, tab, null, false);
    assert.equal(res.meta.ok, true);
    assert.equal(res.meta.stillLoading, true);
    rejectShot?.(new Error('Tab navigated during screenshot'));
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(unhandled.length, 0, 'in-flight screenshotPromise rejection after stillLoading early return must never leak unhandledRejection');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('6c. describeNode filters icon-font PUA-only names, batchSuppressObservation skips redundant readAX, extension in-page click skips markDirty, syncUserTabs debounces async', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'wcu-iter3-w02-6c-'));
  try {
    const userTabsFile = path.join(tempDir, 'user-tabs.json');
    const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on', WCU_USER_TABS_FILE: userTabsFile } });
    const browser = makeMockBrowser({ source: 'extension', extCaps: { pageOpsLevel: 3 } });
    const tab = makeMockTab(lane, browser, { url: 'https://ext.example.test/' });
    tab.ids.set(1, 77);
    tab.numbers.set(77, 1);
    tab.last = { url: tab.url, outlineHash: 'h-const', lines: new Map() };

    // 1. describeNode strips icon-font PUA-only AX name and PUA-only fallback text.
    const origSend = lane.send.bind(lane);
    const origCall = lane.call.bind(lane);
    lane.redactNodes = async () => {};
    lane.send = async (_t, method) => {
      if (method === 'Accessibility.getPartialAXTree') {
        return { nodes: [{ role: { value: 'link' }, name: { value: '\ue65d' } }] };
      }
      if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-pua' } };
      return {};
    };
    lane.call = async () => '\ue65d';
    const puaDesc = await lane.describeNode(tab, 77);
    assert.equal(puaDesc, 'link', `PUA-only link name must be stripped, got: ${puaDesc}`);

    // Real text alongside icon glyph is preserved.
    lane.send = async (_t, method) => {
      if (method === 'Accessibility.getPartialAXTree') {
        return { nodes: [{ role: { value: 'link' }, name: { value: '\ue633 下一封' } }] };
      }
      return {};
    };
    const mixedDesc = await lane.describeNode(tab, 77);
    assert.match(mixedDesc, /下一封/, `mixed icon+label name must be preserved, got: ${mixedDesc}`);

    // 2. batchSuppressObservation skips hidden readAX() and extension in-page click does NOT markDirty.
    lane.send = origSend;
    lane.call = origCall;
    let readAxCalls = 0;
    let markDirtyCalls = 0;
    lane.guardPage = () => {};
    lane.frames.validate = async () => {};
    lane.frames.refresh = async () => [...tab.frames.values()];
    lane.frames.setNetworkEnabled = async () => {};
    lane.frames.readAX = async () => { readAxCalls++; return { nodes: [] }; };
    lane.frames.markDirty = () => { markDirtyCalls++; };
    lane.checkLocation = async () => {};
    lane.settle = async () => ({ pendingMutation: false });
    lane.resolveAndProbeElement = async () => ({
      objectId: 'obj-btn',
      probe: { disabled: false, isOption: false, meta: { tag: 'button', role: 'button', accessibleName: 'Apply' } },
    });
    lane.pointFor = async () => ({ x: 50, y: 50 });
    lane.pointAt = async () => {};
    lane.mouse = async () => {};
    lane.send = async () => ({});

    const batchRes = await lane.act(
      tab,
      'click',
      { elementId: `${tab.key}:1` },
      { batchSuppressObservation: true },
      77,
      false,
      tab.document,
    );
    assert.equal(batchRes.meta.ok, true);
    assert.equal(readAxCalls, 0, 'batchSuppressObservation must NOT invoke hidden full readAX()');
    assert.equal(markDirtyCalls, 0, 'extension in-page click without navigation must NOT unconditionally markDirty');

    // 3. syncUserTabs debounces rapid Target.targetInfoChanged writes asynchronously.
    assert.equal(existsSync(userTabsFile), false);
    lane.syncUserTabs();
    lane.syncUserTabs();
    // Immediately after syncUserTabs(), write is scheduled async (non-blocking).
    assert.equal(existsSync(userTabsFile), false, 'default syncUserTabs must debounce asynchronously rather than blocking synchronously');
    const deadline = Date.now() + 1000;
    while (!existsSync(userTabsFile) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(existsSync(userTabsFile), true, 'debounced async syncUserTabs must flush to disk');
    const parsedTabs = JSON.parse(await readFile(userTabsFile, 'utf8'));
    assert.ok(parsedTabs.tabs?.[tab.key], 'flushed user-tabs.json must include the personal tab');
    lane.close();
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
});

// ============================================================================
// 7. B07 Payload: preActionMeta omitted from JSON wire payload + publicTraceMeta dedup + verificationNote trim
// ============================================================================
test('7. B07 Payload: preActionMeta removed from serialized JSON, publicTraceMeta deduped, boilerplate verificationNote omitted', async () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const browser = makeMockBrowser();
  const tab = makeMockTab(lane, browser, { url: 'https://shop.example.test/cart' });
  tab.ids.set(1, 88);
  tab.numbers.set(88, 1);
  tab.last = { url: tab.url, outlineHash: 'h-before', lines: new Map() };

  lane.guardPage = () => {};
  lane.frames.validate = async () => {};
  lane.frames.refresh = async () => [...tab.frames.values()];
  lane.frames.setNetworkEnabled = async () => {};
  lane.checkLocation = async () => {};
  lane.settle = async () => ({ pendingMutation: false });
  lane.resolveAndProbeElement = async () => ({
    objectId: 'obj-submit',
    probe: {
      disabled: false,
      isOption: false,
      meta: {
        tag: 'button',
        tagName: 'BUTTON',
        inputType: 'submit',
        role: 'button',
        inForm: true,
        isSubmitControl: true,
        accessibleName: 'Checkout',
        ariaLabel: 'Checkout',
        buttonText: 'Checkout',
      },
    },
  });
  lane.pointFor = async () => ({ x: 40, y: 40 });
  lane.pointAt = async () => {};
  lane.mouse = async () => {};
  lane.send = async () => ({ result: { value: null } });
  lane.outline = async () => ({
    lines: [{ key: 'l1', id: '', depth: 0, text: 'text "Order confirmed"' }],
    allLines: [{ key: 'l1', id: '', depth: 0, text: 'text "Order confirmed"' }],
    byKey: new Map(),
    focused: null,
  });
  lane.changes = () => ({ mode: 'diff', text: '+ text "Order confirmed"' });
  lane.remember = () => {};

  const res = await lane.act(tab, 'click', { elementId: `${tab.key}:1` }, {}, 88, false, tab.document);
  const serialized = JSON.stringify(res.meta);
  const parsed = JSON.parse(serialized);

  assert.equal(Object.keys(res.meta).includes('preActionMeta'), false, 'preActionMeta must NOT be an enumerable key');
  assert.equal('preActionMeta' in parsed, false, 'preActionMeta must NOT appear in serialized JSON payload');
  assert.ok(!serialized.includes('"preActionMeta"'), 'wire JSON must contain 0 bytes of preActionMeta');
  // In-memory compatibility alias remains accessible for server.mjs until server.mjs migrates fully.
  assert.equal(res.meta.preActionMeta, res.meta.traceMeta, 'in-memory non-enumerable preActionMeta alias preserves server.mjs compat');
  assert.equal(parsed.traceMeta.tagName, 'BUTTON');
  assert.equal(parsed.traceMeta.type, 'submit');
  assert.equal(parsed.traceMeta.isSubmit, true);
  assert.equal(parsed.traceMeta.name, 'Checkout');
  assert.equal('isSubmitControl' in parsed.traceMeta, false, 'redundant alias isSubmitControl must be dropped');
  assert.equal('accessibleName' in parsed.traceMeta, false, 'redundant alias accessibleName must be dropped');
  assert.equal('controlName' in parsed.traceMeta, false, 'redundant alias controlName must be dropped');
  assert.equal('inputType' in parsed.traceMeta, false, 'redundant alias inputType must be dropped when type is set');
  assert.equal('ariaLabel' in parsed.traceMeta, false, 'ariaLabel identical to name must be dropped');
  assert.equal('buttonText' in parsed.traceMeta, false, 'buttonText identical to name must be dropped');
  assert.equal(parsed.verificationNote, undefined, 'redundant boilerplate verificationNote must be omitted when no notes exist');
});

// ============================================================================
// 8. B13 P0: BrowserLoopGuard stuck set_value/type_text/drag & lock-safe turn-trace.jsonl
// ============================================================================
test('8a. B13 P0: hasVisibleEffect requires before.verifiedValue !== undefined and stuck set_value trips loop circuit breaker', async () => {
  // Unit check: undefined before.verifiedValue must NOT falsely count as visible effect.
  assert.equal(
    hasVisibleEffect({
      beforeState: { url: 'https://a.test', docVersion: 1, outlineHash: 'h1' },
      afterState: { url: 'https://a.test', docVersion: 1, outlineHash: 'h1', verifiedValue: 'stuck' },
    }),
    false,
    'missing before.verifiedValue must not falsely report visible effect',
  );
  assert.equal(
    hasVisibleEffect({
      beforeState: { url: 'https://a.test', docVersion: 1, outlineHash: 'h1', verifiedValue: 'stuck' },
      afterState: { url: 'https://a.test', docVersion: 1, outlineHash: 'h1', verifiedValue: 'stuck' },
    }),
    false,
    'unchanged verifiedValue must report no visible effect',
  );
  assert.equal(
    hasVisibleEffect({
      beforeState: { url: 'https://a.test', docVersion: 1, outlineHash: 'h1', verifiedValue: 'old' },
      afterState: { url: 'https://a.test', docVersion: 1, outlineHash: 'h1', verifiedValue: 'new' },
    }),
    true,
    'changed verifiedValue must report visible effect',
  );

  // Full act() check: stuck controlled input snaps back to 'locked' on set_value -> breaks on 3rd attempt with 0 dispatches!
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const browser = makeMockBrowser();
  const tab = makeMockTab(lane, browser, { url: 'https://stuck.example.test/' });
  tab.ids.set(1, 601);
  tab.numbers.set(601, 1);
  tab.last = { url: tab.url, outlineHash: 'h-stuck', lines: new Map() };

  let writeCalls = 0;
  lane.guardPage = () => {};
  lane.frames.validate = async () => {};
  lane.frames.refresh = async () => [...tab.frames.values()];
  lane.frames.setNetworkEnabled = async () => {};
  lane.checkLocation = async () => {};
  lane.settle = async () => ({ pendingMutation: false });
  lane.resolveAndProbeElement = async () => ({
    objectId: 'obj-stuck-input',
    probe: {
      editKind: 'value',
      accepts: true,
      hasLabelControl: false,
      beforeValue: 'locked',
      meta: { tag: 'input', inputType: 'text', role: 'textbox', accessibleName: 'Coupon' },
    },
  });
  lane.verifyFocusGuard = async () => ({ supported: true, ok: true, sensitive: false });
  lane.call = async (_t, _obj, fn) => {
    const src = String(fn);
    if (src.includes('readSettledState') || src.includes('detachedFileAllowed') || src.includes('proxyEditorInput')) {
      return { connected: true, value: 'locked', sensitive: false };
    }
    writeCalls++;
    return 'locked';
  };
  lane.send = async () => ({ result: { value: null } });

  const a1 = await lane.act(tab, 'set_value', { elementId: `${tab.key}:1`, value: 'NEWCODE' }, { batchSuppressObservation: true }, 601, false, tab.document);
  assert.equal(a1.meta.v7.noVisibleEffect, true, '1st stuck set_value must mark noVisibleEffect=true');
  const a2 = await lane.act(tab, 'set_value', { elementId: `${tab.key}:1`, value: 'NEWCODE' }, { batchSuppressObservation: true }, 601, false, tab.document);
  assert.equal(a2.meta.v7.recovery?.loopDetected, true, '2nd stuck set_value must emit loopDetected warning');
  const writesBefore3 = writeCalls;
  await assert.rejects(
    () => lane.act(tab, 'set_value', { elementId: `${tab.key}:1`, value: 'NEWCODE' }, { batchSuppressObservation: true }, 601, false, tab.document),
    err => err?.code === 'BROWSER_LOOP_CIRCUIT_BREAKER',
    '3rd stuck set_value must trip BROWSER_LOOP_CIRCUIT_BREAKER',
  );
  assert.equal(writeCalls, writesBefore3, '3rd stuck set_value must execute 0 writes');
});

test('8b. B13 P0: type_text & drag are loop-guarded, and turn-trace.jsonl preserves double_click/type_text/select via lock-safe append', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'wcu-iter3-w02-trace-'));
  try {
    const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on', WCU_CONTROL_DIR: tempDir } });
    const browser = makeMockBrowser();
    const tab = makeMockTab(lane, browser, { url: 'https://trace.example.test/form' });
    tab.last = { url: tab.url, outlineHash: 'h-trace', lines: new Map() };

    // Verify recordTurnTrace preserves double_click (not flattened to click) and records type_text / select with zero plaintext.
    const rDbl = lane.recordTurnTrace({
      sessionId: 'sess-b13',
      turn: 1,
      action: 'double_click',
      url: 'https://trace.example.test/form?token=SECRET',
      role: 'listitem',
      textHint: 'Open Row',
      meta: { id: 'row-1', tag: 'div' },
    });
    const rType = lane.recordTurnTrace({
      sessionId: 'sess-b13',
      turn: 2,
      action: 'type_text',
      url: 'https://trace.example.test/form',
      role: 'textbox',
      labelHint: 'Memo',
      textHint: 'SHOULD_NEVER_BE_STORED_TYPED',
      meta: { id: 'memo', tag: 'textarea' },
    });
    const rSel = lane.recordTurnTrace({
      sessionId: 'sess-b13',
      turn: 3,
      action: 'select',
      url: 'https://trace.example.test/form',
      role: 'combobox',
      labelHint: 'Country',
      textHint: 'SHOULD_NEVER_BE_STORED_SELECTED',
      meta: { id: 'country', tag: 'select' },
    });
    assert.equal(rDbl?.action, 'double_click', 'double_click must NOT be flattened to click');
    assert.equal(rDbl?.clickCount, 2);
    assert.equal(rType?.action, 'type_text');
    assert.equal(rType?.textHint, '', 'type_text must NEVER persist plaintext textHint');
    assert.equal(rSel?.action, 'select');
    assert.equal(rSel?.textHint, '', 'select must NEVER persist plaintext textHint');

    const raw = await readFile(path.join(tempDir, 'turn-trace.jsonl'), 'utf8');
    const lines = raw.trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(lines.map(l => l.action), ['double_click', 'type_text', 'select']);
    assert.ok(!raw.includes('SHOULD_NEVER_BE_STORED'), 'turn-trace.jsonl must store zero plaintext');
    assert.ok(!raw.includes('SECRET'), 'turn-trace.jsonl must strip URL secrets');

    // Verify drag loop guard preCheck blocks on 3rd identical no-op drag.
    const dragKey = lane.loopTargetKey(tab, 'drag', { fromX: 10, fromY: 10, toX: 90, toY: 90 }, null);
    const snap = { url: tab.url, docVersion: tab.documentVersion, outlineHash: 'h-trace' };
    lane.loopGuard.recordAfter({ tabKey: tab.key, action: 'drag', targetKey: dragKey, beforeState: snap, afterState: snap });
    lane.loopGuard.recordAfter({ tabKey: tab.key, action: 'drag', targetKey: dragKey, beforeState: snap, afterState: snap });
    await assert.rejects(
      () => lane.act(tab, 'drag', { browserTab: tab.key, fromX: 10, fromY: 10, toX: 90, toY: 90 }, {}, null, false, tab.document),
      err => err?.code === 'BROWSER_LOOP_CIRCUIT_BREAKER',
      'repeated no-op drag must trip BROWSER_LOOP_CIRCUIT_BREAKER',
    );

    // Verify type_text loop guard preCheck blocks on 3rd identical no-op type_text.
    lane.loopGuard.resetTab(tab.key);
    const typeKey = lane.loopTargetKey(tab, 'type_text', { text: 'hello' }, null);
    lane.loopGuard.recordAfter({ tabKey: tab.key, action: 'type_text', targetKey: typeKey, beforeState: snap, afterState: snap });
    lane.loopGuard.recordAfter({ tabKey: tab.key, action: 'type_text', targetKey: typeKey, beforeState: snap, afterState: snap });
    await assert.rejects(
      () => lane.act(tab, 'type_text', { browserTab: tab.key, text: 'hello' }, {}, null, false, tab.document),
      err => err?.code === 'BROWSER_LOOP_CIRCUIT_BREAKER',
      'repeated no-op type_text must trip BROWSER_LOOP_CIRCUIT_BREAKER',
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
});

// ============================================================================
// 9. B11 P0-2 & P1-7 & P1-3: tab borrow broker hook, keptBrowser orphaned Chrome diagnosis, Beta/Dev/Canary userCandidate
// ============================================================================
test('9a. B11 P0-2: requestTabBorrow & returnTaskTabs notify browser.onTabBorrowed and extensionServer.broker', async () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const registered = [];
  const unregistered = [];
  const borrowedEvents = [];
  lane.extensionServer = {
    broker: {
      hostSessionId: 'host-sess-1',
      registerBorrowedTab: (sid, tabId) => { registered.push({ sid, tabId }); return { ok: true }; },
      unregisterBorrowedTab: (sid, tabId) => { unregistered.push({ sid, tabId }); return true; },
    },
  };
  const extBrowser = makeMockBrowser({
    key: 'b-ext-borrow',
    source: 'extension',
    extCaps: { taskBorrow: 1 },
    onTabBorrowed: info => borrowedEvents.push(info),
    cdp: {
      closed: false,
      send: async (method) => {
        if (method === 'DSH.requestTabBorrow') {
          return { ok: true, status: 'granted', grantedTabs: [{ tabId: 404, targetId: 'tab:404' }], pendingTabs: [], deniedTabs: [] };
        }
        if (method === 'DSH.returnTaskTabs') {
          return { ok: true, returnedTabIds: [404] };
        }
        return {};
      },
    },
  });
  lane.browsers.set('extension://b-ext-borrow/1', extBrowser);
  const tab = lane.tabFor(extBrowser, { targetId: 'tab:404', title: 'Work Tab', url: 'https://work.example.test/' });
  tab.extensionTabId = 404;

  const borrowRes = await lane.requestTabBorrow({ taskId: 'task-1', tabs: [{ browserTab: tab.key, access: 'read_write' }], browserId: extBrowser.key });
  assert.equal(borrowRes.ok, true);
  assert.equal(borrowRes.status, 'granted');
  assert.deepEqual(registered, [{ sid: 'host-sess-1', tabId: 404 }], 'broker.registerBorrowedTab must be notified on granted borrow');
  assert.equal(borrowedEvents.length, 1);
  assert.deepEqual(borrowedEvents[0].tabIds, [404]);

  const retRes = await lane.returnTaskTabs({ taskId: 'task-1', browserId: extBrowser.key });
  assert.equal(retRes.ok, true);
  assert.deepEqual(unregistered, [{ sid: 'host-sess-1', tabId: 404 }], 'broker.unregisterBorrowedTab must be notified on returnTaskTabs');
});

test('9b. B11 P1-7 & P1-3: keptBrowser diagnoses orphaned Chrome PID when hostPid dead & endpoint absent; userCandidate probes Beta/Dev/Canary', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-iter3-w02-b11-'));
  try {
    // 1. keptBrowser (!hostAlive && chromeAlive && isEndpointAbsent) -> clear PID diagnosis + preserves DevToolsActivePort.
    const profile = path.join(tempRoot, 'kept-profile');
    mkdirSync(profile, { recursive: true });
    const fakeUrl = 'ws+pipe://127.0.0.1/devtools/pipe/dsh-wcu-cdp-deadhost/devtools/browser/test-guid';
    const portFile = path.join(profile, 'DevToolsActivePort');
    const hostMetaFile = path.join(profile, 'dsh-host-meta.json');
    writeFileSync(portFile, '0\n/devtools/pipe/dsh-wcu-cdp-deadhost/devtools/browser/test-guid\n', 'utf8');
    writeFileSync(hostMetaFile, JSON.stringify({
      url: fakeUrl,
      hostPid: 999998, // dead host bridge
      chromePid: process.pid, // alive orphaned Chromium PID
      pidNs: 'win32',
    }), 'utf8');

    const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
    lane.pidNs = 'win32';
    lane.connect = async () => {
      const err = new Error('connect ENOENT \\\\.\\pipe\\dsh-wcu-cdp-deadhost');
      err.code = 'ENOENT';
      throw err;
    };
    lane.isOwnPidAlive = pid => pid === process.pid;

    await assert.rejects(
      () => lane.keptBrowser(profile, { name: 'Google Chrome' }),
      err => {
        const msg = String(err?.message ?? '');
        return msg.includes('BROWSER_PROFILE_BUSY')
          && msg.includes(`PID ${process.pid}`)
          && /host bridge exited/i.test(msg);
      },
      'keptBrowser must report orphaned Chrome PID and safe recovery when !hostAlive && chromeAlive && isEndpointAbsent',
    );
    assert.equal(existsSync(portFile), true, 'DevToolsActivePort must be preserved while orphaned Chrome holds profile');

    // 2. userCandidate probes Beta/Dev/Canary channel User Data directories.
    const fakeLocalAppData = path.join(tempRoot, 'LocalAppData');
    const edgeCanaryDir = path.join(fakeLocalAppData, 'Microsoft', 'Edge SxS', 'User Data');
    mkdirSync(edgeCanaryDir, { recursive: true });
    writeFileSync(path.join(edgeCanaryDir, 'DevToolsActivePort'), '9229\n/devtools/browser/canary-guid\n', 'utf8');

    const laneCanary = new BrowserLane({
      env: {
        ...process.env,
        WCU_BROWSER_LANE: 'on',
        WCU_BROWSER_ATTACH_USER: '1',
        WCU_BROWSER_ATTACH_APP: 'edge',
        LOCALAPPDATA: fakeLocalAppData,
      },
    });
    laneCanary.extraProfileDirs = () => [];
    const cand = await laneCanary.userCandidate();
    assert.ok(cand, 'userCandidate must discover Edge SxS (Canary) User Data DevToolsActivePort');
    assert.equal(cand.app, 'edge');
    assert.equal(cand.url, 'ws://127.0.0.1:9229/devtools/browser/canary-guid');

    const chromeBetaDir = path.join(fakeLocalAppData, 'Google', 'Chrome Beta', 'User Data');
    mkdirSync(chromeBetaDir, { recursive: true });
    writeFileSync(path.join(chromeBetaDir, 'DevToolsActivePort'), '9230\n/devtools/browser/beta-guid\n', 'utf8');
    const laneBeta = new BrowserLane({
      env: {
        ...process.env,
        WCU_BROWSER_LANE: 'on',
        WCU_BROWSER_ATTACH_USER: '1',
        WCU_BROWSER_ATTACH_APP: 'chrome',
        LOCALAPPDATA: fakeLocalAppData,
      },
    });
    laneBeta.extraProfileDirs = () => [];
    const betaCand = await laneBeta.userCandidate();
    assert.ok(betaCand, 'userCandidate must discover Chrome Beta User Data DevToolsActivePort');
    assert.equal(betaCand.app, 'chrome');
    assert.equal(betaCand.url, 'ws://127.0.0.1:9230/devtools/browser/beta-guid');
  } finally {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
});

// ============================================================================
// 10. Real Headless Chromium E2E: drag on <canvas> confirms via ROI visualDiff + new-tab opened dedup
// ============================================================================
test('10. Headless Chromium E2E: drag on <canvas> captures visualDiff and new-tab deduplicates opened title/url', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-iter3-w02-e2e-'));
  const server = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!doctype html>
      <html><head><title>Canvas Drag Fixture</title></head>
      <body style="margin:0;padding:16px;background:#fff;">
        <canvas id="board" aria-label="DrawBoard" width="300" height="200" style="display:block;border:1px solid #333;"></canvas>
        <script>
          const c = document.getElementById('board');
          const ctx = c.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, c.width, c.height);
          let drawing = false;
          c.addEventListener('mousedown', e => {
            drawing = true;
            const r = c.getBoundingClientRect();
            ctx.strokeStyle = '#1144cc';
            ctx.lineWidth = 14;
            ctx.beginPath();
            ctx.moveTo(e.clientX - r.left, e.clientY - r.top);
          });
          c.addEventListener('mousemove', e => {
            if (!drawing) return;
            const r = c.getBoundingClientRect();
            ctx.lineTo(e.clientX - r.left, e.clientY - r.top);
            ctx.stroke();
          });
          window.addEventListener('mouseup', () => { drawing = false; });
        </script>
      </body></html>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/`;
  const lane = new BrowserLane({
    env: {
      ...process.env,
      NODE_ENV: 'test',
      WCU_BROWSER_LANE: 'on',
      WCU_BROWSER_HEADLESS: '1',
      WCU_TEST_NO_TAKEOVER: '1',
      WCU_INDICATOR: '0',
      WCU_BROWSER_PROFILE: path.join(tempRoot, 'profile'),
    },
  });
  try {
    const opened = await lane.run('set_value', { elementId: 'new-tab', value: baseUrl }, {});
    assert.equal(opened.meta.ok, true);
    assert.ok(opened.meta.opened?.id, 'new-tab must keep opened.id');
    assert.ok(opened.meta.opened?.browser, 'new-tab must keep opened.browser');
    assert.equal('title' in opened.meta.opened, false, 'new-tab opened must not duplicate title already in meta.tab');
    assert.equal('url' in opened.meta.opened, false, 'new-tab opened must not duplicate url already in meta.tab');
    assert.equal(opened.meta.tab?.title, 'Canvas Drag Fixture');

    const tabId = opened.meta.opened.id;
    const dragRes = await lane.run('drag', {
      browserTab: tabId,
      fromX: 50,
      fromY: 80,
      toX: 240,
      toY: 140,
    }, {});
    assert.equal(dragRes.meta.ok, true);
    assert.ok(dragRes.meta.visualDiff, 'drag on <canvas> must capture meta.visualDiff');
    assert.equal(dragRes.meta.visualDiff.target, 'canvas');
    assert.equal(dragRes.meta.visualDiff.changed, true, 'drawing stroke via drag on <canvas> must confirm visualDiff.changed=true');
    assert.notEqual(dragRes.meta.v7.noVisibleEffect, true, 'changed canvas drag must NOT report noVisibleEffect=true');
    assert.equal('preActionMeta' in JSON.parse(JSON.stringify(dragRes.meta)), false);
  } finally {
    await lane.shutdown().catch(() => {});
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
});

// ============================================================================
// 11. Wave-3D Red-Team R1 Clear-Out Regressions (P1-1 .. P1-7, P2-2, resolveProgId)
// ============================================================================

test('11a. resolveProgId honors preset lane.progId without overwriting with OS default', async () => {
  const lane = new BrowserLane({ env: { WCU_BROWSER_APP: 'firefox', WCU_BROWSER_HEADLESS: '1' } });
  lane.progId = 'FirefoxURL-PRESET-TEST';
  assert.equal(await lane.resolveProgId(), 'FirefoxURL-PRESET-TEST');
  assert.equal(lane.progId, 'FirefoxURL-PRESET-TEST');
  await lane.shutdown();
});

test('11b. R1 P1-1: rAF 1-frame settle catches async virtualizer recycling, bidirectional null->non-null rowKey, row text drift, and >80 same-name buttons', async () => {
  // 1) Async rAF recycling: scrollIntoView schedules DOM recycling on next animation frame!
  let recycleSeq = 0;
  let rafFiredCount = 0;
  const hRaf = makeScrollTestHarness({
    initialScrollTop: 12000,
    items: [
      { backendNodeId: 801, absTop: 12276, height: 36, rowKey: null, text: 'Order #100 Edit' },
    ],
    onScrollIntoView: ({ el }) => {
      // Schedule async recycling inside next rAF (simulating React/TanStack virtualizer)
      hRaf._rafQueue.push(() => {
        recycleSeq++;
        el._rowKey = `row-recycled-${recycleSeq}`;
        el.innerText = `Order #${900 + recycleSeq} Edit`;
        el.textContent = `Order #${900 + recycleSeq} Edit`;
      });
    },
  });
  hRaf._rafQueue = [];
  // Inject rAF into window via custom send wrapper for this test
  const origSendRaf = hRaf.lane.send;
  hRaf.lane.send = async (t, method, params = {}) => {
    if (method === 'Runtime.callFunctionOn' && String(params.functionDeclaration ?? '').includes('requestAnimationFrame')) {
      const origRaf = globalThis.requestAnimationFrame;
      globalThis.requestAnimationFrame = cb => setTimeout(() => {
        rafFiredCount++;
        for (const fn of hRaf._rafQueue.splice(0)) fn();
        cb(Date.now());
      }, 5);
      try {
        return await origSendRaf(t, method, params);
      } finally {
        if (origRaf === undefined) delete globalThis.requestAnimationFrame;
        else globalThis.requestAnimationFrame = origRaf;
      }
    }
    return origSendRaf(t, method, params);
  };
  const resRaf = await hRaf.lane.scrollUntil(hRaf.tab, {
    containerElementId: `${hRaf.tab.key}:1`,
    deltaY: 900,
    maxScrolls: 1,
    find: { text: 'Edit' },
    stopAtBottom: true,
  }, {});
  assert.ok(rafFiredCount >= 1, 'SCROLL_ELEMENT_INTO_VIEW_FN must await 1 requestAnimationFrame before identity recheck');
  assert.equal(resRaf.meta.matched, false, 'async rAF-recycled node (null->non-null rowKey + changed row text) MUST be rejected');

  // 2) Same-name button whose row text changes while rowKey stays null (and axLocator still matches "Edit")
  let driftSeq = 0;
  const hTextDrift = makeScrollTestHarness({
    initialScrollTop: 12000,
    items: [
      { backendNodeId: 802, absTop: 12276, height: 36, rowKey: null, text: 'Invoice #101 Edit' },
    ],
    onScrollIntoView: ({ el }) => {
      driftSeq++;
      el.innerText = `Invoice #${200 + driftSeq} Edit`;
      el.textContent = `Invoice #${200 + driftSeq} Edit`;
    },
  });
  const resDrift = await hTextDrift.lane.scrollUntil(hTextDrift.tab, {
    containerElementId: `${hTextDrift.tab.key}:1`,
    deltaY: 900,
    maxScrolls: 1,
    find: { text: 'Edit' },
    stopAtBottom: true,
  }, {});
  assert.equal(resDrift.meta.matched, false, 'same-name control in recycled row (changed row text snapshot) MUST be rejected');

  // 3) >80 same-name buttons: legitimate 90th overscan button must NOT be rejected by old 80-match cap
  const manyItems = Array.from({ length: 95 }, (_, idx) => ({
    backendNodeId: 1000 + idx,
    absTop: idx === 89 ? 12276 : (idx < 89 ? 100 + idx * 40 : 14000 + idx * 40),
    height: 36,
    rowKey: `row-${idx}`,
    text: idx === 89 ? 'Target Row #89 Edit' : `Other Row #${idx} Edit`,
  }));
  const hMany = makeScrollTestHarness({
    initialScrollTop: 12000,
    items: manyItems,
  });
  const resMany = await hMany.lane.scrollUntil(hMany.tab, {
    containerElementId: `${hMany.tab.key}:1`,
    deltaY: 400,
    maxScrolls: 1,
    find: { text: 'Edit', rowKey: 'row-89' },
    stopAtBottom: true,
  }, {});
  // Override locatePageNodes initial candidate list only if >80; row-89 is checked via fresh readAX > 80!
  // Confirm with a fresh-AX scenario where 85 rows prepend after scrollIntoView pushing target to index 89:
  const hPrepend = makeScrollTestHarness({
    initialScrollTop: 12000,
    items: [
      { backendNodeId: 2089, absTop: 12276, height: 36, rowKey: 'row-89', text: 'Edit' },
    ],
  });
  let axCallNum = 0;
  hPrepend.lane.frames.readAX = async () => {
    axCallNum++;
    if (axCallNum === 1) {
      return {
        nodes: [
          { nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['n-2089'] },
          { nodeId: 'n-2089', backendDOMNodeId: 2089, role: { value: 'button' }, name: { value: 'Edit' } },
        ],
      };
    }
    const extraNodes = Array.from({ length: 90 }, (_, i) => ({
      nodeId: `n-pre-${i}`,
      backendDOMNodeId: 3000 + i,
      role: { value: 'button' },
      name: { value: 'Edit' },
    }));
    return {
      nodes: [
        { nodeId: 'root', role: { value: 'RootWebArea' }, childIds: [...extraNodes.map(n => n.nodeId), 'n-2089'] },
        ...extraNodes,
        { nodeId: 'n-2089', backendDOMNodeId: 2089, role: { value: 'button' }, name: { value: 'Edit' } },
      ],
    };
  };
  const resPrepend = await hPrepend.lane.scrollUntil(hPrepend.tab, {
    containerElementId: `${hPrepend.tab.key}:1`,
    deltaY: 400,
    maxScrolls: 1,
    find: { text: 'Edit' },
    stopAtBottom: true,
  }, {});
  assert.equal(resPrepend.meta.matched, true, 'overscan match at index 91 in fresh readAX must NOT be rejected by old 80-match cap');
  assert.equal(resPrepend.meta.rowId, 'row-89');
  void resMany;
});

test('11c. R1 P1-2: DSH.tabBorrowChanged syncs popup approve/return and extension disconnect releases Secondary borrowed tabs', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'wcu-w3d-broker-'));
  const secretFile = path.join(tmpDir, 'secret');
  const secret = randomBytes(32);
  writeFileSync(secretFile, secret);
  const pipe = `\\\\.\\pipe\\wcu-w3d-broker-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  let primary = null;
  let secondary = null;
  let extClient = null;
  try {
    let connectedSocket = null;
    let connectedBroker = null;
    const browserReady = new Promise(resolve => {
      primary = serveExtension({
        pipe,
        secretFile,
        hostSessionId: 'primary-w3d',
        enableBrokerMux: true,
        onBrowser: info => {
          connectedSocket = info.socket;
          connectedBroker = info.broker;
          resolve();
        },
      });
    });
    await new Promise(r => setTimeout(r, 80));

    // Connect a mock extension native host
    extClient = net.createConnection(pipe);
    extClient.setEncoding('utf8');
    let extBuf = '';
    const extRequests = [];
    extClient.on('data', chunk => {
      extBuf += chunk;
      for (let at = extBuf.indexOf('\n'); at >= 0; at = extBuf.indexOf('\n')) {
        const line = extBuf.slice(0, at);
        extBuf = extBuf.slice(at + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.type === 'challenge') {
          const clientNonce = randomBytes(32).toString('hex');
          extClient.write(JSON.stringify({
            type: 'hello',
            nonce: clientNonce,
            mac: handshakeMac(secret, 'host', msg.nonce, clientNonce),
            extension: { version: '0.2.0', tabPolicy: 1, brokerMux: 1, profile: 'Default' },
          }) + '\n');
        } else if (msg.id !== undefined) {
          extRequests.push(msg);
          if (msg.method === 'DSH.requestTabBorrow') {
            const tabIds = (msg.params?.tabIds ?? []).filter(Number.isInteger);
            extClient.write(JSON.stringify({
              id: msg.id,
              result: { ok: true, grantedTabs: tabIds.map(tabId => ({ tabId })), pendingTabs: [] },
            }) + '\n');
          } else {
            extClient.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\n');
          }
        }
      }
    });
    await browserReady;
    assert.ok(connectedSocket && connectedBroker);

    // 1) Popup approve event (DSH.tabBorrowChanged: borrowed) registers tab into broker
    extClient.write(JSON.stringify({
      method: 'DSH.tabBorrowChanged',
      params: { action: 'borrowed', tabIds: [501], hostSessionId: 'primary-w3d', taskId: 'task-popup' },
    }) + '\n');
    await new Promise(r => setTimeout(r, 60));
    assert.equal(connectedBroker.canSessionUseBorrowedTab('primary-w3d', 501), true, 'popup borrow event must register tab in borrowedTabsBySession');

    // 2) Popup return event (DSH.tabBorrowChanged: returned) unregisters tab from broker
    extClient.write(JSON.stringify({
      method: 'DSH.tabBorrowChanged',
      params: { action: 'returned', tabIds: [501], hostSessionId: 'primary-w3d' },
    }) + '\n');
    await new Promise(r => setTimeout(r, 60));
    assert.equal(connectedBroker.canSessionUseBorrowedTab('primary-w3d', 501), false, 'popup return event must unregister tab from borrowedTabsBySession');

    // 3) Secondary borrows tab 502 via broker -> tracked in extension socketBorrowed -> released when extension disconnects!
    secondary = createExtensionBroker({
      pipePath: pipe,
      secretFile,
      hostSessionId: 'secondary-w3d',
      secondaryOnly: true,
    });
    await secondary.start();
    const borrowRes = await secondary.sendCommand({
      method: 'DSH.requestTabBorrow',
      params: { tabIds: [502], taskId: 'sec-task' },
    });
    assert.equal(borrowRes.ok, true);
    assert.equal(connectedBroker.canSessionUseBorrowedTab('secondary-w3d', 502), true, 'Secondary borrowed tab must be registered');
    const lockAttempt = connectedBroker.acquireTabLock('primary-w3d', 502);
    assert.equal(lockAttempt.ok, false, 'Primary must be blocked while Secondary holds tab 502');

    // Disconnect extension pipe -> Secondary lease MUST be released!
    extClient.destroy();
    await new Promise(r => setTimeout(r, 80));
    assert.equal(connectedBroker.canSessionUseBorrowedTab('secondary-w3d', 502), false, 'extension disconnect must release Secondary borrowed tab');
    const lockAfterDisconnect = connectedBroker.acquireTabLock('primary-w3d', 502);
    assert.equal(lockAfterDisconnect.ok, true, 'tab 502 must be lockable after extension disconnect');
  } finally {
    extClient?.destroy();
    secondary?.close?.();
    primary?.close?.();
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('11d. R1 P1-3: browser-outline preserves [id] on editable, aria-sort, and explicit focusable controls while omitting RootWebArea & plain static text', () => {
  const idOf = b => (b != null ? `t1:${b}` : '');
  const nodes = [
    {
      nodeId: 'root',
      backendDOMNodeId: 1,
      role: { value: 'RootWebArea' },
      name: { value: 'Interactive Controls' },
      properties: [{ name: 'focusable', value: { value: true } }],
      childIds: ['ce-div', 'focus-div', 'ul-list', 'tbl', 'focus-img', 'plain-img', 'plain-p'],
    },
    {
      nodeId: 'ce-div',
      backendDOMNodeId: 10,
      role: { value: 'generic' },
      properties: [{ name: 'editable', value: { value: 'richtext' } }],
      childIds: ['ce-t'],
    },
    { nodeId: 'ce-t', backendDOMNodeId: 11, role: { value: 'StaticText' }, name: { value: 'Rich Note Body' } },
    {
      nodeId: 'focus-div',
      backendDOMNodeId: 12,
      role: { value: 'generic' },
      properties: [{ name: 'focusable', value: { value: true } }],
      childIds: ['focus-div-t'],
    },
    { nodeId: 'focus-div-t', backendDOMNodeId: 13, role: { value: 'StaticText' }, name: { value: 'Focusable Card' } },
    { nodeId: 'ul-list', backendDOMNodeId: 14, role: { value: 'list' }, childIds: ['focus-li', 'plain-li'] },
    {
      nodeId: 'focus-li',
      backendDOMNodeId: 15,
      role: { value: 'listitem' },
      properties: [{ name: 'focusable', value: { value: true } }],
      childIds: ['focus-li-t'],
    },
    { nodeId: 'focus-li-t', backendDOMNodeId: 16, role: { value: 'StaticText' }, name: { value: 'Focusable Row Item' } },
    { nodeId: 'plain-li', backendDOMNodeId: 17, role: { value: 'listitem' }, name: { value: 'Static Item' } },
    { nodeId: 'tbl', backendDOMNodeId: 20, role: { value: 'table' }, childIds: ['r1'] },
    { nodeId: 'r1', backendDOMNodeId: 21, role: { value: 'row' }, childIds: ['th-sort', 'th-focus', 'td-focus', 'td-plain'] },
    {
      nodeId: 'th-sort',
      backendDOMNodeId: 22,
      role: { value: 'columnheader' },
      properties: [{ name: 'sort', value: { value: 'ascending' } }],
      childIds: ['th-sort-t'],
    },
    { nodeId: 'th-sort-t', backendDOMNodeId: 23, role: { value: 'StaticText' }, name: { value: 'Price' } },
    {
      nodeId: 'th-focus',
      backendDOMNodeId: 24,
      role: { value: 'columnheader' },
      properties: [{ name: 'focusable', value: { value: true } }],
      childIds: ['th-focus-t'],
    },
    { nodeId: 'th-focus-t', backendDOMNodeId: 25, role: { value: 'StaticText' }, name: { value: 'Name' } },
    {
      nodeId: 'td-focus',
      backendDOMNodeId: 26,
      role: { value: 'cell' },
      properties: [{ name: 'focusable', value: { value: true } }],
      childIds: ['td-focus-t'],
    },
    { nodeId: 'td-focus-t', backendDOMNodeId: 27, role: { value: 'StaticText' }, name: { value: '$42' } },
    { nodeId: 'td-plain', backendDOMNodeId: 28, role: { value: 'cell' }, childIds: ['td-plain-t'] },
    { nodeId: 'td-plain-t', backendDOMNodeId: 29, role: { value: 'StaticText' }, name: { value: 'Static Cell' } },
    {
      nodeId: 'focus-img',
      backendDOMNodeId: 30,
      role: { value: 'image' },
      name: { value: 'Interactive Preview' },
      properties: [{ name: 'focusable', value: { value: true } }],
    },
    { nodeId: 'plain-img', backendDOMNodeId: 31, role: { value: 'image' }, name: { value: 'Decorative Logo' } },
    { nodeId: 'plain-p', backendDOMNodeId: 32, role: { value: 'region' }, name: { value: 'Footer' }, childIds: ['plain-pt'] },
    { nodeId: 'plain-pt', backendDOMNodeId: 33, role: { value: 'StaticText' }, name: { value: 'Copyright 2026' } },
  ];

  const built = buildOutline(nodes, idOf, 200);
  const rendered = renderOutline(built.allLines);

  assert.ok(rendered.includes('[t1:10] generic "Rich Note Body" (editable)'), `editable div must keep [id]:\n${rendered}`);
  assert.ok(rendered.includes('[t1:12] generic "Focusable Card"'), `focusable div must keep [id]:\n${rendered}`);
  assert.ok(rendered.includes('[t1:15] listitem "Focusable Row Item"'), `focusable li must keep [id]:\n${rendered}`);
  assert.ok(rendered.includes('[t1:22] columnheader "Price" (sort=ascending)'), `sortable th must keep [id]:\n${rendered}`);
  assert.ok(rendered.includes('[t1:24] columnheader "Name"'), `focusable th must keep [id]:\n${rendered}`);
  assert.ok(rendered.includes('[t1:26] cell "$42"'), `focusable td must keep [id]:\n${rendered}`);
  assert.ok(rendered.includes('[t1:30] image "Interactive Preview"'), `focusable img must keep [id]:\n${rendered}`);

  // Plain static controls and focusable RootWebArea still omit [id]
  assert.ok(!rendered.includes('[t1:17]'), `plain listitem must omit [id]:\n${rendered}`);
  assert.ok(!rendered.includes('[t1:28]'), `plain cell must omit [id]:\n${rendered}`);
  assert.ok(!rendered.includes('[t1:31]'), `plain image must omit [id]:\n${rendered}`);
  assert.ok(!rendered.includes('[t1:33]'), `nested plain StaticText must omit [id]:\n${rendered}`);
  assert.equal(shouldRenderOutlineId({ id: 't1:1', role: 'RootWebArea', focusable: true, text: 'page "Home"' }), false);
  assert.equal(shouldRenderOutlineId({ id: 't1:2', role: 'StaticText', focusable: true, text: 'text "Hello"' }), false);
  assert.equal(shouldRenderOutlineId({ id: 't1:3', role: 'columnheader', text: 'columnheader "Date" (descending)' }), true);
  assert.equal(shouldRenderOutlineId({ id: 't1:4', role: 'generic', text: 'generic "Bio" (richtext)' }), true);
});

test('11e. R1 P1-4: DSH.outlinePageMeta validates permittedFrame before using cached readWorldContextId and rejects cross-nav worldCache TOCTOU', async () => {
  const pageOpsSrc = await readFile(path.resolve('extension/page-operations.js'), 'utf8');
  const policySrc = await readFile(path.resolve('extension/debug-policy.js'), 'utf8');
  const sandbox = { globalThis: {}, URL };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(pageOpsSrc, sandbox);
  vm.runInNewContext(policySrc, sandbox);
  const policy = sandbox.dshDebugPolicy;
  assert.ok(policy && typeof policy.command === 'function');

  // 1) Cached readWorldContextId with non-permitted URL (chrome://settings) MUST NOT bypass permittedFrame!
  let getFrameTreeCalls = 0;
  let evalCalls = 0;
  const badCache = {
    getDocVersion: () => 1,
    get: () => ({ docVersion: 1, mainFrameId: 'f-main', mainFrameUrl: 'chrome://settings/', readWorldContextId: 77 }),
    setMainFrame() {},
    setReadWorldContext() {},
    invalidate() {},
  };
  await assert.rejects(
    () => policy.command('DSH.outlinePageMeta', {}, async method => {
      if (method === 'Page.getFrameTree') {
        getFrameTreeCalls++;
        return { frameTree: { frame: { id: 'f-main', url: 'chrome://settings/' } } };
      }
      if (method === 'Runtime.evaluate') {
        evalCalls++;
        return { result: { value: {} } };
      }
      return {};
    }, null, () => 1, { worldCache: badCache }),
    /unavailable|not available|cannot be inspected/i,
    'DSH.outlinePageMeta must reject chrome:// URL even when readWorldContextId is cached',
  );
  assert.equal(getFrameTreeCalls, 1, 'must fall back to Page.getFrameTree when cached mainFrameUrl fails permittedFrame');
  assert.equal(evalCalls, 0, 'must NOT evaluate script on disallowed frame via cached readWorldContextId');

  // 2) Cross-navigation TOCTOU: docVersion bumps during Page.getFrameTree -> setMainFrame/setReadWorldContext receives stale attemptDocVersion
  let docVer = 1;
  const cacheState = { docVersion: 1, mainFrameId: '', mainFrameUrl: '', readWorldContextId: null };
  const toctouCache = {
    getDocVersion: () => docVer,
    get: () => ({ ...cacheState }),
    setMainFrame(id, url, expectedVer) {
      if (docVer !== expectedVer) return;
      cacheState.mainFrameId = id;
      cacheState.mainFrameUrl = url;
    },
    setReadWorldContext(ctxId, expectedVer) {
      if (docVer !== expectedVer) return;
      cacheState.readWorldContextId = ctxId;
    },
    invalidate() {},
  };
  await policy.command('DSH.outlinePageMeta', {}, async method => {
    if (method === 'Page.getFrameTree') {
      // Simulate navigation completing while Page.getFrameTree is in flight
      docVer = 2;
      return { frameTree: { frame: { id: 'old-frame', url: 'https://old.example.test/' } } };
    }
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 91 };
    if (method === 'Runtime.evaluate') return { result: { value: { scrollables: [] } } };
    return {};
  }, null, () => docVer, { worldCache: toctouCache });
  assert.equal(cacheState.mainFrameId, '', 'stale mainFrameId across navigation must be discarded');
  assert.equal(cacheState.readWorldContextId, null, 'stale readWorldContextId across navigation must be discarded');
});

test('11f. R1 P1-5 & P1-6: BrowserFrames detaches late-attaching orphan sessions, keeps frameCoverage clean across cached readAX with redacted URLs, and tracks subframe dialogSeq/session', async () => {
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const frames = new BrowserFrames(lane);
  const detachedSessions = [];
  const pageEnableSessions = [];
  let resolveLateAttach;
  const browser = makeMockBrowser({
    cdp: {
      closed: false,
      send: async (method, params = {}, sessionId) => {
        if (method === 'Target.getTargets') {
          return {
            targetInfos: [
              { targetId: 'child-late', type: 'iframe', parentFrameId: 'root-f', url: 'https://app.example.test/late?token=TOPSECRET_1' },
              { targetId: 'child-slow-ax', type: 'iframe', parentFrameId: 'root-f', url: 'https://app.example.test/slow?api_key=SECRET_KEY_2' },
            ],
          };
        }
        if (method === 'Page.getFrameTree' && sessionId === 'root-sess') {
          return { frameTree: { frame: { id: 'root-f', loaderId: 'doc-r', url: 'https://app.example.test/' }, childFrames: [] } };
        }
        if (method === 'Target.attachToTarget' && params.targetId === 'child-late') {
          return new Promise(resolve => { resolveLateAttach = () => resolve({ sessionId: 'late-orphan-sid' }); });
        }
        if (method === 'Target.attachToTarget' && params.targetId === 'child-slow-ax') {
          return { sessionId: 'slow-ax-sid' };
        }
        if (method === 'Page.enable') {
          pageEnableSessions.push(sessionId);
          return {};
        }
        if (method === 'Page.getFrameTree' && sessionId === 'slow-ax-sid') {
          return { frameTree: { frame: { id: 'child-slow-ax', loaderId: 'doc-c', url: 'https://app.example.test/slow?api_key=SECRET_KEY_2' }, childFrames: [] } };
        }
        if (method === 'Target.detachFromTarget') {
          detachedSessions.push(params.sessionId);
          return {};
        }
        if (method === 'Accessibility.getFullAXTree' && sessionId === 'root-sess') {
          return { nodes: [{ nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Root' } }] };
        }
        if (method === 'Accessibility.getFullAXTree' && sessionId === 'slow-ax-sid') {
          throw new Error('subframe AX failure');
        }
        return {};
      },
    },
  });
  const tab = makeMockTab(lane, browser, { targetId: 'root-f', mainFrameId: 'root-f', sessionId: 'root-sess' });
  tab.frames = new Map();
  tab.framesDirty = true;
  lane.session = async () => 'root-sess';

  // 1st readAX: child-late times out during attach, child-slow-ax attaches then fails AX
  const ax1 = await frames.readAX(tab, {}, { timeoutMs: 4000, subframeTimeoutMs: 40 });
  // Now resolve the late Target.attachToTarget AFTER timeout!
  assert.ok(typeof resolveLateAttach === 'function');
  resolveLateAttach();
  await new Promise(r => setTimeout(r, 30));

  assert.equal(frames.sessions.has('late-orphan-sid'), false, 'late timed-out attach must NEVER be stored in frames.sessions');
  assert.ok(detachedSessions.includes('late-orphan-sid'), 'late timed-out attach must immediately call Target.detachFromTarget');
  assert.ok(!pageEnableSessions.includes('late-orphan-sid'), 'late timed-out attach must NEVER send Page.enable');

  assert.equal(ax1.coverage.total, 3);
  assert.equal(ax1.coverage.read, 1);
  assert.equal(ax1.coverage.unread, 2);
  assert.equal(ax1.coverage.unreadFrames.length, 2);
  const serializedCov1 = JSON.stringify(ax1.coverage);
  assert.ok(!serializedCov1.includes('TOPSECRET_1'), 'refresh unreadFrames url must redact token secret');
  assert.ok(!serializedCov1.includes('SECRET_KEY_2'), 'readAX unreadFrames url must redact api_key secret');

  // 2nd readAX within TTL cache: counts and unreadFrames MUST NOT drift or duplicate!
  const ax2 = await frames.readAX(tab, {}, { timeoutMs: 4000, subframeTimeoutMs: 40 });
  assert.equal(ax2.coverage.total, 3, '2nd cached readAX total must stay 3');
  assert.equal(ax2.coverage.read, 1, '2nd cached readAX read must stay 1 (no cumulative subtraction)');
  assert.equal(ax2.coverage.unread, 2, '2nd cached readAX unread must stay 2 (no cumulative addition)');
  assert.equal(ax2.coverage.unreadFrames.length, 2, '2nd cached readAX unreadFrames must NOT duplicate entries');

  // Subframe dialogSeq / activeDialogId + session-scoped Page.javascriptDialogClosed guard
  frames.sessions.set('sub-s1', { tab, frameId: 'f-sub-1', initialized: true });
  frames.sessions.set('sub-s2', { tab, frameId: 'f-sub-2', initialized: true });
  tab.dialogSeq = 0;
  tab.activeDialogId = null;
  frames.onEvent(browser, { sessionId: 'sub-s1', method: 'Page.javascriptDialogOpening', params: { type: 'alert', message: 'From sub 1' } });
  assert.equal(tab.dialogSeq, 1);
  assert.equal(tab.activeDialogId, 1);
  assert.equal(tab.dialog?.frameSession, 'sub-s1');
  // Mismatched session Closed MUST NOT clear sub-s1 dialog!
  frames.onEvent(browser, { sessionId: 'sub-s2', method: 'Page.javascriptDialogClosed', params: {} });
  assert.equal(tab.dialog?.frameSession, 'sub-s1', 'mismatched child session Closed must NOT clear active dialog');
  assert.equal(tab.activeDialogId, 1);
  // Matching session Closed clears dialog cleanly
  frames.onEvent(browser, { sessionId: 'sub-s1', method: 'Page.javascriptDialogClosed', params: {} });
  assert.equal(tab.dialog, null);
  assert.equal(tab.activeDialogId, null);
});

test('11g. R1 P1-6 (BiDi): BidiBrowserLane.refresh() uses maxDepth:4 and populates childContextToParent for pre-existing iframes', async () => {
  const seenParams = [];
  const mockConn = {
    closed: false,
    listeners: new Set(),
    send: async (method, params) => {
      seenParams.push({ method, params });
      if (method === 'browsingContext.getTree') {
        return {
          contexts: [
            {
              context: 'top-1',
              url: 'https://bidi.example.test/',
              children: [
                {
                  context: 'iframe-1',
                  parent: 'top-1',
                  url: 'https://bidi.example.test/frame',
                  children: [
                    { context: 'iframe-nested-2', parent: 'iframe-1', url: 'https://bidi.example.test/nested', children: [] },
                  ],
                },
              ],
            },
          ],
        };
      }
      return {};
    },
  };
  const bidi = new BidiBrowserLane({ env: { WCU_BIDI_OFFLINE: '1' }, connection: mockConn });
  await bidi.refresh();
  const getTreeCall = seenParams.find(c => c.method === 'browsingContext.getTree');
  assert.equal(getTreeCall?.params?.maxDepth, 4, 'refresh() must query browsingContext.getTree with maxDepth: 4');
  assert.equal(bidi.childContextToParent.get('iframe-1'), 'top-1');
  assert.equal(bidi.childContextToParent.get('iframe-nested-2'), 'iframe-1');
  assert.equal(bidi.tabForContext('iframe-nested-2')?.context, 'top-1', 'tabForContext must resolve pre-existing nested iframe immediately');
});

test('11h. R1 P1-7: batchSuppressObservation does not false-break consecutive working clicks while still breaking stuck clicks, and loopGuard treats observationSuppressed neutrally', async () => {
  // 1) Unit test BrowserLoopGuard neutral handling for observationSuppressed
  const guard = createLoopGuard({ warnThreshold: 2, breakThreshold: 2 });
  const baseSnap = { url: 'https://app.test/', docVersion: 1, outlineHash: 'h0' };
  const sup1 = guard.recordAfter({
    tabKey: 't1',
    action: 'click',
    targetKey: 'btn:+1',
    beforeState: baseSnap,
    afterState: { ...baseSnap, observationSuppressed: true },
  });
  assert.equal(sup1.noVisibleEffect, false);
  assert.equal(sup1.observationSuppressed, true);
  assert.equal(guard.preCheck({ tabKey: 't1', action: 'click', targetKey: 'btn:+1', ...baseSnap }).allowed, true);

  // 2) Full BrowserLane.act batch test: 4 consecutive batchSuppressObservation clicks on working "+1" button MUST succeed!
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
  const browser = makeMockBrowser();
  const tab = makeMockTab(lane, browser, { url: 'https://stepper.example.test/' });
  tab.ids.set(1, 701);
  tab.numbers.set(701, 1);

  let counter = 0;
  let stuckMode = false;
  lane.guardPage = () => {};
  lane.frames.validate = async () => {};
  lane.frames.refresh = async () => [...tab.frames.values()];
  lane.frames.setNetworkEnabled = async () => {};
  lane.frames.readAX = async () => ({
    nodes: [
      { nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: 'Stepper' }, childIds: ['btn', 'val'] },
      { nodeId: 'btn', backendDOMNodeId: 701, role: { value: 'button' }, name: { value: '+1' } },
      { nodeId: 'val', backendDOMNodeId: 702, role: { value: 'StaticText' }, name: { value: `Count: ${counter}` } },
    ],
  });
  lane.redactNodes = async () => {};
  lane.checkLocation = async () => {};
  lane.settle = async () => ({ pendingMutation: false });
  lane.resolveAndProbeElement = async () => ({
    objectId: 'obj-plus',
    probe: { disabled: false, isOption: false, meta: { tag: 'button', role: 'button', accessibleName: '+1' } },
  });
  lane.pointFor = async () => ({ x: 50, y: 50 });
  lane.pointAt = async () => {};
  lane.mouse = async () => { if (!stuckMode) counter++; };
  lane.send = async () => ({});

  // Prime initial outline at Count: 0
  lane.remember(tab, await lane.outline(tab, undefined, {}));

  for (let i = 1; i <= 4; i++) {
    const r = await lane.act(tab, 'click', { elementId: `${tab.key}:1` }, { batchSuppressObservation: true }, 701, false, tab.document);
    assert.equal(r.meta.ok, true, `working +1 click #${i} in batch must succeed without false circuit breaker`);
  }
  assert.equal(counter, 4, 'all 4 working +1 clicks must have executed');

  // 3) Now switch button to genuinely stuck -> 3rd stuck click MUST still trip BROWSER_LOOP_CIRCUIT_BREAKER!
  stuckMode = true;
  lane.loopGuard.resetTab(tab.key);
  lane.remember(tab, await lane.outline(tab, undefined, {}));
  await lane.act(tab, 'click', { elementId: `${tab.key}:1` }, { batchSuppressObservation: true }, 701, false, tab.document);
  await lane.act(tab, 'click', { elementId: `${tab.key}:1` }, { batchSuppressObservation: true }, 701, false, tab.document);
  await assert.rejects(
    () => lane.act(tab, 'click', { elementId: `${tab.key}:1` }, { batchSuppressObservation: true }, 701, false, tab.document),
    err => err?.code === 'BROWSER_LOOP_CIRCUIT_BREAKER',
    'genuinely stuck batch click must still trip BROWSER_LOOP_CIRCUIT_BREAKER on 3rd attempt',
  );
});

test('11i. R1 P2-2: BiDi domElement(info) sanitizes invisible chars in value and strips/redacts sensitive descendants in non-field containers', () => {
  // 1) Normal input value with invisible chars is sanitized
  const dirtyInput = {
    nodeType: 1,
    isConnected: true,
    tagName: 'INPUT',
    type: 'text',
    value: 'Alice\u202E\u200B\u{E0041}Smith',
    innerText: '',
    textContent: '',
    labels: [],
    style: { getPropertyValue: () => '' },
    getAttribute: k => (k === 'type' ? 'text' : null),
    hasAttribute: () => false,
    matches: () => false,
    closest: () => null,
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 100, height: 24 }),
  };
  const inputInfo = domElement.call(dirtyInput, 'info');
  assert.equal(inputInfo.value, 'AliceSmith', 'element_info value must strip invisible characters');

  // 2) Container <div> holding a label + sensitive contenteditable OTP descendant strips secret text while keeping safe label
  const safeSpan = {
    nodeType: 1,
    tagName: 'SPAN',
    childNodes: [{ nodeType: 3, data: 'Enter OTP: ' }],
    labels: [],
    style: { getPropertyValue: () => '' },
    getAttribute: () => null,
    hasAttribute: () => false,
    matches: () => false,
    closest: () => null,
  };
  const otpChild = {
    nodeType: 1,
    tagName: 'DIV',
    isContentEditable: true,
    innerText: 'OTP_SECRET_994411',
    textContent: 'OTP_SECRET_994411',
    childNodes: [{ nodeType: 3, data: 'OTP_SECRET_994411' }],
    labels: [],
    style: { getPropertyValue: () => '' },
    getAttribute: k => (k === 'aria-label' ? 'Verification Code' : (k === 'contenteditable' ? 'true' : null)),
    hasAttribute: k => k === 'contenteditable' || k === 'aria-label',
    matches: () => false,
    closest: () => null,
  };
  const containerWithKids = {
    nodeType: 1,
    isConnected: true,
    tagName: 'DIV',
    innerText: 'Enter OTP: OTP_SECRET_994411',
    textContent: 'Enter OTP: OTP_SECRET_994411',
    childNodes: [safeSpan, otpChild],
    querySelectorAll: () => [otpChild],
    labels: [],
    style: { getPropertyValue: () => '' },
    getAttribute: () => null,
    hasAttribute: () => false,
    matches: () => false,
    closest: () => null,
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 200, height: 60 }),
  };
  const containerInfo = domElement.call(containerWithKids, 'info');
  assert.equal(containerInfo.sensitiveDescendantRedacted, true);
  assert.ok(!String(containerInfo.text ?? '').includes('OTP_SECRET_994411'), 'container text must strip sensitive contenteditable descendant plaintext');
  assert.equal(containerInfo.text, 'Enter OTP:', 'safe sibling text should remain intact');

  // 3) Container with password input descendant and no traversable childNodes fails closed (text: undefined)
  const pwdChild = {
    nodeType: 1,
    tagName: 'INPUT',
    type: 'password',
    value: 'hunter2',
    labels: [],
    style: { getPropertyValue: () => '' },
    getAttribute: k => (k === 'type' ? 'password' : null),
    hasAttribute: () => false,
    matches: () => false,
    closest: () => null,
  };
  const opaqueContainer = {
    nodeType: 1,
    isConnected: true,
    tagName: 'FORM',
    innerText: 'Password hunter2',
    textContent: 'Password hunter2',
    querySelectorAll: () => [pwdChild],
    labels: [],
    style: { getPropertyValue: () => '' },
    getAttribute: () => null,
    hasAttribute: () => false,
    matches: () => false,
    closest: () => null,
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 200, height: 60 }),
  };
  const opaqueInfo = domElement.call(opaqueContainer, 'info');
  assert.equal(opaqueInfo.sensitiveDescendantRedacted, true);
  assert.equal(opaqueInfo.text, undefined, 'container with sensitive descendant and no childNodes must fail closed');
});

test('11j. R1 P1-2/P1-4/P1-6 (sw.js): popup DSH.tabBorrowChanged events, OOPIF targetInfoChanged Page.enable, exact dialog Closed match, and sw.js worldCache TOCTOU', async () => {
  const extDir = path.resolve('extension');
  const manifest = JSON.parse(await readFile(path.join(extDir, 'manifest.json'), 'utf8'));
  const extFiles = [
    'session-store.js', 'access-policy.js', 'diagnostics-buffer.js', 'download-tracker.js',
    'page-operations.js', 'debug-policy.js', 'tab-access.js', 'task-tab-groups.js',
    'browser-tools.js', 'task-downloads.js', 'library-requests.js', 'sw.js',
  ];
  const extSources = Object.fromEntries(await Promise.all(extFiles.map(async f => [f, await readFile(path.join(extDir, f), 'utf8')])));

  const makeArea = (init = {}) => {
    const m = new Map(Object.entries(init).map(([k, v]) => [k, structuredClone(v)]));
    return {
      async setAccessLevel() {},
      async get(keys) {
        if (keys == null) return Object.fromEntries([...m.entries()].map(([k, v]) => [k, structuredClone(v)]));
        if (typeof keys === 'string') return m.has(keys) ? { [keys]: structuredClone(m.get(keys)) } : {};
        if (Array.isArray(keys)) return Object.fromEntries(keys.filter(k => m.has(k)).map(k => [k, structuredClone(m.get(k))]));
        return Object.fromEntries(Object.entries(keys).map(([k, d]) => [k, m.has(k) ? structuredClone(m.get(k)) : structuredClone(d)]));
      },
      async set(obj) { for (const [k, v] of Object.entries(obj || {})) m.set(k, structuredClone(v)); },
      async remove(keys) { for (const k of (Array.isArray(keys) ? keys : [keys])) m.delete(k); },
    };
  };

  const extId = 'w3d-sw-ext';
  const popupUrl = `chrome-extension://${extId}/popup.html`;
  const panelUrl = `chrome-extension://${extId}/library.html`;
  const tabStore = new Map([
    [101, { id: 101, windowId: 1, index: 0, groupId: -1, pinned: false, active: true, incognito: false, url: 'http://127.0.0.1:8080/home', title: 'App Home' }],
    [102, { id: 102, windowId: 1, index: 1, groupId: -1, pinned: false, active: false, incognito: false, url: 'http://127.0.0.1:8080/ro', title: 'RO Page' }],
  ]);
  const groups = new Map();
  const portSent = [];
  const debuggerCalls = [];
  const debuggerEventListeners = [];
  const runtimeMsgListeners = [];
  let portMessageCb = null;
  let nextWorldId = 500;
  let sendHook = null;

  const chrome = {
    runtime: {
      id: extId,
      lastError: null,
      getManifest: () => ({ ...manifest }),
      getURL: p => `chrome-extension://${extId}/${p}`,
      getContexts: async ({ contextTypes, documentUrls } = {}) => [
        { contextType: 'POPUP', documentId: 'doc-p', documentUrl: popupUrl, windowId: 1, incognito: false },
        { contextType: 'SIDE_PANEL', documentId: 'doc-s', documentUrl: panelUrl, windowId: 1, incognito: false },
      ].filter(c => (!contextTypes || contextTypes.includes(c.contextType)) && (!documentUrls || documentUrls.includes(c.documentUrl))),
      onStartup: { addListener: () => {} },
      onInstalled: { addListener: () => {} },
      onMessage: { addListener: fn => runtimeMsgListeners.push(fn) },
      sendMessage: async () => ({}),
      connectNative: () => ({
        postMessage: msg => portSent.push(msg),
        onMessage: { addListener: fn => { portMessageCb = fn; } },
        onDisconnect: { addListener: () => {} },
        disconnect: () => {},
      }),
    },
    storage: { local: makeArea({ allowed: true, profile: 'prof-w3d' }), session: makeArea(), onChanged: { addListener: () => {} } },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
    i18n: { getMessage: k => k, getUILanguage: () => 'en-US' },
    permissions: { contains: async () => true, onAdded: { addListener: () => {} }, onRemoved: { addListener: () => {} } },
    alarms: { create: () => {}, clear: async () => true, onAlarm: { addListener: () => {} } },
    windows: { update: async () => ({}), get: async id => ({ id, incognito: false, type: 'normal' }), onRemoved: { addListener: () => {} }, onFocusChanged: { addListener: () => {} } },
    sidePanel: { open: async () => {} },
    contextMenus: { create: () => {}, update: () => {}, onClicked: { addListener: () => {}, hasListener: () => false } },
    downloads: { download: async () => 1, onCreated: { addListener: () => {} }, onChanged: { addListener: () => {} } },
    tabs: {
      query: async () => [...tabStore.values()].map(t => ({ ...t })),
      get: async id => ({ ...tabStore.get(id) }),
      update: async (id, patch) => { Object.assign(tabStore.get(id), patch); return { ...tabStore.get(id) }; },
      create: async ({ url }) => ({ id: 109, windowId: 1, index: 1, groupId: -1, pinned: false, active: false, incognito: false, url: url || 'about:blank', title: 'New' }),
      remove: async id => tabStore.delete(id),
      group: async ({ tabIds }) => { const gid = 77; groups.set(gid, { id: gid, windowId: 1 }); for (const id of [].concat(tabIds)) if (tabStore.get(id)) tabStore.get(id).groupId = gid; return gid; },
      ungroup: async tabIds => { for (const id of [].concat(tabIds)) if (tabStore.get(id)) tabStore.get(id).groupId = -1; },
      move: async id => ({ ...tabStore.get(id) }),
      onCreated: { addListener: () => {} },
      onUpdated: { addListener: () => {} },
      onActivated: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
      onDetached: { addListener: () => {} },
      onMoved: { addListener: () => {} },
    },
    tabGroups: {
      get: async gid => ({ ...groups.get(gid) }),
      update: async (gid, patch) => { Object.assign(groups.get(gid), patch); return { ...groups.get(gid) }; },
      query: async () => [...groups.values()],
      onRemoved: { addListener: () => {} },
    },
    debugger: {
      getTargets: async () => [...tabStore.values()].map(t => ({ id: `target-${t.id}`, type: 'page', tabId: t.id, url: t.url, title: t.title })),
      attach: async () => {},
      detach: async () => {},
      sendCommand: async (debuggee, method, params) => {
        debuggerCalls.push({ debuggee: { ...debuggee }, method, params: params ? structuredClone(params) : {} });
        if (sendHook) {
          const r = await sendHook(debuggee, method, params);
          if (r !== undefined) return r;
        }
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-101', url: tabStore.get(debuggee.tabId)?.url || 'about:blank' }, childFrames: [] } };
        if (method === 'Page.createIsolatedWorld') return { executionContextId: ++nextWorldId };
        return {};
      },
      onEvent: { addListener: fn => debuggerEventListeners.push(fn) },
      onDetach: { addListener: () => {} },
    },
  };

  const ctx = vm.createContext({
    chrome, console, Date, URL, URLSearchParams,
    crypto: { randomUUID, getRandomValues: arr => globalThis.crypto.getRandomValues(arr) },
    navigator: { userAgent: 'Mozilla/5.0 Chrome/134.0.0.0' },
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {}, importScripts: () => {},
  });
  ctx.globalThis = ctx;
  for (const file of extFiles) vm.runInContext(extSources[file], ctx, { filename: file });
  await new Promise(r => setTimeout(r, 25));

  let rpcId = 1;
  const rpc = async (method, params = {}, sessionId, hostSessionId) => {
    const id = rpcId++;
    const before = portSent.length;
    portMessageCb({ id, method, params, ...(sessionId ? { sessionId } : {}), ...(hostSessionId ? { hostSessionId } : {}) });
    for (let i = 0; i < 60; i++) {
      await new Promise(r => setTimeout(r, 10));
      const reply = portSent.slice(before).find(m => m.id === id);
      if (reply) {
        if (reply.error) throw new Error(reply.error.message);
        return reply.result;
      }
    }
    throw new Error(`RPC timeout: ${method}`);
  };
  const uiSend = (message, sender) => new Promise(resolve => {
    for (const fn of runtimeMsgListeners) fn(message, sender, resolve);
  });
  const fireEvent = (source, method, params) => {
    for (const fn of debuggerEventListeners) fn(source, method, params);
  };
  const popupSender = { id: extId, url: popupUrl, documentId: 'doc-p' };

  // 1) Request borrow -> popup approve emits DSH.tabBorrowChanged(borrowed)
  const req = await rpc('DSH.requestTabBorrow', { taskId: 'task-w3d', tabs: [{ tabId: 101, access: 'read_write' }] }, undefined, 'sess-w3d');
  const sentBeforeApprove = portSent.length;
  const approved = await uiSend({ type: 'tab-borrow-approve', requestId: req.requestId, tabIds: [101] }, popupSender);
  assert.equal(approved.ok, true);
  const borrowEv = portSent.slice(sentBeforeApprove).find(m => m.method === 'DSH.tabBorrowChanged');
  assert.deepEqual(JSON.parse(JSON.stringify(borrowEv?.params)), { action: 'borrowed', tabIds: [101], hostSessionId: 'sess-w3d', taskId: 'task-w3d' });

  // Attach tab 101
  const attached = await rpc('Target.attachToTarget', { targetId: 'target-101', flatten: true }, undefined, 'sess-w3d');
  const mainSid = attached.sessionId;

  // 2) OOPIF initially non-visible (chrome://newtab) does NOT send Page.enable; Target.targetInfoChanged to https:// sends Page.enable ONCE!
  const callsBeforeAttach = debuggerCalls.length;
  fireEvent({ tabId: 101 }, 'Target.attachedToTarget', {
    sessionId: 'cdp-oopif-late',
    targetInfo: { targetId: 'frame-late', type: 'iframe', url: 'chrome://newtab/' },
  });
  await new Promise(r => setTimeout(r, 15));
  assert.equal(
    debuggerCalls.slice(callsBeforeAttach).filter(c => c.debuggee.sessionId === 'cdp-oopif-late' && c.method === 'Page.enable').length,
    0,
    'non-visible OOPIF must not call Page.enable on attach',
  );
  fireEvent({ tabId: 101 }, 'Target.targetInfoChanged', {
    targetInfo: { targetId: 'frame-late', type: 'iframe', url: 'http://127.0.0.1:8080/embed' },
  });
  fireEvent({ tabId: 101 }, 'Target.targetInfoChanged', {
    targetInfo: { targetId: 'frame-late', type: 'iframe', url: 'http://127.0.0.1:8080/embed#2' },
  });
  await new Promise(r => setTimeout(r, 15));
  assert.equal(
    debuggerCalls.slice(callsBeforeAttach).filter(c => c.debuggee.sessionId === 'cdp-oopif-late' && c.method === 'Page.enable').length,
    1,
    'OOPIF transitioning to visibleFrame via Target.targetInfoChanged must send Page.enable once',
  );

  // 3) OOPIF dialog open -> mismatched Closed (main frame & another child) ignored; matching child Closed clears & emits!
  fireEvent({ tabId: 101, sessionId: 'cdp-oopif-late' }, 'Page.javascriptDialogOpening', { type: 'alert', message: 'From OOPIF' });
  const sentBeforeMismatch = portSent.length;
  fireEvent({ tabId: 101 }, 'Page.javascriptDialogClosed', {});
  fireEvent({ tabId: 101, sessionId: 'cdp-oopif-other' }, 'Page.javascriptDialogClosed', {});
  assert.equal(
    portSent.slice(sentBeforeMismatch).filter(m => m.method === 'Page.javascriptDialogClosed').length,
    0,
    'mismatched Page.javascriptDialogClosed must NOT emit or clear active OOPIF dialog',
  );
  // Prove tab.openDialog is still intact: Page.handleJavaScriptDialog on mainSid routes to cdp-oopif-late!
  const callsBeforeHandle = debuggerCalls.length;
  await rpc('Page.handleJavaScriptDialog', { accept: false }, mainSid, 'sess-w3d');
  assert.equal(
    debuggerCalls.slice(callsBeforeHandle).find(c => c.method === 'Page.handleJavaScriptDialog')?.debuggee?.sessionId,
    'cdp-oopif-late',
  );
  const sentBeforeExactClose = portSent.length;
  fireEvent({ tabId: 101, sessionId: 'cdp-oopif-late' }, 'Page.javascriptDialogClosed', {});
  assert.equal(
    portSent.slice(sentBeforeExactClose).filter(m => m.method === 'Page.javascriptDialogClosed').length,
    1,
    'matching OOPIF Page.javascriptDialogClosed must emit and clear dialog',
  );

  // 4) Cross-nav worldCache TOCTOU in sw.js: Page.getFrameTree crossing Page.frameNavigated does NOT poison new doc's worldCache
  const reqRo = await rpc('DSH.requestTabBorrow', { taskId: 'task-w3d-ro', tabs: [{ tabId: 102, access: 'read_only' }] }, undefined, 'sess-w3d');
  const appRo = await uiSend({ type: 'tab-borrow-approve', requestId: reqRo.requestId, tabIds: [102] }, popupSender);
  assert.equal(appRo.ok, true);
  const roSid = (await rpc('Target.attachToTarget', { targetId: 'target-102', flatten: true }, undefined, 'sess-w3d')).sessionId;
  sendHook = async (debuggee, method) => {
    if (debuggee.tabId === 102 && method === 'Page.getFrameTree') {
      // Trigger main-frame same-origin navigation while Page.getFrameTree is in flight
      fireEvent({ tabId: 102 }, 'Page.frameNavigated', { frame: { id: 'f-new', url: 'http://127.0.0.1:8080/after' } });
      return { frameTree: { frame: { id: 'f-old', url: 'http://127.0.0.1:8080/old' }, childFrames: [] } };
    }
    return undefined;
  };
  await rpc('Page.getFrameTree', {}, roSid, 'sess-w3d');
  sendHook = null;
  const callsBeforeMeta = debuggerCalls.length;
  await rpc('DSH.outlinePageMeta', {}, roSid, 'sess-w3d');
  const createdCall = debuggerCalls.slice(callsBeforeMeta).find(c => c.debuggee.tabId === 102 && c.method === 'Page.createIsolatedWorld');
  assert.equal(createdCall?.params?.frameId, 'f-new', 'sw.js must discard stale Page.getFrameTree backfill after navigation');

  // 5) Popup tab-borrow-return without hostSessionId emits DSH.tabBorrowChanged(returned) with exact owner hostSessionId
  const sentBeforeReturn = portSent.length;
  const ret = await uiSend({ type: 'tab-borrow-return', tabIds: [101] }, popupSender);
  assert.equal(ret.ok, true);
  const returnEv = portSent.slice(sentBeforeReturn).find(m => m.method === 'DSH.tabBorrowChanged');
  assert.deepEqual(JSON.parse(JSON.stringify(returnEv?.params)), { action: 'returned', tabIds: [101], hostSessionId: 'sess-w3d' });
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
