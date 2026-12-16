import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { stat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib, { deflateSync, inflateSync } from 'node:zlib';

const workerFile = fileURLToPath(new URL('../scripts/visual-controls.py', import.meta.url));
const stale = () => new Error('WCU_VISUAL_STALE: observe the window again; its image, position or controls changed.');
const maxPng = 24 * 1024 * 1024;
const visualMargin = 6;
const MIN_CLIP_PIXELS = 4;
const OCR_EDGE_TOLERANCE_PX = 2;
const SCALE_EPSILON = 1e-4;
const DEFAULT_REGION_GRID_COLS = 4;
const DEFAULT_REGION_GRID_ROWS = 3;
const DEFAULT_REGION_PAD_PX = 24;
const HIGH_RES_MIN_WIDTH = 2200;
const HIGH_RES_MIN_HEIGHT = 1400;
const HIGH_RES_DOWNSCALE_THRESHOLD = 0.85;
const MAX_SOM_BOXES = 60;
const MAX_HISTORY_POINTS = 3;
export const COORD_GRID_MIN_STEP = 4;
export const COORD_GRID_MAX_STEP = 1000;
export const COORD_GRID_DEFAULT_STEP = 50;
export const COORD_GRID_MIN_MAJOR_STEP = 4;
export const COORD_GRID_MAX_MAJOR_STEP = 4000;
export const COORD_GRID_DEFAULT_MAJOR_STEP = 200;
export const COORD_GRID_MAX_LINES_PER_AXIS = 400;
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');

function gcdInt(a, b) {
  let x = Math.abs(Math.trunc(a));
  let y = Math.abs(Math.trunc(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

function lineCountUpperBound(span, d) {
  // Conservative upper bound on multiples of d in any closed interval of length span:
  return Math.floor(span / d) + 1;
}

function unionUpperBound(span, s, m) {
  const cS = lineCountUpperBound(span, s);
  const cM = lineCountUpperBound(span, m);
  if (s === m) return cM;
  const g = gcdInt(s, m);
  const lcm = (s / g) * m; // safe: <= 1000 * 4000 = 4,000,000
  const overlapLower = Math.floor(span / lcm); // conservative lower bound on shared multiples
  return cS + cM - overlapLower;
}

function selectAdaptiveCoordDefaults(minSpan) {
  if (minSpan < 40) return { step: 5, majorStep: 10 };
  if (minSpan < 120) return { step: 10, majorStep: 20 };
  if (minSpan < 240) return { step: 25, majorStep: 50 };
  if (minSpan < 480) return { step: 25, majorStep: 100 };
  return { step: COORD_GRID_DEFAULT_STEP, majorStep: COORD_GRID_DEFAULT_MAJOR_STEP };
}

export function resolveCoordGridOptions(options = {}, imageWidth = 0, imageHeight = 0, scaleX = 1, scaleY = 1) {
  const hasValidPositive = (raw) => {
    if (raw === null || raw === undefined || raw === '') return false;
    const num = Number(raw);
    return Number.isFinite(num) && num > 0;
  };
  const parseStep = (raw, fallback, min, max) => {
    if (!hasValidPositive(raw)) return fallback;
    return Math.max(min, Math.min(max, Math.round(Number(raw))));
  };
  const sx = Number.isFinite(Number(scaleX)) && Number(scaleX) > 0 ? Number(scaleX) : 1;
  const sy = Number.isFinite(Number(scaleY)) && Number(scaleY) > 0 ? Number(scaleY) : 1;
  const hasValidDims = Number.isFinite(imageWidth) && imageWidth > 0 && Number.isFinite(imageHeight) && imageHeight > 0;
  const spanX = hasValidDims ? imageWidth / sx : 0;
  const spanY = hasValidDims ? imageHeight / sy : 0;
  const minSpan = hasValidDims ? Math.min(spanX, spanY) : 0;
  const maxSpan = hasValidDims ? Math.max(spanX, spanY) : 0;

  const adaptiveDefaults = (hasValidDims && Number.isFinite(minSpan) && minSpan > 0)
    ? selectAdaptiveCoordDefaults(minSpan)
    : { step: COORD_GRID_DEFAULT_STEP, majorStep: COORD_GRID_DEFAULT_MAJOR_STEP };

  let gridStep = parseStep(options?.gridStep, adaptiveDefaults.step, COORD_GRID_MIN_STEP, COORD_GRID_MAX_STEP);
  const hasExplicitMajor = hasValidPositive(options?.gridMajorStep);
  let gridMajorStep = hasExplicitMajor
    ? parseStep(options.gridMajorStep, Math.max(adaptiveDefaults.majorStep, gridStep), COORD_GRID_MIN_MAJOR_STEP, COORD_GRID_MAX_MAJOR_STEP)
    : Math.max(adaptiveDefaults.majorStep, gridStep);
  if (gridMajorStep < gridStep) gridMajorStep = gridStep;
  const gridLabels = options?.gridLabels !== false;

  let clampedByLineLimit = false;
  if (hasValidDims && Number.isFinite(maxSpan) && maxSpan > 0) {
    const MAX = COORD_GRID_MAX_LINES_PER_AXIS;
    // 1) Prioritize major lines: ensure major lines alone <= MAX (400)
    if (lineCountUpperBound(maxSpan, gridMajorStep) > MAX) {
      gridMajorStep = Math.floor(maxSpan / MAX) + 1;
      clampedByLineLimit = true;
    }
    if (gridStep > gridMajorStep) {
      gridStep = gridMajorStep;
      clampedByLineLimit = true;
    }
    // 2) Enforce union(gridStep, gridMajorStep) <= MAX while keeping gridMajorStep untouched
    if (unionUpperBound(maxSpan, gridStep, gridMajorStep) > MAX) {
      const cM = lineCountUpperBound(maxSpan, gridMajorStep);
      const minorBudget = MAX - cM;
      if (minorBudget <= 1) {
        gridStep = gridMajorStep;
      } else {
        let cand = Math.max(gridStep, Math.floor(maxSpan / minorBudget) + 1);
        if (cand >= gridMajorStep) {
          gridStep = gridMajorStep;
        } else {
          while (cand < gridMajorStep && unionUpperBound(maxSpan, cand, gridMajorStep) > MAX) {
            cand++;
          }
          gridStep = Math.min(cand, gridMajorStep);
        }
      }
      clampedByLineLimit = true;
    }
  }
  return { gridStep, gridMajorStep, gridLabels, clampedByLineLimit };
}

let _crc32Table;
function computeCrc32(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0;
  if (!_crc32Table) {
    _crc32Table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      _crc32Table[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = _crc32Table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function resolveFrameScale(frame) {
  const fallbackRaw = frame?.imageScale != null ? frame.imageScale : (frame?.cssScale != null ? frame.cssScale : 1);
  const fallback = Number(fallbackRaw);
  const sx = frame?.scaleX != null ? Number(frame.scaleX) : fallback;
  const sy = frame?.scaleY != null ? Number(frame.scaleY) : fallback;
  if (!Number.isFinite(sx) || sx <= 0 || !Number.isFinite(sy) || sy <= 0) return null;
  return { sx, sy };
}

function resolveOrigin(options) {
  const rawOrigin = options?.origin;
  const ox = rawOrigin && typeof rawOrigin === 'object'
    ? (rawOrigin.x ?? rawOrigin.left)
    : options?.originX;
  const oy = rawOrigin && typeof rawOrigin === 'object'
    ? (rawOrigin.y ?? rawOrigin.top)
    : options?.originY;
  return {
    x: Number.isFinite(Number(ox)) && ox !== null && ox !== undefined && ox !== '' ? Number(ox) : 0,
    y: Number.isFinite(Number(oy)) && oy !== null && oy !== undefined && oy !== '' ? Number(oy) : 0,
  };
}

function validBounds(bounds) {
  return Boolean(
    bounds && typeof bounds === 'object' &&
    [bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) &&
    bounds.width > 0 && bounds.height > 0
  );
}

function validOrigin(origin) {
  return Boolean(origin && typeof origin === 'object' && Number.isFinite(origin.x) && Number.isFinite(origin.y));
}

function validVisualRegion(region) {
  if (!Array.isArray(region) || region.length !== 4) return false;
  const [left, top, right, bottom] = region;
  return [left, top, right, bottom].every(Number.isFinite) &&
    left >= 0 && top >= 0 && right <= 1 && bottom <= 1 &&
    left < right && top < bottom;
}

function boundsRoughlyEqual(a, b, tolerance = 1) {
  if (!validBounds(a) || !validBounds(b)) return false;
  return Math.abs(a.x - b.x) <= tolerance &&
    Math.abs(a.y - b.y) <= tolerance &&
    Math.abs(a.width - b.width) <= tolerance &&
    Math.abs(a.height - b.height) <= tolerance;
}

// Prefer DWMWA_EXTENDED_FRAME_BOUNDS (visible window frame without invisible
// DWM drop-shadow borders) over GetWindowRect / UIA BoundingRectangle so that
// visualRegion crops and _visualGuard windowDx/windowDy stay aligned with
// Capture-Screenshot and Confirm-VisualPoint on 150%-200% / 4K displays.
export function extractWindowBounds(result) {
  if (!result || typeof result !== 'object') return null;
  if (validBounds(result.screenshot?.sourceBounds)) return result.screenshot.sourceBounds;
  if (validBounds(result.windowObservation?.visibleBounds)) return result.windowObservation.visibleBounds;
  if (validBounds(result.windowObservation?.extendedFrameBounds)) return result.windowObservation.extendedFrameBounds;
  if (validBounds(result.extendedFrameBounds)) return result.extendedFrameBounds;
  if (!result.screenshot?.clip && !result.screenshot?.cropped && validBounds(result.screenshot?.bounds)) return result.screenshot.bounds;
  if (validBounds(result.windowBounds)) return result.windowBounds;
  if (validBounds(result.windowObservation?.bounds)) return result.windowObservation.bounds;
  if (validBounds(result.tree?.boundingBox)) return result.tree.boundingBox;
  return null;
}

function pngDimensions(bytes) {
  if (!bytes || bytes.length < 24 || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

// Convert normalized window fractions [left, top, right, bottom] (0..1) into a
// physical pixel clip rectangle for desktop screenshot / ocr calls, avoiding
// whole-window 1280px downscaling before cropping on high-DPI / 4K displays.
export function buildVisualRegionClip(visualRegion, windowBounds, options) {
  const space = options === undefined ? 'screen' : (options?.space ?? 'screen');
  if (space !== 'screen' && space !== 'window') return null;
  if (!validVisualRegion(visualRegion) || !validBounds(windowBounds)) return null;
  const [left, top, right, bottom] = visualRegion;
  const originX = Math.round(windowBounds.x);
  const originY = Math.round(windowBounds.y);
  const winW = Math.max(1, Math.round(windowBounds.width));
  const winH = Math.max(1, Math.round(windowBounds.height));

  let localLeft = Math.max(0, Math.min(winW, Math.floor(winW * left)));
  let localTop = Math.max(0, Math.min(winH, Math.floor(winH * top)));
  let localRight = Math.max(localLeft, Math.min(winW, Math.ceil(winW * right)));
  let localBottom = Math.max(localTop, Math.min(winH, Math.ceil(winH * bottom)));

  const minW = Math.min(MIN_CLIP_PIXELS, winW);
  const minH = Math.min(MIN_CLIP_PIXELS, winH);
  if (localRight - localLeft < minW) {
    const pad = minW - (localRight - localLeft);
    localLeft = Math.max(0, localLeft - Math.floor(pad / 2));
    localRight = Math.min(winW, localLeft + minW);
    localLeft = Math.max(0, localRight - minW);
  }
  if (localBottom - localTop < minH) {
    const pad = minH - (localBottom - localTop);
    localTop = Math.max(0, localTop - Math.floor(pad / 2));
    localBottom = Math.min(winH, localTop + minH);
    localTop = Math.max(0, localBottom - minH);
  }

  const width = localRight - localLeft;
  const height = localBottom - localTop;
  if (width <= 0 || height <= 0) return null;

  return {
    x: space === 'window' ? localLeft : originX + localLeft,
    y: space === 'window' ? localTop : originY + localTop,
    width,
    height,
  };
}

// Map local image-pixel coordinates from a cropped and/or scaled screenshot back
// into global physical screen pixels: screenX = origin.x + local.x / scaleX,
// screenY = origin.y + local.y / scaleY (falls back to uniform imageScale).
export function mapVisualPointToScreen(point, frame) {
  if (!validOrigin(point)) return null;
  const origin = validOrigin(frame?.origin) ? frame.origin : (validBounds(frame?.bounds) ? frame.bounds : null);
  if (!origin) return null;
  const scale = resolveFrameScale(frame);
  if (!scale) return null;
  return {
    x: Math.round(origin.x + point.x / scale.sx),
    y: Math.round(origin.y + point.y / scale.sy),
  };
}

export function mapVisualBoxToScreen(localBox, frame) {
  if (!validBounds(localBox)) return null;
  const origin = validOrigin(frame?.origin) ? frame.origin : (validBounds(frame?.bounds) ? frame.bounds : null);
  if (!origin) return null;
  const scale = resolveFrameScale(frame);
  if (!scale) return null;
  const x = Math.round(origin.x + localBox.x / scale.sx);
  const y = Math.round(origin.y + localBox.y / scale.sy);
  const right = Math.round(origin.x + (localBox.x + localBox.width) / scale.sx);
  const bottom = Math.round(origin.y + (localBox.y + localBox.height) / scale.sy);
  return {
    x,
    y,
    width: Math.max(1, right - x),
    height: Math.max(1, bottom - y),
  };
}

// Resolve a screen-grid cell ("A1".."C3" for "3x3", "A1".."D3" for "4x3") into
// an exact integer pixel sub-rectangle inside `bounds`, matching windows-uia.ps1.
export function resolveGridCellClip(bounds, grid, gridCell) {
  if (!bounds || typeof bounds !== 'object' || typeof gridCell !== 'string') return null;
  const rawX = bounds.x ?? bounds.left;
  const rawY = bounds.y ?? bounds.top;
  const rawW = bounds.width;
  const rawH = bounds.height;
  if (![rawX, rawY, rawW, rawH].every(Number.isFinite) || rawW <= 0 || rawH <= 0) return null;
  const cellStr = gridCell.trim().toUpperCase();
  const match = /^([A-D])([1-3])$/.exec(cellStr);
  if (!match) return null;

  const rawGrid = grid == null ? '' : String(grid).trim().toLowerCase();
  let cols;
  let rows;
  if (rawGrid === '3x3' || rawGrid === '' || rawGrid === 'none') {
    cols = 3;
    rows = 3;
  } else if (rawGrid === '4x3') {
    cols = 4;
    rows = 3;
  } else {
    return null;
  }

  const col = match[1].charCodeAt(0) - 65;
  const row = Number(match[2]) - 1;
  if (col < 0 || col >= cols || row < 0 || row >= rows) return null;

  const originX = Math.round(rawX);
  const originY = Math.round(rawY);
  const totalW = Math.max(1, Math.round(rawW));
  const totalH = Math.max(1, Math.round(rawH));

  const x1 = originX + Math.floor((col * totalW) / cols);
  const x2 = originX + Math.floor(((col + 1) * totalW) / cols);
  const y1 = originY + Math.floor((row * totalH) / rows);
  const y2 = originY + Math.floor(((row + 1) * totalH) / rows);
  const width = x2 - x1;
  const height = y2 - y1;
  if (width <= 0 || height <= 0) return null;
  return { x: x1, y: y1, width, height };
}

function paeth(left, above, diagonal) {
  const estimate = left + above - diagonal;
  const a = Math.abs(estimate - left), b = Math.abs(estimate - above), c = Math.abs(estimate - diagonal);
  if (a <= b && a <= c) return left;
  return b <= c ? above : diagonal;
}

const MAX_PNG_DECODE_WIDTH = 7680;
const MAX_PNG_DECODE_HEIGHT = 16384;
const MAX_PNG_DECODE_PIXELS = 16_777_216;
const MAX_ROI_CROP_WIDTH = 480;
const MAX_ROI_CROP_HEIGHT = 180;
const MAX_ROI_CROP_BYTES = 18 * 1024;
const MAX_REUSABLE_SCRATCH_BYTES = 4 * 1024 * 1024;
let _reusableRowScratch = null;

function acquireRowScratch(minBytes) {
  if (minBytes <= MAX_REUSABLE_SCRATCH_BYTES) {
    if (!_reusableRowScratch || _reusableRowScratch.length < minBytes) {
      _reusableRowScratch = Buffer.allocUnsafe(minBytes);
    }
    return _reusableRowScratch.subarray(0, minBytes);
  }
  return Buffer.allocUnsafe(minBytes);
}

// PowerShell screenshots use non-interlaced 8-bit RGB/RGBA PNGs. Other
// encodings can still use the whole-image check. Bound the decompressed size
// independently of the capture's compressed-byte limit.
function windowPixels(bytes) {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE) ||
      bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  const channels = bytes[25] === 6 ? 4 : bytes[25] === 2 ? 3 : 0;
  if (!width || width > MAX_PNG_DECODE_WIDTH || !height || height > MAX_PNG_DECODE_HEIGHT || !channels || bytes[24] !== 8 ||
      bytes[26] || bytes[27] || bytes[28] || width * height > MAX_PNG_DECODE_PIXELS) return null;
  const chunks = [];
  for (let offset = 33; offset + 12 <= bytes.length;) {
    const next = offset + 12 + bytes.readUInt32BE(offset);
    if (next > bytes.length) return null;
    const kind = bytes.toString('ascii', offset + 4, offset + 8);
    if (kind === 'IEND') break;
    if (kind === 'IDAT') chunks.push(bytes.subarray(offset + 8, next - 4));
    offset = next;
  }
  if (chunks.length === 0) return null;
  const stride = width * channels, rowSize = stride + 1, maxOutputLength = rowSize * height;
  const idatInput = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
  chunks.length = 0;
  let rows;
  try { rows = inflateSync(idatInput, { maxOutputLength }); }
  catch { return null; }
  if (rows.length !== maxOutputLength) return null;
  for (let y = 0; y < height; y++) {
    const start = y * rowSize + 1, filter = rows[start - 1];
    if (filter === 0) continue;
    if (filter > 4) return null;
    if (filter === 1) {
      for (let x = channels; x < stride; x++) {
        const i = start + x;
        rows[i] = (rows[i] + rows[i - channels]) & 0xff;
      }
    } else if (filter === 2) {
      if (y > 0) {
        for (let x = 0; x < stride; x++) {
          const i = start + x;
          rows[i] = (rows[i] + rows[i - rowSize]) & 0xff;
        }
      }
    } else if (filter === 3) {
      for (let x = 0; x < stride; x++) {
        const i = start + x;
        const left = x >= channels ? rows[i - channels] : 0;
        const above = y ? rows[i - rowSize] : 0;
        rows[i] = (rows[i] + ((left + above) >> 1)) & 0xff;
      }
    } else {
      for (let x = 0; x < stride; x++) {
        const i = start + x;
        const left = x >= channels ? rows[i - channels] : 0;
        const above = y ? rows[i - rowSize] : 0;
        const diagonal = y && x >= channels ? rows[i - rowSize - channels] : 0;
        rows[i] = (rows[i] + paeth(left, above, diagonal)) & 0xff;
      }
    }
  }
  return { width, height, channels, rowSize, rows };
}

function regionDigest(pixels, { left, top, width, height }) {
  const hash = createHash('sha256');
  const row = acquireRowScratch(width * 4);
  for (let y = top; y < top + height; y++) {
    for (let x = 0, src = y * pixels.rowSize + left * pixels.channels + 1; x < row.length; x += 4, src += pixels.channels) {
      // System.Drawing reads the same pixels as 32-bit BGRA.
      row[x] = pixels.rows[src + 2];
      row[x + 1] = pixels.rows[src + 1];
      row[x + 2] = pixels.rows[src];
      row[x + 3] = pixels.channels === 4 ? pixels.rows[src + 3] : 255;
    }
    hash.update(row);
  }
  return hash.digest('hex');
}

function controlRegion(pixels, bounds, box) {
  const sx = pixels.width / bounds.width, sy = pixels.height / bounds.height;
  const left = Math.max(0, Math.floor((box.x - bounds.x - visualMargin) * sx));
  const top = Math.max(0, Math.floor((box.y - bounds.y - visualMargin) * sy));
  const right = Math.min(pixels.width, Math.ceil((box.x + box.width - bounds.x + visualMargin) * sx));
  const bottom = Math.min(pixels.height, Math.ceil((box.y + box.height - bounds.y + visualMargin) * sy));
  if (right <= left || bottom <= top) return null;
  const region = { left, top, width: right - left, height: bottom - top, imageWidth: pixels.width, imageHeight: pixels.height };
  return { ...region, digest: regionDigest(pixels, region) };
}

function classifyEdgeDensity(edgeDensity) {
  if (edgeDensity < 0.008) return 'empty';
  if (edgeDensity < 0.035) return 'sparse';
  if (edgeDensity < 0.09) return 'medium';
  return 'dense';
}

function pixelLumaAt(pixels, x, y) {
  const off = y * pixels.rowSize + 1 + x * pixels.channels;
  return (77 * pixels.rows[off] + 150 * pixels.rows[off + 1] + 29 * pixels.rows[off + 2]) >> 8;
}

// Built-in 5x7 monochrome bitmap font (MSB bit 4 = left, bit 0 = right) for
// zero-dependency offscreen PNG annotations (SoM [1]..[60], history ×1..×3, grid A1..D3).
const BITMAP_FONT_5X7 = Object.freeze({
  '0': [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
  '1': [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  '2': [0x0e, 0x11, 0x01, 0x06, 0x08, 0x10, 0x1f],
  '3': [0x1e, 0x01, 0x01, 0x0e, 0x01, 0x01, 0x1e],
  '4': [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
  '5': [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
  '6': [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e],
  '7': [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  '8': [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
  '9': [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
  A: [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  B: [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
  C: [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e],
  D: [0x1c, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1c],
  E: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f],
  F: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10],
  G: [0x0e, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0e],
  H: [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  I: [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
  J: [0x07, 0x02, 0x02, 0x02, 0x12, 0x12, 0x0c],
  K: [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
  L: [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
  M: [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11],
  N: [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
  O: [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  P: [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10],
  Q: [0x0e, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0d],
  R: [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11],
  S: [0x0f, 0x10, 0x10, 0x0e, 0x01, 0x01, 0x1e],
  T: [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  U: [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  V: [0x11, 0x11, 0x11, 0x11, 0x11, 0x0a, 0x04],
  W: [0x11, 0x11, 0x11, 0x15, 0x15, 0x1b, 0x11],
  X: [0x11, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x11],
  Y: [0x11, 0x11, 0x0a, 0x04, 0x04, 0x04, 0x04],
  Z: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f],
  '[': [0x0e, 0x08, 0x08, 0x08, 0x08, 0x08, 0x0e],
  ']': [0x0e, 0x02, 0x02, 0x02, 0x02, 0x02, 0x0e],
  '\u00d7': [0x00, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x00],
  x: [0x00, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x00],
  '+': [0x00, 0x04, 0x04, 0x1f, 0x04, 0x04, 0x00],
  '-': [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00],
  ':': [0x00, 0x04, 0x04, 0x00, 0x04, 0x04, 0x00],
  '.': [0x00, 0x00, 0x00, 0x00, 0x00, 0x0c, 0x0c],
  ' ': [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
});

function writePngChunkInto(out, offset, type, data) {
  const len = data ? data.length : 0;
  out.writeUInt32BE(len, offset);
  out.write(type, offset + 4, 'ascii');
  if (len > 0) data.copy(out, offset + 8);
  const crc = computeCrc32(out.subarray(offset + 4, offset + 8 + len));
  out.writeUInt32BE(crc, offset + 8 + len);
  return offset + 12 + len;
}

// Single-allocation PNG encoder using PNG Filter Type 1 (Sub) + zlib level 4 by default
// for substantially smaller grid/annotated PNG payloads with 100% lossless round-trip
// and zero extra full-frame copy when mutating internal scratch buffers.
export function encodePngFromPixels(pixels, { level = 4, filter = 1, mutate = false } = {}) {
  const { width, height, channels, rowSize, rows } = pixels;
  const stride = width * channels;
  const raw = mutate ? rows : Buffer.from(rows);
  if (filter === 1) {
    for (let y = 0; y < height; y++) {
      const rowStart = y * rowSize;
      raw[rowStart] = 1;
      const dataStart = rowStart + 1;
      for (let i = stride - 1; i >= channels; i--) {
        raw[dataStart + i] = (raw[dataStart + i] - raw[dataStart + i - channels]) & 0xff;
      }
    }
  } else {
    for (let y = 0; y < height; y++) {
      raw[y * rowSize] = 0;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = channels === 4 ? 6 : 2;
  const idat = deflateSync(raw, { level });
  const totalLen = PNG_SIGNATURE.length + (12 + 13) + (12 + idat.length) + 12;
  const out = Buffer.allocUnsafe(totalLen);
  let pos = 0;
  PNG_SIGNATURE.copy(out, pos);
  pos += PNG_SIGNATURE.length;
  pos = writePngChunkInto(out, pos, 'IHDR', ihdr);
  pos = writePngChunkInto(out, pos, 'IDAT', idat);
  writePngChunkInto(out, pos, 'IEND', null);
  return out;
}

function blendPixel(pixels, x, y, r, g, b, a = 255) {
  if (x < 0 || y < 0 || x >= pixels.width || y >= pixels.height || a <= 0) return;
  const off = y * pixels.rowSize + 1 + x * pixels.channels;
  if (a >= 255) {
    pixels.rows[off] = r;
    pixels.rows[off + 1] = g;
    pixels.rows[off + 2] = b;
    if (pixels.channels === 4) pixels.rows[off + 3] = 255;
    return;
  }
  const inv = 255 - a;
  pixels.rows[off] = (r * a + pixels.rows[off] * inv + 127) / 255 | 0;
  pixels.rows[off + 1] = (g * a + pixels.rows[off + 1] * inv + 127) / 255 | 0;
  pixels.rows[off + 2] = (b * a + pixels.rows[off + 2] * inv + 127) / 255 | 0;
  if (pixels.channels === 4) {
    const dstA = pixels.rows[off + 3];
    pixels.rows[off + 3] = Math.min(255, a + ((dstA * inv + 127) / 255 | 0));
  }
}

function fillRect(pixels, x, y, w, h, r, g, b, a = 255) {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(pixels.width, Math.ceil(x + w));
  const y1 = Math.min(pixels.height, Math.ceil(y + h));
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      blendPixel(pixels, px, py, r, g, b, a);
    }
  }
}

function strokeRect(pixels, x, y, w, h, thickness, r, g, b, a = 255) {
  const x0 = Math.round(x);
  const y0 = Math.round(y);
  const rw = Math.max(1, Math.round(w));
  const rh = Math.max(1, Math.round(h));
  const t = Math.max(1, Math.round(thickness));
  fillRect(pixels, x0, y0, rw, Math.min(t, rh), r, g, b, a);
  if (rh > t) fillRect(pixels, x0, y0 + rh - t, rw, Math.min(t, rh), r, g, b, a);
  if (rh > 2 * t) {
    fillRect(pixels, x0, y0 + t, Math.min(t, rw), rh - 2 * t, r, g, b, a);
    if (rw > t) fillRect(pixels, x0 + rw - t, y0 + t, Math.min(t, rw), rh - 2 * t, r, g, b, a);
  }
}

function drawLine(pixels, x0, y0, x1, y1, thickness, r, g, b, a = 255) {
  let ix0 = Math.round(x0);
  let iy0 = Math.round(y0);
  const ix1 = Math.round(x1);
  const iy1 = Math.round(y1);
  const dx = Math.abs(ix1 - ix0);
  const dy = Math.abs(iy1 - iy0);
  const sx = ix0 < ix1 ? 1 : -1;
  const sy = iy0 < iy1 ? 1 : -1;
  let err = dx - dy;
  const rad = Math.max(0, Math.floor((thickness - 1) / 2));
  const extra = thickness > 1 && thickness % 2 === 0 ? 1 : 0;
  for (;;) {
    if (rad === 0 && extra === 0) {
      blendPixel(pixels, ix0, iy0, r, g, b, a);
    } else {
      fillRect(pixels, ix0 - rad, iy0 - rad, 2 * rad + 1 + extra, 2 * rad + 1 + extra, r, g, b, a);
    }
    if (ix0 === ix1 && iy0 === iy1) break;
    const e2 = 2 * err;
    if (e2 > -dy) { err -= dy; ix0 += sx; }
    if (e2 < dx) { err += dx; iy0 += sy; }
  }
}

function drawCircle(pixels, cx, cy, radius, thickness, r, g, b, a = 255) {
  const icx = Math.round(cx);
  const icy = Math.round(cy);
  const outer = radius + thickness / 2;
  const inner = Math.max(0, radius - thickness / 2);
  const outer2 = outer * outer;
  const inner2 = inner * inner;
  const span = Math.ceil(outer);
  for (let dy = -span; dy <= span; dy++) {
    for (let dx = -span; dx <= span; dx++) {
      const d2 = dx * dx + dy * dy;
      if (d2 <= outer2 && d2 >= inner2) {
        blendPixel(pixels, icx + dx, icy + dy, r, g, b, a);
      }
    }
  }
}

function measureText5x7(text, scale = 1) {
  const s = Math.max(1, Math.round(scale));
  const len = String(text ?? '').length;
  return {
    width: len > 0 ? len * 6 * s - s : 0,
    height: 7 * s,
  };
}

function drawText5x7(pixels, text, x, y, scale, r, g, b, a = 255) {
  const s = Math.max(1, Math.round(scale));
  const str = String(text ?? '');
  let cursorX = Math.round(x);
  const startY = Math.round(y);
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    const glyph = BITMAP_FONT_5X7[ch] ?? BITMAP_FONT_5X7[ch.toUpperCase()] ?? BITMAP_FONT_5X7[' '];
    for (let row = 0; row < 7; row++) {
      const bits = glyph[row];
      if (!bits) continue;
      for (let col = 0; col < 5; col++) {
        if ((bits & (1 << (4 - col))) !== 0) {
          if (s === 1) {
            blendPixel(pixels, cursorX + col, startY + row, r, g, b, a);
          } else {
            fillRect(pixels, cursorX + col * s, startY + row * s, s, s, r, g, b, a);
          }
        }
      }
    }
    cursorX += 6 * s;
  }
}

function isPasswordLikeBox(box) {
  if (!box || typeof box !== 'object') return false;
  if (box.isPassword === true || box.password === true || box.sensitive === true) return true;
  const kind = String(box.type ?? box.inputType ?? '').trim().toLowerCase();
  return kind === 'password';
}

function extractBoxFields(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const x = obj.x ?? obj.left;
  const y = obj.y ?? obj.top;
  const width = obj.width;
  const height = obj.height;
  if ([x, y, width, height].every(Number.isFinite) && width > 0 && height > 0) {
    return { x: Number(x), y: Number(y), width: Number(width), height: Number(height) };
  }
  return null;
}

function extractRawBox(entry) {
  if (!entry || typeof entry !== 'object') return null;
  return extractBoxFields(entry.boundingBox)
    ?? extractBoxFields(entry.bounds)
    ?? extractBoxFields(entry);
}

function extractSomTagNumber(entry, fallbackNum) {
  const parsePositiveInt = raw => {
    if (typeof raw === 'number') {
      return Number.isInteger(raw) && raw >= 1 && raw <= MAX_SOM_BOXES ? raw : null;
    }
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (/^\d+$/.test(trimmed)) {
        const parsed = Number(trimmed);
        if (Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_SOM_BOXES) return parsed;
      }
    }
    return null;
  };
  return parsePositiveInt(entry?.somId)
    ?? parsePositiveInt(entry?.index)
    ?? parsePositiveInt(entry?.id)
    ?? fallbackNum;
}

function rectsIntersect(a, b) {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

function rectOverlapArea(a, b) {
  const ox = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  if (ox <= 0) return 0;
  const oy = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return oy > 0 ? ox * oy : 0;
}

function tagCoversCenter(tx, ty, tw, th, cx, cy) {
  return cx >= tx - 1 && cx <= tx + tw + 1 && cy >= ty - 1 && cy <= ty + th + 1;
}

function placeNonOccludingTag2D(box, tw, th, imgW, imgH, placedTags, allBoxes, pwdRects, staggerBelow) {
  const { bx, by, bw, bh, cx, cy } = box;
  const fits = (tx, ty) => tx >= 0 && ty >= 0 && tx + tw <= imgW && ty + th <= imgH;

  // Dense horizontal toolbars alternate top/bottom preference to double horizontal tag pitch.
  const topCandidates = [
    [bx, by - th - 1],
    [bx + bw - tw, by - th - 1],
    [cx - tw / 2, by - th - 1],
  ];
  const bottomCandidates = [
    [bx, by + bh + 1],
    [bx + bw - tw, by + bh + 1],
    [cx - tw / 2, by + bh + 1],
  ];
  const sideCandidates = [
    [bx - tw - 1, by],
    [bx + bw + 1, by],
    [bx - tw - 1, by + bh - th],
    [bx + bw + 1, by + bh - th],
    [bx + 1, by + 1],
    [bx + bw - tw - 1, by + bh - th - 1],
  ];
  const primaryCandidates = staggerBelow
    ? [...bottomCandidates, ...topCandidates, ...sideCandidates]
    : [...topCandidates, ...bottomCandidates, ...sideCandidates];

  const stepY = Math.max(th + 2, 12);
  const stepX = Math.max(Math.ceil(tw / 2) + 2, 10);
  const outerCandidates = [
    [bx, by - th - 1 - stepY],
    [bx, by + bh + 1 + stepY],
    [bx - stepX, by - th - 1],
    [bx + stepX, by - th - 1],
    [bx - stepX, by + bh + 1],
    [bx + stepX, by + bh + 1],
    [bx - tw - 1 - stepX, by],
    [bx + bw + 1 + stepX, by],
  ];

  const evalPos = (rx, ry, orderPenalty) => {
    if (!fits(rx, ry)) return null;
    if (tagCoversCenter(rx, ry, tw, th, cx, cy)) return null;
    const rect = { x: rx, y: ry, width: tw, height: th };
    for (let i = 0; i < pwdRects.length; i++) {
      if (rectsIntersect(rect, pwdRects[i])) return null;
    }

    let cost = orderPenalty;
    for (let i = 0; i < placedTags.length; i++) {
      const area = rectOverlapArea(rect, placedTags[i]);
      if (area > 0) cost += 1200 + area * 3;
    }
    for (let i = 0; i < allBoxes.length; i++) {
      const other = allBoxes[i];
      if (other === box) continue;
      if (tagCoversCenter(rx, ry, tw, th, other.cx, other.cy)) {
        cost += 5000;
      } else {
        const otherRect = { x: other.bx, y: other.by, width: other.bw, height: other.bh };
        if (rectsIntersect(rect, otherRect)) cost += 40;
      }
    }
    const anchorDx = Math.max(0, bx - (rx + tw), rx - (bx + bw));
    const anchorDy = Math.max(0, by - (ry + th), ry - (by + bh));
    cost += (anchorDx + anchorDy) * 2;
    return { x: rx, y: ry, cost, dist: anchorDx + anchorDy };
  };

  let best = null;
  for (let i = 0; i < primaryCandidates.length; i++) {
    const rx = Math.round(primaryCandidates[i][0]);
    const ry = Math.round(primaryCandidates[i][1]);
    const cand = evalPos(rx, ry, i * 0.5);
    if (!cand) continue;
    if (!best || cand.cost < best.cost) {
      best = cand;
      // Fast exit when a top-preference spot has zero collisions.
      if (cand.cost <= i * 0.5 + 2) return best;
    }
  }

  // Only explore displaced outer rings when all adjacent spots collided with another tag/center.
  if (!best || best.cost >= 1000) {
    for (let i = 0; i < outerCandidates.length; i++) {
      const rx = Math.round(outerCandidates[i][0]);
      const ry = Math.round(outerCandidates[i][1]);
      const cand = evalPos(rx, ry, 20 + i);
      if (cand && (!best || cand.cost < best.cost)) best = cand;
    }
  }
  if (best) return best;

  const clampX = (v) => Math.max(0, Math.min(Math.max(0, imgW - tw), Math.round(v)));
  const clampY = (v) => Math.max(0, Math.min(Math.max(0, imgH - th), Math.round(v)));
  const fallbacks = [
    [clampX(bx + bw + 2), clampY(by)],
    [clampX(bx), clampY(by + bh + 2)],
    [clampX(bx - tw - 2), clampY(by)],
    [clampX(bx), clampY(by - th - 2)],
  ];
  for (const [tx, ty] of fallbacks) {
    if (!tagCoversCenter(tx, ty, tw, th, cx, cy)) return { x: tx, y: ty, cost: 9999, dist: 0 };
  }
  return { x: clampX(bx), y: clampY(by), cost: 9999, dist: 0 };
}

function subtractIntervals(start, end, blocked) {
  if (start >= end) return [];
  if (!blocked || blocked.length === 0) return [[start, end]];
  const sorted = blocked
    .map(([a, b]) => [Math.max(start, a), Math.min(end, b)])
    .filter(([a, b]) => a < b)
    .sort((u, v) => u[0] - v[0]);
  if (sorted.length === 0) return [[start, end]];
  const out = [];
  let cur = start;
  for (const [a, b] of sorted) {
    if (a > cur) out.push([cur, a]);
    if (b > cur) cur = b;
  }
  if (cur < end) out.push([cur, end]);
  return out;
}

function drawClippedVLine(pixels, ix, r, g, b, a, excludedRects) {
  if (ix < 0 || ix >= pixels.width || pixels.height <= 0) return;
  const blocked = [];
  for (let i = 0; i < excludedRects.length; i++) {
    const rect = excludedRects[i];
    if (ix >= rect.x && ix < rect.x + rect.width) {
      blocked.push([rect.y, rect.y + rect.height]);
    }
  }
  const segs = subtractIntervals(0, pixels.height, blocked);
  for (let s = 0; s < segs.length; s++) {
    const [y0, y1] = segs[s];
    for (let py = y0; py < y1; py++) {
      blendPixel(pixels, ix, py, r, g, b, a);
    }
  }
}

function drawClippedHLine(pixels, iy, r, g, b, a, excludedRects) {
  if (iy < 0 || iy >= pixels.height || pixels.width <= 0) return;
  const blocked = [];
  for (let i = 0; i < excludedRects.length; i++) {
    const rect = excludedRects[i];
    if (iy >= rect.y && iy < rect.y + rect.height) {
      blocked.push([rect.x, rect.x + rect.width]);
    }
  }
  const segs = subtractIntervals(0, pixels.width, blocked);
  for (let s = 0; s < segs.length; s++) {
    const [x0, x1] = segs[s];
    for (let px = x0; px < x1; px++) {
      blendPixel(pixels, px, iy, r, g, b, a);
    }
  }
}

// Pure-JS offscreen PNG annotator (zero external deps, zero page JS injection).
// Draws optional screen grid ("3x3" / "4x3" / "coords" pixel coordinate ruler),
// Set-of-Mark corner badges [1]..[60] with thin non-occluding borders (never covering
// element center, skipping password rects and privacy curtain, 2D tag collision avoidance),
// and up to 3 red history crosshair markers (×1..×3). Supports origin {x,y} (including
// negative multi-monitor), anisotropic scaleX/scaleY, imageScale/cssScale, and
// .boundingBox/.bounds/top-level boxes.
export function annotatePngBuffer(pngBuffer, options = {}) {
  const bytes = Buffer.isBuffer(pngBuffer) ? pngBuffer : (pngBuffer instanceof Uint8Array ? Buffer.from(pngBuffer) : null);
  if (!bytes || bytes.length < 33) {
    throw new Error('WCU_PNG_INVALID: annotatePngBuffer requires a valid PNG Buffer.');
  }
  const pixels = windowPixels(bytes);
  if (!pixels) {
    throw new Error('WCU_PNG_UNSUPPORTED: annotatePngBuffer supports non-interlaced 8-bit RGB/RGBA PNG buffers.');
  }

  const origin = resolveOrigin(options);
  const originX = origin.x;
  const originY = origin.y;
  const scale = resolveFrameScale(options) ?? { sx: 1, sy: 1 };
  const privacyCurtain = options?.privacyCurtain === true;

  // Always collect password rects before any overlay so coords grid & SoM never paint over them.
  const pwdRects = [];
  if (Array.isArray(options?.passwordRects)) {
    for (const pr of options.passwordRects) {
      const b = extractRawBox(pr);
      if (b) pwdRects.push(b);
    }
  }
  if (Array.isArray(options?.somBoxes)) {
    for (const entry of options.somBoxes) {
      if (isPasswordLikeBox(entry)) {
        const b = extractRawBox(entry);
        if (b) pwdRects.push(b);
      }
    }
  }
  const projectedPwdRects = [];
  for (const pr of pwdRects) {
    const px0 = Math.floor((pr.x - originX) * scale.sx);
    const py0 = Math.floor((pr.y - originY) * scale.sy);
    const px1 = Math.ceil((pr.x + pr.width - originX) * scale.sx);
    const py1 = Math.ceil((pr.y + pr.height - originY) * scale.sy);
    if (px1 > 0 && py1 > 0 && px0 < pixels.width && py0 < pixels.height && px1 > px0 && py1 > py0) {
      const x = Math.max(0, px0);
      const y = Math.max(0, py0);
      projectedPwdRects.push({
        x,
        y,
        width: Math.min(pixels.width, px1) - x,
        height: Math.min(pixels.height, py1) - y,
      });
    }
  }

  // 1. Optional Grid Overlay ("3x3" -> A1..C3, "4x3" -> A1..D3, "coords" -> pixel coordinate ruler)
  const rawGrid = options?.grid == null ? 'none' : String(options.grid).trim().toLowerCase();
  if (rawGrid === '3x3' || rawGrid === '4x3') {
    const cols = rawGrid === '3x3' ? 3 : 4;
    const rows = 3;
    for (let c = 1; c < cols; c++) {
      const gx = Math.floor((c * pixels.width) / cols);
      drawLine(pixels, gx, 0, gx, pixels.height - 1, 1, 0, 120, 212, 130);
      if (gx + 1 < pixels.width) drawLine(pixels, gx + 1, 0, gx + 1, pixels.height - 1, 1, 255, 255, 255, 70);
    }
    for (let r = 1; r < rows; r++) {
      const gy = Math.floor((r * pixels.height) / rows);
      drawLine(pixels, 0, gy, pixels.width - 1, gy, 1, 0, 120, 212, 130);
      if (gy + 1 < pixels.height) drawLine(pixels, 0, gy + 1, pixels.width - 1, gy + 1, 1, 255, 255, 255, 70);
    }
    for (let r = 0; r < rows; r++) {
      const cy = Math.floor((r * pixels.height) / rows);
      for (let c = 0; c < cols; c++) {
        const cx = Math.floor((c * pixels.width) / cols);
        const label = `${String.fromCharCode(65 + c)}${r + 1}`;
        const m = measureText5x7(label, 1);
        const padX = 3;
        const padY = 2;
        fillRect(pixels, cx + 3, cy + 3, m.width + padX * 2, m.height + padY * 2, 17, 24, 39, 165);
        drawText5x7(pixels, label, cx + 3 + padX, cy + 3 + padY, 1, 255, 255, 255, 235);
      }
    }
  } else if (rawGrid === 'coords') {
    const { gridStep, gridMajorStep, gridLabels } = resolveCoordGridOptions(
      options,
      pixels.width,
      pixels.height,
      scale.sx,
      scale.sy,
    );
    const screenLeft = originX;
    const screenTop = originY;
    const screenRight = originX + Math.ceil(pixels.width / scale.sx);
    const screenBottom = originY + Math.ceil(pixels.height / scale.sy);
    const maxIters = COORD_GRID_MAX_LINES_PER_AXIS + 4;

    const MINOR_R = 0;
    const MINOR_G = 195;
    const MINOR_B = 230;
    const MINOR_A = 70;
    const MAJOR_R = 0;
    const MAJOR_G = 195;
    const MAJOR_B = 230;
    const MAJOR_A = 160;

    const drawnMajorX = new Set();
    const drawnMajorY = new Set();
    const majorXEntries = [];
    const majorYEntries = [];

    let sxMajor = Math.ceil(screenLeft / gridMajorStep) * gridMajorStep;
    if (sxMajor === 0) sxMajor = 0;
    for (let it = 0; sxMajor <= screenRight && it < maxIters; sxMajor += gridMajorStep, it++) {
      const val = sxMajor === 0 ? 0 : sxMajor;
      const ix = Math.round((val - originX) * scale.sx);
      if (ix >= 0 && ix < pixels.width && !drawnMajorX.has(ix)) {
        drawnMajorX.add(ix);
        majorXEntries.push({ coord: val, pos: ix });
      }
    }

    let syMajor = Math.ceil(screenTop / gridMajorStep) * gridMajorStep;
    if (syMajor === 0) syMajor = 0;
    for (let it = 0; syMajor <= screenBottom && it < maxIters; syMajor += gridMajorStep, it++) {
      const val = syMajor === 0 ? 0 : syMajor;
      const iy = Math.round((val - originY) * scale.sy);
      if (iy >= 0 && iy < pixels.height && !drawnMajorY.has(iy)) {
        drawnMajorY.add(iy);
        majorYEntries.push({ coord: val, pos: iy });
      }
    }

    // Pass 1: semi-transparent minor lines (skipping columns/rows occupied by major lines)
    const drawnMinorX = new Set();
    let sxMinor = Math.ceil(screenLeft / gridStep) * gridStep;
    if (sxMinor === 0) sxMinor = 0;
    for (let it = 0; sxMinor <= screenRight && it < maxIters; sxMinor += gridStep, it++) {
      const val = sxMinor === 0 ? 0 : sxMinor;
      if (val % gridMajorStep === 0) continue;
      const ix = Math.round((val - originX) * scale.sx);
      if (ix >= 0 && ix < pixels.width && !drawnMajorX.has(ix) && !drawnMinorX.has(ix)) {
        drawnMinorX.add(ix);
        drawClippedVLine(pixels, ix, MINOR_R, MINOR_G, MINOR_B, MINOR_A, projectedPwdRects);
      }
    }

    const drawnMinorY = new Set();
    let syMinor = Math.ceil(screenTop / gridStep) * gridStep;
    if (syMinor === 0) syMinor = 0;
    for (let it = 0; syMinor <= screenBottom && it < maxIters; syMinor += gridStep, it++) {
      const val = syMinor === 0 ? 0 : syMinor;
      if (val % gridMajorStep === 0) continue;
      const iy = Math.round((val - originY) * scale.sy);
      if (iy >= 0 && iy < pixels.height && !drawnMajorY.has(iy) && !drawnMinorY.has(iy)) {
        drawnMinorY.add(iy);
        drawClippedHLine(pixels, iy, MINOR_R, MINOR_G, MINOR_B, MINOR_A, projectedPwdRects);
      }
    }

    // Pass 2: semi-transparent higher-contrast major lines
    for (let i = 0; i < majorXEntries.length; i++) {
      drawClippedVLine(pixels, majorXEntries[i].pos, MAJOR_R, MAJOR_G, MAJOR_B, MAJOR_A, projectedPwdRects);
    }
    for (let i = 0; i < majorYEntries.length; i++) {
      drawClippedHLine(pixels, majorYEntries[i].pos, MAJOR_R, MAJOR_G, MAJOR_B, MAJOR_A, projectedPwdRects);
    }

    // Pass 3: high-contrast coordinate labels on major lines (optional via gridLabels)
    if (gridLabels) {
      const majorPxX = gridMajorStep * scale.sx;
      const majorPxY = gridMajorStep * scale.sy;
      const fontScale = (pixels.width >= 900 && pixels.height >= 600 && majorPxX >= 72 && majorPxY >= 36) ? 2 : 1;
      const padX = fontScale === 2 ? 3 : 2;
      const padY = fontScale === 2 ? 2 : 1;
      const placedLabels = [];
      const canPlaceLabel = (rect) => {
        if (rect.x < 0 || rect.y < 0 || rect.x + rect.width > pixels.width || rect.y + rect.height > pixels.height) {
          return false;
        }
        for (let i = 0; i < projectedPwdRects.length; i++) {
          if (rectsIntersect(rect, projectedPwdRects[i])) return false;
        }
        for (let i = 0; i < placedLabels.length; i++) {
          if (rectsIntersect(rect, placedLabels[i])) return false;
        }
        return true;
      };
      const paintLabel = (label, rect) => {
        placedLabels.push(rect);
        fillRect(pixels, rect.x, rect.y, rect.width, rect.height, 15, 23, 42, 185);
        drawText5x7(pixels, label, rect.x + padX, rect.y + padY, fontScale, 255, 245, 110, 245);
      };

      for (let i = 0; i < majorXEntries.length; i++) {
        const entry = majorXEntries[i];
        const label = String(entry.coord);
        const m = measureText5x7(label, fontScale);
        const lw = m.width + padX * 2;
        const lh = m.height + padY * 2;
        const cands = [
          { x: entry.pos + 3, y: 2, width: lw, height: lh },
          { x: entry.pos - lw - 2, y: 2, width: lw, height: lh },
          { x: entry.pos + 3, y: pixels.height - lh - 2, width: lw, height: lh },
          { x: entry.pos - lw - 2, y: pixels.height - lh - 2, width: lw, height: lh },
        ];
        for (let c = 0; c < cands.length; c++) {
          if (canPlaceLabel(cands[c])) {
            paintLabel(label, cands[c]);
            break;
          }
        }
      }

      for (let i = 0; i < majorYEntries.length; i++) {
        const entry = majorYEntries[i];
        const label = String(entry.coord);
        const m = measureText5x7(label, fontScale);
        const lw = m.width + padX * 2;
        const lh = m.height + padY * 2;
        const cands = [
          { x: 2, y: entry.pos + 3, width: lw, height: lh },
          { x: 2, y: entry.pos - lh - 2, width: lw, height: lh },
          { x: pixels.width - lw - 2, y: entry.pos + 3, width: lw, height: lh },
          { x: pixels.width - lw - 2, y: entry.pos - lh - 2, width: lw, height: lh },
        ];
        for (let c = 0; c < cands.length; c++) {
          if (canPlaceLabel(cands[c])) {
            paintLabel(label, cands[c]);
            break;
          }
        }
      }
    }
  }

  // 2. Optional Set-of-Mark Overlay ([1]..[60], capped at 60, skipping password rects & privacy curtain)
  const rawSom = !privacyCurtain && Array.isArray(options?.somBoxes) ? options.somBoxes : [];
  if (rawSom.length > 0) {

    const projectedBoxes = [];
    for (const entry of rawSom) {
      if (projectedBoxes.length >= MAX_SOM_BOXES) break;
      const rawBox = extractRawBox(entry);
      if (!rawBox) continue;
      if (isPasswordLikeBox(entry)) continue;
      if (pwdRects.some((pr) => rectsIntersect(rawBox, pr))) continue;

      const bx = Math.round((rawBox.x - originX) * scale.sx);
      const by = Math.round((rawBox.y - originY) * scale.sy);
      const bw = Math.max(1, Math.round(rawBox.width * scale.sx));
      const bh = Math.max(1, Math.round(rawBox.height * scale.sy));
      if (bx + bw <= 0 || by + bh <= 0 || bx >= pixels.width || by >= pixels.height) continue;

      const drawnIndex = projectedBoxes.length + 1;
      const tagNum = extractSomTagNumber(entry, drawnIndex);
      const visX0 = Math.max(0, bx);
      const visY0 = Math.max(0, by);
      const visX1 = Math.min(pixels.width, bx + bw);
      const visY1 = Math.min(pixels.height, by + bh);
      projectedBoxes.push({
        bx,
        by,
        bw,
        bh,
        cx: visX0 + (visX1 - visX0) / 2,
        cy: visY0 + (visY1 - visY0) / 2,
        tagText: `[${tagNum}]`,
      });
    }

    // Pass 2a: draw thin 2px high-contrast perimeters first so labels always stay readable on top.
    for (let i = 0; i < projectedBoxes.length; i++) {
      const box = projectedBoxes[i];
      strokeRect(pixels, box.bx, box.by, box.bw, box.bh, 2, 255, 109, 0, 235);
    }

    // Pass 2b: lightweight 2D collision-avoiding badge placement (staggers dense horizontal toolbars).
    const placedTags = [];
    const padX = 2;
    const padY = 2;
    for (let i = 0; i < projectedBoxes.length; i++) {
      const box = projectedBoxes[i];
      const m = measureText5x7(box.tagText, 1);
      const tagW = m.width + padX * 2;
      const tagH = m.height + padY * 2;

      let denseRowPeerCount = 0;
      for (let j = 0; j < i; j++) {
        const prev = projectedBoxes[j];
        const minH = Math.max(8, Math.min(box.bh, prev.bh));
        if (Math.abs(box.cy - prev.cy) < minH * 0.65 && Math.abs(box.bx - prev.bx) < Math.max(tagW + 4, prev.bw + 6)) {
          denseRowPeerCount++;
        }
      }
      const staggerBelow = denseRowPeerCount > 0 && (denseRowPeerCount % 2 === 1);
      const pos = placeNonOccludingTag2D(
        box,
        tagW,
        tagH,
        pixels.width,
        pixels.height,
        placedTags,
        projectedBoxes,
        projectedPwdRects,
        staggerBelow,
      );
      placedTags.push({ x: pos.x, y: pos.y, width: tagW, height: tagH });
      fillRect(pixels, pos.x, pos.y, tagW, tagH, 17, 24, 39, 242);
      strokeRect(pixels, pos.x, pos.y, tagW, tagH, 1, 255, 109, 0, 242);
      drawText5x7(pixels, box.tagText, pos.x + padX, pos.y + padY, 1, 255, 255, 255, 255);
    }
  }

  // 3. Optional RegionFocus History Overlay (up to 3 recent failed clicks: red crosshair ×1..×3)
  const rawHistory = Array.isArray(options?.historyPoints) ? options.historyPoints.slice(0, MAX_HISTORY_POINTS) : [];
  for (let i = 0; i < rawHistory.length; i++) {
    const pt = rawHistory[i];
    if (!validOrigin(pt)) continue;
    const px = Math.round((pt.x - originX) * scale.sx);
    const py = Math.round((pt.y - originY) * scale.sy);
    if (px < 0 || py < 0 || px >= pixels.width || py >= pixels.height) continue;

    // White halo for contrast on dark themes, followed by crisp red crosshair & ring
    drawCircle(pixels, px, py, 9, 3, 255, 255, 255, 215);
    drawLine(pixels, px - 12, py, px + 12, py, 3, 255, 255, 255, 215);
    drawLine(pixels, px, py - 12, px, py + 12, 3, 255, 255, 255, 215);

    drawCircle(pixels, px, py, 9, 2, 220, 38, 38, 250);
    drawLine(pixels, px - 11, py, px + 11, py, 2, 220, 38, 38, 250);
    drawLine(pixels, px, py - 11, px, py + 11, 2, 220, 38, 38, 250);

    const label = `\u00d7${i + 1}`;
    const m = measureText5x7(label, 1);
    const padX = 2;
    const padY = 2;
    const lw = m.width + padX * 2;
    const lh = m.height + padY * 2;
    const lx = Math.max(0, Math.min(Math.max(0, pixels.width - lw), px + 11));
    const ly = Math.max(0, Math.min(Math.max(0, pixels.height - lh), py - lh - 2));
    fillRect(pixels, lx, ly, lw, lh, 220, 38, 38, 242);
    strokeRect(pixels, lx, ly, lw, lh, 1, 255, 255, 255, 235);
    drawText5x7(pixels, label, lx + padX, ly + padY, 1, 255, 255, 255, 255);
  }

  return encodePngFromPixels(pixels, { mutate: true });
}

// ============================================================================
// Shared Pure-JS 64-bit Perceptual PNG dHash & Hamming Distance (CDP/BiDi/Desktop)
// ============================================================================

export function computePngDHash(pngBuffer) {
  const buf = Buffer.isBuffer(pngBuffer)
    ? pngBuffer
    : (pngBuffer instanceof Uint8Array ? Buffer.from(pngBuffer) : Buffer.from(pngBuffer ?? ''));
  const fallbackDHash = () => {
    if (!buf.length) return '0000000000000000';
    let bits = 0n;
    const samples = new Uint8Array(72);
    for (let i = 0; i < 72; i++) {
      samples[i] = buf[Math.min(buf.length - 1, Math.floor((i * buf.length) / 72))];
    }
    for (let y = 0; y < 8; y++) {
      const rowOff = y * 9;
      for (let x = 0; x < 8; x++) {
        bits = (bits << 1n) | (samples[rowOff + x] > samples[rowOff + x + 1] ? 1n : 0n);
      }
    }
    return bits.toString(16).padStart(16, '0');
  };

  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return fallbackDHash();
  let width = 0, height = 0, bitDepth = 0, colorType = -1, interlace = 0;
  const idatParts = [];
  let off = 8;
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) break;
    if (type === 'IHDR' && len >= 13) {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
      interlace = buf[dataStart + 12];
    } else if (type === 'IDAT') {
      idatParts.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    off = dataEnd + 4;
  }

  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 ? 1 : 0;
  if (!width || !height || bitDepth !== 8 || interlace !== 0 || !bpp || !idatParts.length || width * height > 20_000_000) {
    return fallbackDHash();
  }

  const stride = width * bpp;
  const rowBytes = stride + 1;
  const maxOutputLength = rowBytes * height;
  const idatInput = idatParts.length === 1 ? idatParts[0] : Buffer.concat(idatParts);
  idatParts.length = 0;
  let raw;
  try {
    raw = inflateSync(idatInput, { maxOutputLength });
  } catch {
    return fallbackDHash();
  }
  if (raw.length < maxOutputLength) return fallbackDHash();

  const sampleRows = new Int32Array(8);
  for (let by = 0; by < 8; by++) {
    sampleRows[by] = Math.min(height - 1, Math.floor(((by + 0.5) * height) / 8));
  }
  const maxRow = sampleRows[7];
  const scratch = acquireRowScratch(stride * 2);
  const prevRow = scratch.subarray(0, stride);
  const curRow = scratch.subarray(stride, stride * 2);
  prevRow.fill(0);
  const grid = new Float64Array(72);
  let nextBand = 0;

  for (let y = 0; y <= maxRow; y++) {
    const srcOff = y * rowBytes;
    const filter = raw[srcOff];
    const pOff = srcOff + 1;
    if (filter === 0) {
      curRow.set(raw.subarray(pOff, pOff + stride));
    } else if (filter === 1) {
      for (let i = 0; i < stride; i++) {
        curRow[i] = (raw[pOff + i] + (i >= bpp ? curRow[i - bpp] : 0)) & 0xff;
      }
    } else if (filter === 2) {
      for (let i = 0; i < stride; i++) {
        curRow[i] = (raw[pOff + i] + prevRow[i]) & 0xff;
      }
    } else if (filter === 3) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? curRow[i - bpp] : 0;
        const b = prevRow[i];
        curRow[i] = (raw[pOff + i] + ((a + b) >> 1)) & 0xff;
      }
    } else if (filter === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? curRow[i - bpp] : 0;
        const b = prevRow[i];
        const c = i >= bpp ? prevRow[i - bpp] : 0;
        curRow[i] = (raw[pOff + i] + paeth(a, b, c)) & 0xff;
      }
    } else {
      return fallbackDHash();
    }

    while (nextBand < 8 && sampleRows[nextBand] === y) {
      const rowBase = nextBand * 9;
      for (let bx = 0; bx < 9; bx++) {
        const x0 = Math.floor((bx * width) / 9);
        const x1 = Math.max(x0 + 1, Math.floor(((bx + 1) * width) / 9));
        let sum = 0;
        const step = Math.max(1, Math.floor((x1 - x0) / 16));
        let count = 0;
        for (let x = x0; x < x1; x += step) {
          const px = x * bpp;
          const lum = bpp >= 3
            ? (77 * curRow[px] + 150 * curRow[px + 1] + 29 * curRow[px + 2]) >> 8
            : curRow[px];
          sum += lum;
          count++;
        }
        grid[rowBase + bx] = count ? sum / count : 0;
      }
      nextBand++;
    }
    prevRow.set(curRow);
  }

  let bits = 0n;
  for (let by = 0; by < 8; by++) {
    const rowBase = by * 9;
    for (let bx = 0; bx < 8; bx++) {
      bits = (bits << 1n) | (grid[rowBase + bx] > grid[rowBase + bx + 1] ? 1n : 0n);
    }
  }
  return bits.toString(16).padStart(16, '0');
}

function normalizeDHashHex(input) {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim().toLowerCase();
  if (/^[0-9a-f]{16}$/.test(trimmed)) return trimmed;
  const prefixed = /^dhash64:([0-9a-f]{16})(?::[0-9a-f]+)?$/.exec(trimmed);
  return prefixed ? prefixed[1] : null;
}

const NIBBLE_POPCOUNT = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4];

export function hammingDistanceHex(hexA, hexB) {
  const a = normalizeDHashHex(hexA);
  const b = normalizeDHashHex(hexB);
  if (!a || !b) return 64;
  if (a === b) return 0;
  let dist = 0;
  for (let i = 0; i < 16; i++) {
    const x = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    dist += NIBBLE_POPCOUNT[x];
  }
  return dist;
}

// ============================================================================
// AGMem Action-Grounded Local ROI Micro-Crop Comparison (Zero Dependencies)
// ============================================================================

function renderRoiSideBySidePng(beforePix, afterPix, roi, localTarget, {
  panelW,
  panelH,
  drawCrosshair = true,
  deflateLevel = 6,
}) {
  const dividerW = 4;
  const outW = panelW * 2 + dividerW;
  const outH = panelH;
  const channels = 3; // 24-bit RGB keeps micro-crop compact (<18 KB)
  const rowSize = outW * channels + 1;
  const rows = Buffer.allocUnsafe(rowSize * outH);
  const canvas = { width: outW, height: outH, channels, rowSize, rows };

  const copyPanel = (srcPix, dstXOffset) => {
    for (let dy = 0; dy < panelH; dy++) {
      const sy = Math.min(srcPix.height - 1, roi.y + Math.floor((dy * roi.height) / panelH));
      const dstRowStart = dy * rowSize + 1 + dstXOffset * channels;
      const srcRowStart = sy * srcPix.rowSize + 1;
      for (let dx = 0; dx < panelW; dx++) {
        const sx = Math.min(srcPix.width - 1, roi.x + Math.floor((dx * roi.width) / panelW));
        const sOff = srcRowStart + sx * srcPix.channels;
        const dOff = dstRowStart + dx * channels;
        rows[dOff] = srcPix.rows[sOff];
        rows[dOff + 1] = srcPix.rows[sOff + 1];
        rows[dOff + 2] = srcPix.rows[sOff + 2];
      }
    }
  };

  copyPanel(beforePix, 0);
  copyPanel(afterPix, panelW + dividerW);

  // High-contrast vertical separator between Before and After panels
  fillRect(canvas, panelW, 0, dividerW, outH, 30, 41, 59, 255);
  fillRect(canvas, panelW + 1, 0, 2, outH, 255, 109, 0, 255);

  // Compact non-intrusive corner badges "B" (Before) and "A" (After)
  const drawBadge = (label, bx) => {
    const m = measureText5x7(label, 1);
    const bw = m.width + 4;
    const bh = m.height + 4;
    if (bx + bw <= outW && bh <= outH) {
      fillRect(canvas, bx, 2, bw, bh, 15, 23, 42, 215);
      drawText5x7(canvas, label, bx + 2, 4, 1, 255, 255, 255, 255);
    }
  };
  drawBadge('B', 2);
  drawBadge('A', panelW + dividerW + 2);

  // Draw open-center crosshair at the action target in both panels (never occluding center pixel)
  if (drawCrosshair && localTarget) {
    const tx = Math.max(0, Math.min(panelW - 1, Math.round((localTarget.x * panelW) / Math.max(1, roi.width))));
    const ty = Math.max(0, Math.min(panelH - 1, Math.round((localTarget.y * panelH) / Math.max(1, roi.height))));
    for (const xOff of [0, panelW + dividerW]) {
      const cx = xOff + tx;
      const cy = ty;
      const drawArm = (x0, y0, x1, y1) => {
        drawLine(canvas, x0, y0, x1, y1, 3, 255, 255, 255, 190);
        drawLine(canvas, x0, y0, x1, y1, 1, 239, 68, 68, 255);
      };
      if (tx >= 4) drawArm(Math.max(xOff, cx - 9), cy, Math.max(xOff, cx - 4), cy);
      if (tx + 4 < panelW) drawArm(Math.min(xOff + panelW - 1, cx + 4), cy, Math.min(xOff + panelW - 1, cx + 9), cy);
      if (ty >= 4) drawArm(cx, Math.max(0, cy - 9), cx, Math.max(0, cy - 4));
      if (ty + 4 < panelH) drawArm(cx, Math.min(panelH - 1, cy + 4), cx, Math.min(panelH - 1, cy + 9));
    }
  }

  return {
    buffer: encodePngFromPixels(canvas, { level: deflateLevel, mutate: true }),
    width: outW,
    height: outH,
  };
}

export function compareActionRoiBuffers(beforePng, afterPng, options = {}) {
  const fullBoundsMetrics = options?.fullBoundsMetrics === true;
  const makeIncomparable = reason => ({
    ok: false,
    roiDiffRatio: 0,
    diffRatio: 0,
    ...(fullBoundsMetrics ? { canvasDiffRatio: 0 } : {}),
    changed: false,
    incomparable: true,
    reason,
  });

  const beforeBuf = Buffer.isBuffer(beforePng) ? beforePng : (beforePng instanceof Uint8Array ? Buffer.from(beforePng) : null);
  const afterBuf = Buffer.isBuffer(afterPng) ? afterPng : (afterPng instanceof Uint8Array ? Buffer.from(afterPng) : null);
  if (!beforeBuf || !afterBuf || beforeBuf.length < 33 || afterBuf.length < 33) {
    return makeIncomparable('invalid_png');
  }

  let beforePix;
  let afterPix;
  try {
    beforePix = windowPixels(beforeBuf);
    afterPix = windowPixels(afterBuf);
  } catch {
    return makeIncomparable('decode_error');
  }
  if (!beforePix || !afterPix) {
    return makeIncomparable('unsupported_png');
  }

  if (beforePix.width <= 0 || beforePix.height <= 0 || afterPix.width <= 0 || afterPix.height <= 0) {
    return makeIncomparable('empty_image');
  }
  if (beforePix.width !== afterPix.width || beforePix.height !== afterPix.height) {
    return makeIncomparable('dimension_mismatch');
  }

  const commonW = beforePix.width;
  const commonH = beforePix.height;

  const includeCrop = options?.includeCrop === true;
  const diffThreshold = Number.isFinite(Number(options?.diffThreshold)) && Number(options.diffThreshold) > 0
    ? Number(options.diffThreshold)
    : 14;
  const rawRoiThreshold = options?.changeRatioThreshold ?? options?.threshold;
  const changeRatioThreshold = Number.isFinite(Number(rawRoiThreshold)) && Number(rawRoiThreshold) > 0
    ? Number(rawRoiThreshold)
    : 0.015;
  const rawCanvasThreshold = options?.canvasChangeRatioThreshold ?? options?.canvasThreshold;
  const canvasChangeRatioThreshold = Number.isFinite(Number(rawCanvasThreshold)) && Number(rawCanvasThreshold) > 0
    ? Number(rawCanvasThreshold)
    : 0.001;
  const fineStrokeDiffThreshold = Number.isFinite(Number(options?.fineStrokeDiffThreshold)) && Number(options.fineStrokeDiffThreshold) > 0
    ? Number(options.fineStrokeDiffThreshold)
    : Math.max(diffThreshold * 2, 32);
  const fineStrokeMinPixels = Number.isFinite(Number(options?.fineStrokeMinPixels)) && Number(options.fineStrokeMinPixels) >= 1
    ? Math.round(Number(options.fineStrokeMinPixels))
    : 8;
  const enableFineStroke = options?.fineStrokeDetection !== undefined
    ? options.fineStrokeDetection === true
    : (rawRoiThreshold === undefined);

  const hasExplicitOrigin = options?.origin !== undefined || options?.originX !== undefined || options?.originY !== undefined;
  const hasExplicitScale = options?.scaleX !== undefined || options?.scaleY !== undefined
    || options?.imageScale !== undefined || options?.cssScale !== undefined;
  const refBounds = validBounds(options?.bounds) ? options.bounds : null;
  const origin = hasExplicitOrigin
    ? resolveOrigin(options)
    : (refBounds ? { x: refBounds.x, y: refBounds.y } : { x: 0, y: 0 });
  const explicitScale = hasExplicitScale ? resolveFrameScale(options) : null;
  const scale = explicitScale ?? (refBounds
    ? { sx: commonW / refBounds.width, sy: commonH / refBounds.height }
    : { sx: 1, sy: 1 });
  const hasProjection = hasExplicitOrigin || hasExplicitScale || Boolean(refBounds);

  const projectX = v => (hasProjection ? Math.round((v - origin.x) * scale.sx) : Math.round(v));
  const projectY = v => (hasProjection ? Math.round((v - origin.y) * scale.sy) : Math.round(v));

  const hasExplicitRadius = options?.radius !== undefined && options?.radius !== null && options?.radius !== '';
  const rawRadius = hasExplicitRadius ? Number(options.radius) : NaN;
  const fullFrame = options?.fullFrame === true;
  const rawX = options?.x ?? options?.centerX;
  const rawY = options?.y ?? options?.centerY;
  const hasBox = !fullFrame
    && Number.isFinite(Number(options?.width)) && Number(options.width) > 0
    && Number.isFinite(Number(options?.height)) && Number(options.height) > 0
    && Number.isFinite(Number(rawX)) && Number.isFinite(Number(rawY));

  let x0, y0, x1, y1, targetX, targetY;
  if (fullFrame) {
    x0 = 0;
    y0 = 0;
    x1 = commonW;
    y1 = commonH;
    targetX = Number.isFinite(Number(rawX)) ? projectX(Number(rawX)) : Math.floor(commonW / 2);
    targetY = Number.isFinite(Number(rawY)) ? projectY(Number(rawY)) : Math.floor(commonH / 2);
  } else if (hasBox) {
    const boxPadding = Number.isFinite(rawRadius) && rawRadius >= 0
      ? Math.min(Math.max(commonW, commonH), Math.round(rawRadius))
      : 0;
    const bx = projectX(Number(rawX));
    const by = projectY(Number(rawY));
    const bw = Math.max(1, Math.round(Number(options.width) * (hasProjection ? scale.sx : 1)));
    const bh = Math.max(1, Math.round(Number(options.height) * (hasProjection ? scale.sy : 1)));
    targetX = bx + Math.floor(bw / 2);
    targetY = by + Math.floor(bh / 2);
    x0 = bx - boxPadding;
    y0 = by - boxPadding;
    x1 = bx + bw + boxPadding;
    y1 = by + bh + boxPadding;
  } else {
    const pointRadius = Number.isFinite(rawRadius) && rawRadius >= 4
      ? Math.min(Math.max(commonW, commonH, 180), Math.round(rawRadius))
      : 48;
    targetX = Number.isFinite(Number(rawX)) ? projectX(Number(rawX)) : Math.floor(commonW / 2);
    targetY = Number.isFinite(Number(rawY)) ? projectY(Number(rawY)) : Math.floor(commonH / 2);
    x0 = targetX - pointRadius;
    y0 = targetY - pointRadius;
    x1 = targetX + pointRadius;
    y1 = targetY + pointRadius;
  }

  // Clamp ROI strictly to valid image bounds without silently truncating large ROIs to crop size.
  x0 = Math.max(0, Math.min(commonW - 1, Math.floor(x0)));
  y0 = Math.max(0, Math.min(commonH - 1, Math.floor(y0)));
  x1 = Math.max(x0 + 1, Math.min(commonW, Math.ceil(x1)));
  y1 = Math.max(y0 + 1, Math.min(commonH, Math.ceil(y1)));

  const maxSingleW = Math.floor((MAX_ROI_CROP_WIDTH - 4) / 2); // 238 px per panel -> <= 480 px side-by-side
  const maxSingleH = MAX_ROI_CROP_HEIGHT; // 180 px

  const roiW = x1 - x0;
  const roiH = y1 - y0;
  const totalPixels = roiW * roiH;
  const compareAlpha = beforePix.channels === 4 && afterPix.channels === 4;
  let changedPixels = 0;
  let strongChangedPixels = 0;
  let rawFineStrokePixels = 0;
  let sumAbsDiff = 0;
  let minCx = commonW, minCy = commonH, maxCx = -1, maxCy = -1;
  let strongMinCx = commonW, strongMinCy = commonH, strongMaxCx = -1, strongMaxCy = -1;

  // Two-row sliding mask + streaming 8-connected Union-Find for exact O(roiW * roiH)
  // fine-stroke detection (catches checkbox ticks & 1px-2px canvas strokes while filtering
  // isolated single-pixel noise and blinking text carets of 1-2px width).
  const BIT_CHANGED = 1;
  const BIT_STRONG = 2;
  const BIT_LINKED = 4;
  const BIT_STRONG_LINKED = BIT_STRONG | BIT_LINKED;
  let prevState = new Uint8Array(roiW);
  let curState = new Uint8Array(roiW);
  const MAX_FINE_COMPONENTS = 4096;
  let prevLabel = new Int32Array(roiW);
  let curLabel = new Int32Array(roiW);
  let ufParent = null;
  let ufTotal = null;
  let ufStrong = null;
  let ufStrongMinX = null;
  let ufStrongMaxX = null;
  let ufStrongMinY = null;
  let ufStrongMaxY = null;
  let nextCompId = 1;
  let ufOverflowed = false;

  const ensureUf = () => {
    if (ufParent) return;
    const cap = MAX_FINE_COMPONENTS + 1;
    ufParent = new Int32Array(cap);
    ufTotal = new Int32Array(cap);
    ufStrong = new Int32Array(cap);
    ufStrongMinX = new Int32Array(cap);
    ufStrongMaxX = new Int32Array(cap);
    ufStrongMinY = new Int32Array(cap);
    ufStrongMaxY = new Int32Array(cap);
  };
  const ufFind = (id) => {
    let r = id;
    while (ufParent[r] !== r) r = ufParent[r];
    let cur = id;
    while (ufParent[cur] !== r) {
      const nxt = ufParent[cur];
      ufParent[cur] = r;
      cur = nxt;
    }
    return r;
  };
  const ufUnion = (a, b) => {
    const ra = ufFind(a);
    const rb = ufFind(b);
    if (ra === rb) return ra;
    const keep = ra < rb ? ra : rb;
    const drop = ra < rb ? rb : ra;
    ufParent[drop] = keep;
    ufTotal[keep] += ufTotal[drop];
    ufStrong[keep] += ufStrong[drop];
    if (ufStrongMinX[drop] < ufStrongMinX[keep]) ufStrongMinX[keep] = ufStrongMinX[drop];
    if (ufStrongMaxX[drop] > ufStrongMaxX[keep]) ufStrongMaxX[keep] = ufStrongMaxX[drop];
    if (ufStrongMinY[drop] < ufStrongMinY[keep]) ufStrongMinY[keep] = ufStrongMinY[drop];
    if (ufStrongMaxY[drop] > ufStrongMaxY[keep]) ufStrongMaxY[keep] = ufStrongMaxY[drop];
    return keep;
  };

  for (let ry = 0; ry < roiH; ry++) {
    const py = y0 + ry;
    const bRow = py * beforePix.rowSize + 1;
    const aRow = py * afterPix.rowSize + 1;
    curState.fill(0);
    if (!ufOverflowed) curLabel.fill(0);
    for (let rx = 0; rx < roiW; rx++) {
      const px = x0 + rx;
      const bOff = bRow + px * beforePix.channels;
      const aOff = aRow + px * afterPix.channels;
      const dr = Math.abs(beforePix.rows[bOff] - afterPix.rows[aOff]);
      const dg = Math.abs(beforePix.rows[bOff + 1] - afterPix.rows[aOff + 1]);
      const db = Math.abs(beforePix.rows[bOff + 2] - afterPix.rows[aOff + 2]);
      let maxCh = dr > dg ? (dr > db ? dr : db) : (dg > db ? dg : db);
      if (compareAlpha) {
        const da = Math.abs(beforePix.rows[bOff + 3] - afterPix.rows[aOff + 3]);
        if (da > maxCh) maxCh = da;
      }
      sumAbsDiff += (dr + dg + db) / 3;
      if (maxCh > diffThreshold) {
        changedPixels++;
        if (px < minCx) minCx = px;
        if (py < minCy) minCy = py;
        if (px > maxCx) maxCx = px;
        if (py > maxCy) maxCy = py;
        let st = BIT_CHANGED;
        const isStrong = maxCh >= fineStrokeDiffThreshold;
        if (isStrong) {
          strongChangedPixels++;
          st |= BIT_STRONG;
          if (px < strongMinCx) strongMinCx = px;
          if (py < strongMinCy) strongMinCy = py;
          if (px > strongMaxCx) strongMaxCx = px;
          if (py > strongMaxCy) strongMaxCy = py;
        }
        let root = 0;
        if (rx > 0 && (curState[rx - 1] & BIT_CHANGED)) {
          st |= BIT_LINKED;
          curState[rx - 1] |= BIT_LINKED;
          if (!ufOverflowed && curLabel[rx - 1] > 0) root = ufFind(curLabel[rx - 1]);
        }
        if (ry > 0) {
          if (rx > 0 && (prevState[rx - 1] & BIT_CHANGED)) {
            st |= BIT_LINKED;
            prevState[rx - 1] |= BIT_LINKED;
            if (!ufOverflowed && prevLabel[rx - 1] > 0) root = root ? ufUnion(root, prevLabel[rx - 1]) : ufFind(prevLabel[rx - 1]);
          }
          if (prevState[rx] & BIT_CHANGED) {
            st |= BIT_LINKED;
            prevState[rx] |= BIT_LINKED;
            if (!ufOverflowed && prevLabel[rx] > 0) root = root ? ufUnion(root, prevLabel[rx]) : ufFind(prevLabel[rx]);
          }
          if (rx + 1 < roiW && (prevState[rx + 1] & BIT_CHANGED)) {
            st |= BIT_LINKED;
            prevState[rx + 1] |= BIT_LINKED;
            if (!ufOverflowed && prevLabel[rx + 1] > 0) root = root ? ufUnion(root, prevLabel[rx + 1]) : ufFind(prevLabel[rx + 1]);
          }
        }
        curState[rx] = st;
        if (!ufOverflowed) {
          if (root === 0) {
            if (nextCompId > MAX_FINE_COMPONENTS) {
              ufOverflowed = true;
            } else {
              ensureUf();
              root = nextCompId++;
              ufParent[root] = root;
              ufTotal[root] = 0;
              ufStrong[root] = 0;
              ufStrongMinX[root] = commonW;
              ufStrongMaxX[root] = -1;
              ufStrongMinY[root] = commonH;
              ufStrongMaxY[root] = -1;
            }
          }
          if (!ufOverflowed) {
            curLabel[rx] = root;
            ufTotal[root]++;
            if (isStrong) {
              ufStrong[root]++;
              if (px < ufStrongMinX[root]) ufStrongMinX[root] = px;
              if (px > ufStrongMaxX[root]) ufStrongMaxX[root] = px;
              if (py < ufStrongMinY[root]) ufStrongMinY[root] = py;
              if (py > ufStrongMaxY[root]) ufStrongMaxY[root] = py;
            }
          }
        }
      }
    }
    if (ry > 0) {
      for (let rx = 0; rx < roiW; rx++) {
        if ((prevState[rx] & BIT_STRONG_LINKED) === BIT_STRONG_LINKED) rawFineStrokePixels++;
      }
    }
    const swap = prevState;
    prevState = curState;
    curState = swap;
    if (!ufOverflowed) {
      const swapL = prevLabel;
      prevLabel = curLabel;
      curLabel = swapL;
    }
  }
  if (roiH > 0) {
    for (let rx = 0; rx < roiW; rx++) {
      if ((prevState[rx] & BIT_STRONG_LINKED) === BIT_STRONG_LINKED) rawFineStrokePixels++;
    }
  }

  // Filter pure 1-2px wide vertical blinking text cursors (bboxWidth <= 2 && bboxHeight >= 6)
  // and require connected fine-stroke sets to exhibit non-pure-vertical geometry (width >= 3, span >= 3),
  // preserving 100% sensitivity for checkbox checkmarks and canvas strokes.
  const isCaretLikeBbox = (w, h) => w <= 2 && h >= 6;
  let fineStrokePixels = 0;
  if (rawFineStrokePixels > 0) {
    if (!ufOverflowed && ufParent) {
      for (let id = 1; id < nextCompId; id++) {
        if (ufParent[id] !== id) continue;
        if (ufTotal[id] < 2 || ufStrong[id] <= 0) continue;
        const sw = ufStrongMaxX[id] - ufStrongMinX[id] + 1;
        const sh = ufStrongMaxY[id] - ufStrongMinY[id] + 1;
        if (isCaretLikeBbox(sw, sh) || sw < 3 || Math.max(sw, sh) < 3) continue;
        fineStrokePixels += ufStrong[id];
      }
    } else {
      const globalSw = strongMaxCx >= strongMinCx ? (strongMaxCx - strongMinCx + 1) : 0;
      const globalSh = strongMaxCy >= strongMinCy ? (strongMaxCy - strongMinCy + 1) : 0;
      if (!isCaretLikeBbox(globalSw, globalSh) && globalSw >= 3 && Math.max(globalSw, globalSh) >= 3) {
        fineStrokePixels = rawFineStrokePixels;
      }
    }
  }
  if (fineStrokePixels > 0 && strongMaxCx >= strongMinCx && strongMaxCy >= strongMinCy) {
    const globalSw = strongMaxCx - strongMinCx + 1;
    const globalSh = strongMaxCy - strongMinCy + 1;
    if (isCaretLikeBbox(globalSw, globalSh)) {
      fineStrokePixels = 0;
    }
  }

  const roiDiffRatio = totalPixels > 0 ? Number((changedPixels / totalPixels).toFixed(6)) : 0;
  const meanAbsDiff = totalPixels > 0 ? Number((sumAbsDiff / totalPixels).toFixed(2)) : 0;
  const fineStrokeChanged = enableFineStroke && fineStrokePixels >= fineStrokeMinPixels;
  let canvasDiffRatio;
  let canvasChangedPixels = 0;
  let canvasSampledPixels = 0;
  let canvasStride = 1;
  let frameHash;

  if (fullBoundsMetrics) {
    const MAX_FULL_RES_PIXELS = 320 * 240;
    const MAX_CANVAS_SAMPLE_PIXELS = 120_000;
    const totalCanvasPixels = commonW * commonH;
    if (totalCanvasPixels <= MAX_FULL_RES_PIXELS) {
      canvasStride = 1;
    } else {
      canvasStride = Math.max(2, Math.ceil(Math.sqrt(totalCanvasPixels / MAX_CANVAS_SAMPLE_PIXELS)));
      while (Math.ceil(commonW / canvasStride) * Math.ceil(commonH / canvasStride) > MAX_CANVAS_SAMPLE_PIXELS) {
        canvasStride++;
      }
    }
    const sampledCols = Math.ceil(commonW / canvasStride);
    const sampledRows = Math.ceil(commonH / canvasStride);
    const sampleCh = afterPix.channels === 4 ? 4 : 3;
    const hashBuf = Buffer.allocUnsafe(sampledCols * sampledRows * sampleCh);
    let hPos = 0;

    for (let py = 0; py < commonH; py += canvasStride) {
      const bRow = py * beforePix.rowSize + 1;
      const aRow = py * afterPix.rowSize + 1;
      for (let px = 0; px < commonW; px += canvasStride) {
        const bOff = bRow + px * beforePix.channels;
        const aOff = aRow + px * afterPix.channels;
        const ar = afterPix.rows[aOff];
        const ag = afterPix.rows[aOff + 1];
        const ab = afterPix.rows[aOff + 2];
        hashBuf[hPos++] = ar;
        hashBuf[hPos++] = ag;
        hashBuf[hPos++] = ab;
        if (sampleCh === 4) hashBuf[hPos++] = afterPix.rows[aOff + 3];

        const dr = Math.abs(beforePix.rows[bOff] - ar);
        const dg = Math.abs(beforePix.rows[bOff + 1] - ag);
        const db = Math.abs(beforePix.rows[bOff + 2] - ab);
        let maxCh = dr > dg ? (dr > db ? dr : db) : (dg > db ? dg : db);
        if (compareAlpha) {
          const da = Math.abs(beforePix.rows[bOff + 3] - afterPix.rows[aOff + 3]);
          if (da > maxCh) maxCh = da;
        }
        canvasSampledPixels++;
        if (maxCh > diffThreshold) {
          canvasChangedPixels++;
          if (px < minCx) minCx = px;
          if (py < minCy) minCy = py;
          if (px > maxCx) maxCx = px;
          if (py > maxCy) maxCy = py;
        }
      }
    }
    canvasDiffRatio = canvasSampledPixels > 0 ? Number((canvasChangedPixels / canvasSampledPixels).toFixed(6)) : 0;
    frameHash = createHash('sha256')
      .update(`${commonW}x${commonH}:${canvasStride}:`)
      .update(hashBuf.subarray(0, hPos))
      .digest('hex')
      .slice(0, 16);
  }

  const changed = fullBoundsMetrics
    ? (roiDiffRatio >= changeRatioThreshold || canvasDiffRatio >= canvasChangeRatioThreshold || fineStrokeChanged)
    : (roiDiffRatio >= changeRatioThreshold || fineStrokeChanged);
  const roi = { x: x0, y: y0, width: roiW, height: roiH };
  const changedBounds = maxCx >= minCx && maxCy >= minCy
    ? { x: minCx, y: minCy, width: maxCx - minCx + 1, height: maxCy - minCy + 1 }
    : undefined;

  const result = {
    ok: true,
    roiDiffRatio,
    diffRatio: roiDiffRatio,
    ...(fullBoundsMetrics ? { canvasDiffRatio, canvasChangedPixels, canvasSampledPixels, canvasStride, frameHash } : {}),
    changed,
    changedPixels,
    strongChangedPixels,
    fineStrokePixels,
    fineStrokeChanged,
    totalPixels,
    meanAbsDiff,
    roi,
    ...(changedBounds ? { changedBounds } : {}),
  };

  if (!includeCrop) {
    return result;
  }

  const localTarget = {
    x: Math.max(0, Math.min(roiW - 1, targetX - x0)),
    y: Math.max(0, Math.min(roiH - 1, targetY - y0)),
  };
  const fitScale = Math.min(1, maxSingleW / Math.max(1, roiW), maxSingleH / Math.max(1, roiH));
  let panelW = Math.max(1, Math.min(maxSingleW, Math.round(roiW * fitScale)));
  let panelH = Math.max(1, Math.min(maxSingleH, Math.round(roiH * fitScale)));
  let rendered = renderRoiSideBySidePng(beforePix, afterPix, roi, localTarget, {
    panelW,
    panelH,
    drawCrosshair: options?.drawCrosshair !== false,
    deflateLevel: 6,
  });

  // Guarantee compact micro-crop stays strictly under 18 KB even on high-entropy photo ROIs.
  let shrinkAttempt = 0;
  while (rendered.buffer.length >= MAX_ROI_CROP_BYTES && shrinkAttempt < 4 && panelW > 32 && panelH > 24) {
    shrinkAttempt++;
    panelW = Math.max(32, Math.floor(panelW * 0.72));
    panelH = Math.max(24, Math.floor(panelH * 0.72));
    rendered = renderRoiSideBySidePng(beforePix, afterPix, roi, localTarget, {
      panelW,
      panelH,
      drawCrosshair: options?.drawCrosshair !== false,
      deflateLevel: 9,
    });
  }

  return {
    ...result,
    cropBase64: rendered.buffer.toString('base64'),
    cropMimeType: 'image/png',
    cropWidth: rendered.width,
    cropHeight: rendered.height,
    cropBytes: rendered.buffer.length,
  };
}

export function shouldBuildRegionSummary(sourceBounds, imageScale = 1, { cropped = false, force = false } = {}) {
  if (!validBounds(sourceBounds)) return false;
  if (force) return true;
  if (cropped) return false;
  const scale = Number(imageScale);
  return (
    (sourceBounds.width >= HIGH_RES_MIN_WIDTH || sourceBounds.height >= HIGH_RES_MIN_HEIGHT) &&
    Number.isFinite(scale) && scale > 0 && scale < HIGH_RES_DOWNSCALE_THRESHOLD
  );
}

// Zero-dependency 4K 4x3 grid regionSummary builder:
// Divides a high-resolution window/screen capture into a 4x3 grid (R1C1..R3C4),
// samples edge density & median luminance directly from decoded PNG pixels,
// cross-references UIA control coverage to flag UIA-blind visual regions, and
// emits ready-to-use physical screen `clip` + normalized `visualRegion` hints.
export function buildRegionSummary(input = {}, options = {}) {
  const cols = Number.isInteger(options.cols) && options.cols >= 1 && options.cols <= 8
    ? options.cols
    : DEFAULT_REGION_GRID_COLS;
  const rows = Number.isInteger(options.rows) && options.rows >= 1 && options.rows <= 8
    ? options.rows
    : DEFAULT_REGION_GRID_ROWS;
  const padPx = Number.isFinite(options.padPx) && options.padPx >= 0
    ? Math.round(options.padPx)
    : DEFAULT_REGION_PAD_PX;
  const includeEmpty = options.includeEmpty === true;
  const edgeThreshold = Number.isFinite(options.edgeThreshold) && options.edgeThreshold > 0
    ? options.edgeThreshold
    : 24;
  const darkLumaThreshold = Number.isFinite(options.darkLumaThreshold)
    ? options.darkLumaThreshold
    : 105;

  let pixels = input?.pixels ?? null;
  if (!pixels && Buffer.isBuffer(input?.bytes)) {
    pixels = windowPixels(input.bytes);
  } else if (!pixels && typeof input?.base64 === 'string' && input.base64.length <= Math.ceil(maxPng / 3) * 4) {
    try { pixels = windowPixels(Buffer.from(input.base64, 'base64')); } catch { pixels = null; }
  }

  const rawBounds = validBounds(input?.sourceBounds)
    ? input.sourceBounds
    : (validBounds(input?.bounds)
      ? input.bounds
      : (pixels ? { x: 0, y: 0, width: pixels.width, height: pixels.height } : null));
  if (!validBounds(rawBounds)) return null;

  const srcBounds = {
    x: Math.round(rawBounds.x),
    y: Math.round(rawBounds.y),
    width: Math.max(1, Math.round(rawBounds.width)),
    height: Math.max(1, Math.round(rawBounds.height)),
  };
  const inferredScale = pixels ? pixels.width / srcBounds.width : 1;
  const effectiveScale = Number.isFinite(Number(input?.imageScale)) && Number(input.imageScale) > 0
    ? Number(input.imageScale)
    : inferredScale;

  const uiaBoxes = Array.isArray(input?.uiaBoxes)
    ? input.uiaBoxes.filter(validBounds)
    : nativeBoxes(input ?? {});

  // Use odd step sizes (1, 3, 5) with per-row phase rotation so periodic
  // 2px/4px UI patterns (table striping, gridlines, thin strokes) do not alias.
  const rawStep = pixels ? Math.floor(Math.min(pixels.width, pixels.height) / 360) : 1;
  const step = rawStep <= 1 ? 1 : (rawStep <= 3 ? 3 : 5);
  const hist = pixels ? new Uint32Array(256) : null;
  const cells = [];
  let activeCellCount = 0;
  let blindCellCount = 0;

  for (let r = 0; r < rows; r++) {
    const y1 = srcBounds.y + Math.round((r * srcBounds.height) / rows);
    const y2 = srcBounds.y + Math.round(((r + 1) * srcBounds.height) / rows);
    const py1 = pixels ? Math.max(0, Math.floor((r * pixels.height) / rows)) : 0;
    const py2 = pixels ? Math.min(pixels.height, Math.ceil(((r + 1) * pixels.height) / rows)) : 0;

    for (let c = 0; c < cols; c++) {
      const x1 = srcBounds.x + Math.round((c * srcBounds.width) / cols);
      const x2 = srcBounds.x + Math.round(((c + 1) * srcBounds.width) / cols);
      const px1 = pixels ? Math.max(0, Math.floor((c * pixels.width) / cols)) : 0;
      const px2 = pixels ? Math.min(pixels.width, Math.ceil(((c + 1) * pixels.width) / cols)) : 0;

      let uiaControls = 0;
      for (const box of uiaBoxes) {
        const cx = box.x + box.width / 2;
        const cy = box.y + box.height / 2;
        const inX = c === cols - 1 ? (cx >= x1 && cx <= x2) : (cx >= x1 && cx < x2);
        const inY = r === rows - 1 ? (cy >= y1 && cy <= y2) : (cy >= y1 && cy < y2);
        if (inX && inY) uiaControls += 1;
      }

      let edgeDensity = null;
      let isDark = null;
      let density = 'empty';
      if (pixels && px2 > px1 && py2 > py1) {
        hist.fill(0);
        let samples = 0;
        let edges = 0;
        const maxX = pixels.width - 1;
        const maxY = pixels.height - 1;
        for (let py = py1, rowIdx = 0; py < py2; py += step, rowIdx++) {
          const hasDown = py < maxY;
          const xOffset = step > 1 ? (rowIdx % step) : 0;
          for (let px = px1 + xOffset; px < px2; px += step) {
            const l = pixelLumaAt(pixels, px, py);
            hist[l] += 1;
            samples += 1;
            const dRight = px < maxX ? Math.abs(l - pixelLumaAt(pixels, px + 1, py)) : 0;
            const dDown = hasDown ? Math.abs(l - pixelLumaAt(pixels, px, py + 1)) : 0;
            if (dRight > edgeThreshold || dDown > edgeThreshold) edges += 1;
          }
        }
        if (samples > 0) {
          edgeDensity = Number((edges / samples).toFixed(4));
          density = classifyEdgeDensity(edgeDensity);
          const half = (samples + 1) >> 1;
          let acc = 0;
          let medianLuma = 0;
          for (let v = 0; v < 256; v++) {
            acc += hist[v];
            if (acc >= half) {
              medianLuma = v;
              break;
            }
          }
          isDark = medianLuma < darkLumaThreshold;
        }
      } else {
        density = uiaControls === 0 ? 'empty' : (uiaControls <= 2 ? 'sparse' : (uiaControls <= 6 ? 'medium' : 'dense'));
      }

      const isActive = density !== 'empty' || uiaControls > 0;
      const blind = (density === 'medium' || density === 'dense') && uiaControls === 0;
      if (isActive) activeCellCount += 1;
      if (blind) blindCellCount += 1;

      if (!includeEmpty && !isActive) continue;

      const clipX1 = Math.max(srcBounds.x, x1 - padPx);
      const clipY1 = Math.max(srcBounds.y, y1 - padPx);
      const clipX2 = Math.min(srcBounds.x + srcBounds.width, x2 + padPx);
      const clipY2 = Math.min(srcBounds.y + srcBounds.height, y2 + padPx);
      const recommendedZoom = (blind || density === 'dense') && effectiveScale < 0.75 ? 1.5 : 1;

      cells.push({
        id: `R${r + 1}C${c + 1}`,
        row: r + 1,
        col: c + 1,
        density,
        ...(edgeDensity !== null ? { edgeDensity } : {}),
        ...(isDark !== null ? { isDark } : {}),
        uiaControls,
        blind,
        visualRegion: [
          Number((c / cols).toFixed(4)),
          Number((r / rows).toFixed(4)),
          Number(((c + 1) / cols).toFixed(4)),
          Number(((r + 1) / rows).toFixed(4)),
        ],
        clip: {
          x: clipX1,
          y: clipY1,
          width: Math.max(1, clipX2 - clipX1),
          height: Math.max(1, clipY2 - clipY1),
        },
        recommendedZoom,
      });
    }
  }

  return {
    grid: `${cols}x${rows}`,
    cols,
    rows,
    totalCells: cols * rows,
    sourceSize: { width: srcBounds.width, height: srcBounds.height },
    sourceBounds: srcBounds,
    imageScale: Number(effectiveScale.toFixed(4)),
    activeCellCount,
    blindCellCount,
    hint: "High-res image downscaled. Use screenshot(clip=cell.clip, clipSpace='screen', zoom=cell.recommendedZoom) or snapshot(visualRegion=cell.visualRegion) on dense/blind cells.",
    cells,
  };
}

// Where the setup guide puts its Python environment and, when Hugging Face
// cannot be reached directly, the models it prepares (the worker checks their
// SHA-256 before loading them, so a download mirror cannot swap them).
export function visionPaths(env = process.env) {
  const local = process.platform === 'win32' && env.LOCALAPPDATA;
  return {
    python: local ? path.join(local, 'dsh-vision', 'Scripts', 'python.exe') : undefined,
    models: local ? path.join(local, 'dsh-vision', 'models') : undefined,
    worker: workerFile,
  };
}
// The Python a blank setting uses: WCU_VISION_PYTHON, then the guide's
// environment, then python on PATH.
export function visionPython(configured, env = process.env) {
  const prepared = visionPaths(env).python;
  return configured || env.WCU_VISION_PYTHON || (prepared && existsSync(prepared) ? prepared : 'python');
}
// WCU_VISION_MODELS wins; otherwise the guide's prepared folder once it holds the detector.
export function visionModels(env = process.env) {
  if (env.WCU_VISION_MODELS) return env.WCU_VISION_MODELS;
  const prepared = visionPaths(env).models;
  return prepared && existsSync(path.join(prepared, 'detector.pt')) ? prepared : undefined;
}

// One request at a time. The settings page never starts Python or loads
// weights; only its explicit "Check environment" runs Python, to read versions.
export class LocalVisualParser {
  constructor(python) {
    this.python = visionPython(python, { ...process.env, WCU_VISION_PYTHON: '' });
  }
  ensureWorker() {
    clearTimeout(this.idle);
    if (this.child) return this.child;
    const models = visionModels();
    const child = spawn(this.python, ['-u', workerFile], { windowsHide: true, cwd: process.env.TEMP,
      stdio: ['pipe','pipe','ignore'], env: {...process.env, ...(models ? {WCU_VISION_MODELS: models} : {}), HF_HUB_DISABLE_IMPLICIT_TOKEN:'1',PYTHONDONTWRITEBYTECODE:'1',PYTHONUTF8:'1'} });
    this.child = child;
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', part => {
      if (this.child !== child) return;
      buffer += part;
      if (buffer.length > 65536) return this.close('Invalid visual parser response');
      if (!buffer.includes('\n')) return;
      try {
        const result = JSON.parse(buffer);
        buffer = '';
        if (result.error) return this.close(String(result.error));
        if (!Array.isArray(result.controls)) throw new Error('Missing visual controls');
        this.pending?.resolve(result);
        this.pending = undefined;
        clearTimeout(this.deadline);
        this.idle = setTimeout(() => this.close(), 120000);
        this.idle.unref();
      } catch (err) { this.close(err.message); }
    });
    const failed = err => { if (this.child === child) this.close(err?.message || 'Visual parser exited'); };
    child.once('error', failed);
    child.once('close', () => failed());
    child.stdin.on('error', failed);
    this.idle = setTimeout(() => this.close(), 120000);
    this.idle.unref();
    return child;
  }
  parse(image,region,controls,words,request) {
    if (this.pending) throw new Error('Visual parser is busy');
    this.ensureWorker();
    clearTimeout(this.idle);
    return new Promise((resolve,reject) => {
      const settled=fn=>value=>{if (request) delete request.cancelVision; fn(value);};
      this.pending = {resolve:settled(resolve),reject:settled(reject)};
      if (request) request.cancelVision=()=>this.close('COMPUTER_USE_CANCELLED');
      this.deadline = setTimeout(() => this.close('Local model startup or inference timed out'), 15 * 60_000);
      this.deadline.unref();
      this.child.stdin.write(JSON.stringify({image:image.toString('base64'),region,controls,words})+'\n');
    });
  }
  close(reason = 'Visual parser stopped') {
    clearTimeout(this.idle);
    clearTimeout(this.deadline);
    const child = this.child;
    this.child = undefined;
    child?.kill();
    this.pending?.reject(new Error(reason));
    this.pending = undefined;
  }
}

function sameBox(a,b) {
  if (!a || !b) return false;
  const w=Math.max(0, Math.min(a.x+a.width,b.x+b.width)-Math.max(a.x,b.x));
  const h=Math.max(0, Math.min(a.y+a.height,b.y+b.height)-Math.max(a.y,b.y));
  const overlap=w*h, smaller=Math.min(a.width*a.height,b.width*b.height);
  if (overlap > 0.55*(a.width*a.height+b.width*b.height-overlap)) return true;
  // A detector can report the glyph and its enclosing button separately.
  return overlap >= 0.9*smaller && smaller >= 0.15*Math.max(a.width*a.height,b.width*b.height) &&
    Math.abs(a.x+a.width/2-b.x-b.width/2) <= 0.25*Math.min(a.width,b.width) &&
    Math.abs(a.y+a.height/2-b.y-b.height/2) <= 0.25*Math.min(a.height,b.height);
}

async function observationFrame(raw, localPath) {
  const shot=raw?.screenshot, window=raw?.windowObservation, rawBounds=shot?.bounds;
  if (shot?.annotated === true || (typeof shot?.grid === 'string' && shot.grid.trim() !== '' && shot.grid.trim().toLowerCase() !== 'none')) {
    throw new Error('Visual controls require an unannotated clean screenshot');
  }
  if (!Number(window?.hwnd) || !Number(window?.processId) || raw.targetResponsive===false || shot?.occludedPossible ||
      shot?.minimized || shot?.windowCaptureFailed || !['screen-region','printwindow'].includes(shot?.method) ||
      !validBounds(rawBounds)) {
    throw new Error('A visible, unobstructed window capture is required');
  }
  let bytes;
  if (Buffer.isBuffer(shot.buffer) || ArrayBuffer.isView(shot.buffer)) {
    const buf = Buffer.isBuffer(shot.buffer)
      ? shot.buffer
      : Buffer.from(shot.buffer.buffer, shot.buffer.byteOffset, shot.buffer.byteLength);
    if (buf.length <= maxPng) bytes = buf;
  } else if (typeof shot.base64==='string' && shot.base64.length<=Math.ceil(maxPng/3)*4) bytes=Buffer.from(shot.base64,'base64');
  else if (shot.path && (await stat(localPath(shot.path))).size<=maxPng) bytes=await readFile(localPath(shot.path));
  if (!bytes || bytes.length>maxPng || !bytes.subarray(0,8).equals(PNG_SIGNATURE)) throw new Error('Window PNG unavailable');
  const target={nativeWindowHandle:Number(window.hwnd),processId:Number(window.processId)};
  const rawExtendedBounds = validBounds(shot.sourceBounds)
    ? shot.sourceBounds
    : (validBounds(window.visibleBounds)
      ? window.visibleBounds
      : (validBounds(window.extendedFrameBounds) ? window.extendedFrameBounds : null));
  let sourceBounds = rawExtendedBounds
    ? { x: rawExtendedBounds.x, y: rawExtendedBounds.y, width: rawExtendedBounds.width, height: rawExtendedBounds.height }
    : null;
  let clip = validBounds(shot.clip)
    ? { x: shot.clip.x, y: shot.clip.y, width: shot.clip.width, height: shot.clip.height }
    : null;
  if (clip && shot.clip?.space === 'window' && sourceBounds && validOrigin(shot.origin)) {
    // Reconcile window-local clip payloads to physical screen coordinates when origin matches sourceBounds + clip.
    if (
      Math.abs((sourceBounds.x + clip.x) - shot.origin.x) <= 1 &&
      Math.abs((sourceBounds.y + clip.y) - shot.origin.y) <= 1
    ) {
      clip = { x: shot.origin.x, y: shot.origin.y, width: clip.width, height: clip.height };
    }
  }
  let bounds = { x: rawBounds.x, y: rawBounds.y, width: rawBounds.width, height: rawBounds.height };
  const pngSize = pngDimensions(bytes);
  const imgW = Number.isFinite(shot.width) && shot.width > 0 ? shot.width : pngSize?.width;
  const imgH = Number.isFinite(shot.height) && shot.height > 0 ? shot.height : pngSize?.height;
  const scale = Number.isFinite(shot.imageScale) && shot.imageScale > 0 ? shot.imageScale : 1;

  if (clip) {
    if (!sourceBounds && (rawBounds.width > clip.width || rawBounds.height > clip.height)) {
      sourceBounds = { ...bounds };
    }
    bounds = { ...clip };
  } else if (shot.cropped === true && validOrigin(shot.origin) && imgW > 0 && imgH > 0) {
    const derivedW = Math.round(imgW / scale);
    const derivedH = Math.round(imgH / scale);
    if (shot.origin.x !== rawBounds.x || shot.origin.y !== rawBounds.y ||
        Math.abs(derivedW - rawBounds.width) > 2 || Math.abs(derivedH - rawBounds.height) > 2) {
      if (!sourceBounds) sourceBounds = { ...bounds };
      bounds = { x: shot.origin.x, y: shot.origin.y, width: derivedW, height: derivedH };
    }
  }
  const origin = validOrigin(shot.origin) ? { x: shot.origin.x, y: shot.origin.y } : { x: bounds.x, y: bounds.y };
  const scaleX = Number.isFinite(Number(shot.scaleX)) && Number(shot.scaleX) > 0
    ? Number(shot.scaleX)
    : (imgW > 0 && bounds.width > 0 ? Number((imgW / bounds.width).toFixed(6)) : scale);
  const scaleY = Number.isFinite(Number(shot.scaleY)) && Number(shot.scaleY) > 0
    ? Number(shot.scaleY)
    : (imgH > 0 && bounds.height > 0 ? Number((imgH / bounds.height).toFixed(6)) : scale);
  const cropped = Boolean(
    clip ||
    shot.cropped === true ||
    validVisualRegion(shot.region) ||
    (sourceBounds && !boundsRoughlyEqual(bounds, sourceBounds))
  );
  const digest=createHash('sha256').update(bytes).digest('hex');
  const key=JSON.stringify([target,bounds.x,bounds.y,bounds.width,bounds.height,origin.x,origin.y,shot.imageScale ?? 1,digest]);
  return {
    key, digest, bytes, target, bounds, origin, sourceBounds, clip, cropped,
    imageWidth: imgW, imageHeight: imgH, scaleX, scaleY,
    token: window.token, imageScale: shot.imageScale, method: shot.method
  };
}

function relativeBox(box, area) {
  return [(box.x-area.x)/area.width,(box.y-area.y)/area.height,
    (box.x+box.width-area.x)/area.width,(box.y+box.height-area.y)/area.height];
}

function childrenOf(node) {
  const c = node?.children;
  return Array.isArray(c) ? c : (c && typeof c === 'object' ? [c] : []);
}

function listOf(value) {
  return Array.isArray(value) ? value : (value && typeof value === 'object' ? [value] : []);
}

function nativeBoxes(result) {
  const boxes=[];
  if (!result || typeof result !== 'object') return boxes;
  const visit=node=>{
    if (!node || typeof node !== 'object') return;
    if (node.name?.trim() && !node.isOffscreen && node.boundingBox?.width>0 && node.boundingBox?.height>0 &&
        ['Button','CheckBox','ComboBox','Edit','Hyperlink','ListItem','MenuItem','RadioButton','Slider','Spinner','SplitButton','TabItem','Text','TreeItem'].includes(node.controlType)) boxes.push(node.boundingBox);
    for (const child of childrenOf(node)) visit(child);
  };
  visit(result.tree);
  for (const row of listOf(result.results)) visit(row);
  return boxes;
}

function displayControls(detections,bounds) {
  const controls=[];
  const rank = d => d.source==='ocr' ? 0 : d.labelSource==='windowsGlyph' ? 1 : 2;
  for (const d of detections.slice(0,48).sort((a,b)=>rank(a)-rank(b))) {
    if (!Array.isArray(d.bbox) || d.bbox.length!==4 || !d.bbox.every(n=>Number.isFinite(n)&&n>=0&&n<=1)) continue;
    const [l,t,r,b]=d.bbox;
    const x=Math.round(bounds.x+l*bounds.width), y=Math.round(bounds.y+t*bounds.height);
    const box={x,y,width:Math.round(bounds.x+r*bounds.width)-x,height:Math.round(bounds.y+b*bounds.height)-y};
    if (box.width<2 || box.height<2 || controls.some(c=>sameBox(c.boundingBox,box))) continue;
    const source=d.source==='ocr'?'ocr':'vision';
    controls.push({source,controlType:source==='ocr'?'Text':'Custom',labelSource:source==='ocr'?'ocr':d.labelSource==='windowsGlyph'?'windowsGlyph':'caption',
      id:'visual-'+randomUUID(),name:String(d.name || 'Unlabelled control').slice(0,160),boundingBox:box});
  }
  // Drop a surrounding toolbar when the detector also found separate buttons
  // inside it. Its center can be empty space between two actionable icons.
  return controls.filter(({boundingBox:outer}) => {
    const inside=controls.map(c=>c.boundingBox).filter(b=>b!==outer &&
      b.x>=outer.x && b.y>=outer.y && b.x+b.width<=outer.x+outer.width &&
      b.y+b.height<=outer.y+outer.height);
    return !inside.some((a,i)=>inside.slice(i+1).some(b=>
      a.x+a.width<=b.x || b.x+b.width<=a.x || a.y+a.height<=b.y || b.y+b.height<=a.y));
  });
}

function toValidPngBuffer(input) {
  if (!input) return null;
  let buf = null;
  if (Buffer.isBuffer(input)) {
    buf = input;
  } else if (ArrayBuffer.isView(input)) {
    buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  if (!buf || buf.length < 8 || buf.length > maxPng || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return null;
  }
  return buf;
}

async function readExistingImageBytes(existingImageBuffer, existingImagePath, localPath) {
  const inlineBuf = toValidPngBuffer(existingImageBuffer);
  if (inlineBuf) return inlineBuf;
  if (typeof existingImagePath === 'string' && existingImagePath.trim() !== '') {
    try {
      const resolvedPath = localPath(existingImagePath);
      const info = await stat(resolvedPath);
      if (info.isFile() && info.size >= 8 && info.size <= maxPng) {
        const fileBytes = await readFile(resolvedPath);
        const valid = toValidPngBuffer(fileBytes);
        if (valid) return valid;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export class VisualControls {
  constructor(parser,capture,{localPath=p=>p,readOcr,waitMs=1500}={}) {
    this.parser=parser; this.capture=capture; this.localPath=localPath; this.readOcr=readOcr; this.waitMs=waitMs;
    this.frames=new Map();
  }
  async frame(target,request,captureOptions) {
    const raw = captureOptions
      ? await this.capture(target,request,captureOptions)
      : await this.capture(target,request);
    const frame=await observationFrame(raw,this.localPath);
    if (frame.target.nativeWindowHandle!==target.nativeWindowHandle || frame.target.processId!==target.processId) throw stale();
    return frame;
  }
  async tryReuseFrame(result, target, request, {
    validRegion,
    knownWindowBounds,
    requestedClip,
    existingImagePath,
    existingImageBuffer,
  }) {
    if (!existingImageBuffer && !(typeof existingImagePath === 'string' && existingImagePath.trim() !== '')) {
      return null;
    }
    if (request?.cancelled) throw new Error('COMPUTER_USE_CANCELLED');
    if (result?.targetResponsive === false) return null;

    const srcWin = result?.windowObservation && typeof result.windowObservation === 'object'
      ? result.windowObservation
      : null;
    if (srcWin) {
      if (srcWin.hwnd !== undefined && srcWin.hwnd !== null && Number(srcWin.hwnd) !== target.nativeWindowHandle) {
        return null;
      }
      if (srcWin.processId !== undefined && srcWin.processId !== null && Number(srcWin.processId) !== target.processId) {
        return null;
      }
    }

    const srcShot = result?.screenshot && typeof result.screenshot === 'object' ? result.screenshot : null;
    if (srcShot) {
      if (srcShot.annotated === true ||
          (typeof srcShot.grid === 'string' && srcShot.grid.trim() !== '' && srcShot.grid.trim().toLowerCase() !== 'none') ||
          srcShot.occludedPossible || srcShot.minimized || srcShot.windowCaptureFailed ||
          !['screen-region', 'printwindow'].includes(srcShot.method)) {
        return null;
      }
      const srcBounds = validBounds(srcShot.bounds) ? srcShot.bounds : null;
      let srcClip = validBounds(srcShot.clip) ? srcShot.clip : null;
      if (srcClip && srcShot.clip?.space === 'window' && validOrigin(srcShot.origin)) {
        srcClip = { x: srcShot.origin.x, y: srcShot.origin.y, width: srcClip.width, height: srcClip.height };
      }
      const srcHasCrop = Boolean(srcClip || srcShot.cropped === true || validVisualRegion(srcShot.region));
      if (validRegion) {
        const effectiveSrcBounds = srcClip ?? srcBounds;
        if (!requestedClip || !effectiveSrcBounds || !boundsRoughlyEqual(effectiveSrcBounds, requestedClip)) {
          return null;
        }
      } else if (srcHasCrop) {
        const effectiveSrcBounds = srcClip ?? srcBounds;
        if (!knownWindowBounds || !effectiveSrcBounds || !boundsRoughlyEqual(effectiveSrcBounds, knownWindowBounds)) {
          return null;
        }
      }
    } else if (validRegion) {
      return null;
    }

    const fallbackBounds = validBounds(srcShot?.bounds) ? srcShot.bounds : knownWindowBounds;
    if (!validBounds(fallbackBounds)) return null;

    const bytes = await readExistingImageBytes(existingImageBuffer, existingImagePath, this.localPath);
    if (request?.cancelled) throw new Error('COMPUTER_USE_CANCELLED');
    if (!bytes) return null;

    const pngSize = pngDimensions(bytes);
    if (pngSize && srcShot) {
      if (Number.isFinite(srcShot.width) && srcShot.width > 0 && srcShot.width !== pngSize.width) return null;
      if (Number.isFinite(srcShot.height) && srcShot.height > 0 && srcShot.height !== pngSize.height) return null;
    }

    const derivedScale = pngSize && fallbackBounds.width > 0
      ? Number((pngSize.width / fallbackBounds.width).toFixed(6))
      : undefined;
    const reusedShot = {
      ...(srcShot ?? {}),
      method: srcShot ? srcShot.method : 'printwindow',
      bounds: { x: fallbackBounds.x, y: fallbackBounds.y, width: fallbackBounds.width, height: fallbackBounds.height },
      ...(pngSize && !(Number.isFinite(srcShot?.width) && srcShot.width > 0) ? { width: pngSize.width } : {}),
      ...(pngSize && !(Number.isFinite(srcShot?.height) && srcShot.height > 0) ? { height: pngSize.height } : {}),
      ...(derivedScale && !(Number.isFinite(srcShot?.imageScale) && srcShot.imageScale > 0) ? { imageScale: derivedScale } : {}),
      buffer: bytes,
      base64: undefined,
      path: undefined,
    };
    const reusedRaw = {
      targetResponsive: result?.targetResponsive,
      windowObservation: {
        ...(srcWin ?? {}),
        hwnd: Number(srcWin?.hwnd) || Number(target.nativeWindowHandle),
        processId: Number(srcWin?.processId) || Number(target.processId),
      },
      screenshot: reusedShot,
    };
    try {
      const frame = await observationFrame(reusedRaw, this.localPath);
      if (frame.target.nativeWindowHandle !== target.nativeWindowHandle || frame.target.processId !== target.processId) {
        return null;
      }
      return frame;
    } catch {
      return null;
    }
  }
  async observe(result,target,request,region,useOcr=true,explicit=false,options=undefined) {
    try {
      if (request?.cancelled) throw new Error('COMPUTER_USE_CANCELLED');
      if (region !== undefined && region !== null && !validVisualRegion(region)) {
        throw new Error('Invalid visualRegion: expected [left, top, right, bottom] fractions in 0..1 with left < right and top < bottom.');
      }
      const opts = options && typeof options === 'object' ? options : undefined;
      const rawMaxWaitMs = opts?.maxWaitMs !== undefined ? opts.maxWaitMs : request?.maxWaitMs;
      const hasMaxWaitMs =
        rawMaxWaitMs !== undefined &&
        rawMaxWaitMs !== null &&
        rawMaxWaitMs !== '' &&
        typeof rawMaxWaitMs !== 'boolean' &&
        Number.isFinite(Number(rawMaxWaitMs));
      const waitLimit = hasMaxWaitMs
        ? Math.max(0, Number(rawMaxWaitMs))
        : (explicit ? 90000 : this.waitMs);
      const skipWait = Boolean(opts?.skipWait !== undefined ? opts.skipWait : request?.skipWait);
      const existingImagePath = opts?.existingImagePath !== undefined ? opts.existingImagePath : request?.existingImagePath;
      const existingImageBuffer = opts?.existingImageBuffer !== undefined ? opts.existingImageBuffer : request?.existingImageBuffer;

      const validRegion = validVisualRegion(region) ? region : undefined;
      const knownWindowBounds = extractWindowBounds(result);
      const requestedClip = validRegion && knownWindowBounds ? buildVisualRegionClip(validRegion, knownWindowBounds) : null;
      const captureOptions = validRegion
        ? {
            region: validRegion,
            ...(requestedClip ? { clip: requestedClip } : {}),
            ...(knownWindowBounds ? { windowBounds: knownWindowBounds } : {}),
          }
        : undefined;
      const reusedFrame = await this.tryReuseFrame(result, target, request, {
        validRegion,
        knownWindowBounds,
        requestedClip,
        existingImagePath,
        existingImageBuffer,
      });
      const frame = reusedFrame ?? await this.frame(target,request,captureOptions);
      const isPreCropped = Boolean(
        validRegion && (
          frame.cropped ||
          (requestedClip && knownWindowBounds &&
            !boundsRoughlyEqual(requestedClip, knownWindowBounds) &&
            boundsRoughlyEqual(frame.bounds, requestedClip))
        )
      );
      const b=frame.bounds;
      const area = isPreCropped
        ? { x: frame.origin.x, y: frame.origin.y, width: b.width, height: b.height }
        : (validRegion
            ? {x:b.x+validRegion[0]*b.width,y:b.y+validRegion[1]*b.height,width:(validRegion[2]-validRegion[0])*b.width,height:(validRegion[3]-validRegion[1])*b.height}
            : b);
      const parserRegion = isPreCropped ? undefined : validRegion;
      const effectiveWindowBounds = frame.sourceBounds ?? knownWindowBounds ?? (!isPreCropped ? b : null);
      const ocrClip = isPreCropped
        ? (frame.clip ?? { x: area.x, y: area.y, width: area.width, height: area.height })
        : (requestedClip ?? (validRegion && effectiveWindowBounds ? buildVisualRegionClip(validRegion, effectiveWindowBounds) : null));
      const ocrOptions = validRegion
        ? {
            region: validRegion,
            ...(ocrClip ? { clip: ocrClip } : {}),
            ...(effectiveWindowBounds ? { windowBounds: effectiveWindowBounds } : {}),
          }
        : undefined;
      const cacheKey=JSON.stringify([frame.key,isPreCropped ? null : region,useOcr]);
      const known=nativeBoxes(result);
      const layout=JSON.stringify(known.map(box=>relativeBox(box,area)));
      let entry=this.frames.get(cacheKey);
      if (entry && (Date.now()>entry.expires || (result.tree && entry.layout!==layout))) { this.frames.delete(cacheKey); entry=undefined; }
      if (!entry && this.failure && Date.now()<this.failure.until) throw new Error(this.failure.message);
      if (!entry && this.work?.key!==cacheKey) {
        if (this.work) return {status:'busy'};
        const job=(async()=>{
          if (typeof this.parser?.ensureWorker === 'function') this.parser.ensureWorker();
          const ocrRows=[];
          if (useOcr && this.readOcr) {
            // OCR and model detections must refer to the same window image.
            try {
              const ocr = ocrOptions
                ? await this.readOcr(frame.target,request,ocrOptions)
                : await this.readOcr(frame.target,request);
              if ((await this.frame(frame.target,request,captureOptions)).key===frame.key) {
                for (const line of listOf(ocr?.lines).slice(0,64)) {
                  const lb=line.boundingBox, s=area;
                  if (!lb || !line.text || ![lb.x,lb.y,lb.width,lb.height].every(Number.isFinite) ||
                      lb.width<=0 || lb.height<=0 ||
                      lb.x < s.x - OCR_EDGE_TOLERANCE_PX || lb.y < s.y - OCR_EDGE_TOLERANCE_PX ||
                      lb.x + lb.width > s.x + s.width + OCR_EDGE_TOLERANCE_PX ||
                      lb.y + lb.height > s.y + s.height + OCR_EDGE_TOLERANCE_PX) continue;
                  const clampedX = Math.max(s.x, lb.x);
                  const clampedY = Math.max(s.y, lb.y);
                  const clampedR = Math.min(s.x + s.width, lb.x + lb.width);
                  const clampedB = Math.min(s.y + s.height, lb.y + lb.height);
                  if (clampedR <= clampedX || clampedB <= clampedY) continue;
                  ocrRows.push({
                    source:'ocr',controlType:'Text',labelSource:'ocr',id:'visual-'+randomUUID(),
                    name:String(line.text).slice(0,160),
                    boundingBox:{x:clampedX,y:clampedY,width:clampedR-clampedX,height:clampedB-clampedY}
                  });
                }
              }
            } catch (err) { if (request?.cancelled) throw err; }
          }
          if (request?.cancelled) throw new Error('COMPUTER_USE_CANCELLED');
          const words=ocrRows.map(row=>({text:row.name,box:relativeBox(row.boundingBox,area)}));
          const {controls,device}=await this.parser.parse(frame.bytes,parserRegion,known.map(box=>relativeBox(box,area)),words,request);
          const detected=displayControls(controls,area);
          const text=ocrRows.filter(n=>n.name.trim().length!==1 || !detected.some(c=>c.labelSource==='windowsGlyph' && sameBox(n.boundingBox,c.boundingBox)));
          const icons=detected.filter(c=>!text.some(n=>sameBox(n.boundingBox,c.boundingBox)));
          const controlsForFrame = [...text, ...icons];
          const frameBounds = isPreCropped ? area : b;
          const pixels = windowPixels(frame.bytes);
          const regions = pixels ? controlsForFrame.map(control => controlRegion(pixels, frameBounds, control.boundingBox)) : [];
          const regionSummary = shouldBuildRegionSummary(frameBounds, frame.imageScale ?? 1, { cropped: isPreCropped })
            ? buildRegionSummary({
                pixels,
                bounds: frameBounds,
                sourceBounds: effectiveWindowBounds ?? frameBounds,
                imageScale: frame.imageScale ?? 1,
                uiaBoxes: known,
              })
            : undefined;
          const storedCaptureOptions = isPreCropped
            ? {
                ...(validRegion ? { region: validRegion } : {}),
                clip: { x: frameBounds.x, y: frameBounds.y, width: frameBounds.width, height: frameBounds.height },
                ...(effectiveWindowBounds ? { windowBounds: effectiveWindowBounds } : {}),
              }
            : undefined;
          const value={
            controls:controlsForFrame,regions,device,target:frame.target,bounds:frameBounds,
            digest:frame.digest,imageScale:frame.imageScale,scaleX:frame.scaleX,scaleY:frame.scaleY,
            method:frame.method,layout,
            cropped:isPreCropped,
            captureOptions:storedCaptureOptions,
            region:validRegion,
            windowBounds:effectiveWindowBounds,
            ...(regionSummary ? { regionSummary } : {}),
            expires:Date.now()+120000
          };
          this.frames.set(cacheKey,value);
          if (this.frames.size>4) this.frames.delete(this.frames.keys().next().value);
          return value;
        })().catch(err=>{
          if (!request?.cancelled) this.failure={message:err.message,until:Date.now()+15000};
          throw err;
        }).finally(()=>{this.work=undefined;});
        // Prevent Node unhandledRejection when caller skips waiting or times out before background job settles.
        job.catch(() => {});
        this.work={key:cacheKey,job};
      }
      if (!entry) {
        if (skipWait || waitLimit <= 0) {
          return {status:'loading',hint:'Local model is processing this window. Observe it again.'};
        }
        let timer;
        try {
          entry=await Promise.race([
            this.work.job,
            new Promise(resolve=>{ timer=setTimeout(resolve,waitLimit); })
          ]);
        }
        finally { clearTimeout(timer); }
      }
      if (!entry) return {status:'loading',hint:'Local model is processing this window. Observe it again.'};
      if (request?.cancelled) throw new Error('COMPUTER_USE_CANCELLED');
      if (explicit) entry.controls=entry.controls.map(c=>({...c,id:'visual-'+randomUUID()}));
      return {status:'ready',device:entry.device,
        ...(entry.regionSummary ? { regionSummary: entry.regionSummary } : {}),
        controls:entry.controls.filter(c=>{
        const b=c.boundingBox, x=b.x+b.width/2, y=b.y+b.height/2;
        return !known.some(n=>sameBox(n,b) || (x>=n.x && x<n.x+n.width && y>=n.y && y<n.y+n.height));
      })};
    } catch (err) {
      if (request?.cancelled) throw err;
      return {status:'unavailable',reason:String(err.message).slice(0,500)};
    }
  }
  async resolve(action,args,request) {
    if (!['click','double_click','element_info'].includes(action)) throw new Error('WCU_VISUAL_ACTION: visual controls support element_info, click and double_click.');
    if (args.x!==undefined || args.y!==undefined || args.windowTitle!==undefined || args.observationToken!==undefined ||
        args.activate) throw new Error('WCU_VISUAL_TARGET: use the visual ID with its original window.');
    for (const entry of this.frames.values()) {
      const index = entry.controls.findIndex(c => c.id === args.elementId);
      if (index < 0 || Date.now() > entry.expires) continue;
      const control = entry.controls[index], region = entry.regions[index];
      for (const key of ['nativeWindowHandle','processId']) if (args[key]!==undefined && Number(args[key])!==entry.target[key]) throw stale();
      let frame;
      try { frame = await this.frame(entry.target,request,entry.captureOptions); }
      catch (error) { if (request?.cancelled) throw error; else throw stale(); }
      const frameBounds = entry.cropped
        ? { x: frame.origin.x, y: frame.origin.y, width: frame.bounds.width, height: frame.bounds.height }
        : frame.bounds;
      const scaleDiff = Math.abs(Number(frame.imageScale ?? 1) - Number(entry.imageScale ?? 1));
      if (frameBounds.width!==entry.bounds.width || frameBounds.height!==entry.bounds.height ||
          scaleDiff > SCALE_EPSILON || frame.method!==entry.method || request?.cancelled || Date.now()>entry.expires) throw stale();
      if (entry.cropped && entry.windowBounds && frame.sourceBounds &&
          (frame.sourceBounds.width !== entry.windowBounds.width || frame.sourceBounds.height !== entry.windowBounds.height)) {
        throw stale();
      }
      if (frame.digest !== entry.digest) {
        const pixels = region && windowPixels(frame.bytes);
        if (!pixels || pixels.width !== region.imageWidth || pixels.height !== region.imageHeight || regionDigest(pixels, region) !== region.digest) throw stale();
      }
      const shiftX = frameBounds.x - entry.bounds.x;
      const shiftY = frameBounds.y - entry.bounds.y;
      const box={...control.boundingBox,x:control.boundingBox.x+shiftX,y:control.boundingBox.y+shiftY};
      const x=box.x+Math.floor(box.width/2), y=box.y+Math.floor(box.height/2);
      const {elementId,...rest}=args;
      const windowBounds = frame.sourceBounds
        ?? (entry.windowBounds ? { ...entry.windowBounds, x: entry.windowBounds.x + shiftX, y: entry.windowBounds.y + shiftY } : null);
      const guard = {
        digest: frame.digest,
        region,
        imageScale: frame.imageScale,
        ...(Number.isFinite(frame.scaleX) && frame.scaleX > 0 ? { scaleX: frame.scaleX } : {}),
        ...(Number.isFinite(frame.scaleY) && frame.scaleY > 0 ? { scaleY: frame.scaleY } : {}),
        width: frameBounds.width,
        height: frameBounds.height,
        dx: x - frameBounds.x,
        dy: y - frameBounds.y,
        expires: entry.expires,
        pid: entry.target.processId,
        ...(entry.cropped ? {
          clip: { x: frameBounds.x, y: frameBounds.y, width: frameBounds.width, height: frameBounds.height },
          clipSpace: 'screen',
          maxWidth: Math.max(3840, frame.imageWidth || 0, frameBounds.width),
          ...(entry.region ? { visualRegion: entry.region } : {}),
          ...(windowBounds ? {
            windowBounds: { x: windowBounds.x, y: windowBounds.y, width: windowBounds.width, height: windowBounds.height },
            windowLocalClip: {
              x: frameBounds.x - windowBounds.x,
              y: frameBounds.y - windowBounds.y,
              width: frameBounds.width,
              height: frameBounds.height,
            },
            windowDx: x - windowBounds.x,
            windowDy: y - windowBounds.y,
          } : {}),
        } : {}),
      };
      return {control:{...control,boundingBox:box},args:{...rest,...entry.target,x,y,
        ...(frame.token && {observationToken:frame.token}),dispatch:args.dispatch==='foreground'?'foreground':'background',
        _visualGuard:guard}};
    }
    throw stale();
  }
}
