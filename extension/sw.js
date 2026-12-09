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
const MAX_RECORD_DURATION_MS = 15 * 60 * 1000;
const MIN_RECORD_DURATION_MS = 10 * 1000;
const RECORD_WORLD_NAME = 'wcu-workflow-record';
const RECORD_KEEPALIVE_ALARM = 'dsh-record-keepalive';
const RECORD_MAX_PAYLOAD_BYTES = 4096;
const RECORD_MAX_EVENTS = 400;
const RECORD_MAX_PER_SEC = 20;
const RECORD_ID_RE = /^[A-Za-z0-9_-]{4,80}$/;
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
const recordingByTab = new Map(); // tabId -> active or starting demonstration recording state
const recordLifecycleByTab = new Map(); // tabId -> full start+rollback lifecycle promise
const teardownByTab = new Map();  // tabId -> in-flight recording teardown promise
const inFlightByTab = new Map();  // tabId -> Set<Promise> of in-flight tabCommand calls
const docVersions = new Map();    // tabId -> monotonic top-level document generation
const getDocVersion = tabId => docVersions.get(tabId) ?? 0;
const bumpDocVersion = tabId => {
  const next = (docVersions.get(tabId) ?? 0) + 1;
  docVersions.set(tabId, next);
  const t = tabs.get(tabId);
  if (t) t.documentVersion = next;
  return next;
};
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

function refreshBadge() {
  const rec = [...recordingByTab.values()].find(item => item.active);
  if (rec) {
    chrome.action.setBadgeText({ text: 'REC' }).catch(() => { });
    chrome.action.setBadgeBackgroundColor({ color: '#d93025' }).catch(() => { });
    const title = chrome.i18n.getMessage('name') + ' · ' + (chrome.i18n.getMessage('state_recording') || 'Recording');
    chrome.action.setTitle({ title }).catch(() => { });
    return;
  }
  chrome.action.setBadgeText({ text: { working: '●', off: '!' }[state] ?? '' }).catch(() => { });
  chrome.action.setBadgeBackgroundColor({ color: state === 'working' ? '#1a73e8' : '#9aa0a6' }).catch(() => { });
  const title = chrome.i18n.getMessage('name') + ' · ' + (chrome.i18n.getMessage('state_' + state) || state);
  chrome.action.setTitle({ title }).catch(() => { });
}

function setState(next) {
  state = next;
  dshBrowserTools.reconnectWhen(next === 'off');
  refreshBadge();
  chrome.runtime.sendMessage({ type: 'changed' }).catch(() => { });
}

function activeRecordingSummary() {
  const rec = [...recordingByTab.values()].find(item => item.active);
  if (!rec) return null;
  return {
    tabId: rec.tabId,
    recordingId: rec.recordingId,
    origin: rec.origin,
    startedAt: rec.startedAt,
    deadline: rec.deadline,
    blockedCount: rec.blockedCount
  };
}

function assertNotRecording(tabId) {
  const rec = recordingByTab.get(tabId);
  if (!rec) return;
  rec.blockedCount = (rec.blockedCount ?? 0) + 1;
  chrome.runtime.sendMessage({ type: 'changed' }).catch(() => { });
  throw new Error('RECORDING_INPUT_BLOCKED: automated actions are blocked on this tab while user demonstration recording is active.');
}

async function waitTabInFlight(tabId, timeoutMs = 3000) {
  const set = inFlightByTab.get(tabId);
  if (!set || !set.size) return true;
  let drained = false;
  await Promise.race([
    Promise.allSettled([...set]).then(() => { drained = true; }),
    sleep(timeoutMs)
  ]);
  return drained && !(inFlightByTab.get(tabId)?.size > 0);
}

const TOKEN_PATH_KEYWORDS = new Set(['token', 'reset', 'auth', 'code', 'session', 'verify', 'invite', 'key', 'secret', 'oauth', 'callback', 'magic', 'unsubscribe']);
function isSensitivePathSegment(seg, prevLower) {
  if (!seg) return false;
  if (TOKEN_PATH_KEYWORDS.has(prevLower)) return true;
  if (/^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/.test(seg)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg)) return true;
  if (/^[0-9a-f]{16,}$/i.test(seg)) return true;
  if (/^[A-Za-z0-9_-]{24,}$/.test(seg) && /[A-Za-z]/.test(seg) && /\d/.test(seg)) return true;
  if (/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(seg)) return true;
  return false;
}

