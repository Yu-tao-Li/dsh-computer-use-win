# Actual backend functions, fake window metadata and UIA objects; no desktop changes.
$ErrorActionPreference = 'Stop'
$source = [IO.File]::ReadAllText((Join-Path $PSScriptRoot '../scripts/windows-uia.ps1'), [Text.Encoding]::UTF8)
$tokens = $null
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw 'Backend source did not parse' }
Add-Type -TypeDefinition @'
using System;
using System.Text;
public static class WindowsComputerUseNative {
  public struct RECT { public int left, top, right, bottom; }
  public static int X = 100, Y = 200;
  public static bool Minimized;
  public static IntPtr[] TopLevelWindows() { return Minimized ? new[] {new IntPtr(42), new IntPtr(43)} : new[] {new IntPtr(42)}; }
  public static IntPtr GetForegroundWindow() { return new IntPtr(42); }
  public static bool IsWindow(IntPtr hwnd) { return hwnd.ToInt64() == 42; }
  public static bool IsWindowVisible(IntPtr hwnd) { return true; }
  public static bool IsIconic(IntPtr hwnd) { return hwnd.ToInt64() == 43; }
  public static bool IsWindowEnabled(IntPtr hwnd) { return true; }
  public static bool GetWindowRect(IntPtr hwnd, out RECT rect) {
    rect = new RECT { left = X, top = Y, right = X + 400, bottom = Y + 300 }; return true;
  }
  public static int GetWindowText(IntPtr hwnd, StringBuilder text, int count) { text.Append("Fixture Window"); return text.Length; }
  public static int GetClassName(IntPtr hwnd, StringBuilder text, int count) { text.Append("FixtureClass"); return text.Length; }
  public static uint GetWindowThreadProcessId(IntPtr hwnd, out uint owner) { owner = 4242; return 1; }
}
namespace Fixture {
  public class AutomationElement {
    public class Info { public int NativeWindowHandle = 42; }
    public Info Current = new Info();
    public static AutomationElement FromHandle(IntPtr hwnd) { return new AutomationElement(); }
  }
}
'@
$names = @('Get-Prop','Get-ViewMode','Invoke-Safe','Update-WindowCache','Has-WindowTarget','Test-TargetMatch','Get-NativeWindowList','Select-TargetWindow','Resolve-TargetWindow','Resolve-Element','Home-Point')
foreach ($name in $names) {
  $definition = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
  if ($null -eq $definition) { throw "Missing backend function: $name" }
  # PS7 may preload the real UIAutomationClient type. Bind this native-window
  # contract explicitly to its deterministic fake rather than HWND 42 on user32.
  . ([scriptblock]::Create($definition.Extent.Text.Replace('System.Windows.Automation.AutomationElement','Fixture.AutomationElement')))
}
function Get-FreshWindowRect {
  param($Element)
  return @{ x = [WindowsComputerUseNative]::X; y = [WindowsComputerUseNative]::Y }
}
function Assert-Equal { param($Actual, $Expected, [string]$Label)
  if ($Actual -ne $Expected) { throw "${Label}: expected $Expected; got $Actual" }
}
foreach ($target in @([pscustomobject]@{windowTitle='Fixture'}, [pscustomobject]@{processId=4242})) {
  $script:WindowCache = @{};$script:WindowObservations=@{}
  [WindowsComputerUseNative]::X = 100
  [WindowsComputerUseNative]::Y = 200
  $null = Get-NativeWindowList -RecordObservation
  Assert-Equal $script:WindowCache['42'].x 100 'Observation stores initial position'
  [WindowsComputerUseNative]::X = 220
  [WindowsComputerUseNative]::Y = 280
  $element = Resolve-TargetWindow $target
  Assert-Equal $script:WindowCache['42'].x 100 'Target resolution preserves observed X'
  Assert-Equal $script:WindowCache['42'].y 200 'Target resolution preserves observed Y'
  $current = Home-Point -X 230 -Y 310 -Target $element
  Assert-Equal $current.x 230 'Current coordinates are not shifted again'
  Assert-Equal $current.y 310 'Current coordinates keep their Y'
  $token=$script:WindowCache['42'].token
  $point = Home-Point -X 110 -Y 230 -Target $element -ObservationToken $token
  Assert-Equal $point.x 230 'Homed X'
  Assert-Equal $point.y 310 'Homed Y'
  Assert-Equal $point.homed.dx 120 'Window X displacement'
  Assert-Equal $point.homed.dy 80 'Window Y displacement'
  $null = Get-NativeWindowList -RecordObservation
  Assert-Equal $script:WindowCache['42'].x 220 'Explicit re-observation updates cache'
  $point=Home-Point 110 230 $element $token
  Assert-Equal $point.x 230 'An immutable old observation stays usable after a new observation'
  $script:WindowObservations[$token].ts=0
  $stale=$false;try{Home-Point 110 230 $element $token | Out-Null}catch{if($_.Exception.Message -notmatch 'OBSERVATION_TOKEN_STALE'){throw};$stale=$true}
  Assert-Equal $stale $true 'Expired observation token is rejected'
}
$script:WindowCache = @{}
$null = Resolve-TargetWindow ([pscustomobject]@{processId=4242})
Assert-Equal $script:WindowCache.Count 0 'Resolution does not invent an observation'
foreach ($mode in @('control','raw','content')) {
  $null = Resolve-Element 'uia:hwnd:42:pid:4242' ([pscustomobject]@{viewMode=$mode})
}
$rejected = $false
try { $null = Resolve-Element 'uia:hwnd:42:pid:4242' ([pscustomobject]@{viewMode='invalid'}) }
catch { if ($_.Exception.Message -notmatch 'viewMode must be one of') { throw }; $rejected = $true }
Assert-Equal $rejected $true 'HWND ids validate viewMode'
# Issue #82: a minimized window is listed on request (list_windows asks by
# default), marked minimized, and sets no homing baseline at -32000,-32000.
[WindowsComputerUseNative]::Minimized = $true
$script:WindowCache = @{};$script:WindowObservations=@{}
$shown = @((Get-NativeWindowList -RecordObservation).ToArray())
Assert-Equal $shown.Count 1 'Shown windows only by default'
Assert-Equal $shown[0].Contains('minimized') $false 'A shown window carries no minimized flag'
$all = @((Get-NativeWindowList -RecordObservation -IncludeMinimized $true).ToArray())
Assert-Equal $all.Count 2 'Minimized window listed on request'
Assert-Equal $all[1].nativeWindowHandle 43 'Minimized window keeps its place'
Assert-Equal $all[1].minimized $true 'Minimized window marked'
Assert-Equal $all[1].isOffscreen $true 'Minimized window is offscreen'
Assert-Equal $script:WindowCache.ContainsKey('43') $false 'Minimized window sets no homing baseline'
Assert-Equal $all[1].Contains('observationToken') $false 'Minimized window gets no observation token'
Assert-Equal @((Get-NativeWindowList -IncludeInvisible $true).ToArray())[1].minimized $true 'Hidden-window listing marks minimized windows too'
Assert-Equal (Select-TargetWindow ([pscustomobject]@{processId=4242})).nativeWindowHandle 42 'A minimized twin does not make the shown window ambiguous'
[WindowsComputerUseNative]::Minimized = $false
Write-Output 'PASS title/PID resolution preserves homing, explicit observations refresh cache, HWND ids validate viewMode, minimized windows listed and marked without a homing baseline (fake native API only)'

