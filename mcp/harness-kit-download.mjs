// On-demand, SHA-256-verified download handler for the optional multi-harness setup kit
// (`dsh-computer-use-win-harnesses`).
//
// Security invariants:
//   - GET is strictly read-only: never creates directories, never touches the network,
//     and verifies reparse points, regular file, single hardlink, byte size, and SHA-256
//     before reporting `status: 'downloaded'`.
//   - POST downloads ONLY the build-pinned `HARNESS_KIT_MANIFEST` tarball from fixed HTTPS
//     registries (`DEFAULT_NPM_REGISTRIES`), refusing redirects, user-supplied URLs/versions,
//     oversize/truncated streams, and digest mismatches.
//   - NEVER extracts, loads, executes, runs `npm`, or probes any external AI client.
//   - Enforces loopback socket + loopback Host + zero proxy headers + X-WCU-Request: 1 +
//     strict Sec-Fetch-Site + same-origin Origin on POST + local Windows host capability.
//   - Serializes in-process concurrency via shared promise and cross-process via #167 withLock.
//   - Writes exclusively to `%LOCALAPPDATA%\win-computer-use\harness-kit\<version>\` after
//     reparse-point and private NTFS ACL checks, via exclusive temp file + atomic rename,
//     cleaning temp files on failure while preserving any previously cached version.
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  createReadStream,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertNoReparsePointsOnPrefix,
  assertPrivateDataRootAcl,
} from './data-paths.mjs';
import { trustedRequest } from './diagnostics.mjs';
import { withLock } from './experience.mjs';
import { HARNESS_KIT_MANIFEST } from './harness-kit-manifest.mjs';
import { DEFAULT_NPM_REGISTRIES } from './npm-update.mjs';
import { IN_WSL } from './platform-env.mjs';
import { exactKeys, readJsonBody } from './shared-utils.mjs';

export const HARNESS_KIT_ROUTE = '/dsh-computer-use-win/api/harness-kit';

const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;
const SAFE_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/;
const SAFE_TARBALL_RE = /^[a-z0-9][a-z0-9._-]{0,127}\.tgz$/;
const PROXY_HEADERS = Object.freeze([
  'x-forwarded-for',
  'forwarded',
  'x-real-ip',
  'x-forwarded-host',
  'x-forwarded-proto',
]);
const MAX_KIT_BYTES = 2 * 1024 * 1024;
const DEFAULT_SOURCE_TIMEOUT_MS = 15_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 30_000;
const LOCK_WAIT_MS = 15_000;

function makeError(code, message, { status = 502, retryable = true } = {}) {
  const err = new Error(message);
  err.kitCode = code;
  err.httpStatus = status;
  err.retryable = retryable;
  return err;
}

function isLoopbackAddress(addr) {
  if (typeof addr !== 'string' || !addr) return false;
  const clean = addr.trim().toLowerCase();
  return clean === '127.0.0.1' || clean === '::1' || clean === '::ffff:127.0.0.1';
}

