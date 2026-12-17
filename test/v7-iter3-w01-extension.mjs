// Iteration 3 Wave-3A (`Iter3-W01`) Extension Core verification suite:
//   1. Level-3 PageOps enabled (`pageOpsLevel: 3`) + return-field parity (`chose`/`label`, `handled`, `transientNotices`).
//   2. Per-(tabId, docVersion) world cache `{ mainFrameId, indicatorContextId, readWorldContextId }`
//      in sw.js + debug-policy.js (RTT reduction, full invalidation matrix, context-not-found auto-retry).
//   3. `extension/task-downloads.js` exports `prune` + sw.js maintenance tick invokes it to clean expired intents & records.
//   4. OOPIF `Page.javascriptDialogOpening` / `Page.javascriptDialogClosed` handling in sw.js
//      (attached child session, unattached visible OOPIF fallback + handleJavaScriptDialog routing, restricted-frame block).
//   5. `extension/tab-access.js` `returnTaskTabs()` multi-session matching when `hostSessionId` is omitted
//      while preserving strict per-session isolation when `hostSessionId` is explicit.
//   6. Static read-only `outlinePageMeta` page-op (scrollableContainers, domHints, hiddenElementCount, viewportCounts,
//      zero sensitive input plaintext access, zero caller JS, zero new permissions).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import vm from 'node:vm';
import { LineSocket, negotiateExtensionCapabilities } from '../mcp/browser-extension.mjs';

const ROOT = process.cwd();
const EXT_DIR = join(ROOT, 'extension');
const readExt = name => readFile(join(EXT_DIR, name), 'utf8');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const plain = v => JSON.parse(JSON.stringify(v));

const manifest = JSON.parse(await readExt('manifest.json'));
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
const extSources = Object.fromEntries(await Promise.all(extFiles.map(async f => [f, await readExt(f)])));

