// Self-learning (自我学习): short notes about what works in one application
// or web site, kept on this computer only.
//
// Two ways in. With "you say it" (explicit, the default) the user asks DSH to
// learn from a task ("学一下", "记住这次的做法") and the model saves one or two
// sentences through batch.experience. With automatic learning the adapter
// records each computer-use turn (which app, which tools, how actions were
// dispatched, errors, how the turn ended; never typed text, page text,
// screenshots or passwords) and now and then asks the session's model to turn
// the records into notes.
//
// Notes reach the model only with an observation of the same app or site, a
// few at a time and once per turn. Each note counts the turns it was shown in
// and how they ended: a failed turn lowers it, three in a row turn it off.
//
// The tool server (mcp/server.mjs) and the adapter (mcp/experience-learner.mjs)
// are separate processes. Both write here, under a lock per file; the server
// tells the adapter which notes it showed, and in automatic mode what it did,
// through calls.jsonl.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';
import { appendFile, mkdir, open, readFile, readdir, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { pluginDataRoot } from './data-paths.mjs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const LEARNING_MODES = Object.freeze(['off', 'explicit', 'auto']);
export const LEARNING_FREQUENCIES = Object.freeze(['daily', 'weekly', 'tasks20']);
export const NOTE_MAX_CHARS = 200;
// Kept per app, shown per app and turn, and apps kept at most.
export const NOTES_PER_APP = 12;
export const NOTES_SHOWN = 3;
export const MAX_APPS = 300;
// Failed turns in a row after which a note is turned off.
export const OFF_AFTER = 3;
// Automatic learning reviews at most this often and only with enough new runs.
export const MIN_NEW_TRACES = 5;
export const TASKS_PER_REVIEW = 20;
export const TRACE_LIMIT = 200;
const TRACE_STEPS = 40;
const CHANNEL_LIMIT_BYTES = 512 * 1024;
const CHANNEL_KEEP_MS = 6 * 3600 * 1000;
const LOCK_STALE_MS = 10000;
const LOCK_WAIT_MS = 3000;
const LOCK_HEARTBEAT_MS = 1000;
const LOCK_HARD_STALE_MS = 120000;
const LOCK_LIVE_RECLAIM_OBSERVE_MS = 2200;
const RECLAIM_STALE_MS = 10000;
const DAY_MS = 24 * 3600 * 1000;

export const experienceDir = (env = process.env) =>
  env.WCU_EXPERIENCE_DIR ||
  path.join(pluginDataRoot(env), 'experience');
const appsDir = (env = process.env) => path.join(experienceDir(env), 'apps');
const channelFile = (env = process.env) => path.join(experienceDir(env), 'calls.jsonl');
const tracesFile = (env = process.env) => path.join(experienceDir(env), 'traces.jsonl');
const stateFile = (env = process.env) => path.join(experienceDir(env), 'learning-state.json');

export const learningMode = (value) => (LEARNING_MODES.includes(value) ? value : 'explicit');
const digest = (text) => createHash('sha256').update(text).digest('hex');
const invalid = (message) => {
  throw Error('INVALID_EXPERIENCE: ' + message);
};

// ---------------------------------------------------------------------------
// Which app or site a note belongs to.

// A native window's program, by file name: notepad, WeChat, EXCEL.
export function appForImage(imagePath) {
  const base = path.win32.basename(String(imagePath ?? '')).replace(/\.exe$/i, '');
  if (!base || base.length > 120 || /[\x00-\x1f\x7f]/.test(base)) return null;
  return { key: 'win:' + base.toLowerCase(), label: base, kind: 'window' };
}

// A page's site, by host (with a non-default port, so local servers stay apart).
export function appForUrl(url) {
  let parsed;
  try {
    parsed = new URL(String(url ?? ''));
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.host) return null;
  const host = parsed.host.toLowerCase().replace(/^www\./, '');
  return { key: 'web:' + host, label: host, kind: 'site' };
}

const validKey = (key) => typeof key === 'string' && /^(?:win|web):[^\x00-\x1f\x7f]{1,200}$/u.test(key);
const fileFor = (key, env = process.env) =>
  path.join(
    appsDir(env),
    Array.from(key.replace(/[^\p{L}\p{N}_.-]+/gu, '-'))
      .slice(0, 40)
      .join('') +
      '-' +
      digest(key).slice(0, 16) +
      '.json'
  );

// ---------------------------------------------------------------------------
// Files: atomic writes, a lock per file shared by both processes.

async function retryWindowsFs(fn, { attempts = 20, waitMs = 25 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= attempts) throw error;
      await delay(waitMs);
    }
  }
}

async function writeTextAtomic(file, text, mode) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.' + randomUUID() + '.tmp';
  await writeFile(tmp, text, mode === undefined ? { encoding: 'utf8' } : { encoding: 'utf8', mode });
  try {
    await retryWindowsFs(() => rename(tmp, file), { attempts: 20, waitMs: 50 });
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

async function writeJsonAtomic(file, data) {
  await writeTextAtomic(file, JSON.stringify(data, null, 2) + '\n', 0o600);
}

const localLocks = new Map();
const ownedLocks = new Map();
const ownedSentinels = new Map();
const abandonedLockTokens = new Map();
let exitCleanupInstalled = false;

function parseLockOwner(text) {
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    if (typeof data.token !== 'string' || !data.token) return null;
    const pid = Number.isSafeInteger(data.pid) && data.pid > 0 ? data.pid : null;
    return { pid, token: data.token };
  } catch {
    return null;
  }
}

