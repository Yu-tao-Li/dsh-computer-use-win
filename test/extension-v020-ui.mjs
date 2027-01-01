// Wave 3.1 UI contract tests for Extension 0.2.0:
// - 4-Tab companion side panel structure, strict CSP, and legacy Library DOM ID preservation
// - Synchronous user-gesture chrome.sidePanel.open({ windowId }) inside popup.js (zero preceding await)
// - Bilingual _locales (zh_CN & en) 100% key parity, zero empty values, zero placeholders
// - Interactive DOM simulation: keyboard tab nav, 3-tier policy switching, exact HTTPS trusted origins,
//   Class A/B handoff messages & privacy curtain, multi-tab borrow checkboxes + circuit breaker,
//   right-click context preview send/discard, on-demand optional permissions, and 10-class diagnostics.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import {
  buildHandoffActionMessage,
  classifyHandoffCard,
  classifyHostDiagnostics,
  createCompanionController,
  parseCommandQuery,
  scoreFuzzyMatch,
  validateTrustedHttpsOrigin,
} from '../extension/library.js';

const extFile = name => readFile(new URL('../extension/' + name, import.meta.url), 'utf8');

// ============================================================================
// 1. Minimal interactive DOM simulator (zero external dependencies)
// ============================================================================
function createFakeElement(tag, attrs = {}, ownerDoc = null) {
  const classes = new Set();
  const listeners = new Map();
  const attributes = new Map();
  const dataset = {};
  const el = {
    tagName: tag.toUpperCase(),
    id: '',
    hidden: false,
    disabled: false,
    checked: false,
    value: '',
    type: '',
    name: '',
    dir: '',
    tabIndex: 0,
    textContent: '',
    children: [],
    parentNode: null,
    dataset,
    style: {
      props: new Map(),
      setProperty(k, v) { this.props.set(k, v); },
      getPropertyValue(k) { return this.props.get(k) || ''; },
    },
    classList: {
      add(...items) { for (const c of items) if (c) classes.add(c); },
      remove(...items) { for (const c of items) classes.delete(c); },
      toggle(c, force) {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c); else classes.add(c);
        } else if (force) classes.add(c); else classes.delete(c);
      },
      contains(c) { return classes.has(c); },
    },
    get className() { return [...classes].join(' '); },
    set className(val) {
      classes.clear();
      for (const part of String(val || '').split(/\s+/).filter(Boolean)) classes.add(part);
    },
    setAttribute(k, v) {
      attributes.set(k, String(v));
      if (k === 'id') this.id = String(v);
      else if (k === 'class') this.className = String(v);
      else if (k === 'hidden') this.hidden = true;
      else if (k === 'disabled') this.disabled = true;
      else if (k === 'type') this.type = String(v);
      else if (k === 'name') this.name = String(v);
      else if (k === 'value') this.value = String(v);
      else if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        dataset[camel] = String(v);
      }
    },
    removeAttribute(k) {
      attributes.delete(k);
      if (k === 'hidden') this.hidden = false;
      else if (k === 'disabled') this.disabled = false;
    },
    getAttribute(k) {
      if (k === 'id') return this.id || null;
      if (k === 'class') return this.className || null;
      return attributes.has(k) ? attributes.get(k) : null;
    },
    append(...nodes) {
      for (const n of nodes) {
        if (typeof n === 'string') {
          this.textContent += n;
        } else if (n) {
          n.parentNode = this;
          this.children.push(n);
        }
      }
    },
    replaceChildren(...nodes) {
      this.children = [];
      this.textContent = '';
      this.append(...nodes);
    },
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    removeEventListener(ev, fn) {
      const fns = listeners.get(ev);
      if (!fns) return;
      const idx = fns.indexOf(fn);
      if (idx >= 0) fns.splice(idx, 1);
    },
    async dispatch(ev, eventObj = {}) {
      const e = { isTrusted: true, currentTarget: this, target: this, preventDefault() { this.defaultPrevented = true; }, defaultPrevented: false, ...eventObj };
      const fns = [...(listeners.get(ev) || [])];
      let last;
      for (const fn of fns) last = fn(e);
      if (last && typeof last.then === 'function') await last;
      return e;
    },
    dispatchSync(ev, eventObj = {}) {
      const e = { isTrusted: true, currentTarget: this, target: this, preventDefault() { this.defaultPrevented = true; }, defaultPrevented: false, ...eventObj };
      for (const fn of [...(listeners.get(ev) || [])]) fn(e);
      return e;
    },
    focus() {
      this.focused = true;
      if (ownerDoc) ownerDoc.activeElement = this;
    },
    setSelectionRange() {},
    scrollIntoView() {},
    querySelectorAll(sel) {
      const out = [];
      const walk = node => {
        for (const child of node.children) {
          if (matchesSelector(child, sel)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    },
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
  };
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

function matchesSelector(el, sel) {
  if (sel.startsWith('#')) return el.id === sel.slice(1);
  if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
  const attrOnly = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(sel);
  if (attrOnly) {
    const [, attr, expected] = attrOnly;
    const actual = el.getAttribute(attr);
    return expected === undefined ? actual !== null : actual === expected;
  }
  const tagAttr = /^([a-z0-9-]+)\[([^=\]]+)(?:="([^"]*)")?\]$/i.exec(sel);
  if (tagAttr) {
    const [, tag, attr, expected] = tagAttr;
    if (el.tagName !== tag.toUpperCase()) return false;
    const actual = el.getAttribute(attr);
    return expected === undefined ? actual !== null : actual === expected;
  }
  return el.tagName === sel.toUpperCase();
}

function parseSimpleHtmlDocument(html) {
  const docListeners = new Map();
  const doc = {
    title: '',
    visibilityState: 'visible',
    activeElement: null,
    documentElement: null,
    getElementById: null,
    querySelectorAll: null,
    querySelector: null,
    createElement: null,
    addEventListener(ev, fn) {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    },
    removeEventListener(ev, fn) {
      const fns = docListeners.get(ev);
      if (!fns) return;
      const idx = fns.indexOf(fn);
      if (idx >= 0) fns.splice(idx, 1);
    },
    async dispatch(ev, eventObj = {}) {
      const e = { isTrusted: true, currentTarget: doc, target: doc, preventDefault() { this.defaultPrevented = true; }, defaultPrevented: false, ...eventObj };
      let last;
      for (const fn of [...(docListeners.get(ev) || [])]) last = fn(e);
      if (last && typeof last.then === 'function') await last;
      return e;
    },
  };
  const root = createFakeElement('document', {}, doc);
  const byId = new Map();
  const stack = [root];
  const voidTags = new Set(['meta', 'link', 'img', 'input', 'br', 'hr']);
  const tagRe = /<\/?([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g;
  let match;
  while ((match = tagRe.exec(html))) {
    const raw = match[0];
    const tag = match[1].toLowerCase();
    const attrStr = match[2] || '';
    if (raw.startsWith('</')) {
      while (stack.length > 1 && stack[stack.length - 1].tagName !== tag.toUpperCase()) stack.pop();
      if (stack.length > 1) stack.pop();
      continue;
    }
    const attrs = {};
    const attrRe = /([a-zA-Z0-9:-]+)(?:="([^"]*)")?/g;
    let a;
    while ((a = attrRe.exec(attrStr))) attrs[a[1]] = a[2] ?? '';
    const el = createFakeElement(tag, attrs, doc);
    if (el.id) byId.set(el.id, el);
    stack[stack.length - 1].append(el);
    if (!voidTags.has(tag) && !raw.endsWith('/>')) stack.push(el);
  }
  doc.documentElement = createFakeElement('html', {}, doc);
  doc.getElementById = id => byId.get(id) || null;
  doc.querySelectorAll = sel => root.querySelectorAll(sel);
  doc.querySelector = sel => root.querySelector(sel);
  doc.createElement = tag => createFakeElement(tag, {}, doc);
  return doc;
}

// ============================================================================
// 2. HTML 4-Tab structure, strict CSP, and preserved legacy IDs
// ============================================================================
const [libraryHtml, libraryJs, libraryCss, popupHtml, popupJs, zhRaw, enRaw] = await Promise.all([
  extFile('library.html'),
  extFile('library.js'),
  extFile('library.css'),
  extFile('popup.html'),
  extFile('popup.js'),
  extFile('_locales/zh_CN/messages.json'),
  extFile('_locales/en/messages.json'),
]);

{
  // Strict CSP preserved verbatim in library.html
  assert.match(
    libraryHtml,
    /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'">/,
    'library.html must keep strict MV3 CSP',
  );
  // Zero inline scripts, zero inline styles, zero inline event handlers, zero external links in library.html
  assert.doesNotMatch(libraryHtml, /<script(?![^>]*\bsrc="library\.js")/i, 'library.html must have no inline or external scripts');
  assert.doesNotMatch(libraryHtml, /<style\b/i, 'library.html must have no inline <style> blocks');
  assert.doesNotMatch(libraryHtml, /\sstyle=/i, 'library.html must not use inline style attributes');
  assert.doesNotMatch(libraryHtml, /\son[a-z]+\s*=/i, 'library.html must not use inline event handlers');
  assert.doesNotMatch(libraryHtml, /https?:\/\/(?!example\.com")/i, 'library.html must not load external URLs');
  assert.doesNotMatch(libraryCss, /https?:\/\//i, 'library.css must have zero external URLs');

  // 4-Tab structure & accessibility attributes
  assert.match(libraryHtml, /role="tablist"/);
  const tabControls = [...libraryHtml.matchAll(/role="tab"[^>]*aria-controls="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(tabControls, ['panel-live', 'panel-workflows', 'panel-library', 'panel-settings']);
  for (const panelId of ['panel-live', 'panel-workflows', 'panel-library', 'panel-settings']) {
    assert.match(libraryHtml, new RegExp(`id="${panelId}"[^>]*role="tabpanel"`));
  }

  // All legacy Library DOM IDs preserved 100%
  for (const id of [
    'heading', 'review', 'request-heading', 'request-details', 'request-disclosure',
    'preview', 'decline', 'review-state', 'choices', 'share', 'review-result',
    'privacy', 'sources', 'search', 'label', 'query', 'submit', 'status', 'results', 'revoke',
  ]) {
    assert.match(libraryHtml, new RegExp(`id="${id}"`), `library.html must preserve legacy ID #${id}`);
  }

  // Raycast-style Command Palette ARIA dialog/listbox structure & glassmorphism CSS
  assert.match(libraryHtml, /id="cmd-palette-trigger"/);
  assert.match(libraryHtml, /id="cmd-palette-dialog"[^>]*role="dialog"[^>]*aria-modal="true"/);
  assert.match(libraryHtml, /id="cmd-palette-input"[^>]*role="combobox"[^>]*aria-controls="cmd-palette-list"/);
  assert.match(libraryHtml, /id="cmd-palette-list"[^>]*role="listbox"/);
  assert.match(libraryCss, /backdrop-filter:\s*blur\(/);

  // All legacy + new Popup DOM IDs preserved
  for (const id of [
    'allow', 'stop', 'stop-record', 'tab-access', 'record-access',
    'extension-update', 'library', 'open-companion',
    'cancel-lock-banner', 'handoff-banner', 'borrow-banner', 'policy-badge',
  ]) {
    assert.match(popupHtml, new RegExp(`id="${id}"`), `popup.html must preserve ID #${id}`);
  }
}

// ============================================================================
// 3. Bilingual _locales 100% key alignment, zero empty values, zero placeholders
// ============================================================================
{
  const zh = JSON.parse(zhRaw);
  const en = JSON.parse(enRaw);
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort(), 'zh_CN and en locale keys must match 100%');
  assert.ok(zh.context_send_to_dsh?.message && en.context_send_to_dsh?.message, 'context_send_to_dsh must be localized');

  const placeholderLeakRe = /\b(?:TODO|TBD|TBA|FIXME|XXX|placeholder|dummy|mock)\b|\?\?|\[insert\b/i;
  for (const [localeName, catalog] of [['zh_CN', zh], ['en', en]]) {
    for (const [key, entry] of Object.entries(catalog)) {
      assert.equal(typeof entry?.message, 'string', `${localeName}.${key}.message must be a string`);
      assert.ok(entry.message.trim().length > 0, `${localeName}.${key}.message must not be empty`);
      assert.doesNotMatch(entry.message, placeholderLeakRe, `${localeName}.${key} must not contain placeholders`);

      const tokens = [...entry.message.matchAll(/\$([A-Z0-9_]+)\$/g)].map(m => m[1].toLowerCase()).sort();
      const declared = Object.keys(entry.placeholders ?? {}).map(k => k.toLowerCase()).sort();
      assert.deepEqual(tokens, declared, `${localeName}.${key} placeholders must match message tokens`);
    }
  }
  for (const key of Object.keys(zh)) {
    const zhPh = Object.keys(zh[key].placeholders ?? {}).sort();
    const enPh = Object.keys(en[key].placeholders ?? {}).sort();
    assert.deepEqual(zhPh, enPh, `Placeholder keys must match between zh_CN and en for ${key}`);
  }
}

// ============================================================================
// 4. popup.js: Synchronous chrome.sidePanel.open({ windowId }) in user gesture
// ============================================================================
{
  // Static check: openCompanionPanelSync must not be async and must have no await before sidePanel.open
  const fnMatch = /function openCompanionPanelSync\(\) \{[\s\S]*?\n\}/.exec(popupJs);
  assert.ok(fnMatch, 'popup.js must define synchronous openCompanionPanelSync()');
  assert.doesNotMatch(fnMatch[0], /\basync\b|\bawait\b/, 'openCompanionPanelSync must contain ZERO async/await');
  assert.match(fnMatch[0], /chrome\.sidePanel\.open\(\{\s*windowId:\s*currentWindowId\s*\}\)/);

  // Runtime gesture check in vm sandbox
  const popupDoc = parseSimpleHtmlDocument(popupHtml);
  const zh = JSON.parse(zhRaw);
  const sidePanelOpens = [];
  const runtimeMessages = [];
  let closedCount = 0;

  const popupChrome = {
    runtime: {
      id: 'ext-v020-popup-test',
      getManifest: () => ({ version: '0.2.0', manifest_version: 3, permissions: ['alarms', 'debugger', 'nativeMessaging', 'sidePanel', 'storage', 'tabGroups', 'tabs'], optional_permissions: ['bookmarks', 'contextMenus', 'downloads', 'history', 'notifications', 'sessions', 'topSites'], side_panel: { default_path: 'library.html' } }),
      getURL: p => 'chrome-extension://ext-v020-popup-test/' + p,
      onMessage: { addListener: () => {} },
      sendMessage: async msg => {
        runtimeMessages.push(msg);
        if (msg.type === 'companion-status') {
          return {
            state: 'waiting',
            allowed: true,
            version: '0.2.0',
            tabs: [],
            userCanceledLock: true,
            hostDiag: { state: 'waiting', stage: 'connect', reason: 'access_denied', errorCode: 'EACCES', win32Error: 5, elevated: true },
            policy: { mode: 'trusted_sites', trustedOrigins: {} },
            handoff: { active: true, handoffId: 'h-pop', revision: 2, state: 'paused', privacyCurtain: true, reason: 'HIGH_RISK_CAPTCHA', summary: 'Solve CAPTCHA', tabId: 42 },
            pendingBorrows: [{ requestId: 'br-1', items: [{ tabId: 101 }, { tabId: 102 }] }],
          };
        }
        if (msg.type === 'tab-access-status' || msg.type === 'record-access-status') return { pending: false, allowed: false };
        if (msg.type === 'library-pending') return { pending: false };
        return { ok: true };
      },
    },
    i18n: {
      getUILanguage: () => 'zh-CN',
      getMessage: (key, args = []) => {
        const entry = zh[key];
        if (!entry) return '';
        let out = entry.message;
        const arr = Array.isArray(args) ? args : [args];
        if (entry.placeholders) {
          for (const [pKey, pDef] of Object.entries(entry.placeholders)) {
            const idx = Number(String(pDef.content).replace('$', '')) - 1;
            out = out.replace(new RegExp(`\\$${pKey}\\$`, 'gi'), arr[idx] ?? '');
          }
        }
        return out;
      },
    },
    windows: { getCurrent: async () => ({ id: 77, type: 'normal', incognito: false }) },
    storage: { local: { get: async () => ({ librarySidePanel: true }), set: async () => {} } },
    permissions: { contains: async () => false, request: async () => true, remove: async () => true },
    contextMenus: { remove: async () => {} },
    sidePanel: {
      open: opts => {
        sidePanelOpens.push(opts);
        return Promise.resolve();
      },
    },
  };

  const popupWin = { close: () => { closedCount++; } };
  const ctx = vm.createContext({
    chrome: popupChrome,
    document: popupDoc,
    window: popupWin,
    dshPopupUpdate: { oldManifest: () => false, install: () => {} },
    dshBrowserTools: { openLibrary: async () => true },
  });
  ctx.globalThis = ctx;
  vm.runInContext(popupJs, ctx);
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));

  // Verify banners, policy badge, stop tooltip & plain access-denied hint rendered (no DACL/elevation/codes)
  const en = JSON.parse(enRaw);
  assert.equal(popupDoc.getElementById('policy-badge').hidden, false);
  assert.equal(popupDoc.getElementById('policy-badge').textContent, zh.popup_policy_trusted_sites.message);
  assert.equal(popupDoc.getElementById('stop').getAttribute('title'), zh.cmd_op_stop_title.message);
  assert.equal(zh.cmd_op_stop_title.message, '停止此浏览器的全部操作');
  assert.equal(en.cmd_op_stop_title.message, 'Stop all actions in this browser');
  assert.equal(popupDoc.getElementById('cancel-lock-banner').hidden, false);
  assert.equal(popupDoc.getElementById('handoff-banner').hidden, false);
  assert.equal(popupDoc.getElementById('handoff-curtain').hidden, false);
  assert.equal(popupDoc.getElementById('borrow-banner').hidden, false);
  const accessDeniedHint = popupDoc.getElementById('hint').textContent;
  assert.equal(accessDeniedHint, '本地连接被拒绝。请确认浏览器和客户端使用同一普通用户账号。若已一致，请检查系统是否限制了本地连接。');
  assert.doesNotMatch(accessDeniedHint, /DACL|管理员|Win32|EACCES|错误码|\(\d+\)/i);
  assert.equal(en.popup_diag_access_denied.message, 'Local connection denied. Check that the browser and client use the same standard user account. If they do, check whether system policy blocks local connections.');
  assert.doesNotMatch(en.popup_diag_access_denied.message, /DACL|Administrator|elevation|Win32|EACCES|\(\d+\)/i);

  // CRITICAL: click #open-companion and assert chrome.sidePanel.open ran SYNCHRONOUSLY before any microtask!
  assert.equal(popupDoc.getElementById('open-companion').disabled, false);
  assert.equal(sidePanelOpens.length, 0);
  popupDoc.getElementById('open-companion').dispatchSync('click', { isTrusted: true });
  assert.equal(sidePanelOpens.length, 1, 'chrome.sidePanel.open MUST be called synchronously inside click handler');
  assert.deepEqual(JSON.parse(JSON.stringify(sidePanelOpens[0])), { windowId: 77 });

  // Banner shortcuts also call chrome.sidePanel.open synchronously
  popupDoc.getElementById('handoff-open').dispatchSync('click', { isTrusted: true });
  assert.equal(sidePanelOpens.length, 2);
  popupDoc.getElementById('borrow-review').dispatchSync('click', { isTrusted: true });
  assert.equal(sidePanelOpens.length, 3);
  await new Promise(r => setImmediate(r));
  assert.ok(closedCount >= 1);

  // Site-session authorization copy: popup_allow_site_note, requester + exact origin with port, and multi-session revoke
  assert.equal(
    zh.popup_allow_site_note.message,
    '允许当前客户端读写该地址下已打开和新开的标签页，可下载文件，最长 30 分钟。停止或断开后需重新授权。',
  );
  assert.equal(
    en.popup_allow_site_note.message,
    'Allows the current client to read and write open and new tabs at this origin, including downloads, for up to 30 minutes. Re-authorization is required after stopping or disconnecting.',
  );
  for (const [uiLang, dict, expectedRevokeMulti] of [
    ['zh-CN', zh, '撤销此网站的全部会话授权'],
    ['en-US', en, 'Revoke all session access for this site'],
  ]) {
    const siteDoc = parseSimpleHtmlDocument(popupHtml);
    const siteChrome = {
      ...popupChrome,
      i18n: {
        getUILanguage: () => uiLang,
        getMessage: (key, args = []) => {
          const entry = dict[key];
          if (!entry) return '';
          let out = entry.message;
          const arr = Array.isArray(args) ? args : [args];
          if (entry.placeholders) {
            for (const [pKey, pDef] of Object.entries(entry.placeholders)) {
              const idx = Number(String(pDef.content).replace('$', '')) - 1;
              out = out.replace(new RegExp(`\\$${pKey}\\$`, 'gi'), arr[idx] ?? '');
            }
          }
          return out;
        },
      },
      runtime: {
        ...popupChrome.runtime,
        sendMessage: async msg => {
          if (msg.type === 'companion-status') {
            return {
              state: 'connected',
              allowed: true,
              version: '0.2.0',
              tabs: [],
              connectedHosts: [
                { id: 'antigravity', name: 'Antigravity', shortName: 'Antigravity', role: 'primary', hostSessionId: 'ag-1' },
                { id: 'dsh', name: 'DeepSeek Harness', shortName: 'DSH', role: 'secondary', hostSessionId: 'dsh-1' },
              ],
            };
          }
          if (msg.type === 'tab-access-status') {
            return {
              pending: true,
              allowed: false,
              requestId: 'req-port-1',
              hostSessionId: 'ag-1',
              origin: 'https://portal.example.com:8443',
              allowSiteScope: true,
              originGranted: true,
              originGrantSessions: 2,
            };
          }
          if (msg.type === 'record-access-status') return { pending: false, allowed: false };
          if (msg.type === 'library-pending') return { pending: false };
          return { ok: true };
        },
      },
    };
    const siteCtx = vm.createContext({
      chrome: siteChrome,
      document: siteDoc,
      window: { close: () => {} },
      dshPopupUpdate: { oldManifest: () => false, install: () => {} },
      dshBrowserTools: { openLibrary: async () => true },
    });
    siteCtx.globalThis = siteCtx;
    vm.runInContext(popupJs, siteCtx);
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    assert.equal(siteDoc.getElementById('tab-access').hidden, false);
    assert.equal(siteDoc.getElementById('tab-origin').textContent, 'Antigravity · https://portal.example.com:8443');
    assert.equal(siteDoc.getElementById('tab-site-note').textContent, dict.popup_allow_site_note.message);
    assert.equal(siteDoc.getElementById('site-grant').hidden, false);
    assert.ok(siteDoc.getElementById('site-grant-label').textContent.includes('https://portal.example.com:8443'));
    assert.ok(siteDoc.getElementById('site-grant-label').textContent.includes('2'));
    assert.equal(siteDoc.getElementById('revoke-site').textContent, expectedRevokeMulti);
    assert.equal(siteDoc.getElementById('revoke-site').getAttribute('title'), expectedRevokeMulti);

    const blocked = { state: 'waiting', allowed: true, version: '0.2.0', hostDiag: { stage: 'connect', reason: 'access_denied', win32Error: 5 } };
    const state = siteDoc.getElementById('state');
    const reconnect = siteDoc.getElementById('reconnect-now');
    siteCtx.show(blocked);
    assert.equal(state.textContent, uiLang === 'zh-CN' ? '连接被拒绝' : 'Connection denied');
    assert.equal(siteDoc.getElementById('hint').textContent, dict.popup_diag_access_denied.message);
    assert.equal(reconnect.hidden, true);
    siteCtx.show({ ...blocked, recording: { origin: 'https://portal.example.com' } });
    assert.equal(state.textContent, dict.popup_recording.message);
    assert.equal(siteDoc.getElementById('stop-record').hidden, false);
    siteCtx.show({ ...blocked, hostDiag: { stage: 'config', reason: 'secret_unreadable', errorCode: 'EACCES' } });
    assert.equal(siteDoc.getElementById('hint').textContent, dict.popup_diag_config_error.message);
    siteCtx.show({ ...blocked, hostDiag: { stage: 'connect', reason: 'waiting_for_dsh' } });
    assert.equal(state.textContent, dict.state_waiting.message);
    assert.equal(reconnect.hidden, false);
    siteCtx.show({ ...blocked, state: 'connected' });
    assert.equal(state.textContent, dict.state_connected.message);
    assert.equal(siteDoc.getElementById('hint').textContent, '');
  }
}

// ============================================================================
// 5. Companion 4-Tab interactive simulation: policy, trusted HTTPS, handoff,
//    task borrow + circuit breaker, context inbox preview, permissions, 10-class diag
// ============================================================================
{
  // 5a. Exact HTTPS validator unit checks
  assert.deepEqual(validateTrustedHttpsOrigin('https://docs.example.com'), { ok: true, origin: 'https://docs.example.com' });
  assert.deepEqual(validateTrustedHttpsOrigin('https://docs.example.com:8443/'), { ok: true, origin: 'https://docs.example.com:8443' });
  for (const [bad, expectedKey] of [
    ['', 'trustedErrEmpty'],
    ['http://example.com', 'trustedErrHttpsOnly'],
    ['https://*.example.com', 'trustedErrWildcard'],
    ['https://example.com/path', 'trustedErrPath'],
    ['https://example.com?a=1', 'trustedErrPath'],
    ['https://user:pw@example.com', 'trustedErrCredentials'],
    ['https://chromewebstore.google.com', 'trustedErrForbiddenHost'],
  ]) {
    const res = validateTrustedHttpsOrigin(bad);
    assert.equal(res.ok, false, `Origin must be rejected: ${bad}`);
    assert.equal(res.errorKey, expectedKey, `Expected errorKey ${expectedKey} for ${bad}`);
  }

  // 5b. Handoff classifier & message builder
  assert.equal(classifyHandoffCard({ active: true, privacyCurtain: true, reason: 'HIGH_RISK_CREDENTIAL_FIELD' }).showConfirmOnce, false);
  assert.equal(classifyHandoffCard({ active: true, privacyCurtain: false, reason: 'HIGH_RISK_FORM_SUBMIT' }).showConfirmOnce, true);
  assert.deepEqual(
    buildHandoffActionMessage('confirm_once', { handoffId: 'h-9', revision: 4, ticketFactors: { taskId: 't1' } }),
    { type: 'handoff-action', op: 'confirm_once', handoffId: 'h-9', revision: 4, ticketFactors: { taskId: 't1' } },
  );

  // 5c. 10-class layered diagnostics classifier covers all 10 categories in zh & en
  const diagCases = [
    ['connected', { state: 'connected', allowed: true, userCanceledLock: false }],
    ['user_canceled_lock', { state: 'off', allowed: true, userCanceledLock: true }],
    ['paused_by_user', { state: 'paused', allowed: false }],
    ['native_host_missing', { state: 'off', allowed: true, error: 'Specified native messaging host not found.' }],
    ['waiting_for_dsh', { state: 'waiting', allowed: true, hostDiag: { stage: 'connect', reason: 'waiting_for_dsh' } }],
    ['config_or_secret_unreadable', { state: 'waiting', allowed: true, hostDiag: { stage: 'config', reason: 'config_unreadable' } }],
    ['access_denied_elevation', { state: 'waiting', allowed: true, hostDiag: { stage: 'connect', reason: 'access_denied', errorCode: 'EACCES', win32Error: 5, elevated: true } }],
    ['handshake_auth_failed', { state: 'waiting', allowed: true, hostDiag: { stage: 'handshake', reason: 'auth_denied' } }],
    ['pipe_conflict_or_failover', { state: 'waiting', allowed: true, hostDiag: { stage: 'connect', reason: 'EXTENSION_PIPE_HELD_BY_OTHER_SESSION' } }],
    ['runtime_io_disconnected', { state: 'off', allowed: true, hostDiag: { stage: 'runtime', reason: 'io_error', errorCode: 'EPIPE' } }],
  ];
  const seenCategories = new Set();
  for (const [expectedCat, payload] of diagCases) {
    seenCategories.add(expectedCat);
    for (const lang of ['zh', 'en']) {
      const out = classifyHostDiagnostics(payload, lang);
      assert.equal(out.category, expectedCat, `Expected category ${expectedCat}`);
      assert.ok(out.title.length > 0 && out.detail.length > 0 && out.advice.length > 0);
    }
  }
  assert.equal(seenCategories.size, 10, 'Must cover all 10 layered diagnostic categories');

  // 5d. Full interactive controller simulation against mock SW backend
  const doc = parseSimpleHtmlDocument(libraryHtml);
  const sentMessages = [];
  const grantedOptPerms = new Set(['downloads']);
  const clipboardCopies = [];

  const swState = {
    state: 'working',
    allowed: true,
    error: '',
    hostDiag: { state: 'connected', stage: 'connected' },
    userCanceledLock: true,
    version: '0.2.0',
    tabs: [101],
    recording: null,
    policy: {
      schemaVersion: 2,
      mode: 'balanced',
      trustedOrigins: {
        'https://wiki.example.com': { origin: 'https://wiki.example.com', addedAt: 1000, expiresAt: Date.now() + 3600_000 },
      },
    },
    borrowedTabs: [
      { tabId: 101, hostSessionId: 'default', taskId: 'task-1', origin: 'https://docs.example.com', access: 'read_only', expiresAt: Date.now() + 900_000 },
    ],
    pendingBorrows: [
      {
        requestId: 'req-b1',
        hostSessionId: 'default',
        taskId: 'task-2',
        items: [
          { tabId: 201, origin: 'https://a.example.com', title: 'Page A', access: 'read_only' },
          { tabId: 202, origin: 'https://b.example.com', title: 'Page B', access: 'read_write' },
        ],
      },
    ],
    handoff: {
      active: true,
      handoffId: 'hoff-ui-1',
      revision: 3,
      state: 'paused',
      privacyCurtain: true,
      reason: 'HIGH_RISK_CAPTCHA',
      summary: 'Complete verification on docs.example.com',
      tabId: 101,
    },
    downloads: [
      { recordId: 'dl-1', suggestedFilename: 'report.pdf', transfer: 'completed', uiProjection: 'completed', executableRisk: false },
    ],
    contextInbox: [
      {
        id: 'ctx-1',
        tabId: 101,
        origin: 'https://docs.example.com',
        title: 'Docs Guide',
        url: 'https://docs.example.com/guide',
        text: 'Previewed selection snippet',
        hasSelection: true,
        truncated: true,
        untrustedPageText: true,
      },
    ],
    diagnostics: { windowMs: 30000, truncated: false, droppedCount: 0, network: [{ resourceType: 'Fetch', status: 403, count: 1 }], console: [] },
  };

  const mockApi = {
    runtime: {
      onMessage: { addListener: () => {} },
      sendMessage: async msg => {
        sentMessages.push(msg);
        switch (msg.type) {
          case 'companion-status': return structuredClone(swState);
          case 'tab-access-status': return { pending: false, allowed: true };
          case 'record-access-status': return { pending: false, allowed: false };
          case 'resume-after-cancel':
            swState.userCanceledLock = false;
            return structuredClone(swState);
          case 'policy-set-mode':
            swState.policy.mode = msg.mode;
            return { ok: true, policy: structuredClone(swState.policy) };
          case 'policy-add-trusted-origin':
            swState.policy.trustedOrigins[msg.origin] = { origin: msg.origin, addedAt: Date.now(), expiresAt: Date.now() + (msg.ttlMs || 86400000) };
            return { ok: true, entry: swState.policy.trustedOrigins[msg.origin], policy: structuredClone(swState.policy) };
          case 'policy-revoke-trusted-origin':
            delete swState.policy.trustedOrigins[msg.origin];
            return { ok: true, revoked: true, origin: msg.origin, policy: structuredClone(swState.policy) };
          case 'policy-reset-circuit-breaker':
            return { ok: true, sessionKey: 'default', tripped: false, effectiveMode: swState.policy.mode };
          case 'handoff-action':
            return { ok: true, action: { op: msg.op, handoffId: msg.handoffId, revision: msg.revision } };
          case 'tab-borrow-approve':
            swState.pendingBorrows = [];
            return { ok: true, approvedTabIds: msg.tabIds };
          case 'tab-borrow-deny':
            swState.pendingBorrows = [];
            return { ok: true, denied: true, circuitBreaker: { sessionKey: 'default', consecutiveDenials: 3, tripped: true, effectiveMode: 'strict', downgradedFrom: 'balanced' } };
          case 'tab-borrow-return':
            swState.borrowedTabs = swState.borrowedTabs.filter(t => !(msg.tabIds || []).includes(t.tabId));
            return { ok: true, returnedTabIds: msg.tabIds || [], closedCount: 0 };
          case 'context-inbox-send':
            swState.contextInbox = swState.contextInbox.filter(c => c.id !== msg.id);
            return { ok: true, shared: { id: msg.id, untrustedPageText: true } };
          case 'context-inbox-discard':
            swState.contextInbox = swState.contextInbox.filter(c => c.id !== msg.id);
            return { ok: true };
          default:
            return { ok: true };
        }
      },
    },
    tabs: {
      get: async id => ({ id, url: 'https://docs.example.com/guide?secret=1' }),
      query: async () => [{ id: 101, url: 'https://docs.example.com/guide' }],
    },
    permissions: {
      contains: async ({ permissions }) => permissions.every(p => grantedOptPerms.has(p)),
      request: async ({ permissions }) => { for (const p of permissions) grantedOptPerms.add(p); return true; },
      remove: async ({ permissions }) => { for (const p of permissions) grantedOptPerms.delete(p); return true; },
      onAdded: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
    },
    contextMenus: { remove: async () => {} },
  };
  const mockWin = { navigator: { clipboard: { writeText: async t => { clipboardCopies.push(t); } } } };

  const controller = createCompanionController({ api: mockApi, doc, win: mockWin, lang: 'zh', windowId: 1 });
  await controller.refresh();

  // A Firefox user must not be offered unavailable recording or alert actions.
  const fxHtml = await readFile(new URL('../extension-firefox/library.html', import.meta.url), 'utf8');
  const fxManifest = JSON.parse(await readFile(new URL('../extension-firefox/manifest.json', import.meta.url), 'utf8'));
  assert.ok(!fxManifest.optional_permissions.includes('notifications'));
  for (const lang of ['en', 'zh']) {
    const fxDoc = parseSimpleHtmlDocument(fxHtml);
    const fx = createCompanionController({ api: mockApi, doc: fxDoc, win: mockWin, lang, windowId: 1 });
    try {
      await fx.refresh();
      assert.ok(fxDoc.getElementById('tab-btn-workflows').hidden);
      assert.ok(fxDoc.getElementById('cmd-chip-workflows').hidden);
      for (const key of ['contextMenus', 'notifications']) {
        assert.ok(fxDoc.querySelector(`input[data-opt-perm="${key}"]`).disabled);
      }
      await fxDoc.getElementById('companion-tabs').dispatch('keydown', { key: 'ArrowRight' });
      assert.equal(fx.getActiveTab(), 'library');
      fx.selectTab('workflows');
      assert.equal(fx.getActiveTab(), 'library');
      for (const query of ['', '@', 'recording', '录制']) {
        fx.openCommandPalette(query);
        const ids = fxDoc.getElementById('cmd-palette-list').children.map(el => el.getAttribute('data-cmd-id'));
        if (!query) assert.ok(ids.includes('cmd-tab-library'));
        assert.ok(!ids.some(id => /^cmd-(wf-|toggle-recording|tab-workflows)/.test(id)));
        fx.closeCommandPalette();
      }
    } finally {
      fx.destroy();
    }
  }

  // Keyboard navigation across 4 tabs
  assert.equal(controller.getActiveTab(), 'live');
  await doc.getElementById('companion-tabs').dispatch('keydown', { key: 'ArrowRight' });
  assert.equal(controller.getActiveTab(), 'workflows');
  await doc.getElementById('companion-tabs').dispatch('keydown', { key: 'End' });
  assert.equal(controller.getActiveTab(), 'settings');
  await doc.getElementById('companion-tabs').dispatch('keydown', { key: 'Home' });
  assert.equal(controller.getActiveTab(), 'live');

  // Privacy curtain + Class A handoff rendered without confirm_once button
  assert.equal(doc.getElementById('live-curtain-banner').hidden, false);
  assert.equal(doc.getElementById('live-curtain-banner').textContent, '隐私幕布已开启。网页读取和截图已暂停。');
  assert.equal(doc.getElementById('handoff-where').textContent, 'https://docs.example.com');
  assert.equal(doc.getElementById('handoff-btn-complete').hidden, false);
  assert.equal(doc.getElementById('handoff-btn-confirm').hidden, true);
  await doc.getElementById('handoff-btn-complete').dispatch('click');
  assert.ok(sentMessages.some(m => m.type === 'handoff-action' && m.op === 'complete' && m.handoffId === 'hoff-ui-1' && m.revision === 3));

  // Switch handoff to Class B -> confirm_once & takeover shown, complete hidden
  swState.handoff = {
    active: true, handoffId: 'hoff-b2', revision: 5, state: 'awaiting_confirmation',
    privacyCurtain: false, reason: 'HIGH_RISK_FORM_SUBMIT', summary: 'Submit expense form', tabId: 101,
    ticketFactors: { taskId: 't-exp', docEpoch: 1, targetRecord: 'n1', actionKind: 'form_submit', destination: 'https://docs.example.com/submit', summaryHash: 'sha256:abc' },
  };
  await controller.refresh();
  assert.equal(doc.getElementById('handoff-btn-confirm').hidden, false);
  assert.equal(doc.getElementById('handoff-btn-takeover').hidden, false);
  assert.equal(doc.getElementById('handoff-btn-complete').hidden, true);
  await doc.getElementById('handoff-btn-confirm').dispatch('click');
  const confirmMsg = sentMessages.find(m => m.type === 'handoff-action' && m.op === 'confirm_once');
  assert.ok(confirmMsg && confirmMsg.handoffId === 'hoff-b2' && confirmMsg.ticketFactors?.actionKind === 'form_submit');

  // Cancel-lock unlock button sends resume-after-cancel
  assert.equal(doc.getElementById('live-cancel-lock').hidden, false);
  await doc.getElementById('live-resume-cancel').dispatch('click');
  assert.ok(sentMessages.some(m => m.type === 'resume-after-cancel'));
  assert.equal(doc.getElementById('live-cancel-lock').hidden, true);

  // Pending task borrow checkboxes: uncheck tab 202, approve only tab 201
  const pendingCbs = doc.getElementById('live-borrow-pending-list').querySelectorAll('input');
  assert.equal(pendingCbs.length, 2);
  pendingCbs[1].checked = false;
  await pendingCbs[1].dispatch('change');
  const approveBtn = doc.getElementById('live-borrow-pending-list').querySelector('.btn-primary');
  await approveBtn.dispatch('click');
  const approveMsg = sentMessages.find(m => m.type === 'tab-borrow-approve');
  assert.deepEqual(approveMsg, { type: 'tab-borrow-approve', requestId: 'req-b1', tabIds: [201] });

  // Deny borrow -> circuit breaker trips -> manual reset clears it
  swState.pendingBorrows = [{
    requestId: 'req-b2',
    hostSessionId: 'default',
    taskId: 'task-3',
    items: [{ tabId: 203, origin: 'https://c.example.com', title: 'Page C', access: 'read_only' }],
  }];
  await controller.refresh();
  const denyBtn = doc.getElementById('live-borrow-pending-list').querySelector('.btn-subtle');
  await denyBtn.dispatch('click');
  assert.ok(sentMessages.some(m => m.type === 'tab-borrow-deny' && m.requestId === 'req-b2'));
  assert.match(doc.getElementById('settings-circuit-text').textContent, /已拒绝.*次请求，目前只允许操作单个标签页/);
  await doc.getElementById('settings-circuit-reset').dispatch('click');
  assert.ok(sentMessages.some(m => m.type === 'policy-reset-circuit-breaker'));
  assert.match(doc.getElementById('settings-circuit-text').textContent, /正常/);

  // Borrowed tab single revoke button sends tab-borrow-return (never closes user tab)
  const revokeBorrowedBtn = doc.getElementById('live-borrowed-list').querySelector('.btn-subtle');
  await revokeBorrowedBtn.dispatch('click');
  assert.ok(sentMessages.some(m => m.type === 'tab-borrow-return' && Array.isArray(m.tabIds) && m.tabIds[0] === 101));

  // Right-click context preview: confirm send triggers context-inbox-send; discard triggers context-inbox-discard
  assert.equal(doc.getElementById('live-context-empty').hidden, true);
  const ctxSendBtn = doc.getElementById('live-context-list').querySelector('.btn-primary');
  await ctxSendBtn.dispatch('click');
  assert.ok(sentMessages.some(m => m.type === 'context-inbox-send' && m.id === 'ctx-1'));
  assert.equal(doc.getElementById('live-context-empty').hidden, false);

  swState.contextInbox = [{
    id: 'ctx-2', tabId: 101, origin: 'https://docs.example.com', title: 'Docs 2',
    url: 'https://docs.example.com/2', text: 'Discard me', hasSelection: true, truncated: false, untrustedPageText: true,
  }];
  await controller.refresh();
  const ctxDiscardBtn = doc.getElementById('live-context-list').querySelector('.btn-subtle');
  await ctxDiscardBtn.dispatch('click');
  assert.ok(sentMessages.some(m => m.type === 'context-inbox-discard' && m.id === 'ctx-2'));

  // Demonstration recording live summary & stop recording button in Tab 2
  swState.recording = { tabId: 101, recordingId: 'rec-ui-1', origin: 'https://docs.example.com', startedAt: Date.now(), deadline: Date.now() + 180_000, blockedCount: 2 };
  await controller.refresh();
  assert.equal(doc.getElementById('workflow-live-summary').hidden, false);
  assert.equal(doc.getElementById('workflow-rec-origin').textContent, 'https://docs.example.com');
  assert.equal(doc.getElementById('workflow-rec-blocked').textContent, '2');
  await doc.getElementById('workflow-stop-btn').dispatch('click');
  assert.ok(sentMessages.some(m => m.type === 'stop-recording'));

  // Policy 3-tier switch to trusted_sites
  const trustedRadio = doc.querySelector('input[value="trusted_sites"]');
  await trustedRadio.dispatch('change');
  assert.ok(sentMessages.some(m => m.type === 'policy-set-mode' && m.mode === 'trusted_sites'));

  // Trusted HTTPS form rejects wildcard without calling SW, accepts exact HTTPS
  const beforeAddLen = sentMessages.length;
  doc.getElementById('trusted-origin-input').value = 'https://*.evil.test';
  await doc.getElementById('trusted-origin-form').dispatch('submit');
  assert.equal(sentMessages.slice(beforeAddLen).some(m => m.type === 'policy-add-trusted-origin'), false);
  assert.match(doc.getElementById('trusted-origin-feedback').textContent, /通配符/);

  doc.getElementById('trusted-origin-input').value = 'https://erp.example.com';
  doc.getElementById('trusted-origin-ttl').value = '604800000';
  await doc.getElementById('trusted-origin-form').dispatch('submit');
  assert.ok(sentMessages.some(m => m.type === 'policy-add-trusted-origin' && m.origin === 'https://erp.example.com' && m.ttlMs === 604800000));

  // Optional permission on-demand switch for notifications
  const notifSwitch = doc.querySelector('input[data-opt-perm="notifications"]');
  assert.equal(notifSwitch.checked, false);
  notifSwitch.checked = true;
  await notifSwitch.dispatch('change');
  assert.equal(grantedOptPerms.has('notifications'), true);

  // Copy sanitized diagnostics snapshot (zero URLs or secrets)
  await doc.getElementById('diag-copy-btn').dispatch('click');
  assert.equal(clipboardCopies.length, 1);
  assert.equal(clipboardCopies[0].includes('secret=1'), false);
  assert.equal(JSON.parse(clipboardCopies[0]).webMcpReadOnly, true);

  controller.destroy();
}

// ============================================================================
// 6. Raycast-style Command Palette (Ctrl+K / Cmd+K / '/', > / # / @ prefixes,
//    bilingual fuzzy filter, ArrowUp/ArrowDown + Enter execution, Esc close)
// ============================================================================
{
  // 6a. Prefix parser & bilingual fuzzy scorer unit tests
  assert.deepEqual(parseCommandQuery(''), { mode: 'commands', prefix: '', query: '' });
  assert.deepEqual(parseCommandQuery('  strict  '), { mode: 'commands', prefix: '', query: 'strict' });
  assert.deepEqual(parseCommandQuery('> 严格'), { mode: 'commands', prefix: '>', query: '严格' });
  assert.deepEqual(parseCommandQuery('＞diag'), { mode: 'commands', prefix: '>', query: 'diag' });
  assert.deepEqual(parseCommandQuery('#docs'), { mode: 'tabs', prefix: '#', query: 'docs' });
  assert.deepEqual(parseCommandQuery('＃ 305'), { mode: 'tabs', prefix: '#', query: '305' });
  assert.deepEqual(parseCommandQuery('@配方'), { mode: 'workflows', prefix: '@', query: '配方' });
  assert.deepEqual(parseCommandQuery('＠extract'), { mode: 'workflows', prefix: '@', query: 'extract' });

  assert.equal(scoreFuzzyMatch('严格', { primary: '切换授权档位：严格单标签', secondary: '', keywords: '' }).matched, true);
  assert.equal(scoreFuzzyMatch('严标', { primary: '切换授权档位：严格单标签', secondary: '', keywords: '' }).matched, true);
  assert.equal(scoreFuzzyMatch('policy strict', { primary: '切换授权档位：严格单标签', secondary: '', keywords: 'policy strict single' }).matched, true);
  assert.equal(scoreFuzzyMatch('nonexistent-xyz', { primary: '刷新诊断', secondary: '', keywords: 'refresh diag' }).matched, false);

  // 6b. Interactive DOM simulation for Command Palette hotkeys, prefixes & execution
  const doc = parseSimpleHtmlDocument(libraryHtml);
  const sentMessages = [];
  const tabUpdates = [];
  const windowUpdates = [];
  const clipboardCopies = [];

  const swState = {
    state: 'working',
    allowed: true,
    error: '',
    hostDiag: { state: 'connected', stage: 'connected' },
    userCanceledLock: false,
    version: '0.2.0',
    tabs: [101],
    recording: { tabId: 101, recordingId: 'rec-cmd-1', origin: 'https://docs.example.com', startedAt: Date.now(), deadline: Date.now() + 120_000, blockedCount: 0 },
    policy: {
      schemaVersion: 2,
      mode: 'balanced',
      trustedOrigins: {
        'https://wiki.example.com': { origin: 'https://wiki.example.com', addedAt: 1000, expiresAt: Date.now() + 3600_000 },
      },
    },
    borrowedTabs: [
      { tabId: 101, hostSessionId: 'default', taskId: 'task-1', origin: 'https://docs.example.com', access: 'read_only', expiresAt: Date.now() + 900_000 },
    ],
    pendingBorrows: [],
    handoff: { active: false, state: 'idle', privacyCurtain: false },
    downloads: [],
    contextInbox: [],
    diagnostics: { windowMs: 30000, truncated: false, droppedCount: 0, network: [], console: [] },
  };

  const openTabs = [
    { id: 101, windowId: 1, title: 'Docs Guide', url: 'https://docs.example.com/guide?token=secret', active: false, incognito: false },
    { id: 305, windowId: 1, title: 'API Reference Portal', url: 'https://api.example.com/v2/ref', active: true, incognito: false },
    { id: 999, windowId: 2, title: 'Incognito Secret', url: 'https://private.example.com/', active: false, incognito: true },
  ];

  const mockApi = {
    runtime: {
      getURL: p => 'chrome-extension://ext-cmd-test/' + p,
      onMessage: { addListener: () => {} },
      sendMessage: async msg => {
        sentMessages.push(msg);
        switch (msg.type) {
          case 'companion-status': return structuredClone(swState);
          case 'tab-access-status': return { pending: false, allowed: true };
          case 'record-access-status': return { pending: false, allowed: false };
          case 'policy-set-mode':
            swState.policy.mode = msg.mode;
            return { ok: true, policy: structuredClone(swState.policy) };
          case 'stop':
            swState.state = 'connected';
            swState.tabs = [];
            return structuredClone(swState);
          case 'allow':
            swState.allowed = msg.value;
            swState.state = msg.value ? 'connected' : 'paused';
            return structuredClone(swState);
          case 'stop-recording':
            swState.recording = null;
            return structuredClone(swState);
          case 'tab-borrow-return':
            swState.borrowedTabs = [];
            return { ok: true, returnedTabIds: [101], closedCount: 0 };
          default:
            return { ok: true };
        }
      },
    },
    tabs: {
      get: async id => openTabs.find(t => t.id === id) || null,
      query: async () => structuredClone(openTabs),
      update: async (id, props) => {
        tabUpdates.push({ id, props });
        return { id, windowId: 1, ...props };
      },
    },
    windows: {
      update: async (id, props) => { windowUpdates.push({ id, props }); },
    },
    permissions: {
      contains: async () => false,
      request: async () => true,
      remove: async () => true,
      onAdded: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
    },
  };
  const mockWin = { navigator: { platform: 'Win32', clipboard: { writeText: async t => { clipboardCopies.push(t); } } } };

  const controller = createCompanionController({ api: mockApi, doc, win: mockWin, lang: 'zh', windowId: 1 });
  await controller.refresh();

  const backdrop = doc.getElementById('cmd-palette-backdrop');
  const input = doc.getElementById('cmd-palette-input');
  const list = doc.getElementById('cmd-palette-list');
  const triggerBtn = doc.getElementById('cmd-palette-trigger');

  // Header trigger button is visible with Ctrl+K badge; dialog starts hidden
  assert.equal(doc.getElementById('cmd-trigger-kbd').textContent, 'Ctrl+K');
  assert.equal(backdrop.hidden, true);
  assert.equal(controller.isCommandPaletteOpen(), false);

  // 1) Open via Ctrl+K, verify listbox options + Enter kbd badge, close via Esc
  const ctrlKEv = await doc.dispatch('keydown', { key: 'k', ctrlKey: true });
  assert.equal(ctrlKEv.defaultPrevented, true);
  assert.equal(controller.isCommandPaletteOpen(), true);
  assert.equal(backdrop.hidden, false);
  assert.equal(input.getAttribute('aria-expanded'), 'true');
  assert.equal(doc.activeElement, input);
  assert.ok(list.children.length >= 10, 'Default commands mode should list operations and 4 tab switches');
  assert.equal(list.children[0].getAttribute('role'), 'option');
  assert.equal(list.children[0].getAttribute('aria-selected'), 'true');
  assert.equal(list.children[0].querySelector('kbd').textContent, 'Enter');

  await input.dispatch('keydown', { key: 'Escape' });
  assert.equal(controller.isCommandPaletteOpen(), false);
  assert.equal(backdrop.hidden, true);
  assert.equal(input.getAttribute('aria-expanded'), 'false');

  // 2) macOS Cmd+K (metaKey) opens & toggles closed
  await doc.dispatch('keydown', { key: 'k', metaKey: true });
  assert.equal(controller.isCommandPaletteOpen(), true);
  await doc.dispatch('keydown', { key: 'k', metaKey: true });
  assert.equal(controller.isCommandPaletteOpen(), false);

  // 3) '/' ignored when typing in an input, opens palette when no editable input is focused
  const libQueryInput = doc.getElementById('query');
  libQueryInput.focus();
  await doc.dispatch('keydown', { key: '/', target: libQueryInput });
  assert.equal(controller.isCommandPaletteOpen(), false, "'/' must not hijack focused text inputs");

  doc.activeElement = null;
  const slashEv = await doc.dispatch('keydown', { key: '/' });
  assert.equal(slashEv.defaultPrevented, true);
  assert.equal(controller.isCommandPaletteOpen(), true);
  assert.equal(input.value, '');

  // 4) '>' prefix + bilingual fuzzy search ('> policy tier') + ArrowDown/ArrowUp + Enter executes policy switch
  input.value = '> policy tier';
  await input.dispatch('input');
  assert.equal(doc.getElementById('cmd-mode-prefix').textContent, '>');
  assert.equal(list.children.length, 3, 'Should filter to all 3 access policy tier commands');
  assert.equal(list.children[0].dataset.cmdId, 'cmd-policy-strict');
  assert.equal(list.children[1].dataset.cmdId, 'cmd-policy-balanced');
  assert.equal(list.children[2].dataset.cmdId, 'cmd-policy-trusted');
  assert.equal(input.getAttribute('aria-activedescendant'), 'cmd-opt-0');

  // ArrowDown -> balanced, ArrowDown -> trusted_sites, ArrowUp -> balanced, ArrowDown -> trusted_sites
  await input.dispatch('keydown', { key: 'ArrowDown' });
  assert.equal(list.children[1].getAttribute('aria-selected'), 'true');
  assert.equal(list.children[0].getAttribute('aria-selected'), 'false');
  assert.equal(input.getAttribute('aria-activedescendant'), 'cmd-opt-1');

  await input.dispatch('keydown', { key: 'ArrowDown' });
  assert.equal(list.children[2].getAttribute('aria-selected'), 'true');
  assert.equal(input.getAttribute('aria-activedescendant'), 'cmd-opt-2');

  await input.dispatch('keydown', { key: 'ArrowUp' });
  assert.equal(list.children[1].getAttribute('aria-selected'), 'true');
  await input.dispatch('keydown', { key: 'ArrowDown' });
  assert.equal(list.children[2].getAttribute('aria-selected'), 'true');

  // Execute trusted_sites via Enter
  await input.dispatch('keydown', { key: 'Enter' });
  assert.equal(controller.isCommandPaletteOpen(), false);
  assert.ok(sentMessages.some(m => m.type === 'policy-set-mode' && m.mode === 'trusted_sites'));

  // 5) Operations via command palette: stop recording, return all borrowed tabs, pause, stop task, refresh diagnostics, switch tab
  await triggerBtn.dispatch('click');
  assert.equal(controller.isCommandPaletteOpen(), true);
  input.value = '> stop rec';
  await input.dispatch('input');
  assert.equal(list.children[0].dataset.cmdId, 'cmd-toggle-recording');
  await input.dispatch('keydown', { key: 'Enter' });
  assert.ok(sentMessages.some(m => m.type === 'stop-recording'));

  await doc.dispatch('keydown', { key: 'k', ctrlKey: true });
  input.value = '收回';
  await input.dispatch('input');
  assert.equal(list.children[0].dataset.cmdId, 'cmd-return-borrowed');
  await input.dispatch('keydown', { key: 'Enter' });
  assert.ok(sentMessages.some(m => m.type === 'tab-borrow-return'));

  await doc.dispatch('keydown', { key: 'k', ctrlKey: true });
  input.value = '> pause';
  await input.dispatch('input');
  assert.equal(list.children[0].dataset.cmdId, 'cmd-toggle-pause');
  await input.dispatch('keydown', { key: 'Enter' });
  assert.ok(sentMessages.some(m => m.type === 'allow' && m.value === false));

  await doc.dispatch('keydown', { key: 'k', ctrlKey: true });
  input.value = '> 刷新诊断';
  await input.dispatch('input');
  assert.equal(list.children[0].dataset.cmdId, 'cmd-refresh-diag');
  await input.dispatch('keydown', { key: 'Enter' });
  assert.equal(controller.getActiveTab(), 'settings');

  await doc.dispatch('keydown', { key: 'k', ctrlKey: true });
  input.value = '> 资料库';
  await input.dispatch('input');
  assert.equal(list.children[0].dataset.cmdId, 'cmd-tab-library');
  await input.dispatch('keydown', { key: 'Enter' });
  assert.equal(controller.getActiveTab(), 'library');

  // 6) '#' tab quick switch: filters borrowed & open non-incognito tabs, ArrowDown + Enter calls tabs.update(id, { active: true })
  await doc.dispatch('keydown', { key: 'k', ctrlKey: true });
  await new Promise(r => setImmediate(r));
  input.value = '#';
  await input.dispatch('input');
  await new Promise(r => setImmediate(r));
  assert.equal(doc.getElementById('cmd-mode-prefix').textContent, '#');
  assert.equal(list.children.length, 2, 'Incognito tab 999 must be excluded from # tab switcher');
  assert.equal(list.children[0].dataset.cmdId, 'cmd-tab-item-101');
  assert.equal(list.children[1].dataset.cmdId, 'cmd-tab-item-305');
  // Ensure query tokens are sanitized from tab display
  assert.equal(list.children[0].querySelector('.cmd-item-desc').textContent.includes('token=secret'), false);

  await input.dispatch('keydown', { key: 'ArrowDown' });
  assert.equal(list.children[1].getAttribute('aria-selected'), 'true');
  await input.dispatch('keydown', { key: 'Enter' });
  assert.equal(controller.isCommandPaletteOpen(), false);
  assert.deepEqual(tabUpdates, [{ id: 305, props: { active: true } }]);
  assert.deepEqual(windowUpdates, [{ id: 1, props: { focused: true } }]);

  // Also verify stop-task operation via '>'
  await doc.dispatch('keydown', { key: 'k', ctrlKey: true });
  input.value = '> 停止此浏览器的全部操作';
  await input.dispatch('input');
  assert.equal(list.children[0].dataset.cmdId, 'cmd-stop-task');
  assert.equal(list.children[0].querySelector('.cmd-item-title').textContent, '停止此浏览器的全部操作');
  await input.dispatch('keydown', { key: 'Enter' });
  assert.ok(sentMessages.some(m => m.type === 'stop'));

  // 7) '@' workflows & site recipes: fuzzy search copies trigger prompt or jumps to workflows tab
  await doc.dispatch('keydown', { key: 'k', ctrlKey: true });
  input.value = '@extract';
  await input.dispatch('input');
  assert.equal(doc.getElementById('cmd-mode-prefix').textContent, '@');
  assert.ok(list.children.length >= 1);
  assert.equal(list.children[0].dataset.cmdId, 'cmd-wf-recipe-extract');
  await input.dispatch('keydown', { key: 'Enter' });
  assert.equal(clipboardCopies.length, 1);
  assert.match(clipboardCopies[0], /表格|列表/);

  await doc.dispatch('keydown', { key: 'k', ctrlKey: true });
  input.value = '@wiki.example.com';
  await input.dispatch('input');
  assert.equal(list.children[0].dataset.cmdId, 'cmd-wf-site-https://wiki.example.com');
  await input.dispatch('keydown', { key: 'Enter' });
  assert.equal(clipboardCopies.length, 2);
  assert.match(clipboardCopies[1], /https:\/\/wiki\.example\.com/);

  await doc.dispatch('keydown', { key: 'k', ctrlKey: true });
  input.value = '@工作流';
  await input.dispatch('input');
  assert.equal(list.children[0].dataset.cmdId, 'cmd-wf-workbench');
  await input.dispatch('keydown', { key: 'Enter' });
  assert.equal(controller.getActiveTab(), 'workflows');

  // 8) English locale with chrome.i18n integration + Esc close via document keydown
  controller.destroy();
  const enDoc = parseSimpleHtmlDocument(libraryHtml);
  const enDict = JSON.parse(enRaw);
  const enApi = {
    ...mockApi,
    i18n: {
      getMessage: key => enDict[key]?.message || '',
    },
  };
  const enController = createCompanionController({ api: enApi, doc: enDoc, win: mockWin, lang: 'en', windowId: 1 });
  assert.equal(enDoc.getElementById('cmd-trigger-text').textContent, enDict.cmd_trigger_label.message);
  await enDoc.dispatch('keydown', { key: 'k', ctrlKey: true });
  assert.equal(enController.isCommandPaletteOpen(), true);
  await enDoc.dispatch('keydown', { key: 'Escape' });
  assert.equal(enController.isCommandPaletteOpen(), false);
  enController.destroy();
}

console.log(JSON.stringify({
  passed: true,
  suite: 'extension-v020-ui',
  fourTabCspAndLegacyIds: true,
  locales100PercentParity: true,
  syncSidePanelOpenGesture: true,
  policyTrustedHttpsHandoffBorrowContextDiag: true,
  commandPaletteRaycastCtrlK: true,
}));
