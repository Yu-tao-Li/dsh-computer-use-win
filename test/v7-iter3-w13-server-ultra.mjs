// Iteration 3 Wave-3C Server Ultra Integration & Regression Suite (Iter3-W13)
// Covers all 6 assembly groups in mcp/server.mjs & mcp/settings.mjs:
//  Group 1: Codex P1-1 / B15 P0-2 Live authoritative UWP batch target resolution
//           (all 10 Codex cases + live rootHwnd 0-tree fast path + alive:false/PID conflict + stale map cleanup)
//  Group 2: B15 P0-1 ($artifact: batch upload & launch_app grant re-binding + cross-step reuse block),
//           B15 P1-1 (hard-gated approved action + tolerated observation keys never burns nonce),
//           B15 P1-4 (monotonic sticky batchForegroundHeldInPs across pre-PS errors & handoffSuspend)
//  Group 3: B05 cross-lane synergy (bare type_text #32770 path fence, drag.files expansion & validation,
//           per-step _resolvedArtifacts isolation, Save modal clearModal gated by check_hwnds dismissal,
//           tools list_artifacts/reverify_artifact, desktop multi-step backtrack & NaN HWND guard)
//  Group 4: B12 visual/OCR/grid/JPEG fixes (desktop includeActionDiffCrop .screenshot unwrap & ROI crop,
//           gridCell + grid:'3x3' single-pass no double grid, JPEG .jpg file output, browser ocr region->clip)
//  Group 5: B06/B08/B13 startup & runtime reliability (ready.capabilities skips PS1 scan, Calculator '111'
//           no false loop circuit breaker, batch HWND inference from step elementId, def.desktopApps objects)
//  Group 6: B07 slimming & auto-delta (list_windows default slimming & byte savings, shortcuts filtering,
//           batch desktop finalObservation:'auto' TreeDeltas + telemetry trim, wait no elapsedMs,
//           sent verificationNote omission, fixed-prefix full/lite/instructions byte reduction measurement)
import assert from 'node:assert/strict';
import http from 'node:http';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { McpTestClient } from './mcp-test-client.mjs';
import { copyExtensionFixture, mockUiaEntry } from './copy-extension-fixture.mjs';
import { TOOL_NAMES, LITE_TOOL_NAMES } from '../mcp/catalog.mjs';
import { buildServerInstructions } from '../mcp/settings.mjs';
import { createArtifactBridge } from '../mcp/artifact-bridge.mjs';
import {
  mintGrant,
  installHostPolicy,
  signTraceScope,
  PURE_OBSERVATION_TOLERATED_KEY_SET,
  canonicalizeDesktopActionArgsForPolicy,
} from '../mcp/policy.mjs';

process.env.NODE_ENV = 'test';
process.env.WCU_BROWSER_HEADLESS = '1';
process.env.WCU_TEST_NO_TAKEOVER = '1';
process.env.WCU_INDICATOR = '0';

const { extractWorkflowDeclaredApps, normalizeUploadGrantPathKey } = await import('../mcp/server.mjs');

const PFX = 'windows_computer_use_';

// Pure-Node RGBA PNG encoder (zero external dependencies) for real visual diff/grid tests.
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}
function makeSolidPng(width, height, bgRgba, box = null) {
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const rowOff = y * (1 + width * 4);
    raw[rowOff] = 0; // filter none
    for (let x = 0; x < width; x++) {
      const inBox = box && x >= box.x && x < box.x + box.w && y >= box.y && y < box.y + box.h;
      const [r, g, b, a] = inBox ? box.rgba : bgRgba;
      const px = rowOff + 1 + x * 4;
      raw[px] = r; raw[px + 1] = g; raw[px + 2] = b; raw[px + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
// Minimal valid 1x1 JPEG bytes
const TINY_JPEG_BASE64 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==';
const PRE_DIFF_PNG_B64 = makeSolidPng(120, 90, [245, 245, 245, 255]).toString('base64');
const POST_DIFF_PNG_B64 = makeSolidPng(120, 90, [245, 245, 245, 255], { x: 40, y: 30, w: 40, h: 30, rgba: [20, 120, 240, 255] }).toString('base64');
const GRID_SRC_PNG_B64 = makeSolidPng(300, 300, [250, 250, 250, 255]).toString('base64');

function parsePrimary(res) {
  assert.ok(Array.isArray(res?.content) && res.content.length >= 1, `expected content, got: ${JSON.stringify(res)}`);
  return JSON.parse(res.content[0].text);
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

// Note: Intentionally does NOT spell the legacy function-name tokens as PS function defs so we can
// verify ready.capabilities fast-path skips reading scripts/windows-uia.ps1!
const MOCK_PS1 = `${mockUiaEntry}
Import-Module "$PSHOME/Modules/Microsoft.PowerShell.Utility/Microsoft.PowerShell.Utility.psd1" -ErrorAction Stop
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
$preDiffPng = '${PRE_DIFF_PNG_B64}'
$postDiffPng = '${POST_DIFF_PNG_B64}'
$gridSrcPng = '${GRID_SRC_PNG_B64}'
$tinyJpeg = '${TINY_JPEG_BASE64}'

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

$script:shotCount = 0

$readyCaps = @{
  batch_window_probe = $true
  check_hwnds = $true
  probe_inprocess_dialog = $true
  release_input = $true
  disarm_input_hold = $true
  root_hwnd_probe = $true
}
[Console]::WriteLine((@{ type = 'ready'; protocol = 1; pid = $PID; capabilities = $readyCaps } | ConvertTo-Json -Depth 6 -Compress))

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

  if ($action -eq 'release_input' -or $action -eq 'disarm_input_hold') {
    [Console]::WriteLine((@{ id = $id; ok = $true; action = $action; released = @(); args = $a } | ConvertTo-Json -Depth 10 -Compress))
    continue
  }

  if ($action -eq 'batch_window_probe' -or $action -eq 'list_windows') {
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
    $out = @{ id = $id; ok = $true; action = $action; windows = $winList }
    if ($st -and $st.listWindowsTruncated -eq $true) { $out.truncated = $true }
    if ($st -and $st.emitListObservationToken -eq $true) { $out.observationToken = 'tok_top_0123456789abcdef0123456789' }
    if ($action -eq 'batch_window_probe' -and $st -and $null -ne $st.probeTarget) {
      $out.target = $st.probeTarget
    }
    [Console]::WriteLine(($out | ConvertTo-Json -Depth 20 -Compress))
    continue
  }

  if ($action -eq 'check_hwnds') {
    if ($st -and $st.failCheckHwnds -eq $true) {
      [Console]::WriteLine((@{ id = $id; ok = $false; error = 'MOCK_CHECK_HWNDS_UNAVAILABLE' } | ConvertTo-Json -Depth 10 -Compress))
      continue
    }
    $chkOut = New-Object System.Collections.ArrayList
    if ($st -and $null -ne $st.checkHwndsMap) {
      foreach ($rh in @($a.hwnds)) {
        $rk = [string]$rh
        $mapped = $st.checkHwndsMap.PSObject.Properties[$rk]
        if ($null -ne $mapped) { [void]$chkOut.Add($mapped.Value) }
        else { [void]$chkOut.Add(@{ hwnd = [int64]$rh; alive = $false; visible = $false; title = '' }) }
      }
    } else {
      foreach ($rh in @($a.hwnds)) {
        [void]$chkOut.Add(@{ hwnd = [int64]$rh; alive = $false; visible = $false; title = '' })
      }
    }
    [Console]::WriteLine((@{ id = $id; ok = $true; hwnds = $chkOut; results = $chkOut } | ConvertTo-Json -Depth 12 -Compress))
    continue
  }

  if ($action -eq 'screenshot') {
    $script:shotCount++
    if ($st -and $st.screenshotMode -eq 'jpeg') {
      [Console]::WriteLine((@{
        id = $id; ok = $true; action = 'screenshot'
        screenshot = @{ mimeType = 'image/jpeg'; base64 = $tinyJpeg; width = 1; height = 1; origin = @{ x = 0; y = 0 }; imageScale = 1 }
      } | ConvertTo-Json -Depth 12 -Compress))
      continue
    }
    if ($st -and $st.screenshotMode -eq 'grid300') {
      [Console]::WriteLine((@{
        id = $id; ok = $true; action = 'screenshot'
        screenshot = @{ mimeType = 'image/png'; base64 = $gridSrcPng; width = 300; height = 300; origin = @{ x = 0; y = 0 }; bounds = @{ x = 0; y = 0; width = 300; height = 300 }; imageScale = 1 }
      } | ConvertTo-Json -Depth 12 -Compress))
      continue
    }
    $usePost = ($st -and $st.screenshotMode -eq 'diffSeq' -and ($script:shotCount % 2) -eq 0)
    $b64 = if ($usePost) { $postDiffPng } else { $preDiffPng }
    [Console]::WriteLine((@{
      id = $id; ok = $true; action = 'screenshot'
      screenshot = @{
        mimeType = 'image/png'
        base64 = $b64
        width = 120
        height = 90
        origin = @{ x = 100; y = 200 }
        bounds = @{ x = 100; y = 200; width = 120; height = 90 }
        imageScale = 1
      }
    } | ConvertTo-Json -Depth 12 -Compress))
    continue
  }

  if ($action -eq 'ocr') {
    [Console]::WriteLine((@{
      id = $id; ok = $true; action = 'ocr'
      text = 'Hello OCR'
      lines = @(@{ text = 'Hello OCR'; boundingBox = @{ x = 10; y = 20; width = 80; height = 16 }; words = @(@{ text = 'Hello'; x = 20; y = 28 }) })
      receivedArgs = $a
    } | ConvertTo-Json -Depth 12 -Compress))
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
        id = "uia:rt:$($treeHwnd):root"
        controlType = 'Window'
        name = 'MockApp - Untitled'
        nativeWindowHandle = $treeHwnd
        processId = 4100
        children = @(
          @{ id = "uia:rt:$($treeHwnd):btn1"; controlType = 'Button'; name = 'Apply'; isEnabled = $true },
          @{ id = "uia:rt:$($treeHwnd):btn2"; controlType = 'Button'; name = 'Cancel'; isEnabled = $true }
        )
      }
    }
    $out = @{
      id = $id; ok = $true; action = $action; tree = $treeObj
      windowObservation = @{ hwnd = $treeHwnd; title = $treeObj.name; processId = $(if ($treeObj.processId) { $treeObj.processId } else { 4100 }) }
      treeTimingMs = 17
      uiaMethod = 'FindAllBuildCache'
      rawNodeCount = 12
      probeLatencyMs = 4
    }
    if ($st -and $null -ne $st.shortcuts) { $out.shortcuts = $st.shortcuts }
    if ($st -and $null -ne $st.nativeDialog) { $out.nativeDialog = $st.nativeDialog }
    if ($action -eq 'snapshot') {
      $out.screenshot = @{ mimeType = 'image/png'; base64 = $preDiffPng; width = 120; height = 90; origin = @{ x = 0; y = 0 }; imageScale = 1 }
    }
    [Console]::WriteLine(($out | ConvertTo-Json -Depth 20 -Compress))
    continue
  }

  if ($action -eq 'launch_app') {
    [Console]::WriteLine((@{
      id = $id; ok = $true; action = 'launch_app'
      target = $a.target; arguments = $a.arguments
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

  if ($st -and $st.forceErrorOnAction -and $st.forceErrorOnAction -eq $action) {
    $errTxt = if ($st.forceErrorMessage) { [string]$st.forceErrorMessage } else { 'MOCK_FORCED_ERROR' }
    [Console]::WriteLine((@{ id = $id; ok = $false; error = $errTxt } | ConvertTo-Json -Depth 10 -Compress))
    continue
  }

  $hwnd = if ($a.nativeWindowHandle) { [int]$a.nativeWindowHandle } else { 101 }
  $obsHwnd = if ($st -and $st.overrideActionObsHwnd) { [int]$st.overrideActionObsHwnd } else { $hwnd }
  $title = if ($st -and $st.windowTitle) { [string]$st.windowTitle } else { 'MockApp - Untitled' }
  $res = @{
    id = $id; ok = $true; action = $action; args = $a
    verification = $(if ($st -and $st.actionVerification) { [string]$st.actionVerification } else { 'sent' })
    windowObservation = @{ hwnd = $obsHwnd; title = $title; processId = 4100 }
  }
  if ($st -and $st.invokeMethod -and $action -eq 'invoke') {
    $res.elementId = $a.elementId
    $res.traceMeta = @{ controlType = 'MenuItem'; name = 'Delete item' }
    $res.method = $st.invokeMethod
    $res.focusChanged = $true
  }
  if ($st -and $st.returnObservedDiff -eq $true) {
    $res.verification = 'observed'
    $res.stateChanged = $true
    $res.at = @{ x = 160; y = 245 }
  }
  if ($st -and $st.simulateBatchIntermediateForeground -eq $true -and $a._wcuBatchIntermediate -eq $true) {
    $res.foreground = 'kept in front (batch intermediate step)'
  }
  if ($st -and $st.writeSaveFileOnConfirm -and ($action -eq 'click' -or $action -eq 'keypress')) {
    $targetFile = [string]$st.writeSaveFileOnConfirm
    $dirPath = [System.IO.Path]::GetDirectoryName($targetFile)
    if ($dirPath -and -not [System.IO.Directory]::Exists($dirPath)) {
      [System.IO.Directory]::CreateDirectory($dirPath) | Out-Null
    }
    [System.IO.File]::WriteAllText($targetFile, 'saved-content-v1', $utf8NoBom)
  }
  [Console]::WriteLine(($res | ConvertTo-Json -Depth 20 -Compress))
}
`;

const root = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), 'wcu-iter3-w13-')));
const sandboxAppRoot = path.join(root, 'app');
const results = {};