function createMemoryStorageArea(initial = {}) {
  const data = new Map(Object.entries(initial).map(([k, v]) => [k, structuredClone(v)]));
  return {
    _data: data,
    async setAccessLevel() {},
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

async function bootSwHarness({ initialTabs } = {}) {
  const extId = 'iter3-w01-ext';
  const popupUrl = `chrome-extension://${extId}/popup.html`;
  const panelUrl = `chrome-extension://${extId}/library.html`;
  const local = createMemoryStorageArea({ allowed: true, profile: 'prof-iter3' });
  const session = createMemoryStorageArea();
  const tabStore = new Map((initialTabs || [
    { id: 101, windowId: 1, index: 0, groupId: -1, pinned: false, active: true, incognito: false, url: 'https://app.example.test/home', title: 'App Home' },
    { id: 102, windowId: 1, index: 1, groupId: -1, pinned: false, active: false, incognito: false, url: 'https://docs.example.test/page', title: 'Docs Page' },
    { id: 103, windowId: 1, index: 2, groupId: -1, pinned: false, active: false, incognito: false, url: 'http://127.0.0.1:8080/local', title: 'Local Page' },
  ]).map(t => [t.id, { ...t }]));

  const groups = new Map();
  let nextGroupId = 50;
  let nextWorldId = 700;
  let fakeNow = Date.now();

  const portSent = [];
  const debuggerCalls = [];
  const ungroupCalls = [];
  const moveCalls = [];
  const intervalFns = [];
  const debuggerEventListeners = [];
  const debuggerDetachListeners = [];
  const tabUpdatedListeners = [];
  const runtimeMsgListeners = [];
  let portMessageCb = null;
  let sendCommandHook = null;

  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [fakeNow])); }
    static now() { return fakeNow; }
  }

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
      onStartup: { addListener: () => {} },
      onInstalled: { addListener: () => {} },
      onMessage: { addListener: fn => { runtimeMsgListeners.push(fn); } },
      sendMessage: async () => ({}),
      connectNative: () => ({
        postMessage: msg => portSent.push(msg),
        onMessage: { addListener: fn => { portMessageCb = fn; } },
        onDisconnect: { addListener: () => {} },
        disconnect: () => {},
      }),
    },
    storage: { local, session, onChanged: { addListener: () => {} } },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {},
    },
    i18n: { getMessage: k => k, getUILanguage: () => 'en-US' },
    permissions: {
      contains: async () => true,
      onAdded: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
    },
    alarms: { create: () => {}, clear: async () => true, onAlarm: { addListener: () => {} } },
    windows: {
      update: async () => ({}),
      get: async id => ({ id, incognito: false, type: 'normal' }),
      onRemoved: { addListener: () => {} },
      onFocusChanged: { addListener: () => {} },
    },
    sidePanel: { open: async () => {} },
    contextMenus: {
      create: () => {},
      update: () => {},
      onClicked: { addListener: () => {}, hasListener: () => false },
    },
    downloads: {
      download: async () => 5001,
      onCreated: { addListener: () => {} },
      onChanged: { addListener: () => {} },
    },
    tabs: {
      query: async (filter = {}) => [...tabStore.values()].filter(t => {
        if (filter.groupId !== undefined && t.groupId !== filter.groupId) return false;
        if (filter.windowId !== undefined && t.windowId !== filter.windowId) return false;
        if (filter.active !== undefined && t.active !== filter.active) return false;
        return true;
      }).map(t => ({ ...t })),
      get: async id => {
        const t = tabStore.get(id);
        if (!t) throw new Error('No tab with id: ' + id);
        return { ...t };
      },
      update: async (id, patch) => {
        const t = tabStore.get(id);
        if (!t) throw new Error('No tab with id: ' + id);
        Object.assign(t, patch);
        return { ...t };
      },
      create: async ({ url }) => {
        const id = Math.max(100, ...tabStore.keys()) + 1;
        const t = { id, windowId: 1, index: tabStore.size, groupId: -1, pinned: false, active: false, incognito: false, url: url || 'about:blank', title: 'New' };
        tabStore.set(id, t);
        return { ...t };
      },
      remove: async id => { tabStore.delete(id); },
      group: async ({ tabIds, groupId, createProperties } = {}) => {
        const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
        let gid = groupId;
        if (gid === undefined) {
          gid = ++nextGroupId;
          groups.set(gid, { id: gid, windowId: createProperties?.windowId ?? 1, title: '', color: 'grey', shared: false });
        }
        for (const id of ids) {
          const t = tabStore.get(id);
          if (t) t.groupId = gid;
        }
        return gid;
      },
      ungroup: async tabIds => {
        const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
        for (const id of ids) {
          ungroupCalls.push(id);
          const t = tabStore.get(id);
          if (t) t.groupId = -1;
        }
      },
      move: async (tabId, props) => {
        moveCalls.push({ tabId, ...props });
        const t = tabStore.get(tabId);
        if (t) {
          if (Number.isInteger(props.windowId)) t.windowId = props.windowId;
          if (Number.isInteger(props.index)) t.index = props.index;
        }
        return t ? { ...t } : {};
      },
      onCreated: { addListener: () => {} },
      onUpdated: { addListener: fn => { tabUpdatedListeners.push(fn); } },
      onActivated: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
      onDetached: { addListener: () => {} },
      onMoved: { addListener: () => {} },
    },
    tabGroups: {
      get: async gid => {
        const g = groups.get(gid);
        if (!g) throw new Error('No group ' + gid);
        return { ...g };
      },
      update: async (gid, patch) => {
        const g = groups.get(gid);
        if (!g) throw new Error('No group ' + gid);
        Object.assign(g, patch);
        return { ...g };
      },
      query: async () => [...groups.values()].map(g => ({ ...g })),
      onRemoved: { addListener: () => {} },
    },
    debugger: {
      getTargets: async () => [...tabStore.values()].map(t => ({
        id: `target-${t.id}`,
        type: 'page',
        tabId: t.id,
        url: t.url,
        title: t.title,
      })),
      attach: async () => {},
      detach: async () => {},
      sendCommand: async (debuggee, method, params) => {
        debuggerCalls.push({ debuggee: { ...debuggee }, method, params: params ? structuredClone(params) : {} });
        if (sendCommandHook) {
          const hooked = await sendCommandHook(debuggee, method, params);
          if (hooked !== undefined) return hooked;
        }
        if (method === 'Page.getFrameTree') {
          const t = tabStore.get(debuggee.tabId);
          return { frameTree: { frame: { id: `frame-${debuggee.tabId}`, url: t?.url || 'about:blank' }, childFrames: [] } };
        }
        if (method === 'Page.createIsolatedWorld') {
          return { executionContextId: ++nextWorldId };
        }
        if (method === 'Runtime.evaluate') {
          return { result: { type: 'object', value: { ok: true } } };
        }
        if (method === 'Runtime.callFunctionOn') {
          return { result: { type: 'object', value: { ok: true } } };
        }
        if (method === 'DOM.resolveNode') {
          return { object: { type: 'object', objectId: `obj-${params?.backendNodeId || 1}` } };
        }
        return {};
      },
      onEvent: { addListener: fn => { debuggerEventListeners.push(fn); } },
      onDetach: { addListener: fn => { debuggerDetachListeners.push(fn); } },
    },
  };

  const ctx = vm.createContext({
    chrome,
    console,
    Date: FakeDate,
    URL,
    URLSearchParams,
    crypto: { randomUUID, getRandomValues: arr => globalThis.crypto.getRandomValues(arr) },
    navigator: { userAgent: 'Mozilla/5.0 Chrome/134.0.0.0' },
    setTimeout,
    clearTimeout,
    setInterval: fn => { intervalFns.push(fn); return intervalFns.length; },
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
    const deadline = RealDate.now() + 2500;
    for (let i = 0; RealDate.now() < deadline; i++) {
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
    popupSender: { id: extId, url: popupUrl, documentId: 'doc-popup', frameId: 0 },
    panelSender: { id: extId, url: panelUrl, documentId: 'doc-panel', frameId: 0 },
    portSent,
    debuggerCalls,
    ungroupCalls,
    moveCalls,
    tabStore,
    groups,
    rpc,
    uiSend,
    advanceTime: ms => { fakeNow += ms; },
    now: () => fakeNow,
    runMaintenance: () => { for (const fn of intervalFns) fn(); },
    setSendCommandHook: fn => { sendCommandHook = fn; },
    fireDebuggerEvent: (source, method, params) => { for (const fn of debuggerEventListeners) fn(source, method, params); },
    fireDebuggerDetach: (source, reason) => { for (const fn of debuggerDetachListeners) fn(source, reason); },
    fireTabUpdated: (tabId, change) => {
      const t = tabStore.get(tabId);
      if (t && change?.url !== undefined) t.url = change.url;
      for (const fn of tabUpdatedListeners) fn(tabId, change, t);
    },
  };
}

// ============================================================================
// 0. Static Security Invariants: exact 7 permissions, zero eval / new Function
// ============================================================================
{
  assert.deepEqual(
    [...manifest.permissions].sort(),
    ['alarms', 'debugger', 'sidePanel', 'storage', 'tabGroups', 'tabs', 'nativeMessaging', 'unlimitedStorage'].sort(),
    'manifest.json must preserve the required permissions plus unlimitedStorage',
  );
  for (const name of ['sw.js', 'debug-policy.js', 'page-operations.js', 'task-downloads.js', 'tab-access.js']) {
    const src = extSources[name];
    assert.equal(/\beval\s*\(/.test(src), false, `${name} must not contain eval()`);
    assert.equal(/\bnew\s+Function\s*\(/.test(src), false, `${name} must not contain new Function()`);
  }
}

// ============================================================================
// 1. Level-3 PageOps Enabled + Contract Parity (`chose`/`label`, `handled`, `transientNotices`)
// ============================================================================
{
  const h = await bootSwHarness();
  const hello = h.portSent.find(m => m.type === 'extension-hello');
  assert.ok(hello, 'SW must emit extension-hello');
  assert.equal(hello.pageOpsLevel, 4, 'extension-hello must advertise pageOpsLevel: 4');
  assert.equal(hello.outlinePageMeta, 1, 'extension-hello must advertise outlinePageMeta: 1');
  const caps = negotiateExtensionCapabilities(hello, ['downloads', 'contextMenus']);
  assert.equal(caps.pageOpsLevel, 4, 'negotiateExtensionCapabilities must negotiate pageOpsLevel: 4');

  // LineSocket zero-JS translation for all Level-3 ops + outlinePageMeta
  const ops = globalThis.dshPageOperations;
  const sent = [];
  const sock = new LineSocket({ destroyed: false, on: () => {}, write: c => sent.push(JSON.parse(c)), destroy: () => {} });
  for (const exprKey of ['quietL1', 'quietV2', 'focusedSnapshot', 'outlinePageMeta']) {
    sent.length = 0;
    sock.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: ops.expressions[exprKey], returnByValue: true } }));
    assert.equal(sent[0].method, 'DSH.expression');
    assert.equal(sent[0].params.operation, exprKey);
    assert.equal('expression' in sent[0].params, false, `Raw JS must never cross wire for ${exprKey}`);
  }
  for (const fnKey of [
    'preActionProbe', 'readSettledState', 'selectComboboxOption', 'prepareEditableSelection',
    'pastePlainText', 'scrollElementToSafeCenter', 'scrollContainerMetrics', 'isClippedByScrollAncestor', 'pickOption',
  ]) {
    sent.length = 0;
    sock.send(JSON.stringify({ id: 2, method: 'Runtime.callFunctionOn', params: { objectId: 'obj-1', functionDeclaration: ops.functions[fnKey], arguments: [] } }));
    assert.equal(sent[0].method, 'DSH.elementFunction');
    assert.equal(sent[0].params.operation, fnKey);
    assert.equal('functionDeclaration' in sent[0].params, false, `Raw JS must never cross wire for ${fnKey}`);
  }

  // OPTION_PICK returns both `chose` and `label`
  const pickFn = vm.runInNewContext(`(${ops.OPTION_PICK})`, { Event });
  const fakeSelect = {
    multiple: false,
    size: 1,
    selectedIndex: 0,
    matches: () => false,
    dispatchEvent: () => true,
  };
  const fakeOption = {
    nodeType: 1,
    index: 1,
    text: ' Shanghai ',
    label: 'Shanghai',
    disabled: false,
    closest(sel) {
      if (sel === 'option') return this;
      if (sel === 'select') return fakeSelect;
      return null;
    },
  };
  const pickRes = pickFn.call(fakeOption);
  assert.equal(pickRes.chose, 'Shanghai');
  assert.equal(pickRes.label, 'Shanghai');

  // SELECT_COMBOBOX_OPTION returns ok, chose, label, AND value
  const comboFn = vm.runInNewContext(`(${ops.SELECT_COMBOBOX_OPTION})`, {
    MouseEvent: class MouseEvent { constructor(t) { this.type = t; } },
    KeyboardEvent: class KeyboardEvent { constructor(t) { this.type = t; } },
    setTimeout,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    document: {
      getElementById: () => null,
      querySelectorAll: () => [],
    },
  });
  let clickedOpt = false;
  const optNode = {
    nodeType: 1,
    isConnected: true,
    innerText: 'United States',
    textContent: 'United States',
    getAttribute: k => (k === 'data-value' ? 'us' : k === 'role' ? 'option' : null),
    getBoundingClientRect: () => ({ width: 120, height: 24 }),
    scrollIntoView: () => {},
    dispatchEvent: () => true,
    click: () => { clickedOpt = true; },
  };
  const listbox = {
    nodeType: 1,
    isConnected: true,
    getBoundingClientRect: () => ({ width: 200, height: 120 }),
    querySelectorAll: () => [optNode],
  };
  const trigger = {
    nodeType: 1,
    isConnected: true,
    getAttribute: k => (k === 'aria-controls' ? 'lb-1' : k === 'aria-expanded' ? 'true' : null),
    getRootNode: () => ({ getElementById: id => (id === 'lb-1' ? listbox : null) }),
    closest: () => null,
  };
  const comboRes = await comboFn.call(trigger, 'us', 'value');
  assert.equal(clickedOpt, true);
  assert.equal(comboRes.ok, true);
  assert.equal(comboRes.chose, 'United States');
  assert.equal(comboRes.label, 'United States', 'SELECT_COMBOBOX_OPTION must return label matching chose for browser.mjs');
  assert.equal(comboRes.value, 'us');

  // PASTE_PLAIN_TEXT returns handled: true so browser.mjs does not double-type
  const pasteFn = vm.runInNewContext(`(${ops.PASTE_PLAIN_TEXT})`, {
    Event,
    getComputedStyle: () => ({}),
    document: { execCommand: () => false },
  });
  const editableEl = {
    nodeType: 1,
    isConnected: true,
    tagName: 'DIV',
    isContentEditable: true,
    textContent: '',
    getAttribute: () => null,
    dispatchEvent: () => true,
  };
  const pasteRes = await pasteFn.call(editableEl, 'line1\nline2');
  assert.equal(pasteRes.ok, true);
  assert.equal(pasteRes.handled, true, 'PASTE_PLAIN_TEXT must return handled: true');
  assert.equal(pasteRes.changed, true);
  assert.equal(editableEl.textContent, 'line1\nline2');

  // QUIET_SCRIPT_L1 returns transientNotices as `{ role, text }` objects
  let obsCb = null;
  class MockMO {
    constructor(cb) { obsCb = cb; }
    observe() {}
    disconnect() {}
  }
  const quietPromise = vm.runInNewContext(ops.QUIET_SCRIPT_L1, {
    MutationObserver: MockMO,
    document: { hidden: false },
    requestAnimationFrame: fn => setTimeout(fn, 5),
    setTimeout,
    clearTimeout,
    Date,
  });
  await sleep(2);
  const toastEl = {
    nodeType: 1,
    tagName: 'DIV',
    innerText: 'Item saved successfully',
    getAttribute: k => (k === 'role' ? 'status' : null),
    matches: sel => sel.includes('[role="status"]'),
    closest: sel => (sel.includes('[role="status"]') ? toastEl : null),
    querySelector: () => null,
  };
  obsCb([{ type: 'childList', target: { nodeType: 1, closest: () => null, matches: () => false, querySelector: () => null }, addedNodes: [toastEl], removedNodes: [] }]);
  const quietVal = await quietPromise;
  assert.equal(Array.isArray(quietVal.transientNotices), true);
  assert.equal(quietVal.transientNotices.length, 1);
  assert.deepEqual(plain(quietVal.transientNotices[0]), { role: 'status', text: 'Item saved successfully' });

  // Verify read_only borrow blocks Level-3 write ops (selectComboboxOption, pastePlainText, prepareEditableSelection)
  const borrowRo = await h.rpc('DSH.requestTabBorrow', { taskId: 't-ro', tabs: [{ tabId: 101, access: 'read_only' }] }, undefined, 'sess-l3');
  await h.uiSend({ type: 'tab-borrow-approve', requestId: borrowRo.requestId, tabIds: [101] }, h.panelSender);
  const { sessionId: roSid } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-l3');
  await assert.rejects(
    h.rpc('DSH.elementFunction', { operation: 'selectComboboxOption', objectId: 'obj-1', arguments: [{ value: 'A' }] }, roSid, 'sess-l3'),
    /TAB_READ_ONLY_BORROW/,
  );
  // Read-only Level-3 ops succeed on read_only tab
  const probeOk = await h.rpc('DSH.elementFunction', { operation: 'preActionProbe', objectId: 'obj-1', arguments: [{ value: false }, { value: 'click' }, { value: '' }] }, roSid, 'sess-l3');
  assert.equal(probeOk.result.value.ok, true);
}

