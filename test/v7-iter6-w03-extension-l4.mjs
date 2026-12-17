// Iteration 6 (I6-W03) comprehensive strictly headless test suite for Extension 0.2.0 Level-4:
// 1. Level-4 PageOps: async PASTE_PLAIN_TEXT & PASTE_HTML (1-frame rAF+setTimeout(0) settle,
//    forbid raw textContent/appendChild fallback on ProseMirror/Slate/Lexical/Quill/CodeMirror/Monaco),
//    allowlisted checkSelectionFence / blurElement / extractStructuredExcerpt / probeBlockingOverlay / probeAutofillMask,
//    pageOpsLevel: 4 + 0.1.2 compat, SELECT_COMBOBOX_OPTION (multi-level Cascader <=8, showSearch, virtual-list <=8),
//    SCROLL_ELEMENT_TO_SAFE_CENTER (flat-tree inner scroller + top sticky header & bottom sticky footer net-offset).
// 2. Tab-scoped Extension Downloads: 12000ms attribution window (immediate clear on cross-origin nav),
//    arming on click / Enter / Page.navigate on authorized tabs (same_origin_link | script_or_redirect),
//    zero global chrome.downloads scraping, verifyLocalDownloadFile [40,80,150,250,400]ms backoff retry.
// 3. MV3 Fast Reconnect: 0.5 min alarm with >=1 min fallback, 3s-debounced connect() nudge on
//    tabs.onActivated / windows.onFocusChanged, active handoffState re-sync on welcome handshake.
// 4. Rich Sanitized Diagnostics Waterfall: includeDetails: true (<=8 XHR/Fetch failed/slow entries,
//    <=6 redacted console errors <=140 chars, zero headers/cookies/bodies/queries/tokens, suppressed under Privacy Curtain).
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import vm from 'node:vm';
import {
  EXTENSION_V020_ELEMENT_FUNCTIONS,
  EXTENSION_L4_ELEMENT_FUNCTIONS,
  EXTENSION_L4_COMMANDS,
  LineSocket,
  negotiateExtensionCapabilities,
  supportsExtensionPolicy,
} from '../mcp/browser-extension.mjs';

const ROOT = process.cwd();
const EXT_DIR = join(ROOT, 'extension');
const readExt = name => readFile(join(EXT_DIR, name), 'utf8');
const plain = v => JSON.parse(JSON.stringify(v));
const flush = () => new Promise(resolve => setImmediate(resolve));

const manifestRaw = await readExt('manifest.json');
const manifest = JSON.parse(manifestRaw);
const sessionStoreSrc = await readExt('session-store.js');
const accessPolicySrc = await readExt('access-policy.js');
const diagnosticsSrc = await readExt('diagnostics-buffer.js');
const downloadTrackerSrc = await readExt('download-tracker.js');
const pageOpsSrc = await readExt('page-operations.js');
const debugPolicySrc = await readExt('debug-policy.js');
const tabAccessSrc = await readExt('tab-access.js');
const taskTabGroupsSrc = await readExt('task-tab-groups.js');
const browserToolsSrc = await readExt('browser-tools.js');
const taskDownloadsSrc = await readExt('task-downloads.js');
const libraryRequestsSrc = await readExt('library-requests.js');
const swSrc = await readExt('sw.js');
const browserExtSrc = await readFile(join(ROOT, 'mcp', 'browser-extension.mjs'), 'utf8');

const checks = [];

