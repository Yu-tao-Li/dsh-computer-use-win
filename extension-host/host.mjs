// Prototype native-messaging host for the DSH browser extension (the shipped
// host is meant to be a small exe; see the round notes). The browser starts it
// and talks over stdio (a 4-byte length, then JSON); it connects to the DSH
// server's named pipe (one JSON message per line), answers the server's
// challenge with an HMAC keyed by the secret file, then passes messages both
// ways. While DSH is not running it retries and tells the extension.
// Configuration: host-config.json beside this file, { pipe, secretFile,
// extensionDir }. Each state message also carries the version of the
// extension copy in extensionDir, so an unpacked extension reloads itself
// after a plugin update brought a newer copy.
import net from 'node:net';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, closeSync, fstatSync, lstatSync, openSync, readFileSync, readSync, renameSync, rmSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST_DIR = path.dirname(fileURLToPath(import.meta.url));
const RETRY_MS = 2000;
const HELLO_WAIT_MS = 4000;
const HANDSHAKE_READ_MS = 5000;
const DIAG_REPEAT_INTERVAL_MS = 60000;
const DIAG_LOG_MAX_BYTES = 16384;
const DIAG_LOG_KEEP_LINES = 40;
const DIAG_LOG_MAX_LINE_CHARS = 512;
const KNOWN_ERROR_CODES = new Set([
  'EACCES', 'EPERM', 'ENOENT', 'EISDIR', 'EBUSY', 'EPIPE',
  'ECONNRESET', 'ETIMEDOUT', 'EADDRINUSE', 'EINVAL', 'EIO', 'EOF',
]);
let extensionHello = null, pipe = null, ready = false, input = Buffer.alloc(0);
let lastDiagKey = null, lastDiagWriteMs = -DIAG_REPEAT_INTERVAL_MS, suppressedDiagCount = 0;
let wroteUnknownStatus = false;
const toPipe = [];

process.stdout.on('error', () => process.exit(0));

function safeCode(code, fallback) {
  if (typeof code === 'string' && KNOWN_ERROR_CODES.has(code)) return code;
  return fallback;
}

function browserLabel() {
  const product = typeof extensionHello?.product === 'string' ? extensionHello.product : '';
  if (/^(?:Edge|Edg\/)/.test(product)) return 'edge';
  if (/^Brave/.test(product)) return 'brave';
  if (/^Chromium/.test(product)) return 'chromium';
  if (/^Chrome/.test(product)) return 'chrome';
  return undefined;
}

// Fail closed: any lstat error other than ENOENT (when !mustExist) refuses writing.
function isSafeWriteTarget(target, mustExist = false) {
  try {
    const info = lstatSync(target);
    return !info.isSymbolicLink();
  } catch (error) {
    return !mustExist && error?.code === 'ENOENT';
  }
}

function writeAtomicText(target, text) {
  if (!isSafeWriteTarget(HOST_DIR, true) || !isSafeWriteTarget(target, false)) return false;
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, text, { encoding: 'utf8', flag: 'wx' });
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        if (!isSafeWriteTarget(target, false)) return false;
        renameSync(tmp, target);
        return true;
      } catch (error) {
        if (attempt < 2 && (error?.code === 'EBUSY' || error?.code === 'EPERM' || error?.code === 'EACCES')) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
          continue;
        }
        return false;
      }
    }
    return false;
  } catch { return false; } finally {
    try { rmSync(tmp, { force: true }); } catch { }
  }
}

function acquireRotationLock(lockPath) {
  if (!isSafeWriteTarget(lockPath, false)) return false;
  for (let i = 0; i < 2; i++) {
    try {
      writeFileSync(lockPath, String(process.pid), { encoding: 'utf8', flag: 'wx' });
      return true;
    } catch (error) {
      if (error?.code === 'EEXIST') {
        try {
          const info = lstatSync(lockPath);
          if (!info.isSymbolicLink() && (Date.now() - info.mtimeMs) > 10000) {
            rmSync(lockPath, { force: true });
            continue;
          }
        } catch { }
      }
      return false;
    }
  }
  return false;
}

