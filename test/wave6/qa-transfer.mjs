// Wave 6 Benchmark B1–B2 — 12-Step Real Cross-Lane Business Workflow +
// Drift-Healing Live Mixed-Workflow Replay E2E
//
// Runs 100% unattended in the background with zero external network, zero focus theft,
// and zero orphan processes:
//   - Real `node mcp/server.mjs` MCP process (zero mocks)
//   - Real headless Chromium (`WCU_BROWSER_HEADLESS=1` -> `--headless=new`) over local
//     loopback business portal (`127.0.0.1:0`)
//   - Real non-activating WinForms desktop "Report Editor" (`ShowWithoutActivation => true`)
//     operated via background EM_REPLACESEL / BM_CLICK (zero physical mouse/keyboard input)
//   - Isolated private temp dir (`makePrivateTemp`) + `createTelemetrySession` + `createProcessGuard`
//
// Benchmark B1 (12-Step Real Cross-Lane Business Flow):
//   Step 1:  Launch non-activating WinForms Report Editor + real MCP server (`health` check).
//   Step 2:  Open local loopback business portal (`127.0.0.1:0/dashboard`) via `dsh:new-tab`.
//   Step 3:  Observe portal (`snapshot` with `focusQuery`) + click read-only `Quarterly Overview` tab.
//   Step 4:  Click CSV download button -> verify real CSV lands in isolated `downloadsDir` and
//            registers as `art_<8hex>` (`ref: '$artifact:art_...'`) in `list_windows.recentArtifacts`.
//   Step 5:  Discover WinForms Report Editor HWND + load downloaded CSV path via `$artifact:art_...`
//            (`set_value` EM_REPLACESEL) + click `Load Report` + click read-only `Preview Summary`.
//   Step 6:  Edit adjustment cell/line via background `set_value` on `edit-cell-input`.
//   Step 7:  Save CSV in-place via `Save Report` (same handler wired to `Ctrl+S`) -> verify file
//            on disk updated with new SHA-256 (`b1EditedSha256 !== b1OrigSha256`).
//   Step 8:  Attempt direct `$artifact:<b1ArtifactId>` use -> confirm TOCTOU protection detects
//            in-place modification (`WCU_ARTIFACT_TOCTOU_CHANGED`, `dispatch:'not_sent'`,
//            `outcome:'rejected'`), then call `reverifyArtifact` to refresh verified SHA-256.
//   Step 9:  Backfill/upload reverified `$artifact:<b1ArtifactId>` into portal `<input type="file">`
//            and fill parameterized `Audit Note`.
//   Step 10: Submit verified report -> assert loopback portal HTTP server received the EXACT
//            desktop-edited CSV bytes (SHA-256 match) and exact audit note.
//   Step 11: Compile real `controlDir/turn-trace.jsonl` via `compileTurnTraceToDraft` into a
//            `mixed_workflow_draft` -> promote via `saveDraftAsWorkflow` to a v2 `mixed_workflow`
//            verifying `$artifact:download_1` linkage and zero raw plaintext / local path leakage.
//   Step 12: Checkpoint B1 full process-tree telemetry & zero focus-theft assertion.
//
// Benchmark B2 (Real Drift-Healing Live Replay of Promoted v2 `mixed_workflow`):
//   - Mutates local portal DOM (renames non-testid tab id `#tab-quarterly-view` -> `#tab-quarterly-panel-v2`,
//     shifts position and visible label slightly while preserving semantic `role="tab"` + `aria-label`)
//     AND mutates WinForms layout (shifts control positions + replaces `preview-summary-btn` with
//     dynamic AutomationId `'904218'` while keeping semantic `Name = 'Preview Summary'`).
//   - Executes the promoted v2 `mixed_workflow` via the real `executeMixedWorkflow` from
//     `mcp/test-cases.mjs` wired to live MCP browser & desktop callbacks with new B2 parameters ->
//     verifies read-only browser & desktop steps self-heal cleanly (`healedSteps`), `$artifact:download_1`
//     dynamically binds to B2's NEW `art_<8hex>`, portal receives B2's exact desktop-edited CSV SHA-256,
//     `drift-logs.json` records valid pending repin candidates, and signed `case-*.md` remains unmutated.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  ARTIFACT_ERROR_CODES,
  ARTIFACT_ID_RE,
  createArtifactBridge,
} from '../../mcp/artifact-bridge.mjs';
import { buildSelectorBundle } from '../../mcp/selector-bundle.mjs';
import {
  executeMixedWorkflow,
  getCase,
  saveDraftAsWorkflow,
  writeDraft,
} from '../../mcp/test-cases.mjs';
import {
  DEFAULT_HEAL_BUDGET,
  classifyStepSafety,
  isStepEligibleForReadonlyNav,
  readDriftLogs,
} from '../../mcp/workflow-healing.mjs';
import {
  compileTurnTraceToDraft,
  readRedactedTurnTrace,
} from '../../mcp/workflow-http.mjs';
import { testCasesRoot } from '../../mcp/workflow-recorder.mjs';
import { McpTestClient } from '../mcp-test-client.mjs';
import { makePrivateTemp } from '../private-temp.mjs';
import {
  createProcessGuard,
  createTelemetrySession,
  scaleTimeout,
  waitUntil,
} from './telemetry.mjs';

if (process.platform !== 'win32') {
  throw new Error('Benchmark B1–B2 real cross-lane E2E requires Windows.');
}

const PFX = 'windows_computer_use_';
const SERVER_PATH = fileURLToPath(new URL('../../mcp/server.mjs', import.meta.url));
const POWERSHELL = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';
const WORKFLOW_NAME = 'B1-B2 Cross-Lane Business Report Flow';
const EDITOR_WINDOW_TITLE = 'WCU B1-B2 Report Editor';

const B1_ADJUSTMENT_VAL = 'ROW-ADJ-B1,WEST,425.50';
const B1_AUDIT_NOTE = 'AUDIT-B1-VERIFIED-2026';
const B2_ADJUSTMENT_VAL = 'ROW-ADJ-B2,APAC,889.75';
const B2_AUDIT_NOTE = 'AUDIT-B2-REPLAY-HEALED-2026';

const LOCAL_PATH_LEAK_RE = /(?:file:\/\/|[A-Za-z]:\\|\\\\[^\\\s]+\\|(?:^|["'\s])\/(?:Users|home)\/)/i;
const FORBIDDEN_PLAINTEXT_KEYS = new Set([
  'value',
  'values',
  'rawValue',
  'rawValues',
  'typedText',
  'inputText',
  'clipboard',
  'password',
]);

function sha256Hex(bufOrText) {
  return createHash('sha256')
    .update(Buffer.isBuffer(bufOrText) ? bufOrText : Buffer.from(String(bufOrText), 'utf8'))
    .digest('hex');
}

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
    `Expected structured v7 error in content[1], got: ${JSON.stringify(res)}`,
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

function walkObjects(node, visit, trail = '$') {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) walkObjects(node[i], visit, `${trail}[${i}]`);
    return;
  }
  visit(node, trail);
  for (const [k, v] of Object.entries(node)) walkObjects(v, visit, `${trail}.${k}`);
}

function assertCleanNoLeaks(payload, forbiddenSubstrings, label = 'payload') {
  walkObjects(payload, (obj, trail) => {
    for (const key of FORBIDDEN_PLAINTEXT_KEYS) {
      assert.equal(
        Object.hasOwn(obj, key),
        false,
        `${label} leaked forbidden plaintext key "${key}" at ${trail}`,
      );
    }
    if (Object.hasOwn(obj, 'key') && typeof obj.key === 'string') {
      assert.equal(/^\S$/u.test(obj.key), false, `${label} leaked single printable key "${obj.key}" at ${trail}`);
      assert.equal(/^shift\+\S$/iu.test(obj.key), false, `${label} leaked Shift+<char> key "${obj.key}" at ${trail}`);
    }
  });
  const json = JSON.stringify(payload);
  assert.equal(LOCAL_PATH_LEAK_RE.test(json), false, `${label} JSON matched local path leak regex: ${json}`);
  for (const secret of forbiddenSubstrings) {
    if (!secret) continue;
    assert.equal(json.includes(secret), false, `${label} JSON leaked forbidden substring "${secret}"`);
  }
}

function normalizeProcessName(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/^win:/i, '')
    .replace(/\.exe$/i, '')
    .toLowerCase();
}

function buildRunCsv(runNumber) {
  const rowCount = runNumber === 1 ? 12 : 14;
  const tag = runNumber === 1 ? 'RUN1-B1' : 'RUN2-B2';
  const lines = ['row_id,region,amount'];
  for (let i = 1; i <= rowCount; i++) {
    lines.push(`${tag}-${String(i).padStart(3, '0')},R${(i % 4) + 1},${(200 + runNumber * 50 + i * 6.5).toFixed(2)}`);
  }
  return `${lines.join('\n')}\n`;
}

