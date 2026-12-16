// Wave 5 Stage 3 — Continuous Cross-Lane E2E Experience Benchmark (Suite 183)
//
// Exercises a single uninterrupted real cross-lane workflow end-to-end using:
//   - One real `node mcp/server.mjs` MCP process (zero mocks)
//   - Real headless Chromium over a local loopback HTTP fixture (zero external network)
//   - Real non-activating WinForms desktop application (ShowWithoutActivation = true,
//     zero physical mouse/keyboard pollution)
//   - Isolated private temp directory (`makePrivateTemp`) + automatic cleanup
//
// Continuous 6-step benchmark flow:
//   Step 1: Browser opens local workbench via dsh:new-tab, downloads real 42-row
//           `q4-report.csv`, verifies file on disk and records `$artifact:art_xxxxxxxx`.
//   Step 2: Single `list_windows` discovers active browser tab, real WinForms HWND,
//           and `recentArtifacts` entry together.
//   Step 3: Desktop `set_value` passes `$artifact:<id>` (in-place TOCTOU expansion),
//           clicks "Verify CSV" via background BM_CLICK, reads disk CSV -> "VERIFIED_ROWS=42",
//           and verifies desktop v7 4-state + `changesSummary`.
//   Step 4: Controlled fault injection & handoff recovery:
//           4a) Rejected executable/invalid `$artifact` returns structured v7
//               (`dispatch: 'not_sent', outcome: 'rejected'`) with 0 crashes & 0 state loss.
//           4b) Deterministic pause/resume via `handoff.json` privacyCurtain +
//               `handoff-focus.json` returning to original browser tab with 0 state loss.
//   Step 5: Backfills "VERIFIED_ROWS=42" and submits directly on the original browser tab
//           (zero reload/renavigation), asserting loopback HTTP server receipt & "SUBMITTED_OK".
//   Step 6: Compiles `controlDir/turn-trace.jsonl` via `compileTurnTraceToDraft` into a
//           `mixed_workflow_draft` covering both `browser` and `desktop` with zero plaintext,
//           zero printable single-char keys, and zero local path leakage.

import assert from 'node:assert/strict';
import { psDotSourceCoreReferences } from './netfx-helpers.mjs';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { ARTIFACT_ID_RE, createArtifactBridge } from '../mcp/artifact-bridge.mjs';
import { compileTurnTraceToDraft, readRedactedTurnTrace } from '../mcp/workflow-http.mjs';
import { McpTestClient } from './mcp-test-client.mjs';
import { makePrivateTemp } from './private-temp.mjs';

if (process.platform !== 'win32') {
  throw new Error('Continuous cross-lane E2E benchmark requires Windows.');
}

const PFX = 'windows_computer_use_';
const SERVER_PATH = fileURLToPath(new URL('../mcp/server.mjs', import.meta.url));
const POWERSHELL = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';
const EXPECTED_CSV_ROWS = 42;
const EXPECTED_RESULT_TEXT = `VERIFIED_ROWS=${EXPECTED_CSV_ROWS}`;
const LOCAL_PATH_LEAK_RE = /(?:file:\/\/|[A-Za-z]:\\|\\\\[^\\\s]+\\|(?:^|["'\s])\/(?:Users|home)\/)/i;
const FORBIDDEN_PLAINTEXT_KEYS = new Set([
  'value',
  'rawValue',
  'rawValues',
  'typedText',
  'inputText',
  'clipboard',
  'password',
]);

function parsePrimary(res) {
  assert.ok(Array.isArray(res?.content) && res.content.length >= 1, `Invalid MCP tool response: ${JSON.stringify(res)}`);
  return JSON.parse(res.content[0].text);
}

function parseErrorV7(res) {
  assert.equal(res?.isError, true, `Expected isError=true, got: ${JSON.stringify(res)}`);
  assert.ok(Array.isArray(res.content) && res.content.length >= 2, `Expected structured v7 error in content[1], got: ${JSON.stringify(res)}`);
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

function walkObjects(node, visit, trail = '$') {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) walkObjects(node[i], visit, `${trail}[${i}]`);
    return;
  }
  visit(node, trail);
  for (const [k, v] of Object.entries(node)) walkObjects(v, visit, `${trail}.${k}`);
}

function assertCleanDraftNoLeaks(draft, forbiddenSubstrings) {
  walkObjects(draft, (obj, trail) => {
    for (const key of FORBIDDEN_PLAINTEXT_KEYS) {
      assert.equal(Object.hasOwn(obj, key), false, `Draft leaked forbidden plaintext key "${key}" at ${trail}`);
    }
    if (Object.hasOwn(obj, 'key') && typeof obj.key === 'string') {
      assert.equal(/^\S$/u.test(obj.key), false, `Draft leaked single printable key "${obj.key}" at ${trail}`);
      assert.equal(/^shift\+\S$/iu.test(obj.key), false, `Draft leaked Shift+<char> key "${obj.key}" at ${trail}`);
    }
  });
  const json = JSON.stringify(draft);
  assert.equal(LOCAL_PATH_LEAK_RE.test(json), false, `Draft JSON matched local path leak regex: ${json}`);
  for (const secret of forbiddenSubstrings) {
    if (!secret) continue;
    assert.equal(json.includes(secret), false, `Draft JSON leaked forbidden substring "${secret}"`);
  }
}

function buildSyntheticCsv(rowCount) {
  const lines = ['row_id,region,amount'];
  for (let i = 1; i <= rowCount; i++) {
    lines.push(`ROW-${String(i).padStart(3, '0')},R${(i % 4) + 1},${(100 + i * 7.25).toFixed(2)}`);
  }
  return lines.join('\n') + '\n';
}

// Persistent hidden PowerShell sampler that reports WorkingSet64 and PeakWorkingSet64
// via .NET System.Diagnostics.Process with zero visible console window.
function createProcessRssSampler(env) {
  const samplerCmd = [
    "$ErrorActionPreference='SilentlyContinue'",
    'while($null -ne ($line = [Console]::In.ReadLine())){',
    '  $t = $line.Trim(); if(-not $t){ continue }',
    '  $p = 0; if(-not [int]::TryParse($t,[ref]$p)){ continue }',
    '  try {',
    '    $proc = [System.Diagnostics.Process]::GetProcessById($p)',
    '    $proc.Refresh()',
    '    [Console]::WriteLine((@{ pid=$p; ws=$proc.WorkingSet64; peak=$proc.PeakWorkingSet64 } | ConvertTo-Json -Compress))',
    '  } catch {',
    '    [Console]::WriteLine((@{ pid=$p; ws=0; peak=0 } | ConvertTo-Json -Compress))',
    '  }',
    '}',
  ].join('; ');

  const child = spawn(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', samplerCmd], {
    env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let buf = '';
  const waiters = [];
  let peakBytes = 0;

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let parsed = null;
      try { parsed = JSON.parse(line); } catch { continue; }
      const ws = Number(parsed?.ws) || 0;
      const peak = Number(parsed?.peak) || 0;
      if (ws > peakBytes) peakBytes = ws;
      if (peak > peakBytes) peakBytes = peak;
      const next = waiters.shift();
      if (next) next.resolve({ ws, peak, peakBytes });
    }
  });
  child.on('exit', () => {
    while (waiters.length) waiters.shift().resolve({ ws: 0, peak: 0, peakBytes });
  });

  async function sample(pid) {
    if (!Number.isInteger(pid) || pid <= 0 || child.exitCode !== null || child.stdin.destroyed) {
      return { ws: 0, peak: 0, peakBytes };
    }
    return await new Promise(resolve => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex(w => w.resolve === resolve);
        if (idx >= 0) waiters.splice(idx, 1);
        resolve({ ws: 0, peak: 0, peakBytes });
      }, 2000);
      waiters.push({
        resolve: val => {
          clearTimeout(timer);
          resolve(val);
        },
      });
      try {
        child.stdin.write(`${pid}\n`);
      } catch {
        clearTimeout(timer);
        resolve({ ws: 0, peak: 0, peakBytes });
      }
    });
  }

  async function close() {
    try { child.stdin.end(); } catch {}
    for (let i = 0; i < 40 && child.exitCode === null; i++) await delay(50);
    if (child.exitCode === null) {
      try { child.kill(); } catch {}
    }
  }

  return {
    sample,
    getPeakMb: () => Number((peakBytes / (1024 * 1024)).toFixed(2)),
    close,
  };
}

