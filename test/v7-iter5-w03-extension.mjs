import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const extDir = path.join(repoRoot, 'extension');

const readExt = rel => fs.readFileSync(path.join(extDir, rel), 'utf8');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const manifest = JSON.parse(readExt('manifest.json'));
const enMessages = JSON.parse(readExt('_locales/en/messages.json'));
const zhMessages = JSON.parse(readExt('_locales/zh_CN/messages.json'));
const libraryHtml = readExt('library.html');

const extFiles = [
  'session-store.js',
  'access-policy.js',
  'diagnostics-buffer.js',
  'download-tracker.js',
  'page-operations.js',
  'debug-policy.js',
  'tab-access.js',
  'task-tab-groups.js',
  'browser-tools.js',
  'task-downloads.js',
  'library-requests.js',
  'sw.js',
];
const extSources = Object.fromEntries(extFiles.map(f => [f, readExt(f)]));
const libraryJsSource = readExt('library.js');

// Load library.js exports cleanly
const {
  classifyHostDiagnostics,
  classifyHandoffCard,
  buildHandoffActionMessage,
  createCompanionController,
} = await import(new URL('../extension/library.js', import.meta.url));

// ============================================================================
// 1. Static Security, 7-Permission Manifest & 100% Symmetric Locale Invariants
// ============================================================================
{
  assert.deepEqual(
    manifest.permissions,
    ['debugger', 'nativeMessaging', 'tabs', 'storage', 'tabGroups', 'sidePanel', 'alarms'],
    'manifest.json MUST preserve the required permissions',
  );

  // Zero eval / new Function / innerHTML / placeholder tokens across owned files
  for (const [name, src] of [...Object.entries(extSources), ['library.js', libraryJsSource]]) {
    assert.doesNotMatch(src, /\beval\s*\(/, `${name} must not call eval()`);
    assert.doesNotMatch(src, /\bnew\s+Function\s*\(/, `${name} must not call new Function()`);
    assert.doesNotMatch(src, /\.innerHTML\b/, `${name} must not touch innerHTML`);
    assert.doesNotMatch(src, /\b(?:TODO|TBD|TBA|FIXME|XXX)\b/, `${name} must have zero placeholders`);
  }
  assert.match(
    libraryHtml,
    /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'">/,
    'library.html must keep strict MV3 CSP verbatim',
  );
  assert.doesNotMatch(libraryHtml, /\son[a-z]+\s*=/i, 'library.html must have zero inline event handlers');
  assert.doesNotMatch(libraryHtml, /\sstyle\s*=/i, 'library.html must have zero inline styles');

  // 100% symmetric en / zh_CN locale keys & placeholders
  const enKeys = Object.keys(enMessages).sort();
  const zhKeys = Object.keys(zhMessages).sort();
  assert.deepEqual(enKeys, zhKeys, 'en and zh_CN locale catalogs must have identical key sets');
  for (const key of enKeys) {
    assert.equal(typeof enMessages[key]?.message, 'string');
    assert.ok(enMessages[key].message.trim().length > 0, `en.${key} must be non-empty`);
    assert.equal(typeof zhMessages[key]?.message, 'string');
    assert.ok(zhMessages[key].message.trim().length > 0, `zh_CN.${key} must be non-empty`);
    const enPh = Object.keys(enMessages[key].placeholders || {}).sort();
    const zhPh = Object.keys(zhMessages[key].placeholders || {}).sort();
    assert.deepEqual(enPh, zhPh, `Locale placeholders for ${key} must match between en and zh_CN`);
  }
  for (const reqKey of [
    'handoff_action_pending',
    'workflow_draft_saved',
    'live_enable_btn',
    'cmd_op_reconnect_title',
    'cmd_op_reconnect_desc',
    'cmd_toast_reconnected',
    'cmd_toast_reconnect_waiting',
    'cmd_toast_reconnect_failed',
    'diag_host_forbidden_title',
    'diag_host_forbidden_advice',
  ]) {
    assert.ok(Object.hasOwn(enMessages, reqKey), `Missing en locale key ${reqKey}`);
    assert.ok(Object.hasOwn(zhMessages, reqKey), `Missing zh_CN locale key ${reqKey}`);
  }
}

// ============================================================================
// Helper: Load isolated SW harness (adapted cleanly for headless testing)
// ============================================================================
async function bootSwHarness({
  initialTabs = [],
  onReconnectConnect = null,
  onPortPost = null,
  throwOnPortPost = false,
} = {}) {
  const extId = 'iter5-w03-ext-id';
  const popupUrl = `chrome-extension://${extId}/popup.html`;
  const panelUrl = `chrome-extension://${extId}/library.html`;
  const storageData = {};
  const tabStore = new Map(initialTabs.map(t => [t.id, { ...t }]));
  const portSent = [];
  const runtimeBroadcasts = [];
  const runtimeMsgListeners = [];
  const contextMenuListeners = [];
  let portMessageCb = null;
  let portDisconnectCb = null;
  let nativeConnectCount = 0;
  let currentThrowPost = throwOnPortPost;
  let portClosed = false;

  const makePort = () => {
    portClosed = false;
    return {
      postMessage: msg => {
        if (currentThrowPost || portClosed) throw new Error('Attempting to use a disconnected port object');
        portSent.push(structuredClone(msg));
        if (typeof onPortPost === 'function') {
          onPortPost(msg, {
            deliver: m => portMessageCb?.(m),
            disconnect: errMsg => {
              chrome.runtime.lastError = errMsg ? { message: errMsg } : null;
              portClosed = true;
              portDisconnectCb?.();
              chrome.runtime.lastError = null;
            },
          });
        }
      },
      disconnect: () => { portClosed = true; },
      onMessage: { addListener: fn => { portMessageCb = fn; } },
      onDisconnect: { addListener: fn => { portDisconnectCb = fn; } },
    };
  };

  const chrome = {
    runtime: {
      id: extId,
      lastError: null,
      getManifest: () => ({ ...manifest }),
      getURL: p => `chrome-extension://${extId}/${p}`,
      getContexts: async ({ contextTypes, documentUrls } = {}) => {
        const all = [
          { contextType: 'POPUP', documentId: 'doc-popup', documentUrl: popupUrl, windowId: 1, incognito: false },
          { contextType: 'SIDE_PANEL', documentId: 'doc-panel', documentUrl: panelUrl, windowId: 1, incognito: false },
        ];
        return all.filter(c =>
          (!contextTypes || contextTypes.includes(c.contextType)) &&
          (!documentUrls || documentUrls.includes(c.documentUrl))
        );
      },
      connectNative: () => {
        nativeConnectCount++;
        const p = makePort();
        if (typeof onReconnectConnect === 'function') {
          onReconnectConnect(nativeConnectCount, {
            deliver: msg => portMessageCb?.(msg),
            disconnect: errMsg => {
              chrome.runtime.lastError = errMsg ? { message: errMsg } : null;
              portClosed = true;
              portDisconnectCb?.();
              chrome.runtime.lastError = null;
            },
          });
        }
        return p;
      },
      sendMessage: async msg => { runtimeBroadcasts.push(structuredClone(msg)); },
      onMessage: { addListener: fn => { runtimeMsgListeners.push(fn); } },
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
    },
    storage: {
      local: {
        get: async keys => {
          if (typeof keys === 'string') return { [keys]: storageData[keys] };
          if (Array.isArray(keys)) return Object.fromEntries(keys.map(k => [k, storageData[k]]));
          return { ...storageData };
        },
        set: async obj => { Object.assign(storageData, structuredClone(obj)); },
        remove: async keys => { for (const k of (Array.isArray(keys) ? keys : [keys])) delete storageData[k]; },
      },
      session: {
        get: async () => ({}),
        set: async () => {},
        remove: async () => {},
      },
      onChanged: { addListener: () => {} },
    },
    alarms: {
      create: () => {},
      clear: async () => true,
      onAlarm: { addListener: () => {} },
    },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {},
    },
    i18n: {
      getUILanguage: () => 'en-US',
      getMessage: key => enMessages[key]?.message || '',
    },
    permissions: {
      contains: async ({ permissions } = {}) => Array.isArray(permissions) && permissions.includes('contextMenus'),
      onAdded: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
    },
    notifications: { create: async () => {}, clear: async () => {}, onClicked: { addListener: () => {} } },
    windows: {
      get: async id => ({ id, type: 'normal', incognito: false }),
      getAll: async () => [{ id: 1, type: 'normal', incognito: false, focused: true }],
      getLastFocused: async () => ({ id: 1, type: 'normal', incognito: false }),
      update: async () => {},
      onFocusChanged: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
    },
    sidePanel: { open: async () => {} },
    contextMenus: {
      create: () => {},
      update: () => {},
      onClicked: {
        addListener: fn => { contextMenuListeners.push(fn); },
        hasListener: fn => contextMenuListeners.includes(fn),
      },
    },
    downloads: {
      onCreated: { addListener: () => {} },
      onChanged: { addListener: () => {} },
    },
    tabs: {
      query: async (filter = {}) => [...tabStore.values()].filter(t => {
        if (filter.windowId !== undefined && t.windowId !== filter.windowId) return false;
        if (filter.active !== undefined && t.active !== filter.active) return false;
        return true;
      }).map(t => ({ ...t })),
      get: async id => {
        const t = tabStore.get(id);
        if (!t) throw new Error('No tab ' + id);
        return { ...t };
      },
      update: async (id, patch) => {
        const t = tabStore.get(id);
        if (t) Object.assign(t, patch);
        return t ? { ...t } : {};
      },
      onCreated: { addListener: () => {} },
      onUpdated: { addListener: () => {} },
      onActivated: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
      onDetached: { addListener: () => {} },
      onMoved: { addListener: () => {} },
    },
    tabGroups: {
      get: async () => { throw new Error('none'); },
      update: async () => ({}),
      query: async () => [],
      onRemoved: { addListener: () => {} },
    },
    debugger: {
      getTargets: async () => [...tabStore.values()].map(t => ({
        id: `target-${t.id}`, type: 'page', tabId: t.id, url: t.url, title: t.title,
      })),
      attach: async () => {},
      detach: async () => {},
      sendCommand: async (debuggee, method) => {
        if (method === 'Page.getFrameTree') {
          const t = tabStore.get(debuggee.tabId);
          return { frameTree: { frame: { id: `frame-${debuggee.tabId}`, url: t?.url || 'about:blank' }, childFrames: [] } };
        }
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 77 };
        return { result: { type: 'object', value: {} } };
      },
      onEvent: { addListener: () => {} },
      onDetach: { addListener: () => {} },
    },
  };

  const timers = new Set();
  const trackedSetTimeout = (fn, ms, ...args) => {
    const id = setTimeout((...cbArgs) => {
      timers.delete(id);
      fn(...cbArgs);
    }, ms, ...args);
    timers.add(id);
    return id;
  };
  const trackedClearTimeout = id => {
    timers.delete(id);
    clearTimeout(id);
  };
  const ctx = vm.createContext({
    chrome,
    console,
    Date,
    URL,
    URLSearchParams,
    crypto: { randomUUID, getRandomValues: arr => globalThis.crypto.getRandomValues(arr) },
    navigator: { userAgent: 'Mozilla/5.0 Chrome/134.0.0.0' },
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    importScripts: () => {},
  });
  ctx.globalThis = ctx;
  for (const file of extFiles) {
    vm.runInContext(extSources[file], ctx, { filename: file });
  }
  await sleep(25);

  let rpcId = 1;
  const rpc = async (method, params = {}, sessionId, hostSessionId) => {
    const id = rpcId++;
    const before = portSent.length;
    portMessageCb({
      id,
      method,
      params,
      ...(sessionId ? { sessionId } : {}),
      ...(hostSessionId ? { hostSessionId } : {}),
    });
    const deadline = Date.now() + 2000;
    for (let i = 0; Date.now() < deadline; i++) {
      await new Promise(r => (i < 15 ? setImmediate(r) : setTimeout(r, 10)));
      const reply = portSent.slice(before).find(m => m.id === id);
      if (reply) {
        if (reply.error) {
          const err = new Error(reply.error.message);
          err.code = reply.error.code;
          throw err;
        }
        return reply.result;
      }
    }
    throw new Error(`RPC timeout: ${method}`);
  };

  const uiSend = (message, sender) => new Promise(resolve => {
    for (const fn of runtimeMsgListeners) {
      let done = false;
      const ret = fn(message, sender, res => { done = true; resolve(res); });
      if (ret === true || done) return;
    }
    resolve(undefined);
  });

  return {
    ctx,
    portSent,
    runtimeBroadcasts,
    panelSender: { id: extId, url: panelUrl, documentId: 'doc-panel', frameId: 0 },
    popupSender: { id: extId, url: popupUrl, documentId: 'doc-popup', frameId: 0 },
    deliverFromHost: msg => portMessageCb?.(msg),
    setThrowOnPortPost: v => { currentThrowPost = v; },
    disconnectPort: errMsg => {
      chrome.runtime.lastError = errMsg ? { message: errMsg } : null;
      portClosed = true;
      portDisconnectCb?.();
      chrome.runtime.lastError = null;
    },
    getNativeConnectCount: () => nativeConnectCount,
    triggerContextMenu: async (info, tab) => {
      for (const fn of contextMenuListeners) await fn(info, tab);
    },
    cleanup: () => {
      for (const id of [...timers]) clearTimeout(id);
      timers.clear();
    },
    rpc,
    uiSend,
  };
}