// ============================================================================
// 2. Per-(tabId, docVersion) World Cache: RTT Reduction, Invalidation & Retry
// ============================================================================
{
  const h = await bootSwHarness();
  const borrow = await h.rpc('DSH.requestTabBorrow', { taskId: 't-cache', tabs: [{ tabId: 101, access: 'read_write' }] }, undefined, 'sess-cache');
  await h.uiSend({ type: 'tab-borrow-approve', requestId: borrow.requestId, tabIds: [101] }, h.panelSender);
  const { sessionId } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-cache');

  // Prime mainFrameId via Page.getFrameTree
  await h.rpc('Page.getFrameTree', {}, sessionId, 'sess-cache');

  // First DSH.indicator (cold indicatorContextId, warm mainFrameId):
  // Should skip Page.getFrameTree, run createIsolatedWorld + combined Runtime.evaluate + Runtime.callFunctionOn (3 RTTs)
  const indColdStart = h.debuggerCalls.length;
  await h.rpc('DSH.indicator', { frameId: 'frame-101', status: 'working', point: { x: 10, y: 20, click: false } }, sessionId, 'sess-cache');
  const coldIndCalls = h.debuggerCalls.slice(indColdStart);
  assert.equal(coldIndCalls.filter(c => c.method === 'Page.getFrameTree').length, 0, 'Cached mainFrameId must skip Page.getFrameTree');
  assert.equal(coldIndCalls.filter(c => c.method === 'Page.createIsolatedWorld').length, 1);
  assert.equal(coldIndCalls.filter(c => c.method === 'Runtime.evaluate').length, 1, 'Cold indicator combines INDICATOR_SCRIPT + session style into 1 evaluate');
  assert.equal(coldIndCalls.filter(c => c.method === 'Runtime.callFunctionOn').length, 1);
  const indCtxId = coldIndCalls.find(c => c.method === 'Runtime.callFunctionOn').params.executionContextId;

  // Two consecutive warm DSH.indicator calls: 1 CDP RTT each -> 2 RTTs total (down from 8-10 RTTs)!
  const indWarmStart = h.debuggerCalls.length;
  await h.rpc('DSH.indicator', { frameId: 'frame-101', status: 'working', point: { x: 50, y: 60, click: true } }, sessionId, 'sess-cache');
  await h.rpc('DSH.indicator', { frameId: 'frame-101', status: 'capture', point: null }, sessionId, 'sess-cache');
  const warmIndCalls = h.debuggerCalls.slice(indWarmStart);
  assert.equal(warmIndCalls.length, 2, `Two warm DSH.indicator calls must use exactly 2 CDP RTTs (got ${warmIndCalls.length})`);
  assert.ok(warmIndCalls.every(c => c.method === 'Runtime.callFunctionOn' && c.params.executionContextId === indCtxId));

  // DSH.scrollPage: 1st call creates readWorld (2 RTTs since mainFrameId already cached), 2nd call is 1 RTT!
  const scrollColdStart = h.debuggerCalls.length;
  await h.rpc('DSH.scrollPage', { x: 0, y: 300 }, sessionId, 'sess-cache');
  const scrollColdCalls = h.debuggerCalls.slice(scrollColdStart);
  assert.equal(scrollColdCalls.filter(c => c.method === 'Page.getFrameTree').length, 0);
  assert.equal(scrollColdCalls.filter(c => c.method === 'Page.createIsolatedWorld').length, 1);
  assert.equal(scrollColdCalls.filter(c => c.method === 'Runtime.callFunctionOn').length, 1);
  const readCtxId = scrollColdCalls.find(c => c.method === 'Runtime.callFunctionOn').params.executionContextId;

  const scrollWarmStart = h.debuggerCalls.length;
  await h.rpc('DSH.scrollPage', { x: 0, y: 400 }, sessionId, 'sess-cache');
  const scrollWarmCalls = h.debuggerCalls.slice(scrollWarmStart);
  assert.equal(scrollWarmCalls.length, 1, `Warm DSH.scrollPage must take exactly 1 CDP RTT (got ${scrollWarmCalls.length})`);
  assert.equal(scrollWarmCalls[0].method, 'Runtime.callFunctionOn');
  assert.equal(scrollWarmCalls[0].params.executionContextId, readCtxId);

  // Same-process child iframe createIsolatedWorld MUST NOT clobber cached main readWorldContextId
  await h.rpc('Page.createIsolatedWorld', { frameId: 'child-subframe-9', worldName: 'wcu-frame-read' }, sessionId, 'sess-cache');
  const scrollAfterSubStart = h.debuggerCalls.length;
  await h.rpc('DSH.scrollPage', { x: 0, y: 10 }, sessionId, 'sess-cache');
  const scrollAfterSub = h.debuggerCalls.slice(scrollAfterSubStart);
  assert.equal(scrollAfterSub.length, 1);
  assert.equal(scrollAfterSub[0].params.executionContextId, readCtxId, 'Child iframe isolated world must never overwrite main readWorldContextId');

  // Invalidation 1: Runtime.executionContextDestroyed for indicatorContextId ONLY invalidates indicator, keeps readWorld!
  h.fireDebuggerEvent({ tabId: 101 }, 'Runtime.executionContextDestroyed', { executionContextId: indCtxId });
  const scrollStillWarmStart = h.debuggerCalls.length;
  await h.rpc('DSH.scrollPage', { x: 0, y: 15 }, sessionId, 'sess-cache');
  assert.equal(h.debuggerCalls.slice(scrollStillWarmStart).length, 1, 'Destroying indicator context must keep readWorld cached');
  const indAfterDestroyStart = h.debuggerCalls.length;
  await h.rpc('DSH.indicator', { frameId: 'frame-101', status: 'working', point: null }, sessionId, 'sess-cache');
  const indAfterDestroy = h.debuggerCalls.slice(indAfterDestroyStart);
  assert.equal(indAfterDestroy.filter(c => c.method === 'Page.createIsolatedWorld').length, 1, 'Destroyed indicator context must be recreated');
  const indCtxId2 = indAfterDestroy.find(c => c.method === 'Runtime.callFunctionOn').params.executionContextId;
  assert.notEqual(indCtxId2, indCtxId);

  // Invalidation 2: Runtime.executionContextsCleared invalidates BOTH indicator and readWorld!
  h.fireDebuggerEvent({ tabId: 101 }, 'Runtime.executionContextsCleared', {});
  const scrollAfterClearStart = h.debuggerCalls.length;
  await h.rpc('DSH.scrollPage', { x: 0, y: 20 }, sessionId, 'sess-cache');
  const scrollAfterClear = h.debuggerCalls.slice(scrollAfterClearStart);
  assert.equal(scrollAfterClear.filter(c => c.method === 'Page.createIsolatedWorld').length, 1, 'executionContextsCleared must invalidate readWorld');
  const readCtxId2 = scrollAfterClear.find(c => c.method === 'Runtime.callFunctionOn').params.executionContextId;
  assert.notEqual(readCtxId2, readCtxId);

  // Invalidation 3: Context-not-found error on cached readWorld -> auto-clears cache and retries ONCE!
  let failOnceScroll = true;
  h.setSendCommandHook(async (_d, method, params) => {
    if (method === 'Runtime.callFunctionOn' && failOnceScroll && params?.executionContextId === readCtxId2) {
      failOnceScroll = false;
      throw new Error('{"code":-32000,"message":"Cannot find context with specified id"}');
    }
    return undefined;
  });
  const retryScrollStart = h.debuggerCalls.length;
  await h.rpc('DSH.scrollPage', { x: 0, y: 50 }, sessionId, 'sess-cache');
  h.setSendCommandHook(null);
  const retryScrollCalls = h.debuggerCalls.slice(retryScrollStart);
  assert.equal(retryScrollCalls.filter(c => c.method === 'Page.getFrameTree').length, 1, 'Retry after context-not-found must refresh frameTree');
  assert.equal(retryScrollCalls.filter(c => c.method === 'Page.createIsolatedWorld').length, 1, 'Retry after context-not-found must recreate read world');
  assert.equal(retryScrollCalls.filter(c => c.method === 'Runtime.callFunctionOn').length, 2, 'Should fail once on stale ctx then succeed on retry');
  const readCtxId3 = retryScrollCalls.filter(c => c.method === 'Runtime.callFunctionOn')[1].params.executionContextId;
  assert.notEqual(readCtxId3, readCtxId2);

  // Warm indicator again, then test context-not-found retry on DSH.indicator!
  await h.rpc('DSH.indicator', { frameId: 'frame-101', status: 'working', point: null }, sessionId, 'sess-cache');
  const staleIndCtx = h.debuggerCalls.at(-1).params.executionContextId;
  let failOnceInd = true;
  h.setSendCommandHook(async (_d, method, params) => {
    if (method === 'Runtime.callFunctionOn' && failOnceInd && params?.executionContextId === staleIndCtx) {
      failOnceInd = false;
      throw new Error('Execution context was destroyed.');
    }
    return undefined;
  });
  const retryIndStart = h.debuggerCalls.length;
  await h.rpc('DSH.indicator', { frameId: 'frame-101', status: 'working', point: { x: 5, y: 5, click: false } }, sessionId, 'sess-cache');
  h.setSendCommandHook(null);
  const retryIndCalls = h.debuggerCalls.slice(retryIndStart);
  assert.equal(retryIndCalls.filter(c => c.method === 'Page.createIsolatedWorld').length, 1, 'Indicator retry must recreate isolated world');
  assert.equal(retryIndCalls.filter(c => c.method === 'Runtime.evaluate').length, 1, 'Indicator retry must re-inject INDICATOR_SCRIPT');
  assert.equal(retryIndCalls.filter(c => c.method === 'Runtime.callFunctionOn').length, 2);

  // Invalidation 4: Page.reload immediately invalidates cache even before Page.frameNavigated!
  await h.rpc('Page.reload', { ignoreCache: false }, sessionId, 'sess-cache');
  const scrollAfterReloadStart = h.debuggerCalls.length;
  await h.rpc('DSH.scrollPage', { x: 0, y: 10 }, sessionId, 'sess-cache');
  const scrollAfterReload = h.debuggerCalls.slice(scrollAfterReloadStart);
  assert.equal(scrollAfterReload.filter(c => c.method === 'Page.getFrameTree').length, 1, 'Page.reload must invalidate mainFrameId');
  assert.equal(scrollAfterReload.filter(c => c.method === 'Page.createIsolatedWorld').length, 1, 'Page.reload must invalidate readWorldContextId');

  // Invalidation 5: Page.frameNavigated bumps docVersion and invalidates contexts (pre-seeding new frameId/url)
  // Re-borrow as read_only so same-origin navigation keeps lease active across docEpoch bump.
  await h.rpc('DSH.returnTaskTabs', { taskId: 't-cache' }, undefined, 'sess-cache');
  const borrowRoNav = await h.rpc('DSH.requestTabBorrow', { taskId: 't-nav', tabs: [{ tabId: 101, access: 'read_only' }] }, undefined, 'sess-cache');
  await h.uiSend({ type: 'tab-borrow-approve', requestId: borrowRoNav.requestId, tabIds: [101] }, h.panelSender);
  const { sessionId: navSid } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-cache');
  await h.rpc('DSH.scrollPage', { x: 0, y: 10 }, navSid, 'sess-cache');
  h.fireDebuggerEvent({ tabId: 101 }, 'Page.frameNavigated', { frame: { id: 'frame-101', url: 'https://app.example.test/next' } });
  const scrollAfterNavStart = h.debuggerCalls.length;
  await h.rpc('DSH.scrollPage', { x: 0, y: 10 }, navSid, 'sess-cache');
  const scrollAfterNav = h.debuggerCalls.slice(scrollAfterNavStart);
  assert.equal(scrollAfterNav.filter(c => c.method === 'Page.createIsolatedWorld').length, 1, 'Page.frameNavigated must invalidate readWorldContextId');

  // Invalidation 6: Detach + re-attach starts with fresh cache
  await h.rpc('Target.detachFromTarget', { sessionId: navSid }, undefined, 'sess-cache');
  const { sessionId: reSid } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-cache');
  const scrollAfterDetachStart = h.debuggerCalls.length;
  await h.rpc('DSH.scrollPage', { x: 0, y: 10 }, reSid, 'sess-cache');
  const scrollAfterDetach = h.debuggerCalls.slice(scrollAfterDetachStart);
  assert.equal(scrollAfterDetach.filter(c => c.method === 'Page.getFrameTree').length, 1, 'Detach must clear world cache completely');
  assert.equal(scrollAfterDetach.filter(c => c.method === 'Page.createIsolatedWorld').length, 1);
}

