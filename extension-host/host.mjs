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
import { appendFileSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST_DIR = path.dirname(fileURLToPath(import.meta.url));
const RETRY_MS = 2000;
const HELLO_WAIT_MS = 4000;
const DIAG_REPEAT_INTERVAL_MS = 60000;
const DIAG_LOG_MAX_BYTES = 16384;
const DIAG_LOG_KEEP_LINES = 40;
let extensionHello = null, pipe = null, ready = false, input = Buffer.alloc(0);
let lastDiagKey = null, lastDiagWriteMs = -DIAG_REPEAT_INTERVAL_MS, suppressedDiagCount = 0;
const toPipe = [];

process.stdout.on('error', () => process.exit(0));

function safeCode(code) {
  return typeof code === 'string' && /^[A-Z0-9_]{2,32}$/.test(code) ? code : undefined;
}

function browserLabel() {
  const product = typeof extensionHello?.product === 'string' ? extensionHello.product : '';
  if (/^(?:Edge|Edg\/)/.test(product)) return 'edge';
  if (/^Brave/.test(product)) return 'brave';
  if (/^Chromium/.test(product)) return 'chromium';
  if (/^Chrome/.test(product)) return 'chrome';
  return undefined;
}

function isSymlink(file) {
  try { return lstatSync(file).isSymbolicLink(); } catch { return false; }
}

function writeAtomicText(target, text) {
  if (isSymlink(target)) return;
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text, 'utf8');
    try { renameSync(tmp, target); } catch {
      if (!isSymlink(target)) writeFileSync(target, text, 'utf8');
    }
  } catch { } finally {
    try { rmSync(tmp, { force: true }); } catch { }
  }
}

function appendBoundedLog(logPath, line) {
  if (isSymlink(logPath)) return;
  try {
    let size = 0;
    try { size = lstatSync(logPath).size; } catch { }
    if (size >= DIAG_LOG_MAX_BYTES) {
      const existing = readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean);
      const kept = existing.slice(-(DIAG_LOG_KEEP_LINES - 1));
      kept.push(line);
      writeAtomicText(logPath, kept.join('\n') + '\n');
      return;
    }
    appendFileSync(logPath, line + '\n', 'utf8');
  } catch { }
}

// Only finite status codes and timestamps enter disk diagnostics; never
// paths, secrets, nonces, MACs, user agents or raw error messages.
function recordDiagnostic(state, { stage, reason, errorCode } = {}) {
  const browser = browserLabel();
  const code = safeCode(errorCode);
  const key = [state, stage ?? '', reason ?? '', code ?? '', browser ?? ''].join('|');
  const now = Date.now();
  const changed = key !== lastDiagKey;
  if (!changed && (now - lastDiagWriteMs) < DIAG_REPEAT_INTERVAL_MS) {
    suppressedDiagCount++;
    return;
  }
  const repeats = suppressedDiagCount;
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
  writeAtomicText(path.join(HOST_DIR, 'host-status.json'), line + '\n');
  appendBoundedLog(path.join(HOST_DIR, 'host-diagnostics.log'), line);
}

function toExtension(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const head = Buffer.alloc(4); head.writeUInt32LE(body.length);
  try { process.stdout.write(Buffer.concat([head, body])); } catch { process.exit(0); }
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
  const errorCode = safeCode(error?.code) ?? 'EINVAL';
  const diag = { stage: 'config', reason: 'config_unreadable', errorCode };
  recordDiagnostic('waiting', diag);
  toExtension({ type: 'state', state: 'waiting', ...diag });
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
  const safeDiag = {
    stage: diag?.stage ?? 'connect',
    reason: diag?.reason ?? 'waiting_for_dsh',
    ...(safeCode(diag?.errorCode) ? { errorCode: safeCode(diag.errorCode) } : {}),
  };
  recordDiagnostic('waiting', safeDiag);
  toState('waiting', safeDiag);
}

