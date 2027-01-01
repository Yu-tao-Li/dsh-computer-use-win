# Shipped less-takeover decisions on fake window, pointer and foreground APIs: no physical input.
$ErrorActionPreference='Stop'
$tokens=$null; $parseErrors=$null
$ast=[System.Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot '../scripts/windows-uia.ps1'),[ref]$tokens,[ref]$parseErrors)
if($parseErrors.Count){throw ($parseErrors | Out-String)}
foreach($name in @('Get-Prop','Invoke-Safe','Convert-Rect','Get-WindowProcessId','Get-RootWindow','Get-RootWindowAt','Test-IsShellChromeWindow','Get-WorkWindow','Set-WorkWindow','Resolve-InputWindow','Start-Input','Step-AsideHostWindow','Get-InputWindowAt','Assert-PointOnTarget','Complete-Input','Complete-BorrowedInput','Stop-InputHold','Assert-InFront','Assert-InputProcess','Assert-NativeInputTarget','Test-InputWindow','Invoke-Guarded','Get-KeyDestination','Get-ControlTypeName')) {
  $f=$ast.Find({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name},$true)
  if($null -eq $f){throw "missing function $name"}
  . ([scriptblock]::Create($f.Extent.Text))
}
Add-Type -TypeDefinition @'
using System; using System.Collections.Generic;
public static class WcuInputHold { public static bool Begin(long target){return false;} }
public static class WindowsComputerUseNative {
 public sealed class ProcessIdentity { public bool Gone,TokenAccessDenied; public string ImagePath=@"C:\fixture\app.exe";public uint Integrity=8192; }
 public static ProcessIdentity ReadInputProcess(uint pid,bool checkImage){return new ProcessIdentity();}
 public static uint ReadCurrentIntegrity(){return 8192;}
 public struct POINT {public int x,y;}
 public static long Front, AtPoint; public static int CursorX, CursorY, Gives, Sets, ResponsiveCalls, ReleaseCalls; public static bool Menu, RefuseGive, Responsive, Iconic;
 public static Dictionary<long,uint> Pids=new Dictionary<long,uint>(); public static List<long> Popups=new List<long>();
 public static void Reset(){Front=AtPoint=0;CursorX=CursorY=Gives=Sets=ResponsiveCalls=ReleaseCalls=0;Menu=RefuseGive=Responsive=Iconic=false;Pids.Clear();Popups.Clear();}
 public static bool IsIconic(IntPtr h){return Iconic && h.ToInt64()==200;}
 public static string[] ReleaseOwnedInput(){ReleaseCalls++;return new string[0];}
 public static bool IsResponsive(IntPtr h){ResponsiveCalls++;return Responsive;}
 public static IntPtr GetForegroundWindow(){return new IntPtr(Front);}
 public static bool GetCursorPos(ref POINT p){p.x=CursorX;p.y=CursorY;return true;}
 public static bool SetCursorPos(int x,int y){CursorX=x;CursorY=y;Sets++;return true;}
 public static uint GetWindowThreadProcessId(IntPtr h,out uint pid){pid=Pids.ContainsKey(h.ToInt64())?Pids[h.ToInt64()]:0;return pid;}
 public static IntPtr GetAncestor(IntPtr h,uint flags){return h;}
 public static IntPtr GetWindow(IntPtr h,uint command){return h.ToInt64()==211?new IntPtr(200):IntPtr.Zero;}
 public static IntPtr WindowFromPoint(POINT p){return new IntPtr(AtPoint);}
 public static bool IsWindow(IntPtr h){return Pids.ContainsKey(h.ToInt64());}
 public static bool IsWindowVisible(IntPtr h){return Pids.ContainsKey(h.ToInt64());}
 public static bool InMenuMode(IntPtr h){return Menu;}
 public static int PaintPolls;
 public static bool AlwaysPending;
 public static bool RequestPaint(IntPtr h){return true;}
 public static bool PaintPending(IntPtr h){return AlwaysPending || PaintPolls++ < 4;}
 public static long[] VisiblePopups(uint pid){return Popups.ToArray();}
 public static bool GiveForeground(IntPtr h){Gives++;if(RefuseGive)return false;Front=h.ToInt64();return true;}
 public static IntPtr SendMessageTimeout(IntPtr h,uint m,UIntPtr w,IntPtr l,uint f,uint t,out UIntPtr r){r=UIntPtr.Zero;return new IntPtr(1);}
 public static int GetWindowText(IntPtr h,System.Text.StringBuilder s,int n){s.Append("Notification");return 12;}
 public static int GetClassName(IntPtr h,System.Text.StringBuilder s,int n){s.Append("ToastClass");return 10;}
 // DSH's own window steps back when sent to the bottom, unless it is stuck.
 public static long SentBack, Beneath; public static bool Stuck; public static int Reported;
 public static void ShowAgentPointer(int helper,int x,int y,bool click){Reported++;}
 public static bool SetWindowPos(IntPtr h,IntPtr after,int x,int y,int cx,int cy,uint flags){if(after.ToInt64()==1&&(flags&0x4013)==0x4013){SentBack=h.ToInt64();if(!Stuck&&AtPoint==h.ToInt64())AtPoint=Beneath;}return true;}
}
'@
$N=[WindowsComputerUseNative]
function Has-WindowTarget {param($InputObject) return $null -ne (Get-Prop $InputObject 'nativeWindowHandle' $null)}
function Get-ObservationWindow {param($InputObject,$Scope) return @{nativeWindowHandle=[int64](Get-Prop $InputObject 'nativeWindowHandle' 0)}}
function Set-WindowForeground {param($Element) if($script:FailActivate){return $false}; $N::Front=[int64]$Element.nativeWindowHandle; return $true}
function Assert-Equal {param($Actual,$Expected,$What) if($Actual -ne $Expected){throw "$What`: expected '$Expected', actual '$Actual'"}}
function Expect-Error {param([scriptblock]$Body,[string]$Pattern) $hit=$false;try{& $Body}catch{$hit=$true;if($_.Exception.Message -notmatch $Pattern){throw}};if(-not $hit){throw "Expected failure $Pattern"}}
# The user works in window 100 (process 1); DSH's target is window 200 (process 2).
function Scene {$N::Reset();$N::Pids[100]=1;$N::Pids[200]=2;$N::Front=100;$N::CursorX=500;$N::CursorY=600;$script:FailActivate=$false;$script:WcuSeries='["s",1]';$script:InputWindow=@{series=$null;hwnd=[int64]0;at=0}}
$target=[pscustomobject]@{nativeWindowHandle=200}
$checks=@()

