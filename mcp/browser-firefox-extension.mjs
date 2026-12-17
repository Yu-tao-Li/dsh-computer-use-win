// Firefox MV3 WebExtension browser driver (transport: 'webext').
// Lazy-loaded by BrowserLane only when a Firefox Browser Connector (0.2.0+)
// connects over the authenticated native-messaging LineSocket.
// Note: Firefox does not expose chrome.debugger; synthetic DOM events report
// trustedClick: false honestly. Sites requiring isTrusted input can use the
// dedicated Firefox BiDi lane.
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ELEMENT_ID, NEW_TAB } from './catalog.mjs';
import { BrowserActionError } from './browser-errors.mjs';
import { assertBrowserUrl, canonicalizeBrowserUrl } from './policy.mjs';

const DEFAULT_RPC_TIMEOUT_MS = 15000;
const MAX_TABS_LISTED = 200;
const FIREFOX_TRUSTED_NOTE = 'Firefox WebExtension actions dispatch synthetic DOM events (trustedClick: false). If a site rejects untrusted clicks, use the dedicated Firefox BiDi browser.';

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
  if (item.href) parts.push(`href=${clip(item.href, 120)}`);
  if (item.rect) parts.push(`@(${item.rect.x},${item.rect.y},${item.rect.w}x${item.rect.h})`);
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
    this.negotiatedCaps = negotiatedCaps;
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
    tab.idSeq = 0;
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
    tab.numToRef.set(num, { ref, frameId, item });
    return `${tab.key}:${num}`;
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
    const res = await this._invokeRpc('FX.outline', { targetId: tab.targetId, maxNodes, resetRefs: true });
    if (res.url) tab.url = res.url;
    if (res.title !== undefined) tab.title = res.title;
    this._resetTabRefs(tab);
    const entries = Array.isArray(res.entries) ? res.entries : [];
    const lines = [
      `Page: ${clip(tab.title || '(untitled)', 140)}`,
      `URL: ${tab.url}`,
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
        url: tab.url,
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
    return {
      meta: {
        ok: true,
        channel: 'browser',
        backend: 'firefox_webext',
        transport: 'webext',
        browser: this.key,
        browserTab: tab.key,
        url: tab.url,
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
    const pageTabs = await this.refreshTargets(4000);
    const q = String(tabQuery || '').trim().toLowerCase();
    const filtered = q
      ? pageTabs.filter(t => `${t.title || ''}\n${t.url || ''}`.toLowerCase().includes(q))
      : pageTabs;
    if (this.activeTargetId && filtered.length > 1) {
      filtered.sort((a, b) => (a.targetId === this.activeTargetId ? -1 : b.targetId === this.activeTargetId ? 1 : 0));
    }
    const selected = filtered.slice(0, MAX_TABS_LISTED).map(t => ({
      id: t.key,
      title: clip(t.title || '', 120),
      url: clip(t.url || '', 200),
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
      });
      const baseMeta = {
        ok: true,
        channel: 'browser',
        backend: 'firefox_webext',
        transport: 'webext',
        action: 'set_value',
        browser: this.key,
        browserTab: tab.key,
        opened: { id: tab.key, url: tab.url, title: tab.title },
        trustedClick: false,
      };
      if (args.observeAfter === 'outline' || args.observeAfter === 'content') {
        return this._maybeObserveAfter(tab, args.observeAfter, baseMeta);
      }
      return { meta: baseMeta, text: `Opened Firefox tab ${tab.key} at ${tab.url}` };
    }

    const elemMatch = ELEMENT_ID.exec(args.elementId ?? '');
    const fromMatch = action === 'drag' && typeof args.fromElementId === 'string' ? ELEMENT_ID.exec(args.fromElementId) : null;
    const toMatch = action === 'drag' && typeof args.toElementId === 'string' ? ELEMENT_ID.exec(args.toElementId) : null;
    const tabKey = elemMatch?.[1] ?? fromMatch?.[1] ?? toMatch?.[1] ?? args.browserTab;
    const tab = await this._requireTab(tabKey);

    switch (action) {
      case 'snapshot':
      case 'accessibility_tree': {
        if (action === 'snapshot' && (args.format === 'content' || args.content === true)) {
          return this._observeContent(tab, { maxChars: args.maxChars });
        }
        const obs = await this._observeOutline(tab, { maxNodes: args.maxNodes });
        obs.meta.action = action;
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
            url: shot.url || tab.url,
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
        const matches = (res.matches || []).map(item => {
          const id = this._allocElementId(tab, item, 0);
          return { ...item, elementId: id };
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

      case 'element_info': {
        const entry = this._resolveRef(tab, args.elementId);
        const check = await this._invokeRpc('FX.expect', { targetId: tab.targetId, frameId: entry.frameId, ref: entry.ref });
        const item = check.element || entry.item;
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
          params.ref = entry.ref;
          params.frameId = entry.frameId;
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
          params.ref = entry.ref;
          params.frameId = entry.frameId;
        } else if (Number.isFinite(args.x) && Number.isFinite(args.y)) {
          params.x = args.x;
          params.y = args.y;
        } else {
          fail('INVALID_ARGUMENTS', 'move requires elementId or (x, y).');
        }
        const res = await this._invokeRpc('FX.move', params);
        return {
          meta: { ok: true, channel: 'browser', backend: 'firefox_webext', transport: 'webext', action: 'move', browserTab: tab.key, x: res.x, y: res.y },
          text: `Moved pointer to (${res.x}, ${res.y})`,
        };
      }

      case 'focus': {
        const entry = this._resolveRef(tab, args.elementId);
        const res = await this._invokeRpc('FX.focus', { targetId: tab.targetId, frameId: entry.frameId, ref: entry.ref });
        return {
          meta: { ok: true, channel: 'browser', backend: 'firefox_webext', transport: 'webext', action: 'focus', browserTab: tab.key, focused: Boolean(res.focused) },
          text: `Focused ${args.elementId}`,
        };
      }

      case 'set_value': {
        if (elemMatch && elemMatch[2] === 'address') {
          const url = canonicalizeBrowserUrl(String(args.value ?? '').trim()).url.href;
          assertBrowserUrl(url);
          const nav = await this._invokeRpc('FX.navigate', { targetId: tab.targetId, url }, 20000);
          tab.url = nav.url || url;
          tab.title = nav.title || tab.title;
          this._resetTabRefs(tab);
          const baseMeta = {
            ok: true,
            channel: 'browser',
            backend: 'firefox_webext',
            transport: 'webext',
            action: 'set_value',
            browserTab: tab.key,
            url: tab.url,
            title: tab.title,
          };
          return this._maybeObserveAfter(tab, args.observeAfter, baseMeta);
        }
        const entry = this._resolveRef(tab, args.elementId);
        const res = await this._invokeRpc('FX.setValue', {
          targetId: tab.targetId,
          frameId: entry.frameId,
          ref: entry.ref,
          value: String(args.value ?? ''),
        });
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
          params.ref = entry.ref;
          params.frameId = entry.frameId;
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
          baseParams.ref = entry.ref;
          baseParams.frameId = entry.frameId;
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
          dx: args.dx,
          dy: args.dy,
          intoView: args.intoView === true,
        };
        if (elemMatch && elemMatch[2] !== 'address') {
          const entry = this._resolveRef(tab, args.elementId);
          params.ref = entry.ref;
          params.frameId = entry.frameId;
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
          params.fromRef = this._resolveRef(tab, args.fromElementId).ref;
        } else if (Number.isFinite(args.fromX) && Number.isFinite(args.fromY)) {
          params.fromX = args.fromX;
          params.fromY = args.fromY;
        }
        if (toMatch && toMatch[2] !== 'address') {
          params.toRef = this._resolveRef(tab, args.toElementId).ref;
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
        const timeoutMs = Math.max(200, Math.min(Number(args.timeoutMs) || 10000, 30000));
        const deadline = Date.now() + timeoutMs;
        const expectParams = {
          targetId: tab.targetId,
          text: args.text ?? args.name,
          role: args.role,
          rowText: args.rowText,
          urlContains: args.urlContains,
          titleContains: args.titleContains,
          absent: args.absent === true || args.state === 'gone',
          count: args.count,
        };
        if (elemMatch && elemMatch[2] !== 'address') {
          const entry = this._resolveRef(tab, args.elementId);
          expectParams.ref = entry.ref;
          expectParams.frameId = entry.frameId;
        }
        while (Date.now() <= deadline) {
          if (request?.cancelled) fail('COMPUTER_USE_CANCELLED', 'cancelled');
          const res = await this._invokeRpc('FX.expect', expectParams);
          if (res.passed) {
            return {
              meta: { ok: true, channel: 'browser', backend: 'firefox_webext', transport: 'webext', action: 'wait_for', browserTab: tab.key, matched: true },
              text: 'Condition met.',
            };
          }
          await delay(200);
        }
        fail('WAIT_TIMEOUT', `Condition not met within ${timeoutMs}ms on Firefox tab ${tab.key}.`);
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

      case 'batch': {
        const steps = Array.isArray(args.steps) ? args.steps : [];
        if (!steps.length || steps.length > 30) fail('INVALID_ARGUMENTS', 'batch requires 1..30 steps.');
        const stepResults = [];
        const observations = [];
        const collect = args.collectObservations === 'outline' || args.collectObservations === 'content' ? args.collectObservations : null;
        for (let i = 0; i < steps.length; i += 1) {
          if (request?.cancelled) fail('COMPUTER_USE_CANCELLED', 'cancelled');
          const step = steps[i];
          const stepAction = String(step?.action || '').trim();
          const stepArgs = { browserTab: tab.key, ...(step?.arguments || {}) };
          if (step?.target && !stepArgs.target) stepArgs.target = step.target;
          if (stepAction === 'wait') {
            const ms = Math.max(0, Math.min(Number(stepArgs.ms ?? stepArgs.durationMs ?? 200), 10000));
            await delay(ms);
            stepResults.push({ step: i + 1, action: 'wait', ok: true, ms });
            continue;
          }
          if (stepAction === 'expect') {
            const exp = await this._invokeRpc('FX.expect', { targetId: tab.targetId, ...stepArgs });
            if (!exp.passed) {
              fail('EXPECT_FAILED', `batch step ${i + 1} expect failed (${exp.reason || 'mismatch'}).`, { step: i + 1 });
            }
            stepResults.push({ step: i + 1, action: 'expect', ok: true });
            continue;
          }
          const r = await this.run(stepAction, stepArgs, request);
          stepResults.push({ step: i + 1, action: stepAction, ok: true, meta: r.meta });
          if (collect && (stepAction === 'click' || stepAction === 'set_value' || stepAction === 'keypress')) {
            const obs = collect === 'content' ? await this._observeContent(tab) : await this._observeOutline(tab);
            observations.push({ step: i + 1, url: obs.meta.url, title: obs.meta.title, text: obs.text });
          }
        }
        return {
          meta: {
            ok: true,
            channel: 'browser',
            backend: 'firefox_webext',
            transport: 'webext',
            action: 'batch',
            browserTab: tab.key,
            stepsCompleted: stepResults.length,
            trustedClick: false,
            ...(observations.length ? { observations } : {}),
          },
          text: observations.length
            ? observations.map(o => `--- Step ${o.step} (${o.title}) ---\n${o.text}`).join('\n\n')
            : `Completed ${stepResults.length} Firefox batch steps.`,
        };
      }

      default:
        fail('UNSUPPORTED_OPERATION', `Action "${action}" is not supported on Firefox WebExtension tabs.`);
    }
  }
}
