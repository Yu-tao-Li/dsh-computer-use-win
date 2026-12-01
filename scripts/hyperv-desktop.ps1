param(
  [Parameter(Mandatory)][ValidateSet('Relay','Configure','Guest','Probe')][string]$Mode,
  [ValidateSet('HyperV','WinRM','VirtualBox')][string]$Backend = 'HyperV',
  [string]$VMName,
  [string]$Target,
  [string]$GuestRoot
)
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8

function Write-ProtocolError([string]$Message) { [Console]::Error.WriteLine($Message) }

function Get-SelectedVm {
  if ([string]::IsNullOrWhiteSpace($VMName)) { throw 'WCU_HYPERV_VM_REQUIRED: name a local Hyper-V virtual machine in Computer Use settings.' }
  if (-not (Get-Command Get-VM -ErrorAction SilentlyContinue)) { throw 'WCU_HYPERV_UNAVAILABLE: Hyper-V PowerShell tools are not installed.' }
  try { $result = @(Get-VM -ComputerName localhost | Where-Object Name -EQ $VMName) }
  catch {
    # Hyper-V refuses a token that is neither elevated nor in Hyper-V
    # Administrators, with a message in the system language and no usable
    # error category, so name the cause from the token itself.
    $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -and
        -not $principal.IsInRole([Security.Principal.SecurityIdentifier]'S-1-5-32-578')) {
      throw 'WCU_HYPERV_PERMISSION: add your Windows account to the Hyper-V Administrators group, then sign out and back in.'
    }
    throw
  }
  if ($result.Count -ne 1) { throw 'WCU_HYPERV_VM_UNKNOWN: the configured local virtual machine could not be found.' }
  return $result[0]
}

