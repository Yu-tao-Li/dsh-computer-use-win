# Exercise the shipped relay code with fake remoting and a private worker tree.
param([string]$RelayPath = (Join-Path $PSScriptRoot '..\scripts\hyperv-desktop.ps1'))
$ErrorActionPreference = 'Stop'
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($RelayPath, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }
$connect = $ast.Find({ param($node)
  $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Connect-Target'
}, $true)
$leaseState = $ast.Find({ param($node)
  $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Get-GuestLeaseState'
}, $true)
$cleanup = $ast.Find({ param($node)
  $node -is [System.Management.Automation.Language.AssignmentStatementAst] -and $node.Left.Extent.Text -eq '$guestCleanup'
}, $true)
$context = $ast.Find({ param($node)
  $node -is [System.Management.Automation.Language.AssignmentStatementAst] -and $node.Left.Extent.Text -eq '$guestContext'
}, $true)
. ([scriptblock]::Create($connect.Extent.Text))
. ([scriptblock]::Create($leaseState.Extent.Text))
. ([scriptblock]::Create($cleanup.Extent.Text))
. ([scriptblock]::Create($context.Extent.Text))

function New-PSSessionOption {
  param($OpenTimeout, $OperationTimeout)
  @{ open = $OpenTimeout; operation = $OperationTimeout }
}
function New-PSSession {
  [CmdletBinding()]
  param($ComputerName, $Port, $Credential, $Authentication, $SessionOption)
  if ($script:failure -is [hashtable] -and $script:failure.ContainsKey('writeError')) { $PSCmdlet.WriteError($script:failure.writeError); return }
  if ($script:failure -is [Management.Automation.ErrorRecord]) { $PSCmdlet.ThrowTerminatingError($script:failure) }
  if ($script:failure) { throw $script:failure }
  return @{ host = $ComputerName; port = $Port; credential = $Credential; auth = $Authentication; option = $SessionOption }
}
function Get-Service {
  [CmdletBinding()]
  param($Name)
  if ($Name -ne 'WinRM') { throw 'Unexpected service' }
  return @{ Status = $script:serviceState }
}
function Assert-ConnectError([string]$Code) {
  try {
    [void](Connect-Target $remote $credential)
    throw 'Expected Connect-Target to fail'
  } catch {
    if (-not $_.Exception.Message.StartsWith($Code + ':')) { throw }
  }
}

$remote = @{ Kind = 'WinRM'; Host = 'vm.example.test'; Port = 55985 }
$fixtureSecret = [Security.SecureString]::new()
$fixtureSecret.AppendChar('x')
$fixtureSecret.MakeReadOnly()
$credential = [pscredential]::new('FixtureUser', $fixtureSecret)
$script:failure = ''
$script:serviceState = 'Running'
$connection = Connect-Target $remote $credential
if ($connection.host -ne $remote.Host -or $connection.port -ne $remote.Port -or
    $connection.auth -ne 'Negotiate' -or $connection.credential -ne $credential -or
    $connection.option.open -ne 20000) { throw 'WinRM did not forward the selected endpoint and credential' }

$script:failure = 'The client cannot connect to the destination. Check the WinRM service on the destination.'
Assert-ConnectError WCU_REMOTE_UNREACHABLE
$script:serviceState = 'Stopped'
Assert-ConnectError WCU_REMOTE_CLIENT
$script:failure = 'The remote address must be added to TrustedHosts.'
Assert-ConnectError WCU_REMOTE_TRUST
$script:failure = 'Access is denied.'
Assert-ConnectError WCU_REMOTE_ACCESS_DENIED
$script:failure = [Management.Automation.ErrorRecord]::new(
  [UnauthorizedAccessException]::new('Simulated localized message'), 'AccessDenied,PSSessionOpenFailed', 'PermissionDenied', $remote.Host)
Assert-ConnectError WCU_REMOTE_ACCESS_DENIED
$script:failure = 'Logon failure: unknown user name or bad password.'
Assert-ConnectError WCU_REMOTE_SIGNIN_FAILED
# Wrapped ErrorCode (ActionPreferenceStopException -> ErrorRecord.Exception.ErrorCode) and localized codes (#101)
$innerTrust = [System.ComponentModel.Win32Exception]::new(-2144108316, 'Simulated localized WSMan trust failure')
$trustRecord = [Management.Automation.ErrorRecord]::new($innerTrust, 'WinRMTrust,PSSessionOpenFailed', 'InvalidOperation', $remote.Host)
$script:failure = @{ writeError = $trustRecord }
Assert-ConnectError WCU_REMOTE_TRUST
$innerBlank = [System.ComponentModel.Win32Exception]::new(1327, 'Account restrictions prevent sign-in')
$blankRecord = [Management.Automation.ErrorRecord]::new($innerBlank, 'LogonFailure,PSSessionOpenFailed', 'AuthenticationError', $remote.Host)
$script:failure = @{ writeError = $blankRecord }
Assert-ConnectError WCU_REMOTE_SIGNIN_FAILED

