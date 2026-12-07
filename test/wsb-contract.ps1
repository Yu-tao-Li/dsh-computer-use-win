# Contract and round-trip verification for Windows Sandbox (WSB) backend (#105).
param([string]$WsbScriptPath = (Join-Path $PSScriptRoot '..\scripts\wsb-desktop.ps1'))
$ErrorActionPreference = 'Stop'

# 1. AST parse check
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($WsbScriptPath, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }

foreach ($fnName in @('New-WsbConfigXml', 'Get-WsbLegacyProcesses', 'Get-WsbProbeState', 'Get-GuestLeaseState', 'Get-WsbHandoffCli', 'Find-StaleWsbProcess')) {
  $fnAst = $ast.Find({ param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $fnName
  }, $true)
  if (-not $fnAst) { throw "Missing function $fnName in $WsbScriptPath" }
  . ([scriptblock]::Create($fnAst.Extent.Text))
}

# 2. XML escaping safety with special chars, spaces, and CJK
$xmlText = New-WsbConfigXml 'C:\tmp\a & b <c> "d"\worker' "C:\Program Files\Node's & Co" 'C:\tmp\中文 relay & dir'
$xmlDoc = [xml]$xmlText
$folders = @($xmlDoc.Configuration.MappedFolders.MappedFolder)
if ($folders.Count -ne 3) { throw "Expected 3 MappedFolder elements, got $($folders.Count)" }
if ($folders[0].HostFolder -ne 'C:\tmp\a & b <c> "d"\worker' -or $folders[0].SandboxFolder -ne 'C:\WincuWorker' -or $folders[0].ReadOnly -ne 'true') {
  throw 'Worker MappedFolder mismatch'
}
if ($folders[1].HostFolder -ne "C:\Program Files\Node's & Co" -or $folders[1].SandboxFolder -ne 'C:\WincuNode' -or $folders[1].ReadOnly -ne 'true') {
  throw 'Node MappedFolder mismatch'
}
if ($folders[2].HostFolder -ne 'C:\tmp\中文 relay & dir' -or $folders[2].SandboxFolder -ne 'C:\WincuRelay' -or $folders[2].ReadOnly -ne 'false') {
  throw 'Relay MappedFolder mismatch'
}
$cmdText = [string]$xmlDoc.Configuration.LogonCommand.Command
if ($cmdText -notlike '*C:\WincuWorker\scripts\wsb-desktop.ps1*-Mode Guest*-GuestRoot "C:\WincuRelay"*') {
  throw "Unexpected LogonCommand: $cmdText"
}

# 3. Probe state matrix across all prerequisites
& {
  function Get-WsbCli { return $script:mockCli }
  function Get-WsbInstanceIds([string]$Cli) { if ($Cli -eq 'fixture-cli') { return 'fixture-instance' } }
  $script:mockCli = $null
  function Get-WsbEdition { return $script:mockEdition }
  function Get-WsbExecutable { return $script:mockExe }
  function Get-WsbHostNode { return $script:mockNode }
  function Get-WsbLegacyProcesses { if ($script:mockLegacy) { return 'mock-legacy-sandbox' } }
  $script:mockLegacy = $false

  $script:mockEdition = 'CoreCountrySpecific'
  $script:mockExe = $null
  $script:mockNode = $null
  $s = Get-WsbProbeState
  if ($s.available -or $s.reason -ne 'home-edition' -or $s.missing -ne 'WCU_WSB_HOME_EDITION') { throw 'Home edition probe failed' }

  $script:mockEdition = 'Professional'
  $s = Get-WsbProbeState
  if ($s.available -or $s.reason -ne 'not-enabled' -or $s.missing -ne 'WCU_WSB_UNAVAILABLE') { throw 'Not-enabled probe failed' }

  $script:mockExe = 'C:\Windows\System32\WindowsSandbox.exe'
  $s = Get-WsbProbeState
  if ($s.available -or $s.reason -ne 'node-required' -or $s.missing -ne 'WCU_WSB_NODE_REQUIRED') { throw 'Node-required probe failed' }

  $script:mockNode = @{ path = 'C:\Program Files\nodejs\node.exe'; version = 'v22.0.0'; major = 22 }
  $s = Get-WsbProbeState
  if (-not $s.available -or $null -ne $s.reason -or $null -ne $s.missing) { throw 'Ready probe failed' }
  $script:mockLegacy = $true
  $s = Get-WsbProbeState
  if ($s.available -or $s.missing -ne 'WCU_WSB_ALREADY_RUNNING') { throw 'An existing legacy sandbox must be left to its owner' }
  $script:mockLegacy = $false
  $script:mockCli = 'fixture-cli'
  $s = Get-WsbProbeState
  if ($s.available -or $s.missing -ne 'WCU_WSB_ALREADY_RUNNING') { throw 'An existing Store sandbox must be left to its owner' }
}

