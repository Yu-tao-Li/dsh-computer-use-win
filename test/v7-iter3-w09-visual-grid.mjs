// Iteration 3 Wave-3A (Iter3-W09 / B12 P1) comprehensive verification suite:
// 1. encodePngFromPixels PNG Filter Type 1 (Sub) + zlib level 4:
//    - 100% pixel-exact lossless round-trip for RGB & RGBA (gradients, wrap-around underflow, 1px-wide edge, checkerboards, UI frames).
//    - Non-mutating default (mutate: false) vs in-place internal path (mutate: true).
//    - Significant byte-size reduction vs legacy filter=0 / level=1 on grid & UI frames.
// 2. resolveCoordGridOptions & annotatePngBuffer (`grid: "coords"`):
//    - Adaptive default gridStep / gridMajorStep for cropped regions (<40px, <120px, <240px, <480px) vs full viewports (>=480px).
//    - Zoom-aware logical span calculation (e.g. 200x160 @ zoom=2 -> logical 100x80 -> step 10, major 20).
//    - Cropped regions whose origin avoids multiples of 200 still draw visible major lines and readable coordinate labels.
// 3. compareActionRoiBuffers full unclipped ROI, bounds projection & fine-stroke detection:
//    - Large explicit (x, y, width, height) ROI (>238x180) is analyzed in full without silent truncation; compact side-by-side crop stays <=480x180 & <18KB.
//    - fullFrame: true compares entire frame.
//    - options.bounds screen-to-image projection matches server.mjs includeActionDiffCrop contract and exposes diffRatio alias.
//    - Fine-stroke 8-connected high-contrast detector catches checkbox checkmarks & 1px canvas strokes while rejecting isolated single-pixel noise & weak jitter.
// 4. scripts/vision_glyphs.py & scripts/visual-controls.py parity:
//    - SegoeIcons.ttf (Win11 Fluent) + segmdl2.ttf loading, high-DPI >160px crop matching, missing/corrupt font graceful degradation.
//    - crop_region parity with Node buildVisualRegionClip and degenerate zero-area box ZeroDivisionError protection.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib, { inflateSync } from 'node:zlib';

import {
  COORD_GRID_DEFAULT_MAJOR_STEP,
  COORD_GRID_DEFAULT_STEP,
  COORD_GRID_MAX_LINES_PER_AXIS,
  annotatePngBuffer,
  buildVisualRegionClip,
  compareActionRoiBuffers,
  encodePngFromPixels,
  resolveCoordGridOptions,
} from '../mcp/visual-controls.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const PNG_SIG = Buffer.from('89504e470d0a1a0a', 'hex');

function buildPixels(width, height, channels, pixelFn) {
  const rowSize = width * channels + 1;
  const rows = Buffer.alloc(height * rowSize);
  for (let y = 0; y < height; y++) {
    const rowOff = y * rowSize;
    rows[rowOff] = 0;
    for (let x = 0; x < width; x++) {
      const px = pixelFn(x, y);
      const off = rowOff + 1 + x * channels;
      rows[off] = px[0] & 0xff;
      rows[off + 1] = px[1] & 0xff;
      rows[off + 2] = px[2] & 0xff;
      if (channels === 4) rows[off + 3] = (px[3] ?? 255) & 0xff;
    }
  }
  return { width, height, channels, rowSize, rows };
}

