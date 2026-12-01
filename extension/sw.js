// DSH browser extension: carries DevTools protocol commands from the DSH
// plugin to this browser, so DSH works in the user's own browser without the
// browser's "Allow remote debugging?" prompt on every connection.
//
// The plugin talks to it as if it were a browser endpoint (flattened CDP
// sessions). Browser-level commands (Target.*, Browser.*) are answered here
// with chrome.tabs; tab-level commands go to the tab through chrome.debugger.
// A tab stays attached only while DSH works in it: the plugin lets go when
// DSH's turn ends (a quiet spell does too), so the browser's "started
// debugging" bar shows only while DSH works. Cancel on that bar, or Stop in
// the popup, stops DSH for the rest of its turn.
importScripts('page-operations.js', 'debug-policy.js', 'tab-access.js', 'task-tab-groups.js', 'browser-tools.js', 'task-downloads.js', 'library-requests.js');
const HOST = 'com.dsh.computer_use';
const IDLE_DETACH_MS = 60000;
// After a stop, calls still under way in the same turn may try to attach
// again; they are refused for this long. The plugin itself refuses the rest
// of the turn (DSH.userStopped).
const USER_STOP_MS = 10000;

let port = null, retryMs = 1000, retryTimer = null, discover = false, nextSession = 0, accessEpoch = 0;
let state = 'off', allowed = true, hostError = '', stoppedAt = 0, offeredVersion = null, profile = '';
const tabs = new Map();      // tabId -> { session, last }: the tab's own debugger session
const attaching = new Map(); // tabId -> attach under way
const detaching = new Map(); // tabId -> detach under way; an attach to that tab waits for it
const sessions = new Map();  // plugin session id -> { tabId, child } (child: an out-of-process frame's session)
const children = new Map();  // `${tabId} ${child}` -> plugin session id of that frame
const frames = new Map();    // frame target id -> { tabId, child, info }
const targetIds = new Map(); // tabId -> DevTools target id
const revoked = new Map();
const accessKey = tabId => accessEpoch + ':' + (revoked.get(tabId) ?? 0);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// profile: a random id of this browser profile, so DSH tells two profiles of
// one browser apart and keeps the same browser id across browser updates.
const ready = chrome.storage.local.get({ allowed: true, profile: '' }).then(async stored => {
  allowed = stored.allowed !== false;
  profile = stored.profile || crypto.randomUUID();
  if (!stored.profile) await chrome.storage.local.set({ profile });
}).catch(() => { profile ||= crypto.randomUUID(); });

const post = message => { try { port?.postMessage(message); } catch { } };
const emit = (method, params, sessionId) => post(sessionId ? { method, params, sessionId } : { method, params });

function setState(next) {
  state = next;
  dshBrowserTools.reconnectWhen(next === 'off');
  chrome.action.setBadgeText({ text: { working: '●', off: '!' }[next] ?? '' }).catch(() => { });
  chrome.action.setBadgeBackgroundColor({ color: next === 'working' ? '#1a73e8' : '#9aa0a6' }).catch(() => { });
  const title = chrome.i18n.getMessage('name') + ' · ' + (chrome.i18n.getMessage('state_' + next) || next);
  chrome.action.setTitle({ title }).catch(() => { });
  chrome.runtime.sendMessage({ type: 'changed' }).catch(() => { });
}