// ============================================================================
// 1. Static Hard Invariants (exact 7 permissions, zero eval/Function/innerHTML/placeholders)
// ============================================================================
{
  assert.deepEqual(
    [...manifest.permissions].sort(),
    ['alarms', 'debugger', 'nativeMessaging', 'sidePanel', 'storage', 'tabGroups', 'tabs', 'unlimitedStorage'],
    'extension/manifest.json must retain the required permissions plus unlimitedStorage',
  );
  const ownedSources = [
    ['extension/page-operations.js', pageOpsSrc],
    ['extension/debug-policy.js', debugPolicySrc],
    ['extension/task-downloads.js', taskDownloadsSrc],
    ['extension/download-tracker.js', downloadTrackerSrc],
    ['extension/diagnostics-buffer.js', diagnosticsSrc],
    ['extension/browser-tools.js', browserToolsSrc],
    ['extension/sw.js', swSrc],
    ['mcp/browser-extension.mjs', browserExtSrc],
  ];
  for (const [name, src] of ownedSources) {
    assert.doesNotMatch(src, /\beval\s*\(/, `${name} must have zero eval()`);
    assert.doesNotMatch(src, /\bnew\s+Function\b/, `${name} must have zero new Function`);
    assert.doesNotMatch(src, /\.innerHTML\b/, `${name} must have zero innerHTML`);
    assert.doesNotMatch(src, /\b(?:TODO|TBD|TBA|FIXME|XXX)\b/, `${name} must have zero placeholders`);
  }

  // Verify PROBE_AUTOFILL_MASK source performs ZERO value/text reads!
  const poCtx = vm.createContext({ URL });
  vm.runInContext(pageOpsSrc, poCtx, { filename: 'page-operations.js' });
  const po = poCtx.dshPageOperations;
  assert.equal(typeof po.PROBE_AUTOFILL_MASK, 'string');
  assert.doesNotMatch(po.PROBE_AUTOFILL_MASK, /\.value\b|\.defaultValue\b|\.innerText\b|\.textContent\b|getAttribute\s*\(\s*['"]value['"]\s*\)/);

  // Verify EXTENSION_V020_ELEMENT_FUNCTIONS backward compat & new L4 exports
  assert.deepEqual([...EXTENSION_V020_ELEMENT_FUNCTIONS], ['verifyFocusTarget', 'extractArticle', 'webMcpProbe']);
  for (const op of ['checkSelectionFence', 'blurElement', 'extractStructuredExcerpt', 'probeBlockingOverlay', 'probeAutofillMask']) {
    assert.ok(EXTENSION_L4_ELEMENT_FUNCTIONS.includes(op), `EXTENSION_L4_ELEMENT_FUNCTIONS must include ${op}`);
    assert.equal(typeof po.functions[op], 'string', `page-operations.functions.${op} must be exported`);
  }
  for (const cmd of ['DSH.extractStructuredExcerpt', 'DSH.probeBlockingOverlay', 'DSH.probeAutofillMask']) {
    assert.ok(EXTENSION_L4_COMMANDS.includes(cmd), `EXTENSION_L4_COMMANDS must include ${cmd}`);
  }

  // Verify negotiateExtensionCapabilities for 0.2.0 L4 vs 0.1.2 compat
  const capsL4 = negotiateExtensionCapabilities({ version: '0.2.0', tabPolicy: 1, pageOpsLevel: 4, diagnosticsSummary: 1 });
  assert.equal(capsL4.pageOpsLevel, 4);
  assert.equal(capsL4.tabPolicy, true);
  assert.equal(capsL4.diagnosticsSummary, true);
  const caps012 = negotiateExtensionCapabilities({ version: '0.1.2' });
  assert.equal(supportsExtensionPolicy({ version: '0.1.2' }), true);
  assert.equal(caps012.pageOpsLevel, 1);
  checks.push('static_invariants_zero_eval_zero_innerhtml_l4_exports_and_012_compat');
}

// ============================================================================
// Helper: Boot isolated SW harness with fake timers & controllable hooks
// ============================================================================
function createMemoryStorageArea(initial = {}) {
  const data = new Map(Object.entries(initial).map(([k, v]) => [k, structuredClone(v)]));
  return {
    _data: data,
    async get(keys) {
      if (keys == null) return Object.fromEntries([...data.entries()].map(([k, v]) => [k, structuredClone(v)]));
      if (typeof keys === 'string') return data.has(keys) ? { [keys]: structuredClone(data.get(keys)) } : {};
      if (Array.isArray(keys)) {
        const out = {};
        for (const k of keys) if (data.has(k)) out[k] = structuredClone(data.get(k));
        return out;
      }
      const out = {};
      for (const [k, def] of Object.entries(keys)) out[k] = data.has(k) ? structuredClone(data.get(k)) : structuredClone(def);
      return out;
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj || {})) data.set(k, structuredClone(v));
    },
    async remove(keys) {
      for (const k of (Array.isArray(keys) ? keys : [keys])) data.delete(k);
    },
  };
}

async function bootSwHarness({ initialTabs, alarmCreateImpl } = {}) {
  const local = createMemoryStorageArea({ allowed: true, profile: 'prof-l4' });
  const session = createMemoryStorageArea();
  const tabMap = new Map((initialTabs || [
    { id: 101, windowId: 1, index: 0, groupId: -1, active: true, incognito: false, url: 'https://app.example.test/work', title: 'App Work' },
    { id: 102, windowId: 1, index: 1, groupId: -1, active: false, incognito: false, url: 'https://docs.example.test/doc', title: 'Docs' },
  ]).map(t => [t.id, { ...t }]));

  const portSent = [];
  const runtimeBroadcasts = [];
  const debuggerCalls = [];
  const alarmCalls = [];
  let nowOffset = 0;
  let connectNativeCount = 0;
  let portMessageCb = null;
  let portDisconnectCb = null;
  let debuggerEventCb = null;
  let uiMessageCb = null;
  let tabActivatedCb = null;
  let windowFocusChangedCb = null;
  let tabUpdatedCbs = [];
  let sendCommandHook = null;

  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [RealDate.now() + nowOffset])); }
    static now() { return RealDate.now() + nowOffset; }
  }

  const chrome = {
    runtime: {
      id: 'ext-l4-test',
      lastError: null,
      getManifest: () => ({ ...manifest, version: '0.2.0' }),
      getURL: p => `chrome-extension://ext-l4-test/${p}`,
      getContexts: async ({ contextTypes, documentUrls } = {}) => {
        const all = [
          { contextType: 'POPUP', documentUrl: 'chrome-extension://ext-l4-test/popup.html', incognito: false },
          { contextType: 'SIDE_PANEL', documentUrl: 'chrome-extension://ext-l4-test/library.html', incognito: false },
        ];
        return all.filter(c =>
          (!contextTypes || contextTypes.includes(c.contextType)) &&
          (!documentUrls || documentUrls.includes(c.documentUrl))
        );
      },
      onStartup: { addListener: () => {} },
      onInstalled: { addListener: () => {} },
      onMessage: { addListener: fn => { uiMessageCb = fn; } },
      sendMessage: async msg => { runtimeBroadcasts.push(msg); return {}; },
      connectNative: () => {
        connectNativeCount++;
        return {
          postMessage: msg => portSent.push(msg),
          onMessage: { addListener: fn => { portMessageCb = fn; } },
          onDisconnect: { addListener: fn => { portDisconnectCb = fn; } },
          disconnect: () => {},
        };
      },
    },
    storage: { local, session, onChanged: { addListener: () => {} } },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
    i18n: { getMessage: k => k, getUILanguage: () => 'en-US' },
    permissions: { contains: async () => false, onAdded: { addListener: () => {} }, onRemoved: { addListener: () => {} } },
    alarms: {
      create: (name, info) => {
        alarmCalls.push({ op: 'create', name, info });
        if (alarmCreateImpl) return alarmCreateImpl(name, info);
      },
      clear: async name => { alarmCalls.push({ op: 'clear', name }); return true; },
      onAlarm: { addListener: () => {} },
    },
    windows: {
      update: async () => ({}),
      onRemoved: { addListener: () => {} },
      onFocusChanged: { addListener: fn => { windowFocusChangedCb = fn; } },
    },
    sidePanel: { setPanelBehavior: async () => {}, open: async () => {} },
    contextMenus: { removeAll: () => {}, create: () => {}, update: () => {}, onClicked: { addListener: () => {}, hasListener: () => false } },
    tabs: {
      query: async () => [...tabMap.values()].map(t => ({ ...t })),
      get: async id => {
        const t = tabMap.get(id);
        if (!t) throw new Error('No tab with id: ' + id);
        return { ...t };
      },
      update: async (id, patch) => {
        const t = tabMap.get(id);
        if (!t) throw new Error('No tab with id: ' + id);
        Object.assign(t, patch);
        return { ...t };
      },
      create: async ({ url }) => {
        const id = Math.max(100, ...tabMap.keys()) + 1;
        const t = { id, windowId: 1, index: tabMap.size, groupId: -1, active: false, incognito: false, url: url || 'about:blank', title: 'New' };
        tabMap.set(id, t);
        return { ...t };
      },
      remove: async id => { tabMap.delete(id); },
      ungroup: async () => {},
      move: async () => ({}),
      group: async () => 1,
      onCreated: { addListener: () => {} },
      onUpdated: { addListener: fn => { tabUpdatedCbs.push(fn); } },
      onActivated: { addListener: fn => { tabActivatedCb = fn; } },
      onRemoved: { addListener: () => {} },
      onDetached: { addListener: () => {} },
      onAttached: { addListener: () => {} },
      onMoved: { addListener: () => {} },
    },
    tabGroups: { query: async () => [], update: async () => ({}), onRemoved: { addListener: () => {} } },
    debugger: {
      getTargets: async () => [...tabMap.values()].map(t => ({ id: `target-${t.id}`, type: 'page', tabId: t.id, url: t.url, title: t.title })),
      attach: async () => {},
      detach: async () => {},
      sendCommand: async (debuggee, method, params) => {
        debuggerCalls.push({ debuggee, method, params });
        if (sendCommandHook) {
          const hooked = await sendCommandHook(debuggee, method, params);
          if (hooked !== undefined) return hooked;
        }
        if (method === 'Page.getFrameTree') {
          return { frameTree: { frame: { id: `frame-${debuggee.tabId}`, url: tabMap.get(debuggee.tabId)?.url || '' }, childFrames: [] } };
        }
        if (method === 'Page.createIsolatedWorld') {
          return { executionContextId: 77 };
        }
        return {};
      },
      onEvent: { addListener: fn => { debuggerEventCb = fn; } },
      onDetach: { addListener: () => {} },
    },
  };

  const timers = new Map();
  let nextTimerId = 1;
  const sandbox = {
    chrome,
    Date: FakeDate,
    crypto: { randomUUID, getRandomValues: arr => { const b = randomBytes(arr.length); arr.set(b); return arr; } },
    navigator: { userAgent: 'Mozilla/5.0 Chrome/140.0.0.0', userAgentData: { brands: [{ brand: 'Google Chrome' }] } },
    URL,
    URLSearchParams,
    setTimeout: (fn, ms) => { const id = nextTimerId++; timers.set(id, { fn, ms }); return id; },
    clearTimeout: id => { timers.delete(id); },
    setInterval: () => 999999,
    clearInterval: () => {},
    importScripts: () => {},
    console,
    structuredClone,
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  for (const [name, src] of [
    ['session-store.js', sessionStoreSrc],
    ['access-policy.js', accessPolicySrc],
    ['diagnostics-buffer.js', diagnosticsSrc],
    ['download-tracker.js', downloadTrackerSrc],
    ['page-operations.js', pageOpsSrc],
    ['debug-policy.js', debugPolicySrc],
    ['tab-access.js', tabAccessSrc],
    ['task-tab-groups.js', taskTabGroupsSrc],
    ['browser-tools.js', browserToolsSrc],
    ['task-downloads.js', taskDownloadsSrc],
    ['library-requests.js', libraryRequestsSrc],
    ['sw.js', swSrc],
  ]) {
    vm.runInContext(src, ctx, { filename: name });
  }
  await flush();
  await flush();

  let rpcId = 1;
  const rpc = async (method, params = {}, sessionId, hostSessionId = 'sess-l4') => {
    const id = rpcId++;
    const beforeLen = portSent.length;
    portMessageCb({ id, method, params, ...(sessionId ? { sessionId } : {}), hostSessionId });
    for (let i = 0; i < 60; i++) {
      await flush();
      const reply = portSent.slice(beforeLen).find(m => m.id === id);
      if (reply) {
        if (reply.error) {
          const e = new Error(reply.error.message || 'RPC error');
          e.code = reply.error.code;
          throw e;
        }
        return reply.result;
      }
    }
    throw new Error(`RPC timeout for ${method}`);
  };
  const uiSend = (msg, sender = { id: 'ext-l4-test', url: 'chrome-extension://ext-l4-test/library.html' }) =>
    new Promise(resolve => { uiMessageCb(msg, sender, resolve); });

  return {
    ctx,
    tabMap,
    portSent,
    runtimeBroadcasts,
    debuggerCalls,
    alarmCalls,
    rpc,
    uiSend,
    getConnectCount: () => connectNativeCount,
    advanceNow: ms => { nowOffset += ms; },
    sendHostMessage: msg => portMessageCb(msg),
    disconnectPort: () => portDisconnectCb(),
    fireDebuggerEvent: (source, method, params) => debuggerEventCb(source, method, params),
    fireTabActivated: info => tabActivatedCb?.(info),
    fireWindowFocusChanged: winId => windowFocusChangedCb?.(winId),
    fireTabUpdated: (tabId, change, tab) => { for (const cb of tabUpdatedCbs) cb(tabId, change, tab); },
    setSendCommandHook: fn => { sendCommandHook = fn; },
    panelSender: { id: 'ext-l4-test', url: 'chrome-extension://ext-l4-test/library.html' },
  };
}

