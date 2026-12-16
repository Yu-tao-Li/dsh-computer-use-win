// Iteration 3 Wave-3A (`Iter3-W04`) comprehensive regression suite:
//   - [B11 P0-3] BiDi element_info sensitive redaction, invisible text & URL secret scrubbing, untilPrompt, backend/tab metadata
//   - [B11 P0-4] BiDi no such node / no such handle -> retryable BROWSER_ELEMENT_STALE + passthrough without HIGH_RISK_CLASS_A
//   - [B11 P0-5] BiDi iframe userPromptOpened/Closed routing, seq-guarded chained dialogs, beforeunload close handling, request forwarding
//   - [B11 P1-4..P2-3 + B12 P1] expanded/invoke idempotency, tab.loading lifecycle, expectDialog fail-closed, screenshot untilPrompt/captureError/maxWidth/adaptive JPEG, hammingDistanceHex, launchGecko downloadDir try/shutdown 8s/taskkill, type_text cancel, iframe IS_FOCUSED_FAST_DECL, unref/cleanable timers, dialog-before-stale ordering, childContextToParent cleanup, canonicalFileUrl try/catch
//   - [B11 P1-1] browser-profile-lock 64-bit bigint ino, multi-dead-PID reap, live+dead mix, unexpected guard, retries
//   - [B11 P1-3, P1-7, P1-8, P2-4] browser-detection symlink/realpath, browser-signin-store custom Gecko firefoxUnsupported + sync symlink guard + 2500ms lockfile/parent.lock polling, browser-signin-policy empty-sites fail-closed + isolated add-site tightening
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { deflateSync } from 'node:zlib';

import {
  BidiBrowserLane,
  BidiConnection,
  GECKO_APP_ID,
  IS_FOCUSED_FAST_DECL,
  geckoProfileName,
  hammingDistanceHex64,
  launchGecko,
  localValue,
} from '../mcp/browser-bidi.mjs';
import {
  BIDI_DOM_HELPERS,
  domElement,
  domExtractContent,
  domInspectFocus,
  domOutline,
  redactSensitiveUrlSecretsBidi,
  selectOption,
} from '../mcp/browser-bidi-dom.mjs';
import { readSafeValue } from '../mcp/page-values.mjs';
import {
  chromiumApplication,
  chromePlusUserDataDir,
  detectChromePlus,
  isGeckoExecutable,
} from '../mcp/browser-detection.mjs';
import { acquireProfileLock } from '../mcp/browser-profile-lock.mjs';
import {
  isSignInPolicyTightening,
  shouldBlockSubresourceInSharedAllowlist,
} from '../mcp/browser-signin-policy.mjs';
import {
  clearKeptProfiles,
  inspectKeptProfiles,
  inspectKeptProfilesAsync,
} from '../mcp/browser-signin-store.mjs';
import * as visualControls from '../mcp/visual-controls.mjs';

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
          ? { type: 'object', value: Object.entries(value).map(([k, v]) => [k, remote(v)]) }
          : localValue(value);

class FakeSocket extends EventTarget {
  sent = [];
  closed = false;
  send(message) { this.sent.push(JSON.parse(message)); }
  close() { this.closed = true; this.dispatchEvent(new Event('close')); }
  receive(data) {
    this.dispatchEvent(new MessageEvent('message', {
      data: typeof data === 'string' ? data : JSON.stringify(data),
    }));
  }
}

class FakeBidiConn {
  listeners = new Set();
  calls = [];
  closed = false;
  handler = null;
  emit(method, params) {
    for (const listener of this.listeners) listener({ type: 'event', method, params });
  }
  async send(method, params = {}, timeoutMs, opts) {
    this.calls.push({ method, params, timeoutMs, opts });
    if (this.handler) {
      const res = await this.handler(method, params, timeoutMs, opts);
      if (res !== undefined) return res;
    }
    if (method === 'browsingContext.getTree') {
      return { contexts: [{ context: params.root || 'ctx-1', url: 'https://fixture.test/' }] };
    }
    if (method === 'script.callFunction') {
      const decl = String(params.functionDeclaration ?? '');
      if (decl.includes(domOutline.toString())) {
        return {
          type: 'success',
          result: remote({
            title: 'Fixture',
            url: 'https://fixture.test/',
            entries: [
              { node: { sharedId: 'btn-1' }, role: 'button', name: 'Toggle', value: '', states: [] },
              { node: { sharedId: 'inp-1' }, role: 'textbox', name: 'Query', value: '', states: [] },
            ],
            iframes: 0,
            truncated: false,
            hiddenStrippedCount: 0,
            invisibleCharsStrippedCount: 0,
          }),
        };
      }
      if (decl.includes(domExtractContent.toString())) {
        return {
          type: 'success',
          result: remote({
            ok: true,
            title: 'Fixture',
            url: 'https://fixture.test/',
            text: 'Article body text',
            truncated: false,
            hiddenStrippedCount: 0,
            invisibleCharsStrippedCount: 0,
          }),
        };
      }
    }
    return {};
  }
  close() { this.closed = true; }
}

function makeFixture(handler = null) {
  const conn = new FakeBidiConn();
  conn.handler = handler;
  const lane = new BidiBrowserLane({ env: {}, connection: conn });
  const tab = lane.tabFor({ context: 'ctx-1', url: 'https://fixture.test/' });
  return { conn, lane, tab };
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, out.length - 4)), out.length - 4);
  return out;
}

function buildValidPng(width, height, { noisy = false } = {}) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit
  ihdr[9] = 2; // RGB
  const rowSize = width * 3 + 1;
  const raw = Buffer.alloc(rowSize * height);
  let seed = 0x12345678;
  for (let y = 0; y < height; y++) {
    const off = y * rowSize;
    raw[off] = 0;
    for (let x = 0; x < width; x++) {
      const p = off + 1 + x * 3;
      if (noisy) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        raw[p] = (seed >>> 24) & 0xff;
        raw[p + 1] = (seed >>> 16) & 0xff;
        raw[p + 2] = (seed >>> 8) & 0xff;
      } else {
        raw[p] = (x * 7) & 0xff;
        raw[p + 1] = (y * 11) & 0xff;
        raw[p + 2] = ((x + y) * 3) & 0xff;
      }
    }
  }
  const idat = deflateSync(raw, { level: noisy ? 0 : 1 });
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function makeMockEl({
  tagName = 'DIV',
  type = undefined,
  attrs = {},
  innerText = '',
  value = undefined,
  href = undefined,
  open = undefined,
  parentElement = null,
  isContentEditable = false,
  disabled = false,
  readOnly = false,
} = {}) {
  return {
    nodeType: 1,
    isConnected: true,
    tagName,
    type,
    value,
    href,
    open,
    innerText,
    textContent: innerText,
    parentElement,
    parentNode: parentElement,
    isContentEditable,
    readOnly,
    labels: [],
    style: { getPropertyValue: () => '' },
    getAttribute: k => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
    hasAttribute: k => Object.prototype.hasOwnProperty.call(attrs, k),
    matches: sel => (sel === ':disabled' ? disabled : false),
    closest: () => null,
    getBoundingClientRect: () => ({ x: 10, y: 20, width: 120, height: 32, left: 10, top: 20, right: 130, bottom: 52 }),
  };
}