& {
  function Get-WsbCli { 'fixture-cli' }
  function Get-WsbInstanceIds { if ($script:fixtureOccupied) { 'another-instance' } }
  $beforeReady = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
  $script:fixtureOccupied = $false
  if ((Get-WsbHandoffCli 0 $beforeReady) -ne 'fixture-cli') { throw 'A first-launch handoff should continue through the new CLI' }
  if ((Get-WsbHandoffCli 1 $beforeReady) -or (Get-WsbHandoffCli 0 $WsbScriptPath)) { throw 'A crash or a joined guest must not relaunch' }
  $script:fixtureOccupied = $true
  try { Get-WsbHandoffCli 0 $beforeReady; throw 'Unexpected adoption of an existing sandbox' }
  catch { if ($_.Exception.Message -notlike 'WCU_WSB_ALREADY_RUNNING:*') { throw } }
}

# 4. Lease state helper checks
$tempRoot = Join-Path ([IO.Path]::GetTempPath()) ('wcu-wsb-contract-' + [Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($tempRoot)
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$nodeExe = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source

$origNodeEnv = $env:NODE_ENV
$origTestExe = $env:WCU_WSB_TEST_EXE
$origHostNode = $env:WCU_HOST_NODE
$origTemp = $env:TEMP
$origTmp = $env:TMP
$origMockMode = $env:WCU_MOCK_WSB_MODE
$idleProc = $null

try {
  $leaseFile = Join-Path $tempRoot 'lease'
  if ((Get-GuestLeaseState $leaseFile) -ne 'cancelled') { throw 'Missing lease must be cancelled' }
  [IO.File]::WriteAllText($leaseFile, '1')
  if ((Get-GuestLeaseState $leaseFile) -ne 'active') { throw 'Fresh lease must be active' }
  [IO.File]::SetLastWriteTimeUtc($leaseFile, [DateTime]::UtcNow.AddSeconds(-60))
  if ((Get-GuestLeaseState $leaseFile) -ne 'expired') { throw 'Stale lease must be expired' }

  $fixtures = @(foreach ($state in @('expired', 'active', 'foreign')) {
    $stageName = if ($state -eq 'foreign') { 'user-sandbox' } else { 'wcu-wsb-' + [Guid]::NewGuid().ToString('N') }
    $stage = Join-Path $tempRoot $stageName
    $relay = Join-Path $stage 'relay'
    [void][IO.Directory]::CreateDirectory($relay)
    $config = Join-Path $stage 'wincu.wsb'
    [IO.File]::WriteAllText($config, '')
    [IO.File]::WriteAllText((Join-Path $relay 'worker.json'), '{}')
    $lease = Join-Path $relay 'lease'
    [IO.File]::WriteAllText($lease, '')
    if ($state -ne 'active') { [IO.File]::SetLastWriteTimeUtc($lease, [DateTime]::UtcNow.AddSeconds(-60)) }
    [pscustomobject]@{ Name = 'WindowsSandbox.exe'; CommandLine = ('WindowsSandbox.exe "' + $config + '"'); State = $state }
  })
  $stale = @(Find-StaleWsbProcess $fixtures $tempRoot)
  if ($stale.Count -ne 1 -or $stale[0].State -ne 'expired') { throw 'Orphan detection must preserve active or user-created sandboxes' }

  # Compile mock WindowsSandbox.exe
  $mockBinDir = Join-Path $tempRoot 'mock-bin'
  [void][IO.Directory]::CreateDirectory($mockBinDir)
  $mockExe = Join-Path $mockBinDir 'wcu-fixture-sandbox.exe'
  $csSource = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Threading;
using System.Xml;

public static class MockWindowsSandbox {
  public static int Main(string[] args) {
    string mode = Environment.GetEnvironmentVariable("WCU_MOCK_WSB_MODE") ?? "relay";
    if (mode == "idle") {
      Thread.Sleep(30000);
      return 0;
    }
    if (mode == "crash") {
      return 42;
    }
    if (args.Length < 1 || !File.Exists(args[0])) {
      Console.Error.WriteLine("Missing .wsb file");
      return 2;
    }
    var doc = new XmlDocument();
    doc.Load(args[0]);
    var maps = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    foreach (XmlNode node in doc.SelectNodes("/Configuration/MappedFolders/MappedFolder")) {
      string host = node["HostFolder"].InnerText;
      string sandbox = node["SandboxFolder"].InnerText;
      maps[sandbox] = host;
    }
    string workerHost = maps[@"C:\WincuWorker"];
    string relayHost = maps[@"C:\WincuRelay"];
    if (mode == "fail") {
      File.WriteAllText(Path.Combine(relayHost, "failed"), "WCU_WSB_GUEST_FAILED: simulated guest failure");
      return 1;
    }
    string guestScript = Path.Combine(workerHost, "scripts", "wsb-desktop.ps1");
    var psi = new ProcessStartInfo {
      FileName = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), @"WindowsPowerShell\v1.0\powershell.exe"),
      Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"" + guestScript + "\" -Mode Guest -GuestRoot \"" + relayHost + "\"",
      UseShellExecute = false,
      CreateNoWindow = true,
    };
    using (var proc = Process.Start(psi)) {
      proc.WaitForExit();
      return proc.ExitCode;
    }
  }
}
'@
  # Build the same Windows executable under Windows PowerShell and PowerShell 7.
  $sourcePath = Join-Path $mockBinDir 'MockWindowsSandbox.cs'
  [IO.File]::WriteAllText($sourcePath, $csSource)
  $compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework\v4.0.30319\csc.exe'
  & $compiler /nologo /target:winexe /reference:System.Xml.dll "/out:$mockExe" $sourcePath
  if ($LASTEXITCODE -ne 0) { throw 'Failed to compile mock Windows Sandbox' }

  $env:NODE_ENV = 'test'
  $env:WCU_WSB_TEST_EXE = $mockExe
  $env:WCU_HOST_NODE = $nodeExe

  # Probe & Configure CLI checks with mock exe
  $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $probeOut = (& $psExe -NoProfile -ExecutionPolicy Bypass -File $WsbScriptPath -Mode Probe) -join "`n"
  if ($LASTEXITCODE -ne 0) { throw "CLI Probe failed with exit $LASTEXITCODE" }
  $probeJson = $probeOut | ConvertFrom-Json
  if (-not $probeJson.ok -or $probeJson.backend -ne 'wsb') { throw 'CLI Probe did not return wsb payload' }
  $configOut = (& $psExe -NoProfile -ExecutionPolicy Bypass -File $WsbScriptPath -Mode Configure) -join "`n"
  if ($LASTEXITCODE -ne 0) { throw "CLI Configure failed with exit $LASTEXITCODE" }
  $configJson = $configOut | ConvertFrom-Json
  if (-not $configJson.ok) { throw 'CLI Configure did not return ok=true' }

  function Invoke-RelayExpectFailure([string]$ExpectedPattern, [string]$Label) {
    $psi = [Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $psi.Arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $WsbScriptPath + '" -Mode Relay'
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $proc = [Diagnostics.Process]::Start($psi)
    try {
      if (-not $proc.WaitForExit(15000)) {
        try { $proc.Kill() } catch {}
        throw "$Label timed out"
      }
      $errText = $proc.StandardError.ReadToEnd()
      if ($proc.ExitCode -eq 0 -or $errText -notmatch $ExpectedPattern) {
        throw "Expected $ExpectedPattern for $Label, got exit=$($proc.ExitCode) err=$errText"
      }
    } finally {
      $proc.Dispose()
    }
  }

  # 5. Single-instance guard (WCU_WSB_ALREADY_RUNNING)
  $stageTemp = Join-Path $tempRoot 'stage-temp'
  [void][IO.Directory]::CreateDirectory($stageTemp)
  $env:TEMP = $stageTemp
  $env:TMP = $stageTemp
  $env:WCU_MOCK_WSB_MODE = 'idle'
  $idlePsi = [Diagnostics.ProcessStartInfo]::new()
  $idlePsi.FileName = $mockExe
  $idlePsi.UseShellExecute = $false
  $idlePsi.CreateNoWindow = $true
  $idlePsi.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
  $idleProc = [Diagnostics.Process]::Start($idlePsi)
  Start-Sleep -Milliseconds 250
  Invoke-RelayExpectFailure 'WCU_WSB_ALREADY_RUNNING' 'Single-instance guard'
  if (@(Get-ChildItem -LiteralPath $stageTemp -Directory -Filter 'wcu-wsb-*').Count -ne 0) {
    throw 'Single-instance failure left staging directory behind'
  }
  if (-not $idleProc.HasExited) { $idleProc.Kill(); [void]$idleProc.WaitForExit(3000) }
  $idleProc.Dispose(); $idleProc = $null

  # 6. Crash (WCU_WSB_EXITED) & guest failed propagation
  $env:WCU_MOCK_WSB_MODE = 'crash'
  Invoke-RelayExpectFailure 'WCU_WSB_EXITED' 'Crash propagation'
  if (@(Get-ChildItem -LiteralPath $stageTemp -Directory -Filter 'wcu-wsb-*').Count -ne 0) {
    throw 'Crash failure left staging directory behind'
  }

  $env:WCU_MOCK_WSB_MODE = 'fail'
  Invoke-RelayExpectFailure 'WCU_WSB_GUEST_FAILED' 'Guest failed propagation'
  if (@(Get-ChildItem -LiteralPath $stageTemp -Directory -Filter 'wcu-wsb-*').Count -ne 0) {
    throw 'Guest failure left staging directory behind'
  }

  # 7. Full NDJSON relay round-trip through mcp/hyperv-relay.mjs + deliverImages screenshot
  $fakeCheckout = Join-Path $tempRoot 'checkout'
  [void][IO.Directory]::CreateDirectory($fakeCheckout)
  [void][IO.Directory]::CreateDirectory((Join-Path $fakeCheckout 'scripts'))
  Copy-Item -LiteralPath (Join-Path $repoRoot 'package.json') -Destination (Join-Path $fakeCheckout 'package.json')
  Copy-Item -LiteralPath (Join-Path $repoRoot 'mcp') -Destination $fakeCheckout -Recurse
  foreach ($directory in @('extension', 'extension-host')) {
    Copy-Item -LiteralPath (Join-Path $repoRoot $directory) -Destination $fakeCheckout -Recurse
  }
  Copy-Item -LiteralPath (Join-Path $repoRoot 'scripts\wsb-desktop.ps1') -Destination (Join-Path $fakeCheckout 'scripts\wsb-desktop.ps1')
  $tinyPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  $fakeUia = @"
param([switch]`$Persistent)
[Console]::WriteLine((@{type='ready';protocol=1;pid=`$PID}|ConvertTo-Json -Compress))
while(`$null -ne (`$line=[Console]::In.ReadLine())) {
  `$r = `$line | ConvertFrom-Json
  if (`$r.action -eq 'input_state') {
    [Console]::WriteLine((@{id=`$r.id;ok=`$true;action='input_state';held=`$false;fullscreen=`$false;notification=5;foreground=1}|ConvertTo-Json -Compress))
    continue
  }
  if (`$r.action -eq 'screenshot') {
    [Console]::WriteLine((@{id=`$r.id;ok=`$true;action='screenshot';screenshot=@{mimeType='image/png';base64='$tinyPng';width=1;height=1}}|ConvertTo-Json -Depth 10 -Compress))
    continue
  }
  [Console]::WriteLine((@{id=`$r.id;ok=`$true;action=`$r.action;verification='sent';windows=@()}|ConvertTo-Json -Depth 10 -Compress))
}
"@
  [IO.File]::WriteAllText((Join-Path $fakeCheckout 'scripts\windows-uia.ps1'), $fakeUia, [Text.UTF8Encoding]::new($true))

  $env:WCU_MOCK_WSB_MODE = 'relay'
  $hostStateFile = Join-Path $tempRoot 'host-state.json'
  $hostConfigFile = Join-Path $tempRoot 'host-settings.json'
  [IO.File]::WriteAllText($hostConfigFile, '{"desktopTarget":"hyperv","vmBackend":"wsb"}')
  $driverScript = Join-Path $tempRoot 'relay-driver.mjs'
  $mcpClientUri = [Uri]::new((Join-Path $repoRoot 'test\mcp-test-client.mjs')).AbsoluteUri
  $driverCode = @"
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, rm } from 'node:fs/promises';
import { McpTestClient } from '$mcpClientUri';

const relayPath = process.env.WCU_TEST_RELAY_PATH;
const client = new McpTestClient(process.execPath, [relayPath], {
  env: {
    ...process.env,
    WCU_VM_BACKEND: 'wsb',
    WCU_BROWSER_LANE: 'off',
    WCU_TEST_NO_TAKEOVER: '1',
    WCU_SETTINGS_JSON: JSON.stringify({ desktopTarget: 'hyperv', vmBackend: 'wsb' }),
  },
});
let deliveredShot;
try {
  await client.init();
  const list = await client.request('tools/list', {});
  assert.ok(list.tools.length > 20, 'Expected full tool list over WSB relay');
  const health = await client.call('windows_computer_use_health', {});
  assert.ok(!health.isError, 'Health check failed over WSB relay');
  const shot = await client.call('windows_computer_use_screenshot', {});
  assert.ok(!shot.isError, 'Screenshot failed over WSB relay');
  const shotPayload = JSON.parse(shot.content[0].text);
  assert.equal(shotPayload.screenshot?.delivery, 'file', 'deliverImages must convert inline PNG to host file');
  deliveredShot = shotPayload.screenshot.path;
  const pngBytes = await readFile(deliveredShot);
  assert.deepEqual([...pngBytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'Delivered screenshot must be valid PNG');
  client.child.stdin.end();
  const [exitCode] = await once(client.child, 'exit', { signal: AbortSignal.timeout(15000) });
  assert.equal(exitCode, 0, 'WSB relay must exit cleanly on stdin EOF');
  console.log('WSB_RELAY_ROUNDTRIP_OK');
} catch (error) {
  console.error('CLIENT_STDERR:', client.stderr);
  client.close();
  throw error;
} finally {
  if (deliveredShot) await rm(deliveredShot, { force: true }).catch(() => {});
}
"@
  [IO.File]::WriteAllText($driverScript, $driverCode)
  $env:WCU_TEST_RELAY_PATH = Join-Path $fakeCheckout 'mcp\hyperv-relay.mjs'
  $env:WCU_CONFIG_FILE = $hostConfigFile
  $env:WCU_STATE_FILE = $hostStateFile
  $driverPsi = [Diagnostics.ProcessStartInfo]::new()
  $driverPsi.FileName = $nodeExe
  $driverPsi.Arguments = '"' + $driverScript + '"'
  $driverPsi.WorkingDirectory = $repoRoot
  $driverPsi.UseShellExecute = $false
  $driverPsi.CreateNoWindow = $true
  $driverPsi.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
  $driverPsi.RedirectStandardOutput = $true
  $driverPsi.RedirectStandardError = $true
  $pDriver = [Diagnostics.Process]::Start($driverPsi)
  $outTask = $pDriver.StandardOutput.ReadToEndAsync()
  $errTask = $pDriver.StandardError.ReadToEndAsync()
  [void]$pDriver.WaitForExit()
  $driverOut = $outTask.GetAwaiter().GetResult()
  $driverErr = $errTask.GetAwaiter().GetResult()
  $driverExit = $pDriver.ExitCode
  $pDriver.Dispose()
  Remove-Item Env:WCU_TEST_RELAY_PATH -ErrorAction SilentlyContinue
  Remove-Item Env:WCU_CONFIG_FILE -ErrorAction SilentlyContinue
  Remove-Item Env:WCU_STATE_FILE -ErrorAction SilentlyContinue
  if ($driverExit -ne 0 -or $driverOut -notmatch 'WSB_RELAY_ROUNDTRIP_OK') {
    throw "Relay roundtrip failed (exit=$driverExit): out=$driverOut err=$driverErr"
  }
  Start-Sleep -Milliseconds 300
  if (Get-WsbLegacyProcesses $mockExe) {
    throw 'Mock WindowsSandbox process remained alive after relay closed'
  }
  if (@(Get-ChildItem -LiteralPath $stageTemp -Directory -Filter 'wcu-wsb-*').Count -ne 0) {
    throw 'Relay shutdown left staging directory behind'
  }

  # 8. Forward WCU_COMPUTER_USE_ENABLED and WCU_BROWSER_ENABLED into WSB guest worker
  $origCuEnv = $env:WCU_COMPUTER_USE_ENABLED
  $origBrEnv = $env:WCU_BROWSER_ENABLED
  try {
    $env:WCU_COMPUTER_USE_ENABLED = '0'
    $env:WCU_BROWSER_ENABLED = '1'
    $envDriverScript = Join-Path $tempRoot 'relay-env-driver.mjs'
    $envDriverCode = @"
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { McpTestClient } from '$mcpClientUri';

const relayPath = process.env.WCU_TEST_RELAY_PATH;
const client = new McpTestClient(process.execPath, [relayPath], {
  env: {
    ...process.env,
    WCU_VM_BACKEND: 'wsb',
    WCU_BROWSER_LANE: 'off',
    WCU_TEST_NO_TAKEOVER: '1',
    WCU_COMPUTER_USE_ENABLED: '0',
    WCU_BROWSER_ENABLED: '1',
    WCU_SETTINGS_JSON: JSON.stringify({ desktopTarget: 'hyperv', vmBackend: 'wsb' }),
  },
});
try {
  await client.init();
  const health = await client.call('windows_computer_use_health', {});
  assert.ok(!health.isError, 'Health check failed over WSB env-forwarding relay');
  const payload = JSON.parse(health.content[0].text);
  assert.equal(payload.computerUseEnabled, false, 'WCU_COMPUTER_USE_ENABLED=0 must reach WSB guest');
  assert.equal(payload.browserEnabled, true, 'WCU_BROWSER_ENABLED=1 must reach WSB guest');
  client.child.stdin.end();
  const [exitCode] = await once(client.child, 'exit', { signal: AbortSignal.timeout(15000) });
  assert.equal(exitCode, 0, 'WSB env-forwarding relay must exit cleanly on stdin EOF');
  console.log('WSB_ENV_FORWARD_OK');
} catch (error) {
  console.error('ENV_CLIENT_STDERR:', client.stderr);
  client.close();
  throw error;
}
"@
    [IO.File]::WriteAllText($envDriverScript, $envDriverCode)
    $env:WCU_TEST_RELAY_PATH = Join-Path $fakeCheckout 'mcp\hyperv-relay.mjs'
    $env:WCU_CONFIG_FILE = $hostConfigFile
    $env:WCU_STATE_FILE = $hostStateFile
    $envPsi = [Diagnostics.ProcessStartInfo]::new()
    $envPsi.FileName = $nodeExe
    $envPsi.Arguments = '"' + $envDriverScript + '"'
    $envPsi.WorkingDirectory = $repoRoot
    $envPsi.UseShellExecute = $false
    $envPsi.CreateNoWindow = $true
    $envPsi.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
    $envPsi.RedirectStandardOutput = $true
    $envPsi.RedirectStandardError = $true
    $pEnv = [Diagnostics.Process]::Start($envPsi)
    $envOutTask = $pEnv.StandardOutput.ReadToEndAsync()
    $envErrTask = $pEnv.StandardError.ReadToEndAsync()
    [void]$pEnv.WaitForExit()
    $envOut = $envOutTask.GetAwaiter().GetResult()
    $envErr = $envErrTask.GetAwaiter().GetResult()
    $envExit = $pEnv.ExitCode
    $pEnv.Dispose()
    Remove-Item Env:WCU_TEST_RELAY_PATH -ErrorAction SilentlyContinue
    Remove-Item Env:WCU_CONFIG_FILE -ErrorAction SilentlyContinue
    Remove-Item Env:WCU_STATE_FILE -ErrorAction SilentlyContinue
    if ($envExit -ne 0 -or $envOut -notmatch 'WSB_ENV_FORWARD_OK') {
      throw "WSB env forwarding roundtrip failed (exit=$envExit): out=$envOut err=$envErr"
    }
  } finally {
    if ($null -eq $origCuEnv) { Remove-Item Env:WCU_COMPUTER_USE_ENABLED -ErrorAction SilentlyContinue } else { $env:WCU_COMPUTER_USE_ENABLED = $origCuEnv }
    if ($null -eq $origBrEnv) { Remove-Item Env:WCU_BROWSER_ENABLED -ErrorAction SilentlyContinue } else { $env:WCU_BROWSER_ENABLED = $origBrEnv }
  }
} finally {
  if ($idleProc) {
    try { if (-not $idleProc.HasExited) { $idleProc.Kill(); [void]$idleProc.WaitForExit(3000) } } catch {}
    $idleProc.Dispose()
  }
  if ($null -eq $origNodeEnv) { Remove-Item Env:NODE_ENV -ErrorAction SilentlyContinue } else { $env:NODE_ENV = $origNodeEnv }
  if ($null -eq $origTestExe) { Remove-Item Env:WCU_WSB_TEST_EXE -ErrorAction SilentlyContinue } else { $env:WCU_WSB_TEST_EXE = $origTestExe }
  if ($null -eq $origHostNode) { Remove-Item Env:WCU_HOST_NODE -ErrorAction SilentlyContinue } else { $env:WCU_HOST_NODE = $origHostNode }
  $env:TEMP = $origTemp
  $env:TMP = $origTmp
  if ($null -eq $origMockMode) { Remove-Item Env:WCU_MOCK_WSB_MODE -ErrorAction SilentlyContinue } else { $env:WCU_MOCK_WSB_MODE = $origMockMode }
  Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Output 'PASS WSB XML escaping, probe matrix, single-instance guard, relay round-trip and cleanup'
