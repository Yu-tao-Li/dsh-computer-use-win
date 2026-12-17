// Wave 2.2 integration tests for Extension 0.2.0 core protocol wiring,
// whitelisted page primitives, 3-tier access & high-risk Class A/B guards,
// SW session persistence + canceled_by_user persistent lock, strict UI sender
// verification, diagnostics buffer, authorized downloads, context inbox,
// WebMCP read-only probe, Chinese IME suppression, and Named Pipe broker mux.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {
  BROKER_ERROR_CODES,
  EXTENSION_V020_COMMANDS,
  EXTENSION_V020_ELEMENT_FUNCTIONS,
  LineSocket,
  negotiateExtensionCapabilities,
  sanitizeHostDiag,
  serveExtension,
  supportsExtensionPolicy,
} from '../mcp/browser-extension.mjs';

const extRoot = new URL('../extension/', import.meta.url);
const readExt = name => readFile(new URL(name, extRoot), 'utf8');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const plain = value => JSON.parse(JSON.stringify(value));

function createMemoryStorageArea(initial = {}) {
  const data = new Map(Object.entries(initial));
  const accessLevels = [];
  return {
    data,
    accessLevels,
    async setAccessLevel(opts) { accessLevels.push(opts); },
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

// ============================================================================
// 1. Manifest 0.2.0: ZERO new required permissions, only +notifications optional
// ============================================================================
{
  const manifest = JSON.parse(await readExt('manifest.json'));
  assert.equal(manifest.version, '0.2.0');
  assert.deepEqual(
    [...manifest.permissions].sort(),
    ['alarms', 'debugger', 'nativeMessaging', 'sidePanel', 'storage', 'tabGroups', 'tabs', 'unlimitedStorage'],
    'Extension 0.2.0 must add only unlimitedStorage (local activity dashboard thumbnails)',
  );
  assert.deepEqual(
    [...manifest.optional_permissions].sort(),
    ['bookmarks', 'contextMenus', 'downloads', 'history', 'notifications', 'sessions', 'topSites'],
    'optional_permissions must only add notifications',
  );
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.optional_host_permissions, undefined);
  assert.equal(manifest.externally_connectable, undefined);
  assert.equal(manifest.permissions.includes('scripting'), false);
  assert.equal(manifest.permissions.includes('activeTab'), false);
  assert.equal(manifest.permissions.includes('<all_urls>'), false);
}

// ============================================================================
// 2. Full Extension 0.2.0 SW Sandbox Harness (shared storage across restarts)
// ============================================================================
async function bootSwHarness({
  localArea = createMemoryStorageArea({ allowed: true, profile: 'prof-v020' }),
  sessionArea = createMemoryStorageArea(),
  tabStore = new Map([
    [101, { id: 101, windowId: 1, index: 0, groupId: -1, pinned: false, url: 'https://docs.example.test/a', title: 'Docs A', incognito: false }],
    [102, { id: 102, windowId: 1, index: 1, groupId: -1, pinned: false, url: 'https://app.example.test/b', title: 'App B', incognito: false }],
    [103, { id: 103, windowId: 1, index: 2, groupId: -1, pinned: false, url: 'chrome://settings', title: 'Settings', incognito: false }],
  ]),
  optionalPermissions = new Set(['downloads', 'contextMenus']),
  initialNow = 1_700_000_000_000,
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

  let fakeNow = initialNow;
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [fakeNow])); }
    static now() { return fakeNow; }
  }

  const extId = 'ext-v020-test';
  const popupUrl = `chrome-extension://${extId}/popup.html`;
  const panelUrl = `chrome-extension://${extId}/library.html`;

  let activeTabId = 101;
  let nextOwnedTabId = 200;
  let nextDownloadId = 7000;
  let nextGroupId = 50;
  const tabGroupsStore = new Map();
  const portSent = [];
  const debuggerCalls = [];
  const attachCalls = [];
  const detachCalls = [];
  const tabMoves = [];
  const tabRemovals = [];
  const downloadCalls = [];
  const runtimeMsgListeners = [];
  const debuggerEventListeners = [];
  const debuggerDetachListeners = [];
  const tabUpdatedListeners = [];
  const tabRemovedListeners = [];
  const contextMenuClickListeners = [];
  const downloadCreatedListeners = [];
  const downloadChangedListeners = [];
  const registeredMenus = new Map();
  let portMessageCb = null;
  let portDisconnectCb = null;
  let sendCommandHook = null;

  let activeContexts = [
    { contextType: 'POPUP', documentId: 'doc-popup', documentUrl: popupUrl, incognito: false },
    { contextType: 'SIDE_PANEL', documentId: 'doc-panel', documentUrl: panelUrl, incognito: false },
  ];

  const chrome = {
    runtime: {
      id: extId,
      lastError: null,
      getURL: p => `chrome-extension://${extId}/${p}`,
      getManifest: () => manifest,
      sendMessage: async () => ({}),
      onMessage: { addListener: fn => runtimeMsgListeners.push(fn) },
      onStartup: { addListener: () => {} },
      onInstalled: { addListener: () => {} },
      getContexts: async filter => activeContexts.filter(c =>
        (!filter.documentUrls || filter.documentUrls.includes(c.documentUrl)) &&
        (!filter.contextTypes || filter.contextTypes.includes(c.contextType)) &&
        (!filter.documentIds || filter.documentIds.includes(c.documentId)),
      ),
      connectNative: () => ({
        postMessage: msg => portSent.push(msg),
        onMessage: { addListener: fn => { portMessageCb = fn; } },
        onDisconnect: { addListener: fn => { portDisconnectCb = fn; } },
        disconnect: () => { portDisconnectCb?.(); },
      }),
    },
    storage: {
      local: localArea,
      session: sessionArea,
      onChanged: { addListener: () => {} },
    },
    permissions: {
      contains: async ({ permissions }) => permissions.every(p => optionalPermissions.has(p)),
      onAdded: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
    },
    contextMenus: {
      update: (id, props, cb) => {
        if (!registeredMenus.has(id)) {
          chrome.runtime.lastError = { message: 'missing' };
          cb?.();
          chrome.runtime.lastError = null;
          return;
        }
        registeredMenus.set(id, props);
        cb?.();
      },
      create: (props, cb) => {
        registeredMenus.set(props.id, props);
        cb?.();
      },
      onClicked: {
        addListener: fn => contextMenuClickListeners.push(fn),
        hasListener: fn => contextMenuClickListeners.includes(fn),
      },
    },
    downloads: {
      download: async opts => {
        downloadCalls.push(opts);
        return ++nextDownloadId;
      },
      onCreated: { addListener: fn => downloadCreatedListeners.push(fn) },
      onChanged: { addListener: fn => downloadChangedListeners.push(fn) },
    },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {},
    },
    i18n: { getMessage: (key, args = []) => `${key}${args.length ? ':' + args.join('|') : ''}` },
    alarms: { create: () => {}, clear: async () => {}, onAlarm: { addListener: () => {} } },
    management: { getSelf: async () => ({ installType: 'normal', version: manifest.version }) },
    sidePanel: { open: async () => {} },
    windows: {
      get: async id => ({ id, type: 'normal', incognito: false }),
      update: async () => {},
      onRemoved: { addListener: () => {} },
    },
    tabGroups: {
      get: async id => {
        const g = tabGroupsStore.get(id);
        if (!g) throw new Error('No group');
        return { ...g };
      },
      update: async (id, patch) => {
        const g = tabGroupsStore.get(id);
        if (g) Object.assign(g, patch);
        return g;
      },
    },
    tabs: {
      get: async id => {
        const t = tabStore.get(id);
        if (!t) throw new Error('No tab ' + id);
        return { ...t };
      },
      query: async q => {
        const list = [...tabStore.values()];
        if (q?.active) return list.filter(t => t.id === activeTabId);
        if (q?.groupId !== undefined) return list.filter(t => t.groupId === q.groupId);
        return list;
      },
      create: async opts => {
        const id = ++nextOwnedTabId;
        const t = { id, windowId: 1, index: tabStore.size, groupId: -1, pinned: false, url: opts.url || 'about:blank', title: 'Owned', incognito: false };
        tabStore.set(id, t);
        return { ...t };
      },
      update: async (id, patch) => {
        const t = tabStore.get(id);
        if (t) Object.assign(t, patch);
        return t;
      },
      move: async (id, props) => {
        tabMoves.push({ id, ...props });
        const t = tabStore.get(id);
        if (t) {
          if (props.windowId !== undefined) t.windowId = props.windowId;
          if (props.index !== undefined) t.index = props.index;
        }
        return t;
      },
      group: async ({ tabIds, groupId, createProperties }) => {
        const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
        let gid = groupId;
        if (gid === undefined) {
          gid = ++nextGroupId;
          tabGroupsStore.set(gid, { id: gid, windowId: createProperties?.windowId ?? 1, title: '', color: 'grey', shared: false });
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
          const t = tabStore.get(id);
          if (t) t.groupId = -1;
        }
      },
      remove: async id => {
        tabRemovals.push(id);
        tabStore.delete(id);
        for (const fn of tabRemovedListeners) fn(id);
      },
      onCreated: { addListener: () => {} },
      onUpdated: { addListener: fn => tabUpdatedListeners.push(fn) },
      onRemoved: { addListener: fn => tabRemovedListeners.push(fn) },
      onDetached: { addListener: () => {} },
      onMoved: { addListener: () => {} },
    },
    debugger: {
      getTargets: async () => [...tabStore.values()].map(t => ({ id: `target-${t.id}`, tabId: t.id, type: 'page', url: t.url, title: t.title })),
      attach: async target => { attachCalls.push(target.tabId); },
      detach: async target => { detachCalls.push(target.tabId); },
      sendCommand: async (debuggee, method, params) => {
        debuggerCalls.push({ debuggee, method, params });
        if (sendCommandHook) {
          const out = await sendCommandHook(debuggee, method, params);
          if (out !== undefined) return out;
        }
        if (method === 'Page.getFrameTree') {
          const t = tabStore.get(debuggee.tabId);
          return { frameTree: { frame: { id: `frame-${debuggee.tabId}`, url: t?.url || 'about:blank' }, childFrames: [] } };
        }
        if (method === 'DOM.describeNode') {
          return { node: { nodeType: 1, nodeName: 'INPUT', localName: 'input', backendNodeId: params.backendNodeId || 1, frameId: `frame-${debuggee.tabId}`, attributes: ['type', 'text'] } };
        }
        if (method === 'DOM.resolveNode') {
          return { object: { type: 'object', objectId: `obj-${params.backendNodeId || 1}` } };
        }
        return {};
      },
      onEvent: { addListener: fn => debuggerEventListeners.push(fn) },
      onDetach: { addListener: fn => debuggerDetachListeners.push(fn) },
    },
  };

  const ctx = vm.createContext({
    chrome,
    console,
    Date: FakeDate,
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
  await sleep(15);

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
        if (reply.error) throw new Error(reply.error.message);
        return reply.result;
      }
    }
    throw new Error(`RPC timeout for ${method}`);
  };

  const uiSend = (message, sender) =>
    new Promise(resolve => {
      for (const fn of runtimeMsgListeners) {
        let responded = false;
        const ret = fn(message, sender, res => { responded = true; resolve(res); });
        if (ret === true || responded) return;
      }
      resolve(undefined);
    });

  return {
    ctx,
    popupUrl,
    panelUrl,
    popupSender: { id: extId, url: popupUrl, documentId: 'doc-popup', frameId: 0 },
    panelSender: { id: extId, url: panelUrl, documentId: 'doc-panel', frameId: 0 },
    portSent,
    debuggerCalls,
    attachCalls,
    detachCalls,
    tabMoves,
    tabRemovals,
    downloadCalls,
    tabStore,
    localArea,
    sessionArea,
    registeredMenus,
    rpc,
    uiSend,
    setActiveContexts: list => { activeContexts = list; },
    setActiveTab: id => { activeTabId = id; },
    advanceTime: ms => { fakeNow += ms; },
    setSendCommandHook: fn => { sendCommandHook = fn; },
    fireDebuggerEvent: (source, method, params) => { for (const fn of debuggerEventListeners) fn(source, method, params); },
    fireDebuggerDetach: (source, reason) => { for (const fn of debuggerDetachListeners) fn(source, reason); },
    fireTabUpdated: (tabId, change, tabOverride) => {
      const t = tabStore.get(tabId);
      if (t && change?.url !== undefined) t.url = change.url;
      for (const fn of tabUpdatedListeners) fn(tabId, change, tabOverride ?? t);
    },
    fireContextMenu: (info, tab) => { for (const fn of contextMenuClickListeners) fn(info, tab); },
    fireDownloadCreated: item => { for (const fn of downloadCreatedListeners) fn(item); },
    fireDownloadChanged: delta => { for (const fn of downloadChangedListeners) fn(delta); },
  };
}

