// Host API for inspecting and explicitly clearing kept DSH browser profiles (#133).
// Never follows symlinks or Windows junctions and never deletes profile data
// implicitly when settings change — only on an explicit trusted POST request.
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pluginDataRoot } from './data-paths.mjs';
import { trustedRequest } from './diagnostics.mjs';
import { IN_WSL, resolveWslAgentDir } from './browser-wsl.mjs';
import { acquireProfileLock } from './browser-profile-lock.mjs';
import { KEPT_ALL_DIR_PATTERN, KEPT_PROFILE_DIR_PATTERN, KEPT_SITE_DIR_PATTERN } from './browser-signin-policy.mjs';

export const BROWSER_SIGNIN_ROUTE = '/dsh-computer-use-win/api/browser-signin';
export const SITE_PROFILE_META_FILE = 'dsh-site-profile.json';
const LEASE_PREFIX = 'dsh-client-';
const MAX_BODY_BYTES = 16 * 1024;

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
  try {
    const fd = openSync(filePath, 'r+');
    closeSync(fd);
    return false;
  } catch (error) {
    return error?.code === 'EBUSY' || error?.code === 'EACCES' || error?.code === 'EPERM';
  }
}

function isProfileActive(dir, kindBrowser) {
  if (kindBrowser === 'firefox') {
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

export function inspectKeptProfiles({ agentDir, settings = {}, env = process.env, inWsl = IN_WSL } = {}) {
  const dir = agentDir || resolveSignInAgentDir({ env, inWsl });
  const mode = settings.browserSignInMode === 'allowlist' ? 'allowlist' : 'all';
  const match = settings.browserSignInMatch === 'exact' ? 'exact' : 'subdomains';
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

  profiles.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'site' ? -1 : 1;
    if (a.inAllowlist !== b.inAllowlist) return a.inAllowlist ? -1 : 1;
    return (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) || a.id.localeCompare(b.id);
  });

  return {
    ok: true,
    profileFolder: dir,
    wslUnsupported: Boolean(inWsl),
    firefoxUnsupported: settings.browserApp === 'firefox',
    enabled: Boolean(settings.browserSignIn),
    mode,
    match,
    sites,
    profiles,
  };
}

async function removeProfileDir(full, browserKind) {
  if (!existsSync(full)) return { status: 'removed' };
  let st;
  try { st = lstatSync(full); } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'removed' };
    return { status: 'busy' };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return { status: 'skipped' };

  if (browserKind === 'firefox') {
    if (isProfileActive(full, 'firefox')) return { status: 'inUse' };
    for (let attempt = 0; attempt < 5; attempt++) {
      try { rmSync(full, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 }); } catch { }
      if (!existsSync(full)) return { status: 'removed' };
      await delay(150);
    }
    return { status: 'busy' };
  }

  try {
    const release = await acquireProfileLock(full + '.dsh-lock', { timeoutMs: 2500 });
    try {
      const activeUrl = readActivePortUrl(full);
      if (activeUrl && liveLeasePids(full, activeUrl).length > 0) {
        return { status: 'inUse' };
      }
      if (existsSync(path.join(full, 'lockfile')) && isFileBusy(path.join(full, 'lockfile'))) {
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
  const before = inspectKeptProfiles({ agentDir: dir, settings, env, inWsl });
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

  const after = inspectKeptProfiles({ agentDir: dir, settings, env, inWsl });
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
  withIdleBrowserReleased = null,
  releaseIdleBrowser = null,
  env = process.env,
  inWsl = IN_WSL,
  agentDir,
} = {}) {
  let busyOp = null;
  return async (request, response) => {
    const send = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify(body));
    };
    if (!trustedRequest(request)) return send(403, { ok: false });
    const current = settings() ?? {};
    if (request.method === 'GET') {
      return send(200, inspectKeptProfiles({ agentDir, settings: current, env, inWsl }));
    }
    if (request.method !== 'POST') return send(405, { ok: false });
    if (busyOp) return send(409, { ok: false, reason: 'busy' });
    let body;
    try { body = await readJsonBody(request); }
    catch (error) { return send(error?.status ?? 400, { ok: false, error: error?.message ?? 'Bad request' }); }
    if (body?.op !== 'clear') return send(400, { ok: false, error: 'Unsupported operation' });
    const target = body.target === 'every' ? 'every' : 'single';
    const id = typeof body.id === 'string' ? body.id : '';
    busyOp = clearKeptProfiles({ agentDir, target, id, settings: current, env, inWsl, agentsRunning, withIdleBrowserReleased, releaseIdleBrowser });
    try {
      const result = await busyOp;
      const status = result.error === 'INVALID_PROFILE_ID' ? 400 : result.ok ? 200 : 409;
      return send(status, result);
    } finally {
      busyOp = null;
    }
  };
}
