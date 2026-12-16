// Regression suite for Issue #178 (v0.7.0 / extension 0.2.0):
// Explicit same-origin session grants ("Allow this site (session)"), child-tab
// non-ownership boundaries, subframe/cross-origin/read-only-borrow isolation,
// passive-disconnect & expiry detach lifecycles, fail-closed capacity caps,
// and target-bound popup revocation UI.
//
// NOTE: This suite runs against simulated MV3 Service Worker and simulated
// popup DOM harnesses (not a real Chrome binary). Real Chrome extension smoke
// tests live in test/browser-extension.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT_DIR = path.join(ROOT, 'extension');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r));
};

function makeStorageArea(initial = {}) {
  const data = { ...initial };
  return {
    _data: data,
    async get(keys) {
      if (keys == null) return { ...data };
      if (typeof keys === 'string') return keys in data ? { [keys]: data[keys] } : {};
      if (Array.isArray(keys)) {
        const out = {};
        for (const k of keys) if (k in data) out[k] = data[k];
        return out;
      }
      const out = {};
      for (const [k, def] of Object.entries(keys)) out[k] = k in data ? data[k] : def;
      return out;
    },
    async set(items) {
      Object.assign(data, items);
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) delete data[k];
    },
  };
}

function loadMessages(locale = 'en') {
  const raw = JSON.parse(fs.readFileSync(path.join(EXT_DIR, '_locales', locale, 'messages.json'), 'utf8'));
  return (key, subs) => {
    const entry = raw[key];
    if (!entry) return '';
    let msg = entry.message;
    const arr = Array.isArray(subs) ? subs : (subs !== undefined ? [subs] : []);
    if (entry.placeholders) {
      for (const [name, spec] of Object.entries(entry.placeholders)) {
        const idx = Number(String(spec.content || '').replace('$', '')) - 1;
        const val = arr[idx] ?? '';
        msg = msg.replace(new RegExp(`\\$${name}\\$`, 'gi'), String(val));
      }
    }
    return msg;
  };
}

function defaultTabs() {
  return [
    { id: 101, windowId: 1, index: 0, active: true, url: 'https://app.example.test/home', title: 'App Home', incognito: false, groupId: -1 },
    { id: 102, windowId: 1, index: 1, active: false, url: 'https://app.example.test/settings', title: 'App Settings', incognito: false, groupId: -1 },
    { id: 103, windowId: 1, index: 2, active: false, url: 'https://app.example.test/orders', title: 'App Orders', incognito: false, groupId: -1 },
    { id: 104, windowId: 1, index: 3, active: false, url: 'https://app.example.test/report', title: 'App Report', incognito: false, groupId: -1 },
    { id: 105, windowId: 1, index: 4, active: false, url: 'https://app.example.test/inbox', title: 'App Inbox', incognito: false, groupId: -1 },
    { id: 110, windowId: 1, index: 5, active: false, url: 'https://sub.app.example.test/dash', title: 'Subdomain', incognito: false, groupId: -1 },
    { id: 111, windowId: 1, index: 6, active: false, url: 'http://app.example.test/home', title: 'HTTP App', incognito: false, groupId: -1 },
    { id: 112, windowId: 1, index: 7, active: false, url: 'https://app.example.test:8443/home', title: 'Port App', incognito: false, groupId: -1 },
    { id: 120, windowId: 1, index: 8, active: false, url: 'https://bank.example.test/pay', title: 'Bank', incognito: false, groupId: -1 },
    { id: 200, windowId: 2, index: 0, active: true, url: 'https://other.example.test/page', title: 'Other Win', incognito: false, groupId: -1 },
  ];
}

