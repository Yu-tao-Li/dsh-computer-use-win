// Live Semantic Locator Cache for browser & desktop fast-path resolution.
// Zero third-party runtime dependencies; pure Node.js >= 22 ESM.
// Invariants: normalized URL/canonical app keys only, strict write gate (unique/confirmed/
// non-sensitive/non-Class-A/untainted high-stability anchors), NEVER narrow caller queries
// pre-probe (verify post-hit via verifyMatchedAnchor), fail-closed eviction via verifyOrEvict.

export const LOCATOR_CACHE_DEFAULTS = Object.freeze({ maxEntries: 500, ttlMs: 7 * 24 * 60 * 60 * 1000 });
export const BROWSER_CACHEABLE_STRATEGIES = Object.freeze(['testAttr', 'aria', 'id']);
export const DESKTOP_CACHEABLE_STRATEGIES = Object.freeze(['automationId', 'controlType_name']);

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const UUID_RE = /^\{?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}?$/i;
const EMBEDDED_UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const PURE_NUMERIC_RE = /^\d+$/;
const LONG_HEX_RE = /^[0-9a-f]{16,}$/i;
const JWT_SEGMENT_RE = /^[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$/;
const OPAQUE_TOKEN_SEGMENT_RE = /^(?=[A-Za-z0-9_-]*[A-Za-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{20,}$/;
const EMAIL_SEGMENT_RE = /^[^@\s/]+@[^@\s/]+\.[^@\s/]+$/;
const SENSITIVE_PATH_PREFIXES = new Set([
  'token', 'reset', 'verify', 'invite', 'auth', 'oauth', 'session', 'magic', 'code', 'ticket', 'key', 'callback',
]);

const EPHEMERAL_UIA_RUNTIME_RE = /^uia:rt:/i;
const EMBEDDED_UIA_RUNTIME_RE = /\buia:rt:/i;
const EPHEMERAL_BROWSER_EL_ID_RE = /^t[0-9a-z]+:\d+$/i;

const DYNAMIC_ID_RE =
  /^(?:\d+|ember\d+|react-[a-z0-9_-]+|:r[0-9a-z]+:|_r_[0-9a-z]+_|mui-[0-9]+|radix-[0-9a-z:-]+|headlessui-[0-9a-z:-]+|el-(?:id|popper|popover|tooltip|collapse|tab)-[0-9a-z_-]+|rc_(?:select|cascader|tree)_[0-9a-z_-]+|rc-tabs-[0-9a-z_-]+|ant-[a-z0-9_-]*\d{2,}|ng-[a-z0-9-]+|v-\d+|vue-[a-z0-9_-]*\d{2,}|n-[a-z0-9_-]*\d{3,}|__BVID__.*|mat-(?:input|select|option|tab|dialog)-\d+|cdk-[a-z0-9_-]+-\d+|[a-f0-9]{8,}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i;
const HASH_SUFFIX_RE =
  /[_-](?:(?=[a-f0-9]*\d)[a-f0-9]{6,}|[a-f0-9]{8,}|(?=[a-z0-9]*\d)(?=[a-z0-9]*[a-z])[a-z0-9]{6,})$/i;
const UIA_DYNAMIC_AID_RE =
  /^(?:\d+|uia:rt:.*|(?:item|row|cell|node|control|element|autoid|part|pane|window|tab|btn|edit|list)[_-]?\d{2,}|[a-f0-9]{8,}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}|:r[0-9a-z]+:|rc_select_[0-9a-z_-]+|radix-[0-9a-z:-]+|mui-[0-9]+|hwndwrapper\[.*\]|windowsforms10\..+|afx:[0-9a-f]{6,}.*)$/i;

const DYNAMIC_CLASS_PATTERNS = [
  /^css-[a-z0-9]{4,}$/i, /^sc-[A-Za-z0-9]{5,}$/, /^jsx-\d{4,}$/, /^emotion-[a-z0-9]{4,}$/i,
  /^jss\d+$/i, /^data-v-[a-f0-9]{6,}$/i, /^_[A-Za-z0-9]{5,}$/,
  /^[A-Za-z][A-Za-z0-9-]*_(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{5,}$/, /\[[^\]]+\]/, HASH_SUFFIX_RE,
];

const DYNAMIC_TEXT_RE =
  /[\(（]\s*\d+\s*[\)）]|\[\s*\d+\s*\]|\d{3,}|第\s*\d+\s*页|\bpage\s*\d+\b|\b\d+\s*\/\s*\d+\b|(?:待办|未读|消息|通知|提醒|共|已选|总数)\s*\d+|\d+\s*(?:条|项|个|封|人|次|笔|页|份)|\d{4}[-/.年]\d{1,2}(?:[-/.月]\d{1,2}[日号]?)?|\d{1,2}月\d{1,2}[日号]|\d{1,2}:\d{2}(?::\d{2})?|(?:刚刚|\d+\s*(?:秒|分钟|小时|天|周|个月)前)|[¥￥$€£]\s*\d+(?:\.\d+)?|\d+(?:\.\d+)?\s*(?:元|美元|港元|RMB|CNY|USD)/i;
const LOCAL_PATH_RE = /(?:file:\/\/|[A-Za-z]:[\\/]|\\\\[^\\\s]+\\|(?:^|[\s"'(\[])\/(?:Users|home)\/)/i;

const SENSITIVE_FIELD_EN_RE =
  /(?:^|[^A-Za-z0-9])(?:password|passwd|pwd|passcode|passphrase|otp|totp|2fa|mfa|one\s+time(?:\s+code)?|verification\s+code|pin|cvv|cvc|csc|secret|api\s+key|private\s+key|ssh\s+key|access\s+token|refresh\s+token|auth\s+token|bearer|credential|cc\s+number|cc\s+csc|cc\s+exp|credit\s+card|debit\s+card|bank\s+card|card\s+number|iban|ssn|passport|id\s+card|seed\s+phrase|recovery\s+key)(?:$|[^A-Za-z0-9])/i;
const SENSITIVE_FIELD_CJK_RE =
  /(?:密码|支付密码|交易密码|口令|验证码|校验码|动态码|安全码|银行卡|信用卡|卡号|身份证|证件号|护照号|私钥|密钥|令牌)/;
const SECRET_VALUE_RE =
  /(?:eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)*|Bearer\s+\S+|(?:sk|pk|ghp|gho|ghu|glpat|xox[baprs])[-_][A-Za-z0-9_-]{8,})/i;
const CLASS_A_ACTION_EN_RE =
  /(?:^|[^A-Za-z0-9])(?:pay|pay\s+now|payment|checkout|purchase|buy\s+now|place\s+order|confirm\s+order|submit\s+order|wire|transfer|remit|charge|refund|withdraw|send\s+money|delete|destroy|drop|purge|wipe|erase|format|revoke|empty\s+trash|clear\s+all|uninstall|terminate|shutdown|reboot|factory\s+reset|deactivate\s+account|close\s+account|authorize|approve|sign\s+contract|publish|send\s+email|send\s+message)(?:$|[^A-Za-z0-9])/i;
const CLASS_A_ACTION_CJK_RE =
  /(?:支付|付款|立即支付|确认支付|结算|下单|确认下单|购买|立即购买|转账|汇款|划转|提现|扣款|退款|删除|彻底删除|批量删除|移除|清空|销毁|格式化|擦除|卸载|注销|解绑|吊销|撤销授权|授权|批准|审批|签署|群发)/;

const CANONICAL_DESKTOP_KEY_MAP = new Map([
  ['win:wps#wps', 'win:wps#wpswriter'], ['win:wpsoffice#wps', 'win:wps#wpswriter'],
  ['win:wpsoffice#wpswriter', 'win:wps#wpswriter'], ['win:wpsoffice#et', 'win:wps#et'],
  ['win:wpsoffice#wpp', 'win:wps#wpp'], ['win:wpsoffice', 'win:wps'],
  ['win:et', 'win:wps#et'], ['win:wpp', 'win:wps#wpp'], ['win:wechatappex', 'win:wechat'],
]);

const ALLOWED_TEST_ATTRS = new Set(['data-testid', 'data-test', 'data-cy', 'data-qa', 'data-automation-id']);
const COORD_STRATEGIES = new Set([
  'coord', 'coords', 'coordinate', 'coordinates', 'point', 'pixel', 'pixels', 'screen', 'ocr', 'visual', 'som',
]);
const COORD_FIELDS = ['x', 'y', 'screenX', 'screenY', 'clientX', 'clientY', 'centerX', 'centerY', 'point'];
const TARGET_LOWER_FIELDS = ['role', 'controlType', 'match'];
const TARGET_TEXT_FIELDS = ['name', 'text', 'label', 'query', 'placeholder', 'within', 'container', 'section', 'rowText', 'rowId', 'expectRow'];
const TARGET_EXACT_FIELDS = ['testId', 'automationId', 'id', 'className', 'selector'];
const TARGET_BOOL_FIELDS = ['exact', 'checked', 'selected', 'expanded', 'disabled', 'pressed', 'focused', 'preferVisibleHit'];
const RISK_SCAN_KEYS = [
  'name', 'text', 'label', 'ariaLabel', 'placeholder', 'query', 'id', 'domId', 'idAttr',
  'testId', 'dataTestId', 'dataTest', 'testAttrValue', 'automationId', 'selector', 'expr',
  'value', 'actionLabel', 'fieldLabel', 'inputType', 'type', 'autocomplete', 'role', 'controlType',
];
const RISK_NESTED_KEYS = ['anchor', 'target', 'targetSpec', 'locator', 'fieldMeta', 'hit'];
const GEOMETRY_BOX_KEYS = ['geometry', 'bounds', 'rect', 'bbox', 'box'];
const GEOMETRY_COORD_KEYS = ['x', 'y', 'left', 'top', 'right', 'bottom', 'width', 'height', 'w', 'h'];

const SINGLE_TEST_ATTR_RE =
  /^\[\s*(data-testid|data-test|data-cy|data-qa|data-automation-id)\s*=\s*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|([A-Za-z0-9_-]+))\s*\]$/i;
const SINGLE_ID_SELECTOR_RE = /^#((?:\\.|[^\s>+~.#[\](),:"'])+)$/;
const ARIA_SLASH_ROLE_RE = /^aria\/(.+?)\[\s*role\s*=\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z][A-Za-z0-9_-]*))\s*\]$/i;
const ARIA_ATTR_ROLE_FIRST_RE =
  /^\[\s*role\s*=\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z][A-Za-z0-9_-]*))\s*\]\s*\[\s*aria-label\s*=\s*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)')\s*\]$/i;
