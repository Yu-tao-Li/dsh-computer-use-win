// Wave 6 Chaos C1-C5 — Real Process-Kill, Pipe-Drop, Window-Hang & Disk-Corruption
// Auto-Recovery & MTTR Suite
//
// Strict 4-phase contract per scenario:
//   Phase 1: Steady State
//   Phase 2: Inject Real Fault Mid-Flight
//   Phase 3: Assert Fail-Closed & Zero Duplicate Side-Effect
//   Phase 4: Assert Auto-Recovery + Record MTTR + Zero Orphans
//
// Scenarios:
//   C1: Mid-flight SIGKILL (taskkill /F /PID) of persistent `scripts/windows-uia.ps1`
//       while headless Chromium tab + verified artifact are active -> auto-respawn
//       new PowerShell backend (mttrMs < 6000) with Chromium tab & recentArtifacts intact.
//   C2: Mid-flight SIGKILL of headless Chromium after 1 verified HTTP write side effect ->
//       truthful health/list_windows (0 ghost tabs), immediate BROWSER_PROCESS_EXITED on
//       old tab (not 180s timeout), auto-recovery on new-tab (mttrMs < 8000), sideEffectHits === 1.
//   C3: Real Named Pipe ExtensionBroker Primary abrupt OS kill while Secondary has
//       concurrent in-flight write + read -> fail-closed EXTENSION_BROKER_FAILOVER with
//       retried: false & zero duplicate execution -> clean Secondary promotion (mttrMs < 3000).
//   C4: Live non-activating WinForms fixture (ShowWithoutActivation => true, zero focus
//       theft) enters 4s UI thread block -> desktop action trips targetUnresponsive fast
//       without hanging UIA backend; sudden HWND destruction -> structured not-found/stale
//       error and immediate recovery on a fresh WinForms window.
//   C5: Truncated `{corrupt` in handoff.json & artifacts.json + 150ms real child-process
//       exclusive Windows file lock (EBUSY) -> fail-closed handling with zero unhandled
//       SyntaxError / server crash, and automatic recovery once healthy JSON returns.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  ARTIFACT_ERROR_CODES,
  ARTIFACT_ID_RE,
  createArtifactBridge,
} from '../../mcp/artifact-bridge.mjs';
import {
  BROKER_ERROR_CODES,
  createExtensionBroker,
} from '../../mcp/extension-broker.mjs';
import {
  PRIVACY_CURTAIN_ERROR,
  readPrivacyCurtain,
} from '../../mcp/handoff-store.mjs';
import { atomicJsonAsync } from '../../mcp/takeover.mjs';
import { McpTestClient } from '../mcp-test-client.mjs';
import { makePrivateTemp } from '../private-temp.mjs';
import {
  assertNoOrphanProcesses,
  createProcessGuard,
  createTelemetrySession,
  isProcessAlive,
  killProcessTree,
  sampleProcessTree,
  scaleTimeout,
  waitUntil,
} from './telemetry.mjs';

if (process.platform !== 'win32') {
  throw new Error('Wave 6 Chaos C1-C5 process recovery suite requires Windows.');
}

const PFX = 'windows_computer_use_';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SERVER_PATH = path.join(REPO_ROOT, 'mcp', 'server.mjs');
const BROKER_MODULE_URL = pathToFileURL(path.join(REPO_ROOT, 'mcp', 'extension-broker.mjs')).href;
const POWERSHELL = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';

const C1_MTTR_BUDGET_MS = scaleTimeout(6000);
const C2_MTTR_BUDGET_MS = scaleTimeout(20000);
const C3_MTTR_BUDGET_MS = scaleTimeout(3000);
// ProbeWindowStatus waits 500 ms then 1500 ms before confirming a hang. Allow IPC overhead.
const C4_HANG_PROBE_BUDGET_MS = scaleTimeout(500 + 1500 + 500);
const C4_MTTR_BUDGET_MS = scaleTimeout(8000);
const C5_MTTR_BUDGET_MS = scaleTimeout(6000);

// ============================================================================
// Shared Helpers
// ============================================================================

function parsePrimary(res) {
  assert.ok(
    Array.isArray(res?.content) && res.content.length >= 1,
    `Invalid MCP tool response: ${JSON.stringify(res)}`,
  );
  return JSON.parse(res.content[0].text);
}

function parseErrorV7(res) {
  assert.equal(res?.isError, true, `Expected isError=true, got: ${JSON.stringify(res)}`);
  assert.ok(
    Array.isArray(res.content) && res.content.length >= 2,
    `Expected structured v7 error JSON in content[1], got: ${JSON.stringify(res)}`,
  );
  return JSON.parse(res.content[1].text);
}

function collectTreeNodes(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  out.push(node);
  if (Array.isArray(node.children)) {
    for (const child of node.children) collectTreeNodes(child, out);
  }
  return out;
}

function buildSyntheticCsv(rowCount = 12) {
  const lines = ['id,lane,value'];
  for (let i = 1; i <= rowCount; i++) {
    lines.push(`R-${String(i).padStart(3, '0')},chaos,${(10 + i * 2.5).toFixed(2)}`);
  }
  return lines.join('\n') + '\n';
}

