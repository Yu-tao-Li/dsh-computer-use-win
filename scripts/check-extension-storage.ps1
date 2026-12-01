# A relocated DSH home can inherit read/write access for all users of a drive.
# Verify the folder before writing executable host files or a native pipe secret.
param([Parameter(Mandatory)][string]$Root)
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
try { $trusted = @($identity.User.Value, 'S-1-5-18', 'S-1-5-32-544', 'S-1-3-0', 'S-1-3-4') }
finally { $identity.Dispose() }
$rights = [Security.AccessControl.FileSystemRights]'ReadData,WriteData,AppendData,DeleteSubdirectoriesAndFiles,Delete,ChangePermissions,TakeOwnership'
foreach ($item in @($Root, (Join-Path $Root 'browser-host'), (Join-Path $Root 'browser-host\secret'), (Join-Path $Root 'browser-extension'))) {
  if (-not (Test-Path -LiteralPath $item -ErrorAction Stop)) { continue }
  $entry = Get-Item -Force -LiteralPath $item
  $acl = if ($PSVersionTable.PSEdition -eq 'Core') { [IO.FileSystemAclExtensions]::GetAccessControl($entry) } else { $entry.GetAccessControl() }
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) { throw 'The plugin data folder must be owned by your account or local administrators.' }
  foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    if ($rule.AccessControlType -eq 'Allow' -and ($rule.FileSystemRights -band $rights) -and $rule.IdentityReference.Value -notin $trusted) {
      throw 'Use a private NTFS folder for DSH data. Other accounts have access to the browser connector files.'
    }
  }
}
