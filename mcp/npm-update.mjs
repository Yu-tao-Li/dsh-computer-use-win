// Update only the npm installation that supplied this running plugin, using
// the package manager and profile selected by the DSH launcher.
import path from 'node:path';
import { readFileSync, realpathSync } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { trustedRequest } from './diagnostics.mjs';
import { PLUGIN_ROOT, probeReplaceable } from './update-guard.mjs';

export const NPM_UPDATE_ROUTE = '/dsh-computer-use-win/api/npm-update';
const name = 'dsh-computer-use-win';
const officialRegistry = 'https://registry.npmjs.org';
// Public npm mirrors in mainland China. The settings page finds the latest
// version through them when npm itself cannot be reached; the install then
// comes from the same place.
const npmMirrors = ['https://mirrors.cloud.tencent.com/npm', 'https://registry.npmmirror.com'];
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

async function matchesBackup(current, saved) {
  let item;
  try { item = await lstat(current); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  const old = await lstat(saved);
  if (item.isSymbolicLink() || old.isSymbolicLink()) {
    return item.isSymbolicLink() && old.isSymbolicLink() && await readlink(current) === await readlink(saved);
  }
  if (item.isDirectory() && old.isDirectory()) {
    const names = await readdir(saved);
    if ((await readdir(current)).length !== names.length) return false;
    for (const child of names) if (!await matchesBackup(path.join(current,child),path.join(saved,child))) return false;
    return true;
  }
  return item.isFile() && old.isFile() && item.size === old.size && (await readFile(current)).equals(await readFile(saved));
}

// pnpm can partially replace a directory on Windows before reporting a file
// lock. Keep the old package and profile records on the same volume until the
// newly installed version is verified. All writers use the host manifest lock.
async function replaceWithRecovery(profile, replace) {
  const entry = path.join(profile.dir, 'node_modules', name);
  const payload = realpathSync(entry);
  const backup = await mkdtemp(path.join(profile.dir, '.wcu-update-'));
  const items = [[payload, 'package']];
  if ((await lstat(entry)).isSymbolicLink()) items.push([entry, 'link']);
  for (const file of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) items.push([path.join(profile.dir, file), file]);
  let keep = false;
  const saved = [];
  try {
    for (const [current, key] of items) {
      const copy = path.join(backup, key);
      let exists = true;
      try { await lstat(current); } catch (error) { if (error.code !== 'ENOENT') throw error; exists = false; }
      if (exists) await cp(current, copy, { recursive:true, verbatimSymlinks:true });
      saved.push({current, key, copy, exists});
    }
    try { await replace(); } catch (original) {
      try {
        for (const { current, key, copy, exists } of saved) {
          if (exists && await matchesBackup(current, copy)) continue;
          const aside = path.join(backup, key + '.partial');
          try { await rename(current, aside); } catch (error) { if (error.code !== 'ENOENT') throw error; }
          if (exists) {
            await mkdir(path.dirname(current), {recursive:true});
            await rename(copy, current);
          }
        }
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
      if (response.status >= 500) { failure = fail('NPM_CHECK_FAILED', 'npm HTTP ' + response.status); continue; }
      if (!response.ok) throw fail('NPM_CHECK_FAILED', 'npm HTTP ' + response.status);
      return { manifest: await response.json(), source };
    }
    throw failure ?? fail('NPM_CHECK_FAILED', 'npm unavailable');
  }
  const installed = profile => readManifest(path.join(profile.dir, 'node_modules', name)).version;
  async function installation() {
    const profile = getProfile();
    if (!profile?.dir || !path.isAbsolute(profile.dir) || !path.isAbsolute(profile.packageManager?.command ?? '') ||
        !Array.isArray(profile.packageManager.args) || !profile.installAnchor) return null;
    const modules = realpathSync(path.join(profile.dir, 'node_modules'));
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
        // From here on pnpm owns the profile transaction. Never interrupt linking.
        op.progress = { phase: 'linking' };
        const args = ['add', '--save-exact', '--ignore-scripts', '--prefer-offline', spec, ...flags];
        await replaceWithRecovery(current.profile, async () => {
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
    const describe = version => send(200, { package: { source:'npm', installedVersion:version, runningVersion, profile:profileName } });
    const busy = () => request.method === 'GET' ? describe(operation.beforeVersion) : send(409, { failure:{ code:'OPERATION_BUSY' } });
    if (operation?.state === 'running') return busy();
    let context, beforeVersion;
    try {
      context = await installation();
      if (context) beforeVersion = installed(context.profile);
    } catch { /* The profile may be unsupported or concurrently changing. */ }
    if (operation?.state === 'running') return busy();
    if (!beforeVersion) return send(404, {});
    if (request.method === 'GET') return describe(beforeVersion);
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
