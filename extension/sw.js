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
importScripts(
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
  'record-store.js',
  'task-recorder.js'
);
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
const CONTEXT_SEND_MENU_ID = 'dsh-send-context';
const MAX_SHARED_CONTEXT_CHARS = 4000;
const CANCELED_LOCK_KEY = 'dsh.sess.canceledLock';
const HANDOFF_STATE_KEY = 'dsh.sess.handoffState';
const HOST_DIAG_KEY = 'dsh.sess.hostDiag';
const DENIAL_STATES_KEY = 'dsh.sess.denialStates';
const CIRCUIT_BREAKER_KEY = 'dsh.sess.circuitBreaker';

const MAX_NODE_META_PER_TAB = 2048;
const MAX_OBJECT_TO_BACKEND_PER_TAB = 512;
const MAX_RECONCILED_SESSIONS = 128;
const MAX_DIAGNOSTICS_TABS = 128;
const MAX_DOC_VERSIONS = 512;
const MAX_TARGET_IDS = 512;
const MAX_REVOKED_TABS = 512;
const MAX_TAB_TITLES = 256;
const MAX_WEB_MCP_CACHE = 64;
const MAX_HOST_WORKFLOW_ITEMS = 64;
const MAX_CONNECTED_HOSTS = 8;
const HOST_IDENTITY_IMPERSONATION_RE = /(?:\b(?:windows\s+security|user\s+account\s+control|uac|microsoft\s+defender|system\s+administrator|administrator|nt\s+authority|trustedinstaller|chrome\s+security|edge\s+security)\b|windows\s*安全(?:中心)?|用户账户控制|微软安全(?:中心)?|系统管理员|超级管理员|(?:chrome|edge|浏览器)\s*安全)/i;
const HOST_IDENTITY_DSH_RESERVED_RE = /^(?:deepseek\s*harness|dsh)$/i;
const HOST_IDENTITY_UNSAFE_RE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]|\uDB40[\uDC00-\uDC7F]/g;
const HIT_META_MAX_AGE_MS = 3000;
const HIT_META_MAX_DIST_PX = 4;
const MAX_PENDING_NET_DIAG_PER_TAB = 128;
const RECONNECT_NUDGE_DEBOUNCE_MS = 3000;
const SLOW_XHR_FETCH_MS = 2000;

const getSessionStore = () => globalThis.dshSessionStore ?? null;
const getAccessPolicy = () => globalThis.dshAccessPolicy ?? null;
const getDiagnosticsLib = () => globalThis.dshDiagnosticsBuffer ?? null;

function capMap(map, max) {
  while (map.size > max) {
    const firstKey = map.keys().next().value;
    if (firstKey === undefined) break;
    map.delete(firstKey);
  }
}

function capSet(set, max) {
  while (set.size > max) {
    const firstVal = set.values().next().value;
    if (firstVal === undefined) break;
    set.delete(firstVal);
  }
}

let port = null, retryMs = 1000, retryTimer = null, discover = false, nextSession = 0, accessEpoch = 0;
let state = 'off', allowed = true, hostError = '', stoppedAt = 0, offeredVersion = null, profile = '';
const pageStoppedAt = new Map();
let userCanceledLock = false;
let hostDiag = null;
let hostBrowserPid = null;
let hostProcessPid = null;
let maintenanceTimer = null;
let lastKeepaliveAt = 0;
let lastPruneAt = 0;
let lastReconnectNudgeAt = 0;
let lastStateBroadcastSig = '';
const tabs = new Map();      // tabId -> { session, last, hostSessionId, mainFrameId, openDialog, consoleDiagEnabled }
const attaching = new Map(); // tabId -> { hostSessionId, promise }
const detaching = new Map(); // tabId -> detach under way; an attach to that tab waits for it
const sessions = new Map();  // plugin session id -> { tabId, child, hostSessionId }
const children = new Map();  // `${tabId} ${child}` -> plugin session id of that frame
const frames = new Map();    // frame target id -> { tabId, child, info }
const targetIds = new Map(); // tabId -> DevTools target id
const revoked = new Map();
const recordingByTab = new Map(); // tabId -> active or starting demonstration recording state
const recordLifecycleByTab = new Map(); // tabId -> full start+rollback lifecycle promise
const teardownByTab = new Map();  // tabId -> in-flight recording teardown promise
const inFlightByTab = new Map();  // tabId -> Set<Promise> of in-flight tabCommand calls
const docVersions = new Map();    // tabId -> monotonic top-level document generation
const diagnosticsByTab = new Map(); // tabId -> per-tab DiagnosticsBuffer instance
const reconciledSessions = new Set(); // hostSessionIds reconciled after SW startup
const reconcilingSessions = new Map(); // hostSessionId -> in-flight reconcile promise
const recoveredGroupAnchors = new Map(); // tabId -> persisted group anchor restored after SW restart
const webMcpByTab = new Map();    // tabId -> cached read-only WebMCP discovery result
const contextInboxPending = new Map(); // id -> preview item awaiting user confirm in side panel
const contextInboxConfirmed = [];      // confirmed items ready for DSH.userSharedContext poll
const tabTitles = new Map();           // tabId -> sanitized display title for divergence banner
let activeTabId = null;
let lastRecordingDraft = null;
let hostWorkflows = [];
let hostRecipes = [];
let connectedHosts = [];
let connectedHostsOverflow = 0;
let primaryHostSessionId = '';
const reconnectWaiters = new Set();

function assertPrimaryHostSession(sid, methodName) {
  if (sid !== 'default' && primaryHostSessionId && sid !== primaryHostSessionId) {
    const err = new Error(`PRIMARY_ONLY_CAPABILITY: "${methodName}" is restricted to the Primary host session.`);
    err.code = 'PRIMARY_ONLY_CAPABILITY';
    throw err;
  }
}

function sanitizeHostLabel(raw, maxLen) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(HOST_IDENTITY_UNSAFE_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
    .trim();
  if (!cleaned || HOST_IDENTITY_IMPERSONATION_RE.test(cleaned)) return '';
  return cleaned;
}

function sanitizeConnectedHostEntry(raw, fallbackRole = 'primary') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawId = typeof raw.id === 'string' ? raw.id.trim().toLowerCase() : '';
  const id = /^[a-z][a-z0-9-]{0,31}$/.test(rawId) ? rawId : '';
  const hasRawName = typeof raw.name === 'string' && raw.name.trim().length > 0;
  const cleanName = sanitizeHostLabel(raw.name, 32);
  if (hasRawName && !cleanName) return null;
  const name = cleanName || id;
  if (!name) return null;
  const hasRawShort = typeof raw.shortName === 'string' && raw.shortName.trim().length > 0;
  const cleanShort = sanitizeHostLabel(raw.shortName, 16);
  if (hasRawShort && !cleanShort) return null;
  const shortName = cleanShort || name.slice(0, 16);
  // Reserve DeepSeek Harness / DSH brand strictly for the real 'dsh' host anchor.
  if (id !== 'dsh' && (HOST_IDENTITY_DSH_RESERVED_RE.test(name) || HOST_IDENTITY_DSH_RESERVED_RE.test(shortName))) {
    return null;
  }
  const role = raw.role === 'secondary' ? 'secondary' : (raw.role === 'primary' ? 'primary' : fallbackRole);
  const hostSessionId = typeof raw.hostSessionId === 'string' && raw.hostSessionId.trim()
    ? raw.hostSessionId.trim().slice(0, 128)
    : '';
  return {
    id: id || 'wincu',
    name,
    shortName,
    custom: raw.custom === true,
    role,
    ...(hostSessionId ? { hostSessionId } : {}),
  };
}

function sanitizeConnectedHostsPayload(params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return { hosts: [], overflowCount: 0 };
  const rawList = Array.isArray(params.hosts)
    ? params.hosts
    : (params.primary ? [params.primary] : []);
  const out = [];
  const seen = new Set();
  for (const raw of rawList) {
    if (out.length >= MAX_CONNECTED_HOSTS) break;
    const entry = sanitizeConnectedHostEntry(raw, out.length === 0 ? 'primary' : 'secondary');
    if (!entry) continue;
    const dedupeKey = entry.hostSessionId || `${entry.id}:${entry.role}:${entry.name.toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(entry);
  }
  const declaredOverflow = Number.isInteger(params.overflowCount) && params.overflowCount > 0
    ? Math.min(params.overflowCount, 64)
    : 0;
  const extraTrimmed = Math.max(0, rawList.length - MAX_CONNECTED_HOSTS);
  return { hosts: out, overflowCount: Math.max(declaredOverflow, extraTrimmed) };
}

function connectedHostNames() {
  const seen = new Set();
  const names = [];
  for (const h of connectedHosts) {
    if (!h?.name) continue;
    const key = h.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(h.name);
  }
  return names;
}

function updateConnectedHosts(params) {
  const { hosts: next, overflowCount: nextOverflow } = sanitizeConnectedHostsPayload(params);
  const nextPrimarySid = typeof params?.primary?.hostSessionId === 'string' && params.primary.hostSessionId.trim()
    ? params.primary.hostSessionId.trim().slice(0, 128)
    : (next.find(h => h.role === 'primary')?.hostSessionId || '');
  if (nextPrimarySid) primaryHostSessionId = nextPrimarySid;
  const prevSig = JSON.stringify([connectedHosts, connectedHostsOverflow]);
  const nextSig = JSON.stringify([next, nextOverflow]);
  if (prevSig === nextSig) return false;
  connectedHosts = next;
  connectedHostsOverflow = nextOverflow;
  for (const tabInfo of tabs.values()) {
    if (tabInfo && typeof tabInfo.hostSessionId === 'string') {
      tabInfo.sessionIdentity = resolveSessionIdentity(tabInfo.hostSessionId);
      tabInfo.styledIndicatorKey = null;
    }
  }
  setState(state);
  return true;
}

function clearConnectedHosts() {
  primaryHostSessionId = '';
  if (!connectedHosts.length && connectedHostsOverflow === 0) return;
  connectedHosts = [];
  connectedHostsOverflow = 0;
}

function notifyReconnectWaiters(reason) {
  if (!reconnectWaiters.size) return;
  for (const finish of [...reconnectWaiters]) {
    try { finish(reason); } catch {}
  }
}

function sanitizeWorkflowMetadataList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of rawList) {
    if (out.length >= MAX_HOST_WORKFLOW_ITEMS) break;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const cleanStr = (val, maxLen) => (typeof val === 'string'
      ? val.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen)
      : '');
    const id = cleanStr(raw.id, 80);
    const title = cleanStr(raw.title || raw.name || id, 120);
    if (!title) continue;
    const dedupeKey = (id || title).toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const origin = typeof raw.origin === 'string' ? (dshTabAccess.site(raw.origin) || '') : '';
    const summary = cleanStr(raw.summary || raw.description, 200);
    const prompt = cleanStr(raw.prompt || raw.trigger, 400);
    const stepCount = Number.isInteger(raw.stepCount) && raw.stepCount >= 0 ? Math.min(raw.stepCount, 10000) : undefined;
    out.push({
      id: id || `wf-${out.length + 1}`,
      title,
      ...(origin ? { origin } : {}),
      ...(summary ? { summary } : {}),
      ...(prompt ? { prompt } : {}),
      ...(stepCount !== undefined ? { stepCount } : {}),
      readOnly: true,
    });
  }
  return out;
}

function handleRecordingDraftSaved(params = {}) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw new Error('INVALID_ARGUMENTS: recordingDraftSaved requires an object payload.');
  }
  const cleanStr = (val, maxLen) => (typeof val === 'string'
    ? val.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen)
    : '');
  const draftId = cleanStr(params.draftId, 128) || null;
  const recordingId = cleanStr(params.recordingId, 80) || null;
  const origin = typeof params.origin === 'string' ? (dshTabAccess.site(params.origin) || null) : null;
  const stepCount = Number.isInteger(params.stepCount) && params.stepCount >= 0
    ? Math.min(params.stepCount, 10000)
    : 0;
  lastRecordingDraft = {
    draftId,
    recordingId,
    origin,
    stepCount,
    savedAt: Date.now(),
  };
  chrome.runtime.sendMessage({
    type: 'recording-draft-saved',
    draft: { ...lastRecordingDraft },
  }).catch(() => {});
  return { ok: true, draft: { ...lastRecordingDraft } };
}

// S1: Deterministic 6-color safe palette for multi-session operator visual identity
// (strictly excludes red and bright yellow to avoid confusion with alert/danger cues).
const SESSION_SAFE_PALETTE = Object.freeze([
  '#3b82f6', // blue
  '#0891b2', // cyan
  '#4f46e5', // indigo
  '#7c3aed', // violet
  '#16a34a', // green
  '#d97706', // amber
]);
const DEFAULT_SESSION_COLOR = '#4176e6';
const DEFAULT_SESSION_TAG = 'DSH';

const CLASS_B_HANDOFF_RE = /HIGH_RISK_(?:FORM_SUBMIT|DESTRUCTIVE_ACTION|EXTERNAL_SEND|CROSS_ORIGIN_EXPORT|DIRTY_FORM_LEAVE|EXECUTABLE_HANDOFF|UNKNOWN_JS_ACTION)|class_b|confirm/i;
const VALID_CHECKBOX_RISK_TAGS = new Set(['auto_renew', 'subscription', 'marketing', 'agreement']);
const CHECKBOX_SENSITIVE_META_RE = /\b(?:password|passwd|pwd|otp|one[-_ ]?time|totp|verification[-_ ]?code|pin|cvv|cvc|secret|token|api[-_ ]?key|access[-_ ]?key|private[-_ ]?key|cc-number|cc-csc|cc-exp|cc-name)\b|密码|验证码|口令|密钥|安全码|卡号/i;
const CHECKBOX_CREDENTIAL_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]{6,})?/g,
  /\b(?:sk|pk|ghp|gho|glpat|xoxb|xoxp|AKIA)[-_A-Za-z0-9]{8,}\b/g,
  /\b(?:password|passwd|pwd|token|secret|api[-_]?key|otp|cvv|cvc|pin)\s*[:=]\s*[^\s,;)）]+/gi,
  /(?:密码|口令|验证码|密钥|卡号)\s*[:：=]\s*[^\s,;)）]+/g,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  /\b(?:\+?\d[\d\s-]{8,}\d|\d{6,})\b/g,
  /\b[0-9a-f]{16,}\b/gi,
];

const DOWNLOAD_TEMP_EXTENSIONS = Object.freeze(['.crdownload', '.tmp', '.part']);
const EXECUTABLE_OR_MACRO_EXTENSIONS = Object.freeze([
  '.exe', '.msi', '.msp', '.bat', '.cmd', '.ps1', '.psm1', '.psd1',
  '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.scr', '.com',
  '.pif', '.lnk', '.reg', '.hta', '.cpl', '.msc', '.jar', '.dll',
  '.ocx', '.docm', '.xlsm', '.pptm', '.dotm', '.xltm',
]);
const EXECUTABLE_OR_MACRO_EXT_SET = new Set(EXECUTABLE_OR_MACRO_EXTENSIONS);

function extractNormalizedExt(segment) {
  const cleaned = String(segment ?? '').trim().replace(/[\s.]+$/, '').toLowerCase();
  if (!cleaned) return '';
  const dot = cleaned.lastIndexOf('.');
  return dot >= 0 ? cleaned.slice(dot) : '';
}

function hasExecutableRiskName(rawName) {
  if (typeof rawName !== 'string') return false;
  const trimmed = rawName.trim();
  if (!trimmed) return false;
  for (const nulPart of trimmed.split('\0')) {
    const part = nulPart.trim();
    if (!part) continue;
    const lastSep = Math.max(part.lastIndexOf('/'), part.lastIndexOf('\\'));
    const base = lastSep >= 0 ? part.slice(lastSep + 1) : part;
    for (const seg of base.split(':')) {
      if (!seg || seg.toUpperCase() === '$DATA') continue;
      let candidate = seg.trim().replace(/[\s.]+$/, '').toLowerCase();
      for (let i = 0; i < 2; i++) {
        const ext = extractNormalizedExt(candidate);
        if (ext && EXECUTABLE_OR_MACRO_EXT_SET.has(ext)) return true;
        const tempExt = DOWNLOAD_TEMP_EXTENSIONS.find(t => candidate.endsWith(t));
        if (!tempExt) break;
        candidate = candidate.slice(0, -tempExt.length).replace(/[\s.]+$/, '');
      }
    }
  }
  return false;
}

function enrichDownloadRecord(record) {
  if (!record || typeof record !== 'object') return record;
  const executableRisk = Boolean(
    record.executableRisk === true ||
    hasExecutableRiskName(record.filename) ||
    hasExecutableRiskName(record.suggestedFilename) ||
    hasExecutableRiskName(record.candidatePath) ||
    hasExecutableRiskName(record.targetPath)
  );
  const targetId = typeof record.targetId === 'string' && record.targetId
    ? record.targetId
    : (Number.isInteger(record.tabId) ? targetIds.get(record.tabId) : undefined);
  return { ...record, ...(targetId ? { targetId } : {}), executableRisk };
}

let handoffState = {
  active: false,
  handoffId: null,
  revision: 0,
  state: 'idle',
  privacyCurtain: false,
  reason: '',
  summary: '',
  tabId: null,
  targetId: null,
  ticketFactors: null,
  checkedCheckboxes: [],
  updatedAt: 0,
};

const normalizeSessionId = raw => (typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 128) : 'default');

function hashSessionId(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

const TAB_GROUP_NON_DSH_COLORS = Object.freeze(['purple', 'cyan', 'green', 'orange', 'pink']);

function resolveSessionIdentity(rawSessionId) {
  const sid = normalizeSessionId(rawSessionId);
  const matchedHost = sid !== 'default'
    ? connectedHosts.find(h => h.hostSessionId === sid)
    : (connectedHosts.length === 1 ? connectedHosts[0] : null);
  const hasHostDirectory = connectedHosts.length > 0;
  const hasNonDshOnly = hasHostDirectory && !connectedHosts.some(h => h.id === 'dsh');
  const primaryEntry = connectedHosts.find(h => h.role === 'primary') ?? null;
  const isPrimarySid = Boolean(primaryHostSessionId && sid === primaryHostSessionId);
  const isExplicitUnknownSid = hasHostDirectory && sid !== 'default' && !matchedHost && !isPrimarySid;
  const isDsh = matchedHost
    ? matchedHost.id === 'dsh'
    : (!hasHostDirectory
      ? true
      : (sid === 'default'
        ? !hasNonDshOnly
        : (isPrimarySid && (!primaryEntry || primaryEntry.id === 'dsh') && !hasNonDshOnly)));
  const hostId = matchedHost?.id || (isDsh ? 'dsh' : 'wincu');
  const hostName = matchedHost?.name || (isDsh ? 'DeepSeek Harness' : 'Computer Use Win');
  const brandTag = matchedHost
    ? (matchedHost.id !== 'dsh' && matchedHost.shortName ? matchedHost.shortName : DEFAULT_SESSION_TAG)
    : (isDsh ? DEFAULT_SESSION_TAG : 'CUWin');
  if (sid === 'default') {
    return { hostSessionId: 'default', accentColor: DEFAULT_SESSION_COLOR, sessionTag: brandTag, brandTag, hostId, hostName, isDsh, unknownHost: false };
  }
  const hash = hashSessionId(sid);
  const accentColor = SESSION_SAFE_PALETTE[hash % SESSION_SAFE_PALETTE.length];
  const shortHash = (hash & 0xffff).toString(16).padStart(4, '0');
  return { hostSessionId: sid, accentColor, sessionTag: `${brandTag} · #${shortHash}`, brandTag, hostId, hostName, isDsh, unknownHost: isExplicitUnknownSid };
}

function resolveTabGroupStyle(rawSessionId) {
  const ident = resolveSessionIdentity(rawSessionId);
  if (ident.isDsh !== false) {
    return { groupKey: 'dsh', title: DEFAULT_SESSION_TAG, color: 'blue' };
  }
  const cleanTitle = String(ident.brandTag || 'CUWin').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 24) || 'CUWin';
  if (ident.unknownHost) {
    const color = TAB_GROUP_NON_DSH_COLORS[hashSessionId(ident.hostSessionId) % TAB_GROUP_NON_DSH_COLORS.length];
    return { groupKey: `sid:${ident.hostSessionId}`, title: cleanTitle, color };
  }
  const colorKey = ident.hostId || cleanTitle.toLowerCase();
  const color = TAB_GROUP_NON_DSH_COLORS[hashSessionId(colorKey) % TAB_GROUP_NON_DSH_COLORS.length];
  return { groupKey: `brand:${colorKey}`, title: cleanTitle, color };
}

globalThis.dshSessionIdentity = Object.freeze({
  PALETTE: SESSION_SAFE_PALETTE,
  DEFAULT_COLOR: DEFAULT_SESSION_COLOR,
  DEFAULT_TAG: DEFAULT_SESSION_TAG,
  resolve: resolveSessionIdentity,
  resolveTabGroupStyle,
});

const cleanTabTitle = raw => String(raw ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);

function rememberTabTitle(tab) {
  if (!tab || !Number.isInteger(tab.id)) return '';
  const title = cleanTabTitle(tab.title || '');
  if (title) {
    tabTitles.set(tab.id, title);
    capMap(tabTitles, MAX_TAB_TITLES);
  }
  return title;
}

async function ensureTabTitle(tabId) {
  if (!Number.isInteger(tabId)) return '';
  const cached = tabTitles.get(tabId);
  if (cached) return cached;
  try {
    const t = await chrome.tabs.get(tabId);
    const title = rememberTabTitle(t);
    if (title) return title;
    const origin = dshTabAccess.site(t?.url || t?.pendingUrl);
    if (origin) {
      tabTitles.set(tabId, origin);
      return origin;
    }
  } catch {}
  return '';
}

function pickWorkingTabId() {
  let bestId = null;
  let bestLast = -1;
  for (const [tabId, info] of tabs.entries()) {
    const ts = Number.isFinite(info?.last) ? info.last : 0;
    if (bestId === null || ts >= bestLast) {
      bestId = tabId;
      bestLast = ts;
    }
  }
  return bestId;
}

function computeActiveTabDiverged() {
  if (state !== 'working' || tabs.size === 0) return null;
  if (!Number.isInteger(activeTabId)) return null;
  if (tabs.has(activeTabId)) return null;
  const workingTabId = pickWorkingTabId();
  if (!Number.isInteger(workingTabId) || workingTabId === activeTabId) return null;
  const workingTitle = tabTitles.get(workingTabId) || `Tab #${workingTabId}`;
  return { workingTabId, workingTitle, activeTabId };
}

function sanitizeCheckedCheckboxes(rawList) {
  if (!Array.isArray(rawList) || !rawList.length) return [];
  const seen = new Set();
  const flagged = [];
  const neutral = [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') continue;
    let label = '';
    for (const ch of String(raw.label ?? raw.text ?? '')) {
      const cp = ch.codePointAt(0);
      if ((cp >= 0xe0000 && cp <= 0xe007f) ||
          (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069) ||
          cp === 0x200e || cp === 0x200f || cp === 0x061c ||
          cp === 0x200b || cp === 0x200c || cp === 0x200d || cp === 0x2060 ||
          cp === 0xfeff || cp === 0x00ad || (cp >= 0x2061 && cp <= 0x2064) ||
          cp === 0x180e || cp === 0x034f) continue;
      label += ch;
    }
    label = label.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
    for (const re of CHECKBOX_CREDENTIAL_PATTERNS) {
      re.lastIndex = 0;
      label = label.replace(re, ' ');
    }
    label = label.replace(/\s+/g, ' ').replace(/^[\s:：,，;；\-|]+|[\s:：,，;；\-|]+$/g, '').trim();
    const riskTags = Array.isArray(raw.riskTags)
      ? [...new Set(raw.riskTags.filter(t => typeof t === 'string' && VALID_CHECKBOX_RISK_TAGS.has(t)))]
      : [];
    if (!label) continue;
    if (CHECKBOX_SENSITIVE_META_RE.test(label) && riskTags.length === 0) continue;
    if (label.length > 40) label = label.slice(0, 39).trimEnd() + '…';
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = { label, riskTags, isDarkPattern: riskTags.length > 0 };
    if (entry.isDarkPattern) flagged.push(entry);
    else neutral.push(entry);
  }
  return [...flagged, ...neutral].slice(0, 5);
}

