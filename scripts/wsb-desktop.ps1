param(
  [Parameter(Mandatory)][ValidateSet('Relay','Configure','Guest','Probe')][string]$Mode,
  [string]$GuestRoot
)
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8

function Write-ProtocolError([string]$Message) { [Console]::Error.WriteLine($Message) }

function Get-WsbEdition {
  $edition = ''
  try {
    $edition = [string](Get-ItemPropertyValue -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -Name 'EditionID' -ErrorAction Stop)
  } catch {
    try {
      $props = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -Name 'EditionID' -ErrorAction SilentlyContinue
      if ($props) { $edition = [string]$props.EditionID }
    } catch {}
  }
  return $edition
}

function Get-WsbHostNode {
  $candidates = [Collections.Generic.List[string]]::new()
  if (-not [string]::IsNullOrWhiteSpace($env:WCU_HOST_NODE) -and
      [IO.Path]::GetFileName($env:WCU_HOST_NODE) -ieq 'node.exe') {
    $candidates.Add($env:WCU_HOST_NODE)
  }
  $cmdNode = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source
  if ($cmdNode) { $candidates.Add($cmdNode) }
  foreach ($dir in @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $(if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'Programs' }))) {
    if ($dir) { $candidates.Add((Join-Path $dir 'nodejs\node.exe')) }
  }
  $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
  foreach ($candidate in $candidates) {
    if ([string]::IsNullOrWhiteSpace($candidate)) { continue }
    $full = $candidate
    try { $full = [IO.Path]::GetFullPath($candidate) } catch { continue }
    if (-not $seen.Add($full)) { continue }
    if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { continue }
    if ([IO.Path]::GetFileName($full) -ine 'node.exe') { continue }
    $version = ''
    try { $version = [string](& $full --version 2>$null | Select-Object -First 1) } catch { continue }
    if ($version -match '^v(\d+)\.' -and [int]$Matches[1] -ge 22) {
      return [ordered]@{ path = $full; version = $version.Trim(); major = [int]$Matches[1] }
    }
  }
  return $null
}

function Get-WsbExecutable {
  if ($env:NODE_ENV -eq 'test' -and -not [string]::IsNullOrWhiteSpace($env:WCU_WSB_TEST_EXE)) {
    if (Test-Path -LiteralPath $env:WCU_WSB_TEST_EXE -PathType Leaf) {
      return (Get-Item -LiteralPath $env:WCU_WSB_TEST_EXE).FullName
    }
    return $null
  }
  $cmd = Get-Command WindowsSandbox.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source
  if ($cmd -and (Test-Path -LiteralPath $cmd -PathType Leaf)) { return $cmd }
  $candidates = @()
  if ($env:SystemRoot) { $candidates += (Join-Path $env:SystemRoot 'System32\WindowsSandbox.exe') }
  if ($env:LOCALAPPDATA) { $candidates += (Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps\WindowsSandbox.exe') }
  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
  }
  return $null
}

function Get-WsbCli {
  if ($env:NODE_ENV -eq 'test' -and $env:WCU_WSB_TEST_EXE) { return $null }
  if ($env:LOCALAPPDATA) {
    $aliasPath = Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps\wsb.exe'
    if (Test-Path -LiteralPath $aliasPath -PathType Leaf) { return $aliasPath }
  }
  return $null
}

function Format-WsbProcessArgument([string]$Value) {
  if ($null -eq $Value -or $Value.Length -eq 0) { return '""' }
  $escaped = [regex]::Replace($Value, '(\\*)"', '$1$1\"')
  $escaped = [regex]::Replace($escaped, '(\\*)$', '$1$1')
  return '"' + $escaped + '"'
}

function Get-WsbCliTimeoutMs([string]$EnvName, [int]$DefaultMs) {
  $raw = [Environment]::GetEnvironmentVariable($EnvName)
  if ($raw -match '^\d+$') {
    $parsed = 0
    if ([int]::TryParse($raw, [ref]$parsed) -and $parsed -ge 100) {
      return [Math]::Min($parsed, 300000)
    }
  }
  return $DefaultMs
}

function Invoke-WsbCliCommand(
  [string]$Cli,
  [string]$Arguments,
  [int]$TimeoutMs = 15000
) {
  $enc = [Text.UTF8Encoding]::new($false)
  $psi = [Diagnostics.ProcessStartInfo]::new()
  $psi.FileName = $Cli
  $psi.Arguments = $Arguments
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = $enc
  $psi.StandardErrorEncoding = $enc
  $proc = [Diagnostics.Process]::new()
  $proc.StartInfo = $psi
  try {
    if (-not $proc.Start()) {
      throw "WCU_WSB_UNAVAILABLE: failed to start Windows Sandbox CLI ($Cli)."
    }
    $outTask = $proc.StandardOutput.ReadToEndAsync()
    $errTask = $proc.StandardError.ReadToEndAsync()
    if (-not $proc.WaitForExit($TimeoutMs)) {
      try { $proc.Kill() } catch {}
      try { [void]$proc.WaitForExit(3000) } catch {}
      return [ordered]@{ timedOut = $true; exitCode = -1; stdout = ''; stderr = "timed out after ${TimeoutMs}ms" }
    }
    try { $proc.WaitForExit() } catch {}
    $stdout = ''
    $stderr = ''
    try { if ($outTask.Wait(2000)) { $stdout = $outTask.Result } } catch {}
    try { if ($errTask.Wait(2000)) { $stderr = $errTask.Result } } catch {}
    return [ordered]@{ timedOut = $false; exitCode = $proc.ExitCode; stdout = $stdout; stderr = $stderr }
  } finally {
    try { $proc.Dispose() } catch {}
  }
}

function Stop-WsbProcessSafely($Process, [int]$GracefulWaitMs = 1000, [int]$KillWaitMs = 3000) {
  if ($null -eq $Process) { return $false }
  $terminated = $false
  try {
    if (-not $Process.HasExited) {
      try { [void]$Process.CloseMainWindow() } catch {}
      if (-not $Process.WaitForExit($GracefulWaitMs)) {
        $Process.Kill()
        [void]$Process.WaitForExit($KillWaitMs)
      }
      $terminated = $true
    }
  } catch {
  } finally {
    try { $Process.Dispose() } catch {}
  }
  return $terminated
}

function Stop-WsbStoreInstance([string]$Cli, [string]$Id, [int]$TimeoutMs = 0) {
  if ([string]::IsNullOrWhiteSpace($Cli) -or [string]::IsNullOrWhiteSpace($Id)) { return $false }
  $effectiveTimeout = if ($TimeoutMs -gt 0) { $TimeoutMs } else { Get-WsbCliTimeoutMs 'WCU_WSB_CLI_STOP_TIMEOUT_MS' 15000 }
  try {
    $args = 'stop --id ' + (Format-WsbProcessArgument $Id) + ' --raw'
    $res = Invoke-WsbCliCommand -Cli $Cli -Arguments $args -TimeoutMs $effectiveTimeout
    return (-not $res.timedOut -and $res.exitCode -eq 0)
  } catch {
    return $false
  }
}

function Get-WsbInstanceIds([string]$Cli, [int]$TimeoutMs = 0) {
  $effectiveTimeout = if ($TimeoutMs -gt 0) { $TimeoutMs } else { Get-WsbCliTimeoutMs 'WCU_WSB_CLI_LIST_TIMEOUT_MS' 10000 }
  $res = Invoke-WsbCliCommand -Cli $Cli -Arguments 'list --raw' -TimeoutMs $effectiveTimeout
  if ($res.timedOut) {
    throw "WCU_WSB_UNAVAILABLE: wsb.exe list timed out after ${effectiveTimeout}ms."
  }
  if ($res.exitCode -ne 0) {
    $detail = if (-not [string]::IsNullOrWhiteSpace($res.stderr)) { ' ' + $res.stderr.Trim() } else { '' }
    throw "WCU_WSB_UNAVAILABLE: could not list Windows Sandbox instances.$detail"
  }
  $json = $res.stdout
  if ([string]::IsNullOrWhiteSpace($json)) { return }
  foreach ($instance in ($json | ConvertFrom-Json).WindowsSandboxEnvironments) {
    if ($instance.Id) { [string]$instance.Id }
  }
}

function Get-WsbHandoffCli([int]$ExitCode, [string]$ReadyPath) {
  # Only a successful launcher exit before the guest joined can be a first-install handoff.
  if ($ExitCode -ne 0 -or [IO.File]::Exists($ReadyPath)) { return }
  $cli = Get-WsbCli
  if (-not $cli) { return }
  if (@(Get-WsbInstanceIds $cli).Count) {
    throw 'WCU_WSB_ALREADY_RUNNING: close the open Windows Sandbox before starting a plugin sandbox.'
  }
  return $cli
}

function Start-WsbStoreDesktop([string]$Cli, [string]$Id, [string]$Xml, [int]$TimeoutMs = 0) {
  $configArg = ([xml]$Xml).OuterXml
  $effectiveTimeout = if ($TimeoutMs -gt 0) { $TimeoutMs } else { Get-WsbCliTimeoutMs 'WCU_WSB_CLI_START_TIMEOUT_MS' 30000 }
  $startArgs = 'start --id ' + (Format-WsbProcessArgument $Id) + ' --config ' + (Format-WsbProcessArgument $configArg) + ' --raw'
  $res = Invoke-WsbCliCommand -Cli $Cli -Arguments $startArgs -TimeoutMs $effectiveTimeout
  if ($res.timedOut) {
    throw "WCU_WSB_UNAVAILABLE: Windows Sandbox start timed out after ${effectiveTimeout}ms."
  }
  $reply = $res.stdout
  if ($res.exitCode -ne 0) {
    $detail = if (-not [string]::IsNullOrWhiteSpace($reply)) { $reply.Trim() } elseif (-not [string]::IsNullOrWhiteSpace($res.stderr)) { $res.stderr.Trim() } else { "exit code $($res.exitCode)" }
    throw "WCU_WSB_UNAVAILABLE: Windows Sandbox could not start. $detail"
  }
  if (($reply | ConvertFrom-Json).Id -ne $Id) { throw 'WCU_WSB_UNAVAILABLE: unexpected sandbox ID.' }
  # connect may stay attached for the lifetime of the desktop. Serve the relay in parallel.
  $psi = [Diagnostics.ProcessStartInfo]::new()
  $psi.FileName = $Cli
  $psi.Arguments = 'connect --id ' + (Format-WsbProcessArgument $Id) + ' --raw'
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
  $proc = [Diagnostics.Process]::Start($psi)
  if (-not $proc) { throw 'WCU_WSB_UNAVAILABLE: could not connect to Windows Sandbox.' }
  return $proc
}

function Get-WsbLegacyProcesses([string]$Executable) {
  if ($env:NODE_ENV -eq 'test' -and $env:WCU_WSB_TEST_EXE) {
    if ($Executable) {
      Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($Executable)) -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -eq $Executable }
    }
    return
  }
  Get-Process -Name WindowsSandbox -ErrorAction SilentlyContinue
}

