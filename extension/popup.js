// The toolbar popup: quick companion side panel launcher, high-priority
// takeover/borrow/lock banners, policy badge, connection hint, and master switch.
const text = (key, ...args) => chrome.i18n.getMessage(key, args) || key;
const $ = id => document.getElementById(id);

(function loadPopupStylesheet() {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return;
  const head = document.head || document.querySelector?.('head');
  if (!head) return;
  if (head.querySelector?.('link[href="popup.css"]')) return;
  const link = document.createElement('link');
  link.setAttribute?.('rel', 'stylesheet');
  link.setAttribute?.('href', 'popup.css');
  if (typeof head.append === 'function') head.append(link);
  else if (typeof head.appendChild === 'function') head.appendChild(link);
})();

function ensureVisibleErrorEl() {
  const errEl = $('library-error');
  const controls = $('library-controls');
  const openBtn = $('open-companion');
  if (!errEl || !controls || errEl.parentNode !== controls) return errEl;
  if (openBtn && typeof openBtn.after === 'function') {
    openBtn.after(errEl);
  } else if (openBtn?.parentNode) {
    if (Array.isArray(controls.children)) {
      const idx = controls.children.indexOf(errEl);
      if (idx >= 0) controls.children.splice(idx, 1);
    }
    if (typeof openBtn.parentNode.insertBefore === 'function') {
      openBtn.parentNode.insertBefore(errEl, openBtn.nextSibling ?? null);
    } else if (typeof openBtn.parentNode.append === 'function') {
      openBtn.parentNode.append(errEl);
    }
  }
  return errEl;
}
ensureVisibleErrorEl();
// Edge can install extensions from either store. Only its own store ID needs 0.6.7.
if (chrome.runtime.id === 'jjoeekfcdjepbhjbkfaepdjoaihdnkga') {
  document.querySelector('[data-text="popup_companion_link"]').dataset.text = 'popup_companion_link_edge_store';
}
for (const node of document.querySelectorAll('[data-text]')) node.textContent = text(node.dataset.text);
document.documentElement.lang = chrome.i18n.getUILanguage();
const BRAND_PREFIX = 'Computer Use Win';
function renderExtensionName(el, fullName) {
  if (!el) return;
  const raw = String(fullName || '').trim();
  const hasBrandPrefix = raw.startsWith(BRAND_PREFIX)
    && raw.length > BRAND_PREFIX.length
    && /\s/.test(raw[BRAND_PREFIX.length]);
  const suffix = hasBrandPrefix ? raw.slice(BRAND_PREFIX.length).trim() : '';
  if (suffix) {
    const brandSpan = document.createElement('span');
    brandSpan.textContent = BRAND_PREFIX;
    const suffixSpan = document.createElement('span');
    suffixSpan.textContent = suffix;
    el.replaceChildren(brandSpan, ' ', suffixSpan);
  } else {
    el.replaceChildren(raw);
  }
}
renderExtensionName($('extension-name'), text('name'));
const stopBtnInit = $('stop');
const stopTitleInit = chrome.i18n.getMessage?.('cmd_op_stop_title');
if (stopBtnInit && stopTitleInit) stopBtnInit.setAttribute?.('title', stopTitleInit);

