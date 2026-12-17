// Static local content-script engine for Computer Use Win Browser Connector (Firefox 0.2.0).
// Injected on demand into isolated content-script world via browser.scripting.executeScript.
// Strictly AMO-compliant: zero eval, zero new Function, zero innerHTML, zero remote code.
(() => {
  if (globalThis.__cuwinFxAgentInstalled) return;
  globalThis.__cuwinFxAgentInstalled = true;

  const api = typeof globalThis.browser !== 'undefined' ? globalThis.browser : globalThis.chrome;
  if (!api?.runtime?.onMessage) return;

  const MAX_REFS = 2000;
  const MAX_SHADOW_DEPTH = 6;
  const STATUS_ATTR = 'data-dsh-browser-status';
  const SECRET_RE = /(?:bearer\s+[a-z0-9._-]{8,}|(?:sk|pk|ghp|gho|github_pat|xoxb|xoxp|AIza)[_-]?[a-z0-9_-]{8,}|(?:password|passwd|otp|verification\s*code|passcode|token|secret|api[_-]?key|验证码|密码|口令)\s*[:=：]?\s*[^\s,;，；]{4,})/gi;
  const INVISIBLE_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\uE000-\uF8FF]/g;
  const SENSITIVE_NAME_RE = /(?:^|[^a-z0-9])(?:password|passwd|pwd|passcode|otp|one[-_ ]?time|totp|2fa|mfa|verification[-_ ]?code|security[-_ ]?code|auth[-_ ]?code|sms[-_ ]?code|pin|cvv|cvc|cc[-_ ]?number|cc[-_ ]?csc|credit[-_ ]?card|card[-_ ]?number|secret|token|api[-_ ]?key|access[-_ ]?key|private[-_ ]?key|seed[-_ ]?phrase|recovery[-_ ]?phrase)(?=$|[^a-z0-9])|密码|验证码|动态码|安全码|卡号|密钥|私钥|助记词|校验码|(?:登录|登陆|支付|交易|取款|提现|动态|一次性|安全|临时|解锁|管理|主|根|邮箱|账户|账号|银行|手机|短信|双因素|二次验证|掩码|私密|秘密|访问|授权)口令/i;
  const SENSITIVE_AUTOCOMPLETE_RE = /^(?:current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year|cc-name|webauthn)$/;
  const SENSITIVE_URL_KEY_RE = /(?:^|[-_.])(?:token|access[-_]?token|id[-_]?token|refresh[-_]?token|key|apikey|api[-_]?key|sig|sign|signature|auth|authorization|oauth|session|sessid|jsessionid|phpsessid|sid|code|otp|ticket|pass|passwd|password|pwd|secret|client[-_]?secret|cookie|cookies|jwt|bearer|credential|credentials)(?:$|[-_.])|(?:token|apikey|passwd|password|secret|cookie|jwt|session|oauth|bearer)/i;
  const SENSITIVE_URL_VAL_RE = /^(?:eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)*|Bearer\s+\S+|(?:sk|pk|ghp|gho|ghu|glpat|xox[baprs])[-_][A-Za-z0-9_-]{8,})$/i;

  function redactParamList(raw) {
    if (!raw) return '';
    return raw.split('&').map((part) => {
      if (!part) return part;
      const eq = part.indexOf('=');
      if (eq < 0) return SENSITIVE_URL_VAL_RE.test(part) ? '[redacted]' : part;
      const k = part.slice(0, eq);
      const v = part.slice(eq + 1);
      let dk = k;
      let dv = v;
      try { dk = decodeURIComponent(k); } catch {}
      try { dv = decodeURIComponent(v); } catch {}
      if (SENSITIVE_URL_KEY_RE.test(dk) || SENSITIVE_URL_VAL_RE.test(dv)) return `${k}=[redacted]`;
      return part;
    }).join('&');
  }

  function redactUrl(rawUrl) {
    const s = String(rawUrl ?? '');
    if (!s) return '';
    try {
      const u = new URL(s);
      if (u.username || u.password) {
        u.username = '';
        u.password = '';
      }
      const q = u.search ? '?' + redactParamList(u.search.slice(1)) : '';
      const h = u.hash && u.hash.includes('=') ? '#' + redactParamList(u.hash.slice(1)) : u.hash;
      return `${u.origin}${u.pathname}${q}${h}`;
    } catch {
      return s.replace(SECRET_RE, '[redacted]');
    }
  }

  let refGen = 0;
  let refCounter = 0;
  const refToEl = new Map();
  const elToRef = new WeakMap();

  function cleanText(raw, maxLen = 200) {
    return String(raw ?? '')
      .replace(INVISIBLE_RE, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, maxLen);
  }

  function normMatch(raw) {
    return cleanText(raw, 400).toLowerCase();
  }

  function registerElement(el) {
    const existing = elToRef.get(el);
    if (existing && refToEl.get(existing) === el) return existing;
    if (refToEl.size >= MAX_REFS) {
      const oldest = refToEl.keys().next().value;
      if (oldest !== undefined) refToEl.delete(oldest);
    }
    const id = `fx_${refGen}_${++refCounter}`;
    refToEl.set(id, el);
    elToRef.set(el, id);
    return id;
  }

  function pruneDisconnectedRefs() {
    const pruned = [];
    for (const [id, el] of [...refToEl.entries()]) {
      if (!el || !el.isConnected) {
        refToEl.delete(id);
        pruned.push(id);
      }
    }
    return pruned;
  }

  function resetRefs() {
    refGen += 1;
    refCounter = 0;
    refToEl.clear();
  }

  function lookupRef(ref) {
    if (typeof ref !== 'string' || !ref) return null;
    const el = refToEl.get(ref);
    if (!el || !el.isConnected) return null;
    return el;
  }

  function flatParent(node) {
    if (!node) return null;
    if (node.assignedSlot) return node.assignedSlot;
    if (node.parentElement) return node.parentElement;
    const pn = node.parentNode;
    if (pn && pn.nodeType === 11 && pn.host) return pn.host;
    return node.host ?? null;
  }

  function isStatusOverlay(el) {
    return Boolean(el && typeof el.closest === 'function' && el.closest(`[${STATUS_ATTR}]`));
  }

  function isDisabledDeep(el) {
    let cur = el && el.nodeType === 1 ? el : flatParent(el);
    for (let d = 0; cur && cur.nodeType === 1 && d < 32; d += 1, cur = flatParent(cur)) {
      if (
        cur.disabled === true ||
        (typeof cur.matches === 'function' && cur.matches(':disabled')) ||
        cur.getAttribute?.('aria-disabled') === 'true'
      ) {
        return true;
      }
    }
    return Boolean(typeof el?.closest === 'function' && el.closest(':disabled, [aria-disabled="true"]'));
  }

  function isVisible(el) {
    if (!el || el.nodeType !== 1 || !el.isConnected) return false;
    if (isStatusOverlay(el)) return false;
    try {
      if (el.closest?.('[inert], [aria-hidden="true"]')) return false;
      if (typeof el.checkVisibility === 'function') {
        if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
      }
      const rects = el.getClientRects();
      if (!rects || rects.length === 0) return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 0.5 && r.height <= 0.5) return false;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
      return true;
    } catch {
      return false;
    }
  }

  function collectLabelHints(el) {
    const parts = [];
    const push = (raw) => {
      const s = cleanText(raw, 160);
      if (s) parts.push(s);
    };
    push(el.getAttribute?.('name'));
    push(el.getAttribute?.('id'));
    push(el.getAttribute?.('aria-label'));
    push(el.getAttribute?.('placeholder'));
    push(el.getAttribute?.('title'));
    push(el.getAttribute?.('data-testid'));
    try {
      const labelledBy = String(el.getAttribute?.('aria-labelledby') || '').trim();
      if (labelledBy) {
        const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
        const doc = el.ownerDocument || document;
        for (const refId of labelledBy.split(/\s+/).slice(0, 4)) {
          const refEl = (root?.getElementById?.(refId)) || doc?.getElementById?.(refId);
          if (refEl) push(refEl.textContent);
        }
      }
    } catch {}
    try {
      if (el.labels && el.labels.length) {
        for (const lbl of Array.from(el.labels).slice(0, 3)) push(lbl?.textContent);
      } else {
        const wrapLabel = el.closest?.('label');
        if (wrapLabel) push(wrapLabel.textContent);
      }
    } catch {}
    return parts.join(' ');
  }

  const CHALLENGE = /captcha|turnstile|arkose|geetest|human[-_\s]*verification|i\s*am\s*not\s*a\s*robot|人机验证|滑动验证|图形验证码|安全验证|点击验证/i;
  function isCaptchaElement(el) {
    if (el.hasAttribute?.('data-sitekey')) return true;
    return ['class', 'id', 'name', 'aria-label', 'title', 'data-testid', 'src'].some(
      attr => CHALLENGE.test(el.getAttribute?.(attr) || ''));
  }

  function hasAncestorOrSelf(el, matches) {
    for (let node = el?.nodeType === 1 ? el : flatParent(el); node?.nodeType === 1; node = flatParent(node)) {
      if (matches(node)) return true;
    }
    return false;
  }

  function isReadOnly(el) {
    return Boolean(el.readOnly || el.closest?.('[aria-readonly="true" i]') ||
      hasAncestorOrSelf(el, node => node.getAttribute?.('aria-readonly')?.toLowerCase() === 'true'));
  }

  function isSensitiveField(el) {
    if (!el || el.nodeType !== 1) return false;
    if (isCaptchaElement(el)) return true;
    const tag = String(el.tagName || '').toUpperCase();
    const type = String(el.type ?? el.getAttribute?.('type') ?? '').toLowerCase();
    const autocomplete = String(el.getAttribute?.('autocomplete') ?? el.autocomplete ?? '')
      .toLowerCase().split(/\s+/).filter(Boolean);
    let textSecurity = '';
    try {
      const cs = getComputedStyle(el);
      textSecurity = String(cs?.webkitTextSecurity || cs?.getPropertyValue?.('-webkit-text-security') || '').trim().toLowerCase();
    } catch {}
    const hasTextSecurity = Boolean(textSecurity && textSecurity !== 'none');
    const role = String(el.getAttribute?.('role') ?? '').trim().toLowerCase();
    const isDesignMode = String(el.ownerDocument?.designMode ?? '').toLowerCase() === 'on';
    const ceAttr = el.getAttribute?.('contenteditable');
    const isContentEditable = el.isContentEditable === true || isDesignMode ||
      (ceAttr !== null && ceAttr !== undefined && String(ceAttr).toLowerCase() !== 'false');
    const isFormField = tag === 'INPUT' || tag === 'TEXTAREA' || isContentEditable ||
      role === 'textbox' || role === 'searchbox' || role === 'combobox' || role === 'spinbutton';
    if (type === 'password' || hasTextSecurity) return true;
    if (autocomplete.some(item => SENSITIVE_AUTOCOMPLETE_RE.test(item))) return true;
    if (!isFormField) return false;
    const meta = collectLabelHints(el);
    if (!meta) return false;
    if (SENSITIVE_NAME_RE.test(meta)) return true;
    const inputMode = String(el.getAttribute?.('inputmode') ?? '').toLowerCase();
    const maxLen = Number(el.getAttribute?.('maxlength') ?? el.maxLength ?? -1);
    if ((inputMode === 'numeric' || inputMode === 'tel' || type === 'tel' || type === 'number') &&
        maxLen > 0 && maxLen <= 8 &&
        /(?:^|[^a-z0-9])(?:code|verify|sms|2fa|mfa|auth|otp|pin)(?=$|[^a-z0-9])|校验|验证|动态码/i.test(meta)) {
      return true;
    }
    return false;
  }

  function isInsideSensitiveField(el) {
    return hasAncestorOrSelf(el, isSensitiveField);
  }

  function safeVisibleText(root, maxLen = 800, includeControls = true) {
    if (!root || root.nodeType !== 1) return '';
    if (isInsideSensitiveField(root)) return '';
    const parts = [];
    let len = 0;
    const append = raw => {
      let text = raw.replace(INVISIBLE_RE, '').replace(/\s+/g, ' ');
      if (!len || parts.at(-1).endsWith(' ')) text = text.trimStart();
      if (!text) return;
      parts.push(text);
      len += text.length;
    };
    const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'TEMPLATE']);
    const visit = (node) => {
      if (!node || len >= maxLen + 80) return;
      if (node.nodeType === 3) {
        append(String(node.nodeValue || ''));
        return;
      }
      if (node.nodeType !== 1) return;
      let block = false;
      if (node !== root) {
        if (isStatusOverlay(node)) return;
        let style;
        try { style = getComputedStyle(node); } catch { return; }
        if (style.display === 'contents') {
          if (node.closest?.('[inert], [aria-hidden="true"]') || style.visibility === 'hidden' ||
              style.visibility === 'collapse' || Number(style.opacity) === 0) return;
        } else if (!isVisible(node)) return;
        const t = String(node.tagName || '').toUpperCase();
        if (SKIP_TAGS.has(t)) return;
        if (isSensitiveField(node)) return;
        if (t === 'BR' || t === 'HR') {
          append(' ');
          return;
        }
        if (t === 'INPUT' || t === 'TEXTAREA' || t === 'SELECT') {
          if (!includeControls) return;
          const val = readSafeValue(node);
          if (val) append(' ' + val + ' ');
          return;
        }
        // Inline formatting often splits a single SKU, decimal or Chinese word.
        // Follow the same block boundaries as the text wait condition.
        block = BLOCK_DISPLAY_RE.test(style.display);
        if (block) append(' ');
      }
      for (let child = node.firstChild; child; child = child.nextSibling) {
        visit(child);
        if (len >= maxLen + 80) break;
      }
      if (block) append(' ');
    };
    visit(root);
    return cleanText(parts.join(''), maxLen);
  }

  function readSafeValue(el) {
    if (!el) return '';
    if (isInsideSensitiveField(el)) return '[redacted]';
    const tag = String(el.tagName || '').toUpperCase();
    const type = String(el.type ?? el.getAttribute?.('type') ?? '').toLowerCase();
    const role = String(el.getAttribute?.('role') ?? '').trim().toLowerCase();
    if (tag === 'SELECT') {
      return [...(el.selectedOptions || [])].map(o => cleanText(o.label || o.text, 80)).join(', ');
    }
    if (tag === 'INPUT' && (type === 'checkbox' || type === 'radio')) {
      return el.checked ? 'checked' : 'unchecked';
    }
    if (role === 'checkbox' || role === 'switch' || role === 'radio') {
      const ac = String(el.getAttribute?.('aria-checked') ?? '').trim().toLowerCase();
      if (ac === 'true') return 'checked';
      if (ac === 'mixed') return 'mixed';
      if (ac === 'false') return 'unchecked';
    }
    if (role === 'slider' || role === 'spinbutton' || role === 'progressbar') {
      const vt = el.getAttribute?.('aria-valuetext');
      if (typeof vt === 'string' && vt.trim()) return cleanText(vt, 80);
      const vn = el.getAttribute?.('aria-valuenow');
      if (typeof vn === 'string' && vn.trim()) return cleanText(vn, 80);
    }
    if (tag === 'INPUT' && type === 'file') {
      return [...(el.files || [])].map(f => f.name).join(', ');
    }
    if ('value' in el && typeof el.value === 'string') return el.value.slice(0, 300);
    // innerText of an ordinary editor can include a nested one-time-code
    // widget. Use the same descendant filtering as content extraction.
    return safeVisibleText(el, 300, false);
  }

  const TAG_ROLES = Object.freeze({
    A: 'link',
    BUTTON: 'button',
    SELECT: 'combobox',
    TEXTAREA: 'textbox',
    OPTION: 'option',
    H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading', H5: 'heading', H6: 'heading',
    UL: 'list', OL: 'list', LI: 'listitem',
    TABLE: 'table', TR: 'row', TH: 'columnheader', TD: 'cell',
    MAIN: 'main', NAV: 'navigation', P: 'text', OUTPUT: 'text', SUMMARY: 'button', ARTICLE: 'article',
    DIALOG: 'dialog',
  });

  function roleOf(el) {
    const explicit = String(el.getAttribute?.('role') || '').trim().toLowerCase();
    if (explicit) return explicit;
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'INPUT') {
      const t = String(el.type || 'text').toLowerCase();
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'submit' || t === 'button' || t === 'reset' || t === 'image') return 'button';
      if (t === 'range') return 'slider';
      if (t === 'search') return 'searchbox';
      if (t === 'number') return 'spinbutton';
      return 'textbox';
    }
    if (tag === 'A' && !el.hasAttribute('href')) return 'generic';
    return TAG_ROLES[tag] || 'generic';
  }

  function nameOf(el) {
    const aria = el.getAttribute?.('aria-label');
    if (aria && cleanText(aria)) return cleanText(aria, 160);
    const labelledBy = String(el.getAttribute?.('aria-labelledby') || '').trim();
    if (labelledBy) {
      const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
      const parts = [];
      for (const id of labelledBy.split(/\s+/).slice(0, 4)) {
        const ref = root?.getElementById?.(id) || document.getElementById(id);
        if (ref) parts.push(safeVisibleText(ref, 80, false));
      }
      if (parts.filter(Boolean).length) return cleanText(parts.join(' '), 160);
    }
    if (el.labels && el.labels.length) {
      const lbl = cleanText(Array.from(el.labels).map(l => safeVisibleText(l, 160, false)).join(' '), 160);
      if (lbl) return lbl;
    }
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'INPUT') {
      const t = String(el.type || 'text').toLowerCase();
      if (t === 'submit' || t === 'button' || t === 'reset') {
        const v = cleanText(el.value, 160);
        if (v) return v;
      }
      if (t === 'image' && el.alt) return cleanText(el.alt, 160);
      const ph = cleanText(el.getAttribute?.('placeholder') || el.getAttribute?.('title') || el.getAttribute?.('name'), 160);
      if (ph) return ph;
    }
    if (tag === 'TEXTAREA' || tag === 'SELECT') {
      const ph = cleanText(el.getAttribute?.('placeholder') || el.getAttribute?.('title') || el.getAttribute?.('name'), 160);
      if (ph) return ph;
    }
    // Never fall back to innerText/textContent for sensitive fields (e.g. contenteditable OTP or textarea API keys).
    if (isSensitiveField(el)) {
      const safeAttr = cleanText(el.getAttribute?.('placeholder') || el.getAttribute?.('title') || el.getAttribute?.('name'), 160);
      return safeAttr || '';
    }
    if (isInsideSensitiveField(el)) return '';
    const imgAlt = el.querySelector?.('img[alt]')?.getAttribute?.('alt');
    const txt = safeVisibleText(el, 160);
    if (txt) return txt;
    if (imgAlt && cleanText(imgAlt)) return cleanText(imgAlt, 160);
    const title = cleanText(el.getAttribute?.('title'), 160);
    return title || '';
  }

  function deepActiveElement() {
    let cur = document.activeElement;
    let depth = 0;
    while (cur && cur.shadowRoot && cur.shadowRoot.activeElement && depth < MAX_SHADOW_DEPTH) {
      cur = cur.shadowRoot.activeElement;
      depth += 1;
    }
    return cur && cur !== document.body && cur !== document.documentElement ? cur : null;
  }

  function isInteractive(el) {
    const tag = String(el.tagName || '').toUpperCase();
    if (['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'OPTION', 'SUMMARY', 'DETAILS'].includes(tag)) return true;
    if (tag === 'A' && el.hasAttribute('href')) return true;
    if (el.isContentEditable) return true;
    const role = roleOf(el);
    if ([
      'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'option',
      'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox',
      'menuitemradio', 'slider', 'spinbutton', 'treeitem',
    ].includes(role)) return true;
    const tabIndex = el.getAttribute?.('tabindex');
    if (tabIndex !== null && tabIndex !== '-1') return true;
    return false;
  }

  function isScrollable(el) {
    try {
      const cs = getComputedStyle(el);
      const oy = cs.overflowY;
      const ox = cs.overflowX;
      return (
        ((oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight + 8) ||
        ((ox === 'auto' || ox === 'scroll') && el.scrollWidth > el.clientWidth + 8)
      );
    } catch {
      return false;
    }
  }

  function rectObj(el) {
    const r = el.getBoundingClientRect();
    return {
      x: Math.round(r.left),
      y: Math.round(r.top),
      width: Math.round(r.width),
      height: Math.round(r.height),
    };
  }

  function describeElement(el) {
    const ref = registerElement(el);
    const role = roleOf(el);
    const name = nameOf(el);
    const tag = String(el.tagName || '').toLowerCase();
    const out = {
      ref,
      role,
      tag,
      name,
      rect: rectObj(el),
    };
    const isField = tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable ||
      ['textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch', 'slider', 'spinbutton'].includes(role);
    if (isField) {
      out.value = readSafeValue(el);
      if (isInsideSensitiveField(el)) out.sensitive = true;
    }
    if (isDisabledDeep(el)) out.disabled = true;
    if (tag === 'input' && (el.type === 'checkbox' || el.type === 'radio')) out.checked = Boolean(el.checked);
    else if (el.hasAttribute?.('aria-checked')) out.checked = el.getAttribute('aria-checked') === 'true';
    if (el.hasAttribute?.('aria-expanded')) out.expanded = el.getAttribute('aria-expanded') === 'true';
    if (el.hasAttribute?.('aria-selected')) out.selected = el.getAttribute('aria-selected') === 'true';
    if (isReadOnly(el)) out.readonly = true;
    if (el.draggable === true) out.draggable = true;
    if (isScrollable(el)) out.scrollable = true;
    if (tag === 'a' && el.href) out.href = redactUrl(el.href).slice(0, 240);
    if (tag === 'input' && el.type) out.inputType = String(el.type).toLowerCase();
    return out;
  }

  function walkElements(root, visit, depth = 0) {
    if (!root || depth > MAX_SHADOW_DEPTH) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let node = walker.nextNode();
    while (node) {
      if (!isStatusOverlay(node)) {
        const cont = visit(node);
        if (cont === false) return;
        if (node.shadowRoot) {
          walkElements(node.shadowRoot, visit, depth + 1);
        }
      }
      node = walker.nextNode();
    }
  }

  function detectPdf() {
    const ct = String(document.contentType || '').split(';')[0].trim().toLowerCase();
    const hasEmbed = Boolean(document.querySelector('embed[type="application/pdf" i], object[type="application/pdf" i]'));
    const hasViewer = Boolean(document.getElementById('viewerContainer') && document.getElementById('toolbarViewer'));
    if (ct === 'application/pdf' || hasEmbed || hasViewer) {
      return {
        detected: true,
        contentType: 'application/pdf',
        source: ct === 'application/pdf' ? 'document_content_type' : (hasViewer ? 'firefox_pdfjs' : 'pdf_embed'),
        viewer: 'native_pdf',
      };
    }
    return null;
  }

  function handleState() {
    const active = deepActiveElement();
    const pdf = detectPdf();
    return {
      url: location.href,
      origin: location.origin,
      title: cleanText(document.title, 200),
      readyState: document.readyState,
      hidden: Boolean(document.hidden),
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        devicePixelRatio: window.devicePixelRatio || 1,
        scrollX: Math.round(window.scrollX),
        scrollY: Math.round(window.scrollY),
        scrollWidth: Math.round(document.documentElement?.scrollWidth || 0),
        scrollHeight: Math.round(document.documentElement?.scrollHeight || 0),
      },
      activeElement: active && !isStatusOverlay(active) ? {
        ref: registerElement(active),
        role: roleOf(active),
        tag: String(active.tagName || '').toLowerCase(),
        name: nameOf(active),
        sensitive: isSensitiveField(active),
      } : null,
      ...(pdf ? { isPdf: true, pdfViewer: pdf } : {}),
    };
  }

  function handleOutline(params = {}) {
    const maxNodes = Math.max(10, Math.min(Number(params.maxNodes) || 400, 1200));
    const prunedRefs = params.resetRefs === true ? (resetRefs(), []) : pruneDisconnectedRefs();
    const entries = [];
    let truncated = false;
    let iframes = 0;

    walkElements(document.body || document.documentElement, (el) => {
      if (entries.length >= maxNodes) {
        truncated = true;
        return false;
      }
      const tag = String(el.tagName || '').toUpperCase();
      if (tag === 'IFRAME') {
        if (isVisible(el)) iframes += 1;
        return true;
      }
      if (!isVisible(el)) return true;
      if (isInsideSensitiveField(el) && !isSensitiveField(el)) return true;

      const interactive = isInteractive(el);
      const semanticLeaf =
        ['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'OUTPUT', 'TH', 'TD', 'LI', 'P', 'LABEL', 'LEGEND'].includes(tag) ||
        ['alert', 'status', 'dialog', 'heading', 'row', 'cell', 'columnheader'].includes(roleOf(el));

      if (!interactive && !semanticLeaf) return true;
      // Avoid duplicating container text when a semantic block mostly wraps child interactive elements.
      if (!interactive && ['P', 'LI', 'TD', 'TH', 'LABEL'].includes(tag)) {
        const directText = safeVisibleText(el, 200);
        if (!directText) return true;
        if (el.querySelector('button, a[href], input, select, textarea') && directText.length > 160) return true;
      }
      const item = describeElement(el);
      if (!interactive && !item.name && !item.value) return true;
      entries.push(item);
      return true;
    });

    const state = handleState();
    return {
      ...state,
      entries,
      count: entries.length,
      truncated,
      iframes,
      ...(prunedRefs.length ? { prunedRefs } : {}),
    };
  }

  function handleContent(params = {}) {
    const maxChars = Math.max(500, Math.min(Number(params.maxChars) || 24000, 80000));
    const root = document.querySelector('main, article, [role="main"]') || document.body || document.documentElement;
    const lines = [];
    let total = 0;
    let truncated = false;
    const pushLine = (line) => {
      const s = cleanText(line, 1200).replace(SECRET_RE, '[redacted]');
      if (!s) return true;
      if (total + s.length + 1 > maxChars) {
        const rem = Math.max(0, maxChars - total);
        if (rem > 20) lines.push(s.slice(0, rem) + '…');
        truncated = true;
        return false;
      }
      lines.push(s);
      total += s.length + 1;
      return true;
    };

    const heading = cleanText(document.title, 200);
    if (heading) pushLine(`# ${heading}`);

    let sawSensitive = false;
    const renderedCells = new WeakSet();
    walkElements(root, (el) => {
      if (truncated) return false;
      if (!isVisible(el)) return true;
      if (isSensitiveField(el) || isInsideSensitiveField(el)) {
        sawSensitive = true;
        return true;
      }
      const tag = String(el.tagName || '').toUpperCase();
      if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'TEMPLATE'].includes(tag)) return true;
      // A paragraph within a table cell was already emitted with its row.
      if (['P', 'LI', 'BLOCKQUOTE', 'PRE', 'FIGCAPTION', 'OUTPUT', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6'].includes(tag) &&
          renderedCells.has(el.closest('th,td')) && !el.isContentEditable) return true;
      if (el.isContentEditable) {
        if (el.parentElement?.isContentEditable) return true;
        const nm = nameOf(el);
        const val = readSafeValue(el);
        if (nm || val) return pushLine(`[textbox${nm ? ' ' + nm : ''}]: ${val}`);
        return true;
      }
      if (/^H[1-6]$/.test(tag)) {
        const level = Number(tag[1]);
        const t = safeVisibleText(el, 300);
        if (t) return pushLine(`${'#'.repeat(Math.min(level + 1, 6))} ${t}`);
      } else if (tag === 'TR') {
        const cells = [...el.querySelectorAll(':scope > th, :scope > td')].filter(isVisible);
        const values = cells.map(cell => {
          const value = safeVisibleText(cell, 161);
          if (value.length <= 160) renderedCells.add(cell);
          return value.slice(0, 160).replace(/(\\*)\|/g, (_, slashes) => slashes + slashes + '\\|');
        });
        if (values.some(Boolean)) {
          return pushLine(`| ${values.join(' | ')} |`);
        }
      } else if (tag === 'LI') {
        if (el.querySelector('ul, ol')) return true;
        const t = safeVisibleText(el, 400);
        if (t) return pushLine(`- ${t}`);
      } else if (tag === 'P' || tag === 'PRE' || tag === 'BLOCKQUOTE' || tag === 'OUTPUT' || tag === 'FIGCAPTION') {
        const t = safeVisibleText(el, 800);
        if (t) return pushLine(t);
      } else if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
        const nm = nameOf(el);
        const val = readSafeValue(el);
        if (nm || val) return pushLine(`[${roleOf(el)}${nm ? ' ' + nm : ''}]: ${val}`);
      }
      return true;
    });

    if (lines.length <= 1 && root && !sawSensitive) {
      const fallback = safeVisibleText(root, maxChars).replace(SECRET_RE, '[redacted]');
      if (fallback && !root.querySelector?.('input[type="password"], [autocomplete*="password"], [autocomplete="one-time-code"]')) {
        pushLine(fallback);
      }
    }

    const state = handleState();
    return {
      ...state,
      markdown: lines.join('\n'),
      truncated,
    };
  }

  function rowContainerText(el) {
    const row = el.closest?.('tr, [role="row"], li, [role="listitem"], [role="option"], [role="treeitem"], article');
    if (!row) return '';
    return safeVisibleText(row, 400).replace(SECRET_RE, '[redacted]');
  }

  function isCovered(el) {
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    if (cx < 0 || cy < 0 || cx > window.innerWidth || cy > window.innerHeight) return false;
    const hit = document.elementFromPoint(cx, cy);
    if (!hit) return false;
    if (el === hit || el.contains(hit) || hit.contains(el)) return false;
    if (isStatusOverlay(hit)) return false;
    return true;
  }

  function handleFind(params = {}) {
    const query = normMatch(params.text ?? params.query ?? '');
    const roleFilter = String(params.role || '').trim().toLowerCase();
    const rowFilter = normMatch(params.rowText ?? '');
    const valueFilter = params.value !== undefined && params.value !== null ? normMatch(params.value) : '';
    const exactOnly = params.exact === true;
    const matchMode = params.match === 'last' ? 'last' : (params.match === 'all' ? 'all' : 'first');
    const nth = Number.isInteger(params.nth) && params.nth >= 1 ? params.nth : null;
    const limit = Math.max(1, Math.min(Number(params.limit) || 50, 500));
    const skipCoveredDuplicates = params.skipCoveredDuplicates !== false;
    const wantChecked = typeof params.checked === 'boolean' ? params.checked : null;
    const wantDisabled = typeof params.disabled === 'boolean' ? params.disabled : null;
    const wantExpanded = typeof params.expanded === 'boolean' ? params.expanded : null;
    const wantSelected = typeof params.selected === 'boolean' ? params.selected : null;

    const candidates = [];
    walkElements(document.body || document.documentElement, (el) => {
      if (!isVisible(el)) return true;
      if (isInsideSensitiveField(el) && !isSensitiveField(el)) return true;
      const role = roleOf(el);
      if (roleFilter && role !== roleFilter) return true;
      const name = nameOf(el);
      const val = (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable) ? readSafeValue(el) : '';
      const normName = normMatch(name);
      const normVal = normMatch(val);
      const haystack = normMatch(`${name} ${val}`);
      if (query) {
        if (exactOnly) {
          if (normName !== query && normVal !== query) return true;
        } else if (!haystack.includes(query)) {
          return true;
        }
      }
      if (valueFilter) {
        if (exactOnly ? normVal !== valueFilter : !normVal.includes(valueFilter)) return true;
      }
      if (rowFilter) {
        const rt = normMatch(rowContainerText(el));
        if (!rt || !rt.includes(rowFilter)) return true;
      }
      if (wantDisabled !== null && isDisabledDeep(el) !== wantDisabled) return true;
      if (wantChecked !== null) {
        const tag = String(el.tagName || '').toUpperCase();
        const isChk = (tag === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio'))
          ? Boolean(el.checked)
          : (el.hasAttribute?.('aria-checked') ? el.getAttribute('aria-checked') === 'true' : null);
        if (isChk !== wantChecked) return true;
      }
      if (wantExpanded !== null) {
        const isExp = el.hasAttribute?.('aria-expanded') ? el.getAttribute('aria-expanded') === 'true' : null;
        if (isExp !== wantExpanded) return true;
      }
      if (wantSelected !== null) {
        const isSel = el.hasAttribute?.('aria-selected') ? el.getAttribute('aria-selected') === 'true' : null;
        if (isSel !== wantSelected) return true;
      }
      if (!query && !roleFilter && !rowFilter && !valueFilter && wantChecked === null && wantDisabled === null && wantExpanded === null && wantSelected === null && !isInteractive(el)) return true;
      const exact = Boolean(query && (normName === query || normVal === query));
      candidates.push({ el, exact, covered: isCovered(el), interactive: isInteractive(el) });
      return true;
    });

    // Prefer exact matches when present, and prefer interactive over static wrapper duplicates.
    let pool = candidates;
    const exactInteractive = pool.filter(c => c.exact && c.interactive);
    const exactAny = pool.filter(c => c.exact);
    if (exactInteractive.length) pool = exactInteractive;
    else if (exactAny.length) pool = exactAny;
    else {
      const inter = pool.filter(c => c.interactive);
      if (inter.length) pool = inter;
    }

    if (skipCoveredDuplicates && pool.length > 1) {
      const uncovered = pool.filter(c => !c.covered);
      if (uncovered.length > 0) pool = uncovered;
    }

    let selected = pool;
    if (nth !== null) {
      selected = pool[nth - 1] ? [pool[nth - 1]] : [];
    } else if (matchMode === 'last') {
      selected = pool.length ? [pool[pool.length - 1]] : [];
    } else if (matchMode === 'first' && params.single === true) {
      selected = pool.length ? [pool[0]] : [];
    }

    return {
      totalMatches: pool.length,
      matches: selected.slice(0, limit).map(c => ({
        ...describeElement(c.el),
        exact: c.exact,
        covered: c.covered,
        ...(rowFilter ? { rowText: rowContainerText(c.el).slice(0, 200) } : {}),
      })),
    };
  }

  function resolveTargetElement(params = {}) {
    if (params.ref) {
      const el = lookupRef(params.ref);
      if (!el) throw Object.assign(new Error('STALE_REF: target element is no longer in the DOM; run snapshot/find again.'), { code: 'STALE_REF' });
      return el;
    }
    if (params.target && typeof params.target === 'object') {
      const found = handleFind({ ...params.target, single: false, limit: 10 });
      if (!found.matches.length) {
        throw Object.assign(new Error('NO_TARGET: no matching visible element found.'), { code: 'NO_TARGET' });
      }
      if (params.target.strictUnique && found.totalMatches > 1 && !params.target.nth && params.target.match !== 'last') {
        throw Object.assign(new Error(`AMBIGUOUS_TARGET: matched ${found.totalMatches} elements.`), { code: 'AMBIGUOUS_TARGET' });
      }
      const chosen = params.target.match === 'last' ? found.matches[found.matches.length - 1] : found.matches[0];
      return lookupRef(chosen.ref);
    }
    if (Number.isFinite(params.x) && Number.isFinite(params.y)) {
      const hit = document.elementFromPoint(params.x, params.y);
      if (!hit || isStatusOverlay(hit)) {
        throw Object.assign(new Error(`NO_TARGET: no element at (${params.x}, ${params.y}).`), { code: 'NO_TARGET' });
      }
      return hit;
    }
    throw Object.assign(new Error('BAD_TARGET: provide ref, target, or (x, y).'), { code: 'BAD_TARGET' });
  }

  function ensureClickable(el) {
    if (isDisabledDeep(el)) {
      throw Object.assign(new Error('DISABLED: target element is disabled.'), { code: 'DISABLED' });
    }
    try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
    const r = el.getBoundingClientRect();
    if (r.width <= 0 && r.height <= 0) {
      throw Object.assign(new Error('NOT_VISIBLE: target element has zero bounding rect.'), { code: 'NOT_VISIBLE' });
    }
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const hit = document.elementFromPoint(cx, cy);
    if (hit && hit !== el && !el.contains(hit) && !hit.contains(el) && !isStatusOverlay(hit)) {
      throw Object.assign(new Error(`COVERED: target is covered by <${String(hit.tagName || '').toLowerCase()}>.`), { code: 'COVERED' });
    }
    return { x: Math.round(cx), y: Math.round(cy), rect: rectObj(el) };
  }

  function dispatchPointerAndMouse(el, x, y, { button = 0, clickCount = 1 } = {}) {
    const common = {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: x,
      clientY: y,
      button,
      buttons: button === 0 ? 1 : (button === 2 ? 2 : 4),
      detail: clickCount,
      view: window,
    };
    try { el.dispatchEvent(new PointerEvent('pointerover', { ...common, pointerId: 1, pointerType: 'mouse' })); } catch {}
    try { el.dispatchEvent(new MouseEvent('mouseover', common)); } catch {}
    try { el.dispatchEvent(new PointerEvent('pointerdown', { ...common, pointerId: 1, pointerType: 'mouse' })); } catch {}
    try { el.dispatchEvent(new MouseEvent('mousedown', common)); } catch {}
    try { el.focus?.({ preventScroll: true }); } catch {}
    try { el.dispatchEvent(new PointerEvent('pointerup', { ...common, buttons: 0, pointerId: 1, pointerType: 'mouse' })); } catch {}
    try { el.dispatchEvent(new MouseEvent('mouseup', { ...common, buttons: 0 })); } catch {}
  }

  function handleClick(params = {}, isDouble = false) {
    const el = resolveTargetElement(params);
    const { x, y, rect } = ensureClickable(el);
    const button = params.button === 'right' ? 2 : (params.button === 'middle' ? 1 : 0);
    dispatchPointerAndMouse(el, x, y, { button, clickCount: 1 });
    if (button === 2) {
      el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2, view: window }));
    } else if (button === 0) {
      if (typeof el.click === 'function') el.click();
      else el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, detail: 1, view: window }));
      if (isDouble) {
        dispatchPointerAndMouse(el, x, y, { button: 0, clickCount: 2 });
        el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, detail: 2, view: window }));
      }
    }
    return {
      ok: true,
      trustedClick: false,
      x,
      y,
      rect,
      element: describeElement(el),
    };
  }

  function handleMove(params = {}) {
    const el = resolveTargetElement(params);
    try { el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' }); } catch {}
    const r = el.getBoundingClientRect();
    const x = Number.isFinite(params.x) ? params.x : Math.round(r.left + r.width / 2);
    const y = Number.isFinite(params.y) ? params.y : Math.round(r.top + r.height / 2);
    const common = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, view: window };
    try { el.dispatchEvent(new PointerEvent('pointerenter', { ...common, bubbles: false, pointerId: 1, pointerType: 'mouse' })); } catch {}
    try { el.dispatchEvent(new PointerEvent('pointermove', { ...common, pointerId: 1, pointerType: 'mouse' })); } catch {}
    try { el.dispatchEvent(new MouseEvent('mouseenter', { ...common, bubbles: false })); } catch {}
    try { el.dispatchEvent(new MouseEvent('mouseover', common)); } catch {}
    try { el.dispatchEvent(new MouseEvent('mousemove', common)); } catch {}
    return { ok: true, x, y, element: describeElement(el) };
  }

  function handleFocus(params = {}) {
    const el = resolveTargetElement(params);
    if (isDisabledDeep(el)) {
      throw Object.assign(new Error('DISABLED: target element is disabled.'), { code: 'DISABLED' });
    }
    try { el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' }); } catch {}
    el.focus?.({ preventScroll: true });
    return { ok: true, focused: deepActiveElement() === el, element: describeElement(el) };
  }

  function setNativeValue(el, nextVal) {
    const tag = String(el.tagName || '').toUpperCase();
    const proto = tag === 'TEXTAREA'
      ? HTMLTextAreaElement.prototype
      : tag === 'SELECT'
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && typeof desc.set === 'function') desc.set.call(el, nextVal);
    else el.value = nextVal;
  }

  function valueRejected() {
    throw Object.assign(new Error('BROWSER_VALUE_REJECTED: the field did not retain the requested value. Check the page before retrying.'), { code: 'BROWSER_VALUE_REJECTED' });
  }

  // Let Firefox normalize dates and numbers on a detached input first. Invalid
  // values would otherwise silently clear the user's current value.
  function selectionOf(el) {
    return [el.selectionStart, el.selectionEnd, el.selectionDirection];
  }

  function sameSelection(el, [start, end, direction]) {
    return el.selectionStart === start && el.selectionEnd === end && el.selectionDirection === direction;
  }

  function writeInput(el, text, inputType, data, caret) {
    const type = el.type;
    if (!el.isConnected || isDisabledDeep(el) || isReadOnly(el) ||
        isInsideSensitiveField(el)) valueRejected();
    if (['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'hidden', 'file'].includes(type)) {
      throw Object.assign(new Error('NOT_EDITABLE: this control does not accept text.'), { code: 'NOT_EDITABLE' });
    }
    let expected = text;
    if (el.tagName === 'TEXTAREA') {
      expected = text.replace(/\r\n?/g, '\n');
    } else {
      const probe = document.createElement('input');
      probe.type = type;
      for (const attr of ['min', 'max', 'step', 'multiple']) {
        if (el.hasAttribute(attr)) probe.setAttribute(attr, el.getAttribute(attr));
      }
      probe.value = text;
      expected = probe.value;
      if (text && !expected) valueRejected();
      if (type === 'color' && expected !== text.toLowerCase()) valueRejected();
      if (type === 'range' && (!text.trim() || Number(text) !== Number(expected))) valueRejected();
    }
    const verify = () => {
      if (!el.isConnected || el.type !== type || el.value !== expected) valueRejected();
    };
    const original = el.value;
    const initialSelection = selectionOf(el);
    const limited = () => el.maxLength >= 0 && expected.length > el.maxLength &&
      (el.tagName === 'TEXTAREA' || ['text', 'search', 'url', 'tel', 'email'].includes(type));
    if (limited()) valueRejected();
    const before = new InputEvent('beforeinput', { bubbles: true, composed: true, cancelable: true, inputType, data });
    if (!el.dispatchEvent(before) || !el.isConnected || el.type !== type || el.value !== original ||
        !sameSelection(el, initialSelection) || isReadOnly(el) || isDisabledDeep(el) ||
        isInsideSensitiveField(el) || limited()) valueRejected();
    setNativeValue(el, text);
    verify();
    if (caret !== undefined) {
      try { el.setSelectionRange(caret, caret); } catch {}
    }
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType, data }));
    verify();
    el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    verify();
  }

  // Follow the native select contract in extension/page-operations.js. Resolve the
  // entire selection before changing it, including when values and labels collide.
  function setSelectValue(el, text, matchBy = 'auto') {
    const fail = (code, message) => { throw Object.assign(new Error(code + ': ' + message), { code }); };
    if (!['auto', 'label', 'value'].includes(matchBy)) fail('INVALID_ARGUMENTS', 'Unknown option match mode.');
    const names = el.multiple ? text.split(/\r?\n|\|/).map(n => n.trim()).filter(Boolean) : [text];
    if (!names.length && text !== '') fail('BROWSER_OPTION_NOT_FOUND', 'No option specified.');
    const label = option => (option.label || option.text || '').trim();
    const options = Array.from(el.options);
    const selected = new Map();
    for (const name of new Set(names)) {
      const folded = name.toLowerCase();
      const hits = options.filter(o =>
        (matchBy !== 'label' && o.value === name) ||
        (matchBy !== 'value' && label(o).toLowerCase() === folded));
      if (hits.length > 1) fail('BROWSER_OPTION_AMBIGUOUS', 'Choose a unique option using matchBy label or value.');
      if (!hits.length) fail('BROWSER_OPTION_NOT_FOUND', 'No exact option match.');
      const option = hits[0];
      if (isDisabledDeep(option)) fail('BROWSER_OPTION_DISABLED', 'The option or its group is disabled.');
      selected.set(option, { value: option.value, label: label(option) });
    }
    el.focus?.({ preventScroll: true });
    // A focus handler can replace or reorder the options.
    if (!el.isConnected || el.options.length !== options.length ||
        options.some((o, i) => el.options[i] !== o)) valueRejected();
    const verifyTargets = () => {
      for (const [o, before] of selected) {
        if (isDisabledDeep(o) || before.value !== o.value || before.label !== label(o)) valueRejected();
      }
    };
    verifyTargets();
    if (el.multiple) {
      for (const option of options) option.selected = selected.has(option);
    } else {
      el.selectedIndex = selected.keys().next().value.index;
    }
    const verify = () => {
      if (!el.isConnected || el.selectedOptions.length !== selected.size ||
          Array.from(el.selectedOptions).some(o => !selected.has(o))) valueRejected();
      verifyTargets();
    };
    for (const type of ['input', 'change']) {
      verify();
      el.dispatchEvent(new Event(type, { bubbles: true, composed: true }));
    }
    verify();
  }

  // Edit only an in-editor selection. Focusing a fresh editor commonly puts
  // the caret at its start, but the unselected type_text default is append.
  function writeEditor(el, text, replace, inputType) {
    const doc = el.ownerDocument;
    const selection = doc.getSelection();
    const inside = range => el.contains(range.startContainer) && el.contains(range.endContainer);
    const current = () => selection?.rangeCount === 1 ? selection.getRangeAt(0) : null;
    const active = deepActiveElement();
    const hadFocus = active === el || el.contains(active);
    el.focus?.({ preventScroll: true });
    const selected = current();
    const range = doc.createRange();
    if (!replace && selected && inside(selected) && (hadFocus || !selected.collapsed)) {
      range.setStart(selected.startContainer, selected.startOffset);
      range.setEnd(selected.endContainer, selected.endOffset);
    } else {
      range.selectNodeContents(el);
      if (!replace) range.collapse(false);
    }
    // Editing is inherited. A plain span can carry an OTP, a challenge or a
    // disabled island. Check boundaries too, including a collapsed caret.
    const guard = node => {
      if (!node.isContentEditable || node.matches('input, textarea, select, button, iframe, [inert]') ||
          isReadOnly(node) || isDisabledDeep(node) || isSensitiveField(node)) valueRejected();
    };
    const validate = () => {
      if (!el.isConnected || !inside(range) || isInsideSensitiveField(el) ||
          hasAncestorOrSelf(el, node => node.hasAttribute?.('inert'))) valueRejected();
      guard(el);
      for (const bound of [range.startContainer, range.endContainer]) {
        for (let node = bound.nodeType === 1 ? bound : bound.parentElement; node && node !== el; node = node.parentElement) {
          guard(node);
        }
      }
      if (!range.collapsed) {
        for (const node of el.querySelectorAll('*')) {
          if (range.intersectsNode(node)) guard(node);
        }
      }
    };
    validate();
    const options = { bubbles: true, composed: true, inputType, data: text };
    const initialRange = selected?.cloneRange();
    const observer = new MutationObserver(() => {});
    observer.observe(el, { childList: true, characterData: true, subtree: true });
    try {
      if (!el.dispatchEvent(new InputEvent('beforeinput', { ...options, cancelable: true })) ||
          observer.takeRecords().length) valueRejected();
    } finally {
      observer.disconnect();
    }
    // A page editor can update or replace the document during beforeinput.
    // Do not follow a live Range into a different node or double-insert text.
    const after = current();
    if (Boolean(initialRange) !== Boolean(after) || (after && (
      initialRange.startContainer !== after.startContainer || initialRange.startOffset !== after.startOffset ||
      initialRange.endContainer !== after.endContainer || initialRange.endOffset !== after.endOffset))) valueRejected();
    validate();
    const fragment = doc.createDocumentFragment();
    const lines = text.split(/\r\n?|\n/);
    for (let i = 0; i < lines.length; i++) {
      if (i) fragment.append(doc.createElement('br'));
      if (lines[i]) fragment.append(doc.createTextNode(lines[i]));
    }
    range.deleteContents();
    if (fragment.firstChild) range.insertNode(fragment);
    range.collapse(false);
    if (selection) {
      selection.removeAllRanges();
      selection.addRange(range);
    }
    const expected = el.textContent;
    el.dispatchEvent(new InputEvent('input', options));
    if (!el.isConnected || el.textContent !== expected) valueRejected();
    if (inputType === 'insertReplacementText') {
      el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      if (!el.isConnected || el.textContent !== expected) valueRejected();
    }
  }

  function handleSetValue(params = {}) {
    const el = resolveTargetElement(params);
    if (isDisabledDeep(el)) {
      throw Object.assign(new Error('DISABLED: target element is disabled.'), { code: 'DISABLED' });
    }
    if (isReadOnly(el)) {
      throw Object.assign(new Error('READONLY: target field is read-only.'), { code: 'READONLY' });
    }
    if (isInsideSensitiveField(el)) {
      throw Object.assign(
        new Error('HIGH_RISK_CREDENTIAL_FIELD: password, OTP, or payment fields require manual user entry.'),
        { code: 'HIGH_RISK_CREDENTIAL_FIELD' },
      );
    }
    try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'INPUT' && String(el.type || '').toLowerCase() === 'file') {
      throw Object.assign(
        new Error('HIGH_RISK_FILE_UPLOAD: file inputs cannot be modified via set_value in Firefox WebExtension.'),
        { code: 'HIGH_RISK_FILE_UPLOAD' },
      );
    }
    const text = String(params.value ?? '');

    if (tag === 'SELECT') {
      setSelectValue(el, text, params.matchBy);
      return { ok: true, trustedClick: false, value: readSafeValue(el), element: describeElement(el) };
    }

    if (tag === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) {
      const wantChecked = /^(?:true|1|yes|on|checked)$/i.test(text.trim());
      if (!wantChecked && !/^(?:false|0|no|off|unchecked)$/i.test(text.trim())) {
        throw Object.assign(new Error('INVALID_ARGUMENTS: use true or false for this control.'), { code: 'INVALID_ARGUMENTS' });
      }
      if (el.type === 'radio' && el.checked && !wantChecked) valueRejected();
      if (el.checked !== wantChecked) el.click();
      if (!el.isConnected || el.checked !== wantChecked) valueRejected();
      return { ok: true, trustedClick: false, value: readSafeValue(el), element: describeElement(el) };
    }

    if (el.isContentEditable) {
      writeEditor(el, text, true, 'insertReplacementText');
      return { ok: true, trustedClick: false, value: readSafeValue(el), element: describeElement(el) };
    }

    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      el.focus?.({ preventScroll: true });
      writeInput(el, text, 'insertReplacementText', text);
      return { ok: true, trustedClick: false, value: readSafeValue(el), element: describeElement(el) };
    }

    throw Object.assign(new Error(`NOT_EDITABLE: <${tag.toLowerCase()}> does not accept text value.`), { code: 'NOT_EDITABLE' });
  }

  function handleTypeText(params = {}) {
    const el = params.ref || params.target ? resolveTargetElement(params) : deepActiveElement();
    if (!el || el === document.body || el === document.documentElement) {
      throw Object.assign(new Error('NO_FOCUSED_ELEMENT: focus an input or pass elementId before typing.'), { code: 'NO_FOCUSED_ELEMENT' });
    }
    if (isDisabledDeep(el)) {
      throw Object.assign(new Error('DISABLED: target element is disabled.'), { code: 'DISABLED' });
    }
    if (isReadOnly(el)) {
      throw Object.assign(new Error('READONLY: target field is read-only.'), { code: 'READONLY' });
    }
    if (isInsideSensitiveField(el)) {
      throw Object.assign(
        new Error('HIGH_RISK_CREDENTIAL_FIELD: password, OTP, or payment fields require manual user entry.'),
        { code: 'HIGH_RISK_CREDENTIAL_FIELD' },
      );
    }
    const text = String(params.text ?? '');
    const append = params.replace !== true;
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      el.focus?.({ preventScroll: true });
      const current = String(el.value ?? '');
      const start = Number.isInteger(el.selectionStart) ? el.selectionStart : current.length;
      const end = Number.isInteger(el.selectionEnd) ? el.selectionEnd : current.length;
      const next = append ? (current.slice(0, start) + text + current.slice(end)) : text;
      writeInput(el, next, 'insertText', text, append ? start + text.length : next.length);
      return { ok: true, trustedClick: false, value: readSafeValue(el), element: describeElement(el) };
    }
    if (el.isContentEditable) {
      writeEditor(el, text, !append, 'insertText');
      return { ok: true, trustedClick: false, value: readSafeValue(el), element: describeElement(el) };
    }
    throw Object.assign(new Error(`NOT_EDITABLE: focused <${tag.toLowerCase()}> does not accept typed text.`), { code: 'NOT_EDITABLE' });
  }

  function standardKeyCode(key) {
    if (key === ' ') return 'Space';
    if (/^[a-z]$/i.test(key)) return `Key${key.toUpperCase()}`;
    if (/^[0-9]$/.test(key)) return `Digit${key}`;
    const punctuation = {
      '-': 'Minus', '=': 'Equal', '[': 'BracketLeft', ']': 'BracketRight',
      '\\': 'Backslash', ';': 'Semicolon', "'": 'Quote', ',': 'Comma',
      '.': 'Period', '/': 'Slash', '`': 'Backquote',
    };
    return punctuation[key] || key;
  }

  function graphemeAt(value, index) {
    return new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(value).containing(index);
  }

  // Follow logical text order and hard line breaks. Preserve the anchor when
  // Shift extends or reverses a selection, including multi-codepoint glyphs.
  function moveCaret(el, key, init) {
    const { value, selectionStart: start, selectionEnd: end, selectionDirection } = el;
    const backward = selectionDirection === 'backward';
    const anchor = backward ? end : start;
    const caret = backward ? start : end;
    let next = caret;
    if (key === 'Home') {
      next = init.ctrlKey || caret === 0 ? 0 : value.lastIndexOf('\n', caret - 1) + 1;
    } else if (key === 'End') {
      const stop = init.ctrlKey ? -1 : value.indexOf('\n', caret);
      next = stop < 0 ? value.length : stop;
    } else {
      if (init.ctrlKey) return;
      const left = key === 'ArrowLeft';
      if (!init.shiftKey && start !== end) {
        next = left ? start : end;
      } else {
        const part = graphemeAt(value, left ? caret - 1 : caret);
        if (!part) return;
        next = left ? part.index : part.index + part.segment.length;
      }
    }
    if (!init.shiftKey) el.setSelectionRange(next, next);
    else el.setSelectionRange(Math.min(anchor, next), Math.max(anchor, next), next < anchor ? 'backward' : 'forward');
  }

  // Untrusted KeyboardEvents don't perform Firefox's text editing defaults.
  // Emulate only unambiguous operations on controls with selection support.
  function editKey(el, key, init, original) {
    const { value, selectionStart: start, selectionEnd: end, type } = el;
    if (!Number.isInteger(start) || !Number.isInteger(end) || value !== original ||
        !el.isConnected || isDisabledDeep(el) ||
        isInsideSensitiveField(el)) return;
    if (init.altKey) return;
    if (!init.metaKey && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) {
      return moveCaret(el, key, init);
    }
    if (init.shiftKey) return;
    if (init.ctrlKey || init.metaKey) {
      if (key.toLowerCase() === 'a') el.setSelectionRange(0, value.length);
      return;
    }
    if (isReadOnly(el)) return;
    const line = key === 'Enter' && el.tagName === 'TEXTAREA';
    const back = key === 'Backspace';
    if (!line && !back && key !== 'Delete') return;
    let from = start, to = end;
    if (!line && start === end) {
      // Don't split surrogate pairs, combining sequences or joined emoji.
      const part = graphemeAt(value, back ? start - 1 : start);
      if (!part) return;
      from = part.index;
      to = from + part.segment.length;
    }
    const next = value.slice(0, from) + (line ? '\n' : '') + value.slice(to);
    if (line && el.maxLength >= 0 && next.length > el.maxLength) return;
    const inputType = line ? 'insertLineBreak' : back ? 'deleteContentBackward' : 'deleteContentForward';
    const options = { bubbles: true, composed: true, inputType };
    const initialSelection = selectionOf(el);
    if (!el.dispatchEvent(new InputEvent('beforeinput', { ...options, cancelable: true }))) return;
    if (!el.isConnected || el.type !== type || el.value !== value || !sameSelection(el, initialSelection) ||
        isDisabledDeep(el) || isReadOnly(el) ||
        isInsideSensitiveField(el)) valueRejected();
    setNativeValue(el, next);
    const caret = from + (line ? 1 : 0);
    el.setSelectionRange(caret, caret);
    el.dispatchEvent(new InputEvent('input', options));
    if (!el.isConnected || el.type !== type || el.value !== next) valueRejected();
  }

  function enterSubmits(el) {
    if (!el.form) return false;
    const tag = String(el.tagName).toUpperCase();
    if (tag === 'BUTTON') return el.type === 'submit';
    return tag === 'INPUT' && ['text', 'search', 'tel', 'url', 'email', 'password', 'date',
      'month', 'week', 'time', 'datetime-local', 'number', 'submit', 'image'].includes(el.type);
  }

  function handleKeypress(params = {}) {
    const key = String(params.key || '');
    if (!key) throw Object.assign(new Error('INVALID_ARGUMENTS: key is required.'), { code: 'INVALID_ARGUMENTS' });
    const el = params.ref || params.target ? resolveTargetElement(params) : (deepActiveElement() || document.body);
    if (el && el !== document.body && isDisabledDeep(el)) {
      throw Object.assign(new Error('DISABLED: target element is disabled.'), { code: 'DISABLED' });
    }
    if (el && isInsideSensitiveField(el) && key !== 'Escape') {
      throw Object.assign(
        new Error('HIGH_RISK_CREDENTIAL_FIELD: keypress into password, OTP, or payment fields requires manual user entry.'),
        { code: 'HIGH_RISK_CREDENTIAL_FIELD' },
      );
    }
    const mods = Array.isArray(params.modifiers) ? params.modifiers.map(m => String(m).toLowerCase()) : [];
    const selectAll = key.toLowerCase() === 'a' && mods.length === 1 && ['ctrl','control','meta','win'].includes(mods[0]);
    if (el && isReadOnly(el) && !selectAll && (key === 'Backspace' || key === 'Delete' || key.length === 1)) {
      throw Object.assign(new Error('READONLY: target field is read-only.'), { code: 'READONLY' });
    }
    const init = {
      key,
      code: params.code || standardKeyCode(key),
      bubbles: true,
      cancelable: true,
      composed: true,
      ctrlKey: mods.includes('ctrl') || mods.includes('control'),
      altKey: mods.includes('alt'),
      shiftKey: mods.includes('shift'),
      metaKey: mods.includes('meta') || mods.includes('win'),
      view: window,
    };
    const target = el || document.body;
    const control = target.tagName === 'INPUT' || target.tagName === 'TEXTAREA';
    const original = control ? target.value : undefined;
    const initialFocus = deepActiveElement();
    const initialType = target.type;
    const initialSelection = control && selectionOf(target);
    const submitForm = key === 'Enter' && !mods.length && enterSubmits(target) ? target.form : null;
    try {
      let allowed = target.dispatchEvent(new KeyboardEvent('keydown', init));
      if (allowed && (key.length === 1 || key === 'Enter')) {
        allowed = target.dispatchEvent(new KeyboardEvent('keypress', init));
      }
      if (allowed && target.isConnected && !isDisabledDeep(target) && !isInsideSensitiveField(target)) {
        if (submitForm && target.form === submitForm && target.type === initialType && enterSubmits(target) &&
            initialFocus === deepActiveElement() && typeof submitForm.requestSubmit === 'function') {
          const explicit = initialType === 'submit' || initialType === 'image';
          submitForm.requestSubmit(explicit ? target : undefined);
        } else if (control && initialFocus === deepActiveElement() && target.type === initialType &&
            sameSelection(target, initialSelection)) {
          // A page-owned key handler may have moved the caret or focus itself.
          editKey(target, key, init, original);
        }
      }
    } finally {
      target.dispatchEvent(new KeyboardEvent('keyup', init));
    }
    return { ok: true, trustedClick: false, key, target: target && target !== document.body ? describeElement(target) : null };
  }

  function handleScroll(params = {}) {
    let container = null;
    if (params.ref || params.target) {
      const el = resolveTargetElement(params);
      if (params.intoView === true) {
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        return { ok: true, scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY), element: describeElement(el) };
      }
      container = isScrollable(el) ? el : null;
    }
    const dx = Number.isFinite(params.dx) ? params.dx : 0;
    const dy = Number.isFinite(params.dy) ? params.dy : (
      params.direction === 'up' ? -(Number(params.amount) || 480) :
      params.direction === 'down' ? (Number(params.amount) || 480) :
      params.direction === 'left' ? 0 :
      params.direction === 'right' ? 0 : 480
    );
    const effDx = dx || (params.direction === 'left' ? -(Number(params.amount) || 400) : params.direction === 'right' ? (Number(params.amount) || 400) : 0);

    if (container) {
      const before = { x: Math.round(container.scrollLeft), y: Math.round(container.scrollTop) };
      container.scrollBy({ left: effDx, top: dy, behavior: 'instant' });
      const after = { x: Math.round(container.scrollLeft), y: Math.round(container.scrollTop) };
      return {
        ok: true,
        container: describeElement(container),
        before,
        after,
        moved: before.x !== after.x || before.y !== after.y,
        atBottom: container.scrollTop + container.clientHeight >= container.scrollHeight - 2,
        atTop: container.scrollTop <= 1,
      };
    }
    const before = { x: Math.round(window.scrollX), y: Math.round(window.scrollY) };
    window.scrollBy({ left: effDx, top: dy, behavior: 'instant' });
    const after = { x: Math.round(window.scrollX), y: Math.round(window.scrollY) };
    const docEl = document.documentElement;
    return {
      ok: true,
      before,
      after,
      moved: before.x !== after.x || before.y !== after.y,
      atBottom: window.scrollY + window.innerHeight >= (docEl?.scrollHeight || 0) - 2,
      atTop: window.scrollY <= 1,
    };
  }

  function handleDrag(params = {}) {
    const fromEl = resolveTargetElement(params.from || { ref: params.fromRef, x: params.fromX, y: params.fromY });
    const toEl = resolveTargetElement(params.to || { ref: params.toRef, x: params.toX, y: params.toY });
    if (isDisabledDeep(fromEl) || isDisabledDeep(toEl)) {
      throw Object.assign(new Error('DISABLED: drag source or destination is disabled.'), { code: 'DISABLED' });
    }
    try { fromEl.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
    const fr = fromEl.getBoundingClientRect();
    const tr = toEl.getBoundingClientRect();
    if ((fr.width <= 0 && fr.height <= 0) || (tr.width <= 0 && tr.height <= 0)) {
      throw Object.assign(new Error('NOT_VISIBLE: drag source or destination has zero bounding rect.'), { code: 'NOT_VISIBLE' });
    }
    const fx = Number.isFinite(params.fromX) ? params.fromX : Math.round(fr.left + fr.width / 2);
    const fy = Number.isFinite(params.fromY) ? params.fromY : Math.round(fr.top + fr.height / 2);
    const tx = Number.isFinite(params.toX) ? params.toX : Math.round(tr.left + tr.width / 2);
    const ty = Number.isFinite(params.toY) ? params.toY : Math.round(tr.top + tr.height / 2);

    let dt = null;
    try { dt = new DataTransfer(); } catch {}
    fromEl.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: fx, clientY: fy, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse' }));
    fromEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: fx, clientY: fy, button: 0, buttons: 1, view: window }));
    try { fromEl.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, clientX: fx, clientY: fy, dataTransfer: dt })); } catch {}
    try { toEl.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, clientX: tx, clientY: ty, dataTransfer: dt })); } catch {}
    try { toEl.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, clientX: tx, clientY: ty, dataTransfer: dt })); } catch {}
    toEl.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, clientX: tx, clientY: ty, buttons: 1, pointerId: 1, pointerType: 'mouse' }));
    toEl.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: tx, clientY: ty, buttons: 1, view: window }));
    try { toEl.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, clientX: tx, clientY: ty, dataTransfer: dt })); } catch {}
    toEl.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, clientX: tx, clientY: ty, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse' }));
    toEl.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: tx, clientY: ty, button: 0, buttons: 0, view: window }));
    try { fromEl.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, clientX: tx, clientY: ty, dataTransfer: dt })); } catch {}
    return { ok: true, trustedClick: false, from: { x: fx, y: fy }, to: { x: tx, y: ty } };
  }

  const MAX_TEXT_SCAN_QUERY_LEN = 4000;
  const MAX_TEXT_SHADOW_DEPTH = 16;
  // Only block-level / table-cell displays introduce word separation; inline-block/inline-flex/inline-grid/inline-table stay inline.
  const BLOCK_DISPLAY_RE = /^(?:block|flex|grid|table|table-row|table-cell|table-caption|list-item|flow-root)$/;

  function normalizeTextQuery(raw) {
    return String(raw ?? '')
      .replace(INVISIBLE_RE, '')
      .replace(/[\t\r\n\f\u00a0 ]+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function hasNonZeroTextRect(textNode) {
    try {
      const range = document.createRange();
      range.selectNodeContents(textNode);
      const rects = range.getClientRects();
      if (!rects || rects.length === 0) return false;
      for (let i = 0; i < rects.length; i += 1) {
        if (rects[i].width > 0.5 || rects[i].height > 0.5) return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  function scanVisiblePageText(rawQuery, { maxChars = 120000 } = {}) {
    const needle = normalizeTextQuery(rawQuery);
    if (!needle) return { found: false, truncated: false };
    if (needle.length > MAX_TEXT_SCAN_QUERY_LEN) {
      throw Object.assign(
        new Error(`INVALID_ARGUMENTS: wait_for text query exceeds ${MAX_TEXT_SCAN_QUERY_LEN} characters.`),
        { code: 'INVALID_ARGUMENTS' },
      );
    }
    const limit = Math.max(4000, Math.min(Number(maxChars) || 120000, 300000));
    const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'TEMPLATE']);
    const root = document.body || document.documentElement;
    if (!root) return { found: false, truncated: false };

    let total = 0;
    let found = false;
    let truncated = false;
    let windowBuf = '';
    const keepWindowLen = Math.max(needle.length * 2, 256);

    const appendFragment = (raw, isBoundarySpace = false) => {
      if (found || truncated) return;
      if (isBoundarySpace) {
        if (!windowBuf || windowBuf.endsWith(' ')) return;
        if (total + 1 > limit) {
          truncated = true;
          return;
        }
        total += 1;
        windowBuf += ' ';
        if (windowBuf.length > keepWindowLen) {
          windowBuf = windowBuf.slice(windowBuf.length - keepWindowLen);
        }
        if (windowBuf.includes(needle)) found = true;
        return;
      }
      let normalized = String(raw ?? '')
        .replace(INVISIBLE_RE, '')
        .replace(/[\t\r\n\f\u00a0 ]+/g, ' ')
        .toLowerCase();
      if (!normalized) return;
      if (normalized === ' ') {
        appendFragment('', true);
        return;
      }
      if ((!windowBuf || windowBuf.endsWith(' ')) && normalized.startsWith(' ')) {
        normalized = normalized.slice(1);
      }
      if (!normalized) return;
      const room = limit - total;
      if (room <= 0) {
        truncated = true;
        return;
      }
      const slice = normalized.length > room ? (truncated = true, normalized.slice(0, room)) : normalized;
      total += slice.length;
      windowBuf += slice;
      if (windowBuf.includes(needle)) {
        found = true;
        return;
      }
      if (windowBuf.length > keepWindowLen) {
        windowBuf = windowBuf.slice(windowBuf.length - keepWindowLen);
      }
    };

    const visit = (node, depth, parentVisMode) => {
      if (!node || found || truncated) return;
      if (node.nodeType === 3) {
        if (parentVisMode === 'hidden_text') return;
        const val = String(node.nodeValue || '');
        if (!val.trim()) {
          if (val.length > 0) appendFragment('', true);
          return;
        }
        if (parentVisMode === 'check_text_rect' && !hasNonZeroTextRect(node)) return;
        appendFragment(val, false);
        return;
      }
      if (node.nodeType !== 1) return;
      if (isStatusOverlay(node)) return;
      const tag = String(node.tagName || '').toUpperCase();
      if (SKIP_TAGS.has(tag)) return;
      if (tag === 'BR' || tag === 'HR') {
        appendFragment('', true);
        return;
      }
      if (node.hasAttribute?.('hidden') || node.hasAttribute?.('inert') || node.getAttribute?.('aria-hidden') === 'true') {
        return;
      }
      if (isSensitiveField(node) || isInsideSensitiveField(node)) return;

      let cs = null;
      try { cs = getComputedStyle(node); } catch {}
      if (cs) {
        if (cs.display === 'none' || Number(cs.opacity) === 0) return;
      }
      const isContents = cs?.display === 'contents';
      const isVisHidden = cs?.visibility === 'hidden' || cs?.visibility === 'collapse';
      const isBlock = Boolean(cs && BLOCK_DISPLAY_RE.test(cs.display));

      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
        if (!isVisHidden && isVisible(node)) {
          const val = readSafeValue(node);
          if (val && val !== '[redacted]') {
            appendFragment('', true);
            appendFragment(val, false);
            appendFragment('', true);
          }
        }
        return;
      }

      let nextVisMode = 'visible';
      if (isVisHidden) {
        nextVisMode = 'hidden_text';
      } else if (isContents) {
        nextVisMode = 'check_text_rect';
      } else if (node !== root) {
        const rects = node.getClientRects?.();
        const r = node.getBoundingClientRect?.();
        if (!rects || rects.length === 0 || !r || (r.width <= 0.5 && r.height <= 0.5)) {
          nextVisMode = 'check_text_rect';
        }
      }

      if (isBlock) appendFragment('', true);
      if (tag === 'SLOT' && typeof node.assignedNodes === 'function') {
        const assigned = node.assignedNodes({ flatten: false });
        if (assigned && assigned.length > 0) {
          for (let i = 0; i < assigned.length && !found && !truncated; i += 1) {
            visit(assigned[i], depth, nextVisMode);
          }
        } else {
          for (let child = node.firstChild; child && !found && !truncated; child = child.nextSibling) {
            visit(child, depth, nextVisMode);
          }
        }
      } else if (node.shadowRoot) {
        // An element with an open shadow root renders its shadow tree (with light DOM
        // projected strictly at <slot> positions); unslotted light children are not rendered.
        if (depth >= MAX_TEXT_SHADOW_DEPTH) {
          truncated = true;
          return;
        }
        for (let child = node.shadowRoot.firstChild; child && !found && !truncated; child = child.nextSibling) {
          visit(child, depth + 1, nextVisMode);
        }
      } else {
        for (let child = node.firstChild; child && !found && !truncated; child = child.nextSibling) {
          visit(child, depth, nextVisMode);
        }
      }
      if (isBlock) appendFragment('', true);
    };

    visit(root, 0, 'visible');
    return { found, truncated };
  }

  function handleExpect(params = {}) {
    const hasUrl = typeof params.urlContains === 'string' && params.urlContains.length > 0;
    const hasTitle = typeof params.titleContains === 'string' && params.titleContains.length > 0;
    const isTextScan = params.textScan === true && typeof params.text === 'string' && params.text.trim().length > 0;
    const hasQuery = !isTextScan && Boolean(params.text || params.role || params.rowText);
    const hasRef = Boolean(params.ref);
    if (!hasUrl && !hasTitle && !isTextScan && !hasQuery && !hasRef) {
      throw Object.assign(
        new Error('INVALID_ARGUMENTS: expect requires at least one condition (text, role, rowText, ref, urlContains, or titleContains).'),
        { code: 'INVALID_ARGUMENTS' },
      );
    }
    const urlOnlyAbsent = params.absent === true && !isTextScan && !hasQuery && !hasRef;
    if (hasUrl) {
      const urlMatched = location.href.toLowerCase().includes(params.urlContains.toLowerCase());
      if (urlOnlyAbsent ? urlMatched : !urlMatched) {
        return { passed: false, reason: 'url_mismatch', actualUrl: redactUrl(location.href) };
      }
    }
    if (hasTitle) {
      const titleMatched = document.title.includes(params.titleContains);
      if (urlOnlyAbsent ? titleMatched : !titleMatched) {
        return { passed: false, reason: 'title_mismatch', actualTitle: cleanText(document.title, 200) };
      }
    }
    const result = { passed: true, url: redactUrl(location.href), title: cleanText(document.title, 200) };
    if (isTextScan) {
      const scan = scanVisiblePageText(params.text, { maxChars: params.maxChars });
      result.found = scan.found;
      if (scan.truncated) result.truncated = true;
      if (params.absent === true) {
        if (scan.found) return { ...result, passed: false, reason: 'text_still_present' };
        if (scan.truncated) return { ...result, passed: false, inconclusive: true, reason: 'text_scan_truncated' };
      } else if (!scan.found) {
        return { ...result, passed: false, reason: scan.truncated ? 'text_scan_truncated' : 'text_not_found' };
      }
    }
    if (hasQuery) {
      const found = handleFind({
        text: params.text,
        role: params.role,
        rowText: params.rowText,
        limit: 10,
      });
      const minCount = Number.isInteger(params.count) ? params.count : 1;
      const ok = params.absent === true
        ? found.totalMatches === 0
        : (Number.isInteger(params.count) ? found.totalMatches === minCount : found.totalMatches >= 1);
      result.totalMatches = found.totalMatches;
      result.matches = found.matches.slice(0, 3);
      if (!ok) {
        return { ...result, passed: false, reason: 'query_mismatch' };
      }
    }
    if (hasRef) {
      const el = lookupRef(params.ref);
      if (!el || !isVisible(el)) {
        const ok = params.absent === true;
        return { ...result, passed: ok, visible: false, ...(ok ? {} : { reason: 'ref_not_visible' }) };
      }
      if (params.absent === true) {
        return { ...result, passed: false, visible: true, reason: 'ref_still_visible' };
      }
      result.visible = true;
      result.element = describeElement(el);
      if (params.value !== undefined) {
        const actual = readSafeValue(el);
        result.actualValue = actual;
        if (actual !== String(params.value)) {
          return { ...result, passed: false, reason: 'value_mismatch' };
        }
      }
    }
    return result;
  }

  function handleSettle(params = {}) {
    const quietMs = Math.max(20, Math.min(Number(params.quietMs) || 100, 1000));
    const maxMs = Math.max(quietMs, Math.min(Number(params.maxMs) || 500, 3000));
    const SEMANTIC_ATTRS = ['disabled', 'aria-disabled', 'hidden', 'open', 'checked', 'aria-checked', 'selected', 'aria-selected', 'expanded', 'aria-expanded', 'aria-busy', 'aria-invalid', 'aria-live', 'role', 'value', 'href', 'src'];
    const TOAST_SEL = '[role="alert"],[role="status"],[role="log"],[aria-live="polite"],[aria-live="assertive"],.ant-message-notice,.ant-notification-notice,.el-message,.el-notification';

    return new Promise((resolve) => {
      if (typeof MutationObserver !== 'function') {
        setTimeout(() => resolve({ reason: 'no_observer', transientNotices: [] }), quietMs);
        return;
      }
      let settled = false;
      let quietTimer = null;
      let maxTimer = null;
      const transientNotices = [];
      const seenNotices = new Set();

      const captureToast = (node) => {
        if (transientNotices.length >= 5 || !node) return;
        const el = node.nodeType === 1 ? node : node.parentElement;
        if (!el || isStatusOverlay(el)) return;
        const toast = (el.matches?.(TOAST_SEL) ? el : el.closest?.(TOAST_SEL)) || el.querySelector?.(TOAST_SEL);
        if (!toast) return;
        const raw = cleanText(toast.innerText || toast.textContent || '', 200);
        if (!raw) return;
        const redacted = raw.replace(SECRET_RE, '[redacted]').slice(0, 160);
        if (!redacted || seenNotices.has(redacted)) return;
        seenNotices.add(redacted);
        const rawRole = String(toast.getAttribute?.('role') || '').toLowerCase();
        transientNotices.push({
          role: ['alert', 'status', 'log'].includes(rawRole) ? rawRole : 'status',
          text: redacted,
        });
      };

      const finish = (reason) => {
        if (settled) return;
        settled = true;
        try { observer.disconnect(); } catch {}
        clearTimeout(quietTimer);
        clearTimeout(maxTimer);
        resolve({ reason, transientNotices });
      };

      const scheduleQuiet = () => {
        clearTimeout(quietTimer);
        quietTimer = setTimeout(() => finish('quiet'), quietMs);
      };

      const observer = new MutationObserver((records) => {
        if (settled) return;
        let sawReal = false;
        for (const rec of records) {
          if (isStatusOverlay(rec.target)) continue;
          captureToast(rec.target);
          if (rec.addedNodes) {
            for (const n of rec.addedNodes) captureToast(n);
          }
          sawReal = true;
        }
        if (sawReal) scheduleQuiet();
      });

      try {
        observer.observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: SEMANTIC_ATTRS, characterData: true });
      } catch {
        finish('observe_failed');
        return;
      }
      maxTimer = setTimeout(() => finish('max_timeout'), maxMs);
      scheduleQuiet();
    });
  }

  function handleStatusBanner(params = {}) {
    const existing = document.querySelector(`[${STATUS_ATTR}="true"]`);
    if (params.show === false) {
      if (existing) existing.remove();
      return { ok: true, shown: false };
    }
    const label = cleanText(params.text || 'Computer Use Win is working on this page', 120);
    let box = existing;
    if (!box) {
      box = document.createElement('div');
      box.setAttribute(STATUS_ATTR, 'true');
      box.setAttribute('role', 'status');
      box.setAttribute('aria-live', 'polite');
      Object.assign(box.style, {
        position: 'fixed',
        right: '14px',
        bottom: '14px',
        zIndex: '2147483646',
        padding: '6px 12px',
        borderRadius: '999px',
        background: 'rgba(15, 23, 42, 0.88)',
        color: '#f8fafc',
        font: '600 12px/1.4 system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif',
        boxShadow: '0 4px 16px rgba(0, 0, 0, 0.24)',
        pointerEvents: 'none',
        maxWidth: '320px',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
      });
      (document.body || document.documentElement)?.appendChild(box);
    }
    box.textContent = label;
    return { ok: true, shown: true };
  }

  function inspectElementRiskMeta(el) {
    if (!el || el === document.body || el === document.documentElement) {
      return {
        found: false,
        origin: location.origin,
        url: redactUrl(location.href),
        role: 'document',
        tag: 'body',
      };
    }
    const tag = String(el.tagName || '').toUpperCase();
    const inputType = tag === 'INPUT' ? String(el.type || 'text').toLowerCase() : '';
    // An omitted type reports "submit" even when there is no form owner.
    const buttonType = tag === 'BUTTON'
      ? String(el.form ? el.type || 'submit' : el.getAttribute('type') || 'button').toLowerCase()
      : (tag === 'INPUT' && ['button', 'submit', 'reset'].includes(inputType) ? inputType : '');
    const autocomplete = String(el.getAttribute?.('autocomplete') || '').toLowerCase();
    const hints = collectLabelHints(el);
    const sensitive = isInsideSensitiveField(el);
    const formEl = el.form || el.closest?.('form') || null;
    const isCaptcha = hasAncestorOrSelf(el, isCaptchaElement);
    return {
      found: true,
      origin: location.origin,
      url: redactUrl(location.href),
      role: roleOf(el),
      tag: tag.toLowerCase(),
      inputType,
      buttonType,
      autocomplete,
      name: nameOf(el),
      label: hints,
      ariaLabel: String(el.getAttribute?.('aria-label') || ''),
      placeholder: String(el.getAttribute?.('placeholder') || ''),
      text: sensitive ? '' : safeVisibleText(el, 200),
      title: String(el.getAttribute?.('title') || ''),
      id: String(el.getAttribute?.('id') || ''),
      className: typeof el.className === 'string' ? el.className.slice(0, 160) : '',
      isPasswordField: inputType === 'password',
      isOtpField: sensitive && /(?:otp|one[-_ ]?time|verification[-_ ]?code|sms|2fa|mfa|验证码|动态码)/i.test(`${hints} ${autocomplete}`),
      isPaymentField: sensitive && /(?:cvv|cvc|cc-|card|credit|卡号|安全码)/i.test(`${hints} ${autocomplete}`),
      inForm: Boolean(formEl),
      implicitSubmit: enterSubmits(el),
      form: formEl ? {
        method: String(formEl.getAttribute?.('method') || formEl.method || 'get').toLowerCase(),
        action: String(formEl.getAttribute?.('action') || ''),
      } : null,
      formaction: String(el.getAttribute?.('formaction') || ''),
      formmethod: String(el.getAttribute?.('formmethod') || ''),
      destination: tag === 'A' ? String(el.href || '') : '',
      isCaptcha,
      iframeSrc: '',
    };
  }

  function handleInspectActionTarget(params = {}) {
    if (params.useFocused === true && !params.ref && !params.target && !Number.isFinite(params.x)) {
      const active = deepActiveElement();
      if (!active && params.requireFocused === true) {
        throw Object.assign(new Error('NO_FOCUSED_ELEMENT: focus an input or pass elementId before typing.'), { code: 'NO_FOCUSED_ELEMENT' });
      }
      return inspectElementRiskMeta(active);
    }
    const el = resolveTargetElement(params);
    return inspectElementRiskMeta(el);
  }

  const HANDLERS = Object.freeze({
    ping: () => ({ ok: true, installed: true, url: location.href }),
    state: handleState,
    outline: handleOutline,
    content: handleContent,
    find: handleFind,
    inspectActionTarget: handleInspectActionTarget,
    click: (p) => handleClick(p, false),
    doubleClick: (p) => handleClick(p, true),
    move: handleMove,
    focus: handleFocus,
    setValue: handleSetValue,
    typeText: handleTypeText,
    keypress: handleKeypress,
    scroll: handleScroll,
    drag: handleDrag,
    expect: handleExpect,
    settle: handleSettle,
    statusBanner: handleStatusBanner,
  });

  api.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.__cuwinFx !== 1) return false;
    if (sender?.id && sender.id !== api.runtime.id) return false;
    const handler = Object.hasOwn(HANDLERS, message.op) ? HANDLERS[message.op] : null;
    if (!handler) {
      sendResponse({ ok: false, error: { code: 'UNSUPPORTED_OPERATION', message: `Unsupported op: ${String(message.op)}` } });
      return false;
    }
    Promise.resolve()
      .then(() => handler(message.params || {}))
      .then((result) => sendResponse({ ok: true, result }))
      .catch((err) => {
        sendResponse({
          ok: false,
          error: {
            code: err?.code || 'CONTENT_ERROR',
            message: String(err?.message || err || 'Content action failed'),
          },
        });
      });
    return true;
  });
})();
