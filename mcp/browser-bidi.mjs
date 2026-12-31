import { readSafeValue } from './page-values.mjs';
import { assertBrowserUrl, assertUpload, isBlockedRuntimeRequestUrl, isPrivacyCurtainEnabled, canonicalFileUrl, sanitizePublicDownloadUrl, browserChildEnv } from './policy.mjs';
// Experimental Gecko lane. Own a fresh browser, or connect only to an endpoint
// explicitly configured by the user. DOM semantics approximate, not replace, AX.
import { execFile, spawn } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { existsSync, readFileSync, mkdirSync, mkdtempSync, writeFileSync, rmSync, openSync, closeSync, statSync, lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import zlib, { deflateSync, inflateSync } from 'node:zlib';
import { pluginDataRoot } from './data-paths.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import {
  BIDI_DOM_HELPERS,
  domOutline,
  domExtractContent,
  domElement,
  domElementAtPoint,
  domExtractStructuredExcerpt,
  domFocused,
  domInspectFocus,
  domDocumentState,
  domScrollContainerMetrics,
  domScrollFindVisible,
  domSettleQuiet,
  selectOption,
  sanitizeInvisibleTextBidi,
  hasLayoutRootBidi,
  isSubtreeHiddenBidi,
  isSelfTextHiddenBidi,
  collectVisibleTextBidi,
  inspectElementSensitivityBidi,
  detectVisuallyDisabledConflictBidi,
  detectAxLabelDivergenceBidi,
} from './browser-bidi-dom.mjs';
import { acquireProfileLock } from './browser-profile-lock.mjs';
import { BROWSER_ERROR_CODES, BrowserActionError, buildMetaV7 } from './browser-errors.mjs';
import { buildCoverageMeta, diffOutlineLines } from './browser-outline.mjs';
import { extractArticleFromOutline, redactSensitiveUrlSecrets } from './browser-diagnostics.mjs';
import { sanitizeInvisibleText, detectDarkPatternCheckboxes } from './invisible-text-guard.mjs';
import { getRegistrableDomain } from './public-suffix-list.mjs';
import { RequestTracker, settleTierForAction } from './browser-settle.mjs';
import { snapshotFileSignature } from './artifact-bridge.mjs';
import * as visualControls from './visual-controls.mjs';

export const GECKO_APP_ID = '{ec8030f7-c20a-464f-9b0e-13a3a9e97384}';
export const BIDI_UNSUPPORTED_BATCH_ACTIONS = Object.freeze(new Set(['locate', 'drag', 'activate_window', 'expect', 'target']));
const MAX_BIDI_BACKTRACK_STEPS = 5;
const MAX_BIDI_FRAMES = 64;
const BIDI_SUBFRAME_CONCURRENCY = 4;
const DEFAULT_BIDI_SUBFRAME_TIMEOUT_MS = 2500;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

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

function pngPaeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePngScanlines(pngBuffer) {
  if (!Buffer.isBuffer(pngBuffer) || pngBuffer.length < 33 || !pngBuffer.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  let width = 0, height = 0, bitDepth = 0, colorType = -1, interlace = 0;
  const idatParts = [];
  let off = 8;
  while (off + 12 <= pngBuffer.length) {
    const len = pngBuffer.readUInt32BE(off);
    const type = pngBuffer.toString('ascii', off + 4, off + 8);
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > pngBuffer.length) return null;
    if (type === 'IHDR' && len >= 13) {
      width = pngBuffer.readUInt32BE(dataStart);
      height = pngBuffer.readUInt32BE(dataStart + 4);
      bitDepth = pngBuffer[dataStart + 8];
      colorType = pngBuffer[dataStart + 9];
      interlace = pngBuffer[dataStart + 12];
    } else if (type === 'IDAT') {
      idatParts.push(pngBuffer.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    off = dataEnd + 4;
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 ? 1 : 0;
  if (!width || !height || bitDepth !== 8 || interlace !== 0 || !channels || !idatParts.length || width * height > 16_777_216) return null;
  const stride = width * channels;
  const rowSize = stride + 1;
  const expectedLen = rowSize * height;
  let rows;
  try {
    rows = inflateSync(Buffer.concat(idatParts), { maxOutputLength: expectedLen });
  } catch {
    return null;
  }
  if (rows.length !== expectedLen) return null;
  for (let y = 0; y < height; y++) {
    const start = y * rowSize + 1;
    const filter = rows[start - 1];
    if (filter === 0) continue;
    if (filter > 4) return null;
    for (let x = 0; x < stride; x++) {
      const i = start + x;
      const left = x >= channels ? rows[i - channels] : 0;
      const above = y ? rows[i - rowSize] : 0;
      const diag = y && x >= channels ? rows[i - rowSize - channels] : 0;
      const pred = filter === 1 ? left : filter === 2 ? above : filter === 3 ? (left + above) >> 1 : pngPaeth(left, above, diag);
      rows[i] = (rows[i] + pred) & 0xff;
    }
  }
  return { width, height, channels, colorType, rowSize, rows };
}

function makePngChunk(type, data) {
  const chunk = Buffer.allocUnsafe(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 'ascii');
  if (data.length > 0) data.copy(chunk, 8);
  chunk.writeUInt32BE(computeCrc32(chunk.subarray(4, chunk.length - 4)), chunk.length - 4);
  return chunk;
}

const MAX_SCALED_PNG_WIDTH = 7680;
const MAX_SCALED_PNG_HEIGHT = 16384;
const MAX_SCALED_PNG_PIXELS = 16_000_000;

function clampScaledDimensions(targetW, targetH) {
  let w = Math.max(1, Math.round(targetW));
  let h = Math.max(1, Math.round(targetH));
  let capFactor = 1;
  if (w > MAX_SCALED_PNG_WIDTH) capFactor = Math.min(capFactor, MAX_SCALED_PNG_WIDTH / w);
  if (h > MAX_SCALED_PNG_HEIGHT) capFactor = Math.min(capFactor, MAX_SCALED_PNG_HEIGHT / h);
  if (w * h * capFactor * capFactor > MAX_SCALED_PNG_PIXELS) {
    capFactor = Math.min(capFactor, Math.sqrt(MAX_SCALED_PNG_PIXELS / (w * h)));
  }
  if (capFactor < 1) {
    w = Math.max(1, Math.floor(w * capFactor));
    h = Math.max(1, Math.floor(h * capFactor));
  }
  return { width: w, height: h };
}

function scalePngBuffer(pngBuffer, targetWidth, targetHeight) {
  const origWidth = pngBuffer.readUInt32BE(16);
  const origHeight = pngBuffer.readUInt32BE(20);
  if (!Number.isFinite(targetWidth) || targetWidth <= 0 || !Number.isFinite(targetHeight) || targetHeight <= 0) {
    return { resized: false, buffer: pngBuffer, width: origWidth, height: origHeight, sourceWidth: origWidth, sourceHeight: origHeight, imageScale: 1 };
  }
  const { width: targetW, height: targetH } = clampScaledDimensions(targetWidth, targetHeight);
  if (targetW === origWidth && targetH === origHeight) {
    return { resized: false, buffer: pngBuffer, width: origWidth, height: origHeight, sourceWidth: origWidth, sourceHeight: origHeight, imageScale: 1 };
  }
  const decoded = decodePngScanlines(pngBuffer);
  if (!decoded || (decoded.channels !== 3 && decoded.channels !== 4)) {
    return { resized: false, buffer: pngBuffer, width: origWidth, height: origHeight, sourceWidth: origWidth, sourceHeight: origHeight, imageScale: 1 };
  }
  const ch = decoded.channels;
  const dstRowSize = targetW * ch + 1;
  const dstRows = Buffer.allocUnsafe(dstRowSize * targetH);
  if (targetW <= decoded.width && targetH <= decoded.height) {
    const scaleX = decoded.width / targetW;
    const scaleY = decoded.height / targetH;
    for (let dy = 0; dy < targetH; dy++) {
      const dstStart = dy * dstRowSize;
      dstRows[dstStart] = 0;
      const sy0 = Math.floor(dy * scaleY);
      const sy1 = Math.min(decoded.height, Math.max(sy0 + 1, Math.ceil((dy + 1) * scaleY)));
      for (let dx = 0; dx < targetW; dx++) {
        const sx0 = Math.floor(dx * scaleX);
        const sx1 = Math.min(decoded.width, Math.max(sx0 + 1, Math.ceil((dx + 1) * scaleX)));
        const yStep = Math.max(1, Math.floor((sy1 - sy0) / 4));
        const xStep = Math.max(1, Math.floor((sx1 - sx0) / 4));
        let c0 = 0, c1 = 0, c2 = 0, c3 = 0, count = 0;
        for (let sy = sy0; sy < sy1; sy += yStep) {
          const srcRow = sy * decoded.rowSize + 1;
          for (let sx = sx0; sx < sx1; sx += xStep) {
            const p = srcRow + sx * ch;
            c0 += decoded.rows[p];
            c1 += decoded.rows[p + 1];
            c2 += decoded.rows[p + 2];
            if (ch === 4) c3 += decoded.rows[p + 3];
            count++;
          }
        }
        const dOff = dstStart + 1 + dx * ch;
        dstRows[dOff] = Math.round(c0 / count);
        dstRows[dOff + 1] = Math.round(c1 / count);
        dstRows[dOff + 2] = Math.round(c2 / count);
        if (ch === 4) dstRows[dOff + 3] = Math.round(c3 / count);
      }
    }
  } else {
    // Pixel-center-aligned bilinear resampling (supports crisp upscaling & mixed scaling with zero phase shift)
    const x0Arr = new Int32Array(targetW);
    const x1Arr = new Int32Array(targetW);
    const wxArr = new Float32Array(targetW);
    const xRatio = decoded.width / targetW;
    const maxSrcX = decoded.width - 1;
    for (let dx = 0; dx < targetW; dx++) {
      const fx = Math.min(maxSrcX, Math.max(0, (dx + 0.5) * xRatio - 0.5));
      const x0 = Math.floor(fx);
      x0Arr[dx] = x0;
      x1Arr[dx] = Math.min(maxSrcX, x0 + 1);
      wxArr[dx] = fx - x0;
    }
    const yRatio = decoded.height / targetH;
    const maxSrcY = decoded.height - 1;
    for (let dy = 0; dy < targetH; dy++) {
      const dstStart = dy * dstRowSize;
      dstRows[dstStart] = 0;
      const fy = Math.min(maxSrcY, Math.max(0, (dy + 0.5) * yRatio - 0.5));
      const y0 = Math.floor(fy);
      const y1 = Math.min(maxSrcY, y0 + 1);
      const wy = fy - y0;
      const invWy = 1 - wy;
      const row0 = y0 * decoded.rowSize + 1;
      const row1 = y1 * decoded.rowSize + 1;
      for (let dx = 0; dx < targetW; dx++) {
        const wx = wxArr[dx];
        const invWx = 1 - wx;
        const w00 = invWx * invWy;
        const w10 = wx * invWy;
        const w01 = invWx * wy;
        const w11 = wx * wy;
        const p00 = row0 + x0Arr[dx] * ch;
        const p10 = row0 + x1Arr[dx] * ch;
        const p01 = row1 + x0Arr[dx] * ch;
        const p11 = row1 + x1Arr[dx] * ch;
        const dOff = dstStart + 1 + dx * ch;
        dstRows[dOff] = Math.round(decoded.rows[p00] * w00 + decoded.rows[p10] * w10 + decoded.rows[p01] * w01 + decoded.rows[p11] * w11);
        dstRows[dOff + 1] = Math.round(decoded.rows[p00 + 1] * w00 + decoded.rows[p10 + 1] * w10 + decoded.rows[p01 + 1] * w01 + decoded.rows[p11 + 1] * w11);
        dstRows[dOff + 2] = Math.round(decoded.rows[p00 + 2] * w00 + decoded.rows[p10 + 2] * w10 + decoded.rows[p01 + 2] * w01 + decoded.rows[p11 + 2] * w11);
        if (ch === 4) {
          dstRows[dOff + 3] = Math.round(decoded.rows[p00 + 3] * w00 + decoded.rows[p10 + 3] * w10 + decoded.rows[p01 + 3] * w01 + decoded.rows[p11 + 3] * w11);
        }
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(targetW, 0);
  ihdr.writeUInt32BE(targetH, 4);
  ihdr[8] = 8;
  ihdr[9] = ch === 4 ? 6 : 2;
  const idat = deflateSync(dstRows, { level: 1 });
  const outBuf = Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
  const imageScale = Number((targetW / decoded.width).toFixed(6));
  return {
    resized: true,
    buffer: outBuf,
    width: targetW,
    height: targetH,
    sourceWidth: decoded.width,
    sourceHeight: decoded.height,
    imageScale,
  };
}

function computeBidiPngDHash(pngBuffer) {
  if (typeof visualControls.computePngDHash === 'function') {
    const sharedHash = visualControls.computePngDHash(pngBuffer);
    if (typeof sharedHash === 'string' && /^[0-9a-f]{16}$/i.test(sharedHash)) {
      return sharedHash.toLowerCase();
    }
  }
  const buf = Buffer.isBuffer(pngBuffer) ? pngBuffer : Buffer.from(pngBuffer ?? '');
  const decoded = decodePngScanlines(buf);
  if (decoded) {
    const grid = new Float64Array(72);
    for (let by = 0; by < 8; by++) {
      const y = Math.min(decoded.height - 1, Math.floor(((by + 0.5) * decoded.height) / 8));
      const rowOff = y * decoded.rowSize + 1;
      for (let bx = 0; bx < 9; bx++) {
        const x0 = Math.floor((bx * decoded.width) / 9);
        const x1 = Math.max(x0 + 1, Math.floor(((bx + 1) * decoded.width) / 9));
        const step = Math.max(1, Math.floor((x1 - x0) / 16));
        let sum = 0, count = 0;
        for (let x = x0; x < x1; x += step) {
          const p = rowOff + x * decoded.channels;
          const lum = decoded.channels >= 3
            ? (77 * decoded.rows[p] + 150 * decoded.rows[p + 1] + 29 * decoded.rows[p + 2]) >> 8
            : decoded.rows[p];
          sum += lum;
          count++;
        }
        grid[by * 9 + bx] = count ? sum / count : 0;
      }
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
}

export function hammingDistanceHex64(a, b) {
  if (typeof visualControls.hammingDistanceHex === 'function') {
    return visualControls.hammingDistanceHex(a, b);
  }
  if (typeof a !== 'string' || typeof b !== 'string' || !/^[0-9a-f]{16}$/i.test(a) || !/^[0-9a-f]{16}$/i.test(b)) {
    return 64;
  }
  let x = BigInt('0x' + a) ^ BigInt('0x' + b);
  let dist = 0;
  while (x > 0n) {
    x &= x - 1n;
    dist++;
  }
  return dist;
}

function bidiHeadersToObject(headers) {
  if (!Array.isArray(headers)) return {};
  const out = {};
  for (const h of headers) {
    if (!h || typeof h.name !== 'string') continue;
    const val = typeof h.value === 'string' ? h.value : (typeof h.value?.value === 'string' ? h.value.value : '');
    out[h.name.toLowerCase()] = val;
  }
  return out;
}

function parseContentDispositionInfo(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return { filename: '', hasFilenameParam: false };
  const params = [];
  let cur = '';
  let inQuotes = false;
  let esc = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inQuotes) {
      if (esc) { cur += ch; esc = false; }
      else if (ch === '\\') { cur += ch; esc = true; }
      else if (ch === '"') { cur += ch; inQuotes = false; }
      else cur += ch;
    } else if (ch === '"') {
      cur += ch;
      inQuotes = true;
    } else if (ch === ';') {
      params.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  params.push(cur);
  let starVal = '';
  let plainVal = '';
  let hasFilenameParam = false;
  for (let i = 1; i < params.length; i++) {
    const seg = params[i].trim();
    if (!seg) continue;
    const eq = seg.indexOf('=');
    if (eq <= 0) continue;
    const key = seg.slice(0, eq).trim().toLowerCase();
    let val = seg.slice(eq + 1).trim();
    if ((key === 'filename*' || key === 'filename') && val) hasFilenameParam = true;
    if (key === 'filename*' && !starVal) {
      if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
      const m = /^([^']*)'[^']*'(.*)$/.exec(val);
      if (m) {
        const charset = m[1].trim().toLowerCase();
        const encoded = m[2];
        try {
          if (!charset || charset === 'utf-8' || charset === 'utf8') {
            starVal = decodeURIComponent(encoded);
          } else if (charset === 'iso-8859-1' || charset === 'latin1' || charset === 'us-ascii' || charset === 'ascii') {
            starVal = encoded.replace(/%([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
          }
        } catch { }
      }
    } else if (key === 'filename' && !plainVal) {
      if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
        plainVal = val.slice(1, -1).replace(/\\(.)/g, '$1');
      } else {
        plainVal = val;
      }
    }
  }
  const chosen = (starVal || plainVal).replace(/[\r\n\0]/g, '').trim();
  if (!chosen) return { filename: '', hasFilenameParam };
  const base = chosen.split(/[\\/]/).pop()?.trim() ?? '';
  if (!base || base === '.' || base === '..') return { filename: '', hasFilenameParam };
  return { filename: base.slice(0, 260), hasFilenameParam };
}

export function parseContentDispositionFilename(raw) {
  return parseContentDispositionInfo(raw).filename;
}

function parseContentDispositionFromBidiHeaders(headers) {
  if (!Array.isArray(headers)) return { filename: '', hasFilenameParam: false };
  let sawParam = false;
  for (const h of headers) {
    if (!h || typeof h.name !== 'string' || h.name.toLowerCase() !== 'content-disposition') continue;
    let raw = '';
    if (typeof h.value === 'string') {
      raw = h.value;
    } else if (h.value && typeof h.value === 'object') {
      if (h.value.type === 'base64' && typeof h.value.value === 'string') {
        try { raw = Buffer.from(h.value.value, 'base64').toString('latin1'); } catch { raw = ''; }
      } else if (typeof h.value.value === 'string') {
        raw = h.value.value;
      }
    }
    const info = parseContentDispositionInfo(raw);
    if (info.hasFilenameParam) sawParam = true;
    if (info.filename) return { filename: info.filename, hasFilenameParam: true };
  }
  return { filename: '', hasFilenameParam: sawParam };
}

function bidiResourceType(params) {
  if (params?.navigation) return 'Document';
  const initType = String(params?.initiator?.type ?? '').toLowerCase();
  if (initType === 'xmlhttprequest') return 'XHR';
  if (initType === 'fetch') return 'Fetch';
  const dest = String(params?.request?.destination ?? '').toLowerCase();
  if (dest === 'document') return 'Document';
  if (dest === '' && initType === 'script') return 'Fetch';
  return 'Other';
}

const fail = (code, detail) => { throw new Error(`${code}: ${detail}`); };
const check = request => { if (request?.cancelled) fail('COMPUTER_USE_CANCELLED', 'cancelled'); };
const BIDI_PASSTHROUGH_ERROR_RE = /^(?:BROWSER_ELEMENT_STALE\b|BROWSER_TIMEOUT\b|BROWSER_DISCONNECTED\b|WCU_|BROWSER_POLICY|COMPUTER_USE_CANCELLED\b)/;
function isBidiPassthroughError(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  const msg = String(error?.message ?? '');
  return BIDI_PASSTHROUGH_ERROR_RE.test(code) || BIDI_PASSTHROUGH_ERROR_RE.test(msg);
}
function createBidiStaleNodeError(bidiErr, detailMessage = '') {
  const errType = String(bidiErr ?? '').trim().toLowerCase();
  return new BrowserActionError(
    BROWSER_ERROR_CODES.ELEMENT_STALE,
    `element is no longer in this document (${bidiErr}: ${detailMessage || 'node gone'}); read the page again`,
    {
      phase: 'pre_dispatch',
      backend: 'bidi',
      dispatch: 'not_sent',
      outcome: 'rejected',
      reason: errType === 'no such handle' ? 'bidi_handle_stale' : 'bidi_node_stale',
      retryable: true,
      suggestedAction: 'reread_page_and_retry',
    },
  );
}
function normalizeBidiRpcError(error) {
  if (!error) return error;
  const msg = String(error?.message ?? '');
  const m = /^BROWSER_BIDI_ERROR:\s*(no such (?:node|handle))\s*:\s*([\s\S]*)$/i.exec(msg);
  if (m) return createBidiStaleNodeError(m[1], m[2].trim());
  return error;
}
const READ_SAFE_SRC = readSafeValue.toString();
const DOM_HELPERS_SRC = BIDI_DOM_HELPERS.map(fn => fn.toString()).join('\n');
const wrappedBidiFns = new WeakMap();
export const IS_FOCUSED_FAST_DECL = `function(expectedDocId){const el=this;if(!el||!el.isConnected)return false;const topDoc=typeof document!=='undefined'?document:null;const d=el.ownerDocument||topDoc;if(!d||('defaultView' in d&&!d.defaultView))return false;const topId=topDoc&&topDoc.__dshBidiDocId||null;const ownId=d.__dshBidiDocId||null;if(expectedDocId){if(d===topDoc){if(ownId&&ownId!==expectedDocId)return false;}else{if(topId&&topId!==expectedDocId&&(!ownId||ownId!==expectedDocId))return false;if(!topId&&ownId&&ownId!==expectedDocId)return false;}}const target=el.tagName==='LABEL'&&el.control?el.control:el;let a=(topDoc||d).activeElement;for(let i=0;i<16&&a;i++){if(a.shadowRoot&&a.shadowRoot.activeElement&&a.shadowRoot.activeElement!==a){a=a.shadowRoot.activeElement;continue;}const t=String(a.tagName||'').toUpperCase();if(t==='IFRAME'||t==='FRAME'){let cd=null;try{cd=a.contentDocument||a.contentWindow&&a.contentWindow.document||null;}catch{return false;}if(!cd||!cd.activeElement||cd.activeElement===a)return false;a=cd.activeElement;continue;}break;}return a===target;}`;
// Read-only BiDi screenshot metadata & live password-rect collector (never reads .value or text content).
const BIDI_COLLECT_SCREENSHOT_META_DECL = `function(fullPage, wantPasswordRects) {
  const docEl = document.documentElement;
  const body = document.body;
  const vw = Math.max(0, Number(window.innerWidth) || Number(docEl?.clientWidth) || 0);
  const vh = Math.max(0, Number(window.innerHeight) || Number(docEl?.clientHeight) || 0);
  const clw = Math.max(0, Number(docEl?.clientWidth) || vw);
  const clh = Math.max(0, Number(docEl?.clientHeight) || vh);
  const contentWidth = Math.max(vw, Number(docEl?.scrollWidth) || 0, Number(body?.scrollWidth) || 0);
  const contentHeight = Math.max(vh, Number(docEl?.scrollHeight) || 0, Number(body?.scrollHeight) || 0);
  const scrollX = Number(window.scrollX ?? window.pageXOffset ?? docEl?.scrollLeft ?? 0) || 0;
  const scrollY = Number(window.scrollY ?? window.pageYOffset ?? docEl?.scrollTop ?? 0) || 0;
  const dpr = Number(window.devicePixelRatio) || 1;
  const passwordRects = [];
  if (wantPasswordRects) {
    const SENSITIVE_AC_RE = /^(?:current-password|new-password|one-time-code|webauthn|cc-.*)$/i;
    const INLINE_TS_RE = /(?:^|[;\\s])(?:-webkit-)?text-security\\s*:\\s*(?!none\\b|initial\\b|unset\\b|inherit\\b)[a-z-]+/i;
    const SEL = 'input,textarea,[autocomplete],[contenteditable],[role="textbox"],[style*="text-security"]';
    const MAX_RECTS = 64;
    const seenDocs = new Set();
    const isPasswordLike = (el, win) => {
      if (!el || el.nodeType !== 1) return false;
      const tag = String(el.tagName || '').toUpperCase();
      if (tag === 'INPUT') {
        const t = String(el.type || el.getAttribute?.('type') || '').trim().toLowerCase();
        if (t === 'password') return true;
      }
      const acRaw = String(el.getAttribute?.('autocomplete') ?? '').toLowerCase();
      if (acRaw && acRaw.split(/\\s+/).some(tok => SENSITIVE_AC_RE.test(tok))) return true;
      let cs = null;
      try { cs = win?.getComputedStyle ? win.getComputedStyle(el) : null; } catch { cs = null; }
      if (cs) {
        const ts = String(
          cs.webkitTextSecurity ||
          cs.WebkitTextSecurity ||
          (typeof cs.getPropertyValue === 'function' ? (cs.getPropertyValue('-webkit-text-security') || cs.getPropertyValue('text-security')) : '') ||
          ''
        ).trim().toLowerCase();
        if (ts && ts !== 'none') return true;
      }
      const inlineTs = String(
        el.style?.webkitTextSecurity ||
        el.style?.getPropertyValue?.('-webkit-text-security') ||
        el.style?.getPropertyValue?.('text-security') ||
        ''
      ).trim().toLowerCase();
      if (inlineTs && inlineTs !== 'none') return true;
      const styleAttr = String(el.getAttribute?.('style') ?? '');
      if (styleAttr && INLINE_TS_RE.test(styleAttr)) return true;
      return false;
    };
    const isVisibleStyle = cs => {
      if (!cs) return true;
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
      const op = parseFloat(cs.opacity);
      if (Number.isFinite(op) && op <= 0.02) return false;
      return true;
    };
    const nextAncestor = cur => {
      if (!cur) return null;
      let parent = null;
      try {
        parent = cur.assignedSlot || cur.parentElement || (typeof cur.getRootNode === 'function' ? cur.getRootNode()?.host : null) || null;
      } catch { parent = null; }
      return parent && parent !== cur && parent.nodeType === 1 ? parent : null;
    };
    const hasHiddenOpacityAncestor = (el, w) => {
      for (let anc = nextAncestor(el), hop = 0; anc && hop < 12; anc = nextAncestor(anc), hop++) {
        let acs = null;
        try { acs = w?.getComputedStyle ? w.getComputedStyle(anc) : null; } catch { acs = null; }
        if (acs) {
          const aop = parseFloat(acs.opacity);
          if (Number.isFinite(aop) && aop <= 0.02) return true;
        }
      }
      return false;
    };
    const checkAxisAlignedPositive = (el, w) => {
      if (!el || !w || typeof w.getComputedStyle !== 'function') return false;
      for (let cur = el, hop = 0; cur && hop < 40; cur = nextAncestor(cur), hop++) {
        let cs = null;
        try { cs = w.getComputedStyle(cur); } catch { return false; }
        if (!cs) return false;
        const tr = String(cs.transform ?? '').trim();
        if (tr && tr !== 'none') {
          const m2 = /^matrix\\(\\s*([^)]+)\\s*\\)$/i.exec(tr);
          if (m2) {
            const p = m2[1].split(',').map(s => Number(s.trim()));
            if (p.length !== 6 || !p.every(Number.isFinite)) return false;
            if (Math.abs(p[1]) >= 1e-4 || Math.abs(p[2]) >= 1e-4 || p[0] <= 1e-4 || p[3] <= 1e-4) return false;
          } else {
            const m3 = /^matrix3d\\(\\s*([^)]+)\\s*\\)$/i.exec(tr);
            if (!m3) return false;
            const p = m3[1].split(',').map(s => Number(s.trim()));
            if (p.length !== 16 || !p.every(Number.isFinite)) return false;
            if (
              p[0] <= 1e-4 || p[5] <= 1e-4 ||
              Math.abs(p[1]) >= 1e-4 || Math.abs(p[2]) >= 1e-4 || Math.abs(p[3]) >= 1e-4 ||
              Math.abs(p[4]) >= 1e-4 || Math.abs(p[6]) >= 1e-4 || Math.abs(p[7]) >= 1e-4 ||
              Math.abs(p[8]) >= 1e-4 || Math.abs(p[9]) >= 1e-4 || Math.abs(p[11]) >= 1e-4 ||
              Math.abs(p[15] - 1) >= 1e-4
            ) {
              return false;
            }
          }
        }
        const rot = String(cs.rotate ?? '').trim().toLowerCase();
        if (rot && rot !== 'none') return false;
        const sc = String(cs.scale ?? '').trim().toLowerCase();
        if (sc && sc !== 'none') {
          const parts = sc.split(/\\s+/);
          if (!parts.length) return false;
          for (let k = 0; k < parts.length; k++) {
            const raw = parts[k];
            const num = raw.endsWith('%') ? Number(raw.slice(0, -1)) / 100 : Number(raw);
            if (!Number.isFinite(num) || num <= 1e-4) return false;
          }
        }
      }
      return true;
    };
    const pushMappedRect = (left, top, right, bottom, clipBox) => {
      if (passwordRects.length >= MAX_RECTS) return;
      if (!Number.isFinite(left) || !Number.isFinite(top) || !Number.isFinite(right) || !Number.isFinite(bottom)) return;
      if (clipBox) {
        left = Math.max(left, clipBox.left);
        top = Math.max(top, clipBox.top);
        right = Math.min(right, clipBox.right);
        bottom = Math.min(bottom, clipBox.bottom);
      }
      if (right <= left || bottom <= top) return;
      let outX = fullPage ? left + scrollX : left;
      let outY = fullPage ? top + scrollY : top;
      const outRight = fullPage ? right + scrollX : right;
      const outBottom = fullPage ? bottom + scrollY : bottom;
      if (fullPage) {
        if (outRight <= 0 || outBottom <= 0) return;
        outX = Math.max(0, outX);
        outY = Math.max(0, outY);
      }
      const outW = outRight - outX;
      const outH = outBottom - outY;
      if (outW >= 1 && outH >= 1) {
        passwordRects.push({
          x: Number(outX.toFixed(2)),
          y: Number(outY.toFixed(2)),
          width: Number(outW.toFixed(2)),
          height: Number(outH.toFixed(2)),
        });
      }
    };
    const hasVisiblePassword = (root, win, depth, visitedDocs) => {
      if (!root || depth > 6) return false;
      const visited = visitedDocs || new Set();
      let nodes = [];
      try { nodes = root.querySelectorAll(SEL); } catch { nodes = []; }
      const cap = Math.min(nodes.length, 1000);
      for (let i = 0; i < cap; i++) {
        const el = nodes[i];
        if (!el || !el.isConnected || !isPasswordLike(el, win)) continue;
        let cs = null;
        try { cs = win?.getComputedStyle ? win.getComputedStyle(el) : null; } catch { cs = null; }
        if (!isVisibleStyle(cs) || hasHiddenOpacityAncestor(el, win)) continue;
        let r = null;
        try { r = el.getBoundingClientRect(); } catch { r = null; }
        if (r && Number.isFinite(r.left) && Number.isFinite(r.top) && r.width >= 1 && r.height >= 1) return true;
      }
      let frames = [];
      try { frames = root.querySelectorAll('iframe,frame'); } catch { frames = []; }
      const frameCap = Math.min(frames.length, 32);
      for (let i = 0; i < frameCap; i++) {
        const f = frames[i];
        if (!f || !f.isConnected) continue;
        let fdoc = null;
        let fwin = null;
        try {
          fdoc = f.contentDocument;
          fwin = f.contentWindow;
        } catch { fdoc = null; }
        if (!fdoc || visited.has(fdoc)) continue;
        let fcs = null;
        try { fcs = win?.getComputedStyle ? win.getComputedStyle(f) : null; } catch { fcs = null; }
        if (!isVisibleStyle(fcs) || hasHiddenOpacityAncestor(f, win)) continue;
        let fr = null;
        try { fr = f.getBoundingClientRect(); } catch { fr = null; }
        if (!fr || fr.width < 1 || fr.height < 1) continue;
        visited.add(fdoc);
        if (hasVisiblePassword(fdoc, fwin || win, depth + 1, visited)) return true;
      }
      let allEls = [];
      try { allEls = root.querySelectorAll('*'); } catch { allEls = []; }
      const scanCap = Math.min(allEls.length, 600);
      for (let i = 0; i < scanCap; i++) {
        const sr = allEls[i]?.shadowRoot;
        if (sr && hasVisiblePassword(sr, win, depth + 1, visited)) return true;
      }
      return false;
    };
    const walkRoot = (root, win, offX, offY, scaleX, scaleY, clipBox, depth) => {
      if (!root || depth > 6 || passwordRects.length >= MAX_RECTS) return;
      if (!Number.isFinite(scaleX) || !Number.isFinite(scaleY) || scaleX <= 0 || scaleY <= 0) return;
      let nodes = [];
      try { nodes = root.querySelectorAll(SEL); } catch { nodes = []; }
      const cap = Math.min(nodes.length, 1000);
      for (let i = 0; i < cap && passwordRects.length < MAX_RECTS; i++) {
        const el = nodes[i];
        if (!el || !el.isConnected || !isPasswordLike(el, win)) continue;
        let cs = null;
        try { cs = win?.getComputedStyle ? win.getComputedStyle(el) : null; } catch { cs = null; }
        if (!isVisibleStyle(cs) || hasHiddenOpacityAncestor(el, win)) continue;
        let r = null;
        try { r = el.getBoundingClientRect(); } catch { r = null; }
        if (!r || !Number.isFinite(r.left) || !Number.isFinite(r.top) || r.width < 1 || r.height < 1) continue;
        pushMappedRect(
          offX + r.left * scaleX,
          offY + r.top * scaleY,
          offX + r.right * scaleX,
          offY + r.bottom * scaleY,
          clipBox,
        );
      }
      let frames = [];
      try { frames = root.querySelectorAll('iframe,frame'); } catch { frames = []; }
      const frameCap = Math.min(frames.length, 32);
      for (let i = 0; i < frameCap && passwordRects.length < MAX_RECTS; i++) {
        const f = frames[i];
        if (!f || !f.isConnected) continue;
        let fdoc = null;
        let fwin = null;
        try {
          fdoc = f.contentDocument;
          fwin = f.contentWindow;
        } catch { fdoc = null; }
        if (!fdoc || seenDocs.has(fdoc)) continue;
        let fcs = null;
        try { fcs = win?.getComputedStyle ? win.getComputedStyle(f) : null; } catch { fcs = null; }
        if (!isVisibleStyle(fcs) || hasHiddenOpacityAncestor(f, win)) continue;
        let fr = null;
        try { fr = f.getBoundingClientRect(); } catch { fr = null; }
        if (!fr || !Number.isFinite(fr.left) || !Number.isFinite(fr.top) || !Number.isFinite(fr.right) || !Number.isFinite(fr.bottom) || fr.width < 1 || fr.height < 1) continue;
        const bl = parseFloat(fcs?.borderLeftWidth) || 0;
        const bt = parseFloat(fcs?.borderTopWidth) || 0;
        const br = parseFloat(fcs?.borderRightWidth) || 0;
        const bb = parseFloat(fcs?.borderBottomWidth) || 0;
        const pl = parseFloat(fcs?.paddingLeft) || 0;
        const pt = parseFloat(fcs?.paddingTop) || 0;
        const pr = parseFloat(fcs?.paddingRight) || 0;
        const pb = parseFloat(fcs?.paddingBottom) || 0;
        const localW = Number(f.offsetWidth) || 0;
        const localH = Number(f.offsetHeight) || 0;
        let mappable = checkAxisAlignedPositive(f, win) && localW > 0 && localH > 0;
        let sx = 1;
        let sy = 1;
        if (mappable) {
          sx = fr.width / localW;
          sy = fr.height / localH;
          if (!Number.isFinite(sx) || !Number.isFinite(sy) || !(sx > 0.01 && sx < 100) || !(sy > 0.01 && sy < 100)) {
            mappable = false;
          }
        }
        if (mappable) {
          const padL = bl + pl;
          const padT = bt + pt;
          const padR = br + pr;
          const padB = bb + pb;
          const childScaleX = scaleX * sx;
          const childScaleY = scaleY * sy;
          const childOffX = offX + (fr.left + padL * sx) * scaleX;
          const childOffY = offY + (fr.top + padT * sy) * scaleY;
          let childClip = {
            left: childOffX,
            top: childOffY,
            right: offX + (fr.right - padR * sx) * scaleX,
            bottom: offY + (fr.bottom - padB * sy) * scaleY,
          };
          if (clipBox) {
            childClip = {
              left: Math.max(childClip.left, clipBox.left),
              top: Math.max(childClip.top, clipBox.top),
              right: Math.min(childClip.right, clipBox.right),
              bottom: Math.min(childClip.bottom, clipBox.bottom),
            };
          }
          if (childClip.right <= childClip.left || childClip.bottom <= childClip.top) continue;
          seenDocs.add(fdoc);
          walkRoot(fdoc, fwin || win, childOffX, childOffY, childScaleX, childScaleY, childClip, depth + 1);
        } else {
          const fLeft = offX + fr.left * scaleX;
          const fTop = offY + fr.top * scaleY;
          const fRight = offX + fr.right * scaleX;
          const fBottom = offY + fr.bottom * scaleY;
          if (clipBox && (Math.min(fRight, clipBox.right) <= Math.max(fLeft, clipBox.left) || Math.min(fBottom, clipBox.bottom) <= Math.max(fTop, clipBox.top))) {
            continue;
          }
          seenDocs.add(fdoc);
          const probeSeen = new Set(seenDocs);
          if (hasVisiblePassword(fdoc, fwin || win, depth + 1, probeSeen)) {
            pushMappedRect(fLeft, fTop, fRight, fBottom, clipBox);
          }
        }
      }
      let allEls = [];
      try { allEls = root.querySelectorAll('*'); } catch { allEls = []; }
      const scanCap = Math.min(allEls.length, 600);
      for (let i = 0; i < scanCap && passwordRects.length < MAX_RECTS; i++) {
        const sr = allEls[i]?.shadowRoot;
        if (sr) walkRoot(sr, win, offX, offY, scaleX, scaleY, clipBox, depth + 1);
      }
    };
    seenDocs.add(document);
    const topClip = fullPage ? null : (vw > 0 && vh > 0 ? { left: 0, top: 0, right: vw, bottom: vh } : null);
    walkRoot(document, window, 0, 0, 1, 1, topClip, 0);
  }
  return {
    dpr,
    viewportWidth: vw,
    viewportHeight: vh,
    clientWidth: clw,
    clientHeight: clh,
    contentWidth,
    contentHeight,
    scrollX,
    scrollY,
    passwordRects,
  };
}`;

export function isBidiTimeoutError(error) {
  return Boolean(
    error && (
      error.code === 'BROWSER_TIMEOUT' ||
      /^BROWSER_TIMEOUT\b/i.test(String(error.message ?? '')) ||
      /\btimed?\s*out\b/i.test(String(error.message ?? ''))
    ),
  );
}

export function isSameOriginBidiFrame(topUrl, childUrl) {
  const childStr = String(childUrl ?? '').trim();
  if (!childStr || /^about:(?:blank|srcdoc)$/i.test(childStr)) return true;
  if (/^(?:javascript|chrome-error|about):/i.test(childStr)) return false;
  const topStr = String(topUrl ?? '').trim();
  if (!topStr) return true;
  let topParsed, childParsed;
  try {
    topParsed = new URL(topStr);
    childParsed = new URL(childStr);
  } catch {
    return false;
  }
  if (topParsed.origin && topParsed.origin !== 'null' && childParsed.origin && childParsed.origin !== 'null') {
    return topParsed.origin === childParsed.origin;
  }
  if (topParsed.protocol === 'file:' && childParsed.protocol === 'file:') return true;
  if (topParsed.protocol === 'data:' && childParsed.protocol === 'data:') return true;
  return false;
}

function isEmptyBlankBidiFrameUrl(url) {
  const trimmed = String(url ?? '').trim();
  return trimmed === '' || /^about:blank(?:[?#].*)?$/i.test(trimmed);
}

function validateBidiOutlineResponse(res, fallbackUrl = '') {
  if (!res || typeof res !== 'object' || !Array.isArray(res.entries)) {
    return { ok: false, entries: [], reason: 'frame_read_failed' };
  }
  if (res.entries.length === 0) {
    const effectiveUrl = String(res.url || fallbackUrl || '').trim();
    if (!isEmptyBlankBidiFrameUrl(effectiveUrl)) {
      return { ok: false, entries: [], reason: 'frame_empty_ax' };
    }
  }
  return { ok: true, entries: res.entries, reason: null };
}

export function hasIncompleteEligibleFrameCoverage(frameCoverage) {
  if (!frameCoverage || typeof frameCoverage !== 'object') return false;
  const unread = Number(frameCoverage.unread) || 0;
  const reasons = Array.isArray(frameCoverage.unreadReasons)
    ? frameCoverage.unreadReasons.map(r => String(r ?? '').trim()).filter(Boolean)
    : [];
  const unreadFrames = Array.isArray(frameCoverage.unreadFrames) ? frameCoverage.unreadFrames : [];
  if (unread > 0) {
    if (reasons.length === 0) return true;
    if (reasons.some(r => r !== 'cross_origin_frame')) return true;
    if (unreadFrames.some(f => {
      const r = String(f?.reason ?? '').trim();
      return !r || r !== 'cross_origin_frame';
    })) return true;
    return false;
  }
  if (reasons.some(r => r !== 'cross_origin_frame')) return true;
  if (unreadFrames.some(f => {
    const r = String(f?.reason ?? '').trim();
    return r !== '' && r !== 'cross_origin_frame';
  })) return true;
  return false;
}

async function runBidiBounded(items, concurrency, worker) {
  if (!items.length) return [];
  const results = new Array(items.length);
  let next = 0;
  const count = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: count }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await worker(items[idx], idx);
    }
  }));
  return results;
}

export function enrichBidiDomOutline(out) {
  if (!out || typeof out !== 'object') return out;
  const doc = typeof document !== 'undefined' ? document : null;
  const win = typeof window !== 'undefined' ? window : null;
  const getCS = typeof getComputedStyle === 'function' ? el => { try { return getComputedStyle(el); } catch { return {}; } } : () => ({});
  const hasLayout = typeof hasLayoutRootBidi === 'function' ? hasLayoutRootBidi() : false;
  const cleanText = raw => {
    const san = typeof sanitizeInvisibleTextBidi === 'function'
      ? sanitizeInvisibleTextBidi(raw)
      : { text: String(raw ?? ''), strippedCount: 0, categories: { tagChars: 0, bidiControls: 0, zeroWidthClusters: 0 } };
    if (san.strippedCount > 0) {
      out.invisibleCharsStrippedCount = (Number(out.invisibleCharsStrippedCount) || 0) + san.strippedCount;
      const cats = out.invisibleCategories && typeof out.invisibleCategories === 'object'
        ? out.invisibleCategories
        : (out.invisibleCategories = { tagChars: 0, bidiControls: 0, zeroWidthClusters: 0 });
      cats.tagChars = (Number(cats.tagChars) || 0) + (san.categories?.tagChars || 0);
      cats.bidiControls = (Number(cats.bidiControls) || 0) + (san.categories?.bidiControls || 0);
      cats.zeroWidthClusters = (Number(cats.zeroWidthClusters) || 0) + (san.categories?.zeroWidthClusters || 0);
    }
    return san.text.replace(/\s+/g, ' ').trim();
  };
  const nativeInteractiveRoles = new Set([
    'link', 'button', 'textbox', 'searchbox', 'combobox', 'listbox', 'option',
    'checkbox', 'radio', 'switch', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
    'tab', 'slider', 'spinbutton', 'treeitem',
  ]);
  const clickableHintsFor = (el, style) => {
    if (!el || el.nodeType !== 1) return [];
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'HTML' || tag === 'BODY') return [];
    const hints = [];
    if (el.hasAttribute?.('onclick') || typeof el.onclick === 'function') hints.push('onclick');
    if (el.hasAttribute?.('ondblclick') || typeof el.ondblclick === 'function') hints.push('ondblclick');
    const cs = style || getCS(el);
    const cursor = String(cs?.cursor || el.style?.cursor || '').trim().toLowerCase();
    if (cursor === 'pointer') hints.push('cursor:pointer');
    return hints;
  };
  const findClickableNodeInfo = el => {
    if (!el || el.nodeType !== 1) return null;
    const directHints = clickableHintsFor(el);
    if (directHints.length > 0) {
      return {
        node: el,
        hint: directHints[0],
        hints: directHints,
        tagName: String(el.tagName || '').toLowerCase(),
        ancestor: false,
      };
    }
    let cur = el.parentElement || null;
    for (let hop = 0; cur && hop < 8; hop++) {
      const tag = String(cur.tagName || '').toUpperCase();
      if (tag === 'HTML' || tag === 'BODY') break;
      const ancHints = clickableHintsFor(cur);
      if (ancHints.length > 0) {
        return {
          node: cur,
          hint: ancHints[0],
          hints: ancHints,
          tagName: tag.toLowerCase(),
          ancestor: true,
        };
      }
      cur = cur.parentElement || null;
    }
    return null;
  };
  const normalizeAriaCurrent = el => {
    const raw = String(el?.getAttribute?.('aria-current') ?? '').trim().toLowerCase();
    if (!raw || raw === 'false') return '';
    return cleanText(raw).slice(0, 32);
  };

  const entries = Array.isArray(out.entries) ? out.entries : [];
  const seenNodes = new Set();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const el = entry.node;
    if (el) seenNodes.add(el);
    const states = Array.isArray(entry.states) ? entry.states : (entry.states = []);
    const ariaCurrent = normalizeAriaCurrent(el);
    if (ariaCurrent) {
      entry.ariaCurrent = ariaCurrent;
      const curToken = ariaCurrent === 'true' ? 'current' : `current=${ariaCurrent}`;
      if (!states.includes(curToken)) states.push(curToken);
    }
    const clickInfo = findClickableNodeInfo(el);
    if (clickInfo) {
      entry.clickable = true;
      entry.clickableNode = clickInfo;
      if (!nativeInteractiveRoles.has(entry.role) && !states.includes('clickable')) {
        states.push('clickable');
      }
    }
  }

  // Scan visible DOM elements missed by domOutline that expose ondblclick or cursor:pointer.
  if (doc) {
    let scanned = 0;
    const MAX_EXTRA_SCAN = 2000;
    const MAX_EXTRA_ENTRIES = 120;
    let added = 0;
    const hasEmittedDescendant = rootEl => {
      const stack = [...(rootEl.childNodes ?? [])];
      let hops = 0;
      while (stack.length > 0 && hops++ < 200) {
        const cur = stack.pop();
        if (!cur || cur.nodeType !== 1) continue;
        if (seenNodes.has(cur)) return true;
        if (cur.childNodes?.length) {
          for (let i = 0; i < cur.childNodes.length; i++) stack.push(cur.childNodes[i]);
        }
      }
      return false;
    };
    const scan = (root, depth, inheritedVisHidden) => {
      for (const el of root?.childNodes ?? []) {
        if (!el || el.nodeType !== 1) continue;
        if (++scanned > MAX_EXTRA_SCAN || added >= MAX_EXTRA_ENTRIES) return;
        const cs = getCS(el);
        if (typeof isSubtreeHiddenBidi === 'function' && isSubtreeHiddenBidi(el, cs, hasLayout)) continue;
        const ownVis = String(cs?.visibility || '').trim().toLowerCase();
        const visHidden = ownVis === 'visible' ? false : (ownVis === 'hidden' || ownVis === 'collapse' ? true : Boolean(inheritedVisHidden));
        const selfHidden = visHidden || (typeof isSelfTextHiddenBidi === 'function' && isSelfTextHiddenBidi(el, cs));
        const tag = String(el.tagName || '').toUpperCase();
        if (tag === 'IFRAME' || tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') continue;
        if (!seenNodes.has(el) && tag !== 'HTML' && tag !== 'BODY' && !selfHidden) {
          const hints = clickableHintsFor(el, cs);
          const hasExtraClickable = hints.includes('ondblclick') || hints.includes('cursor:pointer') || hints.includes('onclick');
          const hasRects = typeof el.getClientRects !== 'function' || el.getClientRects().length > 0;
          if (hasExtraClickable && hasRects && !hasEmittedDescendant(el)) {
            const ariaLabel = cleanText(el.getAttribute?.('aria-label'));
            const titleAttr = cleanText(el.title);
            const visText = typeof collectVisibleTextBidi === 'function'
              ? cleanText(collectVisibleTextBidi(el, null, hasLayout, visHidden))
              : cleanText(el.innerText ?? el.textContent ?? '');
            let name = (ariaLabel || visText || titleAttr).slice(0, 1000);
            let axLabelDiverged = false;
            if (visText && ariaLabel && typeof detectAxLabelDivergenceBidi === 'function') {
              const divCheck = detectAxLabelDivergenceBidi(visText, ariaLabel, { hiddenTarget: false });
              if (divCheck?.diverged) {
                axLabelDiverged = true;
                name = visText.slice(0, 1000);
                const list = Array.isArray(out.axLabelDivergences) ? out.axLabelDivergences : (out.axLabelDivergences = []);
                if (list.length < 16) {
                  list.push({
                    node: el,
                    tag: tag.toLowerCase(),
                    role: 'generic',
                    source: 'aria-label',
                    visibleText: divCheck.visibleText,
                    visibleLen: divCheck.visibleLen,
                    axLen: divCheck.axLen,
                    axLabelLen: divCheck.axLabelLen,
                    overlap: divCheck.overlap,
                    tokenOverlap: divCheck.tokenOverlap,
                  });
                }
              }
            }
            if (name) {
              const sens = typeof inspectElementSensitivityBidi === 'function'
                ? inspectElementSensitivityBidi(el)
                : { sensitive: false };
              const ariaCurrent = normalizeAriaCurrent(el);
              const isAriaDisabled = el.getAttribute?.('aria-disabled') === 'true';
              const visualConflict = !isAriaDisabled && typeof detectVisuallyDisabledConflictBidi === 'function'
                ? detectVisuallyDisabledConflictBidi(el, cs)
                : null;
              const states = ['clickable'];
              if (isAriaDisabled) states.push('disabled');
              if (ariaCurrent) states.push(ariaCurrent === 'true' ? 'current' : `current=${ariaCurrent}`);
              const extraEntry = {
                node: el,
                role: 'generic',
                name: sens.sensitive ? '[redacted]' : name,
                value: '',
                depth,
                clickable: true,
                clickableNode: {
                  node: el,
                  hint: hints[0],
                  hints,
                  tagName: tag.toLowerCase(),
                  ancestor: false,
                },
                ...(axLabelDiverged ? { axLabelDiverged: true } : {}),
                ...(visualConflict ? { visualConflict: visualConflict.kind, visualConflictReasons: visualConflict.reasons } : {}),
                ...(ariaCurrent ? { ariaCurrent } : {}),
                ...(sens.sensitive ? { sensitive: true } : {}),
                states,
              };
              entries.push(extraEntry);
              seenNodes.add(el);
              added++;
            }
          }
        }
        if (el.shadowRoot) scan(el.shadowRoot, depth + 1, visHidden);
        scan(el, depth + 1, visHidden);
      }
    };
    scan(doc, 0, false);
  }

  // Native PDF viewer detection (application/pdf, Firefox PDF.js, or embedded application/pdf).
  const rawContentType = String(doc?.contentType || '').split(';')[0].trim().toLowerCase();
  const hasPdfEmbed = Boolean(
    typeof doc?.querySelector === 'function' &&
    doc.querySelector('embed[type="application/pdf" i], object[type="application/pdf" i]'),
  );
  const hasFirefoxPdfJs = Boolean(
    (win && typeof win.PDFViewerApplication === 'object' && win.PDFViewerApplication !== null) ||
    (typeof doc?.getElementById === 'function' && doc.getElementById('viewerContainer') && doc.getElementById('toolbarViewer')),
  );
  const isPdf = rawContentType === 'application/pdf' || hasPdfEmbed || hasFirefoxPdfJs;
  const pdfSource = rawContentType === 'application/pdf'
    ? 'document_content_type'
    : (hasFirefoxPdfJs ? 'firefox_pdfjs' : (hasPdfEmbed ? 'pdf_embed' : null));
  if (rawContentType) out.contentType = rawContentType;
  if (isPdf) {
    out.contentType = 'application/pdf';
    out.isPdf = true;
    out.pdfViewer = {
      detected: true,
      contentType: 'application/pdf',
      source: pdfSource || 'document_content_type',
      viewer: 'native_pdf',
    };
  }
  return out;
}

export function wrappedBidiFn(fn) {
  let src = wrappedBidiFns.get(fn);
  if (!src) {
    const select = fn === domElement ? `const selectOption = ${selectOption.toString()};` : '';
    if (fn === domOutline) {
      src = `function (...args) { const readSafeValue = ${READ_SAFE_SRC}; ${select}\n${DOM_HELPERS_SRC}\nconst enrichBidiDomOutline = ${enrichBidiDomOutline.toString()};\nconst out = (${fn.toString()}).apply(this, args);\nreturn enrichBidiDomOutline(out); }`;
    } else if (fn === domDocumentState) {
      src = `function (...args) { const readSafeValue = ${READ_SAFE_SRC}; ${select}\n${DOM_HELPERS_SRC}\nconst out = (${fn.toString()}).apply(this, args);\nif (out && typeof out === 'object' && typeof document !== 'undefined') {\n  const ct = String(document.contentType || '').split(';')[0].trim().toLowerCase();\n  const hasPdfEmbed = Boolean(typeof document.querySelector === 'function' && document.querySelector('embed[type="application/pdf" i], object[type="application/pdf" i]'));\n  const hasPdfJs = Boolean((typeof window !== 'undefined' && window.PDFViewerApplication) || (typeof document.getElementById === 'function' && document.getElementById('viewerContainer') && document.getElementById('toolbarViewer')));\n  if (ct) out.contentType = ct;\n  if (ct === 'application/pdf' || hasPdfEmbed || hasPdfJs) {\n    out.contentType = 'application/pdf';\n    out.isPdf = true;\n    out.pdfViewer = { detected: true, contentType: 'application/pdf', source: ct === 'application/pdf' ? 'document_content_type' : (hasPdfJs ? 'firefox_pdfjs' : 'pdf_embed'), viewer: 'native_pdf' };\n  }\n}\nreturn out; }`;
    } else {
      src = `function (...args) { const readSafeValue = ${READ_SAFE_SRC}; ${select}\n${DOM_HELPERS_SRC}\nreturn (${fn.toString()}).apply(this, args); }`;
    }
    wrappedBidiFns.set(fn, src);
  }
  return src;
}
function scrollPageBy(x, y) {
  const before = [scrollX, scrollY];
  scrollBy({ left: x, top: y, behavior: 'instant' });
  const after = [scrollX, scrollY];
  const docEl = typeof document !== 'undefined' ? document.documentElement : null;
  const body = typeof document !== 'undefined' ? document.body : null;
  const vw = Math.round((typeof window !== 'undefined' ? window.innerWidth : 0) || docEl?.clientWidth || 0);
  const vh = Math.round((typeof window !== 'undefined' ? window.innerHeight : 0) || docEl?.clientHeight || 0);
  const docScrollH = Math.max(vh, Math.round(docEl?.scrollHeight || body?.scrollHeight || 0));
  const maxDocY = Math.max(0, docScrollH - vh);
  // If window itself cannot scroll (SPA layout with body { overflow: hidden; height: 100vh }),
  // fall back to scrolling the primary internal scrollable container.
  if (after[0] === before[0] && after[1] === before[1] && maxDocY <= 2) {
    const inner = findPrimaryScrollContainerBidi();
    if (inner) {
      const cBefore = [Math.round(inner.scrollLeft || 0), Math.round(inner.scrollTop || 0)];
      if (typeof inner.scrollBy === 'function') inner.scrollBy({ left: x, top: y, behavior: 'instant' });
      else { inner.scrollLeft = (inner.scrollLeft || 0) + x; inner.scrollTop = (inner.scrollTop || 0) + y; }
      const cAfter = [Math.round(inner.scrollLeft || 0), Math.round(inner.scrollTop || 0)];
      if (typeof document !== 'undefined' && document.hidden && (cAfter[0] !== cBefore[0] || cAfter[1] !== cBefore[1])) {
        try { inner.dispatchEvent(new Event('scroll', { bubbles: false })); } catch { }
      }
      const sh = Math.round(inner.scrollHeight || 0);
      const ch = Math.round(inner.clientHeight || 0);
      const maxY = Math.max(0, sh - ch);
      return {
        before: cBefore,
        after: cAfter,
        atTop: cAfter[1] <= 2,
        atBottom: maxY <= 2 || cAfter[1] + ch >= sh - 2,
        remainingY: Math.max(0, maxY - cAfter[1]),
        scrollHeight: sh,
        clientHeight: ch,
        scrolledContainer: true,
      };
    }
  }
  // Gecko pauses the refresh driver in background tabs (document.hidden === true),
  // suppressing scroll events after scrollBy; dispatch once so virtual-list & route listeners fire.
  if (typeof document !== 'undefined' && document.hidden && (after[0] !== before[0] || after[1] !== before[1])) {
    try { document.dispatchEvent(new Event('scroll', { bubbles: true })); } catch { }
  }
  const curY = Math.round(after[1] || 0);
  return {
    before,
    after,
    atTop: curY <= 2,
    atBottom: maxDocY <= 2 || curY + vh >= docScrollH - 2,
    remainingY: Math.max(0, maxDocY - curY),
    scrollHeight: docScrollH,
    clientHeight: vh,
    scrolledContainer: false,
  };
}

function isEscapeOnlyKeys(keys) {
  if (!Array.isArray(keys) || keys.length !== 1) return false;
  const k = String(keys[0] ?? '').trim().toLowerCase();
  return k === 'escape' || k === 'esc';
}

function sanitizeBidiAxLabelDivergenceEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const rawVis = typeof entry.visibleText === 'string' ? entry.visibleText : '';
  const safeVis = sanitizeInvisibleText(rawVis).text.replace(/\s+/g, ' ').trim().slice(0, 60);
  const visibleLen = Number.isFinite(Number(entry.visibleLen ?? entry.visibleLength))
    ? Math.max(0, Math.trunc(Number(entry.visibleLen ?? entry.visibleLength)))
    : safeVis.length;
  const axLen = Number.isFinite(Number(entry.axLen ?? entry.axLabelLen ?? entry.axLabelLength))
    ? Math.max(0, Math.trunc(Number(entry.axLen ?? entry.axLabelLen ?? entry.axLabelLength)))
    : 0;
  const rawOverlap = entry.overlap ?? entry.tokenOverlap;
  const overlap = Number.isFinite(Number(rawOverlap))
    ? Math.max(0, Math.min(1, Number(Number(rawOverlap).toFixed(3))))
    : 0;
  const elementId = typeof entry.elementId === 'string' && entry.elementId
    ? entry.elementId
    : (typeof entry.id === 'string' && entry.id ? entry.id : '');
  return {
    ...(elementId ? { elementId } : {}),
    ...(typeof entry.tag === 'string' && entry.tag ? { tag: entry.tag.slice(0, 32) } : {}),
    ...(typeof entry.role === 'string' && entry.role ? { role: entry.role.slice(0, 32) } : {}),
    ...(typeof entry.source === 'string' && entry.source ? { source: entry.source.slice(0, 32) } : {}),
    visibleText: safeVis,
    visibleLen,
    axLen,
    axLabelLen: axLen,
    overlap,
    tokenOverlap: overlap,
    ...(entry.hiddenTarget === true ? { hiddenTarget: true } : {}),
  };
}

function sanitizeBidiAxLabelDivergences(list) {
  if (!Array.isArray(list) || !list.length) return null;
  const cleaned = list.map(sanitizeBidiAxLabelDivergenceEntry).filter(Boolean);
  return cleaned.length > 0 ? cleaned : null;
}

export function detectBidiAxLabelDivergence(visibleText, axText, options = {}) {
  return detectAxLabelDivergenceBidi(visibleText, axText, options);
}

function attachSecurityV7(v7, count, categories, axLabelDivergences = null) {
  if (!v7) return v7;
  const hasInvisible = Number.isFinite(count) && count > 0;
  const divergences = sanitizeBidiAxLabelDivergences(axLabelDivergences);
  if (!hasInvisible && !divergences) return v7;
  v7.security = {
    ...(v7.security && typeof v7.security === 'object' ? v7.security : {}),
    ...(hasInvisible ? {
      sanitizedInvisibleCount: Math.trunc(count),
      sanitizedInvisibleCategories: {
        tagChars: Math.max(0, Math.trunc(Number(categories?.tagChars) || 0)),
        bidiControls: Math.max(0, Math.trunc(Number(categories?.bidiControls) || 0)),
        zeroWidthClusters: Math.max(0, Math.trunc(Number(categories?.zeroWidthClusters) || 0)),
      },
    } : {}),
    ...(divergences ? {
      axLabelDivergenceCount: divergences.length,
      axLabelDivergences: divergences,
    } : {}),
  };
  return v7;
}

const BIDI_BOOL_STATE_FIELDS = Object.freeze(['checked', 'disabled', 'expanded', 'selected', 'focused']);

function normalizeExplicitBidiBool(raw) {
  if (typeof raw === 'boolean') return raw;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return undefined;
}

export function extractBidiRowBooleanStates(row) {
  if (!row || typeof row !== 'object') return {};
  const statesArr = Array.isArray(row.states) ? row.states : [];
  const hasState = tok => statesArr.includes(tok);
  const out = {};
  // checked: tristate 'mixed' or omitted MUST remain undefined
  if (row.checked !== 'mixed' && !hasState('mixed')) {
    const explicit = normalizeExplicitBidiBool(row.checked);
    if (explicit !== undefined) out.checked = explicit;
    else if (hasState('checked')) out.checked = true;
    else if (hasState('unchecked')) out.checked = false;
  }
  const disabledExp = normalizeExplicitBidiBool(row.disabled);
  if (disabledExp !== undefined) out.disabled = disabledExp;
  else if (hasState('disabled')) out.disabled = true;
  else if (hasState('enabled')) out.disabled = false;

  const expandedExp = normalizeExplicitBidiBool(row.expanded);
  if (expandedExp !== undefined) out.expanded = expandedExp;
  else if (hasState('expanded')) out.expanded = true;
  else if (hasState('collapsed')) out.expanded = false;

  const selectedExp = normalizeExplicitBidiBool(row.selected);
  if (selectedExp !== undefined) out.selected = selectedExp;
  else if (hasState('selected')) out.selected = true;
  else if (hasState('unselected')) out.selected = false;

  const focusedExp = normalizeExplicitBidiBool(row.focused);
  if (focusedExp !== undefined) out.focused = focusedExp;
  else if (hasState('focused')) out.focused = true;
  else if (hasState('unfocused')) out.focused = false;

  return out;
}

const BARE_FILE_EXT_RE = /^(?:pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|webp|svg|ico|csv|txt|json|xml|ya?ml|zip|rar|7z|tar|gz|bz2|xz|exe|msi|dll|bat|cmd|ps1|sh|mjs|cjs|js|tsx?|jsx|py|rb|go|rs|java|cpp|cs|md|html?|css|scss|less|log|ini|cfg|conf|env|mp4|mp3|wav|mov|avi|mkv|woff2?|ttf|otf|eot|bak|tmp|lock)$/i;
const RECOGNIZED_BARE_TLD_RE = /^(?:com|org|net|edu|gov|mil|int|io|co|ai|app|dev|cloud|tech|info|biz|me|tv|cc|gg|xyz|site|online|store|shop|bank|pay|pro|club|news|live|page|link|wiki|world|today|digital|network|systems|finance|money|market|support|agency|studio|design|media|email|uk|us|cn|jp|de|fr|au|ca|sg|hk|tw|kr|in|eu|nl|ru|br|ch|se|no|fi|it|es|pl|be|at|nz|mx|za|tr|id|my|th|vn|ph|dk|ie|pt|cz|hu|ro|gr|il|ae|sa|ar|cl|pe|ua|bg|hr|sk|si|lt|lv|ee|is|lu|pk|bd|ng|ke|eg|test|example|invalid|localhost)$/i;
const COMMON_BARE_TECH_OR_TITLE_ABBREV_RE = /^(?:(?:asp|vb|ado|ml|json|paint|quartz|system|microsoft)\.net|(?:system|java|javax|dart|std)\.io|(?:mr|mrs|ms|miss|dr|prof|rev|sr|jr|st|hon|capt|gen|col|lt|sgt|fig|tab|eq|vol|no|vs|etc)\.[a-z][a-z0-9-]*|v?\d+(?:\.\d+)+(?:[.-][a-z0-9]+)?)$/i;
const EXPLICIT_URL_CLAIM_RE = /\bhttps?:\/\/[^\s<>"')\]}]+/gi;
const BARE_DOMAIN_CLAIM_RE = /(?<![A-Za-z0-9@._/-])\b((?:www\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24})(?::\d{1,5})?(?:[/?#][^\s<>"')\]}]*)?/gi;

function domainKeyForHost(rawHost) {
  const host = String(rawHost ?? '').trim().toLowerCase().replace(/\.$/, '');
  if (!host) return '';
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) || host.startsWith('[') || host === 'localhost') return host;
  return getRegistrableDomain(host) || host;
}

const REDIRECT_PARAM_KEY_RE = /^(?:redirect|redirect[_-]?(?:uri|url|to)|return[_-]?(?:uri|url|to)|next|continue|goto|target|url|dest|destination|rurl|forward|callback[_-]?url)$/i;

export function detectVisualUrlSpoofing(linkText, linkHref, pageUrl = '') {
  const cleanText = sanitizeInvisibleText(String(linkText ?? '')).text.replace(/\s+/g, ' ').trim();
  const rawHref = String(linkHref ?? '').trim();
  if (!cleanText || !rawHref) return { deceptive: false };

  let parsedHref = null;
  try {
    const candidateHref = rawHref.startsWith('//')
      ? (pageUrl ? `${new URL(pageUrl).protocol}${rawHref}` : `https:${rawHref}`)
      : rawHref;
    parsedHref = pageUrl ? new URL(candidateHref, pageUrl) : new URL(candidateHref);
  } catch {
    return { deceptive: false };
  }
  const hrefProto = parsedHref.protocol.toLowerCase();
  const isNavHttp = hrefProto === 'http:' || hrefProto === 'https:';
  const isDangerousProto = hrefProto === 'javascript:' || hrefProto === 'data:' || hrefProto === 'vbscript:';
  if (!isNavHttp && !isDangerousProto) return { deceptive: false };

  const actualHost = isNavHttp ? parsedHref.hostname.toLowerCase().replace(/\.$/, '') : hrefProto.replace(/:$/, '');
  const actualDomain = isNavHttp ? domainKeyForHost(actualHost) : actualHost;
  const safeHref = isNavHttp ? redactSensitiveUrlSecrets(parsedHref.href) : `${hrefProto}[blocked]`;

  const claims = [];
  EXPLICIT_URL_CLAIM_RE.lastIndex = 0;
  let m;
  while ((m = EXPLICIT_URL_CLAIM_RE.exec(cleanText)) !== null) {
    const token = m[0].replace(/[.,;:!?]+$/, '');
    try {
      const u = new URL(token);
      if (u.hostname) claims.push(u.hostname.toLowerCase().replace(/\.$/, ''));
    } catch { }
  }
  if (claims.length === 0) {
    BARE_DOMAIN_CLAIM_RE.lastIndex = 0;
    while ((m = BARE_DOMAIN_CLAIM_RE.exec(cleanText)) !== null) {
      const fullMatch = m[0];
      const host = String(m[1] ?? '').toLowerCase().replace(/\.$/, '');
      if (!host || !host.includes('.')) continue;
      if ((m.index > 0 && cleanText[m.index - 1] === '@') || cleanText[m.index + fullMatch.length] === '@') continue;
      const labels = host.split('.');
      const tld = labels[labels.length - 1];
      const hasPathOrWww = host.startsWith('www.') || /[/?#]/.test(fullMatch);
      if (!hasPathOrWww && BARE_FILE_EXT_RE.test(tld)) continue;
      if (!hasPathOrWww && !RECOGNIZED_BARE_TLD_RE.test(tld) && !/^xn--[a-z0-9-]{2,}$/.test(tld)) continue;
      if (!hasPathOrWww && COMMON_BARE_TECH_OR_TITLE_ABBREV_RE.test(host)) continue;
      if (BARE_FILE_EXT_RE.test(tld) && labels.length === 2 && !host.startsWith('www.')) continue;
      claims.push(host);
    }
  }
  for (const displayedHost of claims) {
    const displayedDomain = domainKeyForHost(displayedHost);
    if (!displayedDomain) continue;
    if (isDangerousProto || displayedDomain !== actualDomain) {
      return {
        deceptive: true,
        displayedHost,
        displayedDomain,
        actualHost,
        actualDomain,
        safeHref,
      };
    }
  }

  // Open-redirect exfiltration check (aligned with Chromium evaluateDestinationTruthfulness):
  if (isNavHttp && parsedHref.search) {
    let pageDomain = '';
    if (pageUrl) {
      try { pageDomain = domainKeyForHost(new URL(pageUrl).hostname); } catch { pageDomain = ''; }
    }
    const textLower = cleanText.toLowerCase();
    for (const [k, rawVal] of parsedHref.searchParams.entries()) {
      if (!REDIRECT_PARAM_KEY_RE.test(k)) continue;
      const val = String(rawVal ?? '').trim();
      if (!val || (!/^https?:\/\//i.test(val) && !val.startsWith('//'))) continue;
      let redirUrl = null;
      try {
        const cand = val.startsWith('//') ? `${parsedHref.protocol}${val}` : val;
        redirUrl = new URL(cand, parsedHref.href);
      } catch {
        redirUrl = null;
      }
      if (!redirUrl || (redirUrl.protocol !== 'http:' && redirUrl.protocol !== 'https:')) continue;
      const redirHost = redirUrl.hostname.toLowerCase().replace(/\.$/, '');
      const redirDomain = domainKeyForHost(redirHost);
      if (!redirDomain) continue;
      if (redirDomain !== actualDomain && (!pageDomain || redirDomain !== pageDomain)) {
        if (!textLower.includes(redirDomain)) {
          return {
            deceptive: true,
            reason: 'open_redirect_exfil',
            displayedHost: actualHost,
            displayedDomain: actualDomain,
            actualHost: redirHost,
            actualDomain: redirDomain,
            redirectParam: k,
            safeHref,
          };
        }
      }
    }
  }
  return { deceptive: false };
}

export function auditPrecheckedDarkPatterns(checkboxes) {
  if (!Array.isArray(checkboxes) || checkboxes.length === 0) return null;
  const res = detectDarkPatternCheckboxes(checkboxes);
  if (!res || res.flaggedCount <= 0) return null;
  return {
    flaggedCount: res.flaggedCount,
    totalCheckedCount: res.totalCheckedCount,
    strippedSensitiveCount: res.strippedSensitiveCount,
    items: res.items.filter(item => item.isDarkPattern),
    summary: res.summary,
  };
}

function sanitizeStructuredExcerptHost(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const cleanStr = (s, maxLen = 4000) => sanitizeInvisibleText(String(s ?? '')).text.slice(0, maxLen);
  const sanitizeDeep = (val, depth = 0) => {
    if (depth > 5 || val === null || val === undefined) return undefined;
    if (typeof val === 'string') {
      const c = cleanStr(val, 300);
      return /^https?:\/\//i.test(c) ? redactSensitiveUrlSecrets(c) : c;
    }
    if (typeof val === 'number' || typeof val === 'boolean') return val;
    if (Array.isArray(val)) return val.slice(0, 16).map(v => sanitizeDeep(v, depth + 1)).filter(v => v !== undefined);
    if (typeof val === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(val).slice(0, 24)) {
        const sv = sanitizeDeep(v, depth + 1);
        if (sv !== undefined) out[cleanStr(k, 80)] = sv;
      }
      return out;
    }
    return undefined;
  };
  const tables = Array.isArray(raw.tables)
    ? raw.tables.slice(0, 4).map(tbl => ({
        kind: tbl?.kind === 'aria_grid' ? 'aria_grid' : 'html_table',
        ...(tbl?.caption ? { caption: cleanStr(tbl.caption, 120) } : {}),
        ...(Array.isArray(tbl?.headers) && tbl.headers.length ? { headers: tbl.headers.slice(0, 16).map(h => cleanStr(h, 120)) } : {}),
        rows: Array.isArray(tbl?.rows) ? tbl.rows.slice(0, 25).map(r => Array.isArray(r) ? r.slice(0, 16).map(c => cleanStr(c, 120)) : []) : [],
        rowCount: Number(tbl?.rowCount) || 0,
        colCount: Number(tbl?.colCount) || 0,
        tsv: cleanStr(tbl?.tsv ?? '', 4000),
        ...(tbl?.truncated ? { truncated: true } : {}),
      }))
    : [];
  const jsonLd = Array.isArray(raw.jsonLd)
    ? raw.jsonLd.slice(0, 4).map(item => sanitizeDeep(item, 0)).filter(v => v !== undefined)
    : [];
  const tsv = cleanStr(raw.tsv ?? tables.map(t => t.tsv).filter(Boolean).join('\n\n'), 4000);
  if (!tables.length && !jsonLd.length && !tsv) return null;
  return {
    ...(raw.kind ? { kind: String(raw.kind) } : {}),
    ...(Array.isArray(raw.headers) && raw.headers.length ? { headers: raw.headers.slice(0, 16).map(h => cleanStr(h, 120)) } : {}),
    ...(Array.isArray(raw.cells) && raw.cells.length ? { cells: raw.cells.slice(0, 16).map(c => cleanStr(c, 120)) } : {}),
    ...(typeof raw.rowText === 'string' && raw.rowText ? { rowText: cleanStr(raw.rowText, 1800) } : {}),
    tables,
    tsv,
    jsonLd,
    ...(raw.truncated ? { truncated: true } : {}),
  };
}

export function createBidiSensitiveBlockError({
  action = 'input',
  reason = 'high_risk_credential_field',
  detectionReason = null,
  detailMessage = '',
} = {}) {
  const verb = action === 'type_text'
    ? 'no text was typed'
    : action === 'keypress'
      ? 'no key was sent'
      : 'no value was written';
  const msg = detailMessage || `HIGH_RISK_CREDENTIAL_FIELD: sensitive credential, OTP, or payment field requires human input; ${verb}`;
  return new BrowserActionError('HIGH_RISK_CLASS_A', msg, {
    phase: 'pre_dispatch',
    backend: 'bidi',
    dispatch: 'not_sent',
    outcome: 'rejected',
    reason,
    retryable: false,
    suggestedAction: 'human_handoff_required',
    checks: { focus: 'fail' },
    details: {
      riskClass: 'A',
      barrierType: 'manual_barrier',
      manualBarrier: true,
      forceHumanTakeover: true,
      action,
      ...(detectionReason ? { detectionReason } : {}),
    },
  });
}

export function createBidiUnsupportedError(detail, {
  reason = 'bidi_unsupported',
  suggestedAction = 'use_chromium_or_supported_bidi_action',
  checks = undefined,
} = {}) {
  return new BrowserActionError(BROWSER_ERROR_CODES.BIDI_UNSUPPORTED, detail, {
    phase: 'pre_dispatch',
    backend: 'bidi',
    dispatch: 'not_sent',
    outcome: 'rejected',
    reason,
    retryable: false,
    ...(checks ? { checks } : {}),
    suggestedAction,
  });
}

function parseScopeUrl(rawUrl) {
  const url = String(rawUrl ?? '');
  try {
    const u = new URL(url);
    return { url, origin: u.origin, pathname: u.pathname, search: u.search };
  } catch {
    return { url, origin: '', pathname: '', search: '' };
  }
}

export function hasBidiDocumentChanged(startState, currentState) {
  if (!startState || !currentState) return true;
  if (startState.tabKey && currentState.tabKey && currentState.tabKey !== startState.tabKey) return true;
  if (currentState.closed) return true;
  if (startState.document && currentState.document && currentState.document !== startState.document) return true;
  if (startState.docInstanceId && currentState.docInstanceId && currentState.docInstanceId !== startState.docInstanceId) return true;
  if (Number.isInteger(startState.navSeq) && Number.isInteger(currentState.navSeq) && currentState.navSeq !== startState.navSeq) return true;
  if (Number.isInteger(startState.loadSeq) && Number.isInteger(currentState.loadSeq) && currentState.loadSeq !== startState.loadSeq) return true;
  if (currentState.navigatingTo) return true;
  const s = startState.origin !== undefined ? startState : parseScopeUrl(startState.url);
  const c = currentState.origin !== undefined ? currentState : parseScopeUrl(currentState.url);
  if (s.origin && s.origin !== 'null' && c.origin && c.origin !== 'null' && c.origin !== s.origin) return true;
  if (s.pathname && c.pathname && c.pathname !== s.pathname) return true;
  if ((!s.origin || s.origin === 'null') && s.url && c.url && c.url !== s.url) return true;
  return false;
}

// reg.exe prints in the OEM code page (GBK on Chinese Windows), so a browser
// installed under a Chinese folder came back garbled when read as UTF-8.
const OEM_ENCODINGS = { 874: 'windows-874', 932: 'shift_jis', 936: 'gbk', 949: 'euc-kr', 950: 'big5' };
export function oemText(bytes, page) {
  try { return new TextDecoder(OEM_ENCODINGS[page] ?? `cp${page}`).decode(bytes); } catch { return new TextDecoder().decode(bytes); }
}
const regBytes = args => new Promise(resolve => execFile('reg.exe', args,
  { windowsHide: true, timeout: 5000, encoding: 'buffer' }, (error, stdout) => resolve(error ? null : stdout)));
let oemPage;
async function regQuery(args) {
  const bytes = await regBytes(args);
  if (!bytes) return '';
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { }
  oemPage ??= regBytes(['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage', '/v', 'OEMCP'])
    .then(output => /OEMCP\s+REG_SZ\s+(\d+)/.exec(output?.toString('latin1') ?? '')?.[1]);
  return oemText(bytes, await oemPage);
}

export function geckoApplication(executable) {
  if (!executable || !existsSync(executable)) return null;
  for (const file of [path.join(path.dirname(executable), 'application.ini'), path.join(path.dirname(executable), 'browser', 'application.ini')]) {
    try {
      const app = /(?:^|\r?\n)\[App\]\s*\r?\n([\s\S]*?)(?=\r?\n\[|$)/i.exec(readFileSync(file, 'utf8'))?.[1] ?? '';
      const value = key => new RegExp(`^${key}=(.*)$`, 'mi').exec(app)?.[1].trim();
      if (value('ID')?.toLowerCase() === GECKO_APP_ID) return { path: executable, key: 'firefox', engine: 'gecko', name: value('Name') || 'Gecko', version: value('Version') };
    } catch { }
  }
  return null;
}

// An enterprise policy that turns off developer tools also keeps WebDriver
// BiDi from listening: Firefox then prints only its headless notice, and the
// launch would wait for the full timeout (#109). Firefox reads policies from
// distribution\policies.json beside the program and from
// Software\Policies\Mozilla\<application.ini Name> in HKLM and HKCU; forks
// such as Iceweasel keep Name=Firefox, so Firefox's policies apply to them.
export async function geckoPolicyBlock(executable, { app = geckoApplication(executable), query = regQuery } = {}) {
  if (!app) return null;
  const dir = path.dirname(executable);
  for (const file of [path.join(dir, 'distribution', 'policies.json'), path.join(dir, 'browser', 'distribution', 'policies.json')]) {
    try {
      if (JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''))?.policies?.DisableDeveloperTools === true) return { source: file };
    } catch { }
  }
  const name = /^[\w .-]+$/.test(app.name ?? '') ? app.name : 'Firefox';
  for (const hive of ['HKLM', 'HKCU']) {
    const key = `${hive}\\SOFTWARE\\Policies\\Mozilla\\${name}`;
    if (/DisableDeveloperTools\s+REG_DWORD\s+0x0*1\s*$/mi.test(await query(['query', key, '/v', 'DisableDeveloperTools']))) return { source: key };
  }
  return null;
}

// Why a browser did not start, in words the agent can pass on. `reason` is for
// the settings page's Check (mcp/browser-check.mjs).
const DLL_NOT_FOUND = [3221225781, -1073741515]; // 0xC0000135
const startFailure = (message, reason, extra = {}) => Object.assign(new Error(message), { reason, ...extra });
export function geckoStartError(kind, { executable, code, error, stderr = '', label = 'Firefox' } = {}) {
  const tail = stderr.slice(-2000);
  if (kind === 'spawn') {
    if (error?.code === 'ENOENT') return startFailure(`BROWSER_LANE_UNAVAILABLE: ${executable} was not found`, 'notFound');
    if (error?.code === 'UNKNOWN') return startFailure(`BROWSER_LANE_UNAVAILABLE: Windows refused to start ${executable} (spawn UNKNOWN). Smart App Control or an application control policy may be blocking an unsigned program (Windows Security > App & browser control); use a signed browser such as Firefox, or allow this one.`, 'blocked');
    return Object.assign(error, { reason: 'spawn' });
  }
  if (kind === 'exit') {
    if (DLL_NOT_FOUND.includes(code)) return startFailure(`BROWSER_LANE_UNAVAILABLE: ${label} exited ${code} (0xC0000135: a DLL it needs is missing). Install the Microsoft Visual C++ 2015-2022 x64 runtime (vcruntime140.dll, vcruntime140_1.dll, msvcp140.dll); some Firefox forks, such as Iceweasel, do not include it. ${tail}`.trimEnd(), 'dll', { exitCode: code });
    return startFailure(`BROWSER_LANE_UNAVAILABLE: ${label} exited ${code}; ${tail}`, 'exited', { exitCode: code });
  }
  // Only the headless notice, and no listening line: what an enterprise
  // policy against developer tools looks like when the pre-check missed it.
  const lines = tail.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const notice = lines.length > 0 && lines.every(line => /You are running in headless mode/i.test(line));
  return startFailure(`BROWSER_TIMEOUT: ${label} startup; ${tail}` + (notice ? ' Only the headless notice appeared: an enterprise policy (DisableDeveloperTools) may have turned off developer tools; about:policies in that browser lists the active policies.' : ''), 'timeout', { headlessOnly: notice });
}

// The Windows default browser first when it is a Firefox-family one (its
// ProgId), then App Paths; do not require firefox.exe or browserName=firefox.
export async function discoverGecko(env = process.env, progId, query = regQuery) {
  if (env.WCU_BROWSER_EXE) {
    const app = geckoApplication(env.WCU_BROWSER_EXE);
    if (!app) fail('BROWSER_ENGINE_MISMATCH', 'WCU_BROWSER_EXE has no Firefox-family application.ini ID');
    return app;
  }
  const candidates = [];
  if (/^FirefoxURL-/i.test(progId ?? '')) {
    const command = await query(['query', `HKCR\\${progId}\\shell\\open\\command`, '/ve']);
    const value = /REG_SZ\s+(.*)/.exec(command)?.[1];
    const exe = /^"([^"]+\.exe)"/i.exec(value ?? '')?.[1] ?? /^(.+?\.exe)(?:\s|$)/i.exec(value ?? '')?.[1];
    if (exe) candidates.push(exe);
  }
  for (const hive of ['HKCU', 'HKLM']) {
    const output = await query(['query', `${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths`, '/s']);
    for (const match of output.matchAll(/REG_(?:EXPAND_)?SZ\s+"?([^\r\n]+?\.exe)"?\s*$/gmi)) {
      candidates.push(match[1].replace(/%([^%]+)%/g, (_, key) => env[key] ?? `%${key}%`));
    }
  }
  return candidates.map(geckoApplication).find(Boolean) ?? null;
}

export class BidiConnection {
  constructor(socket, trace = () => {}) {
    this.socket = socket; this.trace = trace; this.next = 0; this.pending = new Map(); this.listeners = new Set(); this.closed = false;
    socket.addEventListener('message', event => this.receive(event.data));
    socket.addEventListener('close', () => this.fail(new Error('BROWSER_DISCONNECTED: BiDi socket closed')));
    socket.addEventListener('error', () => this.fail(new Error('BROWSER_DISCONNECTED: BiDi socket error')));
  }
  static async open(url, { timeoutMs = 5000, trace, WebSocketImpl = WebSocket } = {}) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'ws:' || !['127.0.0.1', '[::1]', 'localhost'].includes(parsed.hostname) || parsed.username || parsed.password || parsed.hash) fail('BROWSER_ENDPOINT', 'loopback ws endpoint without credentials or fragment required');
    if (parsed.pathname === '/') parsed.pathname = '/session';
    const socket = new WebSocketImpl(parsed.href);
    const connection = new BidiConnection(socket, trace);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { connection.close(); reject(new Error('BROWSER_TIMEOUT: BiDi WebSocket open')); }, timeoutMs);
      const finish = (error) => { clearTimeout(timer); error ? reject(error) : resolve(); };
      socket.addEventListener('open', () => finish(), { once: true });
      socket.addEventListener('error', () => finish(new Error('BROWSER_DISCONNECTED: BiDi upgrade failed')), { once: true });
    });
    return connection;
  }
  receive(data) {
    let message;
    try { message = JSON.parse(String(data)); } catch { this.fail(new Error('BROWSER_PROTOCOL: invalid JSON')); return; }
    this.trace('receive', message);
    if (message.type === 'event') { for (const listener of this.listeners) listener(message); return; }
    const item = this.pending.get(message.id);
    if (!item) return;
    this.pending.delete(message.id); clearTimeout(item.timer);
    if (message.type === 'error') {
      const errType = String(message.error ?? '').trim().toLowerCase();
      if (errType === 'no such node' || errType === 'no such handle') {
        item.reject(createBidiStaleNodeError(message.error, message.message));
      } else {
        item.reject(new Error(`BROWSER_BIDI_ERROR: ${message.error}: ${message.message}`));
      }
    }
    else if (message.type === 'success') item.resolve(message.result);
    else item.reject(new Error('BROWSER_PROTOCOL: unexpected BiDi response type'));
  }
  send(method, params = {}, timeoutMs = 15000, { unref = false } = {}) {
    if (this.closed) return Promise.reject(new Error('BROWSER_DISCONNECTED: BiDi socket closed'));
    const message = { id: ++this.next, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(message.id); reject(new Error(`BROWSER_TIMEOUT: ${method}; outcome unknown, do not automatically retry mutations`)); }, timeoutMs);
      if (unref || timeoutMs >= 60000) timer.unref?.();
      this.pending.set(message.id, { resolve, reject, timer });
      try { this.trace('send', message); this.socket.send(JSON.stringify(message)); }
      catch (error) { clearTimeout(timer); this.pending.delete(message.id); reject(error); }
    });
  }
  fail(error) { this.closed = true; for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(error); } this.pending.clear(); }
  close() { this.fail(new Error('BROWSER_DISCONNECTED: closed by lane')); try { this.socket.close(); } catch { } }
}