const DOTS = { recording: '--rec', working: '--work', connected: '--ok', waiting: '--wait', off: '--warn', paused: '--wait' };
const POLICY_KEYS = { strict: 'popup_policy_strict', balanced: 'popup_policy_balanced', trusted_sites: 'popup_policy_trusted_sites' };
const CLASS_B_REASON_RE = /HIGH_RISK_(?:FORM_SUBMIT|DESTRUCTIVE_ACTION|EXTERNAL_SEND|CROSS_ORIGIN_EXPORT|DIRTY_FORM_LEAVE|EXECUTABLE_HANDOFF|UNKNOWN_JS_ACTION)|class_b|confirm/i;
const POPUP_REASON_COPY = {
  zh: {
    HIGH_RISK_CREDENTIAL_FIELD: '涉及密码、验证码或支付凭证，请亲自操作。',
    HIGH_RISK_CAPTCHA: '遇到人机验证，请在页面中手动完成。',
    HIGH_RISK_FILE_UPLOAD: '涉及本地文件上传，请亲自选择文件。',
    HIGH_RISK_NATIVE_DIALOG: '遇到浏览器原生弹窗，请亲自核对处理。',
    HIGH_RISK_BEFOREUNLOAD_DIALOG: '离开页面可能丢失未保存内容，请亲自确认。',
    HIGH_RISK_FINANCIAL_OR_ACCOUNT: '涉及支付、转账或账号注销等高危操作，请亲自完成。',
    HIGH_RISK_FORM_SUBMIT: '即将提交表单，请在侧边栏核对后确认。',
    HIGH_RISK_DESTRUCTIVE_ACTION: '即将执行删除或覆盖操作，请确认不可逆影响。',
    HIGH_RISK_EXTERNAL_SEND: '即将对外发送或发布，请核对内容后确认。',
    HIGH_RISK_CROSS_ORIGIN_EXPORT: '涉及跨站导出或跳转，请确认目标站点安全。',
    HIGH_RISK_DIRTY_FORM_LEAVE: '页面有未保存表单内容，请确认是否离开。',
    HIGH_RISK_EXECUTABLE_HANDOFF: '涉及可执行文件下载交接，请核对风险。',
    HIGH_RISK_UNKNOWN_JS_ACTION: '触发敏感脚本动作，请核对页面后确认。',
  },
  en: {
    HIGH_RISK_CREDENTIAL_FIELD: 'Password, OTP, or payment field — complete it manually.',
    HIGH_RISK_CAPTCHA: 'CAPTCHA verification — complete it directly in the page.',
    HIGH_RISK_FILE_UPLOAD: 'Local file upload — choose and confirm files yourself.',
    HIGH_RISK_NATIVE_DIALOG: 'Browser alert/confirm/prompt dialog — handle it directly.',
    HIGH_RISK_BEFOREUNLOAD_DIALOG: 'Unsaved-changes leave confirmation — verify before leaving.',
    HIGH_RISK_FINANCIAL_OR_ACCOUNT: 'Payment, transfer, or account change — mandatory manual control.',
    HIGH_RISK_FORM_SUBMIT: 'Form submission — review in the Companion panel before confirming.',
    HIGH_RISK_DESTRUCTIVE_ACTION: 'Destructive delete/overwrite action — verify before confirming.',
    HIGH_RISK_EXTERNAL_SEND: 'External send or publish action — confirm before sending.',
    HIGH_RISK_CROSS_ORIGIN_EXPORT: 'Cross-origin export or redirect — review destination carefully.',
    HIGH_RISK_DIRTY_FORM_LEAVE: 'Leaving a page with unsaved form changes.',
    HIGH_RISK_EXECUTABLE_HANDOFF: 'Executable file download handoff — review security risk.',
    HIGH_RISK_UNKNOWN_JS_ACTION: 'Sensitive scripted action — review context before confirming.',
  },
};

function formatHandoffReason(reason) {
  const raw = String(reason || '').trim();
  if (!raw) return '';
  const isZh = String(chrome.i18n.getUILanguage?.() || '').toLowerCase().startsWith('zh');
  const map = isZh ? POPUP_REASON_COPY.zh : POPUP_REASON_COPY.en;
  if (map[raw]) return map[raw];
  const upper = raw.toUpperCase();
  if (map[upper]) return map[upper];
  if (upper.startsWith('HIGH_RISK_')) {
    return isZh ? '涉及高风险操作，请打开侧边栏核对确认。' : 'High-risk action — review in the Companion panel.';
  }
  return raw;
}

let currentWindowId = null;
let tabAccessRequest = 0;
let pendingRequestId = null;
let displayedSiteGrantOrigin = null;
let recordAccessRequest = 0;
let pendingRecordRequestId = null;
let latestHandoff = null;
let latestConnectedHosts = [];
let reconnecting = false;
let reconnectFeedbackPending = false;
let reconnectBtnBound = false;

function isZhUi() {
  return String(chrome.i18n.getUILanguage?.() || '').toLowerCase().startsWith('zh');
}

function sanitizeDiagToken(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 64);
}

function reconnectLabel(busy = false) {
  const key = busy ? 'popup_reconnecting' : 'popup_reconnect_now';
  const localized = chrome.i18n.getMessage?.(key);
  if (localized) return localized;
  if (isZhUi()) return busy ? '重连中…' : '立即重连';
  return busy ? 'Reconnecting...' : 'Reconnect now';
}

function reconnectHintCopy(phase, detail = '') {
  if (phase === 'busy') {
    return isZhUi() ? '正在尝试重新连接 DSH…' : 'Reconnecting to DSH...';
  }
  if (phase === 'triggered') {
    return isZhUi() ? '已触发立即重连，正在等待 DSH 响应…' : 'Reconnect triggered — waiting for DSH...';
  }
  if (phase === 'failed_reason' && detail) {
    return isZhUi()
      ? `重连失败（${detail}）：请确认 DSH Desktop 正在运行后重试。`
      : `Reconnect failed (${detail}). Make sure DSH Desktop is running and try again.`;
  }
  return isZhUi() ? '未能触发重连，请确认 DSH Desktop 正在运行后重试。' : 'Could not trigger reconnect. Make sure DSH Desktop is running and try again.';
}

function applyHint(message, diagReason = '') {
  const hintEl = $('hint');
  if (!hintEl) return;
  hintEl.textContent = message || '';
  if (diagReason) hintEl.setAttribute?.('data-diag-reason', diagReason);
  else hintEl.removeAttribute?.('data-diag-reason');
}

