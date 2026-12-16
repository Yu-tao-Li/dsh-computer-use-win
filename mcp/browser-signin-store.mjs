// Host API for inspecting and explicitly clearing kept DSH browser profiles (#133).
// Never follows symlinks or Windows junctions and never deletes profile data
// implicitly when settings change — only on an explicit trusted POST request.
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { lstat, open, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pluginDataRoot } from './data-paths.mjs';
import { trustedRequest } from './diagnostics.mjs';
import { IN_WSL, resolveWslAgentDir } from './browser-wsl.mjs';
import { acquireProfileLock } from './browser-profile-lock.mjs';
import { isGeckoExecutable } from './browser-detection.mjs';
import { KEPT_ALL_DIR_PATTERN, KEPT_ALLOWLIST_SHARED_DIR_PATTERN, KEPT_PROFILE_DIR_PATTERN, KEPT_SITE_DIR_PATTERN } from './browser-signin-policy.mjs';

export const BROWSER_SIGNIN_ROUTE = '/dsh-computer-use-win/api/browser-signin';
export const SITE_PROFILE_META_FILE = 'dsh-site-profile.json';
const LEASE_PREFIX = 'dsh-client-';
const MAX_BODY_BYTES = 16 * 1024;
const CONFIRM_TOKEN_TTL_MS = 60 * 1000;
const MAX_CONFIRM_TOKENS = 32;

const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function isTrustedLocalSignInRequest(request, { trustTransport = false } = {}) {
  if (!trustedRequest(request)) return false;
  const headers = request?.headers ?? {};
  if (headers['x-forwarded-for'] !== undefined || headers.forwarded !== undefined) return false;
  const remote = request?.socket?.remoteAddress ?? request?.connection?.remoteAddress;
  if (remote === undefined) return Boolean(trustTransport);
  return LOOPBACK_ADDRS.has(String(remote));
}

const processAlive = pid => {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
};

export function resolveSignInAgentDir({ env = process.env, inWsl = IN_WSL } = {}) {
  if (inWsl) {
    return resolveWslAgentDir(env, { wsl: true, pluginDataRoot: env.WCU_BROWSER_PROFILE ? undefined : pluginDataRoot(env) });
  }
  return env.WCU_BROWSER_PROFILE || path.join(pluginDataRoot(env), 'agent-browser');
}

function browserLabelFromTag(tag) {
  if (tag === 'edge') return 'edge';
  if (tag === 'chrome') return 'chrome';
  if (String(tag).startsWith('firefox-')) return 'firefox';
  if (String(tag).startsWith('custom-')) return 'custom';
  return 'unknown';
}

function readActivePortUrl(dir) {
  try {
    const [port, wsPath] = readFileSync(path.join(dir, 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/);
    if (port === '0' && /^\/devtools\/pipe\/[a-z0-9._-]+\/devtools\/browser\/[a-z0-9-]+$/i.test(wsPath ?? '')) {
      return `ws+pipe://127.0.0.1${wsPath}`;
    }
    if (/^\d+$/.test(port) && Number(port) > 0 && wsPath?.startsWith('/devtools/browser/')) {
      return `ws://127.0.0.1:${port}${wsPath}`;
    }
  } catch { }
  return null;
}

function liveLeasePids(dir, activeUrl) {
  if (!activeUrl) return [];
  let files;
  try { files = readdirSync(dir); } catch { return []; }
  const pids = [];
  for (const file of files) {
    if (!file.startsWith(LEASE_PREFIX)) continue;
    const pid = Number(file.slice(LEASE_PREFIX.length));
    if (!Number.isInteger(pid) || pid <= 0) continue;
    try {
      if (!processAlive(pid)) continue;
      if (readFileSync(path.join(dir, file), 'utf8') === activeUrl) pids.push(pid);
    } catch { }
  }
  return pids;
}

function isFileBusy(filePath) {
  let st;
  try { st = lstatSync(filePath); } catch { return false; }
  if (st.isSymbolicLink() || !st.isFile()) return false;
  let fd = null;
  try {
    fd = openSync(filePath, 'r+');
    return false;
  } catch (error) {
    return error?.code === 'EBUSY' || error?.code === 'EACCES' || error?.code === 'EPERM';
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { }
    }
  }
}

function isFirefoxUnsupported(settings = {}) {
  return settings.browserApp === 'firefox'
    || (settings.browserApp === 'custom' && isGeckoExecutable(settings.browserPath));
}