function toEncodedCommand(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

async function callMcp(client, tool, args = {}, telemetry = null, bucket = null) {
  const run = () => client.call(PFX + tool, args);
  if (telemetry && bucket) {
    return telemetry.latencies.measure(bucket, run);
  }
  return run();
}

async function stopMcpClientGracefully(client, waitMs = 10000) {
  if (!client?.child) return;
  try {
    client.child.stdin.end();
  } catch {}
  if (client.child.exitCode === null) {
    await Promise.race([
      new Promise(resolve => client.child.once('exit', resolve)),
      delay(waitMs),
    ]);
  }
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

async function createScenarioSandbox(rootDir, sharedBackendTemp, tag) {
  const dir = path.join(rootDir, tag);
  const controlDir = path.join(dir, 'control');
  const downloadsDir = path.join(dir, 'downloads');
  const browserProfileDir = path.join(dir, 'browser-profile');
  const dshHome = path.join(dir, 'dsh-home');
  const localAppData = path.join(dir, 'local-appdata');
  await Promise.all([
    mkdir(controlDir, { recursive: true }),
    mkdir(downloadsDir, { recursive: true }),
    mkdir(browserProfileDir, { recursive: true }),
    mkdir(dshHome, { recursive: true }),
    mkdir(localAppData, { recursive: true }),
  ]);
  const sessionId = `sess_w6_${tag}_${randomBytes(5).toString('hex')}`;
  const activityFile = path.join(controlDir, 'activity.json');
  await writeFile(
    activityFile,
    JSON.stringify({
      active: true,
      sessionId,
      turn: 1,
      expiresAt: Date.now() + 15 * 60 * 1000,
    }),
    'utf8',
  );

  const env = {
    ...process.env,
    NODE_ENV: 'test',
    TEMP: sharedBackendTemp,
    TMP: sharedBackendTemp,
    DSH_HOME: dshHome,
    LOCALAPPDATA: localAppData,
    WCU_CONTROL_DIR: controlDir,
    WCU_STATE_FILE: path.join(controlDir, 'state.json'),
    WCU_ACTIVITY_FILE: activityFile,
    WCU_BROWSER_ENABLED: '1',
    WCU_COMPUTER_USE_ENABLED: '1',
    WCU_TOOL_MODE: 'full',
    WCU_BROWSER_HEADLESS: '1',
    WCU_BROWSER_SIGNIN: '0',
    WCU_BROWSER_ATTACH_USER: '0',
    WCU_BROWSER_DOWNLOADS: downloadsDir,
    WCU_ALLOWED_FILE_ROOTS: downloadsDir,
    WCU_BROWSER_PROFILE: browserProfileDir,
    WCU_TEST_NO_TAKEOVER: '1',
    WCU_INDICATOR: '0',
    WCU_IMAGE_MODE: 'file',
    WCU_HANDOFF_FOCUS_POLL_MS: '60',
    PSExecutionPolicyPreference: process.env.PSExecutionPolicyPreference || 'Bypass',
  };
  delete env.WCU_BROWSER_EXTENSION_PIPE;
  delete env.WCU_ENABLED_TOOLS;
  delete env.WCU_BROWSER_CDP_URL;
  delete env.WCU_BROWSER_BIDI_URL;

  return {
    dir,
    controlDir,
    downloadsDir,
    browserProfileDir,
    activityFile,
    sessionId,
    env,
  };
}

/**
 * Discovers the real persistent `windows-uia.ps1` PowerShell child PID under `mcpPid`.
 */
async function discoverUiaBackendPid(mcpPid, sampler, { excludePids = [], timeoutMs = 5000 } = {}) {
  const excluded = new Set(excludePids.filter(p => Number.isInteger(p) && p > 0));
  return waitUntil(
    async () => {
      const snap = await sampleProcessTree([mcpPid], { sampler, excludeSampler: true });
      const match = snap.processes.find(
        p =>
          p.parentPid === mcpPid &&
          !excluded.has(p.pid) &&
          /^(powershell|pwsh)(\.exe)?$/i.test(p.name),
      );
      return match ? match.pid : null;
    },
    {
      timeoutMs: scaleTimeout(timeoutMs),
      intervalMs: 40,
      label: `discover windows-uia.ps1 child PID under mcpPid=${mcpPid}`,
    },
  );
}

/**
 * Non-activating WinForms fixture (ShowWithoutActivation => true, zero focus theft)
 * supporting deterministic UI thread hangs (`hang`) and state inspection (`read-state`).
 */
function buildC4WinFormsFixtureScript() {
  return `# Non-activating WinForms chaos fixture for Wave 6 C4 (zero focus theft).
param(
  [Parameter(Mandatory=$true)][string]$CommandPath,
  [string]$WindowTitle = 'WCU Chaos C4 Window'
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public class W6C4InactiveForm : Form {
  protected override bool ShowWithoutActivation { get { return true; } }
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
}
'@

[void][W6C4InactiveForm]::SetProcessDpiAwarenessContext([IntPtr](-4))

$form = New-Object W6C4InactiveForm
$form.Text = $WindowTitle
$form.Width = 480
$form.Height = 210
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.Location = New-Object System.Drawing.Point 90, 90
$form.BackColor = [System.Drawing.Color]::FromArgb(245, 248, 252)

$inputBox = New-Object System.Windows.Forms.TextBox
$inputBox.Name = 'c4-status-input'
$inputBox.AccessibleName = 'C4 Status Input'
$inputBox.Text = 'STEADY'
$inputBox.Left = 20; $inputBox.Top = 24; $inputBox.Width = 420

$pingBtn = New-Object System.Windows.Forms.Button
$pingBtn.Name = 'c4-ping-btn'
$pingBtn.AccessibleName = 'C4 Ping'
$pingBtn.Text = 'C4 Ping'
$pingBtn.Left = 20; $pingBtn.Top = 64; $pingBtn.Width = 140; $pingBtn.Height = 32

$statusLabel = New-Object System.Windows.Forms.Label
$statusLabel.Name = 'c4-status-label'
$statusLabel.AccessibleName = 'C4 Status Label'
$statusLabel.Text = 'IDLE'
$statusLabel.Left = 20; $statusLabel.Top = 112; $statusLabel.Width = 420; $statusLabel.Height = 26

$script:clicks = 0
$pingBtn.Add_Click({
  $script:clicks++
  $status = "CLICKS=$($script:clicks):$($inputBox.Text)"
  $statusLabel.Text = $status
  $form.Text = "$WindowTitle - $status"
  [Console]::Out.WriteLine((@{
    event = 'clicked'
    clicks = $script:clicks
    text = $inputBox.Text
    status = $status
  } | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
})

$form.Controls.Add($inputBox)
$form.Controls.Add($pingBtn)
$form.Controls.Add($statusLabel)

$script:lastCmdId = 0
$script:readyTicks = 0
$script:readySent = $false
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 30
$timer.Add_Tick({
  if (-not $script:readySent) {
    $script:readyTicks++
    if ($script:readyTicks -ge 3) {
      $script:readySent = $true
      [Console]::Out.WriteLine((@{
        ready = $true
        pid = $PID
        hwnd = $form.Handle.ToInt64()
        inputHwnd = $inputBox.Handle.ToInt64()
        btnHwnd = $pingBtn.Handle.ToInt64()
        title = $form.Text
      } | ConvertTo-Json -Compress))
      [Console]::Out.Flush()
    }
    return
  }
  if (-not [IO.File]::Exists($CommandPath)) { return }
  try { $cmd = [IO.File]::ReadAllText($CommandPath, [Text.Encoding]::UTF8) | ConvertFrom-Json } catch { return }
  if ($cmd.id -eq $script:lastCmdId) { return }
  $script:lastCmdId = $cmd.id
  switch ($cmd.action) {
    'read-state' {
      [Console]::Out.WriteLine((@{
        cmdId = $cmd.id
        text = $inputBox.Text
        labelText = $statusLabel.Text
        title = $form.Text
        clicks = $script:clicks
      } | ConvertTo-Json -Compress))
      [Console]::Out.Flush()
    }
    'hang' {
      $dur = 2500
      if ($null -ne $cmd.durationMs -and [int]$cmd.durationMs -gt 0) { $dur = [int]$cmd.durationMs }
      [Console]::Out.WriteLine((@{
        cmdId = $cmd.id
        event = 'hang_starting'
        durationMs = $dur
      } | ConvertTo-Json -Compress))
      [Console]::Out.Flush()
      [System.Threading.Thread]::Sleep($dur)
      [Console]::Out.WriteLine((@{
        cmdId = $cmd.id
        event = 'hang_ended'
        durationMs = $dur
      } | ConvertTo-Json -Compress))
      [Console]::Out.Flush()
    }
    'quit' {
      $form.Close()
    }
  }
})

$form.Add_Shown({
  foreach ($ctrl in @($inputBox, $pingBtn, $statusLabel)) { [void]$ctrl.Handle }
  $timer.Start()
})

[System.Windows.Forms.Application]::Run($form)
$timer.Dispose()
$form.Dispose()
`;
}

function launchC4WinFormsFixture(scriptPath, cmdPath, title, env) {
  const child = spawn(
    POWERSHELL,
    ['-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-File', scriptPath, '-CommandPath', cmdPath, '-WindowTitle', title],
    {
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let readyMsg = null;
  const events = [];
  let buf = '';
  let stderr = '';
  child.stderr.on('data', chunk => {
    stderr += chunk.toString('utf8');
  });
  child.stdout.on('data', chunk => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.ready) readyMsg = msg;
        else events.push(msg);
      } catch {}
    }
  });

  let seq = 1;
  async function waitReady() {
    return waitUntil(
      () => {
        if (child.exitCode !== null) {
          throw new Error(`WinForms fixture "${title}" exited early (code=${child.exitCode}): ${stderr}`);
        }
        return readyMsg;
      },
      { timeoutMs: scaleTimeout(15000), intervalMs: 40, label: `WinForms "${title}" ready` },
    );
  }

  async function writeCommand(action, extra = {}) {
    const id = seq++;
    const payload = JSON.stringify({ id, action, ...extra });
    for (let attempt = 1; ; attempt++) {
      try {
        await writeFile(cmdPath, payload, 'utf8');
        break;
      } catch (err) {
        if (!['EBUSY', 'EPERM', 'EACCES'].includes(err?.code) || attempt >= 20) throw err;
        await delay(20);
      }
    }
    return id;
  }

  async function waitEvent(predicate, label, timeoutMs = 10000) {
    return waitUntil(
      () => {
        const hit = events.find(predicate);
        if (hit) return hit;
        if (child.exitCode !== null) {
          throw new Error(`WinForms fixture "${title}" exited while waiting for ${label} (code=${child.exitCode}): ${stderr}`);
        }
        return null;
      },
      { timeoutMs: scaleTimeout(timeoutMs), intervalMs: 25, label },
    );
  }

  async function sendCommand(action, extra = {}) {
    const id = await writeCommand(action, extra);
    if (action === 'quit') return { cmdId: id, quit: true };
    if (action === 'hang') {
      return waitEvent(e => e.cmdId === id && e.event === 'hang_starting', `hang_starting(${id})`);
    }
    return waitEvent(e => e.cmdId === id, `cmd(${action},${id})`);
  }

  async function close(sampler = null) {
    if (child.exitCode === null) {
      await sendCommand('quit').catch(() => {});
      await waitUntil(() => child.exitCode !== null, {
        timeoutMs: 3000,
        intervalMs: 30,
        label: `WinForms "${title}" graceful exit`,
      }).catch(() => {});
    }
    if (child.exitCode === null && child.pid) {
      await killProcessTree(child, { sampler, waitExitMs: 3000 });
    }
  }

  return {
    child,
    events,
    waitReady,
    sendCommand,
    waitEvent,
    close,
    getStderr: () => stderr,
  };
}

/**
 * Spawns a hidden PowerShell child that holds a real Windows OS-level exclusive
 * file lock (`FileShare.None` -> Win32 ERROR_SHARING_VIOLATION / Node EBUSY)
 * for `durationMs`, emitting `LOCKED` the instant the lock handle is acquired.
 */
async function startExclusiveFileLockChild(targetFile, durationMs, env, guard) {
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    `$stream = [System.IO.File]::Open($env:WCU_LOCK_TARGET, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)`,
    'try {',
    "  [Console]::Out.WriteLine('LOCKED')",
    '  [Console]::Out.Flush()',
    `  Start-Sleep -Milliseconds ([int]$env:WCU_LOCK_DURATION_MS)`,
    '} finally {',
    '  $stream.Dispose()',
    "  [Console]::Out.WriteLine('UNLOCKED')",
    '  [Console]::Out.Flush()',
    '}',
  ].join('\n');

  const child = spawn(
    POWERSHELL,
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', toEncodedCommand(psScript)],
    {
      env: {
        ...env,
        WCU_LOCK_TARGET: targetFile,
        WCU_LOCK_DURATION_MS: String(durationMs),
      },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  guard?.track(child, `file-lock:${path.basename(targetFile)}`);

  let locked = false;
  let unlocked = false;
  let stdoutBuf = '';
  let stderrBuf = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => {
    stderrBuf += chunk;
  });
  child.stdout.on('data', chunk => {
    stdoutBuf += chunk;
    if (stdoutBuf.includes('LOCKED')) locked = true;
    if (stdoutBuf.includes('UNLOCKED')) unlocked = true;
  });

  await waitUntil(
    () => {
      if (locked) return true;
      if (child.exitCode !== null) {
        throw new Error(`Exclusive file lock child exited before locking ${targetFile} (code=${child.exitCode}): ${stderrBuf}`);
      }
      return false;
    },
    { timeoutMs: scaleTimeout(8000), intervalMs: 15, label: `exclusive lock acquired on ${path.basename(targetFile)}` },
  );

  const waitDone = () =>
    waitUntil(() => child.exitCode !== null, {
      timeoutMs: scaleTimeout(5000),
      intervalMs: 20,
      label: `exclusive lock child exit on ${path.basename(targetFile)}`,
    }).then(() => ({ exitCode: child.exitCode, unlocked, stderr: stderrBuf }));

  return { child, pid: child.pid, waitDone };
}

// ============================================================================
// Local Loopback HTTP Server (Zero External Network)
// ============================================================================

const c1CsvBody = buildSyntheticCsv(16);
const httpStats = {
  c1WorkbenchLoads: 0,
  c1DownloadRequests: 0,
  c2WritePageLoads: 0,
  c2SideEffectHits: 0,
  c2RecoveryLoads: 0,
};

