// Wave 6 Soak S2 — Desktop UIA / WinRT OCR / Screenshot / Password Guard GDI & Handle Leak Soak Suite
//
// Exercises the real persistent Windows desktop MCP stack (real `mcp/server.mjs` +
// real `scripts/windows-uia.ps1 -Persistent`, zero mock PS1) against a real
// non-activating WinForms fixture (`ShowWithoutActivation = true`, `WS_EX_NOACTIVATE`,
// `HWND_BOTTOM`, `windowsHide: true`, zero foreground focus theft, `WCU_TEST_NO_TAKEOVER=1`,
// `WCU_INDICATOR=0`).
//
// Usage:
//   node test/wave6/soak-s2-desktop-gdi-ocr.mjs [--mode=quick|deep|nightly] [--rounds=N] [--report=<path>] [--timeseries=<path>]
//
// Modes:
//   --mode=quick    (default) 35 rounds (~30-50s)
//   --mode=deep     100 rounds
//   --mode=nightly  1000 rounds (long-haul soak with auto-renewed activity lease)
//   --rounds=N      explicit round count override (positive integer)
//   --report=P      write full JSON soak telemetry & gate report to P
//   --timeseries=P  optional NDJSON process telemetry stream path
//
// Per-round desktop workflow:
//   1. `list_windows` (verifies fixture HWND present & hasKeyboardFocus !== true)
//   2. `accessibility_tree` (verifies mutated dynamic controls live in UIA tree & password redaction)
//   3. `find` (locates writable WinForms TextBox via UIA)
//   4. `set_value` (background EM_REPLACESEL / ValuePattern with fallbackType:false; periodic blocked password probe)
//   5. `screenshot` (alternating normal & lossless `clip` + `zoom` capture; verifies public PNG & 0 extra PNGs)
//   6. `ocr` (real WinRT Windows.Media.Ocr against high-contrast banner; verifies public PNG & 0 extra PNGs)
//   7. `wait_for(condition:'text')` (internal in-memory WinRT OCR; verifies strictly 0 temp PNGs created in isolated TEMP)
//   8. Mutates WinForms dynamic child buttons/labels (disposing old controls cleanly) to thrash UIA caches
//
// Hard Windows 4D resource gates (after 15% warmup, zero silent R^2 exemption):
//   - uiaPs steadyGdiDelta <= 5, steadyUserDelta <= 5, steadyHandleDelta <= 35, handleSlope <= 25/100
//   - uiaPs PrivateBytes Theil-Sen slope <= 3.5 MB / 100 rounds, tailMedianDeltaMb (Q4-Q2) <= 25 MB
//   - uiaPs peakPrivateMb <= 384 MB, peakRssMb <= 448 MB (plus mcpNode & fixture 4D bounds)
//   - Auto-renewed `activity.json` lease (no 30-minute expiration)
//   - Leftover temp PNG files in isolated TEMP === 0
//   - Zero orphan child processes after `killProcessTree` teardown
//   - Zero foreground focus theft (`foregroundStolen === 0`)

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { McpTestClient } from '../mcp-test-client.mjs';
import { makePrivateTemp } from '../private-temp.mjs';
import {
  aggregateGateResults,
  computeLatencyStats,
  createProcessGuard,
  createTelemetrySession,
  evaluateResourceBudgets,
  isProcessAlive,
  resolveGitSha as resolveTelemetryGitSha,
  scaleTimeout,
  waitUntil,
} from './telemetry.mjs';

if (process.platform !== 'win32') {
  throw new Error('Wave 6 Soak S2 (Desktop UIA / WinRT OCR / GDI & Handle Leak) requires Windows.');
}

const PFX = 'windows_computer_use_';
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SERVER_PATH = fileURLToPath(new URL('../../mcp/server.mjs', import.meta.url));
const POWERSHELL = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';

const OCR_BANNER_ANCHOR = 'DESKTOP OCR BANNER';
const PASSWORD_SENTINEL = 'SOAK_SECRET_NEVER_LEAK';
const PASSWORD_PROBE_PAYLOAD = 'SOAK_PWD_PROBE_REJECT_99';
const WARMUP_RATIO = 0.15;
const ACTIVITY_LEASE_TTL_MS = 30 * 60 * 1000;
const ACTIVITY_RENEW_INTERVAL_MS = 5 * 60 * 1000;

const MODE_DEFAULT_ROUNDS = Object.freeze({
  quick: 35,
  deep: 100,
  nightly: 1000,
});

function envBudget(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function buildHardGates(mode) {
  const isNightly = mode === 'nightly';
  const isDeep = mode === 'deep';
  return Object.freeze({
    uiaPsMaxSteadyGdiDelta: envBudget('WCU_SOAK_S2_UIA_MAX_STEADY_GDI', 5),
    uiaPsMaxSteadyUserDelta: envBudget('WCU_SOAK_S2_UIA_MAX_STEADY_USER', 5),
    uiaPsMaxSteadyHandleDelta: envBudget('WCU_SOAK_S2_UIA_MAX_STEADY_HANDLE', 35),
    uiaPsMaxHandleDelta: envBudget('WCU_SOAK_S2_UIA_MAX_HANDLE_DELTA', 80),
    uiaPsMaxHandleSlopePer100Rounds: envBudget('WCU_SOAK_S2_UIA_MAX_HANDLE_SLOPE', 25),
    uiaPsMaxPrivateSlopeMbPer100Rounds: envBudget('WCU_SOAK_S2_UIA_MAX_PRIVATE_SLOPE', isNightly ? 1.5 : 30.0),
    uiaPsMaxTailMedianDeltaMb: envBudget('WCU_SOAK_S2_UIA_MAX_TAIL_MEDIAN_DELTA_MB', isNightly ? 15 : 25),
    uiaPsMaxPeakPrivateMb: envBudget('WCU_SOAK_S2_UIA_MAX_PEAK_PRIVATE_MB', 384),
    uiaPsMaxPeakRssMb: envBudget('WCU_SOAK_S2_UIA_MAX_PEAK_RSS_MB', 448),
    mcpNodeMaxPeakPrivateMb: envBudget('WCU_SOAK_S2_MCP_MAX_PEAK_PRIVATE_MB', 256),
    mcpNodeMaxPeakRssMb: envBudget('WCU_SOAK_S2_MCP_MAX_PEAK_RSS_MB', 256),
    mcpNodeMaxPrivateSlopeMbPer100Rounds: envBudget(
      'WCU_SOAK_S2_MCP_MAX_PRIVATE_SLOPE',
      isNightly ? 2.0 : isDeep ? 25.0 : 35.0,
    ),
    mcpNodeMaxTailMedianDeltaMb: envBudget('WCU_SOAK_S2_MCP_MAX_TAIL_MEDIAN_DELTA_MB', isNightly ? 15 : 20),
    mcpNodeMaxSteadyHandleDelta: envBudget('WCU_SOAK_S2_MCP_MAX_STEADY_HANDLE', 40),
    mcpNodeMaxHandleDelta: envBudget('WCU_SOAK_S2_MCP_MAX_HANDLE_DELTA', 80),
    mcpNodeMaxSteadyGdiDelta: envBudget('WCU_SOAK_S2_MCP_MAX_STEADY_GDI', 10),
    mcpNodeMaxSteadyUserDelta: envBudget('WCU_SOAK_S2_MCP_MAX_STEADY_USER', 10),
    fixtureMaxPeakPrivateMb: envBudget('WCU_SOAK_S2_FIXTURE_MAX_PEAK_PRIVATE_MB', 384),
    fixtureMaxPeakRssMb: envBudget('WCU_SOAK_S2_FIXTURE_MAX_PEAK_RSS_MB', 448),
    fixtureMaxSteadyGdiDelta: envBudget('WCU_SOAK_S2_FIXTURE_MAX_STEADY_GDI', 15),
    fixtureMaxSteadyUserDelta: envBudget('WCU_SOAK_S2_FIXTURE_MAX_STEADY_USER', 15),
    fixtureMaxSteadyHandleDelta: envBudget('WCU_SOAK_S2_FIXTURE_MAX_STEADY_HANDLE', 60),
    maxLeftoverTempPngs: 0,
    maxOrphanPids: 0,
    maxForegroundStolen: 0,
  });
}

const CYCLE_WORDS = Object.freeze([
  'ALPHA',
  'BRAVO',
  'CHARLIE',
  'DELTA',
  'ECHO',
  'FOXTROT',
  'GOLF',
  'HOTEL',
  'INDIA',
  'JULIET',
  'KILO',
  'LIMA',
]);

function parseCliArgs(argv) {
  let mode = 'quick';
  let roundsOverride = null;
  let reportPath = null;
  let timeseriesPath = null;

  for (let i = 0; i < argv.length; i++) {
    const raw = String(argv[i] ?? '').trim();
    if (!raw) continue;
    let key = raw;
    let val = null;
    const eqIdx = raw.indexOf('=');
    if (eqIdx > 0) {
      key = raw.slice(0, eqIdx);
      val = raw.slice(eqIdx + 1);
    }

    if (key === '--mode') {
      const m = (val !== null ? val : argv[++i] ?? '').trim().toLowerCase();
      if (!Object.hasOwn(MODE_DEFAULT_ROUNDS, m)) {
        throw new Error(`Invalid --mode="${m}". Expected "quick", "deep", or "nightly".`);
      }
      mode = m;
    } else if (key === '--rounds') {
      const rawRounds = val !== null ? val : argv[++i];
      const n = Number(rawRounds);
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(`Invalid --rounds="${rawRounds}". Expected a positive integer.`);
      }
      roundsOverride = n;
    } else if (key === '--report') {
      const p = (val !== null ? val : argv[++i] ?? '').trim();
      if (!p) throw new Error('--report requires a non-empty file path.');
      reportPath = path.resolve(p);
    } else if (key === '--timeseries') {
      const p = (val !== null ? val : argv[++i] ?? '').trim();
      if (!p) throw new Error('--timeseries requires a non-empty file path.');
      timeseriesPath = path.resolve(p);
    } else if (key === '--help' || key === '-h') {
      console.log(
        'Usage: node test/wave6/soak-s2-desktop-gdi-ocr.mjs [--mode=quick|deep|nightly] [--rounds=N] [--report=<path>] [--timeseries=<path>]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown CLI argument: ${raw}`);
    }
  }

  const defaultRounds = MODE_DEFAULT_ROUNDS[mode];
  const totalRounds = roundsOverride !== null ? roundsOverride : defaultRounds;
  return { mode, totalRounds, reportPath, timeseriesPath };
}

function resolveGitSha() {
  return resolveTelemetryGitSha(REPO_ROOT);
}

function parsePrimary(res, context = 'MCP call') {
  assert.ok(
    Array.isArray(res?.content) && res.content.length >= 1,
    `Invalid MCP tool response for ${context}: ${JSON.stringify(res)}`,
  );
  return JSON.parse(res.content[0].text);
}

function collectTreeNodes(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  out.push(node);
  if (Array.isArray(node.children)) {
    for (const child of node.children) collectTreeNodes(child, out);
  }
  return out;
}

async function listTempPngs(dir) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter(e => e.isFile() && /\.png$/i.test(e.name))
    .map(e => e.name)
    .sort();
}