async function inspectLockOwner(lock) {
  let text, mtimeMs;
  try {
    ({ text, mtimeMs } = await retryWindowsFs(async () => {
      const handle = await open(lock, 'r');
      try {
        const info = await handle.stat();
        const content = await handle.readFile({ encoding: 'utf8' });
        return { text: content, mtimeMs: info.mtimeMs };
      } finally {
        await handle.close().catch(() => {});
      }
    }, { attempts: 5, waitMs: 10 }));
  } catch (error) {
    if (error?.code === 'ENOENT') return { state: 'missing' };
    return { state: 'unreadable', error };
  }
  const owner = parseLockOwner(text);
  return owner ? { state: 'owned', owner, mtimeMs } : { state: 'legacy', mtimeMs };
}

function readLockOwnerSync(lock) {
  try {
    return parseLockOwner(readFileSync(lock, 'utf8'));
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function busyLockError() {
  const busy = new Error('EXPERIENCE_BUSY: the notes are being written; try again.');
  busy.code = 'EXPERIENCE_BUSY';
  return busy;
}

function rememberAbandonedLock(lock, token) {
  abandonedLockTokens.delete(lock);
  abandonedLockTokens.set(lock, token);
  while (abandonedLockTokens.size > 32) {
    abandonedLockTokens.delete(abandonedLockTokens.keys().next().value);
  }
}

// Serialize stale-lock unlinks and lock releases through an exclusive per-lock
// sentinel so two processes can never race to unlink a newly acquired lock.
async function acquireReclaimSentinel(lock, { waitMs = 0 } = {}) {
  const sentinel = lock + '.reclaim';
  const sentinelToken = randomUUID();
  const payload = JSON.stringify({ pid: process.pid, token: sentinelToken });
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const handle = await open(sentinel, 'wx');
      try {
        await handle.writeFile(payload, 'utf8');
      } catch (writeError) {
        await handle.close().catch(() => {});
        await unlink(sentinel).catch(() => {});
        throw writeError;
      }
      await handle.close();
      ensureOwnedLockExitCleanup();
      ownedSentinels.set(sentinel, sentinelToken);
      return { sentinel, sentinelToken };
    } catch (error) {
      if (error?.code === 'EEXIST') {
        const inspected = await inspectLockOwner(sentinel);
        if (inspected.state === 'missing') continue;
        const age = Number.isFinite(inspected.mtimeMs) ? Date.now() - inspected.mtimeMs : 0;
        const staleOwned = inspected.state === 'owned' && ((!isPidAlive(inspected.owner.pid) && age > 1000) || age > RECLAIM_STALE_MS);
        const staleLegacy = inspected.state === 'legacy' && age > RECLAIM_STALE_MS;
        if (staleOwned || staleLegacy) {
          // Only reclaim an abandoned sentinel if its identity is still unchanged.
          try {
            const check = await inspectLockOwner(sentinel);
            const stillSame = staleOwned
              ? (check.state === 'owned' && check.owner.token === inspected.owner.token && check.mtimeMs === inspected.mtimeMs)
              : (check.state === 'legacy' && check.mtimeMs === inspected.mtimeMs);
            if (stillSame) await unlink(sentinel).catch(() => {});
          } catch {}
          if (Date.now() < deadline) continue;
        }
        if (Date.now() >= deadline) return null;
        await delay(Math.min(20, Math.max(1, deadline - Date.now())));
        continue;
      }
      if (['EPERM', 'EACCES', 'EBUSY'].includes(error?.code) && Date.now() < deadline) {
        await delay(Math.min(20, Math.max(1, deadline - Date.now())));
        continue;
      }
      return null;
    }
  }
}

async function releaseReclaimSentinel(sentinel, sentinelToken) {
  ownedSentinels.delete(sentinel);
  try {
    await retryWindowsFs(async () => {
      const inspected = await inspectLockOwner(sentinel);
      if (inspected.state === 'missing') return;
      if (inspected.state === 'unreadable') throw inspected.error;
      if (inspected.state !== 'owned' || inspected.owner.token !== sentinelToken) return;
      await unlink(sentinel);
    }, { attempts: 10, waitMs: 15 });
  } catch {}
}

async function withReclaimSentinel(lock, fn, options) {
  const held = await acquireReclaimSentinel(lock, options);
  if (!held) return { acquired: false };
  try {
    return { acquired: true, value: await fn() };
  } finally {
    await releaseReclaimSentinel(held.sentinel, held.sentinelToken);
  }
}

// Must only be called while holding the per-lock reclaim sentinel.
async function unlinkMatchingOwnedLock(lock, token, { attempts = 20, waitMs = 25, minAgeMs = 0, expectedMtimeMs = null } = {}) {
  try {
    let outcome = 'mismatch';
    await retryWindowsFs(async () => {
      const inspected = await inspectLockOwner(lock);
      if (inspected.state === 'missing') { outcome = 'gone'; return; }
      if (inspected.state === 'unreadable') throw inspected.error;
      if (inspected.state !== 'owned' || inspected.owner.token !== token) { outcome = 'mismatch'; return; }
      if (expectedMtimeMs !== null && inspected.mtimeMs !== expectedMtimeMs) { outcome = 'mismatch'; return; }
      if (minAgeMs > 0 && Date.now() - inspected.mtimeMs <= minAgeMs) { outcome = 'mismatch'; return; }
      await unlink(lock);
      outcome = 'removed';
    }, { attempts, waitMs });
    return outcome;
  } catch {
    return 'failed';
  }
}

// Must only be called while holding the per-lock reclaim sentinel.
async function unlinkMatchingLegacyLock(lock, minAgeMs) {
  try {
    let outcome = 'mismatch';
    await retryWindowsFs(async () => {
      const inspected = await inspectLockOwner(lock);
      if (inspected.state === 'missing') { outcome = 'gone'; return; }
      if (inspected.state === 'unreadable') throw inspected.error;
      if (inspected.state !== 'legacy') { outcome = 'mismatch'; return; }
      if (Date.now() - inspected.mtimeMs <= minAgeMs) { outcome = 'mismatch'; return; }
      await unlink(lock);
      outcome = 'removed';
    }, { attempts: 3, waitMs: 15 });
    return outcome;
  } catch {
    return 'failed';
  }
}