function appendBoundedLog(logPath, lockPath, line) {
  if (!isSafeWriteTarget(HOST_DIR, true) || !isSafeWriteTarget(logPath, false)) return;
  try {
    let size = 0;
    try {
      const info = lstatSync(logPath);
      if (info.isSymbolicLink() || !info.isFile()) return;
      size = info.size;
    } catch (error) {
      if (error?.code !== 'ENOENT') return;
    }
    if (size >= DIAG_LOG_MAX_BYTES) {
      if (!acquireRotationLock(lockPath)) return;
      try {
        const kept = [];
        if (isSafeWriteTarget(logPath, true)) {
          const fd = openSync(logPath, 'r');
          let tail = '';
          try {
            const info = fstatSync(fd);
            if (info.isFile()) {
              const start = Math.max(0, info.size - DIAG_LOG_MAX_BYTES);
              const buf = Buffer.alloc(info.size - start);
              const got = readSync(fd, buf, 0, buf.length, start);
              tail = buf.subarray(0, got).toString('utf8');
              if (start > 0) {
                const nl = tail.indexOf('\n');
                tail = nl < 0 ? '' : tail.slice(nl + 1);
              }
            }
          } finally { closeSync(fd); }
          for (const item of tail.split(/\r?\n/)) {
            if (!item || item.length > DIAG_LOG_MAX_LINE_CHARS || !item.startsWith('{"at":')) continue;
            try {
              const parsed = JSON.parse(item);
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) kept.push(item);
            } catch { }
          }
        }
        const trimmed = kept.slice(-(DIAG_LOG_KEEP_LINES - 1));
        trimmed.push(line);
        writeAtomicText(logPath, trimmed.join('\n') + '\n');
      } finally {
        try { rmSync(lockPath, { force: true }); } catch { }
      }
      return;
    }
    appendFileSync(logPath, line + '\n', 'utf8');
  } catch { }
}

function withFileLock(lockPath, fn) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (acquireRotationLock(lockPath)) {
      try { return Boolean(fn()); }
      finally { try { rmSync(lockPath, { force: true }); } catch { } }
    }
    if (attempt < 2) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
  }
  return false;
}

