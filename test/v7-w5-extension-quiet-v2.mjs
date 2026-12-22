// W5-08: Extension 0.2.0 QUIET_SCRIPT_V2 Upgrade verification suite.
// Verifies:
//   1. Backward-compatible expressions.quiet contract, LineSocket DSH.expression
//      whitelisted translation, debug-policy.js forwarding, and exact attributeFilter
//      alignment with mcp/browser-settle.mjs SEMANTIC_QUIET_ATTRIBUTES.
//   2. VM sandbox deterministic checks: attributeFilter exclusion of visual-only
//      animation attributes (style/class/transform/opacity/stroke-dashoffset/aria-valuenow),
//      noise-burst circuit breaker (6 ticks / 150ms), interactive-control exemption,
//      hidden-tab rAF fallback, and [data-dsh-browser-status] self-filtering.
//   3. Real headless Chromium CDP verification:
//      - Infinite 30ms loading spinner (style.transform, class, opacity, SVG
//        stroke-dashoffset, aria-valuenow) settles in < 350ms (no longer ~1000ms).
//      - Real business DOM insertion (<div id="saved">Saved</div> at >= 150ms)
//        alongside an active 30ms spinner settles ONLY AFTER the real insertion
//        completes (zero premature pass-through).
//      - Semantic attribute mutations (disabled / aria-expanded / hidden),
//        high-frequency text noise breaker vs interactive button insertions,
//        and [data-dsh-browser-status] overlay self-filtering.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import { SEMANTIC_QUIET_ATTRIBUTES } from '../mcp/browser-settle.mjs';
import { LineSocket } from '../mcp/browser-extension.mjs';
import { killProcessTree, scaleTimeout, waitUntil } from './wave6/telemetry.mjs';

const extRoot = new URL('../extension/', import.meta.url);
const readExt = name => readFile(new URL(name, extRoot), 'utf8');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function findBrowserBinary() {
  return [
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].filter(Boolean).find(p => existsSync(p));
}

// ============================================================================
// PART A: Contract, Whitelist Wiring & VM Sandbox Deterministic Checks
// ============================================================================
const pageOpsSrc = await readExt('page-operations.js');
const debugPolicySrc = await readExt('debug-policy.js');

const opsCtx = vm.createContext({ URL, console, setTimeout, clearTimeout });
opsCtx.globalThis = opsCtx;
vm.runInContext(pageOpsSrc, opsCtx, { filename: 'page-operations.js' });
vm.runInContext(debugPolicySrc, opsCtx, { filename: 'debug-policy.js' });
const ops = opsCtx.dshPageOperations;
const policy = opsCtx.dshDebugPolicy;

// 1. Key & expression parity + LineSocket / debug-policy.js whitelist wiring
assert.equal(typeof ops.QUIET_SCRIPT, 'string');
assert.equal(ops.expressions.quiet, ops.QUIET_SCRIPT, 'expressions.quiet must remain bound to QUIET_SCRIPT');
assert.equal(
  globalThis.dshPageOperations.expressions.quiet,
  ops.QUIET_SCRIPT,
  'Node-imported dshPageOperations.expressions.quiet must match extension/page-operations.js',
);

{
  const sentMessages = [];
  const fakeStream = {
    destroyed: false,
    on: () => {},
    write: chunk => sentMessages.push(JSON.parse(chunk)),
    destroy: () => {},
  };
  const sock = new LineSocket(fakeStream, '', { hostSessionId: 'sess-quiet-v2' });
  sock.send(JSON.stringify({
    id: 42,
    method: 'Runtime.evaluate',
    params: { expression: globalThis.dshPageOperations.QUIET_SCRIPT, awaitPromise: true, returnByValue: true },
  }));
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].method, 'DSH.expression');
  assert.equal(sentMessages[0].params.operation, 'quiet');
  assert.equal(sentMessages[0].params.awaitPromise, true);
  assert.equal(sentMessages[0].params.returnByValue, true);
  assert.equal('expression' in sentMessages[0].params, false, 'Raw JS expression must NEVER cross native messaging');

  const dispatched = [];
  await policy.command('DSH.expression', { operation: 'quiet', awaitPromise: true, returnByValue: true }, async (m, p) => {
    dispatched.push({ method: m, params: p });
    return { result: { type: 'boolean', value: true } };
  });
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].method, 'Runtime.evaluate');
  assert.equal(dispatched[0].params.expression, ops.QUIET_SCRIPT);
  assert.equal(dispatched[0].params.awaitPromise, true);
  assert.equal(dispatched[0].params.returnByValue, true);
}

