// Check, beside the custom browser path on the settings page (#109): what the
// program is, and whether it starts the way the plugin starts it. A failure
// comes back with its reason (mcp/browser-bidi.mjs geckoStartError), so the
// page can say what to do instead of showing a timeout.
import { execFile, spawn } from 'node:child_process';
import { accessSync, chmodSync, closeSync, constants, existsSync, mkdtempSync, openSync, readdirSync, readSync, realpathSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BrowserPipe } from './browser-pipe.mjs';
import { isGeckoExecutable } from './browser-detection.mjs';
import { IN_WSL, isDrvFsPath, resolveWslAgentDir } from './browser-wsl.mjs';
import { browserChildEnv } from './policy.mjs';
import { trustedRequest } from './diagnostics.mjs';

export const BROWSER_CHECK_ROUTE = '/dsh-computer-use-win/api/browser-check';

// A Chromium-family browser keeps its engine in a DLL beside the program or in
// a version folder (Chrome: 131.0.6778.86\chrome.dll). Electron apps carry no
// such DLL, so they are not mistaken for a browser and never started here.
const CHROMIUM_DLLS = ['chrome.dll', 'msedge.dll', 'vivaldi.dll', 'opera_browser.dll'];
export function chromiumApplication(executable) {
  const dir = path.dirname(executable);
  let names;
  try { names = readdirSync(dir); } catch { return null; }
  const name = path.basename(executable, path.extname(executable));
  if (names.some(entry => CHROMIUM_DLLS.includes(entry.toLowerCase()))) return { engine: 'chromium', name, version: null };
  for (const entry of names) {
    if (!/^\d+(?:\.\d+){3}$/.test(entry)) continue;
    try { if (readdirSync(path.join(dir, entry)).some(file => CHROMIUM_DLLS.includes(file.toLowerCase()))) return { engine: 'chromium', name, version: entry }; } catch { }
  }
  return null;
}

const killTree = pid => new Promise(resolve => execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10000 }, () => resolve()));

// A browser's helper processes can hold its profile for a moment after the
// browser is gone. Cleanup is best effort: a folder left in TEMP must not turn
// a browser that started into a failed check.
async function removeQuietly(folder) {
  for (let attempt = 0; attempt < 10; attempt++) {
    try { rmSync(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); return; }
    catch { await delay(300); }
  }
}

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

export function validateLinuxBrowserExecutable(executable = '', opts = {}) {
  if (!executable) return { ok: false, reason: 'empty' };
  if (typeof executable !== 'string' || /^[a-z]:[\\/]/i.test(executable) || /^\\\\/.test(executable) || /\.exe$/i.test(executable) || !path.posix.isAbsolute(executable) || isDrvFsPath(executable, opts)) {
    return { ok: false, reason: 'notExe', message: 'WSL browser must be an absolute native Linux Chromium executable (not a Windows .exe or DrvFs path).' };
  }
  const realpath = opts.realpathSync ?? (realpathSync.native ?? realpathSync);
  const stat = opts.statSync ?? statSync;
  const access = opts.accessSync ?? accessSync;
  const readHeader = opts.readHeader ?? readExeMagic;
  const isGecko = opts.isGecko ?? isGeckoExecutable;
  let real;
  try {
    real = realpath(executable);
  } catch (error) {
    return { ok: false, reason: error?.code === 'ENOENT' ? 'notFound' : 'notExe' };
  }
  if (!real || typeof real !== 'string' || /^[a-z]:[\\/]/i.test(real) || /^\\\\/.test(real) || /\.exe$/i.test(real) || isDrvFsPath(real, opts)) {
    return { ok: false, reason: 'notExe', message: 'WSL browser target must not resolve to a Windows .exe or DrvFs path.' };
  }
  try {
    if (!stat(real).isFile()) return { ok: false, reason: 'notExe' };
    access(real, constants.X_OK);
    const magic = readHeader(real);
    if (magic && magic.length >= 2 && magic[0] === 0x4d && magic[1] === 0x5a) {
      return { ok: false, reason: 'notExe', message: 'Windows PE (MZ) binary cannot run in the WSL Linux browser lane.' };
    }
  } catch {
    return { ok: false, reason: 'notExe' };
  }
  if (isGecko(executable) || isGecko(real)) {
    return { ok: false, reason: 'unknownEngine', message: 'Gecko/Firefox executables are not supported for the WSL Linux browser lane.' };
  }
  return { ok: true, realPath: real, engine: 'chromium', name: path.posix.basename(executable), version: null };
}

