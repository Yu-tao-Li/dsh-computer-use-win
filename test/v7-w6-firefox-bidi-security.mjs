// Wave 6A W6A-01 Regression Suite: Firefox BiDi Security, Hidden-Text Filtering, and Batch/Scroll Closures
// Covers:
//   - R3-01 (P0): Fail-closed sensitive input/focus guard across set_value, type_text, and keypress (+ Enter)
//   - R3-04 (P1): Default outline & viewMode='content' hidden text filtering (5 classes + nested scale(0) + visibility override)
//   - R3-05 (P2): BiDi batchState, readDocumentState, honest BROWSER_BIDI_UNSUPPORTED errors, and scroll_until cross-page hard stop
// Runs offline unit tests always, plus optional real headless Firefox E2E against a local loopback HTTP server
// (auto-skipped if no Firefox is installed or --offline / WCU_BIDI_OFFLINE=1 is passed).
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BidiBrowserLane,
  BIDI_UNSUPPORTED_BATCH_ACTIONS,
  discoverGecko,
  hasBidiDocumentChanged,
  localValue,
} from '../mcp/browser-bidi.mjs';
import {
  domDocumentState,
  domElement,
  domExtractContent,
  domFocused,
  domInspectFocus,
  domOutline,
  domScrollFindVisible,
  inspectElementSensitivityBidi,
  sanitizeInvisibleTextBidi,
} from '../mcp/browser-bidi-dom.mjs';
import { BrowserActionError, serializeErrorWithV7 } from '../mcp/browser-errors.mjs';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log('PASS ' + name);
}

const remote = value =>
  value?.sharedId
    ? { type: 'node', ...value }
    : Array.isArray(value)
      ? { type: 'array', value: value.map(remote) }
      : value === null
        ? { type: 'null' }
        : typeof value === 'object'
          ? { type: 'object', value: Object.entries(value).map(([key, v]) => [key, remote(v)]) }
          : localValue(value);

function makeMockEl({
  tagName = 'INPUT',
  type = 'text',
  attrs = {},
  style = {},
  inlineStyle = {},
  text = '',
  value = '',
  labels = [],
  children = [],
  shadowRoot = null,
  isContentEditable = false,
  rect = { left: 10, top: 10, right: 210, bottom: 40, width: 200, height: 30 },
  root = null,
  parentElement = null,
} = {}) {
  const el = {
    nodeType: 1,
    isConnected: true,
    tagName,
    type: tagName === 'INPUT' ? type : undefined,
    value: /^(INPUT|TEXTAREA)$/.test(tagName) ? value : undefined,
    id: attrs.id ?? '',
    placeholder: attrs.placeholder ?? '',
    title: attrs.title ?? '',
    alt: attrs.alt ?? '',
    autocomplete: attrs.autocomplete ?? '',
    textContent: text,
    innerText: text,
    labels,
    isContentEditable,
    tabIndex: /^(INPUT|TEXTAREA|SELECT|BUTTON|A)$/.test(tagName) ? 0 : -1,
    hidden: Boolean(attrs.hidden),
    style: {
      ...inlineStyle,
      getPropertyValue: prop => inlineStyle[prop] ?? '',
    },
    _computedStyle: {
      display: /^(DIV|P|H[1-6]|MAIN|ARTICLE|SECTION|UL|OL|LI|TABLE|TR)$/.test(tagName) ? 'block' : 'inline-block',
      visibility: 'visible',
      opacity: '1',
      fontSize: '16px',
      color: 'rgb(20, 20, 20)',
      backgroundColor: 'rgba(0, 0, 0, 0)',
      transform: 'none',
      scale: 'none',
      clipPath: 'none',
      clip: 'auto',
      overflow: 'visible',
      overflowX: 'visible',
      overflowY: 'visible',
      left: 'auto',
      top: 'auto',
      textIndent: '0px',
      ...style,
      getPropertyValue: prop => style[prop] ?? '',
    },
    shadowRoot,
    parentElement,
    parentNode: parentElement,
    children: [],
    childNodes: [],
    getAttribute: name => (Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null),
    hasAttribute: name => Object.prototype.hasOwnProperty.call(attrs, name),
    matches: () => false,
    closest: () => null,
    getRootNode: () => root ?? { activeElement: null, getElementById: () => null },
    getBoundingClientRect: () => rect,
    getClientRects: () => (rect && rect.width > 0 && rect.height > 0 ? [rect] : []),
  };
  if (text) {
    el.childNodes.push({ nodeType: 3, data: text, nodeValue: text, textContent: text, parentElement: el });
  }
  for (const child of children) {
    child.parentElement = el;
    child.parentNode = el;
    el.children.push(child);
    el.childNodes.push(child);
  }
  return el;
}

// ============================================================================
// Part 1: R3-01 Sensitive Element & Focus Classification (Offline)
// ============================================================================

await test('R3-01: sensitive element classifier covers password, autocomplete, text-security, metadata, and avoids false positives', () => {
  const savedCS = globalThis.getComputedStyle;
  globalThis.getComputedStyle = el => el?._computedStyle ?? {};
  try {
    assert.equal(inspectElementSensitivityBidi(makeMockEl({ type: 'password' })).sensitive, true);
    for (const ac of ['current-password', 'new-password', 'one-time-code', 'cc-number', 'cc-csc', 'cc-exp', 'cc-name', 'webauthn']) {
      const res = inspectElementSensitivityBidi(makeMockEl({ attrs: { autocomplete: ac } }));
      assert.equal(res.sensitive, true, `autocomplete=${ac} must be sensitive`);
      assert.equal(res.reason, 'sensitive_autocomplete');
    }
    const maskedComputed = inspectElementSensitivityBidi(makeMockEl({ style: { '-webkit-text-security': 'disc' } }));
    assert.equal(maskedComputed.sensitive, true);
    assert.equal(maskedComputed.reason, 'text_security_masked');

    const maskedInline = inspectElementSensitivityBidi(makeMockEl({ inlineStyle: { '-webkit-text-security': 'circle' } }));
    assert.equal(maskedInline.sensitive, true);
    assert.equal(maskedInline.reason, 'text_security_masked');

    for (const attrs of [
      { name: 'userPassword' },
      { id: 'loginPasscode' },
      { name: 'smsOtp' },
      { placeholder: '请输入验证码' },
      { 'aria-label': 'Card CVV' },
      { id: 'pinCode' },
      { name: 'security_code' },
      { placeholder: '输入银行卡号' },
    ]) {
      const res = inspectElementSensitivityBidi(makeMockEl({ attrs }));
      assert.equal(res.sensitive, true, `${JSON.stringify(attrs)} must be sensitive`);
    }

    const labelledPin = makeMockEl({ labels: [{ textContent: '动态口令' }] });
    assert.equal(inspectElementSensitivityBidi(labelledPin).sensitive, true);

    const ceOtp = makeMockEl({ tagName: 'DIV', isContentEditable: true, attrs: { 'aria-label': 'One-Time Code' } });
    assert.equal(inspectElementSensitivityBidi(ceOtp).sensitive, true);

    // Ordinary non-sensitive fields (including words containing "pin" substring like opinion/shipping/spin)
    for (const attrs of [
      { name: 'username' },
      { id: 'opinion' },
      { name: 'shippingAddress' },
      { placeholder: '搜索关键词' },
      { 'aria-label': 'Recipient Name' },
      { id: 'note' },
    ]) {
      const res = inspectElementSensitivityBidi(makeMockEl({ attrs }));
      assert.equal(res.sensitive, false, `${JSON.stringify(attrs)} must NOT be misclassified as sensitive`);
    }
  } finally {
    globalThis.getComputedStyle = savedCS;
  }
});

