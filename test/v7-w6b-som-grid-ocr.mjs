// Wave 6B (W6B-01) verification suite:
// 1. Pure-JS resolveGridCellClip, annotatePngBuffer (RGB/RGBA PNG round-trip, 5x7 font,
//    max 60 SoM boxes, center non-occlusion, password rect & privacy curtain skip,
//    max 3 history crosshairs, 3x3/4x3 grid), and scaleX/scaleY mapping.
// 2. PowerShell UTF-8 BOM + AST parse + real csc.exe /warnaserror compile of WcuOcrCs
//    using the exact build-native.ps1 reference set (no System.Drawing.dll).
// 3. Live .NET System.Drawing SoM/Grid/History rendering, gridCell crop & metadata
//    (scaleX, scaleY, imageScale, origin), Get-StructuredDesktopExcerpt security/timeout
//    contracts, and live WinRT OCR direct BGRA (RecognizeRawBgra / Invoke-Ocr -Bitmap)
//    vs RecognizeStream (Invoke-Ocr -PngBytes) parity (in-memory bitmaps only, zero focus theft).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { psDotSourceCoreReferences } from './netfx-helpers.mjs';
import zlib, { deflateSync, inflateSync } from 'node:zlib';

import {
  annotatePngBuffer,
  mapVisualBoxToScreen,
  mapVisualPointToScreen,
  resolveGridCellClip,
} from '../mcp/visual-controls.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const uiaPath = path.join(repoRoot, 'scripts', 'windows-uia.ps1');
const powershell = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';

const PNG_SIG = Buffer.from('89504e470d0a1a0a', 'hex');

function pngChunk(type, data) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 'ascii');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(zlib.crc32(chunk.subarray(4, -4)) >>> 0, chunk.length - 4);
  return chunk;
}