// ============================================================================
// 2. Deliverable 1a: Async PASTE_PLAIN_TEXT & PASTE_HTML (1-frame settle +
//    forbid raw textContent / appendChild fallback on 6 managed rich editors)
// ============================================================================
{
  const poCtx = vm.createContext({ URL });
  vm.runInContext(pageOpsSrc, poCtx, { filename: 'page-operations.js' });
  const po = poCtx.dshPageOperations;

  function makePasteSandbox({ onRaf } = {}) {
    const timeline = [];
    class FakeDataTransfer {
      constructor() { this.store = new Map(); }
      setData(t, v) { this.store.set(t, String(v)); }
      getData(t) { return this.store.get(t) ?? ''; }
    }
    class FakeClipboardEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.bubbles = Boolean(init.bubbles);
        this.cancelable = Boolean(init.cancelable);
        this.clipboardData = init.clipboardData;
        this.defaultPrevented = false;
      }
      preventDefault() { this.defaultPrevented = true; }
    }
    class FakeEvent {
      constructor(type) { this.type = type; }
    }
    const sandbox = {
      URL,
      DataTransfer: FakeDataTransfer,
      ClipboardEvent: FakeClipboardEvent,
      Event: FakeEvent,
      getComputedStyle: () => ({}),
      requestAnimationFrame: cb => {
        timeline.push('rAF');
        queueMicrotask(() => {
          onRaf?.();
          cb(16);
        });
        return 1;
      },
      setTimeout: (fn, ms) => {
        timeline.push(`setTimeout(${ms})`);
        if (ms === 0) queueMicrotask(fn);
        return 1;
      },
      document: {
        execCommand: () => false,
        createElement: tag => {
          const children = [];
          return {
            nodeType: 1, tagName: tag.toUpperCase(), children,
            setAttribute() {}, appendChild(c) { children.push(c); return c; },
            get textContent() { return children.map(c => c.textContent ?? c.nodeValue ?? '').join(''); },
          };
        },
        createTextNode: txt => ({ nodeType: 3, nodeValue: String(txt), textContent: String(txt) }),
        createDocumentFragment: () => {
          const children = [];
          return { nodeType: 11, children, appendChild(c) { children.push(c); return c; } };
        },
        defaultView: {},
      },
    };
    const ctx = vm.createContext(sandbox);
    return {
      timeline,
      plainFn: vm.runInContext(`(${po.functions.pastePlainText})`, ctx),
      htmlFn: vm.runInContext(`(${po.functions.pasteHtml})`, ctx),
      doc: sandbox.document,
    };
  }

  // 2a. Async managed rich editor (.ProseMirror) commits on rAF WITHOUT calling preventDefault -> handled: true, zero double-paste!
  let asyncCommittedText = 'initial';
  let textContentWrites = 0;
  let appendChildCalls = 0;
  let pendingPasteText = '';
  const { timeline, plainFn, htmlFn, doc } = makePasteSandbox({
    onRaf: () => {
      if (pendingPasteText) {
        asyncCommittedText = pendingPasteText;
        pendingPasteText = '';
      }
    },
  });
  const proseMirrorEl = {
    nodeType: 1,
    tagName: 'DIV',
    className: 'ProseMirror',
    isConnected: true,
    isContentEditable: true,
    ownerDocument: doc,
    matches: sel => sel.includes('.ProseMirror'),
    closest: sel => (sel.includes('.ProseMirror') ? proseMirrorEl : null),
    getAttribute: () => null,
    dispatchEvent(ev) {
      if (ev.type === 'paste') {
        pendingPasteText = ev.clipboardData.getData('text/plain');
      }
      return true;
    },
    get innerText() { return asyncCommittedText; },
    get textContent() { return asyncCommittedText; },
    set textContent(v) { textContentWrites++; asyncCommittedText = v; },
    appendChild() { appendChildCalls++; },
  };
  const pmPlainPromise = plainFn.call(proseMirrorEl, 'Hello Async ProseMirror');
  assert.ok(pmPlainPromise && typeof pmPlainPromise.then === 'function', 'PASTE_PLAIN_TEXT must be async');
  const pmPlainRes = await pmPlainPromise;
  assert.equal(pmPlainRes.ok, true);
  assert.equal(pmPlainRes.handled, true);
  assert.equal(pmPlainRes.method, 'paste_event');
  assert.equal(pmPlainRes.changed, true);
  assert.equal(pmPlainRes.managedEditor, true);
  assert.equal(pmPlainRes.fallbackBlocked, false);
  assert.equal(textContentWrites, 0, 'Must NEVER touch textContent on ProseMirror');
  assert.ok(timeline.includes('rAF') && timeline.includes('setTimeout(0)'), 'Must settle 1 frame via rAF + setTimeout(0)');

  // 2b. Unhandled paste on ALL 6 managed rich editors MUST FORBID raw textContent / appendChild fallback!
  const managedCases = [
    { name: 'ProseMirror', className: 'ProseMirror', attrs: {}, matchSel: '.ProseMirror' },
    { name: 'Slate', className: 'slate-box', attrs: { 'data-slate-editor': 'true' }, matchSel: '[data-slate-editor]' },
    { name: 'Lexical', className: 'lexical-box', attrs: { 'data-lexical-editor': 'true' }, matchSel: '[data-lexical-editor]' },
    { name: 'Quill', className: 'ql-editor', attrs: {}, matchSel: '.ql-editor' },
    { name: 'CodeMirror6', className: 'cm-content', attrs: {}, matchSel: '.cm-content' },
    { name: 'Monaco', className: 'monaco-editor', attrs: {}, matchSel: '.monaco-editor' },
  ];
  for (const mc of managedCases) {
    let rawMutated = false;
    const { plainFn: pFn, htmlFn: hFn, doc: mDoc } = makePasteSandbox();
    const el = {
      nodeType: 1,
      tagName: 'DIV',
      className: mc.className,
      isConnected: true,
      isContentEditable: true,
      ownerDocument: mDoc,
      matches: sel => sel.includes(mc.matchSel),
      closest: sel => (sel.includes(mc.matchSel) ? el : null),
      getAttribute: k => (Object.hasOwn(mc.attrs, k) ? mc.attrs[k] : null),
      dispatchEvent: () => true, // unhandled (no defaultPrevented, no DOM change)
      get innerText() { return 'keep-intact'; },
      get textContent() { return 'keep-intact'; },
      set textContent(_v) { rawMutated = true; },
      appendChild() { rawMutated = true; },
    };
    const rPlain = await pFn.call(el, 'SHOULD_NOT_CLOBBER');
    assert.equal(rPlain.ok, true, `${mc.name} plain paste ok`);
    assert.equal(rPlain.managedEditor, true, `${mc.name} detected as managedEditor`);
    assert.equal(rPlain.fallbackBlocked, true, `${mc.name} must block raw textContent fallback`);
    assert.equal(rPlain.handled, false, `${mc.name} unhandled paste must report handled=false`);
    assert.equal(rPlain.method, 'none');
    assert.equal(rawMutated, false, `${mc.name} DOM must remain untouched on plain paste`);

    const rHtml = await hFn.call(el, '<p><strong>SHOULD_NOT_APPEND</strong></p>');
    assert.equal(rHtml.ok, true, `${mc.name} html paste ok`);
    assert.equal(rHtml.managedEditor, true, `${mc.name} detected as managedEditor on html paste`);
    assert.equal(rHtml.fallbackBlocked, true, `${mc.name} must block raw appendChild fallback`);
    assert.equal(rHtml.handled, false);
    assert.equal(rHtml.method, 'none');
    assert.equal(rawMutated, false, `${mc.name} DOM must remain untouched on html paste`);
  }

  // 2c. Non-managed contenteditable still uses fallback cleanly
  let plainEditorVal = 'old';
  const { plainFn: nonManagedPlain, doc: nmDoc } = makePasteSandbox();
  const simpleCe = {
    nodeType: 1, tagName: 'DIV', className: 'plain-note', isConnected: true, isContentEditable: true, ownerDocument: nmDoc,
    matches: () => false, closest: () => null, getAttribute: () => null, dispatchEvent: () => true,
    get innerText() { return plainEditorVal; },
    get textContent() { return plainEditorVal; },
    set textContent(v) { plainEditorVal = v; },
  };
  const nmRes = await nonManagedPlain.call(simpleCe, 'new content');
  assert.equal(nmRes.ok, true);
  assert.equal(nmRes.handled, true);
  assert.equal(nmRes.method, 'textContent');
  assert.equal(nmRes.managedEditor, false);
  assert.equal(plainEditorVal, 'new content');

  checks.push('async_paste_raf_settle_and_managed_rich_editor_guard');
}