export function isTrustedHarnessKitRequest(request, { method = request?.method } = {}) {
  if (!trustedRequest(request)) return false;
  const headers = request?.headers ?? {};
  const host = headers.host;
  if (typeof host !== 'string' || !LOOPBACK_HOST_RE.test(host)) return false;
  if (headers['x-wcu-request'] !== '1') return false;
  const sfs = headers['sec-fetch-site'];
  if (sfs !== undefined && sfs !== 'same-origin' && sfs !== 'none') return false;
  for (const h of PROXY_HEADERS) {
    if (headers[h] !== undefined) return false;
  }
  const remote = request?.socket?.remoteAddress;
  if (!isLoopbackAddress(remote)) return false;
  if (method === 'POST') {
    if (sfs !== 'same-origin') return false;
    const origin = headers.origin;
    if (typeof origin !== 'string' || !origin) return false;
    try {
      const originUrl = new URL(origin);
      if (!['http:', 'https:'].includes(originUrl.protocol)) return false;
      if (originUrl.host !== new URL(`${originUrl.protocol}//${host}`).host) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function validatePinnedManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') {
    throw makeError('INVALID_MANIFEST', 'Pinned harness-kit manifest is missing.', { status: 500, retryable: false });
  }
  const { packageName, version, tarballName, sha256, bytes } = manifest;
  if (typeof packageName !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,99}$/.test(packageName)) {
    throw makeError('INVALID_MANIFEST', 'Invalid pinned package name.', { status: 500, retryable: false });
  }
  if (typeof version !== 'string' || !SAFE_VERSION_RE.test(version) || version.includes('..')) {
    throw makeError('INVALID_MANIFEST', 'Invalid pinned kit version.', { status: 500, retryable: false });
  }
  if (typeof tarballName !== 'string' || !SAFE_TARBALL_RE.test(tarballName) || tarballName.includes('..')) {
    throw makeError('INVALID_MANIFEST', 'Invalid pinned tarball name.', { status: 500, retryable: false });
  }
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
    throw makeError('INVALID_MANIFEST', 'Invalid pinned SHA-256 digest.', { status: 500, retryable: false });
  }
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > MAX_KIT_BYTES) {
    throw makeError('INVALID_MANIFEST', 'Invalid pinned byte length.', { status: 500, retryable: false });
  }
}

function resolveCachePaths(env = process.env, manifest = HARNESS_KIT_MANIFEST) {
  validatePinnedManifest(manifest);
  const home = env.USERPROFILE || env.HOME || os.homedir();
  const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const storageRoot = path.join(localAppData, 'win-computer-use');
  const kitRoot = path.join(storageRoot, 'harness-kit');
  const versionDir = path.join(kitRoot, manifest.version);
  const destFile = path.join(versionDir, manifest.tarballName);
  const lockTarget = path.join(kitRoot, 'download.lock');
  const cacheRelativePath = `$env:LOCALAPPDATA\\win-computer-use\\harness-kit\\${manifest.version}\\${manifest.tarballName}`;
  return { storageRoot, kitRoot, versionDir, destFile, lockTarget, cacheRelativePath };
}

async function hashFileStreaming(filePath, maxBytes) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    let total = 0;
    const stream = createReadStream(filePath);
    stream.on('data', chunk => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        stream.destroy(makeError('KIT_TOO_LARGE', 'Cached tarball exceeds expected size.', { status: 502, retryable: false }));
        return;
      }
      hash.update(chunk);
    });
    stream.once('error', reject);
    stream.once('end', () => resolve({ sha256: hash.digest('hex'), bytes: total }));
  });
}

// Strictly read-only cache check: NEVER creates directories or makes network requests.
export async function inspectCachedHarnessKit({ env = process.env, manifest = HARNESS_KIT_MANIFEST } = {}) {
  const { destFile, cacheRelativePath } = resolveCachePaths(env, manifest);
  try {
    assertNoReparsePointsOnPrefix(destFile);
  } catch {
    return { present: false, valid: false, reason: 'UNSAFE_CACHE_PATH', cacheRelativePath };
  }
  const st = lstatSync(destFile, { throwIfNoEntry: false });
  if (!st) {
    return { present: false, valid: false, reason: 'NOT_DOWNLOADED', cacheRelativePath };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { present: true, valid: false, reason: 'UNSAFE_CACHE_FILE', cacheRelativePath };
  }
  if (st.nlink > 1) {
    return { present: true, valid: false, reason: 'UNSAFE_CACHE_HARDLINK', cacheRelativePath };
  }
  if (st.size !== manifest.bytes) {
    return { present: true, valid: false, reason: 'SIZE_MISMATCH', cacheRelativePath };
  }
  try {
    const { sha256, bytes } = await hashFileStreaming(destFile, manifest.bytes);
    if (bytes !== manifest.bytes) {
      return { present: true, valid: false, reason: 'SIZE_MISMATCH', cacheRelativePath };
    }
    if (sha256 !== manifest.sha256) {
      return { present: true, valid: false, reason: 'INTEGRITY_MISMATCH', cacheRelativePath };
    }
    return { present: true, valid: true, bytes, sha256, cacheRelativePath };
  } catch {
    return { present: true, valid: false, reason: 'READ_FAILED', cacheRelativePath };
  }
}