const product = () => {
  const version = /Chrome\/([\d.]+)/.exec(navigator.userAgent)?.[1] ?? '';
  if (/Edg\//.test(navigator.userAgent)) return `Edge/${version}`;
  const brands = (navigator.userAgentData?.brands ?? []).map(item => item.brand);
  return `${brands.includes('Brave') ? 'Brave' : !brands.includes('Google Chrome') && brands.includes('Chromium') ? 'Chromium' : 'Chrome'}/${version}`;
};

async function pageTargets() {
  const visible = new Set((await chrome.tabs.query({})).filter(tab => !tab.incognito &&
    dshDebugPolicy.urls(tab.pendingUrl || tab.url, true)).map(tab => tab.id));
  const pages = (await chrome.debugger.getTargets()).filter(target => target.type === 'page' && visible.has(target.tabId));
  for (const target of pages) targetIds.set(target.tabId, target.id);
  return pages;
}

function targetInfo(target, tab) {
  const opener = tab?.openerTabId !== undefined ? targetIds.get(tab.openerTabId) : undefined;
  return { targetId: target.id, type: 'page', title: tab?.title ?? target.title ?? '', url: discoveryUrl(tab?.url || tab?.pendingUrl || target.url),
    attached: tabs.has(target.tabId), canAccessOpener: false, browserContextId: 'default', ...(opener ? { openerId: opener } : {}) };
}

function discoveryUrl(address) {
  try {
    const url = new URL(address);
    url.search = ''; url.hash = ''; url.username = ''; url.password = '';
    return url.href;
  } catch { return ''; }
}
const frameInfo = (targetId, frame) => ({ targetId, type: 'iframe', title: frame.info.title ?? '', url: discoveryUrl(frame.info.url),
  attached: children.has(`${frame.tabId} ${frame.child}`), canAccessOpener: false, browserContextId: 'default',
  ...(frame.info.parentFrameId ? { parentFrameId: frame.info.parentFrameId } : {}) });
const visibleFrame = info => dshDebugPolicy.urls(info?.url, true) || info?.url === 'about:srcdoc';

async function tabOf(targetId) {
  for (const [tabId, id] of targetIds) if (id === targetId) return tabId;
  const target = (await pageTargets()).find(item => item.id === targetId);
  if (!target) throw new Error('No target with given id found');
  return target.tabId;
}

// Cross-site frames run in renderers of their own. Auto-attach reports each
// one with a child session (flat sessions, Chrome 125+), which the plugin then
// attaches to like any target; frames inside such a frame need the same on
// its session. Older browsers leave those frames unreadable.
async function autoAttach(debuggee) {
  const params = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true };
  try { await chrome.debugger.sendCommand(debuggee, 'Target.setAutoAttach', { ...params, filter: [{ type: 'iframe' }] }); }
  catch { try { await chrome.debugger.sendCommand(debuggee, 'Target.setAutoAttach', params); } catch { } }
}

function refuseAfterStop() {
  if (!allowed || !port) throw new Error('DSH browser control is paused or disconnected.');
  if (Date.now() - stoppedAt < USER_STOP_MS) throw new Error('USER_STOPPED: the user stopped DSH in this browser; do not retry until they ask again');
}

async function requireTab(tabId, epoch = accessKey(tabId)) {
  refuseAfterStop();
  await dshTabAccess.requireTab(tabId);
  const tab = await chrome.tabs.get(tabId);
  if (!dshDebugPolicy.urls(tab.pendingUrl || tab.url, true)) throw new Error('DSH can only operate normal web pages.');
  if (epoch !== accessKey(tabId)) throw new Error('Browser access changed during this request.');
  refuseAfterStop();
}

async function attach(tabId) {
  const epoch = accessKey(tabId);
  await requireTab(tabId, epoch);
  if (tabs.has(tabId)) return tabs.get(tabId).session;
  if (attaching.has(tabId)) return attaching.get(tabId);
  const pending = (async () => {
    await detaching.get(tabId);
    await requireTab(tabId, epoch);
    await chrome.debugger.attach({ tabId }, '1.3');
    try { await requireTab(tabId, epoch); }
    catch (error) { await chrome.debugger.detach({ tabId }).catch(() => {}); throw error; }
    const session = `ext-${++nextSession}`;
    tabs.set(tabId, { session, last: Date.now(), documentVersion: 0 });
    sessions.set(session, { tabId });
    void dshTaskTabGroups.working(tabId);
    setState('working');
    try {
      await autoAttach({ tabId });
      await requireTab(tabId, epoch);
      if (!tabs.has(tabId)) throw new Error('The tab connection ended during attachment.');
    } catch (error) { await detach(session, 'revoked'); throw error; }
    return session;
  })();
  attaching.set(tabId, pending);
  try { return await pending; } finally { attaching.delete(tabId); }
}

