// Node-side Primary/Secondary multi-session Named Pipe broker with mutual HMAC
// authentication, strict per-hostSessionId Per-Tab mutex & borrow isolation,
// zero-retry failover (EXTENSION_BROKER_FAILOVER), and legacy pipe detection
// (EXTENSION_PIPE_HELD_BY_OTHER_SESSION).
import net from 'node:net';
import { isTabLeaseConflict } from './browser-errors.mjs';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { CURATED_HARNESS_BRANDS, RESERVED_DSH_NAME_RE, sanitizeDisplayName, validateHarnessId } from './harness-brand.mjs';

export function sanitizeBrokerHostIdentity(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  let validId = '';
  if (typeof raw.id === 'string' && raw.id.trim()) {
    try {
      validId = validateHarnessId(raw.id.trim().toLowerCase());
    } catch {
      validId = '';
    }
  }
  const hasRawName = typeof raw.name === 'string' && raw.name.trim().length > 0;
  const cleanName = sanitizeDisplayName(raw.name, 32);
  if (hasRawName && !cleanName) return null;
  const hasRawShort = typeof raw.shortName === 'string' && raw.shortName.trim().length > 0;
  const cleanShort = sanitizeDisplayName(raw.shortName, 16);
  if (hasRawShort && !cleanShort) return null;

  const curated = validId && Object.hasOwn(CURATED_HARNESS_BRANDS, validId)
    ? CURATED_HARNESS_BRANDS[validId]
    : null;
  if (curated) {
    if (curated.id === 'dsh') {
      return Object.freeze({ id: 'dsh', name: curated.name, shortName: curated.shortName, custom: false });
    }
    if ((cleanName && RESERVED_DSH_NAME_RE.test(cleanName)) || (cleanShort && RESERVED_DSH_NAME_RE.test(cleanShort))) {
      return null;
    }
    const name = cleanName || curated.name;
    const shortName = cleanShort || (cleanName ? cleanName.slice(0, 16) : curated.shortName);
    const custom = Boolean((cleanName && cleanName !== curated.name) || (cleanShort && cleanShort !== curated.shortName));
    return Object.freeze({ id: curated.id, name, shortName, custom });
  }
  if ((cleanName && RESERVED_DSH_NAME_RE.test(cleanName)) || (cleanShort && RESERVED_DSH_NAME_RE.test(cleanShort))) {
    return null;
  }
  if (!validId && !cleanName) return null;
  const resolvedId = validId || 'wincu';
  const resolvedName = cleanName || resolvedId;
  const resolvedShort = cleanShort || resolvedName.slice(0, 16);
  return Object.freeze({ id: resolvedId, name: resolvedName, shortName: resolvedShort, custom: true });
}

export const BROKER_VERSION = 1;
const DEFAULT_HELLO_TIMEOUT_MS = 5000;
const DEFAULT_TAB_LOCK_TTL_MS = 30000;

export const BROKER_ERROR_CODES = Object.freeze({
  EXTENSION_BROKER_FAILOVER: 'EXTENSION_BROKER_FAILOVER',
  EXTENSION_PIPE_HELD_BY_OTHER_SESSION: 'EXTENSION_PIPE_HELD_BY_OTHER_SESSION',
  TAB_LEASED_BY_OTHER_SESSION: 'TAB_LEASED_BY_OTHER_SESSION',
  BROKER_COMMAND_TIMEOUT: 'BROKER_COMMAND_TIMEOUT',
  AUTH_DENIED: 'AUTH_DENIED',
  SERVER_AUTH_FAILED: 'SERVER_AUTH_FAILED',
  HELLO_TIMEOUT: 'HELLO_TIMEOUT',
  INVALID_SECRET: 'INVALID_SECRET',
  BROKER_CLOSED: 'BROKER_CLOSED',
});

export function extractBorrowedTabIds(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return [];
  if (result.ok === false || result.status === 'denied') return [];
  const ids = new Set();
  const collectItem = item => {
    if (Number.isInteger(item) && item > 0) {
      ids.add(item);
      return;
    }
    if (!item || typeof item !== 'object') return;
    if (item.ok === false || item.granted === false || item.denied === true) return;
    if (item.status === 'denied' || item.status === 'pending' || item.status === 'rejected') return;
    const candidate = item.tabId ?? item.id;
    if (Number.isInteger(candidate) && candidate > 0) ids.add(candidate);
  };
  const collectList = list => {
    if (!Array.isArray(list)) return;
    for (const item of list) collectItem(item);
  };
  // Explicit granted / borrowed fields are honored even on partial 'pending' results.
  collectList(result.grantedTabs);
  collectList(result.granted);
  collectList(result.borrowed);
  collectList(result.borrowedTabs);
  collectList(result.borrowedTabIds);
  collectList(result.approvedTabIds);
  if (result.status !== 'pending') {
    if (Number.isInteger(result.tabId) && result.tabId > 0) ids.add(result.tabId);
    collectList(result.tabIds);
    collectList(result.tabs);
  }
  return [...ids];
}