function ensureReconnectButton() {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return null;
  let btn = $('reconnect-now');
  if (!btn) {
    btn = document.createElement('button');
    btn.id = 'reconnect-now';
    btn.type = 'button';
    btn.hidden = true;
    btn.textContent = reconnectLabel(false);
    btn.setAttribute?.('data-reconnect-now', 'true');
    const statusBar = document.querySelector?.('.status') || $('stop')?.parentNode || $('state')?.parentNode || null;
    if (statusBar) {
      if (typeof statusBar.append === 'function') statusBar.append(btn);
      else if (typeof statusBar.appendChild === 'function') statusBar.appendChild(btn);
    } else {
      const hint = $('hint');
      if (hint && typeof hint.after === 'function') hint.after(btn);
      else if (hint?.parentNode && typeof hint.parentNode.append === 'function') hint.parentNode.append(btn);
    }
  }
  btn.setAttribute?.('aria-describedby', 'state hint');
  if (reconnectBtnBound) return btn;
  reconnectBtnBound = true;
  btn.addEventListener('click', async event => {
    if (event && event.isTrusted === false) return;
    if (reconnecting) return;
    reconnecting = true;
    reconnectFeedbackPending = true;
    btn.disabled = true;
    btn.setAttribute?.('aria-busy', 'true');
    btn.textContent = reconnectLabel(true);
    applyHint(reconnectHintCopy('busy'));
    try {
      const res = await chrome.runtime.sendMessage({ type: 'reconnect-now' });
      if (res && typeof res.state === 'string') {
        const diag = (res.state === 'off' || res.state === 'waiting') ? resolveStructuredDiag(res) : null;
        reconnectFeedbackPending = false;
        reconnecting = false;
        show(res);
        if (diag) {
          applyHint(diag.message, diag.reason);
        } else if (res.state === 'waiting') {
          applyHint(reconnectHintCopy('triggered'));
        } else if (res.state === 'off') {
          applyHint(readableDiagHint(res) || reconnectHintCopy('failed'));
        }
      } else if (res && res.ok === false) {
        const diag = resolveStructuredDiag(res);
        reconnectFeedbackPending = false;
        reconnecting = false;
        if (diag) {
          applyHint(diag.message, diag.reason);
        } else {
          const errReason = sanitizeDiagToken(res.error ?? '');
          applyHint(errReason ? reconnectHintCopy('failed_reason', errReason) : reconnectHintCopy('failed'), errReason);
        }
      } else {
        reconnectFeedbackPending = false;
        reconnecting = false;
        await refreshStatus();
      }
    } catch (err) {
      reconnectFeedbackPending = false;
      reconnecting = false;
      const errReason = sanitizeDiagToken(err?.code ?? err?.message ?? '');
      applyHint(errReason ? reconnectHintCopy('failed_reason', errReason) : reconnectHintCopy('failed'), errReason);
    } finally {
      reconnecting = false;
      reconnectFeedbackPending = false;
      btn.disabled = false;
      btn.removeAttribute?.('aria-busy');
      btn.textContent = reconnectLabel(false);
    }
  });
  return btn;
}

ensureReconnectButton();

// Must be called synchronously inside a user click gesture (no preceding await).
function openCompanionPanelSync() {
  const errEl = ensureVisibleErrorEl();
  if (!Number.isInteger(currentWindowId) || typeof chrome.sidePanel?.open !== 'function') {
    if (errEl) errEl.hidden = false;
    return;
  }
  chrome.sidePanel.open({ windowId: currentWindowId }).then(
    () => window.close(),
    () => { if (errEl) errEl.hidden = false; }
  );
}

const BENIGN_DIAG_REASONS = new Set(['', 'connected', 'waiting_for_dsh']);