// Forgets a tab's sessions (its own and its frames') and tells the plugin.
function forget(tabId, reason) {
  if (!tabs.has(tabId)) return;
  tabs.delete(tabId);
  dshTaskDownloads.forget(tabId);
  void dshTaskTabGroups.release(tabId);
  for (const [sessionId, session] of sessions) {
    if (session.tabId !== tabId) continue;
    sessions.delete(sessionId);
    if (session.child) children.delete(`${tabId} ${session.child}`);
    emit('Target.detachedFromTarget', { sessionId, reason });
  }
  for (const [targetId, frame] of frames) if (frame.tabId === tabId) frames.delete(targetId);
  if (!tabs.size) { if (port) setState(state === 'working' ? 'connected' : state); void offerUpdate(); }
}

async function detach(sessionId, reason) {
  const session = sessions.get(sessionId);
  if (!session) return;
  if (session.child) {
    // A frame stays attached under its tab; the plugin only stops using it.
    sessions.delete(sessionId); children.delete(`${session.tabId} ${session.child}`);
    emit('Target.detachedFromTarget', { sessionId, reason });
    return;
  }
  const tabId = session.tabId;
  const contextId = tabs.get(tabId)?.indicatorContext;
  forget(tabId, reason);
  const done = (async () => {
    if (contextId) {
      const clear = chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
        contextId, expression: 'globalThis.__dshCursorLease?.end()'
      }).catch(() => {});
      // A JavaScript modal can delay evaluation. Always release the debugger.
      await Promise.race([clear, sleep(120)]);
    }
    await chrome.debugger.detach({ tabId }).catch(() => {});
  })();
  detaching.set(session.tabId, done);
  await done;
  if (detaching.get(session.tabId) === done) detaching.delete(session.tabId);
}

async function browserCommand(method, params = {}) {
  if (method !== 'Target.detachFromTarget') refuseAfterStop();
  switch (method) {
    case 'DSH.findInLibrary': {
      const epoch = accessEpoch;
      return dshLibraryRequests.handle(params, () => Boolean(allowed && port && accessEpoch === epoch));
    }
    case 'Target.setDiscoverTargets': discover = Boolean(params.discover); return {};
    case 'Target.getTargets': {
      const open = new Map((await chrome.tabs.query({})).map(tab => [tab.id, tab]));
      return { targetInfos: [...(await pageTargets()).map(target => targetInfo(target, open.get(target.tabId))),
        ...[...frames].filter(([, frame]) => visibleFrame(frame.info)).map(([targetId, frame]) => frameInfo(targetId, frame))] };
    }
    case 'Target.getTargetInfo': {
      const frame = frames.get(params.targetId);
      if (frame && visibleFrame(frame.info)) return { targetInfo: frameInfo(params.targetId, frame) };
      const tabId = await tabOf(params.targetId);
      const target = (await pageTargets()).find(item => item.tabId === tabId);
      return { targetInfo: targetInfo(target, await chrome.tabs.get(tabId)) };
    }
    case 'Target.attachToTarget': {
      const frame = frames.get(params.targetId);
      if (!frame) return { sessionId: await attach(await tabOf(params.targetId)) };
      await requireTab(frame.tabId);
      if (!visibleFrame(frame.info) || !tabs.has(frame.tabId) || frames.get(params.targetId) !== frame) throw new Error('The frame connection ended.');
      const key = `${frame.tabId} ${frame.child}`;
      if (!children.has(key)) { const sessionId = `ext-${++nextSession}`; children.set(key, sessionId); sessions.set(sessionId, { tabId: frame.tabId, child: frame.child }); }
      return { sessionId: children.get(key) };
    }
    case 'Target.detachFromTarget': await detach(params.sessionId, 'requested'); return {};
    case 'Target.createTarget': {
      refuseAfterStop();
      const epoch = accessEpoch;
      if (!dshDebugPolicy.urls(params.url || 'about:blank', true)) throw new Error('DSH can only open normal web addresses.');
      const tab = await chrome.tabs.create({ url: params.url || 'about:blank', active: false });
      if (epoch !== accessEpoch) throw new Error('Browser access changed while opening the tab.');
      refuseAfterStop();
      dshTabAccess.created(tab.id);
      await dshTaskTabGroups.created(tab);
      for (let tries = 0; tries < 60; tries++) {
        if (epoch !== accessEpoch) throw new Error('Browser access changed while opening the tab.');
        // A target can appear while its first about:blank exists only as pendingUrl.
        const target = (await pageTargets()).find(item => item.tabId === tab.id);
        if (target && dshTabAccess.ownedTabReady(await chrome.tabs.get(tab.id))) return { targetId: target.id };
        await sleep(50);
      }
      throw new Error('The new tab did not appear');
    }
    case 'Target.activateTarget': {
      const id = await tabOf(params.targetId); await requireTab(id);
      const tab = await chrome.tabs.update(id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => { });
      return {};
    }
    case 'Target.closeTarget': {
      const id = await tabOf(params.targetId); await requireTab(id);
      await chrome.tabs.remove(id); return { success: true };
    }
    case 'Browser.getVersion': return { protocolVersion: '1.3', product: product(), revision: '', userAgent: navigator.userAgent, jsVersion: '' };
    case 'Browser.setDownloadBehavior':
      // This is an opt-in from a compatible companion. Leave the browser's own download settings alone.
      dshTaskDownloads.negotiate(params);
      return {};
    default: throw new Error(`${method} is not available through the DSH browser extension`);
  }
}

