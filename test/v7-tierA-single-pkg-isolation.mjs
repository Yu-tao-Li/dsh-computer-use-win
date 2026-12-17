// Single-package (Plan B) strict lazy-load & zero-auto-execution isolation suite:
// Verifies via Node `module.registerHooks` that:
//   1. Importing `mcp/dsh-plugin.mjs` NEVER loads `harness/install-harness.mjs`
//   2. Running `mcp/server.mjs --self-test` NEVER loads `harness/install-harness.mjs`
//   3. Running `wcu-settings get` NEVER loads `harness/install-harness.mjs`
//   4. Running `wcu-settings web --no-open` in a normal env OR with inherited
//      `WCU_HARNESS_ID=antigravity` (without explicit `--harness antigravity`)
//      loads `harness/install-harness.mjs` 0 times and touches 0 external client dirs
//   5. Running `wcu-settings web --harness antigravity --no-open` (explicit user flag
//      outside DSH) loads `harness/install-harness.mjs` strictly once without writing files
//   6. `wcu-settings web --harness antigravity --no-open` with `WCU_DSH_HOST=1` still
//      loads `harness/install-harness.mjs` 0 times
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makePrivateTemp } from './private-temp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scratch = mkdtempSync(path.join(os.tmpdir(), 'wcu-single-pkg-iso-'));
makePrivateTemp(scratch);

const home = path.join(scratch, 'Home');
const appData = path.join(home, 'AppData', 'Roaming');
const localAppData = path.join(home, 'AppData', 'Local');
mkdirSync(appData, { recursive: true });
mkdirSync(localAppData, { recursive: true });
const baseEnv = {
  ...process.env,
  USERPROFILE: home,
  HOME: home,
  APPDATA: appData,
  LOCALAPPDATA: localAppData,
  WCU_INDICATOR: '0',
};
delete baseEnv.WCU_HARNESS_ID;
delete baseEnv.WCU_DSH_HOST;
delete baseEnv.DSH_PROFILE;

const hookFile = path.join(scratch, 'trace-hook.mjs');
writeFileSync(
  hookFile,
  [
    "import { writeSync } from 'node:fs';",
    "import { registerHooks } from 'node:module';",
    "let hits = 0;",
    "writeSync(2, '__HOOK_READY__\\n');",
    "registerHooks({",
    "  load(url, context, nextLoad) {",
    "    if (/install-harness\\.mjs/i.test(String(url))) {",
    "      hits += 1;",
    "      writeSync(2, `__INSTALL_HARNESS_LOAD__:${hits}\\n`);",
    "    }",
    "    return nextLoad(url, context);",
    "  },",
    "});",
    "process.on('exit', () => { writeSync(2, `__INSTALL_HARNESS_TOTAL__:${hits}\\n`); });",
    '',
  ].join('\n'),
  'utf8',
);

function parseObservedHits(stderr, { requireExitTotal = false } = {}) {
  const text = String(stderr || '');
  assert.ok(text.includes('__HOOK_READY__'), `Missing __HOOK_READY__ marker in stderr:\n${text}`);
  const loadLines = text.match(/^__INSTALL_HARNESS_LOAD__:\d+$/gm) || [];
  if (requireExitTotal) {
    const m = /__INSTALL_HARNESS_TOTAL__:(\d+)/.exec(text);
    assert.ok(m, `Missing __INSTALL_HARNESS_TOTAL__ marker in stderr:\n${text}`);
    assert.equal(Number(m[1]), loadLines.length);
  }
  return loadLines.length;
}

function runSyncWithHook(nodeArgs, extraEnv = {}) {
  const env = { ...baseEnv, ...extraEnv };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete env[k];
  }
  return spawnSync(process.execPath, ['--import', pathToFileURL(hookFile).href, ...nodeArgs], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
  });
}

function runSettingsWebBriefly(cliArgs, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...baseEnv, ...extraEnv };
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete env[k];
    }
    const child = spawn(
      process.execPath,
      ['--import', pathToFileURL(hookFile).href, path.join(ROOT, 'mcp', 'settings-web.mjs'), 'web', '--no-open', '--idle-seconds', '15', ...cliArgs],
      { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    let stdout = '';
    let stderr = '';
    let listened = false;
    let stopped = false;
    const stopChild = () => {
      if (stopped) return;
      stopped = true;
      try { child.kill(); } catch { }
    };
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (!listened && /Local settings UI listening at http:\/\/127\.0\.0\.1:\d+/.test(stdout)) {
        listened = true;
        stopChild();
      }
    });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const timer = setTimeout(() => {
      stopChild();
      reject(new Error(`Timed out waiting for settings-web startup (listened=${listened}). stderr=${stderr}`));
    }, 15_000);
    child.once('close', code => {
      clearTimeout(timer);
      resolve({ code, listened, stderr });
    });
  });
}