async function createOwnedLockFile(lock, payload, token) {
  const handle = await open(lock, 'wx');
  try {
    await handle.writeFile(payload, 'utf8');
  } catch (writeError) {
    await handle.close().catch(() => {});
    await unlink(lock).catch(() => {});
    throw writeError;
  }
  await handle.close();
  ensureOwnedLockExitCleanup();
  ownedLocks.set(lock, token);
}

async function releaseOwnedLock(lock, token) {
  const res = await withReclaimSentinel(lock, () => unlinkMatchingOwnedLock(lock, token, { attempts: 20, waitMs: 25 }), { waitMs: 500 });
  const cleaned = res.acquired && (res.value === 'removed' || res.value === 'gone' || res.value === 'mismatch');
  if (cleaned) {
    if (abandonedLockTokens.get(lock) === token) abandonedLockTokens.delete(lock);
  } else {
    rememberAbandonedLock(lock, token);
  }
}

function ensureOwnedLockExitCleanup() {
  if (exitCleanupInstalled) return;
  exitCleanupInstalled = true;
  process.once('exit', () => {
    for (const map of [ownedLocks, abandonedLockTokens, ownedSentinels]) {
      for (const [lock, token] of map) {
        try {
          const current = readLockOwnerSync(lock);
          if (current && current.token === token) unlinkSync(lock);
        } catch {}
      }
      map.clear();
    }
  });
}
const lockKey = (file) => {
  const resolved = path.resolve(file);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

async function acquireFileLock(file, fn) {
  const lock = file + '.lock';
  const token = randomUUID();
  const payload = JSON.stringify({ pid: process.pid, token });
  await mkdir(path.dirname(file), { recursive: true });
  const priorToken = abandonedLockTokens.get(lock);
  if (priorToken) {
    const res = await withReclaimSentinel(lock, () => unlinkMatchingOwnedLock(lock, priorToken, { attempts: 3, waitMs: 15 }), { waitMs: 100 });
    if (res.acquired && (res.value === 'removed' || res.value === 'gone' || res.value === 'mismatch') && abandonedLockTokens.get(lock) === priorToken) {
      abandonedLockTokens.delete(lock);
    }
  }
  const deadline = Date.now() + LOCK_WAIT_MS;
  let permAttempts = 0;
  let liveHardStaleObserved = null;
  for (let attempt = 0; ; attempt++) {
    try {
      await createOwnedLockFile(lock, payload, token);
      break;
    } catch (error) {
      // Windows can transiently return EPERM/EACCES/EBUSY right after unlink (STATUS_DELETE_PENDING).
      if (['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) {
        if (++permAttempts > 20 || Date.now() >= deadline) throw error;
        await delay(20);
        continue;
      }
      if (error.code !== 'EEXIST') throw error;
      if (Date.now() >= deadline || attempt >= 150) throw busyLockError();
      const info = await stat(lock).catch(() => null);
      const held = info ? Date.now() - info.mtimeMs : 0;
      if (held > LOCK_STALE_MS) {
        const pre = await inspectLockOwner(lock);
        if (pre.state === 'missing') continue;
        const preAge = Number.isFinite(pre.mtimeMs) ? Date.now() - pre.mtimeMs : 0;
        let wantReclaim = false;
        if (pre.state === 'owned' && preAge > LOCK_STALE_MS) {
          const { pid, token: preToken } = pre.owner;
          const abandonedBySelf = pid === process.pid && abandonedLockTokens.get(lock) === preToken;
          if (!isPidAlive(pid) || abandonedBySelf) {
            liveHardStaleObserved = null;
            wantReclaim = true;
          } else if (preAge > LOCK_HARD_STALE_MS) {
            // A live PID with an aged lock may have just woken from Windows
            // sleep before its heartbeat ticked. Require mtimeMs to remain
            // frozen across >2 heartbeat intervals before reclaiming.
            if (!liveHardStaleObserved || liveHardStaleObserved.token !== preToken || liveHardStaleObserved.mtimeMs !== pre.mtimeMs) {
              liveHardStaleObserved = { pid, token: preToken, mtimeMs: pre.mtimeMs, firstSeenAt: Date.now() };
            } else if (Date.now() - liveHardStaleObserved.firstSeenAt >= LOCK_LIVE_RECLAIM_OBSERVE_MS) {
              wantReclaim = true;
            }
          } else {
            liveHardStaleObserved = null;
          }
        } else if (pre.state === 'legacy' && preAge > LOCK_STALE_MS) {
          liveHardStaleObserved = null;
          wantReclaim = true;
        } else {
          liveHardStaleObserved = null;
        }
        if (wantReclaim) {
          // Never consume the pre-sentinel inspection to unlink: re-inspect
          // inside the exclusive reclaim sentinel, unlink, and immediately
          // claim the replacement lock while still holding the sentinel.
          let claimedInsideSentinel = false;
          const res = await withReclaimSentinel(lock, async () => {
            const cur = await inspectLockOwner(lock);
            if (cur.state === 'missing') {
              try { await createOwnedLockFile(lock, payload, token); claimedInsideSentinel = true; } catch {}
              return;
            }
            if (cur.state === 'unreadable') return;
            const curAge = Number.isFinite(cur.mtimeMs) ? Date.now() - cur.mtimeMs : 0;
            if (curAge <= LOCK_STALE_MS) return;
            let unlinked = false;
            if (cur.state === 'owned') {
              const { pid, token: curToken } = cur.owner;
              const abandonedBySelf = pid === process.pid && abandonedLockTokens.get(lock) === curToken;
              const deadOrAbandoned = !isPidAlive(pid) || abandonedBySelf;
              const frozenLiveHardStale = !deadOrAbandoned
                && curAge > LOCK_HARD_STALE_MS
                && liveHardStaleObserved
                && liveHardStaleObserved.token === curToken
                && liveHardStaleObserved.mtimeMs === cur.mtimeMs
                && (Date.now() - liveHardStaleObserved.firstSeenAt) >= LOCK_LIVE_RECLAIM_OBSERVE_MS;
              if (deadOrAbandoned || frozenLiveHardStale) {
                const outcome = await unlinkMatchingOwnedLock(lock, curToken, {
                  attempts: 3,
                  waitMs: 15,
                  minAgeMs: deadOrAbandoned ? LOCK_STALE_MS : LOCK_HARD_STALE_MS,
                  expectedMtimeMs: frozenLiveHardStale ? liveHardStaleObserved.mtimeMs : null,
                });
                if (outcome === 'removed' || outcome === 'gone') {
                  if (abandonedBySelf && abandonedLockTokens.get(lock) === curToken) abandonedLockTokens.delete(lock);
                  unlinked = true;
                }
              }
            } else if (cur.state === 'legacy') {
              const outcome = await unlinkMatchingLegacyLock(lock, LOCK_STALE_MS);
              if (outcome === 'removed' || outcome === 'gone') unlinked = true;
            }
            if (unlinked) {
              try {
                await retryWindowsFs(() => createOwnedLockFile(lock, payload, token), { attempts: 5, waitMs: 15 });
                claimedInsideSentinel = true;
              } catch {}
            }
          });
          if (claimedInsideSentinel) break;
          if (res.acquired) continue;
        }
      } else {
        liveHardStaleObserved = null;
      }
      if (Date.now() >= deadline) throw busyLockError();
      await delay(Math.min(20, Math.max(1, deadline - Date.now())));
    }
  }
  let released = false;
  let beatInFlight = null;
  const heartbeat = setInterval(() => {
    if (released || beatInFlight) return;
    beatInFlight = (async () => {
      try {
        const cur = await inspectLockOwner(lock);
        if (!released && cur.state === 'owned' && cur.owner.token === token) {
          const ts = new Date();
          await utimes(lock, ts, ts);
        }
      } catch {}
    })().finally(() => {
      beatInFlight = null;
    });
  }, LOCK_HEARTBEAT_MS);
  heartbeat.unref?.();
  try {
    return await fn();
  } finally {
    released = true;
    clearInterval(heartbeat);
    if (beatInFlight) await beatInFlight;
    // Revoke exit-hook ownership BEFORE async unlink so exiting during the
    // release gap can never delete a lock subsequently acquired by another process.
    ownedLocks.delete(lock);
    await releaseOwnedLock(lock, token);
  }
}

export async function withLock(file, fn) {
  const key = lockKey(file);
  const prev = localLocks.get(key) ?? Promise.resolve();
  const run = prev.then(() => acquireFileLock(file, fn));
  const tail = run.catch(() => {});
  localLocks.set(key, tail);
  tail.finally(() => {
    if (localLocks.get(key) === tail) localLocks.delete(key);
  });
  return run;
}

// ---------------------------------------------------------------------------
// Notes.

// One line, spaces collapsed, at most 200 characters, no control characters.
export function cleanNote(text) {
  if (typeof text !== 'string') return '';
  const line = text.normalize('NFC').replace(/\s+/gu, ' ').trim();
  if (!line || /[\x00-\x1f\x7f]/.test(line) || [...line].length > NOTE_MAX_CHARS) return '';
  return line;
}
const sameText = (a, b) => cleanNote(a).toLowerCase() === cleanNote(b).toLowerCase();
const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);

const OUTCOME_HISTORY_LIMIT = 8;
function normalizeRecentOutcomes(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((item) => item && Number.isFinite(item.at) && item.at > 0 && ['done', 'failed', 'stopped'].includes(item.outcome))
    .map((item) => ({ at: item.at, outcome: item.outcome }))
    .sort((a, b) => a.at - b.at)
    .slice(-OUTCOME_HISTORY_LIMIT);
}
function summarizeOutcomeWindow(list) {
  let maxFailRun = 0,
    run = 0;
  for (const item of list) {
    if (item.outcome === 'done') run = 0;
    else if (item.outcome === 'failed') {
      run++;
      if (run > maxFailRun) maxFailRun = run;
    }
  }
  return { trailingStreak: run, maxFailRun };
}

function normalizeNote(note) {
  const text = cleanNote(note?.text);
  if (!text || typeof note.id !== 'string' || !/^[a-f0-9]{8}$/.test(note.id)) return null;
  const recentOutcomes = normalizeRecentOutcomes(note.recentOutcomes);
  return {
    id: note.id,
    text,
    kind: note.kind === 'avoid' ? 'avoid' : 'do',
    source: note.source === 'auto' ? 'auto' : 'user',
    created: typeof note.created === 'string' ? note.created : new Date(0).toISOString(),
    shown: count(note.shown),
    wins: count(note.wins),
    losses: count(note.losses),
    streak: count(note.streak),
    off: note.off === true,
    ...(note.autoOff === true ? { autoOff: true } : {}),
    ...(Number.isFinite(note.lastOutcomeAt) && note.lastOutcomeAt > 0 ? { lastOutcomeAt: note.lastOutcomeAt } : {}),
    ...(recentOutcomes.length ? { recentOutcomes } : {})
  };
}
function normalizeApp(data, file, env = process.env) {
  if (!data || data.version !== 1 || !validKey(data.key) || (file && path.basename(fileFor(data.key, env)) !== path.basename(file)))
    return null;
  const notes = (Array.isArray(data.notes) ? data.notes : []).map(normalizeNote).filter(Boolean);
  return {
    version: 1,
    key: data.key,
    label: typeof data.label === 'string' && data.label ? data.label.slice(0, 120) : data.key.slice(4),
    kind: data.key.startsWith('web:') ? 'site' : 'window',
    notes
  };
}
async function loadApp(file, env = process.env) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    return normalizeApp(JSON.parse(text), file, env);
  } catch {
    return null;
  }
}

