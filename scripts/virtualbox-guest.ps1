# VirtualBox 7.2 Main API, using Guest Additions over the local hypervisor.
# No host folders, network listeners, or guest passwords on command lines.
function Release-VBoxComObject($Obj) {
  if ($null -ne $Obj -and [Runtime.InteropServices.Marshal]::IsComObject($Obj)) {
    try { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($Obj) } catch {}
  }
}

function Get-VBoxComType([string]$Name,[string]$ServerKey,[string]$FileName,[guid]$Oracle72Id) {
  # MuMu registers the same friendly COM names. Prefer the active registration
  # when it belongs to Oracle, then try the Oracle 7.2 class in a side-by-side install.
  $install = (Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Oracle\VirtualBox' -ErrorAction SilentlyContinue).InstallDir
  if (-not $install) { return }
  $expected = Join-Path $install $FileName
  if (-not [IO.File]::Exists($expected)) { return }
  $alias = Get-Item -LiteralPath ("Registry::HKEY_CLASSES_ROOT\$Name\CLSID") -ErrorAction SilentlyContinue
  $ids = @(if ($alias) { $alias.GetValue('') }; $Oracle72Id.ToString('B'))
  foreach ($id in $ids) {
    $server = Get-Item -LiteralPath ("Registry::HKEY_CLASSES_ROOT\CLSID\$id\$ServerKey") -ErrorAction SilentlyContinue
    if ($server -and $server.GetValue('').Trim('"') -ieq $expected) { return [type]::GetTypeFromCLSID([guid]$id) }
  }
}

function Get-VBoxManager {
  $type = Get-VBoxComType 'VirtualBox.VirtualBox' 'LocalServer32' 'VBoxSVC.exe' 'B1A7A4F2-47B9-4A1E-82B2-07CCD5323C3F'
  if (-not $type) { return }
  try { $manager = [Activator]::CreateInstance($type) }
  catch {
    if ($_.Exception.ToString() -match '80040154|REGDB_E_CLASSNOTREG') { return }
    throw
  }
  if ($manager.Version -notmatch '^(\d+)\.(\d+)' -or [version]("$($Matches[1]).$($Matches[2])") -lt [version]'7.2') {
    throw 'WCU_VBOX_VERSION: install VirtualBox 7.2 or newer.'
  }
  return $manager
}

function Get-VBoxMachineGuestAdditions($Machine, $SessionType = $null) {
  $running = [bool]($Machine -and $Machine.State -eq 6)
  if (-not $running) {
    return [ordered]@{
      status = 'vm-not-running'
      ready = $false
      serviceRunning = $false
      runLevel = 0
      version = $null
      revision = $null
      noLoggedInUsers = $null
    }
  }
  $version = $null
  $revision = $null
  $noLoggedInUsers = $null
  try {
    $v = [string]$Machine.GetGuestPropertyValue('/VirtualBox/GuestAdd/Version')
    if (-not [string]::IsNullOrWhiteSpace($v)) { $version = $v.Trim() }
  } catch {}
  try {
    $r = [string]$Machine.GetGuestPropertyValue('/VirtualBox/GuestAdd/Revision')
    if (-not [string]::IsNullOrWhiteSpace($r)) { $revision = $r.Trim() }
  } catch {}
  try {
    $signedOut = [string]$Machine.GetGuestPropertyValue('/VirtualBox/GuestInfo/OS/NoLoggedInUsers')
    if ($signedOut -ieq 'true') { $noLoggedInUsers = $true }
    elseif ($signedOut -ieq 'false') { $noLoggedInUsers = $false }
  } catch {}

  $serviceRunning = $null
  $runLevel = $null
  $inspectedViaApi = $false
  $lockFailed = $false
  $lockError = $null
  if ($SessionType) {
    $lock = $null
    $console = $null
    $api = $null
    $locked = $false
    try {
      $lock = [Activator]::CreateInstance($SessionType)
      $Machine.LockMachine($lock, 1) # LockType_Shared
      $locked = $true
      $console = $lock.Console
      $api = if ($console) { $console.Guest } else { $null }
      if ($api) {
        $runLevel = [int]$api.AdditionsRunLevel
        $serviceRunning = [bool](Test-VBoxGuestService $api)
        $inspectedViaApi = $true
      }
    } catch {
      $lockFailed = $true
      $lockError = [string]$_.Exception.Message
    } finally {
      Release-VBoxComObject $api
      Release-VBoxComObject $console
      if ($locked -and $lock) {
        try { $lock.UnlockMachine() } catch {}
      }
      Release-VBoxComObject $lock
    }
  }

  $status = 'unknown'
  $ready = $false
  if ($inspectedViaApi) {
    $ready = [bool]$serviceRunning
    $status = if ($serviceRunning) { 'ready' } elseif ($runLevel -ge 1) { 'service-stopped' } else { 'missing' }
  } elseif ($lockFailed) {
    # Never downgrade a failed LockMachine into ready=true from stale guest properties.
    $status = 'lock-busy'
    $ready = $false
    $serviceRunning = $false
  } elseif ($version) {
    $status = 'detected-property'
    $ready = $true
  } else {
    $status = 'missing'
    $ready = $false
    $serviceRunning = $false
    $runLevel = 0
  }

  return [ordered]@{
    status = $status
    ready = $ready
    serviceRunning = $serviceRunning
    runLevel = $runLevel
    version = $version
    revision = $revision
    noLoggedInUsers = $noLoggedInUsers
    lockError = $lockError
  }
}

function Get-VBoxMachines($Manager) {
  $sessionType = $null
  try { $sessionType = Get-VBoxComType 'VirtualBox.Session' 'InprocServer32' 'VBoxC.dll' '3C02F46D-C9D2-4F11-A384-53F0CF917214' } catch {}
  foreach ($machine in $Manager.Machines) {
    try {
      if ($machine.Accessible) {
        $additions = Get-VBoxMachineGuestAdditions $machine $sessionType
        [pscustomobject]@{
          id = ([guid]$machine.Id).ToString('D')
          name = [string]$machine.Name
          running = ($machine.State -eq 6)
          state = [int]$machine.State
          guestAdditions = $additions
          noLoggedInUsers = $additions.noLoggedInUsers
        }
      }
    } finally {
      Release-VBoxComObject $machine
    }
  }
}

function Get-VBoxGuestAdditionsSummary($Machines, [string]$TargetId = '') {
  $list = @($Machines)
  if (-not [string]::IsNullOrWhiteSpace($TargetId)) {
    $wanted = $TargetId.Trim()
    $match = $list | Where-Object { $_.id -ieq $wanted } | Select-Object -First 1
    if (-not $match) {
      return [ordered]@{
        status = 'target-not-found'
        ready = $false
        serviceRunning = $false
        runLevel = 0
        version = $null
        targetFound = $false
        targetId = $wanted
        targetRunning = $false
      }
    }
    $ga = $match.guestAdditions
    return [ordered]@{
      status = if ($ga) { $ga.status } else { 'unknown' }
      ready = if ($ga) { [bool]$ga.ready } else { $false }
      serviceRunning = if ($ga) { $ga.serviceRunning } else { $false }
      runLevel = if ($ga) { $ga.runLevel } else { 0 }
      version = if ($ga) { $ga.version } else { $null }
      noLoggedInUsers = if ($ga) { $ga.noLoggedInUsers } else { $null }
      targetFound = $true
      targetId = $match.id
      targetName = $match.name
      targetRunning = [bool]$match.running
    }
  }
  $runningList = @($list | Where-Object { $_.running })
  $readyList = @($runningList | Where-Object { $_.guestAdditions -and $_.guestAdditions.ready })
  $firstVersion = $null
  foreach ($m in $readyList) {
    if ($m.guestAdditions -and $m.guestAdditions.version) { $firstVersion = $m.guestAdditions.version; break }
  }
  $status = if ($list.Count -eq 0) {
    'no-machines'
  } elseif ($runningList.Count -eq 0) {
    'vm-not-running'
  } elseif ($readyList.Count -gt 0) {
    'ready'
  } else {
    'missing'
  }
  return [ordered]@{
    status = $status
    ready = ($readyList.Count -gt 0)
    serviceRunning = ($readyList.Count -gt 0)
    version = $firstVersion
    totalMachines = $list.Count
    runningMachines = $runningList.Count
    readyMachines = $readyList.Count
  }
}

function Resolve-VBoxGuest([string]$Id) {
  if ($Id -notmatch '^[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$') {
    throw 'WCU_VBOX_VM_REQUIRED: select a registered VirtualBox VM.'
  }
  $manager = Get-VBoxManager
  if (-not $manager) { throw 'WCU_VBOX_UNAVAILABLE: install Oracle VirtualBox 7.2 or newer.' }
  try { $machine = $manager.FindMachine($Id) }
  catch {
    if ($_.Exception.GetBaseException().HResult -ne -2135228415) { throw } # VBOX_E_OBJECT_NOT_FOUND
    throw 'WCU_VBOX_VM_REQUIRED: refresh the list and select a registered VirtualBox VM.'
  }
  if (-not $machine.Accessible -or $machine.State -ne 6) { throw 'WCU_VBOX_NOT_RUNNING: start the selected VM and sign in to its Windows desktop.' }
  [pscustomobject]@{ Kind='VirtualBox'; Key=('vbox-' + ([guid]$Id).ToString('D')); Name=$machine.Name; Vm=$machine; Manager=$manager }
}

function Test-VBoxGuestService($GuestApi) {
  # The tray can keep the reported run level at Desktop after VBoxService stops.
  if ($GuestApi.AdditionsRunLevel -lt 2) { return $false }
  $active = $false
  foreach ($facility in @($GuestApi.Facilities)) {
    try {
      if (-not $active -and $facility.Type -eq 100) { $active = ($facility.Status -eq 50) } # VBoxService, Active
    } finally {
      Release-VBoxComObject $facility
    }
  }
  return $active
}

function Open-VBoxGuest($Guest, [pscredential]$Credential) {
  $type = Get-VBoxComType 'VirtualBox.Session' 'InprocServer32' 'VBoxC.dll' '3C02F46D-C9D2-4F11-A384-53F0CF917214'
  if (-not $type) { throw 'WCU_VBOX_UNAVAILABLE: repair the VirtualBox installation.' }
  $lock = [Activator]::CreateInstance($type)
  $Guest.Vm.LockMachine($lock,1) # LockType_Shared
  $guestSession = $null
  $console = $null
  $api = $null
  try {
    $console = $lock.Console
    $api = if ($console) { $console.Guest } else { $null }
    if (-not $api -or -not (Test-VBoxGuestService $api)) { throw 'WCU_VBOX_ADDITIONS: install Guest Additions and restart Windows, or start VBoxService in the guest.' }
    # Guest Additions publishes this optional hint before the interactive worker
    # can start. Avoid opening a guest logon while Windows is signing out.
    $signedOut = $null
    try { $signedOut = $Guest.Vm.GetGuestPropertyValue('/VirtualBox/GuestInfo/OS/NoLoggedInUsers') } catch {}
    if ($signedOut -eq 'true') { throw 'WCU_HYPERV_DESKTOP_REQUIRED: sign in to the selected Windows guest desktop.' }
    $account = $Credential.GetNetworkCredential()
    try {
      $guestSession = $api.CreateSession($account.UserName,$account.Password,$account.Domain,'DSH computer use')
      $started = $guestSession.WaitFor(1,15000)
      if ($started -ne 1) { throw 'Check the guest account and password.' }
    } catch {
      $detail = $_.Exception.Message
      if ($detail -match 'VERR_DUPLICATE') { throw 'WCU_VBOX_SERVICE_BUSY: restart VBoxService in the guest, then configure the connection again.' }
      throw ('WCU_VBOX_SIGNIN: could not open the guest session. ' + $detail)
    }
    $homePath = $guestSession.UserHome
    if (-not $homePath -or -not [IO.Path]::IsPathRooted($homePath)) { throw 'WCU_VBOX_WORKER: the guest account has no Windows profile.' }
    $folder = $guestSession.DirectoryCreateTemp('dsh-wcu-XXXXXXXXXXXX',448,$homePath,$false)
    Release-VBoxComObject $api
    Release-VBoxComObject $console
    return [pscustomobject]@{
      Lock = $lock
      Api = $guestSession
      Worker = $null
      Code = $null
      Folder = $folder
      ReadBuffer = @{ bytes = [Collections.Generic.List[byte]]::new() }
    }
  } catch {
    Release-VBoxComObject $api
    Release-VBoxComObject $console
    try { if ($guestSession) { $guestSession.Close() } } catch {}
    finally {
      try { $lock.UnlockMachine() } catch {}
      Release-VBoxComObject $guestSession
      Release-VBoxComObject $lock
    }
    throw
  }
}

$script:WcuVBoxFramePrefix = '__WCU_VBOX_JSON__:'
$script:WcuVBoxMaxFrameBytes = 8388608

function Remove-VBoxRequestFiles($Session) {
  if ($null -eq $Session -or -not $Session.PSObject.Properties['Api'] -or $null -eq $Session.Api -or
      -not $Session.PSObject.Properties['Folder'] -or [string]::IsNullOrWhiteSpace([string]$Session.Folder)) { return }
  foreach ($leaf in 'request.tmp','request.xml','request.processing') {
    $file = [IO.Path]::Combine([string]$Session.Folder, $leaf)
    try {
      if ($Session.Api.FileExists($file, $false)) { $Session.Api.FsObjRemove($file) }
    } catch {
      try { $Session.Api.FsObjRemove($file) } catch {}
    }
  }
}

function Reset-VBoxWorker($Session) {
  if ($null -eq $Session) { return }
  if ($Session.PSObject.Properties['Worker'] -and $Session.Worker) {
    $oldWorker = $Session.Worker
    $Session.Worker = $null
    try { $oldWorker.Terminate() } catch {}
    Release-VBoxComObject $oldWorker
  }
  if ($Session.PSObject.Properties['Code']) {
    $Session.Code = $null
  }
  if ($Session.PSObject.Properties['ReadBuffer'] -and $Session.ReadBuffer -and $Session.ReadBuffer.bytes) {
    try { $Session.ReadBuffer.bytes.Clear() } catch {}
  }
  Remove-VBoxRequestFiles $Session
}

function Close-VBoxGuest($Session) {
  if ($null -eq $Session) { return }
  try {
    Reset-VBoxWorker $Session
    if ($Session.Api -and $Session.Folder) {
      Remove-VBoxRequestFiles $Session
      try { $Session.Api.DirectoryRemove($Session.Folder) } catch {}
    }
  } finally {
    try {
      if ($Session.Api) { $Session.Api.Close() }
    } catch {} finally {
      try {
        if ($Session.Lock) { $Session.Lock.UnlockMachine() }
      } catch {}
      Release-VBoxComObject $Session.Api
      Release-VBoxComObject $Session.Lock
    }
  }
}

function Copy-VBoxPackage($Session,[string]$Source,[string]$Destination) {
  $copy = $Session.Api.FileCopyToGuest($Source,$Destination,[int[]]@())
  try {
    $copy.WaitForCompletion(60000)
    if (-not $copy.Completed -or $copy.ResultCode -ne 0) {
      if (-not $copy.Completed -and $copy.Cancelable) { $copy.Cancel() }
      throw 'WCU_VBOX_COPY: could not copy the worker package into the selected guest.'
    }
  } finally {
    Release-VBoxComObject $copy
  }
}

function Read-VBoxReply($Worker,[datetime]$Deadline,$BufferState = $null,[string]$ExpectedReqId = $null) {
  if ($null -eq $BufferState -or -not ($BufferState -is [hashtable]) -or -not $BufferState.ContainsKey('bytes') -or $null -eq $BufferState.bytes) {
    $BufferState = @{ bytes = [Collections.Generic.List[byte]]::new() }
  }
  $buf = $BufferState.bytes
  $prefix = $script:WcuVBoxFramePrefix
  $maxBytes = $script:WcuVBoxMaxFrameBytes
  while ($true) {
    # Drain any complete newline-delimited frames already buffered (handles coalesced / sticky packets).
    while ($true) {
      $nlIdx = $buf.IndexOf([byte]10)
      if ($nlIdx -lt 0) { break }
      $lineLen = $nlIdx
      if ($lineLen -gt 0 -and $buf[$lineLen - 1] -eq 13) { $lineLen-- }
      $lineBytes = if ($lineLen -gt 0) { $buf.GetRange(0, $lineLen).ToArray() } else { [byte[]]@() }
      $buf.RemoveRange(0, $nlIdx + 1)
      if ($lineBytes.Length -eq 0) { continue }
      $line = [Text.Encoding]::UTF8.GetString($lineBytes)
      $jsonText = $null
      $prefixed = $false
      if ($line.StartsWith($prefix, [StringComparison]::Ordinal)) {
        $jsonText = $line.Substring($prefix.Length)
        $prefixed = $true
      } elseif ($line.TrimStart().StartsWith('{')) {
        $jsonText = $line.Trim()
      } else {
        # Ignore stray non-protocol stdout noise lines from guest modules.
        continue
      }
      $parsed = $null
      try {
        $parsed = $jsonText | ConvertFrom-Json
      } catch {
        if ($prefixed) { throw 'WCU_VBOX_WORKER: malformed guest JSON frame.' }
        continue
      }
      if ($null -eq $parsed) { continue }
      if (-not $prefixed -and -not ($parsed.PSObject.Properties['ready'] -or $parsed.PSObject.Properties['ok'])) {
        continue
      }
      if (-not [string]::IsNullOrEmpty($ExpectedReqId)) {
        if ($parsed.PSObject.Properties['reqId'] -and [string]$parsed.reqId -ne $ExpectedReqId) {
          # Discard stale frame belonging to a previous timed-out request.
          continue
        }
      }
      return $parsed
    }

    if ($buf.Count -gt $maxBytes) { throw 'WCU_VBOX_WORKER: invalid guest response size.' }
    $remainingMs = ($Deadline - [DateTime]::UtcNow).TotalMilliseconds
    if ($remainingMs -le 0) { throw 'WCU_VBOX_WORKER: guest response timed out.' }

    $waitSlice = [int][Math]::Max(1, [Math]::Min(1000, [Math]::Ceiling($remainingMs)))
    $event = $Worker.WaitFor(10, $waitSlice) # termination or stdout
    if ($event -eq 5) { continue }
    # Windows Guest Additions can report WaitFlagNotSupported for stdout.
    # The stream itself is readable through IProcess.Read in that case.
    if ($event -notin 7,9) { throw "WCU_VBOX_WORKER: guest PowerShell wait result $event (process status $($Worker.Status))." }
    $readSlice = [int][Math]::Max(1, [Math]::Min(5000, [Math]::Ceiling(($Deadline - [DateTime]::UtcNow).TotalMilliseconds)))
    if ($readSlice -le 0) { throw 'WCU_VBOX_WORKER: guest response timed out.' }
    $bytes = $Worker.Read(1,65536,$readSlice)
    $chunkLen = 0
    if ($null -ne $bytes) {
      if ($bytes -is [byte[]]) {
        $chunkLen = $bytes.Length
        if ($chunkLen -gt 0) { $buf.AddRange($bytes) }
      } else {
        [byte[]]$coerced = @($bytes)
        $chunkLen = $coerced.Length
        if ($chunkLen -gt 0) { $buf.AddRange($coerced) }
      }
    }
    if ($chunkLen -eq 0) {
      if ($Worker.Status -ge 500) { throw 'WCU_VBOX_WORKER: guest PowerShell exited before sending a reply.' }
      Start-Sleep -Milliseconds 25
      continue
    }
    if ($buf.Count -gt $maxBytes) { throw 'WCU_VBOX_WORKER: invalid guest response size.' }
  }
}

# Only checked-in script blocks enter the program. Variable arguments and
# approval metadata travel separately through the authenticated guest session.
function Invoke-VBoxGuest($Session,[scriptblock]$ScriptBlock,[object[]]$ArgumentList) {
  if (-not $Session.PSObject.Properties['ReadBuffer'] -or -not ($Session.ReadBuffer -is [hashtable]) -or -not $Session.ReadBuffer.ContainsKey('bytes')) {
    $Session | Add-Member -NotePropertyName ReadBuffer -NotePropertyValue @{ bytes = [Collections.Generic.List[byte]]::new() } -Force
  }
  $code = $ScriptBlock.ToString()
  if ($Session.Code -cne $code -or -not $Session.Worker) {
    Reset-VBoxWorker $Session
    $wrapper = @'
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$operation = {
'@ + [Environment]::NewLine + $code + [Environment]::NewLine + @'
}
$request = [IO.Path]::Combine($env:WCU_VBOX_REQUEST_DIR,'request.xml')
$processing = [IO.Path]::Combine($env:WCU_VBOX_REQUEST_DIR,'request.processing')
$seenReqIds = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
$seenOrder = [Collections.Generic.Queue[string]]::new()
function Remove-FileRetry([string]$p) {
  for ($attempt = 0; $attempt -lt 6; $attempt++) {
    if (-not [IO.File]::Exists($p)) { return $true }
    try { [IO.File]::Delete($p); return $true }
    catch { Start-Sleep -Milliseconds 20 }
  }
  return (-not [IO.File]::Exists($p))
}
[Console]::WriteLine('__WCU_VBOX_JSON__:{"ready":true}')
while ($true) {
  if (-not [IO.File]::Exists($request)) { Start-Sleep -Milliseconds 30; continue }
  $reqId = $null
  $claimed = $false
  $shouldExit = $false
  try {
    [void](Remove-FileRetry $processing)
    for ($moveTry = 0; $moveTry -lt 6; $moveTry++) {
      if (-not [IO.File]::Exists($request)) { break }
      try { [IO.File]::Move($request, $processing); $claimed = $true; break }
      catch { Start-Sleep -Milliseconds 20 }
    }
    $sourcePath = if ($claimed) { $processing } else { $request }
    if (-not [IO.File]::Exists($sourcePath)) { continue }
    $xml = [IO.File]::ReadAllText($sourcePath,[Text.Encoding]::UTF8)
    $removed = Remove-FileRetry $sourcePath
    if (-not $removed -and -not $claimed) { $shouldExit = $true }
    $payload = [Management.Automation.PSSerializer]::Deserialize($xml)
    if ($payload -is [Collections.IDictionary] -and $payload['__wcuVBoxEnvelope'] -eq $true) {
      $reqId = [string]$payload['reqId']
      $values = @($payload['args'])
    } else {
      $values = @($payload)
    }
    if (-not [string]::IsNullOrEmpty($reqId)) {
      if ($seenReqIds.Contains($reqId)) {
        if ($shouldExit) { break }
        continue
      }
      [void]$seenReqIds.Add($reqId)
      $seenOrder.Enqueue($reqId)
      while ($seenOrder.Count -gt 64) {
        [void]$seenReqIds.Remove($seenOrder.Dequeue())
      }
    }
    $result = & $operation @values
    $reply = @{ok=$true; reqId=$reqId; result=$result}
  } catch {
    $reply = @{ok=$false; reqId=$reqId; error=$_.Exception.Message}
    if (-not (Remove-FileRetry $request) -and [IO.File]::Exists($request)) { $shouldExit = $true }
  } finally {
    [void](Remove-FileRetry $processing)
  }
  [Console]::WriteLine('__WCU_VBOX_JSON__:' + ($reply | ConvertTo-Json -Depth 12 -Compress))
  if ($shouldExit) { break }
}
'@
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($wrapper))
    $guestSysRoot = 'C:\Windows'
    try {
      $envRoot = [string]$Session.Api.EnvironmentGetVariable('SystemRoot')
      if (-not [string]::IsNullOrWhiteSpace($envRoot) -and [IO.Path]::IsPathRooted($envRoot)) { $guestSysRoot = $envRoot.Trim() }
    } catch {}
    $exe = [IO.Path]::Combine($guestSysRoot, 'System32\WindowsPowerShell\v1.0\powershell.exe')
    $arguments = [string[]]@($exe,'-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand',$encoded)
    $environment = [string[]]@('WCU_VBOX_REQUEST_DIR=' + $Session.Folder)
    try {
      $Session.Worker = $Session.Api.ProcessCreate($exe,$arguments,'',$environment,[int[]]@(4,16),0)
      if ($Session.Worker.WaitFor(1,15000) -ne 1) { throw 'WCU_VBOX_WORKER: guest PowerShell did not start.' }
      $greeting = Read-VBoxReply $Session.Worker ([DateTime]::UtcNow.AddSeconds(30)) $Session.ReadBuffer
      if ($greeting.ready -ne $true) { throw 'WCU_VBOX_WORKER: guest protocol did not become ready.' }
      $Session.Code = $code
    } catch {
      Reset-VBoxWorker $Session
      throw
    }
  }
  if ($null -eq $ArgumentList) { $ArgumentList = [object[]]@() }
  $reqId = [Guid]::NewGuid().ToString('N')
  $envelope = @{
    __wcuVBoxEnvelope = $true
    reqId = $reqId
    args = $ArgumentList
  }
  $xml = [Management.Automation.PSSerializer]::Serialize($envelope,12)
  # Guest Control on Windows may buffer process stdin until EOF. Publish each
  # complete request in the authenticated user's private temporary directory.
  $data = [Text.Encoding]::UTF8.GetBytes($xml)
  $temp = [IO.Path]::Combine($Session.Folder,'request.tmp')
  $dest = [IO.Path]::Combine($Session.Folder,'request.xml')
  $timeoutMs = 60000
  if ($env:WCU_VBOX_REPLY_TIMEOUT_MS -match '^\d+$') {
    $parsedMs = 0
    if ([int]::TryParse($env:WCU_VBOX_REPLY_TIMEOUT_MS, [ref]$parsedMs) -and $parsedMs -ge 50) {
      $timeoutMs = [Math]::Min($parsedMs, 300000)
    }
  }
  $end = [DateTime]::UtcNow.AddMilliseconds($timeoutMs)
  $reply = $null
  try {
    Remove-VBoxRequestFiles $Session
    $file = $Session.Api.FileOpen($temp,2,4,384) # WriteOnly, CreateOrReplace, 0600
    try {
      $offset = 0
      while ($offset -lt $data.Length) {
        $count = [Math]::Min(32768,$data.Length-$offset)
        $part = [byte[]]::new($count)
        [Array]::Copy($data,$offset,$part,0,$count)
        $written = $file.Write($part,5000)
        if ($written -le 0 -or [DateTime]::UtcNow -gt $end) { throw 'WCU_VBOX_WORKER: guest input timed out.' }
        $offset += $written
      }
    } finally {
      try { $file.Close() } catch {}
      Release-VBoxComObject $file
    }
    $Session.Api.FsObjRename($temp,$dest,[int[]]@())
    $reply = Read-VBoxReply $Session.Worker $end $Session.ReadBuffer $reqId
  } catch {
    # Terminate and clear the worker on any transport/timeout error so the next
    # request cannot read a delayed reply from this call (cross-talk prevention).
    Reset-VBoxWorker $Session
    throw
  }
  if (-not $reply.ok) { throw ([string]$reply.error) }
  return $reply.result
}