function resolveStructuredDiag(status) {
  const diag = status?.hostDiag && typeof status.hostDiag === 'object' ? status.hostDiag : null;
  const rawReason = sanitizeDiagToken(diag?.reason ?? '');
  const errorCode = sanitizeDiagToken(diag?.errorCode ?? '');
  const errorText = String(status?.error ?? '');

  if (diag) {
    if (rawReason === 'EXTENSION_PIPE_HELD_BY_OTHER_SESSION') {
      return { reason: rawReason, message: text('popup_diag_pipe_busy') };
    }
    if (rawReason === 'EXTENSION_BROKER_FAILOVER') {
      return { reason: rawReason, message: text('popup_diag_failover') };
    }
    if (['challenge_invalid', 'auth_denied', 'server_auth_failed', 'extension_hello_timeout', 'hello_timeout', 'hello_invalid'].includes(rawReason)) {
      return { reason: rawReason, message: text('popup_diag_auth_failed') };
    }
    if (['config_unreadable', 'secret_unreadable'].includes(rawReason)) {
      return { reason: rawReason, message: text('popup_diag_config_error') };
    }
    if (rawReason === 'native_host_missing') {
      return {
        reason: rawReason,
        message: isZhUi()
          ? '未找到本地桥接宿主（native_host_missing）：请打开 DSH 电脑操控设置并开启“浏览器扩展”。'
          : 'Native messaging host not found (native_host_missing). Open DSH Computer Use settings and turn on “Browser extension”.',
      };
    }
    if (['host_forbidden', 'wrong_manifest', 'manifest_mismatch', 'invalid_manifest'].includes(rawReason)) {
      return {
        reason: rawReason,
        message: isZhUi()
          ? `本地宿主清单不匹配或拒绝连接（${rawReason}）：请在 DSH 电脑操控设置中重新开启“浏览器扩展”以修复清单。`
          : `Native host manifest mismatch or forbidden (${rawReason}). Re-enable “Browser extension” in DSH Computer Use settings to repair the manifest.`,
      };
    }
    if (rawReason === 'access_denied' || errorCode === 'EACCES' || errorCode === 'EPERM' || diag.win32Error === 5) {
      return { reason: rawReason || 'access_denied', connectionDenied: diag.stage === 'connect', message: text('popup_diag_access_denied') };
    }
    if (['disconnected', 'port_disconnected', 'io_error'].includes(rawReason) || errorCode === 'EPIPE' || errorCode === 'ECONNRESET') {
      const tag = rawReason && errorCode ? `${rawReason}/${errorCode}` : (rawReason || errorCode || 'disconnected');
      return {
        reason: rawReason || errorCode || 'disconnected',
        message: isZhUi()
          ? `本地桥接端口已断开（${tag}）：请确认 DSH Desktop 正在运行后重试。`
          : `Native host port disconnected (${tag}). Make sure DSH Desktop is running and try again.`,
      };
    }
    if (['frame_too_large', 'queue_overflow', 'host_exception', 'invalid_extension_frame', 'stdin_error'].includes(rawReason)) {
      const tag = errorCode ? `${rawReason}/${errorCode}` : rawReason;
      return {
        reason: rawReason,
        message: isZhUi()
          ? `本地桥接宿主通信异常（${tag}）：请重启 DSH Desktop 后重试。`
          : `Native host communication error (${tag}). Restart DSH Desktop and try again.`,
      };
    }
    if (rawReason && !BENIGN_DIAG_REASONS.has(rawReason)) {
      const tag = errorCode ? `${rawReason}/${errorCode}` : rawReason;
      return {
        reason: rawReason,
        message: isZhUi()
          ? `连接失败（${tag}）：请打开侧栏查看详细诊断。`
          : `Connection failed (${tag}). Open the side panel for details.`,
      };
    }
  }
  if (/forbidden/i.test(errorText)) {
    return {
      reason: 'host_forbidden',
      message: isZhUi()
        ? '本地宿主拒绝了此扩展（host_forbidden）：请在 DSH 电脑操控设置中重新开启“浏览器扩展”。'
        : 'Native host denied access to this extension (host_forbidden). Re-enable “Browser extension” in DSH Computer Use settings.',
    };
  }
  if (/not found/i.test(errorText)) {
    return {
      reason: 'native_host_missing',
      message: text('popup_off_missing'),
    };
  }
  return null;
}

function readableDiagHint(status, structured = resolveStructuredDiag(status)) {
  if (!status || status.state === 'connected' || status.state === 'working') return '';
  if (status.state === 'paused') return text('popup_paused_hint');
  if (structured) return structured.message;
  if (status.state === 'off') return text('popup_off_hint');
  if (status.state === 'waiting') return text('popup_waiting_hint');
  return '';
}

