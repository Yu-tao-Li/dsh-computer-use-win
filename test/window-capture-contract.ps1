# Exercise the actual screen-crop eligibility logic without reading the desktop.
$ErrorActionPreference = 'Stop'
$source = [IO.File]::ReadAllText((Join-Path $PSScriptRoot '../scripts/windows-uia.ps1'), [Text.Encoding]::UTF8)
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw 'Backend source did not parse' }
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
public static class WindowsComputerUseNative {
  public struct RECT { public int left, top, right, bottom; }
  public static long Foreground = 42;
  public static long[] Order = new long[] {42};
  public static Dictionary<long,RECT> Bounds = new Dictionary<long,RECT>();
  public static Dictionary<long,long> Owners = new Dictionary<long,long>();
  public static HashSet<long> Hidden = new HashSet<long>();
  public static HashSet<long> Minimized = new HashSet<long>();
  public static int PrintCalls = 0, FrameShift = 0;
  public static IntPtr GetForegroundWindow() { return new IntPtr(Foreground); }
  public static IntPtr GetWindow(IntPtr h,uint command) { long owner;return new IntPtr(Owners.TryGetValue(h.ToInt64(),out owner)?owner:0); }
  public static IntPtr[] TopLevelWindows() { return Array.ConvertAll(Order, h => new IntPtr(h)); }
  public static bool IsWindowVisible(IntPtr h) { return !Hidden.Contains(h.ToInt64()); }
  public static bool IsIconic(IntPtr h) { return Minimized.Contains(h.ToInt64()); }
  public static bool GetWindowRect(IntPtr h, out RECT r) {
    if(h.ToInt64()==42){r=new RECT{left=93+FrameShift,top=91,right=507+FrameShift,bottom=409};return true;}
    return Bounds.TryGetValue(h.ToInt64(), out r);
  }
  public static RECT PrintWindowRect(IntPtr hwnd, RECT outer) { return outer; }
  public static bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags) { PrintCalls++; return false; }
  public static int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out RECT r, int size) {
    r = new RECT {left=100+FrameShift,top=100,right=500+FrameShift,bottom=400}; return 0;
  }
  public static void Overlay(int left, int top, int right, int bottom) {
    Bounds[99] = new RECT {left=left,top=top,right=right,bottom=bottom};
  }
}
'@
$def = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Test-WindowScreenCapture' }, $true)
if ($null -eq $def) { throw 'Missing screen capture guard' }
. ([scriptblock]::Create($def.Extent.Text))
$ownerDef=$ast.Find({param($n)$n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Test-InputWindow'},$true)
. ([scriptblock]::Create($ownerDef.Extent.Text))
$bounds = @{x=100;y=100;width=400;height=300}
$virtual = @{Left=0;Top=0;Right=1000;Bottom=800}
function Check([bool]$Expected, [string]$Label, $TargetBounds=$bounds) {
  $actual = Test-WindowScreenCapture -Hwnd 42 -Bounds $TargetBounds -VirtualScreen $virtual
  if ($actual -ne $Expected) { throw "${Label}: expected $Expected; got $actual" }
}
Check $true 'Unobstructed foreground crop'
[WindowsComputerUseNative]::Foreground = 99
Check $false 'Background target'
[WindowsComputerUseNative]::Foreground = 42
Check $false 'Off-screen target' @{x=900;y=100;width=400;height=300}
Check $false 'Empty target' @{x=100;y=100;width=0;height=300}
Check $false 'Unknown target geometry' $null
[WindowsComputerUseNative]::Order = @(99,42)
[WindowsComputerUseNative]::Overlay(120,120,300,250)
Check $false 'Unowned overlapping window, even from the same process'
[WindowsComputerUseNative]::Owners[99]=42
[WindowsComputerUseNative]::Foreground=99
Check $true 'Owned dialog remains visible in the target crop'
[WindowsComputerUseNative]::Owners[99]=77
[WindowsComputerUseNative]::Owners[77]=42
Check $true 'Nested owned dialog remains visible'
[WindowsComputerUseNative]::Owners.Remove(99)
[WindowsComputerUseNative]::Foreground=77
Check $false 'Foreign overlay above an owned foreground dialog still blocks the crop'
[WindowsComputerUseNative]::Owners.Clear()
[WindowsComputerUseNative]::Foreground=42
[WindowsComputerUseNative]::Order = @(42,99)
Check $true 'Window below target does not occlude it'
[WindowsComputerUseNative]::Order = @(99,42)
[WindowsComputerUseNative]::Overlay(500,100,700,400)
Check $true 'Touching edges are not an overlap'
[WindowsComputerUseNative]::Overlay(499,100,700,400)
Check $false 'One-pixel overlap'
[void][WindowsComputerUseNative]::Hidden.Add(99)
Check $true 'Hidden overlay ignored'
[WindowsComputerUseNative]::Hidden.Clear()
[void][WindowsComputerUseNative]::Minimized.Add(99)
Check $true 'Minimized overlay ignored'
[WindowsComputerUseNative]::Minimized.Clear()
[WindowsComputerUseNative]::Bounds.Clear()
Check $false 'Overlay with unknown bounds is inconclusive'
[WindowsComputerUseNative]::Order = @(42)
[void][WindowsComputerUseNative]::Hidden.Add(42)
Check $false 'Hidden target'
[WindowsComputerUseNative]::Hidden.Clear()
[void][WindowsComputerUseNative]::Minimized.Add(42)
Check $false 'Minimized target'
[WindowsComputerUseNative]::Minimized.Clear()
[WindowsComputerUseNative]::Order = @()
Check $false 'Target disappeared during enumeration'
$virtual = @{Left=-1000;Top=-800;Right=1000;Bottom=800}
[WindowsComputerUseNative]::Order = @(42)
Check $true 'Negative virtual-desktop coordinates' @{x=-900;y=-700;width=400;height=300}
Write-Output 'PASS foreground, Z order, overlays, visibility, geometry, disappearance and virtual-desktop screen-crop guards (fake native APIs only)'

# Use real bitmap encoding/scaling with synthetic pixels. No CopyFromScreen
# reaches user32, and no window is created or activated by these routing tests.
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
$drawingReferences = @([Drawing.Graphics].Assembly.Location, [Drawing.Size].Assembly.Location) | Select-Object -Unique
Add-Type -ReferencedAssemblies $drawingReferences -TypeDefinition @'
using System;
using System.Drawing;
public class FixtureGraphics : IDisposable {
  private Graphics g;
  public static Action DuringCopy;
  public static FixtureGraphics FromImage(Image image) { return new FixtureGraphics {g=Graphics.FromImage(image)}; }
  public IntPtr GetHdc() { return g.GetHdc(); }
  public void ReleaseHdc(IntPtr h) { g.ReleaseHdc(h); }
  public void CopyFromScreen(int x, int y, int dx, int dy, Size size) {
    g.Clear(Color.Blue);
    g.FillRectangle(Brushes.Red, 0, size.Height/2, size.Width, size.Height-size.Height/2);
    if (DuringCopy != null) DuringCopy();
  }
  public void DrawImage(Image image, int x, int y) { g.DrawImage(image,x,y); }
  public void DrawImage(Image image, int x, int y, int w, int h) { g.DrawImage(image,x,y,w,h); }
  public System.Drawing.Drawing2D.InterpolationMode InterpolationMode {set {g.InterpolationMode=value;}}
  public void Dispose() { g.Dispose(); }
}
'@
foreach ($name in @('Get-Prop','Invoke-Safe','Get-ExtendedFrameBounds','Try-PrintWindowCapture','Remove-TempFile','Remove-OldScreenshots','Capture-Screenshot')) {
  $definition = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name }, $true)
  if ($null -eq $definition) { throw "Missing capture function: $name" }
  $body = $definition.Extent.Text.Replace('[System.Drawing.Graphics]', '[FixtureGraphics]')
  $body = $body.Replace('[System.Windows.Forms.SystemInformation]::VirtualScreen', '([Drawing.Rectangle]::new(0,0,1000,800))')
  . ([scriptblock]::Create($body))
}
if ($env:TEMP -notmatch 'wcu-isolated-tests-') { throw 'Run bitmap routing through test/run-tests.mjs with an isolated TEMP directory' }
$target = @{nativeWindowHandle=42}
[WindowsComputerUseNative]::Foreground = 42
[WindowsComputerUseNative]::Order = @(42)
[WindowsComputerUseNative]::PrintCalls = 0
$shot = Capture-Screenshot -WindowElement $target -MaxWidth 200
if ($shot.method -ne 'screen-region' -or $shot.occludedPossible -ne $false -or
    $shot.imageScale -ne 0.5 -or [WindowsComputerUseNative]::PrintCalls -ne 0) { throw 'Clear crop must bypass PrintWindow and retain scale/occlusion metadata' }