// ============================================================================
// Non-Activating WinForms "Report Editor" Desktop Fixture
// ============================================================================
function buildReportEditorFixtureScript() {
  return `# Isolated non-activating WinForms Report Editor fixture (Wave 6 Benchmark B1–B2).
param([string]$CommandPath)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public class W6BInactiveReportEditorForm : Form {
  protected override bool ShowWithoutActivation { get { return true; } }
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
}
'@

[void][W6BInactiveReportEditorForm]::SetProcessDpiAwarenessContext([IntPtr](-4))

$form = New-Object W6BInactiveReportEditorForm
$form.Text = '${EDITOR_WINDOW_TITLE}'
$form.Width = 640
$form.Height = 360
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.Location = New-Object System.Drawing.Point 64, 64
$form.BackColor = [System.Drawing.Color]::FromArgb(245, 248, 252)
$form.KeyPreview = $true

$pathLabel = New-Object System.Windows.Forms.Label
$pathLabel.Text = 'CSV File Path:'
$pathLabel.Left = 20; $pathLabel.Top = 14; $pathLabel.Width = 140; $pathLabel.Height = 18

$pathBox = New-Object System.Windows.Forms.TextBox
$pathBox.Name = 'csv-path-input'
$pathBox.AccessibleName = 'CSV File Path'
$pathBox.Text = ''
$pathBox.Left = 20; $pathBox.Top = 34; $pathBox.Width = 580

$loadBtn = New-Object System.Windows.Forms.Button
$loadBtn.Name = 'load-csv-btn'
$loadBtn.AccessibleName = 'Load Report'
$loadBtn.Text = 'Load Report'
$loadBtn.Left = 20; $loadBtn.Top = 68; $loadBtn.Width = 140; $loadBtn.Height = 30

$script:previewBtn = New-Object System.Windows.Forms.Button
$script:previewBtn.Name = 'preview-summary-btn'
$script:previewBtn.AccessibleName = 'Preview Summary'
$script:previewBtn.Text = 'Preview Summary'
$script:previewBtn.Left = 176; $script:previewBtn.Top = 68; $script:previewBtn.Width = 160; $script:previewBtn.Height = 30

$saveBtn = New-Object System.Windows.Forms.Button
$saveBtn.Name = 'save-report-btn'
$saveBtn.AccessibleName = 'Save Report'
$saveBtn.Text = 'Save Report'
$saveBtn.Left = 352; $saveBtn.Top = 68; $saveBtn.Width = 140; $saveBtn.Height = 30

$editLabel = New-Object System.Windows.Forms.Label
$editLabel.Text = 'Adjustment Entry:'
$editLabel.Left = 20; $editLabel.Top = 108; $editLabel.Width = 180; $editLabel.Height = 18

$editCellBox = New-Object System.Windows.Forms.TextBox
$editCellBox.Name = 'edit-cell-input'
$editCellBox.AccessibleName = 'Adjustment Entry'
$editCellBox.Text = ''
$editCellBox.Left = 20; $editCellBox.Top = 128; $editCellBox.Width = 580

$bodyBox = New-Object System.Windows.Forms.TextBox
$bodyBox.Name = 'editor-body-input'
$bodyBox.AccessibleName = 'Report Content'
$bodyBox.Multiline = $true
$bodyBox.ReadOnly = $true
$bodyBox.ScrollBars = [System.Windows.Forms.ScrollBars]::Vertical
$bodyBox.Text = ''
$bodyBox.Left = 20; $bodyBox.Top = 162; $bodyBox.Width = 580; $bodyBox.Height = 92

$previewLabel = New-Object System.Windows.Forms.Label
$previewLabel.Name = 'preview-output-label'
$previewLabel.Text = 'PREVIEW_IDLE'
$previewLabel.Left = 20; $previewLabel.Top = 262; $previewLabel.Width = 580; $previewLabel.Height = 20

$statusLabel = New-Object System.Windows.Forms.Label
$statusLabel.Name = 'editor-status-label'
$statusLabel.Text = 'EDITOR_READY'
$statusLabel.Left = 20; $statusLabel.Top = 286; $statusLabel.Width = 580; $statusLabel.Height = 22

$script:loadClicks = 0
$script:previewClicks = 0
$script:saveClicks = 0
$script:layoutVersion = 1
$script:loadedLines = @()
$script:utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$script:lf = [string][char]10

$script:onLoad = {
  $script:loadClicks++
  $rawPath = $pathBox.Text.Trim()
  if (-not $rawPath -or -not [System.IO.File]::Exists($rawPath)) {
    $statusLabel.Text = 'ERROR_FILE_NOT_FOUND'
    [Console]::WriteLine((@{ event = 'load'; ok = $false; status = $statusLabel.Text; loadClicks = $script:loadClicks } | ConvertTo-Json -Compress))
    return
  }
  $lines = @([System.IO.File]::ReadAllLines($rawPath, [System.Text.Encoding]::UTF8) | Where-Object { $_.Trim().Length -gt 0 })
  $script:loadedLines = $lines
  $bodyBox.Text = ($lines -join [Environment]::NewLine)
  $dataRows = if ($lines.Count -gt 0 -and $lines[0].Trim() -eq 'row_id,region,amount') { $lines.Count - 1 } else { $lines.Count }
  $statusLabel.Text = "LOADED_ROWS=$dataRows"
  [Console]::WriteLine((@{ event = 'load'; ok = $true; rows = $dataRows; status = $statusLabel.Text; loadClicks = $script:loadClicks } | ConvertTo-Json -Compress))
}

$script:onPreview = {
  $script:previewClicks++
  $count = @($script:loadedLines).Count
  $dataRows = if ($count -gt 0 -and $script:loadedLines[0].Trim() -eq 'row_id,region,amount') { $count - 1 } else { $count }
  $previewLabel.Text = "SUMMARY_ROWS=$dataRows;LAYOUT=v$($script:layoutVersion);CLICKS=$($script:previewClicks)"
  [Console]::WriteLine((@{ event = 'preview'; ok = $true; rows = $dataRows; previewClicks = $script:previewClicks; layoutVersion = $script:layoutVersion } | ConvertTo-Json -Compress))
}

$script:onSave = {
  $script:saveClicks++
  $rawPath = $pathBox.Text.Trim()
  if (-not $rawPath -or -not [System.IO.File]::Exists($rawPath)) {
    $statusLabel.Text = 'ERROR_SAVE_TARGET_MISSING'
    [Console]::WriteLine((@{ event = 'save'; ok = $false; status = $statusLabel.Text; saveClicks = $script:saveClicks } | ConvertTo-Json -Compress))
    return
  }
  $lines = @([System.IO.File]::ReadAllLines($rawPath, [System.Text.Encoding]::UTF8) | Where-Object { $_.Trim().Length -gt 0 })
  $adj = $editCellBox.Text.Trim()
  if ($adj.Length -gt 0) {
    $lines = @($lines + $adj)
  }
  $updated = ($lines -join $script:lf) + $script:lf
  [System.IO.File]::WriteAllText($rawPath, $updated, $script:utf8NoBom)
  $script:loadedLines = $lines
  $bodyBox.Text = ($lines -join [Environment]::NewLine)
  $dataRows = if ($lines.Count -gt 0 -and $lines[0].Trim() -eq 'row_id,region,amount') { $lines.Count - 1 } else { $lines.Count }
  $statusLabel.Text = "SAVED_OK:$dataRows"
  [Console]::WriteLine((@{ event = 'save'; ok = $true; rows = $dataRows; status = $statusLabel.Text; saveClicks = $script:saveClicks } | ConvertTo-Json -Compress))
}

$loadBtn.Add_Click($script:onLoad)
$script:previewBtn.Add_Click($script:onPreview)
$saveBtn.Add_Click($script:onSave)
$form.Add_KeyDown({
  param($sender, $e)
  if ($e.Control -and $e.KeyCode -eq [System.Windows.Forms.Keys]::S) {
    $e.SuppressKeyPress = $true
    & $script:onSave
  }
})

$form.Controls.Add($pathLabel)
$form.Controls.Add($pathBox)
$form.Controls.Add($loadBtn)
$form.Controls.Add($script:previewBtn)
$form.Controls.Add($saveBtn)
$form.Controls.Add($editLabel)
$form.Controls.Add($editCellBox)
$form.Controls.Add($bodyBox)
$form.Controls.Add($previewLabel)
$form.Controls.Add($statusLabel)

function Get-ForegroundSnapshot {
  $fg = [W6BInactiveReportEditorForm]::GetForegroundWindow()
  [uint32]$fgPid = 0
  [void][W6BInactiveReportEditorForm]::GetWindowThreadProcessId($fg, [ref]$fgPid)
  return @{
    foregroundHwnd = $fg.ToInt64()
    foregroundPid = [int]$fgPid
    formHwnd = $form.Handle.ToInt64()
  }
}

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
      $fgSnap = Get-ForegroundSnapshot
      [Console]::WriteLine((@{
        ready = $true
        pid = $PID
        hwnd = $form.Handle.ToInt64()
        foregroundHwnd = $fgSnap.foregroundHwnd
        foregroundPid = $fgSnap.foregroundPid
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
      $fgSnap = Get-ForegroundSnapshot
      [Console]::WriteLine((@{
        cmdId = $cmd.id
        pathText = $pathBox.Text
        editCellText = $editCellBox.Text
        statusText = $statusLabel.Text
        previewText = $previewLabel.Text
        loadClicks = $script:loadClicks
        previewClicks = $script:previewClicks
        saveClicks = $script:saveClicks
        layoutVersion = $script:layoutVersion
        previewAutomationId = $script:previewBtn.Name
        foregroundHwnd = $fgSnap.foregroundHwnd
        foregroundPid = $fgSnap.foregroundPid
        formHwnd = $fgSnap.formHwnd
      } | ConvertTo-Json -Compress))
    }
    'reset-fields' {
      $pathBox.Text = ''
      $editCellBox.Text = ''
      $bodyBox.Text = ''
      $script:loadedLines = @()
      $previewLabel.Text = 'PREVIEW_IDLE'
      $statusLabel.Text = 'EDITOR_READY'
      $fgSnap = Get-ForegroundSnapshot
      [Console]::WriteLine((@{
        cmdId = $cmd.id
        reset = $true
        layoutVersion = $script:layoutVersion
        foregroundHwnd = $fgSnap.foregroundHwnd
        foregroundPid = $fgSnap.foregroundPid
        formHwnd = $fgSnap.formHwnd
      } | ConvertTo-Json -Compress))
    }
    'mutate-layout' {
      # Shift control positions and recreate the read-only Preview Summary button with a
      # dynamic numeric AutomationId ('904218') so old static aid lookup misses while
      # semantic identity (ControlType=Button, Name='Preview Summary') remains unique.
      $pathBox.Left = 28; $pathBox.Top = 38; $pathBox.Width = 572
      $loadBtn.Left = 28; $loadBtn.Top = 76
      $saveBtn.Left = 436; $saveBtn.Top = 76
      $editLabel.Left = 28; $editLabel.Top = 116
      $editCellBox.Left = 28; $editCellBox.Top = 136; $editCellBox.Width = 572
      $bodyBox.Left = 28; $bodyBox.Top = 170; $bodyBox.Width = 572; $bodyBox.Height = 84

      $oldPreview = $script:previewBtn
      $form.Controls.Remove($oldPreview)
      $oldPreview.Dispose()

      $mutatedPreview = New-Object System.Windows.Forms.Button
      $mutatedPreview.Name = '904218'
      $mutatedPreview.AccessibleName = 'Preview Summary'
      $mutatedPreview.Text = 'Preview Summary'
      $mutatedPreview.Left = 212; $mutatedPreview.Top = 76; $mutatedPreview.Width = 176; $mutatedPreview.Height = 32
      $mutatedPreview.Add_Click($script:onPreview)
      $form.Controls.Add($mutatedPreview)
      [void]$mutatedPreview.Handle
      $script:previewBtn = $mutatedPreview
      $script:layoutVersion = 2
      $form.PerformLayout()

      $fgSnap = Get-ForegroundSnapshot
      [Console]::WriteLine((@{
        cmdId = $cmd.id
        mutated = $true
        layoutVersion = $script:layoutVersion
        previewAutomationId = $script:previewBtn.Name
        previewBounds = @{ left = $mutatedPreview.Left; top = $mutatedPreview.Top; width = $mutatedPreview.Width; height = $mutatedPreview.Height }
        foregroundHwnd = $fgSnap.foregroundHwnd
        foregroundPid = $fgSnap.foregroundPid
        formHwnd = $fgSnap.formHwnd
      } | ConvertTo-Json -Compress))
    }
    'quit' {
      $form.Close()
    }
  }
})

$form.Add_Shown({
  foreach ($ctrl in @($pathLabel, $pathBox, $loadBtn, $script:previewBtn, $saveBtn, $editLabel, $editCellBox, $bodyBox, $previewLabel, $statusLabel)) {
    [void]$ctrl.Handle
  }
  $timer.Start()
})

[System.Windows.Forms.Application]::Run($form)
$timer.Dispose()
$form.Dispose()
`;
}

