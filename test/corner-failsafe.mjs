// Corner failsafe contract (#143): MCP default enabled, WCU_FAILSAFE* bounded parsing,
// monotonic C# dwell state machine (fake clock), cursor-read failure safety,
// physical-foreground vs background exemption, and health failsafe + failsafeDetails.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { McpTestClient } from './mcp-test-client.mjs';

const root = path.resolve(import.meta.dirname, '..');
const powershell = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';
const uiaScript = path.join(root, 'scripts', 'windows-uia.ps1');

// 1. Deterministic C# EvaluateCornerSample + Get-CornerFailsafeConfig tests
const psUnit = `
$ErrorActionPreference = 'Stop'
. ${JSON.stringify(path.join(root, 'scripts', 'native-loader.ps1'))}
$source = [IO.File]::ReadAllText(${JSON.stringify(uiaScript)}, [Text.Encoding]::UTF8)
$tokens = $null; $parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw 'windows-uia.ps1 failed to parse' }
$csDef = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] -and $n.Left.VariablePath.UserPath -eq 'script:WcuCs' }, $true)
if (-not (Import-PackagedHelper -Name native -Source $csDef.Right.Expression.Value)) {
  Add-Type -TypeDefinition $csDef.Right.Expression.Value
}
foreach ($fn in @('Invoke-Safe', 'Get-CornerFailsafeConfig')) {
  $node = $ast.Find({ param($item) $item -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $item.Name -eq $fn }, $true)
  Invoke-Expression $node.Extent.Text
}

# 1a. Deterministic dwell progression, leave/re-enter reset, cursorReadOk=false safety, holdMs=0, negative corners
[long]$entered = -1
$s1 = [WindowsComputerUseNative]::EvaluateCornerSample($true, 0, 0, 0, 0, 12, 500, 1000, [ref]$entered)
$e1 = $entered
$s2 = [WindowsComputerUseNative]::EvaluateCornerSample($true, 5, 10, 0, 0, 12, 500, 1499, [ref]$entered)
$s3 = [WindowsComputerUseNative]::EvaluateCornerSample($true, 5, 10, 0, 0, 12, 500, 1500, [ref]$entered)
# Leave corner resets timer
$s4 = [WindowsComputerUseNative]::EvaluateCornerSample($true, 40, 40, 0, 0, 12, 500, 1600, [ref]$entered)
$e4 = $entered
# Re-enter starts fresh (needs another 500ms)
$s5 = [WindowsComputerUseNative]::EvaluateCornerSample($true, 2, 2, 0, 0, 12, 500, 1700, [ref]$entered)
$s6 = [WindowsComputerUseNative]::EvaluateCornerSample($true, 2, 2, 0, 0, 12, 500, 2100, [ref]$entered)
# GetCursorPos failure must reset and never trip on default (0,0)
$s7 = [WindowsComputerUseNative]::EvaluateCornerSample($false, 0, 0, 0, 0, 12, 500, 3000, [ref]$entered)
$e7 = $entered
# holdMs=0 trips immediately on valid in-corner sample
[long]$entered0 = -1
$sHold0 = [WindowsComputerUseNative]::EvaluateCornerSample($true, -1920, -100, -1920, -100, 12, 0, 5000, [ref]$entered0)
$sHold0ReadFail = [WindowsComputerUseNative]::EvaluateCornerSample($false, -1920, -100, -1920, -100, 12, 0, 5000, [ref]$entered0)
# Extreme Int32.MinValue / Int32.MaxValue coordinates must NEVER throw OverflowException
[long]$enteredMin = -1
$sMinFar = [WindowsComputerUseNative]::EvaluateCornerSample($true, 0, 0, [int]::MinValue, 0, 12, 500, 1000, [ref]$enteredMin)
$sMaxFar = [WindowsComputerUseNative]::EvaluateCornerSample($true, [int]::MinValue, [int]::MaxValue, [int]::MaxValue, [int]::MinValue, 12, 500, 1000, [ref]$enteredMin)
$sMinHit = [WindowsComputerUseNative]::EvaluateCornerSample($true, [int]::MinValue, [int]::MinValue, [int]::MinValue, [int]::MinValue, 12, 0, 1000, [ref]$enteredMin)

# 1b. Bounded env parsing (negative corner, overflow, invalid radius/hold)
$env:WCU_FAILSAFE = '1'
$env:WCU_FAILSAFE_CORNER = ' -1920 , -120 '
$env:WCU_FAILSAFE_RADIUS = '25'
$env:WCU_FAILSAFE_HOLD_MS = '0'
$cfgCustom = Get-CornerFailsafeConfig -AllowCorner:$true

$env:WCU_FAILSAFE_CORNER = '999999999999999,0'
$env:WCU_FAILSAFE_RADIUS = '999999'
$env:WCU_FAILSAFE_HOLD_MS = '-5'
$cfgBounded = Get-CornerFailsafeConfig -AllowCorner:$true

$env:WCU_BACKGROUND_DESKTOP = '1'
$cfgBg = Get-CornerFailsafeConfig -AllowCorner:$true
Remove-Item Env:WCU_BACKGROUND_DESKTOP -ErrorAction SilentlyContinue

[ordered]@{
  dwell = @($s1, $e1, $s2, $s3, $s4, $e4, $s5, $s6, $s7, $e7, $sHold0, $sHold0ReadFail, $sMinFar, $sMaxFar, $sMinHit)
  cfgCustom = $cfgCustom
  cfgBounded = $cfgBounded
  cfgBg = $cfgBg
} | ConvertTo-Json -Depth 6 -Compress
`;