function Get-WsbProbeState {
  $edition = Get-WsbEdition
  $homeEdition = $edition -match '^Core'
  $sandboxExe = Get-WsbExecutable
  $nodeInfo = Get-WsbHostNode
  $alreadyRunning = [bool](Get-WsbLegacyProcesses $sandboxExe)
  $cliError = $null
  $storeCliAvailable = $false
  $storeInstanceCount = 0
  if (-not $homeEdition -and $sandboxExe -and $nodeInfo -and -not $alreadyRunning) {
    $cli = Get-WsbCli
    if ($cli) {
      $storeCliAvailable = $true
      try {
        $ids = @(Get-WsbInstanceIds $cli)
        $storeInstanceCount = $ids.Count
        $alreadyRunning = $storeInstanceCount -gt 0
      } catch {
        $cliError = [string]$_.Exception.Message
      }
    }
  }
  $reason = $null
  $missing = $null
  $available = $true
  if ($homeEdition) {
    $available = $false
    $reason = 'home-edition'
    $missing = 'WCU_WSB_HOME_EDITION'
  } elseif (-not $sandboxExe) {
    $available = $false
    $reason = 'not-enabled'
    $missing = 'WCU_WSB_UNAVAILABLE'
  } elseif (-not $nodeInfo) {
    $available = $false
    $reason = 'node-required'
    $missing = 'WCU_WSB_NODE_REQUIRED'
  } elseif ($cliError) {
    $available = $false
    $reason = 'wsb-service-error'
    $missing = 'WCU_WSB_UNAVAILABLE'
  } elseif ($alreadyRunning) {
    $available = $false
    $reason = 'already-running'
    $missing = 'WCU_WSB_ALREADY_RUNNING'
  }
  return [ordered]@{
    ok = $true
    backend = 'wsb'
    available = $available
    reason = $reason
    missing = $missing
    edition = $edition
    sandboxExe = $sandboxExe
    node = $nodeInfo
    vmmsStatus = $null
    trustedHostMatched = $null
    guestAdditions = $null
    guestLocked = $null
    details = [ordered]@{
      homeEdition = $homeEdition
      sandboxInstalled = [bool]$sandboxExe
      nodeInstalled = [bool]$nodeInfo
      nodeVersion = if ($nodeInfo) { $nodeInfo.version } else { $null }
      alreadyRunning = $alreadyRunning
      storeCliAvailable = $storeCliAvailable
      storeInstanceCount = $storeInstanceCount
      cliError = $cliError
    }
  }
}

