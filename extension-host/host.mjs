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
import { appendFileSync, closeSync, fstatSync, lstatSync, opendirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST_DIR = path.dirname(fileURLToPath(import.meta.url));
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 5000;
const HELLO_WAIT_MS = 4000;
const HANDSHAKE_READ_MS = 5000;
const DIAG_REPEAT_INTERVAL_MS = 60000;
const DIAG_LOG_MAX_BYTES = 16384;
const DIAG_LOG_KEEP_LINES = 40;
const DIAG_LOG_MAX_LINE_CHARS = 512;
const VERSION_CACHE_TTL_MS = 5000;
// Chromium Native Messaging hard limit for Host -> Extension is 1 MiB (1,048,576 bytes).
// Guard at 950 KiB to prevent Chromium from force-killing the native host process.
const MAX_TO_EXTENSION_BYTES = 950 * 1024;
const MAX_FROM_EXTENSION_BYTES = 64 * 1024 * 1024;
const HANDSHAKE_LINE_MAX_CHARS = 64 * 1024;
const RUNTIME_LINE_MAX_CHARS = 4 * 1024 * 1024;
const MAX_TO_PIPE_ITEMS = 64;
const MAX_TO_PIPE_BYTES = 2 * 1024 * 1024;
const KNOWN_ERROR_CODES = new Set([
  'EACCES', 'EPERM', 'ENOENT', 'EISDIR', 'EBUSY', 'EPIPE',
  'ECONNRESET', 'ETIMEDOUT', 'EADDRINUSE', 'EINVAL', 'EIO', 'EOF',
  'EMSGSIZE', 'EOVERFLOW',
]);
const WIN32_ERROR_BY_CODE = Object.freeze({
  EACCES: 5,
  EPERM: 5,
  ENOENT: 2,
  EBUSY: 32,
  EPIPE: 109,
  ECONNRESET: 109,
  EOF: 109,
  ETIMEDOUT: 121,
});
function queryIsElevated() {
  if (process.platform !== 'win32') {
    return typeof process.getuid === 'function' ? process.getuid() === 0 : false;
  }
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  try {
    const dir = opendirSync(path.join(systemRoot, 'System32', 'config'));
    dir.closeSync();
    return true;
  } catch {
    return false;
  }
}
const IS_ELEVATED = queryIsElevated();
const BROWSER_PID = Number.isInteger(process.ppid) && process.ppid > 0 ? process.ppid : undefined;
const DEFAULT_HOST_SESSION_ID = `host-${process.pid}-${randomBytes(8).toString('hex')}`;
let extensionHello = null, pipe = null, ready = false;
let activeHostSessionId = DEFAULT_HOST_SESSION_ID;
let lastDiagKey = null, lastDiagWriteMs = -DIAG_REPEAT_INTERVAL_MS, suppressedDiagCount = 0;
let lastSentStateKey = null;
let retryDelayMs = RETRY_BASE_MS;
let reconnectTimer = null;
let wroteUnknownStatus = false;
let shuttingDown = false;
let cachedShippedVersion = undefined;
let cachedShippedVersionStatKey = null;
const toPipe = [];
let toPipeBytes = 0;

process.stdout.on('error', () => shutdown(0));

function safeCode(code, fallback) {
  if (typeof code === 'string' && KNOWN_ERROR_CODES.has(code)) return code;
  return fallback;
}

function safeWin32Error(raw, errorCode) {
  if (Number.isInteger(raw) && raw > 0 && raw <= 0xFFFF) return raw;
  if (process.platform === 'win32' && typeof errorCode === 'string' && Object.hasOwn(WIN32_ERROR_BY_CODE, errorCode)) {
    return WIN32_ERROR_BY_CODE[errorCode];
  }
  return undefined;
}

function browserLabel() {
  const product = typeof extensionHello?.product === 'string' ? extensionHello.product : '';
  if (/^(?:Edge|Edg\/)/.test(product)) return 'edge';
  if (/^Brave/.test(product)) return 'brave';
  if (/^Chromium/.test(product)) return 'chromium';
  if (/^Chrome/.test(product)) return 'chrome';
  if (/^Firefox/i.test(product)) return 'firefox';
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
      if (!acquireRotationLock(lockPath)) {
        // Under brief lock contention, avoid dropping critical diagnostics while file stays bounded.
        if (size < DIAG_LOG_MAX_BYTES * 2) appendFileSync(logPath, line + '\n', 'utf8');
        return;
      }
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
function recordDiagnostic(state, { stage, reason, errorCode, win32Error } = {}) {
  if (!isSafeWriteTarget(HOST_DIR, true)) return;
  const browser = browserLabel();
  const slot = browser ?? 'unknown';
  const code = safeCode(errorCode);
  const w32 = safeWin32Error(win32Error, code);
  const key = [state, stage ?? '', reason ?? '', code ?? '', w32 ?? '', slot].join('|');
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
    ...(BROWSER_PID ? { browserPid: BROWSER_PID } : {}),
    elevated: IS_ELEVATED,
    ...(browser ? { browser } : {}),
    state,
    ...(stage ? { stage } : {}),
    ...(reason ? { reason } : {}),
    ...(code ? { errorCode: code } : {}),
    ...(w32 ? { win32Error: w32 } : {}),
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

function encodeFrameBody(message) {
  return Buffer.from(JSON.stringify(message), 'utf8');
}

function buildFrame(body) {
  const head = Buffer.allocUnsafe(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

function sendDownstreamOversizeErrorToPipe(message, byteLength) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.id === undefined) return;
  if (!ready || !pipe || pipe.destroyed) return;
  try {
    pipe.write(JSON.stringify({
      id: message.id,
      error: {
        code: -32000,
        message: `HOST_FRAME_TOO_LARGE: downstream message (${byteLength} bytes) exceeds Chromium native messaging limit (${MAX_TO_EXTENSION_BYTES} bytes)`,
      },
    }) + '\n');
  } catch { }
}

function toExtension(message) {
  const body = encodeFrameBody(message);
  if (body.length > MAX_TO_EXTENSION_BYTES) {
    recordDiagnostic('waiting', { stage: 'runtime', reason: 'frame_too_large', errorCode: 'EMSGSIZE' });
    sendDownstreamOversizeErrorToPipe(message, body.length);
    return false;
  }
  try {
    process.stdout.write(buildFrame(body));
    return true;
  } catch {
    shutdown(0);
    return false;
  }
}

function toExtensionSync(message) {
  let body = encodeFrameBody(message);
  if (body.length > MAX_TO_EXTENSION_BYTES) {
    body = encodeFrameBody({
      type: 'state',
      state: 'waiting',
      stage: 'runtime',
      reason: 'frame_too_large',
      errorCode: 'EMSGSIZE',
      elevated: IS_ELEVATED,
      hostPid: process.pid,
      ...(BROWSER_PID ? { browserPid: BROWSER_PID } : {}),
    });
  }
  const frame = buildFrame(body);
  try {
    let offset = 0;
    while (offset < frame.length) offset += writeSync(1, frame, offset, frame.length - offset);
  } catch {
    try { process.stdout.write(frame); } catch { }
  }
}

function clearAttemptTimers(attempt) {
  if (!attempt) return;
  clearTimeout(attempt.challengeTimer); attempt.challengeTimer = null;
  clearTimeout(attempt.helloTimer); attempt.helloTimer = null;
  clearTimeout(attempt.welcomeTimer); attempt.welcomeTimer = null;
}

function shutdown(exitCode = 0, { diag = null, keepUnknownStatus = false } = {}) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (diag) {
    try { recordDiagnostic('waiting', diag); } catch { }
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (activeAttempt) {
    clearAttemptTimers(activeAttempt);
    activeAttempt = null;
  }
  if (pipe) {
    const currentPipe = pipe;
    pipe = null;
    try { currentPipe.removeAllListeners(); currentPipe.destroy(); } catch { }
  }
  ready = false;
  challenge = null;
  sent = null;
  toPipe.length = 0;
  toPipeBytes = 0;
  if (!keepUnknownStatus && wroteUnknownStatus) {
    try {
      const unknownLock = path.join(HOST_DIR, 'host-diag-unknown.lock');
      if (withFileLock(unknownLock, clearOwnUnknownStatus)) wroteUnknownStatus = false;
    } catch { }
  }
  process.exit(exitCode);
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
  const win32Error = safeWin32Error(error?.win32Error, errorCode);
  const diag = { stage: 'config', reason: 'config_unreadable', errorCode, ...(win32Error ? { win32Error } : {}) };
  recordDiagnostic('waiting', diag);
  toExtensionSync({
    type: 'state',
    state: 'waiting',
    ...diag,
    elevated: IS_ELEVATED,
    ...(BROWSER_PID ? { browserPid: BROWSER_PID } : {}),
    hostPid: process.pid,
  });
  process.exit(2);
}

const shippedVersion = () => {
  if (!config.extensionDir) return undefined;
  const manifestPath = path.join(config.extensionDir, 'manifest.json');
  try {
    const st = statSync(manifestPath, { bigint: true, throwIfNoEntry: false });
    if (!st) {
      cachedShippedVersion = undefined;
      cachedShippedVersionStatKey = null;
      return undefined;
    }
    const statKey = `${st.mtimeNs}:${st.size}`;
    if (statKey === cachedShippedVersionStatKey) return cachedShippedVersion;
    cachedShippedVersion = JSON.parse(readFileSync(manifestPath, 'utf8')).version;
    cachedShippedVersionStatKey = statKey;
  } catch {
    cachedShippedVersion = undefined;
    cachedShippedVersionStatKey = null;
  }
  return cachedShippedVersion;
};
const toState = (state, diag, extra = {}) => {
  const version = shippedVersion();
  const rawSid = typeof extra?.hostSessionId === 'string' && extra.hostSessionId.trim()
    ? extra.hostSessionId.trim().slice(0, 128)
    : activeHostSessionId;
  const hostSessionId = rawSid || undefined;
  const win32Error = safeWin32Error(diag?.win32Error, diag?.errorCode);
  const stateKey = JSON.stringify([
    state,
    diag?.stage ?? '',
    diag?.reason ?? '',
    diag?.errorCode ?? '',
    win32Error ?? '',
    version ?? '',
    hostSessionId ?? '',
    IS_ELEVATED ? 1 : 0,
  ]);
  if (state === 'waiting' && stateKey === lastSentStateKey) return;
  lastSentStateKey = stateKey;
  toExtension({
    type: 'state',
    state,
    ...(diag?.stage ? { stage: diag.stage } : {}),
    ...(diag?.reason ? { reason: diag.reason } : {}),
    ...(diag?.errorCode ? { errorCode: diag.errorCode } : {}),
    ...(win32Error ? { win32Error } : {}),
    elevated: IS_ELEVATED,
    ...(version ? { extensionVersion: version } : {}),
    ...(hostSessionId ? { hostSessionId } : {}),
    ...(BROWSER_PID ? { browserPid: BROWSER_PID } : {}),
    hostPid: process.pid,
  });
};

function reportConnected(extra = {}) {
  retryDelayMs = RETRY_BASE_MS;
  lastSentStateKey = null;
  recordDiagnostic('connected', { stage: 'connected' });
  toState('connected', { stage: 'connected' }, extra);
}

function reportWaiting(diag) {
  const code = safeCode(diag?.errorCode);
  const win32Error = safeWin32Error(diag?.win32Error, code);
  const safeDiag = {
    stage: diag?.stage ?? 'connect',
    reason: diag?.reason ?? 'waiting_for_dsh',
    ...(code ? { errorCode: code } : {}),
    ...(win32Error ? { win32Error } : {}),
  };
  recordDiagnostic('waiting', safeDiag);
  toState('waiting', safeDiag);
}

function scheduleReconnect() {
  if (shuttingDown || reconnectTimer || activeAttempt) return;
  const base = retryDelayMs;
  retryDelayMs = Math.min(Math.round(retryDelayMs * 2), RETRY_MAX_MS);
  const jitter = Math.round(base * (0.85 + Math.random() * 0.3));
  const waitMs = Math.min(RETRY_MAX_MS, Math.max(250, jitter));
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (!shuttingDown) connect();
  }, waitMs);
}

function enqueueToPipe(message) {
  const line = JSON.stringify(message);
  const bytes = Buffer.byteLength(line, 'utf8');
  if (bytes > MAX_TO_PIPE_BYTES || toPipe.length >= MAX_TO_PIPE_ITEMS || (toPipeBytes + bytes) > MAX_TO_PIPE_BYTES) {
    recordDiagnostic('waiting', { stage: 'runtime', reason: 'queue_overflow', errorCode: 'EOVERFLOW' });
    const dropped = toPipe.splice(0);
    toPipeBytes = 0;
    for (const item of dropped) {
      if (item.id !== undefined) {
        toExtension({
          id: item.id,
          error: {
            code: -32000,
            message: 'HOST_QUEUE_OVERFLOW: DSH pipe disconnected and outbound queue overflowed',
          },
        });
      }
    }
    if (message.id !== undefined) {
      toExtension({
        id: message.id,
        error: {
          code: -32000,
          message: 'HOST_QUEUE_OVERFLOW: DSH pipe disconnected and outbound queue is full',
        },
      });
    }
    return;
  }
  toPipe.push({ id: message.id, line, bytes });
  toPipeBytes += bytes;
}

function handlePipeWriteError(targetPipe, error) {
  const code = safeCode(error?.code, 'EPIPE');
  const reason = (code === 'EPIPE' || code === 'ECONNRESET' || code === 'EOF') ? 'disconnected' : 'io_error';
  const win32Error = safeWin32Error(error?.win32Error, code);
  const diag = { stage: 'runtime', reason, errorCode: code, ...(win32Error ? { win32Error } : {}) };
  if (activeAttempt && !activeAttempt.failure) {
    activeAttempt.failure = diag;
  }
  recordDiagnostic('waiting', diag);
  try { targetPipe?.destroy(); } catch { }
}

function fromExtension(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return;
  if (message.type === 'extension-hello') { extensionHello = message; tryHello(); return; }
  if (message.type === 'reconnect-now') {
    retryDelayMs = RETRY_BASE_MS;
    lastSentStateKey = null;
    if (ready) {
      reportConnected({ hostSessionId: activeHostSessionId });
    } else if (!activeAttempt) {
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      connect();
    }
    return;
  }
  if (message.type) return;
  if (ready && pipe && !pipe.destroyed) {
    try {
      pipe.write(JSON.stringify(message) + '\n');
    } catch (error) {
      handlePipeWriteError(pipe, error);
    }
  } else {
    enqueueToPipe(message);
  }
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
    pipe.write(JSON.stringify({
      type: 'hello',
      nonce,
      mac: hostMac,
      extension: extensionHello,
      hostPid: process.pid,
      hostSessionId: DEFAULT_HOST_SESSION_ID,
      ...(BROWSER_PID ? { browserPid: BROWSER_PID } : {}),
    }) + '\n');
  } catch (error) {
    attempt.failure ??= { stage: 'handshake', reason: 'io_error', errorCode: safeCode(error?.code, 'EIO') };
    pipe.destroy();
  }
}