# 1. A Low disruption click: the target comes forward, then the pointer and the foreground go back.
Scene
$script:WcuLowDisruption=$true
$state=Start-Input -InputObject $target -Hwnd 200
Assert-Equal $N::Front 200 'target in front for the input'
$N::CursorX=40;$N::CursorY=50;$state.moved=@{x=40;y=50}
$state.drain=$true;$N::PaintPolls=0
# This fake window clears on the fifth poll, independent of wall-clock time.
$result=[ordered]@{}
& {
  $waits=[Collections.Generic.List[int]]::new()
  function Start-Sleep {param([int]$Milliseconds) $waits.Add($Milliseconds)}
  Complete-Input $state $result
  Assert-Equal ($waits -join ',') '10,10,10,10' 'four waits while the window still has paint pending'
}
Assert-Equal $result.inputQueue $null 'a finished repaint needs no warning'
Assert-Equal ($N::PaintPolls -ge 5) $true 'foreground release waits while the repaint is pending'
Assert-Equal $result.foreground 'returned' 'foreground'; Assert-Equal $N::Front 100 'user window back in front'
Assert-Equal $result.pointer 'returned' 'pointer'; Assert-Equal "$($N::CursorX),$($N::CursorY)" '500,600' 'pointer back where the user left it'
Assert-Equal $script:InputWindow.hwnd 200 'input window remembered'; $checks+='borrow and give back'

# If the window is still painting at the real deadline, do not report a clean drain.
Scene
$state=Start-Input -InputObject $target -Hwnd 200
$state.drain=$true;$N::AlwaysPending=$true
$result=[ordered]@{};try{Complete-Input $state $result}finally{$N::AlwaysPending=$false}
Assert-Equal $result.inputQueue 'unconfirmed' 'repaint pending at deadline'
Assert-Equal $N::Front 100 'user window back even after a slow repaint'

# 2. The user moved the pointer meanwhile: it stays where they put it.
Scene
$state=Start-Input -InputObject $target -Hwnd 200;$state.moved=@{x=40;y=50};$N::CursorX=900;$N::CursorY=10
$result=[ordered]@{};Complete-Input $state $result
Assert-Equal $result.pointer 'left where the user moved it' 'pointer'; Assert-Equal "$($N::CursorX),$($N::CursorY)" '900,10' 'pointer untouched'; $checks+='user pointer wins'