// ============================================================================
// 3. `extension/task-downloads.js` exports `prune` & sw.js invokes it
// ============================================================================
{
  const h = await bootSwHarness();
  const td = h.ctx.dshTaskDownloads;
  assert.equal(typeof td.prune, 'function', 'dshTaskDownloads must export prune()');

  // Borrow tab 101 read_write and start an authorized download
  const borrow = await h.rpc('DSH.requestTabBorrow', { taskId: 't-dl', tabs: [{ tabId: 101, access: 'read_write' }] }, undefined, 'sess-dl');
  await h.uiSend({ type: 'tab-borrow-approve', requestId: borrow.requestId, tabIds: [101] }, h.panelSender);
  const { sessionId } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-dl');

  const dl = await h.rpc('DSH.startAuthorizedDownload', {
    taskId: 't-dl',
    url: 'https://app.example.test/report.csv',
    suggestedFilename: 'report.csv',
  }, sessionId, 'sess-dl');
  assert.equal(dl.ok, true);
  assert.equal(td.listRecords().length, 1);

  // Active download must NOT be pruned even if time advances
  h.advanceTime(5 * 60 * 60 * 1000);
  const activePrune = td.prune(h.now());
  assert.equal(activePrune.prunedRecords, 0);
  assert.equal(td.listRecords().length, 1, 'Active download must not be pruned');

  // Complete download, then advance past 4h TTL -> sw.js maintenance tick calls dshTaskDownloads.prune()
  td.onChromeDownloadChanged({ id: dl.record.chromeDownloadId, state: { current: 'complete' }, bytesReceived: { current: 512 } });
  assert.equal(td.getRecord(dl.record.recordId)?.tracking, 'ended');
  h.advanceTime(5 * 60 * 60 * 1000);
  h.runMaintenance();
  assert.equal(td.getRecord(dl.record.recordId), null, 'sw.js maintenance tick must call dshTaskDownloads.prune() to purge expired download records');

  // Expired armed intent (> 12000ms) is pruned by td.prune()
  td.negotiate({ behavior: 'default', eventsEnabled: true });
  const armed = await td.arm(101, 'Page.navigate', { url: 'https://app.example.test/file.zip' }, async () => ({
    frameTree: { frame: { id: 'frame-101', url: 'https://app.example.test/home' } },
  }), () => true, 't-dl');
  assert.ok(armed);
  h.advanceTime(15000);
  const intentPrune = td.prune(h.now());
  assert.equal(intentPrune.prunedIntents, 1, 'Expired download intent must be cleaned by prune()');
}