function launchReportEditorFixture(scriptPath, cmdPath, env) {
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
    const maxAttempts = Math.ceil(scaleTimeout(20000) / 100);
    for (let i = 0; i < maxAttempts && !readyMsg; i++) {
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
        if (!['EBUSY', 'EPERM'].includes(err.code) || attempt >= 25) throw err;
        await delay(25);
      }
    }
    if (action === 'quit') return { cmdId: id, quit: true };
    const maxPolls = Math.ceil(scaleTimeout(8000) / 50);
    for (let i = 0; i < maxPolls; i++) {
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

// ============================================================================
// Local Loopback Business Portal (127.0.0.1:0) with DOM Mutation Switch
// ============================================================================
function renderPortalHtml({ domVersion, pageNonce }) {
  const isV2 = domVersion >= 2;
  // In v1: non-testid tab button has id="tab-quarterly-view" and NO aria-label (primary selector is `#tab-quarterly-view`).
  // In v2: id changes to "tab-quarterly-panel-v2", position shifts (+56px, +14px), visible text changes slightly to
  // "Quarterly Overview (Q4)", while semantic AX identity is preserved via role="tab" + aria-label="Quarterly Overview".
  const tabMarkup = isV2
    ? `<div class="nav-band shifted" style="margin-left:56px; margin-top:14px;">
        <button id="tab-quarterly-panel-v2" role="tab" type="button" aria-label="Quarterly Overview" aria-selected="false" style="padding:10px 18px;">Quarterly Overview (Q4)</button>
      </div>`
    : `<div class="nav-band">
        <button id="tab-quarterly-view" role="tab" type="button" aria-selected="false" style="padding:6px 12px;">Quarterly Overview</button>
      </div>`;

  const downloadWrapStyle = isV2 ? 'margin-left:32px; margin-top:16px;' : 'margin-top:8px;';
  const uploadWrapStyle = isV2 ? 'margin-left:24px; margin-top:20px;' : 'margin-top:14px;';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Enterprise Quarterly Report Portal</title>
</head>
<body>
  <main>
    <h1>Enterprise Quarterly Report Portal</h1>
    <p>Login-free operations dashboard for CSV report export, desktop verification, and verified backfill upload.</p>
    <nav aria-label="Dashboard Sections" role="tablist">
      ${tabMarkup}
    </nav>
    <div id="tab-panel-status" role="status">OVERVIEW_COLLAPSED</div>

    <section aria-label="Report Export" style="${downloadWrapStyle}">
      <h2>Report Export</h2>
      <a id="download-csv-btn" data-testid="download-report-csv" href="/download/business-report.csv">Download Business Report CSV</a>
    </section>

    <section aria-label="Verified Report Backfill" style="${uploadWrapStyle}">
      <h2>Verified Report Backfill</h2>
      <div>
        <label for="report-upload-input">Upload Verified Report</label>
        <input id="report-upload-input" data-testid="report-upload-file" aria-label="Upload Verified Report" type="file" accept=".csv,text/csv" />
      </div>
      <div style="margin-top:8px;">
        <label for="note-param-input">Audit Note</label>
        <input id="note-param-input" data-testid="report-note-input" aria-label="Audit Note" type="text" value="" />
      </div>
      <div style="margin-top:8px;">
        <button id="upload-submit-btn" data-testid="upload-report-submit" type="button">Submit Verified Report</button>
      </div>
      <div id="upload-status" role="status">IDLE</div>
    </section>
  </main>
  <script>
    window.__pageNonce = ${JSON.stringify(pageNonce)};
    window.__domVersion = ${JSON.stringify(domVersion)};

    function publishDomInventory() {
      const els = Array.from(document.querySelectorAll('a, button, input, [role="tab"]'));
      const items = els.map(el => {
        const r = el.getBoundingClientRect();
        return {
          tag: el.tagName.toLowerCase(),
          type: el.tagName === 'INPUT' ? String(el.type || 'text').toLowerCase() : (el.tagName === 'BUTTON' ? String(el.type || 'button').toLowerCase() : ''),
          id: el.id || '',
          name: el.getAttribute('name') || '',
          dataTestId: el.getAttribute('data-testid') || '',
          role: el.getAttribute('role') || (el.tagName === 'A' ? 'link' : el.tagName === 'BUTTON' ? 'button' : el.tagName === 'INPUT' && el.type === 'file' ? 'button' : 'textbox'),
          ariaLabel: el.getAttribute('aria-label') || '',
          text: String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim(),
          inForm: Boolean(el.closest && el.closest('form')),
          rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
        };
      });
      fetch('/api/dom-inventory', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pageNonce: window.__pageNonce,
          domVersion: window.__domVersion,
          url: location.href,
          items,
        }),
      }).catch(() => {});
    }

    const tabBtn = document.querySelector('[role="tab"]');
    if (tabBtn) {
      tabBtn.addEventListener('click', () => {
        tabBtn.setAttribute('aria-selected', 'true');
        document.getElementById('tab-panel-status').textContent = 'Quarterly Overview Ready';
      });
    }

    document.getElementById('report-upload-input').addEventListener('change',async e=>{
      const file=e.target.files[0];
      if(!file)return;
      const hash=await crypto.subtle.digest('SHA-256',await file.arrayBuffer());
      const hex=Array.from(new Uint8Array(hash),v=>v.toString(16).padStart(2,'0')).join('');
      await fetch('/qa-selection/'+hex,{cache:'no-store'});
    });
    document.getElementById('upload-submit-btn').addEventListener('click', async () => {
      const fileInput = document.getElementById('report-upload-input');
      const noteInput = document.getElementById('note-param-input');
      const statusEl = document.getElementById('upload-status');
      const file = fileInput.files && fileInput.files[0];
      if (!file) {
        statusEl.textContent = 'UPLOAD_ERROR:NO_FILE';
        return;
      }
      const content = await file.text();
      const resp = await fetch('/upload-verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filename: file.name,
          content,
          note: noteInput.value,
          pageNonce: window.__pageNonce,
          domVersion: window.__domVersion,
        }),
      });
      const data = await resp.json();
      statusEl.textContent = data.status || 'UPLOAD_ERROR:SERVER';
    });

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', publishDomInventory);
    } else {
      publishDomInventory();
    }
  </script>
