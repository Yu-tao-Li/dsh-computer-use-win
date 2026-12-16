// Wave 6A (W6A-10) Hardening, OCR/Coordinate P0 Fixes, Chinese Desktop App Guards,
// Security Redlines (RED-06/RED-07), Perf/Leak Bounding, Window/Monitor Controls,
// and Native-Loader Defender Retry Contract Suite.
// Runs fully headless without stealing focus or touching scripts/native/* artifacts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { psDotSourceCoreReferences } from './netfx-helpers.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const uiaPath = path.join(repoRoot, 'scripts', 'windows-uia.ps1');
const loaderPath = path.join(repoRoot, 'scripts', 'native-loader.ps1');
const powershell = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';

const results = {};

// ============================================================================
// 1. UTF-8 with BOM & Static Source Contract Checks
// ============================================================================
{
  for (const [label, filePath] of [
    ['windows-uia.ps1', uiaPath],
    ['native-loader.ps1', loaderPath],
  ]) {
    const raw = readFileSync(filePath);
    assert.deepEqual(
      [...raw.subarray(0, 3)],
      [0xef, 0xbb, 0xbf],
      `${label} must retain UTF-8 BOM (EF BB BF) for Windows PowerShell 5.1`,
    );
    new TextDecoder('utf-8', { fatal: true }).decode(raw);
  }

  const uiaSrc = readFileSync(uiaPath, 'utf8');
  const loaderSrc = readFileSync(loaderPath, 'utf8');

  // F-02 / F-1.1: OCR upscale must never overwrite scale before comparing scores
  assert.doesNotMatch(
    uiaSrc,
    /if\s*\(\s*larger\s*>\s*scale\s*\*\s*1\.2\s*\)\s*\{\s*scale\s*=\s*larger;/,
    'WcuOcrCs must never overwrite scale before comparing bigRes score against result',
  );
  assert.match(uiaSrc, /ResolveResultScale\(/, 'WcuOcrCs must route scale adoption through ResolveResultScale');

  // D-01: IM multiline typing must NEVER send Shift+Enter
  assert.doesNotMatch(
    uiaSrc,
    /SendKeyChord\(@\('shift','enter'\)\)/,
    'IM multiline typing must never send Shift+Enter (causes premature sends in WeChat 3.9/4.0)',
  );

  // D-03: NativeEditClass must explicitly exclude RichEditD2DPT
  assert.match(
    uiaSrc,
    /\$script:NativeEditClass\s*=\s*'\^\(\?!RichEditD2DPT\$\)/,
    'NativeEditClass must explicitly exclude Win11 Notepad RichEditD2DPT',
  );

  // D-02: set_value fallback must guard unsafe Ctrl+A on spreadsheets & code editors
  assert.match(uiaSrc, /function Test-UnsafeSelectAllTarget\b/);
  assert.match(uiaSrc, /SET_VALUE_UNSAFE_SELECT_ALL:/);

  // RED-07: background type_text & keypress must check focused element for password fields
  const bgTypeBlock = uiaSrc.slice(
    uiaSrc.indexOf('if ($method -eq "background")'),
    uiaSrc.indexOf('# Foreground path (clipboard or sendinput)'),
  );
  assert.match(
    bgTypeBlock,
    /Assert-NotPasswordOrCredentialTarget[\s\S]*?-CheckFocusedElement/,
    'type_text(method:"background") must invoke Assert-NotPasswordOrCredentialTarget with -CheckFocusedElement',
  );
  const bgKeyBlock = uiaSrc.slice(
    uiaSrc.indexOf('if ($dispatch -eq "background")'),
    uiaSrc.indexOf('$sequence = New-Object'),
  );
  assert.match(
    bgKeyBlock,
    /Assert-NotPasswordOrCredentialTarget[\s\S]*?-CheckFocusedElement/,
    'keypress(dispatch:"background") must invoke Assert-NotPasswordOrCredentialTarget with -CheckFocusedElement',
  );

  // Perf/Leak: cornerTimer must not spin every 30ms unconditionally, and Stop-OcrProcess must run in Persistent finally
  assert.doesNotMatch(uiaSrc, /new\s+System\.Threading\.Timer\([\s\S]*?,\s*0,\s*30\)/);
  assert.match(uiaSrc, /CornerIdlePollIntervalMs\s*=\s*250/);
  assert.match(uiaSrc, /function Stop-OcrProcess\b/);
  assert.match(uiaSrc, /if \(Test-Path function:Stop-OcrProcess\) \{ Stop-OcrProcess \}/);

  // Native loader Defender backoff retry
  assert.match(loaderSrc, /function Invoke-WithDefenderRetry\b/);
  assert.match(loaderSrc, /function Move-HelperFileWithRetry\b/);
  assert.match(loaderSrc, /\[IO\.IOException\],\s*\[UnauthorizedAccessException\]/);

  results.bomAndStaticContracts = true;
}

// ============================================================================
// 2. Headless PowerShell AST, Real csc.exe Compilation Check (temp dir only),
//    and Deterministic Runtime Contract Tests
// ============================================================================
const scratch = mkdtempSync(path.join(os.tmpdir(), 'wcu-w6-hardening-'));
try {
  const harnessPath = path.join(scratch, 'w6-hardening-harness.ps1');
  const controlDir = path.join(scratch, 'control');
  const tempCompileDir = path.join(scratch, 'compile');

  const psHarness = String.raw`
param(
  [string]$UiaPath,
  [string]$LoaderPath,
  [string]$ControlDir,
  [string]$CompileDir
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

[void][IO.Directory]::CreateDirectory($ControlDir)
[void][IO.Directory]::CreateDirectory($CompileDir)

# 2.1 Parse both PowerShell scripts with 0 AST errors
$uiaSource = [IO.File]::ReadAllText($UiaPath, [Text.Encoding]::UTF8)
$loaderSource = [IO.File]::ReadAllText($LoaderPath, [Text.Encoding]::UTF8)
$t1 = $null; $e1 = $null
$uiaAst = [System.Management.Automation.Language.Parser]::ParseInput($uiaSource, [ref]$t1, [ref]$e1)
if ($e1.Count -gt 0) { throw "windows-uia.ps1 parse errors: $($e1[0].Message)" }
$t2 = $null; $e2 = $null
$loaderAst = [System.Management.Automation.Language.Parser]::ParseInput($loaderSource, [ref]$t2, [ref]$e2)
if ($e2.Count -gt 0) { throw "native-loader.ps1 parse errors: $($e2[0].Message)" }

function Load-AstFunc([string]$Name, [System.Management.Automation.Language.Ast]$Ast = $uiaAst, [scriptblock]$Transform = $null) {
  $fn = $Ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $Name }, $true)
  if ($null -eq $fn) { throw "Missing function $Name" }
  $text = $fn.Extent.Text
  if ($null -ne $Transform) { $text = & $Transform $text }
  $scoped = [regex]::Replace($text, '^\s*function\s+' + [regex]::Escape($Name) + '\b', "function script:$Name")
  . ([scriptblock]::Create($scoped))
}

function Get-AstScriptLiteral([string]$VarName) {
  $assign = $uiaAst.Find({ param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] -and $n.Left.VariablePath.UserPath -eq ('script:' + $VarName) }, $true)
  if ($null -eq $assign) { throw "Missing script:$VarName" }
  return [string]$assign.Right.Expression.Value
}

# 2.2 Compile both embedded C# sources (WcuCs & WcuOcrCs) with real .NET Framework 4.x csc.exe into temp dir
__WCU_CORE_REFS__
$fw = Get-NetFxFrameworkDir
$csc = Join-Path $fw 'csc.exe'
if (-not [IO.File]::Exists($csc)) { throw "csc.exe not found at $csc" }

$wcuCs = Get-AstScriptLiteral 'WcuCs'
$wcuOcrCs = Get-AstScriptLiteral 'WcuOcrCs'

$nativeCsFile = Join-Path $CompileDir 'wcu-native.cs'
$nativeDllFile = Join-Path $CompileDir 'wcu-native.dll'
[IO.File]::WriteAllText($nativeCsFile, $wcuCs, [Text.Encoding]::UTF8)
$nativeOut = & $csc /nologo /warnaserror /codepage:65001 /target:library "/out:$nativeDllFile" "/r:$(Join-Path $fw 'System.dll')" $nativeCsFile 2>&1
if ($LASTEXITCODE -ne 0) { throw "WcuCs csc.exe failed: $($nativeOut | Out-String)" }

$ocrCompiled = $false
$winmdDir = Join-Path ([Environment]::GetEnvironmentVariable('SystemRoot')) 'System32\WinMetadata'
$winmds = @('Windows.Media.winmd','Windows.Storage.winmd','Windows.Graphics.winmd','Windows.Foundation.winmd','Windows.Globalization.winmd')
$hasWinmd = $true
foreach ($w in $winmds) { if (-not [IO.File]::Exists((Join-Path $winmdDir $w))) { $hasWinmd = $false } }
if ($hasWinmd) {
  $ocrCsFile = Join-Path $CompileDir 'wcu-ocr.cs'
  $ocrDllFile = Join-Path $CompileDir 'wcu-ocr.dll'
  [IO.File]::WriteAllText($ocrCsFile, $wcuOcrCs, [Text.Encoding]::UTF8)
  $ocrRefs = @($winmds | ForEach-Object { '/r:' + (Join-Path $winmdDir $_) }) + @(
    ('/r:' + (Join-Path $fw 'System.Runtime.dll')),
    ('/r:' + (Join-Path $fw 'System.dll')),
    ('/r:' + (Join-Path $fw 'System.Runtime.WindowsRuntime.dll'))
  )
  $ocrArgs = @('/nologo','/warnaserror','/codepage:65001','/target:library',"/out:$ocrDllFile") + $ocrRefs + @($ocrCsFile)
  $ocrOut = & $csc @ocrArgs 2>&1
  if ($LASTEXITCODE -ne 0) { throw "WcuOcrCs csc.exe failed: $($ocrOut | Out-String)" }
  if ($PSVersionTable.PSEdition -eq 'Core') {
    # WinRT .winmd assembly reflection requires .NET Framework 4.x (matching production Read-OcrWithWindowsPowerShell).
    $winPs51 = Get-WindowsPowerShellExe
    $ocrCheckScript = Join-Path $CompileDir 'w6-ocr-scale-check.ps1'
    $ocrCheckCode = @'
param([string]$OcrDllFile)
$ErrorActionPreference = 'Stop'
[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes($OcrDllFile))
$adoptedLow = $true
$sLow = [WindowsComputerUseOcr]::ResolveResultScale(1.0, 50, 2.5, 10, [ref]$adoptedLow)
if ($adoptedLow -or [Math]::Abs($sLow - 1.0) -gt 0.0001) { throw "OCR scale low failed: scale=$sLow adopted=$adoptedLow" }
$adoptedHigh = $false
$sHigh = [WindowsComputerUseOcr]::ResolveResultScale(1.0, 50, 2.5, 65, [ref]$adoptedHigh)
if (-not $adoptedHigh -or [Math]::Abs($sHigh - 2.5) -gt 0.0001) { throw "OCR scale high failed: scale=$sHigh adopted=$adoptedHigh" }
$adoptedTie = $false
$sTie = [WindowsComputerUseOcr]::ResolveResultScale(1.0, 40, 2.0, 40, [ref]$adoptedTie)
if (-not $adoptedTie -or [Math]::Abs($sTie - 2.0) -gt 0.0001) { throw "OCR scale tie failed: scale=$sTie adopted=$adoptedTie" }
Write-Output 'OCR_SCALE_OK'
'@
    [IO.File]::WriteAllText($ocrCheckScript, $ocrCheckCode, [Text.UTF8Encoding]::new($true))
    $ocrCheckOut = & $winPs51 -NoProfile -ExecutionPolicy Bypass -File $ocrCheckScript -OcrDllFile $ocrDllFile 2>&1
    if ($LASTEXITCODE -ne 0 -or ($ocrCheckOut -join '; ') -notmatch 'OCR_SCALE_OK') {
      throw "WcuOcrCs WinRT 5.1 ResolveResultScale check failed: $($ocrCheckOut | Out-String)"
    }
    $ocrCompiled = $true
  } else {
    [void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes($ocrDllFile))
    $ocrCompiled = $true

    # Verify ResolveResultScale contract directly on compiled WindowsComputerUseOcr
    $adoptedLow = $true
    $sLow = [WindowsComputerUseOcr]::ResolveResultScale(1.0, 50, 2.5, 10, [ref]$adoptedLow)
    if ($adoptedLow -or [Math]::Abs($sLow - 1.0) -gt 0.0001) {
      throw "OCR scale must stay at initialScale (1.0) when enlarged score (10) < initial score (50), got scale=$sLow adopted=$adoptedLow"
    }
    $adoptedHigh = $false
    $sHigh = [WindowsComputerUseOcr]::ResolveResultScale(1.0, 50, 2.5, 65, [ref]$adoptedHigh)
    if (-not $adoptedHigh -or [Math]::Abs($sHigh - 2.5) -gt 0.0001) {
      throw "OCR scale must adopt candidateScale (2.5) when enlarged score (65) >= initial score (50), got scale=$sHigh adopted=$adoptedHigh"
    }
    $adoptedTie = $false
    $sTie = [WindowsComputerUseOcr]::ResolveResultScale(1.0, 40, 2.0, 40, [ref]$adoptedTie)
    if (-not $adoptedTie -or [Math]::Abs($sTie - 2.0) -gt 0.0001) {
      throw "OCR scale must adopt candidateScale on equal score tie, got scale=$sTie adopted=$adoptedTie"
    }
  }
}

# 2.3 Verify native-loader.ps1 Defender retry & file replace/move helpers
. $LoaderPath
$attempts = 0
$retryVal = Invoke-WithDefenderRetry -MaxAttempts 5 -BackoffMs @(1, 1, 1, 1) -Operation {
  $script:attempts++
  if ($script:attempts -eq 1) { throw (New-Object System.IO.IOException 'Simulated Defender sharing violation') }
  if ($script:attempts -eq 2) { throw (New-Object System.UnauthorizedAccessException 'Simulated Defender access lock') }
  return 'recovered'
}
if ($retryVal -ne 'recovered' -or $attempts -ne 3) { throw "Expected recovery on attempt 3, got val=$retryVal attempts=$attempts" }

$exhausted = $false
try {
  [void](Invoke-WithDefenderRetry -MaxAttempts 3 -BackoffMs @(1, 1) -Operation {
    throw (New-Object System.IO.IOException 'Persistent lock')
  })
} catch [IO.IOException] {
  $exhausted = $true
}
if (-not $exhausted) { throw 'Invoke-WithDefenderRetry must rethrow original IOException after max attempts' }

$src1 = Join-Path $CompileDir 'move-src-1.tmp'
$dst1 = Join-Path $CompileDir 'move-dst.dll'
[IO.File]::WriteAllText($src1, 'v1')
Move-HelperFileWithRetry -Source $src1 -Destination $dst1 -BackoffMs @(1, 1)
if ([IO.File]::ReadAllText($dst1) -ne 'v1') { throw 'Move-HelperFileWithRetry failed initial Move' }
$src2 = Join-Path $CompileDir 'move-src-2.tmp'
[IO.File]::WriteAllText($src2, 'v2')
Move-HelperFileWithRetry -Source $src2 -Destination $dst1 -BackoffMs @(1, 1)
if ([IO.File]::ReadAllText($dst1) -ne 'v2') { throw 'Move-HelperFileWithRetry failed File.Replace' }

# Verify Invoke-WithDefenderRetry preserves [byte[]] without pipeline unrolling into [object[]]
$rawBytes = Invoke-WithDefenderRetry -Operation { [byte[]]$b = [IO.File]::ReadAllBytes($dst1); return ,$b }
if (-not ($rawBytes -is [byte[]]) -or $rawBytes.Length -ne 2) {
  throw "Invoke-WithDefenderRetry must preserve [byte[]] type without unrolling (got $($rawBytes.GetType().FullName))"
}

# 2.4 Load core PS helpers with deterministic native/graphics stubs (no live desktop dependency)
Load-AstFunc 'Get-Prop'
Load-AstFunc 'Invoke-Safe'
Load-AstFunc 'Test-PrivacyCurtainActive'
Load-AstFunc 'Assert-NoPrivacyCurtain'
Load-AstFunc 'Test-UnsafeSelectAllTarget'
Load-AstFunc 'Register-ObservedElement'
Load-AstFunc 'Prune-WindowIdentityCache'

# Load $script:CredentialProcessNames and $script:NativeEditClass assignments
foreach ($varName in @('CredentialProcessNames', 'ImProcessNames', 'NativeEditClass')) {
  $node = $uiaAst.Find({ param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] -and $n.Left.VariablePath.UserPath -eq ('script:' + $varName) }, $true)
  if ($null -eq $node) { throw "Missing script variable $varName" }
  . ([scriptblock]::Create($node.Extent.Text))
}

# 2.5 RED-06: handoff.json 0-byte / truncated / malformed Fail-Closed + state fallback
$env:WCU_CONTROL_DIR = $ControlDir
$handoffPath = Join-Path $ControlDir 'handoff.json'

# Non-existent -> false
if (Test-PrivacyCurtainActive) { throw 'Missing handoff.json must not activate curtain' }

# 0-byte file -> Fail-Closed ($true)
[IO.File]::WriteAllBytes($handoffPath, [byte[]]@())
if (-not (Test-PrivacyCurtainActive)) { throw '0-byte handoff.json MUST fail closed (return true)' }

# Truncated/corrupt JSON -> Fail-Closed ($true)
[IO.File]::WriteAllText($handoffPath, '{"privacyCurtain":', [Text.Encoding]::UTF8)
if (-not (Test-PrivacyCurtainActive)) { throw 'Truncated JSON handoff.json MUST fail closed (return true)' }

# state='awaiting_human' with privacyCurtain=false -> Fail-Closed ($true)
[IO.File]::WriteAllText($handoffPath, '{"privacyCurtain":false,"state":"awaiting_human"}', [Text.Encoding]::UTF8)
if (-not (Test-PrivacyCurtainActive)) { throw 'state=awaiting_human MUST activate curtain even if privacyCurtain=false' }

# state='paused_by_user' with privacyCurtain=false -> Fail-Closed ($true)
[IO.File]::WriteAllText($handoffPath, '{"privacyCurtain":false,"state":"paused_by_user"}', [Text.Encoding]::UTF8)
if (-not (Test-PrivacyCurtainActive)) { throw 'state=paused_by_user MUST activate curtain' }

# Equal byte lengths and a shared past timestamp, even on a delayed first read.
$sameTick = [DateTime]::UtcNow.AddSeconds(-2)
foreach ($expected in @($false, $true, $false)) {
  $flag = if ($expected) { 'true ' } else { 'false' }
  [IO.File]::WriteAllText($handoffPath, ('{"privacyCurtain":' + $flag + ',"state":"idle"}'), [Text.Encoding]::UTF8)
  [IO.File]::SetLastWriteTimeUtc($handoffPath, $sameTick)
  if ((Test-PrivacyCurtainActive) -ne $expected) { throw "Same timestamp: expected privacyCurtain=$expected" }
}
[IO.File]::Delete($handoffPath)

# 2.6 D-03: NativeEditClass excludes RichEditD2DPT while retaining classic Win32 Edit/RichEdit
if ('RichEditD2DPT' -match $script:NativeEditClass) { throw 'RichEditD2DPT must NOT match NativeEditClass' }
foreach ($okClass in @('Edit','RichEdit20W','RichEdit50W','WindowsForms10.EDIT.app.0.141b42a_r8_ad1')) {
  if ($okClass -notmatch $script:NativeEditClass) { throw "Classic edit class $okClass must still match NativeEditClass" }
}

# 2.7 D-02: Test-UnsafeSelectAllTarget spreadsheet & code editor guards
$rExcelGrid = Test-UnsafeSelectAllTarget -ProcessName 'EXCEL.EXE' -ControlType 'DataGrid' -ClassName 'EXCEL7' -ElementName 'Sheet1'
if (-not $rExcelGrid.unsafe -or $rExcelGrid.reason -ne 'spreadsheet_grid') { throw "Excel grid must be blocked: $($rExcelGrid | ConvertTo-Json -Compress)" }
$rWpsSheet = Test-UnsafeSelectAllTarget -ProcessName 'et.exe' -ControlType 'Pane' -ClassName 'Qt5QWindowIcon' -ElementName 'WorkSheet'
if (-not $rWpsSheet.unsafe -or $rWpsSheet.reason -ne 'spreadsheet_grid') { throw "WPS spreadsheet must be blocked: $($rWpsSheet | ConvertTo-Json -Compress)" }
$rExcelNameBox = Test-UnsafeSelectAllTarget -ProcessName 'EXCEL.EXE' -ControlType 'Edit' -ClassName 'Edit' -ElementName 'Name Box' -AutomationId 'NameBox'
if ($rExcelNameBox.unsafe) { throw 'Excel Name Box must be allowed' }
$rVscodeMonaco = Test-UnsafeSelectAllTarget -ProcessName 'Code.exe' -ControlType 'Edit' -ClassName 'Chrome_RenderWidgetHostHWND' -ElementName 'Editor content;Press Alt+F1 for Accessibility Options.'
if (-not $rVscodeMonaco.unsafe -or $rVscodeMonaco.reason -ne 'code_editor') { throw "VS Code Monaco editor must be blocked: $($rVscodeMonaco | ConvertTo-Json -Compress)" }
$rVscodeFind = Test-UnsafeSelectAllTarget -ProcessName 'Code.exe' -ControlType 'Edit' -ClassName 'Chrome_RenderWidgetHostHWND' -ElementName 'Find'
if ($rVscodeFind.unsafe) { throw 'VS Code Find input must be allowed' }
$rNotepad = Test-UnsafeSelectAllTarget -ProcessName 'notepad.exe' -ControlType 'Edit' -ClassName 'Edit' -ElementName 'Text Editor'
if ($rNotepad.unsafe) { throw 'Ordinary Notepad edit must be allowed' }

# 2.8 Stub WindowsComputerUseNative for DPI, Credential Window, Clip, Monitor, Confirm-VisualPoint, Cache Pruning
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
$drawRefs = Get-HelperReferences
Add-Type -ReferencedAssemblies $drawRefs -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Drawing;

public static class WindowsComputerUseNative {
  public struct RECT { public int left, top, right, bottom; }
  public struct MonitorMetrics {
    public bool Primary;
    public int X, Y, Width, Height, Dpi;
    public int WorkX, WorkY, WorkWidth, WorkHeight;
  }
  public sealed class InputProcessIdentity { public string ImagePath; }

  public static bool SetPmV2Result = false;
  public static bool AlreadyPmV2 = true;
  public static bool SetSystemDpiCalled = false;
  public static long Foreground = 100;
  public static long[] TopWindows = new long[] { 100 };
  public static HashSet<long> Alive = new HashSet<long>(new long[] { 100, 200, 300 });
  public static Dictionary<long, uint> PidByHwnd = new Dictionary<long, uint>();
  public static Dictionary<uint, string> ImageByPid = new Dictionary<uint, string>();
  public static Dictionary<long, string> TitleByHwnd = new Dictionary<long, string>();
  public static Dictionary<long, RECT> OuterRects = new Dictionary<long, RECT>();
  public static Dictionary<long, RECT> ExtRects = new Dictionary<long, RECT>();
  public static bool FailDwm = false;
  public static MonitorMetrics[] Monitors = new MonitorMetrics[] {
    new MonitorMetrics { Primary=true, X=0, Y=0, Width=1920, Height=1080, Dpi=96, WorkX=0, WorkY=0, WorkWidth=1920, WorkHeight=1040 },
    new MonitorMetrics { Primary=false, X=1920, Y=0, Width=2560, Height=1440, Dpi=144, WorkX=1920, WorkY=0, WorkWidth=2560, WorkHeight=1400 }
  };

  public static bool SetProcessDpiAwarenessContext(IntPtr ctx) { return SetPmV2Result; }
  public static bool IsPerMonitorV2Aware() { return AlreadyPmV2; }
  public static int GetCurrentDpiAwareness() { return AlreadyPmV2 ? 2 : 0; }
  public static bool SetProcessDPIAware() { SetSystemDpiCalled = true; return true; }
  public static bool IsWindow(IntPtr h) { return Alive.Contains(h.ToInt64()); }
  public static bool IsWindowVisible(IntPtr h) { return true; }
  public static bool IsIconic(IntPtr h) { return false; }
  public static bool IsWindowCloaked(IntPtr h) { return false; }
  public static bool IsZeroAlphaLayered(IntPtr h) { return false; }
  public static bool IsWindowEnabled(IntPtr h) { return true; }
  public static IntPtr GetForegroundWindow() { return new IntPtr(Foreground); }
  public static IntPtr[] TopLevelWindows() { return Array.ConvertAll(TopWindows, h => new IntPtr(h)); }
  public static uint GetWindowThreadProcessId(IntPtr h, out uint pid) {
    uint p;
    pid = PidByHwnd.TryGetValue(h.ToInt64(), out p) ? p : 1000u;
    return 1u;
  }
  public static InputProcessIdentity ReadInputProcess(uint pid, bool checkImage) {
    string img;
    return new InputProcessIdentity { ImagePath = ImageByPid.TryGetValue(pid, out img) ? img : @"C:\Windows\notepad.exe" };
  }
  public static int GetWindowText(IntPtr h, System.Text.StringBuilder sb, int cap) {
    string t;
    if (TitleByHwnd.TryGetValue(h.ToInt64(), out t)) { sb.Append(t); return t.Length; }
    return 0;
  }
  public static int GetClassName(IntPtr h, System.Text.StringBuilder sb, int cap) { sb.Append("TestWin"); return 7; }
  public static bool GetWindowRect(IntPtr h, out RECT r) {
    if (OuterRects.TryGetValue(h.ToInt64(), out r)) return true;
    r = new RECT { left=993, top=200, right=1807, bottom=807 };
    return true;
  }
  public static int DwmGetWindowAttribute(IntPtr h, int attr, out RECT r, int size) {
    if (FailDwm) { r = new RECT(); return -1; }
    if (ExtRects.TryGetValue(h.ToInt64(), out r)) return 0;
    r = new RECT { left=1000, top=200, right=1800, bottom=800 };
    return 0;
  }
  public static RECT PrintWindowRect(IntPtr h, RECT outer) { return outer; }
  public static bool PrintWindow(IntPtr h, IntPtr hdc, uint flags) { return false; }
  public static IntPtr GetWindow(IntPtr h, uint cmd) { return IntPtr.Zero; }
  public static MonitorMetrics[] GetMonitors() { return Monitors; }
  public static int[] GetMonitorWorkAreaForWindow(IntPtr h) { return new int[] { 0, 0, 1920, 1040 }; }
  public static int[] ClampWindowPosition(int x, int y, int w, int h) { return new int[] { x, y, 0 }; }
  public static bool ShowWindow(IntPtr h, int cmd) { LastShowCmd = cmd; return true; }
  public static bool IsZoomed(IntPtr h) { return false; }
  public static uint SWP_NOSIZE = 0x0001;
  public static uint SWP_NOZORDER = 0x0004;
  public static uint SWP_NOACTIVATE = 0x0010;
  public static int LastShowCmd = -1;
  public static int LastPosX = 0, LastPosY = 0, LastPosW = 0, LastPosH = 0;
  public static bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int h2, uint f) {
    LastPosX = x; LastPosY = y; LastPosW = w; LastPosH = h2; return true;
  }
}

public class TrackedGraphics : IDisposable {
  private Graphics g;
  public static bool ThrowOnCopy = false;
  public static int ActiveCount = 0;
  public static TrackedGraphics FromImage(Image image) { ActiveCount++; return new TrackedGraphics { g = Graphics.FromImage(image) }; }
  public void CopyFromScreen(int x, int y, int dx, int dy, Size size) {
    if (ThrowOnCopy) throw new System.ComponentModel.Win32Exception(6, "Simulated UAC/lockscreen handle invalid");
    g.Clear(Color.SteelBlue);
  }
  public void DrawImage(Image image, int x, int y, int w, int h) { g.DrawImage(image, x, y, w, h); }
  public System.Drawing.Drawing2D.InterpolationMode InterpolationMode { set { g.InterpolationMode = value; } }
  public void Dispose() { ActiveCount--; g.Dispose(); }
}
'@

# 2.9 Verify Set-DpiAware does NOT downgrade existing Per-Monitor V2 to 'system'
Load-AstFunc 'Set-DpiAware'
[WindowsComputerUseNative]::SetPmV2Result = $false
[WindowsComputerUseNative]::AlreadyPmV2 = $true
[WindowsComputerUseNative]::SetSystemDpiCalled = $false
Set-DpiAware
if ($script:DpiAwarenessMode -ne 'per-monitor-v2') { throw "Set-DpiAware wrongly downgraded PMv2 to '$script:DpiAwarenessMode'" }
if ([WindowsComputerUseNative]::SetSystemDpiCalled) { throw 'Set-DpiAware must not call SetProcessDPIAware when PMv2 is already active' }

# 2.10 Verify RED-07 Credential Manager / Password Manager read-only block
Load-AstFunc 'Get-ProcessImageBaseName'
Load-AstFunc 'Test-IsCredentialProcess'
Load-AstFunc 'Test-IsCredentialWindow'
Load-AstFunc 'Assert-NotCredentialWindow'

[WindowsComputerUseNative]::PidByHwnd[100] = 1000
[WindowsComputerUseNative]::ImageByPid[1000] = 'C:\Windows\System32\notepad.exe'
[WindowsComputerUseNative]::TitleByHwnd[100] = 'Untitled - Notepad'

[WindowsComputerUseNative]::PidByHwnd[200] = 2000
[WindowsComputerUseNative]::ImageByPid[2000] = 'C:\Program Files\KeePass Password Safe 2\KeePass.exe'
[WindowsComputerUseNative]::TitleByHwnd[200] = 'Database.kdbx - KeePass'

[WindowsComputerUseNative]::PidByHwnd[201] = 2001
[WindowsComputerUseNative]::ImageByPid[2001] = 'C:\Users\alice\AppData\Local\Programs\Bitwarden\Bitwarden.exe'
[WindowsComputerUseNative]::TitleByHwnd[201] = 'Bitwarden'

[WindowsComputerUseNative]::PidByHwnd[202] = 2002
[WindowsComputerUseNative]::ImageByPid[2002] = 'C:\Windows\explorer.exe'
[WindowsComputerUseNative]::TitleByHwnd[202] = 'Credential Manager'

[WindowsComputerUseNative]::PidByHwnd[203] = 2003
[WindowsComputerUseNative]::ImageByPid[2003] = 'C:\Windows\explorer.exe'
[WindowsComputerUseNative]::TitleByHwnd[203] = '凭据管理器'

# Ordinary window allowed
Assert-NotCredentialWindow -WindowElement @{ nativeWindowHandle = 100; processId = 1000; name = 'Untitled - Notepad' } -Context 'screenshot'

foreach ($credCase in @(
  @{ hwnd = 200; pid = 2000; title = 'Database.kdbx - KeePass'; label = 'KeePass' },
  @{ hwnd = 201; pid = 2001; title = 'Bitwarden'; label = 'Bitwarden' },
  @{ hwnd = 202; pid = 2002; title = 'Credential Manager'; label = 'WinCredMgr EN' },
  @{ hwnd = 203; pid = 2003; title = '凭据管理器'; label = 'WinCredMgr ZH' }
)) {
  $blocked = $false
  try {
    Assert-NotCredentialWindow -WindowElement @{ nativeWindowHandle = $credCase.hwnd; processId = $credCase.pid; name = $credCase.title } -Context 'screenshot'
  } catch {
    if ($_.Exception.Message -match 'WCU_CREDENTIAL_WINDOW_BLOCKED' -and $_.Exception.Message -match 'HIGH_RISK_CLASS_A') {
      $blocked = $true
    } else { throw }
  }
  if (-not $blocked) { throw "Read-only capture on $($credCase.label) MUST be blocked with WCU_CREDENTIAL_WINDOW_BLOCKED" }
}

# Desktop-wide capture blocked when KeePass is visible among top-level windows
[WindowsComputerUseNative]::TopWindows = @(100, 200)
$deskBlocked = $false
try {
  Assert-NotCredentialWindow -WindowElement $null -Context 'screenshot'
} catch {
  if ($_.Exception.Message -match 'WCU_CREDENTIAL_WINDOW_BLOCKED') { $deskBlocked = $true } else { throw }
}
if (-not $deskBlocked) { throw 'Desktop-wide capture must block when KeePass is visible on screen' }
[WindowsComputerUseNative]::TopWindows = @(100)

# 2.11 Verify unified DWMWA_EXTENDED_FRAME_BOUNDS + meta.clip.space:'window' + screenClip + monitor screenshot + GDI dispose on exception
Load-AstFunc 'Convert-Rect'
Load-AstFunc 'Get-ExtendedFrameBounds'
Load-AstFunc 'Test-InputWindow'
Load-AstFunc 'Test-WindowScreenCapture'
Load-AstFunc 'Try-PrintWindowCapture'
Load-AstFunc 'Remove-TempFile'
Load-AstFunc 'Remove-OldScreenshots'
Load-AstFunc 'Get-SingleWindowInfo'
Load-AstFunc 'Capture-Screenshot' $uiaAst {
  param($t)
  $t = $t.Replace('[System.Drawing.Graphics]', '[TrackedGraphics]')
  $t = $t.Replace('[System.Windows.Forms.SystemInformation]::VirtualScreen', '([Drawing.Rectangle]::new(0,0,4480,1440))')
  return $t
}

# Get-SingleWindowInfo must use DWMWA_EXTENDED_FRAME_BOUNDS (1000,200,800,600) instead of shadowed GetWindowRect (993,200,814,607)
$winInfo = Get-SingleWindowInfo 100
if ($winInfo.boundingBox.x -ne 1000 -or $winInfo.boundingBox.width -ne 800 -or $winInfo.boundingBox.height -ne 600) {
  throw "Get-SingleWindowInfo must prefer DWMWA_EXTENDED_FRAME_BOUNDS, got $($winInfo.boundingBox | ConvertTo-Json -Compress)"
}

# Window-space clip must output real window-local coordinates in meta.clip AND physical screen coords in meta.screenClip
$shotWinClip = Capture-Screenshot -WindowElement @{ nativeWindowHandle = 100; processId = 1000 } -Clip @{ x = 100; y = 50; width = 200; height = 120 } -ClipSpace 'window' -InMemory
if ($shotWinClip.clip.space -ne 'window' -or $shotWinClip.clip.x -ne 100 -or $shotWinClip.clip.y -ne 50 -or $shotWinClip.clip.width -ne 200 -or $shotWinClip.clip.height -ne 120) {
  throw "meta.clip with space:'window' must return window-local coords, got $($shotWinClip.clip | ConvertTo-Json -Compress)"
}
if ($shotWinClip.screenClip.space -ne 'screen' -or $shotWinClip.screenClip.x -ne 1100 -or $shotWinClip.screenClip.y -ne 250) {
  throw "meta.screenClip must return physical screen coords, got $($shotWinClip.screenClip | ConvertTo-Json -Compress)"
}
if ($shotWinClip.bounds.x -ne 1100 -or $shotWinClip.bounds.y -ne 250 -or $shotWinClip.origin.x -ne 1100 -or $shotWinClip.origin.y -ne 250) {
  throw "meta.bounds/origin must remain physical screen coords, got bounds=$($shotWinClip.bounds | ConvertTo-Json -Compress)"
}

# Window capture failure with clipSpace:'window' must throw WCU_CLIP_WINDOW_UNAVAILABLE (never crop primary top-left!)
[WindowsComputerUseNative]::FailDwm = $true
$winClipUnavailable = $false
try {
  [void](Capture-Screenshot -WindowElement @{ nativeWindowHandle = 100; processId = 1000 } -Clip @{ x = 10; y = 10; width = 80; height = 60 } -ClipSpace 'window' -InMemory)
} catch {
  if ($_.Exception.Message -match 'WCU_CLIP_WINDOW_UNAVAILABLE') { $winClipUnavailable = $true } else { throw }
}
[WindowsComputerUseNative]::FailDwm = $false
if (-not $winClipUnavailable) { throw 'Window capture failure with clipSpace:window must throw WCU_CLIP_WINDOW_UNAVAILABLE' }

# Monitor-targeted screenshot (monitor 0 and monitor 1) + out-of-range check
$shotMon1 = Capture-Screenshot -Monitor 1 -MaxWidth 0 -InMemory
if ($shotMon1.monitorIndex -ne 1 -or $shotMon1.bounds.x -ne 1920 -or $shotMon1.bounds.width -ne 2560 -or $shotMon1.bounds.height -ne 1440) {
  throw "Monitor 1 screenshot mismatch: $($shotMon1 | ConvertTo-Json -Depth 4 -Compress)"
}
$badMon = $false
try { [void](Capture-Screenshot -Monitor 99 -InMemory) } catch { if ($_.Exception.Message -match 'INVALID_ARGUMENTS') { $badMon = $true } else { throw } }
if (-not $badMon) { throw 'Out-of-range monitor index must throw INVALID_ARGUMENTS' }

# GDI leak safety: CopyFromScreen exception must still dispose Graphics (ActiveCount returns to 0)
[TrackedGraphics]::ThrowOnCopy = $true
$copyFailed = $false
try { [void](Capture-Screenshot -Monitor 0 -InMemory) } catch { $copyFailed = $true }
[TrackedGraphics]::ThrowOnCopy = $false
if (-not $copyFailed) { throw 'Expected simulated CopyFromScreen failure' }
if ([TrackedGraphics]::ActiveCount -ne 0) { throw "Graphics leaked on CopyFromScreen exception (ActiveCount=$([TrackedGraphics]::ActiveCount))" }

# 2.12 Verify Confirm-VisualPoint respects _visualGuard.clip / windowBounds / windowDx / windowDy
Load-AstFunc 'Confirm-VisualPoint'
$script:LastConfirmCap = $null
function Get-ObservationWindow { return @{ nativeWindowHandle = 100; processId = 1000 } }
$script:VisualClipBytes = [byte[]](10, 20, 30, 40)
$sha = [Security.Cryptography.SHA256]::Create()
try { $clipDigest = [BitConverter]::ToString($sha.ComputeHash($script:VisualClipBytes)).Replace('-','').ToLowerInvariant() } finally { $sha.Dispose() }
function Capture-Screenshot {
  param($WindowElement, $MaxWidth, $Clip, $ClipSpace, [switch]$InMemory, [switch]$WindowOnly)
  $script:LastConfirmCap = @{ MaxWidth = $MaxWidth; Clip = $Clip; ClipSpace = $ClipSpace }
  return @{
    method = 'screen-region'
    bounds = @{ x = $Clip.x; y = $Clip.y; width = $Clip.width; height = $Clip.height }
    imageScale = 1.0
    pngBytes = $script:VisualClipBytes
  }
}
# Simulate window translated from (1000,200) to (1150,160) with same 800x600 size
[WindowsComputerUseNative]::ExtRects[100] = New-Object WindowsComputerUseNative+RECT
$rMoved = New-Object WindowsComputerUseNative+RECT
$rMoved.left = 1150; $rMoved.top = 160; $rMoved.right = 1950; $rMoved.bottom = 760
[WindowsComputerUseNative]::ExtRects[100] = $rMoved

$clipGuard = @{
  pid = 1000
  width = 300; height = 200
  dx = 50; dy = 40
  imageScale = 1.0
  digest = $clipDigest
  expires = [DateTimeOffset]::UtcNow.AddMinutes(1).ToUnixTimeMilliseconds()
  clip = @{ x = 1200; y = 300; width = 300; height = 200 }
  windowBounds = @{ x = 1000; y = 200; width = 800; height = 600 }
  windowDx = 250; windowDy = 140
}
$pt = @{ x = 0; y = 0 }
Confirm-VisualPoint @{ _visualGuard = $clipGuard; nativeWindowHandle = 100 } $pt $true
if ($script:LastConfirmCap.MaxWidth -ne 3840 -or $script:LastConfirmCap.ClipSpace -ne 'screen') {
  throw "Confirm-VisualPoint must recapture clipped ROI at MaxWidth 3840, got $($script:LastConfirmCap | ConvertTo-Json -Compress)"
}
if ($script:LastConfirmCap.Clip.x -ne 1350 -or $script:LastConfirmCap.Clip.y -ne 260) {
  throw "Confirm-VisualPoint must translate clip by window shift (+150,-40), got $($script:LastConfirmCap.Clip | ConvertTo-Json -Compress)"
}
if ($pt.x -ne 1400 -or $pt.y -ne 300) {
  throw "Confirm-VisualPoint must map point via now + windowDx/windowDy (1400,300), got ($($pt.x),$($pt.y))"
}

# 2.13 Verify ElementRegistry & WindowIdentity bounded eviction & dead HWND cleanup
$script:ElementGeneration = 1
$script:ElementRegistry = @{}
for ($i = 0; $i -lt 6005; $i++) {
  $h = if ($i -lt 2000) { 99999 } else { 100 }
  Register-ObservedElement -Id "el-$i" -Element $null -Owner @{ nativeWindowHandle = $h; processId = 1000 }
}
if ($script:ElementRegistry.Count -gt 6000) {
  throw "ElementRegistry exceeded 6000 cap under same-generation load: $($script:ElementRegistry.Count)"
}
if ($script:ElementRegistry.ContainsKey('el-0')) {
  throw 'Dead HWND entries (99999) should have been evicted from ElementRegistry'
}

$script:WindowIdentity = @{}
$nowMs = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
for ($i = 0; $i -lt 300; $i++) {
  $h = if ($i -lt 100) { 88888 } else { 100 }
  $script:WindowIdentity["win-$i"] = @{ hwnd = $h; pid = 1000; ts = ($nowMs - (300 - $i) * 10) }
}
Prune-WindowIdentityCache -NowMs $nowMs -MaxEntries 256
if ($script:WindowIdentity.Count -gt 256) {
  throw "WindowIdentity exceeded 256 cap after prune: $($script:WindowIdentity.Count)"
}

# 2.14 Verify Initialize-ChromiumPages 3s window cache hit avoids redundant probe
Load-AstFunc 'Initialize-ChromiumPages'
$script:ChromiumPages = @{}
$script:ChromiumWindowStatusCache = @{}
$script:ChromiumStatusCacheTtlMs = 3000
$script:ProbeCalls = 0
function Measure-ChromiumRendererOnce {
  param([IntPtr]$Renderer, [int]$LimitMs, [bool]$NeedContent)
  $script:ProbeCalls++
  return @{ ready = $true; facts = @{ hasText = $true; truncated = $false } }
}
Add-Type -TypeDefinition @'
using System;
public static class W6ChromiumStub {
  public static IntPtr[] Renderers = new IntPtr[] { new IntPtr(300) };
}
'@
$initAst = $uiaAst.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Initialize-ChromiumPages' }, $true)
$initBody = $initAst.Extent.Text.Replace('[WindowsComputerUseNative]::ChromiumRenderers([IntPtr]$winHwnd, 8)', '[W6ChromiumStub]::Renderers').Replace('[WindowsComputerUseNative]::IsResponsive($renderer)', '$true')
$initBody = [regex]::Replace($initBody, '^\s*function\s+Initialize-ChromiumPages\b', 'function script:Initialize-ChromiumPages')
. ([scriptblock]::Create($initBody))
$trav = @{ watch = [Diagnostics.Stopwatch]::StartNew(); budgetMs = 2000 }
$c1 = Initialize-ChromiumPages @{ nativeWindowHandle = 100; processId = 1000 } $trav
$c2 = Initialize-ChromiumPages @{ nativeWindowHandle = 100; processId = 1000 } $trav
if ($c1.state -ne 'ready' -or $c1.contentState -ne 'content' -or $c2.state -ne 'ready' -or $script:ProbeCalls -ne 1) {
  throw "Initialize-ChromiumPages 3s cache must skip second probe (probeCalls=$($script:ProbeCalls), c1=$($c1 | ConvertTo-Json -Compress), c2=$($c2 | ConvertTo-Json -Compress))"
}

@{
  ok = $true
  astParsed = $true
  nativeCscClean = $true
  ocrCscClean = $ocrCompiled
  defenderRetryVerified = $true
  handoffFailClosedVerified = $true
  richEditD2DPTExcluded = $true
  unsafeSelectAllGuarded = $true
  dpiNoDowngrade = $true
  credentialReadOnlyBlocked = $true
  windowClipAndMonitorVerified = $true
  confirmVisualPointClipVerified = $true
  cachesBounded = $true
  chromiumCacheVerified = $true
} | ConvertTo-Json -Compress
`;

  writeFileSync(harnessPath, '\ufeff' + psHarness.replace('__WCU_CORE_REFS__', psDotSourceCoreReferences()), 'utf8');
  const res = spawnSync(
    powershell,
    [
      '-NoProfile',
      '-STA',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      harnessPath,
      '-UiaPath',
      uiaPath,
      '-LoaderPath',
      loaderPath,
      '-ControlDir',
      controlDir,
      '-CompileDir',
      tempCompileDir,
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 },
  );

  assert.equal(
    res.status,
    0,
    `PowerShell hardening harness failed (exit=${res.status}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
  );
  const lastLine = res.stdout.trim().split(/\r?\n/).pop();
  const psSummary = JSON.parse(lastLine);
  assert.equal(psSummary.ok, true);
  assert.equal(psSummary.nativeCscClean, true);
  assert.equal(psSummary.defenderRetryVerified, true);
  assert.equal(psSummary.handoffFailClosedVerified, true);
  assert.equal(psSummary.richEditD2DPTExcluded, true);
  assert.equal(psSummary.unsafeSelectAllGuarded, true);
  assert.equal(psSummary.dpiNoDowngrade, true);
  assert.equal(psSummary.credentialReadOnlyBlocked, true);
  assert.equal(psSummary.windowClipAndMonitorVerified, true);
  assert.equal(psSummary.confirmVisualPointClipVerified, true);
  assert.equal(psSummary.cachesBounded, true);
  assert.equal(psSummary.chromiumCacheVerified, true);
  results.powershellContracts = psSummary;

  // ============================================================================
  // 3. Headless Invoke-Action contract check for move_window (state/snap) & IM safe paste
  // ============================================================================
  const actionHarnessPath = path.join(scratch, 'w6-action-harness.ps1');
  const actionHarness = String.raw`
param([string]$UiaPath)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$src = [IO.File]::ReadAllText($UiaPath, [Text.Encoding]::UTF8)
$t = $null; $e = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput($src, [ref]$t, [ref]$e)
if ($e.Count -gt 0) { throw 'Parse error' }
foreach ($fn in @('Get-Prop','Invoke-Safe','Get-ExtendedFrameBounds','Invoke-Action')) {
  $node = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $fn }, $true)
  . ([scriptblock]::Create($node.Extent.Text))
}

Add-Type -TypeDefinition @'
using System;
public static class WindowsComputerUseNative {
  public struct RECT { public int left, top, right, bottom; }
  public const uint SWP_NOSIZE = 0x0001;
  public const uint SWP_NOZORDER = 0x0004;
  public const uint SWP_NOACTIVATE = 0x0010;
  public static int LastShowCmd = -1;
  public static int LastX = -1, LastY = -1, LastW = -1, LastH = -1;
  public static int KeyChordCalls = 0;
  public static bool IsIconic(IntPtr h) { return false; }
  public static bool IsZoomed(IntPtr h) { return false; }
  public static bool ShowWindow(IntPtr h, int cmd) { LastShowCmd = cmd; return true; }
  public static int[] GetMonitorWorkAreaForWindow(IntPtr h) { return new int[] { 0, 0, 1920, 1040 }; }
  public static bool GetWindowRect(IntPtr h, out RECT r) { r = new RECT { left=93, top=100, right=907, bottom=707 }; return true; }
  public static int DwmGetWindowAttribute(IntPtr h, int a, out RECT r, int s) { r = new RECT { left=100, top=100, right=900, bottom=700 }; return 0; }
  public static bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int h2, uint f) { LastX=x; LastY=y; LastW=w; LastH=h2; return true; }
  public static IntPtr GetForegroundWindow() { return new IntPtr(500); }
  public static IntPtr FocusedWindow(IntPtr h) { return new IntPtr(501); }
  public static bool SendKeyChord(string[] keys) { KeyChordCalls++; return true; }
  public static bool SendUnicodeText(string t, IntPtr f, IntPtr fc) { return true; }
}
'@

function Enter-DesktopInput { param([switch]$Skip) return $null }
function Exit-DesktopInput { param($Lease) }
function Test-Failsafe { param([switch]$Corner) return $true }
function Has-WindowTarget { param($o) return $true }
function Get-ObservationWindow { param($o, $s) return @{ nativeWindowHandle = 500; processId = 5000; boundingBox = @{ x=100; y=100; width=800; height=600 } } }
function Get-NativeWindowList { param($IncludeInvisible, $MaxWindows) return @(@{ nativeWindowHandle = 500; processId = 5000; boundingBox = @{ x=0; y=0; width=960; height=1040 } }) }
function Update-WindowCache { param($w) }
function Assert-NativeInputTarget { param($h) }
function Assert-WindowIdentity { param($i, $t) }
function Resolve-InputWindow { param($i) $script:InputWindowVia = 'target'; return [int64]500 }
function Start-Input { param($InputObject, $Hwnd) return @{ hwnd = $Hwnd; moved = $null; drain = $false } }
function Complete-Input { param($State, $Result) }
function Assert-InFront { param($State) }
function Get-KeyDestination { param($h, $v) return @{ hwnd = $h; via = $v } }
function Test-IsImProcess { param([long]$Hwnd = 0) return $true }
$script:PastedText = $null
function Type-Text { param([string]$Text, [bool]$RestoreClipboard = $true) $script:PastedText = $Text }
$script:WindowCache = @{}

# 3.1 move_window state:'maximized' / 'minimized' / 'normal'
$mMax = Invoke-Action 'move_window' ([pscustomobject]@{ nativeWindowHandle = 500; state = 'maximized' })
if (-not $mMax.moved -or $mMax.state -ne 'maximized' -or [WindowsComputerUseNative]::LastShowCmd -ne 3) {
  throw "move_window state:maximized failed: $($mMax | ConvertTo-Json -Compress)"
}
$mMin = Invoke-Action 'move_window' ([pscustomobject]@{ nativeWindowHandle = 500; state = 'minimized' })
if (-not $mMin.moved -or $mMin.state -ne 'minimized' -or [WindowsComputerUseNative]::LastShowCmd -ne 6) {
  throw "move_window state:minimized failed: $($mMin | ConvertTo-Json -Compress)"
}
$mNorm = Invoke-Action 'move_window' ([pscustomobject]@{ nativeWindowHandle = 500; state = 'normal' })
if (-not $mNorm.moved -or $mNorm.state -ne 'normal' -or [WindowsComputerUseNative]::LastShowCmd -ne 9) {
  throw "move_window state:normal failed: $($mNorm | ConvertTo-Json -Compress)"
}

# 3.2 move_window snap:'left' and snap:'right' with DWM inset compensation (7px left/right/bottom)
$mLeft = Invoke-Action 'move_window' ([pscustomobject]@{ nativeWindowHandle = 500; snap = 'left' })
if (-not $mLeft.moved -or $mLeft.snap -ne 'left' -or $mLeft.x -ne 0 -or $mLeft.y -ne 0 -or $mLeft.width -ne 960 -or $mLeft.height -ne 1040) {
  throw "move_window snap:left mismatch: $($mLeft | ConvertTo-Json -Compress)"
}
if ([WindowsComputerUseNative]::LastX -ne -7 -or [WindowsComputerUseNative]::LastW -ne 974) {
  throw "DWM shadow compensation failed on snap:left (LastX=$([WindowsComputerUseNative]::LastX), LastW=$([WindowsComputerUseNative]::LastW))"
}
$mRight = Invoke-Action 'move_window' ([pscustomobject]@{ nativeWindowHandle = 500; snap = 'right' })
if (-not $mRight.moved -or $mRight.snap -ne 'right' -or $mRight.x -ne 960 -or $mRight.width -ne 960) {
  throw "move_window snap:right mismatch: $($mRight | ConvertTo-Json -Compress)"
}

# Invalid state/snap rejected
$badState = $false
try { [void](Invoke-Action 'move_window' ([pscustomobject]@{ nativeWindowHandle = 500; state = 'fullscreen' })) } catch { if ($_.Exception.Message -match 'INVALID_ARGUMENTS') { $badState = $true } else { throw } }
if (-not $badState) { throw 'Invalid move_window state must throw INVALID_ARGUMENTS' }

# 3.3 IM multiline type_text(method:'sendinput') auto-upgrades to clipboard-paste with 0 Shift+Enter calls
$imMultiline = "Line1" + [char]10 + "Line2"
$imRes = Invoke-Action 'type_text' ([pscustomobject]@{ nativeWindowHandle = 500; method = 'sendinput'; text = $imMultiline })
if ($imRes.method -ne 'clipboard-paste' -or $imRes.imNewlineGuarded -ne $true -or $imRes.imMethodUpgraded -ne 'clipboard-paste') {
  throw "IM multiline sendinput must upgrade to clipboard-paste: $($imRes | ConvertTo-Json -Compress)"
}
if ([WindowsComputerUseNative]::KeyChordCalls -ne 0) {
  throw "IM multiline typing must NEVER invoke SendKeyChord (got $([WindowsComputerUseNative]::KeyChordCalls))"
}
if ($script:PastedText -ne $imMultiline) {
  throw "IM multiline clipboard paste text mismatch: $($script:PastedText)"
}

@{
  ok = $true
  moveWindowStatesAndSnap = $true
  dwmInsetCompensated = $true
  imMultilineClipboardUpgraded = $true
} | ConvertTo-Json -Compress
`;

  writeFileSync(actionHarnessPath, '\ufeff' + actionHarness, 'utf8');
  const actionRes = spawnSync(
    powershell,
    ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', actionHarnessPath, '-UiaPath', uiaPath],
    { encoding: 'utf8', windowsHide: true, timeout: 45000 },
  );
  assert.equal(
    actionRes.status,
    0,
    `PowerShell action harness failed (exit=${actionRes.status}):\nSTDOUT:\n${actionRes.stdout}\nSTDERR:\n${actionRes.stderr}`,
  );
  const actionSummary = JSON.parse(actionRes.stdout.trim().split(/\r?\n/).pop());
  assert.equal(actionSummary.ok, true);
  results.actionContracts = actionSummary;

  // ============================================================================
  // 4. Real persistent windows-uia.ps1 startup + clean JSON-RPC health roundtrip
  //    (verifies zero stdout pipeline pollution & clean native-loader compile)
  // ============================================================================
  const healthRun = spawnSync(
    powershell,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-STA',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      uiaPath,
      '-Persistent',
    ],
    {
      input: JSON.stringify({ id: 1, action: 'health', args: {} }) + '\n',
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
    },
  );
  assert.equal(
    healthRun.status,
    0,
    `Persistent health roundtrip failed (exit=${healthRun.status}):\nSTDOUT:\n${healthRun.stdout}\nSTDERR:\n${healthRun.stderr}`,
  );
  const healthLines = healthRun.stdout.trim().split(/\r?\n/).filter(Boolean);
  assert.equal(healthLines.length, 2, `Expected exactly 2 clean JSON lines (ready + health), got ${healthLines.length}: ${healthRun.stdout}`);
  const readyMsg = JSON.parse(healthLines[0]);
  const healthMsg = JSON.parse(healthLines[1]);
  assert.equal(readyMsg.type, 'ready');
  assert.equal(healthMsg.id, 1);
  assert.equal(healthMsg.ok, true);
  // Windows can lock the process to system DPI before our native helper runs.
  // The PMv2 detection contract is tested separately above with a fixed context.
  assert.equal(healthMsg.coordinateSpace, 'physical-pixels');
  assert.ok(['per-monitor-v2', 'system'].includes(healthMsg.dpiAwareness), JSON.stringify(healthMsg));
  if (healthMsg.dpiAwareness === 'system' && healthMsg.monitors.length > 1) {
    for (const m of healthMsg.monitors.filter(m => !m.primary)) {
      assert.equal(m.dpiScale, undefined);
      assert.equal(m.logical, undefined);
    }
  }
  results.persistentHealthCleanJsonRpc = {
    dpiAwareness: healthMsg.dpiAwareness,
    inputDesktopAvailable: healthMsg.inputDesktopAvailable,
    monitorCount: Array.isArray(healthMsg.monitors) ? healthMsg.monitors.length : 0,
  };
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log(JSON.stringify({ passed: true, ...results }));
