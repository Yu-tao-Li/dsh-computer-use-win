// Mandatory pre-publish readback gate for the pinned optional harness-kit tarball.
// Verifies that the tarball hosted on the fixed npm registry for
// `HARNESS_KIT_MANIFEST.packageName@HARNESS_KIT_MANIFEST.version` matches the exact
// pinned `bytes` and `sha256` embedded in `mcp/harness-kit-manifest.mjs`.
//
// Usage:
//   node scripts/verify-harness-kit-published.mjs                # fails unless exact tarball is live & matched
//   node scripts/verify-harness-kit-published.mjs --allow-missing # idempotent pre-publish check (allows 404, fails on mismatch)
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HARNESS_KIT_MANIFEST } from '../mcp/harness-kit-manifest.mjs';
import { OFFICIAL_NPM_REGISTRY } from '../mcp/npm-update.mjs';

const MAX_READ_BYTES = 2 * 1024 * 1024;

function isRedirectError(err) {
  let cur = err;
  for (let depth = 0; cur && depth < 4; depth++) {
    if (/redirect/i.test(String(cur.code || '')) || /redirect/i.test(String(cur.message || ''))) return true;
    cur = cur.cause;
  }
  return false;
}

export async function verifyPublishedHarnessKit({
  manifest = HARNESS_KIT_MANIFEST,
  registry = OFFICIAL_NPM_REGISTRY,
  fetchImpl = fetch,
  timeoutMs = 20_000,
  allowMissing = false,
} = {}) {
  const cleanRegistry = String(registry).replace(/\/+$/, '');
  const url = `${cleanRegistry}/${manifest.packageName}/-/${manifest.tarballName}`;
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (isRedirectError(err)) {
      return { ok: false, status: 'redirect_refused', url, error: 'Registry redirect refused.' };
    }
    return { ok: false, status: 'unreachable', url, error: String(err?.message ?? err) };
  }

  if (response.status >= 300 && response.status < 400) {
    try { await response.body?.cancel?.(); } catch { }
    return { ok: false, status: 'redirect_refused', url, httpStatus: response.status, error: 'Registry redirect refused.' };
  }
  if (response.status === 404) {
    try { await response.body?.cancel?.(); } catch { }
    return {
      ok: Boolean(allowMissing),
      status: 'not_published',
      url,
      httpStatus: 404,
      guidance: `Publish the exact deterministic tarball first (never run npm publish on packages/harness-kit/): npm run build:harness-kit && npm publish dist/${manifest.tarballName} --access public`,
    };
  }
  if (!response.ok) {
    try { await response.body?.cancel?.(); } catch { }
    return { ok: false, status: 'http_error', url, httpStatus: response.status, error: `Registry HTTP ${response.status}` };
  }

  const limit = Math.min(Math.max(manifest.bytes, 1), MAX_READ_BYTES);
  const cl = response.headers?.get?.('content-length');
  if (cl !== null && cl !== undefined && String(cl).trim() !== '' && Number.isFinite(Number(cl)) && Number(cl) > limit) {
    try { await response.body?.cancel?.(); } catch { }
    return {
      ok: false,
      status: 'mismatch',
      url,
      expectedBytes: manifest.bytes,
      actualBytes: Number(cl),
      expectedSha256: manifest.sha256,
      actualSha256: null,
      error: 'Published kit tarball size exceeds pinned manifest bytes.',
    };
  }

  if (!response.body || typeof response.body.getReader !== 'function') {
    return { ok: false, status: 'empty_body', url, error: 'Empty response body from registry.' };
  }
  const reader = response.body.getReader();
  const hash = createHash('sha256');
  let actualBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const buf = Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      actualBytes += buf.byteLength;
      if (actualBytes > MAX_READ_BYTES) {
        try { await reader.cancel(); } catch { }
        return {
          ok: false,
          status: 'mismatch',
          url,
          expectedBytes: manifest.bytes,
          actualBytes,
          expectedSha256: manifest.sha256,
          actualSha256: null,
          error: 'Published kit tarball exceeds safety byte cap.',
        };
      }
      hash.update(buf);
    }
  } finally {
    try { reader.releaseLock?.(); } catch { }
  }

  const actualSha256 = hash.digest('hex');
  if (actualBytes !== manifest.bytes || actualSha256 !== manifest.sha256) {
    return {
      ok: false,
      status: 'mismatch',
      url,
      expectedBytes: manifest.bytes,
      actualBytes,
      expectedSha256: manifest.sha256,
      actualSha256,
      error: 'PUBLISHED_KIT_DIGEST_MISMATCH: Published tarball bytes/SHA-256 do not match pinned mcp/harness-kit-manifest.mjs.',
    };
  }

  return {
    ok: true,
    status: 'matched',
    url,
    packageName: manifest.packageName,
    version: manifest.version,
    bytes: actualBytes,
    sha256: actualSha256,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const allowMissing = process.argv.includes('--allow-missing');
  const result = await verifyPublishedHarnessKit({ allowMissing });
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (!result.ok) {
    process.exitCode = 1;
  }
}