// ============================================================================
// 3. extension-hello capability bits + legacy 0.1.2 compatibility
// ============================================================================
{
  const h = await bootSwHarness();
  const hello = h.portSent.find(m => m.type === 'extension-hello');
  assert.ok(hello, 'SW must emit extension-hello');
  assert.equal(hello.version, '0.2.0');
  for (const [key, expected] of Object.entries({
    tabPolicy: 1,
    librarySearch: 1,
    workflowRecording: 1,
    workflowReplay: 1,
    optionIntent: 1,
    sessionPersistence: 1,
    tieredAccess: 1,
    taskBorrow: 1,
    downloadTracking: 1,
    companionPanel: 1,
    diagnosticsSummary: 1,
    pageOpsLevel: 4,
    trustedRedaction: 1,
    webMcpProbe: 1,
    contextInbox: 1,
    handoffSync: 1,
    brokerMux: 1,
  })) {
    assert.equal(hello[key], expected, `extension-hello.${key} must equal ${expected}`);
  }
  assert.equal(supportsExtensionPolicy(hello), true);
  assert.equal(supportsExtensionPolicy({ version: '0.1.2' }), true);
  const caps020 = negotiateExtensionCapabilities(hello, ['downloads', 'contextMenus']);
  assert.equal(caps020.pageOpsLevel, 4);
  assert.equal(caps020.trustedRedaction, true);
  assert.equal(caps020.downloadTracking, true);
  assert.equal(caps020.contextInbox, true);
  const capsNoPerms = negotiateExtensionCapabilities(hello, []);
  assert.equal(capsNoPerms.downloadTracking, false, 'Optional permission intersection disables downloadTracking when ungranted');
  assert.equal(capsNoPerms.contextInbox, false, 'Optional permission intersection disables contextInbox when ungranted');
  const caps012 = negotiateExtensionCapabilities({ version: '0.1.2', tabPolicy: 1, optionIntent: 1 });
  assert.equal(caps012.tabPolicy, true);
  assert.equal(caps012.optionIntent, true);
  assert.equal(caps012.pageOpsLevel, 1);
  assert.equal(caps012.trustedRedaction, false);
  assert.equal(caps012.brokerMux, false);
}

// ============================================================================
// 4. Trusted dshRedacted signing & forged dshRedacted stripping
// ============================================================================
{
  const h = await bootSwHarness();
  const policy = h.ctx.dshDebugPolicy;
  const axRes = await policy.command('Accessibility.getFullAXTree', {}, async (method, params) => {
    if (method === 'DOM.describeNode') {
      if (params.backendNodeId === 1) return { node: { attributes: ['type', 'password'] } };
      return { node: { attributes: ['type', 'text'] } };
    }
    return {
      nodes: [
        {
          nodeId: 'n1',
          backendDOMNodeId: 1,
          role: { type: 'role', value: 'textbox' },
          name: { type: 'string', value: 's3cr3t' },
          value: { type: 'string', value: 's3cr3t' },
        },
        {
          nodeId: 'n2',
          backendDOMNodeId: 2,
          dshRedacted: true, // Page/untrusted spoof attempt!
          role: { type: 'role', value: 'textbox' },
          name: { type: 'string', value: 'Comment' },
          value: { type: 'string', value: '[redacted]' },
        },
      ],
    };
  });
  const sensitiveNode = axRes.nodes.find(n => n.nodeId === 'n1');
  const spoofedNode = axRes.nodes.find(n => n.nodeId === 'n2');
  assert.equal(sensitiveNode.value.value, '[redacted]');
  assert.equal(sensitiveNode.dshRedacted, true, 'Sensitive field redacted by extension gets trusted dshRedacted: true');
  assert.equal(Object.hasOwn(spoofedNode, 'dshRedacted'), false, 'Forged dshRedacted on non-sensitive node must be stripped');
}