async function refreshTabAccess({ preserveSiteError = false } = {}) {
  const request = ++tabAccessRequest;
  let access;
  if ($('allow').checked) {
    try {
      const payload = Number.isInteger(currentWindowId)
        ? { type: 'tab-access-status', windowId: currentWindowId }
        : { type: 'tab-access-status' };
      access = await chrome.runtime.sendMessage(payload);
    } catch { }
  }
  if (request !== tabAccessRequest) return;
  const pending = access?.pending === true && access.allowed !== true && access.requestId && access.origin;
  if (!pending || pendingRequestId !== access.requestId) $('tab-error').hidden = true;
  pendingRequestId = pending ? access.requestId : null;
  const requesterHost = pending && typeof access.hostSessionId === 'string' && access.hostSessionId.trim()
    ? latestConnectedHosts.find(h => h.hostSessionId === access.hostSessionId.trim()) ?? null
    : null;
  const requesterName = requesterHost && requesterHost.name
    ? requesterHost.name.trim()
    : (pending && latestConnectedHosts.length === 1 && latestConnectedHosts[0]?.name
      ? latestConnectedHosts[0].name.trim()
      : '');
  $('tab-origin').textContent = pending
    ? (requesterName ? `${requesterName} · ${access.origin}` : access.origin)
    : '';
  const allowTabBtn = $('allow-tab');
  const allowSiteAllowed = access?.allowSiteScope !== false;
  const allowSiteBtn = $('allow-site');
  if (allowTabBtn) {
    allowTabBtn.textContent = requesterName
      ? text('popup_allow_tab_host', requesterName)
      : text('popup_allow_tab');
  }
  if (allowSiteBtn) {
    allowSiteBtn.textContent = requesterName
      ? text('popup_allow_site_host', requesterName)
      : text('popup_allow_site');
  }
  const tabSiteNote = $('tab-site-note');
  if (allowSiteBtn) allowSiteBtn.hidden = !allowSiteAllowed;
  if (tabSiteNote) tabSiteNote.hidden = !allowSiteAllowed;
  $('tab-access').hidden = !pending;
  const siteGrantEl = $('site-grant');
  const siteGrantLabel = $('site-grant-label');
  const siteGrantError = $('site-grant-error');
  const revokeSiteBtn = $('revoke-site');
  if (siteGrantEl) {
    const activeSiteGrant = access?.originGranted === true && typeof access.origin === 'string' && access.origin;
    if (!preserveSiteError && (!activeSiteGrant || displayedSiteGrantOrigin !== access.origin)) {
      if (siteGrantError) siteGrantError.hidden = true;
    }
    displayedSiteGrantOrigin = activeSiteGrant ? access.origin : null;
    const count = activeSiteGrant && Number.isInteger(access.originGrantSessions) && access.originGrantSessions > 1
      ? access.originGrantSessions
      : 1;
    if (siteGrantLabel) {
      if (activeSiteGrant) {
        siteGrantLabel.textContent = count > 1
          ? text('popup_site_granted_multi', access.origin, String(count))
          : text('popup_site_granted', access.origin);
      } else {
        siteGrantLabel.textContent = '';
      }
    }
    if (revokeSiteBtn) {
      const revokeLabel = activeSiteGrant && count > 1
        ? text('popup_revoke_site_multi')
        : text('popup_revoke_site');
      revokeSiteBtn.textContent = revokeLabel;
      if (activeSiteGrant) revokeSiteBtn.setAttribute?.('title', revokeLabel);
      else revokeSiteBtn.removeAttribute?.('title');
    }
    siteGrantEl.hidden = !activeSiteGrant;
  }
}

async function refreshRecordAccess() {
  const request = ++recordAccessRequest;
  let access;
  try {
    const payload = Number.isInteger(currentWindowId)
      ? { type: 'record-access-status', windowId: currentWindowId }
      : { type: 'record-access-status' };
    access = await chrome.runtime.sendMessage(payload);
  } catch { }
  if (request !== recordAccessRequest) return;
  const pending = access?.pending === true && access.allowed !== true && access.requestId && access.origin;
  if (!pending || pendingRecordRequestId !== access.requestId) $('record-error').hidden = true;
  pendingRecordRequestId = pending ? access.requestId : null;
  $('record-origin').textContent = pending ? access.origin : '';
  $('record-access').hidden = !pending;
}

function showCompanionExtras(status) {
  // Policy tier badge
  const mode = status?.policy?.mode;
  const badge = $('policy-badge');
  if (mode && POLICY_KEYS[mode]) {
    badge.textContent = text(POLICY_KEYS[mode]);
    badge.hidden = false;
  } else {
    badge.hidden = true;
  }

  // Persistent canceled_by_user lock banner
  const locked = status?.userCanceledLock === true;
  $('cancel-lock-banner').hidden = !locked;

  // Pending human handoff / privacy curtain banner
  const handoff = status?.handoff ?? null;
  latestHandoff = handoff;
  const handoffActive = Boolean(handoff && (handoff.active || handoff.privacyCurtain));
  $('handoff-banner').hidden = !handoffActive;
  if (handoffActive) {
    const isClassB = !handoff.privacyCurtain && (CLASS_B_REASON_RE.test(handoff.reason || '') || handoff.state === 'awaiting_confirmation');
    $('handoff-title').textContent = text(isClassB ? 'popup_handoff_confirm_title' : 'popup_handoff_title');
    $('handoff-curtain').hidden = !handoff.privacyCurtain;
    const summaryText = handoff.summary || formatHandoffReason(handoff.reason) || '';
    $('handoff-summary').textContent = summaryText;
    $('handoff-summary').hidden = !summaryText;
    $('handoff-focus').hidden = !Number.isInteger(handoff.tabId);
  }

  // Pending task borrow banner
  const pendingBorrows = Array.isArray(status?.pendingBorrows) ? status.pendingBorrows : [];
  const pendingTabCount = pendingBorrows.reduce((sum, req) => sum + (Array.isArray(req.items) ? req.items.length : 0), 0);
  $('borrow-banner').hidden = pendingTabCount <= 0;
  if (pendingTabCount > 0) {
    $('borrow-summary').textContent = text('popup_borrow_count', String(pendingTabCount));
  }
}

function getConnectedHosts(status) {
  if (!Array.isArray(status?.connectedHosts)) return [];
  return status.connectedHosts.filter(h => h && typeof h === 'object' && typeof h.name === 'string' && h.name.trim());
}

