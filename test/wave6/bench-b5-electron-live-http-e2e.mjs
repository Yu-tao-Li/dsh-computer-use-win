// Wave 6 Benchmark B5 — Real Electron Renderer (mcp/client.js) Wired to REAL Live
// mcp/dsh-plugin.mjs HTTP Server (ZERO fakeFetch mocks!).
//
// Architecture:
//   1. Starts a real Node http.createServer on 127.0.0.1:0 mounting the ACTUAL route
//      handlers produced by mcp/dsh-plugin.mjs apply() (Doctor, Handoff + SSE Stream,
//      TurnReport, Workflows, Recipes, Experience, BrowserExtension, SessionTools,
//      with real x-wcu-request: 1 CSRF verification and real isolated controlDir/stores).
//   2. Spawns a hidden/offscreen Electron BrowserWindow (show: false, offscreen: true,
//      focusable: false, skipTaskbar: true, windowsHide: true) loaded from
//      http://127.0.0.1:<port>/ so Chromium's native window.fetch / ReadableStream SSE /
//      EventSource / Origin / Sec-Fetch-Site talk directly to the live loopback HTTP server.
//   3. Exercises 5 real end-to-end UI <-> HTTP flows across configurable rounds:
//        Flow 1: Settings (zh + en), 6 sections, slim contract (no presets/density/logo),
//                R3-06 rapid custom browser path switching under real out-of-order HTTP latency
//        Flow 2: Doctor 4-layer real HTTP probe + real fix POST (evict_dead_browser) -> convergence
//        Flow 3: Handoff Dock live SSE stream push (pause + privacyCurtain) + 409 CAS + UI resume POST
//        Flow 4: Workflows CRUD (alias edit) + WorkflowRunDialog valuesRef mint +
//                Ctrl+Shift+K palette check (if present) + ComposerToggle menu/Escape/session-tools
//        Flow 5: Offline Turn Report real HTTP export + CSP/zero-script/redaction verification
//   4. Tracks Node HTTP server + Electron process-tree telemetry via createTelemetrySession
//      and enforces consoleErrors === 0, pageErrors === 0, and orphanPids === 0.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import electron from 'electron';

import { BROWSER_EXTENSION_ROUTE } from '../../mcp/browser-extension-install.mjs';
import { TOOL_NAMES } from '../../mcp/catalog.mjs';
import { DOCTOR_ROUTE } from '../../mcp/doctor.mjs';
import { EXPERIENCE_ROUTE } from '../../mcp/experience-learner.mjs';
import { saveNote } from '../../mcp/experience.mjs';
import { HANDOFF_ROUTE, HANDOFF_STREAM_ROUTE } from '../../mcp/handoff-store.mjs';
import { syncLearnedIndex } from '../../mcp/learned-index.mjs';
import { RECIPES_ROUTE } from '../../mcp/recipe-store.mjs';
import { SESSION_TOOLS_ROUTE } from '../../mcp/session-tools.mjs';
import { normalizeSettings } from '../../mcp/settings.mjs';
import { saveDraftAsWorkflow } from '../../mcp/test-cases.mjs';
import { REPORT_CSP, TURN_REPORT_ROUTE } from '../../mcp/turn-report.mjs';
import { WORKFLOWS_ROUTE } from '../../mcp/workflow-http.mjs';
import { createDraftObject, writeDraft } from '../../mcp/workflow-recorder.mjs';
import {
  createProcessGuard,
  createTelemetrySession,
  scaleTimeout,
} from './telemetry.mjs';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const WORKFLOW_NAME = '月度报表导出';
const SESSION_ID = 'sess-b5-e2e';

function parseCliArgs(argv) {
  const opts = {
    mode: process.env.WCU_BENCH_MODE || process.env.WCU_SOAK_MODE || 'quick',
    rounds: null,
    reportPath: process.env.WCU_B5_REPORT_PATH || null,
    timeseriesPath: process.env.WCU_B5_TIMESERIES_PATH || null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--mode=')) opts.mode = arg.slice(7).trim() || opts.mode;
    else if (arg === '--mode' && argv[i + 1]) opts.mode = argv[++i].trim() || opts.mode;
    else if (arg.startsWith('--rounds=')) opts.rounds = Number.parseInt(arg.slice(9), 10);
    else if (arg === '--rounds' && argv[i + 1]) opts.rounds = Number.parseInt(argv[++i], 10);
    else if (arg.startsWith('--report=')) opts.reportPath = arg.slice(9).trim() || null;
    else if (arg === '--report' && argv[i + 1]) opts.reportPath = argv[++i].trim() || null;
    else if (arg.startsWith('--timeseries=')) opts.timeseriesPath = arg.slice(13).trim() || null;
    else if (arg === '--timeseries' && argv[i + 1]) opts.timeseriesPath = argv[++i].trim() || null;
  }
  const envRounds = process.env.WCU_B5_ROUNDS ? Number.parseInt(process.env.WCU_B5_ROUNDS, 10) : NaN;
  const defaultRounds = opts.mode === 'full' ? 5 : opts.mode === 'standard' ? 3 : 2;
  const resolvedRounds = Number.isInteger(opts.rounds) && opts.rounds >= 1
    ? opts.rounds
    : (Number.isInteger(envRounds) && envRounds >= 1 ? envRounds : defaultRounds);
  return { ...opts, rounds: resolvedRounds };
}

function readGitShaSafe() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
    }).trim() || null;
  } catch {
    return null;
  }
}

async function readJsonBody(req, limitBytes = 256 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > limitBytes) {
      throw Object.assign(new Error('PAYLOAD_TOO_LARGE'), { statusCode: 413 });
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text);
}

function sendJson(res, status, payload) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function buildHarnessHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>WCU Bench B5 Live HTTP Harness</title>
  <link rel="icon" href="data:,">
  <style>
    body {
      margin: 0;
      padding: 20px;
      background: #ffffff;
      color: #203040;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
    }
    #app { max-width: 600px; }
    #composer { margin: 16px 0; min-height: 36px; }
    #series { margin: 16px 0; max-width: 600px; }
  </style>
</head>
<body>
  <div id="fake-nav"><button class="x_navCell_1"><svg></svg><span>电脑操控</span></button></div>
  <div id="composer"></div>
  <div id="series"></div>
  <div id="app"></div>
</body>
</html>
`;
}

function buildElectronRunnerScript() {
  return `'use strict';
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('no-sandbox');

const config = JSON.parse(process.env.WCU_B5_CONFIG || '{}');
const {
  serverUrl,
  benchToken,
  repoRoot,
  electronRoot,
  rounds,
  workflowName,
  sessionId,
  initialSettings,
  reactEntry,
  reactDomEntry,
  reactDomClientEntry,
  expectedReportCsp,
  secretAuditPath,
  secretDocPath,
  stepTimeoutMs,
} = config;

app.setPath('userData', path.join(electronRoot, 'user-data'));

const consoleErrors = [];
const pageErrors = [];

