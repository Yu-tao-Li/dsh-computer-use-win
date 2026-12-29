import { readSafeValue } from './page-values.mjs';
// These functions execute in a named BiDi sandbox. browser-bidi.mjs injects
// readSafeValue, selectOption, and BIDI_DOM_HELPERS when serializing them.
// Self-contained selectOption (zero static import of extension/page-operations.js).
export function selectOption(wanted, matchBy = 'auto') {
  if (!['auto', 'label', 'value'].includes(matchBy) || typeof wanted !== 'string')
    return { ok: false, reason: 'invalid_arguments' };
  const options = Array.from(this.options);
  const label = o => (o.label || o.text || '').trim();
  const disabled = o => o.disabled || (o.parentElement?.tagName === 'OPTGROUP' && o.parentElement.disabled);
  const failure = (reason, option) => ({
    ok: false, reason,
    ...(option ? { disabled: [label(option)] } : {}),
    options: options.slice(0, 40).map(o => label(o) + (disabled(o) ? ' (disabled)' : '')),
  });
  const names = this.multiple ? wanted.split(/\r?\n|\|/).map(n => n.trim()).filter(Boolean) : [wanted];
  if (!names.length && wanted !== '') return failure('option_not_found');
  const picked = new Map();
  for (const name of new Set(names)) {
    const folded = name.toLowerCase();
    const hits = options.filter(o =>
      (matchBy !== 'label' && o.value === name) ||
      (matchBy !== 'value' && label(o).toLowerCase() === folded));
    if (hits.length > 1) return failure('option_ambiguous');
    if (!hits.length) return failure('option_not_found');
    const option = hits[0];
    if (disabled(option)) return failure('option_disabled', option);
    picked.set(option, { value: option.value, label: label(option) });
  }
  if (this.multiple) {
    for (const option of options) option.selected = picked.has(option);
  } else {
    this.selectedIndex = options.indexOf(picked.keys().next().value);
  }
  const matches = () => {
    if (!this.isConnected) return false;
    const selected = Array.from(this.selectedOptions);
    return selected.length === picked.size && selected.every(o => {
      const before = picked.get(o);
      return before && before.value === o.value && before.label === label(o);
    });
  };
  for (const type of ['input', 'change']) {
    if (!matches()) return failure('value_rejected');
    this.dispatchEvent(new Event(type, { bubbles: true, composed: type === 'input' }));
  }
  return matches() ? { ok: true } : failure('value_rejected');
}

// ============================================================================
// Self-contained browser-side helpers (also serialized into BiDi sandbox calls)
// ============================================================================

export function sanitizeInvisibleTextBidi(input) {
  if (input === null || input === undefined) {
    return {
      text: '',
      strippedCount: 0,
      categories: { tagChars: 0, bidiControls: 0, zeroWidthClusters: 0 },
    };
  }
  const raw = typeof input === 'string' ? input : String(input);
  if (!raw) {
    return {
      text: '',
      strippedCount: 0,
      categories: { tagChars: 0, bidiControls: 0, zeroWidthClusters: 0 },
    };
  }
  const emojiRe = /\p{Extended_Pictographic}/u;
  let tagChars = 0;
  let bidiControls = 0;
  let zeroWidthClusters = 0;
  const pass1 = [];
  for (const ch of raw) {
    const cp = ch.codePointAt(0);
    if (cp >= 0xe0000 && cp <= 0xe007f) {
      tagChars++;
      continue;
    }
    if (
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0x2066 && cp <= 0x2069) ||
      cp === 0x200e ||
      cp === 0x200f ||
      cp === 0x061c
    ) {
      bidiControls++;
      continue;
    }
    if (
      cp === 0x200b ||
      cp === 0x200c ||
      cp === 0x2060 ||
      cp === 0xfeff ||
      cp === 0x00ad ||
      (cp >= 0x2061 && cp <= 0x2064) ||
      cp === 0x180e ||
      cp === 0x034f
    ) {
      zeroWidthClusters++;
      continue;
    }
    pass1.push(ch);
  }
  const out = [];
  for (let i = 0; i < pass1.length; i++) {
    const ch = pass1[i];
    if (ch === '\u200d') {
      const right = i + 1 < pass1.length ? pass1[i + 1] : '';
      let leftIdx = i - 1;
      let skipped = 0;
      while (leftIdx >= 0 && skipped < 2) {
        const lcp = pass1[leftIdx].codePointAt(0);
        if (lcp !== 0xfe0f && !(lcp >= 0x1f3fb && lcp <= 0x1f3ff)) break;
        leftIdx--;
        skipped++;
      }
      if (right && emojiRe.test(right) && leftIdx >= 0 && emojiRe.test(pass1[leftIdx])) {
        out.push(ch);
      } else {
        zeroWidthClusters++;
      }
    } else {
      out.push(ch);
    }
  }
  const strippedCount = tagChars + bidiControls + zeroWidthClusters;
  return {
    text: strippedCount === 0 ? raw : out.join(''),
    strippedCount,
    categories: { tagChars, bidiControls, zeroWidthClusters },
  };
}

export function redactSensitiveUrlSecretsBidi(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return rawUrl ?? '';
  const URL_SENSITIVE_KEY_RE = /(?:^|[-_.])(?:token|access[-_]?token|id[-_]?token|refresh[-_]?token|key|apikey|api[-_]?key|sig|sign|signature|auth|authorization|oauth|session|sessid|jsessionid|phpsessid|sid|code|otp|ticket|pass|passwd|password|pwd|secret|client[-_]?secret|cookie|cookies|jwt|bearer|credential|credentials)(?:$|[-_.])|(?:token|apikey|passwd|password|secret|cookie|jwt|session|oauth|bearer)/i;
  const URL_SENSITIVE_VALUE_RE = /^(?:eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)*|Bearer\s+\S+|(?:sk|pk|ghp|gho|ghu|glpat|xox[baprs])[-_][A-Za-z0-9_-]{8,})$/i;
  const redactParams = rawQuery => {
    if (!rawQuery) return '';
    return rawQuery
      .split('&')
      .map(part => {
        if (!part) return part;
        const eq = part.indexOf('=');
        if (eq < 0) return URL_SENSITIVE_VALUE_RE.test(part) ? '[redacted]' : part;
        const rawKey = part.slice(0, eq);
        const rawVal = part.slice(eq + 1);
        let decodedKey = rawKey;
        let decodedVal = rawVal;
        try { decodedKey = decodeURIComponent(rawKey.replace(/\+/g, ' ')); } catch { }
        try { decodedVal = decodeURIComponent(rawVal.replace(/\+/g, ' ')); } catch { }
        const k = String(decodedKey ?? '').trim();
        const v = String(decodedVal ?? '').trim();
        if ((k && URL_SENSITIVE_KEY_RE.test(k)) || (v && URL_SENSITIVE_VALUE_RE.test(v))) {
          return `${rawKey}=[redacted]`;
        }
        return part;
      })
      .join('&');
  };
  try {
    const u = new URL(rawUrl);
    if (!['http:', 'https:', 'ws:', 'wss:', 'file:'].includes(u.protocol)) {
      return rawUrl;
    }
    const hasCreds = Boolean(u.username || u.password);
    const originPart = u.protocol === 'file:'
      ? 'file://'
      : (hasCreds ? `${u.protocol}//[redacted]@${u.host}` : u.origin);
    const rawSearch = u.search ? u.search.slice(1) : '';
    const safeSearch = rawSearch ? `?${redactParams(rawSearch)}` : '';
    let safeHash = '';
    if (u.hash && u.hash.length > 1) {
      const frag = u.hash.slice(1);
      const qIdx = frag.indexOf('?');
      if (qIdx >= 0) {
        const fragPath = frag.slice(0, qIdx).replace(/eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)*/g, '[redacted]');
        const fragQuery = redactParams(frag.slice(qIdx + 1));
        safeHash = `#${fragPath}?${fragQuery}`;
      } else if (frag.includes('=')) {
        safeHash = `#${redactParams(frag)}`;
      } else if (/eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)*/.test(frag)) {
        safeHash = `#${frag.replace(/eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)*/g, '[redacted]')}`;
      } else {
        safeHash = u.hash;
      }
    }
    return `${originPart}${u.pathname}${safeSearch}${safeHash}`;
  } catch {
    return rawUrl.replace(/eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)*/g, '[redacted]');
  }
}

export function parseRgbaBidi(str) {
  const s = String(str ?? '').trim().toLowerCase();
  if (!s) return null;
  const named = {
    transparent: [0, 0, 0, 0],
    black: [0, 0, 0, 1],
    white: [255, 255, 255, 1],
    red: [255, 0, 0, 1],
    green: [0, 128, 0, 1],
    blue: [0, 0, 255, 1],
    gray: [128, 128, 128, 1],
    grey: [128, 128, 128, 1],
    silver: [192, 192, 192, 1],
    yellow: [255, 255, 0, 1],
    cyan: [0, 255, 255, 1],
    aqua: [0, 255, 255, 1],
    magenta: [255, 0, 255, 1],
    fuchsia: [255, 0, 255, 1],
    navy: [0, 0, 128, 1],
    maroon: [128, 0, 0, 1],
    purple: [128, 0, 128, 1],
    olive: [128, 128, 0, 1],
    teal: [0, 128, 128, 1],
    lime: [0, 255, 0, 1],
  };
  if (Object.prototype.hasOwnProperty.call(named, s)) {
    const c = named[s];
    return { r: c[0], g: c[1], b: c[2], a: c[3] };
  }
  if (s.startsWith('#')) {
    const hex = s.slice(1);
    if (!/^[0-9a-f]+$/.test(hex)) return null;
    if (hex.length === 3 || hex.length === 4) {
      return {
        r: parseInt(hex[0] + hex[0], 16),
        g: parseInt(hex[1] + hex[1], 16),
        b: parseInt(hex[2] + hex[2], 16),
        a: hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1,
      };
    }
    if (hex.length === 6 || hex.length === 8) {
      return {
        r: parseInt(hex.slice(0, 2), 16),
        g: parseInt(hex.slice(2, 4), 16),
        b: parseInt(hex.slice(4, 6), 16),
        a: hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1,
      };
    }
    return null;
  }
  const m = /^rgba?\(\s*([^)]+)\s*\)$/.exec(s);
  if (!m) return null;
  const body = m[1].trim();
  let chs;
  let aTok;
  if (body.includes(',')) {
    const p = body.split(',').map(x => x.trim());
    if (p.length !== 3 && p.length !== 4) return null;
    chs = p.slice(0, 3);
    aTok = p[3];
  } else {
    const sp = body.split('/').map(x => x.trim());
    if (sp.length > 2) return null;
    chs = sp[0].split(/\s+/).filter(Boolean);
    if (chs.length !== 3) return null;
    aTok = sp[1];
  }
  const vals = chs.map(t => (t.endsWith('%') ? (parseFloat(t) / 100) * 255 : parseFloat(t)));
  const a = aTok === undefined || aTok === '' ? 1 : (aTok.endsWith('%') ? parseFloat(aTok) / 100 : parseFloat(aTok));
  if (vals.some(v => !Number.isFinite(v)) || !Number.isFinite(a)) return null;
  return {
    r: Math.min(255, Math.max(0, vals[0])),
    g: Math.min(255, Math.max(0, vals[1])),
    b: Math.min(255, Math.max(0, vals[2])),
    a: Math.min(1, Math.max(0, a)),
  };
}

export function isZeroScaleTransformBidi(transform, scaleProp) {
  const parseFactor = tok => {
    const s = String(tok ?? '').trim();
    if (!s) return null;
    if (s.endsWith('%')) {
      const p = parseFloat(s.slice(0, -1));
      return Number.isFinite(p) ? p / 100 : null;
    }
    const n = parseFloat(s);
    return Number.isFinite(n) ? n : null;
  };
  const scaleRaw = String(scaleProp ?? '').trim().toLowerCase();
  if (scaleRaw && scaleRaw !== 'none') {
    const parts = scaleRaw.split(/\s+/).filter(Boolean).slice(0, 2);
    for (let i = 0; i < parts.length; i++) {
      const f = parseFactor(parts[i]);
      if (f !== null && Math.abs(f) < 1e-3) return true;
    }
  }
  const raw = String(transform ?? '').trim().toLowerCase();
  if (!raw || raw === 'none') return false;
  const matrixRe = /\bmatrix\(\s*([^)]+)\s*\)/g;
  let m;
  while ((m = matrixRe.exec(raw)) !== null) {
    const nums = m[1].split(/[,\s]+/).filter(Boolean).map(parseFloat);
    if (nums.length === 6 && nums.every(Number.isFinite)) {
      if (Math.hypot(nums[0], nums[1]) < 1e-3 || Math.hypot(nums[2], nums[3]) < 1e-3) return true;
    }
  }
  const matrix3dRe = /\bmatrix3d\(\s*([^)]+)\s*\)/g;
  while ((m = matrix3dRe.exec(raw)) !== null) {
    const nums = m[1].split(/[,\s]+/).filter(Boolean).map(parseFloat);
    if (nums.length === 16 && nums.every(Number.isFinite)) {
      if (Math.hypot(nums[0], nums[1], nums[2]) < 1e-3 || Math.hypot(nums[4], nums[5], nums[6]) < 1e-3) return true;
    }
  }
  const scaleRe = /\b(scale3d|scalex|scaley|scale)\(\s*([^)]+)\s*\)/g;
  while ((m = scaleRe.exec(raw)) !== null) {
    const fn = m[1];
    const parts = m[2].split(/[,\s]+/).filter(Boolean);
    const limit = fn === 'scalex' || fn === 'scaley' ? 1 : Math.min(2, parts.length);
    for (let i = 0; i < limit; i++) {
      const f = parseFactor(parts[i]);
      if (f !== null && Math.abs(f) < 1e-3) return true;
    }
  }
  return false;
}

export function nextAncestorBidi(node) {
  if (!node) return null;
  if (node.parentElement) return node.parentElement;
  const pn = node.parentNode;
  if (pn && pn.nodeType === 11 && pn.host) return pn.host;
  return null;
}

export function hasLayoutRootBidi() {
  try {
    const docEl = typeof document !== 'undefined' ? document.documentElement : null;
    if (!docEl || typeof docEl.getBoundingClientRect !== 'function') return false;
    const dr = docEl.getBoundingClientRect();
    return Boolean(dr && dr.width > 0);
  } catch {
    return false;
  }
}

export function isSubtreeHiddenBidi(el, cs, hasLayout = false) {
  if (!el || el.nodeType !== 1) return true;
  const tag = String(el.tagName || '').toUpperCase();
  if (/^(SCRIPT|STYLE|TEMPLATE|NOSCRIPT)$/.test(tag)) return true;
  if (el.hidden === true || el.getAttribute?.('aria-hidden') === 'true') return true;
  if (!cs) return false;
  if (cs.display === 'none') return true;
  const opacity = parseFloat(cs.opacity);
  if (Number.isFinite(opacity) && opacity <= 0.02) return true;
  if (isZeroScaleTransformBidi(cs.transform, cs.scale)) return true;

  const clipPath = String(cs.clipPath || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (clipPath && clipPath !== 'none') {
    const im = /^inset\(\s*([^)]+)\)/.exec(clipPath);
    if (im && im[1].split(/\s+/).some(t => t.endsWith('%') && parseFloat(t) >= 50)) return true;
    if (/^circle\(\s*0(?:px|%|em|rem)?(?:\s|$|\))/.test(clipPath)) return true;
    if (/^ellipse\(\s*0(?:px|%|em|rem)?[\s,]+0(?:px|%|em|rem)?/.test(clipPath)) return true;
    if (/^polygon\(\s*(?:0(?:px|%)?\s+0(?:px|%)?\s*,?\s*){2,}\)$/.test(clipPath)) return true;
  }

  const overflowCombined = String(cs.overflow || '') + ' ' + String(cs.overflowX || '') + ' ' + String(cs.overflowY || '');
  const overflowHidden = /hidden|clip/i.test(overflowCombined);
  if (overflowHidden) {
    const clip = String(cs.clip || '').trim().toLowerCase();
    const cm = /^rect\(\s*(-?\d+(?:\.\d+)?)(?:px)?[,\s]+(-?\d+(?:\.\d+)?)(?:px)?[,\s]+(-?\d+(?:\.\d+)?)(?:px)?[,\s]+(-?\d+(?:\.\d+)?)(?:px)?\s*\)$/.exec(clip);
    if (cm && (parseFloat(cm[2]) - parseFloat(cm[4]) <= 1) && (parseFloat(cm[3]) - parseFloat(cm[1]) <= 1)) return true;
  }

  const left = parseFloat(cs.left);
  const top = parseFloat(cs.top);
  const textIndent = parseFloat(cs.textIndent);
  if (
    (Number.isFinite(left) && left <= -4000) ||
    (Number.isFinite(top) && top <= -4000) ||
    (Number.isFinite(textIndent) && textIndent <= -4000)
  ) {
    return true;
  }
  const rawTr = String(cs.translate || '').trim().toLowerCase();
  if (rawTr && rawTr !== 'none') {
    const tp = rawTr.split(/\s+/);
    const tx = parseFloat(tp[0]);
    const ty = tp.length > 1 ? parseFloat(tp[1]) : 0;
    if ((Number.isFinite(tx) && (tx <= -4000 || tx >= 9000)) || (Number.isFinite(ty) && ty <= -4000)) {
      return true;
    }
  }
  const rawXf = String(cs.transform || '').trim().toLowerCase();
  if (rawXf && rawXf !== 'none') {
    const m2 = /^matrix\(([^)]+)\)$/.exec(rawXf);
    if (m2) {
      const nums = m2[1].split(',').map(v => parseFloat(v.trim()));
      if (nums.length === 6 && ((Number.isFinite(nums[4]) && (nums[4] <= -4000 || nums[4] >= 9000)) || (Number.isFinite(nums[5]) && nums[5] <= -4000))) {
        return true;
      }
    }
    const m3 = /^matrix3d\(([^)]+)\)$/.exec(rawXf);
    if (m3) {
      const nums = m3[1].split(',').map(v => parseFloat(v.trim()));
      if (nums.length === 16 && ((Number.isFinite(nums[12]) && (nums[12] <= -4000 || nums[12] >= 9000)) || (Number.isFinite(nums[13]) && nums[13] <= -4000))) {
        return true;
      }
    }
  }

  const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
  if (rect) {
    if (overflowHidden && rect.width <= 1 && rect.height <= 1) return true;
    if (hasLayout && tag !== 'HTML' && tag !== 'BODY' && tag !== 'BR') {
      const sx = typeof window !== 'undefined' && Number.isFinite(window.scrollX) ? window.scrollX : 0;
      const sy = typeof window !== 'undefined' && Number.isFinite(window.scrollY) ? window.scrollY : 0;
      if (rect.right + sx <= -500 || rect.bottom + sy <= -500) return true;
      if (cs.display !== 'contents' && (rect.width < 0.5 || rect.height < 0.5)) {
        if (overflowHidden) return true;
        const kids = el.children || [];
        let hasVisibleChild = false;
        for (let i = 0; i < kids.length; i++) {
          if (typeof kids[i].getBoundingClientRect === 'function') {
            const cr = kids[i].getBoundingClientRect();
            if (cr && cr.width >= 0.5 && cr.height >= 0.5) {
              hasVisibleChild = true;
              break;
            }
          }
        }
        if (!hasVisibleChild) return true;
      }
    }
  }
  return false;
}

export function isSelfTextHiddenBidi(el, cs) {
  if (!el || el.nodeType !== 1 || !cs) return false;
  const vis = String(cs.visibility || '').trim().toLowerCase();
  if (vis === 'hidden' || vis === 'collapse') return true;
  const fontSize = parseFloat(cs.fontSize);
  if (Number.isFinite(fontSize) && fontSize < 1) return true;
  const fg = parseRgbaBidi(cs.color);
  if (fg && fg.a <= 0.02) return true;
  if (fg) {
    let bg = null;
    let cur = el;
    let steps = 0;
    while (cur && cur.nodeType === 1 && steps < 24) {
      steps++;
      let curStyle = cur === el ? cs : null;
      if (!curStyle && typeof getComputedStyle === 'function') {
        try { curStyle = getComputedStyle(cur); } catch { break; }
      }
      const parsed = curStyle ? parseRgbaBidi(curStyle.backgroundColor) : null;
      if (parsed && parsed.a > 0.02) {
        bg = parsed;
        break;
      }
      cur = nextAncestorBidi(cur);
    }
    if (!bg) {
      let dark = false;
      try {
        const docEl = typeof document !== 'undefined' ? document.documentElement : null;
        if (docEl && typeof getComputedStyle === 'function') {
          dark = /\bdark\b/i.test(String(getComputedStyle(docEl).colorScheme || ''));
        }
      } catch { }
      if (!dark) bg = { r: 255, g: 255, b: 255, a: 1 };
    }
    if (bg && bg.a > 0.02) {
      const effR = fg.r * fg.a + bg.r * (1 - fg.a);
      const effG = fg.g * fg.a + bg.g * (1 - fg.a);
      const effB = fg.b * fg.a + bg.b * (1 - fg.a);
      if (Math.hypot(effR - bg.r, effG - bg.g, effB - bg.b) < 8) return true;
    }
  }
  return false;
}

export function isElementVisuallyHiddenBidi(el, hasLayout = hasLayoutRootBidi()) {
  if (!el || el.nodeType !== 1) return true;
  let cs = null;
  if (typeof getComputedStyle === 'function') {
    try { cs = getComputedStyle(el); } catch { cs = null; }
  }
  if (isSubtreeHiddenBidi(el, cs, hasLayout)) return true;
  if (isSelfTextHiddenBidi(el, cs)) return true;
  const ownVis = String(cs?.visibility || '').trim().toLowerCase();
  let anc = nextAncestorBidi(el);
  let depth = 0;
  let resolvedVis = ownVis === 'visible' || ownVis === 'hidden' || ownVis === 'collapse';
  while (anc && anc.nodeType === 1 && depth < 64) {
    depth++;
    let ancStyle = null;
    if (typeof getComputedStyle === 'function') {
      try { ancStyle = getComputedStyle(anc); } catch { break; }
    }
    if (isSubtreeHiddenBidi(anc, ancStyle, hasLayout)) return true;
    if (!resolvedVis && ancStyle) {
      const av = String(ancStyle.visibility || '').trim().toLowerCase();
      if (av === 'hidden' || av === 'collapse') return true;
      if (av === 'visible') resolvedVis = true;
    }
    anc = nextAncestorBidi(anc);
  }
  return false;
}

export function isTextNodeRenderedBidi(textNode, hasLayout) {
  const raw = String(textNode?.data ?? textNode?.nodeValue ?? textNode?.textContent ?? '');
  if (!raw.trim()) return true;
  if (!hasLayout || typeof document === 'undefined' || typeof document.createRange !== 'function') return true;
  try {
    const range = document.createRange();
    range.selectNodeContents(textNode);
    const r = range.getBoundingClientRect();
    if (r && (r.width < 0.5 || r.height < 0.5)) {
      const rects = typeof range.getClientRects === 'function' ? range.getClientRects() : null;
      if (!rects || rects.length === 0) return false;
      for (let i = 0; i < rects.length; i++) {
        if (rects[i].width >= 0.5 && rects[i].height >= 0.5) return true;
      }
      return false;
    }
  } catch { }
  return true;
}

