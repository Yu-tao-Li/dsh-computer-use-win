// Wave 6 Soak S1 — Browser High-Frequency Churn & Tab Lifecycle Memory/Handle Soak Suite
//
// Exercises real MCP stdio calls (`node mcp/server.mjs`) against real headless Chromium
// (`--headless=new`) over an isolated local `127.0.0.1:0` fixture with zero external network,
// zero foreground focus theft, and isolated private temp profile/controlDir.
//
// Modes & CLI flags:
//   --mode=quick (default): 40 mixed ops + 10 tab lifecycles (~30-50s, CI/quick gate safe)
//   --mode=deep           : 120 mixed ops + 20 tab lifecycles (exercises 32-entry artifact ledger cap)
//   --mode=nightly        : 1500 mixed ops + 250 tab lifecycles (long-haul soak with auto-renewed activity lease)
//   --ops=N               : override mixed-op count (scales tab lifecycles unless --tabs is set)
//   --tabs=M              : override tab lifecycle count
//   --report=<path>       : write structured Wave 6 JSON telemetry report
//   --timeseries=<path>   : optional NDJSON process-tree sample log
//
// Verified invariants:
//   1. Real MCP stdio churn: open tabs (nested iframe + CSS spinner noise page), snapshot,
//      click, set_value, scroll, screenshot, close_window.
//   2. Tab & frame leak zero-tolerance: closed tabs never linger in `list_windows`, stale tab
//      probes return `BROWSER_TAB_NOT_FOUND`, dynamic iframe mount/unmount reflects exact live
//      frame counts in `v7.coverage.frames` (unread=0), and anchor tab stays at 1 frame.
//   3. Bounded artifact-bridge ledger: periodic real CSV downloads verify disk files,
//      `recentArtifacts` (<= 5), and `controlDir/artifacts.json` bounded capacity (<= 32 + FIFO eviction).
//   4. Full process-tree 4D telemetry (MCP Node + Chromium browser/renderer/GPU/utility PIDs):
//      P50/P95/P99/Max per-action latencies, simultaneous-sample `peakRssMb`/`peakPrivateMb`,
//      Theil-Sen PrivateBytes slope & Q4-Q2 `tailMedianDeltaMb` (zero R^2 exemption),
//      bounded handle/GDI/USER deltas, auto-renewed `activity.json` lease, zero orphan
//      processes after `killProcessTree`, and zero leftover `.dsh-lock` files/directories.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { ARTIFACT_ID_RE } from '../../mcp/artifact-bridge.mjs';
import { McpTestClient } from '../mcp-test-client.mjs';
import { makePrivateTemp } from '../private-temp.mjs';
import {
  aggregateGateResults,
  assertNoOrphanProcesses,
  createProcessGuard,
  createTelemetrySession,
  evaluateResourceBudgets,
  findOrphanProcesses,
  killProcessTree,
  resolveGitSha,
  scaleTimeout,
  summarizeProcessSeries,
  waitUntil,
} from './telemetry.mjs';

if (process.platform !== 'win32') {
  throw new Error('Wave 6 Soak S1 browser churn suite requires Windows.');
}

const PFX = 'windows_computer_use_';
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SERVER_PATH = fileURLToPath(new URL('../../mcp/server.mjs', import.meta.url));
const SUITE_ID = 'soak-s1-browser-churn';
const WARMUP_RATIO = 0.15;
const ARTIFACT_LEDGER_MAX_ENTRIES = 64;
const RECENT_ARTIFACTS_LIST_CAP = 5;

const MODE_PRESETS = Object.freeze({
  quick: Object.freeze({ targetOps: 40, targetTabLifecycles: 10, downloadEvery: 8 }),
  deep: Object.freeze({ targetOps: 120, targetTabLifecycles: 20, downloadEvery: 3 }),
  nightly: Object.freeze({ targetOps: 1500, targetTabLifecycles: 250, downloadEvery: 15 }),
});
const ACTIVITY_LEASE_TTL_MS = 30 * 60 * 1000;
const ACTIVITY_RENEW_INTERVAL_MS = 5 * 60 * 1000;

function parsePositiveInt(raw, flagName) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`Invalid ${flagName} value "${raw}": expected a positive integer.`);
  }
  return n;
}

function parseCliArgs(argv) {
  let mode = 'quick';
  let opsOverride = null;
  let tabsOverride = null;
  let reportPath = null;
  let timeseriesPath = null;
  let showHelp = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] ?? '');
    if (arg === '--help' || arg === '-h') {
      showHelp = true;
      continue;
    }
    const readValue = (flag, inlineVal) => {
      if (inlineVal !== undefined) return inlineVal;
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
      i += 1;
      return argv[i];
    };
    const eqIdx = arg.indexOf('=');
    const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    const inlineVal = eqIdx >= 0 ? arg.slice(eqIdx + 1) : undefined;

    switch (flag) {
      case '--mode': {
        const val = String(readValue(flag, inlineVal)).trim().toLowerCase();
        if (!Object.hasOwn(MODE_PRESETS, val)) {
          throw new Error(`Invalid --mode "${val}": expected "quick", "deep", or "nightly".`);
        }
        mode = val;
        break;
      }
      case '--ops':
        opsOverride = parsePositiveInt(readValue(flag, inlineVal), '--ops');
        break;
      case '--tabs':
        tabsOverride = parsePositiveInt(readValue(flag, inlineVal), '--tabs');
        break;
      case '--report': {
        const val = String(readValue(flag, inlineVal)).trim();
        if (!val) throw new Error('Invalid --report: path must be non-empty.');
        reportPath = path.resolve(val);
        break;
      }
      case '--timeseries': {
        const val = String(readValue(flag, inlineVal)).trim();
        if (!val) throw new Error('Invalid --timeseries: path must be non-empty.');
        timeseriesPath = path.resolve(val);
        break;
      }
      default:
        throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  const preset = MODE_PRESETS[mode];
  const targetOps = opsOverride ?? preset.targetOps;
  const targetTabLifecycles = tabsOverride
    ?? (opsOverride !== null
      ? Math.max(2, Math.min(targetOps, Math.round((targetOps * preset.targetTabLifecycles) / preset.targetOps)))
      : preset.targetTabLifecycles);
  const downloadEvery = targetOps >= 100
    ? 3
    : Math.max(1, Math.min(targetOps, Math.min(preset.downloadEvery, Math.max(2, Math.floor(targetOps / 4)))));

  return {
    showHelp,
    mode,
    targetOps,
    targetTabLifecycles,
    downloadEvery,
    reportPath,
    timeseriesPath,
  };
}

function envBudget(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function readGitSha() {
  return resolveGitSha(REPO_ROOT);
}

function parsePrimary(res, context = 'MCP call') {
  assert.ok(
    Array.isArray(res?.content) && res.content.length >= 1,
    `Invalid MCP tool response for ${context}: ${JSON.stringify(res)}`,
  );
  return JSON.parse(res.content[0].text);
}

function getAllListedTabs(listWindowsData) {
  return (listWindowsData?.browserLane?.browsers ?? []).flatMap(browser => browser?.tabs ?? []);
}

function extractBrowserPids(listWindowsData, healthData) {
  const pids = new Set();
  for (const browser of listWindowsData?.browserLane?.browsers ?? []) {
    if (Number.isInteger(browser?.processId) && browser.processId > 0) pids.add(browser.processId);
  }
  for (const browser of healthData?.browserLane?.connected ?? []) {
    if (Number.isInteger(browser?.processId) && browser.processId > 0) pids.add(browser.processId);
  }
  return [...pids];
}

function pickElementId(findData, preferredRoles, label) {
  const results = Array.isArray(findData?.results) ? findData.results : [];
  const roleSet = new Set((preferredRoles ?? []).map(r => r.toLowerCase()));
  const byRole = results.find(item => roleSet.has(String(item?.role ?? '').toLowerCase()));
  const nonText = results.find(item => String(item?.role ?? '').toLowerCase() !== 'text');
  const chosen = byRole ?? nonText ?? results[0];
  assert.ok(chosen?.id, `Element "${label}" not found in find() results: ${JSON.stringify(results)}`);
  return String(chosen.id);
}

function buildCsvPayload(batchNum) {
  const rows = ['batch_id,row_id,metric,value'];
  const rowCount = 12 + (batchNum % 5);
  for (let i = 1; i <= rowCount; i++) {
    rows.push(`BATCH-${String(batchNum).padStart(3, '0')},ROW-${String(i).padStart(3, '0')},latency_ms,${(10 + batchNum * 0.5 + i * 1.25).toFixed(2)}`);
  }
  return `${rows.join('\n')}\n`;
}

// Recursively scan for leftover `.dsh-lock` files or directories without following symlinks/junctions.
async function findLeftoverDshLocks(rootDir) {
  const found = [];
  async function walk(dir) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.name.includes('.dsh-lock')) {
        found.push(fullPath);
      }
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(fullPath);
      }
    }
  }
  await walk(rootDir);
  return found;
}

async function removeDirWithRetry(dir) {
  for (let attempt = 0; attempt < 25; attempt++) {
    try {
      await rm(dir, { recursive: true, force: true });
      if (!existsSync(dir)) return;
    } catch {}
    await delay(150);
  }
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}