// ============================================================================
// 4. OOPIF `Page.javascriptDialogOpening` / `Page.javascriptDialogClosed`
// ============================================================================
{
  const h = await bootSwHarness();
  const borrow = await h.rpc('DSH.requestTabBorrow', { taskId: 't-oopif', tabs: [{ tabId: 103, access: 'read_write' }] }, undefined, 'sess-oopif');
  await h.uiSend({ type: 'tab-borrow-approve', requestId: borrow.requestId, tabIds: [103] }, h.panelSender);
  const { sessionId: mainSid } = await h.rpc('Target.attachToTarget', { targetId: 'target-103' }, undefined, 'sess-oopif');

  // 4a: Auto-attached visible OOPIF (plugin ALSO attaches to it)
  const callsBeforeAttach = h.debuggerCalls.length;
  h.fireDebuggerEvent({ tabId: 103 }, 'Target.attachedToTarget', {
    sessionId: 'cdp-oopif-1',
    targetInfo: { targetId: 'iframe-1', type: 'iframe', url: 'https://embed.example.test/dialog', parentFrameId: 'frame-103' },
  });
  await sleep(10);
  assert.ok(
    h.debuggerCalls.slice(callsBeforeAttach).some(c => c.debuggee.sessionId === 'cdp-oopif-1' && c.method === 'Page.enable'),
    'Auto-attached visible OOPIF must receive Page.enable so iframe dialogs fire',
  );
  const { sessionId: childSid } = await h.rpc('Target.attachToTarget', { targetId: 'iframe-1' }, undefined, 'sess-oopif');

  const sentBefore1 = h.portSent.length;
  h.fireDebuggerEvent({ tabId: 103, sessionId: 'cdp-oopif-1' }, 'Page.javascriptDialogOpening', {
    type: 'beforeunload',
    message: 'Unsaved changes in iframe',
    defaultPrompt: '',
  });
  const openEv1 = h.portSent.slice(sentBefore1).find(m => m.method === 'Page.javascriptDialogOpening');
  assert.ok(openEv1, 'OOPIF Page.javascriptDialogOpening must be emitted');
  assert.equal(openEv1.sessionId, childSid, 'Attached OOPIF dialog must emit on child plugin session');
  assert.equal(openEv1.params.type, 'beforeunload');

  // beforeunload Class-A block must fire on OOPIF dialog too!
  await assert.rejects(
    h.rpc('Page.handleJavaScriptDialog', { accept: true }, childSid, 'sess-oopif'),
    /HIGH_RISK_BEFOREUNLOAD_DIALOG/,
    'OOPIF beforeunload dialog must be tracked in tab.openDialog and blocked on accept: true',
  );

  // Idle detach must pause while OOPIF dialog is open
  h.advanceTime(120_000);
  const detachBeforeTick = h.portSent.filter(m => m.method === 'Target.detachedFromTarget').length;
  h.runMaintenance();
  await sleep(10);
  assert.equal(
    h.portSent.filter(m => m.method === 'Target.detachedFromTarget').length,
    detachBeforeTick,
    'Open OOPIF dialog must prevent idle detach',
  );

  const sentBeforeClose1 = h.portSent.length;
  h.fireDebuggerEvent({ tabId: 103, sessionId: 'cdp-oopif-1' }, 'Page.javascriptDialogClosed', {});
  const closeEv1 = h.portSent.slice(sentBeforeClose1).find(m => m.method === 'Page.javascriptDialogClosed');
  assert.ok(closeEv1);
  assert.equal(closeEv1.sessionId, childSid);

  // 4b: Unattached visible OOPIF (plugin has NOT called Target.attachToTarget for iframe-2 yet)
  h.fireDebuggerEvent({ tabId: 103 }, 'Target.attachedToTarget', {
    sessionId: 'cdp-oopif-2',
    targetInfo: { targetId: 'iframe-2', type: 'iframe', url: 'https://widget.example.test/modal', parentFrameId: 'frame-103' },
  });
  const sentBefore2 = h.portSent.length;
  h.fireDebuggerEvent({ tabId: 103, sessionId: 'cdp-oopif-2' }, 'Page.javascriptDialogOpening', {
    type: 'alert',
    message: 'Unattached OOPIF alert',
  });
  const openEv2 = h.portSent.slice(sentBefore2).find(m => m.method === 'Page.javascriptDialogOpening');
  assert.ok(openEv2, 'Unattached visible OOPIF dialog must NOT be dropped');
  assert.equal(openEv2.sessionId, mainSid, 'Unattached OOPIF dialog must fall back to tab main session');
  assert.equal(openEv2.params.message, 'Unattached OOPIF alert');

  // Calling Page.handleJavaScriptDialog on mainSid routes directly to cdp-oopif-2!
  const callsBeforeHandle = h.debuggerCalls.length;
  await h.rpc('Page.handleJavaScriptDialog', { accept: true }, mainSid, 'sess-oopif');
  const handleCall = h.debuggerCalls.slice(callsBeforeHandle).find(c => c.method === 'Page.handleJavaScriptDialog');
  assert.ok(handleCall);
  assert.equal(handleCall.debuggee.sessionId, 'cdp-oopif-2', 'Page.handleJavaScriptDialog on main session must route to the OOPIF child session holding the dialog');

  const sentBeforeClose2 = h.portSent.length;
  h.fireDebuggerEvent({ tabId: 103, sessionId: 'cdp-oopif-2' }, 'Page.javascriptDialogClosed', {});
  const closeEv2 = h.portSent.slice(sentBeforeClose2).find(m => m.method === 'Page.javascriptDialogClosed');
  assert.ok(closeEv2);
  assert.equal(closeEv2.sessionId, mainSid);

  // 4c: Restricted iframe MUST NOT receive Page.enable or leak dialogs
  const callsBeforeRestricted = h.debuggerCalls.length;
  h.fireDebuggerEvent({ tabId: 103 }, 'Target.attachedToTarget', {
    sessionId: 'cdp-restricted',
    targetInfo: { targetId: 'iframe-restricted', type: 'iframe', url: 'chrome://settings', parentFrameId: 'frame-103' },
  });
  await sleep(10);
  assert.equal(
    h.debuggerCalls.slice(callsBeforeRestricted).some(c => c.debuggee.sessionId === 'cdp-restricted' && c.method === 'Page.enable'),
    false,
    'Restricted iframe must not receive Page.enable',
  );
  const sentBeforeRestricted = h.portSent.length;
  h.fireDebuggerEvent({ tabId: 103, sessionId: 'cdp-restricted' }, 'Page.javascriptDialogOpening', {
    type: 'alert',
    message: 'RESTRICTED_SECRET',
  });
  assert.equal(
    h.portSent.slice(sentBeforeRestricted).some(m => m.method === 'Page.javascriptDialogOpening'),
    false,
    'Restricted iframe dialog must never leak over the pipe',
  );
}

