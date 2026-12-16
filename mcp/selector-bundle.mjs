// Five-dimensional SelectorBundle builder, selector stability scoring,
// Chinese IME composition guard, deterministic recording step compression,
// and two-tier input PII classification.
//
// Security invariant: SelectorBundle entries ALWAYS use `expr` (never a raw value field)
// so browser-side recorder checks retain zero raw-value property accesses.

export const IME_TRAILING_ENTER_WINDOW_MS = 40;
export const MAX_BUNDLE_ENTRIES = 6;
export const MAX_SHADOW_DEPTH = 6;
export const MAX_SELECTOR_EXPR_LEN = 300;

const STRATEGY_PRIORITY = Object.freeze({
  testAttr: 7,
  aria: 6,
  id: 5,
  pierce: 4,
  css: 3,
  xpath: 2,
  text: 1
});

export const DYNAMIC_ID_RE = /^(?:[0-9]+|ember\d+|react-[a-z0-9_-]+|:r[0-9a-z]+:|mui-[0-9]+|radix-[0-9a-z:-]+|headlessui-[0-9a-z:-]+|el-(?:id|popper|popover|tooltip|collapse|tab)-[0-9a-z_-]+|rc_(?:select|cascader|tree)_[0-9a-z_-]+|rc-tabs-[0-9a-z_-]+|ant-[a-z0-9_-]*\d{2,}|ng-[a-z0-9-]+|v-\d+|vue-[a-z0-9_-]*\d{2,}|n-[a-z0-9_-]*\d{3,}|__BVID__.*|[a-f0-9]{8,}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i;
export const HASH_SUFFIX_RE = /[_-](?:[a-f0-9]{6,}|(?=[a-z0-9]*\d)(?=[a-z0-9]*[a-z])[a-z0-9]{6,})$/i;

export const HASHED_CLASS_PATTERNS = [
  /^css-[a-z0-9]{4,}$/i,
  /^sc-[A-Za-z0-9]{5,}$/,
  /^jsx-\d{4,}$/,
  /^emotion-[a-z0-9]{4,}$/i,
  /^jss\d+$/i,
  /^data-v-[a-f0-9]{6,}$/i,
  /^_[A-Za-z0-9]{5,}$/,
  /^[A-Za-z][A-Za-z0-9-]*_[A-Za-z0-9]{5,}$/,
  HASH_SUFFIX_RE
];

export const TAILWIND_ARBITRARY_RE = /\[[^\]]+\]/;
export const TAILWIND_UTILITY_RE = /^(?:(?:sm|md|lg|xl|2xl|hover|focus|active|disabled|dark|group-hover):)*(?:flex|inline-flex|grid|block|inline-block|hidden|relative|absolute|fixed|sticky|items-[a-z]+|justify-[a-z]+|gap-\d+|space-[xy]-\d+|p[xytrbl]?-\d+|m[xytrbl]?-\d+|w-(?:\d+|full|auto|screen|\d+\/\d+)|h-(?:\d+|full|auto|screen)|min-[wh]-\S+|max-[wh]-\S+|text-(?:xs|sm|base|lg|xl|\dxl|[a-z]+-\d{2,3}|white|black)|font-(?:thin|light|normal|medium|semibold|bold|extrabold)|bg-(?:[a-z]+-\d{2,3}|white|black|transparent)|border(?:-[a-z0-9]+)?|rounded(?:-[a-z0-9]+)?|shadow(?:-[a-z0-9]+)?|opacity-\d+|cursor-[a-z-]+|transition(?:-[a-z]+)?|duration-\d+|overflow-[a-z-]+|z-\d+)$/;

const TIER_A_FIELD_RE = /\b(?:password|passwd|pwd|passcode|otp|one[-_ ]?time|totp|verification[-_ ]?code|pin|cvv|cvc|secret|token|cc-number|cc-csc|cc-exp|cc-name|credit[-_ ]?card|bank[-_ ]?card|card[-_ ]?num(?:ber)?|iban|id[-_ ]?card|ssn|passport)\b|密码|验证码|口令|密钥|银行卡|信用卡|卡号|身份证|证件号|护照号/i;
const EMAIL_FIELD_RE = /\b(?:e[-_ ]?mail)\b|邮箱|电子邮件/i;
const PHONE_FIELD_RE = /\b(?:phone|mobile|tel|telephone|cellphone)\b|手机|电话|联系电话/i;
const EMAIL_TEXT_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const CN_PHONE_TEXT_RE = /(?:^|[^\d])(?:\+?86[-\s]?)?1[3-9]\d{9}(?:$|[^\d])/;
const INTL_PHONE_TEXT_RE = /(?:^|[^\d])\+\d{1,3}[-\s]?\d{3,4}[-\s]?\d{3,4}(?:[-\s]?\d{2,4})?(?:$|[^\d])/;
const CN_ID_CARD_CANDIDATE_RE = /(?:^|[^\d])([1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx])(?:$|[^\dA-Za-z])/g;
const CN_ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const CN_ID_CHECK_CHARS = '10X98765432';

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
export const DYNAMIC_TEXT_RE =
  /[\(（]\s*\d+\s*[\)）]|\[\s*\d+\s*\]|\d{2,}|第\s*\d+\s*页|\bpage\s*\d+\b|\b\d+\s*\/\s*\d+\b|(?:待办|未读|消息|通知|提醒|共|已选|总数)\s*\d+|\d+\s*(?:条|项|个|封|人|次|笔|页|份)|\d{4}[-/.年]\d{1,2}(?:[-/.月]\d{1,2}[日号]?)?|\d{1,2}月\d{1,2}[日号]|\d{1,2}:\d{2}(?::\d{2})?|(?:刚刚|\d+\s*(?:秒|分钟|小时|天|周|个月)前)|[¥￥$€£]\s*\d+(?:\.\d+)?|\d+(?:\.\d+)?\s*(?:元|美元|港元|RMB|CNY|USD)/i;

export function isDynamicText(rawText) {
  const text = String(rawText ?? '').trim();
  if (!text) return false;
  return DYNAMIC_TEXT_RE.test(text);
}

// ---------------------------------------------------------------------------
// 1. IME composition event detection
// ---------------------------------------------------------------------------