const ARIA_ATTR_LABEL_FIRST_RE =
  /^\[\s*aria-label\s*=\s*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)')\s*\]\s*\[\s*role\s*=\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z][A-Za-z0-9_-]*))\s*\]$/i;
const VALID_ROLE_RE = /^[a-z][a-z0-9_-]{1,39}$/i;
const VALID_CONTROL_TYPE_RE = /^[A-Za-z][A-Za-z0-9_]{1,40}$/;

const isPlainObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const str = (v) => (typeof v === 'string' ? v.trim() : '');
const low = (v) => str(v).toLowerCase();
const fin = (v) => typeof v === 'number' && Number.isFinite(v);
const collapseWhitespace = (raw) => String(raw ?? '').replace(/\s+/g, ' ').trim();
const unescapeCssToken = (raw) => String(raw ?? '').replace(/\\(.)/g, '$1');
const escapeAttrValue = (raw) => String(raw ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
const cloneAnchor = (anchor) => (anchor && typeof anchor === 'object' ? { ...anchor } : anchor);
const hasEphemeralUia = (s) => EPHEMERAL_UIA_RUNTIME_RE.test(s) || EMBEDDED_UIA_RUNTIME_RE.test(s);

function splitCamelAndSeparators(raw) {
  return String(raw ?? '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function resolveNowMs(explicitNow, fallbackFn) {
  if (fin(explicitNow)) return explicitNow;
  if (typeof explicitNow === 'function') {
    const t = Number(explicitNow());
    if (Number.isFinite(t)) return t;
  }
  const t = Number(fallbackFn());
  return Number.isFinite(t) ? t : Date.now();
}

function hasValidLuhnCard(raw) {
  const matches = String(raw ?? '').match(/(?:^|[^\d])(\d(?:[\s-]?\d){12,18})(?:$|[^\d])/g);
  if (!matches) return false;
  for (const chunk of matches) {
    const digits = chunk.replace(/\D/g, '');
    if (digits.length < 13 || digits.length > 19 || /^(\d)\1+$/.test(digits)) continue;
    let sum = 0;
    let alt = false;
    for (let i = digits.length - 1; i >= 0; i--) {
      let n = digits.charCodeAt(i) - 48;
      if (alt && (n *= 2) > 9) n -= 9;
      sum += n;
      alt = !alt;
    }
    if (sum % 10 === 0) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 1. Dynamic ID / class / runtime-ID / sensitivity / Class-A / M1 taint guards
// ---------------------------------------------------------------------------

export function isDynamicCssClass(rawClass) {
  const cls = String(rawClass ?? '').trim();
  return Boolean(cls) && DYNAMIC_CLASS_PATTERNS.some((re) => re.test(cls));
}

export function isDynamicAnchorId(rawId) {
  const id = unescapeCssToken(String(rawId ?? '').trim());
  if (!id || id.length > 160 || CONTROL_CHAR_RE.test(id)) return true;
  return (
    hasEphemeralUia(id) || EPHEMERAL_BROWSER_EL_ID_RE.test(id) || EMBEDDED_UUID_RE.test(id) ||
    DYNAMIC_ID_RE.test(id) || HASH_SUFFIX_RE.test(id) || isDynamicCssClass(id)
  );
}

const isDynamicUiaAid = (rawId) => {
  const id = String(rawId ?? '').trim();
  return !id || id.length > 120 || CONTROL_CHAR_RE.test(id) || LOCAL_PATH_RE.test(id) || UIA_DYNAMIC_AID_RE.test(id) || isDynamicAnchorId(id);
};

function containsDynamicTokenInExpr(expr) {
  const raw = String(expr ?? '');
  return Boolean(raw) && (
    EMBEDDED_UIA_RUNTIME_RE.test(raw) || EMBEDDED_UUID_RE.test(raw) ||
    /(?:^|[^A-Za-z0-9])(?:css-[a-z0-9]{4,}|ember\d+)(?:$|[^A-Za-z0-9])/i.test(raw) ||
    /:r[0-9a-z]+:/i.test(unescapeCssToken(raw))
  );
}

function collectStringsForRiskScan(value, out, depth = 0) {
  if (value === null || value === undefined || depth > 3) return;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed) out.push(trimmed);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStringsForRiskScan(item, out, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const key of RISK_SCAN_KEYS) {
      const trimmed = str(value[key]);
      if (!trimmed) continue;
      if (key === 'id' && (EPHEMERAL_UIA_RUNTIME_RE.test(trimmed) || EPHEMERAL_BROWSER_EL_ID_RE.test(trimmed))) continue;
      out.push(trimmed);
    }
    for (const nk of RISK_NESTED_KEYS) {
      if (value[nk] && typeof value[nk] === 'object') collectStringsForRiskScan(value[nk], out, depth + 1);
    }
  }
}

export function isSensitiveOrClassATarget(input = {}) {
  if (!input || typeof input !== 'object') return { blocked: false, category: null, reason: null };

  const objectsToCheck = [input, ...RISK_NESTED_KEYS.map((k) => input[k]).filter((v) => v && typeof v === 'object')];
  for (const obj of objectsToCheck) {
    if (obj.sensitive === true || obj.isPassword === true) return { blocked: true, category: 'sensitive', reason: 'explicit_sensitive_flag' };
    const tier = low(obj.tier ?? obj.riskTier ?? obj.riskClass);
    if (obj.classA === true || obj.isClassA === true || obj.highRisk === true || obj.risky === true || obj.irreversible === true || tier === 'a' || tier === 'class_a' || tier === 'classa') {
      return { blocked: true, category: 'class_a', reason: 'explicit_class_a_flag' };
    }
    const inputType = low(obj.inputType ?? obj.type);
    if (inputType === 'password' || inputType === 'hidden') return { blocked: true, category: 'sensitive', reason: `input_type_${inputType}` };
    const ctrl = low(obj.controlType ?? obj.role);
    if (ctrl === 'password' || ctrl === 'passwordbox') return { blocked: true, category: 'sensitive', reason: 'password_control' };
    const acTokens = low(obj.autocomplete).split(/\s+/).filter(Boolean);
    if (acTokens.some((tok) => tok === 'current-password' || tok === 'new-password' || tok === 'one-time-code' || tok.startsWith('cc-'))) {
      return { blocked: true, category: 'sensitive', reason: 'sensitive_autocomplete' };
    }
  }

  const texts = [];
  collectStringsForRiskScan(input, texts);
  for (const rawText of texts) {
    if (SECRET_VALUE_RE.test(rawText) || hasValidLuhnCard(rawText)) return { blocked: true, category: 'sensitive', reason: 'secret_or_card_pattern' };
    const splitText = splitCamelAndSeparators(rawText);
    if (SENSITIVE_FIELD_EN_RE.test(splitText) || SENSITIVE_FIELD_CJK_RE.test(rawText)) return { blocked: true, category: 'sensitive', reason: 'sensitive_label_match' };
    if (CLASS_A_ACTION_EN_RE.test(splitText) || CLASS_A_ACTION_CJK_RE.test(rawText)) return { blocked: true, category: 'class_a', reason: 'class_a_label_match' };
  }
  return { blocked: false, category: null, reason: null };
}

function collectTaintBarrierReasons(...sources) {
  const flat = [];
  for (const src of sources) {
    if (!isPlainObj(src)) continue;
    flat.push(src);
    if (isPlainObj(src.taint)) flat.push(src.taint);
  }
  return ['taintedCrossOrigin', 'axDivergenceActive', 'destinationSpoofActive'].filter((f) => flat.some((s) => s[f] === true));
}

function isValidQuad(q) {
  if (!Array.isArray(q) || q.length < 8) return false;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < 8; i += 2) {
    const x = q[i], y = q[i + 1];
    if (!fin(x) || !fin(y)) return false;
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  return maxX > minX && maxY > minY;
}

function hasUnreadableGeometry(obj) {
  if (!isPlainObj(obj)) return false;
  if (
    obj.geometryReadable === false || obj.geometryVerified === false || obj.geometryUnreadable === true ||
    obj.unreadableGeometry === true || obj.geometryUnknown === true || obj.boundsReadable === false || obj.quadReadable === false
  ) {
    return true;
  }
  for (const k of GEOMETRY_BOX_KEYS) {
    if (!Object.hasOwn(obj, k) || obj[k] === undefined) continue;
    const g = obj[k];
    if (!isPlainObj(g) || g.readable === false || g.unreadable === true || g.valid === false || g.unknown === true) return true;
    for (const c of GEOMETRY_COORD_KEYS) {
      if (Object.hasOwn(g, c) && g[c] !== undefined && !fin(g[c])) return true;
    }
    const w = Object.hasOwn(g, 'width') ? g.width : Object.hasOwn(g, 'w') ? g.w : (Object.hasOwn(g, 'left') && Object.hasOwn(g, 'right') ? g.right - g.left : undefined);
    const h = Object.hasOwn(g, 'height') ? g.height : Object.hasOwn(g, 'h') ? g.h : (Object.hasOwn(g, 'top') && Object.hasOwn(g, 'bottom') ? g.bottom - g.top : undefined);
    if (!fin(w) || !fin(h) || w <= 0 || h <= 0) return true;
  }
  if (Object.hasOwn(obj, 'quads') && obj.quads !== undefined) {
    if (!Array.isArray(obj.quads) || obj.quads.length === 0 || !obj.quads.some(isValidQuad)) return true;
  }
  return false;
}

const isHiddenOrOffscreen = (obj) =>
  isPlainObj(obj) && (obj.visible === false || obj.hidden === true || obj.offscreen === true || obj.isOffscreen === true);

// ---------------------------------------------------------------------------
// 2. Scope & Key Normalization (Browser URL patterns + Desktop canonical keys)
// ---------------------------------------------------------------------------

export function normalizeBrowserPathPattern(rawPathname) {
  const stripped = String(rawPathname ?? '').trim().split(/[?#]/, 1)[0];
  if (!stripped || stripped === '/') return '/';
  const out = [];
  let prevLower = '';
  for (const rawSeg of stripped.split('/').filter(Boolean)) {
    const seg = rawSeg.trim();
    if (!seg || CONTROL_CHAR_RE.test(seg)) return null;
    let mapped = seg;
    if (seg === ':id' || seg === ':uuid' || seg === ':token' || seg === ':user') mapped = seg;
    else if (UUID_RE.test(seg)) mapped = ':uuid';
    else if (PURE_NUMERIC_RE.test(seg) || LONG_HEX_RE.test(seg)) mapped = ':id';
    else if (JWT_SEGMENT_RE.test(seg) || OPAQUE_TOKEN_SEGMENT_RE.test(seg)) mapped = ':token';
    else if (EMAIL_SEGMENT_RE.test(seg)) mapped = ':user';
    else if (SENSITIVE_PATH_PREFIXES.has(prevLower) && seg.length >= 8 && (/\d/.test(seg) || (seg.length >= 12 && /[a-z]/.test(seg) && /[A-Z]/.test(seg)))) {
      mapped = ':token';
    }
    out.push(mapped);
    prevLower = mapped.toLowerCase();
  }
  return `/${out.join('/')}`;
}

export function normalizeBrowserScope(input) {
  if (!input) return null;
  const rawUrl = typeof input === 'string' ? input.trim() : typeof input === 'object' ? String(input.url ?? input.scopeKey ?? '').trim() : '';
  const urlSource = rawUrl || (typeof input === 'object' ? str(input.origin) : '');
  if (!urlSource) return null;
  let parsed;
  try { parsed = new URL(urlSource); } catch { return null; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const origin = parsed.origin.toLowerCase();
  if (!origin || origin === 'null' || origin.includes('@')) return null;
  const pathPattern = normalizeBrowserPathPattern(rawUrl ? parsed.pathname : (input.pathname ?? input.path ?? '/'));
  return pathPattern ? { origin, pathPattern, scopeKey: `${origin}${pathPattern}` } : null;
}

export function normalizeDesktopAppKey(input) {
  if (!input) return '';
  let rawCandidate = '';
  let uwpProcessName = '';
  if (typeof input === 'string') rawCandidate = input.trim();
  else if (isPlainObj(input)) {
    // Strictly ignore volatile windowTitle/title/hwnd/pid.
    uwpProcessName = String(input.uwpProcessName ?? '').trim();
    rawCandidate = String(input.canonicalDesktopAppKey ?? input.appKey ?? input.imagePath ?? input.processName ?? input.app ?? input.scopeKey ?? '').trim();
  }
  if (!rawCandidate || CONTROL_CHAR_RE.test(rawCandidate)) return '';

  const normalizeSingle = (raw) => {
    let text = String(raw ?? '').trim();
    if (!text || CONTROL_CHAR_RE.test(text)) return '';
    let subApp = '';
    if (/^win:/i.test(text)) {
      text = text.slice(4);
      const hashIdx = text.indexOf('#');
      if (hashIdx >= 0) {
        subApp = text.slice(hashIdx + 1).trim().toLowerCase();
        text = text.slice(0, hashIdx);
      }
    }
    const parts = text.split(/[\\/]/).filter(Boolean);
    const base = (parts[parts.length - 1] ?? '').trim().replace(/\.exe$/i, '').trim().toLowerCase();
    if (!base || base.length > 120 || /[\s"'<>|*?:/\\]/.test(base)) return '';
    if (subApp && !/^[a-z0-9._-]{1,40}$/.test(subApp)) return '';
    const key = subApp ? `win:${base}#${subApp}` : `win:${base}`;
    return CANONICAL_DESKTOP_KEY_MAP.get(key) ?? key;
  };

  const canonical = normalizeSingle(rawCandidate);
  if (!canonical) return '';
  if (canonical === 'win:applicationframehost') {
    const unwrapped = uwpProcessName ? normalizeSingle(uwpProcessName) : '';
    return unwrapped && unwrapped !== 'win:applicationframehost' ? unwrapped : '';
  }
  return canonical;
}

export function normalizeTargetSpec(input) {
  if (input === null || input === undefined) return null;
  if (typeof input === 'string') {
    const query = collapseWhitespace(input);
    if (!query || query.length > 200 || CONTROL_CHAR_RE.test(query) || EMBEDDED_UIA_RUNTIME_RE.test(query) || EPHEMERAL_BROWSER_EL_ID_RE.test(query)) return null;
    const spec = { query };
    return { spec, targetKey: JSON.stringify(spec) };
  }
  if (!isPlainObj(input)) return null;

  const rawSpec = {};
  for (const field of TARGET_LOWER_FIELDS) {
    const cleaned = collapseWhitespace(typeof input[field] === 'string' ? input[field] : '').toLowerCase();
    if (cleaned && cleaned.length <= 80 && !CONTROL_CHAR_RE.test(cleaned)) rawSpec[field] = cleaned;
  }
  const addChecked = (fields, cleanFn) => {
    for (const field of fields) {
      if (typeof input[field] !== 'string') continue;
      const cleaned = cleanFn(input[field]);
      if (!cleaned || cleaned.length > 200 || CONTROL_CHAR_RE.test(cleaned)) continue;
      if (EMBEDDED_UIA_RUNTIME_RE.test(cleaned) || EPHEMERAL_BROWSER_EL_ID_RE.test(cleaned)) return false;
      rawSpec[field] = cleaned;
    }
    return true;
  };
  if (!addChecked(TARGET_TEXT_FIELDS, collapseWhitespace) || !addChecked(TARGET_EXACT_FIELDS, (s) => s.trim())) return null;
  for (const field of TARGET_BOOL_FIELDS) if (typeof input[field] === 'boolean') rawSpec[field] = input[field];
  if (Number.isInteger(input.nth) && input.nth >= 1 && input.nth <= 1000) rawSpec.nth = input.nth;

  const sortedKeys = Object.keys(rawSpec).sort();
  if (sortedKeys.length === 0) return null;
  const spec = Object.fromEntries(sortedKeys.map((k) => [k, rawSpec[k]]));
  return { spec, targetKey: JSON.stringify(spec) };
}

function inferLane(input) {
  if (!input || typeof input !== 'object') return null;
  const rawLane = low(input.lane);
  if (rawLane === 'browser' || rawLane === 'desktop') return rawLane;
  if (input.url || input.origin || input.pathname || input.path) return 'browser';
  if (input.appKey || input.canonicalDesktopAppKey || input.processName || input.imagePath || input.app) return 'desktop';
  const sk = str(input.scopeKey);
  if (/^https?:\/\//i.test(sk)) return 'browser';
  if (/^win:/i.test(sk)) return 'desktop';
  return null;
}

export function buildLocatorCacheKey(input) {
  if (!input) return null;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    const parts = trimmed.split('|');
    if (parts.length >= 3 && (parts[0] === 'browser' || parts[0] === 'desktop')) {
      const [lane, scopeKey, ...rest] = parts;
      const targetKey = rest.join('|');
      if (scopeKey && targetKey) return { lane, scopeKey, targetKey, key: trimmed };
    }
    return null;
  }
  if (!isPlainObj(input)) return null;
  if (
    typeof input.key === 'string' && typeof input.scopeKey === 'string' && typeof input.targetKey === 'string' &&
    (input.lane === 'browser' || input.lane === 'desktop') &&
    input.url === undefined && input.target === undefined && input.targetSpec === undefined && input.locator === undefined
  ) {
    return { ...input };
  }

  const lane = inferLane(input);
  if (!lane) return null;
  const normalizedTarget = normalizeTargetSpec(input.targetSpec ?? input.target ?? input.locator ?? input.querySpec ?? input);
  if (!normalizedTarget) return null;

  if (lane === 'browser') {
    const scope = normalizeBrowserScope(input);
    if (!scope) return null;
    return {
      lane: 'browser', origin: scope.origin, pathPattern: scope.pathPattern, scopeKey: scope.scopeKey,
      targetSpec: normalizedTarget.spec, targetKey: normalizedTarget.targetKey,
      key: `browser|${scope.scopeKey}|${normalizedTarget.targetKey}`,
    };
  }
  const appKey = normalizeDesktopAppKey(input);
  if (!appKey) return null;
  return {
    lane: 'desktop', appKey, scopeKey: appKey,
    targetSpec: normalizedTarget.spec, targetKey: normalizedTarget.targetKey,
    key: `desktop|${appKey}|${normalizedTarget.targetKey}`,
  };
}

// ---------------------------------------------------------------------------
// 3. Strict High-Stability Anchor Validation & Post-Hit Verification
// ---------------------------------------------------------------------------

const rejectAnchor = (reason, extra = {}) => ({ valid: false, reason, anchor: null, stabilityScore: 0, ...extra });
const hasCoordinateFields = (obj) => COORD_FIELDS.some((k) => obj[k] !== undefined);

function validateBrowserAnchor(rawAnchor) {
  const obj = typeof rawAnchor === 'string' ? { expr: rawAnchor.trim() } : rawAnchor;
  if (!isPlainObj(obj)) return rejectAnchor('invalid_anchor');

  const lowerStrategy = low(obj.strategy ?? obj.kind ?? obj.type);
  const expr = str(obj.expr) || str(obj.selector);
  if (COORD_STRATEGIES.has(lowerStrategy) || /^coord(?:inate)?s?:/i.test(expr)) return rejectAnchor('coordinates_forbidden');

  const hasSemantic = Boolean(expr || obj.testId || obj.dataTestId || obj.dataTest || obj.attr || obj.id || (obj.role && (obj.name || obj.ariaLabel)));
  if (!hasSemantic) {
    if (hasCoordinateFields(obj)) return rejectAnchor('coordinates_forbidden');
    const elId = str(obj.elementId);
    if (EPHEMERAL_UIA_RUNTIME_RE.test(elId)) return rejectAnchor('ephemeral_runtime_id_forbidden');
    if (EPHEMERAL_BROWSER_EL_ID_RE.test(elId)) return rejectAnchor('ephemeral_element_id_forbidden');
    return rejectAnchor('invalid_anchor');
  }
  if (expr && (EMBEDDED_UIA_RUNTIME_RE.test(expr) || EPHEMERAL_BROWSER_EL_ID_RE.test(expr))) return rejectAnchor('ephemeral_runtime_id_forbidden');
  if (expr && (expr.length > 240 || CONTROL_CHAR_RE.test(expr))) return rejectAnchor('invalid_selector');

  // 1) testAttr
  const explicitTestId = obj.testId ?? obj.dataTestId ?? obj.dataTest;
  const testAttrMatch = expr ? SINGLE_TEST_ATTR_RE.exec(expr) : null;
  if (lowerStrategy === 'testattr' || lowerStrategy === 'testid' || (!lowerStrategy && (explicitTestId !== undefined || testAttrMatch !== null))) {
    let attr = '', val = '';
    if (testAttrMatch) {
      attr = testAttrMatch[1].toLowerCase();
      val = unescapeCssToken(testAttrMatch[2] ?? testAttrMatch[3] ?? testAttrMatch[4] ?? '').trim();
    } else if (typeof obj.attr === 'string' && typeof obj.value === 'string') {
      attr = low(obj.attr); val = str(obj.value);
    } else if (typeof explicitTestId === 'string') {
      attr = obj.dataTest !== undefined && obj.testId === undefined && obj.dataTestId === undefined ? 'data-test' : 'data-testid';
      val = explicitTestId.trim();
    } else {
      return rejectAnchor('invalid_test_attr_anchor');
    }
    if (!ALLOWED_TEST_ATTRS.has(attr) || !val || val.length > 160 || CONTROL_CHAR_RE.test(val)) return rejectAnchor('invalid_test_attr_anchor');
    if (hasEphemeralUia(val)) return rejectAnchor('ephemeral_runtime_id_forbidden');
    if (isDynamicAnchorId(val) || /\d{5,}/.test(val)) return rejectAnchor('dynamic_id_forbidden');
    return {
      valid: true, reason: 'ok', stabilityScore: attr === 'data-testid' || attr === 'data-test' ? 95 : 92,
      anchor: { strategy: 'testAttr', attr, value: val, expr: `[${attr}="${escapeAttrValue(val)}"]` },
    };
  }

  // 2) aria role + exact name
  const ariaSlash = expr ? ARIA_SLASH_ROLE_RE.exec(expr) : null;
  const ariaRoleFirst = expr ? ARIA_ATTR_ROLE_FIRST_RE.exec(expr) : null;
  const ariaLabelFirst = expr ? ARIA_ATTR_LABEL_FIRST_RE.exec(expr) : null;
  if (lowerStrategy === 'aria' || (!lowerStrategy && (ariaSlash || ariaRoleFirst || ariaLabelFirst || (typeof obj.role === 'string' && (typeof obj.name === 'string' || typeof obj.ariaLabel === 'string'))))) {
    if (obj.exact === false) return rejectAnchor('aria_exact_name_required');
    let role = '', name = '';
    if (ariaSlash) {
      name = collapseWhitespace(ariaSlash[1]);
      role = low(ariaSlash[2] ?? ariaSlash[3] ?? ariaSlash[4]);
    } else if (ariaRoleFirst) {
      role = low(ariaRoleFirst[1] ?? ariaRoleFirst[2] ?? ariaRoleFirst[3]);
      name = collapseWhitespace(unescapeCssToken(ariaRoleFirst[4] ?? ariaRoleFirst[5] ?? ''));
    } else if (ariaLabelFirst) {
      name = collapseWhitespace(unescapeCssToken(ariaLabelFirst[1] ?? ariaLabelFirst[2] ?? ''));
      role = low(ariaLabelFirst[3] ?? ariaLabelFirst[4] ?? ariaLabelFirst[5]);
    } else {
      role = low(obj.role);
      name = collapseWhitespace(obj.name ?? obj.ariaLabel ?? '');
    }
    if (!role || !VALID_ROLE_RE.test(role) || !name || name.length > 120 || CONTROL_CHAR_RE.test(name)) return rejectAnchor('aria_role_and_exact_name_required');
    if (EMBEDDED_UIA_RUNTIME_RE.test(name) || EMBEDDED_UUID_RE.test(name) || DYNAMIC_TEXT_RE.test(name) || isDynamicCssClass(name)) return rejectAnchor('dynamic_text_forbidden');
    return { valid: true, reason: 'ok', stabilityScore: 88, anchor: { strategy: 'aria', role, name, exact: true, expr: `aria/${name}[role="${role}"]` } };
  }

  // 3) non-dynamic #id
  const singleId = expr ? SINGLE_ID_SELECTOR_RE.exec(expr) : null;
  if (lowerStrategy === 'id' || lowerStrategy === 'stableid' || (!lowerStrategy && (singleId !== null || typeof obj.id === 'string'))) {
    let rawId = '';
    if (singleId) rawId = unescapeCssToken(singleId[1]).trim();
    else if (typeof obj.id === 'string') rawId = unescapeCssToken(obj.id.trim().replace(/^#/, '')).trim();
    else if (expr && !expr.startsWith('#') && !/[\s>+~.#[\](),:"']/.test(expr)) rawId = unescapeCssToken(expr).trim();
    else return rejectAnchor('invalid_id_anchor');
    if (!rawId || rawId.length > 120 || CONTROL_CHAR_RE.test(rawId) || /[\s>+~.#[\](),:"']/.test(rawId)) return rejectAnchor('invalid_id_anchor');
    if (hasEphemeralUia(rawId)) return rejectAnchor('ephemeral_runtime_id_forbidden');
    if (isDynamicAnchorId(rawId)) return rejectAnchor('dynamic_id_forbidden');
    return { valid: true, reason: 'ok', stabilityScore: 85, anchor: { strategy: 'id', id: rawId, expr: `#${rawId}` } };
  }

  return rejectAnchor(expr && containsDynamicTokenInExpr(expr) ? 'dynamic_id_or_class_forbidden' : 'unsupported_browser_anchor_strategy');
}

function validateDesktopAnchor(rawAnchor) {
  if (typeof rawAnchor === 'string') {
    const text = rawAnchor.trim();
    if (!text) return rejectAnchor('invalid_anchor');
    if (hasEphemeralUia(text)) return rejectAnchor('ephemeral_runtime_id_forbidden');
    if (/^coord(?:inate)?s?:/i.test(text)) return rejectAnchor('coordinates_forbidden');
    return rejectAnchor('unsupported_desktop_anchor_strategy');
  }
  if (!isPlainObj(rawAnchor)) return rejectAnchor('invalid_anchor');

  const lowerStrategy = low(rawAnchor.strategy ?? rawAnchor.kind ?? rawAnchor.type);
  if (COORD_STRATEGIES.has(lowerStrategy)) return rejectAnchor('coordinates_forbidden');

  const rawAid = str(rawAnchor.automationId);
  const rawCt = str(rawAnchor.controlType);
  const rawName = typeof rawAnchor.name === 'string' ? collapseWhitespace(rawAnchor.name) : '';
  const hasCtName = Boolean(rawCt && rawName);

  if (
    hasEphemeralUia(rawAid) || EPHEMERAL_UIA_RUNTIME_RE.test(rawName) ||
    ((EPHEMERAL_UIA_RUNTIME_RE.test(str(rawAnchor.elementId)) || Boolean(str(rawAnchor.runtimeId))) && !rawAid && !hasCtName)
  ) {
    return rejectAnchor('ephemeral_runtime_id_forbidden');
  }
  if (!rawAid && !hasCtName) return rejectAnchor(hasCoordinateFields(rawAnchor) ? 'coordinates_forbidden' : 'unsupported_desktop_anchor_strategy');

  if (lowerStrategy === 'automationid' || lowerStrategy === 'uia_aid' || lowerStrategy === 'uia_aid_scoped' || (!lowerStrategy && Boolean(rawAid))) {
    if (!rawAid) return rejectAnchor('invalid_automation_id');
    if (isDynamicUiaAid(rawAid)) return rejectAnchor('dynamic_id_forbidden');
    const cleanCt = rawCt && VALID_CONTROL_TYPE_RE.test(rawCt) ? rawCt : null;
    return { valid: true, reason: 'ok', stabilityScore: cleanCt ? 94 : 92, anchor: { strategy: 'automationId', automationId: rawAid, ...(cleanCt ? { controlType: cleanCt } : {}) } };
  }
  if (lowerStrategy === 'controltype_name' || lowerStrategy === 'uia_name_type' || lowerStrategy === 'name_type' || lowerStrategy === 'controltype+name' || (!lowerStrategy && hasCtName)) {
    if (rawAnchor.exact === false) return rejectAnchor('desktop_exact_name_required');
    if (!rawCt || !VALID_CONTROL_TYPE_RE.test(rawCt) || !rawName || rawName.length > 120 || CONTROL_CHAR_RE.test(rawName) || LOCAL_PATH_RE.test(rawName)) {
      return rejectAnchor('control_type_and_exact_name_required');
    }
    if (EMBEDDED_UIA_RUNTIME_RE.test(rawName) || EMBEDDED_UUID_RE.test(rawName) || DYNAMIC_TEXT_RE.test(rawName) || isDynamicCssClass(rawName)) {
      return rejectAnchor('dynamic_text_forbidden');
    }
    return { valid: true, reason: 'ok', stabilityScore: 84, anchor: { strategy: 'controlType_name', controlType: rawCt, name: rawName, exact: true } };
  }
  return rejectAnchor('unsupported_desktop_anchor_strategy');
}

export function validateCacheableAnchor(anchor, lane, context = {}) {
  const normLane = low(lane);
  if (normLane !== 'browser' && normLane !== 'desktop') return rejectAnchor('invalid_lane');
  const risk = isSensitiveOrClassATarget({ ...context, anchor });
  if (risk.blocked) return rejectAnchor('sensitive_or_class_a', { category: risk.category, riskReason: risk.reason });
  const res = normLane === 'browser' ? validateBrowserAnchor(anchor) : validateDesktopAnchor(anchor);
  if (!res.valid) return res;
  const finalScore = fin(context.stabilityScore) ? Math.min(res.stabilityScore, Math.round(context.stabilityScore)) : res.stabilityScore;
  if (finalScore < 75) return rejectAnchor('stability_below_threshold', { stabilityScore: finalScore });
  return { valid: true, reason: 'ok', anchor: res.anchor, stabilityScore: finalScore };
}

function resolveHitTestAttrValue(hit, anchorAttr) {
  const attrs = isPlainObj(hit.attributes) ? hit.attributes : null;
  if (Object.hasOwn(hit, anchorAttr) && typeof hit[anchorAttr] === 'string') return hit[anchorAttr].trim();
  if (attrs && Object.hasOwn(attrs, anchorAttr) && typeof attrs[anchorAttr] === 'string') return attrs[anchorAttr].trim();
  if (isPlainObj(hit.testAttr)) {
    const ha = low(hit.testAttr.attr);
    return ha && ha !== anchorAttr ? null : (typeof hit.testAttr.value === 'string' ? hit.testAttr.value.trim() : null);
  }
  if (typeof hit.testAttrValue === 'string') {
    const hint = low(hit.testAttrName) || low(hit.testAttr);
    return hint && hint !== anchorAttr ? null : hit.testAttrValue.trim();
  }
  if (anchorAttr === 'data-testid') return str(hit.testId ?? hit.dataTestId) || null;
  if (anchorAttr === 'data-test' && typeof hit.dataTest === 'string') return hit.dataTest.trim();
  for (const other of ALLOWED_TEST_ATTRS) {
    if (other !== anchorAttr && (str(hit[other]) || str(attrs?.[other]))) return null;
  }
  return str(hit.testId ?? hit.dataTestId) || null;
}

// Authoritative Post-Hit Anchor Verification Helper (R15 P0 contract):
// Never narrow the caller's query before probing; verify strictly AFTER the unnarrowed
// query returns count === 1 whether the single matched hit still matches the cached anchor.
export function verifyMatchedAnchor(anchor, hit, lane) {
  if (!isPlainObj(anchor) || !isPlainObj(hit)) return false;
  const strategy = str(anchor.strategy);
  if (!strategy) return false;

  const normLane = lane === undefined || lane === null
    ? (DESKTOP_CACHEABLE_STRATEGIES.includes(strategy) ? 'desktop' : BROWSER_CACHEABLE_STRATEGIES.includes(strategy) ? 'browser' : '')
    : low(lane);
  if (normLane !== 'desktop' && normLane !== 'browser') return false;

  if (normLane === 'desktop') {
    if (strategy === 'automationId') {
      const aAid = str(anchor.automationId), hAid = str(hit.automationId);
      if (!aAid || !hAid || EPHEMERAL_UIA_RUNTIME_RE.test(aAid) || hAid !== aAid) return false;
      const aCt = low(anchor.controlType), hCt = low(hit.controlType);
      return !(aCt && hCt && hCt !== aCt);
    }
    if (strategy === 'controlType_name') {
      const aCt = low(anchor.controlType), aName = typeof anchor.name === 'string' ? collapseWhitespace(anchor.name) : '';
      const hCt = low(hit.controlType), hName = typeof hit.name === 'string' ? collapseWhitespace(hit.name) : '';
      return Boolean(aCt && aName && hCt === aCt && hName === aName);
    }
    return false;
  }

  if (strategy === 'aria') {
    const aRole = low(anchor.role), aName = typeof anchor.name === 'string' ? collapseWhitespace(anchor.name) : '';
    const hRole = low(hit.role);
    const hLabel = str(hit.ariaLabel) || str(hit.name) || str(hit.text);
    return Boolean(aRole && aName && hRole === aRole && collapseWhitespace(hLabel) === aName);
  }
  if (strategy === 'testAttr') {
    let aAttr = low(anchor.attr), aVal = str(anchor.value);
    if ((!aAttr || !aVal) && typeof anchor.expr === 'string') {
      const m = SINGLE_TEST_ATTR_RE.exec(anchor.expr.trim());
      if (m) {
        aAttr = aAttr || m[1].toLowerCase();
        aVal = aVal || unescapeCssToken(m[2] ?? m[3] ?? m[4] ?? '').trim();
      }
    }
    aAttr = aAttr || 'data-testid';
    if (!ALLOWED_TEST_ATTRS.has(aAttr) || !aVal) return false;
    return resolveHitTestAttrValue(hit, aAttr) === aVal;
  }
  if (strategy === 'id') {
    let aId = typeof anchor.id === 'string' ? unescapeCssToken(anchor.id.trim().replace(/^#/, '')).trim() : '';
    if (!aId && typeof anchor.expr === 'string') {
      const m = SINGLE_ID_SELECTOR_RE.exec(anchor.expr.trim());
      if (m) aId = unescapeCssToken(m[1]).trim();
    }
    if (!aId || EPHEMERAL_BROWSER_EL_ID_RE.test(aId)) return false;
    const attrs = isPlainObj(hit.attributes) ? hit.attributes : null;
    const hId = str(hit.domId) || str(hit.idAttr) || str(attrs?.id);
    return Boolean(hId && !EPHEMERAL_BROWSER_EL_ID_RE.test(hId) && hId === aId);
  }
  return false;
}

function matchesExpectedRow(expectRow, actualRow) {
  const expected = collapseWhitespace(expectRow).toLowerCase();
  if (!expected) return true;
  const actual = collapseWhitespace(typeof actualRow === 'string' ? actualRow : actualRow?.text ?? actualRow?.rowKey ?? '').toLowerCase();
  return Boolean(actual) && actual.includes(expected);
}

// ---------------------------------------------------------------------------
// 4. LiveLocatorCache (Bounded 500-entry LRU + 7d TTL + Fail-Closed Probing)
// ---------------------------------------------------------------------------

export class LiveLocatorCache {
  constructor({ maxEntries = LOCATOR_CACHE_DEFAULTS.maxEntries, ttlMs = LOCATOR_CACHE_DEFAULTS.ttlMs, now = Date.now } = {}) {
    this.maxEntries = Math.max(1, Math.trunc(Number(maxEntries) || LOCATOR_CACHE_DEFAULTS.maxEntries));
    this.ttlMs = Math.max(1, Math.trunc(Number(ttlMs) || LOCATOR_CACHE_DEFAULTS.ttlMs));
    this._now = typeof now === 'function' ? now : Date.now;
    this._entries = new Map();
    this._stats = {
      hits: 0, misses: 0, writes: 0, rejectedWrites: 0, taintBlockedWrites: 0,
      probeVerified: 0, probeEvictions: 0, mismatchEvictions: 0, scopeInvalidations: 0, ttlEvictions: 0, lruEvictions: 0,
    };
  }

  _resolveKey(keyInput) {
    return buildLocatorCacheKey(keyInput);
  }

  _evictOverflow() {
    while (this._entries.size > this.maxEntries) {
      const oldestKey = this._entries.keys().next().value;
      if (oldestKey === undefined) break;
      this._entries.delete(oldestKey);
      this._stats.lruEvictions += 1;
    }
  }

  pruneExpired({ now } = {}) {
    const nowTs = resolveNowMs(now, this._now);
    let evicted = 0;
    for (const [key, entry] of this._entries.entries()) {
      if (nowTs >= entry.expiresAt) {
        this._entries.delete(key);
        this._stats.ttlEvictions += 1;
        evicted += 1;
      }
    }
    return { evicted };
  }

  recordConfirmedHit(entryOrKey, maybePayloadOrOpts, maybeOpts) {
    let payload;
    let opts = isPlainObj(maybeOpts) ? maybeOpts : {};
    if (
      isPlainObj(maybePayloadOrOpts) &&
      (maybePayloadOrOpts.anchor !== undefined || maybePayloadOrOpts.matchCount !== undefined ||
        maybePayloadOrOpts.count !== undefined || maybePayloadOrOpts.confirmed !== undefined)
    ) {
      payload = typeof entryOrKey === 'string'
        ? { key: entryOrKey, ...maybePayloadOrOpts }
        : isPlainObj(entryOrKey)
          ? { ...entryOrKey, ...maybePayloadOrOpts }
          : { ...maybePayloadOrOpts };
      if (maybePayloadOrOpts.now !== undefined && opts.now === undefined) opts = { ...opts, now: maybePayloadOrOpts.now };
    } else {
      payload = isPlainObj(entryOrKey) ? entryOrKey : {};
      opts = isPlainObj(maybePayloadOrOpts) ? { ...maybePayloadOrOpts, ...opts } : opts;
    }

    const reject = (reason, extra = {}) => {
      this._stats.rejectedWrites += 1;
      return { cached: false, ok: false, reason, ...extra };
    };

    // M1 Taint Barrier: never allow poisoned/divergent/spoofed pages to seed locator anchors.
    const taintReasons = collectTaintBarrierReasons(payload, opts);
    if (taintReasons.length > 0) {
      this._stats.taintBlockedWrites += 1;
      return reject('taint_barrier_blocked', { tainted: true, taintReasons });
    }

    const matchCount = payload.matchCount !== undefined ? payload.matchCount : payload.count;
    if (matchCount !== 1) return reject('match_count_not_unique', { matchCount: matchCount ?? null });
    if (payload.confirmed !== true) return reject('not_confirmed');
    if (
      payload.ok === false || payload.verified === false || isHiddenOrOffscreen(payload) ||
      payload.stateMismatch === true || payload.rowMismatch === true ||
      payload.incomplete === true || payload.probeIncomplete === true || hasUnreadableGeometry(payload) ||
      (isPlainObj(payload.hit) && (isHiddenOrOffscreen(payload.hit) || hasUnreadableGeometry(payload.hit)))
    ) {
      return reject('unverified_or_mismatched');
    }

    const risk = isSensitiveOrClassATarget(payload);
    if (risk.blocked) return reject('sensitive_or_class_a', { category: risk.category, riskReason: risk.reason });

    const builtKey = typeof payload.key === 'string' && payload.lane === undefined && payload.url === undefined && payload.appKey === undefined
      ? this._resolveKey(payload.key)
      : this._resolveKey(payload);
    if (!builtKey) return reject('invalid_key');

    if (builtKey.targetKey) {
      let parsedTarget = builtKey.targetSpec;
      if (!parsedTarget) {
        try { parsedTarget = JSON.parse(builtKey.targetKey); } catch { parsedTarget = { text: builtKey.targetKey }; }
      }
      const keyRisk = isSensitiveOrClassATarget({ targetSpec: parsedTarget });
      if (keyRisk.blocked) return reject('sensitive_or_class_a', { category: keyRisk.category, riskReason: keyRisk.reason });
    }

    const anchorCheck = validateCacheableAnchor(payload.anchor, builtKey.lane, payload);
    if (!anchorCheck.valid) {
      return reject(anchorCheck.reason, {
        ...(anchorCheck.category ? { category: anchorCheck.category } : {}),
        ...(anchorCheck.riskReason ? { riskReason: anchorCheck.riskReason } : {}),
      });
    }

    const nowTs = resolveNowMs(opts.now ?? payload.now, this._now);
    this.pruneExpired({ now: nowTs });

    const existing = this._entries.get(builtKey.key);
    const sameAnchor = existing && JSON.stringify(existing.anchor) === JSON.stringify(anchorCheck.anchor);
    const record = {
      key: builtKey.key, lane: builtKey.lane, scopeKey: builtKey.scopeKey, origin: builtKey.origin ?? null,
      targetKey: builtKey.targetKey, anchor: cloneAnchor(anchorCheck.anchor), stabilityScore: anchorCheck.stabilityScore,
      hitCount: sameAnchor ? existing.hitCount : 0, verifiedCount: sameAnchor ? existing.verifiedCount : 0,
      recordedAt: nowTs, lastUsedAt: nowTs, expiresAt: nowTs + this.ttlMs,
    };

    if (existing) this._entries.delete(builtKey.key);
    this._entries.set(builtKey.key, record);
    this._evictOverflow();
    this._stats.writes += 1;

    return {
      cached: true, ok: true, key: record.key, scopeKey: record.scopeKey, lane: record.lane,
      anchor: cloneAnchor(record.anchor), stabilityScore: record.stabilityScore, expiresAt: record.expiresAt,
    };
  }

  lookup(keyInput, { now } = {}) {
    const builtKey = this._resolveKey(keyInput);
    if (!builtKey) { this._stats.misses += 1; return { hit: false, reason: 'invalid_key' }; }
    const entry = this._entries.get(builtKey.key);
    if (!entry) { this._stats.misses += 1; return { hit: false, reason: 'not_found' }; }
    const nowTs = resolveNowMs(now, this._now);
    if (nowTs >= entry.expiresAt) {
      this._entries.delete(builtKey.key);
      this._stats.ttlEvictions += 1;
      this._stats.misses += 1;
      return { hit: false, expired: true, reason: 'ttl_expired' };
    }
    this._entries.delete(builtKey.key);
    entry.hitCount += 1;
    entry.lastUsedAt = nowTs;
    this._entries.set(builtKey.key, entry);
    this._stats.hits += 1;

    return {
      hit: true, key: entry.key, scopeKey: entry.scopeKey, lane: entry.lane,
      anchor: cloneAnchor(entry.anchor), stabilityScore: entry.stabilityScore,
      hitCount: entry.hitCount, recordedAt: entry.recordedAt, expiresAt: entry.expiresAt,
    };
  }

  verifyOrEvict(keyInput, probeResult, { now } = {}) {
    const builtKey = this._resolveKey(keyInput);
    const lane = builtKey?.lane ?? 'browser';
    const fallbackAction = lane === 'desktop' ? 'find' : 'locate';
    const fail = (reason, extra = {}) => ({
      ok: false, verified: false, evicted: false, fallback: true, fallbackAction,
      stateMismatch: false, reason, reasons: [reason], key: builtKey?.key ?? null, ...extra,
    });
    if (!builtKey) return fail('invalid_key');

    const entry = this._entries.get(builtKey.key);
    const reasons = [];
    if (!isPlainObj(probeResult)) {
      reasons.push('invalid_probe_result');
    } else {
      const hitObj = isPlainObj(probeResult.hit) ? probeResult.hit : null;
      const count = probeResult.count !== undefined ? probeResult.count : probeResult.matchCount;
      if (count !== 1) reasons.push('count_mismatch');
      if (probeResult.incomplete === true || probeResult.probeIncomplete === true || probeResult.truncated === true || hitObj?.incomplete === true) {
        reasons.push('probe_incomplete');
      }
      if (probeResult.visible !== true || isHiddenOrOffscreen(probeResult) || isHiddenOrOffscreen(hitObj)) {
        reasons.push('not_visible');
      }
      if (hasUnreadableGeometry(probeResult) || (hitObj && hasUnreadableGeometry(hitObj))) {
        reasons.push('unreadable_geometry');
      }
      const explicitAnchorFail = probeResult.anchorMatches !== undefined && probeResult.anchorMatches !== true;
      const hitAnchorFail = probeResult.hit !== undefined && (!hitObj || (entry ? !verifyMatchedAnchor(entry.anchor, hitObj, lane) : false));
      if (probeResult.stateMismatch === true || probeResult.stateMatched === false || explicitAnchorFail || hitAnchorFail) {
        reasons.push('state_mismatch');
      }
      const hasExpectRow = probeResult.expectRow !== undefined && probeResult.expectRow !== null && String(probeResult.expectRow).trim() !== '';
      const rowConfirmed = probeResult.rowVerified === true || probeResult.rowMatched === true ||
        (probeResult.actualRow !== undefined && matchesExpectedRow(probeResult.expectRow, probeResult.actualRow));
      if (probeResult.rowMismatch === true || probeResult.rowMatched === false || probeResult.rowVerified === false || (hasExpectRow && !rowConfirmed)) {
        reasons.push('row_mismatch');
      }
      if (probeResult.ok === false || (probeResult.error !== undefined && probeResult.error !== null && probeResult.error !== '')) {
        reasons.push('probe_error');
      }
      if (collectTaintBarrierReasons(probeResult).length > 0) reasons.push('taint_barrier_blocked');
      if (isSensitiveOrClassATarget(probeResult).blocked) reasons.push('sensitive_or_class_a');
    }

    if (reasons.length > 0) {
      const existed = this._entries.delete(builtKey.key);
      if (existed) this._stats.probeEvictions += 1;
      return fail(reasons[0], {
        evicted: existed, stateMismatch: reasons.includes('state_mismatch'), reasons,
        advice: `Cached locator evicted (${reasons.join(', ')}); fall back to full ${fallbackAction}().`,
      });
    }
    if (!entry) return fail('not_found');

    const nowTs = resolveNowMs(now ?? probeResult.now, this._now);
    if (nowTs >= entry.expiresAt) {
      this._entries.delete(builtKey.key);
      this._stats.ttlEvictions += 1;
      return fail('ttl_expired', { evicted: true, expired: true });
    }

    this._entries.delete(builtKey.key);
    entry.verifiedCount += 1;
    entry.lastUsedAt = nowTs;
    this._entries.set(builtKey.key, entry);
    this._stats.probeVerified += 1;

    return {
      ok: true, verified: true, evicted: false, fallback: false, fallbackAction: null, stateMismatch: false,
      key: entry.key, scopeKey: entry.scopeKey, lane: entry.lane,
      anchor: cloneAnchor(entry.anchor), stabilityScore: entry.stabilityScore, hitCount: entry.hitCount,
    };
  }

  invalidateOnMismatch(keyInput, reason = 'transition_mismatch') {
    const builtKey = this._resolveKey(keyInput);
    if (!builtKey) return { ok: false, invalidated: false, evicted: false, key: null, reason };
    const existed = this._entries.delete(builtKey.key);
    if (existed) this._stats.mismatchEvictions += 1;
    return { ok: true, invalidated: existed, evicted: existed, key: builtKey.key, scopeKey: builtKey.scopeKey, reason };
  }

  invalidateScope(scopeInput, { includeOrigin = false } = {}) {
    if (!scopeInput) return { ok: false, evicted: 0, scopeKey: null };
    let matchExactScope = null;
    let matchOrigin = null;
    if (typeof scopeInput === 'string') {
      const trimmed = scopeInput.trim();
      if (/^https?:\/\//i.test(trimmed)) {
        const scope = normalizeBrowserScope(trimmed);
        if (scope) {
          if (/^https?:\/\/[^/?#]+$/i.test(trimmed) || includeOrigin) matchOrigin = scope.origin;
          else matchExactScope = scope.scopeKey;
        }
      } else {
        matchExactScope = normalizeDesktopAppKey(trimmed) || null;
      }
    } else if (isPlainObj(scopeInput)) {
      if (scopeInput.origin && !scopeInput.url && !scopeInput.pathname && !scopeInput.path) {
        matchOrigin = normalizeBrowserScope({ origin: scopeInput.origin, pathname: '/' })?.origin ?? null;
      } else if (scopeInput.url || scopeInput.origin || /^https?:\/\//i.test(str(scopeInput.scopeKey))) {
        const scope = normalizeBrowserScope(scopeInput);
        if (scope) {
          if (includeOrigin) matchOrigin = scope.origin;
          else matchExactScope = scope.scopeKey;
        }
      } else {
        matchExactScope = normalizeDesktopAppKey(scopeInput) || null;
      }
    }
    if (!matchExactScope && !matchOrigin) return { ok: false, evicted: 0, scopeKey: null };

    let evicted = 0;
    for (const [key, entry] of this._entries.entries()) {
      if ((matchOrigin && entry.origin === matchOrigin) || (matchExactScope && entry.scopeKey === matchExactScope)) {
        this._entries.delete(key);
        evicted += 1;
      }
    }
    if (evicted > 0) this._stats.scopeInvalidations += evicted;
    return { ok: true, evicted, scopeKey: matchOrigin ?? matchExactScope };
  }

  clear() {
    const cleared = this._entries.size;
    this._entries.clear();
    return { cleared };
  }

  getStats() {
    const totalLookups = this._stats.hits + this._stats.misses;
    const evictions = this._stats.probeEvictions + this._stats.mismatchEvictions +
      this._stats.scopeInvalidations + this._stats.ttlEvictions + this._stats.lruEvictions;
    return {
      size: this._entries.size, maxEntries: this.maxEntries, ttlMs: this.ttlMs,
      ...this._stats, evictions, hitRate: totalLookups > 0 ? this._stats.hits / totalLookups : 0,
    };
  }
}

export function createLiveLocatorCache(opts = {}) {
  return new LiveLocatorCache(opts);
}
