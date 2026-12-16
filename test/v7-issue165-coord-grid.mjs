// Issue #165 verification suite: Pixel coordinate ruler grid overlay (`grid: "coords"`).
// Covers:
// 1. Pure-JS resolveCoordGridOptions clamping, major>=step invariant, and 400-line/axis anti-stall guardrail.
// 2. Pure-JS annotatePngBuffer (`grid: "coords"`): 1x, 0.5x/anisotropic scaleX!=scaleY, clip+zoom 2x,
//    negative multi-monitor origins, gridLabels:false (0 label pixels), top-left (0,0) anti-collision,
//    non-multiple majorStep, strict passwordRects zero-contamination, RGB & RGBA round-trip, SoM+history coexistence.
// 3. VisualControls clean-input isolation (never feeds grid/annotated screenshot into local visual detector).
// 4. Live PowerShell .NET System.Drawing + Capture-Screenshot (`grid: "coords"`, clip+zoom, negative origin,
//    imageScale!=1, gridLabels:false, passwordRects skip, metadata, gridCell rejection, 400-line guardrail)
//    and OCR / Confirm-VisualPoint unannotated-input isolation verification.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { psDotSourceCoreReferences } from './netfx-helpers.mjs';
import zlib, { deflateSync, inflateSync } from 'node:zlib';

