// A DSH desktop profile links DSH's own packages into node_modules (`link:`
// dependencies into the DSH installation). pnpm makes them symbolic links where
// the user may create one, otherwise junctions. The update's rollback snapshot
// must not copy them as links: most users may not create symbolic links, so no
// update could even start. It must not enter them either. This runs here and,
// when this process may create symbolic links (CI, an elevated administrator),
// again as a normal user without that privilege (test/normal-user.ps1).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import semver from 'semver';
import { createNpmUpdateHandler, NPM_UPDATE_ROUTE } from '../mcp/npm-update.mjs';

const name = 'dsh-computer-use-win', old = '1.0.0', target = '1.0.1';
const put = (file, value) => writeFileSync(file, JSON.stringify(value));
const resultFile = process.env.WCU_NPM_LINKS_RESULT;

function symlinksAllowed(folder) {
  const probe = path.join(folder, 'probe-target'), link = path.join(folder, 'probe-link');
  mkdirSync(probe);
  try { symlinkSync(probe, link, 'dir'); } catch (error) { if (error.code === 'EPERM') return false; throw error; }
  rmdirSync(link);
  return true;
}

async function scenario(work) {
  const dir = realpathSync.native(mkdtempSync(path.join(work, 'profile-')));
  // Stand-ins for D:\dsh\DSH Desktop\resources\app\node_modules\@deepseek-ai\dsh-mcp-client.
  const host = realpathSync.native(mkdtempSync(path.join(work, 'dsh-install-')));
  const other = realpathSync.native(mkdtempSync(path.join(work, 'other-install-')));
  writeFileSync(path.join(host, 'index.js'), 'module.exports = "host";');
  writeFileSync(path.join(other, 'index.js'), 'module.exports = "other";');
  const root = path.join(dir, 'node_modules', name);
  const link = path.join(dir, 'node_modules', '@deepseek-ai', 'dsh-mcp-client');
  const state = path.join(dir, 'node_modules', '.modules.yaml');
  const manifest = path.join(dir, 'package.json');
  mkdirSync(root, { recursive: true });
  mkdirSync(path.dirname(link));
  put(manifest, { name: 'local-links-test', private: true, dependencies: { [name]: old, '@deepseek-ai/dsh-mcp-client': 'link:' + host } });
  put(path.join(root, 'package.json'), { name, version: old, main: 'index.js' });
  writeFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n\nnodeLinker: hoisted\n');
  writeFileSync(state, 'old pnpm state');
  // What pnpm makes for a user who may not create symbolic links.
  symlinkSync(host, link, 'junction');
  const linked = readlinkSync(link);
  const untouched = folder => readdirSync(folder).length === 1 && readFileSync(path.join(folder, 'index.js'), 'utf8').startsWith('module.exports');
  const installed = () => JSON.parse(readFileSync(path.join(root, 'package.json'))).version;

  let handler;
  const server = createServer((request, response) => {
    if (request.url.startsWith(NPM_UPDATE_ROUTE)) return void handler(request, response);
    response.setHeader('content-type', 'application/json');
    if (request.url === '/' + name + '/latest') return response.end(JSON.stringify({ name, version: target }));
    response.writeHead(404); response.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = 'http://127.0.0.1:' + server.address().port, url = address + NPM_UPDATE_ROUTE, headers = { 'x-wcu-request': '1' };
  const profile = { name: 'desktop', dir, installAnchor: manifest, packageManager: { command: process.execPath, args: [], env: {} } };
  const make = run => createNpmUpdateHandler({ getProfile: () => profile, root, registry: address,
    loadHost: async () => ({ semver, compatible: () => true, withFileLock: (_file, fn) => fn() }), run });
  async function update() {
    const started = await (await fetch(url + '?version=' + target, { method: 'POST', headers })).json();
    for (const end = Date.now() + 60000; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 25))) {
      const { operation } = await (await fetch(url + '?operationId=' + started.operation.operationId, { headers })).json();
      if (operation.state !== 'running') return operation;
    }
    throw new Error('Update timed out');
  }
  let installs = 0;
  try {
    // A failed install that also relinked the host package: all of it rolls back.
    handler = make(async (_profile, args) => {
      if (args[0] !== 'add') return;
      installs++;
      put(path.join(root, 'package.json'), { name, version: target, main: 'index.js' });
      writeFileSync(state, 'new pnpm state');
      rmdirSync(link);
      symlinkSync(other, link, 'junction');
      throw new Error('simulated linking failure');
    });
    const failed = await update();
    assert.equal(installs, 1, 'The snapshot let the install start: ' + JSON.stringify(failed));
    assert.equal(failed.state, 'failed', JSON.stringify(failed));
    assert.equal(failed.failure.code, 'NPM_INSTALL_FAILED', 'Rolled back, not left for manual recovery: ' + JSON.stringify(failed));
    assert.equal(installed(), old);
    assert.equal(readFileSync(state, 'utf8'), 'old pnpm state');
    assert.equal(readlinkSync(link), linked, 'The host package link points where it did');
    assert.ok(untouched(host) && untouched(other), 'Linked folders are never entered, copied into or emptied');
    assert.ok(!readdirSync(dir).some(item => item.startsWith('.wcu-update-')), 'No snapshot is left behind');

    // A good install leaves the link and its folder alone.
    handler = make(async (_profile, args) => {
      if (args[0] !== 'add') return;
      installs++;
      put(path.join(root, 'package.json'), { name, version: target, main: 'index.js' });
      const current = JSON.parse(readFileSync(manifest)); current.dependencies[name] = target; put(manifest, current);
    });
    const done = await update();
    assert.equal(installs, 2);
    assert.equal(done.state, 'succeeded', JSON.stringify(done));
    assert.equal(installed(), target);
    assert.equal(readlinkSync(link), linked);
    assert.ok(untouched(host));
    assert.ok(!readdirSync(dir).some(item => item.startsWith('.wcu-update-')));
    return { rolledBack: true, updated: true };
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    // Leave no junction for a recursive cleanup of TEMP to follow.
    try { rmdirSync(link); } catch {}
  }
}

const work = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'wcu-npm-links-')));
let outcome;
try {
  outcome = { symlinksAllowed: symlinksAllowed(work), ...await scenario(work) };
} catch (error) {
  if (resultFile) { writeFileSync(resultFile, JSON.stringify({ error: String(error?.stack ?? error) })); process.exit(1); }
  throw error;
}
if (resultFile) {
  writeFileSync(resultFile, JSON.stringify(outcome));
  process.exit(0);
}
let normalUser = 'this process already runs without the symbolic-link privilege';
if (outcome.symlinksAllowed) {
  const out = path.join(work, 'normal-user.json');
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const commandLine = '"' + process.execPath + '" "' + fileURLToPath(import.meta.url) + '"';
  const child = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(import.meta.dirname, 'normal-user.ps1'), '-Exe', process.execPath, '-CommandLine', commandLine],
  { windowsHide: true, encoding: 'utf8', timeout: 180000, env: { ...process.env, WCU_NPM_LINKS_RESULT: out } });
  const reported = existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : null;
  assert.equal(child.status, 0, reported?.error ?? ('The normal-user run did not report: ' + (child.stderr || child.stdout || child.error)));
  assert.ok(reported && !reported.error && reported.rolledBack && reported.updated, JSON.stringify(reported));
  normalUser = reported.symlinksAllowed ? 'normal users may create symbolic links on this PC (Developer Mode)' : 'passed without the symbolic-link privilege';
}
console.log(JSON.stringify({ passed: true, rollbackRestoresLinks: true, linkedFoldersUntouched: true, normalUser }));
