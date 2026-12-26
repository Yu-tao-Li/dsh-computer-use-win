// End-to-end and adversarial tests for 0.6.9 Module C:
// Chrome/Edge extension 0.1.2 static MV3 demonstration recording, separate
// per-tab recording consent, positive-allowlist write fence, >60s idle
// exemption, auto-stop on cross-origin/close/stop/disconnect/timeout,
// static replay inspection primitives, document-version TOCTOU checks,
// backward compatibility with 0.1.1 extensions, and independent personal
// browser replay confirmation gate.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {
  assertOperation,
  consumeGrantSnapshot,
  mintGrant,
  prepareApprovalCheck
} from '../mcp/policy.mjs';
import {
  computeWorkflowDigest,
  executeBrowserWorkflow,
  getCase,
  saveDraftAsWorkflow,
  writeDraft
} from '../mcp/test-cases.mjs';
import { WorkflowRecorder, createDraftObject } from '../mcp/workflow-recorder.mjs';

const extRoot = new URL('../extension/', import.meta.url);
const readExt = (file) => readFile(new URL(file, extRoot), 'utf8');

const report = {};

// ---------------------------------------------------------------------------
// 1. MV3 compliance: version 0.1.2, ZERO new permissions, ZERO dynamic code
// ---------------------------------------------------------------------------
{
  const manifest = JSON.parse(await readExt('manifest.json'));
  assert.equal(manifest.version, '0.2.1');
  assert.deepEqual(
    [...manifest.permissions].sort(),
    ['alarms', 'debugger', 'nativeMessaging', 'sidePanel', 'storage', 'tabGroups', 'tabs'],
    'Extension 0.2.0 keeps its original seven required permissions'
  );
  assert.deepEqual(manifest.host_permissions ?? [], [], 'Zero host_permissions');
  assert.deepEqual(manifest.optional_host_permissions ?? [], [], 'Zero optional_host_permissions');

  const pageOpsSrc = await readExt('page-operations.js');
  const ctx = vm.createContext({ globalThis: {} });
  ctx.globalThis = ctx;
  vm.runInContext(pageOpsSrc, ctx);
  const ops = ctx.dshPageOperations;
  assert.equal(typeof ops.buildExtensionRecorderScript, 'function');
  assert.equal(typeof ops.workflowResolveCount, 'string');
  assert.equal(typeof ops.workflowResolveNode, 'string');
  assert.equal(typeof ops.workflowInspectInput, 'string');
  assert.equal(typeof ops.workflowInspectClick, 'string');

  const recScript = ops.buildExtensionRecorderScript('https://shop.example.test', 'tok-1234');
  new vm.Script(recScript);
  assert.doesNotMatch(recScript, /\.value\b/, 'Extension recorder script must never read .value');
  assert.doesNotMatch(recScript, /\.innerHTML\b/, 'Extension recorder script must never read innerHTML');
  assert.doesNotMatch(recScript, /\.outerHTML\b/, 'Extension recorder script must never read outerHTML');
  assert.doesNotMatch(recScript, /document\.cookie/, 'Extension recorder script must never read cookies');
  assert.doesNotMatch(recScript, /localStorage/, 'Extension recorder script must never read localStorage');

  // Verify in-page origin guard and isTrusted guard inside recorder script.
  {
    const listeners = new Map();
    const emitted = [];
    const btn = {
      nodeType: 1, tagName: 'BUTTON', id: 'pay-btn', innerText: 'Confirm', classList: [],
      getAttribute: (k) => (k === 'data-testid' ? 'pay-btn' : null),
      closest: () => null, querySelector: () => null
    };
    const mkSandbox = (origin) => {
      const s = {
        location: { origin },
        window: null,
        document: {
          addEventListener: (type, fn) => listeners.set(type, fn),
          removeEventListener: (type) => listeners.delete(type),
          querySelectorAll: () => [btn],
          querySelector: () => null
        },
        __wcuRecordEvent: (raw) => emitted.push(JSON.parse(raw))
      };
      s.window = s;
      s.window.top = s;
      s.globalThis = s;
      return s;
    };
    // Cross-origin document refuses to install listeners at all.
    const wrongOriginSandbox = mkSandbox('https://evil.example.test');
    vm.runInNewContext(recScript, wrongOriginSandbox);
    assert.equal(listeners.size, 0, 'Cross-origin page must not install recording listeners');

    // Same-origin document installs listeners, ignores synthetic isTrusted:false, accepts isTrusted:true.
    const goodSandbox = mkSandbox('https://shop.example.test');
    vm.runInNewContext(recScript, goodSandbox);
    assert.ok(listeners.has('click'));
    listeners.get('click')({ isTrusted: false, target: btn });
    assert.equal(emitted.length, 0, 'Synthetic isTrusted:false event ignored');
    listeners.get('click')({ isTrusted: true, target: btn });
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].token, 'tok-1234');
    assert.equal(emitted[0].selector, '[data-testid="pay-btn"]');
    goodSandbox.__wcuRecorderCleanup();
  }
  report.mv3Compliance = true;
}

// ---------------------------------------------------------------------------
// 2. Full extension SW + tab-access + debug-policy sandbox harness
// ---------------------------------------------------------------------------
async function createExtensionHarness() {
  const [pageOpsSrc, debugPolicySrc, tabAccessSrc, swSrc] = await Promise.all([
    readExt('page-operations.js'),
    readExt('debug-policy.js'),
    readExt('tab-access.js'),
    readExt('sw.js')
  ]);

  let fakeNow = 1_700_000_000_000;
  let intervalFn = null;
  let alarmListeners = [];
  const runtimeMsgListeners = [];
  const debuggerEventListeners = [];
  const debuggerDetachListeners = [];
  const tabUpdatedListeners = [];
  const tabRemovedListeners = [];
  const portMessages = [];
  const portSent = [];
  const debuggerCalls = [];
  const attachedTabs = new Set();
  const badges = [];
  const alarms = new Map();
  let portDisconnectCb = null;
  let portMessageCb = null;
  let activeTabId = 101;
  const tabStore = new Map([
    [101, { id: 101, windowId: 1, url: 'https://erp.example.test/home', title: 'ERP Home', incognito: false }],
    [102, { id: 102, windowId: 1, url: 'https://other.example.test/page', title: 'Other', incognito: false }]
  ]);
  const targetStore = [
    { id: 'target-101', tabId: 101, type: 'page', url: 'https://erp.example.test/home', title: 'ERP Home' },
    { id: 'target-102', tabId: 102, type: 'page', url: 'https://other.example.test/page', title: 'Other' }
  ];

  const popupUrl = 'chrome-extension://ext-id/popup.html';
  let docVersion = 0;
  let scriptCounter = 0;
  let nextCtxId = 10;
  let resolveCountMode = 'single'; // 'single' | 'missing' | 'ambiguous' | 'doc_drift'
  let inspectInputSensitive = false;
  let inspectClickRisky = false;
  let attachHook = null;
  let sendCommandHook = null;

  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [fakeNow])); }
    static now() { return fakeNow; }
  }

  const chrome = {
    runtime: {
      id: 'ext-id',
      getURL: (p) => `chrome-extension://ext-id/${p}`,
      getManifest: () => ({ version: '0.1.2', manifest_version: 3 }),
      sendMessage: async () => ({}),
      onMessage: { addListener: (fn) => runtimeMsgListeners.push(fn) },
      onStartup: { addListener: () => {} },
      onInstalled: { addListener: () => {} },
      getContexts: async () => [{ contextType: 'POPUP', documentUrl: popupUrl }],
      connectNative: () => ({
        postMessage: (msg) => portSent.push(msg),
        onMessage: { addListener: (fn) => { portMessageCb = fn; } },
        onDisconnect: { addListener: (fn) => { portDisconnectCb = fn; } },
        disconnect: () => { portDisconnectCb?.(); }
      })
    },
    storage: {
      local: {
        get: async () => ({ allowed: true, profile: 'prof-test-1' }),
        set: async () => {}
      }
    },
    action: {
      setBadgeText: async ({ text }) => { badges.push(text); },
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {}
    },
    i18n: {
      getMessage: (key, args = []) => `${key}${args.length ? ':' + args.join('|') : ''}`
    },
    alarms: {
      create: (name, info) => alarms.set(name, info),
      clear: async (name) => alarms.delete(name),
      onAlarm: { addListener: (fn) => alarmListeners.push(fn) }
    },
    management: {
      getSelf: async () => ({ installType: 'normal', version: '0.1.2' })
    },
    tabs: {
      get: async (id) => {
        const t = tabStore.get(id);
        if (!t) throw new Error('No tab');
        return { ...t };
      },
      query: async (q) => {
        const list = [...tabStore.values()];
        if (q?.active) return list.filter((t) => t.id === activeTabId);
        return list;
      },
      create: async () => { throw new Error('unused'); },
      update: async (id, patch) => { Object.assign(tabStore.get(id), patch); return tabStore.get(id); },
      remove: async (id) => { tabStore.delete(id); for (const fn of tabRemovedListeners) fn(id); },
      onCreated: { addListener: () => {} },
      onUpdated: { addListener: (fn) => tabUpdatedListeners.push(fn) },
      onRemoved: { addListener: (fn) => tabRemovedListeners.push(fn) }
    },
    windows: { update: async () => {} },
    debugger: {
      getTargets: async () => targetStore.filter((t) => tabStore.has(t.tabId)),
      attach: async ({ tabId }) => {
        if (attachHook) await attachHook(tabId);
        attachedTabs.add(tabId);
      },
      detach: async ({ tabId }) => { attachedTabs.delete(tabId); },
      sendCommand: async (debuggee, method, params) => {
        debuggerCalls.push({ debuggee, method, params });
        if (sendCommandHook) {
          const override = await sendCommandHook(debuggee, method, params);
          if (override !== undefined) return override;
        }
        if (method === 'Page.getFrameTree') {
          const tab = tabStore.get(debuggee.tabId);
          return { frameTree: { frame: { id: 'main-frame-1', url: tab?.url || 'about:blank' }, childFrames: [] } };
        }
        if (method === 'Page.addScriptToEvaluateOnNewDocument') {
          return { identifier: `script-${++scriptCounter}` };
        }
        if (method === 'Page.createIsolatedWorld') {
          return { executionContextId: ++nextCtxId };
        }
        if (method === 'Page.getLayoutMetrics') {
          return { cssLayoutViewport: { clientWidth: 1280, clientHeight: 800 }, layoutViewport: { clientWidth: 1280, clientHeight: 800 } };
        }
        if (method === 'Page.navigate') {
          const tab = tabStore.get(debuggee.tabId);
          if (tab && params?.url) tab.url = params.url;
          for (const fn of debuggerEventListeners) {
            fn({ tabId: debuggee.tabId }, 'Page.frameNavigated', { frame: { id: 'main-frame-1', url: params?.url || tab?.url || 'about:blank' } });
          }
          return { loaderId: 'loader-nav-1' };
        }
        if (method === 'DOM.getContentQuads') {
          return { quads: [[10, 10, 50, 10, 50, 30, 10, 30]] };
        }
        if (method === 'DOM.getNodeForLocation') {
          return { backendNodeId: 777, frameId: 'main-frame-1' };
        }
        if (method === 'Runtime.callFunctionOn') {
          if (params.functionDeclaration === ctx.dshPageOperations.workflowResolveCount) {
            if (resolveCountMode === 'doc_drift') {
              // Simulate document navigation during selector resolution!
              for (const fn of debuggerEventListeners) {
                fn({ tabId: debuggee.tabId }, 'Page.frameNavigated', { frame: { id: 'main-frame-1', url: tabStore.get(debuggee.tabId).url } });
              }
              return { result: { value: 1 } };
            }
            return { result: { value: resolveCountMode === 'missing' ? 0 : resolveCountMode === 'ambiguous' ? 2 : 1 } };
          }
          if (params.functionDeclaration === ctx.dshPageOperations.workflowResolveNode) {
            return { result: { objectId: 'obj-resolved-1' } };
          }
          if (params.functionDeclaration === ctx.dshPageOperations.workflowInspectInput) {
            return { result: { value: inspectInputSensitive ? { sensitive: true, reason: 'live_sensitive_field' } : { sensitive: false } } };
          }
          if (params.functionDeclaration === ctx.dshPageOperations.workflowInspectClick) {
            return { result: { value: inspectClickRisky ? { risky: true, reason: 'submit_button' } : { risky: false } } };
          }
          if (params.functionDeclaration === ctx.dshPageOperations.workflowSetValue) {
            return { result: { value: { ok: true } } };
          }
          if (params.functionDeclaration === ctx.dshPageOperations.workflowInspectFocused) {
            return { result: { value: { ok: true, tag: 'input', inForm: false, risky: false } } };
          }
          if (params.functionDeclaration === ctx.dshPageOperations.workflowResolveFocused) {
            return { result: { objectId: 'obj-777' } };
          }
          if (params.functionDeclaration === ctx.dshPageOperations.functions.isConnected) {
            return { result: { value: true } };
          }
          if (params.functionDeclaration === ctx.dshPageOperations.functions.disabled) {
            return { result: { value: false } };
          }
          if (params.functionDeclaration === ctx.dshPageOperations.functions.onTarget) {
            const other = params.arguments?.[0]?.objectId;
            return { result: { value: Boolean(other && params.objectId === other) } };
          }
          return { result: { value: true } };
        }
        if (method === 'DOM.describeNode') {
          const bid = params?.backendNodeId ?? 777;
          return { node: { nodeType: 1, nodeName: 'INPUT', localName: 'input', backendNodeId: bid, frameId: 'main-frame-1', attributes: ['type', 'text'] } };
        }
        if (method === 'DOM.resolveNode') {
          const bid = params?.backendNodeId ?? 777;
          return { object: { type: 'object', objectId: `obj-${bid}` } };
        }
        return {};
      },
      onEvent: { addListener: (fn) => debuggerEventListeners.push(fn) },
      onDetach: { addListener: (fn) => debuggerDetachListeners.push(fn) }
    }
  };

  const ctx = vm.createContext({
    chrome,
    console,
    Date: FakeDate,
    URL,
    crypto: globalThis.crypto,
    navigator: { userAgent: 'Mozilla/5.0 Chrome/131.0.0.0' },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout,
    setInterval: (fn) => { intervalFn = fn; return 1; },
    clearInterval: () => {},
    importScripts: () => {},
    dshTaskTabGroups: { working: async () => {}, created: async () => {}, release: async () => {}, reset: async () => {} },
    dshBrowserTools: { reconnectWhen: () => {}, installReconnect: () => {} },
    dshTaskDownloads: { arm: async () => null, dispatched: () => {}, clear: () => {}, forget: () => {}, negotiate: () => {}, event: () => {}, onUrl: () => {} },
    dshLibraryRequests: { handle: async () => ({}), reset: () => {} }
  });
  ctx.globalThis = ctx;
  vm.runInContext(pageOpsSrc, ctx);
  vm.runInContext(debugPolicySrc, ctx);
  vm.runInContext(tabAccessSrc, ctx);
  vm.runInContext(swSrc, ctx);
  await new Promise((r) => setImmediate(r));

  let rpcId = 1;
  const rpc = async (method, params = {}, sessionId) => {
    const id = rpcId++;
    const before = portSent.length;
    portMessageCb({ id, method, params, ...(sessionId ? { sessionId } : {}) });
    const deadline = Date.now() + 2500;
    for (let i = 0; Date.now() < deadline; i++) {
      await new Promise((r) => (i < 15 ? setImmediate(r) : setTimeout(r, 10)));
      const reply = portSent.slice(before).find((m) => m.id === id);
      if (reply) {
        if (reply.error) throw new Error(reply.error.message);
        return reply.result;
      }
    }
    throw new Error(`RPC timeout for ${method}`);
  };

  const popupSend = (message) =>
    new Promise((resolve) => {
      for (const fn of runtimeMsgListeners) {
        let responded = false;
        const ret = fn(message, { id: 'ext-id', url: popupUrl }, (res) => {
          responded = true;
          resolve(res);
        });
        if (ret === true || responded) return;
      }
      resolve(undefined);
    });

  return {
    ctx,
    rpc,
    popupSend,
    portSent,
    debuggerCalls,
    attachedTabs,
    badges,
    alarms,
    tabStore,
    setActiveTab: (id) => { activeTabId = id; },
    advanceTime: (ms) => { fakeNow += ms; },
    tickInterval: () => intervalFn?.(),
    fireAlarm: (name) => { for (const fn of alarmListeners) fn({ name }); },
    fireDebuggerEvent: (source, method, params) => { for (const fn of debuggerEventListeners) fn(source, method, params); },
    fireDebuggerDetach: (source, reason) => { for (const fn of debuggerDetachListeners) fn(source, reason); },
    fireTabUpdated: (tabId, change) => {
      Object.assign(tabStore.get(tabId), change);
      for (const fn of tabUpdatedListeners) fn(tabId, change, tabStore.get(tabId));
    },
    disconnectPort: () => portDisconnectCb?.(),
    setResolveMode: (m) => { resolveCountMode = m; },
    setInspectSensitive: (v) => { inspectInputSensitive = v; },
    setInspectRisky: (v) => { inspectClickRisky = v; },
    setAttachHook: (fn) => { attachHook = fn; },
    setSendCommandHook: (fn) => { sendCommandHook = fn; }
  };
}