$image = New-Object Drawing.Bitmap($shot.path)
try {
  if ($image.Width -ne 200 -or $image.Height -ne 150 -or $image.GetPixel(50,120).R -ne 255) { throw 'Lower-half pixels or downscaled geometry lost' }
} finally { $image.Dispose() }
[WindowsComputerUseNative]::Foreground = 99
$shot = Capture-Screenshot -WindowElement $target -MaxWidth 0
if ($shot.method -ne 'screen-region' -or $shot.occludedPossible -ne $true -or
    [WindowsComputerUseNative]::PrintCalls -ne 1) { throw 'Background PrintWindow failure must reach flagged screen fallback' }
[WindowsComputerUseNative]::Foreground = 42
[FixtureGraphics]::DuringCopy = { [WindowsComputerUseNative]::Foreground = 99 }
$shot = Capture-Screenshot -WindowElement $target -MaxWidth 0
if ($shot.occludedPossible -ne $true -or [WindowsComputerUseNative]::PrintCalls -ne 2) { throw 'Focus race must discard clear crop and use flagged fallback' }
[WindowsComputerUseNative]::Foreground = 42
[FixtureGraphics]::DuringCopy = { [WindowsComputerUseNative]::FrameShift = 1 }
$shot = Capture-Screenshot -WindowElement $target -MaxWidth 0
if ($shot.occludedPossible -ne $true -or [WindowsComputerUseNative]::PrintCalls -ne 3) { throw 'Geometry race must discard clear crop' }
[FixtureGraphics]::DuringCopy = $null
$script:WcuImageData = $false
[WindowsComputerUseNative]::FrameShift = 0
$fileOnly = Capture-Screenshot -WindowElement $target -MaxWidth 200
if ($fileOnly.Contains('base64') -or $fileOnly.bytes -le 0 -or -not (Test-Path -LiteralPath $fileOnly.path)) { throw 'File delivery must save pixels without encoding image data' }
$inline = Capture-Screenshot -WindowElement $target -MaxWidth 200 -IncludeImageData $true
if (-not $inline.base64) { throw 'Inline delivery must retain image data' }
$actual = [Convert]::ToBase64String([IO.File]::ReadAllBytes($fileOnly.path))
if ($actual -ne $inline.base64) { throw 'File-only and inline modes must retain identical PNG pixels' }
Write-Output 'PASS file-mode capture omits base64; explicit inline retains byte-identical PNG pixels'
# Issue #82: a minimized window captures as its title strip, so say so.
[void][WindowsComputerUseNative]::Minimized.Add(42)
$shot = Capture-Screenshot -WindowElement $target -MaxWidth 0
if ($shot.minimized -ne $true) { throw 'A capture of a minimized window must say minimized' }
[void][WindowsComputerUseNative]::Minimized.Remove(42)
$shot = Capture-Screenshot -WindowElement $target -MaxWidth 0
if ($shot.Contains('minimized')) { throw 'A capture of a shown window carries no minimized flag' }
Write-Output 'PASS a capture of a minimized window says minimized'
Write-Output 'PASS actual capture routing: full lower-half pixels, scaling, failed PrintWindow/unavailable WGC fallback, focus and geometry races (synthetic pixels only)'

