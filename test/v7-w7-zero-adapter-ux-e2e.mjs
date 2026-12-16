// Wave 7A W7A-15 Zero-Adapter Core UX Real MCP End-to-End Suite
// Exercises live MCP stdio (zero custom test adapters, zero MOCK_PS1, zero foreground focus theft):
//   1. Complex Web (real Headless Chromium):
//      - <body contenteditable="true"> writing (W7-RT-01)
//      - Portal role="listbox" appended at end of 550+ line page survives outline budget & clicks cleanly (W7-UI-02)
//      - Inner scrollable container + position:sticky header avoidance (W7-DOM-01 / W7-UI-03)
//      - scroll atTop / atBottom progress tracking
//   2. Desktop & Vision (real windows-uia.ps1 + isolated non-activating WinForms):
//      - Real WinForms snapshot(annotate:"som") produces non-zero boxes, excludes password box, and
//        2nd snapshot is NEVER overwritten by stale cache after dynamic UI mutation (W7R-12)
//      - focusQuery outline pruning cuts unrelated branches while preserving target control (W7R-02)
//      - Desktop set_value + DirtyEditLedger (zero plaintext) + StateGraph form Undo Journal
//      - Real Win32 #32770 SaveFileDialog bridge_wait_dialog + clearModal immediate browser writability (W7R-05)
//   3. Offline Turn Report (mcp/turn-report.mjs):
//      - Privacy curtain step NEVER hijacks firstAnomalyStep (W7R-09 P0-4)
//      - Empty turn timeline does NOT write a 0-step HTML file to disk and returns EMPTY_TURN_TIMELINE (W7R-09 P0-3)
//   4. New Built-in Site Recipes (Wikipedia / PyPI / npm / MDN / Hugging Face):
//      - Pure declarative readOnly loading with 0 rejected recipes + cold-start recall (0 workflows, 0 notes)
//        pointing to MCP batch recipe interface instead of /api/recipes (W7R-13 F4 & F11).

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { psDotSourceCoreReferences } from './netfx-helpers.mjs';

import * as crossLaneGuardMod from '../mcp/cross-lane-guard.mjs';
import {
  applyLearnedRecallPreStep,
  attachLearnedRecallToAssembly,
  readOrRebuildLearnedIndex,
} from '../mcp/learned-index.mjs';
import { classifyOsDialogWindow, createActiveModalRelay } from '../mcp/os-dialog-relay.mjs';
import { getRecipeDetail, loadRecipeIndex } from '../mcp/recipe-store.mjs';
import { createStateGraph } from '../mcp/state-graph.mjs';
import {
  TURN_REPORT_ROUTE,
  buildOfflineTurnReport,
  createTurnReportHttpHandler,
} from '../mcp/turn-report.mjs';
import { McpTestClient } from './mcp-test-client.mjs';

const POWERSHELL = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';
const SERVER_ENTRY = path.resolve('mcp/server.mjs');
const BUILTIN_RECIPES_DIR = path.resolve('recipes/builtin');

function parsePrimary(res) {
  const txt = res?.content?.[0]?.text ?? '';
  try {
    return JSON.parse(txt);
  } catch {
    return { rawText: txt };
  }
}

function combinedResponseText(res) {
  if (!res || !Array.isArray(res.content)) return JSON.stringify(res ?? '');
  return res.content.map(item => String(item?.text ?? '')).join('\n');
}

function killProcessTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 8000,
    });
  } catch {}
}

async function stopMcpClient(client) {
  if (!client?.child) return;
  const pid = client.child.pid;
  try { client.child.stdin.end(); } catch {}
  if (client.child.exitCode === null) {
    await Promise.race([
      new Promise(resolve => client.child.once('exit', resolve)),
      delay(6000),
    ]);
  }
  if (client.child.exitCode === null) {
    try { client.child.kill(); } catch {}
    await Promise.race([
      new Promise(resolve => client.child.once('exit', resolve)),
      delay(2500),
    ]);
  }
  if (client.child.exitCode === null) {
    killProcessTree(pid);
  }
}

async function stopChildProcess(child, stopFile = null) {
  if (stopFile) {
    await writeFile(stopFile, '1', 'utf8').catch(() => {});
  }
  if (!child) return;
  const pid = child.pid;
  if (child.exitCode === null) {
    await Promise.race([
      new Promise(resolve => child.once('exit', resolve)),
      delay(4000),
    ]);
  }
  if (child.exitCode === null) {
    try { child.kill(); } catch {}
    await Promise.race([
      new Promise(resolve => child.once('exit', resolve)),
      delay(2000),
    ]);
  }
  if (child.exitCode === null) {
    killProcessTree(pid);
  }
}

async function cleanupDir(dir) {
  if (!dir) return;
  for (let i = 0; i < 15; i++) {
    try {
      await rm(dir, { recursive: true, force: true });
      if (!existsSync(dir)) return;
    } catch {}
    await delay(120);
  }
}

async function closeServer(server) {
  if (!server) return;
  await new Promise(resolve => server.close(() => resolve()));
}

async function createIsolatedDirs(prefix) {
  const raw = await mkdtemp(path.join(os.tmpdir(), prefix));
  const root = (realpathSync.native ?? realpathSync)(raw);
  const dirs = {
    root,
    controlDir: path.join(root, 'control'),
    casesDir: path.join(root, 'test-cases'),
    expDir: path.join(root, 'experience'),
    dshHome: path.join(root, 'dsh-home'),
    localAppData: path.join(root, 'local-appdata'),
    browserProfile: path.join(root, 'browser-profile'),
    downloadsDir: path.join(root, 'downloads'),
    allowedSaveDir: path.join(root, 'allowed-save'),
    tempDir: path.join(root, 'tmp'),
    activityFile: path.join(root, 'control', 'activity.json'),
    stateFile: path.join(root, 'control', 'state.json'),
  };
  await Promise.all([
    mkdir(dirs.controlDir, { recursive: true }),
    mkdir(dirs.casesDir, { recursive: true }),
    mkdir(dirs.expDir, { recursive: true }),
    mkdir(dirs.dshHome, { recursive: true }),
    mkdir(dirs.localAppData, { recursive: true }),
    mkdir(dirs.browserProfile, { recursive: true }),
    mkdir(dirs.downloadsDir, { recursive: true }),
    mkdir(dirs.allowedSaveDir, { recursive: true }),
    mkdir(dirs.tempDir, { recursive: true }),
  ]);
  return dirs;
}

