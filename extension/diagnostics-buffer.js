// Extension-side zero-leakage diagnostics aggregation buffer.
// Default summary stores ONLY { resourceType, status, count } and { level, errorKind, count }.
// Opt-in includeDetails: true adds bounded sanitized XHR/Fetch waterfall (<= 8 entries, query & tokens stripped)
// and redacted console errors (<= 6 entries, message <= 140 chars), strictly suppressed under Privacy Curtain.
// Hard guarantee: zero headers, cookies, bodies, query strings, raw console arguments, or stack traces.
globalThis.dshDiagnosticsBuffer = (() => {
  const DEFAULT_WINDOW_MS = 30 * 1000;
  const DEFAULT_MAX_ENTRIES = 100;
  const MAX_NETWORK_DETAILS = 8;
  const MAX_CONSOLE_DETAILS = 6;
  const MAX_CONSOLE_MESSAGE_CHARS = 140;
  const DEFAULT_SLOW_THRESHOLD_MS = 2000;

  const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
  const SENSITIVE_PATH_PREFIX_RE = /^(?:tokens?|secrets?|auth|oauth|sessions?|keys?|api[-_]?keys?|reset[-_]?password|verify|callback|magic[-_]?link|invitations?|tickets?)$/i;

  const RESOURCE_TYPES = Object.freeze([
    'Document',
    'XHR',
    'Fetch',
    'Script',
    'Stylesheet',
    'Image',
    'Font',
    'Media',
    'WebSocket',
    'EventSource',
    'Manifest',
    'Other',
  ]);
  const RESOURCE_TYPE_MAP = new Map(RESOURCE_TYPES.map(item => [item.toLowerCase(), item]));

  const CONSOLE_ERROR_KINDS = Object.freeze([
    'TypeError',
    'ReferenceError',
    'SyntaxError',
    'RangeError',
    'URIError',
    'EvalError',
    'NetworkError',
    'SecurityError',
    'AbortError',
    'DOMException',
    'UnhandledRejection',
    'AssertionError',
    'Other',
  ]);
  const ERROR_KIND_SET = new Set(CONSOLE_ERROR_KINDS);

  function normalizeResourceType(raw) {
    if (typeof raw !== 'string' || !raw) return 'Other';
    return RESOURCE_TYPE_MAP.get(raw.trim().toLowerCase()) ?? 'Other';
  }

  function normalizeConsoleLevel(raw) {
    if (typeof raw !== 'string') return null;
    const lowered = raw.trim().toLowerCase();
    if (lowered === 'error' || lowered === 'exception') return 'error';
    if (lowered === 'warning' || lowered === 'warn') return 'warning';
    return null;
  }

  function classifyErrorKind(event = {}) {
    if (typeof event.errorKind === 'string' && ERROR_KIND_SET.has(event.errorKind)) {
      return event.errorKind;
    }
    if (event.unhandledRejection === true) return 'UnhandledRejection';
    const rawName = String(event.exceptionClassName ?? event.name ?? '').trim();
    if (ERROR_KIND_SET.has(rawName)) return rawName;

    const sample = `${rawName} ${typeof event.message === 'string' ? event.message : ''}`;
    if (/\bUnhandledRejection\b|Uncaught \(in promise\)/i.test(sample)) return 'UnhandledRejection';
    if (/\bTypeError\b/.test(sample)) return 'TypeError';
    if (/\bReferenceError\b/.test(sample)) return 'ReferenceError';
    if (/\bSyntaxError\b/.test(sample)) return 'SyntaxError';
    if (/\bRangeError\b/.test(sample)) return 'RangeError';
    if (/\bURIError\b/.test(sample)) return 'URIError';
    if (/\bEvalError\b/.test(sample)) return 'EvalError';
    if (/\bSecurityError\b|\bCSP\b|Content Security Policy|CORS|Blocked by client/i.test(sample)) return 'SecurityError';
    if (/\bAbortError\b/.test(sample)) return 'AbortError';
    if (/\bDOMException\b/.test(sample)) return 'DOMException';
    if (/\bAssertionError\b/.test(sample)) return 'AssertionError';
    if (/\bNetworkError\b|Failed to fetch|net::ERR_/i.test(sample)) return 'NetworkError';
    return 'Other';
  }

  function sanitizeHttpMethod(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return '';
    const upper = raw.trim().toUpperCase();
    return SAFE_HTTP_METHODS.has(upper) ? upper : 'OTHER';
  }

  function sanitizeOriginPath(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
    try {
      const u = new URL(rawUrl.trim());
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
      const rawSegs = u.pathname.split('/');
      const safeSegs = [];
      let prevSensitivePrefix = false;
      for (let i = 0; i < rawSegs.length; i++) {
        const seg = rawSegs[i];
        if (!seg) { safeSegs.push(''); continue; }
        let decoded = seg;
        try { decoded = decodeURIComponent(seg); } catch {}
        const shouldRedact = prevSensitivePrefix
          || /^eyJ[A-Za-z0-9_-]{8,}/.test(decoded)
          || /^(?:sk|pk|ghp|gho|ghu|github_pat|glpat|xox[baprs]|AKIA|AIza)[_-]?[A-Za-z0-9_-]{8,}$/i.test(decoded)
          || /^[0-9a-f]{16,}$/i.test(decoded)
          || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(decoded)
          || /^(?=[A-Za-z0-9_-]{20,}$)(?=.*[0-9])(?=.*[A-Za-z])[A-Za-z0-9_-]+$/.test(decoded)
          || /@/.test(decoded)
          || /(?:token|secret|passwd|password|apikey|api[_-]?key|session|auth|sig|signature|jwt|bearer|cookie|otp|pin)[=:_]/i.test(decoded);
        safeSegs.push(shouldRedact ? '[redacted]' : seg);
        prevSensitivePrefix = !shouldRedact && SENSITIVE_PATH_PREFIX_RE.test(decoded);
      }
      return `${u.origin}${safeSegs.join('/')}`.slice(0, 160);
    } catch {
      return '';
    }
  }

  function sanitizeRedactedText(raw, maxLen) {
    if (typeof raw !== 'string' || !raw) return '';
    const firstLine = raw.split(/\r?\n/)[0].replace(/\s+at\s+[^\s]+.*$/i, '');
    return firstLine
      .replace(/[\x00-\x1f\x7f]/g, ' ')
      .replace(/https?:\/\/[^\s)'"<>]+/gi, m => sanitizeOriginPath(m) || '[url]')
      .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '[redacted]')
      .replace(/\beyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)*/g, '[redacted]')
      .replace(/\b(?:sk|pk|ghp|gho|ghu|github_pat|glpat|xox[baprs]|AKIA|AIza)[_-]?[A-Za-z0-9_-]{8,}\b/gi, '[redacted]')
      .replace(/\b(?:authorization|set-cookie|cookie|token|access[_-]?token|refresh[_-]?token|apikey|api[_-]?key|secret|password|passwd|pwd|session|sid|csrf|xsrf|auth)\s*[:=]\s*[^\s,;'"&)}\]]+/gi, '[redacted]')
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted]')
      .replace(/\b[0-9a-f]{16,}\b/gi, '[redacted]')
      .replace(/(?<!\d)\d{6,}(?!\d)/g, '[redacted]')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, maxLen);
  }

  function sanitizeErrorText(raw) {
    return sanitizeRedactedText(raw, 100);
  }

  function sanitizeConsoleMessage(raw) {
    return sanitizeRedactedText(raw, MAX_CONSOLE_MESSAGE_CHARS);
  }

  function createDiagnosticsBuffer(options = {}) {
    const now = typeof options.now === 'function' ? options.now : () => Date.now();
    const windowMs = Number.isFinite(options.windowMs) && options.windowMs > 0
      ? Math.floor(options.windowMs)
      : DEFAULT_WINDOW_MS;
    const maxEntries = Number.isInteger(options.maxEntries) && options.maxEntries > 0
      ? options.maxEntries
      : DEFAULT_MAX_ENTRIES;
    const slowThresholdMs = Number.isFinite(options.slowThresholdMs) && options.slowThresholdMs > 0
      ? Math.floor(options.slowThresholdMs)
      : DEFAULT_SLOW_THRESHOLD_MS;

    let activeTaskId = null;
    const authorizedFrames = new Set();
    let privacyCurtain = false;
    let droppedCount = 0;

    // Aggregate records contain ONLY fixed safe enums/numbers.
    // Detail records contain ONLY sanitized originPath (query & tokens stripped) and redacted messages (<= 140 chars).
    let networkEvents = [];
    let consoleEvents = [];
    let networkDetails = [];
    let consoleDetails = [];

    function pruneExpired(nowMs) {
      const cutoff = nowMs - windowMs;
      if (networkEvents.length) {
        networkEvents = networkEvents.filter(item => item.at > cutoff);
      }
      if (consoleEvents.length) {
        consoleEvents = consoleEvents.filter(item => item.at > cutoff);
      }
      if (networkDetails.length) {
        networkDetails = networkDetails.filter(item => item.at > cutoff);
      }
      if (consoleDetails.length) {
        consoleDetails = consoleDetails.filter(item => item.at > cutoff);
      }
    }

    function totalStored() {
      return networkEvents.length + consoleEvents.length;
    }

    function isAuthorizedEvent(event) {
      if (!event || typeof event !== 'object') return false;
      if (privacyCurtain) return false;
      if (activeTaskId !== null && event.taskId !== activeTaskId) return false;
      if (!event.frameId || !authorizedFrames.has(String(event.frameId))) return false;
      return true;
    }

    function clear() {
      networkEvents = [];
      consoleEvents = [];
      networkDetails = [];
      consoleDetails = [];
      droppedCount = 0;
    }

    function setTaskScope({ taskId = null, authorizedFrames: frames = [] } = {}) {
      const nextTask = taskId === null || taskId === undefined ? null : String(taskId);
      if (nextTask !== activeTaskId) {
        clear();
        activeTaskId = nextTask;
      }
      authorizedFrames.clear();
      for (const frameId of frames ?? []) {
        if (typeof frameId === 'string' && frameId) authorizedFrames.add(frameId);
      }
    }

    function authorizeFrame(frameId) {
      if (typeof frameId === 'string' && frameId) authorizedFrames.add(frameId);
    }

    function revokeFrame(frameId) {
      authorizedFrames.delete(String(frameId));
    }

    function setPrivacyCurtain(enabled) {
      privacyCurtain = Boolean(enabled);
    }

    function isPrivacyCurtainActive() {
      return privacyCurtain;
    }

    function recordNetworkEvent(event) {
      if (!isAuthorizedEvent(event)) return false;
      const resourceType = normalizeResourceType(event.resourceType);
      const isFailure = event.failed === true || event.status === 0;
      const isErrorStatus = !isFailure && Number.isInteger(event.status) && event.status >= 400 && event.status <= 599;
      const isXhrOrFetch = resourceType === 'XHR' || resourceType === 'Fetch';
      const hasDuration = Number.isFinite(event.durationMs) && event.durationMs >= 0;
      const durationMs = hasDuration ? Math.min(600000, Math.round(event.durationMs)) : 0;
      const isSlowXhrFetch = isXhrOrFetch && (event.slow === true || (hasDuration && event.durationMs >= slowThresholdMs));
      if (!isFailure && !isErrorStatus && !isSlowXhrFetch) return false;

      const nowMs = now();
      pruneExpired(nowMs);
      const status = isFailure ? 0 : (Number.isInteger(event.status) ? event.status : 0);

      if (isFailure || isErrorStatus) {
        if (totalStored() >= maxEntries) {
          droppedCount += 1;
          return false;
        }
        networkEvents.push({
          at: nowMs,
          resourceType,
          status,
        });
      }

      if (isXhrOrFetch && (isFailure || isErrorStatus || isSlowXhrFetch)) {
        const rawOriginPath = typeof event.originPath === 'string' && event.originPath
          ? event.originPath
          : (typeof event.url === 'string' ? event.url : '');
        const originPath = rawOriginPath ? sanitizeOriginPath(rawOriginPath) : '';
        const method = sanitizeHttpMethod(event.method);
        const rawError = typeof event.errorText === 'string' && event.errorText.trim()
          ? event.errorText
          : (isFailure ? 'loadingFailed' : (isSlowXhrFetch && !isErrorStatus ? 'slow_request' : ''));
        networkDetails.push({
          at: nowMs,
          method,
          originPath,
          status,
          errorText: sanitizeErrorText(rawError),
          durationMs,
        });
        while (networkDetails.length > MAX_NETWORK_DETAILS) networkDetails.shift();
      }
      return true;
    }

    function recordConsoleEvent(event) {
      if (!isAuthorizedEvent(event)) return false;
      const level = normalizeConsoleLevel(event.level ?? event.type);
      if (!level) return false;

      const nowMs = now();
      pruneExpired(nowMs);
      if (totalStored() >= maxEntries) {
        droppedCount += 1;
        return false;
      }
      const errorKind = classifyErrorKind(event);
      consoleEvents.push({
        at: nowMs,
        level,
        errorKind,
      });
      if (level === 'error') {
        const rawMessage = typeof event.message === 'string' && event.message.trim()
          ? event.message
          : (typeof event.text === 'string' ? event.text : '');
        consoleDetails.push({
          at: nowMs,
          level,
          errorKind,
          message: sanitizeConsoleMessage(rawMessage),
        });
        while (consoleDetails.length > MAX_CONSOLE_DETAILS) consoleDetails.shift();
      }
      return true;
    }

    function getSummary(summaryOptions = {}) {
      pruneExpired(now());
      const netBuckets = new Map();
      for (const item of networkEvents) {
        const key = `${item.resourceType}::${item.status}`;
        const existing = netBuckets.get(key);
        if (existing) existing.count += 1;
        else netBuckets.set(key, { resourceType: item.resourceType, status: item.status, count: 1 });
      }

      const conBuckets = new Map();
      for (const item of consoleEvents) {
        const key = `${item.level}::${item.errorKind}`;
        const existing = conBuckets.get(key);
        if (existing) existing.count += 1;
        else conBuckets.set(key, { level: item.level, errorKind: item.errorKind, count: 1 });
      }

      const summary = {
        windowMs,
        truncated: droppedCount > 0,
        droppedCount,
        network: [...netBuckets.values()],
        console: [...conBuckets.values()],
      };
      if (summaryOptions?.includeDetails === true && !privacyCurtain) {
        summary.details = {
          networkErrors: networkDetails.slice(-MAX_NETWORK_DETAILS).map(({ at, ...rest }) => ({ ...rest })),
          consoleErrors: consoleDetails.slice(-MAX_CONSOLE_DETAILS).map(({ at, ...rest }) => ({ ...rest })),
        };
      }
      return summary;
    }

    return Object.freeze({
      setTaskScope,
      authorizeFrame,
      revokeFrame,
      setPrivacyCurtain,
      isPrivacyCurtainActive,
      recordNetworkEvent,
      recordConsoleEvent,
      getSummary,
      clear,
    });
  }

  const defaultBuffer = createDiagnosticsBuffer();

  return Object.freeze({
    DEFAULT_WINDOW_MS,
    DEFAULT_MAX_ENTRIES,
    MAX_NETWORK_DETAILS,
    MAX_CONSOLE_DETAILS,
    MAX_CONSOLE_MESSAGE_CHARS,
    DEFAULT_SLOW_THRESHOLD_MS,
    RESOURCE_TYPES,
    CONSOLE_ERROR_KINDS,
    classifyErrorKind,
    sanitizeOriginPath,
    sanitizeErrorText,
    sanitizeConsoleMessage,
    createDiagnosticsBuffer,
    setTaskScope: (...args) => defaultBuffer.setTaskScope(...args),
    authorizeFrame: (...args) => defaultBuffer.authorizeFrame(...args),
    revokeFrame: (...args) => defaultBuffer.revokeFrame(...args),
    setPrivacyCurtain: (...args) => defaultBuffer.setPrivacyCurtain(...args),
    isPrivacyCurtainActive: (...args) => defaultBuffer.isPrivacyCurtainActive(...args),
    recordNetworkEvent: (...args) => defaultBuffer.recordNetworkEvent(...args),
    recordConsoleEvent: (...args) => defaultBuffer.recordConsoleEvent(...args),
    getSummary: (...args) => defaultBuffer.getSummary(...args),
    clear: (...args) => defaultBuffer.clear(...args),
  });
})();
