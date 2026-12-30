// Update only the npm installation that supplied this running plugin, using
// the package manager and profile selected by the DSH launcher.
import path from 'node:path';
import { constants, createReadStream, readFileSync, realpathSync } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { trustedRequest } from './diagnostics.mjs';
import { PLUGIN_ROOT, probeReplaceable } from './update-guard.mjs';

export const NPM_UPDATE_ROUTE = '/dsh-computer-use-win/api/npm-update';
export const NPM_PACKAGE_NAME = 'dsh-computer-use-win';
export const OFFICIAL_NPM_REGISTRY = 'https://registry.npmjs.org';
const name = NPM_PACKAGE_NAME;
const officialRegistry = OFFICIAL_NPM_REGISTRY;
// Public npm mirrors in mainland China. The settings page finds the latest
// version through them when npm itself cannot be reached; the install then
// comes from the same place.
const npmMirrors = ['https://mirrors.cloud.tencent.com/npm', 'https://registry.npmmirror.com'];
export const DEFAULT_NPM_REGISTRIES = Object.freeze([officialRegistry, ...npmMirrors]);
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const cmpDigits = (a, b) => a.length - b.length || (a === b ? 0 : a < b ? -1 : 1);

// Strict SemVer 2.0 comparison (no third-party dependencies).
// Ignores +build metadata for precedence, rejects leading zeros in numeric identifiers,
// and compares arbitrary-length numeric segments without precision loss.
export function compareSemver(a, b) {
  const ma = SEMVER_RE.exec(String(a ?? '').trim());
  const mb = SEMVER_RE.exec(String(b ?? '').trim());
  if (!ma || !mb || [ma, mb].some(m => m[4]?.split('.').some(v => /^0\d+$/.test(v)))) return null;
  for (let i = 1; i <= 3; i++) {
    const diff = cmpDigits(ma[i], mb[i]);
    if (diff !== 0) return diff;
  }
  const pa = ma[4] ? ma[4].split('.') : null;
  const pb = mb[4] ? mb[4].split('.') : null;
  if (!pa && !pb) return 0;
  if (!pa) return 1;
  if (!pb) return -1;
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    if (i >= pa.length) return -1;
    if (i >= pb.length) return 1;
    const xa = pa[i], xb = pb[i];
    const na = /^\d+$/.test(xa), nb = /^\d+$/.test(xb);
    if (na && nb) {
      const diff = cmpDigits(xa, xb);
      if (diff !== 0) return diff;
    } else if (na !== nb) {
      return na ? -1 : 1;
    } else if (xa !== xb) {
      return xa < xb ? -1 : 1;
    }
  }
  return 0;
}