function fromExtension(message) {
  if (message?.type === 'extension-hello') { extensionHello = message; tryHello(); return; }
  if (message?.type) return;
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
  if (!pipe || !challenge || !extensionHello || !activeAttempt) return;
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
    attempt.failure ??= { stage: 'secret', reason: 'secret_unreadable', errorCode: safeCode(error?.code) ?? 'EIO' };
    pipe.destroy();
    return;
  }
  const nonce = randomBytes(32).toString('hex');
  const hostMac = macWithSecret(secret, 'host', serverNonce, nonce);
  const expectedServerMac = macWithSecret(secret, 'server', nonce, serverNonce);
  secret.fill(0);
  sent = { serverNonce, nonce, expectedServerMac };
  try {
    pipe.write(JSON.stringify({ type: 'hello', nonce, mac: hostMac, extension: extensionHello, hostPid: process.pid }) + '\n');
  } catch (error) {
    attempt.failure ??= { stage: 'handshake', reason: 'io_error', errorCode: safeCode(error?.code) ?? 'EIO' };
    pipe.destroy();
  }
}

function connect() {
  let lines = '';
  const attempt = { connected: false, failure: null, helloTimer: null };
  activeAttempt = attempt;
  const socket = net.connect(config.pipe);
  socket.setEncoding('utf8');
  socket.on('connect', () => {
    attempt.connected = true;
    pipe = socket;
  });
  socket.on('data', chunk => {
    lines += chunk;
    for (let at = lines.indexOf('\n'); at >= 0; at = lines.indexOf('\n')) {
      const line = lines.slice(0, at); lines = lines.slice(at + 1);
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); } catch {
        if (!ready) attempt.failure ??= { stage: 'handshake', reason: sent ? 'server_auth_failed' : 'challenge_invalid', errorCode: 'EINVAL' };
        socket.destroy();
        return;
      }
      if (!ready && message.type === 'challenge') {
        if (typeof message.nonce !== 'string' || !message.nonce) {
          attempt.failure ??= { stage: 'handshake', reason: 'challenge_invalid', errorCode: 'EINVAL' };
          socket.destroy();
          return;
        }
        challenge = message.nonce;
        if (!extensionHello && !attempt.helloTimer) {
          attempt.helloTimer = setTimeout(() => {
            attempt.helloTimer = null;
            if (!ready && !sent && activeAttempt === attempt) {
              attempt.failure ??= { stage: 'handshake', reason: 'extension_hello_timeout', errorCode: 'ETIMEDOUT' };
              socket.destroy();
            }
          }, HELLO_WAIT_MS);
        }
        tryHello();
      } else if (!ready && message.type === 'welcome') {
        if (!sent || !sameMac(message.mac, sent.expectedServerMac)) {
          attempt.failure ??= { stage: 'handshake', reason: 'server_auth_failed' };
          socket.destroy();
          return;
        }
        ready = true;
        reportConnected();
        for (const queued of toPipe.splice(0)) { try { socket.write(JSON.stringify(queued) + '\n'); } catch { } }
      } else if (!ready && message.type === 'denied') {
        attempt.failure ??= { stage: 'handshake', reason: 'auth_denied' };
        socket.destroy();
        return;
      } else if (!ready) {
        attempt.failure ??= { stage: 'handshake', reason: sent ? 'server_auth_failed' : 'challenge_invalid' };
        socket.destroy();
        return;
      } else {
        toExtension(message);
      }
    }
  });
  socket.on('error', error => {
    if (attempt.failure) return;
    const code = safeCode(error?.code);
    if (!attempt.connected) {
      const reason = (code === 'EACCES' || code === 'EPERM') ? 'access_denied'
        : code === 'ENOENT' ? 'waiting_for_dsh' : 'io_error';
      attempt.failure = { stage: 'connect', reason, ...(code ? { errorCode: code } : {}) };
    } else if (!ready) {
      const reason = (code === 'EACCES' || code === 'EPERM') ? 'access_denied' : 'io_error';
      attempt.failure = { stage: 'handshake', reason, ...(code ? { errorCode: code } : {}) };
    } else {
      const reason = (code === 'EPIPE' || code === 'ECONNRESET' || code === 'EOF') ? 'disconnected' : 'io_error';
      attempt.failure = { stage: 'runtime', reason, ...(code ? { errorCode: code } : {}) };
    }
  });
  socket.on('close', () => {
    clearTimeout(attempt.helloTimer);
    attempt.helloTimer = null;
    const wasReady = ready;
    const diag = attempt.failure ?? (
      wasReady ? { stage: 'runtime', reason: 'disconnected' }
        : !attempt.connected ? { stage: 'connect', reason: 'waiting_for_dsh' }
          : !sent && !challenge ? { stage: 'handshake', reason: 'challenge_invalid' }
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