// ============================================================================
// 1. [B11 P0-3] BiDi element_info sensitive redaction, invisible/URL scrubbing, untilPrompt
// ============================================================================

await test('P0-3: domElement(info) redacts sensitive text, scrubs invisible chars/4000 cap, redacts URL secrets, and works inside serialized BiDi sandbox', () => {
  // Verify helper is registered in BIDI_DOM_HELPERS and serialized wrapper has zero missing globals.
  assert.ok(BIDI_DOM_HELPERS.includes(redactSensitiveUrlSecretsBidi));
  const sandboxSrc = `const readSafeValue = ${readSafeValue.toString()}; const selectOption = ${selectOption.toString()};\n${BIDI_DOM_HELPERS.map(f => f.toString()).join('\n')}\nreturn (${domElement.toString()}).apply(this, args);`;
  const runInSandbox = new Function('...args', sandboxSrc);

  // 1a. Sensitive contenteditable OTP element MUST NOT leak innerText plaintext
  const otpEl = makeMockEl({
    tagName: 'DIV',
    isContentEditable: true,
    attrs: { 'aria-label': 'One-Time Code' },
    innerText: 'OTP-PLAINTEXT-884219',
  });
  const otpInfo = runInSandbox.call(otpEl, 'info');
  assert.equal(otpInfo.sensitive, true);
  assert.equal(otpInfo.text, undefined, 'sensitive element_info must not expose innerText plaintext');
  assert.match(otpInfo.value, /^\[redacted; length=\d+\]$/);

  // 1b. Sensitive password input also never leaks text
  const pwdEl = makeMockEl({
    tagName: 'INPUT',
    type: 'password',
    value: 'hunter2',
    innerText: 'hunter2',
  });
  const pwdInfo = domElement.call(pwdEl, 'info');
  assert.equal(pwdInfo.sensitive, true);
  assert.equal(pwdInfo.text, undefined);
  assert.equal(pwdInfo.value, '[redacted; length=7]');

  // 1c. Non-sensitive link: strips invisible chars, truncates to 4000, redacts URL secrets
  const dirtyText = 'Hello\u202E\u200B\u{E0041}World' + 'A'.repeat(4500);
  const linkEl = makeMockEl({
    tagName: 'A',
    innerText: dirtyText,
    href: 'https://alice:topsecret@app.example.com/auth/cb?token=SECRET_TOK_99&page=2#access_token=eyJhbGciOiJIUzI1NiJ9.payload.sig',
  });
  const linkInfo = runInSandbox.call(linkEl, 'info');
  assert.equal(linkInfo.sensitive, undefined);
  assert.equal(linkInfo.text.length, 4000);
  assert.ok(linkInfo.text.startsWith('HelloWorldA'));
  assert.ok(!linkInfo.text.includes('\u202E') && !linkInfo.text.includes('\u200B') && !linkInfo.text.includes('\u{E0041}'));
  assert.ok(!linkInfo.href.includes('topsecret'), 'URL credentials must be redacted');
  assert.ok(!linkInfo.href.includes('SECRET_TOK_99'), 'URL token query param must be redacted');
  assert.ok(!linkInfo.href.includes('eyJhbGciOiJIUzI1NiJ9'), 'URL fragment JWT/token must be redacted');
  assert.ok(linkInfo.href.includes('page=2'), 'non-sensitive query param preserved');
});

await test('P0-3: lane.run(element_info) wraps in untilPrompt, sets backend=bidi + tab, and applies defense-in-depth scrubbing', async () => {
  const { conn, lane, tab } = makeFixture((method, params) => {
    if (method === 'script.callFunction' && params.arguments?.[0]?.value === 'info') {
      return {
        type: 'success',
        result: remote({
          tag: 'a',
          href: 'https://example.com/cb?api_key=RAW_KEY_123&ok=1',
          text: 'Clean\u202E\u200BText',
          sensitive: false,
        }),
      };
    }
    return undefined;
  });
  const elemId = lane.idFor(tab, 'link-1');
  const res = await lane.run('element_info', { elementId: elemId });
  assert.equal(res.meta.ok, true);
  assert.equal(res.meta.backend, 'bidi');
  assert.deepEqual(res.meta.tab, lane.describe(tab));
  assert.equal(res.meta.text, 'CleanText');
  assert.ok(!res.meta.href.includes('RAW_KEY_123') && res.meta.href.includes('api_key=[redacted]'));

  // When a prompt opens while element_info RPC is in flight, untilPrompt unblocks promptly and returns dialogResult.
  conn.handler = (method, params) => {
    if (method === 'script.callFunction' && params.arguments?.[0]?.value === 'info') {
      queueMicrotask(() => conn.emit('browsingContext.userPromptOpened', {
        context: tab.context,
        type: 'alert',
        message: 'Mid-info alert',
      }));
      return new Promise(() => {}); // hangs forever unless untilPrompt wins
    }
    return undefined;
  };
  const promptRes = await lane.run('element_info', { elementId: elemId });
  assert.equal(promptRes.meta.ok, true);
  assert.equal(promptRes.meta.backend, 'bidi');
  assert.equal(promptRes.meta.dialog?.type, 'alert');
  assert.equal(promptRes.meta.dialog?.message, 'Mid-info alert');
});

// ============================================================================
// 2. [B11 P0-4] BiDi no such node/handle normalization + passthrough guard
// ============================================================================

await test('P0-4: BidiConnection normalizes no such node & no such handle to retryable BROWSER_ELEMENT_STALE', async () => {
  const sock = new FakeSocket();
  const conn = new BidiConnection(sock);

  const p1 = conn.send('script.callFunction', {});
  sock.receive({ type: 'error', id: 1, error: 'no such node', message: 'SharedId 123 gone' });
  await assert.rejects(p1, err => {
    assert.equal(err.code, 'BROWSER_ELEMENT_STALE');
    assert.equal(err.retryable, true);
    assert.equal(err.v7?.backend, 'bidi');
    assert.equal(err.v7?.dispatch, 'not_sent');
    assert.equal(err.v7?.reason, 'bidi_node_stale');
    assert.match(err.message, /BROWSER_ELEMENT_STALE/);
    return true;
  });

  const p2 = conn.send('script.callFunction', {});
  sock.receive({ type: 'error', id: 2, error: 'no such handle', message: 'Handle invalidated' });
  await assert.rejects(p2, err => {
    assert.equal(err.code, 'BROWSER_ELEMENT_STALE');
    assert.equal(err.retryable, true);
    assert.equal(err.v7?.reason, 'bidi_handle_stale');
    return true;
  });

  const p3 = conn.send('script.callFunction', {});
  sock.receive({ type: 'error', id: 3, error: 'unknown error', message: 'Other failure' });
  await assert.rejects(p3, /BROWSER_BIDI_ERROR: unknown error: Other failure/);
  conn.close();
});

