// Self-contained safe element value reader (zero static import of extension/page-operations.js
// so cold-starting browser helpers never pulls the 160 KB extension bundle).
// Keep this function free of outer closures so readSafeValue.toString() serializes cleanly
// into Chromium CDP and Firefox BiDi sandboxes without leaking secrets.
export function readSafeValue(element) {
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