async function tabCommand(sessionId, method, params) {
  const session = sessions.get(sessionId);
  if (!session) throw new Error('Session with given id not found');
  const epoch = accessKey(session.tabId);
  await requireTab(session.tabId, epoch);
  if (sessions.get(sessionId) !== session) throw new Error('The tab connection ended.');
  if (session.child && ![...frames.values()].some(frame => frame.tabId === session.tabId && frame.child === session.child && visibleFrame(frame.info))) throw new Error('The frame is no longer accessible.');
  const tab = tabs.get(session.tabId);
  if (tab) tab.last = Date.now();
  if (method === 'Page.close' && !session.child) { await chrome.tabs.remove(session.tabId); return {}; }
  const debuggee = session.child ? { tabId: session.tabId, sessionId: session.child } : { tabId: session.tabId };
  const send = (name, data) => {
    if (accessKey(session.tabId) !== epoch || sessions.get(sessionId) !== session) throw new Error('The tab connection ended.');
    return chrome.debugger.sendCommand(debuggee, name, data);
  };
  const result = await dshDebugPolicy.command(method, params ?? {}, async (name, data) => {
    if (session.child || (name !== 'Page.navigate' && name !== 'Input.dispatchMouseEvent')) return send(name, data);
    const doc = tab.documentVersion;
    const live = () => port && allowed && tabs.get(session.tabId) === tab && tab.documentVersion === doc &&
      accessKey(session.tabId) === epoch && sessions.get(sessionId) === session;
    const intent = await dshTaskDownloads.arm(session.tabId, name, data, send, live);
    try {
      const response = await send(name, data);
      if (live()) dshTaskDownloads.dispatched(intent, response ?? {}, name === 'Page.navigate', emit);
      return response;
    } catch (error) { dshTaskDownloads.dispatched(intent, null, false, emit); throw error; }
  }, (contextId, status) => {
    if (!tab || session.child) return;
    if (status === 'working') tab.indicatorContext = contextId;
    if (status === 'idle' && tab.indicatorContext === contextId) tab.indicatorContext = null;
  });
  if (accessKey(session.tabId) !== epoch || sessions.get(sessionId) !== session) throw new Error('The tab connection ended.');
  return result;
}

// chrome.debugger reports protocol errors as their JSON text.
function protocolError(error) {
  const text = String(error?.message ?? error);
  try { const parsed = JSON.parse(text); if (parsed?.message) return { code: parsed.code ?? -32000, message: parsed.message }; } catch { }
  return { code: -32000, message: text };
}

// The user stopped DSH here: every tab lets go, and the plugin refuses the
// rest of DSH's turn, as after its stop key.
async function userStop(reason) {
  const first = Date.now() - stoppedAt > 1000;
  stoppedAt = Date.now();
  dshTaskDownloads.clear();
  dshLibraryRequests.reset();
  accessEpoch++;
  dshTabAccess.reset();
  void dshTaskTabGroups.reset();
  if (first) emit('DSH.userStopped', { reason });
  for (const tab of [...tabs.values()]) await detach(tab.session, reason);
}