function buildIsolatedEnv(dirs, extra = {}) {
  const allowedRoots = [dirs.downloadsDir, dirs.allowedSaveDir].join('|');
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    TEMP: dirs.tempDir,
    TMP: dirs.tempDir,
    DSH_HOME: dirs.dshHome,
    LOCALAPPDATA: dirs.localAppData,
    WCU_TEST_NO_TAKEOVER: '1',
    WCU_INDICATOR: '0',
    WCU_BROWSER_HEADLESS: '1',
    WCU_BROWSER_PROFILE: dirs.browserProfile,
    WCU_BROWSER_ATTACH_USER: '0',
    WCU_BROWSER_SIGNIN: '0',
    WCU_BROWSER_SIGNIN_PROFILE: '0',
    // Empty string disables extension pipe (browser.mjs checks truthiness of WCU_BROWSER_EXTENSION_PIPE).
    WCU_BROWSER_EXTENSION_PIPE: '',
    WCU_BACKGROUND_DESKTOP: '0',
    WCU_BROWSER_DOWNLOADS: dirs.downloadsDir,
    WCU_ARTIFACT_ALLOWED_ROOTS: allowedRoots,
    WCU_ALLOWED_FILE_ROOTS: allowedRoots,
    WCU_CONTROL_DIR: dirs.controlDir,
    WCU_TEST_CASE_DIR: dirs.casesDir,
    WCU_EXPERIENCE_DIR: dirs.expDir,
    WCU_ACTIVITY_FILE: dirs.activityFile,
    WCU_STATE_FILE: dirs.stateFile,
    WCU_ALLOW_LOCALHOST_TEST: '1',
    ...extra,
  };
  for (const leakKey of [
    'WCU_BROWSER_PROFILE_DIR',
    'WCU_BROWSER_EXTENSION_SECRET_FILE',
    'WCU_BROWSER_EXTENSION_SEEN_FILE',
    'WCU_BROWSER_CDP_URL',
    'WCU_BROWSER_BIDI_URL',
    'WCU_ENABLED_TOOLS',
  ]) {
    delete env[leakKey];
  }
  return env;
}

async function writeActivityScope(activityFile, { sessionId, turn = 1 }) {
  await writeFile(
    activityFile,
    JSON.stringify({
      active: true,
      sessionId,
      turn,
      expiresAt: Date.now() + 10 * 60 * 1000,
    }),
    'utf8',
  );
}

async function openTab(mcp, url) {
  const res = await mcp.call('windows_computer_use_set_value', {
    elementId: 'dsh:new-tab',
    value: url,
  });
  assert.equal(res.isError, undefined, `Opening tab ${url} failed: ${combinedResponseText(res)}`);
  const data = parsePrimary(res);
  const tabKey = data?.opened?.id ?? data?.tab?.id;
  assert.ok(tabKey, `Expected opened tab id for ${url}`);
  return tabKey;
}

async function findBrowserId(mcp, browserTab, query) {
  const res = await mcp.call('windows_computer_use_find', { browserTab, query });
  assert.equal(res.isError, undefined, `find(${query}) failed: ${combinedResponseText(res)}`);
  const data = parsePrimary(res);
  const id = data?.results?.[0]?.id;
  assert.ok(id, `Expected find(${query}) hit, got: ${JSON.stringify(data)}`);
  return id;
}

const WINFORMS_UX_SCRIPT = String.raw`
param(
  [Parameter(Mandatory=$true)][string]$Title,
  [Parameter(Mandatory=$true)][string]$ReadyFile,
  [Parameter(Mandatory=$true)][string]$CmdFile,
  [Parameter(Mandatory=$true)][string]$SaveDir
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
__WCU_CORE_REFS__
Add-Type -ReferencedAssemblies (Get-HelperReferences) -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;
public class W7UxInactiveForm : Form {
  private const int WS_EX_NOACTIVATE = 0x08000000;
  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams {
    get {
      CreateParams cp = base.CreateParams;
      cp.ExStyle |= WS_EX_NOACTIVATE;
      return cp;
    }
  }
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern IntPtr GetLastActivePopup(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
}
"@

$form = New-Object W7UxInactiveForm
$form.Text = $Title
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.Location = New-Object System.Drawing.Point(100, 100)
$form.Size = New-Object System.Drawing.Size(640, 480)
$form.ShowInTaskbar = $false
$form.TopMost = $false

$memo = New-Object System.Windows.Forms.TextBox
$memo.Name = 'ux-memo-edit'
$memo.AccessibleName = 'Memo Field'
$memo.Text = 'DraftV1'
$memo.Location = New-Object System.Drawing.Point(16, 16)
$memo.Size = New-Object System.Drawing.Size(280, 26)
$form.Controls.Add($memo)

$pwd = New-Object System.Windows.Forms.TextBox
$pwd.Name = 'ux-secret-pwd'
$pwd.AccessibleName = 'Account Password'
$pwd.UseSystemPasswordChar = $true
$pwd.Text = 'HiddenPass99'
$pwd.Location = New-Object System.Drawing.Point(312, 16)
$pwd.Size = New-Object System.Drawing.Size(280, 26)
$form.Controls.Add($pwd)

$btnSave = New-Object System.Windows.Forms.Button
$btnSave.Name = 'ux-save-btn'
$btnSave.Text = 'Primary Save'
$btnSave.AccessibleName = 'Primary Save'
$btnSave.Location = New-Object System.Drawing.Point(16, 54)
$btnSave.Size = New-Object System.Drawing.Size(140, 30)
$form.Controls.Add($btnSave)

$btnExport = New-Object System.Windows.Forms.Button
$btnExport.Name = 'ux-export-btn'
$btnExport.Text = 'Export Invoice CSV'
$btnExport.AccessibleName = 'Export Invoice CSV'
$btnExport.Location = New-Object System.Drawing.Point(168, 54)
$btnExport.Size = New-Object System.Drawing.Size(160, 30)
$form.Controls.Add($btnExport)

$btnReset = New-Object System.Windows.Forms.Button
$btnReset.Name = 'ux-reset-btn'
$btnReset.Text = 'Reset Filter'
$btnReset.AccessibleName = 'Reset Filter'
$btnReset.Location = New-Object System.Drawing.Point(340, 54)
$btnReset.Size = New-Object System.Drawing.Size(120, 30)
$form.Controls.Add($btnReset)

$noisePanel = New-Object System.Windows.Forms.Panel
$noisePanel.Name = 'ux-noise-panel'
$noisePanel.Location = New-Object System.Drawing.Point(16, 100)
$noisePanel.Size = New-Object System.Drawing.Size(590, 260)
for ($i = 1; $i -le 24; $i++) {
  $nb = New-Object System.Windows.Forms.Button
  $nb.Name = "noise-btn-$i"
  $nb.Text = "Noise Item $i"
  $nb.AccessibleName = "Noise Item $i"
  $col = ($i - 1) % 4
  $row = [Math]::Floor(($i - 1) / 4)
  $nb.Location = New-Object System.Drawing.Point((8 + $col * 144), (8 + $row * 38))
  $nb.Size = New-Object System.Drawing.Size(134, 28)
  $noisePanel.Controls.Add($nb)
}
$form.Controls.Add($noisePanel)

$script:lastCmdId = 0
$script:savedPath = ''
$script:dialogOpen = $false

$form.Add_Shown({
  $ready = @{
    hwnd = $form.Handle.ToInt64()
    pid = $PID
    title = $Title
  } | ConvertTo-Json -Compress
  [System.IO.File]::WriteAllText($ReadyFile, $ready, [System.Text.UTF8Encoding]::new($false))
})

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 40
$timer.Add_Tick({
  if ([System.IO.File]::Exists($ReadyFile + '.stop')) {
    $timer.Stop()
    $popup = [W7UxInactiveForm]::GetLastActivePopup($form.Handle)
    if ($popup -ne [IntPtr]::Zero -and $popup -ne $form.Handle) {
      [void][W7UxInactiveForm]::PostMessage($popup, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
    }
    $form.Close()
    return
  }
  if (-not [System.IO.File]::Exists($CmdFile)) { return }
  try {
    $raw = [System.IO.File]::ReadAllText($CmdFile, [System.Text.UTF8Encoding]::new($false))
    if (-not $raw.Trim()) { return }
    $cmd = $raw | ConvertFrom-Json
  } catch { return }
  if ($cmd.id -eq $script:lastCmdId) { return }
  $script:lastCmdId = $cmd.id
  if ($cmd.action -eq 'add-button') {
    $dynBtn = New-Object System.Windows.Forms.Button
    $dynBtn.Name = 'ux-dynamic-fresh-btn'
    $dynBtn.Text = 'Fresh Dynamic Button'
    $dynBtn.AccessibleName = 'Fresh Dynamic Button'
    $dynBtn.Location = New-Object System.Drawing.Point(16, 376)
    $dynBtn.Size = New-Object System.Drawing.Size(210, 34)
    $form.Controls.Add($dynBtn)
    $form.Refresh()
  } elseif ($cmd.action -eq 'open-save-dialog') {
    # Acknowledge before opening modal SaveFileDialog so caller can immediately wait via bridge_wait_dialog.
    $preAck = @{ id = $cmd.id; openingDialog = $true } | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText($CmdFile + '.ack', $preAck, [System.Text.UTF8Encoding]::new($false))
    $watchdog = New-Object System.Windows.Forms.Timer
    $watchdog.Interval = 22000
    $watchdog.Add_Tick({
      $watchdog.Stop()
      $popup = [W7UxInactiveForm]::GetLastActivePopup($form.Handle)
      if ($popup -ne [IntPtr]::Zero -and $popup -ne $form.Handle) {
        [void][W7UxInactiveForm]::PostMessage($popup, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
      }
    })
    $watchdog.Start()
    $dlg = New-Object System.Windows.Forms.SaveFileDialog
    $dlg.Title = 'Save Export CSV'
    $dlg.InitialDirectory = $SaveDir
    $dlg.FileName = 'initial-export.csv'
    $dlg.Filter = 'CSV Files (*.csv)|*.csv|All Files (*.*)|*.*'
    $dlg.OverwritePrompt = $false
    $dlg.RestoreDirectory = $true
    $dr = $dlg.ShowDialog($form)
    $watchdog.Stop()
    $watchdog.Dispose()
    if ($dr -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.FileName) {
      $script:savedPath = $dlg.FileName
      $csvBody = "col1,col2" + [char]10 + "1,saved_via_real_32770" + [char]10
      [System.IO.File]::WriteAllText($dlg.FileName, $csvBody, [System.Text.UTF8Encoding]::new($false))
    }
    $dlg.Dispose()
    $doneAck = @{ id = $cmd.id; dialogResult = [string]$dr; savedPath = $script:savedPath } | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText($CmdFile + '.dialog-done', $doneAck, [System.Text.UTF8Encoding]::new($false))
    return
  }
  $ack = @{
    id = $cmd.id
    memoText = $memo.Text
    savedPath = $script:savedPath
  } | ConvertTo-Json -Compress
  [System.IO.File]::WriteAllText($CmdFile + '.ack', $ack, [System.Text.UTF8Encoding]::new($false))
})
$timer.Start()

$null = $form.Handle
[W7UxInactiveForm]::ShowWindow($form.Handle, 4) | Out-Null
[System.Windows.Forms.Application]::Run($form)
$timer.Dispose()
$form.Dispose()
`;

