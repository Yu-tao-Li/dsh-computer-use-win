import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isGeckoExecutable } from './browser-detection.mjs';
import { linuxPath } from './platform-env.mjs';

const readText = file => {
  try { return readFileSync(file, 'utf8'); } catch { return ''; }
};

export const NAT_UNREACHABLE_MESSAGE =
  'Windows browser loopback (127.0.0.1) is unreachable from WSL2 NAT networking. Enable WSL2 mirrored networking (networkingMode=mirrored in .wslconfig) or run DSH Desktop natively on Windows.';

export const NETWORKING_UNKNOWN_MESSAGE =
  'Could not confirm WSL2 networking mode via wslinfo --networking-mode (neither "nat" nor "mirrored" was confirmed). Verify WSL2 networkingMode=mirrored in .wslconfig or run DSH Desktop natively on Windows.';

export function isWslEnv(opts = {}) {
  if (opts.wsl !== undefined) return Boolean(opts.wsl);
  const platform = opts.platform ?? process.platform;
  if (platform !== 'linux') return false;
  const env = opts.env ?? process.env;
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
  const procVersion = opts.procVersion ?? readText('/proc/version');
  const osRelease = opts.osRelease ?? readText('/proc/sys/kernel/osrelease');
  return /microsoft|wsl/i.test(`${procVersion}\n${osRelease}`);
}

export const IN_WSL = isWslEnv();

export function wslDistroName(opts = {}) {
  const env = opts.env ?? process.env;
  return String(opts.distro ?? (env.WSL_DISTRO_NAME || 'WSL'));
}

export function currentPidNamespace(opts = {}) {
  if (isWslEnv(opts)) return `wsl:${wslDistroName(opts)}`;
  const platform = opts.platform ?? process.platform;
  return platform === 'win32' ? 'win32' : 'linux';
}

export function probeLocalPid(pid, pidNs, opts = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return { alive: false, known: false };
  const currentNs = opts.currentNs ?? currentPidNamespace(opts);
  if (pidNs && pidNs !== currentNs) return { alive: false, known: false };
  const kill = opts.kill ?? process.kill;
  try {
    kill(pid, 0);
    return { alive: true, known: true };
  } catch (error) {
    if (error?.code === 'ESRCH') return { alive: false, known: true };
    if (error?.code === 'EPERM') return { alive: true, known: true };
    return { alive: true, known: false };
  }
}

export function isLocalPidAlive(pid, pidNs, opts = {}) {
  return probeLocalPid(pid, pidNs, opts).alive;
}

export function canSweepProfileDir(meta, opts = {}) {
  if (!meta || typeof meta !== 'object') return false;
  if (meta.marker !== 'wcu-agent-profile') return false;
  const currentNs = opts.currentNs ?? currentPidNamespace(opts);
  if (!meta.ns || meta.ns !== currentNs) return false;
  const hasUid = opts.uid !== undefined || typeof process.getuid === 'function';
  if (hasUid) {
    const currentUid = opts.uid ?? process.getuid();
    if (!Number.isInteger(meta.uid) || meta.uid !== currentUid) return false;
  }
  if (!Number.isInteger(meta.pid) || meta.pid <= 0) return false;
  const mcpProbe = probeLocalPid(meta.pid, meta.ns, { ...opts, currentNs });
  if (mcpProbe.alive || !mcpProbe.known) return false;
  if (meta.browserExited === true) return true;
  if (!Number.isInteger(meta.browserPid) || meta.browserPid <= 0) return false;
  const browserProbe = probeLocalPid(meta.browserPid, meta.ns, { ...opts, currentNs });
  if (browserProbe.alive || !browserProbe.known) return false;
  return true;
}

const unescapeMountField = text =>
  String(text ?? '')
    .replace(/\\040/g, ' ')
    .replace(/\\011/g, '\t')
    .replace(/\\012/g, '\n')
    .replace(/\\134/g, '\\');

export function isDrvFsPath(targetPath, opts = {}) {
  if (!targetPath || typeof targetPath !== 'string') return false;
  const normalized = path.posix.resolve(targetPath.replaceAll('\\', '/'));
  if (/^\/mnt\/[a-z](?:\/|$)/i.test(normalized)) return true;
  const mountsText = opts.mountsText ?? readText('/proc/mounts');
  if (!mountsText) return false;
  let bestLen = -1;
  let bestMatch = null;
  for (const line of mountsText.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 4) continue;
    const source = unescapeMountField(parts[0]);
    const mountPoint = path.posix.resolve(unescapeMountField(parts[1]));
    const fsType = parts[2];
    const mountOpts = unescapeMountField(parts[3]);
    const matches =
      mountPoint === '/'
        ? normalized.startsWith('/')
        : normalized === mountPoint || normalized.startsWith(mountPoint + '/');
    if (matches && mountPoint.length > bestLen) {
      bestLen = mountPoint.length;
      bestMatch = { source, fsType, mountOpts };
    }
  }
  if (!bestMatch) return false;
  if (bestMatch.fsType === 'drvfs') return true;
  if (bestMatch.fsType === '9p') {
    return /^[a-z]:/i.test(bestMatch.source) || /(?:^|,|;)aname=drvfs(?:;|,|$)/i.test(bestMatch.mountOpts);
  }
  return false;
}