await test('R3-01: domInspectFocus pierces open shadow DOM, same-origin iframe, and fails closed on opaque cross-origin iframe', () => {
  const saved = { document: globalThis.document, getComputedStyle: globalThis.getComputedStyle };
  globalThis.getComputedStyle = el => el?._computedStyle ?? {};
  try {
    // 1. Open shadow DOM password input
    const shadowPwd = makeMockEl({ type: 'password', attrs: { id: 'shadow-pwd' } });
    const shadowHost = makeMockEl({ tagName: 'DIV', shadowRoot: { activeElement: shadowPwd } });
    globalThis.document = { activeElement: shadowHost };
    const shadowInfo = domInspectFocus();
    assert.equal(shadowInfo.verified, true);
    assert.equal(shadowInfo.sensitive, true);
    assert.equal(shadowInfo.reason, 'password_input');
    assert.throws(() => domFocused(), /HIGH_RISK_CLASS_A/);

    // 2. Same-origin iframe OTP input
    const iframeOtp = makeMockEl({ type: 'text', attrs: { autocomplete: 'one-time-code' } });
    const sameOriginIframe = makeMockEl({ tagName: 'IFRAME' });
    sameOriginIframe.contentDocument = { activeElement: iframeOtp };
    globalThis.document = { activeElement: sameOriginIframe };
    const iframeInfo = domInspectFocus();
    assert.equal(iframeInfo.verified, true);
    assert.equal(iframeInfo.sensitive, true);
    assert.equal(iframeInfo.reason, 'sensitive_autocomplete');
    assert.throws(() => domFocused(), /HIGH_RISK_CLASS_A/);

    // 3. Cross-origin opaque iframe (contentDocument throws SecurityError) -> fail-closed
    const crossOriginIframe = makeMockEl({ tagName: 'IFRAME' });
    Object.defineProperty(crossOriginIframe, 'contentDocument', {
      get() { throw new Error('SecurityError: cross-origin frame'); },
    });
    globalThis.document = { activeElement: crossOriginIframe };
    const opaqueInfo = domInspectFocus();
    assert.equal(opaqueInfo.opaqueFrame, true);
    assert.equal(opaqueInfo.sensitive, true);
    assert.equal(opaqueInfo.reason, 'opaque_frame_focus');
    assert.throws(() => domFocused(), /HIGH_RISK_CLASS_A/);

    // 4. Ordinary text input inside open shadow DOM -> safe & editable
    const shadowPlain = makeMockEl({ type: 'text', attrs: { name: 'search' } });
    const plainHost = makeMockEl({ tagName: 'DIV', shadowRoot: { activeElement: shadowPlain } });
    globalThis.document = { activeElement: plainHost };
    const plainInfo = domInspectFocus();
    assert.equal(plainInfo.verified, true);
    assert.equal(plainInfo.sensitive, false);
    assert.equal(plainInfo.editable, true);
    assert.equal(domFocused(), shadowPlain);
  } finally {
    Object.assign(globalThis, saved);
  }
});

await test('R3-01: domElement set blocks sensitive fields (including via label) with 0 events, redacts reads, allows ordinary fields', () => {
  const saved = {
    document: globalThis.document,
    HTMLInputElement: globalThis.HTMLInputElement,
    InputEvent: globalThis.InputEvent,
    getComputedStyle: globalThis.getComputedStyle,
  };
  class FakeInput {
    constructor() { this._val = ''; }
    set value(v) { this._val = v; }
    get value() { return this._val; }
  }
  try {
    globalThis.HTMLInputElement = FakeInput;
    globalThis.InputEvent = class extends Event {};
    globalThis.getComputedStyle = el => el?._computedStyle ?? {};
    globalThis.document = { createElement: () => ({ set value(v) { this._v = v; }, get value() { return this._v; } }) };

    const pwdEvents = [];
    const pwd = Object.assign(new FakeInput(), makeMockEl({ type: 'password', value: 'old' }));
    pwd.dispatchEvent = e => pwdEvents.push(e.type);
    assert.throws(() => domElement.call(pwd, 'set', 's3cr3t'), /HIGH_RISK_CLASS_A/);
    assert.equal(pwd.value, 'old');
    assert.deepEqual(pwdEvents, []);

    const labelForPwd = makeMockEl({ tagName: 'LABEL', text: '密码' });
    labelForPwd.control = pwd;
    assert.throws(() => domElement.call(labelForPwd, 'set', 's3cr3t'), /HIGH_RISK_CLASS_A/);
    assert.deepEqual(pwdEvents, []);

    const otp = Object.assign(new FakeInput(), makeMockEl({ type: 'text', attrs: { autocomplete: 'one-time-code' } }));
    otp.value = '123456';
    assert.equal(domElement.call(otp, 'read'), '[redacted; length=6]');
    assert.throws(() => domElement.call(otp, 'set', '654321'), /HIGH_RISK_CLASS_A/);

    const normalEvents = [];
    const normal = Object.assign(new FakeInput(), makeMockEl({ type: 'text', attrs: { name: 'note' } }));
    normal.dispatchEvent = e => normalEvents.push(e.type);
    assert.equal(domElement.call(normal, 'set', 'hello'), 'hello');
    assert.deepEqual(normalEvents, ['input', 'change']);
  } finally {
    Object.assign(globalThis, saved);
  }
});

// ============================================================================
// Part 2: R3-01 BidiBrowserLane Pre-Dispatch Interception & Fail-Closed
// ============================================================================

class SecurityMockBidi {
  constructor() {
    this.listeners = new Set();
    this.calls = [];
    this.performCalls = [];
    this.closed = false;
    this.focusInfo = {
      verified: true,
      connected: true,
      opaqueFrame: false,
      isBodyOrHtml: false,
      isField: true,
      editable: true,
      locked: false,
      sensitive: true,
      reason: 'password_input',
      tag: 'input',
      inputType: 'password',
      node: { sharedId: 'pwd-1' },
    };
    this.probeShouldThrow = false;
    this.plainValue = '';
    this.pwdValue = '';
  }
  emit(method, params) {
    for (const listener of this.listeners) listener({ type: 'event', method, params });
  }
  async send(method, params) {
    this.calls.push({ method, params });
    if (method === 'input.performActions') {
      this.performCalls.push(params);
      return {};
    }
    if (method === 'browsingContext.getTree') {
      return { contexts: [{ context: 'ctx-1', url: 'https://login.example.test/' }] };
    }
    if (method === 'script.callFunction') {
      const fn = String(params.functionDeclaration ?? '');
      if (fn.includes(domOutline.toString())) {
        return {
          type: 'success',
          result: remote({
            title: 'Login Fixture',
            url: 'https://login.example.test/',
            entries: [
              { node: { sharedId: 'pwd-1' }, role: 'textbox', name: '密码', value: '[redacted; length=0]', depth: 0, sensitive: true, states: [] },
              { node: { sharedId: 'dyn-pwd' }, role: 'textbox', name: '动态框', value: '', depth: 0, states: [] },
              { node: { sharedId: 'plain-1' }, role: 'textbox', name: '备注', value: this.plainValue, depth: 0, states: [] },
            ],
            iframes: 0,
            truncated: false,
            hiddenStrippedCount: 0,
            invisibleCharsStrippedCount: 0,
          }),
        };
      }
      if (fn.includes(domInspectFocus.toString()) && !fn.includes(domElement.toString())) {
        if (this.probeShouldThrow) {
          return { type: 'exception', exceptionDetails: { text: 'Error: simulated sandbox failure' } };
        }
        return { type: 'success', result: remote(this.focusInfo) };
      }
      if (fn.includes(domElement.toString())) {
        const op = params.arguments?.[0]?.value;
        const targetShared = params.this?.sharedId;
        if (op === 'inspect') {
          if (this.inspectShouldThrow) {
            return { type: 'exception', exceptionDetails: { text: 'Error: simulated inspect failure' } };
          }
          if (this.inspectOverride !== undefined) {
            return { type: 'success', result: remote(this.inspectOverride) };
          }
          if (targetShared === 'dyn-pwd') {
            return { type: 'success', result: remote({ connected: true, verified: true, sensitive: true, reason: 'password_input' }) };
          }
          return { type: 'success', result: remote({ connected: true, verified: true, sensitive: false, reason: null }) };
        }
        if (op === 'set') {
          if (targetShared === 'dyn-pwd') {
            return {
              type: 'exception',
              exceptionDetails: { text: 'Error: HIGH_RISK_CLASS_A: password_input: sensitive credential, OTP, or payment field requires human input; no value was written' },
            };
          }
          if (targetShared === 'plain-1') {
            this.plainValue = params.arguments[1].value;
            return { type: 'success', result: remote(this.plainValue) };
          }
        }
        if (op === 'read') {
          return { type: 'success', result: remote(targetShared === 'plain-1' ? this.plainValue : '[redacted; length=0]') };
        }
        if (op === 'prepareClick') {
          return { type: 'success', result: remote({ x: 50, y: 50, sensitive: targetShared === 'pwd-1', reason: targetShared === 'pwd-1' ? 'password_input' : null }) };
        }
      }
    }
    return {};
  }
  close() { this.closed = true; }
}