async function bootSwHarness({
  localArea = makeStorageArea({ allowed: true }),
  sessionArea = makeStorageArea(),
  initialTabs = defaultTabs(),
  popupWindowId = 1,
} = {}) {
  const tabStore = new Map(initialTabs.map(t => [t.id, { ...t }]));
  let nextTabId = 500;
  let nextGroupId = 10;
  const groups = new Map();
  let nowOffset = 0;

  const messageListeners = [];
  const tabCreatedListeners = [];
  const tabUpdatedListeners = [];
  const tabRemovedListeners = [];
  const dbgEventListeners = [];
  const dbgDetachListeners = [];
  const intervalFns = [];

  let portMsgCb = null;
  let portDisconnectCb = null;
  let rpcId = 0;
  const pendingRpc = new Map();
  const portSent = [];
  const debuggerAttached = new Set();
  const detachLog = [];
  const detachByTab = new Map();

  const runtimeId = 'test-issue178-ext-id';
  const popupUrl = `chrome-extension://${runtimeId}/popup.html`;
  const panelUrl = `chrome-extension://${runtimeId}/library.html`;
  const popupSender = { id: runtimeId, url: popupUrl, documentId: 'doc-popup-1', frameId: 0 };
  const panelSender = { id: runtimeId, url: panelUrl, documentId: 'doc-panel-1', frameId: 0 };
  let activePopupWindowId = popupWindowId;

  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(RealDate.now() + nowOffset);
      else super(...args);
    }
    static now() { return RealDate.now() + nowOffset; }
  }

  const chrome = {
    runtime: {
      id: runtimeId,
      lastError: null,
      getURL: p => `chrome-extension://${runtimeId}/${p}`,
      getManifest: () => ({ version: '0.2.0', name: 'DSH Browser Connector' }),
      getContexts: async filter => {
        const urls = filter?.documentUrls ?? [];
        const out = [];
        if (!urls.length || urls.includes(popupUrl)) {
          out.push({ contextType: 'POPUP', documentUrl: popupUrl, documentId: 'doc-popup-1', windowId: activePopupWindowId, incognito: false });
        }
        if (!urls.length || urls.includes(panelUrl)) {
          out.push({ contextType: 'SIDE_PANEL', documentUrl: panelUrl, documentId: 'doc-panel-1', windowId: activePopupWindowId, incognito: false });
        }
        return out;
      },
      sendMessage: async () => {},
      onMessage: { addListener: fn => messageListeners.push(fn) },
      onStartup: { addListener: () => {} },
      onInstalled: { addListener: () => {} },
      connectNative: () => ({
        postMessage: msg => {
          portSent.push(msg);
          if (msg?.id && pendingRpc.has(msg.id)) {
            const { resolve, reject } = pendingRpc.get(msg.id);
            pendingRpc.delete(msg.id);
            if (msg.error) {
              const e = new Error(msg.error.message || 'RPC error');
              if (msg.error.code) e.code = msg.error.code;
              reject(e);
            } else {
              resolve(msg.result);
            }
          }
        },
        onMessage: { addListener: fn => { portMsgCb = fn; } },
        onDisconnect: { addListener: fn => { portDisconnectCb = fn; } },
        disconnect: () => { portDisconnectCb?.(); },
      }),
    },
    storage: { local: localArea, session: sessionArea, onChanged: { addListener: () => {} } },
    i18n: { getMessage: loadMessages('en'), getUILanguage: () => 'en' },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
    alarms: { create: async () => {}, clear: async () => {}, onAlarm: { addListener: () => {}, hasListener: () => false } },
    permissions: { contains: async () => false, onAdded: { addListener: () => {} }, onRemoved: { addListener: () => {} } },
    contextMenus: { removeAll: async () => {}, create: () => {}, onClicked: { addListener: () => {}, hasListener: () => false } },
    notifications: { create: async () => 'n1', onClicked: { addListener: () => {}, hasListener: () => false } },
    sidePanel: { setPanelBehavior: async () => {}, open: async () => {} },
    windows: {
      update: async () => {},
      onFocusChanged: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
    },
    tabs: {
      get: async id => {
        const t = tabStore.get(id);
        if (!t) throw new Error(`No tab ${id}`);
        return { ...t };
      },
      query: async q => {
        let list = [...tabStore.values()];
        if (q?.active !== undefined) list = list.filter(t => t.active === q.active);
        if (q?.windowId !== undefined) list = list.filter(t => t.windowId === q.windowId);
        else if (q?.lastFocusedWindow) list = list.filter(t => t.windowId === 1);
        return list.map(t => ({ ...t }));
      },
      create: async opts => {
        const id = ++nextTabId;
        const t = {
          id,
          windowId: opts?.windowId ?? 1,
          index: tabStore.size,
          active: Boolean(opts?.active),
          url: opts?.url || 'about:blank',
          title: '',
          incognito: Boolean(opts?.incognito),
          groupId: -1,
          ...(Number.isInteger(opts?.openerTabId) ? { openerTabId: opts.openerTabId } : {}),
        };
        tabStore.set(id, t);
        for (const fn of tabCreatedListeners) void fn({ ...t });
        return { ...t };
      },
      update: async (id, patch) => {
        const t = tabStore.get(id);
        if (!t) throw new Error(`No tab ${id}`);
        if (patch.active) {
          for (const other of tabStore.values()) {
            if (other.windowId === t.windowId) other.active = other.id === id;
          }
        }
        Object.assign(t, patch);
        return { ...t };
      },
      remove: async id => {
        tabStore.delete(id);
        debuggerAttached.delete(id);
        for (const fn of tabRemovedListeners) void fn(id);
      },
      group: async ({ tabIds, groupId }) => {
        const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
        const gid = Number.isInteger(groupId) ? groupId : ++nextGroupId;
        groups.set(gid, { id: gid, title: 'DSH', color: 'blue' });
        for (const tid of ids) {
          const t = tabStore.get(tid);
          if (t) t.groupId = gid;
        }
        return gid;
      },
      ungroup: async tabIds => {
        const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
        for (const tid of ids) {
          const t = tabStore.get(tid);
          if (t) t.groupId = -1;
        }
      },
      onCreated: { addListener: fn => tabCreatedListeners.push(fn) },
      onUpdated: { addListener: fn => tabUpdatedListeners.push(fn) },
      onRemoved: { addListener: fn => tabRemovedListeners.push(fn) },
      onDetached: { addListener: () => {} },
      onMoved: { addListener: () => {} },
      onActivated: { addListener: () => {} },
    },
    tabGroups: {
      update: async (gid, patch) => {
        const g = groups.get(gid) ?? { id: gid };
        Object.assign(g, patch);
        groups.set(gid, g);
        return g;
      },
      get: async gid => groups.get(gid) ?? { id: gid, title: 'DSH', color: 'blue' },
      query: async () => [...groups.values()],
    },
    debugger: {
      getTargets: async () => [...tabStore.values()].map(t => ({
        id: `target-${t.id}`,
        type: 'page',
        tabId: t.id,
        url: t.url,
        title: t.title,
        attached: debuggerAttached.has(t.id),
      })),
      attach: async ({ tabId }) => {
        debuggerAttached.add(tabId);
      },
      detach: async ({ tabId }) => {
        debuggerAttached.delete(tabId);
        detachLog.push(tabId);
        detachByTab.set(tabId, (detachByTab.get(tabId) ?? 0) + 1);
      },
      sendCommand: async (target, method) => {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: tabStore.get(target.tabId)?.url || '' } } };
        if (method === 'Runtime.evaluate') return { result: { value: true } };
        return {};
      },
      onEvent: { addListener: fn => dbgEventListeners.push(fn) },
      onDetach: { addListener: fn => dbgDetachListeners.push(fn) },
    },
  };

  const unrefSetTimeout = (fn, ms, ...args) => {
    const t = setTimeout(fn, ms, ...args);
    t.unref?.();
    return t;
  };
  const ctx = vm.createContext({
    chrome,
    console,
    crypto,
    URL,
    URLSearchParams,
    Date: FakeDate,
    Math,
    Promise,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    JSON,
    setTimeout: unrefSetTimeout,
    clearTimeout,
    setInterval: fn => {
      intervalFns.push(fn);
      return intervalFns.length;
    },
    clearInterval: () => {},
    navigator: { userAgent: 'Chrome/135.0.0.0' },
  });
  ctx.globalThis = ctx;
  ctx.self = ctx;
  ctx.importScripts = (...files) => {
    for (const f of files) {
      const code = fs.readFileSync(path.join(EXT_DIR, f), 'utf8');
      vm.runInContext(code, ctx, { filename: f });
    }
  };

  const swCode = fs.readFileSync(path.join(EXT_DIR, 'sw.js'), 'utf8');
  vm.runInContext(swCode, ctx, { filename: 'sw.js' });
  await flush();
  await sleep(10);

  const rpc = (method, params = {}, sessionId = undefined, hostSessionId = 'sess-A') => new Promise((resolve, reject) => {
    const id = ++rpcId;
    pendingRpc.set(id, { resolve, reject });
    portMsgCb?.({ id, method, params, ...(sessionId ? { sessionId } : {}), hostSessionId });
  });

  const uiSend = (req, sender = popupSender) => new Promise((resolve, reject) => {
    let settled = false;
    const reply = res => {
      if (!settled) { settled = true; resolve(res); }
    };
    for (const fn of messageListeners) {
      try {
        const ret = fn(req, sender, reply);
        if (ret === true) return;
      } catch (e) {
        if (!settled) { settled = true; reject(e); }
        return;
      }
    }
    if (!settled) resolve(undefined);
  });

  const setActiveTab = tabId => {
    const target = tabStore.get(tabId);
    if (!target) throw new Error(`No tab ${tabId}`);
    for (const t of tabStore.values()) {
      if (t.windowId === target.windowId) t.active = t.id === tabId;
    }
  };

  const addTab = tab => {
    const t = { windowId: 1, index: tabStore.size, active: false, title: '', incognito: false, groupId: -1, ...tab };
    tabStore.set(t.id, t);
    for (const fn of tabCreatedListeners) void fn({ ...t });
    return t;
  };

  const updateTab = (tabId, change) => {
    const t = tabStore.get(tabId);
    if (!t) throw new Error(`No tab ${tabId}`);
    Object.assign(t, change);
    for (const fn of tabUpdatedListeners) void fn(tabId, change, { ...t });
  };

  const fireDebuggerEvent = (source, method, params) => {
    for (const fn of dbgEventListeners) void fn(source, method, params);
  };

  const disconnectPort = (errMsg = 'pipe closed') => {
    chrome.runtime.lastError = errMsg ? { message: errMsg } : null;
    portDisconnectCb?.();
    chrome.runtime.lastError = null;
  };

  const runMaintenanceTicks = () => {
    for (const fn of [...intervalFns]) fn();
  };

  return {
    ctx,
    tabStore,
    groups,
    portSent,
    debuggerAttached,
    detachLog,
    detachByTab,
    popupSender,
    panelSender,
    localArea,
    sessionArea,
    rpc,
    uiSend,
    setActiveTab,
    setPopupWindowId: wid => { activePopupWindowId = wid; },
    addTab,
    updateTab,
    fireDebuggerEvent,
    disconnectPort,
    runMaintenanceTicks,
    advanceNow: ms => { nowOffset += ms; },
  };
}

// ============================================================================
// Part 1: P0-1 regression — page-opened child tabs NEVER implicitly inherit
// owned status or close rights; explicit same-origin session grant bridges
// same-origin child tabs safely without granting close permission.
// ============================================================================
{
  const h = await bootSwHarness();

  // DSH creates an owned task tab via Target.createTarget
  const { targetId: ownedTargetId } = await h.rpc(
    'Target.createTarget',
    { url: 'https://app.example.test/dashboard' },
    undefined,
    'sess-A',
  );
  const ownedTabId = Number(ownedTargetId.replace('target-', ''));
  assert.equal(h.ctx.dshTabAccess.isOwnedTab(ownedTabId, 'sess-A'), true);
  assert.equal(h.ctx.dshTabAccess.isClosableOwnedTab(ownedTabId, 'sess-A'), true);

  // Page spawns same-origin, cross-origin, and about:blank child tabs (target="_blank")
  const childSame = h.addTab({ id: 202, openerTabId: ownedTabId, url: 'https://app.example.test/detail' });
  const childCross = h.addTab({ id: 203, openerTabId: ownedTabId, url: 'https://bank.example.test/pay' });
  const childBlank = h.addTab({ id: 204, openerTabId: ownedTabId, url: 'about:blank' });
  await flush();

  for (const child of [childSame, childCross, childBlank]) {
    assert.equal(h.ctx.dshTabAccess.isOwnedTab(child.id), false, `Child tab ${child.id} must NOT implicitly inherit owned`);
    assert.equal(h.ctx.dshTabAccess.isClosableOwnedTab(child.id), false, `Child tab ${child.id} must NOT inherit close rights`);
    await assert.rejects(
      h.rpc('Target.closeTarget', { targetId: `target-${child.id}` }, undefined, 'sess-A'),
      /USER_TAB_CLOSE_FORBIDDEN/,
      `Child tab ${child.id} must refuse Target.closeTarget`,
    );
  }

  // Without explicit same-origin session grant, same-origin child tab requires approval
  await assert.rejects(
    h.rpc('Target.attachToTarget', { targetId: 'target-202' }, undefined, 'sess-A'),
    /TAB_APPROVAL_REQUIRED/,
  );

  // User explicitly approves "Allow this site (session)" on child tab 202 (https://app.example.test)
  h.setActiveTab(202);
  const st = await h.uiSend({ type: 'tab-access-status', windowId: 1 });
  assert.equal(st.pending, true);
  const allowRes = await h.uiSend({ type: 'tab-access-allow', requestId: st.requestId, scope: 'origin', windowId: 1 });
  assert.equal(allowRes.allowed, true);
  assert.equal(allowRes.scope, 'origin');

  // Same-origin child tab 202 now works smoothly AND another same-origin child tab 205 works immediately!
  const { sessionId: s202 } = await h.rpc('Target.attachToTarget', { targetId: 'target-202' }, undefined, 'sess-A');
  await h.rpc('Input.insertText', { text: 'ok' }, s202, 'sess-A');
  h.addTab({ id: 205, openerTabId: ownedTabId, url: 'https://app.example.test/item/42' });
  await flush();
  const { sessionId: s205 } = await h.rpc('Target.attachToTarget', { targetId: 'target-205' }, undefined, 'sess-A');
  await h.rpc('Page.getFrameTree', {}, s205, 'sess-A');

  // Even with site session grant active, child tabs NEVER gain close rights!
  await assert.rejects(
    h.rpc('Target.closeTarget', { targetId: 'target-202' }, undefined, 'sess-A'),
    /USER_TAB_CLOSE_FORBIDDEN/,
  );
  await assert.rejects(
    h.rpc('Page.close', {}, s202, 'sess-A'),
    /USER_TAB_CLOSE_FORBIDDEN/,
  );

  // Cross-origin child tab 203 STILL requires explicit approval
  await assert.rejects(
    h.rpc('Target.attachToTarget', { targetId: 'target-203' }, undefined, 'sess-A'),
    /TAB_APPROVAL_REQUIRED/,
  );
}