function realPathOrAncestor(targetPath, opts = {}) {
  const realpath = opts.realpathSync ?? (realpathSync.native ?? realpathSync);
  let probe = path.posix.resolve(targetPath);
  for (;;) {
    try {
      const resolved = realpath(probe);
      return resolved && typeof resolved === 'string' ? resolved : null;
    } catch (error) {
      if (error?.code !== 'ENOENT') return null;
      const parent = path.posix.dirname(probe);
      if (parent === probe) return null;
      probe = parent;
    }
  }
}

function isSafeWslDir(candidate, opts = {}) {
  if (!candidate || typeof candidate !== 'string') return false;
  if (isDrvFsPath(candidate, opts)) return false;
  const real = realPathOrAncestor(candidate, opts);
  if (!real || isDrvFsPath(real, opts)) return false;
  return true;
}

function isSafeCandidateDir(candidate, uid, opts = {}) {
  if (!isSafeWslDir(candidate, opts)) return false;
  const lstat = opts.lstatSync ?? lstatSync;
  const realpath = opts.realpathSync ?? (realpathSync.native ?? realpathSync);
  try {
    const st = lstat(candidate);
    if (st.isSymbolicLink?.() || !st.isDirectory?.()) return false;
    const real = realpath(candidate);
    if (!real || isDrvFsPath(real, opts)) return false;
    if (typeof st.uid === 'number' && st.uid !== uid) return false;
    const checkMode = opts.checkPosixMode ?? (opts.lstatSync !== undefined || process.platform !== 'win32');
    if (checkMode && typeof st.mode === 'number' && (st.mode & 0o022) !== 0) return false;
  } catch (error) {
    if (error?.code !== 'ENOENT') return false;
  }
  return true;
}

export function resolveWslAgentDir(env = process.env, opts = {}) {
  if (!isWslEnv({ ...opts, env })) {
    return env.WCU_BROWSER_PROFILE || (opts.pluginDataRoot ? path.join(opts.pluginDataRoot, 'agent-browser') : '');
  }
  const uid = opts.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 0);
  const candidates = [];
  const configured = env.WCU_BROWSER_PROFILE;
  if (configured) candidates.push({ path: configured, custom: true });
  if (opts.pluginDataRoot) candidates.push({ path: path.posix.join(opts.pluginDataRoot, 'agent-browser'), custom: false });
  const xdg = String(env.XDG_RUNTIME_DIR ?? '').trim();
  if (xdg) candidates.push({ path: path.posix.join(xdg, 'wincu-browser'), custom: false });
  const tmp = String(opts.tmpdir ?? os.tmpdir());
  candidates.push({ path: path.posix.join(tmp, `wincu-browser-${uid}`), custom: false });
  candidates.push({ path: `/tmp/wincu-browser-${uid}`, custom: false });

  let chosen = null;
  let chosenIsCustom = false;
  for (const item of candidates) {
    if (isSafeCandidateDir(item.path, uid, opts)) {
      chosen = item.path;
      chosenIsCustom = item.custom;
      break;
    }
  }
  if (chosen === null) {
    throw new Error('BROWSER_PROFILE_ROOT_UNSAFE: no safe Linux POSIX profile root is available outside DrvFs/symlinks.');
  }
  if (opts.ensureDir) {
    const exists = opts.existsSync ?? existsSync;
    const mkdir = opts.mkdirSync ?? mkdirSync;
    const chmod = opts.chmodSync ?? chmodSync;
    const existed = exists(chosen);
    if (!existed) {
      mkdir(chosen, { recursive: true, mode: 0o700 });
      try { chmod(chosen, 0o700); } catch { }
    }
    if (!isSafeCandidateDir(chosen, uid, opts)) {
      throw new Error('BROWSER_PROFILE_ROOT_UNSAFE: no safe Linux POSIX profile root is available outside DrvFs/symlinks.');
    }
    if (!existed && !chosenIsCustom) {
      try { chmod(chosen, 0o700); } catch { }
    }
  }
  return chosen;
}

