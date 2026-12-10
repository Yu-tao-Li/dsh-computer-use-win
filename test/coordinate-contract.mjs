// Physical pixel coordinate contract (#144): tool schemas, health DPI/monitors,
// mixed-DPI omission of virtualScreenLogical, unknown-DPI handling, and at:{x,y}.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { McpTestClient } from './mcp-test-client.mjs';

const root = path.resolve(import.meta.dirname, '..');
const powershell = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';
const uiaScript = path.join(root, 'scripts', 'windows-uia.ps1');

// 1. Deterministic unit tests for Get-DisplayCoordinateSummary and Add-SampledCursorPoint
const psTest = `
$ErrorActionPreference = 'Stop'
$source = [IO.File]::ReadAllText(${JSON.stringify(uiaScript)}, [Text.Encoding]::UTF8)
$tokens = $null; $parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw 'windows-uia.ps1 failed to parse' }
foreach ($fn in @('Invoke-Safe', 'Get-DisplayCoordinateSummary', 'Add-SampledCursorPoint')) {
  $node = $ast.Find({ param($item) $item -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $item.Name -eq $fn }, $true)
  if (-not $node) { throw "Missing function $fn" }
  Invoke-Expression $node.Extent.Text
}
Add-Type -TypeDefinition @'
public static class WindowsComputerUseNative {
  public static bool SampleOk = true;
  public static int SampleX = -320;
  public static int SampleY = 480;
  public static bool TryGetPhysicalCursor(out int x, out int y) {
    if (!SampleOk) { x = 0; y = 0; return false; }
    x = SampleX; y = SampleY; return true;
  }
}
'@

$single100 = Get-DisplayCoordinateSummary -VirtualScreen @{ x=0; y=0; width=1920; height=1080 } -RawMonitors @(
  [pscustomobject]@{ Primary=$true; X=0; Y=0; Width=1920; Height=1080; Dpi=96 }
) -DpiAwareness 'per-monitor-v2'

$single125 = Get-DisplayCoordinateSummary -VirtualScreen @{ x=0; y=0; width=1920; height=1080 } -RawMonitors @(
  [pscustomobject]@{ Primary=$true; X=0; Y=0; Width=1920; Height=1080; Dpi=120 }
) -DpiAwareness 'per-monitor-v2'

$single150 = Get-DisplayCoordinateSummary -VirtualScreen @{ x=0; y=0; width=2560; height=1440 } -RawMonitors @(
  [pscustomobject]@{ Primary=$true; X=0; Y=0; Width=2560; Height=1440; Dpi=144 }
) -DpiAwareness 'per-monitor-v2'

$mixedNeg = Get-DisplayCoordinateSummary -VirtualScreen @{ x=-1920; y=0; width=4480; height=1440 } -RawMonitors @(
  [pscustomobject]@{ Primary=$false; X=-1920; Y=0; Width=1920; Height=1080; Dpi=96 },
  [pscustomobject]@{ Primary=$true;  X=0;     Y=0; Width=2560; Height=1440; Dpi=144 }
) -DpiAwareness 'per-monitor-v2'

$unknownDpi = Get-DisplayCoordinateSummary -VirtualScreen @{ x=0; y=0; width=1920; height=1080 } -RawMonitors @(
  [pscustomobject]@{ Primary=$true; X=0; Y=0; Width=1920; Height=1080; Dpi=0 }
) -DpiAwareness 'unknown'

$unknownWith96 = Get-DisplayCoordinateSummary -VirtualScreen @{ x=0; y=0; width=1920; height=1080 } -RawMonitors @(
  [pscustomobject]@{ Primary=$true; X=0; Y=0; Width=1920; Height=1080; Dpi=96 }
) -DpiAwareness 'unknown'

$systemMulti = Get-DisplayCoordinateSummary -VirtualScreen @{ x=-1920; y=0; width=3840; height=1080 } -RawMonitors @(
  [pscustomobject]@{ Primary=$false; X=-1920; Y=0; Width=1920; Height=1080; Dpi=96 },
  [pscustomobject]@{ Primary=$true;  X=0;     Y=0; Width=1920; Height=1080; Dpi=120 }
) -DpiAwareness 'system'

$atOk = [ordered]@{ ok=$true; action='move' }
Add-SampledCursorPoint $atOk
[WindowsComputerUseNative]::SampleOk = $false
$atFail = [ordered]@{ ok=$true; action='move' }
Add-SampledCursorPoint $atFail

[ordered]@{
  single100 = $single100
  single125 = $single125
  single150 = $single150
  mixedNeg = $mixedNeg
  unknownDpi = $unknownDpi
  unknownWith96 = $unknownWith96
  systemMulti = $systemMulti
  atOk = $atOk
  atFail = $atFail
} | ConvertTo-Json -Depth 10 -Compress
`;