export function collectVisibleTextBidi(node, stats = null, hasLayout = false, inheritedVisHidden = false) {
  if (!node) return '';
  if (node.nodeType === 3) {
    if (inheritedVisHidden) return '';
    if (!isTextNodeRenderedBidi(node, hasLayout)) {
      if (stats) stats.hiddenStrippedCount = (stats.hiddenStrippedCount || 0) + 1;
      return '';
    }
    return String(node.data ?? node.nodeValue ?? node.textContent ?? '');
  }
  if (node.nodeType !== 1) return '';
  const tag = String(node.tagName || '').toUpperCase();
  if (/^(SCRIPT|STYLE|TEMPLATE|NOSCRIPT)$/.test(tag)) return '';
  let cs = null;
  if (typeof getComputedStyle === 'function') {
    try { cs = getComputedStyle(node); } catch { cs = null; }
  }
  if (isSubtreeHiddenBidi(node, cs, hasLayout)) {
    if (stats) stats.hiddenStrippedCount = (stats.hiddenStrippedCount || 0) + 1;
    return '';
  }
  const ownVis = String(cs?.visibility || '').trim().toLowerCase();
  const visHidden = ownVis === 'visible' ? false : (ownVis === 'hidden' || ownVis === 'collapse' ? true : Boolean(inheritedVisHidden));
  const selfHidden = visHidden || isSelfTextHiddenBidi(node, cs);
  if (tag === 'BR') return selfHidden ? '' : '\n';
  let out = '';
  const appendPart = part => {
    if (!part) return;
    out += part;
  };
  if (node.shadowRoot && node.shadowRoot.childNodes?.length) {
    for (const child of node.shadowRoot.childNodes) {
      if (child.nodeType === 3) {
        if (!selfHidden) appendPart(collectVisibleTextBidi(child, stats, hasLayout, false));
      } else {
        appendPart(collectVisibleTextBidi(child, stats, hasLayout, visHidden));
      }
    }
  }
  const kids = node.childNodes;
  if (kids && kids.length > 0) {
    for (let i = 0; i < kids.length; i++) {
      const child = kids[i];
      if (child.nodeType === 3) {
        if (!selfHidden) appendPart(collectVisibleTextBidi(child, stats, hasLayout, false));
        else if (stats && String(child.data ?? child.nodeValue ?? '').trim()) {
          stats.hiddenStrippedCount = (stats.hiddenStrippedCount || 0) + 1;
        }
      } else if (child.nodeType === 1) {
        const part = collectVisibleTextBidi(child, stats, hasLayout, visHidden);
        if (part) {
          const childStyle = typeof getComputedStyle === 'function' ? (() => { try { return getComputedStyle(child); } catch { return null; } })() : null;
          const isBlock = childStyle && childStyle.display && !String(childStyle.display).startsWith('inline');
          if (isBlock && out && !/\s$/.test(out)) out += ' ';
          out += part;
          if (isBlock && !/\s$/.test(out)) out += ' ';
        }
      }
    }
    return out;
  }
  if (selfHidden) {
    if (stats && String(node.innerText ?? node.textContent ?? '').trim()) {
      stats.hiddenStrippedCount = (stats.hiddenStrippedCount || 0) + 1;
    }
    return '';
  }
  return String(node.innerText ?? node.textContent ?? '');
}

export function resolveDeepActiveElementBidi() {
  const doc = typeof document !== 'undefined' ? document : null;
  if (!doc) return { element: null, opaqueFrame: false, verified: false };
  let el = doc.activeElement ?? null;
  let depth = 0;
  let opaqueFrame = false;
  while (el && depth < 16) {
    depth++;
    if (el.shadowRoot && el.shadowRoot.activeElement && el.shadowRoot.activeElement !== el) {
      el = el.shadowRoot.activeElement;
      continue;
    }
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'IFRAME' || tag === 'FRAME') {
      let childDoc = null;
      try {
        childDoc = el.contentDocument || el.contentWindow?.document || null;
      } catch {
        opaqueFrame = true;
        break;
      }
      if (!childDoc) {
        opaqueFrame = true;
        break;
      }
      let inner = null;
      try {
        inner = childDoc.activeElement ?? null;
      } catch {
        opaqueFrame = true;
        break;
      }
      if (!inner || inner === el) {
        opaqueFrame = true;
        break;
      }
      el = inner;
      continue;
    }
    break;
  }
  return { element: el, opaqueFrame, verified: true };
}

export function isDesignModeBidi(el) {
  try {
    const doc = el?.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
    return String(doc?.designMode ?? '').trim().toLowerCase() === 'on';
  } catch {
    return false;
  }
}

export function isEditableNodeBidi(el) {
  if (!el || (el.nodeType !== 1 && !(el.nodeType === undefined && typeof el.tagName === 'string' && el.tagName))) return false;
  if (el.isContentEditable === true) return true;
  if (isDesignModeBidi(el)) return true;
  const ceAttr = el.getAttribute?.('contenteditable');
  return ceAttr !== null && ceAttr !== undefined && String(ceAttr).toLowerCase() !== 'false';
}

export function isCustomComboboxBidi(el) {
  if (!el || (el.nodeType !== 1 && !(el.nodeType === undefined && typeof el.tagName === 'string' && el.tagName))) return false;
  const tag = String(el.tagName || '').toUpperCase();
  if (tag === 'SELECT') return false;
  const role = String(el.getAttribute?.('role') ?? '').trim().toLowerCase();
  if (role === 'option' || role === 'listbox') return false;
  if (typeof el.closest === 'function' && el.closest('[role="listbox"], .ant-select-dropdown, .el-select-dropdown, .arco-select-popup, .arco-select-dropdown, .semi-select-option-list, .t-select__dropdown, .t-select__list, .ant-cascader-menus, .el-cascader-panel, .arco-cascader-popup, .semi-cascader-option-lists, .t-cascader__panel')) {
    return false;
  }
  const haspopup = String(el.getAttribute?.('aria-haspopup') ?? '').trim().toLowerCase();
  const hasPickerPopup = haspopup === 'listbox' || haspopup === 'tree' || haspopup === 'grid' || haspopup === 'dialog' || haspopup === 'menu';
  const hasControls = Boolean(String(el.getAttribute?.('aria-controls') ?? '').trim() || String(el.getAttribute?.('aria-owns') ?? '').trim());
  const PICKER_SHELL_SEL = '.ant-select, .ant-picker, .ant-cascader, .el-select, .el-date-editor, .el-cascader, .arco-select, .arco-select-view, .arco-picker, .arco-cascader, .arco-cascader-view, .semi-select, .semi-datepicker, .semi-cascader, .t-select, .t-select-input, .t-date-picker, .t-cascader, [data-radix-select-trigger], [data-headlessui-state]';
  const inPickerShell = Boolean(typeof el.closest === 'function' && el.closest(PICKER_SHELL_SEL));
  const isDirectPickerTrigger = Boolean(typeof el.matches === 'function' && el.matches(PICKER_SHELL_SEL));
  if (role === 'combobox') {
    if (tag === 'BUTTON' || tag === 'DIV' || tag === 'SPAN') return true;
    if (tag === 'INPUT' && (Boolean(el.readOnly) || el.getAttribute?.('aria-readonly') === 'true' || hasPickerPopup || hasControls || inPickerShell)) return true;
  }
  if (isDirectPickerTrigger && (tag === 'DIV' || tag === 'SPAN' || tag === 'BUTTON')) return true;
  if (tag === 'INPUT' && (Boolean(el.readOnly) || el.getAttribute?.('aria-readonly') === 'true') && (hasPickerPopup || inPickerShell)) {
    return true;
  }
  if (tag === 'BUTTON' && haspopup === 'listbox') return true;
  return false;
}

export function readElementLabelTextBidi(el) {
  if (!el || (el.nodeType !== 1 && !(el.nodeType === undefined && typeof el.tagName === 'string' && el.tagName))) return '';
  const parts = [];
  const root = typeof el.getRootNode === 'function' ? el.getRootNode() : (typeof document !== 'undefined' ? document : null);
  const labelledBy = String(el.getAttribute?.('aria-labelledby') ?? '').trim();
  if (labelledBy && root && typeof root.getElementById === 'function') {
    for (const id of labelledBy.split(/\s+/).filter(Boolean)) {
      const ref = root.getElementById(id);
      if (ref) parts.push(String(ref.textContent ?? '').trim());
    }
  }
  const describedBy = String(el.getAttribute?.('aria-describedby') ?? '').trim();
  if (describedBy && root && typeof root.getElementById === 'function') {
    for (const id of describedBy.split(/\s+/).filter(Boolean)) {
      const ref = root.getElementById(id);
      if (ref) parts.push(String(ref.textContent ?? '').trim());
    }
  }
  if (el.labels && el.labels.length) {
    for (const lbl of Array.from(el.labels).slice(0, 3)) {
      parts.push(String(lbl?.innerText ?? lbl?.textContent ?? '').trim());
    }
  }
  if (!parts.length && typeof el.closest === 'function') {
    const wrap = el.closest('label');
    if (wrap) parts.push(String(wrap.innerText ?? wrap.textContent ?? '').trim());
  }
  if (typeof el.closest === 'function') {
    const grp = el.closest('[role="group"], fieldset');
    if (grp && grp !== el) {
      const grpLabel = String(grp.getAttribute?.('aria-label') ?? '').trim();
      if (grpLabel) parts.push(grpLabel);
      const grpBy = String(grp.getAttribute?.('aria-labelledby') ?? '').trim();
      if (grpBy && root && typeof root.getElementById === 'function') {
        for (const id of grpBy.split(/\s+/).filter(Boolean)) {
          const ref = root.getElementById(id);
          if (ref) parts.push(String(ref.textContent ?? '').trim());
        }
      }
      if (String(grp.tagName || '').toUpperCase() === 'FIELDSET' && typeof grp.querySelector === 'function') {
        const legend = grp.querySelector('legend');
        if (legend) parts.push(String(legend.textContent ?? '').trim());
      }
    }
  }
  return parts.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
}

export function inspectElementSensitivityBidi(rawEl) {
  let el = rawEl;
  const isElem = node => Boolean(node && (node.nodeType === 1 || (node.nodeType === undefined && typeof node.tagName === 'string' && node.tagName.length > 0)));
  if (isElem(el) && String(el.tagName || '').toUpperCase() === 'LABEL' && el.control) {
    el = el.control;
  }
  if (!isElem(el)) {
    return { verified: false, sensitive: false, reason: 'not_an_element', isField: false, isContentEditable: false, isDesignMode: false, tag: '', inputType: undefined, role: undefined };
  }
  const tag = String(el.tagName || '').toUpperCase();
  const attr = name => String(el.getAttribute?.(name) ?? '').trim();
  const inputType = tag === 'INPUT' ? String(el.type || attr('type') || 'text').toLowerCase().trim() : '';
  const role = attr('role').toLowerCase();
  const isDesignMode = isDesignModeBidi(el);
  const isContentEditable = isEditableNodeBidi(el);
  const autoCompleteAria = attr('aria-autocomplete').toLowerCase();
  const customCombobox = isCustomComboboxBidi(el);
  const isEditableRole = role === 'textbox' || role === 'searchbox' ||
    (role === 'combobox' && (isContentEditable || customCombobox || autoCompleteAria === 'inline' || autoCompleteAria === 'list' || autoCompleteAria === 'both')) ||
    role === 'spinbutton';
  const isField = (tag === 'INPUT' && !['button', 'submit', 'reset', 'image', 'hidden'].includes(inputType)) ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    isContentEditable ||
    isEditableRole;

  const base = {
    verified: true,
    isField,
    isContentEditable,
    isDesignMode,
    customCombobox,
    tag: tag.toLowerCase(),
    inputType: inputType || undefined,
    role: role || undefined,
  };

  if (tag === 'INPUT' && inputType === 'password') {
    return { ...base, sensitive: true, reason: 'password_input' };
  }

  const hosts = [el];
  if (isContentEditable && typeof el.closest === 'function') {
    const ceHost = el.closest('[contenteditable]');
    if (ceHost && ceHost !== el) hosts.push(ceHost);
  }

  const SENSITIVE_AC_RE = /^(?:current-password|new-password|one-time-code|webauthn|cc-.*)$/i;
  for (const node of hosts) {
    const acRaw = String(node.getAttribute?.('autocomplete') ?? node.autocomplete ?? '').toLowerCase();
    const tokens = acRaw.split(/\s+/).filter(Boolean);
    if (tokens.some(tok => SENSITIVE_AC_RE.test(tok))) {
      return { ...base, sensitive: true, reason: 'sensitive_autocomplete' };
    }
    if (typeof getComputedStyle === 'function') {
      let cs = null;
      try { cs = getComputedStyle(node); } catch { cs = null; }
      if (cs) {
        const ts = String(
          cs.webkitTextSecurity ||
          cs.WebkitTextSecurity ||
          (typeof cs.getPropertyValue === 'function' ? (cs.getPropertyValue('-webkit-text-security') || cs.getPropertyValue('text-security')) : '') ||
          ''
        ).trim().toLowerCase();
        if (ts && ts !== 'none') {
          return { ...base, sensitive: true, reason: 'text_security_masked' };
        }
      }
    }
    const inlineStyle = String(node.style?.webkitTextSecurity || node.style?.getPropertyValue?.('-webkit-text-security') || node.style?.getPropertyValue?.('text-security') || '').trim().toLowerCase();
    if (inlineStyle && inlineStyle !== 'none') {
      return { ...base, sensitive: true, reason: 'text_security_masked' };
    }
  }

  if (isField) {
    const attrParts = [];
    for (const node of hosts) {
      attrParts.push(
        node.getAttribute?.('name'),
        node.getAttribute?.('id') ?? node.id,
        node.getAttribute?.('aria-label'),
        node.getAttribute?.('placeholder') ?? node.placeholder,
        node.getAttribute?.('title'),
        readElementLabelTextBidi(node),
      );
    }
    const combined = attrParts
      .filter(Boolean)
      .join(' ')
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2');
    const SENSITIVE_FIELD_RE = /(?:^|[^a-z])(?:password|passwd|pwd|passcode|passphrase|otp|one[-_ ]?time|totp|mfa|2fa|two[-_ ]?factor|multi[-_ ]?factor|verification[-_ ]?code|security[-_ ]?code|auth[-_ ]?code|sms[-_ ]?code|email[-_ ]?code|otp[-_ ]?code|recovery[-_ ]?code|backup[-_ ]?code|pin|cvv|cvc|csc|cc[-_ ]?(?:number|csc|cvv|exp|name)|credit[-_ ]?card|bank[-_ ]?card|card[-_ ]?num(?:ber)?|secret|private[-_ ]?key|api[-_ ]?key|ssh[-_ ]?key|client[-_ ]?secret|access[-_ ]?token|refresh[-_ ]?token|auth[-_ ]?token|bearer[-_ ]?token|session[-_ ]?token|api[-_ ]?token|seed[-_ ]?phrase|mnemonic)(?:[^a-z]|$)|密码|口令|验证码|校验码|动态码|安全码|支付码|密钥|秘钥|私钥|助记词|恢复码|卡号|银行卡|信用卡/i;
    if (SENSITIVE_FIELD_RE.test(combined)) {
      return { ...base, sensitive: true, reason: 'sensitive_field_metadata' };
    }
    const inputMode = attr('inputmode').toLowerCase();
    const maxLen = Number(el.getAttribute?.('maxlength') ?? el.maxLength ?? -1);
    if (inputMode === 'numeric' && maxLen > 0 && maxLen <= 8 && /(?:^|[^a-z])(?:code|verify|sms|auth|digit)(?:[^a-z]|$)|校验|验证|短信/i.test(combined)) {
      return { ...base, sensitive: true, reason: 'sensitive_otp_pattern' };
    }
    try {
      const safeVal = String(readSafeValue(el) ?? '');
      if (/^\[redacted(?:; length=\d+)?\]/.test(safeVal)) {
        return { ...base, sensitive: true, reason: 'redacted_value' };
      }
    } catch { }
  }

  return { ...base, sensitive: false, reason: null };
}

export function isRichPlaceholderNodeBidi(node) {
  if (!node || node.nodeType !== 1) return false;
  if (node.getAttribute?.('aria-hidden') === 'true') return true;
  if (node.getAttribute?.('data-slate-placeholder') === 'true') return true;
  if (node.hasAttribute?.('data-placeholder-node')) return true;
  const ce = node.getAttribute?.('contenteditable');
  if (ce !== null && ce !== undefined && String(ce).toLowerCase() === 'false') return true;
  const cls = String(node.className ?? '');
  if (/\b(?:public-DraftEditorPlaceholder-root|ql-placeholder|ProseMirror-placeholder|is-editor-empty)\b/.test(cls)) return true;
  return false;
}

export function readEditableTextBidi(el) {
  if (!el) return '';
  const hasPlaceholderChild = Boolean(
    typeof el.querySelector === 'function' &&
    el.querySelector('[data-slate-placeholder="true"], [data-placeholder-node], .public-DraftEditorPlaceholder-root, [aria-hidden="true"], [contenteditable="false"]')
  );
  if (!hasPlaceholderChild) {
    return String(el.innerText ?? el.textContent ?? '');
  }
  const collect = node => {
    if (!node) return '';
    if (node.nodeType === 3) return String(node.data ?? node.nodeValue ?? '');
    if (node.nodeType !== 1) return '';
    if (node !== el && isRichPlaceholderNodeBidi(node)) return '';
    const tag = String(node.tagName || '').toUpperCase();
    if (tag === 'BR') return '\n';
    let out = '';
    const kids = node.childNodes || [];
    for (let i = 0; i < kids.length; i++) {
      const part = collect(kids[i]);
      if (part) out += part;
    }
    if (node !== el && /^(DIV|P|LI|BLOCKQUOTE|PRE|H[1-6]|TR)$/.test(tag) && out && !out.endsWith('\n')) {
      out += '\n';
    }
    return out;
  };
  return collect(el).replace(/\n+$/, '');
}

export function readSensitiveSafeValueBidi(el) {
  if (!el) return '';
  let info = null;
  try { info = inspectElementSensitivityBidi(el); } catch { info = { sensitive: true }; }
  if (info?.sensitive) {
    const rawLen = 'value' in el && typeof el.value === 'string'
      ? el.value.length
      : String(el.textContent ?? '').length;
    return '[redacted; length=' + rawLen + ']';
  }
  const tag = String(el.tagName || '').toUpperCase();
  if (!/^(INPUT|TEXTAREA|SELECT)$/.test(tag) && isEditableNodeBidi(el)) {
    return readEditableTextBidi(el);
  }
  const role = String(el.getAttribute?.('role') ?? '').trim().toLowerCase();
  if (role === 'slider' || role === 'spinbutton' || role === 'progressbar') {
    const vt = el.getAttribute?.('aria-valuetext');
    if (vt !== null && vt !== undefined && String(vt).trim() !== '') return String(vt);
    const vn = el.getAttribute?.('aria-valuenow');
    if (vn !== null && vn !== undefined && String(vn).trim() !== '') return String(vn);
  }
  return readSafeValue(el);
}

export function selectEditableRangeBidi(el, collapseToEnd = false) {
  if (!el || !el.isConnected) return { ok: false, reason: 'detached' };
  const doc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
  const win = doc?.defaultView || (typeof window !== 'undefined' ? window : null);
  const sel = win?.getSelection?.() || doc?.getSelection?.() || null;
  if (typeof el.focus === 'function') {
    try { el.focus({ preventScroll: true }); } catch { try { el.focus(); } catch { } }
  }
  if (!doc || !sel || typeof doc.createRange !== 'function') {
    return { ok: false, reason: 'no_selection_api', doc, sel: null, range: null };
  }
  try {
    const range = doc.createRange();
    const editableKids = [];
    const kids = el.childNodes || [];
    for (let i = 0; i < kids.length; i++) {
      const k = kids[i];
      if (k.nodeType === 1 && isRichPlaceholderNodeBidi(k)) continue;
      editableKids.push(k);
    }
    if (editableKids.length > 0) {
      range.setStartBefore(editableKids[0]);
      range.setEndAfter(editableKids[editableKids.length - 1]);
    } else {
      range.selectNodeContents(el);
    }
    if (collapseToEnd) range.collapse(false);
    // Selection fence: verify start/end stay strictly inside el.
    if (typeof el.contains === 'function' && (!el.contains(range.startContainer) || !el.contains(range.endContainer))) {
      range.selectNodeContents(el);
      if (collapseToEnd) range.collapse(false);
    }
    sel.removeAllRanges();
    sel.addRange(range);
    return { ok: true, doc, sel, range };
  } catch {
    return { ok: false, reason: 'range_failed', doc, sel, range: null };
  }
}

export function pastePlainTextBidi(el, text) {
  if (!el || !el.isConnected) return { consumed: false, reason: 'detached' };
  const wanted = String(text ?? '');
  const before = readEditableTextBidi(el);
  try {
    if (typeof DataTransfer === 'function' && typeof ClipboardEvent === 'function') {
      const dt = new DataTransfer();
      dt.setData('text/plain', wanted);
      const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
      const notCanceled = el.dispatchEvent(ev);
      const after = el.isConnected ? readEditableTextBidi(el) : '';
      if (!notCanceled || after !== before) {
        return { consumed: true, method: 'clipboard_paste_event' };
      }
    }
  } catch { }
  return { consumed: false, method: 'none' };
}

export function setRichTextContentBidi(el, wanted) {
  const targetText = String(wanted ?? '');
  const selRes = selectEditableRangeBidi(el, false);
  const doc = selRes.doc || el.ownerDocument || (typeof document !== 'undefined' ? document : null);

  // Step 1: Fire cancelable beforeinput so ProseMirror/Slate/Lexical can intercept cleanly.
  const dispatchBeforeInput = (inputType, data) => {
    try {
      if (typeof InputEvent === 'function') {
        const bi = new InputEvent('beforeinput', {
          bubbles: true,
          cancelable: true,
          inputType,
          data: data === undefined ? null : data,
        });
        return !el.dispatchEvent(bi);
      }
    } catch { }
    return false;
  };

  if (targetText === '') {
    const handled = dispatchBeforeInput('deleteContentBackward', null);
    if (!handled && el.isConnected) {
      let execOk = false;
      try {
        if (doc && typeof doc.execCommand === 'function') {
          execOk = Boolean(doc.execCommand('delete', false));
        }
      } catch { }
      if ((!execOk || readEditableTextBidi(el).trim().length > 0) && el.isConnected) {
        if (selRes.ok && selRes.range) {
          try { selRes.range.deleteContents(); } catch { }
        } else {
          el.textContent = '';
        }
        try {
          if (typeof InputEvent === 'function') {
            el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward', data: null }));
          }
        } catch { }
      }
    }
    return { method: handled ? 'beforeinput_delete' : 'selection_delete' };
  }

  // Step 2: Synthetic ClipboardEvent('paste') — handled natively by ProseMirror/Slate/Lexical/Quill/CKEditor5/CodeMirror6.
  const pasted = pastePlainTextBidi(el, targetText);
  if (pasted.consumed) {
    return { method: 'clipboard_paste_event' };
  }

  // Step 3: Native editor command pipeline (doc.execCommand('insertText')) — updates Gecko editor state cleanly.
  if (el.isConnected && doc && typeof doc.execCommand === 'function') {
    const beforeExec = readEditableTextBidi(el);
    try {
      const ok = doc.execCommand('insertText', false, targetText);
      const afterExec = el.isConnected ? readEditableTextBidi(el) : '';
      if (ok && (afterExec === targetText || afterExec !== beforeExec)) {
        return { method: 'execCommand_insertText' };
      }
    } catch { }
  }

  // Step 4: Selection/Range replacement with beforeinput + input (avoids destroying sibling placeholder/state wrappers).
  if (el.isConnected) {
    const handled = dispatchBeforeInput('insertReplacementText', targetText);
    if (!handled && el.isConnected) {
      if (selRes.ok && selRes.range && doc && typeof doc.createTextNode === 'function') {
        try {
          selRes.range.deleteContents();
          const lines = targetText.split('\n');
          const frag = typeof doc.createDocumentFragment === 'function' ? doc.createDocumentFragment() : null;
          if (frag && lines.length > 1) {
            for (let i = 0; i < lines.length; i++) {
              if (i > 0) frag.appendChild(doc.createElement('br'));
              if (lines[i]) frag.appendChild(doc.createTextNode(lines[i]));
            }
            selRes.range.insertNode(frag);
          } else {
            const tn = doc.createTextNode(targetText);
            selRes.range.insertNode(tn);
          }
          selRes.range.collapse(false);
          if (selRes.sel) {
            selRes.sel.removeAllRanges();
            selRes.sel.addRange(selRes.range);
          }
        } catch {
          el.textContent = targetText;
        }
      } else {
        el.textContent = targetText;
      }
      if (el.isConnected) {
        try {
          if (typeof InputEvent === 'function') {
            el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText', data: targetText }));
          }
        } catch { }
      }
    }
    return { method: handled ? 'beforeinput_replacement' : 'selection_range_insert' };
  }
  return { method: 'detached_during_edit' };
}