async function waitWhileFileBusy(filePath, maxWaitMs = 2500) {
  const deadline = Date.now() + Math.max(0, maxWaitMs);
  for (;;) {
    if (!existsSync(filePath) || !isFileBusy(filePath)) return false;
    if (Date.now() >= deadline) return true;
    await delay(100);
  }
}

function isGeckoOwnerLockActive(dir) {
  const lockPath = path.join(dir, 'dsh-bidi-owner');
  let st;
  try { st = lstatSync(lockPath); } catch { return false; }
  if (st.isFile()) {
    try {
      const pid = Number(readFileSync(lockPath, 'utf8'));
      return Number.isSafeInteger(pid) && pid > 0 && processAlive(pid);
    } catch { return false; }
  }
  if (!st.isDirectory()) return false;
  try {
    for (const entry of readdirSync(lockPath)) {
      const m = /^owner-(\d+)-[a-f0-9]{16}$/.exec(entry);
      if (m && processAlive(Number(m[1]))) return true;
    }
  } catch { }
  return false;
}

function isProfileActive(dir, kindBrowser) {
  if (kindBrowser === 'firefox') {
    if (isGeckoOwnerLockActive(dir)) return true;
    const lock = path.join(dir, 'parent.lock');
    return existsSync(lock) && isFileBusy(lock);
  }
  const activeUrl = readActivePortUrl(dir);
  if (activeUrl && liveLeasePids(dir, activeUrl).length > 0) return true;
  const lockfile = path.join(dir, 'lockfile');
  if (existsSync(lockfile) && isFileBusy(lockfile)) return true;
  return false;
}