// Deterministic URL redaction inside the extension so raw query/hash/tokens
// never cross the native messaging pipe into the host process.
function sanitizeRecordingUrl(rawUrl) {
  const str = String(rawUrl ?? '').trim();
  if (!str) return { unsafeUrl: true, origin: '', urlTemplate: '', queryOrHashRedacted: false, pathRedacted: false };
  let parsed;
  try { parsed = new URL(str); } catch {
    return { unsafeUrl: true, origin: '', urlTemplate: '', queryOrHashRedacted: false, pathRedacted: false };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { unsafeUrl: true, origin: '', urlTemplate: '', queryOrHashRedacted: false, pathRedacted: false };
  }
  const queryOrHashRedacted = Boolean(parsed.search || parsed.hash);
  const rawSegments = parsed.pathname.split('/');
  const cleanSegments = [];
  let pathRedacted = false;
  let prevLower = '';
  for (let i = 0; i < rawSegments.length; i++) {
    const rawSeg = rawSegments[i];
    if (rawSeg === '') {
      cleanSegments.push('');
      prevLower = '';
      continue;
    }
    let decoded;
    try { decoded = decodeURIComponent(rawSeg); } catch {
      return { unsafeUrl: true, origin: parsed.origin, urlTemplate: '', queryOrHashRedacted, pathRedacted: true };
    }
    if (/%(?:[0-9a-fA-F]{2})/.test(decoded) || /[\x00-\x1f\x7f\\/]/.test(decoded) || decoded === '.' || decoded === '..') {
      return { unsafeUrl: true, origin: parsed.origin, urlTemplate: '', queryOrHashRedacted, pathRedacted: true };
    }
    if (isSensitivePathSegment(decoded, prevLower)) {
      cleanSegments.push(':token');
      pathRedacted = true;
      prevLower = '';
    } else {
      cleanSegments.push(encodeURIComponent(decoded));
      prevLower = decoded.toLowerCase();
    }
  }
  const pathname = cleanSegments.join('/') || '/';
  return {
    unsafeUrl: false,
    origin: parsed.origin,
    urlTemplate: `${parsed.origin}${pathname}`,
    queryOrHashRedacted,
    pathRedacted
  };
}

const PURE_STRUCTURAL_SEL_RE = /^[a-z][a-z0-9-]*(?::nth-of-type\(\d+\))?(?:\s*>\s*[a-z][a-z0-9-]*(?::nth-of-type\(\d+\))?)*$/i;
const SENSITIVE_PIPE_RE = /\b(?:password|passwd|pwd|otp|one[-_ ]?time|totp|verification[-_ ]?code|pin|cvv|cvc|secret|token|auth|session|cookie|api[-_ ]?key|ssn|card|credit|bank|iban|account[-_ ]?no|phone|mobile|email|mail|passport|id[-_ ]?card|cc-number|cc-csc|cc-exp|cc-name)\b|密码|验证码|口令|密钥|邮箱|手机|电话|身份证|银行卡|卡号|账户/i;

function isSafePipeSelector(sel, pureStructuralOnly = false) {
  if (typeof sel !== 'string') return false;
  const trimmed = sel.trim();
  if (!trimmed || trimmed.length > 300 || /[\x00-\x1f\x7f]/.test(trimmed)) return false;
  if (pureStructuralOnly) return PURE_STRUCTURAL_SEL_RE.test(trimmed);
  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(trimmed)) return false;
  if (/(?:[?&][^=\s]+=|Bearer\s+|eyJ[A-Za-z0-9_-]{8,}|[0-9a-f]{16,}|\d{6,})/i.test(trimmed)) return false;
  if (SENSITIVE_PIPE_RE.test(trimmed)) return false;
  return true;
}

function sanitizeRecordingPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const kind = raw.kind;
  if (!['click', 'set_value', 'submit', 'keypress', 'captcha_barrier'].includes(kind)) return null;
  const str = (v, max = 300) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
  const safeHint = (v, max = 60) => {
    const val = str(v, max);
    if (!val || /[\x00-\x1f\x7f]/.test(val)) return undefined;
    if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|(?:[?&][^=\s]+=|Bearer\s+|eyJ[A-Za-z0-9_-]{8,}|[0-9a-f]{16,}|\d{6,})/i.test(val)) return undefined;
    if (SENSITIVE_PIPE_RE.test(val)) return undefined;
    return val;
  };
  const sensitive = raw.sensitive === true;
  const pureStructuralOnly = sensitive || kind === 'captcha_barrier';
  const out = { kind };
  if (typeof raw.sensitive === 'boolean') out.sensitive = sensitive;
  if (typeof raw.isSubmit === 'boolean') out.isSubmit = raw.isSubmit;
  const rawSelectors = [raw.selector, ...(Array.isArray(raw.fallbackSelectors) ? raw.fallbackSelectors : [])];
  const safeSelectors = [];
  for (const cand of rawSelectors) {
    if (!isSafePipeSelector(cand, pureStructuralOnly)) continue;
    const trimmed = cand.trim();
    if (!safeSelectors.includes(trimmed)) safeSelectors.push(trimmed);
    if (safeSelectors.length >= 4) break;
  }
  if (safeSelectors.length) {
    out.selector = safeSelectors[0];
    if (safeSelectors.length > 1) out.fallbackSelectors = safeSelectors.slice(1, 4);
  }
  for (const field of ['tag', 'inputType', 'role', 'key']) {
    const val = str(raw[field], 40);
    if (val !== undefined) out[field] = val;
  }
  if (!sensitive) {
    for (const field of ['autocomplete', 'name', 'id']) {
      const val = safeHint(raw[field], 80);
      if (val !== undefined) out[field] = val;
    }
    for (const field of ['ariaLabel', 'placeholder', 'textHint', 'labelHint']) {
      const val = safeHint(raw[field], 60);
      if (val !== undefined) out[field] = val;
    }
  }
  return out;
}

async function cleanupRecResources(rec) {
  const tabId = rec.tabId;
  const ownedByOtherRec = recordingByTab.has(tabId) && recordingByTab.get(tabId) !== rec;
  const cleanupExpr = 'try { globalThis.__wcuRecorderCleanup?.(); } catch {}';
  for (const ctxId of [...rec.isolatedContextIds]) {
    rec.isolatedContextIds.delete(ctxId);
    await Promise.race([
      chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { contextId: ctxId, expression: cleanupExpr, returnByValue: true }).catch(() => { }),
      sleep(150)
    ]);
  }
  if (rec.scriptIdentifier) {
    const sid = rec.scriptIdentifier;
    rec.scriptIdentifier = '';
    await Promise.race([
      chrome.debugger.sendCommand({ tabId }, 'Page.removeScriptToEvaluateOnNewDocument', { identifier: sid }).catch(() => { }),
      sleep(150)
    ]);
  }
  if (rec.bindingAdded) {
    rec.bindingAdded = false;
    if (!ownedByOtherRec) {
      await Promise.race([
        chrome.debugger.sendCommand({ tabId }, 'Runtime.removeBinding', { name: '__wcuRecordEvent' }).catch(() => { }),
        sleep(150)
      ]);
    }
  }
  if (rec.ownDebugger) {
    rec.ownDebugger = false;
    if (!ownedByOtherRec && !tabs.has(tabId)) {
      await chrome.debugger.detach({ tabId }).catch(() => { });
    }
  }
}