await test('P0-4: probeFocusedTarget & set_value passthrough infra/policy/cancel/stale errors without markSensitiveFocus or HIGH_RISK_CLASS_A', async () => {
  const cases = [
    { err: new Error('BROWSER_BIDI_ERROR: no such node: detached during inspect'), expectRe: /^BROWSER_ELEMENT_STALE:/ },
    { err: new Error('BROWSER_BIDI_ERROR: no such handle: handle expired'), expectRe: /^BROWSER_ELEMENT_STALE:/ },
    { err: new Error('BROWSER_TIMEOUT: script.callFunction timed out'), expectRe: /^BROWSER_TIMEOUT:/ },
    { err: new Error('BROWSER_DISCONNECTED: BiDi socket closed'), expectRe: /^BROWSER_DISCONNECTED:/ },
    { err: new Error('WCU_POLICY_DENIED: blocked by policy'), expectRe: /^WCU_POLICY_DENIED:/ },
    { err: new Error('BROWSER_POLICY_BLOCKED: url denied'), expectRe: /^BROWSER_POLICY_BLOCKED:/ },
    { err: new Error('COMPUTER_USE_CANCELLED: cancelled'), expectRe: /^COMPUTER_USE_CANCELLED:/ },
  ];

  for (const { err, expectRe } of cases) {
    // set_value pre-dispatch inspect
    const f1 = makeFixture((method, params) => {
      if (method === 'script.callFunction' && params.arguments?.[0]?.value === 'inspect') {
        return Promise.reject(err);
      }
      return undefined;
    });
    const elemId = f1.lane.idFor(f1.tab, 'plain-1');
    await assert.rejects(
      f1.lane.run('set_value', { elementId: elemId, value: 'hello' }),
      caught => {
        assert.match(caught.message, expectRe);
        assert.notEqual(caught.code, 'HIGH_RISK_CLASS_A');
        return true;
      },
    );
    assert.equal(f1.lane.isKnownSensitiveFocus(f1.tab), false, `set_value must not markSensitiveFocus on ${err.message}`);
    assert.equal(f1.lane.isInSensitiveSegment(f1.tab), false);

    // type_text -> probeFocusedTarget
    const f2 = makeFixture((method, params) => {
      if (method === 'script.callFunction' && String(params.functionDeclaration ?? '').includes(domInspectFocus.toString())) {
        return Promise.reject(err);
      }
      return undefined;
    });
    await assert.rejects(
      f2.lane.run('type_text', { browserTab: f2.tab.key, text: 'hello' }),
      caught => {
        assert.match(caught.message, expectRe);
        assert.notEqual(caught.code, 'HIGH_RISK_CLASS_A');
        return true;
      },
    );
    assert.equal(f2.lane.isKnownSensitiveFocus(f2.tab), false, `probeFocusedTarget must not markSensitiveFocus on ${err.message}`);
  }
});

// ============================================================================
// 3. [B11 P0-5] BiDi iframe prompt routing, seq-guarded chained dialogs, beforeunload close
// ============================================================================

await test('P0-5: iframe userPromptOpened routes via tabForContext, sanitizes+truncates message, handles on child context, and protects chained dialogs', async () => {
  const { conn, lane, tab } = makeFixture();
  conn.emit('browsingContext.contextCreated', { context: 'iframe-1', parent: tab.context });
  conn.emit('browsingContext.contextCreated', { context: 'iframe-2', parent: 'iframe-1' });

  const longDirtyMsg = 'Start\u202E\u200B\u{E0041}:' + 'X'.repeat(400);
  const racePromise = lane.untilPrompt(tab, () => new Promise(() => {}));
  conn.emit('browsingContext.userPromptOpened', {
    context: 'iframe-2',
    type: 'confirm',
    message: longDirtyMsg,
  });
  await racePromise;
  assert.ok(tab.dialog);
  assert.equal(tab.dialog.context, 'iframe-2');
  assert.equal(typeof tab.dialog.seq, 'number');
  assert.equal(tab.dialog.message.length, 300);
  assert.ok(tab.dialog.message.startsWith('Start:XXX'));
  assert.ok(!tab.dialog.message.includes('\u202E') && !tab.dialog.message.includes('\u200B'));

  // Request cancellation is respected inside handleDialog
  await assert.rejects(
    lane.run('keypress', { browserTab: tab.key, keys: ['Enter'] }, { cancelled: true }),
    /COMPUTER_USE_CANCELLED/,
  );

  // Chained dialog during handleUserPrompt: dialog 2 opens BEFORE handleUserPrompt resolves -> seq prevents clearing dialog 2!
  const seq1 = tab.dialog.seq;
  conn.handler = method => {
    if (method === 'browsingContext.handleUserPrompt') {
      conn.emit('browsingContext.userPromptOpened', {
        context: tab.context,
        type: 'alert',
        message: 'Chained second alert',
      });
      return {};
    }
    return undefined;
  };
  const chainRes = await lane.run('keypress', { browserTab: tab.key, keys: ['Enter'] }, {});
  const handleCall = conn.calls.find(c => c.method === 'browsingContext.handleUserPrompt');
  assert.equal(handleCall.params.context, 'iframe-2', 'handleUserPrompt must target iframe child context');
  assert.equal(handleCall.params.accept, true);
  assert.equal(chainRes.meta.handledDialog, 'accepted');
  assert.equal(chainRes.meta.dialog?.message, 'Chained second alert');
  assert.ok(tab.dialog && tab.dialog.seq > seq1, 'new chained dialog must remain active');

  // Stale userPromptClosed for iframe-2 must NOT clear current dialog belonging to tab.context
  conn.emit('browsingContext.userPromptClosed', { context: 'iframe-2', accepted: true });
  assert.equal(tab.dialog?.message, 'Chained second alert');

  // Now dialog 3 opens during settle() after dismissing dialog 2
  conn.handler = (method, params) => {
    if (method === 'browsingContext.handleUserPrompt') return {};
    if (method === 'script.callFunction' && String(params.functionDeclaration ?? '').includes('domSettleQuiet')) {
      queueMicrotask(() => conn.emit('browsingContext.userPromptOpened', {
        context: tab.context,
        type: 'alert',
        message: 'Post-settle third alert',
      }));
      return new Promise(() => {});
    }
    return undefined;
  };
  const postSettleRes = await lane.run('keypress', { browserTab: tab.key, keys: ['Escape'] }, {});
  assert.equal(postSettleRes.meta.handledDialog, 'dismissed');
  assert.equal(postSettleRes.meta.dialog?.message, 'Post-settle third alert');
});

await test('P0-5: accepting beforeunload that closes tab returns gracefully without calling outline', async () => {
  let outlineCalls = 0;
  const { conn, lane, tab } = makeFixture((method, params) => {
    if (method === 'browsingContext.handleUserPrompt') {
      conn.emit('browsingContext.contextDestroyed', { context: tab.context });
      return {};
    }
    if (method === 'script.callFunction' && String(params.functionDeclaration ?? '').includes(domOutline.toString())) {
      outlineCalls++;
      throw new Error('outline must not be called on closed tab');
    }
    return undefined;
  });
  conn.emit('browsingContext.userPromptOpened', {
    context: tab.context,
    type: 'beforeunload',
    message: 'Leave site?',
  });
  const res = await lane.run('keypress', { browserTab: tab.key, keys: ['Enter'] }, {});
  assert.equal(res.meta.ok, true);
  assert.equal(res.meta.closed, true);
  assert.equal(res.meta.handledDialog, 'accepted');
  assert.equal(outlineCalls, 0);
});