function connect() {
  if (shuttingDown) return;
  let lines = '';
  const attempt = { connected: false, phase: 'connecting', failure: null, challengeTimer: null, helloTimer: null, welcomeTimer: null };
  activeAttempt = attempt;
  const socket = net.connect(config.pipe);
  pipe = socket;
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
    if (shuttingDown || socket.destroyed) return;
    lines += chunk;
    let start = 0;
    for (;;) {
      const at = lines.indexOf('\n', start);
      const maxLineChars = ready ? RUNTIME_LINE_MAX_CHARS : HANDSHAKE_LINE_MAX_CHARS;
      if (at < 0) {
        const pendingLen = lines.length - start;
        if (pendingLen > maxLineChars) {
          lines = '';
          if (!ready) {
            attempt.failure ??= {
              stage: 'handshake',
              reason: attempt.phase === 'awaiting_welcome' ? 'server_auth_failed' : 'challenge_invalid',
              errorCode: 'EMSGSIZE',
            };
          } else {
            attempt.failure ??= { stage: 'runtime', reason: 'frame_too_large', errorCode: 'EMSGSIZE' };
          }
          socket.destroy();
          return;
        }
        break;
      }
      const lineLen = at - start;
      if (lineLen > maxLineChars) {
        lines = '';
        if (!ready) {
          attempt.failure ??= {
            stage: 'handshake',
            reason: attempt.phase === 'awaiting_welcome' ? 'server_auth_failed' : 'challenge_invalid',
            errorCode: 'EMSGSIZE',
          };
        } else {
          attempt.failure ??= { stage: 'runtime', reason: 'frame_too_large', errorCode: 'EMSGSIZE' };
        }
        socket.destroy();
        return;
      }
      const line = lines.slice(start, at);
      start = at + 1;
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
          const serverSid = typeof message.hostSessionId === 'string' && message.hostSessionId.trim()
            ? message.hostSessionId.trim().slice(0, 128)
            : '';
          activeHostSessionId = serverSid || DEFAULT_HOST_SESSION_ID;
          reportConnected({ hostSessionId: activeHostSessionId });
          const flushed = toPipe.splice(0);
          toPipeBytes = 0;
          for (const queued of flushed) {
            try {
              socket.write(queued.line + '\n');
            } catch (error) {
              handlePipeWriteError(socket, error);
              break;
            }
          }
        } else {
          attempt.failure ??= { stage: 'handshake', reason: 'challenge_invalid' };
          socket.destroy();
          return;
        }
      } else {
        toExtension(message);
      }
    }
    if (start > 0) lines = start >= lines.length ? '' : lines.slice(start);
  });
  socket.on('error', error => {
    if (attempt.failure) return;
    const code = safeCode(error?.code, 'EIO');
    const win32Error = safeWin32Error(error?.win32Error, code);
    const w32Field = win32Error ? { win32Error } : {};
    if (!attempt.connected) {
      const reason = (code === 'EACCES' || code === 'EPERM') ? 'access_denied'
        : code === 'ENOENT' ? 'waiting_for_dsh' : 'io_error';
      attempt.failure = { stage: 'connect', reason, errorCode: code, ...w32Field };
    } else if (!ready) {
      const reason = (code === 'EACCES' || code === 'EPERM') ? 'access_denied'
        : (code === 'EPIPE' || code === 'ECONNRESET' || code === 'EOF') ? 'disconnected' : 'io_error';
      attempt.failure = { stage: 'handshake', reason, errorCode: code, ...w32Field };
    } else {
      const reason = (code === 'EPIPE' || code === 'ECONNRESET' || code === 'EOF') ? 'disconnected' : 'io_error';
      attempt.failure = { stage: 'runtime', reason, errorCode: code, ...w32Field };
    }
  });
  socket.on('close', () => {
    clearAttemptTimers(attempt);
    if (shuttingDown) return;
    const wasReady = ready;
    const diag = attempt.failure ?? (
      wasReady ? { stage: 'runtime', reason: 'disconnected' }
        : !attempt.connected ? { stage: 'connect', reason: 'waiting_for_dsh' }
          : attempt.phase === 'awaiting_challenge' ? { stage: 'handshake', reason: 'challenge_invalid' }
            : { stage: 'handshake', reason: 'disconnected' }
    );
    if (activeAttempt === attempt) activeAttempt = null;
    if (pipe === socket) pipe = null;
    ready = false; challenge = null; sent = null;
    if (wasReady) {
      toPipe.length = 0; toPipeBytes = 0;
      lastSentStateKey = null;
      retryDelayMs = RETRY_BASE_MS;
      toExtension({ type: 'reset' });
    }
    reportWaiting(diag);
    scheduleReconnect();
  });
}

