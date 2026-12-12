// Sets up the DSH browser extension's side of this computer for the current
// Windows user, with no step for the user: a copy of the extension in a fixed
// folder (the folder an unpacked install points at, refreshed on update), the
// native-messaging host with its manifest and pipe secret, and the HKCU
// registrations that let the installed Chrome, Edge, Brave and Chromium start
// that host for our extension ids only. Nothing here touches a browser profile.
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromiumApplication, isGeckoExecutable } from './browser-detection.mjs';
import { pluginDataPath, pluginDataRoot } from './data-paths.mjs';
import { IN_WSL } from './takeover.mjs';

export const HOST_NAME = 'com.dsh.computer_use';
// The unpacked development id (manifest key). Store listings add their ids.
export const EXTENSION_IDS = ['pjibdllmlcihclpkkdagglpoghdnhdoi'];
// A draft ID enables native messaging. Set listed only once the public page is live.
export const EXTENSION_STORES = Object.freeze({
  chrome: { id: 'gkkafiaamdmjfffnegnineckhabkbmgp', listed: true },
  edge: { id: 'jjoeekfcdjepbhjbkfaepdjoaihdnkga', listed: true },
});
const STORE_LOCALES = new Set(['zh-CN', 'en']);
export function withStoreLocale(url, hl) {
  if (!url || !STORE_LOCALES.has(hl)) return url;
  const parsed = new URL(url);
  parsed.searchParams.set('hl', hl);
  return parsed.toString();
}
const validStoreId = id => typeof id === 'string' && /^[a-p]{32}$/.test(id);
export function storeFor(browser, stores = EXTENSION_STORES, hl) {
  const visible = name => stores[name]?.listed === true && validStoreId(stores[name].id);
  if (browser === 'edge' && visible('edge')) {
    return { name: 'edge', url: withStoreLocale('https://microsoftedge.microsoft.com/addons/detail/' + stores.edge.id, hl) };
  }
  if (!visible('chrome')) return null;
  return { name: 'chrome', url: withStoreLocale('https://chromewebstore.google.com/detail/' + stores.chrome.id, hl) };
}
export const extensionIds = (stores = EXTENSION_STORES) =>
  [...new Set([...EXTENSION_IDS, ...Object.values(stores).map(store => store?.id).filter(validStoreId)])];
export const REGISTRY_ROOTS = {
  chrome: 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts',
  edge: 'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts',
  brave: 'HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts',
  chromium: 'HKCU\\Software\\Chromium\\NativeMessagingHosts',
};
// Where each browser's installer puts it, under Program Files, Program Files
// (x86) or (per-user installs) LOCALAPPDATA.
const BROWSER_EXES = {
  chrome: 'Google/Chrome/Application/chrome.exe',
  edge: 'Microsoft/Edge/Application/msedge.exe',
  brave: 'BraveSoftware/Brave-Browser/Application/brave.exe',
  chromium: 'Chromium/Application/chrome.exe',
};

const defaultLocalAppData = () => process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');

export function extensionPaths(localAppData) {
  const base = localAppData ? path.join(localAppData, 'dsh-computer-use-win') : pluginDataRoot();
  const installFolder = path.join(localAppData ? base : pluginDataPath(), 'browser-extension');
  const host = path.join(base, 'browser-host');
  // seen.json: which browsers the extension has connected from, kept by the
  // server, so the settings page knows it is installed while the browser is closed.
  return { base, installFolder, extension: path.join(base, 'browser-extension'), host, secretFile: path.join(host, 'secret'), config: path.join(host, 'host-config.json'), seenFile: path.join(host, 'seen.json') };
}

// One pipe per Windows user, so two users' DSH never meet.
export function extensionPipe(user = `${process.env.USERDOMAIN ?? ''}\\${os.userInfo().username}`) {
  return `\\\\.\\pipe\\dsh-wincu-browser-${createHash('sha1').update(user.toLowerCase()).digest('hex').slice(0, 12)}`;
}

function browserExecutable(browser, env) {
  if (!Object.hasOwn(BROWSER_EXES, browser)) return undefined;
  const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean);
  return roots.map(root => path.join(root, BROWSER_EXES[browser])).find(file => existsSync(file));
}