function encodePng(width, height, channels, pixelFn) {
  const stride = width * channels + 1;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = channels === 4 ? 6 : 2;
  const rows = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const rowOff = y * stride;
    rows[rowOff] = 0;
    for (let x = 0; x < width; x++) {
      const px = pixelFn(x, y);
      const off = rowOff + 1 + x * channels;
      rows[off] = px[0];
      rows[off + 1] = px[1];
      rows[off + 2] = px[2];
      if (channels === 4) rows[off + 3] = px[3] ?? 255;
    }
  }
  return Buffer.concat([
    PNG_SIG,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(rows, { level: 1 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function decodeAndValidatePng(buf) {
  assert.ok(Buffer.isBuffer(buf), 'Output must be a Buffer');
  assert.ok(buf.length >= 33, 'PNG too short');
  assert.ok(buf.subarray(0, 8).equals(PNG_SIG), 'Invalid PNG signature');
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  let sawIend = false;
  const idatChunks = [];
  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataEnd = offset + 8 + len;
    assert.ok(dataEnd + 4 <= buf.length, `Truncated PNG chunk ${type}`);
    const expectedCrc = zlib.crc32(buf.subarray(offset + 4, dataEnd)) >>> 0;
    const actualCrc = buf.readUInt32BE(dataEnd);
    assert.equal(actualCrc, expectedCrc, `CRC mismatch in PNG chunk ${type}`);
    const data = buf.subarray(offset + 8, dataEnd);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      assert.equal(data[8], 8, 'Expected 8-bit PNG');
      colorType = data[9];
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }
    offset = dataEnd + 4;
  }
  assert.equal(sawIend, true, 'Missing IEND chunk');
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  assert.ok(channels === 3 || channels === 4, `Unexpected colorType ${colorType}`);
  const rowSize = width * channels + 1;
  const rows = inflateSync(Buffer.concat(idatChunks));
  assert.equal(rows.length, rowSize * height, 'Inflated pixel length mismatch');
  const stride = width * channels;
  for (let y = 0; y < height; y++) {
    const start = y * rowSize + 1;
    const filter = rows[start - 1];
    assert.ok(filter === 0 || filter === 1, `Expected PNG filter 0 (None) or 1 (Sub) on row ${y}, got ${filter}`);
    if (filter === 1) {
      for (let x = channels; x < stride; x++) {
        rows[start + x] = (rows[start + x] + rows[start + x - channels]) & 0xff;
      }
    }
  }
  return {
    width,
    height,
    channels,
    pixel(x, y) {
      const off = y * rowSize + 1 + x * channels;
      return channels === 4
        ? [rows[off], rows[off + 1], rows[off + 2], rows[off + 3]]
        : [rows[off], rows[off + 1], rows[off + 2]];
    },
  };
}

function rgbEqual(a, b) {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

const results = {};

// ============================================================================
// 1. UTF-8 with BOM & Static Source Contract Checks
// ============================================================================
{
  const raw = readFileSync(uiaPath);
  assert.deepEqual(
    [...raw.subarray(0, 3)],
    [0xef, 0xbb, 0xbf],
    'scripts/windows-uia.ps1 MUST retain UTF-8 BOM (EF BB BF)',
  );
  const uiaSrc = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  assert.match(uiaSrc, /function Resolve-GridCellClip\b/);
  assert.match(uiaSrc, /function Invoke-DrawBitmapAnnotations\b/);
  assert.match(uiaSrc, /function Get-SomBoxesFromTree\b/);
  assert.match(uiaSrc, /function Get-StructuredDesktopExcerpt\b/);
  assert.match(uiaSrc, /public static string RecognizeRawBgra\(/);
  assert.match(uiaSrc, /SoftwareBitmap\.CreateCopyFromBuffer\(/);
  assert.match(uiaSrc, /private static string RecognizeStream\(/, 'RecognizeStream must remain intact');
  assert.match(uiaSrc, /Marshal\]::ReleaseComObject\(/, 'COM release in finally must be present');
  results.bomAndStaticContracts = true;
}

// ============================================================================
// 2. Pure-JS resolveGridCellClip & scaleX/scaleY mapping
// ============================================================================
{
  const b1 = { x: 100, y: 50, width: 1200, height: 900 };
  assert.deepEqual(resolveGridCellClip(b1, '3x3', 'A1'), { x: 100, y: 50, width: 400, height: 300 });
  assert.deepEqual(resolveGridCellClip(b1, '3x3', 'B2'), { x: 500, y: 350, width: 400, height: 300 });
  assert.deepEqual(resolveGridCellClip(b1, '3x3', 'c3'), { x: 900, y: 650, width: 400, height: 300 });
  assert.equal(resolveGridCellClip(b1, '3x3', 'D1'), null, 'D1 must be rejected for 3x3');

  const b4k = { x: 0, y: 0, width: 1920, height: 1080 };
  assert.deepEqual(resolveGridCellClip(b4k, '4x3', 'A1'), { x: 0, y: 0, width: 480, height: 360 });
  assert.deepEqual(resolveGridCellClip(b4k, '4x3', 'd3'), { x: 1440, y: 720, width: 480, height: 360 });
  assert.deepEqual(resolveGridCellClip({ left: 0, top: 0, width: 1920, height: 1080 }, '4x3', 'D2'), { x: 1440, y: 360, width: 480, height: 360 });
  assert.deepEqual(resolveGridCellClip(b1, 'none', 'B2'), { x: 500, y: 350, width: 400, height: 300 }, 'Omitted/none grid defaults to 3x3 matching server.mjs');
  assert.equal(resolveGridCellClip(b4k, 'none', 'D2'), null, 'Column D requires explicit 4x3 grid');
  assert.equal(resolveGridCellClip(b4k, '4x3', 'A4'), null);
  assert.equal(resolveGridCellClip(b4k, '4x3', 'E1'), null);
  assert.equal(resolveGridCellClip(b4k, '5x5', 'A1'), null);

  // Seamless tiling check on non-divisible dimensions (100x100 on 3x3)
  const odd = { x: 10, y: 20, width: 100, height: 100 };
  const cA = resolveGridCellClip(odd, '3x3', 'A1');
  const cB = resolveGridCellClip(odd, '3x3', 'B1');
  const cC = resolveGridCellClip(odd, '3x3', 'C1');
  assert.equal(cA.x, 10);
  assert.equal(cA.x + cA.width, cB.x);
  assert.equal(cB.x + cB.width, cC.x);
  assert.equal(cC.x + cC.width, 110);

  // Anisotropic scaleX/scaleY & imageScale fallbacks (including null)
  assert.deepEqual(
    mapVisualPointToScreen({ x: 80, y: 60 }, { origin: { x: 100, y: 200 }, scaleX: 0.5, scaleY: 0.4, imageScale: 0.5 }),
    { x: 260, y: 350 },
  );
  assert.deepEqual(
    mapVisualPointToScreen({ x: 80, y: 60 }, { origin: { x: 100, y: 200 }, scaleX: null, scaleY: undefined, imageScale: 0.5 }),
    { x: 260, y: 320 },
  );
  assert.deepEqual(
    mapVisualPointToScreen({ x: 80, y: 60 }, { origin: { x: 100, y: 200 }, scaleX: 0.8, imageScale: 0.5 }),
    { x: 200, y: 320 },
  );
  assert.deepEqual(
    mapVisualBoxToScreen({ x: 40, y: 20, width: 80, height: 40 }, { origin: { x: 10, y: 20 }, scaleX: 0.5, scaleY: 0.25 }),
    { x: 90, y: 100, width: 160, height: 160 },
  );
  assert.equal(mapVisualPointToScreen({ x: 10, y: 10 }, { origin: { x: 0, y: 0 }, scaleX: 0, scaleY: 1 }), null);
  results.jsGridAndScaleMapping = true;
}

// ============================================================================
// 3. Pure-JS annotatePngBuffer (RGB & RGBA, 60-cap, non-occluding, password skip, history, grid)
// ============================================================================
{
  const bg = [240, 244, 248];
  const baseRgba = encodePng(800, 600, 4, () => [...bg, 255]);
  const baseRgb = encodePng(400, 300, 3, () => bg);

  // 3a. 75 SoM boxes + 2 password boxes + 1 overlapping passwordRect -> max 60 drawn, password rects untouched, centers untouched
  const somBoxes = [];
  // Password boxes placed in well-separated positions
  const pwdBoxDirect = { id: 1, label: 'Password', x: 30, y: 520, width: 120, height: 32, isPassword: true };
  const pwdBoxType = { id: 2, label: 'PIN', x: 215, y: 520, width: 120, height: 32, type: 'password' };
  const pwdRectExternal = { x: 420, y: 520, width: 120, height: 32 };
  const boxOverlappingPwd = { id: 3, label: 'Masked', x: 430, y: 524, width: 100, height: 24 };
  somBoxes.push(pwdBoxDirect, pwdBoxType, boxOverlappingPwd);

  // 72 regular non-overlapping boxes arranged in an 8x9 grid (row spacing 50px, col spacing 96px -> zero overlap with grid lines x=200/400/600, y=200/400)
  const regularBoxes = [];
  for (let i = 0; i < 72; i++) {
    const col = i % 8;
    const row = Math.floor(i / 8);
    const box = {
      id: i + 1,
      label: `Btn ${i + 1}`,
      x: 12 + col * 96,
      y: 24 + row * 50,
      width: 64,
      height: 28,
    };
    regularBoxes.push(box);
    somBoxes.push(box);
  }

  // 5 history points (only first 3 should be drawn)
  const historyPoints = [
    { x: 600, y: 535, step: 1 },
    { x: 660, y: 535, step: 2 },
    { x: 720, y: 535, step: 3 },
    { x: 540, y: 575, step: 4 },
    { x: 760, y: 575, step: 5 },
  ];

  const annotatedBuf = annotatePngBuffer(baseRgba, {
    somBoxes,
    passwordRects: [pwdRectExternal],
    historyPoints,
    grid: '4x3',
  });
  const dec = decodeAndValidatePng(annotatedBuf);
  assert.equal(dec.width, 800);
  assert.equal(dec.height, 600);
  assert.equal(dec.channels, 4);

  // First 60 regular boxes: border modified, center pixel 100% UNMODIFIED
  for (let i = 0; i < 60; i++) {
    const b = regularBoxes[i];
    const borderPx = dec.pixel(b.x, b.y);
    assert.equal(rgbEqual(borderPx, bg), false, `Regular box #${i + 1} border must be drawn`);
    const centerPx = dec.pixel(b.x + Math.floor(b.width / 2), b.y + Math.floor(b.height / 2));
    assert.equal(rgbEqual(centerPx, bg), true, `Regular box #${i + 1} center MUST NOT be occluded`);
  }
  // Boxes 61..72 MUST NOT be drawn (respects 60-box cap)
  for (let i = 60; i < regularBoxes.length; i++) {
    const b = regularBoxes[i];
    // Avoid grid line intersections at x=200/400/600 and y=200/400 when sampling box corner
    const sampleX = b.x + 2;
    const sampleY = b.y;
    if (sampleX !== 200 && sampleX !== 201 && sampleX !== 400 && sampleX !== 401 && sampleX !== 600 && sampleX !== 601 &&
        sampleY !== 200 && sampleY !== 201 && sampleY !== 400 && sampleY !== 401) {
      assert.equal(rgbEqual(dec.pixel(sampleX, sampleY), bg), true, `Box #${i + 1} past 60-cap must not be drawn`);
    }
  }
  // Password boxes & password-overlapping box MUST remain completely unmodified
  for (const pb of [pwdBoxDirect, pwdBoxType, boxOverlappingPwd]) {
    for (const [sx, sy] of [[pb.x, pb.y], [pb.x + pb.width - 1, pb.y + pb.height - 1], [pb.x + 10, pb.y + 10]]) {
      assert.equal(rgbEqual(dec.pixel(sx, sy), bg), true, `Password box (${pb.label}) pixel (${sx},${sy}) must not be annotated`);
    }
  }
  // History points 1..3 drawn in crisp red; points 4..5 skipped (max 3)
  for (let i = 0; i < 3; i++) {
    const hp = dec.pixel(historyPoints[i].x, historyPoints[i].y);
    assert.ok(hp[0] > 180 && hp[1] < 80 && hp[2] < 80, `History point #${i + 1} must be red, got ${hp}`);
  }
  for (let i = 3; i < 5; i++) {
    const hp = dec.pixel(historyPoints[i].x, historyPoints[i].y);
    assert.equal(rgbEqual(hp, bg), true, `History point #${i + 1} past cap 3 must not be drawn`);
  }
  // 4x3 Grid vertical line at x=200 (col 1) and horizontal line at y=200 (row 1) drawn
  assert.equal(rgbEqual(dec.pixel(200, 560), bg), false, '4x3 grid vertical divider must be drawn');
  assert.equal(rgbEqual(dec.pixel(50, 200), bg), false, '4x3 grid horizontal divider must be drawn');

  // 3b. Privacy curtain skips ALL SoM boxes & 3-channel RGB PNG round-trip works
  const rgbPrivacyBuf = annotatePngBuffer(baseRgb, {
    somBoxes: [{ id: 1, x: 50, y: 50, width: 80, height: 30 }],
    privacyCurtain: true,
    grid: 'none',
  });
  const decRgb = decodeAndValidatePng(rgbPrivacyBuf);
  assert.equal(decRgb.width, 400);
  assert.equal(decRgb.height, 300);
  assert.equal(decRgb.channels, 3);
  assert.equal(rgbEqual(decRgb.pixel(50, 50), bg), true, 'privacyCurtain:true must skip all SoM boxes');

  // 3c. Edge-corner box at (0,0) still must not occlude its own center
  const cornerBuf = annotatePngBuffer(baseRgb, {
    somBoxes: [{ id: 1, x: 0, y: 0, width: 40, height: 24 }],
  });
  const decCorner = decodeAndValidatePng(cornerBuf);
  assert.equal(rgbEqual(decCorner.pixel(20, 12), bg), true, 'Corner box (0,0) center must remain unoccluded');

  // 3d. Issue #165: pixel coordinate ruler grid ('coords') with negative origin, scale=0.5, gridLabels:false & passwordRects skip
  const coordBuf = annotatePngBuffer(baseRgb, {
    grid: 'coords',
    gridStep: 50,
    gridMajorStep: 200,
    gridLabels: false,
    origin: { x: -1920, y: -120 },
    scaleX: 0.5,
    scaleY: 1.0,
    passwordRects: [{ x: -1820, y: -20, width: 60, height: 40 }],
  });
  const decCoord = decodeAndValidatePng(coordBuf);
  assert.equal(rgbEqual(decCoord.pixel(60, 200), bg), false, 'coords major X=-1800 -> ix=60 must be drawn');
  assert.equal(rgbEqual(decCoord.pixel(10, 200), bg), false, 'coords minor X=-1900 -> ix=10 must be drawn');
  assert.equal(rgbEqual(decCoord.pixel(60, 120), bg), true, 'coords grid must skip passwordRect covering (-1800, 0)');
  assert.equal(rgbEqual(decCoord.pixel(65, 5), bg), true, 'coords gridLabels:false must not draw coordinate text');

  results.jsPngAnnotator = true;
}

// ============================================================================
// 4. PowerShell AST, csc.exe /warnaserror Compile, Live .NET Drawing,
//    Capture-Screenshot gridCell/metadata, Get-StructuredDesktopExcerpt,
//    and Live WinRT OCR Direct BGRA vs RecognizeStream Parity
// ============================================================================
const scratch = mkdtempSync(path.join(os.tmpdir(), 'wcu-w6b-som-grid-ocr-'));
try {
  const harnessPath = path.join(scratch, 'w6b-harness.ps1');
  const controlDir = path.join(scratch, 'control');
  const compileDir = path.join(scratch, 'compile');

  const psHarness = String.raw`
param(
  [string]$UiaPath,
  [string]$ControlDir,
  [string]$CompileDir
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

[void][IO.Directory]::CreateDirectory($ControlDir)
[void][IO.Directory]::CreateDirectory($CompileDir)

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

# 4.1 AST Parse check (0 errors)
$uiaSource = [IO.File]::ReadAllText($UiaPath, [Text.Encoding]::UTF8)
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput($uiaSource, [ref]$tokens, [ref]$errors)
if ($errors.Count -gt 0) { throw "windows-uia.ps1 AST errors: $($errors[0].Message)" }

function Load-AstFunc([string]$Name, [scriptblock]$Transform = $null) {
  $fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $Name }, $true)
  if ($null -eq $fn) { throw "Missing function $Name" }
  $text = $fn.Extent.Text
  if ($null -ne $Transform) { $text = & $Transform $text }
  $scoped = [regex]::Replace($text, '^\s*function\s+' + [regex]::Escape($Name) + '\b', "function script:$Name")
  . ([scriptblock]::Create($scoped))
}

function Get-AstScriptLiteral([string]$VarName) {
  $assign = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] -and $n.Left.VariablePath.UserPath -eq ('script:' + $VarName) }, $true)
  if ($null -eq $assign) { throw "Missing script:$VarName" }
  return [string]$assign.Right.Expression.Value
}

foreach ($fnName in @('Get-Prop','Invoke-Safe','Test-PrivacyCurtainActive','Assert-NoPrivacyCurtain','Resolve-GridCellClip','Get-SomBoxesFromTree','Invoke-DrawBitmapAnnotations','Test-TreeHasTableControl','Get-StructuredDesktopExcerpt','Invoke-Ocr')) {
  Load-AstFunc $fnName
}
$script:PrivacyCurtainCache = @{ path = ''; ticks = [long]-1; active = $false }

# 4.2 Resolve-GridCellClip parity with JS
$r1 = Resolve-GridCellClip -Bounds @{ x = 100; y = 50; width = 1200; height = 900 } -Grid '3x3' -GridCell 'B2'
if ($r1.x -ne 500 -or $r1.y -ne 350 -or $r1.width -ne 400 -or $r1.height -ne 300 -or $r1.grid -ne '3x3' -or $r1.gridCell -ne 'B2') {
  throw "Resolve-GridCellClip 3x3 B2 mismatch: $($r1 | ConvertTo-Json -Compress)"
}
$r2 = Resolve-GridCellClip -Bounds @{ x = 0; y = 0; width = 1920; height = 1080 } -Grid '4x3' -GridCell 'd3'
if ($r2.x -ne 1440 -or $r2.y -ne 720 -or $r2.width -ne 480 -or $r2.height -ne 360 -or $r2.gridCell -ne 'D3') {
  throw "Resolve-GridCellClip 4x3 d3 mismatch: $($r2 | ConvertTo-Json -Compress)"
}
$badCellCaught = $false
try { [void](Resolve-GridCellClip -Bounds @{ x = 0; y = 0; width = 900; height = 600 } -Grid '3x3' -GridCell 'D1') }
catch { if ($_.Exception.Message -match 'INVALID_ARGUMENTS') { $badCellCaught = $true } else { throw } }
if (-not $badCellCaught) { throw 'Resolve-GridCellClip must reject D1 for 3x3' }

# 4.3 Live .NET System.Drawing SoM + Grid + History rendering (zero foreground windows)
$bgR = 240; $bgG = 244; $bgB = 248
$bmp = New-Object System.Drawing.Bitmap 960, 600
try {
  $gInit = [System.Drawing.Graphics]::FromImage($bmp)
  try { $gInit.Clear([System.Drawing.Color]::FromArgb(255, $bgR, $bgG, $bgB)) } finally { $gInit.Dispose() }

  $boxes = New-Object System.Collections.Generic.List[object]
  $pwd1 = @{ id = 1; label = 'Pwd1'; x = 30; y = 520; width = 100; height = 28; isPassword = $true }
  $pwd2 = @{ id = 2; label = 'Pwd2'; x = 160; y = 520; width = 100; height = 28; type = 'password' }
  $pwdExt = @{ x = 290; y = 520; width = 100; height = 28 }
  $pwdOverlap = @{ id = 3; label = 'Overlap'; x = 300; y = 522; width = 80; height = 22 }
  $boxes.Add($pwd1); $boxes.Add($pwd2); $boxes.Add($pwdOverlap)

  $regBoxes = New-Object System.Collections.Generic.List[object]
  for ($i = 0; $i -lt 68; $i++) {
    $col = $i % 10
    $row = [int][Math]::Floor($i / 10)
    $b = @{ id = ($i + 1); label = "Control$i"; x = (12 + $col * 92); y = (24 + $row * 68); width = 62; height = 26 }
    $regBoxes.Add($b)
    $boxes.Add($b)
  }
  $histPts = @(
    @{ x = 520; y = 540; step = 1 },
    @{ x = 600; y = 540; step = 2 },
    @{ x = 680; y = 540; step = 3 },
    @{ x = 760; y = 540; step = 4 },
    @{ x = 840; y = 540; step = 5 }
  )

  $annSummary = Invoke-DrawBitmapAnnotations -Bitmap $bmp -Annotate 'som+history' -SomBoxes $boxes.ToArray() -HistoryPoints $histPts -Grid '4x3' -PasswordRects @($pwdExt) -OriginX 0 -OriginY 0 -ScaleX 1.0 -ScaleY 1.0
  if ($annSummary.somDrawn -ne 60) { throw "Expected somDrawn=60, got $($annSummary.somDrawn)" }
  if ($annSummary.somSkippedPassword -ne 3) { throw "Expected somSkippedPassword=3, got $($annSummary.somSkippedPassword)" }
  if ($annSummary.historyDrawn -ne 3) { throw "Expected historyDrawn=3, got $($annSummary.historyDrawn)" }
  if (-not $annSummary.gridDrawn) { throw 'Expected gridDrawn=true' }

  # Verify drawn boxes have orange border and UNOCCLUDED centers
  for ($i = 0; $i -lt 60; $i++) {
    $b = $regBoxes[$i]
    $edgePx = $bmp.GetPixel($b.x, $b.y)
    if ($edgePx.R -eq $bgR -and $edgePx.G -eq $bgG -and $edgePx.B -eq $bgB) {
      throw "SoM box #$($i+1) border was not drawn at ($($b.x),$($b.y))"
    }
    $cx = $b.x + [int][Math]::Floor($b.width / 2)
    $cy = $b.y + [int][Math]::Floor($b.height / 2)
    $cenPx = $bmp.GetPixel($cx, $cy)
    if ($cenPx.R -ne $bgR -or $cenPx.G -ne $bgG -or $cenPx.B -ne $bgB) {
      throw "SoM box #$($i+1) center ($cx,$cy) was occluded: RGB($($cenPx.R),$($cenPx.G),$($cenPx.B))"
    }
  }
  # Verify boxes past 60 (indices 60..67) were NOT drawn
  for ($i = 60; $i -lt $regBoxes.Count; $i++) {
    $b = $regBoxes[$i]
    $px = $bmp.GetPixel($b.x + 2, $b.y)
    if (($b.x + 2) -notin @(240,241,480,481,720,721) -and $b.y -notin @(200,201,400,401)) {
      if ($px.R -ne $bgR -or $px.G -ne $bgG -or $px.B -ne $bgB) {
        throw "SoM box #$($i+1) beyond 60 cap must not be drawn"
      }
    }
  }
  # Verify password boxes untouched
  foreach ($pb in @($pwd1, $pwd2, $pwdOverlap)) {
    $pCheck = $bmp.GetPixel($pb.x, $pb.y)
    if ($pCheck.R -ne $bgR -or $pCheck.G -ne $bgG -or $pCheck.B -ne $bgB) {
      throw "Password rect $($pb.label) was unexpectedly annotated"
    }
  }
  # Verify history points 1..3 red, points 4..5 untouched
  for ($hi = 0; $hi -lt 3; $hi++) {
    $hp = $bmp.GetPixel($histPts[$hi].x, $histPts[$hi].y)
    if ($hp.R -lt 180 -or $hp.G -gt 90 -or $hp.B -gt 90) {
      throw "History point #$($hi+1) expected red crosshair, got RGB($($hp.R),$($hp.G),$($hp.B))"
    }
  }
  for ($hi = 3; $hi -lt 5; $hi++) {
    $hp = $bmp.GetPixel($histPts[$hi].x, $histPts[$hi].y)
    if ($hp.R -ne $bgR -or $hp.G -ne $bgG -or $hp.B -ne $bgB) {
      throw "History point #$($hi+1) beyond cap 3 must not be drawn"
    }
  }
  # Verify 4x3 grid line drawn at x=240 (col 1) and y=200 (row 1)
  $gv = $bmp.GetPixel(240, 580)
  $gh = $bmp.GetPixel(40, 200)
  if (($gv.R -eq $bgR -and $gv.G -eq $bgG -and $gv.B -eq $bgB) -or ($gh.R -eq $bgR -and $gh.G -eq $bgG -and $gh.B -eq $bgB)) {
    throw '4x3 grid lines were not drawn onto bitmap'
  }
} finally {
  $bmp.Dispose()
}

# 4.4 Privacy curtain enforcement on SoM & Get-StructuredDesktopExcerpt
$env:WCU_CONTROL_DIR = $ControlDir
$handoffFile = Join-Path $ControlDir 'handoff.json'
[IO.File]::WriteAllText($handoffFile, '{"state":"awaiting_human","privacyCurtain":true}', [Text.Encoding]::UTF8)
$script:PrivacyCurtainCache = @{ path = ''; ticks = [long]-1; active = $false }

$bmpPriv = New-Object System.Drawing.Bitmap 300, 200
try {
  $gPriv = [System.Drawing.Graphics]::FromImage($bmpPriv)
  try { $gPriv.Clear([System.Drawing.Color]::White) } finally { $gPriv.Dispose() }
  $privAnn = Invoke-DrawBitmapAnnotations -Bitmap $bmpPriv -Annotate 'som' -SomBoxes @(@{ id = 1; x = 40; y = 40; width = 80; height = 30 })
  if ($privAnn.somDrawn -ne 0 -or $privAnn.somSkippedReason -ne 'privacy_curtain') {
    throw "Privacy curtain must suppress SoM drawing: $($privAnn | ConvertTo-Json -Compress)"
  }
  $pxPriv = $bmpPriv.GetPixel(40, 40)
  if ($pxPriv.R -ne 255 -or $pxPriv.G -ne 255 -or $pxPriv.B -ne 255) {
    throw 'Privacy curtain bitmap must remain unmodified'
  }
} finally {
  $bmpPriv.Dispose()
}

$privExcerpt = Get-StructuredDesktopExcerpt -Window @{ nativeWindowHandle = 12345; processId = 999; className = 'CabinetWClass'; name = 'Documents' }
if ($null -ne $privExcerpt) { throw 'Get-StructuredDesktopExcerpt must return null when privacy curtain is active' }

# Disarm privacy curtain for remaining checks
[IO.File]::WriteAllText($handoffFile, '{"state":"running","privacyCurtain":false}', [Text.Encoding]::UTF8)
$script:PrivacyCurtainCache = @{ path = ''; ticks = [long]-1; active = $false }

# Explorer non-matching HWND must return null cleanly without leaking other windows (strict HWND isolation + COM cleanup)
$noMatchExplorer = Get-StructuredDesktopExcerpt -Window @{ nativeWindowHandle = 987654321; processId = 0; className = 'CabinetWClass'; name = 'NonExistentExplorer' } -BudgetMs 200
if ($null -ne $noMatchExplorer) { throw 'Explorer excerpt must never return paths for a non-matching HWND' }

# Test-TreeHasTableControl & Get-SomBoxesFromTree helper checks
if (-not (Test-TreeHasTableControl @{ controlType = 'Window'; children = @(@{ controlType = 'Pane'; children = @(@{ controlType = 'DataGrid' }) }) })) {
  throw 'Test-TreeHasTableControl must detect nested DataGrid'
}
if (Test-TreeHasTableControl @{ controlType = 'Window'; children = @(@{ controlType = 'Button' }) }) {
  throw 'Test-TreeHasTableControl must return false without DataGrid/Table'
}
$sampleTree = @{
  controlType = 'Window'
  children = @(
    @{ id = 'e1'; controlType = 'Button'; name = 'Save'; isOffscreen = $false; isPassword = $false; boundingBox = @{ x = 10; y = 10; width = 80; height = 28 } },
    @{ id = 'e2'; controlType = 'Edit'; name = 'Password'; isOffscreen = $false; isPassword = $true; boundingBox = @{ x = 10; y = 50; width = 120; height = 28 } },
    @{ id = 'e3'; controlType = 'Button'; name = 'Hidden'; isOffscreen = $true; isPassword = $false; boundingBox = @{ x = 10; y = 90; width = 80; height = 28 } }
  )
}
$extractedSom = Get-SomBoxesFromTree -TreeNode $sampleTree -MaxBoxes 60
if ($extractedSom.somBoxes.Count -ne 1 -or $extractedSom.somBoxes[0].elementId -ne 'e1' -or $extractedSom.passwordRects.Count -ne 1) {
  throw "Get-SomBoxesFromTree must collect visible non-password interactive controls and separate passwordRects: $($extractedSom | ConvertTo-Json -Depth 5 -Compress)"
}

# 4.5 Capture-Screenshot gridCell crop + scaleX/scaleY/origin + ReturnBitmap (no PNG encode when InMemory)
__WCU_CORE_REFS__
Add-Type -TypeDefinition @'
using System;
using System.Drawing;
public static class W6bNativeStub {
  public struct RECT { public int left, top, right, bottom; }
  public static bool IsIconic(IntPtr h) { return false; }
  public static int DwmGetWindowAttribute(IntPtr h, int a, out RECT r, int s) {
    r = new RECT { left = 100, top = 50, right = 1300, bottom = 950 };
    return 0;
  }
  public static bool GetWindowRect(IntPtr h, out RECT r) {
    r = new RECT { left = 100, top = 50, right = 1300, bottom = 950 };
    return true;
  }
  public static IntPtr FocusedWindow(IntPtr h) { return IntPtr.Zero; }
}
public sealed class W6bFakeGraphics : IDisposable {
  private readonly Graphics _inner;
  public W6bFakeGraphics(Bitmap b) { _inner = Graphics.FromImage(b); }
  public static W6bFakeGraphics FromImage(Bitmap b) { return new W6bFakeGraphics(b); }
  public void CopyFromScreen(int sx, int sy, int dx, int dy, Size sz) {
    _inner.Clear(Color.FromArgb(255, 240, 244, 248));
  }
  public System.Drawing.Drawing2D.InterpolationMode InterpolationMode {
    get { return _inner.InterpolationMode; } set { _inner.InterpolationMode = value; }
  }
  public System.Drawing.Drawing2D.PixelOffsetMode PixelOffsetMode {
    get { return _inner.PixelOffsetMode; } set { _inner.PixelOffsetMode = value; }
  }
  public System.Drawing.Drawing2D.SmoothingMode SmoothingMode {
    get { return _inner.SmoothingMode; } set { _inner.SmoothingMode = value; }
  }
  public void DrawImage(Image img, int x, int y, int w, int h) { _inner.DrawImage(img, x, y, w, h); }
  public void Dispose() { _inner.Dispose(); }
}
'@ -ReferencedAssemblies (Get-HelperReferences)

function script:Get-ExtendedFrameBounds { param([long]$Hwnd) return @{ x = 100; y = 50; width = 1200; height = 900 } }
function script:Test-WindowScreenCapture { param($Hwnd, $Bounds, $VirtualScreen) return $true }
function script:Try-PrintWindowCapture { param($Hwnd, $Width, $Height) return $null }
function script:Remove-OldScreenshots { }
function script:Convert-Rect { param($r) return $null }

Load-AstFunc 'Capture-Screenshot' {
  param($t)
  $t = $t.Replace('[WindowsComputerUseNative]', '[W6bNativeStub]')
  $t = $t.Replace('[System.Drawing.Graphics]', '[W6bFakeGraphics]')
  $t = $t.Replace('[System.Windows.Forms.SystemInformation]::VirtualScreen', '([Drawing.Rectangle]::new(0,0,1920,1080))')
  return $t
}

$capGrid = Capture-Screenshot -WindowElement @{ nativeWindowHandle = 42; processId = 420 } -Grid '3x3' -GridCell 'B2' -MaxWidth 200 -Annotate 'som+history' -SomBoxes @(@{ id = 1; x = 550; y = 400; width = 80; height = 30 }) -HistoryPoints @(@{ x = 700; y = 500 }) -InMemory
if ($capGrid.bounds.x -ne 500 -or $capGrid.bounds.y -ne 350 -or $capGrid.bounds.width -ne 400 -or $capGrid.bounds.height -ne 300) {
  throw "gridCell B2 crop bounds mismatch: $($capGrid.bounds | ConvertTo-Json -Compress)"
}
if ($capGrid.origin.x -ne 500 -or $capGrid.origin.y -ne 350) {
  throw "gridCell B2 origin mismatch: $($capGrid.origin | ConvertTo-Json -Compress)"
}
if ($capGrid.grid -ne '3x3' -or $capGrid.gridCell -ne 'B2' -or $capGrid.annotate -ne 'som+history' -or $capGrid.annotated -ne $true) {
  throw "gridCell/annotate metadata mismatch: grid=$($capGrid.grid) cell=$($capGrid.gridCell) annotate=$($capGrid.annotate) annotated=$($capGrid.annotated)"
}
if ([Math]::Abs($capGrid.scaleX - 0.5) -gt 0.001 -or [Math]::Abs($capGrid.scaleY - 0.5) -gt 0.001 -or [Math]::Abs($capGrid.imageScale - 0.5) -gt 0.001) {
  throw "Expected scaleX=scaleY=imageScale=0.5, got scaleX=$($capGrid.scaleX) scaleY=$($capGrid.scaleY) imageScale=$($capGrid.imageScale)"
}
if ($capGrid.annotations.somDrawn -ne 1 -or $capGrid.annotations.historyDrawn -ne 1 -or $capGrid.annotations.gridDrawn) {
  throw "Unexpected annotation summary: $($capGrid.annotations | ConvertTo-Json -Compress)"
}

# Issue #165: Capture-Screenshot -Grid 'coords' metadata & gridCell mutual exclusion
$capCoords = Capture-Screenshot -WindowElement @{ nativeWindowHandle = 42; processId = 420 } -MaxWidth 600 -Grid 'coords' -GridStep 50 -GridMajorStep 200 -GridLabels:$false -InMemory
if ($capCoords.grid -ne 'coords' -or $capCoords.gridStep -ne 50 -or $capCoords.gridMajorStep -ne 200 -or $capCoords.gridLabels -ne $false -or $capCoords.annotated -ne $true) {
  throw "coords grid capture metadata mismatch: grid=$($capCoords.grid) step=$($capCoords.gridStep) major=$($capCoords.gridMajorStep) labels=$($capCoords.gridLabels)"
}
$coordsWithCellCaught = $false
try { [void](Capture-Screenshot -WindowElement @{ nativeWindowHandle = 42; processId = 420 } -Grid 'coords' -GridCell 'A1' -InMemory) }
catch { if ($_.Exception.Message -match 'INVALID_ARGUMENTS') { $coordsWithCellCaught = $true } else { throw } }
if (-not $coordsWithCellCaught) { throw 'Capture-Screenshot must reject grid=coords combined with gridCell' }

# Verify -ReturnBitmap -InMemory skips PNG encode completely
$capBmpOnly = Capture-Screenshot -WindowElement @{ nativeWindowHandle = 42; processId = 420 } -MaxWidth 400 -InMemory -ReturnBitmap -IncludeImageData:$false
try {
  if ($null -eq $capBmpOnly['bitmap'] -or $capBmpOnly['bitmap'].Width -ne 400 -or $capBmpOnly['bitmap'].Height -ne 300) {
    throw 'Capture-Screenshot -ReturnBitmap did not return expected in-memory Bitmap'
  }
  if ($null -ne $capBmpOnly['pngBytes'] -or $capBmpOnly.bytes -ne 0) {
    throw 'Capture-Screenshot -ReturnBitmap -InMemory must skip PNG encoding'
  }
} finally {
  if ($null -ne $capBmpOnly['bitmap']) { $capBmpOnly['bitmap'].Dispose() }
}

# 4.6 Real csc.exe /warnaserror compile of WcuOcrCs with exact build-native.ps1 references
#     and Live WinRT OCR Direct BGRA (RecognizeRawBgra / Invoke-Ocr -Bitmap) vs RecognizeStream parity
$fw = Get-NetFxFrameworkDir
$csc = Join-Path $fw 'csc.exe'
$winmdDir = Join-Path ([Environment]::GetEnvironmentVariable('SystemRoot')) 'System32\WinMetadata'
$winmds = @('Windows.Media.winmd','Windows.Storage.winmd','Windows.Graphics.winmd','Windows.Foundation.winmd','Windows.Globalization.winmd')
$hasWinmd = $true
foreach ($w in $winmds) { if (-not [IO.File]::Exists((Join-Path $winmdDir $w))) { $hasWinmd = $false } }
if (-not $hasWinmd) { throw 'WinMetadata winmd files required on Windows 10/11' }

$wcuOcrCs = Get-AstScriptLiteral 'WcuOcrCs'
$ocrCsFile = Join-Path $CompileDir 'wcu-ocr.cs'
$ocrDllFile = Join-Path $CompileDir 'wcu-ocr.dll'
[IO.File]::WriteAllText($ocrCsFile, $wcuOcrCs, [Text.Encoding]::UTF8)
$ocrRefs = @($winmds | ForEach-Object { '/r:' + (Join-Path $winmdDir $_) }) + @(
  ('/r:' + (Join-Path $fw 'System.Runtime.dll')),
  ('/r:' + (Join-Path $fw 'System.dll')),
  ('/r:' + (Join-Path $fw 'System.Runtime.WindowsRuntime.dll'))
)
$ocrOut = & $csc (@('/nologo','/warnaserror','/optimize+','/codepage:65001','/target:library',"/out:$ocrDllFile") + $ocrRefs + @($ocrCsFile)) 2>&1
if ($LASTEXITCODE -ne 0) { throw "WcuOcrCs csc.exe /warnaserror failed: $($ocrOut | Out-String)" }

$installed = @()
$ocrParityChecked = $false
$ocrCasesSummary = @()

if ($PSVersionTable.PSEdition -eq 'Core') {
  # WinRT .winmd projection requires .NET Framework 4.x (matching production Read-OcrWithWindowsPowerShell).
  $winPs51 = Get-WindowsPowerShellExe
  $winRtScript = Join-Path $CompileDir 'w6b-ocr-winrt.ps1'
  $winRtBody = @'
param([string]$UiaPath, [string]$OcrDllFile)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing
$uiaSrc = [IO.File]::ReadAllText($UiaPath, [Text.Encoding]::UTF8)
$t = $null; $e = $null
$uiaAst = [System.Management.Automation.Language.Parser]::ParseInput($uiaSrc, [ref]$t, [ref]$e)
foreach ($fn in @('Get-Prop','Invoke-Safe','Convert-BitmapToBgraBytes','Get-OcrLruCacheKey','Get-OcrLruCachedResult','Set-OcrLruCachedResult','Invoke-Ocr')) {
  $n = $uiaAst.Find({ param($x) $x -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $x.Name -eq $fn }, $true)
  if ($null -ne $n) { . ([scriptblock]::Create(([regex]::Replace($n.Extent.Text, '^\s*function\s+' + [regex]::Escape($fn) + '\b', "function script:$fn")))) }
}
$script:OcrResultCache = @{}
$script:OcrResultCacheOrder = New-Object System.Collections.Generic.List[string]
$script:OcrResultCacheMax = 16
function script:Assert-NoPrivacyCurtain { param([string]$Op) }
function script:Get-OcrHelper { }
[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes($OcrDllFile))
$installedText = [WindowsComputerUseOcr]::InstalledLanguages()
$installed = @(([regex]::Match($installedText, 'languages: (.+?)\. ')).Groups[1].Value -split ', ' | Where-Object { $_ -and $_ -ne 'none' })
$ocrParityChecked = $false
$ocrCasesSummary = @()
if ($installed.Count -gt 0) {
  function New-TextBitmap {
    param([string[]]$Lines, [int]$Px, [bool]$Dark = $false, [string]$FontName = 'Segoe UI')
    $b = New-Object System.Drawing.Bitmap 640, (48 + 56 * $Lines.Count)
    $gr = [System.Drawing.Graphics]::FromImage($b)
    $font = $null; $brush = $null
    try {
      if ($Dark) {
        $gr.Clear([System.Drawing.Color]::FromArgb(255, 20, 24, 30))
        $brush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 235, 240, 245))
      } else {
        $gr.Clear([System.Drawing.Color]::White)
        $brush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 24, 24, 24))
      }
      $gr.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::ClearTypeGridFit
      $font = New-Object System.Drawing.Font $FontName, ([float]$Px), ([System.Drawing.FontStyle]::Regular), ([System.Drawing.GraphicsUnit]::Pixel)
      for ($i = 0; $i -lt $Lines.Count; $i++) { $gr.DrawString($Lines[$i], $font, $brush, 24, (20 + 56 * $i)) }
    } finally {
      if ($null -ne $font) { $font.Dispose() }
      if ($null -ne $brush) { $brush.Dispose() }
      $gr.Dispose()
    }
    return $b
  }
  $cases = @(
    @{ name = 'normal28px'; lines = @('Settings', 'Display scale'); px = 28; dark = $false; font = 'Segoe UI'; expect = @('Settings', 'Display') },
    @{ name = 'small12px';  lines = @('Settings', 'Display scale'); px = 12; dark = $false; font = 'Segoe UI'; expect = @('Settings') },
    @{ name = 'dark24px';   lines = @('Settings', 'Window');        px = 24; dark = $true;  font = 'Segoe UI'; expect = @('Settings') }
  )
  $zhLang = @($installed | Where-Object { $_ -like 'zh*' })[0]
  if ($zhLang) {
    $cases += @{ name = 'cjk20px'; lines = @('安装选项', '确定'); px = 20; dark = $false; font = 'Microsoft YaHei UI'; expect = @('安装选项'); lang = $zhLang }
  }
  foreach ($tc in $cases) {
    $tb = New-TextBitmap -Lines $tc.lines -Px $tc.px -Dark $tc.dark -FontName $tc.font
    try {
      $ms = New-Object System.IO.MemoryStream
      try { $tb.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png); $pngBytes = $ms.ToArray() } finally { $ms.Dispose() }
      $langArg = if ($tc.ContainsKey('lang')) { [string]$tc.lang } else { '' }
      $resBgra = Invoke-Ocr -Bitmap $tb -Language $langArg
      $resPng  = Invoke-Ocr -PngBytes $pngBytes -Language $langArg
      if ($resBgra.language -ne $resPng.language) { throw "OCR language mismatch on $($tc.name)" }
      foreach ($tok in $tc.expect) {
        if (($resBgra.text -replace '\s', '') -notmatch [regex]::Escape(($tok -replace '\s', ''))) { throw "Direct BGRA OCR missed '$tok' on $($tc.name)" }
        if (($resPng.text -replace '\s', '') -notmatch [regex]::Escape(($tok -replace '\s', ''))) { throw "PNG Stream OCR missed '$tok' on $($tc.name)" }
      }
      if ($resBgra.lines.Count -eq 0 -or $resPng.lines.Count -eq 0) { throw "Empty OCR lines on $($tc.name)" }
      $wBgra = $resBgra.lines[0].words[0]; $wPng = $resPng.lines[0].words[0]
      if ($null -eq $wBgra -or $null -eq $wPng) { throw "Missing expected word box on $($tc.name)" }
      if ([Math]::Abs($wBgra.x - $wPng.x) -gt 4 -or [Math]::Abs($wBgra.y - $wPng.y) -gt 4 -or [Math]::Abs($wBgra.width - $wPng.width) -gt 6 -or [Math]::Abs($wBgra.height - $wPng.height) -gt 6) {
        throw "OCR word box parity exceeded tolerance on $($tc.name)"
      }
      $resBgraCached = Invoke-Ocr -Bitmap $tb -Language $langArg
      if (($resBgraCached | ConvertTo-Json -Depth 15 -Compress) -ne ($resBgra | ConvertTo-Json -Depth 15 -Compress)) {
        throw "Direct BGRA OCR cache hit diverged on $($tc.name)"
      }
      $ocrCasesSummary += [ordered]@{ name = $tc.name; bgraScale = $resBgra.readScale; pngScale = $resPng.readScale; language = $resBgra.language }
    } finally { $tb.Dispose() }
  }
  $ocrParityChecked = $true
}
@{ installed = $installed; ocrParityChecked = $ocrParityChecked; ocrCases = $ocrCasesSummary } | ConvertTo-Json -Depth 6 -Compress
'@
  [IO.File]::WriteAllText($winRtScript, $winRtBody, [Text.UTF8Encoding]::new($true))
  $winRtOut = & $winPs51 -NoProfile -STA -ExecutionPolicy Bypass -File $winRtScript -UiaPath $UiaPath -OcrDllFile $ocrDllFile 2>&1
  if ($LASTEXITCODE -ne 0) { throw "WinRT OCR 5.1 parity sub-check failed: $($winRtOut | Out-String)" }
  $winRtJson = ($winRtOut | Where-Object { $_ -is [string] -and $_.Trim().StartsWith('{') } | Select-Object -Last 1) | ConvertFrom-Json
  $installed = @($winRtJson.installed)
  $ocrParityChecked = [bool]$winRtJson.ocrParityChecked
  $ocrCasesSummary = @($winRtJson.ocrCases)
} else {
  [void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes($ocrDllFile))
  function script:Get-OcrHelper { }

  $installedText = [WindowsComputerUseOcr]::InstalledLanguages()
  $installed = @(([regex]::Match($installedText, 'languages: (.+?)\. ')).Groups[1].Value -split ', ' | Where-Object { $_ -and $_ -ne 'none' })
}

if ($PSVersionTable.PSEdition -ne 'Core' -and $installed.Count -gt 0) {
  function New-TextBitmap {
    param([string[]]$Lines, [int]$Px, [bool]$Dark = $false, [string]$FontName = 'Segoe UI')
    $b = New-Object System.Drawing.Bitmap 640, (48 + 56 * $Lines.Count)
    $gr = [System.Drawing.Graphics]::FromImage($b)
    $font = $null; $brush = $null
    try {
      if ($Dark) {
        $gr.Clear([System.Drawing.Color]::FromArgb(255, 20, 24, 30))
        $brush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 235, 240, 245))
      } else {
        $gr.Clear([System.Drawing.Color]::White)
        $brush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 24, 24, 24))
      }
      $gr.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::ClearTypeGridFit
      $font = New-Object System.Drawing.Font $FontName, ([float]$Px), ([System.Drawing.FontStyle]::Regular), ([System.Drawing.GraphicsUnit]::Pixel)
      for ($i = 0; $i -lt $Lines.Count; $i++) {
        $gr.DrawString($Lines[$i], $font, $brush, 24, (20 + 56 * $i))
      }
    } finally {
      if ($null -ne $font) { $font.Dispose() }
      if ($null -ne $brush) { $brush.Dispose() }
      $gr.Dispose()
    }
    return $b
  }

  $cases = @(
    @{ name = 'normal28px'; lines = @('Settings', 'Display scale'); px = 28; dark = $false; font = 'Segoe UI'; expect = @('Settings', 'Display') },
    @{ name = 'small12px';  lines = @('Settings', 'Display scale'); px = 12; dark = $false; font = 'Segoe UI'; expect = @('Settings') },
    @{ name = 'dark24px';   lines = @('Settings', 'Window');        px = 24; dark = $true;  font = 'Segoe UI'; expect = @('Settings') }
  )
  $zhLang = @($installed | Where-Object { $_ -like 'zh*' })[0]
  if ($zhLang) {
    $cases += @{ name = 'cjk20px'; lines = @('安装选项', '确定'); px = 20; dark = $false; font = 'Microsoft YaHei UI'; expect = @('安装选项'); lang = $zhLang }
  }
  foreach ($tc in $cases) {
    $tb = New-TextBitmap -Lines $tc.lines -Px $tc.px -Dark $tc.dark -FontName $tc.font
    try {
      $ms = New-Object System.IO.MemoryStream
      try { $tb.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png); $pngBytes = $ms.ToArray() }
      finally { $ms.Dispose() }

      $langArg = if ($tc.ContainsKey('lang')) { [string]$tc.lang } else { '' }
      $resBgra = Invoke-Ocr -Bitmap $tb -Language $langArg
      $resPng  = Invoke-Ocr -PngBytes $pngBytes -Language $langArg

      if ($resBgra.language -ne $resPng.language) {
        throw "OCR language mismatch on $($tc.name): bgra=$($resBgra.language) png=$($resPng.language)"
      }
      foreach ($tok in $tc.expect) {
        if (($resBgra.text -replace '\s', '') -notmatch [regex]::Escape(($tok -replace '\s', ''))) {
          throw "Direct BGRA OCR missed '$tok' on $($tc.name): got '$($resBgra.text)'"
        }
        if (($resPng.text -replace '\s', '') -notmatch [regex]::Escape(($tok -replace '\s', ''))) {
          throw "PNG Stream OCR missed '$tok' on $($tc.name): got '$($resPng.text)'"
        }
      }
      # Verify word bounding box parity on the first line (within <= 4 px)
      if ($resBgra.lines.Count -eq 0 -or $resPng.lines.Count -eq 0) { throw "Empty OCR lines on $($tc.name)" }
      $wBgra = $resBgra.lines[0].words[0]
      $wPng  = $resPng.lines[0].words[0]
      if ($null -eq $wBgra -or $null -eq $wPng) { throw "Missing expected word box on $($tc.name)" }
      if ([Math]::Abs($wBgra.x - $wPng.x) -gt 4 -or [Math]::Abs($wBgra.y - $wPng.y) -gt 4 -or
          [Math]::Abs($wBgra.width - $wPng.width) -gt 6 -or [Math]::Abs($wBgra.height - $wPng.height) -gt 6) {
        throw "OCR word box parity exceeded tolerance on $($tc.name): bgra=$($wBgra | ConvertTo-Json -Compress) png=$($wPng | ConvertTo-Json -Compress)"
      }

      # Also verify repeat call hits LRU cache identically
      $resBgraCached = Invoke-Ocr -Bitmap $tb -Language $langArg
      if (($resBgraCached | ConvertTo-Json -Depth 15 -Compress) -ne ($resBgra | ConvertTo-Json -Depth 15 -Compress)) {
        throw "Direct BGRA OCR cache hit diverged on $($tc.name)"
      }

      $ocrCasesSummary += [ordered]@{
        name = $tc.name
        bgraScale = $resBgra.readScale
        pngScale = $resPng.readScale
        language = $resBgra.language
      }
    } finally {
      $tb.Dispose()
    }
  }
  $ocrParityChecked = $true
}

@{
  ok = $true
  astParsed = $true
  gridCellParity = $true
  dotnetDrawingVerified = $true
  privacyCurtainSuppressed = $true
  structuredExcerptGuarded = $true
  captureGridAndReturnBitmapVerified = $true
  ocrCscWarnAsErrorClean = $true
  ocrParityChecked = $ocrParityChecked
  ocrLanguages = $installed
  ocrCases = $ocrCasesSummary
} | ConvertTo-Json -Depth 6 -Compress
`;

  writeFileSync(harnessPath, '\ufeff' + psHarness.replace('__WCU_CORE_REFS__', psDotSourceCoreReferences()), 'utf8');
  const res = spawnSync(
    powershell,
    [
      '-NoProfile',
      '-STA',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      harnessPath,
      '-UiaPath',
      uiaPath,
      '-ControlDir',
      controlDir,
      '-CompileDir',
      compileDir,
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 90000 },
  );

  assert.equal(
    res.status,
    0,
    `PowerShell W6B harness failed (exit=${res.status}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
  );
  const lastLine = res.stdout.trim().split(/\r?\n/).pop();
  const psSummary = JSON.parse(lastLine);
  assert.equal(psSummary.ok, true);
  assert.equal(psSummary.astParsed, true);
  assert.equal(psSummary.gridCellParity, true);
  assert.equal(psSummary.dotnetDrawingVerified, true);
  assert.equal(psSummary.privacyCurtainSuppressed, true);
  assert.equal(psSummary.structuredExcerptGuarded, true);
  assert.equal(psSummary.captureGridAndReturnBitmapVerified, true);
  assert.equal(psSummary.ocrCscWarnAsErrorClean, true);
  results.powershellAndWinRt = psSummary;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log(JSON.stringify({ passed: true, ...results }));