const psRes = spawnSync(powershell, ['-NoProfile', '-Command', psTest], {
  cwd: root,
  encoding: 'utf8',
  windowsHide: true,
});
assert.equal(psRes.status, 0, `PS unit test failed: ${psRes.stderr || psRes.stdout}`);
const unit = JSON.parse(psRes.stdout.trim());

assert.equal(unit.single100.coordinateSpace, 'physical-pixels');
assert.equal(unit.single100.dpiScale, 1);
assert.deepEqual(unit.single100.virtualScreenLogical, { x: 0, y: 0, width: 1920, height: 1080, dpiScale: 1 });
assert.equal(unit.single100.mixedDpi, undefined);

assert.equal(unit.single125.dpiScale, 1.25);
assert.deepEqual(unit.single125.virtualScreenLogical, { x: 0, y: 0, width: 1536, height: 864, dpiScale: 1.25 });
assert.deepEqual(unit.single125.monitors[0].logical, { width: 1536, height: 864 });

assert.equal(unit.single150.dpiScale, 1.5);
assert.deepEqual(unit.single150.virtualScreenLogical, { x: 0, y: 0, width: 1707, height: 960, dpiScale: 1.5 });

assert.equal(unit.mixedNeg.dpiScale, 1.5);
assert.equal(unit.mixedNeg.mixedDpi, true);
assert.equal(unit.mixedNeg.virtualScreenLogical, undefined, 'Mixed-DPI multi-monitor must omit virtualScreenLogical');
assert.equal(unit.mixedNeg.monitors.length, 2);
assert.deepEqual(unit.mixedNeg.monitors[0].physical, { x: -1920, y: 0, width: 1920, height: 1080 });
assert.equal(unit.mixedNeg.monitors[0].dpiScale, 1);
assert.deepEqual(unit.mixedNeg.monitors[1].physical, { x: 0, y: 0, width: 2560, height: 1440 });
assert.equal(unit.mixedNeg.monitors[1].dpiScale, 1.5);

assert.equal(unit.unknownDpi.dpiScale, undefined, 'Unknown DPI must not be faked as 1');
assert.equal(unit.unknownDpi.virtualScreenLogical, undefined);
assert.equal(unit.unknownDpi.monitors[0].dpiScale, undefined);

assert.equal(unit.unknownWith96.dpiAwareness, 'unknown');
assert.equal(unit.unknownWith96.dpiScale, undefined, 'Unknown DPI awareness must not publish virtualized 96 DPI as dpiScale=1');
assert.equal(unit.unknownWith96.virtualScreenLogical, undefined, 'Unknown DPI awareness must omit virtualScreenLogical');
assert.equal(unit.unknownWith96.monitors[0].dpiScale, undefined);
assert.equal(unit.unknownWith96.monitors[0].logical, undefined);

assert.equal(unit.systemMulti.dpiScale, 1.25);
assert.equal(unit.systemMulti.monitors[0].dpiScale, undefined, 'System-aware mode must not claim non-primary per-monitor DPI');
assert.equal(unit.systemMulti.virtualScreenLogical, undefined);

assert.deepEqual(unit.atOk.at, { x: -320, y: 480 });
assert.equal(unit.atFail.at, undefined, 'Failed cursor sampling must omit at');

