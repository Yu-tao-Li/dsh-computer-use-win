// Wave 6A-12 hardening verification suite for Extension 0.2.0:
// Covers SPA pushState docVersion, SystemInfo.getProcessInfo PID passthrough,
// idle detach exemptions, passive disconnect + SW cold-restart recovery,
// AX concurrency & dshChecked anti-spoof, selectAll, desensitized Network events,
// single-pass EXTRACT_ARTICLE O(N) performance & Shadow/slot penetration,
// readSafeValue (-webkit-text-security + OTP/PIN), ACCEPTS (step/min/max),
// sr-only pre-checked checkbox scan, extended selectors (text/, aria/, xpath/, pierce/),
// 10h bounded memory stores, host.mjs state:waiting dedup, IME isComposing guard,
// borrow checkbox persistence, popup visible error & 320px/dark-mode contrast >= 4.5:1,
// plus 0 new required permissions and 0 dynamic JS checks.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { createCompanionController } from '../extension/library.js';

const ROOT = process.cwd();
const EXT_DIR = join(ROOT, 'extension');
const readExt = name => readFile(join(EXT_DIR, name), 'utf8');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const plain = v => JSON.parse(JSON.stringify(v));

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
const popupHtml = await readExt('popup.html');
const popupJs = await readExt('popup.js');
const popupCss = await readExt('popup.css');
const libraryHtml = await readExt('library.html');
const libraryJs = await readExt('library.js');
const hostSrc = await readFile(join(ROOT, 'extension-host', 'host.mjs'), 'utf8');
const zhMessages = JSON.parse(await readFile(join(EXT_DIR, '_locales', 'zh_CN', 'messages.json'), 'utf8'));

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