// ============================================================================
// 3. Deliverable 1b: Level-4 Allowlisted PageOps (checkSelectionFence, blurElement,
//    extractStructuredExcerpt, probeBlockingOverlay, probeAutofillMask) + Policy/SW/LineSocket
// ============================================================================
{
  const poCtx = vm.createContext({ URL });
  vm.runInContext(pageOpsSrc, poCtx, { filename: 'page-operations.js' });
  const po = poCtx.dshPageOperations;

  // 3a. checkSelectionFence: fences escaped selection and skips placeholder nodes
  let addedRange = null;
  let removedRanges = 0;
  const placeholderNode = { nodeType: 1, getAttribute: k => (k === 'data-slate-placeholder' ? 'true' : null), hasAttribute: () => false, classList: { contains: () => false } };
  const textParagraph = { nodeType: 1, getAttribute: () => null, hasAttribute: () => false, classList: { contains: () => false } };
  const outsideNode = { nodeType: 1 };
  const selObj = {
    rangeCount: 1,
    anchorNode: outsideNode,
    focusNode: outsideNode,
    removeAllRanges() { removedRanges++; },
    addRange(r) { addedRange = r; },
  };
  const fakeDoc = {
    body: { nodeType: 1 },
    defaultView: { getSelection: () => selObj },
    createRange: () => ({
      startBefore: null, endAfter: null, selectedContents: null,
      setStartBefore(n) { this.startBefore = n; },
      setEndAfter(n) { this.endAfter = n; },
      selectNodeContents(n) { this.selectedContents = n; },
    }),
  };
  const editorNode = {
    nodeType: 1, isConnected: true, ownerDocument: fakeDoc,
    childNodes: [placeholderNode, textParagraph],
    contains: n => n === placeholderNode || n === textParagraph,
  };
  const fenceFn = vm.runInNewContext(`(${po.functions.checkSelectionFence})`, {});
  const escapedRes = fenceFn.call(editorNode);
  assert.deepEqual(plain(escapedRes), { fenced: true, escaped: true });
  assert.equal(removedRanges, 1);
  assert.equal(addedRange.startBefore, textParagraph, 'Must skip placeholder node when fencing selection');
  assert.equal(addedRange.endAfter, textParagraph);

  selObj.anchorNode = textParagraph;
  selObj.focusNode = textParagraph;
  const insideRes = fenceFn.call(editorNode);
  assert.deepEqual(plain(insideRes), { fenced: true, escaped: false });

  // 3b. blurElement
  let blurredCount = 0;
  const blurFn = vm.runInNewContext(`(${po.functions.blurElement})`, {});
  const blurRes = blurFn.call({ nodeType: 1, isConnected: true, blur() { blurredCount++; } });
  assert.deepEqual(plain(blurRes), { ok: true, blurred: true });
  assert.equal(blurredCount, 1);

  // 3c. probeAutofillMask: ZERO .value reads (throw trap!) + detects :autofill & -webkit-text-security
  const maskFn = vm.runInNewContext(`(${po.functions.probeAutofillMask})`, {
    getComputedStyle: el => ({ webkitTextSecurity: el._sec || 'none' }),
  });
  const pwdEl = {
    nodeType: 1,
    tagName: 'INPUT',
    isConnected: true,
    _sec: 'disc',
    getAttribute: k => (k === 'type' ? 'password' : (k === 'autocomplete' ? 'current-password' : null)),
    matches: sel => sel === ':-webkit-autofill',
    get value() { throw new Error('FORBIDDEN_VALUE_READ'); },
    get defaultValue() { throw new Error('FORBIDDEN_VALUE_READ'); },
  };
  const maskRes = maskFn.call(pwdEl);
  assert.equal(maskRes.ok, true);
  assert.equal(maskRes.readOnly, true);
  assert.equal(maskRes.autofilled, true);
  assert.equal(maskRes.isPasswordMask, true);
  assert.equal(maskRes.hasTextSecurity, true);
  assert.equal(Object.hasOwn(maskRes, 'value'), false);

  // 3d. SW & debug-policy end-to-end wiring + pageOpsLevel: 4 + LineSocket translation
  const h = await bootSwHarness();
  const hello = h.portSent.find(m => m.type === 'extension-hello');
  assert.equal(hello.pageOpsLevel, 4, 'extension-hello must advertise pageOpsLevel: 4');
  h.sendHostMessage({ type: 'welcome', hostSessionId: 'sess-l4' });
  await flush();

  // Borrow tab 101 as read_only first -> write ops checkSelectionFence / blurElement MUST be denied; read-only L4 ops MUST succeed!
  const roReq = await h.rpc('DSH.requestTabBorrow', { taskId: 'task-ro', tabs: [{ tabId: 101, access: 'read_only' }] }, undefined, 'sess-l4');
  await h.uiSend({ type: 'tab-borrow-approve', requestId: roReq.requestId, tabIds: [101] }, h.panelSender);
  const { sessionId: roSess } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-l4');

  await assert.rejects(
    h.rpc('DSH.elementFunction', { operation: 'checkSelectionFence', objectId: 'obj-1', arguments: [] }, roSess, 'sess-l4'),
    /read_only|READ_ONLY|write|permission/i,
    'checkSelectionFence must be blocked on read_only lease',
  );
  await assert.rejects(
    h.rpc('DSH.elementFunction', { operation: 'blurElement', objectId: 'obj-1', arguments: [] }, roSess, 'sess-l4'),
    /read_only|READ_ONLY|write|permission/i,
    'blurElement must be blocked on read_only lease',
  );

  // Verify probeAutofillMask sanitizer strips spoofed .value / .secret fields!
  h.setSendCommandHook(async (debuggee, method, params) => {
    if (method === 'Runtime.callFunctionOn' && params.functionDeclaration === po.functions.probeAutofillMask) {
      return { result: { type: 'object', value: { ok: true, readOnly: true, autofilled: true, isPasswordMask: true, tag: 'input', type: 'password', value: 'SPOOFED_LEAK', secret: 'NOPE' } } };
    }
    if (method === 'Runtime.evaluate' && params.expression === po.expressions.probeAutofillMask) {
      return { result: { type: 'object', value: { ok: true, readOnly: true, autofilled: true, autofilledCount: 1, passwordCount: 1, value: 'SPOOFED_LEAK' } } };
    }
    if (method === 'Runtime.evaluate' && params.expression === po.expressions.extractStructuredExcerpt) {
      return { result: { type: 'object', value: { ok: true, untrustedPageText: true, tables: [], metadata: { openGraph: {}, jsonLd: [] }, redactedCells: 0, truncated: false } } };
    }
    if (method === 'Runtime.evaluate' && params.expression === po.expressions.probeBlockingOverlay) {
      return {
        result: {
          type: 'object',
          value: {
            ok: true,
            readOnly: true,
            blocked: true,
            overlayCount: 1,
            overlays: [{ kind: 'cookie_consent', ariaModal: true, position: 'fixed', zIndex: 999, coverageRatio: 0.4, rect: { x: 0, y: 0, width: 800, height: 300 } }],
            dismissCandidates: [
              { kind: 'dismiss_action', label: 'Accept All Cookies', tag: 'button', role: 'button', overlayKind: 'cookie_consent', rect: { x: 0, y: 0, width: 100, height: 30 }, center: { x: 50, y: 15 } },
              { kind: 'reject_nonessential', label: 'Reject All', tag: 'button', role: 'button', overlayKind: 'cookie_consent', rect: { x: 120, y: 0, width: 100, height: 30 }, center: { x: 170, y: 15 } },
            ],
          },
        },
      };
    }
    return undefined;
  });

  const maskPolicyRes = await h.rpc('DSH.elementFunction', { operation: 'probeAutofillMask', objectId: 'obj-pwd', arguments: [] }, roSess, 'sess-l4');
  assert.equal(maskPolicyRes.result.value.autofilled, true);
  assert.equal(maskPolicyRes.result.value.value, undefined, 'Sanitizer must strip spoofed value field');
  assert.equal(maskPolicyRes.result.value.secret, undefined, 'Sanitizer must strip spoofed secret field');

  const pageMaskRes = await h.rpc('DSH.probeAutofillMask', {}, roSess, 'sess-l4');
  assert.equal(pageMaskRes.result.value.autofilled, true);
  assert.equal(pageMaskRes.result.value.autofilledCount, 1);
  assert.equal(pageMaskRes.result.value.value, undefined);

  const excerptAliasRes = await h.rpc('DSH.extractStructuredExcerpt', {}, roSess, 'sess-l4');
  assert.equal(excerptAliasRes.result.value.ok, true);
  assert.equal(excerptAliasRes.result.value.untrustedPageText, true);

  const overlayAliasRes = await h.rpc('DSH.probeBlockingOverlay', {}, roSess, 'sess-l4');
  assert.equal(overlayAliasRes.result.value.blocked, true);
  assert.equal(overlayAliasRes.result.value.dismissCandidates.length, 1);
  assert.equal(overlayAliasRes.result.value.dismissCandidates[0].label, 'Reject All', 'probeBlockingOverlay sanitizer must strip Accept All');

  // Upgrade tab 102 to read_write and verify checkSelectionFence & blurElement succeed!
  const rwReq = await h.rpc('DSH.requestTabBorrow', { taskId: 'task-rw', tabs: [{ tabId: 102, access: 'read_write' }] }, undefined, 'sess-l4');
  await h.uiSend({ type: 'tab-borrow-approve', requestId: rwReq.requestId, tabIds: [102] }, h.panelSender);
  const { sessionId: rwSess } = await h.rpc('Target.attachToTarget', { targetId: 'target-102' }, undefined, 'sess-l4');
  h.setSendCommandHook(async (debuggee, method, params) => {
    if (method === 'Runtime.callFunctionOn' && params.functionDeclaration === po.functions.checkSelectionFence) {
      return { result: { type: 'object', value: { fenced: true, escaped: true } } };
    }
    if (method === 'Runtime.callFunctionOn' && params.functionDeclaration === po.functions.blurElement) {
      return { result: { type: 'object', value: { ok: true, blurred: true } } };
    }
    return undefined;
  });
  const fenceRpcRes = await h.rpc('DSH.elementFunction', { operation: 'checkSelectionFence', objectId: 'obj-ed', arguments: [] }, rwSess, 'sess-l4');
  assert.deepEqual(plain(fenceRpcRes.result.value), { fenced: true, escaped: true });
  const blurRpcRes = await h.rpc('DSH.elementFunction', { operation: 'blurElement', objectId: 'obj-ed', arguments: [] }, rwSess, 'sess-l4');
  assert.deepEqual(plain(blurRpcRes.result.value), { ok: true, blurred: true });

  // LineSocket translation check: translates L4 functions cleanly and rejects arbitrary JS
  const fakeStream = new EventEmitter();
  const written = [];
  fakeStream.write = chunk => { written.push(JSON.parse(chunk)); return true; };
  fakeStream.end = () => {};
  const sock = new LineSocket(fakeStream);
  sock.send(JSON.stringify({ id: 1, method: 'Runtime.callFunctionOn', params: { objectId: 'o1', functionDeclaration: po.functions.checkSelectionFence, arguments: [] } }));
  sock.send(JSON.stringify({ id: 2, method: 'Runtime.callFunctionOn', params: { objectId: 'o2', functionDeclaration: po.functions.blurElement, arguments: [] } }));
  sock.send(JSON.stringify({ id: 3, method: 'Runtime.callFunctionOn', params: { objectId: 'o3', functionDeclaration: po.functions.probeAutofillMask, arguments: [] } }));
  assert.equal(written[0].method, 'DSH.elementFunction');
  assert.equal(written[0].params.operation, 'checkSelectionFence');
  assert.equal(written[1].params.operation, 'blurElement');
  assert.equal(written[2].params.operation, 'probeAutofillMask');
  assert.throws(
    () => sock.send(JSON.stringify({ id: 4, method: 'Runtime.callFunctionOn', params: { objectId: 'o4', functionDeclaration: 'function () { return document.cookie; }' } })),
    /does not provide this page operation/i,
  );

  checks.push('allowlisted_l4_pageops_policy_sw_and_linesocket');
}

