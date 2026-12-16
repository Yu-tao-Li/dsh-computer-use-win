// Wave 5 Stage 2 acceptance suite (W5S2-06):
//   1. Controlled DSH.focusTab RPC in extension/sw.js (session-authenticated,
//      cross-session & unauthorized isolation, multi-window focus, privacyCurtain
//      compatibility, zero debugger auto-attach, and 0e789be userStopped FIFO).
//   2. Executable/macro download risk propagation (executableRisk boolean across
//      DSH.downloadUpdated, DSH.startAuthorizedDownload, companion-status,
//      downloads-list, temp .crdownload / NTFS ADS handling, and bilingual
//      Side Panel badge rendering with zero auto-open).
//   3. Companion Side Panel Tab 1 Handoff focus linkage (dual focusWorkingTab +
//      handoff-action('focus') resilience) and STALE_REVISION silent refresh
//      without getting stuck in error text.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import {
  createCompanionController,
  findPages,
  hasExecutableRiskExtension,
  isExecutableDownloadRecord,
} from '../extension/library.js';

const extRoot = new URL('../extension/', import.meta.url);
const readExt = name => readFile(new URL(name, extRoot), 'utf8');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const plain = value => JSON.parse(JSON.stringify(value));

function createMemoryStorageArea(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    async setAccessLevel() {},
    async get(keys) {
      if (keys == null) return Object.fromEntries(data.entries());
      if (typeof keys === 'string') return data.has(keys) ? { [keys]: structuredClone(data.get(keys)) } : {};
      if (Array.isArray(keys)) {
        const out = {};
        for (const k of keys) if (data.has(k)) out[k] = structuredClone(data.get(k));
        return out;
      }
      const out = {};
      for (const [k, def] of Object.entries(keys)) out[k] = data.has(k) ? structuredClone(data.get(k)) : def;
      return out;
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj)) data.set(k, structuredClone(v));
    },
    async remove(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) data.delete(k);
    },
  };
}