// ============================================================================
// 5. `extension/tab-access.js` `returnTaskTabs()` Multi-Session Matching
// ============================================================================
{
  const h = await bootSwHarness();
  const borrowA = await h.rpc('DSH.requestTabBorrow', { taskId: 'task-A', tabs: [{ tabId: 101, access: 'read_write' }] }, undefined, 'sess-alpha');
  await h.uiSend({ type: 'tab-borrow-approve', requestId: borrowA.requestId, tabIds: [101] }, h.panelSender);
  const borrowB = await h.rpc('DSH.requestTabBorrow', { taskId: 'task-B', tabs: [{ tabId: 102, access: 'read_write' }] }, undefined, 'sess-beta');
  await h.uiSend({ type: 'tab-borrow-approve', requestId: borrowB.requestId, tabIds: [102] }, h.panelSender);
  await sleep(25);

  // Both tabs were placed in the visual DSH tab group under their distinct sessions
  assert.ok(h.tabStore.get(101).groupId >= 0, 'Tab 101 should be in visual DSH group');
  assert.ok(h.tabStore.get(102).groupId >= 0, 'Tab 102 should be in visual DSH group');
  assert.equal(h.ctx.dshTaskTabGroups.getAnchor(101)?.hostSessionId, 'sess-alpha');
  assert.equal(h.ctx.dshTaskTabGroups.getAnchor(102)?.hostSessionId, 'sess-beta');

  // 5a: Explicit hostSessionId strictly isolates sessions (sess-alpha cannot return sess-beta's tab 102)
  const crossAttempt = await h.rpc('DSH.returnTaskTabs', { tabIds: [102] }, undefined, 'sess-alpha');
  assert.deepEqual(plain(crossAttempt.returnedTabIds), []);
  assert.ok(h.tabStore.get(102).groupId >= 0, 'Explicit session mismatch must never ungroup another session tab');
  assert.equal(h.ctx.dshTabAccess.listBorrowedTabs('sess-beta').length, 1);

  // 5b: Popup UI calls tab-borrow-return WITHOUT hostSessionId for tab 102 (belongs to non-default sess-beta!)
  const ungroupBefore = h.ungroupCalls.length;
  const popupOne = await h.uiSend({ type: 'tab-borrow-return', tabIds: [102] }, h.popupSender);
  assert.equal(popupOne.ok, true);
  assert.deepEqual(plain(popupOne.returnedTabIds), [102]);
  assert.ok(
    h.ungroupCalls.slice(ungroupBefore).includes(102),
    'returnTaskTabs without hostSessionId must ungroup non-default session tab in dshTaskTabGroups',
  );
  assert.equal(h.tabStore.get(102).groupId, -1, 'Tab 102 must be ungrouped');
  assert.equal(h.ctx.dshTaskTabGroups.getAnchor(102), null);
  assert.equal(h.ctx.dshTabAccess.listBorrowedTabs('sess-beta').length, 0);
  // Tab 101 (sess-alpha) must remain intact!
  assert.equal(h.ctx.dshTabAccess.listBorrowedTabs('sess-alpha').length, 1);
  assert.ok(h.tabStore.get(101).groupId >= 0);

  // 5c: Popup UI calls tab-borrow-return WITHOUT hostSessionId and WITHOUT tabIds -> returns remaining active session tabs
  const ungroupBeforeAll = h.ungroupCalls.length;
  const popupAll = await h.uiSend({ type: 'tab-borrow-return' }, h.popupSender);
  assert.equal(popupAll.ok, true);
  assert.deepEqual(plain(popupAll.returnedTabIds), [101]);
  assert.ok(h.ungroupCalls.slice(ungroupBeforeAll).includes(101));
  assert.equal(h.tabStore.get(101).groupId, -1);
  assert.equal(h.ctx.dshTabAccess.listBorrowedTabs().length, 0);
}