function createSwHarness({ localStorageArea, sessionStorageArea, initialTabs, manifestVersion = '0.2.0' } = {}) {
  const local = localStorageArea || createMemoryStorageArea({ allowed: true, profile: 'prof-w6' });
  const session = sessionStorageArea || createMemoryStorageArea();
  const tabMap = new Map((initialTabs || [
    { id: 101, windowId: 1, index: 0, groupId: -1, active: true, incognito: false, url: 'https://app.example.test/home', title: 'App Home' },
    { id: 102, windowId: 1, index: 1, groupId: -1, active: false, incognito: false, url: 'https://docs.example.test/page', title: 'Docs Page' },
  ]).map(t => [t.id, { ...t }]));

  const attachedTabs = new Set();
  const detachedCalls = [];
  const ungroupCalls = [];
  const moveCalls = [];
  const portSent = [];
  const runtimeBroadcasts = [];
  const intervals = new Map();
  let nextIntervalId = 1;
  const timeouts = new Map();
  let nextTimeoutId = 1;
  let nowOffset = 0;

  let portMessageCb = null;
  let portDisconnectCb = null;
  let debuggerEventCb = null;
  let debuggerDetachCb = null;
  let uiMessageCb = null;
  let connectNativeCount = 0;
  let nextLastError = null;
  let sendCommandHook = null;

  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [RealDate.now() + nowOffset])); }
    static now() { return RealDate.now() + nowOffset; }
  }

  const chrome = {
    runtime: {
      id: 'ext-w6-test',
      get lastError() { return nextLastError; },
      getManifest: () => ({ ...manifest, version: manifestVersion }),
      getURL: p => `chrome-extension://ext-w6-test/${p}`,
      getContexts: async ({ contextTypes, documentUrls } = {}) => {
        const all = [
          { contextType: 'POPUP', documentUrl: 'chrome-extension://ext-w6-test/popup.html', incognito: false },
          { contextType: 'SIDE_PANEL', documentUrl: 'chrome-extension://ext-w6-test/library.html', incognito: false },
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
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {},
    },
    i18n: {
      getMessage: k => zhMessages[k]?.message || k,
      getUILanguage: () => 'zh-CN',
    },
    permissions: {
      contains: async () => false,
      onAdded: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
    },
    alarms: {
      create: () => {},
      clear: async () => true,
      onAlarm: { addListener: () => {} },
    },
    windows: {
      update: async () => ({}),
      onRemoved: { addListener: () => {} },
    },
    sidePanel: {
      setPanelBehavior: async () => {},
      open: async () => {},
    },
    contextMenus: {
      removeAll: () => {},
      create: () => {},
      update: () => {},
      onClicked: { addListener: () => {}, hasListener: () => false },
    },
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
      ungroup: async tabIds => {
        const list = Array.isArray(tabIds) ? tabIds : [tabIds];
        for (const id of list) {
          ungroupCalls.push(id);
          const t = tabMap.get(id);
          if (t) t.groupId = -1;
        }
      },
      move: async (tabId, props) => {
        moveCalls.push({ tabId, ...props });
        const t = tabMap.get(tabId);
        if (t) {
          if (Number.isInteger(props.windowId)) t.windowId = props.windowId;
          if (Number.isInteger(props.index)) t.index = props.index;
        }
        return t ? { ...t } : {};
      },
      group: async ({ groupId, tabIds }) => {
        const gid = Number.isInteger(groupId) ? groupId : 77;
        for (const id of (Array.isArray(tabIds) ? tabIds : [tabIds])) {
          const t = tabMap.get(id);
          if (t) t.groupId = gid;
        }
        return gid;
      },
      onCreated: { addListener: () => {} },
      onUpdated: { addListener: () => {} },
      onActivated: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
      onDetached: { addListener: () => {} },
      onAttached: { addListener: () => {} },
      onMoved: { addListener: () => {} },
    },
    tabGroups: {
      query: async () => [],
      update: async () => ({}),
      onRemoved: { addListener: () => {} },
    },
    debugger: {
      getTargets: async () => [...tabMap.values()].map(t => ({
        id: `target-${t.id}`,
        type: 'page',
        tabId: t.id,
        url: t.url,
        title: t.title,
      })),
      attach: async ({ tabId }) => { attachedTabs.add(tabId); },
      detach: async ({ tabId }) => {
        attachedTabs.delete(tabId);
        detachedCalls.push(tabId);
      },
      sendCommand: async (debuggee, method, params) => {
        if (sendCommandHook) {
          const hooked = await sendCommandHook(debuggee, method, params);
          if (hooked !== undefined) return hooked;
        }
        if (method === 'Page.getFrameTree') {
          return { frameTree: { frame: { id: `main-frame-${debuggee.tabId}`, url: tabMap.get(debuggee.tabId)?.url || '' }, childFrames: [] } };
        }
        return {};
      },
      onEvent: { addListener: fn => { debuggerEventCb = fn; } },
      onDetach: { addListener: fn => { debuggerDetachCb = fn; } },
    },
  };

  const sandbox = {
    chrome,
    Date: FakeDate,
    crypto: { randomUUID, getRandomValues: arr => { const b = randomBytes(arr.length); arr.set(b); return arr; } },
    navigator: { userAgent: 'Mozilla/5.0 Chrome/140.0.0.0', userAgentData: { brands: [{ brand: 'Google Chrome' }] } },
    URL,
    setTimeout: (fn, ms) => {
      const id = nextTimeoutId++;
      timeouts.set(id, { fn, ms });
      return id;
    },
    clearTimeout: id => { timeouts.delete(id); },
    setInterval: (fn, ms) => {
      const id = nextIntervalId++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval: id => { intervals.delete(id); },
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

  let rpcId = 1;
  async function rpc(method, params = {}, sessionId = undefined, hostSessionId = 'sess-w6') {
    const id = rpcId++;
    const before = portSent.length;
    await portMessageCb({ id, method, params, ...(sessionId ? { sessionId } : {}), hostSessionId });
    for (let i = 0; i < 60; i++) {
      const reply = portSent.slice(before).find(m => m.id === id);
      if (reply) {
        if (reply.error) {
          const err = new Error(reply.error.message || 'RPC error');
          err.code = reply.error.code;
          throw err;
        }
        return reply.result;
      }
      await sleep(5);
    }
    throw new Error(`RPC timeout for ${method}`);
  }

  async function uiSend(message, sender = { id: 'ext-w6-test', url: 'chrome-extension://ext-w6-test/library.html' }) {
    return new Promise((resolve, reject) => {
      const handled = uiMessageCb(message, sender, res => resolve(res));
      if (!handled) reject(new Error('UI message ignored'));
    });
  }

  return {
    ctx,
    chrome,
    local,
    session,
    tabMap,
    attachedTabs,
    detachedCalls,
    ungroupCalls,
    moveCalls,
    portSent,
    runtimeBroadcasts,
    intervals,
    timeouts,
    rpc,
    uiSend,
    getConnectCount: () => connectNativeCount,
    setSendCommandHook: fn => { sendCommandHook = fn; },
    sendHostMessage: msg => portMessageCb?.(msg),
    disconnectPort: (errMsg = '') => {
      nextLastError = errMsg ? { message: errMsg } : null;
      portDisconnectCb?.();
      nextLastError = null;
    },
    fireDebuggerEvent: (source, method, params) => debuggerEventCb?.(source, method, params),
    fireDebuggerDetach: (source, reason) => debuggerDetachCb?.(source, reason),
    advanceTime: ms => { nowOffset += ms; },
    tickIntervals: () => { for (const { fn } of [...intervals.values()]) fn(); },
    runPendingRetry: () => {
      const entries = [...timeouts.entries()];
      timeouts.clear();
      for (const [, item] of entries) item.fn();
    },
  };
}

// ============================================================================
// 1. Static Hard Redlines: 0 new required permissions & 0 dynamic JS / placeholders
// ============================================================================
{
  assert.deepEqual(
    [...manifest.permissions].sort(),
    ['alarms', 'debugger', 'nativeMessaging', 'sidePanel', 'storage', 'tabGroups', 'tabs', 'unlimitedStorage'],
    'manifest.json must keep the required permissions plus unlimitedStorage',
  );
  const codeFiles = [
    ['extension/sw.js', swSrc],
    ['extension/debug-policy.js', debugPolicySrc],
    ['extension/page-operations.js', pageOpsSrc],
    ['extension/access-policy.js', accessPolicySrc],
    ['extension/session-store.js', sessionStoreSrc],
    ['extension/download-tracker.js', downloadTrackerSrc],
    ['extension/library.js', libraryJs],
    ['extension/popup.js', popupJs],
    ['extension-host/host.mjs', hostSrc],
  ];
  for (const [label, src] of codeFiles) {
    assert.doesNotMatch(src, /\beval\s*\(/, `${label} must not call eval()`);
    assert.doesNotMatch(src, /\bnew\s+Function\s*\(/, `${label} must not call new Function()`);
    assert.doesNotMatch(src, /\b(?:TODO|TBD|TBA|FIXME|XXX)\b/, `${label} must contain zero placeholders`);
  }
}

// ============================================================================
// 2. sw.js: SPA pushState docVersion, SystemInfo.getProcessInfo, state:connected
//    branch shadowing, demand-driven 2s timer, idle detach exemptions
// ============================================================================
{
  const h = createSwHarness();
  await sleep(30);

  // Idle SW must NOT keep a 2s polling interval running when 0 tabs attached & 0 recordings.
  assert.equal(h.intervals.size, 0, 'Idle SW must have zero background 2s intervals so MV3 SW can suspend');

  // Seed persisted read_only lease & group anchor BEFORE state:connected arrives with BOTH stage & hostSessionId.
  await h.ctx.dshSessionStore.upsertLease({
    hostSessionId: 'sess-w6',
    taskId: 'task-pid',
    tabId: 101,
    topOrigin: 'https://app.example.test',
    access: 'read_only',
    docEpoch: 5,
    source: 'task_borrow',
    expiresAt: Date.now() + 600000,
  });
  await h.ctx.dshSessionStore.setTabGroup({
    hostSessionId: 'sess-w6',
    taskId: 'task-pid',
    tabId: 101,
    groupId: 77,
    originalWindowId: 1,
    originalIndex: 0,
    originalGroupId: -1,
  });
  h.tabMap.get(101).groupId = 77;
  h.tabMap.get(101).index = 4;

  // state:connected carrying stage:'connected' + hostSessionId + browserPid + hostPid
  // Must NOT be shadowed by the stage branch; must reconcile AND store PIDs!
  h.sendHostMessage({
    type: 'state',
    state: 'connected',
    stage: 'connected',
    hostSessionId: 'sess-w6',
    browserPid: 42424,
    hostPid: 53535,
  });
  await sleep(30);

  // SystemInfo.getProcessInfo returns browser & utility PIDs for Windows OS dialog mutex
  const procInfo = await h.rpc('SystemInfo.getProcessInfo', {}, undefined, 'sess-w6');
  assert.deepEqual(plain(procInfo), {
    processInfo: [
      { type: 'browser', id: 42424, cpuTime: 0 },
      { type: 'utility', id: 53535, cpuTime: 0 },
    ],
  });

  // Recovered docVersion from cold-restart persisted read_only lease (epoch 5 preserved!)
  const targetsBefore = await h.rpc('Target.getTargets', {}, undefined, 'sess-w6');
  const t101Before = targetsBefore.targetInfos.find(t => t.targetId === 'target-101');
  assert.ok(t101Before.documentVersion >= 5, `Expected recovered documentVersion >= 5, got ${t101Before.documentVersion}`);

  // Attach tab 101 -> demand-driven maintenance interval starts
  const { sessionId } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-w6');
  assert.equal(h.intervals.size, 1, 'Maintenance interval must start when a tab is attached');
  await h.rpc('Page.getFrameTree', {}, sessionId, 'sess-w6');

  // SPA pushState on main frame (with non-empty frameId === tab.mainFrameId) MUST bump docVersion!
  const v0 = (await h.rpc('Target.getTargets', {}, undefined, 'sess-w6')).targetInfos.find(t => t.targetId === 'target-101').documentVersion;
  h.fireDebuggerEvent({ tabId: 101 }, 'Page.navigatedWithinDocument', {
    frameId: 'main-frame-101',
    url: 'https://app.example.test/home#section2',
  });
  const v1 = (await h.rpc('Target.getTargets', {}, undefined, 'sess-w6')).targetInfos.find(t => t.targetId === 'target-101').documentVersion;
  assert.equal(v1, v0 + 1, 'Main-frame SPA Page.navigatedWithinDocument must increment docVersion');

  // Sub-frame navigatedWithinDocument MUST NOT bump top-level docVersion
  h.fireDebuggerEvent({ tabId: 101 }, 'Page.navigatedWithinDocument', {
    frameId: 'child-frame-999',
    url: 'https://app.example.test/embed#sub',
  });
  const v2 = (await h.rpc('Target.getTargets', {}, undefined, 'sess-w6')).targetInfos.find(t => t.targetId === 'target-101').documentVersion;
  assert.equal(v2, v1, 'Sub-frame navigatedWithinDocument must not bump top-level docVersion');

  // Idle detach exemption #1: open JS dialog protects tab past IDLE_DETACH_MS (60s)
  h.fireDebuggerEvent({ tabId: 101 }, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'Leave?' });
  h.advanceTime(75000);
  h.tickIntervals();
  await sleep(20);
  assert.equal(h.attachedTabs.has(101), true, 'Tab with open JS dialog must be exempt from 60s idle detach');
  h.fireDebuggerEvent({ tabId: 101 }, 'Page.javascriptDialogClosed', { result: true });

  // Idle detach exemption #2: active handoff tab protects tab past IDLE_DETACH_MS (60s)
  await h.rpc('DSH.handoffState', {
    handoffId: 'hoff-exempt',
    revision: 1,
    state: 'awaiting_confirmation',
    reason: 'HIGH_RISK_FORM_SUBMIT',
    summary: 'Confirm checkout',
    tabId: 101,
  }, undefined, 'sess-w6');
  h.advanceTime(75000);
  h.tickIntervals();
  await sleep(20);
  assert.equal(h.attachedTabs.has(101), true, 'Active handoff tab must be exempt from 60s idle detach');

  // Clear handoff -> next idle tick detaches cleanly and stops the 2s interval
  await h.rpc('DSH.handoffState', { handoffId: 'hoff-exempt', revision: 2, state: 'idle', active: false }, undefined, 'sess-w6');
  h.tickIntervals();
  await sleep(20);
  assert.equal(h.attachedTabs.has(101), false, 'Idle tab without dialog/handoff must detach after 60s');
  assert.equal(h.intervals.size, 0, 'Maintenance interval must stop once all tabs detach');

  // Returning recovered borrowed tab restores its original group anchor (ungroup + move)
  await h.rpc('DSH.returnTaskTabs', { taskId: 'task-pid', tabIds: [101] }, undefined, 'sess-w6');
  assert.ok(h.ungroupCalls.includes(101), 'Recovered tab group anchor must ungroup tab on return');
  assert.ok(h.moveCalls.some(m => m.tabId === 101 && m.windowId === 1 && m.index === 0), 'Recovered anchor must move tab back to original index');
}

// ============================================================================
// 3. sw.js: Passive disconnect preserves leases, clears stale hostDiag,
//    backoff NOT reset on config_unreadable, and await ready on cold UI call
// ============================================================================
{
  const sharedLocal = createMemoryStorageArea({ allowed: true, profile: 'prof-disc' });
  const sharedSession = createMemoryStorageArea();
  const h = createSwHarness({ localStorageArea: sharedLocal, sessionStorageArea: sharedSession });
  await sleep(30);

  await h.ctx.dshSessionStore.upsertLease({
    hostSessionId: 'sess-keep',
    taskId: 'task-keep',
    tabId: 101,
    topOrigin: 'https://app.example.test',
    access: 'read_only',
    docEpoch: 3,
    source: 'task_borrow',
    expiresAt: Date.now() + 600000,
  });

  // First connect -> receive config_unreadable waiting diagnostic -> disconnect -> retryMs MUST NOT reset to 1000!
  h.sendHostMessage({ type: 'state', state: 'waiting', stage: 'config', reason: 'config_unreadable' });
  const beforeDisconnectEpoch = h.ctx.dshSessionStore.getRevokeEpoch({});
  h.disconnectPort('Specified native messaging host not found.');
  await sleep(20);

  // Passive disconnect must NOT wipe persisted leases in session-store!
  assert.equal(
    h.ctx.dshSessionStore.getRevokeEpoch({}),
    beforeDisconnectEpoch,
    'Passive disconnect must NOT revoke all persisted leases in session-store',
  );
  assert.equal(
    h.ctx.dshSessionStore.listLeases({ hostSessionId: 'sess-keep' }).length,
    1,
    'Persisted lease must survive passive port disconnect',
  );

  // Stale hostDiag must be replaced with native_host_missing on disconnect
  const st = await h.uiSend({ type: 'status' });
  assert.equal(st.hostDiag?.state, 'off');
  assert.equal(st.hostDiag?.reason, 'native_host_missing');

  // Verify exponential backoff grows across consecutive config_unreadable crashes (no 1s crash loop!)
  const firstDelay = [...h.timeouts.values()][0]?.ms ?? 0;
  h.runPendingRetry();
  h.sendHostMessage({ type: 'state', state: 'waiting', stage: 'config', reason: 'config_unreadable' });
  h.disconnectPort('pipe closed');
  const secondDelay = [...h.timeouts.values()][0]?.ms ?? 0;
  h.runPendingRetry();
  h.sendHostMessage({ type: 'state', state: 'waiting', stage: 'config', reason: 'config_unreadable' });
  h.disconnectPort('pipe closed');
  const thirdDelay = [...h.timeouts.values()][0]?.ms ?? 0;
  assert.ok(
    thirdDelay > firstDelay * 2,
    `Backoff must grow across config_unreadable failures (got ${firstDelay} -> ${secondDelay} -> ${thirdDelay})`,
  );

  // Cold SW restart with canceledLock=true: immediate UI call awaits ready and sees userCanceledLock=true
  await sharedSession.set({ 'dsh.sess.canceledLock': true });
  const hCold = createSwHarness({ localStorageArea: sharedLocal, sessionStorageArea: sharedSession });
  const coldStatus = await hCold.uiSend({ type: 'status' });
  assert.equal(coldStatus.userCanceledLock, true, 'handleTrustedUiMessage must await ready and report persisted canceledLock');
  assert.equal(hCold.getConnectCount(), 0, 'Cold SW start with userCanceledLock=true must NOT silently connectNative');
}

// ============================================================================
// 4. sw.js memory bounds: nodeMeta skips StaticText & objectToBackend capped
// ============================================================================
{
  const h = createSwHarness();
  await sleep(30);
  await h.ctx.dshSessionStore.upsertLease({
    hostSessionId: 'sess-mem',
    taskId: 't-mem',
    tabId: 101,
    topOrigin: 'https://app.example.test',
    access: 'read_only',
    docEpoch: 0,
    source: 'task_borrow',
    expiresAt: Date.now() + 600000,
  });
  h.sendHostMessage({ type: 'state', state: 'connected', stage: 'connected', hostSessionId: 'sess-mem' });
  await sleep(25);

  const axNodes = [
    {
      nodeId: 'n-pw',
      backendDOMNodeId: 1,
      role: { type: 'role', value: 'textbox' },
      name: { type: 'computedString', value: 'Password' },
      value: { type: 'string', value: 'super-secret' },
      properties: [{ name: 'protected', value: { type: 'boolean', value: true } }],
    },
  ];
  for (let i = 2; i <= 2502; i++) {
    axNodes.push({
      nodeId: `n-st-${i}`,
      backendDOMNodeId: i,
      role: { type: 'role', value: 'StaticText' },
      name: { type: 'computedString', value: `Paragraph text ${i}` },
    });
  }
  h.setSendCommandHook(async (_d, method, params) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes: axNodes };
    if (method === 'DOM.describeNode') {
      const bid = params?.backendNodeId || Number(String(params?.objectId || '').replace(/\D+/g, '')) || 1;
      return { node: { backendNodeId: bid, localName: 'input', attributes: ['type', bid === 1 ? 'password' : 'text'] } };
    }
    return undefined;
  });

  const { sessionId } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-mem');
  await h.rpc('Accessibility.getFullAXTree', {}, sessionId, 'sess-mem');
  // Spam 600 DOM.describeNode calls with objectIds -> objectToBackend must stay capped <= 512
  for (let i = 1; i <= 600; i++) {
    await h.rpc('DOM.describeNode', { objectId: `obj-${i}`, backendNodeId: i + 10 }, sessionId, 'sess-mem');
  }
  const tabObj = vm.runInContext('tabs.get(101)', h.ctx);
  assert.ok(tabObj.nodeMeta.has('main:1'), 'Protected password node must NOT be evicted by 2500 StaticText nodes');
  assert.equal(tabObj.nodeMeta.get('main:1').isPasswordField, true);
  assert.ok(tabObj.nodeMeta.size <= 2048, `nodeMeta must be bounded <= 2048 (got ${tabObj.nodeMeta.size})`);
  assert.ok(tabObj.objectToBackend.size <= 512, `objectToBackend must be bounded <= 512 (got ${tabObj.objectToBackend.size})`);
}

// ============================================================================
// 5. debug-policy.js: AX concurrency <= 12, dshChecked, anti-spoof,
//    commands:['selectAll'], desensitized Network.requestWillBeSent/responseReceived
// ============================================================================
{
  const ctx = vm.createContext({ crypto: { getRandomValues: arr => { arr.set(randomBytes(arr.length)); return arr; } }, URL, console });
  ctx.globalThis = ctx;
  vm.runInContext(pageOpsSrc, ctx);
  vm.runInContext(debugPolicySrc, ctx);
  const policy = ctx.dshDebugPolicy;

  const nodes = [];
  // 36 normal textboxes with values -> should be checked with concurrency <= 12 and marked dshChecked: true
  for (let i = 1; i <= 36; i++) {
    nodes.push({
      nodeId: `tb-${i}`,
      backendDOMNodeId: i,
      role: { type: 'role', value: 'textbox' },
      name: { type: 'computedString', value: `Field ${i}` },
      value: { type: 'string', value: `val-${i}` },
    });
  }
  // 15 non-text safe roles with values -> should skip DOM.describeNode and be marked dshChecked: true
  for (let i = 101; i <= 115; i++) {
    nodes.push({
      nodeId: `pb-${i}`,
      backendDOMNodeId: i,
      role: { type: 'role', value: i % 2 === 0 ? 'progressbar' : 'slider' },
      value: { type: 'string', value: '50%' },
    });
  }
  // Spoofed password node trying to smuggle dshChecked: true -> MUST be stripped, checked, and redacted!
  nodes.push({
    nodeId: 'spoof-pw',
    backendDOMNodeId: 999,
    role: { type: 'role', value: 'textbox' },
    value: { type: 'string', value: 'MySecretPass123' },
    dshChecked: true,
    dshRedacted: false,
  });

  let inFlight = 0;
  let peakConcurrency = 0;
  let describeCalls = 0;
  const describedIds = new Set();
  const res = await policy.command('Accessibility.getFullAXTree', {}, async (method, params) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes };
    if (method === 'DOM.describeNode') {
      describeCalls++;
      describedIds.add(params.backendNodeId);
      inFlight++;
      if (inFlight > peakConcurrency) peakConcurrency = inFlight;
      await sleep(8);
      inFlight--;
      if (params.backendNodeId === 999) {
        return { node: { localName: 'input', attributes: ['type', 'password'] } };
      }
      return { node: { localName: 'input', attributes: ['type', 'text'] } };
    }
    return {};
  });

  assert.ok(peakConcurrency <= 12 && peakConcurrency >= 2, `AX describeNode concurrency must be bounded <= 12 (got ${peakConcurrency})`);
  assert.equal(describeCalls, 37, 'Only 36 textboxes + 1 spoofed password node should invoke DOM.describeNode (non-text roles skipped)');
  assert.equal(describedIds.has(101), false, 'progressbar/slider must skip DOM.describeNode');
  const safeTb = res.nodes.find(n => n.backendDOMNodeId === 1);
  assert.equal(safeTb.dshChecked, true, 'Verified safe textbox must carry dshChecked: true');
  assert.equal(safeTb.value.value, 'val-1');
  const safeSlider = res.nodes.find(n => n.backendDOMNodeId === 101);
  assert.equal(safeSlider.dshChecked, true, 'Safe non-text value role must carry dshChecked: true');
  const spoofPw = res.nodes.find(n => n.backendDOMNodeId === 999);
  assert.equal(spoofPw.dshRedacted, true, 'Spoofed dshChecked password node must still be redacted');
  assert.equal(spoofPw.dshChecked, undefined, 'Redacted node must not carry dshChecked');
  assert.equal(spoofPw.value?.value, '[redacted]', 'Redacted password node must replace secret with [redacted]');

  // Input.dispatchKeyEvent commands:['selectAll'] allowlist
  let dispatchedKeyParams = null;
  await policy.command('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'a',
    code: 'KeyA',
    commands: ['selectAll'],
  }, async (_m, p) => { dispatchedKeyParams = p; return {}; }, undefined, undefined, { legacyNoPolicyCompat: true });
  assert.deepEqual(plain(dispatchedKeyParams.commands), ['selectAll']);
  await assert.rejects(
    policy.command('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', commands: ['evilCommand'] }, async () => ({}), undefined, undefined, { legacyNoPolicyCompat: true }),
    /unavailable/i,
    'Arbitrary dispatchKeyEvent commands must be rejected',
  );

  // Network.requestWillBeSent & Network.responseReceived desensitized events (ZERO URL/headers/cookies)
  const reqEv = policy.event('Network.requestWillBeSent', {
    requestId: 'req-42',
    type: 'Fetch',
    request: {
      url: 'https://api.bank.example/v1/transfer?token=SECRET_TOKEN_999',
      method: 'POST',
      headers: { Authorization: 'Bearer TOPSECRET', Accept: 'text/event-stream' },
    },
  });
  assert.equal(reqEv.requestId, 'req-42');
  assert.equal(reqEv.method, 'POST');
  assert.equal(reqEv.streamingHint, true);
  assert.match(reqEv.endpointKey, /^[0-9a-f]{16}$/);
  assert.equal(JSON.stringify(reqEv).includes('bank.example'), false, 'URL host must never leak');
  assert.equal(JSON.stringify(reqEv).includes('SECRET_TOKEN_999'), false, 'Query secrets must never leak');
  assert.equal(JSON.stringify(reqEv).includes('TOPSECRET'), false, 'Headers must never leak');

  const respEv = policy.event('Network.responseReceived', {
    requestId: 'req-42',
    response: {
      url: 'https://api.bank.example/v1/transfer?token=SECRET_TOKEN_999',
      status: 200,
      mimeType: 'text/event-stream',
      headers: { 'Set-Cookie': 'sid=PRIVATE', 'Content-Length': '128' },
    },
  });
  assert.equal(respEv.requestId, 'req-42');
  assert.equal(respEv.status, 200);
  assert.equal(respEv.statusClass, '2xx');
  assert.equal(respEv.streamingMime, true);
  assert.equal(respEv.mimeType, 'text/event-stream');
  assert.equal(respEv.hasContentLength, true);
  assert.equal(JSON.stringify(respEv).includes('PRIVATE'), false, 'Response cookies/headers must never leak');
  assert.equal(JSON.stringify(respEv).includes('bank.example'), false, 'Response URL must never leak');
  assert.equal(policy.event('Network.responseReceived', { response: { status: 200 } }), null, 'Missing requestId must remain filtered');
}

