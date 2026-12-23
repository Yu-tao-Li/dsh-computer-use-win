import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (process.platform !== 'win32') {
  console.log('SKIP hdr-tonemap-capture (non-Windows)');
  process.exit(0);
}

const repoRoot = path.resolve(import.meta.dirname, '..');
const uiaPath = path.join(repoRoot, 'scripts', 'windows-uia.ps1');
const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const scratch = mkdtempSync(path.join(os.tmpdir(), 'wcu-hdr-tonemap-test-'));

try {
  // 1. Live compiled native DLL tests (DisplayConfig v2/v1+Output6, FP16 tone mapping, bounds/overflow/pitch, topology)
  const nativeTestPs = path.join(scratch, 'test-native.ps1');
  writeFileSync(nativeTestPs, String.raw`
param([string]$RepoRoot)
$ErrorActionPreference = 'Stop'

function Assert-True([bool]$Cond, [string]$Msg) {
  if (-not $Cond) { throw "ASSERT_TRUE FAILED: $Msg" }
}
function Assert-Eq($Actual, $Expected, [string]$Msg) {
  if ($Actual -ne $Expected) { throw "ASSERT_EQ FAILED: $Msg (expected=$Expected, actual=$Actual)" }
}

. (Join-Path $RepoRoot 'scripts\native-loader.ps1')
$src = [IO.File]::ReadAllText((Join-Path $RepoRoot 'scripts\windows-uia.ps1'), [Text.Encoding]::UTF8)
$tok = $null; $err = $null
$ast = [Management.Automation.Language.Parser]::ParseInput($src, [ref]$tok, [ref]$err)
Assert-Eq $err.Count 0 'windows-uia.ps1 parses with zero errors'
$wcuCs = [string]$ast.Find({ param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.VariablePath.UserPath -eq 'script:WcuCs' }, $true).Right.Expression.Value
Assert-True (Import-PackagedHelper -Name native -Source $wcuCs -Root (Join-Path $RepoRoot 'scripts') -IgnoreDisable) 'Packaged wcu-native-netfx.dll loads and verifies'

# 1.0 Verify DXGI_OUTPUT_DESC1 struct size matches Windows SDK ABI
$desc1Size = [Runtime.InteropServices.Marshal]::SizeOf([type][WindowsComputerUseNative+DXGI_OUTPUT_DESC1])
if ([IntPtr]::Size -eq 8) {
  Assert-Eq $desc1Size 152 'x64 DXGI_OUTPUT_DESC1 size must be 152 bytes'
} else {
  Assert-Eq $desc1Size 144 'x86 DXGI_OUTPUT_DESC1 size must be 144 bytes'
}

# 1.1 ClassifyHdrStateWithOutput6 (v2 HDR vs Win11 ACM WCG-SDR vs v1+Output6 disambiguation)
Assert-Eq ([WindowsComputerUseNative]::ClassifyHdrStateWithOutput6($true, 2, [uint32]0x0, $false, -1)) 2 'v2 mode 2 -> confirmed HDR (2)'
Assert-Eq ([WindowsComputerUseNative]::ClassifyHdrStateWithOutput6($true, 1, [uint32]0x3, $true, 12)) 1 'v2 mode 1 (ACM) stays ACM (1)'
Assert-Eq ([WindowsComputerUseNative]::ClassifyHdrStateWithOutput6($true, 0, [uint32]0x3, $true, 12)) 0 'v2 mode 0 stays SDR (0)'
Assert-Eq ([WindowsComputerUseNative]::ClassifyHdrStateWithOutput6($false, 0, [uint32]0x2, $true, 12)) 2 'v1 bit1 + Output6 G2084_P2020(12) -> confirmed HDR (2)'
Assert-Eq ([WindowsComputerUseNative]::ClassifyHdrStateWithOutput6($false, 0, [uint32]0x3, $true, 0)) 1 'v1 bit1 + Output6 G22_P709(0) -> ACM/WCG-SDR (1)'
Assert-Eq ([WindowsComputerUseNative]::ClassifyHdrStateWithOutput6($false, 0, [uint32]0x2, $false, -1)) 3 'v1 bit1 without Output6 -> ambiguous (3, warning only)'
Assert-Eq ([WindowsComputerUseNative]::ClassifyHdrStateWithOutput6($false, 0, [uint32]0x2, $true, 1)) 3 'v1 bit1 with non-G2084/non-G22 colorspace -> ambiguous (3)'
Assert-Eq ([WindowsComputerUseNative]::ClassifyHdrStateWithOutput6($false, 0, [uint32]0x1, $true, 12)) 0 'v1 disabled -> SDR (0)'
Assert-True ($null -eq [WindowsComputerUseNative].GetMethod('ClassifyAdvancedColorState')) 'Duplicate legacy ClassifyAdvancedColorState removed'

# 1.2 SDR white level clamp and nits conversion
Assert-Eq ([WindowsComputerUseNative]::ClampSdrWhiteLevelRaw([uint32]0)) ([uint32]1000) 'Clamp low 0 -> 1000'
Assert-Eq ([WindowsComputerUseNative]::ClampSdrWhiteLevelRaw([uint32]500)) ([uint32]1000) 'Clamp low 500 -> 1000'
Assert-Eq ([WindowsComputerUseNative]::ClampSdrWhiteLevelRaw([uint32]3000)) ([uint32]3000) 'Keep 3000'
Assert-Eq ([WindowsComputerUseNative]::ClampSdrWhiteLevelRaw([uint32]99999)) ([uint32]12500) 'Clamp high -> 12500'
Assert-True ([Math]::Abs([WindowsComputerUseNative]::SdrWhiteLevelToNits([uint32]1000) - 80.0) -lt 0.001) '1000 -> 80 nits'
Assert-True ([Math]::Abs([WindowsComputerUseNative]::SdrWhiteLevelToNits([uint32]3000) - 240.0) -lt 0.001) '3000 -> 240 nits'
Assert-True ([Math]::Abs([WindowsComputerUseNative]::SdrWhiteLevelToNits([uint32]6000) - 480.0) -lt 0.001) '6000 -> 480 nits'

# Helper to encode IEEE-754 half in PS for test vectors
function ConvertTo-Half([double]$Val) {
  if ([double]::IsNaN($Val)) { return [uint16]0x7E00 }
  $sign = if ($Val -lt 0) { 1 } else { 0 }
  $a = [Math]::Abs($Val)
  if ([double]::IsInfinity($a) -or $a -ge 65504.0) { return [uint16](($sign -shl 15) -bor 0x7C00) }
  if ($a -eq 0.0) { return [uint16]($sign -shl 15) }
  $bits = [BitConverter]::ToInt32([BitConverter]::GetBytes([single]$a), 0)
  $exp = (($bits -shr 23) -band 0xFF) - 127 + 15
  $mant = ($bits -shr 13) -band 0x3FF
  if ($exp -le 0) {
    if ($exp -lt -10) { return [uint16]($sign -shl 15) }
    $sub = (($bits -band 0x7FFFFF) -bor 0x800000) -shr (14 - $exp)
    return [uint16](($sign -shl 15) -bor $sub)
  }
  if ($exp -ge 31) { return [uint16](($sign -shl 15) -bor 0x7C00) }
  return [uint16](($sign -shl 15) -bor ($exp -shl 10) -bor $mant)
}
function SrgbToLinear([int]$ByteVal) {
  $s = $ByteVal / 255.0
  if ($s -le 0.04045) { return $s / 12.92 }
  return [Math]::Pow(($s + 0.055) / 1.055, 2.4)
}
function Write-Fp16Pixel([byte[]]$Buf, [int]$Idx, [uint16]$R, [uint16]$G, [uint16]$B) {
  $off = $Idx * 8
  $Buf[$off] = [byte]($R -band 0xFF); $Buf[$off + 1] = [byte]($R -shr 8)
  $Buf[$off + 2] = [byte]($G -band 0xFF); $Buf[$off + 3] = [byte]($G -shr 8)
  $Buf[$off + 4] = [byte]($B -band 0xFF); $Buf[$off + 5] = [byte]($B -shr 8)
  $Buf[$off + 6] = 0x00; $Buf[$off + 7] = 0x3C # 1.0 alpha
}

# 1.3 Pure SDR 256-level grayscale exact 0-error round-trip across 80 / 240 / 480 nits SDRWhiteLevel
foreach ($rawSdr in @([uint32]1000, [uint32]3000, [uint32]6000)) {
  $scale = $rawSdr / 1000.0
  $fp16 = New-Object byte[] (256 * 8)
  for ($i = 0; $i -lt 256; $i++) {
    $h = ConvertTo-Half ((SrgbToLinear $i) * $scale)
    Write-Fp16Pixel $fp16 $i $h $h $h
  }
  $bgra = [WindowsComputerUseNative]::ToneMapFp16RgbaToBgra($fp16, 256, 1, $rawSdr)
  Assert-Eq $bgra.Length (256 * 4) "Output length for SDRWhiteLevel=$rawSdr"
  $maxErr = 0
  for ($i = 0; $i -lt 256; $i++) {
    $e = [Math]::Abs([int]$bgra[$i * 4 + 2] - $i)
    if ($e -gt $maxErr) { $maxErr = $e }
    Assert-Eq $bgra[$i * 4 + 3] ([byte]255) "Opaque alpha at $i"
  }
  Assert-Eq $maxErr 0 "Zero SDR grayscale round-trip error at SDRWhiteLevel=$rawSdr"
  Assert-Eq $bgra[255 * 4 + 2] ([byte]255) "Pure SDR white remains 255 at SDRWhiteLevel=$rawSdr"
  Assert-Eq $bgra[0] ([byte]0) "Pure SDR black remains 0 at SDRWhiteLevel=$rawSdr"
}

# 1.4 Smooth transition near 1.02x + monotonic HDR highlight compression + hue preservation + NaN/Inf/Neg safety
$sdrRaw = [uint32]3000
$s = 3.0
$slight = New-Object byte[] (2 * 8)
$h1 = ConvertTo-Half (1.0 * $s); $h102 = ConvertTo-Half (1.02 * $s)
Write-Fp16Pixel $slight 0 $h1 $h1 $h1
Write-Fp16Pixel $slight 1 $h102 $h102 $h102
$slightOut = [WindowsComputerUseNative]::ToneMapFp16RgbaToBgra($slight, 2, 1, $sdrRaw)
Assert-True ($slightOut[2] -ge 252) "Slight overshoot 1.02x keeps SDR white bright (>=252, got $($slightOut[2]))"
Assert-Eq $slightOut[6] ([byte]255) "Peak 1.02x maps to 255"

$hdr = New-Object byte[] (11 * 8)
$vals = @(0.0, 0.5, 0.8, 1.0, 2.0, 5.0, 12.5)
for ($i = 0; $i -lt $vals.Length; $i++) {
  $hv = ConvertTo-Half ($vals[$i] * $s)
  Write-Fp16Pixel $hdr $i $hv $hv $hv
}
Write-Fp16Pixel $hdr 7 (ConvertTo-Half (3.0 * $s)) (ConvertTo-Half (1.5 * $s)) (ConvertTo-Half (0.75 * $s))
Write-Fp16Pixel $hdr 8 (ConvertTo-Half -0.5) (ConvertTo-Half -0.5) (ConvertTo-Half -0.5)
Write-Fp16Pixel $hdr 9 ([uint16]0x7E00) ([uint16]0x7E00) ([uint16]0x7E00)
Write-Fp16Pixel $hdr 10 ([uint16]0x7C00) ([uint16]0x7C00) ([uint16]0x7C00)

$hdrOut = [WindowsComputerUseNative]::ToneMapFp16RgbaToBgra($hdr, 11, 1, $sdrRaw)
$out08 = $hdrOut[2 * 4 + 2]
$out10 = $hdrOut[3 * 4 + 2]
$out20 = $hdrOut[4 * 4 + 2]
$out50 = $hdrOut[5 * 4 + 2]
$out12 = $hdrOut[6 * 4 + 2]
Assert-True ($out08 -lt $out10 -and $out10 -lt $out20 -and $out20 -lt $out50 -and $out50 -le $out12 -and $out12 -eq 255) "Monotonic HDR shoulder ($out08 < $out10 < $out20 < $out50 <= $out12 == 255)"
$hueB = $hdrOut[7 * 4]; $hueG = $hdrOut[7 * 4 + 1]; $hueR = $hdrOut[7 * 4 + 2]
Assert-True ($hueR -gt $hueG -and $hueG -gt $hueB) "Hue order preserved under highlight compression (R=$hueR > G=$hueG > B=$hueB)"
Assert-Eq $hdrOut[8 * 4 + 2] ([byte]0) 'Negative scRGB clamps to 0'
Assert-Eq $hdrOut[9 * 4 + 2] ([byte]0) 'NaN scRGB maps safely to 0'
Assert-Eq $hdrOut[10 * 4 + 2] ([byte]255) '+Inf scRGB maps safely to 255'

# 1.5 Invalid tone map inputs return null cleanly
Assert-True ($null -eq [WindowsComputerUseNative]::ToneMapFp16RgbaToBgra($null, 4, 4, 1000)) 'null buffer -> null'
Assert-True ($null -eq [WindowsComputerUseNative]::ToneMapFp16RgbaToBgra((New-Object byte[] 8), 2, 2, 1000)) 'truncated buffer -> null'
Assert-True ($null -eq [WindowsComputerUseNative]::ToneMapFp16RgbaToBgra((New-Object byte[] 64), 0, 2, 1000)) 'zero width -> null'

# 1.6 ValidateDxgiOutputBounds & ValidateMappedRowPitch (P1-2 shifted origin + P2-2 int overflow / pixel cap / pitch)
$failReason = $null
Assert-True ([WindowsComputerUseNative]::ValidateDxgiOutputBounds(-1920, 0, 0, 1080, -1920, 0, 0, 1080, [uint32]1920, [uint32]1080, 120, 100, 40, 30, [ref]$failReason)) 'Valid negative-origin monitor bounds pass'
Assert-True (-not [WindowsComputerUseNative]::ValidateDxgiOutputBounds(-1920, 0, 0, 1080, 0, 0, 1920, 1080, [uint32]1920, [uint32]1080, 120, 100, 40, 30, [ref]$failReason)) 'Same-size shifted-origin monitor rejected'
Assert-Eq $failReason 'topology_changed' 'Same-size shifted-origin monitor reason=topology_changed'
Assert-True (-not [WindowsComputerUseNative]::ValidateDxgiOutputBounds(0, 0, 1920, 1080, 0, 0, 1920, 1080, [uint32]1920, [uint32]1080, [int]::MaxValue, 0, 10, 10, [ref]$failReason)) 'relX+width int32 overflow rejected'
Assert-Eq $failReason 'bounds_mismatch' 'relX+width overflow reason=bounds_mismatch'
Assert-True (-not [WindowsComputerUseNative]::ValidateDxgiOutputBounds(0, 0, 8192, 8192, 0, 0, 8192, 8192, [uint32]8192, [uint32]8192, 0, 0, 8192, 8192, [ref]$failReason)) 'Pixel count > 33554432 rejected'
Assert-Eq $failReason 'bounds_exceed_limit' 'Pixel count > 33554432 reason=bounds_exceed_limit'

Assert-True ([WindowsComputerUseNative]::ValidateMappedRowPitch(64, 32, [uint32](64 * 8), [uint32]0, 8)) 'Exact RowPitch with DepthPitch=0 passes'
Assert-True ([WindowsComputerUseNative]::ValidateMappedRowPitch(64, 32, [uint32]1024, [uint32](31 * 1024 + 512), 8)) 'Padded RowPitch within DepthPitch passes'
Assert-True (-not [WindowsComputerUseNative]::ValidateMappedRowPitch(64, 32, [uint32]256, [uint32]0, 8)) 'RowPitch < width*8 rejected'
Assert-True (-not [WindowsComputerUseNative]::ValidateMappedRowPitch(64, 32, [uint32]1024, [uint32](31 * 1024 + 511), 8)) 'DepthPitch smaller than last row end rejected'

# 1.7 CaptureDxgiOutputRegion extreme-input entry validation (returns before creating any GPU resource)
$emptyRegs = @([WindowsComputerUseNative]::GetMonitorHdrRegionsForRect(0, 0, 0, 0))
Assert-Eq $emptyRegs.Count 0 'Zero-size rect returns empty regions'
$badBounds = [WindowsComputerUseNative]::CaptureDxgiOutputRegion('', 0, 0, 1920, 1080, 0, 0, 16, 16, 1000, 1, 20)
Assert-True (-not $badBounds.Ok) 'Empty device fails cleanly'
Assert-Eq $badBounds.Reason 'invalid_bounds' 'Empty device reason=invalid_bounds'

$ovfX = [WindowsComputerUseNative]::CaptureDxgiOutputRegion('\\.\DISPLAY1', 0, 0, 1920, 1080, [int]::MaxValue, 0, 10, 10, 1000, 1, 20)
Assert-True (-not $ovfX.Ok) 'relX=MaxValue overflow fails at entry'
Assert-Eq $ovfX.Reason 'invalid_bounds' 'relX overflow reason=invalid_bounds'

$ovfY = [WindowsComputerUseNative]::CaptureDxgiOutputRegion('\\.\DISPLAY1', 0, 0, 1920, 1080, 0, [int]::MaxValue, 10, 10, 1000, 1, 20)
Assert-True (-not $ovfY.Ok) 'relY=MaxValue overflow fails at entry'
Assert-Eq $ovfY.Reason 'invalid_bounds' 'relY overflow reason=invalid_bounds'

$tooBig = [WindowsComputerUseNative]::CaptureDxgiOutputRegion('\\.\DISPLAY1', 0, 0, 10000, 10000, 0, 0, 8192, 8192, 1000, 1, 20)
Assert-True (-not $tooBig.Ok) '8192x8192 exceeds 33554432 pixel limit at entry'
Assert-Eq $tooBig.Reason 'bounds_exceed_limit' 'Excessive pixels reason=bounds_exceed_limit'

$badSdrLow = [WindowsComputerUseNative]::CaptureDxgiOutputRegion('\\.\DISPLAY1', 0, 0, 1920, 1080, 0, 0, 16, 16, 0, 1, 20)
Assert-True (-not $badSdrLow.Ok) 'Zero SDR white level rejected at entry'
Assert-Eq $badSdrLow.Reason 'invalid_sdr_white_level' 'Zero SDR white level reason=invalid_sdr_white_level'

$badSdrHigh = [WindowsComputerUseNative]::CaptureDxgiOutputRegion('\\.\DISPLAY1', 0, 0, 1920, 1080, 0, 0, 16, 16, 20000, 1, 20)
Assert-True (-not $badSdrHigh.Ok) 'Out-of-range SDR white level rejected at entry'
Assert-Eq $badSdrHigh.Reason 'invalid_sdr_white_level' 'Out-of-range SDR white level reason=invalid_sdr_white_level'

$missingDev = [WindowsComputerUseNative]::CaptureDxgiOutputRegion('\\.\DISPLAY_NONEXISTENT_999', 0, 0, 1920, 1080, 0, 0, 16, 16, 1000, 1, 20)
Assert-True (-not $missingDev.Ok) 'Missing display fails cleanly'
Assert-Eq $missingDev.Reason 'output_not_found' 'Missing display reason=output_not_found'

# 1.8 Live host probe: test shifted-origin rejection + honest hardware-dependent Output6/DXGI behavior
$liveRegs = @([WindowsComputerUseNative]::GetMonitorHdrRegionsForRect(0, 0, 64, 64))
$physicalHdrHardwareCovered = $false
$liveShiftedOriginRejected = $false
$liveHostReason = 'no_monitor'
$liveHostColorSpace = -1
if ($liveRegs.Count -gt 0 -and -not [string]::IsNullOrWhiteSpace($liveRegs[0].DeviceName)) {
  $r0 = $liveRegs[0]
  $mL = [int]$r0.MonitorLeft; $mT = [int]$r0.MonitorTop
  $mR = $mL + [int]$r0.MonitorWidth; $mB = $mT + [int]$r0.MonitorHeight
  $rx = [Math]::Max(0, [int]($r0.InterLeft - $mL))
  $ry = [Math]::Max(0, [int]($r0.InterTop - $mT))
  $rw = [Math]::Min(64, [int]$r0.InterWidth)
  $rh = [Math]::Min(64, [int]$r0.InterHeight)

  # Same device name & same width/height, shifted origin (+100, 0) MUST be rejected as topology_changed
  $shiftedRes = [WindowsComputerUseNative]::CaptureDxgiOutputRegion($r0.DeviceName, ($mL + 100), $mT, ($mR + 100), $mB, $rx, $ry, $rw, $rh, 1000, 1, 20)
  Assert-True (-not $shiftedRes.Ok) 'Live monitor with shifted origin must fail'
  Assert-Eq $shiftedRes.Reason 'topology_changed' 'Live monitor shifted origin reason=topology_changed'
  $liveShiftedOriginRejected = $true

  $sdrParam = if ($r0.SdrWhiteLevelValid -and $r0.SdrWhiteLevelRaw -ge 1000) { [uint32]$r0.SdrWhiteLevelRaw } else { [uint32]1000 }
  $liveRes = [WindowsComputerUseNative]::CaptureDxgiOutputRegion($r0.DeviceName, $mL, $mT, $mR, $mB, $rx, $ry, $rw, $rh, $sdrParam, 2, 50)
  $liveHostReason = $liveRes.Reason
  $liveHostColorSpace = $liveRes.OutputColorSpace
  if ($liveRes.Ok) {
    Assert-Eq $liveRes.OutputColorSpace 12 'Ok DXGI capture requires Output6 G2084_P2020 colorspace (12)'
    Assert-Eq $liveRes.TextureFormat 10 'Ok DXGI capture requires FP16 texture format (10)'
    Assert-True $liveRes.IsToneMapped 'Ok DXGI capture must be tone-mapped'
    Assert-Eq $liveRes.BgraPixels.Length ($rw * $rh * 4) 'Live FP16 tone-mapped byte count exact'
    $physicalHdrHardwareCovered = $true
  } else {
    Assert-True (-not $liveRes.IsToneMapped) 'Failed live DXGI capture must never claim IsToneMapped=true'
    if ($liveRes.OutputColorSpace -eq 0) {
      Assert-Eq $liveRes.Reason 'non_hdr_colorspace' 'SDR Output6 colorspace (0) rejected with non_hdr_colorspace'
    }
  }
}

@{
  passed = $true
  desc1Size = $desc1Size
  liveRegions = $liveRegs.Count
  liveShiftedOriginRejected = $liveShiftedOriginRejected
  liveHostReason = $liveHostReason
  liveHostColorSpace = $liveHostColorSpace
  physicalHdrHardwareCovered = $physicalHdrHardwareCovered
} | ConvertTo-Json -Compress
`, 'utf8');

  const r1 = spawnSync(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', nativeTestPs, '-RepoRoot', repoRoot], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60000,
  });
  assert.equal(r1.status, 0, `native test failed:\nSTDOUT: ${r1.stdout}\nSTDERR: ${r1.stderr}`);
  const nativeSummary = JSON.parse(r1.stdout.trim().split(/\r?\n/).at(-1));
  assert.equal(nativeSummary.passed, true);

  // 2. PowerShell routing, ACM/v1/white-level gating, shifted-origin topology rejection, and DXGI->GDI guard re-check
  const routingTestPs = path.join(scratch, 'test-routing.ps1');
  writeFileSync(routingTestPs, String.raw`
param([string]$UiaPath)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

function Assert-True([bool]$Cond, [string]$Msg) {
  if (-not $Cond) { throw "ASSERT_TRUE FAILED: $Msg" }
}
function Assert-Eq($Actual, $Expected, [string]$Msg) {
  if ($Actual -ne $Expected) { throw "ASSERT_EQ FAILED: $Msg (expected=$Expected, actual=$Actual)" }
}

$src = [IO.File]::ReadAllText($UiaPath, [Text.Encoding]::UTF8)
$tok = $null; $err = $null
$ast = [Management.Automation.Language.Parser]::ParseInput($src, [ref]$tok, [ref]$err)
Assert-Eq $err.Count 0 'AST parse clean'
foreach ($fnName in @('Convert-BgraBytesToBitmap', 'Test-MonitorRegionsTopologyMatch', 'Capture-ScreenRectWithHdrSupport')) {
  $fnAst = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $fnName }, $true)
  Assert-True ($null -ne $fnAst) "Found function $fnName"
  Invoke-Expression $fnAst.Extent.Text
}
function Invoke-Safe { param([scriptblock]$Block, $Default = $null) try { & $Block } catch { $Default } }

Add-Type -TypeDefinition @'
using System;
public static class WindowsComputerUseNative {
  public sealed class MonitorHdrRegion {
    public string DeviceName;
    public int MonitorLeft, MonitorTop, MonitorWidth, MonitorHeight;
    public int InterLeft, InterTop, InterWidth, InterHeight;
    public bool IsHdrActive, IsHdrConfirmed, IsAcmWcgSdr, SdrWhiteLevelValid;
    public uint SdrWhiteLevelRaw;
    public double SdrWhiteNits;
  }
  public sealed class DxgiHdrCaptureResult {
    public bool Ok, IsToneMapped;
    public int TextureFormat, OutputColorSpace, Rotation, Width, Height, HResult;
    public bool ProtectedContentMaskedOut;
    public string Reason;
    public byte[] BgraPixels;
  }
  public static MonitorHdrRegion[] MockRegions = new MonitorHdrRegion[0];
  public static MonitorHdrRegion[] MockPostRegions = null;
  public static int RegionsQueryCount = 0;
  public static bool MockDxgiSucceed = true;
  public static bool MockDxgiToneMapped = true;
  public static string MockDxgiFailReason = "non_fp16_format";
  public static byte MockFillB = 10, MockFillG = 200, MockFillR = 50;
  public static int DxgiCallCount = 0;
  public static string LastDevice = "";
  public static int LastExpL = 0, LastExpT = 0, LastExpR = 0, LastExpB = 0;
  public static int LastRelX = -1, LastRelY = -1, LastW = -1, LastH = -1;
  public static Action OnDxgiCall = null;

  public static MonitorHdrRegion[] GetMonitorHdrRegionsForRect(int x, int y, int w, int h) {
    RegionsQueryCount++;
    if (RegionsQueryCount >= 2 && MockPostRegions != null) return MockPostRegions;
    return MockRegions;
  }
  public static DxgiHdrCaptureResult CaptureDxgiOutputRegion(
    string dev, int expL, int expT, int expR, int expB,
    int rx, int ry, int w, int h, uint sdrRaw, int attempts, int timeoutMs) {
    DxgiCallCount++;
    LastDevice = dev;
    LastExpL = expL; LastExpT = expT; LastExpR = expR; LastExpB = expB;
    LastRelX = rx; LastRelY = ry; LastW = w; LastH = h;
    if (OnDxgiCall != null) OnDxgiCall();
    var r = new DxgiHdrCaptureResult();
    r.Ok = MockDxgiSucceed;
    r.IsToneMapped = MockDxgiSucceed && MockDxgiToneMapped;
    r.OutputColorSpace = MockDxgiSucceed ? 12 : 0;
    r.Width = w; r.Height = h;
    r.Reason = r.Ok ? "ok" : MockDxgiFailReason;
    if (r.Ok) {
      r.BgraPixels = new byte[w * h * 4];
      for (int i = 0; i < w * h; i++) {
        r.BgraPixels[i * 4] = MockFillB;
        r.BgraPixels[i * 4 + 1] = MockFillG;
        r.BgraPixels[i * 4 + 2] = MockFillR;
        r.BgraPixels[i * 4 + 3] = 255;
      }
    }
    return r;
  }
}
'@

function New-Region(
  [string]$Dev, [int]$ML, [int]$MT, [int]$MW, [int]$MH,
  [int]$IL, [int]$IT, [int]$IW, [int]$IH,
  [bool]$Hdr, [uint32]$Raw = 3000,
  [bool]$Confirmed = $true, [bool]$Acm = $false, [bool]$SdrValid = $true
) {
  $r = New-Object WindowsComputerUseNative+MonitorHdrRegion
  $r.DeviceName = $Dev; $r.MonitorLeft = $ML; $r.MonitorTop = $MT; $r.MonitorWidth = $MW; $r.MonitorHeight = $MH
  $r.InterLeft = $IL; $r.InterTop = $IT; $r.InterWidth = $IW; $r.InterHeight = $IH
  $r.IsHdrActive = $Hdr; $r.IsHdrConfirmed = ($Hdr -and $Confirmed); $r.IsAcmWcgSdr = $Acm
  $r.SdrWhiteLevelValid = $SdrValid; $r.SdrWhiteLevelRaw = $(if ($SdrValid) { $Raw } else { [uint32]0 })
  $r.SdrWhiteNits = $(if ($SdrValid) { ($Raw / 1000.0) * 80.0 } else { 0.0 })
  return $r
}

function Reset-Mocks {
  [WindowsComputerUseNative]::DxgiCallCount = 0
  [WindowsComputerUseNative]::RegionsQueryCount = 0
  [WindowsComputerUseNative]::MockPostRegions = $null
  [WindowsComputerUseNative]::MockDxgiSucceed = $true
  [WindowsComputerUseNative]::MockDxgiToneMapped = $true
  [WindowsComputerUseNative]::MockDxgiFailReason = 'non_fp16_format'
  [WindowsComputerUseNative]::OnDxgiCall = $null
}

# Case A: SDR monitor -> 0 DXGI calls
Reset-Mocks
[WindowsComputerUseNative]::MockRegions = @(New-Region '\\.\DISPLAY1' 0 0 1920 1080 10 20 32 24 $false 1000)
$resA = Capture-ScreenRectWithHdrSupport -X 10 -Y 20 -Width 32 -Height 24
try {
  Assert-Eq ([WindowsComputerUseNative]::DxgiCallCount) 0 'SDR monitor skips DXGI'
  Assert-True (-not $resA.hdrActive) 'SDR monitor hdrActive=false'
  Assert-True (-not $resA.hdrToneMapped) 'SDR monitor hdrToneMapped=false'
} finally { $resA.bitmap.Dispose() }

# Case A2 (P2-1): Win11 ACM WCG-SDR monitor -> 0 DXGI calls, hdrActive=false
Reset-Mocks
[WindowsComputerUseNative]::MockRegions = @(New-Region '\\.\DISPLAY1' 0 0 1920 1080 10 20 32 24 $false 1000 $false $true $true)
$resA2 = Capture-ScreenRectWithHdrSupport -X 10 -Y 20 -Width 32 -Height 24
try {
  Assert-Eq ([WindowsComputerUseNative]::DxgiCallCount) 0 'ACM WCG-SDR skips DXGI completely'
  Assert-True (-not $resA2.hdrActive) 'ACM WCG-SDR does not report hdrActive'
  Assert-True (-not $resA2.hdrToneMapped) 'ACM WCG-SDR hdrToneMapped=false'
} finally { $resA2.bitmap.Dispose() }

# Case A3 (P2-1): Ambiguous v1 HDR (IsHdrActive=true, IsHdrConfirmed=false) -> skips DXGI, keeps warning
Reset-Mocks
[WindowsComputerUseNative]::MockRegions = @(New-Region '\\.\DISPLAY1' 0 0 1920 1080 0 0 32 24 $true 3000 $false $false $true)
$resA3 = Capture-ScreenRectWithHdrSupport -X 0 -Y 0 -Width 32 -Height 24
try {
  Assert-Eq ([WindowsComputerUseNative]::DxgiCallCount) 0 'Unconfirmed v1 HDR skips DXGI'
  Assert-True $resA3.hdrActive 'Unconfirmed v1 HDR keeps hdrActive=true warning'
  Assert-True (-not $resA3.hdrToneMapped) 'Unconfirmed v1 HDR never suppresses warning'
} finally { $resA3.bitmap.Dispose() }

# Case A4 (P2-1): Confirmed HDR with failed SDR white-level query -> skips DXGI, keeps warning, no fake 80 nits
Reset-Mocks
[WindowsComputerUseNative]::MockRegions = @(New-Region '\\.\DISPLAY1' 0 0 1920 1080 0 0 32 24 $true 1000 $true $false $false)
$resA4 = Capture-ScreenRectWithHdrSupport -X 0 -Y 0 -Width 32 -Height 24
try {
  Assert-Eq ([WindowsComputerUseNative]::DxgiCallCount) 0 'Invalid SDR white level skips DXGI'
  Assert-True $resA4.hdrActive 'Invalid SDR white level retains hdrActive=true'
  Assert-True (-not $resA4.hdrToneMapped) 'Invalid SDR white level does not claim hdrToneMapped=true'
  Assert-True ($null -eq $resA4.hdrSdrWhiteNits) 'Invalid SDR white level does not fabricate 80 nits'
} finally { $resA4.bitmap.Dispose() }

# Case B: Single confirmed HDR monitor with negative left coordinate -> passes exact 4 physical edges
Reset-Mocks
[WindowsComputerUseNative]::MockFillR = 55; [WindowsComputerUseNative]::MockFillG = 190; [WindowsComputerUseNative]::MockFillB = 15
[WindowsComputerUseNative]::MockRegions = @(New-Region '\\.\DISPLAY2' -1920 0 1920 1080 -1800 100 40 30 $true 3000)
$resB = Capture-ScreenRectWithHdrSupport -X -1800 -Y 100 -Width 40 -Height 30
try {
  Assert-Eq ([WindowsComputerUseNative]::DxgiCallCount) 1 'Single HDR invokes DXGI once'
  Assert-Eq ([WindowsComputerUseNative]::LastDevice) '\\.\DISPLAY2' 'Matches target HDR device'
  Assert-Eq ([WindowsComputerUseNative]::LastExpL) -1920 'Expected left=-1920'
  Assert-Eq ([WindowsComputerUseNative]::LastExpT) 0 'Expected top=0'
  Assert-Eq ([WindowsComputerUseNative]::LastExpR) 0 'Expected right=0'
  Assert-Eq ([WindowsComputerUseNative]::LastExpB) 1080 'Expected bottom=1080'
  Assert-Eq ([WindowsComputerUseNative]::LastRelX) 120 'Negative monitor coord -> relX=120'
  Assert-Eq ([WindowsComputerUseNative]::LastRelY) 100 'relY=100'
  Assert-True $resB.hdrActive 'Single HDR hdrActive=true'
  Assert-True $resB.hdrToneMapped 'Single HDR hdrToneMapped=true'
  Assert-Eq $resB.hdrSdrWhiteNits 240.0 'SdrWhiteNits=240'
  $px = $resB.bitmap.GetPixel(10, 10)
  Assert-Eq $px.R ([byte]55) 'Tone-mapped R pixel'
  Assert-Eq $px.G ([byte]190) 'Tone-mapped G pixel'
  Assert-Eq $px.B ([byte]15) 'Tone-mapped B pixel'
} finally { $resB.bitmap.Dispose() }

# Case C: Single HDR DXGI failure -> clean GDI fallback, hdrActive=true, hdrToneMapped=false
Reset-Mocks
[WindowsComputerUseNative]::MockDxgiSucceed = $false
[WindowsComputerUseNative]::MockRegions = @(New-Region '\\.\DISPLAY1' 0 0 1920 1080 0 0 32 24 $true 3000)
$resC = Capture-ScreenRectWithHdrSupport -X 0 -Y 0 -Width 32 -Height 24
try {
  Assert-Eq ([WindowsComputerUseNative]::DxgiCallCount) 1 'Attempted DXGI once'
  Assert-True $resC.hdrActive 'Fallback preserves hdrActive=true'
  Assert-True (-not $resC.hdrToneMapped) 'Fallback sets hdrToneMapped=false'
} finally { $resC.bitmap.Dispose() }

# Case D: Mixed SDR (0..20) + HDR (20..40) spanning rect -> only HDR half replaced
Reset-Mocks
[WindowsComputerUseNative]::MockFillR = 12; [WindowsComputerUseNative]::MockFillG = 234; [WindowsComputerUseNative]::MockFillB = 98
[WindowsComputerUseNative]::MockRegions = @(
  (New-Region '\\.\DISPLAY1' 0 0 20 100 0 0 20 24 $false 1000),
  (New-Region '\\.\DISPLAY2' 20 0 100 100 20 0 20 24 $true 3000)
)
$resD = Capture-ScreenRectWithHdrSupport -X 0 -Y 0 -Width 40 -Height 24
try {
  Assert-Eq ([WindowsComputerUseNative]::DxgiCallCount) 1 'Mixed multi-monitor calls DXGI only for HDR monitor'
  Assert-True $resD.hdrActive 'Mixed capture hdrActive=true'
  Assert-True $resD.hdrToneMapped 'Mixed capture hdrToneMapped=true when all HDR regions mapped'
  $pxHdr = $resD.bitmap.GetPixel(25, 10)
  Assert-Eq $pxHdr.R ([byte]12) 'HDR half pixel R composited at x=25'
  Assert-Eq $pxHdr.G ([byte]234) 'HDR half pixel G composited at x=25'
  Assert-Eq $pxHdr.B ([byte]98) 'HDR half pixel B composited at x=25'
} finally { $resD.bitmap.Dispose() }

# Case E: WCU_DISABLE_HDR_DXGI=1 bypasses DXGI cleanly
Reset-Mocks
$env:WCU_DISABLE_HDR_DXGI = '1'
[WindowsComputerUseNative]::MockRegions = @(New-Region '\\.\DISPLAY1' 0 0 1920 1080 0 0 32 24 $true 3000)
$resE = Capture-ScreenRectWithHdrSupport -X 0 -Y 0 -Width 32 -Height 24
$env:WCU_DISABLE_HDR_DXGI = $null
try {
  Assert-Eq ([WindowsComputerUseNative]::DxgiCallCount) 0 'WCU_DISABLE_HDR_DXGI=1 skips DXGI'
  Assert-True $resE.hdrActive 'Disabled DXGI still flags hdrActive=true'
  Assert-True (-not $resE.hdrToneMapped) 'Disabled DXGI sets hdrToneMapped=false'
} finally { $resE.bitmap.Dispose() }

# Case F: Mixed SDR+HDR where HDR capture fails -> hdrActive=true, hdrToneMapped=false
Reset-Mocks
[WindowsComputerUseNative]::MockDxgiSucceed = $false
[WindowsComputerUseNative]::MockRegions = @(
  (New-Region '\\.\DISPLAY1' 0 0 20 100 0 0 20 24 $false 1000),
  (New-Region '\\.\DISPLAY2' 20 0 100 100 20 0 20 24 $true 3000)
)
$resF = Capture-ScreenRectWithHdrSupport -X 0 -Y 0 -Width 40 -Height 24
try {
  Assert-Eq ([WindowsComputerUseNative]::DxgiCallCount) 1 'Mixed fallback calls DXGI for HDR slice'
  Assert-True $resF.hdrActive 'Mixed fallback preserves hdrActive=true'
  Assert-True (-not $resF.hdrToneMapped) 'Mixed fallback sets hdrToneMapped=false when HDR slice fails'
} finally { $resF.bitmap.Dispose() }

# Case G1 (P1-2): Same-name same-size monitor shifts origin (-1920->0) -> DXGI reports topology_changed -> aborts cleanly
Reset-Mocks
[WindowsComputerUseNative]::MockDxgiSucceed = $false
[WindowsComputerUseNative]::MockDxgiFailReason = 'topology_changed'
[WindowsComputerUseNative]::MockRegions = @(New-Region '\\.\DISPLAY2' -1920 0 1920 1080 -1800 100 40 30 $true 3000)
$g1Caught = $false
try {
  $null = Capture-ScreenRectWithHdrSupport -X -1800 -Y 100 -Width 40 -Height 30
} catch {
  if ($_.Exception.Message -match '^WCU_DISPLAY_TOPOLOGY_CHANGED:') { $g1Caught = $true } else { throw }
}
Assert-True $g1Caught 'Single HDR topology_changed aborts with WCU_DISPLAY_TOPOLOGY_CHANGED instead of falling back to stale coords'

# Case G2 (P1-2): Post-capture same-name same-size origin shift detected after DXGI frame -> aborts cleanly
Reset-Mocks
[WindowsComputerUseNative]::MockRegions = @(New-Region '\\.\DISPLAY2' -1920 0 1920 1080 -1800 100 40 30 $true 3000)
[WindowsComputerUseNative]::MockPostRegions = @(New-Region '\\.\DISPLAY2' 0 0 1920 1080 120 100 40 30 $true 3000)
$g2Caught = $false
try {
  $null = Capture-ScreenRectWithHdrSupport -X -1800 -Y 100 -Width 40 -Height 30
} catch {
  if ($_.Exception.Message -match '^WCU_DISPLAY_TOPOLOGY_CHANGED:') { $g2Caught = $true } else { throw }
}
Assert-True $g2Caught 'Post-capture same-name shifted-origin aborts with WCU_DISPLAY_TOPOLOGY_CHANGED'

# Case G3 (P1-2): Multi-monitor mixed SDR+HDR origin shift during DXGI -> aborts cleanly, never composites stale frame
Reset-Mocks
[WindowsComputerUseNative]::MockRegions = @(
  (New-Region '\\.\DISPLAY1' 0 0 20 100 0 0 20 24 $false 1000),
  (New-Region '\\.\DISPLAY2' 20 0 100 100 20 0 20 24 $true 3000)
)
[WindowsComputerUseNative]::MockPostRegions = @(
  (New-Region '\\.\DISPLAY1' 0 0 20 100 0 0 20 24 $false 1000),
  (New-Region '\\.\DISPLAY2' 100 0 100 100 20 0 20 24 $true 3000)
)
$g3Caught = $false
try {
  $null = Capture-ScreenRectWithHdrSupport -X 0 -Y 0 -Width 40 -Height 24
} catch {
  if ($_.Exception.Message -match '^WCU_DISPLAY_TOPOLOGY_CHANGED:') { $g3Caught = $true } else { throw }
}
Assert-True $g3Caught 'Multi-monitor post-capture topology drift aborts without returning mixed stale pixels'

# Case H (P1-1): Guard re-check runs BEFORE GDI fallback after DXGI failure
Reset-Mocks
[WindowsComputerUseNative]::MockDxgiSucceed = $false
[WindowsComputerUseNative]::MockRegions = @(New-Region '\\.\DISPLAY1' 0 0 1920 1080 0 0 32 24 $true 3000)
$curtainMidDxgi = $false
$guardCallsH = 0
[WindowsComputerUseNative]::OnDxgiCall = { $script:curtainMidDxgi = $true }
$hCaught = $false
try {
  $null = Capture-ScreenRectWithHdrSupport -X 0 -Y 0 -Width 32 -Height 24 -GuardCheck {
    $script:guardCallsH++
    if ($script:curtainMidDxgi) { throw 'WCU_PRIVACY_CURTAIN_ACTIVE: privacy curtain activated during DXGI wait' }
  }
} catch {
  if ($_.Exception.Message -match '^WCU_PRIVACY_CURTAIN_ACTIVE:') { $hCaught = $true } else { throw }
}
Assert-True $hCaught 'Guard re-check after DXGI failure aborts before GDI fallback'
Assert-True ($guardCallsH -ge 2) "GuardCheck invoked before DXGI and before GDI fallback (calls=$guardCallsH)"

# Case I1 (P2): Same monitor turns HDR OFF mid-capture -> rejects stale tone-mapped frame
Reset-Mocks
[WindowsComputerUseNative]::MockRegions = @(New-Region '\\.\DISPLAY1' 0 0 1920 1080 0 0 32 24 $true 3000)
[WindowsComputerUseNative]::MockPostRegions = @(New-Region '\\.\DISPLAY1' 0 0 1920 1080 0 0 32 24 $false 1000)
$i1Caught = $false
try {
  $null = Capture-ScreenRectWithHdrSupport -X 0 -Y 0 -Width 32 -Height 24
} catch {
  if ($_.Exception.Message -match '^WCU_DISPLAY_TOPOLOGY_CHANGED:') { $i1Caught = $true } else { throw }
}
Assert-True $i1Caught 'Mid-capture HDR toggled OFF discards stale frame and throws WCU_DISPLAY_TOPOLOGY_CHANGED'

# Case I2 (P2): Same monitor changes SdrWhiteLevelRaw (3000 -> 5000) mid-capture -> rejects stale calibration
Reset-Mocks
[WindowsComputerUseNative]::MockRegions = @(New-Region '\\.\DISPLAY1' 0 0 1920 1080 0 0 32 24 $true 3000)
[WindowsComputerUseNative]::MockPostRegions = @(New-Region '\\.\DISPLAY1' 0 0 1920 1080 0 0 32 24 $true 5000)
$i2Caught = $false
try {
  $null = Capture-ScreenRectWithHdrSupport -X 0 -Y 0 -Width 32 -Height 24
} catch {
  if ($_.Exception.Message -match '^WCU_DISPLAY_TOPOLOGY_CHANGED:') { $i2Caught = $true } else { throw }
}
Assert-True $i2Caught 'Mid-capture SDR white level change (3000->5000) discards stale tone-map'

# Case J1 (P1-1): Single-monitor DXGI timeout + display swapped to DISPLAY2 at identical coords -> aborts before GDI
Reset-Mocks
[WindowsComputerUseNative]::MockDxgiSucceed = $false
[WindowsComputerUseNative]::MockDxgiFailReason = 'timeout'
[WindowsComputerUseNative]::MockRegions = @(New-Region '\\.\DISPLAY1' 0 0 1920 1080 0 0 32 24 $true 3000)
[WindowsComputerUseNative]::OnDxgiCall = {
  [WindowsComputerUseNative]::MockPostRegions = @(New-Region '\\.\DISPLAY2' 0 0 1920 1080 0 0 32 24 $true 3000)
}
$j1Caught = $false
try {
  $null = Capture-ScreenRectWithHdrSupport -X 0 -Y 0 -Width 32 -Height 24
} catch {
  if ($_.Exception.Message -match '^WCU_DISPLAY_TOPOLOGY_CHANGED:') { $j1Caught = $true } else { throw }
}
Assert-True $j1Caught 'Timeout + swapped same-coords output aborts before GDI fallback'

# Case J2 (P1-1): Single-monitor DXGI output_not_found -> aborts cleanly instead of falling back to GDI
Reset-Mocks
[WindowsComputerUseNative]::MockDxgiSucceed = $false
[WindowsComputerUseNative]::MockDxgiFailReason = 'output_not_found'
[WindowsComputerUseNative]::MockRegions = @(New-Region '\\.\DISPLAY1' 0 0 1920 1080 0 0 32 24 $true 3000)
$j2Caught = $false
try {
  $null = Capture-ScreenRectWithHdrSupport -X 0 -Y 0 -Width 32 -Height 24
} catch {
  if ($_.Exception.Message -match '^WCU_DISPLAY_TOPOLOGY_CHANGED:') { $j2Caught = $true } else { throw }
}
Assert-True $j2Caught 'output_not_found aborts cleanly instead of falling back to stale GDI coords'

# Case J3 (P1-2): True inter-slice timing — curtain activates during slice 1 compositing (after slice 1 post-guard), before slice 2 DXGI read -> slice 2 never runs
Reset-Mocks
[WindowsComputerUseNative]::MockRegions = @(
  (New-Region '\\.\DISPLAY1' 0 0 20 100 0 0 20 24 $true 3000),
  (New-Region '\\.\DISPLAY2' 20 0 100 100 20 0 20 24 $true 3000)
)
$curtainBetweenSlices = $false
$origConvertSb = (Get-Item function:Convert-BgraBytesToBitmap).ScriptBlock
function script:Convert-BgraBytesToBitmap {
  param([byte[]]$BgraBytes, [int]$Width, [int]$Height)
  $bmpTmp = & $origConvertSb -BgraBytes $BgraBytes -Width $Width -Height $Height
  $script:curtainBetweenSlices = $true
  return $bmpTmp
}
$j3Caught = $false
try {
  $null = Capture-ScreenRectWithHdrSupport -X 0 -Y 0 -Width 40 -Height 24 -GuardCheck {
    if ($script:curtainBetweenSlices) { throw 'WCU_PRIVACY_CURTAIN_ACTIVE: curtain activated during slice 1 compositing before slice 2' }
  }
} catch {
  if ($_.Exception.Message -match '^WCU_PRIVACY_CURTAIN_ACTIVE:') { $j3Caught = $true } else { throw }
} finally {
  Set-Item function:Convert-BgraBytesToBitmap $origConvertSb
}
Assert-True $j3Caught 'Multi-monitor guard aborts between slice 1 compositing and slice 2 DXGI read'
Assert-Eq ([WindowsComputerUseNative]::DxgiCallCount) 1 '2nd DXGI slice never executes after inter-slice curtain activation'

@{ passed = $true; routingCases = 18 } | ConvertTo-Json -Compress
`, 'utf8');

  const r2 = spawnSync(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', routingTestPs, '-UiaPath', uiaPath], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60000,
  });
  assert.equal(r2.status, 0, `routing test failed:\nSTDOUT: ${r2.stdout}\nSTDERR: ${r2.stderr}`);
  const routingSummary = JSON.parse(r2.stdout.trim().split(/\r?\n/).at(-1));
  assert.equal(routingSummary.passed, true);

  // 3. Real Capture-Screenshot AST TOCTOU & No-Disk-Write regressions (P1-1: curtain, foreground cred, SkipGuardCheck, WindowOnly occluder)
  const toctouTestPs = path.join(scratch, 'test-toctou.ps1');
  writeFileSync(toctouTestPs, String.raw`
param([string]$UiaPath, [string]$ScratchDir)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

function Assert-True([bool]$Cond, [string]$Msg) {
  if (-not $Cond) { throw "ASSERT_TRUE FAILED: $Msg" }
}
function Assert-Eq($Actual, $Expected, [string]$Msg) {
  if ($Actual -ne $Expected) { throw "ASSERT_EQ FAILED: $Msg (expected=$Expected, actual=$Actual)" }
}

Add-Type -ReferencedAssemblies @('System.Drawing.dll') -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Drawing;

public static class ToctouGdiTracker {
  public static int CopyFromScreenCalls = 0;
  public static Action OnCopyFromScreen = null;
}
public sealed class ToctouFakeGraphics : IDisposable {
  public static ToctouFakeGraphics FromImage(Image img) { return new ToctouFakeGraphics(); }
  public void CopyFromScreen(int sx, int sy, int dx, int dy, Size sz) {
    ToctouGdiTracker.CopyFromScreenCalls++;
    if (ToctouGdiTracker.OnCopyFromScreen != null) ToctouGdiTracker.OnCopyFromScreen();
  }
  public void DrawImageUnscaled(Image img, int x, int y) { }
  public void DrawImage(Image img, int x, int y, int w, int h) { }
  public System.Drawing.Drawing2D.InterpolationMode InterpolationMode { get; set; }
  public void Dispose() { }
}
public static class WindowsComputerUseNative {
  public sealed class MonitorHdrRegion {
    public string DeviceName;
    public int MonitorLeft, MonitorTop, MonitorWidth, MonitorHeight;
    public int InterLeft, InterTop, InterWidth, InterHeight;
    public bool IsHdrActive, IsHdrConfirmed, IsAcmWcgSdr, SdrWhiteLevelValid;
    public uint SdrWhiteLevelRaw;
    public double SdrWhiteNits;
  }
  public sealed class DxgiHdrCaptureResult {
    public bool Ok, IsToneMapped;
    public int TextureFormat, OutputColorSpace, Rotation, Width, Height, HResult;
    public bool ProtectedContentMaskedOut;
    public string Reason;
    public byte[] BgraPixels;
  }
  public static long ForegroundHwnd = 100;
  public static long[] TopWins = new long[] { 100 };
  public static bool MockDxgiSucceed = true;
  public static string MockDxgiFailReason = "timeout";
  public static int DxgiCallCount = 0;
  public static int RegionsQueryCount = 0;
  public static MonitorHdrRegion[] MockRegions = new MonitorHdrRegion[0];
  public static MonitorHdrRegion[] MockPostRegions = null;
  public static Action<int> OnRegionsQuery = null;
  public static Action OnDxgiCall = null;

  public static int[] GetVirtualScreen() { return new int[] { 0, 0, 1920, 1080 }; }
  public static bool IsIconic(IntPtr h) { return false; }
  public static bool IsWindowVisible(IntPtr h) { return true; }
  public static bool IsWindowCloaked(IntPtr h) { return false; }
  public static bool IsZeroAlphaLayered(IntPtr h) { return false; }
  public static IntPtr GetForegroundWindow() { return new IntPtr(ForegroundHwnd); }
  public static IntPtr[] TopLevelWindows() {
    var arr = new IntPtr[TopWins.Length];
    for (int i = 0; i < TopWins.Length; i++) arr[i] = new IntPtr(TopWins[i]);
    return arr;
  }
  public static MonitorHdrRegion[] GetMonitorHdrRegionsForRect(int x, int y, int w, int h) {
    RegionsQueryCount++;
    if (OnRegionsQuery != null) OnRegionsQuery(RegionsQueryCount);
    if (RegionsQueryCount >= 2 && MockPostRegions != null) return MockPostRegions;
    return MockRegions;
  }
  public static DxgiHdrCaptureResult CaptureDxgiOutputRegion(
    string dev, int expL, int expT, int expR, int expB,
    int rx, int ry, int w, int h, uint sdrRaw, int attempts, int timeoutMs) {
    DxgiCallCount++;
    if (OnDxgiCall != null) OnDxgiCall();
    var r = new DxgiHdrCaptureResult();
    r.Ok = MockDxgiSucceed;
    r.IsToneMapped = MockDxgiSucceed;
    r.Width = w; r.Height = h;
    r.Reason = MockDxgiSucceed ? "ok" : MockDxgiFailReason;
    if (MockDxgiSucceed) {
      r.BgraPixels = new byte[w * h * 4];
      for (int i = 0; i < w * h; i++) {
        r.BgraPixels[i * 4] = 80; r.BgraPixels[i * 4 + 1] = 120; r.BgraPixels[i * 4 + 2] = 160; r.BgraPixels[i * 4 + 3] = 255;
      }
    }
    return r;
  }
}
'@

$src = [IO.File]::ReadAllText($UiaPath, [Text.Encoding]::UTF8)
$tok = $null; $err = $null
$ast = [Management.Automation.Language.Parser]::ParseInput($src, [ref]$tok, [ref]$err)
Assert-Eq $err.Count 0 'AST parse clean'

function Load-AstFunc([string]$Name, [scriptblock]$Transform = $null) {
  $fnAst = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $Name }, $true)
  Assert-True ($null -ne $fnAst) "Found AST function $Name"
  $txt = $fnAst.Extent.Text
  if ($null -ne $Transform) { $txt = & $Transform $txt }
  $txt = $txt -replace ("^function\s+" + [regex]::Escape($Name)), ("function script:" + $Name)
  Invoke-Expression $txt
}

foreach ($n in @('Get-Prop', 'Invoke-Safe', 'Assert-NoPrivacyCurtain', 'Assert-NotCredentialWindow', 'Convert-BgraBytesToBitmap', 'Test-MonitorRegionsTopologyMatch')) {
  Load-AstFunc $n
}
Load-AstFunc 'Capture-ScreenRectWithHdrSupport' { param($t) $t.Replace('[System.Drawing.Graphics]', '[ToctouFakeGraphics]') }
Load-AstFunc 'Capture-Screenshot' { param($t) $t.Replace('[System.Drawing.Graphics]', '[ToctouFakeGraphics]') }

# Controllable test probes
$script:CurtainOn = $false
$script:CredHwnds = @{ 200 = $true }
$script:OccluderAppeared = $false
$script:TestWinScreenCalls = 0
$script:OnTestWinScreen = $null
$script:PrintWindowCalls = 0
$script:PrintWindowReturnsBitmap = $true
$script:CredCheckCalls = 0
$script:CurtainCheckCalls = 0
$script:WinRect = @{ x = 10; y = 20; width = 32; height = 32 }

function script:Test-PrivacyCurtainActive {
  $script:CurtainCheckCalls++
  return [bool]$script:CurtainOn
}
function script:Test-IsCredentialWindow {
  param([long]$Hwnd = 0, [int]$ProcessId = 0, [string]$WindowTitle = '')
  $script:CredCheckCalls++
  return $script:CredHwnds.ContainsKey([int]$Hwnd)
}
function script:Get-ExtendedFrameBounds { param([long]$Hwnd) return $script:WinRect }
function script:Test-InputWindow {
  param([long]$Fg, [long]$Target, [switch]$AllowModalOwner)
  return ($Fg -eq $Target)
}
function script:Test-WindowScreenCapture {
  param([long]$Hwnd, [object]$Bounds, [object]$VirtualScreen)
  $script:TestWinScreenCalls++
  if ($null -ne $script:OnTestWinScreen) { & $script:OnTestWinScreen $script:TestWinScreenCalls }
  return (-not $script:OccluderAppeared)
}
function script:Try-PrintWindowCapture {
  param([long]$Hwnd, [int]$Width, [int]$Height)
  $script:PrintWindowCalls++
  if (-not $script:PrintWindowReturnsBitmap) { return $null }
  return (New-Object System.Drawing.Bitmap $Width, $Height, ([System.Drawing.Imaging.PixelFormat]::Format24bppRgb))
}
function script:Remove-OldScreenshots { }

function New-HdrRegion([int]$X, [int]$Y, [int]$W, [int]$H, [string]$Dev = '\\.\DISPLAY1', [bool]$Hdr = $true, [uint32]$Raw = 3000) {
  $r = New-Object WindowsComputerUseNative+MonitorHdrRegion
  $r.DeviceName = $Dev; $r.MonitorLeft = 0; $r.MonitorTop = 0; $r.MonitorWidth = 1920; $r.MonitorHeight = 1080
  $r.InterLeft = $X; $r.InterTop = $Y; $r.InterWidth = $W; $r.InterHeight = $H
  $r.IsHdrActive = $Hdr; $r.IsHdrConfirmed = $Hdr; $r.IsAcmWcgSdr = $false
  $r.SdrWhiteLevelValid = $true; $r.SdrWhiteLevelRaw = $Raw; $r.SdrWhiteNits = ($Raw / 1000.0) * 80.0
  return $r
}

function Reset-Toctou {
  $script:CurtainOn = $false
  $script:OccluderAppeared = $false
  $script:TestWinScreenCalls = 0
  $script:OnTestWinScreen = $null
  $script:PrintWindowCalls = 0
  $script:PrintWindowReturnsBitmap = $true
  $script:CredCheckCalls = 0
  $script:CurtainCheckCalls = 0
  [ToctouGdiTracker]::CopyFromScreenCalls = 0
  [ToctouGdiTracker]::OnCopyFromScreen = $null
  [WindowsComputerUseNative]::ForegroundHwnd = 100
  [WindowsComputerUseNative]::TopWins = @(100)
  [WindowsComputerUseNative]::MockDxgiSucceed = $true
  [WindowsComputerUseNative]::MockDxgiFailReason = 'timeout'
  [WindowsComputerUseNative]::DxgiCallCount = 0
  [WindowsComputerUseNative]::RegionsQueryCount = 0
  [WindowsComputerUseNative]::MockRegions = @(New-HdrRegion 10 20 32 32)
  [WindowsComputerUseNative]::MockPostRegions = $null
  [WindowsComputerUseNative]::OnRegionsQuery = $null
  [WindowsComputerUseNative]::OnDxgiCall = $null
}

$winEl = @{ nativeWindowHandle = [int64]100; processId = 1000; name = 'Notepad' }

# T1: Mid-capture Privacy Curtain activates during window screen-region HDR capture -> propagates out of broad catch, NO PrintWindow fallback, NO disk write
Reset-Toctou
$out1 = Join-Path $ScratchDir 't1-curtain.png'
[WindowsComputerUseNative]::OnDxgiCall = { $script:CurtainOn = $true }
$t1Caught = $false
try {
  $null = Capture-Screenshot -WindowElement $winEl -OutputPath $out1 -IncludeImageData:$false
} catch {
  if ($_.Exception.Message -match '^WCU_PRIVACY_CURTAIN_ACTIVE:') { $t1Caught = $true } else { throw }
}
Assert-True $t1Caught 'T1: mid-capture privacy curtain must throw WCU_PRIVACY_CURTAIN_ACTIVE'
Assert-Eq $script:PrintWindowCalls 0 'T1: must NOT fall back to PrintWindow on privacy curtain'
Assert-Eq ([ToctouGdiTracker]::CopyFromScreenCalls) 0 'T1: must NOT fall back to GDI on privacy curtain'
Assert-True (-not [IO.File]::Exists($out1)) 'T1: must write zero bytes to disk'

# T2: Mid-capture Credential Window becomes foreground during window screen-region capture -> throws WCU_CREDENTIAL_WINDOW_BLOCKED, NO PrintWindow fallback, NO disk write
Reset-Toctou
$out2 = Join-Path $ScratchDir 't2-cred-fg.png'
[WindowsComputerUseNative]::OnDxgiCall = { [WindowsComputerUseNative]::ForegroundHwnd = 200 }
$t2Caught = $false
try {
  $null = Capture-Screenshot -WindowElement $winEl -OutputPath $out2 -IncludeImageData:$false
} catch {
  if ($_.Exception.Message -match '^WCU_CREDENTIAL_WINDOW_BLOCKED') { $t2Caught = $true } else { throw }
}
Assert-True $t2Caught 'T2: mid-capture foreground credential window must throw WCU_CREDENTIAL_WINDOW_BLOCKED'
Assert-Eq $script:PrintWindowCalls 0 'T2: must NOT fall back to PrintWindow when credential window takes foreground'
Assert-Eq ([ToctouGdiTracker]::CopyFromScreenCalls) 0 'T2: must NOT fall back to GDI'
Assert-True (-not [IO.File]::Exists($out2)) 'T2: must write zero bytes to disk'

# T3: -SkipGuardCheck call chain (snapshot / internal caller) still re-checks curtain & credential window before returning/writing
Reset-Toctou
$out3 = Join-Path $ScratchDir 't3-skipguard.png'
[WindowsComputerUseNative]::OnDxgiCall = { $script:CurtainOn = $true }
$t3Caught = $false
try {
  $null = Capture-Screenshot -WindowElement $winEl -OutputPath $out3 -IncludeImageData:$false -SkipGuardCheck
} catch {
  if ($_.Exception.Message -match '^WCU_PRIVACY_CURTAIN_ACTIVE:') { $t3Caught = $true } else { throw }
}
Assert-True $t3Caught 'T3a: -SkipGuardCheck still blocks mid-capture privacy curtain before disk write'
Assert-True (-not [IO.File]::Exists($out3)) 'T3a: zero disk write'

Reset-Toctou
$out3b = Join-Path $ScratchDir 't3b-skipguard-cred.png'
[WindowsComputerUseNative]::OnDxgiCall = { [WindowsComputerUseNative]::ForegroundHwnd = 200 }
$t3bCaught = $false
try {
  $null = Capture-Screenshot -WindowElement $winEl -OutputPath $out3b -IncludeImageData:$false -SkipGuardCheck
} catch {
  if ($_.Exception.Message -match '^WCU_CREDENTIAL_WINDOW_BLOCKED') { $t3bCaught = $true } else { throw }
}
Assert-True $t3bCaught 'T3b: -SkipGuardCheck still blocks mid-capture foreground credential window before disk write'
Assert-True (-not [IO.File]::Exists($out3b)) 'T3b: zero disk write'

# T4: DXGI times out and privacy curtain activates before GDI fallback -> GDI CopyFromScreen MUST NOT run, zero disk write
Reset-Toctou
$out4 = Join-Path $ScratchDir 't4-dxgi-fail-curtain.png'
[WindowsComputerUseNative]::MockDxgiSucceed = $false
[WindowsComputerUseNative]::OnDxgiCall = { $script:CurtainOn = $true }
$t4Caught = $false
try {
  $null = Capture-Screenshot -WindowElement $winEl -OutputPath $out4 -IncludeImageData:$false
} catch {
  if ($_.Exception.Message -match '^WCU_PRIVACY_CURTAIN_ACTIVE:') { $t4Caught = $true } else { throw }
}
Assert-True $t4Caught 'T4: DXGI timeout + mid-wait curtain must abort before GDI fallback'
Assert-Eq ([ToctouGdiTracker]::CopyFromScreenCalls) 0 'T4: GDI CopyFromScreen must not execute after curtain activates'
Assert-Eq $script:PrintWindowCalls 0 'T4: PrintWindow must not execute after curtain activates'
Assert-True (-not [IO.File]::Exists($out4)) 'T4: zero disk write'

# T5a: -WindowOnly with non-activating topmost occluder appearing mid-capture (focus & rect unchanged) -> discards screen-region, falls back ONLY to safe PrintWindow
Reset-Toctou
$out5a = Join-Path $ScratchDir 't5a-occluder-pw.png'
[WindowsComputerUseNative]::OnDxgiCall = { $script:OccluderAppeared = $true }
$res5a = Capture-Screenshot -WindowElement $winEl -WindowOnly -OutputPath $out5a -IncludeImageData:$false
Assert-Eq $script:TestWinScreenCalls 2 'T5a: Test-WindowScreenCapture must be re-run before accepting screen pixels'
Assert-Eq $res5a.method 'printwindow' 'T5a: occluded screen pixels discarded; falls back only to safe PrintWindow'
Assert-Eq $script:PrintWindowCalls 1 'T5a: PrintWindow used as safe fallback'

# T5b: -WindowOnly with non-activating occluder AND PrintWindow unavailable -> throws WCU_VISUAL_CAPTURE, zero disk write
Reset-Toctou
$out5b = Join-Path $ScratchDir 't5b-occluder-fail.png'
$script:PrintWindowReturnsBitmap = $false
[WindowsComputerUseNative]::OnDxgiCall = { $script:OccluderAppeared = $true }
$t5bCaught = $false
try {
  $null = Capture-Screenshot -WindowElement $winEl -WindowOnly -OutputPath $out5b -IncludeImageData:$false
} catch {
  if ($_.Exception.Message -match '^WCU_VISUAL_CAPTURE:') { $t5bCaught = $true } else { throw }
}
Assert-True $t5bCaught 'T5b: WindowOnly rejects when occluded screen pixels discarded and PrintWindow fails'
Assert-Eq $script:TestWinScreenCalls 2 'T5b: Test-WindowScreenCapture re-run before rejecting'
Assert-True (-not [IO.File]::Exists($out5b)) 'T5b: zero disk write'

# T6: Desktop capture where mid-capture topology shifts -> throws WCU_DISPLAY_TOPOLOGY_CHANGED, zero disk write
Reset-Toctou
$out6 = Join-Path $ScratchDir 't6-desktop-topo.png'
[WindowsComputerUseNative]::MockDxgiSucceed = $false
[WindowsComputerUseNative]::MockDxgiFailReason = 'topology_changed'
[WindowsComputerUseNative]::MockRegions = @(New-HdrRegion 0 0 1920 1080)
$t6Caught = $false
try {
  $null = Capture-Screenshot -WindowElement $null -OutputPath $out6 -IncludeImageData:$false
} catch {
  if ($_.Exception.Message -match '^WCU_DISPLAY_TOPOLOGY_CHANGED:') { $t6Caught = $true } else { throw }
}
Assert-True $t6Caught 'T6: desktop capture aborts on topology_changed'
Assert-Eq ([ToctouGdiTracker]::CopyFromScreenCalls) 0 'T6: zero GDI fallback'
Assert-True (-not [IO.File]::Exists($out6)) 'T6: zero disk write'

# T7 (P1-1): Desktop capture timeout + monitor swapped (DISPLAY1->DISPLAY2 same coords) -> aborts before GDI, zero disk write
Reset-Toctou
$out7 = Join-Path $ScratchDir 't7-timeout-swap.png'
[WindowsComputerUseNative]::MockDxgiSucceed = $false
[WindowsComputerUseNative]::MockDxgiFailReason = 'timeout'
[WindowsComputerUseNative]::MockRegions = @(New-HdrRegion 0 0 1920 1080 '\\.\DISPLAY1')
[WindowsComputerUseNative]::OnDxgiCall = {
  [WindowsComputerUseNative]::MockPostRegions = @(New-HdrRegion 0 0 1920 1080 '\\.\DISPLAY2')
}
$t7Caught = $false
try {
  $null = Capture-Screenshot -WindowElement $null -OutputPath $out7 -IncludeImageData:$false
} catch {
  if ($_.Exception.Message -match '^WCU_DISPLAY_TOPOLOGY_CHANGED:') { $t7Caught = $true } else { throw }
}
Assert-True $t7Caught 'T7: timeout + monitor swap aborts with WCU_DISPLAY_TOPOLOGY_CHANGED'
Assert-Eq ([ToctouGdiTracker]::CopyFromScreenCalls) 0 'T7: GDI CopyFromScreen MUST NOT execute after monitor swap'
Assert-True (-not [IO.File]::Exists($out7)) 'T7: zero disk write'

# T8 (P1-1): Desktop capture output_not_found (monitor disconnected) -> aborts before GDI, zero disk write
Reset-Toctou
$out8 = Join-Path $ScratchDir 't8-output-lost.png'
[WindowsComputerUseNative]::MockDxgiSucceed = $false
[WindowsComputerUseNative]::MockDxgiFailReason = 'output_not_found'
[WindowsComputerUseNative]::MockRegions = @(New-HdrRegion 0 0 1920 1080 '\\.\DISPLAY1')
$t8Caught = $false
try {
  $null = Capture-Screenshot -WindowElement $null -OutputPath $out8 -IncludeImageData:$false
} catch {
  if ($_.Exception.Message -match '^WCU_DISPLAY_TOPOLOGY_CHANGED:') { $t8Caught = $true } else { throw }
}
Assert-True $t8Caught 'T8: output_not_found aborts with WCU_DISPLAY_TOPOLOGY_CHANGED'
Assert-Eq ([ToctouGdiTracker]::CopyFromScreenCalls) 0 'T8: GDI CopyFromScreen MUST NOT execute on lost output'
Assert-True (-not [IO.File]::Exists($out8)) 'T8: zero disk write'

# T9 (P1-1): Window capture topology_changed + PrintWindow unavailable + non-WindowOnly -> propagates WCU_DISPLAY_TOPOLOGY_CHANGED, NEVER falls back to stale-rect GDI
Reset-Toctou
$out9 = Join-Path $ScratchDir 't9-win-topo-nopw.png'
$script:PrintWindowReturnsBitmap = $false
[WindowsComputerUseNative]::MockDxgiSucceed = $false
[WindowsComputerUseNative]::MockDxgiFailReason = 'topology_changed'
$t9Caught = $false
try {
  $null = Capture-Screenshot -WindowElement $winEl -OutputPath $out9 -IncludeImageData:$false
} catch {
  if ($_.Exception.Message -match '^WCU_DISPLAY_TOPOLOGY_CHANGED:') { $t9Caught = $true } else { throw }
}
Assert-True $t9Caught 'T9: window topology_changed propagates out of broad catch'
Assert-Eq $script:PrintWindowCalls 0 'T9: does not mask topology error via PrintWindow fallback'
Assert-Eq ([ToctouGdiTracker]::CopyFromScreenCalls) 0 'T9: NEVER falls back to GDI at stale window rect'
Assert-True (-not [IO.File]::Exists($out9)) 'T9: zero disk write'

# T10 (P1-2): -SkipGuardCheck with privacy curtain ALREADY active before pixel read -> DXGI=0, GDI=0, PW=0, zero disk write
Reset-Toctou
$out10a = Join-Path $ScratchDir 't10a-pre-curtain.png'
$script:CurtainOn = $true
$t10aCaught = $false
try {
  $null = Capture-Screenshot -WindowElement $winEl -OutputPath $out10a -IncludeImageData:$false -SkipGuardCheck
} catch {
  if ($_.Exception.Message -match '^WCU_PRIVACY_CURTAIN_ACTIVE:') { $t10aCaught = $true } else { throw }
}
Assert-True $t10aCaught 'T10a: -SkipGuardCheck blocks pre-existing privacy curtain BEFORE pixel read'
Assert-Eq ([WindowsComputerUseNative]::DxgiCallCount) 0 'T10a: DXGI call count MUST be 0'
Assert-Eq ([ToctouGdiTracker]::CopyFromScreenCalls) 0 'T10a: GDI call count MUST be 0'
Assert-Eq $script:PrintWindowCalls 0 'T10a: PrintWindow call count MUST be 0'
Assert-True (-not [IO.File]::Exists($out10a)) 'T10a: zero disk write'

# T10b (P1-2): -SkipGuardCheck with credential window ALREADY foreground before pixel read -> DXGI=0, GDI=0, PW=0, zero disk write
Reset-Toctou
$out10b = Join-Path $ScratchDir 't10b-pre-cred.png'
[WindowsComputerUseNative]::ForegroundHwnd = 200
$t10bCaught = $false
try {
  $null = Capture-Screenshot -WindowElement $null -OutputPath $out10b -IncludeImageData:$false -SkipGuardCheck
} catch {
  if ($_.Exception.Message -match '^WCU_CREDENTIAL_WINDOW_BLOCKED') { $t10bCaught = $true } else { throw }
}
Assert-True $t10bCaught 'T10b: -SkipGuardCheck blocks pre-existing foreground credential window BEFORE pixel read'
Assert-Eq ([WindowsComputerUseNative]::DxgiCallCount) 0 'T10b: DXGI call count MUST be 0'
Assert-Eq ([ToctouGdiTracker]::CopyFromScreenCalls) 0 'T10b: GDI call count MUST be 0'
Assert-Eq $script:PrintWindowCalls 0 'T10b: PrintWindow call count MUST be 0'
Assert-True (-not [IO.File]::Exists($out10b)) 'T10b: zero disk write'

# T11 (Control): Stable HDR timeout falls back cleanly to GDI; plain SDR fullscreen skips DXGI
Reset-Toctou
[WindowsComputerUseNative]::MockDxgiSucceed = $false
[WindowsComputerUseNative]::MockDxgiFailReason = 'timeout'
[WindowsComputerUseNative]::MockRegions = @(New-HdrRegion 0 0 1920 1080 '\\.\DISPLAY1' $true 3000)
$res11Hdr = Capture-Screenshot -WindowElement $null -InMemory -IncludeImageData:$false
Assert-Eq $res11Hdr.method 'screen' 'T11a: stable HDR timeout cleanly falls back to GDI screen'
Assert-True ([bool]$res11Hdr.hdrActive) 'T11a: stable timeout retains hdrActive=true'
Assert-True (-not [bool]$res11Hdr.hdrToneMapped) 'T11a: stable timeout keeps hdrToneMapped=false'
Assert-Eq ([ToctouGdiTracker]::CopyFromScreenCalls) 1 'T11a: single GDI fallback read'

Reset-Toctou
[WindowsComputerUseNative]::MockRegions = @(New-HdrRegion 0 0 1920 1080 '\\.\DISPLAY1' $false 1000)
$res11Sdr = Capture-Screenshot -WindowElement $null -InMemory -IncludeImageData:$false
Assert-Eq $res11Sdr.method 'screen' 'T11b: plain SDR fullscreen succeeds'
Assert-Eq ([WindowsComputerUseNative]::DxgiCallCount) 0 'T11b: SDR skips DXGI'
Assert-Eq ([ToctouGdiTracker]::CopyFromScreenCalls) 1 'T11b: SDR single GDI read'

# T12 (R3 P1): Curtain / foreground credential during postRegions (RegionsQueryCount==2) blocks InMemory+ReturnBitmap delivery
Reset-Toctou
[WindowsComputerUseNative]::MockRegions = @(New-HdrRegion 0 0 1920 1080 '\\.\DISPLAY1' $true 3000)
[WindowsComputerUseNative]::OnRegionsQuery = { param($n) if ($n -eq 2) { $script:CurtainOn = $true } }
$t12aCaught = $false
try {
  $null = Capture-Screenshot -WindowElement $null -InMemory -ReturnBitmap -IncludeImageData:$false
} catch {
  if ($_.Exception.Message -match '^WCU_PRIVACY_CURTAIN_ACTIVE:') { $t12aCaught = $true } else { throw }
}
Assert-True $t12aCaught 'T12a: curtain activated during postRegions blocks ReturnBitmap delivery'

Reset-Toctou
[WindowsComputerUseNative]::MockRegions = @(New-HdrRegion 0 0 1920 1080 '\\.\DISPLAY1' $true 3000)
[WindowsComputerUseNative]::OnRegionsQuery = { param($n) if ($n -eq 2) { [WindowsComputerUseNative]::ForegroundHwnd = 200 } }
$t12bCaught = $false
try {
  $null = Capture-Screenshot -WindowElement $null -InMemory -ReturnBitmap -IncludeImageData:$false
} catch {
  if ($_.Exception.Message -match '^WCU_CREDENTIAL_WINDOW_BLOCKED') { $t12bCaught = $true } else { throw }
}
Assert-True $t12bCaught 'T12b: foreground credential activated during postRegions blocks ReturnBitmap delivery'

# T13 (R3 P1): Curtain activated during 2nd Test-WindowScreenCapture (both clear=true and clear=false) -> zero delivery & PW=0
Reset-Toctou
$out13a = Join-Path $ScratchDir 't13a-2nd-testwin-true.png'
$script:OnTestWinScreen = { param($n) if ($n -eq 2) { $script:CurtainOn = $true } }
$t13aCaught = $false
try {
  $null = Capture-Screenshot -WindowElement $winEl -OutputPath $out13a -IncludeImageData:$false
} catch {
  if ($_.Exception.Message -match '^WCU_PRIVACY_CURTAIN_ACTIVE:') { $t13aCaught = $true } else { throw }
}
Assert-True $t13aCaught 'T13a: curtain during 2nd Test-WindowScreenCapture (clear=true) blocked by non-reusable final guard'
Assert-Eq $script:PrintWindowCalls 0 'T13a: zero PrintWindow calls'
Assert-True (-not [IO.File]::Exists($out13a)) 'T13a: zero disk write'

Reset-Toctou
$out13b = Join-Path $ScratchDir 't13b-2nd-testwin-false.png'
$script:OnTestWinScreen = { param($n) if ($n -eq 2) { $script:CurtainOn = $true; $script:OccluderAppeared = $true } }
$t13bCaught = $false
try {
  $null = Capture-Screenshot -WindowElement $winEl -OutputPath $out13b -IncludeImageData:$false
} catch {
  if ($_.Exception.Message -match '^WCU_PRIVACY_CURTAIN_ACTIVE:') { $t13bCaught = $true } else { throw }
}
Assert-True $t13bCaught 'T13b: curtain during 2nd Test-WindowScreenCapture (clear=false) blocks before PrintWindow'
Assert-Eq $script:PrintWindowCalls 0 'T13b: PrintWindow call count MUST be 0'
Assert-True (-not [IO.File]::Exists($out13b)) 'T13b: zero disk write'

# T14 (R3 P1): Curtain during initial GetMonitorHdrRegionsForRect -> DXGI=0; curtain during midRegions after timeout -> GDI=0
Reset-Toctou
[WindowsComputerUseNative]::MockRegions = @(New-HdrRegion 0 0 1920 1080 '\\.\DISPLAY1' $true 3000)
[WindowsComputerUseNative]::OnRegionsQuery = { param($n) if ($n -eq 1) { $script:CurtainOn = $true } }
$t14aCaught = $false
try {
  $null = Capture-Screenshot -WindowElement $null -InMemory -ReturnBitmap -IncludeImageData:$false
} catch {
  if ($_.Exception.Message -match '^WCU_PRIVACY_CURTAIN_ACTIVE:') { $t14aCaught = $true } else { throw }
}
Assert-True $t14aCaught 'T14a: curtain during initial regions query blocks before DXGI read'
Assert-Eq ([WindowsComputerUseNative]::DxgiCallCount) 0 'T14a: DXGI call count MUST be 0'
Assert-Eq ([ToctouGdiTracker]::CopyFromScreenCalls) 0 'T14a: GDI call count MUST be 0'

Reset-Toctou
[WindowsComputerUseNative]::MockDxgiSucceed = $false
[WindowsComputerUseNative]::MockDxgiFailReason = 'timeout'
[WindowsComputerUseNative]::MockRegions = @(New-HdrRegion 0 0 1920 1080 '\\.\DISPLAY1' $true 3000)
[WindowsComputerUseNative]::OnRegionsQuery = { param($n) if ($n -eq 2) { $script:CurtainOn = $true } }
$t14bCaught = $false
try {
  $null = Capture-Screenshot -WindowElement $null -InMemory -ReturnBitmap -IncludeImageData:$false
} catch {
  if ($_.Exception.Message -match '^WCU_PRIVACY_CURTAIN_ACTIVE:') { $t14bCaught = $true } else { throw }
}
Assert-True $t14bCaught 'T14b: curtain during midRegions query after DXGI timeout blocks before GDI read'
Assert-Eq ([WindowsComputerUseNative]::DxgiCallCount) 1 'T14b: only the initial timed-out DXGI ran'
Assert-Eq ([ToctouGdiTracker]::CopyFromScreenCalls) 0 'T14b: GDI CopyFromScreen call count MUST be 0'

@{ passed = $true; toctouCases = 20 } | ConvertTo-Json -Compress
`, 'utf8');

  const r3 = spawnSync(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', toctouTestPs, '-UiaPath', uiaPath, '-ScratchDir', scratch], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60000,
  });
  assert.equal(r3.status, 0, `toctou test failed:\nSTDOUT: ${r3.stdout}\nSTDERR: ${r3.stderr}`);
  const toctouSummary = JSON.parse(r3.stdout.trim().split(/\r?\n/).at(-1));
  assert.equal(toctouSummary.passed, true);

  console.log(JSON.stringify({ passed: true, nativeSummary, routingSummary, toctouSummary }, null, 2));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