// A plugin update brings a new copy of the extension folder; an unpacked
// extension then reloads itself from it, once per version, between tasks.
const newer = (a, b) => {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};
async function offerUpdate(version = offeredVersion) {
  offeredVersion = version;
  if (!version || tabs.size || attaching.size || !newer(version, chrome.runtime.getManifest().version)) return;
  const self = await chrome.management.getSelf().catch(() => null);
  if (self?.installType !== 'development') return;
  const { reload } = await chrome.storage.local.get('reload').catch(() => ({}));
  if (reload?.version === version && Date.now() - reload.at < 3600000) return;
  await chrome.storage.local.set({ reload: { version, at: Date.now() } });
  chrome.runtime.reload();
}

function control(message) {
  if (message.type === 'reset') {
    // The DSH server restarted: its sessions are gone, a new one starts over.
    accessEpoch++;
    dshTaskDownloads.negotiate(null);
    dshLibraryRequests.reset();
    dshTabAccess.reset();
    void dshTaskTabGroups.reset();
    for (const tab of [...tabs.values()]) void detach(tab.session, 'reset');
    discover = false;
  } else if (message.type === 'state') {
    if (!tabs.size && ['connected','waiting'].includes(message.state)) setState(message.state);
    if (message.extensionVersion) void offerUpdate(message.extensionVersion);
  }
}

async function onMessage(message, source) {
  if (message?.type) { control(message); return; }
  const { id, method, params, sessionId } = message ?? {};
  if (id === undefined || typeof method !== 'string') return;
  try {
    const result = sessionId ? await tabCommand(sessionId, method, params) : await browserCommand(method, params);
    if (port === source && allowed) post({ id, result: result ?? {} });
  } catch (error) { if (port === source && allowed) post({ id, error: protocolError(error) }); }
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (!allowed || !port || Date.now() - stoppedAt < USER_STOP_MS) return;
  const tab = tabs.get(source.tabId);
  if (!tab) return;
  if (!source.sessionId && method === 'Page.frameNavigated' && params.frame && !params.frame.parentId) {
    // The top document changed. Its successor gets a new isolated cursor
    // context on its first indicator update. Child navigation keeps this one.
    tab.indicatorContext = null;
    tab.documentVersion++;
    dshTaskDownloads.forget(source.tabId, emit);
  }
  if (method === 'Page.downloadWillBegin' || method === 'Page.downloadProgress') {
    if (!source.sessionId) dshTaskDownloads.event(source.tabId, method, params, emit);
    return;
  }
  if (method === 'Target.attachedToTarget') {
    // Auto-attach (above), not the plugin, asked for these.
    if (params.targetInfo?.type !== 'iframe') return;
    frames.set(params.targetInfo.targetId, { tabId: source.tabId, child: params.sessionId, info: params.targetInfo });
    void autoAttach({ tabId: source.tabId, sessionId: params.sessionId });
    return;
  }
  if (method === 'Target.detachedFromTarget') {
    for (const [targetId, frame] of frames) if (frame.tabId === source.tabId && frame.child === params.sessionId) frames.delete(targetId);
    const key = `${source.tabId} ${params.sessionId}`, held = children.get(key);
    if (held) { children.delete(key); sessions.delete(held); emit('Target.detachedFromTarget', { sessionId: held, reason: 'frame' }); }
    return;
  }
  if (method === 'Target.targetInfoChanged') {
    const frame = frames.get(params.targetInfo?.targetId);
    if (frame) frame.info = params.targetInfo;
    return;
  }
  const sessionId = source.sessionId ? children.get(`${source.tabId} ${source.sessionId}`) : tab.session;
  if (!sessionId) return;
  if (source.sessionId && ![...frames.values()].some(frame => frame.tabId === source.tabId && frame.child === source.sessionId && visibleFrame(frame.info))) return;
  // A load in progress keeps the tab attached; idle network chatter does not.
  if (method.startsWith('Page.')) tab.last = Date.now();
  const safe = dshDebugPolicy.event(method, params);
  if (safe) emit(method, safe, sessionId);
});

chrome.debugger.onDetach.addListener((source, reason) => {
  // Cancel on the browser's bar detaches every tab at once.
  if (reason === 'canceled_by_user') void userStop(reason);
  forget(source.tabId, reason);
});