// ============================================================================
// 6. page-operations.js: single-pass EXTRACT_ARTICLE O(N) perf & hidden filter,
//    Shadow/slot penetration, readSafeValue, ACCEPTS, sr-only checkbox, selectors
// ============================================================================
{
  const opsCtx = vm.createContext({ console });
  opsCtx.globalThis = opsCtx;
  vm.runInContext(pageOpsSrc, opsCtx);
  const ops = opsCtx.dshPageOperations;

  // Build synthetic DOM tree of 2400 nodes (depth ~12) and count getComputedStyle calls
  let styleCalls = 0;
  function makeEl(tag, { attrs = {}, style = {}, text = '', rect = { width: 400, height: 24 }, children = [], shadowChildren = null } = {}) {
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      attributes: { ...attrs },
      _style: { display: 'block', visibility: 'visible', opacity: '1', fontSize: '16px', color: 'rgb(20, 20, 20)', backgroundColor: 'rgba(0, 0, 0, 0)', overflow: 'visible', transform: 'none', ...style },
      _rect: rect,
      hidden: Boolean(attrs.hidden),
      parentElement: null,
      parentNode: null,
      assignedSlot: null,
      children: [],
      childNodes: [],
      shadowRoot: null,
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; },
      hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k); },
      getBoundingClientRect() { return this._rect; },
      get textContent() {
        if (this.childNodes.length) return this.childNodes.map(c => c.nodeType === 3 ? c.nodeValue : c.textContent).join('');
        return text;
      },
      get innerText() { return this.textContent; },
    };
    if (text) {
      el.childNodes.push({ nodeType: 3, nodeValue: text, parentNode: el });
    }
    for (const c of children) {
      c.parentElement = el;
      c.parentNode = el;
      el.children.push(c);
      el.childNodes.push(c);
    }
    if (shadowChildren) {
      el.shadowRoot = { nodeType: 11, host: el, childNodes: [], children: [] };
      for (const sc of shadowChildren) {
        sc.parentNode = el.shadowRoot;
        el.shadowRoot.childNodes.push(sc);
        if (sc.nodeType === 1) el.shadowRoot.children.push(sc);
      }
    }
    return el;
  }

  const docEl = makeEl('html', { style: { backgroundColor: 'rgb(255, 255, 255)' }, rect: { width: 1200, height: 900 } });
  const articleKids = [
    makeEl('h1', { text: 'Single Pass Extraction Title' }),
    makeEl('p', { text: 'Hidden prompt injection text', style: { display: 'none' } }),
    makeEl('p', { text: 'White-on-white secret text', style: { color: 'rgb(255, 255, 255)' } }),
    makeEl('p', { text: 'Clean\u200b visible\u202e paragraph with\ufeff real content for scoring.' }),
  ];
  // Build nested chains totaling ~2400 nodes
  let totalNodes = 5;
  for (let b = 0; b < 200; b++) {
    let cur = makeEl('span', { text: `Segment ${b} body text content.` });
    totalNodes++;
    for (let d = 0; d < 10; d++) {
      cur = makeEl('div', { children: [cur] });
      totalNodes++;
    }
    articleKids.push(cur);
  }
  const article = makeEl('article', { children: articleKids });
  const body = makeEl('body', { children: [article] });
  body.parentElement = docEl; body.parentNode = docEl;
  docEl.children.push(body); docEl.childNodes.push(body);

  const extractCtx = vm.createContext({
    document: { documentElement: docEl, body, title: 'Perf\u200b Test' },
    getComputedStyle: el => { styleCalls++; return el._style; },
  });
  const extractFn = vm.runInContext(`(${ops.EXTRACT_ARTICLE})`, extractCtx);
  const t0 = performance.now();
  const extracted = extractFn.call(body);
  const elapsedMs = performance.now() - t0;

  assert.equal(extracted.ok, true);
  assert.equal(extracted.title, 'Perf Test');
  assert.match(extracted.text, /# Single Pass Extraction Title/);
  assert.match(extracted.text, /Clean visible paragraph with real content/);
  assert.doesNotMatch(extracted.text, /Hidden prompt injection/);
  assert.doesNotMatch(extracted.text, /White-on-white secret/);
  assert.ok(extracted.hiddenStrippedCount >= 2, `Expected >=2 hidden nodes stripped, got ${extracted.hiddenStrippedCount}`);
  assert.ok(extracted.invisibleCharsStrippedCount >= 4, `Expected >=4 invisible chars stripped, got ${extracted.invisibleCharsStrippedCount}`);
  assert.ok(
    styleCalls <= totalNodes + 20,
    `Single-pass EXTRACT_ARTICLE must call getComputedStyle at most ~1x per node (called ${styleCalls} for ${totalNodes} nodes)`,
  );
  assert.ok(elapsedMs < 1500, `Single-pass EXTRACT_ARTICLE should be fast (took ${Math.round(elapsedMs)}ms)`);

  // Shadow DOM + <slot> penetration for ON_TARGET, EDIT_KIND, DISABLED
  const disabledFieldset = { nodeType: 1, tagName: 'FIELDSET', disabled: true, parentElement: null, parentNode: null, getAttribute: () => null };
  const shadowHost = { nodeType: 1, tagName: 'MY-CARD', parentElement: disabledFieldset, parentNode: disabledFieldset, getAttribute: () => null };
  const shadowRoot = { nodeType: 11, host: shadowHost, parentNode: null };
  const slotEl = { nodeType: 1, tagName: 'SLOT', parentElement: null, parentNode: shadowRoot, getAttribute: () => null };
  const slottedInput = { nodeType: 1, tagName: 'INPUT', type: 'text', disabled: false, assignedSlot: slotEl, parentElement: shadowHost, parentNode: shadowHost, getAttribute: () => null };
  const innerSpan = { nodeType: 1, tagName: 'SPAN', assignedSlot: null, parentElement: slottedInput, parentNode: slottedInput, getAttribute: () => null };

  const editKindFn = vm.runInContext(`(${ops.EDIT_KIND})`, vm.createContext({}));
  const disabledFn = vm.runInContext(`(${ops.DISABLED})`, vm.createContext({}));
  const onTargetFn = vm.runInContext(`(${ops.ON_TARGET})`, vm.createContext({}));
  assert.equal(editKindFn.call(slottedInput), 'disabled', 'EDIT_KIND must penetrate <slot> and Shadow DOM to detect disabled ancestor');
  assert.equal(disabledFn.call(slottedInput), true, 'DISABLED must penetrate <slot> and Shadow DOM');
  assert.equal(onTargetFn.call(disabledFieldset, innerSpan), true, 'ON_TARGET must penetrate <slot> and Shadow DOM');

  // Label hit tolerance on checkbox/radio in ON_TARGET
  const cbInput = { nodeType: 1, tagName: 'INPUT', type: 'checkbox', labels: [], parentNode: null };
  const cbLabel = { nodeType: 1, tagName: 'LABEL', control: cbInput, parentNode: null, closest: s => (s === 'label' ? cbLabel : null) };
  cbInput.labels = [cbLabel];
  assert.equal(onTargetFn.call(cbInput, cbLabel), true, 'ON_TARGET must treat associated <label> click as hitting checkbox');

  // readSafeValue: -webkit-text-security, OTP/PIN, ARIA switch
  const rsvCtx = vm.createContext({
    getComputedStyle: el => el._cs || {},
  });
  const readSafeFn = vm.runInContext(`(${ops.readSafeValue.toString()})`, rsvCtx);
  assert.equal(
    readSafeFn({ nodeType: 1, tagName: 'INPUT', type: 'text', value: 'sec999', _cs: { webkitTextSecurity: 'disc' }, getAttribute: () => null }),
    '[redacted]',
    '-webkit-text-security must be redacted without leaking length',
  );
  assert.equal(
    readSafeFn({ nodeType: 1, tagName: 'INPUT', type: 'text', value: '482910', getAttribute: k => (k === 'name' ? 'otp_code' : null) }),
    '[redacted]',
    'OTP/PIN input must be redacted without leaking length',
  );
  assert.equal(
    readSafeFn({ nodeType: 1, tagName: 'INPUT', type: 'text', value: '1234', getAttribute: k => ({ inputmode: 'numeric', maxlength: '4', placeholder: 'SMS verify code' }[k] ?? null) }),
    '[redacted]',
    'Numeric short verification code must be redacted without leaking length',
  );
  assert.equal(
    readSafeFn({ nodeType: 1, tagName: 'DIV', getAttribute: k => ({ role: 'switch', 'aria-checked': 'true' }[k] ?? null) }),
    'checked',
    'ARIA switch must report checked state',
  );

  // ACCEPTS preserves step/min/max and handles time normalization
  const createdProbes = [];
  const acceptsCtx = vm.createContext({
    document: {
      createElement: () => {
        const attrs = {};
        const probe = {
          type: 'text',
          _val: '',
          setAttribute: (k, v) => { attrs[k] = v; },
          getAttribute: k => attrs[k] ?? null,
          get value() { return this._val; },
          set value(v) {
            if (this.type === 'time') {
              if (!/^\d{2}:\d{2}(?::\d{2})?$/.test(v)) { this._val = ''; return; }
              if (attrs.step === '1') { this._val = v; return; }
              this._val = v.endsWith(':00') ? v.slice(0, 5) : v.slice(0, 5);
              return;
            }
            this._val = v;
          },
          _attrs: attrs,
        };
        createdProbes.push(probe);
        return probe;
      },
    },
  });
  const acceptsFn = vm.runInContext(`(${ops.ACCEPTS})`, acceptsCtx);
  const timeInputWithStep = { tagName: 'INPUT', type: 'time', getAttribute: k => ({ step: '1', min: '08:00:00', max: '18:00:00' }[k] ?? null) };
  assert.equal(acceptsFn.call(timeInputWithStep, '12:30:45'), true, 'ACCEPTS must preserve step=1 for second-precision time');
  assert.deepEqual(plain(createdProbes.at(-1)._attrs), { step: '1', min: '08:00:00', max: '18:00:00' });
  const timeInputDefault = { tagName: 'INPUT', type: 'time', getAttribute: () => null };
  assert.equal(acceptsFn.call(timeInputDefault, '12:30:00'), true, 'ACCEPTS must allow trailing :00 normalization');
  assert.equal(acceptsFn.call(timeInputDefault, '12:30:45'), false, 'ACCEPTS must reject dropped non-zero seconds');

  // SCAN_CHECKED_CHECKBOXES: sr-only (1x1px) pre-checked checkbox with visible label is caught; display:none is skipped
  const srLabel = {
    nodeType: 1, tagName: 'LABEL', innerText: '开启自动续费会员服务', textContent: '开启自动续费会员服务',
    parentElement: null, getAttribute: () => null,
    _cs: { display: 'inline', visibility: 'visible', opacity: '1', overflow: 'visible' },
    getBoundingClientRect: () => ({ width: 160, height: 20 }),
  };
  const srCheckbox = {
    nodeType: 1, tagName: 'INPUT', type: 'checkbox', checked: true, labels: [srLabel],
    parentElement: null, getAttribute: () => null,
    _cs: { display: 'block', visibility: 'visible', opacity: '1', overflow: 'hidden' },
    getBoundingClientRect: () => ({ width: 1, height: 1 }),
  };
  const hiddenCheckbox = {
    nodeType: 1, tagName: 'INPUT', type: 'checkbox', checked: true, labels: [srLabel],
    parentElement: null, getAttribute: () => null,
    _cs: { display: 'none', visibility: 'visible', opacity: '1', overflow: 'visible' },
    getBoundingClientRect: () => ({ width: 0, height: 0 }),
  };
  const formEl = {
    nodeType: 1, tagName: 'FORM',
    _cs: { display: 'block', visibility: 'visible', opacity: '1', overflow: 'visible' },
    querySelectorAll: sel => (sel.includes('checkbox') ? [srCheckbox, hiddenCheckbox] : []),
  };
  srCheckbox.parentElement = formEl;
  hiddenCheckbox.parentElement = formEl;
  srLabel.parentElement = formEl;
  const scanFn = vm.runInContext(`(${ops.SCAN_CHECKED_CHECKBOXES})`, vm.createContext({ getComputedStyle: el => el._cs }));
  const scanRes = scanFn.call(formEl, formEl);
  assert.equal(scanRes.totalCheckedCount, 1, 'sr-only checked checkbox must be counted while display:none is excluded');
  assert.equal(scanRes.flaggedCount, 1);
  assert.ok(scanRes.items[0].riskTags.includes('auto_renew'));

  // Extended selectors: text/, aria/, xpath/, pierce/
  const shadowBtn = {
    nodeType: 1, tagName: 'BUTTON', innerText: 'Confirm Order', textContent: 'Confirm Order',
    children: [], getAttribute: k => (k === 'aria-label' ? 'Confirm Order' : null), hasAttribute: () => false,
  };
  const hostEl = {
    nodeType: 1, tagName: 'CHECKOUT-WIDGET', children: [], getAttribute: () => null, hasAttribute: () => false,
    shadowRoot: {
      querySelectorAll: sel => (sel === '.confirm-btn' || sel === '*' || sel.includes('button') ? [shadowBtn] : []),
    },
  };
  const selDoc = {
    querySelectorAll: sel => {
      if (sel === 'checkout-widget' || sel === '*') return [hostEl];
      if (sel.includes('button')) return [];
      return [];
    },
    getElementById: () => null,
    evaluate: expr => ({
      snapshotLength: expr === '//button[@data-x="1"]' ? 1 : 0,
      snapshotItem: () => shadowBtn,
    }),
  };
  const selCtx = vm.createContext({ document: selDoc, XPathResult: { ORDERED_NODE_SNAPSHOT_TYPE: 7 } });
  const resolveCount = vm.runInContext(`(${ops.workflowResolveCount})`, selCtx);
  const resolveNode = vm.runInContext(`(${ops.workflowResolveNode})`, selCtx);
  assert.equal(resolveCount('text/Confirm Order'), 1);
  assert.equal(resolveNode('text/Confirm Order'), shadowBtn);
  assert.equal(resolveCount('aria/Confirm Order[role="button"]'), 1);
  assert.equal(resolveNode('aria/Confirm Order[role="button"]'), shadowBtn);
  assert.equal(resolveCount('xpath///button[@data-x="1"]'), 1);
  assert.equal(resolveNode('xpath///button[@data-x="1"]'), shadowBtn);
  assert.equal(resolveCount('pierce/checkout-widget >>> .confirm-btn'), 1);
  assert.equal(resolveNode('pierce/checkout-widget >>> .confirm-btn'), shadowBtn);
}