function decodePngStrict(buf) {
  assert.ok(Buffer.isBuffer(buf) && buf.length >= 33, 'Valid PNG buffer required');
  assert.ok(buf.subarray(0, 8).equals(PNG_SIG), 'PNG signature mismatch');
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
    assert.ok(dataEnd + 4 <= buf.length, `Truncated chunk ${type}`);
    const expectedCrc = zlib.crc32(buf.subarray(offset + 4, dataEnd)) >>> 0;
    assert.equal(buf.readUInt32BE(dataEnd), expectedCrc, `CRC mismatch in ${type}`);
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
  const stride = width * channels;
  const rowSize = stride + 1;
  const rows = inflateSync(Buffer.concat(idatChunks));
  assert.equal(rows.length, rowSize * height, 'Inflated length mismatch');
  const filters = new Uint8Array(height);
  for (let y = 0; y < height; y++) {
    const start = y * rowSize + 1;
    const filter = rows[start - 1];
    filters[y] = filter;
    if (filter === 0) continue;
    assert.equal(filter, 1, `Expected filter 0 or 1, got ${filter}`);
    for (let x = channels; x < stride; x++) {
      rows[start + x] = (rows[start + x] + rows[start + x - channels]) & 0xff;
    }
  }
  return {
    width,
    height,
    channels,
    rowSize,
    rows,
    filters,
    pixel(x, y) {
      const off = y * rowSize + 1 + x * channels;
      return channels === 4
        ? [rows[off], rows[off + 1], rows[off + 2], rows[off + 3]]
        : [rows[off], rows[off + 1], rows[off + 2]];
    },
  };
}

const summary = {};

// ============================================================================
// 1. PNG Filter Type 1 (Sub) + level: 4 lossless round-trip & size reduction
// ============================================================================
{
  const testCases = [
    {
      name: 'rgba_gradient_and_underflow',
      w: 192,
      h: 96,
      ch: 4,
      // Decreasing gradient + periodic sharp drops exercises (cur - left) & 0xff wrap-around
      fn: (x, y) => [
        (255 - x * 2 + y) & 0xff,
        (x * 3 + y * 5) & 0xff,
        ((x ^ y) * 7) & 0xff,
        (x % 17 === 0 ? 128 : 255),
      ],
    },
    {
      name: 'rgb_ui_window',
      w: 640,
      h: 360,
      ch: 3,
      fn: (x, y) => {
        if (y < 36) return [24 + Math.floor(x / 8), 34 + Math.floor(x / 10), 56 + Math.floor(x / 6)];
        if (x < 140) return [242, 245, 249];
        if (y >= 80 && y < 120 && x >= 180 && x < 560) return [255, 255, 255];
        return [248 - Math.floor(y / 20), 250 - Math.floor(y / 25), 252];
      },
    },
    {
      name: 'single_pixel_width_rgba',
      w: 1,
      h: 17,
      ch: 4,
      fn: (_x, y) => [(y * 15) & 0xff, (255 - y * 9) & 0xff, (y * 31) & 0xff, 200],
    },
    {
      name: 'single_pixel_width_rgb',
      w: 1,
      h: 9,
      ch: 3,
      fn: (_x, y) => [10 + y * 20, 200 - y * 15, 50 + y * 10],
    },
  ];

  for (const tc of testCases) {
    const pix = buildPixels(tc.w, tc.h, tc.ch, tc.fn);
    const snapshotBefore = Buffer.from(pix.rows);
    const encodedSub = encodePngFromPixels(pix);
    // Default mutate:false MUST leave caller pixel rows completely untouched
    assert.equal(pix.rows.equals(snapshotBefore), true, `${tc.name}: encodePngFromPixels(mutate:false) must not mutate input rows`);

    const decoded = decodePngStrict(encodedSub);
    assert.equal(decoded.width, tc.w);
    assert.equal(decoded.height, tc.h);
    assert.equal(decoded.channels, tc.ch);
    for (let y = 0; y < tc.h; y++) {
      assert.equal(decoded.filters[y], 1, `${tc.name}: row ${y} must use PNG Filter Type 1 (Sub)`);
    }
    for (let y = 0; y < tc.h; y++) {
      for (let x = 0; x < tc.w; x++) {
        const expected = tc.fn(x, y);
        const actual = decoded.pixel(x, y);
        assert.deepEqual(actual, expected, `${tc.name}: pixel mismatch at (${x},${y})`);
      }
    }
  }

  // Size reduction assertion on a realistic 800x480 smooth-gradient UI window + coordinate grid overlay
  const uiPixels = buildPixels(800, 480, 4, (x, y) => {
    const r = Math.min(255, Math.max(0, 22 + Math.floor((x * 180) / 800)));
    const g = Math.min(255, Math.max(0, 36 + Math.floor((y * 140) / 480)));
    const b = Math.min(255, Math.max(0, 68 + Math.floor(((x + y) * 90) / 1280)));
    return [r, g, b, 255];
  });
  const legacyPng = encodePngFromPixels(uiPixels, { level: 1, filter: 0 });
  const subLevel4Png = encodePngFromPixels(uiPixels, { level: 4, filter: 1 });
  assert.ok(
    subLevel4Png.length < legacyPng.length * 0.5,
    `Expected Sub+level4 PNG (${subLevel4Png.length}B) to be <50% of legacy filter0+level1 (${legacyPng.length}B)`,
  );

  // Also verify annotatePngBuffer outputs Filter Type 1 (Sub) and shrinks annotated grid PNG size
  const annotatedGridPng = annotatePngBuffer(legacyPng, {
    grid: 'coords',
    origin: { x: 0, y: 0 },
    scaleX: 1,
    scaleY: 1,
  });
  const decAnnotated = decodePngStrict(annotatedGridPng);
  assert.equal(decAnnotated.filters[0], 1, 'annotatePngBuffer output must use PNG Sub filter');
  assert.ok(
    annotatedGridPng.length < legacyPng.length * 0.7,
    `Expected Sub+level4 gridded PNG (${annotatedGridPng.length}B) to be well below legacy raw (${legacyPng.length}B)`,
  );

  summary.pngSubFilter = {
    legacyBytes: legacyPng.length,
    subLevel4Bytes: subLevel4Png.length,
    annotatedGridBytes: annotatedGridPng.length,
    reductionPct: Number((((legacyPng.length - subLevel4Png.length) / legacyPng.length) * 100).toFixed(1)),
  };
}

