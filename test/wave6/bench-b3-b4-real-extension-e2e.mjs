// Wave 6 Benchmark B3-B4: Real Chromium/Edge `--load-extension=` Extension 0.2.1
// + Native Messaging Host + Multi-Session Broker Live E2E Benchmark.
//
// Hygiene & Isolation:
//   - Isolated private temp root (`mkdtemp`) with isolated browser profile, isolated
//     download dir, isolated LOCALAPPDATA, random Named Pipe, and ephemeral HKCU
//     NativeMessagingHosts registration deleted & verified gone in `finally`.
//   - Auto-detects real Edge/Chrome/Chromium/Brave binary via `mcp/browser-detection.mjs`.
//   - Preflights extension Service Worker loading and classifies failures strictly into
//     `extension_not_loaded` | `host_not_connected` | `brand_identity_mismatch`.
//   - Supports `--strict` / `WCU_STRICT_NO_SKIP=1` and `--report=<path>` JSON output.
//   - Tracks full Chromium + native host process tree via `createTelemetrySession`
//     & `createProcessGuard` and kills the entire tree via `killProcessTree` in
//     `finally` with a 0-orphan assertion.
//
// Scenarios:
//   B3 — Extension 0.2.1 Core Capabilities Live:
//     1. Real Edge/Chrome loads unpacked `extension/` v0.2.1 and connects to real
//        `extension-host/host.mjs` + `BrowserLane`.
//     2. `SystemInfo.getProcessInfo` returns real non-zero `browser.pid` (closing W6R-07 G3-1).
//     3. Opens local `127.0.0.1:0` pages: ordinary form, high-noise CSS/SVG/ARIA spinner,
//        CSV download, Shadow DOM + ARIA controls, WebMCP declarative `<form toolname="export_report">`.
//     4. `QUIET_SCRIPT_V2` executes cleanly through real `chrome.debugger` + `DSH.expression`
//        without stalling on the 30ms spinner, while still waiting for real async DOM updates.
//     5. `DSH.focusTab` cleanly switches active tab focus back and forth across tabs.
//     6. Extension download tracking (`download-tracker.js` / `task-downloads.js`) captures
//        the real downloaded CSV and passes real disk verification (`file_verified`).
//     7. Extension popup renders cleanly at exact 320px width (`body.scrollWidth <= 340`
//        and `#allow` inside viewport — regression guard for the `100vw` collapse bug).
//   B4 — Multi-Session Broker Concurrency + Failover Live:
//     1. Primary (`BrowserLane`) + Secondary (`createExtensionBroker`) connect over the
//        real Named Pipe to the SAME live loaded extension v0.2.1 (plus wrong-secret rejection).
//     2. Both operate separate tabs concurrently with 0 cross-talk.
//     3. `TAB_LEASED_BY_OTHER_SESSION` enforced at both Extension SW and Broker layers when
//        Secondary attempts to steal Primary's active tab or CDP session.
//     4. Clean failover, automatic host reconnect, session reconciliation, and Secondary
//        re-attach after simulated Primary disconnect, with full Wave 6 telemetry
//        (`peakRssMb`, `handleDelta`, `P50/P95` latency, 0 orphans).

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BrowserLane } from '../../mcp/browser.mjs';
import { chromiumApplication, isGeckoExecutable } from '../../mcp/browser-detection.mjs';
import { REGISTRY_ROOTS, buildHostCmdContent, runReg } from '../../mcp/browser-extension-install.mjs';
import { BROKER_ERROR_CODES, createExtensionBroker } from '../../mcp/extension-broker.mjs';
import '../../extension/page-operations.js';
import '../../extension/download-tracker.js';
import {
  aggregateGateResults,
  createProcessGuard,
  createTelemetrySession,
  isProcessAlive,
  killProcessTree,
  resolveGitSha,
  scaleTimeout,
  waitUntil,
} from './telemetry.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ARGS = process.argv.slice(2);
const GIT_SHA = resolveGitSha(REPO_ROOT);

const FAILURE_CATEGORIES = Object.freeze({
  EXTENSION_NOT_LOADED: 'extension_not_loaded',
  HOST_NOT_CONNECTED: 'host_not_connected',
  BRAND_IDENTITY_MISMATCH: 'brand_identity_mismatch',
});

function makeCategorizedError(category, message, diagnostics = {}) {
  const err = new Error(`[${category}] ${message}`);
  err.code = category;
  err.failureCategory = category;
  err.diagnostics = diagnostics;
  return err;
}

function parseCliArgs(argv) {
  let strict = process.env.WCU_STRICT_NO_SKIP === '1';
  let preferredBrowser = (process.env.WCU_TEST_BROWSER || 'edge').toLowerCase();
  let reportPath = null;
  let timeseriesPath = null;
  let runId = `w6-b3b4-${Date.now()}`;
  let showHelp = false;

  for (let i = 0; i < argv.length; i++) {
    const raw = String(argv[i] ?? '').trim();
    if (!raw) continue;
    if (raw === '--help' || raw === '-h') {
      showHelp = true;
      continue;
    }
    if (raw === '--strict') {
      strict = true;
      continue;
    }
    const eqIdx = raw.indexOf('=');
    const flag = eqIdx >= 0 ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx >= 0 ? raw.slice(eqIdx + 1) : undefined;
    const readVal = () => {
      if (inlineVal !== undefined) return inlineVal;
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
      i += 1;
      return argv[i];
    };

    switch (flag) {
      case '--browser':
        preferredBrowser = String(readVal()).trim().toLowerCase();
        break;
      case '--report': {
        const val = String(readVal()).trim();
        if (!val) throw new Error('--report requires a non-empty file path.');
        reportPath = path.resolve(val);
        break;
      }
      case '--timeseries': {
        const val = String(readVal()).trim();
        if (!val) throw new Error('--timeseries requires a non-empty file path.');
        timeseriesPath = path.resolve(val);
        break;
      }
      case '--run-id': {
        const val = String(readVal()).trim();
        if (!val) throw new Error('--run-id requires a non-empty value.');
        runId = val;
        break;
      }
      default:
        throw new Error(`Unknown CLI argument: ${raw}`);
    }
  }

  return { strict, preferredBrowser, reportPath, timeseriesPath, runId, showHelp };
}

const CLI = parseCliArgs(ARGS);
if (CLI.showHelp) {
  console.log([
    'Usage: node test/wave6/bench-b3-b4-real-extension-e2e.mjs [options]',
    '  --strict                       Fail if no Chromium-family browser is found',
    '  --browser=edge|chrome|chromium|brave  Preferred browser binary (default: edge)',
    '  --report=<path>                Write structured JSON benchmark report',
    '  --timeseries=<path>            Write raw NDJSON process-tree samples',
    '  --run-id=<id>                  Override telemetry runId',
  ].join('\n'));
  process.exit(0);
}

const STRICT_MODE = CLI.strict;
const PREFERRED_BROWSER = CLI.preferredBrowser;
const REPORT_PATH = CLI.reportPath;
const TIMESERIES_PATH = CLI.timeseriesPath;
const RUN_ID = CLI.runId;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const pageText = result => result?.text ?? result?.page ?? JSON.stringify(result);
const readJsonSafe = file => {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
};