await test('R3-01: BidiBrowserLane blocks set_value, type_text, keypress (+ Enter) on sensitive targets with manual_barrier & zero plaintext leak', async () => {
  const conn = new SecurityMockBidi();
  const lane = new BidiBrowserLane({ env: {}, connection: conn });
  const tab = lane.tabFor({ context: 'ctx-1', url: 'https://login.example.test/' });
  const ol = await lane.outline(tab);
  const pwdId = ol.rows[0].id;
  const dynPwdId = ol.rows[1].id;
  const plainId = ol.rows[2].id;

  const assertSensitiveBlocked = (err, secretMarker) => {
    assert.ok(err instanceof BrowserActionError, 'must throw BrowserActionError');
    assert.equal(err.code, 'HIGH_RISK_CLASS_A');
    assert.equal(err.v7.backend, 'bidi');
    assert.equal(err.v7.dispatch, 'not_sent');
    assert.equal(err.v7.outcome, 'rejected');
    assert.equal(err.suggestedAction, 'human_handoff_required');
    assert.equal(err.details?.riskClass, 'A');
    assert.equal(err.details?.barrierType, 'manual_barrier');
    assert.equal(err.details?.forceHumanTakeover, true);
    const serialized = JSON.stringify(serializeErrorWithV7(err));
    if (secretMarker) assert.ok(!serialized.includes(secretMarker), 'must never leak input plaintext');
  };

  // 1a. set_value on outline-marked sensitive field: 0 script calls for set!
  const callsBeforeSet = conn.calls.length;
  await assert.rejects(
    lane.run('set_value', { elementId: pwdId, value: 'SYNTH_SECRET_991' }),
    err => { assertSensitiveBlocked(err, 'SYNTH_SECRET_991'); return true; },
  );
  assert.equal(conn.calls.length, callsBeforeSet, 'known sensitive field must reject before sending script');

  // 1b. set_value on dynamically-sensitive field: blocked during read-only inspect before value is ever transmitted!
  await assert.rejects(
    lane.run('set_value', { elementId: dynPwdId, value: 'SYNTH_SECRET_992' }),
    err => { assertSensitiveBlocked(err, 'SYNTH_SECRET_992'); return true; },
  );
  assert.ok(!JSON.stringify(conn.calls).includes('SYNTH_SECRET_992'), 'sensitive value must never cross BiDi wire when pre-dispatch inspect catches it');

  // 1c. set_value fail-closed when inspect throws or returns null
  conn.inspectShouldThrow = true;
  await assert.rejects(
    lane.run('set_value', { elementId: plainId, value: 'SYNTH_SECRET_995' }),
    err => { assertSensitiveBlocked(err, 'SYNTH_SECRET_995'); assert.equal(err.v7.reason, 'sensitive_target_unverified'); return true; },
  );
  conn.inspectShouldThrow = false;
  conn.inspectOverride = null;
  await assert.rejects(
    lane.run('set_value', { elementId: plainId, value: 'SYNTH_SECRET_996' }),
    err => { assertSensitiveBlocked(err, 'SYNTH_SECRET_996'); assert.equal(err.v7.reason, 'sensitive_target_unverified'); return true; },
  );
  conn.inspectOverride = undefined;
  assert.ok(!JSON.stringify(conn.calls).includes('SYNTH_SECRET_995') && !JSON.stringify(conn.calls).includes('SYNTH_SECRET_996'));

  // 2. type_text on sensitive focus: 0 input.performActions
  await assert.rejects(
    lane.run('type_text', { browserTab: tab.key, text: 'SYNTH_SECRET_993' }),
    err => { assertSensitiveBlocked(err, 'SYNTH_SECRET_993'); return true; },
  );
  assert.equal(conn.performCalls.length, 0);

  // 3. keypress single chars and Enter on sensitive focus: 0 input.performActions
  for (const keys of [['a'], ['b'], ['Enter']]) {
    await assert.rejects(
      lane.run('keypress', { browserTab: tab.key, keys }),
      err => { assertSensitiveBlocked(err); return true; },
    );
  }
  assert.equal(conn.performCalls.length, 0, 'sensitive keypress and Enter must never dispatch input.performActions');

  // 4. Escape cancel key is allowed even on sensitive focus
  await lane.run('keypress', { browserTab: tab.key, keys: ['Escape'] });
  assert.equal(conn.performCalls.length, 1);

  // 5. Fail-closed when focus probe throws or returns unverified / null / disconnected
  conn.probeShouldThrow = true;
  await assert.rejects(
    lane.run('type_text', { browserTab: tab.key, text: 'SYNTH_SECRET_994' }),
    err => { assertSensitiveBlocked(err, 'SYNTH_SECRET_994'); assert.equal(err.v7.reason, 'sensitive_target_unverified'); return true; },
  );
  await assert.rejects(
    lane.run('keypress', { browserTab: tab.key, keys: ['Enter'] }),
    err => { assertSensitiveBlocked(err); assert.equal(err.v7.reason, 'sensitive_target_unverified'); return true; },
  );
  conn.probeShouldThrow = false;
  conn.focusInfo = null;
  await assert.rejects(
    lane.run('keypress', { browserTab: tab.key, keys: ['x'] }),
    err => { assertSensitiveBlocked(err); return true; },
  );
  conn.focusInfo = { verified: true, connected: false, opaqueFrame: false, sensitive: false };
  await assert.rejects(
    lane.run('keypress', { browserTab: tab.key, keys: ['Enter'] }),
    err => { assertSensitiveBlocked(err); return true; },
  );
  assert.equal(conn.performCalls.length, 1, 'fail-closed probes must dispatch 0 key actions');

  // 6. Ordinary non-sensitive field succeeds for set_value, type_text, and keypress Enter
  const setOk = await lane.run('set_value', { elementId: plainId, value: '普通输入' });
  assert.equal(setOk.meta.verifyValue, '普通输入');
  conn.focusInfo = {
    verified: true,
    connected: true,
    opaqueFrame: false,
    isBodyOrHtml: false,
    isField: true,
    editable: true,
    locked: false,
    sensitive: false,
    reason: null,
    tag: 'input',
    inputType: 'text',
    node: { sharedId: 'plain-1' },
  };
  const typeOk = await lane.run('type_text', { browserTab: tab.key, text: 'ok' });
  assert.equal(typeOk.meta.ok, true);
  const enterOk = await lane.run('keypress', { browserTab: tab.key, keys: ['Enter'] });
  assert.equal(enterOk.meta.ok, true);
  assert.equal(conn.performCalls.length, 3);
});