// ============================================================================
// 2. Adaptive default grid step/majorStep for cropped <200px regions
// ============================================================================
{
  // No dimensions -> legacy defaults preserved
  assert.deepEqual(resolveCoordGridOptions({}), {
    gridStep: COORD_GRID_DEFAULT_STEP,
    gridMajorStep: COORD_GRID_DEFAULT_MAJOR_STEP,
    gridLabels: true,
    clampedByLineLimit: false,
  });

  // Full viewport (>= 480 logical span) -> legacy 50 / 200 preserved
  assert.deepEqual(resolveCoordGridOptions({}, 1280, 720, 1, 1), {
    gridStep: 50,
    gridMajorStep: 200,
    gridLabels: true,
    clampedByLineLimit: false,
  });

  // Medium crop (240..479 logical span) -> 25 / 100
  assert.deepEqual(resolveCoordGridOptions({}, 400, 300, 1, 1), {
    gridStep: 25,
    gridMajorStep: 100,
    gridLabels: true,
    clampedByLineLimit: false,
  });

  // <240px local crop (e.g. 180x160 @ 1x, or 360x240 @ zoom=2 => logical 180x120) -> 25 / 50
  assert.deepEqual(resolveCoordGridOptions({}, 180, 160, 1, 1), {
    gridStep: 25,
    gridMajorStep: 50,
    gridLabels: true,
    clampedByLineLimit: false,
  });
  assert.deepEqual(resolveCoordGridOptions({}, 360, 240, 2, 2), {
    gridStep: 25,
    gridMajorStep: 50,
    gridLabels: true,
    clampedByLineLimit: false,
  });

  // <120px local crop (e.g. 100x80 @ 1x, or 200x160 @ zoom=2, or wide toolbar 480x90) -> 10 / 20
  assert.deepEqual(resolveCoordGridOptions({}, 100, 80, 1, 1), {
    gridStep: 10,
    gridMajorStep: 20,
    gridLabels: true,
    clampedByLineLimit: false,
  });
  assert.deepEqual(resolveCoordGridOptions({}, 200, 160, 2, 2), {
    gridStep: 10,
    gridMajorStep: 20,
    gridLabels: true,
    clampedByLineLimit: false,
  });
  assert.deepEqual(resolveCoordGridOptions({}, 480, 90, 1, 1), {
    gridStep: 10,
    gridMajorStep: 20,
    gridLabels: true,
    clampedByLineLimit: false,
  });

  // <40px micro crop (32x32 @ zoom=4 -> 128x128 image) -> 5 / 10
  assert.deepEqual(resolveCoordGridOptions({}, 128, 128, 4, 4), {
    gridStep: 5,
    gridMajorStep: 10,
    gridLabels: true,
    clampedByLineLimit: false,
  });

  // Explicit user gridStep / gridMajorStep override adaptive defaults
  assert.deepEqual(resolveCoordGridOptions({ gridStep: 30, gridMajorStep: 90 }, 100, 80, 1, 1), {
    gridStep: 30,
    gridMajorStep: 90,
    gridLabels: true,
    clampedByLineLimit: false,
  });

  // Anti-stall 400-line guardrail still caps extreme aspect ratios (e.g. 3840x20 strip)
  const extremeStrip = resolveCoordGridOptions({}, 3840, 20, 1, 1);
  assert.equal(extremeStrip.clampedByLineLimit, true);
  assert.ok(Math.floor(3840 / extremeStrip.gridStep) + 1 <= COORD_GRID_MAX_LINES_PER_AXIS);

  // Pixel-level proof: 160x140 crop at origin (213, 217) (contains ZERO multiples of 200!)
  // MUST now render both major lines and high-contrast yellow coordinate labels on X and Y axes.
  const countYellowLabels = (dec) => {
    let topEdge = 0;
    let leftEdge = 0;
    for (let y = 0; y < Math.min(24, dec.height); y++) {
      for (let x = 0; x < dec.width; x++) {
        const p = dec.pixel(x, y);
        if (p[0] > 220 && p[1] > 210 && p[2] < 140) topEdge++;
      }
    }
    for (let y = 0; y < dec.height; y++) {
      for (let x = 0; x < Math.min(36, dec.width); x++) {
        const p = dec.pixel(x, y);
        if (p[0] > 220 && p[1] > 210 && p[2] < 140) leftEdge++;
      }
    }
    return { topEdge, leftEdge };
  };

  const crop160 = encodePngFromPixels(buildPixels(160, 140, 4, () => [240, 244, 248, 255]));
  const grid160 = decodePngStrict(annotatePngBuffer(crop160, {
    grid: 'coords',
    origin: { x: 213, y: 217 },
    scaleX: 1,
    scaleY: 1,
  }));
  const labels160 = countYellowLabels(grid160);
  assert.ok(labels160.topEdge >= 20, `160x140 crop must render X-axis coordinate labels, got ${labels160.topEdge} yellow px`);
  assert.ok(labels160.leftEdge >= 20, `160x140 crop must render Y-axis coordinate labels, got ${labels160.leftEdge} yellow px`);

  // Zoomed 2x micro-crop: logical 100x80 at origin (213, 217) -> 200x160 PNG
  const cropZoom2 = encodePngFromPixels(buildPixels(200, 160, 4, () => [30, 34, 42, 255]));
  const gridZoom2 = decodePngStrict(annotatePngBuffer(cropZoom2, {
    grid: 'coords',
    origin: { x: 213, y: 217 },
    scaleX: 2,
    scaleY: 2,
  }));
  const labelsZoom2 = countYellowLabels(gridZoom2);
  assert.ok(labelsZoom2.topEdge >= 25, `Zoomed 100x80 crop must render X-axis coordinate labels, got ${labelsZoom2.topEdge} yellow px`);
  assert.ok(labelsZoom2.leftEdge >= 25, `Zoomed 100x80 crop must render Y-axis coordinate labels, got ${labelsZoom2.leftEdge} yellow px`);

  summary.adaptiveCoordGrid = { labels160, labelsZoom2 };
}