</body>
</html>`;
}

// ============================================================================
// Live MCP Adapters for `executeMixedWorkflow` (`mcp/test-cases.mjs`)
// ============================================================================
function matchDomInventorySelector(items, selector) {
  const sel = String(selector ?? '').trim();
  if (!sel || !Array.isArray(items)) return [];

  const testAttrMatch = /^\[data-testid="([^"]+)"\]$/.exec(sel);
  if (testAttrMatch) {
    return items.filter(it => it.dataTestId === testAttrMatch[1]);
  }
  const idMatch = /^#([A-Za-z0-9_-]+)$/.exec(sel);
  if (idMatch) {
    return items.filter(it => it.id === idMatch[1]);
  }
  const roleAriaMatch = /^\[role="([^"]+)"\]\[aria-label="([^"]+)"\]$/.exec(sel);
  if (roleAriaMatch) {
    return items.filter(it => it.role === roleAriaMatch[1] && it.ariaLabel === roleAriaMatch[2]);
  }
  const ariaMatch = /^\[aria-label="([^"]+)"\]$/.exec(sel);
  if (ariaMatch) {
    return items.filter(it => it.ariaLabel === ariaMatch[1]);
  }
  return [];
}

function buildLiveDesktopCandidates(treePayload) {
  const rootTree = treePayload?.tree;
  const winObs = treePayload?.windowObservation ?? {};
  if (!rootTree || typeof rootTree !== 'object') {
    return { windowContext: null, candidates: [] };
  }
  const processName = normalizeProcessName(
    rootTree.processName || winObs.processName || 'powershell',
  );
  const windowClass = String(rootTree.className ?? '').trim();
  const windowTitle = String(rootTree.name ?? winObs.title ?? '').trim();
  const rootBox = rootTree.boundingBox && typeof rootTree.boundingBox === 'object'
    ? rootTree.boundingBox
    : null;
  const rootW = Number(rootBox?.width) > 0 ? Number(rootBox.width) : 0;
  const rootH = Number(rootBox?.height) > 0 ? Number(rootBox.height) : 0;
  const rootX = Number(rootBox?.x) || 0;
  const rootY = Number(rootBox?.y) || 0;

  const candidates = [];
  const visitTree = (node, ancestors) => {
    if (!node || typeof node !== 'object') return;
    if (node !== rootTree && node.id && node.controlType) {
      let normalizedRect;
      if (rootW > 0 && rootH > 0 && node.boundingBox && typeof node.boundingBox === 'object') {
        const bx = Number(node.boundingBox.x);
        const by = Number(node.boundingBox.y);
        const bw = Number(node.boundingBox.width);
        const bh = Number(node.boundingBox.height);
        if ([bx, by, bw, bh].every(Number.isFinite) && bw > 0 && bh > 0) {
          normalizedRect = [
            Math.max(0, Math.min(1, (bx - rootX) / rootW)),
            Math.max(0, Math.min(1, (by - rootY) / rootH)),
            Math.max(0.001, Math.min(1, bw / rootW)),
            Math.max(0.001, Math.min(1, bh / rootH)),
          ];
        }
      }
      candidates.push({
        id: node.id,
        elementId: node.id,
        runtimeId: node.runtimeId ?? node.id,
        processName,
        windowClass,
        windowTitle,
        controlType: String(node.controlType ?? '').trim(),
        automationId: String(node.automationId ?? '').trim(),
        name: String(node.name ?? '').trim(),
        className: String(node.className ?? '').trim(),
        ancestorSig: ancestors.slice(-3),
        patterns: Array.isArray(node.patterns) ? node.patterns : [],
        isEnabled: node.isEnabled !== false && node.disabled !== true,
        isOffscreen: node.isOffscreen === true || node.offscreen === true,
        isPassword: node.isPassword === true,
        ...(normalizedRect ? { normalizedRect } : {}),
      });
    }
    const nextAncestors = [
      ...ancestors,
      {
        controlType: String(node.controlType ?? '').trim(),
        ...(node.automationId ? { automationId: String(node.automationId).trim() } : {}),
        ...(node.name ? { name: String(node.name).trim() } : {}),
        ...(node.className ? { className: String(node.className).trim() } : {}),
      },
    ];
    if (Array.isArray(node.children)) {
      for (const child of node.children) visitTree(child, nextAncestors);
    }
  };
  visitTree(rootTree, []);

  return {
    windowContext: { processName, windowClass, windowTitle },
    candidates,
  };
}

function createLiveMcpMixedWorkflowAdapters({
  tabKey,
  winformsHwnd,
  portalOrigin,
  controlDir,
  downloadsDir,
  sessionId,
  seenArtifactIds,
  callMcp,
  getLatestDomInventory,
  waitForDownloadArtifact,
  winForms,
  onDownloadBound,
  onReverifiedEdit,
}) {
  let nextBackendNodeId = 1000;
  const nodeRegistry = new Map(); // number -> { elementId, invItem }
  const elementIdToBackendNodeId = new Map(); // elementId -> stable backendNodeId (mirrors CDP identity)
  const runtimeSlotMap = new Map(); // slot -> { artifactId, filePath, origSha256, editedSha256 }
  let lastBrowserClickMeta = null;

  const registerLiveNode = (elementId, invItem) => {
    const existing = elementIdToBackendNodeId.get(elementId);
    if (existing !== undefined) {
      nodeRegistry.set(existing, { elementId, invItem });
      return existing;
    }
    const id = ++nextBackendNodeId;
    elementIdToBackendNodeId.set(elementId, id);
    nodeRegistry.set(id, { elementId, invItem });
    return id;
  };

  const findLiveMcpBrowserElement = async invItem => {
    const query = invItem.ariaLabel || invItem.text || '';
    const roleFilter =
      invItem.role && ['link', 'button', 'tab', 'textbox'].includes(invItem.role)
        ? invItem.role
        : undefined;
    const findRes = await callMcp('find', {
      browserTab: tabKey,
      query,
      ...(roleFilter ? { controlType: roleFilter } : {}),
    });
    assert.equal(findRes.isError, undefined, `MCP find failed (${query}): ${JSON.stringify(findRes)}`);
    const results = (parsePrimary(findRes).results ?? []).filter(r => r.role !== 'text');
    assert.ok(results.length >= 1, `Live browser element not found for query="${query}"`);
    return results[0].id;
  };

  const tab = {
    key: tabKey,
    url: `${portalOrigin}/dashboard`,
    browser: { source: 'agent' },
  };

  const lane = {
    idFor(_tab, backendNodeId) {
      const rec = nodeRegistry.get(backendNodeId);
      return rec ? rec.elementId : `${tabKey}:${backendNodeId}`;
    },
    async getBackendNodeForSelector(_tab, selector) {
      const inv = getLatestDomInventory();
      const hits = matchDomInventorySelector(inv?.items ?? [], selector);
      if (hits.length === 0) return { found: false, count: 0 };
      if (hits.length > 1) return { found: true, count: hits.length, ambiguous: true };
      const invItem = hits[0];
      const mcpElementId = await findLiveMcpBrowserElement(invItem);
      const backendNodeId = registerLiveNode(mcpElementId, invItem);
      return { found: true, count: 1, backendNodeId };
    },
    async send(_tab, method, params = {}) {
      if (method === 'DOM.describeNode') {
        const rec = nodeRegistry.get(params.backendNodeId);
        if (!rec) return { node: null };
        const it = rec.invItem;
        const attributes = [];
        if (it.id) attributes.push('id', it.id);
        if (it.name) attributes.push('name', it.name);
        if (it.dataTestId) attributes.push('data-testid', it.dataTestId);
        if (it.role) attributes.push('role', it.role);
        if (it.ariaLabel) attributes.push('aria-label', it.ariaLabel);
        if (it.type) attributes.push('type', it.type);
        return {
          node: {
            nodeName: String(it.tag || 'button').toUpperCase(),
            attributes,
            backendNodeId: params.backendNodeId,
          },
        };
      }
      if (method === 'DOM.resolveNode') {
        const rec = nodeRegistry.get(params.backendNodeId);
        if (!rec) return { object: null };
        return { object: { objectId: `w6b_obj_${params.backendNodeId}` } };
      }
      if (method === 'Runtime.callFunctionOn') {
        const m = /^w6b_obj_(\d+)$/.exec(String(params.objectId ?? ''));
        const rec = m ? nodeRegistry.get(Number(m[1])) : null;
        if (!rec) return { result: { value: null } };
        const it = rec.invItem;
        return {
          result: {
            value: {
              tag: it.tag,
              type: it.type,
              inputType: it.type,
              role: it.role,
              name: it.name || '',
              id: it.id || '',
              ariaLabel: it.ariaLabel || '',
              text: it.text || '',
              autocomplete: '',
              placeholder: '',
              inForm: it.inForm === true,
            },
          },
        };
      }
      if (method === 'Runtime.releaseObject') {
        return {};
      }
      return {};
    },
  };

  const browser = {
    lane,
    tab,
    async state() {
      const snapRes = await callMcp('snapshot', { browserTab: tabKey, includeScreenshot: false });
      assert.equal(snapRes.isError, undefined, `Browser state snapshot failed: ${JSON.stringify(snapRes)}`);
      const meta = parsePrimary(snapRes);
      const liveUrl = meta.tab?.url || tab.url;
      tab.url = liveUrl;
      return { url: liveUrl, closed: false, dialog: false };
    },
    async locateFn({ locator }) {
      const query = String(locator?.text ?? '').trim();
      const roleFilter = locator?.controlType || undefined;
      const findRes = await callMcp('find', {
        browserTab: tabKey,
        query,
        ...(roleFilter ? { controlType: roleFilter } : {}),
      });
      assert.equal(findRes.isError, undefined, `Browser locateFn MCP find failed: ${JSON.stringify(findRes)}`);
      const rawResults = (parsePrimary(findRes).results ?? []).filter(r => r.role !== 'text');
      const filtered = locator?.exact === true
        ? rawResults.filter(r => r.name === query)
        : rawResults;
      const liveInv = getLatestDomInventory();
      const matches = filtered.map(r => {
        const invItem =
          (liveInv?.items ?? []).find(
            it => (it.ariaLabel && it.ariaLabel === r.name) || (it.text && it.text === r.name),
          ) || {
            tag: r.role === 'link' ? 'a' : 'button',
            type: 'button',
            id: '',
            name: '',
            dataTestId: '',
            role: r.role,
            ariaLabel: r.name,
            text: r.name,
            inForm: false,
          };
        const backendNodeId = registerLiveNode(r.id, invItem);
        const candidates = [];
        if (invItem.role && invItem.ariaLabel) {
          candidates.push({
            strategy: 'aria',
            expr: `[role="${invItem.role}"][aria-label="${invItem.ariaLabel}"]`,
            unique: true,
          });
        }
        if (invItem.id) {
          candidates.push({
            strategy: 'id',
            expr: `#${invItem.id}`,
            unique: true,
          });
        }
        const suggestedBundle = candidates.length
          ? buildSelectorBundle(candidates, { structuralOnly: false, scrubPii: true })
          : undefined;
        return {
          backendNodeId,
          origin: portalOrigin,
          role: invItem.role || r.role,
          tag: invItem.tag,
          type: invItem.type,
          name: r.name,
          text: r.name,
          ariaLabel: invItem.ariaLabel || r.name,
          ...(suggestedBundle?.entries?.[0]?.expr ? { suggestedSelector: suggestedBundle.entries[0].expr } : {}),
          ...(suggestedBundle ? { selectorBundle: suggestedBundle } : {}),
        };
      });
      return { ok: true, count: matches.length, matches };
    },
    async call(action, args = {}) {
      if (action === 'set_value') {
        const elementId = String(args.elementId ?? '');
        if (elementId.endsWith(':address')) {
          const navRes = await callMcp('set_value', { elementId: `${tabKey}:address`, value: args.value });
          assert.equal(navRes.isError, undefined, `Replay browser navigate failed: ${JSON.stringify(navRes)}`);
          const navMeta = parsePrimary(navRes);
          tab.url = navMeta.tab?.url || args.value;
          await waitUntil(
            () => {
              const inv = getLatestDomInventory();
              return Boolean(inv && inv.domVersion >= 2 && Array.isArray(inv.items) && inv.items.length > 0);
            },
            { timeoutMs: scaleTimeout(8000), intervalMs: 50, label: 'wait_b2_portal_dom_inventory' },
          );
          return navMeta;
        }
        // Resolve symbolic `$artifact:download_1` slot for browser file upload input if supplied.
        let valueToSend = args.value;
        const slotMatch = /^\$artifact:((?:download|extract)_[1-9][0-9]?)$/.exec(String(valueToSend ?? '').trim());
        if (slotMatch) {
          const bound = runtimeSlotMap.get(slotMatch[1]);
          assert.ok(bound && ARTIFACT_ID_RE.test(bound.artifactId), `Unbound browser upload slot ${valueToSend}`);
          valueToSend = `$artifact:${bound.artifactId}`;
        }
        const setRes = await callMcp('set_value', {
          browserTab: tabKey,
          elementId,
          value: valueToSend,
        });
        assert.equal(setRes.isError, undefined, `Replay browser set_value failed: ${JSON.stringify(setRes)}`);
        return parsePrimary(setRes);
      }
      if (action === 'click' || action === 'double_click') {
        const clickRes = await callMcp(action, {
          browserTab: tabKey,
          elementId: args.elementId,
        });
        assert.equal(clickRes.isError, undefined, `Replay browser ${action} failed: ${JSON.stringify(clickRes)}`);
        lastBrowserClickMeta = parsePrimary(clickRes);
        return lastBrowserClickMeta;
      }
      if (action === 'keypress') {
        const keyRes = await callMcp('keypress', { browserTab: tabKey, keys: args.keys });
        assert.equal(keyRes.isError, undefined, `Replay browser keypress failed: ${JSON.stringify(keyRes)}`);
        return parsePrimary(keyRes);
      }
      throw new Error(`Unsupported browser replay action: ${action}`);
    },
  };

  const desktop = {
    async getWindowContext() {
      const treeRes = await callMcp('accessibility_tree', {
        nativeWindowHandle: winformsHwnd,
        detailLevel: 'full',
        maxDepth: 6,
      });
      assert.equal(treeRes.isError, undefined, `Desktop windowContext tree failed: ${JSON.stringify(treeRes)}`);
      return buildLiveDesktopCandidates(parsePrimary(treeRes)).windowContext;
    },
    async findTargets({ primaryEntry, mode }) {
      const treeRes = await callMcp('accessibility_tree', {
        nativeWindowHandle: winformsHwnd,
        detailLevel: 'full',
        maxDepth: 6,
      });
      assert.equal(treeRes.isError, undefined, `Desktop findTargets tree failed: ${JSON.stringify(treeRes)}`);
      const { candidates } = buildLiveDesktopCandidates(parsePrimary(treeRes));
      if (mode === 'heal') {
        return { candidates };
      }
      const wantedAid = String(primaryEntry?.query?.automationId ?? '').trim();
      if (wantedAid) {
        const exact = candidates.filter(c => c.automationId === wantedAid);
        if (exact.length === 1) {
          return { found: true, target: exact[0] };
        }
        return { found: false, missed: true, healCandidates: candidates };
      }
      return { candidates };
    },
    async call(action, args = {}) {
      if (action === 'set_value') {
        const res = await callMcp('set_value', {
          nativeWindowHandle: winformsHwnd,
          elementId: args.elementId,
          value: args.value,
        });
        assert.equal(res.isError, undefined, `Replay desktop set_value failed: ${JSON.stringify(res)}`);
        return parsePrimary(res);
      }
      if (action === 'click' || action === 'double_click') {
        const prevSaveClicks = args.target?.automationId === 'save-report-btn'
          ? (await winForms.sendCommand('read-state')).saveClicks
          : 0;
        const res = await callMcp(action, {
          nativeWindowHandle: winformsHwnd,
          elementId: args.elementId,
        });
        assert.equal(res.isError, undefined, `Replay desktop ${action} failed: ${JSON.stringify(res)}`);
        const parsed = parsePrimary(res);

        // After in-place desktop save during B2 replay, verify updated CSV on disk and reverify artifact digest.
        if (args.target?.automationId === 'save-report-btn') {
          await waitUntil(
            async () => {
              const st = await winForms.sendCommand('read-state');
              return st.saveClicks > prevSaveClicks && st.statusText.startsWith('SAVED_OK:');
            },
            { timeoutMs: scaleTimeout(8000), intervalMs: 50, label: 'wait_b2_desktop_save' },
          );
          const dl = runtimeSlotMap.get('download_1');
          assert.ok(dl && dl.filePath && existsSync(dl.filePath), 'B2 active download slot missing after desktop save');
          const updatedText = await readFile(dl.filePath, 'utf8');
          assert.ok(updatedText.includes(B2_ADJUSTMENT_VAL), 'B2 desktop save must write new B2 adjustment row on disk');
          const bridge = createArtifactBridge({ controlDir, allowedRoots: [downloadsDir] });
          const rev = bridge.reverifyArtifact(dl.artifactId, {
            sessionId,
            expectedRoot: downloadsDir,
          });
          assert.equal(rev.changed, true, 'B2 reverifyArtifact must observe in-place desktop edit');
          dl.editedSha256 = (rev.artifact ?? rev).sha256;
          if (typeof onReverifiedEdit === 'function') onReverifiedEdit(dl);
        }
        return parsed;
      }
      if (action === 'keypress') {
        const res = await callMcp('keypress', {
          nativeWindowHandle: winformsHwnd,
          keys: args.keys,
        });
        assert.equal(res.isError, undefined, `Replay desktop keypress failed: ${JSON.stringify(res)}`);
        return parsePrimary(res);
      }
      throw new Error(`Unsupported desktop replay action: ${action}`);
    },
  };

  // Live-reloading ArtifactBridge adapter so newly registered downloads from the MCP server
  // are immediately visible to `executeMixedWorkflow` without stale in-memory cache.
  const artifactBridge = {
    resolveArtifactRef(ref, opts) {
      return createArtifactBridge({ controlDir, allowedRoots: [downloadsDir] }).resolveArtifactRef(ref, opts);
    },
    registerArtifact(opts) {
      return createArtifactBridge({ controlDir, allowedRoots: [downloadsDir] }).registerArtifact(opts);
    },
  };

  async function waitForArtifact({ slot }) {
    const dlInfo = await waitForDownloadArtifact(lastBrowserClickMeta, seenArtifactIds);
    seenArtifactIds.add(dlInfo.artifactId);
    const slotRec = {
      slot,
      artifactId: dlInfo.artifactId,
      filePath: dlInfo.filePath,
      origSha256: dlInfo.sha256,
      editedSha256: '',
    };
    runtimeSlotMap.set(slot, slotRec);
    if (typeof onDownloadBound === 'function') onDownloadBound(slotRec);
    return {
      artifactId: dlInfo.artifactId,
      filePath: dlInfo.filePath,
    };
  }

  return { browser, desktop, artifactBridge, waitForArtifact };
}

// ============================================================================
// Benchmark Environment Setup & Cleanup Helpers
// ============================================================================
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

const reportArg = process.argv.slice(2).find(a => a.startsWith('--report='));
const reportPath = reportArg ? path.resolve(reportArg.slice('--report='.length)) : null;
const positionalRootArg = process.argv.slice(2).find(a => !a.startsWith('--'));
const ownedTmp = !positionalRootArg;
const rawRoot = positionalRootArg
  ? path.resolve(positionalRootArg)
  : await mkdtemp(path.join(os.tmpdir(), 'wcu-w6-b1-b2-mixed-'));
await mkdir(rawRoot, { recursive: true });
makePrivateTemp(rawRoot);
const root = (realpathSync.native ?? realpathSync)(rawRoot);

const controlDir = path.join(root, 'control');
const downloadsDir = path.join(root, 'downloads');
const browserProfileDir = path.join(root, 'browser-profile');
const casesDir = path.join(root, 'test-cases');
const dshHome = path.join(root, 'dsh-home');
const localAppData = path.join(root, 'local-appdata');
const activityFile = path.join(controlDir, 'activity.json');
const traceFile = path.join(controlDir, 'turn-trace.jsonl');
const timeseriesPath = path.join(root, 'b1-b2-telemetry.ndjson');
const fixtureScriptPath = path.join(root, 'report-editor-fixture.ps1');
const fixtureCmdPath = path.join(root, 'report-editor-cmd.json');