const LINUX_BROWSER_GROUPS = {
  chrome: {
    key: 'chrome',
    name: 'Google Chrome',
    paths: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/google-chrome'],
    bins: ['google-chrome', 'google-chrome-stable'],
  },
  chromium: {
    key: 'chromium',
    name: 'Chromium',
    paths: ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'],
    bins: ['chromium', 'chromium-browser'],
  },
  edge: {
    key: 'edge',
    name: 'Microsoft Edge',
    paths: ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable'],
    bins: ['microsoft-edge', 'microsoft-edge-stable'],
  },
  brave: {
    key: 'brave',
    name: 'Brave',
    paths: ['/usr/bin/brave-browser', '/usr/bin/brave'],
    bins: ['brave-browser', 'brave'],
  },
  vivaldi: {
    key: 'vivaldi',
    name: 'Vivaldi',
    paths: ['/usr/bin/vivaldi', '/usr/bin/vivaldi-stable'],
    bins: ['vivaldi', 'vivaldi-stable'],
  },
};

function readExeMagic(filePath) {
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(2);
    const bytesRead = readSync(fd, buf, 0, 2, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    closeSync(fd);
  }
}

export function findLinuxBrowserExecutable(env = process.env, opts = {}) {
  const stat = opts.statSync ?? statSync;
  const access = opts.accessSync ?? accessSync;
  const realpath = opts.realpathSync ?? (realpathSync.native ?? realpathSync);
  const readHeader = opts.readHeader ?? readExeMagic;
  const isGecko = opts.isGecko ?? isGeckoExecutable;
  const isValidExe = candidate => {
    if (!candidate || typeof candidate !== 'string') return false;
    if (/^[a-z]:[\\/]/i.test(candidate) || /^\\\\/.test(candidate)) return false;
    if (/\.exe$/i.test(candidate)) return false;
    if (isDrvFsPath(candidate, opts)) return false;
    let real;
    try {
      real = realpath(candidate);
      if (!real || typeof real !== 'string') return false;
      if (/^[a-z]:[\\/]/i.test(real) || /^\\\\/.test(real)) return false;
      if (/\.exe$/i.test(real)) return false;
      if (isDrvFsPath(real, opts)) return false;
      if (!stat(real).isFile()) return false;
      access(real, constants.X_OK);
      const magic = readHeader(real);
      if (magic && magic.length >= 2 && magic[0] === 0x4d && magic[1] === 0x5a) return false;
    } catch {
      return false;
    }
    if (isGecko(candidate) || isGecko(real)) return false;
    return true;
  };

  const override = String(env.WCU_BROWSER_EXE || env.WCU_BROWSER_PATH || '').trim();
  if (override) {
    if (!isValidExe(override)) return null;
    return { key: 'custom', name: path.posix.basename(override), path: override };
  }

  const order = opts.app === 'edge'
    ? ['edge', 'chrome', 'chromium', 'brave', 'vivaldi']
    : ['chrome', 'chromium', 'edge', 'brave', 'vivaldi'];

  for (const groupKey of order) {
    for (const candidate of LINUX_BROWSER_GROUPS[groupKey].paths) {
      if (isValidExe(candidate)) {
        return { key: groupKey, name: LINUX_BROWSER_GROUPS[groupKey].name, path: candidate };
      }
    }
  }

  const pathDirs = String(env.PATH ?? '').split(':').map(item => item.trim()).filter(Boolean);
  for (const groupKey of order) {
    for (const bin of LINUX_BROWSER_GROUPS[groupKey].bins) {
      for (const dir of pathDirs) {
        if (isDrvFsPath(dir, opts)) continue;
        const candidate = path.posix.join(dir, bin);
        if (isValidExe(candidate)) {
          return { key: groupKey, name: LINUX_BROWSER_GROUPS[groupKey].name, path: candidate };
        }
      }
    }
  }

  return null;
}