# Non-elevated WinRM Probe must return backend='winrm' with details and must complete promptly without touching WSMan:\
$psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$probeText = (& $psExe -NoProfile -ExecutionPolicy Bypass -File $RelayPath -Mode Probe -Backend WinRM) -join "`n"
if ($LASTEXITCODE -ne 0) { throw "WinRM Probe failed with exit code $LASTEXITCODE" }
$probeOutput = $probeText | ConvertFrom-Json
if (-not $probeOutput.ok -or $probeOutput.backend -ne 'winrm' -or $null -eq $probeOutput.details) {
  throw 'WinRM Probe did not return expected winrm details payload'
}

function Get-Credential {
  param($Message)
  return $fixtureSetup.credential
}
function Invoke-Command {
  [CmdletBinding()]
  param($Session, $ScriptBlock)
  if ($fixtureSetup.error) { throw $fixtureSetup.error }
  return @{ missing = $fixtureSetup.missing }
}
function Remove-PSSession {
  param($Session)
  $fixtureSetup.closedSessions++
}

function Start-Sleep {
  param($Milliseconds)
  if ([IO.File]::Exists((Join-Path $script:worker 'lease'))) { throw 'The worker still has a lease during cleanup' }
  [IO.File]::WriteAllText((Join-Path $script:worker 'closed'), '1')
}
function New-Object {
  param($ComObject)
  $script:taskRemovalRequested = $ComObject -eq 'Schedule.Service'
  $script:workerClosedFirst = [IO.File]::Exists((Join-Path $script:worker 'closed'))
  throw 'No real Task Scheduler in this fixture'
}