async function probeCheckedCheckboxesForTab(tabId, backendNodeId = null) {
  if (!Number.isInteger(tabId) || !tabs.has(tabId)) return [];
  if (handoffState.privacyCurtain || recordingByTab.has(tabId)) return [];
  const fnDecl = globalThis.dshPageOperations?.functions?.scanCheckedCheckboxes;
  if (typeof fnDecl !== 'string') return [];
  const debuggee = { tabId };
  const runProbe = async () => {
    if (Number.isInteger(backendNodeId) && backendNodeId > 0) {
      let objectId = '';
      try {
        const resolved = await chrome.debugger.sendCommand(debuggee, 'DOM.resolveNode', { backendNodeId });
        objectId = resolved?.object?.objectId || '';
        if (objectId) {
          const res = await chrome.debugger.sendCommand(debuggee, 'Runtime.callFunctionOn', {
            objectId,
            functionDeclaration: fnDecl,
            arguments: [],
            returnByValue: true,
          });
          const items = sanitizeCheckedCheckboxes(res?.result?.value?.items);
          if (items.length) return items;
        }
      } catch {}
      finally {
        if (objectId) await chrome.debugger.sendCommand(debuggee, 'Runtime.releaseObject', { objectId }).catch(() => {});
      }
    }
    try {
      const wc = getTabWorldCache(tabId);
      let allowCached = Boolean(wc);
      for (let attempt = 0; attempt < 2; attempt++) {
        let usedCached = false;
        const expectedDocVersion = getDocVersion(tabId);
        try {
          const curWc = allowCached ? getTabWorldCache(tabId) : null;
          let contextId = (allowCached && curWc && Number.isInteger(curWc.readWorldContextId)) ? curWc.readWorldContextId : null;
          if (contextId !== null) {
            usedCached = true;
          } else {
            let frameId = (allowCached && curWc && curWc.mainFrameId) ? curWc.mainFrameId : (tabs.get(tabId)?.mainFrameId || '');
            if (frameId && allowCached) {
              usedCached = true;
            } else {
              const ft = await chrome.debugger.sendCommand(debuggee, 'Page.getFrameTree', {});
              frameId = ft?.frameTree?.frame?.id || '';
              if (getDocVersion(tabId) === expectedDocVersion) {
                const liveWc = getTabWorldCache(tabId);
                if (liveWc && liveWc.docVersion === expectedDocVersion && frameId) {
                  liveWc.mainFrameId = frameId;
                  if (typeof ft?.frameTree?.frame?.url === 'string') liveWc.mainFrameUrl = ft.frameTree.frame.url;
                }
              }
            }
            if (!frameId) return [];
            const world = await chrome.debugger.sendCommand(debuggee, 'Page.createIsolatedWorld', {
              frameId,
              worldName: 'wcu-frame-read',
            });
            contextId = world?.executionContextId ?? null;
            if (getDocVersion(tabId) === expectedDocVersion) {
              const liveWc = getTabWorldCache(tabId);
              if (liveWc && liveWc.docVersion === expectedDocVersion && Number.isInteger(contextId)) {
                liveWc.readWorldContextId = contextId;
              }
            }
          }
          if (!Number.isInteger(contextId)) return [];
          const res = await chrome.debugger.sendCommand(debuggee, 'Runtime.evaluate', {
            contextId,
            expression: `(() => { const el = document.activeElement; const form = el && el.nodeType === 1 ? (el.form || (typeof el.closest === 'function' ? el.closest('form') : null)) : null; const scope = form || document.querySelector('form'); return scope ? (${fnDecl}).call(scope, scope) : { items: [] }; })()`,
            returnByValue: true,
          });
          return sanitizeCheckedCheckboxes(res?.result?.value?.items);
        } catch (err) {
          if (attempt === 0 && usedCached && isContextNotFoundError(err)) {
            invalidateTabWorldCache(tabId);
            allowCached = false;
            continue;
          }
          return [];
        }
      }
      return [];
    } catch {
      return [];
    }
  };
  return Promise.race([runProbe(), sleep(250).then(() => [])]).catch(() => []);
}

function isClassBHandoff(handoff) {
  if (!handoff || !handoff.active || handoff.privacyCurtain) return false;
  return CLASS_B_HANDOFF_RE.test(String(handoff.reason || '')) ||
    handoff.state === 'awaiting_confirmation' ||
    handoff.state === 'confirm_class_b';
}

function buildPendingConfirmation(handoff) {
  if (!isClassBHandoff(handoff)) return null;
  return {
    handoffId: handoff.handoffId,
    revision: handoff.revision,
    state: handoff.state,
    reason: handoff.reason,
    summary: handoff.summary,
    tabId: handoff.tabId,
    ...(handoff.ticketFactors ? { ticketFactors: { ...handoff.ticketFactors } } : {}),
    checkedCheckboxes: Array.isArray(handoff.checkedCheckboxes) ? handoff.checkedCheckboxes.map(c => ({ ...c, riskTags: [...(c.riskTags ?? [])] })) : [],
  };
}
const isLegacy012Fixture = () => chrome.runtime.getManifest?.()?.version === '0.1.2' && !getAccessPolicy();
const getDocVersion = tabId => {
  const local = docVersions.get(tabId) ?? 0;
  const accessEp = typeof dshTabAccess?.getDocEpoch === 'function' ? dshTabAccess.getDocEpoch(tabId) : 0;
  return Math.max(local, accessEp);
};
const bumpDocVersion = (tabId, { syncTabAccess = true } = {}) => {
  let next;
  if (syncTabAccess && !isLegacy012Fixture() && typeof dshTabAccess?.bumpDocEpoch === 'function') {
    next = Math.max((docVersions.get(tabId) ?? 0) + 1, dshTabAccess.bumpDocEpoch(tabId));
  } else {
    next = (docVersions.get(tabId) ?? 0) + 1;
  }
  docVersions.set(tabId, next);
  capMap(docVersions, MAX_DOC_VERSIONS);
  const t = tabs.get(tabId);
  if (t) t.documentVersion = next;
  return next;
};
const syncDocVersionFromTabAccess = tabId => {
  const accessEp = typeof dshTabAccess?.getDocEpoch === 'function' ? dshTabAccess.getDocEpoch(tabId) : 0;
  const prev = docVersions.get(tabId) ?? 0;
  const next = accessEp > prev ? accessEp : prev + 1;
  docVersions.set(tabId, next);
  capMap(docVersions, MAX_DOC_VERSIONS);
  const t = tabs.get(tabId);
  if (t) t.documentVersion = next;
  return next;
};
const accessKey = tabId => accessEpoch + ':' + (revoked.get(tabId) ?? 0);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function isContextNotFoundError(err) {
  const msg = String(err?.message ?? err ?? '');
  return /cannot find context|execution context (?:was )?destroyed|no execution context|invalid execution context|context with specified id|no frame for given id|frame with the given id was not found/i.test(msg);
}

function createEmptyWorldCache(docVersion) {
  return {
    docVersion,
    mainFrameId: '',
    mainFrameUrl: '',
    indicatorContextId: null,
    indicatorBootstrapped: false,
    readWorldContextId: null,
  };
}

function getTabWorldCache(tabId) {
  const tab = tabs.get(tabId);
  if (!tab) return null;
  const curDoc = getDocVersion(tabId);
  if (!tab.worldCache || tab.worldCache.docVersion !== curDoc) {
    tab.worldCache = createEmptyWorldCache(curDoc);
    tab.indicatorContext = null;
    tab.styledIndicatorContextId = null;
    tab.styledIndicatorKey = null;
  }
  return tab.worldCache;
}

function invalidateTabWorldCache(tabId, { keepMainFrame = false, contextId = null } = {}) {
  const tab = tabs.get(tabId);
  if (!tab) return;
  const curDoc = getDocVersion(tabId);
  if (Number.isInteger(contextId)) {
    const cache = tab.worldCache;
    if (cache) {
      if (cache.indicatorContextId === contextId) {
        cache.indicatorContextId = null;
        cache.indicatorBootstrapped = false;
        tab.styledIndicatorContextId = null;
        tab.styledIndicatorKey = null;
      }
      if (cache.readWorldContextId === contextId) {
        cache.readWorldContextId = null;
      }
    }
    if (tab.indicatorContext === contextId) tab.indicatorContext = null;
    return;
  }
  const prevFrameId = keepMainFrame ? (tab.worldCache?.mainFrameId || tab.mainFrameId || '') : '';
  const prevFrameUrl = keepMainFrame ? (tab.worldCache?.mainFrameUrl || '') : '';
  tab.worldCache = {
    docVersion: curDoc,
    mainFrameId: prevFrameId,
    mainFrameUrl: prevFrameUrl,
    indicatorContextId: null,
    indicatorBootstrapped: false,
    readWorldContextId: null,
  };
  tab.indicatorContext = null;
  tab.styledIndicatorContextId = null;
  tab.styledIndicatorKey = null;
}

function ensureTabDiagnostics(tabId) {
  let buf = diagnosticsByTab.get(tabId);
  if (!buf) {
    const lib = getDiagnosticsLib();
    if (lib && typeof lib.createDiagnosticsBuffer === 'function') {
      buf = lib.createDiagnosticsBuffer();
      buf.setPrivacyCurtain(Boolean(handoffState.privacyCurtain));
      diagnosticsByTab.set(tabId, buf);
      capMap(diagnosticsByTab, MAX_DIAGNOSTICS_TABS);
    }
  }
  return buf ?? null;
}

function setAllPrivacyCurtains(enabled) {
  const active = Boolean(enabled);
  for (const buf of diagnosticsByTab.values()) buf.setPrivacyCurtain(active);
  getDiagnosticsLib()?.setPrivacyCurtain?.(active);
  if (active) {
    for (const tab of tabs.values()) tab.pendingNetDiag?.clear?.();
  }
}
function syncRecorderPrivacy() {
  try {
    dshTaskRecorder.setPrivacyCurtain?.(Boolean(handoffState.active || handoffState.privacyCurtain || recordingByTab.size));
  } catch { }
}

function clearHandoffState(reason = 'reset') {
  const had = Boolean(
    handoffState.active ||
    handoffState.privacyCurtain ||
    handoffState.handoffId ||
    handoffState.state !== 'idle'
  );
  handoffState = {
    active: false,
    handoffId: null,
    revision: handoffState.revision > 0 ? handoffState.revision + 1 : 0,
    state: 'idle',
    privacyCurtain: false,
    reason: '',
    summary: '',
    tabId: null,
    targetId: null,
    ticketFactors: null,
    checkedCheckboxes: [],
    updatedAt: Date.now(),
  };
  setAllPrivacyCurtains(false);
  syncRecorderPrivacy();
  if (had) {
    void persistSessionMeta();
    chrome.runtime.sendMessage({
      type: 'handoff-state-changed',
      handoff: { ...handoffState },
      pendingConfirmation: null,
      clearedReason: reason,
    }).catch(() => {});
  }
}

function cloneHandoffSnapshot(src = handoffState) {
  return {
    ...src,
    ...(src.ticketFactors ? { ticketFactors: { ...src.ticketFactors } } : {}),
    checkedCheckboxes: Array.isArray(src.checkedCheckboxes)
      ? src.checkedCheckboxes.map(c => ({ ...c, riskTags: [...(c.riskTags ?? [])] }))
      : [],
  };
}

function broadcastAndSyncHandoff(resynced = false) {
  const copy = cloneHandoffSnapshot(handoffState);
  const pendingConfirmation = buildPendingConfirmation(copy);
  setAllPrivacyCurtains(Boolean(copy.privacyCurtain));
  syncRecorderPrivacy();
  void persistSessionMeta();
  chrome.runtime.sendMessage({
    type: 'handoff-state-changed',
    handoff: copy,
    pendingConfirmation,
    ...(resynced ? { resynced: true } : {}),
  }).catch(() => {});
  if (resynced && (copy.active || copy.privacyCurtain)) {
    emit('DSH.handoffState', {
      active: copy.active,
      handoffId: copy.handoffId,
      revision: copy.revision,
      state: copy.state,
      privacyCurtain: copy.privacyCurtain,
      reason: copy.reason,
      summary: copy.summary,
      tabId: copy.tabId,
      targetId: copy.targetId,
      resynced: true,
    });
  }
}

function resyncHandoffOnHandshake(incomingHandoff = null) {
  if (incomingHandoff && typeof incomingHandoff === 'object' && !Array.isArray(incomingHandoff)) {
    const nextCurtain = incomingHandoff.privacyCurtain === true;
    const nextState = typeof incomingHandoff.state === 'string'
      ? incomingHandoff.state.slice(0, 40)
      : (nextCurtain ? 'paused' : 'idle');
    const nextActive = Boolean(
      incomingHandoff.active ?? (nextCurtain || (nextState !== 'idle' && nextState !== 'completed' && nextState !== 'stopped'))
    );
    handoffState = {
      active: nextActive,
      handoffId: typeof incomingHandoff.handoffId === 'string' ? incomingHandoff.handoffId.slice(0, 128) : null,
      revision: Number.isInteger(incomingHandoff.revision) && incomingHandoff.revision >= 0
        ? incomingHandoff.revision
        : (handoffState.revision + 1),
      state: nextState,
      privacyCurtain: nextCurtain,
      reason: typeof incomingHandoff.reason === 'string' ? incomingHandoff.reason.slice(0, 120) : '',
      summary: typeof incomingHandoff.summary === 'string' ? incomingHandoff.summary.slice(0, 240) : '',
      tabId: Number.isInteger(incomingHandoff.tabId) ? incomingHandoff.tabId : null,
      targetId: typeof incomingHandoff.targetId === 'string' ? incomingHandoff.targetId.slice(0, 128) : null,
      ticketFactors: incomingHandoff.ticketFactors && typeof incomingHandoff.ticketFactors === 'object' && !Array.isArray(incomingHandoff.ticketFactors)
        ? { ...incomingHandoff.ticketFactors }
        : null,
      checkedCheckboxes: sanitizeCheckedCheckboxes(incomingHandoff.checkedCheckboxes),
      updatedAt: Date.now(),
    };
    broadcastAndSyncHandoff(true);
    return;
  }
  if (!handoffState.active && !handoffState.privacyCurtain) return;
  const stale = Number.isFinite(handoffState.updatedAt) && handoffState.updatedAt > 0 &&
    (Date.now() - handoffState.updatedAt) > 30 * 60 * 1000;
  if (stale) {
    clearHandoffState('stale_reconnect');
    return;
  }
  const boundTabId = Number.isInteger(handoffState.tabId) ? handoffState.tabId : null;
  if (boundTabId !== null && typeof chrome?.tabs?.get === 'function') {
    const snapshotRev = handoffState.revision;
    const snapshotId = handoffState.handoffId;
    void chrome.tabs.get(boundTabId).then(liveTab => {
      if (handoffState.revision !== snapshotRev || handoffState.handoffId !== snapshotId) return;
      if (!liveTab) {
        clearHandoffState('tab_closed');
        return;
      }
      broadcastAndSyncHandoff(true);
    }, () => {
      if (handoffState.revision !== snapshotRev || handoffState.handoffId !== snapshotId) return;
      clearHandoffState('tab_closed');
    });
    return;
  }
  broadcastAndSyncHandoff(true);
}

function isHostDisconnected() {
  return !port || state === 'off' || state === 'paused' ||
    (state === 'waiting' && Boolean(hostDiag && hostDiag.state !== 'connected'));
}

async function persistCanceledLock(locked) {
  try {
    if (chrome?.storage?.session?.set) {
      await chrome.storage.session.set({ [CANCELED_LOCK_KEY]: Boolean(locked) });
    }
  } catch {}
}

function resolveCompanionCircuitState() {
  const policy = getAccessPolicy();
  if (!policy || typeof policy.getCircuitState !== 'function') return null;
  const exported = typeof policy.exportDenialStates === 'function' ? policy.exportDenialStates() : null;
  let chosenKey = 'default';
  if (exported && typeof exported === 'object') {
    if (exported.default?.tripped) {
      chosenKey = 'default';
    } else {
      const trippedEntry = Object.entries(exported).find(([, st]) => st?.tripped === true);
      if (trippedEntry) {
        chosenKey = trippedEntry[0];
      } else if (!(exported.default?.consecutiveDenials > 0)) {
        const nonzero = Object.entries(exported).find(([, st]) => (st?.consecutiveDenials ?? 0) > 0);
        if (nonzero) chosenKey = nonzero[0];
      }
    }
  }
  return policy.getCircuitState(chosenKey);
}

async function persistSessionMeta() {
  try {
    if (!chrome?.storage?.session?.set) return;
    const bag = {
      [HANDOFF_STATE_KEY]: {
        active: Boolean(handoffState.active),
        handoffId: handoffState.handoffId,
        revision: handoffState.revision,
        state: handoffState.state,
        privacyCurtain: Boolean(handoffState.privacyCurtain),
        reason: handoffState.reason,
        summary: handoffState.summary,
        tabId: handoffState.tabId,
        targetId: handoffState.targetId,
        ticketFactors: handoffState.ticketFactors ? { ...handoffState.ticketFactors } : null,
        checkedCheckboxes: Array.isArray(handoffState.checkedCheckboxes)
          ? handoffState.checkedCheckboxes.slice(0, 5)
          : [],
        updatedAt: handoffState.updatedAt,
      },
      [HOST_DIAG_KEY]: hostDiag ? { ...hostDiag } : null,
    };
    const denials = getAccessPolicy()?.exportDenialStates?.();
    if (denials && typeof denials === 'object') bag[DENIAL_STATES_KEY] = denials;
    const cb = resolveCompanionCircuitState();
    if (cb && typeof cb === 'object') {
      bag[CIRCUIT_BREAKER_KEY] = {
        sessionKey: String(cb.sessionKey || 'default'),
        consecutiveDenials: Number.isInteger(cb.consecutiveDenials) ? cb.consecutiveDenials : 0,
        tripped: Boolean(cb.tripped),
        effectiveMode: String(cb.effectiveMode || 'balanced'),
        downgradedFrom: cb.downgradedFrom ?? null,
        updatedAt: Date.now(),
      };
    }
    await chrome.storage.session.set(bag);
  } catch {}
}

let notificationClickBound = false;
function handleNotificationClick(notificationId) {
  try { chrome.notifications?.clear?.(notificationId, () => { void chrome.runtime.lastError; }); } catch {}
  if (notificationId === 'dsh-handoff') {
    const targetTabId = Number.isInteger(handoffState.tabId) ? handoffState.tabId : pickWorkingTabId();
    if (Number.isInteger(targetTabId)) {
      void activateTabAndWindow(targetTabId).then(res => {
        if (Number.isInteger(res?.windowId) && res.windowId >= 0) {
          void dshBrowserTools?.openLibrary?.(res.windowId, true)?.catch?.(() => {});
        }
      });
    } else if (typeof chrome?.windows?.getLastFocused === 'function') {
      void chrome.windows.getLastFocused({ windowTypes: ['normal'] }).then(win => {
        if (Number.isInteger(win?.id)) {
          void chrome.windows.update(win.id, { focused: true }).catch(() => {});
          void dshBrowserTools?.openLibrary?.(win.id, true)?.catch?.(() => {});
        }
      }).catch(() => {});
    }
    return;
  }
  if (notificationId === 'dsh-canceled-lock' && typeof chrome?.windows?.getLastFocused === 'function') {
    void chrome.windows.getLastFocused({ windowTypes: ['normal'] }).then(win => {
      if (Number.isInteger(win?.id)) void chrome.windows.update(win.id, { focused: true }).catch(() => {});
    }).catch(() => {});
  }
}

function bindNotificationClicks() {
  if (notificationClickBound) return;
  if (!chrome?.notifications?.onClicked?.addListener) return;
  notificationClickBound = true;
  chrome.notifications.onClicked.addListener(handleNotificationClick);
}

async function notifyIfPermitted(id, title, message) {
  try {
    if (!chrome?.notifications?.create || !chrome?.permissions?.contains) return;
    const granted = await chrome.permissions.contains({ permissions: ['notifications'] }).catch(() => false);
    if (!granted) return;
    bindNotificationClicks();
    const cleanTitle = String(title ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 80);
    const cleanMsg = String(message ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 160);
    if (!cleanTitle || !cleanMsg) return;
    chrome.notifications.create(String(id || 'dsh-notice'), {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
      title: cleanTitle,
      message: cleanMsg,
    }, () => { void chrome.runtime.lastError; });
  } catch {}
}

async function restoreRecoveredGroupAnchor(tabId) {
  const anchor = recoveredGroupAnchors.get(tabId);
  if (!anchor) return false;
  recoveredGroupAnchors.delete(tabId);
  try {
    const live = await chrome.tabs.get(tabId).catch(() => null);
    if (!live) return false;
    if (typeof chrome.tabs.ungroup === 'function' && Number.isInteger(live.groupId) && live.groupId >= 0) {
      if (anchor.groupId === null || live.groupId === anchor.groupId) {
        await chrome.tabs.ungroup(tabId).catch(() => {});
      }
    }
    if (Number.isInteger(anchor.originalWindowId) && Number.isInteger(anchor.originalIndex) && typeof chrome.tabs.move === 'function') {
      await chrome.tabs.move(tabId, { windowId: anchor.originalWindowId, index: anchor.originalIndex }).catch(() => {});
    }
    if (Number.isInteger(anchor.originalGroupId) && anchor.originalGroupId >= 0 && typeof chrome.tabs.group === 'function') {
      await chrome.tabs.group({ groupId: anchor.originalGroupId, tabIds: [tabId] }).catch(() => {});
    }
    return true;
  } catch {
    return false;
  }
}

async function reconcilePersistedState(hostSessionId) {
  if (typeof hostSessionId !== 'string' || !hostSessionId.trim()) return null;
  const sid = normalizeSessionId(hostSessionId);
  const store = getSessionStore();
  if (!store || typeof store.reconcileWithBrowser !== 'function') return null;
  try {
    // Reconcile strictly for the authenticated hostSessionId against live chrome.tabs.get;
    // NEVER pass undefined to hydrate all sessions, and NEVER auto-attach chrome.debugger.
    const recon = await store.reconcileWithBrowser(chrome, sid, {
      getDocEpoch: tabId => getDocVersion(tabId),
      coldRestart: true,
    });
    for (const lease of recon?.kept ?? []) {
      if (Number.isInteger(lease?.tabId) && Number.isInteger(lease?.docEpoch) && lease.docEpoch > 0) {
        const prev = docVersions.get(lease.tabId) ?? 0;
        if (lease.docEpoch > prev) {
          docVersions.set(lease.tabId, lease.docEpoch);
          capMap(docVersions, MAX_DOC_VERSIONS);
        }
        dshTabAccess.syncDocEpoch?.(lease.tabId, lease.docEpoch);
      }
    }
    if (typeof store.listTabGroups === 'function') {
      const savedGroups = store.listTabGroups({ hostSessionId: sid });
      for (const rec of savedGroups) {
        if (!rec || !Number.isInteger(rec.tabId)) continue;
        recoveredGroupAnchors.set(rec.tabId, {
          hostSessionId: sid,
          taskId: rec.taskId || 'default',
          tabId: rec.tabId,
          groupId: Number.isInteger(rec.groupId) ? rec.groupId : null,
          originalWindowId: Number.isInteger(rec.originalWindowId) ? rec.originalWindowId : null,
          originalIndex: Number.isInteger(rec.originalIndex) ? rec.originalIndex : null,
          originalGroupId: Number.isInteger(rec.originalGroupId) ? rec.originalGroupId : null,
        });
      }
      capMap(recoveredGroupAnchors, 256);
    }
    const hydrated = dshTabAccess.hydrateReconciled?.(recon, { afterRestart: true });
    if (hydrated?.demotedWrites?.length && typeof store.revokeAndBumpEpoch === 'function') {
      for (const item of hydrated.demotedWrites) {
        await store.revokeAndBumpEpoch({
          hostSessionId: sid,
          taskId: item.taskId,
          tabId: item.tabId,
        }).catch(() => {});
      }
    }
    return recon;
  } catch {
    return null;
  }
}

