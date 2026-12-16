// Local, reviewed page operations shared by the Chromium companion and the store extension.
// Arguments travel separately as data. The extension never receives executable page source.
{
// Also serialized into the Chromium and BiDi page functions. Keep this
// function self-contained so neither channel can accidentally return secrets.
function readSafeValue(element) {
  if (!element) return '';
  const tag = String(element.tagName ?? '').toUpperCase();
  const type = String(element.type ?? element.getAttribute?.('type') ?? '').toLowerCase();
  const autocomplete = String(element.getAttribute?.('autocomplete') ?? element.autocomplete ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  let textSecurity = '';
  if (typeof getComputedStyle === 'function' && element.nodeType === 1) {
    try {
      const cs = getComputedStyle(element);
      textSecurity = String(cs?.webkitTextSecurity || cs?.getPropertyValue?.('-webkit-text-security') || '').trim().toLowerCase();
    } catch {}
  }
  const hasTextSecurity = Boolean(textSecurity && textSecurity !== 'none');
  const role = String(element.getAttribute?.('role') ?? '').trim().toLowerCase();
  const isDesignMode = String(element.ownerDocument?.designMode ?? '').toLowerCase() === 'on';
  const ceAttr = element.getAttribute?.('contenteditable');
  const isContentEditable = element.isContentEditable === true || isDesignMode ||
    (ceAttr !== null && ceAttr !== undefined && String(ceAttr).toLowerCase() !== 'false');
  const isFormField = tag === 'INPUT' || tag === 'TEXTAREA' || isContentEditable ||
    role === 'textbox' || role === 'searchbox' || role === 'combobox' || role === 'spinbutton';
  const collectLabelHints = el => {
    const parts = [];
    const push = raw => {
      const s = String(raw || '').replace(/\s+/g, ' ').trim();
      if (s) parts.push(s.slice(0, 160));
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
        const doc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
        for (const refId of labelledBy.split(/\s+/).slice(0, 4)) {
          const refEl = (root && typeof root.getElementById === 'function' ? root.getElementById(refId) : null) ||
            (doc && typeof doc.getElementById === 'function' ? doc.getElementById(refId) : null);
          if (refEl) push(refEl.textContent);
        }
      }
    } catch {}
    try {
      if (el.labels && el.labels.length) {
        for (const lbl of Array.from(el.labels).slice(0, 3)) push(lbl?.textContent);
      } else {
        const wrapLabel = typeof el.closest === 'function' ? el.closest('label') : null;
        if (wrapLabel) push(wrapLabel.textContent);
      }
    } catch {}
    return parts.join(' ');
  };
  const fieldMeta = isFormField ? collectLabelHints(element) : '';
  const inputMode = String(element.getAttribute?.('inputmode') ?? '').toLowerCase();
  const maxLen = Number(element.getAttribute?.('maxlength') ?? element.maxLength ?? -1);
  let otpGroupHint = '';
  if (tag === 'INPUT' && maxLen === 1) {
    try {
      const group = element.closest?.('fieldset, [role="group"], form, div');
      if (group) {
        otpGroupHint = [group.getAttribute?.('aria-label'), group.getAttribute?.('id'), group.getAttribute?.('data-testid'), typeof group.className === 'string' ? group.className : ''].filter(Boolean).join(' ');
      }
    } catch {}
  }
  const combinedMeta = otpGroupHint ? (fieldMeta + ' ' + otpGroupHint) : fieldMeta;
  const strictSensitiveName = Boolean(combinedMeta && (/(?:^|[^a-z0-9])(?:password|passwd|pwd|passcode|otp|one[-_ ]?time|totp|2fa|mfa|verification[-_ ]?code|security[-_ ]?code|auth[-_ ]?code|sms[-_ ]?code|pin|cvv|cvc|cc[-_ ]?number|cc[-_ ]?csc|credit[-_ ]?card|card[-_ ]?number|secret|token|api[-_ ]?key|access[-_ ]?key|private[-_ ]?key|seed[-_ ]?phrase|recovery[-_ ]?phrase)(?=$|[^a-z0-9])|密码|验证码|动态码|安全码|卡号|密钥|私钥|助记词|校验码|(?:登录|登陆|支付|交易|取款|提现|动态|一次性|安全|临时|解锁|管理|主|根|邮箱|账户|账号|银行|手机|短信|双因素|二次验证|掩码|私密|秘密|访问|授权)口令/i.test(combinedMeta) ||
    ((inputMode === 'numeric' || inputMode === 'tel' || type === 'tel' || type === 'number') && maxLen > 0 && maxLen <= 8 && /(?:^|[^a-z0-9])(?:code|verify|sms|2fa|mfa|auth|otp|pin)(?=$|[^a-z0-9])|校验|验证|动态码/i.test(combinedMeta))));
  const hasPublicConfirmWord = (() => {
    if (tag !== 'INPUT' || (type && type !== 'text') || hasTextSecurity) return false;
    const isBlockedAcronym = w => /^(?:OTP|PIN|CVV|CVC|SMS|MFA|2FA|TOTP|PWD|PASS|TOKEN|KEY|SECRET|CODE|AUTH|JWT|API)$/.test(w);
    const checkPrompt = raw => {
      if (!raw) return false;
      const mZh = /(?:请输入|输入|键入|填写|打入)\s*[「『"'\x60《【\[]?\s*([A-Z][A-Z0-9_-]{2,24})\s*[」』"'\x60》】\]]?/.exec(raw);
      if (mZh && !isBlockedAcronym(mZh[1])) return true;
      const mEn = /(?:[Tt][Yy][Pp][Ee]|[Ee][Nn][Tt][Ee][Rr]|[Ii][Nn][Pp][Uu][Tt])\s+["'\x60]?([A-Z][A-Z0-9_-]{2,24})["'\x60]?(?:\s+(?:[Tt][Oo]\s+[Cc][Oo][Nn][Ff][Ii][Rr][Mm]|[Bb][Ee][Ll][Oo][Ww]|[Hh][Ee][Rr][Ee])|$)/.exec(raw);
      if (mEn && !isBlockedAcronym(mEn[1])) return true;
      return false;
    };
    const ph = String(element.getAttribute?.('placeholder') || '');
    if (checkPrompt(ph)) return true;
    try {
      const dlg = typeof element.closest === 'function'
        ? element.closest('[role="dialog"],[role="alertdialog"],dialog,.modal,.ant-modal,.el-dialog')
        : null;
      if (dlg) {
        const dlgText = String(dlg.innerText || dlg.textContent || '').replace(/\s+/g, ' ').slice(0, 600);
        if (checkPrompt(dlgText)) return true;
      }
    } catch {}
    return false;
  })();
  const sensitiveName = strictSensitiveName || Boolean(combinedMeta && /口令/.test(combinedMeta) && !hasPublicConfirmWord);
  const sensitive = type === 'password' ||
    hasTextSecurity ||
    autocomplete.some(item => /^(?:current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year|cc-name|webauthn)$/.test(item)) ||
    sensitiveName;
  if (sensitive) return '[redacted]';
  if (tag === 'SELECT') return [...(element.selectedOptions || [])].map(option => (option.label || option.text).trim()).join(', ');
  if (tag === 'INPUT' && (type === 'checkbox' || type === 'radio')) return element.checked ? 'checked' : 'unchecked';
  if (role === 'checkbox' || role === 'switch' || role === 'radio') {
    const ariaChecked = String(element.getAttribute?.('aria-checked') ?? '').trim().toLowerCase();
    if (ariaChecked === 'true') return 'checked';
    if (ariaChecked === 'mixed') return 'mixed';
    if (ariaChecked === 'false') return 'unchecked';
  }
  if (role === 'slider' || role === 'spinbutton' || role === 'progressbar') {
    const valueText = element.getAttribute?.('aria-valuetext');
    if (typeof valueText === 'string' && valueText.trim()) return valueText.trim();
    const valueNow = element.getAttribute?.('aria-valuenow');
    if (typeof valueNow === 'string' && valueNow.trim()) return valueNow.trim();
  }
  if (tag === 'INPUT' && type === 'file') return [...(element.files || [])].map(file => file.name).join(', ');
  if ('value' in element && typeof element.value === 'string') return element.value;
  if (isContentEditable && element.nodeType === 1 && typeof element.cloneNode === 'function') {
    try {
      const clone = element.cloneNode(true);
      const deco = clone.querySelectorAll?.('[data-slate-placeholder="true"], .public-DraftEditorPlaceholder-root, [aria-hidden="true"]');
      if (deco && deco.length) for (const n of deco) n.remove?.();
      const raw = String(clone.innerText ?? clone.textContent ?? '').replace(/[\u200B\u200C\u200D\uFEFF]/g, '');
      return raw;
    } catch {}
  }
  return element.innerText ?? element.textContent ?? '';
}

// Semantic DOM quiet scripts aligned with mcp/browser-settle.mjs:
// - QUIET_SCRIPT (`expressions.quiet`): backward-compatible boolean true return with exact
//   17 SEMANTIC_ATTRS, enhanced with open ShadowRoot observation + transient Toast capture.
// - QUIET_SCRIPT_V2 (`expressions.quietV2`): returns { reason, transientNotices }.
// - QUIET_SCRIPT_L1 (`expressions.quietL1`): fast-converge (2x rAF / 40ms) variant returning { reason, transientNotices }.
function buildStaticQuietScript({ quietMs = 80, maxMs = 450, fastConverge = false, returnObject = false } = {}) {
  const qMs = Math.max(10, Math.trunc(quietMs));
  const mMs = Math.max(qMs, Math.trunc(maxMs));
  const fastFallbackMs = Math.min(qMs, 44);
  return `new Promise(resolve => {
  if (typeof MutationObserver !== 'function' || typeof document === 'undefined' || !document) {
    setTimeout(() => resolve(${returnObject ? "{ reason: 'no_observer', transientNotices: [] }" : 'true'}), ${qMs});
    return;
  }
  const SEMANTIC_ATTRS = ['disabled','aria-disabled','hidden','open','checked','aria-checked','selected','aria-selected','expanded','aria-expanded','aria-busy','aria-invalid','aria-live','role','value','href','src'];
  const INTERACTIVE_SEL = 'a,button,input,select,textarea,dialog,option,tr,[role]';
  const TOAST_SEL = '[role="alert"],[role="status"],[role="log"],[aria-live="polite"],[aria-live="assertive"],.ant-message-notice,.ant-notification-notice,.el-message,.el-notification,.MuiSnackbar-root,[data-sonner-toast],[data-radix-toast-viewport]';
  const SECRET_RE = /(?:bearer\\s+[a-z0-9._-]{8,}|(?:sk|pk|ghp|gho|github_pat|xoxb|xoxp|AIza)[_-]?[a-z0-9_-]{8,}|(?:password|passwd|otp|verification\\s*code|passcode|token|secret|api[_-]?key|验证码|密码|口令)\\s*[:=：]?\\s*[^\\s,;，；]{4,})/gi;
  const FAST_CONVERGE = ${fastConverge ? 'true' : 'false'};
  const RETURN_OBJECT = ${returnObject ? 'true' : 'false'};
  let quietTimer = null, maxTimer = null, rafFallback = null, fastFallback = null, settled = false, sawMutation = false;
  const noiseTicks = [];
  const observedRoots = new WeakSet();
  let observedCount = 0;
  const MAX_SHADOW_ROOTS = 120;
  const transientNotices = [];
  const noticeSeen = new Set();
  const captureNotice = node => {
    if (transientNotices.length >= 5 || !node) return;
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el || typeof el.closest !== 'function') return;
    if (el.closest('[data-dsh-browser-status]')) return;
    let toast = null;
    try {
      toast = (typeof el.matches === 'function' && el.matches(TOAST_SEL)) ? el : el.closest(TOAST_SEL);
      if (!toast && typeof el.querySelector === 'function') toast = el.querySelector(TOAST_SEL);
    } catch {}
    if (!toast) return;
    const raw = String(toast.innerText || toast.textContent || '')
      .replace(/[\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u206F\\uFEFF]/g, '')
      .replace(/\\s+/g, ' ')
      .trim();
    if (!raw) return;
    const redacted = raw.replace(SECRET_RE, '[redacted]').slice(0, 160);
    if (!redacted || noticeSeen.has(redacted)) return;
    noticeSeen.add(redacted);
    const rawRole = String(toast.getAttribute?.('role') || '').trim().toLowerCase();
    const role = (rawRole && ['alert', 'status', 'log'].includes(rawRole))
      ? rawRole
      : (toast.getAttribute?.('aria-live') === 'assertive' ? 'alert' : 'status');
    transientNotices.push({ role, text: redacted });
  };
  const finish = reason => {
    if (settled) return;
    settled = true;
    try { observer.disconnect(); } catch {}
    clearTimeout(quietTimer);
    clearTimeout(maxTimer);
    clearTimeout(rafFallback);
    clearTimeout(fastFallback);
    try { globalThis.__dshLastTransientNotices = transientNotices.slice(); } catch {}
    resolve(RETURN_OBJECT ? { reason: reason || 'quiet', transientNotices } : true);
  };
  const inStatus = node => {
    const el = node && node.nodeType === 1 ? node : node && node.parentElement;
    return Boolean(el && typeof el.closest === 'function' && el.closest('[data-dsh-browser-status]'));
  };
  const onlyStatusNodes = rec => {
    if (rec.type !== 'childList') return false;
    const added = rec.addedNodes || [], removed = rec.removedNodes || [];
    if (!added.length && !removed.length) return false;
    for (let i = 0; i < added.length; i++) if (!inStatus(added[i])) return false;
    for (let i = 0; i < removed.length; i++) if (!inStatus(removed[i])) return false;
    return true;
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
    quietTimer = setTimeout(() => finish('quiet'), ${qMs});
  };
  const observeShadowTree = root => {
    if (!root || observedCount >= MAX_SHADOW_ROOTS || typeof root.querySelectorAll !== 'function') return;
    let all = null;
    try { all = root.querySelectorAll('*'); } catch { return; }
    const limit = Math.min(all.length, 4000);
    for (let i = 0; i < limit && observedCount < MAX_SHADOW_ROOTS; i++) {
      const sr = all[i]?.shadowRoot;
      if (sr && !observedRoots.has(sr)) {
        observedRoots.add(sr);
        observedCount++;
        try {
          observer.observe(sr, { subtree: true, childList: true, attributes: true, attributeFilter: SEMANTIC_ATTRS, characterData: true });
        } catch {}
        observeShadowTree(sr);
      }
    }
  };
  const observer = new MutationObserver(records => {
    if (settled) return;
    let sawStructural = false;
    let sawNoise = false;
    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      if (inStatus(rec.target) || onlyStatusNodes(rec)) continue;
      captureNotice(rec.target);
      if (rec.type === 'childList' && rec.addedNodes && rec.addedNodes.length) {
        for (let j = 0; j < rec.addedNodes.length; j++) {
          const addedNode = rec.addedNodes[j];
          captureNotice(addedNode);
          if (addedNode && addedNode.nodeType === 1) {
            if (addedNode.shadowRoot && !observedRoots.has(addedNode.shadowRoot) && observedCount < MAX_SHADOW_ROOTS) {
              observedRoots.add(addedNode.shadowRoot);
              observedCount++;
              try { observer.observe(addedNode.shadowRoot, { subtree: true, childList: true, attributes: true, attributeFilter: SEMANTIC_ATTRS, characterData: true }); } catch {}
              observeShadowTree(addedNode.shadowRoot);
            }
          }
        }
      }
      if (rec.type === 'characterData' || isSingleNonInteractiveTextChild(rec)) {
        sawNoise = true;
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
    if (sawNoise) {
      sawMutation = true;
      clearTimeout(fastFallback);
      const now = Date.now();
      noiseTicks.push(now);
      const cutoff = now - 150;
      while (noiseTicks.length && noiseTicks[0] < cutoff) noiseTicks.shift();
      if (noiseTicks.length >= 6) {
        finish('noise_bypassed');
        return;
      }
      scheduleQuiet();
    }
  });
  try {
    observer.observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: SEMANTIC_ATTRS, characterData: true });
    observeShadowTree(document);
  } catch {
    finish('observe_failed');
    return;
  }
  maxTimer = setTimeout(() => finish('max_timeout'), ${mMs});
  const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : fn => setTimeout(fn, 16);
  if (FAST_CONVERGE) {
    fastFallback = setTimeout(() => { if (!settled && !sawMutation) finish('fast_quiet'); }, ${fastFallbackMs});
    if (!(document && document.hidden)) {
      raf(() => {
        if (settled || sawMutation) return;
        raf(() => {
          if (!settled && !sawMutation) finish('fast_quiet');
        });
      });
    }
  } else {
    const startQuiet = () => {
      if (settled) return;
      clearTimeout(rafFallback);
      if (!quietTimer) scheduleQuiet();
    };
    if (typeof requestAnimationFrame === 'function' && !(document && document.hidden)) {
      rafFallback = setTimeout(startQuiet, 32);
      requestAnimationFrame(startQuiet);
    } else {
      rafFallback = setTimeout(startQuiet, 16);
    }
  }
})`;
}
const QUIET_SCRIPT = buildStaticQuietScript({ quietMs: 80, maxMs: 450, fastConverge: false, returnObject: false });
const QUIET_SCRIPT_V2 = buildStaticQuietScript({ quietMs: 120, maxMs: 600, fastConverge: false, returnObject: true });
const QUIET_SCRIPT_L1 = buildStaticQuietScript({ quietMs: 100, maxMs: 450, fastConverge: true, returnObject: true });

const EDIT_KIND = `function () {
  const flatParent = node => {
    if (!node) return null;
    if (node.assignedSlot) return node.assignedSlot;
    if (node.parentElement) return node.parentElement;
    const pn = node.parentNode;
    if (pn && pn.nodeType === 11 && pn.host) return pn.host;
    return node.host ?? null;
  };
  const isDisabledDeep = start => {
    let cur = start && start.nodeType === 1 ? start : flatParent(start);
    for (let d = 0; cur && cur.nodeType === 1 && d < 32; d++, cur = flatParent(cur)) {
      if (cur.disabled === true ||
          (typeof cur.matches === 'function' && cur.matches(':disabled')) ||
          cur.getAttribute?.('aria-disabled') === 'true') return true;
    }
    return Boolean(typeof start?.closest === 'function' && start.closest(':disabled, [aria-disabled="true"]'));
  };
  if (isDisabledDeep(this)) return 'disabled';
  const tag = String(this.tagName || '').toUpperCase();
  if (tag === 'SELECT') return 'select';
  if (tag === 'TEXTAREA') {
    if (this.readOnly || this.getAttribute?.('aria-readonly') === 'true') return 'readonly';
    const cls = typeof this.className === 'string' ? this.className : '';
    const isProxy = /\b(?:inputarea|ace_text-input|xterm-helper-textarea)\b/.test(cls) ||
      Boolean(typeof this.closest === 'function' && this.closest('.monaco-editor, .CodeMirror, .ace_editor, .xterm'));
    return isProxy ? 'editable' : 'text';
  }
  if (tag === 'INPUT') {
    const type = (this.type || 'text').toLowerCase();
    if (type === 'checkbox' || type === 'radio') return type;
    if (type === 'file') return 'file';
    if (['button', 'submit', 'reset', 'image', 'hidden'].includes(type)) return 'other';
    if (this.readOnly || this.getAttribute?.('aria-readonly') === 'true') return 'readonly';
    if (['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range'].includes(type)) return 'value';
    return 'text';
  }
  if (this.getAttribute?.('aria-readonly') === 'true') return 'readonly';
  const isDesignMode = String(this.ownerDocument?.designMode || '').toLowerCase() === 'on';
  const ceAttr = this.getAttribute?.('contenteditable');
  const isContentEditable = this.isContentEditable === true || isDesignMode ||
    (ceAttr !== null && ceAttr !== undefined && String(ceAttr).toLowerCase() !== 'false');
  const role = String(this.getAttribute?.('role') || '').trim().toLowerCase();
  const autoComplete = String(this.getAttribute?.('aria-autocomplete') || '').trim().toLowerCase();
  const isEditableRole = role === 'textbox' || role === 'searchbox' ||
    (role === 'combobox' && (isContentEditable || autoComplete === 'inline' || autoComplete === 'list' || autoComplete === 'both'));
  return (isContentEditable || isEditableRole) ? 'editable' : 'other';
}`;

const DISABLED = `function () {
  const flatParent = node => {
    if (!node) return null;
    if (node.assignedSlot) return node.assignedSlot;
    if (node.parentElement) return node.parentElement;
    const pn = node.parentNode;
    if (pn && pn.nodeType === 11 && pn.host) return pn.host;
    return node.host ?? null;
  };
  const element = this && this.nodeType === 1 ? this : flatParent(this);
  for (let cur = element, d = 0; cur && cur.nodeType === 1 && d < 32; d++, cur = flatParent(cur)) {
    if (cur.disabled === true ||
        (typeof cur.matches === 'function' && cur.matches(':disabled')) ||
        cur.getAttribute?.('aria-disabled') === 'true') return true;
  }
  return Boolean(element?.closest?.(':disabled, [aria-disabled="true"]'));
}`;

const OPTION_PICK = `function () {
  const element = this.nodeType === 1 ? this : this.parentElement;
  const option = element?.closest('option'), select = option?.closest('select');
  if (!option || !select || select.multiple || select.size > 1) return null;
  if (option.disabled || option.closest('optgroup')?.disabled || select.matches(':disabled')) return { disabled: option.text.trim() };
  if (select.selectedIndex !== option.index) {
    select.selectedIndex = option.index;
    select.dispatchEvent(new Event('input', { bubbles: true })); select.dispatchEvent(new Event('change', { bubbles: true }));
  }
  const chosenLabel = (option.label || option.text || '').trim();
  return { chose: chosenLabel, label: chosenLabel };
}`;

const LABEL_CONTROL = `function () {
  const element = this.nodeType === 1 ? this : this.parentElement;
  if (!element || /^(INPUT|TEXTAREA|SELECT)$/.test(element.tagName) || element.isContentEditable) return null;
  return element.closest('label')?.control ?? null;
}`;

const SELECT_ALL = `function () {
  if (typeof this.select === 'function') { this.select(); return; }
  const range = document.createRange(); range.selectNodeContents(this);
  const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
}`;

// Serialized into fixed CDP, workflow and BiDi operations. Keep it self-contained.
// Match once per option, not once per key: the same node may satisfy both keys.
function selectOption(wanted, matchBy = 'auto') {
  if (!['auto', 'label', 'value'].includes(matchBy) || typeof wanted !== 'string')
    return { ok: false, reason: 'invalid_arguments' };
  const options = Array.from(this.options);
  const label = o => (o.label || o.text || '').trim();
  const disabled = o => o.disabled || (o.parentElement?.tagName === 'OPTGROUP' && o.parentElement.disabled);
  const failure = (reason, option) => ({
    ok: false, reason,
    ...(option ? { disabled: [label(option)] } : {}),
    options: options.slice(0, 40).map(o => label(o) + (disabled(o) ? ' (disabled)' : ''))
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

  // Assigning select.value silently selects the first option with that value.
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
const SELECT_OPTION = selectOption.toString();

const ACCEPTS = `function (value) {
  if (this.tagName !== 'INPUT' || value === '' || !['number', 'date', 'time', 'datetime-local', 'month', 'week', 'color'].includes(this.type)) return true;
  const probe = document.createElement('input');
  probe.type = this.type;
  for (const attr of ['step', 'min', 'max']) {
    const v = this.getAttribute?.(attr);
    if (v !== null && v !== undefined && v !== '') probe.setAttribute(attr, v);
  }
  probe.value = value;
  if (!probe.value) return false;
  if (probe.value.toLowerCase() === value.toLowerCase()) return true;
  if (this.type === 'number') {
    const a = Number(probe.value), b = Number(value);
    return Number.isFinite(a) && Number.isFinite(b) && a === b;
  }
  if (this.type === 'time' || this.type === 'datetime-local') {
    const stripZeroSec = s => String(s).replace(/:00(\\.0+)?$/, '');
    return stripZeroSec(probe.value.toLowerCase()) === stripZeroSec(value.toLowerCase());
  }
  return false;
}`;

const SET_VALUE = `function (value) {
  const proto = this.tagName === 'TEXTAREA' && typeof HTMLTextAreaElement !== 'undefined'
    ? HTMLTextAreaElement.prototype
    : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  const prev = this.value;
  if (setter) setter.call(this, value);
  else this.value = value;
  try { this._valueTracker?.setValue?.(prev); } catch {}
  const inputEvent = typeof InputEvent === 'function'
    ? new InputEvent('input', { bubbles: true, composed: true, data: value, inputType: 'insertReplacementText' })
    : new Event('input', { bubbles: true, composed: true });
  this.dispatchEvent(inputEvent);
  this.dispatchEvent(new Event('change', { bubbles: true }));
  return this.value;
}`;

const VERIFY_FOCUS_TARGET = `function () {
  if (!this || this.nodeType !== 1 || !this.isConnected) return { ok: false, reason: 'target_missing' };
  const flatParent = node => {
    if (!node) return null;
    if (node.assignedSlot) return node.assignedSlot;
    if (node.parentElement) return node.parentElement;
    const pn = node.parentNode;
    if (pn && pn.nodeType === 11 && pn.host) return pn.host;
    return node.host ?? null;
  };
  let disabledDeep = false;
  for (let cur = this, d = 0; cur && cur.nodeType === 1 && d < 32; d++, cur = flatParent(cur)) {
    if (cur.disabled === true ||
        (typeof cur.matches === 'function' && cur.matches(':disabled')) ||
        cur.getAttribute?.('aria-disabled') === 'true') {
      disabledDeep = true;
      break;
    }
  }
  if (disabledDeep || Boolean(typeof this.closest === 'function' && this.closest(':disabled, [aria-disabled="true"]'))) {
    return { ok: false, reason: 'control_disabled' };
  }
  const tag = String(this.tagName || '').toUpperCase();
  const type = tag === 'INPUT' ? String(this.type || this.getAttribute?.('type') || 'text').toLowerCase() : '';
  const isDesignMode = String(this.ownerDocument?.designMode || '').toLowerCase() === 'on';
  const ceAttr = this.getAttribute?.('contenteditable');
  const isContentEditable = this.isContentEditable === true || isDesignMode ||
    (ceAttr !== null && ceAttr !== undefined && String(ceAttr).toLowerCase() !== 'false');
  const role = String(this.getAttribute?.('role') || '').trim().toLowerCase();
  const autoComplete = String(this.getAttribute?.('aria-autocomplete') || '').trim().toLowerCase();
  const isEditableRole = role === 'textbox' || role === 'searchbox' ||
    (role === 'combobox' && (isContentEditable || autoComplete === 'inline' || autoComplete === 'list' || autoComplete === 'both'));
  const editable = isContentEditable ||
    isEditableRole ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    (tag === 'INPUT' && !['button', 'submit', 'reset', 'image', 'hidden', 'file'].includes(type));
  if (!editable) return { ok: false, reason: 'not_editable', inputType: type || undefined };
  if (this.readOnly === true || this.getAttribute?.('aria-readonly') === 'true') {
    return { ok: false, reason: 'control_readonly', inputType: type || undefined };
  }
  const ac = String(this.getAttribute?.('autocomplete') ?? this.autocomplete ?? '').toLowerCase();
  let textSecurity = '';
  if (typeof getComputedStyle === 'function') {
    try {
      const cs = getComputedStyle(this);
      textSecurity = String(cs?.webkitTextSecurity || cs?.getPropertyValue?.('-webkit-text-security') || '').trim().toLowerCase();
    } catch {}
  }
  const metaParts = [];
  const pushMeta = raw => {
    const s = String(raw || '').replace(/\\s+/g, ' ').trim();
    if (s) metaParts.push(s.slice(0, 160));
  };
  pushMeta(this.getAttribute?.('name'));
  pushMeta(this.getAttribute?.('id'));
  pushMeta(this.getAttribute?.('aria-label'));
  pushMeta(this.getAttribute?.('placeholder'));
  pushMeta(this.getAttribute?.('title'));
  pushMeta(this.getAttribute?.('data-testid'));
  try {
    const labelledBy = String(this.getAttribute?.('aria-labelledby') || '').trim();
    if (labelledBy) {
      const rootNode = typeof this.getRootNode === 'function' ? this.getRootNode() : null;
      const docNode = this.ownerDocument || (typeof document !== 'undefined' ? document : null);
      for (const refId of labelledBy.split(/\\s+/).slice(0, 4)) {
        const refEl = (rootNode && typeof rootNode.getElementById === 'function' ? rootNode.getElementById(refId) : null) ||
          (docNode && typeof docNode.getElementById === 'function' ? docNode.getElementById(refId) : null);
        if (refEl) pushMeta(refEl.textContent);
      }
    }
  } catch {}
  try {
    if (this.labels && this.labels.length) {
      for (const lbl of Array.from(this.labels).slice(0, 3)) pushMeta(lbl?.textContent);
    } else {
      const wrapLabel = typeof this.closest === 'function' ? this.closest('label') : null;
      if (wrapLabel) pushMeta(wrapLabel.textContent);
    }
  } catch {}
  const maxLen = Number(this.getAttribute?.('maxlength') ?? this.maxLength ?? -1);
  if (tag === 'INPUT' && maxLen === 1) {
    try {
      const group = this.closest?.('fieldset, [role="group"], form, div');
      if (group) {
        pushMeta(group.getAttribute?.('aria-label'));
        pushMeta(group.getAttribute?.('id'));
        pushMeta(group.getAttribute?.('data-testid'));
        if (typeof group.className === 'string') pushMeta(group.className);
      }
    } catch {}
  }
  const metaHints = metaParts.join(' ');
  const inputMode = String(this.getAttribute?.('inputmode') || '').toLowerCase();
  const isPublicConfirmWord = (() => {
    if (tag !== 'INPUT' || (type && type !== 'text') || (textSecurity && textSecurity !== 'none')) return false;
    if (/(?:登录|登陆|支付|交易|取款|提现|动态|一次性|安全|临时|解锁|管理|主|根|邮箱|账户|账号|银行|手机|短信|双因素|二次验证|掩码|私密|秘密|访问|授权)口令/.test(metaHints)) return false;
    const isBlockedAcronym = w => /^(?:OTP|PIN|CVV|CVC|SMS|MFA|2FA|TOTP|PWD|PASS|TOKEN|KEY|SECRET|CODE|AUTH|JWT|API)$/.test(w);
    const checkPrompt = raw => {
      if (!raw) return false;
      const mZh = /(?:请输入|输入|键入|填写|打入)\\s*[「『"'\\x60《【\\[]?\\s*([A-Z][A-Z0-9_-]{2,24})\\s*[」』"'\\x60》】\\]]?/.exec(raw);
      if (mZh && !isBlockedAcronym(mZh[1])) return true;
      const mEn = /(?:[Tt][Yy][Pp][Ee]|[Ee][Nn][Tt][Ee][Rr]|[Ii][Nn][Pp][Uu][Tt])\\s+["'\\x60]?([A-Z][A-Z0-9_-]{2,24})["'\\x60]?(?:\\s+(?:[Tt][Oo]\\s+[Cc][Oo][Nn][Ff][Ii][Rr][Mm]|[Bb][Ee][Ll][Oo][Ww]|[Hh][Ee][Rr][Ee])|$)/.exec(raw);
      if (mEn && !isBlockedAcronym(mEn[1])) return true;
      return false;
    };
    const ph = String(this.getAttribute?.('placeholder') || '');
    if (checkPrompt(ph)) return true;
    try {
      const dlg = typeof this.closest === 'function'
        ? this.closest('[role="dialog"],[role="alertdialog"],dialog,.modal,.ant-modal,.el-dialog')
        : null;
      if (dlg) {
        const dlgText = String(dlg.innerText || dlg.textContent || '').replace(/\\s+/g, ' ').slice(0, 600);
        if (checkPrompt(dlgText)) return true;
      }
    } catch {}
    return false;
  })();
  const isOtpField = /(?:^|\\s)one-time-code(?:\\s|$)/i.test(ac) ||
    /(?:^|[^a-z0-9])(?:otp|one[-_ ]?time|totp|2fa|mfa|verification[-_ ]?code|security[-_ ]?code|auth[-_ ]?code|sms[-_ ]?code|passcode|pin)(?=$|[^a-z0-9])|验证码|动态码|校验码/i.test(metaHints) ||
    (/口令/.test(metaHints) && !isPublicConfirmWord) ||
    ((inputMode === 'numeric' || inputMode === 'tel' || type === 'tel' || type === 'number') && maxLen > 0 && maxLen <= 8 && /(?:^|[^a-z0-9])(?:code|verify|sms|2fa|mfa|auth|otp|pin)(?=$|[^a-z0-9])|校验|验证/i.test(metaHints));
  const isPaymentField = /(?:^|\\s)(?:cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year|cc-name)(?:\\s|$)/i.test(ac) ||
    /(?:^|[^a-z0-9])(?:cvv|cvc|cc[-_ ]?number|cc[-_ ]?csc|credit[-_ ]?card|card[-_ ]?number)(?=$|[^a-z0-9])|安全码|卡号/i.test(metaHints);
  const sensitive = type === 'password' ||
    Boolean(textSecurity && textSecurity !== 'none') ||
    isOtpField ||
    isPaymentField ||
    /(?:^|\\s)(?:current-password|new-password|webauthn)(?:\\s|$)/i.test(ac) ||
    /(?:^|[^a-z0-9])(?:password|passwd|pwd|secret|token|api[-_ ]?key|access[-_ ]?key|private[-_ ]?key|seed[-_ ]?phrase|recovery[-_ ]?phrase)(?=$|[^a-z0-9])|密码|密钥|私钥|助记词/i.test(metaHints);
  let cur = this;
  let root = typeof cur.getRootNode === 'function' ? cur.getRootNode() : (typeof document !== 'undefined' ? document : null);
  let depth = 0;
  while (root && depth < 16) {
    depth += 1;
    const active = 'activeElement' in root ? root.activeElement : null;
    const match = active === cur || Boolean(cur === this && (isContentEditable || isEditableRole) && active && typeof this.contains === 'function' && this.contains(active));
    if (!match) {
      return { ok: false, reason: 'focus_mismatch', tag: tag.toLowerCase(), inputType: type || undefined, ...(role ? { role } : {}), sensitive, isOtpField, isPaymentField };
    }
    if (root.host) {
      cur = root.host;
      root = typeof cur.getRootNode === 'function' ? cur.getRootNode() : (typeof document !== 'undefined' ? document : null);
    } else {
      break;
    }
  }
  return { ok: true, tag: tag.toLowerCase(), inputType: type || undefined, ...(role ? { role } : {}), editable: true, focused: true, sensitive, isOtpField, isPaymentField };
}`;

const EXTRACT_ARTICLE = `function () {
  const rootEl = (this && this.nodeType === 1) ? this : (typeof document !== 'undefined' ? (document.body || document.documentElement) : null);
  if (!rootEl) return { ok: false, title: '', text: '', truncated: false, untrustedPageText: true, hiddenStrippedCount: 0, invisibleCharsStrippedCount: 0 };
  const MAX_CHARS = 24000;
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'IFRAME', 'OBJECT', 'EMBED', 'NAV', 'HEADER', 'FOOTER', 'ASIDE', 'FORM', 'INPUT', 'TEXTAREA', 'SELECT', 'BUTTON']);
  const BLOCK_TAGS = new Set(['ARTICLE', 'MAIN', 'SECTION', 'DIV', 'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE', 'TABLE', 'THEAD', 'TBODY', 'TR', 'DL', 'DT', 'DD', 'FIGURE', 'FIGCAPTION', 'DETAILS', 'SUMMARY']);
  const NAMED_COLORS = {
    transparent: [0, 0, 0, 0], black: [0, 0, 0, 1], white: [255, 255, 255, 1],
    red: [255, 0, 0, 1], green: [0, 128, 0, 1], blue: [0, 0, 255, 1],
    gray: [128, 128, 128, 1], grey: [128, 128, 128, 1], silver: [192, 192, 192, 1],
    yellow: [255, 255, 0, 1], cyan: [0, 255, 255, 1], aqua: [0, 255, 255, 1],
    magenta: [255, 0, 255, 1], fuchsia: [255, 0, 255, 1], navy: [0, 0, 128, 1],
    maroon: [128, 0, 0, 1], purple: [128, 0, 128, 1], olive: [128, 128, 0, 1],
    teal: [0, 128, 128, 1], lime: [0, 255, 0, 1]
  };
  const parseRgba = str => {
    const s = String(str || '').trim().toLowerCase();
    if (!s) return null;
    if (Object.prototype.hasOwnProperty.call(NAMED_COLORS, s)) {
      const c = NAMED_COLORS[s];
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
          a: hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1
        };
      }
      if (hex.length === 6 || hex.length === 8) {
        return {
          r: parseInt(hex.slice(0, 2), 16),
          g: parseInt(hex.slice(2, 4), 16),
          b: parseInt(hex.slice(4, 6), 16),
          a: hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1
        };
      }
      return null;
    }
    const m = /^rgba?\\(\\s*([^)]+)\\s*\\)$/.exec(s);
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
      chs = sp[0].split(/\\s+/).filter(Boolean);
      if (chs.length !== 3) return null;
      aTok = sp[1];
    }
    const vals = chs.map(t => t.endsWith('%') ? (parseFloat(t) / 100) * 255 : parseFloat(t));
    const a = aTok === undefined || aTok === '' ? 1 : (aTok.endsWith('%') ? parseFloat(aTok) / 100 : parseFloat(aTok));
    if (vals.some(v => !Number.isFinite(v)) || !Number.isFinite(a)) return null;
    return {
      r: Math.min(255, Math.max(0, vals[0])),
      g: Math.min(255, Math.max(0, vals[1])),
      b: Math.min(255, Math.max(0, vals[2])),
      a: Math.min(1, Math.max(0, a))
    };
  };
  const emojiRe = /\\p{Extended_Pictographic}/u;
  const sanitizeInvisible = input => {
    const raw = String(input ?? '');
    if (!raw) return { text: '', strippedCount: 0 };
    let stripped = 0;
    const pass1 = [];
    for (const ch of raw) {
      const cp = ch.codePointAt(0);
      if (cp >= 0xe0000 && cp <= 0xe007f) { stripped++; continue; }
      if ((cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069) || cp === 0x200e || cp === 0x200f || cp === 0x061c) {
        stripped++; continue;
      }
      if (cp === 0x200b || cp === 0x200c || cp === 0x2060 || cp === 0xfeff || cp === 0x00ad || (cp >= 0x2061 && cp <= 0x2064) || cp === 0x180e || cp === 0x034f) {
        stripped++; continue;
      }
      pass1.push(ch);
    }
    const out = [];
    for (let i = 0; i < pass1.length; i++) {
      const ch = pass1[i];
      if (ch === '\\u200d') {
        const right = i + 1 < pass1.length ? pass1[i + 1] : '';
        let leftIdx = i - 1;
        let skipped = 0;
        while (leftIdx >= 0 && skipped < 2) {
          const lcp = pass1[leftIdx].codePointAt(0);
          if (lcp !== 0xfe0f && !(lcp >= 0x1f3fb && lcp <= 0x1f3ff)) break;
          leftIdx--; skipped++;
        }
        if (right && emojiRe.test(right) && leftIdx >= 0 && emojiRe.test(pass1[leftIdx])) {
          out.push(ch);
        } else {
          stripped++;
        }
      } else {
        out.push(ch);
      }
    }
    return { text: stripped === 0 ? raw : out.join(''), strippedCount: stripped };
  };
  const parseScaleFactor = tok => {
    const s = String(tok || '').trim();
    if (!s) return null;
    if (s.endsWith('%')) {
      const p = parseFloat(s.slice(0, -1));
      return Number.isFinite(p) ? p / 100 : null;
    }
    const n = parseFloat(s);
    return Number.isFinite(n) ? n : null;
  };
  const isZeroScaleTransform = (transform, scaleProp) => {
    const scaleRaw = String(scaleProp || '').trim().toLowerCase();
    if (scaleRaw && scaleRaw !== 'none') {
      const sp = scaleRaw.split(/\\s+/).filter(Boolean).slice(0, 2);
      for (let i = 0; i < sp.length; i++) {
        const f = parseScaleFactor(sp[i]);
        if (f !== null && Math.abs(f) < 1e-3) return true;
      }
    }
    const raw = String(transform || '').trim().toLowerCase();
    if (!raw || raw === 'none') return false;
    const matrixRe = /\\bmatrix\\(\\s*([^)]+)\\s*\\)/g;
    let m;
    while ((m = matrixRe.exec(raw)) !== null) {
      const nums = m[1].split(/[,\\s]+/).filter(Boolean).map(parseFloat);
      if (nums.length === 6 && nums.every(Number.isFinite)) {
        if (Math.hypot(nums[0], nums[1]) < 1e-3 || Math.hypot(nums[2], nums[3]) < 1e-3) return true;
      }
    }
    const matrix3dRe = /\\bmatrix3d\\(\\s*([^)]+)\\s*\\)/g;
    while ((m = matrix3dRe.exec(raw)) !== null) {
      const nums = m[1].split(/[,\\s]+/).filter(Boolean).map(parseFloat);
      if (nums.length === 16 && nums.every(Number.isFinite)) {
        if (Math.hypot(nums[0], nums[1], nums[2]) < 1e-3 || Math.hypot(nums[4], nums[5], nums[6]) < 1e-3) return true;
      }
    }
    const scaleRe = /\\b(scale3d|scalex|scaley|scale)\\(\\s*([^)]+)\\s*\\)/g;
    while ((m = scaleRe.exec(raw)) !== null) {
      const fn = m[1];
      const parts = m[2].split(/[,\\s]+/).filter(Boolean);
      const limit = fn === 'scalex' || fn === 'scaley' ? 1 : Math.min(2, parts.length);
      for (let i = 0; i < limit; i++) {
        const f = parseScaleFactor(parts[i]);
        if (f !== null && Math.abs(f) < 1e-3) return true;
      }
    }
    return false;
  };
  const nextAncestor = node => {
    if (!node) return null;
    if (node.assignedSlot) return node.assignedSlot;
    if (node.parentElement) return node.parentElement;
    const pn = node.parentNode;
    if (pn && pn.nodeType === 11 && pn.host) return pn.host;
    return null;
  };
  const hasLayoutRoot = (() => {
    try {
      const docEl = typeof document !== 'undefined' ? document.documentElement : null;
      if (!docEl || typeof docEl.getBoundingClientRect !== 'function') return false;
      const dr = docEl.getBoundingClientRect();
      return Boolean(dr && dr.width > 0);
    } catch {
      return false;
    }
  })();
  const styleCache = new WeakMap();
  const rectCache = new WeakMap();
  const hiddenCache = new WeakMap();
  const getStyle = el => {
    if (!el || el.nodeType !== 1 || typeof getComputedStyle !== 'function') return null;
    if (styleCache.has(el)) return styleCache.get(el);
    let cs = null;
    try { cs = getComputedStyle(el); } catch { cs = null; }
    styleCache.set(el, cs);
    return cs;
  };
  const getRect = el => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return null;
    if (rectCache.has(el)) return rectCache.get(el);
    let r = null;
    try { r = el.getBoundingClientRect(); } catch { r = null; }
    rectCache.set(el, r);
    return r;
  };
  const defaultRootBg = (() => {
    let dark = false;
    try {
      const docEl = typeof document !== 'undefined' ? document.documentElement : null;
      const cs = docEl ? getStyle(docEl) : null;
      if (cs) dark = /\\bdark\\b/i.test(String(cs.colorScheme || ''));
    } catch {}
    return dark ? null : { r: 255, g: 255, b: 255, a: 1 };
  })();
  const computeRootContext = start => {
    let ancestorHidden = false;
    let bg = null;
    let cur = nextAncestor(start);
    let steps = 0;
    while (cur && cur.nodeType === 1 && steps < 48) {
      steps++;
      if (!ancestorHidden) {
        if (cur.hidden === true || cur.getAttribute?.('aria-hidden') === 'true') {
          ancestorHidden = true;
        } else {
          const cs = getStyle(cur);
          if (cs) {
            if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') ancestorHidden = true;
            else {
              const op = parseFloat(cs.opacity);
              if (Number.isFinite(op) && op <= 0.02) ancestorHidden = true;
              else if (isZeroScaleTransform(cs.transform, cs.scale)) ancestorHidden = true;
            }
          }
        }
      }
      if (!bg && steps <= 24) {
        const cs = getStyle(cur);
        const parsed = cs ? parseRgba(cs.backgroundColor) : null;
        if (parsed && parsed.a > 0.02) bg = parsed;
      }
      if (ancestorHidden && bg) break;
      cur = nextAncestor(cur);
    }
    return { ancestorHidden, inheritedBg: bg || defaultRootBg };
  };
  const evalNodeVisibility = (el, inheritedBg) => {
    if (!el || el.nodeType !== 1) return { hidden: true, effectiveBg: inheritedBg };
    if (el.hidden === true || el.getAttribute?.('aria-hidden') === 'true') {
      hiddenCache.set(el, true);
      return { hidden: true, effectiveBg: inheritedBg };
    }
    const cs = getStyle(el);
    if (!cs) {
      hiddenCache.set(el, false);
      return { hidden: false, effectiveBg: inheritedBg };
    }
    const ownBg = parseRgba(cs.backgroundColor);
    const effectiveBg = (ownBg && ownBg.a > 0.02) ? ownBg : inheritedBg;
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') {
      hiddenCache.set(el, true);
      return { hidden: true, effectiveBg };
    }
    const opacity = parseFloat(cs.opacity);
    if (Number.isFinite(opacity) && opacity <= 0.02) {
      hiddenCache.set(el, true);
      return { hidden: true, effectiveBg };
    }
    if (isZeroScaleTransform(cs.transform, cs.scale)) {
      hiddenCache.set(el, true);
      return { hidden: true, effectiveBg };
    }
    const fontSize = parseFloat(cs.fontSize);
    if (Number.isFinite(fontSize) && fontSize < 1) {
      hiddenCache.set(el, true);
      return { hidden: true, effectiveBg };
    }
    const overflowCombined = String(cs.overflow || '') + ' ' + String(cs.overflowX || '') + ' ' + String(cs.overflowY || '');
    const overflowHidden = /hidden|clip/i.test(overflowCombined);
    if (overflowHidden || hasLayoutRoot) {
      const rect = getRect(el);
      if (overflowHidden && rect && rect.width <= 1 && rect.height <= 1) {
        hiddenCache.set(el, true);
        return { hidden: true, effectiveBg };
      }
      const tagName = String(el.tagName || '').toUpperCase();
      if (hasLayoutRoot && cs.display !== 'contents' && tagName !== 'BR' && rect && (rect.width < 0.5 || rect.height < 0.5)) {
        if (overflowHidden) {
          hiddenCache.set(el, true);
          return { hidden: true, effectiveBg };
        }
        const textVal = String(el.textContent ?? '').trim();
        if (textVal.length > 0) {
          const kids = el.children || [];
          let hasVisibleChild = false;
          for (let i = 0; i < kids.length; i++) {
            const cr = getRect(kids[i]);
            if (cr && cr.width >= 0.5 && cr.height >= 0.5) { hasVisibleChild = true; break; }
          }
          if (!hasVisibleChild) {
            hiddenCache.set(el, true);
            return { hidden: true, effectiveBg };
          }
        }
      }
    }
    const clipPath = String(cs.clipPath || '').trim().toLowerCase().replace(/\\s+/g, ' ');
    if (clipPath && clipPath !== 'none') {
      const im = /^inset\\(\\s*([^)]+)\\)/.exec(clipPath);
      if (im && im[1].split(/\\s+/).some(t => t.endsWith('%') && parseFloat(t) >= 50)) {
        hiddenCache.set(el, true);
        return { hidden: true, effectiveBg };
      }
      if (/^circle\\(\\s*0(?:px|%|em|rem)?(?:\\s|$|\\))/.test(clipPath) ||
          /^ellipse\\(\\s*0(?:px|%|em|rem)?[\\s,]+0(?:px|%|em|rem)?/.test(clipPath) ||
          /^polygon\\(\\s*(?:0(?:px|%)?\\s+0(?:px|%)?\\s*,?\\s*){2,}\\)$/.test(clipPath)) {
        hiddenCache.set(el, true);
        return { hidden: true, effectiveBg };
      }
    }
    if (overflowHidden) {
      const clip = String(cs.clip || '').trim().toLowerCase();
      const cm = /^rect\\(\\s*(-?\\d+(?:\\.\\d+)?)(?:px)?[,\\s]+(-?\\d+(?:\\.\\d+)?)(?:px)?[,\\s]+(-?\\d+(?:\\.\\d+)?)(?:px)?[,\\s]+(-?\\d+(?:\\.\\d+)?)(?:px)?\\s*\\)$/.exec(clip);
      if (cm && (parseFloat(cm[2]) - parseFloat(cm[4]) <= 1) && (parseFloat(cm[3]) - parseFloat(cm[1]) <= 1)) {
        hiddenCache.set(el, true);
        return { hidden: true, effectiveBg };
      }
    }
    const left = parseFloat(cs.left);
    const top = parseFloat(cs.top);
    const textIndent = parseFloat(cs.textIndent);
    if ((Number.isFinite(left) && left <= -9000) || (Number.isFinite(top) && top <= -9000) || (Number.isFinite(textIndent) && textIndent <= -9000)) {
      hiddenCache.set(el, true);
      return { hidden: true, effectiveBg };
    }
    const fg = parseRgba(cs.color);
    if (fg && fg.a <= 0.02) {
      hiddenCache.set(el, true);
      return { hidden: true, effectiveBg };
    }
    if (fg && effectiveBg && effectiveBg.a > 0.02) {
      const effR = fg.r * fg.a + effectiveBg.r * (1 - fg.a);
      const effG = fg.g * fg.a + effectiveBg.g * (1 - fg.a);
      const effB = fg.b * fg.a + effectiveBg.b * (1 - fg.a);
      if (Math.hypot(effR - effectiveBg.r, effG - effectiveBg.g, effB - effectiveBg.b) < 8) {
        hiddenCache.set(el, true);
        return { hidden: true, effectiveBg };
      }
    }
    hiddenCache.set(el, false);
    return { hidden: false, effectiveBg };
  };
  const iterChildren = node => {
    const out = [];
    if (!node) return out;
    if (node.tagName === 'SLOT' && typeof node.assignedNodes === 'function') {
      const assigned = node.assignedNodes({ flatten: true });
      if (assigned && assigned.length) {
        for (let i = 0; i < assigned.length; i++) out.push(assigned[i]);
        return out;
      }
    }
    if (node.shadowRoot && node.shadowRoot.childNodes && node.shadowRoot.childNodes.length) {
      const srNodes = node.shadowRoot.childNodes;
      for (let i = 0; i < srNodes.length; i++) out.push(srNodes[i]);
    }
    const cn = node.childNodes;
    if (cn && cn.length) {
      for (let i = 0; i < cn.length; i++) out.push(cn[i]);
    } else if (node.children && node.children.length) {
      for (let i = 0; i < node.children.length; i++) out.push(node.children[i]);
    }
    return out;
  };
  let hiddenStrippedCount = 0;
  let invisibleCharsStrippedCount = 0;
  const countedHidden = new Set();
  const markHidden = el => {
    if (!el || countedHidden.has(el)) return;
    countedHidden.add(el);
    hiddenStrippedCount++;
  };
  const cleanText = (raw, countInvisible = false) => {
    const san = sanitizeInvisible(raw);
    if (countInvisible) invisibleCharsStrippedCount += san.strippedCount;
    return san.text.replace(/[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f]/g, ' ').replace(/[ \\t]+/g, ' ').replace(/\\n{3,}/g, '\\n\\n').trim();
  };
  const CANDIDATE_TAGS = new Set(['ARTICLE', 'MAIN', 'SECTION', 'DIV']);
  const PARA_TAGS = new Set(['P', 'LI', 'PRE', 'BLOCKQUOTE']);
  const rootCtx = computeRootContext(rootEl);
  let best = rootEl;
  let bestScore = -1;
  let candidateCount = 0;
  const MAX_CANDIDATES = 240;
  const aggregate = (node, inheritedBg, inLink) => {
    if (!node) return { textLen: 0, linkLen: 0, paraCount: 0 };
    if (node.nodeType === 3) {
      const len = cleanText(node.nodeValue ?? node.textContent ?? '', false).length;
      return { textLen: len, linkLen: inLink ? len : 0, paraCount: 0 };
    }
    if (node.nodeType !== 1) return { textLen: 0, linkLen: 0, paraCount: 0 };
    const tag = String(node.tagName || '').toUpperCase();
    if (SKIP_TAGS.has(tag)) return { textLen: 0, linkLen: 0, paraCount: 0 };
    const vis = evalNodeVisibility(node, inheritedBg);
    if (vis.hidden) return { textLen: 0, linkLen: 0, paraCount: 0 };
    if (tag === 'BR') return { textLen: 0, linkLen: 0, paraCount: 0 };
    const nextInLink = inLink || tag === 'A';
    const kids = iterChildren(node);
    let textLen = 0;
    let linkLen = 0;
    let paraCount = PARA_TAGS.has(tag) ? 1 : 0;
    if (kids.length > 0) {
      for (let i = 0; i < kids.length; i++) {
        const sub = aggregate(kids[i], vis.effectiveBg, nextInLink);
        textLen += sub.textLen;
        linkLen += sub.linkLen;
        paraCount += sub.paraCount;
      }
    } else {
      const len = cleanText(node.innerText ?? node.textContent ?? '', false).length;
      textLen = len;
      linkLen = nextInLink ? len : 0;
    }
    const role = String(node.getAttribute?.('role') || '').toLowerCase();
    const isCandidate = node === rootEl || ((CANDIDATE_TAGS.has(tag) || role === 'main') && candidateCount < MAX_CANDIDATES);
    if (isCandidate) {
      if (node !== rootEl) candidateCount++;
      let score = 0;
      if (textLen >= 40) {
        const linkDensity = linkLen / Math.max(1, textLen);
        if (linkDensity <= 0.65) {
          const tagBonus = (tag === 'ARTICLE' || tag === 'MAIN' || role === 'main') ? 1.5 : 1;
          score = Math.round(textLen * (1 - linkDensity) * tagBonus + paraCount * 25);
        }
      }
      if (score > bestScore) {
        best = node;
        bestScore = score;
      }
    }
    return { textLen, linkLen, paraCount };
  };
  if (rootCtx.ancestorHidden) {
    hiddenCache.set(rootEl, true);
  } else {
    aggregate(rootEl, rootCtx.inheritedBg, false);
  }
  const isCachedHidden = el => {
    if (!el || el.nodeType !== 1) return true;
    if (hiddenCache.has(el)) return hiddenCache.get(el);
    return evalNodeVisibility(el, rootCtx.inheritedBg).hidden;
  };
  const collectVisibleText = (node, trackHidden) => {
    if (!node) return '';
    if (node.nodeType === 3) return String(node.nodeValue ?? node.textContent ?? '');
    if (node.nodeType !== 1) return '';
    const tag = String(node.tagName || '').toUpperCase();
    if (SKIP_TAGS.has(tag)) return '';
    if (isCachedHidden(node)) {
      if (trackHidden) markHidden(node);
      return '';
    }
    if (tag === 'BR') return '\\n';
    const kids = iterChildren(node);
    if (kids.length > 0) {
      let out = '';
      const hasRawChildNodes = Boolean((node.childNodes && node.childNodes.length) || (node.shadowRoot && node.shadowRoot.childNodes && node.shadowRoot.childNodes.length));
      for (let i = 0; i < kids.length; i++) {
        const part = collectVisibleText(kids[i], trackHidden);
        if (!part) continue;
        out += hasRawChildNodes ? part : ((out ? ' ' : '') + part);
      }
      return out;
    }
    return String(node.innerText ?? node.textContent ?? '');
  };
  const chunks = [];
  let charCount = 0;
  let truncated = false;
  const pushChunk = line => {
    const clean = cleanText(line, true);
    if (!clean) return;
    if (charCount + clean.length + 2 > MAX_CHARS) {
      const remain = Math.max(0, MAX_CHARS - charCount);
      if (remain > 0) chunks.push(clean.slice(0, remain));
      charCount = MAX_CHARS;
      truncated = true;
      return;
    }
    chunks.push(clean);
    charCount += clean.length + 2;
  };
  const walk = node => {
    if (!node || truncated) return;
    if (node.nodeType === 3) {
      pushChunk(node.nodeValue ?? node.textContent ?? '');
      return;
    }
    if (node.nodeType === 1) {
      const tag = String(node.tagName || '').toUpperCase();
      if (SKIP_TAGS.has(tag)) return;
      if (isCachedHidden(node)) { markHidden(node); return; }
      if (/^H[1-6]$/.test(tag)) {
        const lvl = Number(tag.slice(1));
        const body = cleanText(collectVisibleText(node, true), true);
        if (body) pushChunk('#'.repeat(lvl) + ' ' + body);
        return;
      }
      if (tag === 'P' || tag === 'LI' || tag === 'BLOCKQUOTE' || tag === 'PRE') {
        const prefix = tag === 'LI' ? '- ' : tag === 'BLOCKQUOTE' ? '> ' : '';
        const body = cleanText(collectVisibleText(node, true), true);
        if (body) pushChunk(prefix + body);
        return;
      }
      const kids = iterChildren(node);
      if (kids.length) {
        let hasBlockChild = false;
        for (let i = 0; i < kids.length; i++) {
          if (kids[i] && kids[i].nodeType === 1) {
            const childTag = String(kids[i].tagName || '').toUpperCase();
            if (BLOCK_TAGS.has(childTag) || SKIP_TAGS.has(childTag)) { hasBlockChild = true; break; }
          }
        }
        if (!hasBlockChild) {
          pushChunk(collectVisibleText(node, true));
          return;
        }
        for (let i = 0; i < kids.length && !truncated; i++) walk(kids[i]);
        return;
      }
      pushChunk(collectVisibleText(node, true));
    }
  };
  walk(best);
  if (!chunks.length) pushChunk(collectVisibleText(best, true));
  const title = cleanText(typeof document !== 'undefined' ? document.title : '', true);
  const text = chunks.join('\\n\\n');
  return { ok: true, title, text, length: text.length, truncated, untrustedPageText: true, hiddenStrippedCount, invisibleCharsStrippedCount };
}`;

// Strictly read-only WebMCP discovery probe: inspects tool metadata presence ONLY
// (imperative document/navigator.modelContext + declarative <form toolname="...">).
// Never invokes or executes any discovered modelContext tool or submits any form.
const WEB_MCP_PROBE = `async function () {
  const MAX_TOOLS = 32;
  const MAX_FIELDS_PER_TOOL = 20;
  const MAX_FORMS_SCAN = 64;
  const out = { detected: false, sources: [], toolCount: 0, toolNames: [], tools: [], readOnly: true, autoInvokeAllowed: false };
  const seen = new Set();
  const sourceSet = new Set();
  const SECRET_RE = /(?:bearer\\s+[a-z0-9._-]{8,}|eyJ[a-z0-9_-]{8,}\\.[a-z0-9_-]{6,}|(?:sk|pk|ghp|gho|github_pat|xoxb|xoxp|AIza)[_-]?[a-z0-9_-]{8,}|(?:password|passwd|otp|verification\\s*code|passcode|token|secret|api[_-]?key|验证码|密码|口令)\\s*[:=：]\\s*[^\\s,;，；]{4,}|\\b[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}\\b)/gi;
  const SENSITIVE_FIELD_RE = /(?:^|[^a-z0-9])(?:password|passwd|pwd|passcode|otp|one[-_ ]?time|totp|2fa|mfa|verification[-_ ]?code|security[-_ ]?code|pin|cvv|cvc|cc[-_ ]?number|cc[-_ ]?csc|credit[-_ ]?card|card[-_ ]?number|secret|token|api[-_ ]?key|access[-_ ]?key|private[-_ ]?key)(?=$|[^a-z0-9])|密码|验证码|动态码|安全码|卡号|密钥|口令/i;
  const SENSITIVE_AC_RE = /^(?:current-password|new-password|one-time-code|webauthn|cc-.*)$/i;
  const cleanText = (raw, maxLen) => {
    if (typeof raw !== 'string') return '';
    return raw.replace(/[\\x00-\\x1f\\x7f]/g, ' ').replace(/\\s+/g, ' ').trim().replace(SECRET_RE, '[redacted]').slice(0, maxLen);
  };
  const addSource = label => {
    if (label && !sourceSet.has(label)) {
      sourceSet.add(label);
      out.sources.push(label);
    }
  };
  const sanitizeSchemaObject = rawSchema => {
    if (!rawSchema || typeof rawSchema !== 'object' || Array.isArray(rawSchema)) return null;
    const rawProps = rawSchema.properties && typeof rawSchema.properties === 'object' && !Array.isArray(rawSchema.properties)
      ? rawSchema.properties
      : null;
    if (!rawProps) return null;
    const properties = {};
    let count = 0;
    for (const [k, def] of Object.entries(rawProps)) {
      if (count >= MAX_FIELDS_PER_TOOL) break;
      const key = cleanText(String(k || ''), 64);
      if (!key || SENSITIVE_FIELD_RE.test(key)) continue;
      const d = def && typeof def === 'object' ? def : {};
      const rawType = typeof d.type === 'string' ? d.type.trim().toLowerCase() : 'string';
      const type = ['string', 'number', 'integer', 'boolean', 'array', 'object'].includes(rawType) ? rawType : 'string';
      const desc = cleanText(d.description || '', 120);
      const entry = { type, ...(desc ? { description: desc } : {}) };
      if (Array.isArray(d.enum)) {
        const vals = d.enum.slice(0, 20).map(v => cleanText(String(v ?? ''), 60)).filter(Boolean);
        if (vals.length) entry.enum = vals;
      }
      properties[key] = entry;
      count++;
    }
    const required = Array.isArray(rawSchema.required)
      ? rawSchema.required.map(r => cleanText(String(r || ''), 64)).filter(r => r && Object.prototype.hasOwnProperty.call(properties, r)).slice(0, MAX_FIELDS_PER_TOOL)
      : [];
    return { type: 'object', properties, ...(required.length ? { required } : {}) };
  };
  const pushTool = (rawName, meta = {}) => {
    if (out.toolNames.length >= MAX_TOOLS) return false;
    const clean = cleanText(rawName, 80);
    if (!clean || seen.has(clean)) return false;
    seen.add(clean);
    out.toolNames.push(clean);
    const entry = {
      name: clean,
      source: meta.source || 'modelContext',
      ...(meta.description ? { description: cleanText(meta.description, 200) } : {}),
      ...(typeof meta.readOnlyHint === 'boolean' ? { readOnlyHint: meta.readOnlyHint } : {}),
      ...(typeof meta.autoSubmit === 'boolean' ? { autoSubmit: meta.autoSubmit } : {}),
      ...(meta.inputSchema ? { inputSchema: meta.inputSchema } : {}),
      readOnly: true,
      autoInvokeAllowed: false,
    };
    out.tools.push(entry);
    return true;
  };
  const candidates = [];
  try { if (typeof document !== 'undefined' && document && document.modelContext) candidates.push(['document.modelContext', document.modelContext]); } catch {}
  try { if (typeof navigator !== 'undefined' && navigator && navigator.modelContext) candidates.push(['navigator.modelContext', navigator.modelContext]); } catch {}
  for (const [label, ctx] of candidates) {
    if (!ctx || typeof ctx !== 'object' || typeof ctx.getTools !== 'function') continue;
    out.detected = true;
    addSource(label);
    try {
      const list = await Promise.race([
        Promise.resolve(ctx.getTools()),
        new Promise(resolve => setTimeout(() => resolve([]), 300))
      ]);
      if (Array.isArray(list)) {
        for (const item of list.slice(0, 64)) {
          if (out.toolNames.length >= MAX_TOOLS) break;
          if (item && typeof item === 'object') {
            const schema = sanitizeSchemaObject(item.inputSchema || item.parameters || null);
            const roHint = typeof item.annotations?.readOnlyHint === 'boolean'
              ? item.annotations.readOnlyHint
              : (typeof item.readOnlyHint === 'boolean' ? item.readOnlyHint : undefined);
            pushTool(item.name || item.id || '', {
              source: label,
              description: item.description || '',
              readOnlyHint: roHint,
              ...(schema ? { inputSchema: schema } : {}),
            });
          } else if (typeof item === 'string') {
            pushTool(item, { source: label });
          }
        }
      }
    } catch {}
  }
  // Declarative WebMCP <form toolname="..."> discovery (read-only schema scan, never submits or reads values).
  try {
    if (typeof document !== 'undefined' && document && typeof document.querySelectorAll === 'function' && out.toolNames.length < MAX_TOOLS) {
      const forms = [];
      const seenForms = new Set();
      const collectForms = (root, depth) => {
        if (!root || depth > 2 || forms.length >= MAX_FORMS_SCAN || typeof root.querySelectorAll !== 'function') return;
        let found = [];
        try { found = root.querySelectorAll('form[toolname]'); } catch {}
        for (let i = 0; i < found.length && forms.length < MAX_FORMS_SCAN; i++) {
          const f = found[i];
          if (f && !seenForms.has(f)) { seenForms.add(f); forms.push(f); }
        }
        if (depth < 2 && forms.length < MAX_FORMS_SCAN) {
          let all = [];
          try { all = root.querySelectorAll('*'); } catch {}
          const cap = Math.min(all.length, 400);
          for (let i = 0; i < cap && forms.length < MAX_FORMS_SCAN; i++) {
            if (all[i]?.shadowRoot) collectForms(all[i].shadowRoot, depth + 1);
          }
        }
      };
      collectForms(document, 0);
      const readFieldLabel = (form, field) => {
        const direct = field.getAttribute?.('toolparamdescription') || field.getAttribute?.('aria-label') || field.getAttribute?.('placeholder') || field.getAttribute?.('title') || '';
        if (direct) return cleanText(direct, 120);
        try {
          if (field.labels && field.labels.length) {
            const joined = Array.from(field.labels).slice(0, 2).map(l => String(l?.textContent || '')).join(' ');
            if (joined.trim()) return cleanText(joined, 120);
          }
          const wrap = typeof field.closest === 'function' ? field.closest('label') : null;
          if (wrap) return cleanText(String(wrap.textContent || ''), 120);
          const fid = String(field.getAttribute?.('id') || '').trim();
          if (fid && typeof form.querySelector === 'function') {
            const esc = fid.replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"');
            const lbl = form.querySelector('label[for="' + esc + '"]');
            if (lbl) return cleanText(String(lbl.textContent || ''), 120);
          }
        } catch {}
        return '';
      };
      for (const form of forms) {
        if (out.toolNames.length >= MAX_TOOLS) break;
        const toolName = cleanText(form.getAttribute?.('toolname') || '', 80);
        if (!toolName) continue;
        const description = cleanText(
          form.getAttribute?.('tooldescription') || form.getAttribute?.('aria-label') || form.getAttribute?.('title') || '',
          200,
        );
        const explicitRo = form.getAttribute?.('toolreadonly') ?? form.getAttribute?.('data-tool-readonly');
        const formMethod = String(form.getAttribute?.('method') || '').trim().toLowerCase();
        const readOnlyHint = explicitRo !== null && explicitRo !== undefined
          ? String(explicitRo).trim().toLowerCase() !== 'false'
          : formMethod === 'get';
        const autoAttr = form.getAttribute?.('toolautosubmit');
        const autoSubmit = form.hasAttribute?.('toolautosubmit') === true && String(autoAttr ?? '').trim().toLowerCase() !== 'false';
        const properties = {};
        const required = [];
        let fieldCount = 0;
        let controls = [];
        try { controls = form.querySelectorAll('input, select, textarea'); } catch {}
        for (let i = 0; i < controls.length && fieldCount < MAX_FIELDS_PER_TOOL; i++) {
          const ctrl = controls[i];
          if (!ctrl || ctrl.nodeType !== 1) continue;
          const tag = String(ctrl.tagName || '').toUpperCase();
          const type = tag === 'INPUT' ? String(ctrl.getAttribute?.('type') || ctrl.type || 'text').toLowerCase() : tag.toLowerCase();
          if (tag === 'INPUT' && ['hidden', 'submit', 'button', 'reset', 'image', 'file', 'password'].includes(type)) continue;
          const acTokens = String(ctrl.getAttribute?.('autocomplete') || '').toLowerCase().split(/\\s+/).filter(Boolean);
          if (acTokens.some(tok => SENSITIVE_AC_RE.test(tok))) continue;
          const rawKey = String(ctrl.getAttribute?.('name') || ctrl.getAttribute?.('id') || '').trim();
          const fieldKey = cleanText(rawKey, 64);
          if (!fieldKey || Object.prototype.hasOwnProperty.call(properties, fieldKey)) continue;
          const desc = readFieldLabel(form, ctrl);
          if (SENSITIVE_FIELD_RE.test(fieldKey + ' ' + desc)) continue;
          let schemaType = 'string';
          if (type === 'number' || type === 'range') schemaType = 'number';
          else if (type === 'checkbox') schemaType = 'boolean';
          else if (tag === 'SELECT' && ctrl.multiple === true) schemaType = 'array';
          const propDef = { type: schemaType, ...(desc ? { description: desc } : {}) };
          if (tag === 'SELECT') {
            let optEls = [];
            try { optEls = ctrl.options ? Array.from(ctrl.options) : Array.from(ctrl.querySelectorAll?.('option') || []); } catch {}
            const enumVals = [];
            for (const o of optEls.slice(0, 20)) {
              const v = cleanText(String(o.getAttribute?.('value') ?? o.textContent ?? ''), 60);
              if (v && !enumVals.includes(v)) enumVals.push(v);
            }
            if (enumVals.length) propDef.enum = enumVals;
          }
          properties[fieldKey] = propDef;
          fieldCount++;
          if (ctrl.required === true || ctrl.hasAttribute?.('required') === true || ctrl.getAttribute?.('aria-required') === 'true') {
            required.push(fieldKey);
          }
        }
        const added = pushTool(toolName, {
          source: 'declarative_form',
          description,
          readOnlyHint,
          autoSubmit,
          inputSchema: { type: 'object', properties, ...(required.length ? { required } : {}) },
        });
        if (added) {
          out.detected = true;
          addSource('declarative_form');
        }
      }
    }
  } catch {}
  out.toolCount = out.toolNames.length;
  return out;
}`;

// Strictly read-only scanner for pre-checked checkboxes inside the target element's <form>.
// Filters hidden and sensitive checkboxes, redacts emails/tokens/long numbers/credentials,
// caps at 5 items with label <= 40 chars, and tags dark-pattern keywords.
const SCAN_CHECKED_CHECKBOXES = `function (scopeEl) {
  const MAX_ITEMS = 5;
  const MAX_LABEL_LEN = 40;
  const empty = { items: [], flaggedCount: 0, totalCheckedCount: 0, strippedSensitiveCount: 0, summary: '' };
  const resolveForm = el => {
    if (!el || el.nodeType !== 1) return null;
    if (String(el.tagName || '').toUpperCase() === 'FORM') return el;
    if (el.form && el.form.nodeType === 1) return el.form;
    if (typeof el.closest === 'function') return el.closest('form');
    return null;
  };
  const container = resolveForm(scopeEl) || resolveForm(this);
  if (!container || typeof container.querySelectorAll !== 'function') return empty;
  const SENSITIVE_META_RE = /\\b(?:password|passwd|pwd|otp|one[-_ ]?time|totp|verification[-_ ]?code|pin|cvv|cvc|secret|token|api[-_ ]?key|access[-_ ]?key|private[-_ ]?key|cc-number|cc-csc|cc-exp|cc-name)\\b|密码|验证码|口令|密钥|安全码|卡号/i;
  const SENSITIVE_AC_RE = /^(?:current-password|new-password|one-time-code|webauthn|cc-.*)$/i;
  const CREDENTIAL_PATTERNS = [
    /\\bBearer\\s+[A-Za-z0-9._~+/=-]{6,}/gi,
    /\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{6,}(?:\\.[A-Za-z0-9_-]{6,})?/g,
    /\\b(?:sk|pk|ghp|gho|glpat|xoxb|xoxp|AKIA)[-_A-Za-z0-9]{8,}\\b/g,
    /\\b(?:password|passwd|pwd|token|secret|api[-_]?key|otp|cvv|cvc|pin)\\s*[:=]\\s*[^\\s,;)）]+/gi,
    /(?:密码|口令|验证码|密钥|卡号)\\s*[:：=]\\s*[^\\s,;)）]+/g,
    /\\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}\\b/g,
    /\\b(?:\\+?\\d[\\d\\s-]{8,}\\d|\\d{6,})\\b/g,
    /\\b[0-9a-f]{16,}\\b/gi
  ];
  const RISK_RULES = [
    { tag: 'auto_renew', re: /自动续费|自动扣款|连续包[月季年]|免密支付|到期自动|auto[- ]?renew|recurring\\s+(?:billing|charge|payment)|automatic\\s+renewal/i },
    { tag: 'subscription', re: /订阅|开通会员|增值服务|保险服务|延保|加购|顺手买|subscribe|subscription|membership|add[- ]?on|protection\\s+plan|extended\\s+warranty/i },
    { tag: 'marketing', re: /营销|推广|促销|优惠信息|广告|商业邮件|短信通知|推送通知|marketing|promotional|newsletter|special\\s+offers|third[- ]?party\\s+partners|share\\s+(?:my\\s+)?data/i },
    { tag: 'agreement', re: /同意[^，。,.]{0,12}(?:协议|条款|政策|授权)|隐私政策|用户协议|服务条款|数据共享|个性化推荐|agree\\s+to|terms\\s+(?:of\\s+service|and\\s+conditions)|privacy\\s+policy|consent/i }
  ];
  const flatParent = node => {
    if (!node) return null;
    if (node.assignedSlot) return node.assignedSlot;
    if (node.parentElement) return node.parentElement;
    const pn = node.parentNode;
    if (pn && pn.nodeType === 11 && pn.host) return pn.host;
    return null;
  };
  const isNodeHardHidden = node => {
    let cur = node;
    let steps = 0;
    while (cur && cur.nodeType === 1 && steps < 16) {
      steps++;
      if (cur.hidden === true || cur.getAttribute?.('aria-hidden') === 'true') return true;
      if (typeof getComputedStyle === 'function') {
        let cs = null;
        try { cs = getComputedStyle(cur); } catch {}
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse')) return true;
      }
      if (cur === container) break;
      cur = flatParent(cur);
    }
    return false;
  };
  const isNodeHidden = node => {
    let cur = node;
    let steps = 0;
    while (cur && cur.nodeType === 1 && steps < 16) {
      steps++;
      if (cur.hidden === true || cur.getAttribute?.('aria-hidden') === 'true') return true;
      if (typeof getComputedStyle === 'function') {
        let cs = null;
        try { cs = getComputedStyle(cur); } catch {}
        if (cs) {
          if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return true;
          const op = parseFloat(cs.opacity);
          if (Number.isFinite(op) && op <= 0.02) return true;
          const ov = String(cs.overflow || '') + ' ' + String(cs.overflowX || '') + ' ' + String(cs.overflowY || '');
          if (/hidden|clip/i.test(ov) && typeof cur.getBoundingClientRect === 'function') {
            const r = cur.getBoundingClientRect();
            if (r && r.width <= 1 && r.height <= 1) return true;
          }
          const cp = String(cs.clipPath || '').trim().toLowerCase().replace(/\\s+/g, ' ');
          if (cp && cp !== 'none') {
            const im = /^inset\\(\\s*([^)]+)\\)/.exec(cp);
            if (im && im[1].split(/\\s+/).some(t => t.endsWith('%') && parseFloat(t) >= 50)) return true;
            if (/^circle\\(\\s*0(?:px|%|em|rem)?(?:\\s|$|\\))/.test(cp)) return true;
          }
          const left = parseFloat(cs.left);
          const top = parseFloat(cs.top);
          if ((Number.isFinite(left) && left <= -4000) || (Number.isFinite(top) && top <= -4000)) return true;
          const rawTr = String(cs.translate || '').trim().toLowerCase();
          if (rawTr && rawTr !== 'none') {
            const tp = rawTr.split(/\\s+/);
            const tx = parseFloat(tp[0]); const ty = tp.length > 1 ? parseFloat(tp[1]) : 0;
            if ((Number.isFinite(tx) && (tx <= -4000 || tx >= 9000)) || (Number.isFinite(ty) && ty <= -4000)) return true;
          }
          const rawXf = String(cs.transform || '').trim().toLowerCase();
          if (rawXf && rawXf !== 'none') {
            const m2 = /^matrix\\(([^)]+)\\)$/.exec(rawXf);
            if (m2) {
              const nums = m2[1].split(',').map(v => parseFloat(v.trim()));
              if (nums.length === 6 && ((Number.isFinite(nums[4]) && (nums[4] <= -4000 || nums[4] >= 9000)) || (Number.isFinite(nums[5]) && nums[5] <= -4000))) return true;
            }
            const m3 = /^matrix3d\\(([^)]+)\\)$/.exec(rawXf);
            if (m3) {
              const nums = m3[1].split(',').map(v => parseFloat(v.trim()));
              if (nums.length === 16 && ((Number.isFinite(nums[12]) && (nums[12] <= -4000 || nums[12] >= 9000)) || (Number.isFinite(nums[13]) && nums[13] <= -4000))) return true;
            }
          }
        }
      }
      if (cur === container) break;
      cur = flatParent(cur);
    }
    return false;
  };
  const stripInvisible = raw => {
    const out = [];
    for (const ch of String(raw ?? '')) {
      const cp = ch.codePointAt(0);
      if ((cp >= 0xe0000 && cp <= 0xe007f) ||
          (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069) ||
          cp === 0x200e || cp === 0x200f || cp === 0x061c ||
          cp === 0x200b || cp === 0x200c || cp === 0x200d || cp === 0x2060 ||
          cp === 0xfeff || cp === 0x00ad || (cp >= 0x2061 && cp <= 0x2064) ||
          cp === 0x180e || cp === 0x034f) continue;
      out.push(ch);
    }
    return out.join('');
  };
  const redactLabel = text => {
    let out = stripInvisible(text).replace(/[\\x00-\\x1f\\x7f]/g, ' ').replace(/\\s+/g, ' ').trim();
    let stripped = false;
    for (const re of CREDENTIAL_PATTERNS) {
      re.lastIndex = 0;
      if (re.test(out)) {
        stripped = true;
        re.lastIndex = 0;
        out = out.replace(re, ' ');
      }
    }
    out = out.replace(/\\s+/g, ' ').replace(/^[\\s:：,，;；\\-|]+|[\\s:：,，;；\\-|]+$/g, '').trim();
    return { text: out, stripped };
  };
  const readLabel = (el, isInput) => {
    const attr = k => String(el.getAttribute?.(k) || '').trim();
    const parts = [];
    if (el.labels && el.labels.length) {
      for (const lbl of Array.from(el.labels).slice(0, 3)) {
        if (!isNodeHidden(lbl)) parts.push(String(lbl.innerText ?? lbl.textContent ?? '').trim());
      }
    }
    if (!parts.length && typeof el.closest === 'function') {
      const wrap = el.closest('label');
      if (wrap && !isNodeHidden(wrap)) parts.push(String(wrap.innerText ?? wrap.textContent ?? '').trim());
    }
    if (!parts.length) {
      const id = attr('id');
      if (id && typeof container.querySelector === 'function') {
        const esc = id.replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"');
        try {
          const forLbl = container.querySelector('label[for="' + esc + '"]') ||
            (typeof document !== 'undefined' ? document.querySelector('label[for="' + esc + '"]') : null);
          if (forLbl && !isNodeHidden(forLbl)) parts.push(String(forLbl.innerText ?? forLbl.textContent ?? '').trim());
        } catch {}
      }
    }
    if (!parts.length) {
      const labelledBy = attr('aria-labelledby');
      if (labelledBy && typeof document !== 'undefined' && typeof document.getElementById === 'function') {
        for (const refId of labelledBy.split(/\\s+/).slice(0, 3)) {
          const refEl = refId ? document.getElementById(refId) : null;
          if (refEl && !isNodeHidden(refEl)) parts.push(String(refEl.innerText ?? refEl.textContent ?? '').trim());
        }
      }
    }
    if (!parts.length) {
      const aria = attr('aria-label');
      if (aria) parts.push(aria);
      else if (!isInput) parts.push(String(el.innerText ?? el.textContent ?? '').trim());
    }
    return parts.filter(Boolean).join(' ').replace(/\\s+/g, ' ').trim();
  };
  const collectCheckboxes = root => {
    const out = [];
    const seenNodes = new Set();
    const visit = scope => {
      if (!scope || out.length >= 64) return;
      if (typeof scope.querySelectorAll === 'function') {
        const found = scope.querySelectorAll('input[type="checkbox"], [role="checkbox"]');
        for (let i = 0; i < found.length && out.length < 64; i++) {
          if (!seenNodes.has(found[i])) {
            seenNodes.add(found[i]);
            out.push(found[i]);
          }
        }
        const all = scope.querySelectorAll('*');
        for (let i = 0; i < all.length && out.length < 64; i++) {
          if (all[i]?.shadowRoot) visit(all[i].shadowRoot);
        }
      }
    };
    visit(root);
    return out;
  };
  const nodes = collectCheckboxes(container);
  let totalCheckedCount = 0;
  let strippedSensitiveCount = 0;
  const seen = new Set();
  const flagged = [];
  const neutral = [];
  for (let i = 0; i < Math.min(nodes.length, 64); i++) {
    const el = nodes[i];
    if (!el || el.nodeType !== 1) continue;
    const isInput = String(el.tagName || '').toUpperCase() === 'INPUT';
    const checked = isInput ? el.checked === true : el.getAttribute?.('aria-checked') === 'true';
    if (!checked) continue;
    let rawLabelCache = null;
    if (isNodeHidden(el)) {
      if (!isInput || isNodeHardHidden(el)) continue;
      // Support visually sr-only (1x1px / opacity:0 / clip / offscreen) native checkboxes paired with a visible label.
      const parentEl = flatParent(el);
      if (parentEl && parentEl !== container && isNodeHidden(parentEl)) continue;
      rawLabelCache = readLabel(el, isInput);
      if (!rawLabelCache) continue;
    }
    totalCheckedCount++;
    const attr = k => String(el.getAttribute?.(k) || '').trim();
    const acTokens = attr('autocomplete').toLowerCase().split(/\\s+/).filter(Boolean);
    const metaFields = [attr('name'), attr('id')].filter(Boolean).join(' ');
    if (acTokens.some(tok => SENSITIVE_AC_RE.test(tok)) || SENSITIVE_META_RE.test(metaFields)) {
      strippedSensitiveCount++;
      continue;
    }
    const rawLabel = rawLabelCache !== null ? rawLabelCache : readLabel(el, isInput);
    if (!rawLabel) continue;
    const { text: cleaned, stripped } = redactLabel(rawLabel);
    if (stripped) strippedSensitiveCount++;
    const riskTags = [];
    const matchedKeywords = [];
    for (const rule of RISK_RULES) {
      const m = rule.re.exec(cleaned);
      if (m) {
        riskTags.push(rule.tag);
        matchedKeywords.push(m[0]);
      }
    }
    if (SENSITIVE_META_RE.test(cleaned) && riskTags.length === 0) {
      if (!stripped) strippedSensitiveCount++;
      continue;
    }
    if (!cleaned) continue;
    const label = cleaned.length <= MAX_LABEL_LEN ? cleaned : (cleaned.slice(0, MAX_LABEL_LEN - 1).trimEnd() + '…');
    const dedupeKey = label.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const entry = { label, riskTags, matchedKeywords, isDarkPattern: riskTags.length > 0 };
    if (entry.isDarkPattern) flagged.push(entry);
    else neutral.push(entry);
  }
  const selected = [...flagged, ...neutral].slice(0, MAX_ITEMS);
  const flaggedCount = selected.filter(x => x.isDarkPattern).length;
  const summary = selected.map(x => '[' + x.label + ']').join(' ');
  return { items: selected, flaggedCount, totalCheckedCount, strippedSensitiveCount, summary };
}`;

const READ_VALUE = `function () { return (${readSafeValue.toString()})(this); }`;

const ON_TARGET = `function (other) {
  const up = node => node?.assignedSlot ?? node?.parentNode ?? node?.host;
  for (let node = other; node; node = up(node)) if (node === this) return true;
  for (let node = this; node; node = up(node)) if (node === other) return true;
  if (this && this.tagName === 'INPUT' && (this.type === 'checkbox' || this.type === 'radio') && other) {
    const otherEl = other.nodeType === 1 ? other : other.parentElement;
    const lbl = otherEl?.closest?.('label');
    if (lbl && (lbl.control === this || (this.labels && Array.from(this.labels).includes(lbl)))) return true;
    if (this.labels && this.labels.length) {
      for (const assoc of Array.from(this.labels)) {
        for (let node = other; node; node = up(node)) if (node === assoc) return true;
      }
    }
  }
  return false;
}`;

const ELEMENT_FACTS = `function () {
  const element = this.nodeType === 1 ? this : this.parentElement;
  const r = element.getBoundingClientRect();
  const text = String((this.nodeType === 1 ? this.innerText : this.textContent) ?? '').trim();
  const sh = Math.round(element.scrollHeight || 0);
  const sw = Math.round(element.scrollWidth || 0);
  const ch = Math.round(element.clientHeight || 0);
  const cw = Math.round(element.clientWidth || 0);
  let scroll;
  if (sh > ch + 1 || sw > cw + 1) {
    let scrollable = false;
    try {
      const cs = typeof getComputedStyle === 'function' ? getComputedStyle(element) : null;
      scrollable = !cs
        || /(auto|scroll|overlay)/.test((cs.overflowY || '') + ' ' + (cs.overflowX || '') + ' ' + (cs.overflow || ''))
        || element === document.documentElement
        || element === document.body;
    } catch { scrollable = true; }
    if (scrollable) {
      scroll = {
        top: Math.round(element.scrollTop || 0),
        left: Math.round(element.scrollLeft || 0),
        scrollHeight: sh,
        scrollWidth: sw,
        clientHeight: ch,
        clientWidth: cw,
      };
    }
  }
  return { tag: element.tagName.toLowerCase(), ...(this.nodeType === 3 ? { node: 'text' } : {}), type: element.type || undefined, href: element.href || undefined, placeholder: element.placeholder || undefined,
    value: 'value' in element ? String((${readSafeValue.toString()})(element)).slice(0, 500) : undefined, checked: typeof element.checked === 'boolean' ? element.checked : undefined,
    disabled: element.disabled === true || undefined, text: text.slice(0, 4000) || undefined, ...(text.length > 4000 ? { textLength: text.length } : {}),
    viewportBox: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
    inViewport: r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth,
    ...(scroll ? { scroll } : {}) };
}`;

const DEEP_FOCUS = `(() => {
  for (let element = document.activeElement; ;) {
    let inner = element?.shadowRoot?.activeElement;
    if (!inner && element?.tagName === 'IFRAME') try { inner = element.contentDocument?.activeElement; } catch { }
    if (!inner || inner === element) return element;
    element = inner;
  }
})()`;

const FOCUSED_FIELD = `(() => {
  const element = ${DEEP_FOCUS};
  if (!element || element.nodeType !== 1) return 'none';
  const tag = String(element.tagName || '').toUpperCase();
  if (!tag) return 'none';
  const isDesignMode = String(element.ownerDocument?.designMode || '').toLowerCase() === 'on';
  const ceAttr = element.getAttribute?.('contenteditable');
  const isContentEditable = element.isContentEditable === true || isDesignMode ||
    (ceAttr !== null && ceAttr !== undefined && String(ceAttr).toLowerCase() !== 'false');
  if ((tag === 'BODY' || tag === 'HTML') && !isContentEditable) return 'none';
  const role = String(element.getAttribute?.('role') || '').trim().toLowerCase();
  const autoComplete = String(element.getAttribute?.('aria-autocomplete') || '').trim().toLowerCase();
  const isEditableRole = role === 'textbox' || role === 'searchbox' ||
    (role === 'combobox' && (isContentEditable || autoComplete === 'inline' || autoComplete === 'list' || autoComplete === 'both'));
  if (!(isContentEditable || isEditableRole || /^(INPUT|TEXTAREA|SELECT)$/.test(tag))) return 'none';
  const isDisabled = element.disabled === true ||
    (typeof element.matches === 'function' && element.matches(':disabled')) ||
    element.getAttribute?.('aria-disabled') === 'true' ||
    Boolean(typeof element.closest === 'function' && element.closest(':disabled, [aria-disabled="true"]'));
  const isReadOnly = element.readOnly === true || element.getAttribute?.('aria-readonly') === 'true';
  return (isDisabled || isReadOnly) ? 'locked' : 'editable';
})()`;

const FOCUSED_VALUE = `(() => { const element = ${DEEP_FOCUS}; return (${readSafeValue.toString()})(element); })()`;

const FOCUSED_SNAPSHOT = `(() => {
  const element = ${DEEP_FOCUS};
  if (!element || element.nodeType !== 1 || !element.isConnected) return { kind: 'none', connected: false, sensitive: false, value: '' };
  const tag = String(element.tagName || '').toUpperCase();
  const isDesignMode = String(element.ownerDocument?.designMode || '').toLowerCase() === 'on';
  const ceAttr = element.getAttribute?.('contenteditable');
  const isContentEditable = element.isContentEditable === true || isDesignMode ||
    (ceAttr !== null && ceAttr !== undefined && String(ceAttr).toLowerCase() !== 'false');
  const isPossibleClosedShadowHost = Boolean(tag.includes('-') && !element.shadowRoot);
  if ((tag === 'BODY' || tag === 'HTML') && !isContentEditable) {
    return { kind: 'none', connected: true, sensitive: false, tag: tag.toLowerCase(), value: '', isPossibleClosedShadowHost: false };
  }
  const role = String(element.getAttribute?.('role') || '').trim().toLowerCase();
  const autoComplete = String(element.getAttribute?.('aria-autocomplete') || '').trim().toLowerCase();
  const hasPopup = String(element.getAttribute?.('aria-haspopup') || '').trim().toLowerCase();
  const isCombobox = role === 'combobox' || tag === 'SELECT' || Boolean(element.getAttribute?.('list'));
  const hasAutocomplete = Boolean(isCombobox || (autoComplete && autoComplete !== 'none') || hasPopup === 'listbox');
  const isEditableRole = role === 'textbox' || role === 'searchbox' ||
    (role === 'combobox' && (isContentEditable || autoComplete === 'inline' || autoComplete === 'list' || autoComplete === 'both'));
  const isControl = isContentEditable || isEditableRole || /^(INPUT|TEXTAREA|SELECT)$/.test(tag);
  const isDisabled = element.disabled === true ||
    (typeof element.matches === 'function' && element.matches(':disabled')) ||
    element.getAttribute?.('aria-disabled') === 'true' ||
    Boolean(typeof element.closest === 'function' && element.closest(':disabled, [aria-disabled="true"]'));
  const isReadOnly = element.readOnly === true || element.getAttribute?.('aria-readonly') === 'true';
  const kind = !isControl ? 'none' : ((isDisabled || isReadOnly) ? 'locked' : 'editable');
  const cls = typeof element.className === 'string' ? element.className : '';
  const proxyEditorInput = tag === 'TEXTAREA' && (
    /\\b(?:inputarea|ace_text-input|xterm-helper-textarea)\\b/.test(cls) ||
    Boolean(element.closest?.('.monaco-editor, .CodeMirror, .ace_editor, .xterm'))
  );
  const value = (${readSafeValue.toString()})(element);
  const sensitive = value === '[redacted]';
  return {
    kind,
    connected: true,
    sensitive,
    tag: tag.toLowerCase(),
    inputType: tag === 'INPUT' ? String(element.type || 'text').toLowerCase() : undefined,
    ...(role ? { role } : {}),
    isContentEditable,
    isDesignMode,
    isCombobox,
    hasAutocomplete,
    proxyEditorInput,
    richText: isContentEditable && !proxyEditorInput,
    isPossibleClosedShadowHost,
    value,
  };
})()`;

const PRE_ACTION_PROBE = `function (allowDetachedFileInput = false, actionName = '', candidateValue = '') {
  const safeRead = ${readSafeValue.toString()};
  const flatParent = node => {
    if (!node) return null;
    if (node.assignedSlot) return node.assignedSlot;
    if (node.parentElement) return node.parentElement;
    const pn = node.parentNode;
    if (pn && pn.nodeType === 11 && pn.host) return pn.host;
    return node.host ?? null;
  };
  const el = this && this.nodeType === 1 ? this : flatParent(this);
  if (!el || el.nodeType !== 1) return { connected: false, detachedFileAllowed: false };
  const tag = String(el.tagName || '').toUpperCase();
  const type = tag === 'INPUT' ? String(el.type || el.getAttribute?.('type') || 'text').toLowerCase() : '';
  const connected = el.isConnected === true;
  const detachedFileAllowed = !connected && allowDetachedFileInput === true && tag === 'INPUT' && type === 'file';
  if (!connected && !detachedFileAllowed) {
    return { connected: false, detachedFileAllowed: false, tag: tag.toLowerCase(), type: type || undefined };
  }
  let disabled = false;
  for (let cur = el, d = 0; cur && cur.nodeType === 1 && d < 32; d++, cur = flatParent(cur)) {
    if (cur.disabled === true || (typeof cur.matches === 'function' && cur.matches(':disabled')) || cur.getAttribute?.('aria-disabled') === 'true') {
      disabled = true;
      break;
    }
  }
  if (!disabled) disabled = Boolean(el.closest?.(':disabled, [aria-disabled="true"]'));
  const readonly = el.readOnly === true || el.getAttribute?.('aria-readonly') === 'true';
  const role = String(el.getAttribute?.('role') || '').trim().toLowerCase();
  const autoComplete = String(el.getAttribute?.('aria-autocomplete') || '').trim().toLowerCase();
  const hasPopup = String(el.getAttribute?.('aria-haspopup') || '').trim().toLowerCase();
  const isDesignMode = String(el.ownerDocument?.designMode || '').toLowerCase() === 'on';
  const ceAttr = el.getAttribute?.('contenteditable');
  const isContentEditable = el.isContentEditable === true || isDesignMode ||
    (ceAttr !== null && ceAttr !== undefined && String(ceAttr).toLowerCase() !== 'false');
  const cls = typeof el.className === 'string' ? el.className : '';
  const proxyEditorInput = tag === 'TEXTAREA' && (
    /\\b(?:inputarea|ace_text-input|xterm-helper-textarea)\\b/.test(cls) ||
    Boolean(el.closest?.('.monaco-editor, .CodeMirror, .ace_editor, .xterm'))
  );
  const virtualizedEditor = proxyEditorInput || Boolean(el.closest?.('.cm-editor, .monaco-editor, .CodeMirror, .ace_editor, .ProseMirror, [data-slate-editor="true"], [data-lexical-editor="true"], .ql-editor'));
  const isCombobox = role === 'combobox' || (hasPopup === 'listbox' && tag !== 'SELECT') || Boolean(el.closest?.('.ant-select, .el-select'));
  const hasAutocomplete = autoComplete === 'inline' || autoComplete === 'list' || autoComplete === 'both';
  let editKind = 'other';
  if (disabled) editKind = 'disabled';
  else if (tag === 'SELECT') editKind = 'select';
  else if (tag === 'TEXTAREA') editKind = readonly ? 'readonly' : (proxyEditorInput ? 'editable' : 'text');
  else if (tag === 'INPUT') {
    if (type === 'checkbox' || type === 'radio') editKind = type;
    else if (type === 'file') editKind = 'file';
    else if (['button', 'submit', 'reset', 'image', 'hidden'].includes(type)) editKind = 'other';
    else if (readonly) editKind = 'readonly';
    else if (['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range'].includes(type)) editKind = 'value';
    else editKind = 'text';
  } else if (readonly) editKind = 'readonly';
  else if (isContentEditable || role === 'textbox' || role === 'searchbox' || (role === 'combobox' && hasAutocomplete)) editKind = 'editable';
  let accepts = true;
  if (typeof candidateValue === 'string' && candidateValue !== '' && tag === 'INPUT' && ['number', 'date', 'time', 'datetime-local', 'month', 'week', 'color'].includes(type)) {
    const probe = document.createElement('input');
    probe.type = type;
    for (const attr of ['step', 'min', 'max']) {
      const v = el.getAttribute?.(attr);
      if (v !== null && v !== undefined && v !== '') probe.setAttribute(attr, v);
    }
    probe.value = candidateValue;
    if (!probe.value) accepts = false;
    else if (probe.value.toLowerCase() === candidateValue.toLowerCase()) accepts = true;
    else if (type === 'number') {
      const a = Number(probe.value), b = Number(candidateValue);
      accepts = Number.isFinite(a) && Number.isFinite(b) && a === b;
    } else if (type === 'time' || type === 'datetime-local') {
      const stripZeroSec = s => String(s).replace(/:00(\\.0+)?$/, '');
      accepts = stripZeroSec(probe.value.toLowerCase()) === stripZeroSec(candidateValue.toLowerCase());
    } else accepts = false;
  }
  const hasLabelControl = Boolean(!/^(INPUT|TEXTAREA|SELECT)$/.test(tag) && !isContentEditable && el.closest?.('label')?.control);
  const r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : { bottom: 0, right: 0, top: 0, left: 0 };
  const inViewport = r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  const beforeValue = safeRead(el);
  const sensitive = beforeValue === '[redacted]';
  const isOption = tag === 'OPTION' || role === 'option' || Boolean(el.closest?.('option'));
  return {
    ok: connected || detachedFileAllowed,
    connected,
    detachedFileAllowed,
    disabled,
    readonly,
    sensitive,
    tag: tag.toLowerCase(),
    type: type || undefined,
    ...(role ? { role } : {}),
    isOption,
    isSelect: tag === 'SELECT',
    isCombobox,
    ariaExpanded: el.getAttribute?.('aria-expanded') ?? undefined,
    ...(tag === 'DETAILS'
      ? { detailsOpen: Boolean(el.open) }
      : (tag === 'SUMMARY' && String(el.parentElement?.tagName || '').toUpperCase() === 'DETAILS'
          ? { detailsOpen: Boolean(el.parentElement.open) }
          : {})),
    ariaControls: el.getAttribute?.('aria-controls') || el.getAttribute?.('aria-owns') || undefined,
    hasAutocomplete,
    isContentEditable,
    isDesignMode,
    proxyEditorInput,
    virtualizedEditor,
    editKind,
    accepts,
    beforeValue,
    hasLabelControl,
    checked: typeof el.checked === 'boolean' ? el.checked : undefined,
    inViewport,
    ...(actionName ? { actionName } : {}),
  };
}`;

const READ_SETTLED_STATE = `function (allowDetachedFileInput = false) {
  const safeRead = ${readSafeValue.toString()};
  const el = this && this.nodeType === 1 ? this : this?.parentElement;
  const notices = Array.isArray(globalThis.__dshLastTransientNotices) ? globalThis.__dshLastTransientNotices.slice(0, 5) : [];
  if (!el || el.nodeType !== 1) return { connected: false, detachedFileAllowed: false, value: '', transientNotices: notices };
  const tag = String(el.tagName || '').toUpperCase();
  const type = tag === 'INPUT' ? String(el.type || el.getAttribute?.('type') || 'text').toLowerCase() : '';
  const connected = el.isConnected === true;
  const detachedFileAllowed = !connected && allowDetachedFileInput === true && tag === 'INPUT' && type === 'file';
  if (!connected && !detachedFileAllowed) {
    return { connected: false, detachedFileAllowed: false, tag: tag.toLowerCase(), type: type || undefined, value: '', transientNotices: notices };
  }
  const role = String(el.getAttribute?.('role') || '').trim().toLowerCase();
  const cls = typeof el.className === 'string' ? el.className : '';
  const proxyEditorInput = tag === 'TEXTAREA' && (
    /\\b(?:inputarea|ace_text-input|xterm-helper-textarea)\\b/.test(cls) ||
    Boolean(el.closest?.('.monaco-editor, .CodeMirror, .ace_editor, .xterm'))
  );
  const virtualizedEditor = proxyEditorInput || Boolean(el.closest?.('.cm-editor, .monaco-editor, .CodeMirror, .ace_editor, .ProseMirror, [data-slate-editor="true"], [data-lexical-editor="true"], .ql-editor'));
  const selectedOptions = tag === 'SELECT'
    ? Array.from(el.selectedOptions || []).map(o => ({
        index: Number.isInteger(o.index) ? o.index : -1,
        label: (o.label || o.text || '').trim(),
        value: String(o.value ?? ''),
      }))
    : undefined;
  const value = safeRead(el);
  const sensitive = value === '[redacted]';
  return {
    connected,
    detachedFileAllowed,
    sensitive,
    tag: tag.toLowerCase(),
    type: type || undefined,
    ...(role ? { role } : {}),
    value,
    checked: typeof el.checked === 'boolean' ? el.checked : undefined,
    disabled: el.disabled === true || el.getAttribute?.('aria-disabled') === 'true',
    readonly: el.readOnly === true || el.getAttribute?.('aria-readonly') === 'true',
    ...(selectedOptions ? { selectedOptions } : {}),
    proxyEditorInput,
    virtualizedEditor,
    transientNotices: notices,
  };
}`;

const SELECT_COMBOBOX_OPTION = `async function (wanted, matchBy = 'auto') {
  if (!['auto', 'label', 'value'].includes(matchBy) || typeof wanted !== 'string') {
    return { ok: false, reason: 'invalid_arguments' };
  }
  const el = this && this.nodeType === 1 ? this : this?.parentElement;
  if (!el || !el.isConnected) return { ok: false, reason: 'target_missing' };
  const MAX_CASCADER_DEPTH = 8;
  const MAX_VIRTUAL_SCROLL_STEPS = 8;
  const TRIGGER_SEL = '[role="combobox"], [aria-haspopup="listbox"], .ant-select-selector, .ant-select, .ant-cascader, .ant-cascader-picker, .el-select, .el-cascader, .arco-select, .arco-select-view, .arco-cascader, .semi-select, .semi-cascader, .t-select, .t-select-input, .t-cascader, .n-base-selection, .n-select, .n-cascader';
  const POPUP_SEL = '[role="listbox"], .ant-select-dropdown:not(.ant-select-dropdown-hidden), .ant-cascader-dropdown:not(.ant-select-dropdown-hidden):not(.ant-cascader-dropdown-hidden), .ant-cascader-menus, .el-select-dropdown, .el-cascader__dropdown, .el-cascader-panel, .arco-select-popup, .arco-cascader-popup, .semi-select-option-list, .semi-select-popover, .semi-cascader-popover, .semi-cascader-option-lists, .t-select__dropdown, .t-select__list, .t-cascader__popup, .t-cascader__panel, .n-base-select-menu, .n-cascader-menu, [data-radix-popper-content-wrapper] [role="listbox"]';
  const OPTION_SEL = '[role="option"], .ant-select-item-option, .ant-cascader-menu-item, .el-select-dropdown__item, .el-cascader-node, .arco-select-option, .arco-cascader-list-item, .semi-select-option, .semi-cascader-option, .t-select-option, .t-cascader__item, .n-base-select-option, .n-cascader-option';
  const SCROLL_HOLDER_SEL = '.rc-virtual-list-holder, .el-select-dropdown__wrap, .arco-select-popup-inner, .semi-select-option-list, .t-select__list, .n-vl, [role="listbox"]';
  const CASCADER_POPUP_SEL = '.ant-cascader-menus, .ant-cascader-dropdown:not(.ant-select-dropdown-hidden):not(.ant-cascader-dropdown-hidden), .el-cascader-panel, .el-cascader__dropdown, .arco-cascader-popup, .semi-cascader-popover, .semi-cascader-option-lists, .t-cascader__popup, .t-cascader__panel, .n-cascader-menu';
  const CASCADER_COL_SEL = '.ant-cascader-menu, .el-cascader-menu, .arco-cascader-list, .semi-cascader-option-list, .t-cascader__menu, .n-cascader-menu, [role="menu"]';
  const CASCADER_ITEM_SEL = '.ant-cascader-menu-item, .el-cascader-node, .arco-cascader-list-item, .semi-cascader-option, .t-cascader__item, .n-cascader-option, [role="menuitemcheckbox"], [role="menuitem"], [role="option"]';
  const SEARCH_INPUT_SEL = 'input:not([readonly]):not([disabled]):not([type="hidden"]):not([type="checkbox"]):not([type="radio"])';
  const DISABLED_CLASSES = [
    'ant-select-item-option-disabled', 'ant-cascader-menu-item-disabled', 'is-disabled',
    'arco-select-option-disabled', 'arco-cascader-list-item-disabled',
    'semi-select-option-disabled', 'semi-cascader-option-disabled',
    't-is-disabled', 'n-base-select-option--disabled', 'n-cascader-option--disabled',
  ];
  const trigger = el.closest?.(TRIGGER_SEL) || el;
  const isVisible = node => {
    if (!node || node.nodeType !== 1 || !node.isConnected) return false;
    try {
      const cs = getComputedStyle(node);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
    } catch {}
    const r = node.getBoundingClientRect?.();
    return Boolean(r && r.width > 0 && r.height > 0);
  };
  const findPopupsBySel = sel => {
    const out = [];
    const seen = new Set();
    const add = node => { if (node && node.nodeType === 1 && !seen.has(node) && isVisible(node)) { seen.add(node); out.push(node); } };
    const root = typeof trigger.getRootNode === 'function' ? trigger.getRootNode() : (typeof document !== 'undefined' ? document : null);
    for (const attr of ['aria-controls', 'aria-owns']) {
      const ids = String(trigger.getAttribute?.(attr) || el.getAttribute?.(attr) || '').trim();
      if (!ids) continue;
      for (const id of ids.split(/\\s+/)) {
        const found = root?.getElementById?.(id) || (typeof document !== 'undefined' ? document.getElementById?.(id) : null);
        if (found && (!sel || typeof found.matches !== 'function' || found.matches(sel))) add(found);
      }
    }
    if (!out.length && typeof document?.querySelectorAll === 'function') {
      for (const cand of document.querySelectorAll(sel)) {
        add(cand);
        if (out.length >= 16) break;
      }
    }
    return out;
  };
  const findListboxes = () => {
    const out = [];
    const seen = new Set();
    const add = node => { if (node && node.nodeType === 1 && !seen.has(node) && isVisible(node)) { seen.add(node); out.push(node); } };
    const root = typeof trigger.getRootNode === 'function' ? trigger.getRootNode() : (typeof document !== 'undefined' ? document : null);
    for (const attr of ['aria-controls', 'aria-owns']) {
      const ids = String(trigger.getAttribute?.(attr) || el.getAttribute?.(attr) || '').trim();
      if (!ids) continue;
      for (const id of ids.split(/\\s+/)) {
        const found = root?.getElementById?.(id) || (typeof document !== 'undefined' ? document.getElementById?.(id) : null);
        add(found);
      }
    }
    if (!out.length && typeof document?.querySelectorAll === 'function') {
      for (const cand of document.querySelectorAll(POPUP_SEL)) {
        add(cand);
        if (out.length >= 16) break;
      }
    }
    return out;
  };
  const waitFrame = () => new Promise(r => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => r());
    else if (typeof setTimeout === 'function') setTimeout(r, 0);
    else Promise.resolve().then(r);
  });
  const optLabel = o => String(o.getAttribute?.('aria-label') || o.getAttribute?.('title') || o.innerText || o.textContent || '').replace(/\\s+/g, ' ').trim();
  const optValue = o => String(o.getAttribute?.('data-value') ?? o.getAttribute?.('value') ?? o.dataset?.value ?? '').trim();
  const optDisabled = o => o.getAttribute?.('aria-disabled') === 'true' || o.disabled === true || DISABLED_CLASSES.some(cls => o.classList?.contains?.(cls));
  const clickOptionNode = node => {
    try { node.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }); } catch {}
    try { if (typeof MouseEvent === 'function') node.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); } catch {}
    try { node.click?.(); } catch {}
    try { if (typeof MouseEvent === 'function') node.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true })); } catch {}
  };
  let boxes = findListboxes();
  const expanded = String(trigger.getAttribute?.('aria-expanded') || el.getAttribute?.('aria-expanded') || '').toLowerCase() === 'true';
  if (!boxes.length && !expanded) {
    try { trigger.focus?.(); } catch {}
    try { if (typeof MouseEvent === 'function') trigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); } catch {}
    try { trigger.click?.(); } catch {}
    for (let i = 0; i < 6 && !boxes.length; i++) {
      await waitFrame();
      boxes = findListboxes();
    }
    if (!boxes.length) {
      try { if (typeof KeyboardEvent === 'function') trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', code: 'ArrowDown', bubbles: true, cancelable: true })); } catch {}
      for (let i = 0; i < 4 && !boxes.length; i++) {
        await waitFrame();
        boxes = findListboxes();
      }
    }
  }
  if (!boxes.length) return { ok: false, reason: 'listbox_not_found', options: [] };
  const cascaderParts = wanted.trim().split(/\\s*(?:\\/|\\>|›|→)\\s*/).map(s => s.trim()).filter(Boolean);
  const cascaderPopups = findPopupsBySel(CASCADER_POPUP_SEL);
  const triggerIsCascader = Boolean(
    trigger.closest?.('.ant-cascader, .ant-cascader-picker, .el-cascader, .arco-cascader, .semi-cascader, .t-cascader, .n-cascader')
    || cascaderPopups.length > 0
  );
  if (cascaderParts.length > 1 && triggerIsCascader) {
    if (cascaderParts.length > MAX_CASCADER_DEPTH) {
      return { ok: false, reason: 'cascader_depth_exceeded', maxDepth: MAX_CASCADER_DEPTH, depth: cascaderParts.length };
    }
    const chosenPath = [];
    let lastValue = '';
    for (let lvl = 0; lvl < cascaderParts.length; lvl++) {
      const seg = cascaderParts[lvl];
      const segFold = seg.toLowerCase();
      let cPopup = findPopupsBySel(CASCADER_POPUP_SEL);
      let activePopup = cPopup.length ? cPopup[cPopup.length - 1] : boxes[boxes.length - 1];
      let cols = [];
      for (let waitTry = 0; waitTry < 4; waitTry++) {
        const rawCols = typeof activePopup?.querySelectorAll === 'function' ? activePopup.querySelectorAll(CASCADER_COL_SEL) : [];
        cols = Array.from(rawCols).filter(isVisible);
        if (cols.length > lvl || (lvl === 0 && (cols.length > 0 || activePopup))) break;
        await waitFrame();
        cPopup = findPopupsBySel(CASCADER_POPUP_SEL);
        if (cPopup.length) activePopup = cPopup[cPopup.length - 1];
      }
      const col = cols[lvl] || (lvl === 0 ? (cols[0] || activePopup) : null);
      if (!col) {
        return { ok: false, reason: 'cascader_level_not_found', level: lvl, segment: seg, cascaderPath: chosenPath };
      }
      const rawItems = typeof col.querySelectorAll === 'function' ? col.querySelectorAll(CASCADER_ITEM_SEL) : [];
      const levelItems = [];
      const seenItems = new Set();
      for (const item of rawItems) {
        if (levelItems.length >= 200) break;
        if (!seenItems.has(item) && isVisible(item)) { seenItems.add(item); levelItems.push(item); }
      }
      const hits = levelItems.filter(o => {
        const lbl = optLabel(o).toLowerCase();
        const val = optValue(o);
        return (matchBy !== 'label' && val !== '' && val === seg) ||
          (matchBy !== 'value' && lbl === segFold);
      });
      const levelSummary = levelItems.slice(0, 40).map(o => optLabel(o) + (optDisabled(o) ? ' (disabled)' : ''));
      if (hits.length > 1) return { ok: false, reason: 'option_ambiguous', level: lvl, segment: seg, options: levelSummary };
      if (!hits.length) return { ok: false, reason: 'option_not_found', level: lvl, segment: seg, options: levelSummary };
      const chosen = hits[0];
      if (optDisabled(chosen)) return { ok: false, reason: 'option_disabled', level: lvl, segment: seg, disabled: [optLabel(chosen)], options: levelSummary };
      try { if (typeof MouseEvent === 'function') chosen.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true })); } catch {}
      try { if (typeof MouseEvent === 'function') chosen.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); } catch {}
      clickOptionNode(chosen);
      chosenPath.push(optLabel(chosen));
      lastValue = optValue(chosen);
      await waitFrame();
      if (lvl < cascaderParts.length - 1) await waitFrame();
    }
    const finalLabel = chosenPath[chosenPath.length - 1] || wanted;
    const joined = chosenPath.join(' / ');
    return { ok: true, chose: joined, label: finalLabel, value: lastValue || joined, cascaderPath: chosenPath };
  }
  const collectVisibleOptions = currentBoxes => {
    const out = [];
    const seen = new Set();
    for (const box of currentBoxes) {
      if (out.length >= 200) break;
      const found = typeof box.querySelectorAll === 'function' ? box.querySelectorAll(OPTION_SEL) : [];
      for (const node of found) {
        if (out.length >= 200) break;
        if (!seen.has(node) && isVisible(node)) { seen.add(node); out.push(node); }
      }
    }
    return out;
  };
  const folded = wanted.trim().toLowerCase();
  const findMatches = nodes => nodes.filter(o => {
    const lbl = optLabel(o).toLowerCase();
    const val = optValue(o);
    return (matchBy !== 'label' && val !== '' && val === wanted) ||
      (matchBy !== 'value' && lbl === folded);
  });
  const summarizeOptions = nodes => nodes.slice(0, 40).map(o => optLabel(o) + (optDisabled(o) ? ' (disabled)' : ''));
  const finishMatch = (nodes, hits, extra = {}) => {
    const optionSummary = summarizeOptions(nodes);
    if (hits.length > 1) return { ok: false, reason: 'option_ambiguous', options: optionSummary };
    const target = hits[0];
    if (optDisabled(target)) return { ok: false, reason: 'option_disabled', disabled: [optLabel(target)], options: optionSummary };
    clickOptionNode(target);
    const chosenLabel = optLabel(target);
    return { ok: true, chose: chosenLabel, label: chosenLabel, value: optValue(target) || chosenLabel, ...extra };
  };
  let optionNodes = collectVisibleOptions(boxes);
  let hits = findMatches(optionNodes);
  if (hits.length) {
    const res = finishMatch(optionNodes, hits);
    if (res.ok) await waitFrame();
    return res;
  }
  // Bounded <Select showSearch> filter-input typing rescue when initial options miss wanted.
  const findSearchInput = currentBoxes => {
    try {
      if (String(trigger.tagName || '').toUpperCase() === 'INPUT' && !trigger.readOnly && !trigger.disabled) return trigger;
      const host = trigger.closest?.('.ant-select, .el-select, .arco-select, .semi-select, .t-select, .n-select, [role="combobox"]');
      const inHost = host?.querySelector?.(SEARCH_INPUT_SEL);
      if (inHost && inHost.isConnected && !inHost.readOnly && !inHost.disabled) return inHost;
      for (const box of currentBoxes) {
        const inBox = box?.querySelector?.(SEARCH_INPUT_SEL);
        if (inBox && inBox.isConnected && !inBox.readOnly && !inBox.disabled) return inBox;
      }
    } catch {}
    return null;
  };
  const searchInput = findSearchInput(boxes);
  if (searchInput) {
    try { searchInput.focus?.(); } catch {}
    try {
      const proto = typeof HTMLInputElement !== 'undefined' ? HTMLInputElement.prototype : null;
      const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
      const prevVal = searchInput.value;
      if (setter) setter.call(searchInput, wanted);
      else searchInput.value = wanted;
      try { searchInput._valueTracker?.setValue?.(prevVal); } catch {}
      const inputEv = typeof InputEvent === 'function'
        ? new InputEvent('input', { bubbles: true, composed: true, data: wanted, inputType: 'insertText' })
        : new Event('input', { bubbles: true, composed: true });
      searchInput.dispatchEvent(inputEv);
      searchInput.dispatchEvent(new Event('change', { bubbles: true }));
    } catch {}
    await waitFrame();
    await waitFrame();
    boxes = findListboxes();
    optionNodes = collectVisibleOptions(boxes);
    hits = findMatches(optionNodes);
    if (hits.length) {
      const res = finishMatch(optionNodes, hits, { usedSearch: true });
      if (res.ok) await waitFrame();
      return res;
    }
  }
  // Bounded virtual-list scroll rescue (<= 8 scroll steps) for virtualized option lists.
  const findScrollHolder = currentBoxes => {
    for (const box of currentBoxes) {
      try {
        const holder = (typeof box.matches === 'function' && box.matches(SCROLL_HOLDER_SEL))
          ? box
          : box.querySelector?.(SCROLL_HOLDER_SEL);
        if (holder && holder.scrollHeight > holder.clientHeight + 2) return holder;
        if (box.scrollHeight > box.clientHeight + 2) return box;
      } catch {}
    }
    return null;
  };
  const holder = findScrollHolder(boxes);
  if (holder) {
    const seenLabels = new Set(optionNodes.map(optLabel));
    if (holder.scrollTop > 0) {
      holder.scrollTop = 0;
      try { holder.dispatchEvent(new Event('scroll', { bubbles: false })); } catch {}
      await waitFrame();
      optionNodes = collectVisibleOptions(boxes);
      hits = findMatches(optionNodes);
      if (hits.length) {
        const res = finishMatch(optionNodes, hits, { usedVirtualScroll: true, scrollSteps: 0 });
        if (res.ok) await waitFrame();
        return res;
      }
    }
    for (let step = 1; step <= MAX_VIRTUAL_SCROLL_STEPS; step++) {
      const beforeTop = Number(holder.scrollTop) || 0;
      const maxTop = Math.max(0, (Number(holder.scrollHeight) || 0) - (Number(holder.clientHeight) || 0));
      const delta = Math.max(120, Math.floor((Number(holder.clientHeight) || 200) * 0.75));
      const nextTop = Math.min(maxTop, beforeTop + delta);
      if (nextTop <= beforeTop + 1) break;
      holder.scrollTop = nextTop;
      try { holder.dispatchEvent(new Event('scroll', { bubbles: false })); } catch {}
      await waitFrame();
      boxes = findListboxes();
      optionNodes = collectVisibleOptions(boxes);
      for (const n of optionNodes) seenLabels.add(optLabel(n));
      hits = findMatches(optionNodes);
      if (hits.length) {
        const res = finishMatch(optionNodes, hits, { usedVirtualScroll: true, scrollSteps: step });
        if (res.ok) await waitFrame();
        return res;
      }
      if (holder.scrollTop >= maxTop - 2) break;
    }
    return { ok: false, reason: 'option_not_found', options: Array.from(seenLabels).filter(Boolean).slice(0, 40) };
  }
  return { ok: false, reason: 'option_not_found', options: summarizeOptions(optionNodes) };
}`;

// Bounded custom date picker cell selector supporting AntD, Element, Arco, Semi,
// TDesign, Naive UI, MUI, Flatpickr, React DatePicker, and ARIA calendar grids.
const SELECT_DATE_PICKER_CELL = `async function (wantedDate) {
  if (typeof wantedDate !== 'string') return { ok: false, reason: 'invalid_arguments' };
  const raw = wantedDate.replace(/[\\x00-\\x1f\\x7f]/g, '').trim().slice(0, 64);
  if (!raw) return { ok: false, reason: 'invalid_arguments' };
  const el = this && this.nodeType === 1 ? this : this?.parentElement;
  if (!el || !el.isConnected) return { ok: false, reason: 'target_missing' };
  const TRIGGER_SEL = '.ant-picker, .ant-calendar-picker, .el-date-editor, .arco-picker, .semi-datepicker, .t-date-picker, .n-date-picker, .MuiPickersInputBase-root, .MuiDateCalendar-root, .react-datepicker-wrapper, .flatpickr-wrapper, [data-date-picker]';
  const POPUP_SEL = '.ant-picker-dropdown:not(.ant-picker-dropdown-hidden), .el-picker-panel, .arco-picker-container, .arco-picker-popup, .arco-trigger-popup .arco-picker, .semi-datepicker-popover, .semi-datepicker-month, .semi-datepicker-panel, .t-date-picker__panel, .t-date-picker__panel-date, .n-date-panel, .n-date-panel-calendar, .MuiPickersPopper-root, .MuiDateCalendar-root, .flatpickr-calendar.open, .react-datepicker, [role="dialog"] [role="grid"], [data-date-picker-popup]';
  const CELL_SEL = '.ant-picker-cell-in-view, .el-date-table td.available, .arco-picker-cell-in-view, .semi-datepicker-day:not(.semi-datepicker-day-prev):not(.semi-datepicker-day-next), .t-date-picker__cell:not(.t-date-picker__cell--out-of-month), .n-date-panel-date:not(.n-date-panel-date--excluded), .MuiPickersDay-root, .flatpickr-day:not(.prevMonthDay):not(.nextMonthDay), .react-datepicker__day:not(.react-datepicker__day--outside-month), [role="gridcell"], [data-date]';
  const DISABLED_CELL_CLASSES = [
    'ant-picker-cell-disabled', 'disabled', 'is-disabled',
    'arco-picker-cell-disabled', 'semi-datepicker-day-disabled',
    't-date-picker__cell--disabled', 't-is-disabled',
    'n-date-panel-date--disabled', 'flatpickr-disabled', 'react-datepicker__day--disabled',
  ];
  const trigger = el.closest?.(TRIGGER_SEL) || el;
  const isVisible = node => {
    if (!node || node.nodeType !== 1 || !node.isConnected) return false;
    try {
      const cs = getComputedStyle(node);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
    } catch {}
    const r = node.getBoundingClientRect?.();
    return Boolean(r && r.width > 0 && r.height > 0);
  };
  const findPopups = () => {
    const out = [];
    const seen = new Set();
    const add = n => { if (n && n.nodeType === 1 && !seen.has(n) && isVisible(n)) { seen.add(n); out.push(n); } };
    if (typeof el.matches === 'function' && el.matches(POPUP_SEL)) add(el);
    const root = typeof trigger.getRootNode === 'function' ? trigger.getRootNode() : document;
    for (const attr of ['aria-controls', 'aria-owns']) {
      const ids = String(trigger.getAttribute?.(attr) || el.getAttribute?.(attr) || '').trim();
      if (!ids) continue;
      for (const id of ids.split(/\\s+/)) {
        add(root?.getElementById?.(id) || document.getElementById?.(id));
      }
    }
    if (!out.length && typeof document?.querySelectorAll === 'function') {
      for (const cand of document.querySelectorAll(POPUP_SEL)) {
        add(cand);
        if (out.length >= 12) break;
      }
    }
    return out;
  };
  const waitFrame = () => new Promise(r => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => r()) : setTimeout(r, 16)));
  let popups = findPopups();
  if (!popups.length) {
    try { trigger.focus?.(); } catch {}
    try { trigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); } catch {}
    try { trigger.click?.(); } catch {}
    for (let i = 0; i < 6 && !popups.length; i++) {
      await waitFrame();
      popups = findPopups();
    }
  }
  if (!popups.length) return { ok: false, reason: 'calendar_popup_not_found' };
  const m = /^(\\d{4})[-/.](\\d{1,2})[-/.](\\d{1,2})$/.exec(raw);
  const year = m ? Number(m[1]) : null;
  const month = m ? Number(m[2]) : null;
  const day = m ? Number(m[3]) : null;
  const iso = m ? (m[1] + '-' + String(month).padStart(2, '0') + '-' + String(day).padStart(2, '0')) : raw;
  const monthNames = ['january','february','march','april','may','june','july','august','september','october','november','december'];
  const shortMonths = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
  const popup = popups[popups.length - 1];
  const headerText = String(popup.innerText || popup.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 400).toLowerCase();
  const headerMatchesMonth = Boolean(
    year && month && month >= 1 && month <= 12 && headerText.includes(String(year)) && (
      headerText.includes(monthNames[month - 1])
      || headerText.includes(shortMonths[month - 1])
      || headerText.includes(month + '月')
      || headerText.includes(String(month).padStart(2, '0') + '月')
      || headerText.includes(year + '-' + String(month).padStart(2, '0'))
      || headerText.includes(year + '/' + String(month).padStart(2, '0'))
    )
  );
  const cellDisabled = c => c.disabled === true || c.getAttribute?.('aria-disabled') === 'true' || DISABLED_CELL_CLASSES.some(cls => c.classList?.contains?.(cls));
  const rawCells = typeof popup.querySelectorAll === 'function' ? popup.querySelectorAll(CELL_SEL) : [];
  const cells = [];
  const cellSeen = new Set();
  for (let i = 0; i < rawCells.length && cells.length < 200; i++) {
    const c = rawCells[i];
    if (c && !cellSeen.has(c) && isVisible(c)) { cellSeen.add(c); cells.push(c); }
  }
  const hits = [];
  for (const c of cells) {
    const title = String(c.getAttribute?.('title') || '').trim();
    const dataDate = String(c.getAttribute?.('data-date') || c.getAttribute?.('data-value') || '').trim();
    const aria = String(c.getAttribute?.('aria-label') || '').trim();
    const txt = String(c.innerText || c.textContent || '').replace(/\\s+/g, ' ').trim();
    let matched = false;
    let label = '';
    if (title === iso || dataDate === iso || title === raw || dataDate === raw) {
      matched = true;
      label = title || dataDate || txt;
    } else if (year && month && day && month >= 1 && month <= 12 && aria) {
      const al = aria.toLowerCase();
      if (al.includes(String(year)) && (al.includes(monthNames[month - 1]) || al.includes(shortMonths[month - 1]) || al.includes(month + '月')) && new RegExp('(^|\\\\D)' + day + '(\\\\D|$)').test(al)) {
        matched = true;
        label = aria;
      }
    } else if (day && headerMatchesMonth && txt === String(day)) {
      matched = true;
      label = iso;
    }
    if (matched) hits.push({ cell: c, label: label || iso, disabled: cellDisabled(c) });
  }
  if (!hits.length) {
    return { ok: false, reason: 'date_not_in_view', wanted: iso, scannedCells: cells.length };
  }
  const enabledHits = hits.filter(h => !h.disabled);
  if (!enabledHits.length) {
    return { ok: false, reason: 'cell_disabled', wanted: iso, label: hits[0].label };
  }
  if (enabledHits.length > 1) {
    return { ok: false, reason: 'cell_ambiguous', wanted: iso, matchCount: enabledHits.length };
  }
  const chosen = enabledHits[0];
  try { chosen.cell.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }); } catch {}
  try { chosen.cell.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); } catch {}
  try { chosen.cell.click?.(); } catch {}
  try { chosen.cell.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true })); } catch {}
  await waitFrame();
  return { ok: true, date: iso, chose: chosen.label, label: chosen.label };
}`;

const PREPARE_EDITABLE_SELECTION = `function () {
  const el = this && this.nodeType === 1 ? this : this?.parentElement;
  if (!el || !el.isConnected) return { ok: false, reason: 'target_missing' };
  const tag = String(el.tagName || '').toUpperCase();
  const cls = typeof el.className === 'string' ? el.className : '';
  const proxyEditorInput = tag === 'TEXTAREA' && (
    /\\b(?:inputarea|ace_text-input|xterm-helper-textarea)\\b/.test(cls) ||
    Boolean(el.closest?.('.monaco-editor, .CodeMirror, .ace_editor, .xterm'))
  );
  try { el.focus?.({ preventScroll: true }); } catch { try { el.focus?.(); } catch {} }
  if (proxyEditorInput) {
    return { ok: true, method: 'keyboard_select_all_recommended', proxyEditorInput: true };
  }
  if (typeof el.select === 'function' && (tag === 'INPUT' || tag === 'TEXTAREA')) {
    el.select();
    return { ok: true, method: 'select', proxyEditorInput: false };
  }
  const doc = el.ownerDocument || document;
  const win = doc.defaultView || globalThis;
  const range = doc.createRange();
  range.selectNodeContents(el);
  const sel = typeof win.getSelection === 'function' ? win.getSelection() : getSelection();
  if (sel) {
    sel.removeAllRanges();
    sel.addRange(range);
  }
  return { ok: true, method: 'range', proxyEditorInput: false };
}`;

// Verify Ctrl+A stayed inside the editor container; if it escaped to the whole page, re-select editable contents safely.
const CHECK_SELECTION_FENCE = `function () {
  if (!this || this.nodeType !== 1 || !this.isConnected) return { fenced: false };
  try {
    const doc = this.ownerDocument || (typeof document !== 'undefined' ? document : null);
    const win = doc?.defaultView || (typeof window !== 'undefined' ? window : globalThis);
    const sel = win?.getSelection?.();
    if (!sel || sel.rangeCount === 0) return { fenced: true, empty: true };
    const isBody = this === doc?.body;
    const aIn = isBody || (sel.anchorNode && (sel.anchorNode === this || (typeof this.contains === 'function' && this.contains(sel.anchorNode))));
    const fIn = isBody || (sel.focusNode && (sel.focusNode === this || (typeof this.contains === 'function' && this.contains(sel.focusNode))));
    if (aIn && fIn) return { fenced: true, escaped: false };
    sel.removeAllRanges();
    const range = doc.createRange();
    const isSkip = n => n && n.nodeType === 1 && (
      n.getAttribute?.('aria-hidden') === 'true' ||
      n.getAttribute?.('data-slate-placeholder') === 'true' ||
      n.hasAttribute?.('data-slate-zero-width') ||
      n.hasAttribute?.('data-placeholder-node') ||
      n.hasAttribute?.('data-lexical-placeholder') ||
      n.classList?.contains?.('public-DraftEditorPlaceholder-root') ||
      n.classList?.contains?.('cm-placeholder') ||
      n.classList?.contains?.('cm-widgetBuffer') ||
      n.classList?.contains?.('ProseMirror-widget') ||
      n.getAttribute?.('contenteditable') === 'false'
    );
    const keepNodes = Array.from(this.childNodes || []).filter(n => !isSkip(n));
    if (keepNodes.length) {
      range.setStartBefore(keepNodes[0]);
      range.setEndAfter(keepNodes[keepNodes.length - 1]);
    } else {
      range.selectNodeContents(this);
    }
    sel.addRange(range);
    return { fenced: true, escaped: true };
  } catch {
    return { fenced: false };
  }
}`;

const BLUR_ELEMENT = `function () {
  const el = this && this.nodeType === 1 ? this : this?.parentElement;
  if (!el || !el.isConnected) return { ok: false, blurred: false, reason: 'target_missing' };
  if (typeof el.blur === 'function') {
    try { el.blur(); return { ok: true, blurred: true }; } catch { return { ok: false, blurred: false }; }
  }
  return { ok: false, blurred: false };
}`;

// Strictly read-only autofilled password mask detector: ZERO value/text reads!
const PROBE_AUTOFILL_MASK = `function () {
  const checkMask = el => {
    if (!el || el.nodeType !== 1 || !el.isConnected) return null;
    const tag = String(el.tagName || '').toLowerCase();
    const rawType = String(el.getAttribute?.('type') || (typeof el.type === 'string' ? el.type : '') || '').trim().toLowerCase();
    const ac = String(el.getAttribute?.('autocomplete') || '').trim().toLowerCase();
    let autofilled = false;
    if (typeof el.matches === 'function') {
      try { autofilled = Boolean(el.matches(':autofill')); } catch {}
      if (!autofilled) {
        try { autofilled = Boolean(el.matches(':-webkit-autofill')); } catch {}
      }
    }
    let hasTextSecurity = false;
    if (typeof getComputedStyle === 'function') {
      try {
        const cs = getComputedStyle(el);
        const ts = String(cs?.webkitTextSecurity || cs?.getPropertyValue?.('-webkit-text-security') || '').trim().toLowerCase();
        hasTextSecurity = Boolean(ts && ts !== 'none');
      } catch {}
    }
    const isPasswordMask = rawType === 'password' || hasTextSecurity ||
      /(?:^|\\s)(?:current-password|new-password|one-time-code)(?:\\s|$)/i.test(ac);
    return {
      ok: true,
      readOnly: true,
      autofilled,
      isPasswordMask,
      hasTextSecurity,
      tag,
      ...(rawType ? { type: rawType } : {}),
    };
  };
  if (this && this.nodeType === 1) {
    const single = checkMask(this);
    return single || { ok: false, readOnly: true, autofilled: false, isPasswordMask: false, hasTextSecurity: false };
  }
  const doc = typeof document !== 'undefined' ? document : null;
  if (!doc || typeof doc.querySelectorAll !== 'function') {
    return { ok: false, readOnly: true, autofilled: false, autofilledCount: 0, passwordCount: 0 };
  }
  let nodes = [];
  try {
    nodes = doc.querySelectorAll('input[type="password"], input[autocomplete*="password" i], input[autocomplete="one-time-code"]');
  } catch {
    try { nodes = doc.querySelectorAll('input[type="password"]'); } catch {}
  }
  let passwordCount = 0;
  let autofilledCount = 0;
  for (let i = 0; i < nodes.length && i < 16; i++) {
    const info = checkMask(nodes[i]);
    if (!info) continue;
    passwordCount++;
    if (info.autofilled) autofilledCount++;
  }
  return {
    ok: true,
    readOnly: true,
    autofilled: autofilledCount > 0,
    autofilledCount,
    passwordCount,
  };
}`;

const PASTE_PLAIN_TEXT = `async function (text) {
  if (typeof text !== 'string') return { ok: false, reason: 'invalid_arguments' };
  const safeRead = ${readSafeValue.toString()};
  const el = this && this.nodeType === 1 ? this : this?.parentElement;
  if (!el || !el.isConnected) return { ok: false, reason: 'target_missing' };
  const MANAGED_EDITOR_SEL = '.ProseMirror, [data-slate-editor], [data-lexical-editor], .ql-editor, .cm-content, .monaco-editor';
  const isManagedRichEditor = node => {
    if (!node || node.nodeType !== 1) return false;
    try {
      if (typeof node.matches === 'function' && node.matches(MANAGED_EDITOR_SEL)) return true;
      if (typeof node.closest === 'function' && node.closest(MANAGED_EDITOR_SEL)) return true;
    } catch {}
    try {
      const cls = typeof node.className === 'string' ? node.className : '';
      if (/(?:^|\\s)(?:ProseMirror|ql-editor|cm-content|monaco-editor)(?:\\s|$)/.test(cls)) return true;
      if (node.getAttribute?.('data-slate-editor') !== null && node.getAttribute?.('data-slate-editor') !== undefined) return true;
      if (node.getAttribute?.('data-lexical-editor') !== null && node.getAttribute?.('data-lexical-editor') !== undefined) return true;
    } catch {}
    return false;
  };
  const settleFrame = () => new Promise(resolve => {
    if (typeof requestAnimationFrame === 'function') {
      let doneFlag = false;
      const finish = () => { if (!doneFlag) { doneFlag = true; resolve(); } };
      requestAnimationFrame(() => {
        if (typeof setTimeout === 'function') setTimeout(finish, 0);
        else finish();
      });
      if (typeof setTimeout === 'function') setTimeout(finish, 80);
    } else if (typeof setTimeout === 'function') {
      setTimeout(resolve, 0);
    } else {
      Promise.resolve().then(resolve);
    }
  });
  const managedEditor = isManagedRichEditor(el);
  const before = safeRead(el);
  let method = 'none';
  let dispatchedPaste = false;
  try {
    if (typeof DataTransfer === 'function' && typeof ClipboardEvent === 'function') {
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
      el.dispatchEvent(ev);
      dispatchedPaste = true;
      if (ev.defaultPrevented) method = 'paste_event';
    }
  } catch {}
  if (dispatchedPaste) {
    await settleFrame();
    if (method === 'none' && safeRead(el) !== before) {
      method = 'paste_event';
    }
  }
  let fallbackBlocked = false;
  if (method === 'none') {
    if (managedEditor) {
      // Never mutate DOM directly on ProseMirror/Slate/Lexical/Quill/CodeMirror/Monaco editors.
      fallbackBlocked = true;
    } else {
      const doc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
      try {
        if (doc && typeof doc.execCommand === 'function' && doc.execCommand('insertText', false, text)) {
          method = 'execCommand';
        }
      } catch {}
      if (method === 'none') {
        const tag = String(el.tagName || '').toUpperCase();
        if (tag === 'INPUT' || tag === 'TEXTAREA') {
          const proto = tag === 'TEXTAREA' && typeof HTMLTextAreaElement !== 'undefined'
            ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          const prev = el.value;
          if (setter) setter.call(el, text);
          else el.value = text;
          try { el._valueTracker?.setValue?.(prev); } catch {}
          el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          method = 'value_setter';
        } else {
          el.textContent = text;
          el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          method = 'textContent';
        }
      }
      await settleFrame();
    }
  }
  const after = safeRead(el);
  const changed = after !== before;
  return {
    ok: true,
    handled: Boolean(method === 'paste_event' || changed || (!managedEditor && method !== 'none' && after === text)),
    method,
    changed,
    managedEditor,
    fallbackBlocked,
    value: after,
  };
}`;

// Pure zero-innerHTML allowlist HTML sanitizer shared by debug-policy.js and PASTE_HTML.
// Strict tag allowlist: table,thead,tbody,tr,th,td,p,br,ul,ol,li,strong,em,b,i,code,pre,a[href^=https://].
// Strips <script>, <style>, <svg>, <iframe>, all on* handlers, and all non-https:// URLs.
function sanitizePasteHtml(rawHtml) {
  const MAX_INPUT = 65536;
  const MAX_OUTPUT = 65536;
  const MAX_DEPTH = 32;
  const MAX_NODES = 2000;
  const ALLOWED_TAGS = new Set([
    'table', 'thead', 'tbody', 'tr', 'th', 'td',
    'p', 'br', 'ul', 'ol', 'li',
    'strong', 'em', 'b', 'i', 'code', 'pre', 'a',
  ]);
  const DROP_SUBTREE_TAGS = new Set([
    'script', 'style', 'noscript', 'iframe', 'object', 'embed',
    'applet', 'svg', 'math', 'template', 'head', 'title', 'textarea', 'xmp',
  ]);
  const BLOCK_BREAK_TAGS = new Set(['p', 'tr', 'li', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'section', 'article']);
  const src = String(rawHtml ?? '');
  const truncatedInput = src.length > MAX_INPUT;
  const input = truncatedInput ? src.slice(0, MAX_INPUT) : src;
  const decodeEntities = str => String(str).replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]{2,8}));/gi, (full, hex, dec, named) => {
    if (hex) {
      const cp = parseInt(hex, 16);
      if (cp > 0 && cp <= 0x10ffff) { try { return String.fromCodePoint(cp); } catch {} }
      return '';
    }
    if (dec) {
      const cp = parseInt(dec, 10);
      if (cp > 0 && cp <= 0x10ffff) { try { return String.fromCodePoint(cp); } catch {} }
      return '';
    }
    const low = String(named || '').toLowerCase();
    if (low === 'lt') return '<';
    if (low === 'gt') return '>';
    if (low === 'amp') return '&';
    if (low === 'quot') return '"';
    if (low === 'apos') return "'";
    if (low === 'nbsp') return ' ';
    return full;
  });
  const escapeHtml = str => String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
  const safeHttpsHref = rawVal => {
    const decoded = decodeEntities(String(rawVal ?? ''));
    const cleaned = decoded.replace(/[\x00-\x1f\x7f]/g, '').trim();
    if (!/^https:\/\//i.test(cleaned) || /\s/.test(cleaned)) return '';
    try {
      const u = new URL(cleaned);
      if (u.protocol !== 'https:' || u.username || u.password || !u.hostname) return '';
      return u.href.slice(0, 2048);
    } catch {
      return '';
    }
  };
  const rootChildren = [];
  const nodeStack = [{ tag: null, children: rootChildren }];
  const dropStack = [];
  let htmlParts = [];
  let htmlLen = 0;
  let plainParts = [];
  let nodeCount = 0;
  let strippedTags = 0;
  let strippedAttrs = 0;
  let truncated = truncatedInput;
  const pushHtml = chunk => {
    if (!chunk) return;
    if (htmlLen + chunk.length > MAX_OUTPUT) {
      truncated = true;
      return;
    }
    htmlParts.push(chunk);
    htmlLen += chunk.length;
  };
  const pushPlain = chunk => {
    if (!chunk) return;
    plainParts.push(chunk);
  };
  const closeToTag = targetTag => {
    let idx = -1;
    for (let k = nodeStack.length - 1; k >= 1; k--) {
      if (nodeStack[k].tag === targetTag) { idx = k; break; }
    }
    if (idx < 1) return;
    while (nodeStack.length - 1 >= idx) {
      const popped = nodeStack.pop();
      pushHtml('</' + popped.tag + '>');
      if (popped.tag === 'td' || popped.tag === 'th') pushPlain('\t');
      else if (BLOCK_BREAK_TAGS.has(popped.tag)) pushPlain('\n');
    }
  };
  const parseHrefAndCountAttrs = (tagName, attrSlice) => {
    let href = '';
    const attrRe = /([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let m;
    while ((m = attrRe.exec(attrSlice)) !== null) {
      const attrName = String(m[1] || '').toLowerCase();
      if (!attrName) continue;
      const rawVal = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : ''));
      if (tagName === 'a' && attrName === 'href') {
        const safe = safeHttpsHref(rawVal);
        if (safe) href = safe;
        else strippedAttrs++;
      } else {
        strippedAttrs++;
      }
    }
    return href;
  };
  let pos = 0;
  const len = input.length;
  while (pos < len) {
    const lt = input.indexOf('<', pos);
    const textEnd = lt < 0 ? len : lt;
    if (textEnd > pos && dropStack.length === 0) {
      const rawText = input.slice(pos, textEnd);
      const decoded = decodeEntities(rawText).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
      if (decoded) {
        pushHtml(escapeHtml(decoded));
        pushPlain(decoded);
        if (nodeCount < MAX_NODES) {
          nodeStack[nodeStack.length - 1].children.push({ text: decoded });
          nodeCount++;
        }
      }
    }
    if (lt < 0) break;
    // HTML comment <!-- ... -->
    if (input.startsWith('<!--', lt)) {
      const endComment = input.indexOf('-->', lt + 4);
      strippedTags++;
      pos = endComment < 0 ? len : endComment + 3;
      continue;
    }
    // Doctype / declaration / processing instruction
    if (input[lt + 1] === '!' || input[lt + 1] === '?') {
      const gtDecl = input.indexOf('>', lt + 2);
      strippedTags++;
      pos = gtDecl < 0 ? len : gtDecl + 1;
      continue;
    }
    // Locate tag closing '>' respecting quotes
    let gt = -1;
    let quote = '';
    for (let j = lt + 1; j < len; j++) {
      const ch = input[j];
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        gt = j;
        break;
      }
    }
    if (gt < 0) {
      // Unterminated '<' treated as literal escaped text if not inside dropped subtree
      if (dropStack.length === 0) {
        const rest = decodeEntities(input.slice(lt)).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
        if (rest) {
          pushHtml(escapeHtml(rest));
          pushPlain(rest);
          if (nodeCount < MAX_NODES) {
            nodeStack[nodeStack.length - 1].children.push({ text: rest });
            nodeCount++;
          }
        }
      }
      break;
    }
    const inside = input.slice(lt + 1, gt).trim();
    pos = gt + 1;
    if (!inside) continue;
    const isClosing = inside[0] === '/';
    const selfClosing = !isClosing && inside[inside.length - 1] === '/';
    const body = (isClosing ? inside.slice(1) : (selfClosing ? inside.slice(0, -1) : inside)).trim();
    const nameMatch = /^([a-zA-Z][a-zA-Z0-9:-]*)/.exec(body);
    if (!nameMatch) continue;
    const tag = nameMatch[1].toLowerCase();
    const attrSlice = body.slice(nameMatch[0].length);
    if (dropStack.length > 0) {
      if (isClosing) {
        const dIdx = dropStack.lastIndexOf(tag);
        if (dIdx >= 0) dropStack.length = dIdx;
      } else if (!selfClosing && DROP_SUBTREE_TAGS.has(tag)) {
        dropStack.push(tag);
      }
      continue;
    }
    if (isClosing) {
      if (ALLOWED_TAGS.has(tag) && tag !== 'br') closeToTag(tag);
      else if (BLOCK_BREAK_TAGS.has(tag)) pushPlain('\n');
      continue;
    }
    if (DROP_SUBTREE_TAGS.has(tag)) {
      strippedTags++;
      if (!selfClosing) dropStack.push(tag);
      continue;
    }
    if (!ALLOWED_TAGS.has(tag)) {
      strippedTags++;
      if (BLOCK_BREAK_TAGS.has(tag)) pushPlain('\n');
      continue;
    }
    if (tag === 'br') {
      if (attrSlice.trim()) parseHrefAndCountAttrs(tag, attrSlice);
      pushHtml('<br>');
      pushPlain('\n');
      if (nodeCount < MAX_NODES) {
        nodeStack[nodeStack.length - 1].children.push({ tag: 'br', children: [] });
        nodeCount++;
      }
      continue;
    }
    if (nodeStack.length - 1 >= MAX_DEPTH || nodeCount >= MAX_NODES) {
      strippedTags++;
      continue;
    }
    const href = parseHrefAndCountAttrs(tag, attrSlice);
    const node = { tag, ...(href ? { href } : {}), children: [] };
    nodeStack[nodeStack.length - 1].children.push(node);
    nodeCount++;
    pushHtml(href ? ('<' + tag + ' href="' + escapeHtml(href) + '">') : ('<' + tag + '>'));
    if (!selfClosing) {
      nodeStack.push(node);
    } else {
      pushHtml('</' + tag + '>');
    }
  }
  while (nodeStack.length > 1) {
    const popped = nodeStack.pop();
    pushHtml('</' + popped.tag + '>');
  }
  const plainText = plainParts.join('')
    .replace(/\t+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return {
    html: htmlParts.join(''),
    plainText,
    nodes: rootChildren,
    strippedTags,
    strippedAttrs,
    truncated,
  };
}

// Strict allowlist HTML paste into rich editors (zero innerHTML).
const PASTE_HTML = `async function (rawHtml, plainFallback = '') {
  if (typeof rawHtml !== 'string') return { ok: false, reason: 'invalid_arguments' };
  const safeRead = ${readSafeValue.toString()};
  const sanitize = ${sanitizePasteHtml.toString()};
  const el = this && this.nodeType === 1 ? this : this?.parentElement;
  if (!el || !el.isConnected) return { ok: false, reason: 'target_missing' };
  const MANAGED_EDITOR_SEL = '.ProseMirror, [data-slate-editor], [data-lexical-editor], .ql-editor, .cm-content, .monaco-editor';
  const isManagedRichEditor = node => {
    if (!node || node.nodeType !== 1) return false;
    try {
      if (typeof node.matches === 'function' && node.matches(MANAGED_EDITOR_SEL)) return true;
      if (typeof node.closest === 'function' && node.closest(MANAGED_EDITOR_SEL)) return true;
    } catch {}
    try {
      const cls = typeof node.className === 'string' ? node.className : '';
      if (/(?:^|\\s)(?:ProseMirror|ql-editor|cm-content|monaco-editor)(?:\\s|$)/.test(cls)) return true;
      if (node.getAttribute?.('data-slate-editor') !== null && node.getAttribute?.('data-slate-editor') !== undefined) return true;
      if (node.getAttribute?.('data-lexical-editor') !== null && node.getAttribute?.('data-lexical-editor') !== undefined) return true;
    } catch {}
    return false;
  };
  const settleFrame = () => new Promise(resolve => {
    if (typeof requestAnimationFrame === 'function') {
      let doneFlag = false;
      const finish = () => { if (!doneFlag) { doneFlag = true; resolve(); } };
      requestAnimationFrame(() => {
        if (typeof setTimeout === 'function') setTimeout(finish, 0);
        else finish();
      });
      if (typeof setTimeout === 'function') setTimeout(finish, 80);
    } else if (typeof setTimeout === 'function') {
      setTimeout(resolve, 0);
    } else {
      Promise.resolve().then(resolve);
    }
  });
  const managedEditor = isManagedRichEditor(el);
  const cleaned = sanitize(rawHtml);
  const cleanHtml = cleaned.html;
  const fallbackText = typeof plainFallback === 'string' && plainFallback.trim()
    ? plainFallback.replace(/[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f]/g, '')
    : cleaned.plainText;
  const before = safeRead(el);
  let method = 'none';
  let dispatchedPaste = false;
  try {
    if (typeof DataTransfer === 'function' && typeof ClipboardEvent === 'function') {
      const dt = new DataTransfer();
      if (cleanHtml) dt.setData('text/html', cleanHtml);
      dt.setData('text/plain', fallbackText);
      const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
      el.dispatchEvent(ev);
      dispatchedPaste = true;
      if (ev.defaultPrevented) method = 'paste_event';
    }
  } catch {}
  if (dispatchedPaste) {
    await settleFrame();
    if (method === 'none' && safeRead(el) !== before) {
      method = 'paste_event';
    }
  }
  const doc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
  const tag = String(el.tagName || '').toUpperCase();
  let fallbackBlocked = false;
  if (method === 'none') {
    if (managedEditor) {
      // Never mutate managed rich editor DOM via appendChild/insertNode/textContent.
      fallbackBlocked = true;
    } else if (tag === 'INPUT' || tag === 'TEXTAREA') {
      const proto = tag === 'TEXTAREA' && typeof HTMLTextAreaElement !== 'undefined'
        ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      const prev = el.value;
      if (setter) setter.call(el, fallbackText);
      else el.value = fallbackText;
      try { el._valueTracker?.setValue?.(prev); } catch {}
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      method = 'plain_value_fallback';
      await settleFrame();
    } else if (doc && typeof doc.createElement === 'function') {
      const buildNode = spec => {
        if (!spec) return null;
        if (typeof spec.text === 'string') {
          return typeof doc.createTextNode === 'function' ? doc.createTextNode(spec.text) : null;
        }
        const domEl = doc.createElement(spec.tag);
        if (spec.tag === 'a' && typeof spec.href === 'string' && /^https:\\/\\//i.test(spec.href)) {
          domEl.setAttribute('href', spec.href);
        }
        if (Array.isArray(spec.children)) {
          for (const ch of spec.children) {
            const childNode = buildNode(ch);
            if (childNode) {
              if (typeof domEl.appendChild === 'function') domEl.appendChild(childNode);
              else if (typeof domEl.append === 'function') domEl.append(childNode);
            }
          }
        }
        return domEl;
      };
      const frag = typeof doc.createDocumentFragment === 'function' ? doc.createDocumentFragment() : null;
      const built = [];
      for (const spec of cleaned.nodes) {
        const node = buildNode(spec);
        if (!node) continue;
        built.push(node);
        if (frag && typeof frag.appendChild === 'function') frag.appendChild(node);
      }
      if (built.length) {
        let insertedViaRange = false;
        try {
          const win = doc.defaultView || globalThis;
          const sel = typeof win.getSelection === 'function' ? win.getSelection() : null;
          if (sel && sel.rangeCount > 0) {
            const range = sel.getRangeAt(0);
            if (range && typeof el.contains === 'function' && el.contains(range.commonAncestorContainer)) {
              range.deleteContents();
              range.insertNode(frag || built[0]);
              insertedViaRange = true;
            }
          }
        } catch {}
        if (!insertedViaRange) {
          if (frag && typeof el.appendChild === 'function') el.appendChild(frag);
          else {
            for (const n of built) {
              if (typeof el.appendChild === 'function') el.appendChild(n);
              else if (typeof el.append === 'function') el.append(n);
            }
          }
        }
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        method = 'dom_nodes';
      } else if (fallbackText) {
        el.textContent = fallbackText;
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        method = 'plain_text_fallback';
      }
      await settleFrame();
    }
  }
  const after = safeRead(el);
  const changed = after !== before;
  return {
    ok: true,
    handled: Boolean(method === 'paste_event' || method === 'dom_nodes' || changed),
    method,
    changed,
    managedEditor,
    fallbackBlocked,
    sanitizedHtml: cleanHtml,
    plainText: fallbackText,
    strippedTags: cleaned.strippedTags,
    strippedAttrs: cleaned.strippedAttrs,
    truncated: cleaned.truncated,
    value: after,
  };
}`;

// Bounded read-only HTML <table> / ARIA [role="table"|"grid"] TSV + JSON-LD/OpenGraph summary.
// Redacts password and sensitive cells; never reads secret input values.
const STRUCTURED_EXCERPT = `function () {
  const MAX_TABLES = 4;
  const MAX_ROWS = 25;
  const MAX_COLS = 20;
  const MAX_CELL_CHARS = 200;
  const MAX_TSV_CHARS = 8000;
  const MAX_OG_KEYS = 12;
  const MAX_JSONLD = 4;
  const safeRead = ${readSafeValue.toString()};
  const rootEl = (this && this.nodeType === 1) ? this : (typeof document !== 'undefined' ? (document.body || document.documentElement) : null);
  if (!rootEl) {
    return { ok: false, untrustedPageText: true, tables: [], metadata: { openGraph: {}, jsonLd: [] }, redactedCells: 0, truncated: false };
  }
  const SECRET_RE = /(?:bearer\\s+[a-z0-9._-]{8,}|eyJ[a-z0-9_-]{8,}\\.[a-z0-9_-]{6,}|(?:sk|pk|ghp|gho|github_pat|xoxb|xoxp|AIza)[_-]?[a-z0-9_-]{8,}|(?:password|passwd|otp|verification\\s*code|passcode|token|secret|api[_-]?key|验证码|密码|口令)\\s*[:=：]\\s*[^\\s,;，；]{4,})/gi;
  const SENSITIVE_HEADER_RE = /(?:^|[^a-z0-9])(?:password|passwd|pwd|secret|token|api[-_ ]?key|private[-_ ]?key|cvv|cvc|otp|pin)(?=$|[^a-z0-9])|密码|密钥|私钥|验证码|安全码|口令/i;
  const SENSITIVE_AC_RE = /(?:^|\\s)(?:current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp|webauthn)(?:\\s|$)/i;
  const cleanCellStr = raw => String(raw ?? '')
    .replace(/[\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u206F\\uFEFF]/g, '')
    .replace(/[\\x00-\\x1f\\x7f\\t\\r\\n]+/g, ' ')
    .replace(/\\s+/g, ' ')
    .trim()
    .replace(SECRET_RE, '[redacted]')
    .slice(0, MAX_CELL_CHARS);
  const sanitizeHttpUrl = raw => {
    if (typeof raw !== 'string' || !raw.trim()) return '';
    try {
      const u = new URL(raw.trim());
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
      u.username = '';
      u.password = '';
      u.search = '';
      u.hash = '';
      return u.href.slice(0, 240);
    } catch { return ''; }
  };
  const isHidden = el => {
    if (!el || el.nodeType !== 1) return true;
    if (el.hidden === true || el.getAttribute?.('aria-hidden') === 'true') return true;
    if (el.closest?.('[data-dsh-browser-status]')) return true;
    if (typeof getComputedStyle === 'function') {
      try {
        const cs = getComputedStyle(el);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse')) return true;
      } catch {}
    }
    return false;
  };
  let redactedCells = 0;
  let truncated = false;
  const readCellText = (cell, sensitiveCol) => {
    if (!cell) return '';
    if (sensitiveCol) {
      redactedCells++;
      return '[redacted]';
    }
    try {
      const inputs = typeof cell.querySelectorAll === 'function' ? cell.querySelectorAll('input, textarea, select') : [];
      for (const inp of inputs) {
        const tp = String(inp.getAttribute?.('type') || inp.type || '').toLowerCase();
        const ac = String(inp.getAttribute?.('autocomplete') || '').toLowerCase();
        if (tp === 'password' || SENSITIVE_AC_RE.test(ac) || safeRead(inp) === '[redacted]') {
          redactedCells++;
          return '[redacted]';
        }
      }
      if (typeof getComputedStyle === 'function') {
        const cs = getComputedStyle(cell);
        const ts = String(cs?.webkitTextSecurity || cs?.getPropertyValue?.('-webkit-text-security') || '').trim().toLowerCase();
        if (ts && ts !== 'none') {
          redactedCells++;
          return '[redacted]';
        }
      }
    } catch {}
    const raw = String(cell.innerText ?? cell.textContent ?? '');
    const cleaned = cleanCellStr(raw);
    if (cleaned.includes('[redacted]') && !raw.includes('[redacted]')) redactedCells++;
    return cleaned;
  };
  const tableEls = [];
  const seenTables = new Set();
  const pushTable = t => {
    if (!t || t.nodeType !== 1 || seenTables.has(t) || isHidden(t) || tableEls.length >= MAX_TABLES) return;
    seenTables.add(t);
    tableEls.push(t);
  };
  const TABLE_SEL = 'table, [role="table"], [role="grid"], [role="treegrid"]';
  try {
    const closestTbl = typeof rootEl.closest === 'function' ? rootEl.closest(TABLE_SEL) : null;
    if (closestTbl) pushTable(closestTbl);
    if (typeof rootEl.matches === 'function' && rootEl.matches(TABLE_SEL)) pushTable(rootEl);
    if (typeof rootEl.querySelectorAll === 'function') {
      const found = rootEl.querySelectorAll(TABLE_SEL);
      for (let i = 0; i < found.length && tableEls.length < MAX_TABLES; i++) pushTable(found[i]);
      if (found.length > MAX_TABLES) truncated = true;
    }
  } catch {}
  const tables = [];
  let totalTsvChars = 0;
  for (const tbl of tableEls) {
    const isNative = String(tbl.tagName || '').toUpperCase() === 'TABLE';
    let rawRows = [];
    try {
      rawRows = isNative
        ? Array.from(tbl.querySelectorAll('tr'))
        : Array.from(tbl.querySelectorAll('[role="row"]'));
    } catch {}
    const visibleRows = rawRows.filter(r => !isHidden(r));
    if (visibleRows.length > MAX_ROWS) truncated = true;
    const boundedRows = visibleRows.slice(0, MAX_ROWS);
    const headers = [];
    const sensitiveCols = new Set();
    const dataRows = [];
    const tsvLines = [];
    let maxColCount = 0;
    for (let ri = 0; ri < boundedRows.length; ri++) {
      const tr = boundedRows[ri];
      let rawCells = [];
      try {
        if (isNative) {
          rawCells = Array.from(tr.cells || tr.querySelectorAll('th, td'));
        } else {
          rawCells = Array.from(tr.querySelectorAll('[role="columnheader"], [role="rowheader"], [role="cell"], [role="gridcell"]'));
        }
      } catch {}
      if (rawCells.length > MAX_COLS) truncated = true;
      const cells = rawCells.slice(0, MAX_COLS);
      if (!cells.length) continue;
      const isHeaderRow = ri === 0 && (
        cells.every(c => String(c.tagName || '').toUpperCase() === 'TH' || String(c.getAttribute?.('role') || '').toLowerCase() === 'columnheader') ||
        Boolean(tr.closest?.('thead'))
      );
      if (isHeaderRow && headers.length === 0) {
        const hdrs = cells.map((c, ci) => {
          const text = readCellText(c, false);
          if (SENSITIVE_HEADER_RE.test(text)) sensitiveCols.add(ci);
          return text;
        });
        headers.push(...hdrs);
        if (hdrs.length > maxColCount) maxColCount = hdrs.length;
        tsvLines.push(hdrs.join('\\t'));
      } else {
        const vals = cells.map((c, ci) => readCellText(c, sensitiveCols.has(ci)));
        dataRows.push(vals);
        if (vals.length > maxColCount) maxColCount = vals.length;
        tsvLines.push(vals.join('\\t'));
      }
    }
    if (!headers.length && !dataRows.length) continue;
    let tsv = tsvLines.join('\\n');
    const remain = Math.max(0, MAX_TSV_CHARS - totalTsvChars);
    if (tsv.length > remain) {
      tsv = tsv.slice(0, remain);
      truncated = true;
    }
    totalTsvChars += tsv.length;
    tables.push({
      kind: isNative ? 'table' : (String(tbl.getAttribute?.('role') || 'table').toLowerCase()),
      headers,
      rows: dataRows,
      tsv,
      rowCount: dataRows.length,
      colCount: maxColCount,
    });
  }
  const openGraph = {};
  const OG_ALLOW = new Set(['title', 'type', 'description', 'site_name', 'locale', 'url', 'image']);
  const doc = rootEl.ownerDocument || (typeof document !== 'undefined' ? document : null);
  if (doc && typeof doc.querySelectorAll === 'function') {
    try {
      const metas = doc.querySelectorAll('meta[property^="og:"], meta[name="description"], meta[name="author"]');
      let ogCount = 0;
      for (const meta of metas) {
        if (ogCount >= MAX_OG_KEYS) break;
        const prop = String(meta.getAttribute?.('property') || '').trim().toLowerCase();
        const name = String(meta.getAttribute?.('name') || '').trim().toLowerCase();
        const content = String(meta.getAttribute?.('content') || '').trim();
        if (!content) continue;
        if (prop.startsWith('og:')) {
          const key = prop.slice(3);
          if (!OG_ALLOW.has(key) || Object.prototype.hasOwnProperty.call(openGraph, key)) continue;
          const val = (key === 'url' || key === 'image') ? sanitizeHttpUrl(content) : cleanCellStr(content).slice(0, 240);
          if (val) { openGraph[key] = val; ogCount++; }
        } else if ((name === 'description' || name === 'author') && !Object.prototype.hasOwnProperty.call(openGraph, name)) {
          const val = cleanCellStr(content).slice(0, 240);
          if (val) { openGraph[name] = val; ogCount++; }
        }
      }
    } catch {}
  }
  const jsonLd = [];
  if (doc && typeof doc.querySelectorAll === 'function') {
    const pickLdSummary = obj => {
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
      const out = {};
      const t = obj['@type'];
      if (typeof t === 'string') out.type = cleanCellStr(t).slice(0, 80);
      else if (Array.isArray(t) && typeof t[0] === 'string') out.type = cleanCellStr(t[0]).slice(0, 80);
      for (const k of ['name', 'headline', 'description', 'datePublished', 'dateModified', 'sku']) {
        if (typeof obj[k] === 'string' && obj[k].trim()) out[k] = cleanCellStr(obj[k]).slice(0, 200);
      }
      if (typeof obj.url === 'string') {
        const safeU = sanitizeHttpUrl(obj.url);
        if (safeU) out.url = safeU;
      }
      if (typeof obj.author === 'string') out.author = cleanCellStr(obj.author).slice(0, 120);
      else if (obj.author && typeof obj.author === 'object' && typeof obj.author.name === 'string') {
        out.author = cleanCellStr(obj.author.name).slice(0, 120);
      }
      const offer = Array.isArray(obj.offers) ? obj.offers[0] : obj.offers;
      if (offer && typeof offer === 'object') {
        if (offer.price !== undefined) out.price = cleanCellStr(String(offer.price)).slice(0, 40);
        if (typeof offer.priceCurrency === 'string') out.priceCurrency = cleanCellStr(offer.priceCurrency).slice(0, 16);
      }
      return Object.keys(out).length ? out : null;
    };
    try {
      const ldScripts = doc.querySelectorAll('script[type="application/ld+json"]');
      for (const sc of ldScripts) {
        if (jsonLd.length >= MAX_JSONLD) { truncated = true; break; }
        const raw = String(sc.textContent || '').trim();
        if (!raw || raw.length > 32768) continue;
        try {
          const parsed = JSON.parse(raw);
          const items = Array.isArray(parsed)
            ? parsed
            : (Array.isArray(parsed?.['@graph']) ? parsed['@graph'] : [parsed]);
          for (const item of items) {
            if (jsonLd.length >= MAX_JSONLD) break;
            const summary = pickLdSummary(item);
            if (summary) jsonLd.push(summary);
          }
        } catch {}
      }
    } catch {}
  }
  return {
    ok: true,
    untrustedPageText: true,
    tables,
    metadata: { openGraph, jsonLd },
    redactedCells,
    truncated,
  };
}`;

// Strictly read-only form validation diagnostic (:invalid, [aria-invalid="true"]).
// NEVER triggers browser validity popups or invalid events, and NEVER returns password/sensitive values.
const INSPECT_FORM_VALIDATION = `function () {
  const MAX_FIELDS = 32;
  const scope = (this && this.nodeType === 1)
    ? (String(this.tagName || '').toUpperCase() === 'FORM' ? this : (this.closest?.('form') || this))
    : (typeof document !== 'undefined' ? document : null);
  if (!scope || typeof scope.querySelectorAll !== 'function') {
    return { ok: false, readOnly: true, invalidCount: 0, fields: [], truncated: false };
  }
  const SECRET_RE = /(?:bearer\\s+[a-z0-9._-]{8,}|eyJ[a-z0-9_-]{8,}\\.[a-z0-9_-]{6,}|(?:sk|pk|ghp|gho|github_pat|xoxb|xoxp|AIza)[_-]?[a-z0-9_-]{8,}|(?:password|passwd|otp|verification\\s*code|passcode|token|secret|api[_-]?key|验证码|密码|口令)\\s*[:=：]\\s*[^\\s,;，；]{4,})/gi;
  const SENSITIVE_META_RE = /(?:^|[^a-z0-9])(?:password|passwd|pwd|passcode|otp|one[-_ ]?time|totp|2fa|mfa|verification[-_ ]?code|security[-_ ]?code|pin|cvv|cvc|cc[-_ ]?number|cc[-_ ]?csc|credit[-_ ]?card|card[-_ ]?number|secret|token|api[-_ ]?key|private[-_ ]?key)(?=$|[^a-z0-9])|密码|验证码|动态码|安全码|卡号|密钥|口令/i;
  const SENSITIVE_AC_RE = /(?:^|\\s)(?:current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp|cc-name|webauthn)(?:\\s|$)/i;
  const VALIDITY_KEYS = ['valueMissing', 'typeMismatch', 'patternMismatch', 'tooLong', 'tooShort', 'rangeUnderflow', 'rangeOverflow', 'stepMismatch', 'badInput', 'customError'];
  const cleanStr = (raw, maxLen) => String(raw ?? '')
    .replace(/[\\x00-\\x1f\\x7f]/g, ' ')
    .replace(/\\s+/g, ' ')
    .trim()
    .replace(SECRET_RE, '[redacted]')
    .slice(0, maxLen);
  const isHidden = el => {
    if (!el || el.nodeType !== 1) return true;
    if (el.hidden === true || el.getAttribute?.('aria-hidden') === 'true') return true;
    if (typeof getComputedStyle === 'function') {
      try {
        const cs = getComputedStyle(el);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse')) return true;
      } catch {}
    }
    return false;
  };
  const isSensitiveControl = (el, labelHint) => {
    const tag = String(el.tagName || '').toUpperCase();
    const tp = tag === 'INPUT' ? String(el.getAttribute?.('type') || el.type || '').toLowerCase() : '';
    if (tp === 'password') return true;
    const ac = String(el.getAttribute?.('autocomplete') || '').toLowerCase();
    if (SENSITIVE_AC_RE.test(ac)) return true;
    if (typeof getComputedStyle === 'function') {
      try {
        const cs = getComputedStyle(el);
        const ts = String(cs?.webkitTextSecurity || cs?.getPropertyValue?.('-webkit-text-security') || '').trim().toLowerCase();
        if (ts && ts !== 'none') return true;
      } catch {}
    }
    const meta = [el.getAttribute?.('name'), el.getAttribute?.('id'), el.getAttribute?.('aria-label'), el.getAttribute?.('placeholder'), labelHint].filter(Boolean).join(' ');
    return SENSITIVE_META_RE.test(meta);
  };
  const readLabel = el => {
    const aria = el.getAttribute?.('aria-label');
    if (aria) return cleanStr(aria, 80);
    try {
      if (el.labels && el.labels.length) {
        const txt = Array.from(el.labels).slice(0, 2).map(l => String(l?.textContent || '')).join(' ');
        if (txt.trim()) return cleanStr(txt, 80);
      }
      const wrap = el.closest?.('label');
      if (wrap) return cleanStr(wrap.textContent || '', 80);
    } catch {}
    return cleanStr(el.getAttribute?.('placeholder') || el.getAttribute?.('name') || el.getAttribute?.('id') || '', 80);
  };
  const readErrorMsg = el => {
    const doc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
    for (const attr of ['aria-errormessage', 'aria-describedby']) {
      const ids = String(el.getAttribute?.(attr) || '').trim();
      if (!ids || !doc || typeof doc.getElementById !== 'function') continue;
      const parts = [];
      for (const id of ids.split(/\\s+/).slice(0, 3)) {
        const ref = doc.getElementById(id);
        if (ref && !isHidden(ref)) {
          const t = cleanStr(ref.innerText ?? ref.textContent ?? '', 160);
          if (t) parts.push(t);
        }
      }
      if (parts.length) return parts.join(' ').slice(0, 160);
    }
    try {
      const item = el.closest?.('.ant-form-item, .el-form-item, .arco-form-item, .semi-form-field, .t-form__item, .n-form-item, .form-group, fieldset');
      if (item && typeof item.querySelector === 'function') {
        const errEl = item.querySelector('.ant-form-item-explain-error, .el-form-item__error, .arco-form-message, .semi-form-field-error-message, .t-input__extra, .n-form-item-feedback--error, [role="alert"], .invalid-feedback, .error-message');
        if (errEl && !isHidden(errEl)) {
          const t = cleanStr(errEl.innerText ?? errEl.textContent ?? '', 160);
          if (t) return t;
        }
      }
    } catch {}
    return '';
  };
  const found = [];
  const seen = new Set();
  const collect = (root, depth) => {
    if (!root || depth > 3 || found.length >= MAX_FIELDS + 1 || typeof root.querySelectorAll !== 'function') return;
    let list = [];
    try { list = root.querySelectorAll(':invalid, [aria-invalid="true"]'); } catch {
      try { list = root.querySelectorAll('[aria-invalid="true"]'); } catch {}
    }
    for (let i = 0; i < list.length && found.length < MAX_FIELDS + 1; i++) {
      const node = list[i];
      if (!node || node.nodeType !== 1 || seen.has(node)) continue;
      const tag = String(node.tagName || '').toUpperCase();
      if (tag === 'FORM' || tag === 'FIELDSET') continue;
      if (isHidden(node)) continue;
      seen.add(node);
      found.push(node);
    }
    if (depth < 3 && found.length < MAX_FIELDS + 1) {
      let all = [];
      try { all = root.querySelectorAll('*'); } catch {}
      const cap = Math.min(all.length, 400);
      for (let i = 0; i < cap && found.length < MAX_FIELDS + 1; i++) {
        if (all[i]?.shadowRoot) collect(all[i].shadowRoot, depth + 1);
      }
    }
  };
  collect(scope, 0);
  const truncated = found.length > MAX_FIELDS;
  const fields = [];
  for (const el of found.slice(0, MAX_FIELDS)) {
    const tag = String(el.tagName || '').toLowerCase();
    const type = tag === 'input' ? String(el.getAttribute?.('type') || el.type || 'text').toLowerCase() : '';
    const role = String(el.getAttribute?.('role') || '').trim().toLowerCase();
    const label = readLabel(el);
    const sensitive = isSensitiveControl(el, label);
    const ariaInvalid = el.getAttribute?.('aria-invalid') === 'true';
    let nativeInvalid = false;
    try { nativeInvalid = (typeof el.matches === 'function' && el.matches(':invalid')) || el.validity?.valid === false; } catch {}
    const validityFlags = [];
    if (el.validity && typeof el.validity === 'object') {
      for (const k of VALIDITY_KEYS) {
        if (el.validity[k] === true) validityFlags.push(k);
      }
    }
    const genericSummary = validityFlags.join(', ') || 'invalid';
    const validationMessage = sensitive
      ? genericSummary
      : cleanStr(el.validationMessage || '', 160);
    const errorMessage = sensitive
      ? (readErrorMsg(el) ? genericSummary : '')
      : readErrorMsg(el);
    const required = el.required === true || el.hasAttribute?.('required') === true || el.getAttribute?.('aria-required') === 'true';
    const entry = {
      tag,
      ...(type ? { type } : {}),
      ...(role ? { role } : {}),
      name: label || tag,
      sensitive,
      ariaInvalid,
      nativeInvalid,
      required,
      validityFlags,
      ...(validationMessage ? { validationMessage } : {}),
      ...(errorMessage ? { errorMessage } : {}),
      ...(sensitive ? { valueSkipped: true } : {}),
    };
    fields.push(entry);
  }
  return {
    ok: true,
    readOnly: true,
    invalidCount: fields.length,
    fields,
    truncated,
  };
}`;

// Read-only fixed/modal/popover blocking overlay classifier returning up to 3
// privacy-safe dismissCandidates (strictly NEVER includes "Accept All" / consent opt-ins).
const INSPECT_BLOCKING_OVERLAY = `function () {
  const MAX_OVERLAYS = 5;
  const MAX_DISMISS_CANDIDATES = 3;
  const MAX_SCAN = 800;
  const doc = typeof document !== 'undefined' ? document : null;
  if (!doc || typeof doc.querySelectorAll !== 'function') {
    return { ok: false, readOnly: true, blocked: false, overlayCount: 0, overlays: [], dismissCandidates: [] };
  }
  const vw = typeof innerWidth === 'number' && innerWidth > 0 ? innerWidth : 1280;
  const vh = typeof innerHeight === 'number' && innerHeight > 0 ? innerHeight : 720;
  const viewportArea = Math.max(1, vw * vh);
  const SECRET_RE = /(?:bearer\\s+[a-z0-9._-]{8,}|eyJ[a-z0-9_-]{8,}\\.[a-z0-9_-]{6,}|\\b[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}\\b|\\b\\d{6,}\\b)/gi;
  const ACCEPT_ALL_FORBIDDEN_RE = /(?:\\b(?:accept|allow|agree|consent|subscribe|sign\\s*(?:in|up)|log\\s*in|join|opt[- ]?in|enable\\s+all|got\\s+it|ok(?:ay)?|confirm|continue|yes|buy|pay\\s+now|claim|get\\s+offer)\\b|(?<![不未勿拒])(?:接受|同意|允许)|全部接受|全部同意|接受全部|同意全部|允许全部|同意并继续|接受所有|全部允许|订阅|立即登录|立即支付|立即领取|开启|确认|好的|我知道了)/i;
  const REJECT_NONESSENTIAL_RE = /(?:\\b(?:reject\\s+all|decline\\s+all|refuse\\s+all|necessary\\s+only|essential\\s+only|only\\s+essential|only\\s+necessary|deny\\s+all|opt\\s+out)\\b|拒绝全部|全部拒绝|仅必要|仅保留必要|拒绝非必要)/i;
  const DISMISS_SAFE_RE = /(?:\\b(?:close|dismiss|cancel|skip|no\\s+thanks|not\\s+now|maybe\\s+later|later|decline|reject|back)\\b|关闭|取消|暂不|跳过|以后再说|不再提示|暂不登录|稍后再说|^[×✕✖✗xX]$)/i;
  const CLOSE_CLASS_SEL = '[data-dismiss], [data-close], .close, .btn-close, .ant-modal-close, .el-dialog__headerbtn, .arco-modal-close-btn, .semi-modal-close, .t-dialog__close, .n-base-close';
  const OVERLAY_HINT_SEL = 'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], .modal, .ant-modal-wrap, .ant-modal, .el-dialog__wrapper, .el-overlay, .arco-modal-wrapper, .semi-modal-wrap, .t-dialog__ctx, .n-modal-container, [class*="cookie" i], [id*="cookie" i], [class*="consent" i], [id*="consent" i], [class*="modal" i], [class*="overlay" i], [class*="backdrop" i]';
  const cleanLabel = (raw, maxLen = 60) => String(raw ?? '')
    .replace(/[\\x00-\\x1f\\x7f]/g, ' ')
    .replace(/\\s+/g, ' ')
    .trim()
    .replace(SECRET_RE, '[redacted]')
    .slice(0, maxLen);
  const isVisible = el => {
    if (!el || el.nodeType !== 1 || !el.isConnected) return false;
    if (el.hidden === true || el.getAttribute?.('aria-hidden') === 'true') return false;
    if (el.closest?.('[data-dsh-browser-status]')) return false;
    try {
      const cs = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse' || parseFloat(cs.opacity) <= 0.02)) return false;
    } catch {}
    const r = el.getBoundingClientRect?.();
    return Boolean(r && r.width >= 16 && r.height >= 16 && r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw);
  };
  const classifyOverlayKind = el => {
    const hints = [
      el.getAttribute?.('aria-label'),
      el.getAttribute?.('id'),
      typeof el.className === 'string' ? el.className : '',
      String(el.innerText ?? el.textContent ?? '').slice(0, 320),
    ].filter(Boolean).join(' ');
    if (/\\b(?:cookie|gdpr|privacy\\s+preferences|consent)\\b|隐私政策|隐私设置|Cookie/i.test(hints)) return 'cookie_consent';
    if (/\\b(?:sign\\s+in|log\\s+in|create\\s+account|login\\s+required)\\b|登录|注册|扫码登录/i.test(hints)) return 'login_wall';
    if (/\\b(?:newsletter|subscribe|discount|promo|special\\s+offer)\\b|订阅|优惠券|限时活动|广告/i.test(hints)) return 'promo_newsletter';
    const role = String(el.getAttribute?.('role') || '').toLowerCase();
    if (String(el.tagName || '').toUpperCase() === 'DIALOG' || role === 'dialog' || role === 'alertdialog' || el.getAttribute?.('aria-modal') === 'true') {
      return 'modal_dialog';
    }
    return 'backdrop_overlay';
  };
  const candidates = [];
  const seen = new Set();
  const inspectCandidate = el => {
    if (!el || seen.has(el) || !isVisible(el)) return;
    if (el === doc.body || el === doc.documentElement) return;
    let cs = null;
    try { cs = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null; } catch {}
    const pos = String(cs?.position || '').toLowerCase();
    const zIndex = Number.parseInt(String(cs?.zIndex || '0'), 10);
    const zNum = Number.isFinite(zIndex) ? zIndex : 0;
    const role = String(el.getAttribute?.('role') || '').toLowerCase();
    const ariaModal = el.getAttribute?.('aria-modal') === 'true';
    const isDialog = (String(el.tagName || '').toUpperCase() === 'DIALOG' && el.hasAttribute?.('open')) || role === 'dialog' || role === 'alertdialog' || ariaModal;
    const r = el.getBoundingClientRect();
    const visW = Math.max(0, Math.min(vw, r.right) - Math.max(0, r.left));
    const visH = Math.max(0, Math.min(vh, r.bottom) - Math.max(0, r.top));
    const coverageRatio = Math.round(((visW * visH) / viewportArea) * 1000) / 1000;
    const coversCenter = r.left <= vw / 2 && r.right >= vw / 2 && r.top <= vh / 2 && r.bottom >= vh / 2;
    const isFixedModal = (pos === 'fixed' || pos === 'sticky') && (zNum >= 10 || isDialog) && (coverageRatio >= 0.12 || coversCenter);
    if (!isDialog && !isFixedModal) return;
    seen.add(el);
    candidates.push({
      el,
      kind: classifyOverlayKind(el),
      ariaModal: Boolean(ariaModal || isDialog),
      position: pos || 'static',
      zIndex: zNum,
      coverageRatio,
      rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
    });
  };
  try {
    const hinted = doc.querySelectorAll(OVERLAY_HINT_SEL);
    for (let i = 0; i < hinted.length && i < 200; i++) inspectCandidate(hinted[i]);
  } catch {}
  try {
    const all = doc.querySelectorAll('*');
    const limit = Math.min(all.length, MAX_SCAN);
    for (let i = 0; i < limit; i++) {
      const node = all[i];
      if (!node || seen.has(node)) continue;
      try {
        const cs = typeof getComputedStyle === 'function' ? getComputedStyle(node) : null;
        if (cs && (cs.position === 'fixed' || cs.position === 'sticky')) inspectCandidate(node);
      } catch {}
    }
  } catch {}
  candidates.sort((a, b) => (b.zIndex - a.zIndex) || (b.coverageRatio - a.coverageRatio));
  // Keep top-level non-redundant overlays
  const topOverlays = [];
  for (const cand of candidates) {
    if (topOverlays.length >= MAX_OVERLAYS) break;
    if (topOverlays.some(other => typeof other.el.contains === 'function' && other.el.contains(cand.el) && other.kind === cand.kind)) {
      continue;
    }
    topOverlays.push(cand);
  }
  const dismissCandidates = [];
  const seenBtns = new Set();
  for (const ov of topOverlays) {
    if (dismissCandidates.length >= MAX_DISMISS_CANDIDATES) break;
    let btns = [];
    try { btns = ov.el.querySelectorAll('button, a, [role="button"], input[type="button"]'); } catch {}
    const scored = [];
    for (let i = 0; i < btns.length && i < 60; i++) {
      const btn = btns[i];
      if (!btn || seenBtns.has(btn) || !isVisible(btn)) continue;
      if (btn.disabled === true || btn.getAttribute?.('aria-disabled') === 'true') continue;
      const btnType = String(btn.getAttribute?.('type') || '').toLowerCase();
      if (btnType === 'submit') continue;
      const ariaLabel = String(btn.getAttribute?.('aria-label') || '').trim();
      const titleAttr = String(btn.getAttribute?.('title') || '').trim();
      const innerTxt = String(btn.innerText || '').trim();
      const textCont = String(btn.textContent || '').trim();
      const inputVal = String(btn.tagName || '').toUpperCase() === 'INPUT' ? String(btn.getAttribute?.('value') || btn.value || '').trim() : '';
      const allLabelText = [ariaLabel, titleAttr, innerTxt, textCont, inputVal].filter(Boolean).join(' ').replace(/\\s+/g, ' ').trim();
      const rawLabel = (ariaLabel || titleAttr || innerTxt || textCont || inputVal).replace(/\\s+/g, ' ').trim();
      const label = cleanLabel(rawLabel, 60);
      if (ACCEPT_ALL_FORBIDDEN_RE.test(allLabelText) || ACCEPT_ALL_FORBIDDEN_RE.test(rawLabel) || ACCEPT_ALL_FORBIDDEN_RE.test(label)) continue;
      let kind = '';
      let rank = 0;
      if (REJECT_NONESSENTIAL_RE.test(rawLabel)) {
        kind = 'reject_nonessential';
        rank = 3;
      } else if ((typeof btn.matches === 'function' && btn.matches(CLOSE_CLASS_SEL)) || /^[×✕✖✗]$/.test(rawLabel)) {
        kind = 'close_button';
        rank = 2;
      } else if (DISMISS_SAFE_RE.test(rawLabel)) {
        kind = 'dismiss_action';
        rank = 1;
      }
      if (!kind) continue;
      const r = btn.getBoundingClientRect();
      seenBtns.add(btn);
      scored.push({
        rank,
        entry: {
          kind,
          tag: String(btn.tagName || '').toLowerCase(),
          role: String(btn.getAttribute?.('role') || 'button').toLowerCase(),
          label: label || (kind === 'close_button' ? 'Close' : kind),
          overlayKind: ov.kind,
          rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
          center: { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) },
        },
      });
    }
    scored.sort((a, b) => b.rank - a.rank);
    for (const s of scored) {
      if (dismissCandidates.length >= MAX_DISMISS_CANDIDATES) break;
      dismissCandidates.push(s.entry);
    }
  }
  return {
    ok: true,
    readOnly: true,
    blocked: topOverlays.length > 0,
    overlayCount: topOverlays.length,
    overlays: topOverlays.map(({ kind, ariaModal, position, zIndex, coverageRatio, rect }) => ({
      kind, ariaModal, position, zIndex, coverageRatio, rect,
    })),
    dismissCandidates,
  };
}`;

const SCROLL_ELEMENT_TO_SAFE_CENTER = `function (coveringBottomArg = 0) {
  const el = this && this.nodeType === 1 ? this : this?.parentElement;
  if (!el || !el.isConnected || typeof el.getBoundingClientRect !== 'function') return { scrolled: false };
  const doc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
  const win = doc?.defaultView || (typeof window !== 'undefined' ? window : globalThis);
  const flatParent = n => {
    if (!n) return null;
    if (n.assignedSlot) return n.assignedSlot;
    if (n.parentElement) return n.parentElement;
    const pn = n.parentNode;
    if (pn && pn.nodeType === 11 && pn.host) return pn.host;
    return null;
  };
  const isRootNode = n => Boolean(
    n && doc && (n === doc.scrollingElement || n === doc.documentElement || n === doc.body)
  );
  const isScrollable = n => {
    if (!n || n.nodeType !== 1) return false;
    if (n.scrollHeight <= n.clientHeight + 2 && n.scrollWidth <= n.clientWidth + 2) return false;
    if (isRootNode(n)) return true;
    try {
      const cs = getComputedStyle(n);
      return /(auto|scroll|overlay)/.test((cs?.overflowY || '') + ' ' + (cs?.overflowX || '') + ' ' + (cs?.overflow || ''));
    } catch { return false; }
  };
  let insidePopper = false;
  let container = null;
  for (let cur = flatParent(el), d = 0; cur && cur.nodeType === 1 && d < 32; d++, cur = flatParent(cur)) {
    try {
      const cs = getComputedStyle(cur);
      if (cs && (cs.position === 'fixed' || cs.position === 'absolute')) {
        const rAttr = String(cur.getAttribute?.('role') || '').toLowerCase();
        if (['listbox', 'menu', 'dialog', 'tooltip'].includes(rAttr) ||
            cur.classList?.contains?.('ant-select-dropdown') ||
            cur.classList?.contains?.('el-select-dropdown') ||
            cur.classList?.contains?.('MuiPopper-root')) {
          insidePopper = true;
        }
      }
    } catch {}
    if (!container && isScrollable(cur)) {
      container = cur;
      if (insidePopper) break;
    }
  }
  if (!container && !insidePopper) {
    container = doc?.scrollingElement || doc?.documentElement || doc?.body || null;
  }
  if (!container) return { scrolled: false };
  const isRoot = isRootNode(container);
  const vw = (typeof win?.innerWidth === 'number' && win.innerWidth > 0 ? win.innerWidth : (typeof innerWidth === 'number' ? innerWidth : container.clientWidth)) || 0;
  const vh = (typeof win?.innerHeight === 'number' && win.innerHeight > 0 ? win.innerHeight : (typeof innerHeight === 'number' ? innerHeight : container.clientHeight)) || 0;
  const vpH = isRoot ? (vh || container.clientHeight || 0) : (container.clientHeight || 0);
  const vpW = isRoot ? (vw || container.clientWidth || 0) : (container.clientWidth || 0);
  const cRect = isRoot ? { top: 0, bottom: vpH, left: 0, right: vpW } : container.getBoundingClientRect();
  let topCover = Number.isFinite(coveringBottomArg) && coveringBottomArg > 0 ? coveringBottomArg : 0;
  let bottomCover = 0;
  const targetRectBefore = el.getBoundingClientRect();
  const probeX = Math.max(
    Math.round(cRect.left) + 1,
    Math.min(Math.round(cRect.right) - 1, Math.round(targetRectBefore.left + targetRectBefore.width / 2) || Math.round((cRect.left + cRect.right) / 2))
  );
  if (doc && typeof doc.elementFromPoint === 'function' && vpH > 24 && vpW > 24) {
    // Probe top sticky/fixed header inside container/viewport
    try {
      const topProbeY = Math.max(0, Math.round(cRect.top + 8));
      const topNode = doc.elementFromPoint(probeX, topProbeY);
      for (let cur = topNode, h = 0; cur && cur.nodeType === 1 && h < 8; h++, cur = flatParent(cur)) {
        if (cur === el || cur === container || cur === doc.body || cur === doc.documentElement) break;
        const cs = getComputedStyle(cur);
        if (cs && (cs.position === 'fixed' || cs.position === 'sticky')) {
          const r = cur.getBoundingClientRect();
          if (r.top <= cRect.top + 8 && r.height > 0 && r.height < vpH * 0.45 && (r.width > vpW * 0.4 || (r.left <= probeX && r.right >= probeX))) {
            topCover = Math.max(topCover, Math.ceil(r.bottom - cRect.top));
          }
        }
      }
    } catch {}
    // Probe bottom sticky/fixed footer inside container/viewport
    try {
      const botProbeY = Math.max(0, Math.round(cRect.bottom - 8));
      const botNode = doc.elementFromPoint(probeX, botProbeY);
      for (let cur = botNode, h = 0; cur && cur.nodeType === 1 && h < 8; h++, cur = flatParent(cur)) {
        if (cur === el || cur === container || cur === doc.body || cur === doc.documentElement) break;
        const cs = getComputedStyle(cur);
        if (cs && (cs.position === 'fixed' || cs.position === 'sticky')) {
          const r = cur.getBoundingClientRect();
          if (r.bottom >= cRect.bottom - 8 && r.height > 0 && r.height < vpH * 0.45 && (r.width > vpW * 0.4 || (r.left <= probeX && r.right >= probeX))) {
            bottomCover = Math.max(bottomCover, Math.ceil(cRect.bottom - r.top));
          }
        }
      }
    } catch {}
  }
  const safeTop = cRect.top + topCover;
  const safeBottom = Math.max(safeTop + 1, cRect.bottom - bottomCover);
  const safeCenterY = safeTop + (safeBottom - safeTop) / 2;
  const idealX = cRect.left + vpW / 2;
  let dy = Math.round((targetRectBefore.top + targetRectBefore.height / 2) - safeCenterY);
  const predTop = targetRectBefore.top - dy;
  const predBottom = targetRectBefore.bottom - dy;
  if (topCover > 0 && predTop < safeTop + 16) {
    dy -= Math.ceil((safeTop + 16) - predTop);
  } else if (bottomCover > 0 && predBottom > safeBottom - 16) {
    dy += Math.ceil(predBottom - (safeBottom - 16));
  }
  const canScrollX = container.scrollWidth > container.clientWidth + 2;
  const dx = canScrollX ? Math.round((targetRectBefore.left + targetRectBefore.width / 2) - idealX) : 0;
  const beforeTop = isRoot ? (typeof win?.scrollY === 'number' ? win.scrollY : (typeof scrollY === 'number' ? scrollY : (container.scrollTop || 0))) : (container.scrollTop || 0);
  const beforeLeft = isRoot ? (typeof win?.scrollX === 'number' ? win.scrollX : (typeof scrollX === 'number' ? scrollX : (container.scrollLeft || 0))) : (container.scrollLeft || 0);
  if (isRoot) {
    if (Math.abs(dy) >= 4 || Math.abs(dx) >= 4) {
      if (typeof win?.scrollBy === 'function') {
        try { win.scrollBy({ left: dx, top: dy, behavior: 'instant' }); } catch { win.scrollBy(dx, dy); }
      } else if (typeof scrollBy === 'function') {
        try { scrollBy({ left: dx, top: dy, behavior: 'instant' }); } catch { scrollBy(dx, dy); }
      }
    }
  } else {
    if (Math.abs(dy) >= 4 && container.scrollHeight > container.clientHeight + 2) {
      container.scrollTop = Math.max(0, Math.min(container.scrollHeight - container.clientHeight, beforeTop + dy));
    }
    if (Math.abs(dx) >= 4 && canScrollX) {
      container.scrollLeft = Math.max(0, Math.min(container.scrollWidth - container.clientWidth, beforeLeft + dx));
    }
  }
  const afterTop = isRoot ? (typeof win?.scrollY === 'number' ? win.scrollY : (typeof scrollY === 'number' ? scrollY : (container.scrollTop || 0))) : (container.scrollTop || 0);
  const afterLeft = isRoot ? (typeof win?.scrollX === 'number' ? win.scrollX : (typeof scrollX === 'number' ? scrollX : (container.scrollLeft || 0))) : (container.scrollLeft || 0);
  if (afterTop === beforeTop && afterLeft === beforeLeft && !insidePopper && topCover === 0 && bottomCover === 0 && typeof el.scrollIntoView === 'function') {
    try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {
      try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch {}
    }
  }
  const rect = el.getBoundingClientRect();
  return {
    scrolled: true,
    isRoot,
    dy,
    dx,
    stickyHandled: Boolean(topCover > 0 || bottomCover > 0),
    coveringTop: topCover,
    coveringBottom: bottomCover,
    rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
  };
}`;

const SCROLL_CONTAINER_METRICS = `function () {
  const nextParent = node => {
    if (!node) return null;
    if (node.assignedSlot) return node.assignedSlot;
    if (node.parentElement) return node.parentElement;
    const root = node.parentNode;
    if (root && root.nodeType === 11 && root.host) return root.host;
    return null;
  };
  const first = this && this.nodeType === 1 ? this : nextParent(this);
  let target = null;
  for (let node = first; node && node !== document.documentElement && node !== document.body; node = nextParent(node)) {
    if (node.nodeType !== 1) continue;
    const style = getComputedStyle(node);
    const overflow = (style.overflowY || '') + ' ' + (style.overflowX || '');
    if (/auto|scroll|overlay/.test(overflow) && (node.scrollHeight > node.clientHeight + 1 || node.scrollWidth > node.clientWidth + 1)) {
      target = node;
      break;
    }
  }
  if (!target) target = document.scrollingElement || document.documentElement || document.body;
  if (!target) return null;
  const maxTop = Math.max(0, target.scrollHeight - target.clientHeight);
  const maxLeft = Math.max(0, target.scrollWidth - target.clientWidth);
  return {
    isDocument: target === document.scrollingElement || target === document.documentElement || target === document.body,
    scrollLeft: Math.round(target.scrollLeft),
    scrollTop: Math.round(target.scrollTop),
    scrollWidth: Math.round(target.scrollWidth),
    scrollHeight: Math.round(target.scrollHeight),
    clientWidth: Math.round(target.clientWidth),
    clientHeight: Math.round(target.clientHeight),
    canScrollY: maxTop > 1,
    canScrollX: maxLeft > 1,
    atTop: target.scrollTop <= 1,
    atBottom: target.scrollTop >= maxTop - 1,
  };
}`;

const IS_CLIPPED_BY_SCROLL_ANCESTOR = `function () {
  const nextParent = node => {
    if (!node) return null;
    if (node.assignedSlot) return node.assignedSlot;
    if (node.parentElement) return node.parentElement;
    const root = node.parentNode;
    if (root && root.nodeType === 11 && root.host) return root.host;
    return null;
  };
  const el = this && this.nodeType === 1 ? this : nextParent(this);
  if (!el || el.nodeType !== 1 || !el.isConnected) return { clipped: true, reason: 'target_missing' };
  const r = el.getBoundingClientRect();
  const viewportClipped = r.bottom <= 0 || r.right <= 0 || r.top >= innerHeight || r.left >= innerWidth;
  let ancestorClipped = false;
  for (let cur = nextParent(el), d = 0; cur && cur.nodeType === 1 && cur !== document.documentElement && d < 32; d++, cur = nextParent(cur)) {
    const cs = getComputedStyle(cur);
    if (/(?:hidden|clip|auto|scroll|overlay)/.test((cs.overflowX || '') + ' ' + (cs.overflowY || ''))) {
      const ar = cur.getBoundingClientRect();
      if (r.bottom <= ar.top + 1 || r.top >= ar.bottom - 1 || r.right <= ar.left + 1 || r.left >= ar.right - 1) {
        ancestorClipped = true;
        break;
      }
    }
  }
  return {
    clipped: viewportClipped || ancestorClipped,
    viewportClipped,
    ancestorClipped,
    rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
  };
}`;

const SCROLL_POSITION = `function () {
  const nextParent = node => {
    if (!node) return null;
    if (node.assignedSlot) return node.assignedSlot;
    if (node.parentElement) return node.parentElement;
    const root = node.parentNode;
    if (root && root.nodeType === 11 && root.host) return root.host;
    return null;
  };
  const first = this.nodeType === 1 ? this : (this.parentElement || (this.parentNode && this.parentNode.nodeType === 11 ? this.parentNode.host : null));
  for (let node = first; node && node !== document.documentElement && node !== document.body; node = nextParent(node)) {
    if (node.nodeType !== 1) continue;
    const style = getComputedStyle(node);
    if (/auto|scroll|overlay/.test(style.overflowY + style.overflowX) && (node.scrollHeight > node.clientHeight || node.scrollWidth > node.clientWidth)) return [node.scrollLeft, node.scrollTop];
  }
  return null;
}`;

const INDICATOR_SCRIPT = '(' + function () {
  if (window.top !== window || globalThis.__dshStatus) return;
  const DEFAULT_COLOR = '#4176e6';
  const DEFAULT_TAG = 'DSH';
  const normalizeColor = raw => (typeof raw === 'string' && /^#[0-9a-f]{6}$/i.test(raw.trim()) ? raw.trim().toLowerCase() : DEFAULT_COLOR);
  const normalizeTag = raw => {
    if (typeof raw !== 'string') return DEFAULT_TAG;
    const clean = raw.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 24);
    return clean || DEFAULT_TAG;
  };
  const hexToRgb = hex => {
    const h = hex.slice(1);
    return `${parseInt(h.slice(0, 2), 16)},${parseInt(h.slice(2, 4), 16)},${parseInt(h.slice(4, 6), 16)}`;
  };
  const makeBadgeUri = color => 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="' + color + '"/>' +
    '<path d="M10 6.5v18.2l4.6-4.4 3.2 7 3.2-1.4-3.1-6.8h6.5z" fill="#fff" stroke="#173f94" stroke-width="1.3" stroke-linejoin="round"/></svg>');
  let accentColor = DEFAULT_COLOR;
  let sessionTag = DEFAULT_TAG;
  let currentBadgeUri = makeBadgeUri(accentColor);
  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true'); host.setAttribute('data-dsh-browser-status', '');
  host.style.cssText = 'all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;pointer-events:none!important;user-select:none!important;contain:strict!important;';
  const shadow = host.attachShadow({ mode: 'closed' });
  const styleEl = document.createElement('style');
  styleEl.textContent = '.layer{position:absolute;inset:0;overflow:hidden;pointer-events:none;user-select:none;--dsh-accent:#4176e6;--dsh-accent-rgb:65,118,230}.layer.capture{display:none}' +
    '.edge-glow{position:absolute;inset:0;pointer-events:none;opacity:0;transition:opacity .25s ease;box-shadow:inset 0 0 0 2px rgba(var(--dsh-accent-rgb,65,118,230),.35),inset 0 0 18px rgba(var(--dsh-accent-rgb,65,118,230),.2)}' +
    '.layer.working .edge-glow{opacity:1}' +
    '.session-badge{position:absolute;top:10px;right:12px;pointer-events:none;user-select:none;display:inline-flex;align-items:center;gap:6px;padding:3px 9px;border-radius:999px;background:rgba(15,23,42,.72);color:#f8fafc;border:1px solid rgba(var(--dsh-accent-rgb,65,118,230),.65);box-shadow:0 2px 8px rgba(0,0,0,.18);font:600 11px/1.3 system-ui,"Segoe UI","Microsoft YaHei UI",sans-serif;letter-spacing:.02em;opacity:0;transition:opacity .2s ease}' +
    '.layer.working .session-badge{opacity:.88}' +
    '.session-dot{width:7px;height:7px;border-radius:50%;background:var(--dsh-accent,#4176e6);flex:none;pointer-events:none}' +
    '.session-tag{pointer-events:none;white-space:nowrap}' +
    '.pointer{position:absolute;left:0;top:0;opacity:0;pointer-events:none;transform:translate(var(--x,50vw),var(--y,50vh));transition:transform .2s cubic-bezier(.2,.8,.2,1),opacity .2s;will-change:transform}' +
    '.pointer.on{opacity:1}.pointer svg{display:block;margin:-3px 0 0 -4px;pointer-events:none;filter:drop-shadow(0 1px 1.5px #0008) drop-shadow(0 0 5px var(--dsh-accent,#5686fe)) drop-shadow(0 0 12px rgba(var(--dsh-accent-rgb,86,134,254),.6))}' +
    '.ring{position:absolute;left:-13px;top:-13px;width:26px;height:26px;border-radius:50%;border:2px solid var(--dsh-accent,#5686fe);opacity:0;pointer-events:none}' +
    '.ring.go{animation:ring .45s ease-out}@keyframes ring{from{opacity:.95;transform:scale(.35)}to{opacity:0;transform:scale(1.4)}}' +
    '@media (prefers-reduced-motion:reduce){.pointer,.edge-glow,.session-badge{transition:opacity .2s}.ring.go{animation:none}}';
  const layer = document.createElement('div');
  layer.className = 'layer';
  const edgeGlow = document.createElement('div');
  edgeGlow.className = 'edge-glow';
  const badgeBox = document.createElement('div');
  badgeBox.className = 'session-badge';
  badgeBox.setAttribute('aria-hidden', 'true');
  const dotEl = document.createElement('span');
  dotEl.className = 'session-dot';
  const tagEl = document.createElement('span');
  tagEl.className = 'session-tag';
  tagEl.textContent = DEFAULT_TAG;
  badgeBox.append(dotEl, tagEl);
  const pointer = document.createElement('div');
  pointer.className = 'pointer';
  const ring = document.createElement('div');
  ring.className = 'ring';
  const svgNs = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('width', '20');
  svg.setAttribute('height', '24');
  svg.setAttribute('viewBox', '0 0 20 24');
  const arrowPath = document.createElementNS(svgNs, 'path');
  arrowPath.setAttribute('d', 'M4 3v16.4l4.1-3.9 2.9 6.3 2.9-1.3-2.8-6.1h5.9z');
  arrowPath.setAttribute('fill', DEFAULT_COLOR);
  arrowPath.setAttribute('stroke', '#fff');
  arrowPath.setAttribute('stroke-width', '1.6');
  arrowPath.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(arrowPath);
  pointer.append(ring, svg);
  layer.append(edgeGlow, badgeBox, pointer);
  shadow.append(styleEl, layer);
  // The tab icon: the page's own icon links point at the badge while DSH works
  // and get their addresses back afterwards. A link added for a page without
  // one is turned into a touch icon before it goes, so Chrome drops the badge.
  let saved = null;
  let activeBadgeUri = currentBadgeUri;
  const applyMeta = meta => {
    if (!meta || typeof meta !== 'object') return;
    if (meta.accentColor !== undefined) accentColor = normalizeColor(meta.accentColor);
    if (meta.sessionTag !== undefined) sessionTag = normalizeTag(meta.sessionTag);
    const rgb = hexToRgb(accentColor);
    layer.style.setProperty('--dsh-accent', accentColor);
    layer.style.setProperty('--dsh-accent-rgb', rgb);
    if (arrowPath) arrowPath.setAttribute('fill', accentColor);
    if (tagEl) tagEl.textContent = sessionTag;
    currentBadgeUri = makeBadgeUri(accentColor);
    if (saved) {
      for (const item of saved) {
        if (item.link.getAttribute('href') === activeBadgeUri) item.link.href = currentBadgeUri;
      }
      activeBadgeUri = currentBadgeUri;
    }
  };
  const badge = on => {
    if (on && !saved && document.head) {
      const links = [...document.querySelectorAll('link[rel~="icon"]')];
      saved = links.length ? links.map(link => ({ link, href: link.getAttribute('href') })) : [{ link: document.createElement('link'), created: true }];
      activeBadgeUri = currentBadgeUri;
      for (const item of saved) { if (item.created) { item.link.rel = 'icon'; document.head.append(item.link); } item.link.href = activeBadgeUri; }
    } else if (!on && saved) {
      for (const item of saved) {
        if (item.created) { item.link.rel = 'apple-touch-icon'; setTimeout(() => item.link.remove(), 0); }
        else if (item.link.getAttribute('href') === activeBadgeUri) item.href === null ? item.link.removeAttribute('href') : item.link.setAttribute('href', item.href);
      }
      saved = null;
    }
  };
  let state = 'idle';
  // state: 'working' or 'idle'; point: where the next action lands, in CSS
  // pixels of the viewport ({ x, y, click }); 'capture'/'captured' hide and
  // show the pointer and badge around a screenshot; meta: optional { accentColor, sessionTag }.
  globalThis.__dshStatus = (next, point, meta) => {
    if (meta && typeof meta === 'object') applyMeta(meta);
    if (next === null || next === undefined || next === 'meta') return;
    if (next === 'capture' || next === 'captured') { layer.classList.toggle('capture', next === 'capture'); return; }
    state = next;
    if (!host.isConnected && document.documentElement) document.documentElement.append(host);
    layer.classList.toggle('working', state === 'working');
    badge(state === 'working');
    if (point && state === 'working') {
      pointer.style.setProperty('--x', `${Math.round(point.x)}px`); pointer.style.setProperty('--y', `${Math.round(point.y)}px`);
      pointer.classList.add('on');
      if (point.click) { ring.classList.remove('go'); void ring.offsetWidth; ring.classList.add('go'); }
    }
    if (state !== 'working') pointer.classList.remove('on');
  };
  globalThis.__dshIndicator = () => ({
    state,
    pointer: pointer.classList.contains('on'),
    x: parseFloat(pointer.style.getPropertyValue('--x')),
    y: parseFloat(pointer.style.getPropertyValue('--y')),
    badge: Boolean(saved),
    capture: layer.classList.contains('capture'),
    accentColor,
    sessionTag,
    badgeVisible: state === 'working' && !layer.classList.contains('capture'),
    clickableCount: shadow.querySelectorAll('button, a, input, select, textarea, [tabindex], [onclick], [role="button"], [role="link"]').length,
    pointerEvents: host.style.pointerEvents || 'none',
  });
  globalThis.__dshStatus('idle');
  document.addEventListener('DOMContentLoaded', () => globalThis.__dshStatus(state), { once: true });
}.toString() + ')();';

const FOCUSED_FRAME = `(() => {
  if (!document.hasFocus()) return false;
  let el = document.activeElement;
  for (let d = 0; el && el.shadowRoot && el.shadowRoot.activeElement && el.shadowRoot.activeElement !== el && d < 16; d++) {
    el = el.shadowRoot.activeElement;
  }
  return !['IFRAME', 'FRAME'].includes(el?.tagName);
})()`;

// Strictly read-only static page metadata probe for Extension 0.2.0 outline enrichment.
// Reads scrollableContainers summary, domHints, hiddenElementCount, and viewportCounts
// without ever reading sensitive input values or arbitrary page text.
const OUTLINE_PAGE_META = `(() => {
  const href = typeof location !== 'undefined' ? String(location.href || '') : '';
  const dpr = typeof devicePixelRatio === 'number' && Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  const h = typeof innerHeight === 'number' && Number.isFinite(innerHeight) ? innerHeight : 0;
  let above = 0, inView = 0, below = 0;
  const VC_SEL = 'a,button,input,select,textarea,[role="button"],[role="link"],[role="textbox"],[role="checkbox"],[role="radio"],[role="tab"],[role="menuitem"]';
  const SKIP_HIDDEN_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'META', 'LINK', 'HEAD', 'TITLE', 'BASE']);
  const FORM_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'OPTION']);
  const VIRTUAL_CLS_RE = /(?:^|[\\s_-])(?:virtual(?:ized)?[-_]?(?:list|scroll|table|grid|viewport)|reactvirtualized|cdk-virtual-scroll|ag-body-viewport)(?:$|[\\s_-])/i;
  const scrollableContainers = [];
  let draggableCount = 0;
  let dropzoneCount = 0;
  let hasVirtualized = false;
  let hiddenElementCount = 0;
  if (typeof document === 'undefined' || !document) {
    return {
      href,
      dpr,
      viewportCounts: { above, inView, below },
      scrollableContainers,
      domHints: { scrollableCount: 0, draggableCount: 0, dropzoneCount: 0, hasVirtualized: false },
      hiddenElementCount: 0,
      hiddenCount: 0,
    };
  }
  const getCS = typeof getComputedStyle === 'function' ? el => { try { return getComputedStyle(el); } catch { return null; } } : () => null;
  const getRect = el => { try { return typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null; } catch { return null; } };
  const isStatusOverlay = el => { try { return Boolean(el?.closest?.('[data-dsh-browser-status]')); } catch { return false; } };
  const isZeroScale = cs => {
    if (!cs) return false;
    const sc = String(cs.scale || '').trim().toLowerCase();
    if (sc && sc !== 'none') {
      const parts = sc.split(/\\s+/).map(t => t.endsWith('%') ? parseFloat(t) / 100 : parseFloat(t)).filter(Number.isFinite);
      if ((parts.length >= 1 && Math.abs(parts[0]) < 1e-3) || (parts.length >= 2 && Math.abs(parts[1]) < 1e-3)) return true;
    }
    const tf = String(cs.transform || '').trim().toLowerCase();
    if (!tf || tf === 'none') return false;
    const m2 = /^matrix\\(([^)]+)\\)$/.exec(tf);
    if (m2) {
      const n = m2[1].split(',').map(v => parseFloat(v.trim()));
      if (n.length >= 4 && n.slice(0, 4).every(Number.isFinite)) {
        if (Math.hypot(n[0], n[1]) < 1e-3 || Math.hypot(n[2], n[3]) < 1e-3) return true;
      }
    }
    return false;
  };
  const isHiddenEl = (el, cs) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.hidden === true || el.getAttribute?.('aria-hidden') === 'true') return true;
    if (!cs) return false;
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return true;
    const op = parseFloat(cs.opacity);
    if (Number.isFinite(op) && op <= 0.02) return true;
    if (isZeroScale(cs)) return true;
    const ov = String(cs.overflow || '') + ' ' + String(cs.overflowX || '') + ' ' + String(cs.overflowY || '');
    if (/hidden|clip/i.test(ov)) {
      const r = getRect(el);
      if (r && r.width <= 1 && r.height <= 1) return true;
    }
    const left = parseFloat(cs.left);
    const top = parseFloat(cs.top);
    const indent = parseFloat(cs.textIndent);
    if ((Number.isFinite(left) && left <= -9000) || (Number.isFinite(top) && top <= -9000) || (Number.isFinite(indent) && indent <= -9000)) return true;
    return false;
  };
  const isVisibleEl = el => {
    if (!el || !el.isConnected || isStatusOverlay(el)) return false;
    const cs = getCS(el);
    if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse')) return false;
    const r = getRect(el);
    return Boolean(r && r.width > 0 && r.height > 0);
  };
  const detectVirtualized = (el, cs, canScrollY) => {
    try {
      if (el.hasAttribute?.('data-virtual') || el.hasAttribute?.('data-virtualized')) return true;
      const cls = typeof el.className === 'string' ? el.className : '';
      if (cls && VIRTUAL_CLS_RE.test(cls)) return true;
      const rowCountAttr = Number(el.getAttribute?.('aria-rowcount'));
      if (Number.isFinite(rowCountAttr) && rowCountAttr > 10) {
        const renderedRows = el.querySelectorAll?.('[role="row"],tr')?.length ?? 0;
        if (rowCountAttr > renderedRows + 5) return true;
      }
      const setItem = el.querySelector?.('[aria-setsize]');
      if (setItem) {
        const setSize = Number(setItem.getAttribute?.('aria-setsize'));
        if (Number.isFinite(setSize) && setSize > 10) {
          const renderedSet = el.querySelectorAll?.('[aria-setsize]')?.length ?? 0;
          if (setSize > renderedSet + 5) return true;
        }
      }
      if (!canScrollY || (el.scrollHeight || 0) <= Math.max((el.clientHeight || 0) * 2, 500)) return false;
      const checkChildren = parent => {
        const kids = parent ? parent.children : null;
        if (!kids || !kids.length) return false;
        let absOrTransformed = 0, sumItemH = 0, measured = 0;
        const cap = Math.min(kids.length, 48);
        for (let i = 0; i < cap; i++) {
          const k = kids[i];
          if (!k) continue;
          const kTag = String(k.tagName || '').toUpperCase();
          const kh = k.offsetHeight || 0;
          if (!FORM_TAGS.has(kTag) && kh >= (el.clientHeight || 0) * 1.5 && (k.children?.length ?? 0) === 0) return true;
          const kcs = getCS(k);
          if (kcs) {
            if (kcs.position === 'absolute' || (kcs.transform && kcs.transform !== 'none' && /matrix/.test(kcs.transform))) absOrTransformed++;
            const padY = (parseFloat(kcs.paddingTop) || 0) + (parseFloat(kcs.paddingBottom) || 0);
            if (padY >= Math.max((el.clientHeight || 0) * 1.5, (el.scrollHeight || 0) * 0.35)) return true;
          }
          if (kh > 0 && kh < (el.scrollHeight || 0) * 0.5) { sumItemH += kh; measured++; }
        }
        return measured > 0 && absOrTransformed >= Math.max(2, Math.floor(measured * 0.6)) && sumItemH < (el.scrollHeight || 0) * 0.55;
      };
      const selfPadY = cs ? ((parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0)) : 0;
      if (selfPadY >= Math.max((el.clientHeight || 0) * 1.5, (el.scrollHeight || 0) * 0.35)) return true;
      if (checkChildren(el)) return true;
      if (el.children?.length === 1) {
        const only = el.children[0];
        if (only && (only.offsetHeight || 0) >= (el.scrollHeight || 0) * 0.7 && checkChildren(only)) return true;
      }
    } catch {}
    return false;
  };
  let vcScanned = 0;
  const countViewport = (root, depth) => {
    if (!root || depth > 3 || vcScanned >= 400 || typeof root.querySelectorAll !== 'function') return;
    let els = [];
    try { els = root.querySelectorAll(VC_SEL); } catch {}
    for (let i = 0; i < els.length && vcScanned < 400; i++) {
      const el = els[i];
      if (!el || isStatusOverlay(el)) continue;
      vcScanned++;
      const r = getRect(el);
      if (!r || (!r.width && !r.height)) continue;
      if (r.bottom < 0) above++;
      else if (r.top > h) below++;
      else inView++;
    }
    if (vcScanned >= 400 || depth >= 3) return;
    let all = [];
    try { all = root.querySelectorAll('*'); } catch {}
    const cap = Math.min(all.length, 250);
    for (let i = 0; i < cap && vcScanned < 400; i++) {
      if (all[i]?.shadowRoot) countViewport(all[i].shadowRoot, depth + 1);
    }
  };
  countViewport(document, 0);
  const seenScroll = new Set();
  const seenDrag = new Set();
  const seenDrop = new Set();
  let scanned = 0;
  const scanRoot = (root, depth) => {
    if (!root || depth > 3 || scanned >= 900 || typeof root.querySelectorAll !== 'function') return;
    try {
      if (draggableCount < 30) {
        const drags = root.querySelectorAll('[draggable="true"]');
        for (let i = 0; i < drags.length && draggableCount < 30; i++) {
          const el = drags[i];
          if (!el || seenDrag.has(el) || !isVisibleEl(el)) continue;
          seenDrag.add(el);
          draggableCount++;
        }
      }
    } catch {}
    try {
      if (dropzoneCount < 16) {
        const drops = root.querySelectorAll('[ondrop],[data-droppable],[aria-dropeffect],[data-dropzone]');
        for (let i = 0; i < drops.length && dropzoneCount < 16; i++) {
          const el = drops[i];
          if (!el || seenDrop.has(el)) continue;
          const de = String(el.getAttribute?.('aria-dropeffect') || '').trim().toLowerCase();
          if (de === 'none' && !el.hasAttribute?.('ondrop') && !el.hasAttribute?.('data-droppable') && !el.hasAttribute?.('data-dropzone')) continue;
          if (!isVisibleEl(el)) continue;
          seenDrop.add(el);
          dropzoneCount++;
        }
      }
    } catch {}
    let all = [];
    try { all = root.querySelectorAll('*'); } catch {}
    const cap = Math.min(all.length, 600);
    for (let i = 0; i < cap && scanned < 900; i++) {
      scanned++;
      const el = all[i];
      if (!el || !el.isConnected || isStatusOverlay(el)) continue;
      const tag = String(el.tagName || '').toUpperCase();
      if (el.shadowRoot && depth < 3) scanRoot(el.shadowRoot, depth + 1);
      if (el === document.documentElement || el === document.body) continue;
      const cs = getCS(el);
      if (!SKIP_HIDDEN_TAGS.has(tag) && isHiddenEl(el, cs)) {
        hiddenElementCount++;
        continue;
      }
      if (scrollableContainers.length >= 12 || seenScroll.has(el)) continue;
      const sh = el.scrollHeight || 0, ch = el.clientHeight || 0;
      const sw = el.scrollWidth || 0, cw = el.clientWidth || 0;
      const mayY = ch > 0 && sh > ch + 24;
      const mayX = cw > 0 && sw > cw + 24;
      if (!mayY && !mayX) continue;
      if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') continue;
      const oy = cs.overflowY || cs.overflow || '';
      const ox = cs.overflowX || cs.overflow || '';
      const canScrollY = mayY && (oy === 'auto' || oy === 'scroll' || oy === 'overlay');
      const canScrollX = mayX && (ox === 'auto' || ox === 'scroll' || ox === 'overlay');
      if (!canScrollY && !canScrollX) continue;
      const r = getRect(el);
      if (!r || !(r.width > 0) || !(r.height > 0)) continue;
      seenScroll.add(el);
      const virtualized = detectVirtualized(el, cs, canScrollY);
      if (virtualized) hasVirtualized = true;
      const role = String(el.getAttribute?.('role') || '').trim().toLowerCase().slice(0, 32);
      scrollableContainers.push({
        tag: tag.toLowerCase(),
        ...(role ? { role } : {}),
        scrollTop: Math.round(el.scrollTop || 0),
        scrollHeight: Math.round(sh),
        clientHeight: Math.round(ch),
        scrollLeft: Math.round(el.scrollLeft || 0),
        scrollWidth: Math.round(sw),
        clientWidth: Math.round(cw),
        canScrollY,
        canScrollX,
        atTop: canScrollY ? (el.scrollTop || 0) <= 2 : true,
        atBottom: canScrollY ? ((el.scrollTop || 0) + ch >= sh - 2) : false,
        atRight: canScrollX ? ((el.scrollLeft || 0) + cw >= sw - 2) : false,
        scrollable: true,
        ...(virtualized ? { virtualized: true } : {}),
      });
    }
  };
  scanRoot(document.body || document, 0);
  return {
    href,
    dpr,
    viewportCounts: { above, inView, below },
    scrollableContainers,
    domHints: {
      scrollableCount: scrollableContainers.length,
      draggableCount,
      dropzoneCount,
      hasVirtualized: Boolean(hasVirtualized),
    },
    hiddenElementCount,
    hiddenCount: hiddenElementCount,
  };
})()`;

const expressions = Object.freeze({
  quiet: QUIET_SCRIPT, quietV2: QUIET_SCRIPT_V2, quietL1: QUIET_SCRIPT_L1,
  focusedField: FOCUSED_FIELD, focusedValue: FOCUSED_VALUE, focusedSnapshot: FOCUSED_SNAPSHOT,
  location: 'location.href',
  offset: '[scrollX, scrollY]', viewport: '({width:innerWidth,height:innerHeight})', pixelRatio: 'devicePixelRatio',
  focusedFrame: FOCUSED_FRAME, outlinePageMeta: OUTLINE_PAGE_META,
  extractStructuredExcerpt: `(${STRUCTURED_EXCERPT})()`,
  structuredExcerpt: `(${STRUCTURED_EXCERPT})()`,
  inspectFormValidation: `(${INSPECT_FORM_VALIDATION})()`,
  probeBlockingOverlay: `(${INSPECT_BLOCKING_OVERLAY})()`,
  inspectBlockingOverlay: `(${INSPECT_BLOCKING_OVERLAY})()`,
  probeAutofillMask: `(${PROBE_AUTOFILL_MASK})()`,
  webMcpProbe: `(${WEB_MCP_PROBE})()`,
});
const functions = Object.freeze({
  editKind: EDIT_KIND, disabled: DISABLED, pickOption: OPTION_PICK, labelControl: LABEL_CONTROL, selectAll: SELECT_ALL,
  selectOption: SELECT_OPTION, selectComboboxOption: SELECT_COMBOBOX_OPTION, selectDatePickerCell: SELECT_DATE_PICKER_CELL,
  accepts: ACCEPTS, setValue: SET_VALUE,
  readValue: READ_VALUE, onTarget: ON_TARGET, elementFacts: ELEMENT_FACTS, scrollPosition: SCROLL_POSITION,
  verifyFocusTarget: VERIFY_FOCUS_TARGET, extractArticle: EXTRACT_ARTICLE, webMcpProbe: WEB_MCP_PROBE,
  scanCheckedCheckboxes: SCAN_CHECKED_CHECKBOXES,
  preActionProbe: PRE_ACTION_PROBE, readSettledState: READ_SETTLED_STATE,
  prepareEditableSelection: PREPARE_EDITABLE_SELECTION, checkSelectionFence: CHECK_SELECTION_FENCE, blurElement: BLUR_ELEMENT,
  pastePlainText: PASTE_PLAIN_TEXT, pasteHtml: PASTE_HTML,
  extractStructuredExcerpt: STRUCTURED_EXCERPT, structuredExcerpt: STRUCTURED_EXCERPT,
  inspectFormValidation: INSPECT_FORM_VALIDATION,
  probeBlockingOverlay: INSPECT_BLOCKING_OVERLAY, inspectBlockingOverlay: INSPECT_BLOCKING_OVERLAY,
  probeAutofillMask: PROBE_AUTOFILL_MASK,
  scrollElementToSafeCenter: SCROLL_ELEMENT_TO_SAFE_CENTER, scrollContainerMetrics: SCROLL_CONTAINER_METRICS,
  isClippedByScrollAncestor: IS_CLIPPED_BY_SCROLL_ANCESTOR,
  isConnected: 'function () { return this.isConnected; }',
  label: 'function () { return String(this.innerText ?? this.textContent ?? "").slice(0, 200); }',
  selectParent: 'function () { return (this.nodeType === 1 ? this : this.parentElement).closest("select"); }',
  type: 'function () { return this.type; }', checked: 'function () { return this.checked; }'
});
const containsText = `function (query) {
  const safe = ${readSafeValue.toString()};
  const values = [document.body?.innerText || ''];
  let visited = 0;
  const MAX_NODES = 8000;
  const walk = root => {
    if (!root || visited >= MAX_NODES || typeof root.querySelectorAll !== 'function') return;
    for (const element of root.querySelectorAll('input,textarea,select')) {
      if (element.getClientRects?.().length && getComputedStyle(element).visibility !== 'hidden') values.push(safe(element));
    }
    const all = root.querySelectorAll('*');
    for (let i = 0; i < all.length && visited < MAX_NODES; i++) {
      visited++;
      const sr = all[i]?.shadowRoot;
      if (sr) {
        if (sr.textContent) values.push(sr.textContent);
        walk(sr);
      }
    }
  };
  walk(document);
  return values.join(' ').replace(/\\s+/g, '').toLowerCase().includes(query);
}`;

// Static MV3 workflow replay helpers (no dynamic JS crosses native messaging).
// Sensitivity and click-risk classification run inside the extension so raw
// page labels or button prose are never echoed back to untrusted callers.
const workflowResolveCount = `function (selector) {
  if (typeof selector !== 'string' || !selector || selector.length > 300) return -1;
  const collectDeep = (root, css) => {
    const out = [];
    const seen = new Set();
    const walk = scope => {
      if (!scope || typeof scope.querySelectorAll !== 'function') return;
      for (const el of scope.querySelectorAll(css)) {
        if (!seen.has(el)) { seen.add(el); out.push(el); }
      }
      for (const host of scope.querySelectorAll('*')) {
        if (host.shadowRoot) walk(host.shadowRoot);
      }
    };
    walk(root);
    return out;
  };
  const resolveAll = sel => {
    if (sel.startsWith('text=') || sel.startsWith('text/')) {
      const want = sel.slice(5).replace(/\\s+/g, ' ').trim();
      if (!want) return [];
      const interactive = collectDeep(document, 'button, a, [role="button"], [role="link"], label, input[type="submit"], input[type="button"], [role="menuitem"], [role="tab"]');
      const matches = [];
      for (const el of interactive) {
        const t = String(el.innerText || el.textContent || el.getAttribute?.('aria-label') || '').replace(/\\s+/g, ' ').trim();
        if (t === want) matches.push(el);
      }
      if (matches.length || sel.startsWith('text=')) return matches;
      const all = collectDeep(document, '*');
      for (const el of all) {
        if (el.children && el.children.length > 0) continue;
        const t = String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
        if (t === want) matches.push(el);
      }
      return matches;
    }
    if (sel.startsWith('aria/')) {
      const raw = sel.slice(5).trim();
      if (!raw) return [];
      const roleMatch = /^(.*?)(?:\\[role="([^"]+)"\\])$/.exec(raw);
      const wantName = (roleMatch ? roleMatch[1] : raw).replace(/\\s+/g, ' ').trim();
      const wantRole = roleMatch ? roleMatch[2].trim().toLowerCase() : '';
      const inferRole = el => {
        const r = String(el.getAttribute?.('role') || '').trim().toLowerCase();
        if (r) return r;
        const tag = String(el.tagName || '').toUpperCase();
        if (tag === 'BUTTON') return 'button';
        if (tag === 'A' && el.hasAttribute?.('href')) return 'link';
        if (tag === 'TEXTAREA') return 'textbox';
        if (tag === 'SELECT') return 'combobox';
        if (tag === 'INPUT') {
          const tp = String(el.type || el.getAttribute?.('type') || 'text').toLowerCase();
          if (tp === 'checkbox') return 'checkbox';
          if (tp === 'radio') return 'radio';
          if (tp === 'button' || tp === 'submit' || tp === 'reset') return 'button';
          return 'textbox';
        }
        return '';
      };
      const readAriaName = el => {
        const al = String(el.getAttribute?.('aria-label') || '').replace(/\\s+/g, ' ').trim();
        if (al) return al;
        const alb = String(el.getAttribute?.('aria-labelledby') || '').trim();
        if (alb) {
          const parts = alb.split(/\\s+/).map(id => document.getElementById(id)?.textContent || '').join(' ').replace(/\\s+/g, ' ').trim();
          if (parts) return parts;
        }
        if (el.labels && el.labels.length) {
          const lt = Array.from(el.labels).map(l => l.textContent || '').join(' ').replace(/\\s+/g, ' ').trim();
          if (lt) return lt;
        }
        return String(el.innerText || el.textContent || el.getAttribute?.('title') || el.getAttribute?.('placeholder') || '').replace(/\\s+/g, ' ').trim();
      };
      const all = collectDeep(document, '*');
      const matches = [];
      for (const el of all) {
        if (wantRole && inferRole(el) !== wantRole) continue;
        if (readAriaName(el) === wantName) matches.push(el);
      }
      return matches;
    }
    if (sel.startsWith('xpath/')) {
      const expr = sel.slice(6).trim();
      if (!expr || typeof document.evaluate !== 'function') return null;
      const snapType = typeof XPathResult !== 'undefined' ? XPathResult.ORDERED_NODE_SNAPSHOT_TYPE : 7;
      const res = document.evaluate(expr, document, null, snapType, null);
      const matches = [];
      for (let i = 0; i < res.snapshotLength; i++) {
        const item = res.snapshotItem(i);
        if (item && item.nodeType === 1) matches.push(item);
      }
      return matches;
    }
    if (sel.startsWith('pierce/')) {
      const raw = sel.slice(7).trim();
      if (!raw) return [];
      const segments = raw.split('>>>').map(s => s.trim()).filter(Boolean);
      if (!segments.length) return [];
      if (segments.length === 1) return collectDeep(document, segments[0]);
      let roots = [document];
      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        const next = [];
        const seen = new Set();
        for (const r of roots) {
          if (!r || typeof r.querySelectorAll !== 'function') continue;
          for (const el of r.querySelectorAll(seg)) {
            if (!seen.has(el)) { seen.add(el); next.push(el); }
          }
        }
        if (i === segments.length - 1) return next;
        roots = next.map(el => el.shadowRoot).filter(Boolean);
        if (!roots.length) return [];
      }
      return [];
    }
    return Array.from(document.querySelectorAll(sel));
  };
  try {
    const list = resolveAll(selector);
    return Array.isArray(list) ? list.length : -1;
  } catch { return -1; }
}`;

const workflowResolveNode = `function (selector) {
  if (typeof selector !== 'string' || !selector || selector.length > 300) return null;
  const collectDeep = (root, css) => {
    const out = [];
    const seen = new Set();
    const walk = scope => {
      if (!scope || typeof scope.querySelectorAll !== 'function') return;
      for (const el of scope.querySelectorAll(css)) {
        if (!seen.has(el)) { seen.add(el); out.push(el); }
      }
      for (const host of scope.querySelectorAll('*')) {
        if (host.shadowRoot) walk(host.shadowRoot);
      }
    };
    walk(root);
    return out;
  };
  const resolveAll = sel => {
    if (sel.startsWith('text=') || sel.startsWith('text/')) {
      const want = sel.slice(5).replace(/\\s+/g, ' ').trim();
      if (!want) return [];
      const interactive = collectDeep(document, 'button, a, [role="button"], [role="link"], label, input[type="submit"], input[type="button"], [role="menuitem"], [role="tab"]');
      const matches = [];
      for (const el of interactive) {
        const t = String(el.innerText || el.textContent || el.getAttribute?.('aria-label') || '').replace(/\\s+/g, ' ').trim();
        if (t === want) matches.push(el);
      }
      if (matches.length || sel.startsWith('text=')) return matches;
      const all = collectDeep(document, '*');
      for (const el of all) {
        if (el.children && el.children.length > 0) continue;
        const t = String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
        if (t === want) matches.push(el);
      }
      return matches;
    }
    if (sel.startsWith('aria/')) {
      const raw = sel.slice(5).trim();
      if (!raw) return [];
      const roleMatch = /^(.*?)(?:\\[role="([^"]+)"\\])$/.exec(raw);
      const wantName = (roleMatch ? roleMatch[1] : raw).replace(/\\s+/g, ' ').trim();
      const wantRole = roleMatch ? roleMatch[2].trim().toLowerCase() : '';
      const inferRole = el => {
        const r = String(el.getAttribute?.('role') || '').trim().toLowerCase();
        if (r) return r;
        const tag = String(el.tagName || '').toUpperCase();
        if (tag === 'BUTTON') return 'button';
        if (tag === 'A' && el.hasAttribute?.('href')) return 'link';
        if (tag === 'TEXTAREA') return 'textbox';
        if (tag === 'SELECT') return 'combobox';
        if (tag === 'INPUT') {
          const tp = String(el.type || el.getAttribute?.('type') || 'text').toLowerCase();
          if (tp === 'checkbox') return 'checkbox';
          if (tp === 'radio') return 'radio';
          if (tp === 'button' || tp === 'submit' || tp === 'reset') return 'button';
          return 'textbox';
        }
        return '';
      };
      const readAriaName = el => {
        const al = String(el.getAttribute?.('aria-label') || '').replace(/\\s+/g, ' ').trim();
        if (al) return al;
        const alb = String(el.getAttribute?.('aria-labelledby') || '').trim();
        if (alb) {
          const parts = alb.split(/\\s+/).map(id => document.getElementById(id)?.textContent || '').join(' ').replace(/\\s+/g, ' ').trim();
          if (parts) return parts;
        }
        if (el.labels && el.labels.length) {
          const lt = Array.from(el.labels).map(l => l.textContent || '').join(' ').replace(/\\s+/g, ' ').trim();
          if (lt) return lt;
        }
        return String(el.innerText || el.textContent || el.getAttribute?.('title') || el.getAttribute?.('placeholder') || '').replace(/\\s+/g, ' ').trim();
      };
      const all = collectDeep(document, '*');
      const matches = [];
      for (const el of all) {
        if (wantRole && inferRole(el) !== wantRole) continue;
        if (readAriaName(el) === wantName) matches.push(el);
      }
      return matches;
    }
    if (sel.startsWith('xpath/')) {
      const expr = sel.slice(6).trim();
      if (!expr || typeof document.evaluate !== 'function') return [];
      const snapType = typeof XPathResult !== 'undefined' ? XPathResult.ORDERED_NODE_SNAPSHOT_TYPE : 7;
      const res = document.evaluate(expr, document, null, snapType, null);
      const matches = [];
      for (let i = 0; i < res.snapshotLength; i++) {
        const item = res.snapshotItem(i);
        if (item && item.nodeType === 1) matches.push(item);
      }
      return matches;
    }
    if (sel.startsWith('pierce/')) {
      const raw = sel.slice(7).trim();
      if (!raw) return [];
      const segments = raw.split('>>>').map(s => s.trim()).filter(Boolean);
      if (!segments.length) return [];
      if (segments.length === 1) return collectDeep(document, segments[0]);
      let roots = [document];
      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        const next = [];
        const seen = new Set();
        for (const r of roots) {
          if (!r || typeof r.querySelectorAll !== 'function') continue;
          for (const el of r.querySelectorAll(seg)) {
            if (!seen.has(el)) { seen.add(el); next.push(el); }
          }
        }
        if (i === segments.length - 1) return next;
        roots = next.map(el => el.shadowRoot).filter(Boolean);
        if (!roots.length) return [];
      }
      return [];
    }
    return Array.from(document.querySelectorAll(sel));
  };
  try {
    const list = resolveAll(selector);
    return Array.isArray(list) && list.length === 1 ? list[0] : null;
  } catch { return null; }
}`;

const workflowInspectInput = `function () {
  if (!this || this.nodeType !== 1) return { sensitive: true, reason: 'unverified_input' };
  const SENSITIVE_RE = /\\b(?:password|passwd|pwd|otp|one[-_ ]?time|totp|verification[-_ ]?code|pin|cvv|cvc|secret|token|cc-number|cc-csc|cc-exp|cc-name)\\b|密码|验证码|口令|密钥/i;
  const attr = (k) => String(this.getAttribute(k) || '').trim();
  const type = String((typeof this.type === 'string' && this.type) || attr('type') || '').toLowerCase().trim();
  if (type === 'password' || type === 'hidden') return { sensitive: true, reason: 'live_sensitive_field' };
  const ac = attr('autocomplete').toLowerCase().split(/\\s+/).filter(Boolean);
  if (ac.some(tok => tok === 'current-password' || tok === 'new-password' || tok === 'one-time-code' || tok.startsWith('cc-'))) {
    return { sensitive: true, reason: 'live_sensitive_field' };
  }
  const parts = [attr('name'), attr('id'), attr('aria-label'), attr('placeholder')];
  if (this.labels && this.labels.length) {
    for (const lbl of Array.from(this.labels).slice(0, 4)) parts.push(String(lbl.innerText || lbl.textContent || '').trim());
  }
  const labelledBy = attr('aria-labelledby');
  if (labelledBy) {
    for (const refId of labelledBy.split(/\\s+/).slice(0, 4)) {
      const refEl = refId ? document.getElementById(refId) : null;
      if (refEl) parts.push(String(refEl.innerText || refEl.textContent || '').trim());
    }
  }
  const closestLabel = this.closest ? this.closest('label') : null;
  if (closestLabel) parts.push(String(closestLabel.innerText || closestLabel.textContent || '').trim());
  if (SENSITIVE_RE.test(parts.filter(Boolean).join(' '))) {
    return { sensitive: true, reason: 'live_sensitive_field' };
  }
  return { sensitive: false };
}`;

const workflowInspectClick = `function () {
  if (!this || this.nodeType !== 1 || !this.isConnected) return { risky: true, reason: 'unverified_click_target' };
  const RISKY_RE = /\\b(?:submit|pay|payment|order|buy|purchase|checkout|send|delete|remove|transfer|confirm|publish)\\b|提交|下单|支付|付款|发送|删除|确认|购买|转账|发布/i;
  const tag = String(this.tagName || '').toLowerCase();
  if (!tag) return { risky: true, reason: 'unverified_click_target' };
  const attrType = String(this.getAttribute('type') || '').toLowerCase().trim();
  const propType = typeof this.type === 'string' ? this.type.toLowerCase().trim() : '';
  const type = propType || attrType;
  const role = String(this.getAttribute('role') || '').toLowerCase().trim();
  const name = String(this.getAttribute('name') || '').trim();
  const id = String(this.getAttribute('id') || '').trim();
  const ariaLabel = String(this.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
  const text = String(this.innerText || this.textContent || '').replace(/\\s+/g, ' ').trim();
  const inForm = Boolean(this.form || (typeof this.closest === 'function' && this.closest('form')));
  const attachChecked = out => {
    if (!inForm) return out;
    try {
      const scan = (${SCAN_CHECKED_CHECKBOXES}).call(this);
      if (scan && Array.isArray(scan.items) && scan.items.length > 0) {
        return { ...out, checkedCheckboxes: scan.items };
      }
    } catch {}
    return out;
  };
  if (type === 'submit' || (tag === 'button' && !type && inForm)) {
    return attachChecked({ risky: true, reason: 'submit_button' });
  }
  if (RISKY_RE.test([text, ariaLabel, name, id].filter(Boolean).join(' '))) {
    return attachChecked({ risky: true, reason: 'sensitive_action_label' });
  }
  const isButton = tag === 'button' || (tag === 'input' && (type === 'button' || type === 'submit' || type === 'image')) || role === 'button';
  if (isButton && !text && !ariaLabel) {
    return attachChecked({ risky: true, reason: 'unlabeled_button_click' });
  }
  return { risky: false };
}`;

const workflowSetValue = `function (value) {
  if (!this || this.nodeType !== 1 || !this.isConnected) return { ok: false, reason: 'target_missing' };
  if ((typeof this.matches === 'function' && this.matches(':disabled'))
    || this.getAttribute('aria-disabled') === 'true'
    || (typeof this.closest === 'function' && Boolean(this.closest(':disabled, [aria-disabled="true"]')))) {
    return { ok: false, reason: 'control_disabled' };
  }
  const tag = String(this.tagName || '').toUpperCase();
  if (tag === 'INPUT') {
    const type = String(this.type || this.getAttribute('type') || 'text').toLowerCase();
    if (type === 'password' || type === 'hidden') return { ok: false, reason: 'sensitive_input' };
    if (['checkbox', 'radio', 'file', 'button', 'submit', 'reset', 'image'].includes(type)) {
      return { ok: false, reason: 'unsupported_control' };
    }
    if (this.readOnly === true || this.getAttribute('aria-readonly') === 'true') {
      return { ok: false, reason: 'control_readonly' };
    }
    const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    if (!desc || typeof desc.set !== 'function') return { ok: false, reason: 'setter_unavailable' };
    desc.set.call(this, value);
    const inputEv = typeof InputEvent === 'function'
      ? new InputEvent('input', { bubbles: true, composed: true, data: value, inputType: 'insertReplacementText' })
      : new Event('input', { bubbles: true, composed: true });
    this.dispatchEvent(inputEv);
    this.dispatchEvent(new Event('change', { bubbles: true }));
    if (this.value !== value) return { ok: false, reason: 'value_rejected' };
    return { ok: true };
  }
  if (tag === 'TEXTAREA') {
    if (this.readOnly === true || this.getAttribute('aria-readonly') === 'true') {
      return { ok: false, reason: 'control_readonly' };
    }
    const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
    if (!desc || typeof desc.set !== 'function') return { ok: false, reason: 'setter_unavailable' };
    desc.set.call(this, value);
    const inputEv = typeof InputEvent === 'function'
      ? new InputEvent('input', { bubbles: true, composed: true, data: value, inputType: 'insertReplacementText' })
      : new Event('input', { bubbles: true, composed: true });
    this.dispatchEvent(inputEv);
    this.dispatchEvent(new Event('change', { bubbles: true }));
    if (this.value !== value) return { ok: false, reason: 'value_rejected' };
    return { ok: true };
  }
  if (tag === 'SELECT') {
    if (this.multiple) return { ok: false, reason: 'unsupported_control' };
    const result = (${SELECT_OPTION}).call(this, value);
    // Workflow receipts never carry user input or the page's option list.
    return result.ok ? { ok: true } : { ok: false, reason: result.reason };
  }
  if (this.isContentEditable) {
    if (this.getAttribute('aria-readonly') === 'true') return { ok: false, reason: 'control_readonly' };
    return { ok: false, reason: 'unsupported_control' };
  }
  return { ok: false, reason: 'unsupported_control' };
}`;

const workflowResolveFocused = `function () {
  if (typeof document.hasFocus === 'function' && !document.hasFocus()) return null;
  let el = document.activeElement;
  if (!el || el.nodeType !== 1) return null;
  let tag = String(el.tagName || '').toLowerCase();
  if (!tag || tag === 'body' || tag === 'html' || tag === 'iframe' || tag === 'frame') return null;
  while (el.shadowRoot && el.shadowRoot.activeElement && el.shadowRoot.activeElement !== el) {
    el = el.shadowRoot.activeElement;
    tag = String(el.tagName || '').toLowerCase();
    if (tag === 'iframe' || tag === 'frame') return null;
  }
  return el.isConnected ? el : null;
}`;

const workflowInspectFocused = `function () {
  if (typeof document.hasFocus === 'function' && !document.hasFocus()) {
    return { ok: false, reason: 'unfocused_document' };
  }
  let el = document.activeElement;
  if (!el || el.nodeType !== 1) return { ok: false, reason: 'no_focused_element' };
  let tag = String(el.tagName || '').toLowerCase();
  if (!tag || tag === 'body' || tag === 'html') return { ok: false, reason: 'unfocused_element' };
  if (tag === 'iframe' || tag === 'frame') return { ok: false, reason: 'child_frame_focus' };
  while (el.shadowRoot && el.shadowRoot.activeElement && el.shadowRoot.activeElement !== el) {
    el = el.shadowRoot.activeElement;
    tag = String(el.tagName || '').toLowerCase();
    if (tag === 'iframe' || tag === 'frame') return { ok: false, reason: 'child_frame_focus' };
  }
  if (!el.isConnected) return { ok: false, reason: 'no_focused_element' };
  if ((typeof el.matches === 'function' && el.matches(':disabled'))
    || el.getAttribute('aria-disabled') === 'true'
    || (typeof el.closest === 'function' && Boolean(el.closest(':disabled, [aria-disabled="true"]')))) {
    return { ok: false, reason: 'disabled_element' };
  }
  const SENSITIVE_RE = /\\b(?:password|passwd|pwd|otp|one[-_ ]?time|totp|verification[-_ ]?code|pin|cvv|cvc|secret|token|cc-number|cc-csc|cc-exp|cc-name)\\b|密码|验证码|口令|密钥/i;
  const RISKY_RE = /\\b(?:submit|pay|payment|order|buy|purchase|checkout|send|delete|remove|transfer|confirm|publish)\\b|提交|下单|支付|付款|发送|删除|确认|购买|转账|发布/i;
  const attr = k => String(el.getAttribute(k) || '').trim();
  const attrType = attr('type').toLowerCase();
  const propType = typeof el.type === 'string' ? el.type.toLowerCase().trim() : '';
  const type = propType || attrType;
  const ac = attr('autocomplete').toLowerCase().split(/\\s+/).filter(Boolean);
  if ((tag === 'input' && (type === 'password' || type === 'hidden'))
    || ac.some(tok => tok === 'current-password' || tok === 'new-password' || tok === 'one-time-code' || tok.startsWith('cc-'))
    || SENSITIVE_RE.test([attr('name'), attr('id'), attr('aria-label'), attr('placeholder')].filter(Boolean).join(' '))) {
    return { ok: false, reason: 'sensitive_focus' };
  }
  const role = attr('role').toLowerCase();
  const text = String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
  const ariaLabel = attr('aria-label').replace(/\\s+/g, ' ').trim();
  const inForm = Boolean(el.form || (typeof el.closest === 'function' && el.closest('form')));
  const risky = inForm
    || type === 'submit'
    || RISKY_RE.test([text, ariaLabel, attr('name'), attr('id')].filter(Boolean).join(' '))
    || ((tag === 'button' || role === 'button' || tag === 'a' || role === 'link') && !text && !ariaLabel);
  return { ok: true, tag, inForm, risky };
}`;

// Static MV3 isolated-world demonstration recorder. Verifies top-frame and exact
// expectedOrigin in-page, never reads input values/HTML/cookies/storage, and
// only observes e.isTrusted === true events.
function installExtensionWorkflowRecorder(expectedOrigin, recordToken) {
  if (typeof window !== 'undefined' && window !== window.top) return;
  if (typeof location !== 'undefined' && expectedOrigin && location.origin !== expectedOrigin) return;
  if (globalThis.__wcuRecorderInstalled) {
    if (globalThis.__wcuRecorderToken === recordToken) {
      globalThis.__wcuRecorderActive = true;
      return;
    }
    try { globalThis.__wcuRecorderCleanup?.(); } catch {}
  }
  globalThis.__wcuRecorderInstalled = true;
  globalThis.__wcuRecorderActive = true;
  globalThis.__wcuRecorderToken = recordToken;

  const DYNAMIC_ID_RE = /^(?:[0-9]+|ember\d+|react-[a-z0-9_-]+|:r[0-9a-z]+:|mui-[0-9]+|radix-[0-9a-z:-]+|ng-[a-z0-9-]+|__BVID__.*|[a-f0-9]{8,}|[a-f0-9]{8}-[a-f0-9-]{4,})$/i;
  const DYNAMIC_CLASS_RE = /^(?:css-[a-z0-9]+|sc-[a-zA-Z0-9]+|jsx-[0-9]+|_[a-zA-Z0-9]{5,}|[a-z]+_[a-zA-Z0-9]{5,})$/;
  const CAPTCHA_RE = /captcha|recaptcha|hcaptcha|turnstile|arkose|geetest|验证码/i;
  const SENSITIVE_RE = /\b(?:password|passwd|pwd|otp|one[-_ ]?time|totp|verification[-_ ]?code|pin|cvv|cvc|secret|token|cc-number|cc-csc|cc-exp|cc-name)\b|密码|验证码|口令|密钥/i;
  const PRIVATE_ATTR_RE = /\b(?:password|passwd|pwd|otp|one[-_ ]?time|totp|verification[-_ ]?code|pin|cvv|cvc|secret|token|auth|session|cookie|api[-_ ]?key|ssn|card|credit|bank|iban|account[-_ ]?no|phone|mobile|email|mail|passport|id[-_ ]?card|cc-number|cc-csc|cc-exp|cc-name)\b|密码|验证码|口令|密钥|邮箱|手机|电话|身份证|银行卡|卡号|账户/i;

  function cssEscape(str) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(str);
    return String(str).replace(/([!"#$%&'()*+,./:;<=>?@[\\]^`{|}~\s])/g, '\\$1');
  }
  function attrEscape(str) {
    return String(str).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }
  function isUnique(selector) {
    if (!selector || selector.length > 300) return false;
    try { return document.querySelectorAll(selector).length === 1; } catch { return false; }
  }
  function isSafeSelectorValue(raw, maxLen = 80) {
    const val = String(raw ?? '').replace(/\s+/g, ' ').trim();
    if (!val || val.length > maxLen) return false;
    if (/[\x00-\x1f\x7f]/.test(val)) return false;
    if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(val)) return false;
    if (/(?:[?&][^=\s]+=|Bearer\s+|eyJ[A-Za-z0-9_-]{8,}|[0-9a-f]{16,}|\d{6,})/i.test(val)) return false;
    if (PRIVATE_ATTR_RE.test(val)) return false;
    return true;
  }
  function buildPureStructuralPath(el) {
    const parts = [];
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 6; depth++, cur = cur.parentElement) {
      const tag = cur.tagName.toLowerCase();
      if (tag === 'html' || tag === 'body') break;
      let seg = tag;
      if (cur.parentElement) {
        const siblings = Array.from(cur.parentElement.children).filter(s => s.tagName === cur.tagName);
        if (siblings.length > 1) seg += ':nth-of-type(' + (siblings.indexOf(cur) + 1) + ')';
      }
      parts.unshift(seg);
      const cand = parts.join(' > ');
      if (isUnique(cand)) return cand;
    }
    return parts.join(' > ');
  }
  function buildRelativePath(el) {
    const parts = [];
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 4; depth++, cur = cur.parentElement) {
      const tag = cur.tagName.toLowerCase();
      if (tag === 'html' || tag === 'body') break;
      let seg = tag;
      const classes = Array.from(cur.classList || []).filter(c => c && !DYNAMIC_CLASS_RE.test(c) && /^[A-Za-z_-][A-Za-z0-9_-]{0,40}$/.test(c) && isSafeSelectorValue(c, 40)).slice(0, 2);
      if (classes.length) seg += classes.map(c => '.' + cssEscape(c)).join('');
      if (cur.parentElement) {
        const siblings = Array.from(cur.parentElement.children).filter(s => s.tagName === cur.tagName);
        if (siblings.length > 1) seg += ':nth-of-type(' + (siblings.indexOf(cur) + 1) + ')';
      }
      parts.unshift(seg);
      const cand = parts.join(' > ');
      if (isUnique(cand)) return cand;
    }
    return parts.join(' > ');
  }
  function extractSelectors(el, { structuralOnly = false } = {}) {
    const candidates = [];
    const add = sel => { if (typeof sel === 'string' && sel && sel.length <= 300 && !candidates.includes(sel)) candidates.push(sel); };
    if (structuralOnly) {
      const pure = buildPureStructuralPath(el);
      if (pure && isUnique(pure)) add(pure);
      return candidates;
    }
    const tag = el.tagName.toLowerCase();
    for (const attr of ['data-testid', 'data-test', 'data-cy']) {
      const val = el.getAttribute(attr);
      if (val && isSafeSelectorValue(val, 60)) {
        const sel = '[' + attr + '="' + attrEscape(val) + '"]';
        if (isUnique(sel)) add(sel);
      }
    }
    if (el.id && !DYNAMIC_ID_RE.test(el.id) && isSafeSelectorValue(el.id, 60)) {
      const idSel = '#' + cssEscape(el.id);
      if (isUnique(idSel)) add(idSel);
    }
    const ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel && isSafeSelectorValue(ariaLabel, 60)) {
      const role = el.getAttribute('role');
      const safeRole = role && /^[a-z][a-z0-9-]{0,30}$/i.test(role) ? role : '';
      const roleSel = safeRole ? '[role="' + attrEscape(safeRole) + '"][aria-label="' + attrEscape(ariaLabel) + '"]' : tag + '[aria-label="' + attrEscape(ariaLabel) + '"]';
      const bareAria = '[aria-label="' + attrEscape(ariaLabel) + '"]';
      if (isUnique(roleSel)) add(roleSel);
      else if (isUnique(bareAria)) add(bareAria);
    }
    const nameAttr = el.getAttribute('name');
    if (nameAttr && isSafeSelectorValue(nameAttr, 60) && (tag === 'input' || tag === 'select' || tag === 'textarea' || tag === 'button')) {
      const nameSel = tag + '[name="' + attrEscape(nameAttr) + '"]';
      if (isUnique(nameSel)) add(nameSel);
    }
    const rel = buildRelativePath(el);
    if (rel && isUnique(rel)) add(rel);
    const pure = buildPureStructuralPath(el);
    if (pure && isUnique(pure)) add(pure);
    if (!candidates.length && pure) add(pure);
    return candidates.slice(0, 4);
  }
  function scrubShortHint(raw) {
    const cleaned = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!cleaned) return undefined;
    if (!isSafeSelectorValue(cleaned, 60)) return undefined;
    return cleaned.slice(0, 60);
  }
  function findLabelText(el) {
    if (!el) return '';
    const aria = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || '';
    if (aria) return String(aria).slice(0, 80);
    if (el.id) {
      try { const lbl = document.querySelector('label[for="' + attrEscape(el.id) + '"]'); if (lbl) return String(lbl.textContent || '').trim().slice(0, 80); } catch {}
    }
    const wrapping = el.closest && el.closest('label');
    return wrapping ? String(wrapping.textContent || '').trim().slice(0, 80) : '';
  }
  function isCaptchaElement(el) {
    let cur = el;
    for (let d = 0; cur && cur.nodeType === 1 && d < 4; d++, cur = cur.parentElement) {
      const desc = [cur.id, typeof cur.className === 'string' ? cur.className : '', cur.getAttribute('name'), cur.getAttribute('aria-label'), cur.getAttribute('title'), cur.getAttribute('data-sitekey'), cur.getAttribute('src')].filter(Boolean).join(' ');
      if (CAPTCHA_RE.test(desc)) return true;
      if (cur.querySelector && cur.querySelector('iframe[src*="recaptcha" i], iframe[src*="hcaptcha" i], iframe[src*="turnstile" i], [data-sitekey]')) return true;
    }
    return false;
  }
  function isEditableInput(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName.toLowerCase();
    if (tag === 'textarea' || tag === 'select' || el.isContentEditable) return true;
    if (tag !== 'input') return false;
    const type = String(el.getAttribute('type') || 'text').toLowerCase();
    return !['button', 'submit', 'reset', 'checkbox', 'radio', 'image'].includes(type);
  }
  function isSensitive(el) {
    const type = String(el.getAttribute('type') || '').toLowerCase();
    if (type === 'password' || type === 'hidden') return true;
    const acTokens = String(el.getAttribute('autocomplete') || '').toLowerCase().trim().split(/\s+/).filter(Boolean);
    if (acTokens.some(tok => tok === 'current-password' || tok === 'new-password' || tok === 'one-time-code' || tok.startsWith('cc-'))) return true;
    const hints = [el.getAttribute('name'), el.id, el.getAttribute('aria-label'), el.getAttribute('placeholder'), findLabelText(el)].filter(Boolean).join(' ');
    return SENSITIVE_RE.test(hints);
  }
  function emit(payload) {
    if (!globalThis.__wcuRecorderActive) return;
    if (typeof location !== 'undefined' && expectedOrigin && location.origin !== expectedOrigin) return;
    if (typeof globalThis.__wcuRecordEvent !== 'function') return;
    try { globalThis.__wcuRecordEvent(JSON.stringify({ ...payload, token: recordToken })); } catch {}
  }
  const onClick = e => {
    if (!e || e.isTrusted !== true) return;
    const raw = e.target;
    if (!raw || raw.nodeType !== 1) return;
    const el = raw.closest('button, a, input, select, textarea, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="checkbox"], [role="radio"]') || raw;
    if (isCaptchaElement(el)) {
      const pureSel = extractSelectors(el, { structuralOnly: true });
      emit({ kind: 'captcha_barrier', ...(pureSel[0] ? { selector: pureSel[0] } : {}) });
      return;
    }
    if (isEditableInput(el)) return;
    const sensitive = isSensitive(el);
    const selectors = extractSelectors(el, { structuralOnly: sensitive });
    if (!selectors.length) return;
    const tag = el.tagName.toLowerCase();
    const inputType = tag === 'input' ? String(el.getAttribute('type') || 'text').toLowerCase() : String(el.getAttribute('type') || '');
    const role = String(el.getAttribute('role') || '').toLowerCase() || undefined;
    const textHint = sensitive ? undefined : scrubShortHint(el.innerText || el.textContent || '');
    emit({
      kind: 'click', tag, inputType, role, sensitive, selector: selectors[0], fallbackSelectors: selectors.slice(1),
      ariaLabel: sensitive ? undefined : scrubShortHint(el.getAttribute('aria-label')),
      name: sensitive ? undefined : scrubShortHint(el.getAttribute('name')),
      id: !sensitive && el.id && !DYNAMIC_ID_RE.test(el.id) && isSafeSelectorValue(el.id, 60) ? el.id : undefined, textHint,
      isSubmit: Boolean(el.closest('form') && ((tag === 'button' && (inputType === '' || inputType === 'submit')) || (tag === 'input' && inputType === 'submit')))
    });
  };
  const onInputOrChange = e => {
    if (!e || e.isTrusted !== true) return;
    const el = e.target;
    if (!isEditableInput(el)) return;
    if (isCaptchaElement(el)) {
      const pureSel = extractSelectors(el, { structuralOnly: true });
      emit({ kind: 'captcha_barrier', ...(pureSel[0] ? { selector: pureSel[0] } : {}) });
      return;
    }
    const sensitive = isSensitive(el);
    const selectors = extractSelectors(el, { structuralOnly: sensitive });
    const tag = el.tagName.toLowerCase();
    const inputType = tag === 'input' ? String(el.getAttribute('type') || 'text').toLowerCase() : tag;
    if (sensitive) {
      emit({
        kind: 'set_value', tag, inputType, sensitive: true,
        ...(selectors[0] ? { selector: selectors[0] } : {}),
        ...(selectors.length > 1 ? { fallbackSelectors: selectors.slice(1) } : {})
      });
      return;
    }
    if (!selectors.length) return;
    emit({
      kind: 'set_value', tag, inputType,
      autocomplete: el.getAttribute('autocomplete') || undefined,
      ariaLabel: scrubShortHint(el.getAttribute('aria-label')),
      placeholder: scrubShortHint(el.getAttribute('placeholder')),
      name: scrubShortHint(el.getAttribute('name')),
      id: el.id && !DYNAMIC_ID_RE.test(el.id) && isSafeSelectorValue(el.id, 60) ? el.id : undefined,
      labelHint: scrubShortHint(findLabelText(el)),
      sensitive: false, selector: selectors[0], fallbackSelectors: selectors.slice(1)
    });
  };
  const onSubmit = e => {
    if (!e || e.isTrusted !== true) return;
    const form = e.target;
    if (!form || form.nodeType !== 1) return;
    const selectors = extractSelectors(form, { structuralOnly: isSensitive(form) });
    emit({ kind: 'submit', selector: selectors[0] || 'form' });
  };
  let imeComposing = false;
  let lastCompositionEndAt = 0;
  const onCompositionStart = e => {
    if (!e || e.isTrusted !== true) return;
    imeComposing = true;
  };
  const onCompositionEnd = e => {
    if (!e || e.isTrusted !== true) return;
    imeComposing = false;
    lastCompositionEndAt = Date.now();
  };
  const onKeyDown = e => {
    if (!e || e.isTrusted !== true) return;
    if (imeComposing || e.isComposing === true || e.keyCode === 229 || e.key === 'Process') return;
    if (e.key === 'Enter') {
      if (lastCompositionEndAt && (Date.now() - lastCompositionEndAt) <= 40) return;
      const el = e.target;
      const isEl = Boolean(el && el.nodeType === 1);
      const sensitive = isEl ? isSensitive(el) : true;
      const selectors = isEl && !isCaptchaElement(el) ? extractSelectors(el, { structuralOnly: sensitive }) : [];
      emit({
        kind: 'keypress',
        key: 'Enter',
        sensitive,
        ...(selectors[0] ? { selector: selectors[0] } : {}),
        ...(selectors.length > 1 ? { fallbackSelectors: selectors.slice(1) } : {}),
        isSubmit: Boolean(el && el.closest && el.closest('form'))
      });
    }
  };
  document.addEventListener('click', onClick, { capture: true, passive: true });
  document.addEventListener('input', onInputOrChange, { capture: true, passive: true });
  document.addEventListener('change', onInputOrChange, { capture: true, passive: true });
  document.addEventListener('submit', onSubmit, { capture: true, passive: true });
  document.addEventListener('compositionstart', onCompositionStart, { capture: true, passive: true });
  document.addEventListener('compositionend', onCompositionEnd, { capture: true, passive: true });
  document.addEventListener('keydown', onKeyDown, { capture: true, passive: true });
  globalThis.__wcuRecorderCleanup = () => {
    globalThis.__wcuRecorderActive = false;
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('input', onInputOrChange, true);
    document.removeEventListener('change', onInputOrChange, true);
    document.removeEventListener('submit', onSubmit, true);
    document.removeEventListener('compositionstart', onCompositionStart, true);
    document.removeEventListener('compositionend', onCompositionEnd, true);
    document.removeEventListener('keydown', onKeyDown, true);
    delete globalThis.__wcuRecorderInstalled;
    delete globalThis.__wcuRecorderToken;
    delete globalThis.__wcuRecorderCleanup;
  };
}