function stopRecordingInstance(rec, reason = 'requested') {
  if (!rec) return Promise.resolve({ stopped: false });
  if (rec.teardownPromise) return rec.teardownPromise;
  const tabId = rec.tabId;
  // Revoke state, event acceptance, and recording consent synchronously FIRST
  // so no late event or delayed command can race teardown, touching ONLY this rec.
  rec.stopped = true;
  rec.active = false;
  rec.starting = false;
  if (recordingByTab.get(tabId) === rec) recordingByTab.delete(tabId);
  dshTabAccess.revokeRecord(tabId);
  if (!recordingByTab.size) {
    chrome.alarms?.clear?.(RECORD_KEEPALIVE_ALARM).catch?.(() => { });
  }
  refreshBadge();
  chrome.runtime.sendMessage({ type: 'changed' }).catch(() => { });

  const done = (async () => {
    // Wait for any in-flight start transaction (such as a slow chrome.debugger.attach)
    // to unwind before final cleanup so neither a new recording nor normal attach
    // can overlap with a late rollback on the same tab.
    if (rec.initBodyDone) await rec.initBodyDone.catch(() => { });
    await cleanupRecResources(rec);
    if (rec.emittedStart || reason !== 'init_failed') {
      emit('DSH.recordingStopped', { recordingId: rec.recordingId, targetId: rec.targetId, reason });
    }
    if (!tabs.size && !recordingByTab.size) void offerUpdate();
    return { stopped: true, recordingId: rec.recordingId, reason };
  })();

  rec.teardownPromise = done;
  teardownByTab.set(tabId, done);
  done.finally(() => {
    if (teardownByTab.get(tabId) === done) teardownByTab.delete(tabId);
  });
  return done;
}

async function stopRecording(tabId, reason = 'requested') {
  const rec = recordingByTab.get(tabId);
  if (!rec) return { stopped: false };
  return stopRecordingInstance(rec, reason);
}

async function waitTabRecordTransactions(tabId) {
  while (recordLifecycleByTab.has(tabId) || teardownByTab.has(tabId) || attaching.has(tabId) || detaching.has(tabId)) {
    await Promise.allSettled([
      recordLifecycleByTab.get(tabId),
      teardownByTab.get(tabId),
      attaching.get(tabId),
      detaching.get(tabId)
    ]);
  }
}