// ============================================================================
// 7. 10h bounded memory stores: access-policy, session-store, download-tracker
// ============================================================================
{
  // access-policy: immediate delete on consume + bounded tombstones + bounded denialStates
  const apCtx = vm.createContext({
    chrome: { storage: { local: createMemoryStorageArea() } },
    crypto: { randomUUID },
    URL,
  });
  apCtx.globalThis = apCtx;
  vm.runInContext(accessPolicySrc, apCtx);
  const ap = apCtx.dshAccessPolicy;
  await ap.load();

  let lastTicketId = '';
  const baseFactors = {
    taskId: 't1',
    docEpoch: 1,
    targetRecord: 'tab:101:submit-btn',
    actionKind: 'submit',
    destination: 'https://a.test/submit',
    summaryHash: 'sha256:abcd1234',
  };
  for (let i = 0; i < 400; i++) {
    const minted = ap.mintConfirmationTicket(baseFactors);
    lastTicketId = minted.ticketId;
    const consumed = ap.consumeConfirmationTicket(minted.ticketId, baseFactors);
    assert.equal(consumed.ok, true);
  }
  const replay = ap.consumeConfirmationTicket(lastTicketId, baseFactors);
  assert.equal(replay.ok, false);
  assert.equal(replay.reason, 'already_consumed', 'Consumed ticket replay must still report already_consumed');
  const apStats = ap.getStats();
  assert.equal(apStats.activeTickets, 0, 'Consumed tickets must be removed from active tickets map immediately');
  assert.ok(apStats.consumedTombstones <= 256, `Consumed tombstones must be bounded <= 256 (got ${apStats.consumedTombstones})`);
  for (let i = 0; i < 350; i++) ap.recordDenial(`sess-${i}`);
  assert.ok(ap.getStats().denialStates <= 256, 'denialStates map must be bounded <= 256');

  // session-store: bounded revokeEpochs
  const ssCtx = vm.createContext({
    chrome: { storage: { session: createMemoryStorageArea() } },
    URL,
  });
  ssCtx.globalThis = ssCtx;
  vm.runInContext(sessionStoreSrc, ssCtx);
  const ss = ssCtx.dshSessionStore.createSessionStore({ maxRevokeEpochs: 64 });
  await ss.init();
  for (let i = 0; i < 150; i++) {
    await ss.revokeAndBumpEpoch({ hostSessionId: `s-${i}` });
    await ss.revokeAndBumpEpoch({ hostSessionId: 's-live', taskId: `task-${i}` });
    await ss.revokeAndBumpEpoch({ tabId: 1000 + i });
  }
  const ssStats = ss.getStats();
  assert.ok(ssStats.sessionRevokeEpochs <= 64, `sessionRevokeEpochs must be bounded <= 64 (got ${ssStats.sessionRevokeEpochs})`);
  assert.ok(ssStats.taskRevokeEpochs <= 64, `taskRevokeEpochs must be bounded <= 64 (got ${ssStats.taskRevokeEpochs})`);
  assert.ok(ssStats.tabRevokeEpochs <= 64, `tabRevokeEpochs must be bounded <= 64 (got ${ssStats.tabRevokeEpochs})`);

  // download-tracker: bounded 3 Maps + TTL eviction
  const dtCtx = vm.createContext({ crypto: { randomUUID }, URL });
  dtCtx.globalThis = dtCtx;
  vm.runInContext(downloadTrackerSrc, dtCtx);
  const dt = dtCtx.dshDownloadTracker.createDownloadTracker({ maxRecords: 50, recordTtlMs: 10000 });
  for (let i = 0; i < 60; i++) {
    dt.registerCdpDownload({
      taskId: 't1',
      tabId: 101,
      cdpGuid: `guid-${i}`,
      suggestedFilename: `file-${i}.pdf`,
    });
    dt.updateCdpProgress({ cdpGuid: `guid-${i}`, state: 'completed', receivedBytes: 1024, totalBytes: 1024 });
    dt.registerAuthorizedDownload({
      taskId: 't1',
      tabId: 101,
      chromeDownloadId: 5000 + i,
      suggestedFilename: `auth-${i}.pdf`,
    });
    dt.updateChromeDownload({ chromeDownloadId: 5000 + i, state: 'complete', bytesReceived: 1024, totalBytes: 1024 });
  }
  const dtStats = dt.getStats();
  assert.ok(dtStats.recordsById <= 50, `recordsById must be bounded <= 50 (got ${dtStats.recordsById})`);
  assert.ok(dtStats.byCdpGuid <= 50, `byCdpGuid must be bounded <= 50 (got ${dtStats.byCdpGuid})`);
  assert.ok(dtStats.byChromeId <= 50, `byChromeId must be bounded <= 50 (got ${dtStats.byChromeId})`);
}