function buildExtensionRecorderScript(expectedOrigin, recordToken) {
  return `(${installExtensionWorkflowRecorder.toString()})(${JSON.stringify(String(expectedOrigin ?? ''))}, ${JSON.stringify(String(recordToken ?? ''))});`;
}

globalThis.dshPageOperations = Object.freeze({
  QUIET_SCRIPT, QUIET_SCRIPT_V2, QUIET_SCRIPT_L1, EDIT_KIND, DISABLED, OPTION_PICK, LABEL_CONTROL, SELECT_ALL, SELECT_OPTION,
  SELECT_COMBOBOX_OPTION, SELECT_DATE_PICKER_CELL, ACCEPTS, SET_VALUE, READ_VALUE, ON_TARGET, ELEMENT_FACTS, DEEP_FOCUS, FOCUSED_FIELD, FOCUSED_VALUE,
  FOCUSED_SNAPSHOT, FOCUSED_FRAME, SCROLL_POSITION, INDICATOR_SCRIPT, VERIFY_FOCUS_TARGET, EXTRACT_ARTICLE, WEB_MCP_PROBE,
  SCAN_CHECKED_CHECKBOXES, PRE_ACTION_PROBE, READ_SETTLED_STATE, PREPARE_EDITABLE_SELECTION, CHECK_SELECTION_FENCE, BLUR_ELEMENT, PASTE_PLAIN_TEXT, PASTE_HTML,
  STRUCTURED_EXCERPT, INSPECT_FORM_VALIDATION, INSPECT_BLOCKING_OVERLAY, PROBE_AUTOFILL_MASK,
  SCROLL_ELEMENT_TO_SAFE_CENTER, SCROLL_CONTAINER_METRICS, IS_CLIPPED_BY_SCROLL_ANCESTOR, OUTLINE_PAGE_META,
  readSafeValue, sanitizePasteHtml, selectOption, expressions, functions, containsText,
  workflowResolveCount, workflowResolveNode, workflowInspectInput, workflowInspectClick, workflowSetValue, workflowResolveFocused, workflowInspectFocused, buildExtensionRecorderScript
});
}