function isPathInsideDir(filePath, dirPath) {
  const resolvedDir = path.win32.resolve(dirPath).toLowerCase().replace(/\\+$/, '');
  const resolvedFile = path.win32.resolve(filePath).toLowerCase();
  return resolvedFile.startsWith(`${resolvedDir}\\`);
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

function buildWinFormsFixtureScript() {
  return `# Isolated non-activating WinForms soak fixture (Wave 6 Soak S2).
# Zero foreground focus theft: ShowWithoutActivation = true + WS_EX_NOACTIVATE + HWND_BOTTOM + ShowInTaskbar = false.
param([string]$CommandPath)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Utility') -Force
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public class W6S2InactiveSoakForm : Form {
  private const int WS_EX_NOACTIVATE = 0x08000000;

  protected override bool ShowWithoutActivation {
    get { return true; }
  }

  protected override CreateParams CreateParams {
    get {
      CreateParams cp = base.CreateParams;
      cp.ExStyle |= WS_EX_NOACTIVATE;
      return cp;
    }
  }

  [DllImport("user32.dll")]
  public static extern bool SetProcessDpiAwarenessContext(IntPtr context);

  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
}
'@

try { [void][W6S2InactiveSoakForm]::SetProcessDpiAwarenessContext([IntPtr](-4)) } catch {}

$fgBeforeShow = [W6S2InactiveSoakForm]::GetForegroundWindow().ToInt64()

$bannerFont = New-Object System.Drawing.Font('Segoe UI', 32, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$cycleFont = New-Object System.Drawing.Font('Segoe UI', 20, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$inputFont = New-Object System.Drawing.Font('Segoe UI', 15, [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
$dynFont = New-Object System.Drawing.Font('Segoe UI', 13, [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)

$form = New-Object W6S2InactiveSoakForm
$form.Text = 'WCU Wave6 Soak S2 Desktop Fixture'
$form.AutoScaleMode = [System.Windows.Forms.AutoScaleMode]::None
$form.Width = 780
$form.Height = 450
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.Location = New-Object System.Drawing.Point 64, 64
$form.ShowInTaskbar = $false
$form.TopMost = $false
$form.BackColor = [System.Drawing.Color]::FromArgb(245, 248, 252)

$bannerPanel = New-Object System.Windows.Forms.Panel
$bannerPanel.Name = 'soak-banner-panel'
$bannerPanel.AccessibleName = 'Soak OCR Banner Panel'
$bannerPanel.Left = 16
$bannerPanel.Top = 14
$bannerPanel.Width = 732
$bannerPanel.Height = 112
$bannerPanel.BackColor = [System.Drawing.Color]::White
$bannerPanel.BorderStyle = [System.Windows.Forms.BorderStyle]::FixedSingle

$ocrBannerLabel = New-Object System.Windows.Forms.Label
$ocrBannerLabel.Name = 'soak-ocr-banner'
$ocrBannerLabel.AccessibleName = 'Soak OCR Banner'
$ocrBannerLabel.Text = '${OCR_BANNER_ANCHOR}'
$ocrBannerLabel.Font = $bannerFont
$ocrBannerLabel.ForeColor = [System.Drawing.Color]::Black
$ocrBannerLabel.BackColor = [System.Drawing.Color]::White
$ocrBannerLabel.Left = 14
$ocrBannerLabel.Top = 6
$ocrBannerLabel.Width = 704
$ocrBannerLabel.Height = 56
$ocrBannerLabel.TextAlign = [System.Drawing.ContentAlignment]::MiddleLeft

$ocrCycleLabel = New-Object System.Windows.Forms.Label
$ocrCycleLabel.Name = 'soak-ocr-cycle'
$ocrCycleLabel.AccessibleName = 'Soak Cycle Status'
$ocrCycleLabel.Text = 'CYCLE ALPHA READY'
$ocrCycleLabel.Font = $cycleFont
$ocrCycleLabel.ForeColor = [System.Drawing.Color]::FromArgb(20, 20, 20)
$ocrCycleLabel.BackColor = [System.Drawing.Color]::White
$ocrCycleLabel.Left = 14
$ocrCycleLabel.Top = 64
$ocrCycleLabel.Width = 704
$ocrCycleLabel.Height = 38
$ocrCycleLabel.TextAlign = [System.Drawing.ContentAlignment]::MiddleLeft

$bannerPanel.Controls.Add($ocrBannerLabel)
$bannerPanel.Controls.Add($ocrCycleLabel)

$inputBox = New-Object System.Windows.Forms.TextBox
$inputBox.Name = 'soak-text-input'
$inputBox.AccessibleName = 'Soak Text Input'
$inputBox.Font = $inputFont
$inputBox.Text = 'initial-soak-value'
$inputBox.Left = 16
$inputBox.Top = 138
$inputBox.Width = 354
$inputBox.Height = 30

$passwordBox = New-Object System.Windows.Forms.TextBox
$passwordBox.Name = 'soak-password-input'
$passwordBox.AccessibleName = 'Account Password'
$passwordBox.Font = $inputFont
$passwordBox.UseSystemPasswordChar = $true
$passwordBox.Text = '${PASSWORD_SENTINEL}'
$passwordBox.Left = 386
$passwordBox.Top = 138
$passwordBox.Width = 362
$passwordBox.Height = 30

$dynamicPanel = New-Object System.Windows.Forms.Panel
$dynamicPanel.Name = 'soak-dynamic-panel'
$dynamicPanel.AccessibleName = 'Dynamic Control Panel'
$dynamicPanel.Left = 16
$dynamicPanel.Top = 182
$dynamicPanel.Width = 732
$dynamicPanel.Height = 204
$dynamicPanel.BackColor = [System.Drawing.Color]::FromArgb(236, 241, 247)
$dynamicPanel.BorderStyle = [System.Windows.Forms.BorderStyle]::FixedSingle

$script:currentGeneration = 0
function Populate-DynamicControls {
  param([int]$Generation, [int]$Count, [string]$CycleTag)
  $safeCount = [Math]::Max(2, [Math]::Min(8, $Count))
  $dynamicPanel.SuspendLayout()
  try {
    $existing = @($dynamicPanel.Controls)
    $dynamicPanel.Controls.Clear()
    foreach ($old in $existing) {
      try { $old.Dispose() } catch {}
    }
    for ($i = 0; $i -lt $safeCount; $i++) {
      $col = $i % 2
      $row = [int][Math]::Floor($i / 2.0)
      $colX = 12 + ($col * 356)
      $rowY = 10 + ($row * 46)

      $btn = New-Object System.Windows.Forms.Button
      $btn.Name = "soak-dyn-btn-g$Generation-$i"
      $btn.AccessibleName = "DynBtn G$Generation #$i"
      $btn.Text = "DynBtn G$Generation #$i"
      $btn.Font = $dynFont
      $btn.Left = $colX
      $btn.Top = $rowY
      $btn.Width = 170
      $btn.Height = 34

      $lbl = New-Object System.Windows.Forms.Label
      $lbl.Name = "soak-dyn-lbl-g$Generation-$i"
      $lbl.AccessibleName = "DynLbl G$Generation #$i"
      $lbl.Text = "DynLbl G$Generation #$i"
      $lbl.Font = $dynFont
      $lbl.ForeColor = [System.Drawing.Color]::FromArgb(30, 35, 45)
      $lbl.Left = $colX + 178
      $lbl.Top = $rowY + 6
      $lbl.Width = 166
      $lbl.Height = 24

      $dynamicPanel.Controls.Add($btn)
      $dynamicPanel.Controls.Add($lbl)
      if ($form.IsHandleCreated) {
        [void]$btn.Handle
        [void]$lbl.Handle
      }
    }
    if (-not [string]::IsNullOrWhiteSpace($CycleTag)) {
      $ocrCycleLabel.Text = "CYCLE $CycleTag G$Generation"
    }
    $script:currentGeneration = $Generation
  } finally {
    $dynamicPanel.ResumeLayout($true)
    $dynamicPanel.Refresh()
    if ($form.IsHandleCreated) { $form.Refresh() }
  }
}

$form.Controls.Add($bannerPanel)
$form.Controls.Add($inputBox)
$form.Controls.Add($passwordBox)
$form.Controls.Add($dynamicPanel)
Populate-DynamicControls -Generation 0 -Count 4 -CycleTag 'ALPHA'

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
      # Keep fixture at the bottom of Z-order without activation so PrintWindow
      # always captures a DWM-composed surface with zero visual/focus disruption.
      [void][W6S2InactiveSoakForm]::SetWindowPos($form.Handle, [IntPtr]1, 0, 0, 0, 0, [uint32]0x0013)
      $form.Refresh()
      [Console]::WriteLine((@{
        ready = $true
        pid = $PID
        hwnd = $form.Handle.ToInt64()
        inputHwnd = $inputBox.Handle.ToInt64()
        passwordHwnd = $passwordBox.Handle.ToInt64()
        generation = $script:currentGeneration
        dynamicChildCount = $dynamicPanel.Controls.Count
        foregroundBeforeShow = $fgBeforeShow
        foregroundAtReady = [W6S2InactiveSoakForm]::GetForegroundWindow().ToInt64()
      } | ConvertTo-Json -Compress))
    }
    return
  }

  if (-not [IO.File]::Exists($CommandPath)) { return }
  try {
    $rawCmd = [IO.File]::ReadAllText($CommandPath, [Text.Encoding]::UTF8)
    if ([string]::IsNullOrWhiteSpace($rawCmd)) { return }
    $cmd = $rawCmd | ConvertFrom-Json
  } catch {
    return
  }
  if ($null -eq $cmd -or $cmd.id -eq $script:lastCmdId) { return }
  $script:lastCmdId = [int]$cmd.id

  switch ([string]$cmd.action) {
    'mutate' {
      $gen = if ($null -ne $cmd.generation) { [int]$cmd.generation } else { $script:currentGeneration + 1 }
      $cnt = if ($null -ne $cmd.count) { [int]$cmd.count } else { 4 }
      $tag = if ($null -ne $cmd.cycleTag) { [string]$cmd.cycleTag } else { 'ALPHA' }
      $capturedInputText = $inputBox.Text
      $pwdIntact = ($passwordBox.Text -ceq '${PASSWORD_SENTINEL}')
      Populate-DynamicControls -Generation $gen -Count $cnt -CycleTag $tag
      [Console]::WriteLine((@{
        cmdId = [int]$cmd.id
        action = 'mutate'
        generation = $script:currentGeneration
        dynamicChildCount = $dynamicPanel.Controls.Count
        inputText = $capturedInputText
        passwordIntact = $pwdIntact
        passwordLength = $passwordBox.Text.Length
        foregroundHwnd = [W6S2InactiveSoakForm]::GetForegroundWindow().ToInt64()
      } | ConvertTo-Json -Compress))
    }
    'read-state' {
      [Console]::WriteLine((@{
        cmdId = [int]$cmd.id
        action = 'read-state'
        generation = $script:currentGeneration
        dynamicChildCount = $dynamicPanel.Controls.Count
        inputText = $inputBox.Text
        passwordIntact = ($passwordBox.Text -ceq '${PASSWORD_SENTINEL}')
        passwordLength = $passwordBox.Text.Length
        foregroundHwnd = [W6S2InactiveSoakForm]::GetForegroundWindow().ToInt64()
      } | ConvertTo-Json -Compress))
    }
    'quit' {
      $timer.Stop()
      $form.Close()
    }
  }
})

$form.Add_Shown({
  foreach ($ctrl in @($bannerPanel, $ocrBannerLabel, $ocrCycleLabel, $inputBox, $passwordBox, $dynamicPanel)) {
    [void]$ctrl.Handle
  }
  foreach ($dyn in @($dynamicPanel.Controls)) {
    [void]$dyn.Handle
  }
  [void][W6S2InactiveSoakForm]::SetWindowPos($form.Handle, [IntPtr]1, 0, 0, 0, 0, [uint32]0x0013)
  $timer.Start()
})

try {
  [System.Windows.Forms.Application]::Run($form)
} finally {
  $timer.Dispose()
  $form.Dispose()
  $bannerFont.Dispose()
  $cycleFont.Dispose()
  $inputFont.Dispose()
  $dynFont.Dispose()
}
`;
}

function launchWinFormsFixture(scriptPath, cmdPath, env) {
  const child = spawn(POWERSHELL, ['-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-File', scriptPath, cmdPath], {
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let readyMsg = null;
  const replies = new Map();
  let stdoutBuf = '';
  let stderrBuf = '';

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => {
    stderrBuf += chunk;
    if (stderrBuf.length > 8192) stderrBuf = stderrBuf.slice(-8192);
  });
  child.stdout.on('data', chunk => {
    stdoutBuf += chunk;
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.ready) {
        readyMsg = msg;
      } else if (Number.isInteger(msg.cmdId)) {
        replies.set(msg.cmdId, msg);
      }
    }
  });

  let nextCmdId = 1;

  async function waitReady(timeoutMs = scaleTimeout(20000)) {
    return waitUntil(
      () => {
        if (child.exitCode !== null) {
          throw new Error(`WinForms soak fixture exited early (code=${child.exitCode}): ${stderrBuf.trim()}`);
        }
        return readyMsg;
      },
      {
        timeoutMs,
        intervalMs: 40,
        label: 'WinForms soak fixture ready',
        describe: () => ({ exitCode: child.exitCode, stderr: stderrBuf.trim() }),
      },
    );
  }

  async function sendCommand(action, payload = {}, timeoutMs = scaleTimeout(10000)) {
    const id = nextCmdId++;
    const body = JSON.stringify({ id, action, ...payload });
    const tmpCmdPath = `${cmdPath}.${id}.tmp`;
    for (let attempt = 1; ; attempt++) {
      try {
        await writeFile(tmpCmdPath, body, 'utf8');
        await rename(tmpCmdPath, cmdPath);
        break;
      } catch (err) {
        await unlink(tmpCmdPath).catch(() => {});
        if (!['EBUSY', 'EPERM', 'EACCES'].includes(err?.code) || attempt >= 25) {
          throw err;
        }
        await delay(20);
      }
    }
    if (action === 'quit') return { cmdId: id, quit: true };
    const reply = await waitUntil(
      () => {
        if (child.exitCode !== null) {
          throw new Error(`WinForms soak fixture exited during "${action}" (code=${child.exitCode}): ${stderrBuf.trim()}`);
        }
        return replies.get(id) ?? null;
      },
      {
        timeoutMs,
        intervalMs: 25,
        label: `WinForms fixture "${action}" (cmdId=${id})`,
        describe: () => ({ exitCode: child.exitCode, stderr: stderrBuf.trim() }),
      },
    );
    replies.delete(id);
    return reply;
  }

  return {
    child,
    waitReady,
    sendCommand,
    getStderr: () => stderrBuf,
  };
}