# Issue #82: bringing a minimized window forward restores it first, with
# ShowWindow and then the Restore command of its system menu; a window that
# stays minimized is not reported as activated. The shipped function runs on
# its own fake type, since WindowsComputerUseNative above is fixed.
Add-Type -TypeDefinition @'
using System;
public static class RestoreFixture {
  public static bool Iconic, ObeyShow, ObeyRestore;
  public static int ShowCalls, RestorePosts, ForegroundCalls;
  public static bool IsIconic(IntPtr hwnd) { return Iconic; }
  public static bool ShowWindow(IntPtr hwnd, int command) { ShowCalls++; if (command == 9 && ObeyShow) Iconic = false; return true; }
  public static bool PostMessageW(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam) {
    if (message == 0x0112 && wParam.ToInt64() == 0xF120) { RestorePosts++; if (ObeyRestore) Iconic = false; }
    return true;
  }
  public static bool GiveForeground(IntPtr hwnd) { ForegroundCalls++; return true; }
  public static void ThrowIfCancelled() {}
  public static void Reset(bool iconic, bool obeyShow, bool obeyRestore) {
    Iconic = iconic; ObeyShow = obeyShow; ObeyRestore = obeyRestore; ShowCalls = RestorePosts = ForegroundCalls = 0;
  }
}
'@
$definition = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Set-WindowForeground' }, $true)
if ($null -eq $definition) { throw 'Missing backend function: Set-WindowForeground' }
. ([scriptblock]::Create($definition.Extent.Text.Replace('[WindowsComputerUseNative]', '[RestoreFixture]')))
function Assert-NativeInputTarget { param($Hwnd) }
function Start-Sleep { param($Milliseconds) }
$window = @{ nativeWindowHandle = 42 }
[RestoreFixture]::Reset($false, $true, $true)
Assert-Equal (Set-WindowForeground $window) $true 'A shown window comes forward'
Assert-Equal ([RestoreFixture]::ShowCalls) 0 'A window that is not minimized is not restored (SW_RESTORE would un-maximize it)'
[RestoreFixture]::Reset($true, $true, $false)
Assert-Equal (Set-WindowForeground $window) $true 'ShowWindow restores a minimized window'
Assert-Equal ([RestoreFixture]::RestorePosts) 0 'No system-menu Restore after ShowWindow worked'
[RestoreFixture]::Reset($true, $false, $true)
Assert-Equal (Set-WindowForeground $window) $true 'The system-menu Restore restores a window that ignores ShowWindow'
Assert-Equal ([RestoreFixture]::RestorePosts) 1 'System-menu Restore posted once'
[RestoreFixture]::Reset($true, $false, $false)
Assert-Equal (Set-WindowForeground $window) $false 'A window left minimized is not reported as activated'
Assert-Equal ([RestoreFixture]::ForegroundCalls) 0 'No foreground switch to a window left minimized'
Write-Output 'PASS minimized windows are restored by ShowWindow, else by the system-menu Restore, else reported as not activated (fake native API only)'