function New-WsbConfigXml([string]$WorkerHostDir, [string]$NodeHostDir, [string]$RelayHostDir) {
  $sb = [Text.StringBuilder]::new()
  $settings = [Xml.XmlWriterSettings]::new()
  $settings.Indent = $true
  $settings.OmitXmlDeclaration = $true
  $settings.Encoding = [Text.UTF8Encoding]::new($false)
  $writer = [Xml.XmlWriter]::Create($sb, $settings)
  try {
    $writer.WriteStartElement('Configuration')
    $writer.WriteStartElement('MappedFolders')
    foreach ($map in @(
      @{ host = $WorkerHostDir; sandbox = 'C:\WincuWorker'; ro = 'true' },
      @{ host = $NodeHostDir; sandbox = 'C:\WincuNode'; ro = 'true' },
      @{ host = $RelayHostDir; sandbox = 'C:\WincuRelay'; ro = 'false' }
    )) {
      $writer.WriteStartElement('MappedFolder')
      $writer.WriteElementString('HostFolder', $map.host)
      $writer.WriteElementString('SandboxFolder', $map.sandbox)
      $writer.WriteElementString('ReadOnly', $map.ro)
      $writer.WriteEndElement()
    }
    $writer.WriteEndElement()
    $writer.WriteStartElement('LogonCommand')
    $writer.WriteElementString('Command', 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "C:\WincuWorker\scripts\wsb-desktop.ps1" -Mode Guest -GuestRoot "C:\WincuRelay"')
    $writer.WriteEndElement()
    $writer.WriteEndElement()
    $writer.Flush()
  } finally {
    $writer.Dispose()
  }
  return $sb.ToString()
}

function Get-GuestLeaseState([string]$Path) {
  if (-not [IO.File]::Exists($Path)) { return 'cancelled' }
  if (([DateTime]::UtcNow - [IO.File]::GetLastWriteTimeUtc($Path)).TotalSeconds -gt 45) { return 'expired' }
  return 'active'
}

function Find-StaleWsbProcess(
  $Processes,
  [string]$TempRoot,
  [string[]]$StoreInstanceIds = @(),
  [string]$RegistryPath = ''
) {
  # Legacy WindowsSandbox.exe retains the .wsb path in its command line.
  # Windows 11 24H2 Store wsb.exe tracks instances by GUID via wsb-instance.json
  # inside our temp staging directory and/or the plugin active registry file.
  # Never touch active plugin sandboxes or user-created sandboxes.
  $normalizedTemp = [IO.Path]::GetFullPath($TempRoot).TrimEnd('\')
  $rawTemp = $TempRoot.TrimEnd('\')
  $tempPrefixes = @($normalizedTemp)
  if ($rawTemp -and $rawTemp -ine $normalizedTemp) { $tempPrefixes += $rawTemp }
  $prefixRegex = ($tempPrefixes | ForEach-Object { [regex]::Escape($_) }) -join '|'
  $legacyPattern = '(?i)(?:^|\s|")(?<file>(?:' + $prefixRegex + ')\\wcu-wsb-[0-9a-f]{32}\\wincu\.wsb)(?:"|\s|$)'
  $guidPattern = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  $wsbIdPattern = '(?i)(?:^|\s)(?:--id|-i)(?:\s+|=)"?(?<id>[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"?(?:\s|$)'

  # Collect plugin-owned 24H2 Store instance metadata from staging folders and registry.
  $staleStoreRecords = @{}
  $activeStoreIds = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
  $metaFiles = [Collections.Generic.List[string]]::new()
  if ([IO.Directory]::Exists($normalizedTemp)) {
    try {
      foreach ($dir in [IO.Directory]::GetDirectories($normalizedTemp, 'wcu-wsb-*')) {
        $dirName = [IO.Path]::GetFileName($dir)
        if ($dirName -notmatch '^wcu-wsb-[0-9a-f]{32}$') { continue }
        $dirItem = Get-Item -LiteralPath $dir -ErrorAction SilentlyContinue
        if (-not $dirItem -or ($dirItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
        $meta = Join-Path $dir 'wsb-instance.json'
        if ([IO.File]::Exists($meta)) { $metaFiles.Add($meta) }
      }
    } catch {}
  }
  if (-not [string]::IsNullOrWhiteSpace($RegistryPath) -and [IO.File]::Exists($RegistryPath)) {
    $regItem = Get-Item -LiteralPath $RegistryPath -ErrorAction SilentlyContinue
    if ($regItem -and -not ($regItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      $metaFiles.Add($RegistryPath)
    }
  }
  foreach ($metaPath in $metaFiles) {
    try {
      $raw = [IO.File]::ReadAllText($metaPath, [Text.Encoding]::UTF8)
      $record = $raw | ConvertFrom-Json
      if (-not $record -or -not $record.instanceId) { continue }
      $id = [string]$record.instanceId
      if ($id -notmatch $guidPattern) { continue }
      $stage = if ($record.stageRoot) { [string]$record.stageRoot } else { Split-Path -Parent $metaPath }
      if ([string]::IsNullOrWhiteSpace($stage)) { continue }
      $stageFull = [IO.Path]::GetFullPath($stage).TrimEnd('\')
      if (-not $stageFull.StartsWith($normalizedTemp + '\wcu-wsb-', [StringComparison]::OrdinalIgnoreCase)) { continue }
      if ([IO.Path]::GetFileName($stageFull) -notmatch '^wcu-wsb-[0-9a-f]{32}$') { continue }
      $stageExists = [IO.Directory]::Exists($stageFull)
      if ($stageExists) {
        $stageItem = Get-Item -LiteralPath $stageFull -ErrorAction SilentlyContinue
        if (-not $stageItem -or ($stageItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
      }
      $lease = if ($record.leasePath) { [string]$record.leasePath } else { Join-Path (Join-Path $stageFull 'relay') 'lease' }
      $leaseState = Get-GuestLeaseState $lease
      $key = $id.ToLowerInvariant()
      if ($leaseState -eq 'active') {
        [void]$activeStoreIds.Add($key)
        $staleStoreRecords.Remove($key)
      } elseif (-not $activeStoreIds.Contains($key)) {
        $staleStoreRecords[$key] = [pscustomobject]@{
          instanceId = $id
          stageRoot = $stageFull
          leasePath = $lease
          leaseState = $leaseState
        }
      }
    } catch {}
  }

  $handledStoreIds = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
  foreach ($candidate in @($Processes)) {
    if ($null -eq $candidate) { continue }
    $procName = [string]$candidate.Name
    $cmdLine = [string]$candidate.CommandLine
    if ($procName -ieq 'WindowsSandbox.exe') {
      if ($cmdLine -notmatch $legacyPattern) { continue }
      $configPath = $Matches.file
      $stage = Split-Path -Parent $configPath
      $stageItem = Get-Item -LiteralPath $stage -ErrorAction SilentlyContinue
      if (-not $stageItem -or ($stageItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
      $relay = Join-Path $stage 'relay'
      if (-not [IO.File]::Exists($configPath) -or -not [IO.File]::Exists((Join-Path $relay 'worker.json'))) { continue }
      if ((Get-GuestLeaseState (Join-Path $relay 'lease')) -ne 'active') {
        if (-not $candidate.PSObject.Properties['StageRoot']) {
          $candidate | Add-Member -NotePropertyName StageRoot -NotePropertyValue $stage
        }
        $candidate
      }
      continue
    }
    if ($procName -ieq 'wsb.exe' -and $cmdLine -match $wsbIdPattern) {
      $matchedId = [string]$Matches.id
      $key = $matchedId.ToLowerInvariant()
      if ($activeStoreIds.Contains($key) -or -not $staleStoreRecords.ContainsKey($key)) { continue }
      [void]$handledStoreIds.Add($key)
      if (-not $candidate.PSObject.Properties['Kind']) {
        $candidate | Add-Member -NotePropertyName Kind -NotePropertyValue 'store-process'
      }
      if (-not $candidate.PSObject.Properties['InstanceId']) {
        $candidate | Add-Member -NotePropertyName InstanceId -NotePropertyValue $staleStoreRecords[$key].instanceId
      }
      if (-not $candidate.PSObject.Properties['StageRoot']) {
        $candidate | Add-Member -NotePropertyName StageRoot -NotePropertyValue $staleStoreRecords[$key].stageRoot
      }
      $candidate
    }
  }

  foreach ($instanceId in @($StoreInstanceIds)) {
    if ([string]::IsNullOrWhiteSpace($instanceId) -or $instanceId -notmatch $guidPattern) { continue }
    $key = $instanceId.ToLowerInvariant()
    if ($activeStoreIds.Contains($key) -or $handledStoreIds.Contains($key)) { continue }
    if (-not $staleStoreRecords.ContainsKey($key)) { continue }
    [void]$handledStoreIds.Add($key)
    $rec = $staleStoreRecords[$key]
    [pscustomobject]@{
      Kind = 'store-instance'
      Name = 'wsb.exe'
      ProcessId = $null
      InstanceId = $rec.instanceId
      StageRoot = $rec.stageRoot
      LeasePath = $rec.leasePath
      State = $rec.leaseState
    }
  }
}

function Remove-StaleWsbStageDirs(
  [string]$TempRoot,
  [string[]]$ForceStagePaths = @(),
  [string[]]$ExcludePaths = @(),
  [int]$OrphanMinAgeSeconds = 60
) {
  $removed = [Collections.Generic.List[string]]::new()
  if ([string]::IsNullOrWhiteSpace($TempRoot) -or -not [IO.Directory]::Exists($TempRoot)) {
    return @()
  }
  $normalizedTemp = [IO.Path]::GetFullPath($TempRoot).TrimEnd('\')
  $excludeSet = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
  foreach ($ex in @($ExcludePaths)) {
    if ([string]::IsNullOrWhiteSpace($ex)) { continue }
    try { [void]$excludeSet.Add([IO.Path]::GetFullPath($ex).TrimEnd('\')) } catch {}
  }
  $forceSet = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
  foreach ($fp in @($ForceStagePaths)) {
    if ([string]::IsNullOrWhiteSpace($fp)) { continue }
    try { [void]$forceSet.Add([IO.Path]::GetFullPath($fp).TrimEnd('\')) } catch {}
  }
  $candidates = @()
  try { $candidates = [IO.Directory]::GetDirectories($normalizedTemp, 'wcu-wsb-*') } catch { return @() }
  foreach ($dir in $candidates) {
    $dirFull = ''
    try { $dirFull = [IO.Path]::GetFullPath($dir).TrimEnd('\') } catch { continue }
    $dirName = [IO.Path]::GetFileName($dirFull)
    if ($dirName -notmatch '^wcu-wsb-[0-9a-f]{32}$') { continue }
    if ($excludeSet.Contains($dirFull)) { continue }
    $dirItem = Get-Item -LiteralPath $dirFull -ErrorAction SilentlyContinue
    if (-not $dirItem -or -not $dirItem.PSIsContainer -or ($dirItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
    $leasePath = Join-Path (Join-Path $dirFull 'relay') 'lease'
    $leaseState = Get-GuestLeaseState $leasePath
    if ($leaseState -eq 'active') { continue }
    $isForced = $forceSet.Contains($dirFull)
    $isExpiredLease = [IO.File]::Exists($leasePath) -and ($leaseState -eq 'expired')
    $isAgedOrphan = (-not [IO.File]::Exists($leasePath)) -and (([DateTime]::UtcNow - $dirItem.LastWriteTimeUtc).TotalSeconds -ge $OrphanMinAgeSeconds)
    if (-not ($isForced -or $isExpiredLease -or $isAgedOrphan)) { continue }
    for ($attempt = 0; $attempt -lt 3; $attempt++) {
      try {
        Remove-Item -LiteralPath $dirFull -Recurse -Force -ErrorAction Stop
        $removed.Add($dirFull)
        break
      } catch {
        Start-Sleep -Milliseconds 100
      }
    }
  }
  return @($removed)
}

function Wait-WsbCleared(
  [string]$SandboxExe,
  [string]$Cli = '',
  [int]$TimeoutMs = 5000,
  [int]$PollMs = 150
) {
  $deadline = [DateTime]::UtcNow.AddMilliseconds([Math]::Max(0, $TimeoutMs))
  while ($true) {
    $legacyCount = @(Get-WsbLegacyProcesses $SandboxExe).Count
    $storeCount = 0
    $storeChecked = $true
    if (-not [string]::IsNullOrWhiteSpace($Cli)) {
      try {
        $storeCount = @(Get-WsbInstanceIds $Cli).Count
      } catch {
        $storeChecked = $false
      }
    }
    if ($legacyCount -eq 0 -and $storeChecked -and $storeCount -eq 0) {
      return $true
    }
    if ([DateTime]::UtcNow -ge $deadline) {
      return $false
    }
    Start-Sleep -Milliseconds ([Math]::Max(20, $PollMs))
  }
}

function Get-WsbActiveRegistryPath {
  if (-not [string]::IsNullOrWhiteSpace($env:WCU_WSB_REGISTRY_FILE)) {
    return $env:WCU_WSB_REGISTRY_FILE
  }
  if ($env:LOCALAPPDATA) {
    return (Join-Path (Join-Path $env:LOCALAPPDATA 'dsh-computer-use-win') 'wsb-active.json')
  }
  return ''
}

function Save-WsbActiveInstance([string]$InstanceId, [string]$StageRoot, [string]$LeasePath, [string]$RegistryPath = '') {
  $payload = ([ordered]@{
    instanceId = $InstanceId
    stageRoot = $StageRoot
    leasePath = $LeasePath
    startedAt = [DateTime]::UtcNow.ToString('o')
  } | ConvertTo-Json -Compress)
  foreach ($target in @((Join-Path $StageRoot 'wsb-instance.json'), $RegistryPath)) {
    if ([string]::IsNullOrWhiteSpace($target)) { continue }
    try {
      $parent = Split-Path -Parent $target
      if ($parent -and -not [IO.Directory]::Exists($parent)) { [void][IO.Directory]::CreateDirectory($parent) }
      $tmp = $target + '.tmp'
      [IO.File]::WriteAllText($tmp, $payload, $utf8)
      if ([IO.File]::Exists($target)) { [IO.File]::Replace($tmp, $target, [NullString]::Value) }
      else { [IO.File]::Move($tmp, $target) }
    } catch {}
  }
}

function Clear-WsbActiveInstance([string]$InstanceId, [string]$RegistryPath = '') {
  if ([string]::IsNullOrWhiteSpace($RegistryPath) -or -not [IO.File]::Exists($RegistryPath)) { return }
  try {
    $existing = [IO.File]::ReadAllText($RegistryPath, $utf8) | ConvertFrom-Json
    if ($existing -and [string]$existing.instanceId -ieq $InstanceId) {
      [IO.File]::Delete($RegistryPath)
    }
  } catch {}
}

function New-WsbBootStageRecord(
  [string]$Phase,
  [int]$ElapsedMs = 0,
  [string]$Detail = '',
  [string]$ModeKind = 'legacy'
) {
  $meta = switch ($Phase) {
    'launching_sandbox' { @{ step = 1; totalSteps = 3; label = '启动沙盒'; labelEn = 'Launching sandbox' } }
    'waiting_guest_ready' { @{ step = 2; totalSteps = 3; label = '等待客机就绪'; labelEn = 'Waiting for guest ready' } }
    'handshake_complete' { @{ step = 3; totalSteps = 3; label = '握手完成'; labelEn = 'Handshake complete' } }
    'failed' { @{ step = 0; totalSteps = 3; label = '启动失败'; labelEn = 'Startup failed' } }
    default { @{ step = 0; totalSteps = 3; label = $Phase; labelEn = $Phase } }
  }
  return [ordered]@{
    phase = $Phase
    step = $meta.step
    totalSteps = $meta.totalSteps
    label = $meta.label
    labelEn = $meta.labelEn
    detail = $Detail
    mode = $ModeKind
    elapsedMs = [Math]::Max(0, $ElapsedMs)
    timestamp = [DateTime]::UtcNow.ToString('o')
  }
}

function Write-WsbBootStage(
  [string]$Phase,
  [Collections.Generic.List[object]]$History,
  [DateTime]$StartedAt,
  [string]$Detail = '',
  [string]$ModeKind = 'legacy',
  [string[]]$Targets = @()
) {
  $elapsed = [int][Math]::Max(0, ([DateTime]::UtcNow - $StartedAt).TotalMilliseconds)
  $entry = New-WsbBootStageRecord -Phase $Phase -ElapsedMs $elapsed -Detail $Detail -ModeKind $ModeKind
  $isTransition = ($History.Count -eq 0 -or $History[$History.Count - 1].phase -ne $Phase)
  if ($isTransition) {
    $History.Add($entry)
  } else {
    $History[$History.Count - 1] = $entry
  }
  $snapshot = [ordered]@{
    ok = ($Phase -ne 'failed')
    backend = 'wsb'
    phase = $entry.phase
    step = $entry.step
    totalSteps = $entry.totalSteps
    label = $entry.label
    labelEn = $entry.labelEn
    detail = $entry.detail
    mode = $ModeKind
    elapsedMs = $elapsed
    startedAt = $StartedAt.ToString('o')
    updatedAt = $entry.timestamp
    stages = @($History)
  }
  $json = $snapshot | ConvertTo-Json -Depth 6 -Compress
  foreach ($target in @($Targets)) {
    if ([string]::IsNullOrWhiteSpace($target)) { continue }
    try {
      $parent = Split-Path -Parent $target
      if ($parent -and -not [IO.Directory]::Exists($parent)) { [void][IO.Directory]::CreateDirectory($parent) }
      $tmp = $target + '.wsb-stage-tmp'
      [IO.File]::WriteAllText($tmp, $json, $utf8)
      if ([IO.File]::Exists($target)) { [IO.File]::Replace($tmp, $target, [NullString]::Value) }
      else { [IO.File]::Move($tmp, $target) }
    } catch {}
  }
  if ($isTransition -and $env:WCU_WSB_PROGRESS_STDERR -eq '1') {
    $suffix = if ($Detail) { " - $Detail" } else { '' }
    [Console]::Error.WriteLine("[WCU_WSB_STAGE] ($($entry.step)/$($entry.totalSteps)) $($entry.label) ($($entry.phase))$suffix")
  }
  return $snapshot
}

function Get-WsbRelayChunkSize {
  $size = 1048576
  if ($env:WCU_VM_RELAY_CHUNK_BYTES -match '^\d+$') {
    $parsed = 0
    if ([int]::TryParse($env:WCU_VM_RELAY_CHUNK_BYTES, [ref]$parsed) -and $parsed -gt 0) {
      $size = [Math]::Min([Math]::Max($parsed, 16384), 4194304)
    }
  }
  return $size
}

function Start-WsbGuestWorker([string]$Root) {
  if ([string]::IsNullOrWhiteSpace($Root) -or -not (Test-Path -LiteralPath $Root -PathType Container)) {
    throw 'WCU_WSB_GUEST_ROOT_REQUIRED: Windows Sandbox relay folder is missing.'
  }
  $currentSession = (Get-Process -Id $PID).SessionId
  if ($currentSession -gt 0) {
    $waitDeadline = [DateTime]::UtcNow.AddSeconds(15)
    while ([DateTime]::UtcNow -lt $waitDeadline) {
      $hasExplorer = [bool](Get-Process -Name explorer -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $currentSession } | Select-Object -First 1)
      if ($hasExplorer) { break }
      Start-Sleep -Milliseconds 200
    }
  }

  $config = Get-Content -LiteralPath (Join-Path $Root 'worker.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  $workerRoot = if ($config.workerRoot -and (Test-Path -LiteralPath $config.workerRoot -PathType Container)) {
    $config.workerRoot
  } else {
    Split-Path -Parent $PSScriptRoot
  }
  $nodeExe = if ($config.node -and (Test-Path -LiteralPath $config.node -PathType Leaf)) {
    $config.node
  } else {
    $detected = Get-WsbHostNode
    if (-not $detected) { throw 'WCU_WSB_NODE_REQUIRED: host Node.js 22+ is not available inside the guest.' }
    $detected.path
  }

  $start = [Diagnostics.ProcessStartInfo]::new()
  $start.FileName = $nodeExe
  $start.Arguments = '"' + (Join-Path $workerRoot 'mcp\server.mjs') + '"'
  $start.WorkingDirectory = $workerRoot
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $start.RedirectStandardInput = $true
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  foreach ($prop in $config.environment.PSObject.Properties) {
    $val = [string]$prop.Value
    if ($Root -ne 'C:\WincuRelay' -and $val.StartsWith('C:\WincuRelay\', [StringComparison]::OrdinalIgnoreCase)) {
      $val = Join-Path $Root $val.Substring('C:\WincuRelay\'.Length)
    }
    $start.EnvironmentVariables[$prop.Name] = $val
  }

  $lease = Join-Path $Root 'lease'
  $sequence = 0L
  $output = [IO.FileStream]::new((Join-Path $Root 'out.ndjson'), 'CreateNew', 'Write', 'ReadWrite', 1)
  $errors = [IO.FileStream]::new((Join-Path $Root 'worker.log'), 'CreateNew', 'Write', 'ReadWrite', 1)
  $process = [Diagnostics.Process]::new()
  $process.StartInfo = $start
  $started = $false
  $recentCalls = [Collections.Generic.Queue[object]]::new()
  try {
    $started = $process.Start()
    if (-not $started) { throw 'Could not start the Windows Sandbox computer-use worker.' }
    $copyOutput = $process.StandardOutput.BaseStream.CopyToAsync($output)
    $copyError = $process.StandardError.BaseStream.CopyToAsync($errors)
    $inputPipe = [IO.StreamWriter]::new($process.StandardInput.BaseStream, $utf8)
    $inputPipe.AutoFlush = $true
    [IO.File]::WriteAllText((Join-Path $Root 'ready'), [string]$currentSession, $utf8)
    while (-not $process.HasExited) {
      if ((Get-GuestLeaseState $lease) -ne 'active') { break }
      $batch = Join-Path $Root ('in-' + $sequence + '.ndjson')
      if (-not [IO.File]::Exists($batch)) { Start-Sleep -Milliseconds 35; continue }
      try { $lines = [IO.File]::ReadAllLines($batch, $utf8) }
      catch [IO.IOException] { Start-Sleep -Milliseconds 35; continue }
      foreach ($line in $lines) {
        try {
          $message = $line | ConvertFrom-Json
          if ($message.method -eq 'tools/call' -and $null -ne $message.id) {
            if ($recentCalls.Count -ge 64) { [void]$recentCalls.Dequeue() }
            $recentCalls.Enqueue($message.id)
          }
        } catch {}
        $inputPipe.WriteLine($line)
      }
      $sequence++
      try { [IO.File]::Delete($batch) } catch [IO.IOException] {}
    }
  } finally {
    if ($started -and -not $process.HasExited) {
      try {
        foreach ($id in $recentCalls) {
          $inputPipe.WriteLine((@{jsonrpc='2.0';method='notifications/cancelled';params=@{requestId=$id;reason='Windows Sandbox disconnected'}} | ConvertTo-Json -Compress))
        }
        $inputPipe.Dispose()
      } catch {}
      if (-not $process.WaitForExit(1800)) { $process.Kill(); $process.WaitForExit() }
    }
    try { if ($copyOutput) { $copyOutput.GetAwaiter().GetResult() }; if ($copyError) { $copyError.GetAwaiter().GetResult() } } catch {}
    $output.Dispose()
    $errors.Dispose()
    $process.Dispose()
    [IO.File]::WriteAllText((Join-Path $Root 'closed'), '1', $utf8)
  }
}

if ($Mode -eq 'Probe') {
  $probe = Get-WsbProbeState
  [Console]::WriteLine(([ordered]@{
    ok = $true
    backend = 'wsb'
    available = $probe.available
    reason = $probe.reason
    edition = $probe.edition
    vmmsStatus = $null
    trustedHostMatched = $null
    guestAdditions = $null
    guestLocked = $null
    details = $probe.details
  } | ConvertTo-Json -Compress))
  exit 0
}

if ($Mode -eq 'Configure') {
  $probe = Get-WsbProbeState
  [Console]::WriteLine(([ordered]@{ ok = $true; missing = $probe.missing } | ConvertTo-Json -Compress))
  exit 0
}

if ($Mode -eq 'Guest') {
  try {
    Start-WsbGuestWorker $GuestRoot
  } catch {
    if ($GuestRoot -and (Test-Path -LiteralPath $GuestRoot -PathType Container)) {
      [IO.File]::WriteAllText((Join-Path $GuestRoot 'failed'), $_.Exception.Message, $utf8)
    }
    Write-ProtocolError $_.Exception.Message
    exit 1
  }
  exit 0
}

# Relay mode
$stageRoot = $null
$wsbProc = $null
$connectProc = $null
$instanceId = $null
$cli = $null
$activeRegistryPath = Get-WsbActiveRegistryPath
$bootStartedAt = [DateTime]::UtcNow
$bootHistory = [Collections.Generic.List[object]]::new()
$progressTargets = [Collections.Generic.List[string]]::new()
if (-not [string]::IsNullOrWhiteSpace($env:WCU_WSB_PROGRESS_FILE)) {
  $progressTargets.Add($env:WCU_WSB_PROGRESS_FILE)
}
if (-not [string]::IsNullOrWhiteSpace($env:WCU_STATE_FILE)) {
  $stateParent = Split-Path -Parent $env:WCU_STATE_FILE
  if ($stateParent) { $progressTargets.Add((Join-Path $stateParent 'wsb-progress.json')) }
}
$bootModeKind = 'legacy'
try {
  $probe = Get-WsbProbeState
  if ($probe.missing -eq 'WCU_WSB_ALREADY_RUNNING' -and -not ($env:NODE_ENV -eq 'test' -and $env:WCU_WSB_TEST_EXE)) {
    $sandboxes = Get-CimInstance Win32_Process -Filter "Name='WindowsSandbox.exe' OR Name='wsb.exe'" -ErrorAction SilentlyContinue
    $probeCli = Get-WsbCli
    $activeStoreIds = @()
    if ($probeCli) {
      try { $activeStoreIds = @(Get-WsbInstanceIds $probeCli) } catch {}
    }
    $stale = @(Find-StaleWsbProcess $sandboxes ([IO.Path]::GetTempPath()) $activeStoreIds $activeRegistryPath)
    $staleStageRoots = [Collections.Generic.List[string]]::new()
    foreach ($candidate in $stale) {
      if ($candidate.PSObject.Properties['StageRoot'] -and -not [string]::IsNullOrWhiteSpace([string]$candidate.StageRoot)) {
        $staleStageRoots.Add([string]$candidate.StageRoot)
      }
      if ($candidate.PSObject.Properties['InstanceId'] -and $candidate.InstanceId -and $probeCli) {
        [void](Stop-WsbStoreInstance -Cli $probeCli -Id ([string]$candidate.InstanceId))
        Clear-WsbActiveInstance ([string]$candidate.InstanceId) $activeRegistryPath
      }
      if ($candidate.PSObject.Properties['ProcessId'] -and $null -ne $candidate.ProcessId) {
        try {
          $process = Get-Process -Id $candidate.ProcessId -ErrorAction Stop
          if ($process.ProcessName -in @('WindowsSandbox', 'wsb') -and $candidate.CreationDate -and
              [Math]::Abs(($process.StartTime - $candidate.CreationDate).TotalSeconds) -lt 1) {
            $process.Kill()
            [void]$process.WaitForExit(3000)
          }
        } catch {}
      }
    }
    if ($stale.Count -gt 0) {
      [void](Wait-WsbCleared -SandboxExe $probe.sandboxExe -Cli $probeCli -TimeoutMs 5000 -PollMs 150)
      [void](Remove-StaleWsbStageDirs -TempRoot ([IO.Path]::GetTempPath()) -ForceStagePaths $staleStageRoots.ToArray())
      $probe = Get-WsbProbeState
    }
  }
  if (-not ($env:NODE_ENV -eq 'test' -and $env:WCU_WSB_TEST_EXE)) {
    [void](Remove-StaleWsbStageDirs -TempRoot ([IO.Path]::GetTempPath()))
  }
  if ($probe.missing) {
    $msg = switch ($probe.missing) {
      'WCU_WSB_HOME_EDITION' { 'WCU_WSB_HOME_EDITION: Windows Sandbox is not available on Windows Home.' }
      'WCU_WSB_UNAVAILABLE' { 'WCU_WSB_UNAVAILABLE: turn on Windows Sandbox in Windows Features and restart.' }
      'WCU_WSB_NODE_REQUIRED' { 'WCU_WSB_NODE_REQUIRED: install Node.js 22 or newer on this PC for Windows Sandbox.' }
      'WCU_WSB_ALREADY_RUNNING' { 'WCU_WSB_ALREADY_RUNNING: another Windows Sandbox instance is already running.' }
      default { "$($probe.missing): Windows Sandbox is not ready." }
    }
    throw $msg
  }

  $sandboxExe = $probe.sandboxExe
  $hostNodePath = $probe.node.path
  $nodeHostDir = Split-Path -Parent $hostNodePath

  $stageRoot = Join-Path ([IO.Path]::GetTempPath()) ('wcu-wsb-' + [Guid]::NewGuid().ToString('N'))
  $workerDir = Join-Path $stageRoot 'worker'
  $relayDir = Join-Path $stageRoot 'relay'
  [void][IO.Directory]::CreateDirectory($workerDir)
  [void][IO.Directory]::CreateDirectory($relayDir)
  $progressTargets.Add((Join-Path $relayDir 'progress.json'))

  $packageRoot = Split-Path -Parent $PSScriptRoot
  $package = Get-Content -LiteralPath (Join-Path $packageRoot 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  foreach ($entry in @('package.json') + @($package.files)) {
    if ($entry -match '^[A-Za-z0-9_./-]+$' -and $entry -notmatch '(^/|\.\.)') {
      $src = Join-Path $packageRoot $entry
      if (Test-Path -LiteralPath $src -PathType Leaf) {
        $dest = Join-Path $workerDir $entry
        $destParent = Split-Path -Parent $dest
        if (-not [IO.Directory]::Exists($destParent)) { [void][IO.Directory]::CreateDirectory($destParent) }
        Copy-Item -LiteralPath $src -Destination $dest -Force
      }
    }
  }

  $hostFiles = [ordered]@{ WCU_CONFIG_FILE='settings.json'; WCU_ACTIVITY_FILE='activity.json' }
  $guestFiles = [ordered]@{ WCU_STATE_FILE='state.json'; WCU_LAYOUT_FILE='overlay-layout.json' }
  $guestEnvironment = [ordered]@{
    WCU_IMAGE_MODE = 'inline'
    WCU_BROWSER_ATTACH_USER = '0'
    WCU_APPROVAL_LEDGER = 'C:\WincuRelay\approvals.json'
  }
  foreach ($key in @('WCU_TOOL_MODE','WCU_ENABLED_TOOLS','WCU_COMPUTER_USE_ENABLED','WCU_BROWSER_ENABLED','WCU_BROWSER_APP','WCU_BROWSER_HEADLESS','WCU_BROWSER_SIGNIN','WCU_SETTINGS_JSON','WCU_ADAPTER_NOTICES','WCU_APPROVAL_SECRET','WCU_LOCALE')) {
    $value = [Environment]::GetEnvironmentVariable($key)
    if ($null -ne $value) { $guestEnvironment[$key] = $value }
  }
  $updatedInputs = @{}
  foreach ($key in $hostFiles.Keys) {
    $hostFile = [Environment]::GetEnvironmentVariable($key)
    if ($hostFile) {
      $guestEnvironment[$key] = 'C:\WincuRelay\' + $hostFiles[$key]
      if ([IO.File]::Exists($hostFile)) {
        try {
          $body = [IO.File]::ReadAllText($hostFile, $utf8)
          [IO.File]::WriteAllText((Join-Path $relayDir $hostFiles[$key]), $body, $utf8)
          $updatedInputs[$hostFiles[$key]] = $body
        } catch [IO.IOException] {}
      }
    }
  }
  foreach ($key in $guestFiles.Keys) {
    if ([Environment]::GetEnvironmentVariable($key)) {
      $guestEnvironment[$key] = 'C:\WincuRelay\' + $guestFiles[$key]
    }
  }

  $workerPayload = @{
    workerRoot = 'C:\WincuWorker'
    node = ('C:\WincuNode\' + [IO.Path]::GetFileName($hostNodePath))
    environment = $guestEnvironment
  } | ConvertTo-Json -Compress -Depth 5
  [IO.File]::WriteAllText((Join-Path $relayDir 'worker.json'), $workerPayload, $utf8)
  $leasePath = Join-Path $relayDir 'lease'
  [IO.File]::WriteAllText($leasePath, '1', $utf8)

  $wsbFile = Join-Path $stageRoot 'wincu.wsb'
  $wsbXml = New-WsbConfigXml $workerDir $nodeHostDir $relayDir
  [IO.File]::WriteAllText($wsbFile, $wsbXml, $utf8)

  $cli = Get-WsbCli
  $bootModeKind = if ($cli) { 'store-24h2' } else { 'legacy' }
  [void](Write-WsbBootStage -Phase 'launching_sandbox' -History $bootHistory -StartedAt $bootStartedAt -Detail 'Starting Windows Sandbox container' -ModeKind $bootModeKind -Targets $progressTargets.ToArray())
  if ($cli) {
    # Store Sandbox hands off to a service. Track our assigned ID across that handoff.
    $instanceId = [Guid]::NewGuid().ToString()
    Save-WsbActiveInstance -InstanceId $instanceId -StageRoot $stageRoot -LeasePath $leasePath -RegistryPath $activeRegistryPath
    $connectProc = Start-WsbStoreDesktop $cli $instanceId $wsbXml
    $nextStatus = [DateTime]::UtcNow.AddSeconds(5)
  } else {
    $psi = [Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = $sandboxExe
    $psi.Arguments = '"' + $wsbFile + '"'
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
    $wsbProc = [Diagnostics.Process]::Start($psi)
    if (-not $wsbProc) { throw 'WCU_WSB_UNAVAILABLE: could not launch WindowsSandbox.exe.' }
  }

  $hostReader = [IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8)
  $output = [Console]::OpenStandardOutput()
  $read = $hostReader.ReadLineAsync()
  $offset = 0L
  $sequence = 0L
  $inputClosed = $false
  $knownOutputs = @{}
  $relayChunkBytes = Get-WsbRelayChunkSize
  # On Store-capable Windows a first launch may download the entire client.
  $bootMs = if (-not $cli -and [Environment]::OSVersion.Version.Build -ge 26100) { 300000 } else { 60000 }
  if ($env:WCU_WSB_BOOT_TIMEOUT_MS -match '^\d+$' -and [int]$env:WCU_WSB_BOOT_TIMEOUT_MS -gt 0) {
    $bootMs = [int]$env:WCU_WSB_BOOT_TIMEOUT_MS
  }
  $deadline = [DateTime]::UtcNow.AddMilliseconds($bootMs)
  $readyPath = Join-Path $relayDir 'ready'
  $closedPath = Join-Path $relayDir 'closed'
  $failedPath = Join-Path $relayDir 'failed'
  $outPath = Join-Path $relayDir 'out.ndjson'
  $handshakeRecorded = $false
  $consecutiveStatusErrors = 0
  $nextBootProgress = [DateTime]::UtcNow.AddSeconds(5)
  $waitDetail = if (-not $cli -and [Environment]::OSVersion.Version.Build -ge 26100) {
    'Waiting for guest worker ready (first launch on Windows 11 24H2 may download Store Sandbox client)'
  } else {
    'Waiting for guest desktop and MCP worker ready'
  }
  [void](Write-WsbBootStage -Phase 'waiting_guest_ready' -History $bootHistory -StartedAt $bootStartedAt -Detail $waitDetail -ModeKind $bootModeKind -Targets $progressTargets.ToArray())

  do {
    $pending = [Collections.Generic.List[string]]::new()
    while (-not $inputClosed -and $read.IsCompleted -and $pending.Count -lt 64) {
      $line = $read.GetAwaiter().GetResult()
      if ($null -eq $line) { $inputClosed = $true; break }
      $pending.Add($line)
      $read = $hostReader.ReadLineAsync()
    }
    if ($inputClosed -and -not $pending.Count) { break }

    try { [IO.File]::SetLastWriteTimeUtc($leasePath, [DateTime]::UtcNow) } catch {}

    foreach ($key in $hostFiles.Keys) {
      $hostFile = [Environment]::GetEnvironmentVariable($key)
      if (-not $hostFile -or -not [IO.File]::Exists($hostFile)) { continue }
      try { $body = [IO.File]::ReadAllText($hostFile, $utf8) } catch [IO.IOException] { continue }
      $targetName = $hostFiles[$key]
      if ($updatedInputs[$targetName] -cne $body) {
        $destFile = Join-Path $relayDir $targetName
        $temp = $destFile + '.relay-tmp'
        try {
          [IO.File]::WriteAllText($temp, $body, $utf8)
          if ([IO.File]::Exists($destFile)) { [IO.File]::Replace($temp, $destFile, [NullString]::Value) }
          else { [IO.File]::Move($temp, $destFile) }
          $updatedInputs[$targetName] = $body
        } catch [IO.IOException] {}
      }
    }

    $chunk = if ($pending.Count) { ($pending -join "`n") + "`n" } else { '' }
    if ($chunk) {
      $batch = Join-Path $relayDir ('in-' + $sequence + '.ndjson')
      $temp = $batch + '.tmp'
      for ($attempt = 0; ; $attempt++) {
        try {
          [IO.File]::WriteAllText($temp, $chunk, $utf8)
          [IO.File]::Move($temp, $batch)
          break
        } catch [IO.IOException] {
          if ($attempt -ge 5) { throw }
          Start-Sleep -Milliseconds 35
        }
      }
      $sequence++
    }

    $bytesRead = 0
    $hasMoreOutput = $false
    if ([IO.File]::Exists($outPath)) {
      $stream = [IO.FileStream]::new($outPath, 'Open', 'Read', 'ReadWrite')
      try {
        if ($offset -gt $stream.Length) { $offset = $stream.Length }
        $stream.Position = $offset
        $buffer = New-Object byte[] $relayChunkBytes
        while ($bytesRead -lt $relayChunkBytes) {
          $readNow = $stream.Read($buffer, $bytesRead, $relayChunkBytes - $bytesRead)
          if ($readNow -le 0) { break }
          $bytesRead += $readNow
        }
        $offset += $bytesRead
        $hasMoreOutput = ($stream.Position -lt $stream.Length)
        if ($bytesRead -gt 0) {
          $output.Write($buffer, 0, $bytesRead)
          $output.Flush()
        }
      } finally { $stream.Dispose() }
    }

    foreach ($key in $guestFiles.Keys) {
      $hostFile = [Environment]::GetEnvironmentVariable($key)
      if (-not $hostFile) { continue }
      $guestFile = Join-Path $relayDir $guestFiles[$key]
      if (-not [IO.File]::Exists($guestFile)) { continue }
      try { $body = [IO.File]::ReadAllText($guestFile, $utf8) } catch [IO.IOException] { continue }
      # Written again when a temp-file cleanup deleted the host copy (#115).
      if (-not $body -or ($knownOutputs[$key] -ceq $body -and [IO.File]::Exists($hostFile))) { continue }
      $temp = $hostFile + '.wsb-tmp'
      try {
        [IO.File]::WriteAllText($temp, $body, $utf8)
        if ([IO.File]::Exists($hostFile)) { [IO.File]::Replace($temp, $hostFile, [NullString]::Value) }
        else { [IO.File]::Move($temp, $hostFile) }
        $knownOutputs[$key] = $body
      } catch [IO.IOException] {}
    }

    if (-not $handshakeRecorded) {
      if ([IO.File]::Exists($readyPath)) {
        $handshakeRecorded = $true
        $guestSession = ''
        try { $guestSession = [IO.File]::ReadAllText($readyPath, $utf8).Trim() } catch {}
        $readyDetail = if ($guestSession) { "Guest worker session $guestSession ready" } else { 'Guest worker ready' }
        [void](Write-WsbBootStage -Phase 'handshake_complete' -History $bootHistory -StartedAt $bootStartedAt -Detail $readyDetail -ModeKind $bootModeKind -Targets $progressTargets.ToArray())
      } elseif ([DateTime]::UtcNow -ge $nextBootProgress) {
        [void](Write-WsbBootStage -Phase 'waiting_guest_ready' -History $bootHistory -StartedAt $bootStartedAt -Detail $waitDetail -ModeKind $bootModeKind -Targets $progressTargets.ToArray())
        $nextBootProgress = [DateTime]::UtcNow.AddSeconds(5)
      }
    }
    if ([IO.File]::Exists($failedPath)) {
      $failedText = ''
      try { $failedText = [IO.File]::ReadAllText($failedPath, $utf8).Trim() } catch {}
      if ($failedText) { throw $failedText }
    }
    if ([IO.File]::Exists($closedPath) -and $bytesRead -eq 0) {
      throw 'WCU_WSB_WORKER_STOPPED: the Windows Sandbox worker exited.'
    }
    if ($instanceId -and [DateTime]::UtcNow -ge $nextStatus) {
      if ($connectProc -and $connectProc.HasExited -and $connectProc.ExitCode -ne 0) { throw 'WCU_WSB_UNAVAILABLE: could not connect to the sandbox desktop.' }
      try {
        if (@(Get-WsbInstanceIds $cli) -notcontains $instanceId) { throw 'WCU_WSB_EXITED: the sandbox was closed.' }
        $consecutiveStatusErrors = 0
      } catch {
        if ($_.Exception.Message -like 'WCU_WSB_EXITED:*') { throw }
        $consecutiveStatusErrors++
        if ($consecutiveStatusErrors -ge 3) { throw }
      }
      $nextStatus = [DateTime]::UtcNow.AddSeconds(5)
    }
    if ($wsbProc -and $wsbProc.HasExited -and $bytesRead -eq 0) {
      Start-Sleep -Milliseconds 80
      if ([IO.File]::Exists($failedPath)) {
        $failedText = ''
        try { $failedText = [IO.File]::ReadAllText($failedPath, $utf8).Trim() } catch {}
        if ($failedText) { throw $failedText }
      }
      $cli = Get-WsbHandoffCli $wsbProc.ExitCode $readyPath
      if (-not $cli) { throw "WCU_WSB_EXITED: Windows Sandbox exited unexpectedly (exit code $($wsbProc.ExitCode))." }
      $wsbProc.Dispose()
      $wsbProc = $null
      $bootModeKind = 'store-24h2'
      $instanceId = [Guid]::NewGuid().ToString()
      Save-WsbActiveInstance -InstanceId $instanceId -StageRoot $stageRoot -LeasePath $leasePath -RegistryPath $activeRegistryPath
      [void](Write-WsbBootStage -Phase 'launching_sandbox' -History $bootHistory -StartedAt $bootStartedAt -Detail 'Handing off to Windows 11 24H2 Store wsb.exe' -ModeKind $bootModeKind -Targets $progressTargets.ToArray())
      $connectProc = Start-WsbStoreDesktop $cli $instanceId $wsbXml
      [void](Write-WsbBootStage -Phase 'waiting_guest_ready' -History $bootHistory -StartedAt $bootStartedAt -Detail 'Waiting for Store Windows Sandbox guest ready' -ModeKind $bootModeKind -Targets $progressTargets.ToArray())
      $nextStatus = [DateTime]::UtcNow.AddSeconds(5)
      $nextBootProgress = [DateTime]::UtcNow.AddSeconds(5)
      $deadline = [DateTime]::UtcNow.AddMilliseconds($bootMs)
    }
    if (-not [IO.File]::Exists($readyPath) -and [DateTime]::UtcNow -gt $deadline) {
      throw 'WCU_WSB_BOOT_TIMEOUT: Windows Sandbox did not become ready in time. On first use, let Windows finish installing its Sandbox client, then retry.'
    }
    if ($bytesRead -eq 0 -and -not $chunk -and -not $hasMoreOutput) { Start-Sleep -Milliseconds 50 }
  } while ($true)
} catch {
  [void](Write-WsbBootStage -Phase 'failed' -History $bootHistory -StartedAt $bootStartedAt -Detail ([string]$_.Exception.Message) -ModeKind $bootModeKind -Targets $progressTargets.ToArray())
  Write-ProtocolError $_.Exception.Message
  exit 1
} finally {
  if ($stageRoot) {
    $relayDir = Join-Path $stageRoot 'relay'
    $leasePath = Join-Path $relayDir 'lease'
    $readyPath = Join-Path $relayDir 'ready'
    $closedPath = Join-Path $relayDir 'closed'
    if ([IO.File]::Exists($leasePath)) {
      try { [IO.File]::Delete($leasePath) } catch {}
    }
    if ([IO.File]::Exists($readyPath)) {
      $waitEnd = [DateTime]::UtcNow.AddSeconds(3)
      while (-not [IO.File]::Exists($closedPath) -and [DateTime]::UtcNow -lt $waitEnd) {
        if ($wsbProc -and $wsbProc.HasExited) { break }
        Start-Sleep -Milliseconds 60
      }
    }
  }
  if ($instanceId) {
    if ($cli) { [void](Stop-WsbStoreInstance -Cli $cli -Id $instanceId) }
    Clear-WsbActiveInstance $instanceId $activeRegistryPath
  }
  if ($connectProc) { [void](Stop-WsbProcessSafely -Process $connectProc -GracefulWaitMs 1000 -KillWaitMs 3000) }
  if ($wsbProc) { [void](Stop-WsbProcessSafely -Process $wsbProc -GracefulWaitMs 1000 -KillWaitMs 3000) }
  if ($stageRoot -and (Test-Path -LiteralPath $stageRoot)) {
    for ($attempt = 0; $attempt -lt 6; $attempt++) {
      try {
        Remove-Item -LiteralPath $stageRoot -Recurse -Force -ErrorAction Stop
        break
      } catch {
        Start-Sleep -Milliseconds 150
      }
    }
  }
}