// Returns true once our own unknown status is gone (missing, superseded by
// another PID, or unlinked); returns false on transient read/unlink error so
// the caller retries on the next diagnostic transition.
function clearOwnUnknownStatus() {
  const unknownPath = path.join(HOST_DIR, 'host-status-unknown.json');
  try {
    const info = lstatSync(unknownPath);
    if (info.isSymbolicLink() || !info.isFile()) return false;
  } catch (error) {
    return error?.code === 'ENOENT';
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(unknownPath, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return true;
    return error instanceof SyntaxError;
  }
  if (!parsed || parsed.pid !== process.pid) return true;
  try {
    unlinkSync(unknownPath);
    return true;
  } catch (error) {
    return error?.code === 'ENOENT';
  }
}

// Only finite status codes, timestamps and PID enter disk diagnostics; never
// paths, secrets, nonces, MACs, user agents or raw error messages.
// Files are isolated per browser slot so Edge and Chrome never overwrite each other.
function recordDiagnostic(state, { stage, reason, errorCode } = {}) {
  if (!isSafeWriteTarget(HOST_DIR, true)) return;
  const browser = browserLabel();
  const slot = browser ?? 'unknown';
  const code = safeCode(errorCode);
  const key = [state, stage ?? '', reason ?? '', code ?? '', slot].join('|');
  const now = Date.now();
  const changed = key !== lastDiagKey;
  if (!changed && (now - lastDiagWriteMs) < DIAG_REPEAT_INTERVAL_MS) {
    suppressedDiagCount++;
    return;
  }
  const repeats = changed ? 0 : suppressedDiagCount;
  suppressedDiagCount = 0;
  lastDiagKey = key;
  lastDiagWriteMs = now;
  const entry = {
    at: new Date(now).toISOString(),
    host: 'node',
    pid: process.pid,
    ...(browser ? { browser } : {}),
    state,
    ...(stage ? { stage } : {}),
    ...(reason ? { reason } : {}),
    ...(code ? { errorCode: code } : {}),
    ...(repeats > 0 ? { repeats } : {}),
  };
  const line = JSON.stringify(entry);
  const statusPath = path.join(HOST_DIR, `host-status-${slot}.json`);
  const unknownLock = path.join(HOST_DIR, 'host-diag-unknown.lock');
  if (!browser) {
    if (withFileLock(unknownLock, () => writeAtomicText(statusPath, line + '\n'))) wroteUnknownStatus = true;
  } else {
    writeAtomicText(statusPath, line + '\n');
    if (wroteUnknownStatus && withFileLock(unknownLock, clearOwnUnknownStatus)) wroteUnknownStatus = false;
  }
  appendBoundedLog(path.join(HOST_DIR, `host-diagnostics-${slot}.log`), path.join(HOST_DIR, `host-diag-${slot}.lock`), line);
}

function encodeFrame(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const head = Buffer.alloc(4); head.writeUInt32LE(body.length);
  return Buffer.concat([head, body]);
}

function toExtension(message) {
  try { process.stdout.write(encodeFrame(message)); } catch { process.exit(0); }
}

function toExtensionSync(message) {
  const frame = encodeFrame(message);
  try {
    let offset = 0;
    while (offset < frame.length) offset += writeSync(1, frame, offset, frame.length - offset);
  } catch {
    try { process.stdout.write(frame); } catch { }
  }
}

let config;
try {
  const parsed = JSON.parse(readFileSync(path.join(HOST_DIR, 'host-config.json'), 'utf8'));
  if (!parsed || typeof parsed.pipe !== 'string' || !parsed.pipe || typeof parsed.secretFile !== 'string' || !parsed.secretFile) {
    const invalid = new Error('invalid config');
    invalid.code = 'EINVAL';
    throw invalid;
  }
  config = parsed;
} catch (error) {
  const errorCode = safeCode(error?.code, 'EINVAL');
  const diag = { stage: 'config', reason: 'config_unreadable', errorCode };
  recordDiagnostic('waiting', diag);
  toExtensionSync({ type: 'state', state: 'waiting', ...diag });
  process.exit(2);
}

const shippedVersion = () => {
  if (!config.extensionDir) return undefined;
  try { return JSON.parse(readFileSync(path.join(config.extensionDir, 'manifest.json'), 'utf8')).version; } catch { return undefined; }
};
const toState = (state, diag) => {
  const version = shippedVersion();
  toExtension({
    type: 'state',
    state,
    ...(diag?.stage ? { stage: diag.stage } : {}),
    ...(diag?.reason ? { reason: diag.reason } : {}),
    ...(diag?.errorCode ? { errorCode: diag.errorCode } : {}),
    ...(version ? { extensionVersion: version } : {}),
  });
};

function reportConnected() {
  recordDiagnostic('connected', { stage: 'connected' });
  toState('connected');
}

function reportWaiting(diag) {
  const code = safeCode(diag?.errorCode);
  const safeDiag = {
    stage: diag?.stage ?? 'connect',
    reason: diag?.reason ?? 'waiting_for_dsh',
    ...(code ? { errorCode: code } : {}),
  };
  recordDiagnostic('waiting', safeDiag);
  toState('waiting', safeDiag);
}

function fromExtension(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return;
  if (message.type === 'extension-hello') { extensionHello = message; tryHello(); return; }
  if (message.type) return;
  if (ready && pipe && !pipe.destroyed) { try { pipe.write(JSON.stringify(message) + '\n'); } catch { } }
  else toPipe.push(message);
}

// Same as handshakeMac in mcp/browser-extension.mjs: each side signs both
// nonces, its own last. The server's proof is checked before anything from
// it reaches the extension, so a program that took the pipe name first
// cannot pose as DSH.
const macWithSecret = (secret, role, theirNonce, ownNonce) => createHmac('sha256', secret)
  .update(['dsh-wincu-browser', role, theirNonce, ownNonce].join('\n')).digest('hex');
const sameMac = (given, expected) => {
  const a = Buffer.from(String(given ?? ''), 'hex'), b = Buffer.from(expected, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
};

let challenge = null, sent = null, activeAttempt = null;
function tryHello() {
  if (!pipe || !challenge || !extensionHello || !activeAttempt || activeAttempt.phase !== 'awaiting_hello') return;
  const attempt = activeAttempt;
  clearTimeout(attempt.helloTimer);
  attempt.helloTimer = null;
  const serverNonce = String(challenge);
  challenge = null;
  let secret;
  try {
    secret = readFileSync(config.secretFile);
    if (!secret.length) {
      const empty = new Error('empty secret');
      empty.code = 'EINVAL';
      throw empty;
    }
  } catch (error) {
    attempt.failure ??= { stage: 'secret', reason: 'secret_unreadable', errorCode: safeCode(error?.code, 'EIO') };
    pipe.destroy();
    return;
  }
  const nonce = randomBytes(32).toString('hex');
  const hostMac = macWithSecret(secret, 'host', serverNonce, nonce);
  const expectedServerMac = macWithSecret(secret, 'server', nonce, serverNonce);
  secret.fill(0);
  sent = { serverNonce, nonce, expectedServerMac };
  attempt.phase = 'awaiting_welcome';
  attempt.welcomeTimer = setTimeout(() => {
    attempt.welcomeTimer = null;
    if (!ready && activeAttempt === attempt && attempt.phase === 'awaiting_welcome') {
      attempt.failure ??= { stage: 'handshake', reason: 'server_auth_failed', errorCode: 'ETIMEDOUT' };
      pipe?.destroy();
    }
  }, HANDSHAKE_READ_MS);
  try {
    pipe.write(JSON.stringify({ type: 'hello', nonce, mac: hostMac, extension: extensionHello, hostPid: process.pid }) + '\n');
  } catch (error) {
    attempt.failure ??= { stage: 'handshake', reason: 'io_error', errorCode: safeCode(error?.code, 'EIO') };
    pipe.destroy();
  }
}

function connect() {
  let lines = '';
  const attempt = { connected: false, phase: 'connecting', failure: null, challengeTimer: null, helloTimer: null, welcomeTimer: null };
  activeAttempt = attempt;
  const clearTimers = () => {
    clearTimeout(attempt.challengeTimer); attempt.challengeTimer = null;
    clearTimeout(attempt.helloTimer); attempt.helloTimer = null;
    clearTimeout(attempt.welcomeTimer); attempt.welcomeTimer = null;
  };
  const socket = net.connect(config.pipe);
  socket.setEncoding('utf8');
  socket.on('connect', () => {
    attempt.connected = true;
    attempt.phase = 'awaiting_challenge';
    pipe = socket;
    attempt.challengeTimer = setTimeout(() => {
      attempt.challengeTimer = null;
      if (!ready && activeAttempt === attempt && attempt.phase === 'awaiting_challenge') {
        attempt.failure ??= { stage: 'handshake', reason: 'challenge_invalid', errorCode: 'ETIMEDOUT' };
        socket.destroy();
      }
    }, HANDSHAKE_READ_MS);
  });
  socket.on('data', chunk => {
    lines += chunk;
    for (let at = lines.indexOf('\n'); at >= 0; at = lines.indexOf('\n')) {
      const line = lines.slice(0, at); lines = lines.slice(at + 1);
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); } catch {
        if (!ready) attempt.failure ??= { stage: 'handshake', reason: attempt.phase === 'awaiting_welcome' ? 'server_auth_failed' : 'challenge_invalid', errorCode: 'EINVAL' };
        socket.destroy();
        return;
      }
      if (!message || typeof message !== 'object' || Array.isArray(message)) {
        if (!ready) {
          attempt.failure ??= { stage: 'handshake', reason: attempt.phase === 'awaiting_welcome' ? 'server_auth_failed' : 'challenge_invalid', errorCode: 'EINVAL' };
          socket.destroy();
        }
        return;
      }
      if (!ready) {
        if (attempt.phase === 'awaiting_challenge') {
          clearTimeout(attempt.challengeTimer); attempt.challengeTimer = null;
          if (message.type !== 'challenge' || typeof message.nonce !== 'string' || !message.nonce) {
            attempt.failure ??= { stage: 'handshake', reason: 'challenge_invalid' };
            socket.destroy();
            return;
          }
          challenge = message.nonce;
          attempt.phase = 'awaiting_hello';
          if (!extensionHello && !attempt.helloTimer) {
            attempt.helloTimer = setTimeout(() => {
              attempt.helloTimer = null;
              if (!ready && activeAttempt === attempt && attempt.phase === 'awaiting_hello') {
                attempt.failure ??= { stage: 'handshake', reason: 'extension_hello_timeout', errorCode: 'ETIMEDOUT' };
                socket.destroy();
              }
            }, HELLO_WAIT_MS);
          }
          tryHello();
        } else if (attempt.phase === 'awaiting_welcome') {
          clearTimeout(attempt.welcomeTimer); attempt.welcomeTimer = null;
          if (message.type === 'denied') {
            attempt.failure ??= { stage: 'handshake', reason: 'auth_denied' };
            socket.destroy();
            return;
          }
          if (message.type !== 'welcome' || !sent || !sameMac(message.mac, sent.expectedServerMac)) {
            attempt.failure ??= { stage: 'handshake', reason: 'server_auth_failed' };
            socket.destroy();
            return;
          }
          ready = true;
          attempt.phase = 'ready';
          reportConnected();
          for (const queued of toPipe.splice(0)) { try { socket.write(JSON.stringify(queued) + '\n'); } catch { } }
        } else {
          attempt.failure ??= { stage: 'handshake', reason: 'challenge_invalid' };
          socket.destroy();
          return;
        }
      } else {
        toExtension(message);
      }
    }
  });
  socket.on('error', error => {
    if (attempt.failure) return;
    const code = safeCode(error?.code, 'EIO');
    if (!attempt.connected) {
      const reason = (code === 'EACCES' || code === 'EPERM') ? 'access_denied'
        : code === 'ENOENT' ? 'waiting_for_dsh' : 'io_error';
      attempt.failure = { stage: 'connect', reason, errorCode: code };
    } else if (!ready) {
      const reason = (code === 'EACCES' || code === 'EPERM') ? 'access_denied'
        : (code === 'EPIPE' || code === 'ECONNRESET' || code === 'EOF') ? 'disconnected' : 'io_error';
      attempt.failure = { stage: 'handshake', reason, errorCode: code };
    } else {
      const reason = (code === 'EPIPE' || code === 'ECONNRESET' || code === 'EOF') ? 'disconnected' : 'io_error';
      attempt.failure = { stage: 'runtime', reason, errorCode: code };
    }
  });
  socket.on('close', () => {
    clearTimers();
    const wasReady = ready;
    const diag = attempt.failure ?? (
      wasReady ? { stage: 'runtime', reason: 'disconnected' }
        : !attempt.connected ? { stage: 'connect', reason: 'waiting_for_dsh' }
          : attempt.phase === 'awaiting_challenge' ? { stage: 'handshake', reason: 'challenge_invalid' }
            : { stage: 'handshake', reason: 'disconnected' }
    );
    if (activeAttempt === attempt) activeAttempt = null;
    pipe = null; ready = false; challenge = null; sent = null; toPipe.length = 0;
    if (wasReady) toExtension({ type: 'reset' });
    reportWaiting(diag);
    setTimeout(connect, RETRY_MS);
  });
}

process.stdin.on('data', chunk => {
  input = Buffer.concat([input, chunk]);
  while (input.length >= 4) {
    const size = input.readUInt32LE(0);
    if (size > 64 * 1024 * 1024) process.exit(1);
    if (input.length < 4 + size) break;
    const body = input.subarray(4, 4 + size).toString('utf8'); input = input.subarray(4 + size);
    try { fromExtension(JSON.parse(body)); } catch { }
  }
});
process.stdin.on('end', () => process.exit(0));
connect();