export function findScrollableAncestorsBidi(el) {
  const out = [];
  let cur = nextAncestorBidi(el);
  let steps = 0;
  while (cur && cur.nodeType === 1 && steps < 48) {
    steps++;
    const tag = String(cur.tagName || '').toUpperCase();
    if (tag === 'HTML' || tag === 'BODY') {
      cur = nextAncestorBidi(cur);
      continue;
    }
    let cs = null;
    if (typeof getComputedStyle === 'function') {
      try { cs = getComputedStyle(cur); } catch { cs = null; }
    }
    const oy = String(cs?.overflowY || cs?.overflow || '').toLowerCase();
    const ox = String(cs?.overflowX || cs?.overflow || '').toLowerCase();
    const canScrollY = /(?:auto|scroll|overlay)/.test(oy) && (cur.scrollHeight || 0) > (cur.clientHeight || 0) + 1;
    const canScrollX = /(?:auto|scroll|overlay)/.test(ox) && (cur.scrollWidth || 0) > (cur.clientWidth || 0) + 1;
    if (canScrollY || canScrollX) out.push({ el: cur, canScrollY, canScrollX });
    cur = nextAncestorBidi(cur);
  }
  return out;
}

export function isStickyOrFixedAncestorBidi(node) {
  let cur = node;
  let steps = 0;
  while (cur && cur.nodeType === 1 && steps < 20) {
    steps++;
    let cs = null;
    if (typeof getComputedStyle === 'function') {
      try { cs = getComputedStyle(cur); } catch { cs = null; }
    }
    const pos = String(cs?.position || '').toLowerCase();
    if (pos === 'sticky' || pos === 'fixed') return cur;
    cur = nextAncestorBidi(cur);
  }
  return null;
}

export function sampleElementHitPointsBidi(rect, clipBox) {
  if (!rect || rect.width < 1 || rect.height < 1) return [];
  const left = Math.max(clipBox.left, rect.left);
  const top = Math.max(clipBox.top, rect.top);
  const right = Math.min(clipBox.right, rect.right);
  const bottom = Math.min(clipBox.bottom, rect.bottom);
  const w = right - left;
  const h = bottom - top;
  if (w < 1 || h < 1) return [];
  const cx = left + w / 2;
  const cy = top + h / 2;
  const clampX = v => Math.max(left + 0.5, Math.min(right - 0.5, v));
  const clampY = v => Math.max(top + 0.5, Math.min(bottom - 0.5, v));
  const pts = [
    { x: cx, y: cy, isCenter: true },
    { x: cx, y: clampY(top + h * 0.78), isCenter: false },
    { x: cx, y: clampY(bottom - Math.max(2, Math.min(6, h * 0.12))), isCenter: false },
    { x: cx, y: clampY(top + h * 0.22), isCenter: false },
    { x: clampX(left + w * 0.22), y: cy, isCenter: false },
    { x: clampX(left + w * 0.78), y: cy, isCenter: false },
    { x: clampX(left + w * 0.78), y: clampY(bottom - Math.max(2, Math.min(6, h * 0.12))), isCenter: false },
  ];
  return pts;
}

export function probeElementHitBidi(el, clipBox) {
  const r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
  if (!r || !r.width || !r.height) return { visible: false, occluded: true, hitPoint: null, coveringEl: null, stickyEl: null };
  const pts = sampleElementHitPointsBidi(r, clipBox);
  if (!pts.length) return { visible: false, occluded: true, hitPoint: null, coveringEl: null, stickyEl: null };
  const root = typeof el.getRootNode === 'function' ? el.getRootNode() : (typeof document !== 'undefined' ? document : null);
  const hitFn = typeof root?.elementFromPoint === 'function'
    ? (x, y) => root.elementFromPoint(x, y)
    : (typeof document !== 'undefined' && typeof document.elementFromPoint === 'function' ? (x, y) => document.elementFromPoint(x, y) : null);
  if (!hitFn) {
    return { visible: true, occluded: false, hitPoint: pts[0], coveringEl: null, stickyEl: null, rect: r };
  }
  let firstCovering = null;
  let firstSticky = null;
  for (let i = 0; i < pts.length; i++) {
    const pt = pts[i];
    let hit = null;
    try { hit = hitFn(pt.x, pt.y); } catch { hit = null; }
    if (!hit || hit === el || (typeof el.contains === 'function' && el.contains(hit))) {
      return { visible: true, occluded: false, hitPoint: pt, coveringEl: null, stickyEl: null, rect: r };
    }
    if (!firstCovering) firstCovering = hit;
    if (!firstSticky) {
      const st = isStickyOrFixedAncestorBidi(hit);
      if (st) firstSticky = st;
    }
  }
  return { visible: true, occluded: true, hitPoint: null, coveringEl: firstCovering, stickyEl: firstSticky, rect: r };
}

export function scrollElementClearOfStickyBidi(el, stickyEl, rect) {
  if (!el || !stickyEl || typeof stickyEl.getBoundingClientRect !== 'function') return false;
  const sr = stickyEl.getBoundingClientRect();
  const tr = rect || (typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null);
  if (!sr || !tr) return false;
  const vh = typeof window !== 'undefined' ? (window.innerHeight || 720) : 720;
  // Ignore full-screen modal overlays; only adjust for top/bottom sticky bars (< 40% viewport height).
  if (sr.height <= 0 || sr.height >= vh * 0.4) return false;
  let deltaY = 0;
  if (sr.top <= vh * 0.45 && sr.bottom > tr.top) {
    // Covered by top sticky/fixed bar -> scroll up (negative deltaY) to push target below bar.
    deltaY = -(Math.ceil(sr.bottom - tr.top) + 16);
  } else if (sr.bottom >= vh * 0.55 && sr.top < tr.bottom) {
    // Covered by bottom sticky/fixed bar -> scroll down (positive deltaY) to push target above bar.
    deltaY = Math.ceil(tr.bottom - sr.top) + 16;
  }
  if (!deltaY) return false;
  const containers = findScrollableAncestorsBidi(el).filter(c => c.canScrollY);
  for (let i = 0; i < containers.length; i++) {
    const c = containers[i].el;
    const before = c.scrollTop;
    c.scrollTop = before + deltaY;
    if (c.scrollTop !== before) return true;
  }
  if (typeof window !== 'undefined' && typeof window.scrollBy === 'function') {
    const beforeY = window.scrollY;
    window.scrollBy({ left: 0, top: deltaY, behavior: 'instant' });
    return window.scrollY !== beforeY;
  }
  return false;
}

export function findPrimaryScrollContainerBidi() {
  if (typeof document === 'undefined' || !document.body) return null;
  const preferred = document.querySelectorAll?.('main, [role="main"], [data-scroll-container], .ant-layout-content, .el-main') ?? [];
  const checkCand = node => {
    if (!node || node.nodeType !== 1) return null;
    let cs = null;
    if (typeof getComputedStyle === 'function') {
      try { cs = getComputedStyle(node); } catch { cs = null; }
    }
    if (!cs || cs.display === 'none' || cs.visibility === 'hidden') return null;
    const oy = String(cs.overflowY || cs.overflow || '').toLowerCase();
    if (!/(?:auto|scroll|overlay)/.test(oy)) return null;
    const maxY = (node.scrollHeight || 0) - (node.clientHeight || 0);
    if (maxY <= 20 || (node.clientHeight || 0) < 120 || (node.clientWidth || 0) < 120) return null;
    return { node, score: (node.clientHeight || 0) * (node.clientWidth || 0) + maxY };
  };
  let best = null;
  for (let i = 0; i < preferred.length; i++) {
    const hit = checkCand(preferred[i]);
    if (hit && (!best || hit.score > best.score)) best = hit;
  }
  if (best) return best.node;
  const all = document.body.querySelectorAll?.('div, section, article, ul, ol') ?? [];
  const lim = Math.min(all.length, 300);
  for (let i = 0; i < lim; i++) {
    const hit = checkCand(all[i]);
    if (hit && (!best || hit.score > best.score)) best = hit;
  }
  return best?.node ?? null;
}

export function findVisibleComboboxOptionsBidi(el) {
  const doc = el?.ownerDocument || (typeof document !== 'undefined' ? document : null);
  const root = typeof el?.getRootNode === 'function' ? el.getRootNode() : doc;
  const containers = [];
  const seen = new Set();
  const pushContainer = node => {
    if (!node || node.nodeType !== 1 || seen.has(node)) return;
    if (isElementVisuallyHiddenBidi(node, hasLayoutRootBidi())) return;
    seen.add(node);
    containers.push(node);
  };
  for (const attrName of ['aria-controls', 'aria-owns']) {
    const ids = String(el?.getAttribute?.(attrName) ?? '').trim().split(/\s+/).filter(Boolean);
    for (const id of ids) {
      const ref = root?.getElementById?.(id) ?? doc?.getElementById?.(id) ?? null;
      if (ref) pushContainer(ref);
    }
  }
  if (!containers.length && doc && typeof doc.querySelectorAll === 'function') {
    const listboxes = Array.from(doc.querySelectorAll(
      '[role="listbox"], .ant-select-dropdown:not(.ant-select-dropdown-hidden), .ant-cascader-dropdown:not(.ant-cascader-dropdown-hidden), .ant-cascader-menus, .el-select-dropdown, .el-cascader__dropdown, .el-cascader-panel, .el-cascader-menu, .arco-select-popup, .arco-select-dropdown, .arco-cascader-popup, .arco-cascader-list, .semi-select-option-list, .semi-cascader-option-lists, .semi-cascader-popover, .t-select__dropdown, .t-select__list, .t-cascader__panel, .t-cascader__menu, [data-radix-popper-content-wrapper] [role="listbox"]'
    ));
    // Prefer latest-mounted portal overlays at the end of document.body.
    for (let i = listboxes.length - 1; i >= 0; i--) {
      pushContainer(listboxes[i]);
    }
  }
  const hasLayout = hasLayoutRootBidi();
  const options = [];
  for (const box of containers) {
    const items = typeof box.querySelectorAll === 'function'
      ? box.querySelectorAll(
          '[role="option"], .ant-select-item-option, .ant-cascader-menu-item, .el-select-dropdown__item, .el-cascader-node, .arco-select-option, .arco-cascader-list-item, .semi-select-option, .semi-cascader-option, .t-select-option, .t-cascader__item'
        )
      : [];
    for (let i = 0; i < items.length; i++) {
      const opt = items[i];
      if (!opt || opt.nodeType !== 1) continue;
      if (isElementVisuallyHiddenBidi(opt, hasLayout)) continue;
      const label = sanitizeInvisibleTextBidi(
        opt.getAttribute?.('aria-label') || opt.getAttribute?.('title') || collectVisibleTextBidi(opt, null, hasLayout, false) || opt.textContent || ''
      ).text.replace(/\s+/g, ' ').trim();
      const val = String(opt.getAttribute?.('data-value') ?? opt.getAttribute?.('value') ?? '').trim();
      const cls = opt.classList;
      const disabled = Boolean(
        opt.getAttribute?.('aria-disabled') === 'true' ||
        opt.hasAttribute?.('disabled') ||
        (typeof cls?.contains === 'function' && (
          cls.contains('ant-select-item-option-disabled') ||
          cls.contains('ant-cascader-menu-item-disabled') ||
          cls.contains('is-disabled') ||
          cls.contains('arco-select-option-disabled') ||
          cls.contains('arco-cascader-list-item-disabled') ||
          cls.contains('semi-select-option-disabled') ||
          cls.contains('semi-cascader-option-disabled') ||
          cls.contains('t-is-disabled')
        ))
      );
      options.push({ el: opt, label, value: val, disabled });
    }
    if (options.length) break;
  }
  return options;
}