async function launchUxWinForms(dirs, title) {
  const scriptPath = path.join(dirs.root, 'w7-ux-winforms.ps1');
  const readyFile = path.join(dirs.root, 'w7-ux-ready.json');
  const cmdFile = path.join(dirs.root, 'w7-ux-cmd.json');
  await writeFile(scriptPath, '\uFEFF' + WINFORMS_UX_SCRIPT.replace('__WCU_CORE_REFS__', psDotSourceCoreReferences()), 'utf8');
  const proc = spawn(
    POWERSHELL,
    [
      '-NoProfile',
      '-STA',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      scriptPath,
      '-Title',
      title,
      '-ReadyFile',
      readyFile,
      '-CmdFile',
      cmdFile,
      '-SaveDir',
      dirs.allowedSaveDir,
    ],
    { windowsHide: true, stdio: 'ignore' },
  );
  let ready = null;
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (existsSync(readyFile)) {
      const raw = await readFile(readyFile, 'utf8').catch(() => '');
      if (raw.trim()) {
        ready = JSON.parse(raw);
        break;
      }
    }
    await delay(80);
  }
  assert.ok(ready && Number.isInteger(ready.hwnd) && ready.hwnd > 0, 'UX WinForms fixture failed to start');

  let cmdSeq = 0;
  async function sendCmd(payload) {
    const id = ++cmdSeq;
    const ackFile = `${cmdFile}.ack`;
    await writeFile(cmdFile, JSON.stringify({ id, ...payload }), 'utf8');
    const ackDeadline = Date.now() + 8000;
    while (Date.now() < ackDeadline) {
      if (existsSync(ackFile)) {
        const raw = await readFile(ackFile, 'utf8').catch(() => '');
        if (raw.trim()) {
          try {
            const parsed = JSON.parse(raw);
            if (parsed.id === id) return parsed;
          } catch {}
        }
      }
      await delay(40);
    }
    throw new Error(`UX WinForms command timed out: ${JSON.stringify(payload)}`);
  }

  return {
    proc,
    hwnd: ready.hwnd,
    title,
    cmdFile,
    sendCmd,
    stop: () => stopChildProcess(proc, `${readyFile}.stop`),
  };
}

const summary = {};