# Iteration 1 (Group 2): Benign bidi marks (U+200E/200F/061C) in Test-TargetMatch / Select-TargetWindow,
# while preserving original window names and NEVER stripping spoof overrides (U+202E/U+2066/ZWSP).
$lrm = [string][char]0x200E
$rlm = [string][char]0x200F
$alm = [string][char]0x061C
$rlo = [string][char]0x202E
$lri = [string][char]0x2066
$zwsp = [string][char]0x200B
$bidiWinName = "${lrm}2026${lrm}年${lrm}12月 - 记事本"
$bidiInfo = @{ name = $bidiWinName; processId = 4242; nativeWindowHandle = 42 }
Assert-Equal (Test-TargetMatch $bidiInfo ([pscustomobject]@{ windowTitle = '2026年12月' })) $true 'Test-TargetMatch ignores benign U+200E marks'
Assert-Equal $bidiInfo.name $bidiWinName 'Test-TargetMatch must NEVER mutate original window name'
Assert-Equal (Test-TargetMatch $bidiInfo ([pscustomobject]@{ windowTitle = ($lrm + $rlm + $alm) })) $false 'Benign bidi-only query must NEVER match everything'
$spoofInfo = @{ name = ("safe${rlo}evil"); processId = 4242; nativeWindowHandle = 42 }
Assert-Equal (Test-TargetMatch $spoofInfo ([pscustomobject]@{ windowTitle = 'safeevil' })) $false 'Dangerous RLO (U+202E) must NEVER be stripped'
$spoofLri = @{ name = ("safe${lri}evil"); processId = 4242; nativeWindowHandle = 42 }
Assert-Equal (Test-TargetMatch $spoofLri ([pscustomobject]@{ windowTitle = 'safeevil' })) $false 'Dangerous LRI (U+2066) must NEVER be stripped'
$spoofZwsp = @{ name = ("safe${zwsp}evil"); processId = 4242; nativeWindowHandle = 42 }
Assert-Equal (Test-TargetMatch $spoofZwsp ([pscustomobject]@{ windowTitle = 'safeevil' })) $false 'ZWSP (U+200B) must NEVER be stripped'
Write-Output 'PASS benign bidi marks stripped for matching without mutating names or stripping dangerous overrides'