// What the model is shown first: notes the user asked for, then by how often
// the turns they were shown in went well, then the newest.
const score = (note) => (note.wins + 1) / (note.wins + note.losses + 2);
export function rankNotes(notes) {
  return notes
    .filter((note) => !note.off)
    .sort(
      (a, b) =>
        (b.source === 'user') - (a.source === 'user') || score(b) - score(a) || b.created.localeCompare(a.created)
    );
}

export async function readApp(key, env = process.env) {
  return validKey(key) ? loadApp(fileFor(key, env), env) : null;
}

export async function listApps(env = process.env) {
  let names;
  try {
    names = await readdir(appsDir(env));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const apps = [];
  for (const name of names) {
    if (!/-[a-f0-9]{16}\.json$/.test(name)) continue;
    const app = await loadApp(path.join(appsDir(env), name), env).catch(() => null);
    if (app?.notes.length) apps.push(app);
  }
  return apps.sort((a, b) => a.label.localeCompare(b.label));
}

// Read-modify-write of one app's notes under its lock. A damaged file is set
// aside (renamed, never deleted) before it is replaced.
async function updateApp(app, change) {
  if (!validKey(app?.key)) invalid('Unknown application.');
  const file = fileFor(app.key);
  return withLock(file, async () => {
    let current = await loadApp(file);
    if (!current) {
      const exists = await stat(file).then(() => true, () => false);
      if (exists) await rename(file, file + '.damaged-' + Date.now()).catch(() => {});
      current = { version: 1, key: app.key, label: app.label ?? app.key.slice(4), kind: app.kind, notes: [] };
    }
    const result = await change(current);
    await writeJsonAtomic(file, current);
    return result;
  });
}

export async function saveNote(app, { text, kind = 'do', source = 'user' } = {}) {
  const line = cleanNote(text);
  if (!line) invalid('Write the note as one short sentence (1–200 characters).');
  if (!['do', 'avoid'].includes(kind)) invalid('kind is do or avoid.');
  if (!(await readApp(app.key))) {
    const files = await readdir(appsDir()).catch(() => []);
    if (files.filter((name) => name.endsWith('.json')).length >= MAX_APPS)
      throw Error('EXPERIENCE_FULL: notes are kept for at most 300 apps and sites.');
  }
  return updateApp(app, (current) => {
    const same = current.notes.find((note) => sameText(note.text, line));
    if (same) {
      // Saying it again revives it; a user note never turns into an automatic one.
      Object.assign(same, { kind, off: false, streak: 0 }, source === 'user' ? { source } : {});
      delete same.autoOff;
      delete same.recentOutcomes;
      return { app: current.label, note: same, existed: true };
    }
    const note = {
      id: randomBytes(4).toString('hex'),
      text: line,
      kind,
      source,
      created: new Date().toISOString(),
      shown: 0,
      wins: 0,
      losses: 0,
      streak: 0,
      off: false
    };
    current.notes.push(note);
    if (current.notes.length > NOTES_PER_APP) {
      // Make room with the weakest automatic or switched-off note.
      const drop = current.notes
        .filter((other) => other !== note && (other.off || other.source === 'auto'))
        .sort((a, b) => b.off - a.off || score(a) - score(b) || a.created.localeCompare(b.created))[0];
      if (!drop) {
        current.notes.pop();
        throw Error('EXPERIENCE_FULL: this app already keeps 12 notes you asked for; forget one first.');
      }
      current.notes.splice(current.notes.indexOf(drop), 1);
    }
    return { app: current.label, note };
  });
}

// Forget one note by id, wherever it is. Returns the app label or null.
export async function forgetNote(id, key) {
  if (typeof id !== 'string' || !/^[a-f0-9]{8}$/.test(id)) invalid('id is the 8-character note id.');
  const candidates = key ? [await readApp(key)] : await listApps();
  for (const app of candidates) {
    if (!app?.notes.some((note) => note.id === id)) continue;
    return updateApp(app, (current) => {
      const at = current.notes.findIndex((note) => note.id === id);
      if (at >= 0) current.notes.splice(at, 1);
      return current.label;
    });
  }
  return null;
}

// Settings page switch for one note: off keeps it but never shows it.
export async function setNoteOff(key, id, off) {
  const app = await readApp(key);
  if (!app?.notes.some((note) => note.id === id)) return false;
  return updateApp(app, (current) => {
    const note = current.notes.find((item) => item.id === id);
    if (!note) return false;
    note.off = off === true;
    delete note.autoOff;
    if (!note.off) {
      note.streak = 0;
      delete note.recentOutcomes;
    }
    return true;
  });
}

// How the turns that showed these notes ended. A stop by the user counts
// against a note but does not by itself turn it off. When `at` is provided,
// outcomes are ordered inside a small bounded window so late-arriving turns
// reconcile streak/autoOff chronologically without overriding manual disable.
export async function recordOutcome(key, ids, outcome, { at } = {}) {
  const app = await readApp(key);
  if (!app || !ids?.length) return;
  const timed = Number.isFinite(at) && at > 0;
  await updateApp(app, (current) => {
    for (const note of current.notes) {
      if (!ids.includes(note.id)) continue;
      note.shown++;
      if (outcome === 'done') note.wins++;
      else note.losses++;
      if (!timed) {
        if (outcome === 'done') note.streak = 0;
        else {
          if (outcome === 'failed') note.streak++;
          if (note.streak >= OFF_AFTER && !note.off) {
            note.off = true;
            note.autoOff = true;
          }
        }
        continue;
      }
      const prevLatest = note.lastOutcomeAt ?? 0;
      const outOfOrder = at < prevLatest;
      const history = normalizeRecentOutcomes([...(note.recentOutcomes ?? []), { at, outcome }]);
      note.recentOutcomes = history;
      note.lastOutcomeAt = Math.max(prevLatest, at);
      const { trailingStreak, maxFailRun } = summarizeOutcomeWindow(history);
      note.streak = trailingStreak;
      if (trailingStreak >= OFF_AFTER) {
        if (!note.off) {
          note.off = true;
          note.autoOff = true;
        }
      } else if (outOfOrder && note.off && note.autoOff === true && maxFailRun < OFF_AFTER) {
        note.off = false;
        delete note.autoOff;
      }
    }
  });
}

// ---------------------------------------------------------------------------
// The model-facing part of batch: experience.

export const experienceSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['operation'],
  properties: {
    operation: { type: 'string', enum: ['list', 'save', 'forget', 'recent'] },
    note: { type: 'string', minLength: 1, maxLength: NOTE_MAX_CHARS },
    kind: { type: 'string', enum: ['do', 'avoid'] },
    id: { type: 'string', pattern: '^[a-f0-9]{8}$' }
  }
};

