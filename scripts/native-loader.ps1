# Shared, integrity-checked helper loader. The main Win32 interop assembly
# uses APIs shared by .NET Framework and modern .NET. The other packaged
# helpers target .NET Framework and still need a separate Core build.
# Keep in step with mcp/data-paths.mjs & mcp/harness-brand.mjs. This lookup never creates any root.
$script:WcuReservedNames = @('con','prn','aux','nul','com1','com2','com3','com4','com5','com6','com7','com8','com9','lpt1','lpt2','lpt3','lpt4','lpt5','lpt6','lpt7','lpt8','lpt9')

function Test-WcuNoReparsePrefix {
  param([string]$TargetPath)
  $full = [IO.Path]::GetFullPath($TargetPath)
  $root = [IO.Path]::GetPathRoot($full)
  $rel = $full.Substring($root.Length)
  $parts = @($rel -split '[\\/]+' | Where-Object { $_ })
  $cur = $root
  foreach ($part in $parts) {
    $cur = Join-Path $cur $part
    $item = Get-Item -LiteralPath $cur -Force -ErrorAction SilentlyContinue
    if ($null -eq $item) { break }
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
      throw "INVALID_WCU_DATA_DIR: Data root prefix '$cur' must not be a symlink or junction."
    }
  }
}

function Resolve-WcuValidatedDataDir {
  param([string]$Raw)
  if ([string]::IsNullOrEmpty($Raw)) { return '' }
  if ($Raw -cne $Raw.Trim() -or $Raw -match '[\x00-\x1F\x7F]') {
    throw 'INVALID_WCU_DATA_DIR: WCU_DATA_DIR must not contain control characters or surrounding whitespace.'
  }
  if ($Raw.StartsWith('\\') -or $Raw.StartsWith('//')) {
    throw 'INVALID_WCU_DATA_DIR: UNC and Windows device paths are not allowed.'
  }
  if ($Raw -notmatch '^[A-Za-z]:[\\/]') {
    throw 'INVALID_WCU_DATA_DIR: WCU_DATA_DIR must be a full local drive path.'
  }
  $rest = $Raw.Substring(2)
  if ($rest.Contains(':')) {
    throw 'INVALID_WCU_DATA_DIR: Alternate Data Streams (:) are not allowed.'
  }
  $segments = @($rest -split '[\\/]+' | Where-Object { $_ })
  if ($segments.Count -eq 0) {
    throw 'INVALID_WCU_DATA_DIR: WCU_DATA_DIR cannot be a bare drive root.'
  }
  foreach ($seg in $segments) {
    if ($seg -eq '.' -or $seg -eq '..' -or $seg -match '[*?"<>|]' -or $seg -match '[. ]$') {
      throw "INVALID_WCU_DATA_DIR: Illegal path segment '$seg'."
    }
    $base = ($seg -split '\.')[0].ToLowerInvariant()
    if ($script:WcuReservedNames -contains $base) {
      throw "INVALID_WCU_DATA_DIR: Reserved Windows device name '$seg' is not allowed."
    }
  }
  $normalized = [IO.Path]::GetFullPath($Raw).TrimEnd('\')
  Test-WcuNoReparsePrefix $normalized
  return $normalized
}

function Resolve-WcuValidatedHarnessId {
  param([string]$Raw)
  if ([string]::IsNullOrEmpty($Raw)) { return '' }
  if ($Raw -cnotmatch '^[a-z][a-z0-9-]{0,31}$' -or ($script:WcuReservedNames -contains $Raw)) {
    throw "INVALID_HARNESS_ID: '$Raw' is not a valid harness identifier."
  }
  return $Raw
}

function Get-WcuDataPath {
  $explicit = Resolve-WcuValidatedDataDir $env:WCU_DATA_DIR
  if ($explicit) { return $explicit }
  if ($env:WCU_DSH_HOST -cne '1') {
    $harnessId = Resolve-WcuValidatedHarnessId $env:WCU_HARNESS_ID
    if ($harnessId -and $harnessId -cne 'dsh') {
      $local = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $env:USERPROFILE 'AppData\Local' }
      $isolated = Join-Path (Join-Path (Join-Path $local 'win-computer-use') 'harnesses') $harnessId
      Test-WcuNoReparsePrefix $isolated
      return $isolated
    }
  }
  $dshHome = $env:DSH_HOME
  if (-not $dshHome -or [IO.Path]::GetPathRoot($dshHome).Length -lt 3) {
    $dshHome = Join-Path $env:USERPROFILE '.dsh'
  }
  $root = Join-Path $dshHome 'dsh-computer-use-win'
  if (Get-Item -LiteralPath $root -Force -ErrorAction SilentlyContinue) { return $root }
  $parent = Get-Item -LiteralPath $dshHome -Force -ErrorAction SilentlyContinue
  if ($parent -and ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) -and -not [IO.Directory]::Exists($dshHome)) { return $root }
  $local = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $env:USERPROFILE 'AppData\Local' }
  $old = Join-Path $local 'dsh-computer-use-win'
  if (Get-Item -LiteralPath $old -Force -ErrorAction SilentlyContinue) { return $old }
  return $root
}