const httpServer = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html>
<html>
<head><meta charset="utf-8"><title>W13 Browser OCR Fixture</title></head>
<body style="margin:0;background:#fff;font-family:Segoe UI,Arial,sans-serif;">
  <div style="position:absolute;left:24px;top:24px;font-size:28px;font-weight:700;color:#111;">TOP_LEFT_BANNER</div>
  <div style="position:absolute;left:220px;top:180px;font-size:28px;font-weight:700;color:#111;">REGION_TARGET_99</div>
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
    WCU_BROWSER_HEADLESS: '1',
    WCU_TEST_NO_TAKEOVER: '1',
    WCU_INDICATOR: '0',
    WCU_TOOL_MODE: 'full',
    WCU_BROWSER_LANE: 'off',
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
  delete env.WCU_ENABLED_TOOLS;
  const client = new McpTestClient(process.execPath, [path.join(sandboxAppRoot, 'mcp/server.mjs')], { env });
  const initRes = await client.init();
  return {
    dir,
    controlDir,
    allowedDir,
    stateFile,
    logFile,
    client,
    initRes,
    setMockState: patch => writeFile(stateFile, JSON.stringify(patch), 'utf8'),
    call: (tool, args = {}) => client.call(PFX + tool, args),
    readLog: () => readMockLog(logFile),
    clearLog: () => writeFile(logFile, '', 'utf8'),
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

  // ============================================================================
  // GROUP 1: Codex P1-1 / B15 P0-2 — All 10 UWP batch cases + live rootHwnd fast path
  // ============================================================================
  {
    const child = (h, p) => ({
      id: `uia:rt:${h}:core`,
      controlType: 'Window',
      className: 'Windows.UI.Core.CoreWindow',
      name: 'Calc',
      nativeWindowHandle: h,
      processId: p,
    });
    const host = (h, children) => ({
      id: `uia:rt:${h}:root`,
      controlType: 'Window',
      name: 'Calc',
      className: 'ApplicationFrameWindow',
      nativeWindowHandle: h,
      processId: 47276,
      processName: 'ApplicationFrameHost.exe',
      children,
    });
    const mkState = (a, b) => {
      const list = [host(12264102, a), ...(b ? [host(12264999, b)] : [])];
      return {
        windows: list.map(({ children, ...w }) => w),
        treeByHwnd: Object.fromEntries(list.map(w => [String(w.nativeWindowHandle), w])),
      };
    };
    const pid = { processId: 40988 };
    const hw = { nativeWindowHandle: 271408 };
    const a = child(271408, 40988);
    const b = child(271999, 40988);
    const c = child(272000, 50030);
    const many = Array.from({ length: 7 }, (_, i) => host(12264102 + i, [i === 0 ? a : i === 6 ? b : child(272000 + i, 50030 + i)]));
    const seven = {
      windows: many.map(({ children, ...w }) => w),
      treeByHwnd: Object.fromEntries(many.map(w => [String(w.nativeWindowHandle), w])),
    };

    const uwpMatrix = [
      ['pid-ambiguity', [
        [mkState([a]), pid, { ok: true, writeHwnd: 12264102 }],
        [mkState([a], [b]), pid, { ok: false }],
      ]],
      ['hw-reparent', [
        [mkState([a]), hw, { ok: true, writeHwnd: 12264102 }],
        [mkState([c], [a]), hw, { ok: true, writeHwnd: 12264999 }],
      ]],
      ['hw-dead', [
        [mkState([a]), hw, { ok: true, writeHwnd: 12264102 }],
        [mkState([c]), hw, { ok: false }],
      ]],
      ['pid-dead', [
        [mkState([a]), pid, { ok: true, writeHwnd: 12264102 }],
        [mkState([c]), pid, { ok: false }],
      ]],
      ['cold-ambiguous', [[mkState([a], [b]), pid, { ok: false }]]],
      ['mixed', [[mkState([a, c]), { ...hw, processId: 50030 }, { ok: false }]]],
      ['seven', [[seven, pid, { ok: false, maxProbes: 0 }]]],
      ['truncated', [[{ ...mkState([a]), listWindowsTruncated: true }, pid, { ok: false, maxProbes: 0 }]]],
      ['cold-valid', [[mkState([a], [b]), hw, { ok: true, writeHwnd: 12264102 }]]],
      ['cold-missing', [[mkState([c]), hw, { ok: false }]]],
    ];

    for (const [label, series] of uwpMatrix) {
      const sb = await createSandbox(`uwp-${label}`);
      try {
        for (let i = 0; i < series.length; i++) {
          const [st, target, expect] = series[i];
          await sb.setMockState(st);
          const beforeLen = (await sb.readLog()).length;
          const r = await sb.call('batch', {
            ...target,
            finalObservation: 'none',
            steps: [{ action: 'keypress', arguments: { keys: ['Enter'] } }],
          });
          const delta = (await sb.readLog()).slice(beforeLen);
          const probes = delta.filter(x => x.action === 'tree');
          const writes = delta.filter(x => x.action === 'keypress').map(x => x.args?.nativeWindowHandle);
          if (expect.ok) {
            assert.notEqual(r.isError, true, `${label}[${i}] must succeed: ${r.content?.[0]?.text}`);
            assert.deepEqual(writes, [expect.writeHwnd], `${label}[${i}] must dispatch to host ${expect.writeHwnd}`);
          } else {
            assert.equal(r.isError, true, `${label}[${i}] must fail closed`);
            assert.match(r.content[0].text, /BATCH_TARGET_UNAVAILABLE/);
            assert.equal(writes.length, 0, `${label}[${i}] must NOT dispatch any write`);
          }
          if (expect.maxProbes !== undefined) {
            assert.ok(probes.length <= expect.maxProbes, `${label}[${i}] expected <=${expect.maxProbes} tree probes, got ${probes.length}`);
          }
        }
      } finally {
        await sb.close();
      }
    }

    // Live rootHwnd 0-tree fast path + alive:false / PID conflict rejection + ready.capabilities check
    const sbFast = await createSandbox('uwp-roothwnd-fast');
    try {
      await sbFast.setMockState({
        ...mkState([a], [b]),
        probeTarget: { alive: true, hwnd: 271408, processId: 40988, rootHwnd: 12264102 },
      });
      await sbFast.clearLog();
      const fastRes = await sbFast.call('batch', {
        nativeWindowHandle: 271408,
        processId: 40988,
        finalObservation: 'none',
        steps: [{ action: 'keypress', arguments: { keys: ['Enter'] } }],
      });
      assert.notEqual(fastRes.isError, true, `live rootHwnd fast path must succeed: ${fastRes.content?.[0]?.text}`);
      const fastLog = await sbFast.readLog();
      assert.ok(fastLog.some(e => e.action === 'batch_window_probe'), 'ready.capabilities must enable batch_window_probe without PS1 text scan');
      assert.equal(fastLog.filter(e => e.action === 'tree').length, 0, 'live rootHwnd fast path must do 0 tree probes');
      assert.equal(fastLog.find(e => e.action === 'keypress')?.args?.nativeWindowHandle, 12264102);

      // alive:false on live target -> immediate fail-closed with 0 tree probes
      await sbFast.setMockState({
        ...mkState([a]),
        probeTarget: { alive: false, hwnd: 271408, processId: 40988, rootHwnd: 12264102 },
      });
      await sbFast.clearLog();
      const deadProbeRes = await sbFast.call('batch', {
        nativeWindowHandle: 271408,
        finalObservation: 'none',
        steps: [{ action: 'keypress', arguments: { keys: ['Enter'] } }],
      });
      assert.equal(deadProbeRes.isError, true, 'live target alive:false must fail closed');
      assert.equal((await sbFast.readLog()).filter(e => e.action === 'tree').length, 0, 'alive:false must not run tree probes');

      // PID mismatch on live target -> immediate fail-closed with 0 tree probes
      await sbFast.setMockState({
        ...mkState([a]),
        probeTarget: { alive: true, hwnd: 271408, processId: 40988, rootHwnd: 12264102 },
      });
      await sbFast.clearLog();
      const pidConflictRes = await sbFast.call('batch', {
        nativeWindowHandle: 271408,
        processId: 99999,
        finalObservation: 'none',
        steps: [{ action: 'keypress', arguments: { keys: ['Enter'] } }],
      });
      assert.equal(pidConflictRes.isError, true, 'live target PID mismatch must fail closed');
      assert.equal((await sbFast.readLog()).filter(e => e.action === 'tree').length, 0);
    } finally {
      await sbFast.close();
    }
    results.group1Uwp10CasesAndRootHwndFastPath = 'passed';
  }

  // ============================================================================
  // GROUP 2: B15 P0-1 ($artifact: batch re-bind), P1-1 (tolerated obs keys), P1-4 (sticky foreground hold)
  // ============================================================================
  {
    const approvalSecret = 'w13-test-approval-secret-0123456789abcdef';
    const ledgerFile = path.join(root, 'group2-approval-ledger.json');
    const sbSec = await createSandbox('group2-security', {
      WCU_APPROVAL_SECRET: approvalSecret,
      WCU_APPROVAL_LEDGER: ledgerFile,
      WCU_DSH_HOST: '1',
    });
    try {
      const sid = 'sess-w13-sec';
      const trace = { sessionId: sid, turn: 1, sig: signTraceScope(sid, 1, approvalSecret) };
      const artFile1 = path.join(sbSec.allowedDir, 'report one.txt');
      const artFile2 = path.join(sbSec.allowedDir, 'other file.txt');
      await writeFile(artFile1, 'artifact-one-body', 'utf8');
      await writeFile(artFile2, 'artifact-two-body', 'utf8');
      const bridge = createArtifactBridge({ controlDir: sbSec.controlDir, allowedRoots: [sbSec.allowedDir] });
      const reg1 = bridge.registerArtifact({
        filePath: artFile1,
        sourceLane: 'desktop_dialog',
        origin: 'desktop:#32770',
        sessionId: 'sess-w13-sec',
        allowedRoots: [sbSec.allowedDir],
      });
      const reg2 = bridge.registerArtifact({
        filePath: artFile2,
        sourceLane: 'desktop_dialog',
        origin: 'desktop:#32770',
        sessionId: 'sess-w13-sec',
        allowedRoots: [sbSec.allowedDir],
      });
      assert.ok(reg1?.id && reg2?.id);
      const ref1 = `$artifact:${reg1.id}`;
      const ref2 = `$artifact:${reg2.id}`;

      // B15 P0-1A: launch_app with $artifact: in arguments — unapproved blocked, approved re-binds & succeeds!
      const singleLaunchArgs = { target: 'notepad.exe', arguments: `--open ${ref1}` };
      const unappSingleLaunch = await sbSec.call('launch_app', { ...singleLaunchArgs, _wcuTraceScope: trace });
      assert.equal(unappSingleLaunch.isError, true, 'unapproved launch_app with $artifact: arguments must be blocked');
      assert.match(unappSingleLaunch.content[0].text, /WCU_APPROVAL_REQUIRED/);

      const launchGrant = mintGrant(PFX + 'launch_app', singleLaunchArgs, approvalSecret, Date.now());
      await sbSec.clearLog();
      const appSingleLaunch = await sbSec.call('launch_app', {
        ...singleLaunchArgs,
        _wcuTraceScope: trace,
        _wcuApproval: launchGrant,
      });
      assert.notEqual(appSingleLaunch.isError, true, `approved launch_app($artifact:) must succeed: ${appSingleLaunch.content?.[0]?.text}`);
      const launchCall = (await sbSec.readLog()).find(e => e.action === 'launch_app');
      assert.ok(launchCall?.args?.arguments?.includes('report one.txt'), 'launch_app must receive expanded artifact path');

      // B15 P0-1B: batch set_value & drag with $artifact: files — unapproved blocked, approved re-binds uploadEntries & succeeds; cross-step reuse blocked!
      const batchUploadArgs = {
        nativeWindowHandle: 101,
        finalObservation: 'none',
        steps: [
          { action: 'drag', arguments: { files: [ref1], toElementId: 'uia:rt:101:drop' } },
        ],
      };
      const unappBatchDrag = await sbSec.call('batch', { ...batchUploadArgs, _wcuTraceScope: trace });
      assert.equal(unappBatchDrag.isError, true, 'unapproved batch drag(files:[$artifact:]) must require approval');
      assert.match(unappBatchDrag.content[0].text, /WCU_APPROVAL_REQUIRED/);

      const dragGrant = mintGrant(PFX + 'batch', batchUploadArgs, approvalSecret, Date.now());
      await sbSec.clearLog();
      const dragOk = await sbSec.call('batch', {
        ...batchUploadArgs,
        _wcuTraceScope: trace,
        _wcuApproval: dragGrant,
      });
      assert.notEqual(dragOk.isError, true, `approved batch drag(files:[$artifact:]) must succeed: ${dragOk.content?.[0]?.text}`);
      const dragLogEntry = (await sbSec.readLog()).find(e => e.action === 'drag');
      assert.ok(Array.isArray(dragLogEntry?.args?.files) && dragLogEntry.args.files[0].includes('report one.txt'));

      // Cross-step reuse / unapproved file substitution using a grant minted for ref1 only -> rejected!
      const dragGrant2 = mintGrant(PFX + 'batch', batchUploadArgs, approvalSecret, Date.now());
      const tamperedDrag = await sbSec.call('batch', {
        nativeWindowHandle: 101,
        finalObservation: 'none',
        steps: [
          { action: 'drag', arguments: { files: [ref1], toElementId: 'uia:rt:101:drop' } },
          { action: 'drag', arguments: { files: [ref2], toElementId: 'uia:rt:101:drop' } },
        ],
        _wcuTraceScope: trace,
        _wcuApproval: dragGrant2,
      });
      assert.equal(tamperedDrag.isError, true, 'tampered extra step with unapproved artifact must be rejected');

      // R2 P1-1A: WSL Win32 upload grant path key parity (policy.mjs:503-525)
      assert.equal(
        normalizeUploadGrantPathKey('/mnt/c/Users/Alice/Report.pdf', 'win32', { inWsl: false }),
        'c:\\users\\alice\\report.pdf',
        'WSL /mnt/c/... path for win32 browser must map to lowercase Windows drive key',
      );
      assert.equal(
        normalizeUploadGrantPathKey('/mnt/d/Work/Data.csv', 'win32', {
          inWsl: true,
          convert: (_flag, p) => p === '/mnt/d/Work/Data.csv' ? 'D:\\Work\\Data.csv' : '',
        }),
        'd:\\work\\data.csv',
        'WSL strictWslToWin conversion must produce lowercase Windows drive key',
      );
      assert.equal(
        normalizeUploadGrantPathKey('/mnt/c/Users/Alice/Report.pdf', 'linux', { inWsl: true }),
        '/mnt/c/Users/Alice/Report.pdf',
        'Linux browserFs must preserve POSIX path key',
      );

      // R2 P1-1B: MOTW Zone>=3 launch_app($artifact:) — unapproved still blocked & tainted;
      // explicitly approved launch_app succeeds without burning nonce, then taints subsequent writes!
      const motwFile = path.join(sbSec.allowedDir, 'downloaded-motw-note.txt');
      await writeFile(motwFile, 'internet-downloaded-note', 'utf8');
      let hasRealMotw = false;
      if (process.platform === 'win32') {
        try {
          await writeFile(`${motwFile}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n', 'utf8');
          hasRealMotw = true;
        } catch {}
      }
      const regMotw = bridge.registerArtifact({
        filePath: motwFile,
        sourceLane: 'browser_cdp',
        origin: 'https://downloads.example.test',
        sessionId: 'sess-w13-motw-app',
        allowedRoots: [sbSec.allowedDir],
      });
      assert.ok(regMotw?.id);
      if (hasRealMotw) {
        assert.equal(regMotw.motwZone, 3, 'NTFS Zone.Identifier=3 must register motwZone=3');
      }
      const refMotw = `$artifact:${regMotw.id}`;
      const motwTrace = { sessionId: 'sess-w13-motw-app', turn: 1, sig: signTraceScope('sess-w13-motw-app', 1, approvalSecret) };
      const motwLaunchArgs = { target: 'notepad.exe', arguments: `--open ${refMotw}` };

      // Unapproved MOTW launch_app on its own session -> blocked!
      const regMotwUnapp = bridge.registerArtifact({
        filePath: motwFile,
        sourceLane: 'browser_cdp',
        origin: 'https://downloads.example.test',
        sessionId: 'sess-w13-motw-unapp',
        allowedRoots: [sbSec.allowedDir],
      });
      const motwUnappTrace = { sessionId: 'sess-w13-motw-unapp', turn: 1, sig: signTraceScope('sess-w13-motw-unapp', 1, approvalSecret) };
      const unappMotwRes = await sbSec.call('launch_app', {
        target: 'notepad.exe',
        arguments: `--open $artifact:${regMotwUnapp.id}`,
        _wcuTraceScope: motwUnappTrace,
      });
      assert.equal(unappMotwRes.isError, true, 'unapproved MOTW launch_app($artifact:) MUST be blocked');
      assert.match(unappMotwRes.content[0].text, /WCU_APPROVAL_REQUIRED|WCU_TAINT_ESCALATION_APPROVAL/);

      // Approved MOTW launch_app on clean session -> MUST succeed without burning nonce on self-taint!
      const motwLaunchGrant = mintGrant(PFX + 'launch_app', motwLaunchArgs, approvalSecret, Date.now());
      await sbSec.clearLog();
      const appMotwRes = await sbSec.call('launch_app', {
        ...motwLaunchArgs,
        _wcuTraceScope: motwTrace,
        _wcuApproval: motwLaunchGrant,
      });
      assert.notEqual(appMotwRes.isError, true, `approved MOTW Zone>=3 launch_app($artifact:) must succeed without burning nonce: ${appMotwRes.content?.[0]?.text}`);
      const motwLogCall = (await sbSec.readLog()).find(e => e.action === 'launch_app');
      assert.ok(motwLogCall?.args?.arguments?.includes('downloaded-motw-note.txt'), 'approved MOTW launch_app must dispatch expanded path');
      if (hasRealMotw) {
        // Subsequent unapproved desktop write in the SAME session MUST now inherit the MOTW taint!
        const postMotwWrite = await sbSec.call('type_text', {
          nativeWindowHandle: 101,
          text: 'post-motw-unapproved-write',
          _wcuTraceScope: motwTrace,
        });
        assert.equal(postMotwWrite.isError, true, 'subsequent unapproved write after MOTW launch_app MUST be blocked by taint escalation');
        assert.match(postMotwWrite.content[0].text, /WCU_TAINT_ESCALATION_APPROVAL/);
      }

      // B15 P1-1 / R2 P0-3: REAL hard-gated desktop action (Shift+Delete permanent_delete_shortcut)
      // carrying schema defaults (activate/intervalMs/holdMs/dispatch/includeActionDiffCrop),
      // stripped display args (plan/task), redundant scope:'active_window', and tolerated obs keys
      // MUST pass assertOperation desktopActionKey verification without burning nonce!
      assert.ok(PURE_OBSERVATION_TOLERATED_KEY_SET.has('focusQuery'), 'policy must export PURE_OBSERVATION_TOLERATED_KEY_SET');
      const baseHardKey = { nativeWindowHandle: 101, keys: ['shift', 'delete'] };
      const hardKeyFull = {
        ...baseHardKey,
        task: 2,
        plan: ['Delete temp item'],
        scope: 'active_window',
        compact: true,
        detailLevel: 'compact',
        maxChars: 2000,
        maxLines: 50,
      };
      assert.deepEqual(
        canonicalizeDesktopActionArgsForPolicy('keypress', { ...baseHardKey, compact: true, detailLevel: 'compact', maxChars: 2000, maxLines: 50 }),
        canonicalizeDesktopActionArgsForPolicy('keypress', baseHardKey),
        'policy canonicalization must strip tolerated observation keys identically to server normalizeToleratedToolArgs',
      );
      // 1) Unapproved Shift+Delete MUST be blocked by hardGate!
      const unappHardKey = await sbSec.call('keypress', { ...hardKeyFull, _wcuTraceScope: trace });
      assert.equal(unappHardKey.isError, true, 'unapproved Shift+Delete MUST be blocked by desktop hardGate');
      assert.match(unappHardKey.content[0].text, /WCU_APPROVAL_REQUIRED/);

      // 2) Approved Shift+Delete (with task/plan/scope/detailLevel + schema defaults injected by validateArguments) MUST succeed!
      const hardKeyGrant = mintGrant(PFX + 'keypress', hardKeyFull, approvalSecret, Date.now());
      await sbSec.clearLog();
      const approvedHardKey = await sbSec.call('keypress', {
        ...hardKeyFull,
        _wcuTraceScope: trace,
        _wcuApproval: hardKeyGrant,
      });
      assert.notEqual(approvedHardKey.isError, true, `R2 P0-3: approved hard-gated Shift+Delete with task/detailLevel/defaults must succeed: ${approvedHardKey.content?.[0]?.text}`);
      const hardKeyDispatched = (await sbSec.readLog()).find(e => e.action === 'keypress');
      assert.deepEqual(hardKeyDispatched?.args?.keys, ['shift', 'delete'], 'approved Shift+Delete must actually dispatch to backend');

      // 3) Replaying the same grant nonce MUST still fail closed!
      const replayHardKey = await sbSec.call('keypress', {
        ...hardKeyFull,
        _wcuTraceScope: trace,
        _wcuApproval: hardKeyGrant,
      });
      assert.equal(replayHardKey.isError, true, 'replayed Shift+Delete grant nonce must be rejected');

      // 4) Batch containing an approved hard-gated Shift+Delete step + task + detailLevel MUST also succeed end-to-end!
      const hardBatchArgs = {
        nativeWindowHandle: 101,
        task: 3,
        finalObservation: 'none',
        steps: [
          { action: 'keypress', arguments: { keys: ['shift', 'delete'], detailLevel: 'compact' } },
        ],
      };
      const unappHardBatch = await sbSec.call('batch', { ...hardBatchArgs, _wcuTraceScope: trace });
      assert.equal(unappHardBatch.isError, true, 'unapproved batch with Shift+Delete step must be blocked');
      assert.match(unappHardBatch.content[0].text, /WCU_APPROVAL_REQUIRED/);

      const hardBatchGrant = mintGrant(PFX + 'batch', hardBatchArgs, approvalSecret, Date.now());
      await sbSec.clearLog();
      const appHardBatch = await sbSec.call('batch', {
        ...hardBatchArgs,
        _wcuTraceScope: trace,
        _wcuApproval: hardBatchGrant,
      });
      assert.notEqual(appHardBatch.isError, true, `R2 P0-3: approved batch with hard-gated Shift+Delete step must succeed: ${appHardBatch.content?.[0]?.text}`);
      const hardBatchDispatched = (await sbSec.readLog()).find(e => e.action === 'keypress');
      assert.deepEqual(hardBatchDispatched?.args?.keys, ['shift', 'delete'], 'approved batch Shift+Delete step must dispatch');

      // B15 P1-4: Monotonic sticky batchForegroundHeldInPs across pre-PS error (e.g. #32770 path fence)
      // Step 1 holds foreground in PS; Step 2 fails BEFORE reaching PS (blocked by #32770 path fence) -> finally MUST send release_input!
      await sbSec.setMockState({
        simulateBatchIntermediateForeground: true,
        windows: [
          {
            name: 'Save As',
            className: '#32770',
            processId: 4100,
            processName: 'notepad.exe',
            nativeWindowHandle: 101,
            dialogMeta: { kind: 'save_file', isFileDialog: true },
          },
        ],
        treeByHwnd: {
          '101': {
            id: 'uia:rt:101:dlg',
            controlType: 'Window',
            className: '#32770',
            name: 'Save As',
            nativeWindowHandle: 101,
            processId: 4100,
            children: [
              { id: 'uia:rt:101:edit', controlType: 'Edit', name: 'File name:', automationId: '1001', isEnabled: true, hasKeyboardFocus: true },
              { id: 'uia:rt:101:save', controlType: 'Button', name: 'Save', automationId: '1', isEnabled: true },
            ],
          },
        },
      });
      // Observe dialog so activeModalClassifications knows hwnd 101 is a #32770 Save dialog
      await sbSec.call('accessibility_tree', { nativeWindowHandle: 101, detailLevel: 'outline', _wcuTraceScope: trace });
      await sbSec.clearLog();
      const stickyErrBatch = await sbSec.call('batch', {
        nativeWindowHandle: 101,
        finalObservation: 'none',
        _wcuTraceScope: trace,
        steps: [
          { action: 'click', arguments: { elementId: 'uia:rt:101:edit' } },
          { action: 'type_text', arguments: { text: 'C:\\Windows\\System32\\forbidden.exe' } },
        ],
      });
      assert.equal(stickyErrBatch.isError, true, 'step 2 dangerous path inside #32770 must fail pre-PS');
      assert.match(stickyErrBatch.content[0].text, /WCU_NATIVE_DIALOG_PATH_DENIED/);
      const stickyLog = await sbSec.readLog();
      assert.equal(stickyLog.filter(e => e.action === 'type_text').length, 0, 'step 2 must be blocked before reaching PS');
      const releaseAfterErr = stickyLog.find(e => e.action === 'release_input' && e.args?._wcuBatchStep === true && e.args?._wcuBatchIntermediate === false);
      assert.ok(releaseAfterErr, `B15 P1-4: finally MUST send release_input after pre-PS step error, log=${JSON.stringify(stickyLog.map(x => x.action))}`);

      // B15 P1-4B: Sticky foreground hold also releases after handoffSuspend:true (Confirm Save As overwrite dialog)
      // Also verifies B05 modal cancel exemption allows clicking No button (noButtonId), while Yes triggers handoffSuspend:true!
      await sbSec.setMockState({
        simulateBatchIntermediateForeground: true,
        windows: [
          {
            name: 'Confirm Save As',
            className: '#32770',
            processId: 4100,
            processName: 'notepad.exe',
            nativeWindowHandle: 202,
            dialogMeta: { kind: 'confirm_overwrite', isFileDialog: false },
          },
        ],
        treeByHwnd: {
          '202': {
            id: 'uia:rt:202:root',
            controlType: 'Window',
            className: '#32770',
            name: 'Confirm Save As',
            nativeWindowHandle: 202,
            processId: 4100,
            children: [
              { id: 'uia:rt:202:msg', controlType: 'Text', name: 'report.txt already exists. Do you want to replace it?', isEnabled: true },
              { id: 'uia:rt:202:yes', controlType: 'Button', name: 'Yes', automationId: '6', isEnabled: true },
              { id: 'uia:rt:202:no', controlType: 'Button', name: 'No', automationId: '7', isEnabled: true },
            ],
          },
        },
        checkHwndsMap: { '202': { hwnd: 202, alive: true, visible: true, title: 'Confirm Save As' } },
      });
      await sbSec.call('accessibility_tree', { nativeWindowHandle: 202, detailLevel: 'outline', _wcuTraceScope: trace });
      await sbSec.clearLog();
      // Step 1 clicks No (exempt cancel/no button -> sent to PS with intermediate foreground hold),
      // Step 2 clicks Yes -> blocked pre-PS with handoffSuspend:true -> finally MUST still dispatch release_input!
      const stickyHandoffBatch = await sbSec.call('batch', {
        nativeWindowHandle: 202,
        finalObservation: 'none',
        _wcuTraceScope: trace,
        steps: [
          { action: 'click', arguments: { elementId: 'uia:rt:202:no' } },
          { action: 'click', arguments: { elementId: 'uia:rt:202:yes' } },
        ],
      });
      const handoffData = parsePrimary(stickyHandoffBatch);
      assert.equal(handoffData.handoffSuspend, true, `step 2 on overwrite Yes must trigger handoffSuspend, got: ${JSON.stringify(handoffData)}`);
      const handoffLog = await sbSec.readLog();
      assert.equal(handoffLog.filter(e => e.action === 'click').length, 1, 'step 1 No button must pass cancel exemption while step 2 Yes is blocked pre-PS');
      const releaseAfterHandoff = handoffLog.find(e => e.action === 'release_input' && e.args?._wcuBatchStep === true && e.args?._wcuBatchIntermediate === false);
      assert.ok(releaseAfterHandoff, `B15 P1-4: finally MUST send release_input after handoffSuspend, log=${JSON.stringify(handoffLog.map(x => x.action))}`);

      // Feed real stdio responses back through the host policy. The observation
      // budget, proof of navigation and the single-use signature must all survive.
      {
        const { createHostTaintBridge } = await import('../mcp/dsh-plugin.mjs');
        const host = createHostTaintBridge();
        const sid = 'w13-navigation-receipts';
        const agent = { phase: { kind: 'running', turn: 2 }, session: { id: sid } };
        host.syncPreStep({ sessionId: sid, turn: 2, humanPrompt: 'Check the menu' });
        const hooks = {};
        installHostPolicy({ on(k, f) { hooks[k] = f; } }, { approvalSecret, trajectoryLedger: host.trajectoryLedger, locale: 'zh' });
        const allow = async () => ({ kind: 'allow' });
        const args = { nativeWindowHandle: 420, elementId: 'uia:rt:420-1' };
        const prepare = () => ({ name: PFX + 'invoke', arguments: { ...args }, agent });
        const run = async exec => {
          const res = await hooks['tools/execute'](exec, () => sbSec.call('invoke', exec.arguments));
          host.recordToolResult(exec, args, res);
          assert.ok(!res.isError, res.content?.[0]?.text);
          return parsePrimary(res);
        };
        const windows = [{ nativeWindowHandle: 420, processId: 4100, className: 'Window', name: 'Menu' }];
        await sbSec.setMockState({ windows, invokeMethod: 'ExpandCollapse' });
        await sbSec.call('list_windows', {});
        await sbSec.clearLog();
        for (const method of ['ExpandCollapse', 'Invoke']) {
          await sbSec.setMockState({ windows, invokeMethod: method });
          for (let i = 1; i <= 3; i++) {
            const exec = prepare();
            assert.equal((await hooks['tools/pre-execute'](exec, allow)).kind, 'allow');
            const receipt = await run(exec);
            assert.equal(receipt.v7.pendingSafetyChecks?.[0]?.count, method === 'Invoke' && i === 3 ? 3 : undefined);
          }
        }
        const stale = prepare();
        const approved = prepare();
        for (const exec of [stale, approved]) {
          const prompt = await hooks['tools/pre-execute'](exec, allow);
          assert.equal(prompt.kind, 'ask');
          assert.match(prompt.displayReason, /3 次/);
        }
        assert.equal((await run(approved)).v7.pendingSafetyChecks[0].count, 4);
        await assert.rejects(() => run(stale), /risk count changed/);
        assert.equal((await sbSec.readLog()).filter(e => e.action === 'invoke').length, 7);
        host.onTurnEnd(sid, 2);
        assert.deepEqual(host.trajectoryLedger.getPendingSafetyChecks(sid, 2), []);

        // A batch may itself reach the threshold. Do not replay its earlier steps.
        agent.phase.turn = 3;
        host.syncPreStep({ sessionId: sid, turn: 3 });
        await sbSec.setMockState({ windows, invokeMethod: 'Invoke', returnObservedDiff: true });
        for (let i = 0; i < 2; i++) await run(prepare());
        const batch = { name: PFX + 'batch', agent, arguments: {
          nativeWindowHandle: 420, finalObservation: 'none',
          steps: [{ action: 'invoke', arguments: { elementId: args.elementId } }],
        } };
        const response = await hooks['tools/execute'](batch, () => sbSec.call('batch', batch.arguments));
        host.recordToolResult(batch, {}, response);
        const summary = parsePrimary(response);
        assert.equal(summary.pendingSafetyChecks?.[0]?.count, 3, JSON.stringify(summary).slice(0, 600));
        assert.equal(summary.steps[0].v7?.pendingSafetyChecks?.[0]?.count, 3);
        assert.equal((await hooks['tools/pre-execute'](batch, allow)).kind, 'deny');
        assert.equal((await hooks['tools/pre-execute'](prepare(), allow)).kind, 'ask');
        host.onTurnEnd(sid, 3);
      }

      // On a wizard's nested Yes/No prompt "No" may remove saved settings.
      // Even with a native noButton reference it is not a safe cancellation.
      for (const hidden of [false, true]) {
        const handle = hidden ? 405 : 403;
        const handleId = 'uia:rt:' + handle + ':no';
        const prompt = { className: '#32770', controlType: 'Window', name: 'Setup',
          processId: 4100, nativeWindowHandle: handle, desktop: hidden ? 'background' : 'current',
          children: [{ controlType: 'Text', name: 'Keep personal settings?' },
            { id: handleId, controlType: 'Button', automationId: '7', name: 'No' }] };
        await sbSec.setMockState({
          tree: prompt, windows: [prompt],
          nativeDialog: { kind: 'confirm_choice', ownerHwnd: handle - 1, controls: { noButton: { elementId: handleId } } },
        });
        await sbSec.call('accessibility_tree', { nativeWindowHandle: handle, _wcuTraceScope: trace });
        await sbSec.clearLog();
        for (const [tool, args] of [
          ['invoke', { nativeWindowHandle: handle, elementId: handleId }],
          ['keypress', { nativeWindowHandle: handle - 1, keys: ['ESC'] }],
          ['batch', { nativeWindowHandle: handle, steps: [{ action: 'click', arguments: { elementId: handleId } }] }],
        ]) {
          const res = await sbSec.call(tool, { ...args, _wcuTraceScope: trace });
          const data = parsePrimary(res);
          if (hidden) {
            const failure = tool === 'batch' ? data.steps?.[0] : data;
            assert.equal(failure?.code, 'WCU_BACKGROUND_DESKTOP_LIMIT', JSON.stringify(data));
            assert.equal(failure.outcomeState, 'not_dispatched');
            assert.notEqual(data.handoffSuspend, true);
          } else {
            assert.equal(data.handoff?.reason, 'confirm_choice', JSON.stringify(data));
            assert.equal(data.handoff.allowApproveOnce, false);
          }
        }
        assert.equal((await sbSec.readLog()).filter(e => ['click','invoke','keypress'].includes(e.action)).length, 0);
      }
    } finally {
      await sbSec.close();
    }
    results.group2B15SecurityAndStickyForeground = 'passed';
  }

  // ============================================================================
  // GROUP 3: B05 Cross-Lane Synergy & tools(list_artifacts / reverify_artifact)
  // ============================================================================
  {
    const sbB05 = await createSandbox('group3-b05');
    try {
      // 3A. Bare type_text & set_value, elementId targeting, and ownerWindowHandle targeting
      //     ALL hit #32770 path fence & Class-A modal guards (R2 P1-2)!
      await sbB05.setMockState({
        windows: [
          { name: 'MockApp - Untitled', className: 'Notepad', processId: 4100, processName: 'notepad.exe', nativeWindowHandle: 101 },
          {
            name: 'Save As',
            className: '#32770',
            processId: 4100,
            processName: 'notepad.exe',
            nativeWindowHandle: 303,
            isForeground: true,
            dialogMeta: { kind: 'save_file', isFileDialog: true, ownerHwnd: 101 },
          },
        ],
        treeByHwnd: {
          '303': {
            id: 'uia:rt:303:dlg',
            controlType: 'Window',
            className: '#32770',
            name: 'Save As',
            nativeWindowHandle: 303,
            processId: 4100,
            ownerWindowHandle: 101,
            children: [
              { id: 'uia:rt:303:edit', controlType: 'Edit', name: 'File name:', automationId: '1001', isEnabled: true, hasKeyboardFocus: true },
              { id: 'uia:rt:303:save', controlType: 'Button', name: 'Save', automationId: '1', isEnabled: true },
              { id: 'uia:rt:303:cancel', controlType: 'Button', name: 'Cancel', automationId: '2', isEnabled: true },
            ],
          },
        },
        checkHwndsMap: {
          '303': { hwnd: 303, alive: true, visible: true, title: 'Save As' },
        },
      });
      await sbB05.call('list_windows', {});
      await sbB05.call('accessibility_tree', { nativeWindowHandle: 303, detailLevel: 'outline' });
      const bareDangerType = await sbB05.call('type_text', { text: 'C:\\Windows\\System32\\bad.dll' });
      assert.equal(bareDangerType.isError, true, 'bare type_text with forbidden path must hit #32770 path fence');
      assert.match(bareDangerType.content[0].text, /WCU_NATIVE_DIALOG_PATH_DENIED/);

      // R2 P1-2: set_value without nativeWindowHandle (unknown elementId -> allowActiveHighRiskFallback)
      const bareDangerSetVal = await sbB05.call('set_value', { elementId: 'edit-file-unknown', value: 'C:\\Windows\\System32\\bad.exe' });
      assert.equal(bareDangerSetVal.isError, true, 'R2 P1-2: bare set_value must hit #32770 path fence');
      assert.match(bareDangerSetVal.content[0].text, /WCU_NATIVE_DIALOG_PATH_DENIED/);

      // R2 P1-2: set_value with modal elementId + decoy nativeWindowHandle (999) MUST still resolve modal 303!
      const elemDecoySetVal = await sbB05.call('set_value', { nativeWindowHandle: 999, elementId: 'uia:rt:303:edit', value: 'C:\\Windows\\System32\\decoy.exe' });
      assert.equal(elemDecoySetVal.isError, true, 'R2 P1-2: set_value with modal elementId + decoy HWND must hit #32770 path fence');
      assert.match(elemDecoySetVal.content[0].text, /WCU_NATIVE_DIALOG_PATH_DENIED/);

      // R2 P1-2: set_value targeting parent ownerWindowHandle (101) while Save As (303) is open MUST hit #32770 path fence!
      const ownerSetVal = await sbB05.call('set_value', { nativeWindowHandle: 101, elementId: 'edit-parent', value: 'C:\\Windows\\System32\\via-owner.exe' });
      assert.equal(ownerSetVal.isError, true, 'R2 P1-2: set_value targeting ownerWindowHandle must hit #32770 path fence');
      assert.match(ownerSetVal.content[0].text, /WCU_NATIVE_DIALOG_PATH_DENIED/);

      // R2 P1-3: When check_hwnds is unavailable/times out, obsHwndKey pointing to an unknown/child HWND (e.g. 202 Confirm Save As)
      // MUST NOT falsely declare modal 303 closed!
      await sbB05.setMockState({
        windows: [
          { name: 'MockApp - Untitled', className: 'Notepad', processId: 4100, processName: 'notepad.exe', nativeWindowHandle: 101 },
          {
            name: 'Save As',
            className: '#32770',
            processId: 4100,
            processName: 'notepad.exe',
            nativeWindowHandle: 303,
            isForeground: true,
            dialogMeta: { kind: 'save_file', isFileDialog: true, ownerHwnd: 101 },
          },
        ],
        failCheckHwnds: true,
        overrideActionObsHwnd: 202,
      });
      await sbB05.call('click', { nativeWindowHandle: 303, elementId: 'uia:rt:303:save' });
      const stillFencedAfterChildPopup = await sbB05.call('type_text', { text: 'C:\\Windows\\System32\\child-popup-bypass.exe' });
      assert.equal(stillFencedAfterChildPopup.isError, true, 'R2 P1-3: check_hwnds failure + child/other obsHwnd (202) MUST NOT clear modal 303');
      assert.match(stillFencedAfterChildPopup.content[0].text, /WCU_NATIVE_DIALOG_PATH_DENIED/);

      // R2 P1-2: Class-A Confirm Save As (202, ownerHwnd: 101) blocked via elementId alone AND via parent ownerWindowHandle (101)!
      await sbB05.setMockState({
        windows: [
          { name: 'MockApp - Untitled', className: 'Notepad', processId: 4100, processName: 'notepad.exe', nativeWindowHandle: 101 },
          {
            name: 'Confirm Save As',
            className: '#32770',
            processId: 4100,
            processName: 'notepad.exe',
            nativeWindowHandle: 202,
            dialogMeta: { kind: 'confirm_overwrite', ownerHwnd: 101 },
          },
        ],
        treeByHwnd: {
          '202': {
            id: 'uia:rt:202:root',
            controlType: 'Window',
            className: '#32770',
            name: 'Confirm Save As',
            nativeWindowHandle: 202,
            processId: 4100,
            ownerWindowHandle: 101,
            children: [
              { id: 'uia:rt:202:msg', controlType: 'Text', name: 'saved-doc.txt already exists. Do you want to replace it?', isEnabled: true },
              { id: 'uia:rt:202:yes', controlType: 'Button', name: 'Yes', automationId: '6', isEnabled: true },
              { id: 'uia:rt:202:no', controlType: 'Button', name: 'No', automationId: '7', isEnabled: true },
            ],
          },
        },
        checkHwndsMap: { '202': { hwnd: 202, alive: true, visible: true, title: 'Confirm Save As' } },
      });
      await sbB05.call('list_windows', {});
      await sbB05.call('accessibility_tree', { nativeWindowHandle: 202, detailLevel: 'outline' });
      const classAViaElemRaw = await sbB05.call('click', { elementId: 'uia:rt:202:yes' });
      assert.equal(classAViaElemRaw.isError, true, 'R2 P1-2: Class-A modal click via elementId alone must be blocked');
      const classAViaElemOnly = parsePrimary(classAViaElemRaw);
      assert.equal(classAViaElemOnly.code, 'WORKFLOW_HANDOFF_REQUIRED', `R2 P1-2: Class-A modal click via elementId alone must require handoff, got: ${JSON.stringify(classAViaElemOnly)}`);
      assert.equal(classAViaElemOnly.riskClass, 'A');
      const classAViaOwnerClickRaw = await sbB05.call('click', { nativeWindowHandle: 101, x: 50, y: 50 });
      assert.equal(classAViaOwnerClickRaw.isError, true, 'R2 P1-2: Class-A modal click via ownerWindowHandle (101) must be blocked');
      const classAViaOwnerClick = parsePrimary(classAViaOwnerClickRaw);
      assert.equal(classAViaOwnerClick.code, 'WORKFLOW_HANDOFF_REQUIRED', `R2 P1-2: Class-A modal click via ownerWindowHandle (101) must require handoff, got: ${JSON.stringify(classAViaOwnerClick)}`);
      assert.equal(classAViaOwnerClick.riskClass, 'A');
      const classAViaOwnerEnterRaw = await sbB05.call('keypress', { nativeWindowHandle: 101, keys: ['Enter'] });
      assert.equal(classAViaOwnerEnterRaw.isError, true, 'R2 P1-2: Class-A modal Enter via ownerWindowHandle (101) must be blocked');
      const classAViaOwnerEnter = parsePrimary(classAViaOwnerEnterRaw);
      assert.equal(classAViaOwnerEnter.code, 'WORKFLOW_HANDOFF_REQUIRED', `R2 P1-2: Class-A modal Enter via ownerWindowHandle (101) must require handoff, got: ${JSON.stringify(classAViaOwnerEnter)}`);
      assert.equal(classAViaOwnerEnter.riskClass, 'A');

      // Reconcile 202 closed before continuing 3B on Save As 303
      await sbB05.setMockState({
        windows: [{ name: 'MockApp - Untitled', className: 'Notepad', processId: 4100, processName: 'notepad.exe', nativeWindowHandle: 101 }],
      });
      await sbB05.call('list_windows', {});

      // 3B. Save modal confirm does NOT clearModal while check_hwnds still reports alive:true!
      const saveTarget = path.join(sbB05.allowedDir, 'saved-doc.txt');
      await sbB05.setMockState({
        windows: [
          {
            name: 'Save As',
            className: '#32770',
            processId: 4100,
            processName: 'notepad.exe',
            nativeWindowHandle: 303,
            isForeground: true,
            dialogMeta: { kind: 'save_file', isFileDialog: true, ownerHwnd: 101 },
          },
        ],
        treeByHwnd: {
          '303': {
            id: 'uia:rt:303:dlg',
            controlType: 'Window',
            className: '#32770',
            name: 'Save As',
            nativeWindowHandle: 303,
            processId: 4100,
            ownerWindowHandle: 101,
            children: [
              { id: 'uia:rt:303:edit', controlType: 'Edit', name: 'File name:', automationId: '1001', isEnabled: true, hasKeyboardFocus: true },
              { id: 'uia:rt:303:save', controlType: 'Button', name: 'Save', automationId: '1', isEnabled: true },
            ],
          },
        },
        checkHwndsMap: {
          '303': { hwnd: 303, alive: true, visible: true, title: 'Save As' },
        },
        writeSaveFileOnConfirm: saveTarget,
      });
      await sbB05.call('accessibility_tree', { nativeWindowHandle: 303, detailLevel: 'outline' });
      // Allowed save path succeeds
      const safeType = await sbB05.call('type_text', { nativeWindowHandle: 303, text: saveTarget });
      assert.notEqual(safeType.isError, true, safeType.content?.[0]?.text);
      // Confirm Save while dialog STILL stays open (alive:true) -> modal must remain active!
      await sbB05.call('click', { nativeWindowHandle: 303, elementId: 'uia:rt:303:save' });
      const stillFenced = await sbB05.call('type_text', { text: 'C:\\Windows\\System32\\still-blocked.exe' });
      assert.equal(stillFenced.isError, true, 'modal must NOT be cleared while check_hwnds reports alive:true');
      assert.match(stillFenced.content[0].text, /WCU_NATIVE_DIALOG_PATH_DENIED/);

      // Now dialog actually closes (alive:false) -> confirm clears modal!
      await sbB05.setMockState({
        windows: [{ name: 'MockApp - Untitled', className: 'Notepad', processId: 4100, processName: 'notepad.exe', nativeWindowHandle: 101 }],
        checkHwndsMap: { '303': { hwnd: 303, alive: false, visible: false, title: '' } },
      });
      await sbB05.call('click', { nativeWindowHandle: 303, elementId: 'uia:rt:303:save' });
      const afterCloseType = await sbB05.call('type_text', { nativeWindowHandle: 101, text: 'hello normal window' });
      assert.notEqual(afterCloseType.isError, true, 'after real dismissal modal fence should clear');

      // 3C. drag.files validation (mix with fromElementId rejected) + per-step _resolvedArtifacts isolation
      const mixDrag = await sbB05.call('drag', {
        nativeWindowHandle: 101,
        files: [saveTarget],
        fromElementId: 'uia:rt:101:src',
        toElementId: 'uia:rt:101:dst',
      });
      assert.equal(mixDrag.isError, true, 'mixing drag.files with fromElementId must be rejected');

      // 3D. tools(operation: 'list_artifacts' | 'reverify_artifact')
      const listArtRes = parsePrimary(await sbB05.call('tools', { operation: 'list_artifacts', limit: 10 }));
      assert.equal(listArtRes.ok, true);
      assert.equal(listArtRes.operation, 'list_artifacts');
      assert.ok(listArtRes.count >= 1 && Array.isArray(listArtRes.artifacts), `expected saved artifact listed, got ${JSON.stringify(listArtRes)}`);
      const savedArt = listArtRes.artifacts.find(a => String(a.path || '').includes('saved-doc.txt'));
      assert.ok(savedArt?.id, 'saved-doc.txt must appear in list_artifacts');

      // Mutate file on disk -> reverify_artifact must mint a child revision!
      await writeFile(saveTarget, 'saved-content-v2-mutated', 'utf8');
      const revRes = parsePrimary(await sbB05.call('tools', {
        operation: 'reverify_artifact',
        artifactId: savedArt.id,
        mintRevision: true,
      }));
      assert.equal(revRes.ok, true);
      assert.equal(revRes.operation, 'reverify_artifact');
      assert.equal(revRes.changed, true, 'mutated file must be detected as changed');
      assert.ok(revRes.id && revRes.id !== savedArt.id, `mintRevision:true must mint a new child artifact id, got: ${JSON.stringify(revRes)}`);
      assert.equal(revRes.parentId, savedArt.id);
      assert.equal(revRes.ref, `$artifact:${revRes.id}`);

      // Invalid artifactId -> rejected cleanly
      const badRev = await sbB05.call('tools', { operation: 'reverify_artifact', artifactId: 'art_00000000' });
      assert.equal(badRev.isError, true, 'missing artifactId must fail cleanly');

      // 3E. Batch per-step _resolvedArtifacts isolation: step 1 expands $artifact in set_value, step 2 does not inherit it
      //     Also verify unapproved drag(files:[$artifact:]) requires upload approval.
      const unappDragFiles = await sbB05.call('batch', {
        nativeWindowHandle: 101,
        finalObservation: 'none',
        steps: [
          { action: 'drag', arguments: { files: [revRes.ref], toElementId: 'uia:rt:101:drop' } },
        ],
      });
      assert.equal(unappDragFiles.isError, true, 'unapproved drag(files) must require upload approval');
      assert.match(unappDragFiles.content[0].text, /WCU_APPROVAL_REQUIRED/);

      const isoBatch = await sbB05.call('batch', {
        nativeWindowHandle: 101,
        finalObservation: 'none',
        steps: [
          { action: 'set_value', arguments: { elementId: 'uia:rt:101:pathBox', value: revRes.ref } },
          { action: 'click', arguments: { elementId: 'uia:rt:101:btn1' } },
        ],
      });
      assert.notEqual(isoBatch.isError, true, `per-step artifact batch must succeed: ${isoBatch.content?.[0]?.text}`);

      // 3F. Desktop multi-step backtrack (steps: 2)
      await sbB05.clearLog();
      const btBatch = await sbB05.call('batch', {
        nativeWindowHandle: 101,
        finalObservation: 'none',
        steps: [
          { action: 'click', arguments: { elementId: 'uia:rt:101:btn1' } },
          { action: 'click', arguments: { elementId: 'uia:rt:101:btn2' } },
          { action: 'backtrack', arguments: { backtrack: { steps: 2 } } },
        ],
      });
      // Desktop backtrack either succeeds or cleanly reports unsupported/no-undo, NEVER crashes with NaN HWND
      const btLog = await sbB05.readLog();
      for (const entry of btLog) {
        if (entry.args && Object.hasOwn(entry.args, 'nativeWindowHandle')) {
          assert.ok(Number.isSafeInteger(entry.args.nativeWindowHandle) && entry.args.nativeWindowHandle > 0, `invalid HWND dispatched: ${JSON.stringify(entry)}`);
        }
      }
      assert.ok(btBatch?.content?.[0]?.text, 'backtrack step must return structured response');
    } finally {
      await sbB05.close();
    }
    results.group3B05CrossLaneAndTools = 'passed';
  }

  // ============================================================================
  // GROUP 4: B12 Visual ROI Diff Crop, Grid Single-Overlay, JPEG .jpg, Browser OCR region->clip
  // ============================================================================
  {
    const sbB12 = await createSandbox('group4-b12', {
      WCU_IMAGE_MODE: 'file',
    });
    try {
      // 4A. Desktop includeActionDiffCrop: unwraps .screenshot, passes bounds/origin/scale, writes cropPath & visualEvidence
      await sbB12.setMockState({ screenshotMode: 'diffSeq', returnObservedDiff: true });
      const diffClick = await sbB12.call('click', {
        nativeWindowHandle: 101,
        x: 160,
        y: 245,
        includeActionDiffCrop: true,
      });
      assert.notEqual(diffClick.isError, true, `includeActionDiffCrop click must succeed: ${diffClick.content?.[0]?.text}`);
      const diffData = parsePrimary(diffClick);
      assert.ok(typeof diffData.v7?.visualEvidence?.diffRatio === 'number' && diffData.v7.visualEvidence.diffRatio > 0, `expected diffRatio > 0, got: ${JSON.stringify(diffData)}`);
      assert.ok(typeof diffData.actionDiff?.cropPath === 'string' && diffData.actionDiff.cropPath.endsWith('.png'), `file mode must write cropPath, got: ${JSON.stringify(diffData.actionDiff)}`);
      assert.equal(existsSync(diffData.actionDiff.cropPath), true, 'cropPath file must exist on disk');

      // 4B. Adaptive JPEG file output writes .jpg (not .png)
      await sbB12.setMockState({ screenshotMode: 'jpeg' });
      const jpgShot = parsePrimary(await sbB12.call('screenshot', { nativeWindowHandle: 101 }));
      const savedJpgPath = jpgShot.screenshot?.path ?? jpgShot.path;
      assert.ok(typeof savedJpgPath === 'string' && savedJpgPath.endsWith('.jpg'), `JPEG screenshot must be saved with .jpg extension, got: ${JSON.stringify(jpgShot)}`);
      assert.equal(existsSync(savedJpgPath), true, 'saved .jpg file must exist on disk');

      // 4C. gridCell + grid:'3x3' must NOT overlay a second grid on the cropped cell
      //     (pixel-exact check: without gridCell, server overlays 3x3 grid -> bytes differ from source;
      //      with gridCell:'B2', server skips second-layer 3x3 overlay -> bytes match source verbatim!)
      await sbB12.setMockState({ screenshotMode: 'grid300' });
      const fullGridShot = parsePrimary(await sbB12.call('screenshot', {
        nativeWindowHandle: 101,
        grid: '3x3',
      }));
      const fullGridPath = fullGridShot.screenshot?.path ?? fullGridShot.path;
      const fullGridBuf = await readFile(fullGridPath);
      const srcGridBuf = Buffer.from(GRID_SRC_PNG_B64, 'base64');
      assert.notEqual(fullGridBuf.equals(srcGridBuf), true, 'plain grid:"3x3" without gridCell MUST draw grid overlay');

      await sbB12.clearLog();
      const cellShot = parsePrimary(await sbB12.call('screenshot', {
        nativeWindowHandle: 101,
        grid: '3x3',
        gridCell: 'B2',
      }));
      const cellShotLog = (await sbB12.readLog()).find(e => e.action === 'screenshot');
      assert.equal(cellShotLog?.args?.gridCell, 'B2', 'gridCell must be forwarded to backend');
      const cellPath = cellShot.screenshot?.path ?? cellShot.path;
      assert.ok(cellPath && existsSync(cellPath), 'gridCell screenshot file must exist');
      const cellPngBuf = await readFile(cellPath);
      assert.equal(cellPngBuf.equals(srcGridBuf), true, 'gridCell + grid:"3x3" MUST NOT draw a second-layer grid overlay');

      // 4D. Desktop ocr passes clip & monitor through to backend
      await sbB12.clearLog();
      const deskOcr = parsePrimary(await sbB12.call('ocr', {
        nativeWindowHandle: 101,
        monitor: 0,
        clip: { x: 10, y: 20, width: 100, height: 60 },
      }));
      assert.equal(deskOcr.ok, true);
      const ocrLog = (await sbB12.readLog()).find(e => e.action === 'ocr');
      assert.equal(ocrLog?.args?.monitor, 0, 'desktop ocr must forward monitor');
      assert.deepEqual(ocrLog?.args?.clip, { x: 10, y: 20, width: 100, height: 60 }, 'desktop ocr must forward clip');
    } finally {
      await sbB12.close();
    }

    // 4E. Browser OCR region -> clip conversion & coordinate offset (real headless Chromium!)
    await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
    const port = httpServer.address().port;
    const fixtureUrl = `http://127.0.0.1:${port}/`;
    const sbBrOcr = await createSandbox('group4-browser-ocr', {
      WCU_BROWSER_LANE: 'on',
      WCU_BROWSER_PROFILE: path.join(root, 'br-ocr-profile'),
    });
    try {
      const openTab = parsePrimary(await sbBrOcr.call('set_value', { elementId: 'dsh:new-tab', value: fixtureUrl }));
      const tabId = openTab.opened?.id;
      assert.ok(tabId, 'must open headless browser tab for OCR region test');
      await sbBrOcr.clearLog();
      const brOcr = parsePrimary(await sbBrOcr.call('ocr', {
        browserTab: tabId,
        region: [0.2, 0.2, 0.7, 0.7],
      }));
      assert.equal(brOcr.ok, true, `browser ocr with region must succeed: ${JSON.stringify(brOcr)}`);
      // Mock PS1 returns word at x:20, y:28 inside cropped image; server must offset by viewport region origin (>0)!
      const firstLine = brOcr.lines?.[0];
      assert.ok(firstLine, `expected OCR lines, got: ${JSON.stringify(brOcr)}`);
      let xCoord;
      let yCoord;
      if (typeof firstLine === 'string') {
        const m = /^\[(\d+),(\d+),(\d+),(\d+)\]\s*/.exec(firstLine);
        assert.ok(m, `compact browser OCR line must carry [x,y,w,h] prefix, got: ${firstLine}`);
        xCoord = Number(m[1]);
        yCoord = Number(m[2]);
      } else {
        xCoord = firstLine.boundingBox?.x ?? firstLine.box?.x ?? firstLine.x;
        yCoord = firstLine.boundingBox?.y ?? firstLine.box?.y ?? firstLine.y;
      }
      assert.ok(xCoord > 100 && yCoord > 80, `browser OCR region must offset coords by region origin, got x=${xCoord}, y=${yCoord}`);

      // R2 P1-3B: Switching active browser tab before dismissing a browser-owned OS modal
      // MUST NOT leave a 120s zombie BROWSER_OS_DIALOG_OPEN lock after check_hwnds confirms dismissal!
      const lwBr = parsePrimary(await sbBrOcr.call('list_windows', {}));
      const brPid = lwBr.browserLane?.browsers?.find(b => Number.isInteger(b.processId) && b.processId > 0)?.processId;
      assert.ok(Number.isInteger(brPid) && brPid > 0, 'expected live browser PID for zombie-lock test');
      // Register Save As (707) while tabId is the active tab for brPid
      await sbBrOcr.setMockState({
        windows: [
          { name: 'Browser Save As', className: '#32770', processId: brPid, processName: 'msedge.exe', nativeWindowHandle: 707, dialogMeta: { kind: 'file_save', isFileDialog: true, ownerHwnd: 900 } },
        ],
        treeByHwnd: {
          '707': {
            id: 'uia:rt:707:dlg',
            controlType: 'Window',
            className: '#32770',
            name: 'Browser Save As',
            nativeWindowHandle: 707,
            processId: brPid,
            ownerWindowHandle: 900,
            children: [
              { id: 'uia:rt:707:cancel', controlType: 'Button', name: 'Cancel', automationId: '2', isEnabled: true },
            ],
          },
        },
        checkHwndsMap: { '707': { hwnd: 707, alive: true, visible: true, title: 'Browser Save As' } },
      });
      await sbBrOcr.call('list_windows', {});
      await sbBrOcr.call('accessibility_tree', { nativeWindowHandle: 707, detailLevel: 'outline' });
      // Open a second tab so active tab for brPid drifts from tabId -> tabId2
      const openTab2 = parsePrimary(await sbBrOcr.call('set_value', { elementId: 'dsh:new-tab', value: fixtureUrl }));
      const tabId2 = openTab2.opened?.id;
      assert.ok(tabId2 && tabId2 !== tabId, 'must open second tab to trigger browserTab drift');
      // Dismiss modal 707 with check_hwnds reporting alive:false
      await sbBrOcr.setMockState({
        windows: [{ name: 'MockApp - Untitled', className: 'Notepad', processId: 4100, processName: 'notepad.exe', nativeWindowHandle: 101 }],
        checkHwndsMap: { '707': { hwnd: 707, alive: false, visible: false, title: '' } },
      });
      await sbBrOcr.call('click', { nativeWindowHandle: 707, elementId: 'uia:rt:707:cancel' });
      // tabId MUST be immediately writable (ZERO 120s zombie BROWSER_OS_DIALOG_OPEN lock!)
      const resumeWrite = await sbBrOcr.call('keypress', { browserTab: tabId, keys: ['Tab'] });
      assert.notEqual(resumeWrite.isError, true, `R2 P1-3: tabId must be writable immediately after modal dismissal despite active tab switch: ${resumeWrite.content?.[0]?.text}`);
    } finally {
      await sbBrOcr.close();
    }
    results.group4B12VisualOcrGridJpeg = 'passed';
  }

  // ============================================================================
  // GROUP 5 & 6: Reliability, Slimming, Auto-Delta & Fixed-Prefix Byte Measurements
  // ============================================================================
  {
    const sbSlim = await createSandbox('group56-slimming');
    try {
      // 5A. Calculator '1' '1' '1' (verification:'sent', changed:undefined) must NOT trip loop circuit breaker!
      await sbSlim.setMockState({
        windows: [{ name: 'Calculator', className: 'ApplicationFrameWindow', processId: 47276, processName: 'ApplicationFrameHost.exe', nativeWindowHandle: 101 }],
        actionVerification: 'sent',
      });
      for (let i = 0; i < 4; i++) {
        const pressRes = await sbSlim.call('keypress', { nativeWindowHandle: 101, keys: ['1'] });
        assert.notEqual(pressRes.isError, true, `Calculator digit '1' press #${i + 1} must NOT trip loop circuit breaker: ${pressRes.content?.[0]?.text}`);
        const pressData = parsePrimary(pressRes);
        // Group 6 #5: Routine sent action omits boilerplate verificationNote
        assert.equal(pressData.verificationNote, undefined, 'routine verification:"sent" action must omit boilerplate verificationNote');
      }

      // 5B. batch infers unique desktop nativeWindowHandle from step elementId (uia:rt:101:btn1)
      await sbSlim.clearLog();
      const inferredBatch = await sbSlim.call('batch', {
        finalObservation: 'none',
        steps: [{ action: 'click', arguments: { elementId: 'uia:rt:101:btn1' } }],
      });
      assert.notEqual(inferredBatch.isError, true, `batch HWND inference from elementId must succeed: ${inferredBatch.content?.[0]?.text}`);
      const infClick = (await sbSlim.readLog()).find(e => e.action === 'click');
      assert.equal(infClick?.args?.nativeWindowHandle, 101, 'batch must infer HWND 101 from uia:rt:101:btn1');

      // 5C. def.desktopApps object entries are extracted cleanly (never coerced to "[object object]")
      const parsedApps = [...extractWorkflowDeclaredApps({
        desktopApps: [
          { processName: 'EXCEL.EXE' },
          { appKey: 'wps' },
          { name: 'Notepad.exe' },
          { exe: 'WINWORD.EXE' },
          'calc.exe',
        ],
      })];
      assert.deepEqual(parsedApps, ['excel', 'wps', 'notepad', 'winword', 'calc']);
      assert.equal(parsedApps.includes('[object object]'), false);

      // 6A. list_windows default slimming + real byte reduction measurement + R2 P2-1 untitled visible window preservation
      const rawWindowsFixture = [
        { name: 'Document - Notepad', className: 'Notepad', processId: 4100, processName: 'notepad.exe', nativeWindowHandle: 101, depth: 1, controlType: 'Window', isEnabled: true, isOffscreen: false, hasKeyboardFocus: false, source: 'win32', observationToken: 'tok_101_0123456789abcdef01234567' },
        { name: '', className: 'SysShadow', processId: 4100, processName: 'dwm.exe', nativeWindowHandle: 102, depth: 1, controlType: 'Window', isEnabled: true, isOffscreen: false, hasKeyboardFocus: false, source: 'win32', observationToken: 'tok_102_0123456789abcdef01234567' },
        { name: '', className: 'Shell_TrayGhost', processId: 4100, processName: 'explorer.exe', nativeWindowHandle: 103, depth: 1, controlType: 'Window', isEnabled: true, isOffscreen: false, hasKeyboardFocus: false, source: 'win32', observationToken: 'tok_103_0123456789abcdef01234567' },
        { name: '', className: '#32770', processId: 4100, processName: 'notepad.exe', nativeWindowHandle: 104, depth: 1, controlType: 'Window', isEnabled: true, isOffscreen: false, hasKeyboardFocus: false, source: 'win32', observationToken: 'tok_104_0123456789abcdef01234567', dialogMeta: { kind: 'confirm' } },
        { name: '', className: 'FocusedOverlay', processId: 4100, processName: 'app.exe', nativeWindowHandle: 105, depth: 1, controlType: 'Window', isEnabled: true, isOffscreen: false, hasKeyboardFocus: true, source: 'win32', observationToken: 'tok_105_0123456789abcdef01234567' },
        // R2 P2-1: Untitled visible app window (>=80x60, non-noise class) MUST be preserved!
        { name: '', className: 'Chrome_WidgetWin_1', processId: 4100, processName: 'electron-app.exe', nativeWindowHandle: 106, boundingBox: { x: 40, y: 40, width: 640, height: 480 }, depth: 1, controlType: 'Window', isEnabled: true, isOffscreen: false, hasKeyboardFocus: false, source: 'win32', observationToken: 'tok_106_0123456789abcdef01234567' },
        // R2 P2-1: Untitled background desktop window (non-noise class) MUST be preserved!
        { name: '', className: 'Qt6QWindowIcon', desktop: 'background', processId: 4100, processName: 'bgapp.exe', nativeWindowHandle: 107, depth: 1, controlType: 'Window', isEnabled: true, isOffscreen: false, hasKeyboardFocus: false, source: 'win32', observationToken: 'tok_107_0123456789abcdef01234567' },
        // R2 P2-1: Known noise shadow/IME/tray classes MUST still be dropped even with large bounds!
        { name: '', className: 'YNoteShadowWnd', processId: 4100, processName: 'ynote.exe', nativeWindowHandle: 108, boundingBox: { x: 0, y: 0, width: 900, height: 700 }, depth: 1, controlType: 'Window', isEnabled: true, isOffscreen: false, hasKeyboardFocus: false, source: 'win32', observationToken: 'tok_108_0123456789abcdef01234567' },
        { name: '', className: 'MSCTFIME UI', processId: 4100, processName: 'app.exe', nativeWindowHandle: 109, boundingBox: { x: 0, y: 0, width: 200, height: 120 }, depth: 1, controlType: 'Window', isEnabled: true, isOffscreen: false, hasKeyboardFocus: false, source: 'win32', observationToken: 'tok_109_0123456789abcdef01234567' },
        // R2 P2-1: Tiny (<80x60) & offscreen untitled windows MUST still be dropped!
        { name: '', className: 'TinyHelperWnd', processId: 4100, processName: 'app.exe', nativeWindowHandle: 110, boundingBox: { x: 0, y: 0, width: 40, height: 40 }, depth: 1, controlType: 'Window', isEnabled: true, isOffscreen: false, hasKeyboardFocus: false, source: 'win32', observationToken: 'tok_110_0123456789abcdef01234567' },
        { name: '', className: 'OffscreenAppWnd', processId: 4100, processName: 'app.exe', nativeWindowHandle: 111, boundingBox: { x: -32000, y: -32000, width: 800, height: 600 }, depth: 1, controlType: 'Window', isEnabled: true, isOffscreen: true, hasKeyboardFocus: false, source: 'win32', observationToken: 'tok_111_0123456789abcdef01234567' },
      ];
      const rawListBytes = Buffer.byteLength(JSON.stringify({ ok: true, action: 'list_windows', windows: rawWindowsFixture, observationToken: 'tok_top_0123456789abcdef0123456789' }), 'utf8');
      await sbSlim.setMockState({ windows: rawWindowsFixture, emitListObservationToken: true });
      const slimLwRes = await sbSlim.call('list_windows', {});
      const slimLwText = slimLwRes.content[0].text;
      const slimLw = JSON.parse(slimLwText);
      const slimHwnds = slimLw.windows.map(w => w.nativeWindowHandle);
      assert.deepEqual(slimHwnds, [101, 104, 105, 106, 107], 'list_windows default must keep named, #32770, focused, visible untitled (>=80x60), and background untitled windows while dropping shadow/IME/tiny/offscreen noise');
      assert.equal(slimLw.observationToken, undefined, 'list_windows must omit top-level observationToken');
      const w101 = slimLw.windows.find(w => w.nativeWindowHandle === 101);
      assert.equal(w101.isOffscreen, false, 'visibility must remain explicit for desktop callers');
      for (const defaultKey of ['depth', 'controlType', 'isEnabled', 'hasKeyboardFocus', 'source', 'observationToken']) {
        assert.equal(Object.hasOwn(w101, defaultKey), false, `list_windows must omit default key ${defaultKey}`);
      }
      const w105 = slimLw.windows.find(w => w.nativeWindowHandle === 105);
      assert.equal(w105.hasKeyboardFocus, true, 'non-default hasKeyboardFocus:true must be preserved');
      const slimLwBytes = Buffer.byteLength(slimLwText, 'utf8');
      assert.ok(slimLwBytes < rawListBytes, `list_windows slimming must shrink payload (${slimLwBytes} < ${rawListBytes})`);

      // includeInvisible:true retains all unnamed noise windows too
      const fullLw = parsePrimary(await sbSlim.call('list_windows', { includeInvisible: true }));
      assert.equal(fullLw.windows.length, 11, 'includeInvisible:true must preserve all unnamed windows');

      // 6B. shortcuts filtering (unnamed Custom + system Alt+Space dropped; real shortcuts kept)
      await sbSlim.setMockState({
        windows: [{ name: 'MockApp - Untitled', className: 'Notepad', processId: 4100, processName: 'notepad.exe', nativeWindowHandle: 101 }],
        shortcuts: [
          { controlType: 'Custom', name: '', accessKey: 'Alt+X' },
          { controlType: 'MenuItem', name: 'System', accessKey: 'Alt+Space' },
          { controlType: 'Button', name: 'Save', accessKey: 'Ctrl+S' },
        ],
      });
      const treeSc = parsePrimary(await sbSlim.call('accessibility_tree', { nativeWindowHandle: 101, detailLevel: 'outline' }));
      assert.equal(treeSc.shortcuts?.length, 1, `expected only Save shortcut after filtering, got: ${JSON.stringify(treeSc.shortcuts)}`);
      assert.equal(treeSc.shortcuts[0].name, 'Save');

      // 6C. wait omits elapsedMs
      const waitRes = parsePrimary(await sbSlim.call('wait', { milliseconds: 10 }));
      assert.equal(waitRes.ok, true);
      assert.equal(waitRes.elapsedMs, undefined, 'wait must omit redundant elapsedMs');

      // 6D. batch desktop finalObservation:'auto' enables TreeDeltas on same-HWND baseline & trims noisy telemetry
      const bigChildren = Array.from({ length: 12 }, (_, i) => ({
        id: `uia:rt:101:item-${i}`,
        controlType: 'Button',
        name: `Item ${i}`,
        isEnabled: true,
      }));
      await sbSlim.setMockState({
        windows: [{ name: 'MockApp - Untitled', className: 'Notepad', processId: 4100, processName: 'notepad.exe', nativeWindowHandle: 101 }],
        treeByHwnd: {
          '101': {
            id: 'uia:rt:101:root',
            controlType: 'Window',
            name: 'MockApp - Untitled',
            nativeWindowHandle: 101,
            processId: 4100,
            children: bigChildren,
          },
        },
        returnObservedDiff: true,
      });
      // Establish untruncated baseline on HWND 101
      await sbSlim.call('accessibility_tree', { nativeWindowHandle: 101, detailLevel: 'outline' });
      // Mutate 1 of 12 buttons (<40% change) -> auto finalObservation should emit delta & trim telemetry!
      const updatedChildren = bigChildren.map((c, idx) => idx === 0 ? { ...c, name: 'Item 0 Updated' } : c);
      await sbSlim.setMockState({
        windows: [{ name: 'MockApp - Untitled', className: 'Notepad', processId: 4100, processName: 'notepad.exe', nativeWindowHandle: 101 }],
        treeByHwnd: {
          '101': {
            id: 'uia:rt:101:root',
            controlType: 'Window',
            name: 'MockApp - Untitled',
            nativeWindowHandle: 101,
            processId: 4100,
            children: updatedChildren,
          },
        },
        returnObservedDiff: true,
      });
      const autoDeltaBatch = await sbSlim.call('batch', {
        nativeWindowHandle: 101,
        finalObservation: 'auto',
        steps: [{ action: 'click', arguments: { elementId: 'uia:rt:101:item-0' } }],
      });
      assert.notEqual(autoDeltaBatch.isError, true, autoDeltaBatch.content?.[0]?.text);
      const autoBatchData = parsePrimary(autoDeltaBatch);
      // Clean confirmed step omits repetitive boilerplate v7
      assert.equal(autoBatchData.steps[0].ok, true);
      assert.equal(autoBatchData.steps[0].v7, undefined, 'clean confirmed batch step without diagnostics omits boilerplate v7');
      const finalObsIdx = autoDeltaBatch.content.findIndex(b => b.text === 'Final observation:');
      assert.ok(finalObsIdx >= 0, 'finalObservation:"auto" must emit Final observation');
      const finalObsJson = JSON.parse(autoDeltaBatch.content[finalObsIdx + 1].text);
      assert.equal(finalObsJson.outlineStats?.isDelta, true, `finalObservation:"auto" must auto-use TreeDeltas on same-HWND baseline, got: ${JSON.stringify(finalObsJson.outlineStats)}`);
      for (const noisy of ['treeTimingMs', 'uiaMethod', 'rawNodeCount', 'probeLatencyMs', 'detailLevel', 'viewMode', 'includeOffscreen']) {
        assert.equal(Object.hasOwn(finalObsJson, noisy), false, `desktop batch Final observation must trim telemetry key ${noisy}`);
      }

      // 6E. Fixed-prefix measurements (full, lite, instructions) + 26/12 invariant + learningMode:'off' hides learningInstructions
      const fullTools = (await sbSlim.client.request('tools/list')).tools;
      assert.equal(fullTools.length, 26, 'full mode must advertise exactly 26 tools');
      const fullChars = JSON.stringify({ tools: fullTools }).length;
      const instrDefault = buildServerInstructions({}, TOOL_NAMES);
      const instrLearningOff = buildServerInstructions({ learningMode: 'off' }, TOOL_NAMES);
      assert.ok(instrLearningOff.length < instrDefault.length, 'learningMode:"off" must hide learningInstructions');
      assert.doesNotMatch(instrLearningOff, /学一下/);

      const sbLite = await createSandbox('group6-lite', { WCU_TOOL_MODE: 'lite' });
      let liteChars = 0;
      try {
        const liteTools = (await sbLite.client.request('tools/list')).tools;
        assert.equal(liteTools.length, 12, 'lite mode must advertise exactly 12 tools');
        liteChars = JSON.stringify({ tools: liteTools }).length;
      } finally {
        await sbLite.close();
      }

      assert.ok(fullChars < 53000, `full tools prefix should be slimmed (<53000), got ${fullChars}`);
      assert.ok(liteChars < 30000, `lite tools prefix should be slimmed (<30000), got ${liteChars}`);
      assert.ok(instrDefault.length < 3400, `instructions should be slimmed (<3400), got ${instrDefault.length}`);

      results.metrics = {
        fullToolsChars: fullChars,
        liteToolsChars: liteChars,
        instructionsDefaultChars: instrDefault.length,
        instructionsLearningOffChars: instrLearningOff.length,
        listWindowsRawBytes: rawListBytes,
        listWindowsSlimBytes: slimLwBytes,
        listWindowsSavedPct: Number(((1 - slimLwBytes / rawListBytes) * 100).toFixed(1)),
      };
    } finally {
      await sbSlim.close();
    }
    results.group5And6ReliabilityAndSlimming = 'passed';
  }

  console.log(JSON.stringify({ passed: true, suite: 'v7-iter3-w13-server-ultra', results }, null, 2));
} finally {
  httpServer.close();
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