# Iteration 1 (Group 4): Set-WindowForeground Stage 1B poll, Stage 2 keyless dual attach (0ms sleep inside attach),
# Stage 3 atomic TapKey(VK_MENU) outside attach + 20ms gap + attempt 1 Z-order lift, and className diagnostic.
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Text;
public static class FgLockFixture {
  public const byte VK_MENU = 0x12;
  public static long CurrentFg = 100;
  public static long TargetHwnd = 200;
  public static string CurrentFgClass = "XamlExplorerHostIslandWindow";
  public static string CurrentFgTitle = "Shell Island";
  public static int FlipFgAfterGivePolls = -1;
  public static int FlipFgAfterSetFgCalls = -1;
  public static bool TargetIsTopmost = false;
  public static bool FgIsHung = false;
  public static bool TargetIsHung = false;
  public static int GiveCalls, GetFgPolls, SetFgCalls, TapKeyCalls;
  public static int ActiveAttachCount;
  public static int SleepsWhileAttached;
  public static int TapKeysWhileAttached;
  public static List<string> Events = new List<string>();
  public static List<uint> AttachedTargets = new List<uint>();
  public static List<string> ZLiftOps = new List<string>();

  public static void Reset() {
    CurrentFg = 100; TargetHwnd = 200; CurrentFgClass = "XamlExplorerHostIslandWindow"; CurrentFgTitle = "Shell Island";
    FlipFgAfterGivePolls = -1; FlipFgAfterSetFgCalls = -1; TargetIsTopmost = false; FgIsHung = false; TargetIsHung = false;
    GiveCalls = GetFgPolls = SetFgCalls = TapKeyCalls = ActiveAttachCount = SleepsWhileAttached = TapKeysWhileAttached = 0;
    Events.Clear(); AttachedTargets.Clear(); ZLiftOps.Clear();
  }
  public static bool IsIconic(IntPtr hwnd) { return false; }
  public static bool IsWindow(IntPtr hwnd) { return true; }
  public static bool IsWindowVisible(IntPtr hwnd) { return true; }
  public static bool ShowWindow(IntPtr hwnd, int cmd) { return true; }
  public static bool PostMessageW(IntPtr hwnd, uint msg, IntPtr w, IntPtr l) { return true; }
  public static void ThrowIfCancelled() {}
  public static uint GetCurrentThreadId() { return 10; }
  public static bool IsHungAppWindow(IntPtr hwnd) {
    return hwnd.ToInt64() == TargetHwnd ? TargetIsHung : FgIsHung;
  }
  public static bool IsTopmostWindow(IntPtr hwnd) { return TargetIsTopmost; }
  public static uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid) {
    if (hwnd.ToInt64() == TargetHwnd) { pid = 2000; return 20; }
    pid = 1000; return 30;
  }
  public static bool GiveForeground(IntPtr hwnd) { GiveCalls++; Events.Add("GiveForeground"); return false; }
  public static IntPtr GetForegroundWindow() {
    GetFgPolls++;
    if (FlipFgAfterGivePolls > 0 && GetFgPolls >= FlipFgAfterGivePolls) {
      CurrentFg = TargetHwnd;
    }
    return new IntPtr(CurrentFg);
  }
  public static bool AttachThreadInput(uint own, uint other, bool attach) {
    if (attach) { ActiveAttachCount++; AttachedTargets.Add(other); Events.Add("Attach:" + other); }
    else { ActiveAttachCount--; Events.Add("Detach:" + other); }
    return true;
  }
  public static uint TapKey(byte vk) {
    TapKeyCalls++;
    if (ActiveAttachCount > 0) TapKeysWhileAttached++;
    Events.Add("TapKey:" + vk);
    return 1;
  }
  public static bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int cx, int cy, uint flags) {
    long a = after.ToInt64();
    if (a == -1 || a == -2) {
      ZLiftOps.Add(a.ToString() + ":0x" + flags.ToString("X4"));
    }
    return true;
  }
  public static bool SetForegroundWindow(IntPtr hwnd) {
    SetFgCalls++;
    Events.Add("SetFg#" + SetFgCalls);
    if (FlipFgAfterSetFgCalls > 0 && SetFgCalls >= FlipFgAfterSetFgCalls) {
      CurrentFg = hwnd.ToInt64();
    }
    return true;
  }
  public static int GetClassName(IntPtr hwnd, StringBuilder sb, int cap) { sb.Append(CurrentFgClass); return sb.Length; }
  public static int GetWindowText(IntPtr hwnd, StringBuilder sb, int cap) { sb.Append(CurrentFgTitle); return sb.Length; }
  public static void RecordSleep(int ms) {
    if (ActiveAttachCount > 0) SleepsWhileAttached++;
    Events.Add("Sleep:" + ms);
  }
}
'@
$fgDef = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Set-WindowForeground' }, $true)
. ([scriptblock]::Create($fgDef.Extent.Text.Replace('[WindowsComputerUseNative]', '[FgLockFixture]')))
function Start-Sleep { param([int]$Milliseconds) [FgLockFixture]::RecordSleep($Milliseconds) }
$fgWin = @{ nativeWindowHandle = 200 }