// Read-only update check for standalone MCP CLIs / Web UI (opt-in only, never auto-runs).
// Reuses the exact same official registry + China mirror failover policy as DSH Desktop.
export async function checkStandaloneNpmUpdate({
  currentVersion,
  registries = DEFAULT_NPM_REGISTRIES,
  timeoutMs = 8000,
  fetchImpl = fetch,
  signal,
} = {}) {
  const sources = Array.isArray(registries) && registries.length ? registries : DEFAULT_NPM_REGISTRIES;
  let lastError = 'npm unavailable';
  for (const source of sources) {
    const cleanSource = String(source).replace(/\/+$/, '');
    let response;
    try {
      const timeoutSig = AbortSignal.timeout(timeoutMs);
      const reqSig = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;
      response = await fetchImpl(`${cleanSource}/${NPM_PACKAGE_NAME}/latest`, {
        cache: 'no-store',
        redirect: 'error',
        signal: reqSig,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      lastError = String(err?.message ?? err).slice(0, 200);
      continue;
    }
    if (response.status === 408 || response.status === 429 || response.status >= 500) {
      lastError = `npm HTTP ${response.status}`;
      continue;
    }
    if (!response.ok) {
      throw fail('NPM_CHECK_FAILED', `npm HTTP ${response.status}`);
    }
    let manifest;
    try {
      manifest = await response.json();
    } catch {
      lastError = 'invalid registry JSON';
      continue;
    }
    const latestVersion = typeof manifest?.version === 'string' ? manifest.version.trim() : '';
    if (manifest?.name !== NPM_PACKAGE_NAME) {
      throw fail('NPM_CHECK_FAILED', 'Unexpected package manifest returned by registry.');
    }
    const cmp = compareSemver(latestVersion, currentVersion);
    if (cmp === null) {
      throw fail('NPM_CHECK_FAILED', 'Invalid SemVer version returned or installed.');
    }
    const updateAvailable = cmp > 0;
    const upgradeCommand = cleanSource === officialRegistry
      ? `npm install -g ${NPM_PACKAGE_NAME}@latest`
      : `npm install -g ${NPM_PACKAGE_NAME}@latest --registry=${cleanSource}`;
    return {
      ok: true,
      packageName: NPM_PACKAGE_NAME,
      currentVersion: String(currentVersion || 'unknown'),
      latestVersion,
      updateAvailable,
      registry: cleanSource,
      upgradeCommand,
    };
  }
  throw fail('NPM_CHECK_FAILED', lastError);
}
const readManifest = directory => JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8'));
const fail = (code, message) => Object.assign(new Error(message), { updateCode: code });

async function hostTools(profile) {
  const require = createRequire(profile.installAnchor);
  const boot = require.resolve('@deepseek-ai/dsh-app-boot');
  const { evaluatePluginCompatibility, readProfileVersionExemptions } = await import(pathToFileURL(boot).href);
  const { withFileLock } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-atomic-write')).href);
  const semver = createRequire(boot)('semver');
  return { semver, withFileLock, compatible: manifest => {
    const issue = evaluatePluginCompatibility(manifest, readProfileVersionExemptions(profile.dir));
    return !issue || issue.exempted;
  } };
}

const copyOptions = { recursive: true, mode: constants.COPYFILE_FICLONE };
async function statIfPresent(file) {
  try { return await lstat(file); } catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

async function fileDigest(file, options) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, options)) hash.update(chunk);
  return hash.digest('hex');
}

// A DSH desktop profile links DSH's own packages into node_modules (`link:`
// dependencies into the DSH installation). pnpm makes each one a symbolic link
// where the user may create one, otherwise a junction. fs.cp would recreate
// either as a symbolic link, which most users may not create (EPERM), and no
// update could start. The snapshot records each link's target instead, and
// never enters a link.
async function snapshot(current, saved, links, signal) {
  await cp(current, saved, { ...copyOptions, async filter(item) {
    signal.throwIfAborted();
    if (!(await lstat(item)).isSymbolicLink()) return true;
    links.set(item, await readlink(item));
    return false;
  } });
}

// A recorded link goes back the way pnpm made it: a symbolic link where
// allowed, otherwise a junction to the same folder.
async function restoreLink(current, target, displaced) {
  const item = await statIfPresent(current);
  if (item?.isSymbolicLink() && await readlink(current) === target) return;
  if (item) await rename(current, path.join(displaced, randomUUID()));
  await mkdir(path.dirname(current), { recursive: true });
  try { await symlink(target, current, 'dir'); }
  catch (error) {
    if (error.code !== 'EPERM') throw error;
    await symlink(path.resolve(path.dirname(current), target), current, 'junction');
  }
}

const isInside = (folder, item) => {
  const relative = path.relative(folder, item);
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
};

// Merge the snapshot back without replacing an unchanged, possibly open DLL.
// Never write through a pnpm hard link or follow a link during recovery.
async function restoreEntry(current, saved, displaced, links) {
  if (links.has(current)) return restoreLink(current, links.get(current), displaced);
  const previous = await statIfPresent(saved), item = await statIfPresent(current);
  if (previous && item) {
    if (previous.isDirectory() && item.isDirectory()) {
      const names = new Set([...await readdir(saved), ...await readdir(current)]);
      for (const link of links.keys()) if (path.dirname(link) === current) names.add(path.basename(link));
      for (const child of names) await restoreEntry(path.join(current, child), path.join(saved, child), displaced, links);
      return;
    }
    if (previous.isFile() && item.isFile() && previous.size === item.size) {
      const equal = item.size <= 128 * 1024
        ? (await readFile(current)).equals(await readFile(saved))
        : await fileDigest(current) === await fileDigest(saved);
      if (equal) return;
    }
  }
  if (item) await rename(current, path.join(displaced, randomUUID()));
  if (!previous) return;
  await cp(saved, current, copyOptions);
  // The snapshot holds no links: put back the ones that were inside it.
  for (const [link, target] of links) if (isInside(current, link)) await restoreLink(link, target, displaced);
}

