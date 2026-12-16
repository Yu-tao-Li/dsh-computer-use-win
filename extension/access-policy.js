// Fail-closed 3-tier access policy, exact-HTTPS trusted origins,
// Class A/B high-risk action classification with safe read-only exemptions,
// 6-factor single-use confirmation tickets, and consecutive-denial circuit breaker.
globalThis.dshAccessPolicy = (() => {
  const POLICY_STORAGE_KEY = 'dsh.local.accessPolicy';
  const SCHEMA_VERSION = 2;
  const MODES = Object.freeze(['strict', 'balanced', 'trusted_sites']);
  const DEFAULT_MODE = 'balanced';
  const DEFAULT_TRUSTED_TTL_MS = 24 * 60 * 60 * 1000;
  const MAX_TRUSTED_TTL_MS = 30 * 24 * 60 * 60 * 1000;
  const DEFAULT_TICKET_TTL_MS = 90 * 1000;
  const MAX_TICKET_TTL_MS = 5 * 60 * 1000;
  const DENIAL_CIRCUIT_THRESHOLD = 3;
  const DEFAULT_MAX_ACTIVE_TICKETS = 256;
  const DEFAULT_MAX_CONSUMED_TICKETS = 256;
  const DEFAULT_MAX_DENIAL_STATES = 256;

  const TRUSTED_CALLER_SOURCES = new Set(['trusted_ui', 'popup', 'side_panel', 'sidepanel', 'user']);
  const FORBIDDEN_TRUST_HOSTS = new Set([
    'chromewebstore.google.com',
    'chrome.google.com',
    'microsoftedge.microsoft.com',
    'addons.mozilla.org',
    'addons.opera.com',
  ]);

  const EXECUTABLE_EXTENSIONS = new Set([
    '.exe', '.bat', '.cmd', '.ps1', '.vbs', '.msi', '.scr',
    '.com', '.pif', '.hta', '.js', '.jse', '.wsf', '.reg', '.lnk', '.docm', '.xlsm',
  ]);

  const CREDENTIAL_AUTOCOMPLETE_RE =
    /(?:^|\s)(?:current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year|cc-name|webauthn)(?:\s|$)/i;
  const CREDENTIAL_LABEL_RE =
    /(?:\b(?:password|passwd|passcode|otp|2fa|mfa|totp|cvv|cvc|pin\s*code|card\s*number|credit\s*card|verification\s*code|security\s*code|secret\s*key|api\s*key)\b|密码|口令|验证码|动态码|银行卡号|信用卡号|安全码|支付密码|密钥)/i;
  const SMS_VERIFICATION_CLICK_RE =
    /(?:(?:重新)?(?:获取|发送|重发)(?:短信|手机)?(?:验证码|动态码|动态密码|校验码)|\b(?:send|get|re-?send|request)\s+(?:(?:a|an|my|new)\s+)?(?:(?:sms|text|phone|mobile)\s+)?(?:(?:verification|security|login|auth(?:entication)?|one[- ]time)\s+)?(?:code|otp|passcode)\b|\b(?:send|re-?send)\s+sms\b)/i;
  const CAPTCHA_RE =
    /(?:\b(?:captcha|recaptcha|hcaptcha|turnstile|arkose|geetest|i\s*am\s*not\s*a\s*robot|human\s*verification)\b|人机验证|滑动验证|图形验证码|安全验证|点击验证)/i;
  const CLASS_A_FINANCIAL_OR_ACCOUNT_RE =
    /(?:\b(?:pay\s*now|complete\s*purchase|place\s*order|confirm\s*payment|wire\s*transfer|transfer\s*funds|checkout\s*pay|delete\s*account|close\s*account|permanently\s*delete\s*account|deactivate\s*account)\b|立即支付|确认付款|确认转账|立即转账|提交订单并支付|注销账号|永久删除账号|永久注销|销户)/i;
  const DESTRUCTIVE_RE =
    /(?:\b(?:delete|remove|destroy|purge|erase|overwrite|replace\s*all|revoke|drop|truncate|wipe|clear\s*all)\b|删除|移除|清空|覆盖|销毁|撤销权限|重置数据)/i;
  const EXTERNAL_SEND_PUBLISH_RE =
    /(?:\b(?:send|post|publish|broadcast|tweet|reply|comment|share\s*public|authorize|grant\s*access|approve)\b|发送|发表|发布|群发|回复并发送|提交审批|同意授权|公开分享)/i;
  const EXFIL_QUERY_KEY_RE =
    /(?:^|[?&#])(?:token|cookie|auth|secret|email|data|payload|export|exfil|session|key)=/i;

  const TICKET_FACTOR_KEYS = Object.freeze([
    'taskId',
    'docEpoch',
    'targetRecord',
    'actionKind',
    'destination',
    'summaryHash',
  ]);

  function makeId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return `dsh-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  }

  function assertTrustedCaller(options = {}) {
    if (!options || typeof options !== 'object') return;
    if (options.fromMcp === true || options.external === true || options.fromCli === true) {
      const err = new Error('POLICY_WRITE_FORBIDDEN: External CLI/MCP cannot modify or escalate access policy.');
      err.code = 'POLICY_WRITE_FORBIDDEN';
      throw err;
    }
    if (options.source !== undefined && !TRUSTED_CALLER_SOURCES.has(String(options.source))) {
      const err = new Error(`POLICY_WRITE_FORBIDDEN: Caller source "${options.source}" is not allowed to modify access policy.`);
      err.code = 'POLICY_WRITE_FORBIDDEN';
      throw err;
    }
    if (options.sender && typeof options.sender === 'object') {
      if (options.sender.tab) {
        const err = new Error('POLICY_WRITE_FORBIDDEN: Page tab sender cannot modify access policy.');
        err.code = 'POLICY_WRITE_FORBIDDEN';
        throw err;
      }
    }
  }

  function normalizeTrustedOrigin(rawOrigin) {
    if (typeof rawOrigin !== 'string') {
      const err = new Error('INVALID_TRUSTED_ORIGIN: Origin must be a non-empty HTTPS origin string.');
      err.code = 'INVALID_TRUSTED_ORIGIN';
      throw err;
    }
    const trimmed = rawOrigin.trim();
    if (!trimmed || /[\s*\x00-\x1f\x7f]/.test(trimmed)) {
      const err = new Error('INVALID_TRUSTED_ORIGIN: Wildcards, whitespace, and control characters are forbidden.');
      err.code = 'INVALID_TRUSTED_ORIGIN';
      throw err;
    }
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      const err = new Error('INVALID_TRUSTED_ORIGIN: Malformed URL.');
      err.code = 'INVALID_TRUSTED_ORIGIN';
      throw err;
    }
    if (parsed.protocol !== 'https:') {
      const err = new Error('INVALID_TRUSTED_ORIGIN: Only exact HTTPS origins are allowed.');
      err.code = 'INVALID_TRUSTED_ORIGIN';
      throw err;
    }
    if (parsed.username || parsed.password) {
      const err = new Error('INVALID_TRUSTED_ORIGIN: Credentials in origin are forbidden.');
      err.code = 'INVALID_TRUSTED_ORIGIN';
      throw err;
    }
    if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
      const err = new Error('INVALID_TRUSTED_ORIGIN: Must specify an exact origin without path, query, or hash.');
      err.code = 'INVALID_TRUSTED_ORIGIN';
      throw err;
    }
    const host = parsed.hostname.toLowerCase();
    if (!host || host.includes('*') || host.endsWith('.') || FORBIDDEN_TRUST_HOSTS.has(host)) {
      const err = new Error(`INVALID_TRUSTED_ORIGIN: Host "${host}" cannot be added to trusted origins.`);
      err.code = 'INVALID_TRUSTED_ORIGIN';
      throw err;
    }
    return parsed.origin;
  }

  function tryNormalizeTrustedOrigin(rawOrigin) {
    try {
      return normalizeTrustedOrigin(rawOrigin);
    } catch {
      return null;
    }
  }

  function isLoopbackOrigin(rawOrigin) {
    if (typeof rawOrigin !== 'string' || !rawOrigin) return false;
    try {
      const u = new URL(rawOrigin);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
      const h = u.hostname.toLowerCase();
      return h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1';
    } catch {
      return false;
    }
  }

  function hasExecutableExtension(filename) {
    if (typeof filename !== 'string' || !filename) return false;
    const trimmed = filename.trim().toLowerCase();
    const dot = trimmed.lastIndexOf('.');
    if (dot < 0) return false;
    return EXECUTABLE_EXTENSIONS.has(trimmed.slice(dot));
  }

  function normalizePolicy(raw, nowMs = Date.now()) {
    const base = {
      schemaVersion: SCHEMA_VERSION,
      mode: DEFAULT_MODE,
      trustedOrigins: {},
      highRiskGuard: true,
      neverCloseUserTabs: true,
      updatedAt: nowMs,
    };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;

    const mode = MODES.includes(raw.mode) ? raw.mode : DEFAULT_MODE;
    const trustedOrigins = {};
    const addEntry = (candidateOrigin, entry) => {
      const cleanOrigin = tryNormalizeTrustedOrigin(candidateOrigin);
      if (!cleanOrigin) return;
      const expiresAt = Number.isFinite(entry?.expiresAt) ? entry.expiresAt : (nowMs + DEFAULT_TRUSTED_TTL_MS);
      if (expiresAt <= nowMs) return;
      trustedOrigins[cleanOrigin] = {
        origin: cleanOrigin,
        addedAt: Number.isFinite(entry?.addedAt) ? entry.addedAt : nowMs,
        expiresAt,
      };
    };

    if (Array.isArray(raw.trustedOrigins)) {
      for (const entry of raw.trustedOrigins) {
        if (entry && typeof entry === 'object') addEntry(entry.origin, entry);
      }
    } else if (raw.trustedOrigins && typeof raw.trustedOrigins === 'object') {
      for (const [key, entry] of Object.entries(raw.trustedOrigins)) {
        addEntry(entry?.origin ?? key, entry);
      }
    }

    return {
      schemaVersion: SCHEMA_VERSION,
      mode,
      trustedOrigins,
      highRiskGuard: true,
      neverCloseUserTabs: true,
      updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : nowMs,
    };
  }

  function classifyActionRisk(actionMeta = {}) {
    const meta = actionMeta && typeof actionMeta === 'object' ? actionMeta : {};
    const actionKind = String(meta.actionKind ?? '').toLowerCase();
    const method = String(meta.method ?? '');
    const role = String(meta.role ?? '').toLowerCase();
    const inputType = String(meta.inputType ?? meta.type ?? '').toLowerCase();
    const buttonType = String(meta.buttonType ?? '').toLowerCase();
    const autocomplete = String(meta.autocomplete ?? '').toLowerCase();
    const dialogType = String(meta.dialogType ?? '').toLowerCase();
    const interactionKind = String(meta.interactionKind ?? '').toLowerCase();
    const key = String(meta.key ?? '');
    const textPool = [
      meta.name,
      meta.label,
      meta.ariaLabel,
      meta.placeholder,
      meta.text,
      meta.title,
      meta.id,
      meta.className,
    ].filter(v => typeof v === 'string' && v).join(' ');
    const actionUrl = String(meta.formaction ?? meta.formAction ?? meta.form?.action ?? meta.destination ?? '');

    // --- Class A: Mandatory human takeover (never auto-fill, never auto-click, never auto-replay) ---
    if (
      meta.isPasswordField === true ||
      meta.isOtpField === true ||
      meta.isPaymentField === true ||
      inputType === 'password' ||
      CREDENTIAL_AUTOCOMPLETE_RE.test(autocomplete) ||
      (['set_value', 'input', 'type', 'fill', 'focus'].includes(actionKind) && CREDENTIAL_LABEL_RE.test(textPool))
    ) {
      return {
        riskClass: 'A',
        category: 'credential_input',
        forceHumanTakeover: true,
        requiresTicket: false,
        exempt: false,
        allowAutoReplay: false,
        reason: 'HIGH_RISK_CREDENTIAL_FIELD',
      };
    }

    if (
      (['click', 'keypress', 'form_submit', 'unknown_js_action', ''].includes(actionKind) ||
        role === 'button' ||
        role === 'link' ||
        buttonType === 'button' ||
        buttonType === 'submit') &&
      SMS_VERIFICATION_CLICK_RE.test(textPool)
    ) {
      return {
        riskClass: 'A',
        category: 'sms_verification_trigger',
        forceHumanTakeover: true,
        requiresTicket: false,
        exempt: false,
        allowAutoReplay: false,
        reason: 'HIGH_RISK_SMS_VERIFICATION_CODE',
      };
    }

    if (meta.isCaptcha === true || actionKind === 'captcha' || CAPTCHA_RE.test(textPool) || CAPTCHA_RE.test(String(meta.iframeSrc ?? ''))) {
      return {
        riskClass: 'A',
        category: 'captcha',
        forceHumanTakeover: true,
        requiresTicket: false,
        exempt: false,
        allowAutoReplay: false,
        reason: 'HIGH_RISK_CAPTCHA',
      };
    }

    if (
      actionKind === 'file_upload' ||
      method === 'DOM.setFileInputFiles' ||
      method === 'Page.fileChooserOpened' ||
      inputType === 'file'
    ) {
      return {
        riskClass: 'A',
        category: 'file_upload',
        forceHumanTakeover: true,
        requiresTicket: false,
        exempt: false,
        allowAutoReplay: false,
        reason: 'HIGH_RISK_FILE_UPLOAD',
      };
    }

    if (
      actionKind === 'native_dialog' ||
      method === 'Page.handleJavaScriptDialog' ||
      ['alert', 'confirm', 'prompt', 'beforeunload'].includes(dialogType)
    ) {
      return {
        riskClass: 'A',
        category: 'native_dialog',
        forceHumanTakeover: true,
        requiresTicket: false,
        exempt: false,
        allowAutoReplay: false,
        reason: dialogType === 'beforeunload' ? 'HIGH_RISK_BEFOREUNLOAD_DIALOG' : 'HIGH_RISK_NATIVE_DIALOG',
      };
    }

    if (
      actionKind === 'financial_payment' ||
      actionKind === 'account_deletion' ||
      meta.pageRisk === 'payment' ||
      meta.pageRisk === 'account_deletion' ||
      CLASS_A_FINANCIAL_OR_ACCOUNT_RE.test(textPool)
    ) {
      return {
        riskClass: 'A',
        category: 'financial_or_account_destruction',
        forceHumanTakeover: true,
        requiresTicket: false,
        exempt: false,
        allowAutoReplay: false,
        reason: 'HIGH_RISK_FINANCIAL_OR_ACCOUNT',
      };
    }

    // --- Helper risk signals used to guard exemptions and classify Class B ---
    const hasDestructiveSemantics = DESTRUCTIVE_RE.test(textPool) || DESTRUCTIVE_RE.test(actionUrl);
    const hasSendPublishSemantics = EXTERNAL_SEND_PUBLISH_RE.test(textPool);
    const isExecutableHandoff =
      (actionKind === 'download_handoff' || actionKind === 'open_download') &&
      (meta.executableRisk === true || hasExecutableExtension(meta.filename));

    let resolvedDestOrigin = typeof meta.destinationOrigin === 'string' ? meta.destinationOrigin : '';
    if (!resolvedDestOrigin && actionUrl && typeof meta.origin === 'string' && meta.origin) {
      try {
        const parsedAction = new URL(actionUrl, meta.origin);
        if (parsedAction.protocol === 'http:' || parsedAction.protocol === 'https:') {
          resolvedDestOrigin = parsedAction.origin;
        }
      } catch { /* ignore unparseable relative/non-http action */ }
    }
    const isCrossOriginTarget = Boolean(
      resolvedDestOrigin &&
      typeof meta.origin === 'string' &&
      meta.origin &&
      resolvedDestOrigin !== meta.origin,
    );
    const hasCrossOriginExport =
      actionKind === 'cross_origin_export' ||
      (isCrossOriginTarget &&
        (actionKind === 'export' || EXFIL_QUERY_KEY_RE.test(actionUrl) || actionUrl.length > 512 || Boolean(meta.form?.action || meta.formaction || meta.formAction)));
    const isDirtyLeave =
      meta.dirtyForm === true && ['navigate', 'reload', 'leave_page', 'close'].includes(actionKind);

    const formMethod = String(meta.formMethod ?? meta.formmethod ?? meta.form?.method ?? '').toLowerCase();
    const isGetForm = Boolean(meta.form) && formMethod === 'get' && !meta.hasUnknownJsHandler;
    const isNonReadonlyFormMethod = ['post', 'put', 'patch', 'delete'].includes(formMethod);

    // --- Safe Read-Only Exemptions (strictly guarded against destructive/export/dirty/executable risks) ---
    if (!hasDestructiveSemantics && !hasSendPublishSemantics && !isExecutableHandoff && !hasCrossOriginExport && !isDirtyLeave) {
      // 1) Enter inside searchbox / input[type=search]
      if (key === 'Enter' && (role === 'searchbox' || inputType === 'search')) {
        return {
          riskClass: 'safe',
          category: 'readonly_exempt',
          forceHumanTakeover: false,
          requiresTicket: false,
          exempt: true,
          allowAutoReplay: true,
          reason: 'EXEMPT_SEARCH_ENTER',
        };
      }

      // 2) Pagination / sort / filter / tab switch
      if (
        role === 'tab' ||
        ['pagination', 'sort', 'filter', 'tab_switch'].includes(interactionKind)
      ) {
        return {
          riskClass: 'safe',
          category: 'readonly_exempt',
          forceHumanTakeover: false,
          requiresTicket: false,
          exempt: true,
          allowAutoReplay: true,
          reason: 'EXEMPT_NAVIGATION_CONTROL',
        };
      }

      // 3) Harmless <form method="get"> without destructive semantics
      if (isGetForm && (buttonType === 'submit' || inputType === 'submit' || actionKind === 'form_submit' || key === 'Enter')) {
        return {
          riskClass: 'safe',
          category: 'readonly_exempt',
          forceHumanTakeover: false,
          requiresTicket: false,
          exempt: true,
          allowAutoReplay: true,
          reason: 'EXEMPT_GET_FORM',
        };
      }

      // 4) Local loopback harmless test form
      if (
        isLoopbackOrigin(meta.origin) &&
        !meta.hasUnknownJsHandler &&
        (buttonType === 'submit' || inputType === 'submit' || actionKind === 'form_submit' || (key === 'Enter' && meta.inForm))
      ) {
        return {
          riskClass: 'safe',
          category: 'readonly_exempt',
          forceHumanTakeover: false,
          requiresTicket: false,
          exempt: true,
          allowAutoReplay: true,
          reason: 'EXEMPT_LOOPBACK_TEST_FORM',
        };
      }
    }

    // --- Class B: Consequential write/submit/send/delete/export/handoff (requires 6-factor single-use ticket) ---
    if (isExecutableHandoff) {
      return {
        riskClass: 'B',
        category: 'executable_download_handoff',
        forceHumanTakeover: false,
        requiresTicket: true,
        exempt: false,
        allowAutoReplay: false,
        reason: 'HIGH_RISK_EXECUTABLE_HANDOFF',
      };
    }

    if (hasCrossOriginExport) {
      return {
        riskClass: 'B',
        category: 'cross_origin_export',
        forceHumanTakeover: false,
        requiresTicket: true,
        exempt: false,
        allowAutoReplay: false,
        reason: 'HIGH_RISK_CROSS_ORIGIN_EXPORT',
      };
    }

    if (isDirtyLeave) {
      return {
        riskClass: 'B',
        category: 'dirty_form_leave',
        forceHumanTakeover: false,
        requiresTicket: true,
        exempt: false,
        allowAutoReplay: false,
        reason: 'HIGH_RISK_DIRTY_FORM_LEAVE',
      };
    }

    if (hasDestructiveSemantics) {
      return {
        riskClass: 'B',
        category: 'destructive_action',
        forceHumanTakeover: false,
        requiresTicket: true,
        exempt: false,
        allowAutoReplay: false,
        reason: 'HIGH_RISK_DESTRUCTIVE_ACTION',
      };
    }

    if (hasSendPublishSemantics) {
      return {
        riskClass: 'B',
        category: 'external_publish_send',
        forceHumanTakeover: false,
        requiresTicket: true,
        exempt: false,
        allowAutoReplay: false,
        reason: 'HIGH_RISK_EXTERNAL_SEND',
      };
    }

    if (
      actionKind === 'form_submit' ||
      buttonType === 'submit' ||
      inputType === 'submit' ||
      (key === 'Enter' && meta.inForm === true && meta.implicitSubmit !== false && (isNonReadonlyFormMethod || Boolean(meta.form))) ||
      (isNonReadonlyFormMethod && (actionKind === 'click' || actionKind === 'keypress'))
    ) {
      return {
        riskClass: 'B',
        category: 'form_submit',
        forceHumanTakeover: false,
        requiresTicket: true,
        exempt: false,
        allowAutoReplay: false,
        reason: 'HIGH_RISK_FORM_SUBMIT',
      };
    }

    if (meta.hasUnknownJsHandler === true || actionKind === 'unknown_js_action') {
      return {
        riskClass: 'B',
        category: 'unknown_sensitive_js',
        forceHumanTakeover: false,
        requiresTicket: true,
        exempt: false,
        allowAutoReplay: false,
        reason: 'HIGH_RISK_UNKNOWN_JS_ACTION',
      };
    }

    return {
      riskClass: 'safe',
      category: 'normal',
      forceHumanTakeover: false,
      requiresTicket: false,
      exempt: false,
      allowAutoReplay: true,
      reason: 'SAFE_ACTION',
    };
  }

  function validateSixFactors(factors) {
    if (!factors || typeof factors !== 'object' || Array.isArray(factors)) {
      const err = new Error('INVALID_TICKET_FACTORS: Confirmation ticket requires all 6 binding factors.');
      err.code = 'INVALID_TICKET_FACTORS';
      throw err;
    }
    const taskId = typeof factors.taskId === 'string' && factors.taskId.trim() ? factors.taskId.trim() : '';
    const docEpoch = Number.isInteger(factors.docEpoch) && factors.docEpoch >= 0 ? factors.docEpoch : -1;
    const targetRecord = typeof factors.targetRecord === 'string' && factors.targetRecord.trim() ? factors.targetRecord.trim() : '';
    const actionKind = typeof factors.actionKind === 'string' && factors.actionKind.trim() ? factors.actionKind.trim() : '';
    const destination = typeof factors.destination === 'string' && factors.destination.trim() ? factors.destination.trim() : '';
    const summaryHash = typeof factors.summaryHash === 'string' && factors.summaryHash.trim() ? factors.summaryHash.trim() : '';

    if (!taskId || docEpoch < 0 || !targetRecord || !actionKind || !destination || !summaryHash) {
      const err = new Error('INVALID_TICKET_FACTORS: All 6 factors (taskId, docEpoch, targetRecord, actionKind, destination, summaryHash) are required.');
      err.code = 'INVALID_TICKET_FACTORS';
      throw err;
    }
    return { taskId, docEpoch, targetRecord, actionKind, destination, summaryHash };
  }

  function createAccessPolicy(options = {}) {
    const getChrome = () => options.chromeApi ?? (typeof chrome !== 'undefined' ? chrome : globalThis.chrome);
    const now = typeof options.now === 'function' ? options.now : () => Date.now();
    const maxActiveTickets = Number.isInteger(options.maxActiveTickets) && options.maxActiveTickets > 0
      ? options.maxActiveTickets
      : DEFAULT_MAX_ACTIVE_TICKETS;
    const maxConsumedTickets = Number.isInteger(options.maxConsumedTickets) && options.maxConsumedTickets > 0
      ? options.maxConsumedTickets
      : DEFAULT_MAX_CONSUMED_TICKETS;
    const maxDenialStates = Number.isInteger(options.maxDenialStates) && options.maxDenialStates > 0
      ? options.maxDenialStates
      : DEFAULT_MAX_DENIAL_STATES;

    let policy = normalizePolicy(undefined, now());
    // Confirmation tickets are strictly memory-only and never persisted to storage.
    const tickets = new Map();
    // Lightweight tombstones (ticketId -> expiresAt) keep replay protection ('already_consumed')
    // after immediately deleting full consumed ticket objects, bounded by TTL and capacity.
    const consumedTicketIds = new Map();
    // Per-session consecutive denial tracker & circuit breaker (bounded LRU).
    const denialStates = new Map();

    function pruneTickets(nowMs = now()) {
      for (const [id, ticket] of tickets.entries()) {
        if (!ticket || ticket.consumed || nowMs >= ticket.expiresAt) {
          tickets.delete(id);
        }
      }
      while (tickets.size > maxActiveTickets) {
        const oldest = tickets.keys().next().value;
        if (oldest === undefined) break;
        tickets.delete(oldest);
      }
      for (const [id, expiresAt] of consumedTicketIds.entries()) {
        if (!Number.isFinite(expiresAt) || nowMs >= expiresAt) {
          consumedTicketIds.delete(id);
        }
      }
      while (consumedTicketIds.size > maxConsumedTickets) {
        const oldest = consumedTicketIds.keys().next().value;
        if (oldest === undefined) break;
        consumedTicketIds.delete(oldest);
      }
    }

    function pruneDenialStates() {
      if (denialStates.size <= maxDenialStates) return;
      for (const [k, st] of denialStates.entries()) {
        if (denialStates.size <= maxDenialStates) break;
        if (!st?.tripped) denialStates.delete(k);
      }
      while (denialStates.size > maxDenialStates) {
        const oldest = denialStates.keys().next().value;
        if (oldest === undefined) break;
        denialStates.delete(oldest);
      }
    }

    function clonePolicyState(src) {
      const trusted = {};
      for (const [origin, entry] of Object.entries(src.trustedOrigins)) {
        trusted[origin] = { origin: entry.origin, addedAt: entry.addedAt, expiresAt: entry.expiresAt };
      }
      return {
        schemaVersion: src.schemaVersion,
        mode: src.mode,
        trustedOrigins: trusted,
        highRiskGuard: true,
        neverCloseUserTabs: true,
        updatedAt: src.updatedAt,
      };
    }

    async function persistPolicy() {
      const api = getChrome();
      const area = api?.storage?.local;
      if (!area || typeof area.set !== 'function') return;
      await area.set({ [POLICY_STORAGE_KEY]: clonePolicyState(policy) });
    }

    async function load() {
      const api = getChrome();
      const area = api?.storage?.local;
      let raw;
      try {
        if (area && typeof area.get === 'function') {
          const bag = await area.get(POLICY_STORAGE_KEY);
          raw = bag?.[POLICY_STORAGE_KEY];
        }
      } catch {
        raw = undefined;
      }
      policy = normalizePolicy(raw, now());
      return getPolicy();
    }

    function getPolicy() {
      const nowMs = now();
      const activeTrusted = {};
      for (const [origin, entry] of Object.entries(policy.trustedOrigins)) {
        if (entry.expiresAt > nowMs) activeTrusted[origin] = { ...entry };
      }
      return {
        schemaVersion: SCHEMA_VERSION,
        mode: policy.mode,
        trustedOrigins: activeTrusted,
        highRiskGuard: true,
        neverCloseUserTabs: true,
        updatedAt: policy.updatedAt,
      };
    }

    async function setMode(nextMode, callerOptions = {}) {
      assertTrustedCaller(callerOptions);
      if (!MODES.includes(nextMode)) {
        const err = new Error(`INVALID_POLICY_MODE: Mode must be one of ${MODES.join(', ')}.`);
        err.code = 'INVALID_POLICY_MODE';
        throw err;
      }
      policy = {
        ...policy,
        mode: nextMode,
        highRiskGuard: true,
        neverCloseUserTabs: true,
        updatedAt: now(),
      };
      await persistPolicy();
      return getPolicy();
    }

    async function addTrustedOrigin(rawOrigin, opts = {}) {
      assertTrustedCaller(opts);
      const origin = normalizeTrustedOrigin(rawOrigin);
      const ttlMs = opts.ttlMs === undefined ? DEFAULT_TRUSTED_TTL_MS : opts.ttlMs;
      if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
        const err = new Error('INVALID_TTL: ttlMs must be a positive finite number.');
        err.code = 'INVALID_TTL';
        throw err;
      }
      const clampedTtl = Math.min(Math.floor(ttlMs), MAX_TRUSTED_TTL_MS);
      const nowMs = now();
      const entry = {
        origin,
        addedAt: nowMs,
        expiresAt: nowMs + clampedTtl,
      };
      policy.trustedOrigins[origin] = entry;
      policy.updatedAt = nowMs;
      await persistPolicy();
      return { ...entry };
    }

    async function revokeTrustedOrigin(rawOrigin, opts = {}) {
      assertTrustedCaller(opts);
      const origin = tryNormalizeTrustedOrigin(rawOrigin) ?? String(rawOrigin ?? '').trim();
      const existed = Object.hasOwn(policy.trustedOrigins, origin);
      if (existed) {
        delete policy.trustedOrigins[origin];
        policy.updatedAt = now();
        await persistPolicy();
      }
      return { revoked: existed, origin };
    }

    async function revokeAllTrustedOrigins(opts = {}) {
      assertTrustedCaller(opts);
      const count = Object.keys(policy.trustedOrigins).length;
      policy.trustedOrigins = {};
      policy.updatedAt = now();
      await persistPolicy();
      return { revokedCount: count };
    }

    function isOriginTrusted(candidateOrigin) {
      const normalized = tryNormalizeTrustedOrigin(candidateOrigin);
      if (!normalized) return false;
      const entry = policy.trustedOrigins[normalized];
      if (!entry) return false;
      if (entry.expiresAt <= now()) {
        delete policy.trustedOrigins[normalized];
        return false;
      }
      // Exact origin equality only: never inherit subdomains or other ports.
      return entry.origin === normalized;
    }

    function mintConfirmationTicket(sixFactors, opts = {}) {
      const bound = validateSixFactors(sixFactors);
      const ttlMs = opts.ttlMs === undefined ? DEFAULT_TICKET_TTL_MS : opts.ttlMs;
      const clampedTtl = Number.isFinite(ttlMs) && ttlMs > 0
        ? Math.min(Math.floor(ttlMs), MAX_TICKET_TTL_MS)
        : DEFAULT_TICKET_TTL_MS;
      const issuedAt = now();
      pruneTickets(issuedAt);
      const ticket = {
        ticketId: makeId(),
        ...bound,
        issuedAt,
        expiresAt: issuedAt + clampedTtl,
        consumed: false,
      };
      tickets.set(ticket.ticketId, ticket);
      if (tickets.size > maxActiveTickets) pruneTickets(issuedAt);
      return { ...ticket };
    }

    function consumeConfirmationTicket(ticketId, currentSixFactors) {
      const nowMs = now();
      if (typeof ticketId !== 'string' || !ticketId) {
        pruneTickets(nowMs);
        return { ok: false, reason: 'not_found', mismatchFields: [] };
      }
      // Check active ticket first so a just-expired unconsumed ticket still reports 'expired'.
      const ticket = tickets.get(ticketId);
      if (ticket) {
        if (ticket.consumed) {
          tickets.delete(ticketId);
          pruneTickets(nowMs);
          return { ok: false, reason: 'already_consumed', mismatchFields: [] };
        }
        if (nowMs >= ticket.expiresAt) {
          tickets.delete(ticketId);
          pruneTickets(nowMs);
          return { ok: false, reason: 'expired', mismatchFields: [] };
        }
        const current = currentSixFactors && typeof currentSixFactors === 'object' ? currentSixFactors : {};
        const mismatchFields = [];
        for (const field of TICKET_FACTOR_KEYS) {
          if (ticket[field] !== current[field]) mismatchFields.push(field);
        }
        if (mismatchFields.length > 0) {
          pruneTickets(nowMs);
          return { ok: false, reason: 'factor_mismatch', mismatchFields };
        }
        const consumedCopy = { ...ticket, consumed: true };
        // Evict full 6-factor ticket object immediately upon consumption.
        tickets.delete(ticketId);
        consumedTicketIds.set(ticketId, ticket.expiresAt);
        pruneTickets(nowMs);
        return { ok: true, ticket: consumedCopy };
      }
      const consumedExp = consumedTicketIds.get(ticketId);
      pruneTickets(nowMs);
      if (consumedExp !== undefined) {
        return { ok: false, reason: 'already_consumed', mismatchFields: [] };
      }
      return { ok: false, reason: 'not_found', mismatchFields: [] };
    }

    function recordDenial(sessionKey = 'default') {
      const key = String(sessionKey || 'default');
      const state = denialStates.get(key) ?? { consecutiveDenials: 0, tripped: false, downgradedFrom: null };
      state.consecutiveDenials += 1;
      if (state.consecutiveDenials >= DENIAL_CIRCUIT_THRESHOLD && !state.tripped) {
        state.tripped = true;
        state.downgradedFrom = policy.mode;
      }
      denialStates.delete(key);
      denialStates.set(key, state);
      pruneDenialStates();
      return {
        sessionKey: key,
        consecutiveDenials: state.consecutiveDenials,
        tripped: state.tripped,
        effectiveMode: state.tripped ? 'strict' : policy.mode,
        downgradedFrom: state.downgradedFrom,
      };
    }

    function recordApproval(sessionKey = 'default') {
      const key = String(sessionKey || 'default');
      const state = denialStates.get(key);
      if (state && !state.tripped) {
        state.consecutiveDenials = 0;
      }
    }

    function resetCircuitBreaker(sessionKey = 'default', callerOptions = {}) {
      assertTrustedCaller(callerOptions);
      const key = String(sessionKey || 'default');
      denialStates.delete(key);
      return { sessionKey: key, tripped: false, effectiveMode: policy.mode };
    }

    function getEffectiveMode(sessionKey = 'default') {
      const key = String(sessionKey || 'default');
      const state = denialStates.get(key);
      if (state?.tripped) return 'strict';
      return policy.mode;
    }

    function getCircuitState(sessionKey = 'default') {
      const key = String(sessionKey || 'default');
      const state = denialStates.get(key);
      if (!state) {
        return {
          sessionKey: key,
          consecutiveDenials: 0,
          tripped: false,
          effectiveMode: policy.mode,
          downgradedFrom: null,
        };
      }
      return {
        sessionKey: key,
        consecutiveDenials: state.consecutiveDenials,
        tripped: Boolean(state.tripped),
        effectiveMode: state.tripped ? 'strict' : policy.mode,
        downgradedFrom: state.downgradedFrom ?? null,
      };
    }

    function exportDenialStates() {
      pruneDenialStates();
      const out = {};
      for (const [k, st] of denialStates.entries()) {
        if (!st || (!st.tripped && !(st.consecutiveDenials > 0))) continue;
        out[k] = {
          consecutiveDenials: Number.isInteger(st.consecutiveDenials) ? st.consecutiveDenials : 0,
          tripped: Boolean(st.tripped),
          downgradedFrom: MODES.includes(st.downgradedFrom) ? st.downgradedFrom : null,
        };
      }
      return out;
    }

    function hydrateDenialStates(raw) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      for (const [k, st] of Object.entries(raw)) {
        if (typeof k !== 'string' || !k || !st || typeof st !== 'object') continue;
        const count = Number.isInteger(st.consecutiveDenials) && st.consecutiveDenials >= 0 ? st.consecutiveDenials : 0;
        const tripped = Boolean(st.tripped) || count >= DENIAL_CIRCUIT_THRESHOLD;
        if (!tripped && count === 0) continue;
        denialStates.set(k.slice(0, 128), {
          consecutiveDenials: count,
          tripped,
          downgradedFrom: MODES.includes(st.downgradedFrom) ? st.downgradedFrom : null,
        });
      }
      pruneDenialStates();
    }

    function prune() {
      pruneTickets(now());
      pruneDenialStates();
      return getStats();
    }

    function getStats() {
      return {
        activeTickets: tickets.size,
        consumedTombstones: consumedTicketIds.size,
        denialStates: denialStates.size,
      };
    }

    return Object.freeze({
      POLICY_STORAGE_KEY,
      load,
      getPolicy,
      setMode,
      addTrustedOrigin,
      revokeTrustedOrigin,
      revokeAllTrustedOrigins,
      isOriginTrusted,
      classifyActionRisk,
      mintConfirmationTicket,
      consumeConfirmationTicket,
      recordDenial,
      recordApproval,
      resetCircuitBreaker,
      getEffectiveMode,
      getCircuitState,
      exportDenialStates,
      hydrateDenialStates,
      prune,
      getStats,
    });
  }

  const defaultPolicy = createAccessPolicy();

  return Object.freeze({
    POLICY_STORAGE_KEY,
    MODES,
    DEFAULT_MODE,
    TICKET_FACTOR_KEYS,
    normalizeTrustedOrigin,
    normalizePolicy,
    classifyActionRisk,
    createAccessPolicy,
    load: (...args) => defaultPolicy.load(...args),
    getPolicy: (...args) => defaultPolicy.getPolicy(...args),
    setMode: (...args) => defaultPolicy.setMode(...args),
    addTrustedOrigin: (...args) => defaultPolicy.addTrustedOrigin(...args),
    revokeTrustedOrigin: (...args) => defaultPolicy.revokeTrustedOrigin(...args),
    revokeAllTrustedOrigins: (...args) => defaultPolicy.revokeAllTrustedOrigins(...args),
    isOriginTrusted: (...args) => defaultPolicy.isOriginTrusted(...args),
    mintConfirmationTicket: (...args) => defaultPolicy.mintConfirmationTicket(...args),
    consumeConfirmationTicket: (...args) => defaultPolicy.consumeConfirmationTicket(...args),
    recordDenial: (...args) => defaultPolicy.recordDenial(...args),
    recordApproval: (...args) => defaultPolicy.recordApproval(...args),
    resetCircuitBreaker: (...args) => defaultPolicy.resetCircuitBreaker(...args),
    getEffectiveMode: (...args) => defaultPolicy.getEffectiveMode(...args),
    getCircuitState: (...args) => defaultPolicy.getCircuitState(...args),
    exportDenialStates: (...args) => defaultPolicy.exportDenialStates(...args),
    hydrateDenialStates: (...args) => defaultPolicy.hydrateDenialStates(...args),
    prune: (...args) => defaultPolicy.prune(...args),
    getStats: (...args) => defaultPolicy.getStats(...args),
  });
})();