function isRedirectError(err) {
  let cur = err;
  for (let depth = 0; cur && depth < 4; depth++) {
    const code = String(cur.code || '');
    const msg = String(cur.message || '');
    if (/redirect/i.test(code) || /redirect/i.test(msg)) return true;
    cur = cur.cause;
  }
  return false;
}

async function streamResponseToTempFile(response, tmpFile, expectedBytes, signal) {
  const clHeader = response.headers?.get?.('content-length');
  if (clHeader !== null && clHeader !== undefined && String(clHeader).trim() !== '') {
    const declared = Number(clHeader);
    if (Number.isFinite(declared) && declared > expectedBytes) {
      try { await response.body?.cancel?.(); } catch { }
      throw makeError('KIT_TOO_LARGE', 'Remote tarball exceeds pinned size.', { status: 502, retryable: false });
    }
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    throw makeError('DOWNLOAD_FAILED', 'Empty response stream from registry.', { status: 502, retryable: true });
  }
  const reader = response.body.getReader();
  const hash = createHash('sha256');
  let fd = null;
  let total = 0;
  try {
    fd = openSync(tmpFile, 'wx', 0o600);
    while (true) {
      if (signal?.aborted) {
        try { await reader.cancel(); } catch { }
        throw makeError('DOWNLOAD_CANCELLED', 'Download cancelled.', { status: 499, retryable: true });
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const buf = Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      total += buf.byteLength;
      if (total > expectedBytes) {
        try { await reader.cancel(); } catch { }
        throw makeError('KIT_TOO_LARGE', 'Downloaded stream exceeded pinned size.', { status: 502, retryable: false });
      }
      hash.update(buf);
      let written = 0;
      while (written < buf.byteLength) {
        written += writeSync(fd, buf, written, buf.byteLength - written);
      }
    }
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { }
    }
    try { reader.releaseLock?.(); } catch { }
  }
  return { bytes: total, sha256: hash.digest('hex') };
}