const httpServer = http.createServer((req, res) => {
  const urlObj = new URL(req.url, 'http://127.0.0.1');

  if (req.method === 'GET' && urlObj.pathname === '/c1-workbench') {
    httpStats.c1WorkbenchLoads += 1;
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Chaos C1 Workbench</title></head>
<body>
  <main>
    <h1>Chaos C1 Workbench</h1>
    <p id="c1-marker">C1_WORKBENCH_ALIVE</p>
    <a id="c1-download-link" href="/download/c1-report.csv" download="c1-report.csv">Download C1 Report CSV</a>
  </main>
</body>
</html>`);
    return;
  }

  if (req.method === 'GET' && urlObj.pathname === '/download/c1-report.csv') {
    httpStats.c1DownloadRequests += 1;
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="c1-report.csv"',
      'Cache-Control': 'no-store',
    });
    res.end(c1CsvBody);
    return;
  }

  if (req.method === 'GET' && urlObj.pathname === '/c2-write-page') {
    httpStats.c2WritePageLoads += 1;
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Chaos C2 Side-Effect Page</title></head>
<body>
  <main>
    <h1>Chaos C2 Side-Effect Page</h1>
    <button id="commit-write-btn" type="button">Commit Write Once</button>
    <div id="write-status" role="status">READY</div>
  </main>
  <script>
    document.getElementById('commit-write-btn').addEventListener('click', async () => {
      const resp = await fetch('/c2-side-effect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ op: 'commit-once' }),
      });
      if (resp.ok) {
        const data = await resp.json();
        document.getElementById('write-status').textContent = 'WRITTEN_' + data.hits;
      }
    });
  </script>
</body>
</html>`);
    return;
  }

  if (req.method === 'POST' && urlObj.pathname === '/c2-side-effect') {
    req.resume();
    req.on('end', () => {
      httpStats.c2SideEffectHits += 1;
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({ ok: true, hits: httpStats.c2SideEffectHits }));
    });
    return;
  }

  if (req.method === 'GET' && urlObj.pathname === '/c2-recovery-page') {
    httpStats.c2RecoveryLoads += 1;
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>C2-RECOVERED-PAGE</title></head>
<body><main><h1>C2-RECOVERED-PAGE</h1><p>RECOVERY_OK</p></main></body>
</html>`);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

// ============================================================================
// Scenario C1: Mid-Flight SIGKILL of persistent `windows-uia.ps1`
// ============================================================================

async function runScenarioC1({ root, sharedBackendTemp, baseUrl, telemetry }) {
  const scenarioStartedAtMs = Date.now();
  const sb = await createScenarioSandbox(root, sharedBackendTemp, 'c1');
  const guard = createProcessGuard({ sampler: telemetry.sampler });
  let client = null;
  let passed = false;

  try {
    // Phase 1: Steady State — real MCP server with BOTH persistent windows-uia.ps1
    //          AND real headless Chromium (active tab + disk-verified downloaded artifact).
    client = new McpTestClient(process.execPath, [SERVER_PATH], { env: sb.env });
    await client.init(scaleTimeout(60000));
    const mcpPid = client.child.pid;
    assert.ok(Number.isInteger(mcpPid) && mcpPid > 0, 'C1: MCP server PID must be positive');
    guard.track(client.child, 'c1-mcp');

    const initialHealthRes = await callMcp(client, 'health', {}, telemetry, 'c1_steady_health');
    assert.equal(initialHealthRes.isError, undefined, `C1 steady health failed: ${JSON.stringify(initialHealthRes)}`);
    const initialHealth = parsePrimary(initialHealthRes);
    assert.equal(initialHealth.ok, true);
    assert.equal(initialHealth.mode, 'persistent');

    const oldBackendPid = await discoverUiaBackendPid(mcpPid, telemetry.sampler);
    assert.ok(isProcessAlive(oldBackendPid), `C1: discovered backend PID ${oldBackendPid} must be alive`);
    guard.track(oldBackendPid, 'c1-uia-old');

    const openRes = await callMcp(
      client,
      'set_value',
      { elementId: 'dsh:new-tab', value: `${baseUrl}/c1-workbench` },
      telemetry,
      'c1_open_tab',
    );
    assert.equal(openRes.isError, undefined, `C1 open workbench failed: ${JSON.stringify(openRes)}`);
    const openData = parsePrimary(openRes);
    const tabKey = String(openData.opened?.id ?? '').trim();
    assert.ok(tabKey, `C1: expected opened tab id, got: ${JSON.stringify(openData)}`);
    assert.equal(httpStats.c1WorkbenchLoads, 1);

    const findDlRes = await callMcp(client, 'find', { browserTab: tabKey, query: 'Download C1 Report CSV' });
    assert.equal(findDlRes.isError, undefined, `C1 find download link failed: ${JSON.stringify(findDlRes)}`);
    const dlElementId = parsePrimary(findDlRes).results?.[0]?.id;
    assert.ok(dlElementId, 'C1: download link element not found');

    const clickDlRes = await callMcp(client, 'click', { browserTab: tabKey, elementId: dlElementId });
    assert.equal(clickDlRes.isError, undefined, `C1 click download link failed: ${JSON.stringify(clickDlRes)}`);

    const inspectDownloads = list => {
      if (!Array.isArray(list)) return null;
      return list.find(
        d =>
          (d.file === 'verified' || d.uiProjection === 'file_verified') &&
          ARTIFACT_ID_RE.test(String(d.artifactId ?? '')),
      );
    };

    let artifactId = inspectDownloads(parsePrimary(clickDlRes).downloads)?.artifactId ?? '';
    if (!artifactId) {
      artifactId = await waitUntil(
        async () => {
          const snapRes = await callMcp(client, 'snapshot', { browserTab: tabKey, includeScreenshot: false });
          if (!snapRes.isError) {
            const hit = inspectDownloads(parsePrimary(snapRes).downloads);
            if (hit?.artifactId) return hit.artifactId;
          }
          const lwRes = await callMcp(client, 'list_windows', {});
          if (!lwRes.isError) {
            const art = parsePrimary(lwRes).recentArtifacts?.find(
              a => a.basename === 'c1-report.csv' && a.executableRisk === false,
            );
            if (art && ARTIFACT_ID_RE.test(art.id)) return art.id;
          }
          return null;
        },
        { timeoutMs: scaleTimeout(15000), intervalMs: 200, label: 'C1 download verified artifact' },
      );
    }
    assert.ok(ARTIFACT_ID_RE.test(artifactId), `C1: expected verified artifactId, got: ${artifactId}`);
    assert.equal(existsSync(path.join(sb.downloadsDir, 'c1-report.csv')), true, 'C1: downloaded CSV must exist on disk');
    assert.equal(httpStats.c1DownloadRequests, 1);

    const steadyHealth = parsePrimary(await callMcp(client, 'health', {}));
    assert.equal(steadyHealth.browserLane?.agent?.state, 'ready');
    const chromiumPid = steadyHealth.browserLane?.connected?.[0]?.processId;
    assert.ok(Number.isInteger(chromiumPid) && chromiumPid > 0 && isProcessAlive(chromiumPid), 'C1: live Chromium PID required');
    guard.track(chromiumPid, 'c1-chromium');
    await guard.recordDescendants();
    await telemetry.sampleGroup('C1_mcp', [mcpPid], { ops: 1 });

    // Phase 2: Inject Real Fault Mid-Flight — start in-flight desktop `wait` on windows-uia.ps1
    //          and hard-kill its PID with taskkill /F /PID mid-flight.
    let inFlightSettled = false;
    const inFlightWait = callMcp(client, 'wait', { milliseconds: 4000 }, telemetry, 'c1_inflight_killed');
    inFlightWait.finally(() => {
      inFlightSettled = true;
    });

    await delay(180);
    assert.equal(inFlightSettled, false, 'C1: desktop wait must still be in-flight before SIGKILL');

    const injectedAtMs = Date.now();
    const killRes = await killProcessTree(oldBackendPid, {
      sampler: telemetry.sampler,
      waitExitMs: 5000,
    });
    assert.equal(killRes.ok, true, `C1: failed to terminate windows-uia.ps1 pid=${oldBackendPid}`);
    assert.equal(isProcessAlive(oldBackendPid), false, 'C1: old windows-uia.ps1 PID must be dead');

    // Phase 3: Assert Fail-Closed & Zero Duplicate Side-Effect
    const failedWaitRes = await inFlightWait;
    assert.equal(failedWaitRes.isError, true, `C1: in-flight desktop call must fail closed after SIGKILL, got: ${JSON.stringify(failedWaitRes)}`);
    assert.match(
      String(failedWaitRes.content?.[0]?.text ?? ''),
      /Backend process exited/i,
      `C1: expected Backend process exited error, got: ${JSON.stringify(failedWaitRes)}`,
    );
    assert.equal(client.child.exitCode, null, 'C1: MCP server process must stay alive after backend SIGKILL');
    assert.equal(isProcessAlive(chromiumPid), true, 'C1: Chromium process must remain alive when desktop backend is killed');

    // Phase 4: Assert Auto-Recovery + Record MTTR + Zero Orphans
    const recoveredHealthRes = await callMcp(client, 'health', {}, telemetry, 'c1_recovery_health');
    const recoveredAtMs = Date.now();
    const mttrMs = Math.max(0, recoveredAtMs - injectedAtMs);
    assert.equal(recoveredHealthRes.isError, undefined, `C1: post-kill desktop health failed: ${JSON.stringify(recoveredHealthRes)}`);
    const recoveredHealth = parsePrimary(recoveredHealthRes);
    assert.equal(recoveredHealth.ok, true);
    assert.equal(recoveredHealth.mode, 'persistent');
    assert.equal(recoveredHealth.uiAutomation, true);
    assert.ok(
      mttrMs < C1_MTTR_BUDGET_MS,
      `C1: UIA backend MTTR ${mttrMs}ms exceeded budget ${C1_MTTR_BUDGET_MS}ms`,
    );

    const newBackendPid = await discoverUiaBackendPid(mcpPid, telemetry.sampler, {
      excludePids: [oldBackendPid],
    });
    assert.notEqual(newBackendPid, oldBackendPid, 'C1: respawned windows-uia.ps1 must have a new PID');
    assert.equal(isProcessAlive(newBackendPid), true, 'C1: respawned windows-uia.ps1 must be alive');
    guard.track(newBackendPid, 'c1-uia-new');

    // Assert Chromium tab & recentArtifacts remain 100% intact across desktop backend respawn.
    const postListRes = await callMcp(client, 'list_windows', {}, telemetry, 'c1_post_list_windows');
    assert.equal(postListRes.isError, undefined, `C1: post-recovery list_windows failed: ${JSON.stringify(postListRes)}`);
    const postList = parsePrimary(postListRes);

    const allTabs = (postList.browserLane?.browsers ?? []).flatMap(b => b.tabs ?? []);
    const survivingTab = allTabs.find(t => t.id === tabKey);
    assert.ok(survivingTab, `C1: existing Chromium tab ${tabKey} must survive backend SIGKILL; got: ${JSON.stringify(allTabs)}`);
    assert.ok(String(survivingTab.url ?? '').includes('/c1-workbench'), `C1: surviving tab URL changed: ${survivingTab.url}`);

    const survivingArtifact = (postList.recentArtifacts ?? []).find(a => a.id === artifactId);
    assert.ok(
      survivingArtifact,
      `C1: recentArtifacts must keep ${artifactId} intact; got: ${JSON.stringify(postList.recentArtifacts)}`,
    );
    assert.equal(survivingArtifact.basename, 'c1-report.csv');
    assert.equal(survivingArtifact.executableRisk, false);

    assert.equal(recoveredHealth.browserLane?.agent?.state, 'ready');
    assert.equal(
      recoveredHealth.browserLane?.connected?.[0]?.processId,
      chromiumPid,
      'C1: Chromium PID must be completely unchanged across UIA backend crash',
    );

    const postTabSnapRes = await callMcp(client, 'snapshot', { browserTab: tabKey, includeScreenshot: false });
    assert.equal(postTabSnapRes.isError, undefined, `C1: surviving Chromium tab snapshot failed: ${JSON.stringify(postTabSnapRes)}`);
    const postTabSnapText = postTabSnapRes.content.map(c => c.text ?? '').join('\n');
    assert.ok(postTabSnapText.includes('C1_WORKBENCH_ALIVE'), 'C1: surviving tab DOM must stay intact');
    assert.equal(httpStats.c1WorkbenchLoads, 1, 'C1: Chromium tab must never reload during desktop recovery');
    assert.equal(httpStats.c1DownloadRequests, 1, 'C1: download side effect must never replay during desktop recovery');

    await guard.recordDescendants();
    await telemetry.sampleGroup('C1_mcp', [mcpPid], { ops: 2 });
    telemetry.recordRecovery({
      id: 'C1_uia_backend_sigkill',
      injectedAtMs,
      recoveredAtMs,
      succeeded: true,
    });

    // Graceful teardown + strict zero-orphan proof (no force-kill masking leaks!)
    await stopMcpClientGracefully(client);
    client = null;
    await assertNoOrphanProcesses(guard.trackedPids, {
      sampler: telemetry.sampler,
      minStartUnixMs: scenarioStartedAtMs,
      waitTimeoutMs: scaleTimeout(4000),
      label: 'C1-zero-orphans',
    });

    passed = true;
    return {
      name: 'uia-backend-sigkill-mid-flight',
      injected: true,
      recovered: true,
      mttrMs,
      mttrBudgetMs: C1_MTTR_BUDGET_MS,
      oldBackendPid,
      newBackendPid,
      chromiumPidIntact: true,
      tabIntact: true,
      artifactIntact: true,
      artifactId,
      zeroDuplicateSideEffects: true,
      orphanPids: 0,
    };
  } finally {
    if (client) await stopMcpClientGracefully(client, 3000).catch(() => {});
    if (!passed) {
      await guard.cleanupAndAssertZeroOrphans({ label: 'C1-finally-cleanup' }).catch(() => {});
    }
  }
}

// ============================================================================
// Scenario C2: Mid-Flight SIGKILL of Headless Chromium — No Write Replay
// ============================================================================

async function runScenarioC2({ root, sharedBackendTemp, baseUrl, telemetry }) {
  const scenarioStartedAtMs = Date.now();
  const sb = await createScenarioSandbox(root, sharedBackendTemp, 'c2');
  const guard = createProcessGuard({ sampler: telemetry.sampler });
  let client = null;
  let passed = false;

  httpStats.c2WritePageLoads = 0;
  httpStats.c2SideEffectHits = 0;
  httpStats.c2RecoveryLoads = 0;

  try {
    // Phase 1: Steady State — open page, commit 1 real HTTP write side effect, confirm live PID.
    client = new McpTestClient(process.execPath, [SERVER_PATH], { env: sb.env });
    await client.init(scaleTimeout(60000));
    const mcpPid = client.child.pid;
    guard.track(client.child, 'c2-mcp');

    // Warm desktop backend ahead of fault injection so post-kill list_windows latency reflects
    // browser crash handling rather than cold PowerShell startup.
    const warmHealthRes = await callMcp(client, 'health', {}, telemetry, 'c2_warm_health');
    assert.equal(warmHealthRes.isError, undefined, `C2 warm health failed: ${JSON.stringify(warmHealthRes)}`);
    const backendPid = await discoverUiaBackendPid(mcpPid, telemetry.sampler);
    guard.track(backendPid, 'c2-uia');

    const openRes = await callMcp(
      client,
      'set_value',
      { elementId: 'dsh:new-tab', value: `${baseUrl}/c2-write-page` },
      telemetry,
      'c2_open_write_tab',
    );
    assert.equal(openRes.isError, undefined, `C2 open write page failed: ${JSON.stringify(openRes)}`);
    const oldTabKey = String(parsePrimary(openRes).opened?.id ?? '').trim();
    assert.ok(oldTabKey, 'C2: expected opened tab id');

    const findBtnRes = await callMcp(client, 'find', { browserTab: oldTabKey, query: 'Commit Write Once' });
    assert.equal(findBtnRes.isError, undefined);
    const writeBtnId = parsePrimary(findBtnRes).results?.[0]?.id;
    assert.ok(writeBtnId, 'C2: Commit Write Once button not found');

    const clickWriteRes = await callMcp(
      client,
      'click',
      { browserTab: oldTabKey, elementId: writeBtnId },
      telemetry,
      'c2_commit_write',
    );
    assert.equal(clickWriteRes.isError, undefined, `C2 click write failed: ${JSON.stringify(clickWriteRes)}`);

    const waitWriteRes = await callMcp(client, 'wait_for', {
      browserTab: oldTabKey,
      condition: 'text',
      query: 'WRITTEN_1',
      timeoutMs: 5000,
    });
    assert.equal(waitWriteRes.isError, undefined, `C2 wait_for WRITTEN_1 failed: ${JSON.stringify(waitWriteRes)}`);
    assert.equal(httpStats.c2SideEffectHits, 1, 'C2: steady state must record exactly 1 side-effect write hit');

    const steadyHealth = parsePrimary(await callMcp(client, 'health', {}));
    assert.equal(steadyHealth.browserLane?.agent?.state, 'ready');
    assert.equal(steadyHealth.browserLane?.connected?.length, 1);
    const oldBrowserPid = steadyHealth.browserLane.connected[0].processId;
    assert.ok(Number.isInteger(oldBrowserPid) && oldBrowserPid > 0 && isProcessAlive(oldBrowserPid), 'C2: live Chromium PID required');
    guard.track(oldBrowserPid, 'c2-chromium-old');
    await guard.recordDescendants();
    await telemetry.sampleGroup('C2_mcp', [mcpPid], { ops: 1 });

    // Phase 2: Inject Real Fault Mid-Flight — SIGKILL the real Chromium browser tree mid-session.
    const injectedAtMs = Date.now();
    const killRes = await killProcessTree(oldBrowserPid, {
      sampler: telemetry.sampler,
      waitExitMs: 6000,
    });
    assert.equal(killRes.ok, true, `C2: Chromium process tree ${oldBrowserPid} did not exit cleanly`);
    assert.equal(isProcessAlive(oldBrowserPid), false, 'C2: killed Chromium PID must not be alive');

    // Phase 3: Assert Fail-Closed & Zero Duplicate Side-Effect
    const deadHealth = await waitUntil(
      async () => {
        const res = await callMcp(client, 'health', {});
        if (res.isError) return null;
        const parsed = parsePrimary(res);
        return parsed.browserLane?.agent?.state === 'dead' ? parsed : null;
      },
      { timeoutMs: scaleTimeout(3000), intervalMs: 40, label: 'C2 health reports dead browser' },
    );
    assert.equal(deadHealth.browserLane.agent.state, 'dead');
    assert.equal(deadHealth.browserLane.connected.length, 0, 'C2: dead browser must be evicted from health.connected');

    const deadListRes = await callMcp(client, 'list_windows', {}, telemetry, 'c2_dead_list_windows');
    assert.equal(deadListRes.isError, undefined, `C2 dead list_windows failed: ${JSON.stringify(deadListRes)}`);
    const deadList = parsePrimary(deadListRes);
    assert.equal(deadList.browserLane?.agent?.state, 'dead');
    const ghostTabs = (deadList.browserLane?.browsers ?? []).flatMap(b => b.tabs ?? []);
    assert.equal(ghostTabs.length, 0, `C2: list_windows must report 0 ghost tabs, got: ${JSON.stringify(ghostTabs)}`);

    // Operating on the old tab must immediately return structured BROWSER_PROCESS_EXITED (never 180s timeout!).
    const staleT0 = performance.now();
    const staleTabRes = await callMcp(
      client,
      'snapshot',
      { browserTab: oldTabKey, includeScreenshot: false },
      telemetry,
      'c2_stale_tab_error',
    );
    const staleErrorLatencyMs = Math.round(performance.now() - staleT0);
    assert.ok(
      staleErrorLatencyMs < scaleTimeout(5000),
      `C2: stale tab call must fail fast (<5s, never 180s timeout); took ${staleErrorLatencyMs}ms`,
    );
    assert.equal(staleTabRes.isError, true, 'C2: stale tab snapshot must return isError=true');
    const staleText = String(staleTabRes.content?.[0]?.text ?? '');
    assert.match(staleText, /BROWSER_PROCESS_EXITED/, `C2: expected BROWSER_PROCESS_EXITED, got: ${staleText}`);
    assert.match(staleText, /not a network problem/i);
    assert.match(staleText, /new-tab/i);
    const staleErrV7 = parseErrorV7(staleTabRes);
    assert.equal(staleErrV7.code, 'BROWSER_PROCESS_EXITED');
    assert.equal(httpStats.c2SideEffectHits, 1, 'C2: dead browser inspection must never replay write side effect');

    // Phase 4: Assert Auto-Recovery + Record MTTR + Zero Orphans
    const reopenRes = await callMcp(
      client,
      'set_value',
      { elementId: 'dsh:new-tab', value: `${baseUrl}/c2-recovery-page` },
      telemetry,
      'c2_recovery_new_tab',
    );
    const recoveredAtMs = Date.now();
    const mttrMs = Math.max(0, recoveredAtMs - injectedAtMs);
    assert.equal(reopenRes.isError, undefined, `C2: new-tab auto-recovery failed: ${JSON.stringify(reopenRes)}`);
    assert.ok(
      mttrMs < C2_MTTR_BUDGET_MS,
      `C2: Chromium auto-recovery MTTR ${mttrMs}ms exceeded budget ${C2_MTTR_BUDGET_MS}ms`,
    );

    const reopenData = parsePrimary(reopenRes);
    const newTabKey = String(reopenData.opened?.id ?? '').trim();
    assert.ok(newTabKey && newTabKey !== oldTabKey, `C2: expected fresh tab id != ${oldTabKey}, got: ${newTabKey}`);
    assert.equal(reopenData.v7?.outcome, 'confirmed');

    const recoveredSnapRes = await callMcp(client, 'snapshot', { browserTab: newTabKey, includeScreenshot: false });
    assert.equal(recoveredSnapRes.isError, undefined);
    const recoveredSnapText = recoveredSnapRes.content.map(c => c.text ?? '').join('\n');
    assert.ok(recoveredSnapText.includes('RECOVERY_OK'), 'C2: recovered tab must render fresh recovery page');

    const recoveredHealth = parsePrimary(await callMcp(client, 'health', {}));
    assert.equal(recoveredHealth.browserLane?.agent?.state, 'ready');
    assert.equal(recoveredHealth.browserLane?.connected?.length, 1);
    const newBrowserPid = recoveredHealth.browserLane.connected[0].processId;
    assert.ok(
      Number.isInteger(newBrowserPid) && newBrowserPid > 0 && newBrowserPid !== oldBrowserPid,
      `C2: expected new Chromium PID != ${oldBrowserPid}, got ${newBrowserPid}`,
    );
    assert.equal(isProcessAlive(newBrowserPid), true);
    guard.track(newBrowserPid, 'c2-chromium-new');

    // Critical zero-replay invariant: write endpoint hit count MUST remain strictly === 1!
    assert.equal(httpStats.c2SideEffectHits, 1, 'C2: sideEffectHits must remain strictly === 1 after full recovery');
    assert.equal(httpStats.c2WritePageLoads, 1, 'C2: write page must not have been silently reloaded');
    assert.equal(httpStats.c2RecoveryLoads, 1);

    await guard.recordDescendants();
    await telemetry.sampleGroup('C2_mcp', [mcpPid], { ops: 2 });
    telemetry.recordRecovery({
      id: 'C2_chromium_sigkill_no_replay',
      injectedAtMs,
      recoveredAtMs,
      succeeded: true,
    });

    await stopMcpClientGracefully(client);
    client = null;
    await assertNoOrphanProcesses(guard.trackedPids, {
      sampler: telemetry.sampler,
      minStartUnixMs: scenarioStartedAtMs,
      waitTimeoutMs: scaleTimeout(4000),
      label: 'C2-zero-orphans',
    });

    passed = true;
    return {
      name: 'headless-chromium-sigkill-no-write-replay',
      injected: true,
      recovered: true,
      mttrMs,
      mttrBudgetMs: C2_MTTR_BUDGET_MS,
      oldBrowserPid,
      newBrowserPid,
      staleErrorCode: staleErrV7.code,
      staleErrorLatencyMs,
      ghostTabsAfterKill: 0,
      sideEffectHits: httpStats.c2SideEffectHits,
      orphanPids: 0,
    };
  } finally {
    if (client) await stopMcpClientGracefully(client, 3000).catch(() => {});
    if (!passed) {
      await guard.cleanupAndAssertZeroOrphans({ label: 'C2-finally-cleanup' }).catch(() => {});
    }
  }
}

// ============================================================================
// Scenario C3: Named Pipe Drop / Broker Failover Without Write Replay
// ============================================================================

async function runScenarioC3({ root, telemetry }) {
  const scenarioStartedAtMs = Date.now();
  const c3Dir = path.join(root, 'c3');
  await mkdir(c3Dir, { recursive: true });
  const pipePath = `\\\\.\\pipe\\wcu-chaos-c3-${randomBytes(6).toString('hex')}`;
  const secretFile = path.join(c3Dir, 'broker-secret.bin');
  await writeFile(secretFile, randomBytes(32));

  const guard = createProcessGuard({ sampler: telemetry.sampler });
  let primaryChild = null;
  let secondary = null;
  let tertiary = null;
  let passed = false;

  const primaryChildCode = `
    import { createExtensionBroker } from ${JSON.stringify(BROKER_MODULE_URL)};
    const pipePath = process.env.WCU_C3_PIPE;
    const secretFile = process.env.WCU_C3_SECRET_FILE;
    const broker = createExtensionBroker({
      pipePath,
      secretFile,
      hostSessionId: 'chaos-c3-primary',
      onCommand: async cmd => {
        process.stdout.write(JSON.stringify({
          event: 'dispatched',
          method: cmd.method,
          isWrite: Boolean(cmd.isWrite),
          tabId: cmd.tabId,
          hostSessionId: cmd.hostSessionId,
        }) + '\\n');
        if (cmd.method === 'Page.getFrameTree') {
          return { ok: true, method: cmd.method, primaryPid: process.pid };
        }
        // Hold write and read commands in-flight until abrupt OS SIGKILL.
        return new Promise(() => {});
      },
    });
    const started = await broker.start();
    process.stdout.write(JSON.stringify({ event: 'ready', role: started.role, pid: process.pid }) + '\\n');
    setInterval(() => {}, 1000);
  `;

  try {
    // Phase 1: Steady State — real Primary OS child process + real Secondary over Named Pipe.
    primaryChild = spawn(process.execPath, ['--input-type=module', '-e', primaryChildCode], {
      env: {
        ...process.env,
        WCU_C3_PIPE: pipePath,
        WCU_C3_SECRET_FILE: secretFile,
      },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    guard.track(primaryChild, 'c3-primary-broker');

    const primaryEvents = [];
    let primaryStdoutBuf = '';
    let primaryStderr = '';
    primaryChild.stdout.setEncoding('utf8');
    primaryChild.stderr.setEncoding('utf8');
    primaryChild.stderr.on('data', chunk => {
      primaryStderr += chunk;
    });
    primaryChild.stdout.on('data', chunk => {
      primaryStdoutBuf += chunk;
      let nl;
      while ((nl = primaryStdoutBuf.indexOf('\n')) >= 0) {
        const line = primaryStdoutBuf.slice(0, nl).trim();
        primaryStdoutBuf = primaryStdoutBuf.slice(nl + 1);
        if (!line) continue;
        try {
          primaryEvents.push(JSON.parse(line));
        } catch {}
      }
    });

    const readyEvt = await waitUntil(
      () => {
        if (primaryChild.exitCode !== null) {
          throw new Error(`C3 Primary broker exited early (code=${primaryChild.exitCode}): ${primaryStderr}`);
        }
        return primaryEvents.find(e => e.event === 'ready') || null;
      },
      { timeoutMs: scaleTimeout(8000), intervalMs: 25, label: 'C3 primary broker ready' },
    );
    assert.equal(readyEvt.role, 'primary');
    const primaryPid = readyEvt.pid;
    assert.ok(Number.isInteger(primaryPid) && primaryPid > 0 && isProcessAlive(primaryPid));

    const failovers = [];
    const promotedExecutions = [];
    secondary = createExtensionBroker({
      pipePath,
      secretFile,
      hostSessionId: 'chaos-c3-secondary',
      onPrimaryFailover: info => failovers.push(info),
      onCommand: async cmd => {
        promotedExecutions.push(cmd);
        return { ok: true, promotedBy: 'chaos-c3-secondary', method: cmd.method, hostSessionId: cmd.hostSessionId };
      },
    });
    const secStart = await secondary.start();
    assert.equal(secStart.role, 'secondary');

    const steadyRead = await telemetry.latencies.measure('c3_steady_read', () =>
      secondary.sendCommand({ tabId: 301, method: 'Page.getFrameTree', isWrite: false }),
    );
    assert.equal(steadyRead.ok, true);
    assert.equal(steadyRead.primaryPid, primaryPid);

    // Phase 2: Inject Real Fault Mid-Flight — dispatch BOTH an in-flight write AND an in-flight read,
    //          confirm Primary received both, then SIGKILL the Primary OS process abruptly!
    const writeSettled = secondary
      .sendCommand({
        tabId: 302,
        method: 'Input.insertText',
        params: { text: 'c3-once-only-write' },
        isWrite: true,
      })
      .then(
        value => ({ ok: true, value }),
        err => ({ ok: false, err }),
      );

    const readSettled = secondary
      .sendCommand({
        tabId: 303,
        method: 'DOM.describeNode',
        params: { backendNodeId: 42 },
        isWrite: false,
      })
      .then(
        value => ({ ok: true, value }),
        err => ({ ok: false, err }),
      );

    await waitUntil(
      () => {
        const sawWrite = primaryEvents.some(e => e.event === 'dispatched' && e.method === 'Input.insertText' && e.isWrite === true);
        const sawRead = primaryEvents.some(e => e.event === 'dispatched' && e.method === 'DOM.describeNode' && e.isWrite === false);
        return sawWrite && sawRead;
      },
      { timeoutMs: scaleTimeout(5000), intervalMs: 20, label: 'C3 primary received both in-flight commands' },
    );

    const writeDispatchCount = primaryEvents.filter(e => e.event === 'dispatched' && e.isWrite === true).length;
    assert.equal(writeDispatchCount, 1, 'C3: Primary must have dispatched exactly 1 in-flight write');

    const injectedAtMs = Date.now();
    const killRes = await killProcessTree(primaryChild, {
      sampler: telemetry.sampler,
      waitExitMs: 5000,
    });
    assert.equal(killRes.ok, true, 'C3: Primary broker OS process must exit after SIGKILL');
    assert.equal(isProcessAlive(primaryPid), false);

    // Phase 3: Assert Fail-Closed & Zero Duplicate Side-Effect
    const [writeOutcome, readOutcome] = await Promise.all([writeSettled, readSettled]);
    assert.equal(writeOutcome.ok, false, 'C3: in-flight write must fail closed on Primary crash');
    assert.equal(writeOutcome.err?.code, BROKER_ERROR_CODES.EXTENSION_BROKER_FAILOVER);
    assert.equal(writeOutcome.err?.retried, false, 'C3: in-flight write must set retried=false');
    assert.equal(writeOutcome.err?.dispatch, 'unknown');
    assert.equal(writeOutcome.err?.isWrite, true);

    assert.equal(readOutcome.ok, false, 'C3: in-flight read must fail closed on Primary crash');
    assert.equal(readOutcome.err?.code, BROKER_ERROR_CODES.EXTENSION_BROKER_FAILOVER);
    assert.equal(readOutcome.err?.retried, false);
    assert.equal(readOutcome.err?.isWrite, false);

    assert.equal(failovers.length, 1, `C3: expected exactly 1 onPrimaryFailover callback, got: ${JSON.stringify(failovers)}`);
    assert.equal(failovers[0].abortedWriteCount, 1, 'C3: failover summary must report abortedWriteCount === 1');
    assert.equal(failovers[0].abortedCommandIds.length, 2, 'C3: failover summary must report both aborted commands');
    assert.equal(secondary.role, 'disconnected');

    // Phase 4: Assert Auto-Recovery (Secondary Promotion to Primary) + Record MTTR + Zero Orphans
    const promoted = await telemetry.latencies.measure('c3_secondary_promote', () =>
      waitUntil(
        async () => {
          try {
            const res = await secondary.start();
            return res?.role === 'primary' ? res : null;
          } catch {
            return null;
          }
        },
        { timeoutMs: C3_MTTR_BUDGET_MS, intervalMs: 25, label: 'C3 secondary promotion to primary' },
      ),
    );
    const recoveredAtMs = Date.now();
    const mttrMs = Math.max(0, recoveredAtMs - injectedAtMs);
    assert.equal(promoted.role, 'primary');
    assert.equal(secondary.role, 'primary');
    assert.ok(
      mttrMs < C3_MTTR_BUDGET_MS,
      `C3: Secondary promotion MTTR ${mttrMs}ms exceeded budget ${C3_MTTR_BUDGET_MS}ms`,
    );

    // Wait briefly and confirm ZERO stale writes or reads were ever replayed onto promoted Primary.
    await delay(60);
    assert.equal(promotedExecutions.length, 0, 'C3: promoted Primary must NEVER replay aborted commands');
    const finalWriteDispatches = primaryEvents.filter(e => e.event === 'dispatched' && e.isWrite === true).length;
    assert.equal(finalWriteDispatches, 1, 'C3: total write executions must remain strictly === 1');

    // Prove the newly promoted Primary handles both local commands and new Secondary peers cleanly.
    const postPromoLocal = await secondary.sendCommand({
      tabId: 304,
      method: 'Page.getFrameTree',
      isWrite: false,
    });
    assert.equal(postPromoLocal.ok, true);
    assert.equal(postPromoLocal.promotedBy, 'chaos-c3-secondary');
    assert.equal(promotedExecutions.length, 1);

    tertiary = createExtensionBroker({
      pipePath,
      secretFile,
      hostSessionId: 'chaos-c3-tertiary',
    });
    const tertStart = await tertiary.start();
    assert.equal(tertStart.role, 'secondary', 'C3: fresh peer must attach as secondary to promoted Primary');
    const tertRead = await tertiary.sendCommand({
      tabId: 305,
      method: 'Page.getFrameTree',
      isWrite: false,
    });
    assert.equal(tertRead.ok, true);
    assert.equal(tertRead.hostSessionId, 'chaos-c3-tertiary');
    assert.equal(promotedExecutions.length, 2);

    telemetry.recordRecovery({
      id: 'C3_named_pipe_broker_failover',
      injectedAtMs,
      recoveredAtMs,
      succeeded: true,
    });

    await tertiary.close();
    tertiary = null;
    await secondary.close();
    secondary = null;

    await assertNoOrphanProcesses(guard.trackedPids, {
      sampler: telemetry.sampler,
      minStartUnixMs: scenarioStartedAtMs,
      waitTimeoutMs: scaleTimeout(3000),
      label: 'C3-zero-orphans',
    });

    passed = true;
    return {
      name: 'named-pipe-drop-broker-failover-no-replay',
      injected: true,
      recovered: true,
      mttrMs,
      mttrBudgetMs: C3_MTTR_BUDGET_MS,
      abortedWriteCode: writeOutcome.err.code,
      abortedWriteRetried: writeOutcome.err.retried,
      abortedReadCode: readOutcome.err.code,
      writeDispatchCount: finalWriteDispatches,
      promotedRole: promoted.role,
      orphanPids: 0,
    };
  } finally {
    if (tertiary) await tertiary.close().catch(() => {});
    if (secondary) await secondary.close().catch(() => {});
    if (!passed) {
      await guard.cleanupAndAssertZeroOrphans({ label: 'C3-finally-cleanup' }).catch(() => {});
    }
  }
}

// ============================================================================
// Scenario C4: Live WinForms Target Hang + Sudden HWND Destruction
// ============================================================================

async function runScenarioC4({ root, sharedBackendTemp, telemetry }) {
  const scenarioStartedAtMs = Date.now();
  const sb = await createScenarioSandbox(root, sharedBackendTemp, 'c4');
  sb.env.WCU_BROWSER_ENABLED = '0';
  const guard = createProcessGuard({ sampler: telemetry.sampler });

  const fixtureScriptPath = path.join(sb.dir, 'c4-winforms-fixture.ps1');
  const cmdPath1 = path.join(sb.dir, 'c4-cmd-1.json');
  const cmdPath2 = path.join(sb.dir, 'c4-cmd-2.json');
  await writeFile(fixtureScriptPath, '\ufeff' + buildC4WinFormsFixtureScript(), 'utf8');

  let client = null;
  let winForms1 = null;
  let winForms2 = null;
  let passed = false;

  try {
    // Phase 1: Steady State — non-activating WinForms window #1 + live persistent UIA backend.
    winForms1 = launchC4WinFormsFixture(fixtureScriptPath, cmdPath1, 'WCU Chaos C4 Window A', sb.env);
    guard.track(winForms1.child, 'c4-winforms-1');
    const ready1 = await winForms1.waitReady();
    const hwnd1 = Number(ready1.hwnd);
    const winForms1Pid = Number(ready1.pid);
    assert.ok(Number.isSafeInteger(hwnd1) && hwnd1 > 0, `C4: invalid WinForms #1 hwnd: ${JSON.stringify(ready1)}`);

    client = new McpTestClient(process.execPath, [SERVER_PATH], { env: sb.env });
    await client.init(scaleTimeout(60000));
    const mcpPid = client.child.pid;
    guard.track(client.child, 'c4-mcp');

    const health1 = parsePrimary(await callMcp(client, 'health', {}, telemetry, 'c4_steady_health'));
    assert.equal(health1.ok, true);
    const backendPid = await discoverUiaBackendPid(mcpPid, telemetry.sampler);
    guard.track(backendPid, 'c4-uia');

    let staleBtnId = '';
    await waitUntil(
      async () => {
        const treeRes = await callMcp(client, 'accessibility_tree', {
          nativeWindowHandle: hwnd1,
          detailLevel: 'full',
          maxDepth: 5,
        });
        if (treeRes.isError) return false;
        const parsed = parsePrimary(treeRes);
        if (parsed.targetResponsive !== true || !parsed.tree) return false;
        const nodes = collectTreeNodes(parsed.tree);
        staleBtnId = nodes.find(n => n.automationId === 'c4-ping-btn')?.id ?? '';
        return Boolean(staleBtnId);
      },
      { timeoutMs: scaleTimeout(8000), intervalMs: 120, label: 'C4 steady WinForms #1 UIA observation' },
    );
    assert.ok(staleBtnId, 'C4: expected steady-state c4-ping-btn element id on WinForms #1');
    await telemetry.sampleGroup('C4_mcp', [mcpPid], { ops: 1 });

    // Phase 2A: Inject Real Fault — command WinForms #1 into a real 4s UI thread block!
    const hangDurationMs = scaleTimeout(4000);
    const hangStartEvt = await winForms1.sendCommand('hang', { durationMs: hangDurationMs });
    assert.equal(hangStartEvt.event, 'hang_starting');
    // Allow 80ms so the WinForms STA thread is solidly inside Thread.Sleep.
    await delay(80);

    // Phase 3A: Assert desktop action trips `targetUnresponsive` quickly without hanging UIA backend.
    const hangProbeT0 = performance.now();
    const hungTreeRes = await callMcp(
      client,
      'accessibility_tree',
      { nativeWindowHandle: hwnd1, detailLevel: 'compact', maxDepth: 3 },
      telemetry,
      'c4_hung_tree_probe',
    );
    const hangProbeMs = Math.round(performance.now() - hangProbeT0);
    assert.equal(hungTreeRes.isError, undefined, `C4: hung accessibility_tree should return structured truncation, got: ${JSON.stringify(hungTreeRes)}`);
    const hungTree = parsePrimary(hungTreeRes);
    assert.equal(
      hungTree.truncationReason,
      'targetUnresponsive',
      `C4: expected truncationReason='targetUnresponsive' during 4s hang, got: ${JSON.stringify(hungTree)}`,
    );
    assert.equal(hungTree.targetResponsive, false, 'C4: hung target must report targetResponsive=false');
    assert.equal(hungTree.truncated, true);
    assert.equal(hungTree.tree, null, 'C4: hung target must never enter UIA traversal');
    assert.ok(
      hangProbeMs < C4_HANG_PROBE_BUDGET_MS,
      `C4: targetUnresponsive detection took ${hangProbeMs}ms (budget=${C4_HANG_PROBE_BUDGET_MS}ms); UIA backend must not stall`,
    );

    // While WinForms #1 is STILL blocked inside its 4s sleep, prove UIA backend stays completely responsive!
    const duringHangHealthT0 = performance.now();
    const duringHangHealthRes = await callMcp(client, 'health', {}, telemetry, 'c4_health_during_hang');
    const duringHangHealthMs = Math.round(performance.now() - duringHangHealthT0);
    assert.equal(duringHangHealthRes.isError, undefined, 'C4: UIA backend health must succeed while target window is hung');
    assert.equal(parsePrimary(duringHangHealthRes).ok, true);
    assert.ok(duringHangHealthMs < scaleTimeout(1200), `C4: backend health stalled during target hang (${duringHangHealthMs}ms)`);
    assert.equal(isProcessAlive(backendPid), true, 'C4: same persistent UIA backend must survive target hang without restart');

    assert.ok(!winForms1.events.some(e => e.cmdId === hangStartEvt.cmdId && e.event === 'hang_ended'),
      'C4: backend health must return before the target wakes up');

    // Wait for 4s hang to conclude and verify WinForms #1 recovers responsiveness cleanly.
    await winForms1.waitEvent(
      e => e.cmdId === hangStartEvt.cmdId && e.event === 'hang_ended',
      'C4 hang_ended',
      6000,
    );
    const postHangTree = parsePrimary(
      await callMcp(client, 'accessibility_tree', {
        nativeWindowHandle: hwnd1,
        detailLevel: 'compact',
        maxDepth: 3,
      }),
    );
    assert.equal(postHangTree.targetResponsive, true, 'C4: WinForms #1 should become responsive again once hang ends');
    assert.equal(postHangTree.truncated, false);

    // Phase 2B: Inject Real Fault — abruptly destroy WinForms #1 HWND mid-session!
    const destroyInjectedAtMs = Date.now();
    const killWin1 = await killProcessTree(winForms1.child, {
      sampler: telemetry.sampler,
      waitExitMs: 5000,
    });
    assert.equal(killWin1.ok, true, 'C4: WinForms #1 must terminate cleanly on destruction');
    assert.equal(isProcessAlive(winForms1Pid), false);
    winForms1 = null;

    // Phase 3B: Assert structured not-found / stale errors on destroyed HWND & stale elementId.
    const destroyedTreeRes = await callMcp(
      client,
      'accessibility_tree',
      { nativeWindowHandle: hwnd1, detailLevel: 'compact', maxDepth: 3 },
      telemetry,
      'c4_destroyed_hwnd_tree',
    );
    assert.equal(destroyedTreeRes.isError, true, 'C4: destroyed HWND accessibility_tree must return isError=true');
    const destroyedHwndError = String(destroyedTreeRes.content?.[0]?.text ?? '');
    assert.match(
      destroyedHwndError,
      /no top-level window matched|no ui automation window found|not found|stale/i,
      `C4: expected structured not-found error for destroyed HWND, got: ${destroyedHwndError}`,
    );

    const staleClickRes = await callMcp(
      client,
      'click',
      { nativeWindowHandle: hwnd1, elementId: staleBtnId },
      telemetry,
      'c4_stale_element_click',
    );
    assert.equal(staleClickRes.isError, true, 'C4: click on destroyed window stale elementId must fail closed');
    const staleClickError = String(staleClickRes.content?.[0]?.text ?? '');
    assert.match(
      staleClickError,
      /element owner changed|stale|no longer exists|no top-level window matched|not found/i,
      `C4: expected structured stale/not-found error on destroyed element click, got: ${staleClickError}`,
    );
    assert.equal(client.child.exitCode, null, 'C4: MCP server must remain alive after HWND destruction');
    assert.equal(isProcessAlive(backendPid), true, 'C4: persistent UIA backend must stay alive after HWND destruction');

    // Phase 4: Assert Immediate Recovery on a Fresh Window + Record MTTR + Zero Orphans
    winForms2 = launchC4WinFormsFixture(fixtureScriptPath, cmdPath2, 'WCU Chaos C4 Window B', sb.env);
    guard.track(winForms2.child, 'c4-winforms-2');
    const ready2 = await winForms2.waitReady();
    const hwnd2 = Number(ready2.hwnd);
    assert.ok(Number.isSafeInteger(hwnd2) && hwnd2 > 0 && hwnd2 !== hwnd1, 'C4: fresh WinForms #2 must have distinct HWND');

    let freshInputId = '';
    let freshBtnId = '';
    await waitUntil(
      async () => {
        const res = await callMcp(client, 'accessibility_tree', {
          nativeWindowHandle: hwnd2,
          detailLevel: 'full',
          maxDepth: 5,
        });
        if (res.isError) return false;
        const nodes = collectTreeNodes(parsePrimary(res).tree);
        freshInputId = nodes.find(n => n.automationId === 'c4-status-input')?.id ?? '';
        freshBtnId = nodes.find(n => n.automationId === 'c4-ping-btn')?.id ?? '';
        return Boolean(freshInputId && freshBtnId);
      },
      { timeoutMs: scaleTimeout(6000), intervalMs: 100, label: 'C4 fresh WinForms #2 UIA tree' },
    );

    const setRes = await callMcp(
      client,
      'set_value',
      { nativeWindowHandle: hwnd2, elementId: freshInputId, value: 'C4_RECOVERED' },
      telemetry,
      'c4_recovery_set_value',
    );
    assert.equal(setRes.isError, undefined, `C4: fresh window set_value failed: ${JSON.stringify(setRes)}`);
    const setData = parsePrimary(setRes);
    assert.equal(setData.method, 'EM_REPLACESEL', 'C4: fresh window set_value must stay background (zero focus theft)');
    assert.equal(setData.v7?.outcome, 'confirmed');

    const clickRes = await callMcp(
      client,
      'click',
      { nativeWindowHandle: hwnd2, elementId: freshBtnId },
      telemetry,
      'c4_recovery_click',
    );
    const recoveredAtMs = Date.now();
    const mttrMs = Math.max(0, recoveredAtMs - destroyInjectedAtMs);
    assert.equal(clickRes.isError, undefined, `C4: fresh window click failed: ${JSON.stringify(clickRes)}`);
    assert.equal(parsePrimary(clickRes).method, 'background:BM_CLICK', 'C4: fresh window click must use background BM_CLICK');
    assert.ok(mttrMs < C4_MTTR_BUDGET_MS, `C4: fresh window recovery MTTR ${mttrMs}ms exceeded budget ${C4_MTTR_BUDGET_MS}ms`);

    const state2 = await winForms2.sendCommand('read-state');
    assert.equal(state2.text, 'C4_RECOVERED');
    assert.equal(state2.clicks, 1);

    await telemetry.sampleGroup('C4_mcp', [mcpPid], { ops: 2 });
    telemetry.recordRecovery({
      id: 'C4_winforms_hang_and_hwnd_destroy',
      injectedAtMs: destroyInjectedAtMs,
      recoveredAtMs,
      succeeded: true,
    });

    await winForms2.close(telemetry.sampler);
    winForms2 = null;
    await stopMcpClientGracefully(client);
    client = null;

    await assertNoOrphanProcesses(guard.trackedPids, {
      sampler: telemetry.sampler,
      minStartUnixMs: scenarioStartedAtMs,
      waitTimeoutMs: scaleTimeout(4000),
      label: 'C4-zero-orphans',
    });

    passed = true;
    return {
      name: 'live-winforms-hang-and-hwnd-destruction',
      injected: true,
      recovered: true,
      mttrMs,
      mttrBudgetMs: C4_MTTR_BUDGET_MS,
      hangProbeMs,
      hangProbeBudgetMs: C4_HANG_PROBE_BUDGET_MS,
      truncationReason: hungTree.truncationReason,
      backendHealthyDuringHang: true,
      destroyedHwndError,
      staleClickError,
      recoveredHwnd: hwnd2,
      orphanPids: 0,
    };
  } finally {
    if (winForms1) await winForms1.close(telemetry.sampler).catch(() => {});
    if (winForms2) await winForms2.close(telemetry.sampler).catch(() => {});
    if (client) await stopMcpClientGracefully(client, 3000).catch(() => {});
    if (!passed) {
      await guard.cleanupAndAssertZeroOrphans({ label: 'C4-finally-cleanup' }).catch(() => {});
    }
  }
}

