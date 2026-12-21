# A relocated DSH home can inherit read/write access for all users of a drive.
# Verify the folder before writing executable host files or a native pipe secret.
param([Parameter(Mandatory)][string]$Root)
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
try { $trusted = @($identity.User.Value, 'S-1-5-18', 'S-1-5-32-544', 'S-1-3-0', 'S-1-3-4') }
finally { $identity.Dispose() }
$rights = [Security.AccessControl.FileSystemRights]'ReadData,WriteData,AppendData,DeleteSubdirectoriesAndFiles,Delete,ChangePermissions,TakeOwnership'
# Include Win32 generic masks (GenericRead=0x80000000 | GenericWrite=0x40000000 | GenericAll=0x10000000 = 0xD0000000)
# so InheritOnly generic ACEs cannot bypass specific-right checks.
$rightsMask = [uint32]([int64][int]$rights -bor 0xD0000000L)
$fullRoot = [IO.Path]::GetFullPath($Root)
$rootPath = if ($fullRoot -match '^[A-Za-z]:\\$|^\\\\\?\\[A-Za-z]:\\$') { $fullRoot } else { $fullRoot.TrimEnd('\', '/') }

function Fail-StorageCheck {
  param([string]$Message)
  # Write directly to stderr so PowerShell 5.1 does not hard-wrap long SIDs at 120 columns.
  [Console]::Error.WriteLine($Message)
  exit 1
}

function Get-ItemNoFollow {
  param([string]$LiteralPath)
  try {
    return Get-Item -Force -LiteralPath $LiteralPath -ErrorAction Stop
  } catch [Management.Automation.ItemNotFoundException] {
    return $null
  } catch [IO.FileNotFoundException] {
    return $null
  } catch [IO.DirectoryNotFoundException] {
    return $null
  }
}

$wellKnownSidNames = @{
  'S-1-1-0' = 'Everyone'
  'S-1-5-2' = 'Network'
  'S-1-5-4' = 'Interactive'
  'S-1-5-6' = 'Service'
  'S-1-5-7' = 'Anonymous'
  'S-1-5-11' = 'Authenticated Users'
  'S-1-5-32-545' = 'BUILTIN\Users'
  'S-1-5-32-546' = 'BUILTIN\Guests'
}

$knownPublicLocalGroups = @{
  'CodexSandboxUsers' = 'CodexSandboxUsers'
}

function Resolve-LocalGroupTag {
  param(
    [Security.Principal.SecurityIdentifier]$SidObj,
    [string]$NtAccountValue
  )
  # Only classify local machine groups (never domain groups/users) using ADSI + strict
  # binary objectSid verification so no custom group name or username leaks and no csc.exe compiles.
  if ([string]::IsNullOrEmpty($NtAccountValue) -or -not $NtAccountValue.Contains('\')) { return $null }
  $parts = $NtAccountValue.Split('\', 2)
  $domain = $parts[0]
  $name = $parts[1]
  if ([string]::IsNullOrEmpty($name) -or -not [string]::Equals($domain, $env:COMPUTERNAME, [StringComparison]::OrdinalIgnoreCase)) {
    return $null
  }
  try {
    $expectedBytes = New-Object byte[] $SidObj.BinaryLength
    $SidObj.GetBinaryForm($expectedBytes, 0)
    $adsi = [ADSI]("WinNT://$env:COMPUTERNAME/$name,group")
    if ($null -eq $adsi -or $adsi.SchemaClassName -ne 'Group') { return $null }
    $rawSidProp = $adsi.Properties['objectSid']
    if ($null -eq $rawSidProp -or $null -eq $rawSidProp.Value) { return $null }
    $actualBytes = [byte[]]$rawSidProp.Value
    if ($actualBytes.Length -ne $expectedBytes.Length) { return $null }
    for ($i = 0; $i -lt $expectedBytes.Length; $i++) {
      if ($actualBytes[$i] -ne $expectedBytes[$i]) { return $null }
    }
    foreach ($knownKey in $knownPublicLocalGroups.Keys) {
      if ([string]::Equals($name, $knownKey, [StringComparison]::OrdinalIgnoreCase)) {
        return "[local group: $($knownPublicLocalGroups[$knownKey])]"
      }
    }
    return '[local group SID]'
  } catch {
    return $null
  }
}

function Format-UntrustedSid {
  param([string]$SidValue)
  if ($wellKnownSidNames.ContainsKey($SidValue)) {
    return "$SidValue ($($wellKnownSidNames[$SidValue]))"
  }
  try {
    $sidObj = New-Object Security.Principal.SecurityIdentifier($SidValue)
    $ntAccount = $sidObj.Translate([Security.Principal.NTAccount])
    $localGroupTag = Resolve-LocalGroupTag -SidObj $sidObj -NtAccountValue $ntAccount.Value
    if ($localGroupTag) {
      return "$SidValue $localGroupTag"
    }
    # Omit third-party NTAccount names so error strings flowing to logs never leak another local/domain username.
    return "$SidValue [account SID]"
  } catch [Security.Principal.IdentityNotMappedException] {
    return "$SidValue [unresolved SID]"
  } catch {
    return "$SidValue [unverified SID]"
  }
}

function Assert-EntryAclAndReparse {
  param([IO.FileSystemInfo]$Entry, [string]$Label)
  if (($Entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    Fail-StorageCheck "Use a private NTFS folder for DSH data. Reparse point is not allowed on $Label. See README [WCU-ACL]."
  }
  $acl = if ($PSVersionTable.PSEdition -eq 'Core') { [IO.FileSystemAclExtensions]::GetAccessControl($Entry) } else { $Entry.GetAccessControl() }
  $ownerSid = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
  if ($ownerSid -notin $trusted) {
    $ownerDesc = Format-UntrustedSid -SidValue $ownerSid
    Fail-StorageCheck "The plugin data folder must be owned by your account or local administrators. Check owner on $Label ($ownerDesc). See README [WCU-ACL]."
  }
  foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    $ruleMask = [uint32]([int64][int]$rule.FileSystemRights -band 0xFFFFFFFFL)
    $sidValue = $rule.IdentityReference.Value
    if ($rule.AccessControlType -eq 'Allow' -and (($ruleMask -band $rightsMask) -ne 0) -and $sidValue -notin $trusted) {
      $source = if ($rule.IsInherited) { 'inherited' } else { 'explicit' }
      $sidDesc = Format-UntrustedSid -SidValue $sidValue
      Fail-StorageCheck "Use a private NTFS folder for DSH data. Check $source Allow rule on $Label for $sidDesc ($($rule.FileSystemRights)). See README [WCU-ACL]."
    }
  }
}

# Walk EVERY existing ancestor of $rootPath top-down from volume root BEFORE
# touching $rootPath or any descendants so an ancestor junction/symlink is
# rejected without ever traversing through it.
$ancestors = New-Object 'System.Collections.Generic.List[string]'
$cursor = $rootPath
while ($true) {
  $parent = Split-Path -Parent $cursor
  if ([string]::IsNullOrEmpty($parent) -or $parent -eq $cursor) { break }
  $ancestors.Add($parent)
  $cursor = $parent
}
$ancestors.Reverse()
foreach ($ancestor in $ancestors) {
  $ancEntry = Get-ItemNoFollow -LiteralPath $ancestor
  if ($null -eq $ancEntry) { break }
  if (($ancEntry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    Fail-StorageCheck "Use a private NTFS folder for DSH data. Reparse point is not allowed on ancestor ($ancestor). See README [WCU-ACL]."
  }
  if (-not $ancEntry.PSIsContainer) {
    Fail-StorageCheck "Use a private NTFS folder for DSH data. Ancestor path must be a directory ($ancestor). See README [WCU-ACL]."
  }
}

# Inspect the root directory's own attributes BEFORE traversing any descendants
# so a symlink/junction at -Root is rejected immediately without dereferencing it.
$rootEntry = Get-ItemNoFollow -LiteralPath $rootPath
if ($null -eq $rootEntry) { exit 0 }
if (($rootEntry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
  Fail-StorageCheck "Use a private NTFS folder for DSH data. Reparse point is not allowed on root. See README [WCU-ACL]."
}
if (-not $rootEntry.PSIsContainer) {
  Fail-StorageCheck "Use a private NTFS folder for DSH data. Root path must be a directory. See README [WCU-ACL]."
}
Assert-EntryAclAndReparse -Entry $rootEntry -Label 'root'

function Assert-SubtreeSecurity {
  param([string]$DirPath, [string]$BaseLabel)
  $dirEntry = Get-ItemNoFollow -LiteralPath $DirPath
  if ($null -eq $dirEntry) { return }
  Assert-EntryAclAndReparse -Entry $dirEntry -Label $BaseLabel
  if (-not $dirEntry.PSIsContainer) {
    Fail-StorageCheck "Use a private NTFS folder for DSH data. Expected directory at $BaseLabel. See README [WCU-ACL]."
  }
  $queue = New-Object 'System.Collections.Generic.Queue[hashtable]'
  $queue.Enqueue(@{ path = $dirEntry.FullName; label = $BaseLabel })
  while ($queue.Count -gt 0) {
    $curr = $queue.Dequeue()
    foreach ($child in @(Get-ChildItem -LiteralPath $curr.path -Force -ErrorAction Stop)) {
      $childLabel = $curr.label + '\' + $child.Name
      Assert-EntryAclAndReparse -Entry $child -Label $childLabel
      if ($child.PSIsContainer) {
        $queue.Enqueue(@{ path = $child.FullName; label = $childLabel })
      }
    }
  }
}

# Recursively validate ALL existing files and subdirectories under browser-host,
# browser-extension, and browser-extension-firefox (never following reparse points).
$hostDir = Join-Path $rootPath 'browser-host'
$extDir = Join-Path $rootPath 'browser-extension'
$fxExtDir = Join-Path $rootPath 'browser-extension-firefox'
Assert-SubtreeSecurity -DirPath $hostDir -BaseLabel 'browser-host'
Assert-SubtreeSecurity -DirPath $extDir -BaseLabel 'browser-extension'
Assert-SubtreeSecurity -DirPath $fxExtDir -BaseLabel 'browser-extension-firefox'