export function validateExperienceRequest(input, { hasTarget }) {
  const { operation, note, kind, id } = input ?? {};
  if (operation === 'save') {
    if (!hasTarget) invalid('Name the window or browserTab the note is about.');
    if (!cleanNote(note)) invalid('Write the note as one short sentence (1–200 characters).');
    if (id !== undefined) invalid('save takes note and kind, not id.');
  } else if (operation === 'forget') {
    if (typeof id !== 'string') invalid('forget takes the id from list.');
    if (note !== undefined || kind !== undefined) invalid('forget takes only id.');
  } else if (operation === 'list' || operation === 'recent') {
    if (note !== undefined || kind !== undefined || id !== undefined) invalid(`${operation} takes no options.`);
  } else invalid('operation is list, save, forget or recent.');
}

// What an observation carries: the app's best few notes. "Avoid" notes say so.
export function notesForModel(app, limit = NOTES_SHOWN) {
  const notes = rankNotes(app?.notes ?? []).slice(0, limit);
  return {
    notes,
    block: notes.length
      ? {
          app: app.label,
          notes: notes.map((note) => (note.kind === 'avoid' ? 'Avoid: ' : '') + note.text),
          hint: 'Learned in earlier runs in this app; follow a note only when it fits the task and the current screen.'
        }
      : null
  };
}

