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
  // 1. Live compiled native DLL tests (DisplayConfig v2/v1, FP16 tone mapping accuracy, DXGI guards)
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

# 1.1 ClassifyAdvancedColorState (v2 HDR vs Win11 ACM WCG-SDR vs SDR + v1 fallback)
Assert-Eq ([WindowsComputerUseNative]::ClassifyAdvancedColorState($true, 2, [uint32]0x0)) 2 'v2 mode 2 -> HDR'
Assert-Eq ([WindowsComputerUseNative]::ClassifyAdvancedColorState($true, 1, [uint32]0x3)) 1 'v2 mode 1 (Win11 ACM WCG-SDR) must NOT be misclassified as HDR even if v1 bit=0x3'
Assert-Eq ([WindowsComputerUseNative]::ClassifyAdvancedColorState($true, 0, [uint32]0x3)) 0 'v2 mode 0 -> SDR'
Assert-Eq ([WindowsComputerUseNative]::ClassifyAdvancedColorState($false, 0, [uint32]0x2)) 2 'v1 fallback bit 0x2 -> HDR'
Assert-Eq ([WindowsComputerUseNative]::ClassifyAdvancedColorState($false, 0, [uint32]0x3)) 2 'v1 fallback bit 0x3 -> HDR'
Assert-Eq ([WindowsComputerUseNative]::ClassifyAdvancedColorState($false, 0, [uint32]0x1)) 0 'v1 fallback supported-but-disabled -> SDR'
Assert-Eq ([WindowsComputerUseNative]::ClassifyAdvancedColorState($false, 0, [uint32]0x0)) 0 'v1 fallback off -> SDR'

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

# 1.4 Smooth transition near 1.02x (no abrupt dulling jump) + monotonic HDR highlight compression + hue preservation + NaN/Inf/Neg safety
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
# Hue preservation pixel at index 7: (3.0, 1.5, 0.75) * s
Write-Fp16Pixel $hdr 7 (ConvertTo-Half (3.0 * $s)) (ConvertTo-Half (1.5 * $s)) (ConvertTo-Half (0.75 * $s))
# Negative, NaN, +Inf at indices 8, 9, 10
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

# 1.6 Per-monitor rect query and DXGI guardrails
$emptyRegs = @([WindowsComputerUseNative]::GetMonitorHdrRegionsForRect(0, 0, 0, 0))
Assert-Eq $emptyRegs.Count 0 'Zero-size rect returns empty regions'
$badBounds = [WindowsComputerUseNative]::CaptureDxgiOutputRegion('', 0, 0, 16, 16, 1000, $true, 1, 20)
Assert-True (-not $badBounds.Ok) 'Empty device fails cleanly'
Assert-Eq $badBounds.Reason 'invalid_bounds' 'Empty device reason=invalid_bounds'
$missingDev = [WindowsComputerUseNative]::CaptureDxgiOutputRegion('\\.\DISPLAY_NONEXISTENT_999', 0, 0, 16, 16, 1000, $true, 1, 20)
Assert-True (-not $missingDev.Ok) 'Missing display fails cleanly'
Assert-Eq $missingDev.Reason 'output_not_found' 'Missing display reason=output_not_found'