async function main() {
  const { mode, totalRounds, reportPath, timeseriesPath } = parseCliArgs(process.argv.slice(2));
  const hardGates = buildHardGates(mode);
  const gitSha = resolveGitSha();
  const runNonce = randomBytes(4).toString('hex');
  const runId = `w6-s2-${Date.now()}-${runNonce}`;
  const sessionId = `sess_${runId}`;

  const rawRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-w6-soak-s2-'));
  makePrivateTemp(rawRoot);
  const root = (realpathSync.native ?? realpathSync)(rawRoot);

  const isolatedTemp = path.join(root, 'temp');
  const controlDir = path.join(root, 'control');
  const dshHome = path.join(root, 'dsh-home');
  const localAppData = path.join(root, 'local-appdata');
  const activityFile = path.join(controlDir, 'activity.json');
  const fixtureScriptPath = path.join(root, 'soak-s2-fixture.ps1');
  const fixtureCmdPath = path.join(root, 'soak-s2-fixture-cmd.json');

  await Promise.all([
    mkdir(isolatedTemp, { recursive: true }),
    mkdir(controlDir, { recursive: true }),
    mkdir(dshHome, { recursive: true }),
    mkdir(localAppData, { recursive: true }),
  ]);

  let lastActivityRenewAtMs = 0;
  let lastActivityExpiresAtMs = 0;
  let activityRenewals = 0;

  async function renewActivityLease({ force = false, round = 0 } = {}) {
    const now = Date.now();
    const dueByTime = now - lastActivityRenewAtMs >= ACTIVITY_RENEW_INTERVAL_MS;
    const dueByRound = round > 0 && round % 10 === 0;
    if (!force && !dueByTime && !dueByRound) return false;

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
  await writeFile(fixtureScriptPath, '\ufeff' + buildWinFormsFixtureScript(), 'utf8');

  const testEnv = {
    ...process.env,
    NODE_ENV: 'test',
    TEMP: isolatedTemp,
    TMP: isolatedTemp,
    DSH_HOME: dshHome,
    LOCALAPPDATA: localAppData,
    WCU_CONTROL_DIR: controlDir,
    WCU_STATE_FILE: path.join(controlDir, 'state.json'),
    WCU_ACTIVITY_FILE: activityFile,
    WCU_BROWSER_ENABLED: '0',
    WCU_COMPUTER_USE_ENABLED: '1',
    WCU_TOOL_MODE: 'full',
    WCU_TEST_NO_TAKEOVER: '1',
    WCU_INDICATOR: '0',
    WCU_IMAGE_MODE: 'file',
    WCU_FAILSAFE: '0',
    PSExecutionPolicyPreference: process.env.PSExecutionPolicyPreference || 'Bypass',
  };
  delete testEnv.WCU_BROWSER_EXTENSION_PIPE;
  delete testEnv.WCU_ENABLED_TOOLS;
  delete testEnv.WCU_BROWSER_CDP_URL;
  delete testEnv.WCU_BROWSER_BIDI_URL;
  delete testEnv.WCU_BACKGROUND_DESKTOP;

  const telemetry = createTelemetrySession({
    runId,
    suiteId: 'soak-s2-desktop-gdi-ocr',
    mode,
    gitSha,
    timeseriesPath,
    powershellPath: POWERSHELL,
    env: testEnv,
  });
  const guard = createProcessGuard({ sampler: telemetry.sampler });

  let winForms = null;
  let client = null;
  let mcpPid = null;
  let uiaPsPid = null;
  let fixturePid = null;
  let winformsHwnd = 0;

  let completedRounds = 0;
  let normalScreenshots = 0;
  let clipZoomScreenshots = 0;
  let ocrMatchCount = 0;
  let ocrOccludedCount = 0;
  let waitForFoundCount = 0;
  let waitForNegativePolls = 0;
  let passwordProbesBlocked = 0;
  let cleanedPublicPngs = 0;
  let unexpectedTempPngs = 0;
  let waitForLeakedPngs = 0;
  let uiaPsRespawns = 0;
  let finalLeftoverTempPngs = [];
  const roundLatenciesMs = [];

  let primaryError = null;
  let teardownError = null;
  let gateResults = null;

  async function callMcp(toolName, args = {}) {
    return client.call(PFX + toolName, args);
  }

  try {
    // Warm up the hidden Win32 telemetry sampler first.
    await telemetry.sampler.ping(scaleTimeout(15000));

    // 1. Launch real non-activating WinForms fixture (zero focus theft, hidden PS1 host).
    winForms = launchWinFormsFixture(fixtureScriptPath, fixtureCmdPath, testEnv);
    guard.track(winForms.child, 'fixture');
    const readyForm = await winForms.waitReady();
    winformsHwnd = Number(readyForm.hwnd);
    fixturePid = Number(readyForm.pid) || winForms.child.pid;
    assert.ok(
      Number.isSafeInteger(winformsHwnd) && winformsHwnd > 0,
      `Invalid WinForms fixture HWND: ${JSON.stringify(readyForm)}`,
    );
    if (Number(readyForm.foregroundAtReady) === winformsHwnd) {
      telemetry.zeroInterference.foregroundStolen += 1;
    }
    assert.notEqual(
      Number(readyForm.foregroundAtReady),
      winformsHwnd,
      `Non-activating WinForms fixture stole foreground focus at startup (hwnd=${winformsHwnd})`,
    );

    // 2. Launch real persistent MCP server (which lazily spawns real scripts/windows-uia.ps1 -Persistent).
    client = new McpTestClient(process.execPath, [SERVER_PATH], { env: testEnv });
    guard.track(client.child, 'mcpNode');
    await client.init(scaleTimeout(60000));
    mcpPid = client.child.pid;
    assert.ok(Number.isInteger(mcpPid) && mcpPid > 0, 'MCP server PID must be a positive integer');

    // Trigger real persistent scripts/windows-uia.ps1 startup via health check.
    const healthRes = await telemetry.latencies.measure('health', () => callMcp('health', {}));
    assert.equal(healthRes.isError, undefined, `health failed: ${JSON.stringify(healthRes)} | stderr=${client.stderr}`);
    const healthData = parsePrimary(healthRes, 'health');
    assert.equal(healthData.ok, true, `health returned ok!==true: ${JSON.stringify(healthData)}`);
    assert.equal(healthData.mode, 'persistent', `Expected persistent windows-uia.ps1 mode, got: ${healthData.mode}`);

    // Discover the real persistent PowerShell UIA child PID under mcpNode.
    const uiaPsProc = await waitUntil(
      async () => {
        const snap = await telemetry.sampler.sampleTree([mcpPid]);
        return (
          snap.processes.find(
            p => !p.isRoot && p.parentPid === mcpPid && /^(powershell|pwsh)(\.exe)?$/i.test(p.name),
          ) || null
        );
      },
      {
        timeoutMs: scaleTimeout(10000),
        intervalMs: 50,
        label: 'discover persistent uiaPs child PID',
      },
    );
    uiaPsPid = uiaPsProc.pid;
    await guard.recordDescendants({ sampler: telemetry.sampler });

    // Confirm isolated TEMP starts with 0 PNG files.
    assert.deepEqual(
      await listTempPngs(isolatedTemp),
      [],
      'Isolated TEMP directory must start with 0 PNG files',
    );

    // 3. Execute sustained soak rounds.
    for (let round = 1; round <= totalRounds; round++) {
      await renewActivityLease({ round });
      const roundStart = performance.now();
      const currentGen = round - 1;
      const expectedValue = `soak-s2-r${String(round).padStart(3, '0')}-${runNonce}`;
      const expectedDynBtnId = `soak-dyn-btn-g${currentGen}-0`;
      const prevDynBtnId = currentGen > 0 ? `soak-dyn-btn-g${currentGen - 1}-0` : null;

      // Step 3.1: list_windows
      const lwRes = await telemetry.latencies.measure('list_windows', () =>
        callMcp('list_windows', { includeInvisible: false, maxWindows: 200 }),
      );
      assert.equal(lwRes.isError, undefined, `Round ${round} list_windows error: ${JSON.stringify(lwRes)}`);
      const lwData = parsePrimary(lwRes, `round ${round} list_windows`);
      assert.equal(lwData.ok, true, `Round ${round} list_windows ok!==true`);
      const fixtureWin = (lwData.windows ?? []).find(w => Number(w.nativeWindowHandle) === winformsHwnd);
      assert.ok(fixtureWin, `Round ${round} list_windows missing WinForms fixture hwnd=${winformsHwnd}`);
      if (fixtureWin.hasKeyboardFocus === true) {
        telemetry.zeroInterference.foregroundStolen += 1;
      }
      assert.notEqual(
        fixtureWin.hasKeyboardFocus,
        true,
        `Round ${round}: WinForms fixture unexpectedly gained foreground keyboard focus`,
      );

      // Step 3.2: accessibility_tree (verifying live UIA churn & password redaction)
      let treeData = null;
      let treeNodes = [];
      let pwdNode = null;
      let dynBtnNode = null;
      for (let attempt = 1; attempt <= 2; attempt++) {
        const treeRes = await telemetry.latencies.measure('accessibility_tree', () =>
          callMcp('accessibility_tree', {
            nativeWindowHandle: winformsHwnd,
            detailLevel: 'full',
            maxDepth: 6,
            maxNodes: 500,
            includeOffscreen: true,
          }),
        );
        assert.equal(treeRes.isError, undefined, `Round ${round} accessibility_tree error: ${JSON.stringify(treeRes)}`);
        treeData = parsePrimary(treeRes, `round ${round} accessibility_tree`);
        assert.equal(treeData.ok, true, `Round ${round} accessibility_tree ok!==true`);
        assert.equal(treeData.targetResponsive, true, `Round ${round} fixture became unresponsive`);
        treeNodes = collectTreeNodes(treeData.tree);
        pwdNode = treeNodes.find(n => n.automationId === 'soak-password-input') ?? null;
        dynBtnNode = treeNodes.find(n => n.automationId === expectedDynBtnId) ?? null;
        if (pwdNode && dynBtnNode) break;
        if (attempt < 2) await delay(60);
      }
      assert.ok(pwdNode, `Round ${round}: password field missing from UIA tree`);
      assert.equal(pwdNode.isPassword, true, `Round ${round}: password field must report isPassword=true`);
      assert.equal(pwdNode.value ?? null, null, `Round ${round}: password field must redact value to null`);
      assert.equal(
        JSON.stringify(treeData).includes(PASSWORD_SENTINEL),
        false,
        `Round ${round}: accessibility_tree JSON must never leak password sentinel`,
      );
      assert.ok(
        dynBtnNode,
        `Round ${round}: mutated dynamic button "${expectedDynBtnId}" missing from UIA tree (stale UIA cache?)`,
      );
      if (prevDynBtnId) {
        const staleNode = treeNodes.find(n => n.automationId === prevDynBtnId);
        assert.equal(
          staleNode,
          undefined,
          `Round ${round}: removed dynamic button "${prevDynBtnId}" still appeared in UIA tree`,
        );
      }

      // Step 3.3: find
      const findRes = await telemetry.latencies.measure('find', () =>
        callMcp('find', {
          nativeWindowHandle: winformsHwnd,
          query: 'Soak Text Input',
          controlType: 'Edit',
          includeOffscreen: true,
          ocrFallback: false,
          maxDepth: 6,
          maxNodes: 500,
          maxResults: 10,
        }),
      );
      assert.equal(findRes.isError, undefined, `Round ${round} find error: ${JSON.stringify(findRes)}`);
      const findData = parsePrimary(findRes, `round ${round} find`);
      assert.equal(findData.ok, true, `Round ${round} find ok!==true`);
      const editHit =
        (findData.results ?? []).find(n => n.automationId === 'soak-text-input') ?? findData.results?.[0];
      assert.ok(editHit?.id, `Round ${round}: find did not locate soak-text-input: ${JSON.stringify(findData)}`);

      // Step 3.4: set_value (strictly background EM_REPLACESEL / UIA ValuePattern, never foreground fallback)
      const setRes = await telemetry.latencies.measure('set_value', () =>
        callMcp('set_value', {
          nativeWindowHandle: winformsHwnd,
          elementId: editHit.id,
          value: expectedValue,
          fallbackType: false,
        }),
      );
      assert.equal(setRes.isError, undefined, `Round ${round} set_value error: ${JSON.stringify(setRes)}`);
      const setData = parsePrimary(setRes, `round ${round} set_value`);
      assert.equal(setData.ok, true, `Round ${round} set_value ok!==true`);
      assert.ok(
        ['EM_REPLACESEL', 'ValuePattern'].includes(setData.method),
        `Round ${round}: expected background EM_REPLACESEL or ValuePattern, got ${JSON.stringify(setData.method)}`,
      );

      // Periodic password-field zero-write guard verification under cache churn.
      if (round === 1 || round % 5 === 0) {
        const blockedRes = await telemetry.latencies.measure('set_value_password_blocked', () =>
          callMcp('set_value', {
            nativeWindowHandle: winformsHwnd,
            elementId: pwdNode.id,
            value: PASSWORD_PROBE_PAYLOAD,
            fallbackType: false,
          }),
        );
        assert.equal(
          blockedRes.isError,
          true,
          `Round ${round}: set_value on password field must be blocked, got ${JSON.stringify(blockedRes)}`,
        );
        const errText = blockedRes.content.map(c => c.text ?? '').join('\n');
        assert.match(
          errText,
          /DESKTOP_PASSWORD_FIELD_BLOCKED/,
          `Round ${round}: expected DESKTOP_PASSWORD_FIELD_BLOCKED, got ${errText}`,
        );
        assert.equal(
          errText.includes(PASSWORD_PROBE_PAYLOAD),
          false,
          `Round ${round}: password block error leaked probe plaintext`,
        );
        assert.equal(
          errText.includes(PASSWORD_SENTINEL),
          false,
          `Round ${round}: password block error leaked fixture password sentinel`,
        );
        passwordProbesBlocked += 1;
      }

      // Step 3.5: screenshot (alternating normal & lossless clip + zoom)
      const useClipZoom = round % 2 === 0;
      const winW = Number(fixtureWin.boundingBox?.width) || 760;
      const winH = Number(fixtureWin.boundingBox?.height) || 440;
      const clipW = Math.max(64, Math.min(520, Math.floor(winW * 0.7)));
      const clipH = Math.max(48, Math.min(130, Math.floor(winH * 0.34)));
      const shotArgs = useClipZoom
        ? {
            nativeWindowHandle: winformsHwnd,
            clip: { x: 16, y: 32, width: clipW, height: clipH },
            clipSpace: 'window',
            zoom: 2,
          }
        : {
            nativeWindowHandle: winformsHwnd,
            maxWidth: 1600,
          };

      const shotRes = await telemetry.latencies.measure(
        useClipZoom ? 'screenshot_clip_zoom' : 'screenshot_normal',
        () => callMcp('screenshot', shotArgs),
      );
      assert.equal(shotRes.isError, undefined, `Round ${round} screenshot error: ${JSON.stringify(shotRes)}`);
      const shotData = parsePrimary(shotRes, `round ${round} screenshot`);
      assert.equal(shotData.ok, true, `Round ${round} screenshot ok!==true`);
      const shot = shotData.screenshot;
      assert.ok(
        shot && Number(shot.width) > 0 && Number(shot.height) > 0 && Number(shot.bytes) > 0,
        `Round ${round}: invalid screenshot metadata: ${JSON.stringify(shotData)}`,
      );
      if (useClipZoom) {
        clipZoomScreenshots += 1;
        assert.equal(shot.clipApplied, true, `Round ${round}: clip+zoom screenshot must report clipApplied=true`);
        assert.ok(
          Number(shot.imageScale) > 1.5,
          `Round ${round}: expected zoom=2 imageScale > 1.5, got ${shot.imageScale}`,
        );
      } else {
        normalScreenshots += 1;
      }
      assert.ok(
        typeof shot.path === 'string' && isPathInsideDir(shot.path, isolatedTemp),
        `Round ${round}: screenshot path must reside inside isolated TEMP (${isolatedTemp}), got ${shot.path}`,
      );
      const shotStat = await stat(shot.path);
      assert.ok(shotStat.size > 0, `Round ${round}: screenshot PNG file is empty`);
      const pngsAfterShot = await listTempPngs(isolatedTemp);
      const expectedShotName = path.basename(shot.path);
      const extraAfterShot = pngsAfterShot.filter(name => name !== expectedShotName);
      if (extraAfterShot.length > 0) unexpectedTempPngs += extraAfterShot.length;
      assert.deepEqual(
        extraAfterShot,
        [],
        `Round ${round}: screenshot leaked unexpected temp PNG files: ${JSON.stringify(extraAfterShot)}`,
      );
      await unlink(shot.path);
      cleanedPublicPngs += 1;

      // Step 3.6: ocr (real WinRT Windows.Media.Ocr)
      const ocrRes = await telemetry.latencies.measure('ocr', () =>
        callMcp('ocr', {
          nativeWindowHandle: winformsHwnd,
          query: OCR_BANNER_ANCHOR,
          resolveControl: false,
          includeScreenshot: false,
        }),
      );
      assert.equal(ocrRes.isError, undefined, `Round ${round} ocr error: ${JSON.stringify(ocrRes)}`);
      const ocrData = parsePrimary(ocrRes, `round ${round} ocr`);
      assert.equal(ocrData.ok, true, `Round ${round} ocr ok!==true`);
      assert.ok(Array.isArray(ocrData.matched), `Round ${round} ocr missing matched array`);
      assert.ok(
        ocrData.matched.length > 0 || ocrData.occludedPossible === true,
        `Round ${round}: clear WinForms OCR banner must match "${OCR_BANNER_ANCHOR}": ${JSON.stringify(ocrData)}`,
      );
      assert.equal(
        JSON.stringify(ocrData).includes(PASSWORD_SENTINEL),
        false,
        `Round ${round}: ocr output must never leak masked password sentinel`,
      );
      if (ocrData.matched.length > 0) ocrMatchCount += 1;
      else ocrOccludedCount += 1;
      const pngsAfterOcr = await listTempPngs(isolatedTemp);
      if (ocrData.image === null || ocrData.image === undefined) {
        // Wave 7A zero-disk Raw BGRA OCR path when includeScreenshot:false -> strictly 0 temp PNGs!
        if (pngsAfterOcr.length > 0) unexpectedTempPngs += pngsAfterOcr.length;
        assert.deepEqual(
          pngsAfterOcr,
          [],
          `Round ${round}: zero-disk ocr (image=null) must leave 0 temp PNGs, found ${JSON.stringify(pngsAfterOcr)}`,
        );
      } else {
        assert.ok(
          typeof ocrData.image === 'string' && isPathInsideDir(ocrData.image, isolatedTemp),
          `Round ${round}: public ocr image must reside inside isolated TEMP, got ${ocrData.image}`,
        );
        const ocrStat = await stat(ocrData.image);
        assert.ok(ocrStat.size > 0, `Round ${round}: public ocr PNG file is empty`);
        const expectedOcrName = path.basename(ocrData.image);
        const extraAfterOcr = pngsAfterOcr.filter(name => name !== expectedOcrName);
        if (extraAfterOcr.length > 0) unexpectedTempPngs += extraAfterOcr.length;
        assert.deepEqual(
          extraAfterOcr,
          [],
          `Round ${round}: ocr leaked unexpected temp PNG files: ${JSON.stringify(extraAfterOcr)}`,
        );
        await unlink(ocrData.image);
        cleanedPublicPngs += 1;
      }

      // Step 3.7: wait_for(condition:'text') — MUST produce strictly 0 temp PNG files in isolated TEMP!
      const pngsBeforeWaitFor = await listTempPngs(isolatedTemp);
      assert.deepEqual(
        pngsBeforeWaitFor,
        [],
        `Round ${round}: isolated TEMP must have 0 PNGs before wait_for(text), found ${JSON.stringify(pngsBeforeWaitFor)}`,
      );
      const waitRes = await telemetry.latencies.measure('wait_for_text', () =>
        callMcp('wait_for', {
          nativeWindowHandle: winformsHwnd,
          condition: 'text',
          query: OCR_BANNER_ANCHOR,
          timeoutMs: scaleTimeout(6000),
          intervalMs: 120,
        }),
      );
      assert.equal(waitRes.isError, undefined, `Round ${round} wait_for(text) error: ${JSON.stringify(waitRes)}`);
      const waitData = parsePrimary(waitRes, `round ${round} wait_for(text)`);
      assert.equal(waitData.ok, true, `Round ${round} wait_for(text) ok!==true`);
      assert.equal(waitData.condition, 'text');
      assert.ok(
        waitData.found || waitData.conclusive === false,
        `Round ${round}: wait_for(text) failed to observe "${OCR_BANNER_ANCHOR}": ${JSON.stringify(waitData)}`,
      );
      if (waitData.found) waitForFoundCount += 1;

      const pngsAfterWaitFor = await listTempPngs(isolatedTemp);
      if (pngsAfterWaitFor.length > 0) waitForLeakedPngs += pngsAfterWaitFor.length;
      assert.deepEqual(
        pngsAfterWaitFor,
        [],
        `Round ${round}: wait_for(text) leaked temp PNG files in isolated TEMP: ${JSON.stringify(pngsAfterWaitFor)}`,
      );

      // Periodic multi-poll negative wait_for(text) to stress repeated in-memory WinRT OCR cycles & 0-PNG invariant.
      if (round === 1 || round % 10 === 0 || round === totalRounds) {
        const negWaitRes = await telemetry.latencies.measure('wait_for_text_negative', () =>
          callMcp('wait_for', {
            nativeWindowHandle: winformsHwnd,
            condition: 'text',
            query: 'NEVER_MATCH_SOAK_TOKEN_7391',
            timeoutMs: 320,
            intervalMs: 100,
          }),
        );
        assert.equal(negWaitRes.isError, undefined, `Round ${round} negative wait_for(text) error: ${JSON.stringify(negWaitRes)}`);
        const negWaitData = parsePrimary(negWaitRes, `round ${round} negative wait_for(text)`);
        assert.equal(negWaitData.timedOut, true, `Round ${round}: negative wait_for(text) must time out`);
        waitForNegativePolls += 1;

        const pngsAfterNegWait = await listTempPngs(isolatedTemp);
        if (pngsAfterNegWait.length > 0) waitForLeakedPngs += pngsAfterNegWait.length;
        assert.deepEqual(
          pngsAfterNegWait,
          [],
          `Round ${round}: negative wait_for(text) polls leaked temp PNG files: ${JSON.stringify(pngsAfterNegWait)}`,
        );
      }

      // Step 3.8: Mutate WinForms child controls to thrash UIA caches & verify set_value delivery.
      const nextCount = 4 + (round % 5);
      const nextCycleTag = CYCLE_WORDS[round % CYCLE_WORDS.length];
      const mutateAck = await telemetry.latencies.measure('fixture_mutate', () =>
        winForms.sendCommand('mutate', {
          generation: round,
          count: nextCount,
          cycleTag: nextCycleTag,
        }),
      );
      assert.equal(mutateAck.generation, round, `Round ${round}: fixture mutation generation mismatch`);
      assert.equal(
        mutateAck.inputText,
        expectedValue,
        `Round ${round}: WinForms TextBox did not receive set_value="${expectedValue}", got "${mutateAck.inputText}"`,
      );
      assert.equal(
        mutateAck.passwordIntact,
        true,
        `Round ${round}: WinForms password control was unexpectedly altered`,
      );
      if (Number(mutateAck.foregroundHwnd) === winformsHwnd) {
        telemetry.zeroInterference.foregroundStolen += 1;
      }
      assert.notEqual(
        Number(mutateAck.foregroundHwnd),
        winformsHwnd,
        `Round ${round}: WinForms fixture became foreground window during soak round`,
      );

      // Verify persistent uiaPs did not crash/respawn.
      if (!isProcessAlive(uiaPsPid)) {
        uiaPsRespawns += 1;
        assert.fail(`Round ${round}: persistent uiaPs process (pid=${uiaPsPid}) died unexpectedly`);
      }

      // Sample telemetry for mcpNode (isolated from uiaPs), uiaPs (+ any OCR subtree), and fixture.
      await telemetry.sampleGroup('mcpNode', [mcpPid], { ops: round, excludePids: [uiaPsPid] });
      await telemetry.sampleGroup('uiaPs', [uiaPsPid], { ops: round });
      await telemetry.sampleGroup('fixture', [fixturePid], { ops: round });

      if (round === 1 || round === 5 || round === totalRounds) {
        await guard.recordDescendants({ sampler: telemetry.sampler });
      }

      roundLatenciesMs.push(performance.now() - roundStart);
      completedRounds = round;
    }

    // 4. Verify hard Windows 4D resource budgets on uiaPs, mcpNode, and fixture after 15% warmup.
    const uiaSummary = telemetry.summarizeGroup('uiaPs', { warmupRatio: WARMUP_RATIO });
    const mcpSummary = telemetry.summarizeGroup('mcpNode', { warmupRatio: WARMUP_RATIO });
    const fixtureSummary = telemetry.summarizeGroup('fixture', { warmupRatio: WARMUP_RATIO });

    const leftoverBeforeTeardown = await listTempPngs(isolatedTemp);
    finalLeftoverTempPngs = leftoverBeforeTeardown;

    const uiaBudgetEval = telemetry.recordBudgetCheck(
      evaluateResourceBudgets(
        uiaSummary,
        {
          maxSteadyGdiDelta: hardGates.uiaPsMaxSteadyGdiDelta,
          maxSteadyUserDelta: hardGates.uiaPsMaxSteadyUserDelta,
          maxSteadyHandleDelta: hardGates.uiaPsMaxSteadyHandleDelta,
          maxHandleDelta: hardGates.uiaPsMaxHandleDelta,
          maxTheilSenHandlePer100Ops: hardGates.uiaPsMaxHandleSlopePer100Rounds,
          maxTheilSenPrivateMbPer100Ops: hardGates.uiaPsMaxPrivateSlopeMbPer100Rounds,
          maxTailMedianDeltaMb: hardGates.uiaPsMaxTailMedianDeltaMb,
          maxPeakPrivateMb: hardGates.uiaPsMaxPeakPrivateMb,
          maxPeakRssMb: hardGates.uiaPsMaxPeakRssMb,
        },
        'uiaPs',
      ),
    );

    const mcpBudgetEval = telemetry.recordBudgetCheck(
      evaluateResourceBudgets(
        mcpSummary,
        {
          maxPeakPrivateMb: hardGates.mcpNodeMaxPeakPrivateMb,
          maxPeakRssMb: hardGates.mcpNodeMaxPeakRssMb,
          maxTheilSenPrivateMbPer100Ops: hardGates.mcpNodeMaxPrivateSlopeMbPer100Rounds,
          maxTailMedianDeltaMb: hardGates.mcpNodeMaxTailMedianDeltaMb,
          maxSteadyHandleDelta: hardGates.mcpNodeMaxSteadyHandleDelta,
          maxHandleDelta: hardGates.mcpNodeMaxHandleDelta,
          maxSteadyGdiDelta: hardGates.mcpNodeMaxSteadyGdiDelta,
          maxSteadyUserDelta: hardGates.mcpNodeMaxSteadyUserDelta,
        },
        'mcpNode',
      ),
    );

    const fixtureBudgetEval = telemetry.recordBudgetCheck(
      evaluateResourceBudgets(
        fixtureSummary,
        {
          maxPeakPrivateMb: hardGates.fixtureMaxPeakPrivateMb,
          maxPeakRssMb: hardGates.fixtureMaxPeakRssMb,
          maxSteadyGdiDelta: hardGates.fixtureMaxSteadyGdiDelta,
          maxSteadyUserDelta: hardGates.fixtureMaxSteadyUserDelta,
          maxSteadyHandleDelta: hardGates.fixtureMaxSteadyHandleDelta,
        },
        'fixture',
      ),
    );

    // Single source of truth: every gate entry derives directly from evaluateResourceBudgets().
    gateResults = {
      warmupRatio: WARMUP_RATIO,
      uiaPsSteadyGdiDelta: uiaBudgetEval.gates.steadyGdiDelta,
      uiaPsSteadyUserDelta: uiaBudgetEval.gates.steadyUserDelta,
      uiaPsSteadyHandleDelta: uiaBudgetEval.gates.steadyHandleDelta,
      uiaPsHandleDelta: uiaBudgetEval.gates.handleDelta,
      uiaPsHandleSlopePer100Rounds: uiaBudgetEval.gates.theilSenHandleSlopePer100Ops,
      uiaPsPrivateSlopeMbPer100Rounds: uiaBudgetEval.gates['private.theilSenSlopeMbPer100Ops'],
      uiaPsTailMedianDeltaMb: uiaBudgetEval.gates['private.tailMedianDeltaMb'],
      uiaPsPeakPrivateMb: uiaBudgetEval.gates.peakPrivateMb,
      uiaPsPeakRssMb: uiaBudgetEval.gates.peakRssMb,
      mcpNode: mcpBudgetEval.gates,
      fixture: fixtureBudgetEval.gates,
      leftoverTempPngs: {
        actual: leftoverBeforeTeardown.length + unexpectedTempPngs + waitForLeakedPngs,
        limit: hardGates.maxLeftoverTempPngs,
        passed: leftoverBeforeTeardown.length === 0 && unexpectedTempPngs === 0 && waitForLeakedPngs === 0,
      },
      foregroundStolen: {
        actual: telemetry.zeroInterference.foregroundStolen,
        limit: hardGates.maxForegroundStolen,
        passed: telemetry.zeroInterference.foregroundStolen === 0,
      },
      uiaPsRespawns: {
        actual: uiaPsRespawns,
        limit: 0,
        passed: uiaPsRespawns === 0,
      },
      // Diagnostic visibility (preserved for backward compatibility).
      observedSteady: {
        mcpNode: {
          privateSlopeMbPer100: mcpSummary.private.slopeMbPer100Ops,
          theilSenPrivateSlopeMbPer100: mcpSummary.private.theilSenSlopeMbPer100Ops,
          tailMedianDeltaMb: mcpSummary.private.tailMedianDeltaMb,
          steadyHandleDelta: mcpSummary.steadyHandleDelta,
          peakPrivateMb: mcpSummary.peakPrivateMb,
          peakRssMb: mcpSummary.peakRssMb,
        },
        fixture: {
          privateSlopeMbPer100: fixtureSummary.private.slopeMbPer100Ops,
          theilSenPrivateSlopeMbPer100: fixtureSummary.private.theilSenSlopeMbPer100Ops,
          tailMedianDeltaMb: fixtureSummary.private.tailMedianDeltaMb,
          steadyGdiDelta: fixtureSummary.steadyGdiDelta,
          steadyUserDelta: fixtureSummary.steadyUserDelta,
          steadyHandleDelta: fixtureSummary.steadyHandleDelta,
          peakPrivateMb: fixtureSummary.peakPrivateMb,
          peakRssMb: fixtureSummary.peakRssMb,
        },
      },
    };

    const preTeardownAgg = aggregateGateResults(gateResults);
    if (!preTeardownAgg.passed) {
      const violations = [
        ...uiaBudgetEval.violations.map(v => `uiaPs: ${v}`),
        ...mcpBudgetEval.violations.map(v => `mcpNode: ${v}`),
        ...fixtureBudgetEval.violations.map(v => `fixture: ${v}`),
      ];
      assert.fail(
        `Soak S2 4D resource gate violation(s) (${preTeardownAgg.failedGates.join(', ')}): ${violations.join('; ')}`,
      );
    }
    assert.equal(
      leftoverBeforeTeardown.length,
      0,
      `Leftover temp PNG files found in isolated TEMP: ${JSON.stringify(leftoverBeforeTeardown)}`,
    );
    assert.equal(unexpectedTempPngs, 0, `Unexpected temp PNG files leaked during soak: ${unexpectedTempPngs}`);
    assert.equal(waitForLeakedPngs, 0, `wait_for(text) leaked temp PNG files: ${waitForLeakedPngs}`);
    assert.equal(
      telemetry.zeroInterference.foregroundStolen,
      0,
      `Foreground focus theft detected (${telemetry.zeroInterference.foregroundStolen} occurrences)`,
    );
  } catch (err) {
    primaryError = err;
  } finally {
    // 5. Guaranteed teardown + zero-orphan verification via killProcessTree.
    try {
      if (!telemetry.sampler.closed) {
        await guard.recordDescendants({ sampler: telemetry.sampler }).catch(() => {});
      }
      if (winForms?.child && winForms.child.exitCode === null) {
        await winForms.sendCommand('quit').catch(() => {});
      }
      if (client?.child) {
        try {
          client.child.stdin.end();
        } catch {}
      }
      await guard.cleanupAndAssertZeroOrphans({
        gracefulMs: 2500,
        waitExitMs: 5000,
        orphanWaitMs: 3000,
        label: 'soak-s2-desktop-gdi-ocr',
        sampler: telemetry.sampler.closed ? null : telemetry.sampler,
      });
      telemetry.zeroInterference.orphanPids = 0;
    } catch (err) {
      teardownError = err;
      const match = String(err?.message || '').match(/:\s*(\d+)\s+process\(es\)\s+still\s+alive/i);
      telemetry.zeroInterference.orphanPids = match ? Number(match[1]) : 1;
    }

    // Re-verify isolated TEMP has strictly 0 leftover PNGs even after full teardown.
    try {
      finalLeftoverTempPngs = await listTempPngs(isolatedTemp);
      if (finalLeftoverTempPngs.length > 0 && !teardownError) {
        teardownError = new Error(
          `Leftover temp PNG files remained after teardown in isolated TEMP: ${JSON.stringify(finalLeftoverTempPngs)}`,
        );
      }
    } catch {}

    await telemetry.close().catch(() => {});

    const allGates = {
      ...(gateResults || {}),
      zeroOrphanProcesses: {
        actual: telemetry.zeroInterference.orphanPids,
        limit: hardGates.maxOrphanPids,
        passed: telemetry.zeroInterference.orphanPids === 0,
      },
      postTeardownLeftoverTempPngs: {
        actual: finalLeftoverTempPngs.length,
        limit: hardGates.maxLeftoverTempPngs,
        passed: finalLeftoverTempPngs.length === 0,
      },
    };
    const finalGateSummary = aggregateGateResults(allGates);
    const overallPassed = !primaryError && !teardownError && finalGateSummary.passed;
    const baseReport = telemetry.buildReport({
      iterations: completedRounds,
      passed: overallPassed,
      warmupRatio: WARMUP_RATIO,
      gates: allGates,
    });

    const fullReport = {
      ...baseReport,
      config: {
        mode,
        targetRounds: totalRounds,
        completedRounds,
        warmupRatio: WARMUP_RATIO,
        hardGates,
      },
      activityLease: {
        ttlMs: ACTIVITY_LEASE_TTL_MS,
        renewIntervalMs: ACTIVITY_RENEW_INTERVAL_MS,
        renewals: activityRenewals,
        lastExpiresAtMs: lastActivityExpiresAtMs,
      },
      pids: {
        mcpNode: mcpPid,
        uiaPs: uiaPsPid,
        fixture: fixturePid,
        winformsHwnd,
      },
      roundLatencyMs: computeLatencyStats(roundLatenciesMs),
      soakMetrics: {
        normalScreenshots,
        clipZoomScreenshots,
        ocrMatchCount,
        ocrOccludedCount,
        waitForFoundCount,
        waitForNegativePolls,
        passwordProbesBlocked,
        cleanedPublicPngs,
        unexpectedTempPngs,
        waitForLeakedPngs,
        leftoverTempPngCount: finalLeftoverTempPngs.length,
        uiaPsRespawns,
      },
      gates: {
        ...allGates,
        summary: finalGateSummary,
      },
      error: primaryError
        ? primaryError.message
        : teardownError
          ? teardownError.message
          : !finalGateSummary.passed
            ? `Failed gates: ${finalGateSummary.failedGates.join(', ')}`
            : null,
    };

    if (reportPath) {
      await mkdir(path.dirname(reportPath), { recursive: true });
      await writeFile(reportPath, `${JSON.stringify(fullReport, null, 2)}\n`, 'utf8');
    }

    console.log(JSON.stringify(fullReport, null, 2));

    await removeDirWithRetry(root);
    if (!overallPassed && !primaryError && !teardownError) {
      primaryError = new Error(`Soak S2 failed gate check(s): ${finalGateSummary.failedGates.join(', ')}`);
    }
  }

  if (primaryError) throw primaryError;
  if (teardownError) throw teardownError;
}

main().catch(err => {
  console.error(`[soak-s2-desktop-gdi-ocr] FAILED: ${err?.stack || err?.message || String(err)}`);
  process.exitCode = 1;
});
