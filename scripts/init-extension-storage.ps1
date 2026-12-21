# Atomically initialize a private NTFS storage root with a protected DACL, or
# explicitly reset an existing root and its controlled subtrees back to a private
# owner-checked ACL. Zero runtime C# compilation / zero csc.exe; compatible with
# both Windows PowerShell 5.1 (Desktop) and PowerShell 7+ (Core).
param(
  [Parameter(Mandatory = $true)][string]$Root,
  [ValidateSet('CreatePrivate', 'ResetExisting')][string]$Mode = 'CreatePrivate',
  [switch]$ConfirmExplicit
)

$ErrorActionPreference = 'Stop'
$isCore = ($PSVersionTable.PSEdition -eq 'Core')

function Fail-InitStorage {
  param([string]$Message)
  [Console]::Error.WriteLine($Message)
  exit 1
}

function Get-ItemNoFollow {
  param([string]$LiteralPath)
  try {
    return Get-Item -Force -LiteralPath $LiteralPath -ErrorAction Stop
  } catch [System.Management.Automation.ItemNotFoundException] {
    return $null
  } catch [System.IO.FileNotFoundException] {
    return $null
  } catch [System.IO.DirectoryNotFoundException] {
    return $null
  }
}

function Format-ProcessArgument {
  param([string]$Value)
  if ($null -eq $Value -or $Value.Length -eq 0) { return '""' }
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('"')
  $backslashes = 0
  for ($i = 0; $i -lt $Value.Length; $i++) {
    $ch = $Value[$i]
    if ($ch -eq '\') {
      $backslashes++
    } elseif ($ch -eq '"') {
      if ($backslashes -gt 0) {
        [void]$sb.Append('\', $backslashes * 2)
        $backslashes = 0
      }
      [void]$sb.Append('\"')
    } else {
      if ($backslashes -gt 0) {
        [void]$sb.Append('\', $backslashes)
        $backslashes = 0
      }
      [void]$sb.Append($ch)
    }
  }
  if ($backslashes -gt 0) {
    [void]$sb.Append('\', $backslashes * 2)
  }
  [void]$sb.Append('"')
  return $sb.ToString()
}

function Normalize-ComparablePath {
  param([string]$PathValue)
  if ([string]::IsNullOrWhiteSpace($PathValue)) { return $null }
  try {
    $full = [System.IO.Path]::GetFullPath($PathValue)
  } catch {
    return $null
  }
  if ($full -match '^[A-Za-z]:\\$') { return $full }
  return $full.TrimEnd('\', '/')
}

function Resolve-SafeRootPath {
  param([string]$RawRoot)
  if ([string]::IsNullOrWhiteSpace($RawRoot)) {
    Fail-InitStorage 'Refusing empty root path [WCU-ACL-UNSAFE-PATH].'
  }
  if ($RawRoot -ne $RawRoot.Trim() -or $RawRoot -match '[\x00-\x1F\x7F]') {
    Fail-InitStorage 'Refusing root path containing control characters or surrounding whitespace [WCU-ACL-UNSAFE-PATH].'
  }
  if ($RawRoot.StartsWith('\\') -or $RawRoot.StartsWith('//')) {
    Fail-InitStorage 'Refusing UNC or device path as extension storage root [WCU-ACL-UNSAFE-PATH].'
  }
  if ($RawRoot -notmatch '^[A-Za-z]:\\') {
    Fail-InitStorage 'Extension storage root must be a local drive absolute path [WCU-ACL-UNSAFE-PATH].'
  }
  if ($RawRoot.Substring(2).Contains(':')) {
    Fail-InitStorage 'Refusing Alternate Data Stream path [WCU-ACL-UNSAFE-PATH].'
  }
  if ($RawRoot.Contains('..')) {
    Fail-InitStorage 'Refusing root path containing ".." [WCU-ACL-UNSAFE-PATH].'
  }
  $rawSegments = $RawRoot.Substring(2) -split '[\\/]+'
  foreach ($seg in $rawSegments) {
    if ($seg -eq '.' -or $seg -eq '..') {
      Fail-InitStorage 'Refusing relative segment in root path [WCU-ACL-UNSAFE-PATH].'
    }
  }
  $fullRoot = $null
  try {
    $fullRoot = [System.IO.Path]::GetFullPath($RawRoot)
  } catch {
    Fail-InitStorage "Invalid extension storage root path [WCU-ACL-UNSAFE-PATH]."
  }
  if ($fullRoot.StartsWith('\\') -or $fullRoot -notmatch '^[A-Za-z]:\\') {
    Fail-InitStorage 'Normalized extension storage root must be a local drive path [WCU-ACL-UNSAFE-PATH].'
  }
  if ($fullRoot -match '^[A-Za-z]:\\$') {
    Fail-InitStorage 'Refusing drive root as extension storage root [WCU-ACL-UNSAFE-PATH].'
  }
  $normalized = $fullRoot.TrimEnd('\', '/')
  if ($normalized -match '^[A-Za-z]:$' -or $normalized.Length -le 3) {
    Fail-InitStorage 'Refusing drive root as extension storage root [WCU-ACL-UNSAFE-PATH].'
  }

  $forbiddenVars = @(
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'ProgramData',
    'SystemRoot',
    'WINDIR',
    'ProgramFiles',
    'ProgramFiles(x86)',
    'TEMP',
    'TMP'
  )
  foreach ($varName in $forbiddenVars) {
    $val = [System.Environment]::GetEnvironmentVariable($varName)
    $cmp = Normalize-ComparablePath -PathValue $val
    if (-not [string]::IsNullOrEmpty($cmp) -and [string]::Equals($normalized, $cmp, [System.StringComparison]::OrdinalIgnoreCase)) {
      Fail-InitStorage "Refusing protected system or profile root ($varName) [WCU-ACL-UNSAFE-PATH]."
    }
  }

  $specialFolders = @(
    [System.Environment+SpecialFolder]::UserProfile,
    [System.Environment+SpecialFolder]::ApplicationData,
    [System.Environment+SpecialFolder]::LocalApplicationData,
    [System.Environment+SpecialFolder]::CommonApplicationData,
    [System.Environment+SpecialFolder]::Desktop,
    [System.Environment+SpecialFolder]::DesktopDirectory,
    [System.Environment+SpecialFolder]::MyDocuments,
    [System.Environment+SpecialFolder]::Windows,
    [System.Environment+SpecialFolder]::System,
    [System.Environment+SpecialFolder]::SystemX86,
    [System.Environment+SpecialFolder]::ProgramFiles,
    [System.Environment+SpecialFolder]::ProgramFilesX86
  )
  foreach ($sf in $specialFolders) {
    $sfPath = $null
    try { $sfPath = [System.Environment]::GetFolderPath($sf) } catch { $sfPath = $null }
    $cmp = Normalize-ComparablePath -PathValue $sfPath
    if (-not [string]::IsNullOrEmpty($cmp) -and [string]::Equals($normalized, $cmp, [System.StringComparison]::OrdinalIgnoreCase)) {
      Fail-InitStorage "Refusing protected system or profile root ($sf) [WCU-ACL-UNSAFE-PATH]."
    }
  }

  $derivedProtected = New-Object 'System.Collections.Generic.List[hashtable]'
  foreach ($appDataVar in @('LOCALAPPDATA', 'APPDATA')) {
    $val = [System.Environment]::GetEnvironmentVariable($appDataVar)
    $normVal = Normalize-ComparablePath -PathValue $val
    if (-not [string]::IsNullOrEmpty($normVal) -and $normVal -notmatch '^[A-Za-z]:\\$') {
      $derivedProtected.Add(@{ label = 'AppData'; path = (Split-Path -Parent $normVal) })
    }
  }
  foreach ($sfAppData in @([System.Environment+SpecialFolder]::LocalApplicationData, [System.Environment+SpecialFolder]::ApplicationData)) {
    $sfPath = $null
    try { $sfPath = [System.Environment]::GetFolderPath($sfAppData) } catch { $sfPath = $null }
    $normVal = Normalize-ComparablePath -PathValue $sfPath
    if (-not [string]::IsNullOrEmpty($normVal) -and $normVal -notmatch '^[A-Za-z]:\\$') {
      $derivedProtected.Add(@{ label = 'AppData'; path = (Split-Path -Parent $normVal) })
    }
  }
  foreach ($userBaseRaw in @(
    [System.Environment]::GetEnvironmentVariable('USERPROFILE'),
    $(try { [System.Environment]::GetFolderPath([System.Environment+SpecialFolder]::UserProfile) } catch { $null })
  )) {
    $normUser = Normalize-ComparablePath -PathValue $userBaseRaw
    if (-not [string]::IsNullOrEmpty($normUser) -and $normUser -notmatch '^[A-Za-z]:\\$') {
      $derivedProtected.Add(@{ label = 'Users'; path = (Split-Path -Parent $normUser) })
      $derivedProtected.Add(@{ label = 'AppData'; path = (Join-Path $normUser 'AppData') })
      $derivedProtected.Add(@{ label = 'Desktop'; path = (Join-Path $normUser 'Desktop') })
      $derivedProtected.Add(@{ label = 'MyDocuments'; path = (Join-Path $normUser 'Documents') })
    }
  }
  foreach ($entry in $derivedProtected) {
    $cmp = Normalize-ComparablePath -PathValue $entry.path
    if (-not [string]::IsNullOrEmpty($cmp) -and $cmp -notmatch '^[A-Za-z]:\\$' -and [string]::Equals($normalized, $cmp, [System.StringComparison]::OrdinalIgnoreCase)) {
      Fail-InitStorage "Refusing protected system or profile root ($($entry.label)) [WCU-ACL-UNSAFE-PATH]."
    }
  }

  # Strict CUWin leaf directory allowlist:
  #   1) *\dsh-computer-use-win (case-insensitive)
  #   2) *\win-computer-use\harnesses\<valid-harness-id>
  $leafName = Split-Path -Leaf $normalized
  $isAllowedLeaf = [string]::Equals($leafName, 'dsh-computer-use-win', [System.StringComparison]::OrdinalIgnoreCase)
  if (-not $isAllowedLeaf) {
    $parentDir = Split-Path -Parent $normalized
    $grandParentDir = if (-not [string]::IsNullOrEmpty($parentDir)) { Split-Path -Parent $parentDir } else { $null }
    $parentLeaf = if (-not [string]::IsNullOrEmpty($parentDir)) { Split-Path -Leaf $parentDir } else { '' }
    $grandParentLeaf = if (-not [string]::IsNullOrEmpty($grandParentDir)) { Split-Path -Leaf $grandParentDir } else { '' }
    if (
      [string]::Equals($parentLeaf, 'harnesses', [System.StringComparison]::OrdinalIgnoreCase) -and
      [string]::Equals($grandParentLeaf, 'win-computer-use', [System.StringComparison]::OrdinalIgnoreCase) -and
      ($leafName -cmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$')
    ) {
      $isAllowedLeaf = $true
    }
  }
  if (-not $isAllowedLeaf) {
    Fail-InitStorage 'Refusing extension storage root outside allowed CUWin leaf directory allowlist [WCU-ACL-UNSAFE-PATH].'
  }

  return $normalized
}

function Assert-NoAncestorReparsePoints {
  param([string]$TargetPath)
  $ancestors = New-Object 'System.Collections.Generic.List[string]'
  $cursor = $TargetPath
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
    if (($ancEntry.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
      Fail-InitStorage 'Reparse point is not allowed on ancestor [WCU-ACL-REPARSE-DENIED].'
    }
    if (-not $ancEntry.PSIsContainer) {
      Fail-InitStorage 'Non-directory ancestor is not allowed [WCU-ACL-REPARSE-DENIED].'
    }
  }
}

function New-PrivateDirectorySecurity {
  param([System.Security.Principal.SecurityIdentifier]$UserSid)
  $sec = New-Object System.Security.AccessControl.DirectorySecurity
  $sec.SetAccessRuleProtection($true, $false)
  $inherit = [System.Security.AccessControl.InheritanceFlags](
    [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor
    [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
  )
  $prop = [System.Security.AccessControl.PropagationFlags]::None
  $allow = [System.Security.AccessControl.AccessControlType]::Allow
  $full = [System.Security.AccessControl.FileSystemRights]::FullControl
  $sids = @(
    $UserSid,
    (New-Object System.Security.Principal.SecurityIdentifier('S-1-5-18')),
    (New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544'))
  )
  foreach ($sid in $sids) {
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid, $full, $inherit, $prop, $allow)
    $sec.AddAccessRule($rule)
  }
  return $sec
}

function New-ProtectedDirectory {
  param(
    [string]$TargetPath,
    [System.Security.AccessControl.DirectorySecurity]$Security
  )
  if ($isCore) {
    $di = New-Object System.IO.DirectoryInfo($TargetPath)
    [void][System.IO.FileSystemAclExtensions]::Create($di, $Security)
  } else {
    [void][System.IO.Directory]::CreateDirectory($TargetPath, $Security)
  }
}

function Get-EntrySecurity {
  param(
    [System.IO.FileSystemInfo]$Entry,
    [System.Security.AccessControl.AccessControlSections]$Sections
  )
  if ($Entry -is [System.IO.DirectoryInfo]) {
    $di = [System.IO.DirectoryInfo]$Entry
    if ($isCore) {
      return [System.IO.FileSystemAclExtensions]::GetAccessControl($di, $Sections)
    }
    return $di.GetAccessControl($Sections)
  }
  if ($Entry -is [System.IO.FileInfo]) {
    $fi = [System.IO.FileInfo]$Entry
    if ($isCore) {
      return [System.IO.FileSystemAclExtensions]::GetAccessControl($fi, $Sections)
    }
    return $fi.GetAccessControl($Sections)
  }
  Fail-InitStorage "Unsupported filesystem entry type for ACL read [WCU-ACL-UNSAFE-PATH]."
}

function Set-EntrySecurity {
  param(
    [System.IO.FileSystemInfo]$Entry,
    [System.Security.AccessControl.FileSystemSecurity]$Security
  )
  if ($Entry -is [System.IO.DirectoryInfo]) {
    $di = [System.IO.DirectoryInfo]$Entry
    $dirSec = [System.Security.AccessControl.DirectorySecurity]$Security
    if ($isCore) {
      [System.IO.FileSystemAclExtensions]::SetAccessControl($di, $dirSec)
    } else {
      $di.SetAccessControl($dirSec)
    }
    return
  }
  if ($Entry -is [System.IO.FileInfo]) {
    $fi = [System.IO.FileInfo]$Entry
    $fileSec = [System.Security.AccessControl.FileSecurity]$Security
    if ($isCore) {
      [System.IO.FileSystemAclExtensions]::SetAccessControl($fi, $fileSec)
    } else {
      $fi.SetAccessControl($fileSec)
    }
    return
  }
  Fail-InitStorage "Unsupported filesystem entry type for ACL write [WCU-ACL-UNSAFE-PATH]."
}

function Assert-ResetOwnerAllowed {
  param(
    [System.IO.FileSystemInfo]$Entry,
    [string]$Label,
    [string]$UserSidValue,
    [string]$TokenOwnerSidValue,
    [System.Collections.Generic.HashSet[string]]$DenyMatchSids
  )
  $sections = [System.Security.AccessControl.AccessControlSections](
    [System.Security.AccessControl.AccessControlSections]::Access -bor
    [System.Security.AccessControl.AccessControlSections]::Owner
  )
  $acl = Get-EntrySecurity -Entry $Entry -Sections $sections
  $ownerObj = $acl.GetOwner([System.Security.Principal.SecurityIdentifier])
  if ($null -eq $ownerObj -or [string]::IsNullOrEmpty($ownerObj.Value)) {
    Fail-InitStorage "Cannot determine owner on $Label [WCU-ACL-OWNER-DENIED]."
  }
  $ownerSid = $ownerObj.Value

  if ($ownerSid -ceq $UserSidValue) { return }
  if (-not [string]::IsNullOrEmpty($TokenOwnerSidValue) -and $ownerSid -ceq $TokenOwnerSidValue) { return }

  if ($ownerSid -ceq 'S-1-5-32-544') {
    $hasUserPerm = $false
    $hasDenyPerm = $false
    $changePermBit = [uint32][int][System.Security.AccessControl.FileSystemRights]::ChangePermissions
    $fullControlBits = [uint32][int][System.Security.AccessControl.FileSystemRights]::FullControl
    $genericAllBit = [uint32]0x10000000
    foreach ($rule in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
      if (($rule.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly) -ne 0) {
        continue
      }
      $ruleSid = $rule.IdentityReference.Value
      $ruleMask = [uint32]([int64][int]$rule.FileSystemRights -band 0xFFFFFFFFL)
      $matchesPerm = (($ruleMask -band $changePermBit) -eq $changePermBit) -or
        (($ruleMask -band $fullControlBits) -eq $fullControlBits) -or
        (($ruleMask -band $genericAllBit) -ne 0)
      if (-not $matchesPerm) { continue }
      if ($rule.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Deny) {
        if ($DenyMatchSids.Contains($ruleSid)) {
          $hasDenyPerm = $true
          break
        }
      } elseif ($rule.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow) {
        if ($ruleSid -ceq $UserSidValue) {
          $hasUserPerm = $true
        }
      }
    }
    if ($hasUserPerm -and -not $hasDenyPerm) {
      return
    }
  }

  $displayOwnerSid = if ($ownerSid -match '^S-1-(?:5-21|12-1)-') { '<sid>' } else { $ownerSid }
  Fail-InitStorage "Refusing ACL reset on $Label owned by $displayOwnerSid [WCU-ACL-OWNER-DENIED]."
}

function Invoke-StorageCheckSubprocess {
  param(
    [string]$CheckScriptPath,
    [string]$TargetRoot
  )
  if (-not (Test-Path -LiteralPath $CheckScriptPath -PathType Leaf)) {
    Fail-InitStorage 'Missing check-extension-storage.ps1 companion script [WCU-ACL-UNSAFE-PATH].'
  }
  $hostExe = $null
  try {
    $candidate = [System.Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
    if ($candidate -and ($candidate -match '(?:^|[\\/])(?:powershell|pwsh)(?:\.exe)?$')) {
      $hostExe = $candidate
    }
  } catch {
    $hostExe = $null
  }
  if ([string]::IsNullOrEmpty($hostExe)) {
    $sysRoot = if ($env:SystemRoot) { $env:SystemRoot } else { 'C:\Windows' }
    $hostExe = Join-Path $sysRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  }

  $argList = @(
    '-NoProfile',
    '-NonInteractive',
    '-WindowStyle', 'Hidden',
    '-ExecutionPolicy', 'Bypass',
    '-File', (Format-ProcessArgument $CheckScriptPath),
    '-Root', (Format-ProcessArgument $TargetRoot)
  )

  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $hostExe
  $psi.Arguments = ($argList -join ' ')
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true

  $proc = New-Object System.Diagnostics.Process
  $proc.StartInfo = $psi
  try {
    [void]$proc.Start()
    $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
    $stderrText = $proc.StandardError.ReadToEnd()
    $proc.WaitForExit()
    [void]$stdoutTask.GetAwaiter().GetResult()
    return @{
      ExitCode = $proc.ExitCode
      Stderr   = if ($null -ne $stderrText) { $stderrText.Trim() } else { '' }
    }
  } finally {
    $proc.Dispose()
  }
}

function Reset-EntryToPureInheritance {
  param([System.IO.FileSystemInfo]$Entry)
  if ($Entry -is [System.IO.DirectoryInfo]) {
    $cleanDir = New-Object System.Security.AccessControl.DirectorySecurity
    $cleanDir.SetAccessRuleProtection($false, $false)
    Set-EntrySecurity -Entry $Entry -Security $cleanDir
    return
  }
  if ($Entry -is [System.IO.FileInfo]) {
    $cleanFile = New-Object System.Security.AccessControl.FileSecurity
    $cleanFile.SetAccessRuleProtection($false, $false)
    Set-EntrySecurity -Entry $Entry -Security $cleanFile
    return
  }
  Fail-InitStorage "Unsupported filesystem entry type during inheritance reset [WCU-ACL-UNSAFE-PATH]."
}

function Assert-ControlledSubtreesSafe {
  param(
    [string]$RootPath,
    [string[]]$SubtreeNames,
    [string]$UserSidValue,
    [string]$TokenOwnerSidValue,
    [System.Collections.Generic.HashSet[string]]$DenyMatchSids
  )
  foreach ($subName in $SubtreeNames) {
    $subPath = Join-Path $RootPath $subName
    $dirEntry = Get-ItemNoFollow -LiteralPath $subPath
    if ($null -eq $dirEntry) { continue }
    if (($dirEntry.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
      Fail-InitStorage "Reparse point is not allowed on $subName [WCU-ACL-REPARSE-DENIED]."
    }
    if (-not $dirEntry.PSIsContainer) {
      Fail-InitStorage "Controlled subtree $subName must be a directory [WCU-ACL-UNSAFE-PATH]."
    }
    Assert-ResetOwnerAllowed -Entry $dirEntry -Label $subName -UserSidValue $UserSidValue -TokenOwnerSidValue $TokenOwnerSidValue -DenyMatchSids $DenyMatchSids

    $queue = New-Object 'System.Collections.Generic.Queue[hashtable]'
    $queue.Enqueue(@{ path = $dirEntry.FullName; label = $subName })
    while ($queue.Count -gt 0) {
      $curr = $queue.Dequeue()
      foreach ($child in @(Get-ChildItem -LiteralPath $curr.path -Force -ErrorAction Stop)) {
        $childLabel = $curr.label + '\' + $child.Name
        if (($child.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
          Fail-InitStorage "Reparse point is not allowed on $childLabel [WCU-ACL-REPARSE-DENIED]."
        }
        Assert-ResetOwnerAllowed -Entry $child -Label $childLabel -UserSidValue $UserSidValue -TokenOwnerSidValue $TokenOwnerSidValue -DenyMatchSids $DenyMatchSids
        if ($child.PSIsContainer) {
          $queue.Enqueue(@{ path = $child.FullName; label = $childLabel })
        }
      }
    }
  }
}

function Reset-ControlledSubtree {
  param(
    [string]$DirPath,
    [string]$BaseLabel,
    [string]$UserSidValue,
    [string]$TokenOwnerSidValue,
    [System.Collections.Generic.HashSet[string]]$DenyMatchSids
  )
  $dirEntry = Get-ItemNoFollow -LiteralPath $DirPath
  if ($null -eq $dirEntry) { return }
  if (($dirEntry.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
    Fail-InitStorage "Reparse point is not allowed on $BaseLabel [WCU-ACL-REPARSE-DENIED]."
  }
  if (-not $dirEntry.PSIsContainer) {
    Fail-InitStorage "Controlled subtree $BaseLabel must be a directory [WCU-ACL-UNSAFE-PATH]."
  }
  Assert-ResetOwnerAllowed -Entry $dirEntry -Label $BaseLabel -UserSidValue $UserSidValue -TokenOwnerSidValue $TokenOwnerSidValue -DenyMatchSids $DenyMatchSids
  Reset-EntryToPureInheritance -Entry $dirEntry

  $queue = New-Object 'System.Collections.Generic.Queue[hashtable]'
  $queue.Enqueue(@{ path = $dirEntry.FullName; label = $BaseLabel })
  while ($queue.Count -gt 0) {
    $curr = $queue.Dequeue()
    foreach ($child in @(Get-ChildItem -LiteralPath $curr.path -Force -ErrorAction Stop)) {
      $childLabel = $curr.label + '\' + $child.Name
      if (($child.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        Fail-InitStorage "Reparse point is not allowed on $childLabel [WCU-ACL-REPARSE-DENIED]."
      }
      Assert-ResetOwnerAllowed -Entry $child -Label $childLabel -UserSidValue $UserSidValue -TokenOwnerSidValue $TokenOwnerSidValue -DenyMatchSids $DenyMatchSids
      Reset-EntryToPureInheritance -Entry $child
      if ($child.PSIsContainer) {
        $queue.Enqueue(@{ path = $child.FullName; label = $childLabel })
      }
    }
  }
}

$rootPath = Resolve-SafeRootPath -RawRoot $Root
if ($Mode -eq 'ResetExisting' -and -not $ConfirmExplicit) {
  Fail-InitStorage 'ResetExisting requires -ConfirmExplicit [WCU-ACL-CONFIRM-REQUIRED].'
}
Assert-NoAncestorReparsePoints -TargetPath $rootPath

$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
try {
  $userSid = New-Object System.Security.Principal.SecurityIdentifier($identity.User.Value)
  $userSidValue = $userSid.Value
  $tokenOwnerSidValue = if ($null -ne $identity.Owner) { $identity.Owner.Value } else { $null }
  $denyMatchSids = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::Ordinal)
  [void]$denyMatchSids.Add($userSidValue)
  if ($null -ne $identity.Groups) {
    foreach ($groupRef in $identity.Groups) {
      if ($groupRef -is [System.Security.Principal.SecurityIdentifier]) {
        [void]$denyMatchSids.Add($groupRef.Value)
      }
    }
  }

  if ($Mode -eq 'CreatePrivate') {
    $existingRoot = Get-ItemNoFollow -LiteralPath $rootPath
    if ($null -ne $existingRoot) {
      if (($existingRoot.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        Fail-InitStorage 'Reparse point is not allowed on root [WCU-ACL-REPARSE-DENIED].'
      }
      if (-not $existingRoot.PSIsContainer) {
        Fail-InitStorage 'Extension storage root path exists and is not a directory [WCU-ACL-UNSAFE-PATH].'
      }
      # Never silently mutate the ACL of an existing directory.
      exit 0
    }

    $parentPath = Split-Path -Parent $rootPath
    if (-not [string]::IsNullOrEmpty($parentPath)) {
      $parentEntry = Get-ItemNoFollow -LiteralPath $parentPath
      if ($null -eq $parentEntry) {
        # Create missing intermediate parent directories WITHOUT private DACL so we
        # never alter ACL inheritance of parent folders outside the target leaf.
        [void][System.IO.Directory]::CreateDirectory($parentPath)
      }
    }

    Assert-NoAncestorReparsePoints -TargetPath $rootPath
    $recheckRoot = Get-ItemNoFollow -LiteralPath $rootPath
    if ($null -ne $recheckRoot) {
      if (($recheckRoot.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        Fail-InitStorage 'Reparse point is not allowed on root [WCU-ACL-REPARSE-DENIED].'
      }
      if (-not $recheckRoot.PSIsContainer) {
        Fail-InitStorage 'Extension storage root path exists and is not a directory [WCU-ACL-UNSAFE-PATH].'
      }
      exit 0
    }

    $privateSec = New-PrivateDirectorySecurity -UserSid $userSid
    New-ProtectedDirectory -TargetPath $rootPath -Security $privateSec

    $createdRoot = Get-ItemNoFollow -LiteralPath $rootPath
    if ($null -eq $createdRoot -or ($createdRoot.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0 -or -not $createdRoot.PSIsContainer) {
      Fail-InitStorage 'Created extension storage root failed post-creation directory and reparse verification [WCU-ACL-REPARSE-DENIED].'
    }
    exit 0
  }

  # Mode: ResetExisting
  $rootEntry = Get-ItemNoFollow -LiteralPath $rootPath
  if ($null -eq $rootEntry) {
    Fail-InitStorage 'ResetExisting target directory does not exist [WCU-ACL-UNSAFE-PATH].'
  }
  if (($rootEntry.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
    Fail-InitStorage 'Reparse point is not allowed on root [WCU-ACL-REPARSE-DENIED].'
  }
  if (-not $rootEntry.PSIsContainer) {
    Fail-InitStorage 'ResetExisting target must be a directory [WCU-ACL-UNSAFE-PATH].'
  }

  $controlledSubtrees = @('browser-host', 'browser-extension', 'browser-extension-firefox')
  Assert-ResetOwnerAllowed -Entry $rootEntry -Label 'root' -UserSidValue $userSidValue -TokenOwnerSidValue $tokenOwnerSidValue -DenyMatchSids $denyMatchSids
  Assert-ControlledSubtreesSafe -RootPath $rootPath -SubtreeNames $controlledSubtrees -UserSidValue $userSidValue -TokenOwnerSidValue $tokenOwnerSidValue -DenyMatchSids $denyMatchSids

  $protectedRootSec = New-PrivateDirectorySecurity -UserSid $userSid
  Set-EntrySecurity -Entry $rootEntry -Security $protectedRootSec

  $checkScript = Join-Path $PSScriptRoot 'check-extension-storage.ps1'
  $firstCheck = Invoke-StorageCheckSubprocess -CheckScriptPath $checkScript -TargetRoot $rootPath
  if ($firstCheck.ExitCode -eq 0) {
    exit 0
  }

  foreach ($subName in $controlledSubtrees) {
    $subPath = Join-Path $rootPath $subName
    Reset-ControlledSubtree -DirPath $subPath -BaseLabel $subName -UserSidValue $userSidValue -TokenOwnerSidValue $tokenOwnerSidValue -DenyMatchSids $denyMatchSids
  }

  $finalCheck = Invoke-StorageCheckSubprocess -CheckScriptPath $checkScript -TargetRoot $rootPath
  if ($finalCheck.ExitCode -ne 0) {
    $msg = if (-not [string]::IsNullOrEmpty($finalCheck.Stderr)) { $finalCheck.Stderr } else { 'Post-reset storage ACL verification failed [WCU-ACL].' }
    Fail-InitStorage $msg
  }
  exit 0
} finally {
  $identity.Dispose()
}