async function ensureSessionReconciled(hostSessionId) {
  if (typeof hostSessionId !== 'string' || !hostSessionId.trim()) return null;
  const sid = normalizeSessionId(hostSessionId);
  if (reconciledSessions.has(sid)) return null;
  if (reconcilingSessions.has(sid)) return reconcilingSessions.get(sid);
  const job = (async () => {
    const res = await reconcilePersistedState(sid);
    reconciledSessions.add(sid);
    capSet(reconciledSessions, MAX_RECONCILED_SESSIONS);
    return res;
  })();
  reconcilingSessions.set(sid, job);
  try {
    return await job;
  } finally {
    if (reconcilingSessions.get(sid) === job) reconcilingSessions.delete(sid);
  }
}

// profile: a random id of this browser profile, so DSH tells two profiles of
// one browser apart and keeps the same browser id across browser updates.
const ready = (async () => {
  try {
    const stored = await chrome.storage.local.get({ allowed: true, profile: '' });
    allowed = stored.allowed !== false;
    profile = stored.profile || crypto.randomUUID();
    if (!stored.profile) await chrome.storage.local.set({ profile });
  } catch {
    profile ||= crypto.randomUUID();
  }
  try { await getAccessPolicy()?.load?.(); } catch {}
  try {
    const store = getSessionStore();
    if (store && typeof store.init === 'function') {
      await store.init();
      // Clean up any orphaned recording metadata left behind by an abrupt SW restart
      // without silently resuming recording or leaving stale debugger bars attached.
      if (typeof store.listRecordings === 'function') {
        const orphans = store.listRecordings();
        for (const rec of orphans) {
          if (Number.isInteger(rec?.tabId) && !recordingByTab.has(rec.tabId)) {
            await chrome.debugger?.detach?.({ tabId: rec.tabId })?.catch?.(() => {});
          }
          if (typeof store.removeRecording === 'function' && rec?.recordingId) {
            await store.removeRecording(rec.hostSessionId || 'default', rec.recordingId).catch(() => {});
          }
        }
      }
    }
    if (chrome?.storage?.session?.get) {
      const sessBag = await chrome.storage.session.get([
        CANCELED_LOCK_KEY,
        HANDOFF_STATE_KEY,
        HOST_DIAG_KEY,
        DENIAL_STATES_KEY,
        CIRCUIT_BREAKER_KEY,
      ]).catch(() => ({}));
      if (sessBag?.[CANCELED_LOCK_KEY] === true) {
        userCanceledLock = true;
        dshTabAccess.setCanceledByUserLock?.(true);
      }
      const savedHandoff = sessBag?.[HANDOFF_STATE_KEY];
      if (savedHandoff && typeof savedHandoff === 'object' && !Array.isArray(savedHandoff)) {
        const savedAt = Number.isFinite(savedHandoff.updatedAt) ? savedHandoff.updatedAt : 0;
        const staleHandoff = savedAt > 0 && (Date.now() - savedAt) > 30 * 60 * 1000;
        const savedTabId = Number.isInteger(savedHandoff.tabId) ? savedHandoff.tabId : null;
        let savedTabAlive = true;
        if ((savedHandoff.active || savedHandoff.privacyCurtain) && savedTabId !== null && typeof chrome?.tabs?.get === 'function') {
          savedTabAlive = Boolean(await chrome.tabs.get(savedTabId).catch(() => null));
        }
        if ((savedHandoff.active || savedHandoff.privacyCurtain) && (staleHandoff || !savedTabAlive)) {
          clearHandoffState('stale_startup');
        } else {
          handoffState = {
            ...handoffState,
            active: Boolean(savedHandoff.active),
            handoffId: typeof savedHandoff.handoffId === 'string' ? savedHandoff.handoffId.slice(0, 128) : null,
            revision: Number.isInteger(savedHandoff.revision) && savedHandoff.revision >= 0 ? savedHandoff.revision : 0,
            state: typeof savedHandoff.state === 'string' ? savedHandoff.state.slice(0, 40) : 'idle',
            privacyCurtain: savedHandoff.privacyCurtain === true,
            reason: typeof savedHandoff.reason === 'string' ? savedHandoff.reason.slice(0, 120) : '',
            summary: typeof savedHandoff.summary === 'string' ? savedHandoff.summary.slice(0, 240) : '',
            tabId: savedTabId,
            targetId: typeof savedHandoff.targetId === 'string' ? savedHandoff.targetId.slice(0, 128) : null,
            ticketFactors: savedHandoff.ticketFactors && typeof savedHandoff.ticketFactors === 'object' ? { ...savedHandoff.ticketFactors } : null,
            checkedCheckboxes: sanitizeCheckedCheckboxes(savedHandoff.checkedCheckboxes),
            updatedAt: savedAt,
          };
          if (handoffState.privacyCurtain) setAllPrivacyCurtains(true);
          syncRecorderPrivacy();
        }
      }
      const savedDiag = sessBag?.[HOST_DIAG_KEY];
      if (savedDiag && typeof savedDiag === 'object' && !Array.isArray(savedDiag) && !hostDiag) {
        hostDiag = { ...savedDiag };
      }
      if (sessBag?.[DENIAL_STATES_KEY]) {
        getAccessPolicy()?.hydrateDenialStates?.(sessBag[DENIAL_STATES_KEY]);
      } else if (sessBag?.[CIRCUIT_BREAKER_KEY] && typeof sessBag[CIRCUIT_BREAKER_KEY] === 'object') {
        const savedCb = sessBag[CIRCUIT_BREAKER_KEY];
        if (savedCb.tripped || (Number.isInteger(savedCb.consecutiveDenials) && savedCb.consecutiveDenials > 0)) {
          const key = typeof savedCb.sessionKey === 'string' && savedCb.sessionKey ? savedCb.sessionKey : 'default';
          getAccessPolicy()?.hydrateDenialStates?.({
            [key]: {
              consecutiveDenials: Number.isInteger(savedCb.consecutiveDenials) ? savedCb.consecutiveDenials : 0,
              tripped: Boolean(savedCb.tripped),
              downgradedFrom: savedCb.downgradedFrom ?? null,
            },
          });
        }
      }
    }
  } catch {}
})();

const post = message => {
  if (!port) return false;
  try {
    port.postMessage(message);
    return true;
  } catch {
    return false;
  }
};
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
  if (userCanceledLock) {
    chrome.action.setBadgeText({ text: 'LOCK' }).catch(() => { });
    chrome.action.setBadgeBackgroundColor({ color: '#d93025' }).catch(() => { });
    const title = chrome.i18n.getMessage('name') + ' · ' + (chrome.i18n.getMessage('state_locked') || 'Locked');
    chrome.action.setTitle({ title }).catch(() => { });
    return;
  }
  chrome.action.setBadgeText({ text: { working: '●', off: '!' }[state] ?? '' }).catch(() => { });
  chrome.action.setBadgeBackgroundColor({ color: state === 'working' ? '#1a73e8' : '#9aa0a6' }).catch(() => { });
  const names = (state === 'connected' || state === 'working') ? connectedHostNames() : [];
  let stateText = chrome.i18n.getMessage('state_' + state) || state;
  if (state === 'working') {
    const workingId = pickWorkingTabId();
    const workingInfo = workingId !== null ? tabs.get(workingId) : null;
    const workingHost = workingInfo?.hostSessionId
      ? connectedHosts.find(h => h.hostSessionId === workingInfo.hostSessionId)?.name
      : (names.length === 1 ? names[0] : '');
    if (workingHost) {
      stateText = chrome.i18n.getMessage('state_working_host', [workingHost]) || stateText;
    } else if (names.length && !connectedHosts.some(h => h.id === 'dsh')) {
      stateText = chrome.i18n.getMessage('state_working_client') || stateText;
    }
  } else if (state === 'connected' && names.length) {
    const sep = /^zh/i.test(chrome.i18n.getUILanguage?.() || '') ? '、' : ', ';
    stateText = chrome.i18n.getMessage('state_connected_host', [names.join(sep)]) || stateText;
  }
  const title = chrome.i18n.getMessage('name') + ' · ' + stateText;
  chrome.action.setTitle({ title }).catch(() => { });
}

function setState(next) {
  const prev = state;
  state = next;
  const diverged = computeActiveTabDiverged();
  const workingId = pickWorkingTabId();
  const workingSid = workingId !== null ? (tabs.get(workingId)?.hostSessionId ?? '') : '';
  const sig = JSON.stringify([
    state,
    hostDiag?.state || '',
    hostDiag?.stage || '',
    hostDiag?.reason || '',
    userCanceledLock,
    diverged?.workingTabId ?? null,
    diverged?.activeTabId ?? null,
    workingSid,
    recordingByTab.size,
    connectedHosts.map(h => `${h.id}:${h.name}:${h.role}`),
    connectedHostsOverflow,
  ]);
  if (prev !== next) {
    dshBrowserTools.reconnectWhen(next === 'off');
    refreshBadge();
  }
  if (prev === next && sig === lastStateBroadcastSig) return;
  lastStateBroadcastSig = sig;
  if (prev === next) refreshBadge();
  chrome.runtime.sendMessage({ type: 'changed', activeTabDiverged: diverged }).catch(() => { });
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
  if (recordingByTab.get(tabId) === rec) {
    recordingByTab.delete(tabId);
    syncRecorderPrivacy();
  }
  dshTabAccess.revokeRecord(tabId);
  if (!recordingByTab.size) {
    chrome.alarms?.clear?.(RECORD_KEEPALIVE_ALARM)?.catch?.(() => { });
  }
  maybeStopMaintenanceTimer();
  void getSessionStore()?.removeRecording?.('default', rec.recordingId)?.catch?.(() => {});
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
      attaching.get(tabId)?.promise ?? attaching.get(tabId),
      detaching.get(tabId)
    ]);
  }
}

function refuseUiRecordingStart() {
  if (userCanceledLock) {
    const err = new Error('USER_CANCELED_LOCKED: the user canceled debugging on the browser bar; re-enable explicitly in the extension');
    err.code = 'USER_CANCELED_LOCKED';
    throw err;
  }
  if (!allowed) {
    const err = new Error('BROWSER_CONTROL_PAUSED: DSH browser control is paused.');
    err.code = 'BROWSER_CONTROL_PAUSED';
    throw err;
  }
  if (isHostDisconnected()) {
    const err = new Error('DSH_DISCONNECTED: DSH desktop host is not connected.');
    err.code = 'DSH_DISCONNECTED';
    throw err;
  }
  if (handoffState.privacyCurtain) {
    const err = new Error('PRIVACY_CURTAIN_ACTIVE: recording is blocked while privacy curtain is active.');
    err.code = 'PRIVACY_CURTAIN_ACTIVE';
    throw err;
  }
  if (Date.now() - stoppedAt < USER_STOP_MS) {
    const err = new Error('USER_STOPPED: the user stopped DSH in this browser; do not retry until they ask again');
    err.code = 'USER_STOPPED';
    throw err;
  }
}

async function startRecording(params = {}, opts = {}) {
  const trustedUiConsent = opts?.trustedUiConsent === true;
  if (trustedUiConsent) refuseUiRecordingStart();
  else refuseAfterStop();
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
    let origin = '';
    if (trustedUiConsent) {
      const liveTab = await chrome.tabs.get(tabId);
      const liveUrl = liveTab?.pendingUrl || liveTab?.url || '';
      if (!liveTab || liveTab.incognito || !dshDebugPolicy.urls(liveUrl, false)) {
        const err = new Error('INELIGIBLE_TAB: demonstration recording requires a normal non-incognito http(s) page.');
        err.code = 'INELIGIBLE_TAB';
        throw err;
      }
      origin = dshTabAccess.site(liveUrl);
      if (!origin) {
        const err = new Error('INELIGIBLE_TAB: demonstration recording requires a normal non-incognito http(s) page.');
        err.code = 'INELIGIBLE_TAB';
        throw err;
      }
    } else {
      // Separate demonstration consent — single-use consumption bound to recordingId + origin + epoch.
      ({ origin } = await dshTabAccess.requireRecordTab(tabId, params.recordingId));
    }
    if (epoch !== accessEpoch) throw new Error('Browser access changed during recording start.');
    if (trustedUiConsent) refuseUiRecordingStart();
    else refuseAfterStop();
    if (recordingByTab.size > 0) {
      if (!trustedUiConsent) dshTabAccess.revokeRecord(tabId);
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
      trustedUiConsent,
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
      if (rec.trustedUiConsent) {
        refuseUiRecordingStart();
      } else {
        refuseAfterStop();
        if (!dshTabAccess.hasRecordGrant(tabId, origin, rec.recordingId)) {
          throw new Error('Recording permission was revoked.');
        }
      }
    };
    // Establish write fence BEFORE waiting for in-flight actions or attaching.
    recordingByTab.set(tabId, rec);
    syncRecorderPrivacy();
    // A demonstration can reuse the debugger. End its old dashboard record now.
    try { void dshTaskRecorder.pause(tabId); } catch { }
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
        lastRecordingDraft = null;
        const store = getSessionStore();
        if (store && typeof store.setRecording === 'function') {
          void store.setRecording({
            hostSessionId: 'default',
            taskId: rec.recordingId,
            recordingId: rec.recordingId,
            tabId: rec.tabId,
            topOrigin: rec.origin,
            docEpoch: getDocVersion(rec.tabId),
            startedAt: rec.startedAt,
            expiresAt: rec.deadline,
            mainFrameId: rec.mainFrameId,
            stepCount: 0,
            blockedCount: 0,
          }).catch(() => {});
        }
      } finally {
        resolveInitBody();
      }
      chrome.alarms?.create?.(RECORD_KEEPALIVE_ALARM, { periodInMinutes: 1 });
      ensureMaintenanceTimer();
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
  const [allTabs, allTargets] = await Promise.all([chrome.tabs.query({}), chrome.debugger.getTargets()]);
  const visible = new Set(allTabs.filter(tab => !tab.incognito &&
    dshDebugPolicy.urls(tab.pendingUrl || tab.url, true)).map(tab => tab.id));
  const pages = allTargets.filter(target => target.type === 'page' && visible.has(target.tabId));
  for (const target of pages) targetIds.set(target.tabId, target.id);
  capMap(targetIds, MAX_TARGET_IDS);
  return pages;
}

function targetInfo(target, tab) {
  const opener = tab?.openerTabId !== undefined ? targetIds.get(tab.openerTabId) : undefined;
  return { targetId: target.id, type: 'page', title: tab?.title ?? target.title ?? '', url: discoveryUrl(tab?.url || tab?.pendingUrl || target.url),
    attached: tabs.has(target.tabId), canAccessOpener: false, browserContextId: 'default', documentVersion: getDocVersion(target.tabId),
    ...(Number.isInteger(target.tabId) && target.tabId > 0 ? { tabId: target.tabId } : {}),
    ...(opener ? { openerId: opener } : {}) };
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
  if (userCanceledLock) {
    const err = new Error('USER_CANCELED_LOCKED: the user canceled debugging on the browser bar; re-enable explicitly in the extension');
    err.code = 'USER_CANCELED_LOCKED';
    throw err;
  }
  if (!allowed || !port) throw new Error('DSH browser control is paused or disconnected.');
  if (Date.now() - stoppedAt < USER_STOP_MS) throw new Error('USER_STOPPED: the user stopped DSH in this browser; do not retry until they ask again');
}

// Single-page user stop: refuse only that page for the same short guard window
// as the global user stop, then allow it to attach again (next user turn).
function refuseAfterPageStop(tabId) {
  if (!Number.isInteger(tabId)) return;
  const at = pageStoppedAt.get(tabId);
  if (!at) return;
  if (Date.now() - at < USER_STOP_MS) {
    const err = new Error('USER_STOPPED: the user stopped DSH on this tab; do not retry until they ask again');
    err.code = 'USER_STOPPED';
    throw err;
  }
  pageStoppedAt.delete(tabId);
}

async function requireTab(tabId, epoch = accessKey(tabId), opts = {}) {
  refuseAfterStop();
  refuseAfterPageStop(tabId);
  const requireOpts = isLegacy012Fixture() ? { ...opts, legacyDocGrantCompat: true } : opts;
  const grantInfo = await dshTabAccess.requireTab(tabId, requireOpts);
  let url = grantInfo?.tabUrl;
  if (url === undefined) {
    const tab = await chrome.tabs.get(tabId);
    url = tab.pendingUrl || tab.url;
  }
  if (!dshDebugPolicy.urls(url, true)) throw new Error('DSH can only operate normal web pages.');
  if (epoch !== accessKey(tabId)) throw new Error('Browser access changed during this request.');
  refuseAfterStop();
  refuseAfterPageStop(tabId);
  return grantInfo;
}

async function attach(tabId, hostSessionId = 'default') {
  const sid = normalizeSessionId(hostSessionId);
  const epoch = accessKey(tabId);
  await requireTab(tabId, epoch, { hostSessionId: sid, isWrite: false, checkOriginAttachCap: true });
  if (tabs.has(tabId)) {
    const existing = tabs.get(tabId);
    if (existing.hostSessionId && existing.hostSessionId !== sid) {
      const err = new Error('TAB_LEASED_BY_OTHER_SESSION: Tab is attached to another DSH session.');
      err.code = 'TAB_LEASED_BY_OTHER_SESSION';
      throw err;
    }
    return existing.session;
  }
  if (attaching.has(tabId)) {
    const inflight = attaching.get(tabId);
    if (inflight?.hostSessionId && inflight.hostSessionId !== sid) {
      const err = new Error('TAB_LEASED_BY_OTHER_SESSION: Tab is being attached by another DSH session.');
      err.code = 'TAB_LEASED_BY_OTHER_SESSION';
      throw err;
    }
    return inflight?.promise ?? inflight;
  }
  const pending = (async () => {
    let waited = false;
    while (recordLifecycleByTab.has(tabId) || teardownByTab.has(tabId) || detaching.has(tabId)) {
      waited = true;
      await Promise.allSettled([recordLifecycleByTab.get(tabId), teardownByTab.get(tabId), detaching.get(tabId)]);
    }
    assertNotRecording(tabId);
    let attachedGrant = null;
    if (waited) attachedGrant = await requireTab(tabId, epoch, { hostSessionId: sid, isWrite: false, checkOriginAttachCap: true });
    try {
      await chrome.debugger.attach({ tabId }, '1.3');
    } catch (error) {
      const msg = String(error?.message ?? error);
      if (/another debugger is already attached/i.test(msg)) {
        const occupied = new Error('TAB_DEBUGGER_OCCUPIED: DevTools or another debugger is already attached to this tab; close DevTools on this tab and retry.');
        occupied.code = 'TAB_DEBUGGER_OCCUPIED';
        throw occupied;
      }
      throw error;
    }
    try {
      assertNotRecording(tabId);
      attachedGrant = await requireTab(tabId, epoch, { hostSessionId: sid, isWrite: false, trackOriginAttachment: true });
    } catch (error) {
      dshTabAccess.detached?.(tabId);
      await chrome.debugger.detach({ tabId }).catch(() => {});
      throw error;
    }
    const session = `ext-${++nextSession}`;
    tabs.set(tabId, {
      session,
      hostSessionId: sid,
      sessionIdentity: resolveSessionIdentity(sid),
      last: Date.now(),
      documentVersion: getDocVersion(tabId),
      mainFrameId: '',
      worldCache: createEmptyWorldCache(getDocVersion(tabId)),
      styledIndicatorContextId: null,
      styledIndicatorKey: null,
      openDialog: null,
      consoleDiagEnabled: false,
      nodeMeta: new Map(),
      objectToBackend: new Map(),
      focusedBackendKey: null,
      focusedMeta: null,
      lastHitMeta: null,
      lastCheckedCheckboxes: null,
      pendingNetDiag: new Map(),
    });
    sessions.set(session, { tabId, hostSessionId: sid });
    try {
      await dshTaskRecorder.start(tabId, {
        hostSessionId: sid,
        taskId: attachedGrant?.taskId || 'default',
        url: attachedGrant?.tabUrl,
        title: attachedGrant?.tab?.pendingUrl ? '' : attachedGrant?.tab?.title,
        isAlive: () => tabs.has(tabId) && tabs.get(tabId)?.session === session && !pageStoppedAt.has(tabId),
      });
    } catch { }
    ensureTabDiagnostics(tabId);
    ensureMaintenanceTimer();
    void ensureTabTitle(tabId);
    void dshTaskTabGroups.working(tabId, sid);
    setState('working');
    try {
      await autoAttach({ tabId });
      await requireTab(tabId, epoch, { hostSessionId: sid, isWrite: false, trackOriginAttachment: true });
      if (!tabs.has(tabId)) throw new Error('The tab connection ended during attachment.');
    } catch (error) { await detach(session, 'revoked'); throw error; }
    return session;
  })();
  attaching.set(tabId, { hostSessionId: sid, promise: pending });
  try { return await pending; } finally {
    if (attaching.get(tabId)?.promise === pending) attaching.delete(tabId);
  }
}