// Start it as the plugin's Chromium lane would, headless with a throwaway
// profile, and wait for DevTools to listen (or respond over CDP pipe in WSL).
export async function probeChromium({ executable, name, timeoutMs = 20000, spawnImpl = spawn, kill, inWsl = IN_WSL, env = process.env, wslOpts = {} } = {}) {
  const { geckoStartError } = await import('./browser-bidi.mjs');
  if (inWsl) {
    const baseDir = resolveWslAgentDir({ ...env, WCU_BROWSER_PROFILE: '' }, { ...wslOpts, wsl: true, ensureDir: true });
    const profile = mkdtempSync(path.posix.join(baseDir, 'wcu-browser-check-'));
    try { (wslOpts.chmodSync ?? chmodSync)(profile, 0o700); } catch { }
    const args = ['--headless=new', '--remote-debugging-pipe', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', 'about:blank'];
    const killPosix = kill ?? (pid => { try { process.kill(pid, 'SIGKILL'); } catch { } });
    let child, pipe, stderr = '', exited = false, versionInfo = null;
    try {
      child = spawnImpl(executable, args, {
        stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
        env: browserChildEnv(env),
        windowsHide: true,
      });
      const exit = new Promise(resolve => child.once('exit', () => { exited = true; resolve(); }));
      pipe = new BrowserPipe(child);
      try {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(geckoStartError('timeout', { stderr, label: name })), timeoutMs);
          const finish = error => { clearTimeout(timer); error ? reject(error) : resolve(); };
          child.once('error', error => { exited = true; finish(geckoStartError('spawn', { executable, error, label: name })); });
          child.once('exit', code => finish(geckoStartError('exit', { code, stderr, label: name })));
          child.stderr?.on('data', data => { stderr = (stderr + data).slice(-16000); });
          pipe.onmessage = raw => {
            try {
              const msg = JSON.parse(raw);
              if (msg?.id === 1) {
                if (msg.error) finish(geckoStartError('exit', { stderr: msg.error.message || stderr, label: name }));
                else { versionInfo = msg.result ?? {}; finish(); }
              }
            } catch { }
          };
          pipe.onclose = () => {
            if (!exited) finish(geckoStartError('exit', { stderr, label: name }));
          };
          try {
            pipe.send(JSON.stringify({ id: 1, method: 'Browser.getVersion', params: {} }));
          } catch (error) {
            finish(geckoStartError('spawn', { executable, error, label: name }));
          }
        });
      } finally {
        try { pipe?.close(); } catch { }
        if (!exited && child?.pid) { await killPosix(child.pid); await Promise.race([exit, delay(3000, undefined, { ref: false })]); }
      }
    } finally {
      await removeQuietly(profile);
    }
    return versionInfo ?? {};
  }

  const profile = mkdtempSync(path.join(os.tmpdir(), 'wcu-browser-check-'));
  const args = ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', 'about:blank'];
  const killWin = kill ?? killTree;
  let child, stderr = '', exited = false;
  try {
    child = spawnImpl(executable, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    const exit = new Promise(resolve => child.once('exit', () => { exited = true; resolve(); }));
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(geckoStartError('timeout', { stderr, label: name })), timeoutMs);
        const finish = error => { clearTimeout(timer); error ? reject(error) : resolve(); };
        child.once('error', error => { exited = true; finish(geckoStartError('spawn', { executable, error, label: name })); });
        child.once('exit', code => finish(geckoStartError('exit', { code, stderr, label: name })));
        child.stderr.on('data', data => { stderr = (stderr + data).slice(-16000); if (/DevTools listening on ws:\/\//.test(stderr)) finish(); });
      });
    } finally {
      if (!exited && child.pid) { await killWin(child.pid); await Promise.race([exit, delay(3000, undefined, { ref: false })]); }
    }
  } finally {
    await removeQuietly(profile);
  }
}