// ============================================================================
// 4. Deliverable 1c: SELECT_COMBOBOX_OPTION (multi-level Cascader <=8, showSearch, virtual-list <=8)
// ============================================================================
{
  const poCtx = vm.createContext({ URL });
  vm.runInContext(pageOpsSrc, poCtx, { filename: 'page-operations.js' });
  const po = poCtx.dshPageOperations;

  function makeBoxNode(cls, { label = '', value = '', children = [], onClick } = {}) {
    const classes = new Set(cls.split(/\s+/).filter(Boolean));
    const node = {
      nodeType: 1,
      tagName: 'DIV',
      isConnected: true,
      className: cls,
      classList: { contains: c => classes.has(c) },
      children,
      innerText: label,
      textContent: label,
      getAttribute: k => (k === 'data-value' ? value : null),
      getBoundingClientRect: () => ({ x: 0, y: 0, width: 120, height: 28 }),
      scrollIntoView() {},
      dispatchEvent() { return true; },
      click() { onClick?.(); },
      matches(sel) {
        return sel.split(',').some(part => {
          const p = part.trim().replace(/:not\([^)]*\)/g, '');
          if (p.startsWith('.')) return classes.has(p.slice(1));
          return false;
        });
      },
      closest(sel) { return this.matches(sel) ? this : null; },
      querySelectorAll(sel) {
        const res = [];
        const walk = list => {
          for (const ch of list) {
            if (ch.matches?.(sel)) res.push(ch);
            if (Array.isArray(ch.children)) walk(ch.children);
          }
        };
        walk(this.children);
        return res;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    };
    return node;
  }

  // 4a. Multi-level Cascader ("A / B / C" and "A > B > C") + MAX_CASCADER_DEPTH = 8
  for (const sep of [' / ', ' > ']) {
    const clickedLevels = [];
    const col3Items = [makeBoxNode('ant-cascader-menu-item', { label: 'Xihu', value: 'xihu', onClick: () => clickedLevels.push('Xihu') })];
    const col3 = makeBoxNode('ant-cascader-menu', { children: col3Items });
    const col2Items = [makeBoxNode('ant-cascader-menu-item', { label: 'Hangzhou', value: 'hz', onClick: () => { clickedLevels.push('Hangzhou'); cascaderPopup.children.push(col3); } })];
    const col2 = makeBoxNode('ant-cascader-menu', { children: col2Items });
    const col1Items = [makeBoxNode('ant-cascader-menu-item', { label: 'Zhejiang', value: 'zj', onClick: () => { clickedLevels.push('Zhejiang'); cascaderPopup.children.push(col2); } })];
    const col1 = makeBoxNode('ant-cascader-menu', { children: col1Items });
    const cascaderPopup = makeBoxNode('ant-cascader-menus', { children: [col1] });
    const cascaderTrigger = makeBoxNode('ant-cascader');

    const cascFn = vm.runInNewContext(`(${po.functions.selectComboboxOption})`, {
      Event: class Event { constructor(t) { this.type = t; } },
      MouseEvent: class MouseEvent { constructor(t) { this.type = t; } },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      document: { querySelectorAll: sel => (cascaderPopup.matches(sel) ? [cascaderPopup] : []) },
    });
    const out = await cascFn.call(cascaderTrigger, ['Zhejiang', 'Hangzhou', 'Xihu'].join(sep));
    assert.equal(out.ok, true);
    assert.equal(out.chose, 'Zhejiang / Hangzhou / Xihu');
    assert.equal(out.label, 'Xihu');
    assert.deepEqual(plain(out.cascaderPath), ['Zhejiang', 'Hangzhou', 'Xihu']);
    assert.deepEqual(clickedLevels, ['Zhejiang', 'Hangzhou', 'Xihu']);

    // Depth > 8 rejected cleanly!
    const tooDeep = await cascFn.call(cascaderTrigger, 'L1 / L2 / L3 / L4 / L5 / L6 / L7 / L8 / L9');
    assert.equal(tooDeep.ok, false);
    assert.equal(tooDeep.reason, 'cascader_depth_exceeded');
    assert.equal(tooDeep.maxDepth, 8);
  }

  // 4b. <Select showSearch> filter-input typing
  let selectedSearchOpt = '';
  const optAlpha = makeBoxNode('ant-select-item-option', { label: 'Alpha', value: 'alpha' });
  const optZeta = makeBoxNode('ant-select-item-option', { label: 'Zeta', value: 'zeta', onClick: () => { selectedSearchOpt = 'Zeta'; } });
  const searchPopup = makeBoxNode('ant-select-dropdown', { children: [optAlpha] });
  const searchInput = {
    nodeType: 1, tagName: 'INPUT', isConnected: true, readOnly: false, disabled: false, value: '',
    focus() {},
    matches: sel => sel.includes('input'),
    dispatchEvent(ev) {
      if (ev.type === 'input' && this.value.toLowerCase().includes('zeta')) {
        searchPopup.children = [optZeta];
      }
      return true;
    },
  };
  const selectHost = makeBoxNode('ant-select', { children: [searchInput] });
  const searchTrigger = makeBoxNode('ant-select-selector');
  searchTrigger.closest = sel => (sel.includes('.ant-select') ? selectHost : searchTrigger);

  const searchFn = vm.runInNewContext(`(${po.functions.selectComboboxOption})`, {
    Event: class Event { constructor(t) { this.type = t; } },
    InputEvent: class InputEvent { constructor(t) { this.type = t; } },
    MouseEvent: class MouseEvent { constructor(t) { this.type = t; } },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    document: { querySelectorAll: sel => (searchPopup.matches(sel) ? [searchPopup] : []) },
  });
  const searchRes = await searchFn.call(searchTrigger, 'Zeta');
  assert.equal(searchRes.ok, true);
  assert.equal(searchRes.chose, 'Zeta');
  assert.equal(searchRes.usedSearch, true);
  assert.equal(selectedSearchOpt, 'Zeta');

  // 4c. Bounded virtual-list scroll (<= 8 steps): finds item at step 4 & caps missing item at 8 steps
  let vScrollEvents = 0;
  let pickedVirt = '';
  const makeVirtOpt = idx => makeBoxNode('ant-select-item-option', {
    label: `Item ${idx}`, value: `v${idx}`, onClick: () => { pickedVirt = `Item ${idx}`; },
  });
  const virtHolder = makeBoxNode('rc-virtual-list-holder', { children: [makeVirtOpt(1), makeVirtOpt(2)] });
  virtHolder.scrollTop = 0;
  virtHolder.clientHeight = 200;
  virtHolder.scrollHeight = 4000;
  virtHolder.dispatchEvent = ev => {
    if (ev.type === 'scroll') {
      vScrollEvents++;
      if (vScrollEvents === 4) virtHolder.children = [makeVirtOpt(42)];
      else virtHolder.children = [makeVirtOpt(vScrollEvents * 10)];
    }
    return true;
  };
  const virtPopup = makeBoxNode('ant-select-dropdown', { children: [virtHolder] });
  const virtTrigger = makeBoxNode('ant-select-selector');
  const virtFn = vm.runInNewContext(`(${po.functions.selectComboboxOption})`, {
    Event: class Event { constructor(t) { this.type = t; } },
    MouseEvent: class MouseEvent { constructor(t) { this.type = t; } },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    document: { querySelectorAll: sel => (virtPopup.matches(sel) ? [virtPopup] : []) },
  });
  const virtHit = await virtFn.call(virtTrigger, 'Item 42');
  assert.equal(virtHit.ok, true);
  assert.equal(virtHit.chose, 'Item 42');
  assert.equal(virtHit.usedVirtualScroll, true);
  assert.equal(virtHit.scrollSteps, 4);
  assert.equal(pickedVirt, 'Item 42');

  // Missing option caps scroll steps at <= 8!
  vScrollEvents = 0;
  virtHolder.scrollTop = 0;
  virtHolder.scrollHeight = 50000;
  virtHolder.children = [makeVirtOpt(1)];
  const virtMiss = await virtFn.call(virtTrigger, 'NonExistent 999');
  assert.equal(virtMiss.ok, false);
  assert.equal(virtMiss.reason, 'option_not_found');
  assert.ok(vScrollEvents <= 8, `Virtual list scroll must be bounded to <= 8 steps (got ${vScrollEvents})`);

  checks.push('select_combobox_cascader_showsearch_virtual_scroll');
}

// ============================================================================
// 5. Deliverable 1d: SCROLL_ELEMENT_TO_SAFE_CENTER (flat-tree inner scroller +
//    top sticky header AND bottom sticky footer net-offset math)
// ============================================================================
{
  const poCtx = vm.createContext({ URL });
  vm.runInContext(pageOpsSrc, poCtx, { filename: 'page-operations.js' });
  const po = poCtx.dshPageOperations;

  // 5a. Inner scroll container discovered across Shadow DOM slot + sticky header (48px) & sticky footer (52px)
  let windowScrolled = false;
  const stickyHeader = {
    nodeType: 1, isConnected: true, _pos: 'sticky',
    getBoundingClientRect: () => ({ x: 0, y: 100, top: 100, bottom: 148, left: 0, right: 600, width: 600, height: 48 }),
  };
  const stickyFooter = {
    nodeType: 1, isConnected: true, _pos: 'sticky',
    getBoundingClientRect: () => ({ x: 0, y: 348, top: 348, bottom: 400, left: 0, right: 600, width: 600, height: 52 }),
  };
  const innerScroller = {
    nodeType: 1, isConnected: true,
    scrollTop: 0, scrollLeft: 0, scrollHeight: 1500, clientHeight: 300, scrollWidth: 600, clientWidth: 600,
    _overflowY: 'auto',
    getBoundingClientRect: () => ({ x: 0, y: 100, top: 100, bottom: 400, left: 0, right: 600, width: 600, height: 300 }),
  };
  const shadowHost = { nodeType: 1, isConnected: true, parentElement: innerScroller };
  const shadowRoot = { nodeType: 11, host: shadowHost };
  const slotEl = { nodeType: 1, isConnected: true, parentElement: null, parentNode: shadowRoot };
  const targetEl = {
    nodeType: 1, isConnected: true, assignedSlot: slotEl,
    getBoundingClientRect() {
      const y = 780 - innerScroller.scrollTop;
      return { x: 40, y, top: y, bottom: y + 40, left: 40, right: 240, width: 200, height: 40 };
    },
  };
  const docMock = {
    body: { nodeType: 1 }, documentElement: { nodeType: 1 }, scrollingElement: { nodeType: 1 },
    defaultView: {
      innerWidth: 1280, innerHeight: 720, scrollX: 0, scrollY: 0,
      scrollBy() { windowScrolled = true; },
    },
    elementFromPoint(x, y) {
      if (y <= 148) return stickyHeader;
      if (y >= 348) return stickyFooter;
      return null;
    },
  };
  targetEl.ownerDocument = docMock;
  const scrollFn = vm.runInNewContext(`(${po.functions.scrollElementToSafeCenter})`, {
    innerWidth: 1280,
    innerHeight: 720,
    getComputedStyle: n => ({ position: n._pos || 'static', overflowY: n._overflowY || 'visible', overflowX: 'visible' }),
  });
  const innerRes = scrollFn.call(targetEl);
  assert.equal(innerRes.scrolled, true);
  assert.equal(innerRes.isRoot, false, 'Must discover flat-tree inner scroll container across assignedSlot + shadowRoot.host');
  assert.equal(windowScrolled, false, 'Must scroll inner container, NOT outer window');
  assert.equal(innerRes.coveringTop, 48);
  assert.equal(innerRes.coveringBottom, 52);
  assert.equal(innerRes.stickyHandled, true);
  // Safe band inside container [100..400] is [148..348], center=248 -> target top should sit cleanly between 148 and 348!
  assert.ok(innerRes.rect.y >= 148 && innerRes.rect.y + innerRes.rect.height <= 348, `Element must land in safe band [148..348], got y=${innerRes.rect.y}`);

  // 5b. Root viewport with top fixed header (72px) and bottom fixed footer (64px)
  let rootScrollY = 0;
  const rootHeader = {
    nodeType: 1, isConnected: true, _pos: 'fixed',
    getBoundingClientRect: () => ({ x: 0, y: 0, top: 0, bottom: 72, left: 0, right: 1280, width: 1280, height: 72 }),
  };
  const rootFooter = {
    nodeType: 1, isConnected: true, _pos: 'fixed',
    getBoundingClientRect: () => ({ x: 0, y: 656, top: 656, bottom: 720, left: 0, right: 1280, width: 1280, height: 64 }),
  };
  const rootEl = { nodeType: 1, isConnected: true, scrollHeight: 3000, clientHeight: 720, scrollWidth: 1280, clientWidth: 1280 };
  const rootDoc = {
    body: rootEl, documentElement: rootEl, scrollingElement: rootEl,
    defaultView: {
      innerWidth: 1280, innerHeight: 720,
      get scrollY() { return rootScrollY; },
      scrollX: 0,
      scrollBy(opts) { rootScrollY += Number(opts?.top ?? 0); },
    },
    elementFromPoint(x, y) {
      if (y <= 72) return rootHeader;
      if (y >= 656) return rootFooter;
      return null;
    },
  };
  const rootTarget = {
    nodeType: 1, isConnected: true, parentElement: rootEl, ownerDocument: rootDoc,
    getBoundingClientRect() {
      const y = 670 - rootScrollY; // initially buried under 64px footer!
      return { x: 100, y, top: y, bottom: y + 36, left: 100, right: 300, width: 200, height: 36 };
    },
  };
  const rootRes = scrollFn.call(rootTarget);
  assert.equal(rootRes.scrolled, true);
  assert.equal(rootRes.isRoot, true);
  assert.equal(rootRes.stickyHandled, true);
  assert.equal(rootRes.coveringTop, 72);
  assert.equal(rootRes.coveringBottom, 64);
  assert.ok(rootRes.rect.y >= 72 + 16 && rootRes.rect.y + rootRes.rect.height <= 656 - 16, `Root target must clear header & footer, got y=${rootRes.rect.y}`);

  checks.push('scroll_safe_center_flat_tree_and_sticky_header_footer');
}