// ---------------------------------------------------------------------------
// 3. Separate consent, positive-allowlist write fence, >60s idle exemption,
//    cross-origin / timeout / popup-stop / cancel / disconnect auto-stop
// ---------------------------------------------------------------------------
{
  const h = await createExtensionHarness();

  // Check extension-hello advertises workflowRecording: 1 and workflowReplay: 1.
  const hello = h.portSent.find((m) => m.type === 'extension-hello');
  assert.ok(hello, 'Extension must send extension-hello');
  assert.equal(hello.version, '0.1.2');
  assert.equal(hello.workflowRecording, 1);
  assert.equal(hello.workflowReplay, 1);

  // Starting recording on an existing tab without separate recording consent fails with RECORD_APPROVAL_REQUIRED.
  await assert.rejects(
    h.rpc('DSH.recordStart', { targetId: 'target-101', recordingId: 'rec-0001' }),
    /RECORD_APPROVAL_REQUIRED/
  );

  // Popup sees pending recording approval (completely separate from normal tab-access-status!).
  const tabStatus = await h.popupSend({ type: 'tab-access-status' });
  assert.equal(tabStatus.pending, false, 'Normal tab access must NOT be pending when only recording was requested');
  const recStatus = await h.popupSend({ type: 'record-access-status' });
  assert.equal(recStatus.pending, true);
  assert.equal(recStatus.origin, 'https://erp.example.test');

  // Switching active tab while pending must reject approving the wrong tab!
  h.setActiveTab(102);
  const wrongTabAllow = await h.popupSend({ type: 'record-access-allow', requestId: recStatus.requestId });
  assert.equal(wrongTabAllow.allowed, false, 'Approving while on a different active tab must fail');

  // Switch back to tab 101 and approve recording ONLY (still NO normal tab control grant!).
  h.setActiveTab(101);
  const recAllow = await h.popupSend({ type: 'record-access-allow', requestId: recStatus.requestId });
  assert.equal(recAllow.allowed, true);
  const normalAfterRecGrant = await h.popupSend({ type: 'tab-access-status' });
  assert.equal(normalAfterRecGrant.allowed, false, 'Recording consent MUST NOT grant normal tab control');

  // Start recording succeeds directly without normal tab control consent!
  const started = await h.rpc('DSH.recordStart', { targetId: 'target-101', recordingId: 'rec-0001', maxDurationMs: 300000 });
  assert.equal(started.recording, true);
  assert.equal(started.origin, 'https://erp.example.test');
  assert.equal(h.attachedTabs.has(101), true);
  assert.equal(h.badges.at(-1), 'REC', 'Badge must show REC while recording');
  assert.ok(h.alarms.has('dsh-record-keepalive'), 'Keepalive alarm set during recording');

  // While recording is active, AI actions on this tab are BLOCKED by positive-allowlist write fence!
  await assert.rejects(h.rpc('Target.attachToTarget', { targetId: 'target-101' }), /RECORDING_INPUT_BLOCKED/);
  await assert.rejects(h.rpc('Target.closeTarget', { targetId: 'target-101' }), /RECORDING_INPUT_BLOCKED/);
  await assert.rejects(h.rpc('Target.activateTarget', { targetId: 'target-101' }), /RECORDING_INPUT_BLOCKED/);
  const statusBlocked = await h.popupSend({ type: 'status' });
  assert.ok(statusBlocked.recording && statusBlocked.recording.blockedCount >= 3, 'Popup reflects blocked automated attempts');

  // Extract generated nonce from Page.addScriptToEvaluateOnNewDocument call to test bindingCalled filtering.
  const addScriptCall = h.debuggerCalls.find((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument');
  assert.ok(addScriptCall);
  const nonceMatch = /"([a-f0-9]{32})"\);$/.exec(addScriptCall.params.source);
  assert.ok(nonceMatch, 'Static recorder script carries extension-generated nonce');
  const nonce = nonceMatch[1];
  const worldCall = h.debuggerCalls.find((c) => c.method === 'Page.createIsolatedWorld' && c.params.worldName === 'wcu-workflow-record');
  assert.ok(worldCall);
  const recCtxId = 11; // first isolated world created

  // >60s idle exemption: advance 120 seconds (< 300s deadline) and tick interval -> STILL recording!
  h.advanceTime(120_000);
  h.tickInterval();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.attachedTabs.has(101), true, 'Recording tab must be exempt from 60s IDLE_DETACH_MS');

  // Valid bindingCalled event from recording isolated world with matching nonce is emitted (sanitized, no raw extra fields).
  const beforeEv = h.portSent.length;
  h.fireDebuggerEvent({ tabId: 101 }, 'Runtime.bindingCalled', {
    name: '__wcuRecordEvent',
    executionContextId: recCtxId,
    payload: JSON.stringify({ kind: 'click', selector: '#save', token: nonce, secretLeak: 'MUST_DROP', value: 'TOP_SECRET' })
  });
  // Wrong executionContextId (e.g. main world) must be dropped!
  h.fireDebuggerEvent({ tabId: 101 }, 'Runtime.bindingCalled', {
    name: '__wcuRecordEvent',
    executionContextId: 999,
    payload: JSON.stringify({ kind: 'click', selector: '#spoof', token: nonce })
  });
  // Child iframe session event must be dropped!
  h.fireDebuggerEvent({ tabId: 101, sessionId: 'child-1' }, 'Runtime.bindingCalled', {
    name: '__wcuRecordEvent',
    executionContextId: recCtxId,
    payload: JSON.stringify({ kind: 'click', selector: '#iframe-spoof', token: nonce })
  });
  const recEvents = h.portSent.slice(beforeEv).filter((m) => m.method === 'DSH.recordingEvent');
  assert.equal(recEvents.length, 1, 'Only isolated-world top-frame nonce-verified event is emitted');
  assert.equal(recEvents[0].params.event.selector, '#save');
  assert.equal(Object.hasOwn(recEvents[0].params.event, 'secretLeak'), false, 'Unknown fields stripped');
  assert.equal(Object.hasOwn(recEvents[0].params.event, 'value'), false, 'Raw value field stripped');

  // Cross-origin navigation immediately stops recording, revokes consent, detaches ownDebugger, and drops late events!
  h.fireTabUpdated(101, { url: 'https://evil.example.test/phish' });
  await new Promise((r) => setTimeout(r, 30));
  const stoppedMsg = h.portSent.find((m) => m.method === 'DSH.recordingStopped' && m.params.recordingId === 'rec-0001');
  assert.ok(stoppedMsg, 'Cross-origin navigation must emit DSH.recordingStopped');
  assert.equal(stoppedMsg.params.reason, 'cross_origin');
  assert.equal(h.attachedTabs.has(101), false, 'Own debugger detached after recording stop');

  // Late bindingCalled event after stop must be ignored!
  const beforeLate = h.portSent.length;
  h.fireDebuggerEvent({ tabId: 101 }, 'Runtime.bindingCalled', {
    name: '__wcuRecordEvent',
    executionContextId: recCtxId,
    payload: JSON.stringify({ kind: 'click', selector: '#late', token: nonce })
  });
  assert.equal(h.portSent.slice(beforeLate).filter((m) => m.method === 'DSH.recordingEvent').length, 0, 'Late events dropped');

  // Normal tab control is STILL denied after recording finished (recording never leaked control grant!).
  await assert.rejects(h.rpc('Target.attachToTarget', { targetId: 'target-101' }), /TAB_APPROVAL_REQUIRED/);

  // Test timeout auto-stop + popup stop-recording + debugger cancel auto-stop.
  h.tabStore.get(101).url = 'https://erp.example.test/step2';
  await assert.rejects(h.rpc('DSH.recordStart', { targetId: 'target-101', recordingId: 'rec-0002', maxDurationMs: 15000 }), /RECORD_APPROVAL_REQUIRED/);
  const recStatus2 = await h.popupSend({ type: 'record-access-status' });
  assert.equal((await h.popupSend({ type: 'record-access-allow', requestId: recStatus2.requestId })).allowed, true);
  await h.rpc('DSH.recordStart', { targetId: 'target-101', recordingId: 'rec-0002', maxDurationMs: 15000 });
  h.advanceTime(20_000);
  h.fireAlarm('dsh-record-keepalive');
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(h.portSent.some((m) => m.method === 'DSH.recordingStopped' && m.params.recordingId === 'rec-0002' && m.params.reason === 'timeout'));

  // Test popup "Stop recording" stops recording without revoking overall allowed switch.
  await assert.rejects(h.rpc('DSH.recordStart', { targetId: 'target-101', recordingId: 'rec-0003' }), /RECORD_APPROVAL_REQUIRED/);
  const recStatus3 = await h.popupSend({ type: 'record-access-status' });
  await h.popupSend({ type: 'record-access-allow', requestId: recStatus3.requestId });
  await h.rpc('DSH.recordStart', { targetId: 'target-101', recordingId: 'rec-0003' });
  const afterPopupStop = await h.popupSend({ type: 'stop-recording' });
  assert.equal(afterPopupStop.recording, null);
  assert.equal(afterPopupStop.allowed, true);
  assert.ok(h.portSent.some((m) => m.method === 'DSH.recordingStopped' && m.params.recordingId === 'rec-0003' && m.params.reason === 'popup_stop_record'));
  report.extensionRecordingLifecycle = true;
}

