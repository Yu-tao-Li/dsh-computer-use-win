# Drive the guest wire protocol through real Windows PowerShell pipes.
# Only the VirtualBox COM I/O surface is simulated. No VM or desktop is used.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\scripts\virtualbox-guest.ps1')

$service = [pscustomobject]@{Type=100;Status=101}
$tray = [pscustomobject]@{Type=101;Status=50}
$additions = [pscustomobject]@{AdditionsRunLevel=3;Facilities=@($tray,$service)}
if (Test-VBoxGuestService $additions) { throw 'The active tray cannot replace the stopped guest service' }
$service.Status = 50
if (-not (Test-VBoxGuestService $additions)) { throw 'Running VBoxService should be accepted' }
$folder = Join-Path ([IO.Path]::GetTempPath()) ('dsh-vbox-contract-' + [guid]::NewGuid())
[void][IO.Directory]::CreateDirectory($folder)
$api = [pscustomobject]@{ launches=0 }
$api | Add-Member ScriptMethod FileOpen {
  param($path,$access,$action,$mode)
  $file = [pscustomobject]@{ stream=[IO.File]::Open($path,'CreateNew','Write','None') }
  $file | Add-Member ScriptMethod Write {
    param($bytes,$ms)
    $n = [Math]::Min(8192,$bytes.Length)
    $this.stream.Write($bytes,0,$n)
    return $n
  }
  $file | Add-Member ScriptMethod Close { $this.stream.Dispose() }
  return $file
}
$api | Add-Member ScriptMethod FsObjRename { param($old,$new,$flags) [IO.File]::Move($old,$new) }
$api | Add-Member ScriptMethod ProcessCreate {
  param($executable,$argv,$cwd,$environment,$flags,$timeout)
  $this.launches++
  $start = [Diagnostics.ProcessStartInfo]::new($executable,($argv[1..($argv.Length-1)] -join ' '))
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  foreach ($pair in $environment) {
    $name,$value = $pair -split '=',2
    $start.EnvironmentVariables[$name] = $value
  }
  $start.RedirectStandardInput = $start.RedirectStandardOutput = $true
  $p = [Diagnostics.Process]::Start($start)
  $io = [pscustomobject]@{ process=$p; waitResult=$(if ($this.launches -eq 1) {9} else {7}) }
  $io | Add-Member ScriptMethod WaitFor { param($mask,$ms) if ($mask -eq 1) {return 1}; return $this.waitResult }

  $io | Add-Member ScriptMethod Read {
    param($handle,$size,$ms)
    $b = [byte[]]::new(4096)
    $n = $this.process.StandardOutput.BaseStream.Read($b,0,$b.Length)
    return ,([byte[]]$b[0..($n-1)])
  }
  $io | Add-Member ScriptMethod Terminate { if (-not $this.process.HasExited) { $this.process.Kill(); $this.process.WaitForExit() }; $this.process.Dispose() }
  return $io
}
$session = [pscustomobject]@{Api=$api;Worker=$null;Code=$null;Folder=$folder}
try {
  $guest = {param($root,$index,$chunk,$mirrors) @{index=$index; root=$root; body=$chunk; state=$mirrors['settings.json']}}
  $value = ('x' * 65536) + [char]0x4e2d + [char]34 + [char]10
  foreach ($i in 0,1) {
    $result = Invoke-VBoxGuest $session $guest @('C:\profile path',$i,$value,@{'settings.json'='enabled'})
    if ($result.body -cne $value -or $result.state -ne 'enabled' -or $result.index -ne $i) { throw 'Frame round-trip failed' }
  }
  if ($api.launches -ne 1) { throw 'Frame loop must reuse its guest process' }
  $probe = Invoke-VBoxGuest $session { @{missing=$null} } @()
  if ($null -eq $probe -or $probe.missing) { throw 'Empty-argument readiness probe failed' }
  try { Invoke-VBoxGuest $session {throw 'expected guest error'} @(); throw 'Lost guest error' }
  catch { if ($_.Exception.Message -ne 'expected guest error') { throw } }
} finally {
  if ($session.Worker) { $session.Worker.Terminate() }
  foreach ($leaf in 'request.xml','request.tmp') {
    $path = Join-Path $folder $leaf
    if ([IO.File]::Exists($path)) { [IO.File]::Delete($path) }
  }
  [IO.Directory]::Delete($folder)
}
'PASS VirtualBox guest wire protocol, chunked Unicode I/O, process reuse and errors'