// ============================================================================
// 5. SW restart reconciliation (zero auto-attach) + canceled_by_user persistent lock
// ============================================================================
{
  const sharedLocal = createMemoryStorageArea({ allowed: true, profile: 'prof-restart' });
  const sharedSession = createMemoryStorageArea();
  const tabStore = new Map([
    [101, { id: 101, windowId: 1, index: 0, groupId: -1, pinned: false, url: 'https://docs.example.test/a', title: 'Docs A', incognito: false }],
    [102, { id: 102, windowId: 1, index: 1, groupId: -1, pinned: false, url: 'https://app.example.test/b', title: 'App B', incognito: false }],
  ]);

  const h1 = await bootSwHarness({ localArea: sharedLocal, sessionArea: sharedSession, tabStore });
  assert.deepEqual(
    JSON.parse(JSON.stringify(sharedSession.accessLevels)),
    [{ accessLevel: 'TRUSTED_CONTEXTS' }],
    'SW startup must configure chrome.storage.session as TRUSTED_CONTEXTS',
  );

  // Borrow both tabs via DSH.requestTabBorrow + trusted SIDE_PANEL approval
  const req = await h1.rpc('DSH.requestTabBorrow', {
    taskId: 'task-persist',
    tabs: [
      { tabId: 101, access: 'read_only' },
      { tabId: 102, access: 'read_write' },
    ],
  }, undefined, 'sess-A');
  assert.equal(req.status, 'pending');
  const approved = await h1.uiSend({ type: 'tab-borrow-approve', requestId: req.requestId, tabIds: [101, 102] }, h1.panelSender);
  assert.equal(approved.ok, true);
  assert.deepEqual(plain(approved.approvedTabIds), [101, 102]);
  await sleep(20);

  // Before SW restarts, tab 102 navigates to a DIFFERENT origin!
  tabStore.get(102).url = 'https://evil.example.test/phish';

  // Simulate MV3 SW restart against the exact same storage.session
  const h2 = await bootSwHarness({ localArea: sharedLocal, sessionArea: sharedSession, tabStore });
  assert.equal(h2.attachCalls.length, 0, 'SW restart reconciliation MUST NEVER auto-reattach chrome.debugger');

  // Tab 101 survived reconciliation for sess-A (read_only)
  const { sessionId: s101 } = await h2.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A');
  assert.ok(s101);
  // Read works on read_only borrowed tab; write is blocked!
  await h2.rpc('Page.getFrameTree', {}, s101, 'sess-A');
  await assert.rejects(
    h2.rpc('Input.insertText', { text: 'blocked' }, s101, 'sess-A'),
    /TAB_READ_ONLY_BORROW/,
  );
  // Another hostSessionId (sess-B) CANNOT reuse sess-A's reconciled borrow!
  await assert.rejects(
    h2.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-B'),
    /TAB_LEASED_BY_OTHER_SESSION/,
  );
  // Tab 102 (mismatched origin) was demoted to pending authorization -> requires approval!
  await assert.rejects(
    h2.rpc('Target.attachToTarget', { targetId: 'target-102' }, undefined, 'sess-A'),
    /TAB_APPROVAL_REQUIRED/,
  );

  // User clicks Chrome's "Cancel" debugging banner (canceled_by_user) ->
  // revokeEpoch bumps BEFORE detach AND persistent lock remains active well past USER_STOP_MS!
  const epochBeforeCancel = h2.ctx.dshSessionStore.getRevokeEpoch({});
  h2.fireDebuggerDetach({ tabId: 101 }, 'canceled_by_user');
  await sleep(25);
  const epochAfterCancel = h2.ctx.dshSessionStore.getRevokeEpoch({});
  assert.ok(epochAfterCancel > epochBeforeCancel, 'canceled_by_user must increment revokeEpoch');

  // Advance time by 5 minutes (far past USER_STOP_MS = 10s) -> STILL persistently locked!
  h2.advanceTime(5 * 60 * 1000);
  await assert.rejects(
    h2.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A'),
    /USER_CANCELED_LOCKED/,
    'canceled_by_user must remain persistently locked and never silently reconnect',
  );

  // Only explicit trusted UI resume clears the persistent lock
  const resumed = await h2.uiSend({ type: 'resume-after-cancel' }, h2.panelSender);
  assert.equal(resumed.userCanceledLock, false);
}

// ============================================================================
// 6. Strict Popup / Side Panel sender verification & MCP policy write block
// ============================================================================
{
  const h = await bootSwHarness();
  const spoofedSenders = [
    { id: 'other-extension-id', url: h.popupUrl, documentId: 'doc-popup', frameId: 0 },
    { id: h.popupSender.id, url: 'https://evil.example.test/fake-popup.html', frameId: 0 },
    { id: h.popupSender.id, url: h.popupUrl, tab: { id: 101 }, documentId: 'doc-popup', frameId: 0 },
    { id: h.popupSender.id, url: h.panelUrl, documentId: 'doc-panel', frameId: 1 },
  ];
  for (const badSender of spoofedSenders) {
    const res = await h.uiSend({ type: 'policy-set-mode', mode: 'trusted_sites' }, badSender);
    assert.equal(res?.ok, false, `Spoofed sender must be rejected: ${JSON.stringify(badSender)}`);
    assert.equal(res?.error, 'UNTRUSTED_SENDER');
  }
  // Even with popup URL, if getContexts says contextType is TAB (not POPUP), MUST reject!
  h.setActiveContexts([{ contextType: 'TAB', documentId: 'doc-tab-spoof', documentUrl: h.popupUrl, incognito: false }]);
  const tabContextRes = await h.uiSend(
    { type: 'policy-set-mode', mode: 'trusted_sites' },
    { id: h.popupSender.id, url: h.popupUrl, documentId: 'doc-tab-spoof', frameId: 0 },
  );
  assert.equal(tabContextRes.ok, false);
  assert.equal(tabContextRes.error, 'UNTRUSTED_SENDER');

  // Restore real SIDE_PANEL context -> succeeds!
  h.setActiveContexts([
    { contextType: 'POPUP', documentId: 'doc-popup', documentUrl: h.popupUrl, incognito: false },
    { contextType: 'SIDE_PANEL', documentId: 'doc-panel', documentUrl: h.panelUrl, incognito: false },
  ]);
  const panelOk = await h.uiSend({ type: 'policy-set-mode', mode: 'trusted_sites' }, h.panelSender);
  assert.equal(panelOk.ok, true);
  assert.equal(panelOk.policy.mode, 'trusted_sites');

  // Adding exact HTTPS origin works; HTTP/wildcard rejected
  const addBad = await h.uiSend({ type: 'policy-add-trusted-origin', origin: 'https://*.example.test' }, h.panelSender);
  assert.equal(addBad.ok, false);
  const addGood = await h.uiSend({ type: 'policy-add-trusted-origin', origin: 'https://docs.example.test' }, h.panelSender);
  assert.equal(addGood.ok, true);

  // User tab close MUST be forbidden even when tab is trusted or borrowed!
  await assert.rejects(
    h.rpc('Target.closeTarget', { targetId: 'target-101' }),
    /USER_TAB_CLOSE_FORBIDDEN/,
    'User-opened tabs must NEVER be closed',
  );
  assert.equal(h.tabRemovals.length, 0);

  // Owned tab created by DSH CAN be closed
  const created = await h.rpc('Target.createTarget', { url: 'https://docs.example.test/owned' });
  assert.ok(created.targetId);
  const closedOwned = await h.rpc('Target.closeTarget', { targetId: created.targetId });
  assert.equal(closedOwned.success, true);

  // Placing user tab 102 into a "DSH" blue group does NOT grant authorization!
  await h.uiSend({ type: 'policy-set-mode', mode: 'balanced' }, h.panelSender);
  const fakeGroup = await h.ctx.chrome.tabs.group({ tabIds: 102, createProperties: { windowId: 1 } });
  await h.ctx.chrome.tabGroups.update(fakeGroup, { title: 'DSH', color: 'blue' });
  await assert.rejects(
    h.rpc('Target.attachToTarget', { targetId: 'target-102' }),
    /TAB_APPROVAL_REQUIRED/,
    'tabGroups membership is visual only and must never authorize a tab',
  );
}