function buildWinFormsFixtureScript() {
  return `# Isolated non-activating WinForms CSV verifier fixture (W5S3 Continuous E2E Benchmark).
param([string]$CommandPath)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
${psDotSourceCoreReferences()}
Add-Type -ReferencedAssemblies (Get-HelperReferences) -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public class W5S3InactiveVerifierForm : Form {
  protected override bool ShowWithoutActivation { get { return true; } }
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
}
'@

[void][W5S3InactiveVerifierForm]::SetProcessDpiAwarenessContext([IntPtr](-4))

$form = New-Object W5S3InactiveVerifierForm
$form.Text = 'WCU E2E CSV Verifier'
$form.Width = 560
$form.Height = 250
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.Location = New-Object System.Drawing.Point 80, 80
$form.BackColor = [System.Drawing.Color]::FromArgb(246, 249, 252)

$pathLabel = New-Object System.Windows.Forms.Label
$pathLabel.Text = 'CSV File Path:'
$pathLabel.Left = 20; $pathLabel.Top = 18; $pathLabel.Width = 140

$pathBox = New-Object System.Windows.Forms.TextBox
$pathBox.Name = 'csv-path-input'
$pathBox.AccessibleName = 'CSV File Path'
$pathBox.Text = ''
$pathBox.Left = 20; $pathBox.Top = 42; $pathBox.Width = 500

$verifyBtn = New-Object System.Windows.Forms.Button
$verifyBtn.Name = 'verify-csv-btn'
$verifyBtn.AccessibleName = 'Verify CSV'
$verifyBtn.Text = 'Verify CSV'
$verifyBtn.Left = 20; $verifyBtn.Top = 80; $verifyBtn.Width = 160; $verifyBtn.Height = 34

$resultBox = New-Object System.Windows.Forms.TextBox
$resultBox.Name = 'verify-result-output'
$resultBox.AccessibleName = 'Verification Output'
$resultBox.ReadOnly = $true
$resultBox.Text = 'PENDING'
$resultBox.Left = 20; $resultBox.Top = 128; $resultBox.Width = 500

$resultLabel = New-Object System.Windows.Forms.Label
$resultLabel.Name = 'verify-result-label'
$resultLabel.Text = 'PENDING'
$resultLabel.Left = 20; $resultLabel.Top = 164; $resultLabel.Width = 500; $resultLabel.Height = 28

$script:verifyClicks = 0
$verifyBtn.Add_Click({
  $script:verifyClicks++
  $rawPath = $pathBox.Text.Trim()
  if (-not $rawPath -or -not [System.IO.File]::Exists($rawPath)) {
    $status = 'ERROR_FILE_NOT_FOUND'
    $resultBox.Text = $status
    $resultLabel.Text = $status
    $form.Text = "WCU E2E CSV Verifier - $status"
    [Console]::WriteLine((@{ event = 'csv_verified'; ok = $false; status = $status; clicks = $script:verifyClicks } | ConvertTo-Json -Compress))
    return
  }
  $lines = [System.IO.File]::ReadAllLines($rawPath, [System.Text.Encoding]::UTF8) | Where-Object { $_.Trim().Length -gt 0 }
  $count = @($lines).Count
  if ($count -gt 0 -and $lines[0].Trim() -eq 'row_id,region,amount') {
    $count = $count - 1
  }
  $status = "VERIFIED_ROWS=$count"
  $resultBox.Text = $status
  $resultLabel.Text = $status
  $form.Text = "WCU E2E CSV Verifier - $status"
  [Console]::WriteLine((@{
    event = 'csv_verified'
    ok = $true
    rows = $count
    status = $status
    clicks = $script:verifyClicks
  } | ConvertTo-Json -Compress))
})

$form.Controls.Add($pathLabel)
$form.Controls.Add($pathBox)
$form.Controls.Add($verifyBtn)
$form.Controls.Add($resultBox)
$form.Controls.Add($resultLabel)

$script:lastCmdId = 0
$script:readyTicks = 0
$script:readySent = $false
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 40
$timer.Add_Tick({
  if (-not $script:readySent) {
    $script:readyTicks++
    if ($script:readyTicks -ge 3) {
      $script:readySent = $true
      [Console]::WriteLine((@{
        ready = $true
        pid = $PID
        hwnd = $form.Handle.ToInt64()
        pathBoxHwnd = $pathBox.Handle.ToInt64()
        verifyBtnHwnd = $verifyBtn.Handle.ToInt64()
        resultBoxHwnd = $resultBox.Handle.ToInt64()
      } | ConvertTo-Json -Compress))
    }
    return
  }
  if (-not [IO.File]::Exists($CommandPath)) { return }
  try { $cmd = [IO.File]::ReadAllText($CommandPath, [Text.Encoding]::UTF8) | ConvertFrom-Json } catch { return }
  if ($cmd.id -eq $script:lastCmdId) { return }
  $script:lastCmdId = $cmd.id
  switch ($cmd.action) {
    'read-state' {
      [Console]::WriteLine((@{
        cmdId = $cmd.id
        pathText = $pathBox.Text
        resultText = $resultBox.Text
        labelText = $resultLabel.Text
        formTitle = $form.Text
        verifyClicks = $script:verifyClicks
      } | ConvertTo-Json -Compress))
    }
    'quit' {
      $form.Close()
    }
  }
})

$form.Add_Shown({
  foreach ($ctrl in @($pathLabel, $pathBox, $verifyBtn, $resultBox, $resultLabel)) { [void]$ctrl.Handle }
  $timer.Start()
})

[System.Windows.Forms.Application]::Run($form)
$timer.Dispose()
$form.Dispose()
`;
}