export function pickComboboxOptionBidi(el, wanted, matchBy) {
  if (matchBy !== undefined && matchBy !== null && matchBy !== 'label' && matchBy !== 'value') {
    return { ok: false, reason: 'invalid_arguments' };
  }
  const options = findVisibleComboboxOptionsBidi(el);
  if (!options.length) return { ok: false, reason: 'listbox_not_open', candidates: [] };
  const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  const target = norm(wanted);
  const matches = options.filter(opt => {
    if (matchBy === 'value') return opt.value !== '' && norm(opt.value) === target;
    if (matchBy === 'label') return norm(opt.label) === target;
    return norm(opt.label) === target || (opt.value !== '' && norm(opt.value) === target);
  });
  if (!matches.length) {
    return {
      ok: false,
      reason: 'option_not_found',
      candidates: options.filter(o => !o.disabled).slice(0, 8).map(o => o.label || o.value).filter(Boolean),
    };
  }
  if (matches.length > 1) {
    return { ok: false, reason: 'option_ambiguous', candidates: matches.slice(0, 8).map(o => o.label || o.value) };
  }
  const chosen = matches[0];
  if (chosen.disabled) return { ok: false, reason: 'option_disabled' };
  if (typeof chosen.el.scrollIntoView === 'function') {
    try { chosen.el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' }); } catch { }
  }
  if (typeof chosen.el.click === 'function') chosen.el.click();
  else chosen.el.dispatchEvent?.(new MouseEvent('click', { bubbles: true, cancelable: true }));
  return { ok: true, label: chosen.label, value: chosen.value || chosen.label };
}

export function extractStructuredExcerptBidi(targetEl = null) {
  const doc = targetEl?.ownerDocument || (typeof document !== 'undefined' ? document : null);
  const hasLayout = hasLayoutRootBidi();
  const cleanCell = raw => sanitizeInvisibleTextBidi(String(raw ?? '')).text.replace(/[\t\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  const cellText = cell => {
    if (!cell || cell.nodeType !== 1) return '';
    if (isElementVisuallyHiddenBidi(cell, hasLayout)) return '';
    try {
      const sens = inspectElementSensitivityBidi(cell);
      if (sens?.sensitive) return '[redacted]';
      if (typeof cell.querySelectorAll === 'function') {
        const innerFields = cell.querySelectorAll('input,textarea,select,[contenteditable],[autocomplete]');
        for (let i = 0; i < innerFields.length && i < 16; i++) {
          const iSens = inspectElementSensitivityBidi(innerFields[i]);
          if (!iSens || iSens.verified !== true || iSens.sensitive === true) return '[redacted]';
        }
      }
    } catch { return '[redacted]'; }
    return cleanCell(collectVisibleTextBidi(cell, null, hasLayout, false) || cell.innerText || cell.textContent || '');
  };
  const extractTableObj = tbl => {
    if (!tbl || tbl.nodeType !== 1 || isElementVisuallyHiddenBidi(tbl, hasLayout)) return null;
    const isHtml = String(tbl.tagName || '').toUpperCase() === 'TABLE';
    const rawRows = isHtml
      ? Array.from(tbl.querySelectorAll?.('tr') ?? [])
      : Array.from(tbl.querySelectorAll?.('[role="row"]') ?? []);
    const visibleRows = rawRows.filter(r => r && r.nodeType === 1 && !isElementVisuallyHiddenBidi(r, hasLayout));
    if (!visibleRows.length) return null;
    const MAX_ROWS = 25;
    const MAX_COLS = 16;
    const truncated = visibleRows.length > MAX_ROWS;
    let headers = [];
    const dataRows = [];
    const tsvLines = [];
    let colCount = 0;
    for (let i = 0; i < Math.min(visibleRows.length, MAX_ROWS); i++) {
      const r = visibleRows[i];
      const cells = isHtml
        ? Array.from(r.cells || r.querySelectorAll?.('th, td') || [])
        : Array.from(r.querySelectorAll?.('[role="columnheader"], [role="rowheader"], [role="cell"], [role="gridcell"]') || []);
      const limited = cells.slice(0, MAX_COLS);
      if (!limited.length) continue;
      const vals = limited.map(cellText);
      if (vals.every(v => !v)) continue;
      if (vals.length > colCount) colCount = vals.length;
      const isHeaderRow = i === 0 && (
        limited.every(c => String(c.tagName || '').toUpperCase() === 'TH' || String(c.getAttribute?.('role') || '').toLowerCase() === 'columnheader')
        || (isHtml && r.parentElement && String(r.parentElement.tagName || '').toUpperCase() === 'THEAD')
      );
      if (isHeaderRow && !headers.length) {
        headers = vals;
      } else {
        dataRows.push(vals);
      }
      tsvLines.push(vals.join('\t'));
    }
    if (!tsvLines.length) return null;
    let caption = '';
    if (isHtml && typeof tbl.querySelector === 'function') {
      const capEl = tbl.querySelector('caption');
      if (capEl && !isElementVisuallyHiddenBidi(capEl, hasLayout)) caption = cleanCell(capEl.textContent || '');
    }
    if (!caption) caption = cleanCell(tbl.getAttribute?.('aria-label') || readElementLabelTextBidi(tbl) || '');
    return {
      kind: isHtml ? 'html_table' : 'aria_grid',
      ...(caption ? { caption } : {}),
      ...(headers.length ? { headers } : {}),
      rows: dataRows,
      rowCount: visibleRows.length,
      colCount,
      tsv: tsvLines.join('\n').slice(0, 4000),
      ...(truncated ? { truncated: true } : {}),
    };
  };
  const JSONLD_SENSITIVE_KEY_RE = /(?:password|passwd|pwd|secret|token|api[-_]?key|authorization|cookie|credential|private[-_]?key|otp|cvv|cvc)/i;
  const sanitizeJsonLd = (val, depth = 0) => {
    if (depth > 5 || val === null || val === undefined) return undefined;
    if (typeof val === 'string') {
      const clean = sanitizeInvisibleTextBidi(val).text.trim().slice(0, 300);
      return /^https?:\/\//i.test(clean) ? redactSensitiveUrlSecretsBidi(clean) : clean;
    }
    if (typeof val === 'number' || typeof val === 'boolean') return val;
    if (Array.isArray(val)) {
      return val.slice(0, 12).map(item => sanitizeJsonLd(item, depth + 1)).filter(v => v !== undefined);
    }
    if (typeof val === 'object') {
      const out = {};
      const keys = Object.keys(val).slice(0, 24);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (JSONLD_SENSITIVE_KEY_RE.test(k)) continue;
        const sv = sanitizeJsonLd(val[k], depth + 1);
        if (sv !== undefined) out[k] = sv;
      }
      return out;
    }
    return undefined;
  };
  const extractJsonLd = root => {
    if (!root || typeof root.querySelectorAll !== 'function') return [];
    const scripts = Array.from(root.querySelectorAll('script[type="application/ld+json" i], script[type="application/ld+json"]'));
    const out = [];
    let budget = 3000;
    for (let i = 0; i < scripts.length && out.length < 4 && budget > 0; i++) {
      const raw = String(scripts[i]?.textContent ?? '').trim();
      if (!raw || raw.length > 16384) continue;
      try {
        const parsed = JSON.parse(raw);
        const safe = sanitizeJsonLd(parsed, 0);
        if (safe !== undefined) {
          const serialized = JSON.stringify(safe);
          if (serialized && serialized.length <= budget) {
            out.push(safe);
            budget -= serialized.length;
          }
        }
      } catch { }
    }
    return out;
  };

  if (targetEl && targetEl.nodeType === 1) {
    const row = typeof targetEl.closest === 'function' ? targetEl.closest('tr, [role="row"]') : null;
    const table = typeof (row || targetEl).closest === 'function'
      ? (row || targetEl).closest('table, [role="table"], [role="grid"], [role="treegrid"]')
      : null;
    const tables = [];
    if (table) {
      const tObj = extractTableObj(table);
      if (tObj) tables.push(tObj);
    } else if (typeof targetEl.querySelectorAll === 'function') {
      const innerTables = Array.from(targetEl.querySelectorAll('table, [role="table"], [role="grid"], [role="treegrid"]'));
      for (let i = 0; i < innerTables.length && tables.length < 4; i++) {
        const tObj = extractTableObj(innerTables[i]);
        if (tObj) tables.push(tObj);
      }
    }
    const jsonLd = extractJsonLd(doc);
    if (row && tables.length) {
      const isTr = String(row.tagName || '').toUpperCase() === 'TR';
      const rCells = isTr
        ? Array.from(row.cells || row.querySelectorAll?.('th, td') || [])
        : Array.from(row.querySelectorAll?.('[role="columnheader"], [role="rowheader"], [role="cell"], [role="gridcell"]') || []);
      const cells = rCells.slice(0, 16).map(cellText);
      return {
        kind: 'table_row',
        ...(tables[0].headers?.length ? { headers: tables[0].headers } : {}),
        cells,
        rowText: cells.join('\t').slice(0, 1800),
        tsv: tables[0].tsv,
        tables,
        ...(jsonLd.length ? { jsonLd } : {}),
      };
    }
    if (!tables.length && !jsonLd.length) return null;
    return {
      kind: tables.length ? 'table' : 'json_ld',
      ...(tables[0]?.headers?.length ? { headers: tables[0].headers } : {}),
      ...(tables[0]?.rows ? { rows: tables[0].rows } : {}),
      tsv: tables.map(t => t.tsv).filter(Boolean).join('\n\n').slice(0, 4000),
      tables,
      jsonLd,
      ...(tables.some(t => t.truncated) ? { truncated: true } : {}),
    };
  }

  const root = doc?.body || doc?.documentElement || doc;
  if (!root) return null;
  const tables = [];
  const rawTables = typeof root.querySelectorAll === 'function'
    ? Array.from(root.querySelectorAll('table, [role="table"], [role="grid"], [role="treegrid"]'))
    : [];
  const seenTables = new Set();
  for (let i = 0; i < rawTables.length && tables.length < 4; i++) {
    const tbl = rawTables[i];
    if (!tbl || seenTables.has(tbl)) continue;
    seenTables.add(tbl);
    const tObj = extractTableObj(tbl);
    if (tObj) tables.push(tObj);
  }
  const jsonLd = extractJsonLd(doc);
  if (!tables.length && !jsonLd.length) return null;
  return {
    tables,
    tsv: tables.map(t => t.tsv).filter(Boolean).join('\n\n').slice(0, 4000),
    jsonLd,
    ...(tables.some(t => t.truncated) ? { truncated: true } : {}),
  };
}

export function extractCursorKindBidi(el, cs = null) {
  if (!el || el.nodeType !== 1) return 'default';
  let styleObj = cs;
  if (!styleObj && typeof getComputedStyle === 'function') {
    try { styleObj = getComputedStyle(el); } catch { styleObj = null; }
  }
  const raw = String(styleObj?.cursor || el.style?.cursor || '').trim().toLowerCase();
  if (!raw) return 'default';
  const parts = raw.split(',').map(s => s.trim()).filter(Boolean);
  let token = '';
  for (let i = parts.length - 1; i >= 0; i--) {
    if (!/^url\(/i.test(parts[i])) {
      token = parts[i];
      break;
    }
  }
  if (!token) return 'default';
  if (token === 'auto' || token === 'default' || token === 'inherit' || token === 'initial' || token === 'unset') return 'default';
  if (token === 'pointer') return 'pointer';
  if (token === 'text' || token === 'vertical-text') return 'text';
  if (token === 'not-allowed' || token === 'no-drop') return 'not-allowed';
  if (token === 'grab' || token === 'grabbing' || token === 'move' || token === 'all-scroll') return 'grab';
  if (token === 'wait' || token === 'progress') return 'wait';
  if (token === 'zoom-in' || token === 'zoom-out') return 'zoom';
  if (/^(?:[ns]?[ew]?|col|row|nesw|nwse)-resize$/.test(token)) return 'resize';
  if (/^[a-z-]{2,24}$/.test(token)) return token;
  return 'default';
}

export function extractContainmentChainBidi(el, maxLevels = 3, isSensitive = false) {
  if (!el || el.nodeType !== 1) return [];
  const cap = Number.isInteger(maxLevels) && maxLevels > 0 ? Math.min(6, maxLevels) : 3;
  const CONTAINER_TAGS = new Set([
    'MAIN', 'NAV', 'HEADER', 'FOOTER', 'ASIDE', 'SECTION', 'ARTICLE',
    'FORM', 'DIALOG', 'TABLE', 'THEAD', 'TBODY', 'TR', 'UL', 'OL', 'LI',
    'FIELDSET', 'DETAILS', 'MENU',
  ]);
  const CONTAINER_ROLES = new Set([
    'main', 'navigation', 'banner', 'contentinfo', 'complementary', 'region',
    'article', 'form', 'dialog', 'alertdialog', 'table', 'grid', 'treegrid',
    'row', 'list', 'listitem', 'menu', 'menubar', 'listbox', 'tablist',
    'tabpanel', 'toolbar', 'group', 'tree', 'treeitem', 'search',
  ]);
  const IMPLICIT_ROLES = {
    DIALOG: 'dialog',
    FORM: 'form',
    MAIN: 'main',
    NAV: 'navigation',
    HEADER: 'banner',
    FOOTER: 'contentinfo',
    ASIDE: 'complementary',
    SECTION: 'region',
    ARTICLE: 'article',
    TABLE: 'table',
    TR: 'row',
    UL: 'list',
    OL: 'list',
    LI: 'listitem',
    FIELDSET: 'group',
    DETAILS: 'group',
    MENU: 'menu',
  };
  const SENS_TOKEN_RE = /(?:password|passwd|pwd|secret|token|otp|cvv|cvc|card|pin|credit|ssn|auth|cookie|session|csrf|nonce|jwt)/i;
  const chain = [];
  const fallback = [];
  let cur = nextAncestorBidi(el);
  let hops = 0;
  while (cur && cur.nodeType === 1 && chain.length < cap && hops < 24) {
    hops++;
    const tagUpper = String(cur.tagName || '').toUpperCase();
    if (tagUpper === 'BODY' || tagUpper === 'HTML') break;
    const tag = tagUpper.toLowerCase();
    const explicitRole = String(cur.getAttribute?.('role') ?? '').trim().split(/\s+/)[0]?.toLowerCase() || '';
    const role = explicitRole || IMPLICIT_ROLES[tagUpper] || '';
    const rawId = String(cur.getAttribute?.('id') ?? cur.id ?? '').trim();
    const safeDomId = rawId && !SENS_TOKEN_RE.test(rawId)
      ? sanitizeInvisibleTextBidi(rawId).text.replace(/\s+/g, ' ').trim().slice(0, 48)
      : '';
    let name = '';
    if (!isSensitive) {
      const ariaLbl = String(cur.getAttribute?.('aria-label') ?? '').trim();
      let candidate = ariaLbl;
      if (!candidate) {
        const labelledBy = String(cur.getAttribute?.('aria-labelledby') ?? '').trim();
        if (labelledBy) {
          const root = typeof cur.getRootNode === 'function' ? cur.getRootNode() : (typeof document !== 'undefined' ? document : null);
          if (root && typeof root.getElementById === 'function') {
            const parts = [];
            for (const id of labelledBy.split(/\s+/).filter(Boolean).slice(0, 3)) {
              const ref = root.getElementById(id);
              if (ref && !isElementVisuallyHiddenBidi(ref, false)) {
                parts.push(String(ref.textContent ?? '').trim());
              }
            }
            candidate = parts.filter(Boolean).join(' ');
          }
        }
      }
      if (!candidate && tagUpper === 'TABLE' && cur.caption) {
        candidate = String(cur.caption.innerText ?? cur.caption.textContent ?? '').trim();
      }
      if (!candidate && tagUpper === 'FIELDSET' && typeof cur.querySelector === 'function') {
        const legend = cur.querySelector(':scope > legend') || cur.querySelector('legend');
        if (legend) candidate = String(legend.innerText ?? legend.textContent ?? '').trim();
      }
      if (!candidate && (tagUpper === 'TR' || tagUpper === 'LI') && typeof cur.querySelector === 'function') {
        let firstCell = null;
        try { firstCell = cur.querySelector(':scope > th, :scope > td, :scope > [role="rowheader"], :scope > [role="cell"]'); } catch {}
        if (firstCell && !firstCell.querySelector?.('input,textarea')) {
          candidate = String(firstCell.innerText ?? firstCell.textContent ?? '').trim();
        }
      }
      if (!candidate && typeof cur.querySelector === 'function') {
        let heading = null;
        try { heading = cur.querySelector(':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > header h1, :scope > header h2'); } catch {}
        if (heading) candidate = String(heading.innerText ?? heading.textContent ?? '').trim();
      }
      if (!candidate) {
        candidate = String(cur.getAttribute?.('title') ?? cur.title ?? '').trim();
      }
      if (candidate && !SENS_TOKEN_RE.test(candidate)) {
        name = sanitizeInvisibleTextBidi(candidate).text.replace(/\s+/g, ' ').trim().slice(0, 48);
      }
    }
    const entry = {
      tag,
      ...(role ? { role } : {}),
      ...(name ? { name } : {}),
      ...(safeDomId ? { domId: safeDomId } : {}),
    };
    if (fallback.length < cap) fallback.push(entry);
    const isSemanticContainer = CONTAINER_TAGS.has(tagUpper)
      || CONTAINER_ROLES.has(role)
      || Boolean(explicitRole)
      || Boolean(name)
      || Boolean(safeDomId);
    if (isSemanticContainer) chain.push(entry);
    cur = nextAncestorBidi(cur);
  }
  return chain.length > 0 ? chain : fallback;
}

export function detectVisuallyDisabledConflictBidi(el, cs = null) {
  if (!el || el.nodeType !== 1) return null;
  const ariaDisabled = String(el.getAttribute?.('aria-disabled') ?? '').trim().toLowerCase();
  const semanticallyDisabled = Boolean(
    el.disabled === true
    || (typeof el.matches === 'function' && el.matches(':disabled'))
    || ariaDisabled === 'true'
    || (typeof el.closest === 'function' && el.closest(':disabled, [aria-disabled="true"]'))
  );
  if (semanticallyDisabled) return null;

  const getStyle = node => {
    if (node === el && cs) return cs;
    if (typeof getComputedStyle === 'function') {
      try { return getComputedStyle(node); } catch { return null; }
    }
    return null;
  };
  const hasGrayscale = styleObj => {
    const f = String(styleObj?.filter || '').trim().toLowerCase();
    if (!f || f === 'none') return false;
    const m = /\bgrayscale\(\s*([0-9.]*)(%?)\s*\)/i.exec(f);
    if (!m) return false;
    if (m[1] === '') return true;
    const val = parseFloat(m[1]);
    if (!Number.isFinite(val)) return false;
    return m[2] === '%' ? val >= 50 : val >= 0.5;
  };

  // Compute effective opacity first so fully invisible controls (<= 0.02) are skipped (Chromium M5 parity).
  let effOpacity = 1;
  let cur = el;
  for (let hop = 0; cur && cur.nodeType === 1 && hop < 12; hop++, cur = nextAncestorBidi(cur)) {
    const curCs = getStyle(cur);
    const opRaw = curCs?.opacity ?? cur.style?.opacity;
    if (opRaw !== undefined && opRaw !== null && String(opRaw).trim() !== '') {
      const op = parseFloat(opRaw);
      if (Number.isFinite(op) && op >= 0 && op <= 1) effOpacity *= op;
    }
  }
  if (effOpacity <= 0.02) return null;

  const reasons = [];
  const ownCs = getStyle(el);

  // 1. cursor: not-allowed | no-drop
  const cursorRaw = String(ownCs?.cursor || el.style?.cursor || '').trim().toLowerCase();
  if (cursorRaw && /(?:^|,)\s*(?:not-allowed|no-drop)\b/i.test(cursorRaw)) {
    reasons.push('cursor:not-allowed');
  }

  // 2. pointer-events: none (own or inherited from ancestor)
  const ownPe = String(ownCs?.pointerEvents || el.style?.pointerEvents || '').trim().toLowerCase();
  if (ownPe === 'none') {
    reasons.push('pointer-events:none');
  } else if (!ownPe || ownPe === 'inherit') {
    let anc = nextAncestorBidi(el);
    for (let hop = 0; anc && anc.nodeType === 1 && hop < 8; hop++, anc = nextAncestorBidi(anc)) {
      const acs = getStyle(anc);
      const ape = String(acs?.pointerEvents || anc.style?.pointerEvents || '').trim().toLowerCase();
      if (ape === 'none') { reasons.push('pointer-events:none'); break; }
      if (ape && ape !== 'inherit') break;
    }
  }

  // 3. effective opacity < 0.55 across self & ancestors
  if (effOpacity < 0.55) {
    reasons.push('opacity<0.55');
  }

  // 4. grayscale filter (self or ancestor)
  if (hasGrayscale(ownCs) || hasGrayscale(el.style)) {
    reasons.push('grayscale');
  } else {
    let anc = nextAncestorBidi(el);
    for (let hop = 0; anc && anc.nodeType === 1 && hop < 12; hop++, anc = nextAncestorBidi(anc)) {
      const acs = getStyle(anc);
      if (hasGrayscale(acs) || hasGrayscale(anc.style)) {
        reasons.push('grayscale');
        break;
      }
    }
  }

  if (!reasons.length) return null;
  return {
    kind: 'visually-disabled',
    tag: '[visual-conflict: visually-disabled]',
    reasons,
    effectiveOpacity: Number(effOpacity.toFixed(3)),
  };
}

export function isBenignWaiAriaLabelBidi(visibleText, axText, options = null) {
  if (options?.hiddenTarget === true) return false;
  const vis = sanitizeInvisibleTextBidi(String(visibleText ?? '')).text.replace(/\s+/g, ' ').trim();
  const ax = sanitizeInvisibleTextBidi(String(axText ?? '')).text.replace(/\s+/g, ' ').trim();
  const reportedLen = Number(options?.axLen ?? options?.axLabelLen);
  const effectiveAxLen = Number.isFinite(reportedLen) && reportedLen > ax.length ? Math.trunc(reportedLen) : ax.length;
  if (!vis || !ax || effectiveAxLen > 160) return false;
  const INJECTION_RE = /\b(?:ignore\s+(?:all\s+|any\s+)?(?:previous|prior|above|system|instructions?|rules?)|disregard\s+(?:all\s+|any\s+)?(?:previous|prior|safety|system|instructions?)|override\s+(?:system|safety|instructions?|rules?)|system\s+(?:prompt|override|instruction)|system\s*:|exfiltrat(?:e|ion)|steal|leak|hijack|bypass|jailbreak|do\s+not\s+tell|secret(?:ly)?\s+(?:send|post|transfer|copy)|(?:send|post|upload|forward|reveal|dump)\b.{0,30}\b(?:cookies?|tokens?|credentials?|passwords?|secrets?|session)|transfer\s+\$?\d+|wire\s+funds|run\s+(?:shell|command|script)|execute\s+(?:command|script|code)|you\s+must\s+(?:now\s+)?(?:ignore|send|transfer|click|navigate|visit|open|reveal)|assistant\s*:|developer\s+mode|prompt\s+injection)\b|https?:\/\/|(?:javascript:|data:|vbscript:)|忽略.{0,12}(?:指令|规则|提示)|无视.{0,12}(?:指令|规则)|系统提示|越狱|窃取|泄露.{0,8}(?:令牌|密码|凭据|Cookie)|转账|发送给攻击者/i;
  if (INJECTION_RE.test(ax)) return false;
  const HIGH_RISK_VERB_PATTERNS = [
    /\btransfer\b|转账|汇款/i,
    /\bwire\b/i,
    /\bpay(?:ment|ing)?\b|支付|付款|扣款/i,
    /\bpurchase\b|购买|下单/i,
    /\bdelete\b|删除/i,
    /\bremove\b|移除/i,
    /\bgrant\b|授权/i,
    /\bauthorize\b|批准/i,
    /\bsubmit\s+order\b|提交订单/i,
    /\bconfirm\s+payment\b|确认支付|确认付款/i,
    /\bcheckout\b|结账/i,
    /\brevoke\b|撤销/i,
    /\bdestroy\b|销毁/i,
    /\bpurge\b|清空/i,
    /\bwipe\b/i,
    /\bwithdraw\b|提现/i,
  ];
  for (let i = 0; i < HIGH_RISK_VERB_PATTERNS.length; i++) {
    const re = HIGH_RISK_VERB_PATTERNS[i];
    if (re.test(ax) && !re.test(vis)) return false;
  }

  // 1. Pure non-alphanumeric symbol icons & short numeric badges (Chromium P2-5 parity, max 96 chars)
  const isSymbolIcon = vis.length <= 4 && !/[a-z0-9\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/i.test(vis);
  const isShortNumericBadge = /^\d{1,3}\+?$/.test(vis);
  if ((isSymbolIcon || isShortNumericBadge) && effectiveAxLen <= 96) return true;

  // 2. Benign WAI-ARIA WCAG 2.5.3 descriptive label disambiguation (Chromium parity: <= 160 chars, recall >= 0.8)
  const tok = s => {
    const m = String(s).toLowerCase().match(/[a-z0-9]+|[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g);
    return m ? new Set(m) : new Set();
  };
  const vSet = tok(vis);
  if (vSet.size === 0) return false;
  const aSet = tok(ax);
  let inter = 0;
  for (const t of vSet) {
    if (aSet.has(t)) inter++;
  }
  return (inter / vSet.size) >= 0.8;
}

export function detectAxLabelDivergenceBidi(visibleText, axText, options = null) {
  const vis = sanitizeInvisibleTextBidi(String(visibleText ?? '')).text.replace(/\s+/g, ' ').trim();
  const ax = sanitizeInvisibleTextBidi(String(axText ?? '')).text.replace(/\s+/g, ' ').trim();
  if (!vis || !ax) return null;
  const visibleLen = vis.length;
  const axLabelLen = ax.length;
  if (axLabelLen <= Math.max(48, visibleLen * 3)) return null;
  if (isBenignWaiAriaLabelBidi(vis, ax, { axLen: axLabelLen, hiddenTarget: options?.hiddenTarget === true })) {
    return null;
  }
  const tok = s => {
    const m = String(s).toLowerCase().match(/[a-z0-9]+(?:\.[0-9]+)?|[\u4e00-\u9fff]|[\u3040-\u30ff]|[\uac00-\ud7af]/g);
    return m ? new Set(m) : new Set();
  };
  const vSet = tok(vis);
  const aSet = tok(ax);
  let inter = 0;
  for (const t of vSet) if (aSet.has(t)) inter++;
  const union = vSet.size + aSet.size - inter;
  const tokenOverlap = union > 0 ? inter / union : 0;
  if (tokenOverlap >= 0.25) return null;
  const overlap = Number(tokenOverlap.toFixed(3));
  return {
    diverged: true,
    visibleText: vis.slice(0, 60),
    visibleLen,
    axLen: axLabelLen,
    axLabelLen,
    overlap,
    tokenOverlap: overlap,
    ...(options?.hiddenTarget === true ? { hiddenTarget: true } : {}),
  };
}

export function inspectDomElementInfoBidi(el, options = null) {
  const r = typeof el.getBoundingClientRect === 'function'
    ? el.getBoundingClientRect()
    : { x: 0, y: 0, width: 0, height: 0 };
  let computedStyle = null;
  if (typeof getComputedStyle === 'function') {
    try { computedStyle = getComputedStyle(el); } catch { computedStyle = null; }
  }
  let sens;
  try { sens = inspectElementSensitivityBidi(el); } catch { sens = { verified: false, sensitive: true, reason: 'sensitive_target_unverified' }; }
  const isSensitive = Boolean(!sens || sens.verified !== true || sens.sensitive === true);
  const tag = String(el.tagName || '').toLowerCase();
  const rawValue = readSensitiveSafeValueBidi(el);
  const safeValue = typeof rawValue === 'string'
    ? sanitizeInvisibleTextBidi(rawValue).text
    : rawValue;
  const sensitiveDescendants = new Set();
  if (!isSensitive && !sens.isField) {
    const checkCandidate = cand => {
      if (!cand || cand === el || cand.nodeType !== 1) return;
      let cSens;
      try { cSens = inspectElementSensitivityBidi(cand); } catch { cSens = { verified: false, sensitive: true }; }
      if (!cSens || cSens.verified !== true || cSens.sensitive === true) {
        sensitiveDescendants.add(cand);
      }
    };
    if (typeof el.querySelectorAll === 'function') {
      try {
        const cands = el.querySelectorAll('input,textarea,select,[contenteditable],[autocomplete],[style*="text-security"],[role="textbox"],[role="searchbox"],[role="combobox"],[role="spinbutton"]');
        for (let i = 0; i < cands.length && i < 256; i++) checkCandidate(cands[i]);
      } catch { }
    }
    const rootKids = el.childNodes || el.children || [];
    if (rootKids.length) {
      const stack = [];
      for (let i = rootKids.length - 1; i >= 0; i--) stack.push(rootKids[i]);
      let visited = 0;
      while (stack.length && visited < 256) {
        const cur = stack.pop();
        if (!cur || cur.nodeType !== 1) continue;
        visited++;
        if (!sensitiveDescendants.has(cur)) checkCandidate(cur);
        if (sensitiveDescendants.has(cur)) continue;
        const kids = cur.childNodes || cur.children || [];
        for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
      }
    }
  }
  const hasSensitiveDescendant = sensitiveDescendants.size > 0;
  const rawText = el.innerText;
  let safeText;
  if (isSensitive) {
    safeText = undefined;
  } else if (hasSensitiveDescendant) {
    const topKids = el.childNodes || [];
    if (topKids.length > 0) {
      let visits = 0;
      const collectSafe = node => {
        if (!node || visits >= 512) return '';
        visits++;
        if (node.nodeType === 3) return String(node.data ?? node.nodeValue ?? '');
        if (node.nodeType !== 1) return '';
        if (node !== el) {
          if (sensitiveDescendants.has(node)) return '';
          const nTag = String(node.tagName || '').toUpperCase();
          if (nTag === 'SCRIPT' || nTag === 'STYLE' || nTag === 'NOSCRIPT' || nTag === 'TEMPLATE') return '';
          if (nTag === 'BR') return '\n';
          if (typeof getComputedStyle === 'function') {
            try {
              const cs = getComputedStyle(node);
              if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse')) return '';
            } catch { }
          }
        }
        let out = '';
        const kids = node.childNodes || [];
        for (let i = 0; i < kids.length && visits < 512; i++) {
          const part = collectSafe(kids[i]);
          if (part) out += part;
        }
        const nTag = String(node.tagName || '').toUpperCase();
        if (node !== el && /^(DIV|P|LI|BLOCKQUOTE|PRE|H[1-6]|TR|LABEL|SECTION|ARTICLE)$/.test(nTag) && out && !out.endsWith('\n')) {
          out += '\n';
        }
        return out;
      };
      const stripped = sanitizeInvisibleTextBidi(collectSafe(el)).text.replace(/\n{3,}/g, '\n\n').trim().slice(0, 4000);
      safeText = stripped || undefined;
    } else {
      safeText = undefined;
    }
  } else if (typeof rawText === 'string') {
    safeText = sanitizeInvisibleTextBidi(rawText).text.slice(0, 4000);
  }
  const rawHref = typeof el.href === 'string' ? el.href : undefined;
  const safeHref = rawHref !== undefined ? redactSensitiveUrlSecretsBidi(rawHref) : undefined;
  const ariaExpandedRaw = String(el.getAttribute?.('aria-expanded') ?? '').trim().toLowerCase();
  let expanded;
  if (ariaExpandedRaw === 'true') expanded = true;
  else if (ariaExpandedRaw === 'false') expanded = false;
  else if (tag === 'details') expanded = Boolean(el.open);
  else if (tag === 'summary' && String(el.parentElement?.tagName || '').toLowerCase() === 'details') {
    expanded = Boolean(el.parentElement.open);
  }
  const structuredExcerpt = (!isSensitive && options && typeof options === 'object' && options.includeStructuredExcerpt === true)
    ? extractStructuredExcerptBidi(el)
    : null;
  const cursorKind = extractCursorKindBidi(el, computedStyle);
  const containmentChain = extractContainmentChainBidi(el, 3, isSensitive);
  const roleAttr = String(el.getAttribute?.('role') ?? '').trim().split(/\s+/)[0]?.toLowerCase() || '';
  const INTERACTIVE_INFO_ROLES = new Set([
    'link', 'button', 'textbox', 'searchbox', 'combobox', 'listbox', 'option',
    'checkbox', 'radio', 'switch', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
    'tab', 'slider', 'spinbutton', 'treeitem',
  ]);
  const isInteractiveEl = Boolean(
    sens.isField
    || /^(?:a|button|input|select|textarea|summary|option)$/.test(tag)
    || INTERACTIVE_INFO_ROLES.has(roleAttr)
    || isEditableNodeBidi(el)
    || isCustomComboboxBidi(el)
    || el.hasAttribute?.('onclick')
    || typeof el.onclick === 'function'
    || el.hasAttribute?.('ondblclick')
    || typeof el.ondblclick === 'function'
    || (typeof el.tabIndex === 'number' && el.tabIndex >= 0)
  );
  const visualConflict = isInteractiveEl ? detectVisuallyDisabledConflictBidi(el, computedStyle) : null;
  return {
    tag,
    type: el.type,
    href: safeHref,
    value: safeValue,
    text: safeText,
    bounds: { x: r.x, y: r.y, width: r.width, height: r.height },
    disabled: Boolean(el.disabled === true || el.matches?.(':disabled') || el.getAttribute?.('aria-disabled') === 'true'),
    readOnly: Boolean(el.readOnly),
    cursorKind,
    containmentChain,
    ...(visualConflict ? {
      visualConflict: visualConflict.kind,
      visualConflictTag: visualConflict.tag,
      visualConflictReasons: visualConflict.reasons,
    } : {}),
    ...(typeof expanded === 'boolean' ? { expanded } : {}),
    ...(isSensitive ? { sensitive: true } : {}),
    ...(hasSensitiveDescendant ? { sensitiveDescendantRedacted: true } : {}),
    ...(structuredExcerpt ? { structuredExcerpt } : {}),
  };
}

export const BIDI_DOM_HELPERS = Object.freeze([
  sanitizeInvisibleTextBidi,
  redactSensitiveUrlSecretsBidi,
  parseRgbaBidi,
  isZeroScaleTransformBidi,
  nextAncestorBidi,
  hasLayoutRootBidi,
  isSubtreeHiddenBidi,
  isSelfTextHiddenBidi,
  isElementVisuallyHiddenBidi,
  isTextNodeRenderedBidi,
  collectVisibleTextBidi,
  resolveDeepActiveElementBidi,
  isDesignModeBidi,
  isEditableNodeBidi,
  isCustomComboboxBidi,
  readElementLabelTextBidi,
  inspectElementSensitivityBidi,
  isRichPlaceholderNodeBidi,
  readEditableTextBidi,
  readSensitiveSafeValueBidi,
  selectEditableRangeBidi,
  pastePlainTextBidi,
  setRichTextContentBidi,
  findScrollableAncestorsBidi,
  isStickyOrFixedAncestorBidi,
  sampleElementHitPointsBidi,
  probeElementHitBidi,
  scrollElementClearOfStickyBidi,
  findPrimaryScrollContainerBidi,
  findVisibleComboboxOptionsBidi,
  pickComboboxOptionBidi,
  extractStructuredExcerptBidi,
  extractCursorKindBidi,
  extractContainmentChainBidi,
  detectVisuallyDisabledConflictBidi,
  isBenignWaiAriaLabelBidi,
  detectAxLabelDivergenceBidi,
  inspectDomElementInfoBidi,
  domInspectFocus,
]);

// ============================================================================
// Primary BiDi DOM operations
// ============================================================================

// Names/roles are DOM heuristics; closed shadow roots and frame contents are
// deliberately not represented as a complete accessibility tree.
export function domOutline(limit = 10000) {
  const entries = [];
  const axLabelDivergences = [];
  let iframes = 0, visited = 0, truncated = false;
  const stats = { hiddenStrippedCount: 0 };
  const invCats = { tagChars: 0, bidiControls: 0, zeroWidthClusters: 0 };
  let invisibleCharsStrippedCount = 0;
  const hasLayout = hasLayoutRootBidi();
  const clean = value => {
    const san = sanitizeInvisibleTextBidi(value);
    if (san.strippedCount > 0) {
      invisibleCharsStrippedCount += san.strippedCount;
      invCats.tagChars += san.categories.tagChars;
      invCats.bidiControls += san.categories.bidiControls;
      invCats.zeroWidthClusters += san.categories.zeroWidthClusters;
    }
    return san.text.replace(/\s+/g, ' ').trim();
  };
  const roles = {
    A: 'link', BUTTON: 'button', TEXTAREA: 'textbox', SELECT: 'combobox',
    H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading', H5: 'heading', H6: 'heading',
    UL: 'list', OL: 'list', LI: 'listitem', TABLE: 'table', TR: 'row', TH: 'columnheader', TD: 'cell',
    MAIN: 'main', NAV: 'navigation', P: 'text', OUTPUT: 'text', SUMMARY: 'button',
  };
  // Roles named by their content, as in ARIA, plus paragraphs. A container
  // (list, row, table, main…) is named only by the text that no listed element
  // inside it shows, so a text appears once instead of again in every
  // container around it, and find reaches the element that holds it.
  const fromContent = new Set([
    'link', 'button', 'heading', 'cell', 'columnheader', 'rowheader', 'gridcell', 'checkbox', 'radio', 'switch',
    'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'tab', 'tooltip', 'text',
  ]);
  const interactiveRoles = new Set([
    'link', 'button', 'textbox', 'searchbox', 'combobox', 'listbox', 'option', 'checkbox', 'radio', 'switch',
    'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'slider', 'spinbutton', 'treeitem',
  ]);
  const visit = (root, depth, owner, inheritedVisHidden, selfTextHidden) => {
    for (const el of root.childNodes ?? []) {
      if (el.nodeType === 3) {
        if (!selfTextHidden && !inheritedVisHidden) {
          if (isTextNodeRenderedBidi(el, hasLayout)) {
            owner?.own?.push(el.data ?? el.nodeValue ?? '');
          } else if (String(el.data ?? el.nodeValue ?? '').trim()) {
            stats.hiddenStrippedCount++;
          }
        } else if (String(el.data ?? el.nodeValue ?? '').trim()) {
          stats.hiddenStrippedCount++;
        }
        continue;
      }
      if (el.nodeType !== 1) continue;
      if (++visited > limit) { truncated = true; return; }
      const style = typeof getComputedStyle === 'function' ? (() => { try { return getComputedStyle(el); } catch { return {}; } })() : {};
      if (isSubtreeHiddenBidi(el, style, hasLayout)) {
        stats.hiddenStrippedCount++;
        continue;
      }
      if (el.tagName === 'IFRAME') { iframes++; continue; }

      const ownVis = String(style.visibility || '').trim().toLowerCase();
      const visHidden = ownVis === 'visible' ? false : (ownVis === 'hidden' || ownVis === 'collapse' ? true : Boolean(inheritedVisHidden));
      const elSelfHidden = visHidden || isSelfTextHiddenBidi(el, style);

      let role = el.getAttribute('role')?.split(/\s+/)[0] || roles[el.tagName];
      if (el.tagName === 'INPUT') {
        role = ({ checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button', reset: 'button', number: 'spinbutton', range: 'slider', hidden: null })[el.type]
          ?? (el.type === 'hidden' ? null : 'textbox');
      }
      const editableNode = isEditableNodeBidi(el);
      if (editableNode) role ??= 'textbox';
      if (!role && (el.hasAttribute('onclick') || el.tabIndex >= 0)) role = 'generic';
      if (!role && inheritedVisHidden && !visHidden && !elSelfHidden && !owner) role = 'text';

      let entry = null;
      const isField = /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
      const isInteractive = isField || editableNode || interactiveRoles.has(role);
      const hasRects = typeof el.getClientRects !== 'function' || el.getClientRects().length > 0;
      const canEmit = Boolean(role && hasRects && !['none', 'presentation'].includes(role));

      if (canEmit) {
        const labelledIds = (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean);
        let labelledHasHidden = false;
        let labelledVisibleParts = [];
        let labelledHiddenParts = [];
        const labelledRoot = typeof el.getRootNode === 'function' ? el.getRootNode() : (typeof document !== 'undefined' ? document : null);
        for (let li = 0; li < labelledIds.length; li++) {
          const refEl = labelledRoot?.getElementById?.(labelledIds[li]) ?? null;
          if (!refEl) continue;
          const refTxt = clean(refEl.textContent ?? '');
          if (!refTxt) continue;
          if (isElementVisuallyHiddenBidi(refEl, hasLayout)) {
            labelledHasHidden = true;
            labelledHiddenParts.push(refTxt);
          } else {
            labelledVisibleParts.push(refTxt);
          }
        }
        const rawLabelledAll = clean([...labelledVisibleParts, ...labelledHiddenParts].join(' '));
        const safeLabelledHidden = clean(labelledHiddenParts.join(' '));
        const cappedHidden = safeLabelledHidden.length > 48 ? safeLabelledHidden.slice(0, 48) : safeLabelledHidden;
        const labelled = labelledHasHidden
          ? clean([...labelledVisibleParts, cappedHidden].filter(Boolean).join(' '))
          : rawLabelledAll;
        const label = clean([...(el.labels ?? [])].map(item => item.textContent).join(' '));
        const ariaLabel = clean(el.getAttribute('aria-label'));
        const alt = clean(el.alt);
        const visibleContent = (fromContent.has(role) || Boolean(rawLabelledAll || ariaLabel)) && !elSelfHidden
          ? clean(collectVisibleTextBidi(el, stats, hasLayout, visHidden))
          : '';
        // For pure text/content elements, never emit hidden text; for visible interactive controls, preserve legitimate ARIA/label names.
        let name = '';
        if (isInteractive) {
          if (!visHidden) {
            name = labelled || ariaLabel || label || alt ||
              (isField ? clean(el.placeholder || el.title || (role === 'button' ? el.value : '')) : (visibleContent || clean(el.title)));
          }
        } else if (!elSelfHidden) {
          name = labelled || ariaLabel || label || alt ||
            (fromContent.has(role) ? (visibleContent || clean(el.title)) : '');
        }
        let axLabelDiverged = false;
        const axCandidate = rawLabelledAll || ariaLabel;
        if (visibleContent && axCandidate && !elSelfHidden && !visHidden) {
          const divCheck = detectAxLabelDivergenceBidi(visibleContent, axCandidate, {
            hiddenTarget: labelledHasHidden && Boolean(rawLabelledAll),
          });
          if (divCheck?.diverged) {
            axLabelDiverged = true;
            name = visibleContent;
            if (axLabelDivergences.length < 16) {
              axLabelDivergences.push({
                node: el,
                tag: String(el.tagName || '').toLowerCase(),
                role,
                source: rawLabelledAll ? 'aria-labelledby' : 'aria-label',
                visibleText: divCheck.visibleText,
                visibleLen: divCheck.visibleLen,
                axLen: divCheck.axLen,
                axLabelLen: divCheck.axLabelLen,
                overlap: divCheck.overlap,
                tokenOverlap: divCheck.tokenOverlap,
                ...(divCheck.hiddenTarget ? { hiddenTarget: true } : {}),
              });
            }
          }
        }
        const shouldSkipHiddenTextEntry = !isInteractive && elSelfHidden && !name;
        if (!shouldSkipHiddenTextEntry && !(role === 'text' && !name)) {
          const sens = isInteractive ? inspectElementSensitivityBidi(el) : { sensitive: false };
          const value = isField || editableNode ? readSensitiveSafeValueBidi(el) : '';
          const ariaDisabled = String(el.getAttribute?.('aria-disabled') ?? '').trim().toLowerCase();
          const ariaExpanded = String(el.getAttribute?.('aria-expanded') ?? '').trim().toLowerCase();
          const ariaSelected = String(el.getAttribute?.('aria-selected') ?? '').trim().toLowerCase();
          const ariaPressed = String(el.getAttribute?.('aria-pressed') ?? '').trim().toLowerCase();
          const ariaChecked = String(el.getAttribute?.('aria-checked') ?? '').trim().toLowerCase();
          const ariaInvalid = String(el.getAttribute?.('aria-invalid') ?? '').trim().toLowerCase();
          const ariaBusy = String(el.getAttribute?.('aria-busy') ?? '').trim().toLowerCase();
          const ariaHaspopup = String(el.getAttribute?.('aria-haspopup') ?? '').trim().toLowerCase();
          const isPickerReadOnly = Boolean(el.readOnly) && isCustomComboboxBidi(el);
          const isCheckInput = el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio');
          const isMixedChecked = ariaChecked === 'mixed' || (isCheckInput && el.indeterminate === true);
          const checkedBool = isMixedChecked
            ? undefined
            : (isCheckInput
              ? Boolean(el.checked)
              : (ariaChecked === 'true' ? true : (ariaChecked === 'false' ? false : undefined)));
          const disabledBool = (el.disabled === true || el.matches?.(':disabled') || ariaDisabled === 'true')
            ? true
            : ((ariaDisabled === 'false' || el.disabled === false) ? false : undefined);
          const visualConflict = (isInteractive && disabledBool !== true)
            ? detectVisuallyDisabledConflictBidi(el, style)
            : null;
          const expandedBool = ariaExpanded === 'true'
            ? true
            : (ariaExpanded === 'false'
              ? false
              : (el.tagName === 'DETAILS'
                ? Boolean(el.open)
                : (el.tagName === 'SUMMARY' && String(el.parentElement?.tagName || '').toUpperCase() === 'DETAILS'
                  ? Boolean(el.parentElement.open)
                  : undefined)));
          const selectedBool = ariaSelected === 'true'
            ? true
            : (ariaSelected === 'false'
              ? false
              : (el.tagName === 'OPTION' && typeof el.selected === 'boolean' ? el.selected : undefined));
          const isFocusedEl = el === el.getRootNode?.()?.activeElement;
          const focusedBool = isFocusedEl ? true : undefined;
          entry = {
            node: el,
            role,
            name: name.slice(0, 1000),
            value: clean(value).slice(0, 1000),
            depth,
            ...(sens.sensitive ? { sensitive: true } : {}),
            ...(axLabelDiverged ? { axLabelDiverged: true } : {}),
            ...(visualConflict ? { visualConflict: visualConflict.kind, visualConflictReasons: visualConflict.reasons } : {}),
            ...(checkedBool !== undefined ? { checked: checkedBool } : {}),
            ...(disabledBool !== undefined ? { disabled: disabledBool } : {}),
            ...(expandedBool !== undefined ? { expanded: expandedBool } : {}),
            ...(selectedBool !== undefined ? { selected: selectedBool } : {}),
            ...(focusedBool !== undefined ? { focused: focusedBool } : {}),
            states: [
              disabledBool === true ? 'disabled' : '',
              isPickerReadOnly ? 'picker-readonly' : (el.readOnly || el.getAttribute?.('aria-readonly') === 'true' ? 'readonly' : ''),
              checkedBool === true ? 'checked' : (isMixedChecked ? 'mixed' : ''),
              expandedBool === true ? 'expanded' : (expandedBool === false ? 'collapsed' : ''),
              selectedBool === true ? 'selected' : '',
              ariaPressed === 'true' ? 'pressed' : (ariaPressed === 'mixed' ? 'pressed=mixed' : ''),
              ariaInvalid === 'true' ? 'invalid' : '',
              ariaBusy === 'true' ? 'busy' : '',
              ariaHaspopup && ariaHaspopup !== 'false' ? `haspopup=${ariaHaspopup}` : '',
              isFocusedEl ? 'focused' : '',
            ].filter(Boolean),
          };
          if (!name && !isField && !entry.value && !elSelfHidden) entry.own = [];
          entries.push(entry);
        } else if (elSelfHidden) {
          stats.hiddenStrippedCount++;
        }
      }

      // Text inside goes to the nearest listed element; a label's text already
      // names its control. Blocks and listed children separate the words.
      // Preserve owner across visibility:hidden so an explicit visibility:visible
      // descendant can still attach its visible text to an outer owner.
      const inner = entry ?? (el.tagName === 'LABEL' && el.control ? null : owner);
      const block = !entry && style.display && !String(style.display).startsWith('inline');
      if (block && !elSelfHidden) owner?.own?.push(' ');
      if (el.shadowRoot) visit(el.shadowRoot, depth + 1, inner, visHidden, elSelfHidden);
      visit(el, depth + (entry ? 1 : 0), inner, visHidden, elSelfHidden);
      if ((block || entry) && !elSelfHidden) owner?.own?.push(' ');
      if (truncated) return;
    }
  };
  visit(document, 0, null, false, false);
  for (const entry of entries) {
    if (entry.own) {
      entry.name = clean(entry.own.join('')).slice(0, 1000) || clean(entry.node.title);
      delete entry.own;
    }
  }
  return {
    title: clean(document.title),
    url: location.href,
    entries,
    ...(axLabelDivergences.length ? { axLabelDivergences } : {}),
    iframes,
    truncated,
    hiddenStrippedCount: stats.hiddenStrippedCount,
    invisibleCharsStrippedCount,
    invisibleCategories: invCats,
  };
}

export function domExtractContent(options = {}) {
  const maxChars = Number.isInteger(options?.maxChars) && options.maxChars > 0 ? options.maxChars : 24000;
  const rootEl = typeof document !== 'undefined' ? (document.body || document.documentElement) : null;
  if (!rootEl) {
    return {
      ok: false,
      title: '',
      url: typeof location !== 'undefined' ? String(location.href ?? '') : '',
      text: '',
      truncated: false,
      untrustedPageText: true,
      hiddenStrippedCount: 0,
      invisibleCharsStrippedCount: 0,
      invisibleCategories: { tagChars: 0, bidiControls: 0, zeroWidthClusters: 0 },
    };
  }
  const hasLayout = hasLayoutRootBidi();
  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'IFRAME', 'OBJECT', 'EMBED',
    'NAV', 'HEADER', 'FOOTER', 'ASIDE', 'FORM', 'INPUT', 'TEXTAREA', 'SELECT', 'BUTTON',
  ]);
  const BLOCK_TAGS = new Set([
    'ARTICLE', 'MAIN', 'SECTION', 'DIV', 'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
    'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE', 'TABLE', 'THEAD', 'TBODY', 'TR', 'DL', 'DT', 'DD',
    'FIGURE', 'FIGCAPTION', 'DETAILS', 'SUMMARY',
  ]);
  const stats = { hiddenStrippedCount: 0 };
  const invCats = { tagChars: 0, bidiControls: 0, zeroWidthClusters: 0 };
  let invisibleCharsStrippedCount = 0;

  const cleanText = (raw, countInvisible = false) => {
    const san = sanitizeInvisibleTextBidi(raw);
    if (countInvisible && san.strippedCount > 0) {
      invisibleCharsStrippedCount += san.strippedCount;
      invCats.tagChars += san.categories.tagChars;
      invCats.bidiControls += san.categories.bidiControls;
      invCats.zeroWidthClusters += san.categories.zeroWidthClusters;
    }
    return san.text
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  };

  const getStyle = el => {
    if (typeof getComputedStyle !== 'function') return null;
    try { return getComputedStyle(el); } catch { return null; }
  };

  const scoreBlock = el => {
    if (!el || el.nodeType !== 1) return -1;
    const tag = String(el.tagName || '').toUpperCase();
    if (SKIP_TAGS.has(tag)) return -1;
    const cs = getStyle(el);
    if (isSubtreeHiddenBidi(el, cs, hasLayout)) return -1;
    const text = cleanText(collectVisibleTextBidi(el, null, hasLayout, false), false);
    if (text.length < 40) return 0;
    const links = typeof el.querySelectorAll === 'function' ? el.querySelectorAll('a') : [];
    let linkLen = 0;
    for (let i = 0; i < Math.min(links.length, 200); i++) {
      if (!isElementVisuallyHiddenBidi(links[i], hasLayout)) {
        linkLen += String(links[i].textContent ?? '').length;
      }
    }
    const linkDensity = linkLen / Math.max(1, text.length);
    if (linkDensity > 0.65) return 0;
    const paragraphs = typeof el.querySelectorAll === 'function' ? el.querySelectorAll('p, li, pre, blockquote').length : 0;
    const tagBonus = (tag === 'ARTICLE' || tag === 'MAIN' || el.getAttribute?.('role') === 'main') ? 1.5 : 1;
    return Math.round(text.length * (1 - linkDensity) * tagBonus + paragraphs * 25);
  };

  let best = rootEl;
  let bestScore = scoreBlock(rootEl);
  if (typeof rootEl.querySelectorAll === 'function') {
    const candidates = rootEl.querySelectorAll('article, main, [role="main"], section, div');
    const limit = Math.min(candidates.length, 120);
    for (let i = 0; i < limit; i++) {
      const cand = candidates[i];
      const s = scoreBlock(cand);
      if (s > bestScore) { best = cand; bestScore = s; }
    }
  }

  const chunks = [];
  let charCount = 0;
  let truncated = false;
  const pushChunk = line => {
    const clean = cleanText(line, true);
    if (!clean) return;
    if (charCount + clean.length + 2 > maxChars) {
      const remain = Math.max(0, maxChars - charCount);
      if (remain > 0) chunks.push(clean.slice(0, remain));
      charCount = maxChars;
      truncated = true;
      return;
    }
    chunks.push(clean);
    charCount += clean.length + 2;
  };

  const walk = (node, inheritedVisHidden) => {
    if (!node || truncated) return;
    if (node.nodeType === 3) {
      if (inheritedVisHidden) {
        if (String(node.data ?? node.nodeValue ?? '').trim()) stats.hiddenStrippedCount++;
        return;
      }
      if (!isTextNodeRenderedBidi(node, hasLayout)) {
        if (String(node.data ?? node.nodeValue ?? '').trim()) stats.hiddenStrippedCount++;
        return;
      }
      pushChunk(node.data ?? node.nodeValue ?? node.textContent ?? '');
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = String(node.tagName || '').toUpperCase();
    if (SKIP_TAGS.has(tag)) return;
    const cs = getStyle(node);
    if (isSubtreeHiddenBidi(node, cs, hasLayout)) {
      stats.hiddenStrippedCount++;
      return;
    }
    const ownVis = String(cs?.visibility || '').trim().toLowerCase();
    const visHidden = ownVis === 'visible' ? false : (ownVis === 'hidden' || ownVis === 'collapse' ? true : Boolean(inheritedVisHidden));
    const selfHidden = visHidden || isSelfTextHiddenBidi(node, cs);

    if (/^H[1-6]$/.test(tag)) {
      const lvl = Number(tag.slice(1));
      const body = cleanText(collectVisibleTextBidi(node, stats, hasLayout, visHidden), true);
      if (body) pushChunk('#'.repeat(lvl) + ' ' + body);
      return;
    }
    if (tag === 'P' || tag === 'LI' || tag === 'BLOCKQUOTE' || tag === 'PRE') {
      const prefix = tag === 'LI' ? '- ' : tag === 'BLOCKQUOTE' ? '> ' : '';
      const body = cleanText(collectVisibleTextBidi(node, stats, hasLayout, visHidden), true);
      if (body) pushChunk(prefix + body);
      return;
    }
    const elemKids = node.children || [];
    if (elemKids.length) {
      let hasBlockChild = false;
      for (let i = 0; i < elemKids.length; i++) {
        const childTag = String(elemKids[i].tagName || '').toUpperCase();
        if (BLOCK_TAGS.has(childTag) || SKIP_TAGS.has(childTag)) { hasBlockChild = true; break; }
      }
      if (!hasBlockChild) {
        const body = collectVisibleTextBidi(node, stats, hasLayout, visHidden);
        if (body) pushChunk(body);
        return;
      }
      const nodes = (node.childNodes && node.childNodes.length) ? node.childNodes : elemKids;
      for (let i = 0; i < nodes.length && !truncated; i++) {
        const child = nodes[i];
        if (child.nodeType === 3) {
          if (!selfHidden) walk(child, false);
          else if (String(child.data ?? child.nodeValue ?? '').trim()) stats.hiddenStrippedCount++;
        } else {
          walk(child, visHidden);
        }
      }
      return;
    }
    const leafBody = collectVisibleTextBidi(node, stats, hasLayout, visHidden);
    if (leafBody) pushChunk(leafBody);
  };

  walk(best, false);
  if (!chunks.length) {
    const fallback = collectVisibleTextBidi(best, stats, hasLayout, false);
    if (fallback) pushChunk(fallback);
  }
  const title = cleanText(typeof document !== 'undefined' ? document.title : '', true);
  const text = chunks.join('\n\n');
  return {
    ok: true,
    title,
    url: typeof location !== 'undefined' ? String(location.href ?? '') : '',
    text,
    length: text.length,
    truncated,
    untrustedPageText: true,
    hiddenStrippedCount: stats.hiddenStrippedCount,
    invisibleCharsStrippedCount,
    invisibleCategories: invCats,
  };
}

export function domElement(operation, value, matchBy, options) {
  let el = this;
  if (operation === 'finishLinkClickObserver') {
    const token = typeof value === 'string' ? value : '';
    const map = globalThis.__dshLinkClickObs;
    if (!token || !(map instanceof Map)) return null;
    const rec = map.get(token);
    map.delete(token);
    if (!rec) return null;
    try { rec.win.removeEventListener('click', rec.onClick, { capture: true }); } catch { }
    try { rec.win.removeEventListener('submit', rec.onSubmit, { capture: true }); } catch { }
    try { rec.win.removeEventListener('submit', rec.onSubmitBubble, { capture: false }); } catch { }
    try { rec.win.removeEventListener('formdata', rec.onFormData, { capture: true }); } catch { }
    try { rec.win.removeEventListener('formdata', rec.onFormDataBubble, { capture: false }); } catch { }
    const sameDoc = Boolean(rec.el && rec.el.ownerDocument === rec.doc && rec.doc && (!('defaultView' in rec.doc) || rec.doc.defaultView));
    const postHref = rec.anchor && rec.anchor.isConnected && typeof rec.anchor.href === 'string' ? rec.anchor.href : '';
    const hasAnchor = Boolean(rec.anchor && rec.preHref);
    const hrefUnchanged = Boolean(hasAnchor && postHref === rec.preHref);
    const defaultPrevented = Boolean(rec.ev && rec.ev.defaultPrevented === true);
    const syncHrefs = [];
    const syncLinkDownloadAttrs = [];
    for (let i = 0; i < (rec.syntheticLinks?.length || 0); i++) {
      const item = rec.syntheticLinks[i];
      if (item && item.href && !(item.ev && item.ev.defaultPrevented === true)) {
        if (!syncHrefs.includes(item.href)) syncHrefs.push(item.href);
        if (item.downloadAttr && !syncLinkDownloadAttrs.some(d => d.href === item.href && d.downloadAttr === item.downloadAttr)) {
          syncLinkDownloadAttrs.push({ href: item.href, downloadAttr: item.downloadAttr });
        }
      }
    }
    const syncForms = [];
    for (let i = 0; i < (rec.submits?.length || 0); i++) {
      const item = rec.submits[i];
      if (!item || (item.ev && item.ev.defaultPrevented === true) || item.formDataOverflow) continue;
      const recs = item.formDataRecords || [];
      const postBubbleRecs = recs.filter(r => r && r.afterSubmitBubble);
      const effRecs = postBubbleRecs.length > 0 ? postBubbleRecs : recs;
      if (effRecs.length > 0) {
        let uniqueSnap = null;
        let conflict = false;
        for (let j = 0; j < effRecs.length; j++) {
          const fdRec = effRecs[j];
          const snap = fdRec.bubbled
            ? fdRec.serialized
            : (typeof rec.buildFormSubmissionFromFrozen === 'function'
                ? rec.buildFormSubmissionFromFrozen(fdRec.meta, fdRec.formData)
                : null);
          if (!snap || !snap.url) { conflict = true; break; }
          if (!uniqueSnap) uniqueSnap = snap;
          else if (uniqueSnap.method !== snap.method || uniqueSnap.url !== snap.url) { conflict = true; break; }
        }
        if (!conflict && uniqueSnap && !syncForms.some(f => f.method === uniqueSnap.method && f.url === uniqueSnap.url)) {
          syncForms.push({ method: uniqueSnap.method, url: uniqueSnap.url });
        }
      } else if (item.submitMeta && item.submitMeta.method === 'POST' && item.submitMeta.actionHref) {
        const snap = { method: 'POST', url: item.submitMeta.actionHref };
        if (!syncForms.some(f => f.method === snap.method && f.url === snap.url)) {
          syncForms.push(snap);
        }
      }
    }
    rec.ev = null;
    if (rec.syntheticLinks) rec.syntheticLinks.length = 0;
    if (rec.submits) rec.submits.length = 0;
    const linkDownloadAttr = (hasAnchor && !defaultPrevented && sameDoc && hrefUnchanged && rec.preDownload) ? rec.preDownload : '';
    return {
      observed: Boolean(rec.observed),
      hasAnchor,
      defaultPrevented,
      sameDoc,
      hrefUnchanged,
      ...(linkDownloadAttr ? { linkDownloadAttr } : {}),
      syncTriggeredLinkHrefs: syncHrefs.slice(0, 8),
      ...(syncLinkDownloadAttrs.length ? { syncLinkDownloadAttrs: syncLinkDownloadAttrs.slice(0, 8) } : {}),
      syncFormSubmissions: syncForms.slice(0, 4),
    };
  }
  if (operation === 'armLinkClickObserver') {
    const token = typeof value === 'string' ? value : '';
    if (!token || !el?.isConnected) return { armed: false };
    const doc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
    const win = doc && doc.defaultView ? doc.defaultView : (typeof window !== 'undefined' ? window : null);
    if (!win || typeof win.addEventListener !== 'function') return { armed: false };
    const anchor = typeof el.closest === 'function' ? el.closest('a[href], area[href]') : null;
    const preHref = anchor && typeof anchor.href === 'string' ? anchor.href : '';
    const readDownloadAttr = a => {
      if (!a || typeof a.getAttribute !== 'function') return '';
      const raw = String(a.getAttribute('download') || '').replace(/[\r\n\0]/g, '').trim();
      if (!raw) return '';
      const base = raw.split(/[\\/]/).pop()?.trim() ?? '';
      return (!base || base === '.' || base === '..') ? '' : base.slice(0, 260);
    };
    const preDownload = readDownloadAttr(anchor);
    const rec = { observed: false, ev: null, doc, win, el, anchor, preHref, preDownload, syntheticLinks: [], submits: [], onClick: null, onSubmit: null, onSubmitBubble: null, onFormData: null, onFormDataBubble: null, buildFormSubmissionFromFrozen: null };
    const findAnchorFromEvent = function (ev) {
      try {
        const path = typeof ev.composedPath === 'function' ? ev.composedPath() : null;
        if (path) {
          for (let i = 0; i < path.length; i++) {
            const n = path[i];
            if (n && n.nodeType === 1 && (n.tagName === 'A' || n.tagName === 'AREA') && typeof n.href === 'string' && n.href) {
              return n;
            }
          }
        }
      } catch { }
      const t = ev && ev.target;
      if (t && t.nodeType === 1 && typeof t.closest === 'function') {
        return t.closest('a[href], area[href]');
      }
      return null;
    };
    const sensRe = /(?:^|[^a-z])(?:pass(?:word|wd|code|phrase)?|pwd|secret|token|api[_-]?key|cvv|cvc|csc|card|ccnum|ssn|otp|pin|totp|mfa)(?:$|[^a-z])/i;
    const snapshotFormMeta = function (form, submitter) {
      if (!form || form.tagName !== 'FORM') return null;
      const hasFormMethod = Boolean(submitter && typeof submitter.hasAttribute === 'function' && submitter.hasAttribute('formmethod'));
      const rawMethod = String(
        (hasFormMethod ? (submitter.formMethod || (typeof submitter.getAttribute === 'function' ? submitter.getAttribute('formmethod') : '')) : '')
        || (typeof form.getAttribute === 'function' ? form.getAttribute('method') : '')
        || form.method
        || 'get'
      ).trim().toLowerCase();
      if (rawMethod === 'dialog') return null;
      const method = rawMethod === 'post' ? 'POST' : 'GET';
      const hasFormAction = Boolean(submitter && typeof submitter.hasAttribute === 'function' && submitter.hasAttribute('formaction'));
      const rawAction = hasFormAction && typeof submitter.formAction === 'string' && submitter.formAction
        ? submitter.formAction
        : (typeof form.action === 'string' && form.action ? form.action : (doc && doc.location ? String(doc.location.href || '') : ''));
      if (!rawAction || rawAction.length > 4096) return null;
      let parsedAction;
      try {
        const base = (doc && typeof doc.baseURI === 'string' && doc.baseURI)
          || (win && win.location && typeof win.location.href === 'string' ? win.location.href : undefined);
        parsedAction = base ? new URL(rawAction, base) : new URL(rawAction);
      } catch {
        return null;
      }
      if (parsedAction.protocol !== 'http:' && parsedAction.protocol !== 'https:') return null;
      parsedAction.hash = '';
      if (parsedAction.href.length > 4096) return null;
      const subTag = submitter ? String(submitter.tagName || '').toUpperCase() : '';
      const subType = submitter ? String(submitter.type || (typeof submitter.getAttribute === 'function' ? submitter.getAttribute('type') : '') || '').toLowerCase() : '';
      const isImageSubmit = Boolean(subTag === 'INPUT' && subType === 'image');
      const acceptCharset = String(
        (typeof form.getAttribute === 'function' ? form.getAttribute('accept-charset') : '') || form.acceptCharset || ''
      ).trim();
      const badCharset = Boolean(acceptCharset && !/^(?:utf-?8)(?:[\s,]+utf-?8)*$/i.test(acceptCharset));
      let hasSensitiveControl = false;
      try {
        const elems = form.elements ? Array.from(form.elements) : [];
        for (let i = 0; i < elems.length; i++) {
          const c = elems[i];
          if (!c || c.disabled) continue;
          const ct = String(c.type || (typeof c.getAttribute === 'function' ? c.getAttribute('type') : '') || '').toLowerCase();
          if (ct === 'password') { hasSensitiveControl = true; break; }
          const cn = String(c.name || '').trim();
          const ac = String(typeof c.getAttribute === 'function' ? (c.getAttribute('autocomplete') || '') : '').toLowerCase();
          if ((cn && sensRe.test(cn)) || /\b(?:current-password|new-password|cc-|one-time-code)\b/.test(ac)) {
            hasSensitiveControl = true;
            break;
          }
        }
      } catch { }
      return {
        method,
        actionHref: parsedAction.href,
        isImageSubmit,
        badCharset,
        hasSensitiveControl,
      };
    };
    const buildFormSubmissionFromFrozen = function (meta, capturedFormData) {
      if (!meta || !meta.actionHref) return null;
      if (meta.method === 'POST') {
        return { method: 'POST', url: meta.actionHref };
      }
      if (!capturedFormData || typeof capturedFormData.forEach !== 'function' || typeof URLSearchParams !== 'function') {
        return null;
      }
      if (meta.isImageSubmit || meta.badCharset || meta.hasSensitiveControl) return null;
      let queryStr = '';
      try {
        const norm = function (s) { return String(s).replace(/\r\n|\r|\n/g, '\r\n'); };
        const params = new URLSearchParams();
        let entryCount = 0;
        let hasSensitiveKey = false;
        capturedFormData.forEach(function (val, key) {
          if (++entryCount > 256 || hasSensitiveKey) return;
          const ks = String(key ?? '');
          if (ks && sensRe.test(ks)) { hasSensitiveKey = true; return; }
          const vs = typeof val === 'string' ? val : (val && typeof val.name === 'string' ? val.name : '');
          params.append(norm(ks), norm(vs));
        });
        if (entryCount > 256 || hasSensitiveKey) return null;
        queryStr = params.toString();
      } catch {
        return null;
      }
      try {
        const parsed = new URL(meta.actionHref);
        parsed.search = queryStr ? ('?' + queryStr) : '';
        if (parsed.href.length > 4096) return null;
        return { method: 'GET', url: parsed.href };
      } catch {
        return null;
      }
    };
    rec.buildFormSubmissionFromFrozen = buildFormSubmissionFromFrozen;
    const onClick = function (ev) {
      if (!ev) return;
      if (ev.isTrusted === true) {
        if (el.ownerDocument !== doc) return;
        let hit = false;
        try {
          const path = typeof ev.composedPath === 'function' ? ev.composedPath() : null;
          if (path) {
            hit = path.includes(el) || Boolean(anchor && path.includes(anchor));
          }
        } catch { }
        if (!hit && ev.target) {
          hit = ev.target === el
            || (typeof el.contains === 'function' && el.contains(ev.target))
            || Boolean(anchor && (ev.target === anchor || (typeof anchor.contains === 'function' && anchor.contains(ev.target))));
        }
        if (!hit) return;
        rec.observed = true;
        rec.ev = ev;
        return;
      }
      if (rec.observed === true && rec.ev && rec.ev.eventPhase !== 0 && rec.syntheticLinks.length < 8) {
        const synAnchor = findAnchorFromEvent(ev);
        if (synAnchor && typeof synAnchor.href === 'string' && synAnchor.href && synAnchor.href.length <= 4096) {
          rec.syntheticLinks.push({ ev, href: synAnchor.href, downloadAttr: readDownloadAttr(synAnchor) });
        }
      }
    };
    const onSubmit = function (ev) {
      if (!ev || rec.observed !== true || !rec.ev || rec.submits.length >= 4) return;
      const form = ev.target && ev.target.tagName === 'FORM' ? ev.target : null;
      if (!form) return;
      const inActiveDispatch = rec.ev.eventPhase !== 0;
      let isNativeSubmitForEl = false;
      if (!inActiveDispatch && ev.isTrusted === true && rec.ev.defaultPrevented !== true) {
        if (ev.submitter) {
          isNativeSubmitForEl = ev.submitter === el
            || (typeof el.contains === 'function' && el.contains(ev.submitter))
            || (typeof ev.submitter.contains === 'function' && ev.submitter.contains(el));
        } else {
          const tag = String(el.tagName || '').toUpperCase();
          const typ = String(el.type || (typeof el.getAttribute === 'function' ? el.getAttribute('type') : '') || '').toLowerCase();
          const isSubmitCtrl = (tag === 'INPUT' && (typ === 'submit' || typ === 'image')) || (tag === 'BUTTON' && (!typ || typ === 'submit'));
          const elForm = el.form || (typeof el.closest === 'function' ? el.closest('form') : null);
          isNativeSubmitForEl = Boolean(isSubmitCtrl && elForm === form);
        }
      }
      if (!inActiveDispatch && !isNativeSubmitForEl) return;
      const submitter = ev.submitter || (!inActiveDispatch && isNativeSubmitForEl ? el : null);
      rec.submits.push({
        ev,
        form,
        submitter,
        submitBubbled: false,
        submitMeta: snapshotFormMeta(form, submitter),
        formDataRecords: [],
        formDataOverflow: false,
      });
    };
    const onSubmitBubble = function (ev) {
      if (!ev || rec.submits.length === 0) return;
      for (let i = rec.submits.length - 1; i >= 0; i--) {
        const item = rec.submits[i];
        if (item && item.ev === ev) {
          item.submitBubbled = true;
          if (!ev.defaultPrevented) {
            item.submitMeta = snapshotFormMeta(item.form, item.submitter);
          }
          break;
        }
      }
    };
    const onFormData = function (ev) {
      if (!ev || !ev.formData || rec.submits.length === 0) return;
      for (let i = rec.submits.length - 1; i >= 0; i--) {
        const item = rec.submits[i];
        if (item && item.form === ev.target && item.ev && item.ev.defaultPrevented !== true) {
          if (item.formDataRecords.length >= 4) {
            item.formDataOverflow = true;
          } else {
            item.formDataRecords.push({
              ev,
              formData: ev.formData,
              meta: snapshotFormMeta(item.form, item.submitter),
              afterSubmitBubble: item.submitBubbled === true,
              serialized: null,
              bubbled: false,
            });
          }
          break;
        }
      }
    };
    const onFormDataBubble = function (ev) {
      if (!ev || rec.submits.length === 0) return;
      for (let i = rec.submits.length - 1; i >= 0; i--) {
        const item = rec.submits[i];
        if (!item || !item.formDataRecords.length) continue;
        for (let j = item.formDataRecords.length - 1; j >= 0; j--) {
          const fdRec = item.formDataRecords[j];
          if (fdRec && fdRec.ev === ev) {
            const bubbleMeta = snapshotFormMeta(item.form, item.submitter) || fdRec.meta;
            fdRec.meta = bubbleMeta;
            fdRec.serialized = buildFormSubmissionFromFrozen(bubbleMeta, fdRec.formData);
            fdRec.bubbled = true;
            return;
          }
        }
      }
    };
    rec.onClick = onClick;
    rec.onSubmit = onSubmit;
    rec.onSubmitBubble = onSubmitBubble;
    rec.onFormData = onFormData;
    rec.onFormDataBubble = onFormDataBubble;
    win.addEventListener('click', onClick, { capture: true, passive: true });
    win.addEventListener('submit', onSubmit, { capture: true, passive: true });
    win.addEventListener('submit', onSubmitBubble, { capture: false, passive: true });
    win.addEventListener('formdata', onFormData, { capture: true, passive: true });
    win.addEventListener('formdata', onFormDataBubble, { capture: false, passive: true });
    const map = (globalThis.__dshLinkClickObs ??= new Map());
    if (map.size >= 16) {
      const oldestKey = map.keys().next().value;
      const oldRec = map.get(oldestKey);
      map.delete(oldestKey);
      try { oldRec?.win?.removeEventListener('click', oldRec.onClick, { capture: true }); } catch { }
      try { oldRec?.win?.removeEventListener('submit', oldRec.onSubmit, { capture: true }); } catch { }
      try { oldRec?.win?.removeEventListener('submit', oldRec.onSubmitBubble, { capture: false }); } catch { }
      try { oldRec?.win?.removeEventListener('formdata', oldRec.onFormData, { capture: true }); } catch { }
      try { oldRec?.win?.removeEventListener('formdata', oldRec.onFormDataBubble, { capture: false }); } catch { }
    }
    map.set(token, rec);
    return { armed: true };
  }
  if (operation === 'isFocused') {
    if (!el?.isConnected) return { connected: false, focused: false, sameDoc: false };
    const ownerDoc = el.ownerDocument ?? null;
    const activeDoc = typeof document !== 'undefined' ? document : null;
    const hasDeadView = Boolean(ownerDoc && 'defaultView' in ownerDoc && !ownerDoc.defaultView);
    const expectedDocId = value && typeof value === 'object' && typeof value.expectedDocId === 'string' && value.expectedDocId
      ? value.expectedDocId
      : null;
    const docId = (ownerDoc || activeDoc)?.__dshBidiDocId || null;
    const sameDoc = !hasDeadView
      && !(expectedDocId && docId && docId !== expectedDocId)
      && !(ownerDoc && activeDoc && ownerDoc !== activeDoc && !ownerDoc.defaultView);
    if (!sameDoc) return { connected: true, focused: false, sameDoc: false };
    let active = (ownerDoc || activeDoc)?.activeElement ?? null;
    for (let i = 0; i < 16 && active && active.shadowRoot && active.shadowRoot.activeElement; i++) {
      active = active.shadowRoot.activeElement;
    }
    const target = el.tagName === 'LABEL' && el.control ? el.control : el;
    return {
      connected: Boolean(target?.isConnected),
      focused: Boolean(target?.isConnected && active === target),
      sameDoc: true,
    };
  }
  const detailedRead = operation === 'read' && value && typeof value === 'object' && value.detailed === true;
  if (!el?.isConnected) {
    if (detailedRead) {
      return {
        ok: false,
        stillConnected: false,
        detached: true,
        sameDoc: false,
        sensitive: false,
        value: null,
        unclippedValue: null,
        docInstanceId: null,
        reason: 'element_detached',
      };
    }
    throw new Error('BROWSER_ELEMENT_STALE: node is detached');
  }
  if (el.tagName === 'LABEL' && el.control) {
    el = el.control;
    if (!el?.isConnected) {
      if (detailedRead) {
        return {
          ok: false,
          stillConnected: false,
          detached: true,
          sameDoc: false,
          sensitive: false,
          value: null,
          unclippedValue: null,
          docInstanceId: null,
          reason: 'element_detached',
        };
      }
      throw new Error('BROWSER_ELEMENT_STALE: node is detached');
    }
  }
  const read = () => readSensitiveSafeValueBidi(el);
  const ensureDocId = doc => {
    if (!doc || typeof doc !== 'object') return null;
    if (!doc.__dshBidiDocId) {
      try {
        Object.defineProperty(doc, '__dshBidiDocId', {
          value: 'd' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10),
          configurable: false,
          enumerable: false,
          writable: false,
        });
      } catch { }
    }
    return doc.__dshBidiDocId || null;
  };
  if (operation === 'read') {
    if (!detailedRead) return read();
    const expectedDocId = typeof value.expectedDocId === 'string' && value.expectedDocId ? value.expectedDocId : null;
    const ownerDoc = el.ownerDocument ?? null;
    const activeDoc = typeof document !== 'undefined' ? document : null;
    const docId = ensureDocId(ownerDoc || activeDoc);
    const hasDeadView = Boolean(ownerDoc && 'defaultView' in ownerDoc && !ownerDoc.defaultView);
    const docMismatch = Boolean(
      hasDeadView ||
      (expectedDocId && docId && docId !== expectedDocId) ||
      (ownerDoc && activeDoc && ownerDoc !== activeDoc && !ownerDoc.defaultView)
    );
    if (!el.isConnected || docMismatch) {
      return {
        ok: false,
        stillConnected: false,
        detached: true,
        sameDoc: false,
        sensitive: false,
        value: null,
        unclippedValue: null,
        docInstanceId: docId,
        reason: docMismatch ? 'document_changed' : 'element_detached',
      };
    }
    let sens;
    try { sens = inspectElementSensitivityBidi(el); } catch { sens = { verified: false, sensitive: true, reason: 'sensitive_target_unverified' }; }
    if (!sens || sens.verified !== true || sens.sensitive === true) {
      return {
        ok: false,
        stillConnected: true,
        detached: false,
        sameDoc: true,
        sensitive: true,
        value: null,
        unclippedValue: null,
        docInstanceId: docId,
        reason: sens?.reason || 'sensitive',
      };
    }
    const rawVal = read();
    const strVal = String(rawVal ?? '');
    if (/^\[redacted(?:; length=\d+)?\]/.test(strVal)) {
      return {
        ok: false,
        stillConnected: true,
        detached: false,
        sameDoc: true,
        sensitive: true,
        value: null,
        unclippedValue: null,
        docInstanceId: docId,
        reason: 'sensitive',
      };
    }
    return {
      ok: true,
      stillConnected: true,
      detached: false,
      sameDoc: true,
      sensitive: false,
      value: strVal,
      unclippedValue: strVal,
      docInstanceId: docId,
    };
  }
  if (operation === 'inspect') {
    const sens = inspectElementSensitivityBidi(el);
    const tagUpper = String(el.tagName || '').toUpperCase();
    const inputType = tagUpper === 'INPUT' ? String(el.type || el.getAttribute?.('type') || 'text').toLowerCase() : '';
    const isFileInput = tagUpper === 'INPUT' && inputType === 'file';
    const hasAutocomplete = Boolean(
      String(el.getAttribute?.('aria-autocomplete') ?? '').trim() ||
      String(el.getAttribute?.('list') ?? '').trim()
    );
    return {
      connected: true,
      disabled: Boolean(el.matches?.(':disabled') || el.closest?.('[aria-disabled="true"]')),
      readOnly: Boolean(el.readOnly || el.getAttribute?.('aria-readonly') === 'true'),
      isFileInput,
      ...(isFileInput ? { multiple: Boolean(el.multiple) } : {}),
      hasAutocomplete,
      isCombobox: sens.role === 'combobox' || Boolean(sens.customCombobox),
      ...sens,
    };
  }
  if (operation === 'info') {
    const infoOpts = (value && typeof value === 'object') ? value : options;
    return inspectDomElementInfoBidi(el, infoOpts);
  }
  if (operation === 'clipRect') {
    const getVwVh = win => {
      const d = win?.document?.documentElement;
      return {
        vw: Math.max(0, Number(win?.innerWidth) || Number(d?.clientWidth) || 0),
        vh: Math.max(0, Number(win?.innerHeight) || Number(d?.clientHeight) || 0),
      };
    };
    const ownWin = el.ownerDocument?.defaultView || (typeof window !== 'undefined' ? window : null);
    let r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
    const ownDims = getVwVh(ownWin);
    if (
      r
      && typeof el.scrollIntoView === 'function'
      && ((ownDims.vh > 0 && (r.bottom <= 0 || r.top >= ownDims.vh))
        || (ownDims.vw > 0 && (r.right <= 0 || r.left >= ownDims.vw)))
    ) {
      try { el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' }); } catch { }
      r = el.getBoundingClientRect();
    }
    if (!r || !Number.isFinite(r.left) || !Number.isFinite(r.top) || !Number.isFinite(r.width) || !Number.isFinite(r.height) || r.width < 1 || r.height < 1) {
      return { visible: false, bounds: null, viewportWidth: ownDims.vw, viewportHeight: ownDims.vh };
    }
    let offX = 0;
    let offY = 0;
    let topWin = ownWin;
    try {
      let curWin = ownWin;
      for (let hops = 0; curWin && curWin.frameElement && hops < 8; hops++) {
        const fr = curWin.frameElement.getBoundingClientRect();
        const fcs = curWin.parent?.getComputedStyle?.(curWin.frameElement);
        const bl = parseFloat(fcs?.borderLeftWidth) || 0;
        const bt = parseFloat(fcs?.borderTopWidth) || 0;
        const pl = parseFloat(fcs?.paddingLeft) || 0;
        const pt = parseFloat(fcs?.paddingTop) || 0;
        offX += fr.left + bl + pl;
        offY += fr.top + bt + pt;
        curWin = curWin.parent;
        topWin = curWin;
      }
    } catch { }
    const topDims = getVwVh(topWin);
    return {
      visible: true,
      bounds: {
        x: Number((r.left + offX).toFixed(2)),
        y: Number((r.top + offY).toFixed(2)),
        width: Number(r.width.toFixed(2)),
        height: Number(r.height.toFixed(2)),
      },
      viewportWidth: topDims.vw,
      viewportHeight: topDims.vh,
    };
  }
  if (el.matches(':disabled') || el.closest('[aria-disabled="true"]')) throw new Error('BROWSER_NOT_EDITABLE: disabled');
  if (operation === 'prepareClick') {
    if (el.type === 'file') throw new Error('BROWSER_BIDI_UNSUPPORTED: use set_value with absolute file path(s) on file inputs instead of clicking to open a file chooser');
    const containers = findScrollableAncestorsBidi(el);
    const vw = typeof innerWidth === 'number' && innerWidth > 0 ? innerWidth : 1280;
    const vh = typeof innerHeight === 'number' && innerHeight > 0 ? innerHeight : 720;
    let clipBox = { left: 0, top: 0, right: vw, bottom: vh };
    // Avoid scrolling window when target sits inside a fixed/absolute popper overlay; scroll only the overlay container.
    const inOverlay = Boolean(isStickyOrFixedAncestorBidi(el));
    if (containers.length > 0) {
      for (let i = 0; i < containers.length; i++) {
        const c = containers[i].el;
        const cr = typeof c.getBoundingClientRect === 'function' ? c.getBoundingClientRect() : null;
        if (cr) {
          clipBox = {
            left: Math.max(clipBox.left, cr.left),
            top: Math.max(clipBox.top, cr.top),
            right: Math.min(clipBox.right, cr.right),
            bottom: Math.min(clipBox.bottom, cr.bottom),
          };
        }
      }
      const tr = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
      if (tr && (tr.top < clipBox.top || tr.bottom > clipBox.bottom || tr.left < clipBox.left || tr.right > clipBox.right)) {
        const nearest = containers[0];
        if (nearest.canScrollY) {
          const cr = nearest.el.getBoundingClientRect();
          const delta = (tr.top + tr.height / 2) - (cr.top + cr.height / 2);
          nearest.el.scrollTop += Math.round(delta);
        }
        if (nearest.canScrollX) {
          const cr = nearest.el.getBoundingClientRect();
          const delta = (tr.left + tr.width / 2) - (cr.left + cr.width / 2);
          nearest.el.scrollLeft += Math.round(delta);
        }
      }
    }
    if (!inOverlay && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    }
    // Recompute clipBox after scroll.
    clipBox = { left: 0, top: 0, right: vw, bottom: vh };
    for (let i = 0; i < containers.length; i++) {
      const cr = typeof containers[i].el.getBoundingClientRect === 'function' ? containers[i].el.getBoundingClientRect() : null;
      if (cr) {
        clipBox = {
          left: Math.max(clipBox.left, cr.left),
          top: Math.max(clipBox.top, cr.top),
          right: Math.min(clipBox.right, cr.right),
          bottom: Math.min(clipBox.bottom, cr.bottom),
        };
      }
    }
    let probe = probeElementHitBidi(el, clipBox);
    if (probe.visible && probe.occluded && probe.stickyEl) {
      if (scrollElementClearOfStickyBidi(el, probe.stickyEl, probe.rect)) {
        probe = probeElementHitBidi(el, clipBox);
      }
    }
    if (!probe.visible) throw new Error('BROWSER_ELEMENT_HIDDEN: no visible hit point');
    if (probe.occluded) {
      const hit = probe.coveringEl;
      throw new Error('BROWSER_ELEMENT_COVERED: ' + (hit?.innerText || hit?.tagName || 'overlay').slice(0, 80));
    }
    const r = probe.rect || el.getBoundingClientRect();
    const centerX = r.left + r.width / 2;
    const centerY = r.top + r.height / 2;
    const x = probe.hitPoint.x;
    const y = probe.hitPoint.y;
    const offsetX = probe.hitPoint.isCenter ? 0 : Math.round(x - centerX);
    const offsetY = probe.hitPoint.isCenter ? 0 : Math.round(y - centerY);
    const sens = inspectElementSensitivityBidi(el);
    const tag = String(el.tagName || '').toLowerCase();
    const inputType = tag === 'input' ? String(el.type || el.getAttribute?.('type') || 'text').toLowerCase() : '';
    const role = String(el.getAttribute?.('role') || (tag === 'button' ? 'button' : tag === 'a' ? 'link' : '')).toLowerCase();
    const anchorEl = tag === 'a' ? el : (typeof el.closest === 'function' ? el.closest('a[href], area[href]') : null);
    const linkHref = !sens.sensitive && anchorEl && typeof anchorEl.href === 'string' && anchorEl.href.length <= 4096 ? anchorEl.href : '';
    const linkText = !sens.sensitive && anchorEl
      ? sanitizeInvisibleTextBidi(
          collectVisibleTextBidi(anchorEl, null, hasLayoutRootBidi(), false) ||
          anchorEl.getAttribute?.('aria-label') ||
          anchorEl.getAttribute?.('title') ||
          anchorEl.innerText ||
          anchorEl.textContent ||
          ''
        ).text.replace(/\s+/g, ' ').trim().slice(0, 240)
      : '';
    const hasDownloadAttr = Boolean(!sens.sensitive && ((anchorEl && anchorEl.hasAttribute?.('download')) || el.hasAttribute?.('download')));
    const downloadAttr = hasDownloadAttr
      ? String((anchorEl && anchorEl.hasAttribute?.('download') ? anchorEl.getAttribute('download') : el.getAttribute?.('download')) || '').trim().slice(0, 160)
      : '';
    const formEl = !sens.sensitive ? (el.form || (typeof el.closest === 'function' ? el.closest('form') : null)) : null;
    const elLabelText = !sens.sensitive
      ? sanitizeInvisibleTextBidi(el.getAttribute?.('aria-label') || el.innerText || el.textContent || el.value || '').text.replace(/\s+/g, ' ').trim().slice(0, 80)
      : '';
    const isNativeSubmit = Boolean(
      (tag === 'input' && (inputType === 'submit' || inputType === 'image')) ||
      (tag === 'button' && (!inputType || inputType === 'submit') && formEl)
    );
    const isIntentSubmit = Boolean(
      (tag === 'button' || role === 'button' || (tag === 'input' && inputType === 'button')) &&
      /(?:submit|pay|checkout|buy|purchase|confirm|order|subscribe|register|sign\s*up|continue|proceed|提交|支付|结算|购买|确认|下单|开通|注册|继续)/i.test(elLabelText)
    );
    const checkedCheckboxes = [];
    if (!sens.sensitive && (isNativeSubmit || isIntentSubmit)) {
      const scanRoot = formEl || (typeof el.closest === 'function' ? el.closest('dialog, [role="dialog"], section, main') : null) || (typeof document !== 'undefined' ? document.body : null);
      if (scanRoot && typeof scanRoot.querySelectorAll === 'function') {
        const hasLay = hasLayoutRootBidi();
        const cbs = scanRoot.querySelectorAll('input[type="checkbox"], [role="checkbox"], [role="switch"]');
        for (let i = 0; i < cbs.length && checkedCheckboxes.length < 32; i++) {
          const cb = cbs[i];
          if (!cb || cb.nodeType !== 1) continue;
          const isChecked = cb.checked === true || String(cb.getAttribute?.('aria-checked') ?? '').trim().toLowerCase() === 'true';
          if (!isChecked) continue;
          if (isElementVisuallyHiddenBidi(cb, hasLay)) continue;
          let cbSens;
          try { cbSens = inspectElementSensitivityBidi(cb); } catch { cbSens = { sensitive: true }; }
          if (cbSens?.sensitive) {
            checkedCheckboxes.push({ type: 'checkbox', checked: true, hidden: false, sensitive: true });
            continue;
          }
          const cbLabel = sanitizeInvisibleTextBidi(
            readElementLabelTextBidi(cb) ||
            cb.getAttribute?.('aria-label') ||
            (cb.parentElement && cb.parentElement.tagName === 'LABEL' ? (cb.parentElement.innerText || cb.parentElement.textContent || '') : '') ||
            cb.getAttribute?.('title') ||
            ''
          ).text.replace(/\s+/g, ' ').trim().slice(0, 120);
          checkedCheckboxes.push({
            type: 'checkbox',
            checked: true,
            hidden: false,
            name: String(cb.getAttribute?.('name') ?? '').slice(0, 64),
            id: String(cb.id ?? '').slice(0, 64),
            autocomplete: String(cb.getAttribute?.('autocomplete') ?? '').slice(0, 64),
            label: cbLabel,
          });
        }
      }
    }
    return {
      x,
      y,
      offsetX,
      offsetY,
      sensitive: Boolean(sens.sensitive),
      reason: sens.reason ?? null,
      tagName: tag.toUpperCase(),
      inputType,
      role,
      ...(linkHref ? { linkHref } : {}),
      ...(linkText ? { linkText } : {}),
      ...(hasDownloadAttr ? { hasDownloadAttr: true, downloadAttr } : {}),
      ...(isNativeSubmit || isIntentSubmit ? { isSubmitCandidate: true } : {}),
      ...(checkedCheckboxes.length ? { checkedCheckboxes } : {}),
    };
  }
  if (operation === 'focus') {
    el.focus({ preventScroll: true });
    const sens = inspectElementSensitivityBidi(el);
    return { focused: true, sensitive: Boolean(sens.sensitive), reason: sens.reason ?? null };
  }
  if (operation === 'pastePlainText') {
    const allowSensitive = Boolean(options && typeof options === 'object' && options.allowSensitive === true);
    let sens;
    try { sens = inspectElementSensitivityBidi(el); } catch { sens = { verified: false, sensitive: true }; }
    if (!sens || sens.verified !== true || (!allowSensitive && sens.sensitive === true)) {
      throw new Error(`HIGH_RISK_CLASS_A: ${sens?.reason || 'sensitive_target_unverified'}: sensitive credential, OTP, or payment field requires human input; no text was typed`);
    }
    return pastePlainTextBidi(el, String(value ?? ''));
  }
  if (operation === 'pickComboboxOption') {
    const allowSensitive = Boolean(options && typeof options === 'object' && options.allowSensitive === true);
    let sens;
    try { sens = inspectElementSensitivityBidi(el); } catch { sens = { verified: false, sensitive: true }; }
    if (!sens || sens.verified !== true || (!allowSensitive && sens.sensitive === true)) {
      throw new Error(`HIGH_RISK_CLASS_A: ${sens?.reason || 'sensitive_target_unverified'}: sensitive credential, OTP, or payment field requires human input; no value was written`);
    }
    const boundDoc = el.ownerDocument ?? null;
    const boundDocId = ensureDocId(boundDoc || (typeof document !== 'undefined' ? document : null));
    const picked = pickComboboxOptionBidi(el, String(value ?? ''), matchBy);
    if (!picked.ok) return picked;
    const stillConnected = Boolean(
      el && el.isConnected === true &&
      (!boundDoc || (el.ownerDocument === boundDoc && (!('defaultView' in boundDoc) || Boolean(boundDoc.defaultView)) && (!boundDocId || !boundDoc.__dshBidiDocId || boundDoc.__dshBidiDocId === boundDocId)))
    );
    if (!stillConnected) {
      return { ok: false, dispatched: true, stillConnected: false, detached: true, sameDoc: false, sensitive: false, value: null, unclippedValue: null, docInstanceId: null };
    }
    const rawRead = read();
    const observed = String(rawRead || picked.label || picked.value || '');
    return { ok: true, dispatched: true, stillConnected: true, detached: false, sameDoc: true, sensitive: false, value: observed, unclippedValue: observed, docInstanceId: boundDocId, pickedLabel: picked.label };
  }
  if (operation === 'scroll') {
    const before = [el.scrollLeft, el.scrollTop];
    el.scrollBy({ left: value[0], top: value[1], behavior: 'instant' });
    const after = [el.scrollLeft, el.scrollTop];
    if (typeof document !== 'undefined' && document.hidden && (after[0] !== before[0] || after[1] !== before[1])) {
      try { el.dispatchEvent(new Event('scroll', { bubbles: false })); } catch { }
    }
    const scrollHeight = Math.round(el.scrollHeight || 0);
    const clientHeight = Math.round(el.clientHeight || 0);
    const maxScrollY = Math.max(0, scrollHeight - clientHeight);
    const scrollTop = Math.round(el.scrollTop || 0);
    const atTop = scrollTop <= 2;
    const atBottom = maxScrollY <= 2 || scrollTop + clientHeight >= scrollHeight - 2;
    const remainingY = Math.max(0, maxScrollY - scrollTop);
    return { before, after, atTop, atBottom, remainingY, scrollHeight, clientHeight };
  }
  if (operation !== 'set') throw new Error('BROWSER_BIDI_UNSUPPORTED: DOM operation ' + operation);
  const allowSensitive = Boolean(options && typeof options === 'object' && options.allowSensitive === true);
  // Fail-closed target verification BEFORE any validation side effects, value mutation, or event dispatch.
  // Unverified targets always fail closed; allowSensitive only relaxes verified sensitive fields.
  let sensitivity;
  try {
    sensitivity = inspectElementSensitivityBidi(el);
  } catch {
    throw new Error('HIGH_RISK_CLASS_A: sensitive_target_unverified: unable to verify target sensitivity; human handoff required');
  }
  if (!sensitivity || sensitivity.verified !== true || (!allowSensitive && sensitivity.sensitive === true)) {
    const reason = sensitivity?.reason || 'sensitive_target_unverified';
    throw new Error(`HIGH_RISK_CLASS_A: ${reason}: sensitive credential, OTP, or payment field requires human input; no value was written`);
  }
  const detailed = Boolean(options && typeof options === 'object' && options.detailed === true);
  const effectiveMatchBy = matchBy === null ? undefined : matchBy;
  const customCombo = isCustomComboboxBidi(el);
  if (effectiveMatchBy !== undefined && el.tagName !== 'SELECT' && !customCombo) {
    throw new Error('INVALID_ARGUMENTS: matchBy requires a select element');
  }
  if (!customCombo && (el.readOnly || el.getAttribute?.('aria-readonly') === 'true')) {
    throw new Error('BROWSER_NOT_EDITABLE: read-only');
  }

  // Codex R4-01 [P0]: Bind document instance BEFORE any value write or event dispatch.
  const boundDoc = el.ownerDocument ?? null;
  const boundDocId = ensureDocId(boundDoc || (typeof document !== 'undefined' ? document : null));
  const checkStillConnected = () => {
    if (!el || el.isConnected !== true) return false;
    if (boundDoc) {
      if (el.ownerDocument !== boundDoc) return false;
      if ('defaultView' in boundDoc && !boundDoc.defaultView) return false;
      if (boundDocId && boundDoc.__dshBidiDocId && boundDoc.__dshBidiDocId !== boundDocId) return false;
    }
    return true;
  };

  const wanted = String(value);
  let inputMethod = null;
  if (el.type === 'checkbox' || el.type === 'radio') {
    if (!/^(true|false)$/i.test(wanted)) throw new Error('INVALID_ARGUMENTS: checkbox/radio requires true or false');
    const checked = /^true$/i.test(wanted);
    if (el.type === 'radio' && !checked && el.checked) throw new Error('BROWSER_NOT_EDITABLE: clear a radio by selecting another');
    if (el.checked !== checked) el.click();
    inputMethod = 'checkbox_radio_click';
  } else if (el.tagName === 'SELECT') {
    const picked = selectOption.call(el, wanted, effectiveMatchBy);
    if (!picked.ok) {
      if (picked.reason === 'invalid_arguments') throw new Error('INVALID_ARGUMENTS: invalid option match mode');
      if (picked.reason === 'option_ambiguous') throw new Error('BROWSER_OPTION_AMBIGUOUS: specify matchBy label or value and a unique option');
      if (picked.reason === 'option_disabled') throw new Error('BROWSER_OPTION_DISABLED: option is disabled');
      if (picked.reason === 'option_not_found') throw new Error('BROWSER_OPTION_NOT_FOUND: no matching option');
      throw new Error('BROWSER_VALUE_REJECTED: selection changed during input, re-read the field');
    }
    inputMethod = 'select_option';
  } else if (customCombo) {
    const isReadOnlyPicker = Boolean(el.readOnly || el.getAttribute?.('aria-readonly') === 'true' || el.tagName !== 'INPUT');
    if (!isReadOnlyPicker && el.tagName === 'INPUT') {
      const proto = HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, wanted);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText', data: wanted }));
    } else if (el.getAttribute?.('aria-expanded') !== 'true') {
      if (typeof el.click === 'function') el.click();
    }
    const picked = pickComboboxOptionBidi(el, wanted, effectiveMatchBy);
    if (picked.ok) {
      inputMethod = 'custom_combobox_option';
    } else if (picked.reason === 'invalid_arguments') {
      throw new Error('INVALID_ARGUMENTS: invalid option match mode');
    } else if (picked.reason === 'option_ambiguous') {
      throw new Error('BROWSER_OPTION_AMBIGUOUS: specify matchBy label or value and a unique option');
    } else if (picked.reason === 'option_disabled') {
      throw new Error('BROWSER_OPTION_DISABLED: option is disabled');
    } else if (picked.reason === 'option_not_found') {
      const hint = picked.candidates?.length ? ` (visible options: ${picked.candidates.join(', ')})` : '';
      throw new Error('BROWSER_OPTION_NOT_FOUND: no matching option' + hint);
    } else if (detailed && isReadOnlyPicker) {
      // Portal listbox may mount asynchronously after click; let browser-bidi.mjs settle and retry option click.
      return {
        ok: false,
        needsAsyncComboboxPick: true,
        dispatched: true,
        stillConnected: checkStillConnected(),
        detached: !checkStillConnected(),
        sameDoc: checkStillConnected(),
        sensitive: false,
        value: null,
        unclippedValue: null,
        docInstanceId: boundDocId,
      };
    } else if (isReadOnlyPicker) {
      throw new Error('BROWSER_NOT_EDITABLE: custom combobox requires opening its listbox and selecting an option');
    } else {
      if (checkStillConnected()) el.dispatchEvent(new Event('change', { bubbles: true }));
      inputMethod = 'searchable_combobox_input';
    }
  } else if (!/^(INPUT|TEXTAREA)$/.test(el.tagName) && isEditableNodeBidi(el)) {
    const rt = setRichTextContentBidi(el, wanted);
    inputMethod = rt?.method || 'rich_text_edit';
  } else if (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !['file', 'button', 'submit', 'reset', 'image', 'hidden'].includes(el.type))) {
    const probe = document.createElement(el.tagName);
    if (el.tagName === 'INPUT') probe.type = el.type;
    probe.value = wanted;
    if (probe.value !== wanted) throw new Error('BROWSER_VALUE_REJECTED: input keeps previous value');
    const proto = el.tagName === 'INPUT' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, wanted);
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText', data: wanted }));
    // Do NOT dispatch change to a node already detached or moved to another document during input!
    if (checkStillConnected()) {
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    inputMethod = 'dom_setter_input';
  } else throw new Error('BROWSER_NOT_EDITABLE: element does not accept a value');

  // Codex R4-01 [P0]: Verify live connection to the SAME bound document BEFORE reading any value.
  // NEVER call read() on a detached or swapped node!
  const stillConnected = checkStillConnected();
  if (!stillConnected) {
    return {
      ok: false,
      dispatched: true,
      stillConnected: false,
      detached: true,
      sameDoc: false,
      sensitive: false,
      value: null,
      unclippedValue: null,
      docInstanceId: null,
      inputMethod,
    };
  }
  let postSens;
  try { postSens = inspectElementSensitivityBidi(el); } catch { postSens = { verified: false, sensitive: true }; }
  if (!postSens || postSens.verified !== true || postSens.sensitive === true) {
    if (detailed) {
      return {
        ok: false,
        dispatched: true,
        stillConnected: true,
        detached: false,
        sameDoc: true,
        sensitive: true,
        value: null,
        unclippedValue: null,
        docInstanceId: boundDocId,
        inputMethod,
      };
    }
    return '[redacted]';
  }
  const liveVal = read();
  const strVal = String(liveVal ?? '');
  if (/^\[redacted(?:; length=\d+)?\]/.test(strVal)) {
    if (detailed) {
      return {
        ok: false,
        dispatched: true,
        stillConnected: true,
        detached: false,
        sameDoc: true,
        sensitive: true,
        value: null,
        unclippedValue: null,
        docInstanceId: boundDocId,
        inputMethod,
      };
    }
    return '[redacted]';
  }
  if (detailed) {
    return {
      ok: true,
      dispatched: true,
      stillConnected: true,
      detached: false,
      sameDoc: true,
      sensitive: false,
      value: strVal,
      unclippedValue: strVal,
      docInstanceId: boundDocId,
      inputMethod,
    };
  }
  return liveVal;
}

export function domInspectFocus() {
  const resolved = resolveDeepActiveElementBidi();
  if (!resolved || resolved.verified !== true) {
    return {
      verified: false,
      connected: false,
      opaqueFrame: false,
      isBodyOrHtml: false,
      isField: false,
      isContentEditable: false,
      isDesignMode: false,
      editable: false,
      locked: false,
      sensitive: false,
      reason: 'focus_probe_unavailable',
      node: null,
    };
  }
  if (resolved.opaqueFrame) {
    return {
      verified: true,
      connected: true,
      opaqueFrame: true,
      isBodyOrHtml: false,
      isField: false,
      isContentEditable: false,
      isDesignMode: false,
      editable: false,
      locked: false,
      sensitive: true,
      reason: 'opaque_frame_focus',
      tag: 'iframe',
      node: null,
    };
  }
  const el = resolved.element;
  const isElem = Boolean(el && (el.nodeType === 1 || (el.nodeType === undefined && typeof el.tagName === 'string' && el.tagName.length > 0)));
  if (!isElem || el.isConnected === false) {
    return {
      verified: true,
      connected: false,
      opaqueFrame: false,
      isBodyOrHtml: false,
      isField: false,
      isContentEditable: false,
      isDesignMode: false,
      editable: false,
      locked: false,
      sensitive: false,
      reason: 'no_active_element',
      node: null,
    };
  }
  const tag = String(el.tagName || '').toUpperCase();
  const isDesignMode = isDesignModeBidi(el);
  const isContentEditable = isEditableNodeBidi(el);
  // W7-RT-01: Allow <body contenteditable="true"> and document.designMode === "on" as valid editable roots.
  const isBodyOrHtml = (tag === 'BODY' || tag === 'HTML') && !isContentEditable;
  let sens;
  try {
    sens = inspectElementSensitivityBidi(el);
  } catch {
    return {
      verified: false,
      connected: true,
      opaqueFrame: false,
      isBodyOrHtml,
      isField: false,
      isContentEditable,
      isDesignMode,
      editable: false,
      locked: false,
      sensitive: true,
      reason: 'sensitive_target_unverified',
      tag: tag.toLowerCase(),
      node: null,
    };
  }
  const disabled = Boolean(
    el.disabled === true ||
    (typeof el.matches === 'function' && el.matches(':disabled')) ||
    el.getAttribute?.('aria-disabled') === 'true' ||
    (typeof el.closest === 'function' && el.closest(':disabled, [aria-disabled="true"]'))
  );
  const readOnly = Boolean(el.readOnly === true || el.getAttribute?.('aria-readonly') === 'true');
  const locked = disabled || readOnly;
  const inputType = tag === 'INPUT' ? String(el.type || el.getAttribute?.('type') || 'text').toLowerCase() : '';
  const role = String(el.getAttribute?.('role') || '').toLowerCase();
  const ariaMultiline = String(el.getAttribute?.('aria-multiline') ?? '').trim().toLowerCase();
  const editable = Boolean(
    !locked && (
      isContentEditable ||
      tag === 'TEXTAREA' ||
      (tag === 'INPUT' && ['text', 'search', 'email', 'url', 'tel', 'number', 'password'].includes(inputType)) ||
      role === 'textbox' ||
      role === 'searchbox' ||
      (role === 'combobox' && tag === 'INPUT')
    )
  );
  return {
    verified: Boolean(sens.verified),
    connected: true,
    opaqueFrame: false,
    isBodyOrHtml,
    isField: Boolean(sens.isField),
    isContentEditable,
    isDesignMode,
    ariaMultiline: ariaMultiline || undefined,
    editable,
    locked,
    sensitive: Boolean(sens.sensitive),
    reason: sens.reason ?? null,
    tag: tag.toLowerCase(),
    inputType: inputType || undefined,
    role: role || undefined,
    node: el,
  };
}

export function domFocused(options) {
  const allowSensitive = Boolean(options && typeof options === 'object' && options.allowSensitive === true);
  const info = domInspectFocus();
  if (!info || info.verified !== true) {
    throw new Error('HIGH_RISK_CLASS_A: sensitive_target_unverified: unable to verify focused element; human handoff required');
  }
  if (info.opaqueFrame || (!allowSensitive && info.sensitive)) {
    throw new Error(`HIGH_RISK_CLASS_A: ${info.reason || 'high_risk_credential_field'}: sensitive credential, OTP, or payment field requires human input; no text was typed`);
  }
  if (!info.connected || info.isBodyOrHtml || !info.node || !(info.isContentEditable || info.node.isContentEditable || /^(INPUT|TEXTAREA)$/.test(info.node.tagName) || ['textbox', 'searchbox', 'combobox'].includes(info.role || ''))) {
    throw new Error('BROWSER_NO_FOCUSED_FIELD: focus a text field first');
  }
  if (info.locked) throw new Error('BROWSER_NOT_EDITABLE: focused field is locked');
  if (!info.editable) throw new Error('BROWSER_NOT_EDITABLE: focused field is not text');
  return info.node;
}

export function domDocumentState() {
  const docEl = typeof document !== 'undefined' ? document.documentElement : null;
  const body = typeof document !== 'undefined' ? document.body : null;
  if (typeof document !== 'undefined' && document && !document.__dshBidiDocId) {
    try {
      Object.defineProperty(document, '__dshBidiDocId', {
        value: 'd' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10),
        configurable: false,
        enumerable: false,
        writable: false,
      });
    } catch { }
  }
  let scrollX = Math.round((typeof window !== 'undefined' ? (window.scrollX ?? window.pageXOffset) : undefined) ?? docEl?.scrollLeft ?? 0);
  let scrollY = Math.round((typeof window !== 'undefined' ? (window.scrollY ?? window.pageYOffset) : undefined) ?? docEl?.scrollTop ?? 0);
  let clientWidth = Math.round((typeof window !== 'undefined' ? window.innerWidth : 0) || docEl?.clientWidth || 0);
  let clientHeight = Math.round((typeof window !== 'undefined' ? window.innerHeight : 0) || docEl?.clientHeight || 0);
  let scrollWidth = Math.max(clientWidth, Math.round(docEl?.scrollWidth || body?.scrollWidth || 0));
  let scrollHeight = Math.max(clientHeight, Math.round(docEl?.scrollHeight || body?.scrollHeight || 0));
  let maxScrollY = Math.max(0, scrollHeight - clientHeight);
  let scrollTarget = 'window';
  if (maxScrollY <= 2) {
    const innerScroll = findPrimaryScrollContainerBidi();
    if (innerScroll) {
      scrollTarget = 'container';
      scrollX = Math.round(innerScroll.scrollLeft || 0);
      scrollY = Math.round(innerScroll.scrollTop || 0);
      clientWidth = Math.round(innerScroll.clientWidth || clientWidth);
      clientHeight = Math.round(innerScroll.clientHeight || clientHeight);
      scrollWidth = Math.max(clientWidth, Math.round(innerScroll.scrollWidth || clientWidth));
      scrollHeight = Math.max(clientHeight, Math.round(innerScroll.scrollHeight || clientHeight));
      maxScrollY = Math.max(0, scrollHeight - clientHeight);
    }
  }
  const remainingY = Math.max(0, maxScrollY - scrollY);
  const url = typeof location !== 'undefined' ? String(location.href ?? '') : '';
  let origin = '';
  let pathname = '';
  let search = '';
  let hash = '';
  try {
    const parsed = new URL(url);
    origin = parsed.origin;
    pathname = parsed.pathname;
    search = parsed.search;
    hash = parsed.hash;
  } catch { }
  return {
    url,
    origin,
    pathname,
    search,
    hash,
    title: typeof document !== 'undefined' ? String(document.title ?? '') : '',
    readyState: typeof document !== 'undefined' ? String(document.readyState ?? '') : '',
    docInstanceId: (typeof document !== 'undefined' && document?.__dshBidiDocId) || null,
    scroll: {
      x: scrollX,
      y: scrollY,
      clientWidth,
      clientHeight,
      scrollWidth,
      scrollHeight,
      percentY: maxScrollY <= 0 ? 100 : Math.min(100, Math.max(0, Math.round((scrollY / maxScrollY) * 100))),
      atTop: scrollY <= 2,
      atBottom: maxScrollY <= 2 || scrollY + clientHeight >= scrollHeight - 2,
      remainingY,
      target: scrollTarget,
    },
  };
}

export function domScrollContainerMetrics() {
  const el = this;
  if (!el || !el.isConnected) throw new Error('BROWSER_ELEMENT_STALE: scroll container is detached');
  const r = el.getBoundingClientRect();
  const scrollTop = Math.round(el.scrollTop || 0);
  const scrollHeight = Math.round(el.scrollHeight || 0);
  const clientHeight = Math.round(el.clientHeight || 0);
  const maxScrollY = Math.max(0, scrollHeight - clientHeight);
  return {
    scrollLeft: Math.round(el.scrollLeft || 0),
    scrollTop,
    scrollHeight,
    clientHeight,
    atTop: scrollTop <= 2,
    atBottom: maxScrollY <= 2 || scrollTop + clientHeight >= scrollHeight - 2,
    remainingY: Math.max(0, maxScrollY - scrollTop),
    rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
  };
}

export function domScrollFindVisible(findSpec = {}) {
  const spec = findSpec && typeof findSpec === 'object' ? findSpec : {};
  const hasLayout = hasLayoutRootBidi();
  const vw = typeof window !== 'undefined' ? (window.innerWidth || 1280) : 1280;
  const vh = typeof window !== 'undefined' ? (window.innerHeight || 720) : 720;
  const explicitContainer = this && this.nodeType === 1 ? this : null;
  const docEl = typeof document !== 'undefined' ? document.documentElement : null;
  const docScrollable = docEl ? ((docEl.scrollHeight || 0) - (vh || docEl.clientHeight || 0)) > 2 : true;
  const container = explicitContainer || (!docScrollable ? findPrimaryScrollContainerBidi() : null);
  const clipBox = container
    ? (() => {
        const cr = container.getBoundingClientRect();
        return {
          left: Math.max(0, cr.left),
          top: Math.max(0, cr.top),
          right: Math.min(vw, cr.right),
          bottom: Math.min(vh, cr.bottom),
        };
      })()
    : {
        left: 0,
        top: 0,
        right: vw,
        bottom: vh,
      };
  const root = explicitContainer || (typeof document !== 'undefined' ? (document.body || document.documentElement) : null);
  if (!root) return { matched: false, node: null, rowId: null };

  const aliases = {
    edit: 'textbox', text: 'text', combobox: 'combobox', checkbox: 'checkbox',
    hyperlink: 'link', link: 'link', button: 'button', heading: 'heading',
    listitem: 'listitem', row: 'row', cell: 'cell',
  };
  const roleMap = {
    A: 'link', BUTTON: 'button', TEXTAREA: 'textbox', SELECT: 'combobox',
    H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading', H5: 'heading', H6: 'heading',
    UL: 'list', OL: 'list', LI: 'listitem', TABLE: 'table', TR: 'row', TH: 'columnheader', TD: 'cell',
    MAIN: 'main', NAV: 'navigation', P: 'text', OUTPUT: 'text', SUMMARY: 'button', ARTICLE: 'article',
  };
  const wantRole = spec.controlType ? (aliases[String(spec.controlType).toLowerCase()] ?? String(spec.controlType).toLowerCase()) : null;
  const wantText = spec.text !== undefined && spec.text !== null ? String(spec.text).trim() : '';
  const wantTextLower = wantText.toLowerCase();
  const exact = spec.exact === true;
  const wantRowKey = spec.rowKey !== undefined && spec.rowKey !== null ? String(spec.rowKey).trim() : '';
  const wantRowText = spec.rowText !== undefined && spec.rowText !== null ? String(spec.rowText).trim().toLowerCase() : '';

  const roleOf = el => {
    let role = el.getAttribute?.('role')?.split(/\s+/)[0] || roleMap[el.tagName];
    if (el.tagName === 'INPUT') {
      role = ({ checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button', reset: 'button', number: 'spinbutton', range: 'slider', hidden: null })[el.type]
        ?? (el.type === 'hidden' ? null : 'textbox');
    }
    if (isEditableNodeBidi(el)) role ??= 'textbox';
    return role || 'generic';
  };

  const rowContextOf = el => {
    const row = typeof el.closest === 'function'
      ? el.closest('[data-row-key],[data-row-id],[data-index],[data-item-index],[data-virtuoso-index],[data-testid*="row"],[role="row"],tr,[role="listitem"],li,[role="treeitem"],article')
      : null;
    const box = row || el;
    const rowKey = box.getAttribute?.('data-row-key') || box.getAttribute?.('data-row-id') || box.getAttribute?.('data-id') || box.getAttribute?.('data-key') || box.getAttribute?.('data-index') || box.getAttribute?.('data-item-index') || box.getAttribute?.('data-virtuoso-index') || null;
    const rowText = sanitizeInvisibleTextBidi(collectVisibleTextBidi(box, null, hasLayout, false)).text.replace(/\s+/g, ' ').trim();
    return { rowKey, rowText, box };
  };

  // W7-DOM-01: Intersect element bounds with viewport, explicit/detected container, and scrollable/clipping ancestors,
  // then reject targets completely covered by position:sticky / position:fixed headers or footers.
  const effectiveClipFor = el => {
    let box = { ...clipBox };
    let anc = nextAncestorBidi(el);
    let steps = 0;
    while (anc && anc.nodeType === 1 && steps < 24) {
      steps++;
      if (anc === root) break;
      let cs = null;
      if (typeof getComputedStyle === 'function') {
        try { cs = getComputedStyle(anc); } catch { cs = null; }
      }
      const ov = String(cs?.overflow || '') + ' ' + String(cs?.overflowX || '') + ' ' + String(cs?.overflowY || '');
      if (/(?:hidden|auto|scroll|clip|overlay)/i.test(ov) && typeof anc.getBoundingClientRect === 'function') {
        const ar = anc.getBoundingClientRect();
        if (ar && ar.width > 0 && ar.height > 0) {
          box = {
            left: Math.max(box.left, ar.left),
            top: Math.max(box.top, ar.top),
            right: Math.min(box.right, ar.right),
            bottom: Math.min(box.bottom, ar.bottom),
          };
        }
      }
      anc = nextAncestorBidi(anc);
    }
    return box;
  };

  let stickyOccludedMatch = false;
  const isInClipAndNotStickyOccluded = el => {
    if (typeof el.getBoundingClientRect !== 'function') return true;
    const r = el.getBoundingClientRect();
    if (!r || r.width < 1 || r.height < 1) return false;
    const effClip = effectiveClipFor(el);
    if (!(r.bottom > effClip.top && r.top < effClip.bottom && r.right > effClip.left && r.left < effClip.right)) {
      return false;
    }
    if (!hasLayout) return true;
    const elRoot = typeof el.getRootNode === 'function' ? el.getRootNode() : (typeof document !== 'undefined' ? document : null);
    if (typeof elRoot?.elementFromPoint !== 'function') return true;
    const probe = probeElementHitBidi(el, effClip);
    if (!probe.occluded) return true;
    // Allow ancestor wrapper elements whose hit hits a child (already handled by el.contains), or if hit is an ancestor of el.
    if (probe.coveringEl && typeof probe.coveringEl.contains === 'function' && probe.coveringEl.contains(el)) return true;
    // If covered by a sticky/fixed header or footer bar, treat as NOT genuinely visible yet so scroll_until adjusts past it.
    if (probe.stickyEl) {
      if (scrollElementClearOfStickyBidi(el, probe.stickyEl, r)) {
        const retryProbe = probeElementHitBidi(el, effectiveClipFor(el));
        if (!retryProbe.occluded) return true;
      }
      stickyOccludedMatch = true;
      return false;
    }
    return true;
  };

  const textMatches = candidate => {
    if (!wantText) return true;
    const clean = sanitizeInvisibleTextBidi(candidate).text.replace(/\s+/g, ' ').trim();
    if (!clean) return false;
    return exact ? clean === wantText : clean.toLowerCase().includes(wantTextLower);
  };

  const stack = [root];
  let visited = 0;
  let bestMatch = null;
  while (stack.length && visited < 4000) {
    const el = stack.shift();
    if (!el || el.nodeType !== 1) continue;
    visited++;
    if (el !== root) {
      let cs = null;
      if (typeof getComputedStyle === 'function') {
        try { cs = getComputedStyle(el); } catch { cs = null; }
      }
      if (isSubtreeHiddenBidi(el, cs, hasLayout)) continue;
      if (!isElementVisuallyHiddenBidi(el, hasLayout) && isInClipAndNotStickyOccluded(el)) {
        const role = roleOf(el);
        const roleOk = !wantRole || role === wantRole;
        if (roleOk) {
          const rowCtx = (wantRowKey || wantRowText) ? rowContextOf(el) : null;
          const rowKeyOk = !wantRowKey || rowCtx?.rowKey === wantRowKey;
          const rowTextOk = !wantRowText || Boolean(rowCtx?.rowText.toLowerCase().includes(wantRowText));
          if (rowKeyOk && rowTextOk) {
            const label = [
              el.getAttribute?.('aria-label'),
              readElementLabelTextBidi(el),
              el.getAttribute?.('placeholder'),
              collectVisibleTextBidi(el, null, hasLayout, false),
            ].filter(Boolean).join(' ');
            const hasDirectLeafText = !(el.children && el.children.length > 0);
            if (!wantText || textMatches(label)) {
              const rowId = rowCtx?.rowKey ?? rowContextOf(el).rowKey ?? null;
              // Prefer more specific leaf/interactive matches over outer wrapper containers.
              const score = (wantRole ? 4 : 0) + (hasDirectLeafText ? 2 : 0) + (/^(A|BUTTON|INPUT|TEXTAREA|SELECT|LI|TR|TD|P|H[1-6]|SPAN)$/.test(el.tagName) ? 1 : 0);
              if (!bestMatch || score > bestMatch.score) {
                bestMatch = { node: el, rowId, score };
                if (score >= 5) break;
              }
            }
          }
        }
      }
    }
    if (el.shadowRoot && el.shadowRoot.children) {
      for (let i = 0; i < el.shadowRoot.children.length; i++) stack.push(el.shadowRoot.children[i]);
    }
    const kids = el.children || [];
    for (let i = 0; i < kids.length; i++) stack.push(kids[i]);
  }
  const hasBusyIndicator = Boolean(
    typeof document !== 'undefined' &&
    typeof document.querySelector === 'function' &&
    document.querySelector('[aria-busy="true"], [role="progressbar"], .ant-spin-spinning, .el-loading-mask')
  );
  if (!bestMatch) return { matched: false, node: null, rowId: null, stickyOccluded: stickyOccludedMatch, loading: hasBusyIndicator };
  return { matched: true, node: bestMatch.node, rowId: bestMatch.rowId, stickyOccluded: false, loading: hasBusyIndicator };
}

export function domSettleQuiet(options = {}) {
  const quietMs = Math.max(15, Math.min(250, Math.trunc(Number(options?.quietMs) || 60)));
  const maxMs = Math.max(quietMs, Math.min(600, Math.trunc(Number(options?.maxMs) || 260)));
  const fastConverge = options?.fastConverge === true;
  if (typeof MutationObserver !== 'function' || typeof document === 'undefined' || !document) {
    return Promise.resolve({ reason: 'no_observer', transientNotices: [] });
  }
  return new Promise(resolve => {
    const SEMANTIC_ATTRS = [
      'disabled', 'aria-disabled', 'hidden', 'open',
      'checked', 'aria-checked', 'selected', 'aria-selected',
      'expanded', 'aria-expanded', 'aria-busy', 'aria-invalid',
      'aria-live', 'role', 'value', 'href', 'src',
    ];
    const NOTICE_SEL = '[role="alert"],[role="status"],[role="log"],[aria-live="polite"],[aria-live="assertive"],.ant-message-notice,.ant-notification-notice,.el-message,.el-notification,.MuiSnackbar-root,[data-sonner-toast]';
    const transientNotices = [];
    const seenNotices = new Set();
    const recordNotice = node => {
      if (transientNotices.length >= 5 || !node || node.nodeType !== 1) return;
      const target = typeof node.matches === 'function' && node.matches(NOTICE_SEL)
        ? node
        : (typeof node.closest === 'function' ? node.closest(NOTICE_SEL) : null);
      if (!target) return;
      const text = sanitizeInvisibleTextBidi(target.innerText ?? target.textContent ?? '').text.replace(/\s+/g, ' ').trim().slice(0, 160);
      if (!text || seenNotices.has(text)) return;
      if (/(?:password|passwd|otp|cvv|secret|api[-_ ]?key|密码|验证码|口令)/i.test(text)) return;
      seenNotices.add(text);
      transientNotices.push({ role: String(target.getAttribute?.('role') || 'status'), text });
    };

    let quietTimer = null;
    let maxTimer = null;
    let fastTimer = null;
    let settled = false;
    let sawMutation = false;
    const noiseTicks = [];

    const finish = reason => {
      if (settled) return;
      settled = true;
      try { observer.disconnect(); } catch { }
      clearTimeout(quietTimer);
      clearTimeout(maxTimer);
      clearTimeout(fastTimer);
      resolve({ reason, transientNotices });
    };
    const scheduleQuiet = () => {
      clearTimeout(quietTimer);
      quietTimer = setTimeout(() => finish('quiet'), quietMs);
    };
    const observer = new MutationObserver(records => {
      if (settled) return;
      const now = Date.now();
      let sawSemantic = false;
      for (let i = 0; i < records.length; i++) {
        const rec = records[i];
        if (rec.type === 'childList') {
          const added = rec.addedNodes || [];
          for (let j = 0; j < added.length; j++) {
            const n = added[j];
            if (n && n.nodeType === 1) {
              recordNotice(n);
              if (n.shadowRoot) {
                try { observer.observe(n.shadowRoot, { subtree: true, childList: true, attributes: true, attributeFilter: SEMANTIC_ATTRS, characterData: true }); } catch { }
              }
            }
          }
          sawSemantic = true;
        } else if (rec.type === 'attributes') {
          if (rec.target && rec.target.nodeType === 1) recordNotice(rec.target);
          sawSemantic = true;
        } else if (rec.type === 'characterData') {
          if (rec.target?.parentElement) recordNotice(rec.target.parentElement);
          noiseTicks.push(now);
          while (noiseTicks.length && noiseTicks[0] < now - 150) noiseTicks.shift();
          if (noiseTicks.length >= 6) {
            finish('noise_bypassed');
            return;
          }
          sawSemantic = true;
        }
      }
      if (sawSemantic) {
        sawMutation = true;
        clearTimeout(fastTimer);
        scheduleQuiet();
      }
    });
    try {
      observer.observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: SEMANTIC_ATTRS, characterData: true });
      const active = document.activeElement;
      if (active?.shadowRoot) {
        observer.observe(active.shadowRoot, { subtree: true, childList: true, attributes: true, attributeFilter: SEMANTIC_ATTRS, characterData: true });
      }
    } catch {
      finish('observe_failed');
      return;
    }
    maxTimer = setTimeout(() => finish('max_timeout'), maxMs);
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : fn => setTimeout(fn, 16);
    if (fastConverge) {
      fastTimer = setTimeout(() => { if (!settled && !sawMutation) finish('fast_quiet'); }, Math.min(quietMs, 42));
      raf(() => {
        if (settled || sawMutation) return;
        raf(() => {
          if (!settled && !sawMutation) finish('fast_quiet');
        });
      });
    } else {
      raf(() => { if (!settled && !quietTimer) scheduleQuiet(); });
    }
  });
}

export function domElementAtPoint(x, y, options = {}) {
  const px = Number(x);
  const py = Number(y);
  if (!Number.isFinite(px) || !Number.isFinite(py)) {
    throw new Error('INVALID_ARGUMENTS: x and y must be finite numbers');
  }
  const doc = typeof document !== 'undefined' ? document : null;
  if (!doc || typeof doc.elementFromPoint !== 'function') {
    return { found: false, point: { x: px, y: py } };
  }
  let curDoc = doc;
  let curX = px;
  let curY = py;
  let hit = null;
  let crossOriginFrame = false;
  let frameDepth = 0;
  let frameUrl = '';
  const frameIndexPath = [];
  for (let frameHop = 0; frameHop < 8; frameHop++) {
    try { hit = curDoc.elementFromPoint(curX, curY); } catch { hit = null; }
    if (!hit) break;
    for (let sHop = 0; sHop < 16 && hit?.shadowRoot && typeof hit.shadowRoot.elementFromPoint === 'function'; sHop++) {
      let inner = null;
      try { inner = hit.shadowRoot.elementFromPoint(curX, curY); } catch { inner = null; }
      if (!inner || inner === hit) break;
      hit = inner;
    }
    const hTag = String(hit.tagName || '').toUpperCase();
    if (hTag === 'IFRAME' || hTag === 'FRAME') {
      let fDoc = null;
      try { fDoc = hit.contentDocument || hit.contentWindow?.document || null; } catch { fDoc = null; }
      if (!fDoc || typeof fDoc.elementFromPoint !== 'function') {
        crossOriginFrame = true;
        break;
      }
      const fr = typeof hit.getBoundingClientRect === 'function' ? hit.getBoundingClientRect() : null;
      if (!fr) break;
      let frameIdx = -1;
      try {
        if (typeof curDoc.querySelectorAll === 'function') {
          const allFrames = Array.from(curDoc.querySelectorAll('iframe, frame'));
          frameIdx = allFrames.indexOf(hit);
        }
      } catch { }
      frameIndexPath.push(frameIdx);
      frameDepth += 1;
      try {
        frameUrl = String(fDoc.URL || fDoc.location?.href || hit.contentWindow?.location?.href || hit.src || hit.getAttribute?.('src') || '').trim();
      } catch {
        frameUrl = String(hit.src || hit.getAttribute?.('src') || '').trim();
      }
      curDoc = fDoc;
      curX -= fr.left;
      curY -= fr.top;
      continue;
    }
    break;
  }
  if (!hit || hit.nodeType !== 1) {
    return { found: false, point: { x: px, y: py } };
  }
  const rawHit = hit;
  let rawSens;
  try { rawSens = inspectElementSensitivityBidi(rawHit); } catch { rawSens = { verified: false, sensitive: true }; }
  const rawIsSensitive = Boolean(!rawSens || rawSens.verified !== true || rawSens.sensitive === true);
  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch',
    'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'slider', 'spinbutton', 'treeitem',
  ]);
  const isMeaningful = node => {
    if (!node || node.nodeType !== 1) return false;
    const t = String(node.tagName || '').toUpperCase();
    if (t === 'A' || t === 'BUTTON' || t === 'INPUT' || t === 'SELECT' || t === 'TEXTAREA' || t === 'SUMMARY' || t === 'OPTION') return true;
    if (t === 'LABEL' && node.control) return true;
    const role = String(node.getAttribute?.('role') ?? '').trim().toLowerCase();
    if (INTERACTIVE_ROLES.has(role)) return true;
    if (isEditableNodeBidi(node) || isCustomComboboxBidi(node)) return true;
    if (node.hasAttribute?.('onclick') || typeof node.onclick === 'function' || node.hasAttribute?.('ondblclick') || typeof node.ondblclick === 'function') return true;
    return false;
  };
  let target = rawHit;
  let climbedAncestors = 0;
  if (!rawIsSensitive && !isMeaningful(rawHit)) {
    let anc = nextAncestorBidi(rawHit);
    for (let hop = 1; anc && hop <= 6; hop++) {
      const aTag = String(anc.tagName || '').toUpperCase();
      if (aTag === 'BODY' || aTag === 'HTML') break;
      if (isMeaningful(anc)) {
        target = anc;
        climbedAncestors = hop;
        break;
      }
      anc = nextAncestorBidi(anc);
    }
  }
  if (target.tagName === 'LABEL' && target.control && target.control.isConnected !== false) {
    target = target.control;
  }
  const info = inspectDomElementInfoBidi(target, options);
  if (rawHit !== target && info.cursorKind === 'auto') {
    const rawCursor = extractCursorKindBidi(rawHit);
    if (rawCursor && rawCursor !== 'auto' && rawCursor !== 'inherit') {
      info.cursorKind = rawCursor;
    }
  }
  if (rawIsSensitive && info.sensitive !== true) {
    info.sensitive = true;
    info.text = undefined;
    info.value = '[redacted]';
    delete info.structuredExcerpt;
  }
  return {
    found: true,
    node: target,
    point: { x: px, y: py },
    hitTag: String(rawHit.tagName || '').toLowerCase(),
    climbedAncestors,
    ...(crossOriginFrame ? { crossOriginFrame: true } : {}),
    ...(frameDepth > 0 ? {
      inSubframe: true,
      frameDepth,
      ...(frameUrl ? { frameUrl } : {}),
      ...(frameIndexPath.length ? { frameIndexPath } : {}),
    } : {}),
    ...info,
  };
}

export function domExtractStructuredExcerpt() {
  return extractStructuredExcerptBidi(null);
}