# Read the same desktop and Node information during setup and relay startup.
# Setup passes no worker name, so it leaves the guest filesystem alone.
$guestContext = {
  param([string]$name)
  $ErrorActionPreference = 'Stop'
  # A WinRM login can use Task Scheduler for its own interactive account even
  # when that account cannot read the Win32_Process WMI namespace.
  if (-not ('WcuGuestProcess' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Security.Principal;

public static class WcuGuestProcess {
  private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  private const uint TOKEN_QUERY = 0x0008;
  [DllImport("kernel32.dll")]
  private static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("advapi32.dll")]
  private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("kernel32.dll")]
  private static extern bool CloseHandle(IntPtr handle);

  public static string OwnerSid(int pid) {
    var process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (process == IntPtr.Zero) return null;
    try {
      IntPtr token;
      if (!OpenProcessToken(process, TOKEN_QUERY, out token)) return null;
      try {
        using (var identity = new WindowsIdentity(token)) {
          return identity.User == null ? null : identity.User.Value;
        }
      } finally { CloseHandle(token); }
    } finally { CloseHandle(process); }
  }
}
'@
  }
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  try { $sid = $identity.User.Value } finally { $identity.Dispose() }
  $desktop = @(Get-Process -Name explorer -ErrorAction SilentlyContinue | Where-Object {
    $_.SessionId -gt 0 -and [WcuGuestProcess]::OwnerSid($_.Id) -eq $sid
  } | Select-Object -ExpandProperty SessionId -Unique)
  if ($desktop.Count -ne 1) {
    return @{ missing='WCU_HYPERV_DESKTOP_REQUIRED'; message='WCU_HYPERV_DESKTOP_REQUIRED: sign in to the target desktop with the configured Windows account.' }
  }
  $node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source
  if (-not $node) {
    $node = @((Join-Path $env:ProgramFiles 'nodejs\node.exe'), (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe')) |
      Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
  }
  $version = if ($node) { & $node --version | Select-Object -First 1 }
  if ($version -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 22) {
    return @{ missing='WCU_HYPERV_NODE_REQUIRED'; message='WCU_HYPERV_NODE_REQUIRED: install Node.js 22 or newer on the target Windows.' }
  }
  if (-not $name) { return @{ missing=$null } }
  $folder = Join-Path $env:LOCALAPPDATA ('dsh-computer-use-win\hyperv-workers\' + $name)
  [void][IO.Directory]::CreateDirectory($folder)
  @{ root=$folder; node=$node; sessionId=$desktop[0]; userSid=$sid }
}

function Connect-Guest($Vm, [pscredential]$Credential) {
  if ($Vm.State -in @('Off','Saved')) {
    $cold = $Vm.State -eq 'Off'
    Start-VM -VM $Vm | Out-Null
    if ($cold) {
      $deadline = [DateTime]::UtcNow.AddSeconds(35)
      do {
        $heartbeat = (Get-VM -ComputerName localhost -Id $Vm.Id).Heartbeat
        if ($heartbeat -in @('OkApplicationsHealthy','OkApplicationsUnknown','Disabled')) { break }
        Start-Sleep -Milliseconds 500
      } while ([DateTime]::UtcNow -lt $deadline)
    }
  }
  elseif ($Vm.State -ne 'Running') { throw 'WCU_HYPERV_VM_UNAVAILABLE: start the selected virtual machine and try again.' }
  if (-not $env:COMPUTERNAME) { $env:COMPUTERNAME = [Environment]::MachineName }
  # The GUI user must already have an interactive desktop. PowerShell Direct is
  # used only for staging and transport and has no interactive desktop itself.
  return (New-PSSession -VMId $Vm.Id -Credential $Credential)
}

function Resolve-Guest {
  if ($Backend -eq 'VirtualBox') { return (Resolve-VBoxGuest $Target) }
  if ($Backend -eq 'HyperV') {
    $vm = Get-SelectedVm
    return [pscustomobject]@{ Kind = 'HyperV'; Key = $vm.Id.ToString('D'); Name = $vm.Name; Vm = $vm }
  }
  $err = 'WCU_REMOTE_HOST_REQUIRED: enter the remote Windows address (IP or computer name, optional :port) in Computer Use settings.'
  if ([string]::IsNullOrWhiteSpace($Target) -or $Target.Trim().StartsWith('-') -or ($Target -match '[\x00-\x1f\s]')) { throw $err }
  $trimmed = $Target.Trim()
  $remoteHost = $null
  $port = 5985
  $portText = $null
  if ($trimmed -match '^\[([0-9A-Fa-f:]+)\](?::(\d+))?$') {
    $remoteHost = $Matches[1]
    $portText = $Matches[2]
    $parsedIp = $null
    if (-not [Net.IPAddress]::TryParse($remoteHost, [ref]$parsedIp) -or $parsedIp.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetworkV6) { throw $err }
  } elseif ($trimmed -match '^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)(?::(\d+))?$') {
    $remoteHost = $Matches[1]
    $portText = $Matches[2]
  } else {
    throw $err
  }
  if ($null -ne $portText -and $portText -ne '') {
    $parsed = 0
    if (-not [int]::TryParse($portText, [ref]$parsed) -or $parsed -lt 1 -or $parsed -gt 65535) { throw $err }
    $port = $parsed
  }
  $canonical = if ($remoteHost.Contains(':')) { "[$remoteHost]:$port" } else { "${remoteHost}:$port" }
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    $bytes = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($canonical.ToLowerInvariant()))
    $hex = [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant().Substring(0, 32)
  } finally {
    $sha.Dispose()
  }
  return [pscustomobject]@{ Kind = 'WinRM'; Key = ('winrm-' + $hex); Name = $canonical; Host = $remoteHost; Port = $port }
}

function Connect-Target($Guest, [pscredential]$Credential) {
  if ($Guest.Kind -eq 'VirtualBox') { return (Open-VBoxGuest $Guest $Credential) }
  if ($Guest.Kind -eq 'HyperV') { return (Connect-Guest $Guest.Vm $Credential) }
  $option = New-PSSessionOption -OpenTimeout 20000 -OperationTimeout 120000
  try {
    return (New-PSSession -ComputerName $Guest.Host -Port $Guest.Port -Credential $Credential -Authentication Negotiate -SessionOption $option -ErrorAction Stop)
  } catch {
    $message = [string]$_.Exception.Message
    $codes = @()
    foreach ($ex in @(
      $_.Exception,
      $_.Exception.InnerException,
      $(if ($_.Exception.PSObject.Properties['ErrorRecord'] -and $_.Exception.ErrorRecord) { $_.Exception.ErrorRecord.Exception }),
      $(if ($_.Exception.PSObject.Properties['ErrorRecord'] -and $_.Exception.ErrorRecord -and $_.Exception.ErrorRecord.Exception) { $_.Exception.ErrorRecord.Exception.InnerException })
    )) {
      if (-not $ex) { continue }
      if ($ex.PSObject.Properties['ErrorCode'] -and $null -ne $ex.ErrorCode -and $ex.ErrorCode -ne 0) { $codes += $ex.ErrorCode }
      if ($ex.PSObject.Properties['NativeErrorCode'] -and $null -ne $ex.NativeErrorCode -and $ex.NativeErrorCode -ne 0) { $codes += $ex.NativeErrorCode }
    }
    if ($message -match 'TrustedHosts' -or @($codes | Where-Object { $_ -in @(-2144108316, 2150858980) }).Count -gt 0) {
      throw 'WCU_REMOTE_TRUST: add this address to WinRM TrustedHosts on this PC (see the setup step), then try again.'
    }
    if (@($codes | Where-Object { $_ -in @(1326, 1327, 1330, 1331, 1907, 1909, -2147023570, -2147023569, -2147023566, -2147023565, -2147022989, -2147022987) }).Count -gt 0 -or $_.FullyQualifiedErrorId -match 'LogonFailure' -or $message -match '(?i)logon failure|password has expired') {
      throw ('WCU_REMOTE_SIGNIN_FAILED: ' + $message)
    }
    if (@($codes | Where-Object { $_ -in @(5, -2147024891) }).Count -gt 0 -or $_.FullyQualifiedErrorId -match '^AccessDenied(?:,|$)' -or $message -match '(?i)access is denied') {
      throw ('WCU_REMOTE_ACCESS_DENIED: The target refused the WinRM session. Check the account''s PowerShell remoting permissions. ' + $message)
    }
    $localWinrm = Get-Service -Name WinRM -ErrorAction SilentlyContinue
    if (-not $localWinrm -or $localWinrm.Status -ne 'Running') {
      throw ('WCU_REMOTE_CLIENT: ' + $message)
    }
    throw ('WCU_REMOTE_UNREACHABLE: ' + $message)
  }
}

function Get-GuestLeaseState([string]$Path) {
  if (-not [IO.File]::Exists($Path)) { return 'cancelled' }
  if (([DateTime]::UtcNow - [IO.File]::GetLastWriteTimeUtc($Path)).TotalSeconds -gt 45) { return 'expired' }
  return 'active'
}

function Start-GuestWorker([string]$Root) {
  $config = Get-Content -LiteralPath (Join-Path $Root 'worker.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  if ((Get-Process -Id $PID).SessionId -ne $config.sessionId -or $config.sessionId -le 0) {
    throw 'WCU_HYPERV_WRONG_SESSION: the worker did not start on the selected interactive desktop.'
  }
  $start = [Diagnostics.ProcessStartInfo]::new()
  $start.FileName = $config.node
  $start.Arguments = '"' + (Join-Path $Root 'mcp\server.mjs') + '"'
  $start.WorkingDirectory = $Root
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $start.RedirectStandardInput = $true
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  foreach ($prop in $config.environment.PSObject.Properties) { $start.EnvironmentVariables[$prop.Name] = [string]$prop.Value }

  $lease = Join-Path $Root 'lease'
  $sequence = 0L
  $output = [IO.FileStream]::new((Join-Path $Root 'out.ndjson'), 'CreateNew', 'Write', 'ReadWrite', 1)
  $errors = [IO.FileStream]::new((Join-Path $Root 'worker.log'), 'CreateNew', 'Write', 'ReadWrite', 1)
  $process = [Diagnostics.Process]::new()
  $process.StartInfo = $start
  $started = $false
  $leaseState = 'active'
  $recentCalls = [Collections.Generic.Queue[object]]::new()
  try {
    $started = $process.Start()
    if (-not $started) { throw 'Could not start the Windows computer-use worker.' }
    $copyOutput = $process.StandardOutput.BaseStream.CopyToAsync($output)
    $copyError = $process.StandardError.BaseStream.CopyToAsync($errors)
    $inputPipe = [IO.StreamWriter]::new($process.StandardInput.BaseStream,$utf8)
    $inputPipe.AutoFlush = $true
    [IO.File]::WriteAllText((Join-Path $Root 'ready'),[string]$config.sessionId)
    while (-not $process.HasExited) {
      $leaseState = Get-GuestLeaseState $lease
      if ($leaseState -ne 'active') { break }
      $batch = Join-Path $Root ('in-' + $sequence + '.ndjson')
      if (-not [IO.File]::Exists($batch)) { Start-Sleep -Milliseconds 35; continue }
      try { $lines = [IO.File]::ReadAllLines($batch,$utf8) }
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
          $inputPipe.WriteLine((@{jsonrpc='2.0';method='notifications/cancelled';params=@{requestId=$id;reason='Isolated desktop disconnected'}} | ConvertTo-Json -Compress))
        }
        $inputPipe.Dispose()
      } catch {}
      if (-not $process.WaitForExit(1800)) { $process.Kill(); $process.WaitForExit() }
    }
    try { if ($copyOutput) { $copyOutput.GetAwaiter().GetResult() }; if ($copyError) { $copyError.GetAwaiter().GetResult() } } catch {}
    $output.Dispose()
    $errors.Dispose()
    $process.Dispose()
    [IO.File]::WriteAllText((Join-Path $Root 'closed'),'1')
  }
  return ($leaseState -eq 'expired')
}