// What the page shows. failure.reason: empty, notExe, notFound, unknownEngine,
// policy, blocked, dll, exited, timeout, spawn.
export async function checkBrowser({ executable = '', timeoutMs = 20000, gecko, chromium = probeChromium, launch, kill, inWsl = IN_WSL, env = process.env, wslOpts = {} } = {}) {
  const result = { ok: true, path: executable, engine: null, name: null, version: null, started: false, seconds: null, failure: null };
  const failed = (reason, extra = {}) => ({ ...result, failure: { reason, ...extra } });
  if (!executable) return failed('empty');
  if (inWsl) {
    const validation = validateLinuxBrowserExecutable(executable, { ...wslOpts, ...(gecko ? { isGecko: gecko } : {}) });
    if (!validation.ok) return failed(validation.reason, validation.message ? { message: validation.message } : {});
    Object.assign(result, { engine: validation.engine, name: validation.name, version: validation.version });
    const started = Date.now();
    try {
      const probed = await chromium({ executable, name: validation.name, timeoutMs, inWsl: true, env, wslOpts, ...(kill ? { kill } : {}) });
      if (probed?.product && !result.version) result.version = probed.product;
      result.seconds = Math.round((Date.now() - started) / 100) / 10;
      result.started = true;
      return result;
    } catch (error) {
      const reason = typeof error?.reason === 'string' ? error.reason : 'spawn';
      return failed(reason, {
        message: String(error?.message ?? error).slice(0, 600),
        ...(error?.exitCode !== undefined ? { exitCode: error.exitCode } : {}),
        ...(error?.source ? { source: error.source } : {}),
        ...(error?.headlessOnly ? { headlessOnly: true } : {}),
      });
    }
  }

  if (!path.isAbsolute(executable) || !/\.exe$/i.test(executable)) return failed('notExe');
  try { if (!statSync(executable).isFile()) return failed('notExe'); } catch { return failed('notFound'); }
  const bidi = await import('./browser-bidi.mjs');
  const app = (gecko ?? bidi.geckoApplication)(executable);
  const found = app ? { engine: 'gecko', name: app.name, version: app.version ?? null } : chromiumApplication(executable);
  if (!found) return failed('unknownEngine');
  Object.assign(result, found);
  const started = Date.now();
  const killWin = kill ?? killTree;
  try {
    if (found.engine === 'gecko') {
      const root = mkdtempSync(path.join(os.tmpdir(), 'wcu-browser-check-'));
      try {
        const owned = await (launch ?? bidi.launchGecko)({ executable, root, headless: true, keep: false, timeoutMs });
        result.seconds = Math.round((Date.now() - started) / 100) / 10;
        // The whole tree: Firefox's content and GPU processes too.
        if (owned.child?.pid && !owned.exited) await killWin(owned.child.pid);
        await owned.stop();
      } finally { await removeQuietly(root); }
    } else {
      await chromium({ executable, name: found.name, timeoutMs });
      result.seconds = Math.round((Date.now() - started) / 100) / 10;
    }
    result.started = true;
    return result;
  } catch (error) {
    const reason = typeof error?.reason === 'string' ? error.reason : 'spawn';
    return failed(reason, { message: String(error?.message ?? error).slice(0, 600),
      ...(error?.exitCode !== undefined ? { exitCode: error.exitCode } : {}),
      ...(error?.source ? { source: error.source } : {}),
      ...(error?.headlessOnly ? { headlessOnly: true } : {}) });
  }
}

// GET: what the saved path is, without starting it. POST: the full check.
export function createBrowserCheckHandler({ settings = () => ({}), check = checkBrowser, inWsl = IN_WSL, wslOpts = {} } = {}) {
  const running = new Map();
  return async (request, response) => {
    const send = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify(body));
    };
    if (!trustedRequest(request)) return send(403, { ok: false });
    const executable = String(settings()?.browserPath ?? '').trim();
    if (request.method === 'GET') {
      if (inWsl) {
        const valid = executable ? validateLinuxBrowserExecutable(executable, wslOpts) : { ok: false };
        return send(200, {
          ok: true,
          path: executable,
          exists: Boolean(executable) && valid.ok,
          engine: valid.ok ? valid.engine : null,
          name: valid.ok ? valid.name : null,
          version: null,
        });
      }
      const { geckoApplication } = await import('./browser-bidi.mjs');
      const app = executable && existsSync(executable) ? geckoApplication(executable) : null;
      const found = app ? { engine: 'gecko', name: app.name, version: app.version ?? null } : executable && existsSync(executable) ? chromiumApplication(executable) : null;
      return send(200, { ok: true, path: executable, exists: Boolean(executable) && existsSync(executable), engine: found?.engine ?? null, name: found?.name ?? null, version: found?.version ?? null });
    }
    if (request.method !== 'POST') return send(405, { ok: false });
    try {
      if (!running.has(executable)) {
        const reqOpts = inWsl ? { executable, inWsl: true, wslOpts } : { executable };
        running.set(executable, check(reqOpts).finally(() => running.delete(executable)));
      }
      return send(200, await running.get(executable));
    } catch (error) {
      return send(500, { ok: false, error: String(error?.message ?? error).slice(0, 300) });
    }
  };
}