$liveRegs = @([WindowsComputerUseNative]::GetMonitorHdrRegionsForRect(0, 0, 64, 64))
$liveDxgiTested = $false
$liveDxgiSdrNonFp16Rejected = $false
if ($liveRegs.Count -gt 0 -and -not $liveRegs[0].IsHdrActive -and -not [string]::IsNullOrWhiteSpace($liveRegs[0].DeviceName)) {
  $r0 = $liveRegs[0]
  $rx = [Math]::Max(0, $r0.InterLeft - $r0.MonitorLeft)
  $ry = [Math]::Max(0, $r0.InterTop - $r0.MonitorTop)
  $rw = [Math]::Min(64, $r0.InterWidth)
  $rh = [Math]::Min(64, $r0.InterHeight)
  # When requireFp16=$true on an SDR display, DXGI must NEVER falsely report IsToneMapped=$true
  $strictRes = [WindowsComputerUseNative]::CaptureDxgiOutputRegion($r0.DeviceName, $rx, $ry, $rw, $rh, 1000, $true, 3, 60)
  Assert-True (-not $strictRes.IsToneMapped) 'SDR output must never claim IsToneMapped=true'
  if ($strictRes.TextureFormat -eq 87) {
    Assert-True (-not $strictRes.Ok) 'requireFp16=true rejects BGRA8'
    Assert-Eq $strictRes.Reason 'non_fp16_format' 'BGRA8 rejected with non_fp16_format'
    $liveDxgiSdrNonFp16Rejected = $true
  }
  $relaxedRes = [WindowsComputerUseNative]::CaptureDxgiOutputRegion($r0.DeviceName, $rx, $ry, $rw, $rh, 1000, $false, 4, 80)
  if ($relaxedRes.Ok) {
    Assert-Eq $relaxedRes.Width $rw 'Live DXGI width matches ROI'
    Assert-Eq $relaxedRes.Height $rh 'Live DXGI height matches ROI'
    Assert-Eq $relaxedRes.BgraPixels.Length ($rw * $rh * 4) 'Live DXGI byte count exact'
    Assert-True (-not $relaxedRes.IsToneMapped) 'BGRA8 capture sets IsToneMapped=false'
    $liveDxgiTested = $true
  }
}

@{
  passed = $true
  liveRegions = $liveRegs.Count
  liveDxgiTested = $liveDxgiTested
  liveDxgiSdrNonFp16Rejected = $liveDxgiSdrNonFp16Rejected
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

  // 2. PowerShell routing & fallback contract tests (single HDR, HDR fallback, mixed SDR+HDR multi-monitor, warning suppression)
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

# Extract Convert-BgraBytesToBitmap and Capture-ScreenRectWithHdrSupport from windows-uia.ps1 via AST
$src = [IO.File]::ReadAllText($UiaPath, [Text.Encoding]::UTF8)
$tok = $null; $err = $null
$ast = [Management.Automation.Language.Parser]::ParseInput($src, [ref]$tok, [ref]$err)
Assert-Eq $err.Count 0 'AST parse clean'
foreach ($fnName in @('Convert-BgraBytesToBitmap', 'Capture-ScreenRectWithHdrSupport')) {
  $fnAst = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $fnName }, $true)
  Assert-True ($null -ne $fnAst) "Found function $fnName"
  Invoke-Expression $fnAst.Extent.Text
}
function Invoke-Safe { param([scriptblock]$Block, $Default = $null) try { & $Block } catch { $Default } }

# Mock WindowsComputerUseNative for deterministic multi-monitor HDR / fallback testing
Add-Type -TypeDefinition @'
using System;
public static class WindowsComputerUseNative {
  public sealed class MonitorHdrRegion {
    public string DeviceName;
    public int MonitorLeft, MonitorTop, MonitorWidth, MonitorHeight;
    public int InterLeft, InterTop, InterWidth, InterHeight;
    public bool IsHdrActive, IsAcmWcgSdr;
    public uint SdrWhiteLevelRaw;
    public double SdrWhiteNits;
  }
  public sealed class DxgiHdrCaptureResult {
    public bool Ok, IsToneMapped;
    public int TextureFormat, Rotation, Width, Height, HResult;
    public bool ProtectedContentMaskedOut;
    public string Reason;
    public byte[] BgraPixels;
  }
  public static MonitorHdrRegion[] MockRegions = new MonitorHdrRegion[0];
  public static bool MockDxgiSucceed = true;
  public static bool MockDxgiToneMapped = true;
  public static byte MockFillB = 10, MockFillG = 200, MockFillR = 50;
  public static int DxgiCallCount = 0;
  public static string LastDevice = "";
  public static int LastRelX = -1, LastRelY = -1, LastW = -1, LastH = -1;

