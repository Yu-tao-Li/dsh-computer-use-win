# A relocated DSH home can inherit read/write access for all users of a drive.
# Verify the folder before writing executable host files or a native pipe secret.
param([Parameter(Mandatory)][string]$Root)
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
try { $trusted = @($identity.User.Value, 'S-1-5-18', 'S-1-5-32-544', 'S-1-3-0', 'S-1-3-4') }
finally { $identity.Dispose() }
$rights = [Security.AccessControl.FileSystemRights]'ReadData,WriteData,AppendData,DeleteSubdirectoriesAndFiles,Delete,ChangePermissions,TakeOwnership'
$targets = @(
  @{ path = $Root; label = 'root' },
  @{ path = (Join-Path $Root 'browser-host'); label = 'browser-host' },
  @{ path = (Join-Path $Root 'browser-host\secret'); label = 'browser-host\secret' },
  @{ path = (Join-Path $Root 'browser-extension'); label = 'browser-extension' }
)
foreach ($target in $targets) {
  $item = $target.path
  if (-not (Test-Path -LiteralPath $item -ErrorAction Stop)) { continue }
  $entry = Get-Item -Force -LiteralPath $item
  $acl = if ($PSVersionTable.PSEdition -eq 'Core') { [IO.FileSystemAclExtensions]::GetAccessControl($entry) } else { $entry.GetAccessControl() }
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) { throw 'The plugin data folder must be owned by your account or local administrators.' }
  foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    if ($rule.AccessControlType -eq 'Allow' -and ($rule.FileSystemRights -band $rights) -and $rule.IdentityReference.Value -notin $trusted) {
      $source = if ($rule.IsInherited) { 'inherited' } else { 'explicit' }
      throw "Use a private NTFS folder for DSH data. Check $source Allow rule on $($target.label) ($($rule.FileSystemRights)). See README [WCU-ACL]."
    }
  }
}