function createFakeElement(tag, attrs = {}, ownerDoc = null) {
  const classes = new Set();
  const listeners = new Map();
  const attributes = new Map();
  const dataset = {};
  const el = {
    tagName: tag.toUpperCase(),
    id: '',
    hidden: false,
    disabled: false,
    checked: false,
    value: '',
    type: '',
    name: '',
    dir: '',
    tabIndex: 0,
    textContent: '',
    children: [],
    parentNode: null,
    dataset,
    style: {
      props: new Map(),
      setProperty(k, v) { this.props.set(k, v); },
      getPropertyValue(k) { return this.props.get(k) || ''; },
    },
    classList: {
      add(...items) { for (const c of items) if (c) classes.add(c); },
      remove(...items) { for (const c of items) classes.delete(c); },
      toggle(c, force) {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c); else classes.add(c);
        } else if (force) classes.add(c); else classes.delete(c);
      },
      contains(c) { return classes.has(c); },
    },
    get className() { return [...classes].join(' '); },
    set className(val) {
      classes.clear();
      for (const part of String(val || '').split(/\s+/).filter(Boolean)) classes.add(part);
    },
    setAttribute(k, v) {
      attributes.set(k, String(v));
      if (k === 'id') this.id = String(v);
      else if (k === 'class') this.className = String(v);
      else if (k === 'hidden') this.hidden = true;
      else if (k === 'disabled') this.disabled = true;
      else if (k === 'type') this.type = String(v);
      else if (k === 'name') this.name = String(v);
      else if (k === 'value') this.value = String(v);
      else if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        dataset[camel] = String(v);
      }
    },
    removeAttribute(k) {
      attributes.delete(k);
      if (k === 'hidden') this.hidden = false;
      else if (k === 'disabled') this.disabled = false;
    },
    getAttribute(k) {
      if (k === 'id') return this.id || null;
      if (k === 'class') return this.className || null;
      return attributes.has(k) ? attributes.get(k) : null;
    },
    append(...nodes) {
      for (const n of nodes) {
        if (typeof n === 'string') {
          this.textContent += n;
        } else if (n) {
          n.parentNode = this;
          this.children.push(n);
        }
      }
    },
    replaceChildren(...nodes) {
      this.children = [];
      this.textContent = '';
      this.append(...nodes);
    },
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    removeEventListener(ev, fn) {
      const fns = listeners.get(ev);
      if (!fns) return;
      const idx = fns.indexOf(fn);
      if (idx >= 0) fns.splice(idx, 1);
    },
    async dispatch(ev, eventObj = {}) {
      const e = { isTrusted: true, currentTarget: this, target: this, preventDefault() { this.defaultPrevented = true; }, defaultPrevented: false, ...eventObj };
      let last;
      for (const fn of [...(listeners.get(ev) || [])]) last = fn(e);
      if (last && typeof last.then === 'function') await last;
      return e;
    },
    focus() {
      this.focused = true;
      if (ownerDoc) ownerDoc.activeElement = this;
    },
    setSelectionRange() {},
    scrollIntoView() {},
    querySelectorAll(sel) {
      const out = [];
      const walk = node => {
        for (const child of node.children) {
          if (matchesSelector(child, sel)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    },
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
  };
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

function matchesSelector(el, sel) {
  if (sel.startsWith('#')) return el.id === sel.slice(1);
  if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
  const attrOnly = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(sel);
  if (attrOnly) {
    const [, attr, expected] = attrOnly;
    const actual = el.getAttribute(attr);
    return expected === undefined ? actual !== null : actual === expected;
  }
  const tagAttr = /^([a-z0-9-]+)\[([^=\]]+)(?:="([^"]*)")?\]$/i.exec(sel);
  if (tagAttr) {
    const [, tag, attr, expected] = tagAttr;
    if (el.tagName !== tag.toUpperCase()) return false;
    const actual = el.getAttribute(attr);
    return expected === undefined ? actual !== null : actual === expected;
  }
  return el.tagName === sel.toUpperCase();
}

function parseSimpleHtmlDocument(html) {
  const docListeners = new Map();
  const doc = {
    title: '',
    visibilityState: 'visible',
    activeElement: null,
    documentElement: null,
    getElementById: null,
    querySelectorAll: null,
    querySelector: null,
    createElement: null,
    addEventListener(ev, fn) {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    },
    removeEventListener(ev, fn) {
      const fns = docListeners.get(ev);
      if (!fns) return;
      const idx = fns.indexOf(fn);
      if (idx >= 0) fns.splice(idx, 1);
    },
  };
  const root = createFakeElement('document', {}, doc);
  const byId = new Map();
  const stack = [root];
  const voidTags = new Set(['meta', 'link', 'img', 'input', 'br', 'hr']);
  const tagRe = /<\/?([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g;
  let match;
  while ((match = tagRe.exec(html))) {
    const raw = match[0];
    const tag = match[1].toLowerCase();
    const attrStr = match[2] || '';
    if (raw.startsWith('</')) {
      while (stack.length > 1 && stack[stack.length - 1].tagName !== tag.toUpperCase()) stack.pop();
      if (stack.length > 1) stack.pop();
      continue;
    }
    const attrs = {};
    const attrRe = /([a-zA-Z0-9:-]+)(?:="([^"]*)")?/g;
    let a;
    while ((a = attrRe.exec(attrStr))) attrs[a[1]] = a[2] ?? '';
    const el = createFakeElement(tag, attrs, doc);
    if (el.id) byId.set(el.id, el);
    stack[stack.length - 1].append(el);
    if (!voidTags.has(tag) && !raw.endsWith('/>')) stack.push(el);
  }
  doc.documentElement = createFakeElement('html', {}, doc);
  doc.getElementById = id => byId.get(id) || null;
  doc.querySelectorAll = sel => root.querySelectorAll(sel);
  doc.querySelector = sel => root.querySelector(sel);
  doc.createElement = tag => createFakeElement(tag, {}, doc);
  return doc;
}

async function bootSwHarness({
  tabStore = new Map([
    [101, { id: 101, windowId: 1, index: 0, groupId: -1, pinned: false, url: 'https://portal.example.test/login', title: 'Portal Login', incognito: false }],
    [102, { id: 102, windowId: 2, index: 0, groupId: -1, pinned: false, url: 'https://finance.example.test/report', title: 'Finance Report', incognito: false }],
    [103, { id: 103, windowId: 1, index: 1, groupId: -1, pinned: false, url: 'chrome://settings', title: 'Settings', incognito: false }],
    [104, { id: 104, windowId: 2, index: 1, groupId: -1, pinned: false, url: 'https://private.example.test/secret', title: 'Incognito Tab', incognito: true }],
  ]),
  optionalPermissions = new Set(['downloads', 'contextMenus']),
  initialActiveTabId = 102,
} = {}) {
  const manifest = JSON.parse(await readExt('manifest.json'));
  const files = [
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
  const sources = await Promise.all(files.map(readExt));
  const extId = 'ext-w5-focus-test';
  const popupUrl = `chrome-extension://${extId}/popup.html`;
  const panelUrl = `chrome-extension://${extId}/library.html`;

  let currentActiveTabId = initialActiveTabId;
  let nextOwnedTabId = 300;
  let nextDownloadId = 8100;
  const portSent = [];
  const broadcasts = [];
  const tabUpdates = [];
  const windowUpdates = [];
  const attachCalls = [];
  const detachCalls = [];
  const downloadCalls = [];
  const runtimeMsgListeners = [];
  const tabActivatedListeners = [];
  const tabUpdatedListeners = [];
  const tabRemovedListeners = [];
  const debuggerDetachListeners = [];
  const downloadCreatedListeners = [];
  const downloadChangedListeners = [];
  let portMessageCb = null;

  const chrome = {
    runtime: {
      id: extId,
      lastError: null,
      getURL: p => `chrome-extension://${extId}/${p}`,
      getManifest: () => manifest,
      sendMessage: async msg => { broadcasts.push(msg); return {}; },
      onMessage: { addListener: fn => runtimeMsgListeners.push(fn) },
      onStartup: { addListener: () => {} },
      onInstalled: { addListener: () => {} },
      getContexts: async filter => [
        { contextType: 'POPUP', documentId: 'doc-popup', documentUrl: popupUrl, incognito: false },
        { contextType: 'SIDE_PANEL', documentId: 'doc-panel', documentUrl: panelUrl, incognito: false },
      ].filter(c =>
        (!filter.documentUrls || filter.documentUrls.includes(c.documentUrl)) &&
        (!filter.contextTypes || filter.contextTypes.includes(c.contextType)) &&
        (!filter.documentIds || filter.documentIds.includes(c.documentId)),
      ),
      connectNative: () => ({
        postMessage: msg => portSent.push(msg),
        onMessage: { addListener: fn => { portMessageCb = fn; } },
        onDisconnect: { addListener: () => {} },
        disconnect: () => {},
      }),
    },
    storage: {
      local: createMemoryStorageArea({ allowed: true, profile: 'prof-w5' }),
      session: createMemoryStorageArea(),
      onChanged: { addListener: () => {} },
    },
    permissions: {
      contains: async ({ permissions }) => permissions.every(p => optionalPermissions.has(p)),
      onAdded: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
    },
    contextMenus: {
      update: (_id, _props, cb) => cb?.(),
      create: (_props, cb) => cb?.(),
      onClicked: { addListener: () => {}, hasListener: () => false },
    },
    downloads: {
      download: async opts => {
        downloadCalls.push(opts);
        return ++nextDownloadId;
      },
      onCreated: { addListener: fn => downloadCreatedListeners.push(fn) },
      onChanged: { addListener: fn => downloadChangedListeners.push(fn) },
    },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
    i18n: { getMessage: k => k },
    alarms: { create: () => {}, clear: async () => {}, onAlarm: { addListener: () => {} } },
    management: { getSelf: async () => ({ installType: 'normal', version: manifest.version }) },
    sidePanel: { open: async () => {} },
    windows: {
      get: async id => ({ id, type: 'normal', incognito: false }),
      update: async (id, patch) => {
        windowUpdates.push({ id, patch });
        return { id, ...patch };
      },
      onRemoved: { addListener: () => {} },
    },
    tabGroups: { get: async () => { throw new Error('none'); }, update: async () => {} },
    tabs: {
      get: async id => {
        const t = tabStore.get(id);
        if (!t) throw new Error('No tab ' + id);
        return { ...t };
      },
      query: async q => {
        const list = [...tabStore.values()];
        if (q?.active) return list.filter(t => t.id === currentActiveTabId);
        return list;
      },
      create: async opts => {
        const id = ++nextOwnedTabId;
        const t = { id, windowId: 2, index: tabStore.size, groupId: -1, pinned: false, url: opts.url || 'about:blank', title: 'Owned Tab', incognito: false };
        tabStore.set(id, t);
        return { ...t };
      },
      update: async (id, patch) => {
        tabUpdates.push({ id, patch });
        const t = tabStore.get(id);
        if (!t) throw new Error('No tab ' + id);
        if (patch?.active) currentActiveTabId = id;
        Object.assign(t, patch);
        return { ...t };
      },
      group: async () => 1,
      ungroup: async () => {},
      remove: async id => {
        tabStore.delete(id);
        for (const fn of tabRemovedListeners) fn(id);
      },
      onCreated: { addListener: () => {} },
      onUpdated: { addListener: fn => tabUpdatedListeners.push(fn) },
      onActivated: { addListener: fn => tabActivatedListeners.push(fn) },
      onRemoved: { addListener: fn => tabRemovedListeners.push(fn) },
      onDetached: { addListener: () => {} },
      onMoved: { addListener: () => {} },
    },
    debugger: {
      getTargets: async () => [...tabStore.values()].map(t => ({ id: `target-${t.id}`, tabId: t.id, type: 'page', url: t.url, title: t.title })),
      attach: async target => { attachCalls.push(target.tabId); },
      detach: async target => { detachCalls.push(target.tabId); },
      sendCommand: async (debuggee, method) => {
        if (method === 'Page.getFrameTree') {
          const t = tabStore.get(debuggee.tabId);
          return { frameTree: { frame: { id: `frame-${debuggee.tabId}`, url: t?.url || 'about:blank' }, childFrames: [] } };
        }
        return {};
      },
      onEvent: { addListener: () => {} },
      onDetach: { addListener: fn => debuggerDetachListeners.push(fn) },
    },
  };

  const ctx = vm.createContext({
    chrome,
    console,
    Date,
    URL,
    crypto: globalThis.crypto,
    navigator: { userAgent: 'Mozilla/5.0 Chrome/134.0.0.0' },
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    importScripts: () => {},
  });
  ctx.globalThis = ctx;
  for (let i = 0; i < sources.length; i++) {
    vm.runInContext(sources[i], ctx, { filename: files[i] });
  }
  await sleep(20);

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
    const deadline = Date.now() + 2500;
    for (let i = 0; Date.now() < deadline; i++) {
      await new Promise(r => (i < 15 ? setImmediate(r) : setTimeout(r, 10)));
      const reply = portSent.slice(before).find(m => m.id === id);
      if (reply) {
        if (reply.error) throw new Error(reply.error.message);
        return reply.result;
      }
    }
    throw new Error(`RPC timeout: ${method}`);
  };

  const uiSend = (message, sender) =>
    new Promise(resolve => {
      for (const fn of runtimeMsgListeners) {
        let done = false;
        const ret = fn(message, sender, res => { done = true; resolve(res); });
        if (ret === true || done) return;
      }
      resolve(undefined);
    });

  return {
    ctx,
    chrome,
    tabStore,
    panelSender: { id: extId, url: panelUrl, documentId: 'doc-panel', frameId: 0 },
    popupSender: { id: extId, url: popupUrl, documentId: 'doc-popup', frameId: 0 },
    portSent,
    broadcasts,
    tabUpdates,
    windowUpdates,
    attachCalls,
    detachCalls,
    downloadCalls,
    rpc,
    uiSend,
    getActiveTabId: () => currentActiveTabId,
    fireTabActivated: tabId => {
      currentActiveTabId = tabId;
      const winId = tabStore.get(tabId)?.windowId ?? 1;
      for (const fn of tabActivatedListeners) fn({ tabId, windowId: winId });
    },
    fireDownloadCreated: item => { for (const fn of downloadCreatedListeners) fn(item); },
    fireDownloadChanged: delta => { for (const fn of downloadChangedListeners) fn(delta); },
    fireDebuggerDetach: (source, reason) => { for (const fn of debuggerDetachListeners) fn(source, reason); },
  };
}

// ============================================================================
// 1. DSH.focusTab: authenticated session scoping, cross-session & unauthorized
//    denial, multi-window activation, privacyCurtain compatibility, zero attach
// ============================================================================
{
  const h = await bootSwHarness({ initialActiveTabId: 102 });
  const hello = h.portSent.find(m => m.type === 'extension-hello');
  assert.equal(hello?.focusTab, 1, 'extension-hello must advertise focusTab: 1');

  // 1a. Missing / malformed arguments rejected before touching chrome.tabs.update
  await assert.rejects(h.rpc('DSH.focusTab', {}, undefined, 'sess-A'), /INVALID_ARGUMENTS/);
  await assert.rejects(h.rpc('DSH.focusTab', { tabId: '101' }, undefined, 'sess-A'), /INVALID_ARGUMENTS/);
  await assert.rejects(h.rpc('DSH.focusTab', { tabId: -1 }, undefined, 'sess-A'), /INVALID_ARGUMENTS/);
  await assert.rejects(h.rpc('DSH.focusTab', { targetId: 'target-missing' }, undefined, 'sess-A'), /No target with given id found/);
  assert.equal(h.tabUpdates.length, 0);
  assert.equal(h.windowUpdates.length, 0);

  // 1b. Unauthorized tab (101) & protected chrome:// (103) & incognito (104) MUST be rejected
  await assert.rejects(h.rpc('DSH.focusTab', { tabId: 101 }, undefined, 'sess-A'), /TAB_APPROVAL_REQUIRED/);
  await assert.rejects(h.rpc('DSH.focusTab', { tabId: 103 }, undefined, 'sess-A'), /cannot operate|normal web pages/i);
  await assert.rejects(h.rpc('DSH.focusTab', { tabId: 104 }, undefined, 'sess-A'), /cannot operate|normal web pages/i);
  assert.equal(h.tabUpdates.length, 0, 'Unauthorized focusTab must never call chrome.tabs.update');
  assert.equal(h.windowUpdates.length, 0, 'Unauthorized focusTab must never call chrome.windows.update');

  // 1c. Borrow tab 101 (window 1) & tab 102 (window 2) for sess-A
  const borrowA = await h.rpc('DSH.requestTabBorrow', {
    taskId: 'task-focus-a',
    tabs: [
      { tabId: 101, access: 'read_write' },
      { tabId: 102, access: 'read_only' },
    ],
  }, undefined, 'sess-A');
  assert.equal(borrowA.status, 'pending');
  const approvedA = await h.uiSend({ type: 'tab-borrow-approve', requestId: borrowA.requestId, tabIds: [101, 102] }, h.panelSender);
  assert.equal(approvedA.ok, true);

  // 1d. Cross-session focus attempt by sess-B MUST be rejected with TAB_LEASED_BY_OTHER_SESSION
  await assert.rejects(
    h.rpc('DSH.focusTab', { tabId: 101 }, undefined, 'sess-B'),
    /TAB_LEASED_BY_OTHER_SESSION/,
    'Cross-session DSH.focusTab by tabId must be blocked',
  );
  await assert.rejects(
    h.rpc('DSH.focusTab', { targetId: 'target-102' }, undefined, 'sess-B'),
    /TAB_LEASED_BY_OTHER_SESSION/,
    'Cross-session DSH.focusTab by targetId must be blocked',
  );
  assert.equal(h.tabUpdates.length, 0);
  assert.equal(h.windowUpdates.length, 0);

  // 1e. Authorized focus by tabId (window 1) & targetId (window 2) WITHOUT attaching debugger
  const attachBeforeFocus = h.attachCalls.length;
  const focusByTab = await h.rpc('DSH.focusTab', { tabId: 101 }, undefined, 'sess-A');
  assert.equal(focusByTab.ok, true);
  assert.equal(focusByTab.focused, true);
  assert.equal(focusByTab.tabId, 101);
  assert.equal(focusByTab.windowId, 1);
  assert.equal(h.getActiveTabId(), 101);
  assert.deepEqual(plain(h.tabUpdates.at(-1)), { id: 101, patch: { active: true } });
  assert.deepEqual(plain(h.windowUpdates.at(-1)), { id: 1, patch: { focused: true } });
  assert.equal(h.attachCalls.length, attachBeforeFocus, 'DSH.focusTab must never auto-attach chrome.debugger');

  const focusByTarget = await h.rpc('DSH.focusTab', { targetId: 'target-102' }, undefined, 'sess-A');
  assert.equal(focusByTarget.ok, true);
  assert.equal(focusByTarget.focused, true);
  assert.equal(focusByTarget.tabId, 102);
  assert.equal(focusByTarget.targetId, 'target-102');
  assert.equal(focusByTarget.windowId, 2);
  assert.deepEqual(plain(h.tabUpdates.at(-1)), { id: 102, patch: { active: true } });
  assert.deepEqual(plain(h.windowUpdates.at(-1)), { id: 2, patch: { focused: true } });

  // Mismatched tabId vs targetId must be rejected
  await assert.rejects(
    h.rpc('DSH.focusTab', { tabId: 101, targetId: 'target-102' }, undefined, 'sess-A'),
    /INVALID_ARGUMENTS/,
  );

  // 1f. Attach tab 101, activate privacyCurtain (human handoff), switch away to 102 ->
  //     DSH.focusTab MUST still focus tab 101 (both browser-level and session-scoped),
  //     clear activeTabDiverged, and keep privacyCurtain strictly ON!
  const { sessionId: s101 } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A');
  const hs = await h.rpc('DSH.handoffState', {
    handoffId: 'hoff-focus-1',
    revision: 1,
    state: 'awaiting_human',
    privacyCurtain: true,
    reason: 'HIGH_RISK_CREDENTIAL_FIELD',
    summary: 'Sign in on portal.example.test',
    tabId: 101,
  }, undefined, 'sess-A');
  assert.equal(hs.privacyCurtain, true);

  h.fireTabActivated(102);
  assert.equal((await h.ctx.getSidePanelState()).activeTabDiverged?.workingTabId, 101);

  // Browser-level DSH.focusTab during privacyCurtain succeeds and clears divergence
  const focusDuringCurtain = await h.rpc('DSH.focusTab', { tabId: 101 }, undefined, 'sess-A');
  assert.equal(focusDuringCurtain.ok, true);
  assert.equal(focusDuringCurtain.activeTabDiverged, null);
  assert.equal(h.getActiveTabId(), 101);
  assert.equal((await h.uiSend({ type: 'handoff-get' }, h.panelSender)).handoff.privacyCurtain, true, 'DSH.focusTab must NOT lift privacyCurtain');

  // Session-scoped DSH.focusTab during privacyCurtain succeeds for owning session & blocks cross-tab / cross-session
  h.fireTabActivated(102);
  await assert.rejects(h.rpc('DSH.focusTab', { tabId: 102 }, s101, 'sess-A'), /INVALID_ARGUMENTS/);
  await assert.rejects(h.rpc('DSH.focusTab', {}, s101, 'sess-B'), /TAB_LEASED_BY_OTHER_SESSION/);
  const sessFocus = await h.rpc('DSH.focusTab', {}, s101, 'sess-A');
  assert.equal(sessFocus.ok, true);
  assert.equal(sessFocus.tabId, 101);
  assert.equal(h.getActiveTabId(), 101);

  // Owned tab created by sess-A can be focused by sess-A, rejected for sess-B
  const owned = await h.rpc('Target.createTarget', { url: 'https://portal.example.test/owned' }, undefined, 'sess-A');
  const ownedFocus = await h.rpc('DSH.focusTab', { targetId: owned.targetId }, undefined, 'sess-A');
  assert.equal(ownedFocus.ok, true);
  assert.equal(ownedFocus.windowId, 2);
  await assert.rejects(h.rpc('DSH.focusTab', { targetId: owned.targetId }, undefined, 'sess-B'), /TAB_LEASED_BY_OTHER_SESSION/);

  // Returning task tabs revokes focus privilege for tab 102 immediately
  await h.rpc('DSH.returnTaskTabs', { taskId: 'task-focus-a', tabIds: [102] }, undefined, 'sess-A');
  await assert.rejects(h.rpc('DSH.focusTab', { tabId: 102 }, undefined, 'sess-A'), /TAB_APPROVAL_REQUIRED/);

  // 1g. Verify 0e789be synchronous DSH.userStopped FIFO order + post-cancel DSH.focusTab block
  const beforeCancelIdx = h.portSent.length;
  h.fireDebuggerDetach({ tabId: 101 }, 'canceled_by_user');
  const syncEmitted = h.portSent.slice(beforeCancelIdx);
  assert.ok(
    syncEmitted.some(m => m.method === 'DSH.userStopped' && m.params?.reason === 'canceled_by_user' && m.params?.persistentLock === true),
    '0e789be regression: DSH.userStopped must be emitted synchronously before async teardown',
  );
  await sleep(20);
  await assert.rejects(h.rpc('DSH.focusTab', { tabId: 101 }, undefined, 'sess-A'), /USER_CANCELED_LOCKED/);
}

// ============================================================================
// 2. Download executableRisk propagation (SW + DSH.downloadUpdated + Library UI)
// ============================================================================
{
  // 2a. Unit checks for executable/macro/temp/ADS detection parity
  for (const risky of [
    'installer.exe',
    'REPORT.XLSM',
    'slides.pptm',
    'template.dotm',
    'sheet.xltm',
    'script.ps1',
    'loader.jar',
    'shortcut.lnk',
    'C:\\Users\\demo\\Downloads\\patch.msi.crdownload',
    'C:\\Users\\demo\\Downloads\\setup.bat   .',
    'C:\\Users\\demo\\Downloads\\invoice.pdf:evil.exe',
    '/tmp/run.vbs.part',
  ]) {
    assert.equal(hasExecutableRiskExtension(risky), true, `Expected executableRisk=true for ${risky}`);
  }
  for (const safe of [
    'quarterly-report.pdf',
    'dataset.csv',
    'archive.zip',
    'notes.docx',
    'budget.xlsx',
    'slides.pptx',
    'photo.png',
    '',
  ]) {
    assert.equal(hasExecutableRiskExtension(safe), false, `Expected executableRisk=false for ${safe}`);
  }
  assert.equal(isExecutableDownloadRecord({ suggestedFilename: 'report.pdf', executableRisk: true }), true);
  assert.equal(isExecutableDownloadRecord({ suggestedFilename: 'macro.pptm', executableRisk: false }), true);
  assert.equal(isExecutableDownloadRecord({ suggestedFilename: 'report.pdf', executableRisk: false }), false);

  // 2b. SW DSH.downloadUpdated, DSH.startAuthorizedDownload, companion-status & downloads-list
  const h = await bootSwHarness({ initialActiveTabId: 101 });
  const borrow = await h.rpc('DSH.requestTabBorrow', {
    taskId: 'task-dl-risk',
    tabs: [{ tabId: 101, access: 'read_write' }],
  }, undefined, 'sess-dl');
  await h.uiSend({ type: 'tab-borrow-approve', requestId: borrow.requestId, tabIds: [101] }, h.panelSender);
  const { sessionId } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-dl');

  // High-risk macro file (.pptm — outside legacy download-tracker.js list, caught by SW!)
  const beforeMacro = h.portSent.length;
  const macroRes = await h.rpc('DSH.startAuthorizedDownload', {
    taskId: 'task-dl-risk',
    url: 'https://portal.example.test/files/deck.pptm',
    suggestedFilename: 'deck.pptm',
  }, sessionId, 'sess-dl');
  assert.equal(macroRes.ok, true);
  assert.equal(macroRes.record.executableRisk, true, 'startAuthorizedDownload must flag .pptm macro file as executableRisk: true');

  const macroEvent = h.portSent.slice(beforeMacro).find(
    m => m.method === 'DSH.downloadUpdated' && m.params?.record?.chromeDownloadId === macroRes.record.chromeDownloadId,
  );
  assert.ok(macroEvent, 'DSH.downloadUpdated must be emitted on download start');
  assert.equal(macroEvent.params.executableRisk, true);
  assert.equal(macroEvent.params.record.executableRisk, true);

  // Intermediate .crdownload rename MUST NOT wipe executableRisk!
  const beforeTemp = h.portSent.length;
  h.fireDownloadChanged({
    id: macroRes.record.chromeDownloadId,
    filename: { current: 'C:\\Downloads\\deck.pptm.crdownload' },
    bytesReceived: { current: 256 },
    state: { current: 'in_progress' },
  });
  const tempEvent = h.portSent.slice(beforeTemp).find(m => m.method === 'DSH.downloadUpdated');
  assert.ok(tempEvent);
  assert.equal(tempEvent.params.executableRisk, true, '.crdownload temp filename must keep executableRisk: true');
  assert.equal(tempEvent.params.record.executableRisk, true);

  // Safe PDF download -> executableRisk: false
  const beforeSafe = h.portSent.length;
  const safeRes = await h.rpc('DSH.startAuthorizedDownload', {
    taskId: 'task-dl-risk',
    url: 'https://portal.example.test/files/summary.pdf',
    suggestedFilename: 'summary.pdf',
  }, sessionId, 'sess-dl');
  assert.equal(safeRes.ok, true);
  assert.equal(safeRes.record.executableRisk, false);
  const safeEvent = h.portSent.slice(beforeSafe).find(
    m => m.method === 'DSH.downloadUpdated' && m.params?.record?.chromeDownloadId === safeRes.record.chromeDownloadId,
  );
  assert.ok(safeEvent);
  assert.equal(safeEvent.params.executableRisk, false);
  assert.equal(safeEvent.params.record.executableRisk, false);

  // Verify companion-status & downloads-list both carry boolean executableRisk
  const compPayload = await h.uiSend({ type: 'companion-status' }, h.panelSender);
  const dlListPayload = await h.uiSend({ type: 'downloads-list' }, h.panelSender);
  for (const list of [compPayload.downloads, dlListPayload.records]) {
    const macroItem = list.find(r => r.chromeDownloadId === macroRes.record.chromeDownloadId);
    const safeItem = list.find(r => r.chromeDownloadId === safeRes.record.chromeDownloadId);
    assert.equal(macroItem?.executableRisk, true);
    assert.equal(safeItem?.executableRisk, false);
  }

  // 2c. Tab 3 findPages('downloads') tags executableRisk boolean while never opening files
  const dlSearch = await findPages({
    extension: { inIncognitoContext: false },
    permissions: { request: async () => true },
    tabs: { getCurrent: async () => ({ incognito: false, windowId: 1 }) },
    windows: { getCurrent: async () => ({ id: 1, incognito: false, type: 'normal' }) },
    downloads: {
      search: async () => [
        { id: 1, incognito: false, exists: true, state: 'complete', filename: 'C:\\Downloads\\setup.exe' },
        { id: 2, incognito: false, exists: true, state: 'complete', filename: 'C:\\Downloads\\guide.pdf' },
      ],
    },
  }, 'downloads', 'downloads', 1);
  assert.equal(dlSearch.items.length, 2);
  assert.equal(dlSearch.items[0].executableRisk, true);
  assert.equal(dlSearch.items[1].executableRisk, false);
}

// ============================================================================
// 3. End-to-End Companion Side Panel UI <-> Real SW:
//    - Download risk badges (zh & en) with zero auto-open controls
//    - Handoff focus button dual linkage (handoffAction('focus') + focusWorkingTab)
//    - STALE_REVISION silent refresh without getting stuck in error text
// ============================================================================
{
  const libraryHtml = await readExt('library.html');

  // 3a. Live Side Panel wired directly to real SW harness
  const h = await bootSwHarness({ initialActiveTabId: 102 });
  const borrow = await h.rpc('DSH.requestTabBorrow', {
    taskId: 'task-e2e-ui',
    tabs: [{ tabId: 101, access: 'read_write' }],
  }, undefined, 'sess-ui');
  await h.uiSend({ type: 'tab-borrow-approve', requestId: borrow.requestId, tabIds: [101] }, h.panelSender);
  const { sessionId } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-ui');

  // Trigger an executable download and a safe download via SW
  await h.rpc('DSH.startAuthorizedDownload', {
    taskId: 'task-e2e-ui',
    url: 'https://portal.example.test/update.exe',
    suggestedFilename: 'update.exe',
  }, sessionId, 'sess-ui');
  await h.rpc('DSH.startAuthorizedDownload', {
    taskId: 'task-e2e-ui',
    url: 'https://portal.example.test/invoice.pdf',
    suggestedFilename: 'invoice.pdf',
  }, sessionId, 'sess-ui');

  // Activate handoff on tab 101 (rev 1) while user is currently looking at tab 102
  await h.rpc('DSH.handoffState', {
    handoffId: 'hoff-e2e-1',
    revision: 1,
    state: 'awaiting_human',
    privacyCurtain: true,
    reason: 'HIGH_RISK_CAPTCHA',
    summary: 'Complete verification on portal',
    tabId: 101,
  }, undefined, 'sess-ui');
  h.fireTabActivated(102);

  const doc = parseSimpleHtmlDocument(libraryHtml);
  const uiApi = {
    runtime: {
      onMessage: { addListener: () => {} },
      sendMessage: msg => h.uiSend(msg, h.panelSender),
    },
    tabs: {
      get: id => h.chrome.tabs.get(id),
      query: q => h.chrome.tabs.query(q),
    },
    permissions: {
      contains: opts => h.chrome.permissions.contains(opts),
      onAdded: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
    },
  };
  const winStub = { navigator: { platform: 'Win32', clipboard: { writeText: async () => {} } } };
  const ctrl = createCompanionController({ api: uiApi, doc, win: winStub, lang: 'zh', windowId: 1 });
  await ctrl.refresh();

  // Verify executable download badge rendered cleanly, safe download has no danger badge, and zero open buttons exist
  assert.equal(doc.getElementById('live-downloads-card').hidden, false);
  const dlRows = doc.getElementById('live-downloads-list').children;
  assert.equal(dlRows.length, 2);
  const exeRow = dlRows.find(r => r.getAttribute('data-executable-risk') === 'true');
  const pdfRow = dlRows.find(r => r.getAttribute('data-executable-risk') === 'false');
  assert.ok(exeRow, 'Executable download row must have data-executable-risk="true"');
  assert.ok(pdfRow, 'Safe PDF download row must have data-executable-risk="false"');
  const exeBadge = exeRow.querySelector('[data-dl-risk-badge="executable"]');
  assert.ok(exeBadge, 'Executable download must display safety risk badge');
  assert.equal(exeBadge.textContent, '可执行文件风险');
  assert.equal(pdfRow.querySelector('[data-dl-risk-badge="executable"]'), null, 'Safe PDF must not show executable risk badge');
  assert.equal(exeRow.querySelectorAll('button').length, 0, 'Side panel must never render auto-open button for executable download');

  // Simulate STALE_REVISION conflict: SW advances handoff to revision 2 BEFORE user clicks Focus on stale rev 1 UI!
  await h.rpc('DSH.handoffState', {
    handoffId: 'hoff-e2e-1',
    revision: 2,
    state: 'awaiting_human',
    privacyCurtain: true,
    reason: 'HIGH_RISK_CAPTCHA',
    summary: 'Complete verification (rev 2)',
    tabId: 101,
  }, undefined, 'sess-ui');

  const beforeStaleFocusPort = h.portSent.length;
  await doc.getElementById('handoff-btn-focus').dispatch('click');
  // 1) Stale revision 1 handoff-action MUST NOT be emitted to native host
  assert.equal(
    h.portSent.slice(beforeStaleFocusPort).some(m => m.method === 'DSH.handoffAction' && m.params?.revision === 1),
    false,
    'Stale revision 1 handoffAction must not be emitted to host',
  );
  // 2) Target tab 101 MUST STILL be reliably activated via focusWorkingTab fallback!
  assert.equal(h.getActiveTabId(), 101, 'Handoff focus button must still activate target tab via focusWorkingTab after STALE_REVISION');
  assert.deepEqual(plain(h.windowUpdates.at(-1)), { id: 1, patch: { focused: true } });
  // 3) UI MUST silently refresh to revision 2 and NEVER get stuck showing handoffFailed error text!
  assert.equal(doc.getElementById('handoff-result').textContent, 'awaiting_human');
  assert.doesNotMatch(doc.getElementById('handoff-result').textContent, /失败|Could not send/);

  // Now that UI silently refreshed to revision 2, clicking Complete succeeds with revision 2!
  const beforeCompletePort = h.portSent.length;
  await doc.getElementById('handoff-btn-complete').dispatch('click');
  assert.ok(
    h.portSent.slice(beforeCompletePort).some(m => m.method === 'DSH.handoffAction' && m.params?.op === 'complete' && m.params?.revision === 2),
    'After silent refresh, subsequent handoff complete must use updated revision 2',
  );

  // Simulate STALE_REVISION when host already closed handoff to idle (rev 3) while UI still holds rev 2!
  await h.rpc('DSH.handoffState', {
    handoffId: 'hoff-e2e-1',
    revision: 3,
    state: 'idle',
    privacyCurtain: false,
  }, undefined, 'sess-ui');
  await doc.getElementById('handoff-btn-complete').dispatch('click');
  assert.equal(doc.getElementById('live-handoff-idle').hidden, false, 'UI must silently transition to idle after STALE_REVISION');
  assert.equal(doc.getElementById('live-handoff-body').hidden, true);
  assert.equal(doc.getElementById('handoff-result').textContent, '', 'Handoff result must stay clean (zero lingering error text)');

  ctrl.destroy();

  // 3b. Dual linkage fallback tests against mock backend:
  //     - handoff missing tabId falls back to workingTabId & stays visible
  //     - handoff-action('focus') without focused:true triggers focusWorkingTab
  //     - real non-stale failure still shows handoffFailed (errors are not blindly swallowed)
  //     - English locale executable badge text verified
  const docEn = parseSimpleHtmlDocument(libraryHtml);
  const sentEn = [];
  const mockState = {
    state: 'working',
    allowed: true,
    error: '',
    hostDiag: { state: 'connected', stage: 'connected' },
    userCanceledLock: false,
    version: '0.2.0',
    tabs: [201],
    recording: null,
    activeTabDiverged: { workingTabId: 201, workingTitle: 'Checkout', activeTabId: 202 },
    policy: { mode: 'balanced', trustedOrigins: {} },
    borrowedTabs: [],
    pendingBorrows: [],
    handoff: {
      active: true,
      handoffId: 'hoff-dual-1',
      revision: 4,
      state: 'awaiting_confirmation',
      privacyCurtain: false,
      reason: 'HIGH_RISK_FORM_SUBMIT',
      summary: 'Confirm checkout submission',
      tabId: null, // omitted tabId -> must fall back to workingTabId 201!
    },
    downloads: [
      { recordId: 'dl-macro', suggestedFilename: 'budget.xlsm', transfer: 'completed', uiProjection: 'completed', executableRisk: false },
    ],
    contextInbox: [],
    diagnostics: { windowMs: 30000, truncated: false, droppedCount: 0, network: [], console: [] },
  };
  let failHandoffHard = false;
  const apiEn = {
    runtime: {
      onMessage: { addListener: () => {} },
      sendMessage: async msg => {
        sentEn.push(msg);
        if (msg.type === 'companion-status') return structuredClone(mockState);
        if (msg.type === 'tab-access-status' || msg.type === 'record-access-status') return { pending: false, allowed: true };
        if (msg.type === 'handoff-action') {
          if (failHandoffHard) return { ok: false, error: 'DISCONNECTED' };
          // Simulates backend that records handoffAction without focusing tab itself
          return { ok: true, action: { op: msg.op, handoffId: msg.handoffId, revision: msg.revision } };
        }
        if (msg.type === 'focusWorkingTab') {
          mockState.activeTabDiverged = null;
          return { ok: true, focused: true, workingTabId: msg.tabId ?? 201, activeTabDiverged: null };
        }
        return { ok: true };
      },
    },
    tabs: {
      get: async id => ({ id, url: 'https://shop.example.test/checkout' }),
      query: async () => [],
    },
    permissions: { contains: async () => false, onAdded: { addListener: () => {} }, onRemoved: { addListener: () => {} } },
  };
  const ctrlEn = createCompanionController({ api: apiEn, doc: docEn, win: winStub, lang: 'en', windowId: 1 });
  await ctrlEn.refresh();

  // Focus button must remain visible via workingTabId fallback even when handoff.tabId is null
  assert.equal(docEn.getElementById('handoff-btn-focus').hidden, false);
  // English executable badge shown even if upstream forgot executableRisk flag on .xlsm
  const enBadge = docEn.getElementById('live-downloads-list').querySelector('[data-dl-risk-badge="executable"]');
  assert.ok(enBadge);
  assert.equal(enBadge.textContent, 'Executable file risk');

  // Clicking handoff focus triggers BOTH handoff-action('focus') and focusWorkingTab(tabId: 201)
  await docEn.getElementById('handoff-btn-focus').dispatch('click');
  assert.ok(sentEn.some(m => m.type === 'handoff-action' && m.op === 'focus' && m.handoffId === 'hoff-dual-1' && m.revision === 4));
  assert.ok(sentEn.some(m => m.type === 'focusWorkingTab' && m.tabId === 201));
  assert.equal(docEn.getElementById('diverged-banner').hidden, true);

  // Genuine non-stale failure still surfaces handoffFailed message
  failHandoffHard = true;
  await docEn.getElementById('handoff-btn-confirm').dispatch('click');
  assert.match(docEn.getElementById('handoff-result').textContent, /Could not send handoff action/);

  ctrlEn.destroy();
}

console.log(JSON.stringify({
  passed: true,
  suite: 'v7-w5-extension-focus-sync',
  focusTabSessionScopingAndMultiWindow: true,
  focusTabPrivacyCurtainAndZeroAutoAttach: true,
  userStoppedSyncFifoPreserved: true,
  downloadExecutableRiskPropagationAndUiBadges: true,
  handoffFocusDualLinkageAndStaleRevisionSilentRefresh: true,
}));