export function extractReturnedTabIds(result, params) {
  const ids = new Set();
  const collectList = list => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (Number.isInteger(item) && item > 0) ids.add(item);
      else if (item && typeof item === 'object') {
        const candidate = item.tabId ?? item.id;
        if (Number.isInteger(candidate) && candidate > 0) ids.add(candidate);
      }
    }
  };
  const hasExplicitField = Boolean(
    result && typeof result === 'object' && !Array.isArray(result) && (
      Object.hasOwn(result, 'returnedTabIds') ||
      Object.hasOwn(result, 'returned') ||
      Object.hasOwn(result, 'returnedTabs') ||
      Object.hasOwn(result, 'tabIds') ||
      Object.hasOwn(result, 'tabs') ||
      Object.hasOwn(result, 'tabId')
    ),
  );
  if (hasExplicitField) {
    collectList(result.returnedTabIds);
    collectList(result.returned);
    collectList(result.returnedTabs);
    collectList(result.tabIds);
    collectList(result.tabs);
    if (Number.isInteger(result.tabId) && result.tabId > 0) ids.add(result.tabId);
    return [...ids];
  }
  if (result?.ok !== false && params && typeof params === 'object') {
    collectList(params.tabIds);
    if (Number.isInteger(params.tabId) && params.tabId > 0) ids.add(params.tabId);
  }
  return [...ids];
}

export function brokerFailure(err) {
  return isTabLeaseConflict(err)
    ? { errorCode: BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION, error: 'Tab in use by another session.' }
    : { errorCode: err?.code || 'COMMAND_FAILED', error: err?.message || String(err) };
}

function makeBrokerError(code, message, extra = {}) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

export function brokerHandshakeMac(secret, role, theirNonce, ownNonce) {
  return createHmac('sha256', secret)
    .update(['dsh-wincu-browser', role, theirNonce, ownNonce].join('\n'))
    .digest('hex');
}