setInterval(() => {
  const now = Date.now();
  for (const [tabId, tab] of tabs) {
    if (now - tab.last > IDLE_DETACH_MS) void detach(tab.session, 'idle');
    else if (tab.indicatorContext && !tab.renewingCursor) {
      tab.renewingCursor = true;
      void chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
        contextId: tab.indicatorContext, expression: 'globalThis.__dshCursorLease?.renew()'
      }).catch(() => {}).finally(() => { tab.renewingCursor = false; });
    }
  }
}, 2000);

chrome.tabs.onCreated.addListener(async tab => {
  if (!discover) return;
  const target = (await pageTargets()).find(item => item.tabId === tab.id);
  if (target) emit('Target.targetCreated', { targetInfo: targetInfo(target, tab) });
});
chrome.tabs.onUpdated.addListener(async (tabId, change, tab) => {
  if (change.url || tab.pendingUrl) dshTaskDownloads.onUrl(tabId, tab.pendingUrl || change.url, emit);
  if (!discover || !(change.title || change.url || change.status)) return;
  const target = (await pageTargets()).find(item => item.tabId === tabId);
  if (target) emit('Target.targetInfoChanged', { targetInfo: targetInfo(target, tab) });
});
chrome.tabs.onRemoved.addListener(tabId => {
  dshTabAccess.closed(tabId);
  revoked.delete(tabId);
  const targetId = targetIds.get(tabId);
  targetIds.delete(tabId);
  if (discover && targetId) emit('Target.targetDestroyed', { targetId });
});

// Drops every session without telling the plugin (the port is gone).
function dropAll() {
  accessEpoch++;
  dshTaskDownloads.negotiate(null);
  dshLibraryRequests.reset();
  dshTabAccess.reset();
  void dshTaskTabGroups.reset();
  for (const tab of [...tabs.values()]) void detach(tab.session, 'disconnected');
  tabs.clear(); sessions.clear(); children.clear(); frames.clear(); discover = false;
}

function connect() {
  clearTimeout(retryTimer); retryTimer = null;
  if (port || !allowed) return;
  const current = chrome.runtime.connectNative(HOST);
  port = current;
  current.onMessage.addListener(message => { if (port !== current || !allowed) return; retryMs = 1000; hostError = ''; void onMessage(message, current); });
  current.onDisconnect.addListener(() => {
    // Read so the browser does not log it as unchecked; the popup shows it.
    const error = chrome.runtime.lastError?.message ?? '';
    if (port !== current) return;
    port = null; hostError = error;
    dropAll();
    setState('off');
    retryTimer = setTimeout(connect, retryMs); retryMs = Math.min(retryMs * 2, 30000);
  });
  post({ type: 'extension-hello', id: chrome.runtime.id, version: chrome.runtime.getManifest().version, tabPolicy: 1, librarySearch: 1, userAgent: navigator.userAgent, product: product(), profile });
  setState('waiting');
}

async function setAllowed(value) {
  allowed = value;
  await chrome.storage.local.set({ allowed });
  if (allowed) { connect(); return; }
  clearTimeout(retryTimer); retryTimer = null;
  const current = port; port = null;
  dropAll();
  try { current?.disconnect(); } catch { }
  setState('paused');
}

// The popup asks for the state and sends the switch and Stop.
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup.html')) return;
  const status = () => ({ state, allowed, error: hostError, version: chrome.runtime.getManifest().version, tabs: [...tabs.keys()] });
  if (message?.type === 'status') { reply(status()); return; }
  if (message?.type === 'allow') { void setAllowed(Boolean(message.value)).then(() => reply(status())); return true; }
  if (message?.type === 'stop') { void userStop('popup').then(() => reply(status())); return true; }
});

const start = () => ready.then(() => { if (allowed) connect(); else setState('paused'); });
dshTabAccess.onRevoke(tabId => {
  revoked.set(tabId, (revoked.get(tabId) ?? 0) + 1);
  const tab = tabs.get(tabId);
  if (tab) void detach(tab.session, 'revoked');
});
dshBrowserTools.installReconnect(start);
chrome.runtime.onStartup.addListener(start);
chrome.runtime.onInstalled.addListener(start);
void start();