// ============================================================================
// 7. High-risk Class A / B enforcement & 6-factor single-use ticket
// ============================================================================
{
  const h = await bootSwHarness();
  const policy = h.ctx.dshDebugPolicy;
  const accessPolicy = h.ctx.dshAccessPolicy;

  // Even under trusted_sites mode, Class A actions MUST be blocked and NEVER accept a ticket!
  await h.uiSend({ type: 'policy-set-mode', mode: 'trusted_sites' }, h.panelSender);
  const factorsA = {
    taskId: 't-risk',
    docEpoch: 1,
    targetRecord: 'tab:101:pay',
    actionKind: 'financial_payment',
    destination: 'https://docs.example.test/pay',
    summaryHash: 'sha256:pay1',
  };
  const mintedA = accessPolicy.mintConfirmationTicket(factorsA);
  const classAVerdict = policy.evaluateRiskGuard(
    { actionKind: 'financial_payment', role: 'button', name: '立即支付 ¥99' },
    { accessPolicy, ticketId: mintedA.ticketId, factors: factorsA },
  );
  assert.equal(classAVerdict.allowed, false);
  assert.equal(classAVerdict.riskClass, 'A');
  assert.equal(classAVerdict.dispatch, 'not_sent');
  assert.equal(classAVerdict.forceHumanTakeover, true);

  // beforeunload accept: true ALWAYS blocked as Class A!
  let sentDialog = false;
  await assert.rejects(
    policy.command(
      'Page.handleJavaScriptDialog',
      { accept: true },
      async () => { sentDialog = true; return {}; },
      undefined,
      () => 1,
      { accessPolicy, openDialog: { type: 'beforeunload' }, origin: 'http://127.0.0.1:8080' },
    ),
    /HIGH_RISK_BEFOREUNLOAD_DIALOG/,
  );
  assert.equal(sentDialog, false, 'beforeunload must never be auto-accepted');

  // Class B form_submit blocked without ticket, allowed ONCE with valid 6-factor ticket, rejected on replay/tamper!
  const factorsB = {
    taskId: 't-risk',
    docEpoch: 2,
    targetRecord: 'tab:101:node:42',
    actionKind: 'form_submit',
    destination: 'https://docs.example.test/api/submit',
    summaryHash: 'sha256:sub42',
  };
  const noTicketB = policy.evaluateRiskGuard(
    { actionKind: 'form_submit', buttonType: 'submit', form: { method: 'post', action: '/api/submit' } },
    { accessPolicy },
  );
  assert.equal(noTicketB.allowed, false);
  assert.equal(noTicketB.riskClass, 'B');
  assert.equal(noTicketB.requiresTicket, true);

  const ticketB = accessPolicy.mintConfirmationTicket(factorsB);
  const tamperedB = policy.evaluateRiskGuard(
    { actionKind: 'form_submit', buttonType: 'submit', form: { method: 'post', action: '/api/submit' } },
    { accessPolicy, ticketId: ticketB.ticketId, factors: { ...factorsB, docEpoch: 3 } },
  );
  assert.equal(tamperedB.allowed, false);
  assert.equal(tamperedB.ticketReason, 'factor_mismatch');

  const okB = policy.evaluateRiskGuard(
    { actionKind: 'form_submit', buttonType: 'submit', form: { method: 'post', action: '/api/submit' } },
    { accessPolicy, ticketId: ticketB.ticketId, factors: factorsB },
  );
  assert.equal(okB.allowed, true);
  assert.equal(okB.ticketConsumed, true);

  const replayB = policy.evaluateRiskGuard(
    { actionKind: 'form_submit', buttonType: 'submit', form: { method: 'post', action: '/api/submit' } },
    { accessPolicy, ticketId: ticketB.ticketId, factors: factorsB },
  );
  assert.equal(replayB.allowed, false);
  assert.equal(replayB.ticketReason, 'already_consumed');

  // DOM.getNodeForLocation allows controlled Shadow DOM boolean
  const loc = await policy.command('DOM.getNodeForLocation', { x: 10, y: 20, includeUserAgentShadowDOM: true }, async (_m, p) => ({
    backendNodeId: 88,
    frameId: 'f1',
    extraLeak: 'strip-me',
  }));
  assert.deepEqual(JSON.parse(JSON.stringify(loc)), { backendNodeId: 88, frameId: 'f1' });
}

// ============================================================================
// 8. Diagnostics zero-leakage, Handoff + Privacy Curtain, Authorized Download,
//    and Right-Click Context Menu (untrustedPageText: true, <= 4000 chars)
// ============================================================================
{
  const h = await bootSwHarness();
  // Grant tab 101 via borrow
  const req = await h.rpc('DSH.requestTabBorrow', { taskId: 'task-diag', tabs: [{ tabId: 101, access: 'read_write' }] });
  await h.uiSend({ type: 'tab-borrow-approve', requestId: req.requestId, tabIds: [101] }, h.panelSender);
  const { sessionId } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' });
  await h.rpc('Page.getFrameTree', {}, sessionId);

  // Fire Network.responseReceived with sensitive URL/Header/Cookie -> NEVER crosses pipe, ONLY summarized locally!
  const beforeNet = h.portSent.length;
  h.fireDebuggerEvent({ tabId: 101 }, 'Network.responseReceived', {
    frameId: 'frame-101',
    type: 'Fetch',
    response: {
      status: 403,
      url: 'https://docs.example.test/api?token=SUPER_SECRET_URL',
      headers: { Authorization: 'Bearer SECRET_JWT', 'Set-Cookie': 'sid=SECRET_COOKIE' },
    },
  });
  h.fireDebuggerEvent({ tabId: 101 }, 'Runtime.exceptionThrown', {
    exceptionDetails: { text: 'Uncaught TypeError: leak SECRET_STACK', exception: { className: 'TypeError' } },
  });
  const leakedOnPipe = JSON.stringify(h.portSent.slice(beforeNet));
  assert.equal(leakedOnPipe.includes('SUPER_SECRET_URL'), false);
  assert.equal(leakedOnPipe.includes('SECRET_JWT'), false);
  assert.equal(leakedOnPipe.includes('Network.responseReceived'), false);

  const summary = await h.rpc('DSH.diagnosticsSummary', {}, sessionId);
  assert.equal(summary.network.length, 1);
  assert.deepEqual(plain(summary.network[0]), { resourceType: 'Fetch', status: 403, count: 1 });
  assert.equal(summary.console.length, 1);
  assert.deepEqual(plain(summary.console[0]), { level: 'error', errorKind: 'TypeError', count: 1 });
  const sumStr = JSON.stringify(summary);
  for (const s of ['SUPER_SECRET_URL', 'SECRET_JWT', 'SECRET_COOKIE', 'SECRET_STACK']) {
    assert.equal(sumStr.includes(s), false);
  }

  // Authorized download via DSH.startAuthorizedDownload continues tracking after debugger detach!
  const dlRes = await h.rpc('DSH.startAuthorizedDownload', {
    taskId: 'task-diag',
    url: 'https://docs.example.test/export/report.pdf',
    suggestedFilename: 'report.pdf',
  }, sessionId);
  assert.equal(dlRes.ok, true);
  assert.equal(dlRes.record.transfer, 'started');
  assert.equal(dlRes.record.tracking, 'active');
  assert.equal(dlRes.record.file, 'unverified');
  assert.ok(Number.isInteger(dlRes.record.chromeDownloadId));

  // Uncorrelated global download is ignored (no time/URL guessing)
  h.fireDownloadCreated({ id: 99999, url: 'https://docs.example.test/export/report.pdf', filename: 'C:\\Downloads\\other.pdf' });

  // Detach debugger -> authorized chromeDownloadId stays active and completes via chrome.downloads.onChanged!
  await h.rpc('Target.detachFromTarget', { sessionId });
  h.fireDownloadChanged({
    id: dlRes.record.chromeDownloadId,
    filename: { current: 'C:\\Downloads\\report.pdf' },
    bytesReceived: { current: 1024 },
    state: { current: 'complete' },
  });
  const dlList = await h.uiSend({ type: 'downloads-list' }, h.panelSender);
  const tracked = dlList.records.find(r => r.chromeDownloadId === dlRes.record.chromeDownloadId);
  assert.equal(tracked.transfer, 'completed');
  assert.equal(tracked.tracking, 'ended');
  assert.equal(tracked.uiProjection, 'completed');

  // Re-attach to verify Handoff + Privacy Curtain
  const { sessionId: s2 } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' });
  const hs = await h.rpc('DSH.handoffState', {
    handoffId: 'hoff-1',
    revision: 1,
    state: 'paused',
    privacyCurtain: true,
    reason: 'captcha',
    tabId: 101,
  });
  assert.equal(hs.privacyCurtain, true);

  // While privacy curtain is active: page reads & diagnostics collection are blocked!
  await assert.rejects(h.rpc('Page.getFrameTree', {}, s2), /PRIVACY_CURTAIN_ACTIVE/);
  h.fireDebuggerEvent({ tabId: 101 }, 'Network.responseReceived', { frameId: 'frame-101', type: 'XHR', response: { status: 500 } });
  const diagAfterCurtain = await h.rpc('DSH.diagnosticsSummary', {}, s2);
  assert.equal(diagAfterCurtain.network.some(n => n.status === 500), false, 'Privacy curtain must stop diagnostics capture');

  // MCP cannot forge DSH.handoffAction; trusted SIDE_PANEL can emit DSH.handoffAction!
  await assert.rejects(h.rpc('DSH.handoffAction', { handoffId: 'hoff-1', op: 'complete' }), /HANDOFF_ACTION_UI_ONLY/);
  const beforeAct = h.portSent.length;
  const actRes = await h.uiSend({ type: 'handoff-action', handoffId: 'hoff-1', revision: 1, op: 'complete' }, h.panelSender);
  assert.equal(actRes.ok, true);
  assert.ok(h.portSent.slice(beforeAct).some(m => m.method === 'DSH.handoffAction' && m.params.op === 'complete'));

  // Lift curtain, test right-click context menu (protected pages ignored, <= 4000 chars, preview-first, untrustedPageText: true)
  await h.rpc('DSH.handoffState', { handoffId: 'hoff-1', revision: 2, state: 'idle', privacyCurtain: false });
  assert.ok(h.registeredMenus.has('dsh-send-context'), 'Context menu registered when contextMenus permission is granted');

  // Protected chrome:// and incognito pages ignored
  h.fireContextMenu({ menuItemId: 'dsh-send-context', selectionText: 'should ignore' }, h.tabStore.get(103));
  h.fireContextMenu({ menuItemId: 'dsh-send-context', selectionText: 'incognito ignore' }, { ...h.tabStore.get(101), incognito: true });
  assert.equal((await h.uiSend({ type: 'context-inbox-list' }, h.panelSender)).items.length, 0);

  // Normal page with 4500-char selection -> previewed first (NOT immediately sent to MCP), capped at 4000 chars!
  const beforeCtx = h.portSent.length;
  h.fireContextMenu({ menuItemId: 'dsh-send-context', selectionText: 'A'.repeat(4500) }, h.tabStore.get(101));
  assert.equal(h.portSent.slice(beforeCtx).some(m => m.method === 'DSH.userSharedContext'), false, 'Context menu must preview in side panel before sending to MCP');
  const pendingCtx = await h.uiSend({ type: 'context-inbox-list' }, h.panelSender);
  assert.equal(pendingCtx.items.length, 1);
  assert.equal(pendingCtx.items[0].text.length, 4000);
  assert.equal(pendingCtx.items[0].truncated, true);
  assert.equal(pendingCtx.items[0].untrustedPageText, true);

  // User confirms send in trusted SIDE_PANEL -> emits DSH.userSharedContext with untrustedPageText: true
  const sentCtx = await h.uiSend({ type: 'context-inbox-send', id: pendingCtx.items[0].id }, h.panelSender);
  assert.equal(sentCtx.ok, true);
  assert.equal(sentCtx.shared.untrustedPageText, true);
  assert.equal(sentCtx.shared.text.length, 4000);
  assert.ok(h.portSent.slice(beforeCtx).some(m => m.method === 'DSH.userSharedContext' && m.params.untrustedPageText === true));

  // Return task tabs -> anchors restored, 0 user tabs closed!
  const retRes = await h.rpc('DSH.returnTaskTabs', { taskId: 'task-diag' });
  assert.equal(retRes.ok, true);
  assert.deepEqual(plain(retRes.returnedTabIds), [101]);
  assert.equal(retRes.closedCount, 0);
  assert.equal(h.tabRemovals.length, 0);
}