async function writeReportFile(filePath, payload) {
  if (!filePath) return;
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

function classifyProductBrand(productStr) {
  const p = String(productStr || '').trim();
  if (/^(?:Edge|Edg\/)/i.test(p)) return 'edge';
  if (/^Brave\b/i.test(p)) return 'brave';
  if (/^Chromium\b/i.test(p)) return 'chromium';
  if (/^Chrome\b/i.test(p)) return 'chrome';
  return null;
}

function isAllowedBrandForDetected(detectedApp, actualSlotApp) {
  if (!actualSlotApp) return false;
  if (detectedApp === 'edge') return actualSlotApp === 'edge';
  if (detectedApp === 'brave') return actualSlotApp === 'brave';
  // Chrome Stable reports "Chrome/..." (slot "chrome"), while Chrome for Testing and
  // Chromium builds report "Chromium/..." (slot "chromium") from the same executable family.
  if (detectedApp === 'chrome' || detectedApp === 'chromium') {
    return actualSlotApp === 'chrome' || actualSlotApp === 'chromium';
  }
  return detectedApp === actualSlotApp;
}

function registryRootsForApp(app) {
  if (app === 'edge') return [REGISTRY_ROOTS.edge];
  if (app === 'brave') return [REGISTRY_ROOTS.brave];
  if (app === 'chrome' || app === 'chromium') {
    return [...new Set([REGISTRY_ROOTS.chrome, REGISTRY_ROOTS.chromium].filter(Boolean))];
  }
  return REGISTRY_ROOTS[app] ? [REGISTRY_ROOTS[app]] : [];
}

function inferAppFromExecutablePath(execPath) {
  const lowerFull = String(execPath || '').toLowerCase();
  const base = path.basename(lowerFull);
  if (base.includes('edge') || lowerFull.includes('\\microsoft\\edge\\')) return 'edge';
  if (base.includes('brave') || lowerFull.includes('bravesoftware')) return 'brave';
  if (lowerFull.includes('\\chromium\\') && !lowerFull.includes('chrome-for-testing')) return 'chromium';
  return 'chrome';
}

function idOf(text, pattern) {
  const line = String(text ?? '').split('\n').find(l => pattern.test(l)) ?? '';
  const match = /\[(t[0-9a-z]+:\d+)\]/.exec(line)?.[1];
  assert.ok(match, `Expected element matching ${pattern} in snapshot:\n${text}`);
  return match;
}

/**
 * Auto-detects a real Chromium-family Edge, Chrome, Chromium, or Brave executable via
 * `mcp/browser-detection.mjs`.
 */
function detectBrowserBinary(preferred = 'edge') {
  const candidates = [];
  const explicit = process.env.WCU_TEST_BROWSER_PATH;
  if (explicit && explicit.trim()) {
    const trimmed = explicit.trim();
    const app = inferAppFromExecutablePath(trimmed);
    candidates.push({ app, path: trimmed });
  }

  const edgeRoots = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
  const chromeRoots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean);

  const edgeList = edgeRoots.map(dir => ({
    app: 'edge',
    path: path.join(dir, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  }));
  const chromeList = chromeRoots.map(dir => ({
    app: 'chrome',
    path: path.join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  }));
  const chromiumList = chromeRoots.map(dir => ({
    app: 'chromium',
    path: path.join(dir, 'Chromium', 'Application', 'chrome.exe'),
  }));
  const braveList = chromeRoots.map(dir => ({
    app: 'brave',
    path: path.join(dir, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
  }));

  if (preferred === 'chrome') {
    candidates.push(...chromeList, ...chromiumList, ...edgeList, ...braveList);
  } else if (preferred === 'chromium') {
    candidates.push(...chromiumList, ...chromeList, ...edgeList, ...braveList);
  } else if (preferred === 'brave') {
    candidates.push(...braveList, ...edgeList, ...chromeList, ...chromiumList);
  } else {
    candidates.push(...edgeList, ...chromeList, ...chromiumList, ...braveList);
  }

  const seen = new Set();
  for (const item of candidates) {
    const key = item.path.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (!existsSync(item.path)) continue;
    if (isGeckoExecutable(item.path)) continue;
    const appInfo = chromiumApplication(item.path);
    if (!appInfo || appInfo.engine !== 'chromium') continue;
    const regRoots = registryRootsForApp(item.app);
    if (regRoots.length === 0) continue;
    return { ...item, regRoot: regRoots[0], regRoots, appInfo };
  }
  return null;
}

const detectedBrowser = detectBrowserBinary(PREFERRED_BROWSER);
if (!detectedBrowser) {
  const reason = 'No Chromium-family Edge or Chrome binary detected via mcp/browser-detection.mjs.';
  const skipPayload = {
    passed: !STRICT_MODE,
    skipped: !STRICT_MODE,
    suite: 'bench-b3-b4-real-extension-e2e',
    suiteId: 'bench-b3-b4-real-extension-e2e',
    gitSha: GIT_SHA,
    strictMode: STRICT_MODE,
    failureCategory: STRICT_MODE ? 'browser_missing' : null,
    reason,
    browser: null,
  };
  await writeReportFile(REPORT_PATH, skipPayload).catch(() => {});
  if (STRICT_MODE) {
    throw new Error(`STRICT_NO_SKIP: ${reason} Install Edge/Chrome or set WCU_TEST_BROWSER_PATH.`);
  }
  console.log(JSON.stringify(skipPayload));
  process.exit(0);
}

const EXPECTED_CSV_FILENAME = 'quarterly_metrics.csv';
const EXPECTED_CSV_BODY = [
  'quarter,region,revenue_usd,status',
  '2026Q1,north,128400,ok',
  '2026Q2,west,142900,ok',
  '2026Q3,east,159350,ok',
].join('\n') + '\n';
const EXPECTED_CSV_BYTES = Buffer.byteLength(EXPECTED_CSV_BODY, 'utf8');

function createFixtureServer() {
  const webMcpPostHits = [];
  const server = http.createServer((req, res) => {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = parsed.pathname;

    if (pathname === '/export.csv') {
      res.writeHead(200, {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="${EXPECTED_CSV_FILENAME}"`,
        'content-length': String(EXPECTED_CSV_BYTES),
        'cache-control': 'no-store',
      });
      res.end(EXPECTED_CSV_BODY);
      return;
    }

    if (pathname === '/webmcp-submit') {
      webMcpPostHits.push({ method: req.method, at: Date.now() });
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('submitted');
      return;
    }

    const pages = {
      '/landing': `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>W6 B3B4 Landing</title></head>
<body>
  <h1>Extension Live Benchmark Landing</h1>
  <p id="landing-note">Unapproved user tab sentinel.</p>
</body></html>`,

      '/form': `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>W6 Ordinary Form</title></head>
<body>
  <h1>Ordinary Form Fixture</h1>
  <label for="customer-name">Customer Name</label>
  <input id="customer-name" type="text" value="">
  <label for="priority-select">Priority</label>
  <select id="priority-select" aria-label="Priority">
    <option value="low">Low</option>
    <option value="medium">Medium</option>
    <option value="high">High</option>
  </select>
  <button id="apply-btn" type="button" onclick="
    const name = document.getElementById('customer-name').value;
    const prio = document.getElementById('priority-select').value;
    document.getElementById('form-status').textContent = 'Applied:' + name + ':' + prio + ':trusted=' + event.isTrusted;
  ">Apply Changes</button>
  <p id="form-status">Idle</p>
</body></html>`,

      '/spinner': `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>W6 High-Noise Spinner</title>
<style>
  @keyframes spin360 { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
  .css-spin { width: 28px; height: 28px; border: 3px solid #cbd5e1; border-top-color: #1a73e8; border-radius: 50%; animation: spin360 0.35s linear infinite; }
  .js-spin { width: 28px; height: 28px; border: 3px solid #e2e8f0; border-top-color: #0891b2; border-radius: 50%; display: inline-block; }
  .js-spin.alt { opacity: 0.7; }
</style></head>
<body>
  <h1>High-Noise Spinner Fixture</h1>
  <div class="css-spin"></div>
  <div id="js-spinner" class="js-spin"></div>
  <svg width="36" height="36" viewBox="0 0 36 36">
    <circle id="svg-ring" cx="18" cy="18" r="14" fill="none" stroke="#1a73e8" stroke-width="3" stroke-dasharray="88" stroke-dashoffset="0" />
  </svg>
  <div id="prog" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"></div>
  <button id="async-save" type="button" onclick="window.triggerDelayedSave()">Save Record</button>
  <div id="save-zone"></div>
  <script>
    window.__spinnerTicks = 0;
    window.__saveInsertedAt = null;
    (function startSpinner() {
      let angle = 0;
      let toggle = false;
      const box = document.getElementById('js-spinner');
      const ring = document.getElementById('svg-ring');
      const prog = document.getElementById('prog');
      window.__spinnerTimer = setInterval(() => {
        window.__spinnerTicks += 1;
        angle = (angle + 18) % 360;
        toggle = !toggle;
        box.style.transform = 'rotate(' + angle + 'deg)';
        box.style.opacity = toggle ? '0.65' : '1';
        box.className = toggle ? 'js-spin alt' : 'js-spin';
        ring.setAttribute('stroke-dashoffset', String((angle * 2) % 88));
        ring.setAttribute('transform', 'rotate(' + angle + ' 18 18)');
        prog.setAttribute('aria-valuenow', String(angle % 100));
      }, 30);
    })();
    window.triggerDelayedSave = () => {
      const zone = document.getElementById('save-zone');
      zone.replaceChildren();
      window.__saveStartedAt = performance.now();
      window.__saveInsertedAt = null;
      setTimeout(() => {
        const pending = document.createElement('span');
        pending.textContent = 'Working...';
        zone.appendChild(pending);
      }, 45);
      setTimeout(() => {
        const done = document.createElement('div');
        done.id = 'save-result';
        done.textContent = 'Saved OK';
        zone.appendChild(done);
        window.__saveInsertedAt = performance.now();
      }, 155);
    };
  </script>
</body></html>`,

      '/download': `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>W6 CSV Download</title></head>
<body>
  <h1>CSV Download Fixture</h1>
  <p>Click the link below to trigger a real same-origin CSV download.</p>
  <a id="csv-link" href="/export.csv" download="${EXPECTED_CSV_FILENAME}" style="display:inline-block;padding:10px 18px;font-size:16px;">Download Quarterly CSV</a>
</body></html>`,

      '/shadow-aria': `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>W6 Shadow DOM and ARIA</title></head>
<body>
  <h1>Shadow DOM and ARIA Fixture</h1>
  <metrics-card id="card-host"></metrics-card>
  <div id="aria-toggle" role="switch" aria-checked="false" tabindex="0" style="display:inline-block;padding:8px 14px;border:1px solid #444;cursor:pointer;"
    onclick="const next = this.getAttribute('aria-checked') !== 'true'; this.setAttribute('aria-checked', String(next)); document.getElementById('aria-state').textContent = 'Sync=' + next;">
    Enable Sync
  </div>
  <p id="aria-state" role="status">Sync=false</p>
  <p id="shadow-result">ShadowIdle</p>
  <script>
    class MetricsCard extends HTMLElement {
      constructor() {
        super();
        const root = this.attachShadow({ mode: 'open' });
        root.innerHTML = \`
          <div style="padding:10px;border:1px solid #888;">
            <label for="shadow-input">Shadow Note</label>
            <input id="shadow-input" aria-label="Shadow Note" type="text" value="" />
            <button id="shadow-action" type="button" aria-label="Shadow Trigger">Shadow Trigger</button>
          </div>
        \`;
        const btn = root.getElementById('shadow-action');
        const inp = root.getElementById('shadow-input');
        btn.addEventListener('click', ev => {
          document.getElementById('shadow-result').textContent = 'ShadowClicked:' + inp.value + ':trusted=' + ev.isTrusted;
        });
      }
    }
    customElements.define('metrics-card', MetricsCard);
  </script>
</body></html>`,

      '/webmcp': `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>W6 WebMCP Declarative</title></head>
<body>
  <h1>WebMCP Declarative Form Fixture</h1>
  <form id="export-report-form" toolname="export_report" tooldescription="Export quarterly metrics report" action="/webmcp-submit" method="post" onsubmit="window.__webMcpInvoked += 1; event.preventDefault();">
    <label for="quarter-input">Quarter</label>
    <input id="quarter-input" name="quarter" value="2026Q4" />
    <button type="submit">Run Report</button>
  </form>
  <script>
    window.__webMcpInvoked = 0;
    // Expose read-only modelContext mirroring declarative <form toolname="..."> when the
    // browser does not natively populate document/navigator.modelContext yet.
    const declarativeTools = () => Array.from(document.querySelectorAll('form[toolname]')).map(form => ({
      name: form.getAttribute('toolname'),
      description: form.getAttribute('tooldescription') || '',
      execute: () => { window.__webMcpInvoked += 1; return { invoked: true }; },
    }));
    if (!document.modelContext) {
      Object.defineProperty(document, 'modelContext', {
        configurable: true,
        value: {
          getTools: () => declarativeTools(),
          invokeTool: () => { window.__webMcpInvoked += 1; throw new Error('Must never auto-invoke'); },
        },
      });
    }
  </script>
</body></html>`,

      '/broker-primary': `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Broker Primary Workspace</title></head>
<body>
  <h1>PRIMARY_TOKEN_ALPHA</h1>
  <label for="p-input">Primary Input</label>
  <input id="p-input" type="text" value="" />
  <button id="p-bump" type="button" onclick="
    window.__pCount = (window.__pCount || 0) + 1;
    document.getElementById('p-counter').textContent = 'PCount=' + window.__pCount + ':' + document.getElementById('p-input').value;
  ">Bump Primary</button>
  <p id="p-counter">PCount=0</p>
</body></html>`,

      '/broker-secondary': `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Broker Secondary Workspace</title></head>
<body>
  <h1>SECONDARY_TOKEN_BETA</h1>
  <label for="s-input">Secondary Input</label>
  <input id="s-input" type="text" value="secondary-initial" />
  <button id="s-bump" type="button" onclick="
    window.__sCount = (window.__sCount || 0) + 1;
    document.getElementById('s-counter').textContent = 'SCount=' + window.__sCount;
  ">Bump Secondary</button>
  <p id="s-counter">SCount=0</p>
</body></html>`,
    };

    const html = pages[pathname];
    res.writeHead(html ? 200 : 404, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(html ?? 'not found');
  });

  return { server, webMcpPostHits };
}

/**
 * Isolated DevTools observer helper used strictly by the test harness to inspect
 * service-worker state, rendered popup geometry, and active Chrome tab state.
 * The BrowserLane under test never touches DevToolsActivePort.
 */
async function connectObserverDevTools(profileDir, extId, { browserProcess = null } = {}) {
  const activePortRaw = await waitUntil(
    async () => {
      if (browserProcess && browserProcess.exitCode !== null) {
        throw new Error(`Browser exited before DevToolsActivePort became ready (exitCode=${browserProcess.exitCode})`);
      }
      try {
        const text = await readFile(path.join(profileDir, 'DevToolsActivePort'), 'utf8');
        return text.includes('\n') ? text : null;
      } catch {
        return null;
      }
    },
    { timeoutMs: scaleTimeout(20000), intervalMs: 100, label: 'DevToolsActivePort ready' },
  );
  const [portStr, wsPath] = activePortRaw.split(/\r?\n/);
  const socket = new WebSocket(`ws://127.0.0.1:${portStr.trim()}${wsPath.trim()}`);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', ev => reject(ev.error || new Error('Observer WebSocket error')), { once: true });
  });

  let nextId = 0;
  const pending = new Map();
  socket.addEventListener('message', ev => {
    let msg;
    try { msg = JSON.parse(String(ev.data)); } catch { return; }
    if (!msg || msg.id === undefined || !pending.has(msg.id)) return;
    const entry = pending.get(msg.id);
    pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
    else entry.resolve(msg.result);
  });
  socket.addEventListener('close', () => {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Observer WebSocket closed'));
      pending.delete(id);
    }
  });

  const send = (method, params = {}, sessionId = undefined, timeoutMs = scaleTimeout(12000)) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Observer CDP timeout: ${method} phase=${method==='Runtime.evaluate' ? (params?.expression?.includes('chrome.runtime.getManifest') ? 'extension' : (params?.expression?.includes('__spinner') ? 'spinner' : 'other')) : 'attach'}`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });

  const worker = async expression => {
    const sw = await waitUntil(
      async () => {
        const { targetInfos } = await send('Target.getTargets');
        return targetInfos.find(info => info.type === 'service_worker' && info.url.startsWith(`chrome-extension://${extId}/`)) || null;
      },
      { timeoutMs: scaleTimeout(15000), intervalMs: 100, label: 'extension service worker target' },
    );
    const { sessionId } = await send('Target.attachToTarget', { targetId: sw.targetId, flatten: true });
    try {
      await send('Runtime.runIfWaitingForDebugger', {}, sessionId, 2000).catch(() => {});
      const evaluated = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
      if (evaluated?.exceptionDetails) {
        throw new Error(evaluated.exceptionDetails.exception?.description || evaluated.exceptionDetails.text || 'SW evaluate error');
      }
      return evaluated?.result?.value;
    } finally {
      await send('Target.detachFromTarget', { sessionId }).catch(() => {});
    }
  };

  const evalPage = async (urlPrefix, expression) => {
    const pageTarget = await waitUntil(
      async () => {
        const { targetInfos } = await send('Target.getTargets');
        return targetInfos.find(info => info.type === 'page' && String(info.url || '').startsWith(urlPrefix)) || null;
      },
      { timeoutMs: scaleTimeout(10000), intervalMs: 100, label: `observer page ${urlPrefix}` },
    );
    const { sessionId } = await send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true });
    try {
      const evaluated = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
      if (evaluated?.exceptionDetails) {
        throw new Error(evaluated.exceptionDetails.exception?.description || evaluated.exceptionDetails.text || 'Page evaluate error');
      }
      return evaluated?.result?.value;
    } finally {
      await send('Target.detachFromTarget', { sessionId }).catch(() => {});
    }
  };

  const findExtensionServiceWorker = async () => {
    const { targetInfos } = await send('Target.getTargets');
    const swTarget = targetInfos.find(
      info => info.type === 'service_worker' && String(info.url || '').startsWith(`chrome-extension://${extId}/`),
    ) || null;
    const allExtTargets = targetInfos
      .filter(info => String(info.url || '').startsWith('chrome-extension://'))
      .map(info => ({ type: info.type, url: info.url, title: info.title || '' }));
    return { swTarget, allExtTargets, totalTargets: targetInfos.length };
  };

  return {
    send,
    worker,
    evalPage,
    findExtensionServiceWorker,
    close: () => { try { socket.close(); } catch {} },
  };
}

// ============================================================================
// Main Live E2E Execution
// ============================================================================
const telemetry = createTelemetrySession({
  runId: RUN_ID,
  suiteId: 'bench-b3-b4-real-extension-e2e',
  mode: STRICT_MODE ? 'strict' : 'standard',
  gitSha: GIT_SHA,
  timeseriesPath: TIMESERIES_PATH,
});
const processGuard = createProcessGuard({ sampler: telemetry.sampler });

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-w6-b3b4-'));
const extCopyDir = path.join(root, 'extension');
const hostDir = path.join(root, 'host');
const profileDir = path.join(root, 'profile');
const downloadDir = path.join(root, 'downloads');
const fakeLocal = path.join(root, 'local');
const controlDir = path.join(root, 'control');
await Promise.all([
  mkdir(hostDir, { recursive: true }),
  mkdir(path.join(profileDir, 'Default'), { recursive: true }),
  mkdir(downloadDir, { recursive: true }),
  mkdir(path.join(fakeLocal, 'Microsoft', 'Edge', 'User Data'), { recursive: true }),
  mkdir(path.join(fakeLocal, 'Google', 'Chrome', 'User Data'), { recursive: true }),
  mkdir(controlDir, { recursive: true }),
]);

// Pre-seed isolated download preferences inside our temporary browser profile.
await writeFile(
  path.join(profileDir, 'Default', 'Preferences'),
  JSON.stringify({
    download: {
      default_directory: downloadDir,
      prompt_for_download: false,
      directory_upgrade: true,
    },
    savefile: {
      default_directory: downloadDir,
    },
    profile: {
      default_content_setting_values: {
        automatic_downloads: 1,
      },
    },
  }),
  'utf8',
);

// Copy real extension/ v0.2.1 and bind it to an ephemeral test Native Messaging Host name.
const hostName = `com.dsh.computer_use.w6b3b4_${randomBytes(4).toString('hex')}`;
const regKeys = detectedBrowser.regRoots.map(rootKey => `${rootKey}\\${hostName}`);
const registeredKeys = [];
await cp(path.join(REPO_ROOT, 'extension'), extCopyDir, { recursive: true });

const swPath = path.join(extCopyDir, 'sw.js');
const swOrig = await readFile(swPath, 'utf8');
assert.ok(swOrig.includes("const HOST = 'com.dsh.computer_use';"), 'extension/sw.js must define HOST constant');
await writeFile(swPath, swOrig.replace("const HOST = 'com.dsh.computer_use';", `const HOST = '${hostName}';`), 'utf8');

const manifestPath = path.join(extCopyDir, 'manifest.json');
const manifestJson = JSON.parse(await readFile(manifestPath, 'utf8'));
assert.equal(manifestJson.version, '0.2.1', `Expected extension version 0.2.1, got ${manifestJson.version}`);
assert.ok(typeof manifestJson.key === 'string' && manifestJson.key.length > 0, 'manifest.json must include development key');
const extId = [...createHash('sha256').update(Buffer.from(manifestJson.key, 'base64')).digest('hex').slice(0, 32)]
  .map(ch => String.fromCharCode(97 + parseInt(ch, 16)))
  .join('');

// Prepare real extension-host/host.mjs (which reports browserPid + hostPid to sw.js for G3-1).
const pipePath = `\\\\.\\pipe\\wcu-w6-b3b4-${randomBytes(6).toString('hex')}`;
const secretFile = path.join(hostDir, 'secret');
const hostConfigFile = path.join(hostDir, 'host-config.json');
const hostCmdFile = path.join(hostDir, 'host.cmd');
const hostManifestFile = path.join(hostDir, `${hostName}.json`);
await writeFile(secretFile, randomBytes(32));
await cp(path.join(REPO_ROOT, 'extension-host', 'host.mjs'), path.join(hostDir, 'host.mjs'));
await writeFile(hostConfigFile, JSON.stringify({ pipe: pipePath, secretFile, extensionDir: extCopyDir }), 'utf8');
await writeFile(hostCmdFile, buildHostCmdContent(process.execPath, { hostDir }), 'utf8');
await writeFile(
  hostManifestFile,
  JSON.stringify({
    name: hostName,
    description: 'DSH Wave 6 B3-B4 Ephemeral E2E Native Host',
    path: 'host.cmd',
    type: 'stdio',
    allowed_origins: [`chrome-extension://${extId}/`],
  }),
  'utf8',
);

const { server: fixtureServer, webMcpPostHits } = createFixtureServer();
let browserProcess = null;
let lane = null;
let tools = null;
let secondary = null;
let secondary2 = null;
let opCounter = 0;
let passed = false;
let primaryError = null;
let failureCategory = null;
let failureDiagnostics = null;

const b3Metrics = {};
const b4Metrics = {};
const preflightInfo = {
  serviceWorkerLoaded: false,
  hostConnected: false,
  brandIdentityMatched: false,
  detectedApp: detectedBrowser.app,
  expectedSlotApp: null,
  actualSlotApp: null,
  swProduct: null,
  browserProduct: null,
  extensionId: extId,
  extensionVersion: null,
  expectedBrowserKey: null,
  swElapsedMs: null,
  connectElapsedMs: null,
};
const checks = {
  preflight_sw_loaded: { executed: false, passed: false },
  preflight_host_connected: { executed: false, passed: false },
  preflight_brand_identity: { executed: false, passed: false },
  b3_1_extension_connect: { executed: false, passed: false },
  b3_2_process_info: { executed: false, passed: false },
  b3_3_ordinary_form: { executed: false, passed: false },
  b3_4_quiet_v2_spinner: { executed: false, passed: false },
  b3_5_shadow_dom_aria: { executed: false, passed: false },
  b3_6_webmcp_readonly: { executed: false, passed: false },
  b3_7_focus_tab: { executed: false, passed: false },
  b3_8_download_verification: { executed: false, passed: false },
  b3_9_popup_320px: { executed: false, passed: false },
  b4_1_broker_attach: { executed: false, passed: false },
  b4_2_concurrent_tabs: { executed: false, passed: false },
  b4_3_tab_lease_isolation: { executed: false, passed: false },
  b4_4_failover_reconnect: { executed: false, passed: false },
};
let browserVersionInfo = null;
const trackedExtraPids = new Set();

try {
  // Register ephemeral HKCU NativeMessagingHosts key(s) (zero pollution of user's production key).
  for (const regKey of regKeys) {
    const addReg = await runReg('add', regKey, '/ve', '/t', 'REG_SZ', '/d', hostManifestFile, '/f');
    assert.equal(addReg.status, 0, `Failed to register ephemeral HKCU host key ${regKey}: ${addReg.stdout}`);
    registeredKeys.push(regKey);
  }

  await new Promise(resolve => fixtureServer.listen(0, '127.0.0.1', resolve));
  const sitePort = fixtureServer.address().port;
  const siteOrigin = `http://127.0.0.1:${sitePort}`;
  const landingUrl = `${siteOrigin}/landing?secret=do-not-leak`;

  const stateFile = path.join(controlDir, 'browser-extension.json');
  const seenFile = path.join(hostDir, 'seen.json');
  const userTabsFile = path.join(root, 'user-tabs.json');

  const laneEnv = {
    ...process.env,
    WCU_BROWSER_APP: detectedBrowser.app,
    WCU_BROWSER_ATTACH_USER: '0',
    LOCALAPPDATA: fakeLocal,
    WCU_CONTROL_DIR: controlDir,
    WCU_BROWSER_DOWNLOADS: downloadDir,
    WCU_BROWSER_EXTENSION_PIPE: pipePath,
    WCU_BROWSER_EXTENSION_SECRET_FILE: secretFile,
    WCU_BROWSER_EXTENSION_STATE_FILE: stateFile,
    WCU_BROWSER_EXTENSION_SEEN_FILE: seenFile,
    WCU_USER_TABS_FILE: userTabsFile,
  };
  delete laneEnv.WCU_BROWSER_CDP_URL;

  const newLane = () => new BrowserLane({ env: laneEnv });
  lane = newLane();
  await lane.extensionReady;

  const sampleAll = async () => {
    const roots = browserProcess?.pid && isProcessAlive(browserProcess.pid)
      ? [browserProcess.pid]
      : [...trackedExtraPids];
    if (roots.length > 0) {
      await telemetry.sampleGroup('chromium_tree', roots, { ops: opCounter });
    }
    await telemetry.sampleGroup('runner_self', [process.pid], { ops: opCounter });
  };

  // Launch real Chromium/Edge with unpacked extension/ v0.2.1 in an isolated profile.
  browserProcess = spawn(
    detectedBrowser.path,
    [
      '--headless=new',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      '--window-size=1280,800',
      `--user-data-dir=${profileDir}`,
      `--load-extension=${extCopyDir}`,
      '--remote-debugging-port=0',
      landingUrl,
    ],
    { stdio: 'ignore', windowsHide: true },
  );
  processGuard.track(browserProcess, `real-${detectedBrowser.app}`);

  const listExtensionBrowsers = async () => {
    const annotated = await lane.annotateWindows({ windows: [] });
    return (annotated.browserLane?.browsers ?? []).filter(b => b.source === 'extension');
  };

  // ==========================================================================
  // Preflight — Verify Extension Service Worker Loaded & Read Authoritative Identity
  // Classifies failures into `extension_not_loaded`, `host_not_connected`, or
  // `brand_identity_mismatch` instead of generic connect timeouts.
  // ==========================================================================
  tools = await connectObserverDevTools(profileDir, extId, { browserProcess });
  browserVersionInfo = await tools.send('Browser.getVersion', {}, undefined, scaleTimeout(5000)).catch(() => null);
  preflightInfo.browserProduct = browserVersionInfo?.product ?? null;

  const swPreflightStart = performance.now();
  checks.preflight_sw_loaded.executed = true;
  let lastSwProbe = null;
  try {
    await waitUntil(
      async () => {
        if (browserProcess.exitCode !== null) {
          throw makeCategorizedError(
            FAILURE_CATEGORIES.EXTENSION_NOT_LOADED,
            `Browser process exited early (code=${browserProcess.exitCode}) before target extension Service Worker loaded`,
            {
              detectedApp: detectedBrowser.app,
              browserPath: detectedBrowser.path,
              browserVersionInfo,
              expectedExtensionId: extId,
              exitCode: browserProcess.exitCode,
            },
          );
        }
        lastSwProbe = await tools.findExtensionServiceWorker();
        return lastSwProbe.swTarget;
      },
      {
        timeoutMs: scaleTimeout(12000),
        intervalMs: 100,
        label: `preflight target extension service worker (${extId})`,
      },
    );
  } catch (err) {
    if (err?.failureCategory) throw err;
    throw makeCategorizedError(
      FAILURE_CATEGORIES.EXTENSION_NOT_LOADED,
      `Target extension Service Worker (chrome-extension://${extId}/) did not load within timeout (browser=${detectedBrowser.app}, product=${browserVersionInfo?.product ?? 'unknown'}). Browser build may block --load-extension.`,
      {
        detectedApp: detectedBrowser.app,
        browserPath: detectedBrowser.path,
        browserVersionInfo,
        expectedExtensionId: extId,
        observedExtensionTargets: lastSwProbe?.allExtTargets ?? [],
        totalTargets: lastSwProbe?.totalTargets ?? 0,
        browserExited: browserProcess.exitCode !== null,
        cause: err?.message || String(err),
      },
    );
  }
  preflightInfo.serviceWorkerLoaded = true;
  preflightInfo.swElapsedMs = Math.round(performance.now() - swPreflightStart);
  checks.preflight_sw_loaded.passed = true;

  const readSwState = () => tools.worker(`(async () => {
    let readySettled = true;
    if (typeof ready !== 'undefined') {
      readySettled = await Promise.race([
        ready.then(() => true, () => false),
        new Promise(r => setTimeout(() => r(false), 5000)),
      ]);
    }
    const manifest = chrome.runtime.getManifest();
    const brands = (navigator.userAgentData?.brands ?? []).map(b => b.brand);
    return {
      readySettled,
      extensionId: chrome.runtime.id,
      extensionVersion: manifest?.version ?? null,
      hostName: typeof HOST !== 'undefined' ? HOST : null,
      profile: typeof profile !== 'undefined' ? profile : '',
      swProduct: typeof product === 'function' ? product() : null,
      userAgent: navigator.userAgent,
      brands,
      allowed: typeof allowed !== 'undefined' ? Boolean(allowed) : null,
      state: typeof state !== 'undefined' ? state : null,
      portConnected: typeof port !== 'undefined' ? Boolean(port) : false,
      hostError: typeof hostError !== 'undefined' ? hostError : '',
      hostDiag: typeof hostDiag !== 'undefined' ? hostDiag : null,
      hostBrowserPid: typeof hostBrowserPid !== 'undefined' ? hostBrowserPid : null,
      hostProcessPid: typeof hostProcessPid !== 'undefined' ? hostProcessPid : null,
    };
  })()`);

  const swIdentity = await readSwState();
  preflightInfo.swProduct = swIdentity.swProduct;
  preflightInfo.extensionVersion = swIdentity.extensionVersion;

  const expectedSlotApp = classifyProductBrand(swIdentity.swProduct);
  preflightInfo.expectedSlotApp = expectedSlotApp;

  if (
    swIdentity.extensionId !== extId
    || swIdentity.extensionVersion !== '0.2.1'
    || swIdentity.hostName !== hostName
    || !isAllowedBrandForDetected(detectedBrowser.app, expectedSlotApp)
  ) {
    checks.preflight_brand_identity.executed = true;
    checks.preflight_brand_identity.passed = false;
    throw makeCategorizedError(
      FAILURE_CATEGORIES.BRAND_IDENTITY_MISMATCH,
      `Loaded extension Service Worker identity mismatch (detectedApp=${detectedBrowser.app}, swProduct=${swIdentity.swProduct}, expectedSlotApp=${expectedSlotApp}, extId=${swIdentity.extensionId}, version=${swIdentity.extensionVersion})`,
      {
        detectedApp: detectedBrowser.app,
        expectedExtensionId: extId,
        expectedVersion: '0.2.1',
        expectedHostName: hostName,
        swIdentity,
        browserVersionInfo,
      },
    );
  }

  const expectedBrowserKey = 'b' + createHash('sha1')
    .update(`extension:${extId}:${swIdentity.profile ?? swIdentity.swProduct ?? ''}`)
    .digest('hex')
    .slice(0, 16);
  preflightInfo.expectedBrowserKey = expectedBrowserKey;

  const listExtensionBrowser = async () => {
    const browsers = await listExtensionBrowsers();
    return browsers.find(b => b.id === expectedBrowserKey) ?? null;
  };

  // ==========================================================================
  // B3.1 — Connect Real Extension 0.2.1 + Real Native Host + BrowserLane
  // ==========================================================================
  const connectStart = performance.now();
  checks.preflight_host_connected.executed = true;
  checks.b3_1_extension_connect.executed = true;
  let entry = null;
  try {
    entry = await telemetry.latencies.measure('b3_connect', () => waitUntil(
      async () => {
        const found = await listExtensionBrowser();
        return found?.status === 'connected' && found.tabs.some(t => t.title === 'W6 B3B4 Landing') ? found : null;
      },
      { timeoutMs: scaleTimeout(25000), intervalMs: 150, label: 'real extension 0.2.1 connected to BrowserLane' },
    ));
  } catch (err) {
    const swDiagNow = await readSwState().catch(e => ({ readError: e?.message || String(e) }));
    const liveExtBrowsers = await listExtensionBrowsers().catch(() => []);
    const stateSnap = readJsonSafe(stateFile);
    const seenSnap = readJsonSafe(seenFile);
    const mismatchedLive = liveExtBrowsers.filter(b => b.status === 'connected' && b.id !== expectedBrowserKey);
    const category = mismatchedLive.length > 0
      ? FAILURE_CATEGORIES.BRAND_IDENTITY_MISMATCH
      : FAILURE_CATEGORIES.HOST_NOT_CONNECTED;
    throw makeCategorizedError(
      category,
      category === FAILURE_CATEGORIES.BRAND_IDENTITY_MISMATCH
        ? `Connected extension browser id(s) ${JSON.stringify(mismatchedLive.map(b => b.id))} did not match expected instance key ${expectedBrowserKey}`
        : `Extension Service Worker loaded (${extId}), but Native Messaging Host did not connect to BrowserLane within timeout (swState=${swDiagNow.state}, hostError=${swDiagNow.hostError || 'none'})`,
      {
        expectedBrowserKey,
        expectedSlotApp,
        swDiagNow,
        liveExtBrowsers: liveExtBrowsers.map(b => ({ id: b.id, status: b.status, name: b.name, tabCount: b.tabs?.length ?? 0 })),
        extensionListener: lane.extensionListener ?? null,
        extensionLastHandshakeError: lane.extensionLastHandshakeError ?? null,
        stateFile: stateSnap,
        seenFile: seenSnap,
        cause: err?.message || String(err),
      },
    );
  }
  preflightInfo.hostConnected = true;
  preflightInfo.connectElapsedMs = Math.round(performance.now() - connectStart);
  checks.preflight_host_connected.passed = true;
  opCounter += 1;

  // Strict browser instance & brand slot identity verification (never accepts arbitrary slot presence).
  checks.preflight_brand_identity.executed = true;
  const extBrowser = [...lane.browsers.values()].find(b => b.source === 'extension' && b.key === entry.id);
  const stateJson = readJsonSafe(stateFile);
  const seenJson = readJsonSafe(seenFile);
  const stateBrowsers = Array.isArray(stateJson?.browsers) ? stateJson.browsers : [];
  const seenKeys = seenJson && typeof seenJson === 'object' ? Object.keys(seenJson) : [];
  const stateEntry = stateBrowsers.find(b => b.id === expectedBrowserKey) ?? null;
  const seenSlot = seenKeys.length === 1 && seenKeys[0] === expectedSlotApp ? seenJson[expectedSlotApp] : null;
  preflightInfo.actualSlotApp = extBrowser?.app ?? null;

  const identityMismatches = [];
  if (!extBrowser) identityMismatches.push('Connected extension browser record missing from BrowserLane');
  if (entry.id !== expectedBrowserKey) identityMismatches.push(`entry.id=${entry.id} !== expectedBrowserKey=${expectedBrowserKey}`);
  if (extBrowser?.extensionVersion !== '0.2.1') identityMismatches.push(`extBrowser.extensionVersion=${extBrowser?.extensionVersion} !== 0.2.1`);
  if (extBrowser?.app !== expectedSlotApp) identityMismatches.push(`extBrowser.app=${extBrowser?.app} !== expectedSlotApp=${expectedSlotApp}`);
  if (!isAllowedBrandForDetected(detectedBrowser.app, extBrowser?.app)) {
    identityMismatches.push(`extBrowser.app=${extBrowser?.app} not allowed for detectedBrowser.app=${detectedBrowser.app}`);
  }
  if (extBrowser?.product && swIdentity.swProduct && extBrowser.product !== swIdentity.swProduct) {
    identityMismatches.push(`extBrowser.product=${extBrowser.product} !== swProduct=${swIdentity.swProduct}`);
  }
  if (stateBrowsers.length !== 1 || !stateEntry) {
    identityMismatches.push(`stateFile expected single browser matching ${expectedBrowserKey}, got ${JSON.stringify(stateBrowsers)}`);
  } else {
    if (stateEntry.app !== expectedSlotApp) identityMismatches.push(`stateFile.app=${stateEntry.app} !== ${expectedSlotApp}`);
    if (stateEntry.extensionVersion !== '0.2.1') identityMismatches.push(`stateFile.extensionVersion=${stateEntry.extensionVersion} !== 0.2.1`);
    if (swIdentity.swProduct && stateEntry.product !== swIdentity.swProduct) {
      identityMismatches.push(`stateFile.product=${stateEntry.product} !== ${swIdentity.swProduct}`);
    }
  }
  if (seenKeys.length !== 1 || seenKeys[0] !== expectedSlotApp || !seenSlot) {
    identityMismatches.push(`seenFile expected sole key "${expectedSlotApp}", got keys=${JSON.stringify(seenKeys)}`);
  } else {
    if (seenSlot.extensionVersion !== '0.2.1') identityMismatches.push(`seenFile[${expectedSlotApp}].extensionVersion=${seenSlot.extensionVersion} !== 0.2.1`);
    if (swIdentity.swProduct && seenSlot.product !== swIdentity.swProduct) {
      identityMismatches.push(`seenFile[${expectedSlotApp}].product=${seenSlot.product} !== ${swIdentity.swProduct}`);
    }
  }

  if (identityMismatches.length > 0) {
    throw makeCategorizedError(
      FAILURE_CATEGORIES.BRAND_IDENTITY_MISMATCH,
      identityMismatches.join('; '),
      {
        detectedApp: detectedBrowser.app,
        expectedSlotApp,
        expectedBrowserKey,
        swProduct: swIdentity.swProduct,
        extBrowser: extBrowser
          ? { key: extBrowser.key, app: extBrowser.app, product: extBrowser.product, extensionVersion: extBrowser.extensionVersion }
          : null,
        stateJson,
        seenJson,
      },
    );
  }
  preflightInfo.brandIdentityMatched = true;
  checks.preflight_brand_identity.passed = true;

  assert.equal(extBrowser.extCaps.tabPolicy, 1);
  assert.ok(extBrowser.extCaps.pageOpsLevel >= 2, `Expected pageOpsLevel >= 2, got ${extBrowser.extCaps.pageOpsLevel}`);
  assert.equal(extBrowser.extCaps.webMcpProbe, 1);
  assert.equal(extBrowser.extCaps.downloadTracking, 1);
  assert.equal(extBrowser.extCaps.brokerMux, 1);
  assert.equal(extBrowser.extCaps.sessionPersistence, 1);
  assert.equal(extBrowser.extCaps.diagnosticsSummary, 1);

  const landingTab = entry.tabs.find(t => t.title === 'W6 B3B4 Landing');
  assert.ok(landingTab, 'Initial landing tab must be listed');
  assert.equal(landingTab.url.includes('secret='), false, 'User tab query string must be redacted in discovery');
  await assert.rejects(
    lane.run('snapshot', { browserTab: landingTab.id }, {}),
    /TAB_APPROVAL_REQUIRED/,
    'Existing user tab must still require explicit popup approval',
  );

  // Configure headless download dir on our isolated observer DevTools session.
  await tools.send('Browser.setDownloadBehavior', {
    behavior: 'allow',
    downloadPath: downloadDir,
    eventsEnabled: true,
  });

  await sampleAll();
  b3Metrics.extensionVersion = extBrowser.extensionVersion;
  b3Metrics.extCaps = extBrowser.extCaps;
  b3Metrics.actualBrandSlot = expectedSlotApp;
  b3Metrics.swProduct = swIdentity.swProduct;
  checks.b3_1_extension_connect.passed = true;

  // ==========================================================================
  // B3.2 — SystemInfo.getProcessInfo Live (closes W6R-07 G3-1)
  // ==========================================================================
  checks.b3_2_process_info.executed = true;
  const procInfo = await telemetry.latencies.measure('b3_process_info', () =>
    extBrowser.cdp.send('SystemInfo.getProcessInfo', {}, undefined, scaleTimeout(5000)),
  );
  opCounter += 1;

  assert.ok(Array.isArray(procInfo?.processInfo), 'SystemInfo.getProcessInfo must return processInfo array');
  const browserProcInfo = procInfo.processInfo.find(item => item.type === 'browser');
  const utilityProcInfo = procInfo.processInfo.find(item => item.type === 'utility');
  assert.ok(
    browserProcInfo && Number.isInteger(browserProcInfo.id) && browserProcInfo.id > 0,
    `SystemInfo.getProcessInfo must return real non-zero browser.pid (got ${JSON.stringify(procInfo)})`,
  );
  assert.ok(
    utilityProcInfo && Number.isInteger(utilityProcInfo.id) && utilityProcInfo.id > 0,
    `SystemInfo.getProcessInfo must return real non-zero host utility pid (got ${JSON.stringify(procInfo)})`,
  );
  assert.equal(extBrowser.pid, browserProcInfo.id, 'BrowserLane record.pid must match SystemInfo.getProcessInfo browser.id');
  assert.equal(entry.processId, browserProcInfo.id, 'annotateWindows entry.processId must expose real non-zero browser.pid');
  assert.equal(isProcessAlive(utilityProcInfo.id), true, 'Reported native host utility PID must be a live OS process');
  if (browserProcess?.pid) {
    const launchedTree = await telemetry.sampler.sampleTree([browserProcess.pid]).catch(() => null);
    const inLaunchedTree = browserProcInfo.id === browserProcess.pid
      || Boolean(launchedTree?.pids?.includes(browserProcInfo.id));
    if (!inLaunchedTree) {
      throw makeCategorizedError(
        FAILURE_CATEGORIES.BRAND_IDENTITY_MISMATCH,
        `Connected extension browser PID (${browserProcInfo.id}) does not belong to launched browser instance (pid=${browserProcess.pid})`,
        {
          launchedPid: browserProcess.pid,
          connectedBrowserPid: browserProcInfo.id,
          launchedTreePids: launchedTree?.pids ?? [],
        },
      );
    }
  }
  trackedExtraPids.add(browserProcInfo.id);
  trackedExtraPids.add(utilityProcInfo.id);
  processGuard.track(utilityProcInfo.id, 'native-host-mjs');
  b3Metrics.processInfo = {
    browserPid: browserProcInfo.id,
    hostUtilityPid: utilityProcInfo.id,
    laneBrowserPid: extBrowser.pid,
    entryProcessId: entry.processId,
  };
  checks.b3_2_process_info.passed = true;

  // ==========================================================================
  // B3.3 — Ordinary Form Page (/form)
  // ==========================================================================
  checks.b3_3_ordinary_form.executed = true;
  const formOpen = await telemetry.latencies.measure('b3_open_form', () =>
    lane.run('set_value', { elementId: `${entry.id}:new-tab`, value: `${siteOrigin}/form` }, {}),
  );
  opCounter += 1;
  const formTab = formOpen.meta.opened;
  assert.ok(formTab?.id, 'Opening /form via new-tab must return tab handle');

  let formSnap = await telemetry.latencies.measure('b3_form_snapshot', () =>
    lane.run('snapshot', { browserTab: formTab.id }, {}),
  );
  opCounter += 1;
  const formSnapText = pageText(formSnap);
  const nameFieldId = idOf(formSnapText, /textbox "Customer Name"/);
  const prioSelectId = idOf(formSnapText, /combobox "Priority"/);
  const applyBtnId = idOf(formSnapText, /button "Apply Changes"/);

  const nameRes = await telemetry.latencies.measure('b3_form_set_value', () =>
    lane.run('set_value', { browserTab: formTab.id, elementId: nameFieldId, value: 'Ada Lovelace' }, {}),
  );
  assert.equal(nameRes.meta.verifyValue, 'Ada Lovelace');
  const prioRes = await telemetry.latencies.measure('b3_form_select', () =>
    lane.run('set_value', { browserTab: formTab.id, elementId: prioSelectId, value: 'High', matchBy: 'label' }, {}),
  );
  assert.equal(prioRes.meta.verifyValue, 'High');
  await telemetry.latencies.measure('b3_form_click', () =>
    lane.run('click', { browserTab: formTab.id, elementId: applyBtnId }, {}),
  );
  opCounter += 3;

  formSnap = await lane.run('snapshot', { browserTab: formTab.id }, {});
  assert.match(pageText(formSnap), /Applied:Ada Lovelace:high:trusted=true/, 'Form interactions must produce trusted click state');
  b3Metrics.ordinaryFormPassed = true;
  checks.b3_3_ordinary_form.passed = true;

  // ==========================================================================
  // B3.4 — QUIET_SCRIPT_V2 via Real chrome.debugger + DSH.expression (/spinner)
  // ==========================================================================
  checks.b3_4_quiet_v2_spinner.executed = true;
  const spinnerOpen = await lane.run('set_value', { elementId: `${entry.id}:new-tab`, value: `${siteOrigin}/spinner` }, {});
  const spinnerTab = spinnerOpen.meta.opened;
  const spinnerLaneTab = lane.tabs.get(spinnerTab.id);
  assert.ok(spinnerLaneTab, 'Spinner tab record must exist in BrowserLane');

  lane.seriesActive = () => true;
  try {
    const spinnerSnap0 = pageText(await lane.run('snapshot', { browserTab: spinnerTab.id }, {}));
    assert.match(spinnerSnap0, /High-Noise Spinner Fixture/);

    await waitUntil(
      () => tools.evalPage(`${siteOrigin}/spinner`, 'window.__spinnerTicks >= 3'),
      { timeoutMs: scaleTimeout(5000), intervalMs: 30, label: 'spinner ticks warm-up' },
    );

    const quietRunsMs = [];
    const quietCeilingMs = scaleTimeout(750);
    // Run 3 real quiet checks through LineSocket -> DSH.expression({ operation: 'quiet' }) -> chrome.debugger.
    for (let i = 0; i < 3; i++) {
      const ticksBefore = await tools.evalPage(`${siteOrigin}/spinner`, 'window.__spinnerTicks');
      const t0 = performance.now();
      const quietRes = await telemetry.latencies.measure('b3_quiet_v2_spinner', () =>
        lane.send(
          spinnerLaneTab,
          i === 0 ? 'DSH.expression' : 'Runtime.evaluate',
          i === 0
            ? { operation: 'quiet', awaitPromise: true, returnByValue: true }
            : { expression: globalThis.dshPageOperations.QUIET_SCRIPT, awaitPromise: true, returnByValue: true },
          scaleTimeout(5000),
        ),
      );
      const elapsedMs = Math.round(performance.now() - t0);
      opCounter += 1;
      const ticksAfter = await tools.evalPage(`${siteOrigin}/spinner`, 'window.__spinnerTicks');
      assert.equal(quietRes?.result?.value, true, 'QUIET_SCRIPT_V2 via DSH.expression must resolve to true');
      assert.ok(ticksAfter > ticksBefore, `Spinner must keep ticking while QUIET_SCRIPT_V2 runs (${ticksBefore} -> ${ticksAfter})`);
      assert.ok(
        elapsedMs < quietCeilingMs,
        `QUIET_SCRIPT_V2 must not stall on 30ms spinner (got ${elapsedMs}ms, ceiling=${quietCeilingMs}ms)`,
      );
      quietRunsMs.push(elapsedMs);
    }

    // Trigger real delayed business DOM insertion (155ms) alongside the 30ms spinner via BrowserLane click (runs settle()).
    const send0=lane.send;
    const ops=globalThis.dshPageOperations;
    const arm=process.env.BENCH_BUILD==='stable'?'ABBA':'BAAB';
    const sequence=arm.repeat(3).split('');
    let clickSettleMs=0, aMiss=0, bMiss=0;
    assert.equal(lane.hasExtOp(spinnerLaneTab,'expressions','quietV2'), true);
    for(const [i,variant] of sequence.entries()) {
      const before=pageText(await lane.run('snapshot',{browserTab:spinnerTab.id},{}));
      const saveBtnId=idOf(before,/button "Save Record"/);
      let quiet=0,at,done;
      lane.send=async function(tab,method,params,...rest){
        if(method==='Runtime.evaluate' && params?.expression===ops.QUIET_SCRIPT) {
          ++quiet;
          if(variant==='B') params={...params,expression:ops.expressions.quietV2};
          at=performance.now();
          const result=await send0.call(this,tab,method,params,...rest);
          done=performance.now();
          return result;
        }
        return send0.call(this,tab,method,params,...rest);
      };
      const tClick0=performance.now();
      try { await telemetry.latencies.measure('b3_quiet_v2_delayed_save',()=>lane.run('click',{browserTab:spinnerTab.id,elementId:saveBtnId},{})); }
      finally { lane.send=send0; }
      clickSettleMs=Math.round(performance.now()-tClick0);
      opCounter++;
      const afterSaveSnap=pageText(await lane.run('snapshot',{browserTab:spinnerTab.id},{}));
      const first=/Saved OK/.test(afterSaveSnap);
      const firstMs=Math.round(performance.now()-tClick0);
      if(!first){if(variant==='A') aMiss++; else bMiss++;}
      console.log('SAMPLE',JSON.stringify({variant,i,quiet,first,clickSettleMs,firstMs,afterQuietMs:Math.round(done-at),preQuietMs:Math.round(at-tClick0),working:/Working/.test(afterSaveSnap)}));
      assert.equal(quiet,1);
      const settled=await waitUntil(async()=>{const snap=pageText(await lane.run('snapshot',{browserTab:spinnerTab.id},{}));return /Saved OK/.test(snap);},{timeoutMs:2500,intervalMs:50,label:'observable end state for next independent action'});
      assert(settled);
    }
    console.log('PAIRED', JSON.stringify({aMiss,bMiss,total:sequence.length}));
    assert.equal(bMiss,0,'All V2 samples must observe the final result at first snapshot');
    b3Metrics.quietV2 = {
      spinnerRunsMs: quietRunsMs,
      spinnerAvgMs: Math.round(quietRunsMs.reduce((a, b) => a + b, 0) / quietRunsMs.length),
      delayedSaveClickSettleMs: clickSettleMs,
    };
    checks.b3_4_quiet_v2_spinner.passed = true;
  } finally {
    lane.seriesActive = () => false;
  }

  // ==========================================================================
  // B3.5 — Shadow DOM & ARIA Elements (/shadow-aria)
  // ==========================================================================
  checks.b3_5_shadow_dom_aria.executed = true;
  const shadowOpen = await lane.run('set_value', { elementId: `${entry.id}:new-tab`, value: `${siteOrigin}/shadow-aria` }, {});
  const shadowTab = shadowOpen.meta.opened;
  const shadowLaneTab = lane.tabs.get(shadowTab.id);

  lane.seriesActive = () => true;
  try {
    const shadowSnap0 = pageText(await telemetry.latencies.measure('b3_shadow_snapshot', () =>
      lane.run('snapshot', { browserTab: shadowTab.id }, {}),
    ));
    opCounter += 1;
    const shadowInputId = idOf(shadowSnap0, /textbox "Shadow Note"/);
    const shadowBtnId = idOf(shadowSnap0, /button "Shadow Trigger"/);
    const ariaSwitchId = idOf(shadowSnap0, /switch "Enable Sync"/);

    // Verify extension 0.2.1 pierce/ Shadow DOM selector resolution live through chrome.debugger.
    const pierceRes = await telemetry.latencies.measure('b3_shadow_pierce_resolve', () =>
      lane.send(shadowLaneTab, 'DSH.workflowResolveSelector', { selector: 'pierce/metrics-card >>> #shadow-action' }, scaleTimeout(5000)),
    );
    assert.equal(pierceRes?.status, 'found', `Expected pierce/ Shadow DOM selector to resolve (got ${JSON.stringify(pierceRes)})`);
    assert.ok(Number.isInteger(pierceRes.backendNodeId) && pierceRes.backendNodeId > 0);

    const shadowSet = await lane.run('set_value', { browserTab: shadowTab.id, elementId: shadowInputId, value: 'shadow-ok' }, {});
    assert.equal(shadowSet.meta.verifyValue, 'shadow-ok');
    await lane.run('click', { browserTab: shadowTab.id, elementId: shadowBtnId }, {});
    await lane.run('click', { browserTab: shadowTab.id, elementId: ariaSwitchId }, {});
    opCounter += 4;

    const shadowSnap1 = pageText(await lane.run('snapshot', { browserTab: shadowTab.id }, {}));
    assert.match(shadowSnap1, /ShadowClicked:shadow-ok:trusted=true/, 'Shadow DOM button click must work end-to-end');
    assert.match(shadowSnap1, /Sync=true/, 'ARIA switch click must update state');
    b3Metrics.shadowDomAndAriaPassed = true;
    checks.b3_5_shadow_dom_aria.passed = true;
  } finally {
    lane.seriesActive = () => false;
  }

  // ==========================================================================
  // B3.6 — WebMCP Declarative `<form toolname="export_report">` (/webmcp)
  // ==========================================================================
  checks.b3_6_webmcp_readonly.executed = true;
  const webMcpOpen = await lane.run('set_value', { elementId: `${entry.id}:new-tab`, value: `${siteOrigin}/webmcp` }, {});
  const webMcpTab = webMcpOpen.meta.opened;
  const webMcpLaneTab = lane.tabs.get(webMcpTab.id);

  await telemetry.latencies.measure('b3_webmcp_snapshot', () =>
    lane.run('snapshot', { browserTab: webMcpTab.id }, {}),
  );
  opCounter += 1;

  assert.ok(webMcpLaneTab.webMcp?.detected === true, `Expected WebMCP detection on /webmcp tab (got ${JSON.stringify(webMcpLaneTab.webMcp)})`);
  assert.ok(webMcpLaneTab.webMcp.toolCount >= 1);
  assert.ok(
    webMcpLaneTab.webMcp.toolNames.includes('export_report'),
    `Expected export_report in detected WebMCP toolNames (got ${JSON.stringify(webMcpLaneTab.webMcp.toolNames)})`,
  );

  // Subsequent annotateWindows must surface cached webMcp metadata without invoking any tool.
  const listedWithWebMcp = await listExtensionBrowser();
  const listedWebMcpTab = listedWithWebMcp?.tabs?.find(t => t.id === webMcpTab.id);
  assert.equal(listedWebMcpTab?.webMcp?.detected, true);
  assert.ok(listedWebMcpTab?.webMcp?.toolNames?.includes('export_report'));

  const webMcpInvokedCount = await tools.evalPage(`${siteOrigin}/webmcp`, 'window.__webMcpInvoked');
  assert.equal(webMcpInvokedCount, 0, 'WebMCP discovery probe must remain strictly read-only (0 invocations)');
  assert.equal(webMcpPostHits.length, 0, 'WebMCP form must never be auto-submitted');
  b3Metrics.webMcp = { ...webMcpLaneTab.webMcp, invokedCount: webMcpInvokedCount };
  checks.b3_6_webmcp_readonly.passed = true;

  // ==========================================================================
  // B3.7 — DSH.focusTab Switches Focus Cleanly Across Tabs
  // ==========================================================================
  checks.b3_7_focus_tab.executed = true;
  const activeTabUrl = () => tools.worker(
    'chrome.tabs.query({ active: true }).then(list => list.map(t => t.url || t.pendingUrl || ""))',
  );

  const focusWebMcp = await telemetry.latencies.measure('b3_focus_tab', () =>
    lane.focusTabByKey(webMcpTab.id, { timeoutMs: scaleTimeout(5000) }),
  );
  opCounter += 1;
  assert.equal(focusWebMcp.ok, true, `DSH.focusTab to /webmcp failed: ${JSON.stringify(focusWebMcp)}`);
  assert.equal(focusWebMcp.focused, true);
  assert.equal(focusWebMcp.method, 'DSH.focusTab', `Expected DSH.focusTab method, got ${focusWebMcp.method}`);
  await waitUntil(
    async () => (await activeTabUrl()).some(u => u.startsWith(`${siteOrigin}/webmcp`)),
    { timeoutMs: scaleTimeout(5000), intervalMs: 50, label: 'active tab switched to /webmcp' },
  );

  const focusForm = await telemetry.latencies.measure('b3_focus_tab', () =>
    lane.focusTabByKey(formTab.id, { timeoutMs: scaleTimeout(5000) }),
  );
  opCounter += 1;
  assert.equal(focusForm.ok, true, `DSH.focusTab to /form failed: ${JSON.stringify(focusForm)}`);
  assert.equal(focusForm.focused, true);
  assert.equal(focusForm.method, 'DSH.focusTab');
  await waitUntil(
    async () => (await activeTabUrl()).some(u => u.startsWith(`${siteOrigin}/form`)),
    { timeoutMs: scaleTimeout(5000), intervalMs: 50, label: 'active tab switched back to /form' },
  );
  b3Metrics.focusTabPassed = true;
  checks.b3_7_focus_tab.passed = true;

  // ==========================================================================
  // B3.8 — Extension Download Tracking (`download-tracker.js`) + Real CSV Verification
  // ==========================================================================
  checks.b3_8_download_verification.executed = true;
  const verifiedDownloadEvents = [];
  lane.onVerifiedDownload = rec => verifiedDownloadEvents.push(rec);

  const dlOpen = await lane.run('set_value', { elementId: `${entry.id}:new-tab`, value: `${siteOrigin}/download` }, {});
  const dlTab = dlOpen.meta.opened;
  const dlLaneTab = lane.tabs.get(dlTab.id);

  lane.seriesActive = () => true;
  let capturedSwDownload = null;
  let downloadedFilePath = path.join(downloadDir, EXPECTED_CSV_FILENAME);
  try {
    const dlSnap = pageText(await lane.run('snapshot', { browserTab: dlTab.id }, {}));
    const csvLinkId = idOf(dlSnap, /link "Download Quarterly CSV"/);

    await telemetry.latencies.measure('b3_csv_download_click', () =>
      lane.run('click', { browserTab: dlTab.id, elementId: csvLinkId }, {}),
    );
    opCounter += 1;

    // Wait for real CSV bytes to land on disk in our isolated download directory.
    await waitUntil(
      async () => {
        if (!existsSync(downloadedFilePath)) return false;
        try {
          const st = await lstat(downloadedFilePath);
          return st.isFile() && st.size === EXPECTED_CSV_BYTES;
        } catch {
          return false;
        }
      },
      { timeoutMs: scaleTimeout(15000), intervalMs: 100, label: 'real CSV downloaded to isolated downloadDir' },
    );

    const diskCsv = await readFile(downloadedFilePath, 'utf8');
    assert.equal(diskCsv, EXPECTED_CSV_BODY, 'Downloaded CSV file contents must match fixture server payload');

    // Wait for extension SW download-tracker.js to record completed transfer for the real CSV.
    capturedSwDownload = await waitUntil(
      async () => {
        const list = await tools.worker('dshTaskDownloads.listRecords()');
        return Array.isArray(list)
          ? list.find(r => r.suggestedFilename === EXPECTED_CSV_FILENAME && r.transfer === 'completed') || null
          : null;
      },
      { timeoutMs: scaleTimeout(10000), intervalMs: 100, label: 'extension SW captured completed CSV download' },
    );

    assert.equal(capturedSwDownload.source, 'cdp');
    assert.ok(typeof capturedSwDownload.cdpGuid === 'string' && capturedSwDownload.cdpGuid.length > 0);
    assert.equal(capturedSwDownload.transfer, 'completed');
    assert.equal(capturedSwDownload.tracking, 'ended');
    assert.equal(capturedSwDownload.executableRisk, false);

    // Wait for BrowserLane ledger to receive DSH.downloadUpdated for the same cdpGuid.
    const laneDlRec = await waitUntil(
      () => lane.getTaskDownloads().find(r => r.cdpGuid === capturedSwDownload.cdpGuid && r.transfer === 'completed') || null,
      { timeoutMs: scaleTimeout(8000), intervalMs: 80, label: 'BrowserLane received DSH.downloadUpdated' },
    );
    assert.equal(laneDlRec.suggestedFilename, EXPECTED_CSV_FILENAME);
    assert.equal(laneDlRec.sourceLane, 'browser_extension');

    // Run authoritative local disk verification via download-tracker.js + BrowserLane verification pipeline.
    const realFsOps = { lstat, realpath };
    const directVerified = await globalThis.dshDownloadTracker.verifyLocalDownloadFile(
      { ...capturedSwDownload, filename: downloadedFilePath, totalBytes: EXPECTED_CSV_BYTES },
      realFsOps,
      downloadDir,
    );
    assert.equal(directVerified.file, 'verified');
    assert.equal(directVerified.uiProjection, 'file_verified');
    assert.equal(directVerified.executableRisk, false);
    assert.equal(directVerified.verifiedPath.toLowerCase(), path.resolve(downloadedFilePath).toLowerCase());

    // Negative guards: both literal path traversal (`..`) and outside-root paths must be rejected.
    const literalTraversalRejected = await globalThis.dshDownloadTracker.verifyLocalDownloadFile(
      { ...capturedSwDownload, filename: `${downloadDir}\\..\\escape.csv`, totalBytes: EXPECTED_CSV_BYTES },
      realFsOps,
      downloadDir,
    );
    assert.notEqual(literalTraversalRejected.file, 'verified');
    assert.equal(literalTraversalRejected.failureReason, 'path_traversal');
    const outsideDirRejected = await globalThis.dshDownloadTracker.verifyLocalDownloadFile(
      { ...capturedSwDownload, filename: path.join(downloadDir, '..', 'escape.csv'), totalBytes: EXPECTED_CSV_BYTES },
      realFsOps,
      downloadDir,
    );
    assert.notEqual(outsideDirRejected.file, 'verified');
    assert.equal(outsideDirRejected.failureReason, 'outside_expected_dir');

    // Feed resolved disk path through BrowserLane's extension download verification hook & verify callback fires once.
    lane.handleExtensionDownloadUpdated(extBrowser, {
      ...capturedSwDownload,
      filename: downloadedFilePath,
      totalBytes: EXPECTED_CSV_BYTES,
    });
    await lane.flushDownloadVerifications();

    const verifiedLedger = lane.getTaskDownloads({ recordId: capturedSwDownload.recordId })[0];
    assert.equal(verifiedLedger?.file, 'verified');
    assert.equal(verifiedLedger?.uiProjection, 'file_verified');
    assert.equal(verifiedLedger?.executableRisk, false);
    assert.equal(verifiedDownloadEvents.length, 1, 'onVerifiedDownload must fire once for verified CSV');
    assert.equal(verifiedDownloadEvents[0].sourceLane, 'browser_extension');
    assert.equal(verifiedDownloadEvents[0].origin, siteOrigin);
    assert.ok(dlLaneTab.downloads.some(d => d.guid === capturedSwDownload.cdpGuid && d.file === 'verified'));

    b3Metrics.downloadVerification = {
      filename: EXPECTED_CSV_FILENAME,
      bytes: EXPECTED_CSV_BYTES,
      cdpGuid: capturedSwDownload.cdpGuid,
      uiProjection: verifiedLedger.uiProjection,
      verifiedPath: verifiedLedger.verifiedPath,
    };
    checks.b3_8_download_verification.passed = true;
  } finally {
    lane.seriesActive = () => false;
  }

  // ==========================================================================
  // B3.9 — Popup Renders Cleanly at Exact 320px Width (100vw Collapse Guard)
  // ==========================================================================
  checks.b3_9_popup_320px.executed = true;
  const measurePopupGeometry = async (sessionId, { requireHydrated = true } = {}) => {
    const res = await tools.send(
      'Runtime.evaluate',
      {
        expression: `(() => {
          const body = document.body;
          const allow = document.getElementById('allow');
          const link = document.head.querySelector('link[href="popup.css"]');
          if (!body || !allow || !link || !link.sheet) return null;
          if (${requireHydrated ? 'true' : 'false'} && allow.disabled) return null;
          const ar = allow.getBoundingClientRect();
          if (ar.width <= 0 || ar.height <= 0) return null;
          return {
            innerWidth: window.innerWidth,
            innerHeight: window.innerHeight,
            bodyClientWidth: body.clientWidth,
            bodyOffsetWidth: body.offsetWidth,
            bodyScrollWidth: body.scrollWidth,
            docScrollWidth: document.documentElement.scrollWidth,
            computedWidth: getComputedStyle(body).width,
            allowDisabled: Boolean(allow.disabled),
            allowRect: {
              left: Math.round(ar.left),
              right: Math.round(ar.right),
              top: Math.round(ar.top),
              bottom: Math.round(ar.bottom),
              width: Math.round(ar.width),
              height: Math.round(ar.height),
            },
            versionText: document.getElementById('version')?.textContent || '',
          };
        })()`,
        returnByValue: true,
      },
      sessionId,
    );
    return res?.result?.value ?? null;
  };

  await telemetry.latencies.measure('b3_popup_320px', async () => {
    const openedPopup = await tools.worker('chrome.action.openPopup().then(() => true)');
    assert.equal(openedPopup, true, 'chrome.action.openPopup() must succeed');

    const popupCtx = await waitUntil(
      () => tools.worker(
        "chrome.runtime.getContexts({ contextTypes: ['POPUP'] }).then(items => items.find(i => i.documentUrl === chrome.runtime.getURL('popup.html')) || null)",
      ),
      { timeoutMs: scaleTimeout(10000), intervalMs: 100, label: 'extension POPUP context' },
    );
    const popupTarget = await waitUntil(
      async () => (await tools.send('Target.getTargets')).targetInfos.find(t => t.url === popupCtx.documentUrl) || null,
      { timeoutMs: scaleTimeout(10000), intervalMs: 100, label: 'extension popup target' },
    );

    const { sessionId: popupSid } = await tools.send('Target.attachToTarget', { targetId: popupTarget.targetId, flatten: true });
    try {
      // 1) Natural popup auto-sizing check (catches `max-width: 100vw` collapse regression!).
      const naturalGeo = await waitUntil(
        () => measurePopupGeometry(popupSid),
        { timeoutMs: scaleTimeout(8000), intervalMs: 80, label: 'popup natural layout ready' },
      );
      assert.ok(
        naturalGeo.bodyOffsetWidth >= 300 && naturalGeo.bodyOffsetWidth <= 340,
        `Popup natural width must not collapse (expected 300..340px, got ${JSON.stringify(naturalGeo)})`,
      );
      assert.ok(
        naturalGeo.bodyScrollWidth <= 340,
        `Popup natural body.scrollWidth must be <= 340px (got ${naturalGeo.bodyScrollWidth})`,
      );
      assert.ok(
        naturalGeo.allowRect.left >= 0 && naturalGeo.allowRect.right <= Math.max(naturalGeo.innerWidth, 340),
        `#allow switch must stay inside natural popup viewport horizontally (${JSON.stringify(naturalGeo)})`,
      );

      // 2) Exact 320px viewport emulation guard (Chrome rejects Emulation.setDeviceMetricsOverride
      //    on action POPUP targets, so open popup.html in a privileged extension tab via chrome.tabs.create).
      let exact320Geo = null;
      let emuTabId = null;
      try {
        await tools.send('Emulation.setDeviceMetricsOverride', {
          width: 320,
          height: 520,
          deviceScaleFactor: 1,
          mobile: false,
        }, popupSid);
        await sleep(60);
        exact320Geo = await waitUntil(
          () => measurePopupGeometry(popupSid),
          { timeoutMs: scaleTimeout(5000), intervalMs: 60, label: 'popup exact 320px layout' },
        );
      } catch (err) {
        if (!/metrics override/i.test(String(err?.message ?? ''))) throw err;
        emuTabId = await tools.worker("chrome.tabs.create({ url: chrome.runtime.getURL('popup.html'), active: true }).then(t => t.id)");
        const emuTarget = await waitUntil(
          async () => (await tools.send('Target.getTargets')).targetInfos.find(
            t => t.type === 'page' && t.url === popupCtx.documentUrl && t.targetId !== popupTarget.targetId,
          ) || null,
          { timeoutMs: scaleTimeout(8000), intervalMs: 80, label: 'popup emulation tab target' },
        );
        const { sessionId: emuSid } = await tools.send('Target.attachToTarget', { targetId: emuTarget.targetId, flatten: true });
        await tools.send('Emulation.setDeviceMetricsOverride', {
          width: 320,
          height: 520,
          deviceScaleFactor: 1,
          mobile: false,
        }, emuSid);
        await sleep(60);
        exact320Geo = await waitUntil(
          () => measurePopupGeometry(emuSid, { requireHydrated: false }),
          { timeoutMs: scaleTimeout(8000), intervalMs: 80, label: 'popup tab exact 320px layout' },
        );
        // Security bonus check: verifyTrustedUiSender must reject untrusted TAB context, leaving #allow disabled.
        assert.equal(exact320Geo.allowDisabled, true, 'Untrusted TAB context must not hydrate #allow');
      } finally {
        if (Number.isInteger(emuTabId)) {
          await tools.worker(`chrome.tabs.remove(${emuTabId}).catch(() => {})`).catch(() => {});
        }
      }
      assert.equal(exact320Geo.innerWidth, 320, 'Emulated popup viewport width must be exact 320px');
      assert.ok(
        exact320Geo.bodyScrollWidth <= 340,
        `Popup body.scrollWidth at 320px must be <= 340 (got ${exact320Geo.bodyScrollWidth})`,
      );
      assert.ok(
        exact320Geo.allowRect.left >= 0 &&
        exact320Geo.allowRect.right <= 320 &&
        exact320Geo.allowRect.top >= 0 &&
        exact320Geo.allowRect.bottom <= 520,
        `#allow switch must be fully inside 320x520 viewport (${JSON.stringify(exact320Geo.allowRect)})`,
      );
      b3Metrics.popup320px = { natural: naturalGeo, exact320: exact320Geo };
      checks.b3_9_popup_320px.passed = true;
    } finally {
      await tools.send('Target.closeTarget', { targetId: popupTarget.targetId }).catch(() => {});
    }
  });
  opCounter += 1;

  await sampleAll();

  // ==========================================================================
  // B4.1 — Multi-Session Broker: Primary + Secondary Over Real Named Pipe
  // ==========================================================================
  checks.b4_1_broker_attach.executed = true;
  const primaryBroker = lane.extensionServer?.broker;
  assert.ok(primaryBroker, 'BrowserLane.extensionServer must expose broker API');
  assert.equal(primaryBroker.role, 'primary');
  const primarySessionId = primaryBroker.hostSessionId;
  assert.ok(typeof primarySessionId === 'string' && primarySessionId !== 'default', 'Primary hostSessionId must be non-default');

  // Security guard: wrong secret Secondary must be rejected with AUTH_DENIED.
  const badSecondary = createExtensionBroker({
    pipePath,
    secret: randomBytes(32),
    hostSessionId: `bad-secondary-${randomBytes(4).toString('hex')}`,
  });
  await assert.rejects(
    badSecondary.start(),
    err => err.code === BROKER_ERROR_CODES.AUTH_DENIED,
    'Secondary with wrong secret must be rejected with AUTH_DENIED',
  );
  await badSecondary.close();

  const failoverEvents = [];
  const secondarySessionId = `secondary-live-${randomBytes(4).toString('hex')}`;
  secondary = createExtensionBroker({
    pipePath,
    secretFile,
    hostSessionId: secondarySessionId,
    onPrimaryFailover: info => failoverEvents.push({ ...info, atMs: Date.now() }),
  });
  const secStart = await telemetry.latencies.measure('b4_secondary_attach', () => secondary.start());
  opCounter += 1;
  assert.equal(secStart.role, 'secondary');
  assert.equal(primaryBroker.getSecondaryCount(), 1, 'Primary broker must report 1 connected Secondary');
  checks.b4_1_broker_attach.passed = true;

  // ==========================================================================
  // B4.2 — Concurrent Separate-Tab Operations (0 Cross-Talk)
  // ==========================================================================
  checks.b4_2_concurrent_tabs.executed = true;
  const findChromeTabIdByUrlPrefix = async urlPrefix => waitUntil(
    async () => {
      const list = await tools.worker('chrome.tabs.query({}).then(ts => ts.map(t => ({ id: t.id, url: t.url || t.pendingUrl || "" })))');
      const hit = Array.isArray(list) ? list.find(t => t.url.startsWith(urlPrefix)) : null;
      return hit?.id ?? null;
    },
    { timeoutMs: scaleTimeout(10000), intervalMs: 100, label: `chrome tabId for ${urlPrefix}` },
  );

  lane.seriesActive = () => true;
  let primaryTab;
  let primaryLaneTab;
  let primaryChromeTabId;
  let secondaryTargetId;
  let secondaryChromeTabId;
  let secondaryExtSessionId;
  try {
    // Primary creates & attaches its own tab via BrowserLane.
    const pOpen = await lane.run('set_value', { elementId: `${entry.id}:new-tab`, value: `${siteOrigin}/broker-primary` }, {});
    primaryTab = pOpen.meta.opened;
    primaryLaneTab = lane.tabs.get(primaryTab.id);
    assert.ok(primaryLaneTab?.sessionId, 'Primary tab must be attached while seriesActive=true');
    primaryChromeTabId = await findChromeTabIdByUrlPrefix(`${siteOrigin}/broker-primary`);

    // Secondary creates & attaches its own tab over the REAL Named Pipe -> Primary -> host.mjs -> Extension 0.2.1!
    const sCreated = await telemetry.latencies.measure('b4_secondary_create_tab', () =>
      secondary.sendCommand({
        method: 'Target.createTarget',
        params: { url: `${siteOrigin}/broker-secondary` },
        isWrite: true,
      }),
    );
    opCounter += 1;
    assert.ok(typeof sCreated?.targetId === 'string' && sCreated.targetId.length > 0, 'Secondary Target.createTarget must return targetId');
    secondaryTargetId = sCreated.targetId;
    secondaryChromeTabId = await findChromeTabIdByUrlPrefix(`${siteOrigin}/broker-secondary`);
    assert.notEqual(secondaryChromeTabId, primaryChromeTabId, 'Primary and Secondary must own distinct browser tabs');

    const sAttached = await telemetry.latencies.measure('b4_secondary_attach_tab', () =>
      secondary.sendCommand({
        tabId: secondaryChromeTabId,
        method: 'Target.attachToTarget',
        params: { targetId: secondaryTargetId },
        isWrite: false,
      }),
    );
    opCounter += 1;
    assert.ok(typeof sAttached?.sessionId === 'string' && sAttached.sessionId.startsWith('ext-'));
    secondaryExtSessionId = sAttached.sessionId;
    assert.notEqual(secondaryExtSessionId, primaryLaneTab.sessionId);

    // Wait for Secondary page to finish loading before starting concurrent loop.
    await waitUntil(
      async () => {
        const ft = await secondary.sendCommand({
          tabId: secondaryChromeTabId,
          sessionId: secondaryExtSessionId,
          method: 'Page.getFrameTree',
          params: {},
          isWrite: false,
        });
        return String(ft?.frameTree?.frame?.url || '').startsWith(`${siteOrigin}/broker-secondary`);
      },
      { timeoutMs: scaleTimeout(10000), intervalMs: 100, label: 'secondary tab frame loaded' },
    );

    const CONCURRENT_ROUNDS = 6;
    let primaryCrossTalk = 0;
    let secondaryCrossTalk = 0;

    const runPrimaryWorker = async () => {
      for (let i = 1; i <= CONCURRENT_ROUNDS; i++) {
        await telemetry.latencies.measure('b4_concurrent_primary', async () => {
          const snap = pageText(await lane.run('snapshot', { browserTab: primaryTab.id }, {}));
          if (!snap.includes('PRIMARY_TOKEN_ALPHA') || snap.includes('SECONDARY_TOKEN_BETA')) {
            primaryCrossTalk += 1;
          }
          const inpId = idOf(snap, /textbox "Primary Input"/);
          const btnId = idOf(snap, /button "Bump Primary"/);
          const setRes = await lane.run('set_value', { browserTab: primaryTab.id, elementId: inpId, value: `p-round-${i}` }, {});
          assert.equal(setRes.meta.verifyValue, `p-round-${i}`);
          await lane.run('click', { browserTab: primaryTab.id, elementId: btnId }, {});
        });
        opCounter += 1;
      }
    };

    const runSecondaryWorker = async () => {
      for (let i = 1; i <= CONCURRENT_ROUNDS; i++) {
        await telemetry.latencies.measure('b4_concurrent_secondary', async () => {
          const ft = await secondary.sendCommand({
            tabId: secondaryChromeTabId,
            sessionId: secondaryExtSessionId,
            method: 'Page.getFrameTree',
            params: {},
            isWrite: false,
          });
          const frameUrl = String(ft?.frameTree?.frame?.url || '');
          const ax = await secondary.sendCommand({
            tabId: secondaryChromeTabId,
            sessionId: secondaryExtSessionId,
            method: 'Accessibility.getFullAXTree',
            params: {},
            isWrite: false,
          });
          const axText = JSON.stringify(ax?.nodes ?? []);
          const quiet = await secondary.sendCommand({
            tabId: secondaryChromeTabId,
            sessionId: secondaryExtSessionId,
            method: 'DSH.expression',
            params: { operation: 'quiet', awaitPromise: true, returnByValue: true },
            isWrite: false,
          });
          assert.equal(quiet?.result?.value, true, 'Secondary DSH.expression quiet must succeed concurrently');
          if (
            !frameUrl.startsWith(`${siteOrigin}/broker-secondary`) ||
            !axText.includes('SECONDARY_TOKEN_BETA') ||
            axText.includes('PRIMARY_TOKEN_ALPHA')
          ) {
            secondaryCrossTalk += 1;
          }
        });
        opCounter += 1;
      }
    };

    await Promise.all([runPrimaryWorker(), runSecondaryWorker()]);
    assert.equal(primaryCrossTalk, 0, 'Primary session experienced cross-talk');
    assert.equal(secondaryCrossTalk, 0, 'Secondary session experienced cross-talk');

    const finalPrimarySnap = pageText(await lane.run('snapshot', { browserTab: primaryTab.id }, {}));
    assert.match(finalPrimarySnap, new RegExp(`PCount=${CONCURRENT_ROUNDS}:p-round-${CONCURRENT_ROUNDS}`));

    b4Metrics.concurrency = {
      roundsPerSession: CONCURRENT_ROUNDS,
      primaryCrossTalk,
      secondaryCrossTalk,
      primaryChromeTabId,
      secondaryChromeTabId,
    };
    checks.b4_2_concurrent_tabs.passed = true;

    await sampleAll();

    // ========================================================================
    // B4.3 — TAB_LEASED_BY_OTHER_SESSION Enforcement (Extension SW + Broker)
    // ========================================================================
    checks.b4_3_tab_lease_isolation.executed = true;
    const isLeasedByOther = err =>
      err?.code === BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION ||
      /TAB_LEASED_BY_OTHER_SESSION/.test(String(err?.message ?? ''));

    // Attack 1: Secondary tries Target.attachToTarget on Primary's active tab while spoofing params.hostSessionId.
    await assert.rejects(
      secondary.sendCommand({
        method: 'Target.attachToTarget',
        params: { targetId: primaryLaneTab.targetId, hostSessionId: primarySessionId },
        isWrite: false,
      }),
      isLeasedByOther,
      'Extension SW must reject Secondary Target.attachToTarget on Primary tab with TAB_LEASED_BY_OTHER_SESSION',
    );

    // Attack 2: Secondary tries to hijack Primary's live CDP sessionId directly in tabCommand.
    await assert.rejects(
      secondary.sendCommand({
        sessionId: primaryLaneTab.sessionId,
        method: 'Page.getFrameTree',
        params: {},
        isWrite: false,
      }),
      isLeasedByOther,
      'Extension SW tabCommand must reject Secondary using Primary sessionId with TAB_LEASED_BY_OTHER_SESSION',
    );

    // Attack 3: Secondary tries DSH.focusTab on Primary's active tab.
    await assert.rejects(
      secondary.sendCommand({
        method: 'DSH.focusTab',
        params: { targetId: primaryLaneTab.targetId },
        isWrite: false,
      }),
      isLeasedByOther,
      'Extension SW DSH.focusTab must reject Secondary focusing Primary tab with TAB_LEASED_BY_OTHER_SESSION',
    );

    // Attack 4: Primary holds broker tab lock on primaryChromeTabId; Secondary sending tabId must be blocked at Broker.
    const lockRes = primaryBroker.acquireTabLock(primarySessionId, primaryChromeTabId);
    assert.equal(lockRes.ok, true);
    await assert.rejects(
      secondary.sendCommand({
        tabId: primaryChromeTabId,
        method: 'Target.getTargetInfo',
        params: { targetId: primaryLaneTab.targetId },
        isWrite: false,
      }),
      isLeasedByOther,
      'Primary broker Per-Tab mutex must reject Secondary with TAB_LEASED_BY_OTHER_SESSION',
    );
    primaryBroker.releaseTabLock(primarySessionId, primaryChromeTabId);

    // Verify Primary tab remains completely intact after all rejected steal attempts.
    assert.match(pageText(await lane.run('snapshot', { browserTab: primaryTab.id }, {})), /PRIMARY_TOKEN_ALPHA/);

    // Cleanly detach and close Secondary's own tab before failover test.
    await secondary.sendCommand({
      tabId: secondaryChromeTabId,
      method: 'Target.detachFromTarget',
      params: { sessionId: secondaryExtSessionId },
      isWrite: false,
    }).catch(() => {});
    await secondary.sendCommand({
      tabId: secondaryChromeTabId,
      method: 'Target.closeTarget',
      params: { targetId: secondaryTargetId },
      isWrite: true,
    }).catch(() => {});

    b4Metrics.tabLeaseIsolation = {
      swAttachRejected: true,
      swSessionHijackRejected: true,
      swFocusStealRejected: true,
      brokerLockRejected: true,
      errorCode: BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION,
    };
    checks.b4_3_tab_lease_isolation.passed = true;
  } finally {
    lane.seriesActive = () => false;
  }

  // ==========================================================================
  // B4.4 — Simulated Primary Disconnect -> Failover -> Auto-Reconnect & Reconciliation
  // ==========================================================================
  checks.b4_4_failover_reconnect.executed = true;
  const disconnectInjectedAtMs = Date.now();
  lane.close();
  lane = null;

  // Secondary must receive onPrimaryFailover notification immediately when Primary pipe drops.
  await waitUntil(
    () => failoverEvents.length >= 1,
    { timeoutMs: scaleTimeout(8000), intervalMs: 40, label: 'Secondary received onPrimaryFailover' },
  );
  await assert.rejects(
    secondary.sendCommand({ method: 'Target.getTargets', params: {}, isWrite: false }),
    err => err?.code === BROKER_ERROR_CODES.EXTENSION_BROKER_FAILOVER,
    'Disconnected Secondary sendCommand must fail with EXTENSION_BROKER_FAILOVER',
  );
  await secondary.close();
  secondary = null;

  // Start a fresh Primary BrowserLane on the same Named Pipe: host.mjs must auto-reconnect & reconcile.
  lane = newLane();
  await lane.extensionReady;

  const reconnectedEntry = await telemetry.latencies.measure('b4_reconnect', () => waitUntil(
    async () => {
      const found = await listExtensionBrowser();
      return found?.status === 'connected' && found.tabs.some(t => t.title === 'W6 B3B4 Landing') ? found : null;
    },
    { timeoutMs: scaleTimeout(25000), intervalMs: 150, label: 'extension auto-reconnected to successor Primary' },
  ));
  const recoveredAtMs = Date.now();
  opCounter += 1;

  assert.equal(reconnectedEntry.id, entry.id, 'Extension must preserve the same browser profile id across reconnect');
  const reconnectedBrowser = [...lane.browsers.values()].find(b => b.source === 'extension' && b.key === reconnectedEntry.id);
  assert.ok(reconnectedBrowser, 'Reconnected extension browser record must exist');
  assert.ok(
    Number.isInteger(reconnectedBrowser.pid) && reconnectedBrowser.pid > 0,
    `Reconnected browser must still report real non-zero pid via SystemInfo.getProcessInfo (got ${reconnectedBrowser.pid})`,
  );

  // Verify extension SW reconciled cleanly: no stale attached sessions remain & user landing tab stays protected.
  const swAttachedAfterReset = await tools.worker('tabs.size');
  assert.equal(swAttachedAfterReset, 0, `Expected 0 stale attached tabs immediately after reconnect reset (got ${swAttachedAfterReset})`);
  const reconnectedLanding = reconnectedEntry.tabs.find(t => t.title === 'W6 B3B4 Landing');
  await assert.rejects(
    lane.run('snapshot', { browserTab: reconnectedLanding.id }, {}),
    /TAB_APPROVAL_REQUIRED/,
    'Reconnected session must preserve per-tab approval boundary on user tab',
  );

  // Verify fresh Primary + fresh Secondary can immediately operate the reconnected extension.
  secondary2 = createExtensionBroker({
    pipePath,
    secretFile,
    hostSessionId: `secondary-post-failover-${randomBytes(4).toString('hex')}`,
  });
  const sec2Start = await secondary2.start();
  assert.equal(sec2Start.role, 'secondary');
  const sec2Targets = await secondary2.sendCommand({ method: 'Target.getTargets', params: {}, isWrite: false });
  assert.ok(
    Array.isArray(sec2Targets?.targetInfos) && sec2Targets.targetInfos.some(t => t.title === 'W6 B3B4 Landing'),
    'Reconnected Secondary must successfully query live targets through successor Primary',
  );

  const postReconnectTab = (await lane.run('set_value', { elementId: `${reconnectedEntry.id}:new-tab`, value: `${siteOrigin}/form` }, {})).meta.opened;
  const postReconnectSnap = pageText(await lane.run('snapshot', { browserTab: postReconnectTab.id }, {}));
  assert.match(postReconnectSnap, /Ordinary Form Fixture/, 'Successor Primary must cleanly drive tabs after reconnect');
  opCounter += 2;

  telemetry.recordRecovery({
    id: 'primary-disconnect-reconnect',
    injectedAtMs: disconnectInjectedAtMs,
    recoveredAtMs,
    succeeded: true,
  });

  b4Metrics.failoverReconnect = {
    failoverEventsCount: failoverEvents.length,
    mttrMs: Math.max(0, recoveredAtMs - disconnectInjectedAtMs),
    preservedBrowserId: reconnectedEntry.id === entry.id,
    reconnectedPid: reconnectedBrowser.pid,
    staleAttachedTabsAfterReset: swAttachedAfterReset,
    secondaryReattached: true,
  };
  checks.b4_4_failover_reconnect.passed = true;

  await sampleAll();
  passed = true;
} catch (err) {
  primaryError = err;
  failureCategory = err?.failureCategory || 'assertion_failed';
  failureDiagnostics = err?.diagnostics ?? null;
} finally {
  // 1. Close broker clients, observer DevTools, and BrowserLane.
  await secondary2?.close?.().catch(() => {});
  await secondary?.close?.().catch(() => {});
  tools?.close?.();
  try { lane?.close?.(); } catch {}

  // 2. Capture full descendant list and kill entire browser + native host process tree.
  await processGuard.recordDescendants().catch(() => {});
  if (browserProcess?.pid) {
    await killProcessTree(browserProcess, {
      waitExitMs: scaleTimeout(8000),
      knownDescendantPids: [...trackedExtraPids],
      sampler: telemetry.sampler,
    }).catch(() => {});
  }
  for (const extraPid of trackedExtraPids) {
    if (isProcessAlive(extraPid)) {
      await killProcessTree(extraPid, { waitExitMs: scaleTimeout(4000), sampler: telemetry.sampler }).catch(() => {});
    }
  }

  let orphanCleanupError = null;
  try {
    await processGuard.cleanupAndAssertZeroOrphans({
      waitExitMs: scaleTimeout(8000),
      orphanWaitMs: scaleTimeout(4000),
      label: 'bench-b3-b4-real-extension-e2e',
    });
    telemetry.zeroInterference.orphanPids = 0;
  } catch (err) {
    telemetry.zeroInterference.orphanPids = 1;
    orphanCleanupError = err;
  }

  // 3. Remove all ephemeral HKCU NativeMessagingHosts keys and assert complete cleanup.
  let registryCleanupError = null;
  for (const regKey of registeredKeys) {
    try {
      await runReg('delete', regKey, '/f');
      const verifyGone = await runReg('query', regKey);
      assert.notEqual(verifyGone.status, 0, `Ephemeral registry key must be deleted: ${regKey}`);
    } catch (err) {
      if (!registryCleanupError) registryCleanupError = err;
    }
  }

  // 4. Close local HTTP fixture server and remove private temp directory.
  try { fixtureServer.close(); } catch {}
  await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 }).catch(() => {});

  // 5. Finalize telemetry report and close persistent hidden Win32 sampler.
  checks.cleanup_zero_orphans = { executed: true, passed: !orphanCleanupError && telemetry.zeroInterference.orphanPids === 0 };
  checks.cleanup_registry_removed = { executed: true, passed: !registryCleanupError };

  const checksSummary = aggregateGateResults(checks);
  const overallPassed = passed && !primaryError && !orphanCleanupError && !registryCleanupError && checksSummary.passed;
  const report = telemetry.buildReport({ iterations: opCounter, passed: overallPassed, gates: checks });
  await telemetry.close().catch(() => {});

  const treeMetrics = report.processes.chromium_tree ?? null;
  let postAssertError = null;
  if (overallPassed) {
    try {
      assert.ok(treeMetrics && treeMetrics.peakRssMb > 0, `Expected positive chromium_tree peakRssMb (got ${JSON.stringify(treeMetrics)})`);
      assert.ok(Number.isFinite(treeMetrics.handleDelta), 'Expected finite chromium_tree handleDelta');
      assert.ok(Number.isFinite(report.latencyMs.p50) && Number.isFinite(report.latencyMs.p95), 'Expected finite P50/P95 latency');
      assert.equal(report.zeroInterference.orphanPids, 0, 'Expected 0 orphan processes');
    } catch (err) {
      postAssertError = err;
    }
  }

  const finalPassed = overallPassed && !postAssertError;
  const finalError = primaryError || orphanCleanupError || registryCleanupError || postAssertError;
  const finalCategory = finalPassed
    ? null
    : (failureCategory || (orphanCleanupError || registryCleanupError ? 'cleanup_failed' : 'assertion_failed'));

  const finalPayload = {
    passed: finalPassed,
    skipped: false,
    suite: 'bench-b3-b4-real-extension-e2e',
    suiteId: 'bench-b3-b4-real-extension-e2e',
    gitSha: report.gitSha,
    strictMode: STRICT_MODE,
    failureCategory: finalCategory,
    error: finalError ? (finalError.message || String(finalError)) : null,
    ...(failureDiagnostics ? { diagnostics: failureDiagnostics } : {}),
    browser: {
      requestedApp: PREFERRED_BROWSER,
      app: preflightInfo.actualSlotApp || detectedBrowser.app,
      detectedApp: detectedBrowser.app,
      actualBrandSlot: preflightInfo.actualSlotApp,
      product: preflightInfo.swProduct || browserVersionInfo?.product || null,
      path: detectedBrowser.path,
      version: detectedBrowser.appInfo.version || browserVersionInfo?.product || null,
      browserVersionInfo,
      extensionId: extId,
      expectedBrowserKey: preflightInfo.expectedBrowserKey,
    },
    preflight: preflightInfo,
    checks,
    checksSummary,
    b3: b3Metrics,
    b4: b4Metrics,
    telemetry: {
      runId: report.runId,
      gitSha: report.gitSha,
      durationMs: report.durationMs,
      iterations: report.iterations,
      latencyMs: report.latencyMs,
      latencyByBucket: report.latencyByBucket,
      processes: report.processes,
      chromiumTree: treeMetrics
        ? {
            sampleCount: treeMetrics.sampleCount,
            peakRssMb: treeMetrics.peakRssMb,
            peakPrivateMb: treeMetrics.peakPrivateMb,
            handleDelta: treeMetrics.handleDelta,
            steadyHandleDelta: treeMetrics.steadyHandleDelta,
            maxChildCount: treeMetrics.maxChildCount,
          }
        : null,
      recovery: report.recovery,
      zeroInterference: report.zeroInterference,
    },
  };

  await writeReportFile(REPORT_PATH, finalPayload).catch(writeErr => {
    console.error(`Failed to write B3-B4 report to ${REPORT_PATH}: ${writeErr?.message || writeErr}`);
  });

  console.log(JSON.stringify(finalPayload));

  if (finalError) {
    throw finalError;
  }
}