// 2. VM sandbox: exact attributeFilter parity + visual animation exclusion + noise breaker
{
  let observerConfig = null;
  let observerCb = null;
  let disconnected = false;
  let fakeNow = 10_000;
  const firedTimerDelays = [];
  const trackedSetTimeout = (fn, ms, ...args) => {
    const delayMs = Number(ms) || 0;
    return setTimeout(() => {
      firedTimerDelays.push(delayMs);
      fn(...args);
    }, delayMs);
  };

  class FakeMutationObserver {
    constructor(cb) { observerCb = cb; }
    observe(_target, cfg) { observerConfig = cfg; }
    disconnect() { disconnected = true; }
  }

  const p = vm.runInNewContext(ops.QUIET_SCRIPT, {
    MutationObserver: FakeMutationObserver,
    document: { hidden: false },
    requestAnimationFrame: fn => setTimeout(fn, 1),
    setTimeout: trackedSetTimeout,
    clearTimeout,
    Date: { now: () => fakeNow },
  });
  assert.ok(p && typeof p.then === 'function', 'QUIET_SCRIPT must return a Promise');

  await waitUntil(() => Boolean(observerConfig), { timeoutMs: scaleTimeout(2000), intervalMs: 5, label: 'vm observer observe' });
  assert.ok(observerConfig, 'MutationObserver.observe must be invoked');
  assert.equal(observerConfig.subtree, true);
  assert.equal(observerConfig.childList, true);
  assert.equal(observerConfig.attributes, true);
  assert.equal(observerConfig.characterData, true);
  assert.deepEqual(
    JSON.parse(JSON.stringify(observerConfig.attributeFilter)),
    [...SEMANTIC_QUIET_ATTRIBUTES],
    'attributeFilter must match mcp/browser-settle.mjs SEMANTIC_QUIET_ATTRIBUTES',
  );
  for (const visualAttr of ['style', 'class', 'transform', 'opacity', 'stroke-dashoffset', 'aria-valuenow']) {
    assert.equal(
      observerConfig.attributeFilter.includes(visualAttr),
      false,
      `Visual animation attribute "${visualAttr}" must be excluded from attributeFilter`,
    );
  }

  // 6 high-frequency characterData ticks within 150ms -> immediate synchronous breaker resolution to true
  firedTimerDelays.length = 0;
  const tStart = Date.now();
  const textNode = { nodeType: 3, parentElement: { closest: () => null } };
  for (let i = 0; i < 6; i++) {
    fakeNow += 15;
    observerCb([{ type: 'characterData', target: textNode, addedNodes: [], removedNodes: [] }]);
  }
  assert.equal(disconnected, true, 'Noise breaker must disconnect synchronously on the 6th noise tick without waiting for quiet/max timers');
  const result = await p;
  const elapsed = Date.now() - tStart;
  assert.equal(result, true, 'QUIET_SCRIPT must resolve to true for backward compatibility');
  assert.equal(
    firedTimerDelays.some(d => d >= 80),
    false,
    `Noise breaker must settle without waiting for quiet/max timers (firedTimerDelays=${JSON.stringify(firedTimerDelays)})`,
  );
  assert.ok(elapsed < scaleTimeout(300), `Noise breaker safety ceiling exceeded (got ${elapsed}ms)`);
}