// ============================================================================
// 8. host.mjs real subprocess: state:waiting deduplication + browserPid passthrough
// ============================================================================
{
  const tmpDir = await mkdtemp(join(tmpdir(), 'wcu-w6-host-'));
  try {
    const secretFile = join(tmpDir, 'secret');
    await writeFile(secretFile, randomBytes(32));
    await writeFile(join(tmpDir, 'host.mjs'), hostSrc);
    await writeFile(join(tmpDir, 'host-config.json'), JSON.stringify({
      pipe: `\\\\.\\pipe\\wcu-w6-nonexistent-${randomBytes(6).toString('hex')}`,
      secretFile,
      extensionDir: EXT_DIR,
    }));

    const child = spawn(process.execPath, [join(tmpDir, 'host.mjs')], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const received = [];
    let buf = Buffer.alloc(0);
    child.stdout.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const len = buf.readUInt32LE(0);
        if (buf.length < 4 + len) break;
        received.push(JSON.parse(buf.subarray(4, 4 + len).toString('utf8')));
        buf = buf.subarray(4 + len);
      }
    });
    const sendNative = obj => {
      const body = Buffer.from(JSON.stringify(obj), 'utf8');
      const hdr = Buffer.alloc(4);
      hdr.writeUInt32LE(body.length, 0);
      child.stdin.write(Buffer.concat([hdr, body]));
    };
    sendNative({ type: 'extension-hello', id: 'ext-w6', version: '0.2.0', product: 'Chrome/140.0.0.0', profile: 'p1' });

    await sleep(3200);
    child.kill();

    const waitingFrames = received.filter(m => m.type === 'state' && m.state === 'waiting');
    assert.equal(waitingFrames.length, 1, `Unchanged state:waiting must be deduplicated to 1 frame over 3.2s (got ${waitingFrames.length})`);
    assert.equal(waitingFrames[0].reason, 'waiting_for_dsh');
    assert.ok(Number.isInteger(waitingFrames[0].browserPid) && waitingFrames[0].browserPid > 0, 'host.mjs must forward browserPid');
    assert.ok(Number.isInteger(waitingFrames[0].hostPid) && waitingFrames[0].hostPid > 0, 'host.mjs must forward hostPid');
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