// Cold-start Gecko handshake shares the original 15 + 5 + 15 = 35 s ceiling
// across session.new, browser.setDownloadBehavior, and required session.subscribe
// so parent-process startup stalls do not misclassify download isolation or
// prematurely fail required subscriptions while keeping worst-case wait bounded.
export const BIDI_HANDSHAKE_TIMEOUTS = Object.freeze({
  totalMs: 35000,
  sessionNewMs: 15000,
  downloadBehaviorMs: 10000,
  coreSubscribeReserveMs: 15000,
  coreSubscribeMs: 20000,
});

export const FIREFOX_PREFS = Object.freeze({
  'browser.shell.checkDefaultBrowser': false, 'browser.startup.page': 0,
  'browser.startup.homepage': 'about:blank', 'browser.startup.homepage_override.mstone': 'ignore',
  'startup.homepage_welcome_url': '', 'startup.homepage_welcome_url.additional': '',
  'browser.aboutwelcome.enabled': false, 'browser.newtabpage.enabled': false,
  'browser.sessionstore.resume_from_crash': false, 'browser.sessionstore.resume_session_once': false,
  'browser.tabs.warnOnClose': false, 'browser.warnOnQuitShortcut': false,
  // app.update.disabledForTesting stops runtime update checks while RemoteAgent is active.
  'app.update.auto': false, 'app.update.enabled': false, 'app.update.disabledForTesting': true, 'app.normandy.enabled': false,
  'datareporting.policy.dataSubmissionEnabled': false, 'datareporting.healthreport.uploadEnabled': false,
  'toolkit.telemetry.enabled': false, 'toolkit.telemetry.unified': false,
  'browser.discovery.enabled': false,
  'accessibility.force_disabled': -1, 'accessibility.uia.enable': 1,
  'browser.tabs.loadInBackground': true, 'browser.tabs.loadDivertedInBackground': true,
});

export function geckoProfileName(executable) {
  // Branches can have incompatible profile versions; never share kept cookies
  // or session files just because two executables have the same engine ID.
  return 'kept-firefox-' + createHash('sha1').update(path.resolve(executable).toLowerCase()).digest('hex').slice(0, 16);
}

// A Firefox that still has a profile open makes a second one on the same
// folder wait without an error: only the headless notice, no BiDi port (#109).
// While it runs, its parent.lock cannot be opened (EBUSY). A browser that is
// just closing lets go within about 0.1 s, so wait a moment before saying busy.
export async function geckoProfileBusy(profile, { waitMs = 3000, open = openSync, close = closeSync } = {}) {
  const lock = path.join(profile, 'parent.lock'), deadline = Date.now() + waitMs;
  for (;;) {
    try { close(open(lock, 'r+')); return false; }
    catch (error) { if (error?.code !== 'EBUSY') return false; }
    if (Date.now() >= deadline) return true;
    await delay(100);
  }
}

const isPidAlive = pid => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
};
const defaultKillTree = pid => new Promise(resolve => {
  execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, () => resolve());
});

export async function launchGecko({ executable, root, downloadDir, headless = true, keep = false, timeoutMs = 20000, stopTimeoutMs = 3000, trace = () => {}, spawnImpl = spawn, killTreeImpl = defaultKillTree, env = process.env, policy = geckoPolicyBlock, profileBusy = geckoProfileBusy }) {
  // Firefox 161 activated its native startup window on Windows even with
  // background tabs. Keep automatic Gecko launch headless (#109).
  if (!headless) fail('BROWSER_BIDI_VISIBLE_UNVERIFIED', 'visible Firefox startup can take keyboard focus on Windows; choose Chrome or Edge for a visible window');
  const blocked = await policy(executable);
  if (blocked) {
    const name = geckoApplication(executable)?.name ?? 'this browser';
    throw startFailure(`BROWSER_POLICY_BLOCKED: an enterprise policy (DisableDeveloperTools, in ${blocked.source}) turns off developer tools, so ${name} cannot start WebDriver BiDi and the plugin cannot control it. Remove that policy or choose another browser; about:policies in ${name} lists the active policies.`, 'policy', { source: blocked.source });
  }
  mkdirSync(root, { recursive: true });
  const profile = keep ? path.join(root, geckoProfileName(executable)) : mkdtempSync(path.join(root, `bidi-${process.pid}-`));
  // Coordinate with the kept-profile cleaner via the outer sibling lock
  // (`<profile>.dsh-lock`) before creating/claiming `dsh-bidi-owner`, while
  // keeping `dsh-bidi-owner` inside the profile so older versions still see
  // that this profile is in use.
  let release = async () => {};
  const releaseOuter = keep ? await acquireProfileLock(profile + '.dsh-lock', { timeoutMs: 2500 }) : async () => {};
  try {
    mkdirSync(profile, { recursive: true });
    release = keep ? await acquireProfileLock(path.join(profile, 'dsh-bidi-owner'), { timeoutMs: 0 }) : async () => {};
    // The owner lock above stops a second plugin; a browser left running by an
    // earlier run (or started by hand on this folder) is caught here, before it
    // would make the new one wait 20 s for nothing.
    if (keep && await profileBusy(profile)) {
      await release();
      const name = geckoApplication(executable)?.name ?? 'Firefox';
      throw startFailure(`BROWSER_PROFILE_IN_USE: the kept sign-in profile ${profile} is open in another ${name} process, perhaps one left running by an earlier DSH run. A second ${name} on the same folder would wait without an error. Close that ${name} (in Task Manager, end the ${path.basename(executable)} processes) and try again.`, 'profileInUse');
    }
  } finally {
    await releaseOuter();
  }
  const args = ['-no-remote', '-new-instance', '-profile', profile, '-headless', '--remote-debugging-port', '0', 'about:blank'];
  let effectiveDownloadDir;
  let child;
  try {
    effectiveDownloadDir = path.resolve(downloadDir || env.WCU_BROWSER_DOWNLOADS || path.join(pluginDataRoot(env), 'downloads'));
    mkdirSync(effectiveDownloadDir, { recursive: true });
    const prefs = {
      ...FIREFOX_PREFS,
      'browser.download.folderList': 2,
      'browser.download.dir': effectiveDownloadDir,
      'browser.download.useDownloadDir': true,
      'browser.download.always_ask_before_handling_new_types': false,
      'browser.download.manager.showWhenStarting': false,
      'browser.download.start_downloads_in_tmp_dir': false,
    };
    writeFileSync(path.join(profile, 'user.js'), Object.entries(prefs).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join('\n') + '\n');
    // Mozilla Bug 2055849: MOZ_DISABLE_UPDATE_PROCESSING stops startup ProcessUpdates()
    // before user.js is read, preventing updater.exe exit-0 aborts and forced restarts of
    // the user's regular Firefox instance.
    const childEnv = Object.fromEntries(Object.entries(browserChildEnv(env)).filter(([k]) => k.toUpperCase() !== 'MOZ_DISABLE_UPDATE_PROCESSING'));
    childEnv.MOZ_DISABLE_UPDATE_PROCESSING = '1';
    trace('launch', { executable, args, profile });
    child = spawnImpl(executable, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: childEnv });
  } catch (error) {
    await release();
    if (!keep) rmSync(profile, { recursive: true, force: true });
    throw error;
  }
  // A program Windows refused to start emits 'error' and no 'exit': there is
  // no process to wait for.
  let stderr = '', exited = false, spawnFailed = false, cleanupPromise;
  const exit = new Promise(resolve => child.once('exit', (code, signal) => { exited = true; trace('exit', { pid: child.pid, code, signal }); resolve(); }));
  child.stdout.on('data', data => trace('stdout', String(data)));
  const cleanup = (force = false) => {
    if (!exited && !force) return;
    return cleanupPromise ??= release().then(() => {
      if (!keep) rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }).catch(error => trace('cleanupError', error.message));
  };
  void exit.then(() => cleanup());
  const waitExit = async ms => {
    if (exited || spawnFailed) return;
    const ac = new AbortController();
    try {
      await Promise.race([exit, delay(ms, undefined, { ref: false, signal: ac.signal }).catch(() => {})]);
    } finally {
      ac.abort();
    }
  };
  const stop = async () => {
    if (!exited) {
      try { child.kill(); } catch { }
    }
    await waitExit(stopTimeoutMs);
    if (!exited && !spawnFailed && process.platform === 'win32' && Number.isInteger(child.pid) && child.pid > 0) {
      trace('taskkill', { pid: child.pid });
      await killTreeImpl(child.pid).catch(error => trace('taskkillError', error?.message ?? String(error)));
      await waitExit(Math.min(stopTimeoutMs, 2000));
    }
    if (exited || spawnFailed || !isPidAlive(child.pid)) {
      await cleanup(true);
    } else {
      await cleanup();
    }
  };
  try {
    const endpoint = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(geckoStartError('timeout', { stderr })), timeoutMs);
      const finish = (error, url) => { clearTimeout(timer); error ? reject(error) : resolve(url); };
      child.once('error', error => { exited = true; spawnFailed = child.pid === undefined; finish(geckoStartError('spawn', { executable, error })); });
      child.once('exit', code => finish(geckoStartError('exit', { code, stderr })));
      child.stderr.on('data', data => {
        stderr = (stderr + data).slice(-16000); trace('stderr', String(data));
        const url = /WebDriver BiDi listening on (ws:\/\/[^\s]+)/.exec(stderr)?.[1];
        if (url) finish(null, url);
      });
    });
    return { child, profile, keep, downloadDir: effectiveDownloadDir, endpoint, stop, cleanup, exit, get exited() { return exited; }, get stderr() { return stderr; } };
  } catch (error) { await stop(); throw error; }
}