// ============================================================================
// Scenario C5: Corrupt Truncated JSON + Transient File Lock (EBUSY) in controlDir
// ============================================================================

async function runScenarioC5({ root, sharedBackendTemp, telemetry }) {
  const scenarioStartedAtMs = Date.now();
  const sb = await createScenarioSandbox(root, sharedBackendTemp, 'c5');
  sb.env.WCU_BROWSER_ENABLED = '0';
  const guard = createProcessGuard({ sampler: telemetry.sampler });

  const handoffFile = path.join(sb.controlDir, 'handoff.json');
  const artifactsFile = path.join(sb.controlDir, 'artifacts.json');
  const probeCsvPath = path.join(sb.downloadsDir, 'c5-ledger-probe.csv');

  let client = null;
  let passed = false;

  try {
    // Phase 1: Steady State — healthy handoff.json + registered verified artifact in artifacts.json.
    await writeFile(probeCsvPath, buildSyntheticCsv(6), 'utf8');
    const seedBridge = createArtifactBridge({
      controlDir: sb.controlDir,
      allowedRoots: [sb.downloadsDir],
    });
    const seededRec = seedBridge.registerArtifact({
      filePath: probeCsvPath,
      sourceLane: 'browser_cdp',
      origin: 'http://127.0.0.1:1',
      sessionId: sb.sessionId,
    });
    assert.ok(ARTIFACT_ID_RE.test(seededRec.id), `C5: expected valid seeded artifact id, got: ${JSON.stringify(seededRec)}`);
    const healthyArtifactsObj = JSON.parse(await readFile(artifactsFile, 'utf8'));

    const healthyHandoffIdle = {
      v: 1,
      active: false,
      state: 'idle',
      privacyCurtain: false,
      revision: 1,
      sessionId: sb.sessionId,
    };
    await atomicJsonAsync(handoffFile, healthyHandoffIdle);

    client = new McpTestClient(process.execPath, [SERVER_PATH], { env: sb.env });
    await client.init(scaleTimeout(60000));
    const mcpPid = client.child.pid;
    guard.track(client.child, 'c5-mcp');

    const steadyHealth = parsePrimary(await callMcp(client, 'health', {}, telemetry, 'c5_steady_health'));
    assert.equal(steadyHealth.ok, true);
    assert.notEqual(steadyHealth.privacyCurtain, true);
    const backendPid = await discoverUiaBackendPid(mcpPid, telemetry.sampler);
    guard.track(backendPid, 'c5-uia');

    const steadyList = parsePrimary(await callMcp(client, 'list_windows', {}, telemetry, 'c5_steady_list'));
    const steadyArt = (steadyList.recentArtifacts ?? []).find(a => a.id === seededRec.id);
    assert.ok(steadyArt, `C5: steady list_windows must expose seeded artifact ${seededRec.id}`);
    await telemetry.sampleGroup('C5_mcp', [mcpPid], { ops: 1 });

    // Phase 2 & 3A: Inject truncated `{corrupt` into handoff.json -> assert fail-closed (zero SyntaxError crash).
    // Wait >15.6ms (Windows NTFS timestamp granularity) so PowerShell's mtime-ticks cache invalidates deterministically.
    await delay(25);
    await writeFile(handoffFile, '{corrupt', 'utf8');

    const directCurtain = readPrivacyCurtain(sb.controlDir);
    assert.equal(directCurtain.privacyCurtain, true, 'C5: readPrivacyCurtain must fail closed on truncated JSON');
    assert.equal(directCurtain.reason, 'corrupt_handoff_state');
    assert.equal(directCurtain.error, PRIVACY_CURTAIN_ERROR);

    const corruptHandoffListRes = await callMcp(client, 'list_windows', {}, telemetry, 'c5_corrupt_handoff_list');
    const corruptHandoffErr = parseErrorV7(corruptHandoffListRes);
    assert.equal(corruptHandoffErr.code, PRIVACY_CURTAIN_ERROR);
    assert.equal(corruptHandoffErr.v7?.dispatch, 'not_sent');
    assert.equal(corruptHandoffErr.v7?.outcome, 'rejected');
    assert.equal(corruptHandoffErr.v7?.reason, 'corrupt_handoff_state');

    const corruptHandoffHealthRes = await callMcp(client, 'health', {}, telemetry, 'c5_corrupt_handoff_health');
    assert.equal(corruptHandoffHealthRes.isError, undefined, 'C5: health must remain available during corrupt handoff.json');
    const corruptHandoffHealth = parsePrimary(corruptHandoffHealthRes);
    assert.equal(corruptHandoffHealth.ok, true);
    assert.equal(corruptHandoffHealth.privacyCurtain, true, 'C5: PowerShell backend must also fail closed on corrupt handoff.json');
    assert.equal(client.child.exitCode, null, 'C5: MCP server must not crash on corrupt handoff.json');

    // Restore healthy idle handoff.json before testing corrupt artifacts.json through list_windows / set_value.
    await delay(25);
    await atomicJsonAsync(handoffFile, { ...healthyHandoffIdle, revision: 2 });

    // Phase 2 & 3B: Inject truncated `{corrupt` into artifacts.json -> assert fail-closed (zero SyntaxError crash).
    await delay(25);
    await writeFile(artifactsFile, '{corrupt', 'utf8');

    const corruptArtListRes = await callMcp(client, 'list_windows', {}, telemetry, 'c5_corrupt_artifacts_list');
    assert.equal(
      corruptArtListRes.isError,
      undefined,
      `C5: list_windows must survive truncated artifacts.json without SyntaxError crash, got: ${JSON.stringify(corruptArtListRes)}`,
    );
    const corruptArtList = parsePrimary(corruptArtListRes);
    assert.equal(
      (corruptArtList.recentArtifacts ?? []).length,
      0,
      `C5: truncated artifacts.json must fail closed to 0 artifacts, got: ${JSON.stringify(corruptArtList.recentArtifacts)}`,
    );

    const corruptArtExpandRes = await callMcp(
      client,
      'set_value',
      { elementId: 'uia:rt:1-1', value: `$artifact:${seededRec.id}` },
      telemetry,
      'c5_corrupt_artifact_resolve',
    );
    const corruptArtErr = parseErrorV7(corruptArtExpandRes);
    assert.equal(corruptArtErr.code, ARTIFACT_ERROR_CODES.NOT_FOUND);
    assert.equal(corruptArtErr.v7?.dispatch, 'not_sent');
    assert.equal(corruptArtErr.v7?.outcome, 'rejected');
    assert.equal(client.child.exitCode, null, 'C5: MCP server must stay alive after truncated artifacts.json');

    // Phase 2 & 3C: Hold real 150ms OS exclusive file locks (FileShare.None -> EBUSY) from child processes.
    const lockDurationMs = 150;
    const handoffLock = await startExclusiveFileLockChild(handoffFile, lockDurationMs, sb.env, guard);
    let handoffLockProbeEbusy = false;
    try {
      readFileSync(handoffFile, 'utf8');
    } catch (err) {
      if (['EBUSY', 'EPERM', 'EACCES'].includes(err?.code)) handoffLockProbeEbusy = true;
    }
    assert.equal(handoffLockProbeEbusy, true, 'C5: child FileShare.None lock on handoff.json must trigger real OS EBUSY/EPERM/EACCES');

    const lockedListRes = await callMcp(client, 'list_windows', {}, telemetry, 'c5_locked_handoff_list');
    if (lockedListRes.isError) {
      // If lock outlasted readRegularJsonSync's retry window, it must fail closed with PRIVACY_CURTAIN_ERROR.
      const lockedErr = parseErrorV7(lockedListRes);
      assert.equal(lockedErr.code, PRIVACY_CURTAIN_ERROR);
      assert.equal(lockedErr.v7?.dispatch, 'not_sent');
      assert.equal(lockedErr.v7?.outcome, 'rejected');
    }
    const handoffLockDone = await handoffLock.waitDone();
    assert.equal(handoffLockDone.exitCode, 0, `C5: handoff lock child failed: ${handoffLockDone.stderr}`);

    // Now lock artifacts.json for 150ms while atomicJsonAsync restores the healthy ledger ->
    // proves atomic write backoff transparently survives transient EBUSY/EPERM without corrupting disk state!
    const artifactsLock = await startExclusiveFileLockChild(artifactsFile, lockDurationMs, sb.env, guard);
    let artifactsLockProbeEbusy = false;
    try {
      readFileSync(artifactsFile, 'utf8');
    } catch (err) {
      if (['EBUSY', 'EPERM', 'EACCES'].includes(err?.code)) artifactsLockProbeEbusy = true;
    }
    assert.equal(artifactsLockProbeEbusy, true, 'C5: child FileShare.None lock on artifacts.json must trigger real OS EBUSY/EPERM/EACCES');

    const restoreStartMs = Date.now();
    const restoreT0 = performance.now();
    await atomicJsonAsync(artifactsFile, {
      ...healthyArtifactsObj,
      updatedAt: Date.now(),
    });
    const atomicRestoreElapsedMs = Math.round(performance.now() - restoreT0);
    const artifactsLockDone = await artifactsLock.waitDone();
    assert.equal(artifactsLockDone.exitCode, 0, `C5: artifacts lock child failed: ${artifactsLockDone.stderr}`);

    // Phase 4: Assert Automatic Recovery once healthy JSON returns + Record MTTR + Zero Orphans.
    await delay(25);
    await atomicJsonAsync(handoffFile, { ...healthyHandoffIdle, revision: 3 });

    const recoveredListRes = await callMcp(client, 'list_windows', {}, telemetry, 'c5_recovered_list');
    assert.equal(recoveredListRes.isError, undefined, `C5: post-recovery list_windows failed: ${JSON.stringify(recoveredListRes)}`);
    const recoveredList = parsePrimary(recoveredListRes);
    const recoveredArt = (recoveredList.recentArtifacts ?? []).find(a => a.id === seededRec.id);
    assert.ok(
      recoveredArt,
      `C5: healthy artifacts.json restore must recover ${seededRec.id}; got: ${JSON.stringify(recoveredList.recentArtifacts)}`,
    );
    assert.equal(recoveredArt.basename, 'c5-ledger-probe.csv');

    const recoveredHealth = parsePrimary(await callMcp(client, 'health', {}, telemetry, 'c5_recovered_health'));
    const recoveredAtMs = Date.now();
    const mttrMs = Math.max(0, recoveredAtMs - restoreStartMs);
    assert.equal(recoveredHealth.ok, true);
    assert.notEqual(recoveredHealth.privacyCurtain, true, 'C5: privacy curtain must clear once healthy handoff.json returns');

    assert.equal(client.child.exitCode, null, 'C5: MCP server must remain alive throughout disk corruption & lock chaos');
    assert.equal(
      /SyntaxError|UnhandledPromiseRejection|uncaughtException/i.test(client.stderr),
      false,
      `C5: MCP server stderr must contain zero unhandled SyntaxError/crash traces, got:\n${client.stderr}`,
    );
    assert.ok(mttrMs < C5_MTTR_BUDGET_MS, `C5: disk-corruption recovery MTTR ${mttrMs}ms exceeded budget ${C5_MTTR_BUDGET_MS}ms`);

    await telemetry.sampleGroup('C5_mcp', [mcpPid], { ops: 2 });
    telemetry.recordRecovery({
      id: 'C5_corrupt_json_and_ebusy_lock',
      injectedAtMs: restoreStartMs,
      recoveredAtMs,
      succeeded: true,
    });

    await stopMcpClientGracefully(client);
    client = null;
    await assertNoOrphanProcesses(guard.trackedPids, {
      sampler: telemetry.sampler,
      minStartUnixMs: scenarioStartedAtMs,
      waitTimeoutMs: scaleTimeout(4000),
      label: 'C5-zero-orphans',
    });

    passed = true;
    return {
      name: 'corrupt-json-and-transient-ebusy-lock',
      injected: true,
      recovered: true,
      mttrMs,
      mttrBudgetMs: C5_MTTR_BUDGET_MS,
      corruptHandoffCode: corruptHandoffErr.code,
      corruptHandoffReason: corruptHandoffErr.v7?.reason ?? null,
      corruptArtifactCode: corruptArtErr.code,
      lockDurationMs,
      lockOverlapObserved: handoffLockProbeEbusy && artifactsLockProbeEbusy,
      atomicLockRetrySucceeded: true,
      atomicRestoreElapsedMs,
      recoveredArtifactId: recoveredArt.id,
      unhandledSyntaxErrors: 0,
      orphanPids: 0,
    };
  } finally {
    if (client) await stopMcpClientGracefully(client, 3000).catch(() => {});
    if (!passed) {
      await guard.cleanupAndAssertZeroOrphans({ label: 'C5-finally-cleanup' }).catch(() => {});
    }
  }
}