async function startRecording(params = {}) {
  refuseAfterStop();
  if (typeof params.targetId !== 'string' || !params.targetId) throw new Error('INVALID_ARGUMENTS: targetId is required.');
  if (typeof params.recordingId !== 'string' || !RECORD_ID_RE.test(params.recordingId)) throw new Error('INVALID_ARGUMENTS: valid recordingId is required.');
  if (recordingByTab.size > 0) throw new Error('WORKFLOW_RECORDING_ALREADY_ACTIVE: another tab is already recording.');
  const maxDurationMs = Number.isFinite(params.maxDurationMs)
    ? Math.max(MIN_RECORD_DURATION_MS, Math.min(MAX_RECORD_DURATION_MS, Math.trunc(params.maxDurationMs)))
    : MAX_RECORD_DURATION_MS;
  const tabId = await tabOf(params.targetId);
  // Wait for any previous recording start/rollback or debugger attach/detach on this tab to finish completely.
  await waitTabRecordTransactions(tabId);
  if (recordingByTab.size > 0 || recordLifecycleByTab.size > 0) {
    throw new Error('WORKFLOW_RECORDING_ALREADY_ACTIVE: another tab is already recording.');
  }
  let resolveLifecycle;
  const lifecycle = new Promise(resolve => { resolveLifecycle = resolve; });
  recordLifecycleByTab.set(tabId, lifecycle);
  try {
    const epoch = accessEpoch;
    // Separate demonstration consent — single-use consumption bound to recordingId + origin + epoch.
    const { origin } = await dshTabAccess.requireRecordTab(tabId, params.recordingId);
    if (epoch !== accessEpoch) throw new Error('Browser access changed during recording start.');
    refuseAfterStop();
    if (recordingByTab.size > 0) {
      dshTabAccess.revokeRecord(tabId);
      throw new Error('WORKFLOW_RECORDING_ALREADY_ACTIVE: another tab is already recording.');
    }

    const nonceBytes = new Uint8Array(16);
    crypto.getRandomValues(nonceBytes);
    const nonce = [...nonceBytes].map(b => b.toString(16).padStart(2, '0')).join('');
    const now = Date.now();
    let resolveInitBody;
    const initBodyDone = new Promise(resolve => { resolveInitBody = resolve; });
    const rec = {
      tabId,
      targetId: params.targetId,
      recordingId: params.recordingId,
      origin,
      epoch,
      nonce,
      startedAt: now,
      deadline: now + maxDurationMs,
      starting: true,
      active: false,
      stopped: false,
      emittedStart: false,
      ownDebugger: false,
      bindingAdded: false,
      mainFrameId: '',
      scriptIdentifier: '',
      isolatedContextIds: new Set(),
      eventWindowStart: now,
      eventWindowCount: 0,
      totalEvents: 0,
      blockedCount: 0,
      initBodyDone,
      teardownPromise: null
    };
    const assertAlive = () => {
      if (rec.stopped || recordingByTab.get(tabId) !== rec || epoch !== accessEpoch) {
        throw new Error('Recording canceled during initialization.');
      }
      refuseAfterStop();
      if (!dshTabAccess.hasRecordGrant(tabId, origin, rec.recordingId)) {
        throw new Error('Recording permission was revoked.');
      }
    };
    // Establish write fence BEFORE waiting for in-flight actions or attaching.
    recordingByTab.set(tabId, rec);
    try {
      let currentUrl = '';
      try {
        const drained = await waitTabInFlight(tabId, Number.isFinite(params.drainTimeoutMs) ? Math.max(50, Math.min(3000, params.drainTimeoutMs)) : 3000);
        if (!drained) {
          throw new Error('RECORDING_START_BUSY: an automated action is still finishing on this tab; retry once it completes.');
        }
        await detaching.get(tabId);
        assertAlive();

        const hadDebugger = tabs.has(tabId);
        if (!hadDebugger) {
          await chrome.debugger.attach({ tabId }, '1.3');
          rec.ownDebugger = true;
          assertAlive();
        }
        const debuggee = { tabId };
        await chrome.debugger.sendCommand(debuggee, 'Page.enable', {});
        assertAlive();
        await chrome.debugger.sendCommand(debuggee, 'Runtime.enable', {});
        assertAlive();
        const { frameTree } = await chrome.debugger.sendCommand(debuggee, 'Page.getFrameTree', {});
        assertAlive();
        currentUrl = frameTree?.frame?.url || '';
        if (!frameTree?.frame?.id || dshTabAccess.site(currentUrl) !== origin) {
          throw new Error('Tab navigated away from the approved origin before recording started.');
        }
        rec.mainFrameId = frameTree.frame.id;
        const scriptSource = dshPageOperations.buildExtensionRecorderScript(origin, nonce);
        await chrome.debugger.sendCommand(debuggee, 'Runtime.addBinding', {
          name: '__wcuRecordEvent',
          executionContextName: RECORD_WORLD_NAME
        });
        rec.bindingAdded = true;
        assertAlive();
        const added = await chrome.debugger.sendCommand(debuggee, 'Page.addScriptToEvaluateOnNewDocument', {
          source: scriptSource,
          worldName: RECORD_WORLD_NAME
        });
        rec.scriptIdentifier = added?.identifier || '';
        assertAlive();
        const world = await chrome.debugger.sendCommand(debuggee, 'Page.createIsolatedWorld', {
          frameId: rec.mainFrameId,
          worldName: RECORD_WORLD_NAME
        });
        if (!world?.executionContextId) throw new Error('Failed to create isolated recording world.');
        rec.isolatedContextIds.add(world.executionContextId);
        assertAlive();
        await chrome.debugger.sendCommand(debuggee, 'Runtime.evaluate', {
          contextId: world.executionContextId,
          expression: scriptSource,
          returnByValue: true
        });
        assertAlive();
        rec.starting = false;
        rec.active = true;
        rec.emittedStart = true;
      } finally {
        resolveInitBody();
      }
      chrome.alarms?.create?.(RECORD_KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
      refreshBadge();
      chrome.runtime.sendMessage({ type: 'changed' }).catch(() => { });
      const sanitizedInit = sanitizeRecordingUrl(currentUrl);
      return {
        recording: true,
        recordingId: rec.recordingId,
        origin: rec.origin,
        urlTemplate: sanitizedInit.urlTemplate,
        queryOrHashRedacted: sanitizedInit.queryOrHashRedacted,
        pathRedacted: sanitizedInit.pathRedacted,
        unsafeUrl: sanitizedInit.unsafeUrl,
        deadline: rec.deadline
      };
    } catch (error) {
      // Wait for full stop/rollback of THIS rec instance (including any late resources
      // resolved right before unwinding) before releasing recordLifecycleByTab.
      await stopRecordingInstance(rec, 'init_failed').catch(() => { });
      throw error;
    }
  } finally {
    if (recordLifecycleByTab.get(tabId) === lifecycle) recordLifecycleByTab.delete(tabId);
    resolveLifecycle();
  }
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
    attached: tabs.has(target.tabId), canAccessOpener: false, browserContextId: 'default', documentVersion: getDocVersion(target.tabId), ...(opener ? { openerId: opener } : {}) };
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
    while (recordLifecycleByTab.has(tabId) || teardownByTab.has(tabId) || detaching.has(tabId)) {
      await Promise.allSettled([recordLifecycleByTab.get(tabId), teardownByTab.get(tabId), detaching.get(tabId)]);
    }
    assertNotRecording(tabId);
    await requireTab(tabId, epoch);
    await chrome.debugger.attach({ tabId }, '1.3');
    try {
      assertNotRecording(tabId);
      await requireTab(tabId, epoch);
    } catch (error) { await chrome.debugger.detach({ tabId }).catch(() => {}); throw error; }
    const session = `ext-${++nextSession}`;
    tabs.set(tabId, { session, last: Date.now(), documentVersion: getDocVersion(tabId) });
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
    case 'DSH.recordStart':
      return startRecording(params);
    case 'DSH.recordStop': {
      const targetTab = params.targetId ? await tabOf(params.targetId).catch(() => null) : null;
      if (targetTab !== null && recordingByTab.has(targetTab)) return stopRecording(targetTab, 'requested');
      const byId = params.recordingId ? [...recordingByTab.values()].find(r => r.recordingId === params.recordingId) : [...recordingByTab.values()][0];
      if (!byId) return { stopped: false };
      return stopRecording(byId.tabId, 'requested');
    }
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
      if (!frame) {
        const id = await tabOf(params.targetId);
        assertNotRecording(id);
        return { sessionId: await attach(id) };
      }
      assertNotRecording(frame.tabId);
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
      const id = await tabOf(params.targetId); assertNotRecording(id); await requireTab(id);
      const tab = await chrome.tabs.update(id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => { });
      return {};
    }
    case 'Target.closeTarget': {
      const id = await tabOf(params.targetId); assertNotRecording(id); await requireTab(id);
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
  // Strict positive-allowlist write fence: while demonstration recording is
  // active on this tab, NO automated tabCommand (main frame or child frame)
  // is allowed to run.
  assertNotRecording(session.tabId);
  const run = (async () => {
    const epoch = accessKey(session.tabId);
    await requireTab(session.tabId, epoch);
    assertNotRecording(session.tabId);
    if (sessions.get(sessionId) !== session) throw new Error('The tab connection ended.');
    if (session.child && ![...frames.values()].some(frame => frame.tabId === session.tabId && frame.child === session.child && visibleFrame(frame.info))) throw new Error('The frame is no longer accessible.');
    const tab = tabs.get(session.tabId);
    if (tab) tab.last = Date.now();
    if (method === 'Page.close' && !session.child) { assertNotRecording(session.tabId); await chrome.tabs.remove(session.tabId); return {}; }
    const debuggee = session.child ? { tabId: session.tabId, sessionId: session.child } : { tabId: session.tabId };
    const send = (name, data) => {
      assertNotRecording(session.tabId);
      if (accessKey(session.tabId) !== epoch || sessions.get(sessionId) !== session) throw new Error('The tab connection ended.');
      return chrome.debugger.sendCommand(debuggee, name, data);
    };
    const result = await dshDebugPolicy.command(method, params ?? {}, async (name, data) => {
      if (session.child || (name !== 'Page.navigate' && name !== 'Input.dispatchMouseEvent')) return send(name, data);
      const doc = tab.documentVersion;
      const live = () => port && allowed && !recordingByTab.has(session.tabId) && tabs.get(session.tabId) === tab && tab.documentVersion === doc &&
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
    }, () => getDocVersion(session.tabId));
    if (accessKey(session.tabId) !== epoch || sessions.get(sessionId) !== session) throw new Error('The tab connection ended.');
    return result;
  })();
  let bucket = inFlightByTab.get(session.tabId);
  if (!bucket) { bucket = new Set(); inFlightByTab.set(session.tabId, bucket); }
  bucket.add(run);
  try { return await run; }
  finally {
    bucket.delete(run);
    if (!bucket.size) inFlightByTab.delete(session.tabId);
  }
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
  for (const tabId of [...recordingByTab.keys()]) await stopRecording(tabId, reason);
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
  if (!version || tabs.size || attaching.size || recordingByTab.size || recordLifecycleByTab.size || teardownByTab.size || !newer(version, chrome.runtime.getManifest().version)) return;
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
    for (const tabId of [...recordingByTab.keys()]) void stopRecording(tabId, 'reset');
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
  const rec = recordingByTab.get(source.tabId);
  if (rec && !source.sessionId) {
    if (Date.now() >= rec.deadline) {
      void stopRecording(source.tabId, 'timeout');
    } else if (method === 'Runtime.executionContextCreated') {
      const ctx = params?.context;
      if (ctx && ctx.id !== undefined && ctx.name === RECORD_WORLD_NAME && ctx.auxData?.frameId === rec.mainFrameId && ctx.auxData?.isDefault === false) {
        rec.isolatedContextIds.add(ctx.id);
      }
    } else if (method === 'Runtime.executionContextDestroyed') {
      if (params?.executionContextId !== undefined) rec.isolatedContextIds.delete(params.executionContextId);
    } else if (method === 'Runtime.executionContextsCleared') {
      rec.isolatedContextIds.clear();
    } else if (method === 'Page.frameNavigated' && params?.frame && !params.frame.parentId) {
      const nextUrl = params.frame.url || '';
      const nextOrigin = dshTabAccess.site(nextUrl);
      if (!nextOrigin || nextOrigin !== rec.origin) {
        void stopRecordingInstance(rec, 'cross_origin');
      } else if (rec.active) {
        const safeNav = sanitizeRecordingUrl(nextUrl);
        emit('DSH.recordingNavigated', {
          recordingId: rec.recordingId,
          targetId: rec.targetId,
          origin: safeNav.origin,
          urlTemplate: safeNav.urlTemplate,
          queryOrHashRedacted: safeNav.queryOrHashRedacted,
          pathRedacted: safeNav.pathRedacted,
          unsafeUrl: safeNav.unsafeUrl
        });
      }
    } else if (method === 'Page.navigatedWithinDocument' && (!params?.frameId || params.frameId === rec.mainFrameId)) {
      const nextUrl = params?.url || '';
      const nextOrigin = dshTabAccess.site(nextUrl);
      if (!nextOrigin || nextOrigin !== rec.origin) {
        void stopRecordingInstance(rec, 'cross_origin');
      } else if (rec.active) {
        const safeNav = sanitizeRecordingUrl(nextUrl);
        emit('DSH.recordingNavigated', {
          recordingId: rec.recordingId,
          targetId: rec.targetId,
          origin: safeNav.origin,
          urlTemplate: safeNav.urlTemplate,
          queryOrHashRedacted: safeNav.queryOrHashRedacted,
          pathRedacted: safeNav.pathRedacted,
          unsafeUrl: safeNav.unsafeUrl
        });
      }
    } else if (method === 'Runtime.bindingCalled' && params?.name === '__wcuRecordEvent') {
      if (rec.active && rec.epoch === accessEpoch && rec.isolatedContextIds.has(params.executionContextId) && dshTabAccess.hasRecordGrant(source.tabId, rec.origin, rec.recordingId)) {
        const rawText = String(params.payload ?? '');
        if (rawText.length <= RECORD_MAX_PAYLOAD_BYTES) {
          const now = Date.now();
          if (now - rec.eventWindowStart >= 1000) { rec.eventWindowStart = now; rec.eventWindowCount = 0; }
          if (rec.totalEvents < RECORD_MAX_EVENTS && rec.eventWindowCount < RECORD_MAX_PER_SEC) {
            rec.totalEvents++;
            rec.eventWindowCount++;
            try {
              const parsed = JSON.parse(rawText);
              if (parsed && parsed.token === rec.nonce) {
                const safePayload = sanitizeRecordingPayload(parsed);
                if (safePayload) emit('DSH.recordingEvent', { recordingId: rec.recordingId, targetId: rec.targetId, event: safePayload });
              }
            } catch { }
          }
        }
      }
    }
  }
  const tab = tabs.get(source.tabId);
  if (!tab) return;
  if (!source.sessionId && method === 'Page.frameNavigated' && params.frame && !params.frame.parentId) {
    // The top document changed. Its successor gets a new isolated cursor
    // context on its first indicator update. Child navigation keeps this one.
    tab.indicatorContext = null;
    bumpDocVersion(source.tabId);
    dshTaskDownloads.forget(source.tabId, emit);
  }
  if (!source.sessionId && method === 'Page.navigatedWithinDocument' && !params?.frameId) {
    bumpDocVersion(source.tabId);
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
  if (recordingByTab.has(source.tabId)) void stopRecording(source.tabId, reason || 'detached');
  // Cancel on the browser's bar detaches every tab at once.
  if (reason === 'canceled_by_user') void userStop(reason);
  forget(source.tabId, reason);
});