import {
  BrowserLane,
} from '../mcp/browser.mjs';
import {
  BidiBrowserLane,
  discoverGecko,
  localValue,
} from '../mcp/browser-bidi.mjs';
import {
  COORD_GRID_DEFAULT_MAJOR_STEP,
  COORD_GRID_DEFAULT_STEP,
  COORD_GRID_MAX_LINES_PER_AXIS,
  VisualControls,
  annotatePngBuffer,
  resolveCoordGridOptions,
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

function decodePng(buf) {
  assert.ok(Buffer.isBuffer(buf) && buf.length >= 33, 'Valid PNG buffer required');
  assert.ok(buf.subarray(0, 8).equals(PNG_SIG), 'Invalid PNG signature');
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idatChunks = [];
  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataEnd = offset + 8 + len;
    const expectedCrc = zlib.crc32(buf.subarray(offset + 4, dataEnd)) >>> 0;
    assert.equal(buf.readUInt32BE(dataEnd), expectedCrc, `CRC mismatch in ${type}`);
    const data = buf.subarray(offset + 8, dataEnd);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9];
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  assert.ok(channels === 3 || channels === 4, `Unexpected colorType ${colorType}`);
  const rowSize = width * channels + 1;
  const rows = inflateSync(Buffer.concat(idatChunks));
  assert.equal(rows.length, rowSize * height);
  // Support any standard PNG scanline filter (PowerShell PNG encoder may use Sub/Up/Paeth)
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
  };
  for (let y = 0; y < height; y++) {
    const start = y * rowSize + 1;
    const filter = rows[start - 1];
    const stride = width * channels;
    if (filter === 0) continue;
    if (filter === 1) {
      for (let x = channels; x < stride; x++) rows[start + x] = (rows[start + x] + rows[start + x - channels]) & 0xff;
    } else if (filter === 2) {
      if (y > 0) for (let x = 0; x < stride; x++) rows[start + x] = (rows[start + x] + rows[start + x - rowSize]) & 0xff;
    } else if (filter === 3) {
      for (let x = 0; x < stride; x++) {
        const l = x >= channels ? rows[start + x - channels] : 0;
        const u = y > 0 ? rows[start + x - rowSize] : 0;
        rows[start + x] = (rows[start + x] + ((l + u) >> 1)) & 0xff;
      }
    } else if (filter === 4) {
      for (let x = 0; x < stride; x++) {
        const l = x >= channels ? rows[start + x - channels] : 0;
        const u = y > 0 ? rows[start + x - rowSize] : 0;
        const ul = (y > 0 && x >= channels) ? rows[start + x - rowSize - channels] : 0;
        rows[start + x] = (rows[start + x] + paeth(l, u, ul)) & 0xff;
      }
    } else {
      throw new Error(`Unsupported PNG filter ${filter}`);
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

function expectedBlend(bg, fg, alpha) {
  const inv = 255 - alpha;
  return [
    ((fg[0] * alpha + bg[0] * inv + 127) / 255) | 0,
    ((fg[1] * alpha + bg[1] * inv + 127) / 255) | 0,
    ((fg[2] * alpha + bg[2] * inv + 127) / 255) | 0,
  ];
}

function rgbClose(a, b, tol = 2) {
  return Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol && Math.abs(a[2] - b[2]) <= tol;
}

const MINOR_RGB = [0, 195, 230];
const MINOR_ALPHA = 70;
const MAJOR_RGB = [0, 195, 230];
const MAJOR_ALPHA = 160;

const summary = {};

// ============================================================================
// 1. Pure-JS resolveCoordGridOptions clamping & anti-stall guardrails
// ============================================================================
{
  assert.deepEqual(resolveCoordGridOptions({}), {
    gridStep: COORD_GRID_DEFAULT_STEP,
    gridMajorStep: COORD_GRID_DEFAULT_MAJOR_STEP,
    gridLabels: true,
    clampedByLineLimit: false,
  });
  assert.deepEqual(resolveCoordGridOptions({ gridStep: 2, gridMajorStep: 2 }), {
    gridStep: 4,
    gridMajorStep: 4,
    gridLabels: true,
    clampedByLineLimit: false,
  });
  assert.deepEqual(resolveCoordGridOptions({ gridStep: 0, gridMajorStep: -50 }), {
    gridStep: 50,
    gridMajorStep: 200,
    gridLabels: true,
    clampedByLineLimit: false,
  });
  assert.deepEqual(resolveCoordGridOptions({ gridStep: 5000, gridMajorStep: 9000 }), {
    gridStep: 1000,
    gridMajorStep: 4000,
    gridLabels: true,
    clampedByLineLimit: false,
  });
  // Omitted gridMajorStep raises to gridStep when gridStep > 200
  assert.deepEqual(resolveCoordGridOptions({ gridStep: 300 }), {
    gridStep: 300,
    gridMajorStep: 300,
    gridLabels: true,
    clampedByLineLimit: false,
  });
  // Explicit gridMajorStep < gridStep raises to gridStep
  assert.deepEqual(resolveCoordGridOptions({ gridStep: 120, gridMajorStep: 60, gridLabels: false }), {
    gridStep: 120,
    gridMajorStep: 120,
    gridLabels: false,
    clampedByLineLimit: false,
  });
  // 400-line/axis anti-stall guardrail on ultra-wide 7680px span with tiny step=4
  // cM(200)=39, minorBudget=361 => cand=floor(7680/361)+1=22, unionUpperBound(7680,22,200)=386 <= 400
  const wideClamped = resolveCoordGridOptions({ gridStep: 4, gridMajorStep: 200 }, 7680, 1080, 1, 1);
  assert.equal(wideClamped.clampedByLineLimit, true);
  assert.equal(wideClamped.gridStep, 22);
  assert.equal(wideClamped.gridMajorStep, 200);
  assert.ok(Math.floor(7680 / wideClamped.gridStep) + 1 <= COORD_GRID_MAX_LINES_PER_AXIS);

  // Extreme tiny scale (span = 100000) raises both step and majorStep safely
  // cM(200)=501 > 400 => major=floor(100000/400)+1=251 (cM=399), minorBudget=1 => step=251
  const tinyScaleClamped = resolveCoordGridOptions({ gridStep: 50, gridMajorStep: 200 }, 1000, 600, 0.01, 0.01);
  assert.equal(tinyScaleClamped.clampedByLineLimit, true);
  assert.equal(tinyScaleClamped.gridStep, 251);
  assert.equal(tinyScaleClamped.gridMajorStep, 251);

  // P2-2: Union-of-major-and-minor guardrail on coprime & dense spans
  const guard8000 = resolveCoordGridOptions({ gridStep: 4, gridMajorStep: 20 }, 400, 200, 0.05, 0.05);
  assert.equal(guard8000.clampedByLineLimit, true);
  assert.equal(guard8000.gridStep, 21);
  assert.equal(guard8000.gridMajorStep, 21);

  const coprime3840 = resolveCoordGridOptions({ gridStep: 4, gridMajorStep: 11 }, 3840, 12, 1, 1);
  assert.equal(coprime3840.clampedByLineLimit, true);
  assert.equal(coprime3840.gridStep, 11);
  assert.equal(coprime3840.gridMajorStep, 11);

  const coprime1600 = resolveCoordGridOptions({ gridStep: 4, gridMajorStep: 5 }, 1600, 12, 1, 1);
  assert.equal(coprime1600.clampedByLineLimit, true);
  assert.equal(coprime1600.gridStep, 5);
  assert.equal(coprime1600.gridMajorStep, 5);

  const wideMajor200 = resolveCoordGridOptions({ gridStep: 4, gridMajorStep: 200 }, 3840, 12, 1, 1);
  assert.equal(wideMajor200.clampedByLineLimit, true);
  assert.equal(wideMajor200.gridStep, 11);
  assert.equal(wideMajor200.gridMajorStep, 200);

  // resolveGridCellClip must reject 'coords'
  assert.equal(resolveGridCellClip({ x: 0, y: 0, width: 800, height: 600 }, 'coords', 'A1'), null);

  summary.jsOptionsAndGuardrails = true;
}

// ============================================================================
// 2. Pure-JS annotatePngBuffer pixel-exact coordinate grid verification
// ============================================================================
{
  const bg = [240, 244, 248];
  const expMinor = expectedBlend(bg, MINOR_RGB, MINOR_ALPHA);
  const expMajor = expectedBlend(bg, MAJOR_RGB, MAJOR_ALPHA);

  // 2a. 1.0x whole window + gridLabels:false => ONLY exact line pixels modified (0 label pixels!)
  const base400x300 = encodePng(400, 300, 4, () => [...bg, 255]);
  const noLabelsBuf = annotatePngBuffer(base400x300, {
    grid: 'coords',
    gridStep: 50,
    gridMajorStep: 200,
    gridLabels: false,
    origin: { x: 100, y: 50 },
    scaleX: 1,
    scaleY: 1,
  });
  const decNoLabels = decodePng(noLabelsBuf);
  const expectedMinorX = new Set([0, 50, 150, 200, 250, 350]); // sx = 100,150,250,300,350,450
  const expectedMajorX = new Set([100, 300]); // sx = 200, 400
  const expectedMinorY = new Set([0, 50, 100, 200, 250]); // sy = 50,100,150,250,300
  const expectedMajorY = new Set([150]); // sy = 200
  for (let y = 0; y < decNoLabels.height; y++) {
    for (let x = 0; x < decNoLabels.width; x++) {
      const px = decNoLabels.pixel(x, y);
      const onMajorX = expectedMajorX.has(x);
      const onMajorY = expectedMajorY.has(y);
      const onMinorX = expectedMinorX.has(x);
      const onMinorY = expectedMinorY.has(y);
      if (!onMajorX && !onMajorY && !onMinorX && !onMinorY) {
        assert.equal(rgbEqual(px, bg), true, `Unexpected pixel modified at (${x},${y}) with gridLabels:false: ${px}`);
      } else if (onMajorX && !onMajorY && !onMinorY) {
        assert.equal(rgbClose(px, expMajor, 1), true, `Major V-line color mismatch at (${x},${y}): got ${px} exp ${expMajor}`);
      } else if (onMajorY && !onMajorX && !onMinorX) {
        assert.equal(rgbClose(px, expMajor, 1), true, `Major H-line color mismatch at (${x},${y}): got ${px} exp ${expMajor}`);
      } else if (onMinorX && !onMajorY && !onMinorY) {
        assert.equal(rgbClose(px, expMinor, 1), true, `Minor V-line color mismatch at (${x},${y}): got ${px} exp ${expMinor}`);
      } else if (onMinorY && !onMajorX && !onMinorX) {
        assert.equal(rgbClose(px, expMinor, 1), true, `Minor H-line color mismatch at (${x},${y}): got ${px} exp ${expMinor}`);
      }
    }
  }

  // 2b. Scaled 0.5x + anisotropic scaleX!=scaleY (0.5 vs 0.4)
  const anisoBuf = annotatePngBuffer(base400x300, {
    grid: 'coords',
    gridStep: 50,
    gridMajorStep: 200,
    gridLabels: false,
    origin: { x: 100, y: 200 },
    scaleX: 0.5,
    scaleY: 0.4,
  });
  const decAniso = decodePng(anisoBuf);
  // sx=200 -> ix = round((200-100)*0.5)=50 (major); sx=150 -> ix=25 (minor); sx=400 -> ix=150 (major)
  assert.equal(rgbClose(decAniso.pixel(50, 10), expMajor, 1), true, 'Aniso major X=200 at ix=50');
  assert.equal(rgbClose(decAniso.pixel(25, 10), expMinor, 1), true, 'Aniso minor X=150 at ix=25');
  assert.equal(rgbClose(decAniso.pixel(150, 10), expMajor, 1), true, 'Aniso major X=400 at ix=150');
  // sy=200 -> iy=0 (major); sy=250 -> iy=round(50*0.4)=20 (minor); sy=400 -> iy=round(200*0.4)=80 (major)
  assert.equal(rgbClose(decAniso.pixel(10, 0), expMajor, 1), true, 'Aniso major Y=200 at iy=0');
  assert.equal(rgbClose(decAniso.pixel(10, 20), expMinor, 1), true, 'Aniso minor Y=250 at iy=20');
  assert.equal(rgbClose(decAniso.pixel(10, 80), expMajor, 1), true, 'Aniso major Y=400 at iy=80');
  assert.equal(rgbEqual(decAniso.pixel(10, 11), bg), true, 'Off-grid pixel untouched');

  // imageScale fallback when scaleX/scaleY omitted
  const imgScaleBuf = annotatePngBuffer(base400x300, {
    grid: 'coords',
    gridStep: 100,
    gridMajorStep: 200,
    gridLabels: false,
    origin: { x: 0, y: 0 },
    imageScale: 0.5,
  });
  const decImgScale = decodePng(imgScaleBuf);
  assert.equal(rgbClose(decImgScale.pixel(100, 17), expMajor, 1), true, 'imageScale 0.5 major X=200 -> ix=100');
  assert.equal(rgbClose(decImgScale.pixel(50, 17), expMinor, 1), true, 'imageScale 0.5 minor X=100 -> ix=50');

  // 2c. Clip + zoom=2.0 magnified view
  const zoomBuf = annotatePngBuffer(base400x300, {
    grid: 'coords',
    gridStep: 25,
    gridMajorStep: 100,
    gridLabels: true,
    origin: { x: 120, y: 80 },
    scaleX: 2.0,
    scaleY: 2.0,
  });
  const decZoom = decodePng(zoomBuf);
  // sx=125 -> ix=10 (minor); sx=150 -> ix=60 (minor); sx=200 -> ix=160 (major)
  assert.equal(rgbClose(decZoom.pixel(10, 70), expMinor, 1), true, 'Zoom 2x minor X=125 -> ix=10');
  assert.equal(rgbClose(decZoom.pixel(60, 70), expMinor, 1), true, 'Zoom 2x minor X=150 -> ix=60');
  assert.equal(rgbClose(decZoom.pixel(160, 70), expMajor, 1), true, 'Zoom 2x major X=200 -> ix=160');
  // sy=100 -> iy=40 (major); sy=125 -> iy=90 (minor)
  assert.equal(rgbClose(decZoom.pixel(80, 40), expMajor, 1), true, 'Zoom 2x major Y=100 -> iy=40');
  assert.equal(rgbClose(decZoom.pixel(80, 90), expMinor, 1), true, 'Zoom 2x minor Y=125 -> iy=90');

  // 2d. Multi-monitor negative coordinates (origin = {-1920, -120}, scaleX=0.5, scaleY=1.0)
  const negBuf = annotatePngBuffer(base400x300, {
    grid: 'coords',
    gridStep: 50,
    gridMajorStep: 200,
    gridLabels: true,
    origin: { x: -1920, y: -120 },
    scaleX: 0.5,
    scaleY: 1.0,
  });
  const decNeg = decodePng(negBuf);
  // sx=-1900 -> ix=round(20*0.5)=10 (minor); sx=-1800 -> ix=round(120*0.5)=60 (major); sx=-1600 -> ix=160 (major)
  assert.equal(rgbClose(decNeg.pixel(10, 150), expMinor, 1), true, 'Negative minor X=-1900 -> ix=10');
  assert.equal(rgbClose(decNeg.pixel(60, 150), expMajor, 1), true, 'Negative major X=-1800 -> ix=60');
  assert.equal(rgbClose(decNeg.pixel(160, 150), expMajor, 1), true, 'Negative major X=-1600 -> ix=160');
  // sy=-100 -> iy=20 (minor); sy=0 -> iy=120 (major)
  assert.equal(rgbClose(decNeg.pixel(90, 20), expMinor, 1), true, 'Negative minor Y=-100 -> iy=20');
  assert.equal(rgbClose(decNeg.pixel(90, 120), expMajor, 1), true, 'Negative major Y=0 -> iy=120');
  // Check that negative label "-1800" painted high-contrast yellow glyph pixels near (63..96, 2..11)
  let yellowGlyphPx = 0;
  for (let y = 2; y <= 11; y++) {
    for (let x = 63; x <= 98; x++) {
      const p = decNeg.pixel(x, y);
      if (p[0] > 220 && p[1] > 210 && p[2] < 140) yellowGlyphPx++;
    }
  }
  assert.ok(yellowGlyphPx >= 15, `Expected yellow glyph pixels for negative label "-1800", got ${yellowGlyphPx}`);

  // 2e. Top-left (0,0) anti-collision: X="0" at top-left, Y="0" moves to top-right without colliding!
  const zeroOriginBuf = annotatePngBuffer(base400x300, {
    grid: 'coords',
    gridStep: 50,
    gridMajorStep: 200,
    gridLabels: true,
    origin: { x: 0, y: 0 },
    scaleX: 1,
    scaleY: 1,
  });
  const decZero = decodePng(zeroOriginBuf);
  let topLeftYellow = 0;
  for (let y = 2; y <= 11; y++) {
    for (let x = 3; x <= 12; x++) {
      const p = decZero.pixel(x, y);
      if (p[0] > 220 && p[1] > 210 && p[2] < 140) topLeftYellow++;
    }
  }
  let topRightYellow = 0;
  for (let y = 2; y <= 12; y++) {
    for (let x = 385; x <= 398; x++) {
      const p = decZero.pixel(x, y);
      if (p[0] > 220 && p[1] > 210 && p[2] < 140) topRightYellow++;
    }
  }
  assert.ok(topLeftYellow >= 6, `Expected top-left X="0" label pixels, got ${topLeftYellow}`);
  assert.ok(topRightYellow >= 6, `Expected Y="0" fallback label at top-right (avoiding (0,0) collision), got ${topRightYellow}`);

  // 2f. Non-multiple majorStep (gridStep=30, gridMajorStep=100) still draws major lines at 100, 200, 300
  const nonMultBuf = annotatePngBuffer(base400x300, {
    grid: 'coords',
    gridStep: 30,
    gridMajorStep: 100,
    gridLabels: false,
    origin: { x: 0, y: 0 },
  });
  const decNonMult = decodePng(nonMultBuf);
  assert.equal(rgbClose(decNonMult.pixel(100, 17), expMajor, 1), true, 'Non-multiple major X=100 must be drawn');
  assert.equal(rgbClose(decNonMult.pixel(200, 17), expMajor, 1), true, 'Non-multiple major X=200 must be drawn');
  assert.equal(rgbClose(decNonMult.pixel(90, 17), expMinor, 1), true, 'Minor X=90 must be drawn');

  // 2g. Strict passwordRects zero-contamination across major lines, minor lines, intersections, and label area
  const pwdTopBanner = { x: 185, y: 0, width: 60, height: 24 }; // covers X=200 major line & top label spot
  const pwdMidCross = { x: 170, y: 170, width: 80, height: 60 }; // covers (200,200) major intersection
  const pwdSomEntry = { id: 1, label: 'Secret', x: 40, y: 40, width: 40, height: 30, isPassword: true }; // covers (50,50) minor intersection
  const regularSom = { id: 2, label: 'Run', x: 260, y: 220, width: 70, height: 30 };
  const histPt = { x: 320, y: 140 };
  const pwdProtectedBuf = annotatePngBuffer(base400x300, {
    grid: 'coords',
    gridStep: 50,
    gridMajorStep: 200,
    gridLabels: true,
    origin: { x: 0, y: 0 },
    passwordRects: [pwdTopBanner, pwdMidCross],
    somBoxes: [pwdSomEntry, regularSom],
    historyPoints: [histPt],
  });
  const decPwd = decodePng(pwdProtectedBuf);
  for (const pr of [pwdTopBanner, pwdMidCross, pwdSomEntry]) {
    for (let y = pr.y; y < pr.y + pr.height; y++) {
      for (let x = pr.x; x < pr.x + pr.width; x++) {
        assert.equal(
          rgbEqual(decPwd.pixel(x, y), bg),
          true,
          `Password rect pixel (${x},${y}) contaminated by coords grid or overlay: ${decPwd.pixel(x, y)}`,
        );
      }
    }
  }
  // Confirm coexistence: major line outside password rect (off-intersection y=117), SoM border, and red history crosshair are all drawn
  assert.equal(rgbClose(decPwd.pixel(200, 117), expMajor, 1), true, 'Major X=200 outside password rect must still be drawn');
  assert.equal(rgbEqual(decPwd.pixel(regularSom.x, regularSom.y), bg), false, 'SoM box must coexist with coords grid');
  const hp = decPwd.pixel(histPt.x, histPt.y);
  assert.ok(hp[0] > 180 && hp[1] < 80 && hp[2] < 80, `History crosshair must coexist with coords grid, got ${hp}`);

  // 2h. Dark background + 3-channel RGB PNG round-trip
  const darkBg = [18, 22, 28];
  const baseDarkRgb = encodePng(320, 240, 3, () => darkBg);
  const darkBuf = annotatePngBuffer(baseDarkRgb, {
    grid: 'coords',
    gridStep: 50,
    gridMajorStep: 100,
    gridLabels: true,
    origin: { x: 0, y: 0 },
  });
  const decDark = decodePng(darkBuf);
  assert.equal(decDark.channels, 3);
  assert.equal(rgbClose(decDark.pixel(100, 77), expectedBlend(darkBg, MAJOR_RGB, MAJOR_ALPHA), 1), true, 'Dark RGB major line blend');
  assert.equal(rgbClose(decDark.pixel(50, 77), expectedBlend(darkBg, MINOR_RGB, MINOR_ALPHA), 1), true, 'Dark RGB minor line blend');

  // 2i. P2-2 coprime union stress cases: actual vertical lines drawn at y=1 MUST stay <= 400
  const coprimeCounts = {};
  for (const [w, step, major, expStep, expMajor] of [
    [3840, 4, 11, 11, 11],
    [1600, 4, 5, 5, 5],
    [3840, 4, 200, 11, 200],
  ]) {
    const resolved = resolveCoordGridOptions({ gridStep: step, gridMajorStep: major, gridLabels: false }, w, 12, 1, 1);
    assert.equal(resolved.gridStep, expStep, `${w} (${step},${major}) gridStep`);
    assert.equal(resolved.gridMajorStep, expMajor, `${w} (${step},${major}) gridMajorStep`);
    assert.equal(resolved.clampedByLineLimit, true, `${w} (${step},${major}) clamped`);
    const baseStrip = encodePng(w, 12, 4, () => [255, 255, 255, 255]);
    const outStrip = decodePng(annotatePngBuffer(baseStrip, {
      grid: 'coords',
      gridStep: step,
      gridMajorStep: major,
      gridLabels: false,
    }));
    let vCount = 0;
    for (let x = 0; x < w; x++) {
      if (outStrip.pixel(x, 1)[0] !== 255) vCount++;
    }
    assert.ok(vCount > 0 && vCount <= COORD_GRID_MAX_LINES_PER_AXIS, `${w} (${step},${major}) drew ${vCount} vertical lines (limit ${COORD_GRID_MAX_LINES_PER_AXIS})`);
    coprimeCounts[`${w}_${step}_${major}`] = vCount;
  }
  summary.jsCoprimeUnionLineCounts = coprimeCounts;

  summary.jsCoordGridPixelExact = true;
}

// ============================================================================
// 3. VisualControls clean-input isolation (never consumes grid-annotated image)
// ============================================================================
{
  const cleanPng = encodePng(320, 240, 4, () => [220, 224, 228, 255]);
  const griddedPng = annotatePngBuffer(cleanPng, { grid: 'coords', gridStep: 50, gridMajorStep: 100 });
  assert.equal(cleanPng.equals(griddedPng), false);

  let parsedImageBuf = null;
  const mockParser = {
    async parse(imageBuf) {
      parsedImageBuf = imageBuf;
      return { controls: [], device: 'cpu' };
    },
  };
  const target = { nativeWindowHandle: 777, processId: 888 };
  const bounds = { x: 100, y: 100, width: 320, height: 240 };

  // 3a. Even when snapshot result.screenshot carries grid:'coords', VisualControls captures its own clean raw PNG
  const vcClean = new VisualControls(mockParser, async () => ({
    screenshot: {
      base64: cleanPng.toString('base64'),
      width: 320,
      height: 240,
      bounds,
      origin: { x: 100, y: 100 },
      imageScale: 1,
      method: 'screen-region',
    },
    windowObservation: { hwnd: 777, processId: 888, visibleBounds: bounds },
  }));
  const resClean = await vcClean.observe(
    {
      tree: { controlType: 'Window', boundingBox: bounds, children: [] },
      screenshot: {
        base64: griddedPng.toString('base64'),
        annotated: true,
        grid: 'coords',
        bounds,
        origin: { x: 100, y: 100 },
        imageScale: 1,
        method: 'screen-region',
      },
    },
    target,
    {},
    undefined,
    false,
    true,
  );
  assert.equal(resClean.status, 'ready');
  assert.ok(parsedImageBuf && parsedImageBuf.equals(cleanPng), 'Local visual parser MUST receive clean unannotated PNG');

  // 3b. Defense-in-depth: if capture callback ever returned an annotated/gridded shot, observationFrame rejects it
  let pollutedParseCalls = 0;
  const vcPolluted = new VisualControls(
    {
      async parse() {
        pollutedParseCalls++;
        return { controls: [], device: 'cpu' };
      },
    },
    async () => ({
      screenshot: {
        base64: griddedPng.toString('base64'),
        annotated: true,
        grid: 'coords',
        width: 320,
        height: 240,
        bounds,
        origin: { x: 100, y: 100 },
        imageScale: 1,
        method: 'screen-region',
      },
      windowObservation: { hwnd: 777, processId: 888, visibleBounds: bounds },
    }),
  );
  const resRejected = await vcPolluted.observe(
    { tree: { controlType: 'Window', boundingBox: bounds, children: [] } },
    target,
    {},
    undefined,
    false,
    true,
  );
  assert.equal(resRejected.status, 'unavailable');
  assert.match(resRejected.reason, /unannotated clean screenshot/i);
  assert.equal(pollutedParseCalls, 0, 'Local visual parser must NEVER be invoked on gridded/annotated images');

  summary.visualControlsCleanIsolation = true;
}

// ============================================================================
// 4. Live PowerShell .NET System.Drawing + Capture-Screenshot + OCR/Vision Isolation
// ============================================================================
const skipPs = process.argv.includes('--skip-ps');
if (!skipPs) {
const scratch = mkdtempSync(path.join(os.tmpdir(), 'wcu-issue165-coords-'));
try {
  // Check UTF-8 BOM
  const rawUia = readFileSync(uiaPath);
  assert.deepEqual([...rawUia.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'scripts/windows-uia.ps1 MUST retain UTF-8 BOM');

  const harnessPath = path.join(scratch, 'issue165-harness.ps1');
  const psHarness = String.raw`
param([string]$UiaPath)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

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

foreach ($fnName in @('Get-Prop','Invoke-Safe','Test-PrivacyCurtainActive','Assert-NoPrivacyCurtain','Resolve-GridCellClip','Get-SomBoxesFromTree','Invoke-DrawBitmapAnnotations')) {
  Load-AstFunc $fnName
}
$script:PrivacyCurtainCache = @{ path = ''; ticks = [long]-1; active = $false }

# Verify static isolation contracts: OCR and Confirm-VisualPoint explicitly force -Grid 'none' -Annotate 'none'
$confirmFn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Confirm-VisualPoint' }, $true)
if ($null -eq $confirmFn) { throw 'Missing Confirm-VisualPoint' }
$confirmCalls = @([regex]::Matches($confirmFn.Extent.Text, 'Capture-Screenshot[^\r\n]+'))
if ($confirmCalls.Count -lt 2) { throw 'Expected 2 Capture-Screenshot calls in Confirm-VisualPoint' }
foreach ($m in $confirmCalls) {
  if ($m.Value -notmatch "-Grid\s+'none'" -or $m.Value -notmatch "-Annotate\s+'none'") {
    throw "Confirm-VisualPoint Capture-Screenshot must force clean unannotated frame: $($m.Value)"
  }
}
if ($uiaSource -notmatch "Capture-Screenshot[^\r\n]+-ReturnBitmap:\`$useDirectBitmapOcr[^\r\n]+-Grid\s+'none'\s+-Annotate\s+'none'") {
  throw 'OCR action Capture-Screenshot must force -Grid none -Annotate none'
}

# Verify snapshot & screenshot action dispatch parse gridStep/gridMajorStep/gridLabels,
# and snapshot collects passwordRects when grid='coords' even without SoM.
if ($uiaSource -notmatch 'Get-Prop \$inputObject "gridStep"' -or
    $uiaSource -notmatch 'Get-Prop \$inputObject "gridMajorStep"' -or
    $uiaSource -notmatch 'Get-Prop \$inputObject "gridLabels"') {
  throw 'snapshot action must read gridStep, gridMajorStep, and gridLabels'
}
if ($uiaSource -notmatch "Get-Prop \`$inputObject 'gridStep'" -or
    $uiaSource -notmatch "Get-Prop \`$inputObject 'gridMajorStep'" -or
    $uiaSource -notmatch "Get-Prop \`$inputObject 'gridLabels'") {
  throw 'screenshot action must read gridStep, gridMajorStep, and gridLabels'
}
if ($uiaSource -notmatch "\`$gridNormSnap\s+-eq\s+'coords'") {
  throw 'snapshot action must collect tree passwordRects when grid=coords'
}

# Verify Resolve-GridCellClip rejects grid='coords'
$coordsCellRejected = $false
try { [void](Resolve-GridCellClip -Bounds @{ x = 0; y = 0; width = 800; height = 600 } -Grid 'coords' -GridCell 'A1') }
catch { if ($_.Exception.Message -match 'INVALID_ARGUMENTS' -and $_.Exception.Message -match 'coords') { $coordsCellRejected = $true } else { throw } }
if (-not $coordsCellRejected) { throw 'Resolve-GridCellClip must reject grid=coords' }

$bgR = 240; $bgG = 244; $bgB = 248
function New-SolidBmp([int]$w, [int]$h) {
  $b = New-Object System.Drawing.Bitmap $w, $h
  $gr = [System.Drawing.Graphics]::FromImage($b)
  try { $gr.Clear([System.Drawing.Color]::FromArgb(255, $bgR, $bgG, $bgB)) } finally { $gr.Dispose() }
  return $b
}
function Test-IsBg([System.Drawing.Color]$c) {
  return ($c.R -eq $bgR -and $c.G -eq $bgG -and $c.B -eq $bgB)
}
function Test-RgbClose([System.Drawing.Color]$c, [int]$r, [int]$g, [int]$b, [int]$tol = 2) {
  return ([Math]::Abs($c.R - $r) -le $tol -and [Math]::Abs($c.G - $g) -le $tol -and [Math]::Abs($c.B - $b) -le $tol)
}
# Expected blended RGB on (240,244,248) with cyan (0,195,230) at alpha 70 & 160
$expMinorR = [int][Math]::Floor((0 * 70 + $bgR * 185 + 127) / 255)
$expMinorG = [int][Math]::Floor((195 * 70 + $bgG * 185 + 127) / 255)
$expMinorB = [int][Math]::Floor((230 * 70 + $bgB * 185 + 127) / 255)
$expMajorR = [int][Math]::Floor((0 * 160 + $bgR * 95 + 127) / 255)
$expMajorG = [int][Math]::Floor((195 * 160 + $bgG * 95 + 127) / 255)
$expMajorB = [int][Math]::Floor((230 * 160 + $bgB * 95 + 127) / 255)

# 4.1 Live .NET Drawing: gridLabels=false (ONLY line pixels modified) + negative origin + anisotropic scale
$bmp1 = New-SolidBmp 400 300
try {
  $sum1 = Invoke-DrawBitmapAnnotations -Bitmap $bmp1 -Grid 'coords' -GridStep 50 -GridMajorStep 200 -GridLabels:$false -OriginX -1920 -OriginY -120 -ScaleX 0.5 -ScaleY 1.0
  if (-not $sum1.gridDrawn -or $sum1.gridStep -ne 50 -or $sum1.gridMajorStep -ne 200 -or $sum1.gridLabels -ne $false) {
    throw "Unexpected summary 1: $($sum1 | ConvertTo-Json -Compress)"
  }
  # sx=-1900 -> ix=10 (minor); sx=-1800 -> ix=60 (major); sx=-1600 -> ix=160 (major)
  # sy=-100 -> iy=20 (minor); sy=0 -> iy=120 (major)
  if (-not (Test-RgbClose ($bmp1.GetPixel(10, 150)) $expMinorR $expMinorG $expMinorB 2)) { throw 'PS minor X=-1900 at ix=10 mismatch' }
  if (-not (Test-RgbClose ($bmp1.GetPixel(60, 150)) $expMajorR $expMajorG $expMajorB 2)) { throw 'PS major X=-1800 at ix=60 mismatch' }
  if (-not (Test-RgbClose ($bmp1.GetPixel(160, 150)) $expMajorR $expMajorG $expMajorB 2)) { throw 'PS major X=-1600 at ix=160 mismatch' }
  if (-not (Test-RgbClose ($bmp1.GetPixel(90, 20)) $expMinorR $expMinorG $expMinorB 2)) { throw 'PS minor Y=-100 at iy=20 mismatch' }
  if (-not (Test-RgbClose ($bmp1.GetPixel(90, 120)) $expMajorR $expMajorG $expMajorB 2)) { throw 'PS major Y=0 at iy=120 mismatch' }
  # Confirm 0 label pixels near major line (-1800 at ix=60) when gridLabels=false
  for ($y = 2; $y -le 18; $y++) {
    for ($x = 62; $x -le 84; $x++) {
      if (-not (Test-IsBg ($bmp1.GetPixel($x, $y)))) {
        throw "Found unexpected pixel at ($x,$y) when GridLabels=false"
      }
    }
  }
  # Confirm 1px crisp line (no AA bleed onto ix=59 or ix=61)
  if (-not (Test-IsBg ($bmp1.GetPixel(59, 150))) -or -not (Test-IsBg ($bmp1.GetPixel(61, 150)))) {
    throw 'Expected crisp 1px major line at ix=60 with zero AA bleed'
  }
} finally {
  $bmp1.Dispose()
}

# 4.2 Live .NET Drawing: passwordRects strict zero-contamination (lines + labels + SoM + history)
$bmp2 = New-SolidBmp 400 300
try {
  $pwdTop = @{ x = 185; y = 0; width = 60; height = 24 }
  $pwdCross = @{ x = 170; y = 170; width = 80; height = 60 }
  $pwdSom = @{ id = 1; x = 40; y = 40; width = 40; height = 30; isPassword = $true }
  $regSom = @{ id = 2; x = 260; y = 220; width = 70; height = 30 }
  $sum2 = Invoke-DrawBitmapAnnotations -Bitmap $bmp2 -Annotate 'som+history' -SomBoxes @($pwdSom, $regSom) -HistoryPoints @(@{ x = 320; y = 140 }) -Grid 'coords' -GridStep 50 -GridMajorStep 200 -GridLabels:$true -PasswordRects @($pwdTop, $pwdCross) -OriginX 0 -OriginY 0 -ScaleX 1.0 -ScaleY 1.0
  if (-not $sum2.gridDrawn -or $sum2.somDrawn -ne 1 -or $sum2.somSkippedPassword -ne 1 -or $sum2.historyDrawn -ne 1) {
    throw "Unexpected summary 2: $($sum2 | ConvertTo-Json -Compress)"
  }
  foreach ($pr in @($pwdTop, $pwdCross, $pwdSom)) {
    for ($y = $pr.y; $y -lt ($pr.y + $pr.height); $y++) {
      for ($x = $pr.x; $x -lt ($pr.x + $pr.width); $x++) {
        if (-not (Test-IsBg ($bmp2.GetPixel($x, $y)))) {
          $c = $bmp2.GetPixel($x, $y)
          throw "PS password rect pixel ($x,$y) contaminated: RGB($($c.R),$($c.G),$($c.B))"
        }
      }
    }
  }
  # Verify major line outside password rect IS drawn (at off-intersection y=117)
  if (-not (Test-RgbClose ($bmp2.GetPixel(200, 117)) $expMajorR $expMajorG $expMajorB 2)) {
    throw 'PS major X=200 outside password rect must still be drawn'
  }
  # Verify top-left (0,0) anti-collision: X="0" near top-left AND Y="0" fallback near top-right
  $tlYellow = 0
  for ($y = 2; $y -le 18; $y++) {
    for ($x = 3; $x -le 20; $x++) {
      $c = $bmp2.GetPixel($x, $y)
      if ($c.R -gt 200 -and $c.G -gt 190 -and $c.B -lt 150) { $tlYellow++ }
    }
  }
  $trYellow = 0
  for ($y = 2; $y -le 18; $y++) {
    for ($x = 375; $x -le 398; $x++) {
      $c = $bmp2.GetPixel($x, $y)
      if ($c.R -gt 200 -and $c.G -gt 190 -and $c.B -lt 150) { $trYellow++ }
    }
  }
  if ($tlYellow -lt 4 -or $trYellow -lt 4) {
    throw "Expected top-left X=0 ($tlYellow) and top-right Y=0 ($trYellow) yellow label pixels"
  }
} finally {
  $bmp2.Dispose()
}

# 4.3 Anti-stall 400-line/axis union guardrail on tiny scale + coprime stress widths
$bmpGuard = New-SolidBmp 400 200
try {
  $sumGuard = Invoke-DrawBitmapAnnotations -Bitmap $bmpGuard -Grid 'coords' -GridStep 4 -GridMajorStep 20 -GridLabels:$false -OriginX 0 -OriginY 0 -ScaleX 0.05 -ScaleY 0.05
  # spanX = 400 / 0.05 = 8000 => cM(20)=401 > 400 => major=floor(8000/400)+1=21 (cM=381), minorBudget=19 => step=21
  if ($sumGuard.gridStep -ne 21 -or $sumGuard.gridMajorStep -ne 21 -or $sumGuard.gridStepClamped -ne $true) {
    throw "Expected 400-line guardrail step=21/major=21/clamped=true, got $($sumGuard | ConvertTo-Json -Compress)"
  }
} finally {
  $bmpGuard.Dispose()
}
foreach ($case in @(
  @{ w = 3840; step = 4; major = 11; expStep = 11; expMajor = 11 },
  @{ w = 1600; step = 4; major = 5; expStep = 5; expMajor = 5 },
  @{ w = 3840; step = 4; major = 200; expStep = 11; expMajor = 200 }
)) {
  $bmpCoprime = New-SolidBmp $case.w 12
  try {
    $sumCp = Invoke-DrawBitmapAnnotations -Bitmap $bmpCoprime -Grid 'coords' -GridStep $case.step -GridMajorStep $case.major -GridLabels:$false -OriginX 0 -OriginY 0 -ScaleX 1.0 -ScaleY 1.0
    if ($sumCp.gridStep -ne $case.expStep -or $sumCp.gridMajorStep -ne $case.expMajor -or $sumCp.gridStepClamped -ne $true) {
      throw "PS coprime $($case.w) ($($case.step),$($case.major)) expected ($($case.expStep),$($case.expMajor)) clamped=true, got $($sumCp | ConvertTo-Json -Compress)"
    }
    $vLines = 0
    for ($x = 0; $x -lt $case.w; $x++) {
      if (-not (Test-IsBg ($bmpCoprime.GetPixel($x, 1)))) { $vLines++ }
    }
    if ($vLines -le 0 -or $vLines -gt 400) {
      throw "PS coprime $($case.w) ($($case.step),$($case.major)) drew $vLines vertical lines (limit 400)"
    }
  } finally {
    $bmpCoprime.Dispose()
  }
}

# 4.4 Capture-Screenshot end-to-end: whole window scaled (0.5x), clip+zoom (2x) + gridLabels:false,
#     negative multi-monitor window + passwordRects, and grid='coords'+gridCell rejection
__WCU_CORE_REFS__
Add-Type -ReferencedAssemblies (Get-HelperReferences) -TypeDefinition @'
using System;
using System.Drawing;
public static class Issue165NativeStub {
  public struct RECT { public int left, top, right, bottom; }
  public static RECT MockBounds = new RECT { left = 100, top = 50, right = 1300, bottom = 950 };
  public static bool IsIconic(IntPtr h) { return false; }
  public static int DwmGetWindowAttribute(IntPtr h, int a, out RECT r, int s) { r = MockBounds; return 0; }
  public static bool GetWindowRect(IntPtr h, out RECT r) { r = MockBounds; return true; }
  public static IntPtr FocusedWindow(IntPtr h) { return IntPtr.Zero; }
}
public sealed class Issue165FakeGraphics : IDisposable {
  private readonly Graphics _inner;
  public Issue165FakeGraphics(Bitmap b) { _inner = Graphics.FromImage(b); }
  public static Issue165FakeGraphics FromImage(Bitmap b) { return new Issue165FakeGraphics(b); }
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
'@

$script:MockWinRect = @{ x = 100; y = 50; width = 1200; height = 900 }
function script:Get-ExtendedFrameBounds { param([long]$Hwnd) return $script:MockWinRect }
function script:Test-WindowScreenCapture { param($Hwnd, $Bounds, $VirtualScreen) return $true }
function script:Try-PrintWindowCapture { param($Hwnd, $Width, $Height) return $null }
function script:Remove-OldScreenshots { }
function script:Convert-Rect { param($r) return $null }

Load-AstFunc 'Capture-Screenshot' {
  param($t)
  $t = $t.Replace('[WindowsComputerUseNative]', '[Issue165NativeStub]')
  $t = $t.Replace('[System.Drawing.Graphics]', '[Issue165FakeGraphics]')
  $t = $t.Replace('[System.Windows.Forms.SystemInformation]::VirtualScreen', '([Drawing.Rectangle]::new(-1920,-1080,3840,2160))')
  return $t
}

# 4.4a Whole window scaled to 0.5x (1200x900 -> 600x450)
$capWin = Capture-Screenshot -WindowElement @{ nativeWindowHandle = 42; processId = 420 } -MaxWidth 600 -Grid 'coords' -GridStep 50 -GridMajorStep 200 -GridLabels:$true -InMemory
if ($capWin.grid -ne 'coords' -or $capWin.gridStep -ne 50 -or $capWin.gridMajorStep -ne 200 -or $capWin.gridLabels -ne $true -or $capWin.annotated -ne $true) {
  throw "Whole-window coords metadata mismatch: grid=$($capWin.grid) step=$($capWin.gridStep) major=$($capWin.gridMajorStep) labels=$($capWin.gridLabels) annotated=$($capWin.annotated)"
}
if ([Math]::Abs($capWin.scaleX - 0.5) -gt 0.001 -or $capWin.origin.x -ne 100 -or $capWin.origin.y -ne 50) {
  throw "Whole-window scale/origin mismatch: origin=$($capWin.origin | ConvertTo-Json -Compress) scaleX=$($capWin.scaleX)"
}
$msWin = New-Object System.IO.MemoryStream (,$capWin.pngBytes)
$decWin = [System.Drawing.Bitmap]::FromStream($msWin)
try {
  # sx=200 -> ix = round((200-100)*0.5) = 50 (major); sx=150 -> ix = 25 (minor); sample off-intersection y=183
  if (-not (Test-RgbClose ($decWin.GetPixel(50, 183)) $expMajorR $expMajorG $expMajorB 2)) { throw 'Capture whole-window major X=200 -> ix=50 mismatch' }
  if (-not (Test-RgbClose ($decWin.GetPixel(25, 183)) $expMinorR $expMinorG $expMinorB 2)) { throw 'Capture whole-window minor X=150 -> ix=25 mismatch' }
} finally { $decWin.Dispose(); $msWin.Dispose() }

# 4.4b Local clip + zoom=2.0 + gridLabels:false
$capZoom = Capture-Screenshot -WindowElement @{ nativeWindowHandle = 42; processId = 420 } -Clip @{ x = 20; y = 30; width = 200; height = 150 } -ClipSpace 'window' -Zoom 2.0 -MaxWidth 3840 -Grid 'coords' -GridStep 25 -GridMajorStep 100 -GridLabels:$false -InMemory
# window origin (100,50) + window clip (20,30) => screen origin (120,80), output 400x300, scale=2.0
if ($capZoom.origin.x -ne 120 -or $capZoom.origin.y -ne 80 -or [Math]::Abs($capZoom.scaleX - 2.0) -gt 0.001 -or $capZoom.gridLabels -ne $false -or $capZoom.gridStep -ne 25 -or $capZoom.gridMajorStep -ne 100) {
  throw "Clip+zoom metadata mismatch: $($capZoom | ConvertTo-Json -Depth 4 -Compress)"
}
$msZoom = New-Object System.IO.MemoryStream (,$capZoom.pngBytes)
$decZoom = [System.Drawing.Bitmap]::FromStream($msZoom)
try {
  # sx=200 -> ix = (200-120)*2 = 160 (major); sx=125 -> ix = 10 (minor); sy=100 -> iy = (100-80)*2 = 40 (major); sample off-intersection
  if (-not (Test-RgbClose ($decZoom.GetPixel(160, 117)) $expMajorR $expMajorG $expMajorB 2)) { throw 'Capture clip+zoom major X=200 -> ix=160 mismatch' }
  if (-not (Test-RgbClose ($decZoom.GetPixel(10, 117)) $expMinorR $expMinorG $expMinorB 2)) { throw 'Capture clip+zoom minor X=125 -> ix=10 mismatch' }
  if (-not (Test-RgbClose ($decZoom.GetPixel(93, 40)) $expMajorR $expMajorG $expMajorB 2)) { throw 'Capture clip+zoom major Y=100 -> iy=40 mismatch' }
  # Confirm gridLabels:false painted 0 label pixels next to ix=160 top
  if (-not (Test-IsBg ($decZoom.GetPixel(165, 5)))) { throw 'Capture clip+zoom gridLabels=false must not paint label pixels' }
} finally { $decZoom.Dispose(); $msZoom.Dispose() }

# 4.4c Negative multi-monitor window (-1920, -120) + passwordRects skip
$script:MockWinRect = @{ x = -1920; y = -120; width = 800; height = 600 }
[Issue165NativeStub]::MockBounds = New-Object Issue165NativeStub+RECT -Property @{ left = -1920; top = -120; right = -1120; bottom = 480 }
$negPwd = @{ x = -1820; y = -20; width = 60; height = 40 } # covers (-1800, 0) major intersection!
$capNeg = Capture-Screenshot -WindowElement @{ nativeWindowHandle = 43; processId = 420 } -MaxWidth 400 -Grid 'coords' -GridStep 50 -GridMajorStep 200 -GridLabels:$true -PasswordRects @($negPwd) -InMemory
if ($capNeg.origin.x -ne -1920 -or $capNeg.origin.y -ne -120 -or [Math]::Abs($capNeg.scaleX - 0.5) -gt 0.001) {
  throw "Negative capture origin/scale mismatch"
}
$msNeg = New-Object System.IO.MemoryStream (,$capNeg.pngBytes)
$decNeg = [System.Drawing.Bitmap]::FromStream($msNeg)
try {
  # sx=-1800 -> ix = round((-1800 - (-1920))*0.5) = 60 (major)
  # sy=0 -> iy = round((0 - (-120))*0.5) = 60 (major)
  # Password rect (-1820..-1760, -20..20) projects to x=[50..80), y=[50..70)
  for ($py = 50; $py -lt 70; $py++) {
    for ($px = 50; $px -lt 80; $px++) {
      if (-not (Test-IsBg ($decNeg.GetPixel($px, $py)))) {
        throw "Negative capture password rect pixel ($px,$py) contaminated!"
      }
    }
  }
  # Outside password rect on same major lines (off-intersection: (60, 193) and (193, 60)) must be drawn
  if (-not (Test-RgbClose ($decNeg.GetPixel(60, 193)) $expMajorR $expMajorG $expMajorB 2)) { throw 'Negative capture major X=-1800 outside pwd rect missing' }
  if (-not (Test-RgbClose ($decNeg.GetPixel(193, 60)) $expMajorR $expMajorG $expMajorB 2)) { throw 'Negative capture major Y=0 outside pwd rect missing' }
} finally { $decNeg.Dispose(); $msNeg.Dispose() }

# 4.4d Reject Capture-Screenshot -Grid 'coords' -GridCell 'A1'
$capReject = $false
try { [void](Capture-Screenshot -WindowElement @{ nativeWindowHandle = 43; processId = 420 } -Grid 'coords' -GridCell 'A1' -InMemory) }
catch { if ($_.Exception.Message -match 'INVALID_ARGUMENTS' -and $_.Exception.Message -match 'coords') { $capReject = $true } else { throw } }
if (-not $capReject) { throw 'Capture-Screenshot must reject grid=coords combined with gridCell' }

# 4.5 Export a PNG rendered by .NET for 120,000-pixel JS vs PowerShell parity check
$parityBmp = New-SolidBmp 400 300
$parityPngPath = Join-Path (Split-Path -Parent $PSCommandPath) 'ps-parity.png'
try {
  $parityPwd = @{ x = -1820; y = -20; width = 80; height = 60 }
  [void](Invoke-DrawBitmapAnnotations -Bitmap $parityBmp -Grid 'coords' -GridStep 50 -GridMajorStep 200 -GridLabels:$false -PasswordRects @($parityPwd) -OriginX -1920 -OriginY -120 -ScaleX 0.5 -ScaleY 0.4)
  $parityBmp.Save($parityPngPath, [System.Drawing.Imaging.ImageFormat]::Png)
} finally {
  $parityBmp.Dispose()
}

@{
  ok = $true
  astClean = $true
  ocrAndVisionCleanContracts = $true
  actionDispatchContracts = $true
  resolveGridCellRejectsCoords = $true
  dotnetCoordsAndNegativeVerified = $true
  dotnetPasswordSkipVerified = $true
  dotnetGuardrailVerified = $true
  captureWindowScaledVerified = $true
  captureClipZoomNoLabelsVerified = $true
  captureNegativePasswordVerified = $true
  captureCoordsGridCellRejected = $true
  parityPngPath = $parityPngPath
} | ConvertTo-Json -Compress
`;

  writeFileSync(harnessPath, '\ufeff' + psHarness.replace('__WCU_CORE_REFS__', psDotSourceCoreReferences()), 'utf8');
  const res = spawnSync(
    powershell,
    ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', harnessPath, '-UiaPath', uiaPath],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 },
  );
  assert.equal(
    res.status,
    0,
    `PowerShell Issue #165 harness failed (exit=${res.status}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
  );
  const psRes = JSON.parse(res.stdout.trim().split(/\r?\n/).pop());
  assert.equal(psRes.ok, true);

  // Full 120,000-pixel cross-engine parity check: JS annotatePngBuffer vs PowerShell .NET System.Drawing
  const psParityDec = decodePng(readFileSync(psRes.parityPngPath));
  const jsParityBase = encodePng(400, 300, 4, () => [240, 244, 248, 255]);
  const jsParityBuf = annotatePngBuffer(jsParityBase, {
    grid: 'coords',
    gridStep: 50,
    gridMajorStep: 200,
    gridLabels: false,
    passwordRects: [{ x: -1820, y: -20, width: 80, height: 60 }],
    origin: { x: -1920, y: -120 },
    scaleX: 0.5,
    scaleY: 0.4,
  });
  const jsParityDec = decodePng(jsParityBuf);
  assert.equal(psParityDec.width, jsParityDec.width);
  assert.equal(psParityDec.height, jsParityDec.height);
  let mismatchedPixels = 0;
  for (let y = 0; y < 300; y++) {
    for (let x = 0; x < 400; x++) {
      if (!rgbClose(psParityDec.pixel(x, y), jsParityDec.pixel(x, y), 2)) {
        mismatchedPixels++;
      }
    }
  }
  assert.equal(mismatchedPixels, 0, `JS vs PowerShell coords grid pixel parity mismatch on ${mismatchedPixels} pixels`);
  delete psRes.parityPngPath;
  summary.powershellCoordsAndIsolation = psRes;
  summary.jsPsFullFrameParity = { width: 400, height: 300, mismatchedPixels };
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
} else {
  summary.powershellSkipped = true;
}

// ============================================================================
// 5. Firefox BiDi P2-1 (live passwordRects on first screenshot) & P2-3 (clip + zoom alignment)
// ============================================================================
{
  const toRemote = value =>
    Array.isArray(value)
      ? { type: 'array', value: value.map(toRemote) }
      : value === null
        ? { type: 'null' }
        : typeof value === 'object'
          ? { type: 'object', value: Object.entries(value).map(([k, v]) => [k, toRemote(v)]) }
          : localValue(value);

  // 5a. Offline BidiBrowserLane unit test: clip+zoom=2 upscales 300x150 -> 600x300, maxWidth=200 downscales -> 200x100,
  //     DPR=1.5 normalizes to CSS scale, passwordRects collected only when overlay requested.
  const solidClip300 = encodePng(300, 150, 4, () => [245, 245, 245, 255]);
  const solidClip450 = encodePng(450, 225, 4, () => [245, 245, 245, 255]);
  let mockDpr = 1;
  let mockClipPng = solidClip300;
  const mockConn = {
    listeners: new Set(),
    closed: false,
    async send(method, params) {
      if (method === 'browsingContext.getTree') {
        return { contexts: [{ context: 'ctx-shot', url: 'https://shot.example.test/pwd' }] };
      }
      if (method === 'browsingContext.captureScreenshot') {
        return { data: mockClipPng.toString('base64') };
      }
      if (method === 'script.callFunction') {
        const wantPwd = params.arguments?.[1]?.value === true;
        const fullPage = params.arguments?.[0]?.value === true;
        return {
          type: 'success',
          result: toRemote({
            dpr: mockDpr,
            viewportWidth: 1280,
            viewportHeight: 720,
            clientWidth: 1280,
            clientHeight: 720,
            contentWidth: 1280,
            contentHeight: 1600,
            scrollX: 0,
            scrollY: 200,
            passwordRects: wantPwd
              ? [{ x: 100, y: fullPage ? 300 : 100, width: 240, height: 100 }]
              : [],
          }),
        };
      }
      return {};
    },
    close() { this.closed = true; },
  };
  const mockLane = new BidiBrowserLane({ env: {}, connection: mockConn });
  const mockTab = mockLane.tabFor({ context: 'ctx-shot', url: 'https://shot.example.test/pwd' });

  // Clip + zoom=2 @ DPR=1 -> 600x300, cssScale=2, exact vertical lines x=50,150,250,350,450,550, 0 password contamination
  const clipRect = { x: 75, y: 75, width: 300, height: 150 };
  const sZoom2 = (await mockLane.run('screenshot', {
    browserTab: mockTab.key,
    clip: clipRect,
    zoom: 2,
    grid: 'coords',
    gridStep: 50,
    gridLabels: false,
  })).screenshot;
  assert.equal(sZoom2.width, 600);
  assert.equal(sZoom2.height, 300);
  assert.equal(sZoom2.cssScale, 2);
  assert.equal(sZoom2.scaleX, 2);
  assert.equal(sZoom2.scaleY, 2);
  assert.equal(sZoom2.zoom, 2);
  assert.deepEqual(sZoom2.clip, clipRect);
  assert.deepEqual(sZoom2.origin, { x: 75, y: 75 });
  assert.deepEqual(sZoom2.passwordRects, [{ x: 100, y: 100, width: 240, height: 100 }]);
  const sZoom2Raw = decodePng(Buffer.from(sZoom2.base64, 'base64'));
  const sZoom2Grid = decodePng(annotatePngBuffer(Buffer.from(sZoom2.base64, 'base64'), {
    grid: 'coords',
    gridStep: 50,
    gridLabels: false,
    origin: sZoom2.origin,
    scaleX: sZoom2.scaleX,
    scaleY: sZoom2.scaleY,
    passwordRects: sZoom2.passwordRects,
  }));
  const zoom2Xs = [];
  for (let x = 0; x < 600; x++) {
    if (!rgbEqual(sZoom2Raw.pixel(x, 7), sZoom2Grid.pixel(x, 7))) zoom2Xs.push(x);
  }
  assert.deepEqual(zoom2Xs, [50, 150, 250, 350, 450, 550]);
  let mockPwdContam = 0;
  for (let y = 50; y < 250; y++) {
    for (let x = 50; x < 530; x++) {
      if (!rgbEqual(sZoom2Raw.pixel(x, y), sZoom2Grid.pixel(x, y))) mockPwdContam++;
    }
  }
  assert.equal(mockPwdContam, 0, 'Offline BiDi zoom=2 password interior must have 0 contaminated pixels');

  // Clip + maxWidth=200 -> 200x100, cssScale=200/300
  const sDown = (await mockLane.run('screenshot', {
    browserTab: mockTab.key,
    clip: clipRect,
    maxWidth: 200,
    grid: 'coords',
    gridStep: 50,
    gridLabels: false,
  })).screenshot;
  assert.equal(sDown.width, 200);
  assert.equal(sDown.height, 100);
  assert.ok(Math.abs(sDown.cssScale - 200 / 300) < 1e-6);
  assert.deepEqual(sDown.origin, { x: 75, y: 75 });

  // Clip + zoom=2 @ DPR=1.5 (450x225 raw) -> still normalizes to 600x300, cssScale=2!
  mockDpr = 1.5;
  mockClipPng = solidClip450;
  const sDpr15 = (await mockLane.run('screenshot', {
    browserTab: mockTab.key,
    clip: clipRect,
    zoom: 2,
  })).screenshot;
  assert.equal(sDpr15.width, 600);
  assert.equal(sDpr15.height, 300);
  assert.equal(sDpr15.cssScale, 2);
  assert.equal(sDpr15.passwordRects, undefined, 'Non-overlay screenshot must not attach passwordRects');

  // captureKey distinguishes zoom=1 vs zoom=2 for skipIfUnchanged
  mockDpr = 1;
  mockClipPng = solidClip300;
  const sSkip1 = (await mockLane.run('screenshot', { browserTab: mockTab.key, clip: clipRect, zoom: 1, skipIfUnchanged: true })).screenshot;
  const sSkip2 = (await mockLane.run('screenshot', { browserTab: mockTab.key, clip: clipRect, zoom: 2, skipIfUnchanged: true })).screenshot;
  assert.equal(sSkip2.unchangedSinceLastCapture, false, 'zoom=2 must not match previous zoom=1 captureKey');
  assert.equal(sSkip2.width, 600);
  const sSkip2Again = (await mockLane.run('screenshot', { browserTab: mockTab.key, clip: clipRect, zoom: 2, skipIfUnchanged: true })).screenshot;
  assert.equal(sSkip2Again.unchangedSinceLastCapture, true);
  assert.equal(sSkip2Again.base64, undefined);
  assert.equal(sSkip2Again.cssScale, 2);
  assert.equal(sSkip1.width, 300);

  summary.bidiOfflineZoomAndPasswordRects = true;

  // 5b. Live Headless Firefox & Chromium E2E:
  //     - Firefox BiDi P2-1 & P2-3 (clip+zoom, downscale, fullPage)
  //     - Dual-engine (Chrome + Firefox) P2 transform-aware password masking:
  //       open shadow DOM, plain srcdoc iframe, scale(2) iframe, and rotate(15deg) iframe.
  const offlineArg = process.argv.includes('--offline');
  const laneDisabled = process.env.WCU_BROWSER_LANE === 'off';
  const bidiOffline = offlineArg || laneDisabled || process.env.WCU_BIDI_OFFLINE === '1';
  const gecko = bidiOffline ? null : await discoverGecko(process.env);
  const wantChromeLive = !offlineArg && !laneDisabled;

  const TRANSFORM_PWD_SECRETS = [
    'SHADOW_SECRET_NEVER_READ',
    'SRCDOC_SECRET_NEVER_READ',
    'SCALED_SECRET_NEVER_READ',
    'ROTATED_SECRET_NEVER_READ',
    'SLOTTED_MIRROR_SECRET_NEVER_READ',
  ];

  const liveServer = (gecko || wantChromeLive)
    ? http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      if (req.url === '/iframe-pwd') {
        res.end('<!doctype html><body style="margin:0"><input id="ifpwd" type="password" value="IFRAME_SECRET_NEVER_READ" style="position:absolute;left:10px;top:15px;width:120px;height:40px;border:0;padding:0;box-sizing:border-box">');
        return;
      }
      if (req.url === '/pwd-full') {
        res.end(`<!doctype html><body style="margin:0;height:2200px">
          <input id="top-pwd" type="password" value="TOP_SECRET_NEVER_READ" style="position:absolute;left:100px;top:100px;width:240px;height:100px;border:0;padding:0;box-sizing:border-box">
          <input id="otp-in" type="text" autocomplete="one-time-code" value="OTP_SECRET_NEVER_READ" style="position:absolute;left:400px;top:100px;width:120px;height:40px;border:0;padding:0;box-sizing:border-box">
          <input id="ts-in" type="text" value="MASK_SECRET_NEVER_READ" style="position:absolute;left:400px;top:160px;width:120px;height:40px;border:0;padding:0;box-sizing:border-box;-webkit-text-security:disc">
          <iframe src="/iframe-pwd" style="position:absolute;left:400px;top:240px;width:200px;height:80px;border:0;padding:0"></iframe>
          <input id="deep-pwd" type="password" value="DEEP_SECRET_NEVER_READ" style="position:absolute;left:120px;top:1100px;width:200px;height:60px;border:0;padding:0;box-sizing:border-box">
        `);
        return;
      }
      if (req.url === '/pwd-shadow') {
        res.end(`<!doctype html><body style="margin:0;background:#fff">
          <div id="host" style="position:absolute;left:100px;top:100px;width:240px;height:100px"></div>
          <script>
            const sr = document.getElementById('host').attachShadow({ mode: 'open' });
            sr.innerHTML = '<input id="sh-pwd" type="password" value="SHADOW_SECRET_NEVER_READ" style="position:absolute;left:0;top:0;width:240px;height:100px;border:0;padding:0;margin:0;box-sizing:border-box;background:#eef">';
          </script>
        </body>`);
        return;
      }
      if (req.url === '/pwd-srcdoc') {
        res.end(`<!doctype html><body style="margin:0;background:#fff">
          <iframe style="position:absolute;left:80px;top:80px;width:360px;height:200px;border:0;padding:0;margin:0;display:block"
            srcdoc="<!doctype html><body style='margin:0;background:#fff'><input type='password' value='SRCDOC_SECRET_NEVER_READ' style='position:absolute;left:40px;top:40px;width:240px;height:100px;border:0;padding:0;margin:0;box-sizing:border-box;background:#eef'></body>"></iframe>
        </body>`);
        return;
      }
      if (req.url === '/pwd-iframe-scale2') {
        res.end(`<!doctype html><body style="margin:0;background:#fff">
          <iframe style="position:absolute;left:60px;top:60px;width:500px;height:280px;border:0;padding:0;margin:0;display:block;transform:scale(2);transform-origin:0 0"
            srcdoc="<!doctype html><body style='margin:0;background:#fff'><input type='password' value='SCALED_SECRET_NEVER_READ' style='position:absolute;left:40px;top:40px;width:240px;height:100px;border:0;padding:0;margin:0;box-sizing:border-box;background:#eef'></body>"></iframe>
        </body>`);
        return;
      }
      if (req.url === '/pwd-iframe-rotate') {
        res.end(`<!doctype html><body style="margin:0;background:#fff">
          <iframe style="position:absolute;left:160px;top:120px;width:300px;height:160px;border:0;padding:0;margin:0;display:block;transform:rotate(15deg);transform-origin:0 0"
            srcdoc="<!doctype html><body style='margin:0;background:#fff'><input type='password' value='ROTATED_SECRET_NEVER_READ' style='position:absolute;left:40px;top:30px;width:200px;height:80px;border:0;padding:0;margin:0;box-sizing:border-box;background:#eef'></body>"></iframe>
        </body>`);
        return;
      }
      if (req.url === '/pwd-iframe-slotted-mirror') {
        res.end(`<!doctype html><body style="margin:0;background:#fff">
          <div id="host" style="position:absolute;left:60px;top:60px;width:500px;height:280px">
            <iframe style="display:block;width:500px;height:280px;border:0;padding:0;margin:0"
              srcdoc="<!doctype html><body style='margin:0;background:#fff'><input type='password' value='SLOTTED_MIRROR_SECRET_NEVER_READ' style='position:absolute;left:40px;top:40px;width:240px;height:100px;border:0;padding:0;margin:0;box-sizing:border-box;background:#eef'></body>"></iframe>
          </div>
          <script>
            document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<div style="width:500px;height:280px;transform:scaleX(-1)"><slot></slot></div>';
          </script>
        </body>`);
        return;
      }
      res.end('<!doctype html><body style="margin:0"><input type="password" aria-label="Password" value="NEVER_READ_SECRET" style="position:absolute;left:100px;top:100px;width:240px;height:100px;border:0;padding:0;box-sizing:border-box">');
    })
    : null;

  const verifyTransformPasswordMasking = async (engineName, lane, baseUrl, { onShotTrace } = {}) => {
    const cases = [
      {
        name: 'openShadowDom',
        urlPath: '/pwd-shadow',
        secret: 'SHADOW_SECRET_NEVER_READ',
        expectedExact: { x: 100, y: 100, width: 240, height: 100 },
        protectedBox: { x0: 102, y0: 102, x1: 338, y1: 198 },
        outsideBoxes: [{ x0: 45, y0: 20, x1: 55, y1: 280 }, { x0: 395, y0: 120, x1: 455, y1: 210 }],
      },
      {
        name: 'srcdocIframe',
        urlPath: '/pwd-srcdoc',
        secret: 'SRCDOC_SECRET_NEVER_READ',
        expectedExact: { x: 120, y: 120, width: 240, height: 100 },
        protectedBox: { x0: 122, y0: 122, x1: 358, y1: 218 },
        outsideBoxes: [{ x0: 45, y0: 20, x1: 55, y1: 280 }, { x0: 395, y0: 120, x1: 455, y1: 210 }],
      },
      {
        name: 'scaledIframe2x',
        urlPath: '/pwd-iframe-scale2',
        secret: 'SCALED_SECRET_NEVER_READ',
        expectedExact: { x: 140, y: 140, width: 480, height: 200 },
        protectedBox: { x0: 142, y0: 142, x1: 618, y1: 338 },
        // Verify grid draws both outside the iframe (x=50) AND inside the scaled iframe outside the password box (x=650,700)
        outsideBoxes: [{ x0: 45, y0: 20, x1: 55, y1: 320 }, { x0: 645, y0: 160, x1: 705, y1: 240 }],
      },
      {
        name: 'rotatedIframe15deg',
        urlPath: '/pwd-iframe-rotate',
        secret: 'ROTATED_SECRET_NEVER_READ',
        // Rotated 15deg iframe (160,120,300x160) has AABB ~(118.59, 120, 331.19x232.19) => right~449.78, bottom~352.19
        expectedCover: { x0: 121, y0: 122, x1: 447, y1: 350 },
        protectedBox: { x0: 121, y0: 122, x1: 447, y1: 350 },
        outsideBoxes: [{ x0: 45, y0: 20, x1: 55, y1: 320 }, { x0: 495, y0: 140, x1: 555, y1: 260 }],
      },
      {
        name: 'slottedMirroredIframe',
        urlPath: '/pwd-iframe-slotted-mirror',
        secret: 'SLOTTED_MIRROR_SECRET_NEVER_READ',
        // Slotted iframe mirrored via scaleX(-1) inside shadow DOM -> actual password rect is (280,100,240x100) inside iframe AABB (60,60,500x280)
        expectedCover: { x0: 62, y0: 62, x1: 558, y1: 338 },
        protectedBox: { x0: 282, y0: 102, x1: 518, y1: 198 },
        outsideBoxes: [{ x0: 45, y0: 20, x1: 55, y1: 320 }, { x0: 595, y0: 140, x1: 655, y1: 260 }],
      },
    ];
    const results = {};
    for (const tc of cases) {
      const opened = await lane.run('set_value', { elementId: 'new-tab', value: `${baseUrl}${tc.urlPath}` });
      const tabKey = opened.meta.opened.id;
      try {
        onShotTrace?.(true);
        let shot;
        try {
          shot = (await lane.run('screenshot', {
            browserTab: tabKey,
            grid: 'coords',
            gridStep: 50,
            gridLabels: false,
          })).screenshot;
        } finally {
          onShotTrace?.(false);
        }
        assert.ok(
          Array.isArray(shot.passwordRects) && shot.passwordRects.length >= 1,
          `${engineName}/${tc.name}: expected live passwordRects on first screenshot, got ${JSON.stringify(shot.passwordRects)}`,
        );
        assert.equal(
          JSON.stringify(shot).includes(tc.secret),
          false,
          `${engineName}/${tc.name}: secret value must never leak in screenshot metadata`,
        );
        if (tc.expectedExact) {
          const e = tc.expectedExact;
          const hit = shot.passwordRects.some(r =>
            Math.abs(r.x - e.x) <= 2
            && Math.abs(r.y - e.y) <= 2
            && Math.abs(r.width - e.width) <= 2
            && Math.abs(r.height - e.height) <= 2
          );
          assert.ok(
            hit,
            `${engineName}/${tc.name}: expected passwordRect near ${JSON.stringify(e)}, got ${JSON.stringify(shot.passwordRects)}`,
          );
        }
        if (tc.expectedCover) {
          const c = tc.expectedCover;
          const covered = shot.passwordRects.some(r =>
            r.x <= c.x0 && r.y <= c.y0 && (r.x + r.width) >= c.x1 && (r.y + r.height) >= c.y1
          );
          assert.ok(
            covered,
            `${engineName}/${tc.name}: expected conservative iframe AABB covering ${JSON.stringify(c)}, got ${JSON.stringify(shot.passwordRects)}`,
          );
        }
        const rawBuf = Buffer.from(shot.base64, 'base64');
        const originX = Number(shot.origin?.x ?? shot.clip?.x ?? 0) || 0;
        const originY = Number(shot.origin?.y ?? shot.clip?.y ?? 0) || 0;
        const scaleX = Number.isFinite(Number(shot.scaleX)) && shot.scaleX > 0 ? Number(shot.scaleX) : (Number(shot.cssScale) || 1);
        const scaleY = Number.isFinite(Number(shot.scaleY)) && shot.scaleY > 0 ? Number(shot.scaleY) : (Number(shot.cssScale) || 1);
        const gridBuf = annotatePngBuffer(rawBuf, {
          grid: 'coords',
          gridStep: 50,
          gridLabels: false,
          origin: { x: originX, y: originY },
          scaleX,
          scaleY,
          passwordRects: shot.passwordRects,
        });
        const decRaw = decodePng(rawBuf);
        const decGrid = decodePng(gridBuf);
        const countAltered = box => {
          const ix0 = Math.max(0, Math.ceil((box.x0 - originX) * scaleX));
          const iy0 = Math.max(0, Math.ceil((box.y0 - originY) * scaleY));
          const ix1 = Math.min(decRaw.width, Math.floor((box.x1 - originX) * scaleX));
          const iy1 = Math.min(decRaw.height, Math.floor((box.y1 - originY) * scaleY));
          assert.ok(ix1 > ix0 && iy1 > iy0, `${engineName}/${tc.name}: empty pixel check box ${JSON.stringify({ box, ix0, iy0, ix1, iy1, w: decRaw.width, h: decRaw.height })}`);
          let changed = 0;
          for (let y = iy0; y < iy1; y++) {
            for (let x = ix0; x < ix1; x++) {
              if (!rgbEqual(decRaw.pixel(x, y), decGrid.pixel(x, y))) changed++;
            }
          }
          return changed;
        };
        const alteredInside = countAltered(tc.protectedBox);
        assert.equal(
          alteredInside,
          0,
          `${engineName}/${tc.name}: expected 0 altered pixels inside protected region ${JSON.stringify(tc.protectedBox)}, got ${alteredInside} (rects=${JSON.stringify(shot.passwordRects)})`,
        );
        const outsideCounts = tc.outsideBoxes.map(countAltered);
        for (let i = 0; i < outsideCounts.length; i++) {
          assert.ok(
            outsideCounts[i] > 0,
            `${engineName}/${tc.name}: expected coord grid drawn in outside region #${i} ${JSON.stringify(tc.outsideBoxes[i])}, got 0 altered pixels`,
          );
        }
        results[tc.name] = {
          rectCount: shot.passwordRects.length,
          alteredInside,
          outsideAltered: outsideCounts,
        };
      } finally {
        await lane.run('close_window', { browserTab: tabKey }).catch(() => {});
      }
    }
    return results;
  };

  let baseUrl = null;
  if (liveServer) {
    await new Promise(resolve => liveServer.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${liveServer.address().port}`;
  }

  try {
    if (gecko) {
      const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'wcu-issue165-bidi-'));
      const traceLines = [];
      let recordShotTrace = false;
      const liveLane = new BidiBrowserLane({
        executable: gecko,
        env: { ...process.env, WCU_BROWSER_HEADLESS: '1', WCU_BROWSER_PROFILE: tempRoot },
        trace: (kind, data) => { if (recordShotTrace) traceLines.push(JSON.stringify(data)); },
      });
      try {
        // Open /pwd and immediately take direct screenshot WITHOUT calling tree/snapshot/find first!
        const opened = await liveLane.run('set_value', { elementId: 'new-tab', value: `${baseUrl}/pwd` });
        const tabKey = opened.meta.opened.id;
        const clip = { x: 75, y: 75, width: 300, height: 150 };

        // Live case 1: clip + zoom=2 -> 600x300, cssScale=2, vertical lines x=50,150,250,350,450,550, 0 password contamination
        recordShotTrace = true;
        const rawZ2 = (await liveLane.run('screenshot', { browserTab: tabKey, clip, zoom: 2, grid: 'none' })).screenshot;
        const gridZ2Shot = (await liveLane.run('screenshot', { browserTab: tabKey, clip, zoom: 2, grid: 'coords', gridStep: 50, gridLabels: false })).screenshot;
        recordShotTrace = false;
        assert.equal(rawZ2.width, 600);
        assert.equal(rawZ2.height, 300);
        assert.equal(rawZ2.cssScale, 2);
        assert.equal(rawZ2.zoom, 2);
        assert.equal(rawZ2.passwordRects, undefined);
        assert.equal(gridZ2Shot.width, 600);
        assert.equal(gridZ2Shot.height, 300);
        assert.equal(gridZ2Shot.cssScale, 2);
        assert.deepEqual(gridZ2Shot.origin, { x: 75, y: 75 });
        assert.ok(Array.isArray(gridZ2Shot.passwordRects) && gridZ2Shot.passwordRects.length === 1);
        assert.deepEqual(gridZ2Shot.passwordRects[0], { x: 100, y: 100, width: 240, height: 100 });

        const decRawZ2 = decodePng(Buffer.from(rawZ2.base64, 'base64'));
        const decGridZ2 = decodePng(annotatePngBuffer(Buffer.from(gridZ2Shot.base64, 'base64'), {
          grid: 'coords',
          gridStep: 50,
          gridLabels: false,
          origin: gridZ2Shot.origin,
          scaleX: gridZ2Shot.scaleX,
          scaleY: gridZ2Shot.scaleY,
          passwordRects: gridZ2Shot.passwordRects,
        }));
        const liveZ2Xs = [];
        for (let x = 0; x < 600; x++) {
          if (!rgbEqual(decRawZ2.pixel(x, 7), decGridZ2.pixel(x, 7))) liveZ2Xs.push(x);
        }
        assert.deepEqual(liveZ2Xs, [50, 150, 250, 350, 450, 550], `Live Firefox zoom=2 vertical lines mismatch: ${liveZ2Xs}`);
        let liveZ2PwdChanged = 0;
        for (let y = 51; y < 249; y++) {
          for (let x = 51; x < 529; x++) {
            if (!rgbEqual(decRawZ2.pixel(x, y), decGridZ2.pixel(x, y))) liveZ2PwdChanged++;
          }
        }
        assert.equal(liveZ2PwdChanged, 0, `Live Firefox zoom=2 password interior altered ${liveZ2PwdChanged} pixels`);

        // Live case 2: clip + maxWidth=200 -> 200x100, cssScale=200/300, 0 password contamination
        recordShotTrace = true;
        const rawDown = (await liveLane.run('screenshot', { browserTab: tabKey, clip, maxWidth: 200, grid: 'none' })).screenshot;
        const gridDownShot = (await liveLane.run('screenshot', { browserTab: tabKey, clip, maxWidth: 200, grid: 'coords', gridStep: 50, gridLabels: false })).screenshot;
        recordShotTrace = false;
        assert.equal(rawDown.width, 200);
        assert.equal(rawDown.height, 100);
        assert.ok(Math.abs(gridDownShot.cssScale - 200 / 300) < 1e-6);
        const decRawDown = decodePng(Buffer.from(rawDown.base64, 'base64'));
        const decGridDown = decodePng(annotatePngBuffer(Buffer.from(gridDownShot.base64, 'base64'), {
          grid: 'coords',
          gridStep: 50,
          gridLabels: false,
          origin: gridDownShot.origin,
          scaleX: gridDownShot.scaleX,
          scaleY: gridDownShot.scaleY,
          passwordRects: gridDownShot.passwordRects,
        }));
        let liveDownPwdChanged = 0;
        for (let y = Math.ceil(26 * (200 / 300)); y < Math.floor(124 * (200 / 300)); y++) {
          for (let x = Math.ceil(26 * (200 / 300)); x < Math.floor(264 * (200 / 300)); x++) {
            if (!rgbEqual(decRawDown.pixel(x, y), decGridDown.pixel(x, y))) liveDownPwdChanged++;
          }
        }
        assert.equal(liveDownPwdChanged, 0, `Live Firefox maxWidth=200 password interior altered ${liveDownPwdChanged} pixels`);

        // Live case 3: same-origin iframe + OTP + -webkit-text-security + scrolled fullPage document coordinates
        const openedFull = await liveLane.run('set_value', { elementId: 'new-tab', value: `${baseUrl}/pwd-full` });
        const fullTabKey = openedFull.meta.opened.id;
        await liveLane.run('scroll', { browserTab: fullTabKey, deltaY: 600 });
        recordShotTrace = true;
        const fullShot = (await liveLane.run('screenshot', { browserTab: fullTabKey, fullPage: true, grid: 'coords', gridStep: 50, gridLabels: false })).screenshot;
        recordShotTrace = false;
        assert.ok(Array.isArray(fullShot.passwordRects) && fullShot.passwordRects.length >= 5, `Expected >= 5 passwordRects on /pwd-full, got ${JSON.stringify(fullShot.passwordRects)}`);
        const hasRectNear = (rects, ex, ey, ew, eh) => rects.some(r =>
          Math.abs(r.x - ex) <= 2 && Math.abs(r.y - ey) <= 2 && Math.abs(r.width - ew) <= 2 && Math.abs(r.height - eh) <= 2
        );
        assert.ok(hasRectNear(fullShot.passwordRects, 100, 100, 240, 100), 'fullPage top password rect');
        assert.ok(hasRectNear(fullShot.passwordRects, 400, 100, 120, 40), 'fullPage autocomplete=one-time-code rect');
        assert.ok(hasRectNear(fullShot.passwordRects, 400, 160, 120, 40), 'fullPage -webkit-text-security rect');
        assert.ok(hasRectNear(fullShot.passwordRects, 410, 255, 120, 40), 'fullPage same-origin iframe password rect');
        assert.ok(hasRectNear(fullShot.passwordRects, 120, 1100, 200, 60), 'fullPage scrolled deep password rect');

        // Live case 4: Shadow DOM, srcdoc iframe, scale(2) iframe, and rotated(15deg) iframe password masking
        const firefoxTransformPwd = await verifyTransformPasswordMasking('firefox', liveLane, baseUrl, {
          onShotTrace: active => { recordShotTrace = active; },
        });

        // Zero secret values read or leaked anywhere in screenshot BiDi traffic or metadata!
        const allTraffic = traceLines.join('\n') + JSON.stringify(gridZ2Shot) + JSON.stringify(gridDownShot) + JSON.stringify(fullShot);
        for (const secret of [
          'NEVER_READ_SECRET', 'TOP_SECRET_NEVER_READ', 'OTP_SECRET_NEVER_READ',
          'MASK_SECRET_NEVER_READ', 'IFRAME_SECRET_NEVER_READ', 'DEEP_SECRET_NEVER_READ',
          ...TRANSFORM_PWD_SECRETS,
        ]) {
          assert.ok(!allTraffic.includes(secret), `Secret ${secret} must never be read or leaked during screenshot`);
        }

        await liveLane.run('close_window', { browserTab: fullTabKey });
        await liveLane.run('close_window', { browserTab: tabKey });
        summary.bidiLiveFirefoxZoomAndPasswordRects = {
          zoom2Size: [gridZ2Shot.width, gridZ2Shot.height],
          zoom2Xs: liveZ2Xs,
          downscaleSize: [gridDownShot.width, gridDownShot.height],
          fullPagePasswordRectCount: fullShot.passwordRects.length,
          transformPasswordMasking: firefoxTransformPwd,
        };
      } finally {
        await liveLane.shutdown().catch(() => {});
        rmSync(tempRoot, { recursive: true, force: true });
        assert.equal(existsSync(tempRoot), false, 'temporary Firefox profile must be cleaned up');
      }
    } else {
      summary.bidiLiveFirefoxSkipped = true;
    }

    // 5c. Live Headless Chromium E2E: shadow DOM, srcdoc iframe, scale(2) iframe, and rotated(15deg) iframe password masking
    if (wantChromeLive) {
      const chromeRoot = mkdtempSync(path.join(os.tmpdir(), 'wcu-issue165-chrome-'));
      const chromeEnv = {
        ...process.env,
        NODE_ENV: 'test',
        WCU_BROWSER_HEADLESS: '1',
        WCU_BROWSER_SIGNIN: '0',
        WCU_BROWSER_PROFILE: path.join(chromeRoot, 'agent-lane'),
      };
      delete chromeEnv.WCU_BROWSER_BIDI_URL;
      if (String(chromeEnv.WCU_BROWSER_APP || '').toLowerCase() === 'firefox') {
        chromeEnv.WCU_BROWSER_APP = 'chrome';
      }
      const chromeLane = new BrowserLane({ env: chromeEnv });
      const chromeExe = chromeLane.agentExecutable();
      if (chromeExe) {
        try {
          const chromeTransformPwd = await verifyTransformPasswordMasking('chrome', chromeLane, baseUrl);
          summary.chromeLiveTransformPasswordMasking = chromeTransformPwd;
        } finally {
          await chromeLane.shutdown?.(3000).catch(() => {});
          rmSync(chromeRoot, { recursive: true, force: true });
        }
      } else {
        rmSync(chromeRoot, { recursive: true, force: true });
        summary.chromeLiveSkipped = true;
      }
    } else {
      summary.chromeLiveSkipped = true;
    }
  } finally {
    if (liveServer) {
      await new Promise(resolve => liveServer.close(resolve));
    }
  }
}

console.log(JSON.stringify({ passed: true, ...summary }));
