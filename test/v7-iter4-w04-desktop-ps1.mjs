// Iteration 4 Wave-4 (I4-W04) Desktop PowerShell Core (`scripts/windows-uia.ps1`) Verification Suite.
// Fully headless / deterministic (ZERO live desktop GUI windows, ZERO live physical input, ZERO host clipboard mutation).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { psDotSourceCoreReferences } from './netfx-helpers.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const uiaPath = path.join(repoRoot, 'scripts', 'windows-uia.ps1');
const powershell = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';

const summary = {};

// ============================================================================
// 1. UTF-8 with BOM & Static Architectural Redlines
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
  assert.doesNotMatch(src, /\bGetQueueStatus\b/, 'windows-uia.ps1 must contain zero GetQueueStatus references');
  assert.doesNotMatch(src, /MSPaintApp/, 'windows-uia.ps1 must contain zero MSPaintApp hardcodes');

  // Mixed-DPI SendClick uses SetCursorPosChecked + ButtonClickPacket (NO MOUSEEVENTF_ABSOLUTE|VIRTUALDESK in SendClick)
  const scStart = src.indexOf('public static uint SendClick(');
  const scEnd = src.indexOf('public static uint TapKey(', scStart);
  assert.ok(scStart > 0 && scEnd > scStart, 'SendClick method must exist');
  const sendClickBody = src.slice(scStart, scEnd);
  assert.match(sendClickBody, /SetCursorPosChecked\(x,\s*y\)/);
  assert.match(sendClickBody, /ButtonClickPacket\(down,\s*up\)/);
  assert.doesNotMatch(sendClickBody, /\bClickPacket\(|0x8000|0x4000|MOUSEEVENTF_ABSOLUTE|MOUSEEVENTF_VIRTUALDESK/);

  // Inline C# markers for I4-W04 + Coordinator R3 P2-2 / P2-5a / P2-5b + Wave4D-3 R3 P1-1 / P2-6
  assert.match(src, /public static bool SetCursorPosChecked\(/);
  assert.match(src, /public static bool PostMessageInWindowDpiContext\(/);
  assert.match(src, /public static INPUT\[\] BuildUnicodeTextPacket\(/);
  assert.match(src, /public static int GetUnicodeChunkLength\(/);
  assert.match(src, /private static extern uint MapVirtualKeyExW\(/);
  assert.match(src, /public static uint FindUwpCoreWindowThreadId\(/);
  assert.match(src, /public static extern IntPtr ImmGetDefaultIMEWnd\(/);
  assert.match(src, /public static int TrySuspendImeForWindow\(/);
  assert.match(src, /public static bool TryRestoreImeForWindow\(/);
  assert.match(src, /public static byte\[\] BuildCfHtmlPayload\(/);
  assert.match(src, /public static byte\[\] BuildCfHdropPayload\(/);
  assert.match(src, /\[WcuClipboardLease\]::CreateFileDropLease\(/);
  assert.match(src, /\[WcuClipboardLease\]::CreateHtmlLease\(/);
  assert.doesNotMatch(src, /\('WcuClipboard'\s*-as\s*\[type\]\)/, 'Nonexistent WcuClipboard type must be replaced by real WcuClipboardLease');

  // TrySuspendImeForWindow resolves UWP CoreWindow thread via FindUwpCoreWindowThreadId
  const imeStart = src.indexOf('public static int TrySuspendImeForWindow(');
  const imeEnd = src.indexOf('public static bool TryRestoreImeForWindow(', imeStart);
  assert.ok(imeStart > 0 && imeEnd > imeStart, 'TrySuspendImeForWindow method must exist');
  assert.match(src.slice(imeStart, imeEnd), /FindUwpCoreWindowThreadId\(targetHwnd\)/);

  // R3 P2-5a: single-pass wordHeights in WcuOcrCs (no redundant ExtractWordHeights / ScoreResult / QualityScore passes)
  assert.match(src, /private static void EvaluateOcrResult\(/);
  assert.doesNotMatch(src, /private static List<double> ExtractWordHeights\(/, 'Redundant ExtractWordHeights pass must be removed');
  assert.doesNotMatch(src, /private static int ScoreResult\(/, 'Redundant ScoreResult pass must be removed');
  assert.doesNotMatch(src, /private static int QualityScore\(/, 'Redundant QualityScore pass must be removed');

  // Ready capabilities advertise I4-W04 additions
  assert.match(src, /drag_files\s*=\s*\$true/);
  assert.match(src, /rich_clipboard_formats\s*=\s*\$true/);
  assert.match(src, /move_window_7_snaps\s*=\s*\$true/);

  summary.bomAndStaticRedlines = true;
}

// ============================================================================
// 2. Headless PS 5.1 AST + Real csc.exe /warnaserror + Compiled C# Contracts
// ============================================================================
const scratch = mkdtempSync(path.join(os.tmpdir(), 'wcu-iter4-w04-'));
try {
  const nativeHarnessPath = path.join(scratch, 'w04-native-harness.ps1');
  const psNativeHarness = String.raw`
param(
  [string]$UiaPath,
  [string]$ScratchDir
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

function Assert-True { param([bool]$Cond, [string]$Msg) if (-not $Cond) { throw "ASSERT_TRUE FAILED: $Msg" } }
function Assert-Eq { param($Actual, $Expected, [string]$Msg) if ($Actual -ne $Expected) { throw "ASSERT_EQ FAILED ($Msg): expected='$Expected' actual='$Actual'" } }

# 2.1 PS 5.1 Parser zero-error check
$tokens = $null; $parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($UiaPath, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count -gt 0) {
  $msgs = ($parseErrors | ForEach-Object { "L$($_.Extent.StartLineNumber): $($_.Message)" }) -join '; '
  throw "windows-uia.ps1 PS 5.1 AST errors: $msgs"
}

# 2.2 Compile BOTH $script:WcuCs and $script:WcuOcrCs with /warnaserror into temp dir
__WCU_CORE_REFS__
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

# 2.3 Load compiled WcuCs assembly and verify pure C# helper logic (ZERO live desktop calls)
[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes($nativeDll))

# 2.3a Mixed-DPI 2-pass SetCursorPosCheckedCore & ButtonClickPacket
Add-Type -ReferencedAssemblies (Get-HelperReferences -Extra @($nativeDll)) -TypeDefinition @'
using System;
public static class W04CursorProbe {
  public static int SetCalls;
  public static int GetCalls;
  public static bool FailFirst;
  public static bool DriftFirst;
  public static int LastX, LastY;
  public static void Reset() { SetCalls = 0; GetCalls = 0; FailFirst = false; DriftFirst = false; LastX = 0; LastY = 0; }
  public static bool FakeSet(int x, int y) {
    SetCalls++;
    LastX = x; LastY = y;
    if (FailFirst && SetCalls == 1) return false;
    return true;
  }
  public static bool FakeGet(out WindowsComputerUseNative.POINT pt) {
    GetCalls++;
    pt = new WindowsComputerUseNative.POINT();
    if (DriftFirst && SetCalls == 1) {
      pt.x = LastX / 2;
      pt.y = LastY;
    } else {
      pt.x = LastX;
      pt.y = LastY;
    }
    return true;
  }
}
'@

[W04CursorProbe]::Reset()
$okExact = [WindowsComputerUseNative]::SetCursorPosCheckedCore(2400, 600, [Func[int,int,bool]]{ param($x,$y) [W04CursorProbe]::FakeSet($x,$y) }, [WindowsComputerUseNative+TryGetPointDelegate]([Delegate]::CreateDelegate([WindowsComputerUseNative+TryGetPointDelegate], [W04CursorProbe], 'FakeGet')))
Assert-True $okExact 'SetCursorPosCheckedCore succeeds on exact pass-1 hit'
Assert-Eq ([W04CursorProbe]::SetCalls) 1 'Exact pass-1 hit calls SetCursorPos only once'

[W04CursorProbe]::Reset()
[W04CursorProbe]::DriftFirst = $true
$okDrift = [WindowsComputerUseNative]::SetCursorPosCheckedCore(2400, 600, [Func[int,int,bool]]{ param($x,$y) [W04CursorProbe]::FakeSet($x,$y) }, [WindowsComputerUseNative+TryGetPointDelegate]([Delegate]::CreateDelegate([WindowsComputerUseNative+TryGetPointDelegate], [W04CursorProbe], 'FakeGet')))
Assert-True $okDrift 'SetCursorPosCheckedCore converges after mixed-DPI pass-1 drift'
Assert-Eq ([W04CursorProbe]::SetCalls) 2 'Mixed-DPI drift triggers exactly 1 corrective pass (2 total SetCursorPos calls)'

[W04CursorProbe]::Reset()
[W04CursorProbe]::FailFirst = $true
$okFail = [WindowsComputerUseNative]::SetCursorPosCheckedCore(2400, 600, [Func[int,int,bool]]{ param($x,$y) [W04CursorProbe]::FakeSet($x,$y) }, [WindowsComputerUseNative+TryGetPointDelegate]([Delegate]::CreateDelegate([WindowsComputerUseNative+TryGetPointDelegate], [W04CursorProbe], 'FakeGet')))
Assert-True (-not $okFail) 'SetCursorPosCheckedCore fails closed when SetCursorPos returns false'
Assert-Eq ([W04CursorProbe]::SetCalls) 1 'Failed SetCursorPos does not retry'

$btnPkt = [WindowsComputerUseNative]::ButtonClickPacket([uint32]2, [uint32]4)
Assert-Eq $btnPkt.Length 2 'ButtonClickPacket emits exactly 2 button-only events'
Assert-Eq ([uint32]$btnPkt[0].U.mi.dwFlags) ([uint32]2) 'ButtonClickPacket[0] is pure LEFTDOWN (no ABSOLUTE/VIRTUALDESK)'
Assert-Eq ([uint32]$btnPkt[1].U.mi.dwFlags) ([uint32]4) 'ButtonClickPacket[1] is pure LEFTUP (no ABSOLUTE/VIRTUALDESK)'
Assert-Eq ([uint64]$btnPkt[0].U.mi.dwExtraInfo.ToInt64()) ([uint64][WindowsComputerUseNative]::InputMarker) 'ButtonClickPacket carries InputMarker'

# 2.3b Atomic UTF-16 surrogate pairs in BuildUnicodeTextPacket & chunking
$emoji = [Char]::ConvertFromUtf32(0x1F600)   # 😀 = D83D DE00
$cjkExtB = [Char]::ConvertFromUtf32(0x20BB7) # 𠮷 = D842 DFB7
$mixed = "A" + $emoji + $cjkExtB + "Z"
$uPkt = [WindowsComputerUseNative]::BuildUnicodeTextPacket($mixed)
Assert-Eq $uPkt.Length 12 'Mixed string A + emoji + CJK-Ext-B + Z produces 12 INPUT events'
# Index 0..1: 'A' DOWN/UP
Assert-Eq ([int]$uPkt[0].U.ki.wScan) ([int][char]'A') 'BMP char A scan'
Assert-Eq ([uint32]$uPkt[0].U.ki.dwFlags) ([uint32]4) 'A DOWN = KEYEVENTF_UNICODE'
Assert-Eq ([uint32]$uPkt[1].U.ki.dwFlags) ([uint32]6) 'A UP = KEYEVENTF_UNICODE|KEYUP'
# Index 2..5: emoji atomic [hi DOWN, lo DOWN, hi UP, lo UP]
Assert-Eq ([int]$uPkt[2].U.ki.wScan) 0xD83D 'Emoji [0] high surrogate DOWN'
Assert-Eq ([uint32]$uPkt[2].U.ki.dwFlags) ([uint32]4) 'Emoji [0] DOWN flag'
Assert-Eq ([int]$uPkt[3].U.ki.wScan) 0xDE00 'Emoji [1] low surrogate DOWN'
Assert-Eq ([uint32]$uPkt[3].U.ki.dwFlags) ([uint32]4) 'Emoji [1] DOWN flag'
Assert-Eq ([int]$uPkt[4].U.ki.wScan) 0xD83D 'Emoji [2] high surrogate UP'
Assert-Eq ([uint32]$uPkt[4].U.ki.dwFlags) ([uint32]6) 'Emoji [2] UP flag'
Assert-Eq ([int]$uPkt[5].U.ki.wScan) 0xDE00 'Emoji [3] low surrogate UP'
Assert-Eq ([uint32]$uPkt[5].U.ki.dwFlags) ([uint32]6) 'Emoji [3] UP flag'
# Index 6..9: CJK Ext B atomic [hi DOWN, lo DOWN, hi UP, lo UP]
Assert-Eq ([int]$uPkt[6].U.ki.wScan) 0xD842 'CJK Ext B [0] high surrogate DOWN'
Assert-Eq ([uint32]$uPkt[6].U.ki.dwFlags) ([uint32]4) 'CJK Ext B [0] DOWN flag'
Assert-Eq ([int]$uPkt[7].U.ki.wScan) 0xDFB7 'CJK Ext B [1] low surrogate DOWN'
Assert-Eq ([uint32]$uPkt[7].U.ki.dwFlags) ([uint32]4) 'CJK Ext B [1] DOWN flag'
Assert-Eq ([int]$uPkt[8].U.ki.wScan) 0xD842 'CJK Ext B [2] high surrogate UP'
Assert-Eq ([uint32]$uPkt[8].U.ki.dwFlags) ([uint32]6) 'CJK Ext B [2] UP flag'
Assert-Eq ([int]$uPkt[9].U.ki.wScan) 0xDFB7 'CJK Ext B [3] low surrogate UP'
Assert-Eq ([uint32]$uPkt[9].U.ki.dwFlags) ([uint32]6) 'CJK Ext B [3] UP flag'

# Chunk boundary test: 31 BMP chars (62 events) + 1 emoji (4 events) = 66 events
$boundaryStr = ('a' * 31) + $emoji
$bPkt = [WindowsComputerUseNative]::BuildUnicodeTextPacket($boundaryStr)
Assert-Eq $bPkt.Length 66 '31 BMP + 1 emoji = 66 events'
$chunk1 = [WindowsComputerUseNative]::GetUnicodeChunkLength($bPkt, 0, 64)
Assert-Eq $chunk1 62 'Chunk 1 must stop at 62 so surrogate pair [62..65] is never split'
$chunk2 = [WindowsComputerUseNative]::GetUnicodeChunkLength($bPkt, 62, 64)
Assert-Eq $chunk2 4 'Chunk 2 sends complete 4-event atomic surrogate pair'

# 2.3c CF_HTML & CF_HDROP payload builders
$htmlFrag = '<b>Hello 世界</b>'
$cfHtmlBytes = [WindowsComputerUseNative]::BuildCfHtmlPayload($htmlFrag)
$cfHtmlStr = [Text.Encoding]::UTF8.GetString($cfHtmlBytes, 0, $cfHtmlBytes.Length - 1)
$crlf = ([string][char]13 + [char]10)
Assert-True ($cfHtmlStr.StartsWith("Version:0.9" + $crlf + "StartHTML:")) 'CF_HTML starts with Version:0.9 header'
if ($cfHtmlStr -notmatch 'StartFragment:(\d+)\r\nEndFragment:(\d+)') { throw 'Missing CF_HTML fragment offsets' }
$sf = [int]$Matches[1]; $ef = [int]$Matches[2]
$extractedFrag = [Text.Encoding]::UTF8.GetString($cfHtmlBytes, $sf, $ef - $sf)
Assert-Eq $extractedFrag $htmlFrag 'CF_HTML StartFragment..EndFragment UTF-8 byte slice matches exact fragment'

# Already-wrapped CF_HTML input must NOT double-wrap Version:0.9 or StartFragment markers
$reWrappedBytes = [WindowsComputerUseNative]::BuildCfHtmlPayload($cfHtmlStr)
$reWrappedStr = [Text.Encoding]::UTF8.GetString($reWrappedBytes, 0, $reWrappedBytes.Length - 1)
Assert-Eq ([regex]::Matches($reWrappedStr, 'Version:0\.9').Count) 1 'BuildCfHtmlPayload must not double-wrap Version:0.9 header'
Assert-Eq ([regex]::Matches($reWrappedStr, '<!--StartFragment-->').Count) 1 'BuildCfHtmlPayload must not double-wrap StartFragment marker'
if ($reWrappedStr -notmatch 'StartFragment:(\d+)\r\nEndFragment:(\d+)') { throw 'Missing re-wrapped CF_HTML fragment offsets' }
$sf2 = [int]$Matches[1]; $ef2 = [int]$Matches[2]
Assert-Eq ([Text.Encoding]::UTF8.GetString($reWrappedBytes, $sf2, $ef2 - $sf2)) $htmlFrag 'Re-wrapped CF_HTML fragment slice remains exact'

# RestoreClipboardSnapshotNative(null) must fail closed without touching clipboard
Assert-True (-not [WindowsComputerUseNative]::RestoreClipboardSnapshotNative($null)) 'RestoreClipboardSnapshotNative(null) returns false without wiping clipboard'

# PostMessageInWindowDpiContext fails closed on IntPtr.Zero
Assert-True (-not [WindowsComputerUseNative]::PostMessageInWindowDpiContext([IntPtr]::Zero, [uint32]0x0201, [IntPtr]::Zero, [IntPtr]::Zero)) 'PostMessageInWindowDpiContext returns false for IntPtr.Zero'

$hdropBytes = [WindowsComputerUseNative]::BuildCfHdropPayload([string[]]@('C:\Temp\a.txt', 'C:\Temp\报告.pdf'))
Assert-Eq ([int]$hdropBytes[0]) 20 'DROPFILES.pFiles == 20'
Assert-Eq ([int]$hdropBytes[16]) 1 'DROPFILES.fWide == 1 (Unicode)'
$hdropPaths = [Text.Encoding]::Unicode.GetString($hdropBytes, 20, $hdropBytes.Length - 20)
$nul = [string][char]0
Assert-True ($hdropPaths -eq ("C:\Temp\a.txt" + $nul + "C:\Temp\报告.pdf" + $nul + $nul)) 'DROPFILES carries double-null UTF-16LE paths'

# 2.3d R3 P2-2: GetTargetKeyboardLayout + MapVirtualKeyExW via KeyChordPacket
$hkl = [WindowsComputerUseNative]::GetTargetKeyboardLayout([IntPtr]::Zero)
Assert-True ($hkl -ne [IntPtr]::Zero) 'GetTargetKeyboardLayout returns active HKL'
$kp = [WindowsComputerUseNative]::KeyChordPacket([string[]]@('ctrl', 'h'), 0, $hkl)
Assert-Eq $kp.Length 4 'Ctrl+H packet has 4 events'
Assert-True ($kp[1].U.ki.wScan -ne 0) 'Ctrl+H main key receives non-zero scan code via MapVirtualKeyExW'

# 2.3e R3 P2-5b: WcuInputHold.Snapshot() preserves user window during Returning state
$bf = [Reflection.BindingFlags]'NonPublic,Static'
$userField = [WcuInputHold].GetField('user', $bf)
$pendingUserField = [WcuInputHold].GetField('pendingUser', $bf)
$beforeField = [WcuInputHold].GetField('before', $bf)
$pendingBeforeField = [WcuInputHold].GetField('pendingBefore', $bf)
[WcuInputHold]::Decisions.State = [WcuInputHold]::Returning
$userField.SetValue($null, [IntPtr]4444)
$pendingUserField.SetValue($null, [IntPtr]::Zero)
$mockSet = New-Object 'System.Collections.Generic.HashSet[long]'
[void]$mockSet.Add([int64]4444)
$beforeField.SetValue($null, $mockSet)
$pendingBeforeField.SetValue($null, $null)
[WcuInputHold]::Snapshot()
$capturedPending = [IntPtr]$pendingUserField.GetValue($null)
Assert-Eq $capturedPending.ToInt64() 4444 'WcuInputHold.Snapshot() in Returning state must preserve user window (4444) into pendingUser'
Assert-True ($null -ne $pendingBeforeField.GetValue($null)) 'WcuInputHold.Snapshot() in Returning state preserves pendingBefore set'
# Reset static state cleanly
[WcuInputHold]::Decisions.State = [WcuInputHold]::Idle
$userField.SetValue($null, [IntPtr]::Zero)
$pendingUserField.SetValue($null, [IntPtr]::Zero)

@{
  astZeroErrors = $true
  cscWcuCsZeroWarnings = $true
  cscWcuOcrCsZeroWarnings = $true
  setCursorPosChecked2Pass = $true
  buttonClickPacketNoAbsolute = $true
  surrogatePairAtomicAndChunkSafe = $true
  cfHtmlAndCfHdropPayloads = $true
  uwpKeyboardLayoutAndMapVirtualKeyEx = $true
  wcuInputHoldSnapshotReturningFix = $true
} | ConvertTo-Json -Compress
`;
  writeFileSync(nativeHarnessPath, '\ufeff' + psNativeHarness.replace('__WCU_CORE_REFS__', psDotSourceCoreReferences()), 'utf8');
  const nativeRun = spawnSync(
    powershell,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', nativeHarnessPath, '-UiaPath', uiaPath, '-ScratchDir', scratch],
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
    throw new Error(`Native C# harness failed (exit ${nativeRun.status}):\nSTDOUT:\n${nativeRun.stdout}\nSTDERR:\n${nativeRun.stderr}`);
  }
  const nativeLines = nativeRun.stdout.trim().split(/\r?\n/);
  summary.nativeCompiled = JSON.parse(nativeLines[nativeLines.length - 1]);

  // ==========================================================================
  // 3. Headless Behavioral PowerShell Harness (Mocked Win32/UIA/Clipboard)
  // ==========================================================================
  const psHarnessPath = path.join(scratch, 'w04-ps-behavioral-harness.ps1');
  const dropFile1 = path.join(scratch, 'report.pdf');
  const dropFile2 = path.join(scratch, 'notes.txt');
  writeFileSync(dropFile1, 'pdf-fixture', 'utf8');
  writeFileSync(dropFile2, 'notes-fixture', 'utf8');

  const psBehavioralHarness = String.raw`
param(
  [string]$UiaPath,
  [string]$DropFile1,
  [string]$DropFile2
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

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

# Build deterministic fake Win32 + UIA + WcuClipboard + WcuInputHold types (ZERO live desktop calls)
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Text;

namespace W04Fix {
  public struct Rect {
    public double X, Y, Width, Height;
    public bool IsEmpty { get { return Width <= 0 || Height <= 0; } }
  }
  public struct Point {
    public double X, Y;
    public Point(double x, double y) { X = x; Y = y; }
  }
}

namespace W04Fix.Automation.Text {
  public enum TextPatternRangeEndpoint { Start = 0, End = 1 }
  public enum TextUnit { Character = 0 }
}

namespace W04Fix.Automation {
  public class AutomationPattern { public string Name; public AutomationPattern(string n) { Name = n; } }
  public class ControlType {
    public string ProgrammaticName;
    public ControlType(string n) { ProgrammaticName = n; }
    public static ControlType Button = new ControlType("ControlType.Button");
    public static ControlType Edit = new ControlType("ControlType.Edit");
    public static ControlType Document = new ControlType("ControlType.Document");
    public static ControlType Table = new ControlType("ControlType.Table");
    public static ControlType DataGrid = new ControlType("ControlType.DataGrid");
    public static ControlType List = new ControlType("ControlType.List");
    public static ControlType Header = new ControlType("ControlType.Header");
    public static ControlType HeaderItem = new ControlType("ControlType.HeaderItem");
    public static ControlType DataItem = new ControlType("ControlType.DataItem");
    public static ControlType ListItem = new ControlType("ControlType.ListItem");
    public static ControlType Text = new ControlType("ControlType.Text");
    public static ControlType Pane = new ControlType("ControlType.Pane");
  }
  public class ValuePattern {
    public static AutomationPattern Pattern = new AutomationPattern("Value");
    public class Info { public string Value = ""; public bool IsReadOnly = false; }
    public Info Current = new Info();
  }
  public class TextPatternRange {
    public string FullText = "";
    private int start = 0;
    private int end = 0;
    public TextPatternRange(string txt) { FullText = txt ?? ""; start = 0; end = FullText.Length; }
    public TextPatternRange Clone() {
      var r = new TextPatternRange(FullText);
      r.start = start; r.end = end;
      return r;
    }
    public void MoveEndpointByRange(W04Fix.Automation.Text.TextPatternRangeEndpoint ep, TextPatternRange target, W04Fix.Automation.Text.TextPatternRangeEndpoint targetEp) {
      int pos = targetEp == W04Fix.Automation.Text.TextPatternRangeEndpoint.Start ? target.start : target.end;
      if (ep == W04Fix.Automation.Text.TextPatternRangeEndpoint.Start) start = pos; else end = pos;
    }
    public int MoveEndpointByUnit(W04Fix.Automation.Text.TextPatternRangeEndpoint ep, W04Fix.Automation.Text.TextUnit unit, int count) {
      if (ep == W04Fix.Automation.Text.TextPatternRangeEndpoint.Start) {
        start = Math.Max(0, Math.Min(FullText.Length, start + count));
      } else {
        end = Math.Max(0, Math.Min(FullText.Length, end + count));
      }
      return count;
    }
    public string GetText(int maxLen) {
      int len = Math.Max(0, end - start);
      if (maxLen >= 0 && len > maxLen) len = maxLen;
      return FullText.Substring(start, len);
    }
  }
  public class TextPattern {
    public static AutomationPattern Pattern = new AutomationPattern("Text");
    public TextPatternRange DocumentRange;
  }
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
    public class Info { public int RowCount; public int ColumnCount; }
    public Info Current = new Info();
    public AutomationElement[,] Grid;
    public AutomationElement GetItem(int r, int c) {
      if (Grid == null || r < 0 || c < 0 || r >= Grid.GetLength(0) || c >= Grid.GetLength(1)) return null;
      return Grid[r, c];
    }
  }
  public class AutomationElement {
    public static AutomationElement FocusedElement = null;
    public static Dictionary<string, AutomationElement> PointMap = new Dictionary<string, AutomationElement>();
    public class Info {
      public string Name = "";
      public string AutomationId = "";
      public string ClassName = "";
      public ControlType ControlType = ControlType.Pane;
      public W04Fix.Rect BoundingRectangle = new W04Fix.Rect();
      public bool IsEnabled = true;
      public bool IsOffscreen = false;
      public bool IsPassword = false;
      public int NativeWindowHandle = 0;
      public int ProcessId = 100;
    }
    public Info Current = new Info();
    public int[] RuntimeId = new int[] { 42, 1 };
    public AutomationElement Parent = null;
    public List<AutomationElement> Children = new List<AutomationElement>();
    public Dictionary<string, object> Patterns = new Dictionary<string, object>();
    public int[] GetRuntimeId() { return RuntimeId; }
    public bool TryGetCurrentPattern(AutomationPattern pat, out object obj) {
      if (pat != null && Patterns.TryGetValue(pat.Name, out obj)) return true;
      obj = null;
      return false;
    }
    public void SetFocus() {}
    public static AutomationElement FromPoint(W04Fix.Point pt) {
      string key = ((int)pt.X).ToString() + "," + ((int)pt.Y).ToString();
      AutomationElement hit;
      return PointMap.TryGetValue(key, out hit) ? hit : null;
    }
  }
  public class TreeWalker {
    public static TreeWalker ControlViewWalker = new TreeWalker();
    public AutomationElement GetParent(AutomationElement el) { return el != null ? el.Parent : null; }
    public AutomationElement GetFirstChild(AutomationElement el) { return (el != null && el.Children.Count > 0) ? el.Children[0] : null; }
    public AutomationElement GetNextSibling(AutomationElement el) {
      if (el == null || el.Parent == null) return null;
      int idx = el.Parent.Children.IndexOf(el);
      return (idx >= 0 && idx + 1 < el.Parent.Children.Count) ? el.Parent.Children[idx + 1] : null;
    }
  }
}

public sealed class WcuClipboardLease : IDisposable {
  public static string[] LastDropFiles = null;
  public static string LastHtml = null;
  public static string LastPlain = null;
  public static int LastTargetPid = -1;
  public static int DropCalls = 0;
  public static int HtmlCalls = 0;
  public static int CompleteCalls = 0;
  public static int DisposeCalls = 0;
  public static bool NextValidForPaste = true;
  public static bool NextRequested = true;
  public static bool NextRestored = true;
  public static bool NextNativePaste = false;

  public bool IsCompleted { get; set; }
  public bool Restored { get; set; }
  public bool RestorationFailed { get; set; }
  public bool NativePasteCompleted { get; set; }
  public bool AnonymousRendered { get; set; }
  public bool PrePasteReadConfirmed { get; set; }
  public bool HtmlRendered { get; set; }
  public bool FileDropRendered { get; set; }
  public long RequestWindow { get; set; }
  public uint RequestProcessId { get; set; }
  private bool isHtml;
  private bool restore;

  public static void Reset() {
    LastDropFiles = null; LastHtml = null; LastPlain = null; LastTargetPid = -1;
    DropCalls = 0; HtmlCalls = 0; CompleteCalls = 0; DisposeCalls = 0;
    NextValidForPaste = true; NextRequested = true; NextRestored = true; NextNativePaste = false;
  }

  public static WcuClipboardLease CreateFileDropLease(string[] paths, bool restoreClipboard, int targetProcessId) {
    DropCalls++;
    LastDropFiles = paths;
    LastTargetPid = targetProcessId;
    return new WcuClipboardLease {
      isHtml = false,
      restore = restoreClipboard,
      RequestProcessId = targetProcessId > 0 ? (uint)targetProcessId : 200u,
      FileDropRendered = NextRequested,
      Restored = restoreClipboard && NextRestored
    };
  }

  public static WcuClipboardLease CreateHtmlLease(string htmlFragment, string plainFallback, bool restoreClipboard, int targetProcessId) {
    HtmlCalls++;
    LastHtml = htmlFragment;
    LastPlain = plainFallback;
    LastTargetPid = targetProcessId;
    return new WcuClipboardLease {
      isHtml = true,
      restore = restoreClipboard,
      RequestProcessId = targetProcessId > 0 ? (uint)targetProcessId : 200u,
      HtmlRendered = NextRequested,
      Restored = restoreClipboard && NextRestored
    };
  }

  public bool IsStillValidForPaste() { return NextValidForPaste && !IsCompleted; }
  public void MarkPasteDispatching(IntPtr hwnd) {}
  public void MarkPasteSent(IntPtr hwnd) { IsCompleted = true; }
  public bool TryPasteNative(IntPtr hwnd) {
    if (!isHtml || !NextNativePaste) return false;
    NativePasteCompleted = true;
    IsCompleted = true;
    return true;
  }
  public bool Complete(int ms) {
    CompleteCalls++;
    IsCompleted = true;
    Restored = restore && NextRestored;
    return NextRequested;
  }
  public void Dispose() { DisposeCalls++; IsCompleted = true; }
}

public static class WcuInputHold {
  public const string GuardNote = "Guarding active";
  public static int State = 0;
  public static int SnapshotCalls = 0;
  public static int ArmGuardCalls = 0;
  public static bool ArmGuardResult = true;
  public static void Reset() { State = 0; SnapshotCalls = 0; ArmGuardCalls = 0; ArmGuardResult = true; }
  public static void Snapshot() { SnapshotCalls++; }
  public static bool Begin(long hwnd) { State = 1; return true; }
  public static bool WaitForRelease(int ms) { return true; }
  public static string End(long[] windows) { State = 0; return null; }
  public static int CurrentState() { return State; }
  public static bool ArmGuard(long[] windows, long[] pids) { ArmGuardCalls++; if (ArmGuardResult) State = 2; return ArmGuardResult; }
}

public static class WindowsComputerUseNative {
  public struct POINT { public int x, y; }
  public struct RECT { public int left, top, right, bottom; }
  public const uint SWP_NOSIZE = 0x0001;
  public const uint SWP_NOMOVE = 0x0002;
  public const uint SWP_NOZORDER = 0x0004;
  public const uint SWP_NOACTIVATE = 0x0010;
  public static long Front = 1000;
  public static long FocusedChild = 0;
  public static Dictionary<long, string> Classes = new Dictionary<long, string>();
  public static Dictionary<long, uint> Pids = new Dictionary<long, uint>();
  public static Dictionary<long, long> Parents = new Dictionary<long, long>();
  public static Dictionary<long, string> Titles = new Dictionary<long, string>();
  public static List<string> SentChords = new List<string>();
  public static bool FailSendKeyChord = false;
  public static int SetWindowPosCalls = 0;
  public static List<string> SetWindowPosLog = new List<string>();
  public static int ShowWindowCalls = 0;
  public static int LastShowCmd = 0;
  public static int DpiBefore = 96;
  public static int DpiAfter = 96;
  public static int ImeSuspendCalls = 0;
  public static int ImeRestoreCalls = 0;
  public static int ImeOpenStatus = 1;
  public static int SnapCaptures = 0;
  public static int SnapRestores = 0;
  public static int NativeDropCalls = 0;
  public static int NativeHtmlCalls = 0;
  public static int GiveCalls = 0;
  public static int SetCursorCheckedCalls = 0;
  public static bool MockZoomed = false;
  public static bool MockZoomedClearsOnRestore = true;
  public static bool FailNativeSnapCapture = false;
  public static int ScreenToClientForWindowCalls = 0;
  public static int PostMessageInDpiCtxCalls = 0;
  public static int RawPostMessageWCalls = 0;
  public const uint WM_LBUTTONDOWN = 0x0201;
  public const uint WM_LBUTTONUP = 0x0202;
  public const uint WM_LBUTTONDBLCLK = 0x0203;
  public const uint WM_RBUTTONDOWN = 0x0204;
  public const uint WM_RBUTTONUP = 0x0205;
  public const uint WM_MBUTTONDOWN = 0x0207;
  public const uint WM_MBUTTONUP = 0x0208;
  public const uint MK_LBUTTON = 0x0001;
  public const uint MK_RBUTTON = 0x0002;
  public const uint MK_MBUTTON = 0x0010;

  public static void Reset() {
    Front = 1000; FocusedChild = 0; Classes.Clear(); Pids.Clear(); Parents.Clear(); Titles.Clear();
    SentChords.Clear(); FailSendKeyChord = false;
    SetWindowPosCalls = 0; SetWindowPosLog.Clear(); ShowWindowCalls = 0; LastShowCmd = 0;
    DpiBefore = 96; DpiAfter = 96;
    ImeSuspendCalls = 0; ImeRestoreCalls = 0; ImeOpenStatus = 1;
    SnapCaptures = 0; SnapRestores = 0; NativeDropCalls = 0; NativeHtmlCalls = 0;
    GiveCalls = 0; SetCursorCheckedCalls = 0;
    MockZoomed = false; MockZoomedClearsOnRestore = true; FailNativeSnapCapture = false;
    ScreenToClientForWindowCalls = 0; PostMessageInDpiCtxCalls = 0; RawPostMessageWCalls = 0;
  }

  public static IntPtr GetForegroundWindow() { return new IntPtr(Front); }
  public static IntPtr FocusedWindow(IntPtr h) { return FocusedChild != 0 ? new IntPtr(FocusedChild) : h; }
  public static bool GetCursorPos(out POINT p) { p = new POINT { x = 10, y = 10 }; return true; }
  public static bool SetCursorPos(int x, int y) { return true; }
  public static bool SetCursorPosChecked(int x, int y) { SetCursorCheckedCalls++; return true; }
  public static void ShowAgentPointer(int h, int x, int y, bool c) {}
  public static void GlideCursor(int x, int y) {}
  public static bool IsWindow(IntPtr h) { return h != IntPtr.Zero; }
  public static bool IsWindowVisible(IntPtr h) { return h != IntPtr.Zero; }
  public static bool IsIconic(IntPtr h) { return false; }
  public static bool IsZoomed(IntPtr h) { return MockZoomed; }
  public static bool IsWindowEnabled(IntPtr h) { return true; }
  public static IntPtr GetParent(IntPtr h) { long p; return Parents.TryGetValue(h.ToInt64(), out p) ? new IntPtr(p) : IntPtr.Zero; }
  public static IntPtr GetWindow(IntPtr h, uint cmd) { return IntPtr.Zero; }
  public static uint GetWindowThreadProcessId(IntPtr h, out uint pid) { pid = Pids.ContainsKey(h.ToInt64()) ? Pids[h.ToInt64()] : 100u; return 1u; }
  public static int GetClassName(IntPtr h, StringBuilder sb, int cap) { string c = Classes.ContainsKey(h.ToInt64()) ? Classes[h.ToInt64()] : "TestWin"; sb.Append(c); return c.Length; }
  public static int GetWindowText(IntPtr h, StringBuilder sb, int cap) { string t = Titles.ContainsKey(h.ToInt64()) ? Titles[h.ToInt64()] : "Window"; sb.Append(t); return t.Length; }
  public static bool GiveForeground(IntPtr h) { GiveCalls++; Front = h.ToInt64(); return true; }
  public static bool RequestPaint(IntPtr h) { return false; }
  public static bool PaintPending(IntPtr h) { return false; }
  public static bool InMenuMode(IntPtr h) { return false; }
  public static long[] VisiblePopups(uint pid) { return new long[0]; }
  public static IntPtr SendMessageTimeout(IntPtr h, uint m, UIntPtr w, IntPtr l, uint f, uint to, out UIntPtr res) { res = UIntPtr.Zero; return new IntPtr(1); }
  public static bool ShowWindow(IntPtr h, int cmd) { ShowWindowCalls++; LastShowCmd = cmd; if (cmd == 9 && MockZoomedClearsOnRestore) MockZoomed = false; return true; }
  public static bool ShowWindowAsync(IntPtr h, int cmd) { ShowWindowCalls++; LastShowCmd = cmd; if (cmd == 9 && MockZoomedClearsOnRestore) MockZoomed = false; return true; }
  public static bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags) {
    SetWindowPosCalls++;
    SetWindowPosLog.Add(x + "," + y + "," + cx + "," + cy);
    return true;
  }
  public static int GetWindowMonitorDpi(IntPtr h) { return SetWindowPosCalls == 0 ? DpiBefore : DpiAfter; }
  public static int[] GetMonitorWorkAreaForWindow(IntPtr h) { return new int[] { 1920, 40, 2560, 1400 }; }
  public static bool GetWindowRect(IntPtr h, out RECT r) { r = new RECT { left = 100, top = 100, right = 900, bottom = 700 }; return true; }
  public static int[] ClampWindowPosition(int x, int y, int w, int h) { return new int[] { x, y, 0 }; }
  public static bool SendKeyChord(string[] keys) {
    if (FailSendKeyChord) return false;
    SentChords.Add(String.Join("+", keys));
    return true;
  }
  public static int TrySuspendImeForWindow(IntPtr hwnd, out IntPtr imeWnd) {
    ImeSuspendCalls++;
    imeWnd = new IntPtr(9999);
    return ImeOpenStatus;
  }
  public static bool TryRestoreImeForWindow(IntPtr imeWnd, int prevStatus) {
    ImeRestoreCalls++;
    return true;
  }
  public static object[] CaptureClipboardSnapshotNative() { SnapCaptures++; return FailNativeSnapCapture ? null : new object[0]; }
  public static bool RestoreClipboardSnapshotNative(object[] snap) { if (snap == null) return false; SnapRestores++; return true; }
  public static bool SetClipboardFileDropList(string[] paths) { NativeDropCalls++; return true; }
  public static bool SetClipboardHtml(string html, string plain) { NativeHtmlCalls++; return true; }
  public static bool ScreenToClientForWindow(IntPtr h, int sx, int sy, out int cx, out int cy) { ScreenToClientForWindowCalls++; cx = sx - 10; cy = sy - 20; return true; }
  public static bool PostMessageInWindowDpiContext(IntPtr h, uint m, IntPtr w, IntPtr l) { PostMessageInDpiCtxCalls++; return true; }
  public static bool PostMessageW(IntPtr h, uint m, IntPtr w, IntPtr l) { RawPostMessageWCalls++; return true; }
  public static IntPtr MakeLParam(int x, int y) { return new IntPtr((y << 16) | (x & 0xFFFF)); }
  public static uint SendClick(int x, int y, uint down, uint up) { return 3u; }
  public static uint SendMouseEvent(int x, int y, uint flags, int data) { return 1u; }
  public static int GetSystemMetrics(int n) { return n == 78 ? 1920 : (n == 79 ? 1080 : 0); }
}
'@

# Extract the real functions under test directly from windows-uia.ps1 AST
$srcText = [IO.File]::ReadAllText($UiaPath, [Text.Encoding]::UTF8)
$tks = $null; $errs = $null
$uiaAst = [Management.Automation.Language.Parser]::ParseInput($srcText, [ref]$tks, [ref]$errs)
if ($errs.Count -gt 0) { throw "Parse failed" }

$fnNames = @(
  'Get-Prop','Invoke-Safe','Get-ControlTypeName','Convert-Rect','Trim-SafeUtf16',
  'Format-HeadTailExcerpt','Get-BoundedTextPatternExcerpt',
  'Format-TableStructuredTsvAndHtml','Get-ElementStructuredExcerpt',
  'Get-ExplorerLightweightContext','Format-DesktopOutline','Resolve-MoveWindowSpec',
  'Resolve-ScreenshotMaxWidth','Test-ShouldGuardImeForKeySequence',
  'Convert-HtmlToPlainFallback','Invoke-RichClipboardPaste','Type-Text','Move-ToPoint','Convert-KeyChord',
  'Find-NearestInteractiveControl','Add-ActionMicroProbe',
  'Test-IsActiveXamlLightDismissPopup','Start-Input','Complete-Input','Complete-BorrowedInput',
  'Post-BackgroundClick','Compare-DragRoiSamples','Invoke-Action'
)
foreach ($fn in $fnNames) {
  $node = $uiaAst.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $fn }, $true)
  if ($null -eq $node) { throw "Missing function in windows-uia.ps1: $fn" }
  $code = $node.Extent.Text.Replace('System.Windows.Automation', 'W04Fix.Automation').Replace('System.Windows.Point', 'W04Fix.Point')
  Invoke-Expression $code
}

# Lightweight supporting stubs for Invoke-Action execution without touching desktop
function Enter-DesktopInput { return $null }
function Exit-DesktopInput { param($Lease) }
function Test-Failsafe { param([switch]$Corner) return $true }
function Test-PrivacyCurtainActive { return $false }
function Test-IsCredentialWindow { param([long]$Hwnd = 0) return $false }
function Test-IsPasswordElement { param([object]$Element = $null, [long]$Hwnd = 0) return ($null -ne $Element -and [bool]$Element.Current.IsPassword) }
function Test-Win32PasswordHwnd { param([long]$Hwnd = 0) return $false }
function Test-IsShellChromeWindow { param([long]$Hwnd = 0) return $false }
function Get-WindowProcessId { param([long]$Hwnd = 0) $p=[uint32]0; [void][WindowsComputerUseNative]::GetWindowThreadProcessId([IntPtr]$Hwnd,[ref]$p); return $p }
function Get-ProcessImageBaseName { param([int]$ProcessId = 0) return 'testapp.exe' }
function Get-WindowProbeStatus { param([long]$Hwnd = 0, [int]$TimeoutMs = 80) return 'responsive' }
function Get-RootWindow { param([long]$Hwnd = 0) return $Hwnd }
function Get-ElementWindow { param([object]$Element) if ($null -ne $Element -and $Element.Current.NativeWindowHandle -gt 0) { return [int64]$Element.Current.NativeWindowHandle }; return [int64]2000 }
function Test-SameWindowFamily { param([long]$ElementHwnd, [long]$TargetHwnd) return ($ElementHwnd -eq $TargetHwnd) }
function Test-InputWindow { param([long]$Candidate, [long]$Target, [hashtable]$State = $null) return ($Candidate -eq $Target) }
function Test-IsXamlOrWinUiWindow { param([long]$Hwnd = 0, [string]$ClassName = '') return ($ClassName -in @('ApplicationFrameWindow','WinUIDesktopWin32WindowClass','Windows.UI.Core.CoreWindow')) }
function Has-WindowTarget { param([object]$InputObject) return ($null -ne (Get-Prop $InputObject 'nativeWindowHandle' $null)) }
function Assert-NativeInputTarget { param([long]$Hwnd = 0) }
function Assert-WindowIdentity { param($InputObject, $Target) }
function Assert-PointOnTarget { param($X, $Y, $Hwnd, $State) }
function Assert-InFront { param($State) }
function Assert-InputAllowed { param($Why) }
function Assert-ElementFocus { param($El) }
function Get-KeyDestination { param($Hwnd, $Via, $FocusedElement = $null) return [ordered]@{ nativeWindowHandle = $Hwnd; via = $Via } }
function Get-ObservationWindow {
  param($InputObject, $Scope = 'window')
  if ($null -ne $script:MockObservationBoxOverride) {
    return [ordered]@{ nativeWindowHandle = [int64](Get-Prop $InputObject 'nativeWindowHandle' 2000); processId = 200; name = 'TestWin'; boundingBox = $script:MockObservationBoxOverride }
  }
  return [ordered]@{ nativeWindowHandle = [int64](Get-Prop $InputObject 'nativeWindowHandle' 2000); processId = 200; name = 'TestWin'; boundingBox = [ordered]@{ x = 100; y = 100; width = 800; height = 600; centerX = 500; centerY = 400 } }
}
function Resolve-InputWindow { param($InputObject) $script:InputWindowVia = 'window target'; return [int64](Get-Prop $InputObject 'nativeWindowHandle' 2000) }
function Set-WindowForeground { param($Window) if ($null -ne $Window -and $Window.nativeWindowHandle) { [WindowsComputerUseNative]::Front = [int64]$Window.nativeWindowHandle }; return $true }
function Stop-InputHold { param($Windows = @()) $script:WcuHolding = $false; return ([WcuInputHold]::End([long[]]$Windows)) }
function Click-At { param([int]$X, [int]$Y, [string]$Button = 'left', [int]$Count = 1, [hashtable]$State, [string[]]$Modifiers = @()) $script:MockClickAtCount++ }
function Get-ButtonFlags { param([string]$Button = 'left') return @(2, 4) }
function Set-ElementValue { param($Element, [string]$Value) $script:MockSetElementValueCalls++; return 'ValuePattern' }
function Add-BackgroundReport { param($Result) }
function Set-WorkWindow { param($Hwnd) }
function Get-SingleWindowInfo { param([long]$Hwnd, [switch]$RecordObservation) return [ordered]@{ nativeWindowHandle = $Hwnd; boundingBox = [ordered]@{ x = 0; y = 0; width = 800; height = 600 } } }
function Get-ExtendedFrameBounds { param([long]$Hwnd) return [ordered]@{ x = 107; y = 100; width = 786; height = 593 } }
function Capture-ActionBaseline { param([long]$Hwnd = 0, [object]$Element = $null, [object]$FocusedElement = $null, [switch]$CaptureTextCaret, [switch]$CaptureClipboardSeq) return @{ hwnd = $Hwnd; procId = [uint32]200; title = 'TestWin'; windowClass = 'TestWin'; popups = @(); wasVisible = $true; isDialogOrModal = $false; beforeFocusSig = '1|Pane||Main'; beforeFocusLabel = 'Pane' } }
function Capture-DragRoiSample {
  param([object[]]$Path, [long]$Hwnd = 0, [hashtable]$Box = $null, [switch]$IncludeCrop)
  $b = if ($null -ne $Box) { $Box } else { @{ x = 100; y = 100; w = 80; h = 60 } }
  $isAfter = ($null -ne $Box)
  $res = @{ box = $b; samples = $(if ($isAfter) { [int[]]@(255, 255, 255, 255) } else { [int[]]@(0, 0, 0, 0) }); hash = $(if ($isAfter) { [uint64]2 } else { [uint64]1 }) }
  if ($IncludeCrop) { $res['cropBase64'] = 'iVBORw0KGgoAAAANSUhEUg=='; $res['cropBytes'] = 16 }
  return $res
}
function Resolve-Element { param($ElementId, $InputObject) return $script:MockResolvedElement }
function Get-ElementClickableRect { param($Element) return Convert-Rect $Element.Current.BoundingRectangle }
function Convert-ElementInfo { param($Element, $Id, $Depth, $DetailLevel) return [ordered]@{ id = $Id; controlType = (Get-ControlTypeName $Element.Current.ControlType); name = $Element.Current.Name; isPassword = $Element.Current.IsPassword } }
function Get-DetailLevel { param($InputObject, $Default = 'compact') return ('' + (Get-Prop $InputObject 'detailLevel' $Default)).Trim().ToLowerInvariant() }
function Ensure-ClipboardHelperLoaded {}
function Begin-ClipboardLease {
  param($Text, $RestoreClipboard)
  $script:LastLeaseText = $Text
  $l = [pscustomobject]@{ IsCompleted = $false; Restored = $true; RestorationFailed = $false; NativePasteCompleted = $true; AnonymousRendered = $false; PrePasteReadConfirmed = $true; RequestWindow = 0; RequestProcessId = 200 }
  $l | Add-Member ScriptMethod TryPasteNative { param($Hwnd) return $true }
  $l | Add-Member ScriptMethod Complete { param($Ms) return $true }
  $l | Add-Member ScriptMethod Dispose {}
  return $l
}

$results = [ordered]@{}

# ============================================================================
# TEST 1: I4-R3 Desktop drag with files + includeActionDiffCrop + rich formats (real WcuClipboardLease)
# ============================================================================
[WindowsComputerUseNative]::Reset()
[WcuClipboardLease]::Reset()
$script:WcuLowDisruption = $false
$script:WcuHolding = $false
$script:MockClickAtCount = 0
$dropZoneEl = New-Object W04Fix.Automation.AutomationElement
$dropZoneEl.Current.ControlType = [W04Fix.Automation.ControlType]::Pane
$dropZoneEl.Current.Name = 'Drop Zone'
$dropZoneEl.Current.NativeWindowHandle = 2000
$dzRect = New-Object W04Fix.Rect
$dzRect.X = 300; $dzRect.Y = 200; $dzRect.Width = 200; $dzRect.Height = 120
$dropZoneEl.Current.BoundingRectangle = $dzRect
$script:MockResolvedElement = $dropZoneEl

# 1a: Missing file rejected
Assert-Throws {
  Invoke-Action -Action 'drag' -InputObject ([pscustomobject]@{ nativeWindowHandle = 2000; files = @('C:\definitely-missing-w04-file.xyz'); toElementId = 'uia:rt:42-1' })
} 'WCU_DRAG_FILE_NOT_FOUND' 'Missing file must throw WCU_DRAG_FILE_NOT_FOUND'

# 1b: Combining files + fromElementId rejected
Assert-Throws {
  Invoke-Action -Action 'drag' -InputObject ([pscustomobject]@{ nativeWindowHandle = 2000; files = @($DropFile1); fromElementId = 'uia:rt:42-9'; toElementId = 'uia:rt:42-1' })
} 'INVALID_ARGUMENTS' 'files + fromElementId must be rejected'

# 1c: Valid multi-file drop via real WcuClipboardLease::CreateFileDropLease + includeActionDiffCrop + restore
$dragRes = Invoke-Action -Action 'drag' -InputObject ([pscustomobject]@{
  nativeWindowHandle = 2000
  files = @($DropFile1, $DropFile2)
  toElementId = 'uia:rt:42-1'
  includeActionDiffCrop = $true
})
Assert-True $dragRes.ok 'drag.files succeeds'
Assert-Eq $dragRes.method 'clipboard-file-drop' 'drag.files reports clipboard-file-drop method'
Assert-Eq $dragRes.dropCount 2 'drag.files dropCount == 2'
Assert-Eq $dragRes.verification 'sent' 'drag.files verification == sent'
Assert-Eq ([WcuClipboardLease]::DropCalls) 1 'WcuClipboardLease.CreateFileDropLease called'
Assert-Eq ([WcuClipboardLease]::DisposeCalls) 1 'WcuClipboardLease disposed after file drop'
Assert-True ($dragRes.clipboardLeaseUsed -eq $true) 'drag.files reports clipboardLeaseUsed=true'
Assert-True ($dragRes.clipboardRequested -eq $true) 'drag.files reports clipboardRequested=true'
Assert-True ($dragRes.clipboardRestored -eq $true) 'drag.files reports clipboardRestored=true'
Assert-Eq ([WindowsComputerUseNative]::SnapCaptures) 0 'Lease path handles snapshot/restore without raw native snapshot'
Assert-True ($dragRes.Contains('actionDiff') -and $dragRes.actionDiff.changed -eq $true -and $dragRes.actionDiff.cropBase64 -eq 'iVBORw0KGgoAAAANSUhEUg==') 'drag includeActionDiffCrop populates actionDiff.cropBase64'

# 1d: Lease still disposed in finally even if SendKeyChord fails
[WindowsComputerUseNative]::Reset()
[WcuClipboardLease]::Reset()
[WindowsComputerUseNative]::FailSendKeyChord = $true
Assert-Throws {
  Invoke-RichClipboardPaste -Format 'files' -Files @($DropFile1) -RestoreClipboard $true
} 'COMPUTER_USE_INPUT_UNAVAILABLE' 'Failed Ctrl+V throws'
Assert-Eq ([WcuClipboardLease]::DropCalls) 1 'CreateFileDropLease acquired before failed Ctrl+V'
Assert-Eq ([WcuClipboardLease]::DisposeCalls) 1 'Lease disposed in finally even when Ctrl+V fails'

# 1e: Rich clipboard format='html' on Type-Text & set_value + type_text verification against stripped plain text
[WindowsComputerUseNative]::Reset()
[WcuClipboardLease]::Reset()
Type-Text -Text '<p>Hello <b>World</b></p>' -RestoreClipboard $true -Format 'html'
Assert-Eq ([WcuClipboardLease]::HtmlCalls) 1 'Type-Text -Format html calls WcuClipboardLease.CreateHtmlLease'
Assert-Eq ([WcuClipboardLease]::LastPlain) 'Hello World' 'HTML plain fallback strips markup cleanly'
Assert-True ($script:LastPasteInfo.clipboardLeaseUsed -eq $true) 'LastPasteInfo records clipboardLeaseUsed=true'
Assert-True ($script:LastPasteInfo.clipboardRequested -eq $true) 'LastPasteInfo records clipboardRequested=true'
Assert-True ($script:LastPasteInfo.clipboardRestored -eq $true) 'LastPasteInfo records clipboardRestored=true'

Assert-Throws { Type-Text -Text 'x' -Format 'rtf' } 'INVALID_ARGUMENTS' 'Invalid format throws'

# type_text with format='html' verifies plain-text readback from rich editor -> verified:true / observed
[WindowsComputerUseNative]::Reset()
[WcuClipboardLease]::Reset()
$richEdit = New-Object W04Fix.Automation.AutomationElement
$richEdit.Current.ControlType = [W04Fix.Automation.ControlType]::Document
$richEdit.Current.Name = 'Rich Editor'
$richEdit.Current.NativeWindowHandle = 2000
$richVp = New-Object W04Fix.Automation.ValuePattern
$richVp.Current.Value = 'Hello World'
$richEdit.Patterns['Value'] = $richVp
[W04Fix.Automation.AutomationElement]::FocusedElement = $richEdit
$ttHtml = Invoke-Action -Action 'type_text' -InputObject ([pscustomobject]@{
  nativeWindowHandle = 2000
  text = '<p>Hello <b>World</b></p>'
  format = 'html'
})
Assert-True ($ttHtml.verified -eq $true) 'type_text format=html verifies stripped plain-text readback as verified=true'
Assert-Eq $ttHtml.verification 'observed' 'type_text format=html reports verification=observed'
Assert-True ($ttHtml.clipboardLeaseUsed -eq $true) 'type_text format=html reports clipboardLeaseUsed=true'
[W04Fix.Automation.AutomationElement]::FocusedElement = $null

# set_value with format='html' skips plain ValuePattern and pastes CF_HTML via WcuClipboardLease
[WindowsComputerUseNative]::Reset()
[WcuClipboardLease]::Reset()
$script:MockSetElementValueCalls = 0
$svHtml = Invoke-Action -Action 'set_value' -InputObject ([pscustomobject]@{
  nativeWindowHandle = 2000
  elementId = 'uia:rt:42-1'
  value = '<em>Rich</em>'
  format = 'html'
  allowSelectAll = $true
})
Assert-Eq $script:MockSetElementValueCalls 0 'set_value format=html must bypass plain ValuePattern'
Assert-Eq ([WcuClipboardLease]::HtmlCalls) 1 'set_value format=html pastes CF_HTML via WcuClipboardLease'
Assert-Eq $svHtml.format 'html' 'set_value result reports format=html'
$results.dragFilesAndRichClipboard = $true

# ============================================================================
# TEST 2: I4-R3 element_info includeStructuredExcerpt on Table/DataGrid/List
# ============================================================================
$tbl = New-Object W04Fix.Automation.AutomationElement
$tbl.Current.ControlType = [W04Fix.Automation.ControlType]::DataGrid
$tbl.Current.Name = 'Sales Grid'
$tp = New-Object W04Fix.Automation.TablePattern
$tab = [string][char]9
$nl = [string][char]10
$crlf = ([string][char]13 + [char]10)
$h1 = New-Object W04Fix.Automation.AutomationElement; $h1.Current.Name = "Item" + $tab + "Name"
$h2 = New-Object W04Fix.Automation.AutomationElement; $h2.Current.Name = 'Secret'
$h3 = New-Object W04Fix.Automation.AutomationElement; $h3.Current.Name = 'Qty'
$tp.Current.Headers = @($h1, $h2, $h3)
$tbl.Patterns['Table'] = $tp
$gp = New-Object W04Fix.Automation.GridPattern
$gp.Current.RowCount = 2; $gp.Current.ColumnCount = 3
$grid = New-Object 'W04Fix.Automation.AutomationElement[,]' 2, 3
$c00 = New-Object W04Fix.Automation.AutomationElement; $c00.Current.Name = "Widget" + $nl + "<A>"
$c01 = New-Object W04Fix.Automation.AutomationElement; $c01.Current.Name = 'pw123'; $c01.Current.IsPassword = $true
$c02 = New-Object W04Fix.Automation.AutomationElement; $c02.Current.Name = '42'
$c10 = New-Object W04Fix.Automation.AutomationElement; $c10.Current.Name = 'Gadget'
$c11 = New-Object W04Fix.Automation.AutomationElement; $c11.Current.Name = 'Public'
$c12 = New-Object W04Fix.Automation.AutomationElement; $c12.Current.Name = '7'
$grid[0,0]=$c00; $grid[0,1]=$c01; $grid[0,2]=$c02
$grid[1,0]=$c10; $grid[1,1]=$c11; $grid[1,2]=$c12
$gp.Grid = $grid
$tbl.Patterns['Grid'] = $gp
$script:MockResolvedElement = $tbl

$elRes = Invoke-Action -Action 'element_info' -InputObject ([pscustomobject]@{ elementId = 'uia:rt:42-99'; includeStructuredExcerpt = $true })
Assert-True ($elRes.Contains('structuredExcerpt')) 'element_info attaches structuredExcerpt when requested'
$se = $elRes.structuredExcerpt
Assert-Eq $se.kind 'table' 'DataGrid structuredExcerpt kind is table'
Assert-Eq $se.rowCount 2 'rowCount == 2'
Assert-Eq $se.columnCount 3 'columnCount == 3'
Assert-True ($se.tsv.Contains("Item Name" + $tab + "Secret" + $tab + "Qty")) 'TSV sanitizes embedded tabs in header'
Assert-True ($se.tsv.Contains("Widget <A>" + $tab + "[REDACTED]" + $tab + "42")) 'TSV sanitizes newlines and redacts password cell'
Assert-True ($se.html -match '<table><thead><tr><th>Item Name</th><th>Secret</th><th>Qty</th></tr></thead><tbody><tr><td>Widget &lt;A&gt;</td><td>\[REDACTED\]</td><td>42</td></tr>') 'Compact HTML escapes angle brackets & redacts password'
$results.elementInfoStructuredExcerpt = $true

# ============================================================================
# TEST 3: I4-R1 move_window full state enum + 7 snap presets + cross-DPI settle
# ============================================================================
$wa = @{ x = 1920; y = 40; width = 2560; height = 1400 }
foreach ($pair in @(
  @('maximize', 'maximized'), @('maximized', 'maximized'),
  @('minimize', 'minimized'), @('minimized', 'minimized'),
  @('restore', 'normal'), @('restored', 'normal'), @('normal', 'normal')
)) {
  $sp = Resolve-MoveWindowSpec -State $pair[0]
  Assert-Eq $sp.state $pair[1] "State alias '$($pair[0])' normalizes to '$($pair[1])'"
}
Assert-Throws { Resolve-MoveWindowSpec -State 'fullscreen' } 'INVALID_ARGUMENTS' 'Invalid state rejected'
Assert-Throws { Resolve-MoveWindowSpec -Snap 'middle' } 'INVALID_ARGUMENTS' 'Invalid snap rejected'
Assert-Throws { Resolve-MoveWindowSpec -State 'maximize' -Snap 'left' } 'INVALID_ARGUMENTS' 'maximize + snap rejected'

$sLeft = (Resolve-MoveWindowSpec -Snap 'left' -WorkArea $wa).rect
$sRight = (Resolve-MoveWindowSpec -Snap 'right' -WorkArea $wa).rect
$sTL = (Resolve-MoveWindowSpec -Snap 'top_left' -WorkArea $wa).rect
$sTR = (Resolve-MoveWindowSpec -Snap 'top_right' -WorkArea $wa).rect
$sBL = (Resolve-MoveWindowSpec -Snap 'bottom_left' -WorkArea $wa).rect
$sBR = (Resolve-MoveWindowSpec -Snap 'bottom_right' -WorkArea $wa).rect
$sCenter = (Resolve-MoveWindowSpec -Snap 'center' -WorkArea $wa -CurrentBoundingBox @{ width = 800; height = 600 }).rect

Assert-Eq ($sLeft.x) 1920 'snap left x'; Assert-Eq ($sLeft.width) 1280 'snap left w'; Assert-Eq ($sLeft.height) 1400 'snap left h'
Assert-Eq ($sRight.x) 3200 'snap right x'; Assert-Eq ($sRight.width) 1280 'snap right w'
Assert-Eq ($sTL.x) 1920 'snap top_left x'; Assert-Eq ($sTL.y) 40 'snap top_left y'; Assert-Eq ($sTL.width) 1280 'snap top_left w'; Assert-Eq ($sTL.height) 700 'snap top_left h'
Assert-Eq ($sTR.x) 3200 'snap top_right x'; Assert-Eq ($sTR.y) 40 'snap top_right y'; Assert-Eq ($sTR.width) 1280 'snap top_right w'; Assert-Eq ($sTR.height) 700 'snap top_right h'
Assert-Eq ($sBL.x) 1920 'snap bottom_left x'; Assert-Eq ($sBL.y) 740 'snap bottom_left y'; Assert-Eq ($sBL.width) 1280 'snap bottom_left w'; Assert-Eq ($sBL.height) 700 'snap bottom_left h'
Assert-Eq ($sBR.x) 3200 'snap bottom_right x'; Assert-Eq ($sBR.y) 740 'snap bottom_right y'; Assert-Eq ($sBR.width) 1280 'snap bottom_right w'; Assert-Eq ($sBR.height) 700 'snap bottom_right h'
Assert-Eq ($sCenter.x) 2800 'snap center x = 1920 + (2560-800)/2'; Assert-Eq ($sCenter.y) 440 'snap center y = 40 + (1400-600)/2'
Assert-Eq ($sCenter.width) 800 'snap center preserves width'; Assert-Eq ($sCenter.height) 600 'snap center preserves height'

# Cross-DPI secondary SetWindowPos settle on move_window action
[WindowsComputerUseNative]::Reset()
[WindowsComputerUseNative]::DpiBefore = 96
[WindowsComputerUseNative]::DpiAfter = 144
$mwCross = Invoke-Action -Action 'move_window' -InputObject ([pscustomobject]@{ nativeWindowHandle = 2000; snap = 'bottom_right' })
Assert-True $mwCross.moved 'move_window snap=bottom_right succeeds'
Assert-Eq ([WindowsComputerUseNative]::SetWindowPosCalls) 2 'Cross-DPI move issues secondary SetWindowPos settle pass'
Assert-True ($mwCross.crossDpiSettled -eq $true) 'move_window reports crossDpiSettled=true'

[WindowsComputerUseNative]::Reset()
[WindowsComputerUseNative]::DpiBefore = 96
[WindowsComputerUseNative]::DpiAfter = 96
$mwSame = Invoke-Action -Action 'move_window' -InputObject ([pscustomobject]@{ nativeWindowHandle = 2000; state = 'maximize' })
Assert-Eq $mwSame.state 'maximized' 'Verb state=maximize accepted and normalized to maximized'
Assert-Eq ([WindowsComputerUseNative]::LastShowCmd) 3 'maximize issues SW_MAXIMIZE (3)'

# R3 P2-6: move_window snap='center' on maximized window restores and reads restored bounds BEFORE centering
[WindowsComputerUseNative]::Reset()
[WindowsComputerUseNative]::MockZoomed = $true
$script:MockObservationBoxOverride = [ordered]@{ x = 1920; y = 40; width = 2560; height = 1400; centerX = 3200; centerY = 740 }
try {
  $mwCenterMax = Invoke-Action -Action 'move_window' -InputObject ([pscustomobject]@{ nativeWindowHandle = 2000; snap = 'center' })
  Assert-True $mwCenterMax.moved 'move_window snap=center on maximized window succeeds'
  Assert-Eq ([WindowsComputerUseNative]::LastShowCmd) 9 'Maximized window is restored via SW_RESTORE (9) before centering'
  Assert-Eq $mwCenterMax.width 786 'snap=center uses restored bounds width (786), NOT stale maximized width (2560)'
  Assert-Eq $mwCenterMax.height 593 'snap=center uses restored bounds height (593), NOT stale maximized height (1400)'
  Assert-Eq $mwCenterMax.x 2807 'snap=center x = 1920 + floor((2560-786)/2) = 2807'
  Assert-Eq $mwCenterMax.y 443 'snap=center y = 40 + floor((1400-593)/2) = 443'
} finally {
  $script:MockObservationBoxOverride = $null
}
$results.moveWindowStatesSnapsAndCrossDpi = $true

# ============================================================================
# TEST 4: Notepad head+tail excerpt + Document 320-char ⏎ + collision @x,y + large canvas
# ============================================================================
$longDoc = ("HEAD_START_" + ("A" * 200) + $crlf + "MIDDLE_SECTION_" + ("M" * 400) + $crlf + "TAIL_LINE_END_MARKER_42")
$docEl = New-Object W04Fix.Automation.AutomationElement
$docEl.Current.ControlType = [W04Fix.Automation.ControlType]::Document
$docTp = New-Object W04Fix.Automation.TextPattern
$docTp.DocumentRange = New-Object W04Fix.Automation.TextPatternRange $longDoc
$docEl.Patterns['Text'] = $docTp

$exFull = Get-BoundedTextPatternExcerpt -Element $docEl
Assert-True ($exFull.StartsWith('HEAD_START_')) 'Head preserved in Get-BoundedTextPatternExcerpt'
Assert-True ($exFull.EndsWith('TAIL_LINE_END_MARKER_42')) 'Exact end-of-document tail preserved for append tasks'
Assert-True ($exFull.Contains([string][char]0x2026)) 'Ellipsis joins head 160 + tail 220'
Assert-Eq $exFull.Length 381 'Default excerpt is exact 160 + 1 + 220 = 381 chars'

$exOutline = Get-BoundedTextPatternExcerpt -Element $docEl -MaxChars 320 -MarkLineBreaks
Assert-True ($exOutline.Length -le 320) 'Outline Document excerpt capped <= 320 chars'
Assert-True ($exOutline.Contains([string][char]0x23CE)) 'Outline Document excerpt marks explicit ⏎ line breaks'
Assert-True ($exOutline.EndsWith('TAIL_LINE_END_MARKER_42')) 'Outline Document excerpt preserves exact tail'

# Password document fail-closed
$docEl.Current.IsPassword = $true
Assert-Eq (Get-BoundedTextPatternExcerpt -Element $docEl) $null 'Password Document returns null'

# Outline formatting: collision-only @x,y + large canvas bounds=[x,y,w,h] + Explorer header
$sampleTree = [ordered]@{
  id = 'uia:rt:1-0'; controlType = 'Window'; name = 'Calendar & Canvas'; boundingBox = @{ x = 0; y = 0; width = 1200; height = 800 }
  children = @(
    [ordered]@{ id = 'uia:rt:1-1'; controlType = 'Document'; name = 'Editor'; value = ("Line1" + $crlf + "Line2" + $nl + "Line3") },
    [ordered]@{ id = 'uia:rt:1-2'; controlType = 'DataItem'; name = '29'; boundingBox = @{ x = 100; y = 200; width = 40; height = 40; centerX = 120; centerY = 220 } },
    [ordered]@{ id = 'uia:rt:1-3'; controlType = 'DataItem'; name = '29'; boundingBox = @{ x = 300; y = 400; width = 40; height = 40; centerX = 320; centerY = 420 } },
    [ordered]@{ id = 'uia:rt:1-4'; controlType = 'DataItem'; name = '30'; boundingBox = @{ x = 340; y = 400; width = 40; height = 40; centerX = 360; centerY = 420 } },
    [ordered]@{ id = 'uia:rt:1-5'; controlType = 'Pane'; name = 'Drawing Canvas'; boundingBox = @{ x = 50; y = 90; width = 640; height = 480 } },
    [ordered]@{ id = 'uia:rt:1-6'; controlType = 'Pane'; name = 'Tiny Badge'; boundingBox = @{ x = 10; y = 10; width = 120; height = 40 } }
  )
}
$expTree = [ordered]@{
  controlType = 'Window'; name = 'Reports - File Explorer'; className = 'CabinetWClass'
  children = @(
    [ordered]@{ controlType = 'ToolBar'; name = 'Address: C:\Work\Reports' },
    [ordered]@{ controlType = 'ListItem'; name = 'a.txt'; isSelected = $true },
    [ordered]@{ controlType = 'ListItem'; name = 'b.txt'; isSelected = $true },
    [ordered]@{ controlType = 'Text'; name = '12 items  2 items selected' }
  )
}
$swExp = [Diagnostics.Stopwatch]::StartNew()
$expCtx = Get-ExplorerLightweightContext -TreeNode $expTree -Window @{ name = 'Reports - File Explorer'; className = 'CabinetWClass' }
$swExp.Stop()
Assert-True ($swExp.ElapsedMilliseconds -lt 50) "Explorer lightweight header must run in <50ms (ran in $($swExp.ElapsedMilliseconds)ms)"
Assert-Eq $expCtx.folderPath 'C:\Work\Reports' 'Explorer folderPath extracted'
Assert-Eq $expCtx.selectedCount 2 'Explorer selectedCount extracted'

$outlineStr = Format-DesktopOutline -TreeNode $sampleTree -ExplorerContext $expCtx
Assert-True ($outlineStr.Contains('explorerContext: folderPath="C:\Work\Reports" selectedCount=2')) 'Outline includes Explorer header'
Assert-True ($outlineStr.Contains("Line1$([char]0x23CE)Line2$([char]0x23CE)Line3")) 'Outline Document renders explicit ⏎ line breaks'
Assert-True ($outlineStr.Contains('DataItem "29" @120,220') -and $outlineStr.Contains('DataItem "29" @320,420')) 'Colliding DataItem "29" siblings get @x,y'
Assert-True ($outlineStr.Contains('DataItem "30"') -and -not $outlineStr.Contains('DataItem "30" @')) 'Unique sibling DataItem "30" MUST NOT get @x,y'
Assert-True ($outlineStr.Contains('Pane "Drawing Canvas" bounds=[50,90,640,480]')) 'Large canvas >=300x200 emits bounds=[x,y,w,h]'
Assert-True (-not $outlineStr.Contains('Tiny Badge" bounds=')) 'Small pane <300x200 MUST NOT emit bounds=[...]'
$results.excerptOutlineAndExplorerHeader = $true

# ============================================================================
# TEST 5: UWP / WinUI 3 LightDismiss popup retention in Complete-BorrowedInput
# ============================================================================
[WindowsComputerUseNative]::Reset()
[WcuInputHold]::Reset()
$script:WcuLowDisruption = $true
$script:WcuHolding = $false
[WindowsComputerUseNative]::Front = 3100
[WindowsComputerUseNative]::Classes[3100] = 'IDEWin'
[WindowsComputerUseNative]::Pids[3100] = 310
[WindowsComputerUseNative]::Classes[5000] = 'WinUIDesktopWin32WindowClass'
[WindowsComputerUseNative]::Pids[5000] = 500
[WindowsComputerUseNative]::Classes[5005] = 'Microsoft.UI.Content.PopupWindowSiteBridge'
[WindowsComputerUseNative]::Pids[5005] = 500
[WindowsComputerUseNative]::Parents[5005] = 5000
[WindowsComputerUseNative]::FocusedChild = 5005
function Capture-PostFocusMicroSnapshot {
  param($Baseline, [long]$Hwnd)
  return @{
    didFocusChange = $false; focusInPopup = $true; fType = 'ListItem'; fName = 'Brush 8px'
    fAutoId = ''; fHwnd = [int64]5005; fElClass = 'Microsoft.UI.Content.PopupWindowSiteBridge'
    fRootClass = 'WinUIDesktopWin32WindowClass'; inProcessDialogOpened = $null; inProcessOverlayOpened = $null
  }
}
$ldState = Start-Input -InputObject ([pscustomobject]@{ nativeWindowHandle = 5000; _wcuBatchStep = $true }) -Hwnd 5000 -Baseline @{ hwnd = 5000; procId = [uint32]500; windowClass = 'WinUIDesktopWin32WindowClass'; beforeFocusSig = 'sig' }
$ldState.borrowed = $true
[WindowsComputerUseNative]::Front = 5000
$ldRes = [ordered]@{ ok = $true; action = 'click' }
Complete-Input $ldState $ldRes
Assert-Eq ([WindowsComputerUseNative]::Front) 5000 'LightDismiss popup keeps WinUI window in front (does not collapse popup)'
Assert-True ($ldRes['foreground'] -match 'LightDismiss') 'Foreground note reports LightDismiss retention'
Assert-Eq ([WindowsComputerUseNative]::GiveCalls) 0 'GiveForeground NOT called while LightDismiss popup active'
Assert-Eq ([WcuInputHold]::CurrentState()) 2 'Guard armed cleanly after Stop-InputHold'

# Bare Escape dismisses popup retention
[WindowsComputerUseNative]::Reset()
[WcuInputHold]::Reset()
[WindowsComputerUseNative]::Classes[3100] = 'IDEWin'; [WindowsComputerUseNative]::Pids[3100] = 310
[WindowsComputerUseNative]::Classes[5000] = 'WinUIDesktopWin32WindowClass'; [WindowsComputerUseNative]::Pids[5000] = 500
[WindowsComputerUseNative]::FocusedChild = 5005
[WindowsComputerUseNative]::Classes[5005] = 'Microsoft.UI.Content.PopupWindowSiteBridge'; [WindowsComputerUseNative]::Pids[5005] = 500
$escState = Start-Input -InputObject ([pscustomobject]@{ nativeWindowHandle = 5000; keys = @('esc') }) -Hwnd 5000 -Baseline @{ hwnd = 5000; procId = [uint32]500; windowClass = 'WinUIDesktopWin32WindowClass'; beforeFocusSig = 'sig' }
$escState.borrowed = $true
[WindowsComputerUseNative]::Front = 5000
$escRes = [ordered]@{ ok = $true; action = 'keypress'; keys = @('esc') }
Complete-Input $escState $escRes
Assert-Eq $escRes['foreground'] 'returned' 'Bare Escape does NOT retain LightDismiss popup'

# R3 P2-6: Non-XAML app or ordinary Button with Flyout/Popup AutomationId MUST NOT retain foreground
[WindowsComputerUseNative]::Reset()
[WindowsComputerUseNative]::Classes[6000] = 'Chrome_WidgetWin_1'
[WindowsComputerUseNative]::Pids[6000] = 600
$nonXamlBtn = Test-IsActiveXamlLightDismissPopup -State @{ target = [int64]6000; procId = [uint32]600 } -TargetClass 'Chrome_WidgetWin_1' -PreRestoreSnap @{
  focusInPopup = $false; fType = 'Button'; fAutoId = 'PopupBlockerButton'; fElClass = ''; fRootClass = 'Chrome_WidgetWin_1'; fHwnd = [int64]6000
}
Assert-Eq $nonXamlBtn $false 'Non-XAML PopupBlockerButton must NOT trigger LightDismiss retention'

[WindowsComputerUseNative]::Classes[6001] = 'WinUIDesktopWin32WindowClass'
[WindowsComputerUseNative]::Pids[6001] = 601
$xamlRegBtn = Test-IsActiveXamlLightDismissPopup -State @{ target = [int64]6001; procId = [uint32]601 } -TargetClass 'WinUIDesktopWin32WindowClass' -PreRestoreSnap @{
  focusInPopup = $false; fType = 'Button'; fAutoId = 'MoreFlyoutButton'; fElClass = 'Button'; fRootClass = 'WinUIDesktopWin32WindowClass'; fHwnd = [int64]6001
}
Assert-Eq $xamlRegBtn $false 'Regular XAML MoreFlyoutButton outside popup must NOT trigger LightDismiss retention'
$results.lightDismissRetention = $true

# ============================================================================
# TEST 5b: Background click posts mouse messages in target window DPI context
# ============================================================================
[WindowsComputerUseNative]::Reset()
$bgOk = Post-BackgroundClick -Hwnd 2000 -X 200 -Y 300 -Button 'left' -Count 1
Assert-True $bgOk 'Post-BackgroundClick succeeds'
Assert-Eq ([WindowsComputerUseNative]::ScreenToClientForWindowCalls) 1 'Post-BackgroundClick converts coords via ScreenToClientForWindow'
Assert-Eq ([WindowsComputerUseNative]::PostMessageInDpiCtxCalls) 2 'Post-BackgroundClick sends DOWN/UP via PostMessageInWindowDpiContext (no double DPI scaling)'
Assert-Eq ([WindowsComputerUseNative]::RawPostMessageWCalls) 0 'Post-BackgroundClick does not double-scale via raw PostMessageW when PostMessageInWindowDpiContext exists'
$results.backgroundClickWindowDpiContext = $true

# ============================================================================
# TEST 6: Chinese IME guard in keypress (suspend + restore in finally)
# ============================================================================
Assert-True (Test-ShouldGuardImeForKeySequence @(,@('ctrl','h'))) 'Ctrl+H triggers IME guard'
Assert-True (Test-ShouldGuardImeForKeySequence @(,@('f2'))) 'F2 triggers IME guard'
Assert-True (Test-ShouldGuardImeForKeySequence @(,@('enter'))) 'Enter triggers IME guard'
Assert-True (Test-ShouldGuardImeForKeySequence @(,@('tab'))) 'Tab triggers IME guard'
Assert-True (-not (Test-ShouldGuardImeForKeySequence @(,@('a')))) 'Bare letter does not trigger shortcut/nav IME guard'

[WindowsComputerUseNative]::Reset()
$script:WcuLowDisruption = $false
$script:WcuHolding = $false
[WindowsComputerUseNative]::Front = 2000
$kpRes = Invoke-Action -Action 'keypress' -InputObject ([pscustomobject]@{ nativeWindowHandle = 2000; keys = @('ctrl', 'h') })
Assert-True $kpRes.ok 'keypress Ctrl+H succeeds'
Assert-True ($kpRes.imeGuarded -eq $true) 'keypress reports imeGuarded=true'
Assert-Eq ([WindowsComputerUseNative]::ImeSuspendCalls) 1 'IME suspended before shortcut'
Assert-Eq ([WindowsComputerUseNative]::ImeRestoreCalls) 1 'IME restored in finally'

# Even on SendKeyChord error, IME MUST be restored in finally
[WindowsComputerUseNative]::Reset()
[WindowsComputerUseNative]::Front = 2000
[WindowsComputerUseNative]::FailSendKeyChord = $true
Assert-Throws {
  Invoke-Action -Action 'keypress' -InputObject ([pscustomobject]@{ nativeWindowHandle = 2000; keys = @('f2') })
} 'COMPUTER_USE_INPUT_UNAVAILABLE' 'Failed SendKeyChord throws'
Assert-Eq ([WindowsComputerUseNative]::ImeSuspendCalls) 1 'IME suspended before failing F2'
Assert-Eq ([WindowsComputerUseNative]::ImeRestoreCalls) 1 'IME restored in finally even on SendKeyChord failure'
$results.chineseImeGuard = $true

# ============================================================================
# TEST 7: I4-R6 M4 Zero-cost on-miss UIA hit-test audit (nearestInteractive)
# ============================================================================
[WindowsComputerUseNative]::Reset()
$script:ElementRegistry = @{
  'uia:rt:7-10' = @{
    hwnd = [int64]2000
    info = [ordered]@{
      controlType = 'Button'; name = 'Save'; isOffscreen = $false; isEnabled = $true; isPassword = $false
      boundingBox = [ordered]@{ x = 218; y = 88; width = 80; height = 28; centerX = 258; centerY = 102 }
    }
  }
  'uia:rt:7-11' = @{
    hwnd = [int64]2000
    info = [ordered]@{
      controlType = 'Button'; name = 'FarAway'; isOffscreen = $false; isEnabled = $true; isPassword = $false
      boundingBox = [ordered]@{ x = 400; y = 400; width = 80; height = 28; centerX = 440; centerY = 414 }
    }
  }
}
$missRes = [ordered]@{ ok = $true; action = 'click'; x = 200; y = 100; noVisibleEffect = $true }
$script:MockClickAtCount = 0
Add-ActionMicroProbe -Baseline @{ hwnd = [int64]2000; procId = [uint32]200; title = 'Window'; windowClass = 'TestWin'; popups = @(); wasVisible = $true; isDialogOrModal = $false } -Result $missRes -Hwnd 2000
Assert-True ($missRes.Contains('nearestInteractive')) 'noVisibleEffect bare coordinate click attaches nearestInteractive within <=32px'
Assert-Eq $missRes.nearestInteractive.id 'uia:rt:7-10' 'Nearest interactive id matches Save button'
Assert-Eq $missRes.nearestInteractive.controlType 'Button' 'Nearest controlType == Button'
Assert-Eq $missRes.nearestInteractive.name 'Save' 'Nearest name == Save'
Assert-Eq $missRes.nearestInteractive.distancePx 18 'Distance to edge == 18px (<=32px)'
Assert-Eq $missRes.nearestInteractive.x 258 'Center X reported'
Assert-Eq $missRes.nearestInteractive.y 102 'Center Y reported'
Assert-Eq $script:MockClickAtCount 0 'Audit MUST NEVER auto-click nearestInteractive'

# Beyond 32px returns no nearestInteractive
$farRes = [ordered]@{ ok = $true; action = 'click'; x = 50; y = 50; noVisibleEffect = $true }
Add-ActionMicroProbe -Baseline @{ hwnd = [int64]2000; procId = [uint32]200; title = 'Window'; windowClass = 'TestWin'; popups = @(); wasVisible = $true; isDialogOrModal = $false } -Result $farRes -Hwnd 2000
Assert-True (-not $farRes.Contains('nearestInteractive')) 'Click >32px from any interactive does not attach nearestInteractive'
$results.nearestInteractiveAudit = $true

# ============================================================================
# TEST 8: I4-R4 #6 Screenshot maxWidth default 1280 + explicit override + clip 3840
# ============================================================================
Assert-Eq (Resolve-ScreenshotMaxWidth -InputObject ([pscustomobject]@{})) 1280 'Unspecified maxWidth defaults to 1280'
Assert-Eq (Resolve-ScreenshotMaxWidth -InputObject ([pscustomobject]@{ maxWidth = 0 })) 1280 'maxWidth=0 default profile caps at 1280'
Assert-Eq (Resolve-ScreenshotMaxWidth -InputObject ([pscustomobject]@{ maxWidth = 1600 })) 1600 'Explicit maxWidth=1600 respected verbatim'
Assert-Eq (Resolve-ScreenshotMaxWidth -InputObject ([pscustomobject]@{ maxWidth = 900 })) 900 'Explicit maxWidth=900 respected verbatim'
Assert-Eq (Resolve-ScreenshotMaxWidth -InputObject ([pscustomobject]@{}) -Clip @{ x = 0; y = 0; width = 200; height = 200 }) 3840 'Clip screenshot without maxWidth defaults to 3840'
Assert-Eq (Resolve-ScreenshotMaxWidth -InputObject ([pscustomobject]@{}) -Zoom 2.0) 3840 'Zoom >1 screenshot without maxWidth defaults to 3840'
Assert-Eq (Resolve-ScreenshotMaxWidth -InputObject ([pscustomobject]@{ maxWidth = 0; profile = 'native' })) 0 'Explicit native profile with maxWidth=0 keeps full resolution'
$results.screenshotMaxWidthPolicy = $true

$results | ConvertTo-Json -Compress
`;
  writeFileSync(psHarnessPath, '\ufeff' + psBehavioralHarness, 'utf8');
  const behavRun = spawnSync(
    powershell,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psHarnessPath, '-UiaPath', uiaPath, '-DropFile1', dropFile1, '-DropFile2', dropFile2],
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
    throw new Error(`Behavioral PS1 harness failed (exit ${behavRun.status}):\nSTDOUT:\n${behavRun.stdout}\nSTDERR:\n${behavRun.stderr}`);
  }
  const behavLines = behavRun.stdout.trim().split(/\r?\n/);
  summary.behavioral = JSON.parse(behavLines[behavLines.length - 1]);

  // ==========================================================================
  // 4. Fallback Rich Clipboard Snapshot-Failure Wipe Prevention (No WcuClipboardLease)
  // ==========================================================================
  const fbHarnessPath = path.join(scratch, 'w04-clipboard-fallback-harness.ps1');
  const psFbHarness = String.raw`
param([string]$UiaPath, [string]$DropFile1)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -TypeDefinition @'
using System;
public static class WindowsComputerUseNative {
  public struct POINT { public int x, y; }
  public static int SnapCaptures = 0, SnapRestores = 0, DropCalls = 0;
  public static bool GetCursorPos(out POINT p) { p = new POINT { x = 1, y = 1 }; return true; }
  public static bool SendKeyChord(string[] keys) { return true; }
  public static object[] CaptureClipboardSnapshotNative() { SnapCaptures++; return null; }
  public static bool RestoreClipboardSnapshotNative(object[] snap) { SnapRestores++; return true; }
  public static bool SetClipboardFileDropList(string[] paths) { DropCalls++; return true; }
}
'@
$src = [IO.File]::ReadAllText($UiaPath, [Text.Encoding]::UTF8)
$tks = $null; $errs = $null
$ast = [Management.Automation.Language.Parser]::ParseInput($src, [ref]$tks, [ref]$errs)
foreach ($fn in @('Invoke-Safe', 'Convert-HtmlToPlainFallback', 'Invoke-RichClipboardPaste')) {
  $node = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $fn }, $true)
  Invoke-Expression $node.Extent.Text
}
function Test-Failsafe { param([switch]$Corner) return $true }
function Ensure-ClipboardHelperLoaded {}
$info = Invoke-RichClipboardPaste -Format 'files' -Files @($DropFile1) -RestoreClipboard $true
if ([WindowsComputerUseNative]::SnapCaptures -ne 1) { throw 'Expected 1 CaptureClipboardSnapshotNative call' }
if ([WindowsComputerUseNative]::SnapRestores -ne 0) { throw 'MUST NOT call RestoreClipboardSnapshotNative when snapshot capture returned null (would wipe clipboard)' }
if ($info.clipboardLeaseUsed -ne $false) { throw 'Expected clipboardLeaseUsed=false on fallback path' }
if ($info.clipboardRestored -ne $false -or $info.clipboardRestoreFailed -ne $true) { throw 'Expected clipboardRestored=false and clipboardRestoreFailed=true when snapshot capture returned null' }
@{ fallbackNullSnapshotNeverWipesClipboard = $true } | ConvertTo-Json -Compress
`;
  writeFileSync(fbHarnessPath, '\ufeff' + psFbHarness, 'utf8');
  const fbRun = spawnSync(
    powershell,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', fbHarnessPath, '-UiaPath', uiaPath, '-DropFile1', dropFile1],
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
  if (fbRun.status !== 0) {
    throw new Error(`Fallback clipboard wipe-prevention harness failed (exit ${fbRun.status}):\nSTDOUT:\n${fbRun.stdout}\nSTDERR:\n${fbRun.stderr}`);
  }
  const fbLines = fbRun.stdout.trim().split(/\r?\n/);
  summary.clipboardFallbackSafety = JSON.parse(fbLines[fbLines.length - 1]);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log(JSON.stringify({ ok: true, suite: 'v7-iter4-w04-desktop-ps1', summary }, null, 2));