function readSiteMeta(dir) {
  try {
    const raw = JSON.parse(readFileSync(path.join(dir, SITE_PROFILE_META_FILE), 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    return raw;
  } catch {
    return null;
  }
}

async function readActivePortUrlAsync(dir) {
  try {
    const [port, wsPath] = (await readFile(path.join(dir, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/);
    if (port === '0' && /^\/devtools\/pipe\/[a-z0-9._-]+\/devtools\/browser\/[a-z0-9-]+$/i.test(wsPath ?? '')) {
      return `ws+pipe://127.0.0.1${wsPath}`;
    }
    if (/^\d+$/.test(port) && Number(port) > 0 && wsPath?.startsWith('/devtools/browser/')) {
      return `ws://127.0.0.1:${port}${wsPath}`;
    }
  } catch { }
  return null;
}

async function liveLeasePidsAsync(dir, activeUrl) {
  if (!activeUrl) return [];
  let files;
  try { files = await readdir(dir); } catch { return []; }
  const candidates = [];
  for (const file of files) {
    if (!file.startsWith(LEASE_PREFIX)) continue;
    const pid = Number(file.slice(LEASE_PREFIX.length));
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (!processAlive(pid)) continue;
    candidates.push({ file, pid });
  }
  if (!candidates.length) return [];
  const matched = await Promise.all(candidates.map(async ({ file, pid }) => {
    try {
      return (await readFile(path.join(dir, file), 'utf8')) === activeUrl ? pid : null;
    } catch {
      return null;
    }
  }));
  return matched.filter(pid => pid !== null);
}

async function isFileBusyAsync(filePath) {
  let st;
  try { st = await lstat(filePath); } catch { return false; }
  if (st.isSymbolicLink() || !st.isFile()) return false;
  let handle;
  try {
    handle = await open(filePath, 'r+');
    return false;
  } catch (error) {
    return error?.code === 'EBUSY' || error?.code === 'EACCES' || error?.code === 'EPERM';
  } finally {
    if (handle) await handle.close().catch(() => { });
  }
}

async function isGeckoOwnerLockActiveAsync(dir) {
  const lockPath = path.join(dir, 'dsh-bidi-owner');
  let st;
  try { st = await lstat(lockPath); } catch { return false; }
  if (st.isFile()) {
    try {
      const pid = Number(await readFile(lockPath, 'utf8'));
      return Number.isSafeInteger(pid) && pid > 0 && processAlive(pid);
    } catch { return false; }
  }
  if (!st.isDirectory()) return false;
  try {
    for (const entry of await readdir(lockPath)) {
      const m = /^owner-(\d+)-[a-f0-9]{16}$/.exec(entry);
      if (m && processAlive(Number(m[1]))) return true;
    }
  } catch { }
  return false;
}

async function isProfileActiveAsync(dir, kindBrowser) {
  if (kindBrowser === 'firefox') {
    if (await isGeckoOwnerLockActiveAsync(dir)) return true;
    return isFileBusyAsync(path.join(dir, 'parent.lock'));
  }
  const activeUrl = await readActivePortUrlAsync(dir);
  if (activeUrl && (await liveLeasePidsAsync(dir, activeUrl)).length > 0) return true;
  return isFileBusyAsync(path.join(dir, 'lockfile'));
}

async function readSiteMetaAsync(dir) {
  try {
    const raw = JSON.parse(await readFile(path.join(dir, SITE_PROFILE_META_FILE), 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    return raw;
  } catch {
    return null;
  }
}

function sortKeptProfiles(profiles, mode, isolation) {
  const kindOrder = kind => {
    if (mode === 'allowlist' && isolation === 'shared') {
      return kind === 'allowlist-shared' ? 0 : kind === 'site' ? 1 : 2;
    }
    return kind === 'site' ? 0 : kind === 'allowlist-shared' ? 1 : 2;
  };
  profiles.sort((a, b) => {
    const ka = kindOrder(a.kind), kb = kindOrder(b.kind);
    if (ka !== kb) return ka - kb;
    if (a.inAllowlist !== b.inAllowlist) return a.inAllowlist ? -1 : 1;
    return (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) || a.id.localeCompare(b.id);
  });
  return profiles;
}

export function inspectKeptProfiles({ agentDir, settings = {}, env = process.env, inWsl = IN_WSL } = {}) {
  const dir = agentDir || resolveSignInAgentDir({ env, inWsl });
  const mode = settings.browserSignInMode === 'allowlist' ? 'allowlist' : 'all';
  const match = settings.browserSignInMatch === 'exact' ? 'exact' : 'subdomains';
  const isolation = settings.browserSignInIsolation === 'shared' ? 'shared' : 'isolated';
  const sites = Array.isArray(settings.browserSignInSites) ? [...settings.browserSignInSites] : [];
  const allowSet = new Set(sites);
  const profiles = [];

  if (existsSync(dir)) {
    let entries = [];
    try { entries = readdirSync(dir); } catch { entries = []; }
    for (const name of entries) {
      if (!KEPT_PROFILE_DIR_PATTERN.test(name)) continue;
      const full = path.join(dir, name);
      let st;
      try { st = lstatSync(full); } catch { continue; }
      if (st.isSymbolicLink() || !st.isDirectory()) continue;

      const siteMatch = KEPT_SITE_DIR_PATTERN.exec(name);
      if (siteMatch) {
        const browser = browserLabelFromTag(siteMatch[1]);
        const meta = readSiteMeta(full);
        const site = typeof meta?.site === 'string' && meta.site ? meta.site : null;
        const lastUsedAt = Number.isFinite(meta?.lastUsedAt) ? meta.lastUsedAt : Math.round(st.mtimeMs);
        profiles.push({
          id: name,
          kind: 'site',
          site,
          browser,
          inAllowlist: Boolean(site && allowSet.has(site)),
          active: isProfileActive(full, browser),
          lastUsedAt,
          ...(meta?.matchMode ? { matchMode: meta.matchMode } : {}),
        });
        continue;
      }

      const sharedMatch = KEPT_ALLOWLIST_SHARED_DIR_PATTERN.exec(name);
      if (sharedMatch) {
        const browser = browserLabelFromTag(sharedMatch[1]);
        const meta = readSiteMeta(full);
        let updatedAt = Number.isFinite(meta?.lastUsedAt) ? meta.lastUsedAt : Math.round(st.mtimeMs);
        try {
          const defStat = statSync(path.join(full, 'Default'));
          if (defStat.mtimeMs > updatedAt) updatedAt = Math.round(defStat.mtimeMs);
        } catch { }
        profiles.push({
          id: name,
          kind: 'allowlist-shared',
          site: null,
          sites: Array.isArray(meta?.sites) ? meta.sites : [],
          browser,
          inAllowlist: mode === 'allowlist' && isolation === 'shared' && sites.length > 0,
          active: isProfileActive(full, browser),
          lastUsedAt: updatedAt,
          ...(meta?.matchMode ? { matchMode: meta.matchMode } : {}),
        });
        continue;
      }

      const allMatch = KEPT_ALL_DIR_PATTERN.exec(name);
      if (allMatch) {
        const browser = browserLabelFromTag(allMatch[1]);
        let updatedAt = Math.round(st.mtimeMs);
        try {
          const defStat = statSync(path.join(full, 'Default'));
          if (defStat.mtimeMs > updatedAt) updatedAt = Math.round(defStat.mtimeMs);
        } catch { }
        profiles.push({
          id: name,
          kind: 'all',
          site: null,
          browser,
          inAllowlist: false,
          active: isProfileActive(full, browser),
          lastUsedAt: updatedAt,
        });
      }
    }
  }

  sortKeptProfiles(profiles, mode, isolation);

  return {
    ok: true,
    profileFolder: dir,
    wslUnsupported: Boolean(inWsl),
    firefoxUnsupported: isFirefoxUnsupported(settings),
    enabled: Boolean(settings.browserSignIn),
    mode,
    match,
    isolation,
    sites,
    profiles,
  };
}

// Asynchronous counterpart to inspectKeptProfiles for HTTP routes and async
// host callers so profile directory sweeps never block Node's event loop.
export async function inspectKeptProfilesAsync({ agentDir, settings = {}, env = process.env, inWsl = IN_WSL } = {}) {
  const dir = agentDir || resolveSignInAgentDir({ env, inWsl });
  const mode = settings.browserSignInMode === 'allowlist' ? 'allowlist' : 'all';
  const match = settings.browserSignInMatch === 'exact' ? 'exact' : 'subdomains';
  const isolation = settings.browserSignInIsolation === 'shared' ? 'shared' : 'isolated';
  const sites = Array.isArray(settings.browserSignInSites) ? [...settings.browserSignInSites] : [];
  const allowSet = new Set(sites);

  let entries = [];
  try { entries = await readdir(dir); } catch { entries = []; }
  const candidates = entries.filter(name => KEPT_PROFILE_DIR_PATTERN.test(name));

  const inspected = await Promise.all(candidates.map(async name => {
    const full = path.join(dir, name);
    let st;
    try { st = await lstat(full); } catch { return null; }
    if (st.isSymbolicLink() || !st.isDirectory()) return null;

    const siteMatch = KEPT_SITE_DIR_PATTERN.exec(name);
    if (siteMatch) {
      const browser = browserLabelFromTag(siteMatch[1]);
      const [meta, active] = await Promise.all([readSiteMetaAsync(full), isProfileActiveAsync(full, browser)]);
      const site = typeof meta?.site === 'string' && meta.site ? meta.site : null;
      const lastUsedAt = Number.isFinite(meta?.lastUsedAt) ? meta.lastUsedAt : Math.round(st.mtimeMs);
      return {
        id: name,
        kind: 'site',
        site,
        browser,
        inAllowlist: Boolean(site && allowSet.has(site)),
        active,
        lastUsedAt,
        ...(meta?.matchMode ? { matchMode: meta.matchMode } : {}),
      };
    }

    const sharedMatch = KEPT_ALLOWLIST_SHARED_DIR_PATTERN.exec(name);
    if (sharedMatch) {
      const browser = browserLabelFromTag(sharedMatch[1]);
      const [meta, active, defStat] = await Promise.all([
        readSiteMetaAsync(full),
        isProfileActiveAsync(full, browser),
        stat(path.join(full, 'Default')).catch(() => null),
      ]);
      let updatedAt = Number.isFinite(meta?.lastUsedAt) ? meta.lastUsedAt : Math.round(st.mtimeMs);
      if (defStat && defStat.mtimeMs > updatedAt) updatedAt = Math.round(defStat.mtimeMs);
      return {
        id: name,
        kind: 'allowlist-shared',
        site: null,
        sites: Array.isArray(meta?.sites) ? meta.sites : [],
        browser,
        inAllowlist: mode === 'allowlist' && isolation === 'shared' && sites.length > 0,
        active,
        lastUsedAt: updatedAt,
        ...(meta?.matchMode ? { matchMode: meta.matchMode } : {}),
      };
    }

    const allMatch = KEPT_ALL_DIR_PATTERN.exec(name);
    if (allMatch) {
      const browser = browserLabelFromTag(allMatch[1]);
      const [active, defStat] = await Promise.all([
        isProfileActiveAsync(full, browser),
        stat(path.join(full, 'Default')).catch(() => null),
      ]);
      let updatedAt = Math.round(st.mtimeMs);
      if (defStat && defStat.mtimeMs > updatedAt) updatedAt = Math.round(defStat.mtimeMs);
      return {
        id: name,
        kind: 'all',
        site: null,
        browser,
        inAllowlist: false,
        active,
        lastUsedAt: updatedAt,
      };
    }
    return null;
  }));

  const profiles = sortKeptProfiles(inspected.filter(Boolean), mode, isolation);
  return {
    ok: true,
    profileFolder: dir,
    wslUnsupported: Boolean(inWsl),
    firefoxUnsupported: isFirefoxUnsupported(settings),
    enabled: Boolean(settings.browserSignIn),
    mode,
    match,
    isolation,
    sites,
    profiles,
  };
}

async function removeProfileDir(full, browserKind, { lockWaitMs = 2500 } = {}) {
  if (!existsSync(full)) return { status: 'removed' };
  let st;
  try { st = lstatSync(full); } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'removed' };
    return { status: 'busy' };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return { status: 'skipped' };

  if (browserKind === 'firefox') {
    // Same cross-process lock order as launchGecko (outer .dsh-lock -> inner
    // dsh-bidi-owner) so clearing can never race with a Firefox startup.
    let releaseOuter;
    try {
      releaseOuter = await acquireProfileLock(full + '.dsh-lock', { timeoutMs: 2500 });
    } catch {
      return { status: 'busy' };
    }
    try {
      if (!existsSync(full)) return { status: 'removed' };
      let releaseOwner;
      try {
        releaseOwner = await acquireProfileLock(path.join(full, 'dsh-bidi-owner'), { timeoutMs: 0 });
      } catch {
        return { status: 'inUse' };
      }
      try {
        const lock = path.join(full, 'parent.lock');
        if (await waitWhileFileBusy(lock, lockWaitMs)) return { status: 'busy' };
      } finally {
        await releaseOwner();
      }
      for (let attempt = 0; attempt < 5; attempt++) {
        try { rmSync(full, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 }); } catch { }
        if (!existsSync(full)) return { status: 'removed' };
        await delay(150);
      }
      return { status: 'busy' };
    } finally {
      await releaseOuter();
    }
  }

  try {
    const release = await acquireProfileLock(full + '.dsh-lock', { timeoutMs: 2500 });
    try {
      const activeUrl = readActivePortUrl(full);
      if (activeUrl && liveLeasePids(full, activeUrl).length > 0) {
        return { status: 'inUse' };
      }
      if (await waitWhileFileBusy(path.join(full, 'lockfile'), lockWaitMs)) {
        return { status: 'busy' };
      }
      // Lock directory sits beside `full` (`<full>.dsh-lock`), so removing `full`
      // inside the profile lock is safe and atomic against concurrent launches.
      for (let attempt = 0; attempt < 6; attempt++) {
        try { rmSync(full, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 }); } catch { }
        if (!existsSync(full)) return { status: 'removed' };
        await delay(150);
      }
      return { status: 'busy' };
    } finally {
      await release();
    }
  } catch {
    return { status: 'busy' };
  }
}

export async function clearKeptProfiles({
  agentDir,
  target = 'single',
  id = '',
  settings = {},
  env = process.env,
  inWsl = IN_WSL,
  agentsRunning = () => false,
  withIdleBrowserReleased = null,
  releaseIdleBrowser = null,
} = {}) {
  const dir = agentDir || resolveSignInAgentDir({ env, inWsl });
  const before = await inspectKeptProfilesAsync({ agentDir: dir, settings, env, inWsl });
  let targets = [];
  if (target === 'every') {
    targets = before.profiles;
  } else {
    if (typeof id !== 'string' || !KEPT_PROFILE_DIR_PATTERN.test(id) || path.basename(id) !== id) {
      return { ...before, ok: false, error: 'INVALID_PROFILE_ID' };
    }
    const found = before.profiles.find(item => item.id === id);
    if (!found) return { ...before, ok: true, removed: [], busy: [], inUse: [] };
    targets = [found];
  }

  if (!targets.length) {
    return { ...before, ok: true, removed: [], busy: [], inUse: [] };
  }

  const anyActive = targets.some(item => item.active);
  if (anyActive && agentsRunning()) {
    return { ...before, ok: false, reason: 'inUse', removed: [], busy: [], inUse: targets.filter(t => t.active).map(t => t.id) };
  }

  const performDelete = async () => {
    const removed = [], busy = [], inUse = [];
    const resolvedRoot = path.resolve(dir);
    for (const item of targets) {
      const full = path.resolve(dir, item.id);
      if (path.dirname(full) !== resolvedRoot) continue;
      const outcome = await removeProfileDir(full, item.browser);
      if (outcome.status === 'removed') removed.push(item.id);
      else if (outcome.status === 'inUse') inUse.push(item.id);
      else if (outcome.status === 'busy') busy.push(item.id);
    }
    return { removed, busy, inUse };
  };

  let outcome;
  if (anyActive && typeof withIdleBrowserReleased === 'function') {
    outcome = await withIdleBrowserReleased(performDelete, targets.filter(t => t.active).map(t => t.id));
  } else {
    if (anyActive && typeof releaseIdleBrowser === 'function') {
      try { await releaseIdleBrowser(); } catch { }
    }
    outcome = await performDelete();
  }
  const { removed = [], busy = [], inUse = [] } = outcome ?? {};

  const after = await inspectKeptProfilesAsync({ agentDir: dir, settings, env, inWsl });
  const ok = busy.length === 0 && inUse.length === 0;
  return {
    ...after,
    ok,
    ...(ok ? {} : { reason: inUse.length ? 'inUse' : 'busy' }),
    removed,
    busy,
    inUse,
  };
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    request.on('data', chunk => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Body too large'), { status: 413 }));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try { resolve(JSON.parse(text)); }
      catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
    });
    request.on('error', reject);
  });
}