// ============================================================================
// 8b. P0-5, P1-1, P1-2, P1-3, P1-8 Adversarial Security Regressions
// ============================================================================
{
  // --- P0-5: SW must construct actionMeta itself & enforce risk guard fail-closed on ALL write paths ---
  const h = await bootSwHarness();
  const req = await h.rpc('DSH.requestTabBorrow', { taskId: 'task-p05', tabs: [{ tabId: 101, access: 'read_write' }] }, undefined, 'sess-p05');
  assert.equal(req.ok, true);
  await h.uiSend({ type: 'tab-borrow-approve', requestId: req.requestId, tabIds: [101] }, h.panelSender);
  const { sessionId } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-p05');

  // Inject Class-A classifier spy (exact Codex P0-5 scenario): Input.insertText MUST invoke classifier >= 1 and dispatch 0!
  let classifierCalls = 0;
  let seenMeta = null;
  const origPolicy = h.ctx.dshAccessPolicy;
  h.ctx.dshAccessPolicy = Object.freeze({
    ...origPolicy,
    classifyActionRisk: meta => {
      classifierCalls += 1;
      seenMeta = meta;
      return {
        riskClass: 'A',
        category: 'credential_input',
        forceHumanTakeover: true,
        requiresTicket: false,
        exempt: false,
        allowAutoReplay: false,
        reason: 'HIGH_RISK_CREDENTIAL_FIELD',
      };
    },
  });
  const beforeInsert = h.debuggerCalls.length;
  await assert.rejects(
    h.rpc('Input.insertText', { text: 'hunter2' }, sessionId, 'sess-p05'),
    /HIGH_RISK_CLASS_A|HIGH_RISK_CREDENTIAL_FIELD/,
    'P0-5: Input.insertText must be blocked when classifier returns Class A',
  );
  assert.ok(classifierCalls >= 1, `P0-5: classifierCalls must be >= 1, got ${classifierCalls}`);
  assert.equal(seenMeta?.method, 'Input.insertText');
  assert.equal(
    h.debuggerCalls.slice(beforeInsert).filter(c => c.method === 'Input.insertText').length,
    0,
    'P0-5: blocked Input.insertText must dispatch ZERO CDP commands',
  );

  // Also verify Input.dispatchKeyEvent, Input.dispatchMouseEvent(mousePressed), and DSH.elementFunction(setValue/selectOption)
  const beforeKey = h.debuggerCalls.length;
  const callsBeforeKey = classifierCalls;
  await assert.rejects(
    h.rpc('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter' }, sessionId, 'sess-p05'),
    /HIGH_RISK_CLASS_A|HIGH_RISK_CREDENTIAL_FIELD/,
  );
  assert.ok(classifierCalls > callsBeforeKey, 'P0-5: Input.dispatchKeyEvent must invoke risk classifier');
  assert.equal(h.debuggerCalls.slice(beforeKey).filter(c => c.method === 'Input.dispatchKeyEvent').length, 0);

  const beforeMouse = h.debuggerCalls.length;
  const callsBeforeMouse = classifierCalls;
  await assert.rejects(
    h.rpc('Input.dispatchMouseEvent', { type: 'mousePressed', x: 20, y: 20, button: 'left', buttons: 1, clickCount: 1 }, sessionId, 'sess-p05'),
    /HIGH_RISK_CLASS_A|HIGH_RISK_CREDENTIAL_FIELD/,
  );
  assert.ok(classifierCalls > callsBeforeMouse, 'P0-5: Input.dispatchMouseEvent(mousePressed) must invoke risk classifier');
  assert.equal(h.debuggerCalls.slice(beforeMouse).filter(c => c.method === 'Input.dispatchMouseEvent').length, 0);

  // Missing/broken policy in 0.2.0 SW MUST fail-closed on write paths!
  h.ctx.dshAccessPolicy = null;
  const beforeMissingPol = h.debuggerCalls.length;
  await assert.rejects(
    h.rpc('Input.insertText', { text: 'should-fail-closed' }, sessionId, 'sess-p05'),
    /POLICY_UNAVAILABLE|HIGH_RISK_CLASS_A/,
    'P0-5: Missing policy in 0.2.0 must fail-closed on write paths',
  );
  assert.equal(h.debuggerCalls.slice(beforeMissingPol).filter(c => c.method === 'Input.insertText').length, 0);
  h.ctx.dshAccessPolicy = origPolicy;

  // Real cached password field metadata from DOM.describeNode + DOM.focus blocks Input.insertText as Class A!
  h.setSendCommandHook(async (_d, method, params) => {
    if (method === 'DOM.describeNode' && params.backendNodeId === 901) {
      return { node: { nodeType: 1, nodeName: 'INPUT', localName: 'input', backendNodeId: 901, frameId: 'frame-101', attributes: ['type', 'password', 'autocomplete', 'current-password'] } };
    }
    return undefined;
  });
  await h.rpc('DOM.describeNode', { backendNodeId: 901, depth: 0 }, sessionId, 'sess-p05');
  await assert.rejects(
    h.rpc('DOM.focus', { backendNodeId: 901 }, sessionId, 'sess-p05'),
    /HIGH_RISK_CLASS_A|HIGH_RISK_CREDENTIAL_FIELD/,
    'P0-5: Focusing a known password input must be blocked as Class A',
  );
  h.setSendCommandHook(null);
}

{
  // --- P1-1: Tab borrow handle resolution, unified max=20, and clear { ok:false, denied, reason } ---
  const h = await bootSwHarness();

  // Unresolved string handles ('t101', '101') MUST NOT silently disappear into empty success!
  const badHandleRes = await h.rpc('DSH.requestTabBorrow', {
    taskId: 'task-p11',
    tabs: [{ tabId: 't101', access: 'read_only' }, { tabId: '101', access: 'read_only' }],
  }, undefined, 'sess-p11');
  assert.equal(badHandleRes.ok, false, 'P1-1: all-denied borrow must return ok: false');
  assert.equal(badHandleRes.status, 'denied');
  assert.ok(typeof badHandleRes.reason === 'string' && badHandleRes.reason.length > 0, 'P1-1: denied borrow must include reason');
  assert.equal(badHandleRes.denied.length, 2, 'P1-1: invalid handles must be reported in denied[] rather than dropped');
  assert.equal(badHandleRes.grantedTabs.length, 0);
  assert.equal(badHandleRes.pendingTabs.length, 0);

  // Exceeding 20 tabs MUST be rejected cleanly
  const tooMany = Array.from({ length: 21 }, (_, i) => ({ tabId: i + 1, access: 'read_only' }));
  await assert.rejects(
    h.rpc('DSH.requestTabBorrow', { taskId: 'task-p11', tabs: tooMany }, undefined, 'sess-p11'),
    /at most 20|INVALID_ARGUMENTS/,
  );

  // Host-resolved extension targetId ('target-101') MUST resolve to real integer tabId 101!
  const targetRes = await h.rpc('DSH.requestTabBorrow', {
    taskId: 'task-p11-ok',
    tabs: [{ targetId: 'target-101', access: 'read_only' }],
  }, undefined, 'sess-p11');
  assert.equal(targetRes.ok, true);
  assert.equal(targetRes.status, 'pending');
  assert.equal(targetRes.pendingTabs.length, 1);
  assert.equal(targetRes.pendingTabs[0].tabId, 101);
  assert.equal(targetRes.pendingTabs[0].targetId, 'target-101');
}

