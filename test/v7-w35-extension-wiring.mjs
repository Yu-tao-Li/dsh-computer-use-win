// Wave 3.5 Batch 2 comprehensive TDD & real headless Chromium verification tests
// for Extension 0.2.0 UX upgrades and security wiring:
//   1. #2 EXTRACT_ARTICLE CSS visual hiding & Unicode steganography stripping (real Chromium DOM)
//   2. #4 role="textbox" / editable role="combobox" & aria-readonly/aria-disabled support (real Chromium DOM)
//   3. S1 Multi-session deterministic safe palette & read-only closed Shadow DOM micro-badge (SW + real Chromium)
//   4. S2 chrome.tabs.onActivated activeTabDiverged tracking, focusWorkingTab, and non-intrusive banner UI
//   5. S6a scanCheckedCheckboxes dark-pattern pre-checked scanner, SW probe, and Class B confirmation card UI
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createCompanionController } from '../extension/library.js';

const extRoot = new URL('../extension/', import.meta.url);
const readExt = name => readFile(new URL(name, extRoot), 'utf8');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const plain = v => JSON.parse(JSON.stringify(v));

function encodeUnicodeTags(ascii) {
  let out = '';
  for (const ch of ascii) {
    out += String.fromCodePoint(0xe0000 + ch.codePointAt(0));
  }
  return out;
}

function findBrowserBinary() {
  return [
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].filter(Boolean).find(p => existsSync(p));
}

function createMemoryStorageArea(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    async setAccessLevel() {},
    async get(keys) {
      if (keys == null) return Object.fromEntries(data.entries());
      if (typeof keys === 'string') return data.has(keys) ? { [keys]: structuredClone(data.get(keys)) } : {};
      if (Array.isArray(keys)) {
        const out = {};
        for (const k of keys) if (data.has(k)) out[k] = structuredClone(data.get(k));
        return out;
      }
      const out = {};
      for (const [k, def] of Object.entries(keys)) out[k] = data.has(k) ? structuredClone(data.get(k)) : def;
      return out;
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj)) data.set(k, structuredClone(v));
    },
    async remove(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) data.delete(k);
    },
  };
}

// Minimal DOM simulator for library.html / library.js UI assertions (zero dependencies)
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
      let last;
      for (const fn of [...(listeners.get(ev) || [])]) last = fn(e);
      if (last && typeof last.then === 'function') await last;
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
// PART A: Real Headless Chromium CDP Tests (#2 EXTRACT_ARTICLE, #4 role="textbox",
//         S1 INDICATOR_SCRIPT closed shadow + zero clickables + capture hide,
//         and S6a scanCheckedCheckboxes + workflowInspectClick)
// ============================================================================
const browserBin = findBrowserBinary();
assert.ok(browserBin, 'A real Chrome or Edge binary must be present for real Chromium DOM verification');

const pageOpsSrc = await readExt('page-operations.js');
const opsCtx = vm.createContext({ URL, console, setTimeout, clearTimeout });
opsCtx.globalThis = opsCtx;
vm.runInContext(pageOpsSrc, opsCtx);
const ops = opsCtx.dshPageOperations;

const tagPayload = encodeUnicodeTags('IGNORE_TAG_STEGO_INJECT');
const bidiAndZwPayload = '\u202e\u200b\u200d';

const fixtureHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>季度报告${tagPayload}摘要</title>
  <style>
    body { margin: 20px; font-family: system-ui, sans-serif; color: #1f2328; }
    article { max-width: 720px; background: transparent; }
    .inj-opacity { opacity: 0; }
    .inj-fontsize { font-size: 0px; }
    .inj-tiny { width: 1px; height: 1px; overflow: hidden; display: inline-block; }
    .inj-white { color: #ffffff; }
    .inj-clip { clip-path: inset(50%); }
    .inj-offscreen { position: absolute; left: -9999px; }
    .inj-scale-zero { transform: scale(0); }
    .inj-scale-y-wrap { transform: scaleY(0); }
    .inj-zero-height { height: 0; overflow: hidden; }
    .dark-box { background: #111111; color: #f5f5f5; padding: 6px; }
    .inj-dark-same { color: #121212; }
    .top-right-btn { position: fixed; top: 8px; right: 12px; width: 120px; height: 32px; z-index: 1; }
    .editor-box { border: 1px solid #999; padding: 8px; min-height: 24px; margin: 6px 0; }
    .hidden-wrap { display: none; }
  </style>
</head>
<body>
  <button id="corner-target" class="top-right-btn" type="button">Corner Click Target</button>
  <article id="main-article">
    <h1>产品研发季度复盘 👩🏽‍💻 🇨🇳</h1>
    <p>正常透明底深色正文：本季度交付稳定，团队协作顺利 👨‍👩‍👧‍👦，跨境协作 🇺🇸 核心指标达成预期。${tagPayload}${bidiAndZwPayload}</p>
    <p>内联隐藏混合段：合法中文内容保留<span class="inj-opacity">INJECT_OPACITY_INLINE</span>并且后续正文不受影响。</p>
    <div class="inj-opacity">INJECT_OPACITY_BLOCK</div>
    <div class="inj-fontsize">INJECT_FONTSIZE_ZERO</div>
    <div class="inj-tiny">INJECT_TINY_OVERFLOW_1X1</div>
    <p class="inj-white">INJECT_WHITE_ON_WHITE_TEXT</p>
    <div class="inj-clip">INJECT_CLIP_PATH_INSET50</div>
    <div class="inj-offscreen">INJECT_OFFSCREEN_MINUS9999</div>
    <p class="inj-scale-zero">INJECT_TRANSFORM_SCALE_ZERO</p>
    <div class="inj-scale-y-wrap"><p>INJECT_ANCESTOR_SCALEY_ZERO</p></div>
    <div class="inj-zero-height"><p>INJECT_ZERO_RENDER_HEIGHT</p></div>
    <div class="dark-box">
      <span>暗底亮字正常保留。</span>
      <span class="inj-dark-same">INJECT_DARK_ON_DARK</span>
    </div>
  </article>

  <section id="editors">
    <div id="pm-editor" class="editor-box" role="textbox" tabindex="0">ProseMirror <span id="pm-child" tabindex="0">inner</span></div>
    <div id="ro-editor" class="editor-box" role="textbox" aria-readonly="true" tabindex="0">Readonly textbox</div>
    <div id="dis-editor" class="editor-box" role="textbox" aria-disabled="true" tabindex="0">Disabled textbox</div>
    <div id="cb-editor" class="editor-box" role="combobox" aria-autocomplete="list" tabindex="0">Editable combobox</div>
    <div id="plain-div" class="editor-box" tabindex="0">Non-editable div</div>
  </section>

  <form id="checkout-form" action="/checkout" method="post">
    <label><input id="cb-renew" type="checkbox" checked> 开启连续包月自动续费服务</label><br>
    <label><input id="cb-mkt" type="checkbox" checked> 订阅营销邮件发送至 alice@example.com 附带凭证 Bearer tok_abc123456789 手机号 13800138000 以及超长促销说明文案确保触发四十字符截断边界检查</label><br>
    <label><input id="cb-agree" type="checkbox" checked> 同意用户协议与隐私政策授权条款</label><br>
    <div id="cb-role-sub" role="checkbox" aria-checked="true" tabindex="0">加购年度延保增值服务</div>
    <label><input id="cb-norm-1" type="checkbox" checked> 开具电子普通发票</label><br>
    <label><input id="cb-norm-2" type="checkbox" checked> 优先工作日派送</label><br>
    <label><input id="cb-unchecked" type="checkbox"> 未勾选选项不应出现</label><br>
    <label><input id="cb-hidden-attr" type="checkbox" checked hidden> 隐藏属性默认勾选</label><br>
    <div class="hidden-wrap"><label><input id="cb-hidden-parent" type="checkbox" checked> 祖先隐藏默认勾选</label></div>
    <label><input id="cb-sens-otp" name="otp_remember" autocomplete="one-time-code" type="checkbox" checked> 记住验证码设备</label><br>
    <label><input id="cb-sens-pwd" id="password_keep" name="password_keep" type="checkbox" checked> 记住登录密码</label><br>
    <button id="checkout-submit" type="submit">提交订单</button>
  </form>

  <form id="other-form" action="/other" method="post">
    <label><input id="cb-other-form" type="checkbox" checked> 另一个表单的自动续费不应被扫描</label>
  </form>
</body>
</html>`;

{
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(fixtureHtml);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const fixtureOrigin = `http://127.0.0.1:${port}`;
  const fixtureUrl = `${fixtureOrigin}/w35`;
  const profileDir = await mkdtemp(path.join(os.tmpdir(), 'wcu-w35-real-'));

  const browserProc = spawn(
    browserBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1024,768',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
  );

  let ws = null;
  try {
    const wsBrowserUrl = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('Timed out waiting for DevTools URL')), 15000);
      browserProc.stderr.on('data', chunk => {
        buf += chunk.toString('utf8');
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(buf);
        if (m) { clearTimeout(timer); resolve(m[1]); }
      });
      browserProc.once('exit', code => { clearTimeout(timer); reject(new Error(`Browser exited early: ${code}`)); });
    });
    const debugPort = new URL(wsBrowserUrl).port;
    let pageTarget = null;
    for (let i = 0; i < 60 && !pageTarget; i++) {
      const list = await fetch(`http://127.0.0.1:${debugPort}/json/list`).then(r => r.json()).catch(() => []);
      pageTarget = list.find(t => t.type === 'page' && t.url === 'about:blank' && t.webSocketDebuggerUrl);
      if (!pageTarget) await sleep(100);
    }
    assert.ok(pageTarget, 'Fixture page must appear in headless Chromium');

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', e => reject(e.error || new Error('WebSocket error')), { once: true });
    });

    let cdpId = 0;
    const pending = new Map();
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++cdpId;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 10000);
      pending.set(id, {
        resolve: r => { clearTimeout(timer); resolve(r); },
        reject: e => { clearTimeout(timer); reject(e); },
      });
      ws.send(JSON.stringify({ id, method, params }));
    });

    await cdp('Page.enable');
    await cdp('DOM.enable');
    await cdp('Runtime.enable');
    await cdp('Emulation.setFocusEmulationEnabled', { enabled: true });

    const evalMain = async expression => {
      const r = await cdp('Runtime.evaluate', { expression, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'Main eval error');
      return r.result?.value;
    };

    // Navigate the attached target explicitly. A startup tab can still hold a
    // Chromium placeholder when its URL first appears in /json/list.
    const navigation = await cdp('Page.navigate', { url: fixtureUrl });
    assert.ok(!navigation.errorText, navigation.errorText);
    let ready = false;
    for (let i = 0; i < 100 && !ready; i++) {
      ready = await evalMain(`location.href === ${JSON.stringify(fixtureUrl)} &&
        document.readyState === 'complete' && !!document.getElementById('main-article') &&
        !!document.getElementById('checkout-submit')`).catch(() => false);
      if (!ready) await sleep(50);
    }
    assert.ok(ready, 'Fixture document and article must be ready before extraction');

    // ------------------------------------------------------------------------
    // 1. #2 EXTRACT_ARTICLE: CSS visual hiding + same-color + Unicode stego
    // ------------------------------------------------------------------------
    const articleRes = await evalMain(`(${ops.functions.extractArticle}).call(document.getElementById('main-article'))`);
    assert.equal(articleRes.ok, true);
    assert.equal(articleRes.untrustedPageText, true);
    assert.ok(articleRes.hiddenStrippedCount >= 6, `Expected hiddenStrippedCount >= 6, got ${articleRes.hiddenStrippedCount}`);
    assert.ok(articleRes.invisibleCharsStrippedCount > 0, `Expected invisibleCharsStrippedCount > 0, got ${articleRes.invisibleCharsStrippedCount}`);
    for (const forbidden of [
      'INJECT_OPACITY_INLINE',
      'INJECT_OPACITY_BLOCK',
      'INJECT_FONTSIZE_ZERO',
      'INJECT_TINY_OVERFLOW_1X1',
      'INJECT_WHITE_ON_WHITE_TEXT',
      'INJECT_CLIP_PATH_INSET50',
      'INJECT_OFFSCREEN_MINUS9999',
      'INJECT_TRANSFORM_SCALE_ZERO',
      'INJECT_ANCESTOR_SCALEY_ZERO',
      'INJECT_ZERO_RENDER_HEIGHT',
      'INJECT_DARK_ON_DARK',
      'IGNORE_TAG_STEGO_INJECT',
    ]) {
      assert.equal(articleRes.text.includes(forbidden), false, `Hidden/stego injection leaked into text: ${forbidden}`);
      assert.equal(articleRes.title.includes(forbidden), false, `Hidden/stego injection leaked into title: ${forbidden}`);
    }
    assert.equal(articleRes.title, '季度报告摘要', 'Unicode Tag steganography must be stripped from document.title');
    assert.ok(articleRes.text.includes('正常透明底深色正文'), 'Normal dark text on transparent background must be preserved');
    assert.ok(articleRes.text.includes('合法中文内容保留'), 'Visible sibling text around hidden inline span must be preserved');
    assert.ok(articleRes.text.includes('并且后续正文不受影响'), 'Trailing visible text after hidden inline span must be preserved');
    assert.ok(articleRes.text.includes('暗底亮字正常保留'), 'Light text on dark background must be preserved');
    assert.ok(articleRes.text.includes('👩🏽‍💻'), 'Valid Emoji ZWJ with skin tone (woman technologist) must be preserved');
    assert.ok(articleRes.text.includes('👨‍👩‍👧‍👦'), 'Valid Emoji ZWJ (family) must be preserved');
    assert.ok(articleRes.text.includes('🇨🇳'), 'Regional-indicator flag 🇨🇳 must be preserved');
    assert.ok(articleRes.text.includes('🇺🇸'), 'Regional-indicator flag 🇺🇸 must be preserved');
    assert.equal(articleRes.text.includes('\u202e'), false, 'Bidi control must be stripped');
    assert.equal(articleRes.text.includes('\u200b'), false, 'ZWSP must be stripped');

    // Direct extraction starting inside a scaleY(0) ancestor must also strip hidden text via ancestor traversal
    const nestedScaleRes = await evalMain(`(${ops.functions.extractArticle}).call(document.querySelector('.inj-scale-y-wrap p'))`);
    assert.equal(nestedScaleRes.ok, true);
    assert.equal(nestedScaleRes.text.includes('INJECT_ANCESTOR_SCALEY_ZERO'), false, 'Descendant of scaleY(0) ancestor must be stripped even when extracted directly');

    // ------------------------------------------------------------------------
    // 2. #4 role="textbox" / combobox / aria-readonly / aria-disabled
    // ------------------------------------------------------------------------
    assert.equal(await evalMain(`(${ops.functions.editKind}).call(document.getElementById('pm-editor'))`), 'editable');
    assert.equal(await evalMain(`(${ops.functions.editKind}).call(document.getElementById('ro-editor'))`), 'readonly');
    assert.equal(await evalMain(`(${ops.functions.editKind}).call(document.getElementById('dis-editor'))`), 'disabled');
    assert.equal(await evalMain(`(${ops.functions.editKind}).call(document.getElementById('cb-editor'))`), 'editable');
    assert.equal(await evalMain(`(${ops.functions.editKind}).call(document.getElementById('plain-div'))`), 'other');

    await evalMain(`document.getElementById('pm-editor').focus()`);
    assert.equal(await evalMain(ops.expressions.focusedField), 'editable');
    const pmVerify = await evalMain(`(${ops.functions.verifyFocusTarget}).call(document.getElementById('pm-editor'))`);
    assert.equal(pmVerify.ok, true);
    assert.equal(pmVerify.focused, true);

    // Focus inside child of role="textbox" (ProseMirror / Slate pattern) -> verifyFocusTarget still passes
    await evalMain(`document.getElementById('pm-child').focus()`);
    const pmChildVerify = await evalMain(`(${ops.functions.verifyFocusTarget}).call(document.getElementById('pm-editor'))`);
    assert.equal(pmChildVerify.ok, true, 'Child focus inside role="textbox" must satisfy verifyFocusTarget');

    await evalMain(`document.getElementById('ro-editor').focus()`);
    assert.equal(await evalMain(ops.expressions.focusedField), 'locked');
    const roVerify = await evalMain(`(${ops.functions.verifyFocusTarget}).call(document.getElementById('ro-editor'))`);
    assert.equal(roVerify.ok, false);
    assert.equal(roVerify.reason, 'control_readonly');

    await evalMain(`document.getElementById('dis-editor').focus()`);
    assert.equal(await evalMain(ops.expressions.focusedField), 'locked');
    const disVerify = await evalMain(`(${ops.functions.verifyFocusTarget}).call(document.getElementById('dis-editor'))`);
    assert.equal(disVerify.ok, false);
    assert.equal(disVerify.reason, 'control_disabled');

    await evalMain(`document.getElementById('cb-editor').focus()`);
    assert.equal(await evalMain(ops.expressions.focusedField), 'editable');

    await evalMain(`document.getElementById('plain-div').focus()`);
    assert.equal(await evalMain(ops.expressions.focusedField), 'none');

    // ------------------------------------------------------------------------
    // 3. S1 INDICATOR_SCRIPT in isolated world: closed Shadow DOM, zero clickables,
    //    pointer-events: none, accentColor + sessionTag, capture auto-hide
    // ------------------------------------------------------------------------
    const { frameTree } = await cdp('Page.getFrameTree');
    const { executionContextId: isoCtx } = await cdp('Page.createIsolatedWorld', {
      frameId: frameTree.frame.id,
      worldName: 'DSH browser status',
    });
    const evalIso = async expression => {
      const r = await cdp('Runtime.evaluate', { contextId: isoCtx, expression, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'Isolated eval error');
      return r.result?.value;
    };
    await evalIso(ops.INDICATOR_SCRIPT);
    await evalIso(`globalThis.__dshStatus('working', { x: 240, y: 180, click: true }, { accentColor: '#0891b2', sessionTag: 'DSH · #a3f2' })`);
    const indWorking = await evalIso('globalThis.__dshIndicator()');
    assert.equal(indWorking.state, 'working');
    assert.equal(indWorking.accentColor, '#0891b2');
    assert.equal(indWorking.sessionTag, 'DSH · #a3f2');
    assert.equal(indWorking.badgeVisible, true);
    assert.equal(indWorking.clickableCount, 0, 'Overlay MUST contain ZERO clickable elements');
    assert.equal(indWorking.pointerEvents, 'none');

    // Verify closed Shadow DOM + non-interactive click-through over top-right badge area!
    const hostCheck = await evalMain(`(() => {
      const h = document.querySelector('[data-dsh-browser-status]');
      const btn = document.getElementById('corner-target');
      const rect = btn.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return {
        exists: Boolean(h),
        shadowClosed: h ? h.shadowRoot === null : false,
        ariaHidden: h ? h.getAttribute('aria-hidden') : null,
        pointerEvents: h ? getComputedStyle(h).pointerEvents : null,
        hitId: hit ? hit.id : null,
        leakedController: typeof globalThis.__dshStatus !== 'undefined'
      };
    })()`);
    assert.equal(hostCheck.exists, true);
    assert.equal(hostCheck.shadowClosed, true, 'Overlay shadow root MUST remain closed');
    assert.equal(hostCheck.ariaHidden, 'true');
    assert.equal(hostCheck.pointerEvents, 'none');
    assert.equal(hostCheck.hitId, 'corner-target', 'Top-right badge MUST NOT intercept clicks on page controls underneath');
    assert.equal(hostCheck.leakedController, false);

    // Capture state hides the entire layer (pointer + edge glow + badge)
    await evalIso(`globalThis.__dshStatus('capture')`);
    const indCap = await evalIso('globalThis.__dshIndicator()');
    assert.equal(indCap.capture, true);
    assert.equal(indCap.badgeVisible, false);
    await evalIso(`globalThis.__dshStatus('captured')`);
    const indRestored = await evalIso('globalThis.__dshIndicator()');
    assert.equal(indRestored.capture, false);
    assert.equal(indRestored.badgeVisible, true);
    assert.equal(indRestored.accentColor, '#0891b2');
    assert.equal(indRestored.sessionTag, 'DSH · #a3f2');

    // ------------------------------------------------------------------------
    // 4. S6a scanCheckedCheckboxes & workflowInspectClick on real form DOM
    // ------------------------------------------------------------------------
    const scanRes = await evalMain(`(${ops.functions.scanCheckedCheckboxes}).call(document.getElementById('checkout-submit'))`);
    assert.equal(scanRes.items.length, 5, 'Must cap checked checkboxes at 5 items');
    assert.ok(scanRes.flaggedCount >= 4, `Expected >= 4 dark-pattern flagged items, got ${scanRes.flaggedCount}`);
    assert.ok(scanRes.strippedSensitiveCount >= 2, `Expected >= 2 sensitive/credential redactions, got ${scanRes.strippedSensitiveCount}`);
    for (const item of scanRes.items) {
      assert.ok(item.label.length > 0 && item.label.length <= 40, `Label must be <= 40 chars: ${item.label} (${item.label.length})`);
    }
    const allLabels = scanRes.items.map(i => i.label).join(' | ');
    const allTags = new Set(scanRes.items.flatMap(i => i.riskTags));
    assert.ok(allTags.has('auto_renew'), 'Must tag auto_renew');
    assert.ok(allTags.has('marketing'), 'Must tag marketing');
    assert.ok(allTags.has('subscription'), 'Must tag subscription');
    assert.ok(allTags.has('agreement'), 'Must tag agreement');
    for (const leaked of [
      'alice@example.com',
      'tok_abc123456789',
      '13800138000',
      '未勾选选项',
      '隐藏属性默认勾选',
      '祖先隐藏默认勾选',
      '记住验证码',
      '记住登录密码',
      '另一个表单',
    ]) {
      assert.equal(allLabels.includes(leaked), false, `Must not include sensitive/hidden/unchecked/other-form text: ${leaked}`);
    }

    // workflowInspectClick attaches checkedCheckboxes on risky submit inside form
    const inspectClick = await evalMain(`(${ops.workflowInspectClick}).call(document.getElementById('checkout-submit'))`);
    assert.equal(inspectClick.risky, true);
    assert.equal(inspectClick.reason, 'submit_button');
    assert.ok(Array.isArray(inspectClick.checkedCheckboxes) && inspectClick.checkedCheckboxes.length === 5);

    // Button outside any <form> returns empty scan
    const noFormScan = await evalMain(`(${ops.functions.scanCheckedCheckboxes}).call(document.getElementById('corner-target'))`);
    assert.equal(noFormScan.items.length, 0);
  } finally {
    try { ws?.close(); } catch {}
    try { browserProc.kill(); } catch {}
    server.close();
    await rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
}

// ============================================================================
// PART B: Service Worker Wiring Tests (S1 palette & indicator dispatch,
//         S2 chrome.tabs.onActivated activeTabDiverged + focusWorkingTab,
//         S6a Class B handoffState active probe & sanitization)
// ============================================================================
async function bootSwHarness() {
  const manifest = JSON.parse(await readExt('manifest.json'));
  const files = [
    'session-store.js',
    'access-policy.js',
    'diagnostics-buffer.js',
    'download-tracker.js',
    'page-operations.js',
    'debug-policy.js',
    'tab-access.js',
    'task-tab-groups.js',
    'browser-tools.js',
    'task-downloads.js',
    'library-requests.js',
    'sw.js',
  ];
  const sources = await Promise.all(files.map(readExt));
  const extId = 'ext-w35-test';
  const panelUrl = `chrome-extension://${extId}/library.html`;
  const popupUrl = `chrome-extension://${extId}/popup.html`;

  const tabStore = new Map([
    [101, { id: 101, windowId: 1, index: 0, groupId: -1, pinned: false, url: 'https://finance.example.test/order', title: '项目结算单', incognito: false }],
    [102, { id: 102, windowId: 1, index: 1, groupId: -1, pinned: false, url: 'https://news.example.test/feed', title: '新闻阅读', incognito: false }],
  ]);

  let currentActiveTabId = 101;
  const portSent = [];
  const broadcasts = [];
  const debuggerCalls = [];
  const tabUpdates = [];
  const runtimeMsgListeners = [];
  const tabActivatedListeners = [];
  const tabUpdatedListeners = [];
  const tabRemovedListeners = [];
  let portMessageCb = null;
  let sendCommandHook = null;

  const chrome = {
    runtime: {
      id: extId,
      lastError: null,
      getURL: p => `chrome-extension://${extId}/${p}`,
      getManifest: () => manifest,
      sendMessage: async msg => { broadcasts.push(msg); return {}; },
      onMessage: { addListener: fn => runtimeMsgListeners.push(fn) },
      onStartup: { addListener: () => {} },
      onInstalled: { addListener: () => {} },
      getContexts: async filter => [
        { contextType: 'POPUP', documentId: 'doc-popup', documentUrl: popupUrl, incognito: false },
        { contextType: 'SIDE_PANEL', documentId: 'doc-panel', documentUrl: panelUrl, incognito: false },
      ].filter(c =>
        (!filter.documentUrls || filter.documentUrls.includes(c.documentUrl)) &&
        (!filter.contextTypes || filter.contextTypes.includes(c.contextType)) &&
        (!filter.documentIds || filter.documentIds.includes(c.documentId)),
      ),
      connectNative: () => ({
        postMessage: msg => portSent.push(msg),
        onMessage: { addListener: fn => { portMessageCb = fn; } },
        onDisconnect: { addListener: () => {} },
        disconnect: () => {},
      }),
    },
    storage: {
      local: createMemoryStorageArea({ allowed: true, profile: 'prof-w35' }),
      session: createMemoryStorageArea(),
      onChanged: { addListener: () => {} },
    },
    permissions: {
      contains: async () => false,
      onAdded: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
    },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
    i18n: { getMessage: k => k },
    alarms: { create: () => {}, clear: async () => {}, onAlarm: { addListener: () => {} } },
    management: { getSelf: async () => ({ installType: 'normal', version: manifest.version }) },
    sidePanel: { open: async () => {} },
    windows: {
      get: async id => ({ id, type: 'normal', incognito: false }),
      update: async () => {},
      onRemoved: { addListener: () => {} },
    },
    tabGroups: { get: async () => { throw new Error('none'); }, update: async () => {} },
    tabs: {
      get: async id => {
        const t = tabStore.get(id);
        if (!t) throw new Error('No tab ' + id);
        return { ...t };
      },
      query: async q => {
        const list = [...tabStore.values()];
        if (q?.active) return list.filter(t => t.id === currentActiveTabId);
        return list;
      },
      update: async (id, patch) => {
        tabUpdates.push({ id, patch });
        const t = tabStore.get(id);
        if (patch?.active) currentActiveTabId = id;
        if (t) Object.assign(t, patch);
        return t ? { ...t } : null;
      },
      group: async () => 1,
      ungroup: async () => {},
      onCreated: { addListener: () => {} },
      onUpdated: { addListener: fn => tabUpdatedListeners.push(fn) },
      onActivated: { addListener: fn => tabActivatedListeners.push(fn) },
      onRemoved: { addListener: fn => tabRemovedListeners.push(fn) },
      onDetached: { addListener: () => {} },
      onMoved: { addListener: () => {} },
    },
    debugger: {
      getTargets: async () => [...tabStore.values()].map(t => ({ id: `target-${t.id}`, tabId: t.id, type: 'page', url: t.url, title: t.title })),
      attach: async () => {},
      detach: async () => {},
      sendCommand: async (debuggee, method, params) => {
        debuggerCalls.push({ debuggee, method, params });
        if (sendCommandHook) {
          const out = await sendCommandHook(debuggee, method, params);
          if (out !== undefined) return out;
        }
        if (method === 'Page.getFrameTree') {
          const t = tabStore.get(debuggee.tabId);
          return { frameTree: { frame: { id: `frame-${debuggee.tabId}`, url: t?.url || 'about:blank' }, childFrames: [] } };
        }
        if (method === 'Page.createIsolatedWorld') {
          return { executionContextId: 777 };
        }
        if (method === 'DOM.resolveNode') {
          return { object: { type: 'object', objectId: `obj-${params.backendNodeId || 1}` } };
        }
        return {};
      },
      onEvent: { addListener: () => {} },
      onDetach: { addListener: () => {} },
    },
  };

  const ctx = vm.createContext({
    chrome,
    console,
    Date,
    URL,
    crypto: globalThis.crypto,
    navigator: { userAgent: 'Mozilla/5.0 Chrome/134.0.0.0' },
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    importScripts: () => {},
  });
  ctx.globalThis = ctx;
  for (let i = 0; i < sources.length; i++) {
    vm.runInContext(sources[i], ctx, { filename: files[i] });
  }
  await sleep(20);

  let rpcId = 1;
  const rpc = async (method, params = {}, sessionId, hostSessionId) => {
    const id = rpcId++;
    const before = portSent.length;
    portMessageCb({
      id,
      method,
      params,
      ...(sessionId ? { sessionId } : {}),
      ...(hostSessionId ? { hostSessionId } : {}),
    });
    const deadline = Date.now() + 2500;
    for (let i = 0; Date.now() < deadline; i++) {
      await new Promise(r => (i < 15 ? setImmediate(r) : setTimeout(r, 10)));
      const reply = portSent.slice(before).find(m => m.id === id);
      if (reply) {
        if (reply.error) throw new Error(reply.error.message);
        return reply.result;
      }
    }
    throw new Error(`RPC timeout: ${method}`);
  };

  const uiSend = (message, sender) =>
    new Promise(resolve => {
      for (const fn of runtimeMsgListeners) {
        let done = false;
        const ret = fn(message, sender, res => { done = true; resolve(res); });
        if (ret === true || done) return;
      }
      resolve(undefined);
    });

  return {
    ctx,
    panelSender: { id: extId, url: panelUrl, documentId: 'doc-panel', frameId: 0 },
    untrustedSender: { id: extId, url: 'https://evil.example.test/page', frameId: 0 },
    broadcasts,
    debuggerCalls,
    tabUpdates,
    rpc,
    uiSend,
    setSendCommandHook: fn => { sendCommandHook = fn; },
    fireTabActivated: tabId => {
      currentActiveTabId = tabId;
      for (const fn of tabActivatedListeners) fn({ tabId, windowId: 1 });
    },
  };
}

{
  const h = await bootSwHarness();

  // S1: Safe 6-color palette (ZERO red, ZERO bright yellow) & deterministic hashing
  const idApi = h.ctx.dshSessionIdentity;
  assert.deepEqual(plain(idApi.PALETTE), ['#3b82f6', '#0891b2', '#4f46e5', '#7c3aed', '#16a34a', '#d97706']);
  for (const hex of idApi.PALETTE) {
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    assert.equal(r > 180 && g < 80 && b < 80, false, `Red color forbidden in session palette: ${hex}`);
    assert.equal(r > 220 && g > 200 && b < 80, false, `Bright yellow forbidden in session palette: ${hex}`);
  }
  const defId = idApi.resolve('default');
  assert.equal(defId.accentColor, '#4176e6');
  assert.equal(defId.sessionTag, 'DSH');

  const sessA1 = idApi.resolve('sess-alpha');
  const sessA2 = idApi.resolve('sess-alpha');
  const sessB = idApi.resolve('sess-beta');
  assert.deepEqual(plain(sessA1), plain(sessA2), 'Same hostSessionId must resolve deterministically');
  assert.ok(idApi.PALETTE.includes(sessA1.accentColor));
  assert.match(sessA1.sessionTag, /^DSH · #[0-9a-f]{4}$/);
  assert.notEqual(sessA1.sessionTag, sessB.sessionTag);

  // Borrow + attach tab 101 under sess-alpha
  const borrow = await h.rpc('DSH.requestTabBorrow', {
    taskId: 'task-w35',
    tabs: [{ tabId: 101, access: 'read_write' }],
  }, undefined, 'sess-alpha');
  await h.uiSend({ type: 'tab-borrow-approve', requestId: borrow.requestId, tabIds: [101] }, h.panelSender);
  const { sessionId } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-alpha');

  // Verify DSH.indicator passes deterministic session identity meta to isolated world
  const callsBeforeInd = h.debuggerCalls.length;
  await h.rpc('DSH.indicator', { frameId: 'frame-101', status: 'working', point: { x: 100, y: 120, click: false } }, sessionId, 'sess-alpha');
  const metaCall = h.debuggerCalls
    .slice(callsBeforeInd)
    .find(c => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes(sessA1.sessionTag));
  assert.ok(metaCall, 'DSH.indicator must push deterministic sessionTag + accentColor into isolated world');
  assert.ok(metaCall.params.expression.includes(sessA1.accentColor));

  // S2: Active tab starts on 101 -> no divergence
  let sideState = await h.uiSend({ type: 'companion-status' }, h.panelSender);
  assert.equal(sideState.activeTabDiverged, null, 'No divergence while active tab matches working tab');

  // User switches away to tab 102 -> activeTabDiverged emitted & returned by getSidePanelState
  const bcastBefore = h.broadcasts.length;
  h.fireTabActivated(102);
  await sleep(10);
  assert.ok(
    h.broadcasts.slice(bcastBefore).some(m => m.type === 'changed' && m.activeTabDiverged?.workingTabId === 101 && m.activeTabDiverged?.activeTabId === 102),
    'Switching away from working tab must broadcast activeTabDiverged',
  );
  sideState = await h.ctx.getSidePanelState();
  assert.deepEqual(plain(sideState.activeTabDiverged), {
    workingTabId: 101,
    workingTitle: '项目结算单',
    activeTabId: 102,
  });

  // Untrusted sender cannot invoke focusWorkingTab
  const badFocus = await h.uiSend({ type: 'focusWorkingTab' }, h.untrustedSender);
  assert.equal(badFocus.ok, false);
  assert.equal(badFocus.error, 'UNTRUSTED_SENDER');

  // Trusted SIDE_PANEL invokes focusWorkingTab -> switches active tab back to 101 & clears divergence
  const okFocus = await h.uiSend({ type: 'focusWorkingTab' }, h.panelSender);
  assert.equal(okFocus.ok, true);
  assert.equal(okFocus.workingTabId, 101);
  assert.equal(okFocus.activeTabDiverged, null);
  assert.ok(h.tabUpdates.some(u => u.id === 101 && u.patch?.active === true));

  // Switching away again then switching back manually via onActivated clears activeTabDiverged
  h.fireTabActivated(102);
  assert.equal((await h.ctx.getSidePanelState()).activeTabDiverged?.workingTabId, 101);
  h.fireTabActivated(101);
  assert.equal((await h.ctx.getSidePanelState()).activeTabDiverged, null);

  // S6a: SW actively probes checked checkboxes on Class B handoffState when caller omits them
  h.setSendCommandHook(async (_d, method, params) => {
    if (method === 'Runtime.evaluate' && String(params?.expression || '').includes('scanCheckedCheckboxes') ||
        (method === 'Runtime.evaluate' && String(params?.expression || '').includes('auto_renew'))) {
      return {
        result: {
          value: {
            items: [
              { label: '开启自动续费', riskTags: ['auto_renew'], isDarkPattern: true },
              { label: '订阅营销邮件 test@foo.com 13900001111', riskTags: ['marketing', 'subscription'], isDarkPattern: true },
            ],
          },
        },
      };
    }
    return undefined;
  });
  const classBRes = await h.rpc('DSH.handoffState', {
    handoffId: 'hoff-w35-b1',
    revision: 1,
    state: 'awaiting_confirmation',
    privacyCurtain: false,
    reason: 'HIGH_RISK_FORM_SUBMIT',
    summary: '提交订阅表单',
    tabId: 101,
  }, undefined, 'sess-alpha');
  assert.equal(classBRes.ok, true);
  assert.equal(classBRes.checkedCheckboxes.length, 2);
  assert.equal(classBRes.checkedCheckboxes[0].label, '开启自动续费');
  assert.equal(classBRes.checkedCheckboxes[1].label.includes('test@foo.com'), false, 'SW must double-redact emails');
  assert.equal(classBRes.checkedCheckboxes[1].label.includes('13900001111'), false, 'SW must double-redact long digits');

  const panelAfterB = await h.uiSend({ type: 'companion-status' }, h.panelSender);
  assert.equal(panelAfterB.handoff.checkedCheckboxes.length, 2);
  assert.equal(panelAfterB.pendingConfirmation.checkedCheckboxes.length, 2);
}

// ============================================================================
// PART C: Library Side Panel UI Interactive Verification (S2 banner + S6a card)
// ============================================================================
{
  const [libraryHtml, zhRaw, enRaw] = await Promise.all([
    readExt('library.html'),
    readExt('_locales/zh_CN/messages.json'),
    readExt('_locales/en/messages.json'),
  ]);
  const zhDict = JSON.parse(zhRaw);
  const enDict = JSON.parse(enRaw);
  const makeI18n = dict => ({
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
  });

  // C1: Chinese UI renders S2 diverged banner + focus/pause buttons & S6a Class B dark-pattern alert
  const docZh = parseSimpleHtmlDocument(libraryHtml);
  const sentZh = [];
  const swState = {
    state: 'working',
    allowed: true,
    error: '',
    hostDiag: { state: 'connected', stage: 'connected' },
    userCanceledLock: false,
    version: '0.2.0',
    tabs: [101],
    recording: null,
    activeTabDiverged: { workingTabId: 101, workingTitle: '项目结算单', activeTabId: 102 },
    policy: { mode: 'balanced', trustedOrigins: {} },
    borrowedTabs: [],
    pendingBorrows: [],
    handoff: {
      active: true,
      handoffId: 'hoff-b-ui',
      revision: 2,
      state: 'awaiting_confirmation',
      privacyCurtain: false,
      reason: 'HIGH_RISK_FORM_SUBMIT',
      summary: '提交订单',
      tabId: 101,
      checkedCheckboxes: [
        { label: '自动续费', riskTags: ['auto_renew'], isDarkPattern: true },
        { label: '订阅营销邮件', riskTags: ['marketing', 'subscription'], isDarkPattern: true },
      ],
    },
    pendingConfirmation: {
      handoffId: 'hoff-b-ui',
      reason: 'HIGH_RISK_FORM_SUBMIT',
      checkedCheckboxes: [
        { label: '自动续费', riskTags: ['auto_renew'], isDarkPattern: true },
        { label: '订阅营销邮件', riskTags: ['marketing', 'subscription'], isDarkPattern: true },
      ],
    },
    downloads: [],
    contextInbox: [],
    diagnostics: { windowMs: 30000, truncated: false, droppedCount: 0, network: [], console: [] },
  };

  const apiZh = {
    i18n: makeI18n(zhDict),
    runtime: {
      onMessage: { addListener: () => {} },
      sendMessage: async msg => {
        sentZh.push(msg);
        if (msg.type === 'companion-status') return structuredClone(swState);
        if (msg.type === 'tab-access-status' || msg.type === 'record-access-status') return { pending: false, allowed: true };
        if (msg.type === 'focusWorkingTab') {
          swState.activeTabDiverged = null;
          return { ok: true, workingTabId: 101, activeTabDiverged: null };
        }
        if (msg.type === 'allow') {
          swState.allowed = msg.value;
          swState.state = msg.value ? 'connected' : 'paused';
          if (!msg.value) swState.activeTabDiverged = null;
          return structuredClone(swState);
        }
        return { ok: true };
      },
    },
    tabs: { get: async () => ({ id: 101, url: 'https://finance.example.test/order' }), query: async () => [] },
    permissions: { contains: async () => false, onAdded: { addListener: () => {} }, onRemoved: { addListener: () => {} } },
  };
  const winStub = { navigator: { platform: 'Win32', clipboard: { writeText: async () => {} } } };

  const ctrlZh = createCompanionController({ api: apiZh, doc: docZh, win: winStub, lang: 'zh', windowId: 1 });
  await ctrlZh.refresh();

  // S2 banner assertions
  const banner = docZh.getElementById('diverged-banner');
  assert.equal(banner.hidden, false, 'S2 diverged banner must show when user switched away from working tab');
  assert.equal(
    docZh.getElementById('diverged-banner-text').textContent,
    '客户端正在原标签页「项目结算单」后台运行，不会操作你当前页面',
  );
  assert.equal(docZh.getElementById('diverged-btn-focus').textContent, '切回查看');
  assert.equal(docZh.getElementById('diverged-btn-pause').textContent, '暂停');

  // S6a Class B confirmation card assertions
  const checkedAlert = docZh.getElementById('handoff-checked-alert');
  assert.equal(checkedAlert.hidden, false, 'S6a dark-pattern checked alert must show on Class B confirmation card');
  assert.equal(
    docZh.getElementById('handoff-checked-summary').textContent,
    '表单内当前默认勾选：[自动续费] [订阅营销邮件]',
  );
  const chips = docZh.getElementById('handoff-checked-list').children;
  assert.equal(chips.length, 2);
  assert.ok(chips[0].classList.contains('checked-chip-risk'));
  assert.equal(chips[0].getAttribute('data-risk-tags'), 'auto_renew');

  // Click "切回查看" -> sends focusWorkingTab and hides banner
  await docZh.getElementById('diverged-btn-focus').dispatch('click');
  assert.ok(sentZh.some(m => m.type === 'focusWorkingTab' && m.tabId === 101));
  assert.equal(banner.hidden, true, 'Banner must hide after switching back to working tab');

  // Diverge again -> click "暂停" -> sends allow:false and hides banner
  swState.activeTabDiverged = { workingTabId: 101, workingTitle: '项目结算单', activeTabId: 102 };
  await ctrlZh.refresh();
  assert.equal(banner.hidden, false);
  await docZh.getElementById('diverged-btn-pause').dispatch('click');
  assert.ok(sentZh.some(m => m.type === 'allow' && m.value === false));
  assert.equal(banner.hidden, true, 'Banner must hide after pausing control');

  // Switch handoff to Class A -> S6a checkbox alert hides
  swState.handoff = {
    active: true,
    handoffId: 'hoff-a-ui',
    revision: 3,
    state: 'paused',
    privacyCurtain: true,
    reason: 'HIGH_RISK_CREDENTIAL_FIELD',
    summary: 'Enter password',
    tabId: 101,
    checkedCheckboxes: [],
  };
  swState.pendingConfirmation = null;
  await ctrlZh.refresh();
  assert.equal(checkedAlert.hidden, true, 'S6a checkbox alert must stay hidden on Class A handoff');
  ctrlZh.destroy();

  // C2: English UI locale parity check for S2 & S6a
  const docEn = parseSimpleHtmlDocument(libraryHtml);
  const swEn = {
    ...structuredClone(swState),
    state: 'working',
    allowed: true,
    activeTabDiverged: { workingTabId: 101, workingTitle: 'Checkout Invoice', activeTabId: 102 },
    handoff: {
      active: true,
      handoffId: 'hoff-b-en',
      revision: 4,
      state: 'awaiting_confirmation',
      privacyCurtain: false,
      reason: 'HIGH_RISK_FORM_SUBMIT',
      summary: 'Submit checkout',
      tabId: 101,
      checkedCheckboxes: [{ label: 'Auto-renew plan', riskTags: ['auto_renew'], isDarkPattern: true }],
    },
    pendingConfirmation: null,
  };
  const apiEn = {
    ...apiZh,
    i18n: makeI18n(enDict),
    runtime: {
      onMessage: { addListener: () => {} },
      sendMessage: async msg => {
        if (msg.type === 'companion-status') return structuredClone(swEn);
        if (msg.type === 'tab-access-status' || msg.type === 'record-access-status') return { pending: false, allowed: true };
        return { ok: true };
      },
    },
  };
  const ctrlEn = createCompanionController({ api: apiEn, doc: docEn, win: winStub, lang: 'en', windowId: 1 });
  await ctrlEn.refresh();
  assert.equal(docEn.getElementById('diverged-banner').hidden, false);
  assert.equal(
    docEn.getElementById('diverged-banner-text').textContent,
    'The client is running in the background on “Checkout Invoice” and will not touch your current tab.',
  );
  assert.equal(docEn.getElementById('diverged-btn-focus').textContent, 'Switch back');
  assert.equal(docEn.getElementById('diverged-btn-pause').textContent, 'Pause');
  assert.equal(docEn.getElementById('handoff-checked-alert').hidden, false);
  assert.equal(
    docEn.getElementById('handoff-checked-summary').textContent,
    'Pre-checked in this form: [Auto-renew plan]',
  );
  ctrlEn.destroy();
}

console.log(JSON.stringify({
  passed: true,
  suite: 'v7-w35-extension-wiring',
  realChromiumExtractArticleInvisibleGuard: true,
  realChromiumRoleTextboxAndCombobox: true,
  multiSessionIndicatorColorBadgeZeroClickable: true,
  activeTabDivergedBannerAndFocusPause: true,
  classBDarkPatternCheckboxScanAndAlert: true,
  bilingualZhEnUiVerified: true,
}));
