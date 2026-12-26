// Firefox MV3 WebExtension browser driver (transport: 'webext').
// Lazy-loaded by BrowserLane only when a Firefox Browser Connector (0.2.0+)
// connects over the authenticated native-messaging LineSocket.
// Note: Firefox does not expose chrome.debugger; synthetic DOM events report
// trustedClick: false honestly. Sites requiring isTrusted input can use the
// dedicated Firefox BiDi lane.
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ELEMENT_ID, NEW_TAB } from './catalog.mjs';
import { BrowserActionError, isTabLeaseConflict, tabLeaseError } from './browser-errors.mjs';
import { assertBrowserUrl, canonicalizeBrowserUrl } from './policy.mjs';

const DEFAULT_RPC_TIMEOUT_MS = 15000;
const MAX_TABS_LISTED = 200;
const FIREFOX_TRUSTED_NOTE = 'Firefox WebExtension actions dispatch synthetic DOM events (trustedClick: false). If a site rejects untrusted clicks, use the dedicated Firefox BiDi browser.';
const SENSITIVE_URL_KEY_RE = /(?:^|[-_.])(?:token|access[-_]?token|id[-_]?token|refresh[-_]?token|key|apikey|api[-_]?key|sig|sign|signature|auth|authorization|oauth|session|sessid|jsessionid|phpsessid|sid|code|otp|ticket|pass|passwd|password|pwd|secret|client[-_]?secret|cookie|cookies|jwt|bearer|credential|credentials)(?:$|[-_.])|(?:token|apikey|passwd|password|secret|cookie|jwt|session|oauth|bearer)/i;
const SENSITIVE_URL_VAL_RE = /^(?:eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)*|Bearer\s+\S+|(?:sk|pk|ghp|gho|ghu|glpat|xox[baprs])[-_][A-Za-z0-9_-]{8,})$/i;
const GENERIC_TAB_ADDRESS_RE = /^(?:tab:)?address$/i;