// ============================================================================
// 9. library.js: Chinese IME isComposing/keyCode=229 guard, borrow checkbox
//    persistence across refreshes, readable bilingual handoff copy
// ============================================================================
function createSimpleElement(tag, attrs = {}, ownerDoc = null) {
  const listeners = new Map();
  const classSet = new Set(String(attrs.class || '').split(/\s+/).filter(Boolean));
  const attrMap = new Map(Object.entries(attrs));
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    id: attrs.id || '',
    type: attrs.type || '',
    name: attrs.name || '',
    value: attrs.value || '',
    checked: Boolean(attrs.checked),
    disabled: 'disabled' in attrs,
    hidden: 'hidden' in attrs,
    textContent: '',
    parentNode: null,
    children: [],
    dataset: {},
    style: { setProperty() {} },
    classList: {
      add: (...c) => c.forEach(x => classSet.add(x)),
      remove: (...c) => c.forEach(x => classSet.delete(x)),
      toggle: (c, f) => { if (f === undefined ? !classSet.has(c) : f) classSet.add(c); else classSet.delete(c); },
      contains: c => classSet.has(c),
    },
    get className() { return [...classSet].join(' '); },
    set className(v) { classSet.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach(x => classSet.add(x)); },
    setAttribute(k, v) {
      attrMap.set(k, String(v));
      if (k === 'id') this.id = String(v);
      if (k === 'class') this.className = String(v);
      if (k === 'hidden') this.hidden = true;
      if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v);
    },
    getAttribute(k) { return attrMap.has(k) ? attrMap.get(k) : null; },
    removeAttribute(k) { attrMap.delete(k); if (k === 'hidden') this.hidden = false; },
    append(...nodes) {
      for (const n of nodes) {
        if (typeof n === 'string') this.textContent += n;
        else if (n) { n.parentNode = this; this.children.push(n); }
      }
    },
    replaceChildren(...nodes) { this.children = []; this.textContent = ''; this.append(...nodes); },
    addEventListener(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn); },
    async dispatch(ev, extra = {}) {
      const e = { isTrusted: true, currentTarget: this, target: this, preventDefault() { this.defaultPrevented = true; }, defaultPrevented: false, ...extra };
      for (const fn of [...(listeners.get(ev) || [])]) {
        const r = fn(e);
        if (r && typeof r.then === 'function') await r;
      }
      return e;
    },
    focus() { if (ownerDoc) ownerDoc.activeElement = this; },
    setSelectionRange() {},
    scrollIntoView() {},
    querySelectorAll(sel) {
      const out = [];
      const walk = node => {
        for (const ch of node.children) {
          if (sel.startsWith('#') ? ch.id === sel.slice(1)
            : sel.startsWith('.') ? ch.classList.contains(sel.slice(1))
            : /^\[([^=\]]+)(?:="([^"]*)")?\]$/.test(sel) ? (() => {
              const m = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(sel);
              const v = ch.getAttribute(m[1]);
              return m[2] === undefined ? v !== null : v === m[2];
            })()
            : /^([a-z0-9-]+)\[([^=\]]+)(?:="([^"]*)")?\]$/i.test(sel) ? (() => {
              const m = /^([a-z0-9-]+)\[([^=\]]+)(?:="([^"]*)")?\]$/i.exec(sel);
              if (ch.tagName !== m[1].toUpperCase()) return false;
              const v = ch.getAttribute(m[2]) ?? (m[2] === 'type' ? ch.type : null);
              return m[3] === undefined ? v !== null : v === m[3];
            })()
            : ch.tagName === sel.toUpperCase()) out.push(ch);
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
}