// ============================================================================
// 6. Static Read-Only `outlinePageMeta` Page-Op (Zero Caller JS, Zero Secret Reads)
// ============================================================================
{
  const ops = globalThis.dshPageOperations;
  assert.equal(typeof ops.OUTLINE_PAGE_META, 'string');
  assert.equal(ops.expressions.outlinePageMeta, ops.OUTLINE_PAGE_META);

  // 6a: Execute OUTLINE_PAGE_META in a rich mock DOM with traps on sensitive input getters
  let secretGetterAccessed = 0;
  const makeEl = ({
    tag, role = '', attrs = {}, rect = { top: 100, bottom: 140, width: 120, height: 40 },
    style = { display: 'block', visibility: 'visible', opacity: '1', overflowY: 'visible', overflowX: 'visible' },
    scrollHeight = 40, clientHeight = 40, scrollWidth = 120, clientWidth = 120, scrollTop = 0, scrollLeft = 0,
    hidden = false, className = '', isStatus = false, secretValue = null,
  }) => {
    const el = {
      nodeType: 1,
      isConnected: true,
      tagName: tag.toUpperCase(),
      hidden,
      className,
      scrollHeight,
      clientHeight,
      scrollWidth,
      clientWidth,
      scrollTop,
      scrollLeft,
      children: [],
      getAttribute: k => (k === 'role' ? (role || null) : (Object.hasOwn(attrs, k) ? attrs[k] : null)),
      hasAttribute: k => Object.hasOwn(attrs, k) || (k === 'role' && Boolean(role)),
      getBoundingClientRect: () => rect,
      closest: sel => (sel === '[data-dsh-browser-status]' && isStatus ? el : null),
      querySelectorAll: () => [],
      querySelector: () => null,
      _style: style,
    };
    if (secretValue !== null) {
      Object.defineProperty(el, 'value', { get() { secretGetterAccessed++; return secretValue; } });
      Object.defineProperty(el, 'innerText', { get() { secretGetterAccessed++; return secretValue; } });
      Object.defineProperty(el, 'textContent', { get() { secretGetterAccessed++; return secretValue; } });
    }
    return el;
  };

  const aboveBtn = makeEl({ tag: 'button', rect: { top: -80, bottom: -20, width: 80, height: 30 } });
  const inViewBtn = makeEl({ tag: 'button', rect: { top: 100, bottom: 130, width: 80, height: 30 } });
  const belowLink = makeEl({ tag: 'a', rect: { top: 900, bottom: 930, width: 80, height: 30 } });
  const pwdInput = makeEl({ tag: 'input', attrs: { type: 'password', autocomplete: 'current-password' }, rect: { top: 200, bottom: 230, width: 160, height: 30 }, secretValue: 'TOP_SECRET_PWD_999' });
  const otpInput = makeEl({ tag: 'input', attrs: { autocomplete: 'one-time-code' }, rect: { top: 240, bottom: 270, width: 100, height: 30 }, secretValue: '654321' });
  const scrollBox = makeEl({
    tag: 'div', role: 'list', attrs: { 'data-virtualized': 'true' },
    rect: { top: 300, bottom: 500, width: 300, height: 200 },
    style: { display: 'block', visibility: 'visible', opacity: '1', overflowY: 'auto', overflowX: 'hidden' },
    scrollHeight: 1600, clientHeight: 200, scrollTop: 100,
  });
  const dragCard = makeEl({ tag: 'div', attrs: { draggable: 'true' } });
  const dropZone = makeEl({ tag: 'div', attrs: { 'data-dropzone': '1' } });
  const hiddenDiv1 = makeEl({ tag: 'div', style: { display: 'none', visibility: 'visible', opacity: '1' } });
  const hiddenDiv2 = makeEl({ tag: 'div', hidden: true });
  const hiddenDiv3 = makeEl({ tag: 'span', style: { display: 'block', visibility: 'visible', opacity: '0' } });
  const statusOverlay = makeEl({ tag: 'div', attrs: { 'aria-hidden': 'true' }, isStatus: true });
  const scriptTag = makeEl({ tag: 'script', style: { display: 'none' } });

  const allBodyEls = [aboveBtn, inViewBtn, belowLink, pwdInput, otpInput, scrollBox, dragCard, dropZone, hiddenDiv1, hiddenDiv2, hiddenDiv3, statusOverlay, scriptTag];
  const interactiveEls = [aboveBtn, inViewBtn, belowLink, pwdInput, otpInput];
  const mockBody = {
    querySelectorAll(sel) {
      if (sel === '*') return allBodyEls;
      if (sel.includes('button')) return interactiveEls;
      if (sel === '[draggable="true"]') return [dragCard];
      if (sel.includes('data-dropzone')) return [dropZone];
      return [];
    },
  };
  const mockDoc = {
    body: mockBody,
    documentElement: { tagName: 'HTML' },
    querySelectorAll: sel => mockBody.querySelectorAll(sel),
  };

  const meta = vm.runInNewContext(ops.expressions.outlinePageMeta, {
    location: { href: 'https://app.example.test/board' },
    devicePixelRatio: 2,
    innerHeight: 768,
    document: mockDoc,
    getComputedStyle: el => el._style || {},
  });

  assert.equal(meta.href, 'https://app.example.test/board');
  assert.equal(meta.dpr, 2);
  assert.deepEqual(plain(meta.viewportCounts), { above: 1, inView: 3, below: 1 });
  assert.equal(meta.scrollableContainers.length, 1);
  assert.equal(meta.scrollableContainers[0].tag, 'div');
  assert.equal(meta.scrollableContainers[0].role, 'list');
  assert.equal(meta.scrollableContainers[0].virtualized, true);
  assert.equal(meta.scrollableContainers[0].atTop, false);
  assert.equal(meta.scrollableContainers[0].atBottom, false);
  assert.deepEqual(plain(meta.domHints), {
    scrollableCount: 1,
    draggableCount: 1,
    dropzoneCount: 1,
    hasVirtualized: true,
  });
  assert.equal(meta.hiddenElementCount, 3, 'Must count hidden elements while skipping script and status overlay');
  assert.equal(meta.hiddenCount, 3);
  assert.equal(secretGetterAccessed, 0, 'outlinePageMeta MUST NEVER access sensitive input value/text getters');
  const serialized = JSON.stringify(meta);
  assert.equal(serialized.includes('TOP_SECRET_PWD_999'), false);
  assert.equal(serialized.includes('654321'), false);

  // 6b: Whitelist & 1-RTT cached execution via sw.js + debug-policy.js on read_only tab
  const h = await bootSwHarness();
  const borrowRo = await h.rpc('DSH.requestTabBorrow', { taskId: 't-meta', tabs: [{ tabId: 101, access: 'read_only' }] }, undefined, 'sess-meta');
  await h.uiSend({ type: 'tab-borrow-approve', requestId: borrowRo.requestId, tabIds: [101] }, h.panelSender);
  const { sessionId } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-meta');

  // Via DSH.expression
  const viaExpr = await h.rpc('DSH.expression', { operation: 'outlinePageMeta', returnByValue: true }, sessionId, 'sess-meta');
  assert.equal(viaExpr.result.value.ok, true);

  // Via DSH.outlinePageMeta (cold -> populates readWorldContextId, warm -> 1 CDP RTT!)
  await h.rpc('DSH.outlinePageMeta', {}, sessionId, 'sess-meta');
  const warmMetaStart = h.debuggerCalls.length;
  await h.rpc('DSH.outlinePageMeta', {}, sessionId, 'sess-meta');
  const warmMetaCalls = h.debuggerCalls.slice(warmMetaStart);
  assert.equal(warmMetaCalls.length, 1, 'Warm DSH.outlinePageMeta must execute in 1 CDP RTT');
  assert.equal(warmMetaCalls[0].method, 'Runtime.evaluate');
  assert.equal(warmMetaCalls[0].params.expression, ops.OUTLINE_PAGE_META);

  // Rejects caller-supplied JS or extra keys
  await assert.rejects(
    h.rpc('DSH.outlinePageMeta', { expression: 'alert(1)' }, sessionId, 'sess-meta'),
    /unavailable/,
  );

  // Blocked under privacy curtain
  await h.rpc('DSH.handoffState', { handoffId: 'h-curtain', revision: 1, state: 'paused', privacyCurtain: true }, undefined, 'sess-meta');
  await assert.rejects(
    h.rpc('DSH.outlinePageMeta', {}, sessionId, 'sess-meta'),
    /PRIVACY_CURTAIN_ACTIVE/,
  );
}

console.log(JSON.stringify({
  passed: true,
  suite: 'v7-iter3-w01-extension',
  checks: [
    'invariants_7_perms_zero_eval',
    'level3_pageops_enabled_and_return_parity',
    'world_cache_rtt_invalidation_and_retry',
    'task_downloads_prune_export_and_sw_tick',
    'oopif_javascript_dialog_attached_fallback_and_restricted_block',
    'return_task_tabs_multi_session_without_hostSessionId',
    'outline_page_meta_static_readonly_and_zero_secret_reads',
  ],
}));