export function checkWslDisplay(env = process.env, opts = {}) {
  const exists = opts.existsSync ?? existsSync;
  const display = String(env.DISPLAY ?? '').trim();
  const wayland = String(env.WAYLAND_DISPLAY ?? '').trim();

  if (display) {
    const localX11 = /^:(\d+)(?:\.\d+)?$/.exec(display);
    if (localX11) {
      if (exists(`/tmp/.X11-unix/X${localX11[1]}`)) {
        return { ok: true, kind: 'x11', display };
      }
    } else if (display.includes(':')) {
      return { ok: true, kind: 'x11', display };
    }
  }

  if (wayland) {
    const xdg = String(env.XDG_RUNTIME_DIR ?? '').trim();
    const candidates = [
      ...(wayland.startsWith('/') ? [wayland] : []),
      ...(xdg ? [path.posix.join(xdg, wayland)] : []),
      path.posix.join('/mnt/wslg', wayland),
      path.posix.join('/mnt/wslg/runtime-dir', wayland),
    ];
    if (candidates.some(candidate => exists(candidate))) {
      return { ok: true, kind: 'wayland', display: wayland };
    }
  }

  return {
    ok: false,
    reason: 'BROWSER_DISPLAY_UNAVAILABLE: No live WSLg display was detected (checked DISPLAY and WAYLAND_DISPLAY). Enable WSLg or check DISPLAY/WAYLAND_DISPLAY, or turn off "Show window" (browserVisible: false / WCU_BROWSER_HEADLESS=1) to run headless.',
  };
}

export function assertWslDisplay(env = process.env, opts = {}) {
  const check = checkWslDisplay(env, opts);
  if (!check.ok) throw new Error(check.reason);
  return check;
}

function runCommandAsync(file, args, timeoutMs, { utf16 = false, execFileImpl = execFile } = {}) {
  return new Promise(resolve => {
    execFileImpl(file, args, { encoding: utf16 ? 'buffer' : 'utf8', timeout: timeoutMs, windowsHide: true }, (error, stdout) => {
      if (error) return resolve('');
      resolve((utf16 ? Buffer.from(stdout ?? '').toString('utf16le') : String(stdout ?? '')).trim());
    });
  });
}

let cachedWinLocalAppData;

export function parseSetLocalAppData(output) {
  const cleaned = String(output ?? '').replace(/^\uFEFF/, '');
  const lines = cleaned.split(/\r?\n/).filter(line => line.length > 0);
  if (!lines.length) return null;
  let found = null;
  for (const line of lines) {
    // `cmd /d /u /v:off /c set LOCALAPPDATA` lists only variables whose names
    // start with LOCALAPPDATA. Reject any unexpected or duplicate line.
    if (!/^LOCALAPPDATA[^=]*=/i.test(line)) return null;
    const match = /^LOCALAPPDATA=(.*)$/i.exec(line);
    if (!match) continue;
    if (found !== null) return null;
    found = match[1];
  }
  if (!found || found === '%LOCALAPPDATA%' || !/^[A-Za-z]:[\\/]/.test(found)) return null;
  return found;
}

export async function resolveWindowsLocalAppData(env = process.env, opts = {}) {
  const override = String(env.WCU_WIN_LOCALAPPDATA ?? '').trim();
  if (override) {
    return /^[A-Za-z]:[\\/]/.test(override)
      ? linuxPath(override, { wsl: true, convert: opts.convert })
      : override;
  }
  const injected = Boolean(opts.execCmd || opts.execFile);
  if (!injected && !opts.noCache && cachedWinLocalAppData !== undefined) {
    return cachedWinLocalAppData;
  }
  // `cmd /u` writes an internal command's output to a pipe as UTF-16LE, so
  // non-ASCII Windows profile paths survive any console code page. `/d` skips
  // AutoRun commands, `/v:off` disables delayed `!` expansion, and `set`
  // prints the raw variable value without expanding it into cmd syntax (so
  // paths containing `&`, spaces, or `!` are never parsed as commands).
  let resolvedPath = null;
  if (opts.execCmd) {
    let raw = '';
    try { raw = String((await opts.execCmd()) ?? '').trim(); } catch { raw = ''; }
    if (raw && raw !== '%LOCALAPPDATA%' && /^[A-Za-z]:[\\/]/.test(raw)) resolvedPath = raw;
  } else {
    let raw = '';
    try {
      raw = await runCommandAsync('cmd.exe', ['/d', '/u', '/v:off', '/c', 'set', 'LOCALAPPDATA'], 2000, { utf16: true, execFileImpl: opts.execFile });
    } catch { raw = ''; }
    resolvedPath = parseSetLocalAppData(raw);
  }
  const valid = resolvedPath
    ? linuxPath(resolvedPath, { wsl: true, convert: opts.convert })
    : null;
  if (!injected && !opts.noCache) cachedWinLocalAppData = valid;
  return valid;
}

export async function getWslNetworkingInfo(opts = {}) {
  if (opts.networkingMode === 'mirrored' || opts.networkingMode === 'nat') {
    return { mode: opts.networkingMode, confirmed: true, raw: opts.networkingMode };
  }
  if (opts.networkingMode === 'unknown') {
    return { mode: 'unknown', confirmed: false, raw: String(opts.networkingRaw ?? '') };
  }
  const execWslInfo = opts.execWslInfo ?? (() => runCommandAsync('wslinfo', ['--networking-mode'], 1500));
  let raw = '';
  try { raw = String((await execWslInfo()) ?? '').trim(); } catch { raw = ''; }
  const lower = raw.toLowerCase();
  if (lower === 'mirrored') return { mode: 'mirrored', confirmed: true, raw };
  if (lower === 'nat') return { mode: 'nat', confirmed: true, raw };
  return { mode: 'unknown', confirmed: false, raw };
}

