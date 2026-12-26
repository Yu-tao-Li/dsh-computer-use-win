// Unit + live Firefox 162 end-to-end verification for Firefox MV3 Browser Connector 0.2.0
// and BrowserLane's lazy-loaded FirefoxExtensionBrowser (transport: 'webext').
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { BrowserLane, getLazyModuleLoadStatus, runBatchExpect } from '../mcp/browser.mjs';
import { handshakeMac, LineSocket, negotiateExtensionCapabilities, serveExtension } from '../mcp/browser-extension.mjs';
import { cscPath } from '../mcp/browser-extension-install.mjs';
import { FirefoxExtensionBrowser } from '../mcp/browser-firefox-extension.mjs';
import { assembleFirefoxExtension, auditFirefoxSources } from '../scripts/build-firefox-extension.mjs';
import { McpTestClient } from './mcp-test-client.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

async function poll(fn, label, maxTries = 120, waitMs = 100) {
  for (let i = 0; i < maxTries; i++) {
    const v = await fn();
    if (v) return v;
    await delay(waitMs);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function createLoopbackSocketPair() {
  const aToB = new PassThrough();
  const bToA = new PassThrough();
  const makeSide = (readable, writable) => {
    const s = new PassThrough();
    readable.on('data', chunk => s.emit('data', chunk));
    readable.on('close', () => s.emit('close'));
    const origWrite = s.write.bind(s);
    s.write = (chunk, ...rest) => writable.write(chunk, ...rest);
    s.destroy = () => {
      try { writable.end(); } catch {}
      s.emit('close');
    };
    return s;
  };
  return [makeSide(bToA, aToB), makeSide(aToB, bToA)];
}

// ---------------------------------------------------------------------------
// Part 1: Deterministic offline unit & protocol tests (CI-safe everywhere)
// ---------------------------------------------------------------------------
async function runOfflineTests() {
  // 1. Assemble + AMO manifest + static security audit
  const auditDir = mkdtempSync(path.join(os.tmpdir(), 'wcu-fx-audit-'));
  let audit;
  try {
    audit = assembleFirefoxExtension(auditDir);
    for (const [locale, expected] of [['zh_CN', 'Computer Use Win 浏览器连接扩展'], ['en', 'Computer Use Win Browser Connector']]) {
      const messages = JSON.parse(readFileSync(path.join(auditDir, '_locales', locale, 'messages.json'), 'utf8'));
      assert.equal(messages.name.message, expected);
      assert.match(messages.description.message, /DeepSeek Harness/);
      assert.doesNotMatch(JSON.stringify(messages), /\bDSH\b|\bCUWin\b|\bWinCU\b/i);
      if (locale === 'zh_CN') {
        assert.equal(messages.popup_cancel_lock_title.message, '连接已锁定');
        assert.equal(messages.popup_cancel_lock_body.message, '浏览器操控已停止。解除锁定后可继续。');
        assert.equal(messages.live_cancel_lock_body.message, '浏览器操控已停止。解除锁定后可继续。');
        assert.equal(messages.notify_cancel_lock_body.message, '浏览器操控已停止。解除锁定后可继续。');
        assert.equal(messages.popup_resume_cancel.message, '解除连接锁定');
      } else {
        assert.equal(messages.popup_cancel_lock_title.message, 'Connection locked');
        assert.equal(messages.popup_cancel_lock_body.message, 'Browser control stopped. Unlock to continue.');
        assert.equal(messages.live_cancel_lock_body.message, 'Browser control stopped. Unlock to continue.');
        assert.equal(messages.notify_cancel_lock_body.message, 'Browser control stopped. Unlock to continue.');
        assert.equal(messages.popup_resume_cancel.message, 'Unlock connection');
      }
      assert.doesNotMatch(JSON.stringify(messages), /调试栏|调试横幅|debugging bar|debugging banner|debugger bar/i);
    }
  } finally {
    rmSync(auditDir, { recursive: true, force: true });
  }
  assert.equal(audit.ok, true, `Firefox AMO audit failed: ${audit.errors.join('; ')}`);
  assert.equal(audit.version, '0.2.1');
  assert.equal(audit.id, 'computer-use-win@computeruse.win');

  // 1a. Verify Firefox generic stop-lock copy across UI sources (zero debugger-bar wording)
  // and exercise extension-firefox/popup.js renderExtensionName brand span split.
  {
    const debuggerBarRe = /调试栏|调试横幅|debugging bar|debugging banner|debugger bar/i;
    const fxPopupHtml = readFileSync(path.join(ROOT, 'extension-firefox', 'popup.html'), 'utf8');
    const fxPopupJs = readFileSync(path.join(ROOT, 'extension-firefox', 'popup.js'), 'utf8');
    const fxLibraryJs = readFileSync(path.join(ROOT, 'extension-firefox', 'library.js'), 'utf8');
    assert.doesNotMatch(fxLibraryJs, /DSH Desktop|\/wincu doctor/i, 'extension-firefox/library.js must remain client-agnostic without DSH Desktop or /wincu doctor');
    for (const [label, src] of [['popup.html', fxPopupHtml], ['popup.js', fxPopupJs], ['library.js', fxLibraryJs]]) {
      assert.doesNotMatch(src, debuggerBarRe, `extension-firefox/${label} must not contain debugger-bar wording`);
    }
    assert.match(fxLibraryJs, /cancelLockTitle:\s*'连接已锁定'/);
    assert.match(fxLibraryJs, /cancelLockBody:\s*'浏览器操控已停止。解除锁定后可继续。'/);
    assert.match(fxLibraryJs, /resumeCancelBtn:\s*'解除连接锁定'/);
    assert.match(fxLibraryJs, /cancelLockTitle:\s*'Connection locked'/);
    assert.match(fxLibraryJs, /cancelLockBody:\s*'Browser control stopped\. Unlock to continue\.'/);
    assert.match(fxLibraryJs, /resumeCancelBtn:\s*'Unlock connection'/);

    const startIdx = fxPopupJs.indexOf("const BRAND_PREFIX = 'Computer Use Win';");
    const callSnippet = "renderExtensionName($('extension-name'), text('name'));";
    const endIdx = fxPopupJs.indexOf(callSnippet, startIdx);
    assert.ok(startIdx >= 0 && endIdx > startIdx, 'extension-firefox/popup.js must define and call renderExtensionName');
    const splitBox = {
      document: {
        createElement: tag => ({ tagName: tag.toUpperCase(), textContent: '' }),
      },
    };
    vm.runInNewContext(fxPopupJs.slice(startIdx, endIdx), splitBox, { filename: 'extension-firefox/popup.js' });
    const runSplit = input => {
      let nodes = [];
      const el = { replaceChildren(...args) { nodes = args; } };
      splitBox.renderExtensionName(el, input);
      return nodes;
    };
    for (const [fullName, expectedSuffix] of [
      ['Computer Use Win 浏览器连接扩展', '浏览器连接扩展'],
      ['Computer Use Win Browser Connector', 'Browser Connector'],
    ]) {
      const nodes = runSplit(fullName);
      assert.equal(nodes.length, 3, `Expected 2 spans + space for "${fullName}"`);
      assert.deepEqual(nodes[0], { tagName: 'SPAN', textContent: 'Computer Use Win' });
      assert.equal(nodes[1], ' ');
      assert.deepEqual(nodes[2], { tagName: 'SPAN', textContent: expectedSuffix });
    }
    for (const unsplit of ['Computer Use Win', 'Custom Brand', 'Computer Use Windows']) {
      assert.deepEqual(runSplit(unsplit), [unsplit], `Must keep "${unsplit}" unsplit as single text node`);
    }
  }
  const fxManifest = JSON.parse(readFileSync(path.join(ROOT, 'extension-firefox', 'manifest.json'), 'utf8'));
  const reqDataPerms = fxManifest.browser_specific_settings?.gecko?.data_collection_permissions?.required || [];
  assert.ok(!reqDataPerms.includes('none'), 'AMO policy §6 covers nativeMessaging: required must not be "none"');
  assert.ok(reqDataPerms.includes('browsingActivity') && reqDataPerms.includes('websiteContent'));

  // CI does not launch Firefox. Exercise the actual helpers in a test-only VM.
  {
    const source = readFileSync(path.join(ROOT, 'extension-firefox', 'content-agent.js'), 'utf8');
    const sandbox = { browser: { runtime: { onMessage: { addListener() {} } } }, Event };
    vm.runInNewContext(source.replace('  const HANDLERS =',
      '  Object.assign(globalThis, { choose: setSelectValue, editKey, writeInput, readSafeValue, inspectElementRiskMeta }); const HANDLERS ='), sandbox);
    const options = [['west', 'North'], ['south', 'West'], ['disabled', 'Closed']].map(([value, label], index) =>
      ({ nodeType: 1, value, label, index, selected: index === 1 }));
    options[2].parentElement = { nodeType: 1, disabled: true };
    const events = [];
    const select = {
      isConnected: true, multiple: true, options,
      get selectedOptions() { return options.filter(o => o.selected); },
      dispatchEvent(event) { events.push(event.type); },
    };
    const choose = (text, mode) => sandbox.choose(select, text, mode);
    assert.throws(() => choose('west'), { code: 'BROWSER_OPTION_AMBIGUOUS' });
    assert.throws(() => choose('North|Missing', 'label'), { code: 'BROWSER_OPTION_NOT_FOUND' });
    assert.throws(() => choose('Closed'), { code: 'BROWSER_OPTION_DISABLED' });
    assert.deepEqual(select.selectedOptions, [options[1]]);
    assert.deepEqual(events, []);
    choose('west|south', 'value');
    assert.deepEqual(select.selectedOptions, options.slice(0, 2));
    assert.deepEqual(events, ['input', 'change']);
    select.dispatchEvent = () => { options[0].selected = false; };
    assert.throws(() => choose('west', 'value'), { code: 'BROWSER_VALUE_REJECTED' });

    sandbox.InputEvent = Event;
    sandbox.HTMLTextAreaElement = class {};
    const box = {
      nodeType: 1, tagName: 'TEXTAREA', type: 'textarea', isConnected: true,
      getAttribute: () => null, dispatchEvent: () => true,
      setSelectionRange(a, b, dir) { this.selectionStart = a; this.selectionEnd = b; this.selectionDirection = dir; },
    };
    for (const glyph of ['😀', 'e\u0301', '👩‍💻', '🇨🇳']) {
      box.value = 'A' + glyph + 'B';
      box.setSelectionRange(1, 1);
      sandbox.editKey(box, 'Delete', {}, box.value);
      assert.equal(box.value, 'AB');
      assert.equal(box.selectionStart, 1);
    }
    const move = (key, flags = {}) => sandbox.editKey(box, key, flags, box.value);
    box.value = '甲👩‍💻乙\n丙丁';
    box.setSelectionRange(6, 6);
    move('ArrowLeft', { shiftKey: true });
    assert.deepEqual([box.selectionStart, box.selectionEnd, box.selectionDirection], [1, 6, 'backward']);
    move('ArrowRight', { shiftKey: true });
    assert.deepEqual([box.selectionStart, box.selectionEnd], [6, 6]);
    move('End');
    assert.equal(box.selectionStart, 7);
    move('Home', { shiftKey: true });
    move('ArrowRight');
    assert.deepEqual([box.selectionStart, box.selectionEnd], [7, 7]);
    move('End', { ctrlKey: true });
    assert.equal(box.selectionStart, box.value.length);
    move('Home');
    assert.equal(box.selectionStart, 8);
    move('Home', { ctrlKey: true });
    move('ArrowLeft');
    assert.equal(box.selectionStart, 0);
    box.value = 'AB';
    box.setSelectionRange(1, 1);
    box.dispatchEvent = event => event.type !== 'beforeinput';
    sandbox.editKey(box, 'Backspace', {}, box.value);
    assert.throws(() => sandbox.writeInput(box, 'test', 'insertText', 'test'), { code: 'BROWSER_VALUE_REJECTED' });
    assert.equal(box.value, 'AB');
    sandbox.getComputedStyle = () => ({ display: 'inline', opacity: '1' });
    const inner = {
      nodeType: 1, tagName: 'SPAN', isConnected: true, isContentEditable: true,
      getAttribute: name => name === 'autocomplete' ? 'one-time-code' : null,
      getClientRects: () => [{}], getBoundingClientRect: () => ({ width: 50, height: 12 }),
      firstChild: { nodeType: 3, nodeValue: 'DEMO_CODE_FIXTURE' },
    };
    const editor = { nodeType: 1, tagName: 'DIV', isContentEditable: true,
      innerText: 'public DEMO_CODE_FIXTURE', firstChild: { nodeType: 3, nodeValue: 'public', nextSibling: inner } };
    assert.equal(sandbox.readSafeValue(editor), 'public');
    inner.getAttribute = () => null;
    inner.firstChild.nodeValue = 'ation';
    assert.equal(sandbox.readSafeValue(editor), 'publication');
    inner.getAttribute = attr => attr === 'class' ? 'cf-turnstile' : null;
    assert.equal(sandbox.readSafeValue(editor), 'public');
    inner.getAttribute = () => null;
    editor.firstChild.nodeValue = ' '.repeat(800) + 'Part' + ' '.repeat(500);
    inner.firstChild.nodeValue = 'A';
    assert.equal(sandbox.readSafeValue(editor), 'Part A');

    // Run the actual risk classifier outside the loopback exemption.
    const bg = readFileSync(path.join(ROOT, 'extension-firefox', 'background.js'), 'utf8');
    const body = (from, to) => {
      const start = bg.indexOf('  ' + from);
      const end = bg.indexOf('  ' + to, start);
      assert.ok(start >= 0 && end > start);
      return bg.slice(start, end);
    };
    Object.assign(sandbox, { URL, location: new URL('https://forms.example.test/editor'), document: {} });
    vm.runInNewContext(readFileSync(path.join(ROOT, 'extension/access-policy.js'), 'utf8'), sandbox);
    vm.runInNewContext(body('function sanitizeFormMetaForAction', 'async function enforceFxActionRisk'), sandbox);
    const classify = (tagName, type, modifiers = []) => {
      const field = { nodeType: 1, tagName, type, form: { method: 'post', getAttribute: () => null },
        getAttribute: attr => attr === 'type' ? type : null };
      const raw = sandbox.inspectElementRiskMeta(field);
      const meta = sandbox.sanitizeFormMetaForAction(raw, 'keypress', 'Enter', modifiers);
      return sandbox.dshAccessPolicy.classifyActionRisk({ ...meta, actionKind: 'keypress', key: 'Enter' });
    };
    for (const [tag, type] of [['TEXTAREA','textarea'], ['BUTTON','button'], ['BUTTON','reset'],
      ['INPUT','button'], ['INPUT','reset'], ['SELECT','select-one']]) {
      assert.equal(classify(tag, type).riskClass, 'safe', tag + ':' + type);
    }
    assert.equal(classify('INPUT', 'text', ['ctrl']).riskClass, 'safe');
    assert.equal(classify('INPUT', 'text').reason, 'HIGH_RISK_FORM_SUBMIT');
    assert.equal(classify('BUTTON', 'submit').reason, 'HIGH_RISK_FORM_SUBMIT');
    // Firefox exposes .type === "submit" even without a form or a type
    // attribute. Use the real owner, including an external form= association.
    const buttonRisk = (actionKind, form, name = 'Details', attr = null) => {
      const button = { nodeType: 1, tagName: 'BUTTON', type: 'submit', form,
        getAttribute: key => key === 'type' ? attr : key === 'aria-label' ? name : null };
      const key = actionKind === 'keypress' ? 'Enter' : '';
      const raw = sandbox.inspectElementRiskMeta(button);
      const meta = sandbox.sanitizeFormMetaForAction(raw, actionKind, key);
      return sandbox.dshAccessPolicy.classifyActionRisk({ ...meta, actionKind, key }).reason;
    };
    const postForm = { method: 'post', getAttribute: () => null };
    for (const kind of ['click', 'keypress']) {
      assert.equal(buttonRisk(kind, null), 'SAFE_ACTION', kind + ': standalone button');
      assert.equal(buttonRisk(kind, postForm), 'HIGH_RISK_FORM_SUBMIT');
      assert.equal(buttonRisk(kind, postForm, 'Details', 'invalid'), 'HIGH_RISK_FORM_SUBMIT');
    }
    assert.equal(buttonRisk('click', null, 'Delete'), 'HIGH_RISK_DESTRUCTIVE_ACTION');

    // Mock only the browser and popup. Exercise the Firefox frame check
    // and shared origin grant together for a pre-existing, non-owned tab.
    const tab = { id: 10, url: 'https://app.example.test/page' };
    const popup = 'moz-extension://test-extension/popup.html';
    let receive;
    const api = {
      i18n: { getMessage: key => key },
      runtime: { id: 'test', getURL: file => 'moz-extension://test-extension/' + file,
        getContexts: async () => [{ contextType: 'POPUP', documentUrl: popup, documentId: 'toolbar' }],
        onMessage: { addListener: fn => { receive = fn; } }, sendMessage: async () => {} },
      tabs: { get: async () => tab, query: async () => [tab], onUpdated: { addListener() {} }, onRemoved: { addListener() {} } },
      webNavigation: { getFrame: async ({ frameId }) => ({ url: frameId === 1 ? tab.url : 'https://other.example.test/frame' }) },
    };
    const scope = vm.createContext({ api, chrome: api, URL, crypto: { randomUUID },
      assertNotBlockedGlobal() {}, isPermittedUrl: url => url.startsWith('https:') });
    vm.runInContext(readFileSync(path.join(ROOT, 'extension/tab-access.js'), 'utf8'), scope);
    vm.runInContext(body('function isWriteFxMethod', 'function fxActionKindFor') +
      body('async function authorizeTabAccess', 'async function listAccessibleTargets'), scope);
    const message = request => new Promise(resolve => receive(request, { id: 'test', url: popup, documentId: 'toolbar' }, resolve));
    const opts = { hostSessionId: 'qa' };
    await assert.rejects(scope.dshTabAccess.requireTab(tab.id, opts), /TAB_APPROVAL_REQUIRED/);
    const pending = await message({ type: 'tab-access-status' });
    assert.equal((await message({ type: 'tab-access-allow', requestId: pending.requestId, scope: 'origin' })).allowed, true);
    await scope.dshTabAccess.requireTab(tab.id, opts);
    for (const frameId of [1, 2]) {
      await assert.rejects(scope.authorizeTabAccess(tab.id, 'qa', 'FX.content', { frameId }), /ORIGIN_GRANT_SUBFRAME_FORBIDDEN/);
    }
  }

  // 1b. Verify fx-compat.js chrome.runtime.getContexts() resolves real tabId/windowId and filters tabIds
  {
    const libUrl = 'moz-extension://test-ext/library.html';
    const popupUrl = 'moz-extension://test-ext/popup.html';
    const tabViewA = {
      location: { href: libUrl },
      browser: { extension: { inIncognitoContext: false }, tabs: { getCurrent: async () => ({ id: 42, windowId: 7 }) } },
    };
    const tabViewB = {
      location: { href: libUrl },
      browser: { extension: { inIncognitoContext: false } },
    };
    const sidebarView = {
      location: { href: libUrl },
      browser: { extension: { inIncognitoContext: false } },
    };
    const popupView = {
      location: { href: popupUrl },
      browser: { extension: { inIncognitoContext: false } },
    };
    const mockApi = {
      runtime: { id: 'computer-use-win@computeruse.win', getURL: (p) => `moz-extension://test-ext/${p}` },
      extension: {
        getViews: ({ type }) => (type === 'tab' ? [tabViewA, tabViewB] : type === 'sidebar' ? [sidebarView] : type === 'popup' ? [popupView] : []),
      },
      tabs: {
        query: async () => [
          { id: 42, windowId: 7, url: libUrl },
          { id: 77, windowId: 8, url: libUrl },
        ],
      },
    };
    const sandbox = { browser: mockApi, chrome: mockApi, URL, Set, WeakMap, Math, Object, Promise, Array, Number, String, Boolean };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(readFileSync(path.join(ROOT, 'extension-firefox', 'fx-compat.js'), 'utf8'), sandbox);
    const hitA = await sandbox.chrome.runtime.getContexts({ documentUrls: [libUrl], contextTypes: ['TAB', 'SIDE_PANEL'], tabIds: [42] });
    assert.equal(hitA.length, 1);
    assert.equal(hitA[0].contextType, 'TAB');
    assert.equal(hitA[0].tabId, 42);
    assert.equal(hitA[0].windowId, 7);
    const hitB = await sandbox.chrome.runtime.getContexts({ documentUrls: [libUrl], contextTypes: ['TAB', 'SIDE_PANEL'], tabIds: [77] });
    assert.equal(hitB.length, 1);
    assert.equal(hitB[0].tabId, 77);
    assert.equal(hitB[0].windowId, 8);
    const sideOnly = await sandbox.chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] });
    assert.equal(sideOnly.length, 1);
    assert.equal(sideOnly[0].tabId, -1);
    const popOnly = await sandbox.chrome.runtime.getContexts({ contextTypes: ['POPUP'] });
    assert.equal(popOnly.length, 1);
    assert.equal(popOnly[0].tabId, -1);
  }

  // 1c. Verify fx-compat.js binds Firefox built-in data_collection consent (bookmarks <-> bookmarksInfo)
  {
    const grantedPerms = new Set();
    const grantedData = new Set();
    const removedListeners = [];
    const seenRequests = [];
    let nextRequestGrant = false;
    const mockApi = {
      runtime: { id: 'computer-use-win@computeruse.win', getURL: (p) => `moz-extension://test-ext/${p}` },
      permissions: {
        contains: async (opts) => {
          const ps = opts?.permissions || [];
          const dcs = opts?.data_collection || [];
          return ps.every(p => grantedPerms.has(p)) && dcs.every(d => grantedData.has(d));
        },
        request: async (opts) => {
          seenRequests.push(opts);
          if (!nextRequestGrant) return false;
          for (const p of opts?.permissions || []) grantedPerms.add(p);
          for (const d of opts?.data_collection || []) grantedData.add(d);
          return true;
        },
        remove: async (opts) => {
          for (const p of opts?.permissions || []) grantedPerms.delete(p);
          for (const d of opts?.data_collection || []) grantedData.delete(d);
          return true;
        },
        onRemoved: { addListener: (fn) => removedListeners.push(fn) },
        onAdded: { addListener: () => {} },
      },
    };
    const sandbox = { browser: mockApi, chrome: mockApi, URL, Set, WeakMap, Math, Object, Promise, Array, Number, String, Boolean, Proxy, Reflect };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(readFileSync(path.join(ROOT, 'extension-firefox', 'fx-compat.js'), 'utf8'), sandbox);

    // Denied first request must return false and include data_collection: ['bookmarksInfo']
    nextRequestGrant = false;
    const denied = await sandbox.chrome.permissions.request({ permissions: ['bookmarks'] });
    assert.equal(denied, false);
    assert.deepEqual(Array.from(seenRequests[0].data_collection || []), ['bookmarksInfo']);

    // Having only bookmarks without bookmarksInfo data consent must fail contains()!
    grantedPerms.add('bookmarks');
    assert.equal(await sandbox.chrome.permissions.contains({ permissions: ['bookmarks'] }), false);

    // Approved request grants both bookmarks + bookmarksInfo
    nextRequestGrant = true;
    assert.equal(await sandbox.chrome.permissions.request({ permissions: ['bookmarks'] }), true);
    assert.equal(await sandbox.chrome.permissions.contains({ permissions: ['bookmarks'] }), true);

    // Revoking data_collection: ['bookmarksInfo'] must synthesize 'bookmarks' in onRemoved so library-requests revokes preview
    let notifiedRemoved = null;
    sandbox.chrome.permissions.onRemoved.addListener((ch) => { notifiedRemoved = ch; });
    grantedData.delete('bookmarksInfo');
    for (const fn of removedListeners) fn({ data_collection: ['bookmarksInfo'] });
    assert.ok(notifiedRemoved?.permissions?.includes('bookmarks'), 'Revoking bookmarksInfo must notify bookmarks removal');
    assert.equal(await sandbox.chrome.permissions.contains({ permissions: ['bookmarks'] }), false);
  }

  // 2. Negotiated capabilities report transport: 'webext'
  const caps = negotiateExtensionCapabilities({
    version: '0.2.0',
    product: 'Firefox',
    transport: 'webext',
    tabPolicy: 1,
    tieredAccess: 1,
    taskBorrow: 1,
    brokerMux: 1,
    handoffSync: 1,
  });
  assert.equal(caps.transport, 'webext');
  assert.equal(caps.tabPolicy, true);
  assert.equal(caps.brokerMux, true);
  assert.equal(negotiateExtensionCapabilities({ version: '0.2.0', tabPolicy: 1 }).transport, 'cdp');

  // 3. Full mock WebExtension RPC round-trip through FirefoxExtensionBrowser
  const [hostStream, extStream] = createLoopbackSocketPair();
  const hostSocket = new LineSocket(hostStream);
  const extSocket = new LineSocket(extStream);
  const rpcLog = [];
  const navigatedTargets = [];
  let createdCount = 0;
  let expectDelayMs = 0;
  let onExpectInvoke = null;

  extSocket.onmessage = (line) => {
    const msg = JSON.parse(line);
    if (!msg.method) return;
    rpcLog.push(msg.method);
    const ok = (result) => extSocket.sendObject({ id: msg.id, result });
    const err = (code, message) => extSocket.sendObject({ id: msg.id, error: { code, message } });

    switch (msg.method) {
      case 'Target.getTargets':
        return ok({
          targetInfos: [
            { targetId: 'fx-tab-10', tabId: 10, title: 'Mock Dashboard', url: 'https://example.com/dash?token=topsecret999&page=2', active: true, leasedElsewhere: true },
          ],
        });
      case 'Target.createTarget':
        createdCount += 1;
        if (msg.params.url.endsWith('/slow-open')) {
          return ok({ targetId: `fx-tab-${800 + createdCount}`, tabId: 800 + createdCount, timedOut: true });
        }
        return ok({ targetId: `fx-tab-${100 + createdCount}`, tabId: 100 + createdCount, url: msg.params.url, title: 'Created Page' });
      case 'FX.outline':
        if (msg.params.targetId === 'fixture-foreign') return err('TAB_LEASED_BY_OTHER_SESSION', 'owner-private-id');
        return ok({
          url: 'https://example.com/dash?token=topsecret999&page=2',
          title: 'Mock Dashboard',
          viewport: { width: 1280, height: 720, devicePixelRatio: 1 },
          entries: [
            { ref: 'fx_1_1', role: 'textbox', name: 'Search', value: '', rect: { x: 10, y: 20, width: 200, height: 32 } },
            { ref: 'fx_1_2', role: 'button', name: 'Submit', rect: { x: 220, y: 20, width: 80, height: 32 } },
            { ref: 'fx_1_3', role: 'textbox', name: 'Password', value: '[redacted]', sensitive: true, rect: { x: 10, y: 60, width: 200, height: 32 } },
          ],
          count: 3,
          truncated: false,
          iframes: 0,
        });
      case 'FX.content':
        return ok({ url: 'https://example.com/dash?token=topsecret999&page=2', title: 'Mock Dashboard', markdown: '# Mock Dashboard\nOrder #42 ready.', truncated: false });
      case 'FX.find':
        return ok({
          totalMatches: 2,
          matches: [
            { ref: 'fx_1_2', role: 'button', name: 'Submit', rect: { x: 220, y: 20, width: 80, height: 32 }, rowText: 'Row B' },
          ],
        });
      case 'FX.setValue':
        if (msg.params.ref === 'fx_1_3') return err('HIGH_RISK_CREDENTIAL_FIELD', 'HIGH_RISK_CREDENTIAL_FIELD: password requires human entry');
        return ok({ ok: true, trustedClick: false, value: msg.params.value });
      case 'FX.click':
        return ok({ ok: true, trustedClick: false, x: 260, y: 36 });
      case 'FX.settle':
        return ok({ reason: 'quiet', transientNotices: [{ role: 'status', text: 'Saved' }] });
      case 'FX.screenshot':
        return ok({ data: PNG_MAGIC.toString('base64'), format: 'png', url: 'https://example.com/dash', title: 'Mock Dashboard' });
      case 'FX.keypress':
        return ok({ ok: true, trustedClick: false, key: msg.params.key });
      case 'FX.scroll':
        return ok({ ok: true, before: { x: 0, y: 0 }, after: { x: 0, y: 400 }, moved: true, atTop: false, atBottom: false });
      case 'FX.expect':
        if (onExpectInvoke) onExpectInvoke();
        if (expectDelayMs > 0) {
          setTimeout(() => ok({ passed: true, visible: true }), expectDelayMs);
          return;
        }
        return ok({ passed: true, visible: true });
      case 'FX.navigate':
        navigatedTargets.push({ targetId: msg.params.targetId, url: msg.params.url });
        return ok({ ok: true, url: msg.params.url, title: 'Navigated Page' });
      case 'DSH.focusTab':
        return ok({ ok: true, focused: true });
      case 'Target.closeTarget':
        return ok({ success: true });
      default:
        return err('UNSUPPORTED_OPERATION', `Unknown ${msg.method}`);
    }
  };

  const fx = new FirefoxExtensionBrowser({
    socket: hostSocket,
    key: 'bfxmock0000000001',
    extension: { version: '0.2.0', product: 'Firefox', transport: 'webext', librarySearch: 1, downloadTracking: 1, grantedOptionalPermissions: ['downloads'] },
    negotiatedCaps: negotiateExtensionCapabilities({ version: '0.2.0', product: 'Firefox', transport: 'webext', tabPolicy: 1, downloadTracking: 1 }, ['downloads']),
  });

  const desc = await fx.describeForListWindows();
  assert.equal(desc.app, 'firefox');
  assert.equal(desc.transport, 'webext');
  assert.equal(desc.trustedClick, false);
  assert.equal(desc.tabs.length, 1);
  assert.equal(desc.tabs[0].leasedElsewhere, true);
  await assert.rejects(fx._invokeRpc('FX.outline', {targetId:'fixture-foreign'}), e =>
    e.code === 'TAB_LEASED_BY_OTHER_SESSION' && !e.retryable && e.message.includes('new-tab') && !e.message.includes('owner-private-id'));
  const tabKey = desc.tabs[0].id;
  assert.match(tabKey, /^t[0-9a-f]{12}$/);

  const outline = await fx.run('snapshot', { browserTab: tabKey });
  assert.equal(outline.meta.transport, 'webext');
  assert.equal(outline.meta.trustedClick, false);
  assert.ok(outline.text.includes(`${tabKey}:1 textbox "Search" @(10,20,200x32)`), 'Outline must render width x height from rect');
  assert.ok(!outline.text.includes('undefinedxundefined'), 'Outline must never emit undefinedxundefined');
  assert.ok(!outline.text.includes('topsecret999') && outline.meta.url.includes('token=[redacted]'), 'Sensitive URL query params must be redacted');
  assert.ok(!desc.tabs[0].url.includes('topsecret999'), 'list_windows tab URL must redact sensitive query params');
  assert.ok(outline.text.includes(`${tabKey}:2 button "Submit"`));
  assert.ok(outline.text.includes('[sensitive]'));

  const content = await fx.run('snapshot', { browserTab: tabKey, format: 'content' });
  assert.ok(content.text.includes('Order #42 ready.'));

  const found = await fx.run('find', { browserTab: tabKey, text: 'Submit', rowText: 'Row B', match: 'last' });
  assert.equal(found.meta.matches[0].elementId, `${tabKey}:2`);

  const setOk = await fx.run('set_value', { elementId: `${tabKey}:1`, value: '中文检索' });
  assert.equal(setOk.meta.value, '中文检索');

  await assert.rejects(
    fx.run('set_value', { elementId: `${tabKey}:3`, value: 'secret' }),
    (err) => err.code === 'HIGH_RISK_CLASS_A' && /HIGH_RISK_CREDENTIAL_FIELD/.test(err.message),
  );

  const clicked = await fx.run('click', { elementId: `${tabKey}:2` });
  assert.equal(clicked.meta.trustedClick, false);
  assert.deepEqual(clicked.meta.transientNotices, [{ role: 'status', text: 'Saved' }]);

  const shot = await fx.run('screenshot', { browserTab: tabKey });
  assert.equal(shot.image.mimeType, 'image/png');
  assert.ok(Buffer.from(shot.image.data, 'base64').subarray(0, 8).equals(PNG_MAGIC));

  const batch = await fx.run('batch', {
    browserTab: tabKey,
    collectObservations: 'outline',
    steps: [
      { action: 'set_value', arguments: { elementId: `${tabKey}:1`, value: 'batch-text' } },
      { action: 'click', arguments: { elementId: `${tabKey}:2` } },
      { action: 'expect', arguments: { text: 'Submit' } },
    ],
  });
  assert.equal(batch.meta.stepsCompleted, 3);
  assert.equal(batch.meta.observations.length, 2);

  const opened = await fx.run('set_value', { elementId: 'new-tab', value: 'https://example.com/opened' }, { sessionId: 'sess-alpha' });
  const openedId = opened.meta.opened.id;
  assert.match(openedId, /^t[0-9a-f]{12}$/);
  assert.equal(fx.getTab(openedId).ownerSessionId, 'sess-alpha', 'new-tab must immediately record ownerSessionId');
  assert.equal(fx.getTab(openedId).lastSessionId, 'sess-alpha');
  const slow = await fx.run('set_value', {
    elementId: 'new-tab', value: 'https://example.com/slow-open', observeAfter: 'outline',
  }, { sessionId: 'sess-alpha' });
  assert.equal(slow.meta.timedOut, true);
  assert.equal(fx.getTab(slow.meta.opened.id).ownerSessionId, 'sess-alpha');
  for (const collectObservations of ['outline', 'content']) {
    const before = rpcLog.length;
    const slowBatch = await fx.run('batch', {
      browserTab: tabKey, collectObservations,
      steps: [{ action: 'set_value', arguments: { elementId: 'new-tab', value: 'https://example.com/slow-open' } }],
    }, { sessionId: 'sess-alpha' });
    assert.deepEqual(rpcLog.slice(before), ['Target.createTarget'], 'Do not read a still-loading tab');
    assert.equal(slowBatch.meta.timedOut, true);
    assert.notEqual(slowBatch.meta.browserTab, slow.meta.opened.id);
    assert.deepEqual(slowBatch.meta.loadTimeouts, [{ step: 1, browserTab: slowBatch.meta.browserTab }]);
    assert.equal(fx.getTab(slowBatch.meta.browserTab).ownerSessionId, 'sess-alpha');
    assert.equal(slowBatch.meta.observations, undefined);
  }

  // Verify batch step with explicit browserTab + generic tab:address targets the explicit tab, not activeTab.
  const crossTabBatch = await fx.run('batch', {
    browserTab: tabKey,
    steps: [
      { action: 'set_value', arguments: { browserTab: openedId, elementId: 'tab:address', value: 'https://example.com/cross-nav' } },
    ],
  }, { sessionId: 'sess-alpha' });
  assert.equal(crossTabBatch.meta.stepsCompleted, 1);
  assert.equal(navigatedTargets.at(-1)?.targetId, fx.getTab(openedId).targetId, 'Explicit per-step browserTab must take precedence for tab:address');

  const focused = await fx.focusTab(tabKey);
  assert.equal(focused.focused, true);

  // Verify P2-1: wait_for honors remaining budget on slow RPC, honors mid-flight cancellation, and preserves timeoutMs:0 single-probe semantics!
  expectDelayMs = 260;
  const slowTimeout = await fx.run('wait_for', { browserTab: tabKey, condition: 'text', query: 'Mock', timeoutMs: 90 });
  assert.equal(slowTimeout.meta.ok, false);
  assert.equal(slowTimeout.meta.verification, 'timeout');
  const cancelReq = { cancelled: false };
  onExpectInvoke = () => { setTimeout(() => { cancelReq.cancelled = true; }, 40); };
  await assert.rejects(
    fx.run('wait_for', { browserTab: tabKey, condition: 'text', query: 'Mock', timeoutMs: 2000 }, cancelReq),
    /COMPUTER_USE_CANCELLED/,
  );
  onExpectInvoke = null;
  expectDelayMs = 0;
  const singleProbeRes = await fx.run('wait_for', { browserTab: tabKey, condition: 'text', query: 'Mock', timeoutMs: 0 });
  assert.equal(singleProbeRes.meta.ok, true);
  assert.equal(singleProbeRes.meta.verification, 'observed');

  // Verify P2-2: live DSH.capabilitiesUpdated event hot-updates negotiatedCaps & grantedOptionalPermissions!
  assert.equal(fx.negotiatedCaps.downloadTracking, true);
  extSocket.sendObject({ method: 'DSH.capabilitiesUpdated', params: { grantedOptionalPermissions: [], downloadTracking: 0, contextInbox: 0 } });
  await delay(20);
  assert.equal(fx.negotiatedCaps.downloadTracking, false);
  assert.deepEqual(fx.grantedOptionalPermissions, []);

  // Verify Codex P2-1 (b3869b6): multi-client broker propagates DSH.capabilitiesUpdated to existing AND late-joining Secondaries!
  {
    const brokerRoot = mkdtempSync(path.join(os.tmpdir(), 'wcu-fx-broker-cap-'));
    const brokerPipe = `\\\\.\\pipe\\wcu-fx-broker-cap-${randomBytes(5).toString('hex')}`;
    const brokerSecretPath = path.join(brokerRoot, 'secret');
    const brokerSecret = randomBytes(32);
    writeFileSync(brokerSecretPath, brokerSecret, { flag: 'wx' });
    const primaryEvents = [];
    const sec1Events = [];
    let sec2Hello = null;
    let primarySrv = null;
    let sec1Srv = null;
    let sec2Srv = null;
    let extClient = null;
    try {
      const { connect } = await import('node:net');
      let primaryReady = false;
      let sec1Ready = false;
      primarySrv = serveExtension({
        pipe: brokerPipe,
        secretFile: brokerSecretPath,
        hostSessionId: 'fx-cap-primary',
        enableBrokerMux: true,
        onBrowser: ({ socket }) => {
          primaryReady = true;
          socket.onmessage = (line) => {
            try {
              const m = JSON.parse(line);
              if (m.method === 'DSH.capabilitiesUpdated') primaryEvents.push(m.params);
            } catch {}
          };
        },
      });
      await poll(() => primarySrv.broker.role === 'primary', 'primary broker ready', 50, 20);
      sec1Srv = serveExtension({
        pipe: brokerPipe,
        secretFile: brokerSecretPath,
        hostSessionId: 'fx-cap-sec1',
        enableBrokerMux: true,
        onBrowser: ({ socket }) => {
          sec1Ready = true;
          socket.onmessage = (line) => {
            try {
              const m = JSON.parse(line);
              if (m.method === 'DSH.capabilitiesUpdated') sec1Events.push(m.params);
            } catch {}
          };
        },
      });
      await poll(() => sec1Srv.broker.role === 'secondary', 'secondary 1 attached', 50, 20);

      extClient = connect(brokerPipe);
      extClient.setEncoding('utf8');
      let extWelcomed = false;
      let extBuf = '';
      const hostNonce = randomBytes(32).toString('hex');
      extClient.on('data', (chunk) => {
        extBuf += chunk;
        for (let idx = extBuf.indexOf('\n'); idx >= 0; idx = extBuf.indexOf('\n')) {
          const line = extBuf.slice(0, idx);
          extBuf = extBuf.slice(idx + 1);
          if (!line.trim()) continue;
          const m = JSON.parse(line);
          if (m.type === 'challenge') {
            extClient.write(JSON.stringify({
              type: 'hello',
              nonce: hostNonce,
              mac: handshakeMac(brokerSecret, 'host', m.nonce, hostNonce),
              extension: {
                id: 'computer-use-win@computeruse.win',
                version: '0.2.0',
                product: 'Firefox',
                transport: 'webext',
                tabPolicy: 1,
                brokerMux: 1,
                downloadTracking: 1,
                contextInbox: 1,
                grantedOptionalPermissions: ['downloads', 'contextMenus'],
              },
            }) + '\n');
          } else if (m.type === 'welcome') {
            extWelcomed = true;
          }
        }
      });
      await poll(() => extWelcomed && primaryReady && sec1Ready, 'extension connected to primary + sec1', 60, 25);

      extClient.write(JSON.stringify({
        method: 'DSH.capabilitiesUpdated',
        params: { grantedOptionalPermissions: [], downloadTracking: 0, contextInbox: 1 },
      }) + '\n');
      await poll(() => primaryEvents.length >= 1 && sec1Events.length >= 1, 'broker broadcasts DSH.capabilitiesUpdated', 40, 50);
      assert.equal(primaryEvents[0].downloadTracking, 0);
      assert.equal(sec1Events[0].downloadTracking, 0);
      assert.equal(sec1Events[0].contextInbox, 0, 'Secondary must keep contextInbox stripped to 0');

      sec2Srv = serveExtension({
        pipe: brokerPipe,
        secretFile: brokerSecretPath,
        hostSessionId: 'fx-cap-sec2',
        enableBrokerMux: true,
        onBrowser: ({ hello }) => { sec2Hello = hello; },
      });
      await poll(() => sec2Hello !== null, 'late-joining Secondary receives updated hello', 60, 25);
      assert.equal(sec2Hello.extension.downloadTracking, 0, 'Late-joining Secondary must receive updated downloadTracking=0');
      assert.deepEqual(sec2Hello.extension.grantedOptionalPermissions, []);
    } finally {
      try { extClient?.destroy(); } catch {}
      try { sec2Srv?.close(); } catch {}
      try { sec1Srv?.close(); } catch {}
      try { primarySrv?.close(); } catch {}
      rmSync(brokerRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }

  // Verify Codex P2 (a901f0d) / R7: revoking while ZERO Secondaries are connected still updates cache for the FIRST late Secondary!
  {
    const brokerRoot = mkdtempSync(path.join(os.tmpdir(), 'wcu-fx-broker-zero-'));
    const brokerPipe = `\\\\.\\pipe\\wcu-fx-broker-zero-${randomBytes(5).toString('hex')}`;
    const brokerSecretPath = path.join(brokerRoot, 'secret');
    const brokerSecret = randomBytes(32);
    writeFileSync(brokerSecretPath, brokerSecret, { flag: 'wx' });
    const primaryEvents = [];
    let firstLateHello = null;
    let primarySrv = null;
    let lateSecSrv = null;
    let extClient = null;
    try {
      const { connect } = await import('node:net');
      let primaryReady = false;
      primarySrv = serveExtension({
        pipe: brokerPipe,
        secretFile: brokerSecretPath,
        hostSessionId: 'fx-zero-primary',
        enableBrokerMux: true,
        onBrowser: ({ socket }) => {
          primaryReady = true;
          socket.onmessage = (line) => {
            try {
              const m = JSON.parse(line);
              if (m.method === 'DSH.capabilitiesUpdated') primaryEvents.push(m.params);
            } catch {}
          };
        },
      });
      await poll(() => primarySrv.broker.role === 'primary', 'zero-sec primary ready', 50, 20);
      extClient = connect(brokerPipe);
      extClient.setEncoding('utf8');
      let extWelcomed = false;
      let extBuf = '';
      const hostNonce = randomBytes(32).toString('hex');
      extClient.on('data', (chunk) => {
        extBuf += chunk;
        for (let idx = extBuf.indexOf('\n'); idx >= 0; idx = extBuf.indexOf('\n')) {
          const line = extBuf.slice(0, idx);
          extBuf = extBuf.slice(idx + 1);
          if (!line.trim()) continue;
          const m = JSON.parse(line);
          if (m.type === 'challenge') {
            extClient.write(JSON.stringify({
              type: 'hello',
              nonce: hostNonce,
              mac: handshakeMac(brokerSecret, 'host', m.nonce, hostNonce),
              extension: {
                id: 'computer-use-win@computeruse.win',
                version: '0.2.0',
                product: 'Firefox',
                transport: 'webext',
                tabPolicy: 1,
                brokerMux: 1,
                downloadTracking: 1,
                contextInbox: 1,
                grantedOptionalPermissions: ['downloads', 'contextMenus'],
              },
            }) + '\n');
          } else if (m.type === 'welcome') {
            extWelcomed = true;
          }
        }
      });
      await poll(() => extWelcomed && primaryReady, 'zero-sec extension connected', 60, 25);
      // Revoke BEFORE any Secondary ever attaches!
      extClient.write(JSON.stringify({
        method: 'DSH.capabilitiesUpdated',
        params: { grantedOptionalPermissions: [], downloadTracking: 0, contextInbox: 1 },
      }) + '\n');
      await poll(() => primaryEvents.length >= 1, 'primary receives revoke with zero secondaries', 40, 50);
      assert.equal(primaryEvents[0].downloadTracking, 0);

      lateSecSrv = serveExtension({
        pipe: brokerPipe,
        secretFile: brokerSecretPath,
        hostSessionId: 'fx-zero-first-sec',
        enableBrokerMux: true,
        onBrowser: ({ hello }) => { firstLateHello = hello; },
      });
      await poll(() => firstLateHello !== null, 'first late Secondary receives updated hello', 60, 25);
      assert.equal(firstLateHello.extension.downloadTracking, 0, 'First late Secondary must see downloadTracking=0 even when revoked with 0 Secondaries online');
      assert.deepEqual(firstLateHello.extension.grantedOptionalPermissions, []);
      assert.equal(firstLateHello.extension.contextInbox, 0);
    } finally {
      try { extClient?.destroy(); } catch {}
      try { lateSecSrv?.close(); } catch {}
      try { primarySrv?.close(); } catch {}
      rmSync(brokerRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }

  const closed = await fx.run('close_window', { browserTab: tabKey });
  assert.equal(closed.meta.closed, true);
  assert.equal(fx.hasTab(tabKey), false);

  fx.close();
  assert.equal(fx.closed, true);
  return { ok: true, auditFiles: 25, rpcCalls: rpcLog.length };
}

// ---------------------------------------------------------------------------
// Part 2: Live Firefox 162 end-to-end test (real C# host + real pipe + real 0.2.0 add-on)
// ---------------------------------------------------------------------------
function findLocalFirefox() {
  const candidates = [
    process.env.WCU_TEST_FIREFOX_EXE,
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Mozilla Firefox', 'firefox.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Mozilla Firefox', 'firefox.exe'),
  ].filter(Boolean);
  return candidates.find(p => existsSync(p)) || null;
}

async function runLiveFirefoxTest(firefoxExe) {
  const { launchGecko, BidiConnection } = await import('../mcp/browser-bidi.mjs');
  const id = randomBytes(6).toString('hex');
  const hostName = `com.dsh.computer_use.fxtest_${id}`;
  const regKey = `HKCU\\Software\\Mozilla\\NativeMessagingHosts\\${hostName}`;
  const regBin = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
  const runReg = (...args) => execFileSync(regBin, args, { windowsHide: true, encoding: 'utf8', stdio: 'pipe' });

  const root = mkdtempSync(path.join(os.tmpdir(), 'wcu-fx-live-'));
  const pipe = `\\\\.\\pipe\\wcu-fx-live-${id}`;
  const secretFile = path.join(root, 'secret');
  const stateFile = path.join(root, 'browser-extension.json');
  const seenFile = path.join(root, 'seen.json');
  const addonDir = path.join(root, 'addon');
  const hostExe = path.join(root, 'browser-host.exe');
  const nativeManifest = path.join(root, `${hostName}.json`);

  let web = null;
  let embedded = null;
  let lane = null;
  let mcp = null;
  let proc = null;
  let bidi = null;
  let installedExtId = null;
  let registered = false;
  let observedTrusted = null;
  let nextItemClicked = 0;
  let smsClicked = 0;
  let deleteClicked = 0;
  let postHelperClicked = 0;
  const tapLog = [];

  try {
    // 1. Assemble the real 25-file 0.2.0 Firefox extension and point ONLY the test copy at the isolated host name.
    assembleFirefoxExtension(addonDir);
    const bgPath = path.join(addonDir, 'background.js');
    const patchedBg = readFileSync(bgPath, 'utf8').replace(
      "const HOST = 'com.dsh.computer_use';",
      `const HOST = '${hostName}';`,
    );
    assert.ok(patchedBg.includes(hostName), 'Test copy background.js must bind isolated native host');
    writeFileSync(bgPath, patchedBg, 'utf8');

    // 2. Compile real C# native messaging host (fallback to host.cmd if no csc).
    writeFileSync(secretFile, randomBytes(32), { flag: 'wx' });
    writeFileSync(path.join(root, 'host-config.json'), JSON.stringify({ pipe, secretFile, extensionDir: addonDir }));
    let programPath = hostExe;
    if (cscPath()) {
      execFileSync(cscPath(), [
        '/nologo', '/codepage:65001', '/target:winexe', '/optimize+',
        `/out:${hostExe}`, '/r:System.Web.Extensions.dll',
        path.join(ROOT, 'extension-host', 'browser-host.cs'),
      ], { windowsHide: true, timeout: 60000 });
    } else {
      const hostMjs = path.join(root, 'host.mjs');
      writeFileSync(hostMjs, readFileSync(path.join(ROOT, 'extension-host', 'host.mjs'), 'utf8'));
      programPath = path.join(root, 'host.cmd');
      writeFileSync(programPath, `@"${process.execPath}" "%~dp0host.mjs" %*\r\n`);
    }
    writeFileSync(nativeManifest, JSON.stringify({
      name: hostName,
      description: 'CUWin Firefox 0.2.0 live E2E test host',
      path: programPath,
      type: 'stdio',
      allowed_extensions: ['computer-use-win@computeruse.win'],
    }, null, 2));

    runReg('add', regKey, '/ve', '/t', 'REG_SZ', '/d', nativeManifest, '/f');
    registered = true;

    // 3. Start local test HTTP server.
    let loads = 0;
    embedded = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><p>外部组件内容</p><input type="password" value="DEMO_FRAME_FIXTURE">');
    });
    embedded.listen(0, '127.0.0.1');
    await once(embedded, 'listening');
    const otherOrigin = 'http://127.0.0.1:' + embedded.address().port;
    web = http.createServer((req, res) => {
      if (req.url === '/guards') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        const guards = [
          'autocomplete="one-time-code"', 'aria-label="验证码"', 'aria-label="password"',
          'role="searchbox" aria-label="otp"', 'aria-disabled="true"', 'inert',
          'class="g-recaptcha"', 'data-sitekey="fixture"', 'id="cf-turnstile"',
          'aria-label="人机验证"', 'class="hcaptcha"', 'title="滑动验证"',
        ];
        const editors = guards.map((attrs, i) =>
          '<div contenteditable="true" aria-label="段落' + (i + 100) + '">普通文字<span ' +
          attrs + '><b>DEMO_GUARD_' + (i+100) + '</b></span></div>').join('');
        const indent = ' '.repeat(600);
        res.end(`<!doctype html><meta charset="utf-8"><title>编辑校验</title>
          <table><tbody><tr><td>${indent}<p>缩进保留</p></td>
          <td>产品${indent}<span>序号</span></td><td>件<span style="display:contents">号</span>乙</td></tr></tbody></table>
          <form method="post" onsubmit="event.preventDefault(); document.querySelector('#log').textContent+='已提交'">
            <button type="button">辅助控件</button><button type="reset">还原控件</button>
            <input type="button" value="普通控件"><input type="reset" value="恢复控件">
            <select aria-label="挑选类别"><option>红</option></select>
            <textarea aria-label="段落输入">甲乙</textarea>
            <input aria-label="单行条目"><button type="submit">确认条目</button>
          </form><output id="log">尚无操作</output>
          <input readonly aria-label="只读选取" value="示例">
          <input readonly aria-label="只读单行" value="甲乙丙">
          <textarea readonly aria-label="只读多行">甲乙丙&#10;丁戊</textarea>
          <output id="caret"></output>
          <input aria-label="选区联动" value="保持" onbeforeinput="this.setSelectionRange(0,1)">
          <div contenteditable="true" aria-readonly="true"><b aria-label="内部标题">不可编辑</b></div>
          <div contenteditable="true" aria-label="移动选区" onbeforeinput="getSelection().collapse(this.firstChild,1)">原段落</div>
          <div contenteditable="true" aria-label="临时变更" onbeforeinput="this.firstElementChild.setAttribute('inert','')"><span>原样</span></div>
          <div contenteditable="true" aria-label="边界示例" id="edge"><span data-sitekey="fixture">内侧</span>外侧</div>
          <button id="inside">定位内部</button><button id="outside">定位外部</button>
          ${editors}
          <script>
            const log = document.querySelector('#log');
            for (const box of document.querySelectorAll('[readonly]')) {
              box.addEventListener('keyup', () => {
                document.querySelector('#caret').textContent = '光标位置=' + box.selectionStart + '/' + box.selectionEnd + '。';
              });
            }
            document.querySelector('textarea').setSelectionRange(1,1);
            document.querySelector('[readonly]').onkeyup = e => {
              if(e.target.selectionStart===0 && e.target.selectionEnd===2) log.textContent+='全选成功';
            };
            document.addEventListener('beforeinput',e=>{
              if(e.target.getAttribute('aria-label')?.startsWith('段落1')) log.textContent+='意外触发';
            });
            const edge = document.querySelector('#edge');
            for (const id of ['inside','outside']) {
              document.getElementById(id).onclick=()=>{
                edge.focus();
                getSelection().collapse(id==='inside' ? edge.firstChild.firstChild : edge.lastChild,1);
              };
            }
          </script>`);
        return;
      }
      if (req.url === '/edit-keys') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><meta charset="utf-8"><title>Firefox 本机编辑测试</title>
          <style>body{font:18px system-ui;margin:5%}input,textarea{font:inherit;display:block;margin:8px}</style>
          <h2>Firefox 本机编辑测试</h2><p>测试完成后自动关闭。<span>A-</span><b>17</b> ¥<b>123</b><span>.50</span></p>
          <input aria-label="整段替换" value="原文">
          <input aria-label="起始插入" value="甲乙">
          <input aria-label="末尾插入" value="甲乙">
          <input aria-label="左移一次" value="甲乙">
          <input aria-label="右移一次" value="甲乙">
          <input aria-label="选中前文" value="甲👩‍💻乙">
          <input aria-label="选中后文" value="甲e&#769;乙">
          <input aria-label="往返选中" value="甲乙丙">
          <input aria-label="拦截移动" value="甲乙" onkeydown="event.preventDefault()">
          <input aria-label="接管移动" value="甲乙丙丁" onkeydown="this.setSelectionRange(1,1)">
          <input aria-label="末尾退格" value="甲👩‍💻">
          <input aria-label="开头边界" value="甲乙">
          <input aria-label="末尾边界" value="甲乙">
          <input aria-label="收回选区" value="甲乙">
          <input aria-label="全选前段" value="甲乙丙">
          <input aria-label="自行选中" value="甲乙丙" onkeydown="if (event.key==='Backspace') this.setSelectionRange(0,2)">
          <textarea aria-label="本行开头">甲乙&#10;丙丁</textarea>
          <textarea aria-label="本行结尾">甲乙&#10;丙丁</textarea>
          <textarea aria-label="全文开头">甲乙&#10;丙丁</textarea>
          <textarea aria-label="全文结尾">甲乙&#10;丙丁</textarea>
          <script>
            for (const [name, offset] of [
              ['起始插入',2], ['末尾插入',0], ['左移一次',2], ['右移一次',0],
              ['选中前文',6], ['选中后文',1], ['往返选中',3], ['拦截移动',2],
              ['接管移动',4], ['末尾退格',6], ['本行开头',4], ['本行结尾',1],
              ['全文开头',4], ['全文结尾',1], ['开头边界',0], ['末尾边界',2],
              ['收回选区',2], ['全选前段',2], ['自行选中',3],
            ]) {
              const element = document.querySelector('[aria-label="'+name+'"]');
              // A background tab may not receive a window focus event.
              element.setSelectionRange(offset, offset);
              element.onfocus = () => element.setSelectionRange(offset, offset);
            }
          </script>`);
        return;
      }
      if (req.url === '/frames' || req.url === '/child') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(req.url === '/child' ? '<!doctype html><p>内部组件内容</p>' :
          '<!doctype html><p>主文档</p><iframe src="/child"></iframe><iframe src="' + otherOrigin + '/child"></iframe>');
        return;
      }
      if (req.url === '/jump') {
        res.writeHead(302, { Location: '/slow-page' });
        res.end();
        return;
      }
      if (req.url === '/slow-page' || req.url === '/long-page') {
        const label = req.url === '/long-page' ? '延时到达' : '加载完成' + (++loads);
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end('<!doctype html><title>延时示例</title><p>' + label + '</p>');
        }, req.url === '/long-page' ? 700 : 300);
        return;
      }
      if (req.url === '/trusted/true' || req.url === '/trusted/false') {
        observedTrusted = req.url.endsWith('/true');
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.url === '/quote-a' || req.url === '/quote-b') {
        const price = req.url === '/quote-a' ? '123' : '117';
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><meta charset="utf-8"><title>Quote ${price}</title>
          <main><h1>报价单</h1><p>交付时间 <b>14</b> 天</p>
          <table>
            <tr><th>型号</th><th>价格</th><th>备注</th><th>操作</th></tr>
            <tr><td>A-<b>17</b></td><td>¥<b>${price}</b><span>.50</span></td><td><p>蓝色|铝</p></td>
            <td><button type="button" onclick="document.querySelector('output').textContent='已选A17'">查看详情</button></td></tr>
            <tr><td>A-18</td><td>¥222.00</td><td>绿色</td>
            <td><button type="button" onclick="document.querySelector('output').textContent='已选A18'">查看详情</button></td></tr>
            <tr hidden><td>隐藏草稿</td></tr>
          </table><output>待选择</output>
          <p>零件<span>编号</span> <span>G</span><span>2</span><br>成品</p>
          <a download="cuwin-quote.csv" href="/quote.csv">下载报价单</a></main>`);
        return;
      }
      if (req.url === '/quote.csv') {
        res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="cuwin-quote.csv"' });
        res.end('型号,价格\nA-17,123.50\n');
        return;
      }
      if (req.url === '/workspace') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><meta charset="utf-8"><title>任务清单</title>
          <button id="page">下一页</button><button id="old">第一条</button>
          <button id="hover">提示详情</button><button id="double">展开卡片</button>
          <button id="open">查看说明</button><dialog id="dlg"><p>示例说明</p><button id="done">返回任务</button></dialog>
          <output id="note">第一页</output>
          <div role="region" tabindex="0" aria-label="滚动区" style="width:250px;height:72px;overflow:auto">
            <div style="width:600px;height:600px">任务列表</div></div>
          <button draggable="true" id="source">待处理</button><button id="dest">进行中</button>
          <input aria-label="搜索词" value="输入示例"><input aria-label="字符测试" value="A😀B">
          <input aria-label="组合字符" value="Ae&#769;B"><input aria-label="选中内容" value="初稿内容">
          <form onsubmit="event.preventDefault(); this.after('意外提交')">
            <textarea aria-label="分行输入">一二</textarea>
            <textarea aria-label="拦截换行" onkeypress="event.preventDefault()">保留段落</textarea>
          </form>
          <input aria-label="向后清除" value="A👩‍💻B">
          <input aria-label="前端接管" value="原样" onbeforeinput="this.value='页面已更新'">
          <input aria-label="按键拦截" value="保留" onkeydown="event.preventDefault()">
          <input aria-label="编辑拦截" value="保持" onbeforeinput="event.preventDefault()">
          <input aria-label="长度限制" maxlength="4" value="短句">
          <input aria-label="输入联动" value="初始" onbeforeinput="this.value='联动结果'">
          <input aria-label="输入停用" value="停留" onbeforeinput="this.disabled=true">
          <input aria-label="只读字段" readonly value="固定">
          <iframe srcdoc="<p>独立子文档</p>" title="预览框"></iframe>
          <script>
            const byId=id=>document.getElementById(id);
            const note=t=>{byId('note').textContent=t};
            byId('page').onclick=()=>{
              history.pushState(null,'','/workspace?page=2');
              byId('old').remove(); note('载入中');
              setTimeout(()=>{
                const b=document.createElement('button'); b.textContent='第二条'; b.onclick=()=>note('已选择第二条');
                byId('page').after(b); note('第二页完成');
              },260);
            };
            byId('hover').onmouseover=()=>note('悬停成功');
            byId('double').ondblclick=()=>note('双击成功');
            byId('open').onclick=()=>byId('dlg').showModal();
            byId('done').onclick=()=>byId('dlg').close();
            byId('source').ondragstart=e=>e.dataTransfer.setData('text/plain','卡片三');
            byId('dest').ondragover=e=>e.preventDefault();
            byId('dest').ondrop=e=>{e.preventDefault(); note('放入'+e.dataTransfer.getData('text/plain'))};
            for (const [name,a,b] of [['字符测试',3,3],['组合字符',3,3],['选中内容',0,2],['分行输入',1,1],
                ['按键拦截',2,2],['编辑拦截',2,2],['向后清除',1,1],['前端接管',2,2]]) {
              const box=document.querySelector('[aria-label="'+name+'"]');
              box.onfocus=()=>box.setSelectionRange(a,b);
            }
          </script>`);
        return;
      }
      if (req.url === '/edit-draft') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><meta charset="utf-8"><title>本机草稿</title>
          <div id="draft" role="textbox" aria-label="草稿正文" contenteditable="true"><b>项目</b>原文<a href="/quote-a">来源</a></div>
          <div id="locked" role="textbox" aria-label="审核说明" contenteditable="true">保留内容</div>
          <div id="append" role="textbox" aria-label="补充说明" contenteditable="true"><em>旧内容</em></div>
          <div id="lines" role="textbox" aria-label="多行备注" contenteditable="true">旧的备注</div>
          <div id="kept" role="textbox" aria-label="编号段落" contenteditable="true">前缀<span contenteditable="false">固定编号</span></div>
          <div id="redraw" role="textbox" aria-label="刷新段落" contenteditable="true">原段落</div>
          <div role="textbox" aria-label="组合段落" contenteditable="true">公开文字<span role="textbox" aria-label="验证码" autocomplete="one-time-code">DEMO_CODE_FIXTURE</span></div>
          <output id="linecount"></output>
          <output id="report">未编辑</output><output id="blocked">未变更</output><output id="extra">未追加</output>
          <script>
            const draft=document.querySelector('#draft');
            draft.addEventListener('focus',()=>{
              const r=document.createRange(); r.selectNodeContents(draft.childNodes[1]);
              const sel=getSelection();sel.removeAllRanges();sel.addRange(r);
            });
            draft.oninput=()=>document.querySelector('#report').textContent=
              [draft.textContent,!!draft.querySelector('b'),!!draft.querySelector('a')].join('/');
            document.querySelector('#locked').onbeforeinput=e=>e.preventDefault();
            document.querySelector('#locked').oninput=()=>document.querySelector('#blocked').textContent='错误改写';
            document.querySelector('#lines').oninput=e=>document.querySelector('#linecount').textContent=
              '换行数'+e.target.querySelectorAll('br').length;
            document.querySelector('#redraw').onbeforeinput=e=>e.target.replaceChildren(e.target.textContent);
            document.querySelector('#append').oninput=e=>document.querySelector('#extra').textContent=
              e.target.textContent+'/'+!!e.target.querySelector('em');
          </script>`);
        return;
      }
      if (req.url === '/fx-controls' || req.url === '/fx-controls?client=2') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><meta charset="utf-8"><title>Controls</title>
          <select aria-label="地区" id="region">
            <option value="none">未选择</option>
            <option value="west">North</option><option value="south">West</option>
            <option value="a">东区</option><option value="b">东区</option>
            <optgroup disabled label="Closed"><option value="closed">停用区域</option></optgroup>
          </select>
          <select aria-label="分类" multiple><option value="one">甲类</option><option value="two">乙类</option><option value="three">丙类</option></select>
          <select aria-label="受控排序" oninput="this.selectedIndex=0"><option>默认</option><option>按时间</option></select>
          <output id="events">区域事件0</output>
          <input type="number" aria-label="件数" value="6">
          <input type="date" aria-label="取件日期" value="2026-12-01">
          <input type="checkbox" aria-label="锁定选项" onclick="event.preventDefault()">
          <input type="radio" name="size" aria-label="小号" checked>
          <input type="radio" name="size" aria-label="大号">
          <textarea aria-label="备注"></textarea>
          <input aria-label="受控名称" value="保留" oninput="this.value='保留'">
          <input type="checkbox" aria-label="已选中" checked>
          <input aria-label="固定名称" readonly value="固定">
          <input aria-label="变更检查" onchange="this.value='拒绝变更'">
          <div id="custom"></div>
          <script>
            let count=0;
            document.getElementById('region').onchange=()=>{document.getElementById('events').textContent='区域事件'+(++count)};
            const input=document.createElement('input');
            input.setAttribute('aria-label','组件名称');
            document.getElementById('custom').attachShadow({mode:'open'}).append(input);
          </script>`);
        return;
      }
      if (req.url === '/next-item-clicked') {
        nextItemClicked += 1;
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.url === '/sms-clicked') {
        smsClicked += 1;
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.url === '/delete-clicked') {
        deleteClicked += 1;
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.url === '/post-helper-clicked') {
        postHelperClicked += 1;
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.url?.startsWith('/tap/')) {
        tapLog.push(decodeURIComponent(req.url.slice(5)));
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.url?.startsWith('/many-nth')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        const buttons = Array.from({ length: 55 }, (_, i) =>
          `<button type="button" onclick="fetch('/tap/many-${i + 1}').catch(()=>{})">ManyTap</button>`,
        ).join('');
        res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Many Nth</title></head><body>${buttons}</body></html>`);
        return;
      }
      if (req.url?.startsWith('/text-edge')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Text Edge Cases</title></head><body>
          <div id="inline-adj"><span>订单</span><b>已完成</b></div>
          <div id="inline-block-adj"><span style="display:inline-block">完成</span><strong>付款</strong></div>
          <div id="inline-space"><span>Packed</span> <b>Today</b></div>
          <div style="display:contents"><span id="contents-child">ContentsVisibleText</span></div>
          <div id="unslotted-host">NotDisplayedLightDom</div>
          <div id="slot-host"><span>配送中</span></div>
          <div id="deep-shadow-host"></div>
          <p id="long-query-p">${'abcD'.repeat(100)}RealSuffix</p>
          <script>
            const unslottedSr = document.getElementById('unslotted-host').attachShadow({ mode: 'open' });
            unslottedSr.innerHTML = '<span>ActualShadowStatus</span>';
            const slotSr = document.getElementById('slot-host').attachShadow({ mode: 'open' });
            slotSr.innerHTML = '<span>状态</span><slot>暂无订单</slot><b>结束</b>';
            let cur = document.getElementById('deep-shadow-host');
            for (let i = 0; i < 7; i += 1) {
              const sr = cur.attachShadow({ mode: 'open' });
              const next = document.createElement('div');
              sr.appendChild(next);
              cur = next;
            }
            cur.textContent = 'DeepShadow7Visible';
          </script>
        </body></html>`);
        return;
      }
      if (req.url?.startsWith('/huge-text')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Huge Text</title></head><body><p>${'LongBodyChunk '.repeat(10000)}TailBeyondLimit</p></body></html>`);
        return;
      }
      if (req.url?.startsWith('/otp-only')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(`<!doctype html>
<html><head><meta charset="utf-8"><title>OTP Page</title></head>
<body><main>
  <div id="otp-input" contenteditable="true">OTP-ONLY-776655</div>
  <p>安全输入 <span id="sms-code" contenteditable="true">SMS-332211</span></p>
</main></body></html>`);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`<!doctype html>
<html><head><meta charset="utf-8"><title>CUWin Firefox 0.2.0 Live Test</title></head>
<body>
  <h1>订单工作台</h1>
  <label>关键词 <input id="kw" type="text" aria-label="关键词" placeholder="输入关键词"></label>
  <label>密码 <input id="pwd" type="password" aria-label="登录密码" value="super-secret-value"></label>
  <div id="otp-input" contenteditable="true">OTP-998877</div>
  <div id="nested-otp" contenteditable="true"><span role="textbox">NESTED-OTP-554433</span></div>
  <a id="tok-link" href="/secret-dest?token=linkSecretToken888&amp;tab=1">令牌链接</a>
  <div id="dynamic-list">
    <button id="first-item" type="button">FirstItem</button>
    <button id="next-item" type="button">NextItem</button>
    <button id="hide-first" type="button">HideFirst</button>
  </div>
  <div id="risk-controls">
    <button id="send-sms-code" type="button">发送验证码</button>
    <button id="delete-record" type="button">永久删除</button>
  </div>
  <form id="order-form" method="post" action="/order-submit">
    <label>订单备注 <input id="order-note" type="text" aria-label="订单备注"></label>
    <button id="form-helper" type="button">辅助按钮</button>
  </form>
  <div id="nth-group">
    <button id="tap-a" type="button">TapTest</button>
    <button id="tap-b" type="button">TapTest</button>
    <button id="tap-c" type="button">TapTest</button>
  </div>
  <p id="long-para">TextStart ${'Reading '.repeat(32)}TextEndD7</p>
  <button id="hide-long-para" type="button">HideLongPara</button>
  <input id="file-up" type="file" aria-label="附件上传">
  <label><input id="chk" type="checkbox"> 仅看有效订单</label>
  <select id="sel" aria-label="排序"><option value="asc">时间升序</option><option value="desc">时间降序</option></select>
  <button id="go" type="button">查询</button>
  <button id="dis" type="button" disabled>已禁用按钮</button>
  <div style="position:relative;display:inline-block"><button id="cov" type="button">被遮挡按钮</button><div style="position:absolute;inset:0;background:rgba(0,0,0,.05)"></div></div>
  <output id="out">等待查询</output>
  <div id="toast" role="status" aria-live="polite"></div>
  <table>
    <tr><td>订单 A-101</td><td><button type="button" class="row-btn">详情</button></td></tr>
    <tr><td>订单 B-202</td><td><button type="button" class="row-btn">详情</button></td></tr>
  </table>
  <script>
    let clicks = 0;
    document.getElementById('go').addEventListener('click', (ev) => {
      clicks += 1;
      const kw = document.getElementById('kw').value;
      const chk = document.getElementById('chk').checked;
      const sel = document.getElementById('sel').value;
      const summary = kw + ' | ' + chk + ' | ' + sel + ' | #' + clicks;
      document.getElementById('out').textContent = summary;
      document.getElementById('toast').textContent = '查询完成 #' + clicks;
      fetch('/trusted/' + Boolean(ev.isTrusted)).catch(() => {});
    });
    document.getElementById('hide-first').addEventListener('click', () => {
      document.getElementById('first-item')?.remove();
    });
    document.getElementById('next-item').addEventListener('click', () => {
      fetch('/next-item-clicked').catch(() => {});
    });
    document.getElementById('send-sms-code').addEventListener('click', () => {
      fetch('/sms-clicked').catch(() => {});
    });
    document.getElementById('delete-record').addEventListener('click', () => {
      fetch('/delete-clicked').catch(() => {});
    });
    document.getElementById('form-helper').addEventListener('click', () => {
      fetch('/post-helper-clicked').catch(() => {});
    });
    for (const [id, tag] of [['tap-a', 'A'], ['tap-b', 'B'], ['tap-c', 'C']]) {
      document.getElementById(id).addEventListener('click', () => {
        fetch('/tap/' + tag).catch(() => {});
      });
    }
    document.getElementById('hide-long-para').addEventListener('click', () => {
      document.getElementById('long-para')?.remove();
    });
  </script>
</body></html>`);
    });
    web.listen(0, '127.0.0.1');
    await once(web, 'listening');
    const origin = `http://127.0.0.1:${web.address().port}`;

    // 4. Start real BrowserLane listening on isolated pipe.
    lane = new BrowserLane({
      env: {
        ...process.env,
        WCU_BROWSER_EXTENSION_PIPE: pipe,
        WCU_BROWSER_EXTENSION_SECRET_FILE: secretFile,
        WCU_BROWSER_EXTENSION_STATE_FILE: stateFile,
        WCU_BROWSER_EXTENSION_SEEN_FILE: seenFile,
        WCU_BROWSER_PROFILE: path.join(root, 'agent-profile'),
        WCU_BROWSER_DOWNLOADS: path.join(root, 'downloads'),
      },
    });
    await lane.extensionReady;

    // 5. Launch real headless Firefox 162 in an isolated temp profile and load the 0.2.0 extension via BiDi.
    proc = await launchGecko({
      executable: firefoxExe,
      root: path.join(root, 'fx-profile'),
      downloadDir: path.join(root, 'downloads'),
    });
    bidi = await BidiConnection.open(proc.endpoint);
    const { capabilities } = await bidi.send('session.new', { capabilities: {} }, 10000);
    const firefoxVersion = capabilities?.browserVersion || 'unknown';

    // Open a pre-existing unapproved user tab before installing the extension to verify consent protection.
    const initialContexts = (await bidi.send('browsingContext.getTree', {}, 5000)).contexts;
    await bidi.send('browsingContext.navigate', { context: initialContexts[0].context, url: `${origin}/user-tab`, wait: 'complete' }, 15000);

    const installed = await bidi.send('webExtension.install', { extensionData: { type: 'path', path: addonDir } }, 10000);
    installedExtId = installed.extension;
    assert.equal(installedExtId, 'computer-use-win@computeruse.win');

    // Wait for real native handshake -> BrowserLane.firefoxExtBrowsers populated!
    const fxBrowser = await poll(() => lane.liveFirefoxExtBrowsers()[0] || null, 'Firefox 0.2.0 extension handshake', 150, 100);
    assert.equal(fxBrowser.app, 'firefox');
    assert.equal(fxBrowser.extensionVersion, '0.2.1');
    assert.equal(fxBrowser.transport, 'webext');

    // Verify browser-extension.json & seen.json reflect Firefox 0.2.0!
    const stateJson = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.ok(stateJson.browsers.some(b => b.app === 'firefox' && b.extensionVersion === '0.2.1'), 'extension-state.json must list connected Firefox 0.2.1');

    // Verify annotateWindows exposes Firefox (extension) and its existing tab.
    const listed = await lane.annotateWindows({ windows: [] });
    const fxListed = listed.browserLane.browsers.find(b => b.id === fxBrowser.key);
    assert.ok(fxListed, 'list_windows must include connected Firefox extension browser');
    assert.equal(fxListed.transport, 'webext');
    assert.equal(fxListed.trustedClick, false);

    // Pre-existing user tab must refuse access until approved (TAB_APPROVAL_REQUIRED)!
    const userTab = fxListed.tabs.find(t => t.url.includes('/user-tab'));
    assert.ok(userTab, 'Pre-existing user tab should be listed');
    await assert.rejects(
      lane.run('snapshot', { browserTab: userTab.id }),
      /TAB_APPROVAL_REQUIRED/,
      'Unapproved pre-existing user tab must be blocked by tab-access policy',
    );
    await assert.rejects(
      lane.run('close_window', { browserTab: userTab.id }),
      /USER_TAB_CLOSE_FORBIDDEN/,
      'Pre-existing user tab must NEVER be closed via Target.closeTarget',
    );

    // Restricted Mozilla page (including trailing-dot host & uppercase path) must be refused!
    await assert.rejects(
      lane.run('set_value', { elementId: `${fxBrowser.key}:new-tab`, value: 'https://addons.mozilla.org/' }),
      /RESTRICTED_PAGE/,
      'addons.mozilla.org must be blocked',
    );
    await assert.rejects(
      lane.run('set_value', { elementId: `${fxBrowser.key}:new-tab`, value: 'https://addons.mozilla.org./en-US/firefox/' }),
      /RESTRICTED_PAGE/,
      'Trailing-dot addons.mozilla.org. bypass must be blocked',
    );

    // Open an owned tab via BrowserLane set_value -> new-tab with explicit sessionId!
    const opened = await lane.run(
      'set_value',
      { elementId: `${fxBrowser.key}:new-tab`, value: `${origin}/?token=liveSecret42` },
      { sessionId: 'live-sess-1' },
    );
    const tabKey = opened.meta.opened.id;
    assert.match(tabKey, /^t[0-9a-f]{12}$/);
    assert.ok(!opened.meta.opened.url.includes('liveSecret42'), 'Opened URL must redact sensitive query params');

    // Immediately verify focusTabByKey(requireSessionOwner: true) succeeds for the owning session and rejects others.
    const focusOwned = await lane.focusTabByKey(tabKey, { sessionId: 'live-sess-1', requireSessionOwner: true });
    assert.equal(focusOwned.ok, true);
    assert.equal(focusOwned.focused, true);
    const focusWrongSess = await lane.focusTabByKey(tabKey, { sessionId: 'other-sess', requireSessionOwner: true });
    assert.equal(focusWrongSess.ok, false);
    assert.equal(focusWrongSess.reason, 'session_mismatch');

    // Snapshot outline: verify password & contenteditable OTP redacted + <output> mapped to text + valid rect dimensions!
    const outline = await lane.run('snapshot', { browserTab: tabKey });
    assert.equal(outline.meta.transport, 'webext');
    assert.equal(outline.meta.trustedClick, false);
    assert.ok(outline.text.includes('关键词'), 'Outline must include Chinese input label');
    assert.ok(outline.text.includes('等待查询'), 'Outline must include <output> text');
    assert.ok(!outline.text.includes('undefinedxundefined'), 'Live outline must render numeric width x height');
    assert.ok(!outline.text.includes('super-secret-value'), 'Password value must NEVER leak into outline');
    assert.ok(!outline.text.includes('OTP-998877'), 'Sensitive contenteditable OTP text must NEVER leak via nameOf');
    assert.ok(!outline.text.includes('NESTED-OTP-554433'), 'Nested contenteditable OTP child span must NEVER leak into outline');
    assert.ok(!outline.text.includes('linkSecretToken888'), 'Tokenized link href must be redacted in outline.text');
    assert.ok(!outline.text.includes('liveSecret42'), 'URL token must NEVER leak into outline');
    assert.ok(outline.text.includes('[sensitive]'), 'Password field must be flagged sensitive');

    // Verify find.meta.matches also redacts tokenized link href!
    const tokLinkFind = await lane.run('find', { browserTab: tabKey, text: '令牌链接' });
    assert.ok(tokLinkFind.meta.matches.length >= 1);
    assert.ok(!JSON.stringify(tokLinkFind.meta.matches).includes('linkSecretToken888'), 'find.meta must redact tokenized link href');
    assert.ok(tokLinkFind.meta.matches[0].href?.includes('token=[redacted]'), 'find.meta href must keep redacted placeholder');

    // Verify monotonic elementIds: removing FirstItem and re-snapshotting must NEVER reuse FirstItem ID for NextItem!
    const firstItemId = (await lane.run('find', { browserTab: tabKey, text: 'FirstItem', role: 'button' })).meta.matches[0].elementId;
    const hideBtnId = (await lane.run('find', { browserTab: tabKey, text: 'HideFirst', role: 'button' })).meta.matches[0].elementId;
    await lane.run('click', { elementId: hideBtnId });
    const afterRemoveOutline = await lane.run('snapshot', { browserTab: tabKey });
    assert.ok(!afterRemoveOutline.text.includes(firstItemId), 'Removed FirstItem elementId must NEVER be reused after re-snapshot');
    await assert.rejects(
      lane.run('click', { elementId: firstItemId }),
      /BROWSER_ELEMENT_STALE/,
      'Clicking stale removed FirstItem elementId must fail with BROWSER_ELEMENT_STALE instead of hitting NextItem',
    );
    assert.equal(nextItemClicked, 0, 'Stale FirstItem click must NEVER land on NextItem');

    // Verify P0-1 High-Risk Action Guard (Class A SMS code + Class B destructive delete) across click, double_click, keypress, and batch!
    const smsEl = (await lane.run('find', { browserTab: tabKey, text: '发送验证码', role: 'button' })).meta.matches[0].elementId;
    const delEl = (await lane.run('find', { browserTab: tabKey, text: '永久删除', role: 'button' })).meta.matches[0].elementId;
    await assert.rejects(lane.run('click', { elementId: smsEl }), /HIGH_RISK_CLASS_A.*HIGH_RISK_SMS_VERIFICATION_CODE/);
    await assert.rejects(lane.run('double_click', { elementId: smsEl }), /HIGH_RISK_CLASS_A.*HIGH_RISK_SMS_VERIFICATION_CODE/);
    await lane.run('focus', { elementId: smsEl });
    await assert.rejects(lane.run('keypress', { browserTab: tabKey, key: 'Enter' }), /HIGH_RISK_CLASS_A.*HIGH_RISK_SMS_VERIFICATION_CODE/);
    await assert.rejects(
      lane.run('batch', { browserTab: tabKey, steps: [{ action: 'click', arguments: { elementId: smsEl } }] }),
      /HIGH_RISK_CLASS_A.*HIGH_RISK_SMS_VERIFICATION_CODE/,
    );
    await assert.rejects(lane.run('click', { elementId: delEl }), /HIGH_RISK_CLASS_B_TICKET_REQUIRED.*HIGH_RISK_DESTRUCTIVE_ACTION/);
    await delay(100);
    assert.equal(smsClicked, 0, 'High-risk Class A SMS button callback count must remain strictly 0');
    assert.equal(deleteClicked, 0, 'High-risk Class B destructive button callback count must remain strictly 0');

    // Verify R4-1: non-submit controls inside <form method="post"> MUST NOT be falsely blocked as HIGH_RISK_FORM_SUBMIT!
    const postNoteEl = (await lane.run('find', { browserTab: tabKey, text: '订单备注', role: 'textbox' })).meta.matches[0].elementId;
    const postHelperEl = (await lane.run('find', { browserTab: tabKey, text: '辅助按钮', role: 'button' })).meta.matches[0].elementId;
    await lane.run('click', { elementId: postNoteEl });
    await lane.run('set_value', { elementId: postNoteEl, value: '表单内普通输入' });
    await lane.run('keypress', { browserTab: tabKey, key: 'Tab' });
    await lane.run('click', { elementId: postHelperEl });
    await poll(() => postHelperClicked >= 1, 'non-submit button inside POST form clicked', 40, 50);
    assert.equal(postHelperClicked, 1);

    // Verify file input write is blocked with HIGH_RISK_FILE_UPLOAD.
    const fileEl = (await lane.run('find', { browserTab: tabKey, text: '附件上传' })).meta.matches[0].elementId;
    await assert.rejects(
      lane.run('set_value', { elementId: fileEl, value: 'C:\\fake.txt' }),
      /HIGH_RISK_FILE_UPLOAD/,
      'File input must reject set_value',
    );

    // Verify FX.batch rejects internal statusBanner spoofing!
    const fxTabObj = fxBrowser.getTab(tabKey);
    await assert.rejects(
      fxBrowser.send('FX.batch', { targetId: fxTabObj.targetId, steps: [{ op: 'statusBanner', params: { show: false } }] }),
      /UNSUPPORTED_OPERATION/,
      'FX.batch must reject internal statusBanner op',
    );

    // Verify privacy curtain blocks Firefox reads & owned tab close end-to-end via pushHandoffState!
    const pushed = await lane.pushHandoffState({ active: true, privacyCurtain: true, reason: 'otp_entry' });
    assert.ok(pushed.sent >= 1, 'pushHandoffState must reach connected Firefox extension');
    await assert.rejects(
      lane.run('snapshot', { browserTab: tabKey }),
      /PRIVACY_CURTAIN_ACTIVE/,
      'Active privacy curtain must block Firefox snapshot',
    );
    await assert.rejects(
      lane.run('close_window', { browserTab: tabKey }),
      /PRIVACY_CURTAIN_ACTIVE/,
      'Active privacy curtain must block closing even an owned Firefox tab',
    );
    await assert.rejects(
      fxBrowser.send('Target.getTargets', {}),
      /PRIVACY_CURTAIN_ACTIVE/,
      'Active privacy curtain must block Target.getTargets from leaking raw tab URLs',
    );
    await assert.rejects(
      fxBrowser.send('DSH.findInLibrary', { source: 'history', query: 'test' }),
      /PRIVACY_CURTAIN_ACTIVE/,
      'Active privacy curtain must block DSH.findInLibrary',
    );
    await assert.rejects(
      fxBrowser.send('DSH.userSharedContext', {}),
      /PRIVACY_CURTAIN_ACTIVE/,
      'Active privacy curtain must block DSH.userSharedContext',
    );
    const diagDuringCurtain = await fxBrowser.send('DSH.diagnosticsSummary', { targetId: fxTabObj.targetId });
    assert.equal(diagDuringCurtain.summary, null, 'Active privacy curtain must suppress diagnostics summary');
    const listedDuringCurtain = await lane.annotateWindows({ windows: [] });
    const fxCurtainEntry = listedDuringCurtain.browserLane.browsers.find(b => b.id === fxBrowser.key);
    assert.equal(fxCurtainEntry?.tabs?.length ?? 0, 0, 'list_windows must return zero tabs while privacy curtain is active');
    await lane.pushHandoffState({ active: false, privacyCurtain: false });
    const listedAfterCurtain = await lane.annotateWindows({ windows: [] });
    assert.ok(listedAfterCurtain.browserLane.browsers.find(b => b.id === fxBrowser.key)?.tabs?.length >= 1, 'Tabs must recover after privacy curtain clears');

    // Snapshot content (Markdown): verify sensitive fields do NOT leak into content extraction!
    const content = await lane.run('snapshot', { browserTab: tabKey, format: 'content' });
    assert.ok(content.text.includes('订单工作台'));
    assert.ok(!content.text.includes('super-secret-value'), 'Password value must not leak into content');
    assert.ok(!content.text.includes('OTP-998877'), 'Sensitive contenteditable OTP must not leak into content');
    assert.ok(!content.text.includes('NESTED-OTP-554433'), 'Nested contenteditable OTP must not leak into content');

    // Open an OTP-only page where fallback extraction might otherwise run, and confirm zero leakage!
    const otpOpened = await lane.run('set_value', { elementId: `${fxBrowser.key}:new-tab`, value: `${origin}/otp-only` }, { sessionId: 'live-sess-1' });
    const otpTabKey = otpOpened.meta.opened.id;
    const otpContent = await lane.run('snapshot', { browserTab: otpTabKey, format: 'content' });
    assert.ok(!otpContent.text.includes('OTP-ONLY-776655'), 'OTP-only page content fallback must NOT leak contenteditable OTP');
    assert.ok(!otpContent.text.includes('SMS-332211'), 'Sensitive descendant inside <p> must NOT leak into content');
    const otpOutline = await lane.run('snapshot', { browserTab: otpTabKey });
    assert.ok(!otpOutline.text.includes('OTP-ONLY-776655'), 'OTP-only outline must NOT leak contenteditable OTP');
    assert.ok(!otpOutline.text.includes('SMS-332211'), 'Sensitive descendant inside <p> must NOT leak into outline');
    await lane.run('close_window', { browserTab: otpTabKey });

    // Find with rowText disambiguation!
    const rowB = await lane.run('find', { browserTab: tabKey, text: '详情', rowText: '订单 B-202' });
    assert.equal(rowB.meta.count, 1);
    assert.ok(rowB.meta.matches[0].rowText.includes('订单 B-202'));

    // Find controls to interact with
    const kwEl = (await lane.run('find', { browserTab: tabKey, text: '关键词', role: 'textbox' })).meta.matches[0].elementId;
    const pwdEl = (await lane.run('find', { browserTab: tabKey, text: '登录密码' })).meta.matches[0].elementId;
    const chkEl = (await lane.run('find', { browserTab: tabKey, text: '仅看有效订单', role: 'checkbox' })).meta.matches[0].elementId;
    const selEl = (await lane.run('find', { browserTab: tabKey, text: '排序', role: 'combobox' })).meta.matches[0].elementId;
    const goEl = (await lane.run('find', { browserTab: tabKey, text: '查询', role: 'button' })).meta.matches[0].elementId;
    const disEl = (await lane.run('find', { browserTab: tabKey, text: '已禁用按钮', role: 'button' })).meta.matches[0].elementId;
    const covEl = (await lane.run('find', { browserTab: tabKey, text: '被遮挡按钮', role: 'button' })).meta.matches[0].elementId;

    // Password write must be blocked with HIGH_RISK_CLASS_A!
    await assert.rejects(
      lane.run('set_value', { elementId: pwdEl, value: 'hacked' }),
      (err) => err.code === 'HIGH_RISK_CLASS_A' && /HIGH_RISK_CREDENTIAL_FIELD/.test(err.message),
      'Writing into password input must be blocked',
    );

    // Disabled & covered clicks must be blocked!
    await assert.rejects(lane.run('click', { elementId: disEl }), /DISABLED/);
    await assert.rejects(lane.run('click', { elementId: covEl }), /COVERED/);

    // Perform full Chinese form fill + checkbox + select + click + urlContains/titleContains expect via batch!
    const batchRes = await lane.run('batch', {
      browserTab: tabKey,
      steps: [
        { action: 'set_value', arguments: { elementId: kwEl, value: '火狐中文测试' } },
        { action: 'set_value', arguments: { elementId: chkEl, value: 'true' } },
        { action: 'set_value', arguments: { elementId: selEl, value: '时间降序' } },
        { action: 'click', arguments: { elementId: goEl } },
        { action: 'expect', arguments: { text: '火狐中文测试 | true | desc | #1' } },
        { action: 'expect', arguments: { urlContains: '127.0.0.1' } },
        { action: 'expect', arguments: { titleContains: 'CUWin Firefox 0.2.0' } },
      ],
    });
    assert.equal(batchRes.meta.stepsCompleted, 7);
    assert.equal(batchRes.meta.trustedClick, false);

    // Combined expect (matching urlContains + non-matching text, OR matching text + mismatched ref value) MUST fail!
    await assert.rejects(
      lane.run('batch', {
        browserTab: tabKey,
        steps: [{ action: 'expect', arguments: { urlContains: '127.0.0.1', text: 'NONEXISTENT_COMBINED_TEXT_999' } }],
      }),
      /EXPECT_FAILED/,
    );
    await assert.rejects(
      lane.run('batch', {
        browserTab: tabKey,
        steps: [{ action: 'expect', arguments: { elementId: kwEl, text: '关键词', titleContains: 'CUWin Firefox', value: 'mismatched_test_42' } }],
      }),
      /EXPECT_FAILED/,
      'Combined expect with matching text/title MUST still enforce ref value mismatch',
    );
    const combinedMatch = await lane.run('batch', {
      browserTab: tabKey,
      steps: [{ action: 'expect', arguments: { elementId: kwEl, text: '关键词', titleContains: 'CUWin Firefox', value: '火狐中文测试' } }],
    });
    assert.equal(combinedMatch.meta.stepsCompleted, 1);

    // Verify real MCP server.mjs batch pipeline contract: lane.batchState + lane.run('locate') + runBatchExpect!
    const bState = await lane.batchState({ browserTab: tabKey });
    assert.equal(bState.backend, 'firefox_webext');
    assert.equal(bState.domReady, true);
    const locatedBtn = await lane.run('locate', { browserTab: tabKey, locator: { text: '查询', role: 'button', match: 'one' } });
    assert.equal(locatedBtn.meta.count, 1);
    assert.equal(locatedBtn.meta.matches[0].id, goEl);
    await assert.rejects(
      lane.run('locate', { browserTab: tabKey, locator: { rowId: 'unsupported-row-id' } }),
      /BROWSER_LOCATOR_UNSUPPORTED/,
      'Unsupported locator fields must fail explicitly instead of silently degrading',
    );
    const expectOutcome = await runBatchExpect({
      locator: { text: '火狐中文测试 | true | desc | #1' },
      min: 1,
      max: 10,
      timeoutMs: 3000,
      deadline: Date.now() + 5000,
      batchDeadline: Date.now() + 5000,
      locate: async (loc, ms) => (await lane.run('locate', { browserTab: tabKey, locator: loc, timeoutMs: ms })).meta,
      state: async (ms) => lane.batchState({ browserTab: tabKey, timeoutMs: ms }),
      isCancelled: () => false,
      wait: async (ms) => { await delay(ms); return true; },
      classifyError: () => 'error',
    });
    assert.equal(expectOutcome.ok, true, 'MCP runBatchExpect must pass on Firefox WebExtension tabs');

    await poll(() => observedTrusted !== null, 'page observed click event', 40, 50);
    assert.equal(observedTrusted, false, 'WebExtension click must honestly report event.isTrusted === false');

    // Screenshot must return valid PNG bytes!
    const shot = await lane.run('screenshot', { browserTab: tabKey });
    assert.equal(shot.image.mimeType, 'image/png');
    const pngBytes = Buffer.from(shot.image.data, 'base64');
    assert.ok(pngBytes.length > 500 && pngBytes.subarray(0, 8).equals(PNG_MAGIC), 'Firefox screenshot must be a valid PNG');

    // Reload document must invalidate pre-reload elementIds!
    await fxBrowser.send('FX.reload', { targetId: fxTabObj.targetId });
    await assert.rejects(
      lane.run('click', { elementId: goEl }),
      /BROWSER_ELEMENT_STALE/,
      'Pre-reload elementId must fail with BROWSER_ELEMENT_STALE after reload',
    );

    // Cross-document navigation must invalidate pre-navigation elementIds!
    const postReloadGo = (await lane.run('find', { browserTab: tabKey, text: '查询', role: 'button' })).meta.matches[0].elementId;
    await lane.run('set_value', { elementId: `${tabKey}:address`, value: `${origin}/otp-only` });
    await assert.rejects(
      lane.run('click', { elementId: postReloadGo }),
      /BROWSER_ELEMENT_STALE/,
      'Pre-navigation elementId must fail with BROWSER_ELEMENT_STALE after navigation',
    );

    // Firefox form regressions. Exercise the real content script via the native host.
    await lane.run('set_value', { elementId: `${tabKey}:address`, value: `${origin}/fx-controls` });
    const field = async (text) => {
      const matches = (await lane.run('find', { browserTab: tabKey, text })).meta.matches;
      assert.equal(matches.length, 1, text);
      return matches[0].elementId;
    };
    const writeField = async (name, value, matchBy) => lane.run('set_value', { elementId: await field(name), value, matchBy });
    const formCases = [
      ['地区', 'west', undefined, 'BROWSER_OPTION_AMBIGUOUS'],
      ['地区', '东区', 'label', 'BROWSER_OPTION_AMBIGUOUS'],
      ['地区', '停用区域', 'label', 'BROWSER_OPTION_DISABLED'],
      ['地区', '东', undefined, 'BROWSER_OPTION_NOT_FOUND'],
      ['地区', 'west', 'value', 'North'],
      ['地区', 'West', 'label', 'West'],
      ['分类', '甲类|丙类', 'label', '甲类, 丙类'],
      ['分类', '乙类|无此选项', 'label', 'BROWSER_OPTION_NOT_FOUND'],
      ['受控排序', '按时间', undefined, 'BROWSER_VALUE_REJECTED'],
      ['件数', 'bad', undefined, 'BROWSER_VALUE_REJECTED'],
      ['取件日期', '2026-02-30', undefined, 'BROWSER_VALUE_REJECTED'],
      ['锁定选项', 'true', undefined, 'BROWSER_VALUE_REJECTED'],
      ['小号', 'false', undefined, 'BROWSER_VALUE_REJECTED'],
      ['大号', 'true', undefined, 'checked'],
      ['备注', '中文测试', undefined, '中文测试'],
      ['组件名称', '自定义组件', undefined, '自定义组件'],
      ['受控名称', '新值', undefined, 'BROWSER_VALUE_REJECTED'],
    ];
    const formFailures = [];
    for (const [name, value, matchBy, expected] of formCases) {
      let actual;
      try { actual = (await writeField(name, value, matchBy)).meta.value; }
      catch (error) { actual = error.code || error.message.slice(0, 90); }
      if (actual !== expected) formFailures.push({ name, value, expected, actual });
    }
    assert.deepEqual(formFailures, []);
    const formSnapshot = (await lane.run('snapshot', { browserTab: tabKey })).text;
    assert.ok(formSnapshot.includes('区域事件2'));
    assert.ok(formSnapshot.includes('甲类, 丙类'));
    assert.ok(formSnapshot.includes('2026-12-01'));
    assert.match(formSnapshot, /件数[^\n]*value="6"/);
    assert.equal((await writeField('件数', '125')).meta.value, '125');
    assert.equal((await writeField('取件日期', '2028-02-29')).meta.value, '2028-02-29');
    assert.equal((await writeField('分类', '')).meta.value, '');
    await assert.rejects(writeField('变更检查', '新内容'), /BROWSER_VALUE_REJECTED/);
    await assert.rejects(writeField('已选中', 'perhaps'), /INVALID_ARGUMENTS/);
    await assert.rejects(writeField('固定名称', '覆盖'), /READONLY/);
    const typeField = async (name, text, replace = true) =>
      lane.run('type_text', { elementId: await field(name), text, replace });
    await assert.rejects(typeField('件数', 'NaN'), /BROWSER_VALUE_REJECTED/);
    await assert.rejects(typeField('已选中', '任意文字'), /NOT_EDITABLE/);
    await assert.rejects(typeField('受控名称', '编辑'), /BROWSER_VALUE_REJECTED/);
    assert.equal((await typeField('备注', '重新')).meta.value, '重新');
    assert.equal((await typeField('备注', '填写', false)).meta.value, '重新填写');
    const finalForm = (await lane.run('snapshot', { browserTab: tabKey })).text;
    assert.match(finalForm, /件数[^\n]*value="125"/);
    assert.match(finalForm, /已选中[^\n]*\[checked\]/);

    // The other client may see tab metadata, but must not inherit the primary's
    // access to a same-origin page. Its own page should still be usable.
    const second = new BrowserLane({
      enableBrokerMux: true,
      env: {
        ...lane.env,
        WCU_BROWSER_EXTENSION_STATE_FILE: path.join(root, 'second-state.json'),
        WCU_BROWSER_EXTENSION_SEEN_FILE: path.join(root, 'second-seen.json'),
      },
    });
    try {
      await second.extensionReady;
      const peer = await poll(() => second.liveFirefoxExtBrowsers()[0], 'second Firefox connection');
      assert.equal(second.extensionServer.broker.role, 'secondary');
      const secondTab = (await second.run('set_value', {
        elementId: `${peer.key}:new-tab`, value: `${origin}/fx-controls?client=2`,
      })).meta.opened.id;
      assert.ok((await second.run('snapshot', { browserTab: secondTab })).text.includes('区域事件0'));
      for (const [client, browserKey, ownTab] of [[second, peer.key, secondTab], [lane, fxBrowser.key, tabKey]]) {
        const listedTabs = (await client.annotateWindows({ windows: [] })).browserLane.browsers
          .find(b => b.id === browserKey).tabs;
        const other = listedTabs.find(t => t.id !== ownTab && t.url.includes('/fx-controls'));
        assert.ok(other, 'Expected the other task tab in this test profile');
        await assert.rejects(client.run('snapshot', { browserTab: other.id }), { code: 'TAB_LEASED_BY_OTHER_SESSION' });
      }
      assert.equal((await second.run('close_window', { browserTab: secondTab })).meta.closed, true);
    } finally {
      second.close();
    }
    assert.match((await lane.run('snapshot', { browserTab: tabKey })).text, /件数[^\n]*value="125"/);

    const tasks = {};
    const goPage = async (route) => lane.run('set_value', { elementId: tabKey + ':address', value: origin + route });
    const readPage = async (id = tabKey) => (await lane.run('snapshot', { browserTab: id, viewMode: 'content' })).text;
    await goPage('/quote-a');
    const alt = (await lane.run('set_value', { elementId: fxBrowser.key + ':new-tab', value: origin + '/quote-b' })).meta.opened.id;
    const [first, next] = await Promise.all([readPage(), readPage(alt)]);
    tasks.prices = first.includes('¥123.50') && next.includes('¥117.50') && !next.includes('¥123.50');
    tasks.model = first.includes('A-17');
    tasks.spacing = first.includes('交付时间 14 天') && first.includes('零件编号 G2 成品');
    tasks.hiddenRow = !first.includes('隐藏草稿');
    tasks.cellPipe = first.includes('蓝色\\|铝');
    tasks.once = first.split('蓝色').length === 2;
    const row = (await lane.run('find', { browserTab: tabKey, text: '查看详情', role: 'button', rowText: 'A-17' })).meta.matches;
    if (row.length === 1) await lane.run('click', { elementId: row[0].elementId });
    tasks.rowAction = (await readPage()).includes('已选A17');
    await lane.run('close_window', { browserTab: alt });
    await assert.rejects(fxBrowser.send('DSH.startAuthorizedDownload', {
      targetId: fxBrowser.getTab(tabKey).targetId, url: origin + '/quote.csv',
    }), /PERMISSION_REQUIRED/);
    tasks.downloadConsent = true;
    const csv = path.join(root, 'downloads', 'cuwin-quote.csv');
    try {
      await lane.run('click', { elementId: await field('下载报价单') });
      await poll(() => existsSync(csv) && readFileSync(csv, 'utf8') === '型号,价格\nA-17,123.50\n', 'CSV download', 60);
      tasks.csv = true;
    } catch (err) { tasks.csv = err.message; }
    await goPage('/edit-draft');
    await typeField('草稿正文', '新内容', false);
    const edited = await readPage();
    tasks.selection = edited.includes('项目新内容来源/true/true');
    tasks.singleEditor = !edited.includes('[textbox 项目]') && !edited.includes('[textbox 来源]');
    await typeField('草稿正文', '继续', false);
    tasks.caret = (await readPage()).includes('项目新内容继续来源/true/true');
    await typeField('补充说明', '追加', false);
    tasks.append = (await readPage()).includes('旧内容追加/true');
    let blocked = false;
    try { await typeField('审核说明', '不要覆盖', false); } catch (e) { blocked = e.code === 'BROWSER_VALUE_REJECTED'; }
    const afterCancel = await readPage();
    tasks.cancel = blocked && !afterCancel.includes('错误改写') && !afterCancel.includes('不要覆盖');
    await writeField('多行备注', '第一行\r\n第二行');
    const multiline = await readPage();
    tasks.breaks = multiline.includes('第一行 第二行') && multiline.includes('换行数1');
    const checkRejected = async (name) => {
      try { await writeField(name, '修改示例'); } catch (e) { return e.code === 'BROWSER_VALUE_REJECTED'; }
      return false;
    };
    tasks.protected = await checkRejected('编号段落') && (await readPage()).includes('固定编号');
    tasks.rerender = await checkRejected('刷新段落') && (await readPage()).includes('原段落');
    const nested = await lane.run('find', { browserTab: tabKey, text: '组合段落' });
    tasks.nestedFind = !JSON.stringify(nested.meta.matches).includes('DEMO_CODE_FIXTURE');
    tasks.nestedContent = !(await readPage()).includes('DEMO_CODE_FIXTURE');
    tasks.nestedOutline = !(await lane.run('snapshot', { browserTab: tabKey })).text.includes('DEMO_CODE_FIXTURE');
    tasks.nestedGuard = await checkRejected('组合段落');
    await goPage('/workspace');
    const action = async (name, op = 'click', args = {}) =>
      lane.run(op, { elementId: await field(name), ...args });
    const observe = async (name) => (await lane.run('find', { browserTab: tabKey, text: name })).meta.matches[0]?.value;
    const wait = async (condition, query, appear = true, timeoutMs = 3000) =>
      (await lane.run('wait_for', { browserTab: tabKey, condition, query, appear, timeoutMs })).meta.verification;
    const old = await field('第一条');
    await action('下一页');
    tasks.asyncPage = await wait('text', '第二页完成') === 'observed';
    tasks.spaUrl = await wait('url', 'page=2') === 'observed';
    tasks.disappear = await wait('element', '第一条', false) === 'observed';
    await assert.rejects(lane.run('click', { elementId: old }), /BROWSER_ELEMENT_STALE/);
    tasks.stale = true;
    await action('第二条');
    tasks.detail = (await readPage()).includes('已选择第二条');
    tasks.timeout = await wait('text', '不会出现的任务', true, 280) === 'timeout';
    tasks.frameBoundary = !(await readPage()).includes('独立子文档');
    await action('提示详情', 'move');
    tasks.hover = (await readPage()).includes('悬停成功');
    await action('展开卡片', 'double_click');
    tasks.double = (await readPage()).includes('双击成功');
    await action('查看说明');
    tasks.dialog = (await readPage()).includes('示例说明');
    await action('返回任务');
    tasks.dismiss = !(await readPage()).includes('示例说明');
    const scrollBox = async (direction) => (await action('滚动区', 'scroll', {direction, amount: 100})).meta;
    const down = await scrollBox('down');
    const right = await scrollBox('right');
    tasks.scrollY = down.moved && down.after.y === 100;
    tasks.scrollX = right.moved && right.after.x === 100 && right.after.y === 100;
    try {
      await lane.run('drag', { browserTab: tabKey, fromElementId: await field('待处理'), toElementId: await field('进行中') });
      tasks.drag = (await readPage()).includes('放入卡片三');
    } catch (err) { tasks.drag = err.code || err.message; }
    const press = async (name, key) => {
      await action(name, 'focus');
      await action(name, 'keypress', { key });
      return observe(name);
    };
    await press('搜索词', 'Ctrl+a');
    await typeField('搜索词', '新搜索', false);
    tasks.selectAll = await observe('搜索词') === '新搜索';
    tasks.emoji = await press('字符测试', 'Backspace') === 'AB';
    tasks.grapheme = await press('组合字符', 'Backspace') === 'AB';
    tasks.delete = await press('选中内容', 'Delete') === '内容';
    tasks.newline = await press('分行输入', 'Enter') === '一\n二';
    tasks.keyCancel = await press('按键拦截', 'Backspace') === '保留';
    tasks.editCancel = await press('编辑拦截', 'Backspace') === '保持';
    await assert.rejects(press('只读字段', 'Delete'), /READONLY/);
    tasks.readOnly = await observe('只读字段') === '固定';
    tasks.joined = await press('向后清除', 'Delete') === 'AB';
    tasks.cancelEnter = await press('拦截换行', 'Enter') === '保留段落';
    tasks.noSubmit = !(await readPage()).includes('意外提交');
    await assert.rejects(press('前端接管', 'Backspace'), /BROWSER_VALUE_REJECTED/);
    tasks.pageEdit = await observe('前端接管') === '页面已更新';
    const rejectedTyping = async (name, expected) => {
      try { await typeField(name, '输入样例内容', true); }
      catch (err) { return err.code === 'BROWSER_VALUE_REJECTED' && await observe(name) === expected; }
      return false;
    };
    tasks.maxLength = await rejectedTyping('长度限制', '短句');
    tasks.preventTyping = await rejectedTyping('编辑拦截', '保持');
    tasks.beforeEdit = await rejectedTyping('输入联动', '联动结果');
    tasks.nowDisabled = await rejectedTyping('输入停用', '停留');
    const navTarget = fxBrowser.getTab(tabKey).targetId;
    await goPage('/jump');
    tasks.redirect = (await readPage()).includes('加载完成1');
    await fxBrowser.send('FX.reload', { targetId: navTarget });
    tasks.reload = (await readPage()).includes('加载完成2');
    await goPage('/quote-a');
    await fxBrowser.send('FX.history', { targetId: navTarget, delta: -1 });
    tasks.back = (await readPage()).includes('加载完成');
    await fxBrowser.send('FX.history', { targetId: navTarget, delta: 1 });
    tasks.forward = (await readPage()).includes('¥123.50');
    const fragment = await fxBrowser.send('FX.navigate', { targetId: navTarget, url: origin + '/quote-a#part' });
    tasks.fragment = fragment.url.endsWith('#part') && (await readPage()).includes('¥123.50');
    const repeated = await fxBrowser.send('FX.navigate', { targetId: navTarget, url: origin + '/quote-a#part', timeoutMs: 200 });
    tasks.sameFragment = repeated.unchanged && repeated.documentVersion === fragment.documentVersion;
    await assert.rejects(fxBrowser.send('FX.navigate', {
      targetId: navTarget, url: origin + '/long-page', timeoutMs: 60,
    }), /BROWSER_TIMEOUT/);
    // A timeout does not cancel the browser's in-flight load. Do not access
    // the transient about:blank document while the new page is committing.
    await poll(async () => (await fxBrowser.send('Target.getTargets', {})).targetInfos.some(
      t => t.targetId === navTarget && t.url === origin + '/long-page' && t.title === '延时示例'
    ), 'navigation after timeout');
    tasks.recovery = (await readPage()).includes('延时到达');
    // Explicit frame RPC on an owned test tab, not a site-wide grant.
    await goPage('/frames');
    const { frames } = await fxBrowser.send('FX.frames', { targetId: navTarget });
    const frame = base => frames.find(f => f.url === base + '/child' && f.parentFrameId === 0).frameId;
    const fetchFrame = frameId => fxBrowser.send('FX.content', { targetId: navTarget, frameId });
    const rootText = await readPage();
    tasks.topOnly = rootText.includes('主文档') && !rootText.includes('组件内容');
    const child = await fetchFrame(frame(origin));
    const external = await fetchFrame(frame(otherOrigin));
    tasks.sameFrame = child.markdown.includes('内部组件内容') && !child.markdown.includes('外部组件内容');
    tasks.otherFrame = external.markdown.includes('外部组件内容') && !external.markdown.includes('内部组件内容');
    tasks.frameRedaction = !JSON.stringify(external).includes('DEMO_FRAME_FIXTURE');
    await goPage('/quote-b');
    await assert.rejects(fetchFrame(frame(origin)), /RESTRICTED_PAGE/);
    tasks.frameGone = true;
    await assert.rejects(fxBrowser.send('FX.content', {
      targetId: navTarget, expectedDocVersion: child.documentVersion,
    }), /STALE_REF/);
    tasks.docVersion = true;
    await goPage('/edit-keys');
    const edits = [
      ['replaceSelection','整段替换',['Ctrl+a'],'新'],
      ['startLimit','开头边界',['ArrowLeft'],'新甲乙'],
      ['endLimit','末尾边界',['ArrowRight'],'甲乙新'],
      ['collapseRange','收回选区',['Shift+ArrowLeft','ArrowRight'],'甲乙新'],
      ['shiftHome','全选前段',['Shift+Home'],'新丙'],
      ['ownSelection','自行选中',['Backspace','ArrowRight'],'甲乙新丙'],
      ['home','起始插入',['Home'],'新甲乙'],
      ['end','末尾插入',['End'],'甲乙新'],
      ['left','左移一次',['ArrowLeft'],'甲新乙'],
      ['right','右移一次',['ArrowRight'],'甲新乙'],
      ['selectEmoji','选中前文',['Shift+ArrowLeft'],'甲新乙'],
      ['selectAccent','选中后文',['Shift+ArrowRight'],'甲新乙'],
      ['reverse','往返选中',['Shift+ArrowLeft','Shift+ArrowLeft','Shift+ArrowRight'],'甲乙新'],
      ['cancelMove','拦截移动',['Home'],'甲乙新'],
      ['customMove','接管移动',['ArrowLeft'],'甲新乙丙丁'],
      ['emojiBack','末尾退格',['Backspace'],'甲新'],
      ['lineStart','本行开头',['Home'],'甲乙\n新丙丁'],
      ['lineEnd','本行结尾',['End'],'甲乙新\n丙丁'],
      ['docStart','全文开头',['Ctrl+Home'],'新甲乙\n丙丁'],
      ['docEnd','全文结尾',['Ctrl+End'],'甲乙\n丙丁新'],
    ];
    for (const [id, name, keys, expected] of edits) {
      assert.ok(!Object.hasOwn(tasks, id), 'Duplicate workflow check: ' + id);
      const elementId = await field(name);
      await lane.run('focus', { elementId });
      await lane.run('keypress', { elementId, keys });
      await lane.run('type_text', { elementId, text: '新', replace: false });
      tasks[id] = await observe(name) === expected;
    }
    await goPage('/guards');
    const before = await readPage();
    tasks.indentedCell = before.includes('缩进保留');
    tasks.indentedWord = before.includes('产品 序号');
    tasks.displayContents = before.includes('件号乙');
    const outlineGuards = (await lane.run('snapshot', { browserTab: tabKey })).text;
    for (let n = 100; n < 112; n++) {
      const name = '段落' + n;
      if (n !== 104 && n !== 105) {
        const marker = 'DEMO_GUARD_' + n;
        tasks['redact' + n] = !before.includes(marker) && !outlineGuards.includes(marker) &&
          !(await observe(name)).includes(marker);
      }
      tasks['protect' + n] = await checkRejected(name);
    }
    tasks.noEditorEvent = !(await readPage()).includes('意外触发');
    tasks.editorShift = await checkRejected('移动选区');
    tasks.editorInert = await checkRejected('临时变更');
    const denied = async (fn, code) => {
      try { await fn(); return false; } catch (e) { return e.code === code; }
    };
    tasks.readonlyChild = await denied(() => writeField('内部标题','改写'), 'READONLY');
    tasks.readonlyType = await denied(() => typeField('内部标题','改写'), 'READONLY');
    try {
      await action('只读选取', 'keypress', {key:'Ctrl+a'});
      tasks.readonlySelect = (await readPage()).includes('全选成功');
    } catch (err) { tasks.readonlySelect = err.code; }
    tasks.readonlyBack = await denied(() => action('只读选取','keypress',{key:'Backspace'}), 'READONLY');
    for (const [name, id, value] of [['只读单行','input','甲乙丙'], ['只读多行','textarea','甲乙丙\n丁戊']]) {
      const elementId = await field(name);
      await lane.run('focus', { elementId });
      for (const [key, pos] of [['Ctrl+Home','0/0'], ['ArrowRight','1/1'], ['End','3/3'],
        ['ArrowLeft','2/2'], ['Shift+ArrowLeft','1/2'], ['Home','0/0'], ['Shift+ArrowRight','0/1']]) {
        await lane.run('keypress', { elementId, key });
        tasks[id + key] = (await readPage()).includes('光标位置=' + pos + '。');
      }
      tasks[id + 'Unchanged'] = await observe(name) === value;
    }
    await action('定位内部');
    tasks.caretInside = await denied(() => typeField('边界示例', '插入', false), 'BROWSER_VALUE_REJECTED');
    await action('定位外部');
    await typeField('边界示例', '插入', false);
    tasks.caretOutside = await observe('边界示例') === '外插入侧';
    tasks.selectDuringInput = await rejectedTyping('选区联动', '保持');
    for (const name of ['辅助控件','还原控件','普通控件','恢复控件','挑选类别']) {
      await action(name, 'keypress', {key:'Enter'});
    }
    await action('单行条目','keypress',{key:'Ctrl+Enter'});
    await action('段落输入','keypress',{key:'Enter'});
    tasks.postLine = await observe('段落输入') === '甲\n乙';
    tasks.postNoSubmit = !(await readPage()).includes('已提交');
    await action('单行条目','keypress',{key:'Enter'});
    tasks.postEnter = (await readPage()).split('已提交').length === 2;
    await action('确认条目','keypress',{key:'Enter'});
    tasks.postButton = (await readPage()).split('已提交').length === 3;
    const slowTab = await fxBrowser.send('Target.createTarget', {
      url: origin + '/long-page', background: true, timeoutMs: 60,
    });
    tasks.openTimeout = Boolean(slowTab.targetId && slowTab.timedOut);
    tasks.openTimeoutUrl = slowTab.url === origin + '/long-page';
    const slowClosed = await fxBrowser.send('Target.closeTarget', { targetId: slowTab.targetId });
    tasks.closeTimeout = slowClosed.success === true;
    assert.deepEqual(Object.entries(tasks).filter(([, ok]) => ok !== true), []);
    // Close owned tab cleanly
    const closed = await lane.run('close_window', { browserTab: tabKey });
    assert.equal(closed.meta.closed, true);

    // 6. Real mcp/server.mjs end-to-end batch verification (target + expect via locate & batchState) on real Firefox 162!
    lane.close();
    lane = null;
    mcp = new McpTestClient(process.execPath, [path.join(ROOT, 'mcp', 'server.mjs')], {
      env: {
        ...process.env,
        WCU_INDICATOR: '0',
        WCU_BROWSER_EXTENSION_PIPE: pipe,
        WCU_BROWSER_EXTENSION_SECRET_FILE: secretFile,
        WCU_BROWSER_EXTENSION_STATE_FILE: stateFile,
        WCU_BROWSER_EXTENSION_SEEN_FILE: seenFile,
        WCU_BROWSER_PROFILE: path.join(root, 'agent-profile'),
        WCU_BROWSER_DOWNLOADS: path.join(root, 'downloads'),
        WCU_DATA_DIR: path.join(root, 'mcp-data'),
      },
    });
    await mcp.init(20000);
    const parseMcpMeta = (res) => {
      const txt = res?.content?.find(c => c.type === 'text')?.text || '';
      const firstLine = txt.split('\n')[0] || '';
      try { return JSON.parse(firstLine); } catch {
        const lastJson = txt.match(/\{[\s\S]*\}$/)?.[0];
        return lastJson ? JSON.parse(lastJson) : { rawText: txt };
      }
    };
    const mcpFxId = await poll(async () => {
      const res = await mcp.call('windows_computer_use_list_windows', {});
      const text = res?.content?.map(c => c.text || '').join('\n') || '';
      const m = /"(b[0-9a-f]{16})"\s*[^}]*"transport"\s*:\s*"webext"|"transport"\s*:\s*"webext"[^}]*"id"\s*:\s*"(b[0-9a-f]{16})"/.exec(text);
      if (m) return m[1] || m[2];
      const sc = res?.structuredContent;
      const hit = sc?.browserLane?.browsers?.find(b => b.app === 'firefox' && b.transport === 'webext');
      return hit?.id || null;
    }, 'MCP server sees connected Firefox 0.2.0 extension', 80, 200);

    const mcpOpen = await mcp.call('windows_computer_use_set_value', {
      elementId: `${mcpFxId}:new-tab`,
      value: `${origin}/`,
    });
    assert.notEqual(mcpOpen.isError, true, `MCP new-tab failed: ${JSON.stringify(mcpOpen)}`);
    const mcpTabKey = mcpOpen?.structuredContent?.opened?.id || parseMcpMeta(mcpOpen)?.opened?.id;
    assert.match(String(mcpTabKey || ''), /^t[0-9a-f]{12}$/);

    const mcpBatch = await mcp.call('windows_computer_use_batch', {
      browserTab: mcpTabKey,
      steps: [
        { action: 'set_value', arguments: { target: { text: '关键词', controlType: 'textbox' }, value: 'MCP批处理通过' } },
        { action: 'click', arguments: { target: { text: '查询', controlType: 'button' } } },
        { action: 'expect', arguments: { target: { text: 'MCP批处理通过' }, count: 1, timeoutMs: 5000 } },
      ],
    });
    assert.notEqual(mcpBatch.isError, true, `MCP server batch with target/expect failed: ${JSON.stringify(mcpBatch)}`);
    const mcpBatchText = mcpBatch?.content?.map(c => c.text || '').join('\n') || '';
    const mcpBatchOk = mcpBatch?.structuredContent?.ok === true || /"ok"\s*:\s*true/.test(mcpBatchText);
    assert.equal(mcpBatchOk, true, `Expected MCP server batch ok=true, got: ${mcpBatchText.slice(0, 400)}`);

    // Verify Codex P1-1: all 4 standard public MCP windows_computer_use_wait_for calls + unsupported network_idle rejection!
    const assertWaitOk = (res, label) => {
      assert.notEqual(res.isError, true, `MCP wait_for (${label}) failed: ${JSON.stringify(res)}`);
      const txt = res?.content?.map(c => c.text || '').join('\n') || '';
      const ok = res?.structuredContent?.ok === true || /"ok"\s*:\s*true/.test(txt);
      const obs = res?.structuredContent?.verification === 'observed' || /"verification"\s*:\s*"observed"/.test(txt);
      assert.equal(ok && obs, true, `Expected ok+observed for wait_for(${label}), got: ${txt.slice(0, 300)}`);
    };
    assertWaitOk(await mcp.call('windows_computer_use_wait_for', { browserTab: mcpTabKey, condition: 'text', query: '订单工作台', timeoutMs: 2000 }), 'text');
    assertWaitOk(await mcp.call('windows_computer_use_wait_for', { browserTab: mcpTabKey, condition: 'element', query: '查询', controlType: 'button', timeoutMs: 2000 }), 'element');
    assertWaitOk(await mcp.call('windows_computer_use_wait_for', { browserTab: mcpTabKey, condition: 'text', query: 'NoSuchText123', appear: false, timeoutMs: 2000 }), 'text-disappear');
    assertWaitOk(await mcp.call('windows_computer_use_wait_for', { browserTab: mcpTabKey, condition: 'url', query: '127.0.0.1', timeoutMs: 2000 }), 'url');
    const netIdleWait = await mcp.call('windows_computer_use_wait_for', { browserTab: mcpTabKey, condition: 'network_idle', timeoutMs: 500 });
    assert.equal(netIdleWait.isError, true, 'network_idle must fail explicitly on Firefox WebExtension tabs');

    // Verify Codex P1-2 (d7d9110): public MCP accessibility_tree (action:'tree') + snapshot(viewMode:'content') with secret redaction!
    const treeDefault = await mcp.call('windows_computer_use_accessibility_tree', { browserTab: mcpTabKey });
    assert.notEqual(treeDefault.isError, true, `MCP accessibility_tree default failed: ${JSON.stringify(treeDefault)}`);
    const treeDefaultText = treeDefault?.content?.map(c => c.text || '').join('\n') || '';
    assert.ok(treeDefaultText.includes('关键词') && !treeDefaultText.includes('NESTED-OTP-554433') && !treeDefaultText.includes('super-secret-value'));

    const treeContent = await mcp.call('windows_computer_use_accessibility_tree', { browserTab: mcpTabKey, viewMode: 'content' });
    assert.notEqual(treeContent.isError, true, `MCP accessibility_tree viewMode:content failed: ${JSON.stringify(treeContent)}`);
    const treeContentText = treeContent?.content?.map(c => c.text || '').join('\n') || '';
    assert.ok(treeContentText.includes('TextEndD7'), 'accessibility_tree(viewMode:content) must include full paragraph tail TextEndD7');
    assert.ok(!treeContentText.includes('NESTED-OTP-554433') && !treeContentText.includes('super-secret-value') && !treeContentText.includes('OTP-998877'));

    const snapContent = await mcp.call('windows_computer_use_snapshot', { browserTab: mcpTabKey, viewMode: 'content' });
    assert.notEqual(snapContent.isError, true, `MCP snapshot viewMode:content failed: ${JSON.stringify(snapContent)}`);
    const snapContentText = snapContent?.content?.map(c => c.text || '').join('\n') || '';
    assert.ok(snapContentText.includes('TextEndD7'), 'snapshot(viewMode:content) must return content mode including TextEndD7');
    assert.ok(!snapContentText.includes('NESTED-OTP-554433') && !snapContentText.includes('super-secret-value') && !snapContentText.includes('OTP-998877'));

    // Verify Codex P1-1 (d7d9110): wait_for(text) matches both head and tail of long paragraph, does NOT falsely observe disappear while present, respects sensitive redaction, and observes disappear after real removal!
    assertWaitOk(await mcp.call('windows_computer_use_wait_for', { browserTab: mcpTabKey, condition: 'text', query: 'TextStart', timeoutMs: 2000 }), 'long-para-start');
    assertWaitOk(await mcp.call('windows_computer_use_wait_for', { browserTab: mcpTabKey, condition: 'text', query: 'TextEndD7', timeoutMs: 2000 }), 'long-para-tail');
    const tailStillThere = await mcp.call('windows_computer_use_wait_for', { browserTab: mcpTabKey, condition: 'text', query: 'TextEndD7', appear: false, timeoutMs: 350 });
    const tailStillTxt = tailStillThere?.content?.map(c => c.text || '').join('\n') || '';
    assert.ok(tailStillThere?.structuredContent?.verification === 'timeout' || /"verification"\s*:\s*"timeout"/.test(tailStillTxt), `Visible TextEndD7 must NOT report disappeared: ${tailStillTxt.slice(0, 300)}`);
    const sensWait = await mcp.call('windows_computer_use_wait_for', { browserTab: mcpTabKey, condition: 'text', query: 'NESTED-OTP-554433', timeoutMs: 250 });
    const sensWaitTxt = sensWait?.content?.map(c => c.text || '').join('\n') || '';
    assert.ok(sensWait?.structuredContent?.verification === 'timeout' || /"verification"\s*:\s*"timeout"/.test(sensWaitTxt), 'wait_for(text) must never match sensitive OTP text');
    const hideParaRes = await mcp.call('windows_computer_use_batch', {
      browserTab: mcpTabKey,
      steps: [{ action: 'click', arguments: { target: { text: 'HideLongPara', controlType: 'button' } } }],
    });
    assert.notEqual(hideParaRes.isError, true, `HideLongPara failed: ${JSON.stringify(hideParaRes)}`);
    assertWaitOk(await mcp.call('windows_computer_use_wait_for', { browserTab: mcpTabKey, condition: 'text', query: 'TextEndD7', appear: false, timeoutMs: 2000 }), 'long-para-tail-disappeared');

    // Verify Codex P1-2 & P2-1: real MCP batch nth:1/2/3/out-of-range + match:'all' rejection (0 writes) + nth:52 on 55-button page!
    tapLog.length = 0;
    for (const [n, expectedTag] of [[1, 'A'], [2, 'B'], [3, 'C']]) {
      const nthRes = await mcp.call('windows_computer_use_batch', {
        browserTab: mcpTabKey,
        steps: [{ action: 'click', arguments: { target: { text: 'TapTest', controlType: 'button', nth: n } } }],
      });
      assert.notEqual(nthRes.isError, true, `MCP batch nth=${n} failed: ${JSON.stringify(nthRes)}`);
      await poll(() => tapLog.includes(expectedTag), `TapTest nth=${n} (${expectedTag}) clicked`, 40, 50);
    }
    assert.deepEqual(tapLog, ['A', 'B', 'C']);
    const nthOob = await mcp.call('windows_computer_use_batch', {
      browserTab: mcpTabKey,
      steps: [{ action: 'click', arguments: { target: { text: 'TapTest', controlType: 'button', nth: 4 } } }],
    });
    assert.equal(nthOob.isError, true, 'Out-of-range nth=4 must fail');
    const matchAllRes = await mcp.call('windows_computer_use_batch', {
      browserTab: mcpTabKey,
      steps: [{ action: 'click', arguments: { target: { text: 'TapTest', controlType: 'button', match: 'all' } } }],
    });
    assert.equal(matchAllRes.isError, true, 'match="all" must fail explicitly on Firefox WebExtension tabs');
    assert.match(matchAllRes?.content?.map(c => c.text || '').join('\n') || '', /BROWSER_LOCATOR_UNSUPPORTED.*match=\\?"all\\?"/);
    await delay(100);
    assert.deepEqual(tapLog, ['A', 'B', 'C'], 'Rejected nth=4 and match="all" must produce 0 clicks');

    // Verify nth=50 (max schema nth) on a 55-button page!
    await mcp.call('windows_computer_use_set_value', { elementId: `${mcpTabKey}:address`, value: `${origin}/many-nth` });
    const nth50 = await mcp.call('windows_computer_use_batch', {
      browserTab: mcpTabKey,
      steps: [{ action: 'click', arguments: { target: { text: 'ManyTap', controlType: 'button', nth: 50 } } }],
    });
    assert.notEqual(nth50.isError, true, `MCP batch nth=50 failed: ${JSON.stringify(nth50)}`);
    await poll(() => tapLog.includes('many-50'), 'ManyTap nth=50 clicked', 40, 50);

    // Verify Codex P1 (b3869b6): inline adjacency, display:contents, 7-level Shadow DOM, >400-char exact suffix, and huge-page inconclusive!
    await mcp.call('windows_computer_use_set_value', { elementId: `${mcpTabKey}:address`, value: `${origin}/text-edge` });
    assertWaitOk(await mcp.call('windows_computer_use_wait_for', { browserTab: mcpTabKey, condition: 'text', query: '订单已完成', timeoutMs: 2000 }), 'inline-no-fake-space');
    const fakeSpaceRes = await mcp.call('windows_computer_use_wait_for', { browserTab: mcpTabKey, condition: 'text', query: '订单 已完成', timeoutMs: 250 });
    const fakeSpaceTxt = fakeSpaceRes?.content?.map(c => c.text || '').join('\n') || '';
    assert.ok(fakeSpaceRes?.structuredContent?.verification === 'timeout' || /"verification"\s*:\s*"timeout"/.test(fakeSpaceTxt), 'Inline <span>订单</span><b>已完成</b> must NOT match invented space');
    assertWaitOk(await mcp.call('windows_computer_use_wait_for', { browserTab: mcpTabKey, condition: 'text', query: 'Packed Today', timeoutMs: 2000 }), 'inline-real-space');
    assertWaitOk(await mcp.call('windows_computer_use_wait_for', { browserTab: mcpTabKey, condition: 'text', query: '完成付款', timeoutMs: 2000 }), 'inline-block-adj');
    assertWaitOk(await mcp.call('windows_computer_use_wait_for', { browserTab: mcpTabKey, condition: 'text', query: 'ContentsVisibleText', timeoutMs: 2000 }), 'display-contents');
    assertWaitOk(await mcp.call('windows_computer_use_wait_for', { browserTab: mcpTabKey, condition: 'text', query: 'ActualShadowStatus', timeoutMs: 2000 }), 'shadow-without-slot');
    const unslottedRes = await mcp.call('windows_computer_use_wait_for', { browserTab: mcpTabKey, condition: 'text', query: 'NotDisplayedLightDom', timeoutMs: 250 });
    const unslottedTxt = unslottedRes?.content?.map(c => c.text || '').join('\n') || '';
    assert.ok(unslottedRes?.structuredContent?.verification === 'timeout' || /"verification"\s*:\s*"timeout"/.test(unslottedTxt), 'Unslotted light DOM must NOT be reported as visible');
    assertWaitOk(await mcp.call('windows_computer_use_wait_for', { browserTab: mcpTabKey, condition: 'text', query: '状态配送中结束', timeoutMs: 2000 }), 'slotted-flat-tree-order');
    const slotFallbackRes = await mcp.call('windows_computer_use_wait_for', { browserTab: mcpTabKey, condition: 'text', query: '暂无订单', timeoutMs: 250 });
    const slotFallbackTxt = slotFallbackRes?.content?.map(c => c.text || '').join('\n') || '';
    assert.ok(slotFallbackRes?.structuredContent?.verification === 'timeout' || /"verification"\s*:\s*"timeout"/.test(slotFallbackTxt), 'Slot fallback text must NOT match when nodes are assigned');
    assertWaitOk(await mcp.call('windows_computer_use_wait_for', { browserTab: mcpTabKey, condition: 'text', query: 'DeepShadow7Visible', timeoutMs: 2000 }), 'deep-shadow-7');
    const longReal = `${'abcD'.repeat(100)}RealSuffix`;
    const longWrong = `${'abcD'.repeat(100)}WrongSuffix`;
    assertWaitOk(await mcp.call('windows_computer_use_wait_for', { browserTab: mcpTabKey, condition: 'text', query: longReal, timeoutMs: 2000 }), 'long-query-real-suffix');
    const longWrongRes = await mcp.call('windows_computer_use_wait_for', { browserTab: mcpTabKey, condition: 'text', query: longWrong, timeoutMs: 250 });
    const longWrongTxt = longWrongRes?.content?.map(c => c.text || '').join('\n') || '';
    assert.ok(longWrongRes?.structuredContent?.verification === 'timeout' || /"verification"\s*:\s*"timeout"/.test(longWrongTxt), '>400-char query with wrong suffix must NOT match prefix');

    // Huge 140k-char page: appear:false on absent token must time out WITH inconclusive:true preserved across poll loop!
    await mcp.call('windows_computer_use_set_value', { elementId: `${mcpTabKey}:address`, value: `${origin}/huge-text` });
    const hugeAbsent = await mcp.call('windows_computer_use_wait_for', { browserTab: mcpTabKey, condition: 'text', query: 'NeverPresentToken999', appear: false, timeoutMs: 350 });
    const hugeTxt = hugeAbsent?.content?.map(c => c.text || '').join('\n') || '';
    assert.ok(hugeAbsent?.structuredContent?.verification === 'timeout' || /"verification"\s*:\s*"timeout"/.test(hugeTxt), 'Truncated scan must NOT confirm disappear');
    assert.ok(hugeAbsent?.structuredContent?.inconclusive === true || /"inconclusive"\s*:\s*true/.test(hugeTxt), `Truncated scan timeout must preserve inconclusive:true, got: ${hugeTxt.slice(0, 300)}`);

    await mcp.call('windows_computer_use_close_window', { browserTab: mcpTabKey });

    return {
      ok: true,
      firefoxVersion,
      pngBytes: pngBytes.length,
      trustedClickObserved: observedTrusted,
      mcpServerBatchPassed: true,
      formCases: formCases.length,
      workflowChecks: Object.keys(tasks).length,
      crossClientIsolation: true,
    };
  } finally {
    if (mcp) { try { mcp.close(); } catch {} }
    if (installedExtId && bidi) await bidi.send('webExtension.uninstall', { extension: installedExtId }, 3000).catch(() => {});
    if (bidi) {
      await bidi.send('browser.close', {}, 2000).catch(() => {});
      bidi.close();
    }
    if (proc) {
      await Promise.race([proc.exit, delay(1500)]);
      await proc.stop().catch(() => {});
    }
    lane?.close();
    web?.close();
    embedded?.close();
    if (registered) {
      try { runReg('delete', regKey, '/f'); } catch {}
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
}

const offlineResult = await runOfflineTests();
const wantOfflineOnly = process.argv.includes('--offline') || process.env.WCU_BIDI_OFFLINE === '1';
const forceLive = process.argv.includes('--live');
const firefoxExe = wantOfflineOnly ? null : findLocalFirefox();
if (forceLive && !firefoxExe) {
  throw new Error('Firefox executable not found for --live test');
}
const liveResult = firefoxExe ? await runLiveFirefoxTest(firefoxExe) : { skipped: true, reason: wantOfflineOnly ? 'offline_mode' : 'firefox_not_installed' };
console.log(JSON.stringify({ passed: true, offline: offlineResult, live: liveResult }));