// ---------------------------------------------------------------------------
// 4. Static replay primitives (DSH.workflowResolveSelector / InspectInput /
//    InspectClick) + documentVersion drift protection + zero generic eval
// ---------------------------------------------------------------------------
{
  const h = await createExtensionHarness();
  // Grant normal tab control to tab 101 for replay test.
  await assert.rejects(h.rpc('Target.attachToTarget', { targetId: 'target-101' }), /TAB_APPROVAL_REQUIRED/);
  const tabSt = await h.popupSend({ type: 'tab-access-status' });
  await h.popupSend({ type: 'tab-access-allow', requestId: tabSt.requestId });
  const { sessionId } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' });

  // Generic Runtime.evaluate / Runtime.callFunctionOn remain STRICTLY DENIED!
  await assert.rejects(h.rpc('Runtime.evaluate', { expression: '1+1' }, sessionId), /unavailable through the DSH browser extension/);
  await assert.rejects(h.rpc('Runtime.callFunctionOn', { objectId: 'x', functionDeclaration: 'function(){}' }, sessionId), /unavailable through the DSH browser extension/);

  // Static selector resolve: found, missing, ambiguous, and document-changed TOCTOU!
  h.setResolveMode('single');
  const found = await h.rpc('DSH.workflowResolveSelector', { selector: '#amount' }, sessionId);
  assert.equal(found.status, 'found');
  assert.equal(found.backendNodeId, 777);
  assert.equal(Number.isInteger(found.documentVersion), true);

  h.setResolveMode('ambiguous');
  const amb = await h.rpc('DSH.workflowResolveSelector', { selector: 'button' }, sessionId);
  assert.equal(amb.status, 'ambiguous');
  assert.equal(amb.count, 2);

  h.setResolveMode('doc_drift');
  const drifted = await h.rpc('DSH.workflowResolveSelector', { selector: '#amount' }, sessionId);
  assert.equal(drifted.documentChanged, true, 'Document navigation during selector resolve must flag documentChanged');

  // Static inspect input: returns minimal boolean+reason, NEVER leaks label prose; rejects stale expectedDocVersion!
  h.setInspectSensitive(true);
  const sens = await h.rpc('DSH.workflowInspectInput', { backendNodeId: 777, expectedDocVersion: drifted.documentVersion }, sessionId);
  assert.equal(sens.sensitive, true);
  assert.equal(sens.reason, 'live_sensitive_field');
  assert.equal(Object.hasOwn(sens, 'ariaLabel'), false);
  const staleInput = await h.rpc('DSH.workflowInspectInput', { backendNodeId: 777, expectedDocVersion: 0 }, sessionId);
  assert.equal(staleInput.sensitive, true);
  assert.equal(staleInput.reason, 'document_changed');

  // Static inspect click: returns minimal boolean+reason, rejects stale expectedDocVersion!
  h.setInspectRisky(true);
  const clickRisk = await h.rpc('DSH.workflowInspectClick', { backendNodeId: 777, expectedDocVersion: drifted.documentVersion }, sessionId);
  assert.equal(clickRisk.risky, true);
  assert.equal(clickRisk.reason, 'submit_button');
  assert.equal(Object.hasOwn(clickRisk, 'text'), false);
  const staleClick = await h.rpc('DSH.workflowInspectClick', { backendNodeId: 777, expectedDocVersion: 0 }, sessionId);
  assert.equal(staleClick.risky, true);
  assert.equal(staleClick.reason, 'document_changed');

  // Constrained dispatch primitives (DSH.workflowTabState / workflowClick / workflowSetValue / workflowKeypress):
  // Zero input events dispatched when expectedDocVersion or expectedOrigin mismatches!
  const tabState = await h.rpc('DSH.workflowTabState', {}, sessionId);
  assert.equal(tabState.origin, 'https://erp.example.test');
  assert.equal(tabState.documentVersion, drifted.documentVersion);

  const callsBeforeMismatch = h.debuggerCalls.length;
  const badClickDoc = await h.rpc('DSH.workflowClick', { backendNodeId: 777, expectedDocVersion: 0, expectedOrigin: 'https://erp.example.test', clickCount: 1 }, sessionId);
  assert.equal(badClickDoc.ok, false);
  assert.equal(badClickDoc.reason, 'document_changed');
  const badClickOrigin = await h.rpc('DSH.workflowClick', { backendNodeId: 777, expectedDocVersion: tabState.documentVersion, expectedOrigin: 'https://other.example.test', clickCount: 1 }, sessionId);
  assert.equal(badClickOrigin.ok, false);
  assert.equal(badClickOrigin.reason, 'origin_mismatch');
  const badSetDoc = await h.rpc('DSH.workflowSetValue', { backendNodeId: 777, expectedDocVersion: 0, expectedOrigin: 'https://erp.example.test', value: 'hello' }, sessionId);
  assert.equal(badSetDoc.ok, false);
  assert.equal(badSetDoc.reason, 'document_changed');
  const badKeyDoc = await h.rpc('DSH.workflowKeypress', { expectedDocVersion: 0, expectedOrigin: 'https://erp.example.test', key: 'Enter', expectedBackendNodeId: 777, allowRisky: false }, sessionId);
  assert.equal(badKeyDoc.ok, false);
  assert.equal(badKeyDoc.reason, 'document_changed');
  // Non-Enter keypress is strictly denied!
  await assert.rejects(
    h.rpc('DSH.workflowKeypress', { expectedDocVersion: tabState.documentVersion, expectedOrigin: 'https://erp.example.test', key: 'a', expectedBackendNodeId: 777, allowRisky: false }, sessionId),
    /unavailable through the DSH browser extension/
  );
  // Zero Input.dispatch* or setValue calls occurred across all mismatch checks!
  const writeCallsOnMismatch = h.debuggerCalls.slice(callsBeforeMismatch).filter((c) => c.method.startsWith('Input.'));
  assert.equal(writeCallsOnMismatch.length, 0, 'Mismatched constrained dispatch must perform ZERO input actions');

  // Sensitive input mutated right before DSH.workflowSetValue halts with sensitive_input and ZERO writes!
  h.setInspectSensitive(true);
  const sensSet = await h.rpc('DSH.workflowSetValue', { backendNodeId: 777, expectedDocVersion: tabState.documentVersion, expectedOrigin: 'https://erp.example.test', value: 'secret' }, sessionId);
  assert.equal(sensSet.ok, false);
  assert.equal(sensSet.reason, 'sensitive_input');

  // Valid matching docVersion + origin succeeds for workflowSetValue, workflowClick, workflowKeypress!
  h.setInspectSensitive(false);
  h.setInspectRisky(false);
  const okSet = await h.rpc('DSH.workflowSetValue', { backendNodeId: 777, expectedDocVersion: tabState.documentVersion, expectedOrigin: 'https://erp.example.test', value: 'Lunch' }, sessionId);
  assert.equal(okSet.ok, true);
  assert.equal(Object.hasOwn(okSet, 'verifyValue'), false);
  assert.equal(JSON.stringify(okSet).includes('Lunch'), false, 'workflowSetValue receipt must never echo value');
  const okClick = await h.rpc('DSH.workflowClick', { backendNodeId: 777, expectedDocVersion: tabState.documentVersion, expectedOrigin: 'https://erp.example.test', clickCount: 1, allowRisky: false }, sessionId);
  assert.equal(okClick.ok, true);
  const okKey = await h.rpc('DSH.workflowKeypress', { expectedDocVersion: tabState.documentVersion, expectedOrigin: 'https://erp.example.test', key: 'Enter', expectedBackendNodeId: 777, allowRisky: false }, sessionId);
  assert.equal(okKey.ok, true);

  report.staticReplayPrimitives = true;
}

