// Wave 6A (W6A-14) hardening tests:
//   1. UTF-8 BOM + PowerShell Parser AST zero-error check for all 4 VM/BG scripts
//      + ProcessStartInfo zero-flash static contract verification.
//   2. scripts/wsb-desktop.ps1: bounded CLI timeouts (list/start/stop), safe $connectProc
//      termination, post-cleanup wait (Wait-WsbCleared), stale %TEMP%\wcu-wsb-* dir cleanup
//      preserving active sandboxes & skipping Windows junctions.
//   3. scripts/hyperv-desktop.ps1: New-PSSessionOption OpenTimeout/OperationTimeout on
//      Connect-Guest (both PS5.1 preference/ConnectionInfo and -SessionOption paths),
//      abnormal-exit scheduled task self-cleanup, consistent WCU_HYPERV_DESKTOP_LOCKED schema.
//   4. scripts/virtualbox-guest.ps1: Read-VBoxReply fragmented/sticky/stray/reqId framing,
//      timeout worker termination & reset preventing cross-talk, LockMachine failure never
//      downgrading to ready=true, resilient Close-VBoxGuest cleanup.
//   5. scripts/background-desktop.ps1: adaptive 1500ms gentle shutdown window (immediate exit
//      when empty, early exit when clean windows close, full window + structured unsaved
//      diagnostics in WCU_BG_SHUTDOWN_REPORT_FILE when windows veto close).
//   6. R3-09: PS5.1 PSModulePath sanitization against poisoned PowerShell 7 module paths.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

if (process.platform !== 'win32') {
  throw new Error('W6A-14 VM/WSB/BG hardening suite requires Windows.');
}

const repo = path.resolve(import.meta.dirname, '..');
const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-v7-w6-vm-wsb-'));

function sanitizePs51Env(baseEnv = process.env, overrides = {}) {
  const merged = {};
  let rawModulePath = '';
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (value === undefined) continue;
    if (/^psmodulepath$/i.test(key)) {
      rawModulePath = rawModulePath ? `${rawModulePath};${value}` : String(value);
      continue;
    }
    merged[key] = value;
  }
  for (const [key, value] of Object.entries(overrides || {})) {
    if (/^psmodulepath$/i.test(key)) {
      rawModulePath = value == null ? '' : String(value);
      continue;
    }
    if (value === undefined) delete merged[key];
    else merged[key] = value;
  }
  const systemRoot = merged.SystemRoot || process.env.SystemRoot || 'C:\\Windows';
  const winPs51Modules = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');
  const seen = new Set();
  const cleaned = [];
  for (const part of rawModulePath.split(';')) {
    const trimmed = part.trim();
    const norm = trimmed.replace(/\//g, '\\').replace(/\\+$/, '');
    if (!norm) continue;
    if (/\\powershell\\7(?:[-.][^\\]*)?(?:\\|$)/i.test(norm)) continue;
    if (/\\(?:documents|program files(?: \(x86\))?|programdata)\\powershell\\modules(?:\\|$)/i.test(norm)) continue;
    if (/(?:^|\\)powershell\\modules(?:\\|$)/i.test(norm)) continue;
    const key = norm.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    cleaned.push(trimmed);
  }
  const winKey = winPs51Modules.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  if (!seen.has(winKey)) cleaned.push(winPs51Modules);
  merged.PSModulePath = cleaned.join(';');
  return merged;
}

function runPsFile(scriptPath, envOverrides = {}) {
  return execFileSync(
    ps,
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
    {
      cwd: repo,
      env: sanitizePs51Env(process.env, envOverrides),
      windowsHide: true,
      encoding: 'utf8',
      timeout: 60000,
    }
  );
}

const summary = {
  passed: false,
  bomAndAst: {},
  wsbHardening: {},
  hypervHardening: {},
  virtualboxHardening: {},
  backgroundDesktopHardening: {},
  r309PsModulePathSanitization: {},
};