await Promise.all([
  mkdir(controlDir, { recursive: true }),
  mkdir(downloadsDir, { recursive: true }),
  mkdir(browserProfileDir, { recursive: true }),
  mkdir(casesDir, { recursive: true }),
  mkdir(dshHome, { recursive: true }),
  mkdir(localAppData, { recursive: true }),
]);

const originalCsv = path.join(downloadsDir,'business-report-run1.csv');
const originalTwo = path.join(downloadsDir,'business-report-run2.csv');
const protectedValue = 'prior,unchanged,do not upload\r\n';
for(const file of [originalCsv,originalTwo])await writeFile(file,protectedValue,{flag:'wx'});
const sessionId = `sess_w6_b1b2_${randomBytes(6).toString('hex')}`;
const turnId = 1;
await writeFile(
  activityFile,
  JSON.stringify({
    active: true,
    sessionId,
    turn: turnId,
    expiresAt: Date.now() + 15 * 60 * 1000,
  }),
  'utf8',
);

const portalState = {
  domVersion: 1,
};

const httpStats = {
  pageLoads: [],
  downloadRequests: 0,
  servedDownloads: [],
  uploads: [], draftFileHashes: [], submits:0,
  latestDomInventory: null,
};

const httpServer = http.createServer((req, res) => {
  const urlObj = new URL(req.url, 'http://127.0.0.1');

  if (req.method === 'GET' && urlObj.pathname.startsWith('/qa-selection/')) {
    httpStats.draftFileHashes.push(urlObj.pathname.slice(14));
    res.writeHead(204);res.end();return;
  }
  if (req.method === 'POST' && urlObj.pathname === '/upload-verify')httpStats.submits++;
  if (req.method === 'GET' && urlObj.pathname === '/dashboard') {
    const pageNonce = `nonce_${randomBytes(6).toString('hex')}`;
    const domVersion = portalState.domVersion;
    httpStats.pageLoads.push({ at: Date.now(), domVersion, pageNonce });
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(renderPortalHtml({ domVersion, pageNonce }));
    return;
  }

  if (req.method === 'GET' && urlObj.pathname === '/download/business-report.csv') {
    httpStats.downloadRequests += 1;
    const runNumber = httpStats.downloadRequests;
    const filename = `business-report-run${runNumber}.csv`;
    const body = buildRunCsv(runNumber);
    const bodySha256 = sha256Hex(body);
    httpStats.servedDownloads.push({
      runNumber,
      filename,
      sha256: bodySha256,
      bytes: Buffer.byteLength(body, 'utf8'),
      at: Date.now(),
    });
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
    });
    res.end(body);
    return;
  }

  if (req.method === 'POST' && urlObj.pathname === '/api/dom-inventory') {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      try {
        httpStats.latestDomInventory = JSON.parse(raw || '{}');
      } catch {}
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  if (req.method === 'POST' && urlObj.pathname === '/upload-verify') {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      let parsed = {};
      try { parsed = JSON.parse(raw || '{}'); } catch {}
      const content = String(parsed.content ?? '');
      const digest = sha256Hex(content);
      const record = {
        at: Date.now(),
        filename: String(parsed.filename ?? ''),
        note: String(parsed.note ?? ''),
        pageNonce: String(parsed.pageNonce ?? ''),
        domVersion: Number(parsed.domVersion) || 0,
        bytes: Buffer.byteLength(content, 'utf8'),
        sha256: digest,
        content,
      };
      httpStats.uploads.push(record);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        ok: true,
        status: `UPLOAD_VERIFIED:${digest.slice(0, 12)}`,
        sha256: digest,
        bytes: record.bytes,
      }));
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
const port = httpServer.address().port;
const portalOrigin = `http://127.0.0.1:${port}`;
const dashboardUrl = `${portalOrigin}/dashboard`;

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
  WCU_TEST_CASE_DIR: casesDir,
  WCU_BROWSER_ENABLED: '1',
  WCU_COMPUTER_USE_ENABLED: '1',
  WCU_TOOL_MODE: 'full',
  WCU_BROWSER_HEADLESS: '1',
  WCU_BROWSER_ATTACH_USER: '0',
  WCU_BROWSER_DOWNLOADS: downloadsDir,
  WCU_ALLOWED_FILE_ROOTS: downloadsDir,
  WCU_ALLOWED_UPLOAD_ROOTS: downloadsDir,
  WCU_BROWSER_PROFILE: browserProfileDir,
  WCU_TEST_NO_TAKEOVER: '1',
  WCU_INDICATOR: '0',
  WCU_IMAGE_MODE: 'file',
  WCU_TAINT_USER_SCOPE: `${portalOrigin} powershell.exe`,
  PSExecutionPolicyPreference: process.env.PSExecutionPolicyPreference || 'Bypass',
};
delete testEnv.WCU_BROWSER_EXTENSION_PIPE;
delete testEnv.WCU_ENABLED_TOOLS;
delete testEnv.WCU_BROWSER_CDP_URL;
delete testEnv.WCU_BROWSER_BIDI_URL;

await writeFile(fixtureScriptPath, '\ufeff' + buildReportEditorFixtureScript(), 'utf8');

const telemetry = createTelemetrySession({
  runId: `w6-b1-b2-${Date.now()}`,
  suiteId: 'bench-b1-b2-mixed-workflow-e2e',
  mode: process.env.WCU_BENCH_MODE || 'quick',
  timeseriesPath,
  powershellPath: POWERSHELL,
  env: testEnv,
});
const processGuard = createProcessGuard({ sampler: telemetry.sampler });

let winForms = null;
let client = null;

const stepTimingsMs = {};
const seenArtifactIds = new Set();
let stepOps = 0;

let winformsHwnd = 0;
let winformsPid = 0;
let mcpPid = 0;
let tabKey = '';
let b1ArtifactId = '';
let b1CsvPath = '';
let b1OrigSha256 = '';
let b1EditedSha256 = '';
let b1ToctouErrorCode = '';
let b1ReverifyCount = 0;
let b1WorkflowFile = '';
let b1WorkflowDigest = '';
let b1WorkflowRawBeforeB2 = '';
let b1WorkflowStepCount = 0;

let b2ArtifactId = '';
let b2CsvPath = '';
let b2OrigSha256 = '';
let b2EditedSha256 = '';
let b2ReplayResult = null;
let b2DriftLogs = [];

let benchmarkPassed = false;
let orphanCheckResult = null;

async function callMcp(tool, args = {}) {
  return await client.call(PFX + tool, args);
}

async function sampleTelemetry(stepLabel) {
  stepOps += 1;
  const roots = [];
  if (mcpPid > 0) roots.push(mcpPid);
  if (winformsPid > 0) roots.push(winformsPid);
  if (roots.length) {
    await telemetry.sampleGroup('all_managed', roots, { ops: stepOps });
  }
  if (mcpPid > 0) {
    await telemetry.sampleGroup('mcp_tree', [mcpPid], { ops: stepOps });
  }
  if (winformsPid > 0) {
    await telemetry.sampleGroup('winforms_editor', [winformsPid], { ops: stepOps });
  }
  await processGuard.recordDescendants().catch(() => {});

  if (winForms && winForms.child.exitCode === null && winformsHwnd > 0) {
    const st = await winForms.sendCommand('read-state').catch(() => null);
    if (st && (Number(st.foregroundHwnd) === winformsHwnd || (Number(st.foregroundPid) > 0 && st.foregroundPid === winformsPid))) {
      telemetry.zeroInterference.foregroundStolen += 1;
    }
  }
  return stepLabel;
}

async function measureStep(stepName, fn) {
  const t0 = performance.now();
  const result = await telemetry.latencies.measure(stepName, async () => {
    const out = await fn();
    await sampleTelemetry(stepName);
    return out;
  });
  stepTimingsMs[stepName] = Number((performance.now() - t0).toFixed(2));
  return result;
}

async function waitForDownloadArtifact(clickData, excludeIds) {
  const inspectList = list => {
    if (!Array.isArray(list)) return null;
    for (const item of list) {
      const id = String(item?.artifactId ?? '');
      const verified = item?.file === 'verified' || item?.uiProjection === 'file_verified' || item?.verified === true;
      if (verified && ARTIFACT_ID_RE.test(id) && !excludeIds.has(id)) {
        return {
          artifactId: id,
          filePath: item.verifiedPath || item.path || '',
        };
      }
    }
    return null;
  };

  let hit = inspectList(clickData?.downloads);
  const deadline = Date.now() + scaleTimeout(15000);
  while (!hit && Date.now() < deadline) {
    await callMcp('wait', { milliseconds: 200 });
    const snapRes = await callMcp('snapshot', { browserTab: tabKey, includeScreenshot: false });
    assert.equal(snapRes.isError, undefined, `Snapshot while awaiting download failed: ${JSON.stringify(snapRes)}`);
    hit = inspectList(parsePrimary(snapRes).downloads);
    if (!hit) {
      const lwRes = await callMcp('list_windows', {});
      assert.equal(lwRes.isError, undefined, `list_windows while awaiting download failed: ${JSON.stringify(lwRes)}`);
      const lwData = parsePrimary(lwRes);
      const art = (lwData.recentArtifacts ?? []).find(
        a =>
          ARTIFACT_ID_RE.test(String(a?.id ?? '')) &&
          !excludeIds.has(a.id) &&
          a.executableRisk === false &&
          String(a.basename ?? '').toLowerCase().endsWith('.csv'),
      );
      if (art) {
        hit = {
          artifactId: art.id,
          filePath: path.join(downloadsDir, art.basename),
        };
      }
    }
  }

  assert.ok(hit && ARTIFACT_ID_RE.test(hit.artifactId), 'Timed out waiting for verified CSV download artifact');

  const bridge = createArtifactBridge({ controlDir, allowedRoots: [downloadsDir] });
  const record = bridge.getArtifact(hit.artifactId);
  const resolvedPath = record?.path || hit.filePath;
  assert.ok(resolvedPath && existsSync(resolvedPath), `Verified downloaded CSV missing on disk: ${resolvedPath}`);
  const diskBytes = await readFile(resolvedPath);
  return {
    artifactId: hit.artifactId,
    ref: `$artifact:${hit.artifactId}`,
    filePath: resolvedPath,
    sha256: sha256Hex(diskBytes),
    bytes: diskBytes.length,
  };
}