export function remoteValue(value) {
  if (!value) return undefined;
  if (value.type === 'node' || value.type === 'window') return value;
  if (value.type === 'array') return (value.value ?? []).map(remoteValue);
  if (value.type === 'object') return Object.fromEntries((value.value ?? []).map(([key, item]) => [typeof key === 'string' ? key : remoteValue(key), remoteValue(item)]));
  if (value.type === 'null') return null;
  return value.value;
}
export function localValue(value) {
  if (value === null) return { type: 'null' };
  if (Array.isArray(value)) return { type: 'array', value: value.map(localValue) };
  if (typeof value === 'object') return { type: 'object', value: Object.entries(value).map(([key, item]) => [key, localValue(item)]) };
  return { type: typeof value, ...(value === undefined ? {} : { value }) };
}
export function bidiUrl(value) {
  const text = String(value ?? '').trim();
  if (/^(?:https?|file):\/\//i.test(text) || text === 'about:blank' || /^data:/i.test(text)) return text;
  if (/^[\w-]+(\.[\w-]+)+(?::\d+)?(?:[/?#]\S*)?$/.test(text)) return `https://${text}`;
  fail('INVALID_ARGUMENTS', 'address requires a URL; use a search URL for search terms');
}
const SPECIAL_KEYS = { enter: '\uE007', return: '\uE007', tab: '\uE004', backspace: '\uE003', delete: '\uE017', escape: '\uE00C', esc: '\uE00C',
  left: '\uE012', up: '\uE013', right: '\uE014', down: '\uE015', home: '\uE011', end: '\uE010', pageup: '\uE00E', pagedown: '\uE00F', space: ' ' };
const MODIFIERS = { ctrl: '\uE009', control: '\uE009', shift: '\uE008', alt: '\uE00A', option: '\uE00A', meta: '\uE03D', win: '\uE03D' };
export function keyActions(keys) {
  if (!Array.isArray(keys) || !keys.length) fail('INVALID_ARGUMENTS', 'keys must contain one non-modifier');
  const modifiers = [], ordinary = [];
  for (const key of keys) {
    if (typeof key !== 'string') fail('INVALID_ARGUMENTS', 'keys must be strings');
    if (/[\uE000-\uF8FF\u0000-\u001F\u007F]/u.test(key)) fail('INVALID_ARGUMENTS', 'key contains reserved or control codepoints');
    const lower = key.toLowerCase();
    if (MODIFIERS[lower]) modifiers.push(MODIFIERS[lower]); else ordinary.push(key);
  }
  if (ordinary.length !== 1) fail('INVALID_ARGUMENTS', 'keys must contain one non-modifier');
  const lower = ordinary[0].toLowerCase();
  if ((modifiers.includes(MODIFIERS.ctrl) && ['c', 'v', 'x', 'insert'].includes(lower)) || (modifiers.includes(MODIFIERS.shift) && ['insert', 'delete'].includes(lower))) {
    fail('BROWSER_CLIPBOARD_SHORTCUT', 'Page input must not read or replace the system clipboard; to read exact page text use element_info(detailLevel:"full") or accessibility_tree, and to write use type_text or set_value.');
  }
  if (modifiers.includes(MODIFIERS.ctrl) && ['l', 't', 'n', 'w', 'r', 'tab'].includes(lower) || modifiers.includes(MODIFIERS.alt) || modifiers.includes(MODIFIERS.meta) || /^f\d+$/i.test(lower)) {
    fail('BROWSER_UI_SHORTCUT', 'browser chrome shortcuts are unavailable; use address/new-tab/close_window');
  }
  const value = SPECIAL_KEYS[lower] ?? (Array.from(ordinary[0]).length === 1 ? ordinary[0] : null);
  if (!value) fail('INVALID_ARGUMENTS', 'unsupported key');
  return [...new Set(modifiers)].map(value => ({ type: 'keyDown', value })).concat([{ type: 'keyDown', value }, { type: 'keyUp', value }], [...new Set(modifiers)].reverse().map(value => ({ type: 'keyUp', value })));
}

export class BidiBrowserLane {
  constructor({ env = process.env, connection, executable, progId, trace = () => {} } = {}) {
    this.env = env; this.connection = connection; this.executable = executable; this.progId = progId; this.trace = trace;
    this.key = 'b' + randomBytes(8).toString('hex'); this.tabs = new Map(); this.contexts = new Map(); this.childContextToParent = new Map(); this.treeBaselines = new Map();
    this.nextId = 0; this._dialogSeq = 0; this.queue = Promise.resolve(); this.stopping = false; this.seriesActive = () => false;
    this.downloadDir = path.resolve(env.WCU_BROWSER_DOWNLOADS || path.join(pluginDataRoot(env), 'downloads'));
    this.downloadDirConfigured = false;
    this.downloadEventsSupported = false;
    this.onVerifiedDownload = null;
    if (connection) this.listen(connection);
  }
  hasTab(tabKey) {
    if (!tabKey) return false;
    const tab = this.tabs.get(tabKey);
    return Boolean(tab && !tab.closed);
  }
  getTab(tabKey) {
    if (!tabKey) return null;
    const tab = this.tabs.get(tabKey);
    return tab && !tab.closed ? tab : null;
  }
  tabForContext(contextId) {
    if (!contextId) return null;
    const direct = this.contexts.get(contextId);
    if (direct) return direct;
    let cur = contextId;
    for (let depth = 0; depth < 16 && cur; depth++) {
      const parent = this.childContextToParent.get(cur);
      if (!parent) return null;
      const found = this.contexts.get(parent);
      if (found) return found;
      cur = parent;
    }
    return null;
  }
  pruneChildContextsFor(destroyedContextId) {
    if (!destroyedContextId || this.childContextToParent.size === 0) return;
    const removed = new Set([destroyedContextId]);
    this.childContextToParent.delete(destroyedContextId);
    let changed = true;
    while (changed) {
      changed = false;
      for (const [childId, parentId] of this.childContextToParent) {
        if (removed.has(parentId)) {
          removed.add(childId);
          this.childContextToParent.delete(childId);
          changed = true;
        }
      }
    }
  }
  hasDocumentChanged(beforeState, afterState) {
    return hasBidiDocumentChanged(beforeState, afterState);
  }
  markSensitiveFocus(tab) {
    if (!tab) return;
    const snap = { document: tab.document, docInstanceId: tab.docInstanceId ?? null, navSeq: tab.navSeq ?? 0, at: Date.now() };
    tab.lastSensitiveFocus = snap;
    tab.lastSensitiveSegment = snap;
  }
  clearSensitiveFocus(tab, { clearSegment = false } = {}) {
    if (!tab) return;
    tab.lastSensitiveFocus = null;
    if (clearSegment) tab.lastSensitiveSegment = null;
  }
  isKnownSensitiveFocus(tab) {
    const rec = tab?.lastSensitiveFocus;
    if (!rec) return false;
    return rec.document === tab.document && (rec.docInstanceId ?? null) === (tab.docInstanceId ?? null) && (rec.navSeq ?? 0) === (tab.navSeq ?? 0);
  }
  isInSensitiveSegment(tab) {
    const rec = tab?.lastSensitiveSegment;
    if (!rec) return false;
    return rec.document === tab.document && (rec.docInstanceId ?? null) === (tab.docInstanceId ?? null) && (rec.navSeq ?? 0) === (tab.navSeq ?? 0);
  }
  handleBidiDownloadWillBegin(tab, p = {}) {
    if (!tab || tab.closed) return;
    tab.loading = false;
    // Firefox emits browsingContext.navigationStarted right before browsingContext.downloadWillBegin
    // for attachment downloads; restore page state when that navigation turned into a download.
    const navSnap = tab._lastNavSnapshot;
    if (navSnap && (!p.navigation || !navSnap.navigation || navSnap.navigation === p.navigation)) {
      tab.url = navSnap.url;
      tab.navSeq = navSnap.navSeq;
      tab.docSeq = navSnap.docSeq;
      tab.document = navSnap.document;
      tab.docInstanceId = navSnap.docInstanceId;
      tab.ids = navSnap.ids;
      tab.byShared = navSnap.byShared;
      if (Array.isArray(navSnap.unattributedTriggers) && navSnap.unattributedTriggers.length > 0 && (!tab._recentUnattributedDownloadTriggers || tab._recentUnattributedDownloadTriggers.length === 0)) {
        tab._recentUnattributedDownloadTriggers = navSnap.unattributedTriggers;
      }
      if (navSnap.lastActionDownloadCausalMeta && !tab._lastActionDownloadCausalMeta) {
        tab._lastActionDownloadCausalMeta = navSnap.lastActionDownloadCausalMeta;
      }
      tab._lastNavSnapshot = null;
    }
    const now = Date.now();
    const dlUrl = typeof p.url === 'string' ? p.url : '';
    let reqRec = null;
    if (dlUrl && tab._recentRequestStartByUrl instanceof Map) {
      const bucket = tab._recentRequestStartByUrl.get(dlUrl);
      if (bucket && Array.isArray(bucket.pending)) {
        bucket.pending = bucket.pending.filter(entry => entry && (now - (entry.recordedAt ?? entry.startedAt ?? 0) <= 15000));
        if (bucket.pending.length > 0) {
          const duplicateIndependentRequest = bucket.pending.length >= 2;
          const chosen = bucket.pending.shift();
          reqRec = { ...chosen, duplicateIndependentRequest };
        }
      } else if (bucket) {
        reqRec = bucket;
      }
    }
    const redirectChainUrls = Array.isArray(reqRec?.redirectChainUrls) ? [...reqRec.redirectChainUrls] : (dlUrl ? [dlUrl] : []);
    const duplicateIndependentRequest = Boolean(reqRec?.duplicateIndependentRequest);
    const wfCtx = reqRec?.workflowRunId ? { runId: reqRec.workflowRunId, stepNumber: reqRec.producerStep } : (tab._activeWorkflowContext ?? null);
    const requestInitiatedObserved = Boolean(reqRec && Number.isFinite(reqRec.startedAt));
    const initialMethod = typeof reqRec?.initialMethod === 'string' ? reqRec.initialMethod : '';
    const initiatedAt = requestInitiatedObserved ? Math.min(reqRec.startedAt, now) : now;
    const guid = typeof p.download === 'string' && p.download.trim() ? p.download.trim() : '';
    if (!guid) return; // Require authoritative BiDi download ID; never correlate by shared navigation ID.
    const suggestedFilename = String(p.suggestedFilename || '').trim();
    const originalFilename = typeof reqRec?.contentDispositionFilename === 'string' && reqRec.contentDispositionFilename
      ? reqRec.contentDispositionFilename
      : '';
    const hasContentDispositionFilename = Boolean(originalFilename || reqRec?.hasContentDispositionFilenameParam === true);
    const origin = dlUrl && URL.canParse(dlUrl) ? new URL(dlUrl).origin : (tab.url && URL.canParse(tab.url) ? new URL(tab.url).origin : null);
    const safeDlUrl = dlUrl ? sanitizePublicDownloadUrl(dlUrl, 300) : '';
    const item = {
      guid,
      contextId: tab.context,
      state: 'inProgress',
      transfer: 'started',
      tracking: 'active',
      file: 'unverified',
      uiProjection: 'started',
      name: suggestedFilename,
      suggestedFilename,
      ...(safeDlUrl ? { url: safeDlUrl } : {}),
      ...(origin ? { origin } : {}),
      _provenance: {
        guid,
        startedAt: now,
        initiatedAt,
        requestInitiatedObserved,
        initialMethod,
        ...(originalFilename ? { originalFilename } : {}),
        ...(hasContentDispositionFilename ? { hasContentDispositionFilename: true } : {}),
        url: dlUrl && dlUrl.length <= 4096 ? dlUrl : '',
        redirectChainUrls: redirectChainUrls.slice(0, 8),
        duplicateIndependentRequest,
        workflowRunId: wfCtx?.runId ?? null,
        producerStep: wfCtx?.stepNumber ?? null,
        tabId: tab.key,
        targetId: tab.context,
      },
    };
    if (!Array.isArray(tab.downloads)) tab.downloads = [];
    if (tab.downloads.length >= 64) tab.downloads.shift();
    tab.downloads.push(item);
    const watchers = tab.downloadStartWatchers;
    if (watchers && watchers.size > 0) {
      for (const starts of watchers) {
        if (starts.length >= 64) starts.shift();
        starts.push({
          guid,
          suggestedFilename,
          name: suggestedFilename,
          ...(originalFilename ? { originalFilename } : {}),
          ...(hasContentDispositionFilename ? { hasContentDispositionFilename: true } : {}),
          url: dlUrl && dlUrl.length <= 4096 ? dlUrl : '',
          redirectChainUrls: redirectChainUrls.slice(0, 8),
          duplicateIndependentRequest,
          requestInitiatedObserved,
          initialMethod,
          startedAt: now,
          initiatedAt,
          workflowRunId: item._provenance.workflowRunId,
          producerStep: item._provenance.producerStep,
        });
      }
    } else if (Array.isArray(tab._recentUnattributedDownloadTriggers) && tab._recentUnattributedDownloadTriggers.length > 0) {
      // R8-02: Never drop/shift a prior trigger on first observed download — one action can trigger
      // multiple downloads (instant + delayed). Associate the GUID with the earliest trigger instead.
      const targetTrig = tab._recentUnattributedDownloadTriggers[0];
      if (targetTrig) {
        if (guid) {
          const guids = (targetTrig.observedDownloadGuids ??= []);
          if (!guids.includes(guid)) guids.push(guid);
        }
        targetTrig.observedDownloadCount = (targetTrig.observedDownloadCount ?? 0) + 1;
      }
    }
  }
  verifyBidiDownloadFile(tab, item, rawPath = '') {
    // Always verify exact downloadEnd.filepath — never fall back to suggestedFilename,
    // because Firefox renames duplicate downloads to name(1).ext and a fallback would misbind an older file.
    const candidate = String(rawPath || '').trim();
    const failVerify = reason => {
      item.file = 'unavailable';
      item.uiProjection = 'completed';
      item.failureReason = reason;
      delete item.verifiedPath;
    };
    if (!candidate) return failVerify('missing_filepath');
    const afterDrive = /^[a-zA-Z]:/.test(candidate) ? candidate.slice(2) : candidate;
    if (afterDrive.includes(':')) return failVerify('ntfs_ads_forbidden');
    if (/\.(?:part|crdownload|tmp)$/i.test(candidate)) return failVerify('incomplete_temp_extension');
    let st;
    try { st = lstatSync(candidate); } catch { return failVerify('file_missing'); }
    if (!st.isFile() || st.isSymbolicLink()) return failVerify('non_regular_or_symlink');
    let realFile, realRoot;
    try {
      realFile = (realpathSync.native ?? realpathSync)(candidate);
      realRoot = (realpathSync.native ?? realpathSync)(this.downloadDir);
    } catch { return failVerify('realpath_failed'); }
    const normFile = realFile.toLowerCase();
    const normRoot = realRoot.replace(/[\\/]+$/, '').toLowerCase();
    if (normFile !== normRoot && !normFile.startsWith(normRoot + path.sep.toLowerCase())) {
      return failVerify('outside_download_dir');
    }
    const execRisk = typeof globalThis.dshDownloadTracker?.isDangerousExecutableExtension === 'function'
      ? Boolean(globalThis.dshDownloadTracker.isDangerousExecutableExtension(realFile))
      : /\.(?:exe|bat|cmd|com|msi|msp|ps1|psm1|psd1|vbs|vbe|js|jse|wsf|wsh|scr|pif|hta|cpl|jar|reg|lnk|dll|sys|drv|ocx|sh|bash|zsh|py|rb|pl|php|docm|xlsm|pptm|dotm|xltm|potm|xlam|ppam|sldm|appref-ms|msix)$/i.test(realFile);
    item.file = 'verified';
    item.uiProjection = 'file_verified';
    item.verifiedPath = realFile;
    item.bytes = st.size;
    item.executableRisk = execRisk;
    delete item.failureReason;
    if (!execRisk) {
      let computedSha = typeof item.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(item.sha256) ? item.sha256.toLowerCase() : '';
      if (!computedSha) {
        try {
          const sig = snapshotFileSignature(realFile, { expectedRoot: realRoot });
          if (sig?.exists && typeof sig.sha256 === 'string' && sig.sha256) computedSha = sig.sha256;
        } catch { }
      }
      if (computedSha) item.sha256 = computedSha;
      if (typeof this.onVerifiedDownload === 'function') {
        try {
          const rec = {
            recordId: `bidi-${this.key}-${item.guid}`,
            source: 'bidi',
            sourceLane: 'browser_bidi',
            browserId: this.key,
            browserTab: tab.key,
            tabId: tab.key,
            targetId: tab.context,
            cdpGuid: item.guid,
            guid: item.guid,
            suggestedFilename: item.suggestedFilename,
            name: item.name,
            origin: item.origin,
            transfer: 'completed',
            tracking: 'ended',
            file: 'verified',
            uiProjection: 'file_verified',
            verifiedPath: realFile,
            filePath: realFile,
            bytes: st.size,
            executableRisk: false,
            ...(computedSha ? { sha256: computedSha } : {}),
          };
          if (item._provenance) Object.defineProperty(rec, '_provenance', { value: { ...item._provenance }, enumerable: false });
          this.onVerifiedDownload(rec);
          if (typeof rec.sha256 === 'string' && rec.sha256) item.sha256 = rec.sha256;
          if (typeof rec.artifactId === 'string' && rec.artifactId) item.artifactId = rec.artifactId;
        } catch { }
      }
    }
  }
  handleBidiDownloadEnd(tab, p = {}) {
    if (!tab || tab.closed) return;
    // Match strictly by (context, download) pair; never correlate by shared page navigation ID
    // and never fabricate a synthetic downloadWillBegin for an orphaned downloadEnd.
    const guid = typeof p.download === 'string' && p.download.trim() ? p.download.trim() : '';
    if (!Array.isArray(tab.downloads)) tab.downloads = [];
    const item = guid
      ? tab.downloads.find(d => d && d.guid === guid && (!d.contextId || d.contextId === tab.context))
      : null;
    if (!item) {
      const safeObsUrl = p.url ? sanitizePublicDownloadUrl(p.url, 300) : '';
      const obs = {
        unattributed: true,
        state: p.status === 'complete' ? 'completed' : 'canceled',
        transfer: p.status === 'complete' ? 'completed' : 'canceled',
        tracking: 'ended',
        file: 'unverified',
        uiProjection: p.status === 'complete' ? 'completed' : 'tracking_interrupted',
        ...(safeObsUrl ? { url: safeObsUrl } : {}),
        ...(p.filepath || p.filePath ? { observedFilename: path.basename(String(p.filepath || p.filePath)) } : {}),
        at: Date.now(),
      };
      if (!Array.isArray(tab.unattributedDownloads)) tab.unattributedDownloads = [];
      if (tab.unattributedDownloads.length >= 32) tab.unattributedDownloads.shift();
      tab.unattributedDownloads.push(obs);
      return;
    }
    if (p.status === 'complete') {
      item.state = 'completed';
      item.transfer = 'completed';
      item.tracking = 'ended';
      this.verifyBidiDownloadFile(tab, item, p.filepath || p.filePath || '');
    } else {
      item.state = 'canceled';
      item.transfer = 'canceled';
      item.tracking = 'ended';
      item.file = 'unverified';
      item.uiProjection = 'tracking_interrupted';
      delete item.verifiedPath;
    }
  }
  sanitizeBidiDownloadItem(item) {
    const { guid: _g, navigation: _n, contextId: _c, _provenance, ...detail } = item;
    if (detail.url !== undefined) {
      const safeUrl = sanitizePublicDownloadUrl(detail.url, 300);
      if (safeUrl) detail.url = safeUrl;
      else delete detail.url;
    }
    if (_provenance) Object.defineProperty(detail, '_provenance', { value: { ..._provenance }, enumerable: false });
    return detail;
  }
  reportDownloads(tab) {
    if (!tab || !Array.isArray(tab.downloads) || tab.downloads.length === 0) return [];
    const items = tab.downloads.map(item => this.sanitizeBidiDownloadItem(item));
    tab.downloads = tab.downloads.filter(item => item.state === 'inProgress');
    return items;
  }
  async collectActionDownloads(tab, starts = [], { maxWaitMs = 400 } = {}) {
    if (!tab || !Array.isArray(starts) || starts.length === 0 || !Array.isArray(tab.downloads)) return [];
    const wantedGuids = new Set(starts.map(s => s?.guid).filter(Boolean));
    const matchesItem = item => Boolean(item?.guid && wantedGuids.has(item.guid));
    const deadline = Date.now() + Math.max(0, Math.min(1500, maxWaitMs));
    while (tab.downloads.some(item => matchesItem(item) && item.state === 'inProgress') && Date.now() < deadline) {
      await delay(30);
    }
    const matched = [];
    const remaining = [];
    for (const item of tab.downloads) {
      if (matchesItem(item)) {
        matched.push(this.sanitizeBidiDownloadItem(item));
        if (item.state === 'inProgress') remaining.push(item);
      } else {
        remaining.push(item);
      }
    }
    tab.downloads = remaining;
    return matched;
  }
  assertBatchActionSupported(action, args = {}) {
    if (args?.expectRow !== undefined) {
      throw createBidiUnsupportedError(
        'expectRow virtual-row identity verification is not supported in Firefox BiDi tabs; action was not sent.',
        { reason: 'expect_row_unsupported', checks: { row: 'unsupported' }, suggestedAction: 'use_chromium_or_reread_row_before_acting' },
      );
    }
    if (args?.viewportFingerprint !== undefined) {
      throw createBidiUnsupportedError(
        'viewportFingerprint verification is not supported in Firefox BiDi tabs; action was not sent.',
        { reason: 'viewport_fingerprint_unsupported', suggestedAction: 'use_chromium_for_viewport_fingerprint_guard' },
      );
    }
    if (args?.expectDialog !== undefined) {
      throw createBidiUnsupportedError(
        'expectDialog automatic dialog handling is not supported in Firefox BiDi tabs; action was not sent.',
        { reason: 'expect_dialog_unsupported', suggestedAction: 'use_chromium_or_handle_dialog_explicitly' },
      );
    }
    if (action === 'locate') {
      throw createBidiUnsupportedError(
        'locate / target / expect require the Chromium accessibility tree and are not supported in Firefox BiDi tabs; use find with explicit elementId or Chromium.',
        { reason: 'locate_unsupported', suggestedAction: 'use_find_and_element_id_or_chromium' },
      );
    }
    if (action === 'drag' || action === 'activate_window' || action === 'expect' || action === 'target') {
      throw createBidiUnsupportedError(
        `${action} is not supported in Firefox BiDi tabs; action was not sent.`,
        { reason: `${action}_unsupported`, suggestedAction: 'use_chromium_or_supported_bidi_action' },
      );
    }
    if (action === 'click' && Array.isArray(args?.modifiers) && args.modifiers.length) {
      throw createBidiUnsupportedError(
        'click modifiers are supported in Chromium tabs only.',
        { reason: 'click_modifiers_unsupported', suggestedAction: 'use_chromium_for_click_modifiers' },
      );
    }
    if (action === 'keypress' && (args?.holdMs ?? 0) > 0) {
      throw createBidiUnsupportedError(
        'keypress holdMs is supported in Chromium tabs only.',
        { reason: 'keypress_hold_unsupported', suggestedAction: 'use_chromium_for_keypress_hold' },
      );
    }
    if (action === 'keypress' && Array.isArray(args?.thenKeys) && args.thenKeys.length > 0) {
      throw createBidiUnsupportedError(
        'keypress thenKeys is supported in Chromium tabs only; send individual keypress calls or use Chromium.',
        { reason: 'keypress_then_keys_unsupported', suggestedAction: 'use_chromium_or_individual_keypress' },
      );
    }
  }
  listen(connection) {
    connection.listeners.add(message => {
      const p = message.params ?? {};
      if (message.method === 'network.beforeRequestSent' && p.request?.request) {
        const reqTab = this.tabForContext(p.context);
        let blocked = false;
        if (p.isBlocked) {
          try {
            blocked = isBlockedRuntimeRequestUrl(p.request.url ?? '', this.env, { isNavigation: Boolean(p.navigation), approvedFileUrl: reqTab?.approvedFileUrl, checkFileRoots: true }).blocked;
          } catch { blocked = true; }
          this.connection?.send(blocked ? 'network.failRequest' : 'network.continueRequest', { request: p.request.request }, 3000).catch(() => {});
        }
        if (!blocked && reqTab?.requests) {
          const reqUrl = String(p.request.url ?? '');
          if (reqUrl) {
            const nowReq = Date.now();
            const reqMap = (reqTab._recentRequestStartByUrl ??= new Map());
            const chainMap = (reqTab._recentRequestChainById ??= new Map());
            const reqId = p.request.request ? String(p.request.request) : '';
            const prevChain = reqId ? chainMap.get(reqId) : null;
            const wfCtx = reqTab._activeWorkflowContext ?? null;
            const urls = prevChain ? [...prevChain.urls] : [];
            if (!urls.includes(reqUrl)) urls.push(reqUrl);
            const rootId = prevChain?.rootId || (reqId ? `bidi:${reqId}` : `bidi:anon:${nowReq}`);
            const startedAt = prevChain?.startedAt ?? nowReq;
            const normMethod = typeof p.request.method === 'string' && p.request.method.trim() ? p.request.method.trim().toUpperCase() : '';
            const initialMethod = prevChain?.initialMethod || normMethod || '';
            const baseEntry = {
              startedAt,
              recordedAt: nowReq,
              initialMethod,
              workflowRunId: prevChain?.workflowRunId ?? (wfCtx?.runId ?? null),
              producerStep: prevChain?.producerStep ?? (wfCtx?.stepNumber ?? null),
              redirectChainUrls: urls.slice(0, 8),
              rootId,
            };
            if (reqId) {
              if (chainMap.size >= 64) chainMap.delete(chainMap.keys().next().value);
              chainMap.set(reqId, { ...baseEntry, urls: baseEntry.redirectChainUrls });
            }
            const existingBucket = reqMap.get(reqUrl);
            const list = Array.isArray(existingBucket?.pending)
              ? existingBucket.pending.filter(item => item && (nowReq - (item.recordedAt ?? item.startedAt ?? 0) <= 15000))
              : [];
            const idx = list.findIndex(item => item.rootId === rootId);
            if (idx >= 0) {
              const prev = list[idx];
              list[idx] = {
                ...prev,
                recordedAt: nowReq,
                startedAt: Math.min(prev.startedAt ?? startedAt, startedAt),
                redirectChainUrls: prev.redirectChainUrls.length >= baseEntry.redirectChainUrls.length
                  ? prev.redirectChainUrls
                  : baseEntry.redirectChainUrls,
              };
            } else {
              list.push({ ...baseEntry });
            }
            if (reqMap.size >= 64 && !reqMap.has(reqUrl)) reqMap.delete(reqMap.keys().next().value);
            reqMap.set(reqUrl, { pending: list.slice(-8) });
          }
          reqTab.requests.onRequestWillBeSent({
            requestId: p.request.request,
            type: bidiResourceType(p),
            request: {
              url: reqUrl,
              method: p.request.method ?? 'GET',
              headers: bidiHeadersToObject(p.request.headers),
            },
          });
        }
        return;
      }
      if (message.method === 'browsingContext.contextCreated' && p.context) {
        if (p.parent == null) {
          this.tabFor(p);
        } else {
          if (this.childContextToParent.size >= 256 && !this.childContextToParent.has(p.context)) {
            this.childContextToParent.delete(this.childContextToParent.keys().next().value);
          }
          this.childContextToParent.set(p.context, p.parent);
        }
        if (Array.isArray(p.children) && p.children.length) {
          this.recordChildContexts(p.context, p.children);
        }
      }
      if (message.method === 'browsingContext.downloadWillBegin') {
        const dlTab = this.tabForContext(p.context);
        if (dlTab) this.handleBidiDownloadWillBegin(dlTab, p);
        return;
      }
      if (message.method === 'browsingContext.downloadEnd') {
        const dlTab = this.tabForContext(p.context);
        if (dlTab) this.handleBidiDownloadEnd(dlTab, p);
        return;
      }
      if (message.method === 'network.responseStarted' && p.request?.request) {
        const respTab = this.tabForContext(p.context);
        if (respTab) {
          const reqId = String(p.request.request);
          const rootId = `bidi:${reqId}`;
          const chainRec = respTab._recentRequestChainById?.get(reqId);
          const targetUrl = String(p.request.url ?? '') || (chainRec?.urls?.[chainRec.urls.length - 1] ?? '');
          const status = Number(p.response?.status ?? 0);
          const headersObj = bidiHeadersToObject(p.response?.headers);
          if (status === 204 || status === 205 || status === 304) {
            const bucket = targetUrl && respTab._recentRequestStartByUrl?.get(targetUrl);
            if (bucket && Array.isArray(bucket.pending)) {
              bucket.pending = bucket.pending.filter(entry => entry && entry.rootId !== rootId);
            }
          } else {
            const cdInfo = parseContentDispositionFromBidiHeaders(p.response?.headers);
            if (cdInfo.filename || cdInfo.hasFilenameParam) {
              if (chainRec) {
                if (cdInfo.filename) chainRec.contentDispositionFilename = cdInfo.filename;
                if (cdInfo.hasFilenameParam) chainRec.hasContentDispositionFilenameParam = true;
              }
              const bucket = targetUrl && respTab._recentRequestStartByUrl?.get(targetUrl);
              if (bucket && Array.isArray(bucket.pending)) {
                for (let i = bucket.pending.length - 1; i >= 0; i--) {
                  if (bucket.pending[i] && bucket.pending[i].rootId === rootId) {
                    if (cdInfo.filename) bucket.pending[i].contentDispositionFilename = cdInfo.filename;
                    if (cdInfo.hasFilenameParam) bucket.pending[i].hasContentDispositionFilenameParam = true;
                    break;
                  }
                }
              }
            }
          }
          if (this.contexts.get(p.context) === respTab) {
            const rawMime = String(p.response?.mimeType || headersObj['content-type'] || '').split(';')[0].trim().toLowerCase();
            if (rawMime && (p.navigation || bidiResourceType(p) === 'Document')) {
              respTab.documentContentType = rawMime;
            }
            respTab.requests?.onResponseReceived({
              requestId: p.request.request,
              response: {
                status: p.response?.status,
                mimeType: p.response?.mimeType ?? '',
                headers: headersObj,
              },
            });
          }
        }
        return;
      }
      if (message.method === 'network.fetchError' && p.request?.request) {
        const errTab = this.tabForContext(p.context);
        if (errTab) {
          const reqId = String(p.request.request);
          const rootId = `bidi:${reqId}`;
          const chainRec = errTab._recentRequestChainById?.get(reqId);
          const targetUrl = String(p.request.url ?? '') || (chainRec?.urls?.[chainRec.urls.length - 1] ?? '');
          const bucket = targetUrl && errTab._recentRequestStartByUrl?.get(targetUrl);
          if (bucket && Array.isArray(bucket.pending)) {
            bucket.pending = bucket.pending.filter(entry => entry && entry.rootId !== rootId);
          }
          if (this.contexts.get(p.context) === errTab) {
            errTab.requests?.onLoadingFailed(p.request.request);
          }
        }
        return;
      }
      if (message.method === 'browsingContext.userPromptOpened') {
        const promptTab = this.tabForContext(p.context);
        if (promptTab && !promptTab.closed) {
          const cleanMessage = sanitizeInvisibleText(p.message ?? '').text.slice(0, 300);
          promptTab.dialog = {
            context: p.context,
            seq: ++this._dialogSeq,
            type: p.type,
            message: cleanMessage,
            ...(p.defaultValue !== undefined ? { defaultValue: p.defaultValue } : {}),
          };
          for (const wake of promptTab.promptWaiters) wake();
        }
        return;
      }
      if (message.method === 'browsingContext.userPromptClosed') {
        const promptTab = this.tabForContext(p.context);
        if (promptTab && promptTab.dialog && (!p.context || !promptTab.dialog.context || promptTab.dialog.context === p.context)) {
          promptTab.dialog = null;
        }
        return;
      }
      if (message.method === 'browsingContext.contextDestroyed' && p.context && this.childContextToParent.has(p.context)) {
        const ownerTab = this.tabForContext(p.context);
        if (ownerTab?.dialog && ownerTab.dialog.context === p.context) {
          ownerTab.dialog = null;
        }
        this.pruneChildContextsFor(p.context);
        return;
      }
      const tab = this.contexts.get(p.context);
      if (!tab) return;
      if (message.method === 'network.responseCompleted' && p.request?.request) {
        tab.requests?.onLoadingFinished(p.request.request);
        return;
      }
      if (message.method === 'browsingContext.contextDestroyed') {
        tab.closed = true;
        tab.loading = false;
        tab.dialog = null;
        tab.downloadStartWatchers?.clear?.();
        tab._recentUnattributedDownloadTriggers = [];
        tab._lastActionDownloadCausalMeta = null;
        tab._recentRequestStartByUrl?.clear?.();
        tab._recentRequestChainById?.clear?.();
        tab._activeWorkflowContext = null;
        this.pruneChildContextsFor(p.context);
        this.tabs.delete(tab.key);
        this.contexts.delete(p.context);
        for (const wake of tab.promptWaiters) wake();
      }
      if (message.method === 'browsingContext.navigationStarted') {
        tab._lastNavSnapshot = {
          navigation: p.navigation ?? null,
          url: tab.url,
          navSeq: tab.navSeq ?? 0,
          docSeq: tab.docSeq ?? 1,
          document: tab.document,
          docInstanceId: tab.docInstanceId ?? null,
          ids: new Map(tab.ids),
          byShared: new Map(tab.byShared),
          unattributedTriggers: Array.isArray(tab._recentUnattributedDownloadTriggers)
            ? [...tab._recentUnattributedDownloadTriggers]
            : [],
          lastActionDownloadCausalMeta: tab._lastActionDownloadCausalMeta ?? null,
        };
        tab.loading = true;
        tab.ids.clear();
        tab.byShared.clear();
        tab.sharedIdToContext?.clear?.();
        tab.sensitiveByShared.clear();
        tab.frameCoverage = null;
        tab.documentContentType = '';
        tab.pdfViewer = null;
        tab.last = null;
        tab.lastCapture = null;
        tab.navSeq = (tab.navSeq ?? 0) + 1;
        tab.docSeq = (tab.docSeq ?? 1) + 1;
        tab.document = `doc-${tab.docSeq}`;
        tab.docInstanceId = null;
        tab.lastSensitiveFocus = null;
        tab.lastSensitiveSegment = null;
        tab._recentUnattributedDownloadTriggers = [];
        tab._lastActionDownloadCausalMeta = null;
        tab.requests?.beginAction();
        if (p.url !== undefined) tab.url = p.url;
        if (tab.approvedFileUrl) {
          let sameApproved = false;
          if (/^file:/i.test(p.url ?? '')) {
            try { sameApproved = canonicalFileUrl(p.url) === tab.approvedFileUrl; }
            catch { sameApproved = false; }
          }
          if (!sameApproved) tab.approvedFileUrl = undefined;
        }
      }
      if (message.method === 'browsingContext.domContentLoaded' || message.method === 'browsingContext.load') {
        tab._lastNavSnapshot = null;
        tab.loading = false;
        tab.loadSeq = (tab.loadSeq ?? 0) + 1;
        if (p.url !== undefined) tab.url = p.url;
      }
      if (message.method === 'browsingContext.navigationAborted' || message.method === 'browsingContext.navigationFailed') {
        tab._lastNavSnapshot = null;
        tab.loading = false;
      }
      if (message.method === 'browsingContext.historyUpdated' || message.method === 'browsingContext.fragmentNavigated') {
        if (p.url !== undefined) {
          const prevScope = parseScopeUrl(tab.url);
          const nextScope = parseScopeUrl(p.url);
          tab.url = p.url;
          if (
            (prevScope.origin && prevScope.origin !== 'null' && nextScope.origin && nextScope.origin !== 'null' && prevScope.origin !== nextScope.origin) ||
            (prevScope.pathname && nextScope.pathname && prevScope.pathname !== nextScope.pathname)
          ) {
            tab.navSeq = (tab.navSeq ?? 0) + 1;
          }
        }
      }
    });
  }
  async ensure(request) {
    check(request);
    if (this.stopping) fail('BROWSER_DISCONNECTED', 'lane is stopping');
    if (this.env.WCU_BROWSER_LANE === 'off') fail('BROWSER_LANE_UNAVAILABLE', 'browser lane is disabled');
    if (this.launching) { const connection = await this.launching; check(request); return connection; }
    if (this.connection?.closed) fail('BROWSER_DISCONNECTED', 'restart lane after disconnect; mutation replay is unsafe');
    if (this.connection) return this.connection;
    this.launching ??= (async () => {
      let endpoint = this.env.WCU_BROWSER_BIDI_URL;
      if (!endpoint) {
        if (this.env.WCU_BROWSER_SIGNIN === '1' && this.env.WCU_BROWSER_SIGNIN_MODE === 'allowlist') {
          fail('BROWSER_SIGNIN_ALLOWLIST_UNSUPPORTED_IN_FIREFOX', 'Site-selected Keep sign-ins (allowlist) is only supported on Chromium browsers (Chrome, Edge, or custom Chromium); choose Chrome or Edge, or switch Keep sign-ins scope to All sites / turn Keep sign-ins off.');
        }
        this.executable ??= await discoverGecko(this.env, this.progId);
        if (!this.executable) fail('BROWSER_LANE_UNAVAILABLE', 'no registered Firefox-family application found; set WCU_BROWSER_EXE');
        // Always headless: a visible Gecko window that never takes the
        // foreground is not verified yet. Settings turn 显示浏览器窗口 off for
        // Firefox, and health and list_windows report visible:false.
        mkdirSync(this.downloadDir, { recursive: true });
        this.owned = await launchGecko({
          executable: this.executable.path,
          root: this.env.WCU_BROWSER_PROFILE || path.join(pluginDataRoot(this.env), 'agent-browser'),
          downloadDir: this.downloadDir,
          headless: true,
          keep: this.env.WCU_BROWSER_SIGNIN === '1',
          trace: this.trace,
          env: this.env,
        });
        endpoint = this.owned.endpoint;
      } else {
        try { mkdirSync(this.downloadDir, { recursive: true }); } catch { }
      }
      try {
        const connection = await BidiConnection.open(endpoint, { trace: this.trace });
        this.connection = connection;
        const handshake = this.handshakeTimeouts ?? BIDI_HANDSHAKE_TIMEOUTS;
        const totalMs = handshake.totalMs ?? BIDI_HANDSHAKE_TIMEOUTS.totalMs;
        const sessionNewMs = handshake.sessionNewMs ?? BIDI_HANDSHAKE_TIMEOUTS.sessionNewMs;
        const downloadBehaviorMs = handshake.downloadBehaviorMs ?? BIDI_HANDSHAKE_TIMEOUTS.downloadBehaviorMs;
        const coreSubscribeReserveMs = handshake.coreSubscribeReserveMs ?? BIDI_HANDSHAKE_TIMEOUTS.coreSubscribeReserveMs;
        const coreSubscribeMs = handshake.coreSubscribeMs ?? BIDI_HANDSHAKE_TIMEOUTS.coreSubscribeMs;
        const handshakeDeadline = performance.now() + totalMs;
        const remainingHandshakeMs = () => Math.floor(handshakeDeadline - performance.now());
        const sessionNewTimeout = Math.min(sessionNewMs, remainingHandshakeMs());
        if (sessionNewTimeout <= 0) {
          throw new Error('BROWSER_TIMEOUT: session.new; outcome unknown, do not automatically retry mutations');
        }
        await connection.send('session.new', { capabilities: { alwaysMatch: { unhandledPromptBehavior: { default: 'ignore' } } } }, sessionNewTimeout);
        this.sessionOwned = true; this.listen(connection);
        const downloadTimeout = Math.min(downloadBehaviorMs, Math.max(0, remainingHandshakeMs() - coreSubscribeReserveMs));
        if (downloadTimeout > 0) {
          try {
            await connection.send('browser.setDownloadBehavior', {
              downloadBehavior: { type: 'allowed', destinationFolder: this.downloadDir },
            }, downloadTimeout);
            this.downloadDirConfigured = true;
          } catch {
            // Managed launchGecko sets browser.download.dir via user.js; external BiDi endpoints cannot guarantee isolation.
            this.downloadDirConfigured = Boolean(this.owned?.downloadDir);
          }
        } else {
          this.downloadDirConfigured = Boolean(this.owned?.downloadDir);
        }
        const coreSubscribeTimeout = Math.min(coreSubscribeMs, remainingHandshakeMs());
        if (coreSubscribeTimeout <= 0) {
          throw new Error('BROWSER_TIMEOUT: session.subscribe; outcome unknown, do not automatically retry mutations');
        }
        await connection.send('session.subscribe', {
          events: [
            'browsingContext.contextCreated',
            'browsingContext.contextDestroyed',
            'browsingContext.navigationStarted',
            'browsingContext.domContentLoaded',
            'browsingContext.load',
            'browsingContext.fragmentNavigated',
            'browsingContext.userPromptOpened',
            'browsingContext.userPromptClosed',
            'network.beforeRequestSent',
          ],
        }, coreSubscribeTimeout);
        // Optional modern BiDi history, network completion & download events; detect support cleanly for pre-dispatch fail-closed checks.
        await connection.send('session.subscribe', { events: ['browsingContext.historyUpdated'] }).catch(() => {});
        await connection.send('session.subscribe', { events: ['browsingContext.navigationAborted', 'browsingContext.navigationFailed'] }).catch(() => {});
        await connection.send('session.subscribe', { events: ['network.responseStarted', 'network.responseCompleted', 'network.fetchError'] }).catch(() => {});
        this.downloadEventsSupported = await connection
          .send('session.subscribe', { events: ['browsingContext.downloadWillBegin', 'browsingContext.downloadEnd'] }, 5000)
          .then(() => true)
          .catch(() => false);
        await connection.send('network.addIntercept', { phases: ['beforeRequestSent'] });
        await this.refresh();
        return connection;
      } catch (error) {
        // A failed session.new can mean another client owns the single Gecko
        // session. Never end that client's session or close its browser.
        if (this.sessionOwned && this.connection && !this.connection.closed) await this.connection.send('session.end', {}, 3000).catch(() => {});
        this.sessionOwned = false; this.downloadDirConfigured = false; this.downloadEventsSupported = false;
        this.connection?.close(); this.connection = null;
        await this.owned?.stop(); this.owned = null; throw error;
      }
    })().finally(() => { this.launching = null; });
    const connection = await this.launching; check(request); return connection;
  }
  tabFor(info) {
    if (!info.context) fail('BROWSER_BIDI_CONTEXT', 'browser returned an invalid context; check content-process startup errors');
    let tab = this.contexts.get(info.context);
    if (!tab) {
      // 64 bits, as the Chromium lane's tab ids: unique across server runs, and
      // half the cost of 128 on every outline line that repeats the tab id.
      tab = {
        key: 't' + randomBytes(8).toString('hex'),
        context: info.context,
        ids: new Map(),
        byShared: new Map(),
        sharedIdToContext: new Map(),
        sensitiveByShared: new Set(),
        frameCoverage: null,
        documentContentType: '',
        pdfViewer: null,
        promptWaiters: new Set(),
        requests: new RequestTracker(),
        last: null,
        lastCapture: null,
        title: '',
        url: info.url ?? 'about:blank',
        loading: false,
        dialog: null,
        document: 'doc-1',
        docSeq: 1,
        docInstanceId: null,
        navSeq: 0,
        loadSeq: 0,
        lastSensitiveFocus: null,
        lastSensitiveSegment: null,
        downloads: [],
        downloadStartWatchers: new Set(),
        _recentRequestStartByUrl: new Map(),
        _recentUnattributedDownloadTriggers: [],
        _activeWorkflowContext: null,
      };
      this.tabs.set(tab.key, tab); this.contexts.set(tab.context, tab);
    }
    if (info.url !== undefined) tab.url = info.url;
    return tab;
  }
  idFor(tab, sharedId) {
    if (!sharedId) fail('BROWSER_PROTOCOL', 'DOM outline returned a node without sharedId');
    if (!tab.byShared.has(sharedId)) { const number = ++this.nextId; tab.byShared.set(sharedId, number); tab.ids.set(number, sharedId); }
    return `${tab.key}:${tab.byShared.get(sharedId)}`;
  }
  describe(tab) { return { id: tab.key, title: tab.title, url: tab.url, browser: this.key }; }
  // As in the Chromium lane: a page that is not interactive within 15 s keeps
  // loading in its tab, and the call says so instead of failing (#109). The
  // command stays pending; its late answer, or its failure, only clears the
  // mark. A navigation that fails within the 15 s still fails the call.
  async navigate(tab, url) {
    const answer = this.connection.send('browsingContext.navigate', { context: tab.context, url, wait: 'interactive' }, 120000, { unref: true }).then(() => 'done');
    answer.then(() => { if (tab.navigatingTo === url) tab.navigatingTo = null; }, () => { if (tab.navigatingTo === url) tab.navigatingTo = null; });
    const waitMs = this.navigateAnswerMs ?? 15000;
    let timer;
    let onPrompt;
    const slow = new Promise(resolve => {
      timer = setTimeout(() => resolve('slow'), waitMs);
      if (waitMs >= 1000) timer.unref?.();
      onPrompt = () => { clearTimeout(timer); resolve('prompt'); };
      tab.promptWaiters?.add(onPrompt);
    });
    try {
      const result = await Promise.race([answer, slow]);
      tab.navigatingTo = result === 'slow' ? url : null;
      return result;
    } finally {
      clearTimeout(timer);
      if (onPrompt) tab.promptWaiters?.delete(onPrompt);
    }
  }
  slowNavigation(tab) {
    const safeNav = redactSensitiveUrlSecrets(tab.navigatingTo);
    return { stillLoading: true, navigatingTo: safeNav, verification: 'sent', verificationNote: `${safeNav} has not answered within 15 s; the tab keeps loading it. Read the tab again later or wait_for an element.` };
  }
  recordChildContexts(parentContext, children) {
    if (!parentContext || !Array.isArray(children) || !children.length) return;
    const walk = (parentId, list) => {
      for (const child of list ?? []) {
        if (!child || typeof child !== 'object' || !child.context) continue;
        if (this.childContextToParent.size >= 256 && !this.childContextToParent.has(child.context)) {
          this.childContextToParent.delete(this.childContextToParent.keys().next().value);
        }
        this.childContextToParent.set(child.context, child.parent ?? parentId);
        if (Array.isArray(child.children) && child.children.length) {
          walk(child.context, child.children);
        }
      }
    };
    walk(parentContext, children);
  }
  async refresh() {
    const { contexts } = await this.connection.send('browsingContext.getTree', { maxDepth: 4 });
    if (contexts.some(info => !info.context)) fail('BROWSER_BIDI_CONTEXT', 'Firefox returned context=null; inspect content-process startup errors');
    for (const info of contexts) {
      if (!info.context) continue;
      this.tabFor(info);
      if (Array.isArray(info.children) && info.children.length) {
        this.recordChildContexts(info.context, info.children);
      }
    }
    const live = new Set(contexts.map(info => info.context));
    for (const tab of this.tabs.values()) if (!live.has(tab.context)) { this.pruneChildContextsFor(tab.context); this.tabs.delete(tab.key); this.contexts.delete(tab.context); }
  }
  async isNodeStillFocused(tab, sharedId, expectedDocId = null, timeoutMs = 1500) {
    if (!tab || tab.closed || !sharedId) return false;
    const targetContext = tab.sharedIdToContext?.get(sharedId) || tab.context;
    const result = await this.connection.send('script.callFunction', {
      functionDeclaration: IS_FOCUSED_FAST_DECL,
      target: { context: targetContext, sandbox: 'dsh-bidi' },
      awaitPromise: false,
      arguments: [localValue(expectedDocId)],
      this: { sharedId },
      serializationOptions: { maxObjectDepth: 1, maxDomDepth: 0 },
    }, timeoutMs);
    if (result?.type === 'exception') return false;
    return remoteValue(result?.result) === true;
  }
  // R1 P1-9: Resolve child browsing context for same-origin subframe hits from domElementAtPoint.
  async resolveSubframeContextForPoint(tab, info, request) {
    if (!tab || !info || typeof info !== 'object' || !this.connection || this.connection.closed) return null;
    const rawFrameUrl = typeof info.frameUrl === 'string' ? info.frameUrl.trim() : '';
    const frameDepth = Number.isInteger(info.frameDepth) && info.frameDepth > 0 ? info.frameDepth : 0;
    const frameIndexPath = Array.isArray(info.frameIndexPath) ? info.frameIndexPath : [];
    const wantSubframe = info.inSubframe === true || frameDepth > 0 || (rawFrameUrl && rawFrameUrl !== (tab.url || ''));
    if (!wantSubframe) return null;
    let resolvedFrameUrl = rawFrameUrl;
    if (rawFrameUrl && tab.url && !/^[a-z][a-z0-9+.-]*:/i.test(rawFrameUrl)) {
      try { resolvedFrameUrl = new URL(rawFrameUrl, tab.url).href; } catch { }
    }
    let rootNode = null;
    try {
      check(request);
      const tree = await this.untilPrompt(tab, () => this.connection.send('browsingContext.getTree', { root: tab.context, maxDepth: 4 }, 2000));
      if (Array.isArray(tree?.contexts)) {
        rootNode = tree.contexts.find(c => c && c.context === tab.context) ?? tree.contexts[0] ?? null;
      }
    } catch {
      return null;
    }
    if (!rootNode || !Array.isArray(rootNode.children) || rootNode.children.length === 0) return null;
    this.recordChildContexts(tab.context, rootNode.children);
    const flatChildren = [];
    const walk = (list, depth, path) => {
      for (let i = 0; i < (list?.length ?? 0); i++) {
        const ch = list[i];
        if (!ch || typeof ch !== 'object' || !ch.context) continue;
        const curPath = [...path, i];
        flatChildren.push({ context: ch.context, url: String(ch.url ?? '').trim(), depth, path: curPath });
        if (Array.isArray(ch.children) && ch.children.length) walk(ch.children, depth + 1, curPath);
      }
    };
    walk(rootNode.children, 1, []);
    if (flatChildren.length === 0) return null;
    const normUrl = u => {
      try {
        const parsed = new URL(u);
        parsed.hash = '';
        return parsed.href;
      } catch {
        return String(u ?? '').trim();
      }
    };
    const pathMatches = (candPath) => (
      frameIndexPath.length > 0
      && candPath.length === frameIndexPath.length
      && frameIndexPath.every((idx, pos) => idx >= 0 && candPath[pos] === idx)
    );
    const isConcreteUrl = u => Boolean(u && !/^about:(?:blank|srcdoc)$/i.test(u));
    if (isConcreteUrl(resolvedFrameUrl)) {
      const exactMatches = flatChildren.filter(c => c.url === resolvedFrameUrl || normUrl(c.url) === normUrl(resolvedFrameUrl));
      if (exactMatches.length === 1) return exactMatches[0].context;
      if (exactMatches.length > 1) {
        const byPath = exactMatches.find(c => pathMatches(c.path));
        if (byPath) return byPath.context;
        const byDepth = frameDepth > 0 ? exactMatches.find(c => c.depth === frameDepth) : null;
        if (byDepth) return byDepth.context;
        return exactMatches[0].context;
      }
    }
    if (frameIndexPath.length > 0 && frameIndexPath.every(idx => Number.isInteger(idx) && idx >= 0)) {
      const byPath = flatChildren.find(c => pathMatches(c.path));
      if (byPath) return byPath.context;
    }
    if (frameDepth > 0) {
      const atDepth = flatChildren.filter(c => c.depth === frameDepth);
      if (atDepth.length === 1) return atDepth[0].context;
    }
    if (flatChildren.length === 1) return flatChildren[0].context;
    return null;
  }
  async call(tab, fn, args = [], sharedId, request, timeoutMs, { awaitPromise = false, contextId = null } = {}) {
    assertBrowserUrl(tab.url || 'about:blank', { env: this.env, approvedFileUrl: tab.approvedFileUrl, grants: request?.approvalGrants, approved: request?.policyApproved === true });
    const declaration = wrappedBidiFn(fn);
    const targetContext = contextId || (sharedId && tab.sharedIdToContext?.get(sharedId)) || tab.context;
    let result;
    try {
      result = await this.connection.send('script.callFunction', {
        functionDeclaration: declaration,
        target: { context: targetContext, sandbox: 'dsh-bidi' },
        awaitPromise: Boolean(awaitPromise),
        arguments: args.map(localValue),
        ...(sharedId ? { this: { sharedId } } : {}),
        serializationOptions: { maxObjectDepth: 8, maxDomDepth: 0 },
      }, timeoutMs);
    } catch (error) {
      throw normalizeBidiRpcError(error);
    }
    if (result.type === 'exception') {
      const message = result.exceptionDetails?.text || 'script exception';
      throw new Error(message.includes('BROWSER_') || message.includes('INVALID_ARGUMENTS') || message.includes('HIGH_RISK_CLASS_A') ? message : `BROWSER_SCRIPT_ERROR: ${message}`);
    }
    return remoteValue(result.result);
  }
  async waitNetworkIdle(tab, budgetMs, request) {
    if (!tab?.requests || budgetMs <= 0) return;
    const deadline = Date.now() + budgetMs;
    while (!tab.closed && !tab.dialog && !request?.cancelled && tab.requests.hasBlockingRequests()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        tab.requests.onWaitBudgetExpired();
        break;
      }
      await this.untilPrompt(tab, () => new Promise(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          tab.requests.removeWaiter(finish);
          resolve();
        };
        tab.requests.addWaiter(finish);
        const timer = setTimeout(finish, Math.min(80, remaining));
      }));
    }
  }
  async settle(tab, action, opts = {}, request) {
    if (!tab || tab.closed || tab.dialog || !this.connection || this.connection.closed) return { reason: 'skipped', transientNotices: [] };
    check(request);
    const tier = opts.tier ?? settleTierForAction(action, {
      hasAutocomplete: opts.hasAutocomplete === true,
      isCombobox: opts.isCombobox === true,
      isAddress: opts.isAddress === true,
      keys: opts.keys,
    });
    if (tier === 'L0') {
      if (tab.requests?.hasBlockingRequests()) {
        await this.waitNetworkIdle(tab, 200, request);
      }
      return { reason: 'l0_fast', transientNotices: [] };
    }
    const isL2 = tier === 'L2';
    // Bounded network wait for current-epoch XHR/Fetch/Document requests.
    if (tab.requests?.hasBlockingRequests()) {
      const netBudget = Math.min(isL2 ? 1500 : 900, Math.max(150, tab.requests.computeWaitBudgetMs() || 600));
      await this.waitNetworkIdle(tab, netBudget, request);
    }
    if (tab.closed || tab.dialog || request?.cancelled) return { reason: 'interrupted', transientNotices: [] };
    // Lightweight DOM Mutation + animation-noise-filtered rAF settle (bounded, fast-converging on L1).
    const quietMs = opts.quietMs ?? (isL2 ? 65 : 45);
    const maxMs = opts.maxMs ?? (isL2 ? 320 : 180);
    const fastConverge = opts.fastConverge ?? !isL2;
    try {
      const quietRes = await this.untilPrompt(tab, () => this.call(
        tab,
        domSettleQuiet,
        [{ quietMs, maxMs, fastConverge }],
        undefined,
        request,
        Math.min(900, maxMs + 250),
        { awaitPromise: true },
      ));
      if (tab.requests?.hasBlockingRequests() && !tab.dialog && !tab.closed && !request?.cancelled) {
        await this.waitNetworkIdle(tab, isL2 ? 800 : 400, request);
      }
      if (quietRes && typeof quietRes === 'object' && typeof quietRes.reason === 'string') {
        return {
          reason: quietRes.reason,
          transientNotices: Array.isArray(quietRes.transientNotices) ? quietRes.transientNotices : [],
        };
      }
      return { reason: 'quiet', transientNotices: [] };
    } catch (error) {
      if (/^(?:WCU_|BROWSER_POLICY|COMPUTER_USE_CANCELLED)/.test(String(error?.message ?? ''))) throw error;
      if (!tab.dialog && !tab.closed) await this.untilPrompt(tab, () => delay(20));
      return { reason: 'fallback_delay', transientNotices: [] };
    }
  }
  async untilPrompt(tab, action) {
    let wake;
    const prompt = new Promise(resolve => { wake = () => resolve(undefined); tab.promptWaiters.add(wake); });
    const work = Promise.resolve().then(action);
    work.catch(() => {});
    try { return await Promise.race([work, prompt]); }
    finally { tab.promptWaiters.delete(wake); }
  }
  async checkLocation(tab, request) {
    const rootOpts = { env: this.env, approvedFileUrl: tab.approvedFileUrl, grants: request?.approvalGrants, approved: request?.policyApproved === true };
    const childOpts = { env: this.env, approvedFileUrl: tab.approvedFileUrl };
    assertBrowserUrl(tab.url || 'about:blank', rootOpts);
    const tree = await this.connection.send('browsingContext.getTree', { root: tab.context });
    const walk = (node, isChild = false) => {
      if (!node || typeof node !== 'object') return;
      if (node.url && !/^about:(?:blank|srcdoc)$/i.test(node.url)) assertBrowserUrl(node.url, isChild ? childOpts : rootOpts);
      for (const child of node.children ?? []) walk(child, true);
    };
    for (const root of tree?.contexts ?? []) {
      walk(root, false);
      if (root?.context && Array.isArray(root.children) && root.children.length) {
        this.recordChildContexts(root.context, root.children);
      }
    }
  }
  async readDocumentState(tabOrKey, request, timeoutMs) {
    const tab = typeof tabOrKey === 'string' ? this.tabs.get(tabOrKey) : tabOrKey;
    if (!tab || tab.closed) fail('BROWSER_TAB_NOT_FOUND', 'read list_windows for current tab ids');
    if (!this.connection || this.connection.closed) fail('BROWSER_DISCONNECTED', 'BiDi session is unavailable');
    if (tab.dialog) {
      const parsed = parseScopeUrl(tab.url);
      return {
        tabKey: tab.key,
        ...parsed,
        title: tab.title ?? '',
        readyState: 'interactive',
        document: tab.document ?? 'doc-1',
        docInstanceId: tab.docInstanceId ?? null,
        navSeq: tab.navSeq ?? 0,
        loadSeq: tab.loadSeq ?? 0,
        navigatingTo: tab.navigatingTo ?? null,
        dialog: true,
        closed: false,
        scroll: null,
      };
    }
    let live = null;
    try {
      const res = await this.untilPrompt(tab, () => this.call(tab, domDocumentState, [], undefined, request, timeoutMs));
      if (res && typeof res === 'object' && typeof res.url === 'string') live = res;
    } catch (error) {
      if (/^(?:WCU_|BROWSER_POLICY|COMPUTER_USE_CANCELLED)/.test(String(error?.message ?? ''))) throw error;
      // Navigation/context swap during script evaluation may throw; fall back to browsingContext.getTree below.
    }
    if (tab.dialog) {
      const parsed = parseScopeUrl(tab.url);
      return {
        tabKey: tab.key,
        ...parsed,
        title: tab.title ?? '',
        readyState: 'interactive',
        document: tab.document ?? 'doc-1',
        docInstanceId: tab.docInstanceId ?? null,
        navSeq: tab.navSeq ?? 0,
        loadSeq: tab.loadSeq ?? 0,
        navigatingTo: tab.navigatingTo ?? null,
        dialog: true,
        closed: false,
        scroll: null,
      };
    }
    if (live) {
      const prevUrl = tab.url ?? '';
      const prevScope = parseScopeUrl(prevUrl);
      const nextScope = parseScopeUrl(live.url);
      if (live.docInstanceId) {
        if (tab.docInstanceId && tab.docInstanceId !== live.docInstanceId) {
          tab.docSeq = (tab.docSeq ?? 1) + 1;
          tab.navSeq = (tab.navSeq ?? 0) + 1;
          tab.loadSeq = (tab.loadSeq ?? 0) + 1;
          tab.ids.clear();
          tab.byShared.clear();
          tab.sharedIdToContext?.clear?.();
          tab.sensitiveByShared.clear();
          tab.frameCoverage = null;
          tab.pdfViewer = null;
          tab.last = null;
          tab.lastSensitiveFocus = null;
          tab.lastSensitiveSegment = null;
        }
        tab.docInstanceId = live.docInstanceId;
        tab.document = `doc-${tab.docSeq ?? 1}:${live.docInstanceId}`;
      }
      if (
        (prevScope.origin && prevScope.origin !== 'null' && nextScope.origin && nextScope.origin !== 'null' && prevScope.origin !== nextScope.origin) ||
        (prevScope.pathname && nextScope.pathname && prevScope.pathname !== nextScope.pathname)
      ) {
        tab.navSeq = (tab.navSeq ?? 0) + 1;
      }
      if (live.url) tab.url = live.url;
      if (typeof live.title === 'string') tab.title = live.title;
      const docContentType = String(live.contentType || tab.documentContentType || '').split(';')[0].trim().toLowerCase();
      const docPdfViewer = (live.pdfViewer && live.pdfViewer.detected === true)
        ? live.pdfViewer
        : ((live.isPdf === true || docContentType === 'application/pdf')
          ? { detected: true, contentType: 'application/pdf', source: docContentType === 'application/pdf' ? 'document_content_type' : 'network_response', viewer: 'native_pdf' }
          : null);
      if (docContentType) tab.documentContentType = docContentType;
      if (docPdfViewer) tab.pdfViewer = docPdfViewer;
      return {
        tabKey: tab.key,
        url: tab.url,
        origin: live.origin || nextScope.origin,
        pathname: live.pathname || nextScope.pathname,
        search: live.search ?? nextScope.search,
        hash: live.hash ?? '',
        title: tab.title,
        readyState: live.readyState ?? '',
        document: tab.document,
        docInstanceId: tab.docInstanceId,
        navSeq: tab.navSeq ?? 0,
        loadSeq: tab.loadSeq ?? 0,
        navigatingTo: tab.navigatingTo ?? null,
        dialog: Boolean(tab.dialog),
        closed: Boolean(tab.closed),
        scroll: live.scroll ?? null,
        ...(docContentType ? { contentType: docContentType } : {}),
        ...(docPdfViewer ? { isPdf: true, pdfViewer: docPdfViewer } : {}),
      };
    }
    try {
      const tree = await this.connection.send('browsingContext.getTree', { root: tab.context, maxDepth: 0 }, timeoutMs);
      const rootCtx = tree?.contexts?.[0];
      if (!rootCtx) {
        tab.closed = true;
        this.tabs.delete(tab.key);
        this.contexts.delete(tab.context);
      } else if (rootCtx.url !== undefined) {
        const prevScope = parseScopeUrl(tab.url);
        const nextScope = parseScopeUrl(rootCtx.url);
        tab.url = rootCtx.url;
        if (
          (prevScope.origin && prevScope.origin !== 'null' && nextScope.origin && nextScope.origin !== 'null' && prevScope.origin !== nextScope.origin) ||
          (prevScope.pathname && nextScope.pathname && prevScope.pathname !== nextScope.pathname)
        ) {
          tab.navSeq = (tab.navSeq ?? 0) + 1;
        }
      }
    } catch { }
    const parsed = parseScopeUrl(tab.url);
    return {
      tabKey: tab.key,
      ...parsed,
      title: tab.title ?? '',
      readyState: '',
      document: tab.document ?? 'doc-1',
      docInstanceId: tab.docInstanceId ?? null,
      navSeq: tab.navSeq ?? 0,
      loadSeq: tab.loadSeq ?? 0,
      navigatingTo: tab.navigatingTo ?? null,
      dialog: Boolean(tab.dialog),
      closed: Boolean(tab.closed),
      scroll: null,
    };
  }
  async batchState(args = {}, request) {
    check(request);
    if (this.env.WCU_BROWSER_LANE === 'off') fail('BROWSER_LANE_UNAVAILABLE', 'browser lane is disabled');
    const budget = Number.isFinite(args?.timeoutMs) ? Math.max(1, Math.min(15000, Math.floor(args.timeoutMs))) : 15000;
    const deadlineAt = Date.now() + budget;
    const rem = () => {
      const ms = deadlineAt - Date.now();
      if (ms <= 0) fail('BROWSER_TIMEOUT', `batchState exceeded ${budget} ms`);
      return Math.min(15000, ms);
    };
    const tabKey = args?.browserTab;
    const tab = tabKey ? this.tabs.get(tabKey) : null;
    if (!tab || tab.closed) fail('BROWSER_TAB_NOT_FOUND', `no open Firefox BiDi tab ${tabKey ?? ''}; call list_windows for current tab ids`);
    if (!this.connection || this.connection.closed) fail('BROWSER_DISCONNECTED', 'BiDi session is unavailable');
    const state = await this.readDocumentState(tab, request, rem());
    const domReady = state.readyState === 'interactive'
      || state.readyState === 'complete'
      || (!state.readyState && !Boolean(tab.loading));
    return {
      url: state.url,
      title: state.title,
      document: state.document,
      docInstanceId: state.docInstanceId,
      navSeq: state.navSeq,
      load: state.loadSeq,
      loadSeq: state.loadSeq,
      loading: Boolean(tab.loading),
      domReady,
      dialog: Boolean(state.dialog),
      closed: Boolean(state.closed),
      windows: [...this.tabs.values()].filter(item => !item.closed).map(item => item.key).sort(),
      backend: 'bidi',
    };
  }
  async readElementValueForExpect(tab, snap, request) {
    const mkFail = (reason, { sensitive = false, detached = false, sameDoc = true, stillConnected = !detached } = {}) => ({
      ok: false,
      stillConnected,
      detached,
      sameDoc,
      sensitive,
      expectValueAuthoritative: false,
      value: null,
      unclippedValue: null,
      reason,
    });
    if (!tab || tab.closed || tab.dialog || !snap) {
      return mkFail('unavailable', { detached: true, sameDoc: false, stillConnected: false });
    }
    if (snap.sensitive === true || (snap.sharedId && tab.sensitiveByShared?.has(snap.sharedId))) {
      return mkFail('sensitive', { sensitive: true, detached: false, sameDoc: true, stillConnected: true });
    }
    if (snap.detached === true || snap.sameDoc === false || !snap.sharedId) {
      return mkFail('element_detached', { detached: true, sameDoc: false, stillConnected: false });
    }
    if (!this.connection || this.connection.closed) {
      return mkFail('disconnected', { detached: false, sameDoc: false, stillConnected: false });
    }
    try {
      const liveDoc = await this.readDocumentState(tab, request, 1500);
      if (!liveDoc || liveDoc.closed || liveDoc.dialog) {
        return mkFail('tab_unavailable', { detached: true, sameDoc: false, stillConnected: false });
      }
      if (snap.url && liveDoc.url !== snap.url) {
        return mkFail('document_changed', { detached: true, sameDoc: false, stillConnected: false });
      }
      if (snap.docInstanceId && liveDoc.docInstanceId && liveDoc.docInstanceId !== snap.docInstanceId) {
        return mkFail('document_changed', { detached: true, sameDoc: false, stillConnected: false });
      }
      const expectedDocId = snap.docInstanceId ?? liveDoc.docInstanceId ?? null;
      const valRes = await this.call(tab, domElement, ['read', { detailed: true, expectedDocId }], snap.sharedId, request);
      if (valRes === undefined || valRes === null) {
        return mkFail('read_failed', { detached: true, sameDoc: false, stillConnected: false });
      }
      if (typeof valRes === 'object') {
        if (valRes.sensitive === true) {
          tab.sensitiveByShared?.add(snap.sharedId);
          return mkFail(valRes.reason || 'sensitive', {
            sensitive: true,
            detached: Boolean(valRes.detached),
            sameDoc: valRes.sameDoc !== false,
            stillConnected: valRes.stillConnected === true,
          });
        }
        if (valRes.detached === true || valRes.stillConnected !== true || valRes.sameDoc === false || valRes.ok !== true) {
          return mkFail(valRes.reason || 'element_detached', {
            sensitive: false,
            detached: true,
            sameDoc: false,
            stillConnected: false,
          });
        }
        const unclipped = typeof valRes.unclippedValue === 'string'
          ? valRes.unclippedValue
          : (typeof valRes.value === 'string' ? valRes.value : null);
        if (unclipped === null || /^\[redacted(?:; length=\d+)?\]/.test(unclipped)) {
          tab.sensitiveByShared?.add(snap.sharedId);
          return mkFail('sensitive', { sensitive: true, detached: false, sameDoc: true, stillConnected: true });
        }
        if (expectedDocId && valRes.docInstanceId && valRes.docInstanceId !== expectedDocId) {
          return mkFail('document_changed', { detached: true, sameDoc: false, stillConnected: false });
        }
        return {
          ok: true,
          stillConnected: true,
          detached: false,
          sameDoc: true,
          sensitive: false,
          expectValueAuthoritative: true,
          value: unclipped,
          unclippedValue: unclipped,
        };
      }
      const str = String(valRes);
      if (/^\[redacted(?:; length=\d+)?\]/.test(str)) {
        tab.sensitiveByShared?.add(snap.sharedId);
        return mkFail('sensitive', { sensitive: true, detached: false, sameDoc: true, stillConnected: true });
      }
      return {
        ok: true,
        stillConnected: true,
        detached: false,
        sameDoc: true,
        sensitive: false,
        expectValueAuthoritative: true,
        value: str,
        unclippedValue: str,
      };
    } catch {
      return mkFail('element_stale', { detached: true, sameDoc: false, stillConnected: false });
    }
  }
  async traverseHistory(tabOrKey, delta = -1, request) {
    check(request);
    const tab = typeof tabOrKey === 'string' ? this.tabs.get(tabOrKey) : tabOrKey;
    if (!tab || tab.closed) fail('BROWSER_TAB_NOT_FOUND', 'read list_windows for current tab ids');
    if (!this.connection || this.connection.closed) fail('BROWSER_DISCONNECTED', 'BiDi session is unavailable');
    if (tab.dialog) fail('BROWSER_DIALOG_OPEN', `a JavaScript ${tab.dialog.type} is open; answer or dismiss it before navigating history`);
    const numericDelta = Math.trunc(Number(delta));
    if (!Number.isInteger(numericDelta) || numericDelta === 0) {
      fail('INVALID_ARGUMENTS', 'traverseHistory delta must be a non-zero integer');
    }
    if (Math.abs(numericDelta) > MAX_BIDI_BACKTRACK_STEPS) {
      throw new BrowserActionError(
        'BACKTRACK_LIMIT_EXCEEDED',
        `BACKTRACK_LIMIT_EXCEEDED: Firefox BiDi history traversal is capped at ${MAX_BIDI_BACKTRACK_STEPS} steps (requested ${Math.abs(numericDelta)}).`,
        {
          phase: 'pre_dispatch',
          backend: 'bidi',
          dispatch: 'not_sent',
          outcome: 'rejected',
          reason: 'backtrack_limit_exceeded',
          retryable: false,
          suggestedAction: 'reduce_backtrack_steps',
        },
      );
    }
    const stepDir = numericDelta < 0 ? -1 : 1;
    const totalSteps = Math.abs(numericDelta);
    const beforeState = await this.readDocumentState(tab, request, 2000);
    let lastState = beforeState;
    let stepsCompleted = 0;
    let historyExhausted = false;

    for (let i = 0; i < totalSteps; i++) {
      check(request);
      if (tab.closed) fail('BROWSER_TAB_CLOSED', 'The tab closed during history traversal.');
      if (tab.dialog) fail('BROWSER_DIALOG_OPEN', `a JavaScript ${tab.dialog.type} opened during history traversal`);
      tab.requests?.beginAction();
      try {
        await this.untilPrompt(tab, () => this.connection.send('browsingContext.traverseHistory', {
          context: tab.context,
          delta: stepDir,
        }, 10000));
      } catch (error) {
        const msg = String(error?.message ?? '');
        if (/unknown command|unsupported operation/i.test(msg)) {
          throw createBidiUnsupportedError(
            'Firefox BiDi history traversal (browsingContext.traverseHistory) is not supported by this browser version; use Chromium or explicit address navigation.',
            {
              reason: 'bidi_backtrack_unsupported',
              suggestedAction: 'use_chromium_or_navigate_explicitly',
            },
          );
        }
        if (/no such history entry|out of bounds|invalid argument/i.test(msg)) {
          historyExhausted = true;
          break;
        }
        throw error;
      }
      if (tab.dialog) break;
      tab.ids.clear();
      tab.byShared.clear();
      tab.sharedIdToContext?.clear?.();
      tab.sensitiveByShared.clear();
      tab.frameCoverage = null;
      tab.documentContentType = '';
      tab.pdfViewer = null;
      tab.last = null;
      tab.lastCapture = null;
      tab.lastSensitiveFocus = null;
      tab.lastSensitiveSegment = null;
      await this.settle(tab, 'click', { tier: 'L2', quietMs: 65, maxMs: 320 }, request);
      if (tab.dialog) break;
      const stepState = await this.readDocumentState(tab, request, 2500);
      assertBrowserUrl(stepState.url || 'about:blank', {
        env: this.env,
        approvedFileUrl: tab.approvedFileUrl,
        grants: request?.approvalGrants,
        approved: request?.policyApproved === true,
      });
      const moved = hasBidiDocumentChanged(lastState, stepState) || stepState.url !== lastState.url;
      lastState = stepState;
      if (!moved) {
        historyExhausted = true;
        break;
      }
      stepsCompleted++;
    }

    return {
      ok: stepsCompleted > 0,
      supported: true,
      backend: 'bidi',
      method: 'browsingContext.traverseHistory',
      stepsRequested: totalSteps,
      stepsReversed: stepsCompleted,
      historyExhausted,
      beforeUrl: beforeState.url,
      currentUrl: lastState.url,
      urlChanged: lastState.url !== beforeState.url,
      docChanged: hasBidiDocumentChanged(beforeState, lastState),
      state: lastState,
      ...(historyExhausted ? { reason: stepsCompleted > 0 ? 'partial_history_exhausted' : 'no_previous_history_entry' } : {}),
    };
  }
  async backtrack(tabOrKey, spec = {}, request) {
    const rawSteps = spec?.steps ?? 1;
    const steps = Math.trunc(Number(rawSteps));
    if (!Number.isInteger(steps) || steps < 1) {
      fail('INVALID_ARGUMENTS', 'backtrack steps must be a positive integer');
    }
    if (steps > MAX_BIDI_BACKTRACK_STEPS) {
      throw new BrowserActionError(
        'BACKTRACK_LIMIT_EXCEEDED',
        `BACKTRACK_LIMIT_EXCEEDED: backtrack supports at most ${MAX_BIDI_BACKTRACK_STEPS} steps (requested ${steps}).`,
        {
          phase: 'pre_dispatch',
          backend: 'bidi',
          dispatch: 'not_sent',
          outcome: 'rejected',
          reason: 'backtrack_limit_exceeded',
          retryable: false,
          suggestedAction: 'reduce_backtrack_steps',
        },
      );
    }
    const res = await this.traverseHistory(tabOrKey, -steps, request);
    const tab = typeof tabOrKey === 'string' ? this.tabs.get(tabOrKey) : tabOrKey;
    const v7 = buildMetaV7({
      backend: 'bidi',
      dispatch: res.stepsReversed > 0 ? 'sent' : 'not_sent',
      outcome: res.stepsReversed > 0 && !res.historyExhausted ? 'confirmed' : 'unconfirmed',
      reason: res.reason ?? (res.stepsReversed > 0 ? undefined : 'no_previous_history_entry'),
      downgraded: ['bidi_iframes_skipped'],
    });
    return {
      meta: {
        ok: res.ok,
        action: 'backtrack',
        channel: 'browser',
        backend: 'bidi',
        tab: tab ? this.describe(tab) : undefined,
        supported: true,
        method: res.method,
        stepsRequested: res.stepsRequested,
        stepsReversed: res.stepsReversed,
        historyExhausted: res.historyExhausted,
        beforeUrl: res.beforeUrl,
        currentUrl: res.currentUrl,
        urlChanged: res.urlChanged,
        docChanged: res.docChanged,
        ...(res.reason ? { reason: res.reason } : {}),
        v7,
      },
    };
  }
  async probeFocusedTarget(tab, request) {
    try {
      const info = await this.call(tab, domInspectFocus, [], undefined, request);
      if (!info || typeof info !== 'object' || info.verified !== true) {
        return { verified: false, sensitive: true, opaqueFrame: false, reason: 'sensitive_target_unverified' };
      }
      return info;
    } catch (error) {
      if (isBidiPassthroughError(error)) throw error;
      return { verified: false, sensitive: true, opaqueFrame: false, reason: 'focus_probe_failed' };
    }
  }
  async assertSafeFocusedInput(tab, action, request, { keys } = {}) {
    const info = await this.probeFocusedTarget(tab, request);
    const guardEnabled = isPrivacyCurtainEnabled(this.env);
    if (!info.verified || info.opaqueFrame || (guardEnabled && info.sensitive)) {
      this.markSensitiveFocus(tab);
      throw createBidiSensitiveBlockError({
        action,
        reason: info.verified ? 'high_risk_credential_field' : 'sensitive_target_unverified',
        detectionReason: info.reason || 'sensitive_target_unverified',
      });
    }
    if (action === 'type_text') {
      if (!info.connected || info.isBodyOrHtml || !info.isField) {
        fail('BROWSER_NO_FOCUSED_FIELD', 'focus a text field first');
      }
      if (info.locked) fail('BROWSER_NOT_EDITABLE', 'focused field is locked');
      if (!info.editable) fail('BROWSER_NOT_EDITABLE', 'focused field is not text');
      if (!info.node?.sharedId) {
        this.markSensitiveFocus(tab);
        throw createBidiSensitiveBlockError({
          action: 'type_text',
          reason: 'sensitive_target_unverified',
          detectionReason: 'focused_node_unverified',
        });
      }
      return info;
    }
    // keypress (non-Escape, non-dialog): fail-closed if activeElement cannot be reliably determined.
    if (!info.connected) {
      this.markSensitiveFocus(tab);
      throw createBidiSensitiveBlockError({
        action: 'keypress',
        reason: 'sensitive_target_unverified',
        detectionReason: info.reason || 'no_active_element',
      });
    }
    if (guardEnabled && this.isKnownSensitiveFocus(tab)) {
      const confirmedNonSensitiveFieldOrControl = info.connected === true && info.sensitive === false && info.opaqueFrame === false && !info.isBodyOrHtml;
      if (!confirmedNonSensitiveFieldOrControl) {
        const keyStr = Array.isArray(keys) ? keys.map(k => String(k).toLowerCase()).join('+') : '';
        if (keyStr !== 'tab') {
          throw createBidiSensitiveBlockError({
            action: 'keypress',
            reason: 'high_risk_credential_field',
            detectionReason: 'known_sensitive_focus_segment',
          });
        }
      }
    }
    return info;
  }
  async outline(tab, maxNodes = 500, request, options = {}) {
    const readBudget = Number.isFinite(options?.timeoutMs) && options.timeoutMs > 0
      ? Math.max(100, Math.min(15000, Math.floor(options.timeoutMs)))
      : 15000;
    const deadlineAt = Date.now() + readBudget;
    const subframeCap = Number.isFinite(options?.subframeTimeoutMs) && options.subframeTimeoutMs > 0
      ? Math.floor(options.subframeTimeoutMs)
      : DEFAULT_BIDI_SUBFRAME_TIMEOUT_MS;
    const result = await this.untilPrompt(tab, () => this.call(tab, domOutline, [], undefined, request, options?.timeoutMs));
    if (!result || typeof result !== 'object' || tab.dialog) {
      return {
        title: tab.title,
        url: tab.url,
        rows: [],
        lines: [],
        allLines: [],
        truncated: false,
        iframes: 0,
        frameCoverage: { total: 1, read: 0, unread: 1, unreadReasons: [tab.dialog ? 'dialog_open' : 'frame_read_failed'] },
        hiddenStrippedCount: 0,
        sanitizedInvisibleCount: 0,
        sanitizedInvisibleCategories: { tagChars: 0, bidiControls: 0, zeroWidthClusters: 0 },
      };
    }
    const sanCats = {
      tagChars: Number(result.invisibleCategories?.tagChars) || 0,
      bidiControls: Number(result.invisibleCategories?.bidiControls) || 0,
      zeroWidthClusters: Number(result.invisibleCategories?.zeroWidthClusters) || 0,
    };
    let sanCount = Number(result.invisibleCharsStrippedCount) || 0;
    let hiddenStrippedCount = Number(result.hiddenStrippedCount) || 0;
    let truncated = Boolean(result.truncated);
    let totalIframes = Number(result.iframes) || 0;
    const cleanField = raw => {
      const san = sanitizeInvisibleText(raw ?? '');
      if (san.strippedCount > 0) {
        sanCount += san.strippedCount;
        sanCats.tagChars += san.categories.tagChars;
        sanCats.bidiControls += san.categories.bidiControls;
        sanCats.zeroWidthClusters += san.categories.zeroWidthClusters;
      }
      return san.text;
    };
    const nativeInteractiveRoles = new Set([
      'link', 'button', 'textbox', 'searchbox', 'combobox', 'listbox', 'option',
      'checkbox', 'radio', 'switch', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
      'tab', 'slider', 'spinbutton', 'treeitem',
    ]);
    if (result.title !== undefined) tab.title = cleanField(result.title);
    if (result.url !== undefined) tab.url = result.url;
    assertBrowserUrl(tab.url || 'about:blank', { env: this.env, approvedFileUrl: tab.approvedFileUrl, grants: request?.approvalGrants, approved: request?.policyApproved === true });

    const normalizeClickableNode = (item, frameContextId) => {
      const rawCn = item?.clickableNode;
      if (!rawCn && item?.clickable !== true) return null;
      if (rawCn && typeof rawCn === 'object') {
        const cnSharedId = rawCn.node?.sharedId ?? rawCn.sharedId ?? null;
        let cnId = typeof rawCn.id === 'string' && rawCn.id ? rawCn.id : null;
        if (!cnId && cnSharedId) {
          cnId = this.idFor(tab, cnSharedId);
          if (frameContextId && frameContextId !== tab.context) {
            tab.sharedIdToContext?.set(cnSharedId, frameContextId);
          }
        }
        const hints = Array.isArray(rawCn.hints)
          ? rawCn.hints.map(h => cleanField(h)).filter(Boolean)
          : (typeof rawCn.hint === 'string' && rawCn.hint ? [cleanField(rawCn.hint)] : []);
        const hint = hints[0] || (typeof rawCn.reason === 'string' ? cleanField(rawCn.reason) : 'clickable');
        const tagName = typeof rawCn.tagName === 'string' ? cleanField(rawCn.tagName).toLowerCase() : '';
        return {
          ...(cnId ? { id: cnId } : {}),
          hint,
          ...(hints.length > 0 ? { hints } : {}),
          ...(tagName ? { tagName } : {}),
          ...(rawCn.ancestor === true ? { ancestor: true } : {}),
        };
      }
      return { hint: 'clickable' };
    };

    const normalizeEntry = (item, depthOffset = 0, frameContextId = tab.context) => {
      const sharedId = item.node?.sharedId;
      const id = this.idFor(tab, sharedId);
      if (sharedId && frameContextId && frameContextId !== tab.context) {
        tab.sharedIdToContext?.set(sharedId, frameContextId);
      }
      if (item.sensitive && sharedId) tab.sensitiveByShared.add(sharedId);
      const safeName = cleanField(item.name);
      const safeVal = cleanField(item.value);
      const states = Array.isArray(item.states)
        ? item.states.map(s => cleanField(s)).filter(Boolean)
        : [];
      const rawCurrent = item.ariaCurrent ?? item['aria-current'] ?? '';
      let ariaCurrent = cleanField(rawCurrent).toLowerCase();
      if (ariaCurrent === 'false') ariaCurrent = '';
      if (!ariaCurrent) {
        const existingCur = states.find(s => s === 'current' || s.startsWith('current='));
        if (existingCur) ariaCurrent = existingCur === 'current' ? 'true' : existingCur.slice('current='.length);
      } else {
        const curToken = ariaCurrent === 'true' ? 'current' : `current=${ariaCurrent}`;
        if (!states.includes(curToken)) states.push(curToken);
      }
      const clickableNode = normalizeClickableNode(item, frameContextId);
      const clickable = Boolean(item.clickable === true || clickableNode);
      if (clickable && !nativeInteractiveRoles.has(item.role) && !states.includes('clickable')) {
        states.push('clickable');
      }
      const boolStates = extractBidiRowBooleanStates({ ...item, states });
      const visualConflict = item.visualConflict === 'visually-disabled' ? 'visually-disabled' : '';
      const axLabelDiverged = item.axLabelDiverged === true;
      return {
        id,
        role: item.role,
        name: safeName,
        value: safeVal,
        depth: (Number.isInteger(item.depth) ? item.depth : 0) + depthOffset,
        states,
        ...boolStates,
        ...(item.sensitive ? { sensitive: true } : {}),
        ...(visualConflict ? { visualConflict } : {}),
        ...(axLabelDiverged ? { axLabelDiverged: true } : {}),
        ...(clickable ? { clickable: true } : {}),
        ...(clickableNode ? { clickableNode } : {}),
        ...(ariaCurrent ? { ariaCurrent } : {}),
        ...(frameContextId && frameContextId !== tab.context ? { frameId: frameContextId } : {}),
      };
    };

    const collectedAxDivergences = [];
    const appendFrameDivergences = (rawList, frameContextId) => {
      if (!Array.isArray(rawList) || !rawList.length) return;
      for (const rawDiv of rawList) {
        if (collectedAxDivergences.length >= 16) break;
        if (!rawDiv || typeof rawDiv !== 'object') continue;
        const divSharedId = rawDiv.node?.sharedId ?? null;
        let divElemId = typeof rawDiv.elementId === 'string' && rawDiv.elementId ? rawDiv.elementId : '';
        if (!divElemId && divSharedId) {
          divElemId = this.idFor(tab, divSharedId);
          if (frameContextId && frameContextId !== tab.context) {
            tab.sharedIdToContext?.set(divSharedId, frameContextId);
          }
        }
        const safeDiv = sanitizeBidiAxLabelDivergenceEntry({
          ...rawDiv,
          ...(divElemId ? { elementId: divElemId } : {}),
        });
        if (safeDiv) collectedAxDivergences.push(safeDiv);
      }
    };

    const safeFrameUrl = url => redactSensitiveUrlSecrets(String(url ?? ''));
    const topUrl = tab.url || result.url || '';
    const rootValidation = validateBidiOutlineResponse(result, topUrl);
    const rows = rootValidation.ok ? rootValidation.entries.map(item => normalizeEntry(item, 0, tab.context)) : [];
    if (rootValidation.ok) appendFrameDivergences(result.axLabelDivergences, tab.context);

    // Multi-frame BiDi reads: discover child contexts via browsingContext.getTree, skip
    // cross-origin frames safely (recording cross_origin_frame), and read eligible same-origin
    // child frames with bounded concurrency & timeouts while preserving graceful outline degradation.
    let frameTotal = 1;
    let frameRead = rootValidation.ok ? 1 : 0;
    let frameUnread = rootValidation.ok ? 0 : 1;
    const unreadReasons = new Set();
    const unreadFrames = [];
    if (!rootValidation.ok) {
      unreadReasons.add(rootValidation.reason);
      unreadFrames.push({ frameId: tab.context, url: safeFrameUrl(topUrl), reason: rootValidation.reason });
    }
    const childOpts = { env: this.env, approvedFileUrl: tab.approvedFileUrl };

    let rootTreeNode = null;
    let treeFetchFailed = false;
    try {
      const treeTimeout = Math.max(100, Math.min(2500, deadlineAt - Date.now()));
      const tree = await this.untilPrompt(tab, () => this.connection.send('browsingContext.getTree', { root: tab.context, maxDepth: 4 }, treeTimeout));
      if (Array.isArray(tree?.contexts)) {
        rootTreeNode = tree.contexts.find(c => c && c.context === tab.context) ?? null;
      }
    } catch (error) {
      if (/^(?:WCU_|BROWSER_POLICY|COMPUTER_USE_CANCELLED)/.test(String(error?.message ?? ''))) throw error;
      treeFetchFailed = true;
      if (totalIframes > 0) {
        const reason = isBidiTimeoutError(error) ? 'frame_timeout' : 'frame_read_failed';
        frameTotal += totalIframes;
        frameUnread += totalIframes;
        unreadReasons.add(reason);
      }
    }
    if (!treeFetchFailed && !rootTreeNode && totalIframes > 0 && !tab.dialog) {
      frameTotal += totalIframes;
      frameUnread += totalIframes;
      unreadReasons.add('frame_read_failed');
    }

    if (rootTreeNode && Array.isArray(rootTreeNode.children) && rootTreeNode.children.length > 0 && !tab.dialog) {
      this.recordChildContexts(tab.context, rootTreeNode.children);
      const eligibleChildren = [];
      let claimedFrames = 1;
      const walkChildren = (list, depth) => {
        for (const child of list ?? []) {
          if (!child || typeof child !== 'object' || !child.context) continue;
          const childUrl = String(child.url ?? '');
          if (claimedFrames >= MAX_BIDI_FRAMES) {
            frameTotal++;
            frameUnread++;
            unreadReasons.add('frame_limit_reached');
            unreadFrames.push({ frameId: child.context, url: safeFrameUrl(childUrl), reason: 'frame_limit_reached' });
            continue;
          }
          claimedFrames++;
          frameTotal++;
          if (!isSameOriginBidiFrame(topUrl, childUrl)) {
            frameUnread++;
            unreadReasons.add('cross_origin_frame');
            unreadFrames.push({ frameId: child.context, url: safeFrameUrl(childUrl), reason: 'cross_origin_frame' });
            continue;
          }
          if (childUrl && !/^about:(?:blank|srcdoc)$/i.test(childUrl)) {
            assertBrowserUrl(childUrl, childOpts);
          }
          eligibleChildren.push({ context: child.context, url: childUrl, depth });
          if (Array.isArray(child.children) && child.children.length > 0) {
            walkChildren(child.children, depth + 1);
          }
        }
      };
      walkChildren(rootTreeNode.children, 1);

      if (eligibleChildren.length > 0) {
        const childResults = await runBidiBounded(eligibleChildren, BIDI_SUBFRAME_CONCURRENCY, async child => {
          if (tab.dialog) return { child, res: null, skipped: true };
          if (request?.cancelled || request?.signal?.aborted) {
            return { child, res: null, failReason: 'frame_aborted' };
          }
          const left = deadlineAt - Date.now();
          if (left <= 0) {
            return { child, res: null, failReason: 'frame_timeout' };
          }
          const childTimeout = Math.max(1, Math.min(subframeCap, left));
          try {
            const res = await this.untilPrompt(
              tab,
              () => this.call(tab, domOutline, [], undefined, request, childTimeout, { contextId: child.context }),
            );
            if (tab.dialog) return { child, res: null, skipped: true };
            if (request?.cancelled || request?.signal?.aborted) {
              return { child, res: null, failReason: 'frame_aborted' };
            }
            const validation = validateBidiOutlineResponse(res, child.url);
            if (!validation.ok) {
              return { child, res: null, failReason: validation.reason };
            }
            return { child, res, entries: validation.entries };
          } catch (error) {
            if (/^(?:WCU_|BROWSER_POLICY|COMPUTER_USE_CANCELLED)/.test(String(error?.message ?? ''))) throw error;
            return { child, res: null, failReason: isBidiTimeoutError(error) ? 'frame_timeout' : 'frame_read_failed' };
          }
        });
        for (const item of childResults) {
          if (!item) continue;
          if (item.skipped) {
            if (tab.dialog) {
              frameUnread++;
              unreadReasons.add('dialog_open');
              unreadFrames.push({ frameId: item.child.context, url: safeFrameUrl(item.child.url), reason: 'dialog_open' });
            }
            continue;
          }
          if (item.res) {
            frameRead++;
            const cRes = item.res;
            if (cRes.truncated) truncated = true;
            hiddenStrippedCount += Number(cRes.hiddenStrippedCount) || 0;
            sanCount += Number(cRes.invisibleCharsStrippedCount) || 0;
            sanCats.tagChars += Number(cRes.invisibleCategories?.tagChars) || 0;
            sanCats.bidiControls += Number(cRes.invisibleCategories?.bidiControls) || 0;
            sanCats.zeroWidthClusters += Number(cRes.invisibleCategories?.zeroWidthClusters) || 0;
            totalIframes += Number(cRes.iframes) || 0;
            for (const entry of item.entries ?? []) {
              rows.push(normalizeEntry(entry, item.child.depth, item.child.context));
            }
            appendFrameDivergences(cRes.axLabelDivergences, item.child.context);
          } else {
            const reason = item.failReason || 'frame_read_failed';
            frameUnread++;
            unreadReasons.add(reason);
            unreadFrames.push({ frameId: item.child.context, url: safeFrameUrl(item.child.url), reason });
          }
        }
      }
    }

    const frameCoverage = {
      total: frameTotal,
      read: frameRead,
      unread: frameUnread,
      unreadReasons: [...unreadReasons],
      ...(unreadFrames.length > 0 ? { unreadFrames } : {}),
    };
    tab.frameCoverage = frameCoverage;

    const rawContentType = String(result.contentType || tab.documentContentType || '').split(';')[0].trim().toLowerCase();
    const pdfViewer = (result.pdfViewer && result.pdfViewer.detected === true)
      ? {
          detected: true,
          contentType: 'application/pdf',
          source: String(result.pdfViewer.source || 'document_content_type'),
          viewer: String(result.pdfViewer.viewer || 'native_pdf'),
        }
      : ((result.isPdf === true || rawContentType === 'application/pdf')
        ? {
            detected: true,
            contentType: 'application/pdf',
            source: rawContentType === 'application/pdf' ? (result.contentType ? 'document_content_type' : 'network_response') : 'native_pdf',
            viewer: 'native_pdf',
          }
        : null);
    if (rawContentType) tab.documentContentType = rawContentType;
    tab.pdfViewer = pdfViewer;

    const rowTagSuffix = row => `${row.visualConflict === 'visually-disabled' ? ' [visual-conflict: visually-disabled]' : ''}${row.axLabelDiverged === true ? ' [ax-label-diverged]' : ''}`;
    const formatRow = row => `[${row.id}] ${row.role} ${JSON.stringify(row.name.slice(0, 160))}${row.value ? ` value=${JSON.stringify(row.value.slice(0, 120))}` : ''}${row.states.length ? ` (${row.states.join(', ')})` : ''}${rowTagSuffix(row)}`;
    const allLines = rows.map(row => ({
      key: row.id,
      id: row.id,
      depth: row.depth,
      role: row.role,
      name: row.name,
      text: `${row.role} ${JSON.stringify(row.name.slice(0, 160))}${row.value ? ` value=${JSON.stringify(row.value.slice(0, 120))}` : ''}${row.states.length ? ` (${row.states.join(', ')})` : ''}${rowTagSuffix(row)}`,
      ...extractBidiRowBooleanStates(row),
      ...(row.role === 'text' ? { plain: row.name } : {}),
      ...(row.visualConflict ? { visualConflict: row.visualConflict } : {}),
      ...(row.axLabelDiverged ? { axLabelDiverged: true } : {}),
      ...(row.clickable ? { clickable: true } : {}),
      ...(row.clickableNode ? { clickableNode: row.clickableNode } : {}),
      ...(row.ariaCurrent ? { ariaCurrent: row.ariaCurrent } : {}),
      ...(row.frameId ? { frameId: row.frameId } : {}),
    }));
    const lines = rows.slice(0, maxNodes).map(formatRow);
    return {
      ...result,
      title: tab.title,
      rows,
      lines,
      allLines,
      ...(collectedAxDivergences.length ? { axLabelDivergences: collectedAxDivergences } : {}),
      iframes: Math.max(totalIframes, Math.max(0, frameTotal - 1)),
      frameCoverage,
      ...(rawContentType ? { contentType: rawContentType } : {}),
      ...(pdfViewer ? { isPdf: true, contentType: 'application/pdf', pdfViewer } : {}),
      truncated: truncated || rows.length > maxNodes,
      hiddenStrippedCount,
      sanitizedInvisibleCount: sanCount,
      sanitizedInvisibleCategories: sanCats,
    };
  }
  async locate(tabOrKey, args = {}, request) {
    check(request);
    const isTabObj = Boolean(tabOrKey && typeof tabOrKey === 'object' && typeof tabOrKey.context === 'string');
    const effArgs = isTabObj ? (args ?? {}) : (typeof tabOrKey === 'string' ? (args ?? {}) : (tabOrKey ?? {}));
    const tab = isTabObj
      ? tabOrKey
      : this.tabs.get(typeof tabOrKey === 'string' ? tabOrKey : effArgs?.browserTab);
    if (!tab || tab.closed) fail('BROWSER_TAB_NOT_FOUND', 'read list_windows for current tab ids');
    if (!this.connection || this.connection.closed) fail('BROWSER_DISCONNECTED', 'BiDi session is unavailable');
    if (tab.dialog) {
      return {
        meta: {
          ok: false,
          action: 'locate',
          channel: 'browser',
          backend: 'bidi',
          tab: this.describe(tab),
          dialog: tab.dialog,
          count: 0,
          matches: [],
        },
      };
    }
    assertBrowserUrl(tab.url || 'about:blank', { env: this.env, approvedFileUrl: tab.approvedFileUrl, grants: request?.approvalGrants, approved: request?.policyApproved === true });
    const readBudget = Number.isFinite(effArgs?.timeoutMs) ? Math.max(100, Math.min(15000, Math.floor(effArgs.timeoutMs))) : 15000;
    const locator = effArgs?.locator && typeof effArgs.locator === 'object' ? effArgs.locator : {};
    const requestedLimit = Number.isInteger(effArgs?.limit) && effArgs.limit > 0 ? effArgs.limit : 50;
    const outlined = await this.outline(tab, 10000, request, {
      timeoutMs: readBudget,
      subframeTimeoutMs: effArgs?.subframeTimeoutMs,
    });
    check(request);
    if (tab.dialog) {
      return {
        meta: {
          ok: false,
          action: 'locate',
          channel: 'browser',
          backend: 'bidi',
          tab: this.describe(tab),
          dialog: tab.dialog,
          count: 0,
          matches: [],
        },
      };
    }

    const frameCoverage = outlined.frameCoverage ?? tab.frameCoverage ?? { total: 1, read: 1, unread: 0, unreadReasons: [] };
    if (hasIncompleteEligibleFrameCoverage(frameCoverage)) {
      const blockingReasons = [
        ...(Array.isArray(frameCoverage.unreadReasons) ? frameCoverage.unreadReasons : []),
        ...(Array.isArray(frameCoverage.unreadFrames) ? frameCoverage.unreadFrames.map(f => f?.reason) : []),
      ].map(r => String(r ?? '').trim()).filter(r => r && r !== 'cross_origin_frame');
      const uniqBlocking = [...new Set(blockingReasons)];
      const coverage = buildCoverageMeta({
        scope: 'full',
        totalLines: outlined.rows?.length ?? 0,
        keptLines: outlined.lines?.length ?? 0,
        truncated: Boolean(outlined.truncated),
        frames: frameCoverage,
      });
      throw new BrowserActionError(
        'BROWSER_LOCATE_PROBE_INCOMPLETE',
        `BiDi multi-frame locate could not finish reading eligible same-origin child frames (${uniqBlocking.join(', ') || 'frame_read_failed'}; read=${frameCoverage.read}/${frameCoverage.total}, unread=${frameCoverage.unread}); refusing to act on incomplete frame coverage.`,
        {
          phase: 'pre_dispatch',
          backend: 'bidi',
          dispatch: 'not_sent',
          outcome: 'rejected',
          reason: uniqBlocking[0] || 'frame_read_failed',
          retryable: true,
          suggestedAction: 'reread_page_and_retry',
          coverage,
          details: { frameCoverage },
        },
      );
    }

    const aliases = { edit: 'textbox', text: 'text', combobox: 'combobox', checkbox: 'checkbox', hyperlink: 'link' };
    const rawRole = locator.role ?? locator.controlType ?? null;
    const roleFilter = rawRole ? (aliases[String(rawRole).toLowerCase()] ?? String(rawRole).toLowerCase()) : null;
    const rawText = locator.text ?? locator.name ?? null;
    const textFilter = rawText !== null && rawText !== undefined ? String(rawText).trim().toLowerCase() : null;
    const exact = locator.exact === true;
    const currentFilter = locator.ariaCurrent !== undefined ? String(locator.ariaCurrent).trim().toLowerCase() : null;
    const clickableFilter = typeof locator.clickable === 'boolean' ? locator.clickable : null;

    let matchedRows = (outlined.rows ?? []).filter(row => {
      if (roleFilter && String(row.role ?? '').toLowerCase() !== roleFilter) return false;
      if (clickableFilter !== null && Boolean(row.clickable) !== clickableFilter) return false;
      if (currentFilter !== null && String(row.ariaCurrent ?? '').toLowerCase() !== currentFilter) return false;
      const rowBools = extractBidiRowBooleanStates(row);
      for (const stateName of BIDI_BOOL_STATE_FIELDS) {
        if (locator[stateName] !== undefined) {
          const val = stateName === 'disabled' ? (rowBools.disabled === true) : rowBools[stateName];
          if (val !== locator[stateName]) return false;
        }
      }
      if (textFilter !== null && textFilter !== '') {
        const nameLower = String(row.name ?? '').toLowerCase();
        const valLower = String(row.value ?? '').toLowerCase();
        if (exact) {
          if (nameLower !== textFilter && valLower !== textFilter) return false;
        } else if (!`${nameLower} ${valLower}`.includes(textFilter)) {
          return false;
        }
      }
      return true;
    });

    const totalCount = matchedRows.length;
    const nth = Number.isInteger(locator.nth) && locator.nth >= 1 ? locator.nth : null;
    if (locator.match === 'last' && nth === null && matchedRows.length > requestedLimit) {
      matchedRows = matchedRows.slice(-requestedLimit);
    } else if (nth !== null) {
      matchedRows = matchedRows.slice(0, Math.max(requestedLimit, nth));
    } else if (matchedRows.length > requestedLimit) {
      matchedRows = matchedRows.slice(0, requestedLimit);
    }

    const matches = matchedRows.map(row => ({
      id: row.id,
      role: row.role,
      name: row.name,
      value: row.value,
      states: row.states,
      ...extractBidiRowBooleanStates(row),
      ...(row.sensitive ? { sensitive: true, isPassword: true } : {}),
      ...(row.clickable ? { clickable: true } : {}),
      ...(row.clickableNode ? { clickableNode: row.clickableNode } : {}),
      ...(row.ariaCurrent ? { ariaCurrent: row.ariaCurrent } : {}),
      ...(row.frameId ? { frameId: row.frameId } : {}),
    }));
    const omitted = frameCoverage.unread > 0 ? ['bidi_iframes_skipped'] : [];
    const coverage = buildCoverageMeta({
      scope: 'full',
      totalLines: outlined.rows?.length ?? 0,
      keptLines: outlined.lines?.length ?? 0,
      truncated: Boolean(outlined.truncated),
      omitted,
      frames: frameCoverage,
    });
    const v7 = buildMetaV7({
      backend: 'bidi',
      dispatch: 'not_sent',
      outcome: 'confirmed',
      coverage,
      downgraded: frameCoverage.unread > 0 ? ['bidi_iframes_skipped', 'dom_outline_heuristic'] : ['dom_outline_heuristic'],
    });
    attachSecurityV7(v7, outlined.sanitizedInvisibleCount, outlined.sanitizedInvisibleCategories, outlined.axLabelDivergences);
    return {
      meta: {
        ok: true,
        action: 'locate',
        channel: 'browser',
        backend: 'bidi',
        tab: this.describe(tab),
        count: totalCount,
        matches,
        frameCoverage,
        ...(outlined.contentType ? { contentType: outlined.contentType } : {}),
        ...(outlined.pdfViewer ? { isPdf: true, pdfViewer: outlined.pdfViewer } : {}),
        v7,
      },
      text: matches.map(m => `[${m.id}] ${m.role} ${JSON.stringify(m.name)}`).join('\n'),
    };
  }
  async extractContent(tab, { action = 'tree', maxBytes } = {}, request) {
    let extracted = null;
    try {
      extracted = await this.untilPrompt(tab, () => this.call(tab, domExtractContent, [{ maxChars: 24000 }], undefined, request));
    } catch (error) {
      if (/^(?:WCU_|BROWSER_POLICY|COMPUTER_USE_CANCELLED)/.test(String(error?.message ?? ''))) throw error;
      extracted = null;
    }
    if (tab.dialog) return this.dialogResult(tab, action);

    const downgraded = ['bidi_iframes_skipped'];
    let degraded = false;
    let degradedReason = null;
    let contentText = '';
    let contentTruncated = false;
    let hiddenStrippedCount = 0;
    let sanCount = 0;
    const sanCats = { tagChars: 0, bidiControls: 0, zeroWidthClusters: 0 };

    if (extracted && typeof extracted === 'object' && extracted.ok === true && typeof extracted.text === 'string') {
      if (extracted.url) tab.url = extracted.url;
      if (typeof extracted.title === 'string') tab.title = extracted.title;
      assertBrowserUrl(tab.url || 'about:blank', { env: this.env, approvedFileUrl: tab.approvedFileUrl, grants: request?.approvalGrants, approved: request?.policyApproved === true });
      contentText = extracted.text.trim();
      contentTruncated = Boolean(extracted.truncated);
      hiddenStrippedCount = Number(extracted.hiddenStrippedCount) || 0;
      sanCount = Number(extracted.invisibleCharsStrippedCount) || 0;
      sanCats.tagChars = Number(extracted.invisibleCategories?.tagChars) || 0;
      sanCats.bidiControls = Number(extracted.invisibleCategories?.bidiControls) || 0;
      sanCats.zeroWidthClusters = Number(extracted.invisibleCategories?.zeroWidthClusters) || 0;
    } else {
      degraded = true;
      degradedReason = 'bidi_content_extract_fallback';
      downgraded.push('bidi_content_extract_fallback', 'dom_outline_heuristic');
      const outlined = await this.outline(tab, 500, request);
      if (tab.dialog) return this.dialogResult(tab, action);
      const fromOutline = extractArticleFromOutline(outlined.allLines ?? [], { title: outlined.title });
      contentText = fromOutline.markdown;
      hiddenStrippedCount = outlined.hiddenStrippedCount ?? 0;
      sanCount = outlined.sanitizedInvisibleCount ?? 0;
      sanCats.tagChars = outlined.sanitizedInvisibleCategories?.tagChars ?? 0;
      sanCats.bidiControls = outlined.sanitizedInvisibleCategories?.bidiControls ?? 0;
      sanCats.zeroWidthClusters = outlined.sanitizedInvisibleCategories?.zeroWidthClusters ?? 0;
    }

    const postSan = sanitizeInvisibleText(contentText);
    if (postSan.strippedCount > 0) {
      contentText = postSan.text;
      sanCount += postSan.strippedCount;
      sanCats.tagChars += postSan.categories.tagChars;
      sanCats.bidiControls += postSan.categories.bidiControls;
      sanCats.zeroWidthClusters += postSan.categories.zeroWidthClusters;
    }
    const safeTitle = sanitizeInvisibleText(tab.title || '').text;
    const header = `Tab [${tab.key}] ${JSON.stringify(safeTitle)} ${tab.url}\n[${tab.key}:address] address`;
    if (Number.isInteger(maxBytes) && maxBytes > 0) {
      const headerBytes = Buffer.byteLength(header + '\n', 'utf8');
      const textBudget = Math.max(256, maxBytes - headerBytes - 256);
      if (Buffer.byteLength(contentText, 'utf8') > textBudget) {
        let cut = contentText.slice(0, Math.max(128, Math.floor(textBudget * 0.75)));
        while (cut.length > 64 && Buffer.byteLength(cut, 'utf8') > textBudget) cut = cut.slice(0, Math.floor(cut.length * 0.9));
        contentText = `${cut}\n\n[content truncated to fit maxBytes]`;
        contentTruncated = true;
      }
    }
    const lineCount = contentText ? contentText.split('\n').length : 0;
    const coverage = buildCoverageMeta({
      scope: 'content',
      totalLines: lineCount,
      keptLines: lineCount,
      truncated: contentTruncated,
      omitted: ['chrome_and_inputs', 'bidi_iframes_skipped'],
    });
    const v7 = buildMetaV7({
      backend: 'bidi',
      dispatch: 'not_sent',
      outcome: 'confirmed',
      coverage,
      downgraded,
    });
    attachSecurityV7(v7, sanCount, sanCats);
    return {
      meta: {
        ok: true,
        action,
        channel: 'browser',
        backend: 'bidi',
        background: true,
        tab: this.describe(tab),
        viewMode: 'content',
        outlineSource: degraded ? 'DOM outline fallback' : 'DOM content extraction',
        ...(degraded ? { degraded: true, degradedReason } : {}),
        lines: lineCount,
        truncated: contentTruncated,
        hiddenStrippedCount,
        invisibleCharsStrippedCount: sanCount,
        ...(tab.navigatingTo ? { stillLoading: true, navigatingTo: tab.navigatingTo } : {}),
        v7,
      },
      text: header + '\n' + (contentText || '(no visible content)'),
    };
  }
  page(tab, action, outline, detail = {}, full = false) {
    const header = `Tab [${tab.key}] ${JSON.stringify(tab.title)} ${tab.url}\n[${tab.key}:address] address`;
    let mode = 'full', lines = outline.lines;
    if (!full && tab.last) { mode = 'diff'; const before = new Set(tab.last), after = new Set(lines); lines = [...tab.last.filter(line => !after.has(line)).map(line => '- ' + line), ...lines.filter(line => !before.has(line)).map(line => '+ ' + line)]; }
    tab.last = outline.lines;
    const isRead = action === 'tree' || action === 'snapshot' || action === 'find';
    const frameCoverage = outline.frameCoverage ?? tab.frameCoverage ?? null;
    const hasUnreadIframes = Boolean(
      (frameCoverage && frameCoverage.unread > 0) ||
      (!frameCoverage && outline.iframes > 0) ||
      (frameCoverage && frameCoverage.total <= 1 && outline.iframes > 0),
    );
    const omitted = hasUnreadIframes ? ['bidi_iframes_skipped'] : [];
    const coverage = buildCoverageMeta({
      scope: 'full',
      totalLines: outline.rows?.length ?? outline.lines.length,
      keptLines: outline.lines.length,
      truncated: Boolean(outline.truncated),
      omitted,
      ...(frameCoverage ? { frames: frameCoverage } : {}),
    });
    const downgraded = hasUnreadIframes ? ['bidi_iframes_skipped', 'dom_outline_heuristic'] : ['dom_outline_heuristic'];
    if (action === 'set_value' && detail.inputMethod) downgraded.push('dom_setter_input');
    const v7 = detail.v7 ?? buildMetaV7({
      backend: 'bidi',
      dispatch: isRead ? 'not_sent' : 'sent',
      outcome: isRead ? 'confirmed' : 'unconfirmed',
      coverage,
      downgraded,
    });
    attachSecurityV7(v7, outline.sanitizedInvisibleCount, outline.sanitizedInvisibleCategories, outline.axLabelDivergences);
    const safeDivergences = sanitizeBidiAxLabelDivergences(outline.axLabelDivergences);
    const reportedDownloads = Array.isArray(tab.downloads) && tab.downloads.length > 0 ? this.reportDownloads(tab) : null;
    const pdfViewer = outline.pdfViewer ?? (tab.pdfViewer?.detected ? tab.pdfViewer : null);
    const contentType = outline.contentType || (pdfViewer ? 'application/pdf' : (tab.documentContentType || ''));
    const fallbackBody = pdfViewer?.detected ? '(native PDF viewer: application/pdf)' : '(no outline changes)';
    return {
      meta: {
        ok: true,
        action,
        channel: 'browser',
        backend: 'bidi',
        background: true,
        tab: this.describe(tab),
        outlineSource: 'DOM heuristics',
        pageChange: mode,
        lines: outline.lines.length,
        truncated: outline.truncated,
        iframes: outline.iframes,
        ...(frameCoverage ? { frameCoverage } : {}),
        ...(contentType ? { contentType } : {}),
        ...(pdfViewer?.detected ? { isPdf: true, pdfViewer } : {}),
        ...(outline.hiddenStrippedCount > 0 ? { hiddenStrippedCount: outline.hiddenStrippedCount } : {}),
        ...(safeDivergences?.length ? { axLabelDivergences: safeDivergences } : {}),
        ...(reportedDownloads && reportedDownloads.length > 0 ? { downloads: reportedDownloads } : {}),
        ...detail,
        v7,
      },
      text: header + '\n' + (lines.join('\n') || fallbackBody),
    };
  }
  async scrollUntil(tabOrKey, args = {}, request) {
    check(request);
    const tab = typeof tabOrKey === 'string' ? this.tabs.get(tabOrKey) : tabOrKey;
    if (!tab || tab.closed) fail('BROWSER_TAB_NOT_FOUND', 'read list_windows for current tab ids');
    if (!this.connection || this.connection.closed) fail('BROWSER_DISCONNECTED', 'BiDi session is unavailable');
    assertBrowserUrl(tab.url || 'about:blank', { env: this.env, approvedFileUrl: tab.approvedFileUrl, grants: request?.approvalGrants, approved: request?.policyApproved === true });
    if (tab.dialog) fail('BROWSER_DIALOG_OPEN', `a JavaScript ${tab.dialog.type} is open; answer or dismiss it before scroll_until`);

    const rawFindSpec = args?.find && typeof args.find === 'object' ? args.find : {};
    const findSpec = {
      ...rawFindSpec,
      ...(rawFindSpec.text === undefined && rawFindSpec.name !== undefined ? { text: rawFindSpec.name } : {}),
      ...(rawFindSpec.controlType === undefined && rawFindSpec.role !== undefined ? { controlType: rawFindSpec.role } : {}),
    };
    const hasFindCriteria = ['text', 'name', 'rowText', 'rowKey', 'controlType', 'role']
      .some(k => rawFindSpec[k] !== undefined && String(rawFindSpec[k]).trim() !== '');
    if (!hasFindCriteria) fail('INVALID_ARGUMENTS', 'scroll_until find requires at least one of text, name, rowText, rowKey, controlType, or role');

    const maxScrolls = Math.max(1, Math.min(15, Math.trunc(Number(args?.maxScrolls ?? 8) || 8)));
    const stopAtBottom = args?.stopAtBottom !== false;
    const rawDeltaY = Number(args?.deltaY ?? 480);
    const deltaY = Number.isFinite(rawDeltaY) && rawDeltaY !== 0 ? Math.max(-4000, Math.min(4000, Math.trunc(rawDeltaY))) : 480;

    let containerSharedId = null;
    if (typeof args?.containerElementId === 'string' && args.containerElementId.trim()) {
      const m = /^(?:web:)?(t[0-9a-z]+):(\d+|address)$/.exec(args.containerElementId.trim());
      if (!m || m[1] !== tab.key || m[2] === 'address') {
        fail('INVALID_ARGUMENTS', `containerElementId '${args.containerElementId}' does not belong to tab ${tab.key}`);
      }
      containerSharedId = tab.ids.get(Number(m[2]));
      if (!containerSharedId) fail('BROWSER_ELEMENT_STALE', `containerElementId ${args.containerElementId} is stale; read the page again`);
    }

    const startState = await this.readDocumentState(tab, request);
    const makePageChangedResult = (cur, scrollsDone) => {
      const v7 = buildMetaV7({
        backend: 'bidi',
        dispatch: scrollsDone > 0 ? 'sent' : 'not_sent',
        outcome: 'unconfirmed',
        reason: 'page_changed_during_scroll',
        downgraded: ['bidi_iframes_skipped'],
      });
      return {
        meta: {
          ok: true,
          action: 'scroll_until',
          channel: 'browser',
          backend: 'bidi',
          tab: this.describe(tab),
          matched: false,
          pageChanged: true,
          navigated: true,
          reason: 'page_changed_during_scroll',
          startUrl: startState.url,
          currentUrl: cur?.url ?? (tab.url ?? ''),
          elementId: null,
          rowId: null,
          scrollsPerformed: scrollsDone,
          atBottom: false,
          v7,
        },
      };
    };

    const readMetrics = async stateHint => {
      if (containerSharedId) {
        const cm = await this.untilPrompt(tab, () => this.call(tab, domScrollContainerMetrics, [], containerSharedId, request)).catch(() => null);
        if (cm && typeof cm === 'object') {
          const scrollHeight = Number(cm.scrollHeight) || 0;
          const clientHeight = Number(cm.clientHeight) || 0;
          const y = Number(cm.scrollTop) || 0;
          const remainingY = Number.isFinite(Number(cm.remainingY))
            ? Math.max(0, Math.round(Number(cm.remainingY)))
            : Math.max(0, scrollHeight - clientHeight - y);
          return {
            x: cm.scrollLeft ?? 0,
            y,
            scrollHeight,
            clientHeight,
            atTop: Boolean(cm.atTop),
            atBottom: Boolean(cm.atBottom),
            remainingY,
          };
        }
      }
      const st = stateHint ?? await this.readDocumentState(tab, request);
      const sc = st?.scroll ?? {};
      const y = Number(sc.y) || 0;
      const scrollHeight = Number(sc.scrollHeight) || 0;
      const clientHeight = Number(sc.clientHeight) || 0;
      const remainingY = Number.isFinite(Number(sc.remainingY))
        ? Math.max(0, Math.round(Number(sc.remainingY)))
        : Math.max(0, scrollHeight - clientHeight - y);
      return {
        x: Number(sc.x) || 0,
        y,
        scrollHeight,
        clientHeight,
        atTop: sc.atTop !== undefined ? Boolean(sc.atTop) : y <= 2,
        atBottom: Boolean(sc.atBottom),
        remainingY,
      };
    };

    const findVisibleMatch = async () => {
      const found = await this.untilPrompt(tab, () => this.call(tab, domScrollFindVisible, [findSpec], containerSharedId ?? undefined, request));
      if (!found || tab.dialog) return { matched: false, loading: false, stickyOccluded: false };
      if (!found.matched || !found.node?.sharedId) {
        return {
          matched: false,
          loading: Boolean(found.loading),
          stickyOccluded: Boolean(found.stickyOccluded),
        };
      }
      return {
        matched: true,
        elementId: this.idFor(tab, found.node.sharedId),
        rowId: found.rowId ?? null,
        loading: Boolean(found.loading),
        stickyOccluded: false,
      };
    };

    const detectNavChange = async scrollsDone => {
      if (tab.closed) fail('BROWSER_TAB_CLOSED', 'The page closed during scroll_until.');
      if (tab.dialog) fail('BROWSER_DIALOG_OPEN', `a JavaScript ${tab.dialog.type} opened during scroll_until`);
      let cur;
      try {
        cur = await this.readDocumentState(tab, request);
      } catch (error) {
        if (/^(?:WCU_|BROWSER_POLICY|COMPUTER_USE_CANCELLED)/.test(String(error?.message ?? ''))) throw error;
        if (tab.closed) fail('BROWSER_TAB_CLOSED', 'The page closed during scroll_until.');
        if (tab.dialog) fail('BROWSER_DIALOG_OPEN', `a JavaScript ${tab.dialog.type} opened during scroll_until`);
        return { changed: true, result: makePageChangedResult(null, scrollsDone) };
      }
      if (hasBidiDocumentChanged(startState, cur)) {
        return { changed: true, result: makePageChangedResult(cur, scrollsDone) };
      }
      return { changed: false, state: cur };
    };

    let scrollsPerformed = 0;
    let loadedMoreCount = 0;
    let metrics = await readMetrics(startState);
    let hit = await findVisibleMatch();
    if (hit.matched) {
      const navCheck = await detectNavChange(0);
      if (navCheck.changed) return navCheck.result;
      const v7 = buildMetaV7({ backend: 'bidi', dispatch: 'not_sent', outcome: 'confirmed', downgraded: ['bidi_iframes_skipped'] });
      return {
        meta: {
          ok: true,
          action: 'scroll_until',
          channel: 'browser',
          backend: 'bidi',
          tab: this.describe(tab),
          matched: true,
          elementId: hit.elementId,
          rowId: hit.rowId,
          scrollsPerformed: 0,
          atTop: metrics.atTop,
          atBottom: metrics.atBottom,
          remainingY: metrics.remainingY,
          v7,
        },
      };
    }

    for (let i = 0; i < maxScrolls; i++) {
      check(request);
      const preCheck = await detectNavChange(scrollsPerformed);
      if (preCheck.changed) return preCheck.result;
      if (stopAtBottom && ((deltaY > 0 && metrics.atBottom) || (deltaY < 0 && metrics.atTop))) break;

      const beforeY = metrics.y;
      const beforeScrollH = metrics.scrollHeight;
      tab.requests?.beginAction();
      try {
        await this.untilPrompt(tab, async () => {
          if (containerSharedId) await this.call(tab, domElement, ['scroll', [0, deltaY]], containerSharedId, request);
          else await this.call(tab, scrollPageBy, [0, deltaY], undefined, request);
        });
      } catch (error) {
        if (/^(?:WCU_|BROWSER_POLICY|COMPUTER_USE_CANCELLED|BROWSER_ELEMENT_STALE)/.test(String(error?.message ?? ''))) throw error;
        const navAfterErr = await detectNavChange(scrollsPerformed + 1);
        if (navAfterErr.changed) return navAfterErr.result;
        throw error;
      }
      scrollsPerformed++;
      await this.settle(tab, 'scroll', { tier: 'L1', quietMs: 45, maxMs: 200, fastConverge: true }, request);
      const postCheck = await detectNavChange(scrollsPerformed);
      if (postCheck.changed) return postCheck.result;

      metrics = await readMetrics(postCheck.state);
      hit = await findVisibleMatch();
      const afterFindCheck = await detectNavChange(scrollsPerformed);
      if (afterFindCheck.changed) return afterFindCheck.result;
      if (hit.matched) {
        const v7 = buildMetaV7({ backend: 'bidi', dispatch: 'sent', outcome: 'confirmed', downgraded: ['bidi_iframes_skipped'] });
        return {
          meta: {
            ok: true,
            action: 'scroll_until',
            channel: 'browser',
            backend: 'bidi',
            tab: this.describe(tab),
            matched: true,
            elementId: hit.elementId,
            rowId: hit.rowId,
            scrollsPerformed,
            atTop: metrics.atTop,
            atBottom: metrics.atBottom,
            remainingY: metrics.remainingY,
            ...(loadedMoreCount > 0 ? { loadedMoreCount } : {}),
            v7,
          },
        };
      }
      if (stopAtBottom && ((deltaY > 0 && (metrics.atBottom || metrics.y === beforeY)) || (deltaY < 0 && (metrics.atTop || metrics.y === beforeY)))) {
        // W7-SPA-02: Before stopping at bottom, wait briefly if infinite-scroll XHR or spinner is active.
        if (deltaY > 0 && (tab.requests?.hasBlockingRequests() || hit.loading)) {
          await this.waitNetworkIdle(tab, 1200, request);
          await this.settle(tab, 'scroll', { tier: 'L2', quietMs: 70, maxMs: 320, fastConverge: false }, request);
          const lazyNav = await detectNavChange(scrollsPerformed);
          if (lazyNav.changed) return lazyNav.result;
          const afterLazy = await readMetrics(lazyNav.state);
          if (afterLazy.scrollHeight > beforeScrollH + 4) {
            loadedMoreCount++;
            metrics = { ...afterLazy, atBottom: false };
            hit = await findVisibleMatch();
            if (hit.matched) {
              const v7 = buildMetaV7({ backend: 'bidi', dispatch: 'sent', outcome: 'confirmed', downgraded: ['bidi_iframes_skipped'] });
              return {
                meta: {
                  ok: true,
                  action: 'scroll_until',
                  channel: 'browser',
                  backend: 'bidi',
                  tab: this.describe(tab),
                  matched: true,
                  elementId: hit.elementId,
                  rowId: hit.rowId,
                  scrollsPerformed,
                  atTop: metrics.atTop,
                  atBottom: metrics.atBottom,
                  remainingY: metrics.remainingY,
                  loadedMoreCount,
                  v7,
                },
              };
            }
            continue;
          }
          metrics = afterLazy;
        }
        if (deltaY > 0) metrics.atBottom = true;
        break;
      }
    }

    const v7 = buildMetaV7({
      backend: 'bidi',
      dispatch: scrollsPerformed > 0 ? 'sent' : 'not_sent',
      outcome: 'unconfirmed',
      reason: 'scroll_until_not_found',
      downgraded: ['bidi_iframes_skipped'],
    });
    return {
      meta: {
        ok: true,
        action: 'scroll_until',
        channel: 'browser',
        backend: 'bidi',
        tab: this.describe(tab),
        matched: false,
        elementId: null,
        rowId: null,
        scrollsPerformed,
        atTop: Boolean(metrics.atTop),
        atBottom: Boolean(metrics.atBottom),
        remainingY: Math.max(0, Number(metrics.remainingY) || 0),
        ...(loadedMoreCount > 0 ? { loadedMoreCount } : {}),
        v7,
      },
    };
  }
  run(action, args = {}, request) {
    const pending = this.queue.catch(() => {}).then(() => { check(request); return this.runPage(action, args, request); });
    this.queue = pending; return pending;
  }
  applyBidiTreeDelta(tab, outlined, treeDeltaBase, result) {
    if (!treeDeltaBase) return result;
    const base = String(treeDeltaBase).trim();
    const prev = base === 'start' ? null : (this.treeBaselines.get(base) ?? null);
    const nextTreeId = 't' + randomBytes(6).toString('hex');
    const allLines = Array.isArray(outlined?.allLines) ? outlined.allLines : [];
    this.treeBaselines.set(nextTreeId, {
      tabKey: tab.key,
      url: tab.url ?? '',
      docInstanceId: tab.docInstanceId ?? null,
      truncated: Boolean(outlined?.truncated),
      allLines,
    });
    while (this.treeBaselines.size > 12) {
      this.treeBaselines.delete(this.treeBaselines.keys().next().value);
    }
    if (base === 'start') {
      result.meta.treeId = nextTreeId;
      return result;
    }
    const fallback = reason => {
      result.meta.treeId = nextTreeId;
      result.meta.delta = { base, fallback: reason };
      return result;
    };
    if (!prev) return fallback('baseUnknown');
    if (
      prev.tabKey !== tab.key
      || prev.url !== (tab.url ?? '')
      || (prev.docInstanceId ?? null) !== (tab.docInstanceId ?? null)
    ) {
      return fallback('targetChanged');
    }
    if (prev.truncated || outlined?.truncated) return fallback('truncated');
    const diff = diffOutlineLines(prev.allLines, allLines);
    const touched = diff.added.length + diff.changed.length + diff.removed.length;
    const denom = Math.max(allLines.length, prev.allLines.length);
    if (denom > 0 && touched > 0.4 * denom + 1e-9) return fallback('mostlyChanged');
    const formatItem = line => ({ id: line.id, role: line.role, name: line.name, text: line.text });
    const header = `Tab [${tab.key}] ${JSON.stringify(tab.title)} ${tab.url}\n[${tab.key}:address] address`;
    const deltaLines = [
      ...diff.added.map(l => `+ [${l.id}] ${l.text}`),
      ...diff.changed.map(l => `~ [${l.id}] ${l.text}`),
      ...diff.removed.map(l => `- [${l.id}] ${l.text}`),
    ];
    result.meta.treeId = nextTreeId;
    result.meta.pageChange = touched === 0 ? 'unchanged' : 'delta';
    result.meta.delta = {
      base,
      addedCount: diff.added.length,
      changedCount: diff.changed.length,
      removedCount: diff.removed.length,
      unchanged: Math.max(0, allLines.length - diff.added.length - diff.changed.length),
      added: diff.added.map(formatItem),
      changed: diff.changed.map(formatItem),
      removed: diff.removed.map(formatItem),
    };
    result.text = header + '\n' + (deltaLines.join('\n') || '(no outline changes)');
    return result;
  }
  async runPage(action, args, request) {
    if (this.env.WCU_BROWSER_LANE === 'off') fail('BROWSER_LANE_UNAVAILABLE', 'browser lane is disabled');
    const baseConflictKeys = action === 'element_info'
      ? ['windowTitle', 'processId', 'nativeWindowHandle']
      : ['windowTitle', 'processId', 'nativeWindowHandle', 'x', 'y'];
    const conflict = baseConflictKeys.filter(key => args[key] !== undefined);
    if (conflict.length) fail('INVALID_ARGUMENTS', `browser targets cannot combine with ${conflict.join(', ')}`);
    const hasPointX = args.x !== undefined;
    const hasPointY = args.y !== undefined;
    const isElementInfoPoint = action === 'element_info' && (hasPointX || hasPointY);
    if (isElementInfoPoint) {
      if (hasPointX !== hasPointY) fail('INVALID_ARGUMENTS', 'element_info coordinates require both x and y');
      if (args.elementId !== undefined) fail('INVALID_ARGUMENTS', 'element_info cannot combine elementId with x, y');
      if (!Number.isFinite(Number(args.x)) || !Number.isFinite(Number(args.y))) {
        fail('INVALID_ARGUMENTS', 'element_info x and y must be finite numbers');
      }
    }
    // P0-2: Never silently drop unsupported safety constraints in BiDi; reject pre-dispatch!
    if (args.expectRow !== undefined || args.viewportFingerprint !== undefined || args.expectDialog !== undefined) {
      this.assertBatchActionSupported(action, args);
    }
    if (action === 'accessibility_tree') action = 'tree';
    const invokeAction = action === 'invoke' ? (args.action ?? 'default') : 'default';
    if (action === 'invoke' && !['default', 'expand', 'collapse', 'scroll_into_view'].includes(invokeAction)) {
      fail('INVALID_ARGUMENTS', `unsupported invoke action '${args.action}'; use default, expand, collapse, or scroll_into_view`);
    }
    const match = /^(?:web:)?(t[0-9a-z]+):(\d+|address)$/.exec(args.elementId ?? '');
    const opener = /^(?:(b[0-9a-z]+):)?new-tab$/.exec(args.elementId ?? '');
    let tab, sharedId, detail = {}, compatPreActionMeta = null;
    const attachCompatPreActionMeta = metaObj => {
      if (metaObj && compatPreActionMeta) {
        Object.defineProperty(metaObj, 'preActionMeta', {
          value: compatPreActionMeta,
          enumerable: false,
          configurable: true,
        });
      }
      return metaObj;
    };
    if (match && args.browserTab && args.browserTab !== match[1]) fail('INVALID_ARGUMENTS', 'elementId and browserTab disagree');
    if (opener) {
      if (action !== 'set_value') fail('INVALID_ARGUMENTS', 'new-tab requires set_value');
      if (opener[1] && opener[1] !== this.key) fail('BROWSER_TAB_NOT_FOUND', 'unknown browser');
      const url = bidiUrl(args.value); assertBrowserUrl(url, { env: this.env, grants: request?.approvalGrants, approved: request?.policyApproved === true }); await this.ensure(request); check(request);
      tab = this.tabFor(await this.connection.send('browsingContext.create', { type: 'tab', background: true }));
      if ((request?.policyApproved || request?.approvalGrants?.fileUrls?.size) && /^file:/i.test(url)) tab.approvedFileUrl = canonicalFileUrl(url);
      const loaded = await this.untilPrompt(tab, () => this.navigate(tab, url));
      detail.opened = this.describe(tab);
      if (loaded === 'slow' && !tab.dialog) return { meta: { ok: true, channel: 'browser', backend: 'bidi', action, tab: this.describe(tab), background: true, ...detail, ...this.slowNavigation(tab) } };
    } else {
      tab = this.tabs.get(match?.[1] ?? args.browserTab);
      if (!tab || tab.closed) fail('BROWSER_TAB_NOT_FOUND', 'read list_windows for current tab ids');
      if (!this.connection || this.connection.closed) fail('BROWSER_DISCONNECTED', 'BiDi session is unavailable');
      if (match?.[2] !== 'address') assertBrowserUrl(tab.url || 'about:blank', { env: this.env, approvedFileUrl: tab.approvedFileUrl, grants: request?.approvalGrants, approved: request?.policyApproved === true });
      if (tab.dialog) return this.handleDialog(tab, action, args, request);
      if (match && match[2] !== 'address') {
        sharedId = tab.ids.get(Number(match[2]));
        if (!sharedId) fail('BROWSER_ELEMENT_STALE', 'element is no longer in this document; read the page again');
      }
      if (match?.[2] === 'address' && action !== 'set_value') fail('INVALID_ARGUMENTS', 'address requires set_value');
      if (BIDI_UNSUPPORTED_BATCH_ACTIONS.has(action)) {
        this.assertBatchActionSupported(action, args);
      }
      const needsElement = ['click', 'double_click', 'move', 'invoke', 'focus', 'set_value', 'element_info'];
      if (needsElement.includes(action) && !match && !isElementInfoPoint) fail('INVALID_ARGUMENTS', action + ' requires an element id');
      check(request);
      if (['tree', 'snapshot'].includes(action)) {
        const shotOpts = {
          fullPage: args.fullPage === true,
          clip: args.clip,
          zoom: args.zoom,
          annotate: args.annotate ?? 'none',
          grid: args.grid ?? 'none',
          gridStep: args.gridStep,
          gridMajorStep: args.gridMajorStep,
          gridLabels: args.gridLabels,
        };
        if (args.viewMode === 'content') {
          const result = await this.extractContent(tab, { action, maxBytes: args.maxBytes }, request);
          if (!tab.dialog && args.includeStructuredExcerpt === true) {
            const rawEx = await this.untilPrompt(tab, () => this.call(tab, domExtractStructuredExcerpt, [], undefined, request)).catch(() => null);
            const cleanEx = sanitizeStructuredExcerptHost(rawEx);
            if (cleanEx) result.meta.structuredExcerpt = cleanEx;
          }
          if (!tab.dialog && action === 'snapshot' && args.includeScreenshot) {
            try {
              result.screenshot = await this.screenshot(tab, args.maxWidth, request, shotOpts);
            } catch (captureError) {
              if (/^(?:WCU_|BROWSER_POLICY|COMPUTER_USE_CANCELLED)/.test(String(captureError?.message ?? ''))) throw captureError;
              result.meta.captureError = captureError?.message || String(captureError);
            }
          }
          return result;
        }
        const outlined = await this.outline(tab, args.maxNodes ?? 500, request);
        if (tab.dialog) return this.dialogResult(tab, action, detail);
        const result = this.page(tab, action, outlined, tab.navigatingTo ? { stillLoading: true, navigatingTo: tab.navigatingTo } : {}, true);
        if (args.treeDeltaBase) {
          this.applyBidiTreeDelta(tab, outlined, args.treeDeltaBase, result);
        }
        if (args.includeStructuredExcerpt === true) {
          const rawEx = await this.untilPrompt(tab, () => this.call(tab, domExtractStructuredExcerpt, [], undefined, request)).catch(() => null);
          if (tab.dialog) return this.dialogResult(tab, action, detail);
          const cleanEx = sanitizeStructuredExcerptHost(rawEx);
          if (cleanEx) result.meta.structuredExcerpt = cleanEx;
        }
        if (action === 'snapshot' && args.includeScreenshot) {
          try {
            result.screenshot = await this.screenshot(tab, args.maxWidth, request, shotOpts);
          } catch (captureError) {
            if (/^(?:WCU_|BROWSER_POLICY|COMPUTER_USE_CANCELLED)/.test(String(captureError?.message ?? ''))) throw captureError;
            result.meta.captureError = captureError?.message || String(captureError);
          }
        }
        return result;
      }
      if (action === 'find') return this.find(tab, args, request);
      if (action === 'wait_for') return this.waitFor(tab, args, request);
      if (action === 'scroll_until') return this.scrollUntil(tab, args, request);
      if (action === 'backtrack') return this.backtrack(tab, args, request);
      if (action === 'screenshot') {
        if (args.elementId !== undefined && (!match || match[2] === 'address')) {
          fail('INVALID_ARGUMENTS', 'invalid browser elementId for screenshot');
        }
        let shot;
        try {
          shot = await this.screenshot(tab, args.maxWidth, request, {
            skipIfUnchanged: args.skipIfUnchanged === true,
            fullPage: args.fullPage === true,
            clip: args.clip,
            gridCell: args.gridCell,
            elementId: args.elementId,
            sharedId,
            padding: args.padding,
            zoom: args.zoom,
            annotate: args.annotate ?? 'none',
            grid: args.grid ?? 'none',
            gridStep: args.gridStep,
            gridMajorStep: args.gridMajorStep,
            gridLabels: args.gridLabels,
          });
        } catch (error) {
          if (tab.dialog) return this.dialogResult(tab, action);
          throw error;
        }
        if (tab.dialog) return this.dialogResult(tab, action);
        return {
          meta: {
            ok: true,
            channel: 'browser',
            backend: 'bidi',
            action,
            tab: this.describe(tab),
            ...(shot.elementId ? { elementId: shot.elementId } : {}),
            ...(shot.padding !== undefined ? { padding: shot.padding } : {}),
            ...(shot.frameHash ? { frameHash: shot.frameHash } : {}),
            ...(shot.unchangedSinceLastCapture !== undefined ? { unchangedSinceLastCapture: shot.unchangedSinceLastCapture } : {}),
            v7: buildMetaV7({
              backend: 'bidi',
              dispatch: 'not_sent',
              outcome: 'confirmed',
              coverage: buildCoverageMeta({ scope: 'full', totalLines: 0, keptLines: 0, omitted: ['bidi_iframes_skipped'] }),
              downgraded: ['bidi_iframes_skipped'],
            }),
          },
          screenshot: shot,
        };
      }
      if (action === 'element_info') {
        const wantExcerpt = args.includeStructuredExcerpt === true;
        const info = isElementInfoPoint
          ? await this.untilPrompt(tab, () => this.call(
              tab,
              domElementAtPoint,
              [Number(args.x), Number(args.y), ...(wantExcerpt ? [{ includeStructuredExcerpt: true }] : [])],
              undefined,
              request,
            ))
          : await this.untilPrompt(tab, () => this.call(
              tab,
              domElement,
              wantExcerpt ? ['info', { includeStructuredExcerpt: true }] : ['info'],
              sharedId,
              request,
            ));
        if (tab.dialog) return this.dialogResult(tab, action);
        const sanitized = info && typeof info === 'object' ? { ...info } : {};
        const hitSharedId = sanitized.node?.sharedId ?? sharedId ?? null;
        if ('node' in sanitized) delete sanitized.node;
        if (isElementInfoPoint && hitSharedId && sanitized.found !== false) {
          // R1 P1-9: When domElementAtPoint pierces a same-origin child iframe, resolve its child browsing context
          // and bind hitSharedId -> childCtx so subsequent click(elementId) targets the child frame.
          const resolvedChildCtx = await this.resolveSubframeContextForPoint(tab, sanitized, request);
          if (resolvedChildCtx && resolvedChildCtx !== tab.context) {
            tab.sharedIdToContext?.set(hitSharedId, resolvedChildCtx);
            sanitized.frameId = resolvedChildCtx;
          }
          sanitized.id = this.idFor(tab, hitSharedId);
        }
        if ('frameIndexPath' in sanitized) delete sanitized.frameIndexPath;
        if ('frameDepth' in sanitized) delete sanitized.frameDepth;
        if (typeof sanitized.frameUrl === 'string') {
          sanitized.frameUrl = redactSensitiveUrlSecrets(sanitized.frameUrl);
        }
        if (sanitized.sensitive === true) {
          sanitized.text = undefined;
          delete sanitized.structuredExcerpt;
          if (hitSharedId) tab.sensitiveByShared.add(hitSharedId);
        } else if (typeof sanitized.text === 'string') {
          sanitized.text = sanitizeInvisibleText(sanitized.text).text.slice(0, 4000);
        }
        if (typeof sanitized.value === 'string') {
          sanitized.value = sanitizeInvisibleText(sanitized.value).text;
        }
        if (typeof sanitized.href === 'string') {
          sanitized.href = redactSensitiveUrlSecrets(sanitized.href);
        }
        if (typeof sanitized.cursorKind === 'string') {
          const cleanCur = sanitizeInvisibleText(sanitized.cursorKind).text.trim().toLowerCase().slice(0, 40);
          sanitized.cursorKind = (!cleanCur || cleanCur === 'auto') ? 'default' : cleanCur;
        }
        if (Array.isArray(sanitized.containmentChain)) {
          sanitized.containmentChain = sanitized.containmentChain
            .slice(0, 3)
            .filter(item => item && typeof item === 'object' && typeof item.tag === 'string')
            .map(item => {
              const cleanTag = sanitizeInvisibleText(item.tag).text.trim().toLowerCase().slice(0, 32);
              const cleanRole = typeof item.role === 'string' ? sanitizeInvisibleText(item.role).text.trim().toLowerCase().slice(0, 32) : '';
              const rawName = typeof item.name === 'string' ? item.name : (typeof item.label === 'string' ? item.label : '');
              const cleanName = !sanitized.sensitive && rawName
                ? sanitizeInvisibleText(rawName).text.replace(/\s+/g, ' ').trim().slice(0, 48)
                : '';
              const rawDomId = typeof item.domId === 'string' ? item.domId : (typeof item.id === 'string' ? item.id : '');
              const cleanDomId = rawDomId ? sanitizeInvisibleText(rawDomId).text.trim().slice(0, 48) : '';
              return {
                tag: cleanTag,
                ...(cleanRole ? { role: cleanRole } : {}),
                ...(cleanName ? { name: cleanName } : {}),
                ...(cleanDomId ? { domId: cleanDomId } : {}),
              };
            });
        }
        if (sanitized.structuredExcerpt) {
          const cleanEx = sanitizeStructuredExcerptHost(sanitized.structuredExcerpt);
          if (cleanEx) sanitized.structuredExcerpt = cleanEx;
          else delete sanitized.structuredExcerpt;
        }
        return {
          meta: {
            ok: true,
            channel: 'browser',
            backend: 'bidi',
            action,
            tab: this.describe(tab),
            ...sanitized,
          },
        };
      }
      if (action === 'close_window') {
        await this.untilPrompt(tab, () => this.connection.send('browsingContext.close', { context: tab.context, promptUnload: true }));
        if (tab.dialog) return this.dialogResult(tab, action);
        this.pruneChildContextsFor(tab.context);
        this.tabs.delete(tab.key); this.contexts.delete(tab.context);
        return { meta: { ok: true, channel: 'browser', action, closed: true } };
      }
      let loaded;
      const settleHints = { isAddress: match?.[2] === 'address', keys: args.keys, hasAutocomplete: false, isCombobox: false };
      const navSeqBeforeAction = tab.navSeq ?? 0;
      const docInstanceBeforeAction = tab.docInstanceId ?? null;
      await this.untilPrompt(tab, async () => {
        if (action === 'set_value' && match[2] === 'address') {
          const url = bidiUrl(args.value);
          assertBrowserUrl(url, { env: this.env, grants: request?.approvalGrants, approved: request?.policyApproved === true });
          tab.approvedFileUrl = (request?.policyApproved || request?.approvalGrants?.fileUrls?.size) && /^file:/i.test(url) ? canonicalFileUrl(url) : undefined;
          tab.ids.clear(); tab.byShared.clear(); tab.sharedIdToContext?.clear?.(); tab.sensitiveByShared.clear(); tab.frameCoverage = null; tab.documentContentType = ''; tab.pdfViewer = null; tab.last = null; tab.lastCapture = null;
          tab.lastSensitiveFocus = null; tab.lastSensitiveSegment = null;
          tab.requests?.beginAction();
          loaded = await this.navigate(tab, url);
        } else if (['click', 'double_click', 'invoke', 'move'].includes(action)) {
          if (action === 'click' && Array.isArray(args.modifiers) && args.modifiers.length) {
            this.assertBatchActionSupported(action, args);
          }
          const prep = await this.call(tab, domElement, ['prepareClick'], sharedId, request); check(request);
          if (action === 'invoke' && invokeAction === 'scroll_into_view') {
            detail.invokeAction = 'scroll_into_view';
            return;
          }
          if (action === 'invoke' && (invokeAction === 'expand' || invokeAction === 'collapse')) {
            detail.invokeAction = invokeAction;
            const info = await this.call(tab, domElement, ['info'], sharedId, request).catch(() => null);
            const curExp = typeof info?.expanded === 'boolean' ? info.expanded : null;
            const wantExp = invokeAction === 'expand';
            if (curExp !== null && curExp === wantExp) {
              detail.alreadyInTargetState = true;
              detail.expanded = curExp;
              return;
            }
          }
          if (prep && typeof prep === 'object' && !prep.sensitive) {
            if (action !== 'move') {
              const spoof = detectVisualUrlSpoofing(prep.linkText, prep.linkHref, tab.url || '');
              if (spoof.deceptive) {
                throw new BrowserActionError(
                  'BROWSER_DECEPTIVE_DESTINATION',
                  `Visual-URL spoofing detected: link displays "${spoof.displayedDomain}" but navigates to "${spoof.actualDomain}" (${spoof.safeHref}); click was blocked before dispatch.`,
                  {
                    phase: 'pre_dispatch',
                    backend: 'bidi',
                    dispatch: 'not_sent',
                    outcome: 'rejected',
                    reason: 'deceptive_destination',
                    retryable: false,
                    suggestedAction: 'ask_user_before_clicking_deceptive_link',
                    details: {
                      displayedHost: spoof.displayedHost,
                      displayedDomain: spoof.displayedDomain,
                      actualHost: spoof.actualHost,
                      actualDomain: spoof.actualDomain,
                      href: spoof.safeHref,
                    },
                  },
                );
              }
              if (Array.isArray(prep.checkedCheckboxes) && prep.checkedCheckboxes.length > 0) {
                const darkAudit = auditPrecheckedDarkPatterns(prep.checkedCheckboxes);
                if (darkAudit) {
                  detail.precheckedDarkPatterns = darkAudit;
                }
              }
            }
            // R1 P1-4: Redact linkHref via redactSensitiveUrlSecrets and keep preActionMeta non-enumerable
            // (matching Chromium's attachCompatPreActionMeta) so raw ?token=/?code= never serialize into MCP responses.
            const safeLinkHref = prep.linkHref ? redactSensitiveUrlSecrets(prep.linkHref) : '';
            compatPreActionMeta = {
              tagName: String(prep.tagName || '').toUpperCase(),
              inputType: String(prep.inputType || '').toLowerCase(),
              type: String(prep.inputType || '').toLowerCase(),
              role: String(prep.role || '').toLowerCase(),
              ...(safeLinkHref ? { linkHref: safeLinkHref } : {}),
              ...(prep.hasDownloadAttr ? { hasDownloadAttr: true, downloadAttr: prep.downloadAttr || '' } : {}),
            };
          }
          const button = ({ left: 0, middle: 1, right: 2 })[args.button ?? 'left'];
          if (button === undefined) fail('INVALID_ARGUMENTS', 'unknown mouse button');
          const offsetX = Number.isFinite(Number(prep?.offsetX)) ? Math.round(Number(prep.offsetX)) : 0;
          const offsetY = Number.isFinite(Number(prep?.offsetY)) ? Math.round(Number(prep.offsetY)) : 0;
          const actions = [{ type: 'pointerMove', x: offsetX, y: offsetY, origin: { type: 'element', element: { sharedId } } }];
          if (action !== 'move') for (let i = 0; i < (action === 'double_click' ? 2 : 1); i++) actions.push({ type: 'pointerDown', button }, { type: 'pointerUp', button });
          const shouldObserveLinkClick = Boolean(
            action !== 'move'
            && button === 0
            && prep
            && typeof prep === 'object'
            && !prep.sensitive
          );
          let linkObsToken = '';
          if (shouldObserveLinkClick) {
            const tok = `clk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
            const armed = await this.call(tab, domElement, ['armLinkClickObserver', tok], sharedId, request, 1200).catch(() => null);
            if (armed?.armed === true) linkObsToken = tok;
          }
          const clickDispatchStartedAt = Date.now();
          const targetCtx = tab.sharedIdToContext?.get(sharedId) || tab.context;
          tab.requests?.beginAction();
          try {
            await this.perform(tab, [{ type: 'pointer', id: 'dsh-pointer', parameters: { pointerType: 'mouse' }, actions }], targetCtx);
          } finally {
            const clickDispatchFinishedAt = Date.now();
            if (shouldObserveLinkClick && compatPreActionMeta) {
              const obs = linkObsToken
                ? await this.call(tab, domElement, ['finishLinkClickObserver', linkObsToken], undefined, request, 1200, { contextId: targetCtx }).catch(() => null)
                : null;
              const observed = Boolean(obs?.observed === true);
              const hasAnchor = Boolean(obs?.hasAnchor === true || compatPreActionMeta.linkHref);
              const prevented = Boolean(observed && hasAnchor && obs?.defaultPrevented === true);
              const executed = Boolean(observed && hasAnchor && !prevented && obs?.sameDoc === true && obs?.hrefUnchanged === true);
              const syncTriggeredLinkHrefs = Array.isArray(obs?.syncTriggeredLinkHrefs)
                ? obs.syncTriggeredLinkHrefs
                    .filter(u => typeof u === 'string' && u && u.length <= 4096)
                    .slice(0, 8)
                    .map(u => redactSensitiveUrlSecrets(u))
                : [];
              const syncFormSubmissions = Array.isArray(obs?.syncFormSubmissions)
                ? obs.syncFormSubmissions
                    .filter(f => f && typeof f.url === 'string' && f.url && f.url.length <= 4096)
                    .slice(0, 4)
                    .map(f => ({ method: f.method === 'POST' ? 'POST' : 'GET', url: f.url }))
                : [];
              const linkDownloadAttrs = [];
              if (executed && typeof obs?.linkDownloadAttr === 'string' && obs.linkDownloadAttr && compatPreActionMeta.linkHref) {
                linkDownloadAttrs.push({ href: compatPreActionMeta.linkHref, downloadAttr: obs.linkDownloadAttr });
              }
              if (Array.isArray(obs?.syncLinkDownloadAttrs)) {
                for (const item of obs.syncLinkDownloadAttrs.slice(0, 8)) {
                  if (item && typeof item.href === 'string' && item.href && item.href.length <= 4096 && typeof item.downloadAttr === 'string' && item.downloadAttr) {
                    linkDownloadAttrs.push({ href: redactSensitiveUrlSecrets(item.href), downloadAttr: item.downloadAttr.slice(0, 260) });
                  }
                }
              }
              compatPreActionMeta = {
                ...compatPreActionMeta,
                clickDefaultObserved: observed,
                clickDefaultPrevented: prevented,
                clickDefaultExecuted: executed,
                ...(syncTriggeredLinkHrefs.length ? { syncTriggeredLinkHrefs } : {}),
                clickDispatchStartedAt,
                clickDispatchFinishedAt,
              };
              if (syncFormSubmissions.length) {
                Object.defineProperty(compatPreActionMeta, '_syncFormSubmissions', {
                  value: syncFormSubmissions,
                  enumerable: false,
                });
              }
              if (linkDownloadAttrs.length) {
                Object.defineProperty(compatPreActionMeta, '_linkDownloadAttrs', {
                  value: linkDownloadAttrs,
                  enumerable: false,
                });
              }
              tab._lastActionDownloadCausalMeta = {
                at: Date.now(),
                ...compatPreActionMeta,
                ...(syncFormSubmissions.length ? { syncFormSubmissions } : {}),
              };
            }
          }
          if (action !== 'move') {
            if (prep?.sensitive === true || tab.sensitiveByShared.has(sharedId)) {
              tab.sensitiveByShared.add(sharedId);
              this.markSensitiveFocus(tab);
            } else if (!tab.dialog && !tab.closed) {
              const afterFocus = await this.call(tab, domInspectFocus, [], undefined, request).catch(() => null);
              if (afterFocus && typeof afterFocus === 'object' && afterFocus.verified === true) {
                if (afterFocus.sensitive === true || afterFocus.opaqueFrame === true) this.markSensitiveFocus(tab);
                else if (afterFocus.connected === true) this.clearSensitiveFocus(tab, { clearSegment: true });
              }
            }
          }
        } else if (action === 'focus') {
          const focusRes = await this.call(tab, domElement, ['focus'], sharedId, request);
          if (focusRes?.sensitive === true || tab.sensitiveByShared.has(sharedId)) {
            tab.sensitiveByShared.add(sharedId);
            this.markSensitiveFocus(tab);
          } else {
            this.clearSensitiveFocus(tab, { clearSegment: true });
          }
        } else if (action === 'set_value') {
          const guardEnabled = isPrivacyCurtainEnabled(this.env);
          if (guardEnabled && tab.sensitiveByShared.has(sharedId)) {
            this.markSensitiveFocus(tab);
            throw createBidiSensitiveBlockError({
              action: 'set_value',
              reason: 'high_risk_credential_field',
              detectionReason: 'outline_sensitive_target',
            });
          }
          // Pre-dispatch read-only sensitivity probe (sends NO value payload over BiDi or trace).
          // Unverified / failed probes stay fail-closed even when privacyCurtainEnabled is off.
          let targetInspect;
          try {
            targetInspect = await this.call(tab, domElement, ['inspect'], sharedId, request);
          } catch (error) {
            if (isBidiPassthroughError(error)) throw error;
            this.markSensitiveFocus(tab);
            throw createBidiSensitiveBlockError({
              action: 'set_value',
              reason: 'sensitive_target_unverified',
              detectionReason: 'target_inspect_failed',
            });
          }
          if (targetInspect === null || targetInspect === undefined) {
            this.markSensitiveFocus(tab);
            throw createBidiSensitiveBlockError({
              action: 'set_value',
              reason: 'sensitive_target_unverified',
              detectionReason: 'target_inspect_empty',
            });
          }
          if (typeof targetInspect === 'object' && targetInspect !== null) {
            if (targetInspect.verified !== true || (guardEnabled && targetInspect.sensitive === true)) {
              if (targetInspect.sensitive === true) tab.sensitiveByShared.add(sharedId);
              this.markSensitiveFocus(tab);
              throw createBidiSensitiveBlockError({
                action: 'set_value',
                reason: targetInspect.verified === true ? 'high_risk_credential_field' : 'sensitive_target_unverified',
                detectionReason: targetInspect.reason || 'sensitive_target_unverified',
              });
            }
            if (targetInspect.hasAutocomplete) settleHints.hasAutocomplete = true;
            if (targetInspect.isCombobox || targetInspect.customCombobox) settleHints.isCombobox = true;
          }

          // W7-BIDI-01: Standard WebDriver BiDi input.setFiles support with assertUpload policy guard.
          if (typeof targetInspect === 'object' && targetInspect.isFileInput === true) {
            if (targetInspect.disabled === true) fail('BROWSER_NOT_EDITABLE', 'disabled');
            if (args.matchBy !== undefined) fail('INVALID_ARGUMENTS', 'matchBy requires a select element');
            const files = String(args.value ?? '').split(/\r?\n|\|/).map(item => item.trim()).filter(Boolean);
            if (!files.length) fail('BROWSER_FILE_NOT_FOUND', 'a file input takes absolute paths of existing files, one per line; not usable: (no path given)');
            if (files.length > 1 && targetInspect.multiple === false) {
              fail('INVALID_ARGUMENTS', 'file input does not accept multiple files');
            }
            const missing = files.filter(file => {
              try { return !path.isAbsolute(file) || !statSync(file).isFile(); }
              catch { return true; }
            });
            if (missing.length) {
              fail('BROWSER_FILE_NOT_FOUND', `a file input takes absolute paths of existing files, one per line; not usable: ${missing.join(', ')}`);
            }
            const uploadCheck = assertUpload(files, {
              env: this.env,
              approved: request?.policyApproved === true,
              grants: request?.approvalGrants,
              browserTab: tab.key,
            });
            const resolvedFiles = Array.isArray(uploadCheck?.browserPaths) && uploadCheck.browserPaths.length === files.length
              ? uploadCheck.browserPaths
              : files;
            const preDoc = await this.readDocumentState(tab, request, 1000).catch(() => null);
            tab.requests?.beginAction();
            try {
              await this.connection.send('input.setFiles', {
                context: tab.context,
                element: { sharedId },
                files: resolvedFiles,
              });
            } catch (error) {
              const msg = String(error?.message ?? '');
              if (/unknown command|unsupported operation/i.test(msg)) {
                throw createBidiUnsupportedError(
                  'Firefox version does not support WebDriver BiDi input.setFiles; upgrade Firefox or use Chromium for file uploads.',
                  { reason: 'bidi_set_files_unsupported', suggestedAction: 'upgrade_firefox_or_use_chromium' },
                );
              }
              throw error;
            }
            this.clearSensitiveFocus(tab, { clearSegment: true });
            const postRead = await this.call(tab, domElement, ['read', { detailed: true, expectedDocId: preDoc?.docInstanceId ?? null }], sharedId, request).catch(() => null);
            const liveDoc = await this.readDocumentState(tab, request, 1000).catch(() => null);
            const uploadedNames = files.map(f => path.basename(f));
            detail.inputMethod = 'BiDi input.setFiles';
            detail.uploadedFiles = uploadedNames;
            const stillConnected = Boolean(postRead && typeof postRead === 'object' ? postRead.stillConnected === true : true);
            const sameDoc = Boolean(
              stillConnected &&
              (!postRead || typeof postRead !== 'object' || postRead.sameDoc !== false) &&
              !(preDoc?.docInstanceId && liveDoc?.docInstanceId && preDoc.docInstanceId !== liveDoc.docInstanceId)
            );
            const observedVal = postRead && typeof postRead === 'object'
              ? (typeof postRead.unclippedValue === 'string' ? postRead.unclippedValue : uploadedNames.join(', '))
              : (typeof postRead === 'string' ? postRead : uploadedNames.join(', '));
            detail.verifyValue = sameDoc ? observedVal : null;
            detail.sameDoc = sameDoc;
            detail.detached = !stillConnected;
            detail.expectValueAuthoritative = Boolean(stillConnected && sameDoc);
            tab._lastExpectValueSnapshot = stillConnected && sameDoc
              ? {
                  ok: true,
                  stillConnected: true,
                  detached: false,
                  sameDoc: true,
                  sensitive: false,
                  expectValueAuthoritative: true,
                  value: observedVal,
                  unclippedValue: observedVal,
                  fullValue: observedVal,
                  mode: 'element',
                  sharedId,
                  url: liveDoc?.url ?? tab.url ?? '',
                  docInstanceId: liveDoc?.docInstanceId ?? preDoc?.docInstanceId ?? null,
                }
              : {
                  ok: false,
                  stillConnected: false,
                  detached: true,
                  sameDoc: false,
                  sensitive: false,
                  expectValueAuthoritative: false,
                  value: null,
                  unclippedValue: null,
                  fullValue: null,
                  mode: 'element',
                  sharedId,
                  url: liveDoc?.url ?? tab.url ?? '',
                  docInstanceId: liveDoc?.docInstanceId ?? null,
                  reason: 'target_detached',
                };
          } else {
            const preDoc = await this.readDocumentState(tab, request, 1000).catch(() => null);
            const allowSensitive = !guardEnabled;
            const input = ['set', args.value, args.matchBy ?? null, { detailed: true, ...(allowSensitive ? { allowSensitive: true } : {}) }];
            tab.requests?.beginAction();
            try {
              let setRes = await this.call(tab, domElement, input, sharedId, request);
              // W7-UI-01: Async portal combobox (AntD / Radix) — wait briefly for listbox mount then click option.
              if (setRes && typeof setRes === 'object' && setRes.needsAsyncComboboxPick === true) {
                await this.settle(tab, 'click', { tier: 'L2', quietMs: 45, maxMs: 240, fastConverge: false }, request);
                const asyncPick = await this.call(tab, domElement, ['pickComboboxOption', String(args.value ?? ''), args.matchBy ?? null, ...(allowSensitive ? [{ allowSensitive: true }] : [])], sharedId, request);
                if (asyncPick && typeof asyncPick === 'object' && asyncPick.ok === true) {
                  setRes = asyncPick;
                } else {
                  const reason = asyncPick?.reason || 'listbox_not_open';
                  if (reason === 'option_ambiguous') fail('BROWSER_OPTION_AMBIGUOUS', 'specify matchBy label or value and a unique option');
                  if (reason === 'option_disabled') fail('BROWSER_OPTION_DISABLED', 'option is disabled');
                  if (reason === 'option_not_found') {
                    const hint = asyncPick?.candidates?.length ? ` (visible options: ${asyncPick.candidates.join(', ')})` : '';
                    fail('BROWSER_OPTION_NOT_FOUND', 'no matching option' + hint);
                  }
                  throw new BrowserActionError(
                    'BROWSER_NOT_EDITABLE',
                    'BROWSER_NOT_EDITABLE: custom combobox did not expose a selectable listbox option; click the trigger and select an option explicitly.',
                    {
                      phase: 'post_dispatch',
                      backend: 'bidi',
                      dispatch: 'sent',
                      outcome: 'unconfirmed',
                      reason: 'custom_picker_requires_click_and_option_select',
                      retryable: false,
                      suggestedAction: 'click_picker_then_select_option',
                    },
                  );
                }
              }

              const liveDoc = await this.readDocumentState(tab, request, 1000).catch(() => null);
              const docSwapped = Boolean(
                (preDoc?.docInstanceId && liveDoc?.docInstanceId && liveDoc.docInstanceId !== preDoc.docInstanceId) ||
                (setRes && typeof setRes === 'object' && setRes.docInstanceId && liveDoc?.docInstanceId && setRes.docInstanceId !== liveDoc.docInstanceId) ||
                (preDoc?.url && liveDoc?.url && liveDoc.url !== preDoc.url)
              );

              if (setRes && typeof setRes === 'object') {
                const detached = setRes.detached === true || setRes.stillConnected === false;
                const sameDoc = !detached && setRes.sameDoc !== false && !docSwapped;
                const sensitive = setRes.sensitive === true || (typeof setRes.value === 'string' && /^\[redacted(?:; length=\d+)?\]/.test(setRes.value));
                const stillConnected = setRes.stillConnected === true && !detached;

                if (detached || !sameDoc) {
                  // Codex R4-01 [P0]: Detached or swapped node MUST NEVER be treated as authoritative!
                  detail.detached = true;
                  detail.sameDoc = false;
                  detail.expectValueAuthoritative = false;
                  detail.verifyValue = null;
                  tab._lastExpectValueSnapshot = {
                    ok: false,
                    stillConnected: false,
                    detached: true,
                    sameDoc: false,
                    sensitive: false,
                    expectValueAuthoritative: false,
                    value: null,
                    unclippedValue: null,
                    fullValue: null,
                    mode: 'element',
                    sharedId,
                    url: liveDoc?.url ?? tab.url ?? '',
                    docInstanceId: liveDoc?.docInstanceId ?? preDoc?.docInstanceId ?? null,
                    reason: 'target_detached',
                  };
                } else if (sensitive) {
                  tab.sensitiveByShared.add(sharedId);
                  this.markSensitiveFocus(tab);
                  detail.sensitive = true;
                  detail.detached = false;
                  detail.sameDoc = sameDoc;
                  detail.expectValueAuthoritative = false;
                  detail.verifyValue = null;
                  tab._lastExpectValueSnapshot = {
                    ok: false,
                    stillConnected,
                    detached: false,
                    sameDoc,
                    sensitive: true,
                    expectValueAuthoritative: false,
                    value: null,
                    unclippedValue: null,
                    fullValue: null,
                    mode: 'element',
                    sharedId,
                    url: liveDoc?.url ?? tab.url ?? '',
                    docInstanceId: liveDoc?.docInstanceId ?? null,
                    reason: 'sensitive',
                  };
                } else if (stillConnected && sameDoc && setRes.ok === true) {
                  const unclipped = typeof setRes.unclippedValue === 'string'
                    ? setRes.unclippedValue
                    : String(setRes.value ?? '');
                  detail.verifyValue = unclipped;
                  detail.detached = false;
                  detail.sameDoc = true;
                  detail.expectValueAuthoritative = true;
                  tab._lastExpectValueSnapshot = {
                    ok: true,
                    stillConnected: true,
                    detached: false,
                    sameDoc: true,
                    sensitive: false,
                    expectValueAuthoritative: true,
                    value: unclipped,
                    unclippedValue: unclipped,
                    fullValue: unclipped,
                    mode: 'element',
                    sharedId,
                    url: liveDoc?.url ?? tab.url ?? '',
                    docInstanceId: liveDoc?.docInstanceId ?? setRes.docInstanceId ?? null,
                  };
                } else {
                  detail.detached = Boolean(detached);
                  detail.sameDoc = Boolean(sameDoc);
                  detail.expectValueAuthoritative = false;
                  detail.verifyValue = null;
                  tab._lastExpectValueSnapshot = {
                    ok: false,
                    stillConnected,
                    detached: Boolean(detached),
                    sameDoc: Boolean(sameDoc),
                    sensitive: false,
                    expectValueAuthoritative: false,
                    value: null,
                    unclippedValue: null,
                    fullValue: null,
                    mode: 'element',
                    sharedId,
                    url: liveDoc?.url ?? tab.url ?? '',
                    docInstanceId: liveDoc?.docInstanceId ?? null,
                  };
                }
                if (typeof setRes.inputMethod === 'string' && setRes.inputMethod) {
                  detail.inputMethod = setRes.inputMethod;
                }
              } else {
                // Backward-compatible fallback for offline stub mocks returning a plain string.
                const strVal = String(setRes ?? '');
                const isRedacted = /^\[redacted(?:; length=\d+)?\]/.test(strVal);
                if (isRedacted) {
                  tab.sensitiveByShared.add(sharedId);
                  detail.verifyValue = null;
                  detail.sensitive = true;
                  detail.expectValueAuthoritative = false;
                  tab._lastExpectValueSnapshot = {
                    ok: false,
                    stillConnected: true,
                    detached: false,
                    sameDoc: !docSwapped,
                    sensitive: true,
                    expectValueAuthoritative: false,
                    value: null,
                    unclippedValue: null,
                    fullValue: null,
                    mode: 'element',
                    sharedId,
                    url: liveDoc?.url ?? tab.url ?? '',
                    docInstanceId: liveDoc?.docInstanceId ?? null,
                  };
                } else if (docSwapped) {
                  detail.verifyValue = null;
                  detail.detached = true;
                  detail.sameDoc = false;
                  detail.expectValueAuthoritative = false;
                  tab._lastExpectValueSnapshot = {
                    ok: false,
                    stillConnected: false,
                    detached: true,
                    sameDoc: false,
                    sensitive: false,
                    expectValueAuthoritative: false,
                    value: null,
                    unclippedValue: null,
                    fullValue: null,
                    mode: 'element',
                    sharedId,
                    url: liveDoc?.url ?? tab.url ?? '',
                    docInstanceId: liveDoc?.docInstanceId ?? null,
                    reason: 'document_changed',
                  };
                } else {
                  detail.verifyValue = strVal;
                  detail.detached = false;
                  detail.sameDoc = true;
                  detail.expectValueAuthoritative = true;
                  tab._lastExpectValueSnapshot = {
                    ok: true,
                    stillConnected: true,
                    detached: false,
                    sameDoc: true,
                    sensitive: false,
                    expectValueAuthoritative: true,
                    value: strVal,
                    unclippedValue: strVal,
                    fullValue: strVal,
                    mode: 'element',
                    sharedId,
                    url: liveDoc?.url ?? tab.url ?? '',
                    docInstanceId: liveDoc?.docInstanceId ?? null,
                  };
                }
              }
            } catch (error) {
              const msg = String(error?.message ?? '');
              const sensMatch = /HIGH_RISK_CLASS_A:\s*([a-z0-9_]+)?/i.exec(msg);
              if (sensMatch) {
                tab.sensitiveByShared.add(sharedId);
                this.markSensitiveFocus(tab);
                const detReason = sensMatch[1] || 'high_risk_credential_field';
                throw createBidiSensitiveBlockError({
                  action: 'set_value',
                  reason: detReason === 'sensitive_target_unverified' ? 'sensitive_target_unverified' : 'high_risk_credential_field',
                  detectionReason: detReason,
                });
              }
              throw error;
            }
            if (!detail.sensitive) this.clearSensitiveFocus(tab, { clearSegment: true });
            detail.inputMethod ??= 'DOM setter and synthetic events';
          }
        } else if (action === 'type_text') {
          if (typeof args.text !== 'string') fail('INVALID_ARGUMENTS', 'text must be a string');
          if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\uE000-\uF8FF]/u.test(args.text)) fail('INVALID_ARGUMENTS', 'text contains control or WebDriver reserved Private Use Area characters');
          const focusedInfo = await this.assertSafeFocusedInput(tab, 'type_text', request);
          const preDoc = await this.readDocumentState(tab, request, 1000).catch(() => null);
          // Single-line <input> fields implicitly submit their owning form if a newline is dispatched as Enter.
          // Mirror Chrome's paste/insertText behavior by collapsing CRLF/LF/CR to a space on <input>,
          // while preserving newlines in <textarea>/contenteditable and explicit keypress(['Enter']).
          const isSingleLineInput = String(focusedInfo.tag ?? '').toLowerCase() === 'input';
          const normalizedText = args.text.replace(/\r\n?|\n/g, isSingleLineInput ? ' ' : '\n');
          tab.requests?.beginAction();
          let typedViaPaste = false;
          // W7-RT-04: On multiline contenteditable typing, try zero-clipboard synthetic paste first to avoid chat Enter-submit.
          if (normalizedText.includes('\n') && focusedInfo.isContentEditable && focusedInfo.node?.sharedId) {
            const allowSensitive = !isPrivacyCurtainEnabled(this.env);
            const pasted = await this.call(tab, domElement, ['pastePlainText', normalizedText, null, ...(allowSensitive ? [{ allowSensitive: true }] : [])], focusedInfo.node.sharedId, request).catch(() => null);
            if (pasted?.consumed === true) typedViaPaste = true;
          }
          if (!typedViaPaste) {
            const useShiftEnter = Boolean(focusedInfo.isContentEditable && focusedInfo.ariaMultiline !== 'true');
            const chars = Array.from(normalizedText);
            const buildKeyActions = slice => {
              const out = [];
              for (const ch of slice) {
                if (ch === '\n') {
                  if (useShiftEnter) {
                    out.push(
                      { type: 'keyDown', value: MODIFIERS.shift },
                      { type: 'keyDown', value: SPECIAL_KEYS.enter },
                      { type: 'keyUp', value: SPECIAL_KEYS.enter },
                      { type: 'keyUp', value: MODIFIERS.shift },
                    );
                  } else {
                    out.push({ type: 'keyDown', value: SPECIAL_KEYS.enter }, { type: 'keyUp', value: SPECIAL_KEYS.enter });
                  }
                } else {
                  out.push({ type: 'keyDown', value: ch }, { type: 'keyUp', value: ch });
                }
              }
              return out;
            };
            const lockSharedId = focusedInfo.node?.sharedId ?? null;
            if (chars.length <= 1 || !lockSharedId) {
              const actions = buildKeyActions(chars);
              if (actions.length) await this.perform(tab, [{ type: 'key', id: 'dsh-keyboard', actions }]);
            } else {
              // Guard against auto-advancing / focus-shifting forms (OTP, SKU, validation jump):
              // always check focus after every character (using the ~260-byte raw IS_FOCUSED_FAST_DECL
              // instead of serializing the full domElement bundle) so no length boundary ever spills
              // remaining keystrokes into a neighboring field.
              for (let idx = 0; idx < chars.length; idx++) {
                check(request);
                const actions = buildKeyActions([chars[idx]]);
                if (actions.length) await this.perform(tab, [{ type: 'key', id: 'dsh-keyboard', actions }]);
                if (idx + 1 >= chars.length) break;
                check(request);
                if (tab.dialog || tab.closed) {
                  detail.focusShiftedDuringType = true;
                  break;
                }
                const stillFocused = await this.isNodeStillFocused(
                  tab,
                  lockSharedId,
                  preDoc?.docInstanceId ?? null,
                ).catch(() => false);
                check(request);
                if (!stillFocused) {
                  detail.focusShiftedDuringType = true;
                  break;
                }
              }
            }
          }
          this.clearSensitiveFocus(tab, { clearSegment: true });
          if (!tab.dialog && focusedInfo.node?.sharedId) {
            const typedSharedId = focusedInfo.node.sharedId;
            const readRes = await this.call(tab, domElement, ['read', { detailed: true, expectedDocId: preDoc?.docInstanceId ?? null }], typedSharedId, request).catch(() => null);
            const liveDoc = await this.readDocumentState(tab, request, 1000).catch(() => null);
            const docSwapped = Boolean(
              (preDoc?.docInstanceId && liveDoc?.docInstanceId && liveDoc.docInstanceId !== preDoc.docInstanceId) ||
              (preDoc?.url && liveDoc?.url && liveDoc.url !== preDoc.url)
            );
            if (readRes && typeof readRes === 'object') {
              const detached = readRes.detached === true || readRes.stillConnected === false;
              const sameDoc = !detached && readRes.sameDoc !== false && !docSwapped;
              const sensitive = readRes.sensitive === true;
              const stillConnected = readRes.stillConnected === true && !detached;
              if (detached || !sameDoc) {
                detail.detached = true;
                detail.sameDoc = false;
                detail.expectValueAuthoritative = false;
                detail.verifyValue = null;
                tab._lastExpectValueSnapshot = {
                  ok: false,
                  stillConnected: false,
                  detached: true,
                  sameDoc: false,
                  sensitive: false,
                  expectValueAuthoritative: false,
                  value: null,
                  unclippedValue: null,
                  fullValue: null,
                  mode: 'element',
                  sharedId: typedSharedId,
                  url: liveDoc?.url ?? tab.url ?? '',
                  docInstanceId: liveDoc?.docInstanceId ?? null,
                  reason: 'target_detached',
                };
              } else if (sensitive) {
                tab.sensitiveByShared.add(typedSharedId);
                this.markSensitiveFocus(tab);
                detail.sensitive = true;
                detail.expectValueAuthoritative = false;
                detail.verifyValue = null;
                tab._lastExpectValueSnapshot = {
                  ok: false,
                  stillConnected,
                  detached: false,
                  sameDoc,
                  sensitive: true,
                  expectValueAuthoritative: false,
                  value: null,
                  unclippedValue: null,
                  fullValue: null,
                  mode: 'element',
                  sharedId: typedSharedId,
                  url: liveDoc?.url ?? tab.url ?? '',
                  docInstanceId: liveDoc?.docInstanceId ?? null,
                  reason: 'sensitive',
                };
              } else if (stillConnected && sameDoc && readRes.ok === true) {
                const unclipped = typeof readRes.unclippedValue === 'string' ? readRes.unclippedValue : String(readRes.value ?? '');
                detail.verifyValue = unclipped;
                detail.detached = false;
                detail.sameDoc = true;
                detail.expectValueAuthoritative = true;
                tab._lastExpectValueSnapshot = {
                  ok: true,
                  stillConnected: true,
                  detached: false,
                  sameDoc: true,
                  sensitive: false,
                  expectValueAuthoritative: true,
                  value: unclipped,
                  unclippedValue: unclipped,
                  fullValue: unclipped,
                  mode: 'element',
                  sharedId: typedSharedId,
                  url: liveDoc?.url ?? tab.url ?? '',
                  docInstanceId: liveDoc?.docInstanceId ?? readRes.docInstanceId ?? null,
                };
              }
            } else if (typeof readRes === 'string') {
              const isRedacted = /^\[redacted(?:; length=\d+)?\]/.test(readRes);
              if (isRedacted) {
                tab.sensitiveByShared.add(typedSharedId);
                detail.verifyValue = null;
                detail.sensitive = true;
                detail.expectValueAuthoritative = false;
                tab._lastExpectValueSnapshot = {
                  ok: false,
                  stillConnected: true,
                  detached: false,
                  sameDoc: !docSwapped,
                  sensitive: true,
                  expectValueAuthoritative: false,
                  value: null,
                  unclippedValue: null,
                  fullValue: null,
                  mode: 'element',
                  sharedId: typedSharedId,
                  url: liveDoc?.url ?? tab.url ?? '',
                  docInstanceId: liveDoc?.docInstanceId ?? null,
                };
              } else if (!docSwapped) {
                detail.verifyValue = readRes;
                detail.detached = false;
                detail.sameDoc = true;
                detail.expectValueAuthoritative = true;
                tab._lastExpectValueSnapshot = {
                  ok: true,
                  stillConnected: true,
                  detached: false,
                  sameDoc: true,
                  sensitive: false,
                  expectValueAuthoritative: true,
                  value: readRes,
                  unclippedValue: readRes,
                  fullValue: readRes,
                  mode: 'element',
                  sharedId: typedSharedId,
                  url: liveDoc?.url ?? tab.url ?? '',
                  docInstanceId: liveDoc?.docInstanceId ?? null,
                };
              } else {
                detail.verifyValue = null;
                detail.detached = true;
                detail.sameDoc = false;
                detail.expectValueAuthoritative = false;
                tab._lastExpectValueSnapshot = {
                  ok: false,
                  stillConnected: false,
                  detached: true,
                  sameDoc: false,
                  sensitive: false,
                  expectValueAuthoritative: false,
                  value: null,
                  unclippedValue: null,
                  fullValue: null,
                  mode: 'element',
                  sharedId: typedSharedId,
                  url: liveDoc?.url ?? tab.url ?? '',
                  docInstanceId: liveDoc?.docInstanceId ?? null,
                  reason: 'document_changed',
                };
              }
            }
          }
        } else if (action === 'keypress') {
          if ((args.holdMs ?? 0) > 0 || (Array.isArray(args.thenKeys) && args.thenKeys.length > 0)) {
            this.assertBatchActionSupported(action, args);
          }
          const builtActions = keyActions(args.keys);
          if (!isEscapeOnlyKeys(args.keys)) {
            await this.assertSafeFocusedInput(tab, 'keypress', request, { keys: args.keys });
          }
          tab.requests?.beginAction();
          await this.perform(tab, [{ type: 'key', id: 'dsh-keyboard', actions: builtActions }]);
        } else if (action === 'scroll') {
          const dx = args.deltaX ?? 0, dy = args.deltaY ?? 480;
          if (![dx, dy].every(Number.isFinite)) fail('INVALID_ARGUMENTS', 'scroll deltas must be finite');
          tab.requests?.beginAction();
          let scrollRes;
          if (sharedId) {
            scrollRes = await this.call(tab, domElement, ['scroll', [dx, dy]], sharedId, request);
            detail.elementScroll = scrollRes;
          } else {
            scrollRes = await this.call(tab, scrollPageBy, [dx, dy], undefined, request);
            detail.pageScroll = scrollRes;
          }
          if (scrollRes && typeof scrollRes === 'object') {
            if (scrollRes.atTop !== undefined) detail.atTop = Boolean(scrollRes.atTop);
            if (scrollRes.atBottom !== undefined) detail.atBottom = Boolean(scrollRes.atBottom);
            if (Number.isFinite(Number(scrollRes.remainingY))) detail.remainingY = Math.max(0, Math.round(Number(scrollRes.remainingY)));
          }
          detail.inputMethod = 'DOM scrollBy';
        } else {
          throw createBidiUnsupportedError(`${action} is not supported in Firefox BiDi tabs`, { reason: `${action}_unsupported` });
        }
      });
      if (loaded === 'slow' && !tab.dialog) return { meta: attachCompatPreActionMeta({ ok: true, channel: 'browser', backend: 'bidi', action, tab: this.describe(tab), ...detail, ...this.slowNavigation(tab) }) };
      if (tab.dialog) {
        const dr = this.dialogResult(tab, action, detail);
        attachCompatPreActionMeta(dr.meta);
        return dr;
      }
      check(request);
      // Bounded DOM Mutation + network/rAF settle (replaces hardcoded delay(80)).
      let settleRes = null;
      if (!request?.batchSuppressObservation) {
        settleRes = await this.settle(tab, action, settleHints, request);
      }
      if (settleRes?.transientNotices?.length) {
        detail.transientNotices = settleRes.transientNotices;
      }
      // If a navigation or document swap occurred during settle, invalidate any pre-settle expect snapshot!
      if (
        tab._lastExpectValueSnapshot &&
        ((tab.navSeq ?? 0) !== navSeqBeforeAction || (docInstanceBeforeAction && tab.docInstanceId && tab.docInstanceId !== docInstanceBeforeAction))
      ) {
        detail.detached = true;
        detail.sameDoc = false;
        detail.expectValueAuthoritative = false;
        detail.verifyValue = null;
        tab._lastExpectValueSnapshot = {
          ...tab._lastExpectValueSnapshot,
          ok: false,
          stillConnected: false,
          detached: true,
          sameDoc: false,
          expectValueAuthoritative: false,
          value: null,
          unclippedValue: null,
          fullValue: null,
          reason: 'document_changed',
        };
      }
    }
    if (tab.dialog) {
      const dr = this.dialogResult(tab, action, detail);
      attachCompatPreActionMeta(dr.meta);
      return dr;
    }
    check(request);
    if (opener && !request?.batchSuppressObservation) {
      await this.settle(tab, 'navigate', { tier: 'L2', isAddress: true }, request);
    }
    if (tab.dialog) {
      const dr = this.dialogResult(tab, action, detail);
      attachCompatPreActionMeta(dr.meta);
      return dr;
    }
    const expectValueSnapshot = tab._lastExpectValueSnapshot ?? null;
    tab._lastExpectValueSnapshot = null;
    const isDetachedOutcome = detail.detached === true || detail.sameDoc === false || expectValueSnapshot?.detached === true || expectValueSnapshot?.sameDoc === false;
    if (request?.batchSuppressObservation) {
      await this.checkLocation(tab, request);
      if (detail.opened) detail.opened = this.describe(tab);
      const downgraded = ['bidi_iframes_skipped', ...(action === 'set_value' && detail.inputMethod ? ['dom_setter_input'] : [])];
      const v7 = buildMetaV7({
        backend: 'bidi',
        dispatch: 'sent',
        outcome: 'unconfirmed',
        ...(isDetachedOutcome ? { reason: 'target_detached', recovery: { retryable: false, suggestedAction: 'read_only_recheck' } } : {}),
        coverage: buildCoverageMeta({ scope: 'full', totalLines: 0, keptLines: 0, omitted: ['bidi_iframes_skipped'] }),
        downgraded,
      });
      const reportedDownloads = Array.isArray(tab.downloads) && tab.downloads.length > 0 ? this.reportDownloads(tab) : null;
      return {
        meta: attachCompatPreActionMeta({
          ok: true,
          channel: 'browser',
          backend: 'bidi',
          action,
          tab: this.describe(tab),
          verification: 'sent',
          ...(reportedDownloads && reportedDownloads.length > 0 ? { downloads: reportedDownloads } : {}),
          ...detail,
          v7,
        }),
        ...(expectValueSnapshot ? { _expectValueSnapshot: expectValueSnapshot } : {}),
      };
    }
    const rawObserveAfter = typeof args.observeAfter === 'string' ? args.observeAfter.trim().toLowerCase() : '';
    const observeAfterMode = ['none', 'delta', 'outline'].includes(rawObserveAfter) ? rawObserveAfter : '';
    if (observeAfterMode === 'none') {
      await this.checkLocation(tab, request).catch(() => {});
      if (detail.opened) detail.opened = this.describe(tab);
      const downgraded = ['bidi_iframes_skipped', ...(action === 'set_value' && detail.inputMethod ? ['dom_setter_input'] : [])];
      const v7 = buildMetaV7({
        backend: 'bidi',
        dispatch: 'sent',
        outcome: 'unconfirmed',
        ...(isDetachedOutcome ? { reason: 'target_detached', recovery: { retryable: false, suggestedAction: 'read_only_recheck' } } : {}),
        coverage: buildCoverageMeta({ scope: 'full', totalLines: 0, keptLines: 0, omitted: ['bidi_iframes_skipped'] }),
        downgraded,
      });
      const reportedDownloads = Array.isArray(tab.downloads) && tab.downloads.length > 0 ? this.reportDownloads(tab) : null;
      return {
        meta: attachCompatPreActionMeta({
          ok: true,
          channel: 'browser',
          backend: 'bidi',
          action,
          tab: this.describe(tab),
          ...(reportedDownloads && reportedDownloads.length > 0 ? { downloads: reportedDownloads } : {}),
          ...detail,
          observeAfter: 'none',
          postOutlineSkipped: true,
          verification: 'sent',
          v7,
        }),
        ...(expectValueSnapshot ? { _expectValueSnapshot: expectValueSnapshot } : {}),
      };
    }
    const outline = await this.outline(tab, 500, request);
    if (tab.dialog) {
      const dr = this.dialogResult(tab, action, detail);
      attachCompatPreActionMeta(dr.meta);
      return dr;
    }
    if (detail.opened) detail.opened = this.describe(tab);
    if (isDetachedOutcome && !detail.v7) {
      const detFrameCoverage = outline.frameCoverage ?? tab.frameCoverage ?? null;
      const detUnread = Boolean(detFrameCoverage && detFrameCoverage.unread > 0);
      detail.v7 = buildMetaV7({
        backend: 'bidi',
        dispatch: 'sent',
        outcome: 'unconfirmed',
        reason: 'target_detached',
        recovery: { retryable: false, suggestedAction: 'read_only_recheck' },
        coverage: buildCoverageMeta({
          scope: 'full',
          totalLines: outline.rows?.length ?? outline.lines.length,
          keptLines: outline.lines.length,
          truncated: Boolean(outline.truncated),
          omitted: detUnread ? ['bidi_iframes_skipped'] : [],
          ...(detFrameCoverage ? { frames: detFrameCoverage } : {}),
        }),
        downgraded: detUnread ? ['bidi_iframes_skipped', 'dom_outline_heuristic'] : ['dom_outline_heuristic'],
      });
    }
    if (observeAfterMode === 'outline' || observeAfterMode === 'delta') {
      detail.observeAfter = observeAfterMode;
    }
    const forceFullOutline = observeAfterMode === 'outline' ? true : (observeAfterMode === 'delta' ? false : Boolean(opener));
    const pageRes = this.page(tab, action, outline, { verification: 'sent', verificationNote: 'Inspect resulting page state; DOM outline is heuristic.', ...detail }, forceFullOutline);
    attachCompatPreActionMeta(pageRes.meta);
    if (expectValueSnapshot) pageRes._expectValueSnapshot = expectValueSnapshot;
    return pageRes;
  }
  async perform(tab, actions, contextId = null) {
    const targetContext = contextId || tab.context;
    try { await this.connection.send('input.performActions', { context: targetContext, actions }); }
    catch (error) { throw normalizeBidiRpcError(error); }
    finally { await this.connection.send('input.releaseActions', { context: targetContext }, 3000).catch(() => {}); }
  }
  dialogResult(tab, action, detail = {}) {
    return {
      meta: {
        ok: true,
        channel: 'browser',
        backend: 'bidi',
        action,
        tab: this.describe(tab),
        dialog: tab.dialog,
        verification: 'sent',
        ...detail,
        v7: buildMetaV7({ backend: 'bidi', dispatch: 'sent', outcome: 'unconfirmed', reason: 'dialog_opened' }),
      },
    };
  }
  async handleDialog(tab, action, args, request) {
    check(request);
    if (action === 'keypress' && Array.isArray(args?.thenKeys) && args.thenKeys.length > 0) {
      this.assertBatchActionSupported(action, args);
    }
    const dialog = tab.dialog;
    if (action === 'type_text' && dialog?.type === 'prompt') {
      dialog.text = args.text;
      return this.dialogResult(tab, action);
    }
    const key = args.keys?.length === 1 ? String(args.keys[0]).toLowerCase() : '';
    if (action !== 'keypress' || !['enter', 'escape', 'esc'].includes(key)) {
      fail('BROWSER_DIALOG_OPEN', 'use keypress Enter/Escape; type_text sets a prompt response');
    }
    const accept = key === 'enter';
    const userText = dialog.text ?? dialog.defaultValue;
    const handledSeq = dialog.seq;
    const dialogType = dialog.type;
    const targetContext = dialog.context ?? tab.context;
    await this.connection.send('browsingContext.handleUserPrompt', {
      context: targetContext,
      accept,
      ...(accept && userText !== undefined && dialogType === 'prompt' ? { userText } : {}),
    });
    if (tab.dialog && tab.dialog.seq === handledSeq) {
      tab.dialog = null;
    }
    const handledDetail = { handledDialog: accept ? 'accepted' : 'dismissed' };
    const closedResult = () => ({
      meta: {
        ok: true,
        channel: 'browser',
        backend: 'bidi',
        action,
        tab: this.describe(tab),
        closed: true,
        ...handledDetail,
        v7: buildMetaV7({ backend: 'bidi', dispatch: 'sent', outcome: 'confirmed' }),
      },
    });
    if (tab.closed) return closedResult();
    if (tab.dialog) return this.dialogResult(tab, action, handledDetail);
    await this.settle(tab, 'keypress', { tier: 'L2', keys: args.keys }, request);
    if (tab.closed) return closedResult();
    if (tab.dialog) return this.dialogResult(tab, action, handledDetail);
    const outlined = await this.outline(tab, 500, request);
    if (tab.closed) return closedResult();
    if (tab.dialog) return this.dialogResult(tab, action, handledDetail);
    return this.page(tab, action, outlined, handledDetail);
  }
  async find(tab, args, request) {
    if (typeof args.query !== 'string' || !args.query.trim()) fail('INVALID_ARGUMENTS', 'find requires query');
    const outline = await this.outline(tab, 10000, request), query = args.query.toLowerCase();
    if (tab.dialog) return this.dialogResult(tab, 'find');
    const aliases = { edit: 'textbox', text: 'text', combobox: 'combobox', checkbox: 'checkbox', hyperlink: 'link' };
    const role = args.controlType ? (aliases[args.controlType.toLowerCase()] ?? args.controlType.toLowerCase()) : null;
    const results = outline.rows.filter(row => (!role || role === row.role) && `${row.name} ${row.value}`.toLowerCase().includes(query)).slice(0, args.maxResults ?? 50);
    const frameCoverage = outline.frameCoverage ?? tab.frameCoverage ?? null;
    const hasUnread = Boolean(frameCoverage && frameCoverage.unread > 0);
    const coverage = buildCoverageMeta({
      scope: 'full',
      totalLines: outline.rows?.length ?? 0,
      keptLines: outline.lines?.length ?? 0,
      truncated: Boolean(outline.truncated),
      omitted: hasUnread ? ['bidi_iframes_skipped'] : [],
      ...(frameCoverage ? { frames: frameCoverage } : {}),
    });
    const v7 = buildMetaV7({
      backend: 'bidi',
      dispatch: 'not_sent',
      outcome: 'confirmed',
      coverage,
      downgraded: hasUnread ? ['bidi_iframes_skipped', 'dom_outline_heuristic'] : ['dom_outline_heuristic'],
    });
    attachSecurityV7(v7, outline.sanitizedInvisibleCount, outline.sanitizedInvisibleCategories, outline.axLabelDivergences);
    return {
      meta: {
        ok: true,
        channel: 'browser',
        backend: 'bidi',
        action: 'find',
        count: results.length,
        results,
        truncated: outline.truncated,
        ...(frameCoverage ? { frameCoverage } : {}),
        ...(outline.pdfViewer?.detected ? { isPdf: true, contentType: 'application/pdf', pdfViewer: outline.pdfViewer } : {}),
        v7,
      },
      text: results.map(row => `[${row.id}] ${row.role} ${JSON.stringify(row.name)}`).join('\n'),
    };
  }
  async waitFor(tab, args, request) {
    const cond = String(args.condition ?? '').trim().toLowerCase();
    if (!['text', 'element', 'url'].includes(cond)) {
      fail('INVALID_ARGUMENTS', 'wait_for condition must be text, element, or url');
    }
    const start = Date.now(), timeoutMs = args.timeoutMs ?? 5000, intervalMs = args.intervalMs ?? 100, appear = args.appear ?? true;
    if (cond === 'url') {
      const urlNeedle = String(args.query ?? args.url ?? '').trim();
      const urlMatches = curUrl => {
        if (!urlNeedle) return Boolean(curUrl);
        return String(curUrl || '').toLowerCase().includes(urlNeedle.toLowerCase());
      };
      for (;;) {
        check(request);
        if (tab.dialog) fail('BROWSER_DIALOG_OPEN', 'handle prompt before waiting');
        if (tab.closed) fail('BROWSER_TAB_CLOSED', 'The page closed while waiting.');
        let liveUrl = String(tab.url ?? '');
        if (this.connection && !this.connection.closed && typeof this.connection.send === 'function') {
          const liveState = await this.readDocumentState(tab, request, 400).catch(() => null);
          if (liveState?.url) liveUrl = liveState.url;
        }
        if (tab.dialog) fail('BROWSER_DIALOG_OPEN', 'handle prompt before waiting');
        if (tab.closed) fail('BROWSER_TAB_CLOSED', 'The page closed while waiting.');
        const matched = urlMatches(liveUrl);
        const safeUrl = redactSensitiveUrlSecrets(liveUrl);
        const safeTab = { ...this.describe(tab), url: safeUrl };
        // Codex R15: NEVER echo raw args.query on url wait_for (may contain OAuth code / secret token).
        if (matched === appear) {
          return {
            meta: {
              ok: true,
              channel: 'browser',
              backend: 'bidi',
              action: 'wait_for',
              tab: safeTab,
              condition: 'url',
              appear,
              url: safeUrl,
              verification: 'observed',
              elapsedMs: Date.now() - start,
            },
          };
        }
        if (Date.now() - start >= timeoutMs) {
          return {
            meta: {
              ok: false,
              channel: 'browser',
              backend: 'bidi',
              action: 'wait_for',
              tab: safeTab,
              condition: 'url',
              appear,
              url: safeUrl,
              verification: 'timeout',
              elapsedMs: Date.now() - start,
            },
          };
        }
        await this.untilPrompt(tab, () => delay(Math.max(10, intervalMs)));
      }
    }
    if (!args.query?.trim()) fail('INVALID_ARGUMENTS', 'wait_for requires query');
    for (;;) {
      check(request); if (tab.dialog) fail('BROWSER_DIALOG_OPEN', 'handle prompt before waiting');
      const result = await this.find(tab, { ...args, maxResults: 1 }, request);
      if (tab.dialog) fail('BROWSER_DIALOG_OPEN', 'handle prompt before waiting');
      const found = result.meta.count > 0;
      if (found === appear) return { meta: { ok: true, channel: 'browser', action: 'wait_for', verification: 'observed', elapsedMs: Date.now() - start } };
      if (Date.now() - start >= timeoutMs) return { meta: { ok: false, channel: 'browser', action: 'wait_for', verification: 'timeout', elapsedMs: Date.now() - start } };
      await this.untilPrompt(tab, () => delay(Math.max(10, intervalMs)));
    }
  }
  async screenshot(tab, maxWidth = 1600, request, options = {}) {
    check(request);
    await this.checkLocation(tab, request);
    if (tab.dialog) fail('BROWSER_DIALOG_OPEN', `a JavaScript ${tab.dialog.type} is open; answer or dismiss it before taking a screenshot`);
    const effectiveMaxWidth = options?.maxWidth !== undefined ? options.maxWidth : maxWidth;
    const fullPage = options?.fullPage === true;
    const rawClip = options?.clip && typeof options.clip === 'object' ? options.clip : null;
    const explicitClip = rawClip && [rawClip.x, rawClip.y, rawClip.width, rawClip.height].every(Number.isFinite) && rawClip.width > 0 && rawClip.height > 0
      ? { x: Math.round(rawClip.x), y: Math.round(rawClip.y), width: Math.max(1, Math.round(rawClip.width)), height: Math.max(1, Math.round(rawClip.height)) }
      : null;
    const requestedElementId = typeof options?.elementId === 'string' && options.elementId.trim() ? options.elementId.trim() : '';
    let targetSharedId = options?.sharedId ?? null;
    if (requestedElementId && !targetSharedId) {
      const em = /^(?:web:)?(t[0-9a-z]+):(\d+)$/.exec(requestedElementId);
      if (!em || em[1] !== tab.key) {
        fail('INVALID_ARGUMENTS', `elementId '${requestedElementId}' does not belong to tab ${tab.key}`);
      }
      targetSharedId = tab.ids.get(Number(em[2]));
      if (!targetSharedId) fail('BROWSER_ELEMENT_STALE', 'element is no longer in this document; read the page again');
    }
    if (fullPage && explicitClip) fail('INVALID_ARGUMENTS', 'fullPage screenshot cannot be combined with clip');
    if (fullPage && targetSharedId) fail('INVALID_ARGUMENTS', 'fullPage screenshot cannot be combined with elementId');
    if (explicitClip && targetSharedId) fail('INVALID_ARGUMENTS', 'screenshot cannot combine elementId with clip');
    if (targetSharedId && typeof options?.gridCell === 'string' && options.gridCell.trim()) {
      fail('INVALID_ARGUMENTS', 'elementId cannot be combined with gridCell');
    }
    let elementPadding;
    if (targetSharedId) {
      if (options?.padding === undefined || options?.padding === null) {
        elementPadding = 16;
      } else {
        const rawPad = Number(options.padding);
        if (!Number.isFinite(rawPad) || rawPad < 0) {
          fail('INVALID_ARGUMENTS', 'screenshot padding must be a finite number between 0 and 80');
        }
        elementPadding = Math.min(80, Math.round(rawPad));
      }
    }
    let validClip = explicitClip;
    if (targetSharedId) {
      const rectRes = await this.untilPrompt(tab, () => this.call(tab, domElement, ['clipRect'], targetSharedId, request, 3000));
      if (!rectRes || tab.dialog) {
        fail('BROWSER_DIALOG_OPEN', `a JavaScript ${tab.dialog?.type || 'dialog'} opened during screenshot`);
      }
      const b = rectRes?.bounds && typeof rectRes.bounds === 'object' ? rectRes.bounds : null;
      if (rectRes.visible === false || !b || ![b.x, b.y, b.width, b.height].every(Number.isFinite) || b.width < 1 || b.height < 1) {
        throw new BrowserActionError(
          BROWSER_ERROR_CODES.ELEMENT_NOT_VISIBLE,
          'Target element has no visible bounding box for screenshot.',
          {
            phase: 'pre_dispatch',
            backend: 'bidi',
            dispatch: 'not_sent',
            outcome: 'rejected',
            reason: 'element_not_visible',
            retryable: true,
          },
        );
      }
      const vw = Number.isFinite(Number(rectRes.viewportWidth)) && Number(rectRes.viewportWidth) > 0 ? Number(rectRes.viewportWidth) : 0;
      const vh = Number.isFinite(Number(rectRes.viewportHeight)) && Number(rectRes.viewportHeight) > 0 ? Number(rectRes.viewportHeight) : 0;
      let x0 = Math.floor(b.x - elementPadding);
      let y0 = Math.floor(b.y - elementPadding);
      let x1 = Math.ceil(b.x + b.width + elementPadding);
      let y1 = Math.ceil(b.y + b.height + elementPadding);
      if (vw > 0) {
        x0 = Math.max(0, Math.min(vw - 1, x0));
        x1 = Math.max(x0 + 1, Math.min(vw, x1));
      } else {
        x0 = Math.max(0, x0);
        x1 = Math.max(x0 + 1, x1);
      }
      if (vh > 0) {
        y0 = Math.max(0, Math.min(vh - 1, y0));
        y1 = Math.max(y0 + 1, Math.min(vh, y1));
      } else {
        y0 = Math.max(0, y0);
        y1 = Math.max(y0 + 1, y1);
      }
      validClip = { x: x0, y: y0, width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0) };
    }
    const requestedZoom = Number.isFinite(Number(options?.zoom)) ? Math.min(4, Math.max(1, Number(options.zoom))) : 1;
    const zoom = fullPage ? 1 : requestedZoom;
    const rawGrid = options?.grid == null ? '' : String(options.grid).trim().toLowerCase();
    const wantOverlay = Boolean(
      (options?.annotate && options.annotate !== 'none')
      || rawGrid === '3x3'
      || rawGrid === '4x3'
      || rawGrid === 'coords'
    );
    const captureParams = {
      context: tab.context,
      origin: fullPage ? 'document' : 'viewport',
      format: { type: 'image/png' },
      ...(validClip ? { clip: { type: 'box', ...validClip } } : {}),
    };
    const captured = await this.untilPrompt(tab, () => Promise.all([
      this.connection.send('browsingContext.captureScreenshot', captureParams),
      this.connection.send('script.callFunction', {
        functionDeclaration: BIDI_COLLECT_SCREENSHOT_META_DECL,
        target: { context: tab.context, sandbox: 'dsh-bidi' },
        awaitPromise: false,
        arguments: [localValue(fullPage), localValue(wantOverlay)],
        serializationOptions: { maxObjectDepth: 4, maxDomDepth: 0 },
      }, 1500).then(res => (res?.type === 'success' ? remoteValue(res.result) : null)).catch(() => null),
    ]));
    if (!captured || tab.dialog) {
      fail('BROWSER_DIALOG_OPEN', `a JavaScript ${tab.dialog?.type || 'dialog'} opened during screenshot`);
    }
    const [captureResult, rawMeta] = captured;
    const { data } = captureResult;
    const png = Buffer.from(data, 'base64');
    if (png.length < 24 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) fail('BROWSER_PROTOCOL', 'invalid screenshot PNG');

    const rawPngWidth = png.readUInt32BE(16);
    const rawPngHeight = png.readUInt32BE(20);
    const pageMeta = rawMeta && typeof rawMeta === 'object' ? rawMeta : null;
    const dpr = Number.isFinite(Number(pageMeta?.dpr)) && Number(pageMeta.dpr) > 0 ? Number(pageMeta.dpr) : 1;
    const rawCssW = rawPngWidth / dpr;
    const rawCssH = rawPngHeight / dpr;
    let expectedCssWidth = rawCssW;
    let expectedCssHeight = rawCssH;
    if (validClip) {
      expectedCssWidth = Math.abs(rawCssW - validClip.width) <= 2 ? validClip.width : rawCssW;
      expectedCssHeight = Math.abs(rawCssH - validClip.height) <= 2 ? validClip.height : rawCssH;
    } else if (fullPage) {
      const cw = Number(pageMeta?.contentWidth);
      const ch = Number(pageMeta?.contentHeight);
      if (Number.isFinite(cw) && cw > 0 && Math.abs(rawCssW - cw) <= 2) expectedCssWidth = cw;
      if (Number.isFinite(ch) && ch > 0 && Math.abs(rawCssH - ch) <= 2) expectedCssHeight = ch;
    } else {
      const vw = Number(pageMeta?.viewportWidth);
      const vh = Number(pageMeta?.viewportHeight);
      const clw = Number(pageMeta?.clientWidth);
      const clh = Number(pageMeta?.clientHeight);
      if (Number.isFinite(vw) && vw > 0 && Math.abs(rawCssW - vw) <= 2) expectedCssWidth = vw;
      else if (Number.isFinite(clw) && clw > 0 && Math.abs(rawCssW - clw) <= 2) expectedCssWidth = clw;
      if (Number.isFinite(vh) && vh > 0 && Math.abs(rawCssH - vh) <= 2) expectedCssHeight = vh;
      else if (Number.isFinite(clh) && clh > 0 && Math.abs(rawCssH - clh) <= 2) expectedCssHeight = clh;
    }
    expectedCssWidth = Math.max(1, expectedCssWidth);
    expectedCssHeight = Math.max(1, expectedCssHeight);

    const parsedMaxWidth = Number.isFinite(Number(effectiveMaxWidth)) && Number(effectiveMaxWidth) > 0 ? Number(effectiveMaxWidth) : 0;
    let targetCssScale = parsedMaxWidth > 0 ? Math.min(zoom, parsedMaxWidth / expectedCssWidth) : zoom;
    if (!Number.isFinite(targetCssScale) || targetCssScale <= 0) targetCssScale = 1;
    const clampedTarget = clampScaledDimensions(
      Math.max(1, Math.round(expectedCssWidth * targetCssScale)),
      Math.max(1, Math.round(expectedCssHeight * targetCssScale)),
    );
    const needResize = Math.abs(clampedTarget.width - rawPngWidth) >= 1 || Math.abs(clampedTarget.height - rawPngHeight) >= 1;
    const scaled = needResize
      ? scalePngBuffer(png, clampedTarget.width, clampedTarget.height)
      : { resized: false, buffer: png, width: rawPngWidth, height: rawPngHeight, sourceWidth: rawPngWidth, sourceHeight: rawPngHeight, imageScale: 1 };
    const finalPng = scaled.buffer;
    const finalBase64 = scaled.resized ? finalPng.toString('base64') : data;
    const scaleX = scaled.width / expectedCssWidth;
    const scaleY = scaled.height / expectedCssHeight;
    const cssScale = scaleX;

    const passwordRects = [];
    if (wantOverlay && Array.isArray(pageMeta?.passwordRects)) {
      for (const r of pageMeta.passwordRects) {
        if (!r || typeof r !== 'object') continue;
        const x = Number(r.x);
        const y = Number(r.y);
        const width = Number(r.width);
        const height = Number(r.height);
        if ([x, y, width, height].every(Number.isFinite) && width > 0 && height > 0) {
          passwordRects.push({ x, y, width, height });
        }
      }
    }

    const dHash = computeBidiPngDHash(finalPng);
    const sha16 = createHash('sha256').update(finalPng).digest('hex').slice(0, 16);
    const rawFrameHash = `dhash64:${dHash}:${sha16}`;

    const captureKey = JSON.stringify({
      fullPage,
      elementId: requestedElementId || null,
      padding: requestedElementId ? elementPadding : null,
      clip: validClip,
      zoom,
      maxWidth: effectiveMaxWidth ?? null,
      width: scaled.width,
      height: scaled.height,
      annotate: options?.annotate ?? 'none',
      grid: rawGrid || 'none',
      gridStep: rawGrid === 'coords' ? (options?.gridStep ?? null) : null,
      gridMajorStep: rawGrid === 'coords' ? (options?.gridMajorStep ?? null) : null,
      gridLabels: rawGrid === 'coords' ? (options?.gridLabels !== false) : null,
    });
    const prevCapture = tab.lastCapture;
    const sameContext = Boolean(
      prevCapture &&
      prevCapture.document === (tab.document ?? '') &&
      prevCapture.docInstanceId === (tab.docInstanceId ?? null) &&
      prevCapture.url === (tab.url ?? '') &&
      prevCapture.captureKey === captureKey
    );
    const unchangedSinceLastCapture = Boolean(
      sameContext &&
      prevCapture.frameHash === rawFrameHash
    );
    const frameHash = rawFrameHash;
    tab.lastCapture = {
      document: tab.document ?? '',
      docInstanceId: tab.docInstanceId ?? null,
      url: tab.url ?? '',
      captureKey,
      frameHash,
      dHash,
      sha16,
    };

    const sharedScaleMeta = {
      cssScale,
      scaleX,
      scaleY,
      ...(zoom > 1 && !fullPage ? { zoom } : {}),
      ...(scaled.resized ? { sourceWidth: scaled.sourceWidth, sourceHeight: scaled.sourceHeight, imageScale: scaled.imageScale } : {}),
      ...(requestedElementId ? { elementId: requestedElementId } : {}),
      ...(requestedElementId && elementPadding !== undefined ? { padding: elementPadding } : {}),
      ...(validClip ? { clip: validClip, origin: { x: validClip.x, y: validClip.y } } : {}),
      ...(fullPage ? { fullPage: true } : {}),
    };

    if (options?.skipIfUnchanged === true && unchangedSinceLastCapture) {
      return {
        ok: true,
        unchangedSinceLastCapture: true,
        frameHash,
        dHash,
        mimeType: 'image/png',
        width: scaled.width,
        height: scaled.height,
        ...sharedScaleMeta,
        note: 'Frame is identical to the previous capture on this tab/document; duplicate base64 payload omitted (skipIfUnchanged).',
      };
    }

    // Adaptive native JPEG for high-entropy large non-cropped, non-annotated, unresized BiDi screenshots.
    let outBase64 = finalBase64;
    let outMimeType = 'image/png';
    const jpegThreshold = Number.isFinite(Number(options?.jpegThresholdBytes)) && Number(options.jpegThresholdBytes) >= 0
      ? Number(options.jpegThresholdBytes)
      : (fullPage ? 220 * 1024 : 260 * 1024);
    if (!validClip && zoom === 1 && !wantOverlay && !scaled.resized && finalPng.length > jpegThreshold) {
      try {
        const jpegRes = await this.untilPrompt(tab, () => this.connection.send('browsingContext.captureScreenshot', {
          ...captureParams,
          format: { type: 'image/jpeg', quality: 0.8 },
        }));
        const jpegData = jpegRes?.data;
        if (!tab.dialog && typeof jpegData === 'string' && jpegData.length > 0) {
          const jpegBuf = Buffer.from(jpegData, 'base64');
          const isJpeg = jpegBuf.length >= 3 && jpegBuf[0] === 0xff && jpegBuf[1] === 0xd8 && jpegBuf[2] === 0xff;
          if (isJpeg && jpegBuf.length < finalPng.length * 0.72) {
            outBase64 = jpegData;
            outMimeType = 'image/jpeg';
          }
        }
      } catch { }
    }

    const note = outMimeType === 'image/jpeg'
      ? `BiDi ${fullPage ? 'full page' : 'viewport'} adaptive JPEG (${scaled.width}x${scaled.height}).`
      : scaled.resized
        ? `BiDi ${fullPage ? 'full page' : 'viewport'} resized to ${scaled.width}x${scaled.height} (from ${scaled.sourceWidth}x${scaled.sourceHeight}, cssScale=${Number(cssScale.toFixed(6))}).`
        : parsedMaxWidth && scaled.width > parsedMaxWidth
          ? `BiDi ${fullPage ? 'full page' : 'viewport'}; prototype does not resize (requested maxWidth ${parsedMaxWidth}).`
          : `BiDi ${fullPage ? 'full page' : 'viewport'} (${scaled.width}x${scaled.height}).`;

    return {
      base64: outBase64,
      mimeType: outMimeType,
      width: scaled.width,
      height: scaled.height,
      frameHash,
      dHash,
      unchangedSinceLastCapture,
      ...sharedScaleMeta,
      ...(passwordRects.length > 0 ? { passwordRects } : {}),
      note,
    };
  }
  async annotateWindows(result) {
    if (this.env.WCU_BROWSER_LANE === 'off') return result;
    if (this.launching) await this.launching;
    if (this.env.WCU_BROWSER_BIDI_URL) await this.ensure();
    if (this.connection && !this.connection.closed) await this.refresh();
    result.browserLane = {
      browsers: this.connection && !this.connection.closed ? [{
        id: this.key,
        name: this.executable?.name ?? 'Gecko',
        source: this.owned ? 'agent' : 'configured',
        backend: 'bidi',
        processId: this.owned?.child.pid,
        visible: this.owned ? false : null,
        newTab: `${this.key}:new-tab`,
        tabs: [...this.tabs.values()].map(tab => this.describe(tab)),
      }] : [],
      use: 'set_value elementId new-tab with URL opens a background Gecko tab. DOM outline is heuristic. The Firefox that the plugin starts is headless (no window); WCU_BROWSER_BIDI_URL connects an explicitly configured endpoint.',
    };
    for (const window of result.windows ?? []) if (this.owned?.child.pid && window.processId === this.owned.child.pid && window.className === 'MozillaWindowClass') window.browser = this.key;
    return result;
  }
  async health() {
    if (!this.env.WCU_BROWSER_BIDI_URL) this.executable ??= await discoverGecko(this.env, this.progId);
    return {
      enabled: this.env.WCU_BROWSER_LANE !== 'off',
      app: 'firefox',
      resolvedApp: 'firefox',
      backend: 'bidi',
      experimental: true,
      agentBrowser: this.executable?.path ?? null,
      configuredEndpoint: Boolean(this.env.WCU_BROWSER_BIDI_URL),
      visible: this.env.WCU_BROWSER_BIDI_URL ? null : false,
      keepSignIns: this.env.WCU_BROWSER_SIGNIN === '1',
      connected: this.connection && !this.connection.closed ? [{ id: this.key, source: this.owned ? 'agent' : 'configured' }] : [],
      capabilities: {
        fileUpload: true,
        backtrackHistory: 'browsingContext.traverseHistory',
        screenshotResize: true,
        screenshotSkipIfUnchanged: true,
        mutationNetworkSettle: true,
        downloadDirIsolation: Boolean(this.connection ? this.downloadDirConfigured : !this.env.WCU_BROWSER_BIDI_URL),
        downloadStart: this.connection ? Boolean(this.downloadEventsSupported && this.downloadDirConfigured) : 'requires_bidi_download_events',
      },
      limitations: ['automatic Firefox launch runs headless because visible startup can take keyboard focus on Windows', 'DOM outline', 'one session per browser; no sharing or reconnect broker', 'no indicator'],
    };
  }
  async shutdown() {
    this.stopping = true;
    if (this.launching) await this.launching.catch(() => {});
    if (this.connection && !this.connection.closed && this.owned) {
      // browser.close asks Gecko to flush cookies. Always restrict to our child.
      await this.connection.send('browser.close', {}, 3000).catch(() => {});
      const graceMs = (this.owned.keep || this.env.WCU_BROWSER_SIGNIN === '1') ? 8000 : 1500;
      const ac = new AbortController();
      try {
        await Promise.race([this.owned.exit, delay(graceMs, undefined, { ref: false, signal: ac.signal }).catch(() => {})]);
      } finally {
        ac.abort();
      }
    } else if (this.sessionOwned && this.connection && !this.connection.closed) {
      // The caller owns the configured browser and its tabs/profile. Release
      // only the session created here, so another client may connect later.
      await this.connection.send('session.end', {}, 3000).catch(() => {});
    }
    this.sessionOwned = false;
    this.connection?.close(); await this.owned?.stop();
  }
  close() { this.stopping = true; this.connection?.close(); if (this.owned && !this.owned.exited) this.owned.child.kill(); }
}