// ============================================================================
// 4. [B11 P1-4..P2-3 + B12 P1] Parity & Lifecycle Hardening
// ============================================================================

await test('P1-4: domElement(info) reports expanded for aria-expanded/<details>/<summary> and invoke(expand|collapse) is idempotent', async () => {
  const ariaTrue = makeMockEl({ tagName: 'BUTTON', attrs: { 'aria-expanded': 'true' } });
  const ariaFalse = makeMockEl({ tagName: 'BUTTON', attrs: { 'aria-expanded': 'false' } });
  const plainBtn = makeMockEl({ tagName: 'BUTTON' });
  const detailsOpen = makeMockEl({ tagName: 'DETAILS', open: true });
  const detailsClosed = makeMockEl({ tagName: 'DETAILS', open: false });
  const summaryOpen = makeMockEl({ tagName: 'SUMMARY', parentElement: detailsOpen });
  const summaryClosed = makeMockEl({ tagName: 'SUMMARY', parentElement: detailsClosed });

  assert.equal(domElement.call(ariaTrue, 'info').expanded, true);
  assert.equal(domElement.call(ariaFalse, 'info').expanded, false);
  assert.equal(domElement.call(plainBtn, 'info').expanded, undefined);
  assert.equal(domElement.call(detailsOpen, 'info').expanded, true);
  assert.equal(domElement.call(detailsClosed, 'info').expanded, false);
  assert.equal(domElement.call(summaryOpen, 'info').expanded, true);
  assert.equal(domElement.call(summaryClosed, 'info').expanded, false);

  // invoke(expand) on already-expanded element sends 0 pointer actions and reports alreadyInTargetState=true
  let curExpanded = true;
  const { conn, lane, tab } = makeFixture((method, params) => {
    if (method === 'script.callFunction' && params.arguments?.[0]?.value === 'prepareClick') {
      return { type: 'success', result: remote({ x: 50, y: 20, offsetX: 0, offsetY: 0, sensitive: false }) };
    }
    if (method === 'script.callFunction' && params.arguments?.[0]?.value === 'info') {
      return { type: 'success', result: remote({ tag: 'button', expanded: curExpanded }) };
    }
    return undefined;
  });
  const btnId = lane.idFor(tab, 'btn-1');
  const noopRes = await lane.run('invoke', { elementId: btnId, action: 'expand' });
  assert.equal(noopRes.meta.alreadyInTargetState, true);
  assert.equal(noopRes.meta.expanded, true);
  assert.equal(conn.calls.filter(c => c.method === 'input.performActions').length, 0);

  // invoke(collapse) on expanded element DOES click
  const clickRes = await lane.run('invoke', { elementId: btnId, action: 'collapse' });
  assert.equal(clickRes.meta.alreadyInTargetState, undefined);
  assert.equal(conn.calls.filter(c => c.method === 'input.performActions').length, 1);
});

await test('P1-5: tab.loading initialized and updated across navigationStarted/domContentLoaded/load/downloadWillBegin/navigationAborted/navigationFailed', async () => {
  const { conn, lane, tab } = makeFixture();
  assert.equal(tab.loading, false);

  conn.emit('browsingContext.navigationStarted', { context: tab.context, url: 'https://fixture.test/a', navigation: 'nav-1' });
  assert.equal(tab.loading, true);
  const stateWhileLoading = await lane.batchState({ browserTab: tab.key });
  assert.equal(stateWhileLoading.loading, true);

  conn.emit('browsingContext.domContentLoaded', { context: tab.context, url: 'https://fixture.test/a' });
  assert.equal(tab.loading, false);

  conn.emit('browsingContext.navigationStarted', { context: tab.context, url: 'https://fixture.test/b', navigation: 'nav-2' });
  assert.equal(tab.loading, true);
  conn.emit('browsingContext.load', { context: tab.context, url: 'https://fixture.test/b' });
  assert.equal(tab.loading, false);

  conn.emit('browsingContext.navigationStarted', { context: tab.context, url: 'https://fixture.test/file.csv', navigation: 'nav-3' });
  assert.equal(tab.loading, true);
  conn.emit('browsingContext.downloadWillBegin', { context: tab.context, url: 'https://fixture.test/file.csv', navigation: 'nav-3', download: 'dl-1', suggestedFilename: 'file.csv' });
  assert.equal(tab.loading, false);

  conn.emit('browsingContext.navigationStarted', { context: tab.context, url: 'https://fixture.test/abort', navigation: 'nav-4' });
  assert.equal(tab.loading, true);
  conn.emit('browsingContext.navigationAborted', { context: tab.context, url: 'https://fixture.test/abort' });
  assert.equal(tab.loading, false);

  conn.emit('browsingContext.navigationStarted', { context: tab.context, url: 'https://fixture.test/fail', navigation: 'nav-5' });
  assert.equal(tab.loading, true);
  conn.emit('browsingContext.navigationFailed', { context: tab.context, url: 'https://fixture.test/fail' });
  assert.equal(tab.loading, false);
});

await test('P1-6: expectDialog fails closed pre-dispatch; captureScreenshot uses untilPrompt; snapshot(includeScreenshot) captures error to meta.captureError', async () => {
  const { conn, lane, tab } = makeFixture();
  const btnId = lane.idFor(tab, 'btn-1');
  await assert.rejects(
    lane.run('click', { elementId: btnId, expectDialog: { action: 'accept' } }),
    err => {
      assert.equal(err.code, 'BROWSER_BIDI_UNSUPPORTED');
      assert.equal(err.v7?.reason, 'expect_dialog_unsupported');
      assert.equal(err.v7?.dispatch, 'not_sent');
      return true;
    },
  );
  assert.equal(conn.calls.length, 0, 'expectDialog rejection must send zero BiDi commands');

  // captureScreenshot fails during snapshot(includeScreenshot: true) -> outline preserved + meta.captureError
  conn.handler = method => {
    if (method === 'browsingContext.captureScreenshot') {
      return Promise.reject(new Error('BROWSER_TIMEOUT: browsingContext.captureScreenshot timed out'));
    }
    return undefined;
  };
  const snapFull = await lane.run('snapshot', { browserTab: tab.key, includeScreenshot: true });
  assert.equal(snapFull.meta.ok, true);
  assert.match(snapFull.meta.captureError, /captureScreenshot timed out/);
  assert.equal(snapFull.screenshot, undefined);
  assert.match(snapFull.text, /Toggle/);

  const snapContent = await lane.run('snapshot', { browserTab: tab.key, viewMode: 'content', includeScreenshot: true });
  assert.equal(snapContent.meta.ok, true);
  assert.match(snapContent.meta.captureError, /captureScreenshot timed out/);
  assert.match(snapContent.text, /Article body text/);

  // Prompt fires while standalone screenshot is pending -> untilPrompt unblocks immediately & returns dialogResult
  conn.handler = method => {
    if (method === 'browsingContext.captureScreenshot') {
      queueMicrotask(() => conn.emit('browsingContext.userPromptOpened', {
        context: tab.context,
        type: 'alert',
        message: 'Screenshot interrupted',
      }));
      return new Promise(() => {});
    }
    return undefined;
  };
  const shotPrompt = await lane.run('screenshot', { browserTab: tab.key });
  assert.equal(shotPrompt.meta.ok, true);
  assert.equal(shotPrompt.meta.dialog?.message, 'Screenshot interrupted');
});