// ============================================================================
// Section 1: Complex Web Real MCP Stdio (Chromium)
//   - <body contenteditable="true"> write
//   - Portal listbox survival under outline budget
//   - Inner scroll container + position:sticky header avoidance
//   - scroll atTop / atBottom progress
// ============================================================================
{
  const dirs = await createIsolatedDirs('wcu-w7ux-web-');
  let portalSelected = '';
  let innerClickResult = 'NONE';
  let postModalClicked = false;

  const bulkRowsHtml = Array.from(
    { length: 560 },
    (_, i) => `<div class="bulk-row"><p>Bulk filler line number ${i + 1} for outline budget pressure</p></div>`,
  ).join('\n');

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/api/mark') {
      const kind = u.searchParams.get('kind');
      const val = u.searchParams.get('val') ?? '';
      if (kind === 'portal') portalSelected = val;
      if (kind === 'inner') innerClickResult = val;
      if (kind === 'post-modal') postModalClicked = true;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (u.pathname === '/ce-body') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Body ContentEditable</title></head>
        <body id="ce-body" contenteditable="true" style="min-height:240px;padding:24px;">InitialBody</body></html>`);
      return;
    }
    if (u.pathname === '/portal-listbox') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Portal Listbox Budget</title></head>
        <body>
          <header>
            <button id="open-portal" type="button" aria-haspopup="listbox" aria-expanded="false" aria-controls="portal-menu">Open Portal Dropdown</button>
            <span id="portal-out">PORTAL:NONE</span>
          </header>
          <section id="bulk-content">${bulkRowsHtml}</section>
          <script>
            document.getElementById('open-portal').addEventListener('click', (ev) => {
              const btn = ev.currentTarget;
              if (document.getElementById('portal-menu')) return;
              btn.setAttribute('aria-expanded', 'true');
              const box = document.createElement('div');
              box.id = 'portal-menu';
              box.setAttribute('role', 'listbox');
              box.style.cssText = 'position:fixed;top:52px;left:24px;z-index:9999;background:#fff;border:1px solid #333;padding:8px;';
              for (const label of ['PortalOption_Alpha_99', 'PortalOption_Beta_88']) {
                const opt = document.createElement('div');
                opt.setAttribute('role', 'option');
                opt.setAttribute('aria-selected', 'false');
                opt.tabIndex = 0;
                opt.textContent = label;
                opt.style.cssText = 'padding:6px 10px;cursor:pointer;';
                opt.addEventListener('click', () => {
                  opt.setAttribute('aria-selected', 'true');
                  document.getElementById('portal-out').textContent = 'PORTAL:' + label;
                  fetch('/api/mark?kind=portal&val=' + encodeURIComponent(label), { method: 'POST', keepalive: true }).catch(() => {});
                });
                box.appendChild(opt);
              }
              document.body.appendChild(box);
            });
          </script>
        </body></html>`);
      return;
    }
    if (u.pathname === '/sticky-inner') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Sticky Header + Inner Scroll</title>
        <style>
          body { margin: 0; font-family: sans-serif; }
          #sticky-hdr { position: sticky; top: 0; height: 72px; z-index: 1000; background: #1e293b; color: #fff; display: flex; align-items: center; padding: 0 16px; }
          #inner-scroll { height: 220px; overflow-y: auto; border: 1px solid #64748b; margin: 16px; padding: 12px; }
        </style></head>
        <body>
          <header id="sticky-hdr" onclick="document.getElementById('inner-status').textContent='HIT_STICKY_HEADER';fetch('/api/mark?kind=inner&val=HIT_STICKY_HEADER',{method:'POST',keepalive:true})">Sticky Top Bar</header>
          <p id="inner-status">INNER:IDLE</p>
          <div id="inner-scroll" role="region" aria-label="Scrollable List">
            <div style="height: 460px;">Top filler inside inner scroll container</div>
            <button id="inner-action-btn" type="button" onclick="document.getElementById('inner-status').textContent='INNER_CLICKED_OK';fetch('/api/mark?kind=inner&val=INNER_CLICKED_OK',{method:'POST',keepalive:true})">Inner Container Action</button>
            <div style="height: 460px;">Bottom filler inside inner scroll container</div>
          </div>
          <div style="height: 1200px;">Outer page filler</div>
        </body></html>`);
      return;
    }
    if (u.pathname === '/scroll-progress') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Scroll Progress</title></head>
        <body style="margin:0;">
          <div style="height:60px;">TOP_MARKER</div>
          <div style="height:2200px;background:linear-gradient(#f8fafc,#cbd5e1);">LONG_CONTENT</div>
          <div style="height:60px;">BOTTOM_MARKER</div>
        </body></html>`);
      return;
    }
    if (u.pathname === '/after-modal') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>After Modal Resume</title></head>
        <body>
          <button id="post-modal-btn" type="button" onclick="document.getElementById('pm-status').textContent='WRITABLE_AFTER_MODAL';fetch('/api/mark?kind=post-modal',{method:'POST',keepalive:true})">Post Modal Write</button>
          <p id="pm-status">PM:IDLE</p>
        </body></html>`);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;

  const winTitle = `WCU W7UX Fixture ${randomBytes(3).toString('hex')}`;
  let winFixture = null;
  let mcp = null;
  try {
    winFixture = await launchUxWinForms(dirs, winTitle);
    const env = buildIsolatedEnv(dirs);
    await writeActivityScope(dirs.activityFile, { sessionId: 'sess-w7ux-main', turn: 1 });
    mcp = new McpTestClient(process.execPath, [SERVER_ENTRY], { env });
    await mcp.init();

    // --- 1A: <body contenteditable="true"> writing ---
    {
      const tabCe = await openTab(mcp, `${origin}/ce-body`);
      // Click inside editable body to ensure caret focus, then write via type_text
      const clickBody = await mcp.call('windows_computer_use_click', { browserTab: tabCe, x: 80, y: 60 });
      assert.equal(clickBody.isError, undefined, `Clicking <body contenteditable> failed: ${combinedResponseText(clickBody)}`);
      const typeBody = await mcp.call('windows_computer_use_type_text', {
        browserTab: tabCe,
        text: ' 富文本正文BodyCE_OK',
      });
      assert.equal(
        typeBody.isError,
        undefined,
        `type_text on <body contenteditable="true"> MUST NOT fail with BROWSER_NO_FOCUSED_FIELD: ${combinedResponseText(typeBody)}`,
      );
      const afterCe = await mcp.call('windows_computer_use_accessibility_tree', { browserTab: tabCe });
      assert.ok(
        combinedResponseText(afterCe).includes('富文本正文BodyCE_OK'),
        `Expected typed text in <body contenteditable="true">, got: ${combinedResponseText(afterCe).slice(0, 600)}`,
      );
    }

    // --- 1B: Portal listbox dropdown outline survival under >500-line budget ---
    {
      const tabPortal = await openTab(mcp, `${origin}/portal-listbox`);
      const openBtnId = await findBrowserId(mcp, tabPortal, 'Open Portal Dropdown');
      const clickOpen = await mcp.call('windows_computer_use_click', { elementId: openBtnId });
      assert.equal(clickOpen.isError, undefined, `Opening portal dropdown failed: ${combinedResponseText(clickOpen)}`);
      const portalTreeRes = await mcp.call('windows_computer_use_accessibility_tree', { browserTab: tabPortal });
      const portalTreeText = combinedResponseText(portalTreeRes);
      assert.ok(
        portalTreeText.includes('PortalOption_Alpha_99') && portalTreeText.includes('PortalOption_Beta_88'),
        `Portal listbox mounted at end of 560-row body MUST survive outline budget: ${portalTreeText.slice(0, 1200)}`,
      );
      const optId = await findBrowserId(mcp, tabPortal, 'PortalOption_Alpha_99');
      const clickOpt = await mcp.call('windows_computer_use_click', { elementId: optId });
      assert.equal(clickOpt.isError, undefined, `Clicking portal option failed: ${combinedResponseText(clickOpt)}`);
      for (let i = 0; i < 20 && !portalSelected; i++) await delay(50);
      assert.equal(portalSelected, 'PortalOption_Alpha_99');
    }

    // --- 1C: Inner scroll container + position:sticky header avoidance ---
    {
      const tabSticky = await openTab(mcp, `${origin}/sticky-inner`);
      const innerBtnId = await findBrowserId(mcp, tabSticky, 'Inner Container Action');
      const clickInner = await mcp.call('windows_computer_use_click', { elementId: innerBtnId });
      assert.equal(
        clickInner.isError,
        undefined,
        `Clicking button inside inner scrollable container beneath sticky header failed: ${combinedResponseText(clickInner)}`,
      );
      for (let i = 0; i < 20 && innerClickResult === 'NONE'; i++) await delay(50);
      assert.equal(
        innerClickResult,
        'INNER_CLICKED_OK',
        `Expected INNER_CLICKED_OK (not sticky header occlusion/hit), got: ${innerClickResult}`,
      );
    }

    // --- 1D: scroll atTop / atBottom progress ---
    {
      const tabScroll = await openTab(mcp, `${origin}/scroll-progress`);
      const readScrollState = (res) => {
        const d = parsePrimary(res);
        return d?.scroll ?? d?.v7?.coverage?.scroll ?? null;
      };
      const initTree = await mcp.call('windows_computer_use_accessibility_tree', { browserTab: tabScroll });
      const s0 = readScrollState(initTree);
      assert.ok(s0 && typeof s0.atTop === 'boolean' && typeof s0.atBottom === 'boolean', `Expected scroll atTop/atBottom in initial observation: ${JSON.stringify(parsePrimary(initTree))}`);
      assert.equal(s0.atTop, true, `Initial page must report atTop:true, got ${JSON.stringify(s0)}`);
      assert.equal(s0.atBottom, false, `Long page initially must report atBottom:false, got ${JSON.stringify(s0)}`);

      let lastScroll = s0;
      for (let step = 0; step < 6; step++) {
        const scRes = await mcp.call('windows_computer_use_scroll', { browserTab: tabScroll, deltaY: 900 });
        assert.equal(scRes.isError, undefined, `scroll down failed: ${combinedResponseText(scRes)}`);
        const sc = readScrollState(scRes);
        if (sc) lastScroll = sc;
        if (lastScroll?.atBottom === true) break;
      }
      assert.equal(lastScroll?.atBottom, true, `Scrolling to bottom must report atBottom:true, got ${JSON.stringify(lastScroll)}`);
      assert.equal(lastScroll?.atTop, false, `At bottom of long page atTop must be false, got ${JSON.stringify(lastScroll)}`);

      let topScroll = lastScroll;
      for (let step = 0; step < 6; step++) {
        const upRes = await mcp.call('windows_computer_use_scroll', { browserTab: tabScroll, deltaY: -1200 });
        assert.equal(upRes.isError, undefined, `scroll up failed: ${combinedResponseText(upRes)}`);
        const sc = readScrollState(upRes);
        if (sc) topScroll = sc;
        if (topScroll?.atTop === true) break;
      }
      assert.equal(topScroll?.atTop, true, `Scrolling back to top must report atTop:true, got ${JSON.stringify(topScroll)}`);
    }

    summary.section1_complexWeb = {
      passed: true,
      bodyContentEditableWritten: true,
      portalListboxKeptAndClicked: portalSelected,
      stickyInnerContainerClicked: innerClickResult,
      scrollAtTopAtBottomVerified: true,
    };

    // ========================================================================
    // Section 2: Desktop & Vision Real MCP Stdio (Real windows-uia.ps1 + WinForms)
    // ========================================================================
    // Switch to a clean desktop session so Section 1 untrusted web reads do not cross-taint desktop tests.
    await writeActivityScope(dirs.activityFile, { sessionId: 'sess-w7ux-desktop', turn: 1 });

    // --- 2A: Real WinForms snapshot(annotate:"som") (non-zero boxes + 2nd call never overwritten by stale cache) ---
    {
      const snap1Res = await mcp.call('windows_computer_use_snapshot', {
        nativeWindowHandle: winFixture.hwnd,
        annotate: 'som',
        detailLevel: 'compact',
        maxDepth: 6,
      });
      assert.equal(snap1Res.isError, undefined, `1st WinForms snapshot(annotate:som) failed: ${combinedResponseText(snap1Res)}`);
      const snap1 = parsePrimary(snap1Res);
      const som1 = snap1.somBoxes ?? snap1.screenshot?.somBoxes ?? [];
      assert.ok(Array.isArray(som1) && som1.length >= 4, `1st WinForms SoM snapshot must return >= 4 boxes, got ${som1.length}: ${JSON.stringify(snap1).slice(0, 600)}`);
      for (const box of som1) {
        const hasIndex = Number.isInteger(box.index) || Number.isInteger(box.id);
        const rect = box.bounds ?? box.boundingBox;
        assert.ok(hasIndex, `SoM box must expose integer index/id: ${JSON.stringify(box)}`);
        assert.ok(rect && Number.isFinite(rect.width) && rect.width > 0 && Number.isFinite(rect.height) && rect.height > 0, `SoM box must have valid bounds: ${JSON.stringify(box)}`);
      }
      assert.equal(
        som1.some(b => /Account Password|ux-secret-pwd/i.test(String(b.label ?? b.name ?? b.id ?? b.elementId ?? ''))),
        false,
        'SoM boxes MUST exclude password controls',
      );

      // Dynamically mutate WinForms UI by adding a brand-new visible button, then take 2nd snapshot(annotate:"som")!
      await winFixture.sendCmd({ action: 'add-button' });
      const snap2Res = await mcp.call('windows_computer_use_snapshot', {
        nativeWindowHandle: winFixture.hwnd,
        annotate: 'som',
        detailLevel: 'compact',
        maxDepth: 6,
      });
      assert.equal(snap2Res.isError, undefined, `2nd WinForms snapshot(annotate:som) failed: ${combinedResponseText(snap2Res)}`);
      const snap2 = parsePrimary(snap2Res);
      const som2 = snap2.somBoxes ?? snap2.screenshot?.somBoxes ?? [];
      assert.ok(Array.isArray(som2) && som2.length >= 4, `2nd snapshot(annotate:som) must NEVER collapse to 0 boxes from stale cache, got ${som2.length}`);
      const hasFreshBtn =
        som2.some(b => /Fresh Dynamic Button/i.test(String(b.label ?? b.name ?? ''))) ||
        JSON.stringify(snap2.tree ?? '').includes('Fresh Dynamic Button');
      assert.equal(hasFreshBtn, true, '2nd snapshot must reflect freshly added WinForms button rather than stale cached SoM boxes');
      assert.ok(
        som2.some(b => /Fresh Dynamic Button/i.test(String(b.label ?? b.name ?? ''))) || som2.length > som1.length,
        `2nd snapshot somBoxes must include freshly added control (som1=${som1.length}, som2=${som2.length})`,
      );
    }

    // --- 2B: focusQuery outline pruning ---
    {
      const fullRes = await mcp.call('windows_computer_use_accessibility_tree', {
        nativeWindowHandle: winFixture.hwnd,
        detailLevel: 'outline',
        maxDepth: 6,
      });
      assert.equal(fullRes.isError, undefined, `Full outline failed: ${combinedResponseText(fullRes)}`);
      const fullText = combinedResponseText(fullRes);
      assert.ok(fullText.includes('Export Invoice CSV'), 'Full outline must contain target button');

      const focusedRes = await mcp.call('windows_computer_use_accessibility_tree', {
        nativeWindowHandle: winFixture.hwnd,
        detailLevel: 'outline',
        maxDepth: 6,
        focusQuery: 'Export Invoice',
      });
      assert.equal(focusedRes.isError, undefined, `focusQuery outline failed: ${combinedResponseText(focusedRes)}`);
      const focusedText = combinedResponseText(focusedRes);
      assert.ok(focusedText.includes('Export Invoice CSV'), 'focusQuery outline must preserve matched target button');
      assert.ok(
        focusedText.length < fullText.length,
        `focusQuery outline must prune unrelated branches (focused=${focusedText.length} vs full=${fullText.length})`,
      );
    }

    // --- 2C: Desktop set_value + DirtyEditLedger + Form Undo Journal ---
    {
      const findMemo = await mcp.call('windows_computer_use_find', {
        nativeWindowHandle: winFixture.hwnd,
        query: 'Memo Field',
      });
      assert.equal(findMemo.isError, undefined, `find(Memo Field) failed: ${combinedResponseText(findMemo)}`);
      const memoId = parsePrimary(findMemo)?.results?.[0]?.id;
      assert.ok(memoId, `Expected real UIA id for Memo Field: ${combinedResponseText(findMemo)}`);

      const setMemoRes = await mcp.call('windows_computer_use_set_value', {
        nativeWindowHandle: winFixture.hwnd,
        elementId: memoId,
        value: 'DraftV2_Uncommitted',
      });
      assert.equal(setMemoRes.isError, undefined, `Desktop set_value on Memo Field failed: ${combinedResponseText(setMemoRes)}`);
      const memoAck = await winFixture.sendCmd({ action: 'read' });
      assert.equal(memoAck.memoText, 'DraftV2_Uncommitted');

      // StateGraph Form Undo Journal contract: records non-sensitive old value, refuses sensitive plaintext, pops LIFO
      const sg = createStateGraph();
      const undoSid = 'sess-w7ux-undo';
      const recNormal = sg.recordUndoSnapshot(undoSid, {
        lane: 'desktop',
        windowHandle: winFixture.hwnd,
        targetId: memoId,
        fieldLabel: 'Memo Field',
        previousValue: 'DraftV1',
        sensitive: false,
      });
      assert.equal(recNormal.ok, true);
      assert.equal(recNormal.recorded, true);
      assert.equal(recNormal.undoable, true);

      const recSecret = sg.recordUndoSnapshot(undoSid, {
        lane: 'desktop',
        windowHandle: winFixture.hwnd,
        targetId: 'uia:rt:pwd',
        fieldLabel: 'Account Password',
        previousValue: 'SuperSecretPwd123!',
        sensitive: true,
      });
      assert.equal(recSecret.ok, false);
      assert.equal(recSecret.recorded, false);
      assert.equal(recSecret.sensitive, true);
      assert.equal(recSecret.code, 'UNDO_SENSITIVE_FIELD_FORBIDDEN');

      // Popping sensitive sentinel reports non-undoable with zero stored plaintext, then next pop recovers DraftV1
      const popSecret = sg.popUndoSnapshot(undoSid, { lane: 'desktop', windowHandle: winFixture.hwnd });
      assert.equal(popSecret.ok, false);
      assert.equal(popSecret.code, 'UNDO_SENSITIVE_FIELD_FORBIDDEN');
      assert.equal(popSecret.entry?.previousValue, null);
      assert.equal(JSON.stringify(popSecret).includes('SuperSecretPwd123!'), false, 'Undo journal must NEVER store sensitive plaintext');

      const popNormal = sg.popUndoSnapshot(undoSid, { lane: 'desktop', windowHandle: winFixture.hwnd });
      assert.equal(popNormal.ok, true);
      assert.equal(popNormal.undoable, true);
      assert.equal(popNormal.entry?.previousValue, 'DraftV1');

      // DirtyEditLedger contract (zero plaintext storage + unsaved '*' window tracking + commit/save clear)
      const guard = crossLaneGuardMod.createCrossLaneLoopGuard({ stateGraph: sg });
      const ledger =
        typeof crossLaneGuardMod.createDirtyEditLedger === 'function'
          ? crossLaneGuardMod.createDirtyEditLedger()
          : (typeof crossLaneGuardMod.DirtyEditLedger === 'function'
              ? new crossLaneGuardMod.DirtyEditLedger()
              : (guard.dirtyEditLedger ?? null));
      assert.ok(ledger, 'cross-lane-guard.mjs must expose DirtyEditLedger');

      const dlSid = 'sess-w7ux-dirty';
      const pendingBefore = ledger.recordEdit({
        sessionId: dlSid,
        lane: 'desktop',
        windowHandle: winFixture.hwnd,
        elementId: memoId,
        fieldLabel: 'Memo Field',
        title: 'budget.xlsx* - Excel',
        processName: 'EXCEL.EXE',
      });
      assert.ok(pendingBefore, 'DirtyEditLedger must return pending commit summary after dirty edit');
      assert.equal(pendingBefore.uncommittedCount, 1);
      assert.ok(
        Array.isArray(pendingBefore.unsavedWindows) && pendingBefore.unsavedWindows.length === 1,
        `Expected 1 unsaved dirty window tracked, got: ${JSON.stringify(pendingBefore)}`,
      );
      assert.equal(
        JSON.stringify(pendingBefore).includes('DraftV2_Uncommitted'),
        false,
        'DirtyEditLedger MUST store zero field plaintext values',
      );
      const hintBefore = ledger.formatPreStepHint(dlSid);
      assert.ok(typeof hintBefore === 'string' && hintBefore.includes('budget.xlsx*'), `Expected dirty hint mentioning budget.xlsx*, got: ${hintBefore}`);

      ledger.markWindowSaved({ sessionId: dlSid, windowHandle: winFixture.hwnd });
      const pendingAfter = ledger.getPendingCommit(dlSid);
      assert.equal(pendingAfter, null, `DirtyEditLedger must clear completely after markWindowSaved, got: ${JSON.stringify(pendingAfter)}`);
    }

    // --- 2D: Real #32770 bridge_wait_dialog + clearModal immediate browser writability ---
    {
      // Declare explicit user cross-lane scope via host taint-scope.json bridge for this modal relay test.
      await writeActivityScope(dirs.activityFile, { sessionId: 'sess-w7ux-modal', turn: 1 });
      await writeFile(
        path.join(dirs.controlDir, 'taint-scope.json'),
        JSON.stringify({
          version: 1,
          updatedAt: Date.now(),
          sessions: {
            'sess-w7ux-modal': { origins: [origin], domains: [], apps: ['powershell'], turnId: 1 },
          },
        }),
        'utf8',
      );
      // Prepare browser tab to prove immediate writability right after #32770 closes (without list_windows or 120s wait!)
      const tabResume = await openTab(mcp, `${origin}/after-modal`);
      const postModalBtnId = await findBrowserId(mcp, tabResume, 'Post Modal Write');

      // Trigger genuine Win32 #32770 SaveFileDialog on isolated WinForms fixture
      const targetCsv = path.join(dirs.allowedSaveDir, 'real-32770-exported.csv');
      const openDlgAck = await winFixture.sendCmd({ action: 'open-save-dialog' });
      assert.equal(openDlgAck.openingDialog, true);

      // Run real MCP batch bridge_wait_dialog with safe allowedSaveDir path + confirm:true
      const bridgeRes = await mcp.call('windows_computer_use_batch', {
        nativeWindowHandle: winFixture.hwnd,
        timeoutMs: 25000,
        steps: [
          {
            action: 'bridge_wait_dialog',
            arguments: {
              expectedKind: 'file_save',
              path: targetCsv,
              confirm: true,
              timeoutMs: 12000,
            },
          },
        ],
      });
      const bridgeText = combinedResponseText(bridgeRes);
      const bridgeData = parsePrimary(bridgeRes);
      assert.equal(
        bridgeText.includes('Unsupported element id'),
        false,
        `bridge_wait_dialog MUST resolve real uia:rt:... ids, never raw '1148': ${bridgeText}`,
      );
      assert.equal(bridgeRes.isError, undefined, `Real #32770 bridge_wait_dialog failed: ${bridgeText}`);
      assert.equal(bridgeData.ok, true, `Expected bridge_wait_dialog ok:true: ${JSON.stringify(bridgeData)}`);
      assert.equal(bridgeData.steps?.[0]?.pathValidated, true);

      // Confirm file landed on disk via real #32770 SaveFileDialog
      const fileDeadline = Date.now() + 8000;
      while (!existsSync(targetCsv) && Date.now() < fileDeadline) await delay(80);
      assert.equal(existsSync(targetCsv), true, `Expected real #32770 SaveFileDialog to write ${targetCsv}`);
      const savedContent = await readFile(targetCsv, 'utf8');
      assert.ok(savedContent.includes('saved_via_real_32770'));

      // IMMEDIATELY write to browser tab WITHOUT calling list_windows or waiting for 120s modal TTL!
      const resumeClick = await mcp.call('windows_computer_use_click', { elementId: postModalBtnId });
      assert.equal(
        resumeClick.isError,
        undefined,
        `Browser MUST be immediately writable after #32770 clearModal (zero stale BROWSER_OS_DIALOG_OPEN lock): ${combinedResponseText(resumeClick)}`,
      );
      for (let i = 0; i < 20 && !postModalClicked; i++) await delay(50);
      assert.equal(postModalClicked, true, 'Browser write after #32770 modal close must take effect immediately');

      // Unit contract check for ActiveModalRelay.clearModal + WPS Qt overwrite/save dialog classification
      const relay = createActiveModalRelay({ ttlMs: 120000 });
      relay.registerModal({
        browserTab: tabResume,
        browserPid: 4242,
        dialogHandle: 0x7711,
        dialogKind: 'file_save',
        dialogTitle: 'Save As',
        ownerWindowHandle: winFixture.hwnd,
        sessionId: 'sess-w7ux-main',
      });
      assert.equal(relay.checkTabWriteBlocked({ browserTab: tabResume, browserPid: 4242 }).blocked, true);
      const cleared = relay.clearModal({ dialogHandle: 0x7711, browserTab: tabResume, browserPid: 4242 });
      assert.equal(cleared.cleared, true);
      assert.equal(relay.checkTabWriteBlocked({ browserTab: tabResume, browserPid: 4242 }).blocked, false);

      const qtSave = classifyOsDialogWindow(
        { className: 'Qt5QWindowIcon', title: '另存为', processName: 'wps.exe', nativeWindowHandle: 0x8811 },
        [
          { controlType: 'Edit', name: '文件名(N):', automationId: 'fileNameEdit' },
          { controlType: 'Button', name: '保存(S)' },
          { controlType: 'Button', name: '取消' },
        ],
      );
      assert.ok(
        ['file_save', 'confirm_overwrite'].includes(qtSave.kind),
        `Expected WPS Qt5QWindowIcon save dialog recognition, got: ${JSON.stringify(qtSave)}`,
      );
    }

    summary.section2_desktopVisionAndModal = {
      passed: true,
      somNonZeroAndFreshOnSecondSnapshot: true,
      focusQueryPrunedOutline: true,
      dirtyEditLedgerAndUndoJournalVerified: true,
      real32770BridgeAndImmediateBrowserWrite: true,
    };
  } finally {
    await stopMcpClient(mcp);
    await winFixture?.stop();
    await closeServer(server);
    await cleanupDir(dirs.root);
  }
}