export async function getWslNetworkingMode(opts = {}) {
  return (await getWslNetworkingInfo(opts)).mode;
}

export function parseDevToolsActivePort(filePath, opts = {}) {
  const lstat = opts.lstatSync ?? lstatSync;
  const read = opts.readFileSync ?? readFileSync;
  try {
    const st = lstat(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > 4096) return null;
    const text = String(read(filePath, 'utf8'));
    const lines = text.replace(/\r?\n$/, '').split(/\r?\n/);
    if (lines.length !== 2) return null;
    const [portLine, wsPath] = lines;
    if (!/^\d{1,5}$/.test(portLine)) return null;
    const port = Number(portLine);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    if (!/^\/devtools\/browser\/[A-Za-z0-9-]+$/.test(wsPath)) return null;
    return { port, wsPath };
  } catch {
    return null;
  }
}

const USER_BROWSER_DIRS = {
  chrome: 'Google/Chrome/User Data',
  edge: 'Microsoft/Edge/User Data',
  brave: 'BraveSoftware/Brave-Browser/User Data',
  chromium: 'Chromium/User Data',
};

export async function discoverWindowsUserBrowser({ env = process.env, selectedApp, defaultApp = null, ...opts } = {}) {
  const netInfo = await getWslNetworkingInfo(opts);
  const networkingMode = netInfo.mode;
  const networkingConfirmed = netInfo.confirmed;
  const natUnreachable = networkingConfirmed && networkingMode === 'nat';
  const networkingUnknown = !networkingConfirmed || networkingMode === 'unknown';
  const winLocalAppData = await resolveWindowsLocalAppData(env, opts);
  if (!winLocalAppData) return { candidate: null, networkingMode, networkingConfirmed, networkingUnknown };

  const selected = selectedApp ?? env.WCU_BROWSER_ATTACH_APP;
  const choices = selected === 'edge' || selected === 'chrome'
    ? [selected]
    : [defaultApp, 'chrome', 'edge', 'brave', 'chromium'];

  for (const app of new Set(choices)) {
    if (!USER_BROWSER_DIRS[app]) continue;
    const profileDir = path.posix.join(winLocalAppData, USER_BROWSER_DIRS[app]);
    const parsed = parseDevToolsActivePort(path.posix.join(profileDir, 'DevToolsActivePort'), opts);
    if (!parsed) continue;
    const key = 'b' + createHash('sha1').update('user:' + profileDir).digest('hex').slice(0, 16);
    return {
      networkingMode,
      networkingConfirmed,
      networkingUnknown,
      candidate: {
        key,
        url: `ws://127.0.0.1:${parsed.port}${parsed.wsPath}`,
        name: `${app} (user)`,
        source: 'user',
        app,
        fs: 'win32',
        pidNs: 'win32',
        networkingMode,
        networkingConfirmed,
        networkingUnknown,
        natUnreachable,
      },
    };
  }
  return { candidate: null, networkingMode, networkingConfirmed, networkingUnknown };
}

export function classifyAttachFailure(error, { cancelled = false, natUnreachable = false, networkingUnknown = false } = {}) {
  if (cancelled) return 'cancelled';
  const msg = String(error?.message ?? error ?? '');
  if (natUnreachable || /BROWSER_ATTACH_NAT_UNREACHABLE/i.test(msg)) return 'natUnreachable';
  if (networkingUnknown || /BROWSER_ATTACH_NETWORKING_UNKNOWN/i.test(msg)) return 'networkingUnknown';
  if (/timed out|BROWSER_TIMEOUT|ETIMEDOUT/i.test(msg)) return 'timedOut';
  if (/ECONNREFUSED|ENOTFOUND|EADDRNOTAVAIL|EHOSTUNREACH|BROWSER_ATTACH_STALE/i.test(msg)) return 'stale';
  if (/403\b|Forbidden|BROWSER_ATTACH_NOTALLOWED/i.test(msg)) return 'notAllowed';
  if (/closed before the WebSocket upgrade|ECONNRESET|EPIPE|BROWSER_DISCONNECTED|BROWSER_ATTACH_DISCONNECTED/i.test(msg)) return 'disconnected';
  return 'disconnected';
}