$guestCleanup = {
  param($root,$name)
  $directory = Join-Path $env:LOCALAPPDATA 'dsh-computer-use-win\hyperv-workers'
  $owned = Get-Item -LiteralPath $root -Force -ErrorAction SilentlyContinue
  if (-not $owned -or -not $owned.PSIsContainer -or $name -notmatch '^Wincu-Guest-[0-9a-f]{32}$' -or
      $owned.FullName -ne [IO.Path]::GetFullPath((Join-Path $directory $name)) -or
      ($owned.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return }
  # The worker exits when its lease disappears. Merely aging the lease by a
  # few seconds leaves it running during the entire cleanup wait.
  [IO.File]::Delete((Join-Path $owned.FullName 'lease'))
  $deadline = [DateTime]::UtcNow.AddSeconds(3)
  while ([IO.File]::Exists((Join-Path $root 'ready')) -and -not [IO.File]::Exists((Join-Path $root 'closed')) -and [DateTime]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds 60
  }
  try {
    $scheduler = New-Object -ComObject 'Schedule.Service'
    $scheduler.Connect()
    $scheduler.GetFolder('\').DeleteTask($name,0)
  } catch {}
  # Keep guest application data; remove only the worker created for this relay.
  Remove-Item -LiteralPath $owned.FullName -Recurse -Force -ErrorAction SilentlyContinue
}

function Invoke-GuestOperation {
  [CmdletBinding()]
  param($Session, [scriptblock]$ScriptBlock, [object[]]$ArgumentList)
  if ($Backend -eq 'VirtualBox') { return (Invoke-VBoxGuest $Session $ScriptBlock $ArgumentList) }
  Invoke-Command @PSBoundParameters
}

if ($Backend -eq 'VirtualBox') { . (Join-Path $PSScriptRoot 'virtualbox-guest.ps1') }
if ($Mode -eq 'Probe') {
  if ($Backend -eq 'VirtualBox') {
    try {
      $manager = Get-VBoxManager
      $machines = @(if ($manager) { Get-VBoxMachines $manager })
      [Console]::WriteLine((@{ok=$true; backend='virtualbox'; available=[bool]$manager; machines=$machines} | ConvertTo-Json -Depth 4 -Compress))
      exit 0
    } catch { Write-ProtocolError $_.Exception.Message; exit 1 }
  }
  if ($Backend -eq 'WinRM') {
    $svc = Get-Service -Name WinRM -ErrorAction SilentlyContinue
    $serviceExists = [bool]$svc
    $serviceStatus = if ($svc) { [string]$svc.Status } else { 'Missing' }
    $serviceRunning = [bool]($svc -and $svc.Status -eq 'Running')
    $startType = if ($svc -and $svc.PSObject.Properties['StartType'] -and $null -ne $svc.StartType) { [string]$svc.StartType } elseif ($svc) { 'Unknown' } else { 'Missing' }
    $hasPsSession = [bool](Get-Command New-PSSession -ErrorAction SilentlyContinue)
    $trusted = ''
    foreach ($regPath in @(
      'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WSMAN\Client',
      'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WinRM\Client'
    )) {
      try {
        $props = Get-ItemProperty -LiteralPath $regPath -ErrorAction SilentlyContinue
        if ($props) {
          foreach ($propName in @('trusted_hosts', 'TrustedHosts', 'TrustedHostsList')) {
            if ($props.PSObject.Properties[$propName] -and -not [string]::IsNullOrWhiteSpace([string]$props.$propName)) {
              $trusted = [string]$props.$propName
              break
            }
          }
        }
      } catch {}
      if ($trusted) { break }
    }
    $trustedHostsConfigured = -not [string]::IsNullOrWhiteSpace($trusted)
    $available = $serviceExists -and $hasPsSession -and ($startType -ne 'Disabled')
    $reason = if ($available) { $null } elseif (-not $serviceExists -or -not $hasPsSession) { 'winrm-missing' } else { 'service-disabled' }
    [Console]::WriteLine(([ordered]@{
      ok = $true
      backend = 'winrm'
      available = $available
      reason = $reason
      details = [ordered]@{
        serviceExists = $serviceExists
        serviceStatus = $serviceStatus
        serviceRunning = $serviceRunning
        startType = $startType
        hasPsSession = $hasPsSession
        trustedHostsConfigured = $trustedHostsConfigured
      }
    } | ConvertTo-Json -Compress))
    exit 0
  }
  $edition = ''
  try {
    $edition = [string](Get-ItemPropertyValue -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -Name 'EditionID' -ErrorAction Stop)
  } catch {
    try {
      $props = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -Name 'EditionID' -ErrorAction SilentlyContinue
      if ($props) { $edition = [string]$props.EditionID }
    } catch {}
  }
  $homeEdition = $edition -match '^Core'
  $tools = [bool](Get-Command Get-VM -ErrorAction SilentlyContinue)
  $service = [bool](Get-Service vmms -ErrorAction SilentlyContinue)
  $available = $tools -and $service
  $reason = if ($available) { $null } elseif ($homeEdition) { 'home-edition' } else { 'not-enabled' }
  [Console]::WriteLine(([ordered]@{ ok = $true; backend = 'hyperv'; available = $available; reason = $reason; edition = $edition } | ConvertTo-Json -Compress))
  exit 0
}

if ($Mode -eq 'Guest') {
  try {
    # When the host can no longer connect, the guest is the only side that
    # can remove the worker folder and its scheduled task.
    if (Start-GuestWorker $GuestRoot) {
      & $guestCleanup $GuestRoot ([IO.Path]::GetFileName($GuestRoot))
    }
  }
  catch {
    [IO.File]::WriteAllText((Join-Path $GuestRoot 'failed'),$_.Exception.Message,$utf8)
    exit 1
  }
  exit 0
}

$session = $null
$remote = $null
$archive = $null
$taskName = 'Wincu-Guest-' + [Guid]::NewGuid().ToString('N')
try {
  $guest = Resolve-Guest
  . (Join-Path $PSScriptRoot 'native-loader.ps1')
  $credentialRoot = Join-Path (Get-WcuDataRoot) 'hyperv'
  $credentialFile = Join-Path $credentialRoot ($guest.Key + '.credential.xml')
  if ($Mode -eq 'Configure') {
    $credential = Get-Credential -Message "Sign in to the Windows guest $($guest.Name) for Wincu. Use the account already signed in inside this VM."
    if ($null -eq $credential) { [Console]::WriteLine('{"cancelled":true}'); exit 0 }
    try { $session = Connect-Target $guest $credential }
    catch {
      # PowerShell Direct reports a wrong password, a PIN or a guest that has
      # not finished starting in the system language; the settings page shows
      # one sign-in hint for all of them and keeps this text as the detail.
      if ($_.Exception.Message -match '^WCU_(HYPERV|REMOTE)_') { throw }
      if ($guest.Kind -eq 'HyperV') { throw ('WCU_HYPERV_SIGNIN_FAILED: ' + $_.Exception.Message) }
      throw
    }
    # Missing Node or a signed-in desktop is a setup step. An interrupted or
    # failed check must leave the saved connection alone.
    try { $readiness = Invoke-GuestOperation -Session $session -ScriptBlock $guestContext -ErrorAction Stop | Select-Object -First 1 }
    catch { throw ('WCU_HYPERV_READINESS_FAILED: could not check the Windows guest. ' + $_.Exception.Message) }
    $missing = $readiness.missing
    [void][IO.Directory]::CreateDirectory($credentialRoot)
    $pendingCredential = $credentialFile + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
    try {
      $credential | Export-Clixml -LiteralPath $pendingCredential
      if ([IO.File]::Exists($credentialFile)) { [IO.File]::Replace($pendingCredential,$credentialFile,[NullString]::Value) }
      else { [IO.File]::Move($pendingCredential,$credentialFile) }
    } finally {
      Remove-Item -LiteralPath $pendingCredential -ErrorAction SilentlyContinue
    }
    [Console]::WriteLine((@{ ok = $true; missing = $(if ($missing -match '^WCU_HYPERV_(DESKTOP|NODE)_REQUIRED$') { [string]$missing } else { $null }) } | ConvertTo-Json -Compress))
    exit 0
  }

  if (-not (Test-Path -LiteralPath $credentialFile -PathType Leaf)) {
    throw 'WCU_HYPERV_CONFIG_REQUIRED: select Configure connection in Computer Use settings.'
  }
  $credential = Import-Clixml -LiteralPath $credentialFile
  if ($credential -isnot [pscredential]) { throw 'WCU_HYPERV_CONFIG_REQUIRED: configure the connection again.' }
  $session = Connect-Target $guest $credential
  $guestInfo = Invoke-GuestOperation -Session $session -ArgumentList $taskName -ScriptBlock $guestContext
  if ($guestInfo.missing) { throw $guestInfo.message }
  $remote = $guestInfo.root

  Add-Type -AssemblyName System.IO.Compression
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $packageRoot = Split-Path -Parent $PSScriptRoot
  $package = Get-Content -LiteralPath (Join-Path $packageRoot 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  $archive = Join-Path ([IO.Path]::GetTempPath()) ($taskName + '.zip')
  $zip = [IO.Compression.ZipFile]::Open($archive,'Create')
  try {
    foreach ($entry in @('package.json') + @($package.files)) {
      if ($entry -match '^[A-Za-z0-9_./-]+$' -and $entry -notmatch '(^/|\.\.)') {
        $path = Join-Path $packageRoot $entry
        if (Test-Path -LiteralPath $path -PathType Leaf) { [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip,$path,$entry) }
      }
    }
  } finally { $zip.Dispose() }
  $destination = [IO.Path]::Combine($remote,'worker.zip')
  if ($Backend -eq 'VirtualBox') { Copy-VBoxPackage $session $archive $destination }
  else { Copy-Item -LiteralPath $archive -Destination $destination -ToSession $session }

  $hostFiles = [ordered]@{ WCU_CONFIG_FILE='settings.json'; WCU_ACTIVITY_FILE='activity.json' }
  $guestFiles = [ordered]@{ WCU_STATE_FILE='state.json'; WCU_LAYOUT_FILE='overlay-layout.json' }
  $guestEnvironment = @{
    WCU_IMAGE_MODE='inline'; WCU_BROWSER_ATTACH_USER='0'; WCU_APPROVAL_LEDGER=[IO.Path]::Combine($remote,'approvals.json')
  }
  # The guest has its own loopback interface; the host web server's port is not a guest service.
  foreach ($key in @('WCU_TOOL_MODE','WCU_ENABLED_TOOLS','WCU_COMPUTER_USE_ENABLED','WCU_BROWSER_ENABLED','WCU_BROWSER_APP','WCU_BROWSER_HEADLESS','WCU_BROWSER_SIGNIN','WCU_SETTINGS_JSON','WCU_ADAPTER_NOTICES','WCU_APPROVAL_SECRET','WCU_LOCALE')) {
    $value = [Environment]::GetEnvironmentVariable($key)
    if ($null -ne $value) { $guestEnvironment[$key] = $value }
  }
  foreach ($map in @($hostFiles,$guestFiles)) {
    foreach ($key in $map.Keys) {
      if ([Environment]::GetEnvironmentVariable($key)) { $guestEnvironment[$key] = [IO.Path]::Combine($remote,$map[$key]) }
    }
  }
  $payload = @{ sessionId=$guestInfo.sessionId; node=$guestInfo.node; environment=$guestEnvironment } | ConvertTo-Json -Compress -Depth 5
  Invoke-GuestOperation -Session $session -ArgumentList $remote,$taskName,$guestInfo.sessionId,$guestInfo.userSid,$payload -ScriptBlock {
    param($root,$name,$sessionId,$sid,$payload)
    $ErrorActionPreference = 'Stop'
    $utf8 = [Text.UTF8Encoding]::new($false)
    Expand-Archive -LiteralPath (Join-Path $root 'worker.zip') -DestinationPath $root
    [IO.File]::WriteAllText((Join-Path $root 'worker.json'),$payload,$utf8)
    [IO.File]::WriteAllText((Join-Path $root 'lease'),'1',$utf8)
    $scheduler = New-Object -ComObject 'Schedule.Service'
    $scheduler.Connect()
    $folder = $scheduler.GetFolder('\')
    $task = $scheduler.NewTask(0)
    $task.Principal.UserId = $sid
    $task.Principal.LogonType = 3
    $task.Settings.Hidden = $true
    $task.Settings.DisallowStartIfOnBatteries = $false
    $task.Settings.StopIfGoingOnBatteries = $false
    $task.Settings.ExecutionTimeLimit = 'PT0S'
    $action = $task.Actions.Create(0)
    $action.Path = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $script = Join-Path $root 'scripts\hyperv-desktop.ps1'
    $action.Arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "'+$script+'" -Mode Guest -GuestRoot "'+$root+'"'
    $registered = $folder.RegisterTaskDefinition($name,$task,2,$sid,$null,3,$null)
    [void]$registered.RunEx($null,4,[int]$sessionId,$null)
  }

  $hostReader = [IO.StreamReader]::new([Console]::OpenStandardInput(),$utf8)
  $output = [Console]::OpenStandardOutput()
  $read = $hostReader.ReadLineAsync()
  $offset = 0L
  $sequence = 0L
  $inputClosed = $false
  $updatedInputs = @{}
  $knownOutputs = @{}
  $deadline = [DateTime]::UtcNow.AddSeconds(17)
  do {
    $pending = [Collections.Generic.List[string]]::new()
    while (-not $inputClosed -and $read.IsCompleted -and $pending.Count -lt 64) {
      $line = $read.GetAwaiter().GetResult()
      if ($null -eq $line) { $inputClosed = $true; break }
      $pending.Add($line)
      $read = $hostReader.ReadLineAsync()
    }
    if ($inputClosed -and -not $pending.Count) { break }
    $mirrors = @{}
    foreach ($key in $hostFiles.Keys) {
      $file = [Environment]::GetEnvironmentVariable($key)
      if (-not $file -or -not [IO.File]::Exists($file)) { continue }
      try { $body = [IO.File]::ReadAllText($file,$utf8) } catch [IO.IOException] { continue }
      if ($updatedInputs[$hostFiles[$key]] -cne $body) { $mirrors[$hostFiles[$key]] = $body }
    }
    $chunk = if ($pending.Count) { ($pending -join "`n") + "`n" } else { '' }
    $frame = Invoke-GuestOperation -Session $session -ArgumentList $remote,$offset,$chunk,$mirrors,$sequence -ScriptBlock {
      param($root,$offset,$chunk,$mirrors,$sequence)
      $utf8 = [Text.UTF8Encoding]::new($false)
      $lease = Join-Path $root 'lease'
      [IO.File]::SetLastWriteTimeUtc($lease,[DateTime]::UtcNow)
      $mirrored = @()
      foreach ($entry in $mirrors.GetEnumerator()) {
        $file = Join-Path $root $entry.Key
        $temp = $file + '.relay-tmp'
        try {
          [IO.File]::WriteAllText($temp,$entry.Value,$utf8)
          if ([IO.File]::Exists($file)) { [IO.File]::Replace($temp,$file,[NullString]::Value) } else { [IO.File]::Move($temp,$file) }
          $mirrored += $entry.Key
        } catch [IO.IOException] {}
      }
      if ($chunk) {
        # A published batch is immutable. The reader can only see complete lines.
        $batch = Join-Path $root ('in-' + $sequence + '.ndjson')
        $temp = $batch + '.tmp'
        for ($attempt = 0; ; $attempt++) {
          try {
            [IO.File]::WriteAllText($temp,$chunk,$utf8)
            [IO.File]::Move($temp,$batch)
            break
          } catch [IO.IOException] {
            if ($attempt -ge 5) { throw }
            Start-Sleep -Milliseconds 35
          }
        }
      }
      $output = Join-Path $root 'out.ndjson'
      $bytes = ''
      if ([IO.File]::Exists($output)) {
        $stream = [IO.FileStream]::new($output,'Open','Read','ReadWrite')
        try {
          $stream.Position = $offset
          $buffer = New-Object byte[] 131072
          $size = $stream.Read($buffer,0,$buffer.Length)
          $offset += $size
          if ($size) { $bytes = [Convert]::ToBase64String($buffer,0,$size) }
        } finally { $stream.Dispose() }
      }
      $state = @{}
      foreach ($name in @('state.json','overlay-layout.json')) {
        $file = Join-Path $root $name
        if ([IO.File]::Exists($file)) {
          try { $state[$name] = [IO.File]::ReadAllText($file,$utf8) } catch [IO.IOException] {}
        }
      }
      $failed = Join-Path $root 'failed'
      @{
        next=$offset; bytes=$bytes; state=$state; mirrored=$mirrored
        ready=[IO.File]::Exists((Join-Path $root 'ready'))
        closed=[IO.File]::Exists((Join-Path $root 'closed'))
        failed=if ([IO.File]::Exists($failed)) { [IO.File]::ReadAllText($failed,$utf8) } else { '' }
      }
    }
    if ($chunk) { $sequence++ }
    foreach ($name in $frame.mirrored) { $updatedInputs[$name] = $mirrors[$name] }
    foreach ($key in $guestFiles.Keys) {
      $file = [Environment]::GetEnvironmentVariable($key)
      $body = if ($Backend -eq 'VirtualBox') { $frame.state.($guestFiles[$key]) } else { $frame.state[$guestFiles[$key]] }
      # Written again when a temp-file cleanup deleted the host copy (#115).
      if (-not $file -or -not $body -or ($knownOutputs[$key] -ceq $body -and [IO.File]::Exists($file))) { continue }
      $temp = $file + '.hyperv-tmp'
      try {
        [IO.File]::WriteAllText($temp,$body,$utf8)
        if ([IO.File]::Exists($file)) { [IO.File]::Replace($temp,$file,[NullString]::Value) } else { [IO.File]::Move($temp,$file) }
        $knownOutputs[$key] = $body
      } catch [IO.IOException] {}
    }
    if ($frame.bytes) {
      $data = [Convert]::FromBase64String($frame.bytes)
      $output.Write($data,0,$data.Length)
      $output.Flush()
    }
    $offset = $frame.next
    if ($frame.failed) { throw $frame.failed }
    if ($frame.closed -and -not $frame.bytes) { throw 'WCU_HYPERV_WORKER_STOPPED: the isolated desktop worker exited.' }
    if (-not $frame.ready -and [DateTime]::UtcNow -gt $deadline) {
      $taskResult = Invoke-GuestOperation -Session $session -ArgumentList $taskName -ScriptBlock {
        param($name)
        $scheduler = New-Object -ComObject 'Schedule.Service'
        $scheduler.Connect()
        return $scheduler.GetFolder('\').GetTask($name).LastTaskResult
      }
      throw "WCU_HYPERV_DESKTOP_TIMEOUT: the worker could not start in the interactive VM session (Task Scheduler: $taskResult)."
    }
    if (-not $frame.bytes -and -not $chunk) { Start-Sleep -Milliseconds 150 }
  } while ($true)
} catch {
  Write-ProtocolError $_.Exception.Message
  exit 1
} finally {
  if ($session) {
    if ($remote) {
      try {
        Invoke-GuestOperation -Session $session -ArgumentList $remote,$taskName -ScriptBlock $guestCleanup
      } catch {}
    }
    if ($Backend -eq 'VirtualBox') { Close-VBoxGuest $session } else { Remove-PSSession $session }
  }
  if ($archive) { Remove-Item -LiteralPath $archive -ErrorAction SilentlyContinue }
}