function getUniqueHostNames(hosts) {
  const seen = new Set();
  const names = [];
  for (const h of hosts) {
    const clean = h.name.trim();
    const key = clean.toLowerCase();
    if (!clean || seen.has(key)) continue;
    seen.add(key);
    names.push(clean);
  }
  return names;
}

function resolveWorkingHostName(status, hosts) {
  if (!hosts.length) return '';
  const activeSid = typeof status?.sessionIdentity?.hostSessionId === 'string'
    ? status.sessionIdentity.hostSessionId.trim()
    : '';
  if (activeSid) {
    const matched = hosts.find(h => h.hostSessionId === activeSid);
    if (matched?.name) return matched.name.trim();
  }
  const names = getUniqueHostNames(hosts);
  return names.length === 1 ? names[0] : '';
}

function renderConnectedHosts(status) {
  const box = $('connected-hosts');
  if (!box) return;
  const isActive = status?.state === 'connected' || status?.state === 'working';
  const hosts = isActive ? getConnectedHosts(status) : [];
  const overflow = isActive && Number.isInteger(status?.connectedHostsOverflow) && status.connectedHostsOverflow > 0
    ? status.connectedHostsOverflow
    : 0;
  if (!hosts.length) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  const showRole = hosts.length > 1 || overflow > 0;
  const primaryRole = text('popup_host_role_primary');
  const secondaryRole = text('popup_host_role_secondary');
  const customTag = text('popup_host_custom_tag');
  const nodes = hosts.map(h => {
    const chip = document.createElement('span');
    chip.className = 'host-chip';
    chip.textContent = h.name.trim();
    const metaParts = [];
    if (h.custom === true) metaParts.push(customTag);
    if (showRole) metaParts.push(h.role === 'secondary' ? secondaryRole : primaryRole);
    if (metaParts.length) {
      const roleSpan = document.createElement('span');
      roleSpan.className = 'host-chip-role';
      roleSpan.textContent = `· ${metaParts.join(' / ')}`;
      chip.append(' ', roleSpan);
    }
    return chip;
  });
  if (overflow > 0) {
    const more = document.createElement('span');
    more.className = 'host-chip';
    more.textContent = `+${overflow}`;
    nodes.push(more);
  }
  box.replaceChildren(...nodes);
  box.hidden = false;
}

function show(status) {
  if (!status || typeof status.state !== 'string') return;
  $('version').textContent = 'v' + status.version;
  const rec = status.recording ?? null;
  const working = status.state === 'working';
  const disconnected = status.state === 'off' || status.state === 'waiting';
  const diag = !rec && disconnected ? resolveStructuredDiag(status) : null;
  const canConnect = !rec && disconnected && status.allowed !== false && !status.userCanceledLock;
  const denied = canConnect && diag?.connectionDenied;
  const effectiveState = rec ? 'recording' : denied ? 'off' : status.state;
  const tabCount = Array.isArray(status.tabs) ? status.tabs.length : 0;
  const hosts = getConnectedHosts(status);
  latestConnectedHosts = hosts;
  const hostNames = getUniqueHostNames(hosts);
  const allowLabel = document.querySelector?.('label[for="allow"]');
  if (allowLabel) {
    if (hostNames.length === 1 && hosts[0]?.id !== 'dsh') {
      allowLabel.textContent = text('popup_allow_host', hostNames[0]);
    } else if (hostNames.length > 1) {
      allowLabel.textContent = text('popup_allow_multi');
    } else {
      allowLabel.textContent = text('popup_allow');
    }
  }
  const overflow = Number.isInteger(status?.connectedHostsOverflow) && status.connectedHostsOverflow > 0
    ? status.connectedHostsOverflow
    : 0;
  const sep = isZhUi() ? '、' : ', ';
  let stateText;
  if (rec) {
    stateText = text('popup_recording');
  } else if (working) {
    const activeHost = resolveWorkingHostName(status, hosts);
    if (activeHost) {
      stateText = text('popup_working_host', activeHost, String(tabCount));
    } else if (hosts.length && !hosts.some(h => h.id === 'dsh')) {
      stateText = text('popup_working_client', String(tabCount));
    } else {
      stateText = text('popup_working', String(tabCount));
    }
  } else if (status.state === 'connected' && hostNames.length) {
    const hostSummary = overflow > 0
      ? `${hostNames.join(sep)} (+${overflow})`
      : hostNames.join(sep);
    stateText = text('state_connected_host', hostSummary);
  } else {
    stateText = denied ? (isZhUi() ? '连接被拒绝' : 'Connection denied') : text('state_' + status.state);
  }
  $('state').textContent = stateText;
  $('state').style.setProperty('--dot', `var(${DOTS[effectiveState] ?? '--wait'})`);
  renderConnectedHosts(status);
  $('stop-record').hidden = !rec;
  $('stop').hidden = !working || Boolean(rec);
  const reconnectBtn = ensureReconnectButton();
  if (reconnectBtn) {
    reconnectBtn.hidden = !canConnect || Boolean(denied);
    if (!reconnecting) {
      reconnectBtn.disabled = false;
      reconnectBtn.textContent = reconnectLabel(false);
    }
  }
  if (!reconnectFeedbackPending && !reconnecting) {
    if (rec) {
      applyHint(rec.blockedCount > 0 ? text('popup_recording_blocked') : text('popup_recording_hint', rec.origin || ''));
    } else {
      applyHint(readableDiagHint(status, diag), diag?.reason || '');
    }
  }
  $('allow').checked = status.allowed;
  $('allow').disabled = false;
  showCompanionExtras(status);
  void refreshTabAccess();
  void refreshRecordAccess();
}

