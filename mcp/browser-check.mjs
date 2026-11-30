// Check, beside the custom browser path on the settings page (#109): what the
// program is, and whether it starts the way the plugin starts it. A failure
// comes back with its reason (mcp/browser-bidi.mjs geckoStartError), so the
// page can say what to do instead of showing a timeout.
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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

// Start it as the plugin's Chromium lane would, headless with a throwaway
// profile, and wait for DevTools to listen.
export async function probeChromium({ executable, name, timeoutMs = 20000, spawnImpl = spawn, kill = killTree } = {}) {
  const { geckoStartError } = await import('./browser-bidi.mjs');
  const profile = mkdtempSync(path.join(os.tmpdir(), 'wcu-browser-check-'));
  const args = ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', 'about:blank'];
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
      if (!exited && child.pid) { await kill(child.pid); await Promise.race([exit, delay(3000, undefined, { ref: false })]); }
    }
  } finally {
    await removeQuietly(profile);
  }
}

// What the page shows. failure.reason: empty, notExe, notFound, unknownEngine,
// policy, blocked, dll, exited, timeout, spawn.
export async function checkBrowser({ executable = '', timeoutMs = 20000, gecko, chromium = probeChromium, launch, kill = killTree } = {}) {
  const result = { ok: true, path: executable, engine: null, name: null, version: null, started: false, seconds: null, failure: null };
  const failed = (reason, extra = {}) => ({ ...result, failure: { reason, ...extra } });
  if (!executable) return failed('empty');
  if (!path.isAbsolute(executable) || !/\.exe$/i.test(executable)) return failed('notExe');
  try { if (!statSync(executable).isFile()) return failed('notExe'); } catch { return failed('notFound'); }
  const bidi = await import('./browser-bidi.mjs');
  const app = (gecko ?? bidi.geckoApplication)(executable);
  const found = app ? { engine: 'gecko', name: app.name, version: app.version ?? null } : chromiumApplication(executable);
  if (!found) return failed('unknownEngine');
  Object.assign(result, found);
  const started = Date.now();
  try {
    if (found.engine === 'gecko') {
      const root = mkdtempSync(path.join(os.tmpdir(), 'wcu-browser-check-'));
      try {
        const owned = await (launch ?? bidi.launchGecko)({ executable, root, headless: true, keep: false, timeoutMs });
        result.seconds = Math.round((Date.now() - started) / 100) / 10;
        // The whole tree: Firefox's content and GPU processes too.
        if (owned.child?.pid && !owned.exited) await kill(owned.child.pid);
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
export function createBrowserCheckHandler({ settings = () => ({}), check = checkBrowser } = {}) {
  const running = new Map();
  return async (request, response) => {
    const send = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify(body));
    };
    if (!trustedRequest(request)) return send(403, { ok: false });
    const executable = String(settings()?.browserPath ?? '').trim();
    if (request.method === 'GET') {
      const { geckoApplication } = await import('./browser-bidi.mjs');
      const app = executable && existsSync(executable) ? geckoApplication(executable) : null;
      const found = app ? { engine: 'gecko', name: app.name, version: app.version ?? null } : executable && existsSync(executable) ? chromiumApplication(executable) : null;
      return send(200, { ok: true, path: executable, exists: Boolean(executable) && existsSync(executable), engine: found?.engine ?? null, name: found?.name ?? null, version: found?.version ?? null });
    }
    if (request.method !== 'POST') return send(405, { ok: false });
    try {
      if (!running.has(executable)) {
        running.set(executable, check({ executable }).finally(() => running.delete(executable)));
      }
      return send(200, await running.get(executable));
    } catch (error) {
      return send(500, { ok: false, error: String(error?.message ?? error).slice(0, 300) });
    }
  };
}
