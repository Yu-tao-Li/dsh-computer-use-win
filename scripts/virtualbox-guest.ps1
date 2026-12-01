# VirtualBox 7.2 Main API, using Guest Additions over the local hypervisor.
# No host folders, network listeners, or guest passwords on command lines.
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

function Get-VBoxMachines($Manager) {
  foreach ($machine in $Manager.Machines) {
    if ($machine.Accessible) {
      [pscustomobject]@{ id=([guid]$machine.Id).ToString('D'); name=[string]$machine.Name; running=($machine.State -eq 6) }
    }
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
  foreach ($facility in $GuestApi.Facilities) {
    if ($facility.Type -eq 100) { return $facility.Status -eq 50 } # VBoxService, Active
  }
  return $false
}

function Open-VBoxGuest($Guest, [pscredential]$Credential) {
  $type = Get-VBoxComType 'VirtualBox.Session' 'InprocServer32' 'VBoxC.dll' '3C02F46D-C9D2-4F11-A384-53F0CF917214'
  if (-not $type) { throw 'WCU_VBOX_UNAVAILABLE: repair the VirtualBox installation.' }
  $lock = [Activator]::CreateInstance($type)
  $Guest.Vm.LockMachine($lock,1) # LockType_Shared
  $guestSession = $null
  try {
    $api = $lock.Console.Guest
    if (-not (Test-VBoxGuestService $api)) { throw 'WCU_VBOX_ADDITIONS: install Guest Additions and restart Windows, or start VBoxService in the guest.' }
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
    return [pscustomobject]@{ Lock=$lock; Api=$guestSession; Worker=$null; Code=$null; Folder=$folder }
  } catch {
    try { if ($guestSession) { $guestSession.Close() } } finally { $lock.UnlockMachine() }
    throw
  }
}

function Close-VBoxGuest($Session) {
  try {
    if ($Session.Worker) { try { $Session.Worker.Terminate() } catch {} }
    foreach ($leaf in 'request.tmp','request.xml') {
      $file = [IO.Path]::Combine($Session.Folder,$leaf)
      if ($Session.Api.FileExists($file,$false)) { $Session.Api.FsObjRemove($file) }
    }
    $Session.Api.DirectoryRemove($Session.Folder)
  } finally {
    try { $Session.Api.Close() } finally { $Session.Lock.UnlockMachine() }
  }
}

function Copy-VBoxPackage($Session,[string]$Source,[string]$Destination) {
  $copy = $Session.Api.FileCopyToGuest($Source,$Destination,[int[]]@())
  $copy.WaitForCompletion(60000)
  if (-not $copy.Completed -or $copy.ResultCode -ne 0) {
    if (-not $copy.Completed -and $copy.Cancelable) { $copy.Cancel() }
    throw 'WCU_VBOX_COPY: could not copy the worker package into the selected guest.'
  }
}

function Read-VBoxReply($Worker,[datetime]$Deadline) {
  $output = [IO.MemoryStream]::new()
  try {
    while ([DateTime]::UtcNow -lt $Deadline) {
      $event = $Worker.WaitFor(10,1000) # termination or stdout
      if ($event -eq 5) { continue }
      # Windows Guest Additions can report WaitFlagNotSupported for stdout.
      # The stream itself is readable through IProcess.Read in that case.
      if ($event -notin 7,9) { throw "WCU_VBOX_WORKER: guest PowerShell wait result $event (process status $($Worker.Status))." }
      $bytes = $Worker.Read(1,65536,5000)
      if (-not $bytes.Length) {
        if ($Worker.Status -ge 500) { throw 'WCU_VBOX_WORKER: guest PowerShell exited before sending a reply.' }
        Start-Sleep -Milliseconds 25
        continue
      }
      $output.Write($bytes,0,$bytes.Length)
      if ($output.Length -gt 8388608) { throw 'WCU_VBOX_WORKER: invalid guest response size.' }
      if ($bytes[-1] -ne 10) { continue }
      return ([Text.Encoding]::UTF8.GetString($output.ToArray()) | ConvertFrom-Json)
    }
    throw 'WCU_VBOX_WORKER: guest response timed out.'
  } finally { $output.Dispose() }
}

# Only checked-in script blocks enter the program. Variable arguments and
# approval metadata travel separately through the authenticated guest session.
function Invoke-VBoxGuest($Session,[scriptblock]$ScriptBlock,[object[]]$ArgumentList) {
  $code = $ScriptBlock.ToString()
  if ($Session.Code -cne $code) {
    if ($Session.Worker) { $Session.Worker.Terminate(); $Session.Worker = $null }
    $wrapper = @'
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$operation = {
'@ + [Environment]::NewLine + $code + [Environment]::NewLine + @'
}
$request = [IO.Path]::Combine($env:WCU_VBOX_REQUEST_DIR,'request.xml')
[Console]::WriteLine('{"ready":true}')
while ($true) {
  if (-not [IO.File]::Exists($request)) { Start-Sleep -Milliseconds 30; continue }
  try {
    $xml = [IO.File]::ReadAllText($request,[Text.Encoding]::UTF8)
    [IO.File]::Delete($request)
    $values = [Management.Automation.PSSerializer]::Deserialize($xml)
    $result = & $operation @values
    $reply = @{ok=$true; result=$result}
  } catch { $reply = @{ok=$false; error=$_.Exception.Message} }
  [Console]::WriteLine(($reply | ConvertTo-Json -Depth 12 -Compress))
}
'@
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($wrapper))
    $exe = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
    $arguments = [string[]]@($exe,'-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',$encoded)
    $environment = [string[]]@('WCU_VBOX_REQUEST_DIR=' + $Session.Folder)
    $Session.Worker = $Session.Api.ProcessCreate($exe,$arguments,'',$environment,[int[]]@(4,16),0)
    if ($Session.Worker.WaitFor(1,15000) -ne 1) { throw 'WCU_VBOX_WORKER: guest PowerShell did not start.' }
    $greeting = Read-VBoxReply $Session.Worker ([DateTime]::UtcNow.AddSeconds(30))
    if ($greeting.ready -ne $true) { throw 'WCU_VBOX_WORKER: guest protocol did not become ready.' }
    $Session.Code = $code
  }
  if ($null -eq $ArgumentList) { $ArgumentList = [object[]]@() }
  $xml = [Management.Automation.PSSerializer]::Serialize($ArgumentList,12)
  # Guest Control on Windows may buffer process stdin until EOF. Publish each
  # complete request in the authenticated user's private temporary directory.
  $data = [Text.Encoding]::UTF8.GetBytes($xml)
  $temp = [IO.Path]::Combine($Session.Folder,'request.tmp')
  $dest = [IO.Path]::Combine($Session.Folder,'request.xml')
  $end = [DateTime]::UtcNow.AddSeconds(60)
  $file = $Session.Api.FileOpen($temp,2,3,384) # WriteOnly, CreateNew, 0600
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
  } finally { $file.Close() }
  $Session.Api.FsObjRename($temp,$dest,[int[]]@())
  $reply = Read-VBoxReply $Session.Worker $end
  if (-not $reply.ok) { throw ([string]$reply.error) }
  return $reply.result
}