// ---------------------------------------------------------------------------
// 4b. C1 (real WorkflowRecorder -> SW retry main flow), C2 (start-cancel
//     rollback & busy in-flight drain), C3 (extension-side URL redaction)
// ---------------------------------------------------------------------------
{
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'wcu-c123-'));
  const env = { ...process.env, WCU_TEST_CASE_DIR: path.join(tmpDir, 'cases') };
  try {
    const h = await createExtensionHarness();
    // Put synthetic secret query/hash/token path into tab 101 initial URL (C3).
    h.tabStore.get(101).url = 'https://erp.example.test/reset/secret-tok-999?token=fake-secret-999#frag=123';
    const swListeners = new Set();
    const dispatchSwEvents = (fromIdx) => {
      for (const msg of h.portSent.slice(fromIdx)) {
        if (msg.method) {
          for (const fn of swListeners) fn(msg);
        }
      }
    };
    const extTab = {
      key: 't101',
      targetId: 'target-101',
      url: 'https://erp.example.test/reset/secret-tok-999',
      title: 'ERP',
      closed: false,
      browser: {
        source: 'extension',
        key: 'ext-b1',
        connectionId: 'conn-1',
        status: 'connected',
        workflowRecording: true,
        workflowReplay: true,
        cdp: {
          listeners: swListeners,
          closed: false,
          send: async (method, params) => h.rpc(method, params)
        }
      }
    };
    const lane = {
      findTab: async () => extTab,
      onCdpEvent: (_tab, fn) => { swListeners.add(fn); return () => swListeners.delete(fn); },
      setRecordingActive: () => {},
      registerRecordingCleanup: () => () => {}
    };

    // C1: Real WorkflowRecorder.start() #1 -> RECORD_APPROVAL_REQUIRED -> popup approves -> WorkflowRecorder.start() #2 SUCCEEDS!
    const recorder = new WorkflowRecorder({ env });
    const reqSessA = { traceScope: { sessionId: 'sess-rec-A' } };
    await assert.rejects(
      recorder.start({ lane, browserTab: 't101', name: 'C1 Flow', request: reqSessA }),
      /RECORD_APPROVAL_REQUIRED/
    );
    const pendingRec = await h.popupSend({ type: 'record-access-status' });
    assert.equal(pendingRec.pending, true);
    const allowedRec = await h.popupSend({ type: 'record-access-allow', requestId: pendingRec.requestId });
    assert.equal(allowedRec.allowed, true);

    // Different session B MUST NOT hijack Session A's pending/granted recordingId!
    const reqSessB = { traceScope: { sessionId: 'sess-rec-B' } };
    await assert.rejects(
      recorder.start({ lane, browserTab: 't101', name: 'Hijack', request: reqSessB }),
      /RECORD_APPROVAL_REQUIRED/
    );

    // Session A's legitimate popup grant still matches Session A's cached recordingId -> SUCCEEDS directly!
    const beforeStartIdx = h.portSent.length;
    const started = await recorder.start({ lane, browserTab: 't101', name: 'C1 Flow', request: reqSessA });
    assert.equal(started.recording, true);
    assert.equal(started.origin, 'https://erp.example.test');

    // C3: Assert ZERO raw query/hash/token secrets crossed the native pipe in DSH.recordStart response!
    const startMsgs = JSON.stringify(h.portSent.slice(beforeStartIdx));
    assert.equal(startMsgs.includes('fake-secret-999'), false, 'Query secret must never cross native pipe');
    assert.equal(startMsgs.includes('frag=123'), false, 'Hash secret must never cross native pipe');
    assert.equal(startMsgs.includes('secret-tok-999'), false, 'Token path segment must be redacted inside extension');

    // Fire same-origin navigation with synthetic query/hash secrets -> extension emits sanitized DSH.recordingNavigated ONLY!
    const beforeNavIdx = h.portSent.length;
    h.fireDebuggerEvent({ tabId: 101 }, 'Page.frameNavigated', {
      frame: { id: 'main-frame-1', url: 'https://erp.example.test/order/verify/tok-abc-1234567890?api_key=leak-888#hash-777' }
    });
    const navMsgs = h.portSent.slice(beforeNavIdx);
    const navJson = JSON.stringify(navMsgs);
    assert.equal(navJson.includes('leak-888'), false, 'Navigation query secret must never cross native pipe');
    assert.equal(navJson.includes('hash-777'), false, 'Navigation hash secret must never cross native pipe');
    assert.equal(navJson.includes('tok-abc-1234567890'), false, 'Token segment must be redacted before leaving extension');
    const navEv = navMsgs.find((m) => m.method === 'DSH.recordingNavigated');
    assert.ok(navEv);
    assert.equal(navEv.params.urlTemplate, 'https://erp.example.test/order/verify/:token');
    assert.equal(navEv.params.queryOrHashRedacted, true);
    dispatchSwEvents(beforeNavIdx);

    // Fire sensitive password input -> extension strips ariaLabel/placeholder/labelHint/name/id!
    const addScriptCall = h.debuggerCalls.findLast((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument');
    const nonce = /"([a-f0-9]{32})"\);$/.exec(addScriptCall.params.source)[1];
    const worldResCalls = h.debuggerCalls.filter((c) => c.method === 'Page.createIsolatedWorld' && c.params.worldName === 'wcu-workflow-record');
    const recCtxId = 10 + worldResCalls.length;
    const beforeSensIdx = h.portSent.length;
    h.fireDebuggerEvent({ tabId: 101 }, 'Runtime.bindingCalled', {
      name: '__wcuRecordEvent',
      executionContextId: recCtxId,
      payload: JSON.stringify({ kind: 'set_value', selector: '#pwd', inputType: 'password', sensitive: true, labelHint: 'Secret Password', ariaLabel: 'PW', token: nonce })
    });
    const sensEv = h.portSent.slice(beforeSensIdx).find((m) => m.method === 'DSH.recordingEvent');
    assert.ok(sensEv);
    assert.equal(sensEv.params.event.sensitive, true);
    assert.equal(sensEv.params.event.labelHint, undefined, 'Sensitive input must not leak labelHint');
    assert.equal(sensEv.params.event.ariaLabel, undefined, 'Sensitive input must not leak ariaLabel');
    dispatchSwEvents(beforeSensIdx);

    const { draft } = await recorder.stop({ browserTab: 't101' });
    assert.equal(draft.expectedRouteQueryOrHashRedacted, true, 'Initial query/hash redaction flag must survive to draft');
    assert.ok(draft.steps.some((s) => s.type === 'navigate' && s.urlTemplate === 'https://erp.example.test/order/verify/:token' && s.queryOrHashRedacted === true));

    // After stop(), one-time recording consent was consumed -> calling start() again MUST ask for consent again!
    await assert.rejects(
      recorder.start({ lane, browserTab: 't101', name: 'Second Run', request: reqSessA }),
      /RECORD_APPROVAL_REQUIRED/
    );

    // C2: Slow attach canceled mid-flight + immediate restart -> old rec rolls back cleanly, new rec stays active!
    const h2 = await createExtensionHarness();
    let releaseSlowAttach;
    let attachCount = 0;
    h2.setAttachHook(async () => {
      attachCount++;
      if (attachCount === 1) {
        await new Promise((r) => { releaseSlowAttach = r; });
      }
    });
    await assert.rejects(h2.rpc('DSH.recordStart', { targetId: 'target-101', recordingId: 'rec-c2-a' }), /RECORD_APPROVAL_REQUIRED/);
    const pA = await h2.popupSend({ type: 'record-access-status' });
    await h2.popupSend({ type: 'record-access-allow', requestId: pA.requestId });
    const startA = h2.rpc('DSH.recordStart', { targetId: 'target-101', recordingId: 'rec-c2-a' });
    await new Promise((r) => setTimeout(r, 20));
    // Cancel mid-attach via popup stop-recording!
    const stopMid = h2.popupSend({ type: 'stop-recording' });
    releaseSlowAttach();
    await assert.rejects(startA, /canceled|revoked|failed/i);
    await stopMid;
    assert.equal(h2.attachedTabs.has(101), false, 'Canceled slow attach must roll back debugger attachment');

    // Immediately start a fresh recording B on same tab -> succeeds and stays cleanly active!
    await assert.rejects(h2.rpc('DSH.recordStart', { targetId: 'target-101', recordingId: 'rec-c2-b' }), /RECORD_APPROVAL_REQUIRED/);
    const pB = await h2.popupSend({ type: 'record-access-status' });
    await h2.popupSend({ type: 'record-access-allow', requestId: pB.requestId });
    const startedB = await h2.rpc('DSH.recordStart', { targetId: 'target-101', recordingId: 'rec-c2-b' });
    assert.equal(startedB.recording, true);
    assert.equal(h2.attachedTabs.has(101), true);
    await h2.rpc('DSH.recordStop', { targetId: 'target-101', recordingId: 'rec-c2-b' });
    // Late detach callback after stop must not throw or corrupt state!
    h2.fireDebuggerDetach({ tabId: 101 }, 'target_closed');

    // C2: Slow in-flight tab write exceeding drainTimeoutMs -> startRecording FAILS CLOSED (RECORDING_START_BUSY)!
    const h3 = await createExtensionHarness();
    const privacy = [];
    let initial;
    h3.ctx.dshTaskRecorder = {
      start: (_, owner) => { initial = owner; },
      setPrivacyCurtain: value => privacy.push(value),
      pause: tabId => privacy.push('pause-' + tabId),
    };
    await assert.rejects(h3.rpc('Target.attachToTarget', { targetId: 'target-101' }), /TAB_APPROVAL_REQUIRED/);
    const tSt = await h3.popupSend({ type: 'tab-access-status' });
    await h3.popupSend({ type: 'tab-access-allow', requestId: tSt.requestId });
    const { sessionId: s3 } = await h3.rpc('Target.attachToTarget', { targetId: 'target-101' });
    let releaseSlowCmd;
    h3.setSendCommandHook(async (_d, m) => {
      if (m === 'DOM.focus') {
        await new Promise((r) => { releaseSlowCmd = r; });
        return {};
      }
      return undefined;
    });
    const slowWrite = h3.rpc('DOM.focus', { backendNodeId: 777 }, s3);
    await new Promise((r) => setTimeout(r, 20));
    await assert.rejects(h3.rpc('DSH.recordStart', { targetId: 'target-101', recordingId: 'rec-busy-1', drainTimeoutMs: 60 }), /RECORD_APPROVAL_REQUIRED/);
    const pBusy = await h3.popupSend({ type: 'record-access-status' });
    await h3.popupSend({ type: 'record-access-allow', requestId: pBusy.requestId });
    await assert.rejects(
      h3.rpc('DSH.recordStart', { targetId: 'target-101', recordingId: 'rec-busy-1', drainTimeoutMs: 60 }),
      /RECORDING_START_BUSY/
    );
    releaseSlowCmd();
    await slowWrite;
    assert.deepEqual(privacy, [true, 'pause-101', false], 'a reused debugger must block dashboard capture even while draining a write');
    assert.equal(initial.url, h3.tabStore.get(101).url);
    privacy.length = 0;
    const demo = { targetId: 'target-101', recordingId: 'rec-demo' };
    await assert.rejects(h3.rpc('DSH.recordStart', demo), /RECORD_APPROVAL_REQUIRED/);
    const consent = await h3.popupSend({ type: 'record-access-status' });
    await h3.popupSend({ type: 'record-access-allow', requestId: consent.requestId });
    await h3.rpc('DSH.recordStart', demo);
    assert.deepEqual(privacy, [true, 'pause-101']);
    await h3.rpc('DSH.recordStop', demo);
    assert.deepEqual(privacy, [true, 'pause-101', false]);

    report.c1RetryAndC2RollbackAndC3Redaction = true;
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 5. Host WorkflowRecorder (extension 0.1.2 vs 0.1.1 upgrade error) &
//    Independent Personal Browser Replay Approval Gate
// ---------------------------------------------------------------------------
{
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'wcu-ext-replay-'));
  const casesDir = path.join(tmpDir, 'cases');
  const userTabsFile = path.join(tmpDir, 'user-tabs.json');
  const secret = 'ext-replay-secret-0123456789abcdef';
  const env = { ...process.env, WCU_TEST_CASE_DIR: casesDir, WCU_USER_TABS_FILE: userTabsFile, WCU_APPROVAL_SECRET: secret };
  try {
    // 5a. Old 0.1.1 extension (workflowRecording: false) fails with WORKFLOW_EXTENSION_UPDATE_REQUIRED.
    const recorder = new WorkflowRecorder({ env });
    const oldExtTab = {
      key: 't1', targetId: 'tgt-1', url: 'https://erp.example.test/form', title: 'Form', closed: false,
      browser: { source: 'extension', key: 'b1', connectionId: '1', workflowRecording: false, workflowReplay: false, cdp: { listeners: new Set(), send: async () => ({}) } }
    };
    const oldLane = { findTab: async () => oldExtTab };
    await assert.rejects(
      recorder.start({ lane: oldLane, browserTab: 't1', name: 'Test' }),
      /WORKFLOW_EXTENSION_UPDATE_REQUIRED/
    );

    // 5b. Updated 0.1.2 extension records via DSH.recordStart -> DSH.recordingEvent -> DSH.recordStop -> v2 draft!
    const extListeners = new Set();
    let recIdSeen = '';
    const ext012Tab = {
      key: 't2', targetId: 'tgt-2', url: 'https://erp.example.test/form', title: 'Expense Form', closed: false,
      browser: {
        source: 'extension', key: 'b2', connectionId: '2', status: 'connected',
        workflowRecording: true, workflowReplay: true,
        cdp: {
          listeners: extListeners,
          closed: false,
          send: async (method, params) => {
            if (method === 'DSH.recordStart') {
              recIdSeen = params.recordingId;
              return { recording: true, recordingId: recIdSeen, origin: 'https://erp.example.test', url: 'https://erp.example.test/form' };
            }
            if (method === 'DSH.recordStop') return { stopped: true };
            return {};
          }
        }
      }
    };
    const extLane = {
      findTab: async () => ext012Tab,
      onCdpEvent: (_tab, fn) => { extListeners.add(fn); return () => extListeners.delete(fn); },
      setRecordingActive: () => {},
      registerRecordingCleanup: () => () => {}
    };
    const recStart = await recorder.start({ lane: extLane, browserTab: 't2', name: 'ERP Fill' });
    assert.equal(recStart.recording, true);
    assert.equal(recStart.browserSource, 'extension');
    for (const fn of extListeners) {
      fn({
        method: 'DSH.recordingEvent',
        params: {
          recordingId: recIdSeen,
          targetId: 'tgt-2',
          event: { kind: 'set_value', selector: '#note', inputType: 'text', sensitive: false, labelHint: 'Note' }
        }
      });
    }
    const { draft } = await recorder.stop({ browserTab: 't2' });
    assert.equal(draft.steps.length, 1);
    assert.equal(draft.steps[0].type, 'set_value');
    assert.equal(draft.expectedOrigin, 'https://erp.example.test');
    await writeDraft(draft, env);
    const savedZeroRisk = await saveDraftAsWorkflow({ draftId: draft.draftId, name: 'ZeroRiskPersonalFlow' }, env);
    const savedDef = await getCase('ZeroRiskPersonalFlow', env);
    assert.equal(savedDef.hasRiskySteps, false, 'Workflow has zero risky steps');

    // 5c. Independent personal-browser replay confirmation gate (P0 hardened):
    // Even with ZERO risky steps, personal extension tab MUST require explicit signed approval
    // binding allowedOrigin, tabOrigin, tabGeneration, documentVersion, browserKey, connectionId, digest.
    await writeFile(
      userTabsFile,
      JSON.stringify({
        tabs: {
          t2: {
            requiresApproval: false,
            approved: true,
            source: 'extension',
            browserKey: 'b2',
            connectionId: '2',
            tabGeneration: 'tgt-2',
            documentVersion: 3,
            workflowRecording: true,
            workflowReplay: true,
            origin: 'https://erp.example.test',
            label: 'Expense Form (https://erp.example.test/form)'
          },
          tmissing: {
            requiresApproval: false,
            approved: true,
            source: 'extension',
            browserKey: 'b2',
            connectionId: '',
            tabGeneration: '',
            origin: ''
          }
        }
      })
    );

    // P0: Missing metadata fails closed at policy check!
    const missingMetaPrep = prepareApprovalCheck('windows_computer_use_batch', { browserTab: 'tmissing', testCase: { operation: 'run', name: 'ZeroRiskPersonalFlow' } }, env, 'zh');
    assert.equal(missingMetaPrep.decision.kind, 'deny', 'Missing tab identity/origin must fail closed');

    // P0: Cross-site workflow (2 distinct origins) fails closed for personal browser replay!
    const crossSiteDraft = createDraftObject({
      draftId: 'draft-cross-site-001',
      expectedOrigin: 'https://erp.example.test',
      expectedRoute: 'https://erp.example.test/start',
      steps: [
        { type: 'navigate', urlTemplate: 'https://erp.example.test/start', origin: 'https://erp.example.test' },
        { type: 'navigate', urlTemplate: 'https://bank.example.test/transfer', origin: 'https://bank.example.test' }
      ]
    });
    await writeDraft(crossSiteDraft, env);
    await saveDraftAsWorkflow({ draftId: crossSiteDraft.draftId, name: 'CrossSiteFlow' }, env);
    const crossPrep = prepareApprovalCheck('windows_computer_use_batch', { browserTab: 't2', testCase: { operation: 'run', name: 'CrossSiteFlow' } }, env, 'zh');
    assert.equal(crossPrep.decision.kind, 'deny', 'Multi-origin workflow must fail closed in personal browser replay');

    const runArgs = { browserTab: 't2', testCase: { operation: 'run', name: 'ZeroRiskPersonalFlow' } };
    const prep = prepareApprovalCheck('windows_computer_use_batch', runArgs, env, 'zh');
    assert.equal(prep.decision.kind, 'ask', 'Zero-risk workflow on personal extension tab MUST still ask');
    assert.equal(prep.isWorkflowGate, true, 'Personal replay gate must set isWorkflowGate=true (never skipped by full-access preset)');
    assert.match(prep.decision.displayReason, /你本人的浏览器/);
    assert.equal(prep.reqs.workflowRunEntries.length, 1);
    assert.equal(prep.reqs.workflowRunEntries[0].personalReplay, true);
    assert.equal(prep.reqs.workflowRunEntries[0].connectionId, '2');
    assert.equal(prep.reqs.workflowRunEntries[0].tabGeneration, 'tgt-2');
    assert.equal(prep.reqs.workflowRunEntries[0].documentVersion, 3);
    assert.equal(prep.reqs.workflowRunEntries[0].allowedOrigin, 'https://erp.example.test');

    // Plain policyApproved=true without personalReplay signed grant MUST be rejected!
    assert.throws(
      () => assertOperation('windows_computer_use_batch', runArgs, { env, approved: true }),
      /WCU_APPROVAL_REQUIRED/
    );

    // Mint valid one-time grant bound to tab t2 / browser b2 / connectionId 2 / tabGeneration tgt-2 / documentVersion 3 / digest.
    const token = mintGrant('windows_computer_use_batch', runArgs, secret, Date.now(), { env, reqs: prep.reqs });
    const consumed = consumeGrantSnapshot(token, 'windows_computer_use_batch', runArgs, secret, new Map(), Date.now(), undefined, { env });
    assert.equal(consumed.ok, true);
    assert.ok(consumed.grants.personalWorkflowRuns.has('ZeroRiskPersonalFlow'));

    // Live executeBrowserWorkflow succeeds via constrained static DSH.workflow* dispatch!
    const staticCalls = [];
    let liveExtDocVersion = 3;
    let dispatchMismatch = false;
    let genericToolCalled = false;
    const replayLane = {
      send: async (_tab, method, params) => {
        staticCalls.push({ method, params });
        if (method === 'DSH.workflowTabState') return { url: 'https://erp.example.test/form', origin: 'https://erp.example.test', documentVersion: liveExtDocVersion };
        if (method === 'DSH.workflowResolveSelector') return { status: 'found', backendNodeId: 501, documentVersion: liveExtDocVersion };
        if (method === 'DSH.workflowInspectInput') return { sensitive: false, documentVersion: liveExtDocVersion };
        if (method === 'DSH.workflowSetValue') {
          if (dispatchMismatch || params.expectedDocVersion !== liveExtDocVersion) {
            return { ok: false, reason: 'document_changed', documentVersion: liveExtDocVersion + 1 };
          }
          assert.equal(params.expectedOrigin, 'https://erp.example.test');
          return { ok: true, documentVersion: liveExtDocVersion };
        }
        throw new Error('Unexpected CDP method on extension replay: ' + method);
      },
      idFor: (t, node) => `${t.key}:${node}`
    };
    const wfOk = await executeBrowserWorkflow(
      { operation: 'run', name: 'ZeroRiskPersonalFlow' },
      savedDef,
      {
        lane: replayLane,
        tab: ext012Tab,
        state: async () => ({ closed: false, dialog: false, url: 'https://erp.example.test/form' }),
        call: async () => { genericToolCalled = true; return { ok: true }; },
        allowed: () => true,
        deadline: Date.now() + 10000,
        check: () => {},
        env,
        policyApproved: true,
        approvalGrants: consumed.grants,
        resolvedValues: { field_1: 'Lunch receipt' }
      }
    );
    assert.equal(wfOk.ok, true);
    assert.equal(genericToolCalled, false, 'Personal extension replay must dispatch through constrained DSH.workflowSetValue, not generic set_value');
    assert.deepEqual(
      staticCalls.map((c) => c.method),
      ['DSH.workflowTabState', 'DSH.workflowResolveSelector', 'DSH.workflowInspectInput', 'DSH.workflowSetValue']
    );

    // P0: Same-URL document reload while waiting for approval (documentVersion 3 -> 4) halts with ZERO writes!
    liveExtDocVersion = 4;
    staticCalls.length = 0;
    const wfDocSwappedAtStart = await executeBrowserWorkflow(
      { operation: 'run', name: 'ZeroRiskPersonalFlow' },
      savedDef,
      {
        lane: replayLane,
        tab: ext012Tab,
        state: async () => ({ closed: false, dialog: false, url: 'https://erp.example.test/form' }),
        call: async () => { throw new Error('Must not execute any generic call'); },
        allowed: () => true,
        deadline: Date.now() + 10000,
        check: () => {},
        env,
        policyApproved: true,
        approvalGrants: consumed.grants,
        resolvedValues: { field_1: 'Lunch receipt' }
      }
    );
    assert.equal(wfDocSwappedAtStart.ok, false);
    assert.equal(wfDocSwappedAtStart.reason, 'WORKFLOW_PAGE_DRIFT');
    assert.equal(staticCalls.some((c) => c.method === 'DSH.workflowSetValue'), false, 'Zero writes when doc changed during approval wait');

    // P0: Same-URL document swap right before final dispatch halts with WORKFLOW_PAGE_DRIFT!
    liveExtDocVersion = 3;
    dispatchMismatch = true;
    const wfDispatchDrift = await executeBrowserWorkflow(
      { operation: 'run', name: 'ZeroRiskPersonalFlow' },
      savedDef,
      {
        lane: replayLane,
        tab: ext012Tab,
        state: async () => ({ closed: false, dialog: false, url: 'https://erp.example.test/form' }),
        call: async () => { throw new Error('Must not execute any generic call'); },
        allowed: () => true,
        deadline: Date.now() + 10000,
        check: () => {},
        env,
        policyApproved: true,
        approvalGrants: consumed.grants,
        resolvedValues: { field_1: 'Lunch receipt' }
      }
    );
    assert.equal(wfDispatchDrift.ok, false);
    assert.equal(wfDispatchDrift.reason, 'WORKFLOW_PAGE_DRIFT');
    dispatchMismatch = false;

    // P0: Changed tabGeneration (different targetId) must fail closed even with same tab key!
    const swappedTabGen = { ...ext012Tab, targetId: 'tgt-999' };
    await assert.rejects(
      executeBrowserWorkflow(
        { operation: 'run', name: 'ZeroRiskPersonalFlow' },
        savedDef,
        {
          lane: replayLane,
          tab: swappedTabGen,
          state: async () => ({ closed: false, dialog: false, url: 'https://erp.example.test/form' }),
          call: async () => ({ ok: true }),
          allowed: () => true,
          deadline: Date.now() + 10000,
          check: () => {},
          env,
          policyApproved: true,
          approvalGrants: consumed.grants,
          resolvedValues: { field_1: 'Lunch receipt' }
        }
      ),
      /WCU_APPROVAL_REQUIRED/
    );

    // Reconnection (changed connectionId) must fail closed even with the old grant!
    const reconnectedTab = { ...ext012Tab, browser: { ...ext012Tab.browser, connectionId: '3' } };
    await assert.rejects(
      executeBrowserWorkflow(
        { operation: 'run', name: 'ZeroRiskPersonalFlow' },
        savedDef,
        {
          lane: replayLane,
          tab: reconnectedTab,
          state: async () => ({ closed: false, dialog: false, url: 'https://erp.example.test/form' }),
          call: async () => ({ ok: true }),
          allowed: () => true,
          deadline: Date.now() + 10000,
          check: () => {},
          env,
          policyApproved: true,
          approvalGrants: consumed.grants,
          resolvedValues: { field_1: 'Lunch receipt' }
        }
      ),
      /WCU_APPROVAL_REQUIRED/
    );

    // Old 0.1.1 extension (workflowReplay: false) must fail cleanly with WORKFLOW_EXTENSION_UPDATE_REQUIRED!
    await assert.rejects(
      executeBrowserWorkflow(
        { operation: 'run', name: 'ZeroRiskPersonalFlow' },
        savedDef,
        {
          lane: replayLane,
          tab: oldExtTab,
          state: async () => ({ closed: false, dialog: false, url: 'https://erp.example.test/form' }),
          call: async () => ({ ok: true }),
          allowed: () => true,
          deadline: Date.now() + 10000,
          check: () => {},
          env,
          policyApproved: true,
          approvalGrants: consumed.grants,
          resolvedValues: { field_1: 'Lunch receipt' }
        }
      ),
      /WORKFLOW_EXTENSION_UPDATE_REQUIRED/
    );

    report.personalReplayGateAndHostFlow = true;
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 6. Round-2 P0: Target-bound click (viewport clip, hit-test, occlusion,
//    frame check, risk re-check, per-click double-click check) & bound Enter
// ---------------------------------------------------------------------------
{
  const h = await createExtensionHarness();
  await assert.rejects(h.rpc('Target.attachToTarget', { targetId: 'target-101' }), /TAB_APPROVAL_REQUIRED/);
  const tabStatus = await h.popupSend({ type: 'tab-access-status' });
  await h.popupSend({ type: 'tab-access-allow', requestId: tabStatus.requestId });
  const { sessionId } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' });
  const tabState = await h.rpc('DSH.workflowTabState', {}, sessionId);
  const dv = tabState.documentVersion;
  const origin = 'https://erp.example.test';

  // 6a. Occluded target -> target_covered + ZERO Input.dispatchMouseEvent!
  const beforeOccl = h.debuggerCalls.length;
  h.setSendCommandHook(async (_d, method) => {
    if (method === 'DOM.getNodeForLocation') return { backendNodeId: 999, frameId: 'main-frame-1' };
    return undefined;
  });
  const occl = await h.rpc('DSH.workflowClick', { backendNodeId: 777, expectedDocVersion: dv, expectedOrigin: origin, clickCount: 1, allowRisky: false }, sessionId);
  assert.equal(occl.ok, false);
  assert.equal(occl.reason, 'target_covered');
  assert.equal(h.debuggerCalls.slice(beforeOccl).filter((c) => c.method === 'Input.dispatchMouseEvent').length, 0, 'Occluded click must dispatch ZERO mouse events');

  // 6b. Off-viewport quad -> target_not_visible + ZERO mouse writes!
  const beforeOff = h.debuggerCalls.length;
  h.setSendCommandHook(async (_d, method) => {
    if (method === 'DOM.getContentQuads') return { quads: [[-100, -100, -10, -100, -10, -10, -100, -10]] };
    return undefined;
  });
  const offView = await h.rpc('DSH.workflowClick', { backendNodeId: 777, expectedDocVersion: dv, expectedOrigin: origin, clickCount: 1, allowRisky: false }, sessionId);
  assert.equal(offView.ok, false);
  assert.equal(offView.reason, 'target_not_visible');
  assert.equal(h.debuggerCalls.slice(beforeOff).filter((c) => c.method === 'Input.dispatchMouseEvent').length, 0);

  // 6c. Cross-frame target -> frame_mismatch + ZERO mouse writes!
  const beforeFrame = h.debuggerCalls.length;
  h.setSendCommandHook(async (_d, method) => {
    if (method === 'DOM.describeNode') return { node: { nodeType: 1, nodeName: 'BUTTON', backendNodeId: 777, frameId: 'child-iframe-9', attributes: [] } };
    return undefined;
  });
  const crossFrame = await h.rpc('DSH.workflowClick', { backendNodeId: 777, expectedDocVersion: dv, expectedOrigin: origin, clickCount: 1, allowRisky: false }, sessionId);
  assert.equal(crossFrame.ok, false);
  assert.equal(crossFrame.reason, 'frame_mismatch');
  assert.equal(h.debuggerCalls.slice(beforeFrame).filter((c) => c.method === 'Input.dispatchMouseEvent').length, 0);

  // 6d. Hover overlay appears AFTER mouseMoved -> mousePressed/Released NEVER dispatched!
  let movedSeen = false;
  const beforeHover = h.debuggerCalls.length;
  h.setSendCommandHook(async (_d, method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseMoved') {
      movedSeen = true;
      return {};
    }
    if (method === 'DOM.getNodeForLocation' && movedSeen) {
      return { backendNodeId: 888, frameId: 'main-frame-1' };
    }
    return undefined;
  });
  const hoverBlocked = await h.rpc('DSH.workflowClick', { backendNodeId: 777, expectedDocVersion: dv, expectedOrigin: origin, clickCount: 1, allowRisky: false }, sessionId);
  assert.equal(hoverBlocked.ok, false);
  assert.equal(hoverBlocked.reason, 'target_covered');
  const pressedAfterHover = h.debuggerCalls.slice(beforeHover).filter((c) => c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mousePressed');
  assert.equal(pressedAfterHover.length, 0, 'Hover-triggered overlay must block mousePressed');

  // 6e. Unapproved risky element (allowRisky: false) rejected with ZERO clicks; approved (allowRisky: true) succeeds!
  h.setSendCommandHook(null);
  h.setInspectRisky(true);
  const beforeRisk = h.debuggerCalls.length;
  const riskyDenied = await h.rpc('DSH.workflowClick', { backendNodeId: 777, expectedDocVersion: dv, expectedOrigin: origin, clickCount: 1, allowRisky: false }, sessionId);
  assert.equal(riskyDenied.ok, false);
  assert.equal(riskyDenied.reason, 'unapproved_risky_click');
  assert.equal(h.debuggerCalls.slice(beforeRisk).filter((c) => c.method === 'Input.dispatchMouseEvent').length, 0);
  const riskyAllowed = await h.rpc('DSH.workflowClick', { backendNodeId: 777, expectedDocVersion: dv, expectedOrigin: origin, clickCount: 1, allowRisky: true }, sessionId);
  assert.equal(riskyAllowed.ok, true);
  h.setInspectRisky(false);

  // 6f. Double-click: document changes after 1st click -> 2nd click MUST be aborted!
  let presses = 0;
  h.setSendCommandHook(async (_d, method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased' && params?.clickCount === 1) {
      h.fireDebuggerEvent({ tabId: 101 }, 'Page.frameNavigated', { frame: { id: 'main-frame-1', url: 'https://erp.example.test/home' } });
      return {};
    }
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed') {
      presses++;
      return {};
    }
    return undefined;
  });
  const dblAbort = await h.rpc('DSH.workflowClick', { backendNodeId: 777, expectedDocVersion: dv, expectedOrigin: origin, clickCount: 2, allowRisky: false }, sessionId);
  assert.equal(dblAbort.ok, false);
  assert.equal(dblAbort.reason, 'document_changed');
  assert.equal(presses, 1, 'Second click of double-click must be aborted when document changes mid-sequence');
  h.setSendCommandHook(null);

  // 6g. DSH.workflowKeypress: child-frame focus, focus mismatch, and unapproved risky focus ALL emit ZERO key events!
  const dv2 = (await h.rpc('DSH.workflowTabState', {}, sessionId)).documentVersion;
  const beforeKeyChecks = h.debuggerCalls.length;
  h.setSendCommandHook(async (_d, method, params) => {
    if (method === 'Runtime.callFunctionOn' && params.functionDeclaration === h.ctx.dshPageOperations.workflowInspectFocused) {
      return { result: { value: { ok: false, reason: 'child_frame_focus' } } };
    }
    return undefined;
  });
  const childFocusRes = await h.rpc('DSH.workflowKeypress', { expectedDocVersion: dv2, expectedOrigin: origin, key: 'Enter', expectedBackendNodeId: 777, allowRisky: true }, sessionId);
  assert.equal(childFocusRes.ok, false);
  assert.equal(childFocusRes.reason, 'child_frame_focus');

  h.setSendCommandHook(async (_d, method, params) => {
    if (method === 'Runtime.callFunctionOn' && params.functionDeclaration === h.ctx.dshPageOperations.workflowResolveFocused) {
      return { result: { objectId: 'obj-other-999' } };
    }
    return undefined;
  });
  const focusMismatchRes = await h.rpc('DSH.workflowKeypress', { expectedDocVersion: dv2, expectedOrigin: origin, key: 'Enter', expectedBackendNodeId: 777, allowRisky: true }, sessionId);
  assert.equal(focusMismatchRes.ok, false);
  assert.equal(focusMismatchRes.reason, 'focus_mismatch');

  h.setSendCommandHook(async (_d, method, params) => {
    if (method === 'Runtime.callFunctionOn' && params.functionDeclaration === h.ctx.dshPageOperations.workflowInspectFocused) {
      return { result: { value: { ok: true, tag: 'button', inForm: true, risky: true } } };
    }
    return undefined;
  });
  const riskyFocusRes = await h.rpc('DSH.workflowKeypress', { expectedDocVersion: dv2, expectedOrigin: origin, key: 'Enter', expectedBackendNodeId: 777, allowRisky: false }, sessionId);
  assert.equal(riskyFocusRes.ok, false);
  assert.equal(riskyFocusRes.reason, 'unapproved_risky_focus');
  assert.equal(h.debuggerCalls.slice(beforeKeyChecks).filter((c) => c.method === 'Input.dispatchKeyEvent').length, 0, 'Unverified/mismatched/child-frame/unapproved Enter must dispatch ZERO key events');
  h.setSendCommandHook(null);

  report.r2P0TargetBoundClickAndEnter = true;
}

// ---------------------------------------------------------------------------
// 7. Round-2 P1-1: Mandatory approval documentVersion, constrained
//    DSH.workflowNavigate, and plain selector wait_for preserving doc lock
// ---------------------------------------------------------------------------
{
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'wcu-r2-p1-1-'));
  const casesDir = path.join(tmpDir, 'cases');
  const userTabsFile = path.join(tmpDir, 'user-tabs.json');
  const secret = 'r2-p1-1-secret-0123456789abcdef';
  const env = { ...process.env, WCU_TEST_CASE_DIR: casesDir, WCU_USER_TABS_FILE: userTabsFile, WCU_APPROVAL_SECRET: secret };
  try {
    const navWaitDraft = createDraftObject({
      draftId: 'draft-r2-nav-wait',
      expectedOrigin: 'https://erp.example.test',
      expectedRoute: 'https://erp.example.test/start',
      steps: [
        { type: 'navigate', urlTemplate: 'https://erp.example.test/next', origin: 'https://erp.example.test' },
        { type: 'wait_for', selector: '#ready', timeoutMs: 400 },
        { type: 'click', selector: '#go', textHint: 'Go' }
      ]
    });
    await writeDraft(navWaitDraft, env);
    await saveDraftAsWorkflow({ draftId: navWaitDraft.draftId, name: 'NavWaitFlow' }, env);
    const navWaitDef = await getCase('NavWaitFlow', env);

    // 7a. Missing documentVersion in user-tabs.json MUST deny approval issuance & assertOperation!
    await writeFile(userTabsFile, JSON.stringify({
      tabs: {
        tnodoc: {
          requiresApproval: false, approved: true, source: 'extension',
          browserKey: 'b2', connectionId: 'c2', tabGeneration: 'tgt-no-doc',
          workflowRecording: true, workflowReplay: true,
          origin: 'https://erp.example.test', label: 'NoDoc'
        },
        tgood: {
          requiresApproval: false, approved: true, source: 'extension',
          browserKey: 'b2', connectionId: 'c2', tabGeneration: 'tgt-good',
          documentVersion: 5,
          workflowRecording: true, workflowReplay: true,
          origin: 'https://erp.example.test', label: 'Good'
        }
      }
    }));
    const noDocPrep = prepareApprovalCheck('windows_computer_use_batch', { browserTab: 'tnodoc', testCase: { operation: 'run', name: 'NavWaitFlow' } }, env, 'zh');
    assert.equal(noDocPrep.decision.kind, 'deny', 'Missing documentVersion must fail closed at policy check');
    assert.throws(
      () => assertOperation('windows_computer_use_batch', { browserTab: 'tnodoc', testCase: { operation: 'run', name: 'NavWaitFlow' } }, { env, approved: true }),
      /WCU_POLICY_DENIED/
    );

    // 7b. Missing documentVersion on forged grant object MUST be rejected by executeBrowserWorkflow!
    const goodArgs = { browserTab: 'tgood', testCase: { operation: 'run', name: 'NavWaitFlow' } };
    const goodPrep = prepareApprovalCheck('windows_computer_use_batch', goodArgs, env, 'zh');
    assert.equal(goodPrep.decision.kind, 'ask');
    assert.equal(goodPrep.reqs.workflowRunEntries[0].documentVersion, 5);
    const goodTok = mintGrant('windows_computer_use_batch', goodArgs, secret, Date.now(), { env, reqs: goodPrep.reqs });
    const goodGrant = consumeGrantSnapshot(goodTok, 'windows_computer_use_batch', goodArgs, secret, new Map(), Date.now(), undefined, { env }).grants;

    const extTab = {
      key: 'tgood', targetId: 'tgt-good', url: 'https://erp.example.test/start', title: 'Start', closed: false,
      browser: { source: 'extension', key: 'b2', connectionId: 'c2', status: 'connected', workflowRecording: true, workflowReplay: true, cdp: { closed: false } }
    };
    const grantWithoutDoc = {
      ...goodGrant,
      workflowRunEntries: goodGrant.workflowRunEntries.map(({ documentVersion: _drop, ...rest }) => rest)
    };
    await assert.rejects(
      executeBrowserWorkflow({ operation: 'run', name: 'NavWaitFlow' }, navWaitDef, {
        lane: { send: async () => ({ url: extTab.url, origin: 'https://erp.example.test', documentVersion: 5 }) },
        tab: extTab,
        state: async () => ({ closed: false, dialog: false, url: extTab.url }),
        call: async () => { throw new Error('Must not call generic tool'); },
        allowed: () => true, deadline: Date.now() + 10000, check: () => {}, env, policyApproved: true, approvalGrants: grantWithoutDoc
      }),
      /WCU_APPROVAL_REQUIRED/
    );

    // 7c. Legal same-origin navigate uses constrained DSH.workflowNavigate (NOT generic set_value :address),
    //     advances activeDocVersion (5 -> 6), and completes selector wait_for + click on doc 6!
    let liveUrl = 'https://erp.example.test/start';
    let liveDoc = 5;
    let reloadDuringWait = false;
    const seenMethods = [];
    const navLane = {
      send: async (_tab, method, params) => {
        seenMethods.push(method);
        if (method === 'DSH.workflowTabState') return { url: liveUrl, origin: 'https://erp.example.test', documentVersion: liveDoc };
        if (method === 'DSH.workflowNavigate') {
          assert.equal(params.expectedDocVersion, 5);
          assert.equal(params.expectedCurrentOrigin, 'https://erp.example.test');
          assert.equal(params.expectedTargetOrigin, 'https://erp.example.test');
          assert.equal(params.url, 'https://erp.example.test/next');
          liveUrl = params.url;
          liveDoc = 6;
          return { ok: true, loaderId: 'ld-6', documentVersion: 6 };
        }
        if (method === 'DSH.workflowResolveSelector') {
          if (reloadDuringWait && params.selector === '#ready') {
            liveDoc = 7; // Unexpected same-URL reload during plain selector wait!
          }
          return { status: 'found', backendNodeId: 601, documentVersion: liveDoc };
        }
        if (method === 'DSH.workflowInspectClick') return { risky: false, documentVersion: liveDoc };
        if (method === 'DSH.workflowClick') {
          assert.equal(params.expectedDocVersion, 6);
          return { ok: true, documentVersion: liveDoc };
        }
        throw new Error('Unexpected method: ' + method);
      }
    };
    const navOk = await executeBrowserWorkflow({ operation: 'run', name: 'NavWaitFlow' }, navWaitDef, {
      lane: navLane, tab: extTab,
      state: async () => ({ closed: false, dialog: false, url: liveUrl }),
      call: async () => { throw new Error('Must never fall back to generic set_value :address'); },
      allowed: () => true, deadline: Date.now() + 10000, check: () => {}, env, policyApproved: true, approvalGrants: goodGrant
    });
    assert.equal(navOk.ok, true);
    assert.ok(seenMethods.includes('DSH.workflowNavigate'));

    // 7d. Unexpected same-URL reload during plain selector wait_for MUST NOT refresh activeDocVersion!
    liveUrl = 'https://erp.example.test/start';
    liveDoc = 5;
    reloadDuringWait = true;
    seenMethods.length = 0;
    const waitDrift = await executeBrowserWorkflow({ operation: 'run', name: 'NavWaitFlow' }, navWaitDef, {
      lane: navLane, tab: extTab,
      state: async () => ({ closed: false, dialog: false, url: liveUrl }),
      call: async () => { throw new Error('Must never call generic tool'); },
      allowed: () => true, deadline: Date.now() + 10000, check: () => {}, env, policyApproved: true, approvalGrants: goodGrant
    });
    assert.equal(waitDrift.ok, false);
    assert.equal(waitDrift.reason, 'WORKFLOW_PAGE_DRIFT');
    assert.equal(seenMethods.includes('DSH.workflowClick'), false, 'Unexpected reload during plain selector wait must block subsequent click');

    report.r2P1DocVersionAndConstrainedNav = true;
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 8. Round-2 P1-2: Real control-type setValue semantics, CDP exceptionDetails,
//    readonly/disabled/contenteditable/select/textarea, and zero value echo
// ---------------------------------------------------------------------------
{
  const pageOpsSrc = await readExt('page-operations.js');
  const domCtx = vm.createContext({
    Event: class Event { constructor(type, init) { this.type = type; this.bubbles = Boolean(init?.bubbles); } },
    HTMLInputElement: class HTMLInputElement {
      get value() { return this._val ?? ''; }
      set value(v) { this._val = String(v); }
    },
    HTMLTextAreaElement: class HTMLTextAreaElement {
      get value() { return this._val ?? ''; }
      set value(v) { this._val = String(v); }
    },
    HTMLSelectElement: class HTMLSelectElement {
      get selectedOptions() { return this.options.filter(o => o.selected); }
      set selectedIndex(index) { this.options.forEach((o, i) => { o.selected = i === index; }); }
      get value() { return this.selectedOptions[0]?.value ?? ''; }
      set value(v) { this.selectedIndex = this.options.findIndex(o => o.value === v); }
    }
  });
  domCtx.globalThis = domCtx;
  vm.runInContext(pageOpsSrc, domCtx);
  const runSetValue = vm.runInContext(`(${domCtx.dshPageOperations.workflowSetValue})`, domCtx);

  const mkEl = (Base, props) => {
    const el = new Base();
    const events = [];
    Object.assign(el, {
      nodeType: 1,
      isConnected: true,
      readOnly: false,
      disabled: false,
      attrs: {},
      getAttribute(k) { return this.attrs[k] ?? null; },
      matches(sel) { return sel === ':disabled' && this.disabled === true; },
      closest() { return null; },
      dispatchEvent(ev) { events.push(ev.type); },
      events
    }, props);
    return el;
  };

  // Textarea succeeds with HTMLTextAreaElement setter!
  const ta = mkEl(domCtx.HTMLTextAreaElement, { tagName: 'TEXTAREA' });
  const taRes = { ...runSetValue.call(ta, 'Expense notes') };
  assert.deepEqual(taRes, { ok: true });
  assert.equal(ta.value, 'Expense notes');
  assert.deepEqual(ta.events, ['input', 'change']);
  assert.equal(JSON.stringify(taRes).includes('Expense notes'), false);

  // Readonly input fails cleanly with control_readonly!
  const roInput = mkEl(domCtx.HTMLInputElement, { tagName: 'INPUT', type: 'text', readOnly: true });
  const roRes = { ...runSetValue.call(roInput, 'blocked') };
  assert.deepEqual(roRes, { ok: false, reason: 'control_readonly' });
  assert.equal(roInput.value, '');

  // Select matches valid option, rejects missing/disabled options!
  const selEl = mkEl(domCtx.HTMLSelectElement, {
    tagName: 'SELECT',
    multiple: false,
    options: [
      { value: 'usd', text: 'US Dollar', disabled: false },
      { value: 'eur', text: 'Euro', disabled: true }
    ]
  });
  assert.deepEqual({ ...runSetValue.call(selEl, 'US Dollar') }, { ok: true });
  assert.equal(selEl.value, 'usd');
  assert.deepEqual({ ...runSetValue.call(selEl, 'Euro') }, { ok: false, reason: 'option_disabled' });
  assert.deepEqual({ ...runSetValue.call(selEl, 'JPY') }, { ok: false, reason: 'option_not_found' });

  // contenteditable stops cleanly at unsupported_control (manual barrier)!
  const ceEl = {
    nodeType: 1, tagName: 'DIV', isConnected: true, isContentEditable: true,
    getAttribute: () => null, matches: () => false, closest: () => null
  };
  assert.deepEqual({ ...runSetValue.call(ceEl, 'Rich text') }, { ok: false, reason: 'unsupported_control' });

  // Protocol-level probe: CDP exceptionDetails MUST return ok:false (never ok:true)!
  const h = await createExtensionHarness();
  await assert.rejects(h.rpc('Target.attachToTarget', { targetId: 'target-101' }), /TAB_APPROVAL_REQUIRED/);
  const ts = await h.popupSend({ type: 'tab-access-status' });
  await h.popupSend({ type: 'tab-access-allow', requestId: ts.requestId });
  const { sessionId } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' });
  const dv = (await h.rpc('DSH.workflowTabState', {}, sessionId)).documentVersion;
  h.setSendCommandHook(async (_d, method, params) => {
    if (method === 'Runtime.callFunctionOn' && params.functionDeclaration === h.ctx.dshPageOperations.workflowSetValue) {
      return { exceptionDetails: { text: 'TypeError: Illegal invocation' } };
    }
    return undefined;
  });
  const excRes = await h.rpc('DSH.workflowSetValue', { backendNodeId: 777, expectedDocVersion: dv, expectedOrigin: 'https://erp.example.test', value: 'SecretNote123' }, sessionId);
  assert.equal(excRes.ok, false, 'CDP exceptionDetails must never report ok:true');
  assert.equal(excRes.reason, 'set_value_exception');
  assert.equal(JSON.stringify(excRes).includes('SecretNote123'), false);
  h.setSendCommandHook(null);

  // Downstream executeBrowserWorkflow maps CDP exception to WORKFLOW_SET_VALUE_FAILED and unsupported/readonly to WORKFLOW_MANUAL_BARRIER with completed=0!
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'wcu-r2-setval-'));
  const casesDir = path.join(tmpDir, 'cases');
  const userTabsFile = path.join(tmpDir, 'user-tabs.json');
  const secret = 'r2-setval-secret-0123456789abcdef';
  const env = { ...process.env, WCU_TEST_CASE_DIR: casesDir, WCU_USER_TABS_FILE: userTabsFile, WCU_APPROVAL_SECRET: secret };
  try {
    const draft = createDraftObject({
      draftId: 'draft-r2-sv',
      expectedOrigin: 'https://erp.example.test',
      expectedRoute: 'https://erp.example.test/form',
      steps: [{ type: 'set_value', selector: '#bio', inputKey: 'field_1', inputType: 'textarea', sensitive: false, required: true }]
    });
    await writeDraft(draft, env);
    await saveDraftAsWorkflow({ draftId: draft.draftId, name: 'SetValFlow' }, env);
    const def = await getCase('SetValFlow', env);
    await writeFile(userTabsFile, JSON.stringify({
      tabs: { tsv: { requiresApproval: false, approved: true, source: 'extension', browserKey: 'b2', connectionId: 'c2', tabGeneration: 'tgt-sv', documentVersion: 2, workflowRecording: true, workflowReplay: true, origin: 'https://erp.example.test', label: 'SV' } }
    }));
    const runArgs = { browserTab: 'tsv', testCase: { operation: 'run', name: 'SetValFlow' } };
    const prep = prepareApprovalCheck('windows_computer_use_batch', runArgs, env, 'zh');
    const tok = mintGrant('windows_computer_use_batch', runArgs, secret, Date.now(), { env, reqs: prep.reqs });
    const grants = consumeGrantSnapshot(tok, 'windows_computer_use_batch', runArgs, secret, new Map(), Date.now(), undefined, { env }).grants;
    const extTab = { key: 'tsv', targetId: 'tgt-sv', url: 'https://erp.example.test/form', closed: false, browser: { source: 'extension', key: 'b2', connectionId: 'c2', status: 'connected', workflowRecording: true, workflowReplay: true, cdp: { closed: false } } };

    for (const [extReason, expectedReason] of [['set_value_exception', 'WORKFLOW_SET_VALUE_FAILED'], ['control_readonly', 'WORKFLOW_MANUAL_BARRIER'], ['unsupported_control', 'WORKFLOW_MANUAL_BARRIER'], ['option_ambiguous', 'WORKFLOW_MANUAL_BARRIER']]) {
      const res = await executeBrowserWorkflow({ operation: 'run', name: 'SetValFlow' }, def, {
        lane: {
          send: async (_t, m) => {
            if (m === 'DSH.workflowTabState') return { url: extTab.url, origin: 'https://erp.example.test', documentVersion: 2 };
            if (m === 'DSH.workflowResolveSelector') return { status: 'found', backendNodeId: 777, documentVersion: 2 };
            if (m === 'DSH.workflowInspectInput') return { sensitive: false, documentVersion: 2 };
            if (m === 'DSH.workflowSetValue') return { ok: false, reason: extReason, documentVersion: 2 };
            throw new Error(m);
          }
        },
        tab: extTab,
        state: async () => ({ closed: false, dialog: false, url: extTab.url }),
        call: async () => { throw new Error('no generic'); },
        allowed: () => true, deadline: Date.now() + 10000, check: () => {}, env, policyApproved: true, approvalGrants: grants,
        resolvedValues: { field_1: 'TopSecretVal' }
      });
      assert.equal(res.ok, false);
      assert.equal(res.completed, 0, `${extReason} must NOT count step as completed`);
      assert.equal(res.reason, expectedReason);
      assert.equal(JSON.stringify(res).includes('TopSecretVal'), false, 'Downstream error must never echo filled value');
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
  report.r2P1SetValueControlSemantics = true;
}

// ---------------------------------------------------------------------------
// 9. Round-2 P1-3: True overlapping startA -> stopA -> startB (and normal
//    attach) while old chrome.debugger.attach is still in flight
// ---------------------------------------------------------------------------
{
  const h = await createExtensionHarness();
  let releaseAttachA;
  let attachCalls = 0;
  let detachCalls = 0;
  h.setAttachHook(async () => {
    attachCalls++;
    if (attachCalls === 1) {
      await new Promise((r) => { releaseAttachA = r; });
    }
  });
  const origDetach = h.ctx.chrome.debugger.detach;
  h.ctx.chrome.debugger.detach = async (target) => {
    detachCalls++;
    return origDetach(target);
  };

  // Start A -> blocks inside slow chrome.debugger.attach
  await assert.rejects(h.rpc('DSH.recordStart', { targetId: 'target-101', recordingId: 'rec-ov-a' }), /RECORD_APPROVAL_REQUIRED/);
  const pA = await h.popupSend({ type: 'record-access-status' });
  await h.popupSend({ type: 'record-access-allow', requestId: pA.requestId });
  const startA = h.rpc('DSH.recordStart', { targetId: 'target-101', recordingId: 'rec-ov-a' });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(attachCalls, 1, 'Start A must be paused inside its slow debugger.attach');

  // Stop A immediately revokes consent synchronously, while attach A is STILL pending!
  const stopA = h.popupSend({ type: 'stop-recording' });
  await new Promise((r) => setTimeout(r, 10));

  // Request Start B WHILE attach A is STILL NOT RELEASED!
  const startBFirst = h.rpc('DSH.recordStart', { targetId: 'target-101', recordingId: 'rec-ov-b' });
  await new Promise((r) => setTimeout(r, 30));
  // Because A's lifecycle is still unresolved, B MUST stay deferred (still only 1 attach call, no popup race yet!).
  assert.equal(attachCalls, 1, 'Start B must wait until old attach+rollback finishes');

  // Release old attach A -> A unwinds and detaches ONLY its own debugger, then B wakes up and asks consent!
  // Attach rejection assertions before releasing A so a fast rejection of B cannot race ahead as unhandled.
  const startARejection = assert.rejects(startA, /canceled|revoked|failed/i);
  const startBRejection = assert.rejects(startBFirst, /RECORD_APPROVAL_REQUIRED/);
  releaseAttachA();
  await startARejection;
  await stopA;
  assert.equal(detachCalls, 1, 'Old canceled attach A must cleanly detach');
  await startBRejection;

  // Approve and run B cleanly -> stays attached and active, never torn down by old A!
  const pB = await h.popupSend({ type: 'record-access-status' });
  await h.popupSend({ type: 'record-access-allow', requestId: pB.requestId });
  const startedB = await h.rpc('DSH.recordStart', { targetId: 'target-101', recordingId: 'rec-ov-b' });
  assert.equal(startedB.recording, true);
  assert.equal(attachCalls, 2);
  assert.equal(detachCalls, 1, 'Old A rollback must never detach B');
  assert.equal(h.attachedTabs.has(101), true);
  await h.rpc('DSH.recordStop', { targetId: 'target-101', recordingId: 'rec-ov-b' });

  // Also verify normal Target.attachToTarget waits for an overlapping slow recording attach+stop!
  let releaseAttachC;
  attachCalls = 0;
  h.setAttachHook(async () => {
    attachCalls++;
    if (attachCalls === 1) {
      await new Promise((r) => { releaseAttachC = r; });
    }
  });
  await assert.rejects(h.rpc('DSH.recordStart', { targetId: 'target-101', recordingId: 'rec-ov-c' }), /RECORD_APPROVAL_REQUIRED/);
  const pC = await h.popupSend({ type: 'record-access-status' });
  await h.popupSend({ type: 'record-access-allow', requestId: pC.requestId });
  const startC = h.rpc('DSH.recordStart', { targetId: 'target-101', recordingId: 'rec-ov-c' });
  await new Promise((r) => setTimeout(r, 25));
  const stopC = h.popupSend({ type: 'stop-recording' });
  await new Promise((r) => setTimeout(r, 10));
  // Grant normal tab access while C's slow attach is STILL pending!
  await assert.rejects(h.rpc('Target.attachToTarget', { targetId: 'target-101' }), /TAB_APPROVAL_REQUIRED/);
  const tabReq = await h.popupSend({ type: 'tab-access-status' });
  assert.equal(tabReq.pending, true);
  await h.popupSend({ type: 'tab-access-allow', requestId: tabReq.requestId });
  const normalAttach = h.rpc('Target.attachToTarget', { targetId: 'target-101' });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(attachCalls, 1, 'Normal attach must wait for old recording attach+rollback to complete');
  const startCRejection = assert.rejects(startC, /canceled|revoked|failed/i);
  releaseAttachC();
  await startCRejection;
  await stopC;
  const attachedNormal = await normalAttach;
  assert.ok(attachedNormal.sessionId);
  assert.equal(h.attachedTabs.has(101), true, 'Normal attach session must survive old recording rollback intact');

  report.r2P1OverlappingLifecycle = true;
}

// ---------------------------------------------------------------------------
// 10. Round-2 P1-5: Selector & fallbackSelectors privacy scrubbing across
//     page recorder AND SW native-pipe boundary
// ---------------------------------------------------------------------------
{
  const pageOpsSrc = await readExt('page-operations.js');
  const ctx = vm.createContext({ globalThis: {} });
  ctx.globalThis = ctx;
  vm.runInContext(pageOpsSrc, ctx);
  const recScript = ctx.dshPageOperations.buildExtensionRecorderScript('https://erp.example.test', 'tok-priv-1');

  const listeners = new Map();
  const emitted = [];
  const formEl = { nodeType: 1, tagName: 'FORM', id: '', classList: [], children: [], parentElement: null, getAttribute: () => null };
  const pwdInput = {
    nodeType: 1, tagName: 'INPUT', id: 'pwd-alice@corp.com', classList: ['token-123456'],
    parentElement: formEl,
    attrs: {
      type: 'password',
      name: 'user_secret_password',
      'aria-label': 'Password for alice@corp.com',
      'data-testid': 'pwd-alice@corp.com'
    },
    getAttribute(k) { return this.attrs[k] ?? null; },
    closest(sel) { return sel === 'form' ? formEl : null; },
    querySelector: () => null
  };
  const normalBtnWithPrivateAttrs = {
    nodeType: 1, tagName: 'BUTTON', id: 'btn-13800138000', classList: ['primary-btn'],
    innerText: 'Continue',
    parentElement: formEl,
    attrs: {
      'aria-label': 'Continue as bob@secret.org',
      name: 'auth_token_999999',
      'data-testid': 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'
    },
    getAttribute(k) { return this.attrs[k] ?? null; },
    closest(sel) { return sel.includes('button') ? normalBtnWithPrivateAttrs : sel === 'form' ? formEl : null; },
    querySelector: () => null
  };
  formEl.children = [pwdInput, normalBtnWithPrivateAttrs];

  const domSandbox = {
    location: { origin: 'https://erp.example.test' },
    window: null,
    document: {
      addEventListener: (type, fn) => listeners.set(type, fn),
      removeEventListener: (type) => listeners.delete(type),
      querySelectorAll: (sel) => {
        if (sel === 'input') return [pwdInput, normalBtnWithPrivateAttrs];
        if (sel === 'form > input') return [pwdInput];
        if (sel === 'button' || sel === 'button.primary-btn') return [normalBtnWithPrivateAttrs, pwdInput];
        if (sel === 'form > button.primary-btn' || sel === 'form > button') return [normalBtnWithPrivateAttrs];
        return [pwdInput];
      },
      querySelector: () => null
    },
    __wcuRecordEvent: (raw) => emitted.push(JSON.parse(raw))
  };
  domSandbox.window = domSandbox;
  domSandbox.window.top = domSandbox;
  domSandbox.globalThis = domSandbox;
  vm.runInNewContext(recScript, domSandbox);

  listeners.get('input')({ isTrusted: true, target: pwdInput });
  listeners.get('click')({ isTrusted: true, target: normalBtnWithPrivateAttrs });
  assert.equal(emitted.length, 2);

  // Inspect ENTIRE emitted payloads (including selector & fallbackSelectors)!
  const emittedJson = JSON.stringify(emitted);
  for (const leak of ['alice@corp.com', 'user_secret_password', 'bob@secret.org', '13800138000', 'auth_token_999999', 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9']) {
    assert.equal(emittedJson.includes(leak), false, `Recorder payload must NEVER include private literal "${leak}" in selectors or metadata`);
  }
  assert.equal(emitted[0].sensitive, true);
  assert.equal(emitted[0].selector, 'form > input', 'Sensitive input must use pure structural selector only');

  // Defense-in-depth at SW native pipe: even if a compromised/tampered content script emits private selectors,
  // SW sanitizeRecordingPayload strips them BEFORE forwarding DSH.recordingEvent across the native pipe!
  const h = await createExtensionHarness();
  await assert.rejects(h.rpc('DSH.recordStart', { targetId: 'target-101', recordingId: 'rec-priv-pipe' }), /RECORD_APPROVAL_REQUIRED/);
  const pPriv = await h.popupSend({ type: 'record-access-status' });
  await h.popupSend({ type: 'record-access-allow', requestId: pPriv.requestId });
  await h.rpc('DSH.recordStart', { targetId: 'target-101', recordingId: 'rec-priv-pipe' });
  const addScriptCall = h.debuggerCalls.findLast((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument');
  const nonce = /"([a-f0-9]{32})"\);$/.exec(addScriptCall.params.source)[1];
  const worldResCalls = h.debuggerCalls.filter((c) => c.method === 'Page.createIsolatedWorld' && c.params.worldName === 'wcu-workflow-record');
  const recCtxId = 10 + worldResCalls.length;
  const beforePipe = h.portSent.length;
  h.fireDebuggerEvent({ tabId: 101 }, 'Runtime.bindingCalled', {
    name: '__wcuRecordEvent',
    executionContextId: recCtxId,
    payload: JSON.stringify({
      kind: 'set_value',
      sensitive: true,
      selector: 'input[aria-label="Password for alice@corp.com"]',
      fallbackSelectors: ['input[name="otp_secret"]', 'form > input:nth-of-type(2)'],
      inputType: 'password',
      token: nonce
    })
  });
  h.fireDebuggerEvent({ tabId: 101 }, 'Runtime.bindingCalled', {
    name: '__wcuRecordEvent',
    executionContextId: recCtxId,
    payload: JSON.stringify({
      kind: 'click',
      sensitive: false,
      selector: 'button[aria-label="Send to bob@secret.org"]',
      fallbackSelectors: ['[data-testid="token-abcdef0123456789"]', 'form > button:nth-of-type(1)'],
      token: nonce
    })
  });
  const pipeMsgs = h.portSent.slice(beforePipe).filter((m) => m.method === 'DSH.recordingEvent');
  assert.equal(pipeMsgs.length, 2);
  const fullPipeJson = JSON.stringify(pipeMsgs);
  for (const leak of ['alice@corp.com', 'otp_secret', 'bob@secret.org', 'abcdef0123456789']) {
    assert.equal(fullPipeJson.includes(leak), false, `Native pipe event must NEVER carry private selector literal "${leak}"`);
  }
  assert.equal(pipeMsgs[0].params.event.selector, 'form > input:nth-of-type(2)', 'SW promotes pure structural fallback for sensitive field');
  assert.equal(pipeMsgs[1].params.event.selector, 'form > button:nth-of-type(1)', 'SW promotes safe fallback when primary selector leaks private data');
  await h.rpc('DSH.recordStop', { targetId: 'target-101', recordingId: 'rec-priv-pipe' });

  report.r2P1SelectorPrivacyScrubbing = true;
}

// ---------------------------------------------------------------------------
// 11. Round-3 Real Chromium CDP Regression: production dshDebugPolicy.command
//     against a real headless Chromium/Chrome/Edge instance & loopback fixture
//     (covers P1.1 same-world Enter + focus rejections, P1.2 pointer-events:none
//     + real DSH indicator overlay pass-through vs blocking overlay rejection,
//     scrolled button hit-test, and real DOM setValue control semantics)
// ---------------------------------------------------------------------------
{
  const browserBin = [
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
  ].filter(Boolean).find((p) => existsSync(p));

  assert.ok(browserBin, 'A real Chrome or Edge binary must be present for real Chromium CDP regression');

  const [pageOpsSrc, debugPolicySrc] = await Promise.all([
    readExt('page-operations.js'),
    readExt('debug-policy.js')
  ]);
  const policyCtx = vm.createContext({ URL, console, setTimeout, clearTimeout });
  policyCtx.globalThis = policyCtx;
  vm.runInContext(pageOpsSrc, policyCtx);
  vm.runInContext(debugPolicySrc, policyCtx);
  const prodPolicy = policyCtx.dshDebugPolicy;

  const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>WCU Real CDP Fixture</title>
<style>
  body { margin: 20px; font-family: sans-serif; }
  button, input, textarea, select, #ce-field { display: block; margin: 12px 0; padding: 8px 14px; font-size: 16px; }
  #pass-overlay { position: fixed; inset: 0; pointer-events: none; background: rgba(0, 128, 255, 0.04); z-index: 100; }
  #block-overlay { position: fixed; inset: 0; pointer-events: auto; background: rgba(255, 0, 0, 0.08); z-index: 200; display: none; }
  #scrolled-btn { margin-top: 1200px; }
</style></head>
<body>
  <div id="pass-overlay"></div>
  <div id="block-overlay"></div>
  <button id="ok-btn" type="button"><span>Continue Step</span></button>
  <button id="pay-btn" type="submit">Pay Now</button>
  <input id="note-input" type="text" placeholder="Note">
  <input id="other-input" type="text" placeholder="Other">
  <textarea id="ta-field"></textarea>
  <select id="sel-field">
    <option value="cny">CNY</option>
    <option value="usd">US Dollar</option>
    <option value="eur" disabled>Euro</option>
  </select>
  <input id="ro-field" type="text" readonly value="locked">
  <div id="ce-field" contenteditable="true">Initial rich text</div>
  <iframe id="sub-frame" srcdoc="<input id='child-in' type='text'>"></iframe>
  <button id="scrolled-btn" type="button">Bottom Action</button>
  <script>
    window.__log = { okClicks: 0, okTrusted: false, blockClicks: 0, scrolledClicks: 0, enterCount: 0, otherEnter: 0, payEnter: 0 };
    document.getElementById('ok-btn').addEventListener('click', (e) => { window.__log.okClicks++; window.__log.okTrusted = e.isTrusted === true; });
    document.getElementById('block-overlay').addEventListener('click', () => { window.__log.blockClicks++; });
    document.getElementById('scrolled-btn').addEventListener('click', () => { window.__log.scrolledClicks++; });
    document.getElementById('note-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') window.__log.enterCount++; });
    document.getElementById('other-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') window.__log.otherEnter++; });
    document.getElementById('pay-btn').addEventListener('keydown', (e) => { if (e.key === 'Enter') window.__log.payEnter++; });
  </script>