{
  // --- P1-2: read_only lease MUST NEVER start download & taskId MUST strictly match lease.taskId ---
  const h = await bootSwHarness();
  const req = await h.rpc('DSH.requestTabBorrow', {
    taskId: 'task-dl-auth',
    tabs: [
      { tabId: 101, access: 'read_only' },
      { tabId: 102, access: 'read_write' },
    ],
  }, undefined, 'sess-p12');
  await h.uiSend({ type: 'tab-borrow-approve', requestId: req.requestId, tabIds: [101, 102] }, h.panelSender);
  const { sessionId: sRo } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-p12');
  const { sessionId: sRw } = await h.rpc('Target.attachToTarget', { targetId: 'target-102' }, undefined, 'sess-p12');

  // 1) read_only borrow -> MUST reject with DOWNLOAD_FORBIDDEN_ON_READ_ONLY_LEASE & 0 downloadCalls!
  await assert.rejects(
    h.rpc('DSH.startAuthorizedDownload', {
      taskId: 'task-dl-auth',
      url: 'https://docs.example.test/secret.pdf',
      suggestedFilename: 'secret.pdf',
    }, sRo, 'sess-p12'),
    /DOWNLOAD_FORBIDDEN_ON_READ_ONLY_LEASE/,
    'P1-2: read_only borrow must never initiate authorized download',
  );
  await assert.rejects(
    h.rpc('DSH.startAuthorizedDownload', {
      taskId: 'different-task',
      tabId: 101,
      url: 'https://docs.example.test/secret.pdf',
    }, undefined, 'sess-p12'),
    /DOWNLOAD_FORBIDDEN_ON_READ_ONLY_LEASE/,
  );
  assert.equal(h.downloadCalls.length, 0);

  // 2) read_write borrow with mismatched taskId -> MUST reject with DOWNLOAD_TASK_MISMATCH & 0 downloadCalls!
  await assert.rejects(
    h.rpc('DSH.startAuthorizedDownload', {
      taskId: 'different-task',
      url: 'https://app.example.test/export.csv',
    }, sRw, 'sess-p12'),
    /DOWNLOAD_TASK_MISMATCH/,
    'P1-2: startAuthorizedDownload must reject taskId different from lease.taskId',
  );
  assert.equal(h.downloadCalls.length, 0);

  // 3) read_write borrow with EXACT matching taskId -> succeeds AND pushes DSH.downloadUpdated to host!
  const beforeDlEv = h.portSent.length;
  const dlOk = await h.rpc('DSH.startAuthorizedDownload', {
    taskId: 'task-dl-auth',
    url: 'https://app.example.test/export.csv',
    suggestedFilename: 'export.csv',
  }, sRw, 'sess-p12');
  assert.equal(dlOk.ok, true);
  assert.equal(dlOk.record.taskId, 'task-dl-auth');
  assert.equal(h.downloadCalls.length, 1);
  assert.ok(
    h.portSent.slice(beforeDlEv).some(m => m.method === 'DSH.downloadUpdated' && m.params?.record?.chromeDownloadId === dlOk.record.chromeDownloadId),
    'P1-2: download start must emit DSH.downloadUpdated to host',
  );
  const beforeCompEv = h.portSent.length;
  h.fireDownloadChanged({ id: dlOk.record.chromeDownloadId, state: { current: 'complete' }, bytesReceived: { current: 512 } });
  assert.ok(
    h.portSent.slice(beforeCompEv).some(m => m.method === 'DSH.downloadUpdated' && m.params?.record?.transfer === 'completed'),
    'P1-2: download completion must emit DSH.downloadUpdated to host',
  );
}

{
  // --- P1-3: Real monotonic docEpoch invalidates write lease on same-origin nav + SW restart per-session reconcile & write demotion ---
  const sharedLocal = createMemoryStorageArea({ allowed: true, profile: 'prof-p13' });
  const sharedSession = createMemoryStorageArea();
  const tabStore = new Map([
    [101, { id: 101, windowId: 1, index: 0, groupId: -1, pinned: false, url: 'https://docs.example.test/v1', title: 'Docs V1', incognito: false }],
    [102, { id: 102, windowId: 1, index: 1, groupId: -1, pinned: false, url: 'https://app.example.test/edit', title: 'App Edit', incognito: false }],
    [104, { id: 104, windowId: 1, index: 2, groupId: -1, pinned: false, url: 'https://notes.example.test/ro', title: 'Notes RO', incognito: false }],
  ]);

  const h1 = await bootSwHarness({ localArea: sharedLocal, sessionArea: sharedSession, tabStore });
  // Trigger initial navigation before borrow so docEpoch is strictly > 0!
  h1.fireTabUpdated(101, { url: 'https://docs.example.test/v2', status: 'loading' });
  const epochBeforeBorrow = h1.ctx.dshTabAccess.getDocEpoch(101);
  assert.ok(epochBeforeBorrow >= 1, 'P1-3: docEpoch must monotonically increase on tabs.onUpdated');

  const reqA = await h1.rpc('DSH.requestTabBorrow', {
    taskId: 'task-p13-a',
    tabs: [
      { tabId: 101, access: 'read_write' },
      { tabId: 102, access: 'read_write' },
    ],
  }, undefined, 'sess-A');
  await h1.uiSend({ type: 'tab-borrow-approve', requestId: reqA.requestId, tabIds: [101, 102] }, h1.panelSender);
  const reqB = await h1.rpc('DSH.requestTabBorrow', {
    taskId: 'task-p13-b',
    tabs: [{ tabId: 104, access: 'read_only' }],
  }, undefined, 'sess-B');
  await h1.uiSend({ type: 'tab-borrow-approve', requestId: reqB.requestId, tabIds: [104] }, h1.panelSender);
  await sleep(20);

  // Persisted lease must store REAL non-zero docEpoch (not hardcoded 0)!
  const storedLeases = h1.ctx.dshSessionStore.listLeases({ hostSessionId: 'sess-A', tabId: 101 });
  assert.equal(storedLeases.length, 1);
  assert.equal(storedLeases[0].docEpoch, epochBeforeBorrow, 'P1-3: persisted lease must store real docEpoch');

  // Attach tab 101, then trigger SAME-ORIGIN new document load via tabs.onUpdated!
  const { sessionId: s101 } = await h1.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A');
  h1.fireTabUpdated(101, { url: 'https://docs.example.test/v3', status: 'loading' });
  assert.ok(h1.ctx.dshTabAccess.getDocEpoch(101) > epochBeforeBorrow);

  // Write on tab 101 MUST now be rejected because docEpoch changed!
  await assert.rejects(
    h1.rpc('Input.insertText', { text: 'stale-doc-write' }, s101, 'sess-A'),
    /TAB_APPROVAL_REQUIRED|DOC_EPOCH_MISMATCH/,
    'P1-3: same-origin new document load must invalidate write lease',
  );

  // Simulate SW restart: NO reconcile(undefined) at boot!
  const h2 = await bootSwHarness({ localArea: sharedLocal, sessionArea: sharedSession, tabStore });
  assert.equal(h2.ctx.dshTabAccess.listBorrowedTabs().length, 0, 'P1-3: SW boot must NOT blindly reconcile(undefined) all sessions');

  // When sess-A reconnects, its SAME-ORIGIN old read_write lease on tab 102 CANNOT be verified unchanged across SW restart -> MUST demote to pending!
  await assert.rejects(
    h2.rpc('Target.attachToTarget', { targetId: 'target-102' }, undefined, 'sess-A'),
    /TAB_APPROVAL_REQUIRED/,
    'P1-3: old read_write lease must demote to pending after SW restart',
  );
  // sess-B's lease on tab 104 must NOT have been hydrated just because sess-A reconnected!
  assert.equal(h2.ctx.dshTabAccess.listBorrowedTabs('sess-B').length, 0, 'P1-3: reconciling sess-A must NOT hydrate sess-B');

  // When sess-B reconnects with its own hostSessionId, its same-origin read_only lease on 104 reconciles cleanly (read only)!
  const { sessionId: s104 } = await h2.rpc('Target.attachToTarget', { targetId: 'target-104' }, undefined, 'sess-B');
  await h2.rpc('Page.getFrameTree', {}, s104, 'sess-B');
  await assert.rejects(h2.rpc('Input.insertText', { text: 'no' }, s104, 'sess-B'), /TAB_READ_ONLY_BORROW/);
}

