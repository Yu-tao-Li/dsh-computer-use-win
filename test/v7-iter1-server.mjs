// Iteration 1 Wave 2 Server Integration Regression Suite
// Covers all 5 integration groups in mcp/server.mjs & mcp/settings.mjs:
//  Group 1: Benign bidi marks in desktop find, queryDesktopMatches (raw vs sanitized),
//           verifyExpectEffect, and text_appear poll sanitization
//  Group 2: Desktop v7 confirmation signals (stateChanged, windowClosed, popupOpened,
//           openedPopups, inProcessDialogOpened, artifact_saved before summarizeDesktopEffect,
//           modalButtons preservation, Codex C-06 weak evidence, bare focus: non-match,
//           concise close_window / observeAfter descriptions)
//  Group 3: scroll_until & batch ergonomics + strict envelope validation + skip finalObservation
//  Group 4: keypress.thenKeys ceiling (40), 10000ms budget, Win/Meta rejection, Escape+thenKeys Class-A guard
//  Group 5: Cross-lane synergy ($artifact: upload/launch grant re-binding, drag.files expansion +
//           verification:'blocked', tabKey, UTF-8 KnownFolders, resolveNativeDialogAllowedRoots,
//           bridge_wait_dialog relative filename + baseDirectory, check_hwnds modal/pending cleanup,
//           list_windows truncated skip, loop guard resets & recordTransitionMismatch, inverseHint)
import assert from 'node:assert/strict';
import http from 'node:http';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McpTestClient } from './mcp-test-client.mjs';
import { copyExtensionFixture, mockUiaEntry } from './copy-extension-fixture.mjs';
import { TOOL_NAMES, LITE_TOOL_NAMES } from '../mcp/catalog.mjs';
import { buildServerInstructions } from '../mcp/settings.mjs';
import { createArtifactBridge } from '../mcp/artifact-bridge.mjs';
import { mintGrant, signTraceScope } from '../mcp/policy.mjs';
import { pluginDataRoot } from '../mcp/data-paths.mjs';

process.env.NODE_ENV = 'test';
process.env.WCU_TEST_NO_TAKEOVER = '1';

const {
  verifyExpectEffect,
  matchDesktopFindCandidates,
  buildDesktopAfterState,
  summarizeDesktopEffect,
  expandArtifactArgs,
  resolveArtifactAllowedRoots,
  resolveDesktopSaveAllowedRoots,
  resolveNativeDialogAllowedRoots,
  getRecentArtifactsSummary,
  hasInitializedArtifactBridge,
  buildInvalidArgumentsRetryExample,
  getServerStateGraph,
} = await import('../mcp/server.mjs');

const PFX = 'windows_computer_use_';
const PNG_1X1_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';

function parsePrimary(res) {
  assert.ok(Array.isArray(res?.content) && res.content.length >= 1, `expected content, got: ${JSON.stringify(res)}`);
  return JSON.parse(res.content[0].text);
}

function parseErrorV7(res) {
  assert.equal(res.isError, true, `expected isError=true, got: ${JSON.stringify(res)}`);
  assert.ok(Array.isArray(res.content) && res.content.length >= 2, `expected v7 error payload in content[1], got: ${JSON.stringify(res)}`);
  return JSON.parse(res.content[1].text);
}

async function readMockLog(logPath) {
  try {
    const raw = await readFile(logPath, 'utf8');
    return raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(l => JSON.parse(l));
  } catch {
    return [];
  }
}

async function stopClient(client) {
  if (!client?.child) return;
  try { client.child.stdin.end(); } catch {}
  const timer = setTimeout(() => { try { client.child.kill(); } catch {} }, 5000);
  if (client.child.exitCode === null) {
    await new Promise(resolve => client.child.once('exit', resolve));
  }
  clearTimeout(timer);
}

const MOCK_PS1 = `${mockUiaEntry}
Import-Module "$PSHOME/Modules/Microsoft.PowerShell.Utility/Microsoft.PowerShell.Utility.psd1" -ErrorAction Stop
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
$pngBase64 = '${PNG_1X1_BASE64}'

function Read-MockState {
  $p = $env:WCU_MOCK_STATE_FILE
  if ($p -and [System.IO.File]::Exists($p)) {
    try {
      $txt = [System.IO.File]::ReadAllText($p, $utf8NoBom)
      if ($txt.Trim()) { return ($txt | ConvertFrom-Json) }
    } catch {}
  }
  return $null
}

function Append-MockLog($action, $argsObj) {
  $lp = $env:WCU_MOCK_LOG_FILE
  if (-not $lp) { return }
  $entry = @{ action = $action; args = $argsObj; ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() } | ConvertTo-Json -Depth 12 -Compress
  [System.IO.File]::AppendAllText($lp, $entry + [Environment]::NewLine, $utf8NoBom)
}

$script:scrollCalls = 0
$script:findCalls = 0

[Console]::WriteLine((@{ type = 'ready'; protocol = 1; pid = $PID } | ConvertTo-Json -Compress))

while ($null -ne ($line = [Console]::In.ReadLine())) {
  if (-not $line.Trim()) { continue }
  $req = $line | ConvertFrom-Json
  $id = $req.id
  $action = [string]$req.action
  $a = if ($null -ne $req.args) { $req.args } else { @{} }
  $st = Read-MockState
  Append-MockLog $action $a

  if ($action -eq 'health') {
    [Console]::WriteLine((@{ id = $id; ok = $true; platform = 'Windows'; mode = 'persistent'; uiAutomation = $true; sendInput = $true; screenshot = $true; dpiScale = 1 } | ConvertTo-Json -Depth 10 -Compress))
    continue
  }

  if ($action -eq 'list_windows') {
    $winList = New-Object System.Collections.ArrayList
    if ($st -and $null -ne $st.windows) {
      foreach ($w in @($st.windows)) { [void]$winList.Add($w) }
    } else {
      [void]$winList.Add(@{
        name = 'MockApp - Untitled'
        className = 'Notepad'
        processId = 4100
        processName = 'notepad.exe'
        nativeWindowHandle = 101
        boundingBox = @{ x = 0; y = 0; width = 800; height = 600 }
      })
    }
    $out = @{ id = $id; ok = $true; windows = $winList }
    if ($st -and $st.listWindowsTruncated -eq $true) { $out.truncated = $true }
    [Console]::WriteLine(($out | ConvertTo-Json -Depth 20 -Compress))
    continue
  }

  if ($action -eq 'check_hwnds') {
    if ($st -and $null -ne $st.checkHwndsMap) {
      $chkOut = New-Object System.Collections.ArrayList
      foreach ($rh in @($a.hwnds)) {
        $rk = [string]$rh
        $mapped = $st.checkHwndsMap.PSObject.Properties[$rk]
        if ($null -ne $mapped) { [void]$chkOut.Add($mapped.Value) }
        else { [void]$chkOut.Add(@{ hwnd = [int64]$rh; alive = $false; visible = $false; title = '' }) }
      }
      [Console]::WriteLine((@{ id = $id; ok = $true; hwnds = $chkOut; results = $chkOut } | ConvertTo-Json -Depth 12 -Compress))
      continue
    }
    $anyAlive = if ($st -and $null -ne $st.checkHwndsAnyAlive) { [bool]$st.checkHwndsAnyAlive } else { $false }
    [Console]::WriteLine((@{ id = $id; ok = $true; anyAlive = $anyAlive } | ConvertTo-Json -Depth 10 -Compress))
    continue
  }

  if ($action -eq 'release_input') {
    [Console]::WriteLine((@{ id = $id; ok = $true; action = 'release_input'; released = @(); args = $a } | ConvertTo-Json -Depth 10 -Compress))
    continue
  }

  if ($action -eq 'find') {
    $script:findCalls++
    $hitList = New-Object System.Collections.ArrayList
    if ($st -and $null -ne $st.findResults) {
      foreach ($h in @($st.findResults)) { [void]$hitList.Add($h) }
    }
    $out = @{
      id = $id
      ok = $true
      action = 'find'
      results = $hitList
      windowObservation = @{ hwnd = 101; title = 'MockApp - Untitled'; processId = 4100 }
    }
    [Console]::WriteLine(($out | ConvertTo-Json -Depth 20 -Compress))
    continue
  }

  if ($action -eq 'tree' -or $action -eq 'snapshot') {
    $treeHwnd = if ($a.nativeWindowHandle) { [int]$a.nativeWindowHandle } else { 101 }
    $treeByKey = $null
    if ($st -and $null -ne $st.treeByHwnd) {
      $p = $st.treeByHwnd.PSObject.Properties[[string]$treeHwnd]
      if ($null -ne $p) { $treeByKey = $p.Value }
    }
    $treeObj = if ($null -ne $treeByKey) { $treeByKey } elseif ($st -and $null -ne $st.tree) { $st.tree } else {
      @{
        id = 'uia:rt:101:root'
        controlType = 'Window'
        name = 'MockApp - Untitled'
        nativeWindowHandle = 101
        children = @(
          @{ id = 'uia:rt:101:btn1'; controlType = 'Button'; name = 'Apply'; isEnabled = $true }
        )
      }
    }
    $out = @{
      id = $id
      ok = $true
      action = $action
      tree = $treeObj
      windowObservation = @{ hwnd = $treeHwnd; title = 'MockApp - Untitled'; processId = 4100 }
    }
    if ($st -and $null -ne $st.nativeDialog) { $out.nativeDialog = $st.nativeDialog }
    if ($action -eq 'snapshot') { $out.screenshot = @{ mimeType = 'image/png'; data = $pngBase64; width = 1; height = 1 } }
    [Console]::WriteLine(($out | ConvertTo-Json -Depth 20 -Compress))
    continue
  }

  if ($action -eq 'scroll') {
    $script:scrollCalls++
    $pctBefore = if ($st -and $null -ne $st.scrollPctBefore) { [int]$st.scrollPctBefore } else { [Math]::Min(100, ($script:scrollCalls - 1) * 50) }
    $pctAfter = if ($st -and $null -ne $st.scrollPctAfter) { [int]$st.scrollPctAfter } else { [Math]::Min(100, $script:scrollCalls * 50) }
    $scrollHwnd = if ($a.nativeWindowHandle) { [int]$a.nativeWindowHandle } else { 101 }
    [Console]::WriteLine((@{
      id = $id
      ok = $true
      action = 'scroll'
      scrollPercent = @{ before = @(0, $pctBefore); after = @(0, $pctAfter) }
      windowObservation = @{ hwnd = $scrollHwnd; title = 'MockApp - Untitled'; processId = 4100 }
    } | ConvertTo-Json -Depth 12 -Compress))
    continue
  }

  if ($action -eq 'close_window') {
    if ($st -and $st.vetoClose -eq $true) {
      [Console]::WriteLine((@{
        id = $id
        ok = $true
        action = 'close_window'
        closed = $false
        modalDialogDetected = $true
        modalButtons = @('Save', "Don't Save", 'Cancel')
        modalButtonIds = @('uia:rt:101:save', 'uia:rt:101:dontsave', 'uia:rt:101:cancel')
        windowObservation = @{ hwnd = 101; title = 'MockApp - Untitled'; processId = 4100 }
      } | ConvertTo-Json -Depth 12 -Compress))
      continue
    }
    [Console]::WriteLine((@{ id = $id; ok = $true; action = 'close_window'; closed = $true; windowClosed = $true } | ConvertTo-Json -Depth 10 -Compress))
    continue
  }

  if ($action -eq 'launch_app') {
    [Console]::WriteLine((@{
      id = $id
      ok = $true
      action = 'launch_app'
      target = $a.target
      arguments = $a.arguments
      processId = 5500
      observedNewWindows = @(@{ nativeWindowHandle = 505; name = 'Launched App'; processId = 5500; processName = 'notepad.exe' })
    } | ConvertTo-Json -Depth 12 -Compress))
    continue
  }

  if ($action -eq 'wait') {
    $waitMs = if ($a.milliseconds) { [int]$a.milliseconds } else { 500 }
    [Console]::WriteLine((@{ id = $id; ok = $true; action = 'wait'; milliseconds = $waitMs; args = $a } | ConvertTo-Json -Depth 10 -Compress))
    continue
  }

  if ($st -and $st.forceErrorAction -eq $action) {
    [Console]::WriteLine((@{ id = $id; ok = $false; error = 'MOCK_BACKEND_ERROR: forced step error' } | ConvertTo-Json -Depth 10 -Compress))
    continue
  }

  $hwnd = if ($a.nativeWindowHandle) { [int]$a.nativeWindowHandle } else { 101 }
  $title = if ($st -and $st.windowTitle) { [string]$st.windowTitle } else { 'MockApp - Untitled' }
  $res = @{
    id = $id
    ok = $true
    action = $action
    args = $a
    verification = 'sent'
    windowObservation = @{ hwnd = $hwnd; title = $title; processId = 4100 }
  }
  if ($st -and $st.noEffectMode -eq $true) {
    $res.noVisibleEffect = $true
  }
  if ($st -and $st.simulateBatchIntermediateForeground -eq $true -and $a._wcuBatchIntermediate -eq $true) {
    $res.foreground = 'kept in front (batch intermediate step)'
  }
  if ($st -and $st.returnModalButtons -eq $true) {
    $res.modalDialogDetected = $true
    $res.modalButtons = @('Save', "Don't Save", 'Cancel')
    $res.modalButtonIds = @('uia:rt:101:save', 'uia:rt:101:dontsave', 'uia:rt:101:cancel')
  }
  if ($st -and $st.writeSaveFileOnConfirm -and ($action -eq 'click' -or $action -eq 'keypress')) {
    $targetFile = [string]$st.writeSaveFileOnConfirm
    $dirPath = [System.IO.Path]::GetDirectoryName($targetFile)
    if ($dirPath -and -not [System.IO.Directory]::Exists($dirPath)) {
      [System.IO.Directory]::CreateDirectory($dirPath) | Out-Null
    }
    [System.IO.File]::WriteAllText($targetFile, 'saved-by-mock-' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(), $utf8NoBom)
  }
  [Console]::WriteLine(($res | ConvertTo-Json -Depth 20 -Compress))
}
`;