# Foreground leaves the cursor at the action and still gives the window back.
Scene
$script:WcuLowDisruption=$false
$state=Start-Input -InputObject $target -Hwnd 200
$N::CursorX=40;$N::CursorY=50;$state.moved=@{x=40;y=50}
$result=[ordered]@{};Complete-Input $state $result
Assert-Equal $N::Sets 0 'foreground mode does not reposition the cursor'
Assert-Equal "$($N::CursorX),$($N::CursorY)" '40,50' 'pointer stays at the action'
Assert-Equal $result.foreground 'returned' 'user window back in front'
$checks+='foreground pointer stays'

# 3. activate:true keeps the target in front.
Scene
$state=Start-Input -InputObject ([pscustomobject]@{nativeWindowHandle=200;activate=$true}) -Hwnd 200
$result=[ordered]@{};Complete-Input $state $result
Assert-Equal $result.foreground 'kept in front (activate:true)' 'foreground'; Assert-Equal $N::Front 200 'target stays'; Assert-Equal $N::Gives 0 'no switch'; $checks+='activate keeps'

# 4. A menu, or a list or dialog the action opened, keeps the target in front.
Scene
$state=Start-Input -InputObject $target -Hwnd 200;$N::Menu=$true
$result=[ordered]@{};Complete-Input $state $result
Assert-Equal $N::Front 200 'menu keeps the target'; Assert-Equal $N::Gives 0 'no switch with a menu open'
Scene
$N::Popups.Add(300)
$state=Start-Input -InputObject $target -Hwnd 200;$N::Popups.Add(301)
$result=[ordered]@{};Complete-Input $state $result
Assert-Equal $N::Front 200 'new popup keeps the target'
Scene
$N::Popups.Add(300)
$state=Start-Input -InputObject $target -Hwnd 200
$result=[ordered]@{};Complete-Input $state $result
Assert-Equal $result.foreground 'returned' 'a popup that was there before does not count'; $checks+='menus and new popups keep'

# 5. The user switched to another app meanwhile: left alone.
Scene
$N::Pids[400]=3
$state=Start-Input -InputObject $target -Hwnd 200;$N::Front=400
$result=[ordered]@{};Complete-Input $state $result
Assert-Equal $result.foreground 'left: another window is in front now' 'foreground'; Assert-Equal $N::Front 400 'user choice kept'; $checks+='user switch wins'

# 6. Nothing borrowed when the target was already in front, or Windows refuses.
Scene
$N::Front=200
$state=Start-Input -InputObject $target -Hwnd 200
$result=[ordered]@{};Complete-Input $state $result
Assert-Equal $result.Contains('foreground') $false 'no foreground report'; Assert-Equal $N::Gives 0 'no switch'
Scene
$state=Start-Input -InputObject $target -Hwnd 200;$N::RefuseGive=$true
$result=[ordered]@{};Complete-Input $state $result
Assert-Equal $result.foreground 'kept in front: Windows refused to switch back' 'refused'
Scene
$script:FailActivate=$true
Expect-Error {Start-Input -InputObject $target -Hwnd 200} 'could not be brought to the foreground'; $checks+='no borrow / refused'

# 7. Input without a target follows the window DSH used last in this series.
Scene
Assert-Equal (Resolve-InputWindow ([pscustomobject]@{})) 100 'no history: the window in front'
$script:InputWindow=@{series='["s",1]';hwnd=[int64]200;at=0}
Assert-Equal (Resolve-InputWindow ([pscustomobject]@{})) 200 'same series: the last input window'
$script:WcuSeries='["s",2]'
Assert-Equal (Resolve-InputWindow ([pscustomobject]@{})) 100 'next turn: the window in front'
$script:WcuSeries=$null;$script:InputWindow=@{series=$null;hwnd=[int64]200;at=[DateTimeOffset]::Now.ToUnixTimeMilliseconds()}
Assert-Equal (Resolve-InputWindow ([pscustomobject]@{})) 200 'no host series: recent input window'
$script:InputWindow.at=0
Assert-Equal (Resolve-InputWindow ([pscustomobject]@{})) 100 'no host series: stale after two minutes'
$script:WcuSeries='["s",1]';$script:InputWindow=@{series='["s",1]';hwnd=[int64]250;at=0}
Assert-Equal (Resolve-InputWindow ([pscustomobject]@{})) 100 'closed window: the window in front'; $checks+='targetless input follows DSH'