function sameMac(given, expected) {
  if (typeof given !== 'string' || typeof expected !== 'string') return false;
  if (!/^[0-9a-f]+$/i.test(given) || !/^[0-9a-f]+$/i.test(expected)) return false;
  const a = Buffer.from(given, 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

export function readVerifiedSecretFile(secretFile) {
  const dirSt = lstatSync(path.dirname(secretFile), { throwIfNoEntry: false });
  if (!dirSt || dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
    const err = makeBrokerError(BROKER_ERROR_CODES.INVALID_SECRET, 'Secret parent directory is missing or unsafe.');
    err.fsCode = 'EINVAL';
    throw err;
  }
  const st = lstatSync(secretFile, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile() || st.size !== 32) {
    const err = makeBrokerError(BROKER_ERROR_CODES.INVALID_SECRET, 'Secret file must be a regular 32-byte file.');
    err.fsCode = !st ? 'ENOENT' : (st.isDirectory() ? 'EISDIR' : 'EINVAL');
    throw err;
  }
  const raw = readFileSync(secretFile);
  if (raw.length !== 32) {
    const err = makeBrokerError(BROKER_ERROR_CODES.INVALID_SECRET, 'Secret file must be exactly 32 bytes.');
    err.fsCode = 'EINVAL';
    throw err;
  }
  return raw;
}

function resolveSecretBytes(secret, secretFile) {
  if (Buffer.isBuffer(secret)) {
    if (!secret.length) throw makeBrokerError(BROKER_ERROR_CODES.INVALID_SECRET, 'Empty secret buffer.');
    return Buffer.from(secret);
  }
  if (typeof secret === 'string' && secret.length > 0) {
    return Buffer.from(secret, 'utf8');
  }
  if (typeof secretFile === 'string' && secretFile.length > 0) {
    return readVerifiedSecretFile(secretFile);
  }
  throw makeBrokerError(BROKER_ERROR_CODES.INVALID_SECRET, 'A non-empty secret or secretFile is required.');
}

function createLineReader(stream, onLine, initialBuffer = '') {
  let buffer = typeof initialBuffer === 'string' ? initialBuffer : '';
  const drain = () => {
    for (let idx = buffer.indexOf('\n'); idx >= 0; idx = buffer.indexOf('\n')) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (line.trim()) onLine(line);
    }
  };
  const onData = chunk => {
    buffer += chunk;
    drain();
  };
  stream.on('data', onData);
  if (buffer) queueMicrotask(drain);
  return () => stream.off('data', onData);
}

export function createExtensionBroker({
  pipePath,
  secret,
  secretFile,
  hostSessionId = `session-${randomBytes(6).toString('hex')}`,
  hostIdentity = null,
  secondaryOnly = false,
  onSecondaryAttach = () => {},
  onPrimaryFailover = () => {},
  onBrokerEvent = () => {},
  onCommand = async () => ({ ok: true }),
  onBrowser = () => {},
  onStatus = () => {},
  onError = () => {},
  helloTimeoutMs = DEFAULT_HELLO_TIMEOUT_MS,
  tabLockTtlMs = DEFAULT_TAB_LOCK_TTL_MS,
  now = () => Date.now(),
} = {}) {
  if (typeof pipePath !== 'string' || !pipePath.trim()) {
    throw new Error('pipePath is required.');
  }
  const ownSessionId = String(hostSessionId || '').trim() || `session-${randomBytes(6).toString('hex')}`;
  let ownHostIdentity = sanitizeBrokerHostIdentity(hostIdentity);

  let role = 'idle';
  let closed = false;
  let server = null;
  let secondarySocket = null;
  let nextCmdId = 1;

  // Primary state
  const secondaryClients = new Map(); // hostSessionId -> stream
  const openSockets = new Set();
  const tabLocks = new Map(); // tabId -> { hostSessionId, acquiredAt, expiresAt }
  const borrowedTabsBySession = new Map(); // hostSessionId -> Set<tabId>

  // Secondary state
  const pendingCommands = new Map(); // id -> { resolve, reject, isWrite, tabId, method }

  function pruneExpiredLocks() {
    const nowMs = now();
    for (const [tabId, lock] of tabLocks.entries()) {
      if (lock.expiresAt <= nowMs) tabLocks.delete(tabId);
    }
  }

  function otherSessionBorrowedTab(sessionId, tabId) {
    for (const [owner, set] of borrowedTabsBySession.entries()) {
      if (owner !== sessionId && set.has(tabId)) return owner;
    }
    return null;
  }

  function registerBorrowedTab(sessionId, tabId) {
    if (!Number.isInteger(tabId) || tabId <= 0) throw new Error('Valid positive integer tabId is required.');
    const sid = String(sessionId || ownSessionId);
    const conflictingOwner = otherSessionBorrowedTab(sid, tabId);
    if (conflictingOwner) {
      return { ok: false, errorCode: BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION, owner: conflictingOwner };
    }
    let set = borrowedTabsBySession.get(sid);
    if (!set) {
      set = new Set();
      borrowedTabsBySession.set(sid, set);
    }
    set.add(tabId);
    return { ok: true, hostSessionId: sid, tabId };
  }

  function unregisterBorrowedTab(sessionId, tabId) {
    const set = borrowedTabsBySession.get(String(sessionId || ownSessionId));
    if (!set) return false;
    return set.delete(tabId);
  }

  function canSessionUseBorrowedTab(sessionId, tabId) {
    const set = borrowedTabsBySession.get(String(sessionId || ''));
    return Boolean(set && set.has(tabId));
  }

  function acquireTabLock(sessionId, tabId, ttlMs = tabLockTtlMs) {
    pruneExpiredLocks();
    const sid = String(sessionId || ownSessionId);
    const borrowOwner = otherSessionBorrowedTab(sid, tabId);
    if (borrowOwner) {
      return {
        ok: false,
        errorCode: BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION,
        owner: borrowOwner,
        reason: 'borrowed_by_other_session',
      };
    }
    const existing = tabLocks.get(tabId);
    if (existing && existing.hostSessionId !== sid) {
      return {
        ok: false,
        errorCode: BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION,
        owner: existing.hostSessionId,
        reason: 'locked_by_other_session',
      };
    }
    const nowMs = now();
    const lease = {
      hostSessionId: sid,
      acquiredAt: existing ? existing.acquiredAt : nowMs,
      expiresAt: nowMs + Math.max(1000, Number.isFinite(ttlMs) ? ttlMs : tabLockTtlMs),
    };
    tabLocks.set(tabId, lease);
    return { ok: true, lease: { ...lease } };
  }

  function releaseTabLock(sessionId, tabId) {
    const sid = String(sessionId || ownSessionId);
    const existing = tabLocks.get(tabId);
    if (!existing || existing.hostSessionId !== sid) return false;
    tabLocks.delete(tabId);
    return true;
  }

  function releaseAllForSession(sessionId) {
    for (const [tabId, lock] of tabLocks.entries()) {
      if (lock.hostSessionId === sessionId) tabLocks.delete(tabId);
    }
    borrowedTabsBySession.delete(sessionId);
  }

  async function executePrimaryCommand(sessionId, cmd) {
    const tabId = cmd?.tabId;
    if (Number.isInteger(tabId)) {
      const lockRes = acquireTabLock(sessionId, tabId);
      if (!lockRes.ok) {
        throw makeBrokerError(
          BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION,
          `Tab ${tabId} is locked or borrowed by another session.`,
          { reason: lockRes.reason },
        );
      }
    }
    if (cmd?.method === 'DSH.requestTabBorrow') {
      const candidateIds = [];
      if (Array.isArray(cmd?.params?.tabs)) {
        for (const item of cmd.params.tabs) {
          const candidateId = Number.isInteger(item) ? item : item?.tabId;
          if (Number.isInteger(candidateId) && candidateId > 0) candidateIds.push(candidateId);
        }
      }
      if (Array.isArray(cmd?.params?.tabIds)) {
        for (const candidateId of cmd.params.tabIds) {
          if (Number.isInteger(candidateId) && candidateId > 0) candidateIds.push(candidateId);
        }
      }
      if (Number.isInteger(cmd?.params?.tabId) && cmd.params.tabId > 0) {
        candidateIds.push(cmd.params.tabId);
      }
      for (const candidateId of candidateIds) {
        const conflict = otherSessionBorrowedTab(sessionId, candidateId);
        if (conflict) {
          throw makeBrokerError(
            BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION,
            `Tab ${candidateId} is already borrowed by another session.`,
            { reason: 'borrowed_by_other_session' },
          );
        }
      }
    }
    const cleanParams = cmd?.params && typeof cmd.params === 'object' && !Array.isArray(cmd.params)
      ? (() => { const copy = { ...cmd.params }; delete copy.hostSessionId; return copy; })()
      : cmd?.params;
    // Always bind the authenticated sessionId; never trust caller-supplied hostSessionId spoofing.
    const result = await onCommand({
      ...cmd,
      params: cleanParams,
      hostSessionId: sessionId,
    });
    if (cmd?.method === 'DSH.requestTabBorrow') {
      for (const borrowedId of extractBorrowedTabIds(result)) {
        registerBorrowedTab(sessionId, borrowedId);
      }
    } else if (cmd?.method === 'DSH.returnTaskTabs') {
      for (const returnedId of extractReturnedTabIds(result, cleanParams)) {
        unregisterBorrowedTab(sessionId, returnedId);
        releaseTabLock(sessionId, returnedId);
      }
    }
    return result;
  }

  function attachSecondaryStreamOnPrimary(stream, secondarySessionId, initialRemainder, peerIdentity = null) {
    secondaryClients.set(secondarySessionId, stream);
    const cleanupSession = () => {
      if (secondaryClients.get(secondarySessionId) === stream) {
        secondaryClients.delete(secondarySessionId);
      }
      releaseAllForSession(secondarySessionId);
    };
    stream.once('close', cleanupSession);
    stream.once('error', () => {});

    const handleLine = async line => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'broker-release-tab' && Number.isInteger(msg.tabId)) {
        releaseTabLock(secondarySessionId, msg.tabId);
        return;
      }
      if (msg.type !== 'broker-command') return;
      const cmdId = msg.id;
      try {
        const result = await executePrimaryCommand(secondarySessionId, {
          tabId: msg.tabId,
          ...(typeof msg.sessionId === 'string' && msg.sessionId ? { sessionId: msg.sessionId } : {}),
          ...(typeof msg.browserId === 'string' && msg.browserId ? { browserId: msg.browserId } : {}),
          ...(Number.isFinite(msg.timeoutMs) ? { timeoutMs: msg.timeoutMs } : {}),
          method: msg.method,
          params: msg.params,
          isWrite: Boolean(msg.isWrite),
        });
        if (!closed && !stream.destroyed) {
          stream.write(JSON.stringify({ type: 'broker-response', id: cmdId, ok: true, result }) + '\n');
        }
      } catch (err) {
        if (!closed && !stream.destroyed) {
          stream.write(JSON.stringify({
            type: 'broker-response',
            id: cmdId,
            ok: false,
            ...brokerFailure(err),
          }) + '\n');
        }
      }
    };

    createLineReader(stream, line => { void handleLine(line); }, initialRemainder || '');

    try {
      onSecondaryAttach({ hostSessionId: secondarySessionId, socket: stream, ...(peerIdentity ? { hostIdentity: peerIdentity } : {}) });
    } catch { /* caller callback error isolated */ }
  }

  function handleIncomingPrimaryConnection(stream) {
    openSockets.add(stream);
    stream.once('close', () => openSockets.delete(stream));
    stream.on('error', () => {});
    stream.setEncoding('utf8');

    const serverNonce = randomBytes(32).toString('hex');
    let buffer = '';
    let settled = false;

    const finish = () => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      stream.off('data', onData);
      stream.off('close', onEarlyEnd);
      stream.off('error', onEarlyEnd);
      return true;
    };
    const onEarlyEnd = () => { finish(); };
    stream.once('close', onEarlyEnd);
    stream.once('error', onEarlyEnd);

    const timer = setTimeout(() => {
      if (!finish()) return;
      stream.destroy();
    }, helloTimeoutMs);
    timer.unref?.();

    const onData = chunk => {
      buffer += chunk;
      const idx = buffer.indexOf('\n');
      if (idx < 0) {
        if (buffer.length > 65536 && finish()) stream.destroy();
        return;
      }
      if (idx > 65536) {
        if (finish()) stream.destroy();
        return;
      }
      if (!finish()) return;

      const rest = buffer.slice(idx + 1);
      let hello;
      try {
        hello = JSON.parse(buffer.slice(0, idx));
        if (!hello || typeof hello !== 'object' || Array.isArray(hello)) throw new Error('invalid');
      } catch {
        stream.end(JSON.stringify({ type: 'denied', reason: 'hello_invalid' }) + '\n');
        return;
      }

      let secretBytes;
      try {
        secretBytes = resolveSecretBytes(secret, secretFile);
      } catch {
        stream.end(JSON.stringify({ type: 'denied', reason: 'secret_unreadable' }) + '\n');
        return;
      }

      const peerNonce = typeof hello.nonce === 'string' && /^[0-9a-f]{64}$/.test(hello.nonce) ? hello.nonce : null;
      if (hello.type === 'hello' && hello.role === 'secondary') {
        const peerSessionId = typeof hello.hostSessionId === 'string' && hello.hostSessionId.trim()
          ? hello.hostSessionId.trim().slice(0, 128)
          : '';
        const macOk = Boolean(peerNonce) &&
          Boolean(peerSessionId) &&
          peerSessionId !== ownSessionId &&
          !secondaryClients.has(peerSessionId) &&
          sameMac(hello.mac, brokerHandshakeMac(secretBytes, 'secondary', serverNonce, peerNonce));
        if (!macOk) {
          secretBytes.fill(0);
          stream.end(JSON.stringify({ type: 'denied', reason: 'auth_denied' }) + '\n');
          return;
        }
        const peerIdentity = sanitizeBrokerHostIdentity(hello.hostIdentity);
        const serverMac = brokerHandshakeMac(secretBytes, 'server-secondary', peerNonce, serverNonce);
        secretBytes.fill(0);
        stream.write(JSON.stringify({
          type: 'welcome',
          role: 'secondary',
          brokerVersion: BROKER_VERSION,
          browserProxy: false,
          hostSessionId: peerSessionId,
          mac: serverMac,
        }) + '\n');
        attachSecondaryStreamOnPrimary(stream, peerSessionId, rest, peerIdentity);
        return;
      }

      // Standard extension host handshake compatibility
      const hostOk = hello.type === 'hello' &&
        Boolean(peerNonce) &&
        sameMac(hello.mac, brokerHandshakeMac(secretBytes, 'host', serverNonce, peerNonce));
      if (!hostOk) {
        secretBytes.fill(0);
        stream.end(JSON.stringify({ type: 'denied', reason: 'auth_denied' }) + '\n');
        return;
      }
      const serverMac = brokerHandshakeMac(secretBytes, 'server', peerNonce, serverNonce);
      secretBytes.fill(0);
      stream.write(JSON.stringify({ type: 'welcome', mac: serverMac, hostSessionId: ownSessionId }) + '\n');
      try {
        onBrowser({ socket: stream, hello, remainder: rest });
      } catch { /* isolate callback */ }
    };

    stream.on('data', onData);
    stream.write(JSON.stringify({
      type: 'challenge',
      nonce: serverNonce,
      brokerVersion: BROKER_VERSION,
      supportsSecondary: true,
    }) + '\n');
  }

  function failAllInFlightOnFailover() {
    if (!pendingCommands.size) {
      if (!closed) {
        try {
          onPrimaryFailover({ hostSessionId: ownSessionId, abortedCommandIds: [], abortedWriteCount: 0 });
        } catch { /* ignore */ }
      }
      return;
    }
    const entries = [...pendingCommands.entries()];
    pendingCommands.clear();
    const abortedCommandIds = [];
    let abortedWriteCount = 0;
    for (const [id, entry] of entries) {
      clearTimeout(entry.timer);
      abortedCommandIds.push(id);
      if (entry.isWrite) abortedWriteCount += 1;
      // NEVER auto-resend in-flight commands (especially writes) across failover.
      entry.reject(makeBrokerError(
        BROKER_ERROR_CODES.EXTENSION_BROKER_FAILOVER,
        'Primary broker exited while command was in flight; write commands are never auto-resent.',
        { retried: false, dispatch: 'unknown', isWrite: entry.isWrite, commandId: id },
      ));
    }
    if (!closed) {
      try {
        onPrimaryFailover({ hostSessionId: ownSessionId, abortedCommandIds, abortedWriteCount });
      } catch { /* ignore */ }
    }
  }

  function attachAsSecondary() {
    return new Promise((resolve, reject) => {
      const sock = net.connect(pipePath);
      sock.setEncoding('utf8');
      secondarySocket = sock;

      const clientNonce = randomBytes(32).toString('hex');
      let buffer = '';
      let stage = 'challenge';
      let peerSupportsSecondary = false;
      let serverNonce = null;
      let settled = false;
      let connectedAsSecondary = false;

      const failHandshake = err => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock.destroy();
        if (secondarySocket === sock) secondarySocket = null;
        reject(err);
      };

      const timer = setTimeout(() => {
        failHandshake(makeBrokerError(BROKER_ERROR_CODES.HELLO_TIMEOUT, 'Secondary handshake timed out.'));
      }, helloTimeoutMs);
      timer.unref?.();

      sock.on('error', err => {
        if (!settled) {
          failHandshake(makeBrokerError(
            peerSupportsSecondary ? BROKER_ERROR_CODES.EXTENSION_BROKER_FAILOVER : BROKER_ERROR_CODES.EXTENSION_PIPE_HELD_BY_OTHER_SESSION,
            err?.message || 'Pipe connection error.',
            err?.code ? { causeCode: err.code } : {},
          ));
        }
      });

      sock.on('close', () => {
        if (!settled) {
          const code = !peerSupportsSecondary
            ? BROKER_ERROR_CODES.EXTENSION_PIPE_HELD_BY_OTHER_SESSION
            : BROKER_ERROR_CODES.EXTENSION_BROKER_FAILOVER;
          failHandshake(makeBrokerError(code, 'Pipe closed before secondary handshake completed.'));
          return;
        }
        if (secondarySocket === sock) secondarySocket = null;
        if (!connectedAsSecondary) return;
        role = 'disconnected';
        failAllInFlightOnFailover();
      });

      const handleSecondaryMessage = line => {
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (msg?.type === 'broker-response' && pendingCommands.has(msg.id)) {
          const entry = pendingCommands.get(msg.id);
          pendingCommands.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.ok) {
            entry.resolve(msg.result);
          } else {
            entry.reject(makeBrokerError(msg.errorCode || 'COMMAND_FAILED', msg.error || 'Broker command failed.'));
          }
          return;
        }
        if (
          msg?.type === 'broker-browser-connected'
          || msg?.type === 'broker-browser-disconnected'
          || msg?.type === 'broker-browser-event'
        ) {
          try { onBrokerEvent(msg); } catch { /* isolate */ }
        }
      };

      const onHandshakeData = chunk => {
        buffer += chunk;
        while (true) {
          const idx = buffer.indexOf('\n');
          if (idx < 0) {
            if (buffer.length > 65536) {
              failHandshake(makeBrokerError(BROKER_ERROR_CODES.SERVER_AUTH_FAILED, 'Pipe server handshake exceeded 64 KiB limit.'));
            }
            return;
          }
          if (idx > 65536) {
            failHandshake(makeBrokerError(BROKER_ERROR_CODES.SERVER_AUTH_FAILED, 'Pipe server handshake exceeded 64 KiB limit.'));
            return;
          }
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          if (!line.trim()) continue;

          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            failHandshake(makeBrokerError(BROKER_ERROR_CODES.SERVER_AUTH_FAILED, 'Invalid JSON from pipe server.'));
            return;
          }

          if (stage === 'challenge') {
            if (msg?.type !== 'challenge' || typeof msg.nonce !== 'string' || !/^[0-9a-f]{64}$/.test(msg.nonce)) {
              failHandshake(makeBrokerError(BROKER_ERROR_CODES.SERVER_AUTH_FAILED, 'Invalid challenge from pipe server.'));
              return;
            }
            peerSupportsSecondary = msg.supportsSecondary === true;
            serverNonce = msg.nonce;

            let secretBytes;
            try {
              secretBytes = resolveSecretBytes(secret, secretFile);
            } catch (err) {
              failHandshake(err);
              return;
            }
            const clientMac = brokerHandshakeMac(secretBytes, 'secondary', serverNonce, clientNonce);
            secretBytes.fill(0);
            stage = 'welcome';
            sock.write(JSON.stringify({
              type: 'hello',
              role: 'secondary',
              hostSessionId: ownSessionId,
              ...(ownHostIdentity ? { hostIdentity: ownHostIdentity } : {}),
              nonce: clientNonce,
              mac: clientMac,
            }) + '\n');
            continue;
          }

          if (stage === 'welcome') {
            if (msg?.type === 'denied') {
              if (!peerSupportsSecondary && msg.reason !== 'auth_denied') {
                failHandshake(makeBrokerError(
                  BROKER_ERROR_CODES.EXTENSION_PIPE_HELD_BY_OTHER_SESSION,
                  'Existing pipe owner does not support role:"secondary" multiplexing.',
                ));
                return;
              }
              failHandshake(makeBrokerError(BROKER_ERROR_CODES.AUTH_DENIED, 'Primary broker denied secondary authentication.'));
              return;
            }
            if (msg?.type !== 'welcome' || msg.role !== 'secondary') {
              const code = !peerSupportsSecondary
                ? BROKER_ERROR_CODES.EXTENSION_PIPE_HELD_BY_OTHER_SESSION
                : BROKER_ERROR_CODES.SERVER_AUTH_FAILED;
              failHandshake(makeBrokerError(code, 'Pipe server did not issue a valid secondary welcome.'));
              return;
            }

            let secretBytes;
            try {
              secretBytes = resolveSecretBytes(secret, secretFile);
            } catch (err) {
              failHandshake(err);
              return;
            }
            const expectedMac = brokerHandshakeMac(secretBytes, 'server-secondary', clientNonce, serverNonce);
            secretBytes.fill(0);
            if (!sameMac(msg.mac, expectedMac)) {
              failHandshake(makeBrokerError(BROKER_ERROR_CODES.SERVER_AUTH_FAILED, 'Primary broker failed mutual HMAC verification.'));
              return;
            }

            settled = true;
            connectedAsSecondary = true;
            clearTimeout(timer);
            sock.off('data', onHandshakeData);
            role = 'secondary';
            const leftover = buffer;
            buffer = '';
            const primarySupportsProxy = msg.browserProxy === true;
            createLineReader(sock, handleSecondaryMessage, leftover);
            onStatus({ state: 'connected', role: 'secondary', hostSessionId: ownSessionId, browserProxy: primarySupportsProxy });
            resolve({ role: 'secondary', hostSessionId: ownSessionId, browserProxy: primarySupportsProxy });
            return;
          }
        }
      };

      sock.on('data', onHandshakeData);
    });
  }

  async function start() {
    if (closed) throw makeBrokerError(BROKER_ERROR_CODES.BROKER_CLOSED, 'Broker has already been closed.');
    if (secondaryOnly) {
      return attachAsSecondary();
    }
    return new Promise((resolve, reject) => {
      const srv = net.createServer(handleIncomingPrimaryConnection);
      const onListenError = err => {
        srv.close(() => {});
        if (err?.code === 'EADDRINUSE') {
          attachAsSecondary().then(resolve, reject);
          return;
        }
        try { onError(err); } catch { /* ignore */ }
        reject(err);
      };
      srv.once('error', onListenError);
      srv.listen(pipePath, () => {
        srv.off('error', onListenError);
        srv.on('error', err => { try { onError(err); } catch { /* ignore */ } });
        server = srv;
        role = 'primary';
        onStatus({ state: 'listening', role: 'primary', hostSessionId: ownSessionId });
        resolve({ role: 'primary', hostSessionId: ownSessionId });
      });
    });
  }

  async function sendCommand({ tabId, sessionId, browserId, method, params = {}, isWrite = false, timeoutMs } = {}) {
    if (closed) throw makeBrokerError(BROKER_ERROR_CODES.BROKER_CLOSED, 'Broker is closed.');
    if (role === 'primary') {
      return executePrimaryCommand(ownSessionId, {
        tabId,
        ...(typeof sessionId === 'string' && sessionId ? { sessionId } : {}),
        ...(typeof browserId === 'string' && browserId ? { browserId } : {}),
        ...(Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
        method,
        params,
        isWrite: Boolean(isWrite),
      });
    }
    if (role !== 'secondary' || !secondarySocket || secondarySocket.destroyed) {
      throw makeBrokerError(BROKER_ERROR_CODES.EXTENSION_BROKER_FAILOVER, 'Secondary broker is not connected to primary.');
    }
    const id = nextCmdId++;
    const watchdogMs = Math.max(Number.isFinite(timeoutMs) ? timeoutMs : 15000, 1000) + 2000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!pendingCommands.delete(id)) return;
        reject(makeBrokerError(
          BROKER_ERROR_CODES.BROKER_COMMAND_TIMEOUT,
          `Secondary broker command ${method || '(unknown)'} timed out after ${watchdogMs}ms.`,
          { retried: false, dispatch: 'unknown', isWrite: Boolean(isWrite), commandId: id, timeoutMs: watchdogMs },
        ));
      }, watchdogMs);
      timer.unref?.();
      pendingCommands.set(id, { resolve, reject, timer, isWrite: Boolean(isWrite), tabId, method });
      try {
        secondarySocket.write(JSON.stringify({
          type: 'broker-command',
          id,
          tabId,
          ...(typeof sessionId === 'string' && sessionId ? { sessionId } : {}),
          ...(typeof browserId === 'string' && browserId ? { browserId } : {}),
          ...(Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
          method,
          params,
          isWrite: Boolean(isWrite),
        }) + '\n');
      } catch (writeErr) {
        if (pendingCommands.delete(id)) clearTimeout(timer);
        reject(makeBrokerError(
          BROKER_ERROR_CODES.EXTENSION_BROKER_FAILOVER,
          writeErr?.message || 'Failed to write broker command to primary pipe.',
          { retried: false, dispatch: 'not_sent', isWrite: Boolean(isWrite), commandId: id, ...(writeErr?.code ? { causeCode: writeErr.code } : {}) },
        ));
      }
    });
  }

  function releaseTab(tabId) {
    if (!Number.isInteger(tabId)) return false;
    if (role === 'primary') return releaseTabLock(ownSessionId, tabId);
    if (role === 'secondary' && secondarySocket && !secondarySocket.destroyed) {
      try {
        secondarySocket.write(JSON.stringify({ type: 'broker-release-tab', tabId }) + '\n');
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  function updateHostIdentity(nextIdentity) {
    const safe = sanitizeBrokerHostIdentity(nextIdentity);
    if (!safe) return false;
    ownHostIdentity = safe;
    if (role === 'secondary' && secondarySocket && !secondarySocket.destroyed) {
      try {
        secondarySocket.write(JSON.stringify({ type: 'broker-host-identity', hostIdentity: safe }) + '\n');
        return true;
      } catch {
        return false;
      }
    }
    return true;
  }

  async function close() {
    if (closed) return;
    closed = true;
    role = 'closed';

    for (const [id, entry] of pendingCommands.entries()) {
      pendingCommands.delete(id);
      clearTimeout(entry.timer);
      entry.reject(makeBrokerError(BROKER_ERROR_CODES.BROKER_CLOSED, 'Broker closed locally.', { retried: false }));
    }

    if (secondarySocket) {
      const sock = secondarySocket;
      secondarySocket = null;
      sock.destroy();
    }

    for (const sock of openSockets) {
      sock.destroy();
    }
    openSockets.clear();
    secondaryClients.clear();
    tabLocks.clear();
    borrowedTabsBySession.clear();

    if (server) {
      const srv = server;
      server = null;
      await new Promise(resolve => srv.close(() => resolve()));
    }
  }

  return Object.freeze({
    get role() { return role; },
    get hostSessionId() { return ownSessionId; },
    start,
    close,
    sendCommand,
    registerBorrowedTab,
    unregisterBorrowedTab,
    canSessionUseBorrowedTab,
    acquireTabLock,
    releaseTabLock,
    releaseTab,
    updateHostIdentity,
  });
}
