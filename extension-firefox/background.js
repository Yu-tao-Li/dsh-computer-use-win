// Computer Use Win Browser Connector 0.2.0 — Firefox MV3 Event Page.
// Reuses the shared 0.2.0 access-policy, tab-access, session-store, diagnostics,
// downloads, tab-groups, library, popup, and sidebar modules, while driving tabs
// strictly through Mozilla WebExtensions APIs + static local content-agent.js
// (zero chrome.debugger, zero eval, zero remote code execution).
(() => {
  const api = typeof globalThis.browser !== 'undefined' ? globalThis.browser : globalThis.chrome;
  const HOST = 'com.dsh.computer_use';
  const USER_STOP_MS = 10000;
  const MAX_CONNECTED_HOSTS = 8;
  const MAX_SHARED_CONTEXT_CHARS = 4000;
  const DANGEROUS_DOWNLOAD_EXT_RE = /\.(?:exe|msi|msp|bat|cmd|com|scr|pif|vbs|vbe|js|jse|wsf|wsh|ps1|psm1|psd1|hta|lnk|reg|dll|sys|cpl|jar|appx|msix|docm|xlsm|pptm)$/i;
  const isDangerousDownloadPath = (raw) => {
    let text = String(raw ?? '');
    try { text = decodeURIComponent(text); } catch {}
    return DANGEROUS_DOWNLOAD_EXT_RE.test(text.trim().replace(/[\s.]+$/, ''));
  };
  const BATCH_ALLOWED_OPS = new Set([
    'state', 'outline', 'content', 'find',
    'click', 'doubleClick', 'move', 'drag',
    'setValue', 'typeText', 'keypress', 'scroll', 'focus',
    'expect', 'settle',
  ]);
  const HOST_IDENTITY_IMPERSONATION_RE = /(?:\b(?:windows\s+security|user\s+account\s+control|uac|microsoft\s+defender|system\s+administrator|administrator|nt\s+authority|trustedinstaller|chrome\s+security|edge\s+security|firefox\s+security)\b|windows\s*安全(?:中心)?|用户账户控制|微软安全(?:中心)?|系统管理员|超级管理员|(?:chrome|edge|firefox|浏览器)\s*安全)/i;
  const HOST_IDENTITY_DSH_RESERVED_RE = /^(?:deepseek\s*harness|dsh)$/i;
  const HOST_IDENTITY_UNSAFE_RE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]|\uDB40[\uDC00-\uDC7F]/g;

  const isPermittedUrl = globalThis.cuwinFirefoxPermittedUrl || ((address, blank = false) => {
    if (blank && address === 'about:blank') return true;
    try {
      const u = new URL(address);
      return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password;
    } catch { return false; }
  });

  const getSessionStore = () => globalThis.dshSessionStore ?? null;
  const getAccessPolicy = () => globalThis.dshAccessPolicy ?? null;
  const getDiagnosticsLib = () => globalThis.dshDiagnosticsBuffer ?? null;

  let port = null;
  let retryMs = 1000;
  let retryTimer = null;
  let state = 'off';
  let allowed = true;
  let hostError = '';
  let stoppedAt = 0;
  let profile = '';
  let userCanceledLock = false;
  let hostDiag = null;
  let primaryHostSessionId = '';
  let connectedHosts = [];
  let connectedHostsOverflow = 0;
  let handoffState = { active: false, privacyCurtain: false };
  let activeTabId = null;
  let hostWorkflows = [];
  const workingTabs = new Map(); // tabId -> { hostSessionId, lastAt, docVersion, origin, url, title }
  const docVersions = new Map(); // tabId -> monotonic generation
  const targetIds = new Map();   // tabId -> stable fx target id
  const diagnosticsByTab = new Map();
  const contextInboxPending = new Map();
  const contextInboxConfirmed = [];
  const reconnectWaiters = new Set();
  const reconciledSessions = new Set();
  const reconcilingSessions = new Map();
  let downloadsBound = false;

  async function reconcilePersistedState(hostSessionId) {
    if (typeof hostSessionId !== 'string' || !hostSessionId.trim()) return null;
    const sid = normalizeSid(hostSessionId);
    const store = getSessionStore();
    if (!store || typeof store.reconcileWithBrowser !== 'function') return null;
    try {
      const recon = await store.reconcileWithBrowser(api, sid, {
        getDocEpoch: (tabId) => getDocVersion(tabId),
        coldRestart: true,
      });
      for (const lease of recon?.kept ?? []) {
        if (Number.isInteger(lease?.tabId) && Number.isInteger(lease?.docEpoch) && lease.docEpoch > 0) {
          const prev = docVersions.get(lease.tabId) ?? 0;
          if (lease.docEpoch > prev) docVersions.set(lease.tabId, lease.docEpoch);
          dshTabAccess.syncDocEpoch?.(lease.tabId, lease.docEpoch);
        }
      }
      const hydrated = dshTabAccess.hydrateReconciled?.(recon, { afterRestart: true });
      if (hydrated?.demotedWrites?.length && typeof store.revokeAndBumpEpoch === 'function') {
        for (const item of hydrated.demotedWrites) {
          await store.revokeAndBumpEpoch({
            hostSessionId: sid,
            taskId: item.taskId,
            tabId: item.tabId,
          }).catch(() => {});
        }
      }
      return recon;
    } catch {
      return null;
    }
  }

  async function ensureSessionReconciled(hostSessionId) {
    if (typeof hostSessionId !== 'string' || !hostSessionId.trim()) return null;
    const sid = normalizeSid(hostSessionId);
    if (reconciledSessions.has(sid)) return null;
    if (reconcilingSessions.has(sid)) return reconcilingSessions.get(sid);
    const job = (async () => {
      const res = await reconcilePersistedState(sid);
      reconciledSessions.add(sid);
      while (reconciledSessions.size > 256) {
        const first = reconciledSessions.values().next().value;
        if (first === undefined) break;
        reconciledSessions.delete(first);
      }
      return res;
    })().finally(() => {
      reconcilingSessions.delete(sid);
    });
    reconcilingSessions.set(sid, job);
    return job;
  }

  function emitDownloadUpdate(record, fallbackSid = '') {
    if (!record) return;
    const dlSid = typeof record.hostSessionId === 'string' && record.hostSessionId.trim()
      ? record.hostSessionId.trim().slice(0, 128)
      : (fallbackSid || undefined);
    const scoped = dlSid ? { ...record, hostSessionId: dlSid } : record;
    emit('DSH.downloadUpdated', {
      record: scoped,
      executableRisk: Boolean(scoped.executableRisk),
      ...(dlSid ? { hostSessionId: dlSid } : {}),
    });
    api.runtime.sendMessage({ type: 'downloads-changed', record: scoped }).catch(() => {});
  }

  function bindDownloadsListeners() {
    if (downloadsBound) return true;
    if (!api?.downloads) return false;
    if (typeof api.downloads.onCreated?.addListener === 'function') {
      api.downloads.onCreated.addListener((item) => {
        const res = globalThis.dshDownloadTracker?.onGlobalDownloadCreated?.(item);
        if (res?.matched && res.record) emitDownloadUpdate(res.record);
      });
    }
    if (typeof api.downloads.onChanged?.addListener === 'function') {
      api.downloads.onChanged.addListener((delta) => {
        const updated = globalThis.dshDownloadTracker?.updateChromeDownload?.(delta);
        if (updated) emitDownloadUpdate(updated);
      });
    }
    downloadsBound = true;
    return true;
  }

  const normalizeSid = (raw) => (typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 128) : 'default');
  const getDocVersion = (tabId) => docVersions.get(tabId) ?? 1;
  const bumpDocVersion = (tabId) => {
    const next = (docVersions.get(tabId) ?? 0) + 1;
    docVersions.set(tabId, next);
    dshTabAccess.syncDocEpoch?.(tabId, next);
    return next;
  };
  const targetIdFor = (tabId) => {
    let tid = targetIds.get(tabId);
    if (!tid) {
      tid = `fx-tab-${tabId}`;
      targetIds.set(tabId, tid);
    }
    return tid;
  };
  const tabIdFromTargetId = (targetId) => {
    if (Number.isInteger(targetId)) return targetId;
    if (typeof targetId === 'string') {
      const m = /^fx-tab-(\d+)$/.exec(targetId);
      if (m) return Number(m[1]);
      if (/^\d+$/.test(targetId)) return Number(targetId);
    }
    return null;
  };

  function getDiagBuffer(tabId) {
    const lib = getDiagnosticsLib();
    if (!lib || !Number.isInteger(tabId)) return null;
    let buf = diagnosticsByTab.get(tabId);
    if (!buf) {
      buf = lib.createDiagnosticsBuffer();
      diagnosticsByTab.set(tabId, buf);
      while (diagnosticsByTab.size > 64) {
        const first = diagnosticsByTab.keys().next().value;
        if (first === undefined) break;
        diagnosticsByTab.delete(first);
      }
    }
    return buf;
  }

  function sanitizeHostLabel(raw, maxLen) {
    if (typeof raw !== 'string') return '';
    const cleaned = raw.replace(HOST_IDENTITY_UNSAFE_RE, '').replace(/\s+/g, ' ').trim().slice(0, maxLen).trim();
    if (!cleaned || HOST_IDENTITY_IMPERSONATION_RE.test(cleaned)) return '';
    return cleaned;
  }

  function sanitizeConnectedHostsPayload(params) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) return { hosts: [], overflowCount: 0 };
    const rawList = Array.isArray(params.hosts) ? params.hosts : (params.primary ? [params.primary] : []);
    const out = [];
    const seen = new Set();
    for (const raw of rawList) {
      if (out.length >= MAX_CONNECTED_HOSTS) break;
      if (!raw || typeof raw !== 'object') continue;
      const rawId = typeof raw.id === 'string' ? raw.id.trim().toLowerCase() : '';
      const id = /^[a-z][a-z0-9-]{0,31}$/.test(rawId) ? rawId : 'wincu';
      const cleanName = sanitizeHostLabel(raw.name, 32) || id;
      const cleanShort = sanitizeHostLabel(raw.shortName, 16) || cleanName.slice(0, 16);
      if (id !== 'dsh' && (HOST_IDENTITY_DSH_RESERVED_RE.test(cleanName) || HOST_IDENTITY_DSH_RESERVED_RE.test(cleanShort))) continue;
      const role = raw.role === 'secondary' ? 'secondary' : (out.length === 0 ? 'primary' : 'secondary');
      const hostSessionId = typeof raw.hostSessionId === 'string' && raw.hostSessionId.trim()
        ? raw.hostSessionId.trim().slice(0, 128) : '';
      const dedupeKey = hostSessionId || `${id}:${role}:${cleanName.toLowerCase()}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      // Expand the built-in client's legacy label only after host identity validation.
      const label = id === 'dsh' ? 'DeepSeek Harness' : cleanName;
      out.push({ id, name: label, shortName: id === 'dsh' ? label : cleanShort, custom: raw.custom === true, role, ...(hostSessionId ? { hostSessionId } : {}) });
    }
    const overflowCount = Number.isInteger(params.overflowCount) && params.overflowCount > 0
      ? Math.min(params.overflowCount, 64) : Math.max(0, rawList.length - MAX_CONNECTED_HOSTS);
    return { hosts: out, overflowCount };
  }

  function updateConnectedHosts(params, sid = '') {
    if (primaryHostSessionId && sid && sid !== 'default' && sid !== primaryHostSessionId) return;
    const { hosts, overflowCount } = sanitizeConnectedHostsPayload(params);
    const nextPrimary = typeof params?.primary?.hostSessionId === 'string' && params.primary.hostSessionId.trim()
      ? params.primary.hostSessionId.trim().slice(0, 128)
      : (hosts.find(h => h.role === 'primary')?.hostSessionId || '');
    if (nextPrimary) primaryHostSessionId = nextPrimary;
    connectedHosts = hosts;
    connectedHostsOverflow = overflowCount;
    broadcastUiChange();
  }

  function clearConnectedHosts() {
    primaryHostSessionId = '';
    connectedHosts = [];
    connectedHostsOverflow = 0;
  }

  function notifyReconnectWaiters(reason) {
    for (const fn of [...reconnectWaiters]) {
      try { fn(reason); } catch {}
    }
  }

  function broadcastUiChange() {
    api.runtime.sendMessage({ type: 'changed' }).catch(() => {});
  }

  function effectiveState() {
    if (!allowed) return 'paused';
    if (workingTabs.size > 0 && state === 'connected') return 'working';
    return state;
  }

  function refreshBadge() {
    const s = effectiveState();
    const text = s === 'working' ? String(workingTabs.size)
      : s === 'connected' ? ''
      : s === 'paused' ? '||'
      : s === 'waiting' ? '…'
      : '!';
    const color = s === 'working' ? '#2563eb'
      : s === 'connected' ? '#16a34a'
      : s === 'paused' ? '#ca8a04'
      : s === 'waiting' ? '#64748b'
      : '#b91c1c';
    try {
      api.action.setBadgeText({ text });
      api.action.setBadgeBackgroundColor({ color });
    } catch {}
  }

  function setState(next, errorMsg = '') {
    state = next;
    hostError = errorMsg || '';
    refreshBadge();
    broadcastUiChange();
  }

  function post(msg) {
    if (!port) return false;
    try {
      port.postMessage(msg);
      return true;
    } catch {
      return false;
    }
  }

  function emit(method, params) {
    return post({ method, params });
  }

  async function grantedOptionalList() {
    const permsApi = globalThis.cuwinFirefoxPermissions || api.permissions;
    const names = ['bookmarks', 'history', 'sessions', 'topSites', 'downloads'];
    const out = [];
    for (const perm of names) {
      try {
        if (await permsApi.contains({ permissions: [perm] })) out.push(perm);
      } catch {}
    }
    return out;
  }

  async function buildHelloPayload() {
    const manifest = api.runtime.getManifest();
    const grantedOptionalPermissions = await grantedOptionalList();
    return {
      type: 'extension-hello',
      id: api.runtime.id,
      version: manifest.version || '0.2.0',
      product: 'Firefox',
      transport: 'webext',
      profile,
      tabPolicy: 1,
      tieredAccess: 1,
      taskBorrow: 1,
      sessionPersistence: 1,
      downloadTracking: grantedOptionalPermissions.includes('downloads') ? 1 : 0,
      companionPanel: 1,
      diagnosticsSummary: 1,
      brokerMux: 1,
      handoffSync: 1,
      librarySearch: 1,
      contextInbox: grantedOptionalPermissions.includes('contextMenus') ? 1 : 0,
      trustedRedaction: 1,
      pageOpsLevel: 2,
      workflowRecording: 0,
      workflowReplay: 0,
      optionIntent: 1,
      grantedOptionalPermissions,
    };
  }

  async function sendHello() {
    post(await buildHelloPayload());
  }

  async function syncCapabilitiesToHost() {
    const hello = await buildHelloPayload();
    // Update the native host's cached hello for future handshakes AND notify live MCP sessions immediately.
    post(hello);
    emit('DSH.capabilitiesUpdated', {
      grantedOptionalPermissions: hello.grantedOptionalPermissions,
      downloadTracking: hello.downloadTracking,
      contextInbox: hello.contextInbox,
    });
  }

  function clearTabWorking(tabId) {
    if (!workingTabs.has(tabId)) return;
    workingTabs.delete(tabId);
    void api.tabs.sendMessage(tabId, { __cuwinFx: 1, op: 'statusBanner', params: { show: false } }).catch(() => {});
    refreshBadge();
    broadcastUiChange();
  }

  function clearAllWorking() {
    for (const tabId of [...workingTabs.keys()]) {
      clearTabWorking(tabId);
    }
  }

  async function persistUserCanceledLock(locked) {
    userCanceledLock = Boolean(locked);
    try { await api.storage?.session?.set?.({ cuwinUserCanceledLock: userCanceledLock }); } catch {}
  }

  async function userStop(source = 'popup') {
    stoppedAt = Date.now();
    await persistUserCanceledLock(true);
    dshTabAccess.setCanceledByUserLock?.(true);
    dshTabAccess.reset?.({ all: true });
    clearAllWorking();
    handoffState = { active: false, privacyCurtain: false };
    emit('DSH.userStopped', { reason: source, at: stoppedAt });
    refreshBadge();
    broadcastUiChange();
  }

  async function setAllowed(next) {
    allowed = Boolean(next);
    await api.storage.local.set({ allowed }).catch(() => {});
    if (!allowed) {
      dshTabAccess.reset?.({ all: true });
      clearAllWorking();
      if (port) {
        const old = port;
        port = null;
        try { old.disconnect(); } catch {}
      }
      dshBrowserTools.reconnectWhen(false);
      setState('off');
    } else {
      await persistUserCanceledLock(false);
      dshTabAccess.setCanceledByUserLock?.(false);
      connect();
    }
  }

  function scheduleReconnect() {
    clearTimeout(retryTimer);
    if (!allowed) return;
    dshBrowserTools.reconnectWhen(true);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      connect();
    }, retryMs);
    retryMs = Math.min(retryMs * 2, 15000);
  }

  function connect() {
    if (!allowed || port) return;
    clearTimeout(retryTimer);
    retryTimer = null;
    try {
      port = api.runtime.connectNative(HOST);
    } catch (err) {
      port = null;
      setState('off', String(err?.message || err || 'Native messaging host not found'));
      scheduleReconnect();
      return;
    }
    setState('waiting');
    void sendHello();

    port.onMessage.addListener((msg) => {
      void handleNativeMessage(msg);
    });
    port.onDisconnect.addListener(() => {
      const errMsg = api.runtime.lastError?.message || '';
      port = null;
      clearConnectedHosts();
      reconciledSessions.clear();
      dshTabAccess.reset?.({ volatileOnly: true });
      clearAllWorking();
      hostDiag = { state: 'off', stage: 'connect', reason: errMsg ? 'native_host_missing' : 'disconnected' };
      setState('off', errMsg);
      notifyReconnectWaiters('disconnected');
      scheduleReconnect();
    });
  }

  async function ensureContentAgent(tabId, frameId = 0) {
    try {
      const ping = await api.tabs.sendMessage(tabId, { __cuwinFx: 1, op: 'ping', params: {} }, { frameId });
      if (ping?.ok) return true;
    } catch {}
    await api.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      files: ['content-agent.js'],
    });
    return true;
  }

  async function runContentOp(tabId, op, params = {}, frameId = 0) {
    await ensureContentAgent(tabId, frameId);
    const resp = await api.tabs.sendMessage(tabId, { __cuwinFx: 1, op, params }, { frameId });
    if (!resp || resp.ok !== true) {
      const code = resp?.error?.code || 'CONTENT_ERROR';
      const msg = resp?.error?.message || `Firefox content op ${op} failed`;
      const err = new Error(msg.startsWith(code) ? msg : `${code}: ${msg}`);
      err.code = code;
      throw err;
    }
    return resp.result;
  }

  function isWriteFxMethod(method) {
    return [
      'FX.click', 'FX.doubleClick', 'FX.drag', 'FX.setValue', 'FX.typeText',
      'FX.keypress', 'FX.focus', 'FX.move', 'FX.scroll',
      'FX.navigate', 'FX.reload', 'FX.history', 'FX.batch',
      'Target.createTarget', 'Target.closeTarget', 'Target.activateTarget',
      'DSH.focusTab', 'DSH.startAuthorizedDownload',
    ].includes(method);
  }

  function fxActionKindFor(method) {
    switch (method) {
      case 'FX.click':
      case 'FX.doubleClick':
      case 'FX.drag':
        return 'click';
      case 'FX.keypress':
        return 'keypress';
      case 'FX.setValue':
        return 'set_value';
      case 'FX.typeText':
        return 'type';
      default:
        return '';
    }
  }

  function evaluateFxActionMeta(tabId, frameId, policy, actionMeta, params) {
    if (!policy || typeof policy.classifyActionRisk !== 'function') {
      throw Object.assign(new Error('POLICY_UNAVAILABLE: Access policy is unavailable; blocking action fail-closed.'), { code: 'POLICY_UNAVAILABLE' });
    }
    const verdict = policy.classifyActionRisk(actionMeta);
    if (verdict.riskClass === 'A') {
      throw Object.assign(
        new Error(`HIGH_RISK_CLASS_A: ${verdict.reason}`),
        { code: 'HIGH_RISK_CLASS_A', riskClass: 'A', reason: verdict.reason, category: verdict.category, forceHumanTakeover: true },
      );
    }
    if (verdict.riskClass === 'B') {
      const ticketId = typeof params?.confirmationTicket === 'string' ? params.confirmationTicket : '';
      const rawFactors = params?.ticketFactors && typeof params.ticketFactors === 'object' ? params.ticketFactors : null;
      if (!ticketId || !rawFactors || typeof policy.consumeConfirmationTicket !== 'function') {
        throw Object.assign(
          new Error(`HIGH_RISK_CLASS_B_TICKET_REQUIRED: ${verdict.reason}`),
          { code: 'HIGH_RISK_CLASS_B_TICKET_REQUIRED', riskClass: 'B', reason: verdict.reason, category: verdict.category, requiresTicket: true },
        );
      }
      // Always compute authoritative docEpoch, actionKind, destination, and targetRecord
      // inside the extension from live tab/element state so caller-supplied factors cannot replay across docs or targets.
      const resolvedDestination = (() => {
        const candidate = actionMeta.destination || actionMeta.formaction || actionMeta.form?.action || actionMeta.origin || '';
        try {
          return new URL(candidate, actionMeta.origin || undefined).href;
        } catch {
          return String(candidate || actionMeta.origin || '');
        }
      })();
      const targetAnchor = String(actionMeta.id || actionMeta.name || actionMeta.role || actionMeta.tag || 'target').slice(0, 96);
      const authoritativeFactors = {
        taskId: typeof rawFactors.taskId === 'string' ? rawFactors.taskId : '',
        summaryHash: typeof rawFactors.summaryHash === 'string' ? rawFactors.summaryHash : '',
        docEpoch: getDocVersion(tabId),
        actionKind: String(actionMeta.actionKind || ''),
        destination: resolvedDestination,
        targetRecord: `fx:${tabId}:${frameId}:${actionMeta.role || 'generic'}:${targetAnchor}`,
      };
      const consumed = policy.consumeConfirmationTicket(ticketId, authoritativeFactors);
      if (!consumed?.ok) {
        throw Object.assign(
          new Error(`HIGH_RISK_CLASS_B_TICKET_REQUIRED: ${verdict.reason} (${consumed?.reason || 'invalid_ticket'})`),
          { code: 'HIGH_RISK_CLASS_B_TICKET_REQUIRED', riskClass: 'B', reason: verdict.reason, category: verdict.category, requiresTicket: true },
        );
      }
    }
    return verdict;
  }

  function sanitizeFormMetaForAction(meta, actionKind, key = '', modifiers = []) {
    if (!meta || typeof meta !== 'object') return meta;
    const isSubmitClick = (actionKind === 'click') && (
      meta.buttonType === 'submit' ||
      meta.inputType === 'submit' ||
      meta.inputType === 'image' ||
      Boolean(meta.formaction || meta.formmethod)
    );
    const isSubmitKey = (actionKind === 'keypress') && (
      (key === 'Enter' && meta.implicitSubmit !== false && !modifiers?.length) ||
      ((key === ' ' || key === 'Spacebar') && (meta.buttonType === 'submit' || meta.inputType === 'submit'))
    );
    if (isSubmitClick || isSubmitKey) return meta;
    return { ...meta, implicitSubmit: false, inForm: false, form: null, formaction: '', formmethod: '' };
  }

  async function enforceFxActionRisk(tabId, method, params = {}, frameId = 0) {
    const actionKind = fxActionKindFor(method);
    if (!actionKind) return;
    if (method === 'FX.keypress' && String(params?.key || '') === 'Escape') return;
    const policy = getAccessPolicy();
    if (method === 'FX.drag') {
      const targets = [
        params.from || { ref: params.fromRef, x: params.fromX, y: params.fromY },
        params.to || { ref: params.toRef, x: params.toX, y: params.toY },
      ];
      for (const t of targets) {
        const meta = sanitizeFormMetaForAction(await runContentOp(tabId, 'inspectActionTarget', t, frameId), 'click');
        evaluateFxActionMeta(tabId, frameId, policy, { ...meta, actionKind: 'click', method }, params);
      }
      return;
    }
    const inspectParams = {
      ...(params.ref ? { ref: params.ref } : {}),
      ...(params.target ? { target: params.target } : {}),
      ...(Number.isFinite(params.x) && Number.isFinite(params.y) ? { x: params.x, y: params.y } : {}),
      ...(method === 'FX.typeText' || method === 'FX.keypress' ? { useFocused: true, requireFocused: method === 'FX.typeText' } : {}),
    };
    const rawMeta = await runContentOp(tabId, 'inspectActionTarget', inspectParams, frameId);
    const key = method === 'FX.keypress' ? String(params?.key || '') : '';
    const meta = sanitizeFormMetaForAction(rawMeta, actionKind, key, Array.isArray(params.modifiers) ? params.modifiers : []);
    evaluateFxActionMeta(tabId, frameId, policy, { ...meta, actionKind, method, ...(key ? { key } : {}) }, params);
  }

  function assertNotBlockedGlobal() {
    if (!allowed) throw Object.assign(new Error('BROWSER_CONTROL_PAUSED: Browser control is paused in the Firefox extension.'), { code: 'BROWSER_CONTROL_PAUSED' });
    if (userCanceledLock) throw Object.assign(new Error('USER_CANCELED_LOCKED: Stopped by user; resume from the Firefox extension popup.'), { code: 'USER_CANCELED_LOCKED' });
    if (Date.now() - stoppedAt < USER_STOP_MS) throw Object.assign(new Error('USER_STOPPED: Recently stopped by user.'), { code: 'USER_STOPPED' });
    if (handoffState?.privacyCurtain === true) {
      throw Object.assign(new Error('PRIVACY_CURTAIN_ACTIVE: Sensitive user handoff is active; reading and actions are blocked until the user resumes.'), { code: 'PRIVACY_CURTAIN_ACTIVE' });
    }
  }

  async function authorizeTabAccess(tabId, sid, method, { frameId = 0 } = {}) {
    assertNotBlockedGlobal();

    const tab = await api.tabs.get(tabId).catch(() => null);
    if (!tab || tab.incognito) {
      throw Object.assign(new Error('BROWSER_TAB_NOT_FOUND: Tab does not exist or is in a private window.'), { code: 'BROWSER_TAB_NOT_FOUND' });
    }
    if (!isPermittedUrl(tab.url, method === 'FX.navigate' || method === 'FX.state')) {
      throw Object.assign(new Error(`RESTRICTED_PAGE: "${tab.url || ''}" cannot be controlled by the Firefox extension.`), { code: 'RESTRICTED_PAGE' });
    }

    const isSubframe = Number.isInteger(frameId) && frameId !== 0;
    let isCrossOrigin = false;
    if (isSubframe) {
      const frameInfo = typeof api.webNavigation?.getFrame === 'function'
        ? await api.webNavigation.getFrame({ tabId, frameId }).catch(() => null)
        : null;
      if (!frameInfo || !isPermittedUrl(frameInfo.url, false)) {
        throw Object.assign(new Error('RESTRICTED_PAGE: Subframe URL is unavailable or restricted.'), { code: 'RESTRICTED_PAGE' });
      }
      try {
        isCrossOrigin = new URL(frameInfo.url).origin !== new URL(tab.url).origin;
      } catch {
        isCrossOrigin = true;
      }
    }

    const isWrite = isWriteFxMethod(method);
    const isDownload = method === 'DSH.startAuthorizedDownload';
    await dshTabAccess.requireTab(tabId, {
      hostSessionId: sid,
      isWrite,
      isDownload,
      isSubframe,
      isCrossOrigin,
      tab,
      checkOriginAttachCap: true,
      trackOriginAttachment: true,
    });

    const prev = workingTabs.get(tabId);
    const nextInfo = {
      hostSessionId: sid,
      lastAt: Date.now(),
      docVersion: getDocVersion(tabId),
      origin: (() => { try { return new URL(tab.url).origin; } catch { return ''; } })(),
      url: tab.url || '',
      title: tab.title || '',
    };
    workingTabs.set(tabId, nextInfo);
    if (!prev) {
      refreshBadge();
      broadcastUiChange();
    }
    const label = connectedHosts.find(h => h.hostSessionId === sid)?.name
      || connectedHosts[0]?.name
      || 'Computer Use Win';
    void runContentOp(tabId, 'statusBanner', { show: true, text: `${label} 正在操作当前页面` }).catch(() => {});
    return tab;
  }

  async function listAccessibleTargets(sid) {
    const allTabs = await api.tabs.query({}).catch(() => []);
    const targetInfos = [];
    for (const tab of allTabs) {
      if (!tab || tab.incognito || !Number.isInteger(tab.id)) continue;
      if (!isPermittedUrl(tab.url, false)) continue;
      const owner = workingTabs.get(tab.id)?.hostSessionId;
      targetInfos.push({
        targetId: targetIdFor(tab.id),
        tabId: tab.id,
        windowId: tab.windowId,
        type: 'page',
        title: String(tab.title || '').slice(0, 200),
        url: String(tab.url || ''),
        active: Boolean(tab.active),
        attached: workingTabs.has(tab.id),
        leasedElsewhere: Boolean(owner && owner !== sid) || dshTabAccess.leasedElsewhere(tab.id, sid, tab.pendingUrl || tab.url),
        documentVersion: getDocVersion(tab.id),
      });
    }
    return targetInfos;
  }

  async function waitTabLoad(tabId, timeoutMs, previousUrl, start, historyStep = false) {
    // tabs.update can resolve while tabs.get still describes the old, complete
    // document. Observe the transition before issuing navigation, including
    // reloads, redirects and same-document history changes.
    let completed = false;
    let loading = false;
    let wake;
    const onUpdate = (id, info) => {
      if (id !== tabId) return;
      if (info.status === 'loading') { loading = true; completed = false; }
      if (info.status === 'complete' && loading) completed = true;
      if (info.status || info.url) wake?.();
    };
    api.tabs.onUpdated.addListener(onUpdate);
    try {
      const deadline = Date.now() + Math.max(50, Math.min(Number(timeoutMs) || 15000, 15000));
      if (start) await start();
      for (;;) {
        const tab = await api.tabs.get(tabId).catch(() => null);
        if (!tab || tab.incognito) {
          throw Object.assign(new Error('BROWSER_TAB_NOT_FOUND: Tab closed while navigating.'), { code: 'BROWSER_TAB_NOT_FOUND' });
        }
        if (tab.status === 'loading') loading = true;
        const changed = !start || tab.url !== previousUrl || completed;
        if (changed && tab.status === 'complete' && tab.url && tab.url !== 'about:blank') return tab;
        const left = deadline - Date.now();
        if (left <= 0) {
          if (historyStep && !loading && !changed && tab.status === 'complete') return null;
          throw Object.assign(new Error('BROWSER_TIMEOUT: Navigation did not finish.'), { code: 'BROWSER_TIMEOUT' });
        }
        await new Promise(resolve => {
          const timer = setTimeout(resolve, Math.min(left, 100));
          wake = () => { clearTimeout(timer); resolve(); };
        });
        wake = undefined;
      }
    } finally {
      api.tabs.onUpdated.removeListener(onUpdate);
    }
  }

  async function handleRpc(msg) {
    await initReady;
    const { id, method, params = {} } = msg;
    const hasExplicitSid = typeof msg.hostSessionId === 'string' && msg.hostSessionId.trim().length > 0;
    const sid = normalizeSid(msg.hostSessionId);
    const reply = (payload) => post({ id, ...payload });
    if (hasExplicitSid) await ensureSessionReconciled(sid);

    if (method === 'DSH.hostIdentity') {
      updateConnectedHosts(params, sid);
      if (primaryHostSessionId) await ensureSessionReconciled(primaryHostSessionId);
      return id !== undefined ? reply({ result: { ok: true } }) : undefined;
    }
    if (method === 'DSH.handoffState') {
      handoffState = params && typeof params === 'object' ? { ...params } : { active: false, privacyCurtain: false };
      const curtainOn = handoffState?.privacyCurtain === true;
      for (const buf of diagnosticsByTab.values()) buf.setPrivacyCurtain?.(curtainOn);
      getDiagnosticsLib()?.setPrivacyCurtain?.(curtainOn);
      broadcastUiChange();
      api.runtime.sendMessage({ type: 'handoff-state-changed', state: handoffState }).catch(() => {});
      return id !== undefined ? reply({ result: { ok: true } }) : undefined;
    }
    if (method === 'DSH.workflowsCatalog' || method === 'DSH.workflowsUpdated' || method === 'DSH.workflowsSync') {
      if (Array.isArray(params?.workflows)) hostWorkflows = params.workflows.slice(0, 64);
      broadcastUiChange();
      return id !== undefined ? reply({ result: { ok: true } }) : undefined;
    }

    try {
      let result;
      switch (method) {
        case 'Browser.getVersion': {
          result = {
            protocolVersion: 'webext-0.2.0',
            product: 'Firefox',
            revision: '',
            userAgent: navigator.userAgent,
            jsVersion: '',
            transport: 'webext',
          };
          break;
        }
        case 'Target.setDiscoverTargets': {
          result = {};
          break;
        }
        case 'Target.getTargets': {
          assertNotBlockedGlobal();
          result = { targetInfos: await listAccessibleTargets(sid) };
          break;
        }
        case 'Target.getTargetInfo': {
          assertNotBlockedGlobal();
          const tabId = tabIdFromTargetId(params.targetId);
          const tab = Number.isInteger(tabId) ? await api.tabs.get(tabId).catch(() => null) : null;
          if (!tab || tab.incognito) throw Object.assign(new Error('BROWSER_TAB_NOT_FOUND: Target tab not found.'), { code: 'BROWSER_TAB_NOT_FOUND' });
          if (!isPermittedUrl(tab.url, false)) {
            throw Object.assign(new Error('RESTRICTED_PAGE: Target tab URL is restricted.'), { code: 'RESTRICTED_PAGE' });
          }
          result = {
            targetInfo: {
              targetId: targetIdFor(tab.id),
              tabId: tab.id,
              type: 'page',
              title: String(tab.title || '').slice(0, 200),
              url: String(tab.url || ''),
              attached: workingTabs.has(tab.id),
              documentVersion: getDocVersion(tab.id),
            },
          };
          break;
        }
        case 'Target.createTarget': {
          assertNotBlockedGlobal();
          const targetUrl = typeof params.url === 'string' && params.url.trim() ? params.url.trim() : 'about:blank';
          if (!isPermittedUrl(targetUrl, true)) {
            throw Object.assign(new Error(`RESTRICTED_PAGE: Refused to open "${targetUrl}".`), { code: 'RESTRICTED_PAGE' });
          }
          const created = await api.tabs.create({ url: targetUrl, active: params.background !== true });
          if (!created || !Number.isInteger(created.id)) {
            throw new Error('Failed to create Firefox tab');
          }
          dshTabAccess.created?.(created.id, sid);
          bumpDocVersion(created.id);
          let latest = created;
          let timedOut = false;
          if (targetUrl !== 'about:blank') {
            try {
              latest = await waitTabLoad(created.id, params.timeoutMs);
            } catch (error) {
              if (error.code !== 'BROWSER_TIMEOUT') throw error;
              // Ownership has already been registered. Keep the handle usable
              // for inspection or close instead of inviting a duplicate open.
              timedOut = true;
              latest = await api.tabs.get(created.id).catch(() => created);
            }
          }
          result = {
            targetId: targetIdFor(created.id),
            ...(timedOut ? { timedOut: true } : {}),
            tabId: created.id,
            url: timedOut && latest?.url === 'about:blank' ? targetUrl : latest?.url || targetUrl,
            title: latest?.title || '',
            documentVersion: getDocVersion(created.id),
          };
          break;
        }
        case 'Target.activateTarget':
        case 'DSH.focusTab': {
          const tabId = tabIdFromTargetId(params.targetId ?? params.tabId);
          if (!Number.isInteger(tabId)) throw new Error('INVALID_ARGUMENTS: targetId/tabId required');
          const tab = await authorizeTabAccess(tabId, sid, method);
          await api.tabs.update(tabId, { active: true });
          if (Number.isInteger(tab.windowId)) {
            await api.windows.update(tab.windowId, { focused: true }).catch(() => {});
          }
          result = { ok: true, focused: true, tabId };
          break;
        }
        case 'Target.closeTarget': {
          assertNotBlockedGlobal();
          const tabId = tabIdFromTargetId(params.targetId ?? params.tabId);
          if (!Number.isInteger(tabId)) throw new Error('INVALID_ARGUMENTS: targetId required');
          const isOwnedClosable = typeof dshTabAccess.isClosableOwnedTab === 'function'
            ? dshTabAccess.isClosableOwnedTab(tabId, sid)
            : dshTabAccess.isOwnedTab?.(tabId, sid);
          if (!isOwnedClosable) {
            throw Object.assign(
              new Error('USER_TAB_CLOSE_FORBIDDEN: Computer Use Win must never close a user-opened tab.'),
              { code: 'USER_TAB_CLOSE_FORBIDDEN' },
            );
          }
          const liveTab = await api.tabs.get(tabId).catch(() => null);
          if (!liveTab) {
            clearTabWorking(tabId);
            dshTabAccess.closed?.(tabId);
            result = { success: true };
            break;
          }
          if (liveTab.incognito) {
            throw Object.assign(
              new Error('USER_TAB_CLOSE_FORBIDDEN: Computer Use Win must never close a private tab.'),
              { code: 'USER_TAB_CLOSE_FORBIDDEN' },
            );
          }
          await api.tabs.remove(tabId);
          clearTabWorking(tabId);
          dshTabAccess.closed?.(tabId);
          result = { success: true };
          break;
        }
        case 'Target.detachFromTarget': {
          const tabId = tabIdFromTargetId(params.targetId ?? params.tabId);
          if (Number.isInteger(tabId)) {
            clearTabWorking(tabId);
            dshTabAccess.detached?.(tabId);
          }
          result = {};
          break;
        }
        case 'DSH.requestTabBorrow': {
          assertNotBlockedGlobal();
          if (typeof dshTabAccess.requestTabBorrow === 'function') {
            const rawTabs = Array.isArray(params?.tabs) ? params.tabs : [];
            for (const item of rawTabs) {
              const tId = tabIdFromTargetId(item?.tabId ?? item?.targetId);
              if (Number.isInteger(tId)) {
                const t = await api.tabs.get(tId).catch(() => null);
                if (!t || t.incognito || !isPermittedUrl(t.url, false)) {
                  throw Object.assign(new Error('RESTRICTED_PAGE: Cannot borrow a private or restricted Firefox tab.'), { code: 'RESTRICTED_PAGE' });
                }
              }
            }
            result = await dshTabAccess.requestTabBorrow({ ...params, hostSessionId: sid });
          } else {
            result = { ok: false, error: 'UNSUPPORTED' };
          }
          break;
        }
        case 'DSH.returnTaskTabs': {
          if (typeof dshTabAccess.returnTaskTabs === 'function') {
            let resolvedTabIds = undefined;
            const rawHandles = [
              ...(Array.isArray(params?.tabIds) ? params.tabIds : []),
              ...(Array.isArray(params?.targetIds) ? params.targetIds : []),
            ];
            if (rawHandles.length) {
              resolvedTabIds = [];
              for (const h of rawHandles) {
                const parsed = tabIdFromTargetId(h);
                if (Number.isInteger(parsed) && parsed > 0) resolvedTabIds.push(parsed);
              }
            }
            result = await dshTabAccess.returnTaskTabs({
              hostSessionId: sid,
              taskId: typeof params?.taskId === 'string' ? params.taskId : undefined,
              tabIds: resolvedTabIds,
            });
            const returnedTabIds = Array.isArray(result?.returnedTabIds) ? result.returnedTabIds : [];
            for (const returnedId of returnedTabIds) clearTabWorking(returnedId);
            if (returnedTabIds.length) {
              emit('DSH.tabBorrowChanged', {
                action: 'returned',
                tabIds: returnedTabIds,
                hostSessionId: sid,
                ...(typeof params?.taskId === 'string' && params.taskId ? { taskId: params.taskId } : {}),
              });
            }
            broadcastUiChange();
          } else {
            result = { ok: true, returnedTabIds: [] };
          }
          break;
        }
        case 'DSH.diagnosticsSummary': {
          const tabId = tabIdFromTargetId(params.targetId ?? params.tabId);
          const buf = Number.isInteger(tabId) ? getDiagBuffer(tabId) : null;
          const curtainOn = handoffState?.privacyCurtain === true;
          result = {
            ok: true,
            transport: 'webext',
            product: 'Firefox',
            version: api.runtime.getManifest().version || '0.2.0',
            state: effectiveState(),
            connectedHosts,
            workingTabs: workingTabs.size,
            privacyCurtain: curtainOn,
            summary: curtainOn ? null : (buf?.getSummary?.() ?? null),
          };
          break;
        }
        case 'DSH.userSharedContext': {
          assertNotBlockedGlobal();
          const items = contextInboxConfirmed.splice(0, contextInboxConfirmed.length);
          result = { ok: true, items };
          break;
        }
        case 'DSH.findInLibrary': {
          assertNotBlockedGlobal();
          if (globalThis.dshLibraryRequests?.handle) {
            result = await globalThis.dshLibraryRequests.handle(params, () => Boolean(allowed && port && handoffState?.privacyCurtain !== true));
          } else {
            result = { status: 'unavailable' };
          }
          break;
        }
        case 'DSH.startAuthorizedDownload': {
          assertNotBlockedGlobal();
          if (!(await api.permissions.contains({ permissions: ['downloads'] }))) {
            throw Object.assign(new Error('PERMISSION_REQUIRED: downloads permission is not granted in Firefox extension.'), { code: 'PERMISSION_REQUIRED' });
          }
          const tabId = tabIdFromTargetId(params.targetId ?? params.tabId);
          if (!Number.isInteger(tabId)) {
            throw Object.assign(new Error('INVALID_ARGUMENTS: targetId/tabId is required for authorized download.'), { code: 'INVALID_ARGUMENTS' });
          }
          const tab = await authorizeTabAccess(tabId, sid, method);
          const dlUrl = String(params.url || '').trim();
          if (!isPermittedUrl(dlUrl)) throw Object.assign(new Error('INVALID_ARGUMENTS: permitted http/https url required'), { code: 'INVALID_ARGUMENTS' });
          let dlOrigin = '', tabOrigin = '';
          try { dlOrigin = new URL(dlUrl).origin; tabOrigin = new URL(tab.url).origin; } catch {}
          if (!dlOrigin || !tabOrigin || dlOrigin !== tabOrigin) {
            throw Object.assign(new Error('DOWNLOAD_ORIGIN_MISMATCH: authorized download URL must match the approved tab origin.'), { code: 'DOWNLOAD_ORIGIN_MISMATCH' });
          }
          let safeFilename;
          if (typeof params.filename === 'string' && params.filename.trim()) {
            const cleaned = params.filename.trim().replaceAll('\\', '/');
            if (cleaned.startsWith('/') || /^[a-z]:/i.test(cleaned) || cleaned.includes('..') || /[\x00-\x1f<>:"|?*]/.test(cleaned)) {
              throw Object.assign(new Error('INVALID_ARGUMENTS: unsafe download filename.'), { code: 'INVALID_ARGUMENTS' });
            }
            if (isDangerousDownloadPath(cleaned)) {
              throw Object.assign(new Error('HIGH_RISK_DOWNLOAD_BLOCKED: executable or script download blocked.'), { code: 'HIGH_RISK_DOWNLOAD_BLOCKED' });
            }
            safeFilename = cleaned;
          } else {
            try {
              const pathname = new URL(dlUrl).pathname;
              if (isDangerousDownloadPath(pathname)) {
                throw Object.assign(new Error('HIGH_RISK_DOWNLOAD_BLOCKED: executable or script download blocked.'), { code: 'HIGH_RISK_DOWNLOAD_BLOCKED' });
              }
            } catch (err) {
              if (err?.code === 'HIGH_RISK_DOWNLOAD_BLOCKED') throw err;
            }
          }
          bindDownloadsListeners();
          const dlId = await api.downloads.download({
            url: dlUrl,
            ...(safeFilename ? { filename: safeFilename } : {}),
            saveAs: false,
          });
          const derivedName = safeFilename || (() => {
            try {
              const seg = new URL(dlUrl).pathname.split('/').filter(Boolean).pop() || '';
              return decodeURIComponent(seg).slice(0, 200);
            } catch { return ''; }
          })();
          let record = null;
          try {
            record = globalThis.dshDownloadTracker?.registerAuthorizedDownload?.({
              taskId: typeof params.taskId === 'string' && params.taskId.trim() ? params.taskId.trim() : 'default',
              tabId,
              chromeDownloadId: dlId,
              suggestedFilename: derivedName || undefined,
              hostSessionId: sid,
            }) ?? null;
          } catch {}
          if (record) emitDownloadUpdate(record, sid);
          result = { ok: true, downloadId: dlId, ...(record ? { record } : {}) };
          break;
        }
        case 'FX.navigate': {
          const tabId = tabIdFromTargetId(params.targetId ?? params.tabId);
          const url = String(params.url || '').trim();
          if (!Number.isInteger(tabId) || !isPermittedUrl(url)) {
            throw Object.assign(new Error('INVALID_ARGUMENTS: valid tabId and http/https url required'), { code: 'INVALID_ARGUMENTS' });
          }
          const previous = await authorizeTabAccess(tabId, sid, method);
          if (previous.status === 'complete' && url === previous.url && url.includes('#')) {
            result = { ok: true, unchanged: true, tabId, url, title: previous.title || '', documentVersion: getDocVersion(tabId) };
            break;
          }
          const updated = await waitTabLoad(tabId, params.timeoutMs, previous.url,
            () => api.tabs.update(tabId, { url }));
          bumpDocVersion(tabId);
          result = { ok: true, tabId, url: updated?.url || url, title: updated?.title || '', documentVersion: getDocVersion(tabId) };
          break;
        }
        case 'FX.reload': {
          const tabId = tabIdFromTargetId(params.targetId ?? params.tabId);
          if (!Number.isInteger(tabId)) throw new Error('INVALID_ARGUMENTS: tabId required');
          const previous = await authorizeTabAccess(tabId, sid, method);
          const updated = await waitTabLoad(tabId, 15000, previous.url,
            () => api.tabs.reload(tabId, { bypassCache: params.ignoreCache === true }));
          bumpDocVersion(tabId);
          result = { ok: true, tabId, url: updated?.url || '', title: updated?.title || '', documentVersion: getDocVersion(tabId) };
          break;
        }
        case 'FX.history': {
          const tabId = tabIdFromTargetId(params.targetId ?? params.tabId);
          if (!Number.isInteger(tabId)) throw new Error('INVALID_ARGUMENTS: tabId required');
          const previous = await authorizeTabAccess(tabId, sid, method);
          const delta = Number(params.delta) || -1;
          const updated = await waitTabLoad(tabId, params.timeoutMs ?? 10000, previous.url,
            () => delta < 0 ? api.tabs.goBack(tabId) : api.tabs.goForward(tabId), true);
          if (!updated) {
            result = { ok: true, unchanged: true, tabId, url: previous.url, title: previous.title || '', documentVersion: getDocVersion(tabId) };
            break;
          }
          bumpDocVersion(tabId);
          result = { ok: true, tabId, url: updated?.url || '', title: updated?.title || '', documentVersion: getDocVersion(tabId) };
          break;
        }
        case 'FX.screenshot': {
          const tabId = tabIdFromTargetId(params.targetId ?? params.tabId);
          if (!Number.isInteger(tabId)) throw new Error('INVALID_ARGUMENTS: tabId required');
          const tab = await authorizeTabAccess(tabId, sid, method);
          const format = params.format === 'jpeg' ? 'jpeg' : 'png';
          const quality = format === 'jpeg' ? (Number(params.quality) || 85) : undefined;
          let dataUrl = '';
          try {
            if (typeof api.tabs.captureTab === 'function') {
              dataUrl = await api.tabs.captureTab(tabId, { format, ...(quality ? { quality } : {}) });
            } else {
              if (!tab.active) await api.tabs.update(tabId, { active: true });
              dataUrl = await api.tabs.captureVisibleTab(tab.windowId, { format, ...(quality ? { quality } : {}) });
            }
          } catch (capErr) {
            const rawMsg = String(capErr?.message || capErr || '');
            if (/activeTab|host permission|<all_urls>/i.test(rawMsg)) {
              throw Object.assign(
                new Error('PERMISSION_REQUIRED: Firefox requires site access permission (or clicking the Computer Use Win extension toolbar button on this tab) to capture tab screenshots.'),
                { code: 'PERMISSION_REQUIRED' },
              );
            }
            throw capErr;
          }
          const base64 = String(dataUrl || '').replace(/^data:image\/[a-z]+;base64,/, '');
          const st = await runContentOp(tabId, 'state', {}).catch(() => null);
          result = {
            data: base64,
            format,
            viewport: st?.viewport || null,
            url: tab.url || '',
            title: tab.title || '',
          };
          break;
        }
        case 'FX.frames': {
          const tabId = tabIdFromTargetId(params.targetId ?? params.tabId);
          if (!Number.isInteger(tabId)) throw new Error('INVALID_ARGUMENTS: tabId required');
          await authorizeTabAccess(tabId, sid, method);
          const allFrames = typeof api.webNavigation?.getAllFrames === 'function'
            ? (await api.webNavigation.getAllFrames({ tabId }).catch(() => [])) || []
            : [{ frameId: 0, parentFrameId: -1, url: (await api.tabs.get(tabId)).url }];
          result = {
            frames: allFrames
              .filter(f => isPermittedUrl(f.url, true))
              .map(f => ({ frameId: f.frameId, parentFrameId: f.parentFrameId, url: f.url })),
          };
          break;
        }
        case 'FX.state':
        case 'FX.outline':
        case 'FX.content':
        case 'FX.find':
        case 'FX.click':
        case 'FX.doubleClick':
        case 'FX.move':
        case 'FX.drag':
        case 'FX.setValue':
        case 'FX.typeText':
        case 'FX.keypress':
        case 'FX.scroll':
        case 'FX.focus':
        case 'FX.expect':
        case 'FX.settle': {
          const tabId = tabIdFromTargetId(params.targetId ?? params.tabId);
          if (!Number.isInteger(tabId)) throw new Error('INVALID_ARGUMENTS: targetId/tabId required');
          const frameId = Number.isInteger(params.frameId) ? params.frameId : 0;
          await authorizeTabAccess(tabId, sid, method, { frameId });
          if (Number.isInteger(params.expectedDocVersion) && params.expectedDocVersion > 0 && params.expectedDocVersion !== getDocVersion(tabId)) {
            throw Object.assign(new Error('STALE_REF: Document navigated since element reference was captured; run snapshot or find again.'), { code: 'STALE_REF' });
          }
          await enforceFxActionRisk(tabId, method, params, frameId);
          const op = method.slice(3);
          const contentRes = await runContentOp(tabId, op, params, frameId);
          result = (contentRes && typeof contentRes === 'object' && !Array.isArray(contentRes))
            ? { ...contentRes, documentVersion: getDocVersion(tabId) }
            : contentRes;
          break;
        }
        case 'FX.batch': {
          const tabId = tabIdFromTargetId(params.targetId ?? params.tabId);
          if (!Number.isInteger(tabId)) throw new Error('INVALID_ARGUMENTS: targetId/tabId required');
          const steps = Array.isArray(params.steps) ? params.steps : [];
          if (!steps.length || steps.length > 30) throw new Error('INVALID_ARGUMENTS: steps must contain 1..30 items');
          const baseFrameId = Number.isInteger(params.frameId) ? params.frameId : 0;
          const out = [];
          for (let i = 0; i < steps.length; i += 1) {
            const st = steps[i];
            if (!st || typeof st.op !== 'string' || !BATCH_ALLOWED_OPS.has(st.op)) {
              throw Object.assign(new Error(`UNSUPPORTED_OPERATION: step ${i + 1} op "${String(st?.op || '')}" is not permitted in FX.batch`), { code: 'UNSUPPORTED_OPERATION' });
            }
            const stepFrameId = Number.isInteger(st.frameId) ? st.frameId : baseFrameId;
            // Re-verify pause/stop/privacyCurtain/tab/subframe authorization before every step.
            await authorizeTabAccess(tabId, sid, `FX.${st.op}`, { frameId: stepFrameId });
            if (Number.isInteger(st.params?.expectedDocVersion) && st.params.expectedDocVersion > 0 && st.params.expectedDocVersion !== getDocVersion(tabId)) {
              throw Object.assign(new Error('STALE_REF: Document navigated since element reference was captured; run snapshot or find again.'), { code: 'STALE_REF' });
            }
            await enforceFxActionRisk(tabId, `FX.${st.op}`, st.params || {}, stepFrameId);
            const stepRes = await runContentOp(tabId, st.op, st.params || {}, stepFrameId);
            out.push({ step: i + 1, op: st.op, result: stepRes });
            if (st.op === 'expect' && stepRes?.passed === false) {
              throw Object.assign(new Error(`EXPECT_FAILED: stopped at step ${i + 1}`), { code: 'EXPECT_FAILED' });
            }
          }
          result = { ok: true, results: out };
          break;
        }
        default:
          throw Object.assign(new Error(`UNSUPPORTED_OPERATION: "${method}" is not supported by Firefox WebExtension connector.`), { code: 'UNSUPPORTED_OPERATION' });
      }
      if (id !== undefined) reply({ result });
    } catch (err) {
      const code = err?.code || 'FX_ERROR';
      const message = String(err?.message || err || 'Unknown Firefox extension error');
      if (id !== undefined) {
        reply({ error: { code, message } });
      }
    }
  }

  async function handleNativeMessage(msg) {
    await initReady;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'state') {
      const topDiag = (msg.stage || msg.reason || msg.errorCode || msg.win32Error !== undefined || msg.host)
        ? {
            state: msg.state,
            ...(msg.stage ? { stage: msg.stage } : {}),
            ...(msg.reason ? { reason: msg.reason } : {}),
            ...(msg.errorCode ? { errorCode: msg.errorCode } : {}),
            ...(msg.win32Error !== undefined ? { win32Error: msg.win32Error } : {}),
            ...(typeof msg.elevated === 'boolean' ? { elevated: msg.elevated } : {}),
            ...(msg.host ? { host: msg.host } : {}),
          }
        : null;
      hostDiag = msg.diag || topDiag || hostDiag;
      if (typeof msg.hostSessionId === 'string' && msg.hostSessionId.trim()) {
        primaryHostSessionId = msg.hostSessionId.trim().slice(0, 128);
        await ensureSessionReconciled(primaryHostSessionId);
      }
      if (msg.state === 'connected') {
        retryMs = 1000;
        dshBrowserTools.reconnectWhen(false);
        setState('connected');
        notifyReconnectWaiters('connected');
      } else if (msg.state === 'waiting') {
        clearConnectedHosts();
        setState('waiting', msg.error || '');
      } else {
        clearConnectedHosts();
        clearAllWorking();
        setState('off', msg.error || '');
      }
      return;
    }
    if (typeof msg.method === 'string') {
      await handleRpc(msg);
    }
  }

  function buildStatusPayload() {
    const manifest = api.runtime.getManifest();
    const policy = getAccessPolicy();
    const policySnap = policy?.getPolicy?.() ?? { mode: 'balanced', trustedOrigins: [] };
    const sid = primaryHostSessionId || 'default';
    const circuit = policy?.getCircuitState?.(sid) || null;
    const s = effectiveState();
    return {
      state: s,
      allowed,
      version: manifest.version || '0.2.0',
      product: 'Firefox',
      browserProduct: 'Firefox',
      profileTag: profile,
      transport: 'webext',
      tabs: [...workingTabs.keys()],
      error: hostError,
      hostDiag,
      userCanceledLock,
      policyMode: policySnap.mode || 'balanced',
      effectiveMode: policy?.getEffectiveMode?.(sid) || policySnap.mode || 'balanced',
      circuit,
      circuitBreaker: circuit,
      connectedHosts,
      connectedHostsOverflow,
      handoff: handoffState,
      recording: null,
    };
  }

  async function buildCompanionStatus() {
    const base = buildStatusPayload();
    const policy = getAccessPolicy();
    const borrowed = dshTabAccess.listBorrowedTabs?.() ?? [];
    const pendingBorrows = dshTabAccess.listPendingBorrows?.() ?? [];
    const firstWorkingTab = [...workingTabs.keys()][0];
    return {
      ...base,
      ok: true,
      policy: policy?.getPolicy?.() ?? { mode: base.policyMode, trustedOrigins: [] },
      borrowedTabs: borrowed,
      pendingBorrows,
      borrowPending: pendingBorrows,
      workflows: hostWorkflows,
      contextInbox: [...contextInboxPending.values()],
      contextInboxCount: contextInboxPending.size,
      downloads: globalThis.dshDownloadTracker?.listRecords?.() ?? [],
      diagnostics: Number.isInteger(firstWorkingTab) ? getDiagBuffer(firstWorkingTab)?.getSummary?.() ?? null : null,
      pendingConfirmation: null,
      activeTabDiverged: false,
      activeTabId,
    };
  }

  const TRUSTED_UI_TYPES = new Set([
    'status', 'reconnect-now', 'companion-status', 'focusWorkingTab',
    'allow', 'resume-after-cancel', 'stop',
    'start-recording', 'stop-recording',
    'policy-get', 'policy-set-mode', 'policy-add-trusted-origin',
    'policy-revoke-trusted-origin', 'policy-revoke-all-trusted-origins',
    'policy-reset-circuit-breaker',
    'tab-borrow-list', 'tab-borrow-approve', 'tab-borrow-deny', 'tab-borrow-return',
    'handoff-get', 'handoff-action',
    'context-inbox-list', 'context-inbox-send', 'context-inbox-discard',
    'downloads-list', 'diagnostics-get',
  ]);

  async function handleUiMessage(message, sender) {
    await initReady;
    const popupUrl = api.runtime.getURL('popup.html');
    const panelUrl = api.runtime.getURL('library.html');
    const senderUrl = String(sender?.url || '');
    const frameOk = sender?.frameId === undefined || sender?.frameId === 0;
    const isExtensionUiUrl = senderUrl.startsWith(popupUrl) || senderUrl.startsWith(panelUrl);
    if (sender?.id !== api.runtime.id || !frameOk || !isExtensionUiUrl || sender?.tab) {
      return { ok: false, error: 'UNTRUSTED_SENDER' };
    }
    const policy = getAccessPolicy();
    switch (message.type) {
      case 'status':
        return buildStatusPayload();
      case 'companion-status':
        return await buildCompanionStatus();
      case 'allow':
        await setAllowed(Boolean(message.value));
        return buildStatusPayload();
      case 'stop':
        await userStop(senderUrl.startsWith(popupUrl) ? 'popup' : 'side_panel');
        return buildStatusPayload();
      case 'resume-after-cancel':
        await persistUserCanceledLock(false);
        dshTabAccess.setCanceledByUserLock?.(false);
        refreshBadge();
        if (allowed && !port) connect();
        return buildStatusPayload();
      case 'start-recording':
      case 'stop-recording':
        return { ok: false, error: 'WORKFLOW_RECORDING_UNSUPPORTED: Workflow recording is not yet supported on the Firefox WebExtension connector.' };
      case 'reconnect-now': {
        if (!allowed) return { ...buildStatusPayload(), ok: false, connected: false, error: 'BROWSER_CONTROL_PAUSED' };
        if (userCanceledLock) return { ...buildStatusPayload(), ok: false, connected: false, error: 'USER_CANCELED_LOCKED' };
        retryMs = 1000;
        if (port && (state === 'connected' || state === 'working')) {
          return { ...buildStatusPayload(), ok: true, connected: true };
        }
        const waiter = new Promise((resolve) => {
          const timer = setTimeout(() => { reconnectWaiters.delete(done); resolve('timeout'); }, 800);
          const done = (r) => { clearTimeout(timer); reconnectWaiters.delete(done); resolve(r); };
          reconnectWaiters.add(done);
        });
        if (port) {
          if (!post({ type: 'reconnect-now' })) {
            const old = port; port = null;
            try { old.disconnect(); } catch {}
            connect();
          }
        } else {
          connect();
        }
        await waiter;
        const payload = buildStatusPayload();
        const connected = Boolean(port && (payload.state === 'connected' || payload.state === 'working'));
        return { ...payload, ok: connected, connected };
      }
      case 'focusWorkingTab': {
        const targetId = Number.isInteger(message.tabId) ? message.tabId : [...workingTabs.keys()][0];
        if (!Number.isInteger(targetId)) return { ok: false, error: 'NO_WORKING_TAB' };
        const tab = await api.tabs.update(targetId, { active: true }).catch(() => null);
        if (!tab) return { ok: false, error: 'TAB_FOCUS_FAILED' };
        if (Number.isInteger(tab.windowId)) await api.windows.update(tab.windowId, { focused: true }).catch(() => {});
        return { ok: true, focused: true, tabId: targetId };
      }
      case 'policy-get':
        return {
          ok: true,
          policy: policy?.getPolicy?.() ?? { mode: 'balanced', trustedOrigins: [] },
          effectiveMode: policy?.getEffectiveMode?.(primaryHostSessionId || 'default') || 'balanced',
          circuit: policy?.getCircuitState?.(primaryHostSessionId || 'default') || null,
        };
      case 'policy-set-mode':
        if (policy?.setMode) await policy.setMode(message.mode);
        if (message.mode === 'strict') dshTabAccess.revokeOriginGrant?.({});
        broadcastUiChange();
        return { ok: true, policy: policy?.getPolicy?.() };
      case 'policy-add-trusted-origin': {
        const entry = policy?.addTrustedOrigin
          ? await policy.addTrustedOrigin(message.origin, { ttlMs: message.ttlMs })
          : null;
        broadcastUiChange();
        return { ok: true, entry, policy: policy?.getPolicy?.() };
      }
      case 'policy-revoke-trusted-origin':
        if (policy?.revokeTrustedOrigin) await policy.revokeTrustedOrigin(message.origin);
        broadcastUiChange();
        return { ok: true, policy: policy?.getPolicy?.() };
      case 'policy-revoke-all-trusted-origins':
        if (policy?.revokeAllTrustedOrigins) await policy.revokeAllTrustedOrigins();
        broadcastUiChange();
        return { ok: true, policy: policy?.getPolicy?.() };
      case 'policy-reset-circuit-breaker': {
        const targetSid = typeof message.hostSessionId === 'string' && message.hostSessionId.trim()
          ? message.hostSessionId.trim()
          : (primaryHostSessionId || 'default');
        if (policy?.resetCircuitBreaker) await policy.resetCircuitBreaker(targetSid);
        broadcastUiChange();
        return {
          ok: true,
          circuitBreaker: policy?.getCircuitState?.(targetSid) || null,
          policy: policy?.getPolicy?.(),
        };
      }
      case 'tab-borrow-list':
        return {
          ok: true,
          borrowedTabs: dshTabAccess.listBorrowedTabs?.() ?? [],
          pendingBorrows: dshTabAccess.listPendingBorrows?.() ?? [],
        };
      case 'tab-borrow-approve': {
        if (typeof message.requestId !== 'string' || (message.tabIds !== undefined && !Array.isArray(message.tabIds))) {
          return { ok: false, error: 'INVALID_SCHEMA' };
        }
        const res = (await dshTabAccess.approveTabBorrow?.({ requestId: message.requestId, tabIds: message.tabIds }, sender)) ?? { ok: false };
        if (res?.ok && Array.isArray(res.approvedTabIds) && res.approvedTabIds.length) {
          emit('DSH.tabBorrowChanged', {
            action: 'borrowed',
            tabIds: res.approvedTabIds,
            hostSessionId: normalizeSid(res.hostSessionId),
            ...(typeof res.taskId === 'string' && res.taskId ? { taskId: res.taskId } : {}),
          });
        }
        broadcastUiChange();
        return res;
      }
      case 'tab-borrow-deny': {
        if (typeof message.requestId !== 'string') return { ok: false, error: 'INVALID_SCHEMA' };
        const res = (await dshTabAccess.denyTabBorrow?.({ requestId: message.requestId }, sender)) ?? { ok: false };
        broadcastUiChange();
        return res;
      }
      case 'tab-borrow-return': {
        const ownerByTabId = new Map(
          (dshTabAccess.listBorrowedTabs?.() ?? []).map(item => [item.tabId, normalizeSid(item.hostSessionId)]),
        );
        const explicitSid = typeof message.hostSessionId === 'string' && message.hostSessionId.trim()
          ? normalizeSid(message.hostSessionId)
          : undefined;
        const res = (await dshTabAccess.returnTaskTabs?.({
          ...(explicitSid ? { hostSessionId: message.hostSessionId } : {}),
          taskId: typeof message.taskId === 'string' ? message.taskId : undefined,
          tabIds: Array.isArray(message.tabIds) ? message.tabIds : undefined,
        })) ?? { ok: true, returnedTabIds: [] };
        const returnedBySid = new Map();
        for (const tabId of res?.returnedTabIds ?? []) {
          const ownerSid = ownerByTabId.get(tabId) ?? explicitSid ?? '';
          let list = returnedBySid.get(ownerSid);
          if (!list) { list = []; returnedBySid.set(ownerSid, list); }
          list.push(tabId);
          clearTabWorking(tabId);
        }
        for (const [ownerSid, tabIds] of returnedBySid.entries()) {
          if (!tabIds.length) continue;
          emit('DSH.tabBorrowChanged', {
            action: 'returned',
            tabIds,
            ...(ownerSid ? { hostSessionId: ownerSid } : {}),
          });
        }
        broadcastUiChange();
        return res;
      }
      case 'handoff-get':
        return { ok: true, handoff: handoffState };
      case 'handoff-action': {
        const op = String(message.op || '');
        const delivered = emit('DSH.handoffAction', {
          handoffId: message.handoffId,
          revision: message.revision,
          op,
          source: senderUrl.startsWith(popupUrl) ? 'popup' : 'sidepanel',
          at: Date.now(),
        });
        return { ok: delivered || op === 'stop', delivered };
      }
      case 'context-inbox-list':
        return { ok: true, items: [...contextInboxPending.values()] };
      case 'context-inbox-send': {
        const item = contextInboxPending.get(message.id);
        if (!item) return { ok: false, error: 'CONTEXT_ITEM_NOT_FOUND' };
        const shared = { ...item, text: String(item.text || '').slice(0, MAX_SHARED_CONTEXT_CHARS), untrustedPageText: true, sharedAt: Date.now() };
        if (!emit('DSH.userSharedContext', shared)) return { ok: false, error: 'DSH_DISCONNECTED' };
        contextInboxPending.delete(message.id);
        contextInboxConfirmed.push(shared);
        api.runtime.sendMessage({ type: 'context-inbox-changed' }).catch(() => {});
        return { ok: true, shared };
      }
      case 'context-inbox-discard':
        contextInboxPending.delete(message.id);
        api.runtime.sendMessage({ type: 'context-inbox-changed' }).catch(() => {});
        return { ok: true };
      case 'downloads-list':
        return { ok: true, records: globalThis.dshDownloadTracker?.listRecords?.() ?? [] };
      case 'diagnostics-get': {
        const tabId = Number.isInteger(message.tabId) ? message.tabId : [...workingTabs.keys()][0];
        return {
          ok: true,
          summary: {
            category: state === 'connected' || state === 'working' ? 'healthy' : (state === 'waiting' ? 'waiting_for_host' : 'native_host_disconnected'),
            state: effectiveState(),
            transport: 'webext',
            product: 'Firefox',
            version: api.runtime.getManifest().version || '0.2.0',
            hostDiag,
            connectedHosts,
            buffer: Number.isInteger(tabId) ? getDiagBuffer(tabId)?.getSummary?.() ?? null : null,
          },
        };
      }
      default:
        return { ok: false, error: 'INVALID_SCHEMA' };
    }
  }

  api.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message !== 'object' || !TRUSTED_UI_TYPES.has(message.type)) return false;
    handleUiMessage(message, sender).then(
      (res) => sendResponse(res),
      (err) => sendResponse({ ok: false, error: err?.code || err?.message || 'UI_ERROR' }),
    );
    return true;
  });

  api.tabs.onRemoved.addListener((tabId) => {
    clearTabWorking(tabId);
    docVersions.delete(tabId);
    targetIds.delete(tabId);
    diagnosticsByTab.delete(tabId);
    if (activeTabId === tabId) activeTabId = null;
    emit('Target.targetDestroyed', { targetId: `fx-tab-${tabId}` });
  });

  api.tabs.onActivated.addListener((info) => {
    activeTabId = info.tabId;
  });

  api.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.url || changeInfo.status === 'loading') {
      bumpDocVersion(tabId);
    }
    if (workingTabs.has(tabId) && changeInfo.url) {
      const prev = workingTabs.get(tabId);
      const nextOrigin = (() => { try { return new URL(changeInfo.url).origin; } catch { return ''; } })();
      if (!isPermittedUrl(changeInfo.url) || (prev?.origin && nextOrigin && prev.origin !== nextOrigin && !dshTabAccess.isOwnedTab?.(tabId, prev.hostSessionId))) {
        clearTabWorking(tabId);
      }
    }
    if (tab && !tab.incognito && allowed && !userCanceledLock && handoffState?.privacyCurtain !== true && (changeInfo.title || changeInfo.url) && isPermittedUrl(tab.url, false)) {
      emit('Target.targetInfoChanged', {
        targetInfo: {
          targetId: targetIdFor(tabId),
          tabId,
          type: 'page',
          title: String(tab.title || '').slice(0, 200),
          url: String(tab.url || ''),
          attached: workingTabs.has(tabId),
          documentVersion: getDocVersion(tabId),
        },
      });
    }
  });

  // Initialize persisted state, shared managers, and native connection.
  const initReady = (async () => {
    try {
      const stored = await api.storage.local.get(['allowed', 'profileId']);
      allowed = stored.allowed !== false;
      if (typeof stored.profileId === 'string' && stored.profileId) {
        profile = stored.profileId;
      } else {
        profile = `fx-${crypto.randomUUID ? crypto.randomUUID().slice(0, 12) : Math.random().toString(36).slice(2, 14)}`;
        await api.storage.local.set({ profileId: profile }).catch(() => {});
      }
    } catch {
      allowed = true;
      profile = `fx-${Math.random().toString(36).slice(2, 14)}`;
    }
    try {
      const sess = await api.storage?.session?.get?.(['cuwinUserCanceledLock']);
      if (sess?.cuwinUserCanceledLock === true) {
        userCanceledLock = true;
        dshTabAccess.setCanceledByUserLock?.(true);
      }
    } catch {}
    try { await getSessionStore()?.init?.(); } catch {}
    try { await getAccessPolicy()?.load?.(); } catch {}
    bindDownloadsListeners();
    const permsEvents = globalThis.cuwinFirefoxPermissions || api.permissions;
    if (typeof permsEvents?.onAdded?.addListener === 'function') {
      permsEvents.onAdded.addListener((grant) => {
        if (grant?.permissions?.includes('downloads')) bindDownloadsListeners();
        if (port) void syncCapabilitiesToHost();
      });
    }
    if (typeof permsEvents?.onRemoved?.addListener === 'function') {
      permsEvents.onRemoved.addListener(() => {
        if (port) void syncCapabilitiesToHost();
      });
    }
    dshTabAccess.onRevoke?.((tabId) => clearTabWorking(tabId));
    dshBrowserTools.installReconnect(() => {
      if (allowed && !userCanceledLock && !port) connect();
    });
    refreshBadge();
    if (allowed && !userCanceledLock) connect();
  })();
})();