async function benchPost(pathname, body = {}) {
  const res = await fetch(serverUrl + pathname, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-wcu-request': '1',
      'x-wcu-bench-token': benchToken,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  return { status: res.status, ok: res.ok, data, text };
}

async function benchGet(pathname) {
  const res = await fetch(serverUrl + pathname, {
    method: 'GET',
    headers: {
      'x-wcu-request': '1',
      'x-wcu-bench-token': benchToken,
    },
  });
  const data = await res.json();
  return { status: res.status, ok: res.ok, data };
}

async function recordTelemetry(bucket, durationMs, ops, meta = {}) {
  await benchPost('/__bench/telemetry', { bucket, durationMs, ops, meta });
}

async function main() {
  const win = new BrowserWindow({
    show: false,
    skipTaskbar: true,
    focusable: false,
    width: 980,
    height: 1280,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      sandbox: false,
      offscreen: true,
      backgroundThrottling: false,
    },
  });

  win.webContents.on('console-message', (detailsOrEvent, legacyLevel, legacyMessage, legacyLine, legacySourceId) => {
    const isModern = typeof detailsOrEvent?.level === 'string';
    const level = isModern
      ? detailsOrEvent.level
      : (legacyLevel === 3 ? 'error' : legacyLevel === 2 ? 'warning' : 'info');
    const message = String(isModern ? detailsOrEvent.message : legacyMessage ?? '');
    const sourceId = String(isModern ? detailsOrEvent.sourceId : legacySourceId ?? '');
    const lineNumber = Number(isModern ? detailsOrEvent.lineNumber : legacyLine ?? 0);
    if (level === 'error') {
      consoleErrors.push({ message, sourceId, lineNumber, at: Date.now() });
    }
  });

  win.webContents.on('render-process-gone', (_ev, details) => {
    pageErrors.push({ kind: 'render-process-gone', reason: details?.reason, exitCode: details?.exitCode });
  });

  const evaluate = async (code) => {
    try {
      return await win.webContents.executeJavaScript(code, true);
    } catch (err) {
      const snippet = String(code).slice(0, 180).replace(/\\s+/g, ' ');
      throw new Error('Renderer evaluate failed (' + snippet + '...): ' + (err?.message || String(err)));
    }
  };

  const until = async (expr, label, timeoutMs = stepTimeoutMs || 15000) => {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const ok = await evaluate('Boolean(' + expr + ')');
      if (ok) return true;
      if (Date.now() >= deadline) {
        const diag = await evaluate(\`({
          url: window.location.href,
          pageErrors: window.__b5PageErrors || [],
          settingsPresent: Boolean(document.querySelector('[data-wincu-settings]')),
          doctorState: document.querySelector('[data-wincu-doctor]')?.getAttribute('data-wincu-doctor') || null,
          handoffCard: Boolean(document.querySelector('[data-wincu-handoff]')),
          extState: document.querySelector('[data-wincu-extension-state]')?.getAttribute('data-wincu-extension-state') || null,
          snapshotPath: window.snapshot?.value?.browserPath ?? null,
        })\`).catch(() => null);
        throw new Error('Condition timed out [' + label + ']: ' + expr + ' | diag=' + JSON.stringify(diag));
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  const syncRendererErrors = async () => {
    const list = await evaluate('window.__b5PageErrors ? window.__b5PageErrors.slice() : []');
    if (Array.isArray(list) && list.length > 0) {
      for (const item of list) pageErrors.push(item);
      await evaluate('window.__b5PageErrors = []; void 0;');
    }
  };

  // Load real HTTP page from http://127.0.0.1:<port>/ (ZERO fakeFetch!)
  await win.loadURL(serverUrl + '/');

  // Wire React / ReactDOM / ReactDOMClient + __ModuleLoader__ WITHOUT touching window.fetch or window.EventSource!
  await evaluate(\`
    window.__b5PageErrors = [];
    window.addEventListener('error', (ev) => {
      window.__b5PageErrors.push({
        kind: 'error',
        message: String(ev?.error?.message || ev?.message || 'Unknown page error'),
        filename: String(ev?.filename || ''),
        lineno: Number(ev?.lineno || 0),
      });
    });
    window.addEventListener('unhandledrejection', (ev) => {
      window.__b5PageErrors.push({
        kind: 'unhandledrejection',
        message: String(ev?.reason?.message || ev?.reason || 'Unhandled rejection'),
      });
    });

    const nativeRequire = window.require;
    window.__React = nativeRequire(\${JSON.stringify(reactEntry)});
    window.__ReactDOMLegacy = nativeRequire(\${JSON.stringify(reactDomEntry)});
    window.__ReactDOMClient = nativeRequire(\${JSON.stringify(reactDomClientEntry)});
    window.__b5NativeFetchRef = window.fetch;
    window.__b5NativeEventSourceRef = window.EventSource;
    window.require = undefined;
    window.__wcuUpdateDelayMs = -1;
    window.__wcuEnableTestHooks = true;
    window.__ModuleLoader__ = {
      load: (entry) => {
        window.clientModule = entry.factory((name) => {
          if (name === 'react') return window.__React;
          if (name === 'react-dom') return window.__ReactDOMLegacy;
          if (name === 'react-dom/client') return window.__ReactDOMClient;
          return nativeRequire(name);
        });
      },
    };
    void 0;
  \`);

  // Execute the REAL production bundle mcp/client.js directly in Chromium
  await evaluate(fs.readFileSync(path.join(repoRoot, 'mcp/client.js'), 'utf8'));

  // Assert zero monkey-patching of fetch / EventSource
  const nativeTransportIntact = await evaluate(\`
    typeof window.fetch === 'function' &&
    window.fetch === window.__b5NativeFetchRef &&
    String(window.fetch).includes('[native code]') &&
    typeof window.EventSource === 'function' &&
    window.EventSource === window.__b5NativeEventSourceRef &&
    String(window.EventSource).includes('[native code]')
  \`);
  assert.equal(nativeTransportIntact, true, 'window.fetch and window.EventSource must remain 100% native (ZERO fakeFetch)');

  // Mount real client module slots with real HTTP settings sync
  await evaluate(\`
    window.__b5BenchToken = \${JSON.stringify(benchToken)};
    window.__b5Lang = 'zh';
    window.__b5CtxCleanups = [];
    window.snapshot = { value: \${JSON.stringify(initialSettings)}, revision: 1, writable: true };
    window.listeners = new Set();
    window.writes = [];
    window.entries = [];
    window.eventDefs = [];

    window.syncServerSettings = async (patch) => {
      const res = await window.fetch('/__bench/settings-sync', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-wcu-request': '1',
          'x-wcu-bench-token': window.__b5BenchToken,
        },
        body: JSON.stringify({ patch }),
      });
      if (!res.ok) throw new Error('settings-sync failed: HTTP ' + res.status);
    };

    window.scope = {
      getSnapshot: () => window.snapshot,
      subscribe: (fn) => { window.listeners.add(fn); return () => window.listeners.delete(fn); },
      load: async () => {},
      mutate: async (ops, revision) => {
        if (revision !== window.snapshot.revision) throw new Error('revision conflict');
        window.writes.push(ops);
        const value = { ...window.snapshot.value };
        const patch = {};
        for (const op of ops) {
          const field = op.path[0];
          if (op.op === 'unset') {
            delete value[field];
          } else {
            const cloned = JSON.parse(JSON.stringify(op.value));
            value[field] = cloned;
            patch[field] = cloned;
          }
        }
        window.snapshot = { ...window.snapshot, value, revision: window.snapshot.revision + 1 };
        await window.syncServerSettings(patch);
        for (const fn of window.listeners) fn();
        return true;
      },
      set: async (field, val) => {
        await window.scope.mutate([{ op: 'set', path: [field], value: val }], window.snapshot.revision);
      },
    };

    window.ctx = {
      effect: (fn) => {
        const undo = fn();
        if (typeof undo === 'function') window.__b5CtxCleanups.push(undo);
      },
      uiConversation: { events: { register: (def) => { window.eventDefs.push(def); return () => {}; } } },
      locale: {
        register: (_ns, dict) => { window.dictionary = dict; return () => {}; },
        bind: () => (key) => (window.dictionary?.[window.__b5Lang]?.[key] ?? window.dictionary?.zh?.[key] ?? key),
      },
      settingsScope: { bind: (opts) => { window.namespace = opts.namespace; return window.scope; } },
      configForms: {
        get: (ns) => { window.namespace = ns; return window.scope; },
        describe: () => ({
          acceptView: (view) => {
            window.snapshot = view.snapshot;
            for (const fn of window.listeners) fn();
          },
          load: async () => {},
        }),
      },
      remote: {
        settings: {
          mutate: async (ns, ops, revision) => {
            await window.scope.mutate(ops, revision);
            return { ok: true, value: { ns, snapshot: window.snapshot } };
          },
        },
      },
      slots: {
        inject: (_name, fn) => {
          const res = fn();
          if (res && typeof res.next === 'function') for (const _ of res) {}
          return res;
        },
        register: (entry, comp) => {
          window.entries.push({ entry, comp });
          return () => {};
        },
      },
      inject: (names, fn) => {
        // Leave remote.commands omitted so ComposerToggle exercises real HTTP /api/session-tools!
        const available = new Set(['uiConversation', 'remote.settings', 'configForms', 'settingsScope', 'remote']);
        if (names.every((n) => available.has(n))) {
          fn(window.ctx);
        }
      },
    };

    window.clientModule.apply(window.ctx);

    window.pageEntry = window.entries.find((x) => x.entry.name === 'settings.section');
    window.composerEntry = window.entries.find((x) => x.entry.name === 'conversation.input.left');
    window.seriesEntry = window.entries.find((x) => x.entry.name === 'conversation.chat.node' && x.entry.key === 'wincu-series');

    window.settingsRoot = window.__ReactDOMClient.createRoot(document.getElementById('app'));
    window.composerRoot = window.__ReactDOMClient.createRoot(document.getElementById('composer'));
    window.seriesRoot = window.__ReactDOMClient.createRoot(document.getElementById('series'));

    window.__settingsCommitWaiters = [];
    window.__settingsBumpCommit = null;
    function SettingsHost({ Comp, props }) {
      const [tick, setTick] = window.__React.useState(0);
      window.__settingsBumpCommit = () => setTick((n) => n + 1);
      window.__React.useEffect(() => {
        const list = window.__settingsCommitWaiters.splice(0);
        for (const fn of list) fn(tick);
      }, [tick, props.t]);
      return window.__React.createElement(Comp, props);
    }

    window.__b5FlushCommit = async () => {
      await new Promise((resolve) => {
        const ch = new MessageChannel();
        ch.port1.onmessage = () => resolve();
        ch.port2.postMessage(0);
      });
      if (typeof window.__settingsBumpCommit !== 'function') return;
      await new Promise((resolve) => {
        window.__settingsCommitWaiters.push(resolve);
        window.__settingsBumpCommit();
      });
    };

    window.renderSettings = (lang = 'zh') => {
      window.__b5Lang = lang;
      const t = (key) => window.dictionary?.[lang]?.[key] ?? key;
      window.settingsRoot.render(
        window.__React.createElement(SettingsHost, {
          Comp: window.pageEntry.comp,
          props: { ...window.pageEntry.entry.inject(), t },
        }),
      );
      return true;
    };

    window.renderComposer = (lang = 'zh', owner = \${JSON.stringify(sessionId)}) => {
      const t = (key) => window.dictionary?.[lang]?.[key] ?? key;
      window.composerRoot.render(
        window.__React.createElement(window.composerEntry.comp, {
          sessionId: owner,
          useSession: (sel) => sel({ id: owner, openState: 'open', locked: false }),
          useInput: (sel) => sel({ text: '', locked: false }),
          t,
        }),
      );
      return true;
    };

    window.renderSeries = (roundNo, lang = 'zh') => {
      const t = (key) => window.dictionary?.[lang]?.[key] ?? key;
      const node = {
        key: 'wincu-series-b5-r' + roundNo,
        kind: 'wincu-series',
        id: '',
        visibility: 'visible',
        data: {
          ended: true,
          reason: 'completed',
          calls: [
            {
              id: 'call-b5-' + roundNo + '-1',
              name: 'mcp__wincu__windows_computer_use_snapshot',
              args: JSON.stringify({
                browserTab: 't1',
                url: 'https://erp.example.test/reports?token=secretTok999B5',
              }),
              seq: 1,
              status: 'completed',
              message: {
                role: 'tool',
                toolCallId: 'call-b5-' + roundNo + '-1',
                isError: false,
                content: [{
                  type: 'text',
                  text: JSON.stringify({
                    ok: true,
                    verification: 'observed',
                    origin: 'https://erp.example.test',
                    tab: {
                      url: 'https://erp.example.test/reports?token=secretTok999B5',
                      title: 'ERP Portal Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJiNSJ9.secretSig999B5',
                    },
                  }),
                }],
              },
            },
            {
              id: 'call-b5-' + roundNo + '-2',
              name: 'mcp__wincu__windows_computer_use_type_text',
              args: JSON.stringify({
                text: 'password=SuperSecretB5Pass ' + \${JSON.stringify(secretAuditPath)},
              }),
              seq: 2,
              status: 'completed',
              message: {
                role: 'tool',
                toolCallId: 'call-b5-' + roundNo + '-2',
                isError: false,
                content: [{
                  type: 'text',
                  text: JSON.stringify({
                    ok: true,
                    verification: 'observed',
                    window: { title: 'Audit - ' + \${JSON.stringify(secretAuditPath)} },
                  }),
                }],
              },
            },
          ],
        },
      };
      window.seriesRoot.render(
        window.__React.createElement(window.seriesEntry.comp, {
          key: 'series-r-' + roundNo,
          node,
          t,
        }),
      );
      return true;
    };

    window.setInputVal = (el, val) => {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, String(val));
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };

    window.setSelectVal = (el, val) => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, String(val));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };

    void 0;
  \`);

  // Initial mount of Settings + Composer + wait for live SSE stream connection
  await evaluate(\`window.renderSettings('zh'); window.renderComposer('zh'); void 0;\`);
  await until(\`document.querySelectorAll('[data-wincu-settings] > section').length === 6\`, 'initial-settings-mount');
  await until(\`Boolean(document.querySelector('[data-wincu-composer-toggle]'))\`, 'initial-composer-mount');
  await until(\`Boolean(document.querySelector('[data-wincu-doctor],[data-wincu-check-details]'))\`, 'initial-doctor-status');
  await evaluate(\`if (!document.querySelector('[data-wincu-doctor]')) document.querySelector('[data-wincu-check-details]')?.click(); void 0;\`);
  await until(\`Boolean(document.querySelector('[data-wincu-doctor]'))\`, 'initial-doctor-mount');

  // Wait for real live SSE connection to /dsh-computer-use-win/api/handoff/stream from handoffClientStore
  {
    const sseDeadline = Date.now() + (stepTimeoutMs || 15000);
    let sseConnected = false;
    while (Date.now() < sseDeadline) {
      const { data } = await benchGet('/__bench/stats');
      if ((data?.activeSseClients ?? 0) >= 1) {
        sseConnected = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(sseConnected, true, 'Electron handoffClientStore must open a live SSE stream to /api/handoff/stream');
  }

  let opsCount = 0;
  await recordTelemetry('startup_boot', 0, opsCount, { phase: 'ready' });

  const flowSummaries = [];

  for (let round = 1; round <= rounds; round++) {
    const roundReport = { round };

    // =========================================================================
    // FLOW 1: Settings (zh + en), 6 sections, slim contract (no presets/density/logo),
    //         R3-06 rapid custom browser path switching under real HTTP latency
    // =========================================================================
    {
      const tZhEn = performance.now();
      await evaluate(\`window.renderSettings('zh'); void 0;\`);
      await evaluate('window.__b5FlushCommit()');
      const zhCheck = await evaluate(\`({
        title: document.querySelector('.wcu-title-row h2')?.textContent || '',
        sections: [...document.querySelectorAll('[data-wincu-settings] > section')].map((s) => s.getAttribute('aria-labelledby')),
        presetsBars: document.querySelectorAll('[data-wincu-presets]').length,
        presetCount: document.querySelectorAll('[data-wincu-preset]').length,
        densityCount: document.querySelectorAll('[data-wincu-density]').length,
        titleLogoImg: document.querySelectorAll('.wcu-title-row h2 img').length,
        hasDensityAttr: Boolean(document.querySelector('[data-wincu-settings]')?.hasAttribute('data-density')),
      })\`);
      assert.equal(zhCheck.title, '电脑操控', 'zh Settings title must render');
      assert.equal(zhCheck.sections.length, 6, 'Settings must keep exact 6 top-level <section> cards in zh');
      assert.equal(zhCheck.presetsBars, 0, 'Removed scene presets container must not render in zh');
      assert.equal(zhCheck.presetCount, 0, 'Removed scene preset buttons must not render in zh');
      assert.equal(zhCheck.densityCount, 0, 'Removed density controls must not render in zh');
      assert.equal(zhCheck.titleLogoImg, 0, 'Title must not render cuwinLogo img in zh');
      assert.equal(zhCheck.hasDensityAttr, false, 'Removed data-density attribute must not be present in zh');

      await evaluate(\`window.renderSettings('en'); void 0;\`);
      await evaluate('window.__b5FlushCommit()');
      const enCheck = await evaluate(\`({
        title: document.querySelector('.wcu-title-row h2')?.textContent || '',
        expectedTitle: window.dictionary?.en?.title || '',
        sections: [...document.querySelectorAll('[data-wincu-settings] > section')].map((s) => s.getAttribute('aria-labelledby')),
        sectionTitles: [...document.querySelectorAll('[data-wincu-settings] > section h3')].map((h) => h.textContent || ''),
        presetsBars: document.querySelectorAll('[data-wincu-presets]').length,
        presetCount: document.querySelectorAll('[data-wincu-preset]').length,
        densityCount: document.querySelectorAll('[data-wincu-density]').length,
        titleLogoImg: document.querySelectorAll('.wcu-title-row h2 img').length,
        hasDensityAttr: Boolean(document.querySelector('[data-wincu-settings]')?.hasAttribute('data-density')),
      })\`);
      assert.equal(enCheck.title, enCheck.expectedTitle, 'en Settings title must match en.json');
      assert.equal(enCheck.sections.length, 6, 'Settings must keep exact 6 top-level <section> cards in en');
      assert.equal(enCheck.presetsBars, 0, 'Removed scene presets container must not render in en');
      assert.equal(enCheck.presetCount, 0, 'Removed scene preset buttons must not render in en');
      assert.equal(enCheck.densityCount, 0, 'Removed density controls must not render in en');
      assert.equal(enCheck.titleLogoImg, 0, 'Title must not render cuwinLogo img in en');
      assert.equal(enCheck.hasDensityAttr, false, 'Removed data-density attribute must not be present in en');
      assert.equal(
        enCheck.sectionTitles.some((txt) => /[\\u4e00-\\u9fff]/.test(txt)),
        false,
        'English Settings headings must contain zero CJK leak: ' + JSON.stringify(enCheck.sectionTitles),
      );

      await evaluate(\`window.renderSettings('zh'); void 0;\`);
      await evaluate('window.__b5FlushCommit()');
      opsCount += 1;
      const zhEnMs = performance.now() - tZhEn;
      await recordTelemetry('flow1_settings_zh_en', zhEnMs, opsCount, { round });

      // R3-06 Race Guard: rapid custom browser path switching under real out-of-order HTTP latency
      const tRace = performance.now();
      const beforeCustomStats = (await benchGet('/__bench/stats')).data;
      await evaluate(\`window.setSelectVal(document.getElementById('wincu-page-browserApp'), 'custom'); void 0;\`);
      await until(\`Boolean(document.getElementById('wincu-page-browserPath')) && window.snapshot.value.browserApp === 'custom'\`, 'custom-browser-selected');
      await until(\`document.querySelector('[data-wincu-extension-state]')?.getAttribute('data-wincu-extension-state') !== 'extensionChecking'\`, 'custom-browser-initial-ext-settled');

      // Ensure the GET triggered by switching browserApp -> 'custom' has completely finished before arming latency
      {
        const waitCustomDone = Date.now() + 5000;
        while (Date.now() < waitCustomDone) {
          const s = (await benchGet('/__bench/stats')).data;
          if (s.extensionGetCompleted >= beforeCustomStats.extensionGetStarted + 1 && s.extensionGetCompleted === s.extensionGetStarted) {
            break;
          }
          await new Promise((r) => setTimeout(r, 15));
        }
      }

      const beforeStats = (await benchGet('/__bench/stats')).data;
      await benchPost('/__bench/ext-latency', { delaysMs: [240, 15] });

      const pathA = 'C:\\\\Bench\\\\R' + round + '\\\\SlowBrowserA\\\\chrome.exe';
      const pathB = 'C:\\\\Bench\\\\R' + round + '\\\\FastBrowserB\\\\chrome.exe';

      // Trigger Slow GET #1 (Path A): flush React 18 typed state before pressing Enter
      await evaluate(\`(() => {
        const inp = document.getElementById('wincu-page-browserPath');
        window.setInputVal(inp, \${JSON.stringify(pathA)});
      })()\`);
      await evaluate('window.__b5FlushCommit()');
      await evaluate(\`(() => {
        const inp = document.getElementById('wincu-page-browserPath');
        inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
      })()\`);
      await until(\`window.snapshot.value.browserPath === \${JSON.stringify(pathA)}\`, 'pathA-committed');

      // Wait until GET #1 has definitely entered the server (sleeping inside 240ms delay)
      const waitGet1Start = Date.now() + 5000;
      while (Date.now() < waitGet1Start) {
        const s = (await benchGet('/__bench/stats')).data;
        if (s.extensionGetStarted >= beforeStats.extensionGetStarted + 1) break;
        await new Promise((r) => setTimeout(r, 10));
      }

      // Immediately trigger Fast GET #2 (Path B) while GET #1 is still in flight on TCP
      await evaluate(\`(() => {
        const inp = document.getElementById('wincu-page-browserPath');
        window.setInputVal(inp, \${JSON.stringify(pathB)});
      })()\`);
      await evaluate('window.__b5FlushCommit()');
      await evaluate(\`(() => {
        const inp = document.getElementById('wincu-page-browserPath');
        inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
      })()\`);
      await until(\`window.snapshot.value.browserPath === \${JSON.stringify(pathB)}\`, 'pathB-committed');

      // Wait until BOTH real HTTP GET responses have completed over TCP
      const waitBothDone = Date.now() + 10000;
      let afterStats = null;
      while (Date.now() < waitBothDone) {
        afterStats = (await benchGet('/__bench/stats')).data;
        if (afterStats.extensionGetCompleted >= beforeStats.extensionGetCompleted + 2) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(
        afterStats && afterStats.extensionGetCompleted >= beforeStats.extensionGetCompleted + 2,
        'Both slow and fast /api/browser-extension GET requests must complete',
      );
      await benchPost('/__bench/ext-latency', { delaysMs: [] });
      await evaluate('window.__b5FlushCommit()');

      const recentCompletions = (afterStats.extensionCompletionOrder || []).slice(-2);
      const outOfOrderObserved = recentCompletions.length === 2 && recentCompletions[0].reqId > recentCompletions[1].reqId;
      assert.equal(
        outOfOrderObserved,
        true,
        'Expected fast Path B GET to complete before slow Path A GET: ' + JSON.stringify(recentCompletions),
      );

      const postRaceUi = await evaluate(\`({
        inputValue: document.getElementById('wincu-page-browserPath')?.value || '',
        snapshotPath: window.snapshot.value.browserPath || '',
        extState: document.querySelector('[data-wincu-extension-state]')?.getAttribute('data-wincu-extension-state') || '',
        syncing: Boolean(document.querySelector('[data-wincu-extension-syncing="true"]')),
        failed: Boolean(document.querySelector('[data-wincu-extension-stale="failed"]')),
      })\`);
      assert.equal(postRaceUi.inputValue, pathB, 'Stale slow GET must never revert custom browser path input');
      assert.equal(postRaceUi.snapshotPath, pathB, 'Snapshot browserPath must remain on Path B');
      assert.notEqual(postRaceUi.extState, 'extensionChecking', 'Extension state must not deadlock in checking state');
      assert.equal(postRaceUi.syncing, false, 'Extension install action must not remain deadlocked syncing');
      assert.equal(postRaceUi.failed, false, 'Out-of-order stale GET must not mark current key failed');

      // Reset browserApp back to default and let follow-up extension/doctor refreshes settle cleanly
      const beforeRestoreStats = (await benchGet('/__bench/stats')).data;
      await evaluate(\`window.setSelectVal(document.getElementById('wincu-page-browserApp'), 'default'); void 0;\`);
      await until(\`window.snapshot.value.browserApp === 'default'\`, 'restore-browserApp-default');
      {
        const waitRestoreDone = Date.now() + 5000;
        while (Date.now() < waitRestoreDone) {
          const s = (await benchGet('/__bench/stats')).data;
          if (s.extensionGetCompleted >= beforeRestoreStats.extensionGetStarted + 1 && s.extensionGetCompleted === s.extensionGetStarted) {
            break;
          }
          await new Promise((r) => setTimeout(r, 15));
        }
      }

      opsCount += 1;
      const raceMs = performance.now() - tRace;
      await recordTelemetry('flow1_r306_race_guard', raceMs, opsCount, { round, outOfOrderObserved });

      roundReport.flow1 = {
        passed: true,
        sectionsCount: 6,
        zhTitle: zhCheck.title,
        enTitle: enCheck.title,
        outOfOrderObserved,
        zhEnMs: Number(zhEnMs.toFixed(2)),
        raceMs: Number(raceMs.toFixed(2)),
      };
    }

    // =========================================================================
    // FLOW 2: Doctor 4-Layer Real HTTP Probe + Real Fix Action Convergence
    // =========================================================================
    {
      const beforeDocStats = (await benchGet('/__bench/stats')).data;
      // Wait for any 60ms configKey-debounced Doctor refresh from Flow 1 to settle before clicking recheck
      await new Promise((r) => setTimeout(r, 90));
      await until(
        \`Boolean(document.querySelector('[data-wincu-doctor-recheck]')) && !document.querySelector('[data-wincu-doctor-recheck]').disabled\`,
        'doctor-recheck-enabled',
      );
      await benchPost('/__bench/doctor-inject-stale', { round });

      const tProbe = performance.now();
      await evaluate(\`document.querySelector('[data-wincu-doctor-recheck]').click(); void 0;\`);
      await until(\`document.querySelector('[data-wincu-doctor]')?.getAttribute('data-wincu-doctor') === 'error'\`, 'doctor-issue');
      await evaluate(\`document.querySelector('[data-wincu-doctor-toggle][aria-expanded="false"]')?.click(); void 0;\`);
      await until(
        \`document.querySelector('[data-wincu-doctor]')?.getAttribute('data-wincu-doctor') === 'error' &&
         document.querySelectorAll('[data-wincu-doctor-layer]').length === 4 &&
         document.querySelector('[data-wincu-doctor-layer="desktop_backend"]')?.getAttribute('data-status') === 'error' &&
         document.querySelector('[data-wincu-doctor-layer="target_probe"]')?.getAttribute('data-status') === 'error' &&
         Boolean(document.querySelector('[data-wincu-doctor-fix="evict_dead_browser"]'))\`,
        'doctor-4-layer-error-rendered',
      );
      const layerIds = await evaluate(\`[...document.querySelectorAll('[data-wincu-doctor-layer]')].map((el) => el.getAttribute('data-wincu-doctor-layer'))\`);
      assert.deepEqual(
        layerIds,
        ['desktop_backend', 'extension_pipe', 'extension_connection', 'target_probe'],
        'Doctor must render all 4 layers in order',
      );
      opsCount += 1;
      const probeMs = performance.now() - tProbe;
      await recordTelemetry('flow2_doctor_probe', probeMs, opsCount, { round });

      const tFix = performance.now();
      await evaluate(\`document.querySelector('[data-wincu-doctor-fix="evict_dead_browser"]').click(); void 0;\`);
      await until(
        \`document.querySelector('[data-wincu-doctor]')?.getAttribute('data-wincu-doctor') !== 'error' &&
         document.querySelector('[data-wincu-doctor-layer="desktop_backend"], [data-wincu-doctor-pill="desktop_backend"]')?.getAttribute('data-status') === 'ok' &&
         document.querySelector('[data-wincu-doctor-layer="target_probe"], [data-wincu-doctor-pill="target_probe"]')?.getAttribute('data-status') === 'ok' &&
         !document.querySelector('[data-wincu-doctor-fix="evict_dead_browser"]') &&
         !document.querySelector('[data-wincu-doctor-error]')\`,
        'doctor-fix-converged',
      );
      const afterDocStats = (await benchGet('/__bench/stats')).data;
      assert.ok(
        afterDocStats.bridgeRestartCount > beforeDocStats.bridgeRestartCount,
        'evict_dead_browser fix must trigger real bridge restart',
      );
      assert.equal(afterDocStats.evictDeadBrowserFileExists, true, 'evict-dead-browser.json must be atomically persisted in controlDir');
      opsCount += 1;
      const fixMs = performance.now() - tFix;
      await recordTelemetry('flow2_doctor_fix_converge', fixMs, opsCount, { round });

      roundReport.flow2 = {
        passed: true,
        layersRendered: layerIds,
        fixAction: 'evict_dead_browser',
        bridgeRestartsTotal: afterDocStats.bridgeRestartCount,
        probeMs: Number(probeMs.toFixed(2)),
        fixMs: Number(fixMs.toFixed(2)),
      };
    }

    // =========================================================================
    // FLOW 3: Handoff Dock Live SSE Stream + Pause/PrivacyCurtain + 409 CAS + Resume
    // =========================================================================
    {
      const beforeSseStats = (await benchGet('/__bench/stats')).data;
      assert.ok(beforeSseStats.activeSseClients >= 1, 'Live SSE client must stay connected to /api/handoff/stream');

      // Mutate real HandoffStore on server via /wincu pause -> pushes live SSE event to Electron
      const tSse = performance.now();
      const pauseRes = await benchPost('/__bench/handoff-pause', {
        round,
        sessionId,
        instruction: 'Bench B5 round ' + round + ' manual takeover check',
      });
      assert.equal(pauseRes.ok, true, 'Server-side /wincu pause must succeed');

      await until(
        \`Boolean(document.querySelector('[data-wincu-handoff-dock] [data-wincu-handoff]')) &&
         document.querySelector('[data-wincu-handoff-dock] [data-wincu-handoff]')?.getAttribute('data-state') === 'awaiting_human' &&
         document.querySelector('[data-wincu-handoff-dock] [data-wincu-handoff-privacy]')?.getAttribute('data-wincu-handoff-privacy') === 'on' &&
         document.querySelector('[data-wincu-handoff-dock]').hidden === false\`,
        'handoff-dock-live-sse-pause',
      );
      opsCount += 1;
      const ssePushMs = performance.now() - tSse;
      await recordTelemetry('flow3_handoff_sse_push', ssePushMs, opsCount, { round });

      const afterPauseStats = (await benchGet('/__bench/stats')).data;
      assert.ok(
        afterPauseStats.sseFramesPushed > beforeSseStats.sseFramesPushed,
        'Server must have pushed a live SSE frame over /api/handoff/stream',
      );
      assert.equal(
        afterPauseStats.handoffGetCount,
        beforeSseStats.handoffGetCount,
        'Live HandoffDock update must arrive over SSE without fallback GET polling',
      );

      const activeHandoff = await evaluate(\`({
        handoffId: document.querySelector('[data-wincu-handoff-dock] [data-wincu-handoff]')?.getAttribute('data-wincu-handoff') || '',
        revision: window.__wcuTestHooks?.handoffClientStore?.getSnapshot()?.active?.revision ?? null,
        privacyCurtain: window.__wcuTestHooks?.handoffClientStore?.getSnapshot()?.privacyCurtain === true,
      })\`);
      assert.ok(activeHandoff.handoffId.startsWith('hf_'), 'Active handoffId must be rendered in dock');
      assert.ok(Number.isInteger(activeHandoff.revision) && activeHandoff.revision > 0, 'Active revision must be positive integer');
      assert.equal(activeHandoff.privacyCurtain, true, 'privacyCurtain must be active during pause');

      // 409 CAS check: stale revision === 0 against live /api/handoff must return 409 STALE_REVISION
      const tCas = performance.now();
      const casProbe = await benchPost('/__bench/handoff-cas-probe', {
        handoffId: activeHandoff.handoffId,
        staleRevision: 0,
        sessionId,
      });
      assert.equal(casProbe.ok, true);
      assert.equal(casProbe.data.status, 409, 'Stale revision CAS must return HTTP 409');
      assert.equal(casProbe.data.body?.error, 'STALE_REVISION', 'Stale revision CAS must return STALE_REVISION');
      opsCount += 1;
      const casMs = performance.now() - tCas;
      await recordTelemetry('flow3_handoff_409_cas', casMs, opsCount, { round });

      // Send resume from real HandoffDock UI button -> real POST /api/handoff
      await evaluate("(() => {\\n      window.verifyAdds = 0;\\n      window.stopObserver?.disconnect();\\n      window.stopObserver=new MutationObserver((rs)=>{\\n        for(const m of rs) for (const n of m.addedNodes)\\n          if(n.matches?.('.wcu-verify-stop') || n.querySelector?.('.wcu-verify-stop')) window.verifyAdds++;\\n      });\\n      window.stopObserver.observe(document.querySelector('#composer'),{childList:true,subtree:true});\\n    })()"); 
      const tResume = performance.now();
      await evaluate(\`document.querySelector('[data-wincu-handoff-dock] [data-wincu-handoff-action="complete"]').click(); void 0;\`);
      await until(
        \`!document.querySelector('[data-wincu-handoff-dock] [data-wincu-handoff]')\`,
        'handoff-dock-resumed-cleared',
      );
      opsCount += 1;
      const resumeMs = performance.now() - tResume;
      await recordTelemetry('flow3_handoff_resume_post', resumeMs, opsCount, { round });

      // Verify server state converged to resuming_verify with privacyCurtain false, then reset to idle
      const serverSnapRes = await evaluate(\`
        window.fetch('/dsh-computer-use-win/api/handoff', { headers: { 'x-wcu-request': '1' } })
          .then((r) => r.json())
      \`);
      assert.equal(serverSnapRes.state, 'resuming_verify', 'UI resume POST must transition HandoffStore to resuming_verify');
      assert.equal(serverSnapRes.privacyCurtain, false, 'privacyCurtain must lift after UI resume');

      assert.equal(serverSnapRes.current.sessionId,sessionId);
      assert.equal(serverSnapRes.current.turn,round);
      if (round===1) {
        const done = await benchPost('/__bench/observed',{});
        assert.equal(done.ok,true);
        await until("window.__wcuTestHooks.handoffClientStore.getSnapshot().state==='idle'",'brief verification settled');
        await new Promise(done => setTimeout(done,1720));
        assert.equal(await evaluate('window.verifyAdds'),0,'no Stop flash on quick verification');
      } else {
        await until("document.querySelector('#composer .wcu-verify-stop button')",'verification takes longer than expected, show Stop');
        assert.equal(await evaluate('window.verifyAdds'),1);
        if (round===2) {
          await evaluate("window.renderComposer('zh','another-session'); void 0;");
          await until("!document.querySelector('.wcu-verify-stop')",'verification hidden in other session');
          await new Promise(done=>setTimeout(done,1720));
          assert.equal(await evaluate('window.verifyAdds'),1,'stop remains hidden for another session');
          await evaluate("window.renderComposer('zh'); void 0;");
          await until("document.querySelector('.wcu-verify-stop button')",'verification available again in owner');
        } else {
          const next=await benchPost('/__bench/advance',{});assert.ok(next.ok);
        }
        await evaluate("(() => {const item=document.querySelector('.wcu-verify-stop button'); item.click(); item.click();})()"); 
        await until("window.__wcuTestHooks.handoffClientStore.getSnapshot().state==='idle' && !document.querySelector('.wcu-verify-stop')",'server acknowledged scoped stop');
      }
      const stoppedByButton = (await benchGet('/__bench/stats')).data.stopped;
      assert.deepEqual(stoppedByButton, round===2 ? [['current','user',true]] : []);
      roundReport.verification = {round, insertions:await evaluate('window.verifyAdds'),cancelled:stoppedByButton.length};
      
      roundReport.flow3 = {
        passed: true,
        handoffId: activeHandoff.handoffId,
        sseDeliveredWithoutPolling: true,
        cas409Verified: true,
        ssePushMs: Number(ssePushMs.toFixed(2)),
        casMs: Number(casMs.toFixed(2)),
        resumeMs: Number(resumeMs.toFixed(2)),
      };
    }

    // =========================================================================
    // FLOW 4: Workflows CRUD (alias edit) + WorkflowRunDialog + Ctrl+Shift+K / Composer
    // =========================================================================
    {
      const tAlias = performance.now();
      const alreadyOpen = await evaluate(\`Boolean(document.querySelector('[data-wincu-notes]'))\`);
      if (!alreadyOpen) {
        await until(\`Boolean(document.querySelector('[data-wincu-learned-view]'))\`, 'learned-view-btn');
        await evaluate(\`document.querySelector('[data-wincu-learned-view]').click(); void 0;\`);
      }
      await until(
        \`Boolean(document.querySelector('[data-wincu-workflow=\${JSON.stringify(workflowName)}]')) &&
         Boolean(document.querySelector('[data-wincu-recipes]'))\`,
        'workflows-and-recipes-loaded',
      );

      // Edit workflow alias over real HTTP POST /api/experience (flush React 18 state before clicking Save)
      const newAlias = '财务导出R' + round;
      await evaluate(\`document.querySelector('[data-wincu-workflow-alias=\${JSON.stringify(workflowName)}]').click(); void 0;\`);
      await until(\`Boolean(document.querySelector('[data-wincu-workflow-alias-editor=\${JSON.stringify(workflowName)}] input'))\`, 'alias-editor-open');
      await evaluate(\`(() => {
        const inp = document.querySelector('[data-wincu-workflow-alias-editor=\${JSON.stringify(workflowName)}] input');
        window.setInputVal(inp, \${JSON.stringify('月报, ' + newAlias)});
      })()\`);
      await evaluate('window.__b5FlushCommit()');
      await evaluate(\`document.querySelector('[data-wincu-workflow-alias-save=\${JSON.stringify(workflowName)}]').click(); void 0;\`);
      await until(
        \`!document.querySelector('[data-wincu-workflow-alias-editor=\${JSON.stringify(workflowName)}]') &&
         (document.querySelector('[data-wincu-workflow=\${JSON.stringify(workflowName)}]')?.textContent || '').includes(\${JSON.stringify(newAlias)})\`,
        'workflow-alias-persisted',
      );

      // Filter search box on workflows list
      await evaluate(\`window.setInputVal(document.querySelector('[data-wincu-wf-search]'), \${JSON.stringify(newAlias)}); void 0;\`);
      await until(\`document.querySelectorAll('[data-wincu-workflow]').length === 1\`, 'wf-search-match');
      await evaluate(\`window.setInputVal(document.querySelector('[data-wincu-wf-search]'), '__NO_MATCH_B5__'); void 0;\`);
      await until(\`document.querySelectorAll('[data-wincu-workflow]').length === 0\`, 'wf-search-empty');
      await evaluate(\`window.setInputVal(document.querySelector('[data-wincu-wf-search]'), ''); void 0;\`);
      await until(\`document.querySelectorAll('[data-wincu-workflow]').length === 1\`, 'wf-search-restored');

      opsCount += 1;
      const aliasMs = performance.now() - tAlias;
      await recordTelemetry('flow4_workflows_alias_edit', aliasMs, opsCount, { round, newAlias });

      // Open WorkflowRunDialog -> real GET /api/workflows?op=detail -> mint valuesRef over real POST /api/workflows
      const tRunDlg = performance.now();
      const paramValue = '2026-Q4-Round' + round;
      await evaluate(\`document.querySelector('[data-wincu-workflow-run=\${JSON.stringify(workflowName)}]').click(); void 0;\`);
      await until(
        \`Boolean(document.querySelector('dialog[data-wincu-wf-run-dialog=\${JSON.stringify(workflowName)}]')) &&
         Boolean(document.querySelector('[data-wincu-wf-param="report_period"]'))\`,
        'workflow-run-dialog-ready',
      );
      await evaluate(\`(() => {
        const p = document.querySelector('[data-wincu-wf-param="report_period"]');
        window.setInputVal(p, \${JSON.stringify(paramValue)});
      })()\`);
      await evaluate('window.__b5FlushCommit()');
      await evaluate(\`document.querySelector('[data-wincu-wf-mint]').click(); void 0;\`);
      await until(\`Boolean(document.querySelector('[data-wincu-wf-issued]')) && Boolean(document.querySelector('[data-wincu-wf-trigger-prompt]'))\`, 'valuesref-minted');
      const minted = await evaluate(\`({
        valuesRef: document.querySelector('[data-wincu-wf-issued]')?.getAttribute('data-wincu-wf-issued') || '',
        promptText: document.querySelector('[data-wincu-wf-trigger-prompt]')?.textContent || '',
      })\`);
      assert.ok(minted.valuesRef.length > 0, 'WorkflowRunDialog must mint non-empty valuesRef');
      assert.ok(minted.promptText.includes(minted.valuesRef), 'Trigger prompt must reference minted valuesRef');
      assert.equal(minted.promptText.includes(paramValue), false, 'Zero-plaintext guarantee: trigger prompt must not leak raw parameter value');

      // Close WorkflowRunDialog cleanly
      await evaluate(\`(() => {
        const dlg = document.querySelector('dialog[data-wincu-wf-run-dialog]');
        const closeBtn = dlg?.querySelector(':scope > .wcu-dialog-actions > button:first-child');
        if (closeBtn) closeBtn.click();
        else if (dlg && typeof dlg.close === 'function') dlg.close();
      })()\`);
      await until(\`!document.querySelector('dialog[data-wincu-wf-run-dialog]')\`, 'workflow-run-dialog-closed');

      // Fold Learned panel so subsequent rounds exercise full open + reload cycle
      await evaluate(\`document.querySelector('[data-wincu-notes-fold]')?.click(); void 0;\`);
      await until(\`!document.querySelector('[data-wincu-notes]')\`, 'learned-panel-folded');

      opsCount += 1;
      const runDlgMs = performance.now() - tRunDlg;
      await recordTelemetry('flow4_workflow_run_dialog_mint', runDlgMs, opsCount, { round, valuesRef: minted.valuesRef });

      // Probe Ctrl+Shift+K quick command palette (if present) + exercise ComposerToggle quick menu, Escape close & /api/session-tools
      const tPalette = performance.now();
      const paletteSel = 'dialog[data-wincu-cmd-palette="true"], [data-wincu-cmd-palette="true"], [data-wincu-palette], [data-wincu-command-palette]';
      await evaluate(\`
        window.dispatchEvent(new KeyboardEvent('keydown', {
          key: 'K',
          code: 'KeyK',
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }));
        void 0;
      \`);
      await evaluate('window.__b5FlushCommit()');
      await new Promise((r) => setTimeout(r, 80));
      const palettePresent = await evaluate(\`Boolean(document.querySelector(\${JSON.stringify(paletteSel)}))\`);
      let paletteClosedOnEsc = null;
      let paletteFilteredDoctor = null;
      if (palettePresent) {
        await until(\`Boolean(document.querySelector('[data-wincu-cmd-palette-input="true"], [data-wincu-palette] input, [data-wincu-command-palette] input'))\`, 'ctrl-shift-k-palette-input');
        const beforeFilterCount = await evaluate(\`document.querySelectorAll('[data-wincu-cmd-item]').length\`);
        await evaluate(\`(() => {
          const inp = document.querySelector('[data-wincu-cmd-palette-input="true"], [data-wincu-palette] input, [data-wincu-command-palette] input');
          window.setInputVal(inp, 'doctor');
        })()\`);
        await evaluate('window.__b5FlushCommit()');
        await until(
          \`Boolean(document.querySelector('[data-wincu-cmd-item="run-doctor"]')) || document.querySelectorAll('[data-wincu-cmd-item]').length >= 1\`,
          'ctrl-shift-k-palette-filtered',
        );
        const afterFilterInfo = await evaluate(\`({
          hasRunDoctor: Boolean(document.querySelector('[data-wincu-cmd-item="run-doctor"]')),
          count: document.querySelectorAll('[data-wincu-cmd-item]').length,
        })\`);
        paletteFilteredDoctor = afterFilterInfo.hasRunDoctor && (beforeFilterCount === 0 || afterFilterInfo.count <= beforeFilterCount);
        assert.equal(paletteFilteredDoctor, true, 'QuickCommandPalette filter("doctor") must match run-doctor item');

        await evaluate(\`(() => {
          const inp = document.querySelector('[data-wincu-cmd-palette-input="true"], [data-wincu-palette] input, [data-wincu-command-palette] input');
          if (inp) {
            inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
          }
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
        })()\`);
        await until(\`!document.querySelector(\${JSON.stringify(paletteSel)})\`, 'ctrl-shift-k-palette-esc-closed');
        paletteClosedOnEsc = true;
      }

      // ComposerToggle quick menu open -> Escape close -> quick workflows dialog -> session-tools POST toggle
      await evaluate(\`document.querySelector('[data-wincu-composer-toggle]').click(); void 0;\`);
      await until(\`Boolean(document.querySelector('.wcu-composer-menu'))\`, 'composer-menu-opened');
      await evaluate(\`
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
        void 0;
      \`);
      await until(\`!document.querySelector('.wcu-composer-menu')\`, 'composer-menu-esc-closed');

      await evaluate(\`document.querySelector('[data-wincu-composer-toggle]').click(); void 0;\`);
      await until(\`Boolean(document.querySelector('[data-wincu-composer-action="workflows"]'))\`, 'composer-menu-reopened');
      await evaluate(\`document.querySelector('[data-wincu-composer-action="workflows"]').click(); void 0;\`);
      await until(
        \`Boolean(document.querySelector('dialog[data-wincu-composer-workflows-dialog]')) &&
         Boolean(document.querySelector('[data-wincu-composer-pick-wf=\${JSON.stringify(workflowName)}]'))\`,
        'composer-quick-workflows-loaded',
      );
      await evaluate(\`document.querySelector('dialog[data-wincu-composer-workflows-dialog] [data-wincu-dialog-close]').click(); void 0;\`);
      await until(\`!document.querySelector('dialog[data-wincu-composer-workflows-dialog]')\`, 'composer-quick-workflows-closed');

      // Exercise real POST /api/session-tools toggle off -> on
      await evaluate("document.querySelector('[data-wincu-composer-toggle]').click()");
      await until("!!document.querySelector('[data-wincu-composer-master]')", "composer-menu-ready");
      await evaluate(\`document.querySelector('[data-wincu-composer-master]').click(); void 0;\`);
      await until(\`document.querySelector('[data-wincu-composer-toggle]')?.getAttribute('data-wincu-composer-toggle') === 'off' && !document.querySelector('[data-wincu-composer-toggle]').disabled\`, 'session-tools-off');
      await evaluate(\`document.querySelector('[data-wincu-composer-master]').click(); void 0;\`);
      await until(\`document.querySelector('[data-wincu-composer-toggle]')?.getAttribute('data-wincu-composer-toggle') === 'on' && !document.querySelector('[data-wincu-composer-toggle]').disabled\`, 'session-tools-on');

      opsCount += 1;
      await evaluate("document.querySelector('[data-wincu-composer-toggle]').click()");
      const paletteMs = performance.now() - tPalette;
      await recordTelemetry('flow4_palette_and_composer', paletteMs, opsCount, { round, palettePresent });

      roundReport.flow4 = {
        passed: true,
        aliasSaved: newAlias,
        valuesRefMinted: true,
        ctrlShiftKPalettePresent: palettePresent,
        ctrlShiftKPaletteFilteredDoctor: paletteFilteredDoctor,
        ctrlShiftKPaletteClosedOnEsc: paletteClosedOnEsc,
        composerQuickMenuEscVerified: true,
        sessionToolsRoundTripVerified: true,
        aliasMs: Number(aliasMs.toFixed(2)),
        runDlgMs: Number(runDlgMs.toFixed(2)),
        paletteMs: Number(paletteMs.toFixed(2)),
      };
    }

    // =========================================================================
    // FLOW 5: Offline Turn Report Real HTTP Export + Redacted HTML Verification
    // =========================================================================
    {
      const tReport = performance.now();
      await evaluate(\`window.renderSeries(\${round}, 'zh'); void 0;\`);
      await until(\`Boolean(document.querySelector('[data-wincu-turn-report="idle"]'))\`, 'series-row-rendered');
      await evaluate(\`document.querySelector('[data-wincu-turn-report]').click(); void 0;\`);
      await until(
        \`Boolean(document.querySelector('[data-wincu-turn-report-status="saved"]')) &&
         Boolean(document.querySelector('[data-wincu-turn-report-download]'))\`,
        'series-turn-report-saved',
      );

      // Also fetch /api/turn-report directly from renderer via real window.fetch to inspect returned HTML payload
      const directReportPayload = {
        title: 'B5 Offline Report Round ' + round,
        format: 'html',
        saveToDisk: true,
        openAfterSave: false,
        calls: [
          {
            id: 'direct-1',
            name: 'mcp__wincu__windows_computer_use_snapshot',
            args: JSON.stringify({ browserTab: 't1', url: 'https://erp.example.test/pay?token=secretTok999B5' }),
            seq: 1,
            status: 'completed',
            verification: 'observed',
          },
          {
            id: 'direct-2',
            name: 'mcp__wincu__windows_computer_use_type_text',
            args: JSON.stringify({
              text: 'password=SuperSecretB5Pass Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJiNSJ9.secretSig999B5 ' + secretDocPath,
            }),
            seq: 2,
            status: 'completed',
            verification: 'observed',
          },
        ],
      };
      const directRes = await evaluate(\`
        window.fetch('/dsh-computer-use-win/api/turn-report', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
          body: \${JSON.stringify(JSON.stringify(directReportPayload))},
        }).then(async (r) => ({ status: r.status, ok: r.ok, data: await r.json() }))
      \`);
      assert.equal(directRes.status, 200, 'POST /api/turn-report must return HTTP 200');
      assert.equal(directRes.data?.ok, true);
      assert.equal(directRes.data?.format, 'html');
      assert.equal(directRes.data?.stepCount, 2);

      const html = String(directRes.data?.html || '');
      assert.ok(html.startsWith('<!DOCTYPE html>'), 'Turn report payload must be valid HTML document');
      assert.ok(html.includes(expectedReportCsp), 'Turn report HTML must carry strict zero-script offline CSP');
      assert.equal(/<script\\b/i.test(html), false, 'Turn report HTML must contain zero <script> tags');
      assert.equal(/\\son(?:click|load|error|mouseover|focus|input|submit)\\s*=/i.test(html), false, 'Turn report HTML must contain zero inline JS event handlers');
      assert.equal(/(?:src|href)\\s*=\\s*["']https?:\\/\\//i.test(html), false, 'Turn report HTML must contain zero external http(s) asset links');
      for (const secret of ['SuperSecretB5Pass', 'secretSig999B5', 'secretTok999B5', 'AliceHiddenB5']) {
        assert.equal(html.includes(secret), false, 'Turn report HTML must redact planted secret: ' + secret);
      }
      assert.ok(directRes.data.filePath && fs.existsSync(directRes.data.filePath), 'Saved turn report HTML file must exist on disk');

      opsCount += 1;
      const reportMs = performance.now() - tReport;
      await recordTelemetry('flow5_turn_report_export', reportMs, opsCount, { round, bytes: html.length });

      roundReport.flow5 = {
        passed: true,
        stepCount: directRes.data.stepCount,
        htmlBytes: html.length,
        redactionVerified: true,
        cspVerified: true,
        savedFileName: directRes.data.fileName,
        reportMs: Number(reportMs.toFixed(2)),
      };
    }

    await syncRendererErrors();
    assert.equal(consoleErrors.length, 0, 'Zero console errors required after round ' + round + ': ' + JSON.stringify(consoleErrors));
    assert.equal(pageErrors.length, 0, 'Zero page errors required after round ' + round + ': ' + JSON.stringify(pageErrors));

    flowSummaries.push(roundReport);
  }

  // Clean renderer teardown (abort live SSE stream & unmount React roots before exiting)
  await evaluate(\`
    try {
      for (const fn of window.__b5CtxCleanups || []) {
        try { fn(); } catch {}
      }
      window.settingsRoot?.unmount?.();
      window.composerRoot?.unmount?.();
      window.seriesRoot?.unmount?.();
    } catch {}
    void 0;
  \`).catch(() => {});

  await syncRendererErrors();
  try { win.destroy(); } catch {}

  const finalPayload = {
    ok: consoleErrors.length === 0 && pageErrors.length === 0,
    nativeTransportIntact,
    roundsCompleted: flowSummaries.length,
    totalOps: opsCount,
    consoleErrorsCount: consoleErrors.length,
    pageErrorsCount: pageErrors.length,
    consoleErrors,
    pageErrors,
    rounds: flowSummaries,
  };
  process.stdout.write('__B5_RESULT__:' + JSON.stringify(finalPayload) + '\\n');
}

app.whenReady()
  .then(main)
  .then(() => { app.exit(0); })
  .catch((err) => {
    process.stderr.write((err?.stack || err?.message || String(err)) + '\\n');
    app.exit(1);
  });
`;
}

async function runBenchmark() {
  const cli = parseCliArgs(process.argv.slice(2));
  const runId = `w6-b5-${Date.now()}`;
  const gitSha = readGitShaSafe();
  const benchToken = randomBytes(16).toString('hex');

  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-w6-b5-e2e-'));
  const dshHome = path.join(tempRoot, 'dsh-home');
  const dataRoot = path.join(dshHome, 'dsh-computer-use-win');
  const casesDir = path.join(tempRoot, 'test-cases');
  const expDir = path.join(tempRoot, 'experience');
  const indexFile = path.join(tempRoot, 'learned-index.json');
  const electronRoot = path.join(tempRoot, 'electron');
  const pkgDir = path.join(tempRoot, 'plugin-pkg');
  const junctionPaths = [];

  await mkdir(dataRoot, { recursive: true });
  await mkdir(casesDir, { recursive: true });
  await mkdir(expDir, { recursive: true });
  await mkdir(electronRoot, { recursive: true });

  const prevEnv = {
    DSH_HOME: process.env.DSH_HOME,
    WCU_TEST_CASE_DIR: process.env.WCU_TEST_CASE_DIR,
    WCU_EXPERIENCE_DIR: process.env.WCU_EXPERIENCE_DIR,
    WCU_LEARNED_INDEX_FILE: process.env.WCU_LEARNED_INDEX_FILE,
    WCU_BROWSER_EXTENSION_SETUP: process.env.WCU_BROWSER_EXTENSION_SETUP,
    WCU_IDLE_HIBERNATE_MS: process.env.WCU_IDLE_HIBERNATE_MS,
  };
  process.env.DSH_HOME = dshHome;
  process.env.WCU_TEST_CASE_DIR = casesDir;
  process.env.WCU_EXPERIENCE_DIR = expDir;
  process.env.WCU_LEARNED_INDEX_FILE = indexFile;
  process.env.WCU_BROWSER_EXTENSION_SETUP = '0';
  process.env.WCU_IDLE_HIBERNATE_MS = '0';

  const telemetry = createTelemetrySession({
    runId,
    suiteId: 'bench-b5-electron-live-http-e2e',
    mode: cli.mode,
    gitSha,
    timeseriesPath: cli.timeseriesPath,
  });
  const guard = createProcessGuard({ sampler: telemetry.sampler });

  const pluginCleanups = [];
  const activeSseResponses = new Set();
  let httpServer = null;
  let liveCtrlDir = null;
  let liveStateFile = null;
  let electronChild = null;

  try {
    // 1. Seed real v2 workflow & real experience note in isolated temp stores
    const seedDraft = createDraftObject({
      title: WORKFLOW_NAME,
      expectedOrigin: 'https://erp.example.test',
      expectedRoute: 'https://erp.example.test/reports',
      steps: [
        {
          type: 'navigate',
          urlTemplate: 'https://erp.example.test/reports',
          origin: 'https://erp.example.test',
        },
        {
          type: 'set_value',
          selector: '#report-period',
          inputKey: 'report_period',
          sensitive: false,
          required: true,
        },
        {
          type: 'click',
          selector: '#export-btn',
          textHint: 'Export Report',
          risky: true,
          riskReason: 'interactive_click',
        },
      ],
    });
    await writeDraft(seedDraft, process.env);
    await saveDraftAsWorkflow(
      { draftId: seedDraft.draftId, name: WORKFLOW_NAME, aliases: ['月报'], replace: true },
      process.env,
    );
    await saveNote(
      { key: 'win:notepad', label: 'Notepad', kind: 'window' },
      { text: '保存导出文本前确认 UTF-8 编码。', kind: 'do', source: 'user' },
    );
    await syncLearnedIndex(process.env);

    // 2. Assemble isolated package root for real mcp/dsh-plugin.mjs apply()
    const peerDir = path.join(pkgDir, 'node_modules', '@deepseek-ai');
    const bridgeStubDir = path.join(peerDir, 'dsh-mcp-client');
    await mkdir(bridgeStubDir, { recursive: true });
    const skipFileLog = (src) => {
      const base = path.basename(String(src));
      return !/^FILE_(LOG|INDEX|HISTORY)\./.test(base) && base !== '.file-log.lock';
    };
    await cp(path.join(REPO_ROOT, 'mcp'), path.join(pkgDir, 'mcp'), { recursive: true, filter: skipFileLog });
    await cp(path.join(REPO_ROOT, 'recipes'), path.join(pkgDir, 'recipes'), { recursive: true, filter: skipFileLog });
    await cp(path.join(REPO_ROOT, 'package.json'), path.join(pkgDir, 'package.json'));

    const scriptsLink = path.join(pkgDir, 'scripts');
    await symlink(path.join(REPO_ROOT, 'scripts'), scriptsLink, 'junction');
    junctionPaths.push(scriptsLink);

    for (const peer of ['schemastery', 'cosmokit']) {
      const linkPath = path.join(peerDir, peer);
      await symlink(path.join(REPO_ROOT, 'node_modules', '@deepseek-ai', peer), linkPath, 'junction');
      junctionPaths.push(linkPath);
    }

    await writeFile(
      path.join(bridgeStubDir, 'package.json'),
      JSON.stringify({
        name: '@deepseek-ai/dsh-mcp-client',
        version: '0.2.2-rc.5',
        type: 'module',
        main: './index.mjs',
      }),
      'utf8',
    );
    await writeFile(
      path.join(bridgeStubDir, 'index.mjs'),
      `export function connectionStatusOf() {\n  return { current: () => ({ state: 'connected', toolCount: ${TOOL_NAMES.length} }) };\n}\nexport default function bridge() {}\n`,
      'utf8',
    );

    const adapter = await import(pathToFileURL(path.join(pkgDir, 'mcp', 'dsh-plugin.mjs')).href);

    // 3. Start real loopback Node HTTP server on 127.0.0.1:0
    const routes = new Map();
    const registeredCommands = new Map();
    const hooks = new Map();
    const stopped = [];
    let verifyAgents = [];
    const agentFor = (label, id, turn) => ({ id, session: {id}, phase: {kind:'running', turn},
      cancel(why,opts){ stopped.push([label, why.kind, opts.keepInbox]); } });
    const middleware = () => {
      const mw = (hooks.get('tools/execute') || []).find(fn=>String(fn).includes('classifyResumingVerifyCall'));
      assert.ok(mw,'registered handoff middleware');
      return mw;
    };
    const handoffStateEvents = [];
    const handoffFocusEvents = [];

    const httpMetrics = {
      totalRequests: 0,
      byRoute: {},
      activeSseClients: 0,
      activeSseClientsPeak: 0,
      sseFramesPushed: 0,
      handoffGetCount: 0,
      extensionGetStarted: 0,
      extensionGetCompleted: 0,
      extensionCompletionOrder: [],
      bridgeRestartCount: 0,
    };
    const extensionLatencyQueue = [];
    let extReqSeq = 0;

    const initialSettings = normalizeSettings({
      mode: 'full',
      toolPreset: 'full',
      computerUseEnabled: true,
      browserEnabled: true,
      browserFirst: true,
      browserVisible: true,
      browserExtension: true,
      browserApp: 'default',
      browserPath: '',
      browserSignIn: false,
      browserAttachUser: false,
      desktopTarget: 'quiet',
      indicatorEnabled: true,
      indicatorText: 'DSH 正在控制电脑',
      indicatorPosition: 'top',
      indicatorIdleMs: 800,
      progressOverlayEnabled: true,
      showChatControls: true,
      learningMode: 'explicit',
      updateCheck: false,
      autoUpdate: false,
    });
    let storedCfg = { ...initialSettings };
    let settingsWatchCb = null;
    let currentLocale = 'zh';
    let port = 0;

    const writeHealthyStateFile = (filePath) => {
      if (!filePath) return;
      writeFileSync(
        filePath,
        JSON.stringify({
          pid: process.pid,
          active: 0,
          uiaOk: true,
          screenshotOk: true,
          managedBrowserAlive: true,
          managedBrowserStale: false,
          activeTabs: 2,
          authorizedTabCount: 2,
          updatedAt: Date.now(),
        }),
        'utf8',
      );
    };

    const isBenchAuthorized = (req) => (
      req.headers['x-wcu-request'] === '1' &&
      req.headers['x-wcu-bench-token'] === benchToken &&
      ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(String(req.socket?.remoteAddress || ''))
    );

    const harnessHtml = buildHarnessHtml();

    httpServer = http.createServer(async (req, res) => {
      const parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${port || 80}`);
      const pathname = parsedUrl.pathname;
      const method = String(req.method || 'GET').toUpperCase();

      try {
        if (pathname === '/' && method === 'GET') {
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
          });
          res.end(harnessHtml);
          return;
        }
        if (pathname === '/favicon.ico' && method === 'GET') {
          res.writeHead(204);
          res.end();
          return;
        }

        // Bench control endpoints (authenticated by per-run random token + loopback + x-wcu-request)
        if (pathname.startsWith('/__bench/')) {
          if (!isBenchAuthorized(req)) {
            return sendJson(res, 403, { ok: false, error: 'FORBIDDEN' });
          }
          if (pathname === '/__bench/stats' && method === 'GET') {
            const reportsDir = path.join(dataRoot, 'reports');
            const reportFiles = existsSync(reportsDir) ? await readdir(reportsDir).catch(() => []) : [];
            return sendJson(res, 200, {
              ok: true,
              ...httpMetrics, stopped,
              evictDeadBrowserFileExists: Boolean(liveCtrlDir && existsSync(path.join(liveCtrlDir, 'evict-dead-browser.json'))),
              handoffStateEventsCount: handoffStateEvents.length,
              handoffFocusEventsCount: handoffFocusEvents.length,
              reportFilesCount: reportFiles.length,
            });
          }
          if (pathname === '/__bench/settings-sync' && method === 'POST') {
            const body = await readJsonBody(req);
            if (body?.patch && typeof body.patch === 'object') {
              storedCfg = normalizeSettings({ ...storedCfg, ...body.patch });
              fakeCtx.fiber.entry.options.config = storedCfg;
              if (settingsWatchCb) {
                void Promise.resolve(settingsWatchCb(storedCfg)).catch(() => {});
              }
            }
            return sendJson(res, 200, { ok: true });
          }
          if (pathname === '/__bench/ext-latency' && method === 'POST') {
            const body = await readJsonBody(req);
            extensionLatencyQueue.length = 0;
            if (Array.isArray(body?.delaysMs)) {
              for (const ms of body.delaysMs) {
                const n = Number(ms);
                if (Number.isFinite(n) && n >= 0) extensionLatencyQueue.push(n);
              }
            }
            return sendJson(res, 200, { ok: true, queued: extensionLatencyQueue.length });
          }
          if (pathname === '/__bench/doctor-inject-stale' && method === 'POST') {
            assert.ok(liveStateFile, 'liveStateFile must exist');
            writeFileSync(
              liveStateFile,
              JSON.stringify({
                pid: process.pid,
                active: 0,
                uiaOk: false,
                screenshotOk: true,
                managedBrowserAlive: false,
                managedBrowserStale: true,
                activeTabs: 2,
                updatedAt: Date.now(),
              }),
              'utf8',
            );
            return sendJson(res, 200, { ok: true });
          }
          if (pathname === '/__bench/handoff-pause' && method === 'POST') {
            const body = await readJsonBody(req);
            const round = body.round;
            stopped.length = 0;
            verifyAgents = [agentFor('current',SESSION_ID,round),agentFor('other','another-session',round),
                            agentFor('next',SESSION_ID,round+1)];
            const pending = middleware()({name:'windows_computer_use_invoke',agent:verifyAgents[0],arguments:{}},
              async()=>({handoffSuspend:true,handoff:{ state:'awaiting_human',reason:'confirm_choice',
                whatToDo:{instruction:'Choose whether to keep settings.'} }}));
            pending.catch((err)=>{console.error('HANDOFF middleware failed:',err.name);process.exitCode=1;});
            return sendJson(res,200,{ok:true});
          }
          if (pathname === '/__bench/observed' && method === 'POST') {
            await readJsonBody(req);
            await middleware()({name:'windows_computer_use_accessibility_tree',agent:verifyAgents[0],arguments:{}},
              async()=>({ok:true,content:[{type:'text',text:'{"ok":true,"tree":"Done"}'}]}));
            return sendJson(res,200,{ok:true});
          }
          if (pathname === '/__bench/advance' && method === 'POST') {
            await readJsonBody(req);
            verifyAgents.shift();
            return sendJson(res,200,{ok:true});
          }
          if (pathname === '/__bench/handoff-cas-probe' && method === 'POST') {
            const body = await readJsonBody(req);
            const origin = `http://127.0.0.1:${port}`;
            const casResp = await fetch(`${origin}${HANDOFF_ROUTE}`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-wcu-request': '1',
                origin,
                'sec-fetch-site': 'same-origin',
              },
              body: JSON.stringify({
                op: 'complete',
                handoffId: body.handoffId,
                revision: Number.isInteger(body.staleRevision) ? body.staleRevision : 0,
                source: 'global_dock',
                sessionId: String(body.sessionId || SESSION_ID),
              }),
            });
            const casJson = await casResp.json().catch(() => null);
            return sendJson(res, 200, { ok: true, status: casResp.status, body: casJson });
          }
          if (pathname === '/__bench/handoff-reset' && method === 'POST') {
            const body = await readJsonBody(req);
            const origin = `http://127.0.0.1:${port}`;
            const stopResp = await fetch(`${origin}${HANDOFF_ROUTE}`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-wcu-request': '1',
                origin,
                'sec-fetch-site': 'same-origin',
              },
              body: JSON.stringify({
                op: 'stop',
                ...(body.handoffId ? { handoffId: body.handoffId } : {}),
                source: 'global_dock',
                sessionId: String(body.sessionId || SESSION_ID),
              }),
            });
            const stopJson = await stopResp.json().catch(() => null);
            return sendJson(res, 200, { ok: true, status: stopResp.status, body: stopJson });
          }
          if (pathname === '/__bench/telemetry' && method === 'POST') {
            const body = await readJsonBody(req);
            if (typeof body?.bucket === 'string' && Number.isFinite(Number(body?.durationMs))) {
              telemetry.latencies.record(Number(body.durationMs), body.bucket);
            }
            const ops = Number.isFinite(Number(body?.ops)) ? Number(body.ops) : undefined;
            const excludeElectron = electronChild?.pid ? [electronChild.pid] : [];
            await telemetry.sampleGroup('http_server', [process.pid], { ops, excludePids: excludeElectron });
            if (electronChild?.pid) {
              await telemetry.sampleGroup('electron_tree', [electronChild.pid], { ops });
              await guard.recordDescendants();
            }
            return sendJson(res, 200, { ok: true });
          }
          return sendJson(res, 404, { ok: false, error: 'UNKNOWN_BENCH_ROUTE' });
        }

        // Dispatch directly to ACTUAL route handlers registered by mcp/dsh-plugin.mjs apply()
        const handler = routes.get(pathname);
        if (!handler) {
          return sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
        }

        httpMetrics.totalRequests += 1;
        const routeKey = `${method} ${pathname}`;
        httpMetrics.byRoute[routeKey] = (httpMetrics.byRoute[routeKey] || 0) + 1;

        if (pathname === HANDOFF_ROUTE && method === 'GET') {
          httpMetrics.handoffGetCount += 1;
        }

        // Instrument real SSE stream frame pushes without mutating any payload
        if (pathname === HANDOFF_STREAM_ROUTE && method === 'GET' && req.headers['x-wcu-request'] === '1') {
          activeSseResponses.add(res);
          httpMetrics.activeSseClients = activeSseResponses.size;
          if (httpMetrics.activeSseClients > httpMetrics.activeSseClientsPeak) {
            httpMetrics.activeSseClientsPeak = httpMetrics.activeSseClients;
          }
          const origWrite = res.write.bind(res);
          res.write = (chunk, encoding, cb) => {
            const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? '');
            if (text.includes('event: handoff')) {
              httpMetrics.sseFramesPushed += 1;
            }
            return origWrite(chunk, encoding, cb);
          };
          const onClose = () => {
            activeSseResponses.delete(res);
            httpMetrics.activeSseClients = activeSseResponses.size;
          };
          req.once('close', onClose);
          res.once('close', onClose);
          res.once('finish', onClose);
        }

        // Inject real async TCP latency ONLY when explicitly queued for Flow 1 R3-06 race test,
        // then invoke the REAL dsh-plugin.mjs browser-extension handler untouched.
        if (pathname === BROWSER_EXTENSION_ROUTE && method === 'GET' && req.headers['x-wcu-request'] === '1') {
          const reqId = ++extReqSeq;
          httpMetrics.extensionGetStarted += 1;
          const delayMs = extensionLatencyQueue.length > 0 ? extensionLatencyQueue.shift() : 0;
          if (delayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
          }
          await handler(req, res);
          httpMetrics.extensionGetCompleted += 1;
          httpMetrics.extensionCompletionOrder.push({ reqId, delayMs, completedAt: Date.now() });
          if (httpMetrics.extensionCompletionOrder.length > 32) {
            httpMetrics.extensionCompletionOrder.shift();
          }
          return;
        }

        await handler(req, res);
      } catch (err) {
        if (!res.headersSent && !res.destroyed && !res.writableEnded) {
          sendJson(res, err?.statusCode || 500, { ok: false, error: err?.message || 'INTERNAL_ERROR' });
        }
      }
    });

    await new Promise((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(0, '127.0.0.1', () => {
        httpServer.off('error', reject);
        resolve();
      });
    });
    port = httpServer.address().port;
    const serverUrl = `http://127.0.0.1:${port}`;

    // 4. Mount REAL mcp/dsh-plugin.mjs apply() into the live HTTP server
    const fakeCtx = {
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      tools: {
        schemas: () => TOOL_NAMES.map((name) => ({ name: 'mcp__wincu__windows_computer_use_' + name })),
        getAll: () => TOOL_NAMES.map((name) => ({ name: 'mcp__wincu__windows_computer_use_' + name })),
      },
      fiber: { entry: { options: { id: 'mcp-dsh-computer-use-win', config: storedCfg } } },
      get: (serviceName) => {
        if (serviceName === 'profileContext') return { home: dshHome, dir: dshHome, name: 'desktop' };
        if (serviceName === 'agents') return { list: () => verifyAgents };
        return undefined;
      },
      effect: (fn) => {
        const undo = fn();
        if (typeof undo === 'function') pluginCleanups.push(undo);
      },
      on: (event, fn) => {
        if (!hooks.has(event)) hooks.set(event, []);
        hooks.get(event).push(fn);
        return () => {
          const list = hooks.get(event);
          if (!list) return;
          const idx = list.indexOf(fn);
          if (idx >= 0) list.splice(idx, 1);
        };
      },
      emit: (event, ...args) => {
        for (const fn of [...(hooks.get(event) || [])]) {
          try { fn(...args); } catch {}
        }
      },
      inject: (deps, cb) => {
        if (deps.includes('webServer')) {
          cb({
            logger: fakeCtx.logger,
            get: fakeCtx.get,
            effect: fakeCtx.effect,
            webServer: {
              port,
              register: ({ path: routePath, handler }) => {
                routes.set(routePath, handler);
                return () => routes.delete(routePath);
              },
            },
          });
        } else if (deps.includes('commands')) {
          cb({
            logger: fakeCtx.logger,
            effect: fakeCtx.effect,
            commands: {
              register: (cmd) => {
                registeredCommands.set(cmd.name, cmd);
                return () => registeredCommands.delete(cmd.name);
              },
            },
          });
        } else if (deps.includes('settings')) {
          cb({
            effect: fakeCtx.effect,
            on: () => () => {},
            settings: {
              describe: () => [{ ns: 'locale', value: { preference: currentLocale } }],
              register: (_ns, _schema, _opts) => ({
                get: () => storedCfg,
                update: async (patch) => {
                  storedCfg = normalizeSettings({ ...storedCfg, ...patch });
                  fakeCtx.fiber.entry.options.config = storedCfg;
                  if (settingsWatchCb) {
                    void Promise.resolve(settingsWatchCb(storedCfg)).catch(() => {});
                  }
                },
                watch: (cbFn) => {
                  settingsWatchCb = cbFn;
                  return () => { settingsWatchCb = null; };
                },
              }),
            },
          });
        }
      },
      plugin: (_bridge, options) => {
        httpMetrics.bridgeRestartCount += 1;
        if (options?.env?.WCU_CONTROL_DIR) liveCtrlDir = options.env.WCU_CONTROL_DIR;
        if (options?.env?.WCU_STATE_FILE) {
          liveStateFile = options.env.WCU_STATE_FILE;
          writeHealthyStateFile(liveStateFile);
        }
        const p = Promise.resolve({ ok: true });
        p.dispose = async () => {};
        p.await = async () => {};
        return p;
      },
    };

    fakeCtx.on('wincu/handoff-state', (snap) => { handoffStateEvents.push(snap); });
    fakeCtx.on('wincu/handoff-focus', (payload) => { handoffFocusEvents.push(payload); });

    await adapter.apply(fakeCtx, storedCfg);

    const requiredRoutes = [
      DOCTOR_ROUTE,
      HANDOFF_ROUTE,
      HANDOFF_STREAM_ROUTE,
      TURN_REPORT_ROUTE,
      WORKFLOWS_ROUTE,
      RECIPES_ROUTE,
      BROWSER_EXTENSION_ROUTE,
      SESSION_TOOLS_ROUTE,
      EXPERIENCE_ROUTE,
    ];
    for (const route of requiredRoutes) {
      assert.equal(routes.has(route), true, `dsh-plugin.mjs apply() must register real HTTP route ${route}`);
    }
    assert.ok(liveCtrlDir && existsSync(liveCtrlDir), 'dsh-plugin.mjs apply() must create real controlDir');

    // 5. Real CSRF / trusted-request verification (missing x-wcu-request: 1 MUST return 403)
    const csrfTargets = [
      { method: 'GET', route: DOCTOR_ROUTE },
      { method: 'GET', route: HANDOFF_ROUTE },
      { method: 'GET', route: HANDOFF_STREAM_ROUTE },
      { method: 'GET', route: `${WORKFLOWS_ROUTE}?op=list` },
      { method: 'GET', route: `${RECIPES_ROUTE}?op=list` },
      { method: 'GET', route: BROWSER_EXTENSION_ROUTE },
      { method: 'GET', route: `${SESSION_TOOLS_ROUTE}?sessionId=${SESSION_ID}` },
      { method: 'POST', route: TURN_REPORT_ROUTE, body: '{}' },
    ];
    const csrfResults = [];
    for (const target of csrfTargets) {
      const resp = await fetch(`${serverUrl}${target.route}`, {
        method: target.method,
        ...(target.body ? { headers: { 'content-type': 'application/json' }, body: target.body } : {}),
      });
      await resp.arrayBuffer().catch(() => {});
      assert.equal(
        resp.status,
        403,
        `CSRF guard must reject ${target.method} ${target.route} without x-wcu-request: 1 (got ${resp.status})`,
      );
      csrfResults.push({ method: target.method, route: target.route, status: resp.status });
    }

    // 6. Baseline Node HTTP server process sample before launching Electron
    await telemetry.sampleGroup('http_server', [process.pid], { ops: 0 });

    // 7. Write isolated temp Electron runner script & spawn hidden offscreen Electron
    const runnerPath = path.join(electronRoot, 'b5-electron-runner.cjs');
    await writeFile(runnerPath, buildElectronRunnerScript(), 'utf8');

    const electronConfig = {
      serverUrl,
      benchToken,
      repoRoot: REPO_ROOT,
      electronRoot,
      rounds: cli.rounds,
      workflowName: WORKFLOW_NAME,
      sessionId: SESSION_ID,
      initialSettings,
      reactEntry: fileURLToPath(import.meta.resolve('react')),
      reactDomEntry: fileURLToPath(import.meta.resolve('react-dom')),
      reactDomClientEntry: fileURLToPath(import.meta.resolve('react-dom/client')),
      expectedReportCsp: REPORT_CSP,
      secretAuditPath: 'C:\\Users\\AliceHiddenB5\\Desktop\\audit.txt',
      secretDocPath: 'C:\\Users\\AliceHiddenB5\\Desktop\\doc.txt',
      stepTimeoutMs: scaleTimeout(15000),
    };

    const childEnv = {
      ...process.env,
      ELECTRON_NO_ATTACH_CONSOLE: '1',
      WCU_B5_CONFIG: JSON.stringify(electronConfig),
    };
    delete childEnv.ELECTRON_RUN_AS_NODE;

    electronChild = spawn(electron, [runnerPath], {
      env: childEnv,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    guard.track(electronChild, 'electron-b5-renderer');

    let electronStdout = '';
    let electronStderr = '';
    electronChild.stdout.setEncoding('utf8');
    electronChild.stderr.setEncoding('utf8');
    electronChild.stdout.on('data', (chunk) => {
      electronStdout += chunk;
      if (electronStdout.length > 2 * 1024 * 1024) electronStdout = electronStdout.slice(-2 * 1024 * 1024);
    });
    electronChild.stderr.on('data', (chunk) => {
      electronStderr += chunk;
      if (electronStderr.length > 2 * 1024 * 1024) electronStderr = electronStderr.slice(-2 * 1024 * 1024);
    });

    const electronTimeoutMs = scaleTimeout(Math.max(120000, cli.rounds * 45000));
    const exitInfo = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            `Electron B5 runner timed out after ${electronTimeoutMs}ms\nstderr:\n${electronStderr.slice(-4000)}\nstdout:\n${electronStdout.slice(-2000)}`,
          ),
        );
      }, electronTimeoutMs);
      electronChild.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      electronChild.once('exit', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });

    assert.equal(
      exitInfo.code,
      0,
      `Electron B5 runner exited with code=${exitInfo.code}, signal=${exitInfo.signal}\nstderr:\n${electronStderr.slice(-6000)}`,
    );

    const resultLine = electronStdout
      .split(/\r?\n/)
      .find((line) => line.startsWith('__B5_RESULT__:'));
    assert.ok(resultLine, `Electron B5 runner did not emit __B5_RESULT__ payload. stdout=${electronStdout.slice(-2000)}`);
    const electronResult = JSON.parse(resultLine.slice('__B5_RESULT__:'.length));

    assert.equal(electronResult.ok, true, 'Electron E2E flows must pass');
    assert.equal(electronResult.nativeTransportIntact, true, 'Native fetch/EventSource must remain untouched');
    assert.equal(electronResult.consoleErrorsCount, 0, `Expected 0 console errors, got ${electronResult.consoleErrorsCount}`);
    assert.equal(electronResult.pageErrorsCount, 0, `Expected 0 page errors, got ${electronResult.pageErrorsCount}`);
    assert.equal(electronResult.roundsCompleted, cli.rounds);
    console.log("HANDOFF_RESULTS",JSON.stringify(electronResult.rounds.map(r=>r.verification)));

    // 8. Final server sample + strict 0-orphan process assertion via Win32 Toolhelp32
    await telemetry.sampleGroup('http_server', [process.pid], { ops: electronResult.totalOps });
    const orphanRes = await guard.cleanupAndAssertZeroOrphans({
      gracefulMs: 1000,
      waitExitMs: 5000,
      orphanWaitMs: 3000,
      label: 'bench-b5-electron-live-http-e2e',
    });
    telemetry.zeroInterference.orphanPids = orphanRes.orphans.length;
    assert.equal(telemetry.zeroInterference.orphanPids, 0, 'Zero orphan Electron/child PIDs allowed');

    // 9. Build structured Wave 6 JSON report
    const baseReport = telemetry.buildReport({
      iterations: cli.rounds,
      passed: true,
      warmupRatio: 0.1,
    });

    const reportsDir = path.join(dataRoot, 'reports');
    const savedReportFiles = existsSync(reportsDir) ? await readdir(reportsDir).catch(() => []) : [];
    const electronProc = baseReport.processes.electron_tree || {};
    const serverProc = baseReport.processes.http_server || {};

    const report = {
      ...baseReport,
      benchmark: 'B5-electron-live-http-e2e',
      zeroFakeFetch: true,
      serverOrigin: serverUrl,
      mountedRoutes: [...routes.keys()].sort(),
      csrfVerified: {
        checked: csrfResults.length,
        all403: csrfResults.every((r) => r.status === 403),
        targets: csrfResults,
      },
      consoleErrors: electronResult.consoleErrorsCount,
      pageErrors: electronResult.pageErrorsCount,
      orphanPids: telemetry.zeroInterference.orphanPids,
      telemetrySummary: {
        electronPeakRssMb: electronProc.peakRssMb ?? 0,
        electronHandleDelta: electronProc.handleDelta ?? 0,
        httpServerPeakRssMb: serverProc.peakRssMb ?? 0,
        httpServerHandleDelta: serverProc.handleDelta ?? 0,
        p50Ms: baseReport.latencyMs?.p50 ?? 0,
        p95Ms: baseReport.latencyMs?.p95 ?? 0,
        consoleErrors: electronResult.consoleErrorsCount,
        pageErrors: electronResult.pageErrorsCount,
        orphanPids: telemetry.zeroInterference.orphanPids,
      },
      httpServerMetrics: {
        ...httpMetrics,
        evictDeadBrowserFileExists: Boolean(liveCtrlDir && existsSync(path.join(liveCtrlDir, 'evict-dead-browser.json'))),
        handoffStateEventsCount: handoffStateEvents.length,
        savedReportFilesCount: savedReportFiles.length,
      },
      rounds: electronResult.rounds,
    };

    if (cli.reportPath) {
      await mkdir(path.dirname(path.resolve(cli.reportPath)), { recursive: true });
      await writeFile(path.resolve(cli.reportPath), JSON.stringify(report, null, 2) + '\n', 'utf8');
    }

    console.log(JSON.stringify(report));
  } finally {
    // 1. Terminate any surviving Electron tree first
    try {
      await guard.cleanupAndAssertZeroOrphans({
        gracefulMs: 500,
        waitExitMs: 3000,
        orphanWaitMs: 1000,
        label: 'bench-b5-finally',
      });
    } catch {}

    // 2. Close active SSE streams & loopback HTTP server
    for (const sseRes of [...activeSseResponses]) {
      try { sseRes.end(); } catch {}
      try { sseRes.destroy(); } catch {}
    }
    activeSseResponses.clear();

    if (httpServer) {
      try { httpServer.closeAllConnections?.(); } catch {}
      await new Promise((resolve) => {
        try { httpServer.close(() => resolve()); } catch { resolve(); }
      });
    }

    // 3. Dispose dsh-plugin.mjs effects (handoffStore, timers, controlDir pipe)
    for (const undo of [...pluginCleanups].reverse()) {
      try { undo(); } catch {}
    }

    // 4. Close persistent hidden PowerShell Win32 telemetry sampler
    await telemetry.close().catch(() => {});

    // 5. Clean up live controlDir & tempRoot (unlink junctions explicitly first!)
    if (liveCtrlDir) {
      await rm(liveCtrlDir, { recursive: true, force: true }).catch(() => {});
    }
    for (const jPath of junctionPaths) {
      await unlink(jPath).catch(() => rm(jPath, { force: true }).catch(() => {}));
    }
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});

    // 6. Restore environment variables cleanly
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

await runBenchmark();