// pnpm can change hoisted dependencies, shims and its internal locks as well as
// the plugin. Snapshot the profile's installed tree under its manifest lock.
async function replaceWithRecovery(profile, signal, replace) {
  const modules = path.join(profile.dir, 'node_modules');
  const physicalModules = realpathSync(modules);
  const backup = await mkdtemp(path.join(profile.dir, '.wcu-update-'));
  const entries = [[physicalModules, 'node_modules']];
  for (const file of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) entries.push([path.join(profile.dir, file), file]);
  const links = new Map();
  if ((await lstat(modules)).isSymbolicLink()) links.set(modules, await readlink(modules));
  let keep = false;
  try {
    for (const [current, entry] of entries) {
      if (await statIfPresent(current)) await snapshot(current, path.join(backup, entry), links, signal);
    }
    signal.throwIfAborted();
    try { await replace(); } catch (original) {
      try {
        const displaced = path.join(backup, '.partial');
        await mkdir(displaced);
        if (links.has(modules)) await restoreLink(modules, links.get(modules), displaced);
        for (const [current, entry] of entries) await restoreEntry(current, path.join(backup, entry), displaced, links);
      } catch {
        keep = true;
        throw fail('UPDATE_RECOVERY_REQUIRED', backup);
      }
      throw original;
    }
  } finally {
    if (!keep) await rm(backup, { recursive:true, force:true, maxRetries:3 }).catch(() => {});
  }
}

function runPnpm(profile, args, { signal, progress } = {}) {
  const manager = profile.packageManager;
  return new Promise((resolve, reject) => {
    // DSH Desktop supplies its release-age policy in the launch arguments.
    // Use that same policy for download, installation and subsequent host operations.
    const child = spawn(manager.command, [...manager.args, ...args], {
      cwd: profile.dir, env: { ...process.env, ...manager.env }, windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'], signal,
    });
    let output = '', line = '';
    child.stdout.setEncoding('utf8').on('data', chunk => {
      output = (output + chunk).slice(-16384);
      if (!progress) return;
      line += chunk;
      const lines = line.split('\n');
      line = lines.pop().slice(-16384);
      for (const item of lines) {
        let event;
        try { event = JSON.parse(item); } catch { continue; }
        if (event.name === 'pnpm:fetching-progress') progress(event);
      }
    });
    child.stderr.setEncoding('utf8').on('data', chunk => { output = (output + chunk).slice(-16384); });
    let processError;
    child.on('error', error => { processError = error; });
    child.once('close', code => {
      if (processError) return reject(processError);
      if (code === 0) return resolve();
      const reason = /ERR_PNPM_(?:MINIMUM_RELEASE_AGE_VIOLATION|NO_MATURE_MATCHING_VERSION|TRUST_DOWNGRADE)/.test(output)
        ? 'NPM_POLICY_REFUSED' : 'NPM_INSTALL_FAILED';
      reject(fail(reason, output.match(/ERR_PNPM_[A-Z_]+/)?.[0] ?? 'pnpm exit ' + code));
    });
  });
}

