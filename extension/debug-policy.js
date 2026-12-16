// The native host can request only these operations on a tab the user has permitted.
globalThis.dshDebugPolicy = (() => {
  const getScripts = () => globalThis.dshPageOperations;
  const getAccessPolicy = () => globalThis.dshAccessPolicy;
  const deny = () => { throw new Error('This operation is unavailable through the DSH browser extension.'); };
  const isLoopbackOrigin = rawOrigin => {
    if (typeof rawOrigin !== 'string' || !rawOrigin) return false;
    try {
      const u = new URL(rawOrigin);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
      const h = u.hostname.toLowerCase();
      return h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1';
    } catch { return false; }
  };
  const makePolicyError = (code, message, extra = {}) => {
    const err = new Error(`${code}: ${message}`);
    err.code = code;
    Object.assign(err, extra);
    return err;
  };
  const pick = (object, names) => Object.fromEntries(names.filter(name => Object.hasOwn(object, name)).map(name => [name, object[name]]));
  const exactKeys = (params, names) => {
    if (!params || typeof params !== 'object' || Array.isArray(params) || Object.keys(params).some(key => !names.includes(key))) deny();
  };
  const simple = value => typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value);
  const urls = (address, blank = false) => {
    if (blank && address === 'about:blank') return true;
    try {
      const url = new URL(address);
      return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
        url.hostname !== 'chromewebstore.google.com' && !(url.hostname === 'chrome.google.com' && url.pathname.startsWith('/webstore')) &&
        !(url.hostname === 'microsoftedge.microsoft.com' && url.pathname.startsWith('/addons'));
    } catch { return false; }
  };
  const frame = data => pick(data, ['id', 'parentId', 'loaderId', 'url']);
  const permittedFrame = value => urls(value,true) || value === 'about:srcdoc';
  const tree = data => ({ frame: frame(data.frame), childFrames: (data.childFrames ?? []).filter(item => permittedFrame(item.frame?.url)).map(tree) });
  function visibleQuadPoint(quad, width, height) {
    if (!Array.isArray(quad) || quad.length < 8 || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
    let polygon = [{ x: quad[0], y: quad[1] }, { x: quad[2], y: quad[3] },
      { x: quad[4], y: quad[5] }, { x: quad[6], y: quad[7] }];
    for (const [axis, edge, sign] of [['x', 0, 1], ['x', width - 1, -1], ['y', 0, 1], ['y', height - 1, -1]]) {
      if (!polygon.length) return null;
      const clipped = [];
      let previous = polygon[polygon.length - 1];
      for (const point of polygon) {
        const inside = sign * (point[axis] - edge) >= 0;
        if (inside !== (sign * (previous[axis] - edge) >= 0)) {
          const t = (edge - previous[axis]) / (point[axis] - previous[axis]);
          clipped.push({ x: previous.x + t * (point.x - previous.x), y: previous.y + t * (point.y - previous.y) });
        }
        if (inside) clipped.push(point);
        previous = point;
      }
      polygon = clipped;
    }
    const doubleArea = polygon.reduce((sum, point, i) => {
      const next = polygon[(i + 1) % polygon.length];
      return sum + point.x * next.y - next.x * point.y;
    }, 0);
    if (Math.abs(doubleArea) <= 2) return null;
    const x = polygon.reduce((sum, point) => sum + point.x, 0) / polygon.length;
    const y = polygon.reduce((sum, point) => sum + point.y, 0) / polygon.length;
    return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
  }
  const methods = Object.freeze({
    'Page.enable': [], 'DOM.enable': [], 'Page.getFrameTree': [], 'Page.getLayoutMetrics': [],
    'Page.reload': ['ignoreCache'], 'Page.getNavigationHistory': [], 'Page.navigateToHistoryEntry': ['entryId'],
    'Page.navigate': ['url'], 'Page.handleJavaScriptDialog': ['accept', 'promptText'],
    'Page.captureScreenshot': ['format', 'clip', 'fromSurface', 'captureBeyondViewport'],
    'Page.createIsolatedWorld': ['frameId', 'worldName'], 'Page.setInterceptFileChooserDialog': ['enabled'],
    'Network.enable': ['maxPostDataSize'], 'Network.disable': [],
    'DOM.describeNode': ['backendNodeId', 'objectId', 'depth'], 'DOM.focus': ['backendNodeId'],
    'DOM.getBoxModel': ['backendNodeId'], 'DOM.getContentQuads': ['backendNodeId'], 'DOM.getFrameOwner': ['frameId'],
    'DOM.getNodeForLocation': ['x', 'y', 'includeUserAgentShadowDOM', 'ignorePointerEventsNone'],
    'DOM.resolveNode': ['backendNodeId', 'objectGroup'], 'DOM.scrollIntoViewIfNeeded': ['backendNodeId'],
    'Accessibility.getFullAXTree': ['frameId'], 'Accessibility.getPartialAXTree': ['backendNodeId', 'objectId', 'fetchRelatives'],
    'Emulation.setFocusEmulationEnabled': ['enabled'],
    'Input.dispatchMouseEvent': ['type','x','y','button','buttons','clickCount','modifiers','deltaX','deltaY'],
    'Input.dispatchKeyEvent': ['type','key','code','windowsVirtualKeyCode','nativeVirtualKeyCode','text','unmodifiedText','modifiers','commands'],
    'Input.insertText': ['text'], 'Runtime.releaseObjectGroup': ['objectGroup']
  });
  const ALLOWED_KEY_COMMANDS = new Set(['selectAll', 'deleteBackward']);
  const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
  const ACCEPT_STREAMING_RE = /(?:^|[,;\s])(?:text\/event-stream|application\/x-ndjson|application\/stream\+json)(?:$|[,;\s])/i;
  const STREAMING_MIMES = new Set([
    'text/event-stream',
    'application/x-ndjson',
    'application/jsonl',
    'application/stream+json',
    'multipart/x-mixed-replace',
  ]);
  const TELEMETRY_PATH_RE = /(?:^|\/)(?:telemetry|beacon|analytics|metrics|collect|log-event|rum)(?:\/|$)/i;
  const STREAMING_PATH_RE = /(?:^|\/)(?:events?|sse|stream|socket\.io|sockjs|signalr|long[-_]?poll|heartbeat|ping|keepalive)(?:\/|$)/i;
  const ENDPOINT_HASH_SALT = (() => {
    try {
      if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
        const bytes = new Uint8Array(16);
        crypto.getRandomValues(bytes);
        return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
      }
    } catch {}
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  })();
  function hashEndpointKey(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl) return '';
    let base = '';
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
      base = `${parsed.origin}${parsed.pathname}`;
    } catch {
      return '';
    }
    const input = `${ENDPOINT_HASH_SALT}\x1f${base}`;
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < input.length; i++) {
      const c = input.charCodeAt(i);
      h1 ^= c;
      h1 = Math.imul(h1, 0x01000193) >>> 0;
      h2 ^= (c + i);
      h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    }
    return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
  }
  function getHeaderCI(headers, name) {
    if (!headers || typeof headers !== 'object') return undefined;
    const want = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === want) return v;
    }
    return undefined;
  }
  const SENSITIVE_QUERY_PARAM_RE = /(?:^|[_.-])(token|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|csrf[-_]?token|xsrf[-_]?token|bearer[-_]?token|reset[-_]?token|session[-_]?token|session[-_]?id|session[-_]?key|secret[-_]?key|private[-_]?key|api[-_]?key|apikey|client[-_]?secret|auth|csrf|xsrf|key|secret|pass|passwd|password|pwd|code|sig|signature|session|sid|jwt|ticket|nonce|otp|pin|cvv|cvc|credential|bearer|cookie)(?:$|[_.-])/i;
  function isSensitiveQueryParam(rawKey) {
    if (typeof rawKey !== 'string' || !rawKey) return false;
    if (SENSITIVE_QUERY_PARAM_RE.test(rawKey)) return true;
    const splitCamel = rawKey
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2');
    return splitCamel !== rawKey && SENSITIVE_QUERY_PARAM_RE.test(splitCamel);
  }
  function sanitizeNavigatedUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl) return '';
    if (rawUrl === 'about:blank') return 'about:blank';
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
      parsed.username = '';
      parsed.password = '';
      if (parsed.search) {
        const cleanParams = new URLSearchParams();
        for (const [k, v] of parsed.searchParams.entries()) {
          if (isSensitiveQueryParam(k)) continue;
          if (v.length > 160) continue;
          cleanParams.append(k, v);
        }
        const qs = cleanParams.toString();
        parsed.search = qs ? `?${qs}` : '';
      }
      if (parsed.hash) {
        const qIdx = parsed.hash.indexOf('?');
        if (qIdx >= 0) {
          const hashRoute = parsed.hash.slice(0, qIdx);
          const hashParams = new URLSearchParams(parsed.hash.slice(qIdx + 1));
          const cleanHashParams = new URLSearchParams();
          for (const [k, v] of hashParams.entries()) {
            if (isSensitiveQueryParam(k)) continue;
            if (v.length > 160) continue;
            cleanHashParams.append(k, v);
          }
          const hqs = cleanHashParams.toString();
          parsed.hash = hqs ? `${hashRoute}?${hqs}` : hashRoute;
        } else if (parsed.hash.includes('=')) {
          const hashParams = new URLSearchParams(parsed.hash.slice(1));
          const cleanHashParams = new URLSearchParams();
          for (const [k, v] of hashParams.entries()) {
            if (isSensitiveQueryParam(k)) continue;
            if (v.length > 160) continue;
            cleanHashParams.append(k, v);
          }
          const hqs = cleanHashParams.toString();
          parsed.hash = hqs ? `#${hqs}` : '';
        }
      }
      return parsed.toString();
    } catch {
      return '';
    }
  }
  const MAX_OUTLINE_URL_CHARS = 2048;
  const MAX_OUTLINE_SCROLLABLES = 12;
  const MAX_OUTLINE_TOKEN_CHARS = 32;
  const OUTLINE_TAG_RE = /^[a-z][a-z0-9-]{0,31}$/;
  const OUTLINE_ROLE_RE = /^[a-z][a-z0-9_-]{0,31}$/;
  function clampOutlineInt(value, min = 0, max = 10_000_000) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
    const rounded = Math.round(value);
    return Math.min(max, Math.max(min, rounded));
  }
  function sanitizeOutlineMetaUrl(raw) {
    if (typeof raw !== 'string' || !raw) return '';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    const clean = sanitizeNavigatedUrl(trimmed);
    if (!clean || !urls(clean, true)) return '';
    return clean.length > MAX_OUTLINE_URL_CHARS ? clean.slice(0, MAX_OUTLINE_URL_CHARS) : clean;
  }
  function sanitizeOutlinePageMetaValue(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    if (Object.hasOwn(raw, 'href')) out.href = sanitizeOutlineMetaUrl(raw.href);
    if (Object.hasOwn(raw, 'url')) out.url = sanitizeOutlineMetaUrl(raw.url);
    if (Object.hasOwn(raw, 'canonicalUrl')) out.canonicalUrl = sanitizeOutlineMetaUrl(raw.canonicalUrl);
    if (typeof raw.dpr === 'number' && Number.isFinite(raw.dpr) && raw.dpr > 0 && raw.dpr <= 16) {
      out.dpr = raw.dpr;
    }
    if (raw.viewportCounts && typeof raw.viewportCounts === 'object' && !Array.isArray(raw.viewportCounts)) {
      out.viewportCounts = {
        above: clampOutlineInt(raw.viewportCounts.above, 0, 100_000),
        inView: clampOutlineInt(raw.viewportCounts.inView, 0, 100_000),
        below: clampOutlineInt(raw.viewportCounts.below, 0, 100_000),
      };
    }
    if (Array.isArray(raw.scrollableContainers)) {
      const list = [];
      for (const item of raw.scrollableContainers) {
        if (list.length >= MAX_OUTLINE_SCROLLABLES) break;
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const rawTag = typeof item.tag === 'string' ? item.tag.trim().toLowerCase().slice(0, MAX_OUTLINE_TOKEN_CHARS) : '';
        const tag = OUTLINE_TAG_RE.test(rawTag) ? rawTag : 'div';
        const rawRole = typeof item.role === 'string' ? item.role.trim().toLowerCase().slice(0, MAX_OUTLINE_TOKEN_CHARS) : '';
        const role = rawRole && OUTLINE_ROLE_RE.test(rawRole) ? rawRole : '';
        list.push({
          tag,
          ...(role ? { role } : {}),
          scrollTop: clampOutlineInt(item.scrollTop, -10_000_000, 10_000_000),
          scrollHeight: clampOutlineInt(item.scrollHeight, 0, 10_000_000),
          clientHeight: clampOutlineInt(item.clientHeight, 0, 10_000_000),
          scrollLeft: clampOutlineInt(item.scrollLeft, -10_000_000, 10_000_000),
          scrollWidth: clampOutlineInt(item.scrollWidth, 0, 10_000_000),
          clientWidth: clampOutlineInt(item.clientWidth, 0, 10_000_000),
          canScrollY: Boolean(item.canScrollY),
          canScrollX: Boolean(item.canScrollX),
          atTop: Boolean(item.atTop),
          atBottom: Boolean(item.atBottom),
          atRight: Boolean(item.atRight),
          scrollable: Boolean(item.scrollable),
          ...(item.virtualized === true ? { virtualized: true } : {}),
        });
      }
      out.scrollableContainers = list;
    }
    if (raw.domHints && typeof raw.domHints === 'object' && !Array.isArray(raw.domHints)) {
      out.domHints = {
        scrollableCount: clampOutlineInt(raw.domHints.scrollableCount, 0, MAX_OUTLINE_SCROLLABLES),
        draggableCount: clampOutlineInt(raw.domHints.draggableCount, 0, 1000),
        dropzoneCount: clampOutlineInt(raw.domHints.dropzoneCount, 0, 1000),
        hasVirtualized: Boolean(raw.domHints.hasVirtualized),
      };
    }
    if (typeof raw.hiddenElementCount === 'number' && Number.isFinite(raw.hiddenElementCount)) {
      out.hiddenElementCount = clampOutlineInt(raw.hiddenElementCount, 0, 100_000);
    }
    if (typeof raw.hiddenCount === 'number' && Number.isFinite(raw.hiddenCount)) {
      out.hiddenCount = clampOutlineInt(raw.hiddenCount, 0, 100_000);
    }
    return out;
  }
  function sanitizeOutlinePageMetaResult(evalRes) {
    if (!evalRes || typeof evalRes !== 'object') {
      return { result: { type: 'object', value: {} } };
    }
    const cleanValue = sanitizeOutlinePageMetaValue(evalRes?.result?.value);
    const out = { result: { type: 'object', value: cleanValue } };
    if (evalRes.exceptionDetails && typeof evalRes.exceptionDetails === 'object') {
      out.exceptionDetails = {
        text: typeof evalRes.exceptionDetails.text === 'string'
          ? evalRes.exceptionDetails.text.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 120)
          : 'Evaluation failed',
      };
    }
    return out;
  }
  function sanitizeEvalException(evalRes) {
    if (!evalRes?.exceptionDetails || typeof evalRes.exceptionDetails !== 'object') return undefined;
    return {
      text: typeof evalRes.exceptionDetails.text === 'string'
        ? evalRes.exceptionDetails.text.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 120)
        : 'Evaluation failed',
    };
  }
  function sanitizePlainStr(raw, maxLen = 200) {
    if (typeof raw !== 'string') return '';
    return raw.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
  }
  function sanitizeRectBox(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { x: 0, y: 0, width: 0, height: 0 };
    return {
      x: clampOutlineInt(raw.x, -100_000, 100_000),
      y: clampOutlineInt(raw.y, -100_000, 100_000),
      width: clampOutlineInt(raw.width, 0, 100_000),
      height: clampOutlineInt(raw.height, 0, 100_000),
    };
  }
  function sanitizeStructuredExcerptResult(evalRes) {
    const raw = evalRes?.result?.value && typeof evalRes.result.value === 'object' && !Array.isArray(evalRes.result.value)
      ? evalRes.result.value
      : {};
    const TABLE_KINDS = new Set(['table', 'grid', 'treegrid']);
    const OG_KEYS = new Set(['title', 'type', 'description', 'site_name', 'locale', 'url', 'image', 'author']);
    const tables = [];
    if (Array.isArray(raw.tables)) {
      for (const tbl of raw.tables.slice(0, 4)) {
        if (!tbl || typeof tbl !== 'object' || Array.isArray(tbl)) continue;
        const rawKind = typeof tbl.kind === 'string' ? tbl.kind.trim().toLowerCase() : 'table';
        const kind = TABLE_KINDS.has(rawKind) ? rawKind : 'table';
        const headers = Array.isArray(tbl.headers) ? tbl.headers.slice(0, 20).map(h => sanitizePlainStr(String(h ?? ''), 200)) : [];
        const rows = Array.isArray(tbl.rows)
          ? tbl.rows.slice(0, 25).map(r => (Array.isArray(r) ? r.slice(0, 20).map(c => sanitizePlainStr(String(c ?? ''), 200)) : []))
          : [];
        const tsv = typeof tbl.tsv === 'string'
          ? tbl.tsv.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ').slice(0, 8000)
          : '';
        tables.push({
          kind,
          headers,
          rows,
          tsv,
          rowCount: clampOutlineInt(tbl.rowCount ?? rows.length, 0, 25),
          colCount: clampOutlineInt(tbl.colCount ?? headers.length, 0, 20),
        });
      }
    }
    const openGraph = {};
    const rawOg = raw.metadata?.openGraph;
    if (rawOg && typeof rawOg === 'object' && !Array.isArray(rawOg)) {
      let count = 0;
      for (const [k, v] of Object.entries(rawOg)) {
        if (count >= 12) break;
        const key = String(k || '').trim().toLowerCase();
        if (!OG_KEYS.has(key) || typeof v !== 'string') continue;
        const val = (key === 'url' || key === 'image') ? sanitizeOutlineMetaUrl(v) : sanitizePlainStr(v, 240);
        if (val) { openGraph[key] = val; count++; }
      }
    }
    const jsonLd = [];
    const rawLd = raw.metadata?.jsonLd;
    if (Array.isArray(rawLd)) {
      for (const item of rawLd.slice(0, 4)) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const cleanItem = {};
        if (typeof item.type === 'string' && item.type.trim()) cleanItem.type = sanitizePlainStr(item.type, 80);
        for (const k of ['name', 'headline', 'description', 'datePublished', 'dateModified', 'sku', 'author', 'price', 'priceCurrency']) {
          if (typeof item[k] === 'string' && item[k].trim()) cleanItem[k] = sanitizePlainStr(item[k], 200);
        }
        if (typeof item.url === 'string' && item.url.trim()) {
          const safeU = sanitizeOutlineMetaUrl(item.url);
          if (safeU) cleanItem.url = safeU;
        }
        if (Object.keys(cleanItem).length) jsonLd.push(cleanItem);
      }
    }
    const value = {
      ok: raw.ok === true,
      untrustedPageText: true,
      tables,
      metadata: { openGraph, jsonLd },
      redactedCells: clampOutlineInt(raw.redactedCells, 0, 100_000),
      truncated: Boolean(raw.truncated),
    };
    const exceptionDetails = sanitizeEvalException(evalRes);
    return { result: { type: 'object', value }, ...(exceptionDetails ? { exceptionDetails } : {}) };
  }
  function sanitizeFormValidationResult(evalRes) {
    const raw = evalRes?.result?.value && typeof evalRes.result.value === 'object' && !Array.isArray(evalRes.result.value)
      ? evalRes.result.value
      : {};
    const VALIDITY_KEYS = new Set([
      'valueMissing', 'typeMismatch', 'patternMismatch', 'tooLong', 'tooShort',
      'rangeUnderflow', 'rangeOverflow', 'stepMismatch', 'badInput', 'customError',
    ]);
    const fields = [];
    if (Array.isArray(raw.fields)) {
      for (const f of raw.fields.slice(0, 32)) {
        if (!f || typeof f !== 'object' || Array.isArray(f)) continue;
        const rawTag = typeof f.tag === 'string' ? f.tag.trim().toLowerCase().slice(0, 32) : '';
        const tag = OUTLINE_TAG_RE.test(rawTag) ? rawTag : 'input';
        const rawType = typeof f.type === 'string' ? f.type.trim().toLowerCase().slice(0, 32) : '';
        const rawRole = typeof f.role === 'string' ? f.role.trim().toLowerCase().slice(0, 32) : '';
        const validityFlags = Array.isArray(f.validityFlags)
          ? f.validityFlags.filter(k => typeof k === 'string' && VALIDITY_KEYS.has(k)).slice(0, 10)
          : [];
        const sensitive = f.sensitive === true || rawType === 'password';
        const genericSummary = validityFlags.join(', ') || 'invalid';
        const validationMessage = sensitive
          ? genericSummary
          : sanitizePlainStr(f.validationMessage, 160);
        const errorMessage = sensitive
          ? (typeof f.errorMessage === 'string' && f.errorMessage.trim() ? genericSummary : '')
          : sanitizePlainStr(f.errorMessage, 160);
        fields.push({
          tag,
          ...(rawType && OUTLINE_ROLE_RE.test(rawType) ? { type: rawType } : {}),
          ...(rawRole && OUTLINE_ROLE_RE.test(rawRole) ? { role: rawRole } : {}),
          name: sanitizePlainStr(f.name, 80) || tag,
          sensitive,
          ariaInvalid: f.ariaInvalid === true,
          nativeInvalid: f.nativeInvalid === true,
          required: f.required === true,
          validityFlags,
          ...(validationMessage ? { validationMessage } : {}),
          ...(errorMessage ? { errorMessage } : {}),
          ...(sensitive ? { valueSkipped: true } : {}),
        });
      }
    }
    const value = {
      ok: raw.ok === true,
      readOnly: true,
      invalidCount: fields.length,
      fields,
      truncated: Boolean(raw.truncated),
    };
    const exceptionDetails = sanitizeEvalException(evalRes);
    return { result: { type: 'object', value }, ...(exceptionDetails ? { exceptionDetails } : {}) };
  }
  const OVERLAY_ACCEPT_ALL_FORBIDDEN_RE = /(?:\b(?:accept|allow|agree|consent|subscribe|sign\s*(?:in|up)|log\s*in|join|opt[- ]?in|enable\s+all|got\s+it|ok(?:ay)?|confirm|continue|yes|buy|pay\s+now|claim|get\s+offer)\b|(?<![不未勿拒])(?:接受|同意|允许)|全部接受|全部同意|接受全部|同意全部|允许全部|同意并继续|接受所有|全部允许|订阅|立即登录|立即支付|立即领取|开启|确认|好的|我知道了)/i;
  function sanitizeBlockingOverlayResult(evalRes) {
    const raw = evalRes?.result?.value && typeof evalRes.result.value === 'object' && !Array.isArray(evalRes.result.value)
      ? evalRes.result.value
      : {};
    const OVERLAY_KINDS = new Set(['cookie_consent', 'login_wall', 'promo_newsletter', 'modal_dialog', 'backdrop_overlay']);
    const DISMISS_KINDS = new Set(['reject_nonessential', 'close_button', 'dismiss_action']);
    const POSITIONS = new Set(['fixed', 'sticky', 'absolute', 'relative', 'static']);
    const overlays = [];
    if (Array.isArray(raw.overlays)) {
      for (const ov of raw.overlays.slice(0, 5)) {
        if (!ov || typeof ov !== 'object' || Array.isArray(ov)) continue;
        const kind = OVERLAY_KINDS.has(ov.kind) ? ov.kind : 'backdrop_overlay';
        const pos = POSITIONS.has(ov.position) ? ov.position : 'static';
        const cov = typeof ov.coverageRatio === 'number' && Number.isFinite(ov.coverageRatio)
          ? Math.max(0, Math.min(1, Math.round(ov.coverageRatio * 1000) / 1000))
          : 0;
        overlays.push({
          kind,
          ariaModal: ov.ariaModal === true,
          position: pos,
          zIndex: clampOutlineInt(ov.zIndex, -2_147_483_648, 2_147_483_647),
          coverageRatio: cov,
          rect: sanitizeRectBox(ov.rect),
        });
      }
    }
    const dismissCandidates = [];
    if (Array.isArray(raw.dismissCandidates)) {
      for (const c of raw.dismissCandidates) {
        if (dismissCandidates.length >= 3) break;
        if (!c || typeof c !== 'object' || Array.isArray(c)) continue;
        if (!DISMISS_KINDS.has(c.kind)) continue;
        const rawLabel = typeof c.label === 'string' ? c.label.trim() : '';
        const label = sanitizePlainStr(c.label, 60);
        if (!label || OVERLAY_ACCEPT_ALL_FORBIDDEN_RE.test(rawLabel) || OVERLAY_ACCEPT_ALL_FORBIDDEN_RE.test(label)) continue;
        const rawTag = typeof c.tag === 'string' ? c.tag.trim().toLowerCase().slice(0, 32) : 'button';
        const rawRole = typeof c.role === 'string' ? c.role.trim().toLowerCase().slice(0, 32) : 'button';
        const ovKind = OVERLAY_KINDS.has(c.overlayKind) ? c.overlayKind : 'backdrop_overlay';
        dismissCandidates.push({
          kind: c.kind,
          tag: OUTLINE_TAG_RE.test(rawTag) ? rawTag : 'button',
          role: OUTLINE_ROLE_RE.test(rawRole) ? rawRole : 'button',
          label,
          overlayKind: ovKind,
          rect: sanitizeRectBox(c.rect),
          center: {
            x: clampOutlineInt(c.center?.x, -100_000, 100_000),
            y: clampOutlineInt(c.center?.y, -100_000, 100_000),
          },
        });
      }
    }
    const value = {
      ok: raw.ok === true,
      readOnly: true,
      blocked: overlays.length > 0,
      overlayCount: overlays.length,
      overlays,
      dismissCandidates,
    };
    const exceptionDetails = sanitizeEvalException(evalRes);
    return { result: { type: 'object', value }, ...(exceptionDetails ? { exceptionDetails } : {}) };
  }
  function sanitizeWebMcpProbeResult(evalRes) {
    const raw = evalRes?.result?.value && typeof evalRes.result.value === 'object' && !Array.isArray(evalRes.result.value)
      ? evalRes.result.value
      : {};
    const VALID_SOURCES = new Set(['document.modelContext', 'navigator.modelContext', 'declarative_form']);
    const SCHEMA_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object']);
    const sources = Array.isArray(raw.sources)
      ? [...new Set(raw.sources.filter(s => typeof s === 'string' && VALID_SOURCES.has(s)))].slice(0, 8)
      : [];
    const seen = new Set();
    const toolNames = [];
    const tools = [];
    const sanitizeSchema = rawSchema => {
      if (!rawSchema || typeof rawSchema !== 'object' || Array.isArray(rawSchema)) return null;
      const rawProps = rawSchema.properties && typeof rawSchema.properties === 'object' && !Array.isArray(rawSchema.properties)
        ? rawSchema.properties
        : null;
      if (!rawProps) return null;
      const properties = {};
      let count = 0;
      for (const [k, def] of Object.entries(rawProps)) {
        if (count >= 20) break;
        const key = sanitizePlainStr(String(k || ''), 64);
        if (!key) continue;
        const d = def && typeof def === 'object' && !Array.isArray(def) ? def : {};
        const type = SCHEMA_TYPES.has(d.type) ? d.type : 'string';
        const desc = sanitizePlainStr(d.description, 120);
        const entry = { type, ...(desc ? { description: desc } : {}) };
        if (Array.isArray(d.enum)) {
          const vals = d.enum.slice(0, 20).map(v => sanitizePlainStr(String(v ?? ''), 60)).filter(Boolean);
          if (vals.length) entry.enum = vals;
        }
        properties[key] = entry;
        count++;
      }
      const required = Array.isArray(rawSchema.required)
        ? rawSchema.required.map(r => sanitizePlainStr(String(r || ''), 64)).filter(r => r && Object.hasOwn(properties, r)).slice(0, 20)
        : [];
      return { type: 'object', properties, ...(required.length ? { required } : {}) };
    };
    if (Array.isArray(raw.tools)) {
      for (const item of raw.tools) {
        if (tools.length >= 32) break;
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const name = sanitizePlainStr(item.name, 80);
        if (!name || seen.has(name)) continue;
        seen.add(name);
        toolNames.push(name);
        const src = VALID_SOURCES.has(item.source) ? item.source : 'declarative_form';
        const description = sanitizePlainStr(item.description, 200);
        const schema = sanitizeSchema(item.inputSchema);
        tools.push({
          name,
          source: src,
          ...(description ? { description } : {}),
          ...(typeof item.readOnlyHint === 'boolean' ? { readOnlyHint: item.readOnlyHint } : {}),
          ...(typeof item.autoSubmit === 'boolean' ? { autoSubmit: item.autoSubmit } : {}),
          ...(schema ? { inputSchema: schema } : {}),
          readOnly: true,
          autoInvokeAllowed: false,
        });
      }
    }
    if (Array.isArray(raw.toolNames)) {
      for (const n of raw.toolNames) {
        if (toolNames.length >= 32) break;
        const name = sanitizePlainStr(n, 80);
        if (!name || seen.has(name)) continue;
        seen.add(name);
        toolNames.push(name);
      }
    }
    const value = {
      detected: Boolean(raw.detected || sources.length > 0 || toolNames.length > 0),
      sources,
      toolCount: toolNames.length,
      toolNames,
      tools,
      readOnly: true,
      autoInvokeAllowed: false,
    };
    const exceptionDetails = sanitizeEvalException(evalRes);
    return { result: { type: 'object', value }, ...(exceptionDetails ? { exceptionDetails } : {}) };
  }
  function sanitizeAutofillMaskResult(evalRes) {
    const raw = evalRes?.result?.value && typeof evalRes.result.value === 'object' && !Array.isArray(evalRes.result.value)
      ? evalRes.result.value
      : {};
    const rawTag = typeof raw.tag === 'string' ? raw.tag.trim().toLowerCase().slice(0, 32) : '';
    const rawType = typeof raw.type === 'string' ? raw.type.trim().toLowerCase().slice(0, 32) : '';
    const value = {
      ok: raw.ok === true,
      readOnly: true,
      autofilled: raw.autofilled === true,
      ...(typeof raw.isPasswordMask === 'boolean' ? { isPasswordMask: raw.isPasswordMask } : {}),
      ...(typeof raw.hasTextSecurity === 'boolean' ? { hasTextSecurity: raw.hasTextSecurity } : {}),
      ...(rawTag && OUTLINE_TAG_RE.test(rawTag) ? { tag: rawTag } : {}),
      ...(rawType && OUTLINE_ROLE_RE.test(rawType) ? { type: rawType } : {}),
      ...(typeof raw.autofilledCount === 'number' && Number.isFinite(raw.autofilledCount)
        ? { autofilledCount: clampOutlineInt(raw.autofilledCount, 0, 16) } : {}),
      ...(typeof raw.passwordCount === 'number' && Number.isFinite(raw.passwordCount)
        ? { passwordCount: clampOutlineInt(raw.passwordCount, 0, 16) } : {}),
    };
    const exceptionDetails = sanitizeEvalException(evalRes);
    return { result: { type: 'object', value }, ...(exceptionDetails ? { exceptionDetails } : {}) };
  }
  const READ_ONLY_RESULT_SANITIZERS = Object.freeze({
    structuredExcerpt: sanitizeStructuredExcerptResult,
    extractStructuredExcerpt: sanitizeStructuredExcerptResult,
    inspectFormValidation: sanitizeFormValidationResult,
    inspectBlockingOverlay: sanitizeBlockingOverlayResult,
    probeBlockingOverlay: sanitizeBlockingOverlayResult,
    probeAutofillMask: sanitizeAutofillMaskResult,
    webMcpProbe: sanitizeWebMcpProbeResult,
  });
  const READ_ONLY_GUARDED_OPS = new Set([
    'outlinePageMeta',
    'structuredExcerpt',
    'extractStructuredExcerpt',
    'inspectFormValidation',
    'inspectBlockingOverlay',
    'probeBlockingOverlay',
    'probeAutofillMask',
    'webMcpProbe',
  ]);
  function assertGuardOriginPermitted(guardContext = {}) {
    if (!guardContext || typeof guardContext !== 'object') return;
    if (typeof guardContext.origin === 'string' && guardContext.origin && !permittedFrame(guardContext.origin)) deny();
    if (typeof guardContext.url === 'string' && guardContext.url && !permittedFrame(guardContext.url)) deny();
    const cachedUrl = typeof guardContext.worldCache?.get === 'function' ? guardContext.worldCache.get()?.mainFrameUrl : '';
    if (typeof cachedUrl === 'string' && cachedUrl && !permittedFrame(cachedUrl)) deny();
  }
  function sanitizeIndicatorMeta(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const out = {};
    if (typeof raw.accentColor === 'string' && /^#[0-9a-f]{6}$/i.test(raw.accentColor.trim())) {
      out.accentColor = raw.accentColor.trim().toLowerCase();
    }
    if (typeof raw.sessionTag === 'string') {
      const cleanTag = raw.sessionTag.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 24);
      if (cleanTag) out.sessionTag = cleanTag;
    }
    return Object.keys(out).length ? out : null;
  }
  function event(method, params) {
    const fields = {
      'Network.loadingFinished': ['requestId'], 'Network.loadingFailed': ['requestId'],
      'Page.frameAttached': ['frameId', 'parentFrameId'],
      'Page.frameStartedLoading': ['frameId'], 'Page.frameStoppedLoading': ['frameId'], 'Page.frameDetached': ['frameId','reason'],
      'Page.loadEventFired': [], 'Page.domContentEventFired': [], 'Page.javascriptDialogClosed': [],
      'Page.javascriptDialogOpening': ['type','message','defaultPrompt'], 'Page.fileChooserOpened': ['frameId','mode','backendNodeId']
    };
    if (method === 'Page.frameAttached') {
      if (!params || typeof params !== 'object' || typeof params.frameId !== 'string' || !params.frameId) return null;
      const out = { frameId: params.frameId.slice(0, 128) };
      if (typeof params.parentFrameId === 'string' && params.parentFrameId) {
        out.parentFrameId = params.parentFrameId.slice(0, 128);
      }
      return out;
    }
    if (method === 'Page.navigatedWithinDocument') {
      if (!params || typeof params !== 'object') return null;
      const out = pick(params, ['frameId']);
      if (typeof params.url === 'string' && params.url) {
        if (!permittedFrame(params.url)) return null;
        const cleanUrl = sanitizeNavigatedUrl(params.url);
        if (cleanUrl) out.url = cleanUrl;
      }
      return out;
    }
    // Desensitized Network.requestWillBeSent: whitelisted HTTP verb, boolean streamingHint,
    // and irreversible per-session salted hash endpointKey (ZERO raw URL, query, headers, or body).
    if (method === 'Network.requestWillBeSent') {
      if (!params || typeof params !== 'object') return null;
      const out = pick(params, ['requestId', 'type']);
      const reqObj = params.request && typeof params.request === 'object' ? params.request : null;
      const rawVerb = typeof reqObj?.method === 'string' ? reqObj.method.trim().toUpperCase() : '';
      if (rawVerb) {
        out.method = SAFE_HTTP_METHODS.has(rawVerb) ? rawVerb : 'OTHER';
      }
      const headers = reqObj?.headers && typeof reqObj.headers === 'object' ? reqObj.headers : null;
      const accept = getHeaderCI(headers, 'accept');
      let pathname = '';
      if (typeof reqObj?.url === 'string' && reqObj.url) {
        try { pathname = new URL(reqObj.url).pathname || ''; } catch { pathname = ''; }
      }
      const isReadNonDoc = params.type !== 'Document' && (out.method === 'GET' || out.method === 'HEAD');
      const streamingHint = Boolean(
        (typeof accept === 'string' && ACCEPT_STREAMING_RE.test(accept)) ||
        (isReadNonDoc && pathname && (TELEMETRY_PATH_RE.test(pathname) || STREAMING_PATH_RE.test(pathname)))
      );
      if (reqObj) {
        if (streamingHint) out.streamingHint = true;
        const endpointKey = hashEndpointKey(reqObj.url);
        if (endpointKey) out.endpointKey = endpointKey;
      }
      return out;
    }
    // Strictly desensitized Network.responseReceived: ONLY when correlated by requestId,
    // emit status/statusClass, streamingMime flag, and boolean hasContentLength
    // (NEVER pass raw URL, headers, cookies, or body across native messaging).
    if (method === 'Network.responseReceived') {
      if (!params || typeof params !== 'object' || typeof params.requestId !== 'string' || !params.requestId) {
        return null;
      }
      const res = params.response && typeof params.response === 'object' ? params.response : {};
      const status = Number.isInteger(res.status) && res.status >= 100 && res.status <= 599 ? res.status : null;
      const statusClass = status === null ? 'other'
        : status >= 500 ? '5xx'
          : status >= 400 ? '4xx'
            : status >= 200 && status < 300 ? '2xx'
              : 'other';
      const headers = res.headers && typeof res.headers === 'object' ? res.headers : {};
      const contentType = getHeaderCI(headers, 'content-type');
      const rawMime = typeof res.mimeType === 'string' && res.mimeType ? res.mimeType : (typeof contentType === 'string' ? contentType : '');
      const mimeType = String(rawMime).split(';', 1)[0].trim().toLowerCase();
      const streamingMime = STREAMING_MIMES.has(mimeType);
      const clHeader = getHeaderCI(headers, 'content-length');
      const teHeader = String(getHeaderCI(headers, 'transfer-encoding') ?? '').toLowerCase();
      const hasContentLength = clHeader !== undefined && String(clHeader).trim() !== ''
        ? true
        : (teHeader.includes('chunked') ? false : false);
      return {
        requestId: params.requestId,
        ...(status !== null ? { status } : {}),
        statusClass,
        streamingMime,
        ...(streamingMime ? { mimeType } : {}),
        hasContentLength,
      };
    }
    if (method === 'Page.frameNavigated') return permittedFrame(params.frame?.url) ? {frame:frame(params.frame)} : null;
    return Object.hasOwn(fields, method) ? pick(params, fields[method]) : null;
  }
  const DIAG_SENSITIVE_PATH_PREFIX_RE = /^(?:tokens?|secrets?|auth|oauth|sessions?|keys?|api[-_]?keys?|reset[-_]?password|verify|callback|magic[-_]?link|invitations?|tickets?)$/i;
  function sanitizeDiagOriginPath(rawUrl) {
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
        const redact = prevSensitivePrefix
          || /^eyJ[A-Za-z0-9_-]{8,}/.test(decoded)
          || /^(?:sk|pk|ghp|gho|ghu|github_pat|glpat|xox[baprs]|AKIA|AIza)[_-]?[A-Za-z0-9_-]{8,}$/i.test(decoded)
          || /^[0-9a-f]{16,}$/i.test(decoded)
          || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(decoded)
          || /^(?=[A-Za-z0-9_-]{20,}$)(?=.*[0-9])(?=.*[A-Za-z])[A-Za-z0-9_-]+$/.test(decoded)
          || /@/.test(decoded)
          || /(?:token|secret|passwd|password|apikey|api[_-]?key|session|auth|sig|signature|jwt|bearer|cookie|otp|pin)[=:_]/i.test(decoded);
        safeSegs.push(redact ? '[redacted]' : seg);
        prevSensitivePrefix = !redact && DIAG_SENSITIVE_PATH_PREFIX_RE.test(decoded);
      }
      return `${u.origin}${safeSegs.join('/')}`.slice(0, 160);
    } catch {
      return '';
    }
  }
  function sanitizeDiagText(raw, maxLen = 140) {
    if (typeof raw !== 'string' || !raw) return '';
    const firstLine = raw.split(/\r?\n/)[0].replace(/\s+at\s+[^\s]+.*$/i, '');
    return firstLine
      .replace(/[\x00-\x1f\x7f]/g, ' ')
      .replace(/https?:\/\/[^\s)'"<>]+/gi, m => sanitizeDiagOriginPath(m) || '[url]')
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
  // Strictly sanitized local-only diagnostics projection (zero raw URL queries, tokens, headers, cookies, body, stack, or raw console args).
  function diagnosticsEvent(method, params) {
    if (!params || typeof params !== 'object') return null;
    const cdpTs = Number.isFinite(params.timestamp) ? params.timestamp : null;
    if (method === 'Network.requestWillBeSent') {
      const resourceType = typeof params.type === 'string' ? params.type : 'Other';
      if (resourceType !== 'XHR' && resourceType !== 'Fetch') return null;
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      if (!requestId) return null;
      const rawVerb = typeof params.request?.method === 'string' ? params.request.method.trim().toUpperCase() : '';
      return {
        kind: 'network_start',
        requestId,
        resourceType,
        method: SAFE_HTTP_METHODS.has(rawVerb) ? rawVerb : 'OTHER',
        originPath: sanitizeDiagOriginPath(params.request?.url),
        frameId: typeof params.frameId === 'string' ? params.frameId : '',
        cdpTs,
      };
    }
    if (method === 'Network.responseReceived') {
      const status = params.response?.status;
      const resourceType = typeof params.type === 'string' ? params.type : 'Other';
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      const originPath = sanitizeDiagOriginPath(params.response?.url);
      const frameId = typeof params.frameId === 'string' ? params.frameId : '';
      if (Number.isInteger(status) && status >= 400 && status <= 599) {
        return {
          kind: 'network',
          requestId,
          resourceType,
          status,
          frameId,
          ...(originPath ? { originPath } : {}),
          errorText: sanitizeDiagText(params.response?.statusText || '', 100),
          cdpTs,
        };
      }
      if ((resourceType === 'XHR' || resourceType === 'Fetch') && Number.isInteger(status) && status >= 100 && status < 400 && requestId) {
        return {
          kind: 'network_response',
          requestId,
          resourceType,
          status,
          frameId,
          ...(originPath ? { originPath } : {}),
          cdpTs,
        };
      }
      return null;
    }
    if (method === 'Network.loadingFailed') {
      return {
        kind: 'network',
        requestId: typeof params.requestId === 'string' ? params.requestId : '',
        resourceType: typeof params.type === 'string' ? params.type : 'Other',
        failed: true,
        frameId: typeof params.frameId === 'string' ? params.frameId : '',
        errorText: sanitizeDiagText(params.errorText || (params.canceled ? 'canceled' : 'loadingFailed'), 100),
        cdpTs,
      };
    }
    if (method === 'Network.loadingFinished') {
      if (typeof params.requestId !== 'string' || !params.requestId) return null;
      return {
        kind: 'network_finish',
        requestId: params.requestId,
        cdpTs,
      };
    }
    if (method === 'Runtime.exceptionThrown') {
      const details = params.exceptionDetails ?? {};
      const rawText = typeof details.text === 'string' && details.text.trim()
        ? details.text
        : (typeof details.exception?.description === 'string' ? details.exception.description : '');
      const name = typeof details.exception?.className === 'string' ? details.exception.className.slice(0, 60) : '';
      return {
        kind: 'console',
        level: 'error',
        name,
        message: sanitizeDiagText(rawText, 140),
        unhandledRejection: /in promise/i.test(rawText),
      };
    }
    if (method === 'Runtime.consoleAPICalled') {
      const level = params.type === 'error' ? 'error' : params.type === 'warning' ? 'warning' : null;
      if (!level) return null;
      const first = Array.isArray(params.args) ? params.args[0] : null;
      const name = typeof first?.className === 'string' ? first.className.slice(0, 60) : '';
      const rawMsg = typeof first?.value === 'string'
        ? first.value
        : (typeof first?.description === 'string' ? first.description : '');
      return { kind: 'console', level, name, message: sanitizeDiagText(rawMsg, 140) };
    }
    if (method === 'Log.entryAdded') {
      const entry = params.entry;
      const level = entry?.level === 'error' ? 'error' : entry?.level === 'warning' ? 'warning' : null;
      if (!level) return null;
      return { kind: 'console', level, message: sanitizeDiagText(typeof entry.text === 'string' ? entry.text : '', 140) };
    }
    return null;
  }
  const WRITE_ELEMENT_OPS = new Set([
    'setValue',
    'selectAll',
    'selectOption',
    'pickOption',
    'selectComboboxOption',
    'selectDatePickerCell',
    'prepareEditableSelection',
    'checkSelectionFence',
    'blurElement',
    'pastePlainText',
    'pasteHtml',
  ]);
  const QUIET_AWAIT_EXPRESSIONS = new Set(['quiet', 'quietL1', 'quietV2']);
  const VERIFY_FOCUS_WRITE_OPS = new Set(['selectAll', 'setValue', 'prepareEditableSelection', 'pastePlainText', 'pasteHtml']);
  const LEGACY_WORKFLOW_METHODS = new Set([
    'DSH.workflowClick',
    'DSH.workflowSetValue',
    'DSH.workflowKeypress',
    'DSH.workflowNavigate',
  ]);
  function isWriteDispatchMethod(method, p) {
    if (method === 'Input.insertText' ||
        method === 'Input.dispatchKeyEvent' ||
        method === 'DOM.focus' ||
        method === 'DOM.setFileInputFiles' ||
        method === 'Page.navigate' ||
        method === 'Page.navigateToHistoryEntry' ||
        method === 'Page.reload' ||
        LEGACY_WORKFLOW_METHODS.has(method)) {
      return true;
    }
    if (method === 'Input.dispatchMouseEvent') {
      return p?.type === 'mousePressed' || p?.type === 'mouseReleased';
    }
    if (method === 'DSH.elementFunction') {
      return WRITE_ELEMENT_OPS.has(p?.operation);
    }
    return false;
  }
  function constructActionMeta(method, p = {}, guardContext = {}, extraMeta = null) {
    const targetMeta = guardContext?.targetMeta && typeof guardContext.targetMeta === 'object' ? guardContext.targetMeta : {};
    const callerMeta = guardContext?.actionMeta && typeof guardContext.actionMeta === 'object' ? guardContext.actionMeta : {};
    const extra = extraMeta && typeof extraMeta === 'object' ? extraMeta : {};
    let actionKind = callerMeta.actionKind || targetMeta.actionKind || '';
    if (!actionKind) {
      if (method === 'Input.insertText') actionKind = 'input';
      else if (method === 'Input.dispatchKeyEvent') actionKind = 'keypress';
      else if (method === 'Input.dispatchMouseEvent') actionKind = 'click';
      else if (method === 'DOM.focus') actionKind = 'focus';
      else if (method === 'DOM.setFileInputFiles') actionKind = 'file_upload';
      else if (method === 'Page.navigate' || method === 'Page.navigateToHistoryEntry' || method === 'Page.reload' || method === 'DSH.workflowNavigate') actionKind = 'navigate';
      else if (method === 'DSH.workflowSetValue') actionKind = 'set_value';
      else if (method === 'DSH.workflowClick') actionKind = 'click';
      else if (method === 'DSH.workflowKeypress') actionKind = 'keypress';
      else if (method === 'DSH.elementFunction') {
        if (p?.operation === 'setValue' || p?.operation === 'pastePlainText' || p?.operation === 'pasteHtml') actionKind = 'set_value';
        else if (p?.operation === 'selectAll' || p?.operation === 'prepareEditableSelection' || p?.operation === 'checkSelectionFence') actionKind = 'input';
        else if (p?.operation === 'blurElement') actionKind = 'focus';
        else actionKind = 'select';
      }
    }
    const origin = String(
      extra.origin ||
      guardContext?.origin ||
      callerMeta.origin ||
      targetMeta.origin ||
      p?.expectedOrigin ||
      p?.expectedCurrentOrigin ||
      '',
    );
    const meta = {
      ...targetMeta,
      ...callerMeta,
      ...extra,
      method,
      actionKind,
      ...(origin ? { origin } : {}),
    };
    if (method === 'Input.dispatchKeyEvent' || method === 'DSH.workflowKeypress') {
      if (typeof p?.key === 'string' && p.key) meta.key = p.key;
    }
    if ((method === 'Page.navigate' || method === 'DSH.workflowNavigate') && typeof p?.url === 'string' && p.url) {
      meta.destination = p.url;
    }
    if (method === 'DSH.elementFunction' && typeof p?.operation === 'string') {
      meta.operation = p.operation;
    }
    return meta;
  }
  function hasBuiltInHighRiskSignal(meta = {}) {
    const inputType = String(meta.inputType ?? meta.type ?? '').toLowerCase();
    const ac = String(meta.autocomplete ?? '').toLowerCase();
    return Boolean(
      meta.isPasswordField === true ||
      meta.isOtpField === true ||
      meta.isPaymentField === true ||
      meta.isCaptcha === true ||
      inputType === 'password' ||
      inputType === 'file' ||
      /(?:^|\s)(?:current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year|cc-name|webauthn)(?:\s|$)/i.test(ac),
    );
  }
  function evaluateRiskGuard(actionMeta, opts = {}) {
    const hasExplicitPolicy = Boolean(opts && typeof opts === 'object' && Object.hasOwn(opts, 'accessPolicy'));
    const policy = hasExplicitPolicy ? opts.accessPolicy : getAccessPolicy();
    if (!policy || typeof policy.classifyActionRisk !== 'function') {
      return {
        allowed: false,
        dispatch: 'not_sent',
        outcome: 'rejected',
        riskClass: 'A',
        category: 'policy_unavailable',
        forceHumanTakeover: true,
        requiresTicket: false,
        allowAutoReplay: false,
        reason: 'POLICY_UNAVAILABLE',
      };
    }
    const verdict = policy.classifyActionRisk(actionMeta ?? {});
    if (verdict.riskClass === 'A') {
      return {
        allowed: false,
        dispatch: 'not_sent',
        outcome: 'rejected',
        riskClass: 'A',
        category: verdict.category,
        forceHumanTakeover: true,
        requiresTicket: false,
        allowAutoReplay: false,
        reason: verdict.reason,
      };
    }
    if (verdict.riskClass === 'B') {
      const ticketId = typeof opts.ticketId === 'string' ? opts.ticketId : '';
      const factors = opts.factors;
      if (!ticketId || !factors || typeof policy.consumeConfirmationTicket !== 'function') {
        return {
          allowed: false,
          dispatch: 'not_sent',
          outcome: 'rejected',
          riskClass: 'B',
          category: verdict.category,
          forceHumanTakeover: false,
          requiresTicket: true,
          allowAutoReplay: false,
          reason: verdict.reason,
          ticketReason: 'missing_ticket',
        };
      }
      const consumed = policy.consumeConfirmationTicket(ticketId, factors);
      if (!consumed?.ok) {
        return {
          allowed: false,
          dispatch: 'not_sent',
          outcome: 'rejected',
          riskClass: 'B',
          category: verdict.category,
          forceHumanTakeover: false,
          requiresTicket: true,
          allowAutoReplay: false,
          reason: verdict.reason,
          ticketReason: consumed?.reason || 'invalid_ticket',
          mismatchFields: consumed?.mismatchFields ?? [],
        };
      }
      return {
        allowed: true,
        riskClass: 'B',
        category: verdict.category,
        ticketConsumed: true,
        ticketId,
        reason: verdict.reason,
      };
    }
    return {
      allowed: true,
      riskClass: 'safe',
      category: verdict.category,
      exempt: verdict.exempt === true,
      reason: verdict.reason,
    };
  }
  function enforceWriteRiskGuard(method, p, guardContext = {}, extraMeta = null) {
    const hasExplicitPolicy = Boolean(guardContext && typeof guardContext === 'object' && Object.hasOwn(guardContext, 'accessPolicy'));
    const resolvedPolicy = hasExplicitPolicy ? guardContext.accessPolicy : getAccessPolicy();
    const meta = constructActionMeta(method, p, guardContext, extraMeta);
    const isLegacyNoPolicyCompat =
      !hasExplicitPolicy &&
      !resolvedPolicy &&
      guardContext?.enforceRiskGuard !== true &&
      !guardContext?.actionMeta &&
      (
        guardContext?.legacyNoPolicyCompat === true ||
        (typeof chrome === 'undefined' && LEGACY_WORKFLOW_METHODS.has(method))
      );
    if (isLegacyNoPolicyCompat) {
      if (hasBuiltInHighRiskSignal(meta)) {
        throw makePolicyError('HIGH_RISK_CLASS_A', 'HIGH_RISK_CREDENTIAL_FIELD', {
          dispatch: 'not_sent',
          outcome: 'rejected',
          riskClass: 'A',
          forceHumanTakeover: true,
        });
      }
      return { allowed: true, riskClass: 'safe', reason: 'LEGACY_FIXTURE_COMPAT' };
    }
    const verdict = evaluateRiskGuard(meta, guardContext);
    if (!verdict.allowed) {
      const code = verdict.reason === 'POLICY_UNAVAILABLE'
        ? 'POLICY_UNAVAILABLE'
        : (verdict.riskClass === 'A' ? 'HIGH_RISK_CLASS_A' : 'HIGH_RISK_CLASS_B_TICKET_REQUIRED');
      throw makePolicyError(code, verdict.reason, verdict);
    }
    return verdict;
  }
  function operation(group, key) {
    if (typeof key !== 'string' || !Object.hasOwn(group, key)) deny();
    return group[key];
  }
  // The browser can detach its debugger before the extension gets a chance
  // to remove the cursor or restore the favicon. Keep both tied to a live lease.
  function updateWorkIndicator(status, point, meta) {
    if (window !== window.top) return;
    globalThis.__dshStatus?.(status, point, meta);
    if (status === 'capture' || status === 'captured') return;
    const previous = globalThis.__dshCursorLease;
    if (status === 'idle') { previous?.end(); return; }
    if (previous) { previous.renew(); return; }
    let timer, deadline;
    function end() {
      clearTimeout(timer);
      window.removeEventListener('pagehide', end);
      document.removeEventListener('visibilitychange', check);
      globalThis.__dshStatus?.('idle');
      delete globalThis.__dshCursorLease;
    }
    function check() { if (Date.now() >= deadline) end(); }
    function renew() {
      clearTimeout(timer);
      deadline = Date.now() + 6500;
      timer = setTimeout(end, 6500);
    }
    globalThis.__dshCursorLease = { renew, end };
    window.addEventListener('pagehide', end, { once: true });
    document.addEventListener('visibilitychange', check);
    renew();
  }
  function isContextNotFoundError(err) {
    const msg = String(err?.message ?? err ?? '');
    return /cannot find context|execution context (?:was )?destroyed|no execution context|invalid execution context|context with specified id|no frame for given id|frame with the given id was not found/i.test(msg);
  }
  async function pageCommand(method, p, send, onIndicator, getDocVersion, guardContext = {}) {
    const scripts = getScripts();
    if (!scripts) deny();
    // Executable text is selected exclusively from local scripts. Native messages supply plain data.
    if (method === 'DSH.expression') {
      exactKeys(p,['operation','contextId','awaitPromise','returnByValue']);
      if (p.contextId !== undefined && !Number.isInteger(p.contextId)) deny();
      if (READ_ONLY_GUARDED_OPS.has(p.operation)) assertGuardOriginPermitted(guardContext);
      const evalRes = await send('Runtime.evaluate',{expression:operation(scripts.expressions,p.operation),returnByValue:true,
        ...(p.contextId===undefined?{}:{contextId:p.contextId}),awaitPromise:QUIET_AWAIT_EXPRESSIONS.has(p.operation) || p.operation === 'webMcpProbe'});
      if (p.operation === 'outlinePageMeta') {
        const clean = sanitizeOutlinePageMetaResult(evalRes);
        if (evalRes?.result?.value && typeof evalRes.result.value === 'object' && Object.hasOwn(evalRes.result.value, 'ok') && typeof evalRes.result.value.ok === 'boolean') {
          clean.result.value.ok = evalRes.result.value.ok;
        }
        return clean;
      }
      if (Object.hasOwn(READ_ONLY_RESULT_SANITIZERS, p.operation)) {
        return READ_ONLY_RESULT_SANITIZERS[p.operation](evalRes);
      }
      return evalRes;
    }
    if (method === 'DSH.elementFunction') {
      exactKeys(p,['operation','objectId','arguments','returnByValue','awaitPromise']);
      const fn = operation(scripts.functions,p.operation);
      if (typeof p.objectId !== 'string' || !Array.isArray(p.arguments ?? [])) deny();
      const args = p.arguments ?? [];
      let callArgs = args;
      let pasteHtmlPreClean = null;
      if (p.operation === 'preActionProbe') {
        if (args.length > 3) deny();
        if (args.length >= 1) { exactKeys(args[0], ['value']); if (typeof args[0].value !== 'boolean') deny(); }
        if (args.length >= 2) { exactKeys(args[1], ['value']); if (typeof args[1].value !== 'string') deny(); }
        if (args.length >= 3) { exactKeys(args[2], ['value']); if (typeof args[2].value !== 'string') deny(); }
      } else if (p.operation === 'readSettledState') {
        if (args.length > 1) deny();
        if (args.length === 1) { exactKeys(args[0], ['value']); if (typeof args[0].value !== 'boolean') deny(); }
      } else if (p.operation === 'scrollElementToSafeCenter') {
        if (args.length > 1) deny();
        if (args.length === 1) {
          exactKeys(args[0], ['value']);
          if (typeof args[0].value !== 'number' || !Number.isFinite(args[0].value) || args[0].value < 0) deny();
        }
      } else if (p.operation === 'pasteHtml') {
        assertGuardOriginPermitted(guardContext);
        if (args.length < 1 || args.length > 2) deny();
        exactKeys(args[0], ['value']);
        if (typeof args[0].value !== 'string' || args[0].value.length > 65536) deny();
        let plainArg = '';
        if (args.length === 2) {
          exactKeys(args[1], ['value']);
          if (typeof args[1].value !== 'string' || args[1].value.length > 65536) deny();
          plainArg = args[1].value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
        }
        if (typeof scripts.sanitizePasteHtml !== 'function') deny();
        pasteHtmlPreClean = scripts.sanitizePasteHtml(args[0].value);
        callArgs = [
          { value: pasteHtmlPreClean.html },
          { value: plainArg || pasteHtmlPreClean.plainText },
        ];
      } else if (p.operation === 'selectDatePickerCell') {
        assertGuardOriginPermitted(guardContext);
        if (args.length !== 1) deny();
        exactKeys(args[0], ['value']);
        if (typeof args[0].value !== 'string' || !args[0].value.trim() || args[0].value.length > 64 || /[\x00-\x1f\x7f]/.test(args[0].value)) deny();
      } else if (READ_ONLY_GUARDED_OPS.has(p.operation)) {
        assertGuardOriginPermitted(guardContext);
        if (args.length !== 0) deny();
      } else {
        const ref = p.operation === 'onTarget';
        const text = ['selectOption', 'selectComboboxOption', 'accepts', 'setValue', 'pastePlainText'].includes(p.operation);
        if ((p.operation === 'selectOption' || p.operation === 'selectComboboxOption') && args.length === 2) {
          exactKeys(args[1], ['value']);
          if (!['auto', 'label', 'value'].includes(args[1].value)) deny();
        } else if (args.length !== (ref || text ? 1 : 0)) deny();
        if (args.length) {
          const field = ref ? 'objectId' : 'value';
          exactKeys(args[0], [field]);
          if (typeof args[0][field] !== 'string') deny();
        }
      }
      if (WRITE_ELEMENT_OPS.has(p.operation) || guardContext?.actionMeta) {
        enforceWriteRiskGuard(method, p, guardContext);
      }
      // Mandatory focus + Class-A credential guard on extension 0.2.0 write operations.
      if (VERIFY_FOCUS_WRITE_OPS.has(p.operation) && typeof scripts.functions.verifyFocusTarget === 'string') {
        const focusCheck = await send('Runtime.callFunctionOn', {
          objectId: p.objectId,
          functionDeclaration: scripts.functions.verifyFocusTarget,
          arguments: [],
          returnByValue: true
        });
        const focusVal = focusCheck?.result?.value;
        if (focusCheck?.exceptionDetails) {
          throw makePolicyError('BROWSER_FOCUS_MISMATCH', 'focus_mismatch', { dispatch: 'not_sent', outcome: 'rejected' });
        }
        if (focusVal && typeof focusVal === 'object' && focusVal.sensitive === true) {
          enforceWriteRiskGuard(method, p, guardContext, {
            inputType: focusVal.inputType,
            isPasswordField: true,
            ...(focusVal.isOtpField ? { isOtpField: true } : {}),
            ...(focusVal.isPaymentField ? { isPaymentField: true } : {}),
          });
          throw makePolicyError('HIGH_RISK_CLASS_A', 'HIGH_RISK_CREDENTIAL_FIELD', { dispatch: 'not_sent', outcome: 'rejected', riskClass: 'A', forceHumanTakeover: true });
        }
        if (focusVal !== true && focusVal?.ok !== true) {
          const reason = typeof focusVal?.reason === 'string' && focusVal.reason ? focusVal.reason : 'focus_mismatch';
          const directNonTextValue = p.operation === 'setValue' &&
            reason === 'focus_mismatch' &&
            ['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range'].includes(focusVal?.inputType);
          if (!directNonTextValue) {
            throw makePolicyError('BROWSER_FOCUS_MISMATCH', reason, { dispatch: 'not_sent', outcome: 'rejected', reason });
          }
        }
        if (focusVal && typeof focusVal === 'object' && focusVal.inputType) {
          enforceWriteRiskGuard(method, p, guardContext, { inputType: focusVal.inputType });
        }
      }
      const callRes = await send('Runtime.callFunctionOn',{objectId:p.objectId,functionDeclaration:fn,arguments:callArgs,awaitPromise:true,
        returnByValue:!['labelControl','selectParent'].includes(p.operation)});
      if (pasteHtmlPreClean && callRes?.result?.value && typeof callRes.result.value === 'object') {
        callRes.result.value = {
          ...callRes.result.value,
          sanitizedHtml: pasteHtmlPreClean.html,
          strippedTags: (Number(callRes.result.value.strippedTags) || 0) + pasteHtmlPreClean.strippedTags,
          strippedAttrs: (Number(callRes.result.value.strippedAttrs) || 0) + pasteHtmlPreClean.strippedAttrs,
          truncated: Boolean(callRes.result.value.truncated || pasteHtmlPreClean.truncated),
        };
      }
      if (Object.hasOwn(READ_ONLY_RESULT_SANITIZERS, p.operation)) {
        return READ_ONLY_RESULT_SANITIZERS[p.operation](callRes);
      }
      return callRes;
    }
    if (method === 'DSH.containsText') {
      exactKeys(p,['contextId','query']); if(!Number.isInteger(p.contextId)||typeof p.query!=='string') deny();
      return send('Runtime.callFunctionOn',{executionContextId:p.contextId,functionDeclaration:scripts.containsText,arguments:[{value:p.query}],returnByValue:true});
    }
    if (method === 'DSH.indicator') {
      exactKeys(p,['frameId','status','point']); if(typeof p.frameId!=='string'||!['working','idle','capture','captured'].includes(p.status)) deny();
      if(p.point!=null){exactKeys(p.point,['x','y','click']);if(!Number.isFinite(p.point.x)||!Number.isFinite(p.point.y)||(p.point.click!==undefined&&typeof p.point.click!=='boolean')) deny();}
      const wc = guardContext?.worldCache ?? null;
      let allowCached = Boolean(wc);
      for (let attempt = 0; attempt < 2; attempt++) {
        let usedCached = false;
        const attemptDocVersion = typeof wc?.getDocVersion === 'function'
          ? wc.getDocVersion()
          : (typeof getDocVersion === 'function' ? getDocVersion() : undefined);
        try {
          const snap = allowCached && wc ? wc.get() : null;
          const frameVerified = Boolean(
            snap && snap.mainFrameId === p.frameId && snap.mainFrameUrl && urls(snap.mainFrameUrl, true)
          );
          if (frameVerified) {
            usedCached = true;
          } else {
            const { frameTree } = await send('Page.getFrameTree', {});
            const liveId = frameTree?.frame?.id || '';
            const liveUrl = frameTree?.frame?.url || '';
            if (wc && liveId) wc.setMainFrame(liveId, liveUrl, attemptDocVersion);
            if (p.frameId !== liveId || !urls(liveUrl, true)) deny();
          }
          let executionContextId = (allowCached && snap && Number.isInteger(snap.indicatorContextId) && snap.mainFrameId === p.frameId)
            ? snap.indicatorContextId
            : null;
          const bootstrapped = Boolean(executionContextId !== null && snap?.indicatorBootstrapped === true);
          if (executionContextId === null) {
            const created = await send('Page.createIsolatedWorld', { frameId: p.frameId, worldName: 'DSH browser status' });
            executionContextId = created?.executionContextId;
            wc?.setIndicatorContext(executionContextId, false, attemptDocVersion);
          } else {
            usedCached = true;
          }
          if (!bootstrapped) {
            await send('Runtime.evaluate', { expression: scripts.INDICATOR_SCRIPT, contextId: executionContextId });
            wc?.setIndicatorContext(executionContextId, true, attemptDocVersion);
          }
          onIndicator?.(executionContextId, p.status);
          const indicatorMeta = sanitizeIndicatorMeta(guardContext?.indicatorMeta ?? guardContext?.sessionIdentity);
          const callArgs = [{ value: p.status }, { value: p.point ?? null }];
          if (indicatorMeta) callArgs.push({ value: indicatorMeta });
          return await send('Runtime.callFunctionOn', {
            executionContextId,
            functionDeclaration: updateWorkIndicator.toString(),
            arguments: callArgs,
            returnByValue: true,
          });
        } catch (err) {
          if (attempt === 0 && usedCached && wc && isContextNotFoundError(err)) {
            wc.invalidate({ keepMainFrame: false });
            allowCached = false;
            continue;
          }
          throw err;
        }
      }
    }
    if (method === 'DSH.scrollPage') {
      exactKeys(p,['x','y']); if(!Number.isFinite(p.x)||!Number.isFinite(p.y)) deny();
      const wc = guardContext?.worldCache ?? null;
      let allowCached = Boolean(wc);
      for (let attempt = 0; attempt < 2; attempt++) {
        let usedCached = false;
        const attemptDocVersion = typeof wc?.getDocVersion === 'function'
          ? wc.getDocVersion()
          : (typeof getDocVersion === 'function' ? getDocVersion() : undefined);
        try {
          const snap = allowCached && wc ? wc.get() : null;
          let executionContextId = (allowCached && snap && Number.isInteger(snap.readWorldContextId))
            ? snap.readWorldContextId
            : null;
          if (executionContextId !== null) {
            usedCached = true;
          } else {
            let mainFrameId = (allowCached && snap && snap.mainFrameId) ? snap.mainFrameId : '';
            if (mainFrameId) {
              usedCached = true;
            } else {
              const { frameTree } = await send('Page.getFrameTree', {});
              mainFrameId = frameTree?.frame?.id || '';
              if (wc && mainFrameId) wc.setMainFrame(mainFrameId, frameTree?.frame?.url || '', attemptDocVersion);
            }
            const created = await send('Page.createIsolatedWorld', { frameId: mainFrameId, worldName: 'wcu-frame-read' });
            executionContextId = created?.executionContextId;
            wc?.setReadWorldContext(executionContextId, attemptDocVersion);
          }
          return await send('Runtime.callFunctionOn', {
            executionContextId,
            functionDeclaration: "function (x, y) { scrollBy({left:x,top:y,behavior:'instant'}); }",
            arguments: [{ value: p.x }, { value: p.y }],
            returnByValue: true,
          });
        } catch (err) {
          if (attempt === 0 && usedCached && wc && isContextNotFoundError(err)) {
            wc.invalidate({ keepMainFrame: false });
            allowCached = false;
            continue;
          }
          throw err;
        }
      }
    }
    const READ_ONLY_PAGE_COMMANDS = {
      'DSH.outlinePageMeta': { exprKey: 'outlinePageMeta', sanitizer: sanitizeOutlinePageMetaResult, awaitPromise: false },
      'DSH.structuredExcerpt': { exprKey: 'structuredExcerpt', sanitizer: sanitizeStructuredExcerptResult, awaitPromise: false },
      'DSH.extractStructuredExcerpt': { exprKey: 'extractStructuredExcerpt', sanitizer: sanitizeStructuredExcerptResult, awaitPromise: false },
      'DSH.inspectFormValidation': { exprKey: 'inspectFormValidation', sanitizer: sanitizeFormValidationResult, awaitPromise: false },
      'DSH.inspectBlockingOverlay': { exprKey: 'inspectBlockingOverlay', sanitizer: sanitizeBlockingOverlayResult, awaitPromise: false },
      'DSH.probeBlockingOverlay': { exprKey: 'probeBlockingOverlay', sanitizer: sanitizeBlockingOverlayResult, awaitPromise: false },
      'DSH.probeAutofillMask': { exprKey: 'probeAutofillMask', sanitizer: sanitizeAutofillMaskResult, awaitPromise: false },
      'DSH.webMcpProbe': { exprKey: 'webMcpProbe', sanitizer: sanitizeWebMcpProbeResult, awaitPromise: true },
    };
    if (Object.hasOwn(READ_ONLY_PAGE_COMMANDS, method)) {
      const spec = READ_ONLY_PAGE_COMMANDS[method];
      exactKeys(p, ['contextId']);
      if (p.contextId !== undefined && (!Number.isInteger(p.contextId) || p.contextId <= 0)) deny();
      const expr = operation(scripts.expressions, spec.exprKey);
      const wc = guardContext?.worldCache ?? null;
      if (p.contextId !== undefined) {
        if (!wc || typeof wc.get !== 'function') deny();
        const liveDocVersion = typeof wc.getDocVersion === 'function'
          ? wc.getDocVersion()
          : (typeof getDocVersion === 'function' ? getDocVersion() : undefined);
        const snap = wc.get();
        const docVersionMatches = Boolean(
          snap &&
          Number.isInteger(snap.docVersion) &&
          Number.isInteger(liveDocVersion) &&
          snap.docVersion === liveDocVersion
        );
        const framePermitted = Boolean(
          snap &&
          typeof snap.mainFrameId === 'string' &&
          snap.mainFrameId &&
          typeof snap.mainFrameUrl === 'string' &&
          permittedFrame(snap.mainFrameUrl)
        );
        const contextVerified = Boolean(
          docVersionMatches &&
          framePermitted &&
          Number.isInteger(snap.readWorldContextId) &&
          snap.readWorldContextId === p.contextId
        );
        if (!contextVerified) deny();
        try {
          const evalRes = await send('Runtime.evaluate', {
            expression: expr,
            contextId: p.contextId,
            returnByValue: true,
            awaitPromise: spec.awaitPromise,
          });
          return spec.sanitizer(evalRes);
        } catch (err) {
          if (isContextNotFoundError(err)) wc.invalidate?.({ keepMainFrame: false });
          throw err;
        }
      }
      let allowCached = Boolean(wc);
      for (let attempt = 0; attempt < 2; attempt++) {
        let usedCached = false;
        const attemptDocVersion = typeof wc?.getDocVersion === 'function'
          ? wc.getDocVersion()
          : (typeof getDocVersion === 'function' ? getDocVersion() : undefined);
        try {
          const snap = allowCached && wc ? wc.get() : null;
          const cachedDocMatches = Boolean(snap && (attemptDocVersion === undefined || snap.docVersion === attemptDocVersion));
          const cachedFrameAllowed = Boolean(cachedDocMatches && snap.mainFrameUrl && permittedFrame(snap.mainFrameUrl));
          let executionContextId = (allowCached && cachedFrameAllowed && Number.isInteger(snap.readWorldContextId))
            ? snap.readWorldContextId
            : null;
          if (executionContextId !== null) {
            usedCached = true;
          } else {
            let mainFrameId = (allowCached && cachedFrameAllowed && snap.mainFrameId) ? snap.mainFrameId : '';
            let mainFrameUrl = (allowCached && cachedFrameAllowed && snap.mainFrameUrl) ? snap.mainFrameUrl : '';
            if (mainFrameId && mainFrameUrl) {
              usedCached = true;
            } else {
              const { frameTree } = await send('Page.getFrameTree', {});
              mainFrameId = frameTree?.frame?.id || '';
              mainFrameUrl = frameTree?.frame?.url || '';
              if (!mainFrameId || !permittedFrame(mainFrameUrl)) deny();
              wc?.setMainFrame(mainFrameId, mainFrameUrl, attemptDocVersion);
            }
            const created = await send('Page.createIsolatedWorld', { frameId: mainFrameId, worldName: 'wcu-frame-read' });
            executionContextId = created?.executionContextId;
            wc?.setReadWorldContext(executionContextId, attemptDocVersion);
          }
          const evalRes = await send('Runtime.evaluate', {
            expression: expr,
            contextId: executionContextId,
            returnByValue: true,
            awaitPromise: spec.awaitPromise,
          });
          return spec.sanitizer(evalRes);
        } catch (err) {
          if (attempt === 0 && usedCached && wc && isContextNotFoundError(err)) {
            wc.invalidate({ keepMainFrame: false });
            allowCached = false;
            continue;
          }
          throw err;
        }
      }
    }
    if (method === 'DSH.workflowResolveSelector') {
      exactKeys(p, ['selector']);
      if (typeof p.selector !== 'string' || !p.selector.trim() || p.selector.length > 300 || /[\x00-\x1f\x7f]/.test(p.selector)) deny();
      const docVersionBefore = typeof getDocVersion === 'function' ? getDocVersion() : undefined;
      const { frameTree } = await send('Page.getFrameTree', {});
      if (!permittedFrame(frameTree?.frame?.url)) deny();
      const { executionContextId } = await send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'wcu-frame-read' });
      const countRes = await send('Runtime.callFunctionOn', {
        executionContextId,
        functionDeclaration: scripts.workflowResolveCount,
        arguments: [{ value: p.selector }],
        returnByValue: true
      });
      const count = Number(countRes?.result?.value ?? 0);
      const docVersionAfter = typeof getDocVersion === 'function' ? getDocVersion() : undefined;
      if (docVersionBefore !== undefined && docVersionAfter !== docVersionBefore) {
        return { status: 'missing', documentChanged: true, documentVersion: docVersionAfter };
      }
      if (count <= 0) return { status: 'missing', ...(docVersionAfter !== undefined ? { documentVersion: docVersionAfter } : {}) };
      if (count > 1) return { status: 'ambiguous', count, ...(docVersionAfter !== undefined ? { documentVersion: docVersionAfter } : {}) };
      let objectId = '';
      try {
        const nodeRes = await send('Runtime.callFunctionOn', {
          executionContextId,
          functionDeclaration: scripts.workflowResolveNode,
          arguments: [{ value: p.selector }],
          returnByValue: false
        });
        objectId = nodeRes?.result?.objectId || '';
        if (!objectId) return { status: 'missing', ...(docVersionAfter !== undefined ? { documentVersion: docVersionAfter } : {}) };
        const described = await send('DOM.describeNode', { objectId, depth: 0 });
        const backendNodeId = described?.node?.backendNodeId;
        const finalDocVersion = typeof getDocVersion === 'function' ? getDocVersion() : undefined;
        if (docVersionBefore !== undefined && finalDocVersion !== docVersionBefore) {
          return { status: 'missing', documentChanged: true, documentVersion: finalDocVersion };
        }
        return backendNodeId
          ? { status: 'found', backendNodeId, ...(finalDocVersion !== undefined ? { documentVersion: finalDocVersion } : {}) }
          : { status: 'missing', ...(finalDocVersion !== undefined ? { documentVersion: finalDocVersion } : {}) };
      } finally {
        if (objectId) await send('Runtime.releaseObject', { objectId }).catch(() => {});
      }
    }
    if (method === 'DSH.workflowInspectInput') {
      exactKeys(p, ['backendNodeId', 'expectedDocVersion']);
      if (!Number.isInteger(p.backendNodeId) || p.backendNodeId <= 0) deny();
      if (p.expectedDocVersion !== undefined && !Number.isInteger(p.expectedDocVersion)) deny();
      const docBefore = typeof getDocVersion === 'function' ? getDocVersion() : undefined;
      if (p.expectedDocVersion !== undefined && docBefore !== undefined && docBefore !== p.expectedDocVersion) {
        return { sensitive: true, reason: 'document_changed', documentVersion: docBefore };
      }
      let objectId = '';
      try {
        const described = await send('DOM.describeNode', { backendNodeId: p.backendNodeId, depth: 0 });
        const attrs = attributes(described?.node ?? {});
        for (let i = 0; i + 1 < attrs.length; i += 2) {
          if ((attrs[i] === 'type' && /^password$/i.test(attrs[i + 1])) ||
              (attrs[i] === 'autocomplete' && /(?:^|\s)(?:current-password|new-password|one-time-code|cc-number|cc-csc)(?:\s|$)/i.test(attrs[i + 1]))) {
            return { sensitive: true, reason: 'live_sensitive_field', ...(docBefore !== undefined ? { documentVersion: docBefore } : {}) };
          }
        }
        const resolved = await send('DOM.resolveNode', { backendNodeId: p.backendNodeId });
        objectId = resolved?.object?.objectId || '';
        if (!objectId) return { sensitive: true, reason: 'unverified_input', ...(docBefore !== undefined ? { documentVersion: docBefore } : {}) };
        const res = await send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: scripts.workflowInspectInput,
          arguments: [],
          returnByValue: true
        });
        const docAfter = typeof getDocVersion === 'function' ? getDocVersion() : undefined;
        if (docBefore !== undefined && docAfter !== docBefore) {
          return { sensitive: true, reason: 'document_changed', documentVersion: docAfter };
        }
        const val = res?.result?.value;
        if (!val || typeof val.sensitive !== 'boolean') {
          return { sensitive: true, reason: 'unverified_input', ...(docAfter !== undefined ? { documentVersion: docAfter } : {}) };
        }
        return {
          sensitive: val.sensitive,
          ...(val.sensitive ? { reason: typeof val.reason === 'string' ? val.reason : 'live_sensitive_field' } : {}),
          ...(docAfter !== undefined ? { documentVersion: docAfter } : {})
        };
      } catch {
        return { sensitive: true, reason: 'unverified_input', ...(docBefore !== undefined ? { documentVersion: docBefore } : {}) };
      } finally {
        if (objectId) await send('Runtime.releaseObject', { objectId }).catch(() => {});
      }
    }
    if (method === 'DSH.workflowInspectClick') {
      exactKeys(p, ['backendNodeId', 'expectedDocVersion']);
      if (!Number.isInteger(p.backendNodeId) || p.backendNodeId <= 0) deny();
      if (p.expectedDocVersion !== undefined && !Number.isInteger(p.expectedDocVersion)) deny();
      const docBefore = typeof getDocVersion === 'function' ? getDocVersion() : undefined;
      if (p.expectedDocVersion !== undefined && docBefore !== undefined && docBefore !== p.expectedDocVersion) {
        return { risky: true, reason: 'document_changed', documentVersion: docBefore };
      }
      let objectId = '';
      try {
        const resolved = await send('DOM.resolveNode', { backendNodeId: p.backendNodeId });
        objectId = resolved?.object?.objectId || '';
        if (!objectId) return { risky: true, reason: 'unverified_click_target', ...(docBefore !== undefined ? { documentVersion: docBefore } : {}) };
        const res = await send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: scripts.workflowInspectClick,
          arguments: [],
          returnByValue: true
        });
        const docAfter = typeof getDocVersion === 'function' ? getDocVersion() : undefined;
        if (docBefore !== undefined && docAfter !== docBefore) {
          return { risky: true, reason: 'document_changed', documentVersion: docAfter };
        }
        const val = res?.result?.value;
        if (!val || typeof val.risky !== 'boolean') {
          return { risky: true, reason: 'unverified_click_target', ...(docAfter !== undefined ? { documentVersion: docAfter } : {}) };
        }
        return {
          risky: val.risky,
          ...(val.risky ? { reason: typeof val.reason === 'string' ? val.reason : 'unverified_click_target' } : {}),
          ...(docAfter !== undefined ? { documentVersion: docAfter } : {})
        };
      } catch {
        return { risky: true, reason: 'unverified_click_target', ...(docBefore !== undefined ? { documentVersion: docBefore } : {}) };
      } finally {
        if (objectId) await send('Runtime.releaseObject', { objectId }).catch(() => {});
      }
    }
    if (method === 'DSH.workflowTabState') {
      exactKeys(p, []);
      const { frameTree } = await send('Page.getFrameTree', {});
      const rawUrl = frameTree?.frame?.url || '';
      if (!permittedFrame(rawUrl)) deny();
      let origin = '';
      try { const u = new URL(rawUrl); if (u.protocol === 'http:' || u.protocol === 'https:') origin = u.origin; } catch {}
      const docVersion = typeof getDocVersion === 'function' ? getDocVersion() : undefined;
      return { url: rawUrl, origin, ...(docVersion !== undefined ? { documentVersion: docVersion } : {}) };
    }
    if (method === 'DSH.workflowNavigate') {
      exactKeys(p, ['expectedDocVersion', 'expectedCurrentOrigin', 'expectedTargetOrigin', 'url']);
      if (!Number.isInteger(p.expectedDocVersion) || typeof p.expectedCurrentOrigin !== 'string' || !p.expectedCurrentOrigin) deny();
      if (typeof p.expectedTargetOrigin !== 'string' || !p.expectedTargetOrigin || typeof p.url !== 'string' || !urls(p.url, false)) deny();
      let targetOrigin = '';
      try { const u = new URL(p.url); if (u.protocol === 'http:' || u.protocol === 'https:') targetOrigin = u.origin; } catch {}
      if (!targetOrigin || targetOrigin !== p.expectedTargetOrigin) deny();
      enforceWriteRiskGuard(method, p, guardContext);
      const docBefore = typeof getDocVersion === 'function' ? getDocVersion() : undefined;
      if (docBefore !== p.expectedDocVersion) return { ok: false, reason: 'document_changed', documentVersion: docBefore };
      const { frameTree } = await send('Page.getFrameTree', {});
      const rawUrl = frameTree?.frame?.url || '';
      if (!permittedFrame(rawUrl)) return { ok: false, reason: 'origin_mismatch', documentVersion: docBefore };
      let liveOrigin = '';
      try { const u = new URL(rawUrl); if (u.protocol === 'http:' || u.protocol === 'https:') liveOrigin = u.origin; } catch {}
      if (liveOrigin !== p.expectedCurrentOrigin) return { ok: false, reason: 'origin_mismatch', documentVersion: docBefore };
      const docPreNav = typeof getDocVersion === 'function' ? getDocVersion() : undefined;
      if (docPreNav !== p.expectedDocVersion) return { ok: false, reason: 'document_changed', documentVersion: docPreNav };
      const navRes = await send('Page.navigate', { url: p.url });
      if (navRes?.isDownload === true) {
        return { ok: false, reason: 'unexpected_download', documentVersion: typeof getDocVersion === 'function' ? getDocVersion() : undefined };
      }
      if (navRes?.errorText) {
        return { ok: false, reason: 'navigation_failed', documentVersion: typeof getDocVersion === 'function' ? getDocVersion() : undefined };
      }
      return {
        ok: true,
        ...(typeof navRes?.loaderId === 'string' && navRes.loaderId ? { loaderId: navRes.loaderId } : {}),
        documentVersion: typeof getDocVersion === 'function' ? getDocVersion() : undefined
      };
    }
    if (method === 'DSH.workflowClick') {
      exactKeys(p, ['backendNodeId', 'expectedDocVersion', 'expectedOrigin', 'clickCount', 'allowRisky', 'confirmationTicket', 'ticketFactors']);
      if (!Number.isInteger(p.backendNodeId) || p.backendNodeId <= 0) deny();
      if (!Number.isInteger(p.expectedDocVersion) || typeof p.expectedOrigin !== 'string' || !p.expectedOrigin) deny();
      const clickCount = p.clickCount === undefined ? 1 : p.clickCount;
      if (clickCount !== 1 && clickCount !== 2) deny();
      if (p.allowRisky !== undefined && typeof p.allowRisky !== 'boolean') deny();
      if (p.confirmationTicket !== undefined && typeof p.confirmationTicket !== 'string') deny();
      if (p.ticketFactors !== undefined && (!p.ticketFactors || typeof p.ticketFactors !== 'object' || Array.isArray(p.ticketFactors))) deny();
      enforceWriteRiskGuard(method, p, {
        ...guardContext,
        ...(p.confirmationTicket ? { ticketId: p.confirmationTicket } : {}),
        ...(p.ticketFactors ? { factors: p.ticketFactors } : {}),
      });
      let allowRisky = p.allowRisky === true;
      let ticketVerified = false;
      const tryConsumeClassBTicket = reason => {
        if (ticketVerified) return true;
        if (!p.confirmationTicket || !p.ticketFactors) return false;
        const factorKind = typeof p.ticketFactors.actionKind === 'string' && p.ticketFactors.actionKind.trim()
          ? p.ticketFactors.actionKind.trim()
          : (reason === 'submit_button' ? 'form_submit' : 'click');
        const guard = evaluateRiskGuard(
          {
            actionKind: factorKind,
            buttonType: reason === 'submit_button' ? 'submit' : undefined,
            name: reason || 'risky_click',
            destination: p.ticketFactors.destination,
            origin: p.expectedOrigin,
          },
          { accessPolicy: guardContext?.accessPolicy, ticketId: p.confirmationTicket, factors: p.ticketFactors }
        );
        if (guard.allowed) {
          ticketVerified = true;
          allowRisky = true;
          return true;
        }
        return false;
      };
      const docNowOf = () => (typeof getDocVersion === 'function' ? getDocVersion() : undefined);
      const checkOriginAndDoc = async () => {
        const docNow = docNowOf();
        if (docNow !== p.expectedDocVersion) return { ok: false, reason: 'document_changed', documentVersion: docNow };
        const { frameTree } = await send('Page.getFrameTree', {});
        const mainFrameId = frameTree?.frame?.id || '';
        const rawUrl = frameTree?.frame?.url || '';
        if (!mainFrameId || !permittedFrame(rawUrl)) return { ok: false, reason: 'origin_mismatch', documentVersion: docNow };
        let liveOrigin = '';
        try { const u = new URL(rawUrl); if (u.protocol === 'http:' || u.protocol === 'https:') liveOrigin = u.origin; } catch {}
        if (liveOrigin !== p.expectedOrigin) return { ok: false, reason: 'origin_mismatch', documentVersion: docNow };
        const docAfter = docNowOf();
        if (docAfter !== p.expectedDocVersion) return { ok: false, reason: 'document_changed', documentVersion: docAfter };
        return { ok: true, mainFrameId, documentVersion: docAfter };
      };
      const verifyClickTarget = async () => {
        const pre = await checkOriginAndDoc();
        if (!pre.ok) return pre;
        let targetObj = '';
        let hitObj = '';
        try {
          const described = await send('DOM.describeNode', { backendNodeId: p.backendNodeId, depth: 0 });
          const node = described?.node;
          if (!node) return { ok: false, reason: 'target_missing', documentVersion: docNowOf() };
          if (node.frameId && node.frameId !== pre.mainFrameId) return { ok: false, reason: 'frame_mismatch', documentVersion: docNowOf() };
          const resolved = await send('DOM.resolveNode', { backendNodeId: p.backendNodeId });
          targetObj = resolved?.object?.objectId || '';
          if (!targetObj) return { ok: false, reason: 'target_missing', documentVersion: docNowOf() };
          const connRes = await send('Runtime.callFunctionOn', {
            objectId: targetObj,
            functionDeclaration: scripts.functions.isConnected,
            arguments: [],
            returnByValue: true
          });
          if (connRes?.exceptionDetails || connRes?.result?.value !== true) {
            return { ok: false, reason: 'target_missing', documentVersion: docNowOf() };
          }
          const disRes = await send('Runtime.callFunctionOn', {
            objectId: targetObj,
            functionDeclaration: scripts.functions.disabled,
            arguments: [],
            returnByValue: true
          });
          if (disRes?.exceptionDetails || disRes?.result?.value === true) {
            return { ok: false, reason: 'target_disabled', documentVersion: docNowOf() };
          }
          if (!allowRisky) {
            const riskRes = await send('Runtime.callFunctionOn', {
              objectId: targetObj,
              functionDeclaration: scripts.workflowInspectClick,
              arguments: [],
              returnByValue: true
            });
            const riskVal = riskRes?.result?.value;
            if (riskRes?.exceptionDetails || !riskVal || riskVal.risky !== false) {
              if (!tryConsumeClassBTicket(riskVal?.reason)) {
                return { ok: false, reason: 'unapproved_risky_click', dispatch: 'not_sent', documentVersion: docNowOf() };
              }
            }
          }
          const metrics = await send('Page.getLayoutMetrics', {});
          const viewport = metrics?.cssLayoutViewport ?? metrics?.layoutViewport;
          const clientWidth = viewport?.clientWidth;
          const clientHeight = viewport?.clientHeight;
          const pageX = Number.isFinite(viewport?.pageX) ? viewport.pageX : 0;
          const pageY = Number.isFinite(viewport?.pageY) ? viewport.pageY : 0;
          if (!Number.isFinite(clientWidth) || !Number.isFinite(clientHeight) || clientWidth <= 0 || clientHeight <= 0) {
            return { ok: false, reason: 'target_not_visible', documentVersion: docNowOf() };
          }
          const quadsRes = await send('DOM.getContentQuads', { backendNodeId: p.backendNodeId });
          const quads = Array.isArray(quadsRes?.quads) ? quadsRes.quads : [];
          let point = null;
          for (const quad of quads) {
            point = visibleQuadPoint(quad, clientWidth, clientHeight);
            if (point) break;
          }
          if (!point) return { ok: false, reason: 'target_not_visible', documentVersion: docNowOf() };
          const hit = await send('DOM.getNodeForLocation', {
            x: Math.round(point.x + pageX),
            y: Math.round(point.y + pageY),
            includeUserAgentShadowDOM: false,
            ignorePointerEventsNone: false
          });
          if (!Number.isInteger(hit?.backendNodeId) || hit.backendNodeId <= 0) {
            return { ok: false, reason: 'hit_test_failed', documentVersion: docNowOf() };
          }
          if (hit.frameId && hit.frameId !== pre.mainFrameId) {
            return { ok: false, reason: 'frame_mismatch', documentVersion: docNowOf() };
          }
          if (hit.backendNodeId !== p.backendNodeId) {
            const hitDesc = await send('DOM.describeNode', { backendNodeId: hit.backendNodeId, depth: 0 });
            if (hitDesc?.node?.frameId && hitDesc.node.frameId !== pre.mainFrameId) {
              return { ok: false, reason: 'frame_mismatch', documentVersion: docNowOf() };
            }
            const hitResolved = await send('DOM.resolveNode', { backendNodeId: hit.backendNodeId });
            hitObj = hitResolved?.object?.objectId || '';
            if (!hitObj) return { ok: false, reason: 'hit_test_failed', documentVersion: docNowOf() };
            const onTargetRes = await send('Runtime.callFunctionOn', {
              objectId: targetObj,
              functionDeclaration: scripts.functions.onTarget,
              arguments: [{ objectId: hitObj }],
              returnByValue: true
            });
            if (onTargetRes?.exceptionDetails || onTargetRes?.result?.value !== true) {
              return { ok: false, reason: 'target_covered', documentVersion: docNowOf() };
            }
            if (!allowRisky) {
              const hitRiskRes = await send('Runtime.callFunctionOn', {
                objectId: hitObj,
                functionDeclaration: scripts.workflowInspectClick,
                arguments: [],
                returnByValue: true
              });
              const hitRiskVal = hitRiskRes?.result?.value;
              if (hitRiskRes?.exceptionDetails || !hitRiskVal || hitRiskVal.risky !== false) {
                return { ok: false, reason: 'unapproved_risky_click', documentVersion: docNowOf() };
              }
            }
          }
          const post = await checkOriginAndDoc();
          if (!post.ok) return post;
          return { ok: true, point, documentVersion: post.documentVersion };
        } catch {
          return { ok: false, reason: 'hit_test_failed', documentVersion: docNowOf() };
        } finally {
          if (hitObj) await send('Runtime.releaseObject', { objectId: hitObj }).catch(() => {});
          if (targetObj) await send('Runtime.releaseObject', { objectId: targetObj }).catch(() => {});
        }
      };
      const pre = await checkOriginAndDoc();
      if (!pre.ok) return pre;
      await send('DOM.scrollIntoViewIfNeeded', { backendNodeId: p.backendNodeId }).catch(() => {});
      const initialCheck = await verifyClickTarget();
      if (!initialCheck.ok) return initialCheck;
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: initialCheck.point.x, y: initialCheck.point.y, button: 'none', buttons: 0 });
      for (let c = 1; c <= clickCount; c++) {
        const verified = await verifyClickTarget();
        if (!verified.ok) return verified;
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: verified.point.x, y: verified.point.y, button: 'left', buttons: 1, clickCount: c });
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: verified.point.x, y: verified.point.y, button: 'left', buttons: 0, clickCount: c });
      }
      return { ok: true, documentVersion: docNowOf() };
    }
    if (method === 'DSH.workflowSetValue') {
      exactKeys(p, ['backendNodeId', 'expectedDocVersion', 'expectedOrigin', 'value']);
      if (!Number.isInteger(p.backendNodeId) || p.backendNodeId <= 0) deny();
      if (!Number.isInteger(p.expectedDocVersion) || typeof p.expectedOrigin !== 'string' || !p.expectedOrigin || typeof p.value !== 'string') deny();
      enforceWriteRiskGuard(method, p, guardContext);
      const docNowOf = () => (typeof getDocVersion === 'function' ? getDocVersion() : undefined);
      const docBefore = docNowOf();
      if (docBefore !== p.expectedDocVersion) return { ok: false, reason: 'document_changed', documentVersion: docBefore };
      const { frameTree } = await send('Page.getFrameTree', {});
      const mainFrameId = frameTree?.frame?.id || '';
      const rawUrl = frameTree?.frame?.url || '';
      if (!mainFrameId || !permittedFrame(rawUrl)) return { ok: false, reason: 'origin_mismatch', documentVersion: docBefore };
      let liveOrigin = '';
      try { const u = new URL(rawUrl); if (u.protocol === 'http:' || u.protocol === 'https:') liveOrigin = u.origin; } catch {}
      if (liveOrigin !== p.expectedOrigin) return { ok: false, reason: 'origin_mismatch', documentVersion: docBefore };
      let objectId = '';
      try {
        const described = await send('DOM.describeNode', { backendNodeId: p.backendNodeId, depth: 0 });
        const node = described?.node;
        if (!node) return { ok: false, reason: 'target_missing', documentVersion: docNowOf() };
        if (node.frameId && node.frameId !== mainFrameId) return { ok: false, reason: 'frame_mismatch', documentVersion: docNowOf() };
        const attrs = attributes(node);
        for (let i = 0; i + 1 < attrs.length; i += 2) {
          if ((attrs[i] === 'type' && /^password$/i.test(attrs[i + 1])) ||
              (attrs[i] === 'autocomplete' && /(?:^|\s)(?:current-password|new-password|one-time-code|cc-number|cc-csc)(?:\s|$)/i.test(attrs[i + 1]))) {
            return { ok: false, reason: 'sensitive_input', documentVersion: docNowOf() };
          }
        }
        const resolved = await send('DOM.resolveNode', { backendNodeId: p.backendNodeId });
        objectId = resolved?.object?.objectId || '';
        if (!objectId) return { ok: false, reason: 'target_missing', documentVersion: docNowOf() };
        const insp = await send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: scripts.workflowInspectInput,
          arguments: [],
          returnByValue: true
        });
        const docMid = docNowOf();
        if (docMid !== p.expectedDocVersion) return { ok: false, reason: 'document_changed', documentVersion: docMid };
        const inspVal = insp?.result?.value;
        if (insp?.exceptionDetails || !inspVal || typeof inspVal.sensitive !== 'boolean' || inspVal.sensitive) {
          return { ok: false, reason: 'sensitive_input', documentVersion: docMid };
        }
        await send('DOM.focus', { backendNodeId: p.backendNodeId }).catch(() => {});
        const docPreWrite = docNowOf();
        if (docPreWrite !== p.expectedDocVersion) return { ok: false, reason: 'document_changed', documentVersion: docPreWrite };
        if (typeof scripts.functions.verifyFocusTarget === 'string') {
          const focusCheck = await send('Runtime.callFunctionOn', {
            objectId,
            functionDeclaration: scripts.functions.verifyFocusTarget,
            arguments: [],
            returnByValue: true
          });
          const focusVal = focusCheck?.result?.value;
          if (focusCheck?.exceptionDetails) {
            return { ok: false, reason: 'focus_mismatch', dispatch: 'not_sent', documentVersion: docNowOf() };
          }
          if (focusVal && typeof focusVal === 'object' && focusVal.sensitive === true) {
            return { ok: false, reason: 'sensitive_input', dispatch: 'not_sent', documentVersion: docNowOf() };
          }
          if (focusVal !== true && focusVal?.ok !== true) {
            const reason = typeof focusVal?.reason === 'string' && focusVal.reason ? focusVal.reason : 'focus_mismatch';
            return { ok: false, reason, dispatch: 'not_sent', documentVersion: docNowOf() };
          }
        }
        const setRes = await send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: scripts.workflowSetValue,
          arguments: [{ value: p.value }],
          awaitPromise: true,
          returnByValue: true
        });
        const docAfter = docNowOf();
        if (setRes?.exceptionDetails) {
          return { ok: false, reason: 'set_value_exception', documentVersion: docAfter };
        }
        const setVal = setRes?.result?.value;
        if (!setVal || setVal.ok !== true) {
          return {
            ok: false,
            reason: typeof setVal?.reason === 'string' && setVal.reason ? setVal.reason : 'set_value_failed',
            documentVersion: docAfter
          };
        }
        return { ok: true, documentVersion: docAfter };
      } catch {
        return { ok: false, reason: 'set_value_exception', documentVersion: docNowOf() };
      } finally {
        if (objectId) await send('Runtime.releaseObject', { objectId }).catch(() => {});
      }
    }
    if (method === 'DSH.workflowKeypress') {
      exactKeys(p, ['expectedDocVersion', 'expectedOrigin', 'key', 'expectedBackendNodeId', 'allowRisky']);
      if (!Number.isInteger(p.expectedDocVersion) || typeof p.expectedOrigin !== 'string' || !p.expectedOrigin || p.key !== 'Enter') deny();
      if (!Number.isInteger(p.expectedBackendNodeId) || p.expectedBackendNodeId <= 0) deny();
      if (p.allowRisky !== undefined && typeof p.allowRisky !== 'boolean') deny();
      enforceWriteRiskGuard(method, p, guardContext);
      const allowRisky = p.allowRisky === true;
      const docNowOf = () => (typeof getDocVersion === 'function' ? getDocVersion() : undefined);
      const docBefore = docNowOf();
      if (docBefore !== p.expectedDocVersion) return { ok: false, reason: 'document_changed', documentVersion: docBefore };
      const { frameTree } = await send('Page.getFrameTree', {});
      const mainFrameId = frameTree?.frame?.id || '';
      const rawUrl = frameTree?.frame?.url || '';
      if (!mainFrameId || !permittedFrame(rawUrl)) return { ok: false, reason: 'origin_mismatch', documentVersion: docBefore };
      let liveOrigin = '';
      try { const u = new URL(rawUrl); if (u.protocol === 'http:' || u.protocol === 'https:') liveOrigin = u.origin; } catch {}
      if (liveOrigin !== p.expectedOrigin) return { ok: false, reason: 'origin_mismatch', documentVersion: docBefore };
      let expectedObj = '';
      let activeObj = '';
      try {
        const described = await send('DOM.describeNode', { backendNodeId: p.expectedBackendNodeId, depth: 0 });
        const node = described?.node;
        if (!node) return { ok: false, reason: 'target_missing', documentVersion: docNowOf() };
        if (node.frameId && node.frameId !== mainFrameId) return { ok: false, reason: 'frame_mismatch', documentVersion: docNowOf() };
        const { executionContextId } = await send('Page.createIsolatedWorld', { frameId: mainFrameId, worldName: 'wcu-frame-read' });
        const focusInsp = await send('Runtime.callFunctionOn', {
          executionContextId,
          functionDeclaration: scripts.workflowInspectFocused,
          arguments: [],
          returnByValue: true
        });
        const focusVal = focusInsp?.result?.value;
        if (focusInsp?.exceptionDetails || !focusVal || focusVal.ok !== true) {
          return { ok: false, reason: typeof focusVal?.reason === 'string' ? focusVal.reason : 'unverified_focus', documentVersion: docNowOf() };
        }
        if (!allowRisky && focusVal.risky) {
          return { ok: false, reason: 'unapproved_risky_focus', documentVersion: docNowOf() };
        }
        const activeRes = await send('Runtime.callFunctionOn', {
          executionContextId,
          functionDeclaration: scripts.workflowResolveFocused,
          arguments: [],
          returnByValue: false
        });
        activeObj = activeRes?.result?.objectId || '';
        if (activeRes?.exceptionDetails || !activeObj) {
          return { ok: false, reason: 'no_focused_element', documentVersion: docNowOf() };
        }
        const expectedRes = await send('DOM.resolveNode', { backendNodeId: p.expectedBackendNodeId, executionContextId });
        expectedObj = expectedRes?.object?.objectId || '';
        if (!expectedObj) return { ok: false, reason: 'target_missing', documentVersion: docNowOf() };
        const onTargetRes = await send('Runtime.callFunctionOn', {
          objectId: expectedObj,
          functionDeclaration: scripts.functions.onTarget,
          arguments: [{ objectId: activeObj }],
          returnByValue: true
        });
        if (onTargetRes?.exceptionDetails || onTargetRes?.result?.value !== true) {
          return { ok: false, reason: 'focus_mismatch', documentVersion: docNowOf() };
        }
        const docPreKey = docNowOf();
        if (docPreKey !== p.expectedDocVersion) return { ok: false, reason: 'document_changed', documentVersion: docPreKey };
        await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
        return { ok: true, documentVersion: docNowOf() };
      } catch {
        return { ok: false, reason: 'unverified_focus', documentVersion: docNowOf() };
      } finally {
        if (activeObj) await send('Runtime.releaseObject', { objectId: activeObj }).catch(() => {});
        if (expectedObj) await send('Runtime.releaseObject', { objectId: expectedObj }).catch(() => {});
      }
    }
    deny();
  }
  function attributes(node) {
    const clean=[];
    for(let i=0;i+1<(node.attributes??[]).length;i+=2) if(['type','autocomplete'].includes(node.attributes[i])) clean.push(node.attributes[i],node.attributes[i+1]);
    return clean;
  }
  function axValue(value) {
    return value && simple(value.value) ? pick(value,['type','value']) : {};
  }
  const REDACT_CONCURRENCY = 12;
  const SAFE_NON_TEXT_VALUE_ROLES = new Set([
    'progressbar', 'meter', 'slider', 'scrollbar', 'splitter',
    'option', 'menulistoption', 'heading', 'statictext', 'inlinetextbox',
  ]);
  async function mapWithConcurrency(items, limit, worker) {
    if (!items.length) return;
    let index = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (true) {
        const current = index++;
        if (current >= items.length) return;
        await worker(items[current], current);
      }
    });
    await Promise.all(workers);
  }
  async function redactFields(nodes, send) {
    const inputNodes = Array.isArray(nodes) ? nodes : [];
    const redacted = new WeakSet();
    const checkedSafe = new WeakSet();
    const autofilled = new WeakSet();
    const toInspect = [];
    const toProbeAutofill = [];
    for (const node of inputNodes) {
      if (!node || typeof node !== 'object') continue;
      // Strip any externally spoofed trust markers before inspection.
      if (Object.hasOwn(node, 'dshRedacted')) delete node.dshRedacted;
      if (Object.hasOwn(node, 'dshChecked')) delete node.dshChecked;
      if (Object.hasOwn(node, 'dshRedactionChecked')) delete node.dshRedactionChecked;
      if (Object.hasOwn(node, 'dshAutofilled')) delete node.dshAutofilled;
      const roleLowerAll = String(node.role?.value ?? '').trim().toLowerCase();
      const protectedProp = node.properties?.some(prop => prop.name === 'protected' && prop.value?.value === true) ?? false;
      const emptyVal = node.value?.value === undefined || node.value?.value === null || String(node.value.value) === '';
      if (
        emptyVal
        && toProbeAutofill.length < 4
        && node.backendDOMNodeId
        && (roleLowerAll === 'textbox' || roleLowerAll === 'searchbox')
        && (protectedProp || /(?:^|[^a-z])(?:password|passwd|pwd|passcode)(?:[^a-z]|$)|密\s*码/i.test(String(node.name?.value ?? '')))
      ) {
        toProbeAutofill.push(node);
      }
      if (node.value?.value === undefined) continue;
      if (protectedProp) {
        const original = node.value.value, masked = '[redacted]';
        node.value = { type: 'string', value: masked };
        if (node.name?.value === original) node.name = { type: 'string', value: masked };
        redacted.add(node);
        continue;
      }
      const valueStr = String(node.value.value ?? '');
      const roleLower = roleLowerAll;
      if (valueStr === '' || SAFE_NON_TEXT_VALUE_ROLES.has(roleLower)) {
        checkedSafe.add(node);
        continue;
      }
      if (!node.backendDOMNodeId) {
        const original = node.value.value, masked = '[redacted]';
        node.value = { type: 'string', value: masked };
        if (node.name?.value === original) node.name = { type: 'string', value: masked };
        redacted.add(node);
        continue;
      }
      toInspect.push(node);
    }
    await Promise.all([
      mapWithConcurrency(toInspect, REDACT_CONCURRENCY, async node => {
        let protectedField = false;
        try {
          const { node: dom } = await send('DOM.describeNode', { backendNodeId: node.backendDOMNodeId, depth: 0 });
          const attrs = attributes(dom ?? {});
          for (let i = 0; i + 1 < attrs.length; i += 2) {
            if (attrs[i] === 'type' && /^password$/i.test(attrs[i + 1]) ||
                attrs[i] === 'autocomplete' && /(?:^|\s)(?:current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year|cc-name|webauthn)(?:\s|$)/i.test(attrs[i + 1])) {
              protectedField = true;
            }
          }
        } catch { protectedField = true; }
        if (protectedField) {
          const original = node.value.value, masked = '[redacted]';
          node.value = { type: 'string', value: masked };
          if (node.name?.value === original) node.name = { type: 'string', value: masked };
          redacted.add(node);
        } else {
          checkedSafe.add(node);
        }
      }),
      mapWithConcurrency(toProbeAutofill, 4, async node => {
        let objectId = '';
        try {
          const resolved = await send('DOM.resolveNode', { backendNodeId: node.backendDOMNodeId });
          objectId = resolved?.object?.objectId || '';
          if (!objectId) return;
          const res = await send('Runtime.callFunctionOn', {
            objectId,
            functionDeclaration: getScripts()?.functions?.probeAutofillMask || 'function(){try{return !!(this&&typeof this.matches==="function"&&(this.matches(":autofill")||this.matches(":-webkit-autofill")))}catch{return false}}',
            arguments: [],
            returnByValue: true,
          });
          if (res?.result?.value === true || res?.result?.value?.autofilled === true) autofilled.add(node);
        } catch {
        } finally {
          if (objectId) await send('Runtime.releaseObject', { objectId }).catch(() => {});
        }
      }),
    ]);
    return {
      nodes: inputNodes.map(node => ({
        ...pick(node, ['nodeId', 'parentId', 'childIds', 'backendDOMNodeId', 'ignored', 'frameId']),
        role: axValue(node.role), name: axValue(node.name), value: axValue(node.value),
        description: axValue(node.description),
        properties: (node.properties ?? []).map(prop => ({ name: prop.name, value: axValue(prop.value) })),
        ...(redacted.has(node) ? { dshRedacted: true } : (checkedSafe.has(node) ? { dshChecked: true } : {})),
        ...(autofilled.has(node) ? { dshAutofilled: true } : {}),
      }))
    };
  }
  async function command(method, p, send, onIndicator, getDocVersion, guardContext = {}) {
    if (method.startsWith('DSH.')) return pageCommand(method, p, send, onIndicator, getDocVersion, guardContext);
    if (method === 'DOM.setFileInputFiles') {
      throw makePolicyError('HIGH_RISK_CLASS_A', 'Choose the file yourself in the browser file picker.', {
        dispatch: 'not_sent', outcome: 'rejected', riskClass: 'A', forceHumanTakeover: true, reason: 'HIGH_RISK_FILE_UPLOAD'
      });
    }
    if (!Object.hasOwn(methods, method)) deny();
    exactKeys(p, methods[method]);
    for (const [key, value] of Object.entries(p)) {
      if (key === 'clip' || (method === 'Input.dispatchKeyEvent' && key === 'commands')) continue;
      if (!simple(value)) deny();
    }
    if (method === 'Input.dispatchKeyEvent' && p.commands !== undefined) {
      if (!Array.isArray(p.commands) || p.commands.length < 1 || p.commands.length > 2 ||
          !p.commands.every(cmd => typeof cmd === 'string' && ALLOWED_KEY_COMMANDS.has(cmd))) {
        deny();
      }
    }
    if (method === 'Page.navigate' && !urls(p.url, true)) deny();
    if (method === 'Page.handleJavaScriptDialog') {
      const openType = String(guardContext?.openDialog?.type ?? '').toLowerCase();
      if (openType === 'beforeunload' && p.accept !== false) {
        throw makePolicyError('HIGH_RISK_CLASS_A', 'HIGH_RISK_BEFOREUNLOAD_DIALOG', {
          dispatch: 'not_sent', outcome: 'rejected', riskClass: 'A', forceHumanTakeover: true, reason: 'HIGH_RISK_BEFOREUNLOAD_DIALOG'
        });
      }
      if (openType && ['alert', 'confirm', 'prompt'].includes(openType) &&
          guardContext?.origin && !isLoopbackOrigin(guardContext.origin) && guardContext?.enforceDialogRisk !== false) {
        const verdict = evaluateRiskGuard(
          { actionKind: 'native_dialog', method, dialogType: openType, origin: guardContext.origin },
          guardContext
        );
        if (!verdict.allowed) {
          throw makePolicyError('HIGH_RISK_CLASS_A', verdict.reason, verdict);
        }
      }
    } else if (isWriteDispatchMethod(method, p) || guardContext?.actionMeta) {
      enforceWriteRiskGuard(method, p, guardContext);
    }
    if (method === 'Page.navigateToHistoryEntry') {
      const history = await send('Page.getNavigationHistory', {});
      const target = history.entries.find(item => item.id === p.entryId);
      if (!target || !urls(target.url, true)) deny();
    }
    if (method === 'Page.captureScreenshot') {
      if (p.format !== 'png' || p.captureBeyondViewport === true) deny();
      if (p.clip) { exactKeys(p.clip, ['x', 'y', 'width', 'height', 'scale']); if (!Object.values(p.clip).every(Number.isFinite)) deny(); }
      p = { ...p, captureBeyondViewport: false };
    }
    if (method === 'Page.createIsolatedWorld' && p.worldName !== 'wcu-frame-read') deny();
    if (method === 'DOM.describeNode' && p.depth !== undefined && p.depth !== 0) deny();
    if (method === 'Network.enable') p = { maxPostDataSize: 0 };
    if (method === 'DOM.getNodeForLocation') {
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) deny();
      if (p.includeUserAgentShadowDOM !== undefined && typeof p.includeUserAgentShadowDOM !== 'boolean') deny();
      if (p.ignorePointerEventsNone !== undefined && typeof p.ignorePointerEventsNone !== 'boolean') deny();
    }
    if (method === 'Accessibility.getPartialAXTree') p = { ...p, fetchRelatives: false };
    const result = await send(method, p);
    if (method === 'Page.getFrameTree') {
      if (!permittedFrame(result.frameTree?.frame?.url)) deny();
      return { frameTree: tree(result.frameTree) };
    }
    if (method === 'Page.getNavigationHistory') return { currentIndex: result.currentIndex, entries: result.entries.map(item => ({ id: item.id })) };
    if (method === 'DOM.describeNode') return { node: { ...pick(result.node, ['nodeType', 'nodeName', 'localName', 'backendNodeId', 'frameId']), attributes: attributes(result.node) } };
    if (method === 'DOM.resolveNode') return { object: pick(result.object, ['type', 'subtype', 'objectId']) };
    if (method === 'DOM.getNodeForLocation') return pick(result ?? {}, ['backendNodeId', 'frameId', 'nodeId']);
    if (method.startsWith('Accessibility.')) return redactFields(result.nodes, send);
    return result;
  }
  return Object.freeze({ command, event, diagnosticsEvent, evaluateRiskGuard, urls });
})();