function Get-WcuDataRoot {
  $physical = Get-WcuDataPath
  # Resolve junctions even when the plugin's own subfolder does not yet exist.
  for ($hops = 0; $hops -lt 32; $hops++) {
    $prefix = $physical
    while ($prefix) {
      $item = Get-Item -LiteralPath $prefix -Force -ErrorAction SilentlyContinue
      if ($item -and $item.LinkType -in @('Junction','SymbolicLink')) { break }
      $prefix = [IO.Path]::GetDirectoryName($prefix)
    }
    if (-not $prefix) { return $physical }
    $target = [string](@($item.Target)[0])
    if (-not [IO.Path]::IsPathRooted($target)) { $target = Join-Path $item.Parent.FullName $target }
    if (-not [IO.Directory]::Exists($target)) { throw "Plugin data junction target is unavailable: $target" }
    $tail = $physical.Substring($prefix.Length).TrimStart('\')
    $physical = if ($tail) { [IO.Path]::Combine($target,$tail) } else { $target }
  }
  throw 'Too many links in the plugin data path.'
}

function Get-NativeSourceHash {
  param([string]$Source)
  $Source = $Source.Replace("`r`n", "`n").Replace("`r", "`n")
  $sha = [Security.Cryptography.SHA256]::Create()
  try { return ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Source))).Replace('-', '').Substring(0,16)).ToLowerInvariant() }
  finally { $sha.Dispose() }
}
$script:CachedNativeManifestKey = $null
$script:CachedNativeManifest = $null
function Import-PackagedHelper {
  param([string]$Name, [string]$Source, [string]$Root = $PSScriptRoot, [switch]$IgnoreDisable)
  if ($PSVersionTable.PSEdition -eq 'Core' -and ($Name -cne 'native' -or $PSVersionTable.PSVersion -lt [version]'7.4')) { return $false }
  if (-not $IgnoreDisable -and $env:WCU_DISABLE_PRECOMPILED -eq '1') { return $false }
  try {
    $manifestPath = Join-Path $Root 'native/manifest.json'
    if (-not [IO.File]::Exists($manifestPath)) { return $false }
    foreach ($item in @((Join-Path $Root 'native'),$manifestPath)) {
      if ([IO.File]::GetAttributes($item) -band [IO.FileAttributes]::ReparsePoint) { throw 'Native helper path is a reparse point.' }
    }
    $manifestKey = "$manifestPath|$(([IO.File]::GetLastWriteTimeUtc($manifestPath)).Ticks)"
    if ($script:CachedNativeManifestKey -cne $manifestKey -or $null -eq $script:CachedNativeManifest) {
      $script:CachedNativeManifest = [IO.File]::ReadAllText($manifestPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
      $script:CachedNativeManifestKey = $manifestKey
    }
    $manifest = $script:CachedNativeManifest
    if ($manifest.schemaVersion -ne 1 -or $manifest.runtime -ne 'netfx-clr4') { throw 'Unsupported native manifest or runtime.' }
    $entry = $manifest.helpers.$Name
    if ($null -eq $entry -or $entry.sourceHash -cne (Get-NativeSourceHash $Source)) { throw 'Helper source changed; rebuild native artifacts.' }
    if ($Name -cnotmatch '^(native|ocr|clipboard|takeover)$' -or $entry.file -cne "wcu-$Name-netfx.dll") { throw 'Invalid helper filename.' }
    $file = Join-Path (Join-Path $Root 'native') $entry.file
    if ([IO.File]::GetAttributes($file) -band [IO.FileAttributes]::ReparsePoint) { throw 'Native helper DLL is a reparse point.' }
    $bytes = [IO.File]::ReadAllBytes($file)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $actual = ([BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-','').ToLowerInvariant() }
    finally { $sha.Dispose() }
    if ($actual -cne $entry.sha256) { throw 'Helper binary integrity check failed.' }
    [void][Reflection.Assembly]::Load($bytes)
    if ($env:WCU_BACKEND_TRACE -eq '1') { [Console]::Error.WriteLine('precompiled=' + $Name) }
    return $true
  } catch {
    [Console]::Error.WriteLine('Precompiled ' + $Name + ' unavailable: ' + $_.Exception.Message + ' Falling back to source.')
    return $false
  }
}

# Load a helper compiled into %TEMP%, compiling it first when no cached copy
# exists. The bytes are read rather than passed to Assembly.LoadFrom: .NET
# Framework refuses LoadFrom for an unsigned DLL it treats as coming from a
# remote or internet location (0x80131515), which left every tool failing with
# "Backend process exited" on some machines (#54). The compiler writes a
# file of its own and only a complete one is moved into place, because another
# backend may be reading the cache at the same time.
#
# TEMP is often an 8.3 short path. Windows PowerShell's FileSystemProvider
# rejects a short name that is longer than the name it stands for, such as
# C:\Users\LIHUA~1 for "Li Hua", with "An object at the specified path ...
# does not exist" (#78). Remove-Item met that on every OCR compile, so
# temporary files are handled with .NET calls only, never with Remove-Item,
# Get-ChildItem or Test-Path.
function Get-HelperCacheDir {
  $local = [Environment]::GetFolderPath('LocalApplicationData')
  $configured = [string]$env:TEMP
  if ($configured -and [IO.Directory]::Exists($configured)) {
    # Resolve a user's usual 8.3 TEMP spelling before deciding whether it is
    # a caller override. Cache file I/O itself still uses .NET paths.
    try { $configured = (Get-Item -LiteralPath $configured -ErrorAction Stop).FullName } catch {}
  }
  $default = Join-Path $local 'Temp'
  $userTemp = [Environment]::ExpandEnvironmentVariables([string][Environment]::GetEnvironmentVariable('TEMP','User'))
  if ($configured -and $configured.TrimEnd('\') -ne $default.TrimEnd('\') -and $configured -ne $userTemp) {
    if (-not [IO.Path]::IsPathRooted($configured)) { throw 'The configured TEMP path must be absolute.' }
    $dir = [IO.Path]::GetFullPath($configured)
  } else {
    $dir = Join-Path (Get-WcuDataRoot) 'native-cache'
    if (-not [IO.Directory]::Exists($dir)) {
      $identity=[Security.Principal.WindowsIdentity]::GetCurrent()
      try {
        $acl=[Security.AccessControl.DirectorySecurity]::new()
        $acl.SetAccessRuleProtection($true,$false)
        foreach($sid in @($identity.User,[Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) {
          $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
        }
        if ($PSVersionTable.PSEdition -eq 'Core') { [IO.FileSystemAclExtensions]::Create([IO.DirectoryInfo]::new($dir),$acl) }
        else { [void][IO.Directory]::CreateDirectory($dir,$acl) }
      } finally { $identity.Dispose() }
    }
  }
  [void][IO.Directory]::CreateDirectory($dir)
  Assert-PrivateHelperPath $dir -Directory
  return $dir
}

function Assert-PrivateHelperPath {
  param([string]$Path, [switch]$Directory)
  $attributes = [IO.File]::GetAttributes($Path)
  if (($attributes -band [IO.FileAttributes]::ReparsePoint) -or
      ([bool]($attributes -band [IO.FileAttributes]::Directory) -ne [bool]$Directory)) {
    throw 'Native cache must contain ordinary files in a private directory.'
  }
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  try { $trusted = @($identity.User.Value,$identity.Owner.Value,'S-1-5-18','S-1-5-32-544') }
  finally { $identity.Dispose() }
  $item = if ($Directory) { [IO.DirectoryInfo]::new($Path) } else { [IO.FileInfo]::new($Path) }
  $sections = [Security.AccessControl.AccessControlSections]::Access -bor [Security.AccessControl.AccessControlSections]::Owner
  $acl = if ($PSVersionTable.PSEdition -eq 'Core') { [IO.FileSystemAclExtensions]::GetAccessControl($item,$sections) } else { $item.GetAccessControl($sections) }
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) {
    throw 'Native cache ownership does not match the Windows account.'
  }
  $writeRights = [Security.AccessControl.FileSystemRights]'WriteData, AppendData, DeleteSubdirectoriesAndFiles, Delete, ChangePermissions, TakeOwnership'
  foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
    if ($rule.AccessControlType -eq 'Allow' -and -not ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and
        ($rule.FileSystemRights -band $writeRights) -and $rule.IdentityReference.Value -notin $trusted) {
      throw 'Native cache grants write access to another account.'
    }
  }
}

function Get-HelperDigest {
  param([byte[]]$Bytes)
  $sha = [Security.Cryptography.SHA256]::Create()
  try { return ([BitConverter]::ToString($sha.ComputeHash($Bytes))).Replace('-','').ToLowerInvariant() }
  finally { $sha.Dispose() }
}

# A compile that failed or was cut off leaves <helper>.<pid>.<guid>.dll and
# its .cs source behind (one pair per OCR call on the machines of #78). Those
# an hour old are removed before a helper is compiled.
function Remove-StaleHelperParts {
  param([string]$Directory)
  $cutoff = [DateTime]::UtcNow.AddHours(-1)
  try {
    foreach ($file in [System.IO.Directory]::EnumerateFiles($Directory, 'wcu-*.dll*')) {
      if ([System.IO.Path]::GetFileName($file) -cmatch '^wcu-(native|ocr|clipboard|wgc|takeover)-[a-z0-9-]+\.\d+\.[0-9a-f]{32}\.dll(\.cs)?$' -and [System.IO.File]::GetLastWriteTimeUtc($file) -lt $cutoff) { [IO.File]::Delete($file) }
    }
  } catch { }
}

function Invoke-WithDefenderRetry {
  param(
    [Parameter(Mandatory = $true)]
    [scriptblock]$Operation,
    [int]$MaxAttempts = 6,
    [int[]]$BackoffMs = @(30, 60, 120, 240, 480)
  )
  for ($attempt = 1; $attempt -le $MaxAttempts; $attempt++) {
    try {
      $value = & $Operation
      # Preserve array return types (especially [byte[]] from File.ReadAllBytes)
      # without PowerShell pipeline enumeration turning [byte[]] into [object[]].
      if ($value -is [System.Array]) { return ,$value }
      return $value
    } catch [IO.IOException], [UnauthorizedAccessException] {
      if ($attempt -ge $MaxAttempts) { throw }
      $idx = [Math]::Min($attempt - 1, $BackoffMs.Length - 1)
      $delay = if ($BackoffMs.Length -gt 0 -and $BackoffMs[$idx] -gt 0) { [int]$BackoffMs[$idx] } else { 30 }
      Start-Sleep -Milliseconds $delay
    }
  }
}

function Move-HelperFileWithRetry {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Source,
    [Parameter(Mandatory = $true)]
    [string]$Destination,
    [int]$MaxAttempts = 6,
    [int[]]$BackoffMs = @(30, 60, 120, 240, 480)
  )
  # Windows Defender real-time scan frequently holds a transient handle on a
  # newly compiled unsigned DLL/sha256 for 50-1000ms, causing IOException or
  # UnauthorizedAccessException on File.Replace / File.Move.
  [void](Invoke-WithDefenderRetry -MaxAttempts $MaxAttempts -BackoffMs $BackoffMs -Operation {
    if ([IO.File]::Exists($Destination)) {
      [void][IO.File]::Replace($Source, $Destination, [NullString]::Value)
    } else {
      [void][IO.File]::Move($Source, $Destination)
    }
    return $null
  })
}

function Import-HelperAssembly {
  param([string]$Path, [scriptblock]$Compile)
  $directory = [IO.Path]::GetDirectoryName($Path)
  Assert-PrivateHelperPath $directory -Directory
  $digestFile = $Path + '.sha256'
  $mutex = [Threading.Mutex]::new($false, ('Local\DSH-WCU-Helper-' + (Get-NativeSourceHash $Path.ToUpperInvariant())))
  $owned = $false
  $partial = $Path -replace '\.dll$', (".$PID." + [Guid]::NewGuid().ToString('N') + '.dll')
  try {
    try { $owned = $mutex.WaitOne(20000) } catch [Threading.AbandonedMutexException] { $owned = $true }
    if (-not $owned) { throw 'Timed out waiting for the native helper cache.' }
    if ([IO.File]::Exists($Path)) { Assert-PrivateHelperPath $Path }
    if ([IO.File]::Exists($digestFile)) { Assert-PrivateHelperPath $digestFile }
    if ([IO.File]::Exists($Path) -and [IO.File]::Exists($digestFile)) {
      [byte[]]$bytes = Invoke-WithDefenderRetry -Operation { [byte[]]$b = [IO.File]::ReadAllBytes($Path); return ,$b }
      [string]$savedDigest = Invoke-WithDefenderRetry -Operation { return [IO.File]::ReadAllText($digestFile) }
      if ((Get-HelperDigest $bytes) -ceq $savedDigest) {
        [void][Reflection.Assembly]::Load($bytes)
        return
      }
    }
    Remove-StaleHelperParts $directory
    [void](& $Compile $partial)
    [byte[]]$bytes = Invoke-WithDefenderRetry -Operation { [byte[]]$b = [IO.File]::ReadAllBytes($partial); return ,$b }
    [void][IO.File]::WriteAllText("$partial.sha256",(Get-HelperDigest $bytes))
    Move-HelperFileWithRetry -Source $partial -Destination $Path
    Move-HelperFileWithRetry -Source "$partial.sha256" -Destination $digestFile
    [void][Reflection.Assembly]::Load($bytes)
  } finally {
    foreach ($file in @($partial,"$partial.cs","$partial.sha256")) {
      try { [IO.File]::Delete($file) } catch {}
    }
    if ($owned) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
  }
}