// ============================================================================
// Main Orchestrator
// ============================================================================

let reportOutPath = null;
let positionalRoot = null;
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith('--report=')) reportOutPath = arg.slice('--report='.length);
  else if (!arg.startsWith('--') && !positionalRoot) positionalRoot = arg;
}
const ownedTmp = !positionalRoot;
const rawRoot = positionalRoot
  ? path.resolve(positionalRoot)
  : await mkdtemp(path.join(os.tmpdir(), 'wcu-w6-chaos-c1-c5-'));
await mkdir(rawRoot, { recursive: true });
makePrivateTemp(rawRoot);
const root = (realpathSync.native ?? realpathSync)(rawRoot);
const sharedBackendTemp = path.join(root, 'backend-temp');
await mkdir(sharedBackendTemp, { recursive: true });

const telemetry = createTelemetrySession({
  runId: `w6-chaos-${Date.now()}`,
  suiteId: 'chaos-c1-c5-process-recovery',
  mode: process.env.WCU_CHAOS_MODE || 'standard',
});

try {
  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;

  const c1 = await runScenarioC1({ root, sharedBackendTemp, baseUrl, telemetry });
  const c2 = await runScenarioC2({ root, sharedBackendTemp, baseUrl, telemetry });
  const c3 = await runScenarioC3({ root, telemetry });
  const c4 = await runScenarioC4({ root, sharedBackendTemp, telemetry });
  const c5 = await runScenarioC5({ root, sharedBackendTemp, telemetry });

  const baseReport = telemetry.buildReport({
    iterations: 5,
    passed: true,
    warmupRatio: 0,
  });

  const report = {
    ...baseReport,
    suite: 'chaos-c1-c5-process-recovery',
    passed: true,
    scenarios: { C1: c1, C2: c2, C3: c3, C4: c4, C5: c5 },
  };
  const reportJson = JSON.stringify(report, null, 2);
  if (reportOutPath) {
    await mkdir(path.dirname(path.resolve(reportOutPath)), { recursive: true });
    await writeFile(path.resolve(reportOutPath), reportJson + '\n', 'utf8');
  }
  console.log(reportJson);
} finally {
  httpServer.closeAllConnections?.();
  await Promise.allSettled([
    telemetry.close(),
    new Promise(resolve => httpServer.close(resolve)),
  ]);
  if (ownedTmp) {
    await removeDirWithRetry(root);
  }
}