export function createNpmUpdateHandler({ getProfile, agentsRunning = () => false, root = PLUGIN_ROOT, registry = officialRegistry, registries, loadHost = hostTools, run = runPnpm, probe = probeReplaceable }) {
  let operation, abort, verifiedProfile, runningVersion, profileName = null;
  // For local filtering in Settings only. Neither field is sent to a registry.
  // Resolve the real host, never infer its version from an MCP bridge or a range.
  let cachedClient;
  async function localFacts(profile) {
    const facts = {};
    try {
      const host = readManifest(path.dirname(createRequire(profile.installAnchor).resolve('@deepseek-ai/dsh/package.json')));
      if (host.name === '@deepseek-ai/dsh' && typeof host.version === 'string') facts.dshVersion = host.version;
    } catch { /* A bundled host may not expose the package. */ }
    try {
      const dir = path.join(root, 'mcp');
      const file = path.join(dir, 'client.js');
      if (!(await lstat(dir)).isDirectory()) return facts;
      const identity = stat => [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join('/');
      const stat = await lstat(file, { bigint: true });
      if (!stat.isFile() || stat.size < 1n || stat.size > 4n * 1024n * 1024n) return facts;
      const stamp = identity(stat);
      if (cachedClient?.stamp !== stamp) {
        const digest = await fileDigest(file, { end: Number(stat.size) - 1 });
        const after = await lstat(file, { bigint: true });
        if (!after.isFile() || identity(after) !== stamp) return facts;
        cachedClient = { stamp, digest };
      }
      facts.clientSha256 = cachedClient.digest;
    } catch { /* Missing, changing or unreadable files cannot match a rule. */ }
    return facts;
  }
  const sources = registries ?? (registry === officialRegistry ? [officialRegistry, ...npmMirrors] : [registry]);
  // The first registry that answers. A mirror is asked only when the one
  // before it cannot be reached; an answer naming another version still
  // means "check again".
  async function latestManifest(signal) {
    let failure;
    for (const source of sources) {
      let response;
      try {
        response = await fetch(source + '/' + name + '/latest', {
          cache: 'no-store', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(sources.length > 1 ? 8000 : 15000)]),
        });
      } catch (error) {
        signal.throwIfAborted();
        failure = fail('NPM_CHECK_FAILED', String(error?.message ?? error).slice(0, 200));
        continue;
      }
      if (response.status === 408 || response.status === 429 || response.status >= 500) {
        failure = fail('NPM_CHECK_FAILED', 'npm HTTP ' + response.status);
        continue;
      }
      if (!response.ok) throw fail('NPM_CHECK_FAILED', 'npm HTTP ' + response.status);
      let manifest;
      try {
        manifest = await response.json();
      } catch {
        signal.throwIfAborted();
        failure = fail('NPM_CHECK_FAILED', 'invalid registry JSON');
        continue;
      }
      if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
        failure = fail('NPM_CHECK_FAILED', 'invalid registry JSON');
        continue;
      }
      return { manifest, source };
    }
    throw failure ?? fail('NPM_CHECK_FAILED', 'npm unavailable');
  }
  const installed = profile => readManifest(path.join(profile.dir, 'node_modules', name)).version;
  async function installation() {
    const profile = getProfile();
    if (!profile?.dir || !path.isAbsolute(profile.dir) || !path.isAbsolute(profile.packageManager?.command ?? '') ||
        !Array.isArray(profile.packageManager.args) || !profile.installAnchor) return null;
    const modules = realpathSync(path.join(profile.dir, 'node_modules'));
    // Only this profile is locked. A shared external modules directory belongs
    // to other writers and cannot be restored under this profile's lock.
    const relativeModules = path.relative(realpathSync(profile.dir), modules);
    if (!relativeModules || relativeModules.startsWith('..'+path.sep) || relativeModules === '..' || path.isAbsolute(relativeModules)) return null;
    const actual = realpathSync(path.join(modules, name));
    const relative = path.relative(modules, actual);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
    if (verifiedProfile !== profile.dir && actual !== realpathSync(root)) return null;
    const spec = readManifest(profile.dir).dependencies?.[name];
    const tools = await loadHost(profile);
    const manifest = readManifest(actual);
    // An npm install, or a package file such as a test build: both update from
    // npm. A linked working copy resolves outside node_modules (refused above).
    const updatable = typeof spec === 'string' && (tools.semver.validRange(spec) || spec === 'latest' || /^file:.+\.tgz$/i.test(spec));
    if (!updatable || manifest.name !== name) return null;
    runningVersion ??= manifest.version;
    profileName = typeof profile.name === 'string' ? profile.name : null;
    verifiedProfile = profile.dir;
    return { profile, ...tools };
  }
  async function install(context, target, op, signal) {
    try {
      if (agentsRunning()) throw fail('AGENTS_RUNNING', 'A DSH task is running.');
      const { manifest, source } = await latestManifest(signal);
      if (manifest.name !== name || manifest.version !== target || !context.semver.gt(target, op.beforeVersion)) {
        throw fail('RESOLVED_VERSION_MISMATCH', 'The npm target changed. Check again.');
      }
      if (!context.compatible(manifest)) throw fail('INCOMPATIBLE_HOST', 'The release requires a different DSH version.');
      const spec = name + '@' + target;
      const flags = ['--registry=' + source, '--reporter=ndjson'];
      op.progress = { phase: 'downloading' };
      await run(context.profile, ['store', 'add', spec, ...flags], { signal, progress(event) {
        if (Number.isFinite(event.size)) op.progress.size = event.size;
        if (Number.isFinite(event.downloaded)) op.progress.downloaded = event.downloaded;
      } });
      signal.throwIfAborted();
      await context.withFileLock(path.join(context.profile.dir, 'package.json'), async () => {
        const current = await installation();
        if (!current || current.profile.dir !== context.profile.dir || installed(current.profile) !== op.beforeVersion) {
          throw fail('RESOLVED_VERSION_MISMATCH', 'The active installation changed.');
        }
        if (!(await probe(realpathSync(path.join(current.profile.dir, 'node_modules', name)))).ready) throw fail('UPDATE_LOCKED', 'The plugin directory is in use.');
        signal.throwIfAborted();
        if (agentsRunning()) throw fail('AGENTS_RUNNING', 'A DSH task is running.');
        op.progress = { phase: 'preparing' };
        const args = ['add', '--save-exact', '--ignore-scripts', '--prefer-offline', spec, ...flags];
        await replaceWithRecovery(current.profile, signal, async () => {
          if (agentsRunning()) throw fail('AGENTS_RUNNING', 'A DSH task is running.');
          // No cancellation between this point and verification or rollback.
          op.progress = { phase: 'linking' };
          await run(current.profile, args);
          if (installed(current.profile) !== target || readManifest(current.profile.dir).dependencies?.[name] !== target) {
            throw fail('RESOLVED_VERSION_MISMATCH', 'The requested version could not be verified on disk.');
          }
        });
      }, { signal, waitMs:60000 });
      op.installedVersion = target;
      op.outcome = { restartRequired: true };
      op.state = 'succeeded';
    } catch (error) {
      op.state = signal.aborted ? 'cancelled' : 'failed';
      op.failure = { code: error.updateCode ?? 'NPM_INSTALL_FAILED', retryable: error.updateCode !== 'UPDATE_RECOVERY_REQUIRED' };
      if (error.updateCode) op.failure.message = error.message;
    }
  }
  const handler = async (request, response) => {
    const send = (status, body) => {
      response.writeHead(status, { 'content-type':'application/json; charset=utf-8', 'cache-control':'no-store' });
      response.end(JSON.stringify(body));
    };
    if (!trustedRequest(request)) return send(403, {});
    const query = new URL(request.url, 'http://localhost').searchParams;
    if (query.has('operationId')) {
      if (!operation || query.get('operationId') !== operation.operationId) return send(404, {});
      if (request.method === 'POST' && query.get('cancel') === '1') {
        if (operation.state !== 'running' || operation.progress.phase === 'linking') return send(409, {});
        abort.abort();
      } else if (request.method !== 'GET') return send(405, {});
      return send(200, { operation });
    }
    if (!['GET', 'POST'].includes(request.method)) return send(405, {});
    const describe = (version, facts) => send(200, { package: { source:'npm', installedVersion:version, runningVersion, profile:profileName, ...facts } });
    const busy = () => request.method === 'GET' ? describe(operation.beforeVersion) : send(409, { failure:{ code:'OPERATION_BUSY' } });
    if (operation?.state === 'running') return busy();
    let context, beforeVersion;
    try {
      context = await installation();
      if (context) beforeVersion = installed(context.profile);
    } catch { /* The profile may be unsupported or concurrently changing. */ }
    if (operation?.state === 'running') return busy();
    if (!beforeVersion) return send(404, {});
    if (request.method === 'GET') {
      if (beforeVersion !== runningVersion) return describe(beforeVersion);
      const facts = await localFacts(context.profile);
      return operation?.state === 'running' ? busy() : describe(beforeVersion, facts);
    }
    const target = query.get('version');
    if (!context.semver.valid(target) || !context.semver.gt(target, beforeVersion)) return send(400, { failure:{ code:'RESOLVED_VERSION_MISMATCH' } });
    operation = { operationId:randomUUID(), state:'running', beforeVersion, progress:{phase:'resolving'} };
    abort = new AbortController();
    void install(context, target, operation, abort.signal);
    return send(202, { operation });
  };
  // True while an update runs: the folder check (mcp/update-guard.mjs) must
  // not move the plugin's folder then.
  handler.busy = () => operation?.state === 'running';
  return handler;
}