# Stage 1B: GiveForeground returns false but async SWP completes on 2nd 10ms poll -> 0 attaches, 0 TapKey
[FgLockFixture]::Reset()
[FgLockFixture]::FlipFgAfterGivePolls = 2
Assert-Equal (Set-WindowForeground $fgWin) $true 'Stage 1B catches delayed async GiveForeground'
Assert-Equal ([FgLockFixture]::AttachedTargets.Count) 0 'Stage 1B needs 0 AttachThreadInput calls'
Assert-Equal ([FgLockFixture]::TapKeyCalls) 0 'Stage 1B sends 0 Alt keys'

# Stage 2: Keyless dual attach (fgThread=30 AND targetThread=20), 0ms sleep while attached, 0 TapKey
[FgLockFixture]::Reset()
[FgLockFixture]::FlipFgAfterSetFgCalls = 1
Assert-Equal (Set-WindowForeground $fgWin) $true 'Stage 2 keyless dual attach succeeds'
Assert-Equal ([FgLockFixture]::TapKeyCalls) 0 'Stage 2 sends 0 Alt keys'
Assert-Equal ([FgLockFixture]::SleepsWhileAttached) 0 'Stage 2 NEVER sleeps inside AttachThreadInput'
Assert-Equal ([FgLockFixture]::ActiveAttachCount) 0 'Stage 2 detaches all threads cleanly'
Assert-Equal (([FgLockFixture]::AttachedTargets -contains [uint32]30) -and ([FgLockFixture]::AttachedTargets -contains [uint32]20)) $true 'Stage 2 attaches both fgThread and targetThread'

# Stage 3: TapKey(VK_MENU) OUTSIDE attach + 20ms sleep + attempt 1 non-destructive Z-lift (-1/-2 with 0x0013)
[FgLockFixture]::Reset()
[FgLockFixture]::FlipFgAfterSetFgCalls = 3
Assert-Equal (Set-WindowForeground $fgWin) $true 'Stage 3 attempt 1 with Z-lift succeeds'
Assert-Equal ([FgLockFixture]::TapKeyCalls) 2 'Stage 3 fires TapKey once per attempt (attempts 0 and 1)'
Assert-Equal ([FgLockFixture]::TapKeysWhileAttached) 0 'Stage 3 NEVER calls TapKey inside AttachThreadInput'
Assert-Equal ([FgLockFixture]::SleepsWhileAttached) 0 'Stage 3 NEVER sleeps inside AttachThreadInput'
Assert-Equal ([FgLockFixture]::ActiveAttachCount) 0 'Stage 3 detaches all threads cleanly'
Assert-Equal ([FgLockFixture]::ZLiftOps -join ',') '-1:0x0013,-2:0x0013' 'Stage 3 attempt 1 performs non-destructive HWND_TOPMOST/HWND_NOTOPMOST lift'
$evStr = [FgLockFixture]::Events -join ','
if ($evStr -notmatch 'TapKey:18,Sleep:20,Attach:') { throw "Expected TapKey(VK_MENU) + 20ms sleep BEFORE AttachThreadInput, got: $evStr" }

# Stage 3 skips Z-lift when target is already topmost
[FgLockFixture]::Reset()
[FgLockFixture]::TargetIsTopmost = $true
[FgLockFixture]::FlipFgAfterSetFgCalls = 3
Assert-Equal (Set-WindowForeground $fgWin) $true 'Stage 3 succeeds on already-topmost target'
Assert-Equal ([FgLockFixture]::ZLiftOps.Count) 0 'Already-topmost target must NOT receive HWND_NOTOPMOST'