// Forgets a tab's sessions (its own and its frames') and tells the plugin.
function forget(tabId, reason) {
  if (!tabs.has(tabId)) return;
  try { void dshTaskRecorder.pause(tabId); } catch { }
  tabs.delete(tabId);
  dshTabAccess.detached?.(tabId);
  webMcpByTab.delete(tabId);
  dshTaskDownloads.forget(tabId, emit, reason);
  void dshTaskTabGroups.release(tabId);
  for (const [sessionId, session] of sessions) {
    if (session.tabId !== tabId) continue;
    sessions.delete(sessionId);
    if (session.child) children.delete(`${tabId} ${session.child}`);
    emit('Target.detachedFromTarget', { sessionId, reason });
  }
  for (const [targetId, frame] of frames) if (frame.tabId === tabId) frames.delete(targetId);
  maybeStopMaintenanceTimer();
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
  try { await dshTaskRecorder.pause(tabId); } catch { }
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

const WRITE_METHODS = new Set([
  'Page.navigate', 'Page.navigateToHistoryEntry', 'Page.reload', 'Page.handleJavaScriptDialog',
  'DOM.focus', 'DOM.setFileInputFiles',
  'Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Input.insertText',
  'DSH.workflowClick', 'DSH.workflowSetValue', 'DSH.workflowKeypress', 'DSH.workflowNavigate',
]);
const WRITE_ELEMENT_OPS = new Set([
  'setValue', 'selectOption', 'pickOption', 'selectAll',
  'selectComboboxOption', 'selectDatePickerCell', 'prepareEditableSelection',
  'checkSelectionFence', 'blurElement', 'pastePlainText', 'pasteHtml',
]);
const isWriteCommand = (method, params) => {
  if (WRITE_METHODS.has(method)) return true;
  if (method === 'DSH.elementFunction' && WRITE_ELEMENT_OPS.has(params?.operation)) return true;
  return false;
};

const NON_INTERACTIVE_AX_ROLES = new Set(['statictext', 'inlinetextbox', 'generic', 'none', 'presentation', 'linebreak']);

function mergeCachedNodeMeta(tab, scopeKey, backendNodeId, patch) {
  if (!tab?.nodeMeta || !Number.isInteger(backendNodeId) || backendNodeId <= 0 || !patch) return;
  const key = `${scopeKey}:${backendNodeId}`;
  const prev = tab.nodeMeta.get(key) ?? {};
  const next = { ...prev, ...patch };
  tab.nodeMeta.set(key, next);
  if (tab.nodeMeta.size > MAX_NODE_META_PER_TAB) {
    const firstKey = tab.nodeMeta.keys().next().value;
    if (firstKey !== undefined) tab.nodeMeta.delete(firstKey);
  }
  if (tab.focusedBackendKey === key) {
    tab.focusedMeta = { ...next };
  }
}

function recordTabTargetMeta(tab, scopeKey, method, params, result) {
  if (!tab) return;
  if (method === 'DOM.describeNode' && result?.node) {
    const node = result.node;
    const bid = Number.isInteger(node.backendNodeId) ? node.backendNodeId : params?.backendNodeId;
    if (Number.isInteger(bid) && bid > 0) {
      if (typeof params?.objectId === 'string' && params.objectId && tab.objectToBackend) {
        tab.objectToBackend.set(`${scopeKey}:${params.objectId}`, bid);
        capMap(tab.objectToBackend, MAX_OBJECT_TO_BACKEND_PER_TAB);
      }
      const patch = {};
      const attrs = Array.isArray(node.attributes) ? node.attributes : [];
      for (let i = 0; i + 1 < attrs.length; i += 2) {
        if (attrs[i] === 'type') patch.inputType = String(attrs[i + 1] ?? '').toLowerCase();
        if (attrs[i] === 'autocomplete') patch.autocomplete = String(attrs[i + 1] ?? '').toLowerCase();
      }
      if (patch.inputType === 'password') patch.isPasswordField = true;
      if (patch.inputType === 'submit') patch.buttonType = 'submit';
      if (typeof node.localName === 'string' && node.localName) patch.tag = node.localName.toLowerCase();
      mergeCachedNodeMeta(tab, scopeKey, bid, patch);
    }
    return;
  }
  if (method === 'DOM.resolveNode' && result?.object?.objectId && Number.isInteger(params?.backendNodeId)) {
    if (tab.objectToBackend) {
      tab.objectToBackend.set(`${scopeKey}:${result.object.objectId}`, params.backendNodeId);
      capMap(tab.objectToBackend, MAX_OBJECT_TO_BACKEND_PER_TAB);
    }
    return;
  }
  if (method === 'DOM.getNodeForLocation' && Number.isInteger(result?.backendNodeId)) {
    const cached = tab.nodeMeta?.get(`${scopeKey}:${result.backendNodeId}`) ?? {};
    tab.lastHitMeta = {
      ...cached,
      backendNodeId: result.backendNodeId,
      ...(Number.isFinite(params?.x) && Number.isFinite(params?.y) ? { x: params.x, y: params.y } : {}),
      at: Date.now(),
    };
    return;
  }
  if (method === 'DOM.focus' && Number.isInteger(params?.backendNodeId)) {
    const key = `${scopeKey}:${params.backendNodeId}`;
    tab.focusedBackendKey = key;
    tab.focusedMeta = tab.nodeMeta?.get(key) ? { ...tab.nodeMeta.get(key) } : null;
    return;
  }
  if (method.startsWith('Accessibility.') && Array.isArray(result?.nodes)) {
    for (const node of result.nodes) {
      const bid = node?.backendDOMNodeId;
      if (!Number.isInteger(bid) || bid <= 0) continue;
      const roleVal = typeof node.role?.value === 'string' ? node.role.value.toLowerCase() : '';
      let isProtected = node.dshRedacted === true;
      if (!isProtected && Array.isArray(node.properties)) {
        for (const prop of node.properties) {
          if (prop?.name === 'protected' && prop?.value?.value === true) { isProtected = true; break; }
        }
      }
      // Skip non-interactive text/generic leaf nodes so large AX snapshots cannot evict form/password metadata.
      if (!isProtected && roleVal && NON_INTERACTIVE_AX_ROLES.has(roleVal)) continue;
      const patch = {};
      if (roleVal) patch.role = roleVal;
      if (typeof node.name?.value === 'string' && node.dshRedacted !== true) patch.name = node.name.value.slice(0, 120);
      if (isProtected) patch.isPasswordField = true;
      mergeCachedNodeMeta(tab, scopeKey, bid, patch);
    }
    return;
  }
  if (method === 'DSH.elementFunction' && typeof params?.objectId === 'string') {
    const bid = tab.objectToBackend?.get(`${scopeKey}:${params.objectId}`);
    const val = result?.result?.value;
    if (Number.isInteger(bid) && val && typeof val === 'object') {
      const patch = {};
      if (typeof val.inputType === 'string' && val.inputType) patch.inputType = val.inputType.toLowerCase();
      if (typeof val.type === 'string' && val.type) patch.inputType = val.type.toLowerCase();
      if (val.sensitive === true) patch.isPasswordField = true;
      if (typeof val.placeholder === 'string') patch.placeholder = val.placeholder.slice(0, 120);
      if (Object.keys(patch).length) mergeCachedNodeMeta(tab, scopeKey, bid, patch);
    }
  }
}

function resolveCachedTargetMeta(tab, scopeKey, method, params) {
  if (!tab) return {};
  if (method === 'DOM.focus' && Number.isInteger(params?.backendNodeId)) {
    return tab.nodeMeta?.get(`${scopeKey}:${params.backendNodeId}`) ?? {};
  }
  if ((method === 'DSH.workflowSetValue' || method === 'DSH.workflowClick') && Number.isInteger(params?.backendNodeId)) {
    return tab.nodeMeta?.get(`${scopeKey}:${params.backendNodeId}`) ?? {};
  }
  if (method === 'DSH.workflowKeypress' && Number.isInteger(params?.expectedBackendNodeId)) {
    return tab.nodeMeta?.get(`${scopeKey}:${params.expectedBackendNodeId}`) ?? tab.focusedMeta ?? {};
  }
  if (method === 'DSH.elementFunction' && typeof params?.objectId === 'string') {
    const bid = tab.objectToBackend?.get(`${scopeKey}:${params.objectId}`);
    if (Number.isInteger(bid) && tab.nodeMeta?.has(`${scopeKey}:${bid}`)) return tab.nodeMeta.get(`${scopeKey}:${bid}`);
    return {};
  }
  if (method === 'Input.dispatchMouseEvent') {
    const hit = tab.lastHitMeta;
    if (!hit) return {};
    if (Number.isFinite(hit.at) && Date.now() - hit.at > HIT_META_MAX_AGE_MS) return {};
    if (Number.isFinite(hit.x) && Number.isFinite(hit.y) && Number.isFinite(params?.x) && Number.isFinite(params?.y)) {
      if (Math.hypot(params.x - hit.x, params.y - hit.y) > HIT_META_MAX_DIST_PX) return {};
    }
    return hit;
  }
  if (method === 'Input.insertText' || method === 'Input.dispatchKeyEvent') {
    return tab.focusedMeta ?? {};
  }
  return {};
}

function buildSwActionMeta(tab, scopeKey, method, params, grantInfo) {
  const targetMeta = resolveCachedTargetMeta(tab, scopeKey, method, params);
  let actionKind = targetMeta.actionKind || '';
  if (!actionKind) {
    if (method === 'Input.insertText') actionKind = 'input';
    else if (method === 'Input.dispatchKeyEvent' || method === 'DSH.workflowKeypress') actionKind = 'keypress';
    else if (method === 'Input.dispatchMouseEvent' || method === 'DSH.workflowClick') actionKind = 'click';
    else if (method === 'DOM.focus') actionKind = 'focus';
    else if (method === 'DOM.setFileInputFiles') actionKind = 'file_upload';
    else if (method === 'Page.navigate' || method === 'Page.navigateToHistoryEntry' || method === 'Page.reload' || method === 'DSH.workflowNavigate') actionKind = 'navigate';
    else if (method === 'DSH.workflowSetValue') actionKind = 'set_value';
    else if (method === 'DSH.elementFunction') {
      if (params?.operation === 'setValue' || params?.operation === 'pastePlainText' || params?.operation === 'pasteHtml') actionKind = 'set_value';
      else if (params?.operation === 'selectAll' || params?.operation === 'prepareEditableSelection' || params?.operation === 'checkSelectionFence') actionKind = 'input';
      else if (params?.operation === 'blurElement') actionKind = 'focus';
      else actionKind = 'select';
    }
  }
  return {
    ...targetMeta,
    method,
    actionKind,
    origin: grantInfo?.origin || params?.expectedOrigin || params?.expectedCurrentOrigin || '',
    ...(typeof params?.key === 'string' && params.key ? { key: params.key } : {}),
    ...(typeof params?.url === 'string' && params.url ? { destination: params.url } : {}),
    ...(method === 'DSH.elementFunction' && typeof params?.operation === 'string' ? { operation: params.operation } : {}),
  };
}

async function resolveDiagnosticsSummary(tabId, params = {}) {
  const buf = Number.isInteger(tabId) ? ensureTabDiagnostics(tabId) : null;
  const includeDetails = params?.includeDetails === true && !handoffState.privacyCurtain;
  if (params?.enableConsole === true && Number.isInteger(tabId) && tabs.has(tabId) && !handoffState.privacyCurtain) {
    const tab = tabs.get(tabId);
    if (tab && !tab.consoleDiagEnabled) {
      tab.consoleDiagEnabled = true;
      // Lazy enablement only when explicitly requested (prevents eager anti-debugging signals).
      await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable', {}).catch(() => {});
      await chrome.debugger.sendCommand({ tabId }, 'Log.enable', {}).catch(() => {});
    }
  }
  if (!buf) {
    return {
      windowMs: 30000,
      truncated: false,
      droppedCount: 0,
      network: [],
      console: [],
      ...(includeDetails ? { details: { networkErrors: [], consoleErrors: [] } } : {}),
    };
  }
  return buf.getSummary({ includeDetails });
}

async function handleAuthorizedDownload(tabId, params = {}, hostSessionId = 'default') {
  refuseAfterStop();
  if (handoffState.privacyCurtain) {
    const err = new Error('PRIVACY_CURTAIN_ACTIVE: Downloads cannot be initiated while privacy curtain is active.');
    err.code = 'PRIVACY_CURTAIN_ACTIVE';
    throw err;
  }
  assertNotRecording(tabId);
  const sid = normalizeSessionId(hostSessionId);
  const epoch = accessKey(tabId);
  const grantInfo = await requireTab(tabId, epoch, { hostSessionId: sid, isWrite: false, isDownload: true });
  if (grantInfo.access !== 'read_write' && grantInfo.allowDownload !== true) {
    const err = new Error('DOWNLOAD_FORBIDDEN_ON_READ_ONLY_LEASE: Authorized downloads require read_write or explicit allowDownload lease.');
    err.code = 'DOWNLOAD_FORBIDDEN_ON_READ_ONLY_LEASE';
    throw err;
  }
  const requestedTaskId = typeof params.taskId === 'string' && params.taskId.trim() ? params.taskId.trim() : '';
  const boundTaskId = typeof grantInfo.taskId === 'string' && grantInfo.taskId.trim() ? grantInfo.taskId.trim() : '';
  if (grantInfo.grantedBy === 'task_borrow' || boundTaskId) {
    if (!requestedTaskId || requestedTaskId !== boundTaskId) {
      const err = new Error('DOWNLOAD_TASK_MISMATCH: Download taskId must strictly match the bound tab lease taskId.');
      err.code = 'DOWNLOAD_TASK_MISMATCH';
      throw err;
    }
  }
  const liveTab = await chrome.tabs.get(tabId);
  const expectedOrigin = dshTabAccess.site(liveTab?.url);
  if (!expectedOrigin) throw new Error('DSH can only download from normal http(s) web pages.');
  const record = await dshTaskDownloads.startAuthorizedDownload({
    taskId: boundTaskId || requestedTaskId || 'default',
    hostSessionId: sid,
    tabId,
    url: params.url,
    suggestedFilename: params.suggestedFilename,
    expectedOrigin,
    lease: grantInfo,
    access: grantInfo.access,
    allowDownload: grantInfo.allowDownload,
    leaseTaskId: boundTaskId || undefined,
  });
  return { ok: true, record: enrichDownloadRecord(record) };
}

async function activateTabAndWindow(tabId) {
  if (!Number.isInteger(tabId) || tabId <= 0) return null;
  const updated = await chrome.tabs.update(tabId, { active: true }).catch(() => null);
  if (!updated) return null;
  activeTabId = tabId;
  let winId = Number.isInteger(updated.windowId) ? updated.windowId : null;
  if (winId === null) {
    const live = await chrome.tabs.get(tabId).catch(() => null);
    if (Number.isInteger(live?.windowId)) winId = live.windowId;
  }
  if (winId !== null && typeof chrome?.windows?.update === 'function') {
    await chrome.windows.update(winId, { focused: true }).catch(() => {});
  }
  const nextDiverged = computeActiveTabDiverged();
  chrome.runtime.sendMessage({ type: 'changed', activeTabDiverged: nextDiverged }).catch(() => {});
  return { tab: updated, windowId: winId, activeTabDiverged: nextDiverged };
}

async function focusAuthorizedTab(params = {}, hostSessionId = 'default', scopedTabId = null) {
  refuseAfterStop();
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    const err = new Error('INVALID_ARGUMENTS: focusTab requires an object payload.');
    err.code = 'INVALID_ARGUMENTS';
    throw err;
  }
  const sid = normalizeSessionId(hostSessionId);
  let tabId = null;
  let resolvedTargetId = null;
  if (params.tabId !== undefined && params.tabId !== null) {
    if (!Number.isInteger(params.tabId) || params.tabId <= 0) {
      const err = new Error('INVALID_ARGUMENTS: tabId must be a positive integer.');
      err.code = 'INVALID_ARGUMENTS';
      throw err;
    }
    tabId = params.tabId;
  }
  if (typeof params.targetId === 'string' && params.targetId.trim()) {
    resolvedTargetId = params.targetId.trim();
    const byTarget = await tabOf(resolvedTargetId);
    if (tabId !== null && tabId !== byTarget) {
      const err = new Error('INVALID_ARGUMENTS: tabId and targetId refer to different tabs.');
      err.code = 'INVALID_ARGUMENTS';
      throw err;
    }
    tabId = byTarget;
  } else if (params.targetId !== undefined && params.targetId !== null && params.targetId !== '') {
    const err = new Error('INVALID_ARGUMENTS: targetId must be a non-empty string.');
    err.code = 'INVALID_ARGUMENTS';
    throw err;
  }
  if (Number.isInteger(scopedTabId)) {
    if (tabId !== null && tabId !== scopedTabId) {
      const err = new Error('INVALID_ARGUMENTS: target tab does not match active session tab.');
      err.code = 'INVALID_ARGUMENTS';
      throw err;
    }
    tabId = scopedTabId;
  }
  if (!Number.isInteger(tabId) || tabId <= 0) {
    const err = new Error('INVALID_ARGUMENTS: tabId or targetId is required.');
    err.code = 'INVALID_ARGUMENTS';
    throw err;
  }
  assertNotRecording(tabId);
  const attached = tabs.get(tabId);
  if (attached && attached.hostSessionId && attached.hostSessionId !== sid) {
    const err = new Error('TAB_LEASED_BY_OTHER_SESSION: Tab is attached to another DSH session.');
    err.code = 'TAB_LEASED_BY_OTHER_SESSION';
    throw err;
  }
  const epoch = accessKey(tabId);
  await requireTab(tabId, epoch, { hostSessionId: sid, isWrite: false });
  const focused = await activateTabAndWindow(tabId);
  if (!focused) {
    const err = new Error('TAB_FOCUS_FAILED: Could not activate the authorized tab.');
    err.code = 'TAB_FOCUS_FAILED';
    throw err;
  }
  const knownTargetId = targetIds.get(tabId) || resolvedTargetId || undefined;
  return {
    ok: true,
    focused: true,
    tabId,
    ...(knownTargetId ? { targetId: knownTargetId } : {}),
    ...(focused.windowId !== null ? { windowId: focused.windowId } : {}),
    activeTabDiverged: focused.activeTabDiverged,
  };
}