{
  // --- P1-8: Diagnostics scope auth-before-record (ZERO reverse authorizeFrame) & DSH.diagnosticsSummary permission gate ---
  const h = await bootSwHarness();
  const req = await h.rpc('DSH.requestTabBorrow', { taskId: 'task-p18', tabs: [{ tabId: 101, access: 'read_write' }] }, undefined, 'sess-A');
  await h.uiSend({ type: 'tab-borrow-approve', requestId: req.requestId, tabIds: [101] }, h.panelSender);
  const { sessionId: s101 } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A');
  await h.rpc('Page.getFrameTree', {}, s101, 'sess-A');

  // Inject XHR 418 from unregistered child session & unknown frameId -> MUST record 0!
  h.fireDebuggerEvent({ tabId: 101, sessionId: 'unknown-child' }, 'Network.responseReceived', {
    frameId: 'never-authorized',
    type: 'XHR',
    response: { status: 418 },
  });
  // Inject XHR 418 on main session with an unauthorized foreign frameId -> MUST ALSO record 0!
  h.fireDebuggerEvent({ tabId: 101 }, 'Network.responseReceived', {
    frameId: 'foreign-unauth-frame',
    type: 'XHR',
    response: { status: 418 },
  });

  const diagA = await h.rpc('DSH.diagnosticsSummary', {}, s101, 'sess-A');
  assert.equal(
    diagA.network.some(n => n.status === 418),
    false,
    `P1-8: unregistered child/frame XHR 418 must have ZERO count (got ${JSON.stringify(diagA.network)})`,
  );

  // Another session sess-B MUST NOT read tab 101 diagnostics via browser-level DSH.diagnosticsSummary!
  await assert.rejects(
    h.rpc('DSH.diagnosticsSummary', { tabId: 101 }, undefined, 'sess-B'),
    /TAB_LEASED_BY_OTHER_SESSION|TAB_APPROVAL_REQUIRED/,
    'P1-8: cross-session DSH.diagnosticsSummary must be blocked',
  );
  // After revoking tab 101 access, even sess-A's stale session MUST NOT read DSH.diagnosticsSummary!
  await h.rpc('DSH.returnTaskTabs', { taskId: 'task-p18' }, undefined, 'sess-A');
  await assert.rejects(
    h.rpc('DSH.diagnosticsSummary', { tabId: 101 }, undefined, 'sess-A'),
    /TAB_APPROVAL_REQUIRED/,
    'P1-8: revoked tab must not allow DSH.diagnosticsSummary',
  );
}

// ============================================================================
// 9. Page Operations: verifyFocusTarget, InputEvent(composed:true),
//    SCROLL_POSITION ShadowRoot, extractArticle, WebMCP read-only (0 invokes),
//    and Extension Recorder Chinese IME suppression
// ============================================================================
{
  const pageOpsSrc = await readExt('page-operations.js');
  const dispatchedEvents = [];
  class FakeEvent {
    constructor(type, init = {}) { this.type = type; this.bubbles = Boolean(init.bubbles); this.composed = Boolean(init.composed); }
  }
  class FakeInputEvent extends FakeEvent {
    constructor(type, init = {}) { super(type, init); this.isInputEvent = true; this.data = init.data; this.inputType = init.inputType; }
  }
  class FakeInput {
    nodeType = 1; tagName = 'INPUT'; type = 'text'; isConnected = true; readOnly = false;
    get value() { return this._v ?? ''; }
    set value(v) { this._v = String(v); }
    getAttribute(k) { return this._attrs?.[k] ?? null; }
    matches() { return false; }
    closest() { return null; }
    dispatchEvent(e) { dispatchedEvents.push(e); return true; }
  }

  let webMcpInvokeCalls = 0;
  const docActive = { activeElement: null };
  const shadowHost = { nodeType: 1, tagName: 'MY-HOST', isConnected: true, getRootNode: () => docActive };
  const shadowRoot = { nodeType: 11, host: shadowHost, activeElement: null };
  const shadowInput = new FakeInput();
  shadowInput.getRootNode = () => shadowRoot;
  shadowInput.parentNode = shadowRoot;

  const domCtx = vm.createContext({
    Event: FakeEvent,
    InputEvent: FakeInputEvent,
    HTMLInputElement: FakeInput,
    HTMLTextAreaElement: FakeInput,
    document: {
      title: 'Test Article',
      get activeElement() { return docActive.activeElement; },
      documentElement: { nodeType: 1, tagName: 'HTML' },
      body: { nodeType: 1, tagName: 'BODY' },
      modelContext: {
        getTools: async () => [
          { name: 'search_docs', execute: () => { webMcpInvokeCalls++; } },
          { name: 'get_quote', call: () => { webMcpInvokeCalls++; } },
        ],
      },
    },
    navigator: {
      modelContext: {
        getTools: () => [
          { name: 'list_orders', invoke: () => { webMcpInvokeCalls++; } },
        ],
      },
    },
    getComputedStyle: node => node._style ?? { overflowY: 'visible', overflowX: 'visible', display: 'block', visibility: 'visible' },
    setTimeout,
  });
  domCtx.globalThis = domCtx;
  vm.runInContext(pageOpsSrc, domCtx);
  const ops = domCtx.dshPageOperations;

  // 9a. verifyFocusTarget: detects focus_mismatch & succeeds when owning shadow root + host match
  const runVerify = vm.runInContext(`(${ops.functions.verifyFocusTarget})`, domCtx);
  docActive.activeElement = new FakeInput(); // focus redirected elsewhere!
  shadowRoot.activeElement = null;
  const mismatch = runVerify.call(shadowInput);
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, 'focus_mismatch');

  docActive.activeElement = shadowHost;
  shadowRoot.activeElement = shadowInput;
  const focusedOk = runVerify.call(shadowInput);
  assert.equal(focusedOk.ok, true);
  assert.equal(focusedOk.focused, true);

  // 9b. SET_VALUE & workflowSetValue emit InputEvent with bubbles:true, composed:true
  const runSetVal = vm.runInContext(`(${ops.SET_VALUE})`, domCtx);
  dispatchedEvents.length = 0;
  runSetVal.call(shadowInput, 'hello-shadow');
  assert.equal(dispatchedEvents[0].isInputEvent, true);
  assert.equal(dispatchedEvents[0].bubbles, true);
  assert.equal(dispatchedEvents[0].composed, true);

  const runWfSetVal = vm.runInContext(`(${ops.workflowSetValue})`, domCtx);
  dispatchedEvents.length = 0;
  const wfRes = runWfSetVal.call(shadowInput, 'wf-shadow');
  assert.equal(wfRes.ok, true);
  assert.equal(dispatchedEvents[0].isInputEvent, true);
  assert.equal(dispatchedEvents[0].composed, true);

  // 9c. SCROLL_POSITION pierces ShadowRoot
  const runScrollPos = vm.runInContext(`(${ops.SCROLL_POSITION})`, domCtx);
  shadowHost._style = { overflowY: 'auto', overflowX: 'hidden' };
  shadowHost.scrollHeight = 800;
  shadowHost.clientHeight = 200;
  shadowHost.scrollWidth = 300;
  shadowHost.clientWidth = 300;
  shadowHost.scrollLeft = 0;
  shadowHost.scrollTop = 145;
  assert.deepEqual(JSON.parse(JSON.stringify(runScrollPos.call(shadowInput))), [0, 145]);

  // 9d. extractArticle returns structured read-only article text tagged untrustedPageText: true
  const runArticle = vm.runInContext(`(${ops.functions.extractArticle})`, domCtx);
  const fakeArticle = {
    nodeType: 1,
    tagName: 'ARTICLE',
    hidden: false,
    getAttribute: () => null,
    innerText: 'Main article heading and detailed body paragraph explaining the protocol clearly.',
    querySelectorAll: sel => (sel === 'a' ? [] : sel.includes('p') ? [{}, {}] : []),
    children: [
      { nodeType: 1, tagName: 'H1', hidden: false, getAttribute: () => null, innerText: 'Protocol Guide', children: [] },
      { nodeType: 1, tagName: 'P', hidden: false, getAttribute: () => null, innerText: 'Detailed content paragraph for readers.', children: [] },
      { nodeType: 1, tagName: 'NAV', hidden: false, getAttribute: () => null, innerText: 'Should be skipped nav', children: [] },
    ],
  };
  const articleOut = runArticle.call(fakeArticle);
  assert.equal(articleOut.ok, true);
  assert.equal(articleOut.untrustedPageText, true);
  assert.ok(articleOut.text.includes('# Protocol Guide'));
  assert.ok(articleOut.text.includes('Detailed content paragraph'));
  assert.equal(articleOut.text.includes('Should be skipped nav'), false);

  // 9e. webMcpProbe: strictly read-only metadata detection, ZERO tool execution!
  const runWebMcp = vm.runInContext(`(${ops.functions.webMcpProbe})`, domCtx);
  const probe = await runWebMcp.call(fakeArticle);
  assert.equal(probe.detected, true);
  assert.equal(probe.readOnly, true);
  assert.equal(probe.autoInvokeAllowed, false);
  assert.equal(probe.toolCount, 3);
  assert.deepEqual(JSON.parse(JSON.stringify(probe.toolNames)), ['search_docs', 'get_quote', 'list_orders']);
  assert.equal(webMcpInvokeCalls, 0, 'webMcpProbe must NEVER execute any discovered WebMCP tool');

  // 9f. Extension recorder Chinese IME suppression (isComposing / keyCode 229 / Process / 40ms post-compositionend)
  const recScript = ops.buildExtensionRecorderScript('https://ime.example.test', 'tok-ime');
  assert.doesNotMatch(recScript, /\.value\b/, 'Recorder script must keep ZERO .value references');
  let imeNow = 10_000;
  const listeners = new Map();
  const emitted = [];
  const inputEl = {
    nodeType: 1, tagName: 'INPUT', id: 'search', classList: [],
    getAttribute: k => (k === 'data-testid' ? 'search-box' : null),
    closest: () => null, querySelector: () => null,
  };
  const imeSandbox = {
    Date: { now: () => imeNow },
    location: { origin: 'https://ime.example.test' },
    document: {
      addEventListener: (t, fn) => listeners.set(t, fn),
      removeEventListener: t => listeners.delete(t),
      querySelectorAll: () => [inputEl],
      querySelector: () => null,
    },
    __wcuRecordEvent: raw => emitted.push(JSON.parse(raw)),
  };
  imeSandbox.window = imeSandbox;
  imeSandbox.window.top = imeSandbox;
  imeSandbox.globalThis = imeSandbox;
  vm.runInNewContext(recScript, imeSandbox);

  // Active composition + keyCode 229 + key Process -> ALL suppressed!
  listeners.get('compositionstart')({ isTrusted: true });
  listeners.get('keydown')({ isTrusted: true, key: 'Enter', isComposing: true, keyCode: 229, target: inputEl });
  listeners.get('keydown')({ isTrusted: true, key: 'Process', isComposing: false, keyCode: 229, target: inputEl });
  listeners.get('compositionend')({ isTrusted: true });
  // Trailing Enter 15ms after compositionend (<= 40ms) -> suppressed!
  imeNow += 15;
  listeners.get('keydown')({ isTrusted: true, key: 'Enter', isComposing: false, keyCode: 13, target: inputEl });
  assert.equal(emitted.length, 0, 'IME composing and <=40ms trailing Enter must not be recorded');

  // Genuine Enter 60ms after compositionend (> 40ms) -> recorded!
  imeNow += 45;
  listeners.get('keydown')({ isTrusted: true, key: 'Enter', isComposing: false, keyCode: 13, target: inputEl });
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].kind, 'keypress');
  assert.equal(emitted[0].key, 'Enter');
  imeSandbox.__wcuRecorderCleanup();
}