function launchWinFormsFixture(scriptPath, cmdPath, env) {
  const child = spawn(POWERSHELL, ['-NoProfile', '-STA', '-File', scriptPath, cmdPath], {
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let readyMsg = null;
  const events = [];
  let buf = '';
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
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
    for (let i = 0; i < 200 && !readyMsg; i++) {
      assert.equal(child.exitCode, null, `WinForms fixture exited early (code=${child.exitCode}): ${stderr}`);
      await delay(100);
    }
    assert.ok(readyMsg, `WinForms fixture did not become ready: ${stderr}`);
    return readyMsg;
  }

  async function sendCommand(action) {
    const id = seq++;
    for (let attempt = 1; ; attempt++) {
      try {
        await writeFile(cmdPath, JSON.stringify({ id, action }), 'utf8');
        break;
      } catch (err) {
        if (!['EBUSY', 'EPERM'].includes(err.code) || attempt >= 20) throw err;
        await delay(25);
      }
    }
    if (action === 'quit') return { cmdId: id, quit: true };
    for (let i = 0; i < 100; i++) {
      const hit = events.find(e => e.cmdId === id);
      if (hit) return hit;
      await delay(50);
    }
    throw new Error(`WinForms fixture command '${action}' timed out (stderr=${stderr})`);
  }

  async function close() {
    if (child.exitCode === null) {
      await sendCommand('quit').catch(() => {});
      for (let i = 0; i < 60 && child.exitCode === null; i++) await delay(50);
    }
    if (child.exitCode === null) {
      try { child.kill(); } catch {}
      for (let i = 0; i < 30 && child.exitCode === null; i++) await delay(50);
    }
  }

  return { child, events, waitReady, sendCommand, close, getStderr: () => stderr };
}

async function stopMcpClient(client) {
  if (!client?.child) return;
  try { client.child.stdin.end(); } catch {}
  if (client.child.exitCode === null) {
    await Promise.race([
      new Promise(resolve => client.child.once('exit', resolve)),
      delay(10000),
    ]);
  }
  if (client.child.exitCode === null) {
    try { client.child.kill(); } catch {}
    await Promise.race([
      new Promise(resolve => client.child.once('exit', resolve)),
      delay(3000),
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

// ============================================================================
// Setup isolated environment, loopback HTTP fixture, WinForms app & MCP server
// ============================================================================
const ownedTmp = !process.argv[2];
const rawRoot = process.argv[2]
  ? path.resolve(process.argv[2])
  : await mkdtemp(path.join(os.tmpdir(), 'wcu-w5-continuous-e2e-'));
await mkdir(rawRoot, { recursive: true });
makePrivateTemp(rawRoot);
const root = (realpathSync.native ?? realpathSync)(rawRoot);

const controlDir = path.join(root, 'control');
const downloadsDir = path.join(root, 'downloads');
const browserProfileDir = path.join(root, 'browser-profile');
const dshHome = path.join(root, 'dsh-home');
const localAppData = path.join(root, 'local-appdata');
const activityFile = path.join(controlDir, 'activity.json');
const handoffFile = path.join(controlDir, 'handoff.json');
const handoffFocusFile = path.join(controlDir, 'handoff-focus.json');
const handoffFocusResultFile = path.join(controlDir, 'handoff-focus-result.json');
const traceFile = path.join(controlDir, 'turn-trace.jsonl');
const fixtureScriptPath = path.join(root, 'e2e-csv-verifier.ps1');
const fixtureCmdPath = path.join(root, 'e2e-csv-verifier-cmd.json');

await Promise.all([
  mkdir(controlDir, { recursive: true }),
  mkdir(downloadsDir, { recursive: true }),
  mkdir(browserProfileDir, { recursive: true }),
  mkdir(dshHome, { recursive: true }),
  mkdir(localAppData, { recursive: true }),
]);

const sessionId = `sess_w5s3_e2e_${randomBytes(6).toString('hex')}`;
const turnId = 1;
await writeFile(
  activityFile,
  JSON.stringify({
    active: true,
    sessionId,
    turn: turnId,
    expiresAt: Date.now() + 10 * 60 * 1000,
  }),
  'utf8',
);

const csvBody = buildSyntheticCsv(EXPECTED_CSV_ROWS);
const httpStats = {
  pageLoadCount: 0,
  initialPageNonce: '',
  downloadRequests: 0,
  submissions: [],
};

const httpServer = http.createServer((req, res) => {
  const urlObj = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET' && urlObj.pathname === '/report-workbench') {
    httpStats.pageLoadCount += 1;
    const pageNonce = `nonce_${randomBytes(6).toString('hex')}`;
    if (!httpStats.initialPageNonce) httpStats.initialPageNonce = pageNonce;
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Q4 Report Cross-Lane Workbench</title>
</head>
<body>
  <main>
    <h1>Q4 Report Cross-Lane Workbench</h1>
    <p>Download the Q4 CSV report, verify row count in the desktop verifier, then submit the result below.</p>
    <a id="download-csv-btn" data-testid="download-q4-csv" href="/download/q4-report.csv" download="q4-report.csv">Download Q4 Report CSV</a>
    <section aria-label="Verification Backfill">
      <label for="verification-input">Verification Result</label>
      <input id="verification-input" data-testid="verification-result-input" aria-label="Verification Result" type="text" value="" />
      <button id="submit-verification-btn" data-testid="submit-verification" type="button">Submit Verification</button>
      <div id="submit-status" role="status">IDLE</div>
    </section>
  </main>
  <script>
    window.__pageNonce = ${JSON.stringify(pageNonce)};
    document.getElementById('submit-verification-btn').addEventListener('click', async () => {
      const value = document.getElementById('verification-input').value;
      const resp = await fetch('/submit-verification', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value, pageNonce: window.__pageNonce }),
      });
      if (resp.ok) {
        const data = await resp.json();
        document.getElementById('submit-status').textContent = data.status || 'SUBMITTED_OK';
      }
    });
  </script>
</body>
</html>`);
    return;
  }

  if (req.method === 'GET' && urlObj.pathname === '/decoy-tab') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Decoy Tab</title></head><body><h1>Decoy Tab</h1></body></html>');
    return;
  }

  if (req.method === 'GET' && urlObj.pathname === '/download/q4-report.csv') {
    httpStats.downloadRequests += 1;
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="q4-report.csv"',
      'Cache-Control': 'no-store',
    });
    res.end(csvBody);
    return;
  }

  if (req.method === 'POST' && urlObj.pathname === '/submit-verification') {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      let parsed = {};
      try { parsed = JSON.parse(raw || '{}'); } catch {}
      httpStats.submissions.push({
        at: Date.now(),
        value: String(parsed.value ?? ''),
        pageNonce: String(parsed.pageNonce ?? ''),
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, status: 'SUBMITTED_OK' }));
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
const port = httpServer.address().port;
const workbenchUrl = `http://127.0.0.1:${port}/report-workbench`;
const decoyTabUrl = `http://127.0.0.1:${port}/decoy-tab`;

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
  WCU_COMPUTER_USE_ENABLED: '1',
  WCU_TOOL_MODE: 'full',
  WCU_BROWSER_HEADLESS: '1',
  WCU_BROWSER_ATTACH_USER: '0',
  WCU_BROWSER_DOWNLOADS: downloadsDir,
  WCU_ALLOWED_FILE_ROOTS: downloadsDir,
  WCU_BROWSER_PROFILE: browserProfileDir,
  WCU_TEST_NO_TAKEOVER: '1',
  WCU_INDICATOR: '0',
  WCU_IMAGE_MODE: 'file',
  WCU_HANDOFF_FOCUS_POLL_MS: '60',
  WCU_TAINT_USER_SCOPE: `Download Q4 report from http://127.0.0.1:${port} and verify it in powershell.exe`,
  PSExecutionPolicyPreference: process.env.PSExecutionPolicyPreference || 'Bypass',
};
delete testEnv.WCU_BROWSER_EXTENSION_PIPE;
delete testEnv.WCU_ENABLED_TOOLS;
delete testEnv.WCU_BROWSER_CDP_URL;
delete testEnv.WCU_BROWSER_BIDI_URL;

await writeFile(fixtureScriptPath, '\ufeff' + buildWinFormsFixtureScript(), 'utf8');

const rssSampler = createProcessRssSampler(testEnv);
const winForms = launchWinFormsFixture(fixtureScriptPath, fixtureCmdPath, testEnv);
let client = null;
let rssPollTimer = null;

const benchStartMs = Date.now();
const stepTimingsMs = {};
let tabKey = '';
let artifactId = '';
let downloadedCsvPath = '';
let winformsHwnd = 0;
let pathInputId = '';
let verifyBtnId = '';
let injectedHandoffResumedFromExactStep = false;
let handoffFocusVerifiedWithDecoyTab = false;
let mixedDraftSteps = 0;
let resumedResultText = '';

async function callMcp(tool, args = {}) {
  return await client.call(PFX + tool, args);
}

async function measureStep(stepName, fn) {
  const t0 = Date.now();
  if (client?.child?.pid) await rssSampler.sample(client.child.pid);
  const res = await fn();
  if (client?.child?.pid) await rssSampler.sample(client.child.pid);
  stepTimingsMs[stepName] = Date.now() - t0;
  return res;
}

try {
  const readyForm = await winForms.waitReady();
  winformsHwnd = Number(readyForm.hwnd);
  assert.ok(Number.isSafeInteger(winformsHwnd) && winformsHwnd > 0, `Invalid WinForms hwnd: ${JSON.stringify(readyForm)}`);

  client = new McpTestClient(process.execPath, [SERVER_PATH], { env: testEnv });
  await client.init(60000);
  const mcpPid = client.child.pid;
  assert.ok(Number.isInteger(mcpPid) && mcpPid > 0, 'MCP server pid must be positive integer');

  await rssSampler.sample(mcpPid);
  rssPollTimer = setInterval(() => {
    void rssSampler.sample(mcpPid);
  }, 300);
  rssPollTimer.unref?.();

  // ==========================================================================
  // Step 1: Browser download of real q4-report.csv (42 rows) + disk verify -> ArtifactBridge
  // ==========================================================================
  await measureStep('step1_browserDownloadAndVerify', async () => {
    const openRes = await callMcp('set_value', { elementId: 'dsh:new-tab', value: workbenchUrl });
    assert.equal(openRes.isError, undefined, `Opening workbench tab failed: ${JSON.stringify(openRes)}`);
    const openData = parsePrimary(openRes);
    tabKey = String(openData.opened?.id ?? '').trim();
    assert.ok(tabKey, `Expected opened tab id, got: ${JSON.stringify(openData)}`);
    assert.equal(openData.v7?.outcome, 'confirmed', `Expected confirmed navigation, got: ${JSON.stringify(openData.v7)}`);
    assert.equal(httpStats.pageLoadCount, 1, 'Workbench page should load once');

    const findDlRes = await callMcp('find', { browserTab: tabKey, query: 'Download Q4 Report CSV' });
    assert.equal(findDlRes.isError, undefined, `Finding download link failed: ${JSON.stringify(findDlRes)}`);
    const findDlData = parsePrimary(findDlRes);
    const dlElementId = findDlData.results?.[0]?.id;
    assert.ok(dlElementId, `Download button not found: ${JSON.stringify(findDlData)}`);

    const clickDlRes = await callMcp('click', { browserTab: tabKey, elementId: dlElementId });
    assert.equal(clickDlRes.isError, undefined, `Clicking download link failed: ${JSON.stringify(clickDlRes)}`);
    const clickDlData = parsePrimary(clickDlRes);

    const inspectDownloads = list => {
      if (!Array.isArray(list)) return null;
      return list.find(d => (d.file === 'verified' || d.uiProjection === 'file_verified') && ARTIFACT_ID_RE.test(String(d.artifactId ?? '')));
    };

    let verifiedDl = inspectDownloads(clickDlData.downloads);
    const deadline = Date.now() + 15000;
    while (!verifiedDl && Date.now() < deadline) {
      await callMcp('wait', { milliseconds: 250 });
      const snapRes = await callMcp('snapshot', { browserTab: tabKey, includeScreenshot: false });
      assert.equal(snapRes.isError, undefined, `Snapshot while waiting for download failed: ${JSON.stringify(snapRes)}`);
      const snapData = parsePrimary(snapRes);
      verifiedDl = inspectDownloads(snapData.downloads);
      if (!verifiedDl) {
        const lwCheck = parsePrimary(await callMcp('list_windows', {}));
        const matchedArt = lwCheck.recentArtifacts?.find(a => a.basename === 'q4-report.csv' && a.executableRisk === false);
        if (matchedArt && ARTIFACT_ID_RE.test(matchedArt.id)) {
          verifiedDl = { artifactId: matchedArt.id, verifiedPath: path.join(downloadsDir, matchedArt.basename) };
        }
      }
    }

    assert.ok(verifiedDl && ARTIFACT_ID_RE.test(verifiedDl.artifactId), `Expected disk-verified artifactId for q4-report.csv, got: ${JSON.stringify(clickDlData)}`);
    artifactId = verifiedDl.artifactId;

    // Always verify a clean snapshot observation after download settles.
    const postDlSnap = await callMcp('snapshot', { browserTab: tabKey, includeScreenshot: false });
    assert.equal(postDlSnap.isError, undefined, `Post-download snapshot failed: ${JSON.stringify(postDlSnap)}`);

    downloadedCsvPath = path.join(downloadsDir, 'q4-report.csv');
    assert.ok(httpStats.downloadRequests >= 1, 'HTTP server must have served /download/q4-report.csv');
    assert.equal(existsSync(downloadedCsvPath), true, `Expected downloaded CSV on disk at ${downloadedCsvPath}`);
    const diskCsvLines = (await readFile(downloadedCsvPath, 'utf8')).trim().split(/\r?\n/);
    assert.equal(diskCsvLines.length, EXPECTED_CSV_ROWS + 1, 'Disk CSV must contain header + 42 synthetic data rows');
  });

  // ==========================================================================
  // Step 2: Single `list_windows` discovers browser tab + WinForms HWND + recentArtifacts
  // ==========================================================================
  await measureStep('step2_crossLaneDiscovery', async () => {
    const lwRes = await callMcp('list_windows', {});
    assert.equal(lwRes.isError, undefined, `list_windows failed: ${JSON.stringify(lwRes)}`);
    const lwData = parsePrimary(lwRes);

    const allTabs = (lwData.browserLane?.browsers ?? []).flatMap(b => b.tabs ?? []);
    const matchedTab = allTabs.find(t => t.id === tabKey);
    assert.ok(matchedTab, `list_windows must return active browser tab ${tabKey}; got tabs: ${JSON.stringify(allTabs)}`);
    assert.ok(String(matchedTab.url ?? '').includes('/report-workbench'), `Matched tab URL unexpected: ${matchedTab.url}`);

    const matchedWin = (lwData.windows ?? []).find(w => Number(w.nativeWindowHandle) === winformsHwnd);
    assert.ok(matchedWin, `list_windows must return live WinForms hwnd=${winformsHwnd}`);

    const matchedArtifact = (lwData.recentArtifacts ?? []).find(a => a.id === artifactId);
    assert.ok(matchedArtifact, `list_windows must return recentArtifacts entry ${artifactId}; got: ${JSON.stringify(lwData.recentArtifacts)}`);
    assert.equal(matchedArtifact.basename, 'q4-report.csv');
    assert.equal(matchedArtifact.executableRisk, false);
  });

  // ==========================================================================
  // Step 3: Desktop consumes `$artifact:<id>` (TOCTOU expand) + background BM_CLICK verify -> VERIFIED_ROWS=42
  // ==========================================================================
  await measureStep('step3_desktopConsumeArtifactAndVerify', async () => {
    let nodes = [];
    for (let attempt = 0; attempt < 10; attempt++) {
      const treeRes = await callMcp('accessibility_tree', {
        nativeWindowHandle: winformsHwnd,
        detailLevel: 'full',
        maxDepth: 5,
      });
      assert.equal(treeRes.isError, undefined, `Desktop accessibility_tree failed: ${JSON.stringify(treeRes)}`);
      nodes = collectTreeNodes(parsePrimary(treeRes).tree);
      pathInputId = nodes.find(n => n.automationId === 'csv-path-input')?.id ?? '';
      verifyBtnId = nodes.find(n => n.automationId === 'verify-csv-btn')?.id ?? '';
      if (pathInputId && verifyBtnId) break;
      await delay(150);
    }
    assert.ok(pathInputId, 'WinForms CSV File Path edit control not found in UIA tree');
    assert.ok(verifyBtnId, 'WinForms Verify CSV button not found in UIA tree');

    const setArtRes = await callMcp('set_value', {
      nativeWindowHandle: winformsHwnd,
      elementId: pathInputId,
      value: `$artifact:${artifactId}`,
    });
    assert.equal(setArtRes.isError, undefined, `Desktop set_value($artifact:${artifactId}) failed: ${JSON.stringify(setArtRes)}`);
    const setArtData = parsePrimary(setArtRes);
    assert.equal(setArtData.method, 'EM_REPLACESEL', 'Desktop set_value must use background EM_REPLACESEL without physical keyboard input');
    assert.equal(setArtData.v7?.backend, 'uia');
    assert.equal(setArtData.v7?.dispatch, 'sent');
    assert.equal(setArtData.v7?.outcome, 'confirmed');

    const stateAfterFill = await winForms.sendCommand('read-state');
    assert.equal(
      path.win32.resolve(stateAfterFill.pathText).toLowerCase(),
      path.win32.resolve(downloadedCsvPath).toLowerCase(),
      `Server must expand $artifact:${artifactId} to real disk path on WinForms edit; got "${stateAfterFill.pathText}"`,
    );

    const clickVerifyRes = await callMcp('click', {
      nativeWindowHandle: winformsHwnd,
      elementId: verifyBtnId,
    });
    assert.equal(clickVerifyRes.isError, undefined, `Desktop click(Verify CSV) failed: ${JSON.stringify(clickVerifyRes)}`);
    const clickVerifyData = parsePrimary(clickVerifyRes);
    assert.equal(clickVerifyData.method, 'background:BM_CLICK', 'WinForms button click must use background BM_CLICK with zero physical mouse pollution');
    assert.equal(clickVerifyData.v7?.v, 1, `Expected desktop v7 schema version 1, got: ${JSON.stringify(clickVerifyData.v7)}`);
    assert.equal(clickVerifyData.v7?.backend, 'uia', `Expected desktop v7.backend='uia', got: ${JSON.stringify(clickVerifyData.v7)}`);
    assert.equal(clickVerifyData.v7?.dispatch, 'sent', `Expected desktop v7.dispatch='sent', got: ${JSON.stringify(clickVerifyData.v7)}`);
    assert.ok(
      ['confirmed', 'unconfirmed'].includes(clickVerifyData.v7?.outcome),
      `Expected valid desktop v7 outcome ('confirmed' or fail-closed 'unconfirmed'), got: ${JSON.stringify(clickVerifyData.v7)}`,
    );
    if (clickVerifyData.v7?.outcome === 'unconfirmed') {
      assert.equal(clickVerifyData.v7?.recovery?.retryable, false, 'Fail-closed sent/unconfirmed desktop write must set retryable=false');
      assert.equal(clickVerifyData.v7?.recovery?.suggestedAction, 'read_only_recheck', 'Fail-closed sent/unconfirmed desktop write must advise read_only_recheck');
    }
    assert.ok(
      typeof clickVerifyData.changesSummary === 'string' && clickVerifyData.changesSummary.includes('title changed'),
      `Expected desktop changesSummary reflecting verification update, got: ${JSON.stringify(clickVerifyData.changesSummary)}`,
    );

    // Verify result both via WinForms state and via live UIA tree observation.
    const stateAfterVerify = await winForms.sendCommand('read-state');
    assert.equal(stateAfterVerify.resultText, EXPECTED_RESULT_TEXT, `WinForms resultBox expected ${EXPECTED_RESULT_TEXT}, got ${stateAfterVerify.resultText}`);
    assert.equal(stateAfterVerify.verifyClicks, 1);

    const afterTreeRes = await callMcp('accessibility_tree', {
      nativeWindowHandle: winformsHwnd,
      detailLevel: 'full',
      maxDepth: 5,
    });
    assert.equal(afterTreeRes.isError, undefined);
    const afterNodes = collectTreeNodes(parsePrimary(afterTreeRes).tree);
    const outEdit = afterNodes.find(n => n.automationId === 'verify-result-output');
    const outLabel = afterNodes.find(n => n.automationId === 'verify-result-label');
    assert.equal(outEdit?.value, EXPECTED_RESULT_TEXT, `UIA verify-result-output expected ${EXPECTED_RESULT_TEXT}, got: ${JSON.stringify(outEdit)}`);
    assert.equal(outLabel?.name, EXPECTED_RESULT_TEXT, `UIA verify-result-label expected ${EXPECTED_RESULT_TEXT}, got: ${JSON.stringify(outLabel)}`);
  });

  // ==========================================================================
  // Step 4: Controlled Fault Injection (4a) + Handoff Privacy Curtain Pause/Resume (4b)
  // ==========================================================================
  await measureStep('step4_controlledFaultAndHandoffRecovery', async () => {
    // 4a. Executable & nonexistent $artifact rejection -> structured v7 (not_sent/rejected), 0 crash, 0 state loss.
    const forgedExePath = path.join(downloadsDir, 'forged-helper.exe');
    await writeFile(forgedExePath, 'MZ-w5s3-non-executable-test-fixture', 'utf8');
    const testBridge = createArtifactBridge({ controlDir, allowedRoots: [downloadsDir] });
    const forgedExecRec = testBridge.registerArtifact({
      filePath: forgedExePath,
      sourceLane: 'browser_cdp',
      origin: `http://127.0.0.1:${port}`,
      sessionId,
    });
    assert.equal(forgedExecRec.executableRisk, true);

    const execRejectRes = await callMcp('set_value', {
      nativeWindowHandle: winformsHwnd,
      elementId: pathInputId,
      value: `$artifact:${forgedExecRec.id}`,
    });
    const execRejectV7 = parseErrorV7(execRejectRes);
    assert.equal(execRejectV7.code, 'WCU_ARTIFACT_EXECUTABLE_FORBIDDEN');
    assert.equal(execRejectV7.v7?.dispatch, 'not_sent');
    assert.equal(execRejectV7.v7?.outcome, 'rejected');

    // Second controlled fault: TOCTOU tamper on a separate artifact must also be rejected pre-dispatch.
    const tamperProbePath = path.join(downloadsDir, 'toctou-probe.csv');
    await writeFile(tamperProbePath, 'row_id,region,amount\nROW-001,R1,10.00\n', 'utf8');
    const tamperRec = testBridge.registerArtifact({
      filePath: tamperProbePath,
      sourceLane: 'browser_cdp',
      origin: `http://127.0.0.1:${port}`,
      sessionId,
    });
    await writeFile(tamperProbePath, 'row_id,region,amount\nROW-001,R1,999999.99\n', 'utf8');

    const toctouRejectRes = await callMcp('set_value', {
      nativeWindowHandle: winformsHwnd,
      elementId: pathInputId,
      value: `$artifact:${tamperRec.id}`,
    });
    const toctouRejectV7 = parseErrorV7(toctouRejectRes);
    assert.equal(toctouRejectV7.code, 'WCU_ARTIFACT_TOCTOU_CHANGED');
    assert.equal(toctouRejectV7.v7?.dispatch, 'not_sent');
    assert.equal(toctouRejectV7.v7?.outcome, 'rejected');

    // Confirm 0 crash & 0 state loss across MCP server, WinForms window, and browser tab.
    assert.equal(client.child.exitCode, null, 'MCP server must stay alive after rejected artifact calls');
    const stateAfter4a = await winForms.sendCommand('read-state');
    assert.equal(stateAfter4a.resultText, EXPECTED_RESULT_TEXT, 'WinForms verified state must remain intact after 4a rejection');
    assert.equal(
      path.win32.resolve(stateAfter4a.pathText).toLowerCase(),
      path.win32.resolve(downloadedCsvPath).toLowerCase(),
      'WinForms path edit must not be mutated by rejected $artifact calls',
    );
    assert.equal(stateAfter4a.verifyClicks, 1);

    // 4b. Deterministic handoff pause (`privacyCurtain: true`) -> observation rejected ->
    //     lift curtain + `handoff-focus.json` returns focus to original browser tab -> 0 state loss.
    await writeFile(
      handoffFile,
      JSON.stringify({
        active: true,
        state: 'awaiting_human',
        privacyCurtain: true,
        handoffId: 'ho_w5s3_pause_1',
        revision: 1,
        reason: 'e2e_controlled_pause',
        sessionId,
      }),
      'utf8',
    );

    const blockedSnapRes = await callMcp('snapshot', {
      nativeWindowHandle: winformsHwnd,
      includeScreenshot: false,
    });
    const blockedSnapV7 = parseErrorV7(blockedSnapRes);
    assert.equal(blockedSnapV7.code, 'WCU_PRIVACY_CURTAIN_ACTIVE');
    assert.equal(blockedSnapV7.v7?.dispatch, 'not_sent');
    assert.equal(blockedSnapV7.v7?.outcome, 'rejected');

    const blockedTreeRes = await callMcp('accessibility_tree', {
      nativeWindowHandle: winformsHwnd,
    });
    const blockedTreeV7 = parseErrorV7(blockedTreeRes);
    assert.equal(blockedTreeV7.code, 'WCU_PRIVACY_CURTAIN_ACTIVE');
    assert.equal(blockedTreeV7.v7?.dispatch, 'not_sent');
    assert.equal(blockedTreeV7.v7?.outcome, 'rejected');

    // Lift privacy curtain, switch focus away to an isolated decoy tab, and dispatch
    // handoff-focus.json targeting the original browser tab to prove real tab reactivation.
    await writeFile(
      handoffFile,
      JSON.stringify({
        active: false,
        state: 'idle',
        privacyCurtain: false,
        handoffId: 'ho_w5s3_pause_1',
        revision: 2,
        sessionId,
      }),
      'utf8',
    );

    const decoyOpenRes = await callMcp('set_value', { elementId: 'dsh:new-tab', value: decoyTabUrl });
    assert.equal(decoyOpenRes.isError, undefined, `Opening decoy tab failed: ${JSON.stringify(decoyOpenRes)}`);
    const decoyTabKey = String(parsePrimary(decoyOpenRes).opened?.id ?? '').trim();
    assert.ok(decoyTabKey && decoyTabKey !== tabKey, `Expected distinct decoy tab id, got: ${decoyTabKey}`);
    const activateDecoyRes = await callMcp('activate_window', { browserTab: decoyTabKey });
    assert.equal(activateDecoyRes.isError, undefined, `Activating decoy tab failed: ${JSON.stringify(activateDecoyRes)}`);

    const waitFocusAck = async expectedId => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (!existsSync(handoffFocusFile) && existsSync(handoffFocusResultFile)) {
          try {
            const parsed = JSON.parse(await readFile(handoffFocusResultFile, 'utf8'));
            if (parsed?.id === expectedId) return parsed;
          } catch {}
        }
        await delay(40);
      }
      throw new Error(`Timed out waiting for handoff-focus-result.json id=${expectedId}`);
    };

    // Negative control: nonexistent tab key must consume handoff-focus.json AND report ok=false/tab_not_found.
    await writeFile(
      handoffFocusFile,
      JSON.stringify({
        id: 'focus_w5s3_missing_tab',
        handoffId: 'ho_w5s3_pause_1',
        target: { browserTab: 't0000000000000000' },
      }),
      'utf8',
    );
    const missingAck = await waitFocusAck('focus_w5s3_missing_tab');
    assert.equal(missingAck.ok, false, `Missing tab focus must report ok=false, got: ${JSON.stringify(missingAck)}`);
    assert.equal(missingAck.focused, false, `Missing tab focus must report focused=false, got: ${JSON.stringify(missingAck)}`);
    assert.equal(missingAck.reason, 'tab_not_found', `Missing tab focus must report tab_not_found, got: ${JSON.stringify(missingAck)}`);

    // Positive control: targeting the original workbench tab while decoy tab exists must succeed via live CDP focus.
    await writeFile(
      handoffFocusFile,
      JSON.stringify({
        id: 'focus_w5s3_resume_tab',
        handoffId: 'ho_w5s3_pause_1',
        target: { browserTab: tabKey },
      }),
      'utf8',
    );
    const resumeAck = await waitFocusAck('focus_w5s3_resume_tab');
    assert.equal(resumeAck.kind, 'browser', `Expected browser focus ack, got: ${JSON.stringify(resumeAck)}`);
    assert.equal(resumeAck.browserTab, tabKey, `Expected focus ack for ${tabKey}, got: ${JSON.stringify(resumeAck)}`);
    assert.equal(resumeAck.ok, true, `Expected ok=true focus ack, got: ${JSON.stringify(resumeAck)}`);
    assert.equal(resumeAck.focused, true, `Expected focused=true focus ack, got: ${JSON.stringify(resumeAck)}`);
    assert.equal(resumeAck.suppressed, false, `Expected suppressed=false focus ack, got: ${JSON.stringify(resumeAck)}`);
    assert.ok(
      ['Page.bringToFront', 'Target.activateTarget', 'DSH.focusTab'].includes(resumeAck.method),
      `Expected live CDP/extension focus method, got: ${JSON.stringify(resumeAck)}`,
    );
    handoffFocusVerifiedWithDecoyTab = true;

    // Verify both desktop (outline + full re-read) and original browser tab immediately resume with 0 state loss.
    const resumedDesktopOutline = await callMcp('accessibility_tree', {
      nativeWindowHandle: winformsHwnd,
      detailLevel: 'outline',
    });
    assert.equal(resumedDesktopOutline.isError, undefined, `Desktop outline observation failed after curtain lift: ${JSON.stringify(resumedDesktopOutline)}`);

    const resumedDesktopTree = await callMcp('accessibility_tree', {
      nativeWindowHandle: winformsHwnd,
      detailLevel: 'full',
      maxDepth: 5,
    });
    assert.equal(resumedDesktopTree.isError, undefined, `Desktop full observation failed after curtain lift: ${JSON.stringify(resumedDesktopTree)}`);
    const resumedNodes = collectTreeNodes(parsePrimary(resumedDesktopTree).tree);
    resumedResultText = resumedNodes.find(n => n.automationId === 'verify-result-output')?.value ?? '';
    assert.equal(resumedResultText, EXPECTED_RESULT_TEXT, `Desktop verification changed during handoff: got ${JSON.stringify(resumedResultText)}`);
    assert.equal((await winForms.sendCommand('read-state')).verifyClicks, 1, 'Unexpected desktop replay during handoff');

    const resumedTabSnap = await callMcp('snapshot', {
      browserTab: tabKey,
      includeScreenshot: false,
    });
    assert.equal(resumedTabSnap.isError, undefined, `Browser tab observation failed after resume: ${JSON.stringify(resumedTabSnap)}`);
    const resumedTabData = parsePrimary(resumedTabSnap);
    assert.equal(resumedTabData.tab?.id, tabKey);
    assert.ok(String(resumedTabData.tab?.url ?? '').includes('/report-workbench'));
    assert.equal(httpStats.pageLoadCount, 1, 'Resumed browser tab must not have reloaded or renavigated');
    injectedHandoffResumedFromExactStep = true;
  });

  // ==========================================================================
  // Step 5: Backfill "VERIFIED_ROWS=42" & submit on original browser tab -> "SUBMITTED_OK"
  // ==========================================================================
  await measureStep('step5_browserBackfillAndSubmit', async () => {
    const findInputRes = await callMcp('find', { browserTab: tabKey, query: 'Verification Result' });
    assert.equal(findInputRes.isError, undefined, `Finding verification input failed: ${JSON.stringify(findInputRes)}`);
    const verifyInputId = parsePrimary(findInputRes).results?.[0]?.id;
    assert.ok(verifyInputId, 'Verification Result input not found on original browser tab');

    const fillRes = await callMcp('set_value', {
      browserTab: tabKey,
      elementId: verifyInputId,
      value: resumedResultText,
    });
    assert.equal(fillRes.isError, undefined, `Browser set_value failed: ${JSON.stringify(fillRes)}`);
    const fillData = parsePrimary(fillRes);
    assert.equal(fillData.v7?.backend, 'cdp', `Expected CDP backend, got: ${JSON.stringify(fillData.v7)}`);
    assert.equal(fillData.v7?.dispatch, 'sent', `Expected dispatched browser fill, got: ${JSON.stringify(fillData.v7)}`);
    assert.ok(
      fillData.v7?.outcome === 'confirmed'
      || (fillData.v7?.outcome === 'unconfirmed' && fillData.v7?.reason === 'local_value_observed'),
      `Expected confirmed or local_value_observed browser fill, got: ${JSON.stringify(fillData.v7)}`,
    );

    const findSubmitRes = await callMcp('find', { browserTab: tabKey, query: 'Submit Verification' });
    assert.equal(findSubmitRes.isError, undefined, `Finding submit button failed: ${JSON.stringify(findSubmitRes)}`);
    const submitBtnId = parsePrimary(findSubmitRes).results?.[0]?.id;
    assert.ok(submitBtnId, 'Submit Verification button not found on original browser tab');

    const clickSubmitRes = await callMcp('click', { browserTab: tabKey, elementId: submitBtnId });
    assert.equal(clickSubmitRes.isError, undefined, `Clicking submit button failed: ${JSON.stringify(clickSubmitRes)}`);

    const waitOkRes = await callMcp('wait_for', {
      browserTab: tabKey,
      condition: 'text',
      query: 'SUBMITTED_OK',
      timeoutMs: 5000,
    });
    assert.equal(waitOkRes.isError, undefined, `wait_for SUBMITTED_OK failed: ${JSON.stringify(waitOkRes)}`);

    const finalSnapRes = await callMcp('snapshot', { browserTab: tabKey, includeScreenshot: false });
    assert.equal(finalSnapRes.isError, undefined);
    const snapText = finalSnapRes.content.map(c => c.text ?? '').join('\n');
    assert.ok(snapText.includes('SUBMITTED_OK'), `Page snapshot must show SUBMITTED_OK, got: ${snapText.slice(0, 500)}`);

    assert.equal(httpStats.pageLoadCount, 1, 'Original browser tab must have stayed on single page instance without reopen/reload');
    assert.equal(httpStats.submissions.length, 1, `Expected exactly 1 HTTP submission, got: ${JSON.stringify(httpStats.submissions)}`);
    assert.equal(httpStats.submissions[0].value, EXPECTED_RESULT_TEXT);
    assert.equal(httpStats.submissions[0].pageNonce, httpStats.initialPageNonce, 'Submission must originate from the exact Step 1 browser tab instance');
  });

  // ==========================================================================
  // Step 6: Compile real `controlDir/turn-trace.jsonl` into `mixed_workflow_draft`
  // ==========================================================================
  await measureStep('step6_compileMixedWorkflowDraft', async () => {
    assert.equal(existsSync(traceFile), true, `Expected real turn-trace.jsonl at ${traceFile}`);
    const rawTraceText = await readFile(traceFile, 'utf8');
    assert.equal(rawTraceText.includes(EXPECTED_RESULT_TEXT), false, 'Raw turn-trace.jsonl must never store browser input plaintext');
    assert.equal(rawTraceText.includes(downloadsDir), false, 'Raw turn-trace.jsonl must never leak local downloads directory path');
    assert.equal(rawTraceText.includes(root), false, 'Raw turn-trace.jsonl must never leak local temp root path');

    const redactedTrace = await readRedactedTurnTrace(traceFile, { sessionId, turnId });
    assert.ok(redactedTrace.length >= 4, `Expected both browser and desktop trace entries, got ${redactedTrace.length}`);
    const hasBrowserTrace = redactedTrace.some(e => e.surface !== 'desktop');
    const hasDesktopTrace = redactedTrace.some(e => e.surface === 'desktop');
    assert.equal(hasBrowserTrace, true, `Expected browser entries in turn-trace.jsonl: ${JSON.stringify(redactedTrace)}`);
    assert.equal(hasDesktopTrace, true, `Expected desktop entries in turn-trace.jsonl: ${JSON.stringify(redactedTrace)}`);

    const draft = compileTurnTraceToDraft({
      traceSteps: redactedTrace,
      name: 'W5S3 Cross-Lane CSV Verification',
      sessionId,
      turnId,
    });

    assert.equal(draft.kind, 'mixed_workflow_draft', `Expected mixed_workflow_draft, got: ${draft.kind}`);
    assert.deepEqual(draft.surfaces, ['browser', 'desktop'], `Expected ['browser', 'desktop'] surfaces, got: ${JSON.stringify(draft.surfaces)}`);

    const browserSteps = draft.steps.filter(s => s.surface !== 'desktop');
    const desktopSteps = draft.steps.filter(s => s.surface === 'desktop');
    assert.ok(browserSteps.length >= 2, `Expected >=2 browser steps in mixed draft, got: ${JSON.stringify(draft.steps)}`);
    assert.ok(desktopSteps.length >= 2, `Expected >=2 desktop steps in mixed draft, got: ${JSON.stringify(draft.steps)}`);

    assertCleanDraftNoLeaks(draft, [
      EXPECTED_RESULT_TEXT,
      root,
      downloadsDir,
      downloadedCsvPath,
      'q4-report.csv',
      'forged-helper.exe',
      'toctou-probe.csv',
      httpStats.initialPageNonce,
    ]);

    mixedDraftSteps = draft.steps.length;
  });

  if (client?.child?.pid) await rssSampler.sample(client.child.pid);
  const totalDurationMs = Date.now() - benchStartMs;
  const mcpPeakRssMb = rssSampler.getPeakMb();
  assert.ok(mcpPeakRssMb > 0, `Expected positive MCP peak RSS sample, got: ${mcpPeakRssMb}`);

  const benchmarkMetrics = {
    totalDurationMs,
    stepTimingsMs,
    mcpPeakRssMb,
    interventionsInScript: 0,
    normalFlowHumanInterventions: 0,
    injectedHandoffResumedFromExactStep,
    handoffFocusVerifiedWithDecoyTab,
    artifactId,
    mixedDraftSteps,
    passed: true,
  };
  console.log(JSON.stringify(benchmarkMetrics, null, 2));
} finally {
  if (rssPollTimer) clearInterval(rssPollTimer);
  httpServer.closeAllConnections?.();
  await Promise.allSettled([
    stopMcpClient(client),
    winForms.close(),
    rssSampler.close(),
    new Promise(resolve => httpServer.close(resolve)),
  ]);
  if (ownedTmp) {
    await removeDirWithRetry(root);
  }
}