const psRes = spawnSync(powershell, ['-NoProfile', '-Command', psUnit], {
  cwd: root,
  encoding: 'utf8',
  windowsHide: true,
});
assert.equal(psRes.status, 0, `PS unit test failed: ${psRes.stderr || psRes.stdout}`);
const unit = JSON.parse(psRes.stdout.trim());

assert.deepEqual(unit.dwell, [
  false, 1000, // entered at t=1000
  false,       // t=1499 (< 500ms)
  true,        // t=1500 (>= 500ms)
  false, -1,   // left corner -> reset
  false,       // re-entered at t=1700
  false,       // t=2100 (400ms < 500ms)
  false, -1,   // cursorReadOk=false -> reset, never trip
  true,        // holdMs=0 trips immediately when valid
  false,       // holdMs=0 still refuses to trip when cursorReadOk=false
  false,       // Int32.MinValue corner vs (0,0) does not overflow
  false,       // Int32.MinValue vs Int32.MaxValue does not overflow
  true,        // Int32.MinValue corner hit with holdMs=0 works cleanly
]);

assert.equal(unit.cfgCustom.x, -1920);
assert.equal(unit.cfgCustom.y, -120);
assert.equal(unit.cfgCustom.radius, 25);
assert.equal(unit.cfgCustom.holdMs, 0);
assert.equal(unit.cfgCustom.enabled, true);
assert.equal(unit.cfgCustom.supported, true);

assert.equal(unit.cfgBounded.radius, 12, 'Out-of-range radius must fall back to default 12');
assert.equal(unit.cfgBounded.holdMs, 500, 'Negative holdMs must fall back to default 500');

assert.equal(unit.cfgBg.supported, false, 'Hidden background desktop must report supported=false');

// 2. Source contract checks: Click-At checks corner failsafe BEFORE GlideCursor; server.mjs does not hardcode false
const serverSrc = readFileSync(path.join(root, 'mcp', 'server.mjs'), 'utf8');
assert.doesNotMatch(serverSrc, /_wcuCornerFailsafe:\s*false\b/, 'server.mjs must not hardcode _wcuCornerFailsafe: false');
const uiaSrc = readFileSync(uiaScript, 'utf8');
const clickAtMatch = /function Click-At \{([\s\S]*?)^}/m.exec(uiaSrc);
assert.ok(clickAtMatch, 'Click-At function found');
const clickAtBody = clickAtMatch[1];
assert.ok(
  clickAtBody.indexOf('Test-Failsafe -Corner') !== -1 &&
  clickAtBody.indexOf('Test-Failsafe -Corner') < clickAtBody.indexOf('GlideCursor'),
  'Click-At must check Test-Failsafe -Corner BEFORE calling GlideCursor',
);

// 3. Live MCP health tests: default enabled, WCU_FAILSAFE=0 disabled, custom env reflected
async function queryHealth(extraEnv = {}) {
  const env = { ...process.env, NODE_ENV: 'test', WCU_TEST_NO_TAKEOVER: '1', WCU_BROWSER_LANE: 'off', ...extraEnv };
  if (!('WCU_FAILSAFE' in extraEnv)) delete env.WCU_FAILSAFE;
  const client = new McpTestClient(process.execPath, [path.join(root, 'mcp', 'server.mjs')], { env });
  try {
    await client.init();
    const res = await client.call('windows_computer_use_health', {});
    assert.notEqual(res.isError, true, JSON.stringify(res));
    return JSON.parse(res.content[0].text);
  } finally {
    client.close();
  }
}

const hDefault = await queryHealth();
assert.equal(hDefault.failsafe, true, 'MCP health must report failsafe=true by default');
assert.equal(hDefault.failsafeDetails?.enabled, true);
assert.equal(hDefault.failsafeDetails?.supported, true);
assert.equal(typeof hDefault.failsafeDetails?.active, 'boolean');
assert.equal(typeof hDefault.failsafeDetails?.corner?.x, 'number');
assert.equal(typeof hDefault.failsafeDetails?.corner?.y, 'number');
assert.equal(hDefault.failsafeDetails?.radius, 12);
assert.equal(hDefault.failsafeDetails?.holdMs, 500);
assert.equal(hDefault.failsafeDetails?.scope, 'foreground-physical-input');

const hOff = await queryHealth({ WCU_FAILSAFE: '0' });
assert.equal(hOff.failsafe, false, 'WCU_FAILSAFE=0 must disable corner failsafe');
assert.equal(hOff.failsafeDetails?.enabled, false);
assert.equal(hOff.failsafeDetails?.active, false);

const hCustom = await queryHealth({ WCU_FAILSAFE: '1', WCU_FAILSAFE_CORNER: '-50,-40', WCU_FAILSAFE_RADIUS: '20', WCU_FAILSAFE_HOLD_MS: '250' });
assert.equal(hCustom.failsafe, true);
assert.deepEqual(hCustom.failsafeDetails?.corner, { x: -50, y: -40 });
assert.equal(hCustom.failsafeDetails?.radius, 20);
assert.equal(hCustom.failsafeDetails?.holdMs, 250);

console.log(JSON.stringify({
  passed: true,
  defaultFailsafe: hDefault.failsafeDetails,
  disabledFailsafe: hOff.failsafe,
  customFailsafe: hCustom.failsafeDetails,
}));
