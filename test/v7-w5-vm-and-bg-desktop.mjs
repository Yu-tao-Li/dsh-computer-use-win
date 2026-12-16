// W5-13 hardening tests: Hyper-V guest lock detection & 1 MB chunking,
// WSB 24H2 Store stale cleanup & cold-boot stage progress,
// Background desktop zero-flash & gentle shutdown inspection metadata,
// and VM backend Doctor Layer 1 diagnostic metadata.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import {
  buildVmDiagnostics,
  hasVmCredential,
  hypervBackend,
  matchTrustedHosts,
  probeVmForDoctor,
  virtualBoxBackend,
  vmCredentialKey,
  winrmBackend,
  wsbBackend,
} from '../mcp/vm-backends.mjs';

if (process.platform !== 'win32') {
  throw new Error('W5-13 VM & Background Desktop tests require Windows.');
}

const repo = path.resolve(import.meta.dirname, '..');
const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-v7-w5-vm-bg-'));

function runPsScript(scriptPath, env = process.env) {
  return execFileSync(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
    cwd: repo,
    env,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 60000,
  });
}

try {
  // ---------------------------------------------------------------------------
  // 1. UTF-8 BOM + valid UTF-8 + PowerShell AST parse check on all 4 .ps1 files
  // ---------------------------------------------------------------------------
  const psFiles = [
    'scripts/background-desktop.ps1',
    'scripts/wsb-desktop.ps1',
    'scripts/hyperv-desktop.ps1',
    'scripts/virtualbox-guest.ps1',
  ];
  for (const rel of psFiles) {
    const buf = await readFile(path.join(repo, rel));
    assert.deepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], `${rel} must keep UTF-8 BOM for Windows PowerShell 5.1`);
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
  }
  const astCheckFile = path.join(tempRoot, 'ast-check.ps1');
  await writeFile(astCheckFile, [
    '$ErrorActionPreference = "Stop"',
    `foreach ($rel in @(${psFiles.map(f => `'${f}'`).join(',')})) {`,
    `  $p = Join-Path '${repo}' $rel`,
    '  $t = $null; $e = $null',
    '  [void][System.Management.Automation.Language.Parser]::ParseFile($p, [ref]$t, [ref]$e)',
    '  if ($e.Count -gt 0) { throw ("AST errors in " + $rel + ": " + ($e | Out-String)) }',
    '}',
    'Write-Output "AST_OK"',
  ].join('\n'), 'utf8');
  assert.match(runPsScript(astCheckFile), /AST_OK/);

  // ---------------------------------------------------------------------------
  // 2. Hyper-V guest lock detection (WTSSessionInfoEx + LogonUI.exe) & 1 MB chunking
  // ---------------------------------------------------------------------------
  const largePayloadPath = path.join(tempRoot, 'large-out.ndjson');
  // 2.4 MB deterministic payload simulating large inline PNG JSON frames.
  const largeBytes = Buffer.alloc(2_516_582);
  for (let i = 0; i < largeBytes.length; i++) largeBytes[i] = (i * 31 + 17) & 0xff;
  await writeFile(largePayloadPath, largeBytes);
  const expectedSha = createHash('sha256').update(largeBytes).digest('hex');

  const hypervTestPs = path.join(tempRoot, 'hyperv-lock-and-chunk.ps1');
  await writeFile(hypervTestPs, String.raw`
$ErrorActionPreference = 'Stop'
$relayPath = Join-Path $env:WCU_TEST_REPO 'scripts\hyperv-desktop.ps1'
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($relayPath, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }

foreach ($fnName in @('Get-RelayChunkSize', 'Read-RelayOutputChunk', 'Test-WinRmTrustedHostMatch', 'Format-TaskSchedulerResult')) {
  $fnAst = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $fnName }, $true)
  if (-not $fnAst) { throw "Missing function $fnName" }
  . ([scriptblock]::Create($fnAst.Extent.Text))
}
$ctxAst = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -eq '$guestContext' }, $true)
. ([scriptblock]::Create($ctxAst.Extent.Text))

# 2a. Guest lock detection via LogonUI.exe & WTSSessionInfoEx
& {
  function Get-Process {
    [CmdletBinding()]
    param([string]$Name)
    if ($Name -eq 'explorer') {
      [pscustomobject]@{ Id = $PID; SessionId = 84; ProcessName = 'explorer' }
    } elseif ($Name -eq 'LogonUI') {
      [pscustomobject]@{ Id = 99999; SessionId = 84; ProcessName = 'LogonUI' }
    }
  }
  $res = & $guestContext
  if ($res.missing -ne 'WCU_HYPERV_DESKTOP_LOCKED' -or $res.guestLocked -ne $true -or $res.lockSource -ne 'logonui') {
    throw ("Expected LogonUI lock detection, got: " + ($res | ConvertTo-Json -Compress))
  }
  if ($res.message -notlike 'WCU_HYPERV_DESKTOP_LOCKED:*') {
    throw "Lock message must start with WCU_HYPERV_DESKTOP_LOCKED:"
  }
}

& {
  function Get-Process {
    [CmdletBinding()]
    param([string]$Name)
    if ($Name -eq 'explorer') {
      [pscustomobject]@{ Id = $PID; SessionId = 84; ProcessName = 'explorer' }
    }
  }
  function Get-WcuTestSessionLockState([int]$sid) { return 'locked' }
  $res = & $guestContext
  if ($res.missing -ne 'WCU_HYPERV_DESKTOP_LOCKED' -or $res.guestLocked -ne $true -or $res.lockSource -ne 'wts') {
    throw ("Expected WTS lock detection, got: " + ($res | ConvertTo-Json -Compress))
  }
}

& {
  function Get-Process {
    [CmdletBinding()]
    param([string]$Name)
    if ($Name -eq 'explorer') {
      [pscustomobject]@{ Id = $PID; SessionId = 84; ProcessName = 'explorer' }
    } elseif ($Name -eq 'LogonUI') {
      [pscustomobject]@{ Id = 99999; SessionId = 84; ProcessName = 'LogonUI' }
    }
  }
  function Get-WcuTestSessionLockState([int]$sid) { return 'locked' }
  $res = & $guestContext
  if ($res.missing -ne 'WCU_HYPERV_DESKTOP_LOCKED' -or $res.lockSource -ne 'wts+logonui') {
    throw ("Expected combined wts+logonui lock detection, got: " + ($res | ConvertTo-Json -Compress))
  }
}

& {
  function Get-Process {
    [CmdletBinding()]
    param([string]$Name)
    if ($Name -eq 'explorer') {
      [pscustomobject]@{ Id = $PID; SessionId = 84; ProcessName = 'explorer' }
    }
  }
  function Get-WcuTestSessionLockState([int]$sid) { return 'unlocked' }
  $res = & $guestContext
  if ($null -ne $res.missing -or $res.guestLocked -ne $false) {
    throw ("Expected unlocked guest readiness pass, got: " + ($res | ConvertTo-Json -Compress))
  }
}

# Real Win32 WTSSessionInfoEx API + InterpretSessionFlags matrix
$currentSid = (Get-Process -Id $PID).SessionId
$liveWts = [WcuGuestSessionState]::GetSessionLockState($currentSid)
if ($liveWts -notin @('unlocked', 'unknown')) {
  throw "Unexpected live WTSSessionInfoEx state for active interactive session: $liveWts"
}
if ([WcuGuestSessionState]::GetSessionLockState(999999) -ne 'unknown') {
  throw 'Non-existent session must return unknown'
}
if ([WcuGuestSessionState]::InterpretSessionFlags(1, 0, 10, 0) -ne 'locked') { throw 'Win10/11 flag 0 must be locked' }
if ([WcuGuestSessionState]::InterpretSessionFlags(1, 1, 10, 0) -ne 'unlocked') { throw 'Win10/11 flag 1 must be unlocked' }
if ([WcuGuestSessionState]::InterpretSessionFlags(1, -1, 10, 0) -ne 'unknown') { throw 'Flag -1 must be unknown' }
if ([WcuGuestSessionState]::InterpretSessionFlags(1, 1, 6, 1) -ne 'locked') { throw 'Win7 reversed flag 1 must be locked' }
if ([WcuGuestSessionState]::InterpretSessionFlags(1, 0, 6, 1) -ne 'unlocked') { throw 'Win7 reversed flag 0 must be unlocked' }
if ([WcuGuestSessionState]::InterpretSessionFlags(2, 0, 10, 0) -ne 'unknown') { throw 'Non-level-1 WTSINFOEX must be unknown' }

# Configure mode preserves WCU_HYPERV_DESKTOP_LOCKED in JSON output
& {
  $origDsh = $env:DSH_HOME
  try {
    $env:DSH_HOME = Join-Path $env:WCU_TEST_TEMP 'cfg-dsh'
    $sec = [Security.SecureString]::new(); $sec.AppendChar('p'); $sec.MakeReadOnly()
    $cred = [pscredential]::new('GuestUser', $sec)
    function Get-Credential { param($Message) return $cred }
    function New-PSSessionOption { param($OpenTimeout, $OperationTimeout) @{} }
    function New-PSSession { param($ComputerName, $Port, $Credential, $Authentication, $SessionOption) @{ fake = $true } }
    function Invoke-Command {
      [CmdletBinding()]
      param($Session, $ScriptBlock)
      return @{ missing = 'WCU_HYPERV_DESKTOP_LOCKED'; guestLocked = $true }
    }
    function Remove-PSSession { param($Session) }
    $origOut = [Console]::Out
    $writer = [IO.StringWriter]::new()
    try {
      [Console]::SetOut($writer)
      & $relayPath -Mode Configure -Backend WinRM -Target '192.168.56.10:5985'
    } finally {
      [Console]::SetOut($origOut)
    }
    $cfgJson = $writer.ToString().Trim()
    $cfg = $cfgJson | ConvertFrom-Json
    if (-not $cfg.ok -or $cfg.missing -ne 'WCU_HYPERV_DESKTOP_LOCKED' -or $cfg.guestLocked -ne $true) {
      throw ("Configure must report WCU_HYPERV_DESKTOP_LOCKED and guestLocked=true, got: " + $cfgJson)
    }
  } finally {
    if ($null -eq $origDsh) { Remove-Item Env:DSH_HOME -ErrorAction SilentlyContinue } else { $env:DSH_HOME = $origDsh }
  }
}

# 2b. 1 MB chunking speedup & backward-compatible 128 KB chunk reading
Remove-Item Env:WCU_VM_RELAY_CHUNK_BYTES -ErrorAction SilentlyContinue
if ((Get-RelayChunkSize) -ne 1048576) { throw 'Default relay chunk size must be 1 MB (1048576)' }
if ((Get-RelayChunkSize 131072) -ne 131072) { throw 'Explicit 128 KB chunk size must remain supported' }

function Invoke-ChunkReadAll([string]$FilePath, [int]$ChunkSize) {
  $ms = [IO.MemoryStream]::new()
  $offset = 0L
  $rounds = 0
  try {
    while ($true) {
      $frame = Read-RelayOutputChunk -Path $FilePath -Offset $offset -ChunkSize $ChunkSize
      $rounds++
      if ($frame.bytes) {
        $raw = [Convert]::FromBase64String($frame.bytes)
        $ms.Write($raw, 0, $raw.Length)
      }
      $offset = [long]$frame.next
      if (-not $frame.hasMore) { break }
      if ($rounds -gt 200) { throw 'Too many chunk rounds' }
    }
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
      $hash = [BitConverter]::ToString($sha.ComputeHash($ms.ToArray())).Replace('-', '').ToLowerInvariant()
    } finally { $sha.Dispose() }
    return @{ rounds = $rounds; bytes = $ms.Length; sha256 = $hash }
  } finally { $ms.Dispose() }
}

$fast = Invoke-ChunkReadAll $env:WCU_TEST_LARGE_FILE 1048576
$compat = Invoke-ChunkReadAll $env:WCU_TEST_LARGE_FILE 131072
if ($fast.rounds -ne 3 -or $fast.sha256 -ne $env:WCU_TEST_EXPECTED_SHA) {
  throw ("1 MB chunk transfer mismatch: " + ($fast | ConvertTo-Json -Compress))
}
if ($compat.rounds -ne 20 -or $compat.sha256 -ne $env:WCU_TEST_EXPECTED_SHA) {
  throw ("128 KB backward-compat transfer mismatch: " + ($compat | ConvertTo-Json -Compress))
}

# 2c. WinRM TrustedHosts matcher & Task Scheduler HRESULT formatting
if ((Test-WinRmTrustedHostMatch '*' '192.168.56.10:5985') -ne $true) { throw 'Wildcard * must match' }
if ((Test-WinRmTrustedHostMatch '192.168.56.*,vm-01' '192.168.56.25:5985') -ne $true) { throw 'Subnet wildcard must match' }
if ((Test-WinRmTrustedHostMatch '192.168.56.*,vm-01' '10.0.0.5') -ne $false) { throw 'Unlisted IP must not match' }
if ($null -ne (Test-WinRmTrustedHostMatch '*' '')) { throw 'Empty target must return null' }
if ((Format-TaskSchedulerResult 267009) -notmatch 'still starting') { throw '267009 hint missing' }

Write-Output ([ordered]@{
  passed = $true
  liveWts = $liveWts
  fastRounds = $fast.rounds
  compatRounds = $compat.rounds
} | ConvertTo-Json -Compress)
`, 'utf8');

  const hypervOut = JSON.parse(runPsScript(hypervTestPs, {
    ...process.env,
    WCU_TEST_REPO: repo,
    WCU_TEST_TEMP: tempRoot,
    WCU_TEST_LARGE_FILE: largePayloadPath,
    WCU_TEST_EXPECTED_SHA: expectedSha,
  }).trim().split(/\r?\n/).at(-1));
  assert.equal(hypervOut.passed, true);
  assert.equal(hypervOut.fastRounds, 3);
  assert.equal(hypervOut.compatRounds, 20);

  // Verify default 1 MB chunk size is used in both relay scripts (no 131072 buffer left)
  const hypervSrc = await readFile(path.join(repo, 'scripts/hyperv-desktop.ps1'), 'utf8');
  const wsbSrc = await readFile(path.join(repo, 'scripts/wsb-desktop.ps1'), 'utf8');
  assert.doesNotMatch(hypervSrc, /New-Object\s+byte\[\]\s+131072/);
  assert.doesNotMatch(wsbSrc, /New-Object\s+byte\[\]\s+131072/);
  assert.match(hypervSrc, /1048576/);
  assert.match(wsbSrc, /1048576/);

  // ---------------------------------------------------------------------------
  // 3. WSB 24H2 Store stale cleanup + cold-boot stage progress + Probe error safety
  // ---------------------------------------------------------------------------
  const wsbTestPs = path.join(tempRoot, 'wsb-24h2-hardening.ps1');
  const wsbProgressFile = path.join(tempRoot, 'wsb-progress-test.json');
  await writeFile(wsbTestPs, String.raw`
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $utf8
$wsbPath = Join-Path $env:WCU_TEST_REPO 'scripts\wsb-desktop.ps1'
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($wsbPath, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }

foreach ($fnName in @('Get-GuestLeaseState', 'Find-StaleWsbProcess', 'Get-WsbProbeState', 'Save-WsbActiveInstance', 'Clear-WsbActiveInstance', 'New-WsbBootStageRecord', 'Write-WsbBootStage', 'Get-WsbRelayChunkSize')) {
  $fnAst = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $fnName }, $true)
  if (-not $fnAst) { throw "Missing function $fnName in wsb-desktop.ps1" }
  . ([scriptblock]::Create($fnAst.Extent.Text))
}

if ((Get-WsbRelayChunkSize) -ne 1048576) { throw 'WSB default relay chunk size must be 1 MB' }

$wsbTemp = Join-Path $env:WCU_TEST_TEMP 'wsb-24h2-stage'
[void][IO.Directory]::CreateDirectory($wsbTemp)

function New-FakeStage([string]$Name, [bool]$Expired, [string]$StoreId = '') {
  $stage = Join-Path $wsbTemp $Name
  $relay = Join-Path $stage 'relay'
  [void][IO.Directory]::CreateDirectory($relay)
  $cfg = Join-Path $stage 'wincu.wsb'
  [IO.File]::WriteAllText($cfg, '<Configuration/>', $utf8)
  [IO.File]::WriteAllText((Join-Path $relay 'worker.json'), '{}', $utf8)
  $lease = Join-Path $relay 'lease'
  [IO.File]::WriteAllText($lease, '1', $utf8)
  if ($Expired) { [IO.File]::SetLastWriteTimeUtc($lease, [DateTime]::UtcNow.AddSeconds(-90)) }
  if ($StoreId) {
    Save-WsbActiveInstance -InstanceId $StoreId -StageRoot $stage -LeasePath $lease
  }
  return @{ stage = $stage; config = $cfg; lease = $lease }
}

$legacyExpired = New-FakeStage ('wcu-wsb-' + [Guid]::NewGuid().ToString('N')) $true
$legacyActive = New-FakeStage ('wcu-wsb-' + [Guid]::NewGuid().ToString('N')) $false
$legacyForeign = New-FakeStage 'user-manual-sandbox' $true

$storeExpiredProcId = [Guid]::NewGuid().ToString()
$storeExpiredProc = New-FakeStage ('wcu-wsb-' + [Guid]::NewGuid().ToString('N')) $true $storeExpiredProcId

$storeExpiredSvcId = [Guid]::NewGuid().ToString()
$storeExpiredSvcStage = Join-Path $wsbTemp ('wcu-wsb-' + [Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory((Join-Path $storeExpiredSvcStage 'relay'))
$storeExpiredSvcLease = Join-Path (Join-Path $storeExpiredSvcStage 'relay') 'lease'
[IO.File]::WriteAllText($storeExpiredSvcLease, '1', $utf8)
[IO.File]::SetLastWriteTimeUtc($storeExpiredSvcLease, [DateTime]::UtcNow.AddSeconds(-120))
$registryPath = Join-Path $env:WCU_TEST_TEMP 'wsb-active.json'
Save-WsbActiveInstance -InstanceId $storeExpiredSvcId -StageRoot $storeExpiredSvcStage -LeasePath $storeExpiredSvcLease -RegistryPath $registryPath

$storeActiveId = [Guid]::NewGuid().ToString()
$null = New-FakeStage ('wcu-wsb-' + [Guid]::NewGuid().ToString('N')) $false $storeActiveId
$userStoreId = [Guid]::NewGuid().ToString()

$processes = @(
  [pscustomobject]@{ Name = 'WindowsSandbox.exe'; ProcessId = 1001; CommandLine = ('WindowsSandbox.exe "' + $legacyExpired.config + '"'); Tag = 'legacy-expired' },
  [pscustomobject]@{ Name = 'WindowsSandbox.exe'; ProcessId = 1002; CommandLine = ('WindowsSandbox.exe "' + $legacyActive.config + '"'); Tag = 'legacy-active' },
  [pscustomobject]@{ Name = 'WindowsSandbox.exe'; ProcessId = 1003; CommandLine = ('WindowsSandbox.exe "' + $legacyForeign.config + '"'); Tag = 'legacy-foreign' },
  [pscustomobject]@{ Name = 'wsb.exe'; ProcessId = 2001; CommandLine = ('wsb.exe connect --id ' + $storeExpiredProcId + ' --raw'); Tag = 'store-expired-proc' },
  [pscustomobject]@{ Name = 'wsb.exe'; ProcessId = 2002; CommandLine = ('wsb.exe connect --id ' + $storeActiveId + ' --raw'); Tag = 'store-active-proc' },
  [pscustomobject]@{ Name = 'wsb.exe'; ProcessId = 2003; CommandLine = ('wsb.exe connect --id ' + $userStoreId + ' --raw'); Tag = 'store-user-proc' }
)
$storeIds = @($storeExpiredProcId, $storeExpiredSvcId, $storeActiveId, $userStoreId)

$stale = @(Find-StaleWsbProcess $processes $wsbTemp $storeIds $registryPath)
if ($stale.Count -ne 3) {
  throw ("Expected exactly 3 stale items (1 legacy + 1 store-process + 1 store-instance), got $($stale.Count): " + ($stale | ConvertTo-Json -Compress))
}
$hasLegacy = @($stale | Where-Object { $_.Name -eq 'WindowsSandbox.exe' -and $_.ProcessId -eq 1001 }).Count -eq 1
$hasStoreProc = @($stale | Where-Object { $_.Kind -eq 'store-process' -and $_.InstanceId -ieq $storeExpiredProcId -and $_.ProcessId -eq 2001 }).Count -eq 1
$hasStoreSvc = @($stale | Where-Object { $_.Kind -eq 'store-instance' -and $_.InstanceId -ieq $storeExpiredSvcId -and $null -eq $_.ProcessId }).Count -eq 1
if (-not ($hasLegacy -and $hasStoreProc -and $hasStoreSvc)) {
  throw ("Unexpected stale breakdown: " + ($stale | ConvertTo-Json -Compress))
}

# Clear-WsbActiveInstance must only clear matching instanceId
Clear-WsbActiveInstance -InstanceId $userStoreId -RegistryPath $registryPath
if (-not [IO.File]::Exists($registryPath)) { throw 'Non-matching Clear-WsbActiveInstance must not delete registry' }
Clear-WsbActiveInstance -InstanceId $storeExpiredSvcId -RegistryPath $registryPath
if ([IO.File]::Exists($registryPath)) { throw 'Matching Clear-WsbActiveInstance must delete registry' }

# Cold-boot 3-stage progress recording
$progressFile = Join-Path $env:WCU_TEST_TEMP 'wsb-progress-test.json'
$history = [Collections.Generic.List[object]]::new()
$startedAt = [DateTime]::UtcNow.AddMilliseconds(-150)
[void](Write-WsbBootStage -Phase 'launching_sandbox' -History $history -StartedAt $startedAt -Detail 'Starting sandbox' -ModeKind 'store-24h2' -Targets @($progressFile))
[void](Write-WsbBootStage -Phase 'waiting_guest_ready' -History $history -StartedAt $startedAt -Detail 'Waiting for guest' -ModeKind 'store-24h2' -Targets @($progressFile))
$snap = Write-WsbBootStage -Phase 'handshake_complete' -History $history -StartedAt $startedAt -Detail 'Guest ready' -ModeKind 'store-24h2' -Targets @($progressFile)
$persisted = [IO.File]::ReadAllText($progressFile, $utf8) | ConvertFrom-Json
if ($persisted.phase -ne 'handshake_complete' -or $persisted.step -ne 3 -or $persisted.stages.Count -ne 3) {
  throw ("Unexpected WSB progress payload: " + ($persisted | ConvertTo-Json -Compress))
}
if ($persisted.stages[0].phase -ne 'launching_sandbox' -or $persisted.stages[1].phase -ne 'waiting_guest_ready' -or $persisted.stages[2].phase -ne 'handshake_complete') {
  throw 'Cold-boot stage order mismatch'
}

# Probe resilience when wsb.exe list --raw fails
& {
  function Get-WsbEdition { return 'Professional' }
  function Get-WsbExecutable { return 'C:\Windows\System32\WindowsSandbox.exe' }
  function Get-WsbHostNode { return @{ path = 'C:\Program Files\nodejs\node.exe'; version = 'v22.12.0'; major = 22 } }
  function Get-WsbLegacyProcesses { return @() }
  function Get-WsbCli { return 'C:\Users\Test\AppData\Local\Microsoft\WindowsApps\wsb.exe' }
  function Get-WsbInstanceIds { throw 'WCU_WSB_UNAVAILABLE: simulated wsb service failure' }
  $probe = Get-WsbProbeState
  if ($probe.available -ne $false -or $probe.reason -ne 'wsb-service-error' -or $probe.missing -ne 'WCU_WSB_UNAVAILABLE' -or -not $probe.details.cliError) {
    throw ("Probe must handle wsb.exe failure gracefully, got: " + ($probe | ConvertTo-Json -Compress))
  }
}

Write-Output ([ordered]@{
  passed = $true
  staleCount = $stale.Count
  stageLabels = @($persisted.stages | ForEach-Object { $_.label })
} | ConvertTo-Json -Compress)
`, 'utf8');

  const wsbOut = JSON.parse(runPsScript(wsbTestPs, {
    ...process.env,
    WCU_TEST_REPO: repo,
    WCU_TEST_TEMP: tempRoot,
  }).trim().split(/\r?\n/).at(-1));
  assert.equal(wsbOut.passed, true);
  assert.equal(wsbOut.staleCount, 3);
  assert.deepEqual(wsbOut.stageLabels, ['启动沙盒', '等待客机就绪', '握手完成']);
  const wsbPersistedFromDisk = JSON.parse(await readFile(wsbProgressFile, 'utf8'));
  assert.deepEqual(wsbPersistedFromDisk.stages.map(s => s.label), ['启动沙盒', '等待客机就绪', '握手完成']);
  assert.deepEqual(wsbPersistedFromDisk.stages.map(s => s.phase), ['launching_sandbox', 'waiting_guest_ready', 'handshake_complete']);
  assert.match(wsbSrc, /CreateNoWindow\s*=\s*\$true/);
  assert.doesNotMatch(wsbSrc, /Start-Process\s+-FilePath\s+\$Cli/);

  // ---------------------------------------------------------------------------
  // 4. Background desktop zero-flash + gentle pre-exit inspection & unsaved hints
  // ---------------------------------------------------------------------------
  const bgSrc = await readFile(path.join(repo, 'scripts/background-desktop.ps1'), 'utf8');
  assert.match(bgSrc, /CREATE_NO_WINDOW\s*=\s*0x08000000/);
  assert.match(bgSrc, /STARTF_USESHOWWINDOW/);
  assert.match(bgSrc, /Show\s*=\s*SW_HIDE/);
  assert.doesNotMatch(bgSrc, /-WindowStyle\s+Hidden\s+-Sta/, 'Redirected-stdin PowerShell 5.1 backend must avoid -WindowStyle Hidden deadlock and rely on CREATE_NO_WINDOW');

  const fixtureCs = path.join(tempRoot, 'BgFixture.cs');
  const fixtureExe = path.join(tempRoot, 'bg-fixture.exe');
  await writeFile(fixtureCs, String.raw`
using System;
using System.IO;
using System.Windows.Forms;
static class BgFixture {
  [STAThread] public static void Main(string[] args) {
    string mode = args.Length > 0 ? args[0] : "clean";
    string readyFile = args.Length > 1 ? args[1] : "";
    var form = new Form {
      Text = mode == "dirty" ? "*Untitled Draft - Unsaved" : "Clean Background Tool",
      Width = 420,
      Height = 240,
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
`, 'utf8');
  execFileSync(
    ps,
    [
      '-NoProfile', '-NonInteractive', '-Command',
      'Add-Type -Path $env:WCU_SRC -OutputAssembly $env:WCU_OUT -OutputType WindowsApplication -ReferencedAssemblies System.Windows.Forms',
    ],
    { windowsHide: true, env: { ...process.env, WCU_SRC: fixtureCs, WCU_OUT: fixtureExe } },
  );

  async function exerciseBackgroundDesktop(mode) {
    const desktopName = 'Wincu-' + createHash('md5').update(`${mode}-${Date.now()}-${Math.random()}`).digest('hex');
    const reportPath = path.join(tempRoot, `bg-shutdown-${mode}.json`);
    const readyFile = path.join(tempRoot, `bg-fixture-${mode}.pid`);
    const bgScript = path.join(repo, 'scripts/background-desktop.ps1');

    const owner = spawn(
      ps,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', bgScript, '-DesktopName', desktopName, '-Own'],
      {
        windowsHide: true,
        env: {
          ...process.env,
          WCU_BG_SHUTDOWN_REPORT_FILE: reportPath,
          WCU_BG_GENTLE_CLOSE_MS: '250',
        },
      },
    );
    const ownerLines = createInterface({ input: owner.stdout });
    const ownerClosed = once(owner, 'close');
    let fixtureWorker;
    let fixturePid = 0;
    try {
      const [firstLine] = await once(ownerLines, 'line', { signal: AbortSignal.timeout(15000) });
      assert.equal(firstLine, desktopName);

      // Launch fixture onto the hidden desktop inside its JobObject using background-desktop.ps1
      const launcherJs = path.join(tempRoot, `launch-${mode}.mjs`);
      await writeFile(launcherJs, `
import { spawn } from 'node:child_process';
const child = spawn(${JSON.stringify(fixtureExe)}, [${JSON.stringify(mode)}, ${JSON.stringify(readyFile)}], { stdio: 'ignore' });
child.on('exit', code => process.exit(code ?? 0));
`, 'utf8');
      fixtureWorker = spawn(
        ps,
        [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', bgScript,
          '-DesktopName', desktopName,
          '-Executable', process.execPath,
          '-EntryPath', launcherJs,
        ],
        { windowsHide: true },
      );

      // Wait for the hidden window to appear and write its PID
      const waitEnd = Date.now() + 10000;
      while (Date.now() < waitEnd) {
        try {
          const text = (await readFile(readyFile, 'utf8')).trim();
          if (/^\d+$/.test(text)) { fixturePid = Number(text); break; }
        } catch {}
        await delay(50);
      }
      assert.ok(fixturePid > 0, `Hidden desktop ${mode} fixture did not start`);

      // Inspect via Owner stdin INSPECT command
      const inspectLinePromise = once(ownerLines, 'line', { signal: AbortSignal.timeout(5000) });
      owner.stdin.write('INSPECT\n');
      const [ownerInspectLine] = await inspectLinePromise;
      const ownerInspect = JSON.parse(ownerInspectLine);
      assert.equal(ownerInspect.desktop, desktopName);
      assert.equal(ownerInspect.hasVisibleWindows, true);

      // Inspect hidden desktop live via standalone -Inspect parameter set
      const inspectRaw = execFileSync(
        ps,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', bgScript, '-DesktopName', desktopName, '-Inspect'],
        { windowsHide: true, encoding: 'utf8', timeout: 15000 },
      ).trim().split(/\r?\n/).at(-1);
      const liveInspect = JSON.parse(inspectRaw);
      assert.equal(liveInspect.desktop, desktopName);
      assert.equal(liveInspect.hasVisibleWindows, true);
      assert.ok(liveInspect.windowCount >= 1);

      // Close owner stdin -> must run gentle notification & exit quickly (< 2500 ms)
      const t0 = Date.now();
      owner.stdin.end();
      const [exitCode] = await Promise.race([
        ownerClosed,
        delay(3000).then(() => { throw new Error(`Owner (${mode}) did not exit within 3s contract`); }),
      ]);
      const elapsedMs = Date.now() - t0;
      assert.equal(exitCode, 0);
      assert.ok(elapsedMs < 2500, `Owner (${mode}) took too long to exit: ${elapsedMs}ms`);

      // Verify JobObject still guaranteed cleanup even if WM_CLOSE was vetoed
      let stillAlive = false;
      try { process.kill(fixturePid, 0); stillAlive = true; } catch (err) { assert.equal(err.code, 'ESRCH'); }
      assert.equal(stillAlive, false, `Hidden fixture process (${mode}) must be terminated after desktop closes`);

      const shutdownReport = JSON.parse(await readFile(reportPath, 'utf8'));
      return { liveInspect, shutdownReport, elapsedMs };
    } finally {
      ownerLines.close();
      if (fixtureWorker && fixtureWorker.exitCode === null) {
        try { fixtureWorker.kill(); } catch {}
      }
      if (owner.exitCode === null) {
        try { owner.kill(); } catch {}
      }
    }
  }

  const dirtyRes = await exerciseBackgroundDesktop('dirty');
  assert.equal(dirtyRes.liveInspect.mayHaveUnsavedChanges, true);
  assert.ok(dirtyRes.liveInspect.unsavedWindowCount >= 1);
  assert.ok(dirtyRes.liveInspect.windows.some(w => w.unsavedHint === true && w.unsavedReason === 'dirty-title-indicator'));
  assert.equal(dirtyRes.shutdownReport.gentleCloseAttempted, true);
  assert.equal(dirtyRes.shutdownReport.stillOpenAfterGentleClose, true);
  assert.equal(dirtyRes.shutdownReport.mayHaveUnsavedChanges, true);

  const cleanRes = await exerciseBackgroundDesktop('clean');
  assert.equal(cleanRes.liveInspect.mayHaveUnsavedChanges, false);
  assert.equal(cleanRes.shutdownReport.gentleCloseAttempted, true);
  assert.equal(cleanRes.shutdownReport.stillOpenAfterGentleClose, false);
  assert.ok(cleanRes.shutdownReport.closedWindowCount >= 1);

  // ---------------------------------------------------------------------------
  // 5. VirtualBox Guest Additions probe helpers (virtualbox-guest.ps1)
  // ---------------------------------------------------------------------------
  const vboxDiagPs = path.join(tempRoot, 'vbox-diag.ps1');
  await writeFile(vboxDiagPs, String.raw`
$ErrorActionPreference = 'Stop'
. (Join-Path $env:WCU_TEST_REPO 'scripts\virtualbox-guest.ps1')

$idReady = '11111111-1111-4111-8111-111111111111'
$idOff = '22222222-2222-4222-8222-222222222222'
$idNoGa = '33333333-3333-4333-8333-333333333333'

$mReady = [pscustomobject]@{ Id = $idReady; Name = 'Win11-Ready'; Accessible = $true; State = 6 }
$mReady | Add-Member ScriptMethod GetGuestPropertyValue {
  param($k)
  if ($k -eq '/VirtualBox/GuestAdd/Version') { return '7.2.4' }
  if ($k -eq '/VirtualBox/GuestAdd/Revision') { return '166000' }
  if ($k -eq '/VirtualBox/GuestInfo/OS/NoLoggedInUsers') { return 'false' }
  return ''
}

$mOff = [pscustomobject]@{ Id = $idOff; Name = 'Win11-Off'; Accessible = $true; State = 1 }
$mNoGa = [pscustomobject]@{ Id = $idNoGa; Name = 'Win11-NoGA'; Accessible = $true; State = 6 }
$mNoGa | Add-Member ScriptMethod GetGuestPropertyValue { param($k) return '' }

# Direct helper checks
$gaReady = Get-VBoxMachineGuestAdditions $mReady $null
if ($gaReady.status -ne 'detected-property' -or -not $gaReady.ready -or $gaReady.version -ne '7.2.4' -or $gaReady.noLoggedInUsers -ne $false) {
  throw ("Unexpected ready GA probe: " + ($gaReady | ConvertTo-Json -Compress))
}
$gaOff = Get-VBoxMachineGuestAdditions $mOff $null
if ($gaOff.status -ne 'vm-not-running' -or $gaOff.ready) {
  throw ("Unexpected off GA probe: " + ($gaOff | ConvertTo-Json -Compress))
}
$gaMissing = Get-VBoxMachineGuestAdditions $mNoGa $null
if ($gaMissing.status -ne 'missing' -or $gaMissing.ready) {
  throw ("Unexpected missing GA probe: " + ($gaMissing | ConvertTo-Json -Compress))
}

$fakeMgr = [pscustomobject]@{ Machines = @($mReady, $mOff, $mNoGa) }
$machines = @(Get-VBoxMachines $fakeMgr)
if ($machines.Count -ne 3) { throw 'Expected 3 machines' }

$sumAll = Get-VBoxGuestAdditionsSummary $machines ''
if ($sumAll.status -ne 'ready' -or -not $sumAll.ready -or $sumAll.runningMachines -ne 2 -or $sumAll.readyMachines -ne 1 -or $sumAll.version -ne '7.2.4') {
  throw ("Unexpected GA summary: " + ($sumAll | ConvertTo-Json -Compress))
}
$sumTarget = Get-VBoxGuestAdditionsSummary $machines $idNoGa
if (-not $sumTarget.targetFound -or -not $sumTarget.targetRunning -or $sumTarget.ready -or $sumTarget.status -ne 'missing') {
  throw ("Unexpected target GA summary: " + ($sumTarget | ConvertTo-Json -Compress))
}
$sumMissing = Get-VBoxGuestAdditionsSummary $machines '44444444-4444-4444-8444-444444444444'
if ($sumMissing.targetFound -or $sumMissing.status -ne 'target-not-found') {
  throw ("Unexpected missing target GA summary: " + ($sumMissing | ConvertTo-Json -Compress))
}

Write-Output '{"passed":true}'
`, 'utf8');
  assert.equal(JSON.parse(runPsScript(vboxDiagPs, { ...process.env, WCU_TEST_REPO: repo }).trim()).passed, true);

  // ---------------------------------------------------------------------------
  // 6. mcp/vm-backends.mjs Doctor Layer 1 diagnostic metadata & live read-only probes
  // ---------------------------------------------------------------------------
  assert.equal(matchTrustedHosts('*', '192.168.56.10:5985'), true);
  assert.equal(matchTrustedHosts('192.168.56.*, vm-01', '192.168.56.42:5985'), true);
  assert.equal(matchTrustedHosts('*.lab.local', 'WIN11.LAB.LOCAL'), true);
  assert.equal(matchTrustedHosts('[fe80::1]', '[fe80::1]:5985'), true);
  assert.equal(matchTrustedHosts('192.168.56.*', '10.0.0.8'), false);
  assert.equal(matchTrustedHosts('', '10.0.0.8'), false);
  assert.equal(matchTrustedHosts('*', ''), null);

  // Prepare synthetic credential store to verify vmConfigured honesty
  const fakeDataRoot = path.join(tempRoot, 'doctor-data');
  const fakeCredDir = path.join(fakeDataRoot, 'hyperv');
  await mkdir(fakeCredDir, { recursive: true });

  const winrmKey = vmCredentialKey('winrm', '192.168.56.10:5985');
  assert.match(winrmKey, /^winrm-[0-9a-f]{32}$/);
  assert.equal(hasVmCredential('winrm', '192.168.56.10:5985', { dataRoot: fakeDataRoot }), false);
  await writeFile(path.join(fakeCredDir, `${winrmKey}.credential.xml`), '<Objs/>', 'utf8');
  assert.equal(hasVmCredential('winrm', '192.168.56.10:5985', { dataRoot: fakeDataRoot }), true);

  const vboxId = '11111111-1111-4111-8111-111111111111';
  const vboxKey = vmCredentialKey('virtualbox', vboxId);
  assert.equal(vboxKey, `vbox-${vboxId}`);
  await writeFile(path.join(fakeCredDir, `${vboxKey}.credential.xml`), '<Objs/>', 'utf8');

  const hvId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  await writeFile(path.join(fakeCredDir, `${hvId}.credential.xml`), '<Objs/>', 'utf8');

  // Hyper-V diagnostics: vmConfigured, vmmsStatus, guestLocked
  const hvDiagLocked = buildVmDiagnostics({
    backendId: 'hyperv',
    target: 'Win11Lab',
    dataRoot: fakeDataRoot,
    lastError: 'WCU_HYPERV_DESKTOP_LOCKED: the target Windows desktop is locked.',
    probeResult: {
      ok: true,
      backend: 'hyperv',
      available: true,
      vmmsStatus: 'Running',
      machines: [{ id: hvId, name: 'Win11Lab', state: 'Running', running: true }],
    },
  });
  assert.equal(hvDiagLocked.vmConfigured, true);
  assert.equal(hvDiagLocked.guestLocked, true);
  assert.equal(hvDiagLocked.vmmsStatus, 'Running');
  assert.equal(hvDiagLocked.trustedHostMatched, null);
  assert.equal(hvDiagLocked.guestAdditions, null);

  const hvDiagUnconfigured = buildVmDiagnostics({
    backendId: 'hyperv',
    target: '',
    dataRoot: fakeDataRoot,
    probeResult: { ok: true, backend: 'hyperv', available: false, reason: 'vmms-stopped', vmmsStatus: 'Stopped' },
  });
  assert.equal(hvDiagUnconfigured.vmConfigured, false);
  assert.equal(hvDiagUnconfigured.vmmsStatus, 'Stopped');
  assert.equal(hvDiagUnconfigured.guestLocked, null);

  // WinRM diagnostics: trustedHostMatched & vmConfigured
  const winrmDiag = buildVmDiagnostics({
    backendId: 'winrm',
    target: '192.168.56.10:5985',
    dataRoot: fakeDataRoot,
    probeResult: {
      ok: true,
      backend: 'winrm',
      available: true,
      trustedHostMatched: true,
      details: { trustedHostsConfigured: true, trustedHostMatched: true },
    },
  });
  assert.equal(winrmDiag.vmConfigured, true);
  assert.equal(winrmDiag.trustedHostMatched, true);
  assert.equal(winrmDiag.vmmsStatus, null);

  const winrmUnconfigured = buildVmDiagnostics({
    backendId: 'winrm',
    target: '10.0.0.99',
    dataRoot: fakeDataRoot,
    probeResult: {
      ok: true,
      backend: 'winrm',
      available: true,
      trustedHostMatched: false,
      details: { trustedHostsConfigured: true, trustedHostMatched: false },
    },
  });
  assert.equal(winrmUnconfigured.vmConfigured, false);
  assert.equal(winrmUnconfigured.trustedHostMatched, false);

  // VirtualBox diagnostics: guestAdditions extracted for configured target
  const vboxDiag = buildVmDiagnostics({
    backendId: 'virtualbox',
    target: vboxId,
    dataRoot: fakeDataRoot,
    probeResult: {
      ok: true,
      backend: 'virtualbox',
      available: true,
      machines: [
        {
          id: vboxId,
          name: 'Win11-VBox',
          running: true,
          guestAdditions: { status: 'ready', ready: true, serviceRunning: true, runLevel: 3, version: '7.2.4' },
        },
      ],
    },
  });
  assert.equal(vboxDiag.vmConfigured, true);
  assert.equal(vboxDiag.guestAdditions?.ready, true);
  assert.equal(vboxDiag.guestAdditions?.version, '7.2.4');
  assert.equal(vboxDiag.guestAdditions?.targetFound, true);

  // WSB diagnostics
  assert.equal(buildVmDiagnostics({ backendId: 'wsb', probeResult: { available: true } }).vmConfigured, true);
  assert.equal(buildVmDiagnostics({ backendId: 'wsb', probeResult: { available: false, reason: 'not-enabled' } }).vmConfigured, false);

  // Live read-only probes across all 4 backends (never starts any VM)
  const liveHyperv = await probeVmForDoctor({ backendId: 'hyperv', dataRoot: fakeDataRoot });
  assert.equal(liveHyperv.backend, 'hyperv');
  assert.equal(typeof liveHyperv.vmConfigured, 'boolean');
  assert.equal(typeof liveHyperv.vmmsStatus, 'string');
  assert.ok('guestLocked' in liveHyperv && 'trustedHostMatched' in liveHyperv && 'guestAdditions' in liveHyperv);

  const liveWinrm = await winrmBackend.probe({ target: '192.168.56.10:5985', dataRoot: fakeDataRoot });
  assert.equal(liveWinrm.ok, true);
  assert.equal(liveWinrm.backend, 'winrm');
  assert.equal(liveWinrm.vmConfigured, true);
  assert.equal(typeof liveWinrm.trustedHostMatched, 'boolean');
  assert.equal(liveWinrm.diagnostics.trustedHostMatched, liveWinrm.trustedHostMatched);

  const liveVbox = await virtualBoxBackend.probe({ dataRoot: fakeDataRoot });
  assert.equal(liveVbox.ok, true);
  assert.equal(liveVbox.backend, 'virtualbox');
  assert.equal(typeof liveVbox.vmConfigured, 'boolean');
  assert.ok(liveVbox.guestAdditions && typeof liveVbox.guestAdditions.status === 'string');

  const liveWsb = await wsbBackend.probe();
  assert.equal(liveWsb.ok, true);
  assert.equal(liveWsb.backend, 'wsb');
  assert.equal(liveWsb.vmConfigured, liveWsb.available === true);
  assert.ok(liveWsb.diagnostics && liveWsb.diagnostics.backend === 'wsb');

  console.log(JSON.stringify({
    passed: true,
    bomAndAst: true,
    hypervGuestLockDetection: true,
    relayChunk1MBAndCompat128KB: { fastRounds: hypervOut.fastRounds, compatRounds: hypervOut.compatRounds },
    wsb24H2StaleAndStages: { staleCount: wsbOut.staleCount, stages: wsbOut.stageLabels },
    backgroundDesktopInspectAndGentleExit: {
      dirtyElapsedMs: dirtyRes.elapsedMs,
      cleanElapsedMs: cleanRes.elapsedMs,
    },
    doctorDiagnosticMetadata: {
      vmmsStatus: liveHyperv.vmmsStatus,
      trustedHostMatched: liveWinrm.trustedHostMatched,
      vboxGuestAdditionsStatus: liveVbox.guestAdditions.status,
      wsbConfigured: liveWsb.vmConfigured,
    },
  }));
} finally {
  await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
}