# Failure diagnostic includes className
[FgLockFixture]::Reset()
Assert-Equal (Set-WindowForeground $fgWin) $false 'Persistent lock reports failure'
if ($script:LastForegroundFailureDiag -notmatch "className='XamlExplorerHostIslandWindow'") {
  throw "LastForegroundFailureDiag missing className: $($script:LastForegroundFailureDiag)"
}
Write-Output 'PASS Set-WindowForeground Stage 1B/2/3 keyless dual attach, 0ms sleep in attach, outer TapKey+20ms, Z-lift, and className diag'

# Iteration 2 (Fix 3B): UWP CoreWindow / WS_CHILD under ApplicationFrameWindow canonicalization
# in Set-WindowForeground and Select-TargetWindow (zero live user32 calls).
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Text;
public static class UwpCanonFixture {
  public struct RECT { public int left, top, right, bottom; }
  public sealed class Rec {
    public long Hwnd, Root;
    public uint Pid;
    public string Title = "", ClassName = "";
    public int Style = 0;
    public bool Visible = true, Enabled = true, Iconic = false;
  }
  public static Dictionary<long, Rec> Wins = new Dictionary<long, Rec>();
  public static Dictionary<long, uint> UwpCorePids = new Dictionary<long, uint>();
  public static long LastGiveHwnd = 0;
  public static long CurrentFg = 100;
  public static void Reset() {
    Wins.Clear(); UwpCorePids.Clear(); LastGiveHwnd = 0; CurrentFg = 100;
    Wins[12264102] = new Rec { Hwnd = 12264102, Root = 12264102, Pid = 1200, Title = "Calculator", ClassName = "ApplicationFrameWindow", Style = 0 };
    Wins[271408]   = new Rec { Hwnd = 271408,   Root = 12264102, Pid = 5000, Title = "Calculator", ClassName = "Windows.UI.Core.CoreWindow", Style = 0x40000000 };
    Wins[271409]   = new Rec { Hwnd = 271409,   Root = 12264102, Pid = 1200, Title = "", ClassName = "ApplicationFrameInputSinkWindow", Style = 0x40000000 };
    Wins[300000]   = new Rec { Hwnd = 300000,   Root = 300000,   Pid = 6000, Title = "Search", ClassName = "Windows.UI.Core.CoreWindow", Style = 0 };
    UwpCorePids[12264102] = 5000;
  }
  public static bool IsWindow(IntPtr h) { return Wins.ContainsKey(h.ToInt64()); }
  public static bool IsWindowVisible(IntPtr h) { Rec r; return Wins.TryGetValue(h.ToInt64(), out r) && r.Visible; }
  public static bool IsWindowEnabled(IntPtr h) { Rec r; return Wins.TryGetValue(h.ToInt64(), out r) && r.Enabled; }
  public static bool IsIconic(IntPtr h) { Rec r; return Wins.TryGetValue(h.ToInt64(), out r) && r.Iconic; }
  public static IntPtr GetForegroundWindow() { return new IntPtr(CurrentFg); }
  public static IntPtr GetAncestor(IntPtr h, uint flags) { Rec r; return Wins.TryGetValue(h.ToInt64(), out r) ? new IntPtr(r.Root) : h; }
  public static int GetWindowLong(IntPtr h, int idx) { Rec r; return (idx == -16 && Wins.TryGetValue(h.ToInt64(), out r)) ? r.Style : 0; }
  public static uint GetWindowThreadProcessId(IntPtr h, out uint pid) { Rec r; if (Wins.TryGetValue(h.ToInt64(), out r)) { pid = r.Pid; return 1; } pid = 0; return 0; }
  public static uint FindUwpCoreWindowPid(IntPtr h) { uint p; return UwpCorePids.TryGetValue(h.ToInt64(), out p) ? p : 0u; }
  public static int GetWindowText(IntPtr h, StringBuilder sb, int cap) { Rec r; if (!Wins.TryGetValue(h.ToInt64(), out r) || string.IsNullOrEmpty(r.Title)) return 0; sb.Append(r.Title); return r.Title.Length; }
  public static int GetClassName(IntPtr h, StringBuilder sb, int cap) { Rec r; if (!Wins.TryGetValue(h.ToInt64(), out r) || string.IsNullOrEmpty(r.ClassName)) return 0; sb.Append(r.ClassName); return r.ClassName.Length; }
  public static bool GetWindowRect(IntPtr h, out RECT rect) { rect = new RECT { left = 10, top = 10, right = 500, bottom = 600 }; return Wins.ContainsKey(h.ToInt64()); }
  public static IntPtr[] TopLevelWindows() { return new[] { new IntPtr(12264102), new IntPtr(300000) }; }
  public static bool GiveForeground(IntPtr h) { LastGiveHwnd = h.ToInt64(); CurrentFg = LastGiveHwnd; return true; }
  public static void ThrowIfCancelled() {}
}
'@
foreach ($fnUwp in @('Set-WindowForeground', 'Get-SingleWindowInfo', 'Get-NativeWindowList', 'Select-TargetWindow')) {
  $dUwp = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $fnUwp }, $true)
  if ($null -eq $dUwp) { throw "Missing backend function: $fnUwp" }
  . ([scriptblock]::Create($dUwp.Extent.Text.Replace('[WindowsComputerUseNative]', '[UwpCanonFixture]').Replace('WindowsComputerUseNative+', 'UwpCanonFixture+')))
}
function Start-Sleep { param([int]$Milliseconds) }
[UwpCanonFixture]::Reset()
Assert-Equal (Set-WindowForeground @{ nativeWindowHandle = 271408 }) $true 'Set-WindowForeground activates child CoreWindow via host ApplicationFrameWindow'
Assert-Equal ([UwpCanonFixture]::LastGiveHwnd) 12264102 'Set-WindowForeground canonicalizes child CoreWindow 271408 -> ApplicationFrameWindow 12264102'
[UwpCanonFixture]::Reset()
Assert-Equal (Set-WindowForeground @{ nativeWindowHandle = 271409 }) $true 'Set-WindowForeground activates WS_CHILD under ApplicationFrameWindow'
Assert-Equal ([UwpCanonFixture]::LastGiveHwnd) 12264102 'Set-WindowForeground canonicalizes WS_CHILD 271409 -> ApplicationFrameWindow 12264102'
[UwpCanonFixture]::Reset()
Assert-Equal (Set-WindowForeground @{ nativeWindowHandle = 300000 }) $true 'Set-WindowForeground activates standalone top-level CoreWindow'
Assert-Equal ([UwpCanonFixture]::LastGiveHwnd) 300000 'Standalone top-level CoreWindow 300000 is not rewritten'
[UwpCanonFixture]::Reset()
$uwpSel1 = Select-TargetWindow ([pscustomobject]@{ nativeWindowHandle = 271408 })
Assert-Equal $uwpSel1.nativeWindowHandle 12264102 'Select-TargetWindow canonicalizes child CoreWindow 271408 -> 12264102'
Assert-Equal $uwpSel1.className 'ApplicationFrameWindow' 'Select-TargetWindow returns host ApplicationFrameWindow metadata'
$uwpSel2 = Select-TargetWindow ([pscustomobject]@{ nativeWindowHandle = 271408; processId = 5000 })
Assert-Equal $uwpSel2.nativeWindowHandle 12264102 'Select-TargetWindow accepts child CoreWindow HWND with child calculatorapp.exe PID'
$uwpSel3 = Select-TargetWindow ([pscustomobject]@{ nativeWindowHandle = 271409 })
Assert-Equal $uwpSel3.nativeWindowHandle 12264102 'Select-TargetWindow canonicalizes WS_CHILD 271409 -> 12264102'
$uwpBadPidThrew = $false
try { [void](Select-TargetWindow ([pscustomobject]@{ nativeWindowHandle = 271408; processId = 9999 })) } catch { $uwpBadPidThrew = $true }
Assert-Equal $uwpBadPidThrew $true 'Select-TargetWindow rejects mismatched PID even when canonicalizing child CoreWindow'
Write-Output 'PASS Fix 3B UWP CoreWindow/WS_CHILD canonicalization in Set-WindowForeground and Select-TargetWindow (fake native API only)'