const root = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), 'wcu-iter1-srv-')));
const sandboxAppRoot = path.join(root, 'app');
const results = {};

const httpServer = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
  if (pathname === '/download') {
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': 'attachment; filename="iter1-dl.txt"',
    });
    res.end('iter1-download-content');
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html>
<html>
<head><meta charset="utf-8"><title>Iter1 Browser Fixture</title></head>
<body>
  <a id="dl" href="/download" download="iter1-dl.txt">Download File</a>
  <button id="delayed-btn" onclick="setTimeout(() => { const p = document.createElement('p'); p.textContent = 'DELAYED_READY'; document.body.appendChild(p); }, 180)">Trigger Delayed</button>
  <button id="noop-btn" onclick="void 0">Noop Button</button>
  <div id="scroll-box" style="height:120px;overflow-y:auto;border:1px solid #ccc;">
    ${Array.from({ length: 40 }, (_, i) => `<div style="height:40px">Row ${i + 1}</div>`).join('')}
  </div>
</body>
</html>`);
});

async function createSandbox(label, extraEnv = {}) {
  const dir = path.join(root, label);
  const controlDir = path.join(dir, 'control');
  const allowedDir = path.join(dir, 'allowed');
  const stateFile = path.join(dir, 'mock-state.json');
  const logFile = path.join(dir, 'mock-log.jsonl');
  const activityFile = path.join(controlDir, 'activity.json');
  const handoffFile = path.join(controlDir, 'handoff.json');
  await mkdir(controlDir, { recursive: true });
  await mkdir(allowedDir, { recursive: true });
  await writeFile(stateFile, JSON.stringify({}), 'utf8');
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    WCU_TEST_NO_TAKEOVER: '1',
    WCU_TOOL_MODE: 'full',
    WCU_CONTROL_DIR: controlDir,
    WCU_ACTIVITY_FILE: activityFile,
    WCU_HANDOFF_FILE: handoffFile,
    WCU_ALLOWED_FILE_ROOTS: allowedDir,
    WCU_ARTIFACT_ALLOWED_ROOTS: allowedDir,
    WCU_BROWSER_DOWNLOADS: allowedDir,
    WCU_MOCK_STATE_FILE: stateFile,
    WCU_MOCK_LOG_FILE: logFile,
    ...extraEnv,
  };
  const client = new McpTestClient(process.execPath, [path.join(sandboxAppRoot, 'mcp/server.mjs')], { env });
  await client.init();
  return {
    dir,
    controlDir,
    allowedDir,
    stateFile,
    logFile,
    activityFile,
    handoffFile,
    client,
    setMockState: patch => writeFile(stateFile, JSON.stringify(patch), 'utf8'),
    call: (tool, args = {}) => client.call(PFX + tool, args),
    readLog: () => readMockLog(logFile),
    close: () => stopClient(client),
  };
}

try {
  await mkdir(sandboxAppRoot, { recursive: true });
  await copyExtensionFixture(sandboxAppRoot);
  await cp(new URL('../mcp', import.meta.url), path.join(sandboxAppRoot, 'mcp'), {
    recursive: true,
    filter: src => !/^FILE_(LOG|INDEX|HISTORY)\./.test(path.basename(String(src))) && !String(src).endsWith('.file-log.lock'),
  });
  await mkdir(path.join(sandboxAppRoot, 'scripts'), { recursive: true });
  await writeFile(path.join(sandboxAppRoot, 'scripts/windows-uia.ps1'), MOCK_PS1, 'utf8');

  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  const fixtureUrl = `http://127.0.0.1:${httpServer.address().port}/`;

  // ============================================================================
  // GROUP 1: Unit checks — stripBenignBidiMarks in matchDesktopFindCandidates & verifyExpectEffect
  // ============================================================================
  {
    const candidates = [
      { id: 'uia:1', name: '\u200E2026\u200E年\u200E12\u200E月\u200E13\u200E日', automationId: '\u200Fdate_1', controlType: 'Text' },
      { id: 'uia:2', name: 'Save\u202E', automationId: 'btn_spoof', controlType: 'Button' },
      { id: 'uia:3', name: 'Sa\u202Eve', automationId: 'btn_spoof_mid', controlType: 'Button' },
      { id: 'uia:4', name: 'Save\u061C', automationId: 'btn_save', controlType: 'Button' },
    ];
    // Benign bidi marks stripped on both candidate and query
    const dateHits = matchDesktopFindCandidates(candidates, { name: '2026年12月13日', exact: true });
    assert.deepEqual(dateHits.map(x => x.id), ['uia:1']);
    const queryWithBidiHits = matchDesktopFindCandidates(candidates, { name: '\u200E2026年12月\u200F', exact: false });
    assert.deepEqual(queryWithBidiHits.map(x => x.id), ['uia:1']);
    const aidHits = matchDesktopFindCandidates(candidates, { automationId: 'date_1' });
    assert.deepEqual(aidHits.map(x => x.id), ['uia:1']);

    // Guard: non-empty raw query that strips to empty must NEVER match everything
    assert.deepEqual(matchDesktopFindCandidates(candidates, { name: '\u200E\u200F\u061C' }), []);
    assert.deepEqual(matchDesktopFindCandidates(candidates, { automationId: '\u200E' }), []);

    // Trojan Source \u202E must NOT match exact:"Save" (only benign \u061C matches)
    const exactSave = matchDesktopFindCandidates(candidates, { name: 'Save', exact: true });
    assert.deepEqual(exactSave.map(x => x.id), ['uia:4']);

    // verifyExpectEffect benign bidi marks + Trojan Source rejection + bidi-only fail-closed
    const vAppearOk = verifyExpectEffect(
      { kind: 'text_appear', match: '2026年12月13日' },
      {},
      { text: '\u200E2026\u200E年\u200E12\u200E月\u200E13\u200E日' },
    );
    assert.equal(vAppearOk.verified, true);
    const vAppearTrojan = verifyExpectEffect(
      { kind: 'text_appear', match: 'Save' },
      {},
      { text: 'Sa\u202Eve' },
    );
    assert.equal(vAppearTrojan.verified, false);
    const vAppearBidiOnly = verifyExpectEffect(
      { kind: 'text_appear', match: '\u200E\u200F' },
      {},
      { text: 'anything' },
    );
    assert.equal(vAppearBidiOnly.verified, false);

    const vDisappearStill = verifyExpectEffect(
      { kind: 'text_disappear', match: 'Loading' },
      {},
      { text: '\u200ELoading\u200F...' },
    );
    assert.equal(vDisappearStill.verified, false);
    const vDisappearBidiOnly = verifyExpectEffect(
      { kind: 'text_disappear', match: '\u200E' },
      {},
      { text: 'done' },
    );
    assert.equal(vDisappearBidiOnly.verified, false);

    const vDlgOk = verifyExpectEffect(
      { kind: 'dialog_open', match: '保存' },
      {},
      { dialogOpened: true, dialogTitle: '\u200E保\u200F存文档' },
    );
    assert.equal(vDlgOk.verified, true);
    const vWinOk = verifyExpectEffect(
      { kind: 'window_change', match: '2026年' },
      { title: 'Old' },
      { title: '\u200E2026\u200E年报告' },
    );
    assert.equal(vWinOk.verified, true);

    results.group1Units = 'passed';
  }

  // ============================================================================
  // GROUP 2: Unit checks — desktop v7 confirmation signals, stateChanged, C-06, bare focus:
  // ============================================================================
  {
    // stateChanged === false prevents cross-element prevState.stateAfter false positive!
    const effFalse = summarizeDesktopEffect(
      'click',
      { ok: true, stateChanged: false, stateAfter: { isSelected: true } },
      { windowHandle: 101, title: 'App', stateAfter: { isSelected: false } },
      { windowHandle: 101, title: 'App', stateAfter: { isSelected: true } },
      null,
      null,
    );
    assert.equal(effFalse.changed, undefined, 'stateChanged:false must NOT confirm via cross-element prevState.stateAfter');

    // stateChanged === true immediately confirms as strong evidence
    const effTrue = summarizeDesktopEffect(
      'click',
      { ok: true, stateChanged: true },
      {},
      { windowHandle: 101, title: 'App' },
      null,
      null,
    );
    assert.equal(effTrue.changed, true);
    assert.ok(effTrue.evidence?.includes('state_after_changed'));

    // Extended strong regex matches toggleState/isSelected/expandCollapseState transitions
    for (const summary of [
      'toggleState: Off -> On',
      'isSelected: False -> True',
      'expandCollapseState: Collapsed -> Expanded',
    ]) {
      const eff = summarizeDesktopEffect('click', { ok: true, changesSummary: summary }, null, null, null, null);
      assert.equal(eff.changed, true, `must confirm on changesSummary "${summary}"`);
    }

    // NEVER match bare focus:
    const bareFocus = summarizeDesktopEffect('click', { ok: true, changesSummary: 'focus: Button1' }, null, null, null, null);
    assert.equal(bareFocus.changed, undefined, 'bare focus: must NEVER confirm');

    // Structured W1 fields survive 200-char changesSummary truncation
    const effWinClosed = summarizeDesktopEffect('click', { ok: true, windowClosed: true }, null, null, null, null);
    assert.equal(effWinClosed.changed, true);
    assert.ok(effWinClosed.evidence?.includes('window_closed'));
    assert.equal(buildDesktopAfterState({ windowClosed: true }, {}, 101).windowClosed, true);

    const effPopup = summarizeDesktopEffect('click', { ok: true, popupOpened: true }, null, null, null, null);
    assert.equal(effPopup.changed, true);
    assert.ok(effPopup.evidence?.includes('popup_opened'));

    const effOpenedPopups = summarizeDesktopEffect('click', { ok: true, openedPopups: [{ name: 'Menu' }] }, null, null, null, null);
    assert.equal(effOpenedPopups.changed, true);
    assert.ok(effOpenedPopups.evidence?.includes('popup_opened'));

    const effInProc = summarizeDesktopEffect('click', { ok: true, inProcessDialogOpened: { title: 'Save?' } }, null, null, null, null);
    assert.equal(effInProc.changed, true);
    assert.ok(effInProc.evidence?.includes('in_process_dialog_opened'));

    const effArtReg = summarizeDesktopEffect('click', { ok: true, registeredArtifact: { id: 'art_11223344' } }, null, null, null, null);
    assert.equal(effArtReg.changed, true);
    assert.ok(effArtReg.evidence?.includes('artifact_saved'));

    const effArtRev = summarizeDesktopEffect('keypress', { ok: true, reverifiedArtifact: { id: 'art_11223344' } }, null, null, null, null);
    assert.equal(effArtRev.changed, true);
    assert.ok(effArtRev.evidence?.includes('artifact_saved'));

    // Codex C-06 invariant: weak signals MUST remain changed:undefined, weakEvidenceOnly:true
    for (const weakRes of [
      { ok: true, textOrCaretChanged: true },
      { ok: true, clipboardSeqChanged: true },
      { ok: true, actionDiff: { changed: true, diffRatio: 0.05 } },
    ]) {
      const wEff = summarizeDesktopEffect('click', weakRes, null, null, null, null);
      assert.equal(wEff.changed, undefined, `Codex C-06 weak signal must stay changed:undefined: ${JSON.stringify(weakRes)}`);
      assert.equal(wEff.weakEvidenceOnly, true);
    }

    // settings.mjs concise observeAfter guidance
    const instr = buildServerInstructions({ computerUseEnabled: true, browserEnabled: true }, TOOL_NAMES);
    assert.match(instr, /observeAfter/, 'buildServerInstructions should concisely mention observeAfter');

    results.group2Units = 'passed';
  }

  // ============================================================================
  // GROUP 5: Unit checks — KnownFolders UTF-8, resolveNativeDialogAllowedRoots, drag.files, verification:'blocked'
  // ============================================================================
  {
    const nonAsciiDesktop = 'D:\\桌面';
    const nonAsciiDownloads = 'D:\\下载';
    const fakePsQuery = () => JSON.stringify({
      downloads: [nonAsciiDownloads],
      documents: ['D:\\文档'],
      desktop: [nonAsciiDesktop],
      pictures: ['D:\\图片'],
    });
    const artRoots = resolveArtifactAllowedRoots({}, { psQuery: fakePsQuery, bypassCache: true });
    assert.ok(artRoots.includes(nonAsciiDownloads), `expected UTF-8 KnownFolder Downloads in ${JSON.stringify(artRoots)}`);
    const saveRoots = resolveDesktopSaveAllowedRoots({}, { psQuery: fakePsQuery, bypassCache: true });
    assert.ok(saveRoots.includes(nonAsciiDesktop), `expected UTF-8 KnownFolder Desktop in ${JSON.stringify(saveRoots)}`);

    // resolveNativeDialogAllowedRoots alignment
    assert.equal(resolveNativeDialogAllowedRoots({}), undefined, 'unconfigured env keeps native dialog roots undefined');
    const customDl = path.join(root, 'custom-browser-dl');
    const alignedRoots = resolveNativeDialogAllowedRoots({
      WCU_ALLOWED_FILE_ROOTS: path.join(root, 'only-allowed'),
      WCU_BROWSER_DOWNLOADS: customDl,
      WCU_DATA_DIR: path.join(root, 'pdata'),
    });
    assert.ok(Array.isArray(alignedRoots));
    assert.ok(alignedRoots.includes(customDl), 'aligned native dialog roots must include WCU_BROWSER_DOWNLOADS');
    assert.ok(
      alignedRoots.includes(path.join(pluginDataRoot({ WCU_DATA_DIR: path.join(root, 'pdata') }), 'downloads')),
      'aligned native dialog roots must include pluginDataRoot/downloads',
    );

    // expandArtifactArgs on drag.files (string & array) + verification:'blocked' on refusal
    const dragCtrl = path.join(root, 'drag-unit-ctrl');
    const dragAllowed = path.join(root, 'drag-unit-allowed');
    await mkdir(dragCtrl, { recursive: true });
    await mkdir(dragAllowed, { recursive: true });
    const dragFile = path.join(dragAllowed, 'drop-sample.txt');
    await writeFile(dragFile, 'drag-file-payload', 'utf8');

    const prevCtrl = process.env.WCU_CONTROL_DIR;
    const prevArtRoots = process.env.WCU_ARTIFACT_ALLOWED_ROOTS;
    process.env.WCU_CONTROL_DIR = dragCtrl;
    process.env.WCU_ARTIFACT_ALLOWED_ROOTS = dragAllowed;
    try {
      const bridge = createArtifactBridge({ controlDir: dragCtrl, allowedRoots: [dragAllowed] });
      const reg = bridge.registerArtifact({
        filePath: dragFile,
        sourceLane: 'browser_cdp',
        origin: 'http://127.0.0.1',
        tabKey: 't1drag',
        sessionId: 'sess_drag_unit',
        allowedRoots: [dragAllowed],
      });
      const reqArr = { traceScope: { sessionId: 'sess_drag_unit', turn: 1 } };
      const expandedArr = expandArtifactArgs('drag', { files: [`$artifact:${reg.id}`, dragFile] }, reqArr);
      assert.equal(expandedArr.files[0], reg.path);
      assert.equal(expandedArr.files[1], dragFile);
      assert.equal(reqArr._resolvedArtifacts.length, 1);

      const reqStr = { traceScope: { sessionId: 'sess_drag_unit', turn: 1 } };
      const expandedStr = expandArtifactArgs('drag', { files: `$artifact:${reg.id}` }, reqStr);
      assert.equal(expandedStr.files, reg.path);

      // Invalid/missing artifact ref must emit verification:'blocked' -> dispatch:'not_sent', outcome:'rejected'
      let caughtRefusal = null;
      try {
        expandArtifactArgs('drag', { files: ['$artifact:art_deadbeef'] }, reqArr);
      } catch (err) {
        caughtRefusal = err;
      }
      assert.ok(caughtRefusal, 'missing $artifact ref must throw');
      assert.equal(caughtRefusal.v7?.dispatch, 'not_sent', 'pre-dispatch artifact refusal must report dispatch:not_sent');
      assert.equal(caughtRefusal.v7?.outcome, 'rejected', 'pre-dispatch artifact refusal must report outcome:rejected');
    } finally {
      if (prevCtrl === undefined) delete process.env.WCU_CONTROL_DIR; else process.env.WCU_CONTROL_DIR = prevCtrl;
      if (prevArtRoots === undefined) delete process.env.WCU_ARTIFACT_ALLOWED_ROOTS; else process.env.WCU_ARTIFACT_ALLOWED_ROOTS = prevArtRoots;
    }

    results.group5Units = 'passed';
  }

  // ============================================================================
  // SANDBOX 1: Groups 1, 2, 3, 4 Live MCP End-to-End Integration
  // ============================================================================
  {
    const sb = await createSandbox('sb-desktop-e2e');
    try {
      // Tool count invariant & close_window concise description check
      const listedTools = (await sb.client.request('tools/list', {})).tools;
      assert.equal(listedTools.length, TOOL_NAMES.length, 'must keep exact 26 persistent MCP tools');
      const closeTool = listedTools.find(t => t.name === PFX + 'close_window');
      assert.match(closeTool.description, /modalButtons|veto/i, 'close_window description should mention modalButtons / veto');

      // Group 1 live: queryDesktopMatches raw matching blocks Trojan Source \u202E, allows benign \u200E
      await sb.setMockState({
        findResults: [
          { id: 'uia:rt:101:date', name: '\u200E2026\u200E年\u200E12\u200E月\u200E13\u200E日', controlType: 'Text' },
          { id: 'uia:rt:101:spoof', name: 'Save\u202E', controlType: 'Button' },
          { id: 'uia:rt:101:m2', name: '\u200E2月\u200E', controlType: 'Button' },
          { id: 'uia:rt:101:m12', name: '12月', controlType: 'Button' },
        ],
      });
      const bidiOkBatch = parsePrimary(await sb.call('batch', {
        nativeWindowHandle: 101,
        finalObservation: 'none',
        steps: [
          { action: 'click', target: { name: '2026年12月13日', exact: true } },
          { action: 'click', target: { name: '2月' } }, // unique exact-name convergence with benign \u200E
        ],
      }));
      assert.equal(bidiOkBatch.ok, true, `benign bidi desktop target must succeed: ${JSON.stringify(bidiOkBatch)}`);
      assert.equal(bidiOkBatch.completed, 2);
      assert.equal(bidiOkBatch.steps[0].resolvedTarget?.id, 'uia:rt:101:date');
      assert.equal(bidiOkBatch.steps[0].resolvedTarget?.name, '2026年12月13日', 'returned entry must be sanitized');
      assert.equal(bidiOkBatch.steps[1].resolvedTarget?.id, 'uia:rt:101:m2');

      const trojanExactBatch = parsePrimary(await sb.call('batch', {
        nativeWindowHandle: 101,
        finalObservation: 'none',
        steps: [{ action: 'click', target: { name: 'Save', exact: true } }],
      }));
      assert.equal(trojanExactBatch.ok, false, 'Trojan Source \\u202E must NOT penetrate exact:true');
      assert.equal(trojanExactBatch.stopReason, 'notFound');

      // Group 1 live: backendText text_appear poll sanitizes found results (Unicode Tag steganography stripped)
      const tagStego = 'Normal' + String.fromCodePoint(0xE0049, 0xE004E, 0xE004A) + '\u202E';
      await sb.setMockState({
        findResults: [{ id: 'uia:rt:101:t1', name: tagStego, value: '' }],
      });
      const pollSanRes = parsePrimary(await sb.call('click', {
        nativeWindowHandle: 101,
        elementId: 'uia:rt:101:btn1',
        expectEffect: { kind: 'text_appear', match: 'NEVER_MATCHES', timeoutMs: 250 },
      }));
      assert.equal(pollSanRes.v7?.reason, 'transition_mismatch');
      const sampleStr = String(pollSanRes.v7?.transitionDiff?.observed?.sample ?? '');
      assert.ok(!sampleStr.includes('\u202E') && !sampleStr.includes(String.fromCodePoint(0xE0049)), 'text_appear poll sample must be sanitized');
      // Also verify Group 5 recordTransitionMismatch attached recovery metadata!
      assert.equal(pollSanRes.v7?.recovery?.transitionMismatch, true, 'desktop transition_mismatch must invoke recordTransitionMismatch');
      assert.ok(pollSanRes.v7?.recovery?.escalationLadder && typeof pollSanRes.v7.recovery.escalationLadder === 'object');

      // Group 2 live: close_window vetoed by unsaved prompt preserves modalButtons (standalone + batch)
      await sb.setMockState({ vetoClose: true });
      const vetoStandalone = parsePrimary(await sb.call('close_window', { nativeWindowHandle: 101 }));
      assert.equal(vetoStandalone.closed, false);
      assert.equal(vetoStandalone.modalDialogDetected, true);
      assert.deepEqual(vetoStandalone.modalButtons, ['Save', "Don't Save", 'Cancel']);
      assert.equal(vetoStandalone.v7?.outcome, 'confirmed');
      // Even a confirmed WM_CLOSE receipt does not certify a complete UIA button scan.
      assert.match(vetoStandalone.verificationNote, /modalButtons list may be incomplete.*find in the current dialog.*Do not repeat close_window/);
      await sb.setMockState({ returnModalButtons: true });
      const vetoBatch = parsePrimary(await sb.call('batch', {
        nativeWindowHandle: 101,
        finalObservation: 'none',
        steps: [{ action: 'keypress', arguments: { keys: ['alt', 'f4'] } }],
      }));
      assert.deepEqual(vetoBatch.steps[0].modalButtons, ['Save', "Don't Save", 'Cancel']);

      // Group 2 live: Save-As artifact registration runs BEFORE summarizeDesktopEffect -> v7.evidence includes 'artifact_saved'
      const saveFilePath = path.join(sb.allowedDir, 'g2-save-proof.txt');
      await sb.setMockState({
        windows: [
          { name: 'MockApp - Untitled', className: 'Notepad', processId: 4100, processName: 'notepad.exe', nativeWindowHandle: 101 },
          {
            name: 'Save As',
            className: '#32770',
            processId: 4100,
            processName: 'notepad.exe',
            nativeWindowHandle: 202,
            dialogMeta: { kind: 'file_save', ownerHwnd: 101, currentDirectory: sb.allowedDir },
            children: [
              { id: '1001', controlType: 'Edit', name: 'File name:' },
              { id: '1', controlType: 'Button', name: 'Save' },
            ],
          },
        ],
        writeSaveFileOnConfirm: saveFilePath,
      });
      await sb.call('list_windows', {});
      await sb.call('set_value', { nativeWindowHandle: 202, elementId: 'uia:rt:202:edit', value: saveFilePath });
      const confirmSave = parsePrimary(await sb.call('keypress', { nativeWindowHandle: 202, keys: ['Enter'] }));
      assert.ok(confirmSave.registeredArtifact?.id, 'Save As confirm must register artifact');
      assert.equal(confirmSave.v7?.outcome, 'confirmed', 'Save As confirm must confirm v7 outcome via artifact_saved');
      assert.ok(confirmSave.v7?.evidence?.includes('artifact_saved'), `expected artifact_saved in v7.evidence, got ${JSON.stringify(confirmSave.v7?.evidence)}`);

      // Group 3 live: scroll_until ergonomics, wait ergonomics, strict envelope validation, skip finalObservation
      await sb.setMockState({
        windows: [
          { name: 'MockApp - Untitled', className: 'Notepad', processId: 4100, processName: 'notepad.exe', nativeWindowHandle: 101 },
        ],
        findResults: [{ id: 'uia:rt:101:row9', name: 'TargetRow', controlType: 'ListItem' }],
      });
      // stopAtBottom: true omitting find scrolls to bottom cleanly
      const scrollToBottomRes = parsePrimary(await sb.call('batch', {
        nativeWindowHandle: 101,
        finalObservation: 'none',
        steps: [
          { action: 'scroll_until', stopAtBottom: true, maxScrolls: 4, arguments: { elementId: 'uia:rt:101:list' } },
          { action: 'scroll_until', find: 'TargetRow', maxScrolls: 3 },
          { action: 'scroll_until', arguments: { find: { query: 'TargetRow' }, maxScrolls: 3 } },
          { action: 'wait' }, // omitted arguments defaults to 500ms
          { action: 'wait', arguments: { nativeWindowHandle: 101, milliseconds: 10 } }, // matching echoed native target stripped
        ],
      }));
      assert.equal(scrollToBottomRes.ok, true, `Group 3 ergonomics batch failed: ${JSON.stringify(scrollToBottomRes)}`);
      assert.equal(scrollToBottomRes.completed, 5);
      assert.equal(scrollToBottomRes.steps[0].atBottom, true);

      // Strict envelope & conflict rejections
      const badBatches = [
        // scroll_until omitting find without stopAtBottom:true
        { nativeWindowHandle: 101, steps: [{ action: 'scroll_until', maxScrolls: 3 }] },
        { nativeWindowHandle: 101, steps: [{ action: 'scroll_until', stopAtBottom: false, maxScrolls: 3 }] },
        // scroll_until conflicting aliases
        { nativeWindowHandle: 101, steps: [{ action: 'scroll_until', containerElementId: 'uia:a', arguments: { elementId: 'uia:b', find: 'X' } }] },
        { nativeWindowHandle: 101, steps: [{ action: 'scroll_until', arguments: { find: { text: 'A', query: 'B' } } }] },
        // scroll_until non-integer / out-of-range maxScrolls
        { nativeWindowHandle: 101, steps: [{ action: 'scroll_until', arguments: { find: 'X', maxScrolls: 0 } }] },
        { nativeWindowHandle: 101, steps: [{ action: 'scroll_until', arguments: { find: 'X', maxScrolls: 16 } }] },
        { nativeWindowHandle: 101, steps: [{ action: 'scroll_until', arguments: { find: 'X', maxScrolls: 2.5 } }] },
        // desktop wait mismatched nativeWindowHandle
        { nativeWindowHandle: 101, steps: [{ action: 'wait', arguments: { nativeWindowHandle: 999, milliseconds: 10 } }] },
        // backtrack property on non-backtrack step
        { nativeWindowHandle: 101, steps: [{ action: 'click', arguments: { elementId: 'uia:1' }, backtrack: { steps: 1 } }] },
        // expectEffect / saveTabAs on scroll_until, backtrack, bridge_wait_dialog
        { nativeWindowHandle: 101, steps: [{ action: 'scroll_until', find: 'X', expectEffect: { kind: 'same_page_update' } }] },
        { nativeWindowHandle: 101, steps: [{ action: 'backtrack', backtrack: { steps: 1 }, expectEffect: { kind: 'same_page_update' } }] },
        { nativeWindowHandle: 101, steps: [{ action: 'bridge_wait_dialog', arguments: { timeoutMs: 200 }, expectEffect: { kind: 'dialog_close' } }] },
        // duplicate keys in backtrack (step.backtrack + step.arguments)
        { nativeWindowHandle: 101, steps: [{ action: 'backtrack', backtrack: { steps: 1 }, arguments: { steps: 2 } }] },
        // duplicate saveTabAs in step and arguments
        { browserTab: 't1abc', steps: [{ action: 'click', saveTabAs: 'a', arguments: { elementId: 't1abc:1', saveTabAs: 'b' } }] },
        // saveTabAs on scroll_until
        { browserTab: 't1abc', steps: [{ action: 'scroll_until', find: 'X', saveTabAs: 'tabx' }] },
        // browser batchLocator conflicting name/text & role/controlType
        { browserTab: 't1abc', steps: [{ action: 'click', target: { text: 'Save', name: 'Cancel' } }] },
        { browserTab: 't1abc', steps: [{ action: 'click', target: { controlType: 'button', role: 'link' } }] },
        // browser scroll_until conflicting rowKey/rowId
        { browserTab: 't1abc', steps: [{ action: 'scroll_until', arguments: { find: { rowKey: 'row-1', rowId: 'row-2' } } }] },
        // browser batchExpectation target + query conflict
        { browserTab: 't1abc', steps: [{ action: 'expect', arguments: { target: { text: 'OK' }, query: 'OK' } }] },
      ];
      for (const bad of badBatches) {
        const res = await sb.call('batch', bad);
        assert.equal(res.isError, true, `expected INVALID_ARGUMENTS for ${JSON.stringify(bad)}`);
        assert.match(res.content[0].text, /INVALID_ARGUMENTS/, `expected INVALID_ARGUMENTS for ${JSON.stringify(bad)}, got ${res.content[0].text}`);
      }

      // Skip finalObservation when completed === 0 && stopReason === 'error'
      await sb.setMockState({ forceErrorAction: 'click' });
      const logBeforeErrBatch = (await sb.readLog()).length;
      const firstStepErrRes = await sb.call('batch', {
        nativeWindowHandle: 101,
        finalObservation: 'auto',
        steps: [{ action: 'click', arguments: { elementId: 'uia:rt:101:btn1' } }],
      });
      assert.equal(firstStepErrRes.isError, true);
      const firstStepErrData = parsePrimary(firstStepErrRes);
      assert.equal(firstStepErrData.completed, 0);
      assert.equal(firstStepErrData.stopReason, 'error');
      assert.equal(firstStepErrRes.content.filter(b => b.text === 'Final observation:').length, 0, 'must skip finalObservation on first-step error');
      const errBatchActions = (await sb.readLog()).slice(logBeforeErrBatch).map(e => e.action);
      assert.ok(!errBatchActions.includes('tree'), `must not invoke extra tree observation after first-step error, got ${JSON.stringify(errBatchActions)}`);

      // Group 4 live: thenKeys ceiling 40 + interval budget + Win/Meta + Escape+thenKeys Class-A modal block
      await sb.setMockState({});
      const fortyKeys = await sb.call('keypress', {
        nativeWindowHandle: 101,
        keys: ['a'],
        thenKeys: Array.from({ length: 40 }, () => ['b']),
        intervalMs: 60,
      });
      assert.notEqual(fortyKeys.isError, true, `40 thenKeys at 60ms (2400ms <= 10000ms) must succeed: ${fortyKeys.content?.[0]?.text}`);

      const overBudget = await sb.call('keypress', {
        nativeWindowHandle: 101,
        keys: ['a'],
        thenKeys: Array.from({ length: 21 }, () => ['b']),
        intervalMs: 500,
      });
      assert.equal(overBudget.isError, true);
      assert.match(overBudget.content[0].text, /INVALID_ARGUMENTS.*10000ms/);

      for (const badMod of ['win', 'windows', 'lwin', 'rwin', 'cmd', 'meta']) {
        const modRes = await sb.call('keypress', {
          nativeWindowHandle: 101,
          keys: ['a'],
          thenKeys: [[badMod, 'r']],
        });
        assert.equal(modRes.isError, true, `thenKeys with ${badMod} must be rejected`);
        assert.match(modRes.content[0].text, /INVALID_ARGUMENTS/);
      }

      // Escape + thenKeys on Class-A confirm_overwrite modal MUST be blocked by handoff (never pass through!)
      await sb.setMockState({
        windows: [
          { name: 'MockApp - Untitled', className: 'Notepad', processId: 4100, processName: 'notepad.exe', nativeWindowHandle: 101 },
          {
            name: 'Confirm Save As',
            className: '#32770',
            processId: 4100,
            processName: 'notepad.exe',
            nativeWindowHandle: 303,
            dialogMeta: { kind: 'confirm_overwrite', ownerHwnd: 101 },
            children: [
              { id: 'CommandButton_6', controlType: 'Button', name: 'Yes' },
              { id: 'CommandButton_7', controlType: 'Button', name: 'No' },
            ],
          },
        ],
      });
      await sb.call('list_windows', {});
      const escSmuggleRaw = await sb.call('keypress', {
        nativeWindowHandle: 303,
        keys: ['Escape'],
        thenKeys: [['Enter']],
      });
      assert.equal(escSmuggleRaw.isError, true, 'Escape + thenKeys must be blocked by Class-A modal guard');
      const escSmuggle = parsePrimary(escSmuggleRaw);
      assert.equal(escSmuggle.code, 'WORKFLOW_HANDOFF_REQUIRED', 'Escape + thenKeys must trigger Class-A handoff');
      assert.equal(escSmuggle.verification, 'blocked');
      // Bare Escape (no thenKeys) still passes through safely
      const bareEsc = await sb.call('keypress', {
        nativeWindowHandle: 303,
        keys: ['Escape'],
      });
      assert.notEqual(bareEsc.isError, true, `bare Escape without thenKeys must remain allowed: ${bareEsc.content?.[0]?.text}`);

      // Group 5 live: bridge_wait_dialog relative filename resolves via baseDirectory (including tree fallback!)
      const relSavePath = path.join(sb.allowedDir, 'rel-doc.txt');
      await sb.setMockState({
        windows: [
          { name: 'MockApp - Untitled', className: 'Notepad', processId: 4100, processName: 'notepad.exe', nativeWindowHandle: 101 },
          {
            name: 'Save As',
            className: '#32770',
            processId: 4100,
            processName: 'notepad.exe',
            nativeWindowHandle: 404,
            // Intentionally omit dialogMeta.currentDirectory to also prove tree-scan baseDirectory fallback!
            dialogMeta: { kind: 'file_save', ownerHwnd: 101 },
          },
        ],
        nativeDialog: {
          currentDirectory: sb.allowedDir,
          controls: {
            fileNameInput: { elementId: 'uia:rt:404:fn' },
            confirmButton: { elementId: 'uia:rt:404:save' },
          },
        },
        writeSaveFileOnConfirm: relSavePath,
      });
      const relBridgeRes = parsePrimary(await sb.call('batch', {
        nativeWindowHandle: 101,
        finalObservation: 'none',
        steps: [
          { action: 'bridge_wait_dialog', arguments: { expectedKind: 'file_save', path: 'rel-doc.txt', confirm: true, timeoutMs: 1000 } },
        ],
      }));
      assert.equal(relBridgeRes.ok, true, `bridge_wait_dialog relative filename must resolve with baseDirectory: ${JSON.stringify(relBridgeRes)}`);
      assert.equal(relBridgeRes.steps[0].pathValidated, true);
      assert.ok(relBridgeRes.steps[0].registeredArtifact?.id, 'relative filename save must register artifact');

      // bridge_wait_dialog relative filename without ANY baseDirectory MUST fail closed (NATIVE_DIALOG_PATH_DENIED)
      await sb.setMockState({
        windows: [
          { name: 'MockApp - Untitled', className: 'Notepad', processId: 4100, processName: 'notepad.exe', nativeWindowHandle: 101 },
          { name: 'Save As', className: '#32770', processId: 4100, processName: 'notepad.exe', nativeWindowHandle: 405, dialogMeta: { kind: 'file_save', ownerHwnd: 101 } },
        ],
      });
      const relNoBase = parsePrimary(await sb.call('batch', {
        nativeWindowHandle: 101,
        finalObservation: 'none',
        steps: [
          { action: 'bridge_wait_dialog', arguments: { dialogHandle: 405, expectedKind: 'file_save', path: 'no-base.txt', confirm: true, timeoutMs: 500 } },
        ],
      }));
      assert.equal(relNoBase.ok, false);
      assert.match(relNoBase.steps[0].error, /WCU_NATIVE_DIALOG_PATH_DENIED/);

      // Group 5 live: list_windows truncated skips reconcileLiveWindows removal (keeps active modal registered!)
      await sb.setMockState({
        windows: [
          { name: 'MockApp - Untitled', className: 'Notepad', processId: 4100, processName: 'notepad.exe', nativeWindowHandle: 101 },
          {
            name: 'Confirm Save As',
            className: '#32770',
            processId: 4100,
            processName: 'notepad.exe',
            nativeWindowHandle: 455,
            dialogMeta: { kind: 'confirm_overwrite', ownerHwnd: 101 },
          },
        ],
      });
      await sb.call('list_windows', {});
      // Now simulate truncated list_windows omitting HWND 455 -> modal 455 must STAY active!
      await sb.setMockState({
        listWindowsTruncated: true,
        windows: [
          { name: 'MockApp - Untitled', className: 'Notepad', processId: 4100, processName: 'notepad.exe', nativeWindowHandle: 101 },
        ],
      });
      await sb.call('list_windows', {});
      const stillBlockedRaw = await sb.call('click', { nativeWindowHandle: 455, elementId: 'uia:rt:455:yes' });
      assert.equal(stillBlockedRaw.isError, true, 'truncated list_windows must NOT evict active modal 455');
      const stillBlocked = parsePrimary(stillBlockedRaw);
      assert.equal(stillBlocked.code, 'WORKFLOW_HANDOFF_REQUIRED', 'active modal 455 must remain guarded after truncated list_windows');

      // Group 5 live: check_hwnds fast-path clears activeModalRelay & pendingDesktopSavePaths when dialog dies
      await sb.setMockState({
        windows: [
          { name: 'MockApp - Untitled', className: 'Notepad', processId: 4100, processName: 'notepad.exe', nativeWindowHandle: 101 },
          {
            name: 'Save As',
            className: '#32770',
            processId: 4100,
            processName: 'notepad.exe',
            nativeWindowHandle: 466,
            dialogMeta: { kind: 'file_save', ownerHwnd: 101, currentDirectory: sb.allowedDir },
          },
        ],
        checkHwndsAnyAlive: false,
      });
      await sb.call('list_windows', {});
      await sb.call('set_value', { nativeWindowHandle: 466, elementId: 'uia:rt:466:fn', value: path.join(sb.allowedDir, 'pending-clear.txt') });
      const closePoll = parsePrimary(await sb.call('click', {
        nativeWindowHandle: 466,
        elementId: 'uia:rt:466:other',
        expectEffect: { kind: 'dialog_close', timeoutMs: 400 },
      }));
      assert.equal(closePoll.v7?.transitionVerified, true, 'check_hwnds fast-path must verify dialog_close');
      // After check_hwnds cleared modal 466, bridge_wait_dialog for 466 (with live windows excluding 466) must NOT see stale modal!
      await sb.setMockState({
        windows: [
          { name: 'MockApp - Untitled', className: 'Notepad', processId: 4100, processName: 'notepad.exe', nativeWindowHandle: 101 },
        ],
      });
      const staleBridge = parsePrimary(await sb.call('batch', {
        nativeWindowHandle: 101,
        finalObservation: 'none',
        steps: [{ action: 'bridge_wait_dialog', arguments: { dialogHandle: 466, timeoutMs: 150 } }],
      }));
      assert.equal(staleBridge.ok, false);
      assert.equal(staleBridge.stopReason, 'dialogTimeout', 'check_hwnds fast-path must clear activeModalRelay so dead dialog is gone');

      // Group 5 live: Privacy-curtain lift resets desktop loop breaker (using lastActiveSessionId / allSessions)
      await sb.setMockState({ noEffectMode: true });
      await sb.call('click', { nativeWindowHandle: 101, elementId: 'uia:rt:101:noop' });
      const secondNoop = parsePrimary(await sb.call('click', { nativeWindowHandle: 101, elementId: 'uia:rt:101:noop' }));
      assert.equal(secondNoop.v7?.recovery?.loopDetected, true, '2nd no-effect click should warn loop');
      // Activate privacy curtain, then lift it
      await writeFile(sb.handoffFile, JSON.stringify({ state: 'awaiting_human', privacyCurtain: true, handoffId: 'hf-1', revision: 1 }), 'utf8');
      const blockedByCurtain = await sb.call('click', { nativeWindowHandle: 101, elementId: 'uia:rt:101:noop' });
      assert.equal(blockedByCurtain.isError, true);
      assert.match(blockedByCurtain.content[0].text, /PRIVACY_CURTAIN/);
      await writeFile(sb.handoffFile, JSON.stringify({ state: 'idle', privacyCurtain: false, handoffId: 'hf-1', revision: 2 }), 'utf8');
      // 3rd click after curtain lift must NOT trip desktop_loop_circuit_breaker!
      const afterCurtainLift = await sb.call('click', { nativeWindowHandle: 101, elementId: 'uia:rt:101:noop' });
      assert.notEqual(afterCurtainLift.isError, true, `privacy curtain lift must reset loop guard: ${afterCurtainLift.content?.[0]?.text}`);

      // Group 5 live: External modal closure resets loop guard for that window
      await sb.setMockState({
        noEffectMode: true,
        windows: [
          { name: 'MockApp - Untitled', className: 'Notepad', processId: 4100, processName: 'notepad.exe', nativeWindowHandle: 101 },
          { name: 'Open', className: '#32770', processId: 4100, processName: 'notepad.exe', nativeWindowHandle: 577, dialogMeta: { kind: 'file_open', ownerHwnd: 101 } },
        ],
      });
      await sb.call('list_windows', {});
      await sb.call('click', { nativeWindowHandle: 577, elementId: 'uia:rt:577:btn' });
      await sb.call('click', { nativeWindowHandle: 577, elementId: 'uia:rt:577:btn' });
      // Modal 577 closes externally (absent from non-truncated list_windows)
      await sb.setMockState({
        noEffectMode: true,
        windows: [
          { name: 'MockApp - Untitled', className: 'Notepad', processId: 4100, processName: 'notepad.exe', nativeWindowHandle: 101 },
        ],
      });
      await sb.call('list_windows', {});
      // Re-open / click same HWND 577 should NOT immediately trip circuit breaker because external closure reset its loop ring
      const postExtClose = await sb.call('click', { nativeWindowHandle: 577, elementId: 'uia:rt:577:btn' });
      assert.notEqual(postExtClose.isError, true, `external modal closure must reset loop guard: ${postExtClose.content?.[0]?.text}`);

      // Group 5 live: StateGraph inverseHint is NOT 'Escape' when modalDepth === 0
      // Perform 2 non-modal desktop clicks on HWND 101 -> backtrack 1 step should NOT send Escape!
      await sb.setMockState({ windowTitle: 'MockApp - View 1' });
      await sb.call('click', { nativeWindowHandle: 101, elementId: 'uia:rt:101:v1' });
      await sb.setMockState({ windowTitle: 'MockApp - View 2' });
      await sb.call('click', { nativeWindowHandle: 101, elementId: 'uia:rt:101:v2' });
      const logBeforeBacktrack = (await sb.readLog()).length;
      const btRes = parsePrimary(await sb.call('batch', {
        nativeWindowHandle: 101,
        finalObservation: 'none',
        steps: [{ action: 'backtrack', backtrack: { steps: 1 } }],
      }));
      assert.equal(btRes.ok, true, `desktop backtrack should execute: ${JSON.stringify(btRes)}`);
      const btActions = (await sb.readLog()).slice(logBeforeBacktrack).filter(e => e.action === 'keypress');
      assert.ok(btActions.length >= 1, 'same-window desktop backtrack should send Alt+Left keypress');
      assert.deepEqual(btActions[0].args?.keys, ['Alt', 'Left'], `modalDepth=0 desktop backtrack must use Alt+Left, NOT Escape! Got ${JSON.stringify(btActions[0].args?.keys)}`);

      results.sandboxDesktopE2E = 'passed';
    } finally {
      await sb.close();
    }
  }

  // ============================================================================
  // SANDBOX 2: Group 5 Launch Grant Re-binding ($artifact:) + Browser tabKey,
  //            scroll_until ergonomics, & delayed expectEffect loop-guard reset
  // ============================================================================
  {
    const approvalSecret = 'iter1-test-secret-0123456789abcdef';
    const sbPre = await createSandbox('sb-auth-pre');
    const ledgerFile = path.join(sbPre.controlDir, 'approval-ledger.json');
    await sbPre.close();

    const sbAuth = await createSandbox('sb-auth-browser', {
      WCU_APPROVAL_SECRET: approvalSecret,
      WCU_APPROVAL_LEDGER: ledgerFile,
    });
    try {
      const sid = 'sess_iter1_synergy';
      const trace = { sessionId: sid, turn: 1, sig: signTraceScope(sid, 1, approvalSecret) };

      // 1) Launch_app with $artifact:<id> in arguments + legitimate mintGrant MUST succeed (no self-destruction!)
      const docPath = path.join(sbAuth.allowedDir, 'report with spaces.txt');
      await writeFile(docPath, 'hello-launch-artifact', 'utf8');
      const bridge = createArtifactBridge({ controlDir: sbAuth.controlDir, allowedRoots: [sbAuth.allowedDir] });
      const regDoc = bridge.registerArtifact({
        filePath: docPath,
        sourceLane: 'desktop_dialog',
        origin: 'desktop:#32770',
        sessionId: sid,
        allowedRoots: [sbAuth.allowedDir],
      });
      const launchArgs = { target: 'notepad.exe', arguments: `$artifact:${regDoc.id}` };
      // Unapproved launch with arguments -> fails with WCU_APPROVAL_REQUIRED
      const unapprovedLaunch = await sbAuth.call('launch_app', { ...launchArgs, _wcuTraceScope: trace });
      assert.equal(unapprovedLaunch.isError, true);
      assert.match(unapprovedLaunch.content[0].text, /WCU_APPROVAL_REQUIRED/);
      // Legitimate approved launch grant -> re-binds $artifact launch key & SUCCEEDS!
      const launchGrant = mintGrant(PFX + 'launch_app', launchArgs, approvalSecret, Date.now());
      const approvedLaunch = await sbAuth.call('launch_app', {
        ...launchArgs,
        _wcuTraceScope: trace,
        _wcuApproval: launchGrant,
      });
      assert.notEqual(approvedLaunch.isError, true, `approved $artifact launch_app must succeed: ${approvedLaunch.content?.[0]?.text}`);
      const launchData = parsePrimary(approvedLaunch);
      assert.ok(String(launchData.arguments).includes('report with spaces.txt'), 'launch_app must receive expanded artifact path');

      // 2) Real browser tab: download registers tabKey (not tabId), scroll_until stopAtBottom,
      //    omitted arguments on browser scroll, hoisted saveTabAs, batchLocator name/role,
      //    batchExpectation query, and delayed expectEffect resets browser loop guard!
      const openRes = parsePrimary(await sbAuth.call('set_value', {
        elementId: 'dsh:new-tab',
        value: fixtureUrl,
        _wcuTraceScope: trace,
      }));
      const tabKey = openRes.opened?.id;
      assert.ok(tabKey, 'must open browser fixture tab');

      // Download -> artifacts.json must record tabKey === tabKey!
      const dlFind = parsePrimary(await sbAuth.call('find', { browserTab: tabKey, query: 'Download File', _wcuTraceScope: trace }));
      await sbAuth.call('click', { browserTab: tabKey, elementId: dlFind.results[0].id, _wcuTraceScope: trace });
      const artifactsFile = path.join(sbAuth.controlDir, 'artifacts.json');
      let dlRec = null;
      const dlWaitEnd = Date.now() + 6000;
      while (Date.now() < dlWaitEnd) {
        if (existsSync(artifactsFile)) {
          try {
            const parsed = JSON.parse(await readFile(artifactsFile, 'utf8'));
            const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
            dlRec = entries.find(e => String(e.basename || '').includes('iter1-dl'));
            if (dlRec) break;
          } catch {}
        }
        await new Promise(r => setTimeout(r, 100));
      }
      assert.ok(dlRec, 'verified browser download must be registered');
      assert.equal(dlRec.tabKey, tabKey, `registerVerifiedBrowserDownloads must pass tabKey (not tabId), got ${JSON.stringify(dlRec)}`);

      // Browser batch ergonomics: name/role locator aliases, query expect alias, omitted scroll arguments, stopAtBottom scroll_until
      const browserBatch = parsePrimary(await sbAuth.call('batch', {
        browserTab: tabKey,
        finalObservation: 'none',
        _wcuTraceScope: trace,
        steps: [
          { action: 'expect', arguments: { query: 'Download File', count: 1 } },
          { action: 'scroll' }, // omitted arguments defaults to deltaY: 480
          { action: 'scroll_until', stopAtBottom: true, maxScrolls: 3 },
          { action: 'click', target: { name: 'Trigger Delayed', role: 'button' } },
          { action: 'expect', arguments: { query: 'DELAYED_READY', timeoutMs: 1500 } },
        ],
      }));
      assert.equal(browserBatch.ok, true, `browser ergonomics batch failed: ${JSON.stringify(browserBatch)}`);
      assert.equal(browserBatch.completed, 5);

      // Hoisted step.arguments.saveTabAs -> step.saveTabAs works
      const hoistBatch = parsePrimary(await sbAuth.call('batch', {
        finalObservation: 'none',
        _wcuTraceScope: trace,
        steps: [
          { action: 'set_value', arguments: { elementId: 'dsh:new-tab', value: fixtureUrl, saveTabAs: 'hoisted' } },
          { action: 'expect', arguments: { browserTab: '$alias:hoisted', query: 'Download File', count: 1 } },
        ],
      }));
      assert.equal(hoistBatch.ok, true, `hoisted arguments.saveTabAs must succeed: ${JSON.stringify(hoistBatch)}`);
      assert.equal(hoistBatch.steps[0].savedTabAlias?.alias, 'hoisted');

      // Browser transition_mismatch invokes crossLaneLoopGuard.recordTransitionMismatch
      const noopBtn = parsePrimary(await sbAuth.call('find', { browserTab: tabKey, query: 'Noop Button', _wcuTraceScope: trace })).results[0].id;
      const mismatchBrowser = parsePrimary(await sbAuth.call('click', {
        browserTab: tabKey,
        elementId: noopBtn,
        expectEffect: { kind: 'text_appear', match: 'IMPOSSIBLE_TEXT_XYZ', timeoutMs: 120 },
        _wcuTraceScope: trace,
      }));
      assert.equal(mismatchBrowser.v7?.reason, 'transition_mismatch');
      assert.equal(mismatchBrowser.v7?.recovery?.transitionMismatch, true, 'browser transition_mismatch must invoke recordTransitionMismatch');
      assert.ok(mismatchBrowser.v7?.recovery?.escalationLadder && typeof mismatchBrowser.v7.recovery.escalationLadder === 'object');

      // Delayed browser expectEffect confirmation calls recordBrowserAfter(hadEffect:true, skipDirtyLedger:true)
      const trigBtn = parsePrimary(await sbAuth.call('find', { browserTab: tabKey, query: 'Trigger Delayed', _wcuTraceScope: trace })).results[0].id;
      const delayedConfirm = parsePrimary(await sbAuth.call('click', {
        browserTab: tabKey,
        elementId: trigBtn,
        expectEffect: { kind: 'text_appear', match: 'DELAYED_READY', timeoutMs: 1500 },
        _wcuTraceScope: trace,
      }));
      assert.equal(delayedConfirm.v7?.transitionVerified, true);
      assert.equal(delayedConfirm.v7?.outcome, 'confirmed');

      results.sandboxAuthAndBrowser = 'passed';
    } finally {
      await sbAuth.close();
    }
  }

  // ============================================================================
  // ITERATION 2 W4 REGRESSION TESTS: Fixes 4A, 4B, 4C, 4D
  // ============================================================================
  {
    // --- Fix 4B Unit: cold getRecentArtifactsSummary returns null in 0ms without instantiating ArtifactBridge/KnownFolders ---
    const freshEmptyCtrl = path.join(root, 'iter2-4b-empty-ctrl');
    const freshZeroLedgerCtrl = path.join(root, 'iter2-4b-zero-ledger-ctrl');
    await mkdir(freshEmptyCtrl, { recursive: true });
    await mkdir(freshZeroLedgerCtrl, { recursive: true });
    await writeFile(path.join(freshZeroLedgerCtrl, 'artifacts.json'), JSON.stringify({ version: 1, entries: [] }), 'utf8');

    // Run in a clean subprocess so artifactBridgeState starts completely uninitialized (bridge === null)
    const { execFileSync } = await import('node:child_process');
    const check4BScript = `
      import assert from 'node:assert/strict';
      const mod = await import(${JSON.stringify(new URL('../mcp/server.mjs', import.meta.url).href)});
      assert.equal(mod.hasInitializedArtifactBridge(), false, 'bridge must start uninitialized');
      process.env.WCU_CONTROL_DIR = ${JSON.stringify(freshEmptyCtrl)};
      const t0 = performance.now();
      assert.equal(mod.getRecentArtifactsSummary({}), null);
      assert.equal(mod.hasInitializedArtifactBridge(), false, 'missing artifacts.json must NOT instantiate bridge/KnownFolders');
      process.env.WCU_CONTROL_DIR = ${JSON.stringify(freshZeroLedgerCtrl)};
      assert.equal(mod.getRecentArtifactsSummary({}), null);
      assert.equal(mod.hasInitializedArtifactBridge(), false, 'empty entries artifacts.json must NOT instantiate bridge/KnownFolders');
      const elapsed = performance.now() - t0;
      console.log(JSON.stringify({ ok: true, elapsedMs: Math.round(elapsed * 100) / 100 }));
    `;
    const check4BOut = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', check4BScript], {
      env: { ...process.env, NODE_ENV: 'test', WCU_TEST_NO_TAKEOVER: '1' },
      encoding: 'utf8',
    }).trim());
    assert.equal(check4BOut.ok, true);
    assert.ok(check4BOut.elapsedMs < 200, `cold getRecentArtifactsSummary should be instant, took ${check4BOut.elapsedMs}ms`);

    // Sanity check retryExample helper export
    assert.match(buildInvalidArgumentsRetryExample('wait_for', { browserTab: 't1abc' }, 'condition window does not apply to a browser tab'), /condition:\s*"text"/);
    assert.match(buildInvalidArgumentsRetryExample('batch', { nativeWindowHandle: 101 }, "arguments has unknown property 'containerElementId'"), /scroll_until.*containerElementId/);

    results.iter2Fix4BUnit = 'passed';
  }

  // --- Sandbox 3: Fixes 4A, 4B (live list_windows), 4C (UWP CoreWindow/PID), & 4D (tolerance + security + retryExample) ---
  {
    const sb2 = await createSandbox('sb-iter2-w4');
    try {
      // Fix 4B live: fresh sandbox list_windows succeeds cleanly without recentArtifacts
      const lwFresh = parsePrimary(await sb2.call('list_windows', {}));
      assert.equal(lwFresh.ok, true);
      assert.equal(lwFresh.recentArtifacts, undefined);

      // Fix 4A: Trailing-wait and trailing-expect batches MUST NOT leak _wcuBatchIntermediate:true!
      await sb2.setMockState({
        windows: [
          { name: 'MockApp - Untitled', className: 'Notepad', processId: 4100, processName: 'notepad.exe', nativeWindowHandle: 101 },
        ],
        findResults: [{ id: 'uia:rt:101:btn1', name: 'Apply', controlType: 'Button' }],
      });
      const logStart4A1 = (await sb2.readLog()).length;
      const trailWaitBatch = parsePrimary(await sb2.call('batch', {
        nativeWindowHandle: 101,
        finalObservation: 'none',
        steps: [
          { action: 'click', arguments: { elementId: 'uia:rt:101:btn1' } },
          { action: 'wait', arguments: { milliseconds: 10 } },
        ],
      }));
      assert.equal(trailWaitBatch.ok, true, `trailing-wait batch must succeed: ${JSON.stringify(trailWaitBatch)}`);
      const trailWaitCalls = (await sb2.readLog()).slice(logStart4A1);
      const clickCall1 = trailWaitCalls.find(e => e.action === 'click');
      assert.ok(clickCall1, 'click must be logged');
      assert.equal(clickCall1.args?._wcuBatchStep, true, 'desktop batch step must send _wcuBatchStep:true');
      assert.notEqual(clickCall1.args?._wcuBatchIntermediate, true, 'final non-wait step before trailing wait MUST NOT set _wcuBatchIntermediate:true');

      // Multi-step [click, type_text, wait]: click IS intermediate, type_text (final non-wait) is NOT intermediate!
      const logStart4A2 = (await sb2.readLog()).length;
      const multiWaitBatch = parsePrimary(await sb2.call('batch', {
        nativeWindowHandle: 101,
        finalObservation: 'none',
        steps: [
          { action: 'click', arguments: { elementId: 'uia:rt:101:btn1' } },
          { action: 'type_text', arguments: { text: 'abc' } },
          { action: 'wait', arguments: { milliseconds: 10 } },
        ],
      }));
      assert.equal(multiWaitBatch.ok, true);
      const multiWaitCalls = (await sb2.readLog()).slice(logStart4A2);
      assert.equal(multiWaitCalls.find(e => e.action === 'click')?.args?._wcuBatchIntermediate, true, 'first step before another desktop input step should be intermediate');
      assert.equal(multiWaitCalls.find(e => e.action === 'type_text')?.args?._wcuBatchStep, true);
      assert.notEqual(multiWaitCalls.find(e => e.action === 'type_text')?.args?._wcuBatchIntermediate, true, 'last desktop input step before trailing wait must clear _wcuBatchIntermediate');

      // [click, expect]: expect is read-only (find), so click MUST NOT set _wcuBatchIntermediate:true!
      const logStart4A3 = (await sb2.readLog()).length;
      const trailExpectBatch = parsePrimary(await sb2.call('batch', {
        nativeWindowHandle: 101,
        finalObservation: 'none',
        steps: [
          { action: 'click', arguments: { elementId: 'uia:rt:101:btn1' } },
          { action: 'expect', arguments: { query: 'Apply', count: 1 } },
        ],
      }));
      assert.equal(trailExpectBatch.ok, true);
      const trailExpectCalls = (await sb2.readLog()).slice(logStart4A3);
      assert.notEqual(trailExpectCalls.find(e => e.action === 'click')?.args?._wcuBatchIntermediate, true, 'click followed only by read-only expect must not leave _wcuBatchIntermediate:true');

      // Mid-batch abort after an intermediate step borrowed foreground -> must flush via release_input(_wcuBatchStep:true, _wcuBatchIntermediate:false)!
      await sb2.setMockState({
        windows: [
          { name: 'MockApp - Untitled', className: 'Notepad', processId: 4100, processName: 'notepad.exe', nativeWindowHandle: 101 },
        ],
        findResults: [],
        simulateBatchIntermediateForeground: true,
      });
      const logStart4A4 = (await sb2.readLog()).length;
      const midAbortBatch = parsePrimary(await sb2.call('batch', {
        nativeWindowHandle: 101,
        finalObservation: 'none',
        steps: [
          { action: 'click', arguments: { elementId: 'uia:rt:101:btn1' } },
          { action: 'click', target: { name: 'DOES_NOT_EXIST_ANYWHERE' } },
        ],
      }));
      assert.equal(midAbortBatch.ok, false);
      assert.equal(midAbortBatch.stopReason, 'notFound');
      const midAbortCalls = (await sb2.readLog()).slice(logStart4A4);
      const flushRelease = midAbortCalls.find(e => e.action === 'release_input');
      assert.ok(flushRelease, `mid-batch abort with held PS foreground must flush release_input, got ${JSON.stringify(midAbortCalls.map(c => c.action))}`);
      assert.equal(flushRelease.args?._wcuBatchStep, true);
      assert.equal(flushRelease.args?._wcuBatchIntermediate, false);

      results.iter2Fix4A = 'passed';

      // Fix 4C: UWP Child CoreWindow / App PID Resolution in Desktop batch
      // Case 4C-1: Cold live resolution via depth-2 tree probe on ApplicationFrameWindow (NO uwpCorePid on list_windows, NO prior cache!)
      await sb2.setMockState({
        windows: [
          { name: 'MockApp - Untitled', className: 'Notepad', processId: 4100, processName: 'notepad.exe', nativeWindowHandle: 101 },
          { name: '计算器', className: 'ApplicationFrameWindow', processId: 47276, processName: 'ApplicationFrameHost.exe', nativeWindowHandle: 12264102 },
        ],
        checkHwndsMap: {
          '271408': { hwnd: 271408, alive: true, visible: true, title: '' },
          '999999': { hwnd: 999999, alive: false, visible: false, title: '' },
        },
        treeByHwnd: {
          '12264102': {
            id: 'uia:rt:12264102:root',
            controlType: 'Window',
            className: 'ApplicationFrameWindow',
            name: '计算器',
            nativeWindowHandle: 12264102,
            processId: 47276,
            children: [
              {
                id: 'uia:rt:271408:core',
                controlType: 'Window',
                className: 'Windows.UI.Core.CoreWindow',
                name: '计算器',
                nativeWindowHandle: 271408,
                processId: 40988,
              },
            ],
          },
        },
      });
      // Child CoreWindow HWND 271408 -> remaps cleanly to host ApplicationFrameWindow 12264102 across multi-step batch!
      const logStart4C1 = (await sb2.readLog()).length;
      const uwpChildHwndBatch = parsePrimary(await sb2.call('batch', {
        nativeWindowHandle: 271408,
        finalObservation: 'none',
        steps: [
          { action: 'click', arguments: { elementId: 'uia:rt:calc:num7' } },
          { action: 'keypress', arguments: { keys: ['Enter'] } },
        ],
      }));
      assert.equal(uwpChildHwndBatch.ok, true, `UWP child CoreWindow HWND batch must resolve to ApplicationFrameWindow: ${JSON.stringify(uwpChildHwndBatch)}`);
      assert.equal(uwpChildHwndBatch.completed, 2);
      const uwpCalls1 = (await sb2.readLog()).slice(logStart4C1);
      assert.equal(uwpCalls1.find(e => e.action === 'click')?.args?.nativeWindowHandle, 12264102, 'dispatched click must use host ApplicationFrameWindow HWND');
      assert.equal(uwpCalls1.find(e => e.action === 'keypress')?.args?.nativeWindowHandle, 12264102, 'second step must remain pinned to host ApplicationFrameWindow HWND');

      // Child app PID 40988 (calculatorapp.exe) -> remaps cleanly to host 12264102 & host PID 47276!
      const logStart4C2 = (await sb2.readLog()).length;
      const uwpChildPidBatch = parsePrimary(await sb2.call('batch', {
        processId: 40988,
        finalObservation: 'none',
        steps: [
          { action: 'click', arguments: { elementId: 'uia:rt:calc:num8' } },
          { action: 'keypress', arguments: { keys: ['Enter'] } },
        ],
      }));
      assert.equal(uwpChildPidBatch.ok, true, `UWP child PID batch must resolve to ApplicationFrameWindow: ${JSON.stringify(uwpChildPidBatch)}`);
      assert.equal(uwpChildPidBatch.completed, 2);
      const uwpCalls2 = (await sb2.readLog()).slice(logStart4C2);
      const uwpPidClick = uwpCalls2.find(e => e.action === 'click');
      assert.equal(uwpPidClick?.args?.nativeWindowHandle, 12264102);
      assert.equal(uwpPidClick?.args?.processId, 47276, 'remapped UWP batch must update step processId to host ApplicationFrameWindow PID');

      // Case 4C-2: Direct uwpCorePid / coreWindowHandle metadata on list_windows (0 extra tree probes)
      await sb2.setMockState({
        windows: [
          {
            name: '天气',
            className: 'ApplicationFrameWindow',
            processId: 50001,
            processName: 'ApplicationFrameHost.exe',
            nativeWindowHandle: 13300001,
            uwpCorePid: 50999,
            coreWindowHandle: 330999,
          },
        ],
      });
      const logStart4C3 = (await sb2.readLog()).length;
      const uwpMetaBatch = parsePrimary(await sb2.call('batch', {
        processId: 50999,
        finalObservation: 'none',
        steps: [{ action: 'click', arguments: { elementId: 'uia:rt:weather:refresh' } }],
      }));
      assert.equal(uwpMetaBatch.ok, true, `direct uwpCorePid metadata must resolve: ${JSON.stringify(uwpMetaBatch)}`);
      const uwpMetaCalls = (await sb2.readLog()).slice(logStart4C3);
      assert.equal(uwpMetaCalls.filter(e => e.action === 'tree').length, 0, 'direct UWP metadata should resolve without extra tree probes');
      assert.equal(uwpMetaCalls.find(e => e.action === 'click')?.args?.nativeWindowHandle, 13300001);

      // Case 4C-3: Two same-title ApplicationFrameWindows -> child HWND disambiguates cleanly, shared child PID fails closed!
      await sb2.setMockState({
        windows: [
          { name: '计算器', className: 'ApplicationFrameWindow', processId: 47276, processName: 'ApplicationFrameHost.exe', nativeWindowHandle: 12264102 },
          { name: '计算器', className: 'ApplicationFrameWindow', processId: 47276, processName: 'ApplicationFrameHost.exe', nativeWindowHandle: 12264999 },
        ],
        checkHwndsMap: {
          '271999': { hwnd: 271999, alive: true, visible: true, title: '计算器' },
        },
        treeByHwnd: {
          '12264102': {
            id: 'uia:rt:12264102:root',
            controlType: 'Window',
            className: 'ApplicationFrameWindow',
            name: '计算器',
            nativeWindowHandle: 12264102,
            processId: 47276,
            children: [{ id: 'uia:rt:271408:core', controlType: 'Window', className: 'Windows.UI.Core.CoreWindow', name: '计算器', nativeWindowHandle: 271408, processId: 40988 }],
          },
          '12264999': {
            id: 'uia:rt:12264999:root',
            controlType: 'Window',
            className: 'ApplicationFrameWindow',
            name: '计算器',
            nativeWindowHandle: 12264999,
            processId: 47276,
            children: [{ id: 'uia:rt:271999:core', controlType: 'Window', className: 'Windows.UI.Core.CoreWindow', name: '计算器', nativeWindowHandle: 271999, processId: 40988 }],
          },
        },
      });
      const disambigHwnd = parsePrimary(await sb2.call('batch', {
        nativeWindowHandle: 271999,
        finalObservation: 'none',
        steps: [{ action: 'click', arguments: { elementId: 'uia:rt:calc2:btn' } }],
      }));
      assert.equal(disambigHwnd.ok, true, `child CoreWindow HWND must disambiguate between two Calculator instances: ${JSON.stringify(disambigHwnd)}`);

      // Ambiguous child PID 40988 owned by BOTH 12264102 and 12264999 -> MUST fail closed with BATCH_TARGET_UNAVAILABLE!
      const ambigPid = await sb2.call('batch', {
        processId: 40988,
        finalObservation: 'none',
        steps: [{ action: 'click', arguments: { elementId: 'uia:rt:calc:btn' } }],
      });
      assert.equal(ambigPid.isError, true, 'ambiguous UWP child PID across 2 ApplicationFrameWindows must fail closed');
      assert.match(ambigPid.content[0].text, /BATCH_TARGET_UNAVAILABLE/);

      // Truly missing HWND / PID -> MUST fail closed with BATCH_TARGET_UNAVAILABLE!
      const deadHwnd = await sb2.call('batch', {
        nativeWindowHandle: 999999,
        finalObservation: 'none',
        steps: [{ action: 'click', arguments: { elementId: 'uia:rt:x' } }],
      });
      assert.equal(deadHwnd.isError, true);
      assert.match(deadHwnd.content[0].text, /BATCH_TARGET_UNAVAILABLE/);

      const missingPid = await sb2.call('batch', {
        processId: 99999,
        finalObservation: 'none',
        steps: [{ action: 'click', arguments: { elementId: 'uia:rt:x' } }],
      });
      assert.equal(missingPid.isError, true);
      assert.match(missingPid.content[0].text, /BATCH_TARGET_UNAVAILABLE/);

      results.iter2Fix4C = 'passed';

      // Fix 4D: Universal Observation-Parameter Tolerance + Strict Security Boundary + retryExample
      await sb2.setMockState({
        windows: [
          { name: 'MockApp - Untitled', className: 'Notepad', processId: 4100, processName: 'notepad.exe', nativeWindowHandle: 101 },
        ],
      });

      // 4D-1: Standalone wait softly strips echoed native target keys with warning
      const waitEcho = parsePrimary(await sb2.call('wait', {
        milliseconds: 5,
        nativeWindowHandle: 101,
        windowTitle: 'MockApp',
        processName: 'notepad.exe',
        processId: 4100,
      }));
      assert.equal(waitEcho.ok, true);
      assert.ok(
        Array.isArray(waitEcho.warnings) && waitEcho.warnings.some(w => /Ignored window target parameter on wait/i.test(w)),
        `wait must surface warning when stripping echoed window target keys, got ${JSON.stringify(waitEcho)}`,
      );

      // 4D-2: batch top-level observeAfter normalized to finalObservation with warning
      const logBeforeBatchObs = (await sb2.readLog()).length;
      const batchObsNorm = await sb2.call('batch', {
        nativeWindowHandle: 101,
        observeAfter: 'none',
        steps: [{ action: 'click', arguments: { elementId: 'uia:rt:101:btn1' } }],
      });
      assert.notEqual(batchObsNorm.isError, true, `batch observeAfter normalization must succeed: ${JSON.stringify(batchObsNorm)}`);
      const batchObsNormData = parsePrimary(batchObsNorm);
      assert.equal(batchObsNormData.finalObservation, 'none');
      assert.equal(batchObsNorm.content.some(b => b.text === 'Final observation:'), false, 'normalized observeAfter:"none" must skip Final observation');
      assert.ok(
        Array.isArray(batchObsNormData.warnings) && batchObsNormData.warnings.some(w => /Normalized 'observeAfter' to 'finalObservation'/i.test(w)),
        `expected observeAfter normalization warning, got ${JSON.stringify(batchObsNormData.warnings)}`,
      );
      const batchObsCalls = (await sb2.readLog()).slice(logBeforeBatchObs);
      assert.equal(batchObsCalls.filter(e => e.action === 'tree').length, 0);

      // 4D-3: Pure observation/presentation allowlist stripped on unsupported tools, NEVER dropped on supported tools!
      // focus does NOT support observeAfter/detailLevel/maxChars/maxLines/compact — all 5 must be stripped with warnings.
      const focusObs = parsePrimary(await sb2.call('focus', {
        nativeWindowHandle: 101,
        elementId: 'uia:rt:101:edit',
        observeAfter: 'outline',
        detailLevel: 'compact',
        maxChars: 1200,
        maxLines: 40,
        compact: true,
      }));
      assert.equal(focusObs.ok, true);
      assert.ok(Array.isArray(focusObs.warnings) && focusObs.warnings.length >= 5, `expected warnings for stripped observation params on focus, got ${JSON.stringify(focusObs.warnings)}`);
      assert.ok(focusObs.warnings.some(w => w.includes('observeAfter')));

      // set_value DOES support observeAfter (universal observeAfter in v0.7.0 iter6), so observeAfter is preserved while the 4 unsupported params are stripped!
      const setValObs = parsePrimary(await sb2.call('set_value', {
        nativeWindowHandle: 101,
        elementId: 'uia:rt:101:edit',
        value: 'tolerated',
        observeAfter: 'outline',
        detailLevel: 'compact',
        maxChars: 1200,
        maxLines: 40,
        compact: true,
      }));
      assert.equal(setValObs.ok, true);
      assert.equal(setValObs.observationAfter?.ok, true, 'set_value MUST preserve supported observeAfter:"outline"');
      assert.ok(Array.isArray(setValObs.warnings) && setValObs.warnings.length >= 4, `expected 4 warnings for stripped observation params on set_value, got ${JSON.stringify(setValObs.warnings)}`);
      assert.equal(setValObs.warnings.some(w => w.includes('observeAfter')), false, 'must NOT warn/drop supported observeAfter on set_value');

      // On click (which DOES support observeAfter), observeAfter MUST NOT be stripped while finalObservation/compact ARE stripped!
      const clickObsKeep = parsePrimary(await sb2.call('click', {
        nativeWindowHandle: 101,
        elementId: 'uia:rt:101:btn1',
        observeAfter: 'outline',
        finalObservation: 'none',
        compact: true,
      }));
      assert.equal(clickObsKeep.ok, true);
      assert.equal(clickObsKeep.observationAfter?.ok, true, 'click MUST preserve supported observeAfter:"outline"');
      assert.ok(Array.isArray(clickObsKeep.warnings) && clickObsKeep.warnings.some(w => w.includes('finalObservation')));
      assert.ok(clickObsKeep.warnings.some(w => w.includes('compact')));
      assert.equal(clickObsKeep.warnings.some(w => w.includes('observeAfter')), false, 'must NOT warn/drop supported observeAfter on click');

      // Inside batch step.arguments: unsupported pure observation params softly stripped with warnings
      const batchStepObs = parsePrimary(await sb2.call('batch', {
        nativeWindowHandle: 101,
        finalObservation: 'none',
        steps: [
          { action: 'focus', arguments: { elementId: 'uia:rt:101:edit', observeAfter: 'outline' } },
          { action: 'set_value', arguments: { elementId: 'uia:rt:101:edit', value: 'in-batch', detailLevel: 'compact' } },
        ],
      }));
      assert.equal(batchStepObs.ok, true);
      assert.ok(Array.isArray(batchStepObs.warnings) && batchStepObs.warnings.some(w => w.includes('observeAfter')));
      assert.ok(batchStepObs.warnings.some(w => w.includes('detailLevel')));

      // A browser outline is a presentation detail, not a UIA tree walking mode.
      for (const extra of [{}, { detailLevel: 'outline' }]) {
        const result = await sb2.call('accessibility_tree', { browserTab: 't1abc', viewMode: 'outline', ...extra });
        assert.doesNotMatch(result.content[0].text, /INVALID_ARGUMENTS.*viewMode/);
      }
      // 4D-4 & 4D-5: STRICT SECURITY BOUNDARY — non-observation/action/envelope/conflict params MUST throw INVALID_ARGUMENTS WITH Example:!
      const mustFailWithExample = [
        ['accessibility_tree', { nativeWindowHandle: 101, viewMode: 'outline' }, /viewMode/],
        ['accessibility_tree', { browserTab: 't1abc', viewMode: 'outline', detailLevel: 'full' }, /viewMode/],
        ['accessibility_tree', { browserTab: 't1abc', viewMode: 'bogus' }, /viewMode/],
        ['click', { nativeWindowHandle: 101, elementId: 'uia:rt:101:btn1', fooBar: 123 }, /unknown property 'fooBar'/],
        ['batch', { nativeWindowHandle: 101, containerElementId: 'uia:rt:101:list', steps: [{ action: 'scroll_until', find: 'X' }] }, /containerElementId.*steps\[i\]/],
        ['batch', { nativeWindowHandle: 101, steps: [{ action: 'click', arguments: { elementId: 'uia:1' }, backtrack: { steps: 1 } }] }, /backtrack/],
        ['batch', { nativeWindowHandle: 101, steps: [{ action: 'scroll_until', containerElementId: 'uia:a', arguments: { elementId: 'uia:b', find: 'X' } }] }, /INVALID_ARGUMENTS/],
        ['keypress', { nativeWindowHandle: 101, keys: ['a'], thenKeys: [['win', 'r']] }, /Windows\/Meta/],
        ['click', { nativeWindowHandle: 101, elementId: 'uia:rt:101:btn1', expectEffect: { kind: 'download_start', timeoutMs: 25000 } }, /expectEffect\.timeoutMs must be <= 15000/],
        ['wait_for', { browserTab: 't1abc', condition: 'window', query: 'Done' }, /does not apply to a browser tab/],
        ['wait', { milliseconds: 10, unknownActionKey: true }, /unknown property 'unknownActionKey'/],
      ];
      for (const [tool, toolArgs, expectPattern] of mustFailWithExample) {
        const res = await sb2.call(tool, toolArgs);
        assert.equal(res.isError, true, `expected INVALID_ARGUMENTS for ${tool}(${JSON.stringify(toolArgs)})`);
        const errText = res.content[0].text;
        assert.match(errText, /INVALID_ARGUMENTS/, `${tool} must return INVALID_ARGUMENTS, got ${errText}`);
        assert.match(errText, expectPattern, `${tool} error mismatch: ${errText}`);
        assert.match(errText, /\bExample:/, `${tool} INVALID_ARGUMENTS must include actionable Example:, got ${errText}`);
      }

      results.iter2Fix4D = 'passed';
    } finally {
      await sb2.close();
    }
  }

  // Group 6: expectEffect tab_open with set_value(new-tab) (enriches same-id opened from tab/after,
  // never double-counts, and never falsely confirms from parent page URL!)
  {
    const newTabDirect = verifyExpectEffect(
      { kind: 'tab_open', match: 'mail.hit.edu.cn' },
      { tabCount: 1 },
      { url: 'https://mail.hit.edu.cn/', title: '哈工大电子邮件系统', tabCount: 2 },
      {
        opened: { id: 'tc0d62e303dbdb8e4', browser: 'b3d0ef8bb30c0a6fd' },
        tab: { id: 'tc0d62e303dbdb8e4', url: 'https://mail.hit.edu.cn/', title: '哈工大电子邮件系统' },
      },
    );
    assert.equal(newTabDirect.verified, true, 'set_value(new-tab) tab_open must match r.tab.url when r.tab.id === r.opened.id');
    assert.equal(newTabDirect.observed.openedCount, 1, 'tab_open must not double-count opened tab');

    const newTabDedup = verifyExpectEffect(
      { kind: 'tab_open', match: 'mail.hit.edu.cn' },
      { tabCount: 1 },
      { url: 'https://mail.hit.edu.cn/', openedTabs: [{ id: 'tc0d62e303dbdb8e4', url: 'https://mail.hit.edu.cn/' }], tabCount: 2 },
      {
        opened: { id: 'tc0d62e303dbdb8e4', browser: 'b3d0ef8bb30c0a6fd' },
        openedTabs: [{ id: 'tc0d62e303dbdb8e4' }],
        tab: { id: 'tc0d62e303dbdb8e4', url: 'https://mail.hit.edu.cn/', title: 'HIT Mail' },
      },
    );
    assert.equal(newTabDedup.verified, true);
    assert.equal(newTabDedup.observed.openedCount, 1, 'duplicate ids across opened and openedTabs must coalesce into 1');

    const newTabPolled = verifyExpectEffect(
      { kind: 'tab_open', match: 'mail.hit.edu.cn' },
      { tabCount: 1 },
      { url: 'https://mail.hit.edu.cn/coremail/', title: 'HIT Mail', tabCount: 2 },
      {
        opened: { id: 't_polled', browser: 'b1' },
        tab: { id: 't_polled', url: 'about:blank', title: '' },
      },
    );
    assert.equal(newTabPolled.verified, true, 'polled a.url must confirm same-id newly opened tab after navigation');
    assert.equal(newTabPolled.observed.openedCount, 1);

    // Parent tab URL MUST NOT falsely confirm child popup tab_open when ids differ!
    const parentUrlNoFalsePos = verifyExpectEffect(
      { kind: 'tab_open', match: 'mail.hit.edu.cn' },
      { url: 'https://mail.hit.edu.cn/', tabCount: 1 },
      { url: 'https://mail.hit.edu.cn/', title: 'HIT Mail', tabCount: 2 },
      {
        opened: { id: 't_child', browser: 'b1' },
        tab: { id: 't_parent', url: 'https://mail.hit.edu.cn/', title: 'HIT Mail' },
      },
    );
    assert.equal(parentUrlNoFalsePos.verified, false, 'parent tab URL must NEVER falsely confirm child tab_open when tab.id !== opened.id');
    assert.equal(parentUrlNoFalsePos.observed.openedCount, 1);

    // Stale/other-tab after.url MUST NOT override explicit non-matching result.tab.url for the same opened id!
    const staleAfterNoFalsePos = verifyExpectEffect(
      { kind: 'tab_open', match: 'mail.hit.edu.cn' },
      { tabCount: 1 },
      { tab: { id: 't1' }, url: 'https://mail.hit.edu.cn/', title: 'HIT Mail', tabCount: 2 },
      {
        opened: { id: 't2', browser: 'b1' },
        tab: { id: 't2', url: 'https://unrelated.example/', title: 'Unrelated' },
      },
    );
    assert.equal(staleAfterNoFalsePos.verified, false, 'stale after.tab.id=t1 must NOT override non-matching r.tab.url on opened id=t2');
    assert.equal(staleAfterNoFalsePos.observed.openedCount, 1);

    // Even when r.tab.url is blank, an after snapshot whose tab.id belongs to a different tab must NOT confirm t2!
    const staleAfterBlankNoFalsePos = verifyExpectEffect(
      { kind: 'tab_open', match: 'mail.hit.edu.cn' },
      { tabCount: 1 },
      { tab: { id: 't1' }, url: 'https://mail.hit.edu.cn/', tabCount: 2 },
      {
        opened: { id: 't2', browser: 'b1' },
        tab: { id: 't2', url: 'about:blank', title: '' },
      },
    );
    assert.equal(staleAfterBlankNoFalsePos.verified, false, 'mismatched after.tab.id must NOT confirm blank r.tab.url');

    results.tabOpenExpectEffect = 'passed';
  }

  // Sanity: exported stateGraph handle remains healthy
  const sg = await getServerStateGraph();
  assert.ok(sg && typeof sg.planBacktrack === 'function');

  console.log(JSON.stringify({ passed: true, suite: 'v7-iter1-server', results }, null, 2));
} finally {
  httpServer.close();
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
