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

function Get-WsbInstanceIds([string]$Cli) {
  $json = & $Cli list --raw | Out-String
  if ($LASTEXITCODE -ne 0) { throw 'WCU_WSB_UNAVAILABLE: could not list Windows Sandbox instances.' }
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

function Start-WsbStoreDesktop([string]$Cli, [string]$Id, [string]$Xml) {
  $configArg = ([xml]$Xml).OuterXml
  if ($PSVersionTable.PSVersion -lt [version]'7.3' -or $PSNativeCommandArgumentPassing -eq 'Legacy') {
    $configArg = $configArg.Replace('"', '\"')
  }
  $reply = & $Cli start --id $Id --config $configArg --raw | Out-String
  if ($LASTEXITCODE -ne 0) { throw "WCU_WSB_UNAVAILABLE: Windows Sandbox could not start. $reply" }
  if (($reply | ConvertFrom-Json).Id -ne $Id) { throw 'WCU_WSB_UNAVAILABLE: unexpected sandbox ID.' }
  # connect may stay attached for the lifetime of the desktop. Serve the relay in parallel.
  return Start-Process -FilePath $Cli -ArgumentList @('connect','--id',$Id,'--raw') -WindowStyle Hidden -PassThru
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
  if (-not $homeEdition -and $sandboxExe -and $nodeInfo -and -not $alreadyRunning) {
    $cli = Get-WsbCli
    if ($cli) { $alreadyRunning = @(Get-WsbInstanceIds $cli).Count -gt 0 }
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
    details = [ordered]@{
      homeEdition = $homeEdition
      sandboxInstalled = [bool]$sandboxExe
      nodeInstalled = [bool]$nodeInfo
      nodeVersion = if ($nodeInfo) { $nodeInfo.version } else { $null }
      alreadyRunning = $alreadyRunning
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

function Find-StaleWsbProcess($Processes, [string]$TempRoot) {
  # The legacy executable retains the .wsb path in its command line. Restrict
  # cleanup to this plugin's staging folders under this Windows profile's temp.
  $prefix = [regex]::Escape([IO.Path]::GetFullPath($TempRoot).TrimEnd('\'))
  $pattern = '(?i)(?:^|\s|")(?<file>' + $prefix + '\\wcu-wsb-[0-9a-f]{32}\\wincu\.wsb)(?:"|\s|$)'
  foreach ($candidate in $Processes) {
    if ($candidate.Name -ne 'WindowsSandbox.exe' -or $candidate.CommandLine -notmatch $pattern) { continue }
    $configPath = $Matches.file
    $stage = Split-Path -Parent $configPath
    $stageItem = Get-Item -LiteralPath $stage -ErrorAction SilentlyContinue
    if (-not $stageItem -or ($stageItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
    $relay = Join-Path $stage 'relay'
    if (-not [IO.File]::Exists($configPath) -or -not [IO.File]::Exists((Join-Path $relay 'worker.json'))) { continue }
    if ((Get-GuestLeaseState (Join-Path $relay 'lease')) -ne 'active') { $candidate }
  }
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
try {
  $probe = Get-WsbProbeState
  if ($probe.missing -eq 'WCU_WSB_ALREADY_RUNNING' -and -not ($env:NODE_ENV -eq 'test' -and $env:WCU_WSB_TEST_EXE)) {
    $sandboxes = Get-CimInstance Win32_Process -Filter "Name='WindowsSandbox.exe'" -ErrorAction SilentlyContinue
    $stale = @(Find-StaleWsbProcess $sandboxes ([IO.Path]::GetTempPath()))
    foreach ($candidate in $stale) {
      try {
        $process = Get-Process -Id $candidate.ProcessId -ErrorAction Stop
        if ($process.ProcessName -eq 'WindowsSandbox' -and $candidate.CreationDate -and
            [Math]::Abs(($process.StartTime - $candidate.CreationDate).TotalSeconds) -lt 1) {
          $process.Kill()
          [void]$process.WaitForExit(3000)
        }
      } catch {}
    }
    if ($stale.Count -gt 0) { $probe = Get-WsbProbeState }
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
  if ($cli) {
    # Store Sandbox hands off to a service. Track our assigned ID across that handoff.
    $instanceId = [Guid]::NewGuid().ToString()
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
    if ([IO.File]::Exists($outPath)) {
      $stream = [IO.FileStream]::new($outPath, 'Open', 'Read', 'ReadWrite')
      try {
        $stream.Position = $offset
        $buffer = New-Object byte[] 131072
        $bytesRead = $stream.Read($buffer, 0, $buffer.Length)
        $offset += $bytesRead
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

    if ([IO.File]::Exists($failedPath)) {
      $failedText = ''
      try { $failedText = [IO.File]::ReadAllText($failedPath, $utf8).Trim() } catch {}
      if ($failedText) { throw $failedText }
    }
    if ([IO.File]::Exists($closedPath) -and $bytesRead -eq 0) {
      throw 'WCU_WSB_WORKER_STOPPED: the Windows Sandbox worker exited.'
    }
    if ($instanceId -and [DateTime]::UtcNow -ge $nextStatus) {
      if ($connectProc.HasExited -and $connectProc.ExitCode -ne 0) { throw 'WCU_WSB_UNAVAILABLE: could not connect to the sandbox desktop.' }
      if (@(Get-WsbInstanceIds $cli) -notcontains $instanceId) { throw 'WCU_WSB_EXITED: the sandbox was closed.' }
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
      $instanceId = [Guid]::NewGuid().ToString()
      $connectProc = Start-WsbStoreDesktop $cli $instanceId $wsbXml
      $nextStatus = [DateTime]::UtcNow.AddSeconds(5)
      $deadline = [DateTime]::UtcNow.AddMilliseconds($bootMs)
    }
    if (-not [IO.File]::Exists($readyPath) -and [DateTime]::UtcNow -gt $deadline) {
      throw 'WCU_WSB_BOOT_TIMEOUT: Windows Sandbox did not become ready in time. On first use, let Windows finish installing its Sandbox client, then retry.'
    }
    if ($bytesRead -eq 0 -and -not $chunk) { Start-Sleep -Milliseconds 50 }
  } while ($true)
} catch {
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
    $null = & $cli stop --id $instanceId --raw
  }
  if ($connectProc) { $connectProc.Dispose() }
  if ($wsbProc) {
    try {
      if (-not $wsbProc.HasExited) {
        try { [void]$wsbProc.CloseMainWindow() } catch {}
        if (-not $wsbProc.WaitForExit(1000)) {
          $wsbProc.Kill()
          [void]$wsbProc.WaitForExit(3000)
        }
      }
    } catch {}
    $wsbProc.Dispose()
  }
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
