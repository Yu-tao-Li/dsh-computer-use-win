// Zero-dep shared utility primitives (zero local imports, Node.js >= 22 ESM).

const CTRL_RE = /[\x00-\x1f\x7f]/;
const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const MASK_64 = (1n << 64n) - 1n;
const MASK_53 = (1n << 53n) - 1n;
const NIBBLE_POP = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4];

export function exactKeys(obj, allowed) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  if (allowed instanceof Set) return Object.keys(obj).every((k) => allowed.has(k));
  return Array.isArray(allowed) && Object.keys(obj).every((k) => allowed.includes(k));
}

export async function readJsonBody(request, limitOrOpts = 65536) {
  const o = limitOrOpts && typeof limitOrOpts === 'object' ? limitOrOpts : null;
  const rawLimit = o ? (o.limit ?? o.maxBytes) : limitOrOpts;
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.trunc(rawLimit) : 65536;
  const invalidErr = o && typeof o.invalidJsonError === 'string' ? o.invalidJsonError : 'INVALID_BODY';

  if (!request || typeof request[Symbol.asyncIterator] !== 'function') {
    if (o?.acceptPreparsed && request && Object.hasOwn(request, 'body')) {
      const b = request.body;
      return b && typeof b === 'object' && !Array.isArray(b)
        ? { ok: true, body: b, bytes: 0 }
        : { ok: false, status: 400, error: 'INVALID_BODY' };
    }
    return { ok: false, status: 400, error: invalidErr };
  }
  if (o?.checkContentLength) {
    const cl = Number(request?.headers?.['content-length']);
    if (Number.isFinite(cl) && cl > limit) return { ok: false, status: 413, error: 'PAYLOAD_TOO_LARGE' };
  }

  let bytes = 0;
  const chunks = [];
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buf.length;
    if (bytes > limit) return { ok: false, status: 413, error: 'PAYLOAD_TOO_LARGE' };
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) {
    return o?.allowEmpty === false
      ? { ok: false, status: 400, error: invalidErr }
      : { ok: true, body: {}, bytes };
  }
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return { ok: false, status: 400, error: 'INVALID_BODY' };
    }
    return { ok: true, body, bytes };
  } catch {
    return { ok: false, status: 400, error: invalidErr };
  }
}

export function checkMaxDepth(value, maxDepthOrOpts = 32, errorMessage = null) {
  const o = maxDepthOrOpts && typeof maxDepthOrOpts === 'object' ? maxDepthOrOpts : null;
  const rawLimit = o ? o.maxDepth : maxDepthOrOpts;
  const msgOpt = o ? (o.errorMessage ?? o.message ?? errorMessage) : errorMessage;
  const limit = Number.isInteger(rawLimit) && rawLimit >= 0 ? rawLimit : 32;
  const walk = (node, depth) => {
    if (depth > limit) {
      throw new Error(
        typeof msgOpt === 'function'
          ? msgOpt(limit)
          : (typeof msgOpt === 'string' && msgOpt ? msgOpt : `JSON exceeds maximum nesting depth (${limit}).`),
      );
    }
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
    } else {
      for (const k of Object.keys(node)) walk(node[k], depth + 1);
    }
  };
  walk(value, 0);
}

export function normalizeSessionId(value, fallbackOrOpts) {
  const o = fallbackOrOpts && typeof fallbackOrOpts === 'object' ? fallbackOrOpts : null;
  const fallback = typeof fallbackOrOpts === 'string'
    ? fallbackOrOpts
    : (o && 'fallback' in o ? o.fallback : null);
  const maxLen = o && Number.isInteger(o.maxLen) ? o.maxLen : 160;
  const coerce = o ? Boolean(o.coerce) : typeof fallbackOrOpts === 'string';
  if (value === undefined || value === null || (typeof value !== 'string' && !coerce)) return fallback;
  const s = String(value).trim();
  if (!s || (maxLen > 0 && s.length > maxLen) || (o?.rejectControlChars !== false && CTRL_RE.test(s))) {
    return fallback;
  }
  return s;
}

export function normalizeTabKey(value, { fallback = '', stripWebPrefix = true, lower = true } = {}) {
  if (value === undefined || value === null) return fallback;
  const raw = String(value).trim();
  const cleaned = raw ? (stripWebPrefix ? raw.replace(/^web:/i, '') : raw) : '';
  if (!cleaned) return fallback;
  return lower ? cleaned.toLowerCase() : cleaned;
}

export function fnv1a53Base36(text) {
  const s = String(text ?? '');
  let h = FNV_OFFSET;
  for (let i = 0; i < s.length; i++) {
    h ^= BigInt(s.charCodeAt(i));
    h = (h * FNV_PRIME) & MASK_64;
  }
  return (h & MASK_53).toString(36).padStart(11, '0');
}

function extractHex64(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (/^[0-9a-f]{16}$/.test(s)) return s;
  const m = /^dhash64:([0-9a-f]{16})(?::[0-9a-f]+)?$/.exec(s);
  return m ? m[1] : null;
}

export function hammingDistanceHex64(a, b) {
  const ha = extractHex64(a);
  const hb = extractHex64(b);
  if (!ha || !hb) return 64;
  if (ha === hb) return 0;
  let d = 0;
  for (let i = 0; i < 16; i++) d += NIBBLE_POP[parseInt(ha[i], 16) ^ parseInt(hb[i], 16)];
  return d;
}