export function createBrowserSignInHandler({
  settings = () => ({}),
  agentsRunning = () => false,
  policyApplying = () => false,
  withIdleBrowserReleased = null,
  releaseIdleBrowser = null,
  trustTransport = false,
  env = process.env,
  inWsl = IN_WSL,
  agentDir,
} = {}) {
  let busyOp = null;
  const pendingConfirms = new Map();
  const pruneConfirms = now => {
    for (const [token, rec] of pendingConfirms) {
      if (rec.expiresAt <= now) pendingConfirms.delete(token);
    }
    while (pendingConfirms.size >= MAX_CONFIRM_TOKENS) {
      const oldest = pendingConfirms.keys().next().value;
      if (oldest === undefined) break;
      pendingConfirms.delete(oldest);
    }
  };
  return async (request, response) => {
    const send = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify(body));
    };
    if (!isTrustedLocalSignInRequest(request, { trustTransport })) return send(403, { ok: false });
    const current = settings() ?? {};
    if (request.method === 'GET') {
      const inspected = await inspectKeptProfilesAsync({ agentDir, settings: current, env, inWsl });
      return send(200, { ...inspected, applying: Boolean(policyApplying()) });
    }
    if (request.method !== 'POST') return send(405, { ok: false });
    let body;
    try { body = await readJsonBody(request); }
    catch (error) { return send(error?.status ?? 400, { ok: false, error: error?.message ?? 'Bad request' }); }
    const target = body?.target === 'every' ? 'every' : 'single';
    const id = typeof body?.id === 'string' ? body.id : '';
    if (body?.op === 'prepare-clear') {
      if (target === 'single' && (!KEPT_PROFILE_DIR_PATTERN.test(id) || path.basename(id) !== id)) {
        return send(400, { ok: false, error: 'INVALID_PROFILE_ID' });
      }
      const now = Date.now();
      pruneConfirms(now);
      const token = randomBytes(32).toString('hex');
      const expiresAt = now + CONFIRM_TOKEN_TTL_MS;
      pendingConfirms.set(token, { target, id: target === 'every' ? '' : id, expiresAt });
      return send(200, { ok: true, confirmToken: token, target, id: target === 'every' ? '' : id, expiresAt });
    }
    if (body?.op !== 'clear') return send(400, { ok: false, error: 'Unsupported operation' });
    if (busyOp) return send(409, { ok: false, reason: 'busy' });
    const token = typeof body?.confirmToken === 'string' ? body.confirmToken : '';
    const now = Date.now();
    const record = token ? pendingConfirms.get(token) : null;
    if (!record || record.expiresAt <= now || record.target !== target || (target === 'single' && record.id !== id)) {
      if (record && record.expiresAt <= now) pendingConfirms.delete(token);
      return send(403, { ok: false, error: 'CONFIRMATION_REQUIRED' });
    }
    // Single-use confirmation token: consume before running deletion so replays fail.
    pendingConfirms.delete(token);
    busyOp = clearKeptProfiles({ agentDir, target, id, settings: current, env, inWsl, agentsRunning, withIdleBrowserReleased, releaseIdleBrowser });
    try {
      const result = await busyOp;
      const status = result.error === 'INVALID_PROFILE_ID' ? 400 : result.ok ? 200 : 409;
      return send(status, { ...result, applying: Boolean(policyApplying()) });
    } finally {
      busyOp = null;
    }
  };
}