// ============================================================================
// 10. mcp/browser-extension.mjs: LineSocket mapping + Broker Mux + DACL hostDiag
// ============================================================================
{
  // LineSocket maps all 3 new 0.2.0 element functions and still blocks arbitrary JS
  const writes = [];
  const fakeStream = {
    destroyed: false,
    on: () => {},
    write: chunk => writes.push(JSON.parse(chunk)),
    destroy: () => {},
  };
  const sock = new LineSocket(fakeStream, '', { hostSessionId: 'sess-wire' });
  for (const opName of EXTENSION_V020_ELEMENT_FUNCTIONS) {
    sock.send(JSON.stringify({
      id: 1,
      method: 'Runtime.callFunctionOn',
      params: { objectId: 'obj-1', functionDeclaration: globalThis.dshPageOperations.functions[opName], arguments: [] },
    }));
  }
  assert.deepEqual(writes.map(w => [w.method, w.params.operation, w.hostSessionId]), [
    ['DSH.elementFunction', 'verifyFocusTarget', 'sess-wire'],
    ['DSH.elementFunction', 'extractArticle', 'sess-wire'],
    ['DSH.elementFunction', 'webMcpProbe', 'sess-wire'],
  ]);
  assert.throws(
    () => sock.send(JSON.stringify({ id: 2, method: 'Runtime.evaluate', params: { expression: 'alert(1)' } })),
    /does not provide this page operation/,
  );
  // All 7 new DSH.* commands pass cleanly through LineSocket
  for (const cmd of EXTENSION_V020_COMMANDS) {
    sock.send(JSON.stringify({ id: 10, method: cmd, params: {} }));
  }
  assert.equal(writes.slice(-EXTENSION_V020_COMMANDS.length).map(w => w.method).join(','), EXTENSION_V020_COMMANDS.join(','));

  // DACL hostDiag sanitizer preserves readable error info while stripping secrets/paths
  const diag = sanitizeHostDiag({
    state: 'waiting',
    stage: 'connect',
    reason: 'access_denied',
    errorCode: 'EACCES',
    win32Error: 5,
    elevated: true,
    host: 'exe',
    secretLeak: 'C:\\secret\\path',
  });
  assert.deepEqual(diag, {
    state: 'waiting',
    stage: 'connect',
    reason: 'access_denied',
    errorCode: 'EACCES',
    win32Error: 5,
    elevated: true,
    host: 'exe',
  });

  // Primary + Secondary serveExtension broker multiplexing with Per-Tab lock isolation
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'wcu-v020-wire-'));
  try {
    const pipe = process.platform === 'win32'
      ? `\\\\.\\pipe\\wcu-v020-wire-${randomBytes(6).toString('hex')}`
      : path.join(tmpDir, 'broker.sock');
    const secretFile = path.join(tmpDir, 'secret');
    await writeFile(secretFile, randomBytes(32));

    const dispatched = [];
    const primaryStatuses = [];
    const secondaryStatuses = [];
    const primary = serveExtension({
      pipe,
      secretFile,
      hostSessionId: 'wire-primary',
      enableBrokerMux: true,
      onBrowser: () => {},
      onStatus: s => primaryStatuses.push(s),
      onBrokerCommand: async cmd => {
        dispatched.push(cmd);
        return { ok: true, echoed: cmd.method, session: cmd.hostSessionId };
      },
    });
    for (let i = 0; i < 40 && primary.broker.role !== 'primary'; i++) await sleep(20);
    assert.equal(primary.broker.role, 'primary');

    const secondary = serveExtension({
      pipe,
      secretFile,
      hostSessionId: 'wire-secondary',
      enableBrokerMux: true,
      retryMs: 80,
      onBrowser: () => {},
      onStatus: s => secondaryStatuses.push(s),
    });
    for (let i = 0; i < 60 && secondary.broker.role !== 'secondary'; i++) await sleep(20);
    assert.equal(secondary.broker.role, 'secondary');

    // Primary borrows tab 101 -> Secondary rejected with TAB_LEASED_BY_OTHER_SESSION
    primary.broker.registerBorrowedTab('wire-primary', 101);
    await assert.rejects(
      secondary.broker.sendCommand({ tabId: 101, method: 'DSH.diagnosticsSummary', params: {}, isWrite: false }),
      err => err.code === BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION,
    );
    // Secondary succeeds on independent tab 202
    const res202 = await secondary.broker.sendCommand({ tabId: 202, method: 'DSH.diagnosticsSummary', params: {}, isWrite: false });
    assert.equal(res202.ok, true);
    assert.equal(res202.session, 'wire-secondary');

    secondary.close();
    primary.close();
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

console.log(JSON.stringify({
  passed: true,
  suite: 'extension-v020-wiring',
  manifestZeroNewRequiredPerms: true,
  extensionHelloCompat: true,
  trustedRedactionAndAntiSpoof: true,
  swRestartReconcileAndCanceledLock: true,
  trustedUiSenderAndPolicyGuard: true,
  highRiskClassABAndSixFactorTicket: true,
  diagnosticsHandoffDownloadsContextInbox: true,
  focusShadowArticleWebMcpIme: true,
  brokerMuxAndDaclHostDiag: true,
}));