setInterval(() => {
  const now = Date.now();
  for (const [tabId, rec] of [...recordingByTab]) {
    if (now >= rec.deadline) void stopRecording(tabId, 'timeout');
  }
  for (const [tabId, tab] of tabs) {
    if (recordingByTab.has(tabId)) continue;
    if (now - tab.last > IDLE_DETACH_MS) void detach(tab.session, 'idle');
    else if (tab.indicatorContext && !tab.renewingCursor) {
      tab.renewingCursor = true;
      void chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
        contextId: tab.indicatorContext, expression: 'globalThis.__dshCursorLease?.renew()'
      }).catch(() => {}).finally(() => { tab.renewingCursor = false; });
    }
  }
}, 2000);

chrome.alarms?.onAlarm?.addListener?.((alarm) => {
  if (alarm?.name !== RECORD_KEEPALIVE_ALARM) return;
  const now = Date.now();
  for (const [tabId, rec] of [...recordingByTab]) {
    if (now >= rec.deadline) void stopRecording(tabId, 'timeout');
  }
  if (!recordingByTab.size) chrome.alarms.clear(RECORD_KEEPALIVE_ALARM).catch(() => { });
});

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
chrome.tabs.onUpdated?.addListener((tabId, change) => {
  if (change && (change.url !== undefined || change.status === 'loading')) {
    bumpDocVersion(tabId);
  }
});
chrome.tabs.onRemoved.addListener(tabId => {
  if (recordingByTab.has(tabId)) void stopRecording(tabId, 'tab_closed');
  docVersions.delete(tabId);
  dshTabAccess.closed(tabId);
  revoked.delete(tabId);
  const targetId = targetIds.get(tabId);
  targetIds.delete(tabId);
  if (discover && targetId) emit('Target.targetDestroyed', { targetId });
});