await test('B12 P1: hammingDistanceHex64 delegates to visualControls.hammingDistanceHex; BiDi screenshot supports maxWidth resize and adaptive JPEG', async () => {
  assert.equal(typeof visualControls.hammingDistanceHex, 'function');
  assert.equal(hammingDistanceHex64('0000000000000000', '000000000000000f'), 4);
  assert.equal(
    hammingDistanceHex64('dhash64:0000000000000000:1111111111111111', 'dhash64:00000000000000ff:2222222222222222'),
    8,
    'visualControls.hammingDistanceHex accepts dhash64-prefixed frame hashes',
  );

  // 1. maxWidth downscale on valid PNG
  const png800 = buildValidPng(800, 400);
  const fResize = makeFixture(method => {
    if (method === 'browsingContext.captureScreenshot') {
      return { data: png800.toString('base64') };
    }
    return undefined;
  });
  const resized = await fResize.lane.run('screenshot', { browserTab: fResize.tab.key, maxWidth: 400 });
  assert.equal(resized.screenshot.mimeType, 'image/png');
  assert.equal(resized.screenshot.width, 400);
  assert.equal(resized.screenshot.height, 200);
  assert.equal(resized.screenshot.sourceWidth, 800);
  assert.equal(resized.screenshot.imageScale, 0.5);

  // 2. Adaptive JPEG for large high-entropy PNG (> 260 KB) when unresized/non-clip/non-overlay
  const largeNoisyPng = buildValidPng(400, 300, { noisy: true }); // ~360 KB uncompressed IDAT
  assert.ok(largeNoisyPng.length > 260 * 1024, `expected >260KB PNG, got ${largeNoisyPng.length}`);
  const fakeJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(12000, 0x42), Buffer.from([0xff, 0xd9])]);
  const formatsRequested = [];
  const fJpeg = makeFixture((method, params) => {
    if (method === 'browsingContext.captureScreenshot') {
      formatsRequested.push(params.format);
      if (params.format?.type === 'image/jpeg') {
        return { data: fakeJpeg.toString('base64') };
      }
      return { data: largeNoisyPng.toString('base64') };
    }
    return undefined;
  });
  const jpegRes = await fJpeg.lane.run('screenshot', { browserTab: fJpeg.tab.key, maxWidth: 1600 });
  assert.equal(jpegRes.screenshot.mimeType, 'image/jpeg');
  assert.equal(jpegRes.screenshot.base64, fakeJpeg.toString('base64'));
  assert.equal(jpegRes.screenshot.width, 400);
  assert.equal(jpegRes.screenshot.height, 300);
  assert.deepEqual(formatsRequested[1], { type: 'image/jpeg', quality: 0.8 });

  // 3. Invalid JPEG response (non-SOI bytes) safely falls back to image/png
  const fBadJpeg = makeFixture((method, params) => {
    if (method === 'browsingContext.captureScreenshot') {
      if (params.format?.type === 'image/jpeg') return { data: Buffer.from('not-a-jpeg').toString('base64') };
      return { data: largeNoisyPng.toString('base64') };
    }
    return undefined;
  });
  const fallbackRes = await fBadJpeg.lane.run('screenshot', { browserTab: fBadJpeg.tab.key, maxWidth: 1600 });
  assert.equal(fallbackRes.screenshot.mimeType, 'image/png');
});