const ask = message => chrome.runtime.sendMessage(message).then(show, () => { });
async function refreshStatus() {
  try {
    const rich = await chrome.runtime.sendMessage({ type: 'companion-status' });
    if (rich && typeof rich.state === 'string') {
      show(rich);
      return;
    }
  } catch { }
  await ask({ type: 'status' });
}

const legacy = globalThis.dshPopupUpdate?.oldManifest(chrome.runtime.getManifest());
$('library-controls').hidden = legacy !== false;
if (legacy !== undefined && /^0\.(?:1\.[12]|2\.\d+)$/.test(String(chrome.runtime.getManifest().version || ''))) {
  dshPopupUpdate.install(chrome, window, document, async () => {
    const response = await fetch(chrome.runtime.getURL('manifest.json'), { cache: 'no-store' });
    if (!response.ok) throw new Error('Could not read the installed manifest');
    return response.json();
  });
}

const library = $('library');
const openCompanion = $('open-companion');
async function refreshLibraryRequest() {
  const state = await chrome.runtime.sendMessage({ type: 'library-pending' }).catch(() => null);
  library.textContent = text(state?.pending ? 'library_pending' : 'library_open');
}
chrome.runtime.onMessage.addListener(message => {
  if (message?.type === 'library-state-changed') void refreshLibraryRequest();
  if (['changed', 'handoff-state-changed', 'context-inbox-changed'].includes(message?.type)) void refreshStatus();
});
void refreshLibraryRequest();

// Synchronous user-gesture click handlers for chrome.sidePanel.open({ windowId })
openCompanion.addEventListener('click', openCompanionPanelSync);
$('handoff-open').addEventListener('click', openCompanionPanelSync);
$('borrow-review').addEventListener('click', openCompanionPanelSync);

$('resume-cancel').addEventListener('click', async event => {
  if (event && event.isTrusted === false) return;
  const btn = event.currentTarget;
  btn.disabled = true;
  try {
    await chrome.runtime.sendMessage({ type: 'resume-after-cancel' });
    await refreshStatus();
  } finally {
    btn.disabled = false;
  }
});

$('handoff-focus').addEventListener('click', async event => {
  if (event && event.isTrusted === false) return;
  const btn = event.currentTarget;
  btn.disabled = true;
  try {
    await chrome.runtime.sendMessage({
      type: 'handoff-action',
      op: 'focus',
      handoffId: latestHandoff?.handoffId ?? undefined,
      revision: Number.isInteger(latestHandoff?.revision) ? latestHandoff.revision : undefined,
    });
    window.close();
  } catch {
    btn.disabled = false;
  }
});

chrome.windows.getCurrent().then(current => {
  if (current.type !== 'normal' || current.incognito) {
    const errEl = ensureVisibleErrorEl();
    if (errEl) {
      const msg = chrome.i18n.getMessage?.('popup_non_normal_window');
      errEl.textContent = msg || (isZhUi()
        ? '隐身窗口或非标准浏览器窗口无法打开 DSH Companion 侧边栏，请切换至常规窗口。'
        : 'Open the side panel in a regular browser window.');
      errEl.hidden = false;
    }
    return;
  }
  currentWindowId = current.id;
  openCompanion.disabled = legacy === true;
  for (const toggle of document.querySelectorAll('[data-entry]')) {
    const name = toggle.dataset.entry;
    if (name === 'sidePanel') {
      chrome.storage.local.get('librarySidePanel').then(stored => {
        toggle.checked = stored.librarySidePanel === true;
        toggle.disabled = false;
      });
      toggle.addEventListener('change', () => {
        chrome.storage.local.set({ librarySidePanel: toggle.checked }).catch(() => { toggle.checked = !toggle.checked; });
      });
      continue;
    }
    const permission = { permissions: [name] };
    chrome.permissions.contains(permission).then(granted => {
      toggle.checked = granted;
      toggle.disabled = false;
    });
    toggle.addEventListener('change', async () => {
      toggle.disabled = true;
      try {
        if (toggle.checked) {
          await chrome.permissions.request(permission);
        } else {
          await chrome.contextMenus.remove('dsh-find-pages').catch(() => {});
          await chrome.contextMenus.remove('dsh-send-context').catch(() => {});
          await chrome.permissions.remove(permission);
        }
      } finally {
        toggle.checked = await chrome.permissions.contains(permission);
        toggle.disabled = false;
      }
    });
  }
  library.disabled = false;
  library.addEventListener('click', () => {
    dshBrowserTools.openLibrary(current.id, document.querySelector('[data-entry="sidePanel"]').checked).then(opened => {
      if (opened) window.close();
      else { const errEl = ensureVisibleErrorEl(); if (errEl) errEl.hidden = false; }
    }).catch(() => { const errEl = ensureVisibleErrorEl(); if (errEl) errEl.hidden = false; });
  });
}).catch(() => { const errEl = ensureVisibleErrorEl(); if (errEl) errEl.hidden = false; });