// Drops every session without telling the plugin (the port is gone).
function dropAll() {
  for (const tabId of [...recordingByTab.keys()]) void stopRecording(tabId, 'disconnected');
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
  post({ type: 'extension-hello', id: chrome.runtime.id, version: chrome.runtime.getManifest().version, tabPolicy: 1, librarySearch: 1, workflowRecording: 1, workflowReplay: 1, userAgent: navigator.userAgent, product: product(), profile });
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
  const status = () => ({ state, allowed, error: hostError, version: chrome.runtime.getManifest().version, tabs: [...tabs.keys()], recording: activeRecordingSummary() });
  if (message?.type === 'status') { reply(status()); return; }
  if (message?.type === 'allow') { void setAllowed(Boolean(message.value)).then(() => reply(status())); return true; }
  if (message?.type === 'stop') { void userStop('popup').then(() => reply(status())); return true; }
  if (message?.type === 'stop-recording') {
    const rec = [...recordingByTab.values()][0];
    if (!rec) { reply(status()); return; }
    void stopRecording(rec.tabId, 'popup_stop_record').then(() => reply(status()));
    return true;
  }
});

const start = () => ready.then(() => { if (allowed) connect(); else setState('paused'); });
dshTabAccess.onRevoke(tabId => {
  revoked.set(tabId, (revoked.get(tabId) ?? 0) + 1);
  const tab = tabs.get(tabId);
  if (tab) void detach(tab.session, 'revoked');
});
dshTabAccess.onRecordRevoke((tabId, reason) => {
  if (recordingByTab.has(tabId)) void stopRecording(tabId, reason || 'revoked');
});
dshBrowserTools.installReconnect(start);
chrome.runtime.onStartup.addListener(start);
chrome.runtime.onInstalled.addListener(start);
void start();