function parseSimpleDoc(html) {
  const docListeners = new Map();
  const doc = {
    title: '',
    visibilityState: 'visible',
    activeElement: null,
    documentElement: null,
    head: null,
    createElement: tag => createSimpleElement(tag, {}, doc),
    addEventListener: (ev, fn) => { if (!docListeners.has(ev)) docListeners.set(ev, []); docListeners.get(ev).push(fn); },
    removeEventListener: () => {},
    async dispatch(ev, extra = {}) {
      const e = { isTrusted: true, target: doc, preventDefault() { this.defaultPrevented = true; }, defaultPrevented: false, ...extra };
      for (const fn of [...(docListeners.get(ev) || [])]) await fn(e);
      return e;
    },
  };
  const root = createSimpleElement('html', {}, doc);
  doc.documentElement = root;
  const voidTags = new Set(['meta', 'link', 'img', 'input', 'br', 'hr']);
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<\/([a-z0-9-]+)\s*>|<([a-z0-9-]+)([^>]*)>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    if (m[0].startsWith('<!--')) continue;
    if (m[1]) {
      const close = m[1].toUpperCase();
      while (stack.length > 1 && stack[stack.length - 1].tagName !== close) stack.pop();
      if (stack.length > 1) stack.pop();
      continue;
    }
    const tag = m[2].toLowerCase();
    if (tag === 'html' || tag === '!doctype') continue;
    const attrs = {};
    const are = /([a-zA-Z0-9_-]+)(?:\s*=\s*"([^"]*)")?/g;
    let am;
    while ((am = are.exec(m[3] || '')) !== null) attrs[am[1]] = am[2] ?? '';
    const el = createSimpleElement(tag, attrs, doc);
    stack[stack.length - 1].append(el);
    if (tag === 'head') doc.head = el;
    if (!voidTags.has(tag) && !m[3].trim().endsWith('/')) stack.push(el);
  }
  doc.querySelectorAll = sel => root.querySelectorAll(sel);
  doc.querySelector = sel => root.querySelector(sel);
  doc.getElementById = id => root.querySelector('#' + id);
  return doc;
}

