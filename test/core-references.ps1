# Add-Type references for helper sources on both runtimes, as the backend and
# the takeover helper use them. PowerShell 7 needs the .NET reference
# assemblies and the split Windows Forms and drawing assemblies.
function Get-HelperReferences {
  param([string[]]$Extra = @())
  if ($PSVersionTable.PSEdition -ne 'Core') {
    $list = @('System.Windows.Forms', 'System.Drawing')
    if ($Extra) { $list += $Extra }
    return @($list | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -Unique)
  }
  $list = @(Get-ChildItem -LiteralPath (Join-Path $PSHOME 'ref') -Filter '*.dll' | ForEach-Object { $_.FullName })
  foreach ($typeName in @('System.Windows.Forms.Form', 'System.Drawing.Graphics', 'System.Drawing.Size')) {
    $t = $typeName -as [type]
    if ($null -ne $t -and $t.Assembly -and $t.Assembly.Location) { $list += $t.Assembly.Location }
  }
  foreach ($asm in @('System.Windows.Forms', 'System.Windows.Forms.Primitives', 'System.Drawing.Common', 'Microsoft.Win32.SystemEvents')) {
    try {
      $loc = [System.Reflection.Assembly]::Load($asm).Location
      if ($loc) { $list += $loc }
    } catch {}
  }
  $list += @(Get-ChildItem -LiteralPath $PSHOME -Filter 'System.Private.Windows*.dll' | ForEach-Object { $_.FullName })
  if ($Extra) { $list += $Extra }
  return @($list | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -Unique)
}

function Get-NetFxFrameworkDir {
  $fw = try { [System.Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory().TrimEnd('\') } catch { $null }
  if ([string]::IsNullOrWhiteSpace($fw) -or -not (Test-Path -LiteralPath (Join-Path $fw 'csc.exe'))) {
    $sysRoot = if (-not [string]::IsNullOrWhiteSpace($env:SystemRoot)) { $env:SystemRoot } else { 'C:\Windows' }
    $fw = Join-Path $sysRoot 'Microsoft.NET\Framework64\v4.0.30319'
    if (-not (Test-Path -LiteralPath (Join-Path $fw 'csc.exe'))) {
      $fw = Join-Path $sysRoot 'Microsoft.NET\Framework\v4.0.30319'
    }
  }
  return $fw
}

function Get-WindowsPowerShellExe {
  $sysRoot = if (-not [string]::IsNullOrWhiteSpace($env:SystemRoot)) { $env:SystemRoot } else { 'C:\Windows' }
  return (Join-Path $sysRoot 'System32\WindowsPowerShell\v1.0\powershell.exe')
}