try {
  // ===========================================================================
  // 1. UTF-8 BOM + valid UTF-8 + PowerShell Parser AST + Zero-Flash contract
  // ===========================================================================
  const psScripts = [
    'scripts/wsb-desktop.ps1',
    'scripts/hyperv-desktop.ps1',
    'scripts/virtualbox-guest.ps1',
    'scripts/background-desktop.ps1',
  ];
  for (const rel of psScripts) {
    const buf = await readFile(path.join(repo, rel));
    assert.deepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], `${rel} must keep UTF-8 BOM for Windows PowerShell 5.1`);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    // Every ProcessStartInfo block in our hardened scripts must set UseShellExecute=$false & CreateNoWindow=$true
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (/ProcessStartInfo\]::new\s*\(|New-Object\s+(?:System\.)?Diagnostics\.ProcessStartInfo\b/i.test(lines[i])) {
        const block = lines.slice(i, Math.min(lines.length, i + 20)).join('\n');
        assert.match(block, /\.UseShellExecute\s*=\s*\$false\b/i, `${rel}:${i + 1} missing UseShellExecute=$false`);
        assert.match(block, /\.CreateNoWindow\s*=\s*\$true\b/i, `${rel}:${i + 1} missing CreateNoWindow=$true`);
      }
    }
  }

  const astCheckPath = path.join(tempRoot, 'ast-check.ps1');
  await writeFile(
    astCheckPath,
    '\ufeff' +
      [
        '$ErrorActionPreference = "Stop"',
        `$files = @(${psScripts.map((f) => `'${f}'`).join(', ')})`,
        '$checked = @()',
        'foreach ($rel in $files) {',
        '  $full = Join-Path $env:WCU_TEST_REPO $rel',
        '  $tokens = $null; $errors = $null',
        '  [void][System.Management.Automation.Language.Parser]::ParseFile($full, [ref]$tokens, [ref]$errors)',
        '  if ($errors.Count -gt 0) { throw ("AST error in " + $rel + ": " + ($errors | Out-String)) }',
        '  $checked += $rel',
        '}',
        'Write-Output (@{ ok = $true; count = $checked.Count; files = $checked } | ConvertTo-Json -Compress)',
      ].join('\n'),
    'utf8'
  );
  const astRes = JSON.parse(runPsFile(astCheckPath, { WCU_TEST_REPO: repo }).trim().split(/\r?\n/).at(-1));
  assert.equal(astRes.ok, true);
  assert.equal(astRes.count, 4);
  summary.bomAndAst = astRes;

  // ===========================================================================
  // 2. WSB hardening: CLI timeouts, safe $connectProc kill, Wait-WsbCleared,
  //    stale %TEMP%\wcu-wsb-* cleanup (preserving active & skipping junctions)
  // ===========================================================================
  const wsbTestPath = path.join(tempRoot, 'wsb-hardening.ps1');
  await writeFile(
    wsbTestPath,
    '\ufeff' +
      String.raw`
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $utf8
$wsbPath = Join-Path $env:WCU_TEST_REPO 'scripts\wsb-desktop.ps1'
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($wsbPath, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }

foreach ($fnName in @(
  'Format-WsbProcessArgument',
  'Get-WsbCliTimeoutMs',
  'Invoke-WsbCliCommand',
  'Stop-WsbProcessSafely',
  'Stop-WsbStoreInstance',
  'Get-WsbInstanceIds',
  'Start-WsbStoreDesktop',
  'Get-GuestLeaseState',
  'Remove-StaleWsbStageDirs',
  'Wait-WsbCleared'
)) {
  $fnAst = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $fnName }, $true)
  if (-not $fnAst) { throw "Missing function $fnName in wsb-desktop.ps1" }
  . ([scriptblock]::Create($fnAst.Extent.Text))
}

# 2a. Argument escaping
$escapedXml = Format-WsbProcessArgument '<Configuration><MappedFolder name="a \"b\""/></Configuration>'
if ($escapedXml -notmatch '^".*"$' -or $escapedXml -notmatch '\\"') {
  throw "Format-WsbProcessArgument failed: $escapedXml"
}

# 2b. Compile a tiny fake CLI exe supporting ok / hang / id-check modes
$fakeCliDir = Join-Path $env:WCU_TEST_TEMP 'wsb-fake-cli'
[void][IO.Directory]::CreateDirectory($fakeCliDir)
$fakeCliCs = Join-Path $fakeCliDir 'FakeWsbCli.cs'
$fakeCliExe = Join-Path $fakeCliDir 'fake-wsb.exe'
$cliCode = @'
using System;
using System.Threading;
public static class FakeWsbCli {
  public static int Main(string[] args) {
    string mode = Environment.GetEnvironmentVariable("WCU_FAKE_WSB_MODE") ?? "list-ok";
    if (mode == "hang") {
      Thread.Sleep(20000);
      return 0;
    }
    if (args.Length > 0 && args[0] == "list") {
      Console.WriteLine("{\"WindowsSandboxEnvironments\":[{\"Id\":\"11111111-1111-4111-8111-111111111111\"}]}");
      return 0;
    }
    if (args.Length > 0 && args[0] == "stop") {
      Console.WriteLine("{\"stopped\":true}");
      return 0;
    }
    return 1;
  }
}
'@
[IO.File]::WriteAllText($fakeCliCs, $cliCode, $utf8)
$csc = Join-Path $env:SystemRoot 'Microsoft.NET\Framework\v4.0.30319\csc.exe'
& $csc /nologo /target:exe "/out:$fakeCliExe" $fakeCliCs | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Failed to compile fake-wsb.exe' }

# Normal list succeeds
$env:WCU_FAKE_WSB_MODE = 'list-ok'
$ids = @(Get-WsbInstanceIds $fakeCliExe 5000)
if ($ids.Count -ne 1 -or $ids[0] -ne '11111111-1111-4111-8111-111111111111') {
  throw ("Expected 1 instance ID from fake CLI, got: " + ($ids -join ','))
}
if (-not (Stop-WsbStoreInstance $fakeCliExe '11111111-1111-4111-8111-111111111111' 5000)) {
  throw 'Expected Stop-WsbStoreInstance to succeed on responsive CLI'
}

# Hung CLI times out cleanly and kills the child process
$env:WCU_FAKE_WSB_MODE = 'hang'
$t0 = [DateTime]::UtcNow
$listTimedOut = $false
try {
  $null = Get-WsbInstanceIds $fakeCliExe 350
} catch {
  if ($_.Exception.Message -match 'WCU_WSB_UNAVAILABLE:.*timed out') { $listTimedOut = $true }
  else { throw }
}
$listElapsed = ([DateTime]::UtcNow - $t0).TotalMilliseconds
if (-not $listTimedOut -or $listElapsed -gt 4000) {
  throw "Expected bounded timeout on hung list (timedOut=$listTimedOut, elapsed=$($listElapsed)ms)"
}

$startTimedOut = $false
try {
  $null = Start-WsbStoreDesktop $fakeCliExe '11111111-1111-4111-8111-111111111111' '<Configuration/>' 350
} catch {
  if ($_.Exception.Message -match 'WCU_WSB_UNAVAILABLE:.*timed out') { $startTimedOut = $true }
  else { throw }
}
if (-not $startTimedOut) { throw 'Expected bounded timeout on hung start' }

if (Stop-WsbStoreInstance $fakeCliExe '11111111-1111-4111-8111-111111111111' 350) {
  throw 'Expected Stop-WsbStoreInstance to return false on hung stop'
}

# 2c. Stop-WsbProcessSafely reliably terminates a lingering connect process
$psi = [Diagnostics.ProcessStartInfo]::new()
$psi.FileName = $fakeCliExe
$psi.Arguments = 'connect --id 11111111-1111-4111-8111-111111111111 --raw'
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
$connectProc = [Diagnostics.Process]::Start($psi)
$connectPid = $connectProc.Id
$wasKilled = Stop-WsbProcessSafely -Process $connectProc -GracefulWaitMs 100 -KillWaitMs 3000
if (-not $wasKilled) { throw 'Stop-WsbProcessSafely must report termination of live process' }
$stillUp = $false
try { $null = Get-Process -Id $connectPid -ErrorAction Stop; $stillUp = $true } catch {}
if ($stillUp) { throw "Lingering connect process PID $connectPid survived Stop-WsbProcessSafely" }

# 2d. Wait-WsbCleared waits until stale instances drain instead of immediate false WCU_WSB_ALREADY_RUNNING
& {
  $script:pollCount = 0
  function Get-WsbLegacyProcesses([string]$Executable) { @() }
  function Get-WsbInstanceIds([string]$Cli) {
    $script:pollCount++
    if ($script:pollCount -lt 3) { return @('still-shutting-down') }
    return @()
  }
  $drained = Wait-WsbCleared -SandboxExe 'WindowsSandbox.exe' -Cli 'mock-cli' -TimeoutMs 2000 -PollMs 40
  if (-not $drained -or $script:pollCount -lt 3) {
    throw "Wait-WsbCleared should wait until drained (drained=$drained, polls=$script:pollCount)"
  }
}
& {
  function Get-WsbLegacyProcesses([string]$Executable) { @('stuck') }
  function Get-WsbInstanceIds([string]$Cli) { @() }
  $stuck = Wait-WsbCleared -SandboxExe 'WindowsSandbox.exe' -Cli '' -TimeoutMs 150 -PollMs 40
  if ($stuck) { throw 'Wait-WsbCleared must return false when process never exits' }
}

# 2e. Remove-StaleWsbStageDirs cleans expired/forced dirs, preserves active, foreign, and skips Windows junctions
$stageTemp = Join-Path $env:WCU_TEST_TEMP 'wsb-stage-cleanup'
[void][IO.Directory]::CreateDirectory($stageTemp)
$expiredDir = Join-Path $stageTemp ('wcu-wsb-' + ('a' * 32))
$activeDir = Join-Path $stageTemp ('wcu-wsb-' + ('b' * 32))
$forcedDir = Join-Path $stageTemp ('wcu-wsb-' + ('c' * 32))
$foreignDir = Join-Path $stageTemp 'user-custom-sandbox'
$junctionTarget = Join-Path $env:WCU_TEST_TEMP 'wsb-junction-target'
$junctionDir = Join-Path $stageTemp ('wcu-wsb-' + ('d' * 32))

foreach ($d in @($expiredDir, $activeDir, $forcedDir, $foreignDir, $junctionTarget)) {
  [void][IO.Directory]::CreateDirectory((Join-Path $d 'relay'))
}
[IO.File]::WriteAllText((Join-Path $expiredDir 'relay\lease'), '1', $utf8)
[IO.File]::SetLastWriteTimeUtc((Join-Path $expiredDir 'relay\lease'), [DateTime]::UtcNow.AddSeconds(-120))
[IO.File]::WriteAllText((Join-Path $activeDir 'relay\lease'), '1', $utf8)
[IO.File]::WriteAllText((Join-Path $junctionTarget 'keep.txt'), 'preserve-me', $utf8)
[IO.File]::WriteAllText((Join-Path $junctionTarget 'relay\lease'), '1', $utf8)
[IO.File]::SetLastWriteTimeUtc((Join-Path $junctionTarget 'relay\lease'), [DateTime]::UtcNow.AddSeconds(-120))
$null = & cmd.exe /d /c ('mklink /J "' + $junctionDir + '" "' + $junctionTarget + '"') 2>&1

$removedDirs = @(Remove-StaleWsbStageDirs -TempRoot $stageTemp -ForceStagePaths @($forcedDir))
if ([IO.Directory]::Exists($expiredDir)) { throw 'Expired wcu-wsb-* stage dir must be removed' }
if ([IO.Directory]::Exists($forcedDir)) { throw 'Forced stale wcu-wsb-* stage dir must be removed' }
if (-not [IO.Directory]::Exists($activeDir)) { throw 'Active wcu-wsb-* stage dir must be preserved' }
if (-not [IO.Directory]::Exists($foreignDir)) { throw 'Foreign directory must be preserved' }
if (-not [IO.Directory]::Exists($junctionDir) -or -not [IO.File]::Exists((Join-Path $junctionTarget 'keep.txt'))) {
  throw 'Windows junction dir and its target must never be deleted'
}
# Clean junction safely without penetrating target
$null = & cmd.exe /d /c ('rmdir "' + $junctionDir + '"') 2>&1

Write-Output ([ordered]@{
  ok = $true
  listTimedOut = $listTimedOut
  startTimedOut = $startTimedOut
  connectProcKilled = $wasKilled
  waitClearedVerified = $true
  removedStaleCount = $removedDirs.Count
  junctionPreserved = $true
} | ConvertTo-Json -Compress)
`,
    'utf8'
  );
  const wsbRes = JSON.parse(
    runPsFile(wsbTestPath, { WCU_TEST_REPO: repo, WCU_TEST_TEMP: tempRoot }).trim().split(/\r?\n/).at(-1)
  );
  assert.equal(wsbRes.ok, true);
  assert.equal(wsbRes.listTimedOut, true);
  assert.equal(wsbRes.startTimedOut, true);
  assert.equal(wsbRes.connectProcKilled, true);
  assert.equal(wsbRes.removedStaleCount, 2);
  summary.wsbHardening = wsbRes;

  // ===========================================================================
  // 3. Hyper-V hardening: Connect-Guest OpenTimeout/OperationTimeout,
  //    abnormal-exit scheduled task self-cleanup, WCU_HYPERV_DESKTOP_LOCKED schema
  // ===========================================================================
  const hypervTestPath = path.join(tempRoot, 'hyperv-hardening.ps1');
  await writeFile(
    hypervTestPath,
    '\ufeff' +
      String.raw`
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $utf8
$hvPath = Join-Path $env:WCU_TEST_REPO 'scripts\hyperv-desktop.ps1'
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($hvPath, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }

foreach ($fnName in @(
  'New-HyperVSessionOption',
  'Test-NewPSSessionVmSupportsOption',
  'Format-HyperVConfigureResult',
  'Connect-Guest',
  'Get-GuestLeaseState',
  'Remove-GuestScheduledTask',
  'Invoke-GuestExitSelfCleanup'
)) {
  $fnAst = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $fnName }, $true)
  if (-not $fnAst) { throw "Missing function $fnName in hyperv-desktop.ps1" }
  . ([scriptblock]::Create($fnAst.Extent.Text))
}
$cleanupAst = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -eq '$guestCleanup' }, $true)
. ([scriptblock]::Create($cleanupAst.Extent.Text))

# 3a. New-HyperVSessionOption defaults & env overrides
Remove-Item Env:WCU_HYPERV_OPEN_TIMEOUT_MS -ErrorAction SilentlyContinue
Remove-Item Env:WCU_HYPERV_OPERATION_TIMEOUT_MS -ErrorAction SilentlyContinue
$optDefault = New-HyperVSessionOption
if ([int]$optDefault.OpenTimeout.TotalMilliseconds -ne 20000 -or [int]$optDefault.OperationTimeout.TotalMilliseconds -ne 120000) {
  throw "Unexpected default Hyper-V session option: Open=$($optDefault.OpenTimeout) Op=$($optDefault.OperationTimeout)"
}
$env:WCU_HYPERV_OPEN_TIMEOUT_MS = '15000'
$env:WCU_HYPERV_OPERATION_TIMEOUT_MS = '90000'
$optCustom = New-HyperVSessionOption
if ([int]$optCustom.OpenTimeout.TotalMilliseconds -ne 15000 -or [int]$optCustom.OperationTimeout.TotalMilliseconds -ne 90000) {
  throw "Unexpected custom Hyper-V session option: Open=$($optCustom.OpenTimeout) Op=$($optCustom.OperationTimeout)"
}
Remove-Item Env:WCU_HYPERV_OPEN_TIMEOUT_MS -ErrorAction SilentlyContinue
Remove-Item Env:WCU_HYPERV_OPERATION_TIMEOUT_MS -ErrorAction SilentlyContinue

# 3b. Connect-Guest passes SessionOption when supported AND applies ConnectionInfo timeouts when VMId lacks -SessionOption
$sec = [Security.SecureString]::new(); $sec.AppendChar('p'); $sec.MakeReadOnly()
$cred = [pscredential]::new('GuestUser', $sec)
$fakeVm = [pscustomobject]@{ Id = [Guid]::NewGuid(); State = 'Running' }

$script:withParamOk = $false
& {
  $script:capturedOpt = $null
  function New-PSSession {
    param([guid]$VMId, [pscredential]$Credential, $SessionOption)
    $script:capturedOpt = $SessionOption
    return [pscustomobject]@{
      Runspace = [pscustomobject]@{ ConnectionInfo = [pscustomobject]@{ OpenTimeout = 0; OperationTimeout = 0 } }
    }
  }
  $sess = Connect-Guest $fakeVm $cred
  if ($null -eq $script:capturedOpt -or [int]$script:capturedOpt.OpenTimeout.TotalMilliseconds -ne 20000 -or
      [int]$script:capturedOpt.OperationTimeout.TotalMilliseconds -ne 120000 -or
      $sess.Runspace.ConnectionInfo.OpenTimeout -ne 20000 -or
      $sess.Runspace.ConnectionInfo.OperationTimeout -ne 120000) {
    throw 'Connect-Guest failed to pass/apply SessionOption when supported'
  }
  $script:withParamOk = $true
}

$script:ps51CompatOk = $false
& {
  $script:seenPref = $null
  function New-PSSession {
    param([guid]$VMId, [pscredential]$Credential)
    $script:seenPref = $PSSessionOption
    return [pscustomobject]@{
      Runspace = [pscustomobject]@{ ConnectionInfo = [pscustomobject]@{ OpenTimeout = 0; OperationTimeout = 0 } }
    }
  }
  $sess = Connect-Guest $fakeVm $cred
  if ($null -eq $script:seenPref -or [int]$script:seenPref.OpenTimeout.TotalMilliseconds -ne 20000 -or
      $sess.Runspace.ConnectionInfo.OpenTimeout -ne 20000 -or
      $sess.Runspace.ConnectionInfo.OperationTimeout -ne 120000) {
    throw 'Connect-Guest failed PS5.1 preference + ConnectionInfo fallback'
  }
  $script:ps51CompatOk = $true
}

# 3c. Abnormal guest exit self-cleanup removes scheduled task while preserving diagnostics for active host,
#     and removes root too if lease already expired/cancelled
$fakeLocal = Join-Path $env:WCU_TEST_TEMP 'hv-guest-local'
$origLocal = $env:LOCALAPPDATA
$env:LOCALAPPDATA = $fakeLocal
try {
  $taskId = 'Wincu-Guest-' + ('1' * 32)
  $workerDir = Join-Path $fakeLocal ('dsh-computer-use-win\hyperv-workers\' + $taskId)
  [void][IO.Directory]::CreateDirectory($workerDir)
  [IO.File]::WriteAllText((Join-Path $workerDir 'lease'), '1', $utf8)
  [IO.File]::WriteAllText((Join-Path $workerDir 'failed'), 'simulated crash', $utf8)

  $removedTasks = [Collections.Generic.List[string]]::new()
  function Remove-GuestScheduledTask([string]$TaskName) {
    if ($TaskName -notmatch '^Wincu-Guest-[0-9a-f]{32}$') { return $false }
    $removedTasks.Add($TaskName)
    return $true
  }

  # Error exit with active host lease: cleans task, writes closed, preserves failed file for host poll
  $rErrActive = Invoke-GuestExitSelfCleanup -Root $workerDir -TaskName $taskId -LeaseExpired $false -HadError $true -GraceMs 80
  if (-not $rErrActive.taskRemoved -or $removedTasks.Count -ne 1 -or $removedTasks[0] -ne $taskId) {
    throw ("Abnormal guest exit must self-clean scheduled task: " + ($rErrActive | ConvertTo-Json -Compress))
  }
  if (-not [IO.File]::Exists((Join-Path $workerDir 'failed')) -or -not [IO.File]::Exists((Join-Path $workerDir 'closed'))) {
    throw 'Active-lease abnormal exit must preserve failed and closed markers for host'
  }

  # Error exit with expired lease (host gone): cleans task AND removes worker directory
  [IO.File]::SetLastWriteTimeUtc((Join-Path $workerDir 'lease'), [DateTime]::UtcNow.AddSeconds(-90))
  $rErrExpired = Invoke-GuestExitSelfCleanup -Root $workerDir -TaskName $taskId -LeaseExpired $false -HadError $true -GraceMs 80
  if (-not $rErrExpired.taskRemoved -or -not $rErrExpired.rootRemoved -or [IO.Directory]::Exists($workerDir)) {
    throw ("Expired-lease abnormal exit must remove both task and worker dir: " + ($rErrExpired | ConvertTo-Json -Compress))
  }

  # Invalid task name must be rejected
  $rBadName = Invoke-GuestExitSelfCleanup -Root $workerDir -TaskName 'SomeOtherTask' -LeaseExpired $false -HadError $true -GraceMs 10
  if ($rBadName.taskRemoved) { throw 'Non-plugin task names must never be deleted' }
} finally {
  $env:LOCALAPPDATA = $origLocal
}

# 3d. Consistent structured WCU_HYPERV_DESKTOP_LOCKED payload
$lockedFull = Format-HyperVConfigureResult @{
  missing = 'WCU_HYPERV_DESKTOP_LOCKED'
  guestLocked = $true
  lockSource = 'wts+logonui'
  sessionId = 3
  message = 'WCU_HYPERV_DESKTOP_LOCKED: locked'
}
if (-not $lockedFull.ok -or $lockedFull.ready -ne $false -or $lockedFull.missing -ne 'WCU_HYPERV_DESKTOP_LOCKED' -or
    $lockedFull.errorCode -ne 'WCU_HYPERV_DESKTOP_LOCKED' -or $lockedFull.guestLocked -ne $true -or
    $lockedFull.lockSource -ne 'wts+logonui' -or $lockedFull.sessionId -ne 3 -or
    $lockedFull.message -notlike 'WCU_HYPERV_DESKTOP_LOCKED:*') {
  throw ("Locked full payload mismatch: " + ($lockedFull | ConvertTo-Json -Compress))
}

$lockedMinimal = Format-HyperVConfigureResult @{ guestLocked = $true }
if (-not $lockedMinimal.ok -or $lockedMinimal.ready -ne $false -or $lockedMinimal.missing -ne 'WCU_HYPERV_DESKTOP_LOCKED' -or
    $lockedMinimal.errorCode -ne 'WCU_HYPERV_DESKTOP_LOCKED' -or $lockedMinimal.guestLocked -ne $true -or
    $lockedMinimal.message -notlike 'WCU_HYPERV_DESKTOP_LOCKED:*') {
  throw ("Locked minimal payload must still normalize cleanly: " + ($lockedMinimal | ConvertTo-Json -Compress))
}

$readyPayload = Format-HyperVConfigureResult @{ missing = $null; guestLocked = $false; sessionId = 2 }
if (-not $readyPayload.ok -or $readyPayload.ready -ne $true -or $null -ne $readyPayload.missing -or
    $null -ne $readyPayload.errorCode -or $readyPayload.guestLocked -ne $false -or $readyPayload.sessionId -ne 2) {
  throw ("Ready payload mismatch: " + ($readyPayload | ConvertTo-Json -Compress))
}

Write-Output ([ordered]@{
  ok = $true
  withParamOk = $script:withParamOk
  ps51CompatOk = $script:ps51CompatOk
  selfCleanupVerified = $true
  lockedSchemaConsistent = $true
} | ConvertTo-Json -Compress)
`,
    'utf8'
  );
  const hvRes = JSON.parse(
    runPsFile(hypervTestPath, { WCU_TEST_REPO: repo, WCU_TEST_TEMP: tempRoot }).trim().split(/\r?\n/).at(-1)
  );
  assert.equal(hvRes.ok, true);
  assert.equal(hvRes.withParamOk, true);
  assert.equal(hvRes.ps51CompatOk, true);
  assert.equal(hvRes.selfCleanupVerified, true);
  assert.equal(hvRes.lockedSchemaConsistent, true);
  summary.hypervHardening = hvRes;

  // ===========================================================================
  // 4. VirtualBox hardening: Read-VBoxReply framing (fragmented/sticky/stray/reqId),
  //    timeout worker reset preventing cross-talk, LockMachine failure != ready=true
  // ===========================================================================
  const vboxTestPath = path.join(tempRoot, 'vbox-hardening.ps1');
  await writeFile(
    vboxTestPath,
    '\ufeff' +
      String.raw`
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $utf8
. (Join-Path $env:WCU_TEST_REPO 'scripts\virtualbox-guest.ps1')

function New-ChunkedMockWorker([object[]]$Chunks) {
  $w = [pscustomobject]@{
    chunks = [Collections.Generic.Queue[byte[]]]::new()
    Status = 100
    terminated = $false
  }
  foreach ($c in $Chunks) {
    $w.chunks.Enqueue([byte[]]$c)
  }
  $w | Add-Member ScriptMethod WaitFor {
    param($mask, $ms)
    if ($this.chunks.Count -gt 0) { return 7 }
    Start-Sleep -Milliseconds ([Math]::Min($ms, 25))
    return 5
  }
  $w | Add-Member ScriptMethod Read {
    param($handle, $size, $ms)
    if ($this.chunks.Count -eq 0) { return [byte[]]@() }
    return ,($this.chunks.Dequeue())
  }
  $w | Add-Member ScriptMethod Terminate { $this.terminated = $true; $this.Status = 500 }
  return $w
}

# 4a. Fragmented UTF-8 frame + stray non-protocol noise + sticky/coalesced frames + stale reqId skipping
$lf = [string][char]10
$crlf = [string][char]13 + [char]10
$frame1Text = 'WARNING: stray module output' + $crlf +
  '__WCU_VBOX_JSON__:{"ok":true,"reqId":"stale-0","result":"old"}' + $lf +
  '__WCU_VBOX_JSON__:{"ok":true,"reqId":"req-1","result":"中文帧一"}' + $lf +
  '__WCU_VBOX_JSON__:{"ok":true,"reqId":"req-2","result":"frame-two"}' + $lf +
  '__WCU_VBOX_JSON__:{"ok":true,"reqId":"req-3","result":'
$frame1 = $utf8.GetBytes($frame1Text)
$frame3Tail = $utf8.GetBytes('"split-tail"}' + $lf)

# Slice frame1 into tiny 5-byte chunks (splitting UTF-8 multibyte chars and JSON mid-token)
$tinyChunks = [Collections.Generic.List[byte[]]]::new()
for ($i = 0; $i -lt $frame1.Length; $i += 5) {
  $len = [Math]::Min(5, $frame1.Length - $i)
  $seg = New-Object byte[] $len
  [Array]::Copy($frame1, $i, $seg, 0, $len)
  $tinyChunks.Add($seg)
}
# Single-byte chunks for tail
for ($j = 0; $j -lt $frame3Tail.Length; $j++) {
  $tinyChunks.Add([byte[]]@($frame3Tail[$j]))
}

$bufState = @{ bytes = [Collections.Generic.List[byte]]::new() }
$mockWorker = New-ChunkedMockWorker $tinyChunks.ToArray()
$dl = [DateTime]::UtcNow.AddSeconds(10)

$r1 = Read-VBoxReply $mockWorker $dl $bufState 'req-1'
if (-not $r1.ok -or $r1.result -cne '中文帧一' -or $r1.reqId -ne 'req-1') {
  throw ("Fragmented+stray+stale-reqId reply1 failed: " + ($r1 | ConvertTo-Json -Compress))
}
$r2 = Read-VBoxReply $mockWorker $dl $bufState 'req-2'
if (-not $r2.ok -or $r2.result -cne 'frame-two' -or $r2.reqId -ne 'req-2') {
  throw ("Sticky coalesced reply2 failed: " + ($r2 | ConvertTo-Json -Compress))
}
$r3 = Read-VBoxReply $mockWorker $dl $bufState 'req-3'
if (-not $r3.ok -or $r3.result -cne 'split-tail' -or $r3.reqId -ne 'req-3') {
  throw ("Sticky+single-byte-tail reply3 failed: " + ($r3 | ConvertTo-Json -Compress))
}

# 4b. Timeout resets $Session.Worker and prevents cross-talk on the next Invoke-VBoxGuest call
$vboxDir = Join-Path $env:WCU_TEST_TEMP 'vbox-timeout-reset'
[void][IO.Directory]::CreateDirectory($vboxDir)
$api = [pscustomobject]@{ launches = 0; terminatedCount = 0 }
$api | Add-Member ScriptMethod FileOpen {
  param($path, $access, $action, $mode)
  $file = [pscustomobject]@{ stream = [IO.File]::Open($path, 'Create', 'Write', 'None') }
  $file | Add-Member ScriptMethod Write {
    param($bytes, $ms)
    $this.stream.Write($bytes, 0, $bytes.Length)
    return $bytes.Length
  }
  $file | Add-Member ScriptMethod Close { $this.stream.Dispose() }
  return $file
}
$api | Add-Member ScriptMethod FsObjRename {
  param($old, $new, $flags)
  if ([IO.File]::Exists($new)) { [IO.File]::Delete($new) }
  [IO.File]::Move($old, $new)
}
$api | Add-Member ScriptMethod ProcessCreate {
  param($executable, $argv, $cwd, $environment, $flags, $timeout)
  $this.launches++
  $launchNum = $this.launches
  $ownerApi = $this
  $start = [Diagnostics.ProcessStartInfo]::new($executable, ($argv[1..($argv.Length - 1)] -join ' '))
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $start.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
  foreach ($pair in $environment) {
    $n, $v = $pair -split '=', 2
    $start.EnvironmentVariables[$n] = $v
  }
  $start.RedirectStandardInput = $true
  $start.RedirectStandardOutput = $true
  $p = [Diagnostics.Process]::Start($start)
  $io = [pscustomobject]@{
    process = $p
    launchNum = $launchNum
    ownerApi = $ownerApi
    Status = 100
    pendingRead = $null
    readBuf = (New-Object byte[] 4096)
  }
  $io | Add-Member ScriptMethod WaitFor {
    param($mask, $ms)
    if ($mask -eq 1) { return 1 }
    if ($this.process.HasExited) { $this.Status = 500; return 7 }
    if ($null -eq $this.pendingRead) {
      $this.pendingRead = $this.process.StandardOutput.BaseStream.ReadAsync($this.readBuf, 0, $this.readBuf.Length)
    }
    if ($this.pendingRead.Wait([Math]::Min([Math]::Max($ms, 10), 100))) { return 7 }
    return 5
  }
  $io | Add-Member ScriptMethod Read {
    param($handle, $size, $ms)
    if ($null -eq $this.pendingRead) {
      $this.pendingRead = $this.process.StandardOutput.BaseStream.ReadAsync($this.readBuf, 0, $this.readBuf.Length)
    }
    if (-not $this.pendingRead.Wait([Math]::Min([Math]::Max($ms, 10), 200))) {
      return [byte[]]@()
    }
    $n = $this.pendingRead.Result
    $this.pendingRead = $null
    if ($n -le 0) { return [byte[]]@() }
    $out = New-Object byte[] $n
    [Array]::Copy($this.readBuf, 0, $out, 0, $n)
    return ,$out
  }
  $io | Add-Member ScriptMethod Terminate {
    $this.ownerApi.terminatedCount++
    if (-not $this.process.HasExited) {
      try { $this.process.Kill(); [void]$this.process.WaitForExit(3000) } catch {}
    }
    $this.Status = 500
    try { $this.process.Dispose() } catch {}
  }
  return $io
}

$session = [pscustomobject]@{ Api = $api; Worker = $null; Code = $null; Folder = $vboxDir }
$origVboxTimeout = $env:WCU_VBOX_REPLY_TIMEOUT_MS
try {
  $env:WCU_VBOX_REPLY_TIMEOUT_MS = '500'
  $slowScript = {
    param([int]$delayMs, [string]$tag)
    if ($delayMs -gt 0) { Start-Sleep -Milliseconds $delayMs }
    return $tag
  }
  $timedOut = $false
  try {
    $null = Invoke-VBoxGuest $session $slowScript @(3000, 'stale-delayed-reply')
  } catch {
    if ($_.Exception.Message -match 'guest response timed out') { $timedOut = $true }
    else { throw }
  }
  if (-not $timedOut) { throw 'First slow call should have timed out' }
  if ($null -ne $session.Worker -or $null -ne $session.Code) {
    throw 'Session.Worker and Session.Code must be cleared after timeout'
  }
  if ($api.terminatedCount -lt 1) {
    throw 'Timed-out worker must be terminated'
  }

  $env:WCU_VBOX_REPLY_TIMEOUT_MS = '10000'
  $freshReply = Invoke-VBoxGuest $session $slowScript @(0, 'fresh-second-reply')
  if ($freshReply -cne 'fresh-second-reply' -or $api.launches -ne 2) {
    throw "Expected fresh reply from respawned worker (reply=$freshReply, launches=$($api.launches))"
  }
} finally {
  if ($null -eq $origVboxTimeout) { Remove-Item Env:WCU_VBOX_REPLY_TIMEOUT_MS -ErrorAction SilentlyContinue }
  else { $env:WCU_VBOX_REPLY_TIMEOUT_MS = $origVboxTimeout }
  Reset-VBoxWorker $session
}

# 4c. LockMachine failure must NOT downgrade to ready=true from cached GuestAdd/Version property
$mLocked = [pscustomobject]@{ Id = '55555555-5555-4555-8555-555555555555'; Name = 'Win11-Busy'; Accessible = $true; State = 6 }
$mLocked | Add-Member ScriptMethod GetGuestPropertyValue {
  param($k)
  if ($k -eq '/VirtualBox/GuestAdd/Version') { return '7.2.4' }
  if ($k -eq '/VirtualBox/GuestAdd/Revision') { return '166000' }
  if ($k -eq '/VirtualBox/GuestInfo/OS/NoLoggedInUsers') { return 'false' }
  return ''
}
$mLocked | Add-Member ScriptMethod LockMachine {
  param($lock, $lockType)
  throw [InvalidOperationException]::new('VBOX_E_INVALID_OBJECT_STATE: machine is currently locked')
}
$gaBusy = Get-VBoxMachineGuestAdditions $mLocked ([object])
if ($gaBusy.ready -ne $false -or $gaBusy.status -ne 'lock-busy' -or $gaBusy.serviceRunning -ne $false -or
    $gaBusy.version -ne '7.2.4' -or [string]::IsNullOrWhiteSpace($gaBusy.lockError)) {
  throw ("LockMachine failure must return status=lock-busy & ready=false, got: " + ($gaBusy | ConvertTo-Json -Compress))
}

# 4d. Close-VBoxGuest continues directory/session cleanup even when FsObjRemove throws
$closeTrace = [Collections.Generic.List[string]]::new()
$faultyApi = [pscustomobject]@{ trace = $closeTrace }
$faultyApi | Add-Member ScriptMethod FileExists { param($f, $follow) return $true }
$faultyApi | Add-Member ScriptMethod FsObjRemove { param($f) $this.trace.Add("rm-fail:$f"); throw 'simulated file remove failure' }
$faultyApi | Add-Member ScriptMethod DirectoryRemove { param($d) $this.trace.Add('dir-removed') }
$faultyApi | Add-Member ScriptMethod Close { $this.trace.Add('api-closed') }
$faultyLock = [pscustomobject]@{ trace = $closeTrace }
$faultyLock | Add-Member ScriptMethod UnlockMachine { $this.trace.Add('unlocked') }
Close-VBoxGuest ([pscustomobject]@{ Worker = $null; Code = 'x'; Api = $faultyApi; Lock = $faultyLock; Folder = 'C:\Temp\x' })
if (-not ($closeTrace.Contains('dir-removed') -and $closeTrace.Contains('api-closed') -and $closeTrace.Contains('unlocked'))) {
  throw ("Close-VBoxGuest aborted cleanup early: " + ($closeTrace -join ','))
}

Write-Output ([ordered]@{
  ok = $true
  framingVerified = $true
  timeoutResetNoCrosstalk = $true
  workerLaunches = $api.launches
  lockBusyNotReady = ($gaBusy.status -eq 'lock-busy' -and $gaBusy.ready -eq $false)
  closeCleanupResilient = $true
} | ConvertTo-Json -Compress)
`,
    'utf8'
  );
  const vboxRes = JSON.parse(
    runPsFile(vboxTestPath, { WCU_TEST_REPO: repo, WCU_TEST_TEMP: tempRoot }).trim().split(/\r?\n/).at(-1)
  );
  assert.equal(vboxRes.ok, true);
  assert.equal(vboxRes.framingVerified, true);
  assert.equal(vboxRes.timeoutResetNoCrosstalk, true);
  assert.equal(vboxRes.workerLaunches, 2);
  assert.equal(vboxRes.lockBusyNotReady, true);
  assert.equal(vboxRes.closeCleanupResilient, true);
  summary.virtualboxHardening = vboxRes;

  // ===========================================================================
  // 5. Background desktop adaptive 1500ms gentle shutdown window & diagnostics
  // ===========================================================================
  const bgScript = path.join(repo, 'scripts', 'background-desktop.ps1');
  const bgFixtureCs = path.join(tempRoot, 'BgAdaptiveFixture.cs');
  const bgFixtureExe = path.join(tempRoot, 'bg-adaptive-fixture.exe');
  await writeFile(
    bgFixtureCs,
    String.raw`
using System;
using System.IO;
using System.Windows.Forms;
static class BgAdaptiveFixture {
  [STAThread] public static void Main(string[] args) {
    string mode = args.Length > 0 ? args[0] : "clean";
    string readyFile = args.Length > 1 ? args[1] : "";
    var form = new Form {
      Text = mode == "dirty" ? "*Draft Report - Unsaved" : "Clean Adaptive Window",
      Width = 400,
      Height = 220,
      ShowInTaskbar = true
    };
    form.Shown += (s, e) => {
      if (!string.IsNullOrEmpty(readyFile)) File.WriteAllText(readyFile, System.Diagnostics.Process.GetCurrentProcess().Id.ToString());
    };
    form.FormClosing += (s, e) => {
      if (mode == "dirty") e.Cancel = true;
    };
    Application.Run(form);
  }
}
`,
    'utf8'
  );
  execFileSync(
    ps,
    [
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-Command',
      'Add-Type -Path $env:WCU_SRC -OutputAssembly $env:WCU_OUT -OutputType WindowsApplication -ReferencedAssemblies System.Windows.Forms',
    ],
    {
      windowsHide: true,
      env: sanitizePs51Env(process.env, { WCU_SRC: bgFixtureCs, WCU_OUT: bgFixtureExe }),
    }
  );

  async function runBgScenario(mode) {
    const desktopName = 'Wincu-' + createHash('md5').update(`w6-${mode}-${Date.now()}-${Math.random()}`).digest('hex');
    const reportPath = path.join(tempRoot, `bg-w6-${mode}.json`);
    const readyFile = path.join(tempRoot, `bg-w6-${mode}.pid`);
    // Explicitly unset WCU_BG_GENTLE_CLOSE_MS so the new default adaptive 1500ms budget is exercised!
    const owner = spawn(
      ps,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', bgScript, '-DesktopName', desktopName, '-Own'],
      {
        windowsHide: true,
        env: sanitizePs51Env(process.env, {
          WCU_BG_SHUTDOWN_REPORT_FILE: reportPath,
          WCU_BG_GENTLE_CLOSE_MS: undefined,
        }),
      }
    );
    const lines = createInterface({ input: owner.stdout });
    const closed = once(owner, 'close');
    let worker = null;
    let fixturePid = 0;
    try {
      const [firstLine] = await once(lines, 'line', { signal: AbortSignal.timeout(15000) });
      assert.equal(firstLine, desktopName);

      if (mode !== 'empty') {
        const launcherJs = path.join(tempRoot, `bg-launch-${mode}.mjs`);
        await writeFile(
          launcherJs,
          `import { spawn } from 'node:child_process';
const child = spawn(${JSON.stringify(bgFixtureExe)}, [${JSON.stringify(mode)}, ${JSON.stringify(readyFile)}], { stdio: 'ignore' });
child.on('exit', code => process.exit(code ?? 0));
`,
          'utf8'
        );
        worker = spawn(
          ps,
          [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            bgScript,
            '-DesktopName',
            desktopName,
            '-Executable',
            process.execPath,
            '-EntryPath',
            launcherJs,
          ],
          { windowsHide: true, env: sanitizePs51Env(process.env) }
        );
        const waitEnd = Date.now() + 10000;
        while (Date.now() < waitEnd) {
          try {
            const txt = (await readFile(readyFile, 'utf8')).trim();
            if (/^\d+$/.test(txt)) {
              fixturePid = Number(txt);
              break;
            }
          } catch {}
          await delay(50);
        }
        assert.ok(fixturePid > 0, `Background fixture (${mode}) failed to launch`);
      }

      const t0 = Date.now();
      owner.stdin.end();
      const [exitCode] = await Promise.race([
        closed,
        delay(5000).then(() => {
          throw new Error(`Background owner (${mode}) timed out waiting to exit`);
        }),
      ]);
      const wallElapsedMs = Date.now() - t0;
      assert.equal(exitCode, 0, `Background owner (${mode}) exited with ${exitCode}`);

      if (fixturePid > 0) {
        let alive = false;
        try {
          process.kill(fixturePid, 0);
          alive = true;
        } catch (err) {
          assert.equal(err.code, 'ESRCH');
        }
        assert.equal(alive, false, `Background fixture (${mode}) must be cleaned up by JobObject`);
      }

      const report = JSON.parse(await readFile(reportPath, 'utf8'));
      return { report, wallElapsedMs };
    } finally {
      lines.close();
      if (worker && worker.exitCode === null) {
        try { worker.kill(); } catch {}
      }
      if (owner.exitCode === null) {
        try { owner.kill(); } catch {}
      }
    }
  }

  // 5a. Empty desktop exits immediately (0ms gentle wait)
  const emptyBg = await runBgScenario('empty');
  assert.equal(emptyBg.report.hasVisibleWindows, false);
  assert.equal(emptyBg.report.gentleCloseAttempted, false);
  assert.equal(emptyBg.report.waitBudgetMs, 1500);
  assert.equal(emptyBg.report.elapsedWaitMs, 0);
  assert.equal(emptyBg.report.terminatedByJobCount, 0);
  assert.deepEqual(emptyBg.report.unsavedWindows, []);
  assert.match(emptyBg.report.summary, /exited immediately/i);
  assert.ok(emptyBg.wallElapsedMs < 900, `Empty background desktop must exit immediately, took ${emptyBg.wallElapsedMs}ms`);

  // 5b. Clean visible window exits early (does not burn full 1500ms budget)
  const cleanBg = await runBgScenario('clean');
  assert.equal(cleanBg.report.gentleCloseAttempted, true);
  assert.equal(cleanBg.report.stillOpenAfterGentleClose, false);
  assert.equal(cleanBg.report.waitBudgetMs, 1500);
  assert.ok(cleanBg.report.closedWindowCount >= 1);
  assert.equal(cleanBg.report.terminatedByJobCount, 0);
  assert.ok(cleanBg.report.elapsedWaitMs < 1100, `Clean window should close well before 1500ms budget, took ${cleanBg.report.elapsedWaitMs}ms`);
  assert.match(cleanBg.report.summary, /closed gracefully/i);

  // 5c. Dirty vetoing window waits up to full 1500ms budget and writes clear unsaved diagnostics
  const dirtyBg = await runBgScenario('dirty');
  assert.equal(dirtyBg.report.gentleCloseAttempted, true);
  assert.equal(dirtyBg.report.stillOpenAfterGentleClose, true);
  assert.equal(dirtyBg.report.mayHaveUnsavedChanges, true);
  assert.equal(dirtyBg.report.waitBudgetMs, 1500);
  assert.ok(
    dirtyBg.report.elapsedWaitMs >= 1200,
    `Dirty window must wait near 1500ms budget (not legacy 120ms), got ${dirtyBg.report.elapsedWaitMs}ms`
  );
  assert.ok(dirtyBg.report.terminatedByJobCount >= 1);
  assert.ok(Array.isArray(dirtyBg.report.unsavedWindows) && dirtyBg.report.unsavedWindows.length >= 1);
  assert.ok(
    dirtyBg.report.unsavedWindows.some(
      (w) => w.title === '*Draft Report - Unsaved' && w.reason === 'dirty-title-indicator'
    ),
    `Expected structured unsavedWindows diagnostic entry, got: ${JSON.stringify(dirtyBg.report.unsavedWindows)}`
  );
  assert.match(dirtyBg.report.summary, /\*Draft Report - Unsaved/);
  assert.ok(typeof dirtyBg.report.timestamp === 'string' && dirtyBg.report.timestamp.length > 10);

  summary.backgroundDesktopHardening = {
    emptyElapsedMs: emptyBg.report.elapsedWaitMs,
    emptyWallMs: emptyBg.wallElapsedMs,
    cleanElapsedMs: cleanBg.report.elapsedWaitMs,
    dirtyElapsedMs: dirtyBg.report.elapsedWaitMs,
    dirtyBudgetMs: dirtyBg.report.waitBudgetMs,
    dirtyUnsavedCount: dirtyBg.report.unsavedWindows.length,
  };

  // ===========================================================================
  // 6. R3-09: PS5.1 resistance to poisoned PowerShell 7 PSModulePath
  // ===========================================================================
  const fakePs7Base = path.join(tempRoot, 'fake-ps7');
  const fakePs7Modules = path.join(fakePs7Base, 'PowerShell', '7', 'Modules');
  const fakeUserPs7Modules = path.join(fakePs7Base, 'Documents', 'PowerShell', 'Modules');
  const poisonedSecDir = path.join(fakePs7Modules, 'Microsoft.PowerShell.Security', '7.0.0.0');
  await mkdir(poisonedSecDir, { recursive: true });
  await mkdir(fakeUserPs7Modules, { recursive: true });
  // Simulate an incompatible PowerShell 7 (.NET 8) Microsoft.PowerShell.Security module that breaks PS5.1 Get-Acl.
  await writeFile(
    path.join(poisonedSecDir, 'Microsoft.PowerShell.Security.psd1'),
    `@{
  ModuleVersion = '7.0.0.0'
  PowerShellVersion = '7.0'
  RootModule = 'Microsoft.PowerShell.Security.psm1'
  CmdletsToExport = @('Get-Acl', 'Set-Acl')
}
`,
    'utf8'
  );
  await writeFile(
    path.join(poisonedSecDir, 'Microsoft.PowerShell.Security.psm1'),
    `throw 'Simulated PowerShell 7 Core-only Microsoft.PowerShell.Security failure under PS5.1'\n`,
    'utf8'
  );

  const systemModules = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');
  const poisonedModulePath = `${fakePs7Modules};${fakeUserPs7Modules};${systemModules}`;
  const aclTarget = path.join(tempRoot, 'r309-acl-probe');
  await mkdir(aclTarget, { recursive: true });

  // Negative control: raw unsanitized PS5.1 with poisoned PS7 PSModulePath fails to load Get-Acl!
  const negAcl = spawnSync(
    ps,
    [
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-Command',
      '$ErrorActionPreference="Stop"; (Get-Acl -LiteralPath $env:WCU_ACL_TARGET).Path',
    ],
    {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 15000,
      env: { ...process.env, PSModulePath: poisonedModulePath, WCU_ACL_TARGET: aclTarget },
    }
  );
  assert.notEqual(
    negAcl.status,
    0,
    'Negative control: unsanitized PS5.1 with poisoned PS7 Microsoft.PowerShell.Security must fail Get-Acl'
  );

  // Positive control: sanitized PS5.1 env strips PS7 paths and succeeds Get-Acl cleanly!
  const cleanEnv = sanitizePs51Env({ ...process.env, PSModulePath: poisonedModulePath }, { WCU_ACL_TARGET: aclTarget });
  assert.doesNotMatch(cleanEnv.PSModulePath, /\\PowerShell\\7/i);
  assert.doesNotMatch(cleanEnv.PSModulePath, /Documents\\PowerShell\\Modules/i);
  const posAcl = spawnSync(
    ps,
    [
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-Command',
      '$ErrorActionPreference="Stop"; (Get-Acl -LiteralPath $env:WCU_ACL_TARGET).Path',
    ],
    {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 15000,
      env: cleanEnv,
    }
  );
  assert.equal(posAcl.status, 0, `Sanitized PS5.1 Get-Acl must succeed, stderr=${posAcl.stderr}`);

  summary.r309PsModulePathSanitization = {
    negativeControlFailedAsExpected: negAcl.status !== 0,
    positiveControlSucceeded: posAcl.status === 0,
  };

  summary.passed = true;
  console.log(JSON.stringify(summary, null, 2));
} finally {
  await rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
}