// ---------------------------------------------------------------------------
// The server-to-adapter channel: which notes a turn saw, and in automatic
// mode what the turn did. Lines older than six hours are dropped.

async function fileNeedsLeadingNewline(file, size) {
  if (!size) return false;
  let handle;
  try {
    handle = await open(file, 'r');
    const tail = Buffer.alloc(1);
    const { bytesRead } = await handle.read(tail, 0, 1, size - 1);
    return bytesRead === 1 && tail[0] !== 0x0a;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export async function appendChannelBatch(records) {
  const list = Array.isArray(records) ? records : [records];
  const lines = [];
  for (const record of list) {
    if (!record || typeof record !== 'object') continue;
    try {
      lines.push(JSON.stringify(record));
    } catch {}
  }
  if (!lines.length) return 0;
  const file = channelFile();
  const payload = lines.join('\n') + '\n';
  await withLock(file, async () => {
    const size = await stat(file).then((info) => info.size, () => 0);
    if (size > CHANNEL_LIMIT_BYTES) {
      await writeTextAtomic(file, payload);
    } else {
      const prefix = (await fileNeedsLeadingNewline(file, size)) ? '\n' : '';
      await retryWindowsFs(() => appendFile(file, prefix + payload, 'utf8'));
    }
  });
  return lines.length;
}

export async function appendChannel(record) {
  await appendChannelBatch([record]);
}

// Coalescing, fault-isolated in-process channel writer. Each record gets a
// per-process id so late reconciliation can deduplicate cleanly; one failing
// write falls back per-record and never cancels sibling or later writes.
export function createChannelWriter({ appendBatch = appendChannelBatch, pid = process.pid, onError = null } = {}) {
  let seq = 0;
  const pending = [];
  let active = null;
  const reportError = (error) => {
    if (typeof onError !== 'function') return;
    try {
      onError(error);
    } catch {}
  };
  const stamp = (record) => {
    if (!record || typeof record !== 'object') return record;
    try {
      if (typeof record.id === 'string' && record.id) return record;
      return { ...record, id: `${pid}:${++seq}` };
    } catch {
      return record;
    }
  };
  const flushLoop = async () => {
    while (pending.length) {
      const batch = pending.splice(0, pending.length);
      const allRecords = [];
      for (const item of batch) {
        for (const record of item.records) allRecords.push(record);
      }
      try {
        if (allRecords.length) await appendBatch(allRecords);
      } catch (error) {
        const isBusy = error?.code === 'EXPERIENCE_BUSY' || String(error?.message ?? '').startsWith('EXPERIENCE_BUSY');
        if (allRecords.length > 1 && !isBusy) {
          let lastError = null;
          for (const item of batch) {
            for (const record of item.records) {
              try {
                await appendBatch([record]);
              } catch (singleError) {
                lastError = singleError;
              }
            }
          }
          if (lastError) reportError(lastError);
        } else {
          reportError(error);
        }
      } finally {
        for (const item of batch) item.resolve();
      }
    }
  };
  const kick = () => {
    if (!active && pending.length) {
      active = flushLoop().finally(() => {
        active = null;
        if (pending.length) kick();
      });
    }
    return active;
  };
  function enqueue(records) {
    const list = (Array.isArray(records) ? records : [records]).map(stamp);
    if (!list.length) return Promise.resolve();
    let resolve;
    const done = new Promise((res) => {
      resolve = res;
    });
    pending.push({ records: list, resolve });
    kick();
    return done;
  }
  async function drain(timeoutMs = 3000) {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (active || pending.length) {
      const current = active ?? kick();
      if (!current) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      let timedOut = false;
      await new Promise((resolve) => {
        let settled = false;
        const finish = (flag) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          timedOut = flag;
          resolve();
        };
        const timer = setTimeout(() => finish(true), remaining);
        current.then(() => finish(false), () => finish(false));
      });
      if (timedOut) break;
    }
  }
  return { enqueue, drain };
}

// Takes records for one or more turn queries under a single file lock.
// Tagged records match only their own turn; queries with lateWindow match
// untagged records only strictly inside [since, until].
export async function takeChannelBatch(queries) {
  const specs = Array.isArray(queries) ? queries : [];
  if (!specs.length) return [];
  const file = channelFile();
  return withLock(file, async () => {
    let text;
    try {
      text = await retryWindowsFs(() => readFile(file, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return specs.map(() => []);
      throw error;
    }
    const buckets = specs.map(() => []);
    const kept = [];
    const maxUntil = specs.reduce((acc, q) => Math.max(acc, Number.isFinite(q?.until) ? q.until : Date.now()), 0) || Date.now();
    let rawCount = 0;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      rawCount++;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
      let matched = -1;
      for (let i = 0; i < specs.length; i++) {
        const q = specs[i];
        const until = Number.isFinite(q?.until) ? q.until : maxUntil;
        let mine = false;
        if (q?.turn && record.turn) {
          mine = record.turn === q.turn;
        } else if (!record.turn) {
          if (q?.lateWindow) mine = Number.isFinite(q.since) && Number.isFinite(q.until) && record.at >= q.since && record.at <= q.until;
          else mine = record.at >= q?.since && record.at <= until + 1000;
        }
        if (mine) {
          matched = i;
          break;
        }
      }
      if (matched >= 0) buckets[matched].push(record);
      else if (maxUntil - record.at < CHANNEL_KEEP_MS) kept.push(line);
    }
    if (kept.length !== rawCount || buckets.some((b) => b.length > 0)) {
      await writeTextAtomic(file, kept.length ? kept.join('\n') + '\n' : '');
    }
    return buckets;
  });
}

// Takes the records a finished turn left: the ones tagged with its turn, or
// untagged ones from its time span. The rest stay for their own turns.
export async function takeChannel({ turn, since, until = Date.now() }) {
  const [taken] = await takeChannelBatch([{ turn, since, until }]);
  return taken;
}

// ---------------------------------------------------------------------------
// Automatic learning: one record per finished turn, then a review.

// Error texts start with a code (TOOL_DISABLED_IN_SETTINGS: ...); keep only that.
export const errorCode = (text) => {
  const head = String(text ?? '').replace(/^Error:\s*/, '').split(':')[0].trim();
  return /^[A-Z][A-Z0-9_]{2,60}$/.test(head) ? head : 'error';
};

// A short label of a control the model searched for. Only search terms and
// control types, which name things on screen; typed values are never read.
export function controlLabel(args = {}) {
  const type = typeof args.controlType === 'string' ? args.controlType.slice(0, 40) : '';
  const query = typeof args.query === 'string' ? cleanNote(args.query) : '';
  const name = query && [...query].length <= 40 ? '"' + query + '"' : '';
  return [type, name].filter(Boolean).join(' ') || undefined;
}

export function buildTrace({ records, outcome, at = Date.now(), turn }) {
  const calls = records.filter((record) => record.kind === 'call');
  if (!calls.length) return null;
  const steps = calls.map((call) => {
    const step = { tool: String(call.tool ?? '').slice(0, 40), ok: call.ok === true };
    if (call.app) step.app = call.app;
    if (call.control) step.control = String(call.control).slice(0, 90);
    if (call.method) step.method = String(call.method).slice(0, 40);
    if (call.error) step.error = String(call.error).slice(0, 60);
    if (call.found !== undefined) step.found = call.found;
    return step;
  });
  const kept = steps.length > TRACE_STEPS ? [...steps.slice(0, 10), { tool: '…' }, ...steps.slice(-(TRACE_STEPS - 11))] : steps;
  const apps = [...new Set(calls.map((call) => call.app).filter(validKey))];
  if (!apps.length) return null;
  const labels = {};
  for (const call of calls)
    if (validKey(call.app) && typeof call.label === 'string' && call.label && !labels[call.app])
      labels[call.app] = call.label.slice(0, 120);
  return {
    ...(typeof turn === 'string' && turn ? { turn } : {}),
    at,
    outcome: ['done', 'failed', 'stopped'].includes(outcome) ? outcome : 'done',
    apps,
    labels,
    steps: kept
  };
}

export async function appendTrace(trace) {
  if (!trace) return;
  const file = tracesFile();
  await withLock(file, async () => {
    let text;
    try {
      text = await retryWindowsFs(() => readFile(file, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') text = '';
      else throw error;
    }
    const lines = text.split('\n').filter((line) => line.trim());
    const encoded = JSON.stringify(trace);
    if (typeof trace.turn === 'string' && trace.turn) {
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          if (JSON.parse(lines[i])?.turn === trace.turn) {
            lines.splice(i, 1);
          }
        } catch {}
      }
    }
    lines.push(encoded);
    await writeTextAtomic(file, lines.slice(-TRACE_LIMIT).join('\n') + '\n');
  });
}

export async function readTraces() {
  let text;
  try {
    text = await retryWindowsFs(() => readFile(tracesFile(), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return text
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter((trace) => trace && Number.isFinite(trace.at) && Array.isArray(trace.apps));
}

// lastRun: when the last review ran; reviewedUntil: the newest run it covered;
// retryAfter: set by a failed review.
export async function readLearningState() {
  const time = (value) => (Number.isFinite(value) && value > 0 ? value : 0);
  try {
    const data = JSON.parse(await readFile(stateFile(), 'utf8'));
    return {
      lastRun: time(data.lastRun),
      reviewedUntil: time(data.reviewedUntil),
      retryAfter: time(data.retryAfter),
      lastResult: data.lastResult ?? null
    };
  } catch {
    return { lastRun: 0, reviewedUntil: 0, retryAfter: 0, lastResult: null };
  }
}
export async function writeLearningState(state) {
  await writeJsonAtomic(stateFile(), state);
}

export const pendingTraces = (traces, lastRun) => traces.filter((trace) => trace.at > lastRun);

// The first review comes as soon as there are enough runs; later ones wait
// for the period too.
export function reviewDue({ frequency, lastRun = 0, pending = 0, now = Date.now() }) {
  if (frequency === 'tasks20') return pending >= TASKS_PER_REVIEW;
  const period = frequency === 'daily' ? DAY_MS : 7 * DAY_MS;
  return pending >= MIN_NEW_TRACES && (!lastRun || now - lastRun >= period);
}

const REVIEW_INPUT_CHARS = 14000;
export function reviewSystemPrompt(locale = 'zh') {
  const language = locale === 'en' ? 'English' : 'Simplified Chinese';
  return [
    'You keep short notes that help a Windows computer-use agent work in particular apps and web sites.',
    'For each app you get its current notes and records of recent runs: the tools it called, controls it searched for, how actions were dispatched, errors, and how the run ended (done, failed, or stopped by the user).',
    `Write at most 3 new notes per app, each one sentence under 120 characters, in ${language}, about know-how that carries over to other tasks there: which control, search or method works, what to avoid and why.`,
    'Base a note on at least two runs, or on one failure with a clear cause. Do not repeat a current note.',
    'Never include typed text, personal data, passwords, file contents, or anything that only fits one task.',
    'Reply with JSON only: {"notes":[{"app":"<app key>","kind":"do"|"avoid","text":"..."}],"retire":["<note id>"]}. retire lists automatic notes the records show to be wrong.',
    'Reply {"notes":[],"retire":[]} when nothing is worth keeping.'
  ].join('\n');
}

// The review input: per app, its notes and its runs, newest runs kept when
// the text has to be cut.
export function reviewInput(traces, apps) {
  const byApp = new Map();
  for (const trace of traces)
    for (const key of trace.apps) {
      if (!byApp.has(key)) byApp.set(key, []);
      byApp.get(key).push(trace);
    }
  const sections = [];
  for (const [key, runs] of byApp) {
    const app = apps.find((item) => item.key === key);
    const lines = [`App ${key}`];
    const notes = (app?.notes ?? []).filter((note) => !note.off);
    lines.push(notes.length ? 'Current notes:' : 'Current notes: none');
    for (const note of notes)
      lines.push(
        `- [${note.id}] ${note.source}/${note.kind}, shown in ${note.shown} runs, ${note.wins} went well: ${note.text}`
      );
    lines.push('Runs (oldest first):');
    const latestRuns = [...runs].sort((a, b) => a.at - b.at).slice(-12);
    for (const run of latestRuns) {
      const steps = run.steps
        .filter((step) => !step.app || step.app === key)
        .map(
          (step) =>
            step.tool +
            (step.control ? ' ' + step.control : '') +
            (step.method ? ' via ' + step.method : '') +
            (step.found !== undefined ? ' found ' + step.found : '') +
            (step.ok ? '' : ' FAILED' + (step.error ? ' ' + step.error : ''))
        );
      lines.push(`- ${run.outcome}: ${steps.join(' → ')}`);
    }
    sections.push(lines.join('\n'));
  }
  let text = sections.join('\n\n');
  if (text.length > REVIEW_INPUT_CHARS) text = '…' + text.slice(-(REVIEW_INPUT_CHARS - 1));
  return text;
}

// The model's answer, checked: known apps only, one-line notes, kinds do or
// avoid, at most 3 per app, retire only automatic notes.
export function parseReview(text, { apps, keys }) {
  const raw = String(text ?? '')
    .replace(/^\s*```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/, '');
  const start = raw.indexOf('{'),
    end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) throw Error('The review did not return JSON');
  const data = JSON.parse(raw.slice(start, end + 1));
  const perApp = new Map();
  const notes = [];
  for (const item of Array.isArray(data.notes) ? data.notes : []) {
    const textLine = cleanNote(item?.text);
    if (!textLine || !keys.includes(item?.app) || !['do', 'avoid'].includes(item?.kind)) continue;
    const used = perApp.get(item.app) ?? 0;
    if (used >= 3) continue;
    const existing = apps.find((app) => app.key === item.app)?.notes ?? [];
    if (existing.some((note) => sameText(note.text, textLine))) continue;
    perApp.set(item.app, used + 1);
    notes.push({ app: item.app, kind: item.kind, text: textLine });
  }
  const automatic = new Set(
    apps.flatMap((app) => app.notes.filter((note) => note.source === 'auto').map((note) => note.id))
  );
  const retire = (Array.isArray(data.retire) ? data.retire : []).filter((id) => automatic.has(id));
  return { notes, retire };
}