// ============================================================================
// Helper: Minimal DOM parser for library.html controller testing
// ============================================================================
function parseSimpleHtmlDocument(html) {
  const byId = new Map();
  const makeEl = (tag, attrs = {}) => {
    const listeners = new Map();
    const attrMap = new Map();
    const dataset = {};
    const classSet = new Set();
    const el = {
      tagName: tag.toUpperCase(),
      id: '',
      hidden: false,
      disabled: false,
      checked: false,
      value: '',
      type: '',
      dir: '',
      tabIndex: 0,
      textContent: '',
      children: [],
      parentNode: null,
      dataset,
      style: {},
      get className() { return [...classSet].join(' '); },
      set className(v) { classSet.clear(); for (const c of String(v || '').split(/\s+/).filter(Boolean)) classSet.add(c); },
      classList: {
        add: (...cs) => cs.forEach(c => classSet.add(c)),
        remove: (...cs) => cs.forEach(c => classSet.delete(c)),
        toggle: (c, force) => {
          const want = force === undefined ? !classSet.has(c) : Boolean(force);
          if (want) classSet.add(c); else classSet.delete(c);
          return want;
        },
        contains: c => classSet.has(c),
      },
      setAttribute(k, v) {
        attrMap.set(k, String(v));
        if (k === 'id') this.id = String(v);
        else if (k === 'class') this.className = String(v);
        else if (k === 'hidden') this.hidden = true;
        else if (k === 'disabled') this.disabled = true;
        else if (k === 'type') this.type = String(v);
        else if (k === 'value') this.value = String(v);
        else if (k.startsWith('data-')) {
          const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          dataset[camel] = String(v);
        }
      },
      removeAttribute(k) {
        attrMap.delete(k);
        if (k === 'hidden') this.hidden = false;
        else if (k === 'disabled') this.disabled = false;
      },
      getAttribute(k) {
        if (k === 'id') return this.id || null;
        if (k === 'class') return this.className || null;
        return attrMap.has(k) ? attrMap.get(k) : null;
      },
      append(...nodes) {
        for (const n of nodes) {
          if (typeof n === 'string') this.textContent += n;
          else if (n) { n.parentNode = this; this.children.push(n); }
        }
      },
      appendChild(n) { this.append(n); return n; },
      replaceChildren(...nodes) { this.children = []; this.textContent = ''; this.append(...nodes); },
      focus() {},
      scrollIntoView() {},
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      removeEventListener(ev, fn) {
        const list = listeners.get(ev);
        if (list) listeners.set(ev, list.filter(x => x !== fn));
      },
      async dispatch(ev, extra = {}) {
        const eventObj = { isTrusted: true, currentTarget: this, target: this, preventDefault() {}, stopPropagation() {}, ...extra };
        for (const fn of [...(listeners.get(ev) || [])]) {
          const r = fn(eventObj);
          if (r && typeof r.then === 'function') await r;
        }
      },
      querySelectorAll(sel) {
        const out = [];
        const matchOne = (node, s) => {
          if (s.startsWith('#')) return node.id === s.slice(1);
          if (s.startsWith('.')) return node.classList.contains(s.slice(1));
          if (s === 'input[type="radio"]') return node.tagName === 'INPUT' && node.type === 'radio';
          if (s === 'input[name="policy-mode"]') return node.tagName === 'INPUT' && node.getAttribute('name') === 'policy-mode';
          if (s === 'input[data-opt-perm]') return node.tagName === 'INPUT' && node.getAttribute('data-opt-perm') !== null;
          if (s.startsWith('input[data-opt-perm="')) return node.tagName === 'INPUT' && node.getAttribute('data-opt-perm') === s.slice(21, -2);
          if (s === '[data-policy-option]') return node.getAttribute('data-policy-option') !== null;
          if (s === '[data-cmd-mode]') return node.getAttribute('data-cmd-mode') !== null;
          return node.tagName === s.toUpperCase();
        };
        const walk = node => {
          for (const ch of node.children) {
            if (matchOne(ch, sel)) out.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return out;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    };
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    return el;
  };
  const root = makeEl('document');
  const stack = [root];
  const voidTags = new Set(['meta', 'link', 'img', 'input', 'br', 'hr']);
  const tagRe = /<\/?([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g;
  let m;
  while ((m = tagRe.exec(html))) {
    const raw = m[0];
    const tag = m[1].toLowerCase();
    const attrStr = m[2] || '';
    if (raw.startsWith('</')) {
      while (stack.length > 1 && stack[stack.length - 1].tagName !== tag.toUpperCase()) stack.pop();
      if (stack.length > 1) stack.pop();
      continue;
    }
    const attrs = {};
    const attrRe = /([a-zA-Z0-9:-]+)(?:="([^"]*)")?/g;
    let a;
    while ((a = attrRe.exec(attrStr))) attrs[a[1]] = a[2] ?? '';
    const el = makeEl(tag, attrs);
    if (el.id) byId.set(el.id, el);
    stack[stack.length - 1].append(el);
    if (!voidTags.has(tag) && !raw.endsWith('/>')) stack.push(el);
  }
  const docListeners = new Map();
  return {
    title: '',
    documentElement: makeEl('html'),
    activeElement: null,
    getElementById: id => byId.get(id) || null,
    querySelectorAll: sel => root.querySelectorAll(sel),
    querySelector: sel => root.querySelector(sel),
    createElement: tag => makeEl(tag),
    addEventListener(ev, fn) {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    },
    removeEventListener(ev, fn) {
      const list = docListeners.get(ev);
      if (list) docListeners.set(ev, list.filter(x => x !== fn));
    },
    async dispatch(ev, extra = {}) {
      const eventObj = { isTrusted: true, target: this.activeElement || root, preventDefault() {}, stopPropagation() {}, ...extra };
      for (const fn of [...(docListeners.get(ev) || [])]) {
        const r = fn(eventObj);
        if (r && typeof r.then === 'function') await r;
      }
    },
  };
}

// ============================================================================
// 2. [I5-R5 P0-1] SW Handoff Protocol Normalization & Honest Pipe Error +
//    Side Panel Optimistic Pending UX
// ============================================================================
{
  const h = await bootSwHarness({
    initialTabs: [{ id: 101, windowId: 1, active: true, incognito: false, url: 'https://app.example.com/form', title: 'Form' }],
  });
  h.deliverFromHost({ type: 'state', state: 'connected' });
  await sleep(10);

  // Set up an active Class B handoff via host RPC
  await h.rpc('DSH.handoffState', {
    active: true,
    handoffId: 'hoff-i5-1',
    revision: 2,
    state: 'awaiting_confirmation',
    reason: 'HIGH_RISK_FORM_SUBMIT',
    tabId: 101,
  });

  // Side panel confirm_once -> emits source:'sidepanel', op:'approve_once', preserves minted ticketId
  const beforeConfirm = h.portSent.length;
  const confirmRes = await h.uiSend({
    type: 'handoff-action',
    op: 'confirm_once',
    handoffId: 'hoff-i5-1',
    revision: 2,
    ticketFactors: {
      taskId: 't-submit',
      docEpoch: 1,
      targetRecord: 'node-9',
      actionKind: 'form_submit',
      destination: 'https://app.example.com/submit',
      summaryHash: 'sha256:beef',
    },
  }, h.panelSender);
  assert.equal(confirmRes.ok, true);
  assert.equal(confirmRes.action.op, 'approve_once');
  assert.equal(confirmRes.action.source, 'sidepanel');
  assert.ok(typeof confirmRes.ticketId === 'string' && confirmRes.ticketId.length > 0);
  const confirmEvent = h.portSent.slice(beforeConfirm).find(m => m.method === 'DSH.handoffAction');
  assert.ok(confirmEvent, 'Must emit DSH.handoffAction');
  assert.equal(confirmEvent.params.source, 'sidepanel', 'Must normalize source to sidepanel (not side_panel)');
  assert.equal(confirmEvent.params.op, 'approve_once', 'Must normalize confirm_once -> approve_once');
  assert.equal(confirmEvent.params.ticketId, confirmRes.ticketId, 'Must preserve ticketId on DSH.handoffAction');

  // Side panel takeover -> emits source:'sidepanel', op:'pause' (preserving explicit ticketId if supplied)
  const beforeTakeover = h.portSent.length;
  const takeoverRes = await h.uiSend({
    type: 'handoff-action',
    op: 'takeover',
    handoffId: 'hoff-i5-1',
    revision: 2,
    ticketId: 'tkt-preserved-77',
  }, h.panelSender);
  assert.equal(takeoverRes.ok, true);
  const takeoverEvent = h.portSent.slice(beforeTakeover).find(m => m.method === 'DSH.handoffAction');
  assert.equal(takeoverEvent.params.source, 'sidepanel');
  assert.equal(takeoverEvent.params.op, 'pause', 'Must normalize takeover -> pause');
  assert.equal(takeoverEvent.params.ticketId, 'tkt-preserved-77', 'Must preserve incoming ticketId');

  // Popup complete -> emits source:'popup', op:'complete'
  const beforePopup = h.portSent.length;
  const popupRes = await h.uiSend({
    type: 'handoff-action',
    op: 'complete',
    handoffId: 'hoff-i5-1',
    revision: 2,
  }, h.popupSender);
  assert.equal(popupRes.ok, true);
  const popupEvent = h.portSent.slice(beforePopup).find(m => m.method === 'DSH.handoffAction');
  assert.equal(popupEvent.params.source, 'popup');
  assert.equal(popupEvent.params.op, 'complete');

  // Disconnected pipe (hostDiag waiting) -> MUST return { ok: false, error: 'host_disconnected' } (NOT fake ok: true!)
  h.deliverFromHost({ type: 'state', state: 'waiting', stage: 'connect', reason: 'waiting_for_dsh' });
  await sleep(10);
  const disconnRes = await h.uiSend({
    type: 'handoff-action',
    op: 'complete',
    handoffId: 'hoff-i5-1',
    revision: 2,
  }, h.panelSender);
  assert.equal(disconnRes.ok, false, 'Disconnected pipe must NEVER falsely return ok:true');
  assert.equal(disconnRes.error, 'host_disconnected');

  // Broken pipe (port.postMessage throws while connected) -> MUST return { ok: false, error: 'host_disconnected' }
  h.deliverFromHost({ type: 'state', state: 'connected' });
  h.setThrowOnPortPost(true);
  const brokenRes = await h.uiSend({
    type: 'handoff-action',
    op: 'complete',
    handoffId: 'hoff-i5-1',
    revision: 2,
  }, h.panelSender);
  assert.equal(brokenRes.ok, false, 'Broken pipe throw must return ok:false');
  assert.equal(brokenRes.error, 'host_disconnected');
  h.setThrowOnPortPost(false);

  // Side Panel Optimistic Pending UX (no immediate refresh snap-back!)
  const doc = parseSimpleHtmlDocument(libraryHtml);
  let runtimePushListener = null;
  let statusRefreshCount = 0;
  let nextHandoffReply = { ok: true, action: { op: 'approve_once', source: 'sidepanel' } };
  const swState = {
    state: 'working',
    allowed: true,
    userCanceledLock: false,
    version: '0.2.0',
    tabs: [101],
    recording: null,
    policy: { mode: 'balanced', trustedOrigins: {} },
    borrowedTabs: [],
    pendingBorrows: [],
    contextInbox: [],
    downloads: [],
    diagnostics: { network: [], console: [] },
    handoff: {
      active: true,
      handoffId: 'hoff-opt-1',
      revision: 1,
      state: 'awaiting_confirmation',
      privacyCurtain: false,
      reason: 'HIGH_RISK_FORM_SUBMIT',
      summary: 'Submit invoice',
      tabId: 101,
    },
  };
  const mockApi = {
    i18n: {
      getMessage: (key, args) => {
        const entry = enMessages[key];
        if (!entry) return '';
        let msg = entry.message;
        const arr = Array.isArray(args) ? args : (args === undefined ? [] : [args]);
        if (entry.placeholders) {
          for (const [k, def] of Object.entries(entry.placeholders)) {
            const idx = Number(String(def.content).replace('$', '')) - 1;
            msg = msg.replace(new RegExp(`\\$${k}\\$`, 'gi'), arr[idx] ?? '');
          }
        }
        return msg;
      },
    },
    runtime: {
      onMessage: { addListener: fn => { runtimePushListener = fn; } },
      sendMessage: async msg => {
        if (msg.type === 'companion-status') { statusRefreshCount++; return structuredClone(swState); }
        if (msg.type === 'tab-access-status') return { pending: false, allowed: true };
        if (msg.type === 'record-access-status') return { pending: false, allowed: false };
        if (msg.type === 'handoff-action') return structuredClone(nextHandoffReply);
        return { ok: true };
      },
    },
    tabs: {
      get: async id => ({ id, url: 'https://app.example.com/invoice' }),
      query: async () => [{ id: 101, url: 'https://app.example.com/invoice', active: true }],
    },
    permissions: {
      contains: async ({ permissions } = {}) => Array.isArray(permissions) && permissions.includes('contextMenus'),
      onAdded: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
    },
  };
  const controller = createCompanionController({ api: mockApi, doc, win: { navigator: {} }, lang: 'en', windowId: 1 });
  await controller.refresh();
  const countBeforeClick = statusRefreshCount;

  await doc.getElementById('handoff-btn-confirm').dispatch('click');
  // Must stay in optimistic pending state with NO immediate refresh() snap-back!
  assert.equal(statusRefreshCount, countBeforeClick, 'Optimistic handoff click must NOT immediately call refresh()');
  assert.equal(doc.getElementById('handoff-btn-confirm').disabled, true);
  assert.equal(doc.getElementById('handoff-btn-takeover').disabled, true);
  assert.equal(doc.getElementById('live-handoff-body').getAttribute('data-handoff-pending'), 'confirm_once');
  assert.equal(doc.getElementById('live-handoff-body').getAttribute('aria-busy'), 'true');
  assert.equal(doc.getElementById('handoff-result').textContent, enMessages.handoff_action_pending.message);

  // Even if a background refresh returns the same revision, pending state must NOT snap back
  await controller.refresh();
  assert.equal(doc.getElementById('handoff-btn-confirm').disabled, true);
  assert.equal(doc.getElementById('handoff-result').textContent, enMessages.handoff_action_pending.message);

  // Next DSH.handoffState update arrives (handoff-state-changed) -> clears pending cleanly
  swState.handoff = { active: false, handoffId: 'hoff-opt-1', revision: 2, state: 'completed', privacyCurtain: false };
  runtimePushListener({ type: 'handoff-state-changed' });
  await sleep(15);
  assert.equal(doc.getElementById('live-handoff-body').getAttribute('data-handoff-pending'), null);
  assert.equal(doc.getElementById('handoff-btn-confirm').disabled, false);
  assert.equal(doc.getElementById('live-handoff-body').hidden, true);

  // Failure on disconnected pipe clears pending immediately and shows honest error
  swState.handoff = { active: true, handoffId: 'hoff-opt-2', revision: 1, state: 'paused', privacyCurtain: true, reason: 'HIGH_RISK_CAPTCHA', tabId: 101 };
  await controller.refresh();
  nextHandoffReply = { ok: false, error: 'host_disconnected' };
  await doc.getElementById('handoff-btn-complete').dispatch('click');
  assert.equal(doc.getElementById('handoff-btn-complete').disabled, false);
  assert.equal(doc.getElementById('live-handoff-body').getAttribute('data-handoff-pending'), null);
  assert.match(doc.getElementById('handoff-result').textContent, /Disconnected from the client/i);

  // [I5-Z04 Fix 1] Optimistic pending -> STALE_REVISION idle transition clears pending/curtain & transitions silently to idle
  swState.handoff = { active: true, handoffId: 'hoff-opt-3', revision: 1, state: 'awaiting_human', privacyCurtain: true, reason: 'HIGH_RISK_CAPTCHA', tabId: 101 };
  await controller.refresh();
  nextHandoffReply = { ok: true, action: { op: 'complete', source: 'sidepanel' } };
  await doc.getElementById('handoff-btn-complete').dispatch('click');
  assert.equal(doc.getElementById('live-handoff-body').getAttribute('data-handoff-pending'), 'complete');
  assert.equal(doc.getElementById('live-curtain-banner').hidden, false);
  // Host advances handoff to idle rev 2 without delivering push broadcast; next action hits STALE_REVISION
  swState.handoff = { active: false, handoffId: 'hoff-opt-3', revision: 2, state: 'idle', privacyCurtain: false };
  nextHandoffReply = { ok: false, error: 'STALE_REVISION', currentRevision: 2, handoff: structuredClone(swState.handoff) };
  await doc.getElementById('handoff-btn-complete').dispatch('click');
  assert.equal(doc.getElementById('live-handoff-body').getAttribute('data-handoff-pending'), null, 'STALE_REVISION must immediately clear data-handoff-pending');
  assert.equal(doc.getElementById('live-handoff-body').getAttribute('aria-busy'), null, 'STALE_REVISION must clear aria-busy');
  assert.equal(doc.getElementById('handoff-btn-complete').disabled, false, 'STALE_REVISION must re-enable handoff buttons');
  assert.equal(doc.getElementById('live-curtain-banner').hidden, true, 'STALE_REVISION idle reset must hide privacy curtain banner');
  assert.equal(doc.getElementById('live-handoff-idle').hidden, false, 'STALE_REVISION idle reset must show idle state');
  assert.equal(doc.getElementById('live-handoff-body').hidden, true, 'STALE_REVISION idle reset must hide handoff body');
  assert.equal(doc.getElementById('handoff-result').textContent, '', 'STALE_REVISION idle reset must leave zero error/pending text');
  assert.equal(classifyHandoffCard({ active: true, state: 'idle', privacyCurtain: false }).kind, 'idle');

  // Unmapped uppercase handoff error falls back to handoffFailed (never library read-source failed copy)
  swState.handoff = { active: true, handoffId: 'hoff-opt-4', revision: 1, state: 'awaiting_confirmation', privacyCurtain: false, reason: 'HIGH_RISK_FORM_SUBMIT', tabId: 101 };
  await controller.refresh();
  nextHandoffReply = { ok: false, error: 'DISCONNECTED' };
  await doc.getElementById('handoff-btn-confirm').dispatch('click');
  assert.match(doc.getElementById('handoff-result').textContent, /Could not send handoff action/);

  controller.destroy();
  h.cleanup();
}

// ============================================================================
// 3. [I5-R5 P0-2 & P0-3] Recording Draft Confirmation & Honest Context Inbox
// ============================================================================
{
  const h = await bootSwHarness({
    initialTabs: [{ id: 101, windowId: 1, active: true, incognito: false, url: 'https://shop.example.com', title: 'Shop' }],
  });
  h.deliverFromHost({ type: 'state', state: 'connected' });
  await sleep(10);

  // Host pushes DSH.recordingDraftSaved via one-way notification
  h.deliverFromHost({ method: 'DSH.recordingDraftSaved', params: { draftId: 'draft-abc', stepCount: 9 } });
  await sleep(15);
  const broadcast = h.runtimeBroadcasts.find(m => m.type === 'recording-draft-saved');
  assert.ok(broadcast, 'SW must broadcast recording-draft-saved to UI');
  assert.equal(broadcast.draft.draftId, 'draft-abc');
  assert.equal(broadcast.draft.stepCount, 9);
  const stAfterDraft = await h.uiSend({ type: 'companion-status' }, h.panelSender);
  assert.equal(stAfterDraft.lastRecordingDraft?.draftId, 'draft-abc');
  assert.equal(stAfterDraft.lastRecordingDraft?.stepCount, 9);

  // Host pushes DSH.recordingDraftSaved via RPC
  const rpcDraftRes = await h.rpc('DSH.recordingDraftSaved', { draftId: 'draft-rpc-2', stepCount: 4 });
  assert.equal(rpcDraftRes.ok, true);
  assert.equal(rpcDraftRes.draft.draftId, 'draft-rpc-2');
  assert.equal(rpcDraftRes.draft.stepCount, 4);

  // Context Inbox honest disconnected check in SW:
  // Stage a REAL pending item via right-click context menu, then test disconnected & connected send!
  await h.triggerContextMenu(
    { menuItemId: 'dsh-send-context', selectionText: 'Sample untrusted selection' },
    { id: 101, windowId: 1, incognito: false, url: 'https://shop.example.com/item', title: 'Shop Item' },
  );
  await sleep(10);
  const stagedList = await h.uiSend({ type: 'context-inbox-list' }, h.panelSender);
  assert.equal(stagedList.ok, true);
  assert.equal(stagedList.items.length, 1);
  const stagedId = stagedList.items[0].id;

  // Disconnected (hostDiag waiting) -> MUST fail honestly with DSH_DISCONNECTED and PRESERVE item!
  h.deliverFromHost({ type: 'state', state: 'waiting', stage: 'connect', reason: 'waiting_for_dsh' });
  await sleep(10);
  const disconnCtxRes = await h.uiSend({ type: 'context-inbox-send', id: stagedId }, h.panelSender);
  assert.equal(disconnCtxRes.ok, false, 'Disconnected context-inbox-send must return ok:false');
  assert.equal(disconnCtxRes.error, 'DSH_DISCONNECTED');
  const stillStaged = await h.uiSend({ type: 'context-inbox-list' }, h.panelSender);
  assert.equal(stillStaged.items.length, 1, 'Pending context item MUST be preserved when disconnected');

  // Broken pipe (postMessage throws while connected) -> MUST fail honestly and PRESERVE item!
  h.deliverFromHost({ type: 'state', state: 'connected' });
  h.setThrowOnPortPost(true);
  const brokenCtxRes = await h.uiSend({ type: 'context-inbox-send', id: stagedId }, h.panelSender);
  assert.equal(brokenCtxRes.ok, false);
  assert.equal(brokenCtxRes.error, 'DSH_DISCONNECTED');
  h.setThrowOnPortPost(false);
  const stillStagedAfterThrow = await h.uiSend({ type: 'context-inbox-list' }, h.panelSender);
  assert.equal(stillStagedAfterThrow.items.length, 1, 'Pending context item MUST be preserved on broken pipe');

  // Connected live pipe -> succeeds, emits DSH.userSharedContext, removes pending item!
  const beforeCtxEmit = h.portSent.length;
  const okCtxRes = await h.uiSend({ type: 'context-inbox-send', id: stagedId }, h.panelSender);
  assert.equal(okCtxRes.ok, true);
  const ctxEvent = h.portSent.slice(beforeCtxEmit).find(m => m.method === 'DSH.userSharedContext');
  assert.ok(ctxEvent && ctxEvent.params.untrustedPageText === true);
  const afterSentList = await h.uiSend({ type: 'context-inbox-list' }, h.panelSender);
  assert.equal(afterSentList.items.length, 0);

  // Verify Side Panel UI renders localized draft banner & honest context-inbox error
  const doc = parseSimpleHtmlDocument(libraryHtml);
  let pushCb = null;
  let ctxSendReply = { ok: false, error: 'DSH_DISCONNECTED' };
  const panelState = {
    state: 'connected',
    allowed: true,
    userCanceledLock: false,
    version: '0.2.0',
    tabs: [101],
    recording: null,
    lastRecordingDraft: null,
    policy: { mode: 'balanced', trustedOrigins: {} },
    borrowedTabs: [],
    pendingBorrows: [],
    downloads: [],
    diagnostics: { network: [], console: [] },
    handoff: { active: false },
    contextInbox: [{
      id: 'ctx-ui-9',
      tabId: 101,
      origin: 'https://shop.example.com',
      title: 'Shop Item',
      url: 'https://shop.example.com/item',
      text: 'Preview text',
      hasSelection: true,
      truncated: false,
      untrustedPageText: true,
    }],
  };
  const mockApi = {
    i18n: {
      getMessage: (key, args) => {
        const entry = enMessages[key];
        if (!entry) return '';
        let msg = entry.message;
        const arr = Array.isArray(args) ? args : (args === undefined ? [] : [args]);
        if (entry.placeholders) {
          for (const [k, def] of Object.entries(entry.placeholders)) {
            const idx = Number(String(def.content).replace('$', '')) - 1;
            msg = msg.replace(new RegExp(`\\$${k}\\$`, 'gi'), arr[idx] ?? '');
          }
        }
        return msg;
      },
    },
    runtime: {
      onMessage: { addListener: fn => { pushCb = fn; } },
      sendMessage: async msg => {
        if (msg.type === 'companion-status') return structuredClone(panelState);
        if (msg.type === 'tab-access-status') return { pending: false, allowed: true };
        if (msg.type === 'record-access-status') return { pending: false, allowed: false };
        if (msg.type === 'context-inbox-send') return structuredClone(ctxSendReply);
        return { ok: true };
      },
    },
    tabs: { get: async id => ({ id, url: 'https://shop.example.com' }), query: async () => [] },
    permissions: {
      contains: async ({ permissions }) => permissions.includes('contextMenus'),
      onAdded: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
    },
  };
  const ctrl = createCompanionController({ api: mockApi, doc, win: { navigator: {} }, lang: 'en', windowId: 1 });
  await ctrl.refresh();

  // Trigger recording-draft-saved push -> localized "Draft saved (7 steps) — review in the client"
  panelState.lastRecordingDraft = { draftId: 'draft-7', stepCount: 7, savedAt: Date.now() };
  pushCb({ type: 'recording-draft-saved', draft: panelState.lastRecordingDraft });
  await sleep(15);
  const banner = doc.getElementById('workflow-draft-banner');
  assert.equal(banner.hidden, false);
  assert.equal(banner.textContent, 'Draft saved (7 steps) — review in the client');
  assert.equal(banner.getAttribute('data-draft-id'), 'draft-7');
  assert.equal(doc.getElementById('cmd-action-toast').textContent, 'Draft saved (7 steps) — review in the client');

  // Context Inbox click while host disconnected -> honest failure, NOT fake green toast, item preserved!
  const sendBtn = doc.getElementById('live-context-list').querySelector('.btn-primary');
  await sendBtn.dispatch('click');
  const ctxFeedback = doc.getElementById('live-context-feedback').textContent;
  assert.match(ctxFeedback, /not connected|reconnect/i, 'Context inbox failure must show honest disconnected message');
  assert.doesNotMatch(ctxFeedback, /Sent previewed content/i, 'Must NEVER show fake green sent message on failure');
  assert.equal(doc.getElementById('live-context-list').children.length, 1, 'Pending item must stay in inbox on failure');
  assert.equal(sendBtn.disabled, false);

  ctrl.destroy();
  h.cleanup();
}

// ============================================================================
// 4. [I5-R5 P1-5] host_forbidden Split, Tab-1/Ctrl+K Reconnect & Real Workflows
// ============================================================================
{
  // 4a. host_forbidden must split cleanly out of access_denied_elevation
  for (const reason of ['host_forbidden', 'wrong_manifest', 'manifest_mismatch', 'invalid_manifest']) {
    for (const lang of ['zh', 'en']) {
      const diag = classifyHostDiagnostics({ state: 'off', allowed: true, hostDiag: { stage: 'connect', reason } }, lang);
      assert.equal(diag.category, 'host_forbidden', `${reason} (${lang}) must classify as host_forbidden`);
      assert.match(diag.advice, /\/wincu doctor/i, `host_forbidden (${lang}) advice must mention /wincu doctor`);
      assert.doesNotMatch(diag.advice + diag.detail, /管理员|Administrator/i, 'host_forbidden must NOT mislead with admin-elevation restart');
    }
  }
  const forbiddenErrDiag = classifyHostDiagnostics({ state: 'off', allowed: true, error: 'Access to the specified native messaging host is forbidden.' }, 'en');
  assert.equal(forbiddenErrDiag.category, 'host_forbidden');

  // Real access_denied / EACCES / Win32=5 remains access_denied_elevation
  const realAccessDenied = classifyHostDiagnostics({
    state: 'waiting', allowed: true, hostDiag: { stage: 'connect', reason: 'access_denied', errorCode: 'EACCES', win32Error: 5 },
  }, 'en');
  assert.equal(realAccessDenied.category, 'access_denied_elevation');

  // 4b. SW reconnect-now waits up to 800ms for real handshake and reports real result
  const hReconOk = await bootSwHarness({
    onPortPost: (msg, ctrl) => {
      if (msg?.type === 'reconnect-now') {
        setTimeout(() => ctrl.deliver({ type: 'state', state: 'connected' }), 35);
      }
    },
  });
  hReconOk.deliverFromHost({ type: 'state', state: 'waiting', stage: 'connect', reason: 'waiting_for_dsh' });
  await sleep(10);
  const t0 = Date.now();
  const reconOkRes = await hReconOk.uiSend({ type: 'reconnect-now' }, hReconOk.panelSender);
  const elapsedOk = Date.now() - t0;
  assert.equal(reconOkRes.ok, true);
  assert.equal(reconOkRes.connected, true);
  assert.equal(reconOkRes.state, 'connected');
  assert.ok(elapsedOk >= 25 && elapsedOk < 750, `Expected early handshake settle (~35ms), got ${elapsedOk}ms`);

  // SW reconnect-now settles early on host_forbidden diagnostic with ok:false, connected:false
  const hReconFail = await bootSwHarness({
    onReconnectConnect: (count, ctrl) => {
      if (count >= 2) {
        setTimeout(() => ctrl.disconnect('Access to the specified native messaging host is forbidden.'), 25);
      }
    },
  });
  hReconFail.disconnectPort('Access to the specified native messaging host is forbidden.');
  const reconFailRes = await hReconFail.uiSend({ type: 'reconnect-now' }, hReconFail.panelSender);
  assert.equal(reconFailRes.ok, false);
  assert.equal(reconFailRes.connected, false);
  assert.equal(reconFailRes.hostDiag?.reason, 'host_forbidden');

  // 4c. SW accepts host-pushed read-only workflows & recipes metadata
  await hReconOk.rpc('DSH.workflowsCatalog', {
    workflows: [
      { id: 'wf-expense', title: 'Monthly Expense Export', origin: 'https://erp.example.com', description: 'Export approved receipts', prompt: 'Run Monthly Expense Export' },
    ],
    recipes: [
      { id: 'rcp-crm', name: 'CRM Lead Digest', origin: 'https://crm.example.com', summary: 'Read new leads table' },
    ],
  });
  const stWithWf = await hReconOk.uiSend({ type: 'companion-status' }, hReconOk.panelSender);
  assert.equal(stWithWf.workflows.length, 1);
  assert.equal(stWithWf.workflows[0].id, 'wf-expense');
  assert.equal(stWithWf.recipes.length, 1);
  assert.equal(stWithWf.recipes[0].id, 'rcp-crm');

  // 4d. Side Panel Tab 1 Reconnect/Enable button, Ctrl+K cmd-reconnect, real toast, and @ Workflows list
  const doc = parseSimpleHtmlDocument(libraryHtml);
  const sentMsgs = [];
  let swUiState = {
    state: 'off',
    allowed: true,
    userCanceledLock: false,
    version: '0.2.0',
    tabs: [],
    recording: null,
    hostDiag: { state: 'off', stage: 'connect', reason: 'host_forbidden' },
    policy: { mode: 'balanced', trustedOrigins: {} },
    borrowedTabs: [],
    pendingBorrows: [],
    contextInbox: [],
    downloads: [],
    diagnostics: { network: [], console: [] },
    handoff: { active: false },
    workflows: stWithWf.workflows,
    recipes: stWithWf.recipes,
  };
  let reconnectResult = { ...swUiState, ok: false, connected: false };
  const mockApi = {
    i18n: {
      getMessage: (key, args) => {
        const entry = enMessages[key];
        if (!entry) return '';
        let msg = entry.message;
        const arr = Array.isArray(args) ? args : (args === undefined ? [] : [args]);
        if (entry.placeholders) {
          for (const [k, def] of Object.entries(entry.placeholders)) {
            const idx = Number(String(def.content).replace('$', '')) - 1;
            msg = msg.replace(new RegExp(`\\$${k}\\$`, 'gi'), arr[idx] ?? '');
          }
        }
        return msg;
      },
    },
    runtime: {
      onMessage: { addListener: () => {} },
      sendMessage: async msg => {
        sentMsgs.push(msg);
        if (msg.type === 'companion-status') return structuredClone(swUiState);
        if (msg.type === 'tab-access-status') return { pending: false, allowed: false };
        if (msg.type === 'record-access-status') return { pending: false, allowed: false };
        if (msg.type === 'reconnect-now') {
          swUiState = { ...swUiState, state: reconnectResult.state, hostDiag: reconnectResult.hostDiag };
          return structuredClone(reconnectResult);
        }
        if (msg.type === 'allow') {
          swUiState.allowed = Boolean(msg.value);
          swUiState.state = msg.value ? 'connected' : 'paused';
          return structuredClone(swUiState);
        }
        return { ok: true };
      },
    },
    tabs: { get: async id => ({ id, url: 'https://erp.example.com' }), query: async () => [] },
    permissions: { contains: async () => false, onAdded: { addListener: () => {} }, onRemoved: { addListener: () => {} } },
  };
  const ctrl = createCompanionController({ api: mockApi, doc, win: { navigator: { clipboard: { writeText: async () => {} } } }, lang: 'en', windowId: 1 });
  await ctrl.refresh();

  // Tab 1 reconnect button visible in 'off', reports REAL host_forbidden failure (NOT "Layered diagnostics refreshed")
  const liveReconBtn = doc.getElementById('live-reconnect-btn');
  assert.equal(liveReconBtn.hidden, false);
  await liveReconBtn.dispatch('click');
  const failToast = doc.getElementById('cmd-action-toast').textContent;
  assert.match(failToast, /Reconnect failed:.*connection config mismatch or blocked/i);
  assert.doesNotMatch(failToast, /Layered diagnostics refreshed/i);

  const blocked = { stage: 'connect', reason: 'access_denied', errorCode: 'EACCES' };
  const reconCount = () => sentMsgs.filter(m => m.type === 'reconnect-now').length;
  const beforeDenied = reconCount();
  const liveState = doc.getElementById('live-status-text');
  const diagButton = doc.getElementById('diag-reconnect-btn');
  for (const state of ['waiting', 'off']) {
    Object.assign(swUiState, { state, hostDiag: blocked });
    await ctrl.refresh();
    assert.equal(liveState.textContent, 'Connection denied');
    assert.equal(doc.getElementById('live-task-summary').textContent, realAccessDenied.advice);
    assert.equal(liveReconBtn.hidden, true);
    assert.equal(diagButton.hidden, true);
  }
  swUiState.userCanceledLock = true;
  await ctrl.refresh();
  assert.equal(liveState.textContent, 'Locked');
  assert.equal(liveReconBtn.hidden, true);
  swUiState.userCanceledLock = false;
  swUiState.recording = { origin: 'https://portal.example.com' };
  await ctrl.refresh();
  assert.equal(liveState.textContent, 'Demo recording (REC)');
  assert.equal(liveReconBtn.hidden, true);
  swUiState.recording = null;
  swUiState.hostDiag = { stage: 'connect', reason: 'waiting_for_dsh' };
  await ctrl.refresh();
  assert.equal(liveReconBtn.hidden, false);
  assert.equal(diagButton.hidden, false);
  assert.equal(reconCount(), beforeDenied);
  swUiState.hostDiag = blocked;
  swUiState.state = 'connected';
  await ctrl.refresh();
  assert.equal(liveState.textContent, 'Connected');
  assert.equal(doc.getElementById('diag-category-badge').textContent, 'Connected');
  assert.equal(classifyHostDiagnostics({ state: 'waiting', hostDiag: { reason: 'secret_unreadable', errorCode: 'EACCES' } }).category, 'config_or_secret_unreadable');

  // Tab 1 button shows "Enable & connect" when paused
  swUiState.allowed = false;
  swUiState.state = 'paused';
  await ctrl.refresh();
  assert.equal(liveReconBtn.hidden, false);
  assert.equal(liveReconBtn.textContent, enMessages.live_enable_btn.message);

  // Clicking Enable & connect turns on allow and reports real connection!
  await liveReconBtn.dispatch('click');
  assert.ok(sentMsgs.some(m => m.type === 'allow' && m.value === true));
  assert.equal(doc.getElementById('cmd-action-toast').textContent, enMessages.cmd_toast_reconnected.message);
  assert.equal(liveReconBtn.hidden, true, 'Tab 1 reconnect button must hide once connected');

  // Ctrl+K includes cmd-reconnect AND @ Workflows lists host-pushed workflows & recipes!
  ctrl.openCommandPalette('>');
  const cmdInput = doc.getElementById('cmd-palette-input');
  cmdInput.value = '> reconnect';
  await cmdInput.dispatch('input');
  const reconItems = doc.getElementById('cmd-palette-list').children;
  assert.ok(reconItems.some(li => li.getAttribute('data-cmd-id') === 'cmd-reconnect'), 'Ctrl+K must include cmd-reconnect');

  // Ensure '> policy tier' still cleanly ranks the 3 policy items first and never collides with cmd-reconnect
  cmdInput.value = '> policy tier';
  await cmdInput.dispatch('input');
  const policyIds = doc.getElementById('cmd-palette-list').children.map(li => li.getAttribute('data-cmd-id'));
  assert.deepEqual(policyIds.slice(0, 3), ['cmd-policy-strict', 'cmd-policy-balanced', 'cmd-policy-trusted']);
  assert.equal(policyIds.includes('cmd-reconnect'), false);

  // '@' mode surfaces host-pushed real saved workflows & recipes
  cmdInput.value = '@ Monthly Expense';
  await cmdInput.dispatch('input');
  const wfIds = doc.getElementById('cmd-palette-list').children.map(li => li.getAttribute('data-cmd-id'));
  assert.ok(wfIds.includes('cmd-wf-dyn-wf-expense'), '@ Workflows must list host-pushed saved workflows');

  ctrl.closeCommandPalette();
  ctrl.destroy();
  hReconOk.cleanup();
  hReconFail.cleanup();
}

// ============================================================================
// 5. [I5-R2 #2, #4, #7 & I5-R1 #3 & I5-R3 M2/M5]
//    SMS Click Guard + Allowlisted page-operations.js + debug-policy.js
// ============================================================================
{
  const modCtx = vm.createContext({
    console,
    Date,
    URL,
    URLSearchParams,
    crypto: { randomUUID, getRandomValues: arr => globalThis.crypto.getRandomValues(arr) },
  });
  modCtx.globalThis = modCtx;
  vm.runInContext(extSources['access-policy.js'], modCtx, { filename: 'access-policy.js' });
  vm.runInContext(extSources['page-operations.js'], modCtx, { filename: 'page-operations.js' });
  vm.runInContext(extSources['debug-policy.js'], modCtx, { filename: 'debug-policy.js' });

  const accessPolicy = modCtx.dshAccessPolicy;
  const pageOps = modCtx.dshPageOperations;
  const debugPolicy = modCtx.dshDebugPolicy;

  // 5a. SMS verification code click guard (Class A)
  for (const label of [
    '获取验证码',
    '获取短信验证码',
    '发送验证码',
    '发送短信验证码',
    '获取动态码',
    '发送动态码',
    'Send verification code',
    'Send SMS code',
    'Get code',
    'Get SMS verification code',
    'Resend SMS verification code',
    'Request SMS verification code',
    'Get OTP',
    'Send OTP',
    'Resend OTP',
    'Request OTP',
  ]) {
    const verdict = accessPolicy.classifyActionRisk({ actionKind: 'click', name: label, origin: 'https://login.example.com' });
    assert.equal(verdict.riskClass, 'A', `SMS button "${label}" must be Class A`);
    assert.equal(verdict.forceHumanTakeover, true);
    assert.equal(verdict.category, 'sms_verification_trigger');
    assert.equal(verdict.reason, 'HIGH_RISK_SMS_VERIFICATION_CODE');

    // Also verify debug-policy blocks mousePressed click on SMS button
    await assert.rejects(
      () => debugPolicy.command(
        'Input.dispatchMouseEvent',
        { type: 'mousePressed', x: 50, y: 50, button: 'left', buttons: 1, clickCount: 1 },
        async () => ({}),
        null,
        () => 1,
        { accessPolicy, origin: 'https://login.example.com', targetMeta: { name: label, role: 'button' } },
      ),
      err => err.code === 'HIGH_RISK_CLASS_A' && err.reason === 'HIGH_RISK_SMS_VERIFICATION_CODE',
    );
  }
  // Benign buttons stay safe (no false positive on "Copy code" or "View code")
  for (const benign of ['Copy code', 'View source code', 'Next step', 'Get verification status']) {
    const verdict = accessPolicy.classifyActionRisk({ actionKind: 'click', name: benign, origin: 'https://docs.example.com' });
    assert.equal(verdict.riskClass, 'safe', `Benign button "${benign}" must remain safe`);
  }
  // Side panel classifier treats HIGH_RISK_SMS_VERIFICATION_CODE as Class A (manual only)
  assert.equal(classifyHandoffCard({ active: true, reason: 'HIGH_RISK_SMS_VERIFICATION_CODE' }).kind, 'class_a');
  assert.equal(classifyHandoffCard({ active: true, reason: 'HIGH_RISK_SMS_VERIFICATION_CODE' }).showConfirmOnce, false);

  // 5b. pasteHtml XSS sanitizer + zero innerHTML + debug-policy pre-sanitization & permittedFrame
  const dirtyHtml = [
    '<script>alert("xss1")</script>',
    '<style>body{display:none}</style>',
    '<p onclick="alert(2)" style="color:red">Hello <strong>World</strong><br><img src="x" onerror="alert(3)"></p>',
    '<table><thead><tr><th>Col</th></tr></thead><tbody><tr><td><a href="https://docs.example.com/a" onmouseover="bad()">Safe</a></td></tr></tbody></table>',
    '<a href="javascript:alert(4)">BadJS</a>',
    '<a href="&#106;avascript:alert(5)">EntityJS</a>',
    '<a href="http://insecure.example.com">HttpLink</a>',
    '<svg onload="alert(6)"><circle/></svg>',
    '<iframe src="https://evil.example.com"></iframe>',
  ].join('');
  const cleanRes = pageOps.sanitizePasteHtml(dirtyHtml);
  assert.doesNotMatch(cleanRes.html, /<script/i);
  assert.doesNotMatch(cleanRes.html, /alert\(/i);
  assert.doesNotMatch(cleanRes.html, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(cleanRes.html, /javascript:/i);
  assert.doesNotMatch(cleanRes.html, /http:\/\//i);
  assert.doesNotMatch(cleanRes.html, /<(?:img|svg|iframe|style)\b/i);
  assert.match(cleanRes.html, /<p>Hello <strong>World<\/strong><br><\/p>/);
  assert.match(cleanRes.html, /<table><thead><tr><th>Col<\/th><\/tr><\/thead><tbody><tr><td><a href="https:\/\/docs\.example\.com\/a">Safe<\/a><\/td><\/tr><\/tbody><\/table>/);
  assert.ok(cleanRes.strippedTags >= 5);
  assert.ok(cleanRes.strippedAttrs >= 5);

  // Execute PASTE_HTML directly on a mock contenteditable editor (zero innerHTML, DOM node creation)
  const createdNodes = [];
  const makeDomNode = tag => {
    const attrs = new Map();
    const children = [];
    const n = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      isConnected: true,
      children,
      attrs,
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      appendChild(c) { children.push(c); return c; },
      dispatchEvent() { return true; },
      get textContent() { return children.map(c => c.textContent ?? c.nodeValue ?? '').join(''); },
      set textContent(v) { children.length = 0; children.push({ nodeType: 3, nodeValue: String(v) }); },
    };
    createdNodes.push(n);
    return n;
  };
  const editorDoc = {
    createElement: tag => makeDomNode(tag),
    createTextNode: txt => ({ nodeType: 3, nodeValue: String(txt), textContent: String(txt) }),
    createDocumentFragment: () => {
      const children = [];
      return { nodeType: 11, children, appendChild(c) { children.push(c); return c; } };
    },
    defaultView: {},
  };
  const editorEl = makeDomNode('div');
  editorEl.ownerDocument = editorDoc;
  editorEl.isContentEditable = true;
  editorEl.appendChild = frag => {
    if (frag.nodeType === 11) editorEl.children.push(...frag.children);
    else editorEl.children.push(frag);
    return frag;
  };
  const pasteFn = vm.runInNewContext(`(${pageOps.functions.pasteHtml})`, {
    Event: class Event { constructor(type) { this.type = type; } },
    URL,
    document: editorDoc,
    getComputedStyle: () => ({}),
  });
  const pasteOut = await pasteFn.call(editorEl, dirtyHtml);
  assert.equal(pasteOut.ok, true);
  assert.equal(pasteOut.method, 'dom_nodes');
  assert.doesNotMatch(pasteOut.sanitizedHtml, /<script|onerror|javascript:/i);
  assert.ok(createdNodes.some(n => n.tagName === 'TABLE'));
  assert.ok(createdNodes.some(n => n.tagName === 'A' && n.getAttribute('href') === 'https://docs.example.com/a'));
  assert.ok(!createdNodes.some(n => n.tagName === 'SCRIPT' || n.tagName === 'IMG' || n.tagName === 'SVG'));

  // Through debug-policy.js: raw XSS NEVER crosses CDP into Runtime.callFunctionOn + permittedFrame enforced!
  const pasteCdpCalls = [];
  const pastePolicyRes = await debugPolicy.command(
    'DSH.elementFunction',
    { operation: 'pasteHtml', objectId: 'obj-editor', arguments: [{ value: dirtyHtml }] },
    async (method, params) => {
      pasteCdpCalls.push({ method, params });
      if (params.functionDeclaration === pageOps.functions.verifyFocusTarget) {
        return { result: { type: 'object', value: { ok: true, sensitive: false, inputType: 'contenteditable' } } };
      }
      return { result: { type: 'object', value: { ok: true, handled: true, method: 'paste_event', strippedTags: 0, strippedAttrs: 0 } } };
    },
    null,
    () => 1,
    { accessPolicy, origin: 'https://docs.example.com' },
  );
  const mainPasteCall = pasteCdpCalls.find(c => c.params.functionDeclaration === pageOps.functions.pasteHtml);
  assert.ok(mainPasteCall);
  assert.doesNotMatch(mainPasteCall.params.arguments[0].value, /<script|onerror|javascript:/i, 'Policy must pre-sanitize pasteHtml before CDP dispatch');
  assert.ok(pastePolicyRes.result.value.strippedTags >= 5);

  // pasteHtml rejected on forbidden origin (chrome://settings)
  await assert.rejects(
    () => debugPolicy.command(
      'DSH.elementFunction',
      { operation: 'pasteHtml', objectId: 'obj-editor', arguments: [{ value: '<p>ok</p>' }] },
      async () => ({}),
      null,
      () => 1,
      { accessPolicy, origin: 'chrome://settings' },
    ),
    /unavailable/,
  );

  // 5c. Chinese SaaS Pickers (Arco, Semi, TDesign, Naive UI, AntD/Element Cascader) + selectDatePickerCell
  const makeMockNode = (tag, { classes = [], attrs = {}, text = '', children = [], visible = true } = {}) => {
    const classListSet = new Set(classes);
    const attrObj = { ...attrs };
    const node = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      isConnected: true,
      disabled: false,
      clicked: 0,
      children,
      textContent: text,
      innerText: text,
      classList: { contains: c => classListSet.has(c) },
      getAttribute: k => (Object.hasOwn(attrObj, k) ? attrObj[k] : null),
      hasAttribute: k => Object.hasOwn(attrObj, k),
      getBoundingClientRect: () => (visible ? { x: 10, y: 10, width: 120, height: 32, left: 10, top: 10, right: 130, bottom: 42 } : { x: 0, y: 0, width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 }),
      closest(sel) {
        const parts = sel.split(',').map(s => s.trim());
        if (parts.some(p => p.startsWith('.') && classListSet.has(p.slice(1)))) return this;
        return null;
      },
      matches(sel) {
        return sel.split(',').map(s => s.trim()).some(p => {
          if (p.startsWith('.') && !p.includes(':') && !p.includes(' ')) return classListSet.has(p.slice(1));
          if (p.includes(':not(')) {
            const base = p.split(':not(')[0].trim();
            return base.startsWith('.') && classListSet.has(base.slice(1));
          }
          return false;
        });
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = cur => {
          for (const ch of cur.children || []) {
            if (ch.matches?.(sel)) out.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return out;
      },
      dispatchEvent() { return true; },
      click() { this.clicked++; },
      focus() {},
      scrollIntoView() {},
    };
    return node;
  };

  for (const [kit, triggerCls, popupCls, optionCls, label] of [
    ['Arco', 'arco-select', 'arco-select-popup', 'arco-select-option', '北京研发中心'],
    ['Semi', 'semi-select', 'semi-select-option-list', 'semi-select-option', '上海总部'],
    ['TDesign', 't-select', 't-select__dropdown', 't-select-option', '深圳南山'],
    ['Naive', 'n-select', 'n-base-select-menu', 'n-base-select-option', '杭州西湖'],
    ['AntD Cascader', 'ant-cascader', 'ant-cascader-menus', 'ant-cascader-menu-item', '浙江省'],
    ['Element Cascader', 'el-cascader', 'el-cascader-panel', 'el-cascader-node', '杭州市'],
  ]) {
    const optEl = makeMockNode('div', { classes: [optionCls], text: label });
    const popupEl = makeMockNode('div', { classes: [popupCls], children: [optEl] });
    const triggerEl = makeMockNode('div', { classes: [triggerCls] });
    const rootDoc = { querySelectorAll: sel => (popupEl.matches(sel) ? [popupEl] : []) };
    const comboFn = vm.runInNewContext(`(${pageOps.functions.selectComboboxOption})`, {
      document: rootDoc,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      MouseEvent: class MouseEvent {},
      KeyboardEvent: class KeyboardEvent {},
      setTimeout,
    });
    const res = await comboFn.call(triggerEl, label, 'auto');
    assert.equal(res.ok, true, `${kit} picker must select "${label}"`);
    assert.equal(res.chose, label);
    assert.equal(optEl.clicked, 1);
  }

  // selectDatePickerCell across Arco, Semi, TDesign + disabled cell rejection
  for (const [kit, trigCls, popCls, cellCls, disabledCls] of [
    ['Arco', 'arco-picker', 'arco-picker-popup', 'arco-picker-cell-in-view', 'arco-picker-cell-disabled'],
    ['Semi', 'semi-datepicker', 'semi-datepicker-popover', 'semi-datepicker-day', 'semi-datepicker-day-disabled'],
    ['TDesign', 't-date-picker', 't-date-picker__panel', 't-date-picker__cell', 't-date-picker__cell--disabled'],
  ]) {
    const okCell = makeMockNode('td', { classes: [cellCls], attrs: { title: '2026-12-20' }, text: '20' });
    const disCell = makeMockNode('td', { classes: [cellCls, disabledCls], attrs: { title: '2026-12-21' }, text: '21' });
    const pop = makeMockNode('div', { classes: [popCls], text: '2026年 12月', children: [okCell, disCell] });
    const trig = makeMockNode('div', { classes: [trigCls] });
    const dateFn = vm.runInNewContext(`(${pageOps.functions.selectDatePickerCell})`, {
      document: { querySelectorAll: sel => (pop.matches(sel) ? [pop] : []) },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      MouseEvent: class MouseEvent {},
      setTimeout,
    });
    const okPick = await dateFn.call(trig, '2026-12-20');
    assert.equal(okPick.ok, true, `${kit} date picker must pick enabled date`);
    assert.equal(okPick.date, '2026-12-20');
    assert.equal(okCell.clicked, 1);
    const disPick = await dateFn.call(trig, '2026-12-21');
    assert.equal(disPick.ok, false);
    assert.equal(disPick.reason, 'cell_disabled', `${kit} date picker must reject disabled cell`);
    assert.equal(disCell.clicked, 0);
  }

  // 5d. structuredExcerpt (HTML table + ARIA grid + JSON-LD + OpenGraph + password/sensitive redaction + permittedFrame)
  {
    const mkCell = (tag, text, extra = {}) => ({
      nodeType: 1, tagName: tag.toUpperCase(), innerText: text, textContent: text, hidden: false,
      getAttribute: k => extra.attrs?.[k] ?? null,
      querySelectorAll: () => extra.inputs || [],
      closest: () => null,
    });
    const hdrRow = {
      nodeType: 1, tagName: 'TR', hidden: false,
      cells: [mkCell('th', 'Service'), mkCell('th', 'API Key'), mkCell('th', 'Status')],
      closest: s => (s === 'thead' ? {} : null),
      getAttribute: () => null,
    };
    const dataRow = {
      nodeType: 1, tagName: 'TR', hidden: false,
      cells: [
        mkCell('td', 'Billing'),
        mkCell('td', 'sk-live-secret-1234567890'),
        mkCell('td', 'Active', { inputs: [{ tagName: 'INPUT', type: 'password', value: 'hunter2', getAttribute: k => (k === 'type' ? 'password' : null) }] }),
      ],
      closest: () => null,
      getAttribute: () => null,
    };
    const tableEl = {
      nodeType: 1, tagName: 'TABLE', hidden: false,
      getAttribute: () => null,
      closest: () => null,
      matches: () => true,
      querySelectorAll: s => (s === 'tr' ? [hdrRow, dataRow] : []),
    };
    const metaTitle = { getAttribute: k => ({ property: 'og:title', content: 'Billing Console' }[k] ?? null) };
    const metaUrl = { getAttribute: k => ({ property: 'og:url', content: 'https://console.example.com/billing?token=secret999' }[k] ?? null) };
    const ldScript = { textContent: JSON.stringify({ '@type': 'SoftwareApplication', name: 'Billing Console', url: 'https://console.example.com/app' }) };
    const mockDoc = {
      body: {
        nodeType: 1, tagName: 'BODY',
        ownerDocument: null,
        closest: () => null,
        matches: () => false,
        querySelectorAll: sel => (sel.includes('table') ? [tableEl] : []),
      },
      querySelectorAll: sel => {
        if (sel.includes('meta[')) return [metaTitle, metaUrl];
        if (sel.includes('application/ld+json')) return [ldScript];
        return [];
      },
    };
    mockDoc.body.ownerDocument = mockDoc;
    const excerptFn = vm.runInNewContext(`(${pageOps.functions.structuredExcerpt})`, {
      document: mockDoc,
      URL,
      getComputedStyle: () => ({ display: 'table', visibility: 'visible' }),
    });
    const rawExcerpt = excerptFn.call(mockDoc.body);
    assert.equal(rawExcerpt.ok, true);
    assert.equal(rawExcerpt.untrustedPageText, true);
    assert.equal(rawExcerpt.tables.length, 1);
    assert.equal(rawExcerpt.tables[0].rows[0][0], 'Billing');
    assert.equal(rawExcerpt.tables[0].rows[0][1], '[redacted]', 'Sensitive column must be redacted');
    assert.equal(rawExcerpt.tables[0].rows[0][2], '[redacted]', 'Cell with password input must be redacted');
    assert.doesNotMatch(rawExcerpt.tables[0].tsv, /sk-live-secret|hunter2/);
    assert.equal(rawExcerpt.metadata.openGraph.title, 'Billing Console');
    assert.equal(rawExcerpt.metadata.openGraph.url, 'https://console.example.com/billing', 'OG URL must strip query tokens');
    assert.equal(rawExcerpt.metadata.jsonLd[0].type, 'SoftwareApplication');

    // Enforce permittedFrame via debug-policy DSH.structuredExcerpt
    await assert.rejects(
      () => debugPolicy.command(
        'DSH.structuredExcerpt',
        {},
        async m => (m === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'f1', url: 'chrome://extensions' } } } : {}),
        null,
        () => 1,
        {},
      ),
      /unavailable/,
    );
    const policyExcerpt = await debugPolicy.command(
      'DSH.structuredExcerpt',
      {},
      async m => {
        if (m === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1', url: 'https://console.example.com' } } };
        if (m === 'Page.createIsolatedWorld') return { executionContextId: 12 };
        if (m === 'Runtime.evaluate') return { result: { type: 'object', value: rawExcerpt } };
        return {};
      },
      null,
      () => 1,
      {},
    );
    assert.equal(policyExcerpt.result.value.ok, true);
    assert.equal(policyExcerpt.result.value.tables[0].rows[0][1], '[redacted]');
  }

  // 5e. inspectFormValidation (never calls reportValidity(), skips password values, permittedFrame)
  {
    let reportValidityCalls = 0;
    let checkValidityCalls = 0;
    const emailInput = {
      nodeType: 1, tagName: 'INPUT', type: 'email', required: true, hidden: false,
      value: 'not-an-email',
      validity: { valid: false, typeMismatch: true, valueMissing: false },
      validationMessage: 'Please enter an email address.',
      reportValidity() { reportValidityCalls++; return false; },
      checkValidity() { checkValidityCalls++; return false; },
      matches: s => s === ':invalid',
      getAttribute: k => ({ type: 'email', name: 'email', 'aria-label': 'Work Email', 'aria-invalid': 'true' }[k] ?? null),
      hasAttribute: k => k === 'required',
      closest: () => null,
    };
    const pwInput = {
      nodeType: 1, tagName: 'INPUT', type: 'password', required: true, hidden: false,
      value: 'SuperSecretPw!99',
      validity: { valid: false, tooShort: true, customError: true },
      validationMessage: 'Entered "SuperSecretPw!99" is too short and missing a symbol',
      reportValidity() { reportValidityCalls++; return false; },
      checkValidity() { checkValidityCalls++; return false; },
      matches: s => s === ':invalid',
      getAttribute: k => ({ type: 'password', name: 'password', 'aria-label': 'Password' }[k] ?? null),
      hasAttribute: k => k === 'required',
      closest: () => null,
    };
    const otpErrNode = {
      nodeType: 1, tagName: 'DIV', hidden: false,
      innerText: 'Unrecognized value 842911 — request a new one',
      textContent: 'Unrecognized value 842911 — request a new one',
      getAttribute: () => null,
    };
    const otpInput = {
      nodeType: 1, tagName: 'INPUT', type: 'text', required: true, hidden: false,
      value: '842911',
      validity: { valid: false },
      validationMessage: '',
      reportValidity() { reportValidityCalls++; return false; },
      checkValidity() { checkValidityCalls++; return false; },
      matches: () => false,
      getAttribute: k => ({
        type: 'text',
        name: 'otp',
        autocomplete: 'one-time-code',
        'aria-label': 'SMS Code',
        'aria-invalid': 'true',
        'aria-errormessage': 'otp-err',
      }[k] ?? null),
      hasAttribute: k => k === 'required',
      closest: () => null,
    };
    const formDoc = {
      querySelectorAll: sel => (sel.includes(':invalid') ? [emailInput, pwInput, otpInput] : []),
      getElementById: id => (id === 'otp-err' ? otpErrNode : null),
    };
    const valFn = vm.runInNewContext(`(${pageOps.functions.inspectFormValidation})`, {
      document: formDoc,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    });
    const valOut = valFn.call(null);
    assert.equal(valOut.ok, true);
    assert.equal(valOut.readOnly, true);
    assert.equal(valOut.invalidCount, 3);
    assert.equal(reportValidityCalls, 0, 'inspectFormValidation MUST NEVER call reportValidity()');
    assert.equal(checkValidityCalls, 0, 'inspectFormValidation MUST NEVER call checkValidity()');
    assert.equal(valOut.fields[0].name, 'Work Email');
    assert.deepEqual([...valOut.fields[0].validityFlags], ['typeMismatch']);
    assert.equal(valOut.fields[0].validationMessage, 'Please enter an email address.');
    assert.equal(valOut.fields[1].sensitive, true);
    assert.equal(valOut.fields[1].valueSkipped, true);
    assert.equal(valOut.fields[1].validationMessage, 'tooShort, customError', 'Sensitive field validationMessage must collapse to generic validity-flag summary');
    assert.equal(Object.hasOwn(valOut.fields[1], 'value'), false, 'Must NEVER expose password value');
    assert.equal(valOut.fields[2].sensitive, true);
    assert.equal(valOut.fields[2].valueSkipped, true);
    assert.equal(valOut.fields[2].validationMessage, 'invalid', 'Sensitive field with empty flags must collapse to generic invalid summary');
    assert.equal(valOut.fields[2].errorMessage, 'invalid', 'Sensitive field errorMessage must never echo raw unprefixed OTP');
    assert.doesNotMatch(JSON.stringify(valOut), /SuperSecretPw!99|842911/);

    // Debug-policy sanitizer strips any spoofed .value AND collapses sensitive validationMessage/errorMessage too
    const policyVal = await debugPolicy.command(
      'DSH.inspectFormValidation',
      {},
      async m => {
        if (m === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1', url: 'https://app.example.com/signup' } } };
        if (m === 'Page.createIsolatedWorld') return { executionContextId: 13 };
        if (m === 'Runtime.evaluate') {
          return {
            result: {
              type: 'object',
              value: {
                ...valOut,
                fields: valOut.fields.map(f => ({
                  ...f,
                  value: 'LEAKED',
                  ...(f.sensitive ? { validationMessage: 'Raw SuperSecretPw!99', errorMessage: 'Raw OTP 842911' } : {}),
                })),
              },
            },
          };
        }
        return {};
      },
      null,
      () => 1,
      {},
    );
    assert.equal(policyVal.result.value.fields.every(f => !Object.hasOwn(f, 'value')), true);
    assert.equal(policyVal.result.value.fields[1].validationMessage, 'tooShort, customError');
    assert.equal(policyVal.result.value.fields[1].errorMessage, 'tooShort, customError');
    assert.equal(policyVal.result.value.fields[2].validationMessage, 'invalid');
    assert.equal(policyVal.result.value.fields[2].errorMessage, 'invalid');
    assert.doesNotMatch(JSON.stringify(policyVal.result.value), /SuperSecretPw!99|842911|LEAKED/);
  }

  // 5f. inspectBlockingOverlay (classifies overlay, <=3 privacy-safe dismissCandidates, NEVER Accept All / spoofed aria-label)
  {
    const mkBtn = (label, { tag = 'BUTTON', classes = [], attrs = {}, value = '' } = {}) => ({
      nodeType: 1, tagName: tag, isConnected: true, hidden: false, disabled: false,
      innerText: tag === 'INPUT' ? '' : label,
      textContent: tag === 'INPUT' ? '' : label,
      value,
      className: classes.join(' '),
      getAttribute: k => attrs[k] ?? null,
      matches: sel => classes.some(c => sel.includes('.' + c)),
      closest: () => null,
      getBoundingClientRect: () => ({ x: 400, y: 500, width: 120, height: 36, left: 400, top: 500, right: 520, bottom: 536 }),
    });
    const acceptAllBtn = mkBtn('Accept All');
    const acceptZhBtn = mkBtn('全部接受');
    const spoofedCloseBtn = mkBtn('Accept All Cookies', { classes: ['btn-close'], attrs: { 'aria-label': 'Close' } });
    const spoofedTitleBtn = mkBtn('接受并关闭', { attrs: { title: 'Dismiss' } });
    const acceptAndCloseBtn = mkBtn('Accept & Close');
    const acceptAndCloseLowerBtn = mkBtn('Accept and close');
    const agreeCloseZhBtn = mkBtn('同意并关闭');
    const allowCloseBtn = mkBtn('Allow & Close');
    const consentCloseBtn = mkBtn('Consent & Close');
    const spoofedInputBtn = mkBtn('', { tag: 'INPUT', attrs: { type: 'button', 'aria-label': 'Close', value: 'Accept All' }, value: 'Accept All' });
    const rejectAllBtn = mkBtn('Reject All');
    const closeBtn = mkBtn('×', { classes: ['btn-close'], attrs: { 'aria-label': 'Close' } });
    const laterBtn = mkBtn('Not now');
    const skipBtn = mkBtn('Skip');
    const cookieModal = {
      nodeType: 1, tagName: 'DIV', isConnected: true, hidden: false,
      className: 'cookie-consent-modal',
      innerText: 'We use cookies to personalize content. Manage cookie consent preferences.',
      textContent: 'We use cookies to personalize content.',
      getAttribute: k => ({ role: 'dialog', 'aria-modal': 'true' }[k] ?? null),
      hasAttribute: () => false,
      closest: () => null,
      contains: () => false,
      getBoundingClientRect: () => ({ x: 240, y: 160, width: 800, height: 400, left: 240, top: 160, right: 1040, bottom: 560 }),
      querySelectorAll: () => [
        acceptAllBtn, acceptZhBtn, spoofedCloseBtn, spoofedTitleBtn,
        acceptAndCloseBtn, acceptAndCloseLowerBtn, agreeCloseZhBtn, allowCloseBtn, consentCloseBtn, spoofedInputBtn,
        rejectAllBtn, closeBtn, laterBtn, skipBtn,
      ],
    };
    const ovDoc = {
      body: {}, documentElement: {},
      querySelectorAll: sel => (sel.includes('dialog') ? [cookieModal] : []),
    };
    const ovFn = vm.runInNewContext(`(${pageOps.functions.inspectBlockingOverlay})`, {
      document: ovDoc,
      innerWidth: 1280,
      innerHeight: 720,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', position: 'fixed', zIndex: '1000' }),
    });
    const ovOut = ovFn.call(null);
    assert.equal(ovOut.ok, true);
    assert.equal(ovOut.blocked, true);
    assert.equal(ovOut.overlays[0].kind, 'cookie_consent');
    assert.ok(ovOut.dismissCandidates.length > 0 && ovOut.dismissCandidates.length <= 3, 'Must cap dismissCandidates at 3');
    assert.equal(ovOut.dismissCandidates[0].kind, 'reject_nonessential', 'Reject All must rank first');
    assert.ok(ovOut.dismissCandidates.every(c => !/\b(?:accept|allow|agree|consent)\b|接受|同意|允许/i.test(c.label)), 'Must NEVER include accept/allow/agree/consent candidates');

    // Dedicated dark-pattern-only modal: ZERO dismissCandidates must survive!
    const trapOnlyModal = {
      ...cookieModal,
      querySelectorAll: () => [
        acceptAllBtn, acceptZhBtn, spoofedCloseBtn, spoofedTitleBtn,
        acceptAndCloseBtn, acceptAndCloseLowerBtn, agreeCloseZhBtn, allowCloseBtn, consentCloseBtn, spoofedInputBtn,
      ],
    };
    const trapDoc = {
      body: {}, documentElement: {},
      querySelectorAll: sel => (sel.includes('dialog') ? [trapOnlyModal] : []),
    };
    const trapOut = vm.runInNewContext(`(${pageOps.functions.inspectBlockingOverlay})`, {
      document: trapDoc,
      innerWidth: 1280,
      innerHeight: 720,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', position: 'fixed', zIndex: '1000' }),
    }).call(null);
    assert.equal(trapOut.blocked, true);
    assert.equal(trapOut.dismissCandidates.length, 0, 'Spoofed aria-label="Close" + Accept/Allow/Agree/Consent dark patterns must yield 0 dismissCandidates');

    // Policy-level sanitizer ALSO filters out standalone accept/allow/agree/consent & zh variants
    const policyOv = await debugPolicy.command(
      'DSH.inspectBlockingOverlay',
      {},
      async m => {
        if (m === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1', url: 'https://news.example.com' } } };
        if (m === 'Page.createIsolatedWorld') return { executionContextId: 14 };
        if (m === 'Runtime.evaluate') {
          return {
            result: {
              type: 'object',
              value: {
                ...ovOut,
                dismissCandidates: [
                  { kind: 'dismiss_action', tag: 'button', role: 'button', label: 'Accept All', overlayKind: 'cookie_consent', rect: {}, center: {} },
                  { kind: 'dismiss_action', tag: 'button', role: 'button', label: 'Accept & Close', overlayKind: 'cookie_consent', rect: {}, center: {} },
                  { kind: 'dismiss_action', tag: 'button', role: 'button', label: 'Accept and close', overlayKind: 'cookie_consent', rect: {}, center: {} },
                  { kind: 'dismiss_action', tag: 'button', role: 'button', label: '接受并关闭', overlayKind: 'cookie_consent', rect: {}, center: {} },
                  { kind: 'dismiss_action', tag: 'button', role: 'button', label: '同意并关闭', overlayKind: 'cookie_consent', rect: {}, center: {} },
                  { kind: 'dismiss_action', tag: 'button', role: 'button', label: 'Allow & Close', overlayKind: 'cookie_consent', rect: {}, center: {} },
                  { kind: 'dismiss_action', tag: 'button', role: 'button', label: 'Consent', overlayKind: 'cookie_consent', rect: {}, center: {} },
                  ...ovOut.dismissCandidates,
                ],
              },
            },
          };
        }
        return {};
      },
      null,
      () => 1,
      {},
    );
    assert.equal(policyOv.result.value.dismissCandidates.length, ovOut.dismissCandidates.length);
    assert.ok(policyOv.result.value.dismissCandidates.every(c => !/\b(?:accept|allow|agree|consent)\b|接受|同意|允许/i.test(c.label)));
  }

  // 5g. WebMCP Probe declarative <form toolname="..."> (max 32 tools, 20 fields/tool, readOnly, autoInvokeAllowed:false)
  {
    let formSubmitCount = 0;
    let valueReadCount = 0;
    const makeControl = (tag, attrs = {}, extra = {}) => {
      const ctrl = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        required: Boolean(extra.required),
        multiple: Boolean(extra.multiple),
        options: extra.options,
        get value() { valueReadCount++; return 'SHOULD_NOT_BE_READ'; },
        getAttribute: k => (Object.hasOwn(attrs, k) ? attrs[k] : null),
        hasAttribute: k => Object.hasOwn(attrs, k),
      };
      return ctrl;
    };
    // Build 35 declarative forms (to verify cap at 32) and 25 fields in first form (to verify cap at 20 + secret skip)
    const firstFormControls = [
      makeControl('input', { type: 'text', name: 'query', placeholder: 'Search flights' }, { required: true }),
      makeControl('input', { type: 'number', name: 'passengers', 'aria-label': 'Passenger count' }),
      makeControl('input', { type: 'password', name: 'pin', 'aria-label': 'Secret PIN' }),
      makeControl('input', { type: 'text', name: 'api_token', 'aria-label': 'API Token' }),
      makeControl('select', { name: 'cabin' }, {
        options: [
          { getAttribute: () => 'economy', textContent: 'Economy' },
          { getAttribute: () => 'business', textContent: 'Business' },
        ],
      }),
    ];
    for (let i = 0; i < 25; i++) {
      firstFormControls.push(makeControl('input', { type: 'text', name: `extra_field_${i}` }));
    }
    const forms = [
      {
        nodeType: 1,
        tagName: 'FORM',
        submit() { formSubmitCount++; },
        getAttribute: k => ({
          toolname: 'search_flights',
          tooldescription: 'Search available flights by route and date',
          method: 'get',
          toolautosubmit: '',
        }[k] ?? null),
        hasAttribute: k => ['toolname', 'tooldescription', 'method', 'toolautosubmit'].includes(k),
        querySelectorAll: () => firstFormControls,
      },
    ];
    for (let i = 1; i < 35; i++) {
      forms.push({
        nodeType: 1,
        tagName: 'FORM',
        submit() { formSubmitCount++; },
        getAttribute: k => ({ toolname: `decl_tool_${i}`, tooldescription: `Tool ${i}` }[k] ?? null),
        hasAttribute: k => k === 'toolname',
        querySelectorAll: () => [makeControl('input', { type: 'checkbox', name: 'include_archived' })],
      });
    }
    const mcpDoc = {
      querySelectorAll: sel => (sel === 'form[toolname]' ? forms : []),
    };
    const probeFn = vm.runInNewContext(`(${pageOps.functions.webMcpProbe})`, {
      document: mcpDoc,
      navigator: {},
      setTimeout,
    });
    const probeOut = await probeFn();
    assert.equal(probeOut.detected, true);
    assert.ok(probeOut.sources.includes('declarative_form'));
    assert.equal(probeOut.readOnly, true);
    assert.equal(probeOut.autoInvokeAllowed, false);
    assert.equal(probeOut.toolCount, 32, 'WebMCP probe must cap discovered tools at 32');
    assert.equal(probeOut.tools.length, 32);
    assert.equal(formSubmitCount, 0, 'WebMCP probe MUST NEVER submit declarative forms');
    assert.equal(valueReadCount, 0, 'WebMCP probe MUST NEVER read input .value');

    const flightTool = probeOut.tools[0];
    assert.equal(flightTool.name, 'search_flights');
    assert.equal(flightTool.source, 'declarative_form');
    assert.equal(flightTool.description, 'Search available flights by route and date');
    assert.equal(flightTool.readOnlyHint, true);
    assert.equal(flightTool.autoSubmit, true);
    assert.equal(flightTool.readOnly, true);
    assert.equal(flightTool.autoInvokeAllowed, false);
    const propKeys = Object.keys(flightTool.inputSchema.properties);
    assert.equal(propKeys.length, 20, 'WebMCP probe must cap fields per tool at 20');
    assert.ok(propKeys.includes('query'));
    assert.equal(flightTool.inputSchema.properties.passengers.type, 'number');
    assert.deepEqual([...flightTool.inputSchema.properties.cabin.enum], ['economy', 'business']);
    assert.deepEqual([...flightTool.inputSchema.required], ['query']);
    assert.ok(!propKeys.includes('pin'), 'Password fields must be excluded from schema');
    assert.ok(!propKeys.includes('api_token'), 'Sensitive token fields must be excluded from schema');

    // Also verify debug-policy DSH.webMcpProbe enforces permittedFrame & sanitizer
    const policyProbe = await debugPolicy.command(
      'DSH.webMcpProbe',
      {},
      async m => {
        if (m === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1', url: 'https://travel.example.com' } } };
        if (m === 'Page.createIsolatedWorld') return { executionContextId: 15 };
        if (m === 'Runtime.evaluate') return { result: { type: 'object', value: probeOut } };
        return {};
      },
      null,
      () => 1,
      {},
    );
    assert.equal(policyProbe.result.value.toolCount, 32);
    assert.equal(policyProbe.result.value.autoInvokeAllowed, false);
  }
}

console.log(JSON.stringify({
  passed: true,
  suite: 'v7-iter5-w03-extension',
  localeKeyCount: Object.keys(enMessages).length,
  checks: [
    'manifest_7_permissions_zero_eval_zero_innerhtml_symmetric_locales',
    'i5_r5_p0_1_handoff_protocol_normalization_and_optimistic_pending_ux',
    'i5_r5_p0_2_p0_3_recording_draft_saved_and_honest_context_inbox',
    'i5_r5_p1_5_host_forbidden_split_tab1_ctrlk_reconnect_and_real_workflows',
    'i5_r2_sms_click_guard_class_a',
    'i5_r2_paste_html_xss_sanitizer_zero_innerhtml_and_policy_guard',
    'i5_r2_chinese_saas_pickers_and_select_date_picker_cell',
    'i5_r1_structured_excerpt_redaction_and_permitted_frame',
    'i5_r2_inspect_form_validation_readonly_no_report_validity',
    'i5_r3_inspect_blocking_overlay_never_accept_all',
    'i5_r3_web_mcp_probe_declarative_form_toolname_bounded',
  ],
}));