// ============================================================================
// Part 2: Explicit "Allow this site (session)" — exact-origin, subframe/cross-
// origin rejection (P1-2), read_only borrow precedence across docEpoch (P1-3),
// cross-session borrow conflict (P1-3), off-origin detach, Bloat Veto checks.
// ============================================================================
{
  const h = await bootSwHarness();

  await assert.rejects(
    h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A'),
    /TAB_APPROVAL_REQUIRED/,
  );
  await assert.rejects(
    h.rpc('Target.attachToTarget', { targetId: 'target-102' }, undefined, 'sess-A'),
    /TAB_APPROVAL_REQUIRED/,
  );

  h.setActiveTab(101);
  const status101 = await h.uiSend({ type: 'tab-access-status', windowId: 1 });
  assert.equal(status101.pending, true);
  assert.equal(status101.origin, 'https://app.example.test');

  // Unknown scope & untrusted sender fail closed
  const badScope = await h.uiSend({ type: 'tab-access-allow', requestId: status101.requestId, scope: 'wildcard', windowId: 1 });
  assert.equal(badScope.allowed, false);
  const badSender = await h.uiSend(
    { type: 'tab-access-allow', requestId: status101.requestId, scope: 'origin', windowId: 1 },
    { id: 'spoof', url: h.popupSender.url, frameId: 0 },
  );
  assert.equal(badSender, undefined);

  // Trusted popup approves "Allow this site (session)"
  const allowRes = await h.uiSend({
    type: 'tab-access-allow',
    requestId: status101.requestId,
    scope: 'origin',
    windowId: 1,
  });
  assert.equal(allowRes.allowed, true);
  assert.equal(allowRes.scope, 'origin');
  assert.equal(allowRes.originGranted, true);
  assert.equal(allowRes.originGrantSessions, 1);

  // Bloat Veto & download alignment checks:
  // - No unconsumed originGrants snapshot in companion-status payload
  // - No dead revokeEpoch field on originGrant entry; allowDownload aligns with read_write
  const compStatus = await h.uiSend({ type: 'companion-status' }, h.panelSender);
  assert.equal('originGrants' in compStatus, false, 'Bloat Veto: companion-status must not ship unconsumed originGrants');
  const grants = h.ctx.dshTabAccess.listOriginGrants('sess-A');
  assert.equal(grants.length, 1);
  assert.equal(grants[0].allowDownload, true);
  assert.equal('revokeEpoch' in grants[0], false);

  // Sibling pending prompt on tab 102 cleared automatically; already-open tabs 101, 102, 103 work
  h.setActiveTab(102);
  const st102 = await h.uiSend({ type: 'tab-access-status', windowId: 1 });
  assert.equal(st102.pending, false);
  assert.equal(st102.originGranted, true);

  const { sessionId: s101 } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A');
  const { sessionId: s102 } = await h.rpc('Target.attachToTarget', { targetId: 'target-102' }, undefined, 'sess-A');
  const { sessionId: s103 } = await h.rpc('Target.attachToTarget', { targetId: 'target-103' }, undefined, 'sess-A');

  // Same-origin reloads & navigation preserve continuity
  h.updateTab(101, { url: 'https://app.example.test/home?v=2', status: 'loading' });
  h.updateTab(101, { status: 'complete' });
  await h.rpc('Input.insertText', { text: 'still-allowed' }, s101, 'sess-A');
  await h.rpc('Input.insertText', { text: 'open-tab-ok' }, s102, 'sess-A');
  await h.rpc('Input.insertText', { text: 'third-tab-ok' }, s103, 'sess-A');

  // Exact-origin isolation: subdomain, http, port, different site all rejected
  for (const tid of [110, 111, 112, 120]) {
    await assert.rejects(
      h.rpc('Target.attachToTarget', { targetId: `target-${tid}` }, undefined, 'sess-A'),
      /TAB_APPROVAL_REQUIRED/,
      `Tab ${tid} (non-matching origin) must NOT inherit https://app.example.test session grant`,
    );
  }

  // P1-2: Subframe and cross-origin flags MUST be rejected fail-closed under origin_session_grant
  await assert.rejects(
    h.ctx.dshTabAccess.requireTab(101, { hostSessionId: 'sess-A', isSubframe: true }),
    /ORIGIN_GRANT_SUBFRAME_FORBIDDEN/,
  );
  await assert.rejects(
    h.ctx.dshTabAccess.requireTab(101, { hostSessionId: 'sess-A', isCrossOrigin: true }),
    /ORIGIN_GRANT_SUBFRAME_FORBIDDEN/,
  );
  // Real sw.js iframe Target.attachToTarget on OOPIF cross-origin iframe & about:srcdoc
  h.fireDebuggerEvent({ tabId: 101 }, 'Target.attachedToTarget', {
    sessionId: 'child-oopif-1',
    targetInfo: { targetId: 'frame-pay-1', type: 'iframe', url: 'https://pay.other.test/card', title: 'Card' },
  });
  h.fireDebuggerEvent({ tabId: 101 }, 'Target.attachedToTarget', {
    sessionId: 'child-srcdoc-1',
    targetInfo: { targetId: 'frame-srcdoc-1', type: 'iframe', url: 'about:srcdoc', title: 'Sandboxed' },
  });
  await assert.rejects(
    h.rpc('Target.attachToTarget', { targetId: 'frame-pay-1' }, undefined, 'sess-A'),
    /ORIGIN_GRANT_SUBFRAME_FORBIDDEN/,
    'OOPIF cross-origin iframe attach must be rejected under origin_session_grant',
  );
  await assert.rejects(
    h.rpc('Target.attachToTarget', { targetId: 'frame-srcdoc-1' }, undefined, 'sess-A'),
    /ORIGIN_GRANT_SUBFRAME_FORBIDDEN/,
    'about:srcdoc subframe attach must be rejected under origin_session_grant',
  );
  // Subframe JS dialog via openDialog.childSessionId must also be rejected under origin_session_grant
  h.fireDebuggerEvent({ tabId: 101, sessionId: 'child-oopif-1' }, 'Page.javascriptDialogOpening', {
    type: 'alert',
    message: 'subframe alert',
    url: 'https://pay.other.test/card',
  });
  await assert.rejects(
    h.rpc('Page.handleJavaScriptDialog', { accept: true }, s101, 'sess-A'),
    /ORIGIN_GRANT_SUBFRAME_FORBIDDEN/,
    'Subframe JS dialog command must be rejected under origin_session_grant',
  );

  // P1-3a: read_only borrow precedence MUST survive docEpoch change and NEVER escalate to originGrant
  const borrowRoReq = await h.rpc('DSH.requestTabBorrow', {
    taskId: 'task-ro',
    tabs: [{ tabId: 104, access: 'read_only' }],
  }, undefined, 'sess-A');
  assert.equal(borrowRoReq.status, 'pending');
  const borrowRoApprove = await h.uiSend({
    type: 'tab-borrow-approve',
    requestId: borrowRoReq.requestId,
    tabIds: [104],
  }, h.panelSender);
  assert.equal(borrowRoApprove.ok, true);
  const { sessionId: s104 } = await h.rpc('Target.attachToTarget', { targetId: 'target-104' }, undefined, 'sess-A');
  await assert.rejects(
    h.rpc('Input.insertText', { text: 'no-write-same-doc' }, s104, 'sess-A'),
    /TAB_READ_ONLY_BORROW/,
  );
  // Bump docEpoch via same-origin reload — write MUST STILL throw TAB_READ_ONLY_BORROW (never delete borrow & escalate!)
  h.updateTab(104, { url: 'https://app.example.test/report?page=2', status: 'loading' });
  h.updateTab(104, { status: 'complete' });
  await assert.rejects(
    h.rpc('Input.insertText', { text: 'no-write-after-reload' }, s104, 'sess-A'),
    /TAB_READ_ONLY_BORROW/,
    'P1-3: docEpoch change on read_only borrow must NOT delete borrow and fall through to originGrant',
  );
  // Read on tab 104 must still be served by task_borrow (read_only), proving borrow remained intact
  const roCheck = await h.ctx.dshTabAccess.requireTab(104, { hostSessionId: 'sess-A', isWrite: false });
  assert.equal(roCheck.grantedBy, 'task_borrow');
  assert.equal(roCheck.access, 'read_only');

  // P1-3b: Cross-session borrow request AND approve must BOTH detect foreign originAttached!
  const crossReq = await h.rpc('DSH.requestTabBorrow', {
    taskId: 'task-b-1',
    tabs: [{ tabId: 102, access: 'read_only' }],
  }, undefined, 'sess-B');
  assert.equal(crossReq.ok, false);
  assert.equal(crossReq.deniedTabs[0]?.reason, 'TAB_LEASED_BY_OTHER_SESSION');

  // Race case: sess-B requests borrow on tab 105 BEFORE sess-A attaches it via originGrant,
  // then sess-A attaches tab 105, then sess-B tries to approve -> approveTabBorrow must reject!
  const raceReq = await h.rpc('DSH.requestTabBorrow', {
    taskId: 'task-b-race',
    tabs: [{ tabId: 105, access: 'read_only' }],
  }, undefined, 'sess-B');
  assert.equal(raceReq.status, 'pending');
  await h.rpc('Target.attachToTarget', { targetId: 'target-105' }, undefined, 'sess-A');
  const raceApprove = await h.uiSend({
    type: 'tab-borrow-approve',
    requestId: raceReq.requestId,
    tabIds: [105],
  }, h.panelSender);
  assert.equal(raceApprove.ok, false);
  assert.equal(raceApprove.rejectedTabIds[0]?.reason, 'TAB_LEASED_BY_OTHER_SESSION');

  // Off-origin navigation immediately detaches ONLY that tab while preserving original site grant
  const detachesBeforeNav = h.detachByTab.get(102) ?? 0;
  h.updateTab(102, { url: 'https://other.example.test/landing', status: 'loading' });
  await flush();
  assert.equal((h.detachByTab.get(102) ?? 0) - detachesBeforeNav, 1, 'Off-origin nav must immediately detach tab 102');
  assert.equal(h.ctx.dshTabAccess.listOriginGrants('sess-A').length, 1, 'Original site grant stays active until revoked/expired');

  // USER_TAB_CLOSE_FORBIDDEN
  await assert.rejects(
    h.rpc('Target.closeTarget', { targetId: 'target-101' }, undefined, 'sess-A'),
    /USER_TAB_CLOSE_FORBIDDEN/,
  );
  await assert.rejects(
    h.rpc('Page.close', {}, s101, 'sess-A'),
    /USER_TAB_CLOSE_FORBIDDEN/,
  );
}