$('allow').addEventListener('change', event => {
  if (event && event.isTrusted === false) return;
  void ask({ type: 'allow', value: event.target.checked }).then(() => refreshStatus());
});
$('stop').addEventListener('click', event => {
  if (event && event.isTrusted === false) return;
  void ask({ type: 'stop' }).then(() => refreshStatus());
});
$('stop-record').addEventListener('click', event => {
  if (event && event.isTrusted === false) return;
  void ask({ type: 'stop-recording' }).then(() => refreshStatus());
});
async function submitTabAccessAllow(event, scope) {
  if (event && event.isTrusted === false) return;
  const requestId = pendingRequestId;
  if (!requestId) return;
  const allowTabBtn = $('allow-tab');
  const allowSiteBtn = $('allow-site');
  if (allowTabBtn) allowTabBtn.disabled = true;
  if (allowSiteBtn) allowSiteBtn.disabled = true;
  let granted = false;
  try {
    const payload = {
      type: 'tab-access-allow',
      requestId,
      ...(scope === 'origin' ? { scope: 'origin' } : {}),
      ...(Number.isInteger(currentWindowId) ? { windowId: currentWindowId } : {}),
    };
    const result = await chrome.runtime.sendMessage(payload);
    granted = result?.allowed === true;
  } catch { }
  if (granted && pendingRequestId === requestId) {
    ++tabAccessRequest;
    pendingRequestId = null;
    $('tab-access').hidden = true;
    $('tab-error').hidden = true;
  } else if (!granted && pendingRequestId === requestId) {
    $('tab-error').textContent = text('popup_tab_error');
    $('tab-error').hidden = false;
  }
  await refreshTabAccess();
  if (allowTabBtn) allowTabBtn.disabled = false;
  if (allowSiteBtn) allowSiteBtn.disabled = false;
}
$('allow-tab').addEventListener('click', event => { void submitTabAccessAllow(event, 'tab'); });
$('allow-site')?.addEventListener('click', event => { void submitTabAccessAllow(event, 'origin'); });
$('revoke-site')?.addEventListener('click', async event => {
  if (event && event.isTrusted === false) return;
  const targetOrigin = displayedSiteGrantOrigin;
  if (!targetOrigin) return;
  const btn = event.currentTarget;
  const errEl = $('site-grant-error');
  btn.disabled = true;
  let revoked = false;
  try {
    const payload = {
      type: 'tab-access-revoke-origin',
      origin: targetOrigin,
      ...(Number.isInteger(currentWindowId) ? { windowId: currentWindowId } : {}),
    };
    const result = await chrome.runtime.sendMessage(payload);
    revoked = result?.revoked === true;
  } catch { }
  if (revoked) {
    if (errEl) errEl.hidden = true;
    displayedSiteGrantOrigin = null;
    await refreshStatus();
  } else {
    if (errEl) {
      errEl.textContent = text('popup_revoke_site_error');
      errEl.hidden = false;
    }
    await refreshTabAccess({ preserveSiteError: true });
  }
  btn.disabled = false;
});
$('allow-record').addEventListener('click', async event => {
  if (event && event.isTrusted === false) return;
  const button = event.currentTarget;
  const requestId = pendingRecordRequestId;
  if (!requestId) return;
  button.disabled = true;
  let granted = false;
  try {
    const payload = Number.isInteger(currentWindowId)
      ? { type: 'record-access-allow', requestId, windowId: currentWindowId }
      : { type: 'record-access-allow', requestId };
    const result = await chrome.runtime.sendMessage(payload);
    granted = result?.allowed === true;
  } catch { }
  if (granted && pendingRecordRequestId === requestId) {
    ++recordAccessRequest;
    pendingRecordRequestId = null;
    $('record-access').hidden = true;
    $('record-error').hidden = true;
  } else if (!granted && pendingRecordRequestId === requestId) {
    $('record-error').textContent = text('popup_tab_error');
    $('record-error').hidden = false;
  }
  await refreshRecordAccess();
  button.disabled = false;
});
const openDashboard = $('open-dashboard');
if (openDashboard) {
  openDashboard.addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') }).catch(() => { });
    window.close();
  });
}
void refreshStatus();