# Explicit vision may use only the requested window, even when the normal
# screenshot command is permitted to return a flagged fallback.
[WindowsComputerUseNative]::Foreground = 99
try { Capture-Screenshot -WindowElement $target -WindowOnly; throw 'Expected window-only capture failure' }
catch { if ($_.Exception.Message -notlike 'WCU_VISUAL_CAPTURE*') { throw } }
try { Capture-Screenshot -WindowOnly; throw 'Expected missing target refusal' }
catch { if ($_.Exception.Message -notlike 'WCU_VISUAL_CAPTURE*') { throw } }

# Change the synthetic frame after Node authorized the target, before input.
$guardDef=$ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Confirm-VisualPoint'},$true)
. ([scriptblock]::Create($guardDef.Extent.Text))
function Get-ObservationWindow { return @{nativeWindowHandle=42;processId=123} }
$script:visualBytes=[byte[]](1,2,3)
$script:visualMethod='printwindow'
function Capture-Screenshot { return @{method=$script:visualMethod;bounds=@{x=-200;y=20;width=100;height=60};pngBytes=$script:visualBytes} }
function Get-ExtendedFrameBounds { return @{x=-200;y=20;width=100;height=60} }
$guard=@{pid=123;dx=10;dy=12;width=100;height=60;expires=[DateTimeOffset]::UtcNow.AddMinutes(1).ToUnixTimeMilliseconds()}
$sha=[Security.Cryptography.SHA256]::Create()
try { $guard.digest=[BitConverter]::ToString($sha.ComputeHash($script:visualBytes)).Replace('-','').ToLowerInvariant() } finally { $sha.Dispose() }
$actionArgs=@{_visualGuard=$guard;nativeWindowHandle=42}
$point=@{x=0;y=0}
Confirm-VisualPoint $actionArgs $point $false
if ($point.x -ne -190 -or $point.y -ne 32) { throw 'Visual target did not follow a translated window' }
try { Confirm-VisualPoint $actionArgs $point $true; throw 'Expected covered foreground refusal' }
catch { if ($_.Exception.Message -notlike 'WCU_VISUAL_STALE*') { throw } }
$script:visualMethod='screen-region'
Confirm-VisualPoint $actionArgs $point $true
$script:visualBytes[0]=4
try { Confirm-VisualPoint $actionArgs $point $false; throw 'Expected stale frame refusal' }
catch { if ($_.Exception.Message -notlike 'WCU_VISUAL_STALE*') { throw } }
Write-Output 'PASS window-only capture, translated visual targets, guarded foreground and dispatch-time stale-frame refusal'
