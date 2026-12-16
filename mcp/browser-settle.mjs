// Action-epoch network request tracker, streaming/heartbeat/long-poll classifier,
// and semantic DOM quiet script (v2) immune to CSS/JS animation loops.
// Zero third-party runtime dependencies; Node.js >= 22 ESM.

export const SETTLE_CONSTANTS = Object.freeze({
  INITIAL_WAIT_MS: 25,
  BATCH_FAST_L1_INITIAL_WAIT_MS: 10,
  SOFT_NAV_INITIAL_WAIT_MS: 120,
  NAV_DOM_READY_MS: 15000,
  NAV_LOAD_TAIL_MS: 3000,
  NAV_LOAD_TAIL_IDLE_MS: 350,
  NET_DOC_BUDGET_MS: 3000,
  NET_MUTATION_XHR_BUDGET_MS: 2500,
  NET_READ_XHR_BUDGET_MS: 2000,
  NET_SOFT_NAV_SCRIPT_BUDGET_MS: 1200,
  EXT_012_XHR_BUDGET_MS: 2200,
  STREAM_BODY_GRACE_MS: 350,
  ERROR_BODY_GRACE_MS: 150,
  HEARTBEAT_WINDOW_MS: 15000,
  HEARTBEAT_MIN_COUNT: 3,
  LONG_POLL_TTL_MS: 300000,
  LONG_POLL_MIN_AGE_MS: 1800,
  QUIET_WINDOW_MS: 80,
  BATCH_FAST_L1_QUIET_WINDOW_MS: 30,
  QUIET_MAX_MS: 450,
  QUIET_BUSY_MAX_MS: 1200,
  QUIET_NAV_MAX_MS: 650,
  QUIET_RPC_TIMEOUT_MS: 1500,
  NOISE_BURST_WINDOW_MS: 150,
  NOISE_BURST_THRESHOLD: 6,
  L0_NAV_CHECK_MS: 15,
  TICKER_WINDOW_MS: 100,
  TICKER_THRESHOLD: 3,
  ATTACH_DIALOG_PROBE_MS: 1500,
  MAX_TRACKED_REQUESTS: 256,
  MAX_ENDPOINT_ENTRIES: 512,
  MAX_SANITIZED_RESPONSES: 128,
});

const L2_ENTER_SPACE_KEYS = new Set(['enter', 'return', 'space', ' ', 'escape', 'esc']);

export function settleTierForAction(action, { hasAutocomplete = false, isCombobox = false, isAddress = false, keys = null } = {}) {
  const act = String(action ?? '').trim().toLowerCase();
  if (act === 'move' || act === 'focus') return 'L0';
  if (act === 'scroll') return 'L1';
  if (act === 'set_value') {
    if (isAddress || hasAutocomplete || isCombobox) return 'L2';
    return 'L1';
  }
  if (act === 'type_text') {
    if (hasAutocomplete || isCombobox) return 'L2';
    return 'L1';
  }
  if (act === 'keypress') {
    if (hasAutocomplete || isCombobox) return 'L2';
    if (!Array.isArray(keys) || !keys.length) return 'L2';
    const hasTriggerKey = keys.some(k => L2_ENTER_SPACE_KEYS.has(String(k ?? '').trim().toLowerCase()));
    return hasTriggerKey ? 'L2' : 'L1';
  }
  return 'L2';
}

const BLOCKING_RESOURCE_TYPES = new Set(['Document', 'XHR', 'Fetch']);
const SAFE_READ_METHODS = new Set(['GET', 'HEAD']);
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const ACCEPT_STREAMING_RE = /(?:^|[,;\s])(?:text\/event-stream|application\/x-ndjson|application\/stream\+json)(?:$|[,;\s])/i;
const STREAMING_MIMES = new Set([
  'text/event-stream',
  'application/x-ndjson',
  'application/jsonl',
  'application/stream+json',
  'multipart/x-mixed-replace',
]);
const TELEMETRY_PATH_RE = /(?:^|\/)(?:telemetry|beacon|analytics|metrics|collect|log-event|rum)(?:\/|$)/i;
const TELEMETRY_SCRIPT_RE = /(?:^|\/)(?:telemetry|beacon|analytics|metrics|collect|log-event|rum|gtag|gtm|pixel|tracker|hm\.js|fbevents|clarity|sentry|datadog)(?:[./_-]|$)/i;
const STREAMING_PATH_RE = /(?:^|\/)(?:events?|sse|stream|socket\.io|sockjs|signalr|long[-_]?poll|heartbeat|ping|keepalive)(?:\/|$)/i;