// ============================================================================
// 3. compareActionRoiBuffers: unclipped full ROI, bounds projection & fine strokes
// ============================================================================
{
  // 3a. Large unclipped explicit ROI (520x380 inside 800x600 frame): change near far corner (545, 395)
  //     far outside the legacy 238x180 clipped center MUST be detected accurately!
  const beforeLarge = encodePngFromPixels(buildPixels(800, 600, 4, () => [245, 247, 250, 255]));
  const afterLarge = encodePngFromPixels(buildPixels(800, 600, 4, (x, y) => {
    if (x >= 540 && x < 562 && y >= 390 && y < 412) return [16, 124, 16, 255];
    return [245, 247, 250, 255];
  }));
  const largeDiff = compareActionRoiBuffers(beforeLarge, afterLarge, {
    x: 50,
    y: 40,
    width: 520,
    height: 380,
    includeCrop: true,
  });
  assert.equal(largeDiff.ok, true);
  assert.deepEqual(largeDiff.roi, { x: 50, y: 40, width: 520, height: 380 }, 'Explicit large ROI must NOT be silently clipped to 238x180');
  assert.equal(largeDiff.changed, true, 'Corner change inside 520x380 ROI must be detected');
  assert.equal(largeDiff.changedPixels, 22 * 22);
  assert.equal(largeDiff.diffRatio, largeDiff.roiDiffRatio, 'diffRatio alias must match roiDiffRatio');
  assert.deepEqual(largeDiff.changedBounds, { x: 540, y: 390, width: 22, height: 22 });
  assert.ok(typeof largeDiff.cropBase64 === 'string' && largeDiff.cropBase64.length > 0);
  assert.ok(largeDiff.cropWidth <= 480 && largeDiff.cropHeight <= 180, `Crop dimensions must stay compact: ${largeDiff.cropWidth}x${largeDiff.cropHeight}`);
  assert.ok(largeDiff.cropBytes < 18 * 1024, `Crop bytes must stay <18KB, got ${largeDiff.cropBytes}`);
  const decCrop = decodePngStrict(Buffer.from(largeDiff.cropBase64, 'base64'));
  assert.equal(decCrop.width, largeDiff.cropWidth);
  assert.equal(decCrop.height, largeDiff.cropHeight);

  // 3b. fullFrame: true compares entire frame regardless of center
  const fullFrameDiff = compareActionRoiBuffers(beforeLarge, afterLarge, { fullFrame: true });
  assert.equal(fullFrameDiff.ok, true);
  assert.deepEqual(fullFrameDiff.roi, { x: 0, y: 0, width: 800, height: 600 });
  assert.equal(fullFrameDiff.changed, true);

  // 3c. server.mjs includeActionDiffCrop contract: options.bounds maps physical screen point to scaled screenshot
  //     Window at (500, 300) size 1920x1080 downscaled to 640x360 (scale = 1/3).
  //     Click at screen (1460, 840) => local image (320, 180). Draw a 1px checkbox tick there!
  const tickOffsets = new Set([
    '-4,0', '-3,1', '-2,2', '-1,3', '0,2', '1,1', '2,0', '3,-1', '4,-2', '5,-3', '6,-4', '7,-5',
  ]);
  const beforeBounds = encodePngFromPixels(buildPixels(640, 360, 4, () => [250, 250, 250, 255]));
  const afterBounds = encodePngFromPixels(buildPixels(640, 360, 4, (x, y) => {
    if (tickOffsets.has(`${x - 320},${y - 180}`)) return [0, 95, 184, 255];
    return [250, 250, 250, 255];
  }));
  const boundsTickDiff = compareActionRoiBuffers(beforeBounds, afterBounds, {
    x: 1460,
    y: 840,
    bounds: { x: 500, y: 300, width: 1920, height: 1080 },
    radius: 96,
    includeCrop: true,
  });
  assert.equal(boundsTickDiff.ok, true);
  assert.deepEqual(boundsTickDiff.roi, { x: 224, y: 84, width: 192, height: 192 });
  assert.equal(boundsTickDiff.changedPixels, tickOffsets.size);
  assert.ok(boundsTickDiff.roiDiffRatio > 0 && boundsTickDiff.roiDiffRatio < 0.001, `Expected tiny ratio for checkbox tick, got ${boundsTickDiff.roiDiffRatio}`);
  assert.equal(boundsTickDiff.diffRatio, boundsTickDiff.roiDiffRatio);
  assert.equal(boundsTickDiff.fineStrokePixels, tickOffsets.size, 'All 12 8-connected tick pixels must count as fine stroke');
  assert.equal(boundsTickDiff.fineStrokeChanged, true, 'Checkbox checkmark must trigger fineStrokeChanged');
  assert.equal(boundsTickDiff.changed, true, 'Checkbox checkmark must NOT be a false negative');

  // 3d. Canvas 1px diagonal fine stroke with fullBoundsMetrics:true
  const beforeCanvas = encodePngFromPixels(buildPixels(320, 240, 4, () => [255, 255, 255, 255]));
  const afterCanvas = encodePngFromPixels(buildPixels(320, 240, 4, (x, y) => {
    if (x >= 150 && x < 170 && y === x - 30) return [20, 20, 20, 255]; // 20px 1px-wide diagonal stroke
    return [255, 255, 255, 255];
  }));
  const canvasStrokeDiff = compareActionRoiBuffers(beforeCanvas, afterCanvas, {
    x: 160,
    y: 130,
    radius: 80,
    includeCrop: false,
    fullBoundsMetrics: true,
  });
  assert.equal(canvasStrokeDiff.ok, true);
  assert.equal(canvasStrokeDiff.fineStrokePixels, 20);
  assert.equal(canvasStrokeDiff.fineStrokeChanged, true);
  assert.equal(canvasStrokeDiff.changed, true, '1px 20px-long canvas stroke must be detected');

  // 3e. Noise rejection (zero false positives):
  //     (i) 6 isolated single-pixel high-contrast speckles -> NOT a connected stroke -> changed: false
  const isolatedSpeckles = new Set(['100,100', '115,105', '130,110', '145,120', '160,135', '175,150']);
  const afterSpeckles = encodePngFromPixels(buildPixels(320, 240, 4, (x, y) => {
    if (isolatedSpeckles.has(`${x},${y}`)) return [0, 0, 0, 255];
    return [255, 255, 255, 255];
  }));
  const speckleDiff = compareActionRoiBuffers(beforeCanvas, afterSpeckles, {
    x: 140,
    y: 125,
    radius: 80,
  });
  assert.equal(speckleDiff.changedPixels, 6);
  assert.equal(speckleDiff.fineStrokePixels, 0, 'Isolated speckles must not register as connected fine strokes');
  assert.equal(speckleDiff.fineStrokeChanged, false);
  assert.equal(speckleDiff.changed, false, 'Isolated noise must NOT cause false positive');

  //     (ii) Subtle low-contrast 4x4 jitter (delta=18 < fineStrokeDiffThreshold=32, ratio < 0.015) -> changed: false
  const afterWeakJitter = encodePngFromPixels(buildPixels(320, 240, 4, (x, y) => {
    if (x >= 150 && x < 156 && y >= 120 && y < 126) return [237, 237, 237, 255];
    return [255, 255, 255, 255];
  }));
  const jitterDiff = compareActionRoiBuffers(beforeCanvas, afterWeakJitter, {
    x: 153,
    y: 123,
    radius: 80,
  });
  assert.equal(jitterDiff.changedPixels, 36);
  assert.equal(jitterDiff.fineStrokePixels, 0);
  assert.equal(jitterDiff.fineStrokeChanged, false);
  assert.equal(jitterDiff.changed, false, 'Weak sub-threshold jitter must NOT cause false positive');

  //     (iii) Explicit changeRatioThreshold disables implicit fine-stroke bypass unless fineStrokeDetection: true
  const strictThresholdDiff = compareActionRoiBuffers(beforeCanvas, afterCanvas, {
    x: 160,
    y: 130,
    radius: 80,
    changeRatioThreshold: 0.05,
  });
  assert.equal(strictThresholdDiff.changed, false, 'Explicit high changeRatioThreshold must be honored');

  //     (iv) Identical frames -> changed: false, roiDiffRatio: 0, diffRatio: 0
  const identicalDiff = compareActionRoiBuffers(beforeCanvas, beforeCanvas, { x: 160, y: 130, radius: 80 });
  assert.equal(identicalDiff.ok, true);
  assert.equal(identicalDiff.changed, false);
  assert.equal(identicalDiff.roiDiffRatio, 0);
  assert.equal(identicalDiff.diffRatio, 0);
  assert.equal(identicalDiff.fineStrokePixels, 0);

  summary.compareActionRoi = {
    largeRoi: largeDiff.roi,
    largeCropBytes: largeDiff.cropBytes,
    checkboxTickRatio: boundsTickDiff.roiDiffRatio,
    checkboxFineStrokePixels: boundsTickDiff.fineStrokePixels,
    canvasFineStrokePixels: canvasStrokeDiff.fineStrokePixels,
  };
}