$originalLocalData = $env:LOCALAPPDATA
$originalDshHome = $env:DSH_HOME
try {
  $temp = (Get-Item -LiteralPath ([IO.Path]::GetTempPath())).FullName
  $env:LOCALAPPDATA = Join-Path $temp ('wcu-winrm-contract-' + [Guid]::NewGuid().ToString('N'))
  $env:DSH_HOME = Join-Path $env:LOCALAPPDATA '.dsh'
  $script:failure = ''
  $fixtureSetup = @{ credential = $credential; missing = 'WCU_HYPERV_NODE_REQUIRED'; error = ''; closedSessions = 0 }
  & $RelayPath -Mode Configure -Backend WinRM -Target 'vm.example.test:55985'
  if ($LASTEXITCODE -ne 0) { throw 'An expected guest setup step should allow saving the credential' }
  $credentialRoot = Join-Path $env:DSH_HOME 'dsh-computer-use-win\hyperv'
  $stored = Get-ChildItem -LiteralPath $credentialRoot -File -Filter '*.credential.xml'
  if (@($stored).Count -ne 1) { throw 'Expected one saved credential for the configured endpoint' }
  $savedBytes = [Convert]::ToBase64String([IO.File]::ReadAllBytes($stored.FullName))

  $fixtureSetup.credential = [pscredential]::new('ReplacementFixtureUser', $fixtureSecret)
  $fixtureSetup.missing = ''
  $fixtureSetup.error = 'Fixture remoting channel closed during the readiness check'
  & $RelayPath -Mode Configure -Backend WinRM -Target 'vm.example.test:55985'
  if ($LASTEXITCODE -ne 1) { throw 'A failed readiness check must fail configuration' }
  if ([Convert]::ToBase64String([IO.File]::ReadAllBytes($stored.FullName)) -ne $savedBytes) {
    throw 'A failed readiness check must preserve the previous credential'
  }
  if ($fixtureSetup.closedSessions -ne 2) { throw 'Both configuration sessions must be closed' }

  $fixtureSetup.error = ''
  & $RelayPath -Mode Configure -Backend WinRM -Target 'vm.example.test:55985'
  if ($LASTEXITCODE -ne 0 -or (Import-Clixml -LiteralPath $stored.FullName).UserName -ne $fixtureSetup.credential.UserName) {
    throw 'A successful reconfiguration must replace the credential'
  }
  if (@(Get-ChildItem -LiteralPath $credentialRoot -File).Count -ne 1) {
    throw 'A successful reconfiguration must leave only the current credential'
  }
  $probeName = 'Wincu-Guest-' + [Guid]::NewGuid().ToString('N')
  & {
    function Get-Process {
      [CmdletBinding()]
      param([string]$Name)
      [pscustomobject]@{ Id = [int]::MaxValue; SessionId = 82 }
      [pscustomobject]@{ Id = $PID; SessionId = 0 }
    }
    if ((& $guestContext).missing -ne 'WCU_HYPERV_DESKTOP_REQUIRED') { throw 'Unowned and session-zero processes must not satisfy the guest desktop check' }
  }
  & {
    function Get-Process {
      [CmdletBinding()]
      param([string]$Name)
      [pscustomobject]@{ Id = [int]::MaxValue; SessionId = 82 }
      [pscustomobject]@{ Id = $PID; SessionId = 84 }
    }
    if ((& $guestContext).missing) { throw 'The matching account and Node must pass guest readiness' }
    if (Test-Path (Join-Path $env:LOCALAPPDATA 'dsh-computer-use-win\hyperv-workers')) { throw 'Readiness created a guest worker directory' }
    $info = & $guestContext $probeName
    if ($info.sessionId -ne 84 -or $info.userSid -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) {
      throw 'Relay setup did not choose the desktop belonging to the logged-on account'
    }
  }
  $name = 'Wincu-Guest-' + [Guid]::NewGuid().ToString('N')
  $script:worker = Join-Path $env:LOCALAPPDATA "dsh-computer-use-win\hyperv-workers\$name"
  $foreign = Join-Path $env:LOCALAPPDATA 'unrelated'
  [void][IO.Directory]::CreateDirectory($script:worker)
  [void][IO.Directory]::CreateDirectory($foreign)
  [IO.File]::WriteAllText((Join-Path $foreign 'lease'), 'keep')
  & $guestCleanup $foreign $name
  if (-not [IO.File]::Exists((Join-Path $foreign 'lease'))) { throw 'Cleanup touched an unrelated directory' }
  $lease = Join-Path $script:worker 'lease'
  if ((Get-GuestLeaseState $lease) -ne 'cancelled') { throw 'An absent lease must cancel the worker' }
  foreach ($file in @('lease', 'ready')) { [IO.File]::WriteAllText((Join-Path $script:worker $file), '1') }
  if ((Get-GuestLeaseState $lease) -ne 'active') { throw 'A renewed lease must keep the worker running' }
  [IO.File]::SetLastWriteTimeUtc($lease, [DateTime]::UtcNow.AddSeconds(-60))
  if ((Get-GuestLeaseState $lease) -ne 'expired') { throw 'A disconnected worker must detect an expired lease' }
  $script:taskRemovalRequested = $false
  $script:workerClosedFirst = $false
  & $guestCleanup $script:worker $name
  if (-not $script:taskRemovalRequested -or -not $script:workerClosedFirst -or (Test-Path -LiteralPath $script:worker)) {
    throw 'Cleanup did not signal, wait for, and then remove the owned worker'
  }

  # Gap #5 regression: Relay mode forwards WCU_COMPUTER_USE_ENABLED and WCU_BROWSER_ENABLED to WinRM/Hyper-V guest
  & {
    $origCuEnv = $env:WCU_COMPUTER_USE_ENABLED
    $origBrEnv = $env:WCU_BROWSER_ENABLED
    $fixtureSetup.capturedRelayPayload = $null
    function Copy-Item {
      param($LiteralPath, $Destination, $ToSession)
      if (-not $ToSession) { Microsoft.PowerShell.Management\Copy-Item @PSBoundParameters }
    }
    function Invoke-Command {
      [CmdletBinding()]
      param($Session, $ArgumentList, $ScriptBlock)
      if ($ArgumentList -and $ArgumentList.Count -eq 1) {
        return @{ root = $script:worker; sessionId = 84; userSid = 'S-1-5-21-0-0-0-1000'; node = 'node.exe'; missing = $null }
      }
      if ($ArgumentList -and $ArgumentList.Count -eq 5) {
        $fixtureSetup.capturedRelayPayload = $ArgumentList[4] | ConvertFrom-Json
        throw 'WCU_CONTRACT_CAPTURED_PAYLOAD'
      }
      throw 'Unexpected Invoke-Command arguments in Relay contract'
    }
    try {
      $env:WCU_COMPUTER_USE_ENABLED = '0'
      $env:WCU_BROWSER_ENABLED = '1'
      try {
        & $RelayPath -Mode Relay -Backend WinRM -Target 'vm.example.test:55985' 2>$null
      } catch {}
      $captured = $fixtureSetup.capturedRelayPayload
      if (-not $captured) { throw 'WinRM Relay did not construct guest worker payload' }
      if ($captured.environment.WCU_COMPUTER_USE_ENABLED -ne '0') {
        throw "Expected WCU_COMPUTER_USE_ENABLED='0' in guest environment, got '$($captured.environment.WCU_COMPUTER_USE_ENABLED)'"
      }
      if ($captured.environment.WCU_BROWSER_ENABLED -ne '1') {
        throw "Expected WCU_BROWSER_ENABLED='1' in guest environment, got '$($captured.environment.WCU_BROWSER_ENABLED)'"
      }
    } finally {
      if ($null -eq $origCuEnv) { Remove-Item Env:WCU_COMPUTER_USE_ENABLED -ErrorAction SilentlyContinue } else { $env:WCU_COMPUTER_USE_ENABLED = $origCuEnv }
      if ($null -eq $origBrEnv) { Remove-Item Env:WCU_BROWSER_ENABLED -ErrorAction SilentlyContinue } else { $env:WCU_BROWSER_ENABLED = $origBrEnv }
    }
  }
} finally {
  $env:LOCALAPPDATA = $originalLocalData
  $env:DSH_HOME = $originalDshHome
}
Write-Output 'PASS WinRM endpoint, error routing and owned worker shutdown'