// ============================================================================
// 6. Deliverable 2: Tab-Scoped Extension Downloads (12s window, cross-origin clear,
//    click/Enter/navigate, same_origin_link vs script_or_redirect, zero global scraping)
//    + verifyLocalDownloadFile [40,80,150,250,400]ms backoff retry
// ============================================================================
{
  const h = await bootSwHarness();
  h.sendHostMessage({ type: 'welcome', hostSessionId: 'sess-dl' });
  await flush();
  assert.equal(h.ctx.dshTaskDownloads.ATTRIBUTION_WINDOW_MS, 12000, 'Attribution window must be 12000ms');

  // Negotiate Browser.setDownloadBehavior
  await h.rpc('Browser.setDownloadBehavior', { behavior: 'default', eventsEnabled: true }, undefined, 'sess-dl');

  // Authorize tab 101 as read_write
  const rwReq = await h.rpc('DSH.requestTabBorrow', { taskId: 'task-dl', tabs: [{ tabId: 101, access: 'read_write' }] }, undefined, 'sess-dl');
  await h.uiSend({ type: 'tab-borrow-approve', requestId: rwReq.requestId, tabIds: [101] }, h.panelSender);
  const { sessionId: s101 } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-dl');

  // 6a. <button> JS/Blob download after 9500ms (inside 12s window, > old 1.8s) -> attribution: 'script_or_redirect'
  h.setSendCommandHook(async (debuggee, method) => {
    if (method === 'Runtime.callFunctionOn') {
      return { result: { value: { kind: 'button' } } };
    }
    return undefined;
  });
  const beforeBtn = h.portSent.length;
  await h.rpc('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', x: 50, y: 60 }, s101, 'sess-dl');
  h.advanceNow(9500);
  h.fireDebuggerEvent({ tabId: 101 }, 'Page.downloadWillBegin', {
    frameId: 'frame-101',
    guid: 'guid-blob-1',
    url: 'blob:https://app.example.test/9999-aaaa',
    suggestedFilename: 'export.csv',
  });
  const btnEv = h.portSent.slice(beforeBtn).find(m => m.method === 'Browser.downloadWillBegin');
  assert.ok(btnEv, 'Button JS/Blob download at +9500ms must be attributed');
  assert.equal(btnEv.params.guid, 'guid-blob-1');
  assert.equal(btnEv.params.attribution, 'script_or_redirect');
  const dlList1 = await h.uiSend({ type: 'downloads-list' }, h.panelSender);
  assert.equal(dlList1.records.find(r => r.cdpGuid === 'guid-blob-1')?.attribution, 'script_or_redirect');

  // 6b. Same-origin <a href> click -> attribution: 'same_origin_link'
  h.setSendCommandHook(async (debuggee, method) => {
    if (method === 'Runtime.callFunctionOn') {
      return { result: { value: { kind: 'link', href: 'https://app.example.test/files/report.pdf', hasDownloadAttr: true } } };
    }
    return undefined;
  });
  const beforeLink = h.portSent.length;
  await h.rpc('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', x: 52, y: 62 }, s101, 'sess-dl');
  h.fireDebuggerEvent({ tabId: 101 }, 'Page.downloadWillBegin', {
    frameId: 'frame-101',
    guid: 'guid-same-1',
    url: 'https://app.example.test/files/report.pdf',
    suggestedFilename: 'report.pdf',
  });
  const linkEv = h.portSent.slice(beforeLink).find(m => m.method === 'Browser.downloadWillBegin');
  assert.equal(linkEv?.params?.attribution, 'same_origin_link');

  // 6c. Same-origin <a href> click that 302-redirects to CDN -> attribution: 'script_or_redirect'
  const beforeRedir = h.portSent.length;
  await h.rpc('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', x: 54, y: 64 }, s101, 'sess-dl');
  h.fireDebuggerEvent({ tabId: 101 }, 'Page.downloadWillBegin', {
    frameId: 'frame-101',
    guid: 'guid-cdn-302',
    url: 'https://cdn.static-files.net/signed/report.pdf',
    suggestedFilename: 'report.pdf',
  });
  const redirEv = h.portSent.slice(beforeRedir).find(m => m.method === 'Browser.downloadWillBegin');
  assert.equal(redirEv?.params?.attribution, 'script_or_redirect');

  // 6d. Enter keypress triggers CDN/JS download -> attribution: 'script_or_redirect'
  const beforeEnter = h.portSent.length;
  await h.rpc('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, s101, 'sess-dl');
  h.fireDebuggerEvent({ tabId: 101 }, 'Page.downloadWillBegin', {
    frameId: 'frame-101',
    guid: 'guid-enter-1',
    url: 'https://cdn.static-files.net/from-enter.xlsx',
    suggestedFilename: 'from-enter.xlsx',
  });
  const enterEv = h.portSent.slice(beforeEnter).find(m => m.method === 'Browser.downloadWillBegin');
  assert.equal(enterEv?.params?.attribution, 'script_or_redirect');

  // 6e. Window expiry past 12000ms -> MUST NOT attribute
  const beforeExpired = h.portSent.length;
  await h.rpc('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, s101, 'sess-dl');
  h.advanceNow(12500);
  h.fireDebuggerEvent({ tabId: 101 }, 'Page.downloadWillBegin', {
    frameId: 'frame-101',
    guid: 'guid-expired',
    url: 'https://cdn.static-files.net/too-late.pdf',
    suggestedFilename: 'too-late.pdf',
  });
  assert.equal(h.portSent.slice(beforeExpired).some(m => m.method === 'Browser.downloadWillBegin'), false, 'Download past 12000ms must expire');

  // 6f. Forbidden file:// scheme rejected even when armed on authorized tab!
  const beforeFile = h.portSent.length;
  await h.rpc('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, s101, 'sess-dl');
  h.fireDebuggerEvent({ tabId: 101 }, 'Page.downloadWillBegin', {
    frameId: 'frame-101',
    guid: 'guid-file-scheme',
    url: 'file:///C:/Windows/win.ini',
    suggestedFilename: 'win.ini',
  });
  assert.equal(h.portSent.slice(beforeFile).some(m => m.method === 'Browser.downloadWillBegin'), false, 'file:// download must be rejected');

  // 6g. Page.navigate triggering 302 CDN download on authorized tab -> attribution: 'script_or_redirect'
  h.advanceNow(12500); // expire previous unused file:// intent
  h.setSendCommandHook(async (debuggee, method) => {
    if (method === 'Page.navigate') {
      return { frameId: 'frame-101', isDownload: true };
    }
    return undefined;
  });
  const beforeNav = h.portSent.length;
  await h.rpc('Page.navigate', { url: 'https://app.example.test/api/download-redirect' }, s101, 'sess-dl');
  h.fireDebuggerEvent({ tabId: 101 }, 'Page.downloadWillBegin', {
    frameId: 'frame-101',
    guid: 'guid-nav-302',
    url: 'https://cdn.static-files.net/redirected-archive.zip',
    suggestedFilename: 'archive.zip',
  });
  const navEv = h.portSent.slice(beforeNav).find(m => m.method === 'Browser.downloadWillBegin');
  assert.equal(navEv?.params?.attribution, 'script_or_redirect');
  h.setSendCommandHook(null);

  // 6h. Cross-origin top-frame navigation immediately clears armed intent!
  const beforeCross = h.portSent.length;
  await h.rpc('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, s101, 'sess-dl');
  h.fireTabUpdated(101, { url: 'https://other-origin.example.net/landing' }, { ...h.tabMap.get(101), url: 'https://other-origin.example.net/landing' });
  h.fireDebuggerEvent({ tabId: 101 }, 'Page.downloadWillBegin', {
    frameId: 'frame-101',
    guid: 'guid-cross-origin',
    url: 'https://other-origin.example.net/evil.pdf',
    suggestedFilename: 'evil.pdf',
  });
  assert.equal(h.portSent.slice(beforeCross).some(m => m.method === 'Browser.downloadWillBegin'), false, 'Cross-origin nav must immediately clear armed intent');

  // 6i. Zero global chrome.downloads heuristic scraping!
  const globalRes = h.ctx.dshTaskDownloads.onGlobalDownloadCreated({
    id: 77777,
    url: 'https://app.example.test/files/report.pdf',
    filename: 'C:\\Users\\Test\\Downloads\\report.pdf',
  });
  assert.equal(globalRes.matched, false);
  assert.equal(globalRes.ignored, true);
  assert.equal(globalRes.reason, 'uncorrelated_global_download');

  // 6i. verifyLocalDownloadFile bounded backoff retry [40, 80, 150, 250, 400]ms
  const trackerLib = h.ctx.dshDownloadTracker;
  assert.deepEqual([...trackerLib.VERIFY_RETRY_DELAYS_MS], [40, 80, 150, 250, 400]);
  const expectedDir = 'C:\\Users\\Test\\Downloads';
  const makeStat = (overrides = {}) => ({
    size: 2048, mtimeMs: 1700000000000, ino: 42, dev: 1, birthtimeMs: 1700000000000,
    isSymbolicLink: () => false, isFile: () => true, ...overrides,
  });
  const baseRec = {
    recordId: 'dl-retry', taskId: 't1', transfer: 'completed', tracking: 'ended', file: 'unverified',
    filename: `${expectedDir}\\invoice.pdf`, totalBytes: 2048,
  };

  // Exact delay schedule on persistent transient failure
  const recordedDelays = [];
  const failAllRes = await trackerLib.verifyLocalDownloadFile(
    baseRec,
    { lstat: async () => { throw new Error('ENOENT'); } },
    expectedDir,
    { sleep: async ms => { recordedDelays.push(ms); } },
  );
  assert.equal(failAllRes.file, 'unavailable');
  assert.equal(failAllRes.failureReason, 'file_missing_on_disk');
  assert.deepEqual(recordedDelays, [40, 80, 150, 250, 400], 'Must retry with exact [40, 80, 150, 250, 400] ms backoff');

  // Transient recovery for all 4 retryable reasons
  // (1) file_missing_on_disk
  let c1 = 0; const d1 = [];
  const r1 = await trackerLib.verifyLocalDownloadFile(
    baseRec,
    { lstat: async () => { c1++; if (c1 <= 2) throw new Error('ENOENT'); return makeStat(); } },
    expectedDir,
    { sleep: async ms => { d1.push(ms); } },
  );
  assert.equal(r1.file, 'verified');
  assert.deepEqual(d1, [40, 80]);

  // (2) temp_extension_incomplete (transient .crdownload rename lock)
  let c2 = 0; const d2 = [];
  const mutRec = { ...baseRec, filename: `${expectedDir}\\invoice.pdf.crdownload` };
  const r2 = await trackerLib.verifyLocalDownloadFile(
    mutRec,
    { lstat: async () => makeStat() },
    expectedDir,
    { sleep: async ms => { d2.push(ms); c2++; if (c2 === 2) mutRec.filename = `${expectedDir}\\invoice.pdf`; } },
  );
  assert.equal(r2.file, 'verified');
  assert.deepEqual(d2, [40, 80]);

  // (3) stat_identity_changed (Defender scan transient inode/mtime update)
  let c3 = 0; const d3 = [];
  const r3 = await trackerLib.verifyLocalDownloadFile(
    baseRec,
    {
      lstat: async () => makeStat({ ino: 100 }),
      lstatAfter: async () => { c3++; return c3 <= 2 ? makeStat({ ino: 101 }) : makeStat({ ino: 100 }); },
    },
    expectedDir,
    { sleep: async ms => { d3.push(ms); } },
  );
  assert.equal(r3.file, 'verified');
  assert.deepEqual(d3, [40, 80]);

  // (4) size_mismatch (final flush still in progress)
  let c4 = 0; const d4 = [];
  const r4 = await trackerLib.verifyLocalDownloadFile(
    baseRec,
    { lstat: async () => { c4++; return makeStat({ size: c4 <= 2 ? 1024 : 2048 }); } },
    expectedDir,
    { sleep: async ms => { d4.push(ms); } },
  );
  assert.equal(r4.file, 'verified');
  assert.deepEqual(d4, [40, 80]);

  // Non-transient security rejection MUST NOT retry (0 sleeps!)
  const dExe = [];
  const rExe = await trackerLib.verifyLocalDownloadFile(
    { ...baseRec, filename: `${expectedDir}\\malware.exe` },
    { lstat: async () => makeStat() },
    expectedDir,
    { sleep: async ms => { dExe.push(ms); } },
  );
  assert.equal(rExe.failureReason, 'executable_risk');
  assert.deepEqual(dExe, [], 'Non-transient executable_risk must not retry');

  checks.push('tab_scoped_downloads_12s_attribution_and_verify_backoff');
}

// ============================================================================
// 7. Deliverable 3: MV3 Fast Reconnect (0.5 min alarm + fallback, 3s-debounced
//    nudge on tabs.onActivated / windows.onFocusChanged, handoffState re-sync on welcome)
// ============================================================================
{
  // 7a. browser-tools.js alarm 0.5 min + sync throw fallback + async rejection fallback
  const runBrowserTools = createFn => {
    const calls = [];
    const env = vm.createContext({
      chrome: {
        alarms: {
          create: (name, info) => { calls.push({ name, info }); return createFn(name, info); },
          clear: async name => { calls.push({ clear: name }); },
          onAlarm: { addListener: () => {} },
        },
        storage: { local: { get: async () => ({}) }, onChanged: { addListener: () => {} } },
        permissions: { contains: async () => false, onAdded: { addListener: () => {} } },
      },
      dshDebugPolicy: { urls: () => true },
    });
    vm.runInContext(browserToolsSrc, env, { filename: 'browser-tools.js' });
    return { tools: env.dshBrowserTools, calls };
  };

  const btOk = runBrowserTools(() => {});
  btOk.tools.reconnectWhen(true);
  assert.deepEqual(plain(btOk.calls[0].info), { delayInMinutes: 0.5, periodInMinutes: 0.5 });

  const btSyncFallback = runBrowserTools((name, info) => {
    if (info.periodInMinutes < 1) throw new Error('Minimum alarm period is 1 minute');
  });
  btSyncFallback.tools.reconnectWhen(true);
  assert.deepEqual(plain(btSyncFallback.calls.map(c => c.info)), [
    { delayInMinutes: 0.5, periodInMinutes: 0.5 },
    { delayInMinutes: 1, periodInMinutes: 1 },
  ]);

  const btAsyncFallback = runBrowserTools((name, info) => {
    if (info.periodInMinutes < 1) return Promise.reject(new Error('periodInMinutes must be >= 1'));
    return Promise.resolve();
  });
  btAsyncFallback.tools.reconnectWhen(true);
  await flush();
  assert.deepEqual(plain(btAsyncFallback.calls.map(c => c.info)), [
    { delayInMinutes: 0.5, periodInMinutes: 0.5 },
    { delayInMinutes: 1, periodInMinutes: 1 },
  ]);

  // 7b. 3s-debounced connect() nudge on tabs.onActivated & windows.onFocusChanged + handoffState re-sync on welcome
  const h = await bootSwHarness();
  h.sendHostMessage({ type: 'welcome', hostSessionId: 'sess-rec' });
  await flush();
  assert.equal(h.getConnectCount(), 1);

  // Set active handoffState with Privacy Curtain on tab 101
  const hs = await h.rpc('DSH.handoffState', {
    handoffId: 'hoff-persist-1',
    revision: 4,
    state: 'paused',
    privacyCurtain: true,
    reason: 'captcha',
    summary: 'Solve verification',
    tabId: 101,
  }, undefined, 'sess-rec');
  assert.equal(hs.privacyCurtain, true);

  // Simulate transient host restart (passive disconnect!)
  h.disconnectPort();
  await flush();

  // Active handoffState MUST NOT be blanked on transient disconnect!
  const midHandoff = await h.uiSend({ type: 'handoff-get' }, h.panelSender);
  assert.equal(midHandoff.handoff.active, true, 'Transient disconnect must NOT blank active handoffState');
  assert.equal(midHandoff.handoff.privacyCurtain, true);
  assert.equal(midHandoff.handoff.handoffId, 'hoff-persist-1');

  // Nudge reconnect via tabs.onActivated (port is currently null!)
  h.advanceNow(3500);
  h.fireTabActivated({ tabId: 102, windowId: 1 });
  assert.equal(h.getConnectCount(), 2, 'tabs.onActivated must nudge connect() when disconnected');

  // Disconnect again and test 3s debounce (immediate window focus & tab switch within <3s must NOT reconnect)
  h.disconnectPort();
  h.advanceNow(1000);
  h.fireTabActivated({ tabId: 101, windowId: 1 });
  h.fireWindowFocusChanged(1);
  assert.equal(h.getConnectCount(), 2, 'Reconnect nudge must be debounced within 3000ms');

  // Advance past 3s -> windows.onFocusChanged(-1) ignored, windows.onFocusChanged(1) nudges connect()!
  h.advanceNow(2500);
  h.fireWindowFocusChanged(-1);
  assert.equal(h.getConnectCount(), 2, 'WINDOW_ID_NONE (-1) must not trigger reconnect');
  h.fireWindowFocusChanged(1);
  assert.equal(h.getConnectCount(), 3, 'windows.onFocusChanged(1) after >=3s must nudge connect()');

  // Host sends welcome handshake -> active handoffState is re-synced to BOTH UI & host!
  const bBefore = h.runtimeBroadcasts.length;
  const pBefore = h.portSent.length;
  h.sendHostMessage({ type: 'welcome', hostSessionId: 'sess-rec-2' });
  await flush();
  await flush();
  const resyncBroadcast = h.runtimeBroadcasts.slice(bBefore).find(m => m.type === 'handoff-state-changed' && m.resynced === true);
  assert.ok(resyncBroadcast, 'welcome handshake must broadcast resynced handoff-state-changed to UI');
  assert.equal(resyncBroadcast.handoff.handoffId, 'hoff-persist-1');
  assert.equal(resyncBroadcast.handoff.privacyCurtain, true);
  const resyncHostEv = h.portSent.slice(pBefore).find(m => m.method === 'DSH.handoffState' && m.params?.resynced === true);
  assert.ok(resyncHostEv, 'welcome handshake must re-sync active handoffState to restarted host');
  assert.equal(resyncHostEv.params.handoffId, 'hoff-persist-1');

  // Explicit userStop STILL clears handoffState immediately!
  await h.uiSend({ type: 'stop' }, h.panelSender);
  const afterStop = await h.uiSend({ type: 'handoff-get' }, h.panelSender);
  assert.equal(afterStop.handoff.active, false);
  assert.equal(afterStop.handoff.privacyCurtain, false);

  // When allowed === false (paused), tab/window nudges MUST NOT call connect()!
  await h.uiSend({ type: 'allow', value: false }, h.panelSender);
  h.advanceNow(5000);
  const beforePausedCount = h.getConnectCount();
  h.fireTabActivated({ tabId: 101, windowId: 1 });
  h.fireWindowFocusChanged(1);
  assert.equal(h.getConnectCount(), beforePausedCount, 'Must not nudge connect() when allowed === false');

  checks.push('mv3_fast_reconnect_alarm_debounce_and_welcome_handoff_resync');
}

// ============================================================================
// 8. Deliverable 4: Rich Sanitized Diagnostics Waterfall (includeDetails: true,
//    <=8 XHR/Fetch failed/slow entries, <=6 console errors <=140 chars,
//    zero headers/cookies/bodies/queries/tokens, suppressed under Privacy Curtain)
// ============================================================================
{
  const h = await bootSwHarness();
  h.sendHostMessage({ type: 'welcome', hostSessionId: 'sess-diag' });
  await flush();

  const req = await h.rpc('DSH.requestTabBorrow', { taskId: 'task-wf', tabs: [{ tabId: 101, access: 'read_write' }] }, undefined, 'sess-diag');
  await h.uiSend({ type: 'tab-borrow-approve', requestId: req.requestId, tabIds: [101] }, h.panelSender);
  const { sessionId } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-diag');
  await h.rpc('Page.getFrameTree', {}, sessionId, 'sess-diag');

  // Emit 10 XHR/Fetch events (8 failures >=400, 1 loadingFailed, 1 slow 200 OK = 10 total -> capped at latest 8!)
  for (let i = 1; i <= 8; i++) {
    const rid = `req-err-${i}`;
    h.fireDebuggerEvent({ tabId: 101 }, 'Network.requestWillBeSent', {
      requestId: rid,
      frameId: 'frame-101',
      type: i % 2 === 0 ? 'XHR' : 'Fetch',
      timestamp: 100 + i,
      request: {
        method: i % 2 === 0 ? 'POST' : 'GET',
        url: `https://api.example.test/v1/users/507f1f77bcf86cd799439011/tokens/secretTok_${i}/items/${i}?api_key=SECRET_Q_${i}&token=eyJhbGciOiJIUzI1NiJ9.payload.sig`,
        headers: { Authorization: `Bearer SECRET_HDR_${i}`, Cookie: `sid=SECRET_COOKIE_${i}` },
        postData: `{"password":"SECRET_BODY_${i}"}`,
      },
    });
    h.fireDebuggerEvent({ tabId: 101 }, 'Network.responseReceived', {
      requestId: rid,
      frameId: 'frame-101',
      type: i % 2 === 0 ? 'XHR' : 'Fetch',
      timestamp: 100 + i + 0.35,
      response: {
        status: i % 2 === 0 ? 500 : 403,
        statusText: i % 2 === 0 ? 'Internal Server Error' : 'Forbidden',
        url: `https://api.example.test/v1/users/507f1f77bcf86cd799439011/tokens/secretTok_${i}/items/${i}?api_key=SECRET_Q_${i}`,
        headers: { 'Set-Cookie': `session=SECRET_SET_COOKIE_${i}` },
      },
    });
  }
  // 9th: loadingFailed XHR
  h.fireDebuggerEvent({ tabId: 101 }, 'Network.requestWillBeSent', {
    requestId: 'req-fail-9',
    frameId: 'frame-101',
    type: 'XHR',
    timestamp: 200.0,
    request: {
      method: 'PUT',
      url: 'https://api.example.test/v1/upload/eyJhbGciOiJIUzI1NiJ9.aaa.bbb?sig=SECRET_SIG_9',
      headers: { Authorization: 'Bearer SECRET_HDR_9' },
    },
  });
  h.fireDebuggerEvent({ tabId: 101 }, 'Network.loadingFailed', {
    requestId: 'req-fail-9',
    frameId: 'frame-101',
    type: 'XHR',
    timestamp: 200.42,
    errorText: 'net::ERR_CONNECTION_REFUSED token=SECRET_ERR_TOK',
  });
  // 10th: slow 200 OK Fetch (2450ms) -> appears in waterfall details, does NOT pollute aggregate error buckets!
  h.fireDebuggerEvent({ tabId: 101 }, 'Network.requestWillBeSent', {
    requestId: 'req-slow-10',
    frameId: 'frame-101',
    type: 'Fetch',
    timestamp: 300.0,
    request: {
      method: 'GET',
      url: 'https://api.example.test/v1/reports/summary?session_id=SECRET_SLOW_QS',
    },
  });
  h.fireDebuggerEvent({ tabId: 101 }, 'Network.responseReceived', {
    requestId: 'req-slow-10',
    frameId: 'frame-101',
    type: 'Fetch',
    timestamp: 300.1,
    response: { status: 200, statusText: 'OK', url: 'https://api.example.test/v1/reports/summary?session_id=SECRET_SLOW_QS' },
  });
  h.fireDebuggerEvent({ tabId: 101 }, 'Network.loadingFinished', {
    requestId: 'req-slow-10',
    timestamp: 302.45,
  });

  // Emit 8 console errors (long + secrets + stack frames) -> capped at latest 6, <=140 chars!
  for (let i = 1; i <= 8; i++) {
    h.fireDebuggerEvent({ tabId: 101 }, 'Runtime.exceptionThrown', {
      exceptionDetails: {
        text: `TypeError #${i}: failed for alice@corp.test Bearer SECRET_CON_BEARER_${i} password=MySecret${i} ` +
          `${'x'.repeat(180)}\n    at secretStackFrame (https://api.example.test/app.js?token=SECRET_STACK_Q:12:4)`,
        exception: { className: 'TypeError' },
      },
    });
  }
  // Warning should appear in aggregate console but NOT displace consoleErrors detail list
  h.fireDebuggerEvent({ tabId: 101 }, 'Runtime.consoleAPICalled', {
    type: 'warning',
    args: [{ value: 'Deprecation warning only' }],
  });

  // 8a. Default DSH.diagnosticsSummary (no includeDetails) -> strictly aggregate-only, zero details, zero 200 OK bucket!
  const agg = await h.rpc('DSH.diagnosticsSummary', {}, sessionId, 'sess-diag');
  assert.equal(agg.details, undefined, 'Default DSH.diagnosticsSummary must omit details');
  assert.equal(agg.network.some(n => n.status === 200), false, 'Slow 200 OK must NOT pollute aggregate error network buckets');
  assert.equal(JSON.stringify(agg).includes('api.example.test'), false, 'Default summary must have zero hostnames/paths');

  // 8b. DSH.diagnosticsSummary({ includeDetails: true }) -> rich sanitized waterfall!
  const detailed = await h.rpc('DSH.diagnosticsSummary', { includeDetails: true }, sessionId, 'sess-diag');
  assert.ok(detailed.details, 'includeDetails: true must attach details');
  assert.equal(detailed.details.networkErrors.length, 8, 'Must cap network waterfall at 8 entries');
  assert.equal(detailed.details.consoleErrors.length, 6, 'Must cap console errors at 6 entries');

  for (const ne of detailed.details.networkErrors) {
    assert.deepEqual(Object.keys(ne).sort(), ['durationMs', 'errorText', 'method', 'originPath', 'status']);
    assert.equal(ne.originPath.includes('?'), false, 'Query strings must be stripped');
    assert.equal(ne.originPath.includes('#'), false, 'Fragments must be stripped');
  }
  const fail9 = detailed.details.networkErrors.find(e => e.method === 'PUT' && e.status === 0);
  assert.ok(fail9, 'loadingFailed XHR entry must appear in waterfall');
  assert.equal(fail9.originPath, 'https://api.example.test/v1/upload/[redacted]');
  assert.equal(fail9.durationMs, 420);
  assert.ok(fail9.errorText.includes('net::ERR_CONNECTION_REFUSED'));

  const slow10 = detailed.details.networkErrors.find(e => e.status === 200);
  assert.ok(slow10, 'Slow 200 OK Fetch entry must appear in waterfall');
  assert.equal(slow10.method, 'GET');
  assert.equal(slow10.originPath, 'https://api.example.test/v1/reports/summary');
  assert.equal(slow10.durationMs, 2450);

  const err8 = detailed.details.networkErrors.find(e => e.originPath.includes('/items/8'));
  assert.ok(err8, 'Latest failed XHR must be retained');
  assert.equal(err8.originPath, 'https://api.example.test/v1/users/[redacted]/tokens/[redacted]/items/8');
  assert.equal(err8.durationMs, 350);

  for (const ce of detailed.details.consoleErrors) {
    assert.deepEqual(Object.keys(ce).sort(), ['errorKind', 'level', 'message']);
    assert.equal(ce.level, 'error');
    assert.equal(ce.errorKind, 'TypeError');
    assert.ok(ce.message.length <= 140, `Console message must be <= 140 chars (got ${ce.message.length})`);
  }

  // Zero secrets/headers/cookies/bodies/queries/stack frames anywhere in detailed JSON!
  const dump = JSON.stringify(detailed);
  for (const forbidden of [
    'SECRET_Q_', 'SECRET_HDR_', 'SECRET_COOKIE_', 'SECRET_SET_COOKIE_', 'SECRET_BODY_',
    'SECRET_SIG_9', 'SECRET_ERR_TOK', 'SECRET_SLOW_QS', 'SECRET_CON_BEARER_', 'SECRET_STACK_Q',
    'secretTok_', 'eyJhbGciOiJIUzI1NiJ9', '507f1f77bcf86cd799439011', 'alice@corp.test',
    'MySecret', 'secretStackFrame', 'Authorization', 'Set-Cookie',
  ]) {
    assert.equal(dump.includes(forbidden), false, `Diagnostics waterfall must NEVER leak "${forbidden}"`);
  }

  // 8c. Privacy Curtain STRICTLY suppresses details AND stops capture!
  await h.rpc('DSH.handoffState', { handoffId: 'hoff-curt', revision: 1, state: 'paused', privacyCurtain: true, tabId: 101 }, undefined, 'sess-diag');
  const underCurtain = await h.rpc('DSH.diagnosticsSummary', { includeDetails: true }, sessionId, 'sess-diag');
  assert.equal(underCurtain.details, undefined, 'Privacy Curtain must strictly suppress details even with includeDetails: true');

  checks.push('rich_sanitized_diagnostics_waterfall_and_privacy_curtain');
}

console.log(JSON.stringify({ passed: true, suite: 'v7-iter6-w03-extension-l4', checks }));