export function installedBrowsers(env = process.env) {
  return Object.keys(BROWSER_EXES).filter(browser => browserExecutable(browser, env));
}

const CUSTOM_BROWSER_EXES = Object.freeze({
  'chrome.exe': 'chrome',
  'msedge.exe': 'edge',
  'brave.exe': 'brave',
});

// Recognize a user-configured custom executable for HKCU native-host
// registration only when it is a local Chromium-family Chrome/Edge/Brave
// binary. openBrowserStore remains restricted to standard install roots.
export function extensionBrowserForPath(executable) {
  if (typeof executable !== 'string') return null;
  const trimmed = executable.trim();
  if (!trimmed || !/^[a-z]:[\\/]/i.test(trimmed)) return null;
  const browser = CUSTOM_BROWSER_EXES[path.win32.basename(trimmed).toLowerCase()];
  if (!browser) return null;
  try { if (!statSync(trimmed).isFile()) return null; } catch { return null; }
  if (isGeckoExecutable(trimmed) || !chromiumApplication(trimmed)) return null;
  return browser;
}

export function extensionBrowsersFor(settings, env = process.env) {
  const browsers = installedBrowsers(env);
  const custom = settings?.browserApp === 'custom' ? extensionBrowserForPath(settings.browserPath) : null;
  return custom && !browsers.includes(custom) ? [...browsers, custom] : browsers;
}

// Serializes background extension-host setup calls and re-runs once when a
// settings change adds a custom Chromium browser path not yet registered.
export function createExtensionHostSetup({ install, browsersFor = extensionBrowsersFor, logger } = {}) {
  let latest = null;
  let activeJob = null;
  let activeBrowsers = new Set();
  const attemptedBrowsers = new Set();

  const run = settings => {
    const browsers = browsersFor(settings);
    if (activeJob && browsers.every(browser => activeBrowsers.has(browser))) return activeJob;
    const previous = activeJob;
    const merged = [...new Set([...activeBrowsers, ...browsers])];
    const runBrowsers = new Set(merged);
    const job = (previous ? previous.catch(() => {}) : Promise.resolve())
      .then(() => install(merged))
      .then(result => {
        if (result?.nativeHostIssue) {
          logger?.warn?.('dsh-computer-use-win: browser extension host %s', result.nativeHostIssue);
          for (const browser of merged) attemptedBrowsers.add(browser);
        } else {
          logger?.info?.('dsh-computer-use-win: browser extension host %o', result?.registrations);
          for (const browser of merged) {
            const status = result?.registrations?.[browser];
            if (status === 'added' || status === 'kept') attemptedBrowsers.add(browser);
          }
        }
        return result;
      })
      .finally(() => {
        if (activeJob === job) {
          activeJob = null;
          activeBrowsers = new Set();
        }
      });
    activeJob = job;
    activeBrowsers = runBrowsers;
    return job;
  };

  return {
    getResult: () => latest,
    ensure(settings) {
      const browsers = browsersFor(settings);
      if (latest && browsers.every(browser => attemptedBrowsers.has(browser) || activeBrowsers.has(browser))) return latest;
      const job = run(settings);
      const tracked = job.catch(error => {
        if (latest === tracked) latest = null;
        logger?.warn?.('dsh-computer-use-win: browser extension host setup failed: %s', error?.message ?? error);
      });
      latest = tracked;
      return tracked;
    },
    setup(settings) {
      const job = run(settings);
      const tracked = job.catch(() => {
        if (latest === tracked) latest = null;
      });
      latest = tracked;
      return job;
    },
  };
}