function getHeaderCI(headers, targetName) {
  if (!headers || typeof headers !== 'object') return undefined;
  const lower = targetName.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function extractUrlParts(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return { urlPathKey: '', pathname: '' };
  try {
    const parsed = new URL(rawUrl);
    return {
      urlPathKey: `${parsed.origin}${parsed.pathname}`,
      pathname: parsed.pathname,
    };
  } catch {
    const withoutQuery = rawUrl.split(/[?#]/, 1)[0];
    return { urlPathKey: withoutQuery, pathname: withoutQuery };
  }
}

function normalizeMimeType(rawMime, contentTypeHeader) {
  const source = rawMime || contentTypeHeader || '';
  return String(source).split(';', 1)[0].trim().toLowerCase();
}

export function classifyNetworkRequest(params = {}, state = {}) {
  const now = Number.isFinite(state.now) ? state.now : Date.now();
  const type = String(params.type ?? 'Other');
  const reqObj = params.request && typeof params.request === 'object' ? params.request : params;
  const method = String(reqObj.method ?? 'UNKNOWN').toUpperCase();
  const headers = reqObj.headers && typeof reqObj.headers === 'object' ? reqObj.headers : {};
  const { urlPathKey: parsedUrlPathKey, pathname } = extractUrlParts(reqObj.url ?? '');
  const rawEndpointKey = typeof params.endpointKey === 'string' && params.endpointKey
    ? params.endpointKey
    : (typeof reqObj.endpointKey === 'string' && reqObj.endpointKey ? reqObj.endpointKey : '');
  const urlPathKey = parsedUrlPathKey || rawEndpointKey;
  const streamingHint = params.streamingHint === true || reqObj.streamingHint === true;

  // R1: Resource type whitelist (Document / XHR / Fetch, plus short-budget dynamic JS chunks
  // during an active SPA soft-navigation window so lazy-loaded route chunks finish before settle exits).
  if (!BLOCKING_RESOURCE_TYPES.has(type)) {
    if (
      state.softNavActive === true
      && type === 'Script'
      && SAFE_READ_METHODS.has(method)
      && !streamingHint
      && (!pathname || (!TELEMETRY_SCRIPT_RE.test(pathname) && !STREAMING_PATH_RE.test(pathname)))
    ) {
      return { type, method, urlPathKey, streaming: false, exemptReason: null, softNavScript: true };
    }
    return { type, method, urlPathKey, streaming: true, exemptReason: 'non_blocking_type' };
  }

  // R2a: Explicit streaming Accept header.
  const accept = getHeaderCI(headers, 'accept');
  if (typeof accept === 'string' && ACCEPT_STREAMING_RE.test(accept)) {
    return { type, method, urlPathKey, streaming: true, exemptReason: 'accept_sse' };
  }

  // R2a-ext: Desensitized streaming/telemetry hint computed inside extension_020.
  if (streamingHint) {
    return { type, method, urlPathKey, streaming: true, exemptReason: 'streaming_hint' };
  }

  // R2b / R2c / R2d / R3: URL regex, long-poll memory, and heartbeat cadence
  // apply ONLY to non-Document GET/HEAD requests. Mutating verbs (POST/PUT/PATCH/DELETE)
  // are strictly forbidden from URL-regex or cadence exemption.
  const isSafeReadNonDoc = type !== 'Document' && SAFE_READ_METHODS.has(method);
  if (isSafeReadNonDoc) {
    if (pathname) {
      if (TELEMETRY_PATH_RE.test(pathname)) {
        return { type, method, urlPathKey, streaming: true, exemptReason: 'telemetry_url' };
      }
      if (STREAMING_PATH_RE.test(pathname)) {
        return { type, method, urlPathKey, streaming: true, exemptReason: 'streaming_url' };
      }
    }
    if (method === 'GET' && urlPathKey && state.longPollEndpoints instanceof Map) {
      const expiresAt = state.longPollEndpoints.get(urlPathKey);
      if (expiresAt !== undefined) {
        if (now < expiresAt) {
          return { type, method, urlPathKey, streaming: true, exemptReason: 'known_long_poll' };
        }
        state.longPollEndpoints.delete(urlPathKey);
      }
    }
    if (urlPathKey && state.requestCadence instanceof Map) {
      const history = state.requestCadence.get(urlPathKey) ?? [];
      const cutoff = now - SETTLE_CONSTANTS.HEARTBEAT_WINDOW_MS;
      const recent = history.filter(ts => ts >= cutoff);
      recent.push(now);
      if (recent.length > 6) recent.splice(0, recent.length - 6);
      state.requestCadence.set(urlPathKey, recent);
      if (recent.length >= SETTLE_CONSTANTS.HEARTBEAT_MIN_COUNT) {
        return { type, method, urlPathKey, streaming: true, exemptReason: 'heartbeat_cadence' };
      }
    }
  }

  return { type, method, urlPathKey, streaming: false, exemptReason: null };
}

export function shouldWaitForRequest(entry, now = Date.now(), opts = {}) {
  if (!entry || entry.streaming) return false;

  // R0: Isolate requests initiated before the current actionEpoch.
  if (opts.currentEpoch !== undefined && entry.actionEpoch < opts.currentEpoch) {
    return false;
  }

  // R4: Dynamic grace windows after response headers arrive.
  // Mutating verbs (POST/PUT/PATCH/DELETE) MUST NEVER take the 350ms missing-Content-Length
  // streaming grace; they only exempt on explicit streaming MIME types (handled in onResponseReceived)
  // and otherwise keep their full NET_MUTATION_XHR_BUDGET_MS (2500ms) budget.
  if (entry.responseAt !== null && entry.responseAt !== undefined) {
    const sinceResponse = now - entry.responseAt;
    if (!MUTATING_METHODS.has(entry.method) && entry.status !== null && entry.status >= 200 && entry.status < 300 && entry.hasContentLength === false) {
      if (sinceResponse >= SETTLE_CONSTANTS.STREAM_BODY_GRACE_MS) {
        entry.streaming = true;
        entry.exemptReason = 'streaming_body';
        return false;
      }
    }
    if (entry.status !== null && entry.status >= 400) {
      if (sinceResponse >= SETTLE_CONSTANTS.ERROR_BODY_GRACE_MS) {
        entry.streaming = true;
        entry.exemptReason = 'error_response_settled';
        return false;
      }
    }
  }

  if (opts.enforceBudget === true) {
    const age = now - entry.startedAt;
    const budget = budgetForEntry(entry, opts);
    if (age >= budget) return false;
  }

  return true;
}

function budgetForEntry(entry, opts = {}) {
  if (entry.type === 'Document') return SETTLE_CONSTANTS.NET_DOC_BUDGET_MS;
  if (entry.type === 'Script' && entry.softNavScript) return SETTLE_CONSTANTS.NET_SOFT_NAV_SCRIPT_BUDGET_MS;
  if (opts.extension012) return SETTLE_CONSTANTS.EXT_012_XHR_BUDGET_MS;
  if (MUTATING_METHODS.has(entry.method)) return SETTLE_CONSTANTS.NET_MUTATION_XHR_BUDGET_MS;
  return SETTLE_CONSTANTS.NET_READ_XHR_BUDGET_MS;
}

function setBoundedEndpointMap(map, key, val) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= SETTLE_CONSTANTS.MAX_ENDPOINT_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, val);
}

export function statusToClass(rawStatus, explicitStatusClass = null) {
  if (typeof explicitStatusClass === 'string' && /^(?:[1-5]xx|err)$/i.test(explicitStatusClass.trim())) {
    return explicitStatusClass.trim().toLowerCase();
  }
  const code = Number(rawStatus);
  if (!Number.isFinite(code) || code <= 0) return 'err';
  const bucket = Math.floor(code / 100);
  if (bucket >= 1 && bucket <= 5) return `${bucket}xx`;
  return 'err';
}

export function parseNetworkStatusSpec(spec) {
  const raw = String(spec ?? '').trim();
  if (!raw) return { method: '*', resourceType: '*', statusClass: '2xx' };
  const parts = raw.split(':').map(p => p.trim()).filter(Boolean);
  let method = '*';
  let resourceType = '*';
  let statusClass = '*';
  const normStatus = token => {
    const t = token.toLowerCase();
    if (/^[1-5]xx$/.test(t) || t === 'err' || t === '*') return t;
    if (/^[1-5]\d\d$/.test(t)) return `${t[0]}xx`;
    return null;
  };
  if (parts.length === 1) {
    const st = normStatus(parts[0]);
    if (st) statusClass = st;
    else method = parts[0].toUpperCase();
  } else if (parts.length === 2) {
    method = parts[0] === '*' ? '*' : parts[0].toUpperCase();
    statusClass = normStatus(parts[1]) ?? parts[1].toLowerCase();
  } else if (parts.length >= 3) {
    method = parts[0] === '*' ? '*' : parts[0].toUpperCase();
    resourceType = parts[1] === '*' ? '*' : parts[1].toLowerCase();
    statusClass = normStatus(parts[2]) ?? parts[2].toLowerCase();
  }
  return { method, resourceType, statusClass };
}

export function matchNetworkStatusSpec(record, spec) {
  if (!record || typeof record !== 'object') return false;
  const parsed = typeof spec === 'object' && spec !== null ? spec : parseNetworkStatusSpec(spec);
  const recMethod = String(record.method ?? 'UNKNOWN').toUpperCase();
  const recType = String(record.resourceType ?? record.type ?? 'Other').toLowerCase();
  const recClass = statusToClass(record.status, record.statusClass);
  if (parsed.method && parsed.method !== '*' && recMethod !== parsed.method) return false;
  if (parsed.resourceType && parsed.resourceType !== '*' && recType !== parsed.resourceType) return false;
  if (parsed.statusClass && parsed.statusClass !== '*' && recClass !== parsed.statusClass) return false;
  return true;
}

export function verifyNetworkResponseEffect(expectEffect, responses = []) {
  const match = typeof expectEffect?.match === 'string' && expectEffect.match.trim()
    ? expectEffect.match.trim()
    : '2xx';
  const list = Array.isArray(responses) ? responses : [];
  const sanitized = list.map(r => ({
    method: String(r?.method ?? 'UNKNOWN').toUpperCase(),
    resourceType: String(r?.resourceType ?? r?.type ?? 'Other'),
    statusClass: statusToClass(r?.status, r?.statusClass),
  }));
  const matched = sanitized.filter(r => matchNetworkStatusSpec(r, match));
  if (matched.length > 0) {
    return {
      ok: true,
      verified: true,
      expected: { kind: 'network_response', match },
      observed: { matchedCount: matched.length, matched: matched.slice(-4), totalResponses: sanitized.length },
    };
  }
  return {
    ok: false,
    verified: false,
    reason: 'network_response_mismatch',
    expected: { kind: 'network_response', match },
    observed: { matchedCount: 0, recent: sanitized.slice(-6), totalResponses: sanitized.length },
  };
}

export class RequestTracker {
  constructor() {
    this.actionEpoch = 0;
    this.requests = new Map();
    this.requestCadence = new Map();
    this.longPollEndpoints = new Map();
    this.waiters = new Set();
    this.softNavEpoch = -1;
    this.softNavAt = 0;
    this.softNavOrigin = '';
    // Sanitized network response counters & ring (strictly (method, resourceType, statusClass); ZERO URL/Header/Body).
    this.responseCounts = new Map();
    this.sanitizedResponses = [];
    this.lastActivityAt = Date.now();
  }

  beginAction() {
    this.actionEpoch += 1;
    return this.actionEpoch;
  }

  markSoftNavigation(rawUrl = '', now = Date.now()) {
    this.softNavEpoch = this.actionEpoch;
    this.softNavAt = now;
    try {
      this.softNavOrigin = rawUrl ? new URL(rawUrl).origin : '';
    } catch {
      this.softNavOrigin = '';
    }
  }

  isSoftNavActive(now = Date.now()) {
    return this.softNavEpoch === this.actionEpoch && this.softNavAt > 0 && (now - this.softNavAt) <= 1500;
  }

  addWaiter(fn) {
    if (typeof fn === 'function') this.waiters.add(fn);
  }

  removeWaiter(fn) {
    this.waiters.delete(fn);
  }

  notifyWaiters() {
    for (const fn of [...this.waiters]) {
      try { fn(); } catch { /* ignore listener error */ }
    }
  }

  get size() {
    return this.getBlockingRequests().length;
  }

  onRequestWillBeSent(params = {}, now = Date.now()) {
    this.lastActivityAt = now;
    const requestId = String(params.requestId ?? '');
    const classified = classifyNetworkRequest(params, {
      now,
      requestCadence: this.requestCadence,
      longPollEndpoints: this.longPollEndpoints,
      softNavActive: this.isSoftNavActive(now),
      softNavOrigin: this.softNavOrigin,
    });
    if (this.requestCadence.size > SETTLE_CONSTANTS.MAX_ENDPOINT_ENTRIES) {
      const oldest = this.requestCadence.keys().next().value;
      if (oldest !== undefined) this.requestCadence.delete(oldest);
    }
    const entry = {
      requestId,
      actionEpoch: this.actionEpoch,
      type: classified.type,
      method: classified.method,
      urlPathKey: classified.urlPathKey,
      startedAt: now,
      responseAt: null,
      status: null,
      mimeType: '',
      hasContentLength: null,
      streaming: classified.streaming,
      exemptReason: classified.exemptReason,
      softNavScript: classified.softNavScript === true,
      pending: false,
    };

    // Only track blocking candidates in active map; non-blocking types never occupy slots.
    if (requestId && classified.exemptReason !== 'non_blocking_type') {
      if (this.requests.size >= SETTLE_CONSTANTS.MAX_TRACKED_REQUESTS) {
        const oldestKey = this.requests.keys().next().value;
        if (oldestKey !== undefined) this.requests.delete(oldestKey);
      }
      this.requests.set(requestId, entry);
    }
    return entry;
  }

  _recordSanitizedResponse({ epoch, ts, method, resourceType, statusClass }) {
    const safeMethod = String(method || 'UNKNOWN').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 12) || 'UNKNOWN';
    const safeType = String(resourceType || 'Other').slice(0, 24) || 'Other';
    const safeClass = statusToClass(null, statusClass);
    const key = `${safeMethod}:${safeType}:${safeClass}`;
    this.responseCounts.set(key, (this.responseCounts.get(key) ?? 0) + 1);
    if (this.sanitizedResponses.length >= SETTLE_CONSTANTS.MAX_SANITIZED_RESPONSES) {
      this.sanitizedResponses.shift();
    }
    this.sanitizedResponses.push({
      epoch: Number.isInteger(epoch) ? epoch : this.actionEpoch,
      ts: Number.isFinite(ts) ? ts : Date.now(),
      method: safeMethod,
      resourceType: safeType,
      statusClass: safeClass,
    });
  }

  onResponseReceived(params = {}, now = Date.now()) {
    this.lastActivityAt = now;
    const requestId = String(params.requestId ?? '');
    const entry = this.requests.get(requestId);
    const response = params.response && typeof params.response === 'object' ? params.response : params;
    const status = Number.isFinite(Number(response.status)) ? Math.trunc(Number(response.status)) : null;
    const sc = statusToClass(status, params.statusClass ?? response.statusClass);
    const resType = entry?.type ?? String(params.type ?? 'Other');
    const method = entry?.method ?? String(params.method ?? response.method ?? 'UNKNOWN').toUpperCase();
    this._recordSanitizedResponse({
      epoch: entry?.actionEpoch ?? this.actionEpoch,
      ts: now,
      method,
      resourceType: resType,
      statusClass: sc,
    });
    if (!entry) {
      this.notifyWaiters();
      return null;
    }

    const headers = response.headers && typeof response.headers === 'object' ? response.headers : {};
    const contentType = getHeaderCI(headers, 'content-type');
    const mimeType = normalizeMimeType(response.mimeType, contentType);
    const contentLengthHeader = getHeaderCI(headers, 'content-length');
    const transferEncoding = String(getHeaderCI(headers, 'transfer-encoding') ?? '').toLowerCase();

    entry.responseAt = now;
    entry.status = status;
    entry.statusClass = sc;
    entry.mimeType = mimeType;
    const explicitHasContentLength = typeof response.hasContentLength === 'boolean'
      ? response.hasContentLength
      : (typeof params.hasContentLength === 'boolean' ? params.hasContentLength : null);
    if (contentLengthHeader !== undefined && String(contentLengthHeader).trim() !== '') {
      entry.hasContentLength = true;
    } else if (explicitHasContentLength !== null) {
      entry.hasContentLength = explicitHasContentLength;
    } else if (transferEncoding.includes('chunked') || (status !== null && status >= 200 && status < 300)) {
      entry.hasContentLength = false;
    }

    if (STREAMING_MIMES.has(mimeType) || response.streamingMime === true || params.streamingMime === true) {
      entry.streaming = true;
      entry.exemptReason = 'mime_sse';
    }
    this.notifyWaiters();
    return entry;
  }

  onLoadingFinished(requestId, now = Date.now()) {
    this.lastActivityAt = now;
    const key = String(requestId ?? '');
    const removed = this.requests.delete(key);
    if (removed) this.notifyWaiters();
    return removed;
  }

  onLoadingFailed(requestId, now = Date.now()) {
    this.lastActivityAt = now;
    const key = String(requestId ?? '');
    const entry = this.requests.get(key);
    if (entry && entry.responseAt === null) {
      this._recordSanitizedResponse({
        epoch: entry.actionEpoch,
        ts: now,
        method: entry.method,
        resourceType: entry.type,
        statusClass: 'err',
      });
    }
    const removed = this.requests.delete(key);
    if (removed) this.notifyWaiters();
    return removed;
  }

  getSanitizedResponses({ sinceEpoch = null, sinceTs = null } = {}) {
    return this.sanitizedResponses
      .filter(r => (sinceEpoch === null || r.epoch >= sinceEpoch) && (sinceTs === null || r.ts >= sinceTs))
      .map(r => ({ epoch: r.epoch, ts: r.ts, method: r.method, resourceType: r.resourceType, statusClass: r.statusClass }));
  }

  hasMatchingResponse(spec, { sinceEpoch = null, sinceTs = null } = {}) {
    const parsed = parseNetworkStatusSpec(spec);
    for (let i = this.sanitizedResponses.length - 1; i >= 0; i--) {
      const r = this.sanitizedResponses[i];
      if (sinceEpoch !== null && r.epoch < sinceEpoch) continue;
      if (sinceTs !== null && r.ts < sinceTs) continue;
      if (matchNetworkStatusSpec(r, parsed)) return true;
    }
    return false;
  }

  hasAnyRequestInEpoch(epoch = this.actionEpoch) {
    for (const entry of this.requests.values()) {
      if (entry.actionEpoch >= epoch) return true;
    }
    return this.sanitizedResponses.some(r => r.epoch >= epoch);
  }

  isNetworkIdle(now = Date.now(), { idleMs = 300, currentEpoch = 0, ...opts } = {}) {
    if (this.hasBlockingRequests(now, { ...opts, currentEpoch })) return false;
    return (now - this.lastActivityAt) >= Math.max(0, Number(idleMs) || 0);
  }

  getBlockingRequests(now = Date.now(), opts = {}) {
    const currentEpoch = opts.currentEpoch ?? this.actionEpoch;
    const active = [];
    for (const entry of this.requests.values()) {
      if (shouldWaitForRequest(entry, now, { ...opts, currentEpoch })) {
        active.push(entry);
      }
    }
    return active;
  }

  hasBlockingRequests(now = Date.now(), opts = {}) {
    return this.getBlockingRequests(now, opts).length > 0;
  }

  computeWaitBudgetMs(now = Date.now(), opts = {}) {
    const blocking = this.getBlockingRequests(now, opts);
    if (!blocking.length) return 0;
    let maxBudget = 0;
    for (const entry of blocking) {
      const fullBudget = budgetForEntry(entry, opts);
      const b = opts.enforceBudget === true
        ? Math.max(0, fullBudget - Math.max(0, now - entry.startedAt))
        : fullBudget;
      if (b > maxBudget) maxBudget = b;
    }
    return maxBudget;
  }

  hasPendingMutations(now = Date.now(), opts = {}) {
    const currentEpoch = opts.currentEpoch ?? this.actionEpoch;
    for (const entry of this.requests.values()) {
      if (entry.actionEpoch < currentEpoch) continue;
      if (entry.streaming) continue;
      if (!MUTATING_METHODS.has(entry.method)) continue;
      if (entry.pending || shouldWaitForRequest(entry, now, { ...opts, currentEpoch })) {
        return true;
      }
    }
    return false;
  }

  onWaitBudgetExpired(now = Date.now(), opts = {}) {
    const learned = [];
    for (const entry of this.requests.values()) {
      if (entry.actionEpoch < this.actionEpoch) continue;
      if (entry.streaming) continue;
      if (MUTATING_METHODS.has(entry.method)) {
        entry.pending = true;
        continue;
      }
      if (entry.type === 'Document') continue;
      if (entry.method !== 'GET') continue;
      const age = now - entry.startedAt;
      const budget = budgetForEntry(entry, opts);
      if (age >= budget || age >= SETTLE_CONSTANTS.LONG_POLL_MIN_AGE_MS) {
        entry.streaming = true;
        entry.exemptReason = entry.exemptReason ?? 'wait_budget_expired';
        if (!entry.softNavScript && entry.urlPathKey && entry.responseAt === null && age >= SETTLE_CONSTANTS.LONG_POLL_MIN_AGE_MS) {
          setBoundedEndpointMap(this.longPollEndpoints, entry.urlPathKey, now + SETTLE_CONSTANTS.LONG_POLL_TTL_MS);
          learned.push(entry.urlPathKey);
        }
      }
    }
    return learned;
  }

  pruneExpired(now = Date.now()) {
    for (const [key, exp] of this.longPollEndpoints) {
      if (now >= exp) this.longPollEndpoints.delete(key);
    }
    const cutoff = now - SETTLE_CONSTANTS.HEARTBEAT_WINDOW_MS;
    for (const [key, times] of this.requestCadence) {
      const kept = times.filter(ts => ts >= cutoff);
      if (kept.length) this.requestCadence.set(key, kept);
      else this.requestCadence.delete(key);
    }
  }
}

