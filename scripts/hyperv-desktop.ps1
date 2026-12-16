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
  if (-not ('WcuGuestSessionState' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class WcuGuestSessionState {
  private const int WTSSessionInfoEx = 25;
  private const int WTS_SESSIONSTATE_LOCK = 0;
  private const int WTS_SESSIONSTATE_UNLOCK = 1;

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct WTSINFOEX_LEVEL1_W {
    public uint SessionId;
    public int SessionState;
    public int SessionFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 33)]
    public string WinStationName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 21)]
    public string UserName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 18)]
    public string DomainName;
    public long LogonTime;
    public long ConnectTime;
    public long DisconnectTime;
    public long LastInputTime;
    public long CurrentTime;
    public uint IncomingBytes;
    public uint OutgoingBytes;
    public uint IncomingFrames;
    public uint OutgoingFrames;
    public uint IncomingCompressedBytes;
    public uint OutgoingCompressedBytes;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct WTSINFOEXW {
    public int Level;
    public WTSINFOEX_LEVEL1_W Data;
  }

  [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool WTSQuerySessionInformation(
    IntPtr hServer, int sessionId, int infoClass, out IntPtr ppBuffer, out int pBytesReturned);

  [DllImport("wtsapi32.dll")]
  private static extern void WTSFreeMemory(IntPtr memory);

  public static string InterpretSessionFlags(int level, int sessionFlags, int osMajor, int osMinor) {
    if (level != 1) return "unknown";
    if (sessionFlags == unchecked((int)0xFFFFFFFF)) return "unknown";
    // Windows 7 / Server 2008 R2 (6.1) reversed LOCK (1) and UNLOCK (0).
    bool win7Reversed = (osMajor == 6 && osMinor == 1);
    int lockValue = win7Reversed ? WTS_SESSIONSTATE_UNLOCK : WTS_SESSIONSTATE_LOCK;
    int unlockValue = win7Reversed ? WTS_SESSIONSTATE_LOCK : WTS_SESSIONSTATE_UNLOCK;
    if (sessionFlags == lockValue) return "locked";
    if (sessionFlags == unlockValue) return "unlocked";
    return "unknown";
  }

  public static string GetSessionLockState(int sessionId) {
    if (sessionId <= 0) return "unknown";
    IntPtr buffer = IntPtr.Zero;
    int bytesReturned = 0;
    try {
      if (!WTSQuerySessionInformation(IntPtr.Zero, sessionId, WTSSessionInfoEx, out buffer, out bytesReturned)) {
        return "unknown";
      }
      if (buffer == IntPtr.Zero || bytesReturned < Marshal.SizeOf(typeof(WTSINFOEXW))) {
        return "unknown";
      }
      var info = (WTSINFOEXW)Marshal.PtrToStructure(buffer, typeof(WTSINFOEXW));
      var ver = Environment.OSVersion.Version;
      return InterpretSessionFlags(info.Level, info.Data.SessionFlags, ver.Major, ver.Minor);
    } catch {
      return "unknown";
    } finally {
      if (buffer != IntPtr.Zero) WTSFreeMemory(buffer);
    }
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
    return @{
      missing = 'WCU_HYPERV_DESKTOP_REQUIRED'
      guestLocked = $null
      lockSource = $null
      sessionId = $null
      message = 'WCU_HYPERV_DESKTOP_REQUIRED: sign in to the target desktop with the configured Windows account.'
    }
  }
  $sessionId = [int]$desktop[0]
  $wtsLockState = if (Get-Command Get-WcuTestSessionLockState -ErrorAction SilentlyContinue) {
    [string](Get-WcuTestSessionLockState $sessionId)
  } else {
    [WcuGuestSessionState]::GetSessionLockState($sessionId)
  }
  $logonUiMatches = @(Get-Process -Name LogonUI -ErrorAction SilentlyContinue | Where-Object {
    $_.SessionId -eq $sessionId -and (
      ($_.PSObject.Properties['ProcessName'] -and [string]$_.ProcessName -ieq 'LogonUI') -or
      ($_.PSObject.Properties['Name'] -and [string]$_.Name -ieq 'LogonUI')
    )
  })
  $wtsLocked = ($wtsLockState -ieq 'locked')
  $logonUiLocked = ($logonUiMatches.Count -gt 0)
  if ($wtsLocked -or $logonUiLocked) {
    $lockSource = if ($wtsLocked -and $logonUiLocked) { 'wts+logonui' } elseif ($wtsLocked) { 'wts' } else { 'logonui' }
    return @{
      missing = 'WCU_HYPERV_DESKTOP_LOCKED'
      guestLocked = $true
      lockSource = $lockSource
      sessionId = $sessionId
      message = 'WCU_HYPERV_DESKTOP_LOCKED: the target Windows desktop is locked. Unlock the VM or remote desktop and try again.'
    }
  }
  $node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source
  if (-not $node) {
    $node = @((Join-Path $env:ProgramFiles 'nodejs\node.exe'), (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe')) |
      Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
  }
  $version = if ($node) { & $node --version | Select-Object -First 1 }
  if ($version -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 22) {
    return @{
      missing = 'WCU_HYPERV_NODE_REQUIRED'
      guestLocked = $false
      lockSource = $null
      sessionId = $sessionId
      message = 'WCU_HYPERV_NODE_REQUIRED: install Node.js 22 or newer on the target Windows.'
    }
  }
  if (-not $name) {
    return @{
      missing = $null
      guestLocked = $false
      lockSource = $null
      sessionId = $sessionId
      message = $null
    }
  }
  $folder = Join-Path $env:LOCALAPPDATA ('dsh-computer-use-win\hyperv-workers\' + $name)
  [void][IO.Directory]::CreateDirectory($folder)
  @{
    root = $folder
    node = $node
    sessionId = $sessionId
    userSid = $sid
    missing = $null
    guestLocked = $false
    lockSource = $null
    message = $null
  }
}

$script:WcuSessionOption = $null

function New-HyperVSessionOption([int]$OpenTimeoutMs = 20000, [int]$OperationTimeoutMs = 120000) {
  $openMs = $OpenTimeoutMs
  $opMs = $OperationTimeoutMs
  if ($env:WCU_HYPERV_OPEN_TIMEOUT_MS -match '^\d+$') {
    $parsed = 0
    if ([int]::TryParse($env:WCU_HYPERV_OPEN_TIMEOUT_MS, [ref]$parsed) -and $parsed -ge 1000) {
      $openMs = [Math]::Min($parsed, 300000)
    }
  }
  if ($env:WCU_HYPERV_OPERATION_TIMEOUT_MS -match '^\d+$') {
    $parsed = 0
    if ([int]::TryParse($env:WCU_HYPERV_OPERATION_TIMEOUT_MS, [ref]$parsed) -and $parsed -ge 1000) {
      $opMs = [Math]::Min($parsed, 600000)
    }
  }
  return (New-PSSessionOption -OpenTimeout $openMs -OperationTimeout $opMs)
}

function Test-NewPSSessionVmSupportsOption {
  $cmd = Get-Command New-PSSession -ErrorAction SilentlyContinue
  if (-not $cmd) { return $false }
  if ($cmd.CommandType -eq 'Function') {
    return [bool]($cmd.Parameters -and $cmd.Parameters.ContainsKey('SessionOption'))
  }
  foreach ($psSet in @($cmd.ParameterSets)) {
    if ($psSet.Name -eq 'VMId') {
      foreach ($p in @($psSet.Parameters)) {
        if ($p.Name -eq 'SessionOption') { return $true }
      }
      return $false
    }
  }
  return $false
}

function Format-HyperVConfigureResult($Readiness) {
  $getField = {
    param($obj, [string]$key)
    if ($null -eq $obj) { return $null }
    if ($obj -is [Collections.IDictionary]) {
      if ($obj.Contains($key)) { return $obj[$key] }
      return $null
    }
    if ($obj.PSObject.Properties[$key]) { return $obj.$key }
    return $null
  }
  $rawMissing = & $getField $Readiness 'missing'
  $rawLocked = & $getField $Readiness 'guestLocked'
  $rawLockSource = & $getField $Readiness 'lockSource'
  $rawSessionId = & $getField $Readiness 'sessionId'
  $rawMessage = & $getField $Readiness 'message'

  $reportedMissing = if ($rawMissing -match '^WCU_HYPERV_(?:DESKTOP_REQUIRED|DESKTOP_LOCKED|NODE_REQUIRED)$') {
    [string]$rawMissing
  } else {
    $null
  }
  $guestLocked = ($reportedMissing -eq 'WCU_HYPERV_DESKTOP_LOCKED') -or ($rawLocked -eq $true)
  if ($guestLocked -and -not $reportedMissing) {
    $reportedMissing = 'WCU_HYPERV_DESKTOP_LOCKED'
  }
  $sessionId = $null
  if ($null -ne $rawSessionId -and "$rawSessionId" -ne '') {
    $parsedSid = 0
    if ([int]::TryParse([string]$rawSessionId, [ref]$parsedSid)) { $sessionId = $parsedSid }
  }
  $lockSource = if ($guestLocked -and -not [string]::IsNullOrWhiteSpace([string]$rawLockSource)) {
    [string]$rawLockSource
  } else {
    $null
  }
  $message = $null
  if ($reportedMissing) {
    if (-not [string]::IsNullOrWhiteSpace([string]$rawMessage)) {
      $message = [string]$rawMessage
    } else {
      $message = switch ($reportedMissing) {
        'WCU_HYPERV_DESKTOP_LOCKED' { 'WCU_HYPERV_DESKTOP_LOCKED: the target Windows desktop is locked. Unlock the VM or remote desktop and try again.' }
        'WCU_HYPERV_DESKTOP_REQUIRED' { 'WCU_HYPERV_DESKTOP_REQUIRED: sign in to the target desktop with the configured Windows account.' }
        'WCU_HYPERV_NODE_REQUIRED' { 'WCU_HYPERV_NODE_REQUIRED: install Node.js 22 or newer on the target Windows.' }
        default { $reportedMissing }
      }
    }
  }
  return [ordered]@{
    ok = $true
    ready = ($null -eq $reportedMissing)
    missing = $reportedMissing
    errorCode = $reportedMissing
    guestLocked = [bool]$guestLocked
    lockSource = $lockSource
    sessionId = $sessionId
    message = $message
  }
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
  $option = New-HyperVSessionOption
  $script:WcuSessionOption = $option
  $PSSessionOption = $option
  $session = if (Test-NewPSSessionVmSupportsOption) {
    New-PSSession -VMId $Vm.Id -Credential $Credential -SessionOption $option -ErrorAction Stop
  } else {
    New-PSSession -VMId $Vm.Id -Credential $Credential -ErrorAction Stop
  }
  if ($session -and $session.PSObject.Properties['Runspace'] -and $session.Runspace -and
      $session.Runspace.PSObject.Properties['ConnectionInfo'] -and $session.Runspace.ConnectionInfo) {
    try {
      if ($option.PSObject.Properties['OpenTimeout'] -and $option.OpenTimeout) {
        $session.Runspace.ConnectionInfo.OpenTimeout = [int]$option.OpenTimeout.TotalMilliseconds
      }
    } catch {}
    try {
      if ($option.PSObject.Properties['OperationTimeout'] -and $option.OperationTimeout) {
        $session.Runspace.ConnectionInfo.OperationTimeout = [int]$option.OperationTimeout.TotalMilliseconds
      }
    } catch {}
  }
  return $session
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
  $option = if (Get-Command New-HyperVSessionOption -ErrorAction SilentlyContinue) {
    New-HyperVSessionOption
  } else {
    New-PSSessionOption -OpenTimeout 20000 -OperationTimeout 120000
  }
  $script:WcuSessionOption = $option
  $PSSessionOption = $option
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

$script:WcuDefaultRelayChunkBytes = 1048576

function Get-RelayChunkSize([int]$Requested = 0) {
  $size = $Requested
  if ($size -le 0 -and $env:WCU_VM_RELAY_CHUNK_BYTES -match '^\d+$') {
    [void][int]::TryParse($env:WCU_VM_RELAY_CHUNK_BYTES, [ref]$size)
  }
  if ($size -le 0) { $size = 1048576 }
  if ($size -lt 16384) { return 16384 }
  if ($size -gt 4194304) { return 4194304 }
  return $size
}

function Read-RelayOutputChunk([string]$Path, [long]$Offset = 0L, [int]$ChunkSize = 1048576) {
  $effectiveChunk = if ($ChunkSize -gt 0) { [Math]::Min([Math]::Max($ChunkSize, 16384), 4194304) } else { 1048576 }
  if (-not [IO.File]::Exists($Path)) {
    return @{ bytes = ''; next = $Offset; bytesRead = 0; chunkSize = $effectiveChunk; hasMore = $false }
  }
  $stream = [IO.FileStream]::new($Path, 'Open', 'Read', 'ReadWrite')
  try {
    if ($Offset -lt 0) { $Offset = 0L }
    if ($Offset -gt $stream.Length) { $Offset = $stream.Length }
    $stream.Position = $Offset
    $buffer = New-Object byte[] $effectiveChunk
    $totalRead = 0
    while ($totalRead -lt $effectiveChunk) {
      $readNow = $stream.Read($buffer, $totalRead, $effectiveChunk - $totalRead)
      if ($readNow -le 0) { break }
      $totalRead += $readNow
    }
    $nextOffset = $Offset + $totalRead
    $bytes = if ($totalRead -gt 0) { [Convert]::ToBase64String($buffer, 0, $totalRead) } else { '' }
    $hasMore = ($stream.Position -lt $stream.Length)
    return @{ bytes = $bytes; next = $nextOffset; bytesRead = $totalRead; chunkSize = $effectiveChunk; hasMore = $hasMore }
  } finally {
    $stream.Dispose()
  }
}

function Test-WinRmTrustedHostMatch([string]$TrustedHosts, [string]$TargetHost) {
  if ([string]::IsNullOrWhiteSpace($TargetHost)) { return $null }
  $candidate = $TargetHost.Trim()
  if ($candidate -match '^\[([0-9A-Fa-f:]+)\](?::\d+)?$') {
    $candidate = $Matches[1]
  } elseif ($candidate -match '^([^:\s]+):(\d+)$') {
    $candidate = $Matches[1]
  }
  if ([string]::IsNullOrWhiteSpace($candidate)) { return $null }
  if ([string]::IsNullOrWhiteSpace($TrustedHosts)) { return $false }
  $entries = @($TrustedHosts -split '[,;]' | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
  foreach ($entry in $entries) {
    if ($entry -eq '*') { return $true }
    $normalizedEntry = if ($entry -match '^\[([0-9A-Fa-f:]+)\]$') { $Matches[1] } else { $entry }
    $escaped = [regex]::Escape($normalizedEntry).Replace('\*', '.*').Replace('\?', '.')
    if ($candidate -imatch ('^' + $escaped + '$')) { return $true }
  }
  return $false
}

function Format-TaskSchedulerResult([object]$Code) {
  if ($null -eq $Code -or "$Code" -eq '') { return '' }
  $num = 0L
  if (-not [long]::TryParse([string]$Code, [ref]$num)) { return '' }
  $u32 = [uint32]([BitConverter]::ToUInt32([BitConverter]::GetBytes([int]$num), 0))
  switch ($u32) {
    0x00041301 { return 'task still starting (check guest antivirus or Node.js path)' }
    0x80070520 { return 'interactive logon session unavailable (ensure the guest desktop is signed in and unlocked)' }
    0x8007052E { return 'guest account logon failure (reconfigure VM credentials)' }
    0x80070005 { return 'access denied starting interactive task in guest' }
    default { return ('HRESULT 0x' + $u32.ToString('X8')) }
  }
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

function Remove-GuestScheduledTask([string]$TaskName) {
  if ([string]::IsNullOrWhiteSpace($TaskName) -or $TaskName -notmatch '^Wincu-Guest-[0-9a-f]{32}$') { return $false }
  $scheduler = $null
  $folder = $null
  try {
    $scheduler = New-Object -ComObject 'Schedule.Service'
    $scheduler.Connect()
    $folder = $scheduler.GetFolder('\')
    $folder.DeleteTask($TaskName, 0)
    return $true
  } catch {
    return $false
  } finally {
    if ($folder -and [Runtime.InteropServices.Marshal]::IsComObject($folder)) {
      try { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($folder) } catch {}
    }
    if ($scheduler -and [Runtime.InteropServices.Marshal]::IsComObject($scheduler)) {
      try { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($scheduler) } catch {}
    }
  }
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
  try { [IO.File]::Delete((Join-Path $owned.FullName 'lease')) } catch {}
  $deadline = [DateTime]::UtcNow.AddSeconds(3)
  while ([IO.File]::Exists((Join-Path $root 'ready')) -and -not [IO.File]::Exists((Join-Path $root 'closed')) -and [DateTime]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds 60
  }
  $scheduler = $null
  $folder = $null
  try {
    $scheduler = New-Object -ComObject 'Schedule.Service'
    $scheduler.Connect()
    $folder = $scheduler.GetFolder('\')
    $folder.DeleteTask($name,0)
  } catch {} finally {
    if ($folder -and [Runtime.InteropServices.Marshal]::IsComObject($folder)) {
      try { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($folder) } catch {}
    }
    if ($scheduler -and [Runtime.InteropServices.Marshal]::IsComObject($scheduler)) {
      try { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($scheduler) } catch {}
    }
  }
  # Keep guest application data; remove only the worker created for this relay.
  Remove-Item -LiteralPath $owned.FullName -Recurse -Force -ErrorAction SilentlyContinue
}

function Invoke-GuestExitSelfCleanup(
  [string]$Root,
  [string]$TaskName,
  [bool]$LeaseExpired = $false,
  [bool]$HadError = $false,
  [int]$GraceMs = 2000
) {
  $result = [ordered]@{
    mode = if ($LeaseExpired) { 'lease-expired' } elseif ($HadError) { 'error-exit' } else { 'worker-exit' }
    taskRemoved = $false
    rootRemoved = $false
  }
  if ([string]::IsNullOrWhiteSpace($TaskName) -or $TaskName -notmatch '^Wincu-Guest-[0-9a-f]{32}$') {
    return $result
  }
  if ($LeaseExpired) {
    if (-not [string]::IsNullOrWhiteSpace($Root) -and [IO.Directory]::Exists($Root)) {
      try { & $guestCleanup $Root $TaskName } catch {}
    }
    $result.taskRemoved = [bool](Remove-GuestScheduledTask $TaskName) -or (-not [IO.Directory]::Exists($Root))
    $result.rootRemoved = (-not [string]::IsNullOrWhiteSpace($Root) -and -not [IO.Directory]::Exists($Root))
    return $result
  }
  # On abnormal exit or early worker exit, give the host a brief window to poll
  # failed/closed before removing the scheduled task so error diagnostics are
  # never lost while preventing permanent orphaned scheduled tasks.
  $leasePath = if (-not [string]::IsNullOrWhiteSpace($Root)) { Join-Path $Root 'lease' } else { '' }
  if (-not [string]::IsNullOrWhiteSpace($Root) -and [IO.Directory]::Exists($Root)) {
    $closedPath = Join-Path $Root 'closed'
    if (-not [IO.File]::Exists($closedPath)) {
      try { [IO.File]::WriteAllText($closedPath, '1', [Text.UTF8Encoding]::new($false)) } catch {}
    }
    $waitUntil = [DateTime]::UtcNow.AddMilliseconds([Math]::Max(0, $GraceMs))
    while ([DateTime]::UtcNow -lt $waitUntil) {
      if (-not [IO.Directory]::Exists($Root) -or ($leasePath -and (Get-GuestLeaseState $leasePath) -ne 'active')) {
        break
      }
      Start-Sleep -Milliseconds 60
    }
  }
  $result.taskRemoved = [bool](Remove-GuestScheduledTask $TaskName)
  if (-not [string]::IsNullOrWhiteSpace($Root) -and [IO.Directory]::Exists($Root) -and
      $leasePath -and (Get-GuestLeaseState $leasePath) -ne 'active') {
    try { & $guestCleanup $Root $TaskName } catch {}
    $result.rootRemoved = -not [IO.Directory]::Exists($Root)
  }
  return $result
}

function Invoke-GuestOperation {
  [CmdletBinding()]
  param($Session, [scriptblock]$ScriptBlock, [object[]]$ArgumentList)
  if ($Backend -eq 'VirtualBox') { return (Invoke-VBoxGuest $Session $ScriptBlock $ArgumentList) }
  if ($script:WcuSessionOption) { $PSSessionOption = $script:WcuSessionOption }
  Invoke-Command @PSBoundParameters
}

if ($Backend -eq 'VirtualBox') { . (Join-Path $PSScriptRoot 'virtualbox-guest.ps1') }
if ($Mode -eq 'Probe') {
  if ($Backend -eq 'VirtualBox') {
    try {
      $manager = Get-VBoxManager
      $machines = @(if ($manager) { Get-VBoxMachines $manager })
      $guestAdditions = Get-VBoxGuestAdditionsSummary $machines $Target
      [Console]::WriteLine(([ordered]@{
        ok = $true
        backend = 'virtualbox'
        available = [bool]$manager
        machines = $machines
        vmmsStatus = $null
        trustedHostMatched = $null
        guestLocked = $null
        guestAdditions = $guestAdditions
        details = [ordered]@{
          managerInstalled = [bool]$manager
          machineCount = $machines.Count
          runningCount = @($machines | Where-Object { $_.running }).Count
          guestAdditions = $guestAdditions
        }
      } | ConvertTo-Json -Depth 6 -Compress))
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
    $trustedEntries = @(if ($trusted) { $trusted -split '[,;]' | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' } })
    $trustedHostsConfigured = $trustedEntries.Count -gt 0
    $trustedHostsWildcard = [bool]($trustedEntries -contains '*')
    $trustedHostMatched = Test-WinRmTrustedHostMatch $trusted $Target
    $available = $serviceExists -and $hasPsSession -and ($startType -ne 'Disabled')
    $reason = if ($available) { $null } elseif (-not $serviceExists -or -not $hasPsSession) { 'winrm-missing' } else { 'service-disabled' }
    $details = [ordered]@{
      serviceExists = $serviceExists
      serviceStatus = $serviceStatus
      serviceRunning = $serviceRunning
      startType = $startType
      hasPsSession = $hasPsSession
      trustedHostsConfigured = $trustedHostsConfigured
      trustedHostsWildcard = $trustedHostsWildcard
      trustedHostsCount = $trustedEntries.Count
      trustedHostMatched = $trustedHostMatched
    }
    if (-not [string]::IsNullOrWhiteSpace($Target)) { $details.targetHost = $Target.Trim() }
    [Console]::WriteLine(([ordered]@{
      ok = $true
      backend = 'winrm'
      available = $available
      reason = $reason
      vmmsStatus = $null
      trustedHostMatched = $trustedHostMatched
      guestAdditions = $null
      guestLocked = $null
      details = $details
    } | ConvertTo-Json -Depth 5 -Compress))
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
  $vmmsSvc = Get-Service -Name vmms -ErrorAction SilentlyContinue
  $service = [bool]$vmmsSvc
  $vmmsStatus = if ($vmmsSvc) { [string]$vmmsSvc.Status } else { 'Missing' }
  $vmmsRunning = [bool]($vmmsSvc -and $vmmsSvc.Status -eq 'Running')
  $hasHyperVPermission = $false
  try {
    $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
    $hasHyperVPermission = [bool](
      $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -or
      $principal.IsInRole([Security.Principal.SecurityIdentifier]'S-1-5-32-578')
    )
  } catch {}
  $machines = @()
  if ($tools -and $vmmsRunning -and $hasHyperVPermission) {
    try {
      $machines = @(Get-VM -ComputerName localhost -ErrorAction Stop | ForEach-Object {
        [ordered]@{
          id = $_.Id.ToString('D')
          name = [string]$_.Name
          state = [string]$_.State
          running = ($_.State -eq 'Running')
        }
      })
    } catch {}
  }
  $available = $tools -and $vmmsRunning
  $reason = if ($available) {
    if ($hasHyperVPermission) { $null } else { 'permission' }
  } elseif ($homeEdition) {
    'home-edition'
  } elseif ($tools -and $service -and -not $vmmsRunning) {
    'vmms-stopped'
  } else {
    'not-enabled'
  }
  [Console]::WriteLine(([ordered]@{
    ok = $true
    backend = 'hyperv'
    available = $available
    reason = $reason
    edition = $edition
    vmmsStatus = $vmmsStatus
    trustedHostMatched = $null
    guestAdditions = $null
    guestLocked = $null
    machines = $machines
    details = [ordered]@{
      homeEdition = $homeEdition
      toolsInstalled = $tools
      serviceExists = $service
      vmmsStatus = $vmmsStatus
      vmmsRunning = $vmmsRunning
      hasHyperVPermission = $hasHyperVPermission
      machineCount = $machines.Count
    }
  } | ConvertTo-Json -Depth 5 -Compress))
  exit 0
}

if ($Mode -eq 'Guest') {
  $guestTaskName = if (-not [string]::IsNullOrWhiteSpace($GuestRoot)) { [IO.Path]::GetFileName($GuestRoot.TrimEnd('\', '/')) } else { '' }
  $leaseExpired = $false
  $hadError = $false
  try {
    # When the host can no longer connect, the guest is the only side that
    # can remove the worker folder and its scheduled task.
    $leaseExpired = [bool](Start-GuestWorker $GuestRoot)
  } catch {
    $hadError = $true
    if (-not [string]::IsNullOrWhiteSpace($GuestRoot) -and [IO.Directory]::Exists($GuestRoot)) {
      try { [IO.File]::WriteAllText((Join-Path $GuestRoot 'failed'), $_.Exception.Message, $utf8) } catch {}
    }
  } finally {
    if ($guestTaskName -match '^Wincu-Guest-[0-9a-f]{32}$') {
      try {
        $graceMs = 2000
        if ($env:WCU_GUEST_CLEANUP_GRACE_MS -match '^\d+$') {
          $parsedGrace = 0
          if ([int]::TryParse($env:WCU_GUEST_CLEANUP_GRACE_MS, [ref]$parsedGrace)) {
            $graceMs = [Math]::Max(0, [Math]::Min($parsedGrace, 10000))
          }
        }
        [void](Invoke-GuestExitSelfCleanup -Root $GuestRoot -TaskName $guestTaskName -LeaseExpired $leaseExpired -HadError $hadError -GraceMs $graceMs)
      } catch {}
    }
  }
  if ($hadError) { exit 1 }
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
    $configPayload = Format-HyperVConfigureResult $readiness
    [Console]::WriteLine(($configPayload | ConvertTo-Json -Compress))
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
  $relayChunkBytes = Get-RelayChunkSize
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
    $frame = Invoke-GuestOperation -Session $session -ArgumentList $remote,$offset,$chunk,$mirrors,$sequence,$relayChunkBytes -ScriptBlock {
      param($root,$offset,$chunk,$mirrors,$sequence,$chunkBytes = 1048576)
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
      $effectiveChunk = if ($chunkBytes -is [int] -and $chunkBytes -gt 0) {
        [Math]::Min([Math]::Max($chunkBytes, 16384), 4194304)
      } else {
        1048576
      }
      $output = Join-Path $root 'out.ndjson'
      $bytes = ''
      $bytesRead = 0
      $hasMore = $false
      if ([IO.File]::Exists($output)) {
        $stream = [IO.FileStream]::new($output,'Open','Read','ReadWrite')
        try {
          if ($offset -lt 0) { $offset = 0L }
          if ($offset -gt $stream.Length) { $offset = $stream.Length }
          $stream.Position = $offset
          $buffer = New-Object byte[] $effectiveChunk
          while ($bytesRead -lt $effectiveChunk) {
            $size = $stream.Read($buffer,$bytesRead,$effectiveChunk - $bytesRead)
            if ($size -le 0) { break }
            $bytesRead += $size
          }
          $offset += $bytesRead
          if ($bytesRead -gt 0) { $bytes = [Convert]::ToBase64String($buffer,0,$bytesRead) }
          $hasMore = ($stream.Position -lt $stream.Length)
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
        next=$offset; bytes=$bytes; bytesRead=$bytesRead; chunkSize=$effectiveChunk; hasMore=$hasMore
        state=$state; mirrored=$mirrored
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
    $receivedLength = 0
    if ($frame.bytes) {
      $data = [Convert]::FromBase64String($frame.bytes)
      $receivedLength = $data.Length
      $output.Write($data,0,$data.Length)
      $output.Flush()
    }
    if ($null -ne $frame.next) { $offset = [long]$frame.next } else { $offset += $receivedLength }
    if ($frame.failed) { throw $frame.failed }
    if ($frame.closed -and -not $frame.bytes) { throw 'WCU_HYPERV_WORKER_STOPPED: the isolated desktop worker exited.' }
    if (-not $frame.ready -and [DateTime]::UtcNow -gt $deadline) {
      $taskResult = $null
      try {
        $taskResult = Invoke-GuestOperation -Session $session -ArgumentList $taskName -ScriptBlock {
          param($name)
          $scheduler = New-Object -ComObject 'Schedule.Service'
          $scheduler.Connect()
          return $scheduler.GetFolder('\').GetTask($name).LastTaskResult
        }
      } catch {
        $taskResult = $null
      }
      $resultHint = Format-TaskSchedulerResult $taskResult
      $taskDetail = if ($null -ne $taskResult -and "$taskResult" -ne '') { "Task Scheduler: $taskResult" } else { 'Task Scheduler status unavailable' }
      $suffix = if ($resultHint) { " - $resultHint" } else { '' }
      throw "WCU_HYPERV_DESKTOP_TIMEOUT: the worker could not start in the interactive VM session ($taskDetail$suffix)."
    }
    if (-not $frame.bytes -and -not $chunk -and -not $frame.hasMore) { Start-Sleep -Milliseconds 150 }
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