function redactParamList(raw) {
  if (!raw) return '';
  return raw.split('&').map(part => {
    if (!part) return part;
    const eq = part.indexOf('=');
    if (eq < 0) return SENSITIVE_URL_VAL_RE.test(part) ? '[redacted]' : part;
    const k = part.slice(0, eq), v = part.slice(eq + 1);
    let dk = k, dv = v;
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
    return s;
  }
}

function clip(text, max = 160) {
  const s = String(text ?? '');
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function fail(code, message, details = {}) {
  throw new BrowserActionError(code, `${code}: ${message}`, {
    backend: 'firefox_webext',
    transport: 'webext',
    ...details,
  });
}

function extractErrorCode(err, fallback = 'FX_ERROR') {
  if (typeof err?.code === 'string' && /^[A-Z][A-Z0-9_]{2,}$/.test(err.code)) return err.code;
  const m = /^([A-Z][A-Z0-9_]{2,}):/.exec(String(err?.message ?? ''));
  return m ? m[1] : fallback;
}

function parseKeySpec(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const parts = text.split('+').map(p => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  const key = parts.pop();
  const modifiers = parts.map(m => {
    const low = m.toLowerCase();
    if (low === 'ctrl' || low === 'control') return 'ctrl';
    if (low === 'alt' || low === 'option') return 'alt';
    if (low === 'shift') return 'shift';
    if (low === 'meta' || low === 'cmd' || low === 'command' || low === 'win' || low === 'super') return 'meta';
    return low;
  });
  return { key, modifiers };
}

function formatOutlineLine(elementId, item) {
  const parts = [`${elementId} ${item.role || 'generic'}`];
  if (item.name) parts.push(JSON.stringify(clip(item.name, 120)));
  if (item.value !== undefined && item.value !== '') parts.push(`value=${JSON.stringify(clip(item.value, 100))}`);
  if (item.checked === true) parts.push('[checked]');
  if (item.disabled === true) parts.push('[disabled]');
  if (item.sensitive === true) parts.push('[sensitive]');
  if (item.href) parts.push(`href=${clip(redactUrl(item.href), 120)}`);
  if (item.rect) {
    const rw = item.rect.width ?? item.rect.w ?? 0;
    const rh = item.rect.height ?? item.rect.h ?? 0;
    parts.push(`@(${item.rect.x},${item.rect.y},${rw}x${rh})`);
  }
  return parts.join(' ');
}

export class FirefoxExtensionBrowser {
  constructor({
    socket,
    key,
    name = 'Firefox (extension)',
    extension = {},
    negotiatedCaps = null,
    isSecondaryProxy = false,
    connectionId = '',
    onClose = null,
    onEvent = null,
  }) {
    this.socket = socket;
    this.key = key;
    this.name = name;
    this.app = 'firefox';
    this.source = 'extension';
    this.transport = 'webext';
    this.status = 'connected';
    this.product = extension.product || 'Firefox';
    this.extensionVersion = extension.version || '0.2.0';
    this.extension = { ...extension };
    this.grantedOptionalPermissions = Array.isArray(extension.grantedOptionalPermissions)
      ? [...extension.grantedOptionalPermissions]
      : [];
    this.negotiatedCaps = negotiatedCaps;
    this.extCaps = {
      taskBorrow: negotiatedCaps?.taskBorrow ? 1 : (extension.taskBorrow === 1 ? 1 : 0),
      handoffSync: negotiatedCaps?.handoffSync ? 1 : (extension.handoffSync === 1 ? 1 : 0),
      diagnosticsSummary: negotiatedCaps?.diagnosticsSummary ? 1 : (extension.diagnosticsSummary === 1 ? 1 : 0),
      pageOpsLevel: negotiatedCaps?.pageOpsLevel ?? (Number.isInteger(extension.pageOpsLevel) ? extension.pageOpsLevel : 2),
      trustedRedaction: negotiatedCaps?.trustedRedaction ? 1 : (extension.trustedRedaction === 1 ? 1 : 0),
    };
    this.isSecondaryProxy = Boolean(isSecondaryProxy);
    this.connectionId = String(connectionId || '');
    this.librarySearch = !this.isSecondaryProxy && extension.librarySearch === 1;
    this.workflowRecording = false;
    this.workflowReplay = false;
    this.closed = false;
    this.evicted = false;
    this.usedAt = Date.now();
    this.lastOkAt = Date.now();
    this.activeTargetId = null;

    this._onClose = typeof onClose === 'function' ? onClose : null;
    this._onEvent = typeof onEvent === 'function' ? onEvent : null;
    this._seq = 0;
    this._pending = new Map();
    this.tabs = new Map(); // tabKey -> tab state
    this._targetToKey = new Map(); // targetId -> tabKey

    this._bindSocket();
  }

  _bindSocket() {
    this.socket.onmessage = (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.id !== undefined) {
        const waiter = this._pending.get(msg.id);
        if (!waiter) return;
        this._pending.delete(msg.id);
        clearTimeout(waiter.timer);
        this.lastOkAt = Date.now();
        if (msg.error) {
          const message = typeof msg.error === 'string' ? msg.error : (msg.error.message || 'Firefox extension error');
          const code = typeof msg.error === 'object' && typeof msg.error.code === 'string'
            ? msg.error.code
            : extractErrorCode({ message });
          const err = new Error(message.startsWith(code) ? message : `${code}: ${message}`);
          err.code = code;
          waiter.reject(err);
        } else {
          waiter.resolve(msg.result ?? {});
        }
        return;
      }
      if (typeof msg.method === 'string') {
        this._handleEvent(msg.method, msg.params ?? {});
      }
    };

    this.socket.onclose = () => {
      if (this.closed) return;
      this.closed = true;
      this.status = 'disconnected';
      this._rejectAllPending('BROWSER_DISCONNECTED', 'Firefox extension connection closed.');
      for (const tab of this.tabs.values()) tab.closed = true;
      this._onClose?.(this);
    };
  }

  _rejectAllPending(code, message) {
    const waiters = [...this._pending.values()];
    this._pending.clear();
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      const err = new Error(`${code}: ${message}`);
      err.code = code;
      waiter.reject(err);
    }
  }

  _handleEvent(method, params) {
    if (method === 'Target.targetDestroyed' && params?.targetId) {
      const key = this._targetToKey.get(params.targetId);
      if (key) {
        const tab = this.tabs.get(key);
        if (tab) tab.closed = true;
        this.tabs.delete(key);
        this._targetToKey.delete(params.targetId);
      }
    } else if (method === 'Target.targetInfoChanged' && params?.targetInfo?.targetId) {
      this._upsertTarget(params.targetInfo);
    } else if (method === 'DSH.capabilitiesUpdated' && params && typeof params === 'object') {
      if (Array.isArray(params.grantedOptionalPermissions)) {
        this.grantedOptionalPermissions = params.grantedOptionalPermissions.filter(p => typeof p === 'string');
        this.extension.grantedOptionalPermissions = [...this.grantedOptionalPermissions];
        if (this.negotiatedCaps && typeof this.negotiatedCaps === 'object') {
          const optSet = new Set(this.grantedOptionalPermissions);
          this.negotiatedCaps = Object.freeze({
            ...this.negotiatedCaps,
            downloadTracking: optSet.has('downloads') && (params.downloadTracking === 1 || this.extension.downloadTracking === 1),
            contextInbox: optSet.has('contextMenus') && (params.contextInbox === 1 || this.extension.contextInbox === 1),
          });
        }
      }
      if (params.downloadTracking === 0 || params.downloadTracking === 1) this.extension.downloadTracking = params.downloadTracking;
      if (params.contextInbox === 0 || params.contextInbox === 1) this.extension.contextInbox = params.contextInbox;
    }
    this._onEvent?.(method, params, this);
  }

  send(method, params = {}, timeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
    if (this.closed || this.socket.stream?.destroyed) {
      return Promise.reject(Object.assign(new Error('BROWSER_DISCONNECTED: Firefox extension is disconnected.'), { code: 'BROWSER_DISCONNECTED' }));
    }
    const id = ++this._seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        const err = new Error(`BROWSER_TIMEOUT: Firefox extension ${method} timed out after ${timeoutMs}ms.`);
        err.code = 'BROWSER_TIMEOUT';
        reject(err);
      }, timeoutMs);
      this._pending.set(id, { resolve, reject, timer });
      try {
        this.socket.sendObject({ id, method, params });
      } catch (err) {
        this._pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.status = 'disconnected';
    this._rejectAllPending('BROWSER_DISCONNECTED', 'Firefox extension closed.');
    try { this.socket.close(); } catch { }
  }

  tabKeyFor(targetId) {
    const existing = this._targetToKey.get(targetId);
    if (existing) return existing;
    const key = 't' + createHash('sha1').update(`fx:${this.key}:${targetId}`).digest('hex').slice(0, 12);
    this._targetToKey.set(targetId, key);
    return key;
  }

  _upsertTarget(info) {
    if (!info?.targetId) return null;
    const key = this.tabKeyFor(info.targetId);
    let tab = this.tabs.get(key);
    if (!tab) {
      tab = {
        key,
        targetId: info.targetId,
        tabId: Number.isInteger(info.tabId) ? info.tabId : null,
        url: String(info.url || ''),
        title: String(info.title || ''),
        active: Boolean(info.active),
        closed: false,
        browser: this,
        idSeq: 0,
        docVersion: Number.isInteger(info.documentVersion) ? info.documentVersion : 0,
        numToRef: new Map(),
        refToNum: new Map(),
        ownerSessionId: null,
        lastSessionId: null,
      };
      this.tabs.set(key, tab);
    } else {
      if (Number.isInteger(info.tabId)) tab.tabId = info.tabId;
      if (typeof info.url === 'string') tab.url = info.url;
      if (typeof info.title === 'string') tab.title = info.title;
      if (typeof info.active === 'boolean') tab.active = info.active;
      if (Number.isInteger(info.documentVersion) && info.documentVersion > 0) {
        if (tab.docVersion > 0 && info.documentVersion !== tab.docVersion) {
          this._resetTabRefs(tab);
        }
        tab.docVersion = info.documentVersion;
      }
      tab.closed = false;
    }
    if (tab.active) this.activeTargetId = tab.targetId;
    return tab;
  }

  async refreshTargets(timeoutMs = 5000) {
    const res = await this.send('Target.getTargets', {}, timeoutMs);
    const infos = Array.isArray(res?.targetInfos) ? res.targetInfos : [];
    const seen = new Set();
    const list = [];
    for (const info of infos) {
      const tab = this._upsertTarget(info);
      if (!tab) continue;
      seen.add(tab.key);
      tab.leasedElsewhere = info.leasedElsewhere === true;
      list.push(tab);
    }
    for (const [key, tab] of [...this.tabs.entries()]) {
      if (!seen.has(key)) {
        tab.closed = true;
        this.tabs.delete(key);
        this._targetToKey.delete(tab.targetId);
      }
    }
    return list;
  }

  getTab(key) {
    const tab = this.tabs.get(key);
    return tab && !tab.closed ? tab : null;
  }

  hasTab(key) {
    return Boolean(this.getTab(key));
  }

  _resetTabRefs(tab) {
    // Keep tab.idSeq strictly monotonic for the entire tab lifetime so stale elementIds
    // can NEVER silently resolve to a newly allocated element after DOM removal or navigation.
    tab.numToRef.clear();
    tab.refToNum.clear();
  }

  _allocElementId(tab, item, frameId = 0) {
    const ref = item?.ref;
    if (!ref) return `${tab.key}:0`;
    const key = `${frameId}:${ref}`;
    let num = tab.refToNum.get(key);
    if (!num) {
      num = ++tab.idSeq;
      tab.refToNum.set(key, num);
    }
    const cleanItem = item?.href ? { ...item, href: redactUrl(item.href) } : item;
    tab.numToRef.set(num, { ref, frameId, docVersion: tab.docVersion || 0, item: cleanItem });
    return `${tab.key}:${num}`;
  }

  _applyRef(params, entry) {
    params.ref = entry.ref;
    params.frameId = entry.frameId;
    if (Number.isInteger(entry.docVersion) && entry.docVersion > 0) {
      params.expectedDocVersion = entry.docVersion;
    }
  }

  _resolveRef(tab, elementId) {
    const m = ELEMENT_ID.exec(String(elementId || ''));
    if (!m || m[1] !== tab.key || m[2] === 'address') {
      fail('INVALID_ARGUMENTS', `elementId "${elementId}" does not match tab ${tab.key}.`);
    }
    const num = Number(m[2]);
    const entry = tab.numToRef.get(num);
    if (!entry) {
      fail('BROWSER_ELEMENT_STALE', `element ${elementId} is no longer mapped; run snapshot or find again.`);
    }
    return entry;
  }

  async _requireTab(tabKey) {
    let tab = this.getTab(tabKey);
    if (!tab && tabKey) {
      await this.refreshTargets(4000).catch(() => {});
      tab = this.getTab(tabKey);
    }
    if (!tab) {
      fail('BROWSER_TAB_NOT_FOUND', `no open Firefox tab ${tabKey}; call list_windows for current tab ids.`);
    }
    return tab;
  }

  async _invokeRpc(method, params, timeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
    try {
      return await this.send(method, params, timeoutMs);
    } catch (err) {
      const code = extractErrorCode(err);
      if (code === 'TAB_LEASED_BY_OTHER_SESSION' || isTabLeaseConflict(err)) throw tabLeaseError('firefox_webext');
      const mapped = code === 'STALE_REF' ? 'BROWSER_ELEMENT_STALE'
        : code === 'NO_TARGET' ? 'BROWSER_ELEMENT_NOT_FOUND'
        : code === 'HIGH_RISK_CREDENTIAL_FIELD' ? 'HIGH_RISK_CLASS_A'
        : code;
      throw new BrowserActionError(mapped, String(err?.message || err), {
        backend: 'firefox_webext',
        transport: 'webext',
        reason: code.toLowerCase(),
      });
    }
  }

  async _observeOutline(tab, { maxNodes = 400 } = {}) {
    const res = await this._invokeRpc('FX.outline', { targetId: tab.targetId, maxNodes, resetRefs: false });
    if (res.url) tab.url = res.url;
    if (res.title !== undefined) tab.title = res.title;
    if (Number.isInteger(res.documentVersion) && res.documentVersion > 0) {
      if (tab.docVersion > 0 && res.documentVersion !== tab.docVersion) {
        this._resetTabRefs(tab);
      }
      tab.docVersion = res.documentVersion;
    }
    if (Array.isArray(res.prunedRefs)) {
      for (const ref of res.prunedRefs) {
        const key = `0:${ref}`;
        const num = tab.refToNum.get(key);
        if (num !== undefined) {
          tab.refToNum.delete(key);
          tab.numToRef.delete(num);
        }
      }
    }
    const entries = Array.isArray(res.entries) ? res.entries : [];
    const safeUrl = redactUrl(tab.url);
    const lines = [
      `Page: ${clip(tab.title || '(untitled)', 140)}`,
      `URL: ${safeUrl}`,
      `Tab: ${tab.key} (Firefox WebExtension; synthetic DOM events, trustedClick: false)`,
      ...(res.isPdf ? ['[Native PDF viewer detected]'] : []),
      '',
    ];
    for (const item of entries) {
      const elId = this._allocElementId(tab, item, 0);
      lines.push(formatOutlineLine(elId, item));
    }
    if (res.truncated) lines.push(`... (truncated at ${entries.length} elements)`);
    return {
      meta: {
        ok: true,
        channel: 'browser',
        backend: 'firefox_webext',
        transport: 'webext',
        browser: this.key,
        browserTab: tab.key,
        tab: { id: tab.key, title: tab.title, url: safeUrl, browser: this.key },
        url: safeUrl,
        title: tab.title,
        viewport: res.viewport || null,
        count: entries.length,
        truncated: Boolean(res.truncated),
        iframes: Number(res.iframes) || 0,
        trustedClick: false,
      },
      text: lines.join('\n'),
    };
  }

  async _observeContent(tab, { maxChars = 24000 } = {}) {
    const res = await this._invokeRpc('FX.content', { targetId: tab.targetId, maxChars });
    if (res.url) tab.url = res.url;
    if (res.title !== undefined) tab.title = res.title;
    const safeUrl = redactUrl(tab.url);
    return {
      meta: {
        ok: true,
        channel: 'browser',
        backend: 'firefox_webext',
        transport: 'webext',
        browser: this.key,
        browserTab: tab.key,
        tab: { id: tab.key, title: tab.title, url: safeUrl, browser: this.key },
        url: safeUrl,
        title: tab.title,
        truncated: Boolean(res.truncated),
      },
      text: String(res.markdown || ''),
    };
  }

  async _maybeObserveAfter(tab, observeAfter, baseMeta) {
    if (observeAfter === 'outline') {
      const obs = await this._observeOutline(tab);
      return { meta: { ...baseMeta, url: obs.meta.url, title: obs.meta.title, observedAfter: 'outline' }, text: obs.text };
    }
    if (observeAfter === 'content') {
      const obs = await this._observeContent(tab);
      return { meta: { ...baseMeta, url: obs.meta.url, title: obs.meta.title, observedAfter: 'content' }, text: obs.text };
    }
    return { meta: baseMeta, text: baseMeta.summary || 'OK' };
  }

  async _settleLight(tab) {
    try {
      return await this.send('FX.settle', { targetId: tab.targetId, quietMs: 80, maxMs: 350 }, 2000);
    } catch {
      return null;
    }
  }

  async describeForListWindows({ tabQuery = '' } = {}) {
    let pageTabs = [];
    let blockedCode = '';
    try {
      pageTabs = await this.refreshTargets(4000);
    } catch (err) {
      const code = extractErrorCode(err, '');
      if (code === 'PRIVACY_CURTAIN_ACTIVE' || code === 'BROWSER_CONTROL_PAUSED' || code === 'USER_CANCELED_LOCKED' || code === 'USER_STOPPED') {
        blockedCode = code;
      } else {
        throw err;
      }
    }
    if (blockedCode) {
      return {
        id: this.key,
        name: this.name,
        source: 'extension',
        app: 'firefox',
        transport: 'webext',
        status: blockedCode === 'PRIVACY_CURTAIN_ACTIVE' ? 'privacy_curtain' : 'paused',
        ...(blockedCode === 'PRIVACY_CURTAIN_ACTIVE' ? { privacyCurtain: true } : {}),
        trustedClick: false,
        note: FIREFOX_TRUSTED_NOTE,
        tabs: [],
      };
    }
    const q = String(tabQuery || '').trim().toLowerCase();
    const filtered = q
      ? pageTabs.filter(t => `${t.title || ''}\n${t.url || ''}`.toLowerCase().includes(q))
      : pageTabs;
    if (this.activeTargetId && filtered.length > 1) {
      filtered.sort((a, b) => (a.targetId === this.activeTargetId ? -1 : b.targetId === this.activeTargetId ? 1 : 0));
    }
    const selected = filtered.slice(0, MAX_TABS_LISTED).map(t => ({
      id: t.key,
      ...(t.leasedElsewhere ? { leasedElsewhere: true } : {}),
      title: clip(t.title || '', 120),
      url: clip(redactUrl(t.url || ''), 200),
    }));
    return {
      id: this.key,
      name: this.name,
      source: 'extension',
      app: 'firefox',
      transport: 'webext',
      status: 'connected',
      trustedClick: false,
      note: FIREFOX_TRUSTED_NOTE,
      tabs: selected,
      ...(filtered.length > MAX_TABS_LISTED ? { moreTabs: filtered.length - MAX_TABS_LISTED } : {}),
      ...(q ? { matchedTabs: filtered.length } : {}),
      newTab: `${this.key}:new-tab`,
      ...(this.librarySearch ? {
        library: {
          sources: ['bookmarks', 'history', 'sessions', 'topSites', 'downloads'],
          use: `For a user-requested lookup, set_value with elementId "${this.key}:library-<source>" and value = search words.`,
        },
      } : {}),
    };
  }

  async focusTab(tabKey) {
    const tab = await this._requireTab(tabKey);
    const res = await this._invokeRpc('DSH.focusTab', { targetId: tab.targetId }, 5000);
    return { ok: true, focused: Boolean(res?.focused ?? true), suppressed: false, tabKey: tab.key, browserId: this.key };
  }

  async batchState(args = {}, request = {}) {
    if (request?.cancelled) fail('COMPUTER_USE_CANCELLED', 'cancelled');
    const tab = await this._requireTab(args.browserTab);
    if (request?.sessionId) {
      tab.ownerSessionId ??= request.sessionId;
      tab.lastSessionId = request.sessionId;
    }
    const timeoutMs = Number.isFinite(args?.timeoutMs) ? Math.max(500, Math.min(15000, Math.floor(args.timeoutMs))) : 5000;
    const st = await this._invokeRpc('FX.state', { targetId: tab.targetId }, timeoutMs);
    if (typeof st.url === 'string' && st.url) tab.url = st.url;
    if (typeof st.title === 'string') tab.title = st.title;
    if (Number.isInteger(st.documentVersion) && st.documentVersion > 0) {
      if (tab.docVersion > 0 && st.documentVersion !== tab.docVersion) this._resetTabRefs(tab);
      tab.docVersion = st.documentVersion;
    }
    const docVer = tab.docVersion || 1;
    const ready = String(st.readyState || 'complete').toLowerCase();
    return {
      url: redactUrl(st.url || tab.url || ''),
      document: String(docVer),
      load: docVer,
      navSeq: docVer,
      loading: ready === 'loading',
      domReady: ready === 'interactive' || ready === 'complete',
      dialog: false,
      closed: Boolean(tab.closed),
      windows: [...this.tabs.keys()].sort(),
      backend: 'firefox_webext',
    };
  }

  async run(action, args = {}, request = {}) {
    this.usedAt = Date.now();
    if (request?.cancelled) fail('COMPUTER_USE_CANCELLED', 'cancelled');

    const opener = NEW_TAB.exec(args.elementId ?? '');
    if (opener) {
      if (action !== 'set_value') {
        fail('INVALID_ARGUMENTS', 'Open a new tab using set_value with elementId "new-tab" and value "<url>".');
      }
      const rawUrl = typeof args.value === 'string' ? args.value.trim() : '';
      const url = rawUrl ? canonicalizeBrowserUrl(rawUrl).url.href : 'about:blank';
      if (url !== 'about:blank') assertBrowserUrl(url);
      const created = await this._invokeRpc('Target.createTarget', { url, background: args.activate !== true }, 20000);
      const tab = this._upsertTarget({
        targetId: created.targetId,
        tabId: created.tabId,
        url: created.url || url,
        title: created.title || '',
        active: args.activate === true,
        documentVersion: created.documentVersion,
      });
      if (request?.sessionId) {
        tab.ownerSessionId ??= request.sessionId;
        tab.lastSessionId = request.sessionId;
      }
      const baseMeta = {
        ok: true,
        channel: 'browser',
        backend: 'firefox_webext',
        transport: 'webext',
        action: 'set_value',
        browser: this.key,
        browserTab: tab.key,
        opened: { id: tab.key, url: redactUrl(tab.url), title: tab.title },
        ...(created.timedOut ? { timedOut: true } : {}),
        trustedClick: false,
      };
      if (created.timedOut) {
        return { meta: baseMeta, text: `Opened Firefox tab ${tab.key}. Loading timed out. Reuse this tab to check progress or close it.` };
      }
      if (args.observeAfter === 'outline' || args.observeAfter === 'content') {
        return this._maybeObserveAfter(tab, args.observeAfter, baseMeta);
      }
      return { meta: baseMeta, text: `Opened Firefox tab ${tab.key} at ${redactUrl(tab.url)}` };
    }

    if (action === 'batch') {
      return this._runBatch(args, request);
    }

    const elemMatch = ELEMENT_ID.exec(args.elementId ?? '');
    const fromMatch = action === 'drag' && typeof args.fromElementId === 'string' ? ELEMENT_ID.exec(args.fromElementId) : null;
    const toMatch = action === 'drag' && typeof args.toElementId === 'string' ? ELEMENT_ID.exec(args.toElementId) : null;
    const tabKey = elemMatch?.[1] ?? fromMatch?.[1] ?? toMatch?.[1] ?? args.browserTab;
    const tab = await this._requireTab(tabKey);
    if (request?.sessionId) {
      tab.ownerSessionId ??= request.sessionId;
      tab.lastSessionId = request.sessionId;
    }

    switch (action) {
      case 'snapshot':
      case 'accessibility_tree':
      case 'tree': {
        const wantContent = args.viewMode === 'content' || args.format === 'content' || args.content === true;
        if (wantContent) {
          const obs = await this._observeContent(tab, { maxChars: args.maxChars });
          obs.meta.action = action;
          obs.meta.viewMode = 'content';
          return obs;
        }
        const obs = await this._observeOutline(tab, { maxNodes: args.maxNodes });
        obs.meta.action = action;
        if (args.viewMode) obs.meta.viewMode = args.viewMode;
        if (args.screenshot === true) {
          const shot = await this._invokeRpc('FX.screenshot', { targetId: tab.targetId, format: 'png' });
          return {
            ...obs,
            image: { mimeType: 'image/png', data: shot.data },
          };
        }
        return obs;
      }

      case 'screenshot': {
        const format = args.format === 'jpeg' ? 'jpeg' : 'png';
        const shot = await this._invokeRpc('FX.screenshot', { targetId: tab.targetId, format, quality: args.quality });
        return {
          meta: {
            ok: true,
            channel: 'browser',
            backend: 'firefox_webext',
            transport: 'webext',
            action: 'screenshot',
            browser: this.key,
            browserTab: tab.key,
            url: redactUrl(shot.url || tab.url),
            title: shot.title || tab.title,
            viewport: shot.viewport || null,
          },
          image: { mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png', data: shot.data },
        };
      }

      case 'find': {
        const res = await this._invokeRpc('FX.find', {
          targetId: tab.targetId,
          text: args.text ?? args.name ?? args.query ?? '',
          role: args.role ?? args.controlType ?? '',
          rowText: args.rowText ?? '',
          nth: args.nth,
          match: args.match,
          limit: args.maxMatches ?? args.limit ?? 30,
          skipCoveredDuplicates: args.skipCoveredDuplicates !== false,
        });
        if (Number.isInteger(res.documentVersion) && res.documentVersion > 0) {
          if (tab.docVersion > 0 && res.documentVersion !== tab.docVersion) this._resetTabRefs(tab);
          tab.docVersion = res.documentVersion;
        }
        const matches = (res.matches || []).map(item => {
          const cleanItem = item?.href ? { ...item, href: redactUrl(item.href) } : item;
          const id = this._allocElementId(tab, cleanItem, 0);
          return { ...cleanItem, elementId: id };
        });
        const lines = matches.map(m => formatOutlineLine(m.elementId, m));
        return {
          meta: {
            ok: true,
            channel: 'browser',
            backend: 'firefox_webext',
            transport: 'webext',
            action: 'find',
            browser: this.key,
            browserTab: tab.key,
            totalMatches: res.totalMatches ?? matches.length,
            count: matches.length,
            matches,
          },
          text: lines.length ? lines.join('\n') : 'No matching elements found.',
        };
      }

      case 'locate': {
        const loc = args.locator && typeof args.locator === 'object' ? args.locator : {};
        if (loc.match === 'all') {
          fail(
            'BROWSER_LOCATOR_UNSUPPORTED',
            'match="all" is not supported on Firefox WebExtension tabs; locate items individually with nth (1..N) or use find + explicit elementIds.',
          );
        }
        const unsupportedKeys = Object.keys(loc).filter((k) => {
          const v = loc[k];
          if (v === undefined || v === null || v === false || v === '') return false;
          return !new Set([
            'text', 'name', 'query', 'role', 'controlType', 'rowText', 'row',
            'value', 'exact', 'checked', 'disabled', 'expanded', 'selected',
            'nth', 'match', 'preferVisibleHit', 'skipCoveredDuplicates', 'limit',
          ]).has(k);
        });
        if (unsupportedKeys.length > 0) {
          fail(
            'BROWSER_LOCATOR_UNSUPPORTED',
            `Locator field(s) [${unsupportedKeys.join(', ')}] are not supported on Firefox WebExtension tabs; use find and explicit elementIds.`,
          );
        }
        const requestedLimit = Number.isInteger(args.limit) && args.limit > 0
          ? args.limit
          : (Number.isInteger(loc.limit) && loc.limit > 0 ? loc.limit : 50);
        const nth = Number.isInteger(loc.nth) && loc.nth >= 1 ? loc.nth : null;
        // Never slice by nth inside FX.find here: BrowserLane/server.mjs selectLocatedTargets()
        // performs the single authoritative nth selection on the ordered candidate prefix.
        const locateLimit = nth !== null ? Math.min(500, Math.max(requestedLimit, nth)) : Math.min(500, requestedLimit);
        const res = await this._invokeRpc('FX.find', {
          targetId: tab.targetId,
          text: loc.text ?? loc.name ?? loc.query ?? '',
          role: loc.role ?? loc.controlType ?? '',
          rowText: loc.rowText ?? loc.row ?? '',
          ...(loc.value !== undefined ? { value: loc.value } : {}),
          ...(loc.exact === true ? { exact: true } : {}),
          ...(typeof loc.checked === 'boolean' ? { checked: loc.checked } : {}),
          ...(typeof loc.disabled === 'boolean' ? { disabled: loc.disabled } : {}),
          ...(typeof loc.expanded === 'boolean' ? { expanded: loc.expanded } : {}),
          ...(typeof loc.selected === 'boolean' ? { selected: loc.selected } : {}),
          match: loc.match === 'last' && nth === null ? 'last' : 'first',
          limit: locateLimit,
          skipCoveredDuplicates: loc.skipCoveredDuplicates !== false,
        }, Number.isFinite(args.timeoutMs) ? Math.max(500, Math.min(15000, Math.floor(args.timeoutMs))) : DEFAULT_RPC_TIMEOUT_MS);
        if (Number.isInteger(res.documentVersion) && res.documentVersion > 0) {
          if (tab.docVersion > 0 && res.documentVersion !== tab.docVersion) this._resetTabRefs(tab);
          tab.docVersion = res.documentVersion;
        }
        const docVer = tab.docVersion || 1;
        const matches = (res.matches || []).map((item) => {
          const cleanItem = item?.href ? { ...item, href: redactUrl(item.href) } : item;
          const id = this._allocElementId(tab, cleanItem, 0);
          return {
            id,
            role: cleanItem.role || 'generic',
            name: clip(cleanItem.name || '', 160),
            ...(cleanItem.value !== undefined && cleanItem.value !== '' && cleanItem.value !== cleanItem.name ? { value: clip(cleanItem.value, 120) } : {}),
            ...(cleanItem.rowText ? { row: clip(cleanItem.rowText, 160) } : {}),
            ...(cleanItem.href ? { href: cleanItem.href } : {}),
            ...(typeof cleanItem.disabled === 'boolean' ? { disabled: cleanItem.disabled } : {}),
            ...(typeof cleanItem.checked === 'boolean' ? { checked: cleanItem.checked } : {}),
            ...(typeof cleanItem.expanded === 'boolean' ? { expanded: cleanItem.expanded } : {}),
            ...(typeof cleanItem.selected === 'boolean' ? { selected: cleanItem.selected } : {}),
            ...(cleanItem.sensitive === true ? { sensitive: true } : {}),
            ...(cleanItem.inputType === 'password' ? { isPassword: true } : {}),
            refId: `fx:${docVer}:${cleanItem.ref}`,
          };
        });
        return {
          meta: {
            ok: true,
            action: 'locate',
            channel: 'browser',
            backend: 'firefox_webext',
            transport: 'webext',
            tab: { id: tab.key, title: tab.title, url: redactUrl(tab.url), browser: this.key },
            document: String(docVer),
            load: docVer,
            windows: [...this.tabs.keys()].sort(),
            count: Number.isInteger(res.totalMatches) ? res.totalMatches : matches.length,
            matches,
          },
          text: matches.length ? matches.map(m => `${m.id} ${m.role} ${JSON.stringify(m.name)}`).join('\n') : 'No matching elements found.',
        };
      }

      case 'element_info': {
        const entry = this._resolveRef(tab, args.elementId);
        const infoParams = { targetId: tab.targetId };
        this._applyRef(infoParams, entry);
        const check = await this._invokeRpc('FX.expect', infoParams);
        const rawItem = check.element || entry.item;
        const item = rawItem?.href ? { ...rawItem, href: redactUrl(rawItem.href) } : rawItem;
        return {
          meta: {
            ok: true,
            channel: 'browser',
            backend: 'firefox_webext',
            transport: 'webext',
            action: 'element_info',
            browserTab: tab.key,
            elementId: args.elementId,
            visible: check.visible !== false,
            element: item,
          },
          text: formatOutlineLine(args.elementId, item),
        };
      }

      case 'click':
      case 'double_click':
      case 'invoke': {
        const op = action === 'double_click' ? 'FX.doubleClick' : 'FX.click';
        const params = { targetId: tab.targetId, button: args.button || 'left' };
        if (elemMatch && elemMatch[2] !== 'address') {
          const entry = this._resolveRef(tab, args.elementId);
          this._applyRef(params, entry);
        } else if (args.target && typeof args.target === 'object') {
          params.target = args.target;
        } else if (Number.isFinite(args.x) && Number.isFinite(args.y)) {
          params.x = args.x;
          params.y = args.y;
        } else {
          fail('INVALID_ARGUMENTS', `${action} requires elementId, target, or (x, y).`);
        }
        const res = await this._invokeRpc(op, params);
        const settled = await this._settleLight(tab);
        const baseMeta = {
          ok: true,
          channel: 'browser',
          backend: 'firefox_webext',
          transport: 'webext',
          action,
          browser: this.key,
          browserTab: tab.key,
          trustedClick: false,
          x: res.x,
          y: res.y,
          ...(settled?.transientNotices?.length ? { transientNotices: settled.transientNotices } : {}),
        };
        return this._maybeObserveAfter(tab, args.observeAfter, baseMeta);
      }

      case 'move': {
        const params = { targetId: tab.targetId };
        if (elemMatch && elemMatch[2] !== 'address') {
          const entry = this._resolveRef(tab, args.elementId);
          this._applyRef(params, entry);
        } else if (args.target && typeof args.target === 'object') {
          params.target = args.target;
        } else if (Number.isFinite(args.x) && Number.isFinite(args.y)) {
          params.x = args.x;
          params.y = args.y;
        } else {
          fail('INVALID_ARGUMENTS', 'move requires elementId, target, or (x, y).');
        }
        const res = await this._invokeRpc('FX.move', params);
        return {
          meta: { ok: true, channel: 'browser', backend: 'firefox_webext', transport: 'webext', action: 'move', browserTab: tab.key, x: res.x, y: res.y },
          text: `Moved pointer to (${res.x}, ${res.y})`,
        };
      }

      case 'focus': {
        const params = { targetId: tab.targetId };
        if (elemMatch && elemMatch[2] !== 'address') {
          const entry = this._resolveRef(tab, args.elementId);
          this._applyRef(params, entry);
        } else if (args.target && typeof args.target === 'object') {
          params.target = args.target;
        } else {
          fail('INVALID_ARGUMENTS', 'focus requires elementId or target.');
        }
        const res = await this._invokeRpc('FX.focus', params);
        return {
          meta: { ok: true, channel: 'browser', backend: 'firefox_webext', transport: 'webext', action: 'focus', browserTab: tab.key, focused: Boolean(res.focused) },
          text: `Focused ${args.elementId || 'target'}`,
        };
      }

      case 'set_value': {
        if ((elemMatch && elemMatch[2] === 'address') || (typeof args.elementId === 'string' && GENERIC_TAB_ADDRESS_RE.test(args.elementId.trim()))) {
          const url = canonicalizeBrowserUrl(String(args.value ?? '').trim()).url.href;
          assertBrowserUrl(url);
          const nav = await this._invokeRpc('FX.navigate', { targetId: tab.targetId, url }, 20000);
          tab.url = nav.url || url;
          tab.title = nav.title || tab.title;
          if (Number.isInteger(nav.documentVersion) && nav.documentVersion > 0) tab.docVersion = nav.documentVersion;
          this._resetTabRefs(tab);
          const baseMeta = {
            ok: true,
            channel: 'browser',
            backend: 'firefox_webext',
            transport: 'webext',
            action: 'set_value',
            browserTab: tab.key,
            url: redactUrl(tab.url),
            title: tab.title,
          };
          return this._maybeObserveAfter(tab, args.observeAfter, baseMeta);
        }
        const params = {
          targetId: tab.targetId,
          value: String(args.value ?? ''),
          ...(args.matchBy ? { matchBy: args.matchBy } : {}),
        };
        if (elemMatch && elemMatch[2] !== 'address') {
          const entry = this._resolveRef(tab, args.elementId);
          this._applyRef(params, entry);
        } else if (args.target && typeof args.target === 'object') {
          params.target = args.target;
        } else {
          fail('INVALID_ARGUMENTS', 'set_value requires elementId or target.');
        }
        const res = await this._invokeRpc('FX.setValue', params);
        const settled = await this._settleLight(tab);
        const baseMeta = {
          ok: true,
          channel: 'browser',
          backend: 'firefox_webext',
          transport: 'webext',
          action: 'set_value',
          browserTab: tab.key,
          value: res.value,
          trustedClick: false,
          ...(settled?.transientNotices?.length ? { transientNotices: settled.transientNotices } : {}),
        };
        return this._maybeObserveAfter(tab, args.observeAfter, baseMeta);
      }

      case 'type_text': {
        const params = { targetId: tab.targetId, text: String(args.text ?? ''), replace: args.replace === true };
        if (elemMatch && elemMatch[2] !== 'address') {
          const entry = this._resolveRef(tab, args.elementId);
          this._applyRef(params, entry);
        } else if (args.target && typeof args.target === 'object') {
          params.target = args.target;
        }
        const res = await this._invokeRpc('FX.typeText', params);
        const baseMeta = {
          ok: true,
          channel: 'browser',
          backend: 'firefox_webext',
          transport: 'webext',
          action: 'type_text',
          browserTab: tab.key,
          value: res.value,
          trustedClick: false,
        };
        return this._maybeObserveAfter(tab, args.observeAfter, baseMeta);
      }

      case 'keypress': {
        const rawList = Array.isArray(args.keys) ? args.keys : [args.keys ?? args.key];
        const specs = rawList.map(parseKeySpec).filter(Boolean);
        if (!specs.length) fail('INVALID_ARGUMENTS', 'keypress requires key or keys.');
        const baseParams = { targetId: tab.targetId };
        if (elemMatch && elemMatch[2] !== 'address') {
          const entry = this._resolveRef(tab, args.elementId);
          this._applyRef(baseParams, entry);
        } else if (args.target && typeof args.target === 'object') {
          baseParams.target = args.target;
        }
        for (const spec of specs) {
          await this._invokeRpc('FX.keypress', { ...baseParams, key: spec.key, modifiers: spec.modifiers });
        }
        const settled = await this._settleLight(tab);
        const baseMeta = {
          ok: true,
          channel: 'browser',
          backend: 'firefox_webext',
          transport: 'webext',
          action: 'keypress',
          browserTab: tab.key,
          keys: rawList,
          trustedClick: false,
          ...(settled?.transientNotices?.length ? { transientNotices: settled.transientNotices } : {}),
        };
        return this._maybeObserveAfter(tab, args.observeAfter, baseMeta);
      }

      case 'scroll': {
        const params = {
          targetId: tab.targetId,
          direction: args.direction,
          amount: args.amount,
          dx: args.dx ?? args.deltaX,
          dy: args.dy ?? args.deltaY,
          intoView: args.intoView === true,
        };
        if (elemMatch && elemMatch[2] !== 'address') {
          const entry = this._resolveRef(tab, args.elementId);
          this._applyRef(params, entry);
        } else if (args.target && typeof args.target === 'object') {
          params.target = args.target;
        }
        const res = await this._invokeRpc('FX.scroll', params);
        const baseMeta = {
          ok: true,
          channel: 'browser',
          backend: 'firefox_webext',
          transport: 'webext',
          action: 'scroll',
          browserTab: tab.key,
          before: res.before,
          after: res.after,
          moved: Boolean(res.moved),
          atTop: Boolean(res.atTop),
          atBottom: Boolean(res.atBottom),
        };
        return this._maybeObserveAfter(tab, args.observeAfter, baseMeta);
      }

      case 'drag': {
        const params = { targetId: tab.targetId };
        if (fromMatch && fromMatch[2] !== 'address') {
          const fromEntry = this._resolveRef(tab, args.fromElementId);
          params.fromRef = fromEntry.ref;
          params.frameId = fromEntry.frameId;
          if (Number.isInteger(fromEntry.docVersion) && fromEntry.docVersion > 0) params.expectedDocVersion = fromEntry.docVersion;
        } else if (Number.isFinite(args.fromX) && Number.isFinite(args.fromY)) {
          params.fromX = args.fromX;
          params.fromY = args.fromY;
        }
        if (toMatch && toMatch[2] !== 'address') {
          const toEntry = this._resolveRef(tab, args.toElementId);
          params.toRef = toEntry.ref;
          if (params.frameId === undefined) params.frameId = toEntry.frameId;
          if (params.expectedDocVersion === undefined && Number.isInteger(toEntry.docVersion) && toEntry.docVersion > 0) params.expectedDocVersion = toEntry.docVersion;
        } else if (Number.isFinite(args.toX) && Number.isFinite(args.toY)) {
          params.toX = args.toX;
          params.toY = args.toY;
        }
        const res = await this._invokeRpc('FX.drag', params);
        return {
          meta: { ok: true, channel: 'browser', backend: 'firefox_webext', transport: 'webext', action: 'drag', browserTab: tab.key, trustedClick: false, from: res.from, to: res.to },
          text: `Dragged from (${res.from?.x},${res.from?.y}) to (${res.to?.x},${res.to?.y})`,
        };
      }

      case 'wait_for': {
        const cond = typeof args.condition === 'string' && args.condition.trim()
          ? args.condition.trim().toLowerCase()
          : '';
        if (cond === 'window') {
          fail('INVALID_ARGUMENTS', 'condition window does not apply to a browser tab; wait for element, text, or url');
        }
        if (cond === 'network_idle' || cond === 'network_status') {
          fail('UNSUPPORTED_OPERATION', `wait_for condition "${cond}" is not supported on Firefox WebExtension tabs; use condition "text", "element", or "url".`);
        }
        const started = Date.now();
        const timeoutMs = Math.max(0, Math.min(Number(args.timeoutMs ?? 5000) || 0, 60000));
        const requestDeadline = Number.isFinite(request?.deadlineMs) ? request.deadlineMs : Infinity;
        const deadline = Math.min(started + timeoutMs, requestDeadline);
        const intervalMs = Math.max(50, Math.min(Number(args.intervalMs ?? 200) || 200, 5000));
        const appear = args.appear !== false && args.absent !== true && args.state !== 'gone';
        const expectParams = {
          targetId: tab.targetId,
          absent: !appear,
          ...(args.count !== undefined ? { count: args.count } : {}),
        };
        if (cond === 'url') {
          const urlNeedle = String(args.query ?? args.url ?? args.urlContains ?? '').trim();
          if (!urlNeedle) fail('INVALID_ARGUMENTS', 'wait_for condition "url" requires query or urlContains.');
          expectParams.urlContains = urlNeedle;
        } else if (cond === 'text') {
          const textNeedle = String(args.query ?? args.text ?? args.name ?? '').trim();
          if (!textNeedle) fail('INVALID_ARGUMENTS', 'wait_for condition "text" requires query or text.');
          expectParams.text = textNeedle;
          if (args.rowText) expectParams.rowText = args.rowText;
          else if (!(elemMatch && elemMatch[2] !== 'address') && !args.role && !args.controlType) {
            expectParams.textScan = true;
          }
        } else if (cond === 'element') {
          const q = args.query ?? args.text ?? args.name;
          const r = args.controlType ?? args.role;
          if (!q && !r && !args.rowText && !(elemMatch && elemMatch[2] !== 'address')) {
            fail('INVALID_ARGUMENTS', 'wait_for condition "element" requires query, controlType/role, rowText, or elementId.');
          }
          if (q) expectParams.text = q;
          if (r) expectParams.role = r;
          if (args.rowText) expectParams.rowText = args.rowText;
        } else {
          if (args.query ?? args.text ?? args.name) expectParams.text = args.query ?? args.text ?? args.name;
          if (args.controlType ?? args.role) expectParams.role = args.controlType ?? args.role;
          if (args.rowText) expectParams.rowText = args.rowText;
          if (args.urlContains) expectParams.urlContains = args.urlContains;
          if (args.titleContains) expectParams.titleContains = args.titleContains;
        }
        if (elemMatch && elemMatch[2] !== 'address') {
          const entry = this._resolveRef(tab, args.elementId);
          this._applyRef(expectParams, entry);
        }
        const effectiveCond = cond || (expectParams.urlContains ? 'url' : (expectParams.role ? 'element' : 'text'));
        const singleProbe = timeoutMs === 0;
        const makeTimeoutResult = (res = null) => ({
          meta: {
            ok: false,
            action: 'wait_for',
            channel: 'browser',
            backend: 'firefox_webext',
            transport: 'webext',
            browserTab: tab.key,
            tab: { id: tab.key, title: tab.title, url: redactUrl(tab.url), browser: this.key },
            condition: effectiveCond,
            appear,
            matched: false,
            verification: 'timeout',
            ...(res?.inconclusive ? { inconclusive: true } : {}),
            elapsedMs: Date.now() - started,
            ...(effectiveCond === 'url' ? { url: redactUrl(res?.actualUrl || tab.url) } : {}),
          },
          text: `Condition not observed within ${timeoutMs}ms on Firefox tab ${tab.key}.`,
        });
        let probeCount = 0;
        let lastRes = null;
        for (;;) {
          if (request?.cancelled) fail('COMPUTER_USE_CANCELLED', 'cancelled');
          if (tab.closed) fail('BROWSER_TAB_CLOSED', 'The page closed while waiting.');
          const remainingBefore = deadline - Date.now();
          if (!singleProbe && probeCount > 0 && remainingBefore <= 0) {
            return makeTimeoutResult(lastRes);
          }
          const rpcBudgetMs = singleProbe
            ? Math.max(50, Math.min(DEFAULT_RPC_TIMEOUT_MS, Number.isFinite(requestDeadline) ? Math.max(50, requestDeadline - Date.now()) : DEFAULT_RPC_TIMEOUT_MS))
            : Math.max(25, Math.min(DEFAULT_RPC_TIMEOUT_MS, remainingBefore));
          probeCount += 1;
          let res;
          try {
            res = await this._invokeRpc('FX.expect', expectParams, rpcBudgetMs);
          } catch (err) {
            if (request?.cancelled) fail('COMPUTER_USE_CANCELLED', 'cancelled');
            if (tab.closed) fail('BROWSER_TAB_CLOSED', 'The page closed while waiting.');
            if (!singleProbe && extractErrorCode(err, '') === 'BROWSER_TIMEOUT' && Date.now() >= deadline) {
              return makeTimeoutResult(lastRes);
            }
            throw err;
          }
          // Re-check cancellation, tab closure, and deadline BEFORE trusting a slow RPC response.
          if (request?.cancelled) fail('COMPUTER_USE_CANCELLED', 'cancelled');
          if (tab.closed) fail('BROWSER_TAB_CLOSED', 'The page closed while waiting.');
          lastRes = res;
          if (res.url) tab.url = res.url;
          if (res.title !== undefined) tab.title = res.title;
          if (!singleProbe && Date.now() > deadline) {
            return makeTimeoutResult(lastRes);
          }
          if (res.passed) {
            return {
              meta: {
                ok: true,
                action: 'wait_for',
                channel: 'browser',
                backend: 'firefox_webext',
                transport: 'webext',
                browserTab: tab.key,
                tab: { id: tab.key, title: tab.title, url: redactUrl(tab.url), browser: this.key },
                condition: effectiveCond,
                appear,
                matched: true,
                verification: 'observed',
                elapsedMs: Date.now() - started,
                ...(effectiveCond === 'url' ? { url: redactUrl(res.url || tab.url) } : {}),
              },
              text: 'Condition observed.',
            };
          }
          if (singleProbe) {
            return makeTimeoutResult(lastRes);
          }
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            return makeTimeoutResult(lastRes);
          }
          await delay(Math.min(intervalMs, remaining));
        }
      }

      case 'activate_window': {
        await this.focusTab(tab.key);
        return {
          meta: { ok: true, channel: 'browser', backend: 'firefox_webext', transport: 'webext', action: 'activate_window', browserTab: tab.key },
          text: `Activated Firefox tab ${tab.key}`,
        };
      }

      case 'close_window': {
        await this._invokeRpc('Target.closeTarget', { targetId: tab.targetId });
        tab.closed = true;
        this.tabs.delete(tab.key);
        this._targetToKey.delete(tab.targetId);
        return {
          meta: { ok: true, channel: 'browser', backend: 'firefox_webext', transport: 'webext', action: 'close_window', browserTab: tab.key, closed: true },
          text: `Closed Firefox tab ${tab.key}`,
        };
      }

      default:
        fail('UNSUPPORTED_OPERATION', `Action "${action}" is not supported on Firefox WebExtension tabs.`);
    }
  }

  async _runBatch(args, request) {
    const steps = Array.isArray(args.steps) ? args.steps : [];
    if (!steps.length || steps.length > 30) fail('INVALID_ARGUMENTS', 'batch requires 1..30 steps.');
    const touchSession = (t) => {
      if (t && request?.sessionId) {
        t.ownerSessionId ??= request.sessionId;
        t.lastSessionId = request.sessionId;
      }
    };
    let activeTab = null;
    if (args.browserTab) {
      activeTab = await this._requireTab(args.browserTab);
    } else {
      const firstKey = steps.map(s => {
        const eid = typeof s?.arguments?.elementId === 'string' ? s.arguments.elementId.trim() : '';
        if (GENERIC_TAB_ADDRESS_RE.test(eid)) return s?.arguments?.browserTab || null;
        return ELEMENT_ID.exec(eid)?.[1] ?? s?.arguments?.browserTab ?? null;
      }).find(Boolean);
      if (firstKey) activeTab = await this._requireTab(firstKey);
    }
    touchSession(activeTab);
    const stepResults = [];
    const observations = [];
    const collect = args.collectObservations === 'outline' || args.collectObservations === 'content' ? args.collectObservations : null;
    for (let i = 0; i < steps.length; i += 1) {
      if (request?.cancelled) fail('COMPUTER_USE_CANCELLED', 'cancelled');
      const step = steps[i];
      const stepAction = String(step?.action || '').trim();
      const rawStepArgs = step?.arguments && typeof step.arguments === 'object' ? { ...step.arguments } : {};
      const stepArgs = { ...(activeTab ? { browserTab: activeTab.key } : {}), ...rawStepArgs };
      if (step?.target && !stepArgs.target) stepArgs.target = step.target;
      if (typeof stepArgs.elementId === 'string' && GENERIC_TAB_ADDRESS_RE.test(stepArgs.elementId.trim())) {
        const addrTabKey = (typeof rawStepArgs.browserTab === 'string' && rawStepArgs.browserTab.trim())
          ? rawStepArgs.browserTab.trim()
          : activeTab?.key;
        if (addrTabKey) stepArgs.elementId = `${addrTabKey}:address`;
      }
      if (stepAction === 'wait') {
        const ms = Math.max(0, Math.min(Number(stepArgs.ms ?? stepArgs.durationMs ?? 200), 10000));
        await delay(ms);
        stepResults.push({ step: i + 1, action: 'wait', ok: true, ms });
        continue;
      }
      if (stepAction === 'expect') {
        const expTabKey = ELEMENT_ID.exec(stepArgs.elementId ?? '')?.[1] ?? stepArgs.browserTab ?? activeTab?.key;
        const expTab = await this._requireTab(expTabKey);
        touchSession(expTab);
        const expectParams = {
          targetId: expTab.targetId,
          ...(stepArgs.text !== undefined ? { text: stepArgs.text } : (stepArgs.name !== undefined ? { text: stepArgs.name } : {})),
          ...(stepArgs.role !== undefined ? { role: stepArgs.role } : {}),
          ...(stepArgs.rowText !== undefined ? { rowText: stepArgs.rowText } : {}),
          ...(stepArgs.urlContains !== undefined ? { urlContains: stepArgs.urlContains } : {}),
          ...(stepArgs.titleContains !== undefined ? { titleContains: stepArgs.titleContains } : {}),
          ...(stepArgs.absent === true || stepArgs.state === 'gone' ? { absent: true } : {}),
          ...(stepArgs.count !== undefined ? { count: stepArgs.count } : {}),
          ...(stepArgs.value !== undefined ? { value: stepArgs.value } : {}),
        };
        const expElemMatch = ELEMENT_ID.exec(stepArgs.elementId ?? '');
        if (expElemMatch && expElemMatch[2] !== 'address') {
          const entry = this._resolveRef(expTab, stepArgs.elementId);
          this._applyRef(expectParams, entry);
        }
        const exp = await this._invokeRpc('FX.expect', expectParams);
        if (!exp.passed) {
          fail('EXPECT_FAILED', `batch step ${i + 1} expect failed (${exp.reason || 'mismatch'}).`, { step: i + 1 });
        }
        stepResults.push({ step: i + 1, action: 'expect', ok: true });
        continue;
      }
      const r = await this.run(stepAction, stepArgs, request);
      if (r?.meta?.opened?.id) {
        activeTab = this.getTab(r.meta.opened.id) ?? activeTab;
      } else if (r?.meta?.browserTab && (!activeTab || activeTab.key !== r.meta.browserTab)) {
        activeTab = this.getTab(r.meta.browserTab) ?? activeTab;
      }
      touchSession(activeTab);
      stepResults.push({ step: i + 1, action: stepAction, ok: true, meta: r.meta });
      if (collect && activeTab && !r?.meta?.timedOut &&
          (stepAction === 'click' || stepAction === 'set_value' || stepAction === 'keypress')) {
        const obs = collect === 'content' ? await this._observeContent(activeTab) : await this._observeOutline(activeTab);
        observations.push({ step: i + 1, url: obs.meta.url, title: obs.meta.title, text: obs.text });
      }
    }
    const loadTimeouts = stepResults.filter(s => s.meta?.timedOut && s.meta.opened?.id)
      .map(s => ({ step: s.step, browserTab: s.meta.opened.id }));
    const summary = observations.length
      ? observations.map(o => `--- Step ${o.step} (${o.title}) ---\n${o.text}`).join('\n\n')
      : `Completed ${stepResults.length} Firefox batch steps.`;
    return {
      meta: {
        ok: true,
        channel: 'browser',
        backend: 'firefox_webext',
        transport: 'webext',
        action: 'batch',
        ...(activeTab ? { browserTab: activeTab.key } : {}),
        stepsCompleted: stepResults.length,
        ...(loadTimeouts.length ? { timedOut: true, loadTimeouts } : {}),
        trustedClick: false,
        ...(observations.length ? { observations } : {}),
      },
      text: [summary, ...loadTimeouts.map(t => `Step ${t.step} opened tab ${t.browserTab}. Loading timed out.`)].join('\n'),
    };
  }
}