// ============================================================================
// Part 3: Lifecycles — REAL passive disconnect (P1-1), expiry detach via
// maintenance tick + independent-auth preservation (P1-4), fail-closed caps
// (P1-4), returnTaskTabs with/without taskId (P2-1/P2-2), SW restart, single-tab.
// ============================================================================
{
  // 3a. P1-1: REAL passive port disconnect on the SAME SW instance
  const sharedLocal = makeStorageArea({ allowed: true });
  const sharedSession = makeStorageArea();
  const h = await bootSwHarness({ localArea: sharedLocal, sessionArea: sharedSession });

  // Persist a read-only lease in sessionStore to verify passive disconnect preserves read-only recovery
  await h.ctx.dshSessionStore.upsertLease({
    hostSessionId: 'sess-keep',
    taskId: 'task-keep',
    tabId: 103,
    topOrigin: 'https://app.example.test',
    access: 'read_only',
    docEpoch: 1,
    source: 'task_borrow',
    expiresAt: Date.now() + 600_000,
  });

  // Grant origin session lease for sess-A and attach tab 101; also create pending prompt on tab 200
  await assert.rejects(h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A'), /TAB_APPROVAL_REQUIRED/);
  await assert.rejects(h.rpc('Target.attachToTarget', { targetId: 'target-200' }, undefined, 'sess-A'), /TAB_APPROVAL_REQUIRED/);
  h.setActiveTab(101);
  const st1 = await h.uiSend({ type: 'tab-access-status', windowId: 1 });
  await h.uiSend({ type: 'tab-access-allow', requestId: st1.requestId, scope: 'origin', windowId: 1 });
  await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A');
  assert.equal(h.ctx.dshTabAccess.listOriginGrants('sess-A').length, 1);

  const detachesBeforeDisc = h.detachByTab.get(101) ?? 0;
  h.disconnectPort('pipe closed');
  await flush();

  assert.equal((h.detachByTab.get(101) ?? 0) - detachesBeforeDisc, 1, 'Passive disconnect must detach active tab');
  assert.equal(h.ctx.dshTabAccess.listOriginGrants().length, 0, 'P1-1: Passive disconnect MUST clear originGrants on same SW');
  assert.equal(
    h.ctx.dshSessionStore.listLeases({ hostSessionId: 'sess-keep' }).length,
    1,
    'P1-1: Passive disconnect must preserve persisted read-only store for recovery',
  );
  h.setPopupWindowId(2);
  const st200AfterDisc = await h.uiSend({ type: 'tab-access-status', windowId: 2 });
  assert.equal(st200AfterDisc.pending, false, 'P1-1: Passive disconnect must clear pending prompts');
}

{
  // 3b. P1-4: Expiry detach via REAL maintenance tick + independent-auth preservation
  const h = await bootSwHarness();
  await assert.rejects(h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A'), /TAB_APPROVAL_REQUIRED/);
  h.setActiveTab(101);
  const st = await h.uiSend({ type: 'tab-access-status', windowId: 1 });
  await h.uiSend({ type: 'tab-access-allow', requestId: st.requestId, scope: 'origin', windowId: 1 });
  const { sessionId: s101 } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A');

  // Create an independently owned tab on the SAME origin and attach it
  const { targetId: ownedTid } = await h.rpc('Target.createTarget', { url: 'https://app.example.test/owned' }, undefined, 'sess-A');
  const ownedTabId = Number(ownedTid.replace('target-', ''));
  const { sessionId: sOwned } = await h.rpc('Target.attachToTarget', { targetId: ownedTid }, undefined, 'sess-A');

  // Advance clock by 31 minutes, refresh tab.last right before tick (by sending a command on owned tab so idle detach wouldn't fire on ownedTabId; keep 101 openDialog so idle detach does NOT mask expiry detach!)
  h.fireDebuggerEvent({ tabId: 101 }, 'Page.javascriptDialogOpening', { type: 'alert', message: 'wait' });
  h.advanceNow(31 * 60 * 1000);
  // Touch owned tab so idle detach doesn't fire on owned tab either
  await h.rpc('Page.getFrameTree', {}, sOwned, 'sess-A');

  const d101Before = h.detachByTab.get(101) ?? 0;
  const dOwnedBefore = h.detachByTab.get(ownedTabId) ?? 0;
  h.runMaintenanceTicks();
  await flush();

  assert.equal(h.ctx.dshTabAccess.listOriginGrants('sess-A').length, 0, 'Expired originGrant must be cleared');
  assert.equal((h.detachByTab.get(101) ?? 0) - d101Before, 1, 'P1-4: Expired originGrant MUST detach attached tab 101 via maintenance tick');
  assert.equal((h.detachByTab.get(ownedTabId) ?? 0) - dOwnedBefore, 0, 'P1-4: Independently owned tab must NOT be detached on originGrant expiry');
  assert.equal(h.debuggerAttached.has(ownedTabId), true);
  await assert.rejects(h.rpc('Page.getFrameTree', {}, s101, 'sess-A'), /Session with given id not found/);
}

{
  // 3c. P1-4: Fail-closed capacity caps for MAX_ORIGIN_GRANTS (64) & MAX_ORIGIN_ATTACHED (256)
  const h = await bootSwHarness();
  const maxGrants = h.ctx.dshTabAccess.MAX_ORIGIN_GRANTS;
  assert.equal(maxGrants, 64);

  for (let i = 0; i < maxGrants; i++) {
    const tid = 600 + i;
    h.addTab({ id: tid, url: `https://cap${i}.example.test/p`, active: false });
    await assert.rejects(h.rpc('Target.attachToTarget', { targetId: `target-${tid}` }, undefined, 'sess-A'), /TAB_APPROVAL_REQUIRED/);
    h.setActiveTab(tid);
    const st = await h.uiSend({ type: 'tab-access-status', windowId: 1 });
    const ok = await h.uiSend({ type: 'tab-access-allow', requestId: st.requestId, scope: 'origin', windowId: 1 });
    assert.equal(ok.allowed, true);
  }
  assert.equal(h.ctx.dshTabAccess.listOriginGrants('sess-A').length, maxGrants);

  // 65th distinct origin MUST be refused fail-closed without evicting cap0!
  h.addTab({ id: 700, url: 'https://cap-overflow.example.test/p', active: false });
  await assert.rejects(h.rpc('Target.attachToTarget', { targetId: 'target-700' }, undefined, 'sess-A'), /TAB_APPROVAL_REQUIRED/);
  h.setActiveTab(700);
  const stOver = await h.uiSend({ type: 'tab-access-status', windowId: 1 });
  const resOver = await h.uiSend({ type: 'tab-access-allow', requestId: stOver.requestId, scope: 'origin', windowId: 1 });
  assert.equal(resOver.allowed, false);
  assert.equal(resOver.reason, 'origin_grant_cap_reached');
  assert.ok(
    h.ctx.dshTabAccess.listOriginGrants('sess-A').some(g => g.origin === 'https://cap0.example.test'),
    'P1-4: Cap overflow must refuse new grant rather than evicting active grant',
  );

  // Now test MAX_ORIGIN_ATTACHED (256) against REAL debugger attachments (not pure focus/activate checks)
  const h2 = await bootSwHarness();
  const maxAttached = h2.ctx.dshTabAccess.MAX_ORIGIN_ATTACHED;
  assert.equal(maxAttached, 256);
  await assert.rejects(h2.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A'), /TAB_APPROVAL_REQUIRED/);
  h2.setActiveTab(101);
  const stA = await h2.uiSend({ type: 'tab-access-status', windowId: 1 });
  await h2.uiSend({ type: 'tab-access-allow', requestId: stA.requestId, scope: 'origin', windowId: 1 });

  // Target.activateTarget does NOT consume originAttached slots
  for (let i = 0; i < 5; i++) {
    const tid = 900 + i;
    h2.addTab({ id: tid, url: `https://app.example.test/focus/${i}`, active: false });
    await h2.rpc('Target.activateTarget', { targetId: `target-${tid}` }, undefined, 'sess-A');
  }
  assert.equal(h2.debuggerAttached.size, 0, 'P2: Target.activateTarget must not attach or pin originAttached slots');

  // Attach tab 101 + 255 more tabs = 256 concurrent real debugger attachments
  const { sessionId: sFirst } = await h2.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A');
  for (let i = 1; i < maxAttached; i++) {
    const tid = 1000 + i;
    h2.addTab({ id: tid, url: `https://app.example.test/p/${i}`, active: false });
    await h2.rpc('Target.attachToTarget', { targetId: `target-${tid}` }, undefined, 'sess-A');
  }
  assert.equal(h2.debuggerAttached.size, maxAttached);

  // 257th tab MUST reject fail-closed with ORIGIN_ATTACHED_CAP_REACHED without attaching debugger or dropping tab 101
  h2.addTab({ id: 2000, url: 'https://app.example.test/p/overflow', active: false });
  await assert.rejects(
    h2.rpc('Target.attachToTarget', { targetId: 'target-2000' }, undefined, 'sess-A'),
    /ORIGIN_ATTACHED_CAP_REACHED/,
    'P1-4/P2: Exceeding MAX_ORIGIN_ATTACHED must fail closed instead of dropping active attachments',
  );
  assert.equal(h2.debuggerAttached.has(2000), false);
  // Confirm tab 101 is STILL tracked (cross-session borrow on tab 101 still blocked!)
  const stillTracked = await h2.rpc('DSH.requestTabBorrow', { taskId: 't', tabs: [{ tabId: 101, access: 'read_only' }] }, undefined, 'sess-B');
  assert.equal(stillTracked.ok, false);
  assert.equal(stillTracked.deniedTabs[0]?.reason, 'TAB_LEASED_BY_OTHER_SESSION');

  // Detaching tab 101 frees 1 slot -> 257th tab can now attach cleanly!
  await h2.rpc('Target.detachFromTarget', { sessionId: sFirst }, undefined, 'sess-A');
  assert.equal(h2.debuggerAttached.has(101), false);
  const { sessionId: s2000 } = await h2.rpc('Target.attachToTarget', { targetId: 'target-2000' }, undefined, 'sess-A');
  assert.ok(s2000);
  assert.equal(h2.debuggerAttached.has(2000), true);
}

{
  // 3d. returnTaskTabs with taskId vs without taskId + SW restart non-persistence + single-tab docEpoch
  const sharedLocal = makeStorageArea({ allowed: true });
  const sharedSession = makeStorageArea();
  const h = await bootSwHarness({ localArea: sharedLocal, sessionArea: sharedSession });

  await assert.rejects(h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A'), /TAB_APPROVAL_REQUIRED/);
  h.setActiveTab(101);
  const st = await h.uiSend({ type: 'tab-access-status', windowId: 1 });
  await h.uiSend({ type: 'tab-access-allow', requestId: st.requestId, scope: 'origin', windowId: 1 });
  await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A');

  const bReq = await h.rpc('DSH.requestTabBorrow', { taskId: 'task-sub', tabs: [{ tabId: 104, access: 'read_only' }] }, undefined, 'sess-A');
  await h.uiSend({ type: 'tab-borrow-approve', requestId: bReq.requestId, tabIds: [104] }, h.panelSender);

  // Returning ONLY task-sub keeps session-level originGrant AND does not detach tab 101
  const d101BeforeTaskReturn = h.detachByTab.get(101) ?? 0;
  await h.ctx.dshTabAccess.returnTaskTabs({ hostSessionId: 'sess-A', taskId: 'task-sub' });
  await flush();
  assert.equal(h.ctx.dshTabAccess.listOriginGrants('sess-A').length, 1, 'Single-task returnTaskTabs(taskId) preserves session originGrant');
  assert.equal((h.detachByTab.get(101) ?? 0) - d101BeforeTaskReturn, 0);

  // Full session returnTaskTabs({ hostSessionId }) revokes originGrant AND detaches tab 101
  await h.ctx.dshTabAccess.returnTaskTabs({ hostSessionId: 'sess-A' });
  await flush();
  assert.equal(h.ctx.dshTabAccess.listOriginGrants('sess-A').length, 0);
  assert.equal((h.detachByTab.get(101) ?? 0) - d101BeforeTaskReturn, 1);

  // Re-grant originGrant then simulate cold SW restart -> MUST NOT persist!
  await assert.rejects(h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A'), /TAB_APPROVAL_REQUIRED/);
  const st2 = await h.uiSend({ type: 'tab-access-status', windowId: 1 });
  await h.uiSend({ type: 'tab-access-allow', requestId: st2.requestId, scope: 'origin', windowId: 1 });
  const hRestart = await bootSwHarness({ localArea: sharedLocal, sessionArea: sharedSession });
  assert.equal(hRestart.ctx.dshTabAccess.listOriginGrants().length, 0, 'originGrants must never persist across SW restart');
  await assert.rejects(
    hRestart.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A'),
    /TAB_APPROVAL_REQUIRED/,
  );

  // Single-tab default ("Allow this tab") still enforces strict docEpoch invalidation on reload
  hRestart.setActiveTab(101);
  const stSingle = await hRestart.uiSend({ type: 'tab-access-status', windowId: 1 });
  const allowSingle = await hRestart.uiSend({ type: 'tab-access-allow', requestId: stSingle.requestId, windowId: 1 });
  assert.equal(allowSingle.allowed, true);
  assert.equal(allowSingle.scope, 'tab');
  const { sessionId: sSingle } = await hRestart.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A');
  hRestart.updateTab(101, { url: 'https://app.example.test/home?reloaded=1', status: 'loading' });
  await assert.rejects(
    hRestart.rpc('Input.insertText', { text: 'blocked' }, sSingle, 'sess-A'),
    /TAB_APPROVAL_REQUIRED|DOC_EPOCH_MISMATCH/,
  );
}

// ============================================================================
// Part 4: P1-5 — Target-bound revocation (origin + windowId validation),
// multi-session reporting, non-occlusion by pending, and popup DOM feedback.
// ============================================================================
{
  const h = await bootSwHarness();

  // Grant https://app.example.test for BOTH sess-A and sess-B
  await assert.rejects(h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A'), /TAB_APPROVAL_REQUIRED/);
  h.setActiveTab(101);
  const stA = await h.uiSend({ type: 'tab-access-status', windowId: 1 });
  await h.uiSend({ type: 'tab-access-allow', requestId: stA.requestId, scope: 'origin', windowId: 1 });
  await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A');

  // sess-B requests tab 102 on SAME origin -> creates pending for sess-B while sess-A already has originGrant!
  await assert.rejects(h.rpc('Target.attachToTarget', { targetId: 'target-102' }, undefined, 'sess-B'), /TAB_APPROVAL_REQUIRED/);
  h.setActiveTab(102);
  const stWhilePending = await h.uiSend({ type: 'tab-access-status', windowId: 1 });
  assert.equal(stWhilePending.pending, true);
  assert.equal(stWhilePending.originGranted, true, 'P1-5: status must still report originGranted while another request is pending');
  assert.equal(stWhilePending.originGrantSessions, 1);

  // Approve sess-B as well and attach tab 102 -> now 2 sessions hold https://app.example.test
  const resB = await h.uiSend({ type: 'tab-access-allow', requestId: stWhilePending.requestId, scope: 'origin', windowId: 1 });
  assert.equal(resB.originGrantSessions, 2);
  await h.rpc('Target.attachToTarget', { targetId: 'target-102' }, undefined, 'sess-B');

  // Target binding failures on tab-access-revoke-origin:
  // 1) Missing origin -> rejected
  const noOrigin = await h.uiSend({ type: 'tab-access-revoke-origin', windowId: 1 });
  assert.equal(noOrigin.revoked, false);
  assert.equal(noOrigin.reason, 'origin_required');
  assert.equal(h.ctx.dshTabAccess.listOriginGrants().length, 2);

  // 2) Window mismatch (popup context is windowId 1, request claims windowId 2) -> rejected
  const wrongWin = await h.uiSend({ type: 'tab-access-revoke-origin', origin: 'https://app.example.test', windowId: 2 });
  assert.equal(wrongWin.revoked, false);
  assert.equal(wrongWin.reason, 'window_mismatch');
  assert.equal(h.ctx.dshTabAccess.listOriginGrants().length, 2);

  // 3) Active tab switched to https://bank.example.test while popup sends https://app.example.test -> rejected!
  h.setActiveTab(120);
  const wrongOrigin = await h.uiSend({ type: 'tab-access-revoke-origin', origin: 'https://app.example.test', windowId: 1 });
  assert.equal(wrongOrigin.revoked, false);
  assert.equal(wrongOrigin.reason, 'origin_mismatch');
  assert.equal(h.ctx.dshTabAccess.listOriginGrants().length, 2);

  // 4) Switch back to https://app.example.test tab -> matching origin + windowId revokes BOTH sessions and detaches BOTH tabs!
  h.setActiveTab(101);
  const d101Before = h.detachByTab.get(101) ?? 0;
  const d102Before = h.detachByTab.get(102) ?? 0;
  const revOk = await h.uiSend({ type: 'tab-access-revoke-origin', origin: 'https://app.example.test', windowId: 1 });
  await flush();
  assert.equal(revOk.revoked, true);
  assert.equal(revOk.detachedCount, 2);
  assert.deepEqual([...revOk.revokedSessions].sort(), ['sess-A', 'sess-B']);
  assert.equal((h.detachByTab.get(101) ?? 0) - d101Before, 1);
  assert.equal((h.detachByTab.get(102) ?? 0) - d102Before, 1);
  assert.equal(h.ctx.dshTabAccess.listOriginGrants().length, 0);
}

{
  // Popup DOM harness verifying #allow-site, #revoke-site target binding, non-occlusion by pending,
  // multi-session copy, untrusted click blocking, and explicit #site-grant-error display.
  function makeEl(id, extra = {}) {
    const listeners = new Map();
    return {
      id,
      hidden: true,
      disabled: false,
      checked: true,
      textContent: '',
      dataset: {},
      style: { setProperty() {} },
      classList: { toggle() {}, add() {}, remove() {} },
      setAttribute() {},
      removeAttribute() {},
      replaceChildren() {},
      append() {},
      after() {},
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      async trigger(type, event = { isTrusted: true }) {
        const list = listeners.get(type) ?? [];
        for (const fn of list) await fn({ currentTarget: this, ...event });
      },
      ...extra,
    };
  }

  const ids = [
    'extension-name', 'version', 'open-companion', 'state', 'policy-badge', 'stop-record', 'stop',
    'reconnect-now', 'hint', 'cancel-lock-banner', 'resume-cancel', 'handoff-banner', 'handoff-title',
    'handoff-curtain', 'handoff-summary', 'handoff-focus', 'handoff-open', 'borrow-banner',
    'borrow-summary', 'borrow-review', 'tab-access', 'tab-origin', 'allow-tab', 'allow-site',
    'tab-site-note', 'tab-error', 'site-grant', 'site-grant-label', 'revoke-site', 'site-grant-error',
    'record-access', 'record-origin', 'allow-record', 'record-note', 'record-error', 'allow',
    'extension-update', 'update-title', 'update-permissions', 'update-state',
    'apply-extension-update', 'defer-extension-update', 'library-controls', 'library', 'library-error',
  ];
  const els = new Map(ids.map(id => [id, makeEl(id)]));
  els.get('allow').checked = true;

  let currentAccessState = {
    pending: true,
    allowed: false,
    requestId: 'req-dom-1',
    origin: 'https://app.example.test',
    originGranted: true,
    originGrantSessions: 2,
  };
  let nextRevokeResult = { revoked: false, reason: 'origin_mismatch' };
  const sentMessages = [];

  const document = {
    documentElement: { lang: 'en' },
    head: { querySelector: () => ({}), append() {} },
    getElementById: id => els.get(id) ?? null,
    querySelector: () => makeEl('q'),
    querySelectorAll: () => [],
    createElement: tag => makeEl(tag),
  };

  const popupCtx = vm.createContext({
    document,
    console,
    Promise,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    setTimeout,
    clearTimeout,
    chrome: {
      runtime: {
        id: 'popup-test-id',
        getManifest: () => ({ version: '0.2.0' }),
        onMessage: { addListener: () => {} },
        sendMessage: async msg => {
          sentMessages.push(msg);
          if (msg.type === 'status') return { allowed: true, state: 'connected', version: '0.2.0', tabs: [] };
          if (msg.type === 'tab-access-status') return { ...currentAccessState };
          if (msg.type === 'record-access-status') return { pending: false, allowed: false };
          if (msg.type === 'tab-access-allow') {
            currentAccessState = {
              pending: false,
              allowed: true,
              originGranted: msg.scope === 'origin',
              originGrantSessions: 2,
              origin: 'https://app.example.test',
            };
            return { pending: false, allowed: true, scope: msg.scope || 'tab', originGranted: msg.scope === 'origin', origin: 'https://app.example.test' };
          }
          if (msg.type === 'tab-access-revoke-origin') {
            if (nextRevokeResult.revoked) {
              currentAccessState = { pending: false, allowed: false, originGranted: false, originGrantSessions: 0 };
            }
            return { ...nextRevokeResult };
          }
          return {};
        },
      },
      windows: { getCurrent: async () => ({ id: 7, type: 'normal', incognito: false }) },
      sidePanel: { open: async () => {} },
      storage: { local: makeStorageArea() },
      permissions: { contains: async () => false },
      i18n: { getMessage: loadMessages('en'), getUILanguage: () => 'en' },
    },
    dshBrowserTools: { libraryStatus: async () => ({ available: false }) },
    dshPopupUpdate: { bind: () => ({ render: () => {} }), oldManifest: () => false, install: () => ({ render: () => {}, update: () => {} }) },
  });
  popupCtx.globalThis = popupCtx;
  popupCtx.window = popupCtx;

  const popupCode = fs.readFileSync(path.join(EXT_DIR, 'popup.js'), 'utf8');
  vm.runInContext(popupCode, popupCtx, { filename: 'popup.js' });
  await flush();
  await sleep(10);

  // P1-5: When BOTH pending and originGranted are true, BOTH #tab-access AND #site-grant are visible!
  assert.equal(els.get('tab-access').hidden, false, '#tab-access visible for pending request');
  assert.equal(els.get('site-grant').hidden, false, 'P1-5: pending prompt must NOT hide active #site-grant revoke bar');
  assert.ok(
    els.get('site-grant-label').textContent.includes('2') && els.get('site-grant-label').textContent.includes('https://app.example.test'),
    'P1-5: multi-session grant label must explicitly show session count and origin',
  );

  // Untrusted click rejected
  const beforeUntrusted = sentMessages.length;
  await els.get('allow-site').trigger('click', { isTrusted: false });
  await els.get('revoke-site').trigger('click', { isTrusted: false });
  assert.equal(sentMessages.length, beforeUntrusted);

  // Failed revoke (origin_mismatch) sends exact displayed origin + windowId AND shows #site-grant-error!
  await els.get('revoke-site').trigger('click', { isTrusted: true });
  await flush();
  const revFailMsg = sentMessages.find(m => m.type === 'tab-access-revoke-origin');
  assert.deepEqual(JSON.parse(JSON.stringify(revFailMsg)), {
    type: 'tab-access-revoke-origin',
    origin: 'https://app.example.test',
    windowId: 7,
  }, 'P1-5: #revoke-site must send exact displayed origin and windowId');
  assert.equal(els.get('site-grant-error').hidden, false, 'P1-5: failed revoke must show visible error feedback');
  assert.ok(els.get('site-grant-error').textContent.length > 0);

  // Successful revoke hides #site-grant and clears #site-grant-error
  nextRevokeResult = { revoked: true, origin: 'https://app.example.test', detachedCount: 1 };
  await els.get('revoke-site').trigger('click', { isTrusted: true });
  await flush();
  assert.equal(els.get('site-grant').hidden, true);
  assert.equal(els.get('site-grant-error').hidden, true);

  // Strict-mode popup UI hides #allow-site and #tab-site-note when allowSiteScope === false
  currentAccessState = {
    pending: true,
    allowed: false,
    requestId: 'req-strict-1',
    origin: 'https://app.example.test',
    originGranted: false,
    originGrantSessions: 0,
    allowSiteScope: false,
  };
  await popupCtx.refreshTabAccess();
  assert.equal(els.get('tab-access').hidden, false);
  assert.equal(els.get('allow-site').hidden, true, 'P1-1: Strict mode must hide #allow-site button in popup');
  assert.equal(els.get('tab-site-note').hidden, true, 'P1-1: Strict mode must hide #tab-site-note in popup');
}

// ============================================================================
// Part 5: R2 Combination-State Regressions — Strict mode & circuit breaker
// (P1-1), independent single-tab grant preservation (P1-2), atomic multi-tab
// borrow approval across expired originGrant / concurrent epoch change (P1-3).
// ============================================================================
{
  // 5a-1. P1-1: Initial strict mode blocks scope:'origin' and enforces per-tab confirmation
  const h = await bootSwHarness();
  const setStrict = await h.uiSend({ type: 'policy-set-mode', mode: 'strict' }, h.panelSender);
  assert.equal(setStrict.ok, true);
  assert.equal(h.ctx.dshAccessPolicy.getEffectiveMode('sess-A'), 'strict');

  await assert.rejects(h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A'), /TAB_APPROVAL_REQUIRED/);
  h.setActiveTab(101);
  const stStrict = await h.uiSend({ type: 'tab-access-status', windowId: 1 });
  assert.equal(stStrict.pending, true);
  assert.equal(stStrict.allowSiteScope, false, 'Strict mode must report allowSiteScope: false');

  const denyOrigin = await h.uiSend({ type: 'tab-access-allow', requestId: stStrict.requestId, scope: 'origin', windowId: 1 });
  assert.equal(denyOrigin.allowed, false);
  assert.equal(denyOrigin.reason, 'strict_mode_single_tab_only');
  assert.equal(h.ctx.dshTabAccess.listOriginGrants().length, 0);

  // Single-tab approval on tab 101 still succeeds, while same-origin tab 102 still requires separate confirmation
  const okSingle = await h.uiSend({ type: 'tab-access-allow', requestId: stStrict.requestId, scope: 'tab', windowId: 1 });
  assert.equal(okSingle.allowed, true);
  await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A');
  await assert.rejects(h.rpc('Target.attachToTarget', { targetId: 'target-102' }, undefined, 'sess-A'), /TAB_APPROVAL_REQUIRED/);
}

{
  // 5a-2. P1-1: balanced -> strict -> balanced invalidates site grant, detaches origin-only tab,
  // preserves independent single-tab grant, and NEVER restores old site grant upon returning to balanced.
  const h = await bootSwHarness();

  // Independent single-tab grant on tab 103
  await assert.rejects(h.rpc('Target.attachToTarget', { targetId: 'target-103' }, undefined, 'sess-A'), /TAB_APPROVAL_REQUIRED/);
  h.setActiveTab(103);
  const st103 = await h.uiSend({ type: 'tab-access-status', windowId: 1 });
  await h.uiSend({ type: 'tab-access-allow', requestId: st103.requestId, scope: 'tab', windowId: 1 });
  const { sessionId: s103 } = await h.rpc('Target.attachToTarget', { targetId: 'target-103' }, undefined, 'sess-A');

  // Site session grant on tab 101
  await assert.rejects(h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A'), /TAB_APPROVAL_REQUIRED/);
  h.setActiveTab(101);
  const st101 = await h.uiSend({ type: 'tab-access-status', windowId: 1 });
  await h.uiSend({ type: 'tab-access-allow', requestId: st101.requestId, scope: 'origin', windowId: 1 });
  await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A');

  const d101Before = h.detachByTab.get(101) ?? 0;
  const d103Before = h.detachByTab.get(103) ?? 0;
  await h.uiSend({ type: 'policy-set-mode', mode: 'strict' }, h.panelSender);
  await flush();

  assert.equal(h.ctx.dshTabAccess.listOriginGrants().length, 0, 'Switching to strict must clear site grants');
  assert.equal((h.detachByTab.get(101) ?? 0) - d101Before, 1, 'Origin-only tab 101 must detach on strict switch');
  assert.equal((h.detachByTab.get(103) ?? 0) - d103Before, 0, 'Independent single-tab grant on 103 must stay attached');
  await h.rpc('Page.getFrameTree', {}, s103, 'sess-A');
  await assert.rejects(h.rpc('Target.attachToTarget', { targetId: 'target-102' }, undefined, 'sess-A'), /TAB_APPROVAL_REQUIRED/);

  // Returning to balanced MUST NOT restore the revoked site grant!
  await h.uiSend({ type: 'policy-set-mode', mode: 'balanced' }, h.panelSender);
  assert.equal(h.ctx.dshTabAccess.listOriginGrants().length, 0);
  await assert.rejects(h.rpc('Target.attachToTarget', { targetId: 'target-102' }, undefined, 'sess-A'), /TAB_APPROVAL_REQUIRED/);
}

{
  // 5a-3. P1-1: Denial circuit breaker tripping into strict revokes that session's site grant,
  // detaches origin-only tab, preserves independent single-tab grant, and reset never restores old grant.
  const h = await bootSwHarness();

  await assert.rejects(h.rpc('Target.attachToTarget', { targetId: 'target-103' }, undefined, 'sess-A'), /TAB_APPROVAL_REQUIRED/);
  h.setActiveTab(103);
  const st103 = await h.uiSend({ type: 'tab-access-status', windowId: 1 });
  await h.uiSend({ type: 'tab-access-allow', requestId: st103.requestId, scope: 'tab', windowId: 1 });
  const { sessionId: s103 } = await h.rpc('Target.attachToTarget', { targetId: 'target-103' }, undefined, 'sess-A');

  await assert.rejects(h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A'), /TAB_APPROVAL_REQUIRED/);
  h.setActiveTab(101);
  const st101 = await h.uiSend({ type: 'tab-access-status', windowId: 1 });
  await h.uiSend({ type: 'tab-access-allow', requestId: st101.requestId, scope: 'origin', windowId: 1 });
  await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A');

  const d101Before = h.detachByTab.get(101) ?? 0;
  const d103Before = h.detachByTab.get(103) ?? 0;
  for (let i = 0; i < 3; i++) {
    const req = await h.rpc('DSH.requestTabBorrow', { taskId: `deny-${i}`, tabs: [{ tabId: 110, access: 'read_only' }] }, undefined, 'sess-A');
    await h.uiSend({ type: 'tab-borrow-deny', requestId: req.requestId }, h.panelSender);
  }
  await flush();

  assert.equal(h.ctx.dshAccessPolicy.getEffectiveMode('sess-A'), 'strict');
  assert.equal(h.ctx.dshTabAccess.listOriginGrants('sess-A').length, 0, 'Tripped circuit breaker must clear session site grants');
  assert.equal((h.detachByTab.get(101) ?? 0) - d101Before, 1, 'Origin-only tab 101 must detach on circuit breaker trip');
  assert.equal((h.detachByTab.get(103) ?? 0) - d103Before, 0, 'Independent single-tab grant on 103 must survive circuit trip');
  await h.rpc('Page.getFrameTree', {}, s103, 'sess-A');

  // Resetting circuit breaker restores balanced mode without reviving the old site grant
  await h.uiSend({ type: 'policy-reset-circuit-breaker', hostSessionId: 'sess-A' }, h.panelSender);
  assert.equal(h.ctx.dshAccessPolicy.getEffectiveMode('sess-A'), 'balanced');
  assert.equal(h.ctx.dshTabAccess.listOriginGrants('sess-A').length, 0);
  await assert.rejects(h.rpc('Target.attachToTarget', { targetId: 'target-102' }, undefined, 'sess-A'), /TAB_APPROVAL_REQUIRED/);
}

{
  // 5b. P1-2: Independent single-tab grant on tab 101 stays identical across site grant + revoke,
  // regardless of whether an intermediate read occurs on tab 101 (checks grant, debugger, and sessionStore).
  for (const withIntermediateRead of [false, true]) {
    const h = await bootSwHarness();
    await assert.rejects(h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A'), /TAB_APPROVAL_REQUIRED/);
    h.setActiveTab(101);
    const st101 = await h.uiSend({ type: 'tab-access-status', windowId: 1 });
    await h.uiSend({ type: 'tab-access-allow', requestId: st101.requestId, scope: 'tab', windowId: 1 });
    const { sessionId: s101 } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A');
    await flush();
    assert.equal(h.debuggerAttached.has(101), true);
    assert.equal(h.ctx.dshSessionStore.listLeases({ hostSessionId: 'sess-A', tabId: 101 }).length, 1);

    // Approve site grant on same-origin tab 102 and attach tab 102
    await assert.rejects(h.rpc('Target.attachToTarget', { targetId: 'target-102' }, undefined, 'sess-A'), /TAB_APPROVAL_REQUIRED/);
    h.setActiveTab(102);
    const st102 = await h.uiSend({ type: 'tab-access-status', windowId: 1 });
    await h.uiSend({ type: 'tab-access-allow', requestId: st102.requestId, scope: 'origin', windowId: 1 });
    await h.rpc('Target.attachToTarget', { targetId: 'target-102' }, undefined, 'sess-A');

    if (withIntermediateRead) {
      await h.rpc('Page.getFrameTree', {}, s101, 'sess-A');
    }

    // Revoke site grant from tab 102
    h.setActiveTab(102);
    const rev = await h.uiSend({ type: 'tab-access-revoke-origin', origin: 'https://app.example.test', windowId: 1 });
    await flush();
    assert.equal(rev.revoked, true);

    // Tab 102 (origin-only) is detached and requires approval
    assert.equal(h.debuggerAttached.has(102), false);
    await assert.rejects(h.rpc('Target.attachToTarget', { targetId: 'target-102' }, undefined, 'sess-A'), /TAB_APPROVAL_REQUIRED/);

    // Tab 101 (independent single-tab grant) keeps identical auth, debugger attachment, and persisted lease!
    const g101 = await h.ctx.dshTabAccess.requireTab(101, { hostSessionId: 'sess-A', isWrite: false });
    assert.equal(g101.grantedBy, 'tab_grant', `P1-2 (intermediateRead=${withIntermediateRead}): tab 101 must retain independent tab_grant`);
    assert.equal(h.debuggerAttached.has(101), true, `P1-2 (intermediateRead=${withIntermediateRead}): tab 101 debugger must stay attached`);
    assert.equal(
      h.ctx.dshSessionStore.listLeases({ hostSessionId: 'sess-A', tabId: 101 }).length,
      1,
      `P1-2 (intermediateRead=${withIntermediateRead}): persisted lease count must stay consistent`,
    );
    await h.rpc('Page.getFrameTree', {}, s101, 'sess-A');
  }
}

{
  // 5c. P1-3: Unrelated expired originGrant during pending multi-tab borrow approval must NOT cause
  // partial commit; and a real concurrent epoch change during approval leaves 0 partial borrows.
  const hAtomic = await bootSwHarness();
  await assert.rejects(hAtomic.rpc('Target.attachToTarget', { targetId: 'target-200' }, undefined, 'sess-A'), /TAB_APPROVAL_REQUIRED/);
  hAtomic.setPopupWindowId(2);
  hAtomic.setActiveTab(200);
  const st200b = await hAtomic.uiSend({ type: 'tab-access-status', windowId: 2 });
  await hAtomic.uiSend({ type: 'tab-access-allow', requestId: st200b.requestId, scope: 'origin', windowId: 2 });
  assert.equal(hAtomic.ctx.dshTabAccess.listOriginGrants('sess-A').length, 1);

  // Advance 28 minutes (originGrant has 2 minutes left), create 2-tab borrow request (5m TTL),
  // then advance 3 minutes so originGrant expires while borrowPending is still valid!
  hAtomic.advanceNow(28 * 60 * 1000);
  hAtomic.setPopupWindowId(1);
  const bReq2 = await hAtomic.rpc('DSH.requestTabBorrow', {
    taskId: 'task-atomic-2',
    tabs: [
      { tabId: 110, access: 'read_only' },
      { tabId: 120, access: 'read_only' },
    ],
  }, undefined, 'sess-A');
  assert.equal(bReq2.status, 'pending');

  hAtomic.advanceNow(3 * 60 * 1000);
  const approveRes = await hAtomic.uiSend({
    type: 'tab-borrow-approve',
    requestId: bReq2.requestId,
    tabIds: [110, 120],
  }, hAtomic.panelSender);
  assert.equal(approveRes.ok, true, 'P1-3: unrelated expired originGrant must not abort 2-tab borrow approval');
  assert.deepEqual([...approveRes.approvedTabIds].sort((a, b) => a - b), [110, 120]);
  assert.deepEqual(
    Array.from(hAtomic.ctx.dshTabAccess.listBorrowedTabs('sess-A'), x => x.tabId).sort((a, b) => a - b),
    [110, 120],
  );
  assert.equal(hAtomic.ctx.dshTabAccess.listPendingBorrows().length, 0);
  assert.equal(hAtomic.ctx.dshTabAccess.listOriginGrants('sess-A').length, 0);

  // Verify real concurrent epoch mutation mid-approval aborts atomically with ZERO partial borrows!
  const hRace = await bootSwHarness();
  const raceReq = await hRace.rpc('DSH.requestTabBorrow', {
    taskId: 'task-race-abort',
    tabs: [
      { tabId: 110, access: 'read_only' },
      { tabId: 120, access: 'read_only' },
    ],
  }, undefined, 'sess-A');
  const origTabsGet = hRace.ctx.chrome.tabs.get;
  let getCalls = 0;
  hRace.ctx.chrome.tabs.get = async id => {
    getCalls++;
    const tab = await origTabsGet(id);
    if (getCalls === 2) {
      // Simulate concurrent access change while second tab is being inspected
      hRace.ctx.dshTabAccess.reset({ hostSessionId: 'sess-other' });
    }
    return tab;
  };
  const abortRes = await hRace.uiSend({
    type: 'tab-borrow-approve',
    requestId: raceReq.requestId,
    tabIds: [110, 120],
  }, hRace.panelSender);
  hRace.ctx.chrome.tabs.get = origTabsGet;
  assert.equal(abortRes.ok, false);
  assert.equal(abortRes.reason, 'access_changed');
  assert.equal(hRace.ctx.dshTabAccess.listBorrowedTabs('sess-A').length, 0, 'P1-3: aborted approval must leave ZERO partial borrows');

  // R3 P1: Mid-approval candidate tab close OR cross-origin navigation must abort commit atomically
  // (zero borrowed tabs, zero persisted leases, zero tab-group borrows, zero tabBorrowChanged events).
  for (const mode of ['close', 'cross_origin']) {
    const hMid = await bootSwHarness();
    const midReq = await hMid.rpc('DSH.requestTabBorrow', {
      taskId: `task-mid-${mode}`,
      tabs: [
        { tabId: 110, access: 'read_only' },
        { tabId: 120, access: 'read_only' },
      ],
    }, undefined, 'sess-A');
    const origGet = hMid.ctx.chrome.tabs.get;
    let calls = 0;
    hMid.ctx.chrome.tabs.get = async id => {
      calls++;
      const tab = await origGet(id);
      if (calls === 2) {
        if (mode === 'close') {
          await hMid.ctx.chrome.tabs.remove(110);
        } else {
          hMid.updateTab(110, { url: 'https://evil.example.test/hijack', status: 'loading' });
        }
      }
      return tab;
    };
    const midRes = await hMid.uiSend({
      type: 'tab-borrow-approve',
      requestId: midReq.requestId,
      tabIds: [110, 120],
    }, hMid.panelSender);
    hMid.ctx.chrome.tabs.get = origGet;
    await flush();
    assert.equal(midRes.ok, false, `R3-P1 (${mode}): mid-approval candidate transition must abort commit`);
    assert.equal(midRes.reason, 'access_changed');
    assert.equal(hMid.ctx.dshTabAccess.listBorrowedTabs('sess-A').length, 0, `R3-P1 (${mode}): must leave 0 borrowed tabs`);
    assert.equal(hMid.ctx.dshSessionStore.listLeases({ hostSessionId: 'sess-A' }).length, 0, `R3-P1 (${mode}): must leave 0 persisted leases`);
    assert.equal(hMid.groups.size, 0, `R3-P1 (${mode}): must not create or mutate tab groups`);
    assert.equal(
      hMid.portSent.filter(m => m?.method === 'DSH.tabBorrowChanged').length,
      0,
      `R3-P1 (${mode}): must not emit DSH.tabBorrowChanged on aborted commit`,
    );
  }

  // R3 P2: Single-tab read_write on 101 + site grant on same-origin 102 -> reloading 101 seamlessly
  // transitions to origin_session_grant on the very first call (zero spurious DOC_EPOCH_MISMATCH / pending),
  // while single-tab-only (no site grant) and strict/subframe still fail closed.
  {
    const hReload = await bootSwHarness();
    await assert.rejects(hReload.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A'), /TAB_APPROVAL_REQUIRED/);
    hReload.setActiveTab(101);
    const st101 = await hReload.uiSend({ type: 'tab-access-status', windowId: 1 });
    await hReload.uiSend({ type: 'tab-access-allow', requestId: st101.requestId, scope: 'tab', windowId: 1 });
    const { sessionId: s101 } = await hReload.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-A');

    await assert.rejects(hReload.rpc('Target.attachToTarget', { targetId: 'target-102' }, undefined, 'sess-A'), /TAB_APPROVAL_REQUIRED/);
    hReload.setActiveTab(102);
    const st102 = await hReload.uiSend({ type: 'tab-access-status', windowId: 1 });
    await hReload.uiSend({ type: 'tab-access-allow', requestId: st102.requestId, scope: 'origin', windowId: 1 });

    // Same-origin reload on 101 -> BOTH first and second Page.getFrameTree succeed, popup has pending:false!
    hReload.updateTab(101, { url: 'https://app.example.test/home?v=next', status: 'loading' });
    hReload.updateTab(101, { status: 'complete' });
    await hReload.rpc('Page.getFrameTree', {}, s101, 'sess-A');
    await hReload.rpc('Page.getFrameTree', {}, s101, 'sess-A');
    hReload.setActiveTab(101);
    const stAfter = await hReload.uiSend({ type: 'tab-access-status', windowId: 1 });
    assert.equal(stAfter.pending, false, 'R3-P2: reload covered by active site grant must not create pending prompt');
    assert.equal(stAfter.originGranted, true);
    assert.equal(hReload.ctx.dshSessionStore.listLeases({ hostSessionId: 'sess-A', tabId: 101 }).length, 0);
    // Subframe still rejected fail-closed even after transition
    await assert.rejects(
      hReload.ctx.dshTabAccess.requireTab(101, { hostSessionId: 'sess-A', isSubframe: true }),
      /ORIGIN_GRANT_SUBFRAME_FORBIDDEN/,
    );
    // Revoking site grant after reload-transition immediately detaches tab 101 (tracked in originAttached)
    const revAfterTrans = await hReload.uiSend({ type: 'tab-access-revoke-origin', origin: 'https://app.example.test', windowId: 1 });
    await flush();
    assert.equal(revAfterTrans.revoked, true);
    assert.equal(hReload.debuggerAttached.has(101), false, 'R3-P2: tab transitioned to origin_session_grant must detach on site revoke');
  }
}

console.log('PASS v7-issue178-tab-continuity');