</body></html>`;

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const fixtureOrigin = `http://127.0.0.1:${port}`;
  const fixtureUrl = `${fixtureOrigin}/fixture`;

  const profileDir = await mkdtemp(path.join(os.tmpdir(), 'wcu-real-cdp-'));
  const browserProc = spawn(
    browserBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1024,768',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      'about:blank'
    ],
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }
  );

  let ws = null;
  try {
    const wsBrowserUrl = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('Timed out waiting for DevTools listening URL')), 15000);
      browserProc.stderr.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(buf);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      });
      browserProc.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Browser exited early with code ${code}`));
      });
    });

    const debugPort = new URL(wsBrowserUrl).port;
    let pageTarget = null;
    for (let i = 0; i < 60 && !pageTarget; i++) {
      const list = await fetch(`http://127.0.0.1:${debugPort}/json/list`).then((r) => r.json()).catch(() => []);
      pageTarget = list.find((t) => t.type === 'page' && typeof t.url === 'string' && t.url === 'about:blank' && t.webSocketDebuggerUrl);
      if (!pageTarget) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(pageTarget, 'Fixture page target must appear in real Chromium');

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', (e) => reject(e.error || new Error('WebSocket error')), { once: true });
    });

    let cdpId = 0;
    const pending = new Map();
    let liveDocVersion = 1;
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method === 'Page.frameNavigated' && msg.params?.frame && !msg.params.frame.parentId) {
        liveDocVersion++;
      }
    });
    const rawSend = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = ++cdpId;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }, 10000);
        pending.set(id, {
          resolve: (r) => { clearTimeout(timer); resolve(r); },
          reject: (e) => { clearTimeout(timer); reject(e); }
        });
        ws.send(JSON.stringify({ id, method, params }));
      });

    await rawSend('Page.enable');
    await rawSend('DOM.enable');
    await rawSend('Runtime.enable');
    await rawSend('Emulation.setFocusEmulationEnabled', { enabled: true });

    const evalPage = async (expression) => {
      const r = await rawSend('Runtime.evaluate', { expression, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'Page eval error');
      return r.result?.value;
    };
    // Navigate the exact page we attached to, after Chromium has finished startup.
    const navigation = await rawSend('Page.navigate', { url: fixtureUrl });
    assert.ok(!navigation.errorText, navigation.errorText);
    let pageReady = false;
    for (let i = 0; i < 200; i++) {
      const state = await evalPage('({ ready: document.readyState, href: location.href, hasLog: Boolean(window.__log) })').catch(() => null);
      if (state && state.ready === 'complete' && state.hasLog && String(state.href).startsWith(fixtureOrigin)) {
        pageReady = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    const finalState = await evalPage('({ ready: document.readyState, href: location.href, hasLog: Boolean(window.__log) })').catch((e) => ({ error: e.message }));
    assert.equal(pageReady, true, `Fixture page did not become ready on ${fixtureOrigin}: ${JSON.stringify(finalState)}`);

    const policyCmd = (method, params = {}) =>
      prodPolicy.command(method, params, rawSend, () => {}, () => liveDocVersion);

    // Mount the REAL DSH pointer overlay (pointer-events:none host) onto the fixture page!
    const { frameTree } = await rawSend('Page.getFrameTree');
    const mainFrameId = frameTree.frame.id;
    await policyCmd('DSH.indicator', { frameId: mainFrameId, status: 'working', point: { x: 40, y: 40, click: false } });

    const resolveNode = async (selector) => {
      const r = await policyCmd('DSH.workflowResolveSelector', { selector });
      assert.equal(r.status, 'found', `Selector ${selector} must resolve on real Chromium fixture`);
      return r.backendNodeId;
    };

    // P1.2 Positive: transparent pointer-events:none overlay + REAL DSH indicator host MUST NOT block DSH.workflowClick!
    const okBtnId = await resolveNode('#ok-btn');
    const clickPass = await policyCmd('DSH.workflowClick', {
      backendNodeId: okBtnId,
      expectedDocVersion: liveDocVersion,
      expectedOrigin: fixtureOrigin,
      clickCount: 1,
      allowRisky: false
    });
    assert.equal(clickPass.ok, true, `pointer-events:none + DSH indicator must allow workflowClick (got ${JSON.stringify(clickPass)})`);
    let log = await evalPage('window.__log');
    assert.equal(log.okClicks, 1);
    assert.equal(log.okTrusted, true);

    // P1.2 Negative: real interactive blocking overlay MUST reject with target_covered and ZERO clicks!
    await evalPage('document.getElementById("block-overlay").style.display = "block"; true;');
    const clickBlocked = await policyCmd('DSH.workflowClick', {
      backendNodeId: okBtnId,
      expectedDocVersion: liveDocVersion,
      expectedOrigin: fixtureOrigin,
      clickCount: 1,
      allowRisky: false
    });
    assert.equal(clickBlocked.ok, false);
    assert.equal(clickBlocked.reason, 'target_covered');
    log = await evalPage('window.__log');
    assert.equal(log.okClicks, 1, 'Occluded button must receive ZERO additional clicks');
    assert.equal(log.blockClicks, 0, 'Blocking overlay must receive ZERO clicks');
    await evalPage('document.getElementById("block-overlay").style.display = "none"; true;');

    // Real scrolled button (1200px below fold): scrollIntoViewIfNeeded + pageY-adjusted hit-test MUST succeed!
    const scrolledBtnId = await resolveNode('#scrolled-btn');
    const clickScrolled = await policyCmd('DSH.workflowClick', {
      backendNodeId: scrolledBtnId,
      expectedDocVersion: liveDocVersion,
      expectedOrigin: fixtureOrigin,
      clickCount: 1,
      allowRisky: false
    });
    assert.equal(clickScrolled.ok, true, `Scrolled button click must succeed (got ${JSON.stringify(clickScrolled)})`);
    assert.equal((await evalPage('window.__log.scrolledClicks')), 1);
    await evalPage('window.scrollTo(0, 0); true;');

    // P1.1 Positive: focused non-sensitive text input in same isolated world -> DSH.workflowKeypress SUCCEEDS & delivers Enter!
    const noteId = await resolveNode('#note-input');
    const payBtnId = await resolveNode('#pay-btn');
    await evalPage('document.getElementById("note-input").focus(); true;');
    const keyOk = await policyCmd('DSH.workflowKeypress', {
      expectedDocVersion: liveDocVersion,
      expectedOrigin: fixtureOrigin,
      key: 'Enter',
      expectedBackendNodeId: noteId,
      allowRisky: false
    });
    assert.equal(keyOk.ok, true, `Same-world focused Enter must succeed (got ${JSON.stringify(keyOk)})`);
    assert.equal((await evalPage('window.__log.enterCount')), 1, 'Focused input must actually receive Enter keydown');

    // P1.1 Negatives: blurred (body), focus moved to another control, child iframe focus, and unapproved risky button -> ALL rejected with ZERO Enter delivered!
    await evalPage('document.getElementById("note-input").blur(); true;');
    const keyBlur = await policyCmd('DSH.workflowKeypress', {
      expectedDocVersion: liveDocVersion, expectedOrigin: fixtureOrigin, key: 'Enter', expectedBackendNodeId: noteId, allowRisky: false
    });
    assert.equal(keyBlur.ok, false);
    assert.equal(keyBlur.reason, 'unfocused_element');

    await evalPage('document.getElementById("other-input").focus(); true;');
    const keyWrongFocus = await policyCmd('DSH.workflowKeypress', {
      expectedDocVersion: liveDocVersion, expectedOrigin: fixtureOrigin, key: 'Enter', expectedBackendNodeId: noteId, allowRisky: false
    });
    assert.equal(keyWrongFocus.ok, false);
    assert.equal(keyWrongFocus.reason, 'focus_mismatch');

    await evalPage('document.getElementById("sub-frame").contentDocument.getElementById("child-in").focus(); true;');
    const keyChildFrame = await policyCmd('DSH.workflowKeypress', {
      expectedDocVersion: liveDocVersion, expectedOrigin: fixtureOrigin, key: 'Enter', expectedBackendNodeId: noteId, allowRisky: true
    });
    assert.equal(keyChildFrame.ok, false);
    assert.equal(keyChildFrame.reason, 'child_frame_focus');

    await evalPage('document.getElementById("pay-btn").focus(); true;');
    const keyRiskyDenied = await policyCmd('DSH.workflowKeypress', {
      expectedDocVersion: liveDocVersion, expectedOrigin: fixtureOrigin, key: 'Enter', expectedBackendNodeId: payBtnId, allowRisky: false
    });
    assert.equal(keyRiskyDenied.ok, false);
    assert.equal(keyRiskyDenied.reason, 'unapproved_risky_focus');

    log = await evalPage('window.__log');
    assert.equal(log.enterCount, 1, 'Rejected Enter calls must not emit additional keydowns');
    assert.equal(log.otherEnter, 0);
    assert.equal(log.payEnter, 0);

    // Real Chromium DOM setValue check: textarea, select (valid & disabled), readonly, contenteditable!
    const taId = await resolveNode('#ta-field');
    const taRes = await policyCmd('DSH.workflowSetValue', { backendNodeId: taId, expectedDocVersion: liveDocVersion, expectedOrigin: fixtureOrigin, value: 'Real Chromium textarea' });
    assert.equal(taRes.ok, true);
    assert.equal(JSON.stringify(taRes).includes('Real Chromium textarea'), false);
    assert.equal(await evalPage('document.getElementById("ta-field").value'), 'Real Chromium textarea');

    const selId = await resolveNode('#sel-field');
    const selOk = await policyCmd('DSH.workflowSetValue', { backendNodeId: selId, expectedDocVersion: liveDocVersion, expectedOrigin: fixtureOrigin, value: 'US Dollar' });
    assert.equal(selOk.ok, true);
    assert.equal(await evalPage('document.getElementById("sel-field").value'), 'usd');
    const selDis = await policyCmd('DSH.workflowSetValue', { backendNodeId: selId, expectedDocVersion: liveDocVersion, expectedOrigin: fixtureOrigin, value: 'Euro' });
    assert.equal(selDis.ok, false);
    assert.equal(selDis.reason, 'option_disabled');

    const roId = await resolveNode('#ro-field');
    const roRes = await policyCmd('DSH.workflowSetValue', { backendNodeId: roId, expectedDocVersion: liveDocVersion, expectedOrigin: fixtureOrigin, value: 'overwrite' });
    assert.equal(roRes.ok, false);
    assert.equal(roRes.reason, 'control_readonly');
    assert.equal(await evalPage('document.getElementById("ro-field").value'), 'locked');

    const ceId = await resolveNode('#ce-field');
    const ceRes = await policyCmd('DSH.workflowSetValue', { backendNodeId: ceId, expectedDocVersion: liveDocVersion, expectedOrigin: fixtureOrigin, value: 'rich' });
    assert.equal(ceRes.ok, false);
    assert.equal(ceRes.reason, 'unsupported_control');

    report.r3RealChromiumCdpRegression = true;
  } finally {
    try { ws?.close(); } catch {}
    try { browserProc.kill(); } catch {}
    await new Promise((resolve) => server.close(resolve));
    await rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
}

console.log(JSON.stringify({ passed: true, ...report }));
