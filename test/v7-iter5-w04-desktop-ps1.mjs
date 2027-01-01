// Iteration 5 Wave-4 (I5-W04) Desktop PowerShell Core (`scripts/windows-uia.ps1`) Comprehensive Regression Suite.
// Fully headless / deterministic (ZERO live desktop GUI windows, ZERO live physical input, ZERO host clipboard mutation).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CORE_REFERENCES_PS1 } from './netfx-helpers.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const uiaPath = path.join(repoRoot, 'scripts', 'windows-uia.ps1');
const powershell = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';

const summary = {};

// ============================================================================
// 1. UTF-8 BOM & Static Architectural Redlines
// ============================================================================
{
  const raw = readFileSync(uiaPath);
  assert.deepEqual(
    [...raw.subarray(0, 3)],
    [0xef, 0xbb, 0xbf],
    'scripts/windows-uia.ps1 must keep UTF-8 BOM (EF BB BF) for Windows PowerShell 5.1',
  );
  const src = new TextDecoder('utf-8', { fatal: true }).decode(raw);

  // Hard redlines
  assert.doesNotMatch(src, /\bGetQueueStatus\b/, 'ZERO GetQueueStatus references allowed');
  assert.doesNotMatch(src, /MSPaintApp/, 'ZERO MSPaintApp hardcoding allowed');
  assert.doesNotMatch(
    src,
    /\.GetMethod\(\s*['"]TrySuspendImeForWindow['"]\s*\)/,
    'ZERO single-arg .GetMethod("TrySuspendImeForWindow") calls allowed (AmbiguousMatchException on overloaded native method)',
  );
  assert.doesNotMatch(
    src,
    /\.GetMethod\(\s*['"]TryRestoreImeForWindow['"]\s*\)/,
    'ZERO single-arg .GetMethod("TryRestoreImeForWindow") calls allowed (AmbiguousMatchException on overloaded native method)',
  );

  // Verify no PS7 && / || operators or invalid bare (try { in PowerShell code outside C# here-strings (@' ... '@)
  const psOnly = src.replace(/@'[\s\S]*?\r?\n'@/g, "''");
  assert.doesNotMatch(psOnly, /(?:^|[\s;)}])&&(?=[\s$([])/m, 'No PS7 && operator allowed in PS 5.1 script');
  assert.doesNotMatch(psOnly, /(?:^|[\s;)}])\|\|(?=[\s$([])/m, 'No PS7 || operator allowed in PS 5.1 script');
  assert.doesNotMatch(psOnly, /(?<!\$)\(try\s*\{/, 'PS 5.1 requires $(try { ... }) subexpression syntax, never bare (try { ... })');

  // Group 1 static invariants
  const fgStart = src.indexOf('function Set-WindowForeground {');
  const fgEnd = src.indexOf('$hasGetFg =', fgStart);
  assert.ok(fgStart > 0 && fgEnd > fgStart);
  assert.doesNotMatch(src.slice(fgStart, fgEnd), /Start-Sleep\s+-Milliseconds\s+60/, 'Unconditional 60ms sleep must be removed from Set-WindowForeground');

  const pruneStart = src.indexOf('function Prune-StaleElementRegistry {');
  const pruneEnd = src.indexOf('$script:ObservationOwner =', pruneStart);
  assert.ok(pruneStart > 0 && pruneEnd > pruneStart);
  const pruneBody = src.slice(pruneStart, pruneEnd);
  const pruneCode = pruneBody.replace(/^\s*#.*$/gm, '');
  assert.doesNotMatch(pruneCode, /\bWhere-Object\b|\bSort-Object\b/, 'ElementRegistry batch prune must use O(N) threshold, not Where-Object | Sort-Object');
  assert.match(pruneBody, /4000/);
  assert.match(pruneBody, /2500/);

  // Complete-BorrowedInput: VisiblePopups must NOT be inside the while spin loop
  const cbStart = src.indexOf('function Complete-BorrowedInput {');
  const cbWhileStart = src.indexOf('while ($watch.ElapsedMilliseconds -lt $limit)', cbStart);
  const cbWhileEnd = src.indexOf('Start-Sleep -Milliseconds 10', cbWhileStart);
  assert.ok(cbWhileStart > 0 && cbWhileEnd > cbWhileStart);
  assert.doesNotMatch(src.slice(cbWhileStart, cbWhileEnd), /VisiblePopups/, 'VisiblePopups (EnumWindows) must be moved outside Complete-BorrowedInput spin loop');

  // Capture-Screenshot omits redundant coordinateMapping
  const capStart = src.indexOf('function Capture-Screenshot {');
  const capEnd = src.indexOf('function Get-VisualRegionDigest {', capStart);
  assert.ok(capStart > 0 && capEnd > capStart);
  assert.doesNotMatch(src.slice(capStart, capEnd), /\bcoordinateMapping\b/, 'Redundant coordinateMapping duplicate must be omitted');

  // Persistent loop sweeps dead ChromiumPages every 50 actions
  assert.match(src, /\(\$script:PersistentActionCount % 50\) -eq 0[\s\S]*?Sweep-DeadChromiumPages/);

  // Group 2/3/4 presence markers
  assert.match(src, /function Ensure-UiaStaticRefs\b/);
  assert.match(src, /function Find-VirtualizedContainerItem\b/);
  assert.match(src, /function Get-OfficeComStructuredExcerpt\b/);
  assert.match(src, /function Initialize-QtAccessibility\b/);
  assert.match(src, /function Resolve-GridVisibleOrigin\b/);
  assert.match(src, /function Select-ActiveNotepadDocumentNode\b/);
  assert.match(src, /function Resolve-OcrDragTextSpan\b/);
  assert.match(src, /function Find-OverlayDismissCandidates\b/);
  assert.match(src, /IMC_GETCONVERSIONMODE/);
  assert.match(src, /IMC_SETCONVERSIONMODE/);
  assert.match(src, /NI_COMPOSITIONSTR/);
  assert.match(src, /CPS_CANCEL/);
  assert.match(src, /GetCursorInfo/);
  assert.match(src, /microProbeClean/);

  summary.bomAndStaticRedlines = true;
}

const scratch = mkdtempSync(path.join(os.tmpdir(), 'wcu-iter5-w04-'));
try {
  // ==========================================================================
  // 2. PS 5.1 AST + Real csc.exe /warnaserror Compile + Pure Compiled C# Tests
  // ==========================================================================
  const nativeHarnessPath = path.join(scratch, 'i5-w04-native.ps1');
  const psNativeHarness = String.raw`
param([string]$UiaPath, [string]$ScratchDir, [string]$CoreRefsPath)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
. $CoreRefsPath

function Assert-True { param([bool]$Cond, [string]$Msg) if (-not $Cond) { throw "ASSERT_TRUE FAILED: $Msg" } }
function Assert-Eq { param($Actual, $Expected, [string]$Msg) if ($Actual -ne $Expected) { throw "ASSERT_EQ FAILED ($Msg): expected='$Expected' actual='$Actual'" } }

# 2.1 PS 5.1 Parser 0 errors
$tokens = $null; $parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($UiaPath, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count -gt 0) {
  $msgs = ($parseErrors | ForEach-Object { "L$($_.Extent.StartLineNumber): $($_.Message)" }) -join '; '
  throw "windows-uia.ps1 PS 5.1 AST errors: $msgs"
}

# 2.2 Compile BOTH $script:WcuCs and $script:WcuOcrCs with /warnaserror into os.tmpdir()
$fw = Get-NetFxFrameworkDir
$csc = Join-Path $fw 'csc.exe'
$wcuCsVal = [string]$ast.Find({ param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.VariablePath.UserPath -eq 'script:WcuCs' }, $true).Right.Expression.Value
$wcuOcrVal = [string]$ast.Find({ param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.VariablePath.UserPath -eq 'script:WcuOcrCs' }, $true).Right.Expression.Value

$nativeCs = Join-Path $ScratchDir 'wcu_native.cs'
$nativeDll = Join-Path $ScratchDir 'wcu_native.dll'
[IO.File]::WriteAllText($nativeCs, $wcuCsVal, [Text.Encoding]::UTF8)
$cOut1 = & $csc /nologo /warnaserror /target:library /optimize+ /codepage:65001 "/out:$nativeDll" $nativeCs 2>&1
if ($LASTEXITCODE -ne 0) { throw ("WcuCs csc /warnaserror failed: " + ($cOut1 -join '; ')) }

$ocrCs = Join-Path $ScratchDir 'wcu_ocr.cs'
$ocrDll = Join-Path $ScratchDir 'wcu_ocr.dll'
[IO.File]::WriteAllText($ocrCs, $wcuOcrVal, [Text.Encoding]::UTF8)
$wd = Join-Path $env:SystemRoot 'System32\WinMetadata'
$winmds = @('Windows.Media.winmd','Windows.Storage.winmd','Windows.Graphics.winmd','Windows.Foundation.winmd','Windows.Globalization.winmd') | ForEach-Object { '/r:' + (Join-Path $wd $_) }
$fRefs = @('System.Runtime.dll','System.dll','System.Runtime.WindowsRuntime.dll') | ForEach-Object { '/r:' + (Join-Path $fw $_) }
$cOut2 = & $csc (@('/nologo','/warnaserror','/target:library','/optimize+','/codepage:65001',"/out:$ocrDll") + $winmds + $fRefs + @($ocrCs)) 2>&1
if ($LASTEXITCODE -ne 0) { throw ("WcuOcrCs csc /warnaserror failed: " + ($cOut2 -join '; ')) }

[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes($nativeDll))
if ($PSVersionTable.PSEdition -ne 'Core') {
  [void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes($ocrDll))
}

# 2.3 IME conversion mode bit-clearing + 2-arg/3-arg signatures + zero AmbiguousMatchException audit
Assert-Eq ([WindowsComputerUseNative]::ComputeClearedImeConversionMode(0x0409)) 0x0400 'Clears NATIVE|FULLSHAPE while preserving other IME bits'
Assert-Eq ([WindowsComputerUseNative]::ComputeClearedImeConversionMode(0x0009)) 0 'Clears NATIVE|FULLSHAPE to 0'
Assert-Eq ([WindowsComputerUseNative]::ComputeClearedImeConversionMode(0x0001)) 0 'Clears NATIVE bit'
Assert-Eq ([WindowsComputerUseNative]::ComputeClearedImeConversionMode(0x0008)) 0 'Clears FULLSHAPE bit'
Assert-Eq ([WindowsComputerUseNative]::ComputeClearedImeConversionMode(-1)) -1 'Negative sentinel preserved'
$iw = [IntPtr]::Zero; $pc = -1
Assert-Eq ([WindowsComputerUseNative]::TrySuspendImeForWindow([IntPtr]::Zero, [ref]$iw, [ref]$pc)) -1 '3-arg TrySuspendImeForWindow fails closed on IntPtr.Zero'
Assert-True (-not [WindowsComputerUseNative]::TryRestoreImeForWindow([IntPtr]::Zero, 1, 0x09)) '3-arg TryRestoreImeForWindow fails closed on IntPtr.Zero'

# Audit EVERY single-arg .GetMethod('<name>') on WindowsComputerUseNative / WindowsComputerUseOcr against real compiled types
$uiaRaw = [IO.File]::ReadAllText($UiaPath, [Text.Encoding]::UTF8)
$singleNativeMatches = [regex]::Matches($uiaRaw, '(?:\[WindowsComputerUseNative\]|\$nativeType)\.GetMethod\(\s*[''"]([A-Za-z0-9_]+)[''"]\s*\)')
$checkedNativeMethods = New-Object 'System.Collections.Generic.HashSet[string]'
foreach ($sm in $singleNativeMatches) {
  $mName = $sm.Groups[1].Value
  if ($checkedNativeMethods.Add($mName)) {
    try {
      [void]([WindowsComputerUseNative].GetMethod($mName))
    } catch [System.Reflection.AmbiguousMatchException] {
      throw "AmbiguousMatchException for single-arg [WindowsComputerUseNative].GetMethod('$mName')"
    }
  }
}
$singleOcrMatches = [regex]::Matches($uiaRaw, '\[WindowsComputerUseOcr\]\.GetMethod\(\s*[''"]([A-Za-z0-9_]+)[''"]\s*\)')
if ($PSVersionTable.PSEdition -ne 'Core') {
  foreach ($sm in $singleOcrMatches) {
    $mName = $sm.Groups[1].Value
    try {
      [void]([WindowsComputerUseOcr].GetMethod($mName))
    } catch [System.Reflection.AmbiguousMatchException] {
      throw "AmbiguousMatchException for single-arg [WindowsComputerUseOcr].GetMethod('$mName')"
    }
  }
}
Assert-True ($checkedNativeMethods.Count -gt 10) 'Audited real single-arg GetMethod calls against compiled WindowsComputerUseNative'

# 2.4 GetCursorInfo / ClassifyBusyCursorHandle (<0.1ms check)
Assert-Eq ([WindowsComputerUseNative]::ClassifyBusyCursorHandle([IntPtr]111, [IntPtr]111, [IntPtr]222)) 'wait' 'Classifies IDC_WAIT as wait'
Assert-Eq ([WindowsComputerUseNative]::ClassifyBusyCursorHandle([IntPtr]222, [IntPtr]111, [IntPtr]222)) 'app_starting' 'Classifies IDC_APPSTARTING as app_starting'
Assert-Eq ([WindowsComputerUseNative]::ClassifyBusyCursorHandle([IntPtr]333, [IntPtr]111, [IntPtr]222)) $null 'Normal cursor returns null'
Assert-Eq ([WindowsComputerUseNative]::ClassifyBusyCursorHandle([IntPtr]::Zero, [IntPtr]111, [IntPtr]222)) $null 'Zero cursor returns null'
# Warmup + measure steady-state GetCursorInfo speed
[void][WindowsComputerUseNative]::GetBusyCursorState()
$swCur = [Diagnostics.Stopwatch]::StartNew()
for ($ci = 0; $ci -lt 100; $ci++) { [void][WindowsComputerUseNative]::IsDesktopBusyCursor() }
$swCur.Stop()
Assert-True ($swCur.ElapsedMilliseconds -lt 50) "100x IsDesktopBusyCursor must run well under 50ms (<0.5ms avg; got $($swCur.ElapsedMilliseconds)ms)"

# 2.5 InvokeMethodWithTimeout (fast completion + bounded timeout)
Add-Type -TypeDefinition @'
using System;
using System.Threading;
public class I5TimeoutTarget {
  public string Echo(string a, int b) { return a + ":" + b; }
  public string HangForever() { Thread.Sleep(5000); return "late"; }
}
'@
$tObj = New-Object I5TimeoutTarget
$outVal = $null
$doneFast = [WindowsComputerUseNative]::InvokeMethodWithTimeout($tObj, 'Echo', [object[]]@('ok', 7), 1000, [ref]$outVal)
Assert-True $doneFast 'InvokeMethodWithTimeout completes fast call'
Assert-Eq $outVal 'ok:7' 'InvokeMethodWithTimeout returns method result'
$swTo = [Diagnostics.Stopwatch]::StartNew()
$hangVal = $null
$doneHang = [WindowsComputerUseNative]::InvokeMethodWithTimeout($tObj, 'HangForever', $null, 120, [ref]$hangVal)
$swTo.Stop()
Assert-True (-not $doneHang) 'InvokeMethodWithTimeout returns false on timeout'
Assert-True ($swTo.ElapsedMilliseconds -lt 600) "InvokeMethodWithTimeout exits promptly after 120ms (took $($swTo.ElapsedMilliseconds)ms)"

# 2.6 WinRT OCR winning preprocess mode propagation helpers
if ($PSVersionTable.PSEdition -eq 'Core') {
  $winPs51 = Get-WindowsPowerShellExe
  $ocrSubScript = Join-Path $ScratchDir 'i5-ocr-winrt-check.ps1'
  $ocrSubBody = @'
param([string]$UiaPath, [string]$OcrDll)
$ErrorActionPreference = 'Stop'
function Assert-Eq { param($Actual, $Expected, [string]$Msg) if ($Actual -ne $Expected) { throw "ASSERT_EQ FAILED ($Msg): expected='$Expected' actual='$Actual'" } }
[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes($OcrDll))
$uiaRaw = [IO.File]::ReadAllText($UiaPath, [Text.Encoding]::UTF8)
foreach ($sm in [regex]::Matches($uiaRaw, '\[WindowsComputerUseOcr\]\.GetMethod\(\s*[''"]([A-Za-z0-9_]+)[''"]\s*\)')) {
  $mName = $sm.Groups[1].Value
  try { [void]([WindowsComputerUseOcr].GetMethod($mName)) }
  catch [System.Reflection.AmbiguousMatchException] { throw "AmbiguousMatchException for single-arg [WindowsComputerUseOcr].GetMethod('$mName')" }
}
Assert-Eq ([WindowsComputerUseOcr]::ResolveWinningPreprocessMode($null, 12)) 'normal' 'Non-empty normal pass1 locks normal'
Assert-Eq ([WindowsComputerUseOcr]::ResolveWinningPreprocessMode('invert', 24)) 'invert' 'Non-empty invert pass1 locks invert'
Assert-Eq ([WindowsComputerUseOcr]::ResolveWinningPreprocessMode('color_invert', 8)) 'color_invert' 'Non-empty color_invert pass1 locks color_invert'
Assert-Eq ([WindowsComputerUseOcr]::ResolveWinningPreprocessMode('invert', 0)) $null 'Zero-char pass1 leaves mode unlocked for discovery'
$mDisc = [WindowsComputerUseOcr]::SelectPreprocessModes($null, $true, $false, $true)
Assert-Eq $mDisc.Length 3 'Pass 1 discovery on dark+colored probes 3 modes (-1, 1, 2)'
$mInv = [WindowsComputerUseOcr]::SelectPreprocessModes('invert', $true, $false, $true)
Assert-Eq $mInv.Length 1 'Pass 2/3 with propagated invert runs ONLY 1 mode (67% savings)'
Assert-Eq $mInv[0] 1 'Propagated invert selects mode 1'
$mNorm = [WindowsComputerUseOcr]::SelectPreprocessModes('normal', $true, $false, $true)
Assert-Eq $mNorm.Length 1 'Pass 2/3 with propagated normal runs ONLY 1 mode'
Assert-Eq $mNorm[0] -1 'Propagated normal selects raw bitmap (-1)'
$mCol = [WindowsComputerUseOcr]::SelectPreprocessModes('color_invert', $true, $false, $true)
Assert-Eq $mCol.Length 1 'Pass 2/3 with propagated color_invert runs ONLY 1 mode'
Assert-Eq $mCol[0] 2 'Propagated color_invert selects mode 2'
Write-Output 'I5_OCR_WINRT_OK'
'@
  [IO.File]::WriteAllText($ocrSubScript, $ocrSubBody, [Text.UTF8Encoding]::new($true))
  $ocrSubOut = & $winPs51 -NoProfile -ExecutionPolicy Bypass -File $ocrSubScript -UiaPath $UiaPath -OcrDll $ocrDll 2>&1
  if ($LASTEXITCODE -ne 0 -or ($ocrSubOut -join '; ') -notmatch 'I5_OCR_WINRT_OK') {
    throw "I5 WinRT OCR 5.1 check failed: $($ocrSubOut | Out-String)"
  }
} else {
  Assert-Eq ([WindowsComputerUseOcr]::ResolveWinningPreprocessMode($null, 12)) 'normal' 'Non-empty normal pass1 locks normal'
  Assert-Eq ([WindowsComputerUseOcr]::ResolveWinningPreprocessMode('invert', 24)) 'invert' 'Non-empty invert pass1 locks invert'
  Assert-Eq ([WindowsComputerUseOcr]::ResolveWinningPreprocessMode('color_invert', 8)) 'color_invert' 'Non-empty color_invert pass1 locks color_invert'
  Assert-Eq ([WindowsComputerUseOcr]::ResolveWinningPreprocessMode('invert', 0)) $null 'Zero-char pass1 leaves mode unlocked for discovery'

  $mDisc = [WindowsComputerUseOcr]::SelectPreprocessModes($null, $true, $false, $true)
  Assert-Eq $mDisc.Length 3 'Pass 1 discovery on dark+colored probes 3 modes (-1, 1, 2)'
  $mInv = [WindowsComputerUseOcr]::SelectPreprocessModes('invert', $true, $false, $true)
  Assert-Eq $mInv.Length 1 'Pass 2/3 with propagated invert runs ONLY 1 mode (67% savings)'
  Assert-Eq $mInv[0] 1 'Propagated invert selects mode 1'
  $mNorm = [WindowsComputerUseOcr]::SelectPreprocessModes('normal', $true, $false, $true)
  Assert-Eq $mNorm.Length 1 'Pass 2/3 with propagated normal runs ONLY 1 mode'
  Assert-Eq $mNorm[0] -1 'Propagated normal selects raw bitmap (-1)'
  $mCol = [WindowsComputerUseOcr]::SelectPreprocessModes('color_invert', $true, $false, $true)
  Assert-Eq $mCol.Length 1 'Pass 2/3 with propagated color_invert runs ONLY 1 mode'
  Assert-Eq $mCol[0] 2 'Propagated color_invert selects mode 2'
}

@{
  astZeroErrors = $true
  cscWcuCsZeroWarnings = $true
  cscWcuOcrCsZeroWarnings = $true
  imeConversionBitmask = $true
  busyCursorClassifyAndSpeed = $true
  invokeMethodWithTimeout = $true
  ocrPreprocessPropagation = $true
} | ConvertTo-Json -Compress
`;
  writeFileSync(nativeHarnessPath, '\ufeff' + psNativeHarness, 'utf8');
  const nativeRun = spawnSync(
    powershell,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', nativeHarnessPath, '-UiaPath', uiaPath, '-ScratchDir', scratch, '-CoreRefsPath', CORE_REFERENCES_PS1],
    {
      encoding: 'utf8',
      timeout: 60000,
      env: {
        ...process.env,
        NODE_ENV: 'test',
        WCU_BROWSER_HEADLESS: '1',
        WCU_TEST_NO_TAKEOVER: '1',
        WCU_INDICATOR: '0',
        WCU_BIDI_OFFLINE: '1',
      },
    },
  );
  if (nativeRun.status !== 0) {
    throw new Error(`I5-W04 Native C# harness failed (exit ${nativeRun.status}):\nSTDOUT:\n${nativeRun.stdout}\nSTDERR:\n${nativeRun.stderr}`);
  }
  const nativeLines = nativeRun.stdout.trim().split(/\r?\n/);
  summary.nativeCompiled = JSON.parse(nativeLines[nativeLines.length - 1]);

  // ==========================================================================
  // 3. Headless Behavioral PowerShell Harness (ALL 10 I5-W04 Contract Areas)
  // ==========================================================================
  const behavPath = path.join(scratch, 'i5-w04-behavioral.ps1');
  const dropFile = path.join(scratch, 'sample.txt');
  writeFileSync(dropFile, 'sample-payload', 'utf8');

  const psBehav = String.raw`
param([string]$UiaPath, [string]$ScratchDir, [string]$DropFile)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

function Assert-True { param([bool]$Cond, [string]$Msg) if (-not $Cond) { throw "ASSERT_TRUE FAILED: $Msg" } }
function Assert-Eq { param($Actual, $Expected, [string]$Msg) if ($Actual -ne $Expected) { throw "ASSERT_EQ FAILED ($Msg): expected='$Expected' actual='$Actual'" } }
function Assert-Throws {
  param([scriptblock]$Block, [string]$Pattern, [string]$Msg)
  $threw = $false
  try { & $Block } catch {
    $threw = $true
    if ($Pattern -and $_.Exception.Message -notmatch $Pattern) {
      throw "ASSERT_THROWS ($Msg): expected /$Pattern/, got '$($_.Exception.Message)'"
    }
  }
  if (-not $threw) { throw "ASSERT_THROWS ($Msg): expected exception /$Pattern/, but succeeded" }
}

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

namespace I5Fix {
  public struct Rect {
    public double X, Y, Width, Height;
    public bool IsEmpty { get { return Width <= 0 || Height <= 0; } }
    public Rect(double x, double y, double w, double h) { X = x; Y = y; Width = w; Height = h; }
  }
  public struct Point {
    public double X, Y;
    public Point(double x, double y) { X = x; Y = y; }
  }
}

namespace I5Fix.Automation {
  public class AutomationProperty { public string Name; public AutomationProperty(string n) { Name = n; } }
  public class AutomationPattern { public string Name; public AutomationPattern(string n) { Name = n; } }
  public enum TreeScope { Element = 1, Children = 2, Descendants = 4 }
  public enum AutomationElementMode { None = 0, Full = 1 }
  public class Condition { public static Condition TrueCondition = new Condition(); }
  public class ControlType {
    public string ProgrammaticName;
    public ControlType(string n) { ProgrammaticName = n; }
    public static ControlType Window = new ControlType("ControlType.Window");
    public static ControlType Pane = new ControlType("ControlType.Pane");
    public static ControlType Button = new ControlType("ControlType.Button");
    public static ControlType Edit = new ControlType("ControlType.Edit");
    public static ControlType ComboBox = new ControlType("ControlType.ComboBox");
    public static ControlType Document = new ControlType("ControlType.Document");
    public static ControlType List = new ControlType("ControlType.List");
    public static ControlType ListItem = new ControlType("ControlType.ListItem");
    public static ControlType DataGrid = new ControlType("ControlType.DataGrid");
    public static ControlType DataItem = new ControlType("ControlType.DataItem");
    public static ControlType Table = new ControlType("ControlType.Table");
    public static ControlType TabItem = new ControlType("ControlType.TabItem");
    public static ControlType Dialog = new ControlType("ControlType.Dialog");
    public static ControlType Text = new ControlType("ControlType.Text");
    public static ControlType Header = new ControlType("ControlType.Header");
    public static ControlType HeaderItem = new ControlType("ControlType.HeaderItem");
    public static ControlType Hyperlink = new ControlType("ControlType.Hyperlink");
  }
  public class CacheRequest {
    public TreeScope TreeScope;
    public Condition TreeFilter;
    public AutomationElementMode AutomationElementMode;
    public List<object> Added = new List<object>();
    public void Add(AutomationProperty p) { if (p != null) Added.Add(p); }
    public void Add(AutomationPattern p) { if (p != null) Added.Add(p); }
  }
  public class WindowPattern {
    public static AutomationPattern Pattern = new AutomationPattern("Window");
    public static AutomationProperty IsModalProperty = new AutomationProperty("Window.IsModal");
    public class Info { public bool IsModal = false; }
    public Info Current = new Info();
  }
  public class ValuePattern {
    public static AutomationPattern Pattern = new AutomationPattern("Value");
    public static AutomationProperty ValueProperty = new AutomationProperty("Value.Value");
    public static AutomationProperty IsReadOnlyProperty = new AutomationProperty("Value.IsReadOnly");
    public class Info { public string Value = ""; public bool IsReadOnly = false; }
    public Info Current = new Info();
    public Info Cached = new Info();
  }
  public class TogglePattern {
    public static AutomationPattern Pattern = new AutomationPattern("Toggle");
    public static AutomationProperty ToggleStateProperty = new AutomationProperty("Toggle.ToggleState");
    public class Info { public string ToggleState = "Off"; }
    public Info Current = new Info();
    public Info Cached = new Info();
  }
  public class SelectionItemPattern {
    public static AutomationPattern Pattern = new AutomationPattern("SelectionItem");
    public static AutomationProperty IsSelectedProperty = new AutomationProperty("SelectionItem.IsSelected");
    public class Info { public bool IsSelected = false; }
    public Info Current = new Info();
    public Info Cached = new Info();
  }
  public class ExpandCollapsePattern {
    public static AutomationPattern Pattern = new AutomationPattern("ExpandCollapse");
    public static AutomationProperty ExpandCollapseStateProperty = new AutomationProperty("ExpandCollapse.State");
    public class Info { public string ExpandCollapseState = "Collapsed"; }
    public Info Current = new Info();
    public Info Cached = new Info();
  }
  public class ScrollItemPattern {
    public static AutomationPattern Pattern = new AutomationPattern("ScrollItem");
    public int ScrollIntoViewCalls = 0;
    public void ScrollIntoView() { ScrollIntoViewCalls++; }
  }
  public class RangeValuePattern {
    public static AutomationPattern Pattern = new AutomationPattern("RangeValue");
    public static AutomationProperty ValueProperty = new AutomationProperty("RangeValue.Value");
    public static AutomationProperty MinimumProperty = new AutomationProperty("RangeValue.Min");
    public static AutomationProperty MaximumProperty = new AutomationProperty("RangeValue.Max");
    public static AutomationProperty SmallChangeProperty = new AutomationProperty("RangeValue.Small");
    public static AutomationProperty LargeChangeProperty = new AutomationProperty("RangeValue.Large");
    public static AutomationProperty IsReadOnlyProperty = new AutomationProperty("RangeValue.IsReadOnly");
  }
  public class ScrollPattern {
    public static AutomationPattern Pattern = new AutomationPattern("Scroll");
    public static AutomationProperty VerticallyScrollableProperty = new AutomationProperty("Scroll.VerticallyScrollable");
    public static AutomationProperty VerticalScrollPercentProperty = new AutomationProperty("Scroll.VerticalScrollPercent");
    public static AutomationProperty VerticalViewSizeProperty = new AutomationProperty("Scroll.VerticalViewSize");
    public static AutomationProperty HorizontallyScrollableProperty = new AutomationProperty("Scroll.HorizontallyScrollable");
    public static AutomationProperty HorizontalScrollPercentProperty = new AutomationProperty("Scroll.HorizontalScrollPercent");
  }
  public class InvokePattern { public static AutomationPattern Pattern = new AutomationPattern("Invoke"); }
  public class TablePattern {
    public static AutomationPattern Pattern = new AutomationPattern("Table");
    public class Info {
      public AutomationElement[] Headers = new AutomationElement[0];
      public AutomationElement[] GetColumnHeaders() { return Headers; }
    }
    public Info Current = new Info();
  }
  public class GridPattern {
    public static AutomationPattern Pattern = new AutomationPattern("Grid");
    public class Info { public int RowCount = 0; public int ColumnCount = 0; }
    public Info Current = new Info();
    public Func<int, int, AutomationElement> CellResolver;
    public AutomationElement GetItem(int r, int c) { return CellResolver != null ? CellResolver(r, c) : null; }
  }
  public class GridItemPattern {
    public static AutomationPattern Pattern = new AutomationPattern("GridItem");
    public class Info { public int Row = 0; public int Column = 0; }
    public Info Current = new Info();
  }
  public class VirtualizedItemPattern {
    public static AutomationPattern Pattern = new AutomationPattern("VirtualizedItem");
    public int RealizeCalls = 0;
    public AutomationElement TargetElement = null;
    public void Realize() {
      RealizeCalls++;
      if (TargetElement != null) TargetElement.Current.IsOffscreen = false;
    }
  }
  public class ItemContainerPattern {
    public static AutomationPattern Pattern = new AutomationPattern("ItemContainer");
    public Dictionary<string, AutomationElement> ItemsByName = new Dictionary<string, AutomationElement>(StringComparer.OrdinalIgnoreCase);
    public int FindCalls = 0;
    public int SimulateHangMs = 0;
    public AutomationElement FindItemByProperty(AutomationElement startAfter, AutomationProperty prop, object val) {
      FindCalls++;
      if (SimulateHangMs > 0) System.Threading.Thread.Sleep(SimulateHangMs);
      if (startAfter != null || val == null) return null;
      AutomationElement hit;
      return ItemsByName.TryGetValue(val.ToString(), out hit) ? hit : null;
    }
  }
  public static class Automation {
    public static Condition RawViewCondition = new Condition();
    public static Condition ControlViewCondition = new Condition();
    public static Condition ContentViewCondition = new Condition();
    public static int CompareCalls = 0;
    public static bool Compare(AutomationElement a, AutomationElement b) {
      CompareCalls++;
      return object.ReferenceEquals(a, b);
    }
  }
  public class AutomationElement {
    public static readonly object NotSupported = new object();
    public static AutomationElement RootElement = new AutomationElement();
    public static AutomationElement FocusedElement = null;
    public static Dictionary<long, AutomationElement> HandleMap = new Dictionary<long, AutomationElement>();

    public static AutomationProperty NameProperty = new AutomationProperty("Name");
    public static AutomationProperty AutomationIdProperty = new AutomationProperty("AutomationId");
    public static AutomationProperty ClassNameProperty = new AutomationProperty("ClassName");
    public static AutomationProperty ControlTypeProperty = new AutomationProperty("ControlType");
    public static AutomationProperty BoundingRectangleProperty = new AutomationProperty("BoundingRectangle");
    public static AutomationProperty IsEnabledProperty = new AutomationProperty("IsEnabled");
    public static AutomationProperty IsOffscreenProperty = new AutomationProperty("IsOffscreen");
    public static AutomationProperty HasKeyboardFocusProperty = new AutomationProperty("HasKeyboardFocus");
    public static AutomationProperty ProcessIdProperty = new AutomationProperty("ProcessId");
    public static AutomationProperty NativeWindowHandleProperty = new AutomationProperty("NativeWindowHandle");
    public static AutomationProperty RuntimeIdProperty = new AutomationProperty("RuntimeId");
    public static AutomationProperty FrameworkIdProperty = new AutomationProperty("FrameworkId");
    public static AutomationProperty IsPasswordProperty = new AutomationProperty("IsPassword");
    public static AutomationProperty LocalizedControlTypeProperty = new AutomationProperty("LocalizedControlType");
    public static AutomationProperty AcceleratorKeyProperty = new AutomationProperty("AcceleratorKey");
    public static AutomationProperty AccessKeyProperty = new AutomationProperty("AccessKey");
    public static AutomationProperty HelpTextProperty = new AutomationProperty("HelpText");
    public static AutomationProperty ItemStatusProperty = new AutomationProperty("ItemStatus");

    public class Info {
      public string Name = "";
      public string AutomationId = "";
      public string ClassName = "";
      public ControlType ControlType = ControlType.Pane;
      public I5Fix.Rect BoundingRectangle = new I5Fix.Rect(0, 0, 100, 30);
      public bool IsEnabled = true;
      public bool IsOffscreen = false;
      public bool HasKeyboardFocus = false;
      public int ProcessId = 100;
      public int NativeWindowHandle = 0;
      public string FrameworkId = "Win32";
      public bool IsPassword = false;
      public string LocalizedControlType = "";
      public string AcceleratorKey = "";
      public string AccessKey = "";
      public string HelpText = "";
      public string ItemStatus = "";
    }
    public Info Current = new Info();
    public Info Cached { get { return Current; } }
    public int[] RuntimeId = null;
    public Dictionary<string, object> Patterns = new Dictionary<string, object>();
    public Dictionary<AutomationProperty, object> CachedProps = new Dictionary<AutomationProperty, object>();
    public bool ThrowOnCachedPropRead = false;
    public int TryGetPatternCalls = 0;
    public int RuntimeIdReadCalls = 0;
    public AutomationElement Parent = null;
    public List<AutomationElement> Children = new List<AutomationElement>();
    public AutomationElement NextSiblingOverride = null;

    public void AddChild(AutomationElement ch) { ch.Parent = this; Children.Add(ch); }
    public int[] GetRuntimeId() { return RuntimeId; }
    public AutomationElement GetUpdatedCache(CacheRequest req) { return this; }
    public object GetCachedPropertyValue(AutomationProperty prop) { return GetCachedPropertyValue(prop, false); }
    public object GetCachedPropertyValue(AutomationProperty prop, bool ignoreDefault) {
      if (prop == RuntimeIdProperty) {
        RuntimeIdReadCalls++;
        return RuntimeId;
      }
      if (ThrowOnCachedPropRead) throw new InvalidOperationException("Simulated cache miss");
      object val;
      if (CachedProps.TryGetValue(prop, out val)) return val;
      return NotSupported;
    }
    public object GetCachedPattern(AutomationPattern pat) {
      object o;
      return (pat != null && Patterns.TryGetValue(pat.Name, out o)) ? o : null;
    }
    public bool TryGetCurrentPattern(AutomationPattern pat, out object result) {
      TryGetPatternCalls++;
      if (pat != null && Patterns.TryGetValue(pat.Name, out result)) return true;
      result = null;
      return false;
    }
    public void SetFocus() {}
    public static AutomationElement FromHandle(IntPtr hwnd) {
      AutomationElement el;
      return HandleMap.TryGetValue(hwnd.ToInt64(), out el) ? el : null;
    }
    public static AutomationElement FromPoint(I5Fix.Point pt) { return null; }
  }
  public class TreeWalker {
    public static TreeWalker ControlViewWalker = new TreeWalker();
    public static TreeWalker RawViewWalker = new TreeWalker();
    public AutomationElement GetParent(AutomationElement el) { return el != null ? el.Parent : null; }
    public AutomationElement GetParent(AutomationElement el, CacheRequest cr) { return GetParent(el); }
    public AutomationElement GetFirstChild(AutomationElement el) { return (el != null && el.Children.Count > 0) ? el.Children[0] : null; }
    public AutomationElement GetFirstChild(AutomationElement el, CacheRequest cr) { return GetFirstChild(el); }
    public AutomationElement GetNextSibling(AutomationElement el) {
      if (el == null) return null;
      if (el.NextSiblingOverride != null) return el.NextSiblingOverride;
      if (el.Parent == null) return null;
      int idx = el.Parent.Children.IndexOf(el);
      return (idx >= 0 && idx + 1 < el.Parent.Children.Count) ? el.Parent.Children[idx + 1] : null;
    }
    public AutomationElement GetNextSibling(AutomationElement el, CacheRequest cr) { return GetNextSibling(el); }
  }
}

public static class WcuClipboardLease {
  public static int DropCalls = 0, HtmlCalls = 0, DisposeCalls = 0;
  public static void Reset() { DropCalls = 0; HtmlCalls = 0; DisposeCalls = 0; }
  public sealed class Lease : IDisposable {
    public bool IsCompleted = true, Restored = true, RestorationFailed = false, NativePasteCompleted = false;
    public bool AnonymousRendered = false, PrePasteReadConfirmed = false, HtmlRendered = true, FileDropRendered = true;
    public long RequestWindow = 0; public uint RequestProcessId = 200;
    public bool IsStillValidForPaste() { return true; }
    public void MarkPasteDispatching(IntPtr h) {}
    public void MarkPasteSent(IntPtr h) {}
    public bool TryPasteNative(IntPtr h) { return false; }
    public bool Complete(int ms) { return true; }
    public void Dispose() { DisposeCalls++; }
  }
  public static Lease CreateFileDropLease(string[] files, bool restore, int pid) { DropCalls++; return new Lease(); }
  public static Lease CreateHtmlLease(string html, string plain, bool restore, int pid) { HtmlCalls++; return new Lease(); }
}

public static class WindowsComputerUseNative {
  public struct POINT { public int x, y; }
  public struct RECT { public int left, top, right, bottom; }
  public static long Front = 2000;
  public static long FocusedChild = 0;
  public static bool BusyCursor = false;
  public static bool StuckPaintPending = false;
  public static bool WmNullResponsive = true;
  public static int VisiblePopupsCalls = 0;
  public static int GiveForegroundCalls = 0;
  public static bool GiveForegroundSucceeds = true;
  public static int ImeSuspend3Calls = 0;
  public static int ImeRestore3Calls = 0;
  public static int LastRestoredConv = -1;
  public static int WmGetObjectCalls = 0;
  public static List<long> WmGetObjectHwnds = new List<long>();
  public static Dictionary<long, bool> AliveWindows = new Dictionary<long, bool>();
  public static Dictionary<long, string> Classes = new Dictionary<long, string>();
  public static Dictionary<long, string> Titles = new Dictionary<long, string>();
  public static Dictionary<long, uint> Pids = new Dictionary<long, uint>();
  public static List<string> SentChords = new List<string>();
  public static IntPtr[] MockChromiumRenderers = new IntPtr[0];

  public static void Reset() {
    Front = 2000; FocusedChild = 0; BusyCursor = false; StuckPaintPending = false; WmNullResponsive = true;
    VisiblePopupsCalls = 0; GiveForegroundCalls = 0; GiveForegroundSucceeds = true;
    ImeSuspend3Calls = 0; ImeRestore3Calls = 0; LastRestoredConv = -1;
    WmGetObjectCalls = 0; WmGetObjectHwnds.Clear();
    AliveWindows.Clear(); Classes.Clear(); Titles.Clear(); Pids.Clear(); SentChords.Clear();
    MockChromiumRenderers = new IntPtr[0];
  }
  public static bool IsDesktopBusyCursor() { return BusyCursor; }
  public static string GetBusyCursorState() { return BusyCursor ? "wait" : null; }
  public static bool IsWindow(IntPtr h) {
    bool v;
    if (AliveWindows.TryGetValue(h.ToInt64(), out v)) return v;
    return h != IntPtr.Zero;
  }
  public static bool IsWindowVisible(IntPtr h) { return IsWindow(h); }
  public static bool IsWindowEnabled(IntPtr h) { return true; }
  public static bool IsIconic(IntPtr h) { return false; }
  public static bool IsResponsive(IntPtr h) { return true; }
  public static bool IsTopmostWindow(IntPtr h) { return false; }
  public static string ProbeWindowStatus(IntPtr h, uint ms) { return "responsive"; }
  public static IntPtr GetForegroundWindow() { return new IntPtr(Front); }
  public static IntPtr FocusedWindow(IntPtr h) { return FocusedChild != 0 ? new IntPtr(FocusedChild) : h; }
  public static bool GetCursorPos(out POINT p) { p = new POINT { x = 10, y = 10 }; return true; }
  public static bool SetCursorPos(int x, int y) { return true; }
  public static bool RequestPaint(IntPtr h) { return StuckPaintPending; }
  public static bool PaintPending(IntPtr h) { return StuckPaintPending; }
  public static IntPtr FindModalBlocker(IntPtr h) { return IntPtr.Zero; }
  public static bool GiveForeground(IntPtr h) { GiveForegroundCalls++; if (GiveForegroundSucceeds) Front = h.ToInt64(); return GiveForegroundSucceeds; }
  public static long[] VisiblePopups(uint pid) { VisiblePopupsCalls++; return new long[0]; }
  public static IntPtr GetWindow(IntPtr h, uint cmd) { return IntPtr.Zero; }
  public static int GetWindowText(IntPtr h, StringBuilder sb, int max) {
    string t; if (!Titles.TryGetValue(h.ToInt64(), out t)) t = "Win";
    sb.Append(t); return t.Length;
  }
  public static int GetClassName(IntPtr h, StringBuilder sb, int max) {
    string c; if (!Classes.TryGetValue(h.ToInt64(), out c)) c = "TestWin";
    sb.Append(c); return c.Length;
  }
  public static uint GetWindowThreadProcessId(IntPtr h, out uint pid) {
    if (!Pids.TryGetValue(h.ToInt64(), out pid)) pid = 200u;
    return 1u;
  }
  public static IntPtr SendMessageTimeout(IntPtr hwnd, uint msg, UIntPtr wParam, IntPtr lParam, uint flags, uint timeoutMs, out UIntPtr res) {
    res = UIntPtr.Zero;
    if (msg == 0x003Du && lParam.ToInt64() == -4L) {
      WmGetObjectCalls++;
      WmGetObjectHwnds.Add(hwnd.ToInt64());
      return new IntPtr(1);
    }
    if (msg == 0u) return WmNullResponsive ? new IntPtr(1) : IntPtr.Zero;
    return new IntPtr(1);
  }
  public static int TrySuspendImeForWindow(IntPtr targetHwnd, out IntPtr imeWnd, out int previousConversionMode) {
    ImeSuspend3Calls++;
    imeWnd = new IntPtr(9999);
    previousConversionMode = 0x0409; // NATIVE | FULLSHAPE
    return 1;
  }
  public static bool TryRestoreImeForWindow(IntPtr imeWnd, int previousOpenStatus, int previousConversionMode) {
    ImeRestore3Calls++;
    LastRestoredConv = previousConversionMode;
    return true;
  }
  public static bool SendKeyChord(string[] keys) {
    SentChords.Add(string.Join("+", keys));
    return true;
  }
  public static IntPtr[] ChromiumRenderers(IntPtr hwnd, int limit) { return MockChromiumRenderers; }
  public static bool InvokeMethodWithTimeout(object target, string methodName, object[] args, int timeoutMs, out object result) {
    object localRes = null;
    bool done = false;
    var th = new System.Threading.Thread(delegate() {
      localRes = target.GetType().InvokeMember(methodName, System.Reflection.BindingFlags.InvokeMethod | System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.Instance, null, target, args);
      done = true;
    });
    th.IsBackground = true;
    th.Start();
    if (!th.Join(timeoutMs)) { result = null; return false; }
    result = localRes;
    return done;
  }
}
'@

# Load shipped functions from windows-uia.ps1 AST
$srcText = [IO.File]::ReadAllText($UiaPath, [Text.Encoding]::UTF8)
$tks = $null; $errs = $null
$uiaAst = [Management.Automation.Language.Parser]::ParseInput($srcText, [ref]$tks, [ref]$errs)
if ($errs.Count -gt 0) { throw "Parse failed" }

$fnNames = @(
  'Get-Prop','Invoke-Safe','Get-ControlTypeName','Convert-Rect','Trim-SafeUtf16','Remove-BenignBidiMarks',
  'Ensure-UiaStaticRefs','New-ElementCacheRequest','Prune-StaleElementRegistry','Register-ObservedElement',
  'Convert-ElementInfo','Set-WindowForeground','Get-ElementStateSnapshot',
  'Find-OverlayDismissCandidates','Find-InProcessDialogOrOverlay',
  'Find-NearestInteractiveControl','Add-ActionMicroProbe','Assert-PointOnTarget','Complete-BorrowedInput',
  'Get-OcrWordBounds','Find-OcrWordRun','Resolve-OcrDragTextSpan','Convert-Tree',
  'Enter-ImeGuardForWindow','Exit-ImeGuardForWindow','Convert-HtmlToPlainFallback','Invoke-RichClipboardPaste','Type-Text','Test-ShouldGuardImeForKeySequence',
  'Capture-Screenshot','Test-IsSupportedNativeDialogClass','Resolve-NativeDialogControls',
  'Sweep-DeadChromiumPages','Initialize-ChromiumPages','Test-IsQtOrWeixinWindow','Initialize-QtAccessibility',
  'Format-TableStructuredTsvAndHtml','Resolve-GridVisibleOrigin','Invoke-BoundedObjectMethod',
  'Find-VirtualizedContainerItem','Test-IsOfficeBusyRpcError','Get-OfficeComStructuredExcerpt',
  'Get-ElementStructuredExcerpt','Format-DesktopOutline','Get-TreeDerivedSignals','Select-ActiveNotepadDocumentNode'
)
foreach ($fn in $fnNames) {
  $node = $uiaAst.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $fn }, $true)
  if ($null -eq $node) { throw "Missing function in windows-uia.ps1: $fn" }
  $code = $node.Extent.Text.Replace('System.Windows.Automation', 'I5Fix.Automation').Replace('System.Windows.Point', 'I5Fix.Point')
  Invoke-Expression $code
}

# Minimal stubs
$script:ElementGeneration = [long]1
$script:ElementRegistry = @{}
$script:ChromiumPages = @{}
$script:ChromiumWindowStatusCache = @{}
$script:QtWokenWindows = @{}
$script:ObservationOwner = @{ nativeWindowHandle = [int64]2000; processId = [uint32]200; className = 'TestWin' }
$script:WcuLowDisruption = $false
$script:WcuImageData = $true
function Test-PrivacyCurtainActive { return $false }
function Test-IsCredentialWindow { param([long]$Hwnd = 0) return $false }
function Test-IsPasswordElement { param([object]$Element = $null, [long]$Hwnd = 0) return ($null -ne $Element -and [bool]$Element.Current.IsPassword) }
function Test-Win32PasswordHwnd { param([long]$Hwnd = 0) return $false }
function Test-IsShellChromeWindow { param([long]$Hwnd = 0) return $false }
function Test-SameWindowFamily { param([long]$ElementHwnd, [long]$TargetHwnd) return ($ElementHwnd -eq $TargetHwnd) }
function Test-InputWindow { param([long]$Candidate, [long]$Target, [hashtable]$State = $null) return ($Candidate -eq $Target) }
function Get-WindowProcessId { param([long]$Hwnd = 0) $p=[uint32]0; [void][WindowsComputerUseNative]::GetWindowThreadProcessId([IntPtr]$Hwnd,[ref]$p); return $p }
function Get-ProcessImageBaseName { param([int]$ProcessId = 0) return 'testapp.exe' }
function Get-WindowProbeStatus { param([long]$Hwnd = 0, [int]$TimeoutMs = 80) return 'responsive' }
function Get-RootWindow { param([long]$Hwnd = 0) return $Hwnd }
function Get-ElementWindow { param([object]$Element) if ($null -ne $Element -and $Element.Current.NativeWindowHandle -gt 0) { return [int64]$Element.Current.NativeWindowHandle }; return [int64]2000 }
function Assert-NativeInputTarget { param([long]$Hwnd = 0) }
function Test-TreeBudget { param($Traversal) return $true }
function Test-Failsafe { param([switch]$Corner) return $true }
function Ensure-ClipboardHelperLoaded {}
function Begin-ClipboardLease {
  param($Text, $RestoreClipboard)
  return (New-Object WcuClipboardLease+Lease)
}
function Get-InputWindowAt { param([int]$X, [int]$Y) return [int64]$script:MockCoverHwnd }
function Measure-ChromiumRendererOnce { param([IntPtr]$Renderer, [int]$LimitMs = 250, [bool]$NeedContent = $true) return @{ ready = $false; facts = $null } }

$res = [ordered]@{}

# ============================================================================
# T1: Get-ElementStateSnapshot distinguishes NotSupported (0 live RPCs) vs exception (fallback)
# ============================================================================
$btnEl = New-Object I5Fix.Automation.AutomationElement
$btnEl.Current.ControlType = [I5Fix.Automation.ControlType]::Button
$btnEl.Current.Name = 'Plain Button'
$btnEl.Current.IsPassword = $false
$snapPlain = Get-ElementStateSnapshot -Element $btnEl
Assert-Eq $snapPlain $null 'Plain button with NotSupported properties returns null state'
Assert-Eq $btnEl.TryGetPatternCalls 0 'NotSupported cached properties MUST fire 0 live TryGetCurrentPattern COM RPCs'

$cachedToggleEl = New-Object I5Fix.Automation.AutomationElement
$cachedToggleEl.Current.ControlType = [I5Fix.Automation.ControlType]::Button
$cachedToggleEl.Current.Name = 'Bold'
$cachedToggleEl.Current.IsPassword = $false
$cachedToggleEl.CachedProps[[I5Fix.Automation.TogglePattern]::ToggleStateProperty] = 'On'
$snapCached = Get-ElementStateSnapshot -Element $cachedToggleEl
Assert-Eq $snapCached['toggleState'] 'On' 'Cached ToggleState returned directly'
Assert-Eq $cachedToggleEl.TryGetPatternCalls 0 'Other NotSupported properties still fire 0 live RPCs'

$missEl = New-Object I5Fix.Automation.AutomationElement
$missEl.Current.ControlType = [I5Fix.Automation.ControlType]::Edit
$missEl.Current.Name = 'Title'
$missEl.Current.IsPassword = $false
$missEl.ThrowOnCachedPropRead = $true
$vpLive = New-Object I5Fix.Automation.ValuePattern
$vpLive.Current.Value = 'LiveFallbackValue'
$missEl.Patterns['Value'] = $vpLive
$snapMiss = Get-ElementStateSnapshot -Element $missEl
Assert-Eq $snapMiss['value'] 'LiveFallbackValue' 'Cache-read exception still falls back to live TryGetCurrentPattern'
Assert-True ($missEl.TryGetPatternCalls -gt 0) 'Cache exception triggers live pattern fallback'
$res.stateSnapshotZeroWastedRpcs = $true

# ============================================================================
# T2: Convert-Tree 1x RuntimeId read + 0x Automation.Compare + ScrollPattern outline
# ============================================================================
[I5Fix.Automation.Automation]::CompareCalls = 0
$rootWin = New-Object I5Fix.Automation.AutomationElement
$rootWin.Current.ControlType = [I5Fix.Automation.ControlType]::Window
$rootWin.Current.Name = 'MainApp'
$rootWin.RuntimeId = [int[]]@(42, 100)
$scrollList = New-Object I5Fix.Automation.AutomationElement
$scrollList.Current.ControlType = [I5Fix.Automation.ControlType]::List
$scrollList.Current.Name = 'Feed'
$scrollList.RuntimeId = [int[]]@(42, 101)
$scrollList.CachedProps[[I5Fix.Automation.ScrollPattern]::VerticallyScrollableProperty] = $true
$scrollList.CachedProps[[I5Fix.Automation.ScrollPattern]::VerticalScrollPercentProperty] = 20.0
$scrollList.CachedProps[[I5Fix.Automation.ScrollPattern]::VerticalViewSizeProperty] = 35.0
$nonScrollPane = New-Object I5Fix.Automation.AutomationElement
$nonScrollPane.Current.ControlType = [I5Fix.Automation.ControlType]::Pane
$nonScrollPane.Current.Name = 'StaticPanel'
$nonScrollPane.RuntimeId = [int[]]@(42, 102)
$nonScrollPane.CachedProps[[I5Fix.Automation.ScrollPattern]::VerticallyScrollableProperty] = $true
$nonScrollPane.CachedProps[[I5Fix.Automation.ScrollPattern]::VerticalScrollPercentProperty] = 0.0
$nonScrollPane.CachedProps[[I5Fix.Automation.ScrollPattern]::VerticalViewSizeProperty] = 100.0
$childA = New-Object I5Fix.Automation.AutomationElement; $childA.Current.Name = 'A'; $childA.RuntimeId = [int[]]@(42, 201)
$childB = New-Object I5Fix.Automation.AutomationElement; $childB.Current.Name = 'B'; $childB.RuntimeId = [int[]]@(42, 202)
$childB.NextSiblingOverride = $childA # simulated sibling cycle!
$scrollList.AddChild($childA); $scrollList.AddChild($childB)
$rootWin.AddChild($scrollList); $rootWin.AddChild($nonScrollPane)

$crCompact = New-ElementCacheRequest 'compact'
Assert-True ($crCompact.Added.Contains([I5Fix.Automation.ScrollPattern]::VerticallyScrollableProperty)) 'CacheRequest piggybacks VerticallyScrollableProperty'
Assert-True ($crCompact.Added.Contains([I5Fix.Automation.ScrollPattern]::VerticalScrollPercentProperty)) 'CacheRequest piggybacks VerticalScrollPercentProperty'
Assert-True ($crCompact.Added.Contains([I5Fix.Automation.ScrollPattern]::VerticalViewSizeProperty)) 'CacheRequest piggybacks VerticalViewSizeProperty'
Assert-True ($crCompact.Added.Contains([I5Fix.Automation.ScrollPattern]::HorizontallyScrollableProperty)) 'CacheRequest piggybacks HorizontallyScrollableProperty'
Assert-True ($crCompact.Added.Contains([I5Fix.Automation.ScrollPattern]::HorizontalScrollPercentProperty)) 'CacheRequest piggybacks HorizontalScrollPercentProperty'

$cnt = 0
$trav = @{ watch = [Diagnostics.Stopwatch]::StartNew(); budgetMs = 5000; cache = $crCompact; walker = [I5Fix.Automation.TreeWalker]::ControlViewWalker; reason = $null; error = $null; providerErrors = 0; maxProviderErrors = 16; cycleSkipped = 0; browserLayout = $true; pruneGeckoOffscreen = $false; countedDepth = 0; structuralDepth = 0 }
$treeOut = Convert-Tree -Element $rootWin -Path 'active' -Depth 0 -MaxDepth 5 -Count ([ref]$cnt) -MaxNodes 100 -DetailLevel 'compact' -Traversal $trav -Owner $script:ObservationOwner
Assert-Eq ([I5Fix.Automation.Automation]::CompareCalls) 0 'Convert-Tree MUST fire 0 live Automation.Compare calls when cached RuntimeIds exist'
Assert-Eq $trav['cycleSkipped'] 1 'Cached RuntimeId detects sibling cycle cleanly'
Assert-Eq $scrollList.RuntimeIdReadCalls 1 'RuntimeIdProperty read ONCE on scrollList (not 3x)'
Assert-Eq $nonScrollPane.RuntimeIdReadCalls 1 'RuntimeIdProperty read ONCE on nonScrollPane (not 3x)'
Assert-Eq $childB.RuntimeIdReadCalls 1 'RuntimeIdProperty read ONCE on childB (not 3x)'
Assert-True ($treeOut.children[0].Contains('scroll')) 'Genuinely scrollable List emits compact scroll object'
Assert-Eq $treeOut.children[0].scroll.yPercent 20 'scroll.yPercent == 20'
Assert-Eq $treeOut.children[0].scroll.viewSize 35 'scroll.viewSize == 35'
Assert-True (-not $treeOut.children[1].Contains('scroll')) '100% viewSize StaticPanel is NOT genuinely scrollable -> omits scroll'
$outl = Format-DesktopOutline -TreeNode $treeOut
Assert-True ($outl.Contains('List "Feed" (scrollY=20% view=35%)')) "Outline appends (scrollY=20% view=35%) on scrollable container (got: $outl)"
Assert-True (-not ($outl -match 'StaticPanel.*scrollY=')) 'Non-scrollable StaticPanel omits scrollY in outline'
$res.convertTreePerfAndScrollOutline = $true

# ============================================================================
# T3: microProbeClean + desktopBusy + Top-4 nearbyInteractive + edgeMarginPx
# ============================================================================
[WindowsComputerUseNative]::Reset()
[WindowsComputerUseNative]::Titles[2000] = 'Doc'
$script:ElementRegistry = @{}
$cleanRes = [ordered]@{ ok = $true; action = 'click' }
Add-ActionMicroProbe -Baseline @{ hwnd = [int64]2000; procId = [uint32]200; title = 'Doc'; windowClass = 'TestWin'; popups = @(); wasVisible = $true; isDialogOrModal = $false } -Result $cleanRes -Hwnd 2000
Assert-True ($cleanRes.Contains('microProbeClean') -and $cleanRes['microProbeClean'] -eq $true) 'Unchanged clean action emits microProbeClean=true'
Assert-True (-not $cleanRes.Contains('desktopBusy')) 'Normal cursor omits desktopBusy'

# An expanded combo box may roll back its highlighted item on blur. Ordinary lists stay unchanged.
$option = New-Object I5Fix.Automation.AutomationElement
$option.Current.ControlType = [I5Fix.Automation.ControlType]::ListItem
$option.CachedProps[[I5Fix.Automation.SelectionItemPattern]::IsSelectedProperty] = $true
$container = New-Object I5Fix.Automation.AutomationElement
$container.AddChild($option)
$expand = New-Object I5Fix.Automation.ExpandCollapsePattern
$container.Patterns['ExpandCollapse'] = $expand
$baseline = @{ hwnd = [int64]2000; procId = [uint32]200; title = 'Doc'; windowClass = 'TestWin'; popups = @(); wasVisible = $true; elementMeta = @{controlType = 'ListItem'} }
foreach ($row in @(
  @('ComboBox','Expanded','click','',$true),
  @('ComboBox','PartiallyExpanded','invoke','',$true),
  @('ComboBox','Collapsed','invoke','',$false),
  @('ComboBox','Expanded','invoke','scroll_into_view',$false),
  @('List','Expanded','click','',$false)
)) {
  $container.Current.ControlType = [I5Fix.Automation.ControlType]::($row[0])
  $expand.Current.ExpandCollapseState = $row[1]
  $receipt = [ordered]@{ ok = $true; action = $row[2]; elementAction = $row[3] }
  Add-ActionMicroProbe -Baseline $baseline -Result $receipt -Hwnd 2000 -Element $option
  Assert-True $receipt.stateAfter.isSelected 'Selection is still observable'
  Assert-Eq ([bool]$receipt.stateAfter.comboBoxExpanded) $row[4] "Open combo detection: $row"
}

$dirtyRes = [ordered]@{ ok = $true; action = 'click' }
[WindowsComputerUseNative]::BusyCursor = $true
Add-ActionMicroProbe -Baseline @{ hwnd = [int64]2000; procId = [uint32]200; title = 'OldTitle'; windowClass = 'TestWin'; popups = @(); wasVisible = $true; isDialogOrModal = $false } -Result $dirtyRes -Hwnd 2000
Assert-True (-not $dirtyRes.Contains('microProbeClean')) 'Title-changed action must NOT emit microProbeClean'
Assert-True ($dirtyRes.Contains('desktopBusy') -and $dirtyRes['desktopBusy'] -eq $true) 'Busy cursor emits desktopBusy=true'
[WindowsComputerUseNative]::BusyCursor = $false

# Top-4 nearbyInteractive + direction + distPx + box + irreversibleHint + edgeMarginPx + backward-compat nearestInteractive
$script:ElementRegistry = @{
  'uia:rt:1-1' = @{ hwnd = [int64]2000; controlType = 'Button'; name = 'EdgeBtn'; isOffscreen = $false; isEnabled = $true; isPassword = $false; boundingBox = [ordered]@{ x = 198; y = 90; width = 60; height = 24; centerX = 228; centerY = 102 } }
  'uia:rt:1-2' = @{ hwnd = [int64]2000; controlType = 'Button'; name = 'Save'; isOffscreen = $false; isEnabled = $true; isPassword = $false; boundingBox = [ordered]@{ x = 210; y = 90; width = 60; height = 24; centerX = 240; centerY = 102 } }
  'uia:rt:1-3' = @{ hwnd = [int64]2000; controlType = 'Button'; name = 'Delete Forever'; isOffscreen = $false; isEnabled = $true; isPassword = $false; boundingBox = [ordered]@{ x = 180; y = 115; width = 80; height = 24; centerX = 220; centerY = 127 } }
  'uia:rt:1-4' = @{ hwnd = [int64]2000; controlType = 'Button'; name = 'Cancel'; isOffscreen = $false; isEnabled = $true; isPassword = $false; boundingBox = [ordered]@{ x = 130; y = 90; width = 50; height = 24; centerX = 155; centerY = 102 } }
  'uia:rt:1-5' = @{ hwnd = [int64]2000; controlType = 'Button'; name = 'Fifth'; isOffscreen = $false; isEnabled = $true; isPassword = $false; boundingBox = [ordered]@{ x = 225; y = 90; width = 50; height = 24; centerX = 250; centerY = 102 } }
}
$missClick = [ordered]@{ ok = $true; action = 'click'; x = 200; y = 100; noVisibleEffect = $true }
Add-ActionMicroProbe -Baseline @{ hwnd = [int64]2000; procId = [uint32]200; title = 'Doc'; windowClass = 'TestWin'; popups = @(); wasVisible = $true; isDialogOrModal = $false } -Result $missClick -Hwnd 2000
Assert-True ($missClick.Contains('nearbyInteractive') -and $missClick.nearbyInteractive.Count -eq 4) 'Emits Top-4 nearbyInteractive (capped from 5)'
Assert-Eq $missClick.nearestInteractive.id 'uia:rt:1-1' 'Backward-compat nearestInteractive == Top-1'
Assert-Eq $missClick.nearestInteractive.distPx 0 'Inside-box control has distPx == 0'
Assert-Eq $missClick.nearestInteractive.direction 'inside' 'Inside-box direction == inside'
Assert-Eq $missClick.nearestInteractive.edgeMarginPx 2 'Click at x=200 inside box x=198 has edgeMarginPx == +2'
Assert-Eq $missClick.edgeMarginPx 2 'Top-level edgeMarginPx exposed'
Assert-Eq $missClick.nearbyInteractive[1].name 'Save' '2nd nearest is Save (10px East)'
Assert-Eq $missClick.nearbyInteractive[1].distPx 10 'Save distPx == 10'
Assert-Eq $missClick.nearbyInteractive[1].direction 'E' 'Save direction == E'
Assert-Eq $missClick.nearbyInteractive[1].irreversibleHint $false 'Save irreversibleHint == false'
Assert-Eq $missClick.nearbyInteractive[1].box.width 60 'Box metadata attached'
Assert-Eq $missClick.nearbyInteractive[2].name 'Delete Forever' '3rd nearest is Delete Forever (15px South)'
Assert-Eq $missClick.nearbyInteractive[2].irreversibleHint $true 'Delete Forever flags irreversibleHint == true'
Assert-Eq $missClick.nearbyInteractive[3].direction 'W' 'Cancel is West'
$res.microProbeBusyAndTop4Nearby = $true

# ============================================================================
# T4: Complete-BorrowedInput DWM paint spin cap + VisiblePopups outside loop + Set-WindowForeground <25ms
# ============================================================================
[WindowsComputerUseNative]::Reset()
[WindowsComputerUseNative]::StuckPaintPending = $true
[WindowsComputerUseNative]::WmNullResponsive = $true
$drainRes = [ordered]@{ ok = $true }
$swDrain = [Diagnostics.Stopwatch]::StartNew()
Complete-BorrowedInput -State @{ target = [int64]2000; procId = [uint32]200; drain = $true; borrowed = $false; popups = @(); batchStep = $true } -Result $drainRes
$swDrain.Stop()
Assert-True ($swDrain.ElapsedMilliseconds -lt 220) "Responsive DWM stuck PaintPending must cap near 60ms (not 1200ms); elapsed=$($swDrain.ElapsedMilliseconds)ms"
Assert-Eq ([WindowsComputerUseNative]::VisiblePopupsCalls) 1 'VisiblePopups called ONCE after settle (not 80x inside spin loop)'
Assert-Eq $drainRes['inputQueue'] 'unconfirmed' 'Timed-out paint drain always marks inputQueue=unconfirmed even when WM_NULL responded'

[WindowsComputerUseNative]::Reset()
# Observe waits directly. A cold PowerShell call on a busy runner can take
# longer than the old timing threshold even when it never sleeps.
& {
  $waits = [System.Collections.Generic.List[int]]::new()
  function Start-Sleep { param([int]$Milliseconds, [int]$Seconds) $waits.Add($Milliseconds + 1000 * $Seconds) }
  [WindowsComputerUseNative]::Front = 1000
  $fgOk = Set-WindowForeground -Element ([pscustomobject]@{ nativeWindowHandle = [int64]2000 })
  Assert-True $fgOk 'Set-WindowForeground succeeds'
  Assert-Eq ([WindowsComputerUseNative]::GiveForegroundCalls) 1 'GiveForeground is called exactly once'
  Assert-Eq ([WindowsComputerUseNative]::Front) 2000 'The requested window is now in front'
  Assert-Eq $waits.Count 0 'Synchronous GiveForeground must not sleep'
}
$res.paintSpinAndForegroundFastPath = $true

# ============================================================================
# T5: Capture-Screenshot skips redundant %TEMP% PNG write ONLY in WCU_IMAGE_MODE=inline & omits coordinateMapping
# ============================================================================
$beforeTmpCount = @(Get-ChildItem -Path $env:TEMP -Filter 'windows-computer-use-*.png' -ErrorAction SilentlyContinue).Count
$prevImgMode = $env:WCU_IMAGE_MODE
try {
  $env:WCU_IMAGE_MODE = 'inline'
  $shotInline = Capture-Screenshot -MaxWidth 640 -IncludeImageData:$true -SkipGuardCheck
  Assert-True (-not $shotInline.Contains('coordinateMapping')) 'Redundant coordinateMapping omitted'
  Assert-True (-not $shotInline.Contains('path')) 'WCU_IMAGE_MODE=inline skips writing temp PNG file'
  Assert-True (-not [string]::IsNullOrEmpty([string]$shotInline['base64'])) 'Inline base64 payload present'
  $afterTmpCount = @(Get-ChildItem -Path $env:TEMP -Filter 'windows-computer-use-*.png' -ErrorAction SilentlyContinue).Count
  Assert-Eq $afterTmpCount $beforeTmpCount 'ZERO temp PNG files written in WCU_IMAGE_MODE=inline'

  # Unset WCU_IMAGE_MODE preserves legacy $shot.path PNG on disk (window-capture-contract.ps1)
  $env:WCU_IMAGE_MODE = ''
  $shotDefault = Capture-Screenshot -MaxWidth 320 -IncludeImageData:$true -SkipGuardCheck
  try {
    Assert-True (-not $shotDefault.Contains('coordinateMapping')) 'Redundant coordinateMapping omitted in default mode'
    Assert-True ($shotDefault.Contains('path') -and (Test-Path -LiteralPath $shotDefault['path'])) 'Unset WCU_IMAGE_MODE retains readable PNG at $shot.path'
    Assert-True (-not [string]::IsNullOrEmpty([string]$shotDefault['base64'])) 'Default mode retains inline base64 payload'
  } finally {
    if ($shotDefault.Contains('path') -and (Test-Path -LiteralPath $shotDefault['path'])) {
      Remove-Item -LiteralPath $shotDefault['path'] -Force -ErrorAction SilentlyContinue
    }
  }

  $env:WCU_IMAGE_MODE = 'inline'
  $explicitOut = Join-Path $ScratchDir 'explicit-shot.png'
  $shotExplicit = Capture-Screenshot -MaxWidth 320 -IncludeImageData:$true -OutputPath $explicitOut -SkipGuardCheck
  Assert-Eq $shotExplicit['path'] $explicitOut 'Explicit OutputPath still writes file even under WCU_IMAGE_MODE=inline'
  Assert-True (Test-Path -LiteralPath $explicitOut) 'Explicit output PNG exists on disk'
} finally {
  $env:WCU_IMAGE_MODE = $prevImgMode
}
$res.screenshotSkipTempAndDedup = $true

# ============================================================================
# T6: Memory Hygiene — ElementRegistry 4,000 -> 2,500 O(N) Prune + ChromiumPages Sweep
# ============================================================================
[WindowsComputerUseNative]::Reset()
$script:ElementRegistry = @{}
$script:ElementGeneration = [long]5
$baseTs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - 60000
for ($ei = 0; $ei -lt 4000; $ei++) {
  $script:ElementRegistry["uia:rt:9-$ei"] = @{
    element = [pscustomobject]@{ dummy = $ei }
    hwnd = [int64]2000
    processId = [uint32]200
    ts = $baseTs + $ei
    generation = if ($ei -lt 2000) { [long]4 } else { [long]5 }
  }
}
$swPrune = [Diagnostics.Stopwatch]::StartNew()
Register-ObservedElement 'uia:rt:9-4000' ([pscustomobject]@{ dummy = 4000 }) $script:ObservationOwner @{ name = 'New' }
$swPrune.Stop()
Assert-True ($script:ElementRegistry.Count -le 2501 -and $script:ElementRegistry.Count -ge 2000) "4,000-entry registry batch-pruned to ~2,500 (actual=$($script:ElementRegistry.Count))"
Assert-True ($script:ElementRegistry.ContainsKey('uia:rt:9-4000')) 'Newly registered entry kept'
Assert-True ($script:ElementRegistry.ContainsKey('uia:rt:9-3999')) 'Newest prior entry kept'
Assert-True (-not $script:ElementRegistry.ContainsKey('uia:rt:9-0')) 'Oldest entry evicted'

# T6b: Skewed 64-bucket prune across all 7 Codex clusters (0/3100/3150/3151/3180/3199/3200 -> 2500)
$nowSkew = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - 10000
foreach ($clusterOff in @(0, 3100, 3150, 3151, 3180, 3199, 3200)) {
  # Position-skewed cluster on [0, 6300] span (specifically targets 63-vs-64 bucket divisor drift)
  $script:ElementRegistry = @{}
  $script:ElementGeneration = [long]10
  $script:ElementRegistry['k-min'] = @{ element = $null; hwnd = [int64]2000; processId = [uint32]200; ts = $nowSkew; generation = [long]9 }
  for ($si = 0; $si -lt 3998; $si++) {
    $script:ElementRegistry["k-c-$si"] = @{ element = $null; hwnd = [int64]2000; processId = [uint32]200; ts = ($nowSkew + $clusterOff); generation = [long]10 }
  }
  $script:ElementRegistry['k-max'] = @{ element = $null; hwnd = [int64]2000; processId = [uint32]200; ts = ($nowSkew + 6300); generation = [long]10 }
  Prune-StaleElementRegistry -KeepGenerations 16 -TtlMs 300000 -MaxEntries 3999 -TargetEntries 2500
  Assert-Eq $script:ElementRegistry.Count 2500 "Skewed position cluster ($clusterOff) MUST prune cleanly to 2500"
  Assert-True ($script:ElementRegistry.ContainsKey('k-max')) "Skewed position cluster ($clusterOff) preserves newest entry"

  # Count-skewed cluster (clusterOff entries tied at 3151 on [0, 6300] span)
  $script:ElementRegistry = @{}
  $script:ElementGeneration = [long]10
  for ($si = 0; $si -lt 4000; $si++) {
    $tsVal = if ($si -lt $clusterOff) { $nowSkew + 3151 } else { $nowSkew + [int](($si * 6300) / 3999) }
    $script:ElementRegistry["kc-$si"] = @{ element = $null; hwnd = [int64]2000; processId = [uint32]200; ts = $tsVal; generation = [long]10 }
  }
  Prune-StaleElementRegistry -KeepGenerations 16 -TtlMs 300000 -MaxEntries 3999 -TargetEntries 2500
  Assert-Eq $script:ElementRegistry.Count 2500 "Skewed count cluster ($clusterOff) MUST prune cleanly to 2500"
}
$res.skewedBucketPruneAll7Clusters = $true

[WindowsComputerUseNative]::AliveWindows[7001] = $true
[WindowsComputerUseNative]::AliveWindows[7002] = $false
$script:ChromiumPages = @{ '7001' = @{ ready = $true }; '7002' = @{ ready = $true } }
$script:ChromiumWindowStatusCache = @{ '7001|200|7001|Live' = @{ ts = 1 }; '7002|200|7002|Dead' = @{ ts = 1 } }
$swept = Sweep-DeadChromiumPages
Assert-Eq $swept 1 'Sweep-DeadChromiumPages evicted 1 dead renderer HWND'
Assert-True ($script:ChromiumPages.ContainsKey('7001') -and -not $script:ChromiumPages.ContainsKey('7002')) 'Dead HWND removed from ChromiumPages; live kept'
Assert-True ($script:ChromiumWindowStatusCache.ContainsKey('7001|200|7001|Live') -and -not $script:ChromiumWindowStatusCache.ContainsKey('7002|200|7002|Dead')) 'Dead HWND removed from ChromiumWindowStatusCache'
$res.memoryHygiene = $true

# ============================================================================
# T7: Virtualized List Realization (ItemContainerPattern -> Realize -> ScrollIntoView)
# ============================================================================
$virtContainer = New-Object I5Fix.Automation.AutomationElement
$virtContainer.Current.ControlType = [I5Fix.Automation.ControlType]::List
$virtItem = New-Object I5Fix.Automation.AutomationElement
$virtItem.Current.ControlType = [I5Fix.Automation.ControlType]::ListItem
$virtItem.Current.Name = 'Invoice #999'
$virtItem.Current.IsOffscreen = $true
$virtItem.RuntimeId = [int[]]@(88, 999)
$viPat = New-Object I5Fix.Automation.VirtualizedItemPattern
$viPat.TargetElement = $virtItem
$siPat = New-Object I5Fix.Automation.ScrollItemPattern
$virtItem.Patterns['VirtualizedItem'] = $viPat
$virtItem.Patterns['ScrollItem'] = $siPat
$icPat = New-Object I5Fix.Automation.ItemContainerPattern
$icPat.ItemsByName['Invoice #999'] = $virtItem
$virtContainer.Patterns['ItemContainer'] = $icPat

$vHits = @(Find-VirtualizedContainerItem -ContainerElement $virtContainer -Query 'Invoice #999' -MaxResults 2 -TimeoutMs 2000)
Assert-Eq $vHits.Count 1 'Virtualized fast-path found offscreen item in 1 step'
Assert-Eq $viPat.RealizeCalls 1 'VirtualizedItemPattern.Realize() called'
Assert-Eq $siPat.ScrollIntoViewCalls 1 'ScrollItemPattern.ScrollIntoView() called'
Assert-True ($vHits[0]['realizedFromVirtualized'] -eq $true) 'Hit marked realizedFromVirtualized=true'
Assert-Eq $vHits[0]['isOffscreen'] $false 'Realized item now on-screen'

# Hanging ItemContainerPattern respects bounded timeout without deadlocking
$icPat.SimulateHangMs = 2000
$swVHang = [Diagnostics.Stopwatch]::StartNew()
$vHangHits = @(Find-VirtualizedContainerItem -ContainerElement $virtContainer -Query 'Invoice #999' -MaxResults 1 -TimeoutMs 200)
$swVHang.Stop()
Assert-Eq $vHangHits.Count 0 'Timed-out ItemContainerPattern returns 0 hits safely'
Assert-True ($swVHang.ElapsedMilliseconds -lt 800) "Bounded timeout prevents stall (elapsed=$($swVHang.ElapsedMilliseconds)ms)"
$res.virtualizedItemRealization = $true

# ============================================================================
# T8: Bounded Read-Only Office COM Excerpts (Excel / Word / PPT + Strict HWND + RPC_E_CALL_REJECTED + Reverse Release)
# ============================================================================
$releasedOrder = New-Object System.Collections.Generic.List[string]
$mockReleaser = { param($o) if ($null -ne $o -and $o.PSObject.Properties['_tag']) { $releasedOrder.Add([string]$o._tag) } }

# 8a. Excel XLMAIN (50x25 sheet -> capped at 40x20, reverse COM release)
$xlArr = New-Object 'object[,]' 40, 20
for ($rr = 0; $rr -lt 40; $rr++) { for ($cc = 0; $cc -lt 20; $cc++) { $xlArr[$rr, $cc] = ('R' + $rr + 'C' + $cc) } }
$mockResizedRange = [pscustomobject]@{ _tag = 'xl_resized'; Value2 = $xlArr }
$mockUsedRange = [pscustomobject]@{
  _tag = 'xl_used'; Rows = [pscustomobject]@{ _tag = 'xl_rows'; Count = 50 }; Columns = [pscustomobject]@{ _tag = 'xl_cols'; Count = 25 }
}
$mockUsedRange | Add-Member ScriptMethod Address { param($a,$b) return 'A1:Y50' }
$mockUsedRange | Add-Member ScriptMethod Resize { param($r,$c) return $mockResizedRange }
$mockSel = [pscustomobject]@{ _tag = 'xl_sel' }
$mockSel | Add-Member ScriptMethod Address { param($a,$b) return 'C12' }
$mockXlApp = [pscustomobject]@{
  _tag = 'xl_app'; Hwnd = [int64]3001
  ActiveWorkbook = [pscustomobject]@{ _tag = 'xl_wb'; Name = 'Q4_Budget.xlsx' }
  ActiveSheet = [pscustomobject]@{ _tag = 'xl_ws'; Name = 'Summary'; UsedRange = $mockUsedRange }
  Selection = $mockSel
}
$xlEx = Get-OfficeComStructuredExcerpt -TargetHwnd 3001 -WindowClass 'XLMAIN' -ComResolver { param($p) return $mockXlApp } -ComReleaser $mockReleaser
Assert-Eq $xlEx.kind 'excel' 'Excel excerpt kind == excel'
Assert-Eq $xlEx.activeSheet 'Summary' 'Excel activeSheet extracted'
Assert-Eq $xlEx.selection 'C12' 'Excel selection extracted'
Assert-Eq $xlEx.rows.Count 40 'Excel UsedRange capped at 40 rows'
Assert-Eq $xlEx.rows[0].Count 20 'Excel UsedRange capped at 20 cols'
Assert-True $xlEx.truncated '50x25 sheet marked truncated=true'
Assert-True ($xlEx.tsv.Contains(("R0C0" + [char]9 + "R0C1"))) 'Excel TSV generated'
Assert-Eq $releasedOrder[0] 'xl_resized' 'Reverse ReleaseComObject releases deepest child first'
Assert-Eq $releasedOrder[$releasedOrder.Count - 1] 'xl_app' 'Reverse ReleaseComObject releases Application last'

# 8b. Strict HWND mismatch NEVER extracts cross-window!
$releasedOrder.Clear()
$xlWrong = Get-OfficeComStructuredExcerpt -TargetHwnd 9999 -WindowClass 'XLMAIN' -ComResolver { param($p) return $mockXlApp } -ComReleaser $mockReleaser
Assert-Eq $xlWrong $null 'Mismatched Application.Hwnd MUST return null (zero cross-window leak)'
Assert-Eq $releasedOrder[0] 'xl_app' 'Mismatched Application still released cleanly'

# 8c. RPC_E_CALL_REJECTED graceful fallback ('office_busy_editing') — top-level AND inner catches ($app.Hwnd, $app.ActiveWindow.Hwnd, $ws.UsedRange)
$xlBusy = Get-OfficeComStructuredExcerpt -TargetHwnd 3001 -WindowClass 'XLMAIN' -ComResolver {
  param($p)
  throw (New-Object System.Runtime.InteropServices.COMException ('Call was rejected by callee (RPC_E_CALL_REJECTED)', -2147418111))
}
Assert-Eq $xlBusy.excerptSkipped 'office_busy_editing' 'RPC_E_CALL_REJECTED returns excerptSkipped=office_busy_editing'

# 8c-2. Inner $app.Hwnd RPC_E_CALL_REJECTED MUST rethrow -> office_busy_editing (NOT null)
$releasedOrder.Clear()
$mockBusyHwndApp = [pscustomobject]@{ _tag = 'busy_hwnd_app' }
$mockBusyHwndApp | Add-Member ScriptProperty Hwnd { throw (New-Object System.Runtime.InteropServices.COMException ('RPC_E_CALL_REJECTED', -2147418111)) }
$xlBusyHwnd = Get-OfficeComStructuredExcerpt -TargetHwnd 3001 -WindowClass 'XLMAIN' -ComResolver { param($p) return $mockBusyHwndApp } -ComReleaser $mockReleaser
Assert-True ($null -ne $xlBusyHwnd) 'Inner $app.Hwnd RPC_E_CALL_REJECTED must not swallow and return null'
Assert-Eq $xlBusyHwnd.excerptSkipped 'office_busy_editing' 'Inner $app.Hwnd RPC_E_CALL_REJECTED returns office_busy_editing'
Assert-Eq $releasedOrder[0] 'busy_hwnd_app' 'Busy $app still released cleanly in finally'

# 8c-3. Inner $app.ActiveWindow.Hwnd RPC_E_CALL_REJECTED on Word MUST rethrow -> office_busy_editing
$mockBusyAw = [pscustomobject]@{ _tag = 'busy_aw' }
$mockBusyAw | Add-Member ScriptProperty Hwnd { throw (New-Object System.Runtime.InteropServices.COMException ('RPC_E_CALL_REJECTED', -2147418111)) }
$mockBusyWdApp = [pscustomobject]@{ _tag = 'busy_wd_app'; Hwnd = [int64]0; ActiveWindow = $mockBusyAw }
$wdBusyAw = Get-OfficeComStructuredExcerpt -TargetHwnd 3002 -WindowClass 'OpusApp' -ComResolver { param($p) return $mockBusyWdApp }
Assert-True ($null -ne $wdBusyAw) 'Inner ActiveWindow.Hwnd RPC_E_CALL_REJECTED must not swallow and return null'
Assert-Eq $wdBusyAw.excerptSkipped 'office_busy_editing' 'Inner ActiveWindow.Hwnd RPC_E_CALL_REJECTED returns office_busy_editing'

# 8c-4. Inner $ws.UsedRange 0x800AC472 (Excel editing cell) MUST rethrow -> office_busy_editing
$mockBusyWs = [pscustomobject]@{ _tag = 'busy_ws'; Name = 'Sheet1' }
$mockBusyWs | Add-Member ScriptProperty UsedRange { throw (New-Object System.Runtime.InteropServices.COMException ('Excel busy editing 0x800AC472', -2146777998)) }
$mockBusyXlUsedApp = [pscustomobject]@{
  _tag = 'busy_used_app'; Hwnd = [int64]3001
  ActiveWorkbook = [pscustomobject]@{ _tag = 'wb'; Name = 'Edit.xlsx' }
  ActiveSheet = $mockBusyWs
  Selection = $null
}
$xlBusyUsed = Get-OfficeComStructuredExcerpt -TargetHwnd 3001 -WindowClass 'XLMAIN' -ComResolver { param($p) return $mockBusyXlUsedApp }
Assert-True ($null -ne $xlBusyUsed) 'Inner $ws.UsedRange busy error must not swallow'
Assert-Eq $xlBusyUsed.excerptSkipped 'office_busy_editing' 'Inner $ws.UsedRange 0x800AC472 returns office_busy_editing'

# 8c-5. Oversized sheet where $used.Resize() returns $null MUST abort cell read ($truncated=$true, NEVER read $used.Value2!)
$script:UnboundedValue2Reads = 0
$mockHugeUsed = [pscustomobject]@{
  _tag = 'huge_used'
  Rows = [pscustomobject]@{ _tag = 'huge_rows'; Count = 50000 }
  Columns = [pscustomobject]@{ _tag = 'huge_cols'; Count = 50 }
}
$mockHugeUsed | Add-Member ScriptMethod Address { param($a,$b) return 'A1:AX50000' }
$mockHugeUsed | Add-Member ScriptMethod Resize { param($r,$c) return $null }
$mockHugeUsed | Add-Member ScriptProperty Value2 { $script:UnboundedValue2Reads++; throw 'MUST_NOT_READ_UNRESIZED_VALUE2' }
$mockHugeApp = [pscustomobject]@{
  _tag = 'huge_app'; Hwnd = [int64]3001
  ActiveWorkbook = [pscustomobject]@{ _tag = 'huge_wb'; Name = 'Huge.xlsx' }
  ActiveSheet = [pscustomobject]@{ _tag = 'huge_ws'; Name = 'BigData'; UsedRange = $mockHugeUsed }
  Selection = $null
}
$xlUnresized = Get-OfficeComStructuredExcerpt -TargetHwnd 3001 -WindowClass 'XLMAIN' -ComResolver { param($p) return $mockHugeApp }
Assert-True ($null -ne $xlUnresized) 'Unresized oversized sheet returns bounded metadata excerpt'
Assert-Eq $script:UnboundedValue2Reads 0 'Unresized oversized sheet MUST NEVER fall back to $used.Value2'
Assert-True $xlUnresized.truncated 'Unresized oversized sheet sets truncated=true'
Assert-Eq $xlUnresized.rows.Count 0 'Unresized oversized sheet aborts cell read with 0 rows'

# 8d. Word OpusApp — prefers $sel.Information(4) over $doc.ComputeStatistics(2) to avoid repagination stalls
$script:WordComputePagesCalls = 0
$mockWordParaRange = [pscustomobject]@{ _tag = 'wd_prange'; Text = 'Paragraph surrounding the selection.' }
$mockWordParas = [pscustomobject]@{ _tag = 'wd_paras' }
$mockWordParas | Add-Member ScriptMethod Item { param($i) return [pscustomobject]@{ _tag = 'wd_para1'; Range = $mockWordParaRange } }
$mockWordSel = [pscustomobject]@{ _tag = 'wd_sel'; Text = 'key phrase'; Paragraphs = $mockWordParas }
$mockWordSel | Add-Member ScriptMethod Information { param($k) if ($k -eq 3) { return 4 } else { return 12 } }
$mockWordDoc = [pscustomobject]@{ _tag = 'wd_doc'; Name = 'Paper.docx' }
$mockWordDoc | Add-Member ScriptMethod ComputeStatistics { param($s) if ($s -eq 2) { $script:WordComputePagesCalls++; return 12 } else { return 3450 } }
$mockWordApp = [pscustomobject]@{ _tag = 'wd_app'; Hwnd = [int64]3002; ActiveDocument = $mockWordDoc; Selection = $mockWordSel }
$wdEx = Get-OfficeComStructuredExcerpt -TargetHwnd 3002 -WindowClass 'OpusApp' -ComResolver { param($p) return $mockWordApp }
Assert-Eq $wdEx.kind 'word' 'Word kind == word'
Assert-Eq $wdEx.pageCount 12 'Word pageCount == 12'
Assert-Eq $script:WordComputePagesCalls 0 'Word prefers fast Selection.Information(4) and skips ComputeStatistics(2)'
Assert-Eq $wdEx.currentPage 4 'Word currentPage == 4'
Assert-Eq $wdEx.wordCount 3450 'Word wordCount == 3450'
Assert-Eq $wdEx.selectionText 'key phrase' 'Word selectionText extracted'
Assert-Eq $wdEx.selectionContext 'Paragraph surrounding the selection.' 'Word selectionContext extracted'

# 8e. PowerPoint PPTFrameClass
$mockShapes = [pscustomobject]@{ _tag = 'ppt_shapes'; Count = 2 }
$mockShapes | Add-Member ScriptMethod Item {
  param($idx)
  if ($idx -eq 1) { return [pscustomobject]@{ _tag = 'sh1'; Name = 'Title 1'; HasTextFrame = -1; TextFrame = [pscustomobject]@{ _tag = 'tf1'; HasText = -1; TextRange = [pscustomobject]@{ _tag = 'tr1'; Text = 'Quarterly Review' } } } }
  return [pscustomobject]@{ _tag = 'sh2'; Name = 'Body 2'; HasTextFrame = -1; TextFrame = [pscustomobject]@{ _tag = 'tf2'; HasText = -1; TextRange = [pscustomobject]@{ _tag = 'tr2'; Text = 'Revenue +22%' } } }
}
$mockPptApp = [pscustomobject]@{
  _tag = 'ppt_app'; HWND = [int64]3003
  ActivePresentation = [pscustomobject]@{ _tag = 'ppt_pres'; Name = 'Deck.pptx'; Slides = [pscustomobject]@{ _tag = 'ppt_slides'; Count = 15 } }
  ActiveWindow = [pscustomobject]@{ _tag = 'ppt_win'; View = [pscustomobject]@{ _tag = 'ppt_view'; Slide = [pscustomobject]@{ _tag = 'ppt_slide'; SlideIndex = 3; Shapes = $mockShapes } } }
}
$pptEx = Get-OfficeComStructuredExcerpt -TargetHwnd 3003 -WindowClass 'PPTFrameClass' -ComResolver { param($p) return $mockPptApp }
Assert-Eq $pptEx.kind 'powerpoint' 'PowerPoint kind == powerpoint'
Assert-Eq $pptEx.slideCount 15 'PowerPoint slideCount == 15'
Assert-Eq $pptEx.slideIndex 3 'PowerPoint slideIndex == 3'
Assert-Eq $pptEx.textShapes.Count 2 'PowerPoint extracted 2 text shapes'
Assert-Eq $pptEx.textShapes[0].text 'Quarterly Review' 'PowerPoint shape 1 text'
$res.officeComExcerpts = $true

# ============================================================================
# T9: Chinese Win11 Pain-Point Fixes
# ============================================================================
# 9a. IME guard: space & Shift+Space + Type-Text & Invoke-RichClipboardPaste 3-arg guard
Assert-True (Test-ShouldGuardImeForKeySequence @(,@('space'))) 'space triggers IME guard'
Assert-True (Test-ShouldGuardImeForKeySequence @(,@('shift','space'))) 'Shift+Space triggers IME guard'
Assert-True (-not (Test-ShouldGuardImeForKeySequence @(,@('a')))) 'Bare letter a does not trigger shortcut/nav IME guard'

[WindowsComputerUseNative]::Reset()
Type-Text -Text '你好世界' -RestoreClipboard $true -Format 'plain'
Assert-Eq ([WindowsComputerUseNative]::ImeSuspend3Calls) 1 'Type-Text suspends IME (3-arg with conversion mode)'
Assert-Eq ([WindowsComputerUseNative]::ImeRestore3Calls) 1 'Type-Text restores IME in finally'
Assert-Eq ([WindowsComputerUseNative]::LastRestoredConv) 0x0409 'Type-Text restores saved IME conversion mode'

[WindowsComputerUseNative]::Reset()
[void](Invoke-RichClipboardPaste -Format 'files' -Files @($DropFile) -RestoreClipboard $true)
Assert-Eq ([WindowsComputerUseNative]::ImeSuspend3Calls) 1 'Invoke-RichClipboardPaste suspends IME before Ctrl+V'
Assert-Eq ([WindowsComputerUseNative]::ImeRestore3Calls) 1 'Invoke-RichClipboardPaste restores IME in finally'

# 9b. WPS Qt Dialog Support (KFileDialog & Qt5QWindowIcon with localSwitchControl; normal Qt main window rejected)
$wpsRoot = New-Object I5Fix.Automation.AutomationElement; $wpsRoot.Current.ControlType = [I5Fix.Automation.ControlType]::Window; $wpsRoot.Current.Name = '另存为'
$wpsFn = New-Object I5Fix.Automation.AutomationElement; $wpsFn.Current.ControlType = [I5Fix.Automation.ControlType]::Edit; $wpsFn.Current.Name = '文件名'; $wpsFn.RuntimeId = [int[]]@(55,1)
$wpsFt = New-Object I5Fix.Automation.AutomationElement; $wpsFt.Current.ControlType = [I5Fix.Automation.ControlType]::ComboBox; $wpsFt.Current.Name = '文件类型'; $wpsFt.RuntimeId = [int[]]@(55,2)
$wpsOk = New-Object I5Fix.Automation.AutomationElement; $wpsOk.Current.ControlType = [I5Fix.Automation.ControlType]::Button; $wpsOk.Current.Name = '保存'; $wpsOk.RuntimeId = [int[]]@(55,3)
$wpsCan = New-Object I5Fix.Automation.AutomationElement; $wpsCan.Current.ControlType = [I5Fix.Automation.ControlType]::Button; $wpsCan.Current.Name = '取消'; $wpsCan.RuntimeId = [int[]]@(55,4)
$wpsLoc = New-Object I5Fix.Automation.AutomationElement; $wpsLoc.Current.ControlType = [I5Fix.Automation.ControlType]::TabItem; $wpsLoc.Current.Name = '保存到本地'; $wpsLoc.RuntimeId = [int[]]@(55,5)
foreach ($c in @($wpsFn,$wpsFt,$wpsOk,$wpsCan,$wpsLoc)) { $wpsRoot.AddChild($c) }

$wpsDlg = Resolve-NativeDialogControls -Window ([ordered]@{ nativeWindowHandle = [int64]4001; className = 'KFileDialog'; name = '另存为' }) -WindowRoot $wpsRoot
Assert-True ($null -ne $wpsDlg) 'KFileDialog resolved'
Assert-Eq $wpsDlg.kind 'file_save' 'KFileDialog kind == file_save'
Assert-Eq $wpsDlg.controls.fileNameInput.elementId 'uia:rt:55-1' 'WPS fileNameInput extracted'
Assert-Eq $wpsDlg.controls.fileTypeCombo.elementId 'uia:rt:55-2' 'WPS fileTypeCombo extracted'
Assert-Eq $wpsDlg.controls.confirmButton.elementId 'uia:rt:55-3' 'WPS confirmButton extracted'
Assert-Eq $wpsDlg.controls.cancelButton.elementId 'uia:rt:55-4' 'WPS cancelButton extracted'
Assert-Eq $wpsDlg.controls.localSwitchControl.elementId 'uia:rt:55-5' 'WPS localSwitchControl extracted'

$qtOpenDlg = Resolve-NativeDialogControls -Window ([ordered]@{ nativeWindowHandle = [int64]4002; className = 'Qt5QWindowIcon'; name = '打开文件' }) -WindowRoot $wpsRoot
Assert-True ($null -ne $qtOpenDlg -and $qtOpenDlg.controls.Contains('localSwitchControl')) 'Qt5QWindowIcon file dialog resolved'

$normalQtRoot = New-Object I5Fix.Automation.AutomationElement; $normalQtRoot.Current.Name = 'WPS Writer'
$normalBtn = New-Object I5Fix.Automation.AutomationElement; $normalBtn.Current.ControlType = [I5Fix.Automation.ControlType]::Button; $normalBtn.Current.Name = '新建'; $normalQtRoot.AddChild($normalBtn)
$notDlg = Resolve-NativeDialogControls -Window ([ordered]@{ nativeWindowHandle = [int64]4003; className = 'Qt5QWindowIcon'; name = 'WPS Writer' }) -WindowRoot $normalQtRoot
Assert-Eq $notDlg $null 'Regular Qt5QWindowIcon main window NOT misclassified as file dialog'

# 9c. Excel GridPattern scrolled past row 80 & col 0 (0-row scroll bug fix)
$scrolledTbl = New-Object I5Fix.Automation.AutomationElement
$scrolledTbl.Current.ControlType = [I5Fix.Automation.ControlType]::DataGrid
$scrolledTbl.Current.Name = 'Sheet1'
$sgp = New-Object I5Fix.Automation.GridPattern
$sgp.Current.RowCount = 200; $sgp.Current.ColumnCount = 15
$sgp.CellResolver = [Func[int, int, I5Fix.Automation.AutomationElement]]{
  param($r, $c)
  $cell = New-Object I5Fix.Automation.AutomationElement
  $cell.Current.IsPassword = $false
  $cell.Current.IsOffscreen = ($r -lt 120 -or $c -lt 4)
  $cell.Current.Name = ('Cell_' + $r + '_' + $c)
  return $cell
}
$scrolledTbl.Patterns['Grid'] = $sgp
$focusedCell = New-Object I5Fix.Automation.AutomationElement
$focusedCell.Current.ControlType = [I5Fix.Automation.ControlType]::DataItem
$fgi = New-Object I5Fix.Automation.GridItemPattern
$fgi.Current.Row = 130; $fgi.Current.Column = 6
$focusedCell.Patterns['GridItem'] = $fgi
[I5Fix.Automation.AutomationElement]::FocusedElement = $focusedCell
$scrolledEx = Get-ElementStructuredExcerpt -Element $scrolledTbl -MaxRows 10 -MaxCols 4
[I5Fix.Automation.AutomationElement]::FocusedElement = $null
Assert-True ($scrolledEx.rows.Count -eq 10) "Scrolled Excel GridPattern returns 10 visible rows (not 0!); actual=$($scrolledEx.rows.Count)"
Assert-True ($scrolledEx.startRow -ge 120) "startRow anchored near focused row 130 (got $($scrolledEx.startRow))"
Assert-True ($scrolledEx.startCol -ge 4) "startCol anchored near focused col 6 (got $($scrolledEx.startCol))"
Assert-True ($scrolledEx.tsv.Contains('Cell_130_6')) 'Focused cell Cell_130_6 present in extracted TSV'

# 9d. WeChat 4.0 / Qt6 Initialize-QtAccessibility & WebView2/Electron WM_GETOBJECT wake
[WindowsComputerUseNative]::Reset()
$script:QtWokenWindows = @{}
$qtRes1 = Initialize-QtAccessibility -Window ([ordered]@{ nativeWindowHandle = [int64]5001; className = 'mmui::MainWnd'; processId = [uint32]501 }) -NodeCount 3
Assert-True ($qtRes1.woken -eq $true) 'mmui::* window with <=5 nodes triggers WM_GETOBJECT wake'
Assert-Eq ([WindowsComputerUseNative]::WmGetObjectCalls) 1 'Sent WM_GETOBJECT(0x003D, 0, -4)'
Assert-Eq ([WindowsComputerUseNative]::WmGetObjectHwnds[0]) 5001 'Targeted Qt/WeChat HWND'
$qtResSkip = Initialize-QtAccessibility -Window ([ordered]@{ nativeWindowHandle = [int64]5002; className = 'Qt6QWindowIcon'; processId = [uint32]502 }) -NodeCount 40
Assert-Eq $qtResSkip $null 'Qt6 window already exposing >5 nodes skips wake (0ms overhead)'

[WindowsComputerUseNative]::Reset()
$script:ChromiumPages = @{}
$script:ChromiumWindowStatusCache = @{}
[WindowsComputerUseNative]::MockChromiumRenderers = [IntPtr[]]@([IntPtr]6100)
$stubTrav = @{ watch = [Diagnostics.Stopwatch]::StartNew(); budgetMs = 200 }
[void](Initialize-ChromiumPages -Window ([ordered]@{ nativeWindowHandle = [int64]6000; processId = [uint32]600; name = 'Outlook' }) -Traversal $stubTrav)
Assert-Eq ([WindowsComputerUseNative]::WmGetObjectCalls) 1 'Initialize-ChromiumPages sends WM_GETOBJECT(OBJID_CLIENT) on first ready==false'
Assert-Eq ([WindowsComputerUseNative]::WmGetObjectHwnds[0]) 6100 'Sent WM_GETOBJECT to Chromium/WebView2 renderer HWND 6100'

# 9e. Win11 Multi-Tab Notepad largest visible Document fallback + Office Protected View actionButtonId
$npDocSmall = [ordered]@{ id = 'uia:rt:10-1'; controlType = 'Document'; hasKeyboardFocus = $false; isOffscreen = $false; boundingBox = @{ width = 100; height = 50 } }
$npDocLarge = [ordered]@{ id = 'uia:rt:10-2'; controlType = 'Document'; hasKeyboardFocus = $false; isOffscreen = $false; boundingBox = @{ width = 1200; height = 700 } }
$pickedNp = Select-ActiveNotepadDocumentNode -DocumentNodes @($npDocSmall, $npDocLarge)
Assert-Eq $pickedNp.id 'uia:rt:10-2' 'Background multi-tab Notepad picks visible Document with largest boundingBox area'

$pvTree = [ordered]@{
  id = 'uia:rt:20-0'; controlType = 'Window'; name = 'Report.xlsx - Excel'
  children = @(
    [ordered]@{
      id = 'uia:rt:20-1'; controlType = 'Pane'; name = 'PROTECTED VIEW Be careful—files from the Internet can contain viruses.'
      children = @(
        [ordered]@{ id = 'uia:rt:20-2'; controlType = 'Button'; name = '启用编辑'; isEnabled = $true; isOffscreen = $false }
      )
    }
  )
}
$pvSig = Get-TreeDerivedSignals -TreeNode $pvTree
Assert-Eq $pvSig.documentBanner.kind 'protected_view' 'Protected View banner detected'
Assert-Eq $pvSig.documentBanner.actionButtonId 'uia:rt:20-2' 'Protected View captures clickable actionButtonId for 启用编辑'
$res.chineseWin11Fixes = $true

# ============================================================================
# T10: OCR Word-Span Drag (fromText/toText) + Safe dismissCandidates (Overlay & POINT_COVERED)
# ============================================================================
$ocrLines = @(
  [ordered]@{
    text = 'Select alpha token then wrap'
    words = @(
      [ordered]@{ text = 'Select'; x = 100; y = 50; width = 50; height = 20 },
      [ordered]@{ text = 'alpha';  x = 160; y = 50; width = 40; height = 20 },
      [ordered]@{ text = 'token';  x = 210; y = 50; width = 44; height = 20 },
      [ordered]@{ text = 'alpha';  x = 264; y = 50; width = 40; height = 20 }
    )
  },
  [ordered]@{
    text = 'target omega end'
    words = @(
      [ordered]@{ text = 'target'; x = 100; y = 80; width = 50; height = 20 },
      [ordered]@{ text = 'omega';  x = 160; y = 80; width = 48; height = 20 },
      [ordered]@{ text = 'end';    x = 216; y = 80; width = 30; height = 20 }
    )
  }
)
$spanCross = Resolve-OcrDragTextSpan -OcrLines $ocrLines -FromText 'alpha token' -ToText 'omega'
Assert-True $spanCross.matched 'Cross-line OCR word-span matched'
Assert-Eq $spanCross.method 'ocr-word-span' 'Method reported as ocr-word-span'
Assert-True $spanCross.crossLine 'Cross-line flag true'
Assert-Eq $spanCross.start.x 162 'Start X anchored to first word left edge (160+2)'
Assert-Eq $spanCross.start.y 60 'Start Y anchored to line 0 center (50+10)'
Assert-Eq $spanCross.end.x 206 'End X anchored to target word right edge (160+48-2)'
Assert-Eq $spanCross.end.y 90 'End Y anchored to line 1 center (80+10)'

# Same-word duplicate selects 1st -> 2nd occurrence (not identical point)
$spanDup = Resolve-OcrDragTextSpan -OcrLines $ocrLines -FromText 'alpha' -ToText 'alpha'
Assert-True $spanDup.matched 'Duplicate-word span matched'
Assert-Eq $spanDup.start.x 162 'First alpha start X'
Assert-Eq $spanDup.end.x 302 'Second alpha end X (264+40-2)'

# Safe dismissCandidates in Find-InProcessDialogOrOverlay & POINT_COVERED (excludes destructive buttons)
$ovRoot = New-Object I5Fix.Automation.AutomationElement
$ovRoot.Current.ControlType = [I5Fix.Automation.ControlType]::Dialog
$ovRoot.Current.Name = 'Update Promo'
$ovRoot.RuntimeId = [int[]]@(77, 1)
$bDel = New-Object I5Fix.Automation.AutomationElement; $bDel.Current.ControlType = [I5Fix.Automation.ControlType]::Button; $bDel.Current.Name = '立即升级'; $bDel.RuntimeId = [int[]]@(77, 2)
$bSave = New-Object I5Fix.Automation.AutomationElement; $bSave.Current.ControlType = [I5Fix.Automation.ControlType]::Button; $bSave.Current.Name = '确定'; $bSave.RuntimeId = [int[]]@(77, 3)
$bQuit = New-Object I5Fix.Automation.AutomationElement; $bQuit.Current.ControlType = [I5Fix.Automation.ControlType]::Button; $bQuit.Current.Name = '退出'; $bQuit.Current.AutomationId = 'close'; $bQuit.RuntimeId = [int[]]@(77, 8)
$bAbort = New-Object I5Fix.Automation.AutomationElement; $bAbort.Current.ControlType = [I5Fix.Automation.ControlType]::Button; $bAbort.Current.Name = 'Abort'; $bAbort.Current.AutomationId = 'cancel'; $bAbort.RuntimeId = [int[]]@(77, 9)
$bLater = New-Object I5Fix.Automation.AutomationElement; $bLater.Current.ControlType = [I5Fix.Automation.ControlType]::Button; $bLater.Current.Name = '以后再说'; $bLater.RuntimeId = [int[]]@(77, 4); $bLater.Current.BoundingRectangle = New-Object I5Fix.Rect(300, 400, 80, 30)
$bClose = New-Object I5Fix.Automation.AutomationElement; $bClose.Current.ControlType = [I5Fix.Automation.ControlType]::Button; $bClose.Current.Name = '×'; $bClose.RuntimeId = [int[]]@(77, 5); $bClose.Current.BoundingRectangle = New-Object I5Fix.Rect(500, 100, 24, 24)
$bCancel = New-Object I5Fix.Automation.AutomationElement; $bCancel.Current.ControlType = [I5Fix.Automation.ControlType]::Button; $bCancel.Current.Name = '取消'; $bCancel.RuntimeId = [int[]]@(77, 6)
$bExtra = New-Object I5Fix.Automation.AutomationElement; $bExtra.Current.ControlType = [I5Fix.Automation.ControlType]::Button; $bExtra.Current.Name = '关闭'; $bExtra.RuntimeId = [int[]]@(77, 7)
foreach ($bc in @($bDel,$bSave,$bQuit,$bAbort,$bLater,$bClose,$bCancel,$bExtra)) { $ovRoot.AddChild($bc) }

# Direct call without @() preserves [object[]] even for 1 candidate (leading unary comma)
$singleOv = New-Object I5Fix.Automation.AutomationElement; $singleOv.Current.ControlType = [I5Fix.Automation.ControlType]::Dialog
$bSingleLater = New-Object I5Fix.Automation.AutomationElement; $bSingleLater.Current.ControlType = [I5Fix.Automation.ControlType]::Button; $bSingleLater.Current.Name = '以后再说'; $bSingleLater.RuntimeId = [int[]]@(77, 99)
$singleOv.AddChild($bSingleLater)
$directSingle = Find-OverlayDismissCandidates -ContainerElement $singleOv -MaxCandidates 3
Assert-True ($directSingle -is [object[]]) 'Find-OverlayDismissCandidates direct call returns [object[]] for single candidate'
Assert-Eq $directSingle.Count 1 'Find-OverlayDismissCandidates single candidate count == 1'

$ovProbe = Find-InProcessDialogOrOverlay -Element $bLater -RootHwnd 2000 -RootTitle 'MainApp'
Assert-Eq $ovProbe.dismissCandidates.Count 3 'Emits at most 3 safe dismissCandidates'
$candNames = @($ovProbe.dismissCandidates | ForEach-Object { $_.name })
Assert-True ($candNames -contains '以后再说' -and $candNames -contains '×' -and $candNames -contains '取消') 'Safe dismiss labels extracted'
Assert-True ($candNames -notcontains '立即升级' -and $candNames -notcontains '确定' -and $candNames -notcontains '退出' -and $candNames -notcontains 'Abort') 'Destructive/confirm/quit/abort buttons strictly excluded from dismissCandidates'

# POINT_COVERED populates $script:LastPointCoveredDismissCandidates & error message hint
[I5Fix.Automation.AutomationElement]::HandleMap[8888] = $ovRoot
[WindowsComputerUseNative]::Titles[8888] = 'Promo Popup'
[WindowsComputerUseNative]::Classes[8888] = 'PromoClass'
$script:MockCoverHwnd = 8888
Assert-Throws { Assert-PointOnTarget -X 320 -Y 410 -Target 2000 } 'POINT_COVERED:.*dismissCandidates' 'POINT_COVERED error includes dismissCandidates'
Assert-Eq $script:LastPointCoveredDismissCandidates.Count 3 'LastPointCoveredDismissCandidates populated with 3 safe options'
$res.ocrWordSpanDragAndDismissCandidates = $true

$res | ConvertTo-Json -Compress
`;
  writeFileSync(behavPath, '\uFEFF' + psBehav, 'utf8');
  const behavRun = spawnSync(
    powershell,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', behavPath, '-UiaPath', uiaPath, '-ScratchDir', scratch, '-DropFile', dropFile],
    {
      encoding: 'utf8',
      timeout: 60000,
      env: {
        ...process.env,
        NODE_ENV: 'test',
        WCU_BROWSER_HEADLESS: '1',
        WCU_TEST_NO_TAKEOVER: '1',
        WCU_INDICATOR: '0',
        WCU_BIDI_OFFLINE: '1',
      },
    },
  );
  if (behavRun.status !== 0) {
    throw new Error(`I5-W04 Behavioral harness failed (exit ${behavRun.status}):\nSTDOUT:\n${behavRun.stdout}\nSTDERR:\n${behavRun.stderr}`);
  }
  const behavLines = behavRun.stdout.trim().split(/\r?\n/);
  summary.behavioral = JSON.parse(behavLines[behavLines.length - 1]);

  // ==========================================================================
  // 4. Explorer tabs[] structuredExcerpt contract (isolated Shell.Application mock)
  // ==========================================================================
  const expTabsPath = path.join(scratch, 'i5-w04-explorer-tabs.ps1');
  const psExpTabs = String.raw`
param([string]$UiaPath)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

$src = [IO.File]::ReadAllText($UiaPath, [Text.Encoding]::UTF8)
$tks = $null; $errs = $null
$ast = [Management.Automation.Language.Parser]::ParseInput($src, [ref]$tks, [ref]$errs)
foreach ($fn in @('Get-Prop','Invoke-Safe','Get-StructuredDesktopExcerpt')) {
  $nd = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $fn }, $true)
  $txt = $nd.Extent.Text.Replace('New-Object -ComObject Shell.Application', '(Get-MockShellApplication)')
  Invoke-Expression $txt
}
function Test-PrivacyCurtainActive { return $false }
function Test-IsCredentialWindow { param([long]$Hwnd = 0, [int]$ProcessId = 0, [string]$WindowTitle = '') return $false }
function Get-ProcessImageBaseName { param([int]$ProcessId = 0) return 'explorer.exe' }
function Get-NativeCaps { return @{ GetActiveExplorerTabHwnd = $false; GetShellWindowTabHwnd = $false } }

function Get-MockShellApplication {
  $mkTab = {
    param([long]$h, [string]$locName, [string]$locUrl, [string]$selfPath)
    $selCol = [pscustomobject]@{ Count = 1; _item = [pscustomobject]@{ Path = "$selfPath\file.txt"; Name = 'file.txt' } }
    $selCol | Add-Member ScriptMethod Item { param($i) return $this._item }
    $doc = [pscustomobject]@{ Folder = [pscustomobject]@{ Self = [pscustomobject]@{ Path = $selfPath } }; _sel = $selCol }
    $doc | Add-Member ScriptMethod SelectedItems { return $this._sel }
    return [pscustomobject]@{ HWND = $h; LocationName = $locName; LocationURL = $locUrl; Document = $doc }
  }
  $items = @(
    (& $mkTab 5000 'Documents' 'file:///C:/Users/Test/Documents' 'C:\Users\Test\Documents'),
    (& $mkTab 5000 'Downloads' 'file:///C:/Users/Test/Downloads' 'C:\Users\Test\Downloads'),
    (& $mkTab 5000 'Projects'  'file:///D:/Projects'             'D:\Projects'),
    (& $mkTab 9999 'OtherWin'  'file:///C:/Other'                'C:\Other')
  )
  $wins = [pscustomobject]@{ Count = $items.Count; _items = $items }
  $wins | Add-Member ScriptMethod Item { param($idx) return $this._items[$idx] }
  $sh = [pscustomobject]@{ _wins = $wins }
  $sh | Add-Member ScriptMethod Windows { return $this._wins }
  return $sh
}

$ex = Get-StructuredDesktopExcerpt -Window ([ordered]@{ nativeWindowHandle = [int64]5000; processId = 100; className = 'CabinetWClass'; name = 'Downloads - File Explorer' }) -BudgetMs 500
if ($ex.kind -ne 'explorer') { throw "Expected kind=explorer, got $($ex.kind)" }
if ($ex.tabCount -ne 3) { throw "Expected tabCount=3, got $($ex.tabCount)" }
if ($ex.tabs.Count -ne 3) { throw "Expected 3 tabs[], got $($ex.tabs.Count)" }
if ($ex.tabs[0].index -ne 0 -or $ex.tabs[0].title -ne 'Documents' -or $ex.tabs[0].active -ne $false -or $ex.tabs[0].folderPath -ne 'C:\Users\Test\Documents') { throw "Tab 0 mismatch" }
if ($ex.tabs[1].index -ne 1 -or $ex.tabs[1].title -ne 'Downloads' -or $ex.tabs[1].active -ne $true  -or $ex.tabs[1].folderPath -ne 'C:\Users\Test\Downloads') { throw "Tab 1 (active) mismatch" }
if ($ex.tabs[2].index -ne 2 -or $ex.tabs[2].title -ne 'Projects'  -or $ex.tabs[2].active -ne $false -or $ex.tabs[2].folderPath -ne 'D:\Projects') { throw "Tab 2 mismatch" }
@{ explorerTabsExtracted = $true; tabCount = $ex.tabCount } | ConvertTo-Json -Compress
`;
  writeFileSync(expTabsPath, '\uFEFF' + psExpTabs, 'utf8');
  const expRun = spawnSync(
    powershell,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', expTabsPath, '-UiaPath', uiaPath],
    {
      encoding: 'utf8',
      timeout: 30000,
      env: {
        ...process.env,
        NODE_ENV: 'test',
        WCU_BROWSER_HEADLESS: '1',
        WCU_TEST_NO_TAKEOVER: '1',
        WCU_INDICATOR: '0',
        WCU_BIDI_OFFLINE: '1',
      },
    },
  );
  if (expRun.status !== 0) {
    throw new Error(`Explorer tabs harness failed (exit ${expRun.status}):\nSTDOUT:\n${expRun.stdout}\nSTDERR:\n${expRun.stderr}`);
  }
  const expLines = expRun.stdout.trim().split(/\r?\n/);
  summary.explorerTabs = JSON.parse(expLines[expLines.length - 1]);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log(JSON.stringify({ ok: true, suite: 'v7-iter5-w04-desktop-ps1', summary }, null, 2));