export const SEMANTIC_QUIET_ATTRIBUTES = Object.freeze([
  'disabled', 'aria-disabled', 'hidden', 'open',
  'checked', 'aria-checked', 'selected', 'aria-selected',
  'expanded', 'aria-expanded', 'aria-busy', 'aria-invalid',
  'aria-live', 'role', 'value', 'href', 'src',
]);

export function buildQuietScript({
  quietMs = SETTLE_CONSTANTS.QUIET_WINDOW_MS,
  maxMs = SETTLE_CONSTANTS.QUIET_MAX_MS,
  busyMaxMs = SETTLE_CONSTANTS.QUIET_BUSY_MAX_MS,
  burstWindowMs = SETTLE_CONSTANTS.NOISE_BURST_WINDOW_MS,
  burstThreshold = SETTLE_CONSTANTS.NOISE_BURST_THRESHOLD,
  tickerWindowMs = SETTLE_CONSTANTS.TICKER_WINDOW_MS,
  tickerThreshold = SETTLE_CONSTANTS.TICKER_THRESHOLD,
  fastConverge = false,
  captureNotices = false,
} = {}) {
  const attrs = JSON.stringify(SEMANTIC_QUIET_ATTRIBUTES);
  const qMs = Math.max(10, Math.trunc(Number(quietMs) || SETTLE_CONSTANTS.QUIET_WINDOW_MS));
  const mMs = Math.max(qMs, Math.trunc(Number(maxMs) || SETTLE_CONSTANTS.QUIET_MAX_MS));
  const bMaxMs = Math.max(mMs, Math.trunc(Number(busyMaxMs) || SETTLE_CONSTANTS.QUIET_BUSY_MAX_MS));
  const bwMs = Math.max(20, Math.trunc(Number(burstWindowMs) || SETTLE_CONSTANTS.NOISE_BURST_WINDOW_MS));
  const bt = Math.max(2, Math.trunc(Number(burstThreshold) || SETTLE_CONSTANTS.NOISE_BURST_THRESHOLD));
  const twMs = Math.max(20, Math.trunc(Number(tickerWindowMs) || SETTLE_CONSTANTS.TICKER_WINDOW_MS));
  const tt = Math.max(2, Math.trunc(Number(tickerThreshold) || SETTLE_CONSTANTS.TICKER_THRESHOLD));
  const isFast = fastConverge === true;
  const wantNotices = captureNotices === true;
  const fastFallbackMs = Math.min(qMs, 48);

  return `new Promise(resolve => {
  const SEMANTIC_ATTRS = ${attrs};
  const INTERACTIVE_SEL = 'a,button,input,select,textarea,dialog,option,tr,[role]';
  const PROTECTED_SEL = 'a,button,input,select,textarea,dialog,option,tr,[role="button"],[role="dialog"],[role="alertdialog"],[role="option"],[role="row"],[role="listbox"],[role="menu"],[role="menuitem"]';
  const NOTICE_SEL = '[role="alert"],[role="status"],[role="log"],[aria-live="polite"],[aria-live="assertive"],.ant-message-notice,.ant-notification-notice,.el-message,.el-notification,.MuiSnackbar-root,[data-sonner-toast],[data-radix-toast-viewport]';
  const BUSY_SEL = '[aria-busy="true"],[role="progressbar"],.ant-spin-spinning,.el-loading-mask,.MuiCircularProgress-root,[data-loading="true"]';
  const SENSITIVE_NOTICE_RE = /(?:^|[^a-z])(?:password|passwd|pwd|otp|one[-_ ]?time|totp|verification[-_ ]?code|pin|cvv|cvc|token|secret|bearer)(?:[^a-z]|$)|eyJ[A-Za-z0-9_-]{8,}|密码|验证码|口令|密钥/i;
  const FAST_CONVERGE = ${isFast};
  const CAPTURE_NOTICES = ${wantNotices};
  const BUSY_MAX_MS = ${bMaxMs};
  const startedAt = Date.now();
  let quietTimer = null, maxTimer = null, busyTimer = null, fastFallback = null, settled = false, sawMutation = false, sawBusy = false;
  const noiseTicks = [];
  const nodeTicks = new WeakMap();
  const suppressedNodes = new WeakSet();
  const observedShadows = new WeakSet();
  const observedShadowList = [];
  let observedShadowCount = 0;
  const MAX_OBSERVED_SHADOWS = 32;
  const transientNotices = [];
  const seenNotices = new Set();
  const observeConfig = { subtree: true, childList: true, attributes: true, attributeFilter: SEMANTIC_ATTRS, characterData: true };
  const finish = (reason, stillBusy = false) => {
    if (settled) return;
    settled = true;
    try { observer.disconnect(); } catch {}
    clearTimeout(quietTimer);
    clearTimeout(maxTimer);
    clearTimeout(busyTimer);
    clearTimeout(fastFallback);
    resolve(CAPTURE_NOTICES ? { reason, transientNotices, ...(stillBusy ? { stillBusy: true } : {}) } : (stillBusy ? 'busy_timeout' : reason));
  };
  const inStatus = node => {
    const el = node && node.nodeType === 1 ? node : node && node.parentElement;
    return Boolean(el && typeof el.closest === 'function' && el.closest('[data-dsh-browser-status]'));
  };
  const findActiveBusyLoaders = () => {
    let count = 0;
    const roots = [document, ...observedShadowList];
    for (let r = 0; r < roots.length && count < 8; r++) {
      const root = roots[r];
      if (!root || typeof root.querySelectorAll !== 'function') continue;
      let list;
      try { list = root.querySelectorAll(BUSY_SEL); } catch { continue; }
      const cap = Math.min(list.length, 40);
      for (let i = 0; i < cap; i++) {
        const el = list[i];
        if (!el || !el.isConnected || inStatus(el)) continue;
        try {
          if (typeof getComputedStyle === 'function') {
            const cs = getComputedStyle(el);
            if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse' || Number.parseFloat(cs.opacity) <= 0.01)) continue;
          }
          if (typeof el.getBoundingClientRect === 'function') {
            const rect = el.getBoundingClientRect();
            if (rect && rect.width <= 0 && rect.height <= 0) continue;
          }
          count++;
        } catch {}
      }
    }
    return count;
  };
  const tryFinishWhenNotBusy = reason => {
    if (settled) return;
    const activeBusy = findActiveBusyLoaders();
    if (activeBusy <= 0) {
      finish(sawBusy && reason === 'quiet' ? 'quiet_after_busy' : reason, false);
      return;
    }
    sawBusy = true;
    const remainingBusy = BUSY_MAX_MS - (Date.now() - startedAt);
    if (remainingBusy <= 0) {
      finish('busy_timeout', true);
      return;
    }
    clearTimeout(busyTimer);
    busyTimer = setTimeout(() => tryFinishWhenNotBusy(reason), Math.min(80, remainingBusy));
  };
  const recordNoticeFromNode = rawNode => {
    if (!CAPTURE_NOTICES || transientNotices.length >= 5 || !rawNode) return;
    const el = rawNode.nodeType === 1 ? rawNode : rawNode.parentElement;
    if (!el || inStatus(el)) return;
    let host = null;
    try {
      if (typeof el.matches === 'function' && el.matches(NOTICE_SEL)) host = el;
      else if (typeof el.closest === 'function') host = el.closest(NOTICE_SEL);
      if (!host && typeof el.querySelector === 'function') host = el.querySelector(NOTICE_SEL);
    } catch {}
    if (!host || inStatus(host)) return;
    try {
      if (typeof getComputedStyle === 'function') {
        const cs = getComputedStyle(host);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse')) return;
      }
      const rawText = String(host.innerText ?? host.textContent ?? '')
        .replace(/[\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u206f\\ufeff]/g, '')
        .replace(/\\s+/g, ' ')
        .trim();
      if (!rawText || rawText.length > 400 || SENSITIVE_NOTICE_RE.test(rawText)) return;
      const text = rawText.slice(0, 160);
      const roleAttr = String(host.getAttribute?.('role') || '').trim().toLowerCase();
      const liveAttr = String(host.getAttribute?.('aria-live') || '').trim().toLowerCase();
      const role = roleAttr || (liveAttr === 'assertive' ? 'alert' : 'status');
      const key = role + '\\x1f' + text;
      if (seenNotices.has(key)) return;
      seenNotices.add(key);
      transientNotices.push({ role, text });
    } catch {}
  };
  const inProtected = node => {
    const el = node && node.nodeType === 1 ? node : node && node.parentElement;
    if (!el) return false;
    if (typeof el.matches === 'function' && el.matches(PROTECTED_SEL)) return true;
    return Boolean(typeof el.closest === 'function' && el.closest(PROTECTED_SEL));
  };
  const hasInteractive = list => {
    if (!list || !list.length) return false;
    for (let i = 0; i < list.length; i++) {
      const n = list[i];
      if (!n || n.nodeType !== 1) continue;
      if (typeof n.matches === 'function' && n.matches(INTERACTIVE_SEL)) return true;
      if (typeof n.querySelector === 'function' && n.querySelector(INTERACTIVE_SEL)) return true;
    }
    return false;
  };
  const isSingleNonInteractiveTextChild = rec => {
    if (rec.type !== 'childList') return false;
    const added = rec.addedNodes || [], removed = rec.removedNodes || [];
    if (hasInteractive(added) || hasInteractive(removed)) return false;
    if (added.length <= 1 && removed.length <= 1) {
      const onlyText = list => {
        for (let i = 0; i < list.length; i++) {
          if (list[i] && list[i].nodeType !== 3) return false;
        }
        return true;
      };
      return onlyText(added) && onlyText(removed);
    }
    return false;
  };
  const scheduleQuiet = () => {
    clearTimeout(quietTimer);
    quietTimer = setTimeout(() => tryFinishWhenNotBusy('quiet'), ${qMs});
  };
  const attachShadowRoot = sr => {
    if (!sr || typeof sr !== 'object' || observedShadowCount >= MAX_OBSERVED_SHADOWS || observedShadows.has(sr)) return;
    try {
      observer.observe(sr, observeConfig);
      observedShadows.add(sr);
      observedShadowList.push(sr);
      observedShadowCount++;
    } catch {}
  };
  const scanShadows = root => {
    if (!root || observedShadowCount >= MAX_OBSERVED_SHADOWS) return;
    if (root.shadowRoot) attachShadowRoot(root.shadowRoot);
    if (typeof root.querySelectorAll !== 'function') return;
    try {
      const all = root.querySelectorAll('*');
      const cap = Math.min(all.length, 400);
      for (let i = 0; i < cap && observedShadowCount < MAX_OBSERVED_SHADOWS; i++) {
        if (all[i] && all[i].shadowRoot) attachShadowRoot(all[i].shadowRoot);
      }
    } catch {}
  };
  const observer = new MutationObserver(records => {
    if (settled) return;
    const now = Date.now();
    let sawStructural = false;
    let sawNoise = false;
    let sawSuppressedTicker = false;
    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      if (inStatus(rec.target)) continue;
      if (rec.type === 'childList' && rec.addedNodes && rec.addedNodes.length) {
        for (let j = 0; j < rec.addedNodes.length; j++) {
          const added = rec.addedNodes[j];
          if (added && added.nodeType === 1) {
            if (observedShadowCount < MAX_OBSERVED_SHADOWS) scanShadows(added);
            if (CAPTURE_NOTICES) recordNoticeFromNode(added);
          } else if (CAPTURE_NOTICES && added && added.nodeType === 3) {
            recordNoticeFromNode(rec.target);
          }
        }
      } else if (CAPTURE_NOTICES && (rec.type === 'characterData' || rec.type === 'attributes')) {
        recordNoticeFromNode(rec.target);
      }
      if ((rec.type === 'characterData' || isSingleNonInteractiveTextChild(rec)) && !inProtected(rec.target)) {
        const keyNode = rec.target && typeof rec.target === 'object' ? rec.target : null;
        if (keyNode && suppressedNodes.has(keyNode)) {
          sawSuppressedTicker = true;
        } else if (keyNode) {
          let ticks = nodeTicks.get(keyNode);
          if (!ticks) { ticks = []; nodeTicks.set(keyNode, ticks); }
          ticks.push(now);
          const nodeCutoff = now - ${twMs};
          while (ticks.length && ticks[0] < nodeCutoff) ticks.shift();
          if (ticks.length >= ${tt}) {
            suppressedNodes.add(keyNode);
            sawSuppressedTicker = true;
          } else {
            sawNoise = true;
          }
        } else {
          sawNoise = true;
        }
      } else {
        sawStructural = true;
      }
    }
    if (sawStructural) {
      sawMutation = true;
      clearTimeout(fastFallback);
      noiseTicks.length = 0;
      scheduleQuiet();
      return;
    }
    if (sawNoise || sawSuppressedTicker) {
      noiseTicks.push(now);
      const cutoff = now - ${bwMs};
      while (noiseTicks.length && noiseTicks[0] < cutoff) noiseTicks.shift();
      if (noiseTicks.length >= ${bt}) {
        finish('noise_bypassed');
        return;
      }
      if (sawNoise) {
        sawMutation = true;
        clearTimeout(fastFallback);
        scheduleQuiet();
      } else if (!quietTimer && !FAST_CONVERGE) {
        scheduleQuiet();
      }
    }
  });
  observer.observe(document, observeConfig);
  try {
    let ae = document && document.activeElement;
    for (let d = 0; d < 16 && ae && observedShadowCount < MAX_OBSERVED_SHADOWS; d++) {
      if (ae.shadowRoot) { attachShadowRoot(ae.shadowRoot); ae = ae.shadowRoot.activeElement; }
      else break;
    }
    scanShadows(document);
  } catch {}
  maxTimer = setTimeout(() => {
    if (findActiveBusyLoaders() > 0) {
      sawBusy = true;
      const remainingBusy = BUSY_MAX_MS - (Date.now() - startedAt);
      if (remainingBusy > 0) {
        clearTimeout(busyTimer);
        busyTimer = setTimeout(() => tryFinishWhenNotBusy('max_timeout'), Math.min(80, remainingBusy));
        return;
      }
      finish('busy_timeout', true);
      return;
    }
    finish('max_timeout', false);
  }, ${mMs});
  const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : fn => setTimeout(fn, 16);
  if (FAST_CONVERGE) {
    fastFallback = setTimeout(() => { if (!settled && !sawMutation) tryFinishWhenNotBusy('fast_quiet'); }, ${fastFallbackMs});
    raf(() => {
      if (settled || sawMutation) return;
      raf(() => {
        if (!settled && !sawMutation) tryFinishWhenNotBusy('fast_quiet');
      });
    });
  } else {
    raf(() => { if (!settled && !quietTimer) scheduleQuiet(); });
  }
})`;
}

export const QUIET_SCRIPT_V2 = buildQuietScript();
export const QUIET_SCRIPT_L1 = buildQuietScript({ fastConverge: true });
export const QUIET_SCRIPT_V2_NOTICES = buildQuietScript({ captureNotices: true });
export const QUIET_SCRIPT_L1_NOTICES = buildQuietScript({ fastConverge: true, captureNotices: true });
export const QUIET_SCRIPT_BATCH_FAST_L1 = buildQuietScript({
  quietMs: SETTLE_CONSTANTS.BATCH_FAST_L1_QUIET_WINDOW_MS,
  maxMs: 200,
  fastConverge: true,
});
export const QUIET_SCRIPT_BATCH_FAST_L1_NOTICES = buildQuietScript({
  quietMs: SETTLE_CONSTANTS.BATCH_FAST_L1_QUIET_WINDOW_MS,
  maxMs: 200,
  fastConverge: true,
  captureNotices: true,
});