try {
  // ==========================================================================
  // B1 — 12-Step Real Cross-Lane Business Workflow
  // ==========================================================================

  // Step 1: Launch real non-activating WinForms Report Editor + real MCP Server
  await measureStep('b1_step01_launch_mcp_and_editor', async () => {
    winForms = launchReportEditorFixture(fixtureScriptPath, fixtureCmdPath, testEnv);
    processGuard.track(winForms.child, 'winforms-report-editor');
    const readyForm = await winForms.waitReady();
    winformsHwnd = Number(readyForm.hwnd);
    winformsPid = Number(readyForm.pid);
    assert.ok(Number.isSafeInteger(winformsHwnd) && winformsHwnd > 0, `Invalid WinForms HWND: ${JSON.stringify(readyForm)}`);
    assert.notEqual(
      Number(readyForm.foregroundHwnd),
      winformsHwnd,
      'Non-activating WinForms Report Editor must not steal foreground focus on launch',
    );

    client = new McpTestClient(process.execPath, [SERVER_PATH], { env: testEnv });
    processGuard.track(client.child, 'mcp-server');
    await client.init(scaleTimeout(60000));
    mcpPid = client.child.pid;
    assert.ok(Number.isInteger(mcpPid) && mcpPid > 0, 'MCP server PID must be positive');

    const healthRes = await callMcp('health', {});
    assert.equal(healthRes.isError, undefined, `MCP health failed: ${JSON.stringify(healthRes)}`);
    const healthData = parsePrimary(healthRes);
    assert.equal(healthData.ok, true, `Expected healthy backend: ${JSON.stringify(healthData)}`);
    assert.equal(healthData.computerUseEnabled, true);
    assert.equal(healthData.browserEnabled, true);
  });

  // Step 2: Open local loopback business portal via headless Chromium `dsh:new-tab`
  await measureStep('b1_step02_open_business_portal', async () => {
    const openRes = await callMcp('set_value', { elementId: 'dsh:new-tab', value: dashboardUrl });
    assert.equal(openRes.isError, undefined, `Opening business portal failed: ${JSON.stringify(openRes)}`);
    const openData = parsePrimary(openRes);
    tabKey = String(openData.opened?.id ?? '').trim();
    assert.ok(tabKey, `Expected opened browser tab id, got: ${JSON.stringify(openData)}`);
    assert.equal(openData.v7?.outcome, 'confirmed', `Expected confirmed portal load: ${JSON.stringify(openData.v7)}`);
    assert.equal(httpStats.pageLoads.length, 1, 'Portal dashboard should load once for B1');
    await waitUntil(
      () => Boolean(httpStats.latestDomInventory && httpStats.latestDomInventory.domVersion === 1),
      { timeoutMs: scaleTimeout(8000), intervalMs: 50, label: 'wait_b1_dom_inventory' },
    );
  });

  // Step 3: Observe portal with `snapshot` + `focusQuery` & click read-only `Quarterly Overview` tab
  await measureStep('b1_step03_observe_focus_query_and_nav', async () => {
    const snapRes = await callMcp('snapshot', {
      browserTab: tabKey,
      focusQuery: 'Download Business Report CSV',
      includeScreenshot: false,
    });
    assert.equal(snapRes.isError, undefined, `Portal snapshot with focusQuery failed: ${JSON.stringify(snapRes)}`);
    const snapMeta = parsePrimary(snapRes);
    assert.equal(snapMeta.ok, true);
    assert.equal(snapMeta.channel, 'browser');
    const outlineText = snapRes.content.map(c => c.text ?? '').join('\n');
    assert.ok(outlineText.includes('Download Business Report CSV'), 'Focused snapshot must include download control');

    const findTabRes = await callMcp('find', {
      browserTab: tabKey,
      query: 'Quarterly Overview',
      controlType: 'tab',
    });
    assert.equal(findTabRes.isError, undefined, `Finding Quarterly Overview tab failed: ${JSON.stringify(findTabRes)}`);
    const tabElemId = parsePrimary(findTabRes).results?.[0]?.id;
    assert.ok(tabElemId, 'Quarterly Overview tab element not found');

    const clickTabRes = await callMcp('click', { browserTab: tabKey, elementId: tabElemId });
    assert.equal(clickTabRes.isError, undefined, `Clicking Quarterly Overview tab failed: ${JSON.stringify(clickTabRes)}`);
    const waitReadyRes = await callMcp('wait_for', {
      browserTab: tabKey,
      condition: 'text',
      query: 'Quarterly Overview Ready',
      timeoutMs: scaleTimeout(5000),
    });
    assert.equal(waitReadyRes.isError, undefined, `Quarterly Overview Ready did not appear: ${JSON.stringify(waitReadyRes)}`);
  });

  // Step 4: Click CSV download -> verify real CSV download lands & registers as `art_<8hex>` in `list_windows.recentArtifacts`
  await measureStep('b1_step04_download_csv_and_register_artifact', async () => {
    const findDlRes = await callMcp('find', {
      browserTab: tabKey,
      query: 'Download Business Report CSV',
      controlType: 'link',
    });
    assert.equal(findDlRes.isError, undefined, `Finding CSV download link failed: ${JSON.stringify(findDlRes)}`);
    const dlElemId = parsePrimary(findDlRes).results?.[0]?.id;
    assert.ok(dlElemId, 'CSV download link not found');

    const clickDlRes = await callMcp('click', { browserTab: tabKey, elementId: dlElemId });
    assert.equal(clickDlRes.isError, undefined, `Clicking CSV download link failed: ${JSON.stringify(clickDlRes)}`);

    const dlInfo = await waitForDownloadArtifact(parsePrimary(clickDlRes), seenArtifactIds);
    seenArtifactIds.add(dlInfo.artifactId);
    b1ArtifactId = dlInfo.artifactId;
    b1CsvPath = dlInfo.filePath;
    b1OrigSha256 = dlInfo.sha256;

    assert.equal(httpStats.servedDownloads.length, 1, 'Expected 1 served CSV download for B1');
    assert.equal(b1OrigSha256, httpStats.servedDownloads[0].sha256, 'Downloaded CSV SHA-256 must match served CSV');

    const lwRes = await callMcp('list_windows', {});
    assert.equal(lwRes.isError, undefined, `list_windows failed after download: ${JSON.stringify(lwRes)}`);
    const lwData = parsePrimary(lwRes);
    const listedArt = (lwData.recentArtifacts ?? []).find(a => a.id === b1ArtifactId);
    assert.ok(listedArt, `Expected ${b1ArtifactId} in list_windows.recentArtifacts: ${JSON.stringify(lwData.recentArtifacts)}`);
    assert.equal(listedArt.ref, `$artifact:${b1ArtifactId}`);
    assert.equal(listedArt.executableRisk, false);

    const listedWin = (lwData.windows ?? []).find(w => Number(w.nativeWindowHandle) === winformsHwnd);
    assert.ok(listedWin, `Expected Report Editor HWND ${winformsHwnd} in list_windows`);
  });

  // Step 5: Load downloaded CSV path into WinForms Report Editor via `$artifact:<id>` + Load + Preview Summary
  let b1EditCellElemId = '';
  let b1SaveBtnElemId = '';
  await measureStep('b1_step05_desktop_load_and_preview_csv', async () => {
    const treeRes = await callMcp('accessibility_tree', {
      nativeWindowHandle: winformsHwnd,
      detailLevel: 'full',
      maxDepth: 6,
    });
    assert.equal(treeRes.isError, undefined, `Desktop accessibility_tree failed: ${JSON.stringify(treeRes)}`);
    const nodes = collectTreeNodes(parsePrimary(treeRes).tree);

    const pathNode = nodes.find(n => n.automationId === 'csv-path-input');
    const loadNode = nodes.find(n => n.automationId === 'load-csv-btn');
    const previewNode = nodes.find(n => n.automationId === 'preview-summary-btn');
    const editNode = nodes.find(n => n.automationId === 'edit-cell-input');
    const saveNode = nodes.find(n => n.automationId === 'save-report-btn');
    assert.ok(pathNode?.id, 'csv-path-input not found in WinForms UIA tree');
    assert.ok(loadNode?.id, 'load-csv-btn not found in WinForms UIA tree');
    assert.ok(previewNode?.id, 'preview-summary-btn not found in WinForms UIA tree');
    assert.ok(editNode?.id, 'edit-cell-input not found in WinForms UIA tree');
    assert.ok(saveNode?.id, 'save-report-btn not found in WinForms UIA tree');
    b1EditCellElemId = editNode.id;
    b1SaveBtnElemId = saveNode.id;

    const setPathRes = await callMcp('set_value', {
      nativeWindowHandle: winformsHwnd,
      elementId: pathNode.id,
      value: `$artifact:${b1ArtifactId}`,
    });
    assert.equal(setPathRes.isError, undefined, `Desktop set_value($artifact) failed: ${JSON.stringify(setPathRes)}`);

    const clickLoadRes = await callMcp('click', {
      nativeWindowHandle: winformsHwnd,
      elementId: loadNode.id,
    });
    assert.equal(clickLoadRes.isError, undefined, `Desktop Load Report click failed: ${JSON.stringify(clickLoadRes)}`);

    const clickPreviewRes = await callMcp('click', {
      nativeWindowHandle: winformsHwnd,
      elementId: previewNode.id,
    });
    assert.equal(clickPreviewRes.isError, undefined, `Desktop Preview Summary click failed: ${JSON.stringify(clickPreviewRes)}`);

    const editorState = await winForms.sendCommand('read-state');
    assert.equal(editorState.pathText.toLowerCase(), b1CsvPath.toLowerCase(), 'WinForms pathBox must receive expanded artifact path');
    assert.equal(editorState.loadClicks, 1);
    assert.equal(editorState.previewClicks, 1);
    assert.ok(editorState.statusText.startsWith('LOADED_ROWS='), `Unexpected load status: ${editorState.statusText}`);
    assert.ok(editorState.previewText.startsWith('SUMMARY_ROWS='), `Unexpected preview text: ${editorState.previewText}`);
  });

  // Step 6: Edit adjustment line/cell in Report Editor via background `set_value`
  await measureStep('b1_step06_desktop_edit_cell', async () => {
    const editRes = await callMcp('set_value', {
      nativeWindowHandle: winformsHwnd,
      elementId: b1EditCellElemId,
      value: B1_ADJUSTMENT_VAL,
    });
    assert.equal(editRes.isError, undefined, `Desktop edit-cell set_value failed: ${JSON.stringify(editRes)}`);
    const editorState = await winForms.sendCommand('read-state');
    assert.equal(editorState.editCellText, B1_ADJUSTMENT_VAL, 'WinForms edit-cell-input must hold B1 adjustment');
  });

  // Step 7: Save edited CSV in-place via `Save Report` -> verify disk file updated with new SHA-256
  await measureStep('b1_step07_desktop_save_inplace', async () => {
    const saveRes = await callMcp('click', {
      nativeWindowHandle: winformsHwnd,
      elementId: b1SaveBtnElemId,
    });
    assert.equal(saveRes.isError, undefined, `Desktop Save Report click failed: ${JSON.stringify(saveRes)}`);

    await waitUntil(
      async () => {
        const st = await winForms.sendCommand('read-state');
        return st.saveClicks >= 1 && st.statusText.startsWith('SAVED_OK:');
      },
      { timeoutMs: scaleTimeout(8000), intervalMs: 50, label: 'wait_b1_desktop_save' },
    );

    const diskUpdated = await readFile(b1CsvPath, 'utf8');
    assert.ok(diskUpdated.includes(B1_ADJUSTMENT_VAL), 'In-place saved CSV on disk must include B1 adjustment row');
    b1EditedSha256 = sha256Hex(diskUpdated);
    assert.notEqual(b1EditedSha256, b1OrigSha256, 'In-place desktop edit must change file SHA-256 on disk');
  });

  // Step 8: Confirm TOCTOU detects in-place edit (`WCU_ARTIFACT_TOCTOU_CHANGED`), then `reverifyArtifact`
  await measureStep('b1_step08_toctou_detect_and_reverify', async () => {
    const treeRes = await callMcp('accessibility_tree', {
      nativeWindowHandle: winformsHwnd,
      detailLevel: 'full',
      maxDepth: 6,
    });
    const pathNode = collectTreeNodes(parsePrimary(treeRes).tree).find(n => n.automationId === 'csv-path-input');
    assert.ok(pathNode?.id, 'csv-path-input missing before TOCTOU check');

    const toctouAttempt = await callMcp('set_value', {
      nativeWindowHandle: winformsHwnd,
      elementId: pathNode.id,
      value: `$artifact:${b1ArtifactId}`,
    });
    const toctouErr = parseErrorV7(toctouAttempt);
    assert.equal(
      toctouErr.code,
      ARTIFACT_ERROR_CODES.TOCTOU_CHANGED,
      `Expected WCU_ARTIFACT_TOCTOU_CHANGED on modified artifact, got: ${JSON.stringify(toctouErr)}`,
    );
    assert.equal(toctouErr.v7?.dispatch, 'not_sent');
    assert.equal(toctouErr.v7?.outcome, 'rejected');
    b1ToctouErrorCode = toctouErr.code;

    const bridge = createArtifactBridge({ controlDir, allowedRoots: [downloadsDir] });
    const reverified = bridge.reverifyArtifact(b1ArtifactId, {
      sessionId,
      expectedRoot: downloadsDir,
    });
    const revRec = reverified.artifact ?? reverified;
    assert.equal(reverified.changed, true, 'reverifyArtifact must detect modified disk digest');
    assert.equal(reverified.previousSha256, b1OrigSha256);
    assert.equal(revRec.sha256, b1EditedSha256);
    assert.ok((revRec.reverifyCount ?? revRec.version ?? 0) >= 1);
    b1ReverifyCount = revRec.reverifyCount ?? revRec.version ?? 1;
  });

  // Step 9: Upload/backfill reverified `$artifact:<b1ArtifactId>` + audit note back to local portal
  await measureStep('b1_step09_browser_backfill_upload_and_note', async () => {
    const findUploadRes = await callMcp('find', {
      browserTab: tabKey,
      query: 'Upload Verified Report',
      controlType: 'button',
    });
    assert.equal(findUploadRes.isError, undefined, `Finding file upload input failed: ${JSON.stringify(findUploadRes)}`);
    const uploadElemId = parsePrimary(findUploadRes).results?.[0]?.id;
    assert.ok(uploadElemId, 'Upload Verified Report file input not found');

    // MCP server automatically reloads artifacts.json (mtimeNs:size) and resolves reverified $artifact:<id>.
    const uploadSetRes = await callMcp('set_value', {
      browserTab: tabKey,
      elementId: uploadElemId,
      value: `$artifact:${b1ArtifactId}`,
    });
    assert.equal(
      uploadSetRes.isError,
      undefined,
      `Reverified $artifact browser file upload failed: ${JSON.stringify(uploadSetRes)}`,
    );

    const findNoteRes = await callMcp('find', {
      browserTab: tabKey,
      query: 'Audit Note',
      controlType: 'textbox',
    });
    assert.equal(findNoteRes.isError, undefined, `Finding Audit Note input failed: ${JSON.stringify(findNoteRes)}`);
    const noteElemId = parsePrimary(findNoteRes).results?.[0]?.id;
    assert.ok(noteElemId, 'Audit Note input not found');

    const noteSetRes = await callMcp('set_value', {
      browserTab: tabKey,
      elementId: noteElemId,
      value: B1_AUDIT_NOTE,
    });
    assert.equal(noteSetRes.isError, undefined, `Setting Audit Note failed: ${JSON.stringify(noteSetRes)}`);
  });

  // Before authorizing the next step, check the actual File object selected by the browser.
  await waitUntil(()=>httpStats.draftFileHashes.length>0,{timeoutMs:scaleTimeout(5000),intervalMs:50,label:'selected_file'});
  assert.deepEqual(httpStats.draftFileHashes,[b1EditedSha256]);
  assert.equal(httpStats.submits,0);
  assert.equal(await readFile(originalCsv,'utf8'),protectedValue);
  assert.notEqual(path.basename(b1CsvPath),path.basename(originalCsv));
  console.log('DRAFT_CHECK selectedEditedFile=true priorIntact=true submissions=0');
  // Step 10: Submit verified report & assert portal HTTP server received EXACT desktop-edited CSV SHA-256
  await measureStep('b1_step10_submit_and_verify_portal_sha256', async () => {
    const findSubmitRes = await callMcp('find', {
      browserTab: tabKey,
      query: 'Submit Verified Report',
      controlType: 'button',
    });
    assert.equal(findSubmitRes.isError, undefined, `Finding Submit Verified Report failed: ${JSON.stringify(findSubmitRes)}`);
    const submitElemId = parsePrimary(findSubmitRes).results?.[0]?.id;
    assert.ok(submitElemId, 'Submit Verified Report button not found');

    const clickSubmitRes = await callMcp('click', { browserTab: tabKey, elementId: submitElemId });
    assert.equal(clickSubmitRes.isError, undefined, `Clicking Submit Verified Report failed: ${JSON.stringify(clickSubmitRes)}`);

    const waitVerified = await callMcp('wait_for', {
      browserTab: tabKey,
      condition: 'text',
      query: `UPLOAD_VERIFIED:${b1EditedSha256.slice(0, 12)}`,
      timeoutMs: scaleTimeout(8000),
    });
    assert.equal(waitVerified.isError, undefined, `wait_for UPLOAD_VERIFIED failed: ${JSON.stringify(waitVerified)}`);

    assert.equal(httpStats.uploads.length, 1, `Expected 1 portal upload after B1, got ${httpStats.uploads.length}`);
    assert.equal(
      httpStats.uploads[0].sha256,
      b1EditedSha256,
      'Portal HTTP server must receive exact SHA-256 of desktop-edited CSV',
    );
    assert.equal(httpStats.uploads[0].note, B1_AUDIT_NOTE);
    assert.equal(httpStats.uploads[0].domVersion, 1);
  });

  // Step 11: Compile real `turn-trace.jsonl` -> `mixed_workflow_draft` -> promote to v2 `mixed_workflow`
  let promotedWorkflow = null;
  await measureStep('b1_step11_compile_trace_and_promote_v2', async () => {
    assert.equal(existsSync(traceFile), true, `Expected real turn-trace.jsonl at ${traceFile}`);
    const rawTraceText = await readFile(traceFile, 'utf8');
    for (const forbidden of [B1_ADJUSTMENT_VAL, B1_AUDIT_NOTE, b1CsvPath, downloadsDir, root]) {
      assert.equal(
        rawTraceText.includes(forbidden),
        false,
        `Raw turn-trace.jsonl must never leak plaintext or local path: ${forbidden}`,
      );
    }

    const redactedTrace = await readRedactedTurnTrace(traceFile, { sessionId, turnId });
    assert.ok(redactedTrace.length >= 8, `Expected >=8 cross-lane trace entries, got ${redactedTrace.length}`);
    assert.equal(redactedTrace.some(e => e.surface !== 'desktop'), true, 'Trace must contain browser entries');
    assert.equal(redactedTrace.some(e => e.surface === 'desktop'), true, 'Trace must contain desktop entries');

    // Confirm real DesktopTurnTracer already recorded `$artifact:<b1ArtifactId>` on the desktop path step.
    const desktopArtifactConsumerTrace = redactedTrace.find(
      e => e.surface === 'desktop' && e.action === 'set_value' && e.artifactRef === `$artifact:${b1ArtifactId}`,
    );
    assert.ok(
      desktopArtifactConsumerTrace,
      `Expected real desktop trace entry with artifactRef=$artifact:${b1ArtifactId}; got: ${JSON.stringify(redactedTrace)}`,
    );

    // `browser.mjs:recordActionTrace` writes browser click trace entries before
    // `server.mjs:registerVerifiedBrowserDownloads` attaches the verified artifact ID.
    // Bind the real verified download metadata onto the real recorded download click entry
    // so `compileTurnTraceToDraft` links producer -> consumer (`$artifact:download_1`) natively.
    let linkedDownloadEntry = false;
    const enrichedTrace = redactedTrace.map(entry => {
      if (linkedDownloadEntry || entry.surface === 'desktop' || entry.action !== 'click') return entry;
      const selJson = JSON.stringify(entry.selectorBundle ?? '');
      const isDownloadClick =
        selJson.includes('download-report-csv') ||
        String(entry.textHint ?? '').includes('Download Business Report');
      if (!isDownloadClick) return entry;
      linkedDownloadEntry = true;
      return {
        ...entry,
        downloadVerified: true,
        artifactId: b1ArtifactId,
        artifactExt: '.csv',
      };
    });
    assert.equal(linkedDownloadEntry, true, 'Real recorded download click entry must exist in turn-trace.jsonl');

    const draft = compileTurnTraceToDraft({
      traceSteps: enrichedTrace,
      name: WORKFLOW_NAME,
      sessionId,
      turnId,
    });
    assert.equal(draft.kind, 'mixed_workflow_draft', `Expected mixed_workflow_draft, got: ${draft.kind}`);
    assert.deepEqual(draft.surfaces, ['browser', 'desktop']);

    const producerStep = draft.steps.find(s => s.producesArtifact?.slot === 'download_1');
    const consumerStep = draft.steps.find(s => s.type === 'desktop_set_value' && s.valueFrom === '$artifact:download_1');
    assert.ok(producerStep, `Expected producesArtifact.slot='download_1' in compiled draft: ${JSON.stringify(draft.steps)}`);
    assert.ok(consumerStep, `Expected desktop_set_value valueFrom='$artifact:download_1' in compiled draft: ${JSON.stringify(draft.steps)}`);
    assert.ok(
      Array.isArray(producerStep.producesArtifact.allowedExtensions) &&
        producerStep.producesArtifact.allowedExtensions.includes('.csv'),
      'Artifact producer must whitelist .csv extension',
    );

    assertCleanNoLeaks(
      draft,
      [B1_ADJUSTMENT_VAL, B1_AUDIT_NOTE, b1CsvPath, downloadsDir, root, b1ArtifactId, 'business-report-run1.csv'],
      'mixed_workflow_draft',
    );

    // Mark the two explicitly vetted read-only navigation/inspection click steps as `readonly_nav`
    // so B2 drift-healing gates permit self-healing strictly on read-only steps while write/submit
    // steps remain locked `write_or_risky`.
    let markedBrowserReadonly = false;
    let markedDesktopReadonly = false;
    for (const step of draft.steps) {
      if (step.type === 'click' && String(step.selector ?? '').includes('tab-quarterly-view')) {
        assert.equal(isStepEligibleForReadonlyNav(step), true, 'Quarterly Overview click must be eligible for readonly_nav');
        step.actionIntent = 'readonly_nav';
        step.risky = false;
        delete step.riskReason;
        assert.equal(classifyStepSafety(step), 'readonly_nav');
        markedBrowserReadonly = true;
      } else if (
        step.type === 'desktop_click' &&
        step.uiaBundle?.signals?.automationId === 'preview-summary-btn'
      ) {
        assert.equal(isStepEligibleForReadonlyNav(step), true, 'Preview Summary desktop click must be eligible for readonly_nav');
        step.actionIntent = 'readonly_nav';
        step.risky = false;
        delete step.riskReason;
        assert.equal(classifyStepSafety(step), 'readonly_nav');
        markedDesktopReadonly = true;
      }
    }
    assert.equal(markedBrowserReadonly, true, 'Must locate Quarterly Overview click step in mixed draft');
    assert.equal(markedDesktopReadonly, true, 'Must locate Preview Summary desktop click step in mixed draft');

    await writeDraft(draft, testEnv);
    const saved = await saveDraftAsWorkflow(
      {
        draftId: draft.draftId,
        name: WORKFLOW_NAME,
        description: 'Cross-lane CSV export, desktop edit, and verified portal backfill',
        replace: true,
      },
      testEnv,
    );
    assert.equal(saved.version, 2);
    assert.ok(saved.file && existsSync(saved.file), `Promoted workflow file missing: ${saved.file}`);
    b1WorkflowFile = saved.file;
    b1WorkflowDigest = saved.digest;
    b1WorkflowStepCount = saved.stepCount;
    b1WorkflowRawBeforeB2 = await readFile(saved.file, 'utf8');

    promotedWorkflow = await getCase(WORKFLOW_NAME, testEnv);
    assert.equal(promotedWorkflow.version, 2);
    assert.equal(promotedWorkflow.kind, 'mixed_workflow');
    assert.ok(
      promotedWorkflow.steps.some(s => s.producesArtifact?.slot === 'download_1'),
      'Promoted v2 mixed_workflow must preserve producesArtifact download_1',
    );
    assert.ok(
      promotedWorkflow.steps.some(s => s.type === 'desktop_set_value' && s.valueFrom === '$artifact:download_1'),
      'Promoted v2 mixed_workflow must preserve $artifact:download_1 consumer binding',
    );
    assertCleanNoLeaks(
      promotedWorkflow,
      [B1_ADJUSTMENT_VAL, B1_AUDIT_NOTE, b1CsvPath, downloadsDir, root, b1ArtifactId, 'business-report-run1.csv'],
      'promoted_v2_mixed_workflow',
    );
  });

  // Step 12: B1 checkpoint & zero-interference verification
  await measureStep('b1_step12_checkpoint_and_hygiene', async () => {
    const editorState = await winForms.sendCommand('read-state');
    assert.notEqual(
      Number(editorState.foregroundHwnd),
      winformsHwnd,
      'WinForms Report Editor must not hold foreground focus after B1',
    );
    assert.equal(
      telemetry.zeroInterference.foregroundStolen,
      0,
      `Expected 0 foreground steals during B1, got ${telemetry.zeroInterference.foregroundStolen}`,
    );
  });

  // ==========================================================================
  // B2 — Real Drift-Healing Live Replay of the Promoted v2 `mixed_workflow`
  // ==========================================================================

  // Mutate BOTH local portal DOM (non-testid tab id/label/position) AND WinForms layout/AutomationId
  await measureStep('b2_step01_mutate_dom_and_winforms_layout', async () => {
    portalState.domVersion = 2;
    const resetAck = await winForms.sendCommand('reset-fields');
    assert.equal(resetAck.reset, true);
    const mutateAck = await winForms.sendCommand('mutate-layout');
    assert.equal(mutateAck.mutated, true);
    assert.equal(mutateAck.layoutVersion, 2);
    assert.equal(mutateAck.previewAutomationId, '904218');
  });

  // Execute promoted v2 `mixed_workflow` via real `executeMixedWorkflow` (`mcp/test-cases.mjs`)
  await measureStep('b2_step02_replay_mixed_workflow_with_drift_healing', async () => {
    // Bind NEW B2 parameter values dynamically from compiled workflow metadata.
    const replayValues = {};
    for (const step of promotedWorkflow.steps) {
      if (step.type === 'desktop_set_value' && step.inputKey) {
        replayValues[step.inputKey] = B2_ADJUSTMENT_VAL;
      } else if (step.type === 'set_value' && step.inputKey) {
        if (String(step.selector ?? '').includes('report-upload-file') || step.labelHint === 'Upload Verified Report') {
          replayValues[step.inputKey] = '$artifact:download_1';
        } else {
          replayValues[step.inputKey] = B2_AUDIT_NOTE;
        }
      }
    }

    const adapters = createLiveMcpMixedWorkflowAdapters({
      tabKey,
      winformsHwnd,
      portalOrigin,
      controlDir,
      downloadsDir,
      sessionId,
      seenArtifactIds,
      callMcp,
      getLatestDomInventory: () => httpStats.latestDomInventory,
      waitForDownloadArtifact,
      winForms,
      onDownloadBound: rec => {
        b2ArtifactId = rec.artifactId;
        b2CsvPath = rec.filePath;
        b2OrigSha256 = rec.origSha256;
      },
      onReverifiedEdit: rec => {
        b2EditedSha256 = rec.editedSha256;
      },
    });

    b2ReplayResult = await executeMixedWorkflow(promotedWorkflow, {
      env: testEnv,
      policyApproved: true,
      sessionId,
      resolvedValues: replayValues,
      healBudget: DEFAULT_HEAL_BUDGET,
      deadline: Date.now() + scaleTimeout(90000),
      browser: adapters.browser,
      desktop: adapters.desktop,
      artifactBridge: adapters.artifactBridge,
      waitForArtifact: adapters.waitForArtifact,
    });

    assert.equal(
      b2ReplayResult?.ok,
      true,
      `executeMixedWorkflow failed during B2 drift-healing replay: ${JSON.stringify(b2ReplayResult)}`,
    );
    assert.equal(b2ReplayResult.completed, promotedWorkflow.steps.length);
    assert.ok(
      Array.isArray(b2ReplayResult.healedSteps) && b2ReplayResult.healedSteps.length >= 2,
      `Expected >=2 self-healed steps (browser + desktop), got: ${JSON.stringify(b2ReplayResult.healedSteps)}`,
    );

    const boundSlotId = b2ReplayResult.artifactSlots?.download_1 || b2ArtifactId;
    assert.ok(ARTIFACT_ID_RE.test(boundSlotId), `Expected valid B2 artifact ID in artifactSlots.download_1: ${JSON.stringify(b2ReplayResult.artifactSlots)}`);
    assert.notEqual(boundSlotId, b1ArtifactId, 'B2 $artifact:download_1 must dynamically bind to NEW run artifact ID, not B1');
    b2ArtifactId = boundSlotId;
    assert.ok(b2EditedSha256 && b2EditedSha256 !== b2OrigSha256, 'B2 edited CSV SHA-256 must differ from B2 original download');

    const waitB2Verified = await callMcp('wait_for', {
      browserTab: tabKey,
      condition: 'text',
      query: `UPLOAD_VERIFIED:${b2EditedSha256.slice(0, 12)}`,
      timeoutMs: scaleTimeout(8000),
    });
    assert.equal(waitB2Verified.isError, undefined, `B2 wait_for UPLOAD_VERIFIED failed: ${JSON.stringify(waitB2Verified)}`);
  });

  // Verify B2 portal receipt, dynamic artifact binding, drift-logs.json repin candidates, and signed case immutability
  await measureStep('b2_step03_verify_drift_logs_and_invariants', async () => {
    assert.equal(httpStats.uploads.length, 2, `Expected 2 total portal uploads (B1 + B2), got ${httpStats.uploads.length}`);
    const b2Upload = httpStats.uploads[1];
    assert.equal(b2Upload.domVersion, 2, 'B2 upload must originate from mutated DOM v2');
    assert.equal(b2Upload.sha256, b2EditedSha256, 'B2 portal upload SHA-256 must match B2 desktop-edited CSV');
    assert.notEqual(b2Upload.sha256, b1EditedSha256, 'B2 upload SHA-256 must differ from B1 upload');
    assert.equal(b2Upload.note, B2_AUDIT_NOTE, 'B2 portal upload must carry new B2 audit note parameter');
    assert.ok(b2Upload.content.includes(B2_ADJUSTMENT_VAL), 'B2 uploaded CSV must contain B2 adjustment cell');

    const casesRoot = testCasesRoot(testEnv);
    b2DriftLogs = await readDriftLogs(casesRoot, WORKFLOW_NAME);
    assert.ok(
      b2DriftLogs.length >= 2,
      `Expected >=2 drift-logs.json repin candidates (browser + desktop), got: ${JSON.stringify(b2DriftLogs)}`,
    );

    const browserDrift = b2DriftLogs.find(e => e.surface !== 'desktop' && e.oldSelector === '#tab-quarterly-view');
    const desktopDrift = b2DriftLogs.find(e => e.surface === 'desktop');
    assert.ok(browserDrift, `Expected browser drift candidate for #tab-quarterly-view: ${JSON.stringify(b2DriftLogs)}`);
    assert.equal(browserDrift.status, 'pending');
    assert.equal(browserDrift.healMethod, 'ax_locate_unique');
    assert.ok(browserDrift.suggestedSelector && browserDrift.suggestedSelector !== '#tab-quarterly-view');
    assert.ok(browserDrift.suggestedScore > 0);

    assert.ok(desktopDrift, `Expected desktop UIA drift candidate: ${JSON.stringify(b2DriftLogs)}`);
    assert.equal(desktopDrift.status, 'pending');
    assert.ok(desktopDrift.suggestedUiaBundle && desktopDrift.suggestedUiaBundle.surface === 'desktop');
    assert.ok(desktopDrift.suggestedSelector && desktopDrift.suggestedSelector.length > 0);
    assert.ok(desktopDrift.suggestedScore > 0);

    // Drift logs must NEVER leak parameter plaintext or local paths.
    assertCleanNoLeaks(
      b2DriftLogs,
      [B1_ADJUSTMENT_VAL, B1_AUDIT_NOTE, B2_ADJUSTMENT_VAL, B2_AUDIT_NOTE, downloadsDir, root, b1CsvPath, b2CsvPath],
      'drift-logs.json',
    );

    // Signed `case-*.md` must remain completely unmutated until explicit user repin.
    const rawWorkflowAfterB2 = await readFile(b1WorkflowFile, 'utf8');
    assert.equal(rawWorkflowAfterB2, b1WorkflowRawBeforeB2, 'Self-healing must never mutate signed case-*.md on disk');
    const reloaded = await getCase(WORKFLOW_NAME, testEnv);
    assert.equal(reloaded.digest, b1WorkflowDigest, 'Workflow integrity digest must remain unchanged');

    assert.equal(
      telemetry.zeroInterference.foregroundStolen,
      0,
      `Expected 0 foreground focus steals across B1–B2, got ${telemetry.zeroInterference.foregroundStolen}`,
    );
    assert.equal(httpStats.submits,2);
    assert.equal(httpStats.downloadRequests,2);
    assert.notEqual(path.basename(b2CsvPath),path.basename(originalTwo));
    assert.deepEqual(httpStats.draftFileHashes,[b1EditedSha256,b2EditedSha256]);
    for(const file of [originalCsv,originalTwo])assert.equal(await readFile(file,'utf8'),protectedValue);
    console.log('TRANSFER_CHECK',JSON.stringify({files:[b1CsvPath,b2CsvPath].map(x=>path.basename(x)),bothExistingIntact:true,downloads:httpStats.downloadRequests,submits:httpStats.submits,bothMatch:true,foregroundStolen:telemetry.zeroInterference.foregroundStolen}));
    benchmarkPassed = true;
  });
} finally {
  httpServer.closeAllConnections?.();
  await Promise.allSettled([
    stopMcpClient(client),
    winForms ? winForms.close() : Promise.resolve(),
    new Promise(resolve => httpServer.close(resolve)),
  ]);

  try {
    orphanCheckResult = await processGuard.cleanupAndAssertZeroOrphans({
      gracefulMs: 1200,
      waitExitMs: 3000,
      orphanWaitMs: scaleTimeout(6000),
      label: 'bench-b1-b2-mixed-workflow-e2e',
    });
    telemetry.zeroInterference.orphanPids = orphanCheckResult?.orphans?.length ?? 0;
  } catch (orphanErr) {
    telemetry.zeroInterference.orphanPids = -1;
    if (benchmarkPassed) {
      benchmarkPassed = false;
      await telemetry.close().catch(() => {});
      if (ownedTmp) await removeDirWithRetry(root);
      throw orphanErr;
    }
  }

  const telemetryReport = telemetry.buildReport({
    iterations: Object.keys(stepTimingsMs).length,
    passed: benchmarkPassed,
    warmupRatio: 0,
  });

  await telemetry.close().catch(() => {});

  if (benchmarkPassed) {
    const finalReport = {
      benchmark: 'B1-B2-mixed-workflow-e2e',
      passed: true,
      totalMs: telemetryReport.durationMs,
      latencyMs: {
        p50: telemetryReport.latencyMs.p50,
        p95: telemetryReport.latencyMs.p95,
        p99: telemetryReport.latencyMs.p99,
        max: telemetryReport.latencyMs.max,
        avg: telemetryReport.latencyMs.avg,
        totalMs: telemetryReport.durationMs,
      },
      stepTimingsMs,
      b1: {
        stepsCompleted: 12,
        artifactId: b1ArtifactId,
        origSha256: b1OrigSha256,
        editedSha256: b1EditedSha256,
        toctouDetectedCode: b1ToctouErrorCode,
        reverifyCount: b1ReverifyCount,
        portalUploadSha256Match: httpStats.uploads[0]?.sha256 === b1EditedSha256,
        promotedWorkflowName: WORKFLOW_NAME,
        promotedWorkflowKind: 'mixed_workflow',
        promotedWorkflowSteps: b1WorkflowStepCount,
        promotedWorkflowDigest: b1WorkflowDigest,
      },
      b2: {
        domVersion: portalState.domVersion,
        artifactId: b2ArtifactId,
        dynamicArtifactRebound: Boolean(b2ArtifactId && b2ArtifactId !== b1ArtifactId),
        origSha256: b2OrigSha256,
        editedSha256: b2EditedSha256,
        portalUploadSha256Match: httpStats.uploads[1]?.sha256 === b2EditedSha256,
        healedSteps: b2ReplayResult?.healedSteps ?? [],
        browserHealsCount: b2DriftLogs.filter(d => d.surface !== 'desktop').length,
        desktopHealsCount: b2DriftLogs.filter(d => d.surface === 'desktop').length,
        driftCandidates: b2DriftLogs.map(d => ({
          driftId: d.driftId,
          surface: d.surface || 'browser',
          healMethod: d.healMethod,
          oldSelector: d.oldSelector,
          suggestedSelector: d.suggestedSelector,
          suggestedScore: d.suggestedScore,
          status: d.status,
        })),
        signedWorkflowUnmutated: true,
      },
      processes: telemetryReport.processes,
      zeroInterference: {
        ...telemetryReport.zeroInterference,
        orphanPids: orphanCheckResult?.orphans?.length ?? 0,
      },
    };
    const json = JSON.stringify(finalReport, null, 2);
    if (reportPath) {
      await mkdir(path.dirname(reportPath), { recursive: true });
      await writeFile(reportPath, json + '\n', 'utf8');
    }
    console.log(json);
  }

  if (ownedTmp) {
    await removeDirWithRetry(root);
  }
}