// ============================================================================
// 4. Python scripts/vision_glyphs.py & scripts/visual-controls.py contract check
// ============================================================================
{
  const candidatePythons = [
    process.env.WCU_VISION_PYTHON,
    'D:\\anaconda3\\envs\\mypy\\python.exe',
    'python',
  ].filter(Boolean);

  let pyBin = null;
  for (const bin of candidatePythons) {
    if (bin.includes('\\') && !existsSync(bin)) continue;
    const probe = spawnSync(bin, ['-c', 'import PIL, numpy; print("ok")'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
    if (probe.status === 0 && probe.stdout.trim() === 'ok') {
      pyBin = bin;
      break;
    }
  }

  if (pyBin) {
    const nodeClip = buildVisualRegionClip([0.3333, 0.3333, 0.6667, 0.6667], { x: 0, y: 0, width: 1000, height: 500 });
    const pyScript = `
import importlib.util, json, os, shutil, sys, tempfile
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

scripts_dir = Path(${JSON.stringify(path.join(repoRoot, 'scripts'))})
sys.path.insert(0, str(scripts_dir))
import vision_glyphs as vg

spec = importlib.util.spec_from_file_location('visual_controls_py', scripts_dir / 'visual-controls.py')
vc_py = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vc_py)

g = vg.WindowsGlyphs()
fonts_dir = Path(os.environ.get('WINDIR', '')) / 'Fonts'
has_segoe = (fonts_dir / 'SegoeIcons.ttf').is_file()
has_mdl2 = (fonts_dir / 'segmdl2.ttf').is_file()
if has_segoe:
    assert 'SegoeIcons.ttf' in g.loaded_fonts, f'Expected SegoeIcons.ttf loaded, got {g.loaded_fonts}'
    f24 = ImageFont.truetype(str(fonts_dir / 'SegoeIcons.ttf'), 24)
    for code, name in vg.GLYPHS.items():
        crop = Image.new('RGB', (48, 48), (245, 245, 245))
        ImageDraw.Draw(crop).text((24, 24), chr(code), fill=(24, 24, 24), font=f24, anchor='mm')
        assert g.match(crop) == name, f'Fluent 24px mismatch for {name}: got {g.match(crop)}'
    # High-DPI 200px crop (>160px legacy limit)
    f48 = ImageFont.truetype(str(fonts_dir / 'SegoeIcons.ttf'), 48)
    big = Image.new('RGB', (200, 200), (250, 250, 250))
    ImageDraw.Draw(big).text((100, 100), chr(0xE74E), fill=(20, 20, 20), font=f48, anchor='mm')
    assert g.match(big) == 'Save', f'High-DPI 200px Save mismatch: {g.match(big)}'

# Graceful degradation when font files are absent or corrupt (must not crash or silently fall back)
with tempfile.TemporaryDirectory() as tmp:
    tmp_p = Path(tmp)
    g_missing = vg.WindowsGlyphs(font_dirs=[tmp_p])
    assert g_missing.templates is None and g_missing.loaded_fonts == ()
    assert g_missing.match(Image.new('RGB', (32, 32), (240, 240, 240))) is None
    (tmp_p / 'SegoeIcons.ttf').write_bytes(b'corrupt-bytes')
    (tmp_p / 'segmdl2.ttf').write_bytes(b'corrupt-bytes')
    g_corrupt = vg.WindowsGlyphs(font_dirs=[tmp_p])
    assert g_corrupt.templates is None and g_corrupt.loaded_fonts == ()
    if has_mdl2:
        shutil.copyfile(fonts_dir / 'segmdl2.ttf', tmp_p / 'segmdl2.ttf')
        g_single = vg.WindowsGlyphs(font_dirs=[tmp_p])
        assert g_single.loaded_fonts == ('segmdl2.ttf',) and g_single.templates is not None

# crop_region parity with Node buildVisualRegionClip
im = Image.new('RGB', (1000, 500), (240, 240, 240))
cropped = vc_py.crop_region(im, [0.3333, 0.3333, 0.6667, 0.6667])
assert cropped.size == (${nodeClip.width}, ${nodeClip.height}), f'crop_region mismatch: {cropped.size}'

# Degenerate zero-area controls/words must never raise ZeroDivisionError or pollute labels
p = object.__new__(vc_py.Parser)
p.device = 'cpu'
p.glyphs = g
p.last_frame = None
p.last_boxes = []
p.labels = {}
p.detect = lambda img: [[20, 20, 84, 84]]
p.describe = lambda imgs: ['fallback'] * len(imgs)
canvas = Image.new('RGB', (200, 200), (245, 245, 245))
if has_segoe:
    f32 = ImageFont.truetype(str(fonts_dir / 'SegoeIcons.ttf'), 32)
    ImageDraw.Draw(canvas).text((52, 52), chr(0xE7A7), fill=(20, 20, 20), font=f32, anchor='mm')
else:
    ImageDraw.Draw(canvas).rectangle((30, 30, 74, 74), fill=(20, 20, 20))
parsed = p.parse(
    canvas,
    controls=[[0.1, 0.1, 0.1, 0.2], [0.8, 0.8, 0.7, 0.7]],
    words=[{'text': '9', 'box': [0.1, 0.1, 0.42, 0.42]}, {'text': 'DEGEN', 'box': [0.2, 0.2, 0.2, 0.3]}],
)
assert len(parsed) == 1
if has_segoe:
    assert parsed[0]['label'] == 'Undo' and parsed[0]['labelSource'] == 'windowsGlyph'

print(json.dumps({'ok': True, 'loadedFonts': list(g.loaded_fonts), 'cropSize': list(cropped.size)}))
`;
    const run = spawnSync(pyBin, ['-c', pyScript], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
    assert.equal(run.status, 0, `Python contract check failed:\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);
    const pyRes = JSON.parse(run.stdout.trim().split(/\r?\n/).at(-1));
    assert.equal(pyRes.ok, true);
    summary.pythonGlyphsAndWorker = pyRes;
  } else {
    summary.pythonGlyphsAndWorker = { skipped: true, reason: 'No Python with PIL+numpy found' };
  }
}

console.log(JSON.stringify({ passed: true, suite: 'v7-iter3-w09-visual-grid', ...summary }));