export function isImeComposingEvent(evt, lastCompositionEndAt = 0, now = Date.now()) {
  if (!evt || typeof evt !== 'object') return false;
  if (
    evt.isComposing === true ||
    evt.isComposingActive === true ||
    evt.keyCode === 229 ||
    evt.which === 229 ||
    evt.key === 'Process'
  ) {
    return true;
  }
  if (evt.key === 'Enter' && Number.isFinite(lastCompositionEndAt) && lastCompositionEndAt > 0) {
    const current = Number.isFinite(now) ? now : Date.now();
    const delta = current - lastCompositionEndAt;
    if (delta >= 0 && delta <= IME_TRAILING_ENTER_WINDOW_MS) {
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// 2. Dynamic ID / class detection & selector stability scoring (0-100)
// ---------------------------------------------------------------------------

export function isDynamicId(rawId) {
  const id = String(rawId ?? '').trim();
  if (!id) return true;
  if (DYNAMIC_ID_RE.test(id)) return true;
  if (HASH_SUFFIX_RE.test(id)) return true;
  return false;
}

export function isDynamicClassName(rawClass) {
  const cls = String(rawClass ?? '').trim();
  if (!cls) return false;
  if (TAILWIND_ARBITRARY_RE.test(cls)) return true;
  for (const re of HASHED_CLASS_PATTERNS) {
    if (re.test(cls)) return true;
  }
  return false;
}

export function isTailwindUtilityClass(rawClass) {
  const cls = String(rawClass ?? '').trim();
  if (!cls) return false;
  return TAILWIND_ARBITRARY_RE.test(cls) || TAILWIND_UTILITY_RE.test(cls);
}

export function classifyStabilityTier(score) {
  const n = Number(score);
  if (!Number.isFinite(n) || n < 55) return 'fragile';
  if (n >= 75) return 'high';
  return 'medium';
}

function normalizeStrategy(raw) {
  const s = String(raw ?? '').trim();
  if (s === 'stableId' || s === 'id') return 'id';
  if (Object.hasOwn(STRATEGY_PRIORITY, s)) return s;
  return '';
}

export function detectSelectorStrategy(expr) {
  const text = String(expr ?? '').trim();
  if (!text) return 'css';
  if (/^pierce\//i.test(text) || text.includes('>>>')) return 'pierce';
  if (/^xpath\//i.test(text) || /^\/\/|^\(\/\//.test(text)) return 'xpath';
  if (/^aria\//i.test(text)) return 'aria';
  if (/^text(?:=|\/)/i.test(text)) return 'text';
  if (/^\[(?:data-testid|data-test|data-cy|data-qa|data-automation-id)=/i.test(text)) return 'testAttr';
  if (/^\[(?:role|aria-label)=/i.test(text) && /\[aria-label=/i.test(text)) return 'aria';
  if (/^#(?:\\.|[A-Za-z0-9_:-])+$/.test(text)) return 'id';
  return 'css';
}

function stripUnescapedAttrBlocks(selector) {
  let out = '';
  let inAttr = false;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (ch === '\\' && i + 1 < selector.length) {
      if (!inAttr) out += ch + selector[i + 1];
      i++;
      continue;
    }
    if (ch === '[') {
      inAttr = true;
      continue;
    }
    if (ch === ']' && inAttr) {
      inAttr = false;
      continue;
    }
    if (!inAttr) out += ch;
  }
  return out;
}

function extractCssClasses(selector) {
  const stripped = stripUnescapedAttrBlocks(selector);
  const classes = [];
  const re = /(?<!\\)\.((?:\\.|[A-Za-z0-9_-])+)/g;
  let match;
  while ((match = re.exec(stripped)) !== null) {
    const unescaped = match[1].replace(/\\(.)/g, '$1');
    if (unescaped) classes.push(unescaped);
  }
  return classes;
}

function extractCssIds(selector) {
  const stripped = stripUnescapedAttrBlocks(selector);
  const ids = [];
  const re = /(?<!\\)#((?:\\.|[A-Za-z0-9_:-])+)/g;
  let match;
  while ((match = re.exec(stripped)) !== null) {
    const unescaped = match[1].replace(/\\(.)/g, '$1');
    if (unescaped) ids.push(unescaped);
  }
  return ids;
}

function countShadowHops(expr) {
  const parts = String(expr ?? '').split('>>>');
  return parts.length > 1 ? Math.min(MAX_SHADOW_DEPTH, parts.length - 1) : 0;
}

function cssDepth(selector) {
  const cleaned = stripUnescapedAttrBlocks(selector).replace(/\s*[>+~]\s*/g, ' > ').trim();
  if (!cleaned) return 0;
  return cleaned.split(/\s*>\s*|\s+/).filter(Boolean).length;
}

function clampScore(n) {
  return Math.max(0, Math.min(100, Math.round(n)));
}

export function scoreSelectorStability(candidate) {
  const isString = typeof candidate === 'string';
  const expr = String(isString ? candidate : candidate?.expr ?? '').trim();
  const strategy = normalizeStrategy(isString ? '' : candidate?.strategy) || detectSelectorStrategy(expr);
  const unique = isString ? true : candidate?.unique !== false;
  const flags = new Set(Array.isArray(candidate?.volatileFlags) ? candidate.volatileFlags : []);

  if (!expr || expr.length > MAX_SELECTOR_EXPR_LEN || CONTROL_CHAR_RE.test(expr)) {
    flags.add('invalid_selector');
    return { score: 0, strategy, volatileFlags: [...flags], stability: 'fragile' };
  }

  let score = 50;

  switch (strategy) {
    case 'testAttr': {
      score = 95;
      const attrValMatch = /=\s*["']([^"']+)["']/.exec(expr);
      const attrVal = attrValMatch ? attrValMatch[1] : '';
      if (attrVal && (isDynamicId(attrVal) || /\d{5,}/.test(attrVal))) {
        flags.add('dynamic_id');
        score -= 35;
      }
      break;
    }

    case 'aria': {
      const hasRole = /\[role=/i.test(expr);
      score = hasRole ? 88 : 84;
      const labelPart = expr
        .replace(/^aria\//i, '')
        .replace(/\[role=[^\]]+\]/gi, '')
        .replace(/^\[aria-label="([^"]+)"\]$/i, '$1')
        .trim();
      if (DYNAMIC_TEXT_RE.test(labelPart)) {
        flags.add('dynamic_text');
        score -= 25;
      }
      if (labelPart.length > 40) {
        score -= 10;
      }
      break;
    }

    case 'id': {
      score = 85;
      const rawId = expr.startsWith('#') ? expr.slice(1).replace(/\\(.)/g, '$1') : expr;
      if (isDynamicId(rawId)) {
        flags.add('dynamic_id');
        score = 15;
      }
      break;
    }

    case 'pierce': {
      const hops = Math.max(1, Number.isInteger(candidate?.shadowDepth) ? candidate.shadowDepth : countShadowHops(expr));
      score = 80 - hops * 3;
      const inner = expr.replace(/^pierce\//i, '');
      const segments = inner.split('>>>').map((s) => s.trim()).filter(Boolean);
      for (const seg of segments) {
        applyCssVolatilityPenalties(seg, flags, (delta) => {
          score += delta;
        });
      }
      break;
    }

    case 'css': {
      const hasStableAttr = /\[(?:name|type|role|for|href|data-[a-z0-9-]+)=/i.test(expr);
      const classes = extractCssClasses(expr);
      const hasNth = /:nth-(?:of-type|child)\(/i.test(expr);
      if (hasStableAttr && !hasNth) {
        score = 74;
      } else if (classes.length > 0) {
        score = 68;
      } else if (hasNth) {
        score = 48;
      } else {
        score = 54;
      }
      applyCssVolatilityPenalties(expr, flags, (delta) => {
        score += delta;
      });
      break;
    }

    case 'xpath': {
      const body = expr.replace(/^xpath\//i, '');
      const hasAttrAnchor = /@(?:data-testid|data-test|data-cy|name|role|type|aria-label)\b/i.test(body);
      const posMatches = body.match(/\[\d+\]/g) ?? [];
      const depth = body.split(/\/+/).filter(Boolean).length;
      score = hasAttrAnchor ? 60 : 35;
      if (posMatches.length > 0) {
        flags.add('nth_position');
        score -= posMatches.length * 6;
      }
      if (depth > 3) {
        flags.add('deep_path');
        score -= 8;
      }
      if (!hasAttrAnchor || (depth > 3 && posMatches.length >= 2)) {
        score = Math.min(score, 38);
      }
      break;
    }

    case 'text': {
      flags.add('text_only');
      const body = expr.replace(/^text(?:=|\/)/i, '').trim();
      const hasDynamicText = DYNAMIC_TEXT_RE.test(body);
      if (body.length <= 12 && !hasDynamicText) {
        score = 55;
      } else {
        score = 40;
        if (hasDynamicText) flags.add('dynamic_text');
      }
      break;
    }

    default: {
      score = 45;
    }
  }

  if (!unique) {
    flags.add('non_unique');
    score -= 40;
  }

  const finalScore = clampScore(score);
  return {
    score: finalScore,
    strategy,
    volatileFlags: [...flags],
    stability: classifyStabilityTier(finalScore)
  };
}

function applyCssVolatilityPenalties(selector, flags, addDelta) {
  const classes = extractCssClasses(selector);
  const ids = extractCssIds(selector);
  let hasHashedClass = false;
  let tailwindCount = 0;
  let hasTailwindArbitrary = false;

  for (const id of ids) {
    if (isDynamicId(id)) {
      flags.add('dynamic_id');
      addDelta(-40);
    }
  }

  for (const cls of classes) {
    if (TAILWIND_ARBITRARY_RE.test(cls)) {
      hasTailwindArbitrary = true;
      hasHashedClass = true;
      tailwindCount++;
    } else if (isDynamicClassName(cls)) {
      hasHashedClass = true;
    } else if (isTailwindUtilityClass(cls)) {
      tailwindCount++;
    }
  }

  if (hasHashedClass) {
    flags.add('hashed_class');
    addDelta(-35);
  }
  if (hasTailwindArbitrary || tailwindCount >= 3) {
    flags.add('tailwind_utility');
    if (!hasHashedClass) addDelta(-25);
  }

  const nthMatches = selector.match(/:nth-(?:of-type|child)\(/gi) ?? [];
  if (nthMatches.length > 0) {
    flags.add('nth_position');
    addDelta(-6 * nthMatches.length);
  }

  if (cssDepth(selector) > 3) {
    flags.add('deep_path');
    addDelta(-8);
  }
}

// ---------------------------------------------------------------------------
// 3. Five-dimensional SelectorBundle builder (strictly `expr`, never a value field)
// ---------------------------------------------------------------------------

function normalizeCandidateInput(raw) {
  if (typeof raw === 'string') {
    const expr = raw.trim();
    return expr ? { expr, unique: true } : null;
  }
  if (Array.isArray(raw)) {
    const parts = raw.map((p) => (typeof p === 'string' ? p.trim() : '')).filter(Boolean);
    if (!parts.length) return null;
    if (parts.length === 1) {
      const expr = parts[0];
      return { expr, unique: true };
    }
    return {
      strategy: 'pierce',
      expr: `pierce/${parts.join(' >>> ')}`,
      unique: true,
      shadowDepth: Math.min(MAX_SHADOW_DEPTH, parts.length - 1),
      inShadowDom: true
    };
  }
  if (raw && typeof raw === 'object') {
    const expr = typeof raw.expr === 'string' ? raw.expr.trim() : '';
    if (!expr) return null;
    return {
      ...(raw.strategy ? { strategy: raw.strategy } : {}),
      expr,
      unique: raw.unique !== false,
      ...(Number.isInteger(raw.shadowDepth) ? { shadowDepth: raw.shadowDepth } : {}),
      ...(raw.inShadowDom === true ? { inShadowDom: true } : {}),
      ...(Array.isArray(raw.volatileFlags) ? { volatileFlags: raw.volatileFlags } : {})
    };
  }
  return null;
}

export function buildSelectorBundle(rawCandidates = [], options = {}) {
  const list = Array.isArray(rawCandidates) ? rawCandidates : [];
  const structuralOnly = options.structuralOnly === true;
  const scrubPii = options.scrubPii !== false;

  const byExpr = new Map();
  let inShadowDom = Boolean(options.inShadowDom);
  let shadowDepth = Number.isInteger(options.shadowDepth) ? Math.max(0, Math.min(MAX_SHADOW_DEPTH, options.shadowDepth)) : 0;

  for (const raw of list) {
    const cand = normalizeCandidateInput(raw);
    if (!cand) continue;
    if (cand.expr.length > MAX_SELECTOR_EXPR_LEN || CONTROL_CHAR_RE.test(cand.expr)) continue;

    const scored = scoreSelectorStability(cand);
    if (scored.volatileFlags.includes('invalid_selector')) continue;

    if (structuralOnly && (scored.strategy === 'testAttr' || scored.strategy === 'aria' || scored.strategy === 'text')) {
      continue;
    }
    if (scrubPii && scored.strategy === 'text' && containsPiiOrSecret(cand.expr)) {
      continue;
    }

    if (scored.strategy === 'pierce' || cand.inShadowDom || cand.expr.includes('>>>')) {
      inShadowDom = true;
      const hops = Math.max(1, Number.isInteger(cand.shadowDepth) ? cand.shadowDepth : countShadowHops(cand.expr));
      if (hops > shadowDepth) shadowDepth = Math.min(MAX_SHADOW_DEPTH, hops);
    }

    const entry = {
      strategy: scored.strategy,
      expr: cand.expr,
      score: scored.score,
      unique: cand.unique !== false,
      ...(scored.volatileFlags.length ? { volatileFlags: scored.volatileFlags } : {})
    };

    const existing = byExpr.get(entry.expr);
    if (!existing || entry.score > existing.score) {
      byExpr.set(entry.expr, entry);
    }
  }

  const entries = [...byExpr.values()]
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const pa = STRATEGY_PRIORITY[a.strategy] ?? 0;
      const pb = STRATEGY_PRIORITY[b.strategy] ?? 0;
      if (pb !== pa) return pb - pa;
      return a.expr.length - b.expr.length;
    })
    .slice(0, MAX_BUNDLE_ENTRIES);

  const bestScore = entries.length ? entries[0].score : 0;
  const stability = classifyStabilityTier(bestScore);

  return {
    version: 1,
    inShadowDom,
    shadowDepth: inShadowDom ? Math.max(1, shadowDepth) : 0,
    bestScore,
    stability,
    fragile: bestScore < 55,
    entries
  };
}

// ---------------------------------------------------------------------------
// 4. Deterministic 5-rule recorded step compression
// ---------------------------------------------------------------------------

function stepTimestamp(step) {
  if (Number.isFinite(step?.timestamp)) return step.timestamp;
  if (Number.isFinite(step?.at)) return step.at;
  return null;
}

function timeDeltaMs(prev, next) {
  const t1 = stepTimestamp(prev);
  const t2 = stepTimestamp(next);
  if (t1 === null || t2 === null) return 0;
  return t2 - t1;
}

function sameRoute(a, b) {
  return String(a?.expectedRoute ?? '') === String(b?.expectedRoute ?? '');
}

function selectorExprSet(step) {
  const set = new Set();
  if (typeof step?.selector === 'string' && step.selector.trim()) set.add(step.selector.trim());
  for (const fb of Array.isArray(step?.fallbackSelectors) ? step.fallbackSelectors : []) {
    if (typeof fb === 'string' && fb.trim()) set.add(fb.trim());
  }
  for (const entry of Array.isArray(step?.selectorBundle?.entries) ? step.selectorBundle.entries : []) {
    if (typeof entry?.expr === 'string' && entry.expr.trim()) set.add(entry.expr.trim());
  }
  return set;
}

function sameTarget(a, b) {
  if (!a || !b) return false;
  if (a.selector && b.selector && a.selector === b.selector) return true;
  if (a.labelFor && b.id && a.labelFor === b.id) return true;
  if (b.focusedFromLastClick === true) return true;
  const setA = selectorExprSet(a);
  const setB = selectorExprSet(b);
  for (const expr of setA) {
    if (setB.has(expr)) return true;
  }
  return false;
}

function isScrollStep(step) {
  return step?.type === 'scroll';
}

function scrollSign(n) {
  const v = Number(n ?? 0);
  if (v > 0) return 1;
  if (v < 0) return -1;
  return 0;
}

function isNoopStep(step) {
  if (!step || typeof step !== 'object' || Array.isArray(step)) return true;
  if (!step.type || step.type === 'noop') return true;
  if (step.type === 'blur' || step.type === 'focusout') return true;
  if (step.type === 'click' && step.noiseClick === true) return true;
  if (step.type === 'click' && /^(?:html|body)$/i.test(String(step.selector ?? '').trim()) && step.risky !== true && step.isSubmit !== true) {
    return true;
  }
  if (isScrollStep(step)) {
    const dx = Number(step.deltaX ?? 0);
    const dy = Number(step.deltaY ?? 0);
    if (dx === 0 && dy === 0) return true;
  }
  return false;
}

function isInputStep(step) {
  return step?.type === 'set_value' || step?.type === 'input';
}

function pickBetterBundle(a, b) {
  const sa = a?.selectorBundle?.bestScore ?? -1;
  const sb = b?.selectorBundle?.bestScore ?? -1;
  if (sb > sa) return b.selectorBundle;
  return a?.selectorBundle ?? b?.selectorBundle;
}

export function compressRecordedSteps(steps = [], options = {}) {
  if (!Array.isArray(steps) || !steps.length) return [];
  const clickInputWindowMs = Number.isFinite(options.clickInputWindowMs) ? options.clickInputWindowMs : 1500;
  const clickDebounceMs = Number.isFinite(options.clickDebounceMs) ? options.clickDebounceMs : 350;
  const microScrollMaxDelta = Number.isFinite(options.microScrollMaxDelta) ? options.microScrollMaxDelta : 400;
  const microScrollWindowMs = Number.isFinite(options.microScrollWindowMs) ? options.microScrollWindowMs : 1500;

  const out = [];

  for (const raw of steps) {
    // Rule 4 & Rule 2 (blur/focusout/noop/static noise click elimination)
    if (isNoopStep(raw)) continue;
    const step = { ...raw };
    const prev = out.length ? out[out.length - 1] : null;

    // Rule 2: deduplicate consecutive focus on same target
    if (step.type === 'focus') {
      if (prev && prev.type === 'focus' && sameRoute(prev, step) && sameTarget(prev, step)) {
        out[out.length - 1] = { ...prev, ...step };
        continue;
      }
      out.push(step);
      continue;
    }

    // Rule 1: click+input merge & redundant focus before input & consecutive set_value merge
    if (isInputStep(step)) {
      // Remove preceding redundant focus on same target
      while (out.length && out[out.length - 1].type === 'focus' && sameRoute(out[out.length - 1], step) && sameTarget(out[out.length - 1], step)) {
        out.pop();
      }
      const before = out.length ? out[out.length - 1] : null;
      // Merge preceding non-submit focus click (including generic interactive_click
      // on a <label>/input wrapper) on same target within window.
      const beforeSafeToMerge =
        before &&
        before.type === 'click' &&
        before.isSubmit !== true &&
        !before.producesArtifact &&
        (before.risky !== true || before.riskReason === 'interactive_click');
      if (
        beforeSafeToMerge &&
        sameRoute(before, step) &&
        sameTarget(before, step)
      ) {
        const dt = timeDeltaMs(before, step);
        if (dt >= 0 && dt <= clickInputWindowMs) {
          out.pop();
          // Also remove any focus directly preceding the merged click on the same target
          while (out.length && out[out.length - 1].type === 'focus' && sameRoute(out[out.length - 1], step) && sameTarget(out[out.length - 1], step)) {
            out.pop();
          }
          const mergedHints = before.semanticHints || step.semanticHints
            ? { ...(before.semanticHints ?? {}), ...(step.semanticHints ?? {}) }
            : undefined;
          const labelHint = step.labelHint || before.textHint;
          const bestBundle = pickBetterBundle(before, step);
          out.push({
            ...step,
            ...(labelHint && step.sensitive !== true ? { labelHint } : {}),
            ...(mergedHints ? { semanticHints: mergedHints } : {}),
            ...(bestBundle ? { selectorBundle: bestBundle } : {})
          });
          // Now also check if the new tail matches an earlier consecutive set_value
          if (out.length >= 2) {
            const cur = out[out.length - 1];
            const prev2 = out[out.length - 2];
            if (isInputStep(prev2) && sameRoute(prev2, cur) && sameTarget(prev2, cur)) {
              out.pop();
              out[out.length - 1] = mergeConsecutiveInputs(prev2, cur);
            }
          }
          continue;
        }
      }
      // Merge consecutive set_value on same target (never collapse artifact valueFrom with plain text inputs)
      if (
        before &&
        isInputStep(before) &&
        sameRoute(before, step) &&
        sameTarget(before, step) &&
        Boolean(before.valueFrom) === Boolean(step.valueFrom)
      ) {
        out[out.length - 1] = mergeConsecutiveInputs(before, step);
        continue;
      }
      out.push(step);
      continue;
    }

    // Rule 3: adjacent same-direction micro-scroll merge
    if (isScrollStep(step)) {
      if (prev && isScrollStep(prev) && sameRoute(prev, step) && String(prev.selector ?? 'window') === String(step.selector ?? 'window')) {
        const dt = timeDeltaMs(prev, step);
        const dx1 = Number(prev.deltaX ?? 0);
        const dy1 = Number(prev.deltaY ?? 0);
        const dx2 = Number(step.deltaX ?? 0);
        const dy2 = Number(step.deltaY ?? 0);
        const sameDirX = dx1 === 0 || dx2 === 0 || scrollSign(dx1) === scrollSign(dx2);
        const sameDirY = dy1 === 0 || dy2 === 0 || scrollSign(dy1) === scrollSign(dy2);
        const isMicro = Math.abs(dx2) <= microScrollMaxDelta && Math.abs(dy2) <= microScrollMaxDelta;
        if (sameDirX && sameDirY && isMicro && dt >= 0 && dt <= microScrollWindowMs) {
          const sumX = dx1 + dx2;
          const sumY = dy1 + dy2;
          if (sumX === 0 && sumY === 0) {
            out.pop();
          } else {
            out[out.length - 1] = {
              ...prev,
              ...step,
              deltaX: sumX,
              deltaY: sumY
            };
          }
          continue;
        }
      }
      out.push(step);
      continue;
    }

    // Rule 5: adjacent duplicate click debounce (within 350ms, detail===2 -> clickCount: 2)
    if (step.type === 'click') {
      if (prev && prev.type === 'click' && sameRoute(prev, step) && sameTarget(prev, step)) {
        const dt = timeDeltaMs(prev, step);
        if (dt >= 0 && dt <= clickDebounceMs) {
          const risky = prev.risky === true || step.risky === true;
          const isSubmit = prev.isSubmit === true || step.isSubmit === true;
          const riskReason = prev.riskReason || step.riskReason;
          const clickCount = step.detail === 2 || prev.clickCount === 2 || step.clickCount === 2 ? 2 : (prev.clickCount || step.clickCount || 1);
          const bestBundle = pickBetterBundle(prev, step);
          out[out.length - 1] = {
            ...prev,
            ...step,
            ...(clickCount === 2 ? { clickCount: 2 } : {}),
            ...(risky ? { risky: true, ...(riskReason ? { riskReason } : {}) } : {}),
            ...(isSubmit ? { isSubmit: true } : {}),
            ...(bestBundle ? { selectorBundle: bestBundle } : {})
          };
          continue;
        }
      }
      out.push(step);
      continue;
    }

    // Form submit immediately following click/keypress coalesces risk without weakening
    if (step.type === 'submit' && prev && (prev.type === 'click' || prev.type === 'keypress') && sameRoute(prev, step)) {
      const dt = timeDeltaMs(prev, step);
      if (dt >= 0 && dt <= clickInputWindowMs) {
        out[out.length - 1] = {
          ...prev,
          risky: true,
          isSubmit: true,
          riskReason: 'form_submit'
        };
        continue;
      }
    }

    // Deduplicate identical consecutive wait_for steps
    if (step.type === 'wait_for' && prev && prev.type === 'wait_for') {
      if (prev.urlPrefix && step.urlPrefix && prev.urlPrefix === step.urlPrefix && !prev.selector && !step.selector) {
        out[out.length - 1] = { ...prev, timeoutMs: Math.max(prev.timeoutMs ?? 0, step.timeoutMs ?? 0) || prev.timeoutMs };
        continue;
      }
      if (prev.selector && step.selector && prev.selector === step.selector && !prev.urlPrefix && !step.urlPrefix) {
        out[out.length - 1] = { ...prev, timeoutMs: Math.max(prev.timeoutMs ?? 0, step.timeoutMs ?? 0) || prev.timeoutMs };
        continue;
      }
    }

    // Rule 6 (desktop): desktop_launch(app=A) followed within 10s by desktop_activate_window(app=A)
    // merges into a single desktop_launch carrying waitForWindow.
    if (step.type === 'desktop_activate_window' && prev && prev.type === 'desktop_launch') {
      const sameApp = sameDesktopWindowApp(prev, step);
      const dt = timeDeltaMs(prev, step);
      if (sameApp && dt >= 0 && dt <= 10000) {
        const mergedWindow = step.windowSpec || prev.waitForWindow;
        out[out.length - 1] = {
          ...prev,
          ...(mergedWindow ? { waitForWindow: mergedWindow } : {})
        };
        continue;
      }
    }

    // Rule 7 (desktop): deduplicate consecutive desktop_activate_window targeting the same windowSpec.
    if (step.type === 'desktop_activate_window' && prev && prev.type === 'desktop_activate_window') {
      if (sameDesktopWindowSpec(prev.windowSpec, step.windowSpec)) {
        out[out.length - 1] = { ...prev, ...step };
        continue;
      }
    }

    // Rule 8 (desktop): desktop_click on an editable control followed within clickInputWindowMs
    // by desktop_set_value on the same control merges into desktop_set_value.
    if (step.type === 'desktop_set_value') {
      const before = out.length ? out[out.length - 1] : null;
      if (
        before &&
        before.type === 'desktop_click' &&
        before.isSubmit !== true &&
        isEditableDesktopControl(before) &&
        sameDesktopTarget(before, step)
      ) {
        const dt = timeDeltaMs(before, step);
        if (dt >= 0 && dt <= clickInputWindowMs) {
          out.pop();
          const bestUia = pickBetterUiaBundle(before, step);
          const labelHint = step.labelHint || before.textHint;
          out.push({
            ...step,
            ...(labelHint && step.sensitive !== true ? { labelHint } : {}),
            ...(bestUia ? { uiaBundle: bestUia } : {})
          });
          continue;
        }
      }
    }

    out.push(step);
  }

  return out;
}

function sameDesktopWindowApp(a, b) {
  const appA = String(a?.appKey || a?.windowSpec?.appKey || a?.processName || a?.windowSpec?.processName || '').toLowerCase();
  const appB = String(b?.appKey || b?.windowSpec?.appKey || b?.processName || b?.windowSpec?.processName || '').toLowerCase();
  if (appA && appB) return appA === appB;
  const procA = String(a?.processName || a?.windowSpec?.processName || '').toLowerCase();
  const procB = String(b?.processName || b?.windowSpec?.processName || '').toLowerCase();
  return Boolean(procA && procB && procA === procB);
}

function sameDesktopWindowSpec(a, b) {
  if (!a || !b) return false;
  const procA = String(a.processName ?? '').toLowerCase();
  const procB = String(b.processName ?? '').toLowerCase();
  if (!procA || procA !== procB) return false;
  const clsA = String(a.windowClass ?? '').toLowerCase();
  const clsB = String(b.windowClass ?? '').toLowerCase();
  if (clsA && clsB && clsA !== clsB) return false;
  const patA = String(a.titlePattern?.pattern ?? '');
  const patB = String(b.titlePattern?.pattern ?? '');
  if (patA && patB && patA !== patB) return false;
  return true;
}

function isEditableDesktopControl(step) {
  const ct = String(step?.uiaBundle?.signals?.controlType || step?.controlType || '').toLowerCase();
  return ct === 'edit' || ct === 'combobox' || ct === 'document';
}

function sameDesktopTarget(a, b) {
  if (!a || !b) return false;
  const wsA = a.windowSpec || a.uiaBundle?.windowSpec;
  const wsB = b.windowSpec || b.uiaBundle?.windowSpec;
  if (wsA && wsB && !sameDesktopWindowSpec(wsA, wsB)) return false;
  const sigA = a.uiaBundle?.signals || {};
  const sigB = b.uiaBundle?.signals || {};
  if (sigA.automationId && sigB.automationId && sigA.automationId === sigB.automationId) return true;
  if (
    sigA.controlType &&
    sigB.controlType &&
    sigA.controlType.toLowerCase() === sigB.controlType.toLowerCase() &&
    sigA.name &&
    sigB.name &&
    sigA.name === sigB.name
  ) {
    return true;
  }
  const exprA = a.uiaBundle?.entries?.[0]?.expr;
  const exprB = b.uiaBundle?.entries?.[0]?.expr;
  return Boolean(exprA && exprB && exprA === exprB);
}

function pickBetterUiaBundle(a, b) {
  const sa = a?.uiaBundle?.bestScore ?? -1;
  const sb = b?.uiaBundle?.bestScore ?? -1;
  if (sb > sa) return b.uiaBundle;
  return a?.uiaBundle ?? b?.uiaBundle;
}

function mergeConsecutiveInputs(prev, next) {
  const sensitive = prev.sensitive === true || next.sensitive === true;
  const bestBundle = pickBetterBundle(prev, next);
  const merged = {
    ...prev,
    ...next,
    ...(next.valueFrom ? { valueFrom: next.valueFrom } : { inputKey: prev.inputKey ?? next.inputKey }),
    sensitive,
    ...(bestBundle ? { selectorBundle: bestBundle } : {})
  };
  if (merged.valueFrom) {
    delete merged.inputKey;
  }
  if (sensitive) {
    delete merged.labelHint;
  }
  return merged;
}

// ---------------------------------------------------------------------------
// 5. Two-tier input PII classification (Luhn card, Chinese ID card, email, phone)
// ---------------------------------------------------------------------------

export function isValidLuhnCard(text) {
  const raw = String(text ?? '');
  const matches = raw.match(/(?:^|[^\d])(\d(?:[\s-]?\d){12,18})(?:$|[^\d])/g);
  if (!matches) return false;
  for (const chunk of matches) {
    const digits = chunk.replace(/\D/g, '');
    if (digits.length < 13 || digits.length > 19) continue;
    if (/^(\d)\1+$/.test(digits)) continue;
    let sum = 0;
    let alt = false;
    for (let i = digits.length - 1; i >= 0; i--) {
      let n = digits.charCodeAt(i) - 48;
      if (alt) {
        n *= 2;
        if (n > 9) n -= 9;
      }
      sum += n;
      alt = !alt;
    }
    if (sum % 10 === 0) return true;
  }
  return false;
}

export function isValidChineseIdCard(text) {
  const raw = String(text ?? '');
  CN_ID_CARD_CANDIDATE_RE.lastIndex = 0;
  let match;
  while ((match = CN_ID_CARD_CANDIDATE_RE.exec(raw)) !== null) {
    const id = match[1].toUpperCase();
    const year = Number(id.slice(6, 10));
    const month = Number(id.slice(10, 12));
    const day = Number(id.slice(12, 14));
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCFullYear() !== year || date.getUTCMonth() + 1 !== month || date.getUTCDate() !== day) {
      continue;
    }
    let sum = 0;
    for (let i = 0; i < 17; i++) {
      sum += (id.charCodeAt(i) - 48) * CN_ID_WEIGHTS[i];
    }
    if (CN_ID_CHECK_CHARS[sum % 11] === id[17]) {
      return true;
    }
  }
  return false;
}

export function containsPiiOrSecret(text) {
  const raw = String(text ?? '');
  if (!raw) return false;
  return (
    isValidLuhnCard(raw) ||
    isValidChineseIdCard(raw) ||
    EMAIL_TEXT_RE.test(raw) ||
    CN_PHONE_TEXT_RE.test(raw) ||
    INTL_PHONE_TEXT_RE.test(raw)
  );
}

export function scrubTextHintForPii(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return undefined;
  if (isValidLuhnCard(raw) || isValidChineseIdCard(raw)) return undefined;
  let scrubbed = raw
    .replace(new RegExp(EMAIL_TEXT_RE.source, 'g'), '[masked:email]')
    .replace(/(?:\+?86[-\s]?)?1[3-9]\d{9}/g, '[masked:phone]');
  scrubbed = scrubbed.replace(CONTROL_CHAR_RE, '').replace(/\s+/gu, ' ').trim();
  return scrubbed || undefined;
}

export function classifyInputPii(fieldMeta = {}) {
  if (!fieldMeta || typeof fieldMeta !== 'object') {
    return { tier: 'none', sensitive: false, structuralOnly: false, requireBarrier: false, piiMask: null };
  }

  const inputType = String(fieldMeta.inputType ?? fieldMeta.type ?? '').toLowerCase().trim();
  const acTokens = String(fieldMeta.autocomplete ?? '').toLowerCase().trim().split(/\s+/).filter(Boolean);
  const combinedMeta = [
    fieldMeta.name,
    fieldMeta.id,
    fieldMeta.ariaLabel,
    fieldMeta.placeholder,
    fieldMeta.labelHint,
    fieldMeta.textHint,
    fieldMeta.selector
  ]
    .filter(Boolean)
    .join(' ');
  const textToScan = [combinedMeta, fieldMeta.sampleText].filter(Boolean).join(' ');

  // Tier A: high-risk credentials, OTP, Luhn bank card, Chinese ID card -> barrier + structuralOnly
  if (inputType === 'password' || inputType === 'hidden') {
    return { tier: 'A', sensitive: true, structuralOnly: true, requireBarrier: true, reason: 'password', piiMask: null };
  }
  if (
    acTokens.some(
      (tok) => tok === 'current-password' || tok === 'new-password' || tok === 'one-time-code' || tok.startsWith('cc-')
    )
  ) {
    const reason = acTokens.includes('one-time-code')
      ? 'otp'
      : acTokens.some((tok) => tok.startsWith('cc-'))
        ? 'payment_card'
        : 'password';
    return { tier: 'A', sensitive: true, structuralOnly: true, requireBarrier: true, reason, piiMask: null };
  }
  if (isValidChineseIdCard(textToScan)) {
    return { tier: 'A', sensitive: true, structuralOnly: true, requireBarrier: true, reason: 'id_card', piiMask: null };
  }
  if (isValidLuhnCard(textToScan)) {
    return { tier: 'A', sensitive: true, structuralOnly: true, requireBarrier: true, reason: 'payment_card', piiMask: null };
  }
  if (TIER_A_FIELD_RE.test(combinedMeta)) {
    return { tier: 'A', sensitive: true, structuralOnly: true, requireBarrier: true, reason: 'credential', piiMask: null };
  }

  // Tier B: personal contact info (email / phone) -> piiMask
  if (inputType === 'email' || acTokens.includes('email') || EMAIL_FIELD_RE.test(combinedMeta) || EMAIL_TEXT_RE.test(textToScan)) {
    return { tier: 'B', sensitive: false, structuralOnly: false, requireBarrier: false, piiMask: 'email' };
  }
  if (
    inputType === 'tel' ||
    acTokens.some((tok) => tok === 'tel' || tok.startsWith('tel-')) ||
    PHONE_FIELD_RE.test(combinedMeta) ||
    CN_PHONE_TEXT_RE.test(textToScan) ||
    INTL_PHONE_TEXT_RE.test(textToScan)
  ) {
    return { tier: 'B', sensitive: false, structuralOnly: false, requireBarrier: false, piiMask: 'phone' };
  }

  return { tier: 'none', sensitive: false, structuralOnly: false, requireBarrier: false, piiMask: null };
}

// ---------------------------------------------------------------------------
// 6. Desktop 7-signal UiaSelectorBundle, stability scoring & candidate matching
// ---------------------------------------------------------------------------

const UIA_STRATEGY_PRIORITY = Object.freeze({
  uia_aid_scoped: 8,
  uia_aid: 7,
  uia_ancestor_name: 6,
  uia_class_name: 5,
  uia_name_type: 4,
  uia_ancestor_class: 3,
  uia_class_type: 2,
  uia_pattern_ordinal: 1
});

const UIA_DYNAMIC_AID_RE = /^(?:\d+|(?:item|row|cell|node|control|element|autoid|part|pane|window|tab|btn|edit|list)[_-]?\d{2,}|[a-f0-9]{8,}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}|:r[0-9a-z]+:|rc_select_[0-9a-z_-]+|radix-[0-9a-z:-]+|mui-[0-9]+|hwndwrapper\[.*\]|windowsforms10\..+)$/i;
const WINFORMS_CLASS_RE = /^WindowsForms10\.(.+?)\.app(?:\.[0-9a-f_r]+)+$/i;
const WPF_HWND_WRAPPER_RE = /^HwndWrapper\[([^;\]]+);;[0-9a-f-]{6,}\]$/i;
const ATL_MFC_CLASS_RE = /^Afx:[0-9A-Fa-f]{6,}(?::[0-9A-Fa-f]+)*$/;
const DYNAMIC_HEX_CLASS_SUFFIX_RE = /[_-][0-9a-f]{8,}$/i;
const GENERIC_WINDOW_CLASSES = new Set([
  'chrome_widgetwin_1',
  'chrome_widgetwin_0',
  'applicationframewindow',
  'hwndwrapper',
  'afx:volatile',
  'qwindowicon'
]);
const ALLOWED_UIA_PATTERNS = new Set([
  'Invoke',
  'Value',
  'SelectionItem',
  'Toggle',
  'ExpandCollapse',
  'Text',
  'Scroll',
  'ScrollItem',
  'Window',
  'Grid',
  'GridItem',
  'Table',
  'TableItem',
  'RangeValue',
  'Transform',
  'Dock',
  'LegacyIAccessible'
]);
const UIA_PATTERN_CANONICAL = new Map([...ALLOWED_UIA_PATTERNS].map((p) => [p.toLowerCase(), p]));
const LOCAL_PATH_FRAGMENT_RE = /(?:file:\/\/[^\s"'<>]+|[A-Za-z]:[\\/][^\s"'<>|*?]*|\\\\[^\\\s"'<>]+\\[^\s"'<>|*?]*|(?:^|(?<=[\s"'(\[]))\/(?:Users|home)\/[^\s"'<>)\]]*)/gi;
const LOCAL_PATH_DETECT_RE = /(?:file:\/\/|[A-Za-z]:[\\/]|\\\\[^\\\s]+\\|(?:^|[\s"'(\[])\/(?:Users|home)\/)/i;
const ACCELERATOR_SUFFIX_RE = /\s*\((?:&[A-Za-z0-9]|[A-Za-z])\)\s*$/;
const DYNAMIC_COUNT_TEXT_RE = DYNAMIC_TEXT_RE;
const CJK_CHAR_RE = /[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7af]/;
const KNOWN_DESKTOP_APP_SUFFIX_RE =
  /^(?:wps(?:\s*(?:文字|表格|演示|office))?|excel|word|powerpoint|outlook|notepad(?:\+\+)?|chrome|edge|firefox|code|vscode|photoshop|illustrator|teams|slack|dingtalk|wechat|feishu|lark|notion|obsidian|acrobat|pdf|记事本|微信|企业微信|钉钉|飞书|腾讯会议|浏览器|[A-Z]{2,8})$/i;
const TRAILING_PARENS_TITLE_RE = /^(.*?)(?:\s*[\(（][^()（）]{1,40}[\)）]\s*)+$/;
const FILE_EXT_SUFFIX_RE = /\.[a-z0-9]{1,5}$/i;
const DYNAMIC_FILENAME_SEGMENT_RE =
  /^(?:\d+|v\d+(?:\.\d+)*|20\d{2}(?:q[1-4])?|r\d+|copy|副本)$/i;

function sanitizeDesktopProcessName(raw) {
  let text = String(raw ?? '').trim();
  if (!text) return '';
  text = text.replace(/^win:/i, '');
  const parts = text.split(/[\\/]/);
  let base = (parts[parts.length - 1] ?? '').trim();
  base = base.replace(/\.exe$/i, '').replace(/[\x00-\x1f\x7f]/g, '').trim().toLowerCase();
  if (!base || base.length > 100 || LOCAL_PATH_DETECT_RE.test(base)) return '';
  return base;
}

function scrubDesktopText(raw, maxLen = 100) {
  const input = String(raw ?? '').normalize('NFC').replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  if (!input) return '';
  if (isValidLuhnCard(input) || isValidChineseIdCard(input)) return '';
  let cleaned = input
    .replace(LOCAL_PATH_FRAGMENT_RE, ' ')
    .replace(new RegExp(EMAIL_TEXT_RE.source, 'g'), ' ')
    .replace(/(?:\+?86[-\s]?)?1[3-9]\d{9}/g, ' ')
    .replace(/\+\d{1,3}[-\s]?\d{3,4}[-\s]?\d{3,4}(?:[-\s]?\d{2,4})?/g, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!cleaned || LOCAL_PATH_DETECT_RE.test(cleaned) || containsPiiOrSecret(cleaned)) return '';
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trim() : cleaned;
}

function stripUiaAccelerator(text) {
  return String(text ?? '').replace(ACCELERATOR_SUFFIX_RE, '').replace(/\s+/gu, ' ').trim();
}

export function isDynamicUiaAutomationId(rawId) {
  const id = String(rawId ?? '').trim();
  if (!id) return true;
  if (UIA_DYNAMIC_AID_RE.test(id)) return true;
  if (isDynamicId(id)) return true;
  return false;
}

export function normalizeDesktopClassName(rawClass) {
  const raw = String(rawClass ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!raw || raw.length > 160 || LOCAL_PATH_DETECT_RE.test(raw)) {
    return { raw: '', normalized: '', isDynamic: false, volatileKind: null };
  }
  const wfMatch = WINFORMS_CLASS_RE.exec(raw);
  if (wfMatch) {
    return {
      raw,
      normalized: `WindowsForms10.${wfMatch[1]}.app`,
      isDynamic: true,
      volatileKind: 'winforms_dynamic'
    };
  }
  const wpfMatch = WPF_HWND_WRAPPER_RE.exec(raw);
  if (wpfMatch) {
    return {
      raw,
      normalized: `HwndWrapper[${wpfMatch[1]}]`,
      isDynamic: true,
      volatileKind: 'wpf_hwnd_wrapper'
    };
  }
  if (ATL_MFC_CLASS_RE.test(raw)) {
    return {
      raw,
      normalized: 'Afx:volatile',
      isDynamic: true,
      volatileKind: 'atl_mfc_volatile'
    };
  }
  if (DYNAMIC_HEX_CLASS_SUFFIX_RE.test(raw)) {
    return {
      raw,
      normalized: raw.replace(DYNAMIC_HEX_CLASS_SUFFIX_RE, ''),
      isDynamic: true,
      volatileKind: 'hashed_class'
    };
  }
  return { raw, normalized: raw, isDynamic: false, volatileKind: null };
}

export function buildWindowTitlePattern(rawTitleOrPattern) {
  if (!rawTitleOrPattern) return null;

  if (typeof rawTitleOrPattern === 'object' && !Array.isArray(rawTitleOrPattern)) {
    const mode = ['exact', 'startsWith', 'endsWith', 'contains'].includes(rawTitleOrPattern.mode)
      ? rawTitleOrPattern.mode
      : 'contains';
    const rawPat = rawTitleOrPattern.pattern ?? rawTitleOrPattern.text ?? rawTitleOrPattern.value ?? '';
    const rawStr = String(rawPat);
    if (LOCAL_PATH_DETECT_RE.test(rawStr) || containsPiiOrSecret(rawStr)) {
      const scrubbed = scrubDesktopText(rawStr, 80);
      if (!scrubbed) return null;
      return { mode, pattern: scrubbed };
    }
    const cleanPat = rawStr.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 80);
    if (!cleanPat.trim()) return null;
    return { mode, pattern: cleanPat };
  }

  const rawTitle = String(rawTitleOrPattern).replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!rawTitle) return null;

  for (const sep of [' - ', ' — ', ' – ', ' | ']) {
    const idx = rawTitle.lastIndexOf(sep);
    if (idx >= 0) {
      const suffixRaw = rawTitle.slice(idx + sep.length).trim();
      const suffix = scrubDesktopText(suffixRaw, 60);
      if (suffix && !DYNAMIC_COUNT_TEXT_RE.test(suffix) && !/\.[a-z0-9]{1,5}$/i.test(suffix)) {
        return { mode: 'endsWith', pattern: `${sep}${suffix}` };
      }
      const prefixRaw = rawTitle.slice(0, idx).replace(/^\*\s*/, '').trim();
      const prefix = scrubDesktopText(prefixRaw, 60);
      if (prefix && !DYNAMIC_COUNT_TEXT_RE.test(prefix) && !/\.[a-z0-9]{1,5}$/i.test(prefix)) {
        return { mode: 'startsWith', pattern: `${prefix}${sep}` };
      }
    }
  }

  const cleaned = scrubDesktopText(rawTitle.replace(/^\*\s*/, ''), 80)
    .replace(/\s*[\(（]\d+[\)）]\s*$/, '')
    .trim();
  if (!cleaned) return null;

  // Compact separators common in CJK titles, e.g. "文档-WPS", "计划书—WPS文字", "草稿|Notion".
  for (const sep of ['—', '–', '|', '-']) {
    const idx = cleaned.lastIndexOf(sep);
    if (idx <= 0 || idx >= cleaned.length - sep.length) continue;
    const leftRaw = cleaned.slice(0, idx).trim();
    const rightRaw = cleaned.slice(idx + sep.length).trim();
    if (!leftRaw || !rightRaw) continue;
    if (DYNAMIC_COUNT_TEXT_RE.test(rightRaw) || FILE_EXT_SUFFIX_RE.test(rightRaw)) continue;
    // Avoid splitting hyphenated dates or plain English kebab-case words unless CJK or known app suffix.
    const isStrongSep = sep !== '-' || CJK_CHAR_RE.test(leftRaw) || CJK_CHAR_RE.test(rightRaw) || KNOWN_DESKTOP_APP_SUFFIX_RE.test(rightRaw);
    if (isStrongSep && rightRaw.length >= 2) {
      return { mode: 'endsWith', pattern: `${sep}${rightRaw}` };
    }
  }

  // Parenthesized dynamic context suffix, e.g. "微信 (张三)", "企业微信（财务群）".
  const parensMatch = TRAILING_PARENS_TITLE_RE.exec(cleaned);
  if (parensMatch) {
    const prefix = parensMatch[1].trim();
    if (prefix.length >= 2 && !DYNAMIC_COUNT_TEXT_RE.test(prefix) && !FILE_EXT_SUFFIX_RE.test(prefix)) {
      return { mode: 'startsWith', pattern: prefix };
    }
  }

  // Underscore / filename titles with dynamic year/date/version suffixes, e.g. "报表_2026.xlsx".
  if (FILE_EXT_SUFFIX_RE.test(cleaned) || DYNAMIC_COUNT_TEXT_RE.test(cleaned)) {
    const cleanedLower = cleaned.toLowerCase();
    const isVerbatimSubstring = (candidate) =>
      typeof candidate === 'string' && candidate.length >= 2 && cleanedLower.includes(candidate.toLowerCase());
    const withoutExt = cleaned.replace(FILE_EXT_SUFFIX_RE, '').trim();
    if (withoutExt.includes('_') || FILE_EXT_SUFFIX_RE.test(cleaned)) {
      const stableSegments = withoutExt
        .split(/[_\s]+/)
        .map((seg) => seg.replace(new RegExp(DYNAMIC_COUNT_TEXT_RE.source, 'gi'), '').replace(/^[-_.]+|[-_.]+$/g, '').trim())
        .filter((seg) => seg && !DYNAMIC_FILENAME_SEGMENT_RE.test(seg) && !DYNAMIC_COUNT_TEXT_RE.test(seg));
      const joined = stableSegments.join('_').trim();
      if (isVerbatimSubstring(joined)) {
        return { mode: 'contains', pattern: joined };
      }
      const longestSeg = stableSegments
        .filter((seg) => isVerbatimSubstring(seg))
        .sort((a, b) => b.length - a.length)[0];
      if (longestSeg) {
        return { mode: 'contains', pattern: longestSeg };
      }
      return null;
    }
    const stablePart = cleaned
      .replace(new RegExp(DYNAMIC_COUNT_TEXT_RE.source, 'gi'), ' ')
      .replace(/\s+/gu, ' ')
      .trim();
    if (isVerbatimSubstring(stablePart)) {
      return { mode: 'contains', pattern: stablePart };
    }
    // Dynamic token sat in the middle of the title (e.g. "Report 2026 Draft" or "Fixture 6d56bf"):
    // pick the longest contiguous static chunk that actually occurs verbatim inside `cleaned`.
    const chunks = cleaned
      .split(new RegExp(DYNAMIC_COUNT_TEXT_RE.source, 'gi'))
      .map((chunk) => chunk.replace(/^[\s\-_|/:]+|[\s\-_|/:]+$/g, '').trim())
      .filter((chunk) => isVerbatimSubstring(chunk))
      .sort((a, b) => b.length - a.length);
    if (chunks.length > 0) {
      return { mode: 'contains', pattern: chunks[0] };
    }
    return null;
  }
  return { mode: 'exact', pattern: cleaned };
}

function normalizeUiaPatterns(rawPatterns) {
  if (!Array.isArray(rawPatterns)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawPatterns) {
    const text = String(item ?? '').trim().replace(/pattern$/i, '');
    if (!text) continue;
    const canonical = UIA_PATTERN_CANONICAL.get(text.toLowerCase());
    if (canonical && !seen.has(canonical)) {
      seen.add(canonical);
      out.push(canonical);
    }
  }
  return out.sort();
}

function normalizeUiaRect(rawRect) {
  if (!rawRect) return null;
  let arr;
  if (Array.isArray(rawRect) && rawRect.length === 4) {
    arr = rawRect.map(Number);
  } else if (typeof rawRect === 'object') {
    const x = rawRect.rx ?? rawRect.x;
    const y = rawRect.ry ?? rawRect.y;
    const w = rawRect.rw ?? rawRect.w ?? rawRect.width;
    const h = rawRect.rh ?? rawRect.h ?? rawRect.height;
    arr = [Number(x), Number(y), Number(w), Number(h)];
  } else {
    return null;
  }
  if (!arr.every((n) => Number.isFinite(n))) return null;
  // Reject absolute screen pixel rectangles (must be normalized within [0, 1]).
  if (arr[0] < -0.05 || arr[0] > 1.05 || arr[1] < -0.05 || arr[1] > 1.05 || arr[2] <= 0 || arr[2] > 1.05 || arr[3] <= 0 || arr[3] > 1.05) {
    return null;
  }
  return arr.map((n) => Math.round(Math.max(0, Math.min(1, n)) * 10000) / 10000);
}

function sanitizeAncestorSig(rawAncestors, { structuralOnly = false } = {}) {
  if (!Array.isArray(rawAncestors)) return [];
  const out = [];
  for (const raw of rawAncestors.slice(0, 3)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const controlType = scrubDesktopText(raw.controlType || raw.type || '', 40);
    const aidRaw = String(raw.automationId ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim();
    const aidClean = aidRaw && !LOCAL_PATH_DETECT_RE.test(aidRaw) && !containsPiiOrSecret(aidRaw) ? aidRaw.slice(0, 80) : '';
    const aidStatic = aidClean && !isDynamicUiaAutomationId(aidClean) ? aidClean : '';
    const nameClean = structuralOnly ? '' : stripUiaAccelerator(scrubDesktopText(raw.name || raw.nameHint || '', 60));
    const clsInfo = normalizeDesktopClassName(raw.className);
    if (!controlType && !aidStatic && !nameClean && !clsInfo.normalized) continue;
    out.push({
      ...(controlType ? { controlType } : {}),
      ...(aidStatic ? { automationId: aidStatic } : {}),
      ...(nameClean ? { name: nameClean } : {}),
      ...(clsInfo.normalized && clsInfo.volatileKind !== 'atl_mfc_volatile' ? { className: clsInfo.normalized } : {})
    });
  }
  return out;
}

function escapeUiaAttr(str) {
  return String(str ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function pickStableAncestor(ancestorSig) {
  if (!Array.isArray(ancestorSig) || !ancestorSig.length) return null;
  for (let i = ancestorSig.length - 1; i >= 0; i--) {
    const a = ancestorSig[i];
    if (a?.automationId) return a;
  }
  for (let i = ancestorSig.length - 1; i >= 0; i--) {
    const a = ancestorSig[i];
    if (a?.name && !DYNAMIC_COUNT_TEXT_RE.test(a.name)) return a;
  }
  for (let i = ancestorSig.length - 1; i >= 0; i--) {
    const a = ancestorSig[i];
    if (a?.controlType && a?.className) return a;
  }
  return null;
}

function formatAncestorExpr(anc) {
  if (!anc) return '';
  const ct = anc.controlType || 'Control';
  if (anc.automationId) return `ancestor[${ct}#${anc.automationId}]`;
  if (anc.name) return `ancestor[${ct}@name="${escapeUiaAttr(anc.name)}"]`;
  if (anc.className) return `ancestor[${ct}.${anc.className}]`;
  return `ancestor[${ct}]`;
}

export function buildUiaSelectorBundle(meta = {}, options = {}) {
  const src = meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : {};
  const rawWs = src.windowSpec && typeof src.windowSpec === 'object' ? src.windowSpec : {};
  const structuralOnly = options.structuralOnly === true || src.isPassword === true || src.sensitive === true;
  const unique = src.unique !== false;

  const processName = sanitizeDesktopProcessName(rawWs.processName ?? src.processName ?? rawWs.appKey ?? src.appKey ?? '');
  const appKeyRaw = String(rawWs.appKey ?? src.appKey ?? '').trim().toLowerCase();
  const appKey = /^win:[a-z0-9._#-]{1,120}$/.test(appKeyRaw) ? appKeyRaw : (processName ? `win:${processName}` : '');
  const winClsInfo = normalizeDesktopClassName(rawWs.windowClass ?? src.windowClass ?? '');
  const titlePattern = buildWindowTitlePattern(rawWs.titlePattern ?? src.titlePattern ?? rawWs.windowTitle ?? src.windowTitle ?? src.windowTitleHint ?? null);
  const frameworkId = scrubDesktopText(rawWs.frameworkId ?? src.frameworkId ?? '', 40);

  const windowSpec = {
    ...(processName ? { processName } : {}),
    ...(appKey ? { appKey } : {}),
    ...(winClsInfo.normalized ? { windowClass: winClsInfo.normalized } : {}),
    ...(winClsInfo.isDynamic ? { windowClassVolatile: true } : {}),
    ...(titlePattern ? { titlePattern } : {}),
    ...(frameworkId ? { frameworkId } : {})
  };

  // 7 UIA control signals
  const rawAid = String(src.automationId ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim();
  const automationId = rawAid && !LOCAL_PATH_DETECT_RE.test(rawAid) && !containsPiiOrSecret(rawAid) ? rawAid.slice(0, 120) : '';
  const aidIsDynamic = automationId ? isDynamicUiaAutomationId(automationId) : false;

  const controlType = scrubDesktopText(src.controlType ?? src.role ?? '', 40);
  const rawName = structuralOnly ? '' : (src.name ?? src.nameHint ?? src.textHint ?? '');
  const nameClean = structuralOnly ? '' : stripUiaAccelerator(scrubDesktopText(rawName, 100));
  const nameIsDynamic = nameClean ? DYNAMIC_COUNT_TEXT_RE.test(nameClean) : false;

  const ctrlClsInfo = normalizeDesktopClassName(src.className ?? '');
  const ancestorSig = sanitizeAncestorSig(src.ancestorSig ?? src.ancestors ?? [], { structuralOnly });
  const patterns = normalizeUiaPatterns(src.patterns);
  const normalizedRect = normalizeUiaRect(src.normalizedRect);

  const signals = {
    ...(automationId ? { automationId } : {}),
    ...(controlType ? { controlType } : {}),
    ...(nameClean ? { name: nameClean } : {}),
    ...(ctrlClsInfo.normalized ? { className: ctrlClsInfo.normalized } : {}),
    ancestorSig,
    patterns,
    ...(normalizedRect ? { normalizedRect } : {})
  };

  const volatileFlags = new Set();
  if (aidIsDynamic) volatileFlags.add('dynamic_automation_id');
  if (ctrlClsInfo.isDynamic || winClsInfo.isDynamic) volatileFlags.add('volatile_class_name');
  if (ctrlClsInfo.volatileKind === 'winforms_dynamic' || winClsInfo.volatileKind === 'winforms_dynamic') {
    volatileFlags.add('winforms_dynamic_class');
  }
  if (nameIsDynamic) volatileFlags.add('dynamic_text');
  if (!processName) volatileFlags.add('missing_window_spec');
  if (!controlType) volatileFlags.add('missing_control_type');
  if (!unique) volatileFlags.add('non_unique');

  const stableAncestor = pickStableAncestor(ancestorSig);
  const ctLabel = controlType || 'Control';
  const entries = [];
  const seenExpr = new Set();

  const pushEntry = (strategy, expr, query, baseScore, entryFlags = []) => {
    if (!expr || expr.length > MAX_SELECTOR_EXPR_LEN || seenExpr.has(expr)) return;
    let score = baseScore;
    const f = new Set(entryFlags);
    if (!processName) {
      score -= 12;
      f.add('missing_window_spec');
    }
    if (!controlType) {
      score -= 12;
      f.add('missing_control_type');
    }
    if (!unique) {
      score -= 40;
      f.add('non_unique');
    }
    if (patterns.length > 0 && strategy !== 'uia_pattern_ordinal') {
      score += 2;
    }
    const finalScore = clampScore(score);
    seenExpr.add(expr);
    entries.push({
      strategy,
      expr,
      query,
      score: finalScore,
      unique,
      ...(f.size ? { volatileFlags: [...f] } : {})
    });
  };

  if (automationId) {
    const aidPenalty = aidIsDynamic ? -44 : 0;
    const aidFlags = aidIsDynamic ? ['dynamic_automation_id'] : [];
    if (stableAncestor) {
      pushEntry(
        'uia_aid_scoped',
        `uia://${formatAncestorExpr(stableAncestor)}/${ctLabel}[aid="${escapeUiaAttr(automationId)}"]`,
        {
          ...(controlType ? { controlType } : {}),
          automationId,
          ancestor: stableAncestor
        },
        95 + aidPenalty,
        aidFlags
      );
    }
    pushEntry(
      'uia_aid',
      `uia://${ctLabel}[aid="${escapeUiaAttr(automationId)}"]`,
      {
        ...(controlType ? { controlType } : {}),
        automationId
      },
      88 + aidPenalty,
      aidFlags
    );
  }

  if (nameClean && !structuralOnly) {
    const namePenalty = nameIsDynamic ? -24 : 0;
    const nameFlags = nameIsDynamic ? ['dynamic_text'] : [];
    if (stableAncestor) {
      pushEntry(
        'uia_ancestor_name',
        `uia://${formatAncestorExpr(stableAncestor)}/${ctLabel}[name="${escapeUiaAttr(nameClean)}"]`,
        {
          ...(controlType ? { controlType } : {}),
          name: nameClean,
          ancestor: stableAncestor
        },
        82 + namePenalty,
        nameFlags
      );
    }
    if (ctrlClsInfo.normalized && ctrlClsInfo.volatileKind !== 'atl_mfc_volatile') {
      const clsPenalty = ctrlClsInfo.isDynamic ? -24 : 0;
      const clsFlags = [
        ...nameFlags,
        ...(ctrlClsInfo.isDynamic ? ['volatile_class_name'] : []),
        ...(ctrlClsInfo.volatileKind === 'winforms_dynamic' ? ['winforms_dynamic_class'] : [])
      ];
      pushEntry(
        'uia_class_name',
        `uia://${ctLabel}[class="${escapeUiaAttr(ctrlClsInfo.normalized)}"][name="${escapeUiaAttr(nameClean)}"]`,
        {
          ...(controlType ? { controlType } : {}),
          className: ctrlClsInfo.normalized,
          name: nameClean
        },
        76 + namePenalty + clsPenalty,
        clsFlags
      );
    }
    pushEntry(
      'uia_name_type',
      `uia://${ctLabel}[name="${escapeUiaAttr(nameClean)}"]`,
      {
        ...(controlType ? { controlType } : {}),
        name: nameClean
      },
      68 + namePenalty,
      nameFlags
    );
  }

  if (stableAncestor && (ctrlClsInfo.normalized || patterns.length)) {
    const clsPenalty = ctrlClsInfo.isDynamic ? -24 : 0;
    const clsFlags = [
      ...(ctrlClsInfo.isDynamic ? ['volatile_class_name'] : []),
      ...(ctrlClsInfo.volatileKind === 'winforms_dynamic' ? ['winforms_dynamic_class'] : [])
    ];
    const classPart = ctrlClsInfo.normalized && ctrlClsInfo.volatileKind !== 'atl_mfc_volatile'
      ? `[class="${escapeUiaAttr(ctrlClsInfo.normalized)}"]`
      : '';
    const patPart = patterns.length ? `[patterns="${patterns.join(',')}"]` : '';
    pushEntry(
      'uia_ancestor_class',
      `uia://${formatAncestorExpr(stableAncestor)}/${ctLabel}${classPart}${patPart}`,
      {
        ...(controlType ? { controlType } : {}),
        ...(ctrlClsInfo.normalized && ctrlClsInfo.volatileKind !== 'atl_mfc_volatile' ? { className: ctrlClsInfo.normalized } : {}),
        ...(patterns.length ? { patterns } : {}),
        ancestor: stableAncestor
      },
      64 + clsPenalty,
      clsFlags
    );
  }

  if (ctrlClsInfo.normalized && (entries.length === 0 || ctrlClsInfo.isDynamic || structuralOnly)) {
    const clsPenalty = ctrlClsInfo.volatileKind === 'atl_mfc_volatile' ? -35 : (ctrlClsInfo.isDynamic ? -26 : 0);
    const clsFlags = [
      ...(ctrlClsInfo.isDynamic ? ['volatile_class_name'] : []),
      ...(ctrlClsInfo.volatileKind === 'winforms_dynamic' ? ['winforms_dynamic_class'] : [])
    ];
    pushEntry(
      'uia_class_type',
      `uia://${ctLabel}[class="${escapeUiaAttr(ctrlClsInfo.normalized)}"]`,
      {
        ...(controlType ? { controlType } : {}),
        className: ctrlClsInfo.normalized
      },
      58 + clsPenalty,
      clsFlags
    );
  }

  if (Number.isInteger(src.ordinal) || (entries.length === 0 && (controlType || patterns.length))) {
    const ord = Number.isInteger(src.ordinal) && src.ordinal >= 0 ? src.ordinal : 0;
    const base = stableAncestor ? 52 : 40;
    pushEntry(
      'uia_pattern_ordinal',
      `uia://${stableAncestor ? `${formatAncestorExpr(stableAncestor)}/` : ''}${ctLabel}[ordinal=${ord}]`,
      {
        ...(controlType ? { controlType } : {}),
        ...(patterns.length ? { patterns } : {}),
        ...(stableAncestor ? { ancestor: stableAncestor } : {}),
        ordinal: ord
      },
      base,
      ['ordinal_position']
    );
  }

  entries.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const pa = UIA_STRATEGY_PRIORITY[a.strategy] ?? 0;
    const pb = UIA_STRATEGY_PRIORITY[b.strategy] ?? 0;
    if (pb !== pa) return pb - pa;
    return a.expr.length - b.expr.length;
  });
  const topEntries = entries.slice(0, MAX_BUNDLE_ENTRIES);

  const bundle = {
    version: 1,
    surface: 'desktop',
    windowSpec,
    signals,
    ...(processName ? { processName } : {}),
    ...(frameworkId ? { frameworkId } : {}),
    ancestorSig,
    patterns,
    ...(normalizedRect ? { normalizedRect } : {}),
    ...(structuralOnly ? { structuralOnly: true } : {}),
    volatileFlags: [...volatileFlags],
    entries: topEntries
  };

  const scored = scoreUiaSelectorStability(bundle);
  bundle.bestScore = scored.score;
  bundle.stability = scored.stability;
  bundle.fragile = scored.fragile;
  bundle.volatileFlags = scored.volatileFlags;
  return bundle;
}

export function scoreUiaSelectorStability(bundleOrMeta) {
  if (!bundleOrMeta || typeof bundleOrMeta !== 'object' || Array.isArray(bundleOrMeta)) {
    return { score: 0, stability: 'fragile', fragile: true, bestStrategy: null, volatileFlags: ['empty_bundle'] };
  }

  const bundle = bundleOrMeta.surface === 'desktop' && bundleOrMeta.signals && Array.isArray(bundleOrMeta.entries)
    ? bundleOrMeta
    : buildUiaSelectorBundle(bundleOrMeta);

  const signals = bundle.signals || {};
  const ws = bundle.windowSpec || {};
  const entries = Array.isArray(bundle.entries) ? bundle.entries : [];
  const flags = new Set(Array.isArray(bundle.volatileFlags) ? bundle.volatileFlags : []);

  if (signals.automationId && isDynamicUiaAutomationId(signals.automationId)) {
    flags.add('dynamic_automation_id');
  }
  const ctrlClsInfo = normalizeDesktopClassName(signals.className || '');
  const winClsInfo = normalizeDesktopClassName(ws.windowClass || '');
  if (ctrlClsInfo.isDynamic || winClsInfo.isDynamic || ws.windowClassVolatile === true) {
    flags.add('volatile_class_name');
  }
  if (ctrlClsInfo.volatileKind === 'winforms_dynamic' || winClsInfo.volatileKind === 'winforms_dynamic') {
    flags.add('winforms_dynamic_class');
  }
  if (signals.name && DYNAMIC_COUNT_TEXT_RE.test(signals.name)) {
    flags.add('dynamic_text');
  }
  if (!ws.processName) flags.add('missing_window_spec');
  if (!signals.controlType) flags.add('missing_control_type');

  if (!entries.length) {
    if (signals.normalizedRect) flags.add('rect_only');
    else flags.add('empty_bundle');
    return {
      score: 0,
      stability: 'fragile',
      fragile: true,
      bestStrategy: null,
      volatileFlags: [...flags]
    };
  }

  // Re-evaluate best entry defensively so caller cannot spoof high score on volatile signals.
  let bestScore = -1;
  let bestStrategy = null;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    let s = Number.isFinite(entry.score) ? entry.score : 0;
    const strat = String(entry.strategy ?? '');
    if ((strat === 'uia_aid_scoped' || strat === 'uia_aid') && signals.automationId && isDynamicUiaAutomationId(signals.automationId)) {
      s = Math.min(s, strat === 'uia_aid_scoped' ? 51 : 44);
      flags.add('dynamic_automation_id');
    }
    if ((strat === 'uia_class_name' || strat === 'uia_ancestor_class' || strat === 'uia_class_type') && ctrlClsInfo.isDynamic) {
      s = Math.min(s, strat === 'uia_class_name' ? 52 : (strat === 'uia_ancestor_class' ? 44 : 34));
      flags.add('volatile_class_name');
    }
    if (entry.unique === false) {
      s = Math.min(s, 50);
      flags.add('non_unique');
    }
    if (s > bestScore) {
      bestScore = s;
      bestStrategy = strat || null;
    }
  }

  // Additional penalty when windowClass itself is volatile WinForms/ATL and bundle lacks static automationId.
  const hasStaticAid = Boolean(signals.automationId && !isDynamicUiaAutomationId(signals.automationId));
  if ((winClsInfo.isDynamic || ws.windowClassVolatile === true) && !hasStaticAid) {
    bestScore -= 6;
  }
  if (Array.isArray(signals.ancestorSig) && signals.ancestorSig.length > 0 && pickStableAncestor(signals.ancestorSig)) {
    bestScore += 2;
  }

  const finalScore = clampScore(bestScore);
  return {
    score: finalScore,
    stability: classifyStabilityTier(finalScore),
    fragile: finalScore < 55,
    bestStrategy,
    volatileFlags: [...flags]
  };
}

function matchesWindowTitlePattern(actualTitle, titlePattern) {
  if (!titlePattern || !titlePattern.pattern) return true;
  const rawActual = String(actualTitle ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!rawActual) return true;
  const normalizedActual = rawActual.replace(/^\*\s*/, '');
  const pat = String(titlePattern.pattern);
  switch (titlePattern.mode) {
    case 'exact':
      return rawActual === pat || normalizedActual === pat;
    case 'startsWith':
      return rawActual.startsWith(pat) || normalizedActual.startsWith(pat);
    case 'endsWith':
      return rawActual.endsWith(pat) || normalizedActual.endsWith(pat);
    case 'contains':
    default:
      return rawActual.includes(pat) || normalizedActual.includes(pat);
  }
}

function matchAncestorChain(expectedSig, actualAncestors) {
  if (!Array.isArray(expectedSig) || !expectedSig.length) {
    return { applicable: false, matched: true, ratio: 1 };
  }
  if (!Array.isArray(actualAncestors) || !actualAncestors.length) {
    return { applicable: true, matched: false, ratio: 0 };
  }
  let matchedCount = 0;
  let searchFrom = 0;
  for (const exp of expectedSig) {
    let found = false;
    for (let i = searchFrom; i < actualAncestors.length; i++) {
      const act = actualAncestors[i];
      if (!act || typeof act !== 'object') continue;
      if (exp.controlType) {
        if (!act.controlType || exp.controlType.toLowerCase() !== String(act.controlType).toLowerCase()) {
          continue;
        }
      }
      if (exp.automationId) {
        if (String(act.automationId ?? '') !== exp.automationId) continue;
      } else if (exp.name) {
        const actName = stripUiaAccelerator(scrubDesktopText(act.name ?? '', 100));
        if (actName !== exp.name) continue;
      } else if (exp.className) {
        const actCls = normalizeDesktopClassName(act.className ?? '').normalized;
        const expCls = normalizeDesktopClassName(exp.className).normalized || exp.className;
        if (!actCls || actCls.toLowerCase() !== expCls.toLowerCase()) continue;
      }
      found = true;
      searchFrom = i + 1;
      break;
    }
    if (found) matchedCount++;
  }
  const ratio = matchedCount / expectedSig.length;
  return { applicable: true, matched: matchedCount === expectedSig.length, ratio };
}

function candidateMatchesUiaQuery(query, candNormalized) {
  if (!query || typeof query !== 'object') return false;
  if (query.controlType && candNormalized.controlType) {
    if (query.controlType.toLowerCase() !== candNormalized.controlType.toLowerCase()) return false;
  } else if (query.controlType && !candNormalized.controlType) {
    return false;
  }
  if (query.automationId) {
    if (!candNormalized.automationId || candNormalized.automationId !== query.automationId) return false;
  }
  if (query.name) {
    if (!candNormalized.name || candNormalized.name !== query.name) return false;
  }
  if (query.className) {
    if (!candNormalized.className || candNormalized.className !== query.className) return false;
  }
  if (query.ancestor) {
    const ancRes = matchAncestorChain([query.ancestor], candNormalized.ancestorSig);
    if (!ancRes.matched) return false;
  }
  if (Array.isArray(query.patterns) && query.patterns.length) {
    const candPatSet = new Set(candNormalized.patterns);
    if (!query.patterns.every((p) => candPatSet.has(p))) return false;
  }
  return true;
}

export function matchUiaCandidate(bundleOrMeta, candidate) {
  const fail = (reason, extra = {}) => ({
    matched: false,
    score: 0,
    confidence: 0,
    matchedStrategy: null,
    matchedSignals: [],
    mismatchedSignals: [],
    windowMatched: false,
    ancestorMatched: false,
    reason,
    ...extra
  });

  if (!bundleOrMeta || typeof bundleOrMeta !== 'object' || !candidate || typeof candidate !== 'object') {
    return fail('invalid_input');
  }

  const bundle = bundleOrMeta.surface === 'desktop' && bundleOrMeta.signals && Array.isArray(bundleOrMeta.entries)
    ? bundleOrMeta
    : buildUiaSelectorBundle(bundleOrMeta);

  const expWs = bundle.windowSpec || {};
  const candWs = candidate.windowSpec && typeof candidate.windowSpec === 'object' ? candidate.windowSpec : {};

  // 1. Window boundary checks
  const candProcess = sanitizeDesktopProcessName(candWs.processName ?? candidate.processName ?? candWs.appKey ?? candidate.appKey ?? '');
  if (expWs.processName) {
    if (!candProcess || candProcess !== expWs.processName) {
      return fail('process_mismatch', { mismatchedSignals: ['processName'] });
    }
  }

  const candWinCls = normalizeDesktopClassName(candWs.windowClass ?? candidate.windowClass ?? '');
  if (expWs.windowClass && !expWs.windowClassVolatile && !GENERIC_WINDOW_CLASSES.has(expWs.windowClass.toLowerCase())) {
    if (candWinCls.normalized && candWinCls.normalized.toLowerCase() !== expWs.windowClass.toLowerCase()) {
      return fail('window_class_mismatch', { mismatchedSignals: ['windowClass'] });
    }
  }

  const candTitle = candWs.windowTitle ?? candidate.windowTitle ?? candidate.title ?? '';
  if (expWs.titlePattern && candTitle) {
    if (!matchesWindowTitlePattern(candTitle, expWs.titlePattern)) {
      return fail('window_title_mismatch', { mismatchedSignals: ['titlePattern'] });
    }
  }

  // 2. ControlType gate
  const sig = bundle.signals || {};
  const candControlType = String(candidate.controlType ?? candidate.role ?? '').trim();
  if (sig.controlType && candControlType && sig.controlType.toLowerCase() !== candControlType.toLowerCase()) {
    return fail('control_type_mismatch', { windowMatched: true, mismatchedSignals: ['controlType'] });
  }

  // Normalize candidate 7 signals
  const candAid = String(candidate.automationId ?? '').trim();
  const candName = stripUiaAccelerator(scrubDesktopText(candidate.name ?? candidate.nameHint ?? candidate.text ?? '', 100));
  const candClsInfo = normalizeDesktopClassName(candidate.className ?? '');
  const candAncestors = Array.isArray(candidate.ancestorSig)
    ? candidate.ancestorSig
    : Array.isArray(candidate.ancestors)
      ? candidate.ancestors
      : [];
  const candPatterns = normalizeUiaPatterns(candidate.patterns);
  const candRect = normalizeUiaRect(candidate.normalizedRect);

  const candNormalized = {
    automationId: candAid,
    controlType: candControlType,
    name: candName,
    className: candClsInfo.normalized,
    ancestorSig: candAncestors,
    patterns: candPatterns,
    normalizedRect: candRect
  };

  // 3. Evaluate 7 signals
  let rawScore = 0;
  const matchedSignals = [];
  const mismatchedSignals = [];
  let hasStrongSemanticOrStructuralMatch = false;

  // Signal 1: controlType
  if (sig.controlType && candControlType && sig.controlType.toLowerCase() === candControlType.toLowerCase()) {
    rawScore += 15;
    matchedSignals.push('controlType');
  }

  // Signal 2: automationId
  const expAidStatic = Boolean(sig.automationId && !isDynamicUiaAutomationId(sig.automationId));
  if (sig.automationId && candAid) {
    if (sig.automationId === candAid) {
      rawScore += expAidStatic ? 42 : 12;
      matchedSignals.push('automationId');
      if (expAidStatic) hasStrongSemanticOrStructuralMatch = true;
    } else if (expAidStatic && !isDynamicUiaAutomationId(candAid)) {
      rawScore -= 30;
      mismatchedSignals.push('automationId');
    }
  } else if (expAidStatic && !candAid) {
    rawScore -= 12;
    mismatchedSignals.push('automationId');
  }

  // Signal 3: name (accelerator-stripped + dynamic count tolerant)
  if (sig.name && candName) {
    if (sig.name === candName) {
      rawScore += 28;
      matchedSignals.push('name');
      hasStrongSemanticOrStructuralMatch = true;
    } else {
      const stripCount = (s) => s.replace(/\s*\(\s*\d+\s*\)\s*$/, '').trim();
      if (stripCount(sig.name) && stripCount(sig.name) === stripCount(candName)) {
        rawScore += 18;
        matchedSignals.push('name');
        hasStrongSemanticOrStructuralMatch = true;
      } else {
        rawScore -= 24;
        mismatchedSignals.push('name');
      }
    }
  } else if (sig.name && !candName) {
    rawScore -= 18;
    mismatchedSignals.push('name');
  }

  // Signal 4: className (normalized)
  if (sig.className && candClsInfo.normalized) {
    if (sig.className.toLowerCase() === candClsInfo.normalized.toLowerCase()) {
      rawScore += candClsInfo.isDynamic ? 5 : 12;
      matchedSignals.push('className');
      if (!candClsInfo.isDynamic && bundle.structuralOnly) hasStrongSemanticOrStructuralMatch = true;
    } else if (!candClsInfo.isDynamic) {
      rawScore -= 10;
      mismatchedSignals.push('className');
    }
  }

  // Signal 5: ancestorSig
  const ancRes = matchAncestorChain(sig.ancestorSig, candAncestors);
  if (ancRes.applicable) {
    if (ancRes.matched) {
      rawScore += 18;
      matchedSignals.push('ancestorSig');
      if (bundle.structuralOnly) hasStrongSemanticOrStructuralMatch = true;
    } else if (ancRes.ratio > 0) {
      rawScore += Math.round(ancRes.ratio * 8);
      mismatchedSignals.push('ancestorSig');
    } else if (candAncestors.length > 0) {
      rawScore -= 25;
      mismatchedSignals.push('ancestorSig');
    }
  }

  // Signal 6: patterns (core interactive patterns carry weight; auxiliary LegacyIAccessible omission is non-penalizing)
  if (Array.isArray(sig.patterns) && sig.patterns.length) {
    if (candPatterns.length) {
      const candPatSet = new Set(candPatterns);
      const coreExpected = sig.patterns.filter((p) => p !== 'LegacyIAccessible');
      const targetPats = coreExpected.length ? coreExpected : sig.patterns;
      const hits = targetPats.filter((p) => candPatSet.has(p)).length;
      if (hits === targetPats.length) {
        rawScore += 8;
        matchedSignals.push('patterns');
      } else if (hits > 0) {
        rawScore += 4;
        matchedSignals.push('patterns');
      } else {
        rawScore -= 15;
        mismatchedSignals.push('patterns');
      }
    }
  }

  // Signal 7: normalizedRect (weak diagnostic tie-breaker only, never sole match)
  if (sig.normalizedRect && candRect) {
    const cx1 = sig.normalizedRect[0] + sig.normalizedRect[2] / 2;
    const cy1 = sig.normalizedRect[1] + sig.normalizedRect[3] / 2;
    const cx2 = candRect[0] + candRect[2] / 2;
    const cy2 = candRect[1] + candRect[3] / 2;
    const dist = Math.hypot(cx1 - cx2, cy1 - cy2);
    if (dist <= 0.15) {
      rawScore += 6;
      matchedSignals.push('normalizedRect');
    } else if (dist <= 0.30) {
      rawScore += 3;
      matchedSignals.push('normalizedRect');
    } else if (dist > 0.55) {
      rawScore -= 5;
      mismatchedSignals.push('normalizedRect');
    }
  }

  // Optional frameworkId drift penalty
  const candFramework = String(candWs.frameworkId ?? candidate.frameworkId ?? '').trim();
  if (expWs.frameworkId && candFramework && expWs.frameworkId.toLowerCase() !== candFramework.toLowerCase()) {
    rawScore -= 10;
    mismatchedSignals.push('frameworkId');
  }

  // Check strategy entries (best matching strategy boosts baseline when no hard signal conflicts)
  let matchedStrategy = null;
  let matchedEntryScore = 0;
  for (const entry of bundle.entries ?? []) {
    if (entry?.strategy === 'uia_pattern_ordinal') continue;
    if (candidateMatchesUiaQuery(entry?.query, candNormalized)) {
      matchedStrategy = entry.strategy;
      matchedEntryScore = Number.isFinite(entry.score) ? entry.score : 0;
      if (entry.strategy === 'uia_aid_scoped' || entry.strategy === 'uia_aid') {
        if (!isDynamicUiaAutomationId(entry.query?.automationId)) {
          hasStrongSemanticOrStructuralMatch = true;
        }
      } else if (entry.strategy === 'uia_ancestor_name' || entry.strategy === 'uia_class_name' || entry.strategy === 'uia_name_type' || entry.strategy === 'uia_ancestor_class') {
        hasStrongSemanticOrStructuralMatch = true;
      }
      break;
    }
  }

  let combinedScore = rawScore;
  const hasStaticAidConflict = expAidStatic && candAid && !isDynamicUiaAutomationId(candAid) && sig.automationId !== candAid;
  const hasAncestorConflict = ancRes.applicable && !ancRes.matched && candAncestors.length > 0;
  if (matchedStrategy && !hasStaticAidConflict && !hasAncestorConflict && hasStrongSemanticOrStructuralMatch) {
    let strategyAdjusted = matchedEntryScore;
    if (mismatchedSignals.includes('automationId')) strategyAdjusted -= 10;
    if (mismatchedSignals.includes('name')) strategyAdjusted -= 18;
    if (mismatchedSignals.includes('className')) strategyAdjusted -= 8;
    if (mismatchedSignals.includes('patterns')) strategyAdjusted -= 10;
    if (mismatchedSignals.includes('frameworkId')) strategyAdjusted -= 10;
    if (matchedSignals.includes('normalizedRect')) strategyAdjusted += 2;
    combinedScore = Math.max(rawScore, strategyAdjusted);
  }

  const finalScore = clampScore(combinedScore);
  const confidence = Math.round((finalScore / 100) * 1000) / 1000;
  const matched = Boolean(
    hasStrongSemanticOrStructuralMatch &&
    !hasStaticAidConflict &&
    !hasAncestorConflict &&
    finalScore >= 55
  );

  return {
    matched,
    score: finalScore,
    confidence,
    matchedStrategy,
    matchedSignals,
    mismatchedSignals,
    windowMatched: true,
    ancestorMatched: ancRes.matched,
    ...(matched ? {} : { reason: hasAncestorConflict ? 'ancestor_mismatch' : (hasStaticAidConflict ? 'automation_id_mismatch' : 'insufficient_signal_match') })
  };
}