function openBrowserStore(browser, url) {
  const file = browserExecutable(browser, process.env);
  if (!file) throw new Error('Browser is not installed');
  return new Promise((resolve, reject) => {
    const child = spawn(file, [url], { detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

// The plugin registers the host only where DSH really runs it. A test copies
// the plugin into the temporary folder, or loads it from a git checkout, and
// may not know about this: neither may write the real per-user registrations.
// WCU_BROWSER_EXTENSION_SETUP=0 turns the setup off, =1 forces it.
export function extensionSetupAllowed({ pluginRoot, home, env = process.env, tmp = os.tmpdir(), inWsl = IN_WSL } = {}) {
  if (inWsl) return false;
  if (env.WCU_BROWSER_EXTENSION_SETUP === '0') return false;
  if (env.WCU_BROWSER_EXTENSION_SETUP === '1') return true;
  if (process.platform !== 'win32' || !pluginRoot) return false;
  // The real path of the nearest existing folder, so short (8.3) names such
  // as ADMINI~1 in TEMP compare equal to long ones.
  const real = file => {
    let head = path.resolve(file), tail = '';
    for (;;) {
      try { return path.join(realpathSync.native(head), tail).toLowerCase(); } catch { }
      const parent = path.dirname(head);
      if (parent === head) return path.resolve(file).toLowerCase();
      tail = path.join(path.basename(head), tail); head = parent;
    }
  };
  const temp = real(tmp);
  const inTemp = file => { const resolved = real(file); return resolved === temp || resolved.startsWith(temp.endsWith(path.sep) ? temp : temp + path.sep); };
  if (inTemp(pluginRoot) || (home && inTemp(home))) return false;
  return !existsSync(path.join(pluginRoot, '.git'));
}

const runReg = (...args) => new Promise(resolve => execFile('reg', args, { encoding: 'utf8', windowsHide: true }, (error, stdout) => resolve({ status: error ? (error.code ?? 1) : 0, stdout: stdout ?? '' })));
const manifestVersion = async folder => { try { return JSON.parse(await readFile(path.join(folder, 'manifest.json'), 'utf8')).version; } catch { return null; } };

// The browser keeps loading an unpacked extension from this folder, so the
// folder itself stays: files are overwritten in place, files the new version
// dropped are removed, and manifest.json, which carries the version the
// extension compares, is written last.
async function filesIn(root, dir = '') {
  const entries = await readdir(path.join(root, dir), { withFileTypes: true }).catch(() => []);
  return (await Promise.all(entries.map(entry => entry.isDirectory() ? filesIn(root, path.join(dir, entry.name)) : [path.join(dir, entry.name)]))).flat();
}
async function folderHash(root) {
  const hash = createHash('sha256');
  for (const file of (await filesIn(root)).sort()) hash.update(file.replaceAll('\\', '/') + '\0').update(await readFile(path.join(root, file))).update('\0');
  return hash.digest('hex');
}
async function refreshFolder(source, target) {
  const wanted = await filesIn(source);
  for (const file of wanted.filter(file => file !== 'manifest.json')) {
    await mkdir(path.dirname(path.join(target, file)), { recursive: true });
    await copyFile(path.join(source, file), path.join(target, file));
  }
  const keep = new Set(wanted.map(file => file.toLowerCase()));
  for (const file of await filesIn(target)) if (!keep.has(file.toLowerCase())) await rm(path.join(target, file), { force: true });
  await copyFile(path.join(source, 'manifest.json'), path.join(target, 'manifest.json'));
}
const registered = async (reg, key) => /REG_SZ\s+(.+)\s*$/m.exec((await reg('query', key, '/ve')).stdout ?? '')?.[1]?.trim();

// Idempotent: unchanged files and registrations are left alone, so running it
// at every DSH start costs a few file reads and one registry query per
// browser, all off DSH's main thread.
export async function installExtensionHost({ pluginRoot, executable = process.execPath, localAppData, hostName = HOST_NAME, ids = extensionIds(),
  browsers = installedBrowsers(), pipe = extensionPipe(), reg = runReg, native = true, compile = compileWithCsc, probe = probeNativeHost } = {}) {
  const paths = extensionPaths(localAppData);
  await mkdir(paths.base, { recursive: true });
  if (process.platform === 'win32' && localAppData === undefined) {
    const powershell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const check = path.join(pluginRoot, 'scripts', 'check-extension-storage.ps1');
    await new Promise((resolve, reject) => execFile(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', check, '-Root', realpathSync.native(paths.base)],
      { windowsHide: true, timeout: 15000 }, (error, _stdout, stderr) => error ? reject(new Error(stderr.trim() || error.message)) : resolve()));
  }
  await mkdir(paths.host, { recursive: true });
  // The extension copy changes only when the plugin brings other files: a new
  // version, or changed files under the same version (a forgotten version
  // bump must not leave users on old code). The hash of the copied files is
  // kept beside the host, not in the folder the browser loads.
  const source = path.join(pluginRoot, 'extension');
  const shippedVersion = await manifestVersion(source);
  const shippedHash = await folderHash(source);
  const stampFile = path.join(paths.host, 'extension-copy.json');
  let stamp = null; try { stamp = JSON.parse(await readFile(stampFile, 'utf8')); } catch { }
  let extensionUpdated = false;
  if (shippedVersion && (await manifestVersion(paths.extension) !== shippedVersion || stamp?.hash !== shippedHash)) {
    await refreshFolder(source, paths.extension);
    await writeFile(stampFile, JSON.stringify({ version: shippedVersion, hash: shippedHash }) + '\n');
    extensionUpdated = true;
  }
  const manifest = path.join(paths.host, hostName + '.json');
  const setup = { pipe, secretFile: paths.secretFile, manifest, extension: paths.installFolder, extensionVersion: shippedVersion, extensionUpdated };
  const compiled = native ? await compileHost({ pluginRoot, folder: paths.host, compile }) : null;
  if (compiled) {
    let nativeHostIssue;
    try { nativeHostIssue = await probe(path.join(paths.host, compiled)); } catch { nativeHostIssue = 'launch-failed'; }
    // Leave existing working registrations and their files alone. A denied
    // launch is different from having no compiled host to attempt.
    if (nativeHostIssue) return { ...setup, program: null, nativeHostIssue, registrations: {} };
  }
  const write = async (file, text) => { let old = null; try { old = await readFile(file, 'utf8'); } catch { } if (old !== text) await writeFile(file, text); };
  await write(path.join(paths.host, 'host.mjs'), await readFile(path.join(pluginRoot, 'extension-host', 'host.mjs'), 'utf8'));
  // Keep the native host and its secret together in the user's private plugin data.
  if (!existsSync(paths.secretFile)) await writeFile(paths.secretFile, randomBytes(32), { flag: 'wx' }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  await write(paths.config, JSON.stringify({ pipe, secretFile: paths.secretFile, extensionDir: paths.installFolder }, null, 1) + '\n');
  // DSH Desktop is Electron: ELECTRON_RUN_AS_NODE lets it run the host script.
  // That stays as the fallback; the small compiled host is preferred.
  await write(path.join(paths.host, 'host.cmd'), `@set ELECTRON_RUN_AS_NODE=1&& "${executable}" "%~dp0host.mjs" %*\r\n`);
  const program = compiled ?? 'host.cmd';
  await write(manifest, JSON.stringify({ name: hostName, description: 'DSH Computer Use browser host', path: program, type: 'stdio',
    allowed_origins: ids.map(id => `chrome-extension://${id}/`) }, null, 1) + '\n');
  const registrations = Object.fromEntries(await Promise.all(browsers.map(async browser => {
    const key = `${REGISTRY_ROOTS[browser]}\\${hostName}`;
    if (await registered(reg, key) === manifest) return [browser, 'kept'];
    return [browser, (await reg('add', key, '/ve', '/t', 'REG_SZ', '/d', manifest, '/f')).status === 0 ? 'added' : 'failed'];
  })));
  if (compiled) for (const entry of await readdir(paths.host)) {
    if (/^browser-host-[0-9a-f]{12}\.exe$/.test(entry) && entry !== compiled) await rm(path.join(paths.host, entry), { force: true }).catch(() => { });
  }
  return { ...setup, program, registrations };
}

async function probeNativeHost(target) {
  const failure = await new Promise(resolve => execFile(target, ['--probe'], { windowsHide: true, timeout: 5000 }, error => resolve(error)))
    .catch(error => error);
  if (!failure) return null;
  // Node can report process creation denials as UNKNOWN. Only classify a policy
  // block once Windows itself has returned a corresponding native error.
  if (failure.killed || typeof failure.code === 'number') return 'launch-failed';
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const command = [
    'try { $start = New-Object System.Diagnostics.ProcessStartInfo',
    "$start.FileName = $env:WCU_BROWSER_HOST_PROBE; $start.Arguments = '--probe'; $start.UseShellExecute = $false",
    '$process = [Diagnostics.Process]::Start($start)',
    'if (-not $process.WaitForExit(3000)) { Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue } }',
    'catch { for ($err = $_.Exception; $null -ne $err; $err = $err.InnerException) {',
    'if ($err -is [ComponentModel.Win32Exception]) { Write-Output $err.NativeErrorCode; break } } }',
  ].join('\n');
  const code = await new Promise(resolve => execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', command], {
    env: { ...process.env, WCU_BROWSER_HOST_PROBE: target }, windowsHide: true, timeout: 5000,
  }, (error, stdout) => resolve(error ? null : Number(stdout.trim()))));
  return [577, 1260, 4551].includes(code) ? 'policy-blocked' : 'launch-failed';
}

// The compiler of the .NET Framework that every Windows 10 and 11 carries.
export function cscPath(env = process.env) {
  const windows = env.WINDIR || env.SystemRoot || 'C:\\Windows';
  return ['Framework64', 'Framework'].map(dir => path.join(windows, 'Microsoft.NET', dir, 'v4.0.30319', 'csc.exe')).find(file => existsSync(file)) ?? null;
}
// csc reads a path with forward slashes as options, so both are made absolute
// Windows paths first.
export async function compileWithCsc(source, output) {
  const csc = cscPath();
  if (!csc) throw new Error('csc.exe not found');
  source = path.win32.resolve(source); output = path.win32.resolve(output);
  await new Promise((resolve, reject) => execFile(csc, ['/nologo', '/codepage:65001', '/target:winexe', '/optimize+', `/out:${output}`, '/r:System.Web.Extensions.dll', source],
    { windowsHide: true, timeout: 60000 }, (error, stdout) => error ? reject(new Error(String(stdout || error.message).trim().slice(0, 500))) : resolve()));
}

// The C# host (extension-host/browser-host.cs) is compiled here, once per
// source: its name carries the source hash, so a browser still running an
// older one never blocks the update.
// Returns the program's file name, or null to keep host.cmd.
async function compileHost({ pluginRoot, folder, compile }) {
  try {
    const source = path.join(pluginRoot, 'extension-host', 'browser-host.cs');
    const hash = createHash('sha256').update(await readFile(source)).digest('hex').slice(0, 12);
    const name = `browser-host-${hash}.exe`, target = path.join(folder, name);
    if (!existsSync(target)) {
      const staging = path.join(folder, `browser-host-${hash}.${process.pid}.tmp.exe`);
      try { await compile(source, staging); await rename(staging, target); }
      finally { await rm(staging, { force: true }).catch(() => { }); }
    }
    return name;
  } catch { return null; }
}

// What the settings page shows: which browsers can start the host, and where
// the extension folder is. Reads only.
// `registrations` given: reuse them instead of asking the registry again.
export async function extensionHostState({ localAppData, hostName = HOST_NAME, reg = runReg, registrations } = {}) {
  const paths = extensionPaths(localAppData);
  const manifest = path.join(paths.host, `${hostName}.json`);
  registrations ??= Object.fromEntries(await Promise.all(Object.keys(REGISTRY_ROOTS).map(async browser => [browser, await registered(reg, `${REGISTRY_ROOTS[browser]}\\${hostName}`) === manifest])));
  let seen = {}; try { seen = JSON.parse(await readFile(paths.seenFile, 'utf8')); } catch { }
  return { extension: paths.installFolder, extensionVersion: await manifestVersion(paths.extension), registrations, seen };
}

// Where each browser keeps its profiles, under LOCALAPPDATA.
export const USER_DATA_DIRS = { chrome: 'Google/Chrome/User Data', edge: 'Microsoft/Edge/User Data', brave: 'BraveSoftware/Brave-Browser/User Data', chromium: 'Chromium/User Data' };

// Whether the extension is installed and switched on in a browser, read from
// each profile's own records the way Codex's checker does: Secure Preferences,
// then Preferences, extensions.settings[id]. state 0 or any disable reason
// means switched off (Edge's prompt to turn off developer-mode extensions does
// that); an unpacked install counts while its folder exists, a store install
// by a version folder under Extensions\<id>. Only these fields are kept, and a
// file is read again only after it changes. Reads only.
const profileRecords = new Map();
async function extensionRecords(file, ids) {
  let info;
  try { info = await stat(file); } catch { return new Map(); }
  const key = ids.join(), cached = profileRecords.get(file);
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size && cached.key === key) return cached.records;
  const records = new Map();
  try {
    const settings = JSON.parse(await readFile(file, 'utf8'))?.extensions?.settings ?? {};
    for (const id of ids) {
      const entry = settings[id];
      if (!entry || typeof entry !== 'object') continue;
      const reasons = entry.disable_reasons;
      records.set(id, { path: typeof entry.path === 'string' ? entry.path : null,
        disabled: entry.state === 0 || (Array.isArray(reasons) ? reasons.length > 0 : typeof reasons === 'number' && reasons !== 0) });
    }
  } catch { /* The browser may be rewriting its preferences. */ }
  profileRecords.set(file, { mtimeMs: info.mtimeMs, size: info.size, key, records });
  if (profileRecords.size > 64) profileRecords.delete(profileRecords.keys().next().value);
  return records;
}
export async function extensionInProfiles(browser, { localAppData = defaultLocalAppData(), ids = extensionIds() } = {}) {
  const none = { profiles: 0, installed: false, enabled: false };
  if (!USER_DATA_DIRS[browser]) return none;
  const root = path.join(localAppData, USER_DATA_DIRS[browser]);
  let names;
  try { names = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory() && (entry.name === 'Default' || /^Profile \d+$/.test(entry.name))).map(entry => entry.name); }
  catch { return none; }
  const result = { ...none };
  for (const name of names) {
    const dir = path.join(root, name);
    if (!existsSync(path.join(dir, 'Preferences'))) continue;
    result.profiles++;
    const [plain, secure] = await Promise.all(['Preferences', 'Secure Preferences'].map(file => extensionRecords(path.join(dir, file), ids)));
    // Secure Preferences wins per ID. An old development copy can coexist with a store installation.
    for (const [id, record] of new Map([...plain, ...secure])) {
      const unpacked = Boolean(record.path) && path.isAbsolute(record.path) && existsSync(record.path);
      const packed = (await readdir(path.join(dir, 'Extensions', id), { withFileTypes: true }).catch(() => [])).some(entry => entry.isDirectory());
      if (!unpacked && !packed) continue;
      result.installed = true;
      if (!record.disabled) result.enabled = true;
    }
  }
  return result;
}

// The settings page's card. GET: whether this DSH sets the extension up, the
// folder to load, and per browser whether it is installed, registered,
// connected now (the server's state file) or was connected before. POST:
// register the host now, for a browser installed since DSH started.
export const BROWSER_EXTENSION_ROUTE = '/dsh-computer-use-win/api/browser-extension';
// Browsers open their extensions page only from the address bar, never from
// a command line or a link, so the page shows this address to paste.
export const EXTENSION_PAGES = { edge: 'edge://extensions', chrome: 'chrome://extensions', brave: 'brave://extensions', chromium: 'chrome://extensions' };

// The page asks every few seconds while it waits for the extension; the
// registrations change only through setup, so the registry is asked at most
// once a minute, and again right after a setup.
const REGISTRATIONS_TTL_MS = 60000;
export function createBrowserExtensionHandler({ allowed = () => false, stateFile, setup = async () => { }, localAppData, hostName = HOST_NAME, reg = runReg, browsers = () => installedBrowsers(),
  launchableBrowsers = browsers,
  stores = EXTENSION_STORES, openStore = openBrowserStore, profiles = browser => extensionInProfiles(browser, { localAppData, ids: extensionIds(stores) }),
  getSetupResult = () => null, inWsl = IN_WSL } = {}) {
  let registrations = null, askedAt = 0;
  return async (request, response) => {
    const send = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify(body));
    };
    const { trustedRequest } = await import('./diagnostics.mjs');
    if (!trustedRequest(request)) return send(403, { ok: false });
    if (!['GET', 'POST'].includes(request.method)) return send(405, { ok: false });
    const profileFolder = process.env.WCU_BROWSER_PROFILE || path.join(extensionPaths(localAppData).base, 'agent-browser');
    if (inWsl) return send(200, { ok: true, available: false, profileFolder, browsers: [], reason: 'wsl', mode: 'wsl_boundary' });
    if (!allowed()) return send(200, { ok: true, available: false, profileFolder, browsers: [] });
    const query = new URL(request.url ?? BROWSER_EXTENSION_ROUTE, 'http://localhost').searchParams;
    const hl = STORE_LOCALES.has(query.get('hl')) ? query.get('hl') : undefined;
    const openIn = query.get('openStore');
    if (openIn !== null) {
      if (request.method !== 'POST') return send(405, { ok: false });
      // Never spawn user-configured arbitrary browserPath executables; only
      // standard install roots reported by launchableBrowsers may open the store.
      const store = launchableBrowsers().includes(openIn) ? storeFor(openIn, stores, hl) : null;
      if (!store) return send(404, { ok: false });
      try {
        const ready = await setup();
        if (ready?.nativeHostIssue) return send(503, { ok: false, nativeHostIssue: ready.nativeHostIssue });
        if (ready?.registrations?.[openIn] === false || ready?.registrations?.[openIn] === 'failed') return send(503, { ok: false });
        await openStore(openIn, store.url);
        return send(200, { ok: true });
      } catch {
        return send(503, { ok: false });
      }
    }
    let setupError = null, result;
    if (request.method === 'POST') try { result = await setup(); } catch (error) { setupError = String(error?.message ?? error).slice(0, 300); }
    const nativeHostIssue = (result ?? await getSetupResult())?.nativeHostIssue;
    const fresh = request.method === 'POST' || !registrations || Date.now() - askedAt > REGISTRATIONS_TTL_MS;
    const state = await extensionHostState({ localAppData, hostName, reg, ...(fresh ? {} : { registrations }) });
    if (fresh) { registrations = state.registrations; askedAt = Date.now(); }
    let live = [];
    try { live = JSON.parse(await readFile(stateFile, 'utf8')).browsers ?? []; } catch { }
    const installed = browsers();
    const launchable = launchableBrowsers();
    const ids = [...new Set([...installed, ...Object.keys(state.seen ?? {}), ...live.map(item => item.app)])].filter(id => EXTENSION_PAGES[id]);
    // inProfile: what the browser's own profiles say (installed, switched
    // on), so a closed browser and a switched-off extension read differently.
    const inProfiles = Object.fromEntries(await Promise.all(ids.map(async id => [id, await profiles(id).catch(() => null)])));
    return send(200, { ok: true, available: true, profileFolder, folder: state.extension, extensionVersion: state.extensionVersion,
      ...(setupError ? { setupError } : {}), ...(nativeHostIssue ? { nativeHostIssue } : {}),
      browsers: ids.map(id => {
        const connected = live.find(item => item.app === id), seen = state.seen?.[id];
        const store = storeFor(id, stores, hl);
        const altStore = id === 'edge' && store?.name === 'edge' ? storeFor('chrome', stores, hl) : null;
        const isInstalled = installed.includes(id);
        const canOpenStore = Boolean(store && launchable.includes(id));
        const customPath = isInstalled && !launchable.includes(id);
        return { id, installed: isInstalled, registered: Boolean(state.registrations[id]), connected: Boolean(connected),
          ...(live.some(item => item.app === id && item.updatePending === true) ? { updatePending: true } : {}),
          product: connected?.product ?? seen?.product ?? null, seenAt: seen?.at ?? null, page: EXTENSION_PAGES[id],
          inProfile: inProfiles[id] ? { installed: inProfiles[id].installed, enabled: inProfiles[id].enabled } : null,
          store: store?.url ?? null, canOpenStore, ...(customPath ? { customPath: true } : {}),
          ...(altStore ? { altStore: altStore.url } : {}), ...(id === 'edge' && store?.name === 'chrome' ? { otherStore: true } : {}) };
      }) });
  };
}

export async function uninstallExtensionHost({ localAppData, hostName = HOST_NAME, browsers = Object.keys(REGISTRY_ROOTS), reg = runReg } = {}) {
  const paths = extensionPaths(localAppData);
  const manifest = path.join(paths.host, `${hostName}.json`);
  // Only a registration that points at our manifest is ours to remove.
  const removed = Object.fromEntries(await Promise.all(browsers.map(async browser => {
    const key = `${REGISTRY_ROOTS[browser]}\\${hostName}`;
    return [browser, await registered(reg, key) === manifest ? (await reg('delete', key, '/f')).status === 0 : false];
  })));
  // A host a browser still runs keeps its program until that browser lets go.
  await rm(paths.host, { recursive: true, force: true, maxRetries: 2 }).catch(() => { });
  return removed;
}