# 7b. Each result can say how its window was chosen (issue #82).
Scene
[void](Resolve-InputWindow ([pscustomobject]@{})); Assert-Equal $script:InputWindowVia 'front window' 'no target, no DSH window yet'
$script:InputWindow=@{series='["s",1]';hwnd=[int64]200;at=0}
[void](Resolve-InputWindow ([pscustomobject]@{})); Assert-Equal $script:InputWindowVia 'last DSH window' 'no target, DSH window this turn'
[void](Resolve-InputWindow $target); Assert-Equal $script:InputWindowVia 'window target' 'explicit target'; $checks+='window choice reported'

# 7c. A background element action (set_value on a field) makes its window the
# one that a following keypress without a target goes to, not the window in front.
Scene
Set-WorkWindow 200
Assert-Equal (Resolve-InputWindow ([pscustomobject]@{})) 200 'after a background action: its window'
Assert-Equal $script:InputWindowVia 'last DSH window' 'reported as DSH window'
Set-WorkWindow 0
Assert-Equal $script:InputWindow.hwnd 200 'no window: nothing changes'; $checks+='background action sets the work window'

# 7d. Where keys go: window, process, title and how it was chosen; the focused
# control is read only from a window in front that answers messages.
Scene
$destination=Get-KeyDestination 200 'last DSH window'
Assert-Equal $destination.nativeWindowHandle 200 'destination window'; Assert-Equal $destination.processId 2 'destination process'
Assert-Equal $destination.title 'Notification' 'destination title'; Assert-Equal $destination.via 'last DSH window' 'destination via'
Assert-Equal $destination.Contains('focus') $false 'background window: no focus read'; Assert-Equal $N::ResponsiveCalls 0 'background window: not even probed'
$N::Front=200
$destination=Get-KeyDestination 200 'window target'
Assert-Equal $N::ResponsiveCalls 1 'window in front is probed first'; Assert-Equal $destination.Contains('focus') $false 'hung window: no UIA read'; $checks+='key destination'

# 8. The point must show the target or its owned window, never a sibling of the same process.
Scene
$N::AtPoint=200; Assert-PointOnTarget 10 10 200
$N::Pids[210]=2;$N::AtPoint=210; Expect-Error {Assert-PointOnTarget 10 10 200} 'POINT_COVERED'
$N::Pids[211]=2;$N::AtPoint=211; Assert-PointOnTarget 10 10 200
$N::Pids[500]=4;$N::AtPoint=500; Expect-Error {Assert-PointOnTarget 10 10 200} 'POINT_COVERED'; $checks+='covered point refused'
Assert-Equal $N::SentBack 0 'windows of other programs are never moved'
# DSH's own window (process 9), on top in its corner, steps back for a point it covers.
$hostBefore=$env:WCU_HOST_UI_PID
try {
  $env:WCU_HOST_UI_PID='9'
  # Only while DSH's window is in its corner: otherwise it is left as it is.
  $script:WcuHostCompact=$false
  Scene;$N::SentBack=0;$N::Stuck=$false;$N::Pids[900]=9;$N::AtPoint=900;$N::Beneath=200
  Expect-Error {Assert-PointOnTarget 10 10 200} 'POINT_COVERED'; Assert-Equal $N::SentBack 0 'DSH outside its corner is never moved'
  $script:WcuHostCompact=$true
  Scene;$N::SentBack=0;$N::Stuck=$false;$N::Pids[900]=9;$N::AtPoint=900;$N::Beneath=200
  $N::Reported=0; Assert-PointOnTarget 10 10 200; Assert-Equal $N::SentBack 900 'DSH steps back for a point it covers'; Assert-Equal $N::Reported 1 'the helper hears of the point first'
  Scene;$N::SentBack=0;$N::Stuck=$true;$N::Pids[900]=9;$N::AtPoint=900;$N::Beneath=200
  Expect-Error {Assert-PointOnTarget 10 10 200} 'POINT_COVERED'; Assert-Equal $N::SentBack 900 'a DSH window that stays put still refuses the point'
  Scene;$N::SentBack=0;$N::Stuck=$false;$N::Pids[900]=9;$N::AtPoint=900;$N::Beneath=500;$N::Pids[500]=4
  Expect-Error {Assert-PointOnTarget 10 10 200} 'POINT_COVERED'; Assert-Equal $N::SentBack 900 'what shows beneath DSH must still be the target'
} finally { $env:WCU_HOST_UI_PID=$hostBefore; $script:WcuHostCompact=$false }
$checks+='DSH steps aside'

# 9. Keys never go to a window that took the foreground in between.
Scene
$state=Start-Input -InputObject $target -Hwnd 200; Assert-InFront $state
$N::Pids[400]=3;$N::Front=400; Expect-Error {Assert-InFront $state} 'no longer in front'; $checks+='keys fail closed'