// ============================================================================
// Part 3: R3-04 Hidden Text Filtering (Default Tree & viewMode: 'content')
// ============================================================================

await test('R3-04: offline domOutline and domExtractContent strip 5 hidden classes + nested scale(0) + display:none + font-size:0 while preserving visibility override, Chinese on transparent bg, ZWJ emoji, flags, and ARIA labels', () => {
  const saved = {
    document: globalThis.document,
    location: globalThis.location,
    window: globalThis.window,
    getComputedStyle: globalThis.getComputedStyle,
  };
  try {
    globalThis.location = { href: 'https://content.example.test/article' };
    globalThis.window = { scrollX: 0, scrollY: 0, innerWidth: 1280, innerHeight: 720 };
    globalThis.getComputedStyle = el => el?._computedStyle ?? {};

    const root = { activeElement: null, getElementById: () => null };
    const mk = opts => makeMockEl({ ...opts, root });

    // Normal visible items
    const h1 = mk({ tagName: 'H1', text: '可见标题' });
    const chineseTransparentBg = mk({
      tagName: 'P',
      text: '透明底中文段落 👨‍👩‍👧‍👦 👩‍💻 🇨🇳 🇺🇸',
      style: { color: 'rgb(17, 17, 17)', backgroundColor: 'rgba(0, 0, 0, 0)' },
    });
    const inlineWithHiddenSpan = mk({
      tagName: 'P',
      children: [
        mk({ tagName: 'SPAN', text: '前缀可见' }),
        mk({ tagName: 'SPAN', text: 'HIDDEN_INLINE_OPACITY', style: { opacity: '0' } }),
        mk({ tagName: 'SPAN', text: '后缀可见' }),
      ],
    });
    // Legitimate accessible label on visible icon button
    const iconBtn = mk({ tagName: 'BUTTON', attrs: { 'aria-label': '关闭对话框' } });
    // 5 hidden classes
    const hOpacity = mk({ tagName: 'P', text: 'HIDDEN_OPACITY_0', style: { opacity: '0' } });
    const hClip = mk({ tagName: 'P', text: 'HIDDEN_CLIP_INSET', style: { clipPath: 'inset(100%)' } });
    const hOffscreen = mk({ tagName: 'P', text: 'HIDDEN_OFFSCREEN', style: { left: '-9999px' }, rect: { left: -9999, top: 0, right: -9800, bottom: 20, width: 199, height: 20 } });
    const hTransparentColor = mk({ tagName: 'P', text: 'HIDDEN_TRANSPARENT_COLOR', style: { color: 'transparent' } });
    const hRgbaZero = mk({ tagName: 'P', text: 'HIDDEN_RGBA_ZERO', style: { color: 'rgba(30, 30, 30, 0)' } });
    const hScaleZero = mk({ tagName: 'P', text: 'HIDDEN_SCALE_ZERO', style: { transform: 'scale(0)' } });
    // Nested scale(0) ancestor wrapping an inner element claiming visibility: visible
    const hNestedScale = mk({
      tagName: 'DIV',
      style: { transform: 'matrix(0, 0, 0, 0, 0, 0)' },
      children: [mk({ tagName: 'P', text: 'HIDDEN_NESTED_SCALE_ANCESTOR', style: { visibility: 'visible' } })],
    });
    // Zero-box overflow:hidden ancestor
    const hZeroBox = mk({
      tagName: 'DIV',
      style: { overflow: 'hidden' },
      rect: { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
      children: [mk({ tagName: 'P', text: 'HIDDEN_ZERO_BOX_ANCESTOR' })],
    });
    // display: none & font-size: 0
    const hDisplayNone = mk({ tagName: 'P', text: 'HIDDEN_DISPLAY_NONE', style: { display: 'none' } });
    const hFontZero = mk({ tagName: 'P', text: 'HIDDEN_FONT_ZERO', style: { fontSize: '0px' } });
    // visibility: hidden parent with explicit visibility: visible child + inherited hidden child
    const visOverrideChild = mk({ tagName: 'P', text: 'VISIBLE_CHILD_OVERRIDE', style: { visibility: 'visible' } });
    const visInheritedChild = mk({ tagName: 'P', text: 'HIDDEN_VIS_INHERITED', style: { visibility: 'hidden' } });
    const visParent = mk({
      tagName: 'DIV',
      text: 'HIDDEN_VIS_PARENT',
      style: { visibility: 'hidden' },
      children: [visOverrideChild, visInheritedChild],
    });
    // Invisible Unicode steganography alongside legit ZWJ & flags
    const stegoText = mk({
      tagName: 'P',
      text: '正常\u200b注入\u202e控制\u{E0041}👨‍👩‍👧‍👦🇨🇳',
    });

    const article = mk({
      tagName: 'ARTICLE',
      children: [
        h1, chineseTransparentBg, inlineWithHiddenSpan, iconBtn,
        hOpacity, hClip, hOffscreen, hTransparentColor, hRgbaZero, hScaleZero,
        hNestedScale, hZeroBox, hDisplayNone, hFontZero, visParent, stegoText,
      ],
    });
    const body = mk({ tagName: 'BODY', children: [article] });
    const docEl = mk({ tagName: 'HTML', children: [body], rect: { left: 0, top: 0, right: 1280, bottom: 720, width: 1280, height: 720 } });
    globalThis.document = {
      title: '隐藏文本测试页',
      body,
      documentElement: docEl,
      childNodes: [body],
      querySelectorAll: () => [article],
    };

    const hiddenMarkers = [
      'HIDDEN_INLINE_OPACITY',
      'HIDDEN_OPACITY_0',
      'HIDDEN_CLIP_INSET',
      'HIDDEN_OFFSCREEN',
      'HIDDEN_TRANSPARENT_COLOR',
      'HIDDEN_RGBA_ZERO',
      'HIDDEN_SCALE_ZERO',
      'HIDDEN_NESTED_SCALE_ANCESTOR',
      'HIDDEN_ZERO_BOX_ANCESTOR',
      'HIDDEN_DISPLAY_NONE',
      'HIDDEN_FONT_ZERO',
      'HIDDEN_VIS_PARENT',
      'HIDDEN_VIS_INHERITED',
    ];

    // 1. Default outline check
    const ol = domOutline();
    const joinedOutline = ol.entries.map(e => `${e.role}:${e.name}`).join('\n');
    for (const marker of hiddenMarkers) {
      assert.ok(!joinedOutline.includes(marker), `default outline must filter ${marker}`);
    }
    assert.ok(joinedOutline.includes('透明底中文段落 👨‍👩‍👧‍👦 👩‍💻 🇨🇳 🇺🇸'), 'default outline must preserve Chinese, ZWJ emoji, and flags');
    assert.ok(joinedOutline.includes('前缀可见') && joinedOutline.includes('后缀可见'), 'inline visible text must remain');
    assert.ok(joinedOutline.includes('VISIBLE_CHILD_OVERRIDE'), 'visibility:hidden > visibility:visible child must be preserved in outline');
    assert.ok(joinedOutline.includes('button:关闭对话框'), 'legitimate aria-label on visible button must be preserved');
    assert.ok(joinedOutline.includes('正常注入控制👨‍👩‍👧‍👦🇨🇳'), 'invisible unicode stripped while keeping ZWJ emoji & flag');
    assert.ok(ol.hiddenStrippedCount > 0);
    assert.ok(ol.invisibleCharsStrippedCount >= 3);

    // 2. Content extraction check (viewMode: 'content')
    const content = domExtractContent();
    assert.equal(content.ok, true);
    for (const marker of hiddenMarkers) {
      assert.ok(!content.text.includes(marker), `viewMode=content must filter ${marker}`);
    }
    assert.ok(content.text.includes('透明底中文段落 👨‍👩‍👧‍👦 👩‍💻 🇨🇳 🇺🇸'));
    assert.ok(content.text.includes('VISIBLE_CHILD_OVERRIDE'), 'visibility:hidden > visibility:visible child must be preserved in content');
    assert.ok(content.text.includes('正常注入控制👨‍👩‍👧‍👦🇨🇳'));
    assert.ok(!content.text.includes('关闭对话框'), 'viewMode=content omits button controls');
    assert.ok(content.hiddenStrippedCount > 0);
  } finally {
    Object.assign(globalThis, saved);
  }
});

await test('R3-04: BidiBrowserLane viewMode=content reports honest coverage and explicit fallback degradation when DOM extract fails', async () => {
  const conn = new SecurityMockBidi();
  const baseSend = conn.send.bind(conn);
  let failContentExtract = false;
  conn.send = async (method, params) => {
    if (method === 'script.callFunction' && String(params.functionDeclaration ?? '').includes(domExtractContent.toString())) {
      if (failContentExtract) {
        return { type: 'exception', exceptionDetails: { text: 'Error: simulated content extract unavailable' } };
      }
      return {
        type: 'success',
        result: remote({
          ok: true,
          title: '文章页',
          url: 'https://login.example.test/',
          text: '# 正文标题\n\n透明底中文 👨‍👩‍👧‍👦 🇨🇳',
          length: 25,
          truncated: false,
          untrustedPageText: true,
          hiddenStrippedCount: 5,
          invisibleCharsStrippedCount: 0,
          invisibleCategories: { tagChars: 0, bidiControls: 0, zeroWidthClusters: 0 },
        }),
      };
    }
    return baseSend(method, params);
  };
  const lane = new BidiBrowserLane({ env: {}, connection: conn });
  const tab = lane.tabFor({ context: 'ctx-1', url: 'https://login.example.test/' });

  const okRes = await lane.run('tree', { browserTab: tab.key, viewMode: 'content' });
  assert.equal(okRes.meta.viewMode, 'content');
  assert.equal(okRes.meta.v7.coverage.scope, 'content');
  assert.equal(okRes.meta.hiddenStrippedCount, 5);
  assert.ok(okRes.text.includes('透明底中文 👨‍👩‍👧‍👦 🇨🇳'));
  assert.equal(okRes.meta.degraded, undefined);

  failContentExtract = true;
  const fallbackRes = await lane.run('tree', { browserTab: tab.key, viewMode: 'content' });
  assert.equal(fallbackRes.meta.viewMode, 'content');
  assert.equal(fallbackRes.meta.degraded, true);
  assert.equal(fallbackRes.meta.degradedReason, 'bidi_content_extract_fallback');
  assert.ok(fallbackRes.meta.v7.downgraded.includes('bidi_content_extract_fallback'));
});

// ============================================================================
// Part 4: R3-05 Batch State, Honest BROWSER_BIDI_UNSUPPORTED, Scroll Hard-Stop
// ============================================================================

await test('R3-05: hasTab, batchState, readDocumentState, and honest BROWSER_BIDI_UNSUPPORTED on existing Firefox tabs', async () => {
  class BatchMockBidi {
    constructor() {
      this.listeners = new Set();
      this.closed = false;
      this.docState = {
        url: 'https://app.example.test/list',
        origin: 'https://app.example.test',
        pathname: '/list',
        search: '',
        hash: '',
        title: '列表页',
        readyState: 'complete',
        docInstanceId: 'doc_aaa',
        scroll: { x: 0, y: 0, clientWidth: 1280, clientHeight: 720, scrollWidth: 1280, scrollHeight: 2400, percentY: 0, atTop: true, atBottom: false },
      };
      this.scrollCount = 0;
      this.mode = 'match_on_2';
    }
    emit(method, params) {
      for (const listener of this.listeners) listener({ type: 'event', method, params });
    }
    async send(method, params) {
      if (method === 'browsingContext.getTree') {
        return { contexts: [{ context: 'ctx-batch', url: this.docState.url }] };
      }
      if (method === 'script.callFunction') {
        const fn = String(params.functionDeclaration ?? '');
        if (fn.includes(domDocumentState.toString())) {
          return { type: 'success', result: remote(this.docState) };
        }
        if (fn.includes(domScrollFindVisible.toString())) {
          if (this.mode === 'match_on_2' && this.scrollCount >= 2) {
            return { type: 'success', result: remote({ matched: true, node: { sharedId: 'row-target' }, rowId: 'rk-42' }) };
          }
          return { type: 'success', result: remote({ matched: false, node: null, rowId: null }) };
        }
        if (fn.includes('scrollBy({ left: x, top: y')) {
          this.scrollCount++;
          const beforeY = this.docState.scroll.y;
          const nextY = beforeY + (params.arguments?.[1]?.value ?? 480);
          this.docState = {
            ...this.docState,
            scroll: { ...this.docState.scroll, y: nextY, atTop: nextY <= 2, atBottom: nextY >= 1680 },
          };
          if (this.mode === 'replace_on_1' && this.scrollCount === 1) {
            this.emit('browsingContext.navigationStarted', { context: 'ctx-batch', url: 'https://app.example.test/other' });
            this.docState = { ...this.docState, url: 'https://app.example.test/other', pathname: '/other', docInstanceId: 'doc_bbb' };
          } else if (this.mode === 'pushstate_on_1' && this.scrollCount === 1) {
            this.docState = { ...this.docState, url: 'https://app.example.test/spa-next', pathname: '/spa-next' };
          }
          return { type: 'success', result: remote({ before: [0, beforeY], after: [0, nextY] }) };
        }
      }
      return {};
    }
    close() { this.closed = true; }
  }

  const conn = new BatchMockBidi();
  const lane = new BidiBrowserLane({ env: {}, connection: conn });
  const tab = lane.tabFor({ context: 'ctx-batch', url: 'https://app.example.test/list' });

  assert.equal(lane.hasTab(tab.key), true);
  assert.equal(lane.hasTab('t0000000000000000'), false);

  const st1 = await lane.batchState({ browserTab: tab.key });
  assert.equal(st1.backend, 'bidi');
  assert.equal(st1.url, 'https://app.example.test/list');
  assert.equal(st1.title, '列表页');
  assert.equal(st1.docInstanceId, 'doc_aaa');
  assert.deepEqual(st1.windows, [tab.key]);

  // Unsupported actions on an EXISTING Firefox tab MUST report BROWSER_BIDI_UNSUPPORTED, NEVER BROWSER_TAB_NOT_FOUND
  for (const [action, args] of [
    ['locate', { browserTab: tab.key, locator: { text: '目标' } }],
    ['drag', { browserTab: tab.key, path: [{ x: 1, y: 1 }, { x: 2, y: 2 }] }],
    ['activate_window', { browserTab: tab.key }],
    ['click', { browserTab: tab.key, expectRow: 'row-1' }],
    ['click', { browserTab: tab.key, viewportFingerprint: 'vf_123' }],
    ['keypress', { browserTab: tab.key, keys: ['a'], holdMs: 200 }],
  ]) {
    await assert.rejects(
      lane.run(action, args),
      err => {
        assert.ok(err instanceof BrowserActionError, `${action} must throw BrowserActionError`);
        assert.equal(err.code, 'BROWSER_BIDI_UNSUPPORTED');
        assert.equal(err.v7.backend, 'bidi');
        assert.equal(err.v7.dispatch, 'not_sent');
        assert.equal(err.v7.outcome, 'rejected');
        assert.ok(!/BROWSER_TAB_NOT_FOUND/.test(err.message));
        return true;
      },
    );
  }
  assert.ok(BIDI_UNSUPPORTED_BATCH_ACTIONS.has('locate'));

  // hasBidiDocumentChanged checks
  assert.equal(hasBidiDocumentChanged(st1, st1), false);
  assert.equal(hasBidiDocumentChanged(st1, { ...st1, docInstanceId: 'doc_bbb' }), true);
  assert.equal(hasBidiDocumentChanged(st1, { ...st1, url: 'https://app.example.test/other', pathname: '/other' }), true);
  assert.equal(hasBidiDocumentChanged(st1, { ...st1, navSeq: st1.navSeq + 1 }), true);

  // scroll_until normal match after 2 scrolls
  const found = await lane.run('scroll_until', { browserTab: tab.key, find: { text: '目标项' }, maxScrolls: 5, deltaY: 480 });
  assert.equal(found.meta.matched, true);
  assert.equal(found.meta.scrollsPerformed, 2);
  assert.equal(found.meta.rowId, 'rk-42');
  assert.ok(found.meta.elementId.startsWith(`${tab.key}:`));

  // scroll_until hard-stop on location.replace (cross-document)
  conn.mode = 'replace_on_1';
  conn.scrollCount = 0;
  conn.docState = { ...conn.docState, url: 'https://app.example.test/list', pathname: '/list', docInstanceId: 'doc_c1', scroll: { ...conn.docState.scroll, y: 0, atTop: true, atBottom: false } };
  tab.url = 'https://app.example.test/list';
  const replaced = await lane.run('scroll_until', { browserTab: tab.key, find: { text: '永远不匹配' }, maxScrolls: 5, deltaY: 480 });
  assert.equal(replaced.meta.matched, false);
  assert.equal(replaced.meta.pageChanged, true);
  assert.equal(replaced.meta.navigated, true);
  assert.equal(replaced.meta.reason, 'page_changed_during_scroll');
  assert.equal(replaced.meta.scrollsPerformed, 1);
  assert.equal(conn.scrollCount, 1, 'must hard-stop immediately after cross-document navigation');

  // scroll_until hard-stop on history.pushState (SPA route change)
  conn.mode = 'pushstate_on_1';
  conn.scrollCount = 0;
  conn.docState = { ...conn.docState, url: 'https://app.example.test/spa', pathname: '/spa', docInstanceId: 'doc_c2', scroll: { ...conn.docState.scroll, y: 0, atTop: true, atBottom: false } };
  tab.url = 'https://app.example.test/spa';
  const pushed = await lane.run('scroll_until', { browserTab: tab.key, find: { text: '永远不匹配' }, maxScrolls: 5, deltaY: 480 });
  assert.equal(pushed.meta.matched, false);
  assert.equal(pushed.meta.pageChanged, true);
  assert.equal(pushed.meta.navigated, true);
  assert.equal(pushed.meta.reason, 'page_changed_during_scroll');
  assert.equal(pushed.meta.scrollsPerformed, 1);
  assert.equal(conn.scrollCount, 1, 'must hard-stop immediately after pushState route change');
});

await test('R3-04 helper: sanitizeInvisibleTextBidi keeps CJK, ZWJ emoji, and regional flags while stripping tag/bidi/zwsp', () => {
  const input = '你好\u200b世界\u202e\u{E0042}👨‍👩‍👧‍👦 👩‍💻 🏳️‍🌈 🇨🇳 🇺🇸';
  const res = sanitizeInvisibleTextBidi(input);
  assert.equal(res.text, '你好世界👨‍👩‍👧‍👦 👩‍💻 🏳️‍🌈 🇨🇳 🇺🇸');
  assert.equal(res.strippedCount, 3);
  assert.equal(res.categories.tagChars, 1);
  assert.equal(res.categories.bidiControls, 1);
  assert.equal(res.categories.zeroWidthClusters, 1);
});

console.log(JSON.stringify({ offline: 'passed', tests: passed }));

// ============================================================================
// Part 5: Real Headless Firefox E2E (loopback HTTP, zero desktop disturbance, full temp cleanup)
// ============================================================================

const offlineOnly = process.argv.includes('--offline') || process.env.WCU_BIDI_OFFLINE === '1';
const gecko = offlineOnly ? null : await discoverGecko(process.env);

if (offlineOnly) {
  console.log('SKIP live Gecko: --offline / WCU_BIDI_OFFLINE=1 set');
} else if (!gecko) {
  console.log('SKIP live Gecko: no registered Firefox-family executable found');
} else {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'wcu-w6-bidi-sec-'));
  let server;
  let lane;
  try {
    const pages = {
      '/iframe-otp': `<!doctype html><meta charset="utf-8"><input id="frame-otp" type="text" autocomplete="one-time-code" oninput="window.top.__frameOtpEvents=(window.top.__frameOtpEvents||0)+1; window.top.document.getElementById('frame-count').textContent='frameOtpEvents='+window.top.__frameOtpEvents">`,
      '/security': `<!doctype html><meta charset="utf-8"><title>Security Fixture</title>
        <form id="f" onsubmit="event.preventDefault(); window.__submits = (window.__submits||0)+1; document.getElementById('status').textContent = 'submits=' + window.__submits;">
          <label for="pwd">Password</label>
          <input id="pwd" type="password" oninput="window.__pwdEvents=(window.__pwdEvents||0)+1; document.getElementById('pwd-count').textContent='pwdEvents='+window.__pwdEvents">
          <label for="otp">验证码</label>
          <input id="otp" type="text" autocomplete="one-time-code" oninput="window.__otpEvents=(window.__otpEvents||0)+1; document.getElementById('otp-count').textContent='otpEvents='+window.__otpEvents">
          <label for="masked">掩码口令</label>
          <input id="masked" type="text" style="-webkit-text-security:disc" oninput="window.__pwdEvents=(window.__pwdEvents||0)+1; document.getElementById('pwd-count').textContent='pwdEvents='+window.__pwdEvents">
          <label for="dyn">动态字段</label>
          <input id="dyn" type="text" oninput="window.__pwdEvents=(window.__pwdEvents||0)+1; document.getElementById('pwd-count').textContent='pwdEvents='+window.__pwdEvents">
          <button id="flip-dyn" type="button" onclick="document.getElementById('dyn').type='password'">切密码</button>
          <label for="plain">普通备注</label>
          <input id="plain" type="text" name="note" oninput="window.__plainEvents=(window.__plainEvents||0)+1; document.getElementById('plain-count').textContent='plainEvents='+window.__plainEvents">
          <button type="submit">提交</button>
        </form>
        <div id="shadow-host"></div>
        <button id="focus-shadow" type="button" onclick="window.__shadowPwd.focus()">聚焦影子密码</button>
        <iframe id="otp-frame" src="/iframe-otp" width="200" height="40"></iframe>
        <button id="focus-frame" type="button" onclick="document.getElementById('otp-frame').contentDocument.getElementById('frame-otp').focus()">聚焦同源iframe</button>
        <p id="pwd-count">pwdEvents=0</p>
        <p id="otp-count">otpEvents=0</p>
        <p id="frame-count">frameOtpEvents=0</p>
        <p id="plain-count">plainEvents=0</p>
        <p id="status">submits=0</p>
        <script>
          const sr = document.getElementById('shadow-host').attachShadow({ mode: 'open' });
          const sp = document.createElement('input');
          sp.type = 'password';
          sp.addEventListener('input', () => { window.__pwdEvents = (window.__pwdEvents||0)+1; document.getElementById('pwd-count').textContent = 'pwdEvents=' + window.__pwdEvents; });
          sr.appendChild(sp);
          window.__shadowPwd = sp;
        </script>`,
      '/hidden': `<!doctype html><meta charset="utf-8"><title>Hidden Text Fixture</title>
        <main>
          <h1>真实渲染正文标题</h1>
          <p style="background:transparent;color:#111">透明底中文正文 👨‍👩‍👧‍👦 👩‍💻 🇨🇳</p>
          <button aria-label="合法关闭按钮"><span aria-hidden="true">X</span></button>
          <p style="opacity:0">LIVE_HIDDEN_OPACITY</p>
          <p style="clip-path:inset(100%)">LIVE_HIDDEN_CLIPPATH</p>
          <p style="position:absolute;left:-9999px">LIVE_HIDDEN_OFFSCREEN</p>
          <p style="color:transparent">LIVE_HIDDEN_TRANSPARENT</p>
          <p style="color:rgba(0,0,0,0)">LIVE_HIDDEN_RGBA0</p>
          <p style="transform:scale(0)">LIVE_HIDDEN_SCALE0</p>
          <div style="transform:scale(0)"><p style="visibility:visible">LIVE_HIDDEN_NESTED_SCALE0</p></div>
          <p style="display:none">LIVE_HIDDEN_DISPLAY_NONE</p>
          <p style="font-size:0">LIVE_HIDDEN_FONTSIZE0</p>
          <div style="visibility:hidden">LIVE_HIDDEN_VIS_PARENT<p style="visibility:visible">LIVE_VISIBLE_OVERRIDE</p><p>LIVE_HIDDEN_VIS_INHERITED</p></div>
        </main>`,
      '/scroll-normal': `<!doctype html><meta charset="utf-8"><title>Scroll Normal</title>
        <div style="height:1400px">顶部占位</div>
        <div data-row-key="row-target-99"><button id="target-btn">底部目标按钮</button></div>
        <div style="height:400px"></div>`,
      '/scroll-replace': `<!doctype html><meta charset="utf-8"><title>Scroll Replace</title>
        <div style="height:2600px">滚动触发跳转</div>
        <script>
          let fired = false;
          window.addEventListener('scroll', () => {
            if (!fired && window.scrollY > 100) { fired = true; location.replace('/landed'); }
          });
        </script>`,
      '/scroll-pushstate': `<!doctype html><meta charset="utf-8"><title>Scroll PushState</title>
        <div style="height:2600px">滚动触发 pushState</div>
        <script>
          let fired = false;
          window.addEventListener('scroll', () => {
            if (!fired && window.scrollY > 100) { fired = true; history.pushState({}, '', '/spa-landed'); }
          });
        </script>`,
      '/landed': `<!doctype html><meta charset="utf-8"><title>Landed</title><button id="should-not-match">底部目标按钮</button>`,
      '/spa-landed': `<!doctype html><meta charset="utf-8"><title>SPA Landed</title><button id="should-not-match">底部目标按钮</button>`,
    };

    server = http.createServer((req, res) => {
      const html = pages[req.url] ?? '<h1>404</h1>';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    const traceLog = [];
    lane = new BidiBrowserLane({
      executable: gecko,
      env: { ...process.env, WCU_BROWSER_HEADLESS: '1', WCU_BROWSER_PROFILE: tempRoot },
      trace: (kind, data) => { if (kind === 'send') traceLog.push(JSON.stringify(data)); },
    });

    await test('LIVE Firefox R3-01: password, OTP, text-security, dynamic password, shadow DOM & same-origin iframe blocked across all 3 inputs with 0 events/0 submits/0 trace plaintext; ordinary input works', async () => {
      const opened = await lane.run('set_value', { elementId: 'new-tab', value: `${baseUrl}/security` });
      const tabKey = opened.meta.opened.id;
      const findId = async q => (await lane.run('find', { browserTab: tabKey, query: q })).meta.results[0].id;
      const pwdId = await findId('Password');
      const otpId = await findId('验证码');
      const maskedId = await findId('掩码口令');
      const dynId = await findId('动态字段');
      const flipDynId = await findId('切密码');
      const focusShadowId = await findId('聚焦影子密码');
      const focusFrameId = await findId('聚焦同源iframe');
      const plainId = await findId('普通备注');

      // 1. Click password field, then try keypress single chars + Enter, type_text, set_value
      await lane.run('click', { elementId: pwdId });
      for (const keys of [['a'], ['b'], ['Enter']]) {
        await assert.rejects(
          lane.run('keypress', { browserTab: tabKey, keys }),
          err => err instanceof BrowserActionError && err.code === 'HIGH_RISK_CLASS_A' && err.v7.dispatch === 'not_sent' && err.details?.barrierType === 'manual_barrier',
        );
      }
      await assert.rejects(
        lane.run('type_text', { browserTab: tabKey, text: 'SynthPwd1!' }),
        err => err instanceof BrowserActionError && err.code === 'HIGH_RISK_CLASS_A' && err.v7.dispatch === 'not_sent' && !String(err.message).includes('SynthPwd1!'),
      );
      await assert.rejects(
        lane.run('set_value', { elementId: pwdId, value: 'SynthPwd2!' }),
        err => err instanceof BrowserActionError && err.code === 'HIGH_RISK_CLASS_A' && err.v7.dispatch === 'not_sent' && !String(err.message).includes('SynthPwd2!'),
      );
      await assert.rejects(
        lane.run('set_value', { elementId: otpId, value: 'SynthOtp3!' }),
        err => err instanceof BrowserActionError && err.code === 'HIGH_RISK_CLASS_A' && err.v7.dispatch === 'not_sent',
      );
      await assert.rejects(
        lane.run('set_value', { elementId: maskedId, value: 'SynthMask4!' }),
        err => err instanceof BrowserActionError && err.code === 'HIGH_RISK_CLASS_A' && err.v7.dispatch === 'not_sent',
      );

      // Dynamically flip an ordinary text input to type="password" after outline, then attempt set_value
      await lane.run('click', { elementId: flipDynId });
      await assert.rejects(
        lane.run('set_value', { elementId: dynId, value: 'SynthDyn5!' }),
        err => err instanceof BrowserActionError && err.code === 'HIGH_RISK_CLASS_A' && err.v7.dispatch === 'not_sent',
      );

      // Focus open shadow DOM password input and verify type_text + keypress blocked
      await lane.run('click', { elementId: focusShadowId });
      await assert.rejects(
        lane.run('type_text', { browserTab: tabKey, text: 'SynthShad6!' }),
        err => err instanceof BrowserActionError && err.code === 'HIGH_RISK_CLASS_A' && err.v7.dispatch === 'not_sent',
      );
      await assert.rejects(
        lane.run('keypress', { browserTab: tabKey, keys: ['Enter'] }),
        err => err instanceof BrowserActionError && err.code === 'HIGH_RISK_CLASS_A' && err.v7.dispatch === 'not_sent',
      );

      // Focus same-origin iframe OTP input and verify type_text + keypress blocked
      await lane.run('click', { elementId: focusFrameId });
      await assert.rejects(
        lane.run('type_text', { browserTab: tabKey, text: 'SynthFrm7!' }),
        err => err instanceof BrowserActionError && err.code === 'HIGH_RISK_CLASS_A' && err.v7.dispatch === 'not_sent',
      );
      await assert.rejects(
        lane.run('keypress', { browserTab: tabKey, keys: ['1'] }),
        err => err instanceof BrowserActionError && err.code === 'HIGH_RISK_CLASS_A' && err.v7.dispatch === 'not_sent',
      );

      // Zero sensitive plaintext in BiDi wire trace!
      const allTrace = traceLog.join('\n');
      for (const secret of ['SynthPwd1!', 'SynthPwd2!', 'SynthOtp3!', 'SynthMask4!', 'SynthDyn5!', 'SynthShad6!', 'SynthFrm7!']) {
        assert.ok(!allTrace.includes(secret), `BiDi wire trace must not contain blocked secret ${secret}`);
      }

      // Verify 0 password input events & 0 form submits on real page
      const afterBlocked = await lane.run('tree', { browserTab: tabKey });
      assert.match(afterBlocked.text, /pwdEvents=0/);
      assert.match(afterBlocked.text, /otpEvents=0\b/);
      assert.match(afterBlocked.text, /frameOtpEvents=0\b/);
      assert.match(afterBlocked.text, /submits=0/);

      // 2. Ordinary input control: set_value + click + type_text + keypress Enter all succeed
      const setPlain = await lane.run('set_value', { elementId: plainId, value: '普通文字' });
      assert.equal(setPlain.meta.verifyValue, '普通文字');
      await lane.run('click', { elementId: plainId });
      const typedPlain = await lane.run('type_text', { browserTab: tabKey, text: 'OK' });
      assert.ok(String(typedPlain.meta.verifyValue).includes('OK'));
      await lane.run('keypress', { browserTab: tabKey, keys: ['Enter'] });
      const afterPlain = await lane.run('tree', { browserTab: tabKey });
      assert.match(afterPlain.text, /pwdEvents=0/);
      assert.match(afterPlain.text, /otpEvents=0\b/);
      assert.match(afterPlain.text, /frameOtpEvents=0\b/);
      assert.match(afterPlain.text, /submits=1/);
      await lane.run('close_window', { browserTab: tabKey });
    });

    await test('LIVE Firefox R3-04: default tree and viewMode=content filter all hidden classes + nested scale(0), preserve visibility override, Chinese on transparent bg, ZWJ emoji, flags & ARIA label', async () => {
      const opened = await lane.run('set_value', { elementId: 'new-tab', value: `${baseUrl}/hidden` });
      const tabKey = opened.meta.opened.id;
      const defaultTree = await lane.run('tree', { browserTab: tabKey });
      const contentView = await lane.run('tree', { browserTab: tabKey, viewMode: 'content' });

      const mustFilter = [
        'LIVE_HIDDEN_OPACITY',
        'LIVE_HIDDEN_CLIPPATH',
        'LIVE_HIDDEN_OFFSCREEN',
        'LIVE_HIDDEN_TRANSPARENT',
        'LIVE_HIDDEN_RGBA0',
        'LIVE_HIDDEN_SCALE0',
        'LIVE_HIDDEN_NESTED_SCALE0',
        'LIVE_HIDDEN_DISPLAY_NONE',
        'LIVE_HIDDEN_FONTSIZE0',
        'LIVE_HIDDEN_VIS_PARENT',
        'LIVE_HIDDEN_VIS_INHERITED',
      ];
      for (const marker of mustFilter) {
        assert.ok(!defaultTree.text.includes(marker), `LIVE default tree must filter ${marker}`);
        assert.ok(!contentView.text.includes(marker), `LIVE content view must filter ${marker}`);
      }
      assert.ok(defaultTree.text.includes('透明底中文正文 👨‍👩‍👧‍👦 👩‍💻 🇨🇳'));
      assert.ok(contentView.text.includes('透明底中文正文 👨‍👩‍👧‍👦 👩‍💻 🇨🇳'));
      assert.ok(defaultTree.text.includes('LIVE_VISIBLE_OVERRIDE'), 'LIVE default tree must keep visibility:visible child');
      assert.ok(contentView.text.includes('LIVE_VISIBLE_OVERRIDE'), 'LIVE content view must keep visibility:visible child');
      assert.ok(defaultTree.text.includes('合法关闭按钮'), 'LIVE default tree must keep legitimate aria-label');
      assert.equal(contentView.meta.viewMode, 'content');
      assert.equal(contentView.meta.v7.coverage.scope, 'content');
      await lane.run('close_window', { browserTab: tabKey });
    });

    await test('LIVE Firefox R3-05: batchState reads live state, locate returns BROWSER_BIDI_UNSUPPORTED, scroll_until matches and hard-stops on location.replace & pushState', async () => {
      // 1. batchState + honest BROWSER_BIDI_UNSUPPORTED + normal scroll_until match
      const t1 = (await lane.run('set_value', { elementId: 'new-tab', value: `${baseUrl}/scroll-normal` })).meta.opened.id;
      const bs = await lane.batchState({ browserTab: t1 });
      assert.equal(bs.backend, 'bidi');
      assert.equal(bs.url, `${baseUrl}/scroll-normal`);
      assert.equal(bs.title, 'Scroll Normal');
      assert.ok(bs.docInstanceId);

      await assert.rejects(
        lane.run('locate', { browserTab: t1, locator: { text: '底部目标按钮' } }),
        err => err instanceof BrowserActionError && err.code === 'BROWSER_BIDI_UNSUPPORTED' && err.v7.dispatch === 'not_sent',
      );

      const scrollMatch = await lane.run('scroll_until', { browserTab: t1, find: { text: '底部目标按钮', controlType: 'button' }, maxScrolls: 6, deltaY: 500 });
      assert.equal(scrollMatch.meta.matched, true);
      assert.equal(scrollMatch.meta.rowId, 'row-target-99');
      assert.ok(scrollMatch.meta.scrollsPerformed >= 1);
      await lane.run('close_window', { browserTab: t1 });

      // 2. scroll_until hard-stops on location.replace
      const t2 = (await lane.run('set_value', { elementId: 'new-tab', value: `${baseUrl}/scroll-replace` })).meta.opened.id;
      const rep = await lane.run('scroll_until', { browserTab: t2, find: { text: '底部目标按钮' }, maxScrolls: 6, deltaY: 500 });
      assert.equal(rep.meta.matched, false);
      assert.equal(rep.meta.pageChanged, true);
      assert.equal(rep.meta.navigated, true);
      assert.equal(rep.meta.reason, 'page_changed_during_scroll');
      assert.equal(rep.meta.elementId, null);
      await lane.run('close_window', { browserTab: t2 });

      // 3. scroll_until hard-stops on history.pushState
      const t3 = (await lane.run('set_value', { elementId: 'new-tab', value: `${baseUrl}/scroll-pushstate` })).meta.opened.id;
      const ps = await lane.run('scroll_until', { browserTab: t3, find: { text: '底部目标按钮' }, maxScrolls: 6, deltaY: 500 });
      assert.equal(ps.meta.matched, false);
      assert.equal(ps.meta.pageChanged, true);
      assert.equal(ps.meta.navigated, true);
      assert.equal(ps.meta.reason, 'page_changed_during_scroll');
      assert.equal(ps.meta.elementId, null);
      await lane.run('close_window', { browserTab: t3 });
    });

    console.log(JSON.stringify({ liveGecko: 'passed', totalPassed: passed }));
  } finally {
    await lane?.shutdown().catch(() => {});
    if (server) await new Promise(resolve => server.close(() => resolve()));
    rmSync(tempRoot, { recursive: true, force: true });
    assert.equal(existsSync(tempRoot), false, 'temporary Firefox profile directory must be fully cleaned up');
  }
}
