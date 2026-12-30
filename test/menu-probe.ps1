# Only synthetic WPF controls inside a fresh GitHub Windows VM.
$ErrorActionPreference='Stop'
Add-Type -AssemblyName PresentationFramework
$window = New-Object Windows.Window
$window.Title = "WCU local task verification"
$window.Width = 480
$window.Height = 330
$stack = New-Object Windows.Controls.StackPanel
$window.Content = $stack
$menu = New-Object Windows.Controls.Menu
$top = New-Object Windows.Controls.MenuItem
$top.Header = 'Delete menu'
$sub = New-Object Windows.Controls.MenuItem
$sub.Header = 'Remove sample'
[void]$top.Items.Add($sub)
[void]$menu.Items.Add($top)
[void]$stack.Children.Add($menu)
$top.add_SubmenuOpened({[Console]::WriteLine('EVENT expanded')})
$top.add_SubmenuClosed({[Console]::WriteLine('EVENT collapsed')})
$sub.add_Click({[Console]::WriteLine('EVENT unintended')})
foreach ($name in @('Delete test one','Remove test two','Uninstall test three','Safe receipt')) {
  $btn = New-Object Windows.Controls.Button
  $btn.Content = $name
  $btn.Height = 40
  $btn.add_Click({[Console]::WriteLine('EVENT '+$this.Content)})
  [void]$stack.Children.Add($btn)
}
$window.add_ContentRendered({[Console]::WriteLine('READY '+(New-Object Windows.Interop.WindowInteropHelper $window).Handle.ToInt64())})
[void]$window.ShowDialog()
