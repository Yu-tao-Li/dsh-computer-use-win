# Exercise the actual backend function bodies with a fake native API.
# No user32 calls, clipboard access, or physical mouse/keyboard input.
$ErrorActionPreference = 'Stop'
$source = Join-Path $PSScriptRoot '../scripts/windows-uia.ps1'
$tokens = $null
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($source, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw 'Backend PowerShell source did not parse.' }
$names = @('Get-ButtonFlags', 'Click-At', 'Move-ToPoint', 'Type-Text')
foreach ($name in $names) {
  $function = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
  if ($null -eq $function) { throw "Missing function: $name" }
  # Bind clipboard/keys to unambiguous test types. PowerShell 7 may resolve the
  # real WinForms assembly before a same-name Add-Type fixture on some runners.
  $body = $function.Extent.Text.Replace('[System.Windows.Forms.Clipboard]', '[WcuTestClipboard]').Replace('[System.Windows.Forms.SendKeys]', '[WcuTestSendKeys]').Replace('System.Windows.Forms.DataObject', 'WcuTestDataObject')
  Invoke-Expression $body
}
Add-Type -TypeDefinition @'
public static class WindowsComputerUseNative {
 public static bool SendKeyChord(string[] keys){WcuTestSendKeys.SendWait("^"+keys[1]);return true;}
  public struct POINT { public int x, y; }
  public static bool MoveOk = true, CursorOk = true;
  public static uint PressResult = 1, ReleaseResult = 1;
  public static int Calls, MoveCalls;
  public const int MOUSEEVENTF_LEFTDOWN = 2, MOUSEEVENTF_LEFTUP = 4;
  public const int MOUSEEVENTF_RIGHTDOWN = 8, MOUSEEVENTF_RIGHTUP = 16;
  public const int MOUSEEVENTF_MIDDLEDOWN = 32, MOUSEEVENTF_MIDDLEUP = 64;
  public static System.IntPtr GetForegroundWindow() { return System.IntPtr.Zero; }
  public static System.IntPtr FocusedWindow(System.IntPtr hwnd) { return System.IntPtr.Zero; }
  public static bool SetCursorPos(int x, int y) { MoveCalls++; return MoveOk; }
  // The point is reported to the takeover helper, and in Foreground mode the pointer glides there first.
  public static void ShowAgentPointer(int helper, int x, int y, bool click) { }
  public static void GlideCursor(int x, int y) { }
  public static bool GetCursorPos(ref POINT point) { return CursorOk; }
  public static uint SendClick(int x, int y, uint down, uint up) {
    if (!MoveOk) return 0;
    if (PressResult == 0) { Calls++; return 1; }
    Calls += ReleaseResult == 0 ? 3 : 2;
    return ReleaseResult == 0 ? 2U : 3U;
  }
  public static uint SendMouseEvent(int x, int y, uint flags, int data) {
    Calls++; return flags == MOUSEEVENTF_LEFTDOWN ? PressResult : ReleaseResult;
  }
}
  public class WcuTestDataObject {
    public System.Collections.Generic.Dictionary<string, object> Data = new System.Collections.Generic.Dictionary<string, object>();
    public void SetData(string format, bool convert, object value) { Data[format] = value; }
  }
  public static class WcuTestClipboard {
    public static string LastText;
    public static object GetDataObject() { return null; }
    public static void SetText(string value) { LastText = value; }
    public static void SetDataObject(object data, bool copy) { object text; ((WcuTestDataObject)data).Data.TryGetValue("UnicodeText", out text); LastText = text as string; }
    public static void Clear() {}
  }
  public static class WcuTestSendKeys {
    public static string LastKeys;
    public static void SendWait(string keys) { LastKeys = keys; }
  }
'@
$script:FailDelay = $false
function Assert-PointOnTarget {param($X,$Y,$Target,$State)}
function Test-Failsafe { return $true }
function Begin-ClipboardLease {
  param($Text,$RestoreClipboard)
  [WcuTestClipboard]::LastText=$Text
  $lease=[pscustomobject]@{IsCompleted=$true;Restored=$true;RestorationFailed=$false;NativePasteCompleted=$false}
  $lease|Add-Member ScriptMethod Complete {param($Timeout) return $true}
  $lease|Add-Member ScriptMethod MarkPasteSent {param($Hwnd)}; $lease|Add-Member ScriptMethod Dispose {}
  $lease|Add-Member ScriptMethod TryPasteNative {param($Hwnd) if($script:NativePasteFails){throw 'NATIVE_PASTE_TIMEOUT'};$this.NativePasteCompleted=[bool]$script:UseNativePaste;return $this.NativePasteCompleted}
  return $lease
}
function Start-Sleep { param([int]$Milliseconds) if ($script:FailDelay -and $Milliseconds -eq 30) { throw 'SIMULATED_DELAY_FAILURE' } }
function Assert-Error { param([scriptblock]$Body, [string]$Pattern)
  $caught = $false
  try { & $Body } catch { $caught = $true; if ($_.Exception.Message -notmatch $Pattern) { throw } }
  if (-not $caught) { throw "Expected error: $Pattern" }
}
[WindowsComputerUseNative]::MoveOk = $false
Assert-Error { Move-ToPoint 1 2 } 'COMPUTER_USE_INPUT_UNAVAILABLE'
Assert-Error { Click-At 1 2 } 'COMPUTER_USE_INPUT_UNAVAILABLE'
if ([WindowsComputerUseNative]::Calls -ne 0) { throw 'Mouse input was sent after positioning failed.' }
[WindowsComputerUseNative]::MoveCalls = 0
Type-Text 'test'
if ([WindowsComputerUseNative]::MoveCalls -ne 0) { throw 'Typing must not reposition the shared pointer.' }
if ([WcuTestClipboard]::LastText -ne 'test' -or [WcuTestSendKeys]::LastKeys -ne '^v') { throw 'Expected simulated paste without cursor movement.' }
$script:UseNativePaste=$true
[WcuTestSendKeys]::LastKeys='no keyboard input'
Type-Text 'native test'
if ([WcuTestSendKeys]::LastKeys -ne 'no keyboard input' -or -not $script:LastPasteInfo.clipboardPasteCompleted) { throw 'Native paste must complete without sending Ctrl+V again.' }
$script:NativePasteFails=$true
Assert-Error {Type-Text 'native timeout'} 'NATIVE_PASTE_TIMEOUT'
if ([WcuTestSendKeys]::LastKeys -ne 'no keyboard input') { throw 'An ambiguous native timeout must never replay the paste through the keyboard.' }
$script:UseNativePaste=$false;$script:NativePasteFails=$false
[WindowsComputerUseNative]::MoveOk = $true
[WindowsComputerUseNative]::CursorOk = $false
Assert-Error { Type-Text 'test' } 'COMPUTER_USE_INPUT_UNAVAILABLE'
[WindowsComputerUseNative]::CursorOk = $true
[WindowsComputerUseNative]::PressResult = 0
Assert-Error { Click-At 1 2 } 'Windows rejected mouse input'
[WindowsComputerUseNative]::PressResult = 1
[WindowsComputerUseNative]::ReleaseResult = 0
Assert-Error { Click-At 1 2 } 'Windows rejected mouse release'
[WindowsComputerUseNative]::ReleaseResult = 1
[WindowsComputerUseNative]::Calls = 0
Click-At 1 2
if ([WindowsComputerUseNative]::Calls -ne 2) { throw 'Expected one successful press and release.' }
Write-Output 'PASS atomic click input/release failures without replay and clipboard input-desktop checks; fake native API only'