// O(N) chunked stdin frame accumulator (eliminates O(N^2) Buffer.concat copies on large screenshots).
const stdinChunks = [];
let stdinOffset = 0;
let stdinBytes = 0;
let expectedFrameSize = null;

function readStdinBytes(count) {
  if (count === 0) return Buffer.alloc(0);
  const first = stdinChunks[0];
  const avail = first.length - stdinOffset;
  if (avail >= count) {
    const slice = first.subarray(stdinOffset, stdinOffset + count);
    stdinOffset += count;
    stdinBytes -= count;
    if (stdinOffset >= first.length) {
      stdinChunks.shift();
      stdinOffset = 0;
    }
    return slice;
  }
  const out = Buffer.allocUnsafe(count);
  let written = 0;
  while (written < count) {
    const head = stdinChunks[0];
    const take = Math.min(count - written, head.length - stdinOffset);
    head.copy(out, written, stdinOffset, stdinOffset + take);
    written += take;
    stdinOffset += take;
    stdinBytes -= take;
    if (stdinOffset >= head.length) {
      stdinChunks.shift();
      stdinOffset = 0;
    }
  }
  return out;
}

process.stdin.on('data', chunk => {
  if (shuttingDown) return;
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  if (!buf.length) return;
  stdinChunks.push(buf);
  stdinBytes += buf.length;
  for (;;) {
    if (expectedFrameSize === null) {
      if (stdinBytes < 4) break;
      const head = readStdinBytes(4);
      const size = head.readUInt32LE(0);
      if (size > MAX_FROM_EXTENSION_BYTES) {
        const diag = { stage: 'runtime', reason: 'frame_too_large', errorCode: 'EMSGSIZE' };
        recordDiagnostic('waiting', diag);
        toExtensionSync({
          type: 'state',
          state: 'waiting',
          ...diag,
          elevated: IS_ELEVATED,
          ...(BROWSER_PID ? { browserPid: BROWSER_PID } : {}),
          hostPid: process.pid,
          hostSessionId: activeHostSessionId,
        });
        shutdown(1, { keepUnknownStatus: true });
        return;
      }
      expectedFrameSize = size;
    }
    if (stdinBytes < expectedFrameSize) break;
    const bodyBuf = readStdinBytes(expectedFrameSize);
    expectedFrameSize = null;
    let parsed;
    try {
      parsed = JSON.parse(bodyBuf.toString('utf8'));
    } catch {
      recordDiagnostic('waiting', { stage: 'runtime', reason: 'invalid_extension_frame', errorCode: 'EINVAL' });
      continue;
    }
    try { fromExtension(parsed); } catch { }
  }
});
process.stdin.on('end', () => shutdown(0));
process.stdin.on('close', () => shutdown(0));
process.stdin.on('error', error => shutdown(0, {
  diag: { stage: 'runtime', reason: 'stdin_error', errorCode: safeCode(error?.code, 'EIO') },
}));
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
process.on('uncaughtException', error => {
  const diag = { stage: 'runtime', reason: 'host_exception', errorCode: safeCode(error?.code, 'EIO') };
  try {
    recordDiagnostic('waiting', diag);
    toExtensionSync({
      type: 'state',
      state: 'waiting',
      ...diag,
      elevated: IS_ELEVATED,
      ...(BROWSER_PID ? { browserPid: BROWSER_PID } : {}),
      hostPid: process.pid,
      hostSessionId: activeHostSessionId,
    });
  } catch { }
  shutdown(3, { keepUnknownStatus: true });
});
connect();