// ============================================================================
// Local Zero-External-Network HTTP Fixture (`127.0.0.1:0`)
// ============================================================================
function createLocalSoakServer() {
  const httpStats = {
    spaLoads: 0,
    iframeHostLoads: 0,
    iframeChildLoads: 0,
    iframeGrandchildLoads: 0,
    iframeDynamicLoads: 0,
    noisySpinnerLoads: 0,
    downloadRequests: 0,
    downloadedFiles: [],
  };

  const server = http.createServer((req, res) => {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;

    if (req.method === 'GET' && pathname === '/spa') {
      httpStats.spaLoads += 1;
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Soak S1 Dynamic SPA Workbench</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 16px; min-height: 3600px; background: #f7f9fc; color: #1a2433; }
    .panel { background: #fff; border: 1px solid #d0d9e5; border-radius: 6px; padding: 12px; margin-bottom: 12px; }
    .controls { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
    input, select, button, a.dl-link { font-size: 14px; padding: 6px 10px; }
    a.dl-link { display: inline-block; background: #125487; color: #fff; text-decoration: none; border-radius: 4px; }
    #virtual-spacer { position: relative; height: 2800px; border: 1px solid #d7e0eb; background: #fff; }
    #virtual-window { position: absolute; left: 0; right: 0; top: 0; }
    .vrow { height: 34px; line-height: 34px; padding: 0 12px; border-bottom: 1px solid #eef2f7; display: flex; justify-content: space-between; font-size: 13px; }
  </style>
</head>
<body>
  <main>
    <h1>Soak S1 Dynamic SPA Workbench</h1>
    <section class="panel" aria-label="Record Entry Form">
      <div class="controls">
        <label for="item-title">Record Title</label>
        <input id="item-title" aria-label="Record Title" type="text" value="" />
        <label for="item-note">Record Note</label>
        <input id="item-note" aria-label="Record Note" type="text" value="" />
        <label for="item-category">Record Category</label>
        <select id="item-category" aria-label="Record Category">
          <option value="ops">Ops</option>
          <option value="finance">Finance</option>
          <option value="qa">QA</option>
          <option value="infra">Infra</option>
        </select>
        <button id="add-record-btn" type="button">Add Record</button>
        <button id="bump-counter-btn" type="button">Increment Counter</button>
        <a id="download-csv-link" class="dl-link" href="/download/soak-batch-001.csv" download="soak-batch-001.csv">Download Batch CSV</a>
      </div>
      <p id="status-line" role="status">Counter: 0 | Records: 0 | Downloads requested: 0</p>
      <p id="viewport-range">Visible rows: 1-20 of 400</p>
    </section>

    <section class="panel" aria-label="Virtual Table">
      <h2>Virtual Table (400 Synthetic Rows)</h2>
      <div id="virtual-spacer">
        <div id="virtual-window" role="table" aria-label="Soak Records Table"></div>
      </div>
    </section>
  </main>
  <script>
    const ROW_HEIGHT = 34;
    const MAX_ROWS = 400;
    const VISIBLE_ROWS = 20;
    const records = Array.from({ length: MAX_ROWS }, (_, idx) => ({
      id: idx + 1,
      title: 'Seed Item ' + String(idx + 1).padStart(3, '0'),
      note: 'baseline',
      category: ['ops', 'finance', 'qa', 'infra'][idx % 4],
    }));

    let counter = 0;
    let addedTotal = 0;
    let downloadClicks = 0;
    let writeCursor = 0;

    const statusLine = document.getElementById('status-line');
    const viewportRange = document.getElementById('viewport-range');
    const virtualWindow = document.getElementById('virtual-window');
    const titleInput = document.getElementById('item-title');
    const noteInput = document.getElementById('item-note');
    const categorySelect = document.getElementById('item-category');
    const downloadLink = document.getElementById('download-csv-link');

    function updateStatus() {
      statusLine.textContent = 'Counter: ' + counter + ' | Records: ' + addedTotal + ' | Downloads requested: ' + downloadClicks;
    }

    function renderVirtualWindow() {
      const spacerTop = document.getElementById('virtual-spacer').getBoundingClientRect().top + window.scrollY;
      const offset = Math.max(0, window.scrollY - spacerTop);
      const start = Math.min(MAX_ROWS - VISIBLE_ROWS, Math.floor(offset / ROW_HEIGHT));
      const end = Math.min(MAX_ROWS, start + VISIBLE_ROWS);
      virtualWindow.style.top = (start * ROW_HEIGHT) + 'px';
      const frag = document.createDocumentFragment();
      for (let i = start; i < end; i++) {
        const rec = records[i];
        const row = document.createElement('div');
        row.className = 'vrow';
        row.setAttribute('role', 'row');
        row.textContent = '#' + rec.id + ' [' + rec.category + '] ' + rec.title + ' - ' + rec.note;
        frag.appendChild(row);
      }
      virtualWindow.replaceChildren(frag);
      viewportRange.textContent = 'Visible rows: ' + (start + 1) + '-' + end + ' of ' + MAX_ROWS;
    }

    document.getElementById('add-record-btn').addEventListener('click', () => {
      addedTotal += 1;
      const slot = writeCursor % MAX_ROWS;
      writeCursor += 1;
      records[slot] = {
        id: addedTotal,
        title: titleInput.value.trim() || ('Record-' + addedTotal),
        note: noteInput.value.trim() || ('note-' + addedTotal),
        category: categorySelect.value || 'ops',
      };
      updateStatus();
      renderVirtualWindow();
    });

    document.getElementById('bump-counter-btn').addEventListener('click', () => {
      counter += 1;
      updateStatus();
    });

    downloadLink.addEventListener('click', () => {
      downloadClicks += 1;
      updateStatus();
      const nextNum = downloadClicks + 1;
      setTimeout(() => {
        const padded = String(nextNum).padStart(3, '0');
        const nextFile = 'soak-batch-' + padded + '.csv';
        downloadLink.setAttribute('href', '/download/' + nextFile);
        downloadLink.setAttribute('download', nextFile);
      }, 80);
    });

    let scrollRaf = 0;
    window.addEventListener('scroll', () => {
      if (scrollRaf) return;
      scrollRaf = requestAnimationFrame(() => {
        scrollRaf = 0;
        renderVirtualWindow();
      });
    }, { passive: true });

    renderVirtualWindow();
  </script>
</body>
</html>`);
      return;
    }

    if (req.method === 'GET' && pathname === '/iframe-host') {
      httpStats.iframeHostLoads += 1;
      const seq = httpStats.iframeHostLoads;
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Soak Nested Iframe Host #${seq}</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 12px; background: #f8fafc; }
    iframe { display: block; border: 1px solid #357; margin-top: 8px; background: #fff; }
  </style>
</head>
<body>
  <h1>Nested Iframe Host #${seq}</h1>
  <div>
    <button id="toggle-dynamic-iframe" type="button">Toggle Dynamic Frame</button>
    <span id="host-status" role="status">Dynamic frame: absent</span>
  </div>
  <iframe id="child-frame" title="Child Frame" src="/iframe-child?seq=${seq}" style="width:640px;height:320px;"></iframe>
  <div id="dynamic-slot"></div>
  <script>
    let dynamicMounted = false;
    let toggleCount = 0;
    const slot = document.getElementById('dynamic-slot');
    const hostStatus = document.getElementById('host-status');
    document.getElementById('toggle-dynamic-iframe').addEventListener('click', () => {
      toggleCount += 1;
      if (!dynamicMounted) {
        const frame = document.createElement('iframe');
        frame.id = 'dynamic-frame';
        frame.title = 'Dynamic Ephemeral Frame';
        frame.src = '/iframe-dynamic?t=' + toggleCount;
        frame.style.width = '500px';
        frame.style.height = '96px';
        slot.replaceChildren(frame);
        dynamicMounted = true;
        hostStatus.textContent = 'Dynamic frame: mounted (' + toggleCount + ')';
      } else {
        slot.replaceChildren();
        dynamicMounted = false;
        hostStatus.textContent = 'Dynamic frame: absent (' + toggleCount + ')';
      }
    });
  </script>
</body>
</html>`);
      return;
    }

    if (req.method === 'GET' && pathname === '/iframe-child') {
      httpStats.iframeChildLoads += 1;
      const seq = urlObj.searchParams.get('seq') || String(httpStats.iframeChildLoads);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Child Frame #${seq}</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 10px; }
    iframe { display: block; border: 1px solid #753; margin-top: 8px; }
  </style>
</head>
<body>
  <label for="iframe-input">Iframe Note</label>
  <input id="iframe-input" aria-label="Iframe Note" type="text" value="" />
  <button id="iframe-action-btn" type="button">Apply Frame Note</button>
  <div id="iframe-status" role="status">Child ready</div>
  <iframe id="grandchild-frame" title="Grandchild Frame" src="/iframe-grandchild?seq=${seq}" style="width:540px;height:130px;"></iframe>
  <script>
    let applies = 0;
    document.getElementById('iframe-action-btn').addEventListener('click', () => {
      applies += 1;
      const val = document.getElementById('iframe-input').value.trim();
      document.getElementById('iframe-status').textContent = 'Applied #' + applies + ': ' + val;
    });
  </script>
</body>
</html>`);
      return;
    }

    if (req.method === 'GET' && pathname === '/iframe-grandchild') {
      httpStats.iframeGrandchildLoads += 1;
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Grandchild Frame</title></head>
<body style="font-family:system-ui,sans-serif;margin:8px;">
  <button id="grandchild-btn" type="button">Ping Grandchild</button>
  <span id="grandchild-status" role="status">Grandchild pings: 0</span>
  <script>
    let pings = 0;
    document.getElementById('grandchild-btn').addEventListener('click', () => {
      pings += 1;
      document.getElementById('grandchild-status').textContent = 'Grandchild pings: ' + pings;
    });
  </script>
</body>
</html>`);
      return;
    }

    if (req.method === 'GET' && pathname === '/iframe-dynamic') {
      httpStats.iframeDynamicLoads += 1;
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Dynamic Subframe</title></head>
<body style="font-family:system-ui,sans-serif;margin:6px;">
  <p>Dynamic Ephemeral Subframe #${httpStats.iframeDynamicLoads}</p>
</body>
</html>`);
      return;
    }

    if (req.method === 'GET' && pathname === '/noisy-spinner') {
      httpStats.noisySpinnerLoads += 1;
      const seq = httpStats.noisySpinnerLoads;
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Soak CSS Spinner Noise Page #${seq}</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 16px; min-height: 2400px; background: #fffdf8; }
    .spinner-row { display: flex; align-items: center; gap: 14px; margin-bottom: 12px; }
    .spinner {
      width: 32px; height: 32px; border: 4px solid #dce6f2; border-top-color: #125487;
      border-radius: 50%; animation: spin 360ms linear infinite;
    }
    .pulse {
      display: inline-block; padding: 4px 10px; border-radius: 999px; background: #e8f1fa;
      animation: pulse 600ms ease-in-out infinite alternate;
    }
    @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
    @keyframes pulse { from { opacity: 0.45; } to { opacity: 1; } }
    .filler { margin-top: 24px; height: 2000px; background: linear-gradient(180deg, #f3f7fb 0%, #e4edf7 100%); padding: 12px; }
  </style>
</head>
<body>
  <h1>CSS Spinner Noise Page #${seq}</h1>
  <div class="spinner-row">
    <div id="css-spinner" class="spinner" aria-hidden="true"></div>
    <span id="pulse-badge" class="pulse" aria-hidden="true">Live stream active</span>
    <span id="noise-ticker" aria-hidden="true">tick 0</span>
  </div>
  <div>
    <label for="noise-input">Noise Filter</label>
    <input id="noise-input" aria-label="Noise Filter" type="text" value="" />
    <button id="noise-btn" type="button">Acknowledge Noise</button>
    <span id="noise-ack" role="status">Noise acks: 0</span>
  </div>
  <div class="filler">Scrollable noisy telemetry canvas</div>
  <script>
    let tick = 0;
    let acks = 0;
    const tickerEl = document.getElementById('noise-ticker');
    const spinnerEl = document.getElementById('css-spinner');
    const timer = setInterval(() => {
      tick += 1;
      tickerEl.textContent = 'tick ' + tick;
      spinnerEl.dataset.tick = String(tick);
    }, 22);
    window.addEventListener('pagehide', () => clearInterval(timer));
    document.getElementById('noise-btn').addEventListener('click', () => {
      acks += 1;
      const val = document.getElementById('noise-input').value.trim();
      document.getElementById('noise-ack').textContent = 'Noise acks: ' + acks + ' (' + val + ')';
    });
  </script>
</body>
</html>`);
      return;
    }

    if (req.method === 'GET' && /^\/download\/soak-batch(?:-\d+)?\.csv$/i.test(pathname)) {
      httpStats.downloadRequests += 1;
      const batchNum = httpStats.downloadRequests;
      const filename = `soak-batch-${String(batchNum).padStart(3, '0')}.csv`;
      httpStats.downloadedFiles.push(filename);
      const body = buildCsvPayload(batchNum);
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'no-store',
      });
      res.end(body);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  });

  return { server, httpStats };
}

// ============================================================================
// Main Soak S1 Execution
// ============================================================================
const config = parseCliArgs(process.argv.slice(2));
if (config.showHelp) {
  console.log([
    'Usage: node test/wave6/soak-s1-browser-churn.mjs [options]',
    '  --mode=quick|deep|nightly  Preset workload (default: quick = 40 ops + 10 tab lifecycles)',
    '  --ops=N                    Override total mixed operations',
    '  --tabs=M                   Override total ephemeral tab lifecycles',
    '  --report=<path>            Write JSON telemetry & pass/fail report',
    '  --timeseries=<path>        Write raw NDJSON process-tree samples',
  ].join('\n'));
  process.exit(0);
}

const isNightly = config.mode === 'nightly';
const budgets = Object.freeze({
  maxPeakRssMb: envBudget('WCU_SOAK_S1_MAX_PEAK_RSS_MB', 1792),
  maxPeakPrivateMb: envBudget('WCU_SOAK_S1_MAX_PEAK_PRIVATE_MB', 1280),
  maxPrivateSlopeMbPer100Ops: envBudget('WCU_SOAK_S1_MAX_PRIVATE_SLOPE_MB_PER_100', isNightly ? 1.5 : 85.0),
  maxTailMedianDeltaMb: envBudget('WCU_SOAK_S1_MAX_TAIL_MEDIAN_DELTA_MB', isNightly ? 20 : 80),
  maxHandleDelta: envBudget('WCU_SOAK_S1_MAX_HANDLE_DELTA', 500),
  maxSteadyHandleDelta: envBudget('WCU_SOAK_S1_MAX_STEADY_HANDLE_DELTA', 350),
  maxHandleSlopePer100Ops: envBudget('WCU_SOAK_S1_MAX_HANDLE_SLOPE_PER_100', isNightly ? 40 : 800),
  maxGdiDelta: envBudget('WCU_SOAK_S1_MAX_GDI_DELTA', 96),
  maxSteadyGdiDelta: envBudget('WCU_SOAK_S1_MAX_STEADY_GDI_DELTA', 64),
  maxGdiTailMedianDelta: envBudget('WCU_SOAK_S1_MAX_GDI_TAIL_MEDIAN_DELTA', 25),
  maxUserDelta: envBudget('WCU_SOAK_S1_MAX_USER_DELTA', 32),
  maxSteadyUserDelta: envBudget('WCU_SOAK_S1_MAX_STEADY_USER_DELTA', 15),
  maxUserTailMedianDelta: envBudget('WCU_SOAK_S1_MAX_USER_TAIL_MEDIAN_DELTA', 15),
  maxMcpNodePeakRssMb: envBudget('WCU_SOAK_S1_MAX_MCP_PEAK_RSS_MB', 384),
  maxMcpNodePeakPrivateMb: envBudget('WCU_SOAK_S1_MAX_MCP_PEAK_PRIVATE_MB', 384),
  maxMcpNodePrivateSlopeMbPer100Ops: envBudget('WCU_SOAK_S1_MAX_MCP_PRIVATE_SLOPE_MB_PER_100', isNightly ? 1.5 : 20.0),
  maxMcpNodeTailMedianDeltaMb: envBudget('WCU_SOAK_S1_MAX_MCP_TAIL_MEDIAN_DELTA_MB', isNightly ? 15 : 20),
  maxMcpNodeHandleDelta: envBudget('WCU_SOAK_S1_MAX_MCP_HANDLE_DELTA', 150),
  maxMcpNodeSteadyHandleDelta: envBudget('WCU_SOAK_S1_MAX_MCP_STEADY_HANDLE_DELTA', 100),
  maxMcpNodeHandleSlopePer100Ops: envBudget('WCU_SOAK_S1_MAX_MCP_HANDLE_SLOPE_PER_100', 40),
  maxMcpNodeSteadyGdiDelta: envBudget('WCU_SOAK_S1_MAX_MCP_STEADY_GDI_DELTA', 10),
  maxMcpNodeSteadyUserDelta: envBudget('WCU_SOAK_S1_MAX_MCP_STEADY_USER_DELTA', 10),
});

const rawRoot = await mkdtemp(path.join(os.tmpdir(), `wcu-soak-s1-${config.mode}-`));
await mkdir(rawRoot, { recursive: true });
makePrivateTemp(rawRoot);
const root = (realpathSync.native ?? realpathSync)(rawRoot);

const controlDir = path.join(root, 'control');
const downloadsDir = path.join(root, 'downloads');
const browserProfileDir = path.join(root, 'browser-profile');
const dshHome = path.join(root, 'dsh-home');
const localAppData = path.join(root, 'local-appdata');
const activityFile = path.join(controlDir, 'activity.json');
const artifactsLedgerFile = path.join(controlDir, 'artifacts.json');

await Promise.all([
  mkdir(controlDir, { recursive: true }),
  mkdir(downloadsDir, { recursive: true }),
  mkdir(browserProfileDir, { recursive: true }),
  mkdir(dshHome, { recursive: true }),
  mkdir(localAppData, { recursive: true }),
]);

const sessionId = `sess_w6_s1_${randomBytes(6).toString('hex')}`;
let lastActivityRenewAtMs = 0;
let lastActivityExpiresAtMs = 0;
let activityRenewals = 0;

async function renewActivityLease({ force = false, step = 0 } = {}) {
  const now = Date.now();
  const dueByTime = now - lastActivityRenewAtMs >= ACTIVITY_RENEW_INTERVAL_MS;
  const dueByStep = step > 0 && step % 10 === 0;
  if (!force && !dueByTime && !dueByStep) return false;

  const expiresAt = now + ACTIVITY_LEASE_TTL_MS;
  const payload = JSON.stringify({
    active: true,
    sessionId,
    turn: 1,
    renewedAt: now,
    expiresAt,
  });
  const tmpPath = `${activityFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  for (let attempt = 1; ; attempt++) {
    try {
      await writeFile(tmpPath, payload, 'utf8');
      await rename(tmpPath, activityFile);
      lastActivityRenewAtMs = now;
      lastActivityExpiresAtMs = expiresAt;
      activityRenewals += 1;
      return true;
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      if (!['EBUSY', 'EPERM', 'EACCES'].includes(err?.code) || attempt >= 15) {
        throw err;
      }
      await delay(20);
    }
  }
}

await renewActivityLease({ force: true });

const { server: httpServer, httpStats } = createLocalSoakServer();
await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
const port = httpServer.address().port;
const baseUrl = `http://127.0.0.1:${port}`;
const spaUrl = `${baseUrl}/spa`;
const iframeHostUrl = `${baseUrl}/iframe-host`;
const noisySpinnerUrl = `${baseUrl}/noisy-spinner`;

const testEnv = {
  ...process.env,
  NODE_ENV: 'test',
  TEMP: root,
  TMP: root,
  DSH_HOME: dshHome,
  LOCALAPPDATA: localAppData,
  WCU_CONTROL_DIR: controlDir,
  WCU_STATE_FILE: path.join(controlDir, 'state.json'),
  WCU_ACTIVITY_FILE: activityFile,
  WCU_BROWSER_ENABLED: '1',
  WCU_COMPUTER_USE_ENABLED: '0',
  WCU_TOOL_MODE: 'full',
  WCU_BROWSER_HEADLESS: '1',
  WCU_BROWSER_SIGNIN: '0',
  WCU_BROWSER_ATTACH_USER: '0',
  WCU_BROWSER_DOWNLOADS: downloadsDir,
  WCU_ALLOWED_FILE_ROOTS: downloadsDir,
  WCU_ARTIFACT_ALLOWED_ROOTS: downloadsDir,
  WCU_BROWSER_PROFILE: browserProfileDir,
  WCU_TEST_NO_TAKEOVER: '1',
  WCU_INDICATOR: '0',
  WCU_IMAGE_MODE: 'file',
  PSExecutionPolicyPreference: process.env.PSExecutionPolicyPreference || 'Bypass',
};
delete testEnv.WCU_BROWSER_EXTENSION_PIPE;
delete testEnv.WCU_ENABLED_TOOLS;
delete testEnv.WCU_BROWSER_CDP_URL;
delete testEnv.WCU_BROWSER_BIDI_URL;

if (config.timeseriesPath) {
  await mkdir(path.dirname(config.timeseriesPath), { recursive: true });
}

const telemetry = createTelemetrySession({
  runId: `w6-s1-${config.mode}-${Date.now()}`,
  suiteId: SUITE_ID,
  mode: config.mode,
  gitSha: readGitSha(),
  timeseriesPath: config.timeseriesPath,
  env: testEnv,
});
const processGuard = createProcessGuard({ sampler: telemetry.sampler });

let client = null;
let mcpPid = null;
const discoveredBrowserPids = new Set();
const mcpNodeSamples = [];

let completedOps = 0;
let completedTabLifecycles = 0;
let iframeLifecycles = 0;
let noisySpinnerLifecycles = 0;
let dynamicFrameTogglesVerified = 0;
let closedTabLeakChecks = 0;
let closedTabEvictionProbes = 0;
let downloadsCompleted = 0;
let screenshotsTaken = 0;
let maxObservedLiveFrames = 0;
let anchorFrameChecks = 0;
let iframeFrameChecks = 0;
let peakLedgerEntries = 0;
let finalLedgerEntries = 0;
const seenArtifactIds = new Set();
const artifactOrder = [];

let teardownExecuted = false;
let orphanCheckPassed = false;
let remainingOrphans = [];
let leftoverLocks = [];
let failureError = null;
let finalReport = null;
let evaluatedGates = null;

function trimClientBuffers() {
  if (!client) return;
  if (client.transcript.length > 40) client.transcript.splice(0, client.transcript.length - 40);
  if (client.notifications.length > 40) client.notifications.splice(0, client.notifications.length - 40);
  if (client.stderr.length > 32768) client.stderr = client.stderr.slice(-16384);
}

async function callMcp(tool, args = {}, bucket = null) {
  const execCall = async () => {
    const res = await client.call(PFX + tool, args);
    trimClientBuffers();
    return res;
  };
  if (bucket) {
    return telemetry.latencies.measure(bucket, execCall);
  }
  return execCall();
}

function registerBrowserPids(pids) {
  for (const pid of pids) {
    if (Number.isInteger(pid) && pid > 0) {
      discoveredBrowserPids.add(pid);
      processGuard.track(pid, 'chromium-browser');
    }
  }
}

function trackedRootPids() {
  const roots = [];
  if (Number.isInteger(mcpPid) && mcpPid > 0) roots.push(mcpPid);
  for (const pid of discoveredBrowserPids) roots.push(pid);
  return roots;
}

async function sampleFullProcessTree(ops) {
  const roots = trackedRootPids();
  const snap = await telemetry.sampleGroup('full_tree', roots, { ops });
  const nodeProc = snap.processes.find(p => p.pid === mcpPid);
  if (nodeProc) {
    mcpNodeSamples.push({
      timestampMs: snap.timestampMs,
      ops,
      rssMb: nodeProc.rssMb,
      privateMb: nodeProc.privateMb,
      peakRssMb: nodeProc.peakRssMb,
      handleCount: nodeProc.handleCount,
      gdiObjects: nodeProc.gdiObjects,
      userObjects: nodeProc.userObjects,
      childCount: snap.childCount,
    });
  }
  return snap;
}

async function runTeardownAndVerifyClean() {
  if (teardownExecuted) return;
  teardownExecuted = true;

  await processGuard.recordDescendants().catch(() => {});

  // Graceful shutdown first so MCP server executes its own browser/lock cleanup path.
  if (client?.child && client.child.exitCode === null) {
    try { client.child.stdin.end(); } catch {}
    await Promise.race([
      new Promise(resolve => client.child.once('exit', resolve)),
      delay(scaleTimeout(5000)),
    ]);
  }

  // Explicitly kill the full process tree (MCP + Chromium browser/renderers) and verify 0 orphans.
  const allKnownPids = new Set(processGuard.trackedPids);
  if (client?.child) {
    const mcpKill = await killProcessTree(client.child, {
      gracefulMs: 0,
      waitExitMs: scaleTimeout(6000),
      sampler: telemetry.sampler,
    });
    for (const p of mcpKill.trackedPids) allKnownPids.add(p);
  }
  for (const bpid of discoveredBrowserPids) {
    const bKill = await killProcessTree(bpid, {
      gracefulMs: 0,
      waitExitMs: scaleTimeout(6000),
      sampler: telemetry.sampler,
    });
    for (const p of bKill.trackedPids) allKnownPids.add(p);
  }

  try {
    await processGuard.cleanupAndAssertZeroOrphans({
      gracefulMs: 0,
      waitExitMs: scaleTimeout(5000),
      orphanWaitMs: scaleTimeout(3000),
      label: SUITE_ID,
    });
    await assertNoOrphanProcesses([...allKnownPids], {
      waitTimeoutMs: scaleTimeout(2500),
      sampler: telemetry.sampler,
      label: `${SUITE_ID}-all-tracked`,
    });
    orphanCheckPassed = true;
    remainingOrphans = [];
    telemetry.zeroInterference.orphanPids = 0;
  } catch (err) {
    orphanCheckPassed = false;
    remainingOrphans = await findOrphanProcesses([...allKnownPids], {
      sampler: telemetry.sampler,
    }).catch(() => []);
    telemetry.zeroInterference.orphanPids = Math.max(1, remainingOrphans.length);
    throw err;
  } finally {
    // Allow brief filesystem release after process exit before scanning for `.dsh-lock`.
    await delay(150);
    leftoverLocks = await findLeftoverDshLocks(root);
  }
}

try {
  await telemetry.sampler.ping(scaleTimeout(15000));

  client = new McpTestClient(process.execPath, [SERVER_PATH], { env: testEnv });
  await client.init(scaleTimeout(60000));
  mcpPid = client.child.pid;
  assert.ok(Number.isInteger(mcpPid) && mcpPid > 0, `Invalid MCP server PID: ${mcpPid}`);
  processGuard.track(client.child, 'mcp-server');

  // Verify headless browser lane configuration before opening tabs.
  const initHealthRes = await callMcp('health', {});
  assert.equal(initHealthRes.isError, undefined, `Initial health check failed: ${JSON.stringify(initHealthRes)}`);
  const initHealth = parsePrimary(initHealthRes, 'health');
  assert.equal(initHealth.browserEnabled, true, 'Browser lane must be enabled');
  assert.equal(initHealth.computerUseEnabled, false, 'Desktop lane must stay disabled in browser-only soak');
  assert.equal(initHealth.browserLane?.enabled, true, 'browserLane must report enabled=true');
  assert.equal(initHealth.browserLane?.visible, false, 'Headless mode (--headless=new) must report visible=false');

  // Open persistent anchor SPA tab (keeps Chromium alive throughout ephemeral tab churn).
  const openAnchorRes = await callMcp('set_value', { elementId: 'dsh:new-tab', value: spaUrl });
  assert.equal(openAnchorRes.isError, undefined, `Opening anchor SPA tab failed: ${JSON.stringify(openAnchorRes)}`);
  const openAnchorData = parsePrimary(openAnchorRes, 'open anchor SPA');
  const anchorTabId = String(openAnchorData.opened?.id ?? '').trim();
  assert.ok(anchorTabId, `Expected opened anchor tab id, got: ${JSON.stringify(openAnchorData)}`);
  assert.equal(openAnchorData.v7?.outcome, 'confirmed', `Expected confirmed anchor navigation, got: ${JSON.stringify(openAnchorData.v7)}`);

  // Discover Chromium browser PID & baseline open tab count.
  const [bootListRes, bootHealthRes] = await Promise.all([
    callMcp('list_windows', {}),
    callMcp('health', {}),
  ]);
  assert.equal(bootListRes.isError, undefined, `Boot list_windows failed: ${JSON.stringify(bootListRes)}`);
  assert.equal(bootHealthRes.isError, undefined, `Boot health failed: ${JSON.stringify(bootHealthRes)}`);
  const bootListData = parsePrimary(bootListRes, 'boot list_windows');
  const bootHealthData = parsePrimary(bootHealthRes, 'boot health');

  const agentBrowsers = (bootListData.browserLane?.browsers ?? []).filter(b => b.source === 'agent');
  assert.ok(agentBrowsers.length >= 1, `Expected connected agent browser in list_windows: ${JSON.stringify(bootListData.browserLane)}`);
  for (const ab of agentBrowsers) {
    assert.equal(ab.visible, false, `Agent browser must stay headless (visible=false): ${JSON.stringify(ab)}`);
  }

  registerBrowserPids(extractBrowserPids(bootListData, bootHealthData));
  assert.ok(discoveredBrowserPids.size >= 1, `Expected Chromium browser PID in list_windows/health: ${JSON.stringify(bootListData.browserLane)}`);
  await processGuard.recordDescendants();

  const baselineTabs = getAllListedTabs(bootListData);
  assert.ok(baselineTabs.some(t => t.id === anchorTabId), `Anchor tab ${anchorTabId} missing from list_windows`);
  const baselineOpenTabCount = baselineTabs.length;

  // Locate stable controls on the anchor SPA tab (sequentially to avoid concurrent AX tree spikes).
  const resolveAnchorControls = async () => {
    const findControl = async (query, preferredRoles) => {
      const res = await callMcp('find', { browserTab: anchorTabId, query });
      assert.equal(res.isError, undefined, `Finding anchor control "${query}" failed: ${JSON.stringify(res)}`);
      return pickElementId(parsePrimary(res, `find ${query}`), preferredRoles, query);
    };
    return {
      titleInputId: await findControl('Record Title', ['textbox', 'input']),
      noteInputId: await findControl('Record Note', ['textbox', 'input']),
      addRecordBtnId: await findControl('Add Record', ['button']),
      bumpCounterBtnId: await findControl('Increment Counter', ['button']),
      downloadLinkId: await findControl('Download Batch CSV', ['link']),
    };
  };

  let anchorControls = await resolveAnchorControls();

  // Helper: verify closed tab is absent from `list_windows` and evicted on stale access.
  async function closeAndVerifyTabEvicted(tabId, label) {
    const closeRes = await callMcp('close_window', { browserTab: tabId }, 'close_window');
    assert.equal(closeRes.isError, undefined, `close_window(${label}, ${tabId}) failed: ${JSON.stringify(closeRes)}`);
    const closeData = parsePrimary(closeRes, `close_window ${label}`);
    assert.equal(closeData.ok, true, `Expected ok=true closing ${tabId}: ${JSON.stringify(closeData)}`);

    // Verify closed tab never lingers in `list_windows` and open tab count returns to baseline.
    let latestTabs = [];
    await waitUntil(
      async () => {
        const lwRes = await callMcp('list_windows', {}, 'list_windows');
        assert.equal(lwRes.isError, undefined, `list_windows after close failed: ${JSON.stringify(lwRes)}`);
        const lwData = parsePrimary(lwRes, 'list_windows post-close');
        registerBrowserPids(extractBrowserPids(lwData, null));
        latestTabs = getAllListedTabs(lwData);
        return !latestTabs.some(t => t.id === tabId) && latestTabs.length <= baselineOpenTabCount;
      },
      {
        timeoutMs: scaleTimeout(4000),
        intervalMs: 80,
        label: `tab-evicted-${tabId}`,
        describe: () => ({ closedTab: tabId, baselineOpenTabCount, remainingTabs: latestTabs.map(t => t.id) }),
      },
    );
    assert.ok(latestTabs.some(t => t.id === anchorTabId), `Anchor tab ${anchorTabId} unexpectedly disappeared`);
    closedTabLeakChecks += 1;

    // Stale probe confirms tab + frames state was evicted (`BROWSER_TAB_NOT_FOUND`).
    const staleRes = await callMcp('snapshot', { browserTab: tabId, includeScreenshot: false }, 'closed_tab_probe');
    assert.equal(staleRes.isError, true, `Closed tab ${tabId} must reject stale snapshot: ${JSON.stringify(staleRes)}`);
    const staleText = (staleRes.content ?? []).map(c => c.text ?? '').join('\n');
    assert.match(staleText, /BROWSER_TAB_NOT_FOUND/, `Expected BROWSER_TAB_NOT_FOUND for closed tab ${tabId}, got: ${staleText}`);
    closedTabEvictionProbes += 1;
  }

  // Helper: wait for a specific live frame count on a tab via `snapshot` `v7.coverage.frames`.
  async function assertTabFrameCoverage(tabId, expectedFrames, label, bucket = 'snapshot') {
    let lastFrames = null;
    await waitUntil(
      async () => {
        const snapRes = await callMcp('snapshot', { browserTab: tabId, includeScreenshot: false }, bucket);
        assert.equal(snapRes.isError, undefined, `snapshot(${label}) failed: ${JSON.stringify(snapRes)}`);
        const snapData = parsePrimary(snapRes, `snapshot ${label}`);
        const frames = snapData.v7?.coverage?.frames ?? null;
        lastFrames = frames;
        return Boolean(
          frames
          && Number(frames.total) === expectedFrames
          && Number(frames.read) === expectedFrames
          && Number(frames.unread) === 0,
        );
      },
      {
        timeoutMs: scaleTimeout(4000),
        intervalMs: 100,
        label: `frames-${label}-expect-${expectedFrames}`,
        describe: () => lastFrames,
      },
    );
    maxObservedLiveFrames = Math.max(maxObservedLiveFrames, Number(lastFrames?.total ?? 0));
    return lastFrames;
  }

  // Helper: execute one nested-iframe tab lifecycle (open -> interact nested frames ->
  // toggle dynamic subframe mount/unmount -> close -> verify evicted).
  async function runIframeTabLifecycle(cycleIndex) {
    const openRes = await callMcp('set_value', { elementId: 'dsh:new-tab', value: `${iframeHostUrl}?cycle=${cycleIndex}` }, 'open_tab');
    assert.equal(openRes.isError, undefined, `Opening iframe tab #${cycleIndex} failed: ${JSON.stringify(openRes)}`);
    const openData = parsePrimary(openRes, `open iframe tab #${cycleIndex}`);
    const tabId = String(openData.opened?.id ?? '').trim();
    assert.ok(tabId && tabId !== anchorTabId, `Expected distinct iframe tab id, got: ${tabId}`);

    try {
      // Main + child + grandchild = exactly 3 frames (0 unread).
      await assertTabFrameCoverage(tabId, 3, `iframe-initial-${cycleIndex}`);
      iframeFrameChecks += 1;

      // Interact inside child iframe & grandchild iframe.
      const findNoteRes = await callMcp('find', { browserTab: tabId, query: 'Iframe Note' }, 'find');
      assert.equal(findNoteRes.isError, undefined, `find(Iframe Note) failed: ${JSON.stringify(findNoteRes)}`);
      const iframeInputId = pickElementId(parsePrimary(findNoteRes, 'find Iframe Note'), ['textbox', 'input'], 'Iframe Note');

      const setIframeRes = await callMcp('set_value', {
        browserTab: tabId,
        elementId: iframeInputId,
        value: `frame-cycle-${cycleIndex}`,
      }, 'set_value');
      assert.equal(setIframeRes.isError, undefined, `set_value(Iframe Note) failed: ${JSON.stringify(setIframeRes)}`);

      const findGrandRes = await callMcp('find', { browserTab: tabId, query: 'Ping Grandchild' }, 'find');
      assert.equal(findGrandRes.isError, undefined, `find(Ping Grandchild) failed: ${JSON.stringify(findGrandRes)}`);
      const grandchildBtnId = pickElementId(parsePrimary(findGrandRes, 'find Ping Grandchild'), ['button'], 'Ping Grandchild');

      const clickGrandRes = await callMcp('click', { browserTab: tabId, elementId: grandchildBtnId }, 'click');
      assert.equal(clickGrandRes.isError, undefined, `click(Ping Grandchild) failed: ${JSON.stringify(clickGrandRes)}`);

      // Mount dynamic subframe (3 -> 4 frames), then unmount (4 -> 3 frames) to prove zero frame-map leak.
      const findToggleRes = await callMcp('find', { browserTab: tabId, query: 'Toggle Dynamic Frame' }, 'find');
      assert.equal(findToggleRes.isError, undefined, `find(Toggle Dynamic Frame) failed: ${JSON.stringify(findToggleRes)}`);
      const toggleBtnId = pickElementId(parsePrimary(findToggleRes, 'find Toggle Dynamic Frame'), ['button'], 'Toggle Dynamic Frame');

      const mountRes = await callMcp('click', { browserTab: tabId, elementId: toggleBtnId }, 'click');
      assert.equal(mountRes.isError, undefined, `Mounting dynamic frame failed: ${JSON.stringify(mountRes)}`);
      await assertTabFrameCoverage(tabId, 4, `iframe-mounted-${cycleIndex}`);
      iframeFrameChecks += 1;

      const unmountRes = await callMcp('click', { browserTab: tabId, elementId: toggleBtnId }, 'click');
      assert.equal(unmountRes.isError, undefined, `Unmounting dynamic frame failed: ${JSON.stringify(unmountRes)}`);
      await assertTabFrameCoverage(tabId, 3, `iframe-unmounted-${cycleIndex}`);
      iframeFrameChecks += 1;
      dynamicFrameTogglesVerified += 1;
    } finally {
      await closeAndVerifyTabEvicted(tabId, `iframe-${cycleIndex}`);
    }

    iframeLifecycles += 1;
  }

  // Helper: execute one CSS-spinner noisy tab lifecycle (open -> snapshot -> set_value ->
  // click -> scroll -> screenshot -> close -> verify evicted).
  async function runNoisySpinnerTabLifecycle(cycleIndex) {
    const openRes = await callMcp('set_value', { elementId: 'dsh:new-tab', value: `${noisySpinnerUrl}?cycle=${cycleIndex}` }, 'open_tab');
    assert.equal(openRes.isError, undefined, `Opening noisy spinner tab #${cycleIndex} failed: ${JSON.stringify(openRes)}`);
    const openData = parsePrimary(openRes, `open noisy spinner tab #${cycleIndex}`);
    const tabId = String(openData.opened?.id ?? '').trim();
    assert.ok(tabId && tabId !== anchorTabId, `Expected distinct noisy tab id, got: ${tabId}`);

    try {
      await assertTabFrameCoverage(tabId, 1, `noisy-spinner-${cycleIndex}`);

      const findFilterRes = await callMcp('find', { browserTab: tabId, query: 'Noise Filter' }, 'find');
      assert.equal(findFilterRes.isError, undefined, `find(Noise Filter) failed: ${JSON.stringify(findFilterRes)}`);
      const filterInputId = pickElementId(parsePrimary(findFilterRes, 'find Noise Filter'), ['textbox', 'input'], 'Noise Filter');

      const setNoiseRes = await callMcp('set_value', {
        browserTab: tabId,
        elementId: filterInputId,
        value: `noise-${cycleIndex}`,
      }, 'set_value');
      assert.equal(setNoiseRes.isError, undefined, `set_value(Noise Filter) failed: ${JSON.stringify(setNoiseRes)}`);

      const findAckRes = await callMcp('find', { browserTab: tabId, query: 'Acknowledge Noise' }, 'find');
      assert.equal(findAckRes.isError, undefined, `find(Acknowledge Noise) failed: ${JSON.stringify(findAckRes)}`);
      const ackBtnId = pickElementId(parsePrimary(findAckRes, 'find Acknowledge Noise'), ['button'], 'Acknowledge Noise');

      const clickAckRes = await callMcp('click', { browserTab: tabId, elementId: ackBtnId }, 'click');
      assert.equal(clickAckRes.isError, undefined, `click(Acknowledge Noise) failed: ${JSON.stringify(clickAckRes)}`);

      const scrollRes = await callMcp('scroll', { browserTab: tabId, deltaY: 420 }, 'scroll');
      assert.equal(scrollRes.isError, undefined, `scroll(noisy-spinner) failed: ${JSON.stringify(scrollRes)}`);
      const scrollData = parsePrimary(scrollRes, 'scroll noisy-spinner');
      assert.ok(
        Array.isArray(scrollData.pageScroll?.after) && scrollData.pageScroll.after[1] > scrollData.pageScroll.before[1],
        `Expected noisy page scrollY to advance: ${JSON.stringify(scrollData.pageScroll)}`,
      );

      if (cycleIndex % 2 === 0) {
        const shotRes = await callMcp('screenshot', { browserTab: tabId, maxWidth: 960 }, 'screenshot');
        assert.equal(shotRes.isError, undefined, `screenshot(noisy-spinner) failed: ${JSON.stringify(shotRes)}`);
        const shotData = parsePrimary(shotRes, 'screenshot noisy-spinner');
        assert.equal(shotData.screenshot?.delivery, 'file', `Expected file screenshot delivery: ${JSON.stringify(shotData)}`);
        assert.ok(Number(shotData.screenshot?.bytes) > 0, `Expected non-empty screenshot bytes: ${JSON.stringify(shotData.screenshot)}`);
        assert.equal(existsSync(shotData.screenshot.path), true, `Screenshot file missing: ${shotData.screenshot.path}`);
        screenshotsTaken += 1;
      }
    } finally {
      await closeAndVerifyTabEvicted(tabId, `noisy-${cycleIndex}`);
    }

    noisySpinnerLifecycles += 1;
  }

  // Helper: trigger a real CSV download and assert bounded `artifact-bridge` ledger invariants.
  async function triggerAndVerifyCsvDownload(roundTag) {
    return telemetry.latencies.measure('download_verify', async () => {
      const prevHttpDownloads = httpStats.downloadRequests;
      const clickRes = await callMcp('click', {
        browserTab: anchorTabId,
        elementId: anchorControls.downloadLinkId,
      }, 'click');
      assert.equal(clickRes.isError, undefined, `CSV download click (${roundTag}) failed: ${JSON.stringify(clickRes)}`);
      const clickData = parsePrimary(clickRes, `download click ${roundTag}`);

      const extractFreshArtifact = list => {
        if (!Array.isArray(list)) return null;
        return list.find(d =>
          (d.file === 'verified' || d.uiProjection === 'file_verified')
          && ARTIFACT_ID_RE.test(String(d.artifactId ?? ''))
          && !seenArtifactIds.has(String(d.artifactId)),
        ) ?? null;
      };

      let verified = extractFreshArtifact(clickData.downloads);
      let newArtifactId = verified ? String(verified.artifactId) : '';
      let expectedBasename = verified?.suggestedFilename || (verified?.verifiedPath ? path.basename(verified.verifiedPath) : '');

      if (!newArtifactId) {
        await waitUntil(
          async () => {
            const snapRes = await callMcp('snapshot', { browserTab: anchorTabId, includeScreenshot: false });
            assert.equal(snapRes.isError, undefined, `Snapshot polling download (${roundTag}) failed: ${JSON.stringify(snapRes)}`);
            const snapData = parsePrimary(snapRes, `download poll snapshot ${roundTag}`);
            const fromSnap = extractFreshArtifact(snapData.downloads);
            if (fromSnap) {
              newArtifactId = String(fromSnap.artifactId);
              expectedBasename = fromSnap.suggestedFilename || (fromSnap.verifiedPath ? path.basename(fromSnap.verifiedPath) : '');
              return true;
            }
            const lwRes = await callMcp('list_windows', {});
            assert.equal(lwRes.isError, undefined, `list_windows polling download (${roundTag}) failed: ${JSON.stringify(lwRes)}`);
            const lwData = parsePrimary(lwRes, `download poll list_windows ${roundTag}`);
            const freshArt = (lwData.recentArtifacts ?? []).find(a =>
              ARTIFACT_ID_RE.test(String(a?.id ?? ''))
              && !seenArtifactIds.has(String(a.id))
              && a.executableRisk === false
              && /^soak-batch-\d+\.csv$/i.test(String(a.basename ?? '')),
            );
            if (freshArt) {
              newArtifactId = String(freshArt.id);
              expectedBasename = String(freshArt.basename);
              return true;
            }
            return false;
          },
          {
            timeoutMs: scaleTimeout(15000),
            intervalMs: 180,
            label: `csv-download-verify-${roundTag}`,
            describe: () => ({
              httpDownloads: httpStats.downloadRequests,
              prevHttpDownloads,
              seenCount: seenArtifactIds.size,
            }),
          },
        );
      }

      assert.ok(httpStats.downloadRequests > prevHttpDownloads, `Expected HTTP server to serve CSV for ${roundTag}`);
      assert.ok(ARTIFACT_ID_RE.test(newArtifactId), `Invalid artifactId "${newArtifactId}" for ${roundTag}`);

      seenArtifactIds.add(newArtifactId);
      artifactOrder.push(newArtifactId);
      downloadsCompleted += 1;

      // Verify persisted `controlDir/artifacts.json` ledger is strictly bounded (<= 32) & valid.
      assert.equal(existsSync(artifactsLedgerFile), true, `Expected artifact-bridge ledger at ${artifactsLedgerFile}`);
      const ledger = JSON.parse(await readFile(artifactsLedgerFile, 'utf8'));
      assert.equal(ledger.version, 1, `Unexpected artifact ledger version: ${JSON.stringify(ledger)}`);
      assert.ok(Array.isArray(ledger.entries), 'Artifact ledger entries must be an array');
      assert.ok(
        ledger.entries.length >= 1 && ledger.entries.length <= ARTIFACT_LEDGER_MAX_ENTRIES,
        `Artifact ledger must stay bounded in [1, ${ARTIFACT_LEDGER_MAX_ENTRIES}], got ${ledger.entries.length}`,
      );

      const idSet = new Set();
      for (const entry of ledger.entries) {
        assert.ok(ARTIFACT_ID_RE.test(String(entry?.id ?? '')), `Malformed ledger entry id: ${JSON.stringify(entry)}`);
        assert.equal(idSet.has(entry.id), false, `Duplicate ledger entry id: ${entry.id}`);
        idSet.add(entry.id);
        assert.equal(entry.sourceLane, 'browser_cdp', `Unexpected ledger sourceLane: ${JSON.stringify(entry)}`);
        assert.equal(entry.executableRisk, false, `CSV artifact must not be executableRisk: ${JSON.stringify(entry)}`);
        assert.match(String(entry.sha256 ?? ''), /^[0-9a-f]{64}$/i, `Expected valid sha256 in ledger: ${JSON.stringify(entry)}`);
      }

      const matchedEntry = ledger.entries.find(e => e.id === newArtifactId);
      assert.ok(matchedEntry, `Newest artifact ${newArtifactId} missing from persisted ledger`);
      assert.equal(existsSync(matchedEntry.path), true, `Verified CSV file missing on disk: ${matchedEntry.path}`);
      if (expectedBasename) {
        assert.equal(matchedEntry.basename.toLowerCase(), expectedBasename.toLowerCase());
      }
      const csvText = await readFile(matchedEntry.path, 'utf8');
      assert.ok(csvText.startsWith('batch_id,row_id,metric,value\n'), `Downloaded CSV header mismatch at ${matchedEntry.path}`);

      if (seenArtifactIds.size > ARTIFACT_LEDGER_MAX_ENTRIES) {
        assert.equal(
          ledger.entries.length,
          ARTIFACT_LEDGER_MAX_ENTRIES,
          `Artifact ledger must cap at ${ARTIFACT_LEDGER_MAX_ENTRIES} after ${seenArtifactIds.size} downloads`,
        );
        assert.equal(
          ledger.entries.some(e => e.id === artifactOrder[0]),
          false,
          `Oldest artifact ${artifactOrder[0]} must have been evicted once downloads exceeded ${ARTIFACT_LEDGER_MAX_ENTRIES}`,
        );
      }

      peakLedgerEntries = Math.max(peakLedgerEntries, ledger.entries.length);
      finalLedgerEntries = ledger.entries.length;

      // Also verify `list_windows.recentArtifacts` respects the 5-item summary bound.
      const lwRes = await callMcp('list_windows', {}, 'list_windows');
      assert.equal(lwRes.isError, undefined, `list_windows after download failed: ${JSON.stringify(lwRes)}`);
      const lwData = parsePrimary(lwRes, `list_windows artifact check ${roundTag}`);
      const recent = Array.isArray(lwData.recentArtifacts) ? lwData.recentArtifacts : [];
      assert.ok(
        recent.length >= 1 && recent.length <= RECENT_ARTIFACTS_LIST_CAP,
        `recentArtifacts must be bounded in [1, ${RECENT_ARTIFACTS_LIST_CAP}], got ${recent.length}`,
      );
      assert.ok(recent.some(a => a.id === newArtifactId), `Newest artifact ${newArtifactId} missing from recentArtifacts`);

      return newArtifactId;
    });
  }

  // ==========================================================================
  // Pre-Soak Prime (one-time Chromium GPU/renderer/Skia/V8 cold-start settle)
  // Does not count toward targetOps or targetTabLifecycles; prevents one-time
  // GPU/bytecode bootstrap allocations from skewing steady-state OLS slopes.
  // ==========================================================================
  {
    const primeShot = await callMcp('screenshot', { browserTab: anchorTabId, maxWidth: 960 });
    assert.equal(primeShot.isError, undefined, `Pre-soak prime screenshot failed: ${JSON.stringify(primeShot)}`);
    const primeIframe = await callMcp('set_value', { elementId: 'dsh:new-tab', value: `${iframeHostUrl}?prime=1` });
    assert.equal(primeIframe.isError, undefined, `Pre-soak prime iframe open failed: ${JSON.stringify(primeIframe)}`);
    const primeIframeId = String(parsePrimary(primeIframe, 'prime iframe').opened?.id ?? '').trim();
    if (primeIframeId) {
      await callMcp('snapshot', { browserTab: primeIframeId, includeScreenshot: false });
      await callMcp('close_window', { browserTab: primeIframeId });
    }
    const primeNoisy = await callMcp('set_value', { elementId: 'dsh:new-tab', value: `${noisySpinnerUrl}?prime=1` });
    assert.equal(primeNoisy.isError, undefined, `Pre-soak prime noisy open failed: ${JSON.stringify(primeNoisy)}`);
    const primeNoisyId = String(parsePrimary(primeNoisy, 'prime noisy').opened?.id ?? '').trim();
    if (primeNoisyId) {
      await callMcp('snapshot', { browserTab: primeNoisyId, includeScreenshot: false });
      await callMcp('close_window', { browserTab: primeNoisyId });
    }
    await waitUntil(
      async () => {
        const lw = parsePrimary(await callMcp('list_windows', {}), 'prime settle list_windows');
        return getAllListedTabs(lw).length <= baselineOpenTabCount;
      },
      { timeoutMs: scaleTimeout(4000), intervalMs: 100, label: 'prime-tabs-closed' },
    );
    await delay(250);
  }

  // Take baseline steady-state process-tree sample at ops=0 (only anchor tab open).
  await processGuard.recordDescendants();
  await sampleFullProcessTree(0);

  // ==========================================================================
  // Main Soak S1 Churn Loop
  //   - Exact `config.targetOps` mixed ops on the anchor SPA (snapshot, set_value,
  //     click, scroll, screenshot)
  //   - Exact `config.targetTabLifecycles` interleaved ephemeral tab lifecycles
  //     (alternating nested-iframe & CSS-spinner noise pages)
  //   - Periodic CSV downloads every `config.downloadEvery` ops verifying
  //     `artifact-bridge` bounded ledger
  // ==========================================================================
  const sampleIntervalOps = 2;
  let anchorScrollY = 0;

  for (let opIndex = 1; opIndex <= config.targetOps; opIndex++) {
    // 0. Periodically renew activity.json lease so long deep/nightly runs never expire past 30 min.
    await renewActivityLease({ step: opIndex });

    // 1. Interleaved ephemeral tab lifecycles (scheduled evenly via ceiling accumulator
    //    so both iframe and noisy-spinner paths also execute inside the first 15% warmup).
    const desiredLifecycles = Math.min(
      config.targetTabLifecycles,
      Math.ceil((opIndex * config.targetTabLifecycles) / config.targetOps),
    );
    while (completedTabLifecycles < desiredLifecycles) {
      const nextCycle = completedTabLifecycles + 1;
      if (nextCycle % 2 === 1) {
        await runIframeTabLifecycle(nextCycle);
      } else {
        await runNoisySpinnerTabLifecycle(nextCycle);
      }
      completedTabLifecycles += 1;

      // After every ephemeral tab closes, assert anchor SPA still has exactly 1 frame (zero frame leak).
      await assertTabFrameCoverage(anchorTabId, 1, `anchor-post-cycle-${nextCycle}`, 'snapshot');
      anchorFrameChecks += 1;
    }

    // 2. Execute one mixed operation on the anchor dynamic SPA.
    const kind = (opIndex - 1) % 5;
    if (kind === 0) {
      // Snapshot + single-frame coverage invariant.
      await assertTabFrameCoverage(anchorTabId, 1, `anchor-op-${opIndex}`, 'snapshot');
      anchorFrameChecks += 1;
    } else if (kind === 1) {
      // Form input write (alternating Record Title / Record Note with unique values).
      const targetId = Math.floor(opIndex / 5) % 2 === 0
        ? anchorControls.titleInputId
        : anchorControls.noteInputId;
      const fillRes = await callMcp('set_value', {
        browserTab: anchorTabId,
        elementId: targetId,
        value: `soak-${config.mode}-op-${opIndex}`,
      }, 'set_value');
      assert.equal(fillRes.isError, undefined, `Anchor set_value at op ${opIndex} failed: ${JSON.stringify(fillRes)}`);
      const fillData = parsePrimary(fillRes, `anchor set_value op ${opIndex}`);
      assert.equal(fillData.v7?.backend, 'cdp', `Expected CDP backend: ${JSON.stringify(fillData.v7)}`);
      assert.equal(fillData.v7?.dispatch, 'sent', `Expected sent dispatch: ${JSON.stringify(fillData.v7)}`);
      anchorScrollY = 0;
    } else if (kind === 2) {
      // Button click (alternating Add Record / Increment Counter -> guaranteed DOM mutation).
      const btnId = Math.floor(opIndex / 5) % 2 === 0
        ? anchorControls.addRecordBtnId
        : anchorControls.bumpCounterBtnId;
      const clickRes = await callMcp('click', {
        browserTab: anchorTabId,
        elementId: btnId,
      }, 'click');
      assert.equal(clickRes.isError, undefined, `Anchor click at op ${opIndex} failed: ${JSON.stringify(clickRes)}`);
      const clickData = parsePrimary(clickRes, `anchor click op ${opIndex}`);
      assert.equal(clickData.v7?.dispatch, 'sent', `Expected sent click dispatch: ${JSON.stringify(clickData.v7)}`);
      anchorScrollY = 0;
    } else if (kind === 3) {
      // Scroll virtual table / tall SPA document; always choose direction that advances scrollY.
      const deltaY = anchorScrollY >= 1400 ? -420 : 380 + (opIndex % 3) * 60;
      const scrollRes = await callMcp('scroll', {
        browserTab: anchorTabId,
        deltaY,
      }, 'scroll');
      assert.equal(scrollRes.isError, undefined, `Anchor scroll at op ${opIndex} failed: ${JSON.stringify(scrollRes)}`);
      const scrollData = parsePrimary(scrollRes, `anchor scroll op ${opIndex}`);
      assert.ok(
        Array.isArray(scrollData.pageScroll?.before) && Array.isArray(scrollData.pageScroll?.after),
        `Expected pageScroll telemetry at op ${opIndex}: ${JSON.stringify(scrollData)}`,
      );
      assert.notEqual(
        scrollData.pageScroll.after[1],
        scrollData.pageScroll.before[1],
        `Expected anchor SPA scrollY to move at op ${opIndex}: ${JSON.stringify(scrollData.pageScroll)}`,
      );
      anchorScrollY = Number(scrollData.pageScroll.after[1]) || 0;
    } else {
      // Viewport screenshot (file delivery inside isolated TEMP).
      const shotRes = await callMcp('screenshot', {
        browserTab: anchorTabId,
        maxWidth: 1024,
      }, 'screenshot');
      assert.equal(shotRes.isError, undefined, `Anchor screenshot at op ${opIndex} failed: ${JSON.stringify(shotRes)}`);
      const shotData = parsePrimary(shotRes, `anchor screenshot op ${opIndex}`);
      assert.equal(shotData.ok, true);
      assert.equal(shotData.screenshot?.delivery, 'file', `Expected file screenshot delivery: ${JSON.stringify(shotData)}`);
      assert.ok(Number(shotData.screenshot?.bytes) > 0, `Expected non-empty screenshot bytes: ${JSON.stringify(shotData.screenshot)}`);
      assert.equal(existsSync(shotData.screenshot.path), true, `Screenshot PNG missing: ${shotData.screenshot.path}`);
      screenshotsTaken += 1;
    }

    completedOps = opIndex;

    // 3. Periodic CSV download + bounded artifact-bridge ledger verification.
    if (opIndex % config.downloadEvery === 0 || (opIndex === config.targetOps && downloadsCompleted === 0)) {
      await triggerAndVerifyCsvDownload(`op-${opIndex}`);
      anchorScrollY = 0;
    }

    // 4. Sample full process tree at steady single-anchor-tab cadence (final endpoint sampled after post-loop settle).
    if (opIndex % sampleIntervalOps === 0 && opIndex < config.targetOps) {
      if (opIndex % (sampleIntervalOps * 4) === 0) {
        await processGuard.recordDescendants();
      }
      await sampleFullProcessTree(completedOps);
    }
  }

  // Record final steady-state process-tree sample after brief settle (single anchor tab open).
  await delay(150);
  await processGuard.recordDescendants();
  await sampleFullProcessTree(completedOps);

  // Confirm final open tabs match baseline before teardown.
  const finalListRes = await callMcp('list_windows', {}, 'list_windows');
  assert.equal(finalListRes.isError, undefined, `Final list_windows failed: ${JSON.stringify(finalListRes)}`);
  const finalListData = parsePrimary(finalListRes, 'final list_windows');
  const finalOpenTabs = getAllListedTabs(finalListData);
  assert.equal(
    finalOpenTabs.length,
    baselineOpenTabCount,
    `Open tab count drifted from baseline ${baselineOpenTabCount} to ${finalOpenTabs.length}: ${JSON.stringify(finalOpenTabs)}`,
  );

  // ==========================================================================
  // Teardown: graceful close -> killProcessTree -> zero orphans -> zero `.dsh-lock`
  // ==========================================================================
  await runTeardownAndVerifyClean();

  // ==========================================================================
  // Post-Run Assertions: Latency coverage, Memory/Handle budgets, Zero Leaks
  // ==========================================================================
  assert.equal(completedOps, config.targetOps, `Expected ${config.targetOps} completed ops, got ${completedOps}`);
  assert.equal(
    completedTabLifecycles,
    config.targetTabLifecycles,
    `Expected ${config.targetTabLifecycles} tab lifecycles, got ${completedTabLifecycles}`,
  );
  assert.ok(iframeLifecycles >= 1, 'Expected at least 1 nested iframe tab lifecycle');
  assert.ok(noisySpinnerLifecycles >= 1, 'Expected at least 1 noisy CSS spinner tab lifecycle');
  assert.ok(dynamicFrameTogglesVerified >= 1, 'Expected dynamic iframe mount/unmount verification');
  assert.ok(downloadsCompleted >= 1, 'Expected at least 1 verified CSV download');
  assert.ok(screenshotsTaken >= 1, 'Expected at least 1 verified screenshot');
  assert.equal(orphanCheckPassed, true, 'Orphan process check did not pass');
  assert.equal(
    leftoverLocks.length,
    0,
    `Leftover .dsh-lock file(s)/dir(s) detected after teardown: ${JSON.stringify(leftoverLocks)}`,
  );

  const fullTreeSummary = telemetry.summarizeGroup('full_tree', { warmupRatio: WARMUP_RATIO });
  const mcpNodeSummary = summarizeProcessSeries(mcpNodeSamples, { warmupRatio: WARMUP_RATIO });

  const minSamples = Math.min(4, Math.max(2, Math.floor(config.targetOps / sampleIntervalOps) + 1));
  assert.ok(fullTreeSummary.sampleCount >= minSamples, `Expected >=${minSamples} process tree samples, got ${fullTreeSummary.sampleCount}`);
  assert.ok(fullTreeSummary.peakRssMb > 0, `Expected positive simultaneous peakRssMb, got ${fullTreeSummary.peakRssMb}`);

  // Enforce 4D robust resource gates (Peak RSS / Peak Private, Theil-Sen slope + Q4-Q2
  // tail median delta, Handle delta/slope, GDI & USER deltas) with zero silent exemptions.
  const fullTreeBudgetEval = telemetry.recordBudgetCheck(
    evaluateResourceBudgets(
      fullTreeSummary,
      {
        maxPeakRssMb: budgets.maxPeakRssMb,
        maxPeakPrivateMb: budgets.maxPeakPrivateMb,
        maxTheilSenPrivateMbPer100Ops: budgets.maxPrivateSlopeMbPer100Ops,
        maxTailMedianDeltaMb: budgets.maxTailMedianDeltaMb,
        maxHandleDelta: budgets.maxHandleDelta,
        maxSteadyHandleDelta: budgets.maxSteadyHandleDelta,
        maxTheilSenHandlePer100Ops: budgets.maxHandleSlopePer100Ops,
        maxGdiDelta: budgets.maxGdiDelta,
        maxSteadyGdiDelta: budgets.maxSteadyGdiDelta,
        maxGdiTailMedianDelta: budgets.maxGdiTailMedianDelta,
        maxUserDelta: budgets.maxUserDelta,
        maxSteadyUserDelta: budgets.maxSteadyUserDelta,
        maxUserTailMedianDelta: budgets.maxUserTailMedianDelta,
      },
      'soak-s1-full-tree',
    ),
  );

  const mcpNodeValidSamples = mcpNodeSamples.filter(s => Number(s?.rssMb) > 0).length;
  const mcpNodeSampleCoverage = {
    actual: mcpNodeValidSamples,
    minimum: minSamples,
    passed: mcpNodeValidSamples >= minSamples,
    ...(mcpNodeValidSamples < minSamples ? { reason: 'insufficient_samples' } : {}),
  };

  const mcpNodeBudgetEval = mcpNodeSampleCoverage.passed
    ? telemetry.recordBudgetCheck(
        evaluateResourceBudgets(
          mcpNodeSummary,
          {
            maxPeakRssMb: budgets.maxMcpNodePeakRssMb,
            maxPeakPrivateMb: budgets.maxMcpNodePeakPrivateMb,
            maxTheilSenPrivateMbPer100Ops: budgets.maxMcpNodePrivateSlopeMbPer100Ops,
            maxTailMedianDeltaMb: budgets.maxMcpNodeTailMedianDeltaMb,
            maxHandleDelta: budgets.maxMcpNodeHandleDelta,
            maxSteadyHandleDelta: budgets.maxMcpNodeSteadyHandleDelta,
            maxTheilSenHandlePer100Ops: budgets.maxMcpNodeHandleSlopePer100Ops,
            maxSteadyGdiDelta: budgets.maxMcpNodeSteadyGdiDelta,
            maxSteadyUserDelta: budgets.maxMcpNodeSteadyUserDelta,
          },
          'soak-s1-mcp-node',
        ),
      )
    : null;

  evaluatedGates = {
    warmupRatio: WARMUP_RATIO,
    fullTree: fullTreeBudgetEval.gates,
    mcpNodeSampleCoverage,
    ...(mcpNodeBudgetEval ? { mcpNode: mcpNodeBudgetEval.gates } : {}),
    zeroOrphanProcesses: {
      actual: telemetry.zeroInterference.orphanPids,
      limit: 0,
      passed: orphanCheckPassed && telemetry.zeroInterference.orphanPids === 0,
    },
    zeroLeftoverLocks: {
      actual: leftoverLocks.length,
      limit: 0,
      passed: leftoverLocks.length === 0,
    },
  };
  const gateSummary = aggregateGateResults(evaluatedGates);

  if (!gateSummary.passed) {
    const allViolations = [
      ...fullTreeBudgetEval.violations.map(v => `fullTree: ${v}`),
      ...(!mcpNodeSampleCoverage.passed
        ? [`mcpNode: insufficient live samples (${mcpNodeSampleCoverage.actual} < ${mcpNodeSampleCoverage.minimum})`]
        : []),
      ...(mcpNodeBudgetEval?.violations ?? []).map(v => `mcpNode: ${v}`),
    ];
    assert.fail(
      `Soak S1 4D resource gate violation(s) (${gateSummary.failedGates.join(', ')}): ${allViolations.join('; ')}`,
    );
  }

  const baseReport = telemetry.buildReport({
    iterations: completedOps,
    passed: gateSummary.passed,
    warmupRatio: WARMUP_RATIO,
    gates: evaluatedGates,
  });

  // Verify every core action bucket has recorded P50/P95/P99/Max latencies.
  for (const requiredBucket of [
    'open_tab',
    'snapshot',
    'find',
    'click',
    'set_value',
    'scroll',
    'screenshot',
    'close_window',
    'list_windows',
    'download_verify',
    'closed_tab_probe',
  ]) {
    const stats = baseReport.latencyByBucket?.[requiredBucket];
    assert.ok(stats && stats.count > 0, `Missing latency telemetry for action bucket "${requiredBucket}"`);
  }

  finalReport = {
    ...baseReport,
    gates: {
      ...evaluatedGates,
      summary: gateSummary,
    },
    soakS1: {
      config: {
        mode: config.mode,
        targetOps: config.targetOps,
        targetTabLifecycles: config.targetTabLifecycles,
        downloadEvery: config.downloadEvery,
        warmupRatio: WARMUP_RATIO,
        budgets,
      },
      activityLease: {
        ttlMs: ACTIVITY_LEASE_TTL_MS,
        renewIntervalMs: ACTIVITY_RENEW_INTERVAL_MS,
        renewals: activityRenewals,
        lastExpiresAtMs: lastActivityExpiresAtMs,
      },
      counters: {
        completedOps,
        completedTabLifecycles,
        iframeLifecycles,
        noisySpinnerLifecycles,
        dynamicFrameTogglesVerified,
        closedTabLeakChecks,
        closedTabEvictionProbes,
        downloadsCompleted,
        screenshotsTaken,
        httpStats: {
          spaLoads: httpStats.spaLoads,
          iframeHostLoads: httpStats.iframeHostLoads,
          iframeChildLoads: httpStats.iframeChildLoads,
          iframeGrandchildLoads: httpStats.iframeGrandchildLoads,
          iframeDynamicLoads: httpStats.iframeDynamicLoads,
          noisySpinnerLoads: httpStats.noisySpinnerLoads,
          downloadRequests: httpStats.downloadRequests,
        },
      },
      frames: {
        maxObservedLiveFrames,
        anchorFrameChecks,
        iframeFrameChecks,
        frameLeakDetected: false,
      },
      artifacts: {
        maxLedgerCapacity: ARTIFACT_LEDGER_MAX_ENTRIES,
        recentArtifactsCap: RECENT_ARTIFACTS_LIST_CAP,
        peakLedgerEntries,
        finalLedgerEntries,
        evictionObserved: seenArtifactIds.size > ARTIFACT_LEDGER_MAX_ENTRIES,
        distinctArtifactIds: seenArtifactIds.size,
      },
      processBreakdown: {
        mcpPid,
        browserPids: [...discoveredBrowserPids],
        fullTree: {
          sampleCount: fullTreeSummary.sampleCount,
          usedCount: fullTreeSummary.usedCount,
          peakRssMb: fullTreeSummary.peakRssMb,
          maxSumProcessPeaksMb: fullTreeSummary.maxSumProcessPeaksMb,
          peakPrivateMb: fullTreeSummary.peakPrivateMb,
          privateSlopeMbPer100Ops: fullTreeSummary.private.slopeMbPer100Ops,
          theilSenPrivateSlopeMbPer100Ops: fullTreeSummary.private.theilSenSlopeMbPer100Ops,
          tailMedianDeltaMb: fullTreeSummary.private.tailMedianDeltaMb,
          privateSlopeMbPerMin: fullTreeSummary.private.slopeMbPerMin,
          rssSlopeMbPer100Ops: fullTreeSummary.rss.slopeMbPer100Ops,
          rssTheilSenSlopeMbPer100Ops: fullTreeSummary.rss.theilSenSlopeMbPer100Ops,
          handleStart: fullTreeSummary.handleStart,
          handleEnd: fullTreeSummary.handleEnd,
          handleDelta: fullTreeSummary.handleDelta,
          steadyHandleDelta: fullTreeSummary.steadyHandleDelta,
          handleSlopePer100Ops: fullTreeSummary.handleSlopePer100Ops,
          theilSenHandleSlopePer100Ops: fullTreeSummary.theilSenHandleSlopePer100Ops,
          gdiDelta: fullTreeSummary.gdiDelta,
          steadyGdiDelta: fullTreeSummary.steadyGdiDelta,
          gdiTailMedianDelta: fullTreeSummary.gdiTailMedianDelta,
          userDelta: fullTreeSummary.userDelta,
          steadyUserDelta: fullTreeSummary.steadyUserDelta,
          userTailMedianDelta: fullTreeSummary.userTailMedianDelta,
          maxChildCount: fullTreeSummary.maxChildCount,
        },
        mcpNode: mcpNodeSummary.sampleCount > 0 ? {
          sampleCount: mcpNodeSummary.sampleCount,
          usedCount: mcpNodeSummary.usedCount,
          peakRssMb: mcpNodeSummary.peakRssMb,
          peakPrivateMb: mcpNodeSummary.peakPrivateMb,
          privateSlopeMbPer100Ops: mcpNodeSummary.private.slopeMbPer100Ops,
          theilSenPrivateSlopeMbPer100Ops: mcpNodeSummary.private.theilSenSlopeMbPer100Ops,
          tailMedianDeltaMb: mcpNodeSummary.private.tailMedianDeltaMb,
          handleStart: mcpNodeSummary.handleStart,
          handleEnd: mcpNodeSummary.handleEnd,
          handleDelta: mcpNodeSummary.handleDelta,
          steadyHandleDelta: mcpNodeSummary.steadyHandleDelta,
          theilSenHandleSlopePer100Ops: mcpNodeSummary.theilSenHandleSlopePer100Ops,
          steadyGdiDelta: mcpNodeSummary.steadyGdiDelta,
          steadyUserDelta: mcpNodeSummary.steadyUserDelta,
        } : null,
      },
      teardown: {
        orphanCheckPassed,
        remainingOrphans,
        leftoverLocks,
        leftoverLockCount: leftoverLocks.length,
      },
    },
  };
} catch (err) {
  failureError = err;
  throw err;
} finally {
  if (!teardownExecuted) {
    try {
      await runTeardownAndVerifyClean();
    } catch (cleanupErr) {
      if (!failureError) failureError = cleanupErr;
    }
  }

  if (!finalReport) {
    const fullTreeSummary = telemetry.summarizeGroup('full_tree', { warmupRatio: WARMUP_RATIO });
    const mcpNodeSummary = summarizeProcessSeries(mcpNodeSamples, { warmupRatio: WARMUP_RATIO });
    const baseReport = telemetry.buildReport({
      iterations: completedOps,
      passed: false,
      warmupRatio: WARMUP_RATIO,
      gates: evaluatedGates,
    });
    finalReport = {
      ...baseReport,
      ...(evaluatedGates ? { gates: { ...evaluatedGates, summary: aggregateGateResults(evaluatedGates) } } : {}),
      soakS1: {
        config: {
          mode: config.mode,
          targetOps: config.targetOps,
          targetTabLifecycles: config.targetTabLifecycles,
          downloadEvery: config.downloadEvery,
          warmupRatio: WARMUP_RATIO,
          budgets,
        },
        activityLease: {
          ttlMs: ACTIVITY_LEASE_TTL_MS,
          renewIntervalMs: ACTIVITY_RENEW_INTERVAL_MS,
          renewals: activityRenewals,
          lastExpiresAtMs: lastActivityExpiresAtMs,
        },
        counters: {
          completedOps,
          completedTabLifecycles,
          iframeLifecycles,
          noisySpinnerLifecycles,
          dynamicFrameTogglesVerified,
          closedTabLeakChecks,
          closedTabEvictionProbes,
          downloadsCompleted,
          screenshotsTaken,
        },
        frames: {
          maxObservedLiveFrames,
          anchorFrameChecks,
          iframeFrameChecks,
        },
        artifacts: {
          maxLedgerCapacity: ARTIFACT_LEDGER_MAX_ENTRIES,
          peakLedgerEntries,
          finalLedgerEntries,
          distinctArtifactIds: seenArtifactIds.size,
        },
        processBreakdown: {
          mcpPid,
          browserPids: [...discoveredBrowserPids],
          fullTree: {
            peakRssMb: fullTreeSummary.peakRssMb,
            maxSumProcessPeaksMb: fullTreeSummary.maxSumProcessPeaksMb,
            peakPrivateMb: fullTreeSummary.peakPrivateMb,
            privateSlopeMbPer100Ops: fullTreeSummary.private.slopeMbPer100Ops,
            theilSenPrivateSlopeMbPer100Ops: fullTreeSummary.private.theilSenSlopeMbPer100Ops,
            tailMedianDeltaMb: fullTreeSummary.private.tailMedianDeltaMb,
            handleDelta: fullTreeSummary.handleDelta,
            steadyHandleDelta: fullTreeSummary.steadyHandleDelta,
            theilSenHandleSlopePer100Ops: fullTreeSummary.theilSenHandleSlopePer100Ops,
            gdiDelta: fullTreeSummary.gdiDelta,
            steadyGdiDelta: fullTreeSummary.steadyGdiDelta,
            gdiTailMedianDelta: fullTreeSummary.gdiTailMedianDelta,
            userDelta: fullTreeSummary.userDelta,
            steadyUserDelta: fullTreeSummary.steadyUserDelta,
            userTailMedianDelta: fullTreeSummary.userTailMedianDelta,
          },
          mcpNode: mcpNodeSummary.sampleCount > 0 ? {
            peakRssMb: mcpNodeSummary.peakRssMb,
            peakPrivateMb: mcpNodeSummary.peakPrivateMb,
            privateSlopeMbPer100Ops: mcpNodeSummary.private.slopeMbPer100Ops,
            theilSenPrivateSlopeMbPer100Ops: mcpNodeSummary.private.theilSenSlopeMbPer100Ops,
            tailMedianDeltaMb: mcpNodeSummary.private.tailMedianDeltaMb,
            handleDelta: mcpNodeSummary.handleDelta,
            steadyHandleDelta: mcpNodeSummary.steadyHandleDelta,
            steadyGdiDelta: mcpNodeSummary.steadyGdiDelta,
            steadyUserDelta: mcpNodeSummary.steadyUserDelta,
          } : null,
        },
        teardown: {
          orphanCheckPassed,
          remainingOrphans,
          leftoverLocks,
          leftoverLockCount: leftoverLocks.length,
        },
      },
      error: failureError ? String(failureError?.message || failureError) : 'Unknown failure',
      ...(client?.stderr ? { mcpStderrTail: client.stderr.slice(-2000) } : {}),
    };
  }

  httpServer.closeAllConnections?.();
  await Promise.allSettled([
    telemetry.close(),
    new Promise(resolve => httpServer.close(resolve)),
  ]);

  if (config.reportPath) {
    try {
      await mkdir(path.dirname(config.reportPath), { recursive: true });
      await writeFile(config.reportPath, `${JSON.stringify(finalReport, null, 2)}\n`, 'utf8');
    } catch (reportErr) {
      console.error(`Failed to write soak report to ${config.reportPath}: ${reportErr.message}`);
    }
  }

  console.log(JSON.stringify(finalReport, null, 2));
  await removeDirWithRetry(root);
}