export async function downloadPinnedHarnessKit({
  env = process.env,
  manifest = HARNESS_KIT_MANIFEST,
  registries = DEFAULT_NPM_REGISTRIES,
  fetchImpl = fetch,
  checkAcl = true,
  sourceTimeoutMs = DEFAULT_SOURCE_TIMEOUT_MS,
  totalTimeoutMs = DEFAULT_TOTAL_TIMEOUT_MS,
  signal,
} = {}) {
  const { storageRoot, kitRoot, versionDir, destFile, lockTarget, cacheRelativePath } = resolveCachePaths(env, manifest);
  const sources = Array.isArray(registries) && registries.length ? registries : DEFAULT_NPM_REGISTRIES;

  // Validate prefix before creating directories.
  assertNoReparsePointsOnPrefix(storageRoot);
  assertNoReparsePointsOnPrefix(kitRoot);
  assertNoReparsePointsOnPrefix(versionDir);
  mkdirSync(kitRoot, { recursive: true });
  assertNoReparsePointsOnPrefix(kitRoot);
  if (checkAcl && process.platform === 'win32') assertPrivateDataRootAcl(kitRoot);

  const lockSt = lstatSync(`${lockTarget}.lock`, { throwIfNoEntry: false });
  if (lockSt?.isSymbolicLink()) {
    throw makeError('UNSAFE_CACHE_PATH', 'Refusing symlink download lock.', { status: 500, retryable: false });
  }

  let lockRes;
  try {
    lockRes = await withLock(lockTarget, async () => {
      if (signal?.aborted) {
        throw makeError('DOWNLOAD_CANCELLED', 'Download cancelled.', { status: 499, retryable: true });
      }
      // 1. Re-check verified cache inside lock (never trust mere file existence).
      const existing = await inspectCachedHarnessKit({ env, manifest });
      if (existing.valid) {
        return {
          ok: true,
          cached: true,
          verified: true,
          source: 'cache',
          cacheRelativePath,
        };
      }
      if (existing.reason === 'UNSAFE_CACHE_PATH' || existing.reason === 'UNSAFE_CACHE_FILE' || existing.reason === 'UNSAFE_CACHE_HARDLINK') {
        throw makeError(existing.reason, 'Refusing unsafe cache path or file.', { status: 500, retryable: false });
      }

      // 2. Prepare pinned version folder with reparse & private ACL verification.
      assertNoReparsePointsOnPrefix(versionDir);
      mkdirSync(versionDir, { recursive: true });
      assertNoReparsePointsOnPrefix(versionDir);
      if (checkAcl && process.platform === 'win32') assertPrivateDataRootAcl(versionDir);

      const destSt = lstatSync(destFile, { throwIfNoEntry: false });
      if (destSt && (destSt.isSymbolicLink() || !destSt.isFile() || destSt.nlink > 1)) {
        throw makeError('UNSAFE_CACHE_FILE', 'Refusing unsafe existing cache target.', { status: 500, retryable: false });
      }

      const deadline = Date.now() + totalTimeoutMs;
      let lastErr = makeError('DOWNLOAD_FAILED', 'All package registries unavailable.', { status: 502, retryable: true });

      for (const rawSource of sources) {
        if (signal?.aborted) {
          throw makeError('DOWNLOAD_CANCELLED', 'Download cancelled.', { status: 499, retryable: true });
        }
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          lastErr = makeError('DOWNLOAD_TIMEOUT', 'Download timed out.', { status: 504, retryable: true });
          break;
        }
        const cleanSource = String(rawSource).replace(/\/+$/, '');
        const url = `${cleanSource}/${manifest.packageName}/-/${manifest.tarballName}`;
        const perTimeout = AbortSignal.timeout(Math.max(100, Math.min(sourceTimeoutMs, remainingMs)));
        const reqSignal = signal ? AbortSignal.any([signal, perTimeout]) : perTimeout;

        let response;
        try {
          response = await fetchImpl(url, {
            method: 'GET',
            cache: 'no-store',
            redirect: 'error',
            signal: reqSignal,
          });
        } catch (err) {
          if (signal?.aborted) {
            throw makeError('DOWNLOAD_CANCELLED', 'Download cancelled.', { status: 499, retryable: true });
          }
          if (isRedirectError(err)) {
            throw makeError('REDIRECT_REFUSED', 'Registry redirect refused.', { status: 502, retryable: false });
          }
          const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
          lastErr = makeError(
            isTimeout ? 'DOWNLOAD_TIMEOUT' : 'DOWNLOAD_FAILED',
            isTimeout ? 'Registry request timed out.' : 'Registry unreachable.',
            { status: isTimeout ? 504 : 502, retryable: true },
          );
          continue;
        }

        if (response.status >= 300 && response.status < 400) {
          try { await response.body?.cancel?.(); } catch { }
          throw makeError('REDIRECT_REFUSED', 'Registry redirect refused.', { status: 502, retryable: false });
        }
        if (response.status === 404 || response.status === 408 || response.status === 429 || response.status >= 500) {
          try { await response.body?.cancel?.(); } catch { }
          lastErr = makeError(
            response.status === 404 ? 'MIRROR_NOT_SYNCED' : 'DOWNLOAD_FAILED',
            `Registry HTTP ${response.status}.`,
            { status: 502, retryable: true },
          );
          continue;
        }
        if (!response.ok) {
          try { await response.body?.cancel?.(); } catch { }
          throw makeError('DOWNLOAD_FAILED', `Registry HTTP ${response.status}.`, { status: 502, retryable: false });
        }

        const tmpFile = `${destFile}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
        try {
          const streamed = await streamResponseToTempFile(response, tmpFile, manifest.bytes, reqSignal);
          if (streamed.bytes !== manifest.bytes) {
            lastErr = makeError('STREAM_TRUNCATED', 'Downloaded stream ended early.', { status: 502, retryable: true });
            continue;
          }
          if (streamed.sha256 !== manifest.sha256) {
            throw makeError('INTEGRITY_MISMATCH', 'Downloaded tarball SHA-256 mismatch.', { status: 502, retryable: false });
          }

          // Re-verify target folder & file safety immediately before atomic publish.
          assertNoReparsePointsOnPrefix(versionDir);
          const preRenameSt = lstatSync(destFile, { throwIfNoEntry: false });
          if (preRenameSt && (preRenameSt.isSymbolicLink() || !preRenameSt.isFile() || preRenameSt.nlink > 1)) {
            throw makeError('UNSAFE_CACHE_FILE', 'Refusing unsafe cache target before publish.', { status: 500, retryable: false });
          }
          if (signal?.aborted) {
            throw makeError('DOWNLOAD_CANCELLED', 'Download cancelled.', { status: 499, retryable: true });
          }
          renameSync(tmpFile, destFile);

          // Post-publish readback verification.
          const verified = await inspectCachedHarnessKit({ env, manifest });
          if (!verified.valid) {
            try { rmSync(destFile, { force: true }); } catch { }
            throw makeError('INTEGRITY_MISMATCH', 'Post-publish SHA-256 verification failed.', { status: 500, retryable: false });
          }
          return {
            ok: true,
            cached: false,
            verified: true,
            source: cleanSource,
            cacheRelativePath,
          };
        } catch (err) {
          if (err?.kitCode && !err.retryable) throw err;
          if (signal?.aborted) {
            throw makeError('DOWNLOAD_CANCELLED', 'Download cancelled.', { status: 499, retryable: true });
          }
          const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
          lastErr = err?.kitCode
            ? err
            : makeError(isTimeout ? 'DOWNLOAD_TIMEOUT' : 'DOWNLOAD_FAILED', 'Stream interrupted.', { status: isTimeout ? 504 : 502, retryable: true });
        } finally {
          try { rmSync(tmpFile, { force: true }); } catch { }
        }
      }

      throw lastErr;
    }, { waitMs: LOCK_WAIT_MS });
  } catch (err) {
    if (String(err?.message || '').includes('EXPERIENCE_BUSY')) {
      throw makeError('DOWNLOAD_BUSY', 'Another download is in progress.', { status: 409, retryable: true });
    }
    throw err;
  }

  return lockRes;
}

function defaultLocalWindowsHost() {
  return process.platform === 'win32' && !IN_WSL;
}

export function createHarnessKitHandler({
  env = process.env,
  manifest = HARNESS_KIT_MANIFEST,
  registries = DEFAULT_NPM_REGISTRIES,
  fetchImpl = fetch,
  checkAcl = true,
  sourceTimeoutMs = DEFAULT_SOURCE_TIMEOUT_MS,
  totalTimeoutMs = DEFAULT_TOTAL_TIMEOUT_MS,
  isLocalWindowsHost = defaultLocalWindowsHost,
} = {}) {
  validatePinnedManifest(manifest);
  let inflight = null;
  let disposed = false;
  const activeControllers = new Set();

  const send = (response, status, body, extraHeaders = {}) => {
    if (response.destroyed || response.writableEnded) return;
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    });
    response.end(JSON.stringify(body));
  };

  const baseInfo = (localCapable) => ({
    localCapable,
    packageName: manifest.packageName,
    version: manifest.version,
    tarballName: manifest.tarballName,
    sha256: manifest.sha256,
    bytes: manifest.bytes,
    runtimeApiVersion: manifest.runtimeApiVersion,
    cacheRelativePath: `$env:LOCALAPPDATA\\win-computer-use\\harness-kit\\${manifest.version}\\${manifest.tarballName}`,
    releaseUrl: manifest.releaseUrl,
    docsUrl: manifest.docsUrl,
  });

  const handler = async (request, response) => {
    if (disposed) {
      return send(response, 503, { ok: false, code: 'ROUTE_UNLOADED' });
    }
    const method = request?.method || '';
    if (method !== 'GET' && method !== 'POST') {
      return send(response, 405, { ok: false, code: 'METHOD_NOT_ALLOWED' }, { allow: 'GET, POST' });
    }
    if (!isTrustedHarnessKitRequest(request, { method })) {
      return send(response, 403, { ok: false, code: 'UNTRUSTED_REQUEST' });
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(request.url || HARNESS_KIT_ROUTE, 'http://127.0.0.1');
    } catch {
      return send(response, 400, { ok: false, code: 'INVALID_REQUEST' });
    }
    if (parsedUrl.searchParams.size > 0) {
      return send(response, 400, { ok: false, code: 'INVALID_REQUEST' });
    }

    const localCapable = Boolean(isLocalWindowsHost());

    if (method === 'GET') {
      if (!localCapable) {
        return send(response, 200, {
          ok: true,
          status: 'manual_only',
          verified: false,
          ...baseInfo(false),
        });
      }
      const cache = await inspectCachedHarnessKit({ env, manifest });
      return send(response, 200, {
        ok: true,
        status: cache.valid ? 'downloaded' : 'not_downloaded',
        verified: cache.valid,
        ...(cache.present && !cache.valid ? { cacheInvalid: true, reason: cache.reason } : {}),
        ...baseInfo(true),
      });
    }

    // POST: strictly accept empty body or `{}` (no user-supplied URLs, versions, or paths).
    const bodyRes = await readJsonBody(request, { limit: 256, allowEmpty: true });
    if (disposed) {
      return send(response, 503, { ok: false, code: 'ROUTE_UNLOADED' });
    }
    if (!bodyRes.ok) {
      return send(response, bodyRes.status, { ok: false, code: bodyRes.error });
    }
    if (!exactKeys(bodyRes.body, [])) {
      return send(response, 400, { ok: false, code: 'INVALID_REQUEST' });
    }

    if (!localCapable) {
      return send(response, 400, {
        ok: false,
        code: 'LOCAL_WINDOWS_ONLY',
        status: 'manual_only',
        ...baseInfo(false),
      });
    }

    if (!inflight) {
      const controller = new AbortController();
      activeControllers.add(controller);
      inflight = downloadPinnedHarnessKit({
        env,
        manifest,
        registries,
        fetchImpl,
        checkAcl,
        sourceTimeoutMs,
        totalTimeoutMs,
        signal: controller.signal,
      }).finally(() => {
        activeControllers.delete(controller);
        inflight = null;
      });
    }

    try {
      const result = await inflight;
      return send(response, 200, {
        ok: true,
        status: 'downloaded',
        cached: Boolean(result.cached),
        verified: Boolean(result.verified),
        source: result.source,
        ...baseInfo(true),
      });
    } catch (err) {
      const code = err?.kitCode || err?.code || 'DOWNLOAD_FAILED';
      const status = Number.isInteger(err?.httpStatus) ? err.httpStatus : 502;
      return send(response, status, {
        ok: false,
        code,
        retryable: err?.retryable !== false,
        status: 'failed',
        ...baseInfo(true),
      });
    }
  };

  handler.dispose = () => {
    disposed = true;
    for (const controller of activeControllers) {
      try { controller.abort(); } catch { }
    }
    activeControllers.clear();
  };

  return handler;
}