async function browserCommand(method, params = {}, hostSessionId = 'default') {
  const sid = normalizeSessionId(hostSessionId);
  const allowDuringStop = method === 'Target.detachFromTarget' || method === 'DSH.handoffState' || method === 'DSH.returnTaskTabs' || method === 'DSH.recordingDraftSaved' || method === 'DSH.workflowsCatalog' || method === 'DSH.workflowsUpdated';
  if (!allowDuringStop) refuseAfterStop();
  switch (method) {
    case 'DSH.requestTabBorrow': {
      let normalizedTabs = params.tabs;
      if (Array.isArray(params.tabs) && params.tabs.length > 0 && params.tabs.length <= (dshTabAccess.MAX_BORROW_TABS ?? 20)) {
        normalizedTabs = [];
        for (const item of params.tabs) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) {
            normalizedTabs.push({ tabId: null, _invalidReason: 'invalid_tab_id' });
            continue;
          }
          if (Number.isInteger(item.tabId) && item.tabId > 0) {
            normalizedTabs.push({ ...item, tabId: item.tabId });
            continue;
          }
          if (typeof item.targetId === 'string' && item.targetId.trim()) {
            const targetId = item.targetId.trim();
            const resolved = await tabOf(targetId).catch(() => null);
            if (Number.isInteger(resolved) && resolved > 0) {
              normalizedTabs.push({ ...item, tabId: resolved, targetId });
            } else {
              normalizedTabs.push({ ...item, tabId: null, targetId, _invalidReason: 'target_not_found' });
            }
            continue;
          }
          if (typeof item.tabId === 'string' && item.tabId.trim()) {
            const rawHandle = item.tabId.trim();
            // Only accept a verified extension DevTools targetId; never guess numeric IDs from strings.
            const resolved = await tabOf(rawHandle).catch(() => null);
            if (Number.isInteger(resolved) && resolved > 0) {
              normalizedTabs.push({ ...item, tabId: resolved, targetId: rawHandle });
            } else {
              normalizedTabs.push({ ...item, tabId: rawHandle, _invalidReason: 'invalid_tab_handle' });
            }
            continue;
          }
          normalizedTabs.push({ ...item, tabId: item.tabId ?? null, _invalidReason: 'invalid_tab_id' });
        }
      }
      return dshTabAccess.requestTabBorrow({
        hostSessionId: sid,
        taskId: params.taskId,
        tabs: normalizedTabs,
      });
    }
    case 'DSH.returnTaskTabs': {
      let resolvedTabIds = undefined;
      const rawHandles = [
        ...(Array.isArray(params.tabIds) ? params.tabIds : []),
        ...(Array.isArray(params.targetIds) ? params.targetIds : []),
      ];
      if (rawHandles.length) {
        resolvedTabIds = [];
        for (const h of rawHandles) {
          if (Number.isInteger(h) && h > 0) resolvedTabIds.push(h);
          else if (typeof h === 'string' && h.trim()) {
            const resolved = await tabOf(h.trim()).catch(() => null);
            if (Number.isInteger(resolved) && resolved > 0) resolvedTabIds.push(resolved);
          }
        }
      }
      const res = await dshTabAccess.returnTaskTabs({
        hostSessionId: sid,
        taskId: params.taskId,
        tabIds: resolvedTabIds,
      });
      for (const tabId of res.returnedTabIds ?? []) {
        const activeTab = tabs.get(tabId);
        if (activeTab) await detach(activeTab.session, 'returned');
        await restoreRecoveredGroupAnchor(tabId);
      }
      return res;
    }
    case 'DSH.handoffState': {
      assertPrimaryHostSession(sid, 'DSH.handoffState');
      if (!params || typeof params !== 'object' || Array.isArray(params)) {
        throw new Error('INVALID_ARGUMENTS: handoffState requires an object payload.');
      }
      const nextCurtain = params.privacyCurtain === true;
      if (handoffState.privacyCurtain === true && !nextCurtain && Number.isInteger(params.revision) && params.revision < handoffState.revision) {
        const err = new Error(`STALE_HANDOFF_REVISION: Refusing to clear active privacy curtain with stale revision ${params.revision} < ${handoffState.revision}.`);
        err.code = 'STALE_HANDOFF_REVISION';
        throw err;
      }
      const nextState = typeof params.state === 'string' ? params.state.slice(0, 40) : (nextCurtain ? 'paused' : 'idle');
      const nextReason = typeof params.reason === 'string' ? params.reason.slice(0, 120) : '';
      const nextActive = Boolean(params.active ?? (nextCurtain || (nextState !== 'idle' && nextState !== 'completed' && nextState !== 'stopped')));
      let resolvedTabId = Number.isInteger(params.tabId) ? params.tabId : null;
      if (resolvedTabId === null && typeof params.targetId === 'string' && params.targetId) {
        resolvedTabId = await tabOf(params.targetId).catch(() => null);
      }
      const classBCandidate = nextActive && !nextCurtain && (
        CLASS_B_HANDOFF_RE.test(nextReason) ||
        nextState === 'awaiting_confirmation' ||
        nextState === 'confirm_class_b'
      );
      const rawIncomingChecked = Array.isArray(params.checkedCheckboxes)
        ? params.checkedCheckboxes
        : (Array.isArray(params.pendingConfirmation?.checkedCheckboxes) ? params.pendingConfirmation.checkedCheckboxes : null);
      let checkedCheckboxes = rawIncomingChecked ? sanitizeCheckedCheckboxes(rawIncomingChecked) : [];
      if (classBCandidate && !checkedCheckboxes.length && Number.isInteger(resolvedTabId)) {
        const liveTab = tabs.get(resolvedTabId);
        const hintBackendId = Number.isInteger(params.backendNodeId)
          ? params.backendNodeId
          : (Number.isInteger(liveTab?.lastHitMeta?.backendNodeId) ? liveTab.lastHitMeta.backendNodeId : null);
        checkedCheckboxes = await probeCheckedCheckboxesForTab(resolvedTabId, hintBackendId);
        if (!checkedCheckboxes.length && liveTab?.lastCheckedCheckboxes &&
            liveTab.lastCheckedCheckboxes.docVersion === getDocVersion(resolvedTabId)) {
          checkedCheckboxes = sanitizeCheckedCheckboxes(liveTab.lastCheckedCheckboxes.items);
        }
      }
      const rawFactors = (params.ticketFactors && typeof params.ticketFactors === 'object' && !Array.isArray(params.ticketFactors))
        ? params.ticketFactors
        : (params.pendingConfirmation?.ticketFactors && typeof params.pendingConfirmation.ticketFactors === 'object'
          ? params.pendingConfirmation.ticketFactors
          : null);
      const safeFactors = rawFactors ? {
        ...(typeof rawFactors.taskId === 'string' && rawFactors.taskId.trim() ? { taskId: rawFactors.taskId.trim().slice(0, 128) } : {}),
        ...(Number.isInteger(rawFactors.docEpoch) && rawFactors.docEpoch >= 0 ? { docEpoch: rawFactors.docEpoch } : {}),
        ...(typeof rawFactors.targetRecord === 'string' && rawFactors.targetRecord.trim() ? { targetRecord: rawFactors.targetRecord.trim().slice(0, 200) } : {}),
        ...(typeof rawFactors.actionKind === 'string' && rawFactors.actionKind.trim() ? { actionKind: rawFactors.actionKind.trim().slice(0, 64) } : {}),
        ...(typeof rawFactors.destination === 'string' && rawFactors.destination.trim() ? { destination: rawFactors.destination.trim().slice(0, 240) } : {}),
        ...(typeof rawFactors.summaryHash === 'string' && rawFactors.summaryHash.trim() ? { summaryHash: rawFactors.summaryHash.trim().slice(0, 128) } : {}),
      } : null;
      const wasActive = handoffState.active || handoffState.privacyCurtain;
      handoffState = {
        active: nextActive,
        handoffId: typeof params.handoffId === 'string' ? params.handoffId.slice(0, 128) : null,
        revision: Number.isInteger(params.revision) && params.revision >= 0 ? params.revision : (handoffState.revision + 1),
        state: nextState,
        privacyCurtain: nextCurtain,
        reason: nextReason,
        summary: typeof params.summary === 'string' ? params.summary.slice(0, 240) : '',
        tabId: resolvedTabId,
        targetId: typeof params.targetId === 'string' ? params.targetId.slice(0, 128) : null,
        ticketFactors: classBCandidate && safeFactors && Object.keys(safeFactors).length ? safeFactors : null,
        checkedCheckboxes: classBCandidate ? checkedCheckboxes : [],
        updatedAt: Date.now(),
      };
      const pendingConfirmation = buildPendingConfirmation(handoffState);
      setAllPrivacyCurtains(nextCurtain);
      syncRecorderPrivacy();
      void persistSessionMeta();
      if (!wasActive && (handoffState.active || handoffState.privacyCurtain)) {
        const notifyTitle = nextCurtain
          ? (chrome.i18n?.getMessage?.('notify_handoff_curtain_title') || 'DSH paused for human takeover')
          : (chrome.i18n?.getMessage?.('notify_handoff_confirm_title') || 'DSH waiting for high-risk confirmation');
        const notifyBody = handoffState.summary ||
          chrome.i18n?.getMessage?.('notify_handoff_body') ||
          'Open the side panel to review and confirm.';
        void notifyIfPermitted('dsh-handoff', notifyTitle, notifyBody);
      }
      if (nextCurtain) {
        for (const tabId of [...recordingByTab.keys()]) void stopRecording(tabId, 'privacy_curtain');
      }
      chrome.runtime.sendMessage({
        type: 'handoff-state-changed',
        handoff: { ...handoffState },
        pendingConfirmation,
      }).catch(() => {});
      return {
        ok: true,
        handoffId: handoffState.handoffId,
        revision: handoffState.revision,
        privacyCurtain: handoffState.privacyCurtain,
        state: handoffState.state,
        ...(classBCandidate ? { checkedCheckboxes: handoffState.checkedCheckboxes } : {}),
      };
    }
    case 'DSH.recordingDraftSaved':
      assertPrimaryHostSession(sid, 'DSH.recordingDraftSaved');
      return handleRecordingDraftSaved(params ?? {});
    case 'DSH.workflowsCatalog':
    case 'DSH.workflowsUpdated': {
      assertPrimaryHostSession(sid, method);
      if (!params || typeof params !== 'object' || Array.isArray(params)) {
        throw new Error('INVALID_ARGUMENTS: workflows metadata requires an object payload.');
      }
      if (Array.isArray(params.workflows)) hostWorkflows = sanitizeWorkflowMetadataList(params.workflows);
      if (Array.isArray(params.recipes)) hostRecipes = sanitizeWorkflowMetadataList(params.recipes);
      chrome.runtime.sendMessage({ type: 'changed' }).catch(() => {});
      return { ok: true, workflowCount: hostWorkflows.length, recipeCount: hostRecipes.length };
    }
    case 'DSH.handoffAction': {
      const err = new Error('HANDOFF_ACTION_UI_ONLY: Handoff actions can only originate from trusted extension UI.');
      err.code = 'HANDOFF_ACTION_UI_ONLY';
      throw err;
    }
    case 'DSH.focusTab':
      return focusAuthorizedTab(params ?? {}, sid);
    case 'DSH.diagnosticsSummary': {
      let tabId = Number.isInteger(params.tabId) ? params.tabId : null;
      if (tabId === null && typeof params.targetId === 'string' && params.targetId) {
        tabId = await tabOf(params.targetId).catch(() => null);
      }
      if (tabId === null) {
        const ownActive = [...tabs.entries()].find(([, t]) => t.hostSessionId === sid);
        tabId = ownActive ? ownActive[0] : null;
      }
      if (!Number.isInteger(tabId)) {
        throw new Error('INVALID_ARGUMENTS: tabId or targetId is required.');
      }
      assertNotRecording(tabId);
      await requireTab(tabId, accessKey(tabId), { hostSessionId: sid, isWrite: false });
      return resolveDiagnosticsSummary(tabId, params);
    }
    case 'DSH.startAuthorizedDownload': {
      let tabId = Number.isInteger(params.tabId) ? params.tabId : null;
      if (tabId === null && typeof params.targetId === 'string' && params.targetId) {
        tabId = await tabOf(params.targetId);
      }
      if (!Number.isInteger(tabId)) throw new Error('INVALID_ARGUMENTS: tabId or targetId is required.');
      return handleAuthorizedDownload(tabId, params, sid);
    }
    case 'DSH.userSharedContext': {
      assertPrimaryHostSession(sid, 'DSH.userSharedContext');
      // Only returns items explicitly previewed & confirmed by the user in trusted extension UI.
      const items = contextInboxConfirmed.splice(0, 10).map(item => ({ ...item, untrustedPageText: true }));
      return { ok: true, items };
    }
    case 'DSH.recordStart':
      assertPrimaryHostSession(sid, 'DSH.recordStart');
      if (handoffState.privacyCurtain) throw new Error('PRIVACY_CURTAIN_ACTIVE: Cannot start recording while privacy curtain is active.');
      return startRecording(params);
    case 'DSH.recordStop': {
      assertPrimaryHostSession(sid, 'DSH.recordStop');
      const targetTab = params.targetId ? await tabOf(params.targetId).catch(() => null) : null;
      if (targetTab !== null && recordingByTab.has(targetTab)) return stopRecording(targetTab, 'requested');
      const byId = params.recordingId ? [...recordingByTab.values()].find(r => r.recordingId === params.recordingId) : [...recordingByTab.values()][0];
      if (!byId) return { stopped: false };
      return stopRecording(byId.tabId, 'requested');
    }
    case 'DSH.findInLibrary': {
      assertPrimaryHostSession(sid, 'DSH.findInLibrary');
      const epoch = accessEpoch;
      return dshLibraryRequests.handle(params, () => Boolean(allowed && port && accessEpoch === epoch));
    }
    case 'Target.setDiscoverTargets': discover = Boolean(params.discover); return {};
    case 'Target.getTargets': {
      const open = new Map((await chrome.tabs.query({})).map(tab => [tab.id, tab]));
      return { targetInfos: [...(await pageTargets()).map(target => {
        const tab = open.get(target.tabId);
        const info = targetInfo(target, tab);
        if (tab) {
          const owner = tabs.get(tab.id)?.hostSessionId ?? attaching.get(tab.id)?.hostSessionId;
          info.leasedElsewhere = Boolean(owner && owner !== sid) || dshTabAccess.leasedElsewhere(tab.id, sid, tab.pendingUrl || tab.url);
        }
        return info;
      }),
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
        return { sessionId: await attach(id, sid) };
      }
      assertNotRecording(frame.tabId);
      await requireTab(frame.tabId, accessKey(frame.tabId), { hostSessionId: sid, isWrite: false, isSubframe: true });
      if (!visibleFrame(frame.info) || !tabs.has(frame.tabId) || frames.get(params.targetId) !== frame) throw new Error('The frame connection ended.');
      const key = `${frame.tabId} ${frame.child}`;
      if (!children.has(key)) {
        const sessionId = `ext-${++nextSession}`;
        children.set(key, sessionId);
        capMap(children, 256);
        sessions.set(sessionId, { tabId: frame.tabId, child: frame.child, frameTargetId: params.targetId, hostSessionId: sid });
        capMap(sessions, 256);
      }
      ensureTabDiagnostics(frame.tabId)?.authorizeFrame(params.targetId);
      return { sessionId: children.get(key) };
    }
    case 'Target.detachFromTarget': {
      const targetSess = sessions.get(params.sessionId);
      if (targetSess && targetSess.hostSessionId && targetSess.hostSessionId !== sid && sid !== 'default') {
        const err = new Error('TAB_LEASED_BY_OTHER_SESSION: Session belongs to another hostSessionId.');
        err.code = 'TAB_LEASED_BY_OTHER_SESSION';
        throw err;
      }
      await detach(params.sessionId, 'requested');
      return {};
    }
    case 'Target.createTarget': {
      refuseAfterStop();
      const epoch = accessEpoch;
      if (!dshDebugPolicy.urls(params.url || 'about:blank', true)) throw new Error('DSH can only open normal web addresses.');
      const tab = await chrome.tabs.create({ url: params.url || 'about:blank', active: false });
      if (epoch !== accessEpoch) throw new Error('Browser access changed while opening the tab.');
      refuseAfterStop();
      dshTabAccess.created(tab.id, sid);
      await dshTaskTabGroups.created(tab, sid);
      for (let tries = 0; tries < 60; tries++) {
        if (epoch !== accessEpoch) throw new Error('Browser access changed while opening the tab.');
        // A target can appear while its first about:blank exists only as pendingUrl.
        const target = (await pageTargets()).find(item => item.tabId === tab.id);
        if (target && dshTabAccess.ownedTabReady(await chrome.tabs.get(tab.id), sid)) return { targetId: target.id };
        await sleep(50);
      }
      throw new Error('The new tab did not appear');
    }
    case 'Target.activateTarget': {
      const id = await tabOf(params.targetId); assertNotRecording(id); await requireTab(id, accessKey(id), { hostSessionId: sid, isWrite: false });
      const tab = await chrome.tabs.update(id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => { });
      return {};
    }
    case 'Target.closeTarget': {
      refuseAfterStop();
      const id = await tabOf(params.targetId);
      assertNotRecording(id);
      const isOwnedClosable = typeof dshTabAccess.isClosableOwnedTab === 'function'
        ? dshTabAccess.isClosableOwnedTab(id, sid)
        : dshTabAccess.isOwnedTab(id, sid);
      if (!isOwnedClosable) {
        const err = new Error('USER_TAB_CLOSE_FORBIDDEN: DSH must never close a user-opened tab.');
        err.code = 'USER_TAB_CLOSE_FORBIDDEN';
        throw err;
      }
      // Allow closing a DSH-owned tab even if it redirected to chrome:// or another restricted page
      // (avoids claude-code#114313 close deadlock) without calling requireTab()'s URL allowlist.
      const liveTab = await chrome.tabs.get(id).catch(() => null);
      if (!liveTab) {
        dshTabAccess.closed(id);
        return { success: true };
      }
      if (liveTab.incognito) {
        const err = new Error('USER_TAB_CLOSE_FORBIDDEN: DSH must never close an incognito tab.');
        err.code = 'USER_TAB_CLOSE_FORBIDDEN';
        throw err;
      }
      if (tabs.has(id)) await detach(tabs.get(id).session, 'closed').catch(() => {});
      await chrome.tabs.remove(id);
      dshTabAccess.closed(id);
      return { success: true };
    }
    case 'Browser.getVersion': return { protocolVersion: '1.3', product: product(), revision: '', userAgent: navigator.userAgent, jsVersion: '' };
    case 'SystemInfo.getProcessInfo': {
      const processInfo = [];
      if (Number.isInteger(hostBrowserPid) && hostBrowserPid > 0) {
        processInfo.push({ type: 'browser', id: hostBrowserPid, cpuTime: 0 });
      }
      if (Number.isInteger(hostProcessPid) && hostProcessPid > 0) {
        processInfo.push({ type: 'utility', id: hostProcessPid, cpuTime: 0 });
      }
      return { processInfo };
    }
    case 'Browser.setDownloadBehavior':
      // This is an opt-in from a compatible companion. Leave the browser's own download settings alone.
      dshTaskDownloads.negotiate(params);
      return {};
    default: throw new Error(`${method} is not available through the DSH browser extension`);
  }
}