// ============================================================================
// Section 3: Offline Turn Report (mcp/turn-report.mjs)
//   - Privacy curtain NEVER hijacks firstAnomalyStep
//   - Empty turn timeline does NOT write a 0-step HTML file to disk
// ============================================================================
{
  // 3A. Privacy curtain step must NOT hijack firstAnomalyStep
  const withCurtainAndRealError = buildOfflineTurnReport({
    sessionId: 'sess-w7ux-report-1',
    turnId: '7',
    calls: [
      { tool: 'snapshot', lane: 'browser', ok: true, v7: { outcome: 'confirmed' } },
      { tool: 'handoff', kind: 'privacy_curtain', privacyCurtain: true, lane: 'bridge' },
      { tool: 'click', lane: 'browser', ok: true, v7: { outcome: 'confirmed' } },
      {
        tool: 'click',
        lane: 'browser',
        ok: false,
        error: 'BROWSER_LOOP_CIRCUIT_BREAKER: repeated click without effect',
        v7: { outcome: 'rejected' },
      },
    ],
  }, { locale: 'zh' });

  assert.equal(
    withCurtainAndRealError.firstAnomalyStep,
    4,
    `Privacy curtain (#2) MUST NOT hijack firstAnomalyStep; expected 4, got ${withCurtainAndRealError.firstAnomalyStep}`,
  );
  assert.equal(withCurtainAndRealError.statusCounts.privacy, 1);
  assert.equal(withCurtainAndRealError.statusCounts.blocked, 1);
  assert.ok(withCurtainAndRealError.html.includes('href="#step-4"'));

  const onlyNormalAndCurtain = buildOfflineTurnReport({
    sessionId: 'sess-w7ux-report-2',
    turnId: '8',
    calls: [
      { tool: 'snapshot', lane: 'browser', ok: true, v7: { outcome: 'confirmed' } },
      { tool: 'handoff', kind: 'privacy_curtain', privacyCurtain: true, lane: 'bridge' },
      { tool: 'click', lane: 'browser', ok: true, v7: { outcome: 'confirmed' } },
    ],
  }, { locale: 'en' });
  assert.equal(
    onlyNormalAndCurtain.firstAnomalyStep,
    null,
    `Turn containing only normal steps + privacy curtain must have firstAnomalyStep === null, got ${onlyNormalAndCurtain.firstAnomalyStep}`,
  );

  // 3B. Empty turn timeline (server-backed POST without calls) MUST NOT write 0-step HTML to disk
  const reportDirs = await createIsolatedDirs('wcu-w7ux-report-');
  const outDir = path.join(reportDirs.root, 'reports-out');
  await mkdir(outDir, { recursive: true });
  const handler = createTurnReportHttpHandler({
    outDir,
    allowedImageDirs: [],
    loadTurnData: async () => null,
  });
  const srv = http.createServer((req, res) => handler(req, res));
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  try {
    const resp = await fetch(`http://127.0.0.1:${srv.address().port}${TURN_REPORT_ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: JSON.stringify({ format: 'html', saveToDisk: true, openAfterSave: false }),
    });
    const payload = await resp.json();
    assert.equal(payload.ok, false, `Empty turn timeline must return ok:false, got: ${JSON.stringify(payload)}`);
    assert.equal(payload.code ?? payload.error, 'EMPTY_TURN_TIMELINE');
    assert.equal(payload.stepCount, 0);
    const writtenFiles = await readdir(outDir);
    assert.deepEqual(writtenFiles, [], `Empty turn timeline MUST write 0 HTML files to disk, found: ${writtenFiles.join(', ')}`);
  } finally {
    await closeServer(srv);
    await cleanupDir(reportDirs.root);
  }

  summary.section3_turnReport = {
    passed: true,
    privacyCurtainDidNotHijackFirstAnomaly: true,
    emptyTimelineWroteZeroFiles: true,
  };
}

// ============================================================================
// Section 4: New Built-in Site Recipes (Wikipedia / PyPI / npm / MDN / Hugging Face)
//            Loading & Cold-Start Recall (0 workflows, 0 notes)
// ============================================================================
{
  const recipeDirs = await createIsolatedDirs('wcu-w7ux-recipes-');
  try {
    const coldEnv = buildIsolatedEnv(recipeDirs);
    const recipeIndex = await loadRecipeIndex({
      builtinDir: BUILTIN_RECIPES_DIR,
      installedDir: path.join(recipeDirs.root, 'recipes', 'installed'),
      overridesDir: path.join(recipeDirs.root, 'recipes', 'overrides'),
      indexFile: path.join(recipeDirs.root, 'recipes', 'index.json'),
    });

    assert.equal(
      Array.isArray(recipeIndex.rejected) ? recipeIndex.rejected.length : 0,
      0,
      `All built-in site recipes must pass strict validation with 0 rejected: ${JSON.stringify(recipeIndex.rejected)}`,
    );

    const recipes = Array.isArray(recipeIndex.recipes) ? recipeIndex.recipes : [];
    const expectedNewSites = [
      { label: 'Wikipedia', pattern: /wikipedia/i, domainRe: /wikipedia\.org/i, query: '查一下 Wikipedia 上的 Transformer 词条' },
      { label: 'PyPI', pattern: /pypi/i, domainRe: /pypi\.org/i, query: '查一下 PyPI 上的 numpy Python 包' },
      { label: 'npm', pattern: /npm/i, domainRe: /npmjs\.com/i, query: '查一下 npm 上的 react 包版本' },
      { label: 'MDN', pattern: /mdn/i, domainRe: /developer\.mozilla\.org/i, query: '查一下 MDN 文档关于 fetch API' },
      { label: 'Hugging Face', pattern: /hugging[-_]?face/i, domainRe: /huggingface\.co/i, query: '查一下 Hugging Face 模型库上的 Qwen 模型' },
    ];

    const loadedSites = [];
    for (const spec of expectedNewSites) {
      const hit = recipes.find(r =>
        spec.pattern.test(String(r.site ?? '')) ||
        (Array.isArray(r.domains) && r.domains.some(d => spec.domainRe.test(String(d)))),
      );
      assert.ok(hit, `Expected new built-in recipe for ${spec.label} in recipes/builtin (loaded: ${recipes.map(r => r.site).join(', ')})`);
      const detail = await getRecipeDetail({
        builtinDir: BUILTIN_RECIPES_DIR,
        installedDir: path.join(recipeDirs.root, 'recipes', 'installed'),
        overridesDir: path.join(recipeDirs.root, 'recipes', 'overrides'),
        indexFile: path.join(recipeDirs.root, 'recipes', 'index.json'),
      }, hit.site);
      assert.ok(detail?.manifest, `Expected readable manifest detail for ${hit.site}`);
      for (const [cmdName, cmdDef] of Object.entries(detail.manifest.commands ?? {})) {
        assert.equal(
          cmdDef?.risk?.readOnly,
          true,
          `Built-in recipe ${hit.site}:${cmdName} MUST remain strictly readOnly:true`,
        );
      }
      loadedSites.push(hit.site);
    }

    // Cold-start recall verification (0 saved workflows, 0 saved notes)
    const learnedIndex = await readOrRebuildLearnedIndex(coldEnv);
    const recipeEntries = (learnedIndex?.entries ?? learnedIndex?.items ?? []).filter(item => item.kind === 'recipe');
    assert.ok(
      recipeEntries.length >= 7,
      `Expected >= 7 built-in recipe entries in learned index (2 original + 5 new), got ${recipeEntries.length}`,
    );

    const coldAssembly = await attachLearnedRecallToAssembly(
      { sections: [] },
      { sessionState: { computerUse: false, browser: true }, globalSettings: { learningMode: 'explicit' }, env: coldEnv },
    );
    const recallSection = coldAssembly?.sections?.find(s => s?.name === 'wincu:learned-recall-hint');
    assert.ok(
      recallSection && typeof recallSection.text === 'string' && recallSection.text.length > 0,
      'Cold-start system prompt assembly (0 workflows, 0 notes) MUST still inject recall guidance when built-in recipes exist',
    );
    assert.match(recallSection.text, /recipe/i, 'Cold-start recall guidance must mention built-in site recipes');

    const recalledSites = [];
    for (const spec of expectedNewSites) {
      const preRes = await applyLearnedRecallPreStep({
        messages: [
          { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: spec.query }] },
        ],
        decision: { kind: 'enter', messages: [] },
        sessionState: { computerUse: false, browser: true },
        globalSettings: { learningMode: 'explicit' },
        sessionId: `sess-cold-recall-${spec.label.toLowerCase().replace(/\s+/g, '-')}`,
        turn: 1,
        env: coldEnv,
      });
      const recallText = (preRes?.messages ?? [])
        .flatMap(m => (Array.isArray(m.content) ? m.content.map(c => String(c?.text ?? '')) : [String(m.content ?? '')]))
        .join('\n');
      assert.ok(
        spec.pattern.test(recallText),
        `Cold-start recall for "${spec.query}" must surface ${spec.label} recipe, got: ${recallText}`,
      );
      assert.equal(
        recallText.includes('/api/recipes'),
        false,
        `Recall pointer MUST NOT instruct model to call inaccessible /api/recipes: ${recallText}`,
      );
      assert.match(
        recallText,
        /batch.*recipe|recipe/i,
        `Recall pointer should guide model to MCP batch recipe tool: ${recallText}`,
      );
      recalledSites.push(spec.label);
    }

    summary.section4_builtinRecipesColdRecall = {
      passed: true,
      loadedSites,
      recalledSites,
    };
  } finally {
    await cleanupDir(recipeDirs.root);
  }
}

console.log(JSON.stringify({ passed: true, suite: 'v7-w7-zero-adapter-ux-e2e', summary }));
