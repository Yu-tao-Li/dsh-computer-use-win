// Iteration 3 Wave-3A (W11) Desktop UIA, PS1 Engine & Inline C# Verification Suite
// Fully headless / deterministic (zero GUI windows spawned, zero live desktop input).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { psDotSourceCoreReferences } from './netfx-helpers.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const uiaPath = path.join(repoRoot, 'scripts', 'windows-uia.ps1');
const bgPath = path.join(repoRoot, 'scripts', 'background-desktop.ps1');
const powershell = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';

const summary = {};

// ============================================================================
// 1. UTF-8 with BOM & Static Redlines (windows-uia.ps1 & background-desktop.ps1)
// ============================================================================
{
  const uiaRaw = readFileSync(uiaPath);
  assert.deepEqual([...uiaRaw.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'scripts/windows-uia.ps1 must keep UTF-8 BOM (EF BB BF)');
  const bgRaw = readFileSync(bgPath);
  assert.deepEqual([...bgRaw.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'scripts/background-desktop.ps1 must keep UTF-8 BOM (EF BB BF)');

  const uiaSrc = new TextDecoder('utf-8', { fatal: true }).decode(uiaRaw);
  const bgSrc = new TextDecoder('utf-8', { fatal: true }).decode(bgRaw);

  assert.doesNotMatch(uiaSrc, /MSPaintApp/, 'windows-uia.ps1 must contain zero MSPaintApp hardcodes');
  assert.doesNotMatch(uiaSrc, /\bGetQueueStatus\b/, 'windows-uia.ps1 must contain zero GetQueueStatus references');
  assert.doesNotMatch(bgSrc, /MSPaintApp/, 'background-desktop.ps1 must contain zero MSPaintApp hardcodes');
  assert.doesNotMatch(bgSrc, /\bGetQueueStatus\b/, 'background-desktop.ps1 must contain zero GetQueueStatus references');

  // Verify single authoritative Resolve-CanonicalUwpHostHwnd & removal of bare FindUwpCoreWindowPid in Test-SameWindowFamily
  assert.match(uiaSrc, /function Resolve-CanonicalUwpHostHwnd\b/);
  const sameFamStart = uiaSrc.indexOf('function Test-SameWindowFamily');
  const sameFamEnd = uiaSrc.indexOf('function Assert-InFront', sameFamStart);
  assert.ok(sameFamStart > 0 && sameFamEnd > sameFamStart);
  const sameFamBody = uiaSrc.slice(sameFamStart, sameFamEnd);
  assert.doesNotMatch(sameFamBody, /FindUwpCoreWindowPid/, 'Test-SameWindowFamily must NOT contain bare FindUwpCoreWindowPid bypass (B15 P0-3)');
  assert.match(sameFamBody, /Resolve-CanonicalUwpHostHwnd/);

  // Verify ready frame emits capabilities map
  assert.match(uiaSrc, /\$readyCapabilities\s*=\s*\[ordered\]@\{[\s\S]*?batch_window_probe\s*=\s*\$true[\s\S]*?check_hwnds\s*=\s*\$true[\s\S]*?release_input\s*=\s*\$true/);
  assert.match(uiaSrc, /type='ready';protocol=1;pid=\$PID;capabilities=\$readyCapabilities/);

  // Verify persistent loop periodic 50-action ElementRegistry pruning + exit Disarm()
  assert.match(uiaSrc, /\(\$script:PersistentActionCount % 50\) -eq 0[\s\S]*?Prune-StaleElementRegistry/);
  assert.match(uiaSrc, /finally\s*\{[\s\S]*?\[WcuInputHold\]::Disarm\(\)/);

  // Verify background-desktop.ps1 Own() $jobOwned protection
  const ownStart = bgSrc.indexOf('public static void Own(string name)');
  const ownEnd = bgSrc.indexOf('public static int Run(', ownStart);
  assert.ok(ownStart > 0 && ownEnd > ownStart);
  const ownBody = bgSrc.slice(ownStart, ownEnd);
  assert.match(ownBody, /bool jobOwned = false;/);
  assert.match(ownBody, /SetInformationJobObject[\s\S]*?jobOwned = true;/);
  assert.match(ownBody, /finally\s*\{\s*if \(jobOwned\)\s*\{[\s\S]*?GentleCloseAndInspect/);

  // Verify inline C# WcuOcrCs & WcuCs hardening markers
  assert.match(uiaSrc, /private static void ReleaseWinRtCom\(object obj\)/);
  assert.match(uiaSrc, /private static void EvaluateOcrResult\(/);
  assert.match(uiaSrc, /GetKeyboardLayout\(/);
  assert.match(uiaSrc, /VkKeyScanExW\(/);
  assert.match(uiaSrc, /ScreenToClientForWindow\(/);
  assert.match(uiaSrc, /WatchdogTick\(/);
  // R3 P1-2 & P2-1 static checks on inline C#
  assert.match(uiaSrc, /Interlocked\.Exchange\(ref watchdogRunning, 1\)/);
  assert.match(uiaSrc, /if \(target == 0\) return;/);
  assert.match(uiaSrc, /if \(converted\)\s*\{\s*previous = SetThreadDpiAwarenessContext\(context\);/);
  // R3 P0-1 static check: -2147220991 must be in hardDeniedHrs, not recoverableHrs
  const recFnStart = uiaSrc.indexOf('function Test-IsRecoverableUiaPatternError');
  const recFnEnd = uiaSrc.indexOf('function Invoke-ElementPattern', recFnStart);
  assert.ok(recFnStart > 0 && recFnEnd > recFnStart);
  const recFnBody = uiaSrc.slice(recFnStart, recFnEnd);
  assert.match(recFnBody, /\$hardDeniedHrs[\s\S]*?-2147220991/);
  assert.doesNotMatch(recFnBody, /\$recoverableHrs[\s\S]*?-2147220991/);
  assert.doesNotMatch(recFnBody, /\$candEx -is \[System\.Runtime\.InteropServices\.COMException\]/);
  assert.doesNotMatch(recFnBody, /\$candEx -is \[System\.InvalidOperationException\]/);
  assert.match(recFnBody, /Invoke-Safe \{ \[bool\]\$Element\.Current\.IsEnabled \} \$false/);

  summary.bomAndStaticContracts = true;
}

// ============================================================================
// 2. Headless PowerShell 5.1 AST + Isolated Behavioral Contract Harness
// ============================================================================
const scratch = mkdtempSync(path.join(os.tmpdir(), 'wcu-iter3-w11-'));
try {
  const harnessPath = path.join(scratch, 'w11-harness.ps1');
  const psHarness = String.raw`
param(
  [string]$UiaPath,
  [string]$BgPath,
  [string]$ScratchDir
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

# --- 2.1 PS 5.1 Parser zero-error check on both PS1 files ---
$t1 = $null; $e1 = $null
$uiaAst = [System.Management.Automation.Language.Parser]::ParseFile($UiaPath, [ref]$t1, [ref]$e1)
if ($e1.Count -gt 0) {
  throw "windows-uia.ps1 PS 5.1 parse errors: $(($e1 | ForEach-Object { "L$($_.Extent.StartLineNumber): $($_.Message)" }) -join '; ')"
}
$t2 = $null; $e2 = $null
$bgAst = [System.Management.Automation.Language.Parser]::ParseFile($BgPath, [ref]$t2, [ref]$e2)
if ($e2.Count -gt 0) {
  throw "background-desktop.ps1 PS 5.1 parse errors: $(($e2 | ForEach-Object { "L$($_.Extent.StartLineNumber): $($_.Message)" }) -join '; ')"
}

# --- 2.2 Compile inline C# blocks (WcuCs, WcuOcrCs, background-desktop) in temp dir ---
__WCU_CORE_REFS__
$fw = Get-NetFxFrameworkDir
$csc = Join-Path $fw 'csc.exe'
$wcuCsAst = $uiaAst.Find({ param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] -and $n.Left.VariablePath.UserPath -eq 'script:WcuCs' }, $true)
$wcuOcrAst = $uiaAst.Find({ param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] -and $n.Left.VariablePath.UserPath -eq 'script:WcuOcrCs' }, $true)
$bgCsAst = $bgAst.Find({ param($n) $n -is [System.Management.Automation.Language.StringConstantExpressionAst] -and $n.Value -match 'public static void Own' }, $true)

$nativeCsFile = Join-Path $ScratchDir 'wcu_native.cs'
$nativeDll = Join-Path $ScratchDir 'wcu_native.dll'
[IO.File]::WriteAllText($nativeCsFile, [string]$wcuCsAst.Right.Expression.Value, [Text.Encoding]::UTF8)
$cscOut1 = & $csc /nologo /warnaserror /target:library /optimize+ /codepage:65001 "/out:$nativeDll" $nativeCsFile 2>&1
if ($LASTEXITCODE -ne 0) { throw ("WcuCs compile failed: " + ($cscOut1 -join '; ')) }

$ocrCsFile = Join-Path $ScratchDir 'wcu_ocr.cs'
$ocrDll = Join-Path $ScratchDir 'wcu_ocr.dll'
[IO.File]::WriteAllText($ocrCsFile, [string]$wcuOcrAst.Right.Expression.Value, [Text.Encoding]::UTF8)
$wd = Join-Path $env:SystemRoot 'System32\WinMetadata'
$winmds = @('Windows.Media.winmd','Windows.Storage.winmd','Windows.Graphics.winmd','Windows.Foundation.winmd','Windows.Globalization.winmd') | ForEach-Object { "/r:" + (Join-Path $wd $_) }
$fRefs = @('System.Runtime.dll','System.dll','System.Runtime.WindowsRuntime.dll') | ForEach-Object { "/r:" + (Join-Path $fw $_) }
$ocrArgsCsc = @('/nologo','/warnaserror','/target:library','/optimize+','/codepage:65001',"/out:$ocrDll") + $winmds + $fRefs + @($ocrCsFile)
$cscOut2 = & $csc @ocrArgsCsc 2>&1
if ($LASTEXITCODE -ne 0) { throw ("WcuOcrCs compile failed: " + ($cscOut2 -join '; ')) }

$bgCsFile = Join-Path $ScratchDir 'wcu_bg.cs'
$bgDll = Join-Path $ScratchDir 'wcu_bg.dll'
[IO.File]::WriteAllText($bgCsFile, [string]$bgCsAst.Value, [Text.Encoding]::UTF8)
$cscOut3 = & $csc /nologo /warnaserror /target:library /optimize+ /codepage:65001 "/out:$bgDll" $bgCsFile 2>&1
if ($LASTEXITCODE -ne 0) { throw ("BackgroundDesktop C# compile failed: " + ($cscOut3 -join '; ')) }

$clipCsPath = Join-Path (Split-Path $UiaPath -Parent) 'windows-clipboard.cs'
$clipDll = Join-Path $ScratchDir 'wcu_clip.dll'
$cscOut4 = & $csc /nologo /warnaserror /target:library /optimize+ /codepage:65001 "/out:$clipDll" /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Core.dll $clipCsPath 2>&1
if ($LASTEXITCODE -ne 0) { throw ("windows-clipboard.cs compile failed: " + ($cscOut4 -join '; ')) }

$tkCsPath = Join-Path (Split-Path $UiaPath -Parent) 'windows-takeover.cs'
$tkDll = Join-Path $ScratchDir 'wcu_tk.dll'
$cscOut5 = & $csc /nologo /warnaserror /target:library /optimize+ /codepage:65001 "/out:$tkDll" /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Web.Extensions.dll /r:System.Core.dll $tkCsPath 2>&1
if ($LASTEXITCODE -ne 0) { throw ("windows-takeover.cs compile failed: " + ($cscOut5 -join '; ')) }

# Inspect compiled native/clipboard/takeover assemblies in a clean child process
$refCheckCode = @(
  "Add-Type -Path '$nativeDll'",
  "Add-Type -Path '$clipDll'",
  "Add-Type -Path '$tkDll'",
  '$pkt = [WindowsComputerUseNative]::KeyChordPacket([string[]]@("ctrl","c"), 0)',
  'if ($pkt.Length -ne 4) { throw ("Expected 4 INPUT events for ctrl+c, got " + $pkt.Length) }',
  '$hkl = [WindowsComputerUseNative]::GetTargetKeyboardLayout([IntPtr]::Zero)',
  '$pkt2 = [WindowsComputerUseNative]::KeyChordPacket([string[]]@("a"), 0, $hkl)',
  'if ($pkt2.Length -ne 2) { throw ("Expected 2 INPUT events for a, got " + $pkt2.Length) }',
  '$seq = [WindowsComputerUseNative]::GetClipboardSequenceNumber()',
  'if ($null -eq ([WindowsComputerUseNative].GetMethod("ScreenToClientForWindow"))) { throw "Missing ScreenToClientForWindow" }',
  'if ($null -eq ([WcuInputHold].GetMethod("WatchdogTick", [System.Reflection.BindingFlags]"NonPublic,Static"))) { throw "Missing WcuInputHold.WatchdogTick" }',
  'if ($null -eq ([WcuClipboardLease].GetMethod("IsStillValidForPaste"))) { throw "Missing WcuClipboardLease.IsStillValidForPaste" }',
  'if ($null -eq ([WcuClipboardLease].GetProperty("PrePasteReadConfirmed"))) { throw "Missing WcuClipboardLease.PrePasteReadConfirmed" }',
  'foreach ($hiScale in @([float]3.0, [float]4.0)) {',
  '  $msz = [DshTakeover.Host]::ComputeProgressMinimumSize($hiScale)',
  '  $pz = [DshTakeover.Host]::ComputeProgressPauseZone($msz.Width, $hiScale)',
  '  $hr = [DshTakeover.Host]::ComputeProgressHeaderRect($msz.Width, $hiScale, $false)',
  '  $btnSpan = $msz.Width - $pz.Left',
  '  if ($btnSpan -ge ($msz.Width / 2)) { throw ("High-DPI buttons occupy >=50% at scale=" + $hiScale + ": btnSpan=" + $btnSpan + " minW=" + $msz.Width) }',
  '  if ($hr.Width -lt [int]($msz.Width * 0.5)) { throw ("High-DPI header too narrow at scale=" + $hiScale + ": headerW=" + $hr.Width + " minW=" + $msz.Width) }',
  '  if ($hr.Right -ge $pz.Left) { throw ("High-DPI header overlaps PauseZone at scale=" + $hiScale) }',
  '}',
  'Write-Output "NATIVE_REFLECT_OK"'
) -join [Environment]::NewLine
$refCheckPath = Join-Path $ScratchDir 'refcheck.ps1'
[IO.File]::WriteAllText($refCheckPath, $refCheckCode, [Text.Encoding]::UTF8)
$refOut = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $refCheckPath 2>&1
if ($LASTEXITCODE -ne 0 -or ($refOut -join '; ') -notmatch 'NATIVE_REFLECT_OK') {
  throw ("Compiled native C# reflection check failed: " + ($refOut -join '; '))
}

# --- 2.3 Deterministic Offline Mock Fixture for PowerShell Functions ---
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

namespace W11Fix {
  public struct Rect {
    public double X, Y, Width, Height;
    public bool IsEmpty { get { return Width <= 0 || Height <= 0; } }
  }
}

namespace W11Fix.Automation {
  public class ControlType {
    public string ProgrammaticName;
    public ControlType(string name) { ProgrammaticName = name; }
  }
  public class AutomationPattern {
    public string Name;
    public AutomationPattern(string name) { Name = name; }
  }
  public enum ExpandCollapseState { Collapsed, Expanded, PartiallyExpanded, LeafNode }
  public enum ScrollAmount { LargeDecrement, SmallDecrement, NoAmount, LargeIncrement, SmallIncrement }

  public class ElementNotEnabledException : Exception {
    public ElementNotEnabledException(string msg) : base(msg) {}
  }
  public class ElementNotAvailableException : Exception {
    public ElementNotAvailableException(string msg) : base(msg) {}
  }

  public class InvokePattern {
    public static readonly AutomationPattern Pattern = new AutomationPattern("InvokePattern");
    public Action OnInvoke;
    public void Invoke() { if (OnInvoke != null) OnInvoke(); }
  }
  public class TogglePattern {
    public static readonly AutomationPattern Pattern = new AutomationPattern("TogglePattern");
    public Action OnToggle;
    public void Toggle() { if (OnToggle != null) OnToggle(); }
  }
  public class SelectionItemPattern {
    public static readonly AutomationPattern Pattern = new AutomationPattern("SelectionItemPattern");
    public Action OnSelect;
    public void Select() { if (OnSelect != null) OnSelect(); }
  }
  public class ExpandCollapsePattern {
    public static readonly AutomationPattern Pattern = new AutomationPattern("ExpandCollapsePattern");
    public class StateInfo { public ExpandCollapseState ExpandCollapseState = ExpandCollapseState.Collapsed; }
    public StateInfo Current = new StateInfo();
    public Action OnExpand, OnCollapse;
    public void Expand() { if (OnExpand != null) OnExpand(); }
    public void Collapse() { if (OnCollapse != null) OnCollapse(); }
  }
  public class ScrollItemPattern {
    public static readonly AutomationPattern Pattern = new AutomationPattern("ScrollItemPattern");
    public Action OnScrollIntoView;
    public void ScrollIntoView() { if (OnScrollIntoView != null) OnScrollIntoView(); }
  }
  public class ScrollPattern {
    public static readonly AutomationPattern Pattern = new AutomationPattern("ScrollPattern");
    public class ScrollInfo {
      public bool VerticallyScrollable = true;
      public bool HorizontallyScrollable = false;
      public double HorizontalScrollPercent = 0;
      public double VerticalScrollPercent = 0;
    }
    public ScrollInfo Current = new ScrollInfo();
    public Action<ScrollAmount, ScrollAmount> OnScroll;
    public void Scroll(ScrollAmount h, ScrollAmount v) { if (OnScroll != null) OnScroll(h, v); }
  }

  public class ElementInfo {
    public string Name = "";
    public string ClassName = "";
    public string AutomationId = "";
    public ControlType ControlType = new ControlType("ControlType.Button");
    public int NativeWindowHandle = 0;
    public int ProcessId = 100;
    private bool _isEnabled = true;
    public bool ThrowOnIsEnabled = false;
    public bool IsEnabled {
      get {
        if (ThrowOnIsEnabled) throw new ElementNotAvailableException("Element gone");
        return _isEnabled;
      }
      set { _isEnabled = value; }
    }
    public bool IsPassword = false;
    public W11Fix.Rect BoundingRectangle = new W11Fix.Rect { X = 100, Y = 100, Width = 80, Height = 30 };
  }

  public class AutomationElement {
    public static AutomationElement RootElement = new AutomationElement(0);
    public static AutomationElement FocusedElement = null;
    public int[] RuntimeId;
    public ElementInfo Current = new ElementInfo();
    public AutomationElement Parent = null;
    public Dictionary<string, object> Patterns = new Dictionary<string, object>();
    public AutomationElement(int id) { RuntimeId = new int[] { 42, id }; }
    public int[] GetRuntimeId() { return RuntimeId; }
    public bool TryGetCurrentPattern(AutomationPattern p, out object pat) {
      return Patterns.TryGetValue(p.Name, out pat);
    }
  }

  public class TreeWalker {
    public static readonly TreeWalker RawViewWalker = new TreeWalker();
    public AutomationElement GetParent(AutomationElement el) { return el != null ? el.Parent : null; }
  }
  public static class Automation {
    public static bool Compare(AutomationElement a, AutomationElement b) { return object.ReferenceEquals(a, b); }
  }
}

public static class WindowsComputerUseNative {
  public struct POINT { public int x, y; }
  public struct RECT { public int left, top, right, bottom; }
  public const uint MOUSEEVENTF_WHEEL = 0x0800;
  public const uint MOUSEEVENTF_HWHEEL = 0x1000;
  public const uint WM_LBUTTONDOWN = 0x0201;
  public const uint WM_LBUTTONUP = 0x0202;
  public const uint WM_LBUTTONDBLCLK = 0x0203;
  public const uint WM_RBUTTONDOWN = 0x0204;
  public const uint WM_RBUTTONUP = 0x0205;
  public const uint WM_MBUTTONDOWN = 0x0207;
  public const uint WM_MBUTTONUP = 0x0208;
  public const int MK_LBUTTON = 1, MK_RBUTTON = 2, MK_MBUTTON = 16;

  public sealed class WinRec {
    public long Hwnd;
    public uint Pid;
    public string Title = "";
    public string ClassName = "";
    public bool Visible = true;
    public bool Enabled = true;
    public bool Iconic = false;
    public long Owner = 0;
    public int Style = 0;
  }

  public static Dictionary<long, WinRec> Wins = new Dictionary<long, WinRec>();
  public static Dictionary<long, long> RootOf = new Dictionary<long, long>();
  public static Dictionary<long, uint> UwpCorePids = new Dictionary<long, uint>();
  public static Dictionary<uint, List<long>> PopupsByPid = new Dictionary<uint, List<long>>();
  public static long Front = 0;
  public static long FocusedChild = 0;
  public static int GiveCalls = 0;
  public static int SendKeyChordCalls = 0;
  public static int MouseEventCalls = 0;
  public static int VirtualScreenCalls = 0;
  public static int[] VirtualScreenRect = new int[] { 0, 0, 1920, 1080 };
  public static uint ClipboardSeq = 100;
  public static int ScreenToClientForWindowCalls = 0;

  public static void Reset() {
    Wins.Clear(); RootOf.Clear(); UwpCorePids.Clear(); PopupsByPid.Clear();
    Front = 0; FocusedChild = 0; GiveCalls = 0; SendKeyChordCalls = 0;
    MouseEventCalls = 0; VirtualScreenCalls = 0; ClipboardSeq = 100;
    ScreenToClientForWindowCalls = 0;
  }

  public static bool IsWindow(IntPtr h) { return Wins.ContainsKey(h.ToInt64()); }
  public static bool IsWindowVisible(IntPtr h) { WinRec r; return Wins.TryGetValue(h.ToInt64(), out r) && r.Visible; }
  public static bool IsWindowEnabled(IntPtr h) { WinRec r; return Wins.TryGetValue(h.ToInt64(), out r) && r.Enabled; }
  public static bool IsIconic(IntPtr h) { WinRec r; return Wins.TryGetValue(h.ToInt64(), out r) && r.Iconic; }
  public static int GetWindowText(IntPtr h, StringBuilder sb, int cap) {
    WinRec r; if (Wins.TryGetValue(h.ToInt64(), out r)) { sb.Append(r.Title); return r.Title.Length; } return 0;
  }
  public static int GetClassName(IntPtr h, StringBuilder sb, int cap) {
    WinRec r; if (Wins.TryGetValue(h.ToInt64(), out r)) { sb.Append(r.ClassName); return r.ClassName.Length; } return 0;
  }
  public static uint GetWindowThreadProcessId(IntPtr h, out uint pid) {
    WinRec r; if (Wins.TryGetValue(h.ToInt64(), out r)) { pid = r.Pid; return 1; } pid = 0; return 0;
  }
  public static int GetWindowLong(IntPtr h, int idx) { WinRec r; return Wins.TryGetValue(h.ToInt64(), out r) ? r.Style : 0; }
  public static IntPtr GetAncestor(IntPtr h, uint f) {
    long v = h.ToInt64(); long root; return RootOf.TryGetValue(v, out root) ? new IntPtr(root) : h;
  }
  public static IntPtr GetWindow(IntPtr h, uint cmd) {
    WinRec r; return (cmd == 4 && Wins.TryGetValue(h.ToInt64(), out r)) ? new IntPtr(r.Owner) : IntPtr.Zero;
  }
  public static uint FindUwpCoreWindowPid(IntPtr h) {
    uint p; return UwpCorePids.TryGetValue(h.ToInt64(), out p) ? p : 0u;
  }
  public static IntPtr GetForegroundWindow() { return new IntPtr(Front); }
  public static IntPtr FocusedWindow(IntPtr h) { return FocusedChild != 0 ? new IntPtr(FocusedChild) : h; }
  public static bool GiveForeground(IntPtr h) { GiveCalls++; Front = h.ToInt64(); return true; }
  public static bool GetCursorPos(out POINT p) { p = new POINT { x = 10, y = 10 }; return true; }
  public static bool SetCursorPos(int x, int y) { return true; }
  public static IntPtr WindowFromPoint(POINT p) { return new IntPtr(Front); }
  public static bool InMenuMode(IntPtr h) { return false; }
  public static bool RequestPaint(IntPtr h) { return false; }
  public static bool PaintPending(IntPtr h) { return false; }
  public static IntPtr FindModalBlocker(IntPtr h) { return IntPtr.Zero; }
  public static IntPtr[] TopLevelWindows() {
    var list = new List<IntPtr>();
    foreach (var kv in Wins) if (!RootOf.ContainsKey(kv.Key)) list.Add(new IntPtr(kv.Key));
    return list.ToArray();
  }
  public static long[] VisiblePopups(uint pid) {
    List<long> list;
    return PopupsByPid.TryGetValue(pid, out list) ? list.ToArray() : new long[0];
  }
  public static IntPtr SendMessageTimeout(IntPtr h, uint m, UIntPtr w, IntPtr l, uint f, uint t, out UIntPtr r) { r = UIntPtr.Zero; return new IntPtr(1); }
  public static bool SendKeyChord(string[] keys) { SendKeyChordCalls++; return true; }
  public static uint SendMouseEvent(int dx, int dy, uint flags, int data) { MouseEventCalls++; return 1; }
  public static uint GetClipboardSequenceNumber() { return ClipboardSeq; }
  public static int[] GetVirtualScreen() { VirtualScreenCalls++; return VirtualScreenRect; }
  public static bool ScreenToClientForWindow(IntPtr h, int sx, int sy, out int cx, out int cy) {
    ScreenToClientForWindowCalls++; cx = sx - 10; cy = sy - 20; return true;
  }
  public static bool ScreenToClient(IntPtr h, ref POINT pt) { pt.x -= 10; pt.y -= 20; return true; }
  public static IntPtr MakeLParam(int x, int y) { return new IntPtr((long)(uint)(((y & 0xFFFF) << 16) | (x & 0xFFFF))); }
  public static bool PostMessageW(IntPtr h, uint m, IntPtr w, IntPtr l) { return true; }
  public static int GetWindowCloakState(IntPtr h) { return 0; }
  public static bool IsZeroAlphaLayered(IntPtr h) { return false; }
  public static bool GetWindowRect(IntPtr h, out RECT r) { r = new RECT { left = 0, top = 0, right = 800, bottom = 600 }; return true; }
}

public static class WcuInputHold {
  public const string GuardNote = "This window stays in front for now; if the user types before your next step, the foreground goes back to their window first.";
  public static int SnapshotCalls = 0;
  public static int BeginCalls = 0;
  public static int EndCalls = 0;
  public static int ArmGuardCalls = 0;
  public static bool BeginResult = true;
  public static bool ArmGuardResult = true;
  public static int MockState = 0;
  public static List<string> Trace = new List<string>();
  public static void Reset() {
    SnapshotCalls = 0; BeginCalls = 0; EndCalls = 0; ArmGuardCalls = 0;
    BeginResult = true; ArmGuardResult = true; MockState = 0; Trace.Clear();
  }
  public static void Snapshot() { SnapshotCalls++; Trace.Add("Snapshot"); }
  public static bool Begin(long h) { BeginCalls++; Trace.Add("Begin"); if (BeginResult) MockState = 1; return BeginResult; }
  public static bool WaitForRelease(int ms) { return true; }
  public static string End(long[] wins) { EndCalls++; Trace.Add("End"); MockState = 0; return null; }
  public static bool ArmGuard(long[] wins, long[] pids) {
    ArmGuardCalls++; Trace.Add("ArmGuard:" + MockState);
    if (!ArmGuardResult || MockState == 1) return false;
    MockState = 2;
    return true;
  }
  public static int CurrentState() { return MockState; }
  public static bool Disarm() { MockState = 0; Trace.Add("Disarm"); return true; }
  public static string TakeNotice() { return null; }
}

public sealed class MockClipboardLease : IDisposable {
  public bool IsCompleted { get; set; }
  public uint LeaseSequenceNumber { get; set; }
  public bool NativePasteCompleted { get; set; }
  public bool AnonymousRendered { get; set; }
  public bool PrePasteAuthorizedRendered { get; set; }
  public bool Restored { get; set; }
  public bool RestorationFailed { get; set; }
  public long RequestWindow { get; set; }
  public uint RequestProcessId { get; set; }
  public bool TryPasteNative(IntPtr target) { return false; }
  public void MarkPasteDispatching(IntPtr target) { }
  public void MarkPasteSent(IntPtr target) { }
  public bool Complete(int ms) { IsCompleted = true; return true; }
  public void Dispose() { }
}

public sealed class MockSyncClipboardLease : IDisposable {
  public bool IsCompleted { get; set; }
  public uint LeaseSequenceNumber { get; set; }
  public bool ValidForPaste { get; set; }
  public bool CompleteResult { get; set; }
  public bool NativePasteCompleted { get; set; }
  public bool AnonymousRendered { get; set; }
  public bool PrePasteAuthorizedRendered { get; set; }
  public bool PrePasteReadConfirmed { get; set; }
  public bool Restored { get; set; }
  public bool RestorationFailed { get; set; }
  public long RequestWindow { get; set; }
  public uint RequestProcessId { get; set; }
  public bool IsStillValidForPaste() { return ValidForPaste; }
  public bool TryPasteNative(IntPtr target) { return false; }
  public void MarkPasteDispatching(IntPtr target) { }
  public void MarkPasteSent(IntPtr target) { }
  public bool Complete(int ms) { IsCompleted = true; return CompleteResult; }
  public void Dispose() { }
}
'@

function Load-Func([string]$Name) {
  $fn = $uiaAst.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $Name }, $true)
  if ($null -eq $fn) { throw "Missing function $Name in windows-uia.ps1" }
  $txt = $fn.Extent.Text.Replace('System.Windows.Automation', 'W11Fix.Automation')
  $txt = [regex]::Replace($txt, '^\s*function\s+' + [regex]::Escape($Name) + '\b', "function script:$Name")
  . ([scriptblock]::Create($txt))
}

foreach ($fnName in @(
  'Get-Prop','Invoke-Safe','Convert-Rect','Get-ControlTypeName','Remove-BenignBidiMarks',
  'Resolve-CanonicalUwpHostHwnd','Get-WindowProcessId','Get-RootWindow','Test-IsShellChromeWindow',
  'Test-InputWindow','Test-SameWindowFamily','Get-ElementWindow','Get-WorkWindow','Set-WorkWindow',
  'Start-Input','Stop-InputHold','Complete-BorrowedInput','Complete-Input','Post-BackgroundClick',
  'Get-OcrWordBounds','Find-OcrWordRun','Get-ElementClickableRect','Get-PointFromArgs',
  'Type-Text','Test-IsRecoverableUiaPatternError','Invoke-BoundedUiaPatternCall',
  'Invoke-ElementPattern','Invoke-UiaPattern','Invoke-ElementScroll','Expand-DragPath',
  'Invoke-DrawBitmapAnnotations','Invoke-Action'
)) {
  Load-Func $fnName
}

function Assert-Eq($Actual, $Expected, [string]$Msg) {
  if ($Actual -ne $Expected) { throw "$Msg : expected='$Expected' actual='$Actual'" }
}
function Test-Failsafe { param([switch]$Corner) return $true }
function Has-WindowTarget { param($Obj) return ($null -ne (Get-Prop $Obj 'nativeWindowHandle' $null)) -or (-not [string]::IsNullOrWhiteSpace([string](Get-Prop $Obj 'windowTitle' ''))) -or ($null -ne (Get-Prop $Obj 'processId' $null)) }
function Assert-InputProcess { param($PidVal) }
function Assert-NativeInputTarget { param($Hwnd) }
function Assert-NotModalBlocked { param($Hwnd) }
function Assert-InputAllowed { param($What) }
function Add-BackgroundReport { param($Result) }
function Invoke-NativeButton { param($El) return $null }
function Invoke-Guarded { param([scriptblock]$Call, $Element, [long]$Hwnd = 0) return (& $Call) }
function Confirm-ElementPoint { param($Pt) }
function Confirm-VisualPoint { param($In, $Pt, $Fg) }
function Assert-PointOnTarget { param($X, $Y, $Hwnd, $State) }
function Set-WindowForeground { param($El) [WindowsComputerUseNative]::Front = [int64]$El.nativeWindowHandle; return $true }
function Enter-DesktopInput { param([switch]$Skip) return $null }
function Exit-DesktopInput { param($Lease) }
function Get-ButtonFlags { param($Button) return @(2, 4) }
function Get-ObservationWindow { param($In, $Scope = 'active_window') return [pscustomobject]@{ nativeWindowHandle = [int64](Get-Prop $In 'nativeWindowHandle' 3200); processId = 320 } }
function Move-ToPoint { param([int]$X, [int]$Y, [switch]$DragWaypoint) }
$script:ClickAtCalls = 0
function Click-At { param([int]$X, [int]$Y, [string]$Button='left', [int]$Count=1, $State=$null, $Modifiers=@()) $script:ClickAtCalls++ }

$results = [ordered]@{}

# ============================================================================
# TEST A (Item 2 — B15 P0-3): Dual Calculator UWP Isolation + Canonicalizer
# ============================================================================
[WindowsComputerUseNative]::Reset()
$fA = New-Object WindowsComputerUseNative+WinRec; $fA.Hwnd = 11000; $fA.Pid = 1200; $fA.ClassName = 'ApplicationFrameWindow'; $fA.Title = 'Calculator 1'
$cA = New-Object WindowsComputerUseNative+WinRec; $cA.Hwnd = 11001; $cA.Pid = 5000; $cA.ClassName = 'Windows.UI.Core.CoreWindow'; $cA.Style = 0x40000000
$fB = New-Object WindowsComputerUseNative+WinRec; $fB.Hwnd = 22000; $fB.Pid = 1200; $fB.ClassName = 'ApplicationFrameWindow'; $fB.Title = 'Calculator 2'
$cB = New-Object WindowsComputerUseNative+WinRec; $cB.Hwnd = 22001; $cB.Pid = 5000; $cB.ClassName = 'Windows.UI.Core.CoreWindow'; $cB.Style = 0x40000000
$uSib = New-Object WindowsComputerUseNative+WinRec; $uSib.Hwnd = 271999; $uSib.Pid = 5000; $uSib.ClassName = 'OtherTopLevel'
[WindowsComputerUseNative]::Wins[11000] = $fA; [WindowsComputerUseNative]::Wins[11001] = $cA
[WindowsComputerUseNative]::Wins[22000] = $fB; [WindowsComputerUseNative]::Wins[22001] = $cB
[WindowsComputerUseNative]::Wins[271999] = $uSib
[WindowsComputerUseNative]::RootOf[11001] = 11000
[WindowsComputerUseNative]::RootOf[22001] = 22000
[WindowsComputerUseNative]::UwpCorePids[11000] = [uint32]5000
[WindowsComputerUseNative]::UwpCorePids[22000] = [uint32]5000

Assert-Eq (Resolve-CanonicalUwpHostHwnd -Hwnd 11001) 11000 'CoreA canonicalizes to FrameA'
Assert-Eq (Resolve-CanonicalUwpHostHwnd -Hwnd 22001) 22000 'CoreB canonicalizes to FrameB'
Assert-Eq (Test-SameWindowFamily -ElementHwnd 11001 -TargetHwnd 11000) $true 'CoreA belongs to FrameA'
Assert-Eq (Test-SameWindowFamily -ElementHwnd 11000 -TargetHwnd 11001) $true 'FrameA belongs to CoreA'
Assert-Eq (Test-SameWindowFamily -ElementHwnd 22001 -TargetHwnd 22000) $true 'CoreB belongs to FrameB'
# CRITICAL SECURITY ISOLATION: same CoreWindow PID 5000, different ApplicationFrameWindow frames
Assert-Eq (Test-SameWindowFamily -ElementHwnd 11001 -TargetHwnd 22000) $false 'CoreA MUST NOT match FrameB'
Assert-Eq (Test-SameWindowFamily -ElementHwnd 22001 -TargetHwnd 11000) $false 'CoreB MUST NOT match FrameA'
Assert-Eq (Test-SameWindowFamily -ElementHwnd 11001 -TargetHwnd 22001) $false 'CoreA MUST NOT match CoreB'
Assert-Eq (Test-SameWindowFamily -ElementHwnd 11000 -TargetHwnd 22000) $false 'FrameA MUST NOT match FrameB'
Assert-Eq (Test-SameWindowFamily -ElementHwnd 271999 -TargetHwnd 11000) $false 'Unowned same-PID sibling MUST NOT bypass isolation via bare FindUwpCoreWindowPid'

# R3 P1-3: Multi-UWP same-PID XAML popup isolation (must require GW_OWNER chain to target Frame/CoreWindow)
$popA = New-Object WindowsComputerUseNative+WinRec; $popA.Hwnd = 11099; $popA.Pid = 5000; $popA.ClassName = 'Xaml_WindowedPopupClass'; $popA.Owner = 11001; $popA.Style = -2147483648
$popOrphan = New-Object WindowsComputerUseNative+WinRec; $popOrphan.Hwnd = 55099; $popOrphan.Pid = 5000; $popOrphan.ClassName = 'Xaml_WindowedPopupClass'; $popOrphan.Owner = 0; $popOrphan.Style = -2147483648
$popWsB = New-Object WindowsComputerUseNative+WinRec; $popWsB.Hwnd = 55100; $popWsB.Pid = 5000; $popWsB.ClassName = 'CustomUwpPopup'; $popWsB.Owner = 22000; $popWsB.Style = -2147483648
[WindowsComputerUseNative]::Wins[11099] = $popA
[WindowsComputerUseNative]::Wins[55099] = $popOrphan
[WindowsComputerUseNative]::Wins[55100] = $popWsB
$pList5000 = New-Object 'System.Collections.Generic.List[long]'
$pList5000.Add(11099); $pList5000.Add(55099); $pList5000.Add(55100)
[WindowsComputerUseNative]::PopupsByPid[[uint32]5000] = $pList5000
Assert-Eq (Test-SameWindowFamily -ElementHwnd 11099 -TargetHwnd 11000) $true 'PopupA owned by CoreA reaches FrameA via canonical GW_OWNER'
Assert-Eq (Test-SameWindowFamily -ElementHwnd 11099 -TargetHwnd 11001) $true 'PopupA owned by CoreA matches CoreA'
Assert-Eq (Test-SameWindowFamily -ElementHwnd 11099 -TargetHwnd 22000) $false 'PopupA MUST NOT cross-match FrameB'
Assert-Eq (Test-SameWindowFamily -ElementHwnd 11099 -TargetHwnd 22001) $false 'PopupA MUST NOT cross-match CoreB via bare PID + VisiblePopups'
Assert-Eq (Test-SameWindowFamily -ElementHwnd 55099 -TargetHwnd 11001) $false 'Orphan XAML popup (GW_OWNER=0) MUST NOT match CoreA via VisiblePopups'
Assert-Eq (Test-SameWindowFamily -ElementHwnd 55099 -TargetHwnd 22001) $false 'Orphan XAML popup (GW_OWNER=0) MUST NOT match CoreB via VisiblePopups'
Assert-Eq (Test-SameWindowFamily -ElementHwnd 55100 -TargetHwnd 22000) $true 'WS_POPUP owned by FrameB matches FrameB'
Assert-Eq (Test-SameWindowFamily -ElementHwnd 55100 -TargetHwnd 22001) $true 'WS_POPUP owned by FrameB matches CoreB'
Assert-Eq (Test-SameWindowFamily -ElementHwnd 55100 -TargetHwnd 11001) $false 'WS_POPUP owned by FrameB MUST NOT cross-match CoreA'
$results.uwpDualCalcIsolation = $true

# ============================================================================
# TEST B (Item 1 — Codex P1-1 + R3 P2-3): batch_window_probe live rootHwnd & root-aware foreground/modal
# ============================================================================
[WindowsComputerUseNative]::Front = 11000
$probeRes = Invoke-Action 'batch_window_probe' ([pscustomobject]@{ nativeWindowHandle = 11001 })
Assert-Eq $probeRes.target.alive $true 'batch_window_probe alive'
Assert-Eq $probeRes.target.hwnd 11001 'batch_window_probe target hwnd'
Assert-Eq $probeRes.target.rootHwnd 11000 'batch_window_probe live rootHwnd resolves CoreWindow -> ApplicationFrameWindow'
Assert-Eq $probeRes.target.isForeground $true 'batch_window_probe treats CoreWindow as foreground when its canonical rootHwnd (FrameA) is foreground'

# R3 P2-3: modal dialog owned by canonical rootHwnd (FrameA 11000) is detected when probing child CoreA (11001)
$fA.Enabled = $false
$dlgRootOwned = New-Object WindowsComputerUseNative+WinRec; $dlgRootOwned.Hwnd = 11900; $dlgRootOwned.Pid = 1200; $dlgRootOwned.ClassName = '#32770'; $dlgRootOwned.Title = 'Save As'; $dlgRootOwned.Owner = 11000; $dlgRootOwned.Enabled = $true
[WindowsComputerUseNative]::Wins[11900] = $dlgRootOwned
$probeModal = Invoke-Action 'batch_window_probe' ([pscustomobject]@{ nativeWindowHandle = 11001 })
if ($null -eq $probeModal.modalDialog) { throw 'batch_window_probe must detect modal dialog owned by canonical rootHwnd' }
Assert-Eq $probeModal.modalDialog.hwnd 11900 'batch_window_probe modalDialog hwnd matches root-owned dialog'
[void][WindowsComputerUseNative]::Wins.Remove(11900)
$fA.Enabled = $true

$probeDead = Invoke-Action 'batch_window_probe' ([pscustomobject]@{ nativeWindowHandle = 99999 })
Assert-Eq $probeDead.target.alive $false 'dead hwnd alive=false'
Assert-Eq $probeDead.target.rootHwnd 0 'dead hwnd rootHwnd=0'
$results.batchWindowProbeRootHwnd = $true

# ============================================================================
# TEST C (Item 3 — B09 P0 + R3 P0-1): Edit/Document skip + strict UIA allowlist + no cross-pattern chaining + fallbackClick:false
# ============================================================================
$comEFail = New-Object System.Runtime.InteropServices.COMException ('Unspecified error', -2147467259)
Assert-Eq (Test-IsRecoverableUiaPatternError -ErrorRecord $comEFail) $true 'COM E_FAIL (0x80004005) is recoverable'
$comNotImpl = New-Object System.Runtime.InteropServices.COMException ('Not implemented', -2147467263)
Assert-Eq (Test-IsRecoverableUiaPatternError -ErrorRecord $comNotImpl) $true 'COM E_NOTIMPL is recoverable'
$comNotSup = New-Object System.Runtime.InteropServices.COMException ('Unsupported', -2147220988)
Assert-Eq (Test-IsRecoverableUiaPatternError -ErrorRecord $comNotSup) $true 'COM UIA_E_NOTSUPPORTED (0x80040204) is recoverable'
Assert-Eq (Test-IsRecoverableUiaPatternError -ErrorRecord ([NotSupportedException]::new('not supported'))) $true 'NotSupportedException is recoverable'
# R3 P0-1 hard denies
Assert-Eq (Test-IsRecoverableUiaPatternError -ErrorRecord (New-Object System.Runtime.InteropServices.COMException ('Element gone', -2147220991))) $false '0x80040201 UIA_E_ELEMENTNOTAVAILABLE MUST be hard-denied'
Assert-Eq (Test-IsRecoverableUiaPatternError -ErrorRecord (New-Object System.Runtime.InteropServices.COMException ('Not enabled', -2147220992))) $false '0x80040200 UIA_E_ELEMENTNOTENABLED MUST be hard-denied'
Assert-Eq (Test-IsRecoverableUiaPatternError -ErrorRecord (New-Object System.Runtime.InteropServices.COMException ('Access denied', -2147024891))) $false '0x80070005 E_ACCESSDENIED MUST be hard-denied'
Assert-Eq (Test-IsRecoverableUiaPatternError -ErrorRecord (New-Object System.Runtime.InteropServices.COMException ('RPC unavailable', -2147023174))) $false 'Wildcard unknown COMException MUST NOT be recoverable'
Assert-Eq (Test-IsRecoverableUiaPatternError -ErrorRecord ([W11Fix.Automation.ElementNotAvailableException]::new('gone'))) $false 'ElementNotAvailableException MUST be hard-denied'
Assert-Eq (Test-IsRecoverableUiaPatternError -ErrorRecord ([UnauthorizedAccessException]::new('denied'))) $false 'UnauthorizedAccessException MUST be hard-denied'
Assert-Eq (Test-IsRecoverableUiaPatternError -ErrorRecord ([InvalidOperationException]::new('generic op'))) $false 'InvalidOperationException (0x80131509) without verified live element MUST NOT be recoverable'
$elLiveCheck = New-Object W11Fix.Automation.AutomationElement 198
$elLiveCheck.Current.IsEnabled = $true
Assert-Eq (Test-IsRecoverableUiaPatternError -ErrorRecord ([InvalidOperationException]::new('pattern invalid op')) -Element $elLiveCheck) $true '0x80131509 on verified live & enabled element IS recoverable'
$elDeadCheck = New-Object W11Fix.Automation.AutomationElement 199
$elDeadCheck.Current.ThrowOnIsEnabled = $true
Assert-Eq (Test-IsRecoverableUiaPatternError -ErrorRecord $comEFail -Element $elDeadCheck) $false 'Dead element whose IsEnabled throws MUST fail-closed even for E_FAIL'
Assert-Eq (Test-IsRecoverableUiaPatternError -ErrorRecord ([InvalidOperationException]::new('pattern invalid op')) -Element $elDeadCheck) $false 'Dead element whose IsEnabled throws MUST fail-closed for 0x80131509'
Assert-Eq (Test-IsRecoverableUiaPatternError -ErrorRecord ([Exception]::new('WCU_TARGET_UNRESPONSIVE: hung'))) $false 'Hung error is fail-closed'
Assert-Eq (Test-IsRecoverableUiaPatternError -ErrorRecord ([Exception]::new('WCU_TARGET_MODAL_BLOCKED: modal'))) $false 'Modal error is fail-closed'
Assert-Eq (Test-IsRecoverableUiaPatternError -ErrorRecord ([Exception]::new('ELEVATED_TARGET_DENIED: uipi'))) $false 'Security error is fail-closed'
Assert-Eq (Test-IsRecoverableUiaPatternError -ErrorRecord ([W11Fix.Automation.ElementNotEnabledException]::new('disabled'))) $false 'Disabled error is fail-closed'

$script:MockResolveMap = @{}
function Resolve-Element { param([string]$ElementId, $InputObject = $null) return $script:MockResolveMap[$ElementId] }

# 1) click auto on Edit with broken InvokePattern skips InvokePattern completely
$editInvokeCalls = 0
$elEdit = New-Object W11Fix.Automation.AutomationElement 101
$elEdit.Current.ControlType = New-Object W11Fix.Automation.ControlType 'ControlType.Edit'
$elEdit.Current.NativeWindowHandle = 11000
$invPatEdit = New-Object W11Fix.Automation.InvokePattern
$invPatEdit.OnInvoke = { $script:editInvokeCalls++ ; throw $comEFail }
$elEdit.Patterns['InvokePattern'] = $invPatEdit
$script:MockResolveMap['uia:rt:42-101'] = $elEdit
$script:ClickAtCalls = 0
[WindowsComputerUseNative]::Front = 11000
$clickEditRes = Invoke-Action 'click' ([pscustomobject]@{ elementId = 'uia:rt:42-101'; dispatch = 'auto' })
Assert-Eq $editInvokeCalls 0 'click auto on Edit MUST skip InvokePattern'
Assert-Eq $script:ClickAtCalls 1 'click auto on Edit falls directly to SendInput click'
Assert-Eq $clickEditRes.method 'sendinput' 'click auto on Edit method=sendinput'
if ([string]$clickEditRes.fallback -notmatch 'skipped_pattern_for_edit') { throw "Expected skipped_pattern_for_edit fallback, got $($clickEditRes.fallback)" }

# 2) click auto on Button whose InvokePattern throws COM E_FAIL degrades to SendInput with fallback tag
$elBtnFail = New-Object W11Fix.Automation.AutomationElement 102
$elBtnFail.Current.ControlType = New-Object W11Fix.Automation.ControlType 'ControlType.Button'
$elBtnFail.Current.NativeWindowHandle = 11000
$invPatFail = New-Object W11Fix.Automation.InvokePattern
$invPatFail.OnInvoke = { throw (New-Object System.Runtime.InteropServices.COMException ('E_FAIL', -2147467259)) }
$elBtnFail.Patterns['InvokePattern'] = $invPatFail
$script:MockResolveMap['uia:rt:42-102'] = $elBtnFail
$script:ClickAtCalls = 0
$clickBtnRes = Invoke-Action 'click' ([pscustomobject]@{ elementId = 'uia:rt:42-102'; dispatch = 'auto' })
Assert-Eq $script:ClickAtCalls 1 'click Button E_FAIL degrades to SendInput'
Assert-Eq $clickBtnRes.method 'sendinput' 'click Button E_FAIL method=sendinput'
if ([string]$clickBtnRes.fallback -notmatch 'pattern_error_fallback') { throw "Expected pattern_error_fallback, got $($clickBtnRes.fallback)" }

# 3) click auto on Button throwing WCU_TARGET_MODAL_BLOCKED fails closed (0 SendInput clicks)
$elBtnModal = New-Object W11Fix.Automation.AutomationElement 103
$elBtnModal.Current.ControlType = New-Object W11Fix.Automation.ControlType 'ControlType.Button'
$elBtnModal.Current.NativeWindowHandle = 11000
$invPatModal = New-Object W11Fix.Automation.InvokePattern
$invPatModal.OnInvoke = { throw 'WCU_TARGET_MODAL_BLOCKED: modal dialog active' }
$elBtnModal.Patterns['InvokePattern'] = $invPatModal
$script:MockResolveMap['uia:rt:42-103'] = $elBtnModal
$script:ClickAtCalls = 0
$modalRethrew = $false
try { [void](Invoke-Action 'click' ([pscustomobject]@{ elementId = 'uia:rt:42-103'; dispatch = 'auto' })) }
catch { if ($_.Exception.Message -match 'WCU_TARGET_MODAL_BLOCKED') { $modalRethrew = $true } else { throw } }
Assert-Eq $modalRethrew $true 'Modal block error MUST fail-closed and rethrow'
Assert-Eq $script:ClickAtCalls 0 'Modal block error MUST NOT fall back to SendInput'

# 4) scroll on element whose ScrollPattern throws COM E_FAIL degrades to SendInput wheel
$elScrFail = New-Object W11Fix.Automation.AutomationElement 104
$elScrFail.Current.ControlType = New-Object W11Fix.Automation.ControlType 'ControlType.Pane'
$elScrFail.Current.NativeWindowHandle = 11000
$scrPatFail = New-Object W11Fix.Automation.ScrollPattern
$scrPatFail.OnScroll = { param($h,$v) throw (New-Object System.Runtime.InteropServices.COMException ('E_FAIL', -2147467259)) }
$elScrFail.Patterns['ScrollPattern'] = $scrPatFail
$script:MockResolveMap['uia:rt:42-104'] = $elScrFail
[WindowsComputerUseNative]::MouseEventCalls = 0
$scrRes = Invoke-Action 'scroll' ([pscustomobject]@{ elementId = 'uia:rt:42-104'; deltaY = 120 })
Assert-Eq ([WindowsComputerUseNative]::MouseEventCalls) 1 'scroll ScrollPattern E_FAIL degrades to SendInput wheel'
Assert-Eq $scrRes.method 'sendinput' 'scroll fallback method=sendinput'
if ([string]$scrRes.fallback -notmatch 'pattern_error_fallback') { throw "Expected scroll fallback note, got $($scrRes.fallback)" }

# 5) invoke on Button with COM E_FAIL degrades to ClickFallback
$script:ClickAtCalls = 0
$invRes = Invoke-Action 'invoke' ([pscustomobject]@{ elementId = 'uia:rt:42-102'; fallbackClick = $true })
Assert-Eq $invRes.method 'ClickFallback' 'invoke E_FAIL degrades to ClickFallback'
if ([string]$invRes.fallback -notmatch 'pattern_error_fallback') { throw "Expected invoke fallback note, got $($invRes.fallback)" }

# 6) R3 P0-1: Invoke-UiaPattern MUST NOT chain to Toggle/SelectionItem after InvokePattern fails
$toggleChainCalls = 0
$elDualPat = New-Object W11Fix.Automation.AutomationElement 105
$elDualPat.Current.ControlType = New-Object W11Fix.Automation.ControlType 'ControlType.Button'
$elDualPat.Current.NativeWindowHandle = 11000
$invPatDual = New-Object W11Fix.Automation.InvokePattern
$invPatDual.OnInvoke = { throw (New-Object System.Runtime.InteropServices.COMException ('E_FAIL_REAL_REASON', -2147467259)) }
$togPatDual = New-Object W11Fix.Automation.TogglePattern
$togPatDual.OnToggle = { $script:toggleChainCalls++ }
$elDualPat.Patterns['InvokePattern'] = $invPatDual
$elDualPat.Patterns['TogglePattern'] = $togPatDual
$script:MockResolveMap['uia:rt:42-105'] = $elDualPat
$dualRes = Invoke-UiaPattern -Element $elDualPat -Hwnd 11000
Assert-Eq ($null -eq $dualRes) $true 'Invoke-UiaPattern returns null after recoverable InvokePattern error'
Assert-Eq $toggleChainCalls 0 'Invoke-UiaPattern MUST NOT cross-chain into TogglePattern after InvokePattern fails'

# 7) R3 P0-1: invoke with fallbackClick:false MUST rethrow real pattern error (never swallow into no supported pattern)
$realErrRethrew = $false
try { [void](Invoke-Action 'invoke' ([pscustomobject]@{ elementId = 'uia:rt:42-105'; fallbackClick = $false })) }
catch {
  if ($_.Exception.Message -match 'E_FAIL_REAL_REASON') { $realErrRethrew = $true }
  else { throw "Expected real pattern error E_FAIL_REAL_REASON, got: $($_.Exception.Message)" }
}
Assert-Eq $realErrRethrew $true 'invoke fallbackClick:false must rethrow real pattern error'
Assert-Eq $toggleChainCalls 0 'invoke fallbackClick:false must not invoke TogglePattern'

# 8) invoke with fallbackClick:false on truly patternless element still reports no supported invokable pattern
$elNoPat = New-Object W11Fix.Automation.AutomationElement 106
$elNoPat.Current.NativeWindowHandle = 11000
$script:MockResolveMap['uia:rt:42-106'] = $elNoPat
$noPatThrew = $false
try { [void](Invoke-Action 'invoke' ([pscustomobject]@{ elementId = 'uia:rt:42-106'; fallbackClick = $false })) }
catch { if ($_.Exception.Message -match 'no supported invokable pattern') { $noPatThrew = $true } else { throw } }
Assert-Eq $noPatThrew $true 'Truly patternless element with fallbackClick:false throws no supported invokable pattern'
$results.uiaPatternFallback = $true

# ============================================================================
# TEST D (Item 4 — B09 P0): Recursive Invoke-Action -Internal preserves flags
# ============================================================================
$script:WcuLowDisruption = $true
$script:WcuHostCompact = $true
$script:WcuCornerFailsafe = $true
$script:WcuQuiet = $true
$script:WcuHolding = $true
$null = Invoke-Action 'wait' ([pscustomobject]@{ milliseconds = 1 }) -Internal
Assert-Eq $script:WcuLowDisruption $true 'Internal Invoke-Action preserves WcuLowDisruption'
Assert-Eq $script:WcuHostCompact $true 'Internal Invoke-Action preserves WcuHostCompact'
Assert-Eq $script:WcuCornerFailsafe $true 'Internal Invoke-Action preserves WcuCornerFailsafe'
Assert-Eq $script:WcuQuiet $true 'Internal Invoke-Action preserves WcuQuiet'
Assert-Eq $script:WcuHolding $true 'Internal Invoke-Action preserves WcuHolding'
$script:WcuHolding = $false
$results.recursiveFlagPreservation = $true

# ============================================================================
# TEST E (Item 5 — B09 P0): Type-Text CLIPBOARD_LEASE_LOST fail-closed
# ============================================================================
$script:MockLease = $null
function Begin-ClipboardLease { param([string]$Text, [bool]$RestoreClipboard = $true) return $script:MockLease }
$script:MockLease = New-Object MockClipboardLease
$script:MockLease.IsCompleted = $true
$script:MockLease.LeaseSequenceNumber = [uint32]100
[WindowsComputerUseNative]::SendKeyChordCalls = 0
$leaseLostThrew = $false
try { Type-Text -Text 'hello' -RestoreClipboard $true }
catch { if ($_.Exception.Message -match 'CLIPBOARD_LEASE_LOST') { $leaseLostThrew = $true } else { throw } }
Assert-Eq $leaseLostThrew $true 'Preempted lease (IsCompleted=true) throws CLIPBOARD_LEASE_LOST'
Assert-Eq ([WindowsComputerUseNative]::SendKeyChordCalls) 0 'Preempted lease sends 0 Ctrl+V chords'

$script:MockLease = New-Object MockClipboardLease
$script:MockLease.IsCompleted = $false
$script:MockLease.LeaseSequenceNumber = [uint32]100
[WindowsComputerUseNative]::ClipboardSeq = [uint32]105
[WindowsComputerUseNative]::SendKeyChordCalls = 0
$seqLostThrew = $false
try { Type-Text -Text 'hello' -RestoreClipboard $true }
catch { if ($_.Exception.Message -match 'CLIPBOARD_LEASE_LOST') { $seqLostThrew = $true } else { throw } }
Assert-Eq $seqLostThrew $true 'Changed clipboard sequence throws CLIPBOARD_LEASE_LOST'
Assert-Eq ([WindowsComputerUseNative]::SendKeyChordCalls) 0 'Changed clipboard sequence sends 0 Ctrl+V chords'

# R3 P1-1: Synchronized IsStillValidForPaste avoids false CLIPBOARD_LEASE_LOST on valid pre-paste render
$script:MockLease = New-Object MockSyncClipboardLease
$script:MockLease.IsCompleted = $false
$script:MockLease.LeaseSequenceNumber = [uint32]100
$script:MockLease.ValidForPaste = $true
$script:MockLease.CompleteResult = $true
$script:MockLease.PrePasteAuthorizedRendered = $true
$script:MockLease.PrePasteReadConfirmed = $true
[WindowsComputerUseNative]::ClipboardSeq = [uint32]101
[WindowsComputerUseNative]::SendKeyChordCalls = 0
Type-Text -Text 'hello' -RestoreClipboard $true
Assert-Eq ([WindowsComputerUseNative]::SendKeyChordCalls) 1 'Valid synchronized IsStillValidForPaste proceeds to Ctrl+V even when sequence advanced during Render()'
Assert-Eq $script:LastPasteTextRendered $true 'Confirmed pre-paste read sets LastPasteTextRendered=true'

# R3 P1-1: Unconfirmed PrePasteAuthorizedRendered (sequence mismatch -> Complete=false, PrePasteReadConfirmed=false) MUST NOT set LastPasteTextRendered=true
$script:MockLease = New-Object MockSyncClipboardLease
$script:MockLease.IsCompleted = $false
$script:MockLease.LeaseSequenceNumber = [uint32]101
$script:MockLease.ValidForPaste = $true
$script:MockLease.CompleteResult = $false
$script:MockLease.PrePasteAuthorizedRendered = $true
$script:MockLease.PrePasteReadConfirmed = $false
[WindowsComputerUseNative]::SendKeyChordCalls = 0
Type-Text -Text 'hello' -RestoreClipboard $true
Assert-Eq $script:LastPasteTextRendered $false 'Unconfirmed PrePasteAuthorizedRendered MUST NOT falsely set LastPasteTextRendered=true'

# R3 P1-1: IsStillValidForPaste=false fails closed with CLIPBOARD_LEASE_LOST
$script:MockLease = New-Object MockSyncClipboardLease
$script:MockLease.IsCompleted = $false
$script:MockLease.ValidForPaste = $false
[WindowsComputerUseNative]::SendKeyChordCalls = 0
$syncLostThrew = $false
try { Type-Text -Text 'hello' -RestoreClipboard $true }
catch { if ($_.Exception.Message -match 'CLIPBOARD_LEASE_LOST') { $syncLostThrew = $true } else { throw } }
Assert-Eq $syncLostThrew $true 'IsStillValidForPaste=false throws CLIPBOARD_LEASE_LOST'
Assert-Eq ([WindowsComputerUseNative]::SendKeyChordCalls) 0 'IsStillValidForPaste=false sends 0 Ctrl+V chords'
$results.clipboardLeaseLostGuard = $true

# ============================================================================
# TEST F (Item 6 — B09 P0): Get-ElementWindow depth 160 + ElementRegistry fallback
# ============================================================================
$deepRoot = New-Object W11Fix.Automation.AutomationElement 5000
$deepRoot.Current.NativeWindowHandle = 11000
$cur = $deepRoot
for ($d = 1; $d -le 120; $d++) {
  $child = New-Object W11Fix.Automation.AutomationElement (5000 + $d)
  $child.Current.NativeWindowHandle = 0
  $child.Parent = $cur
  $cur = $child
}
Assert-Eq (Get-ElementWindow $cur) 11000 'Get-ElementWindow traverses 120 hops (>40, <=160)'

$tooDeepRoot = New-Object W11Fix.Automation.AutomationElement 6000
$tooDeepRoot.Current.NativeWindowHandle = 0
$cur2 = $tooDeepRoot
for ($d = 1; $d -le 170; $d++) {
  $child2 = New-Object W11Fix.Automation.AutomationElement (6000 + $d)
  $child2.Current.NativeWindowHandle = 0
  $child2.Parent = $cur2
  $cur2 = $child2
}
$regRt = "uia:rt:" + (@($cur2.GetRuntimeId()) -join '-')
$script:ElementRegistry = @{ $regRt = @{ hwnd = [int64]22000; processId = 1200; ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() } }
Assert-Eq (Get-ElementWindow $cur2) 22000 'Get-ElementWindow falls back to ElementRegistry[$id].hwnd beyond 160 hops'
$results.getElementWindowDepth160AndFallback = $true

# ============================================================================
# TEST G (Item 7 — B09 P0 + B15 P1-5): Explorer F2 precision & ArmGuard timing
# ============================================================================
[WindowsComputerUseNative]::Reset()
[WcuInputHold]::Reset()
$wIde = New-Object WindowsComputerUseNative+WinRec; $wIde.Hwnd = 3100; $wIde.Pid = 310; $wIde.ClassName = 'IDEWin'
$wExp = New-Object WindowsComputerUseNative+WinRec; $wExp.Hwnd = 3200; $wExp.Pid = 320; $wExp.ClassName = 'CabinetWClass'
$wEdit = New-Object WindowsComputerUseNative+WinRec; $wEdit.Hwnd = 3202; $wEdit.Pid = 320; $wEdit.ClassName = 'Edit'
[WindowsComputerUseNative]::Wins[3100] = $wIde
[WindowsComputerUseNative]::Wins[3200] = $wExp
[WindowsComputerUseNative]::Wins[3202] = $wEdit
[WindowsComputerUseNative]::RootOf[3202] = 3200

function Capture-PostFocusMicroSnapshot {
  param($Baseline, [long]$Hwnd)
  return $script:MockPostSnap
}

# G1: Explorer F2 under active WcuHolding defers ArmGuard until AFTER Stop-InputHold
$script:WcuLowDisruption = $true
$script:WcuHolding = $false
[WindowsComputerUseNative]::Front = 3100
[WindowsComputerUseNative]::FocusedChild = 3202
$baseExp = @{ windowClass = 'CabinetWClass'; beforeFocusType = 'ListItem'; beforeFocusHwnd = [int64]3201; beforeFocusSig = 'sig1' }
$script:MockPostSnap = @{ didFocusChange = $true; fType = 'Edit'; fName = 'RenameBox'; fAutoId = ''; fHwnd = [int64]3202; inProcessDialogOpened = $null; inProcessOverlayOpened = $null }
$stExpF2 = Start-Input -InputObject ([pscustomobject]@{ nativeWindowHandle = 3200; keys = @('f2') }) -Hwnd 3200 -Baseline $baseExp
Assert-Eq ([WcuInputHold]::SnapshotCalls) 1 'Start-Input pre-snapshots user foreground before Begin'
$resExpF2 = [ordered]@{ ok = $true; action = 'keypress'; keys = @('f2') }
Complete-Input $stExpF2 $resExpF2
Assert-Eq ([WindowsComputerUseNative]::Front) 3200 'Explorer F2 keeps foreground when guard arms after Stop-InputHold'
Assert-Eq ([WcuInputHold]::CurrentState()) 2 'WcuInputHold reaches Guarding state (2) after Stop-InputHold'
$traceStr = [WcuInputHold]::Trace -join ','
if ($traceStr -notmatch 'Snapshot,Begin,End,ArmGuard:0') { throw "Expected Snapshot->Begin->End->ArmGuard:0 order, got: $traceStr" }

# G2: Explorer F2 when ArmGuard FAILS must fail-closed and return foreground to user IDE 3100
[WcuInputHold]::Reset()
[WcuInputHold]::ArmGuardResult = $false
[WindowsComputerUseNative]::Front = 3100
[WindowsComputerUseNative]::GiveCalls = 0
$stExpFailGuard = Start-Input -InputObject ([pscustomobject]@{ nativeWindowHandle = 3200; keys = @('f2') }) -Hwnd 3200 -Baseline $baseExp
$resExpFailGuard = [ordered]@{ ok = $true; action = 'keypress'; keys = @('f2') }
Complete-Input $stExpFailGuard $resExpFailGuard
Assert-Eq ([WindowsComputerUseNative]::Front) 3100 'If ArmGuard fails, Explorer foreground MUST return to user IDE (never unguarded)'
Assert-Eq $resExpFailGuard['foreground'] 'returned' 'Failed ArmGuard reports foreground=returned'

# G3: Ctrl+L / Alt+D / Ctrl+F / Ctrl+E in Explorer MUST NOT trigger inline rename keep!
foreach ($badChord in @(@('ctrl','l'), @('alt','d'), @('ctrl','f'), @('ctrl','e'))) {
  [WcuInputHold]::Reset()
  [WindowsComputerUseNative]::Front = 3100
  [WindowsComputerUseNative]::GiveCalls = 0
  $stBad = Start-Input -InputObject ([pscustomobject]@{ nativeWindowHandle = 3200; keys = $badChord }) -Hwnd 3200 -Baseline $baseExp
  $resBad = [ordered]@{ ok = $true; action = 'keypress'; keys = $badChord }
  Complete-Input $stBad $resBad
  Assert-Eq ([WindowsComputerUseNative]::Front) 3100 "Explorer $($badChord -join '+') MUST restore foreground to user"
  Assert-Eq $resBad['foreground'] 'returned' "Explorer $($badChord -join '+') foreground=returned"
  Assert-Eq ([WcuInputHold]::ArmGuardCalls) 0 "Explorer $($badChord -join '+') MUST NOT arm rename guard"
}

# G4: Clicking address bar in Explorer MUST NOT trigger inline rename keep
[WcuInputHold]::Reset()
[WindowsComputerUseNative]::Front = 3100
$baseAddrClick = @{ windowClass = 'CabinetWClass'; beforeFocusType = 'ListItem'; beforeFocusHwnd = [int64]3201; beforeFocusSig = 'sig1'; elementMeta = @{ controlType = 'Edit'; name = 'Address'; automationId = 'AddressEdit' } }
$stAddr = Start-Input -InputObject ([pscustomobject]@{ nativeWindowHandle = 3200 }) -Hwnd 3200 -Baseline $baseAddrClick
$resAddr = [ordered]@{ ok = $true; action = 'click' }
Complete-Input $stAddr $resAddr
Assert-Eq ([WindowsComputerUseNative]::Front) 3100 'Clicking Explorer address bar MUST restore foreground'

# G5: Clicking Rename MenuItem in Explorer DOES keep foreground with guard
[WcuInputHold]::Reset()
[WindowsComputerUseNative]::Front = 3100
$baseRenameMenu = @{ windowClass = 'CabinetWClass'; beforeFocusType = 'MenuItem'; beforeFocusHwnd = [int64]3201; beforeFocusSig = 'sig1'; elementMeta = @{ controlType = 'MenuItem'; name = '重命名'; automationId = '' } }
$stRenMenu = Start-Input -InputObject ([pscustomobject]@{ nativeWindowHandle = 3200 }) -Hwnd 3200 -Baseline $baseRenameMenu
$resRenMenu = [ordered]@{ ok = $true; action = 'click' }
Complete-Input $stRenMenu $resRenMenu
Assert-Eq ([WindowsComputerUseNative]::Front) 3200 'Clicking Explorer Rename MenuItem keeps foreground with guard'
Assert-Eq ([WcuInputHold]::CurrentState()) 2 'Rename MenuItem arms Guarding'

# G6: Batch popup switch preserves $origFg and $bbf.user separately
$wPop = New-Object WindowsComputerUseNative+WinRec; $wPop.Hwnd = 3299; $wPop.Pid = 320; $wPop.ClassName = 'PopupMenu'; $wPop.Owner = 3200
[WindowsComputerUseNative]::Wins[3299] = $wPop
[WindowsComputerUseNative]::Front = 3299
$script:WcuLowDisruption = $false
$script:WcuSeries = 'ser-1'
$script:BatchBorrowedForeground = @{ series = 'ser-1'; user = [int64]3100; target = [int64]3200; at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
$stPop = Start-Input -InputObject ([pscustomobject]@{ nativeWindowHandle = 3200; _wcuBatchStep = $true }) -Hwnd 3200
Assert-Eq $stPop.user 3100 'Batch transition preserves original user foreground 3100'
Assert-Eq $stPop.origFg 3299 'Batch transition preserves real $origFg 3299'
Assert-Eq $stPop.activePopup 3299 'Owned popup detection records $origFg 3299 (never $bbf.user)'
Assert-Eq $stPop.borrowed $true 'Batch transition keeps borrowed=true so foreground restores at batch end'
$results.explorerF2AndArmGuard = $true

# ============================================================================
# TEST H (Item 8): ScrollIntoView, Drag Interpolation & fromElementId/toElementId,
#                  Post-BackgroundClick DPI, Find-OcrWordRun, Coords Adaptive Grid
# ============================================================================
# H1: ScrollIntoView recovery before 'has no clickable bounding box'
$elOff = New-Object W11Fix.Automation.AutomationElement 201
$elOff.Current.BoundingRectangle = New-Object W11Fix.Rect
$siPat = New-Object W11Fix.Automation.ScrollItemPattern
$siCalled = $false
$siPat.OnScrollIntoView = {
  $script:siCalled = $true
  $elOff.Current.BoundingRectangle = New-Object W11Fix.Rect -Property @{ X = 50; Y = 60; Width = 100; Height = 40 }
}
$elOff.Patterns['ScrollItemPattern'] = $siPat
$script:MockResolveMap['uia:rt:42-201'] = $elOff
$ptRec = Get-PointFromArgs ([pscustomobject]@{ elementId = 'uia:rt:42-201' })
Assert-Eq $siCalled $true 'Get-PointFromArgs triggers ScrollItemPattern.ScrollIntoView() on empty rect'
Assert-Eq $ptRec.x 100 'Recovered centerX after ScrollIntoView'
Assert-Eq $ptRec.y 80 'Recovered centerY after ScrollIntoView'

# H2: Expand-DragPath 6-12 point smooth interpolation + drag fromElementId/toElementId
$expPath = Expand-DragPath -Path @([pscustomobject]@{ x = 0; y = 0 }, [pscustomobject]@{ x = 450; y = 90 })
if ($expPath.Count -lt 6 -or $expPath.Count -gt 13) { throw "Expected 6..13 smooth points, got $($expPath.Count)" }
Assert-Eq $expPath[0].x 0 'Drag path preserves start X'
Assert-Eq $expPath[$expPath.Count - 1].x 450 'Drag path preserves end X'
Assert-Eq $expPath[$expPath.Count - 1].y 90 'Drag path preserves end Y'

$elDragA = New-Object W11Fix.Automation.AutomationElement 210
$elDragA.Current.NativeWindowHandle = 3200
$elDragA.Current.BoundingRectangle = New-Object W11Fix.Rect -Property @{ X = 10; Y = 10; Width = 40; Height = 20 }
$elDragB = New-Object W11Fix.Automation.AutomationElement 211
$elDragB.Current.NativeWindowHandle = 3200
$elDragB.Current.BoundingRectangle = New-Object W11Fix.Rect -Property @{ X = 310; Y = 110; Width = 40; Height = 20 }
$script:MockResolveMap['uia:rt:42-210'] = $elDragA
$script:MockResolveMap['uia:rt:42-211'] = $elDragB
[WindowsComputerUseNative]::Front = 3200
$dragElRes = Invoke-Action 'drag' ([pscustomobject]@{ fromElementId = 'uia:rt:42-210'; toElementId = 'uia:rt:42-211'; nativeWindowHandle = 3200 })
Assert-Eq $dragElRes.resolvedBy 'element-id' 'drag resolves fromElementId/toElementId'
Assert-Eq $dragElRes.interpolated $true 'drag interpolates 2-point element drag'
if ($dragElRes.points -lt 6 -or $dragElRes.points -gt 13) { throw "Expected 6..13 interpolated drag points, got $($dragElRes.points)" }

# H3: Post-BackgroundClick uses ScreenToClientForWindow (target window DPI context)
[WindowsComputerUseNative]::ScreenToClientForWindowCalls = 0
$bgClickOk = Post-BackgroundClick -Hwnd 3200 -X 100 -Y 100 -Button 'left' -Count 1
Assert-Eq $bgClickOk $true 'Post-BackgroundClick succeeds'
Assert-Eq ([WindowsComputerUseNative]::ScreenToClientForWindowCalls) 1 'Post-BackgroundClick uses ScreenToClientForWindow'

# H4: Find-OcrWordRun NFKC/fullwidth folding, multi-hit (-All), and sub-word box slicing
$ocrWords = @(
  [ordered]@{ text = 'ＡＢＣ１２３'; x = 10; y = 20; width = 120; height = 20 },
  [ordered]@{ text = 'HelloWorld'; x = 200; y = 20; width = 100; height = 20 },
  [ordered]@{ text = 'OK'; x = 350; y = 20; width = 30; height = 20 },
  [ordered]@{ text = 'OK'; x = 450; y = 20; width = 30; height = 20 }
)
$nfkcHit = Find-OcrWordRun -Words $ocrWords -Query 'abc123'
if ($null -eq $nfkcHit) { throw 'NFKC fullwidth folding failed to match abc123' }
Assert-Eq $nfkcHit.boundingBox.x 10 'NFKC match x'
$subHit = Find-OcrWordRun -Words $ocrWords -Query 'World'
if ($null -eq $subHit) { throw 'Sub-word match World failed' }
Assert-Eq $subHit.boundingBox.x 250 'Sub-word box slices right half of HelloWorld (x=250)'
Assert-Eq $subHit.boundingBox.width 50 'Sub-word box slices right half width (50)'
$multiHits = @(Find-OcrWordRun -Words $ocrWords -Query 'OK' -All)
Assert-Eq $multiHits.Count 2 'Single-line -All returns 2 OK matches'
Assert-Eq $multiHits[0].boundingBox.x 350 'First OK x=350'
Assert-Eq $multiHits[1].boundingBox.x 450 'Second OK x=450'
$crossWords = @(
  [ordered]@{ text = 'Settings'; x = 10; y = 20; width = 12; height = 20 },
  [ordered]@{ text = 'Window'; x = 30; y = 20; width = 12; height = 20 }
)
$crossHit = Find-OcrWordRun -Words $crossWords -Query 'tings win'
if ($null -eq $crossHit) { throw 'Multi-word partial match tings win failed' }
Assert-Eq $crossHit.boundingBox.x 10 'Multi-word match preserves full union x=10'
Assert-Eq $crossHit.boundingBox.width 32 'Multi-word match preserves full union width=32'

# H5: grid:'coords' span-adaptive defaults matching visual-controls.mjs selectAdaptiveCoordDefaults(minSpan)
foreach ($gc in @(
  @{ w = 32; h = 32; expStep = 5; expMajor = 10; label = 'minSpan<40' },
  @{ w = 100; h = 80; expStep = 10; expMajor = 20; label = 'minSpan<120' },
  @{ w = 220; h = 180; expStep = 25; expMajor = 50; label = 'minSpan<240' },
  @{ w = 400; h = 320; expStep = 25; expMajor = 100; label = 'minSpan<480' },
  @{ w = 800; h = 600; expStep = 50; expMajor = 200; label = 'minSpan>=480' }
)) {
  $bmpAda = New-Object System.Drawing.Bitmap $gc.w, $gc.h, ([System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
  try {
    $sumAda = Invoke-DrawBitmapAnnotations -Bitmap $bmpAda -Grid 'coords' -GridLabels:$false -OriginX 0 -OriginY 0 -ScaleX 1.0 -ScaleY 1.0
    Assert-Eq $sumAda.gridStep $gc.expStep "Adaptive coords $($gc.label) gridStep"
    Assert-Eq $sumAda.gridMajorStep $gc.expMajor "Adaptive coords $($gc.label) gridMajorStep"
  } finally {
    $bmpAda.Dispose()
  }
}

# H6: Capture-Screenshot uses live GetVirtualScreen() + Format24bppRgb + $returned guard
Load-Func 'Capture-Screenshot'
function Remove-OldScreenshots {}
function Assert-NoPrivacyCurtain { param($Ctx) }
function Assert-NotCredentialWindow { param($WindowElement, $Context) }
[WindowsComputerUseNative]::VirtualScreenCalls = 0
[WindowsComputerUseNative]::VirtualScreenRect = @(0, 0, 160, 120)
$capLive = Capture-Screenshot -InMemory -ReturnBitmap -IncludeImageData:$false -Grid 'none' -Annotate 'none'
try {
  if ([WindowsComputerUseNative]::VirtualScreenCalls -lt 1) { throw 'Capture-Screenshot did not call live GetVirtualScreen()' }
  Assert-Eq $capLive.bitmap.PixelFormat ([System.Drawing.Imaging.PixelFormat]::Format24bppRgb) 'Capture-Screenshot uses Format24bppRgb'
} finally {
  if ($null -ne $capLive.bitmap) { $capLive.bitmap.Dispose() }
}

# H7: launch_app 140B userInput hint is gated by $script:LaunchGuardUserInputHintSent per persistent session
$launchAst = $uiaAst.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Invoke-LaunchApp' }, $true)
if ($null -eq $launchAst) { throw 'Missing Invoke-LaunchApp' }
if ($launchAst.Extent.Text -notmatch 'LaunchGuardUserInputHintSent') {
  throw 'Invoke-LaunchApp must gate 140B userInput hint with LaunchGuardUserInputHintSent per persistent session'
}

$results.p1Upgrades = $true
$results.ok = $true
$results | ConvertTo-Json -Compress
`;

  writeFileSync(harnessPath, '\ufeff' + psHarness.replace('__WCU_CORE_REFS__', psDotSourceCoreReferences()), 'utf8');
  const res = spawnSync(
    powershell,
    ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', harnessPath, '-UiaPath', uiaPath, '-BgPath', bgPath, '-ScratchDir', scratch],
    { encoding: 'utf8', windowsHide: true, timeout: 120000 },
  );
  assert.equal(
    res.status,
    0,
    `W11 PS 5.1 harness failed (exit=${res.status}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
  );
  const lastLine = res.stdout.trim().split(/\r?\n/).pop();
  const parsed = JSON.parse(lastLine);
  assert.equal(parsed.ok, true);
  summary.ps51BehavioralSuite = parsed;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log(JSON.stringify({ passed: true, ...summary }));