{
  const doc = parseSimpleDoc(libraryHtml);
  const sentMsgs = [];
  const fakeApi = {
    i18n: { getUILanguage: () => 'zh-CN', getMessage: k => zhMessages[k]?.message || '' },
    permissions: { contains: async () => false },
    tabs: { query: async () => [], update: async () => ({}) },
    runtime: {
      onMessage: { addListener: () => {} },
      sendMessage: async msg => {
        sentMsgs.push(msg);
        if (msg.type === 'companion-status') {
          return {
            state: 'connected',
            allowed: true,
            version: '0.2.0',
            tabs: [],
            policy: { mode: 'balanced', trustedOrigins: {} },
            handoff: {
              active: true,
              handoffId: 'hoff-b',
              revision: 1,
              state: 'awaiting_confirmation',
              privacyCurtain: false,
              reason: 'HIGH_RISK_CUSTOM_UNKNOWN_CODE',
              summary: '',
              tabId: 101,
            },
            pendingBorrows: [{
              requestId: 'req-borrow-1',
              taskId: 'task-compare',
              items: [
                { tabId: 101, title: 'Tab A', origin: 'https://a.example.test', access: 'read_only' },
                { tabId: 102, title: 'Tab B', origin: 'https://b.example.test', access: 'read_only' },
              ],
            }],
            borrowedTabs: [],
            downloads: [],
            contextInbox: [],
            diagnostics: { windowMs: 30000, truncated: false, droppedCount: 0, network: [], console: [] },
          };
        }
        return { pending: false, allowed: false };
      },
    },
  };
  const ctrl = createCompanionController({
    api: fakeApi,
    doc,
    win: { navigator: { platform: 'Win32' }, setInterval: () => 1, clearInterval: () => {} },
    lang: 'zh',
  });
  await ctrl.refresh();

  // Bilingual copy replaces raw awaiting_confirmation & unknown HIGH_RISK_* codes
  assert.doesNotMatch(doc.getElementById('handoff-result').textContent, /awaiting_confirmation/i);
  assert.equal(doc.getElementById('handoff-result').textContent, '等待二次确认');
  assert.doesNotMatch(doc.getElementById('handoff-what').textContent, /HIGH_RISK_/);

  // Borrow checkbox selection persists across repeated polling refreshes without DOM reset!
  const borrowList = doc.getElementById('live-borrow-pending-list');
  const cbsBefore = borrowList.querySelectorAll('input[type="checkbox"]');
  assert.equal(cbsBefore.length, 2);
  cbsBefore[1].checked = false;
  await cbsBefore[1].dispatch('change');
  await ctrl.refresh();
  await ctrl.refresh();
  const cbsAfter = borrowList.querySelectorAll('input[type="checkbox"]');
  assert.equal(cbsAfter[0], cbsBefore[0], 'Unchanged pendingBorrows must not rebuild DOM on polling refresh');
  assert.equal(cbsAfter[0].checked, true);
  assert.equal(cbsAfter[1].checked, false, 'User unchecked borrow checkbox must survive refresh');

  // Command Palette IME guard: isComposing / keyCode=229 / Process must NOT execute selected item
  ctrl.openCommandPalette('');
  const cmdInput = doc.getElementById('cmd-palette-input');
  const backdrop = doc.getElementById('cmd-palette-backdrop');
  assert.equal(backdrop.hidden, false);

  await cmdInput.dispatch('keydown', { key: 'Enter', isComposing: true });
  assert.equal(backdrop.hidden, false, 'Enter with isComposing:true must NOT execute command or close palette');

  await cmdInput.dispatch('keydown', { key: 'Enter', keyCode: 229 });
  assert.equal(backdrop.hidden, false, 'Enter with keyCode===229 must NOT execute command or close palette');

  await cmdInput.dispatch('keydown', { key: 'Process', keyCode: 229 });
  assert.equal(backdrop.hidden, false, 'Process key must NOT execute command');

  await cmdInput.dispatch('compositionstart');
  await cmdInput.dispatch('keydown', { key: 'Enter' });
  assert.equal(backdrop.hidden, false, 'Enter during active compositionstart must NOT execute command');
  await cmdInput.dispatch('compositionend');

  ctrl.destroy();
}

// ============================================================================
// 10. popup.js & popup.css: visible error outside hidden #library-controls,
//     320px narrow-window rules & dark-mode WCAG AA contrast >= 4.5:1
// ============================================================================
{
  const popupDoc = parseSimpleDoc(popupHtml);
  const popupChrome = {
    runtime: {
      id: 'ext-w6-popup',
      getManifest: () => ({ ...manifest, version: '0.2.0' }),
      getURL: p => `chrome-extension://ext-w6-popup/${p}`,
      onMessage: { addListener: () => {} },
      sendMessage: async msg => {
        if (msg.type === 'companion-status') {
          return {
            state: 'connected',
            allowed: true,
            version: '0.2.0',
            tabs: [],
            handoff: { active: true, handoffId: 'hp', revision: 1, state: 'awaiting_confirmation', reason: 'HIGH_RISK_FORM_SUBMIT', summary: '', tabId: 101 },
          };
        }
        return { pending: false, allowed: false };
      },
    },
    i18n: { getMessage: k => zhMessages[k]?.message || k, getUILanguage: () => 'zh-CN' },
    windows: { getCurrent: async () => ({ id: 1, type: 'normal', incognito: false }) },
    storage: { local: createMemoryStorageArea() },
    permissions: { contains: async () => false },
    // Simulate sidePanel.open failing so openCompanionPanelSync reveals #library-error
    sidePanel: { open: () => Promise.reject(new Error('panel failed')) },
  };
  const popCtx = vm.createContext({
    chrome: popupChrome,
    document: popupDoc,
    window: { close: () => {} },
    dshPopupUpdate: { oldManifest: () => true, install: () => {} },
    dshBrowserTools: { openLibrary: async () => false },
    console,
  });
  popCtx.globalThis = popCtx;
  vm.runInContext(popupJs, popCtx, { filename: 'popup.js' });
  await sleep(25);

  // Even when #library-controls is hidden, #library-error must be relocated outside it and visible!
  assert.equal(popupDoc.getElementById('library-controls').hidden, true);
  assert.ok(popupDoc.head.querySelector('link[href="popup.css"]'), 'popup.js must inject popup.css stylesheet');
  await popupDoc.getElementById('open-companion').dispatch('click');
  await sleep(10);
  const errEl = popupDoc.getElementById('library-error');
  assert.notEqual(errEl.parentNode, popupDoc.getElementById('library-controls'), '#library-error must NOT remain trapped inside hidden #library-controls');
  assert.equal(errEl.hidden, false, '#library-error must become visible on failure');
  assert.doesNotMatch(popupDoc.getElementById('handoff-summary').textContent, /HIGH_RISK_/, 'popup.js must map HIGH_RISK_* fallback to readable copy');

  // Verify popup.css 320px narrow-window rules & WCAG AA contrast >= 4.5:1 in dark mode
  // (Never clamp html/body with max-width:100vw, which collapses Chrome popup auto-sizing.)
  assert.match(popupCss, /width:\s*320px/);
  assert.doesNotMatch(popupCss, /max-width:\s*100vw/);
  assert.match(popupCss, /overflow-wrap:\s*anywhere/);
  assert.match(popupCss, /flex-wrap:\s*wrap/);

  const hexToLum = hex => {
    const h = hex.replace('#', '');
    const ch = [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) / 255)
      .map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  };
  const contrast = (c1, c2) => {
    const l1 = hexToLum(c1), l2 = hexToLum(c2);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  const pickVar = name => {
    const darkBlock = /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{([\s\S]*?)\n\}/.exec(popupCss)?.[1] || '';
    const mm = new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`).exec(darkBlock);
    assert.ok(mm, `Missing dark-mode variable --${name} in popup.css`);
    return mm[1];
  };
  const darkBg = pickVar('bg');
  const darkCard = pickVar('card');
  const darkFg = pickVar('fg');
  const darkMuted = pickVar('muted');
  const darkWork = pickVar('work');
  const darkErrBg = pickVar('danger-bg');
  const darkErrFg = pickVar('err-fg');
  assert.ok(contrast(darkFg, darkBg) >= 4.5, 'Dark fg/bg contrast must be >= 4.5');
  assert.ok(contrast(darkMuted, darkCard) >= 4.5, 'Dark muted/card contrast must be >= 4.5');
  assert.ok(contrast(darkErrFg, darkErrBg) >= 4.5, 'Dark error fg/bg contrast must be >= 4.5');
  assert.ok(contrast('#111827', darkWork) >= 4.5, 'Dark checked switch thumb contrast must be >= 4.5');
  assert.ok(contrast('#0b1220', darkWork) >= 4.5, 'Dark primary button text contrast must be >= 4.5');
}

console.log(JSON.stringify({
  passed: true,
  suite: 'v7-w6-extension-hardening',
  hardRedlinesZeroNewPermsZeroDynamicJs: true,
  spaPushStateAndPidAndIdleExemptions: true,
  passiveDisconnectAndColdRestartBackoff: true,
  axConcurrencyAndDshCheckedAndSelectAllAndNetwork: true,
  singlePassExtractArticleAndShadowSlotAndSelectors: true,
  tenHourBoundedMemoryStores: true,
  hostStateWaitingDedupAndPid: true,
  imeComposingGuardAndBorrowPersistence: true,
  popupVisibleErrorAndDarkContrast: true,
}));