# 10. A UIA provider that brings its app forward or moves the pointer to do a
# background action gives both back; an opened list keeps the app in front.
$element=[pscustomobject]@{Current=[pscustomobject]@{ProcessId=2;BoundingRectangle=[pscustomobject]@{IsEmpty=$false;X=30;Y=40;Width=20;Height=20}}}
Scene
$value=Invoke-Guarded { $N::Front=200;$N::CursorX=40;$N::CursorY=50;'Invoke' } $element
Assert-Equal $value 'Invoke' 'pattern result'; Assert-Equal $N::Front 100 'foreground given back'; Assert-Equal "$($N::CursorX),$($N::CursorY)" '500,600' 'pointer given back'
Assert-Equal $script:BackgroundReport.foreground 'returned (the app had come forward)' 'report'
Scene
Invoke-Guarded { $N::Front=200;$N::Popups.Add(301);'ExpandCollapse' } $element | Out-Null
Assert-Equal $N::Front 200 'an opened list keeps the app in front'
Scene
Invoke-Guarded { $N::CursorX=900;$N::CursorY=900;'Invoke' } $element | Out-Null
Assert-Equal "$($N::CursorX),$($N::CursorY)" '900,900' 'a pointer the user moved elsewhere is left alone'
Scene
Invoke-Guarded { 'Toggle' } $element | Out-Null
Assert-Equal $N::Gives 0 'nothing to give back'; $checks+='UIA guard'

# 11. Low disruption (#82): closed or PID-reassigned recorded work window refuses untargeted input instead of falling back to user's front window.
Scene
$script:WcuLowDisruption=$true
$script:WcuSeries='["s",1]'
$script:InputWindow=@{series='["s",1]';hwnd=[int64]250;pid=[uint32]2;at=0}
Expect-Error {Resolve-InputWindow ([pscustomobject]@{})} 'INPUT_TARGET_LOST'
$script:InputWindow=@{series='["s",1]';hwnd=[int64]200;pid=[uint32]99;at=0}
Expect-Error {Resolve-InputWindow ([pscustomobject]@{})} 'INPUT_TARGET_LOST'
$script:InputWindow=@{series='["s",1]';hwnd=[int64]200;pid=[uint32]2;at=0}
Assert-Equal (Resolve-InputWindow ([pscustomobject]@{})) 200 'same live HWND and PID resolves cleanly'
$script:InputWindow=@{series=$null;hwnd=[int64]0;pid=[uint32]0;at=0}
Assert-Equal (Resolve-InputWindow ([pscustomobject]@{})) 100 'no recorded work window yet still resolves front window (unconfirmed)'
$checks+='lost or reassigned work window refused in quiet'

# 12. Low disruption (#82): minimized target window stays minimized and refuses real input.
Scene
$script:WcuLowDisruption=$true
$N::Iconic=$true
Expect-Error {Start-Input -InputObject $target -Hwnd 200} 'WCU_TARGET_MINIMIZED'
Assert-Equal $N::Front 100 'minimized refusal never steals foreground'
$checks+='minimized target kept minimized'

# 13. Low disruption (#28): user switching foreground away between batch steps stops without reclaiming focus.
Scene
$script:WcuLowDisruption=$true
$N::Pids[400]=3; $N::Front=400
$script:BatchBorrowedForeground=@{series='["s",1]';user=[int64]100;target=[int64]200;at=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()}
Expect-Error {Start-Input -InputObject ([pscustomobject]@{nativeWindowHandle=200;_wcuBatchStep=$true}) -Hwnd 200} 'WCU_USER_SWITCHED_WINDOW'
Assert-Equal $N::Front 400 'user chosen window remains in front'
Assert-Equal $N::ReleaseCalls 1 'plugin-owned input released on user switch abort'
# Owned popup of target (211 -> owner 200) is NOT treated as a user switch.
Scene
$script:WcuLowDisruption=$true
$N::Pids[211]=2; $N::Front=211
$script:BatchBorrowedForeground=@{series='["s",1]';user=[int64]100;target=[int64]200;at=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()}
$stPopup=Start-Input -InputObject ([pscustomobject]@{nativeWindowHandle=200;_wcuBatchStep=$true}) -Hwnd 200
Assert-Equal $stPopup.activePopup 211 'owned popup continues batch cleanly'
$script:WcuLowDisruption=$false
$checks+='batch user switch respected'

Write-Output ('PASS less takeover: '+($checks -join ', ')+' (fake APIs only)')