try {
  // 1. Importing mcp/dsh-plugin.mjs must load install-harness.mjs 0 times
  const dshImportScript = path.join(scratch, 'check-dsh-import.mjs');
  writeFileSync(
    dshImportScript,
    `const mod = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'mcp', 'dsh-plugin.mjs')).href)});\nif (typeof mod.apply !== 'function') throw new Error('missing apply');\n`,
    'utf8',
  );
  const r1 = runSyncWithHook([dshImportScript]);
  assert.equal(r1.status, 0, `dsh-plugin import failed: ${r1.stderr}`);
  assert.equal(parseObservedHits(r1.stderr, { requireExitTotal: true }), 0, 'Importing mcp/dsh-plugin.mjs must never load install-harness.mjs');

  // 2. Running mcp/server.mjs --self-test (even with inherited WCU_HARNESS_ID=antigravity) loads install-harness.mjs 0 times
  const r2 = runSyncWithHook([path.join(ROOT, 'mcp', 'server.mjs'), '--self-test'], { WCU_HARNESS_ID: 'antigravity' });
  assert.equal(r2.status, 0, `server --self-test failed: ${r2.stderr}`);
  assert.equal(JSON.parse(r2.stdout).ok, true);
  assert.equal(parseObservedHits(r2.stderr, { requireExitTotal: true }), 0, 'mcp/server.mjs --self-test must never load install-harness.mjs');

  // 3. Running wcu-settings get (even with --harness antigravity) loads install-harness.mjs 0 times
  const r3 = runSyncWithHook([path.join(ROOT, 'mcp', 'settings-web.mjs'), 'get', '--harness', 'antigravity', '--json']);
  assert.equal(r3.status, 0, `wcu-settings get failed: ${r3.stderr}`);
  assert.equal(parseObservedHits(r3.stderr, { requireExitTotal: true }), 0, 'wcu-settings get must never load install-harness.mjs');

  // 4a. Running wcu-settings web --no-open in clean env loads install-harness.mjs 0 times
  const r4a = await runSettingsWebBriefly([]);
  assert.equal(r4a.listened, true, 'wcu-settings web (clean env) must start listening');
  assert.equal(parseObservedHits(r4a.stderr), 0, 'wcu-settings web without --harness must load install-harness.mjs 0 times');

  // 4b. Running wcu-settings web --no-open with INHERITED WCU_HARNESS_ID=antigravity (no --harness flag) loads 0 times!
  const r4b = await runSettingsWebBriefly([], { WCU_HARNESS_ID: 'antigravity' });
  assert.equal(r4b.listened, true, 'wcu-settings web (inherited WCU_HARNESS_ID) must start listening');
  assert.equal(parseObservedHits(r4b.stderr), 0, 'wcu-settings web with inherited WCU_HARNESS_ID=antigravity (no explicit --harness) must load install-harness.mjs 0 times');

  // 4c. Running wcu-settings web --harness antigravity --no-open under WCU_DSH_HOST=1 still loads 0 times!
  const r4c = await runSettingsWebBriefly(['--harness', 'antigravity'], { WCU_DSH_HOST: '1' });
  assert.equal(r4c.listened, true, 'wcu-settings web (WCU_DSH_HOST=1) must start listening');
  assert.equal(parseObservedHits(r4c.stderr), 0, 'wcu-settings web under WCU_DSH_HOST=1 must load install-harness.mjs 0 times');

  // 5. Running wcu-settings web --harness antigravity --no-open explicitly outside DSH loads install-harness.mjs once and writes 0 external configs!
  const r5 = await runSettingsWebBriefly(['--harness', 'antigravity']);
  assert.equal(r5.listened, true, 'wcu-settings web (explicit --harness antigravity) must start listening');
  assert.equal(parseObservedHits(r5.stderr), 1, 'Explicit wcu-settings web --harness antigravity outside DSH should load install-harness.mjs once');
  assert.equal(existsSync(path.join(home, '.gemini')), false, 'Opening settings web must never create or write ~/.gemini files');
  assert.equal(existsSync(path.join(home, '.cursor')), false, 'Opening settings web must never create or write ~/.cursor files');

  console.log('PASS v7-tierA-single-pkg-isolation');
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