// 2. Live MCP server schema & health contract verification (no physical input)
const env = { ...process.env, NODE_ENV: 'test', WCU_TEST_NO_TAKEOVER: '1', WCU_BROWSER_LANE: 'off' };
const client = new McpTestClient(process.execPath, [path.join(root, 'mcp', 'server.mjs')], { env });
let liveHealth;
try {
  await client.init();
  const listed = (await client.request('tools/list')).tools;
  const byName = new Map(listed.map(t => [t.name, t]));
  for (const short of ['click', 'double_click', 'move', 'drag', 'scroll', 'element_info', 'move_window']) {
    const tool = byName.get(`windows_computer_use_${short}`);
    assert.ok(tool, `Missing tool ${short}`);
    assert.match(tool.description, /physical/i, `${short} advertised description must mention physical pixels`);
    assert.match(tool.description, /not DPI-scaled/i, `${short} advertised description must state not DPI-scaled`);
    const described = JSON.parse((await client.call('windows_computer_use_tools', { operation: 'describe', names: [short] })).content[0].text);
    assert.match(described.description, /physical/i, `${short} full description must mention physical pixels`);
    if (short !== 'drag') {
      assert.match(described.inputSchema.properties.x.description, /physical/i, `${short}.x schema must mention physical pixels`);
      assert.match(described.inputSchema.properties.y.description, /physical/i, `${short}.y schema must mention physical pixels`);
    } else {
      assert.match(described.inputSchema.properties.path.items.properties.x.description, /physical/i, 'drag path x must mention physical pixels');
    }
    if (['click', 'double_click', 'move', 'drag', 'scroll'].includes(short)) {
      assert.match(described.description, /CSS/i, `${short} must contrast browserTab CSS viewport pixels`);
    }
  }
  const healthTool = byName.get('windows_computer_use_health');
  assert.match(healthTool.description, /dpiScale/i);

  const healthResp = await client.call('windows_computer_use_health', {});
  assert.notEqual(healthResp.isError, true, JSON.stringify(healthResp));
  liveHealth = JSON.parse(healthResp.content[0].text);
  assert.equal(liveHealth.coordinateSpace, 'physical-pixels');
  assert.equal(typeof liveHealth.virtualScreen?.width, 'number');
  assert.equal(typeof liveHealth.virtualScreen?.height, 'number');
  assert.ok(Array.isArray(liveHealth.monitors) && liveHealth.monitors.length >= 1, 'health must report monitors[]');
  const primary = liveHealth.monitors.find(m => m.primary);
  assert.ok(primary, 'monitors[] must include a primary display');
  assert.equal(typeof primary.physical?.width, 'number');
  if (primary.dpiScale !== undefined) {
    assert.equal(liveHealth.dpiScale, primary.dpiScale);
  }
  const distinctScales = new Set(liveHealth.monitors.map(m => m.dpiScale).filter(v => typeof v === 'number'));
  if (distinctScales.size === 1 && liveHealth.monitors.every(m => typeof m.dpiScale === 'number') && (liveHealth.monitors.length === 1 || liveHealth.dpiAwareness === 'per-monitor-v2')) {
    assert.ok(liveHealth.virtualScreenLogical, 'uniform DPI setup must expose virtualScreenLogical');
    assert.equal(liveHealth.virtualScreenLogical.dpiScale, liveHealth.dpiScale);
  } else if (distinctScales.size > 1) {
    assert.equal(liveHealth.virtualScreenLogical, undefined, 'mixed-DPI setup must omit virtualScreenLogical');
    assert.equal(liveHealth.mixedDpi, true);
  }
} finally {
  client.close();
}

console.log(JSON.stringify({
  passed: true,
  unitCases: ['single100', 'single125', 'single150', 'mixedNeg', 'unknownDpi', 'unknownWith96', 'systemMulti', 'atOk', 'atFail'],
  liveHealth: {
    coordinateSpace: liveHealth.coordinateSpace,
    dpiAwareness: liveHealth.dpiAwareness,
    dpiScale: liveHealth.dpiScale ?? null,
    monitorCount: liveHealth.monitors.length,
    mixedDpi: Boolean(liveHealth.mixedDpi),
    hasVirtualScreenLogical: Boolean(liveHealth.virtualScreenLogical),
  },
}));