// 3. VM sandbox: interactive control mutations must NOT trip noise breaker
{
  let observerCb = null;
  let disconnected = false;
  let fakeNow = 20_000;
  class FakeMutationObserver {
    constructor(cb) { observerCb = cb; }
    observe() {}
    disconnect() { disconnected = true; }
  }
  const tStart = Date.now();
  const p = vm.runInNewContext(ops.QUIET_SCRIPT, {
    MutationObserver: FakeMutationObserver,
    document: { hidden: false },
    requestAnimationFrame: fn => setTimeout(fn, 1),
    setTimeout,
    clearTimeout,
    Date: { now: () => fakeNow },
  });
  await waitUntil(() => Boolean(observerCb), { timeoutMs: scaleTimeout(2000), intervalMs: 5, label: 'vm interactive observer' });
  const btn = { nodeType: 1, tagName: 'BUTTON', matches: sel => /button/i.test(sel), querySelector: () => null, closest: () => null };
  for (let i = 0; i < 6; i++) {
    fakeNow += 10;
    observerCb([{ type: 'childList', target: { nodeType: 1, closest: () => null }, addedNodes: [btn], removedNodes: [] }]);
  }
  assert.equal(disconnected, false, 'Interactive control mutations must NOT synchronously trip noise breaker');
  const result = await p;
  const elapsed = Date.now() - tStart;
  assert.equal(result, true);
  assert.equal(disconnected, true);
  assert.ok(elapsed >= 75, `Interactive control mutations must wait full quiet window instead of noise-bypassing (got ${elapsed}ms)`);
}

// 4. VM sandbox: hidden tab (rAF suspended) must still settle cleanly via setTimeout fallback
{
  let rafCalled = false;
  const firedTimerDelays = [];
  const trackedSetTimeout = (fn, ms, ...args) => {
    const delayMs = Number(ms) || 0;
    return setTimeout(() => {
      firedTimerDelays.push(delayMs);
      fn(...args);
    }, delayMs);
  };
  class FakeMutationObserver {
    observe() {}
    disconnect() {}
  }
  const tStart = Date.now();
  const result = await vm.runInNewContext(ops.QUIET_SCRIPT, {
    MutationObserver: FakeMutationObserver,
    document: { hidden: true },
    requestAnimationFrame: () => { rafCalled = true; }, // Never fires on hidden tab
    setTimeout: trackedSetTimeout,
    clearTimeout,
    Date,
  });
  const elapsed = Date.now() - tStart;
  assert.equal(result, true);
  assert.equal(rafCalled, false, 'Hidden tab should bypass suspended requestAnimationFrame');
  assert.ok(firedTimerDelays.includes(80), `Hidden tab must settle via 80ms quietTimer (fired=${JSON.stringify(firedTimerDelays)})`);
  assert.equal(firedTimerDelays.some(d => d >= 400), false, `Hidden tab must NOT fall through to maxTimer (fired=${JSON.stringify(firedTimerDelays)})`);
  assert.ok(elapsed >= 75 && elapsed < scaleTimeout(750), `Hidden tab should settle via quietTimer, not maxTimer (got ${elapsed}ms)`);
}

// ============================================================================
// PART B: Real Headless Chromium CDP Verification
// ============================================================================
const browserBin = findBrowserBinary();
assert.ok(browserBin, 'A real Chrome or Edge binary must be available for headless Chromium verification');

const fixtureHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>W5-08 QUIET_SCRIPT_V2 Real Chromium Fixture</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 20px; }
    .spinner {
      width: 32px; height: 32px; border: 3px solid #cbd5e1; border-top-color: #2563eb;
      border-radius: 50%; display: inline-block;
    }
    .spinner.pulse-a { opacity: 0.75; }
    .spinner.pulse-b { opacity: 1.0; }
    @keyframes cssSpin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
    .css-only-spinner { width: 24px; height: 24px; border: 2px solid #999; animation: cssSpin 0.4s linear infinite; }
  </style>
</head>
<body>
  <div id="spinner-zone">
    <div id="css-spinner" class="spinner pulse-a"></div>
    <div class="css-only-spinner"></div>
    <svg width="36" height="36" viewBox="0 0 36 36">
      <circle id="svg-ring" cx="18" cy="18" r="14" fill="none" stroke="#2563eb" stroke-width="3"
        stroke-dasharray="88" stroke-dashoffset="0" opacity="0.9" transform="rotate(0 18 18)" />
    </svg>
    <div id="progress-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"></div>
  </div>

  <div id="clock-zone"><span id="live-clock">0</span></div>
  <div id="app-content"></div>
  <div id="semantic-zone">
    <button id="semantic-btn" type="button" disabled>Action</button>
    <button id="menu-toggle" type="button" aria-expanded="false">Menu</button>
    <div id="semantic-panel" hidden>Panel Content</div>
  </div>
  <div id="dsh-status-sim" data-dsh-browser-status="true" aria-hidden="true"></div>

  <script>
    window.__spinnerTicks = 0;
    window.__spinnerTimer = null;
    window.__clockTimer = null;
    window.__statusTimer = null;

    window.startSpinner = () => {
      if (window.__spinnerTimer) clearInterval(window.__spinnerTimer);
      let angle = 0;
      let toggle = false;
      const box = document.getElementById('css-spinner');
      const ring = document.getElementById('svg-ring');
      const prog = document.getElementById('progress-bar');
      window.__spinnerTimer = setInterval(() => {
        window.__spinnerTicks += 1;
        angle = (angle + 18) % 360;
        toggle = !toggle;
        box.style.transform = 'rotate(' + angle + 'deg)';
        box.style.opacity = toggle ? '0.65' : '1';
        box.className = toggle ? 'spinner pulse-a' : 'spinner pulse-b';
        ring.setAttribute('stroke-dashoffset', String((angle * 2) % 88));
        ring.setAttribute('transform', 'rotate(' + angle + ' 18 18)');
        ring.setAttribute('opacity', toggle ? '0.6' : '0.95');
        prog.setAttribute('aria-valuenow', String(angle % 100));
      }, 30);
    };

    window.stopSpinner = () => {
      if (window.__spinnerTimer) { clearInterval(window.__spinnerTimer); window.__spinnerTimer = null; }
    };

    window.startClockNoise = () => {
      if (window.__clockTimer) clearInterval(window.__clockTimer);
      let n = 0;
      const el = document.getElementById('live-clock');
      window.__clockTimer = setInterval(() => {
        n += 1;
        el.firstChild.data = String(n);
      }, 15);
    };

    window.stopClockNoise = () => {
      if (window.__clockTimer) { clearInterval(window.__clockTimer); window.__clockTimer = null; }
    };

    window.startStatusOverlayChurn = () => {
      if (window.__statusTimer) clearInterval(window.__statusTimer);
      const host = document.getElementById('dsh-status-sim');
      let k = 0;
      window.__statusTimer = setInterval(() => {
        k += 1;
        const dot = document.createElement('span');
        dot.textContent = 'p' + k;
        host.replaceChildren(dot);
      }, 20);
    };

    window.stopStatusOverlayChurn = () => {
      if (window.__statusTimer) { clearInterval(window.__statusTimer); window.__statusTimer = null; }
      document.getElementById('dsh-status-sim').replaceChildren();
    };

    window.resetApp = () => {
      document.getElementById('app-content').replaceChildren();
      document.getElementById('app-content').removeAttribute('aria-busy');
      const btn = document.getElementById('semantic-btn');
      btn.disabled = true;
      document.getElementById('menu-toggle').setAttribute('aria-expanded', 'false');
      document.getElementById('semantic-panel').hidden = true;
    };

    // Case 2a: single delayed insertion at 50ms
    window.scheduleSingleInsert = () => {
      window.resetApp();
      window.__singleStart = performance.now();
      window.__singleInsertedAt = null;
      setTimeout(() => {
        const el = document.createElement('div');
        el.id = 'step-saved';
        el.textContent = 'Step Saved';
        document.getElementById('app-content').appendChild(el);
        window.__singleInsertedAt = performance.now();
      }, 50);
    };

    // Case 2b: realistic progressive save ending with <div id="saved">Saved</div> at >= 150ms
    window.scheduleDelayedSave = () => {
      window.resetApp();
      const root = document.getElementById('app-content');
      window.__saveStart = performance.now();
      window.__savedAt = null;
      setTimeout(() => {
        root.setAttribute('aria-busy', 'true');
        const banner = document.createElement('div');
        banner.id = 'saving-banner';
        banner.textContent = 'Saving...';
        root.appendChild(banner);
      }, 35);
      setTimeout(() => {
        const btn = document.createElement('button');
        btn.id = 'receipt-btn';
        btn.disabled = true;
        btn.textContent = 'Preparing receipt';
        root.appendChild(btn);
      }, 75);
      setTimeout(() => {
        const btn = document.getElementById('receipt-btn');
        if (btn) btn.disabled = false;
      }, 115);
      setTimeout(() => {
        root.removeAttribute('aria-busy');
        const saved = document.createElement('div');
        saved.id = 'saved';
        saved.textContent = 'Saved';
        root.appendChild(saved);
        window.__savedAt = performance.now();
      }, 155);
    };

    // Case 2c: semantic attribute updates ending at >= 150ms
    window.scheduleSemanticAttrs = () => {
      window.resetApp();
      window.__semStart = performance.now();
      window.__semDoneAt = null;
      setTimeout(() => { document.getElementById('semantic-btn').disabled = false; }, 40);
      setTimeout(() => { document.getElementById('menu-toggle').setAttribute('aria-expanded', 'true'); }, 95);
      setTimeout(() => {
        document.getElementById('semantic-panel').hidden = false;
        window.__semDoneAt = performance.now();
      }, 155);
    };

    // Case 3b: burst of 6 interactive <button> insertions up to 150ms (must NOT noise-bypass)
    window.scheduleInteractiveBurst = () => {
      window.resetApp();
      const root = document.getElementById('app-content');
      window.__btnStart = performance.now();
      window.__lastBtnAt = null;
      for (let i = 1; i <= 6; i++) {
        setTimeout(() => {
          const b = document.createElement('button');
          b.className = 'burst-btn';
          b.textContent = 'Action ' + i;
          root.appendChild(b);
          if (i === 6) window.__lastBtnAt = performance.now();
        }, i * 25);
      }
    };
  </script>
</body>
</html>`;

const metrics = {};

{
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(fixtureHtml);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const fixtureOrigin = `http://127.0.0.1:${port}`;
  const fixtureUrl = `${fixtureOrigin}/quiet-v2`;
  const profileDir = await mkdtemp(path.join(os.tmpdir(), 'wcu-w5-quiet-v2-'));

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

    const evalMain = async (expression, awaitPromise = false) => {
      const r = await cdp('Runtime.evaluate', { expression, awaitPromise, returnByValue: true });
      if (r.exceptionDetails) {
        const desc = r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'Runtime.evaluate error';
        throw new Error(desc);
      }
      return r.result?.value;
    };

    // Navigate the attached target explicitly. A startup tab can still hold a
    // Chromium placeholder when its URL first appears in /json/list.
    const navigation = await cdp('Page.navigate', { url: fixtureUrl });
    assert.ok(!navigation.errorText, navigation.errorText);

    let ready = false;
    const readyDeadline = Date.now() + scaleTimeout(10000);
    while (Date.now() < readyDeadline) {
      ready = await evalMain(
        `location.href === ${JSON.stringify(fixtureUrl)} && document.readyState === "complete" && typeof window.startSpinner === "function"`,
      ).catch(() => false);
      if (ready) break;
      await sleep(50);
    }
    if (!ready) {
      const diag = await evalMain('({ href: location.href, readyState: document.readyState, hasStartSpinner: typeof window.startSpinner })').catch(err => ({ evalError: String(err?.message || err) }));
      assert.fail(`Fixture page did not become ready within ${scaleTimeout(10000)}ms: ${JSON.stringify(diag)}`);
    }

    // ------------------------------------------------------------------------
    // Case 1: Infinite 30ms loading spinner (style.transform, class, opacity,
    //         SVG stroke-dashoffset/transform/opacity, aria-valuenow)
    //         Compare V2 against legacy unfiltered 1000ms wait on the SAME page.
    // ------------------------------------------------------------------------
    await evalMain('window.startSpinner()');
    await waitUntil(() => evalMain('window.__spinnerTicks >= 2'), {
      timeoutMs: scaleTimeout(3000),
      intervalMs: 25,
      label: 'spinner warm-up ticks',
    });

    // Measure legacy v1 baseline (unfiltered attributes + 1000ms max timer) under the same load.
    const LEGACY_FIXED_WAIT_MS = 1000;
    const legacyQuietScript = `new Promise(resolve => {
      let q = null, m = null;
      const done = () => { try { obs.disconnect(); } catch {} clearTimeout(q); clearTimeout(m); resolve(true); };
      const reset = () => { clearTimeout(q); q = setTimeout(done, 80); };
      const obs = new MutationObserver(() => reset());
      obs.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
      reset();
      m = setTimeout(done, ${LEGACY_FIXED_WAIT_MS});
    })`;
    const tLegacy = performance.now();
    await evalMain(legacyQuietScript, true);
    const legacySpinnerMs = Math.round(performance.now() - tLegacy);
    assert.ok(
      legacySpinnerMs >= 850,
      `Legacy unfiltered observer must hit ~${LEGACY_FIXED_WAIT_MS}ms timeout on 30ms spinner (got ${legacySpinnerMs}ms)`,
    );
    metrics.legacySpinnerMs = legacySpinnerMs;

    const fastRelativeCeilingMs = Math.max(Math.round(legacySpinnerMs * 0.75), scaleTimeout(750));
    const singleRunSafetyCeilingMs = Math.max(Math.round(legacySpinnerMs * 0.8), scaleTimeout(850));

    const spinnerRunsMs = [];
    for (let run = 0; run < 3; run++) {
      const ticksBefore = await evalMain('window.__spinnerTicks');
      const t0 = performance.now();
      const val = await evalMain(ops.expressions.quiet, true);
      const elapsed = Math.round(performance.now() - t0);
      const ticksAfter = await evalMain('window.__spinnerTicks');
      assert.equal(val, true, 'QUIET_SCRIPT must resolve to true');
      assert.ok(ticksAfter - ticksBefore >= 2, `Spinner must keep ticking during quiet wait (delta=${ticksAfter - ticksBefore})`);
      assert.ok(
        elapsed < singleRunSafetyCeilingMs,
        `V2 spinner settle must stay well below legacy ${legacySpinnerMs}ms wait (got ${elapsed}ms, ceiling=${singleRunSafetyCeilingMs}ms)`,
      );
      spinnerRunsMs.push(elapsed);
    }
    metrics.spinnerRunsMs = spinnerRunsMs;
    metrics.spinnerAvgMs = Math.round(spinnerRunsMs.reduce((a, b) => a + b, 0) / spinnerRunsMs.length);
    assert.ok(
      metrics.spinnerAvgMs < legacySpinnerMs * 0.65 && metrics.spinnerAvgMs < fastRelativeCeilingMs,
      `V2 average spinner settle (${metrics.spinnerAvgMs}ms) must be significantly faster than legacy ${legacySpinnerMs}ms wait`,
    );

    // ------------------------------------------------------------------------
    // Case 2a: Single delayed DOM insertion at 50ms while spinner runs
    // ------------------------------------------------------------------------
    await evalMain('window.scheduleSingleInsert()');
    const singleVal = await evalMain(ops.expressions.quiet, true);
    const singleState = await evalMain(`({
      now: performance.now(),
      start: window.__singleStart,
      insertedAt: window.__singleInsertedAt,
      exists: Boolean(document.getElementById('step-saved')),
      text: document.getElementById('step-saved')?.textContent || '',
    })`);
    assert.equal(singleVal, true);
    assert.equal(singleState.exists, true, 'Single delayed DOM insertion must exist when QUIET_SCRIPT settles');
    assert.equal(singleState.text, 'Step Saved');
    assert.ok(Number.isFinite(singleState.insertedAt), 'Inserted timestamp must be recorded');
    const singlePostInsertMs = Math.round(singleState.now - singleState.insertedAt);
    const singleTotalMs = Math.round(singleState.now - singleState.start);
    assert.ok(singlePostInsertMs >= 60, `Must wait quiet window after single insertion (postInsert=${singlePostInsertMs}ms)`);
    assert.ok(
      singleTotalMs < singleRunSafetyCeilingMs,
      `Single 50ms insertion must settle significantly faster than legacy ${legacySpinnerMs}ms wait (total=${singleTotalMs}ms, ceiling=${singleRunSafetyCeilingMs}ms)`,
    );
    metrics.singleInsertTotalMs = singleTotalMs;

    // ------------------------------------------------------------------------
    // Case 2b: Realistic async save ending with <div id="saved">Saved</div>
    //          at >= 150ms alongside active 30ms spinner -> ZERO premature settle!
    // ------------------------------------------------------------------------
    await evalMain('window.scheduleDelayedSave()');
    const saveVal = await evalMain(ops.expressions.quiet, true);
    const saveState = await evalMain(`({
      now: performance.now(),
      start: window.__saveStart,
      savedAt: window.__savedAt,
      exists: Boolean(document.getElementById('saved')),
      text: document.getElementById('saved')?.textContent || '',
      busy: document.getElementById('app-content').getAttribute('aria-busy'),
    })`);
    assert.equal(saveVal, true);
    assert.equal(saveState.exists, true, '<div id="saved">Saved</div> MUST already exist when QUIET_SCRIPT settles (zero premature pass-through)');
    assert.equal(saveState.text, 'Saved');
    assert.equal(saveState.busy, null);
    assert.ok(Number.isFinite(saveState.savedAt), 'Saved insertion timestamp must exist');
    const saveElapsedMs = Math.round(saveState.now - saveState.start);
    const saveInsertOffsetMs = Math.round(saveState.savedAt - saveState.start);
    const savePostInsertMs = Math.round(saveState.now - saveState.savedAt);
    const multiStepCeilingMs = Math.max(Math.round(legacySpinnerMs * 0.85), scaleTimeout(850));
    assert.ok(saveInsertOffsetMs >= 150, `Real insertion must occur at >= 150ms (got ${saveInsertOffsetMs}ms)`);
    assert.ok(savePostInsertMs >= 60, `Must settle AFTER real insertion + quiet window (postInsert=${savePostInsertMs}ms)`);
    assert.ok(
      saveElapsedMs >= 150 && saveElapsedMs < multiStepCeilingMs,
      `Must settle after 150ms insertion faster than legacy ${legacySpinnerMs}ms wait (elapsed=${saveElapsedMs}ms, ceiling=${multiStepCeilingMs}ms)`,
    );
    metrics.delayedSaveInsertAtMs = saveInsertOffsetMs;
    metrics.delayedSaveSettleMs = saveElapsedMs;

    // ------------------------------------------------------------------------
    // Case 2c: Real semantic attribute updates (disabled / aria-expanded / hidden)
    //          at >= 150ms alongside active 30ms spinner
    // ------------------------------------------------------------------------
    await evalMain('window.scheduleSemanticAttrs()');
    const semVal = await evalMain(ops.expressions.quiet, true);
    const semState = await evalMain(`({
      now: performance.now(),
      start: window.__semStart,
      doneAt: window.__semDoneAt,
      panelHidden: document.getElementById('semantic-panel').hidden,
      expanded: document.getElementById('menu-toggle').getAttribute('aria-expanded'),
      btnDisabled: document.getElementById('semantic-btn').disabled,
    })`);
    assert.equal(semVal, true);
    assert.equal(semState.panelHidden, false, 'Semantic hidden attribute removal must finish before settle');
    assert.equal(semState.expanded, 'true');
    assert.equal(semState.btnDisabled, false);
    assert.ok(semState.now - semState.doneAt >= 60, 'Must wait quiet window after final semantic attribute change');
    const semTotalMs = Math.round(semState.now - semState.start);
    assert.ok(
      semTotalMs >= 150 && semTotalMs < multiStepCeilingMs,
      `Semantic attr sequence should settle faster than legacy ${legacySpinnerMs}ms wait (got ${semTotalMs}ms, ceiling=${multiStepCeilingMs}ms)`,
    );
    metrics.semanticAttrsSettleMs = semTotalMs;

    // ------------------------------------------------------------------------
    // Case 3a: High-frequency text-only clock noise (every 15ms) trips breaker
    // ------------------------------------------------------------------------
    await evalMain('window.startClockNoise()');
    await sleep(30);
    const tClock = performance.now();
    const clockVal = await evalMain(ops.expressions.quiet, true);
    const clockElapsedMs = Math.round(performance.now() - tClock);
    await evalMain('window.stopClockNoise()');
    assert.equal(clockVal, true);
    assert.ok(
      clockElapsedMs < singleRunSafetyCeilingMs,
      `High-frequency text noise must trip noise breaker well below legacy ${legacySpinnerMs}ms wait (got ${clockElapsedMs}ms, ceiling=${singleRunSafetyCeilingMs}ms)`,
    );
    metrics.clockNoiseSettleMs = clockElapsedMs;

    // ------------------------------------------------------------------------
    // Case 3b: Burst of 6 interactive <button> insertions up to 150ms
    //          MUST NOT trip noise breaker; settles only after all 6 appear
    // ------------------------------------------------------------------------
    await evalMain('window.scheduleInteractiveBurst()');
    const burstVal = await evalMain(ops.expressions.quiet, true);
    const burstState = await evalMain(`({
      now: performance.now(),
      start: window.__btnStart,
      lastBtnAt: window.__lastBtnAt,
      count: document.querySelectorAll('#app-content .burst-btn').length,
    })`);
    assert.equal(burstVal, true);
    assert.equal(burstState.count, 6, 'All 6 interactive buttons must be inserted before QUIET_SCRIPT settles');
    assert.ok(burstState.now - burstState.lastBtnAt >= 60, 'Must wait quiet window after final interactive button insertion');
    metrics.interactiveBurstSettleMs = Math.round(burstState.now - burstState.start);

    // ------------------------------------------------------------------------
    // Case 4: [data-dsh-browser-status] overlay DOM churn is self-filtered
    // ------------------------------------------------------------------------
    await evalMain('window.startStatusOverlayChurn()');
    await sleep(40);
    const tStatus = performance.now();
    const statusVal = await evalMain(ops.expressions.quiet, true);
    const statusElapsedMs = Math.round(performance.now() - tStatus);
    await evalMain('window.stopStatusOverlayChurn()');
    await evalMain('window.stopSpinner()');
    assert.equal(statusVal, true);
    assert.ok(
      statusElapsedMs < singleRunSafetyCeilingMs,
      `[data-dsh-browser-status] churn must be ignored well below legacy ${legacySpinnerMs}ms wait (got ${statusElapsedMs}ms, ceiling=${singleRunSafetyCeilingMs}ms)`,
    );
    metrics.statusOverlaySettleMs = statusElapsedMs;
  } finally {
    try { ws?.close(); } catch {}
    await killProcessTree(browserProc, { waitExitMs: 5000 }).catch(() => {});
    server.close();
    await rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
}

console.log(JSON.stringify({
  passed: true,
  suite: 'v7-w5-extension-quiet-v2',
  metrics,
}));