async function tabCommand(sessionId, method, params, hostSessionId = 'default') {
  const session = sessions.get(sessionId);
  if (!session) throw new Error('Session with given id not found');
  const sid = normalizeSessionId(hostSessionId);
  if (session.hostSessionId && session.hostSessionId !== sid) {
    const err = new Error('TAB_LEASED_BY_OTHER_SESSION: Session belongs to another DSH hostSessionId.');
    err.code = 'TAB_LEASED_BY_OTHER_SESSION';
    throw err;
  }
  if (method === 'DSH.startAuthorizedDownload') {
    return handleAuthorizedDownload(session.tabId, params ?? {}, sid);
  }
  if (method === 'DSH.focusTab') {
    return focusAuthorizedTab(params ?? {}, sid, session.tabId);
  }
  if (handoffState.privacyCurtain && method !== 'DSH.diagnosticsSummary') {
    const err = new Error('PRIVACY_CURTAIN_ACTIVE: Page inspection and actions are paused during human handoff.');
    err.code = 'PRIVACY_CURTAIN_ACTIVE';
    throw err;
  }
  // Strict positive-allowlist write fence: while demonstration recording is
  // active on this tab, NO automated tabCommand (main frame or child frame)
  // is allowed to run.
  assertNotRecording(session.tabId);
  const run = (async () => {
    const epoch = accessKey(session.tabId);
    if (method === 'Page.close' && !session.child) {
      refuseAfterStop();
      assertNotRecording(session.tabId);
      const isOwnedClosable = typeof dshTabAccess.isClosableOwnedTab === 'function'
        ? dshTabAccess.isClosableOwnedTab(session.tabId, sid)
        : dshTabAccess.isOwnedTab(session.tabId, sid);
      if (!isOwnedClosable) {
        const err = new Error('USER_TAB_CLOSE_FORBIDDEN: DSH must never close a user-opened tab.');
        err.code = 'USER_TAB_CLOSE_FORBIDDEN';
        throw err;
      }
      const liveTab = await chrome.tabs.get(session.tabId).catch(() => null);
      if (liveTab?.incognito) {
        const err = new Error('USER_TAB_CLOSE_FORBIDDEN: DSH must never close an incognito tab.');
        err.code = 'USER_TAB_CLOSE_FORBIDDEN';
        throw err;
      }
      if (liveTab) await chrome.tabs.remove(session.tabId);
      dshTabAccess.closed(session.tabId);
      return {};
    }
    const isWriteAction = isWriteCommand(method, params) &&
      !(method === 'Input.dispatchMouseEvent' && params?.type !== 'mousePressed' && params?.type !== 'mouseReleased');
    const preTab = tabs.get(session.tabId);
    const dialogChildSession = (!session.child && method === 'Page.handleJavaScriptDialog' && preTab?.openDialog?.childSessionId)
      ? preTab.openDialog.childSessionId
      : null;
    const grantInfo = await requireTab(session.tabId, epoch, {
      hostSessionId: sid,
      isWrite: isWriteCommand(method, params),
      isSubframe: Boolean(session.child || dialogChildSession),
      trackOriginAttachment: true,
    });
    assertNotRecording(session.tabId);
    if (sessions.get(sessionId) !== session) throw new Error('The tab connection ended.');
    if (session.child && ![...frames.values()].some(frame => frame.tabId === session.tabId && frame.child === session.child && visibleFrame(frame.info))) throw new Error('The frame is no longer accessible.');
    const tab = tabs.get(session.tabId);
    if (tab) {
      tab.last = Date.now();
      if (grantInfo?.taskId !== undefined) tab.taskId = grantInfo.taskId;
    }
    if (method === 'DSH.diagnosticsSummary') {
      return resolveDiagnosticsSummary(session.tabId, params ?? {});
    }
    const debuggee = session.child
      ? { tabId: session.tabId, sessionId: session.child }
      : (dialogChildSession ? { tabId: session.tabId, sessionId: dialogChildSession } : { tabId: session.tabId });
    const send = async (name, data) => {
      assertNotRecording(session.tabId);
      if (handoffState.privacyCurtain) {
        const err = new Error('PRIVACY_CURTAIN_ACTIVE: Privacy curtain is active.');
        err.code = 'PRIVACY_CURTAIN_ACTIVE';
        throw err;
      }
      if (accessKey(session.tabId) !== epoch || sessions.get(sessionId) !== session) throw new Error('The tab connection ended.');
      if (!session.child && (name === 'Page.reload' || name === 'Page.navigate' || name === 'Page.navigateToHistoryEntry')) {
        invalidateTabWorldCache(session.tabId);
      }
      try {
        return await chrome.debugger.sendCommand(debuggee, name, data);
      } catch (error) {
        const msg = String(error?.message ?? error);
        if (/debugger is not attached|not attached to the tab/i.test(msg)) {
          forget(session.tabId, 'detached');
          const detachedErr = new Error('DEBUGGER_NOT_ATTACHED: Browser debugger detached from this tab; re-attach before retrying.');
          detachedErr.code = 'DEBUGGER_NOT_ATTACHED';
          throw detachedErr;
        }
        throw error;
      }
    };
    const legacy012 = isLegacy012Fixture();
    const scopeKey = session.child ? `child:${session.child}` : 'main';
    const cachedTargetMeta = resolveCachedTargetMeta(tab, scopeKey, method, params ?? {});
    const expectedDocVersion = getDocVersion(session.tabId);
    const worldCacheApi = (!session.child && tab) ? {
      getDocVersion() {
        return getDocVersion(session.tabId);
      },
      get() {
        const wc = getTabWorldCache(session.tabId);
        return wc ? { ...wc } : null;
      },
      setMainFrame(frameId, frameUrl, expectedVersion = expectedDocVersion) {
        if (getDocVersion(session.tabId) !== expectedVersion) return;
        const wc = getTabWorldCache(session.tabId);
        if (!wc || wc.docVersion !== expectedVersion) return;
        if (typeof frameId === 'string' && frameId) {
          wc.mainFrameId = frameId;
          tab.mainFrameId = frameId;
        }
        if (typeof frameUrl === 'string') wc.mainFrameUrl = frameUrl;
      },
      setIndicatorContext(contextId, bootstrapped = false, expectedVersion = expectedDocVersion) {
        if (getDocVersion(session.tabId) !== expectedVersion) return;
        const wc = getTabWorldCache(session.tabId);
        if (!wc || wc.docVersion !== expectedVersion) return;
        wc.indicatorContextId = Number.isInteger(contextId) ? contextId : null;
        wc.indicatorBootstrapped = Boolean(bootstrapped && Number.isInteger(contextId));
      },
      setReadWorldContext(contextId, expectedVersion = expectedDocVersion) {
        if (getDocVersion(session.tabId) !== expectedVersion) return;
        const wc = getTabWorldCache(session.tabId);
        if (!wc || wc.docVersion !== expectedVersion) return;
        wc.readWorldContextId = Number.isInteger(contextId) ? contextId : null;
      },
      invalidate(opts) {
        invalidateTabWorldCache(session.tabId, opts);
      },
    } : null;
    const indicatorIdentity = resolveSessionIdentity(sid);
    const safeIndicatorColor = /^#[0-9a-f]{6}$/i.test(indicatorIdentity.accentColor) ? indicatorIdentity.accentColor : DEFAULT_SESSION_COLOR;
    const rawIndicatorTag = typeof indicatorIdentity.sessionTag === 'string'
      ? indicatorIdentity.sessionTag.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 24)
      : '';
    const safeIndicatorTag = rawIndicatorTag || DEFAULT_SESSION_TAG;
    const indicatorStyleMeta = { accentColor: safeIndicatorColor, sessionTag: safeIndicatorTag };
    const guardContext = {
      ...(legacy012 ? { legacyNoPolicyCompat: true } : { accessPolicy: getAccessPolicy(), enforceRiskGuard: true }),
      origin: grantInfo?.origin || '',
      openDialog: tab?.openDialog ?? null,
      hostSessionId: sid,
      sessionIdentity: indicatorStyleMeta,
      taskId: grantInfo?.taskId || 'default',
      docEpoch: getDocVersion(session.tabId),
      targetMeta: cachedTargetMeta,
      ...(worldCacheApi ? { worldCache: worldCacheApi } : {}),
      ...(isWriteAction && method !== 'Page.handleJavaScriptDialog' && !legacy012
        ? { actionMeta: buildSwActionMeta(tab, scopeKey, method, params ?? {}, grantInfo) }
        : {}),
    };
    let result;
    try {
      result = await dshDebugPolicy.command(method, params ?? {}, async (name, data) => {
        if (method === 'DSH.indicator' && !session.child && name === 'Runtime.evaluate' && Number.isInteger(data?.contextId)) {
          const styleKey = `${data.contextId}:${safeIndicatorColor}:${safeIndicatorTag}`;
          if (tab) tab.sessionIdentity = indicatorIdentity;
          if (!tab || tab.styledIndicatorKey !== styleKey) {
            const combinedExpr = `${data.expression}\nglobalThis.__dshStatus?.(null, null, ${JSON.stringify(indicatorStyleMeta)});`;
            const evalRes = await send(name, { ...data, expression: combinedExpr });
            if (tab) {
              tab.styledIndicatorContextId = data.contextId;
              tab.styledIndicatorKey = styleKey;
            }
            return evalRes;
          }
          return send(name, data);
        }
        if (method === 'DSH.indicator' && !session.child && name === 'Runtime.callFunctionOn' && Number.isInteger(data?.executionContextId)) {
          const styleKey = `${data.executionContextId}:${safeIndicatorColor}:${safeIndicatorTag}`;
          if (tab) tab.sessionIdentity = indicatorIdentity;
          if (!tab || tab.styledIndicatorKey !== styleKey) {
            const nextArgs = Array.isArray(data.arguments) ? data.arguments.slice(0, 2) : [];
            while (nextArgs.length < 2) nextArgs.push({ value: null });
            nextArgs.push({ value: indicatorStyleMeta });
            const callRes = await send(name, { ...data, arguments: nextArgs });
            if (tab) {
              tab.styledIndicatorContextId = data.executionContextId;
              tab.styledIndicatorKey = styleKey;
            }
            return callRes;
          }
          return send(name, data);
        }
        const isEnterDownloadTrigger = name === 'Input.dispatchKeyEvent' &&
          (data?.type === 'rawKeyDown' || data?.type === 'keyDown') &&
          (data?.key === 'Enter' || data?.code === 'Enter' || data?.windowsVirtualKeyCode === 13);
        if (session.child || (name !== 'Page.navigate' && name !== 'Input.dispatchMouseEvent' && !isEnterDownloadTrigger)) return send(name, data);
        const doc = tab.documentVersion;
        const live = () => port && allowed && !userCanceledLock && !handoffState.privacyCurtain && !recordingByTab.has(session.tabId) && tabs.get(session.tabId) === tab && tab.documentVersion === doc &&
          accessKey(session.tabId) === epoch && sessions.get(sessionId) === session;
        const downloadAuthorized = Boolean(grantInfo?.access === 'read_write' || grantInfo?.allowDownload === true);
        const intent = await dshTaskDownloads.arm(
          session.tabId,
          name,
          data,
          send,
          live,
          grantInfo?.taskId || 'default',
          { authorized: downloadAuthorized, hostSessionId: sid }
        );
        try {
          const response = await send(name, data);
          if (live()) dshTaskDownloads.dispatched(intent, response ?? {}, name === 'Page.navigate', emit);
          return response;
        } catch (error) { dshTaskDownloads.dispatched(intent, null, false, emit); throw error; }
      }, (contextId, status) => {
        if (!tab || session.child) return;
        if (status === 'working') tab.indicatorContext = contextId;
        if (status === 'idle' && tab.indicatorContext === contextId) tab.indicatorContext = null;
      }, () => getDocVersion(session.tabId), guardContext);
    } catch (error) {
      if (!session.child && tab && error?.code === 'HIGH_RISK_CLASS_B_TICKET_REQUIRED' &&
          !handoffState.privacyCurtain && !recordingByTab.has(session.tabId)) {
        const hintBackendId = Number.isInteger(params?.backendNodeId)
          ? params.backendNodeId
          : (Number.isInteger(tab.lastHitMeta?.backendNodeId) ? tab.lastHitMeta.backendNodeId : null);
        const probed = await Promise.race([
          probeCheckedCheckboxesForTab(session.tabId, hintBackendId),
          sleep(150).then(() => []),
        ]).catch(() => []);
        if (probed.length) {
          tab.lastCheckedCheckboxes = { docVersion: getDocVersion(session.tabId), items: probed };
        }
      }
      throw error;
    }
    recordTabTargetMeta(tab, scopeKey, method, params ?? {}, result);
    if (!session.child && (method === 'DSH.webMcpProbe' || (method === 'DSH.elementFunction' && params?.operation === 'webMcpProbe')) && result && typeof result === 'object') {
      const val = result?.result?.value && typeof result.result.value === 'object' ? result.result.value : result;
      const toolNames = Array.isArray(val.toolNames) ? val.toolNames.slice(0, 32).map(n => String(n)) : [];
      const tools = Array.isArray(val.tools)
        ? val.tools.slice(0, 32).filter(t => t && typeof t === 'object' && typeof t.name === 'string').map(t => ({
            name: String(t.name).slice(0, 80),
            ...(typeof t.source === 'string' ? { source: t.source.slice(0, 40) } : {}),
            ...(typeof t.description === 'string' && t.description ? { description: t.description.slice(0, 200) } : {}),
            ...(typeof t.readOnlyHint === 'boolean' ? { readOnlyHint: t.readOnlyHint } : {}),
            ...(typeof t.autoSubmit === 'boolean' ? { autoSubmit: t.autoSubmit } : {}),
            ...(t.inputSchema && typeof t.inputSchema === 'object' ? { inputSchema: t.inputSchema } : {}),
            readOnly: true,
            autoInvokeAllowed: false,
          }))
        : [];
      webMcpByTab.set(session.tabId, {
        detected: Boolean(val.detected || toolNames.length > 0),
        toolCount: Number.isInteger(val.toolCount) ? val.toolCount : toolNames.length,
        toolNames,
        ...(tools.length ? { tools } : {}),
        readOnly: true,
        autoInvokeAllowed: false,
        at: Date.now(),
      });
      capMap(webMcpByTab, MAX_WEB_MCP_CACHE);
      chrome.runtime.sendMessage({ type: 'changed' }).catch(() => {});
    }
    if (method === 'Page.getFrameTree' && result?.frameTree?.frame?.id && !session.child && tab) {
      if (getDocVersion(session.tabId) === expectedDocVersion) {
        tab.mainFrameId = result.frameTree.frame.id;
        const wc = getTabWorldCache(session.tabId);
        if (wc && wc.docVersion === expectedDocVersion) {
          wc.mainFrameId = result.frameTree.frame.id;
          if (typeof result.frameTree.frame.url === 'string') wc.mainFrameUrl = result.frameTree.frame.url;
        }
      }
      const diag = ensureTabDiagnostics(session.tabId);
      if (diag) {
        const authFrames = [];
        const collectFrames = node => {
          if (node?.frame?.id) authFrames.push(node.frame.id);
          for (const ch of node?.childFrames ?? []) collectFrames(ch);
        };
        collectFrames(result.frameTree);
        diag.setTaskScope({ taskId: grantInfo?.taskId || null, authorizedFrames: authFrames });
      }
    }
    if (method === 'Page.createIsolatedWorld' && !session.child && tab && params?.worldName === 'wcu-frame-read' && Number.isInteger(result?.executionContextId)) {
      if (getDocVersion(session.tabId) === expectedDocVersion) {
        const wc = getTabWorldCache(session.tabId);
        if (wc && wc.docVersion === expectedDocVersion && wc.mainFrameId && params.frameId === wc.mainFrameId) {
          wc.readWorldContextId = result.executionContextId;
        }
      }
    }
    if (accessKey(session.tabId) !== epoch || sessions.get(sessionId) !== session) throw new Error('The tab connection ended.');
    try { dshTaskRecorder.note(session.tabId, method, params ?? {}, Boolean(session.child)); } catch { }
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

// The user stopped DSH here: bump revokeEpoch and invalidate queued writes FIRST,
// engage persistent lock on canceled_by_user, then let go of every tab.
async function userStop(reason) {
  const first = Date.now() - stoppedAt > 1000;
  stoppedAt = Date.now();
  // Step 1 (synchronous FIRST): bump revokeEpoch & invalidate all grants before detaching.
  accessEpoch++;
  clearHandoffState(reason || 'user_stop');
  const isUserBannerCancel = reason === 'canceled_by_user';
  if (isUserBannerCancel) {
    userCanceledLock = true;
    dshTabAccess.setCanceledByUserLock?.(true);
    void persistCanceledLock(true);
    refreshBadge();
    const cancelWorkingId = pickWorkingTabId();
    const cancelWorkingSid = cancelWorkingId !== null ? tabs.get(cancelWorkingId)?.hostSessionId : '';
    const cancelHost = cancelWorkingSid
      ? connectedHosts.find(h => h.hostSessionId === cancelWorkingSid)
      : (connectedHosts.length === 1 ? connectedHosts[0] : null);
    const cancelHostName = cancelHost && cancelHost.id !== 'dsh' && cancelHost.name ? cancelHost.name.trim() : '';
    const cancelTitle = cancelHostName
      ? (chrome.i18n?.getMessage?.('notify_cancel_lock_title_host', [cancelHostName]) || `${cancelHostName} locked and stopped`)
      : (chrome.i18n?.getMessage?.('notify_cancel_lock_title') || 'DSH locked and stopped');
    void notifyIfPermitted(
      'dsh-canceled-lock',
      cancelTitle,
      chrome.i18n?.getMessage?.('notify_cancel_lock_body') || 'You canceled the browser debugging banner; open the extension popup to re-enable.'
    );
  }
  const store = getSessionStore();
  const revokePromise = store && typeof store.revokeAndBumpEpoch === 'function'
    ? store.revokeAndBumpEpoch({ all: true }).catch(() => {})
    : Promise.resolve();
  dshTabAccess.reset({ all: true });
  reconciledSessions.clear();
  // Notify host synchronously BEFORE yielding on async teardown so DSH.userStopped
  // always enters the native-messaging FIFO ahead of any in-flight command rejections.
  if (first || isUserBannerCancel) emit('DSH.userStopped', { reason, persistentLock: isUserBannerCancel });
  // Step 2: stop active recordings, downloads, library requests & visual tab groups.
  for (const tabId of [...recordingByTab.keys()]) await stopRecording(tabId, reason);
  dshTaskDownloads.clear();
  dshLibraryRequests.reset();
  void dshTaskTabGroups.reset();
  await revokePromise;
  // Step 3: detach every tab cleanly.
  for (const tab of [...tabs.values()]) await detach(tab.session, reason);
}

// A stale dashboard card must never stop a subsequent task on the same tab.
// DSH.userStopped is a browser-wide emergency stop. Detach only the selected session.
async function stopTabByUser(tabId, recordId) {
  const tab = tabs.get(tabId);
  if (!tab || !recordId || !dshTaskRecorder.cancel(tabId, recordId)) return { ok: false, error: 'STALE_TASK' };
  const reason = 'dashboard_page_stop';
  pageStoppedAt.set(tabId, Date.now());
  if ((handoffState.active || handoffState.privacyCurtain) && handoffState.tabId === tabId) {
    clearHandoffState(reason);
  }
  const sessionId = tab.session;
  if (sessionId && sessions.has(sessionId)) {
    await detach(sessionId, reason).catch(() => { });
  } else {
    forget(tabId, reason);
    await chrome.debugger.detach({ tabId }).catch(() => { });
  }
  return { ok: true, tabId, detached: true };
}

// Read-only tab activation for a live dashboard record. Never activates a
// reused tabId from a finished history entry or an unrelated task, and never
// cancels or mutates the active session.
async function watchTabByUser(tabId, recordId) {
  const tab = tabs.get(tabId);
  if (!tab || !recordId || !dshTaskRecorder.hasLiveRecord?.(tabId, recordId)) {
    return { ok: false, error: 'STALE_TASK' };
  }
  try {
    await chrome.tabs.update(tabId, { active: true });
    const liveTab = await chrome.tabs.get(tabId);
    if (liveTab && Number.isInteger(liveTab.windowId)) {
      await chrome.windows.update(liveTab.windowId, { focused: true });
    }
    return { ok: true, tabId };
  } catch {
    return { ok: false, error: 'TAB_UNAVAILABLE' };
  }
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
  const hasPendingBorrows = (dshTabAccess.listPendingBorrows?.()?.length ?? 0) > 0;
  if (!version || tabs.size || attaching.size || recordingByTab.size || recordLifecycleByTab.size || teardownByTab.size ||
      handoffState.active || handoffState.privacyCurtain || contextInboxPending.size || hasPendingBorrows ||
      !newer(version, chrome.runtime.getManifest().version)) return;
  if (typeof chrome?.runtime?.getContexts === 'function') {
    const openUi = await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL', 'POPUP'] }).catch(() => []);
    if (Array.isArray(openUi) && openUi.length > 0) return;
  }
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
    clearConnectedHosts();
    accessEpoch++;
    if (message.clearHandoff === true) clearHandoffState('reset');
    dshTaskDownloads.negotiate(null);
    dshLibraryRequests.reset();
    reconciledSessions.clear();
    if (typeof message.hostSessionId === 'string' && message.hostSessionId.trim()) {
      const targetSid = normalizeSessionId(message.hostSessionId);
      dshTabAccess.reset({ hostSessionId: targetSid });
      void getSessionStore()?.revokeAndBumpEpoch?.({ hostSessionId: targetSid }).catch(() => {});
    } else {
      dshTabAccess.reset({ all: true });
      void dshTaskTabGroups.reset();
    }
    for (const tab of [...tabs.values()]) void detach(tab.session, 'reset');
    discover = false;
  } else if (message.type === 'welcome') {
    retryMs = 1000;
    if (Number.isInteger(message.browserPid) && message.browserPid > 0) hostBrowserPid = message.browserPid;
    if (Number.isInteger(message.hostPid) && message.hostPid > 0) hostProcessPid = message.hostPid;
    if (Array.isArray(message.workflows)) hostWorkflows = sanitizeWorkflowMetadataList(message.workflows);
    if (Array.isArray(message.recipes)) hostRecipes = sanitizeWorkflowMetadataList(message.recipes);
    hostDiag = { state: 'connected', stage: 'connected', at: Date.now() };
    void persistSessionMeta();
    const sid = typeof message.hostSessionId === 'string' && message.hostSessionId.trim()
      ? message.hostSessionId.trim()
      : '';
    if (sid) {
      primaryHostSessionId = sid.slice(0, 128);
      void ready.then(() => ensureSessionReconciled(sid));
    }
    if (!tabs.size) setState('connected');
    notifyReconnectWaiters('connected');
    resyncHandoffOnHandshake(message.handoffState ?? message.handoff ?? null);
    if (message.extensionVersion) void offerUpdate(message.extensionVersion);
  } else if (message.type === 'recording-draft-saved') {
    try { handleRecordingDraftSaved(message); } catch {}
  } else if (message.type === 'workflows-catalog' || message.type === 'workflows') {
    if (Array.isArray(message.workflows)) hostWorkflows = sanitizeWorkflowMetadataList(message.workflows);
    if (Array.isArray(message.recipes)) hostRecipes = sanitizeWorkflowMetadataList(message.recipes);
    chrome.runtime.sendMessage({ type: 'changed' }).catch(() => {});
  } else if (message.type === 'state') {
    if (Number.isInteger(message.browserPid) && message.browserPid > 0) hostBrowserPid = message.browserPid;
    if (Number.isInteger(message.hostPid) && message.hostPid > 0) hostProcessPid = message.hostPid;
    if (Array.isArray(message.workflows)) hostWorkflows = sanitizeWorkflowMetadataList(message.workflows);
    if (Array.isArray(message.recipes)) hostRecipes = sanitizeWorkflowMetadataList(message.recipes);
    if (message.stage || message.reason || message.errorCode || message.win32Error || message.elevated !== undefined) {
      hostDiag = {
        state: message.state,
        ...(message.stage ? { stage: message.stage } : {}),
        ...(message.reason ? { reason: message.reason } : {}),
        ...(message.errorCode ? { errorCode: message.errorCode } : {}),
        ...(Number.isInteger(message.win32Error) ? { win32Error: message.win32Error } : {}),
        ...(typeof message.elevated === 'boolean' ? { elevated: message.elevated } : {}),
        at: Date.now(),
      };
    } else if (message.state === 'connected') {
      hostDiag = { state: 'connected', stage: 'connected', at: Date.now() };
    }
    void persistSessionMeta();
    if (message.state === 'connected') {
      const sid = typeof message.hostSessionId === 'string' && message.hostSessionId.trim()
        ? message.hostSessionId.trim()
        : '';
      if (sid) {
        primaryHostSessionId = sid.slice(0, 128);
        void ready.then(() => ensureSessionReconciled(sid));
      }
    }
    if (message.state === 'waiting' || message.state === 'off') {
      clearConnectedHosts();
    }
    if (!tabs.size && ['connected','waiting'].includes(message.state)) setState(message.state);
    if (message.state === 'connected') {
      notifyReconnectWaiters('connected');
      resyncHandoffOnHandshake(message.handoffState ?? message.handoff ?? null);
    } else if (message.reason && message.reason !== 'waiting_for_dsh' && message.reason !== 'connected') {
      notifyReconnectWaiters(message.reason);
    }
    if (message.extensionVersion) void offerUpdate(message.extensionVersion);
  }
}

async function onMessage(message, source) {
  if (message?.type) { control(message); return; }
  const { id, method, params, sessionId } = message ?? {};
  if (typeof method !== 'string') return;
  if (id === undefined) {
    if (method === 'DSH.recordingDraftSaved') {
      try { handleRecordingDraftSaved(params ?? {}); } catch {}
    } else if (method === 'DSH.workflowsCatalog' || method === 'DSH.workflowsUpdated') {
      if (params && typeof params === 'object' && !Array.isArray(params)) {
        if (Array.isArray(params.workflows)) hostWorkflows = sanitizeWorkflowMetadataList(params.workflows);
        if (Array.isArray(params.recipes)) hostRecipes = sanitizeWorkflowMetadataList(params.recipes);
        chrome.runtime.sendMessage({ type: 'changed' }).catch(() => {});
      }
    } else if (method === 'DSH.hostIdentity') {
      if (params && typeof params === 'object' && !Array.isArray(params)) {
        updateConnectedHosts(params);
      }
    }
    return;
  }
  notifyReconnectWaiters('connected');
  const hostSessionId = normalizeSessionId(message.hostSessionId ?? params?.hostSessionId);
  try {
    await ready;
    await ensureSessionReconciled(hostSessionId);
    const result = sessionId
      ? await tabCommand(sessionId, method, params, hostSessionId)
      : await browserCommand(method, params, hostSessionId);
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
      if (rec.active && rec.epoch === accessEpoch && rec.isolatedContextIds.has(params.executionContextId) && (rec.trustedUiConsent || dshTabAccess.hasRecordGrant(source.tabId, rec.origin, rec.recordingId))) {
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
    tab.styledIndicatorContextId = null;
    tab.styledIndicatorKey = null;
    tab.nodeMeta?.clear();
    tab.objectToBackend?.clear();
    tab.focusedBackendKey = null;
    tab.focusedMeta = null;
    tab.lastHitMeta = null;
    tab.lastCheckedCheckboxes = null;
    tab.pendingNetDiag?.clear();
    webMcpByTab.delete(source.tabId);
    tab.mainFrameId = params.frame.id || tab.mainFrameId;
    bumpDocVersion(source.tabId);
    invalidateTabWorldCache(source.tabId);
    if (params.frame.id) {
      const wc = getTabWorldCache(source.tabId);
      if (wc) {
        wc.mainFrameId = params.frame.id;
        wc.mainFrameUrl = typeof params.frame.url === 'string' ? params.frame.url : '';
      }
    }
    dshTaskDownloads.forget(source.tabId, emit);
    const diag = ensureTabDiagnostics(source.tabId);
    if (diag) {
      const allowedMain = dshDebugPolicy.urls(params.frame.url, true) && tab.mainFrameId ? [tab.mainFrameId] : [];
      diag.setTaskScope({ taskId: tab.taskId ?? null, authorizedFrames: allowedMain });
    }
  }
  if (!source.sessionId && method === 'Runtime.executionContextDestroyed' && Number.isInteger(params?.executionContextId)) {
    invalidateTabWorldCache(source.tabId, { contextId: params.executionContextId });
  }
  if (!source.sessionId && method === 'Runtime.executionContextsCleared') {
    invalidateTabWorldCache(source.tabId, { keepMainFrame: true });
  }
  if (!source.sessionId && method === 'Page.navigatedWithinDocument' && (!params?.frameId || !tab.mainFrameId || params.frameId === tab.mainFrameId)) {
    tab.lastHitMeta = null;
    tab.lastCheckedCheckboxes = null;
    bumpDocVersion(source.tabId, { syncTabAccess: false });
  }
  if (method === 'Page.javascriptDialogOpening' || method === 'Page.javascriptDialogClosed') {
    let targetSessionId = tab.session;
    let childFrameId = '';
    if (source.sessionId) {
      const matchedEntry = [...frames.entries()].find(([, frame]) =>
        frame.tabId === source.tabId && frame.child === source.sessionId,
      );
      if (matchedEntry && !visibleFrame(matchedEntry[1].info)) return;
      if (matchedEntry) childFrameId = matchedEntry[0];
      const childPluginSession = children.get(`${source.tabId} ${source.sessionId}`);
      if (childPluginSession) {
        targetSessionId = childPluginSession;
      } else if (method === 'Page.javascriptDialogClosed' &&
                 tab.openDialog?.childSessionId === source.sessionId &&
                 tab.openDialog.pluginSessionId) {
        targetSessionId = tab.openDialog.pluginSessionId;
      }
    }
    if (method === 'Page.javascriptDialogOpening') {
      tab.openDialog = {
        type: String(params?.type ?? '').toLowerCase(),
        ...(source.sessionId ? { childSessionId: source.sessionId } : {}),
        ...(childFrameId ? { frameId: childFrameId } : {}),
        pluginSessionId: targetSessionId,
      };
    } else {
      if (!tab.openDialog || (tab.openDialog.childSessionId || null) !== (source.sessionId || null)) {
        return;
      }
      tab.openDialog = null;
    }
    tab.last = Date.now();
    const safe = dshDebugPolicy.event(method, params);
    if (safe) emit(method, safe, targetSessionId);
    return;
  }
  if (method === 'Page.frameDetached' && typeof params?.frameId === 'string') {
    diagnosticsByTab.get(source.tabId)?.revokeFrame(params.frameId);
  }
  if (method === 'Page.downloadWillBegin' || method === 'Page.downloadProgress') {
    if (!source.sessionId) dshTaskDownloads.event(source.tabId, method, params, emit);
    return;
  }
  if (method === 'Target.attachedToTarget') {
    // Auto-attach (above), not the plugin, asked for these.
    if (params.targetInfo?.type !== 'iframe') return;
    const isVis = visibleFrame(params.targetInfo);
    frames.set(params.targetInfo.targetId, { tabId: source.tabId, child: params.sessionId, info: params.targetInfo, pageEnabled: isVis });
    capMap(frames, 256);
    void autoAttach({ tabId: source.tabId, sessionId: params.sessionId });
    if (isVis) {
      void chrome.debugger.sendCommand({ tabId: source.tabId, sessionId: params.sessionId }, 'Page.enable', {}).catch(() => {});
      const safeAttached = dshDebugPolicy.event('Page.frameAttached', {
        frameId: params.targetInfo.targetId,
        parentFrameId: params.targetInfo.parentFrameId || tab.mainFrameId || '',
      });
      if (safeAttached) {
        tab.last = Date.now();
        emit('Page.frameAttached', safeAttached, tab.session);
      }
    }
    return;
  }
  if (method === 'Target.detachedFromTarget') {
    if (tab.openDialog?.childSessionId && tab.openDialog.childSessionId === params.sessionId) {
      const prevPluginSession = tab.openDialog.pluginSessionId;
      tab.openDialog = null;
      if (prevPluginSession === tab.session) {
        emit('Page.javascriptDialogClosed', {}, tab.session);
      }
    }
    for (const [targetId, frame] of frames) {
      if (frame.tabId === source.tabId && frame.child === params.sessionId) {
        frames.delete(targetId);
        diagnosticsByTab.get(source.tabId)?.revokeFrame(targetId);
      }
    }
    const key = `${source.tabId} ${params.sessionId}`, held = children.get(key);
    if (held) { children.delete(key); sessions.delete(held); emit('Target.detachedFromTarget', { sessionId: held, reason: 'frame' }); }
    return;
  }
  if (method === 'Target.targetInfoChanged') {
    const frame = frames.get(params.targetInfo?.targetId);
    if (frame) {
      frame.info = params.targetInfo;
      if (!frame.pageEnabled && visibleFrame(frame.info) && frame.child) {
        frame.pageEnabled = true;
        void chrome.debugger.sendCommand({ tabId: frame.tabId, sessionId: frame.child }, 'Page.enable', {}).catch(() => {});
        const safeAttached = dshDebugPolicy.event('Page.frameAttached', {
          frameId: frame.info?.targetId || params.targetInfo?.targetId,
          parentFrameId: frame.info?.parentFrameId || tab.mainFrameId || '',
        });
        if (safeAttached) {
          tab.last = Date.now();
          emit('Page.frameAttached', safeAttached, tab.session);
        }
      }
    }
    return;
  }
  if (method === 'Page.frameAttached' && source.sessionId) {
    const matchedEntry = [...frames.entries()].find(([, frame]) =>
      frame.tabId === source.tabId && frame.child === source.sessionId,
    );
    if (!matchedEntry || !visibleFrame(matchedEntry[1].info)) return;
    const targetSessionId = children.get(`${source.tabId} ${source.sessionId}`) || tab.session;
    const safe = dshDebugPolicy.event('Page.frameAttached', params);
    if (safe) {
      tab.last = Date.now();
      emit('Page.frameAttached', safe, targetSessionId);
    }
    return;
  }
  const sessionId = source.sessionId ? children.get(`${source.tabId} ${source.sessionId}`) : tab.session;
  if (!sessionId) return;
  let authorizedChildFrameId = '';
  if (source.sessionId) {
    const matchedFrame = [...frames.entries()].find(([, frame]) =>
      frame.tabId === source.tabId && frame.child === source.sessionId && visibleFrame(frame.info),
    );
    if (!matchedFrame) return;
    authorizedChildFrameId = matchedFrame[0];
  }
  // Feed strictly desensitized local-only network/console failures into diagnostics-buffer
  // ONLY AFTER tab/session/frame authorization passes; NEVER reverse-authorize frames from events.
  if (!handoffState.privacyCurtain && !recordingByTab.has(source.tabId) && typeof dshDebugPolicy.diagnosticsEvent === 'function') {
    const diagEv = dshDebugPolicy.diagnosticsEvent(method, params);
    if (diagEv) {
      const diag = diagnosticsByTab.get(source.tabId);
      const pendingMap = tab.pendingNetDiag || (tab.pendingNetDiag = new Map());
      const computeDurationMs = (started, endCdpTs) => {
        if (!started) return 0;
        if (Number.isFinite(started.cdpTs) && Number.isFinite(endCdpTs) && endCdpTs >= started.cdpTs) {
          return Math.min(600000, Math.round((endCdpTs - started.cdpTs) * 1000));
        }
        if (Number.isFinite(started.at)) {
          return Math.min(600000, Math.max(0, Date.now() - started.at));
        }
        return 0;
      };
      if (diagEv.kind === 'network_start') {
        pendingMap.set(diagEv.requestId, {
          resourceType: diagEv.resourceType,
          method: diagEv.method,
          originPath: diagEv.originPath,
          frameId: source.sessionId ? (diagEv.frameId || authorizedChildFrameId) : (diagEv.frameId || tab.mainFrameId || ''),
          cdpTs: diagEv.cdpTs,
          at: Date.now(),
          status: 0,
        });
        capMap(pendingMap, MAX_PENDING_NET_DIAG_PER_TAB);
      } else if (diagEv.kind === 'network_response') {
        const started = pendingMap.get(diagEv.requestId);
        if (started) {
          started.status = diagEv.status;
          if (!started.originPath && diagEv.originPath) started.originPath = diagEv.originPath;
          if (!started.frameId && diagEv.frameId) started.frameId = diagEv.frameId;
          const dur = computeDurationMs(started, diagEv.cdpTs);
          if (dur >= SLOW_XHR_FETCH_MS && diag && started.frameId) {
            pendingMap.delete(diagEv.requestId);
            diag.recordNetworkEvent({
              taskId: tab.taskId ?? null,
              frameId: started.frameId,
              resourceType: started.resourceType,
              status: diagEv.status,
              slow: true,
              method: started.method,
              originPath: started.originPath,
              errorText: 'slow_request',
              durationMs: dur,
            });
          }
        }
      } else if (diagEv.kind === 'network_finish') {
        const started = pendingMap.get(diagEv.requestId);
        if (started) {
          pendingMap.delete(diagEv.requestId);
          const dur = computeDurationMs(started, diagEv.cdpTs);
          if (dur >= SLOW_XHR_FETCH_MS && started.status > 0 && started.status < 400 && diag && started.frameId) {
            diag.recordNetworkEvent({
              taskId: tab.taskId ?? null,
              frameId: started.frameId,
              resourceType: started.resourceType,
              status: started.status,
              slow: true,
              method: started.method,
              originPath: started.originPath,
              errorText: 'slow_request',
              durationMs: dur,
            });
          }
        }
      } else {
        const started = diagEv.kind === 'network' && diagEv.requestId ? pendingMap.get(diagEv.requestId) : null;
        if (started && diagEv.requestId) pendingMap.delete(diagEv.requestId);
        const frameId = source.sessionId
          ? (diagEv.frameId || started?.frameId || authorizedChildFrameId)
          : (diagEv.frameId || started?.frameId || tab.mainFrameId || '');
        if (diag && frameId) {
          if (diagEv.kind === 'network') {
            const resType = (diagEv.resourceType && diagEv.resourceType !== 'Other')
              ? diagEv.resourceType
              : (started?.resourceType || 'Other');
            diag.recordNetworkEvent({
              taskId: tab.taskId ?? null,
              frameId,
              resourceType: resType,
              status: diagEv.status,
              failed: diagEv.failed,
              method: started?.method || '',
              originPath: diagEv.originPath || started?.originPath || '',
              errorText: diagEv.errorText || '',
              durationMs: computeDurationMs(started, diagEv.cdpTs),
            });
          } else if (diagEv.kind === 'console') {
            diag.recordConsoleEvent({
              taskId: tab.taskId ?? null,
              frameId,
              level: diagEv.level,
              name: diagEv.name,
              message: diagEv.message,
              unhandledRejection: diagEv.unhandledRejection,
            });
          }
        }
      }
    }
  }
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

function runMaintenanceTick() {
  const now = Date.now();
  dshTabAccess.prune?.(now);
  if (tabs.size === 0 && recordingByTab.size === 0) {
    maybeStopMaintenanceTimer();
    return;
  }
  for (const [tabId, rec] of [...recordingByTab]) {
    if (now >= rec.deadline) void stopRecording(tabId, 'timeout');
  }
  if (recordingByTab.size > 0 && port && (now - lastKeepaliveAt >= 20000)) {
    lastKeepaliveAt = now;
    post({ type: 'keepalive', at: now });
  }
  if (now - lastPruneAt >= 60000) {
    lastPruneAt = now;
    getAccessPolicy()?.prune?.();
    dshTaskDownloads?.prune?.(now);
  }
  for (const [tabId, tab] of tabs) {
    if (recordingByTab.has(tabId)) continue;
    if (tab.openDialog) continue;
    if ((handoffState.active || handoffState.privacyCurtain) && handoffState.tabId === tabId) continue;
    if (now - tab.last > IDLE_DETACH_MS) void detach(tab.session, 'idle');
    else if (tab.indicatorContext && !tab.renewingCursor) {
      const renewCtxId = tab.indicatorContext;
      tab.renewingCursor = true;
      void chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
        contextId: renewCtxId, expression: 'globalThis.__dshCursorLease?.renew()'
      }).catch(err => {
        if (isContextNotFoundError(err)) invalidateTabWorldCache(tabId, { contextId: renewCtxId });
      }).finally(() => { tab.renewingCursor = false; });
    }
  }
  if (tabs.size === 0 && recordingByTab.size === 0) {
    maybeStopMaintenanceTimer();
  }
}

function ensureMaintenanceTimer() {
  if (maintenanceTimer !== null) return;
  if (tabs.size === 0 && recordingByTab.size === 0) return;
  maintenanceTimer = setInterval(runMaintenanceTick, 2000);
}

function maybeStopMaintenanceTimer() {
  if (maintenanceTimer === null) return;
  if (tabs.size > 0 || recordingByTab.size > 0) return;
  clearInterval(maintenanceTimer);
  maintenanceTimer = null;
}

chrome.alarms?.onAlarm?.addListener?.((alarm) => {
  if (alarm?.name !== RECORD_KEEPALIVE_ALARM) return;
  const now = Date.now();
  for (const [tabId, rec] of [...recordingByTab]) {
    if (now >= rec.deadline) void stopRecording(tabId, 'timeout');
  }
  if (!recordingByTab.size) chrome.alarms.clear(RECORD_KEEPALIVE_ALARM).catch(() => { });
});

chrome.tabs.onCreated.addListener(async tab => {
  rememberTabTitle(tab);
  if (!discover) return;
  const target = (await pageTargets()).find(item => item.tabId === tab.id);
  if (target) emit('Target.targetCreated', { targetInfo: targetInfo(target, tab) });
});
chrome.tabs.onUpdated.addListener(async (tabId, change, tab) => {
  if (tab) rememberTabTitle(tab);
  const activeRec = recordingByTab.get(tabId);
  const recNextUrl = change?.url || tab?.pendingUrl;
  if (activeRec && recNextUrl) {
    const recNextOrigin = dshTabAccess.site(recNextUrl);
    if (!recNextOrigin || recNextOrigin !== activeRec.origin) {
      void stopRecordingInstance(activeRec, 'cross_origin');
    }
  }
  if (change.title && tabs.has(tabId)) {
    chrome.runtime.sendMessage({ type: 'changed', activeTabDiverged: computeActiveTabDiverged() }).catch(() => {});
  }
  if (change.url || tab.pendingUrl) dshTaskDownloads.onUrl(tabId, tab.pendingUrl || change.url, emit);
  if (!discover || !(change.title || change.url || change.status)) return;
  const target = (await pageTargets()).find(item => item.tabId === tabId);
  if (target) emit('Target.targetInfoChanged', { targetInfo: targetInfo(target, tab) });
});
chrome.tabs.onUpdated?.addListener((tabId, change) => {
  if (change && (change.url !== undefined || change.status === 'loading')) {
    syncDocVersionFromTabAccess(tabId);
    invalidateTabWorldCache(tabId);
  }
});
function nudgeReconnect() {
  if (port || !allowed || userCanceledLock) return false;
  const now = Date.now();
  if (now - lastReconnectNudgeAt < RECONNECT_NUDGE_DEBOUNCE_MS) return false;
  lastReconnectNudgeAt = now;
  retryMs = 1000;
  connect();
  return true;
}

if (chrome?.tabs?.onActivated?.addListener) {
  chrome.tabs.onActivated.addListener(activeInfo => {
    nudgeReconnect();
    if (!activeInfo || !Number.isInteger(activeInfo.tabId)) return;
    activeTabId = activeInfo.tabId;
    void ensureTabTitle(activeInfo.tabId);
    const diverged = computeActiveTabDiverged();
    if (diverged && !tabTitles.has(diverged.workingTabId)) {
      void ensureTabTitle(diverged.workingTabId).then(title => {
        const latest = computeActiveTabDiverged();
        if (latest && title) latest.workingTitle = title;
        chrome.runtime.sendMessage({ type: 'changed', activeTabDiverged: latest }).catch(() => {});
      });
      return;
    }
    chrome.runtime.sendMessage({ type: 'changed', activeTabDiverged: diverged }).catch(() => {});
  });
}
if (chrome?.windows?.onFocusChanged?.addListener) {
  chrome.windows.onFocusChanged.addListener(windowId => {
    if (!Number.isInteger(windowId) || windowId < 0) return;
    nudgeReconnect();
    if (typeof chrome?.tabs?.query !== 'function') return;
    void chrome.tabs.query({ active: true, windowId }).then(list => {
      const first = Array.isArray(list) ? list[0] : null;
      if (!first || !Number.isInteger(first.id)) return;
      activeTabId = first.id;
      rememberTabTitle(first);
      chrome.runtime.sendMessage({ type: 'changed', activeTabDiverged: computeActiveTabDiverged() }).catch(() => {});
    }).catch(() => {});
  });
}
chrome.tabs.onRemoved.addListener(tabId => {
  pageStoppedAt.delete(tabId);
  if (recordingByTab.has(tabId)) void stopRecording(tabId, 'tab_closed');
  if ((handoffState.active || handoffState.privacyCurtain) && handoffState.tabId === tabId) {
    clearHandoffState('tab_closed');
  }
  tabTitles.delete(tabId);
  if (activeTabId === tabId) activeTabId = null;
  docVersions.delete(tabId);
  diagnosticsByTab.delete(tabId);
  webMcpByTab.delete(tabId);
  recoveredGroupAnchors.delete(tabId);
  dshTabAccess.closed(tabId);
  revoked.delete(tabId);
  const targetId = targetIds.get(tabId);
  targetIds.delete(tabId);
  if (discover && targetId) emit('Target.targetDestroyed', { targetId });
});

const TERMINAL_HOST_DIAG_REASONS = new Set([
  'config_unreadable',
  'secret_unreadable',
  'access_denied',
  'frame_too_large',
  'auth_denied',
  'challenge_invalid',
  'server_auth_failed',
  'extension_hello_timeout',
]);

// Drops active debugger sessions without telling the plugin (the port is gone).
// Passive disconnects preserve persisted session leases & tab-group anchors so
// reconnect/SW-restart reconciliation can resume read-only leases seamlessly.
function dropAll({ revokePersisted = false } = {}) {
  for (const tabId of [...recordingByTab.keys()]) void stopRecording(tabId, 'disconnected');
  accessEpoch++;
  if (revokePersisted) clearHandoffState('disconnected');
  dshTaskDownloads.negotiate(null);
  dshLibraryRequests.reset();
  reconciledSessions.clear();
  if (revokePersisted) {
    void getSessionStore()?.revokeAndBumpEpoch?.({ all: true }).catch(() => {});
    dshTabAccess.reset({ all: true });
    void dshTaskTabGroups.reset();
    diagnosticsByTab.clear();
    webMcpByTab.clear();
    recoveredGroupAnchors.clear();
    tabTitles.clear();
    hostWorkflows = [];
    hostRecipes = [];
    lastRecordingDraft = null;
  } else {
    dshTabAccess.reset({ volatileOnly: true });
  }
  for (const tab of [...tabs.values()]) void detach(tab.session, 'disconnected');
  tabs.clear();
  sessions.clear();
  children.clear();
  frames.clear();
  inFlightByTab.clear();
  attaching.clear();
  discover = false;
  maybeStopMaintenanceTimer();
}

function connect() {
  clearTimeout(retryTimer); retryTimer = null;
  if (port || !allowed || userCanceledLock) return;
  const current = chrome.runtime.connectNative(HOST);
  port = current;
  current.onMessage.addListener(message => {
    if (port !== current || !allowed) return;
    if ((message?.type === 'state' && message.state === 'connected') || message?.type === 'welcome' || !message?.type) {
      retryMs = 1000;
    }
    hostError = '';
    void onMessage(message, current);
  });
  current.onDisconnect.addListener(() => {
    // Read so the browser does not log it as unchecked; the popup shows it.
    const error = chrome.runtime.lastError?.message ?? '';
    if (port !== current) return;
    port = null;
    hostError = error;
    hostBrowserPid = null;
    hostProcessPid = null;
    clearConnectedHosts();
    const reason = /not found/i.test(error)
      ? 'native_host_missing'
      : (/forbidden/i.test(error) ? 'host_forbidden' : 'disconnected');
    const preserveTerminalDiag = reason === 'disconnected' &&
      hostDiag &&
      TERMINAL_HOST_DIAG_REASONS.has(hostDiag.reason) &&
      Number.isFinite(hostDiag.at) &&
      (Date.now() - hostDiag.at) <= 3000;
    hostDiag = preserveTerminalDiag
      ? { ...hostDiag, state: 'off', at: Date.now() }
      : { state: 'off', stage: 'connect', reason, at: Date.now() };
    void persistSessionMeta();
    dropAll({ revokePersisted: false });
    setState('off');
    notifyReconnectWaiters(reason);
    const jittered = Math.max(500, Math.round(retryMs * (0.8 + Math.random() * 0.4)));
    retryTimer = setTimeout(connect, jittered);
    retryMs = Math.min(retryMs * 2, 30000);
  });
  post({
    type: 'extension-hello',
    id: chrome.runtime.id,
    version: chrome.runtime.getManifest().version,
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
    outlinePageMeta: 1,
    fastProbe: 1,
    trustedRedaction: 1,
    webMcpProbe: 1,
    contextInbox: 1,
    handoffSync: 1,
    focusTab: 1,
    brokerMux: 1,
    userAgent: navigator.userAgent,
    product: product(),
    profile,
  });
  setState('waiting');
}

async function setAllowed(value) {
  await ready;
  allowed = value;
  await chrome.storage.local.set({ allowed });
  if (allowed) {
    if (userCanceledLock) {
      userCanceledLock = false;
      dshTabAccess.setCanceledByUserLock?.(false);
      await persistCanceledLock(false);
    }
    retryMs = 1000;
    connect();
    return;
  }
  clearTimeout(retryTimer); retryTimer = null;
  const current = port; port = null;
  dropAll({ revokePersisted: true });
  try { current?.disconnect(); } catch { }
  setState('paused');
}

// Right-click "Send current page / selected text to DSH" context menu.
// Captures selectionText + tab.url (<= 4000 chars), excludes protected/incognito/unauthorized
// contexts, stages a preview in the companion side panel first, and tags untrustedPageText: true.
function onContextInboxClick(info, tab) {
  if (!info || info.menuItemId !== CONTEXT_SEND_MENU_ID) return;
  if (!tab || tab.incognito === true || !dshDebugPolicy.urls(tab.url, false)) return;
  if (!allowed || userCanceledLock || handoffState.privacyCurtain) return;
  const origin = dshTabAccess.site(tab.url);
  if (!origin) return;
  const rawSelection = typeof info.selectionText === 'string' ? info.selectionText : '';
  const cleanedSelection = rawSelection.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ').trim();
  const truncated = cleanedSelection.length > MAX_SHARED_CONTEXT_CHARS;
  const text = cleanedSelection.slice(0, MAX_SHARED_CONTEXT_CHARS);
  const title = String(tab.title ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 200);
  const item = {
    id: crypto.randomUUID(),
    tabId: tab.id,
    origin,
    title,
    url: discoveryUrl(tab.url),
    text,
    hasSelection: Boolean(text),
    truncated,
    untrustedPageText: true,
    source: 'context_menu',
    status: 'preview',
    createdAt: Date.now(),
  };
  contextInboxPending.set(item.id, item);
  while (contextInboxPending.size > 20) {
    const oldest = contextInboxPending.keys().next().value;
    contextInboxPending.delete(oldest);
  }
  chrome.runtime.sendMessage({ type: 'context-inbox-changed' }).catch(() => {});
  if (Number.isInteger(tab.windowId) && tab.windowId >= 0) {
    void dshBrowserTools?.openLibrary?.(tab.windowId, true)?.catch?.(() => {});
  }
}

async function configureContextInboxMenu() {
  if (!chrome?.contextMenus || !chrome?.permissions?.contains) return;
  const hasPerm = await chrome.permissions.contains({ permissions: ['contextMenus'] }).catch(() => false);
  if (!hasPerm) return;
  if (chrome.contextMenus.onClicked && !chrome.contextMenus.onClicked.hasListener?.(onContextInboxClick)) {
    chrome.contextMenus.onClicked.addListener(onContextInboxClick);
  }
  const title = chrome.i18n?.getMessage?.('context_send_to_dsh') || 'Send page / selection to DSH';
  const props = {
    title,
    contexts: ['page', 'selection'],
    documentUrlPatterns: ['http://*/*', 'https://*/*'],
  };
  try {
    chrome.contextMenus.update(CONTEXT_SEND_MENU_ID, props, () => {
      if (chrome.runtime.lastError) {
        chrome.contextMenus.create({ id: CONTEXT_SEND_MENU_ID, ...props }, () => { void chrome.runtime.lastError; });
      }
    });
  } catch {}
}

function buildStatusPayload(divergedOverride) {
  const diverged = divergedOverride !== undefined ? divergedOverride : computeActiveTabDiverged();
  const workingId = pickWorkingTabId();
  const workingInfo = workingId !== null ? tabs.get(workingId) : null;
  return {
    state,
    allowed,
    error: hostError,
    hostDiag,
    userCanceledLock,
    version: chrome.runtime.getManifest().version,
    browserProduct: product(),
    profileTag: String(profile || '').slice(0, 8),
    tabs: [...tabs.keys()],
    recording: activeRecordingSummary(),
    activeTabDiverged: diverged,
    connectedHosts: connectedHosts.map(h => ({ ...h })),
    ...(connectedHostsOverflow > 0 ? { connectedHostsOverflow } : {}),
    ...(workingInfo?.sessionIdentity ? { sessionIdentity: { ...workingInfo.sessionIdentity } } : {}),
  };
}

function buildCompanionPayload(divergedOverride) {
  const firstTab = [...tabs.keys()][0] ?? null;
  const workingId = pickWorkingTabId();
  const webMcpTabId = [activeTabId, workingId, firstTab].find(
    id => Number.isInteger(id) && webMcpByTab.has(id)
  ) ?? null;
  const rawWebMcp = webMcpTabId !== null ? webMcpByTab.get(webMcpTabId) : null;
  const webMcpNames = Array.isArray(rawWebMcp?.toolNames)
    ? rawWebMcp.toolNames.slice(0, 32).map(name => String(name))
    : [];
  const webMcpStructuredTools = Array.isArray(rawWebMcp?.tools) && rawWebMcp.tools.length
    ? rawWebMcp.tools.slice(0, 32).map(t => ({ ...t, readOnly: true, autoInvokeAllowed: false }))
    : webMcpNames.map(name => ({ name, readOnly: true, autoInvokeAllowed: false }));
  const webMcpEntry = rawWebMcp
    ? {
        ...rawWebMcp,
        tabId: webMcpTabId,
        detected: Boolean(rawWebMcp.detected || webMcpNames.length > 0),
        toolCount: Number.isInteger(rawWebMcp.toolCount) ? rawWebMcp.toolCount : webMcpNames.length,
        toolNames: [...webMcpNames],
        tools: webMcpStructuredTools,
        readOnly: true,
        autoInvokeAllowed: false,
      }
    : null;
  const webMcpTools = {
    tabId: webMcpTabId,
    detected: Boolean(webMcpEntry?.detected),
    toolCount: webMcpEntry?.toolCount ?? 0,
    toolNames: [...webMcpNames],
    tools: webMcpStructuredTools,
    readOnly: true,
    autoInvokeAllowed: false,
  };
  const handoffCopy = {
    ...handoffState,
    ...(handoffState.ticketFactors ? { ticketFactors: { ...handoffState.ticketFactors } } : {}),
    checkedCheckboxes: Array.isArray(handoffState.checkedCheckboxes)
      ? handoffState.checkedCheckboxes.map(c => ({ ...c, riskTags: [...(c.riskTags ?? [])] }))
      : [],
  };
  return {
    ...buildStatusPayload(divergedOverride),
    policy: getAccessPolicy()?.getPolicy?.() ?? null,
    circuitBreaker: resolveCompanionCircuitState(),
    borrowedTabs: dshTabAccess.listBorrowedTabs?.() ?? [],
    pendingBorrows: dshTabAccess.listPendingBorrows?.() ?? [],
    handoff: handoffCopy,
    pendingConfirmation: buildPendingConfirmation(handoffCopy),
    downloads: (dshTaskDownloads.listRecords?.() ?? []).map(enrichDownloadRecord),
    contextInbox: [...contextInboxPending.values()].map(item => ({ ...item })),
    lastRecordingDraft: lastRecordingDraft ? { ...lastRecordingDraft } : null,
    workflows: hostWorkflows.map(w => ({ ...w })),
    recipes: hostRecipes.map(r => ({ ...r })),
    webMcp: webMcpEntry,
    webMcpTools,
    diagnostics: firstTab !== null && diagnosticsByTab.has(firstTab)
      ? diagnosticsByTab.get(firstTab).getSummary()
      : { windowMs: 30000, truncated: false, droppedCount: 0, network: [], console: [] },
  };
}

async function getSidePanelState() {
  await ready;
  const diverged = computeActiveTabDiverged();
  if (diverged && !tabTitles.has(diverged.workingTabId)) {
    const title = await ensureTabTitle(diverged.workingTabId);
    if (title) diverged.workingTitle = title;
  }
  return buildCompanionPayload(diverged);
}

globalThis.getSidePanelState = getSidePanelState;

const VALID_HANDOFF_OPS = new Set(['pause', 'focus', 'complete', 'stop', 'confirm_once', 'approve_once', 'takeover']);
function normalizeHandoffOp(op) {
  if (op === 'confirm_once' || op === 'approve_once') return 'approve_once';
  if (op === 'takeover') return 'pause';
  return op;
}
const TRUSTED_UI_TYPES = new Set([
  'status', 'allow', 'stop', 'start-recording', 'stop-recording', 'reconnect-now',
  'companion-status', 'resume-after-cancel', 'focusWorkingTab',
  'policy-get', 'policy-set-mode', 'policy-add-trusted-origin', 'policy-revoke-trusted-origin',
  'policy-revoke-all-trusted-origins', 'policy-reset-circuit-breaker',
  'tab-borrow-list', 'tab-borrow-approve', 'tab-borrow-deny', 'tab-borrow-return',
  'handoff-get', 'handoff-action',
  'context-inbox-list', 'context-inbox-send', 'context-inbox-discard',
  'downloads-list', 'diagnostics-get',
]);

async function handleTrustedUiMessage(message, sender) {
  await ready;
  if (!message || typeof message !== 'object' || Array.isArray(message) || !TRUSTED_UI_TYPES.has(message.type)) {
    return { ok: false, error: 'INVALID_SCHEMA' };
  }
  const trustedCtx = typeof dshTabAccess.resolveTrustedUiContext === 'function'
    ? await dshTabAccess.resolveTrustedUiContext(sender, ['POPUP', 'SIDE_PANEL'])
    : ((await dshTabAccess.verifyTrustedUiSender(sender, ['POPUP', 'SIDE_PANEL'])) ? { windowId: null } : null);
  if (!trustedCtx) return { ok: false, error: 'UNTRUSTED_SENDER' };
  const isPopupSender = sender.url === chrome.runtime.getURL('popup.html');
  const callerSource = isPopupSender ? 'popup' : 'side_panel';
  const handoffSource = isPopupSender ? 'popup' : 'sidepanel';
  const callerOpts = { source: callerSource, sender };

  switch (message.type) {
    case 'status':
      return buildStatusPayload();
    case 'reconnect-now': {
      if (userCanceledLock) {
        return { ...buildStatusPayload(), ok: false, connected: false, error: 'USER_CANCELED_LOCKED' };
      }
      if (!allowed) {
        return { ...buildStatusPayload(), ok: false, connected: false, error: 'BROWSER_CONTROL_PAUSED' };
      }
      retryMs = 1000;
      if (port && (state === 'connected' || state === 'working')) {
        return { ...buildStatusPayload(), ok: true, connected: true };
      }
      const waitHandshake = new Promise(resolve => {
        let settled = false;
        let timer = null;
        const finish = reason => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          reconnectWaiters.delete(finish);
          resolve(reason);
        };
        reconnectWaiters.add(finish);
        timer = setTimeout(() => finish('timeout'), 800);
      });
      if (port) {
        const posted = post({ type: 'reconnect-now' });
        if (!posted) {
          const dead = port;
          port = null;
          try { dead?.disconnect?.(); } catch {}
          connect();
        }
      } else {
        connect();
      }
      if (port && (state === 'connected' || state === 'working')) {
        notifyReconnectWaiters('connected');
      }
      await waitHandshake;
      const statusPayload = buildStatusPayload();
      const connected = Boolean(port && (statusPayload.state === 'connected' || statusPayload.state === 'working'));
      const reconnectReason = connected
        ? ''
        : (statusPayload.hostDiag?.reason || (statusPayload.state === 'off' ? 'host_disconnected' : 'waiting_for_dsh'));
      return {
        ...statusPayload,
        ok: connected,
        connected,
        ...(reconnectReason ? { reconnectReason } : {}),
      };
    }
    case 'companion-status':
      return await getSidePanelState();
    case 'focusWorkingTab': {
      const diverged = computeActiveTabDiverged();
      const borrowedList = dshTabAccess.listBorrowedTabs?.() ?? [];
      const isAllowedUiFocusTab = id =>
        Number.isInteger(id) && (
          tabs.has(id) ||
          ((handoffState.active || handoffState.privacyCurtain) && handoffState.tabId === id) ||
          borrowedList.some(item => item.tabId === id)
        );
      const requestedId = isAllowedUiFocusTab(message.tabId) ? message.tabId : null;
      const handoffTabId = (handoffState.active || handoffState.privacyCurtain) && Number.isInteger(handoffState.tabId)
        ? handoffState.tabId
        : null;
      const targetTabId = requestedId ?? diverged?.workingTabId ?? pickWorkingTabId() ?? handoffTabId;
      if (!Number.isInteger(targetTabId)) {
        return { ok: false, error: 'NO_WORKING_TAB' };
      }
      const focused = await activateTabAndWindow(targetTabId);
      if (!focused) return { ok: false, error: 'TAB_FOCUS_FAILED' };
      return {
        ok: true,
        focused: true,
        workingTabId: targetTabId,
        tabId: targetTabId,
        ...(focused.windowId !== null ? { windowId: focused.windowId } : {}),
        activeTabDiverged: focused.activeTabDiverged,
      };
    }
    case 'allow':
      if (typeof message.value !== 'boolean') return { ok: false, error: 'INVALID_SCHEMA' };
      await setAllowed(message.value);
      return buildStatusPayload();
    case 'resume-after-cancel':
      userCanceledLock = false;
      dshTabAccess.setCanceledByUserLock?.(false);
      await persistCanceledLock(false);
      refreshBadge();
      if (allowed && !port) connect();
      return buildStatusPayload();
    case 'stop':
      await userStop(callerSource);
      return buildStatusPayload();
    case 'start-recording': {
      if (userCanceledLock) return { ok: false, error: 'USER_CANCELED_LOCKED' };
      if (!allowed) return { ok: false, error: 'BROWSER_CONTROL_PAUSED' };
      if (isHostDisconnected()) return { ok: false, error: 'DSH_DISCONNECTED' };
      if (handoffState.privacyCurtain) return { ok: false, error: 'PRIVACY_CURTAIN_ACTIVE' };
      if (recordingByTab.size > 0 || recordLifecycleByTab.size > 0) {
        return { ok: false, error: 'WORKFLOW_RECORDING_ALREADY_ACTIVE', recording: activeRecordingSummary() };
      }
      let targetTab = null;
      const senderWindowId = Number.isInteger(trustedCtx?.windowId) && trustedCtx.windowId >= 0 ? trustedCtx.windowId : null;
      if (Number.isInteger(message.tabId) && message.tabId > 0) {
        targetTab = await chrome.tabs.get(message.tabId).catch(() => null);
        if (targetTab && senderWindowId !== null && Number.isInteger(targetTab.windowId) && targetTab.windowId !== senderWindowId) {
          return { ok: false, error: 'TAB_WINDOW_MISMATCH' };
        }
      } else {
        if (senderWindowId !== null) {
          const winTabs = await chrome.tabs.query({ active: true, windowId: senderWindowId }).catch(() => []);
          targetTab = winTabs?.[0] ?? null;
        }
        if (!targetTab) {
          const activeTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
          targetTab = activeTabs?.[0] ?? null;
        }
        if (!targetTab) {
          const fallbackTabs = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
          targetTab = fallbackTabs?.[0] ?? null;
        }
      }
      const tabUrl = targetTab?.pendingUrl || targetTab?.url || '';
      if (!targetTab || !Number.isInteger(targetTab.id) || targetTab.incognito || !dshDebugPolicy.urls(tabUrl, false) || !dshTabAccess.site(tabUrl)) {
        return { ok: false, error: 'INELIGIBLE_TAB' };
      }
      let targetId = targetIds.get(targetTab.id) || '';
      if (!targetId) {
        const found = (await pageTargets()).find(item => item.tabId === targetTab.id);
        targetId = found?.id || '';
      }
      if (!targetId) {
        return { ok: false, error: 'NO_TARGET_FOUND' };
      }
      const rawRecId = typeof message.recordingId === 'string' && RECORD_ID_RE.test(message.recordingId)
        ? message.recordingId
        : `rec-ui-${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      try {
        const started = await startRecording(
          {
            targetId,
            recordingId: rawRecId,
            ...(Number.isFinite(message.maxDurationMs) ? { maxDurationMs: message.maxDurationMs } : {}),
          },
          { trustedUiConsent: true }
        );
        emit('DSH.recordingStarted', {
          recordingId: started.recordingId,
          targetId,
          origin: started.origin,
          source: callerSource,
          deadline: started.deadline,
        });
        return {
          ok: true,
          ...buildStatusPayload(),
          ...started,
          recording: activeRecordingSummary(),
        };
      } catch (err) {
        return {
          ok: false,
          error: err?.code || err?.message || 'RECORDING_START_FAILED',
        };
      }
    }
    case 'stop-recording': {
      const rec = [...recordingByTab.values()][0];
      if (!rec) return buildStatusPayload();
      await stopRecording(rec.tabId, 'popup_stop_record');
      return buildStatusPayload();
    }
    case 'policy-get':
      return { ok: true, policy: getAccessPolicy()?.getPolicy?.() ?? null };
    case 'policy-set-mode': {
      const policy = getAccessPolicy();
      if (!policy || typeof message.mode !== 'string') return { ok: false, error: 'INVALID_SCHEMA' };
      const updated = await policy.setMode(message.mode, callerOpts);
      if (updated?.mode === 'strict') {
        dshTabAccess.revokeOriginGrant?.({});
      }
      chrome.runtime.sendMessage({ type: 'changed' }).catch(() => {});
      return { ok: true, policy: updated };
    }
    case 'policy-add-trusted-origin': {
      const policy = getAccessPolicy();
      if (!policy || typeof message.origin !== 'string') return { ok: false, error: 'INVALID_SCHEMA' };
      const entry = await policy.addTrustedOrigin(message.origin, {
        ...callerOpts,
        ...(Number.isFinite(message.ttlMs) ? { ttlMs: message.ttlMs } : {}),
      });
      chrome.runtime.sendMessage({ type: 'changed' }).catch(() => {});
      return { ok: true, entry, policy: policy.getPolicy() };
    }
    case 'policy-revoke-trusted-origin': {
      const policy = getAccessPolicy();
      if (!policy || typeof message.origin !== 'string') return { ok: false, error: 'INVALID_SCHEMA' };
      const res = await policy.revokeTrustedOrigin(message.origin, callerOpts);
      chrome.runtime.sendMessage({ type: 'changed' }).catch(() => {});
      return { ok: true, ...res, policy: policy.getPolicy() };
    }
    case 'policy-revoke-all-trusted-origins': {
      const policy = getAccessPolicy();
      if (!policy) return { ok: false, error: 'POLICY_UNAVAILABLE' };
      const res = await policy.revokeAllTrustedOrigins(callerOpts);
      chrome.runtime.sendMessage({ type: 'changed' }).catch(() => {});
      return { ok: true, ...res, policy: policy.getPolicy() };
    }
    case 'policy-reset-circuit-breaker': {
      const policy = getAccessPolicy();
      if (!policy) return { ok: false, error: 'POLICY_UNAVAILABLE' };
      const hasExplicitSession = typeof message.hostSessionId === 'string' && message.hostSessionId.trim().length > 0;
      const sessionKey = hasExplicitSession ? message.hostSessionId.trim() : (resolveCompanionCircuitState()?.sessionKey || 'default');
      const res = policy.resetCircuitBreaker(sessionKey, callerOpts);
      if (!hasExplicitSession && sessionKey !== 'default') {
        policy.resetCircuitBreaker('default', callerOpts);
      }
      await persistSessionMeta();
      chrome.runtime.sendMessage({ type: 'changed' }).catch(() => {});
      return { ok: true, ...res, circuitBreaker: resolveCompanionCircuitState() };
    }
    case 'tab-borrow-list':
      return { ok: true, borrowedTabs: dshTabAccess.listBorrowedTabs(), pendingBorrows: dshTabAccess.listPendingBorrows() };
    case 'tab-borrow-approve': {
      if (typeof message.requestId !== 'string' || (message.tabIds !== undefined && !Array.isArray(message.tabIds))) {
        return { ok: false, error: 'INVALID_SCHEMA' };
      }
      const res = await dshTabAccess.approveTabBorrow({ requestId: message.requestId, tabIds: message.tabIds }, sender);
      await persistSessionMeta();
      if (res?.ok && Array.isArray(res.approvedTabIds) && res.approvedTabIds.length) {
        emit('DSH.tabBorrowChanged', {
          action: 'borrowed',
          tabIds: res.approvedTabIds,
          hostSessionId: normalizeSessionId(res.hostSessionId),
          ...(typeof res.taskId === 'string' && res.taskId ? { taskId: res.taskId } : {}),
        });
      }
      chrome.runtime.sendMessage({ type: 'changed' }).catch(() => {});
      return res;
    }
    case 'tab-borrow-deny': {
      if (typeof message.requestId !== 'string') return { ok: false, error: 'INVALID_SCHEMA' };
      const res = await dshTabAccess.denyTabBorrow({ requestId: message.requestId }, sender);
      await persistSessionMeta();
      chrome.runtime.sendMessage({ type: 'changed' }).catch(() => {});
      return res;
    }
    case 'tab-borrow-return': {
      const ownerByTabId = new Map(
        (dshTabAccess.listBorrowedTabs?.() ?? []).map(item => [item.tabId, normalizeSessionId(item.hostSessionId)]),
      );
      const explicitSid = typeof message.hostSessionId === 'string' && message.hostSessionId.trim()
        ? normalizeSessionId(message.hostSessionId)
        : undefined;
      const res = await dshTabAccess.returnTaskTabs({
        ...(explicitSid ? { hostSessionId: message.hostSessionId } : {}),
        taskId: typeof message.taskId === 'string' ? message.taskId : undefined,
        tabIds: Array.isArray(message.tabIds) ? message.tabIds : undefined,
      });
      const returnedBySid = new Map();
      for (const tabId of res.returnedTabIds ?? []) {
        const ownerSid = ownerByTabId.get(tabId) ?? explicitSid ?? '';
        let list = returnedBySid.get(ownerSid);
        if (!list) { list = []; returnedBySid.set(ownerSid, list); }
        list.push(tabId);
        const activeTab = tabs.get(tabId);
        if (activeTab) await detach(activeTab.session, 'returned');
        await restoreRecoveredGroupAnchor(tabId);
      }
      for (const [ownerSid, tabIds] of returnedBySid.entries()) {
        if (!tabIds.length) continue;
        emit('DSH.tabBorrowChanged', {
          action: 'returned',
          tabIds,
          ...(ownerSid ? { hostSessionId: ownerSid } : {}),
        });
      }
      return res;
    }
    case 'handoff-get':
      return { ok: true, handoff: { ...handoffState } };
    case 'handoff-action': {
      if (typeof message.op !== 'string' || !VALID_HANDOFF_OPS.has(message.op)) {
        return { ok: false, error: 'INVALID_SCHEMA' };
      }
      const normalizedOp = normalizeHandoffOp(message.op);
      const hasIncomingId = typeof message.handoffId === 'string' && message.handoffId.length > 0;
      const hasIncomingRev = Number.isInteger(message.revision);
      const handoffId = hasIncomingId ? message.handoffId.slice(0, 128) : handoffState.handoffId;
      const revision = hasIncomingRev ? message.revision : handoffState.revision;
      const hasSyncedHandoff = handoffState.revision > 0 || handoffState.handoffId !== null;
      if (normalizedOp !== 'stop' && hasSyncedHandoff) {
        const revMismatch = hasIncomingRev && revision !== handoffState.revision;
        const idMismatch = hasIncomingId && handoffState.handoffId !== null && handoffId !== handoffState.handoffId;
        const resolvedMismatch = hasIncomingId && !handoffState.active && !handoffState.privacyCurtain;
        if (revMismatch || idMismatch || resolvedMismatch) {
          return {
            ok: false,
            error: 'STALE_REVISION',
            currentRevision: handoffState.revision,
            handoff: {
              ...handoffState,
              checkedCheckboxes: Array.isArray(handoffState.checkedCheckboxes)
                ? handoffState.checkedCheckboxes.map(c => ({ ...c, riskTags: [...(c.riskTags ?? [])] }))
                : [],
            },
          };
        }
      }
      if (normalizedOp !== 'stop' && normalizedOp !== 'focus' && isHostDisconnected()) {
        return { ok: false, error: 'host_disconnected' };
      }
      let focused = false;
      let focusedTabId = null;
      if (normalizedOp === 'stop') {
        await userStop('handoff_stop');
      } else if (normalizedOp === 'focus') {
        const candidateTabId = Number.isInteger(handoffState.tabId)
          ? handoffState.tabId
          : (computeActiveTabDiverged()?.workingTabId ?? pickWorkingTabId());
        if (Number.isInteger(candidateTabId)) {
          const focusRes = await activateTabAndWindow(candidateTabId);
          if (focusRes) {
            focused = true;
            focusedTabId = candidateTabId;
          }
        }
      }
      let mintedTicket = null;
      const effectiveFactors = message.ticketFactors || handoffState.ticketFactors || null;
      if (normalizedOp === 'approve_once' && effectiveFactors) {
        const policy = getAccessPolicy();
        if (!policy) return { ok: false, error: 'POLICY_UNAVAILABLE' };
        try {
          mintedTicket = policy.mintConfirmationTicket(effectiveFactors);
        } catch (err) {
          return { ok: false, error: err?.code || 'INVALID_TICKET_FACTORS' };
        }
      }
      const incomingTicketId = typeof message.ticketId === 'string' && message.ticketId.trim()
        ? message.ticketId.trim().slice(0, 128)
        : '';
      const resolvedTicketId = mintedTicket?.ticketId || incomingTicketId || '';
      const payload = {
        handoffId,
        revision,
        op: normalizedOp,
        source: handoffSource,
        at: Date.now(),
        ...(resolvedTicketId ? { ticketId: resolvedTicketId } : {}),
        ...(mintedTicket?.expiresAt ? { expiresAt: mintedTicket.expiresAt } : {}),
      };
      const delivered = emit('DSH.handoffAction', payload);
      if (!delivered && normalizedOp !== 'stop' && normalizedOp !== 'focus') {
        return {
          ok: false,
          error: 'host_disconnected',
          action: payload,
        };
      }
      return {
        ok: true,
        ...(normalizedOp === 'focus' ? { focused, ...(focusedTabId !== null ? { tabId: focusedTabId } : {}) } : {}),
        ...(normalizedOp === 'stop' ? { delivered } : {}),
        ...(resolvedTicketId ? { ticketId: resolvedTicketId } : {}),
        action: payload,
      };
    }
    case 'context-inbox-list':
      return { ok: true, items: [...contextInboxPending.values()].map(item => ({ ...item })) };
    case 'context-inbox-send': {
      if (typeof message.id !== 'string' || !contextInboxPending.has(message.id)) {
        return { ok: false, error: 'CONTEXT_ITEM_NOT_FOUND' };
      }
      if (isHostDisconnected()) {
        return { ok: false, error: 'DSH_DISCONNECTED' };
      }
      const item = contextInboxPending.get(message.id);
      const shared = {
        id: item.id,
        origin: item.origin,
        title: item.title,
        url: item.url,
        text: item.text.slice(0, MAX_SHARED_CONTEXT_CHARS),
        hasSelection: item.hasSelection,
        truncated: item.truncated,
        untrustedPageText: true,
        source: item.source,
        sharedAt: Date.now(),
      };
      const delivered = emit('DSH.userSharedContext', shared);
      if (!delivered) {
        return { ok: false, error: 'DSH_DISCONNECTED' };
      }
      contextInboxPending.delete(message.id);
      contextInboxConfirmed.push(shared);
      while (contextInboxConfirmed.length > 20) contextInboxConfirmed.shift();
      chrome.runtime.sendMessage({ type: 'context-inbox-changed' }).catch(() => {});
      return { ok: true, shared };
    }
    case 'context-inbox-discard':
      if (typeof message.id !== 'string') return { ok: false, error: 'INVALID_SCHEMA' };
      contextInboxPending.delete(message.id);
      chrome.runtime.sendMessage({ type: 'context-inbox-changed' }).catch(() => {});
      return { ok: true };
    case 'downloads-list':
      return { ok: true, records: (dshTaskDownloads.listRecords?.() ?? []).map(enrichDownloadRecord) };
    case 'diagnostics-get': {
      const tabId = Number.isInteger(message.tabId) ? message.tabId : ([...tabs.keys()][0] ?? null);
      return { ok: true, summary: await resolveDiagnosticsSummary(tabId, { enableConsole: false }) };
    }
    default:
      return { ok: false, error: 'INVALID_SCHEMA' };
  }
}

// Strict popup / side-panel message gate: extension ID + exact URL +
// chrome.runtime.getContexts (POPUP or SIDE_PANEL) + strict schema validation.
function isTrustedDashboardSender(sender) {
  if (sender?.id !== chrome.runtime.id || !sender.tab || (sender.frameId ?? 0) !== 0) return false;
  const base = chrome.runtime.getURL('dashboard.html');
  return sender.url === base || sender.url === base + '?view=history';
}
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return;
  // Single-page stop from the dashboard: stop only the task's tab, never the
  // global browser control. The sender must be the same extension dashboard.
  if (message.type === 'dashboard-stop-tab' && isTrustedDashboardSender(sender)) {
      const tabId = Number(message.tabId);
      if (!Number.isInteger(tabId) || tabId <= 0) {
        reply({ ok: false, error: 'INVALID_TAB' });
        return true;
      }
      stopTabByUser(tabId, message.recordId).then(
        result => reply(result),
        error => reply({ ok: false, error: error?.code || error?.message || 'STOP_TAB_FAILED' }),
      );
      return true;
  }
  if (message.type === 'dashboard-watch-tab' && isTrustedDashboardSender(sender)) {
    const tabId = Number(message.tabId);
    const recordId = typeof message.recordId === 'string' ? message.recordId.trim() : '';
    if (!Number.isInteger(tabId) || tabId <= 0 || !recordId || recordId.length > 128) {
      reply({ ok: false, error: 'INVALID_TAB' });
      return true;
    }
    watchTabByUser(tabId, recordId).then(
      result => reply(result),
      error => reply({ ok: false, error: error?.code || error?.message || 'WATCH_TAB_FAILED' }),
    );
    return true;
  }
  if (message.type === 'dashboard-delete-record' && isTrustedDashboardSender(sender)) {
    const id = typeof message.id === 'string' ? message.id.trim() : '';
    if (!id || id.length > 128) {
      reply({ ok: false, error: 'INVALID_ID' });
      return true;
    }
    dshTaskRecorder.deleteRecord(id).then(
      result => reply(result),
      error => reply({ ok: false, error: error?.code || error?.message || 'DELETE_FAILED' }),
    );
    return true;
  }
  if (message.type === 'dashboard-clear-records' && isTrustedDashboardSender(sender)) {
    dshTaskRecorder.clearAllRecords().then(
      result => reply(result),
      error => reply({ ok: false, error: error?.code || error?.message || 'CLEAR_FAILED' }),
    );
    return true;
  }
  if (!TRUSTED_UI_TYPES.has(message.type)) return;
  handleTrustedUiMessage(message, sender).then(
    result => reply(result),
    error => reply({ ok: false, error: error?.code || error?.message || 'UI_MESSAGE_FAILED' }),
  );
  return true;
});

// Local mod: the activity dashboard opens a runtime port for live frames.
chrome.runtime.onConnect?.addListener?.(port => {
  if (!port || port.name !== 'dsh-dashboard') return;
  const sender = port.sender || {};
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('dashboard.html')
      || !sender.tab || (sender.frameId ?? 0) !== 0) {
    try { port.disconnect(); } catch { }
    return;
  }
  try { dshTaskRecorder.addLivePort(port); } catch { }
});

dshTaskDownloads.onUpdate?.(record => {
  const enriched = enrichDownloadRecord(record);
  const dlSid = typeof enriched?.hostSessionId === 'string' && enriched.hostSessionId.trim()
    ? enriched.hostSessionId.trim().slice(0, 128)
    : undefined;
  const scopedRecord = dlSid ? { ...enriched, hostSessionId: dlSid } : enriched;
  emit('DSH.downloadUpdated', {
    record: scopedRecord,
    executableRisk: scopedRecord.executableRisk,
    ...(dlSid ? { hostSessionId: dlSid } : {}),
  });
  chrome.runtime.sendMessage({ type: 'downloads-changed', record: scopedRecord }).catch(() => {});
});
if (chrome?.permissions?.onAdded?.addListener) {
  chrome.permissions.onAdded.addListener(grant => {
    if (grant?.permissions?.includes('contextMenus')) void configureContextInboxMenu();
    if (grant?.permissions?.includes('downloads')) dshTaskDownloads.bindChromeDownloads?.();
    if (grant?.permissions?.includes('notifications')) bindNotificationClicks();
  });
}

const start = () => ready.then(() => {
  void configureContextInboxMenu();
  bindNotificationClicks();
  dshTaskDownloads.bindChromeDownloads?.();
  if (typeof chrome?.tabs?.query === 'function') {
    void chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(list => {
      const first = Array.isArray(list) ? list[0] : null;
      if (first && Number.isInteger(first.id)) {
        if (activeTabId === null) activeTabId = first.id;
        rememberTabTitle(first);
      }
    }).catch(() => {});
  }
  if (allowed && !userCanceledLock) connect(); else setState('paused');
});
dshTabAccess.onRevoke(tabId => {
  revoked.set(tabId, (revoked.get(tabId) ?? 0) + 1);
  capMap(revoked, MAX_REVOKED_TABS);
  const tab = tabs.get(tabId);
  if (tab) void detach(tab.session, 'revoked');
});
dshTabAccess.onRecordRevoke((tabId, reason) => {
  if (recordingByTab.has(tabId)) void stopRecording(tabId, reason || 'revoked');
});
dshBrowserTools.installReconnect(start);
chrome.runtime.onStartup.addListener(start);
chrome.runtime.onInstalled.addListener(start);
void (async () => {
  try { await dshTaskRecorder.recover(); } catch { }
  try { await start(); } catch { }
})();