  public static MonitorHdrRegion[] GetMonitorHdrRegionsForRect(int x, int y, int w, int h) {
    return MockRegions;
  }
  public static DxgiHdrCaptureResult CaptureDxgiOutputRegion(string dev, int rx, int ry, int w, int h, uint sdrRaw, bool reqFp16, int attempts, int timeoutMs) {
    DxgiCallCount++;
    LastDevice = dev; LastRelX = rx; LastRelY = ry; LastW = w; LastH = h;
    var r = new DxgiHdrCaptureResult();
    r.Ok = MockDxgiSucceed;
    r.IsToneMapped = MockDxgiSucceed && MockDxgiToneMapped;
    r.Width = w; r.Height = h;
    r.Reason = r.Ok ? "ok" : "non_fp16_format";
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

function New-Region([string]$Dev, [int]$ML, [int]$MT, [int]$MW, [int]$MH, [int]$IL, [int]$IT, [int]$IW, [int]$IH, [bool]$Hdr, [uint32]$Raw = 3000) {
  $r = New-Object WindowsComputerUseNative+MonitorHdrRegion
  $r.DeviceName = $Dev; $r.MonitorLeft = $ML; $r.MonitorTop = $MT; $r.MonitorWidth = $MW; $r.MonitorHeight = $MH
  $r.InterLeft = $IL; $r.InterTop = $IT; $r.InterWidth = $IW; $r.InterHeight = $IH
  $r.IsHdrActive = $Hdr; $r.SdrWhiteLevelRaw = $Raw; $r.SdrWhiteNits = ($Raw / 1000.0) * 80.0
  return $r
}

# Case A: SDR monitor -> 0 DXGI calls, hdrActive=$false, hdrToneMapped=$false
[WindowsComputerUseNative]::DxgiCallCount = 0
[WindowsComputerUseNative]::MockRegions = @(New-Region '\\.\DISPLAY1' 0 0 1920 1080 10 20 32 24 $false 1000)
$resA = Capture-ScreenRectWithHdrSupport -X 10 -Y 20 -Width 32 -Height 24
try {
  Assert-Eq ([WindowsComputerUseNative]::DxgiCallCount) 0 'SDR monitor skips DXGI'
  Assert-True (-not $resA.hdrActive) 'SDR monitor hdrActive=false'
  Assert-True (-not $resA.hdrToneMapped) 'SDR monitor hdrToneMapped=false'
  Assert-Eq $resA.bitmap.Width 32 'SDR bitmap width'
} finally { $resA.bitmap.Dispose() }

# Case B: Single HDR monitor with negative left coordinate -> 1 DXGI call with exact relative offset, tone-mapped pixels returned
[WindowsComputerUseNative]::DxgiCallCount = 0
[WindowsComputerUseNative]::MockDxgiSucceed = $true
[WindowsComputerUseNative]::MockDxgiToneMapped = $true
[WindowsComputerUseNative]::MockFillR = 55; [WindowsComputerUseNative]::MockFillG = 190; [WindowsComputerUseNative]::MockFillB = 15
[WindowsComputerUseNative]::MockRegions = @(New-Region '\\.\DISPLAY2' -1920 0 1920 1080 -1800 100 40 30 $true 3000)
$resB = Capture-ScreenRectWithHdrSupport -X -1800 -Y 100 -Width 40 -Height 30
try {
  Assert-Eq ([WindowsComputerUseNative]::DxgiCallCount) 1 'Single HDR monitor invokes DXGI once'
  Assert-Eq ([WindowsComputerUseNative]::LastDevice) '\\.\DISPLAY2' 'Matches target HDR device'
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

# Case C: Single HDR monitor where DXGI rejects non-FP16 -> clean GDI fallback, hdrActive=$true, hdrToneMapped=$false
[WindowsComputerUseNative]::DxgiCallCount = 0
[WindowsComputerUseNative]::MockDxgiSucceed = $false
[WindowsComputerUseNative]::MockRegions = @(New-Region '\\.\DISPLAY1' 0 0 1920 1080 0 0 32 24 $true 3000)
$resC = Capture-ScreenRectWithHdrSupport -X 0 -Y 0 -Width 32 -Height 24
try {
  Assert-Eq ([WindowsComputerUseNative]::DxgiCallCount) 1 'Attempted DXGI once'
  Assert-True $resC.hdrActive 'Fallback preserves hdrActive=true'
  Assert-True (-not $resC.hdrToneMapped) 'Fallback sets hdrToneMapped=false'
  Assert-Eq $resC.bitmap.Width 32 'Fallback GDI bitmap valid'
} finally { $resC.bitmap.Dispose() }

# Case D: Mixed SDR (0..20) + HDR (20..40) spanning rect -> only HDR half replaced at offset x=20
[WindowsComputerUseNative]::DxgiCallCount = 0
[WindowsComputerUseNative]::MockDxgiSucceed = $true
[WindowsComputerUseNative]::MockDxgiToneMapped = $true
[WindowsComputerUseNative]::MockFillR = 12; [WindowsComputerUseNative]::MockFillG = 234; [WindowsComputerUseNative]::MockFillB = 98
[WindowsComputerUseNative]::MockRegions = @(
  (New-Region '\\.\DISPLAY1' 0 0 20 100 0 0 20 24 $false 1000),
  (New-Region '\\.\DISPLAY2' 20 0 100 100 20 0 20 24 $true 3000)
)
$resD = Capture-ScreenRectWithHdrSupport -X 0 -Y 0 -Width 40 -Height 24
try {
  Assert-Eq ([WindowsComputerUseNative]::DxgiCallCount) 1 'Mixed multi-monitor calls DXGI only for HDR monitor'
  Assert-Eq ([WindowsComputerUseNative]::LastDevice) '\\.\DISPLAY2' 'DXGI targets HDR monitor'
  Assert-Eq ([WindowsComputerUseNative]::LastRelX) 0 'HDR sub-rect relX=0'
  Assert-Eq ([WindowsComputerUseNative]::LastW) 20 'HDR sub-rect width=20'
  Assert-True $resD.hdrActive 'Mixed capture hdrActive=true'
  Assert-True $resD.hdrToneMapped 'Mixed capture hdrToneMapped=true when all HDR regions mapped'
  $pxHdr = $resD.bitmap.GetPixel(25, 10)
  Assert-Eq $pxHdr.R ([byte]12) 'HDR half pixel R composited at x=25'
  Assert-Eq $pxHdr.G ([byte]234) 'HDR half pixel G composited at x=25'
  Assert-Eq $pxHdr.B ([byte]98) 'HDR half pixel B composited at x=25'
} finally { $resD.bitmap.Dispose() }

# Case E: WCU_DISABLE_HDR_DXGI=1 bypasses DXGI cleanly
$env:WCU_DISABLE_HDR_DXGI = '1'
[WindowsComputerUseNative]::DxgiCallCount = 0
[WindowsComputerUseNative]::MockRegions = @(New-Region '\\.\DISPLAY1' 0 0 1920 1080 0 0 32 24 $true 3000)
$resE = Capture-ScreenRectWithHdrSupport -X 0 -Y 0 -Width 32 -Height 24
$env:WCU_DISABLE_HDR_DXGI = $null
try {
  Assert-Eq ([WindowsComputerUseNative]::DxgiCallCount) 0 'WCU_DISABLE_HDR_DXGI=1 skips DXGI'
  Assert-True $resE.hdrActive 'Disabled DXGI still flags hdrActive=true'
  Assert-True (-not $resE.hdrToneMapped) 'Disabled DXGI sets hdrToneMapped=false'
} finally { $resE.bitmap.Dispose() }

# Case F: Mixed SDR+HDR where HDR capture fails -> hdrActive=$true, hdrToneMapped=$false (warning retained)
[WindowsComputerUseNative]::DxgiCallCount = 0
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

@{ passed = $true; routingCases = 6 } | ConvertTo-Json -Compress
`, 'utf8');

  const r2 = spawnSync(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', routingTestPs, '-UiaPath', uiaPath], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60000,
  });
  assert.equal(r2.status, 0, `routing test failed:\nSTDOUT: ${r2.stdout}\nSTDERR: ${r2.stderr}`);
  const routingSummary = JSON.parse(r2.stdout.trim().split(/\r?\n/).at(-1));
  assert.equal(routingSummary.passed, true);

  console.log(JSON.stringify({ passed: true, nativeSummary, routingSummary }, null, 2));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