await test('P1-7: launchGecko releases owner lock if mkdirSync(downloadDir) fails, invokes Windows taskkill /T /F on hung stop, and kept-profile shutdown waits >1500ms', async () => {
  const root = mkdtempSync(path.join(process.env.WCU_TEST_OUTPUT || os.tmpdir(), 'wcu-iter3-gecko-'));
  try {
    const exe = path.join(root, 'firefox.exe');
    writeFileSync(exe, 'fixture');
    const profile = path.join(root, geckoProfileName(exe));
    const ownerLock = path.join(profile, 'dsh-bidi-owner');

    // 1. downloadDir blocked by a regular file -> mkdirSync throws inside try -> owner lock MUST be released!
    const blockingFile = path.join(root, 'not-a-dir');
    writeFileSync(blockingFile, 'blocker');
    await assert.rejects(
      launchGecko({ executable: exe, root, downloadDir: path.join(blockingFile, 'sub'), keep: true }),
      /EEXIST|ENOTDIR|ENOENT|EPERM|EACCES/,
    );
    assert.equal(existsSync(ownerLock), false, 'dsh-bidi-owner lock must not leak when mkdirSync(effectiveDownloadDir) throws');

    // 2. Hung child ignores child.kill() -> stop() calls killTreeImpl(pid) and releases lock once exited
    const killedPids = [];
    const owned = await launchGecko({
      executable: exe,
      root,
      downloadDir: path.join(root, 'dl'),
      keep: true,
      stopTimeoutMs: 60,
      spawnImpl: () => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.pid = 99997; // dead/nonexistent odd Windows PID
        child.kill = () => {}; // deliberately ignores kill
        queueMicrotask(() => child.stderr.emit('data', 'WebDriver BiDi listening on ws://127.0.0.1:4321\n'));
        return child;
      },
      killTreeImpl: async pid => { killedPids.push(pid); },
    });
    assert.equal(existsSync(ownerLock), true);
    assert.equal(owned.keep, true);
    // Fake EventEmitter has no OS child handle; keep event loop alive while waitExit uses ref:false.
    const keepalive = setInterval(() => {}, 100);
    try {
      await owned.stop();
    } finally {
      clearInterval(keepalive);
    }
    if (process.platform === 'win32') {
      assert.deepEqual(killedPids, [99997], 'Windows hung child must trigger taskkill tree kill');
    }
    assert.equal(existsSync(ownerLock), false, 'dsh-bidi-owner lock must be released after killTree');

    // 3. Kept-profile shutdown() waits up to 8000ms (child exiting at 1750ms after browser.close is NOT killed early)
    let forcedKillCalled = false;
    let resolveExit;
    const fakeExit = new Promise(r => { resolveExit = r; });
    const fakeConn = new FakeBidiConn();
    fakeConn.handler = method => {
      if (method === 'browser.close') {
        setTimeout(() => resolveExit(), 1750);
        return {};
      }
      return undefined;
    };
    const lane = new BidiBrowserLane({ env: { WCU_BROWSER_SIGNIN: '1' }, connection: fakeConn });
    lane.owned = {
      keep: true,
      exit: fakeExit,
      stop: async () => {
        // Only called after exit already resolved!
        forcedKillCalled = true;
      },
    };
    const t0 = Date.now();
    await lane.shutdown();
    const elapsed = Date.now() - t0;
    assert.ok(elapsed >= 1650 && elapsed < 5000, `kept-profile shutdown must wait for graceful exit past 1500ms (took ${elapsed}ms)`);
    assert.equal(forcedKillCalled, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test('P2-3: type_text cancels mid-loop, IS_FOCUSED_FAST_DECL supports same-origin iframe docId, navigate/send timers unref & clean, dialog beats stale sharedId, contextDestroyed cleans childContextToParent, malformed file URL guarded', async () => {
  // 1. type_text char loop honours request.cancelled
  const req = { cancelled: false };
  let keyDispatches = 0;
  const fType = makeFixture((method, params) => {
    if (method === 'script.callFunction') {
      const decl = String(params.functionDeclaration ?? '');
      if (decl.includes(domInspectFocus.toString())) {
        return {
          type: 'success',
          result: remote({
            verified: true,
            sensitive: false,
            opaqueFrame: false,
            connected: true,
            isBodyOrHtml: false,
            isField: true,
            editable: true,
            locked: false,
            tag: 'input',
            node: { sharedId: 'inp-1' },
          }),
        };
      }
      if (decl === IS_FOCUSED_FAST_DECL) {
        return { type: 'success', result: remote(true) };
      }
    }
    if (method === 'input.performActions') {
      keyDispatches++;
      req.cancelled = true; // cancel immediately after 1st char
      return {};
    }
    return undefined;
  });
  await assert.rejects(
    fType.lane.run('type_text', { browserTab: fType.tab.key, text: 'abcdef' }, req),
    /COMPUTER_USE_CANCELLED/,
  );
  assert.equal(keyDispatches, 1, 'type_text loop must abort immediately when request is cancelled');

  // 2. IS_FOCUSED_FAST_DECL compatible with same-origin iframe document ID
  const savedDoc = globalThis.document;
  try {
    const iframeInput = { isConnected: true, tagName: 'INPUT', ownerDocument: null };
    const iframeDoc = { __dshBidiDocId: 'doc-iframe-1', defaultView: {}, activeElement: iframeInput };
    iframeInput.ownerDocument = iframeDoc;
    const iframeEl = { tagName: 'IFRAME', contentDocument: iframeDoc };
    const topDoc = { __dshBidiDocId: 'doc-top-1', defaultView: {}, activeElement: iframeEl };
    globalThis.document = topDoc;

    const isFocusedFn = new Function('return ' + IS_FOCUSED_FAST_DECL)();
    assert.equal(isFocusedFn.call(iframeInput, 'doc-top-1'), true, 'iframe input focused with topDoc expectedDocId must return true');
    assert.equal(isFocusedFn.call(iframeInput, 'doc-iframe-1'), true, 'iframe input focused with own iframe expectedDocId must return true');
    assert.equal(isFocusedFn.call(iframeInput, 'doc-other-999'), false, 'mismatched docId must return false');
    // Moving focus out of iframe to top-level element must return false
    topDoc.activeElement = { tagName: 'INPUT' };
    assert.equal(isFocusedFn.call(iframeInput, 'doc-top-1'), false, 'focus outside iframe must return false');
  } finally {
    globalThis.document = savedDoc;
  }

  // 3. navigate 15s slow timer cleans up immediately on prompt & BidiConnection.send 120s timer unrefs
  {
    const sock = new FakeSocket();
    const c = new BidiConnection(sock);
    const p120 = c.send('browsingContext.navigate', {}, 120000);
    const pendingEntry = c.pending.get(1);
    assert.ok(pendingEntry && typeof pendingEntry.timer?.hasRef === 'function');
    assert.equal(pendingEntry.timer.hasRef(), false, '120s BidiConnection.send timer must be unrefed');
    sock.receive({ type: 'success', id: 1, result: {} });
    await p120;
    c.close();

    const fNav = makeFixture(method => {
      if (method === 'browsingContext.navigate') return new Promise(() => {});
      return undefined;
    });
    const navP = fNav.lane.navigate(fNav.tab, 'https://fixture.test/slow');
    fNav.conn.emit('browsingContext.userPromptOpened', { context: fNav.tab.context, type: 'beforeunload', message: 'Leave?' });
    const navOutcome = await navP;
    assert.equal(navOutcome, 'prompt', 'navigate slow timer must clear and unblock immediately when prompt opens');
    assert.equal(fNav.tab.promptWaiters.size, 0);
  }

  // 4. runPage checks tab.dialog BEFORE stale sharedId
  {
    const { conn, lane, tab } = makeFixture();
    conn.emit('browsingContext.userPromptOpened', { context: tab.context, type: 'alert', message: 'Blocking alert' });
    await assert.rejects(
      lane.run('click', { elementId: `${tab.key}:999999` }),
      /BROWSER_DIALOG_OPEN/,
      'open dialog must report BROWSER_DIALOG_OPEN before stale sharedId check',
    );
  }

  // 5. contextDestroyed cleans descendant childContextToParent entries (both intermediate iframe and top-level tab)
  {
    const { conn, lane, tab } = makeFixture();
    conn.emit('browsingContext.contextCreated', { context: 'f-a', parent: tab.context });
    conn.emit('browsingContext.contextCreated', { context: 'f-b', parent: 'f-a' });
    conn.emit('browsingContext.contextCreated', { context: 'f-c', parent: tab.context });
    assert.equal(lane.childContextToParent.size, 3);

    conn.emit('browsingContext.contextDestroyed', { context: 'f-a' });
    assert.equal(lane.childContextToParent.has('f-a'), false);
    assert.equal(lane.childContextToParent.has('f-b'), false, 'descendant grandchild must be pruned with parent iframe');
    assert.equal(lane.childContextToParent.has('f-c'), true, 'sibling iframe must remain');

    conn.emit('browsingContext.contextDestroyed', { context: tab.context });
    assert.equal(lane.childContextToParent.size, 0, 'destroying top-level tab must prune all remaining child contexts');
  }

  // 6. canonicalFileUrl(p.url) malformed file URL guarded in try/catch (fail-closed, no throw)
  {
    const { conn, tab } = makeFixture();
    tab.approvedFileUrl = 'file:///C:/approved/doc.html';
    assert.doesNotThrow(() => {
      conn.emit('browsingContext.navigationStarted', { context: tab.context, url: 'file://bad host[invalid' });
    });
    assert.equal(tab.approvedFileUrl, undefined, 'malformed file URL must fail-closed and clear approvedFileUrl');
  }
});

// ============================================================================
// 5. [B11 P1-1] browser-profile-lock.mjs 64-bit bigint ino, multi-dead reap, retries
// ============================================================================

await test('P1-1: browser-profile-lock uses bigint lstat, reaps multiple dead PIDs, preserves live PID with dead sibling, and rejects unexpected files', async () => {
  const lockSrc = readFileSync(path.join(import.meta.dirname, '../mcp/browser-profile-lock.mjs'), 'utf8');
  const lstatCalls = lockSrc.match(/lstatSync\([^)]*\)/g) ?? [];
  assert.ok(lstatCalls.length >= 4);
  assert.ok(lstatCalls.every(call => call.includes('bigint: true')), `all lstatSync calls must pass { bigint: true }: ${lstatCalls.join(', ')}`);

  const dir = mkdtempSync(path.join(process.env.WCU_TEST_OUTPUT || os.tmpdir(), 'wcu-iter3-lock-'));
  try {
    const lock = path.join(dir, 'kept-test.dsh-lock');

    // 1. Two dead PID owner markers -> BOTH reaped and lock acquired cleanly
    mkdirSync(lock);
    writeFileSync(path.join(lock, 'owner-99999-aaaaaaaaaaaaaaaa'), '');
    writeFileSync(path.join(lock, 'owner-99995-bbbbbbbbbbbbbbbb'), '');
    const release1 = await acquireProfileLock(lock, { timeoutMs: 1000 });
    await release1();
    assert.equal(existsSync(lock), false);

    // 2. One dead PID + one live PID -> dead marker removed, live PID reported (NOT unexpected!)
    mkdirSync(lock);
    const deadFile = path.join(lock, 'owner-99999-cccccccccccccccc');
    const liveFile = path.join(lock, `owner-${process.pid}-dddddddddddddddd`);
    writeFileSync(deadFile, '');
    writeFileSync(liveFile, '');
    await assert.rejects(
      acquireProfileLock(lock, { timeoutMs: 120 }),
      new RegExp(`BROWSER_PROFILE_BUSY:.*running process ${process.pid}`),
    );
    assert.equal(existsSync(deadFile), false, 'dead sibling marker must be cleaned up');
    assert.equal(existsSync(liveFile), true, 'live owner marker must remain untouched');
    rmSync(lock, { recursive: true, force: true });

    // 3. Unexpected non-owner file alongside dead owner -> unexpected error, untouched
    mkdirSync(lock);
    writeFileSync(path.join(lock, 'owner-99999-eeeeeeeeeeeeeeee'), '');
    const stranger = path.join(lock, 'notes.txt');
    writeFileSync(stranger, 'keep');
    await assert.rejects(
      acquireProfileLock(lock, { timeoutMs: 120 }),
      /BROWSER_PROFILE_BUSY:.*unexpected files/,
    );
    assert.equal(existsSync(stranger), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 6. [B11 P1-3, P1-7, P1-8, P2-4] Detection & Sign-In
// ============================================================================

await test('P1-3: browser-detection resolves symlinked executables via realpathSync (Chromium, Gecko, Chrome++)', () => {
  const dir = mkdtempSync(path.join(process.env.WCU_TEST_OUTPUT || os.tmpdir(), 'wcu-iter3-detect-'));
  try {
    // Chromium real dir with version subfolder + symlink in separate shims/ dir
    const realChromeDir = path.join(dir, 'apps', 'chrome', 'current');
    mkdirSync(path.join(realChromeDir, '135.0.7049.52'), { recursive: true });
    const realChromeExe = path.join(realChromeDir, 'chrome.exe');
    writeFileSync(realChromeExe, 'fixture');
    writeFileSync(path.join(realChromeDir, '135.0.7049.52', 'chrome.dll'), 'fixture');
    writeFileSync(path.join(realChromeDir, 'version.dll'), 'placeholder');
    writeFileSync(path.join(realChromeDir, 'chrome++.ini'), '[general]\ndata_dir=%app%\\..\\Data\n');

    const realGeckoDir = path.join(dir, 'apps', 'firefox', 'current');
    mkdirSync(realGeckoDir, { recursive: true });
    const realGeckoExe = path.join(realGeckoDir, 'firefox.exe');
    writeFileSync(realGeckoExe, 'fixture');
    writeFileSync(path.join(realGeckoDir, 'application.ini'), `[App]\nName=Firefox\nID=${GECKO_APP_ID}\n`);

    const shimsDir = path.join(dir, 'shims');
    mkdirSync(shimsDir, { recursive: true });
    const chromeShim = path.join(shimsDir, 'chrome.exe');
    const geckoShim = path.join(shimsDir, 'firefox.exe');
    let symlinkCreated = false;
    try {
      symlinkSync(realChromeExe, chromeShim, 'file');
      symlinkSync(realGeckoExe, geckoShim, 'file');
      symlinkCreated = true;
    } catch (err) {
      if (err?.code !== 'EPERM') throw err;
    }
    if (symlinkCreated) {
      assert.deepEqual(chromiumApplication(chromeShim), { engine: 'chromium', name: 'chrome', version: '135.0.7049.52' });
      assert.equal(isGeckoExecutable(geckoShim), true);
      const cp = detectChromePlus(chromeShim);
      assert.equal(cp.detected, true);
      assert.equal(chromePlusUserDataDir(chromeShim), path.resolve(realChromeDir, '..', 'Data'));
    } else {
      console.log('NOTE: file symlink skipped due to EPERM; verifying real path detection');
      assert.deepEqual(chromiumApplication(realChromeExe), { engine: 'chromium', name: 'chrome', version: '135.0.7049.52' });
      assert.equal(isGeckoExecutable(realGeckoExe), true);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test('P1-7/P1-8: browser-signin-store custom Gecko firefoxUnsupported, sync isFileBusy symlink rejection, and 2500ms lockfile/parent.lock polling', async () => {
  const dir = mkdtempSync(path.join(process.env.WCU_TEST_OUTPUT || os.tmpdir(), 'wcu-iter3-signin-'));
  try {
    const geckoDir = path.join(dir, 'custom-gecko');
    const chromeDir = path.join(dir, 'custom-chrome');
    mkdirSync(geckoDir, { recursive: true });
    mkdirSync(chromeDir, { recursive: true });
    const geckoExe = path.join(geckoDir, 'floorp.exe');
    const chromeExe = path.join(chromeDir, 'brave.exe');
    writeFileSync(geckoExe, 'fixture');
    writeFileSync(path.join(geckoDir, 'application.ini'), `[App]\nName=Floorp\nID=${GECKO_APP_ID}\n`);
    writeFileSync(chromeExe, 'fixture');
    writeFileSync(path.join(chromeDir, 'chrome.dll'), 'fixture');

    const agentDir = path.join(dir, 'agent-browser');
    mkdirSync(agentDir, { recursive: true });

    // 1. firefoxUnsupported recognizes custom Gecko in both sync & async inspect
    const syncGecko = inspectKeptProfiles({ agentDir, settings: { browserApp: 'custom', browserPath: geckoExe }, inWsl: false });
    const asyncGecko = await inspectKeptProfilesAsync({ agentDir, settings: { browserApp: 'custom', browserPath: geckoExe }, inWsl: false });
    assert.equal(syncGecko.firefoxUnsupported, true);
    assert.equal(asyncGecko.firefoxUnsupported, true);

    const syncChrome = inspectKeptProfiles({ agentDir, settings: { browserApp: 'custom', browserPath: chromeExe }, inWsl: false });
    const asyncChrome = await inspectKeptProfilesAsync({ agentDir, settings: { browserApp: 'custom', browserPath: chromeExe }, inWsl: false });
    assert.equal(syncChrome.firefoxUnsupported, false);
    assert.equal(asyncChrome.firefoxUnsupported, false);

    // Helper: spawn a hidden PowerShell child that holds an exclusive FileShare.None lock on a file for `holdMs`.
    const holdExclusiveLock = (filePath, holdMs) => {
      const escaped = filePath.replace(/'/g, "''");
      const psScript = `$fs = [System.IO.File]::Open('${escaped}', [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None); Write-Output 'LOCKED'; Start-Sleep -Milliseconds ${holdMs}; $fs.Close()`;
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const ready = new Promise((resolve, reject) => {
        let out = '';
        child.stdout.on('data', d => {
          out += d.toString('utf8');
          if (out.includes('LOCKED')) resolve();
        });
        child.once('error', reject);
        child.once('exit', code => {
          if (!out.includes('LOCKED')) reject(new Error(`lock holder exited early (${code})`));
        });
      });
      return { child, ready };
    };

    // 2. Sync isFileBusy MUST reject symlinked lockfile (never treat symlink pointing to an external locked file as busy)
    const outsideTarget = path.join(dir, 'outside-locked.dat');
    writeFileSync(outsideTarget, 'x');
    const symProfile = path.join(agentDir, 'kept-edge');
    mkdirSync(symProfile, { recursive: true });
    let linkOk = false;
    try {
      symlinkSync(outsideTarget, path.join(symProfile, 'lockfile'), 'file');
      linkOk = true;
    } catch (err) {
      if (err?.code !== 'EPERM') throw err;
    }
    if (linkOk && process.platform === 'win32') {
      const holder = holdExclusiveLock(outsideTarget, 1500);
      try {
        await holder.ready;
        const inspected = inspectKeptProfiles({ agentDir, inWsl: false });
        const edgeEntry = inspected.profiles.find(p => p.id === 'kept-edge');
        assert.ok(edgeEntry);
        assert.equal(edgeEntry.active, false, 'sync isFileBusy must ignore symlinked lockfile');
      } finally {
        holder.child.kill();
        await delay(100);
      }
    }
    rmSync(symProfile, { recursive: true, force: true });

    // 3. removeProfileDir polls lockfile & parent.lock up to 2500ms:
    //    (a) transient lock (~350ms) succeeds cleanly after waiting!
    if (process.platform === 'win32') {
      const chromeProf = path.join(agentDir, 'kept-chrome');
      mkdirSync(chromeProf, { recursive: true });
      const lockfile = path.join(chromeProf, 'lockfile');
      writeFileSync(lockfile, 'x');
      const h1 = holdExclusiveLock(lockfile, 350);
      await h1.ready;
      const clearedChrome = await clearKeptProfiles({ agentDir, target: 'single', id: 'kept-chrome', inWsl: false });
      assert.equal(clearedChrome.ok, true, `transient Chromium lockfile release must succeed: ${JSON.stringify(clearedChrome)}`);
      assert.deepEqual(clearedChrome.removed, ['kept-chrome']);

      const ffId = 'kept-firefox-0123456789abcdef';
      const ffProf = path.join(agentDir, ffId);
      mkdirSync(ffProf, { recursive: true });
      const parentLock = path.join(ffProf, 'parent.lock');
      writeFileSync(parentLock, 'x');
      const h2 = holdExclusiveLock(parentLock, 350);
      await h2.ready;
      const clearedFf = await clearKeptProfiles({ agentDir, target: 'single', id: ffId, inWsl: false });
      assert.equal(clearedFf.ok, true, `transient Firefox parent.lock release must succeed: ${JSON.stringify(clearedFf)}`);
      assert.deepEqual(clearedFf.removed, [ffId]);

      // (b) persistent lock held >2500ms returns reason:'busy' after polling >=2400ms
      mkdirSync(ffProf, { recursive: true });
      writeFileSync(parentLock, 'x');
      const h3 = holdExclusiveLock(parentLock, 6000);
      try {
        await h3.ready;
        const tStart = Date.now();
        const busyRes = await clearKeptProfiles({ agentDir, target: 'single', id: ffId, inWsl: false });
        const waited = Date.now() - tStart;
        assert.equal(busyRes.ok, false);
        assert.equal(busyRes.reason, 'busy');
        assert.deepEqual(busyRes.busy, [ffId]);
        assert.ok(waited >= 2300, `removeProfileDir must poll ~2500ms before returning busy (waited ${waited}ms)`);
      } finally {
        h3.child.kill();
        await delay(150);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test('P2-4: shouldBlockSubresourceInSharedAllowlist fails closed when sites=[], and isSignInPolicyTightening flags adding sites in isolated mode', () => {
  // Empty sites with unknownHistory: true MUST fail-closed
  const unk = shouldBlockSubresourceInSharedAllowlist('https://cdn.jsdelivr.net/app.js', {
    sites: [],
    match: 'subdomains',
    unknownHistory: true,
  });
  assert.equal(unk.blocked, true);
  assert.equal(unk.reason, 'unknownHistory');

  // Empty sites with historicalSites MUST block historical domains & their subdomains
  const hist = shouldBlockSubresourceInSharedAllowlist('https://idp.example.com/pixel.gif', {
    sites: [],
    match: 'subdomains',
    historicalSites: ['idp.example.com'],
    unknownHistory: false,
  });
  assert.equal(hist.blocked, true);
  assert.equal(hist.reason, 'removedSiteCookieScope');

  const histSub = shouldBlockSubresourceInSharedAllowlist('https://sub.idp.example.com/api', {
    sites: [],
    match: 'exact',
    historicalSites: ['idp.example.com'],
  });
  assert.equal(histSub.blocked, true);
  assert.equal(histSub.reason, 'removedSiteCookieScope');

  // Unrelated CDN remains allowed when history is known and doesn't overlap
  const unrelated = shouldBlockSubresourceInSharedAllowlist('https://cdn.jsdelivr.net/app.js', {
    sites: [],
    match: 'subdomains',
    historicalSites: ['idp.example.com'],
    unknownHistory: false,
  });
  assert.equal(unrelated.blocked, false);

  // isSignInPolicyTightening in isolated mode: adding a site tightens!
  const isoA = {
    browserEnabled: true,
    browserSignIn: true,
    browserSignInMode: 'allowlist',
    browserSignInMatch: 'subdomains',
    browserSignInIsolation: 'isolated',
    browserSignInSites: ['example.com'],
  };
  const isoAB = { ...isoA, browserSignInSites: ['example.com', 'other.example.org'] };
  const isoChild = { ...isoA, browserSignInSites: ['example.com', 'admin.example.com'] };
  const isoSameOrder = { ...isoA, browserSignInSites: ['example.com'] };
  assert.equal(isSignInPolicyTightening(isoA, isoAB), true, 'adding a site in isolated mode must tighten');
  assert.equal(isSignInPolicyTightening(isoA, isoChild), true, 'adding a more-specific subdomain in isolated mode must tighten');
  assert.equal(isSignInPolicyTightening(isoA, isoSameOrder), false, 'unchanged sites must not tighten');
  assert.equal(
    isSignInPolicyTightening(isoAB, { ...isoA, browserSignInSites: ['other.example.org', 'example.com'] }),
    false,
    'reordering identical sites must not tighten',
  );

  // Adding a site in shared mode is NOT tightening (it expands the shared allowlist)
  const sharedA = { ...isoA, browserSignInIsolation: 'shared' };
  const sharedAB = { ...sharedA, browserSignInSites: ['example.com', 'other.example.org'] };
  assert.equal(isSignInPolicyTightening(sharedA, sharedAB), false, 'adding a site in shared mode must not tighten');
  assert.equal(isSignInPolicyTightening(sharedAB, sharedA), true, 'removing a site in shared mode must tighten');
});

console.log(JSON.stringify({ passed: true, tests: passed }));
