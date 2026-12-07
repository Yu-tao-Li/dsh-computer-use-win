# A stand-in for DSH's own window in takeover-native.mjs: a plain window that
# never takes focus. When the flag file appears it sends itself to the bottom
# of the stack, as the backend does for a point DSH's window covers. No Form
# subclass is compiled, so it runs in Windows PowerShell and PowerShell 7.
param([Parameter(Mandatory=$true)][string]$Flag,[switch]$Maximized)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -WarningAction SilentlyContinue -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class WcuTestHostNative {
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int command);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
}
'@
$form = New-Object System.Windows.Forms.Form
$form.Text = 'DSH takeover test host'; $form.StartPosition = 'Manual'
$form.Bounds = New-Object System.Drawing.Rectangle 120, 120, 900, 700
$handle = $form.Handle
# SW_SHOWNOACTIVATE: shown without taking focus.
[void][WcuTestHostNative]::ShowWindow($handle, 4)
# SW_MAXIMIZE when asked: a DSH window that was maximized before the turn.
# Maximizing activates it; the window that was in front gets the focus back.
if ($Maximized) {
  $front = [WcuTestHostNative]::GetForegroundWindow()
  [void][WcuTestHostNative]::ShowWindow($handle, 3)
  if ($front -ne [IntPtr]::Zero -and $front -ne $handle) { [void][WcuTestHostNative]::SetForegroundWindow($front) }
}
$poll = New-Object System.Windows.Forms.Timer
$poll.Interval = 50
$poll.Add_Tick({
  if (-not (Test-Path -LiteralPath $Flag)) { return }
  Remove-Item -LiteralPath $Flag
  # HWND_BOTTOM; no move, size or activation.
  [void][WcuTestHostNative]::SetWindowPos($handle, [IntPtr]1, 0, 0, 0, 0, 0x0013)
})
$poll.Start()
$image = [Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
[Console]::Out.WriteLine('WCU_TEST_HOST ' + (@{ hwnd = $handle.ToInt64(); exe = $image } | ConvertTo-Json -Compress))
[Console]::Out.Flush()
[System.Windows.Forms.Application]::Run()
