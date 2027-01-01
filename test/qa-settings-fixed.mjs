// Batch 3B (Tier-A A3-Settings) regression suite:
// - wcu-settings CLI: get / set / reset / resume / doctor + allowlist + version conflicts + hot vs restart
// - Hardened optional localhost Web UI security invariants:
//   * 127.0.0.1 ephemeral port only, exact Host check (rejects DNS rebinding & localhost)
//   * Rejects query tokens, cross-origin Origin, cross-site Fetch Metadata, non-JSON, oversized body
//   * Zero CORS headers, strict CSP (default-src 'none', zero unsafe-inline), no-store, no-referrer, X-Frame-Options DENY
//   * Static HTML shell contains zero embedded settings data
//   * One-time pairing secret exchange for in-memory X-WCU-Token; replay & brute-force lockout rejected
//   * Allowlisted reads/writes, 409 optimistic concurrency conflict, explicit human resume signal, clean shutdown
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  loadStandaloneStartupSettings,
  readStandaloneResumeSignal,
  readStandaloneSettingsRecord,
  recoverCorruptStandaloneSettings,
  resetStandaloneSettings,
  standaloneResumePath,
  writeStandaloneSettingsPatch,
} from '../mcp/standalone-settings.mjs';
import { standaloneSettingsPath } from '../mcp/data-paths.mjs';
import { loadOptionalSiblingHostPreferences, runCli, runStandaloneDoctor, runStandaloneDoctorAsync, startSettingsWebServer } from '../mcp/settings-web.mjs';
import { makePrivateTemp } from './private-temp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const scratch = mkdtempSync(path.join(os.tmpdir(), 'wcu-tierA-settings-'));
makePrivateTemp(scratch);
const localApp = path.join(scratch, 'LocalAppData');
mkdirSync(localApp, { recursive: true });
const testEnv = { ...process.env, LOCALAPPDATA: localApp, USERPROFILE: scratch, WCU_HARNESS_ID: 'antigravity' };

function rawHttpRequest({ port, method = 'GET', reqPath = '/', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers, agent: false }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

// ============================================================================
// 1. CLI commands (get / set / reset / resume / doctor)
// ============================================================================
{
  const capture = async argv => {
    let out = '';
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = chunk => { out += String(chunk); return true; };
    try {
      const code = await runCli(argv, testEnv);
      return { code, out };
    } finally {
      process.stdout.write = origWrite;
    }
  };

  const g0 = await capture(['get', '--json']);
  assert.equal(g0.code, 0);
  assert.equal(JSON.parse(g0.out).version, 0);

  // Set hot key
  const s1 = await capture(['set', 'progressOverlayOpacity', '80', '--expected-version', '0', '--json']);
  assert.equal(s1.code, 0);
  const s1Json = JSON.parse(s1.out);
  assert.equal(s1Json.version, 1);
  assert.equal(s1Json.restartRequired, false);

  // Set restart key
  const s2 = await capture(['set', 'toolPreset', 'lazy', '--expected-version', '1', '--json']);
  assert.equal(s2.code, 0);
  const s2Json = JSON.parse(s2.out);
  assert.equal(s2Json.version, 2);
  assert.equal(s2Json.restartRequired, true);

  // Disallowed / retired / sensitive keys MUST fail
  await assert.rejects(() => runCli(['set', 'browserPath', 'C:\\evil.exe'], testEnv), /STANDALONE_SETTINGS_UNKNOWN_KEY/);
  await assert.rejects(() => runCli(['set', 'browserFirst', 'false'], testEnv), /STANDALONE_SETTINGS_UNKNOWN_KEY/);
  await assert.rejects(() => runCli(['set', 'progressOverlayOpacity', '85', '--expected-version', '0'], testEnv), /STANDALONE_SETTINGS_VERSION_CONFLICT/);

  // Explicit human resume via CLI: invalid PID & missing target rejected without writing file; valid --pid & --all work
  const resumePath = standaloneResumePath(testEnv);
  await assert.rejects(() => runCli(['resume'], testEnv), /INVALID_RESUME_TARGET/);
  await assert.rejects(() => runCli(['resume', '--pid', 'bad-pid'], testEnv), /INVALID_PID/);
  await assert.rejects(() => runCli(['resume', '--pid', '0'], testEnv), /INVALID_PID/);
  await assert.rejects(() => runCli(['resume', '--pid', '12abc'], testEnv), /INVALID_PID/);
  assert.equal(existsSync(resumePath), false, 'Invalid --pid must NEVER write resume signal file');

  const resPid = await capture(['resume', '--pid', '48364', '--json']);
  assert.equal(resPid.code, 0);
  const sigPid = readStandaloneResumeSignal(resumePath, 48364);
  assert.equal(sigPid?.scope, 'pid');
  assert.equal(sigPid?.targetPid, 48364);
  assert.equal(readStandaloneResumeSignal(resumePath, 99999), null, 'Unrelated PID must not match single-PID resume');

  // R2 P2-1: Sequential per-PID resumes MUST NOT overwrite each other, and TTL prunes stale signals!
  const resPid2 = await capture(['resume', '--pid', '14200', '--json']);
  assert.equal(resPid2.code, 0);
  assert.equal(readStandaloneResumeSignal(resumePath, 48364)?.targetPid, 48364, 'First PID resume must survive second PID resume');
  assert.equal(readStandaloneResumeSignal(resumePath, 14200)?.targetPid, 14200, 'Second PID resume must be readable');
  assert.equal(readStandaloneResumeSignal(resumePath, 48364, { now: Date.now() + 20 * 60 * 1000 }), null, 'Expired resume signal must be ignored by TTL');

  const resAll = await capture(['resume', '--all', '--json']);
  assert.equal(resAll.code, 0);
  const sigAll = readStandaloneResumeSignal(resumePath, 99999);
  assert.equal(sigAll?.scope, 'all');
  assert.equal(sigAll?.targetPid, null);

  // Doctor is redacted and healthy
  const doc = runStandaloneDoctor({ env: testEnv });
  assert.equal(doc.ok, true);
  assert.equal(doc.harnessNamespace, 'antigravity');
}

// ============================================================================
// 2. Hardened localhost Web UI security invariants
// ============================================================================
{
  const srv = await startSettingsWebServer({
    env: testEnv,
    idleSeconds: 60,
    checkAcl: false,
    checkUpdateFn: async ({ currentVersion }) => ({
      ok: true,
      packageName: 'dsh-computer-use-win',
      currentVersion,
      latestVersion: '0.7.1',
      updateAvailable: true,
      registry: 'https://registry.npmjs.org',
      upgradeCommand: 'npm install -g dsh-computer-use-win@latest',
    }),
  });
  try {
    assert.equal(srv.host, `127.0.0.1:${srv.port}`);
    assert.equal(srv.port > 0, true);

    // 2A. Exact Host check (rejects DNS rebinding & localhost alias)
    const badHost = await rawHttpRequest({ port: srv.port, reqPath: '/', headers: { Host: `evil.example:${srv.port}` } });
    assert.equal(badHost.status, 403);
    assert.equal(badHost.json?.error, 'FORBIDDEN_HOST');
    const localhostAlias = await rawHttpRequest({ port: srv.port, reqPath: '/', headers: { Host: `localhost:${srv.port}` } });
    assert.equal(localhostAlias.status, 403);

    // 2B. Query parameters refused (prevents ?token=... leaks in history/Referer)
    const queryRefused = await rawHttpRequest({ port: srv.port, reqPath: '/?token=abc', headers: { Host: srv.host } });
    assert.equal(queryRefused.status, 400);
    assert.equal(queryRefused.json?.error, 'QUERY_PARAMETERS_NOT_ALLOWED');

    // 2C. Static shell headers & zero embedded data
    const shell = await rawHttpRequest({ port: srv.port, reqPath: '/', headers: { Host: srv.host } });
    assert.equal(shell.status, 200);
    assert.equal(shell.headers['access-control-allow-origin'], undefined, 'Must emit ZERO CORS headers');
    assert.equal(shell.headers['cache-control'], 'no-store');
    assert.equal(shell.headers['referrer-policy'], 'no-referrer');
    assert.equal(shell.headers['x-content-type-options'], 'nosniff');
    assert.equal(shell.headers['x-frame-options'], 'DENY');
    assert.match(String(shell.headers['content-security-policy']), /default-src 'none'/);
    assert.equal(String(shell.headers['content-security-policy']).includes('unsafe-inline'), false, 'CSP must NOT allow unsafe-inline');
    assert.equal(shell.text.includes('progressOverlayOpacity'), false, 'Static shell must contain ZERO settings data');
    assert.equal(shell.text.includes(srv.pairCode), false, 'Static shell must never embed pairCode');

    // 2D. Sensitive reads require X-WCU-Token
    const unauthState = await rawHttpRequest({ port: srv.port, reqPath: '/api/state', headers: { Host: srv.host } });
    assert.equal(unauthState.status, 401);
    const unauthDoctor = await rawHttpRequest({ port: srv.port, reqPath: '/api/doctor', headers: { Host: srv.host } });
    assert.equal(unauthDoctor.status, 401);
    const unauthUpdate = await rawHttpRequest({ port: srv.port, reqPath: '/api/update-check', headers: { Host: srv.host } });
    assert.equal(unauthUpdate.status, 401);

    // 2E. Origin / Sec-Fetch-Site / Content-Type / body limit enforcement on POST
    const badOrigin = await rawHttpRequest({
      port: srv.port, method: 'POST', reqPath: '/api/pair',
      headers: { Host: srv.host, Origin: 'http://evil.example', 'Content-Type': 'application/json' },
      body: { pairCode: srv.pairCode },
    });
    assert.equal(badOrigin.status, 403);
    assert.equal(badOrigin.json?.error, 'FORBIDDEN_ORIGIN');

    const crossSite = await rawHttpRequest({
      port: srv.port, method: 'POST', reqPath: '/api/pair',
      headers: { Host: srv.host, Origin: srv.origin, 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/json' },
      body: { pairCode: srv.pairCode },
    });
    assert.equal(crossSite.status, 403);
    assert.equal(crossSite.json?.error, 'FORBIDDEN_FETCH_SITE');

    const badCt = await rawHttpRequest({
      port: srv.port, method: 'POST', reqPath: '/api/pair',
      headers: { Host: srv.host, Origin: srv.origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'text/plain' },
      body: JSON.stringify({ pairCode: srv.pairCode }),
    });
    assert.equal(badCt.status, 415);

    const tooBig = await rawHttpRequest({
      port: srv.port, method: 'POST', reqPath: '/api/pair',
      headers: { Host: srv.host, Origin: srv.origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ pad: 'a'.repeat(20 * 1024) }),
    });
    assert.equal(tooBig.status, 413);

    // 2F. One-time pairCode exchange -> single-use!
    const paired = await rawHttpRequest({
      port: srv.port, method: 'POST', reqPath: '/api/pair',
      headers: { Host: srv.host, Origin: srv.origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
      body: { pairCode: srv.pairCode },
    });
    assert.equal(paired.status, 200);
    const token = paired.json?.token;
    assert.ok(typeof token === 'string' && token.length >= 64);

    // Replay of pairCode MUST fail!
    const replay = await rawHttpRequest({
      port: srv.port, method: 'POST', reqPath: '/api/pair',
      headers: { Host: srv.host, Origin: srv.origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
      body: { pairCode: srv.pairCode },
    });
    assert.equal(replay.status, 401);
    assert.equal(replay.json?.error, 'PAIR_CODE_EXPIRED_OR_USED');

    const authHeaders = {
      Host: srv.host,
      Origin: srv.origin,
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json',
      'X-WCU-Token': token,
    };

    // 2G. Authenticated read + allowlisted write + unknown key rejection + 409 conflict + resume + reset + shutdown
    const st = await rawHttpRequest({ port: srv.port, reqPath: '/api/state', headers: { Host: srv.host, 'X-WCU-Token': token } });
    assert.equal(st.status, 200);
    assert.equal(st.json.version, 2);
    assert.equal(st.json.restartFields.includes('browserFirst'), false, '/api/state must not expose retired browserFirst');
    assert.equal(Object.hasOwn(st.json.meta, 'browserFirst'), false, '/api/state meta must omit retired browserFirst');
    assert.equal(Object.hasOwn(st.json.effective, 'browserFirst'), false, '/api/state effective must omit retired browserFirst');

    const updRes = await rawHttpRequest({ port: srv.port, reqPath: '/api/update-check', headers: { Host: srv.host, 'X-WCU-Token': token } });
    assert.equal(updRes.status, 200);
    assert.equal(updRes.json?.updateAvailable, true);
    assert.equal(updRes.json?.latestVersion, '0.7.1');

    const badField = await rawHttpRequest({
      port: srv.port, method: 'POST', reqPath: '/api/settings', headers: authHeaders,
      body: { expectedVersion: 2, patch: { browserPath: 'C:\\bad.exe' } },
    });
    assert.equal(badField.status, 400);
    assert.equal(badField.json?.code, 'STANDALONE_SETTINGS_UNKNOWN_KEY');

    const conflict = await rawHttpRequest({
      port: srv.port, method: 'POST', reqPath: '/api/settings', headers: authHeaders,
      body: { expectedVersion: 0, patch: { indicatorEnabled: false } },
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json?.code, 'STANDALONE_SETTINGS_VERSION_CONFLICT');

    const saved = await rawHttpRequest({
      port: srv.port, method: 'POST', reqPath: '/api/settings', headers: authHeaders,
      body: { expectedVersion: 2, patch: { indicatorEnabled: false, desktopTarget: 'quiet' } },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.version, 3);
    assert.equal(saved.json.restartRequired, false);

    // P1-2: Web POST /api/resume requires strict pid or explicit all: true
    const badResumeEmpty = await rawHttpRequest({ port: srv.port, method: 'POST', reqPath: '/api/resume', headers: authHeaders, body: {} });
    assert.equal(badResumeEmpty.status, 400);
    const badResumePid = await rawHttpRequest({ port: srv.port, method: 'POST', reqPath: '/api/resume', headers: authHeaders, body: { pid: 'bad-pid' } });
    assert.equal(badResumePid.status, 400);
    const resumedPid = await rawHttpRequest({ port: srv.port, method: 'POST', reqPath: '/api/resume', headers: authHeaders, body: { pid: 48364 } });
    assert.equal(resumedPid.status, 200);
    assert.equal(resumedPid.json.scope, 'pid');
    assert.equal(resumedPid.json.targetPid, 48364);
    const resumed = await rawHttpRequest({ port: srv.port, method: 'POST', reqPath: '/api/resume', headers: authHeaders, body: { all: true } });
    assert.equal(resumed.status, 200);
    assert.equal(resumed.json.scope, 'all');
    assert.ok(resumed.json.resumedAt > 0);

    const docRes = await rawHttpRequest({ port: srv.port, reqPath: '/api/doctor', headers: { Host: srv.host, 'X-WCU-Token': token } });
    assert.equal(docRes.status, 200);
    assert.equal(docRes.json.ok, true);

    const closedPromise = new Promise(resolve => srv.server.once('close', resolve));
    const shut = await rawHttpRequest({ port: srv.port, method: 'POST', reqPath: '/api/shutdown', headers: authHeaders, body: {} });
    assert.equal(shut.status, 200);
    await closedPromise;
  } finally {
    srv.server.closeAllConnections?.();
    await srv.close();
  }
}

// 2H. Brute-force lockout on pairCode (5 bad guesses invalidate even the real code)
{
  const srv2 = await startSettingsWebServer({ env: testEnv, idleSeconds: 30, checkAcl: false });
  try {
    const hdrs = { Host: srv2.host, Origin: srv2.origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' };
    for (let i = 0; i < 5; i++) {
      const bad = await rawHttpRequest({ port: srv2.port, method: 'POST', reqPath: '/api/pair', headers: hdrs, body: { pairCode: '0'.repeat(64) } });
      assert.equal(bad.status, 401);
    }
    const locked = await rawHttpRequest({ port: srv2.port, method: 'POST', reqPath: '/api/pair', headers: hdrs, body: { pairCode: srv2.pairCode } });
    assert.equal(locked.status, 401);
    assert.equal(locked.json?.error, 'PAIR_CODE_EXPIRED_OR_USED');
  } finally {
    srv2.server.closeAllConnections?.();
    await srv2.close();
  }
}

// 3. R1 P1-3: Default Web UI form round-trip sends ONLY changed keys & preserves explicit learningMode + direct mode
{
  const formEnv = { ...process.env, LOCALAPPDATA: localApp, USERPROFILE: scratch, WCU_HARNESS_ID: 'cursor' };
  const srv3 = await startSettingsWebServer({ env: formEnv, idleSeconds: 30, checkAcl: false });
  try {
    const appJsRes = await rawHttpRequest({ port: srv3.port, reqPath: '/app.js', headers: { Host: srv3.host } });
    assert.equal(appJsRes.status, 200);
    const elements = new Map();
    const makeEl = (tag = 'div', id = '') => {
      const el = {
        tagName: tag.toUpperCase(),
        id,
        className: '',
        textContent: '',
        value: '',
        checked: false,
        dataset: {},
        children: [],
        listeners: new Map(),
        classList: {
          add() {},
          remove() {},
        },
        setAttribute() {},
        appendChild(child) {
          this.children.push(child);
          if (child.id) elements.set(child.id, child);
          if (this.tagName === 'SELECT' && child.tagName === 'OPTION') {
            if (child.selected || this.children.length === 1) this.value = child.value;
          }
          return child;
        },
        addEventListener(ev, fn) { this.listeners.set(ev, fn); },
      };
      Object.defineProperty(el, 'textContent', {
        get() { return this._tc || ''; },
        set(v) { this._tc = String(v); if (v === '') this.children = []; },
      });
      if (id) elements.set(id, el);
      return el;
    };
    for (const id of ['status-bar', 'hot-fields', 'restart-fields', 'settings-root', 'pair-box', 'pair-input', 'doctor-out', 'btn-pair', 'btn-save', 'btn-reset', 'btn-resume-pid', 'btn-resume-all', 'resume-pid', 'btn-doctor', 'btn-check-update', 'btn-shutdown']) {
      makeEl('div', id);
    }
    let lastSettingsPatch = null;
    const sandbox = {
      location: { hash: `#pair=${srv3.pairCode}` },
      history: { replaceState() {} },
      document: {
        getElementById: id => elements.get(id) || null,
        createElement: tag => makeEl(tag),
      },
      fetch: async (url, opts = {}) => {
        if (url === '/api/settings' && opts.body) lastSettingsPatch = JSON.parse(opts.body).patch;
        const res = await rawHttpRequest({
          port: srv3.port,
          method: opts.method || 'GET',
          reqPath: url,
          headers: {
            Host: srv3.host,
            Origin: srv3.origin,
            'Sec-Fetch-Site': 'same-origin',
            ...(opts.headers || {}),
          },
          body: opts.body,
        });
        return { ok: res.status >= 200 && res.status < 300, status: res.status, json: async () => res.json };
      },
      console,
    };
    vm.runInNewContext(appJsRes.text, sandbox);
    await new Promise(r => setTimeout(r, 150));

    // Only uncheck progressOverlayEnabled and click Save!
    const overlayEl = elements.get('f-progressOverlayEnabled');
    assert.ok(overlayEl, 'Expected f-progressOverlayEnabled checkbox');
    assert.equal(elements.get('f-browserFirst'), undefined, 'Standalone Web UI must not render retired browserFirst control');
    assert.equal(appJsRes.text.includes('browserFirst'), false, 'Standalone Web UI bundle must not expose browserFirst');
    assert.equal(overlayEl.checked, true);
    assert.equal(elements.get('f-learningMode')?.value, 'explicit');
    assert.equal(elements.get('f-desktopTarget')?.value, '');
    overlayEl.checked = false;
    await elements.get('btn-save').listeners.get('click')();

    assert.deepEqual(lastSettingsPatch, { progressOverlayEnabled: false }, 'Web UI must submit ONLY modified keys');
    const disk = readStandaloneSettingsRecord(formEnv);
    assert.deepEqual(disk.settings, { progressOverlayEnabled: false });
    assert.equal(disk.effective.learningMode, 'explicit', 'Unmodified learningMode must stay explicit');
    assert.equal(disk.effective.desktopTarget, null, 'Unmodified desktopTarget must stay unset');
    const loaded = loadStandaloneStartupSettings(formEnv);
    assert.equal(loaded.hasExplicitDesktopTarget, false, 'Saving overlay must NOT flip standalone default direct mode');
    const escOnly = elements.get('f-physicalEscOnly');
    assert.equal(escOnly.checked, false);
    escOnly.checked = true;
    await elements.get('btn-save').listeners.get('click')();
    assert.deepEqual(lastSettingsPatch, { physicalEscOnly: true });
    assert.equal(readStandaloneSettingsRecord(formEnv).settings.physicalEscOnly, true);
  } finally {
    srv3.server.closeAllConnections?.();
    await srv3.close();
  }
}

// 4. R1 P1-4: Concurrent cross-process CLI saves with same --expected-version 0 -> strictly 1 succeeds, 1 conflicts
{
  const raceEnv = { ...process.env, LOCALAPPDATA: localApp, USERPROFILE: scratch, WCU_HARNESS_ID: 'windsurf' };
  const spawnSet = (key, val) => new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(ROOT, 'mcp', 'settings-web.mjs'), 'set', key, val, '--expected-version', '0', '--json'], {
      cwd: ROOT,
      env: raceEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('exit', code => resolve({ code, out, err }));
  });
  const [r1, r2] = await Promise.all([
    spawnSet('toolPreset', 'lite'),
    spawnSet('learningMode', 'off'),
  ]);
  const winners = [r1, r2].filter(r => r.code === 0);
  const losers = [r1, r2].filter(r => r.code !== 0);
  assert.equal(winners.length, 1, `Expected strictly 1 winner in concurrent expected-version=0 race, got ${winners.length}`);
  assert.equal(losers.length, 1);
  assert.match(losers[0].err, /STANDALONE_SETTINGS_VERSION_CONFLICT/);
  const finalRec = readStandaloneSettingsRecord(raceEnv);
  assert.equal(finalRec.version, 1);
  assert.equal(Object.keys(finalRec.settings).length, 1);

  // R2 P1-2: OS-kernel lock NEVER steals a live holder's lock, AND immediately recovers on holder SIGKILL!
  const { withLock } = await import('../mcp/experience.mjs');
  const { writeStandaloneSettingsPatch } = await import('../mcp/standalone-settings.mjs');
  const lockFileTarget = path.join(scratch, 'kernel-lock-settings.json');
  const holderScript = `
    import { withLock } from ${JSON.stringify(new URL('../mcp/experience.mjs', import.meta.url).href)};
    const target = ${JSON.stringify(lockFileTarget)};
    await withLock(target, async () => {
      process.stdout.write('LOCKED\\n');
      await new Promise(r => setTimeout(r, 60000));
    });
  `;
  const holder = spawn(process.execPath, ['--input-type=module', '-e', holderScript], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('holder lock timeout')), 5000);
    holder.stdout.on('data', d => { if (String(d).includes('LOCKED')) { clearTimeout(t); resolve(); } });
    holder.on('exit', c => { clearTimeout(t); reject(new Error(`holder exited early: ${c}`)); });
  });
  try {
    await assert.rejects(
      () => writeStandaloneSettingsPatch({ toolPreset: 'lite' }, { filePath: lockFileTarget, checkAcl: false, lockWaitMs: 350 }),
      /STANDALONE_SETTINGS_LOCK_TIMEOUT/,
      'Live kernel lock holder MUST NOT be stolen',
    );
  } finally {
    holder.kill('SIGKILL');
    await new Promise(r => holder.once('exit', r));
  }
  // Immediately after SIGKILL, OS kernel frees the IPC mutex -> next writer succeeds without manual cleanup!
  const afterCrash = await writeStandaloneSettingsPatch({ toolPreset: 'lite' }, { filePath: lockFileTarget, checkAcl: false, lockWaitMs: 3000 });
  assert.equal(afterCrash.version, 1);
  assert.equal(afterCrash.settings.toolPreset, 'lite');

  // R3 P1: A resume request already waiting for the lock MUST NOT clear a stop that happened afterward!
  const { writeStandaloneResumeSignal } = await import('../mcp/standalone-settings.mjs');
  const { TakeoverControl } = await import('../mcp/takeover.mjs');
  for (const target of [{ all: true }, { pid: process.pid }]) {
    const filePath = path.join(scratch, target.all ? 'pending-all.json' : 'pending-pid.json');
    const control = new TakeoverControl({
      standaloneMode: true,
      standaloneResumeFile: filePath,
      configFile: null,
      activityFile: null,
      stateFile: null,
      computerUseDisabled: true,
      testMode: true,
    });
    try {
      const request = () => writeStandaloneResumeSignal({ filePath, checkAcl: false, ...target });
      let pending;
      await withLock(filePath, async () => {
        pending = request();
        await new Promise(resolve => setTimeout(resolve, 15));
        control.stopLocal();
        await new Promise(resolve => setTimeout(resolve, 35));
      });
      await pending;
      assert.equal(control.isStandaloneStopped(), true, 'Later stop must take precedence over an earlier queued resume');
      await new Promise(resolve => setTimeout(resolve, 10));
      await request();
      assert.equal(control.isStandaloneStopped(), false, 'A fresh resume issued after stop still resumes cleanly');
    } finally {
      await control.close();
    }
  }

  // R3 P2: POST /api/resume returns HTTP 503 + STANDALONE_SETTINGS_LOCK_TIMEOUT when resume lock is held
  const resumeLockEnv = { ...process.env, LOCALAPPDATA: localApp, USERPROFILE: scratch, WCU_HARNESS_ID: 'cline' };
  const resumeTargetFile = standaloneResumePath(resumeLockEnv);
  const srvLock = await startSettingsWebServer({ env: resumeLockEnv, idleSeconds: 60, checkAcl: false });
  const rHolderScript = `
    import { withLock } from ${JSON.stringify(new URL('../mcp/experience.mjs', import.meta.url).href)};
    await withLock(${JSON.stringify(resumeTargetFile)}, async () => {
      process.stdout.write('RESUME_LOCKED\\n');
      await new Promise(r => setTimeout(r, 60000));
    });
  `;
  const rHolder = spawn(process.execPath, ['--input-type=module', '-e', rHolderScript], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('resume holder timeout')), 5000);
      rHolder.stdout.on('data', d => { if (String(d).includes('RESUME_LOCKED')) { clearTimeout(t); resolve(); } });
      rHolder.on('exit', c => { clearTimeout(t); reject(new Error(`resume holder exited: ${c}`)); });
    });
    const pairLock = await rawHttpRequest({
      port: srvLock.port,
      method: 'POST',
      reqPath: '/api/pair',
      headers: { Host: srvLock.host, Origin: srvLock.origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
      body: { pairCode: srvLock.pairCode },
    });
    const lockTok = pairLock.json?.token;
    assert.ok(lockTok);
    const lockedRes = await rawHttpRequest({
      port: srvLock.port,
      method: 'POST',
      reqPath: '/api/resume',
      headers: { Host: srvLock.host, Origin: srvLock.origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json', 'X-WCU-Token': lockTok },
      body: { pid: 48364 },
    });
    assert.equal(lockedRes.status, 503, `Expected 503 on resume lock timeout, got ${lockedRes.status}`);
    assert.equal(lockedRes.json?.code, 'STANDALONE_SETTINGS_LOCK_TIMEOUT');
  } finally {
    rHolder.kill('SIGKILL');
    await new Promise(r => rHolder.once('exit', r));
    srvLock.server.closeAllConnections?.();
    await srvLock.close();
  }
}

// 5. Generic hostPreferences extension contract (P1-3 preflight + partialSuccess, P1-4 sibling gate, P2 strict versions)
{
  const hpEnv = { ...process.env, LOCALAPPDATA: localApp, USERPROFILE: scratch, WCU_HARNESS_ID: 'antigravity' };
  let toggleState = false;
  let hostVer = 0;
  let applyCalls = 0;
  let forcePreflightFail = false;
  let forceApplyFail = false;
  const srvHp = await startSettingsWebServer({
    env: hpEnv,
    idleSeconds: 60,
    checkAcl: false,
    hostPreferences: {
      title: 'Test Host',
      version: () => hostVer,
      items: () => [{
        id: 'preferExternalBrowser',
        section: 'browser',
        type: 'boolean',
        label: '优先使用外部本地浏览器',
        description: '测试描述',
        badge: '推荐',
        value: toggleState,
      }],
      preflight: async (_patch, { expectedVersion } = {}) => {
        if (expectedVersion !== undefined && expectedVersion !== hostVer) {
          throw Object.assign(new Error('HOST_PREFERENCE_VERSION_CONFLICT'), { code: 'HOST_PREFERENCE_VERSION_CONFLICT', currentHostVersion: hostVer });
        }
        if (forcePreflightFail) {
          throw Object.assign(new Error('FOREIGN_PLUGIN_CONFLICT'), { code: 'FOREIGN_PLUGIN_CONFLICT' });
        }
      },
      apply: async (patch, { expectedVersion } = {}) => {
        applyCalls += 1;
        if (expectedVersion !== undefined && expectedVersion !== hostVer) {
          throw Object.assign(new Error('HOST_PREFERENCE_VERSION_CONFLICT'), { code: 'HOST_PREFERENCE_VERSION_CONFLICT', currentHostVersion: hostVer });
        }
        if (forceApplyFail) {
          throw Object.assign(new Error('HOST_PREFERENCE_VERSION_CONFLICT'), { code: 'HOST_PREFERENCE_VERSION_CONFLICT', currentHostVersion: hostVer + 1 });
        }
        if (Object.hasOwn(patch, 'preferExternalBrowser')) toggleState = Boolean(patch.preferExternalBrowser);
        hostVer += 1;
        return { applied: Object.keys(patch), hostVersion: hostVer, message: 'host-ok' };
      },
    },
  });
  try {
    const pair = await rawHttpRequest({
      port: srvHp.port,
      method: 'POST',
      reqPath: '/api/pair',
      headers: { Host: srvHp.host, Origin: srvHp.origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
      body: { pairCode: srvHp.pairCode },
    });
    const tok = pair.json?.token;
    assert.ok(tok);
    const hdrs = { Host: srvHp.host, Origin: srvHp.origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json', 'X-WCU-Token': tok };

    const st0 = await rawHttpRequest({ port: srvHp.port, reqPath: '/api/state', headers: { Host: srvHp.host, 'X-WCU-Token': tok } });
    assert.equal(st0.status, 200);
    assert.equal(st0.json.harnessNamespace, 'antigravity');
    assert.equal(st0.json.harnessDisplayName, 'Antigravity');
    assert.equal(st0.json.defaultIndicatorTexts?.zh, 'Antigravity 正在使用你的电脑');
    assert.equal(st0.json.defaultIndicatorTexts?.en, 'Antigravity is using your computer');
    assert.equal(st0.json.effective.indicatorText.includes('DeepSeek Harness'), false, 'Standalone Antigravity default indicatorText must never say DeepSeek Harness');
    assert.equal(st0.json.effective.indicatorText.includes('Antigravity'), true, 'Standalone Antigravity default indicatorText must reflect Antigravity brand');
    assert.equal(
      readStandaloneSettingsRecord({ ...hpEnv, WCU_HARNESS_ID: 'cursor' }).effective.indicatorText.includes('Cursor'),
      true,
      'Standalone Cursor default indicatorText must reflect Cursor brand',
    );
    assert.equal(st0.json.hostPreferences?.items?.[0]?.id, 'preferExternalBrowser');
    assert.equal(st0.json.hostPreferences?.items?.[0]?.value, false);
    assert.equal(st0.json.hostPreferences?.version, 0);

    // P2: Non-numeric expectedVersion / expectedHostVersion MUST be rejected with 400
    const badExpVer = await rawHttpRequest({
      port: srvHp.port, method: 'POST', reqPath: '/api/settings', headers: hdrs,
      body: { expectedVersion: 'not-a-number', patch: {}, hostPatch: { preferExternalBrowser: true } },
    });
    assert.equal(badExpVer.status, 400);
    assert.equal(badExpVer.json?.code, 'INVALID_EXPECTED_VERSION');
    const badHostExpVer = await rawHttpRequest({
      port: srvHp.port, method: 'POST', reqPath: '/api/settings', headers: hdrs,
      body: { expectedVersion: st0.json.version, expectedHostVersion: 'bad', patch: {}, hostPatch: { preferExternalBrowser: true } },
    });
    assert.equal(badHostExpVer.status, 400);
    assert.equal(badHostExpVer.json?.code, 'INVALID_EXPECTED_VERSION');

    // Reject unknown host preference key and non-boolean value BEFORE touching anything
    const badHostKey = await rawHttpRequest({
      port: srvHp.port, method: 'POST', reqPath: '/api/settings', headers: hdrs,
      body: { expectedVersion: st0.json.version, patch: {}, hostPatch: { unknownKey: true } },
    });
    assert.equal(badHostKey.status, 400);
    assert.equal(badHostKey.json?.code, 'INVALID_HOST_PREFERENCE');
    const badHostType = await rawHttpRequest({
      port: srvHp.port, method: 'POST', reqPath: '/api/settings', headers: hdrs,
      body: { expectedVersion: st0.json.version, patch: {}, hostPatch: { preferExternalBrowser: 'yes' } },
    });
    assert.equal(badHostType.status, 400);
    assert.equal(badHostType.json?.code, 'INVALID_HOST_PREFERENCE');
    assert.equal(applyCalls, 0);

    // P1-3: Mixed save where host preflight fails MUST NOT mutate standalone-settings.json!
    forcePreflightFail = true;
    const beforeVer = st0.json.version;
    const beforeInd = st0.json.effective.indicatorEnabled;
    const mixedPreflightFail = await rawHttpRequest({
      port: srvHp.port, method: 'POST', reqPath: '/api/settings', headers: hdrs,
      body: { expectedVersion: beforeVer, expectedHostVersion: 0, patch: { indicatorEnabled: !beforeInd }, hostPatch: { preferExternalBrowser: true } },
    });
    forcePreflightFail = false;
    assert.equal(mixedPreflightFail.status, 400);
    assert.equal(mixedPreflightFail.json?.code, 'FOREIGN_PLUGIN_CONFLICT');
    assert.equal(mixedPreflightFail.json?.partialSuccess, undefined);
    const stAfterRefused = await rawHttpRequest({ port: srvHp.port, reqPath: '/api/state', headers: { Host: srvHp.host, 'X-WCU-Token': tok } });
    assert.equal(stAfterRefused.json.version, beforeVer, 'Main settings version must remain unchanged when host preflight fails');
    assert.equal(stAfterRefused.json.effective.indicatorEnabled, beforeInd, 'Main settings value must remain unchanged when host preflight fails');

    // Optimistic version conflict on main OR host MUST block apply
    const staleHost = await rawHttpRequest({
      port: srvHp.port, method: 'POST', reqPath: '/api/settings', headers: hdrs,
      body: { expectedVersion: beforeVer + 99, patch: {}, hostPatch: { preferExternalBrowser: true } },
    });
    assert.equal(staleHost.status, 409);
    const staleHostVer = await rawHttpRequest({
      port: srvHp.port, method: 'POST', reqPath: '/api/settings', headers: hdrs,
      body: { expectedVersion: beforeVer, expectedHostVersion: 5, patch: {}, hostPatch: { preferExternalBrowser: true } },
    });
    assert.equal(staleHostVer.status, 409);
    assert.equal(staleHostVer.json?.code, 'HOST_PREFERENCE_VERSION_CONFLICT');
    assert.equal(applyCalls, 0);

    // Valid hostPatch-only save works without bumping standalone version, bumps hostVersion to 1
    const okHost = await rawHttpRequest({
      port: srvHp.port, method: 'POST', reqPath: '/api/settings', headers: hdrs,
      body: { expectedVersion: beforeVer, expectedHostVersion: 0, patch: {}, hostPatch: { preferExternalBrowser: true } },
    });
    assert.equal(okHost.status, 200);
    assert.equal(applyCalls, 1);
    assert.equal(toggleState, true);
    assert.equal(okHost.json.hostPreferences?.items?.[0]?.value, true);
    assert.equal(okHost.json.hostPreferences?.version, 1);
    assert.equal(okHost.json.hostMessage, 'host-ok');
    assert.equal(okHost.json.version, beforeVer);

    // P2: Stale host write with expectedHostVersion: 0 now gets 409 HOST_PREFERENCE_VERSION_CONFLICT!
    const staleSecond = await rawHttpRequest({
      port: srvHp.port, method: 'POST', reqPath: '/api/settings', headers: hdrs,
      body: { expectedVersion: beforeVer, expectedHostVersion: 0, patch: {}, hostPatch: { preferExternalBrowser: false } },
    });
    assert.equal(staleSecond.status, 409);
    assert.equal(staleSecond.json?.code, 'HOST_PREFERENCE_VERSION_CONFLICT');
    assert.equal(staleSecond.json?.currentHostVersion, 1);

    // P1-3: Rare mid-flight host apply failure AFTER main save returns partialSuccess + new version/effective cleanly!
    forceApplyFail = true;
    const partialRes = await rawHttpRequest({
      port: srvHp.port, method: 'POST', reqPath: '/api/settings', headers: hdrs,
      body: { expectedVersion: beforeVer, expectedHostVersion: 1, patch: { indicatorEnabled: !beforeInd }, hostPatch: { preferExternalBrowser: false } },
    });
    forceApplyFail = false;
    assert.equal(partialRes.status, 409);
    assert.equal(partialRes.json?.partialSuccess, true);
    assert.equal(partialRes.json?.mainSaved, true);
    assert.equal(partialRes.json?.version, beforeVer + 1);
    assert.equal(partialRes.json?.effective?.indicatorEnabled, !beforeInd);
  } finally {
    srvHp.server.closeAllConnections?.();
    await srvHp.close();
  }

  // P1-4: Pre-import bundled harness layout, explicitHarnessId & WCU_DSH_HOST guard!
  assert.equal(
    await loadOptionalSiblingHostPreferences(
      { ...hpEnv, WCU_HARNESS_ID: 'antigravity' },
      { rawEnv: { ...hpEnv, WCU_DSH_HOST: '1' }, explicitHarnessId: 'antigravity' },
    ),
    null,
    'WCU_DSH_HOST=1 in rawEnv must block harness extension loading BEFORE import',
  );
  assert.equal(
    await loadOptionalSiblingHostPreferences(
      { ...hpEnv, WCU_HARNESS_ID: 'antigravity' },
      { rawEnv: { ...hpEnv, WCU_HARNESS_ID: 'antigravity' } },
    ),
    null,
    'Omitting explicitHarnessId must NOT fall back to inherited WCU_HARNESS_ID',
  );
  assert.equal(
    await loadOptionalSiblingHostPreferences(
      { ...hpEnv, WCU_HARNESS_ID: 'antigravity' },
      { rawEnv: { ...hpEnv, WCU_HARNESS_ID: 'antigravity' }, explicitHarnessId: '' },
    ),
    null,
    'Empty explicitHarnessId must NOT load harness extension',
  );
  const dshPrefix = path.join(scratch, 'dsh-profile-prefix');
  const dshMain = path.join(dshPrefix, 'node_modules', 'dsh-computer-use-win');
  const dshHarnessDir = path.join(dshMain, 'harness');
  mkdirSync(dshHarnessDir, { recursive: true });
  const { writeFileSync } = await import('node:fs');
  writeFileSync(path.join(dshPrefix, 'package.json'), JSON.stringify({ name: 'dsh-desktop', dsh: { profile: true } }), 'utf8');
  writeFileSync(path.join(dshMain, 'package.json'), JSON.stringify({ name: 'dsh-computer-use-win', version: '0.7.0' }), 'utf8');
  writeFileSync(path.join(dshHarnessDir, 'install-harness.mjs'), 'throw new Error("MUST_NEVER_BE_IMPORTED_FROM_DSH_PROFILE");\n', 'utf8');
  assert.equal(
    await loadOptionalSiblingHostPreferences(
      { ...hpEnv, WCU_HARNESS_ID: 'antigravity' },
      { rawEnv: hpEnv, packageRoot: dshMain, explicitHarnessId: 'antigravity' },
    ),
    null,
    'DSH profile / project-local prefix must refuse BEFORE importing bundled harness adapter',
  );
}

// 6. Legacy standalone settings.json with browserFirst:false loads cleanly over HTTP & Web UI omits removed scene presets
{
  const { writeFileSync } = await import('node:fs');
  const legacyWebEnv = { ...process.env, LOCALAPPDATA: localApp, USERPROFILE: scratch, WCU_HARNESS_ID: 'legacy-web-bf' };
  const legacyFile = standaloneSettingsPath(legacyWebEnv);
  mkdirSync(path.dirname(legacyFile), { recursive: true });
  writeFileSync(legacyFile, JSON.stringify({
    schemaVersion: 1,
    version: 4,
    updatedAt: '2026-01-01T00:00:00.000Z',
    settings: {
      browserFirst: false,
      desktopTarget: 'quiet',
      computerUseEnabled: true,
      browserEnabled: true,
      browserVisible: true,
      browserAttachUser: false,
      progressOverlayEnabled: true,
      learningMode: 'explicit',
      toolPreset: 'full',
    },
  }, null, 2), 'utf8');
  const srvLegacy = await startSettingsWebServer({ env: legacyWebEnv, idleSeconds: 30, checkAcl: false });
  try {
    const pair = await rawHttpRequest({
      port: srvLegacy.port, method: 'POST', reqPath: '/api/pair',
      headers: { Host: srvLegacy.host, Origin: srvLegacy.origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
      body: { pairCode: srvLegacy.pairCode },
    });
    assert.equal(pair.status, 200);
    const tok = pair.json.token;
    const st = await rawHttpRequest({ port: srvLegacy.port, reqPath: '/api/state', headers: { Host: srvLegacy.host, 'X-WCU-Token': tok } });
    assert.equal(st.status, 200, 'Legacy standalone settings with browserFirst:false must return 200, not 422');
    assert.equal(st.json.version, 4);
    assert.equal(Object.hasOwn(st.json.settings, 'browserFirst'), false);
    assert.equal(Object.hasOwn(st.json.effective, 'browserFirst'), false);
    assert.equal(st.json.effective.computerUseEnabled, true);
    assert.equal(st.json.effective.browserEnabled, true);
    const badPatch = await rawHttpRequest({
      port: srvLegacy.port, method: 'POST', reqPath: '/api/settings',
      headers: { Host: srvLegacy.host, Origin: srvLegacy.origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json', 'X-WCU-Token': tok },
      body: { expectedVersion: 4, patch: { browserFirst: false } },
    });
    assert.equal(badPatch.status, 400);
    assert.equal(badPatch.json?.code, 'STANDALONE_SETTINGS_UNKNOWN_KEY');

    // Rich layout VM check: capsGrid renders 3 tiles (browserVisible wide), zero browserFirst control, and zero removed scene-preset markup/JS
    const srvRich = await startSettingsWebServer({ env: legacyWebEnv, idleSeconds: 30, checkAcl: false });
    try {
      const shellHtml = await rawHttpRequest({ port: srvRich.port, reqPath: '/', headers: { Host: srvRich.host } });
      assert.equal(shellHtml.status, 200);
      const appJs = await rawHttpRequest({ port: srvRich.port, reqPath: '/app.js', headers: { Host: srvRich.host } });
      const richEls = new Map();
      const mkEl = (tag = 'div', id = '') => {
        const el = {
          tagName: tag.toUpperCase(),
          id,
          className: '',
          value: '',
          checked: false,
          dataset: {},
          children: [],
          listeners: new Map(),
          classList: { add() {}, remove() {} },
          setAttribute() {},
          appendChild(child) {
            this.children.push(child);
            if (child.id) richEls.set(child.id, child);
            if (this.tagName === 'SELECT' && child.tagName === 'OPTION') {
              if (child.selected || this.children.length === 1) this.value = child.value;
            }
            return child;
          },
          addEventListener(ev, fn) { this.listeners.set(ev, fn); },
        };
        Object.defineProperty(el, 'textContent', {
          get() { return this._tc || ''; },
          set(v) { this._tc = String(v); if (v === '') this.children = []; },
        });
        if (id) richEls.set(id, el);
        return el;
      };
      for (const id of [
        'status-bar', 'settings-root', 'pair-box', 'pair-input', 'doctor-out', 'doctor-list', 'doctor-summary',
        'sec-caps-grid', 'sec-browser-fallback', 'sec-work-grid', 'sec-takeover-main', 'sec-takeover-more',
        'dirty-summary', 'dirty-restart-pill',
        'host-pref-browser', 'host-pref-work', 'host-pref-extra', 'sec-host-extra',
        'btn-pair', 'btn-save', 'btn-reset', 'btn-resume-pid', 'btn-resume-all', 'resume-pid',
        'btn-doctor', 'btn-check-update', 'btn-shutdown',
      ]) mkEl('div', id);
      const richSandbox = {
        location: { hash: `#pair=${srvRich.pairCode}` },
        history: { replaceState() {} },
        document: {
          documentElement: { setAttribute() {}, removeAttribute() {} },
          getElementById: id => richEls.get(id) || null,
          createElement: tag => mkEl(tag),
          createElementNS: (_ns, tag) => mkEl(tag),
        },
        fetch: async (url, opts = {}) => {
          const res = await rawHttpRequest({
            port: srvRich.port,
            method: opts.method || 'GET',
            reqPath: url,
            headers: { Host: srvRich.host, Origin: srvRich.origin, 'Sec-Fetch-Site': 'same-origin', ...(opts.headers || {}) },
            body: opts.body,
          });
          return { ok: res.status >= 200 && res.status < 300, status: res.status, json: async () => res.json };
        },
        console,
      };
      vm.runInNewContext(appJs.text, richSandbox);
      await new Promise(r => setTimeout(r, 150));
      assert.equal(richEls.get('sec-caps-grid').children.length, 3, 'Master switches grid should render 3 tiles (desktop, browser, show window)');
      assert.equal(richEls.get('sec-caps-grid').children[2].className, 'wcu-tile wcu-tile-wide', 'Show window tile should span full width under the 2 master switches');
      assert.equal(richEls.get('f-browserFirst'), undefined, 'Rich Web UI must not render f-browserFirst');
      assert.ok(richEls.get('f-computerUseEnabled')?.checked === true && richEls.get('f-browserEnabled')?.checked === true);
      for (const removed of ['preset-grid', 'preset-active-tag', 'daily_office']) {
        assert.equal(appJs.text.includes(removed), false, `/app.js must not contain removed scene preset token ${removed}`);
        assert.equal(shellHtml.text.includes(removed), false, `shellHtml must not contain removed scene preset token ${removed}`);
      }
    } finally {
      srvRich.server.closeAllConnections?.();
      await srvRich.close();
    }
  } finally {
    srvLegacy.server.closeAllConnections?.();
    await srvLegacy.close();
  }
}

// 7. Standalone Web UI (mcp/settings-web-ui.mjs) conditional environment check rendering,
//    full EN language switching, API error code localization, and btn-reset restartRequired branching.
{
  const uiLocalApp = path.join(scratch, 'LocalAppData-ui');
  mkdirSync(uiLocalApp, { recursive: true });
  const uiEnv = { ...process.env, LOCALAPPDATA: uiLocalApp, USERPROFILE: scratch, WCU_HARNESS_ID: 'antigravity' };
  const srvUi = await startSettingsWebServer({ env: uiEnv, idleSeconds: 30, checkAcl: false });
  try {
    const shellRes = await rawHttpRequest({ port: srvUi.port, reqPath: '/', headers: { Host: srvUi.host } });
    assert.equal(shellRes.status, 200);
    assert.match(shellRes.text, /<html lang="zh-CN">/);
    assert.match(shellRes.text, /<title>Computer Use Win — 设置<\/title>/);
    assert.match(shellRes.text, /环境检查/);
    assert.match(shellRes.text, /重新检查/);
    assert.doesNotMatch(shellRes.text, /可复用已登录|可与 DSH 共同复用|白名单运行参数|4 项全部正常/);

    const appJs = await rawHttpRequest({ port: srvUi.port, reqPath: '/app.js', headers: { Host: srvUi.host } });
    assert.equal(appJs.status, 200);

    const els = new Map();
    const mkEl = (tag = 'div', id = '') => {
      const el = {
        tagName: tag.toUpperCase(),
        id,
        className: '',
        value: '',
        placeholder: '',
        checked: false,
        dataset: {},
        attrs: new Map(),
        children: [],
        listeners: new Map(),
        classList: {
          add(cls) { this._set = this._set || new Set(); this._set.add(cls); },
          remove(cls) { this._set = this._set || new Set(); this._set.delete(cls); },
          contains(cls) { return Boolean(this._set?.has(cls)); },
        },
        setAttribute(k, v) { this.attrs.set(k, String(v)); },
        getAttribute(k) { return this.attrs.get(k) ?? null; },
        appendChild(child) {
          this.children.push(child);
          if (child.id) els.set(child.id, child);
          if (this.tagName === 'SELECT' && child.tagName === 'OPTION') {
            if (child.selected || this.children.length === 1) this.value = child.value;
          }
          return child;
        },
        addEventListener(ev, fn) { this.listeners.set(ev, fn); },
        click() { return this.listeners.get('click')?.(); },
      };
      Object.defineProperty(el, 'textContent', {
        get() { return this._tc || ''; },
        set(v) { this._tc = String(v); if (v === '') this.children = []; },
      });
      if (id) els.set(id, el);
      return el;
    };

    for (const id of [
      'page-title', 'page-subtitle', 'harness-badge', 'version-badge',
      'btn-check-update', 'btn-theme', 'btn-lang', 'btn-shutdown',
      'pair-box', 'pair-heading', 'pair-hint', 'pair-input', 'btn-pair',
      'status-bar', 'settings-root',
      'presets-title', 'preset-active-tag', 'preset-grid', 'preset-preview',
      'doctor-title', 'doctor-summary', 'btn-copy-doctor', 'btn-doctor', 'btn-toggle-doctor',
      'doctor-list', 'doctor-raw-wrap', 'doctor-raw-summary', 'doctor-out',
      'sec-caps-title', 'sec-caps-tag', 'sec-caps-grid',
      'browser-lane-title', 'browser-lane-rec', 'browser-lane-note', 'browser-fallback-summary', 'sec-browser-fallback',
      'sec-work-title', 'sec-work-grid',
      'sec-takeover-title', 'sec-takeover-tag', 'sec-takeover-main', 'takeover-more-summary', 'sec-takeover-more',
      'sec-host-extra', 'sec-host-extra-title', 'host-pref-browser', 'host-pref-work', 'host-pref-extra',
      'sec-recovery-title', 'recovery-hint', 'resume-pid', 'btn-resume-pid', 'btn-resume-all',
      'save-bar', 'dirty-summary', 'dirty-restart-pill', 'btn-reset', 'btn-save',
    ]) mkEl('div', id);

    let doctorOverride = {
      ok: false,
      packageVersion: '0.7.0',
      platform: 'win32',
      harnessNamespace: 'antigravity',
      checks: [
        { id: 'node_runtime', ok: false, version: '20.11.0', required: '>=22' },
        { id: 'native_helpers', ok: false, presentCount: 2, expectedCount: 4 },
        { id: 'standalone_settings', ok: true, exists: false, version: 0 },
        { id: 'shared_extension_host', ok: false, status: 'not_installed_yet' },
      ],
    };
    let mockNextError = null;

    const docObj = {
      title: 'Computer Use Win — 设置',
      documentElement: {
        lang: 'zh-CN',
        attrs: new Map(),
        setAttribute(k, v) { this.attrs.set(k, String(v)); },
        removeAttribute(k) { this.attrs.delete(k); },
      },
      getElementById: id => els.get(id) || null,
      createElement: tag => mkEl(tag),
      createElementNS: (_ns, tag) => mkEl(tag),
    };

    const uiSandbox = {
      location: { hash: `#pair=${srvUi.pairCode}` },
      history: { replaceState() {} },
      document: docObj,
      fetch: async (url, opts = {}) => {
        if (mockNextError && mockNextError.url === url) {
          const mock = mockNextError;
          mockNextError = null;
          return { ok: false, status: mock.status, json: async () => mock.body };
        }
        if (url === '/api/doctor' && doctorOverride) {
          return { ok: true, status: 200, json: async () => doctorOverride };
        }
        const res = await rawHttpRequest({
          port: srvUi.port,
          method: opts.method || 'GET',
          reqPath: url,
          headers: { Host: srvUi.host, Origin: srvUi.origin, 'Sec-Fetch-Site': 'same-origin', ...(opts.headers || {}) },
          body: opts.body,
        });
        return { ok: res.status >= 200 && res.status < 300, status: res.status, json: async () => res.json };
      },
      console,
    };

    const cardAt = idx => {
      const card = els.get('doctor-list').children[idx];
      assert.ok(card, `Expected doctor card at index ${idx}`);
      const badge = card.children[0].children[0];
      const name = card.children[0].children[1];
      const detail = card.children[1];
      return { badge, name, detail };
    };

    vm.runInNewContext(appJs.text, uiSandbox);
    // Toggle before lastDoctor arrives must still immediately sync aria-expanded, button label, and visibility
    const preToggleBtn = els.get('btn-toggle-doctor');
    preToggleBtn.click();
    assert.equal(preToggleBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(els.get('doctor-list').classList.contains('hidden'), true);
    assert.equal(els.get('doctor-raw-wrap').classList.contains('hidden'), true);
    preToggleBtn.click();
    assert.equal(preToggleBtn.getAttribute('aria-expanded'), 'true');
    assert.equal(els.get('doctor-list').classList.contains('hidden'), false);
    assert.equal(els.get('doctor-raw-wrap').classList.contains('hidden'), false);
    await new Promise(r => setTimeout(r, 150));

    // 7A. ZH conditional rendering for old Node, missing helpers, missing optional extension host
    assert.equal(docObj.title, 'Computer Use Win — 设置');
    assert.equal(docObj.documentElement.lang, 'zh-CN');
    assert.equal(els.get('doctor-summary').textContent, '1 正常 · 1 需注意 · 2 异常');

    const zhNode = cardAt(0);
    assert.equal(zhNode.badge.dataset.status, 'error');
    assert.match(zhNode.detail.textContent, /Node\.js v20\.11\.0.*低于要求.*>=22.*请升级 Node\.js/);
    assert.doesNotMatch(zhNode.detail.textContent, /满足要求/);

    const zhHelpers = cardAt(1);
    assert.equal(zhHelpers.badge.dataset.status, 'error');
    assert.match(zhHelpers.detail.textContent, /找到 2\/4 个桌面组件文件.*缺少 2 个/);
    assert.doesNotMatch(zhHelpers.detail.textContent, /全部齐全/);

    const zhExtMissing = cardAt(3);
    assert.equal(zhExtMissing.badge.dataset.status, 'warn');
    assert.match(zhExtMissing.detail.textContent, /未找到扩展连接文件（可选）/);
    assert.doesNotMatch(zhExtMissing.detail.textContent, /复用|Edge|Chrome|DSH|DeepSeek/i, 'Missing extension hint must not overclaim reusing Edge/Chrome or DSH');

    // Also verify ZH placeholders & aria-labels before switching language
    assert.equal(els.get('pair-input').placeholder, '粘贴一次性配对码');
    assert.equal(els.get('resume-pid').placeholder, '输入实例 PID');
    assert.equal(els.get('f-stopShortcut').placeholder, 'Esc（默认）');
    assert.equal(els.get('btn-theme').getAttribute('aria-label'), '切换浅色或深色主题');
    assert.equal(els.get('btn-lang').getAttribute('aria-label'), '切换为英文');
    assert.equal(els.get('save-bar').getAttribute('aria-label'), '保存操作栏');

    // 7B. Full EN language switch updates <title>, html lang, placeholders, aria-labels, doctor checks, and API error copy
    els.get('btn-lang').click();
    assert.equal(docObj.title, 'Computer Use Win — Settings');
    assert.equal(docObj.documentElement.lang, 'en');
    assert.equal(els.get('page-title').textContent, 'Computer Use');
    assert.equal(els.get('doctor-title').textContent, 'Environment check');
    assert.equal(els.get('btn-doctor').textContent, 'Recheck');
    assert.equal(els.get('btn-shutdown').textContent, 'Stop settings service');
    assert.equal(els.get('btn-reset').textContent, 'Reset control settings');
    assert.equal(els.get('dirty-summary').textContent, 'Local settings saved');
    assert.equal(els.get('sec-takeover-tag').textContent, 'Applies on save');
    assert.equal(els.get('pair-input').placeholder, 'Paste one-time pairing code');
    assert.equal(els.get('resume-pid').placeholder, 'Enter instance PID');
    assert.equal(els.get('f-stopShortcut').placeholder, 'Esc (default)');
    assert.equal(els.get('btn-theme').getAttribute('aria-label'), 'Toggle light or dark theme');
    assert.equal(els.get('btn-lang').getAttribute('aria-label'), 'Switch to Chinese');
    assert.equal(els.get('save-bar').getAttribute('aria-label'), 'Save actions');
    assert.equal(els.get('doctor-summary').textContent, '1 healthy · 1 attention · 2 issue(s)');

    const enNode = cardAt(0);
    assert.equal(enNode.badge.dataset.status, 'error');
    assert.match(enNode.detail.textContent, /Node\.js v20\.11\.0.*below required version \(>=22\); please upgrade Node\.js/);
    assert.doesNotMatch(enNode.detail.textContent, /meets requirement/i);

    const enHelpers = cardAt(1);
    assert.equal(enHelpers.badge.dataset.status, 'error');
    assert.match(enHelpers.detail.textContent, /Found 2\/4 desktop helper files, missing 2/);
    assert.doesNotMatch(enHelpers.detail.textContent, /all present/i);

    const enExtMissing = cardAt(3);
    assert.equal(enExtMissing.badge.dataset.status, 'warn');
    assert.match(enExtMissing.detail.textContent, /Extension connection files not found \(optional\)/);
    assert.doesNotMatch(enExtMissing.detail.textContent, /reuse|reusing|Edge|Chrome|DSH|DeepSeek/i, 'EN missing extension hint must not overclaim reusing Edge/Chrome or DSH');

    // Present extension host (ok:true) ALSO has zero overclaim about reusing Edge/Chrome or DSH,
    // and healthy summary uses checks.length dynamically (not hardcoded 4).
    doctorOverride = {
      ok: true,
      packageVersion: '0.7.0',
      platform: 'win32',
      harnessNamespace: 'antigravity',
      checks: [
        { id: 'node_runtime', ok: true, version: '24.15.0', required: '>=22' },
        { id: 'native_helpers', ok: true, presentCount: 4, expectedCount: 4 },
        { id: 'shared_extension_host', ok: true, status: 'present' },
      ],
    };
    await els.get('btn-doctor').listeners.get('click')();
    assert.equal(els.get('doctor-summary').textContent, 'Checks passed (3/3)');
    const enExtPresent = cardAt(2);
    assert.equal(enExtPresent.badge.dataset.status, 'ok');
    assert.equal(enExtPresent.detail.textContent, 'Extension connection files found (optional)');
    assert.doesNotMatch(enExtPresent.detail.textContent, /reuse|Edge|Chrome|DSH|DeepSeek/i);

    // Common API error codes localize cleanly in EN and ZH
    els.get('f-progressOverlayOpacity').value = '80';
    mockNextError = {
      url: '/api/settings',
      status: 409,
      body: { code: 'STANDALONE_SETTINGS_VERSION_CONFLICT', error: 'Expected version 0, found 1.' },
    };
    await els.get('btn-save').listeners.get('click')();
    assert.equal(els.get('status-bar').textContent, 'Settings were modified elsewhere. Refresh the page and try again.');

    mockNextError = {
      url: '/api/update-check',
      status: 502,
      body: { code: 'NPM_CHECK_FAILED', error: 'ENOTFOUND registry.npmjs.org' },
    };
    await els.get('btn-check-update').listeners.get('click')();
    assert.equal(els.get('status-bar').textContent, 'Update check failed. Check your network connection and try again.');

    mockNextError = {
      url: '/api/settings',
      status: 503,
      body: { code: 'STANDALONE_SETTINGS_LOCK_TIMEOUT', error: 'Lock busy' },
    };
    await els.get('btn-save').listeners.get('click')();
    assert.equal(els.get('status-bar').textContent, 'Settings file is busy in another process. Try again shortly.');

    // Switch back to ZH and verify error code localization in ZH too
    els.get('btn-lang').click();
    assert.equal(docObj.documentElement.lang, 'zh-CN');
    assert.equal(els.get('doctor-summary').textContent, '检查通过（3/3）');
    assert.equal(cardAt(2).detail.textContent, '已找到扩展连接文件（可选）');
    assert.doesNotMatch(cardAt(2).detail.textContent, /复用|Edge|Chrome|DSH|DeepSeek/i);

    mockNextError = {
      url: '/api/settings',
      status: 409,
      body: { code: 'STANDALONE_SETTINGS_VERSION_CONFLICT', error: 'Expected version 0, found 1.' },
    };
    await els.get('btn-save').listeners.get('click')();
    assert.equal(els.get('status-bar').textContent, '设置已在其他窗口被修改，请刷新页面后重试。');

    // 7C. btn-reset branches on restartRequired: false (resetDone) vs true (resetDoneRestart) in ZH & EN!
    // (1) Hot-only change -> reset returns restartRequired: false -> resetDone (no restart mention)
    els.get('f-progressOverlayOpacity').value = '75';
    await els.get('btn-save').listeners.get('click')();
    await els.get('btn-reset').listeners.get('click')();
    assert.equal(els.get('status-bar').textContent, '已恢复操控默认设置。');
    assert.doesNotMatch(els.get('status-bar').textContent, /重启/);

    // (2) Restart-required change -> reset returns restartRequired: true -> resetDoneRestart
    els.get('f-toolPreset').value = 'lazy';
    await els.get('btn-save').listeners.get('click')();
    await els.get('btn-reset').listeners.get('click')();
    assert.equal(els.get('status-bar').textContent, '已恢复操控默认设置，请重启对应 MCP 客户端以使全部更改生效。');

    // (3) Same two reset branches verified in EN
    els.get('btn-lang').click();
    els.get('f-progressOverlayOpacity').value = '70';
    await els.get('btn-save').listeners.get('click')();
    await els.get('btn-reset').listeners.get('click')();
    assert.equal(els.get('status-bar').textContent, 'Control settings reset to defaults.');
    assert.doesNotMatch(els.get('status-bar').textContent, /restart/i);

    els.get('f-toolPreset').value = 'lite';
    await els.get('btn-save').listeners.get('click')();
    await els.get('btn-reset').listeners.get('click')();
    assert.equal(els.get('status-bar').textContent, 'Control settings reset to defaults. Restart your MCP client for all changes to take effect.');

    // 7D. Issue #219: Standalone Doctor ACL parity (CodexSandboxUsers) + collapse hides raw JSON & syncs aria-expanded
    const aclDoc = runStandaloneDoctor({
      env: testEnv,
      checkStorageAcl: () => {
        const err = new Error('exit 1');
        err.stderr = 'Use a private NTFS folder for DSH data. Check inherited Allow rule on root for S-1-5-21-444-555-666-1009 [local group: CodexSandboxUsers] (ReadAndExecute, Synchronize). See README [WCU-ACL].';
        throw err;
      },
    });
    assert.equal(aclDoc.ok, false, 'Standalone Doctor ok must be false when shared_extension_host fails ACL check');
    const extAclCheck = aclDoc.checks.find(c => c.id === 'shared_extension_host');
    assert.equal(extAclCheck.ok, false);
    assert.equal(extAclCheck.code, 'STORAGE_ACL_DENIED');
    assert.equal(extAclCheck.ruleHint?.principal, 'local group: CodexSandboxUsers');
    assert.equal(extAclCheck.ruleHint?.ruleSource, 'inherited');
    assert.equal(JSON.stringify(aclDoc).includes('S-1-5-21-444'), false, 'Standalone Doctor must never leak raw SID');
    doctorOverride = aclDoc;
    await els.get('btn-doctor').listeners.get('click')();
    const enAclCard = cardAt(3);
    assert.equal(enAclCard.badge.dataset.status, 'error');
    assert.match(enAclCard.detail.textContent, /CodexSandboxUsers/);
    assert.match(enAclCard.detail.textContent, /com\.dsh\.computer_use/);
    assert.match(enAclCard.detail.textContent, /AppData/);
    // Switch to ZH and verify localized diagnosis + collapse toggle hides doctor-raw-wrap & updates aria-expanded
    els.get('btn-lang').click();
    const zhAclCard = cardAt(3);
    assert.match(zhAclCard.detail.textContent, /本地组 CodexSandboxUsers/);
    assert.match(zhAclCard.detail.textContent, /com\.dsh\.computer_use/);
    assert.match(zhAclCard.detail.textContent, /AppData/);
    const rawWrap = els.get('doctor-raw-wrap');
    const toggleBtn = els.get('btn-toggle-doctor');
    if (toggleBtn) {
      toggleBtn.click();
      assert.equal(els.get('doctor-list').classList.contains('hidden'), true, 'Collapsing standalone doctor must hide doctor-list');
      assert.equal(rawWrap.classList.contains('hidden'), true, 'Collapsing standalone doctor must hide doctor-raw-wrap');
      assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false');
      assert.equal(els.get('doctor-summary').dataset.status, 'error', 'Collapsed doctor-summary must preserve semantic error status');
      toggleBtn.click();
      assert.equal(els.get('doctor-list').classList.contains('hidden'), false, 'Expanding standalone doctor must show doctor-list');
      assert.equal(rawWrap.classList.contains('hidden'), false, 'Expanding standalone doctor must show doctor-raw-wrap');
      assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true');
    }

    // 7E. Issue #219 red-team fixes + PR #225 precheck separation:
    //   - checkStorageAcl timeout/generic error -> STORAGE_ACL_CHECK_FAILED (never fake-green ok:true), rendered as warn
    //   - non-reparse lstat-only inspectRootAcl failure (acl_unreadable) -> STORAGE_ACL_CHECK_FAILED (never STORAGE_REPARSE_POINT_DENIED, never false STORAGE_ACL_DENIED)
    //   - owner principal & unresolvedSid note in describeDoctorCheck
    const timeoutDoc = runStandaloneDoctor({
      env: testEnv,
      checkStorageAcl: () => {
        const err = new Error('spawnSync powershell.exe ETIMEDOUT');
        err.code = 'ETIMEDOUT';
        err.killed = true;
        throw err;
      },
    });
    assert.equal(timeoutDoc.ok, false, 'ACL check timeout must NOT fake-green standalone doctor');
    const timeoutCheck = timeoutDoc.checks.find(c => c.id === 'shared_extension_host');
    assert.equal(timeoutCheck.ok, false);
    assert.equal(timeoutCheck.code, 'STORAGE_ACL_CHECK_FAILED');
    assert.equal(timeoutCheck.issue, 'acl-check-failed');

    const nonReparseDoc = runStandaloneDoctor({
      env: testEnv,
      inspectRootAcl: () => ({
        checked: true,
        exists: true,
        ok: false,
        status: 'error',
        healthy: false,
        code: 'STORAGE_ACL_CHECK_FAILED',
        reparsePoint: false,
        unresolvedRootReparsePoint: false,
        reparseTargets: [],
        issues: [{ target: 'root', reason: 'acl_unreadable', unresolvedRoot: true }],
      }),
    });
    const nonReparseCheck = nonReparseDoc.checks.find(c => c.id === 'shared_extension_host');
    assert.equal(nonReparseCheck.ok, false);
    assert.equal(nonReparseCheck.code, 'STORAGE_ACL_CHECK_FAILED', 'Non-reparse lstat unreadable error must report STORAGE_ACL_CHECK_FAILED (never STORAGE_REPARSE_POINT_DENIED or unconfirmed STORAGE_ACL_DENIED)');
    assert.equal(nonReparseCheck.ruleHint, undefined, 'Non-reparse lstat error must NOT fabricate reparse_point ruleHint');

    // Render timeout (warn), owner principal, and unresolvedSid hint in UI
    doctorOverride = timeoutDoc;
    await els.get('btn-doctor').listeners.get('click')();
    const timeoutCard = cardAt(3);
    assert.equal(timeoutCard.badge.dataset.status, 'warn', 'STORAGE_ACL_CHECK_FAILED should render as warn (never green ok)');
    assert.match(timeoutCard.detail.textContent, /\[WCU-ACL\]/);
    assert.equal(els.get('doctor-summary').dataset.status, 'warn');

    doctorOverride = {
      ok: false,
      packageVersion: '0.7.1',
      platform: 'win32',
      checks: [
        { id: 'node_runtime', ok: true, version: 'v24.0.0', required: '>=22' },
        { id: 'native_helpers', ok: true, presentCount: 4, expectedCount: 4 },
        { id: 'standalone_settings', ok: true, exists: true, version: 1 },
        {
          id: 'shared_extension_host',
          ok: false,
          status: 'acl_denied',
          code: 'STORAGE_ACL_DENIED',
          ruleHint: { kind: 'owner', target: 'root', principal: 'account SID', unresolvedSid: false },
          error: 'untrusted owner',
        },
      ],
    };
    await els.get('btn-doctor').listeners.get('click')();
    assert.match(cardAt(3).detail.textContent, /其他本机账户/);

    doctorOverride = {
      ...doctorOverride,
      checks: [
        ...doctorOverride.checks.slice(0, 3),
        {
          id: 'shared_extension_host',
          ok: false,
          status: 'acl_denied',
          code: 'STORAGE_ACL_DENIED',
          ruleHint: { kind: 'allow_rule', ruleSource: 'inherited', target: 'root', principal: 'unresolved SID', rights: 'ReadAndExecute', unresolvedSid: true },
          error: 'unresolved sid',
        },
      ],
    };
    await els.get('btn-doctor').listeners.get('click')();
    assert.match(cardAt(3).detail.textContent, /已删除或离线域账户/);

    // 7F. Async standalone doctor (used by HTTP GET /api/doctor) & missing ACL script fail-closed
    const asyncAclDoc = await runStandaloneDoctorAsync({
      env: testEnv,
      checkStorageAcl: async () => {
        await new Promise((r) => setTimeout(r, 10));
        const err = new Error('exit 1');
        err.stderr = 'Use a private NTFS folder for DSH data. Check inherited Allow rule on root for S-1-5-21-1-2-3-1009 [local group: CodexSandboxUsers] (ReadAndExecute, Synchronize). See README [WCU-ACL].';
        throw err;
      },
    });
    assert.equal(asyncAclDoc.ok, false);
    const asyncAclCheck = asyncAclDoc.checks.find(c => c.id === 'shared_extension_host');
    assert.equal(asyncAclCheck.code, 'STORAGE_ACL_DENIED');
    assert.equal(asyncAclCheck.ruleHint?.principal, 'local group: CodexSandboxUsers');

    if (process.platform === 'win32') {
      const missingScriptBase = path.join(testEnv.LOCALAPPDATA, 'dsh-computer-use-win');
      mkdirSync(missingScriptBase, { recursive: true });
      const missingScriptDoc = await runStandaloneDoctorAsync({
        env: testEnv,
        inspectRootAcl: () => ({ ok: true, reparsePoint: false }),
        aclScriptPath: path.join(scratch, 'does-not-exist-check-extension-storage.ps1'),
      });
      assert.equal(missingScriptDoc.ok, false, 'Missing ACL check script must fail closed (never ok:true)');
      const missingScriptCheck = missingScriptDoc.checks.find(c => c.id === 'shared_extension_host');
      assert.equal(missingScriptCheck.ok, false);
      assert.equal(missingScriptCheck.code, 'STORAGE_ACL_CHECK_FAILED');
      assert.match(missingScriptCheck.error || '', /missing/i);
    }
  } finally {
    srvUi.server.closeAllConnections?.();
    await srvUi.close();
  }
}

// 8. Issue #219 Item 1: Real HTTP POST /api/doctor/reset-storage-acl contract & Standalone Web UI inline confirmation flow
{
  const aclLocalApp = path.join(scratch, 'LocalAppData-acl-reset');
  mkdirSync(aclLocalApp, { recursive: true });
  const aclWebEnv = { ...process.env, LOCALAPPDATA: aclLocalApp, USERPROFILE: scratch, WCU_HARNESS_ID: 'antigravity' };
  const resetInvocations = [];
  let nextResetErr = null;
  const srvAcl = await startSettingsWebServer({
    env: aclWebEnv,
    idleSeconds: 60,
    checkAcl: false,
    resetStorageAcl: async (opts) => {
      resetInvocations.push(opts);
      if (nextResetErr) {
        const err = nextResetErr;
        nextResetErr = null;
        throw err;
      }
      return { ok: true, reset: true };
    },
  });
  try {
    // 8A. Real HTTP contract on POST /api/doctor/reset-storage-acl
    const noTokenRes = await rawHttpRequest({
      port: srvAcl.port,
      method: 'POST',
      reqPath: '/api/doctor/reset-storage-acl',
      headers: { Host: srvAcl.host, Origin: srvAcl.origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
      body: { confirmed: true },
    });
    assert.equal(noTokenRes.status, 401, 'POST /api/doctor/reset-storage-acl without token must return 401');

    const pairRes = await rawHttpRequest({
      port: srvAcl.port,
      method: 'POST',
      reqPath: '/api/pair',
      headers: { Host: srvAcl.host, Origin: srvAcl.origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
      body: { pairCode: srvAcl.pairCode },
    });
    assert.equal(pairRes.status, 200);
    const tok = pairRes.json?.token;
    assert.ok(tok);
    const authHdrs = {
      Host: srvAcl.host,
      Origin: srvAcl.origin,
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json',
      'X-WCU-Token': tok,
    };

    for (const badBody of [{}, { confirmed: false }, { confirmed: 'true' }]) {
      const unconf = await rawHttpRequest({
        port: srvAcl.port,
        method: 'POST',
        reqPath: '/api/doctor/reset-storage-acl',
        headers: authHdrs,
        body: badBody,
      });
      assert.equal(unconf.status, 400, `Missing/non-true confirmed (${JSON.stringify(badBody)}) must return 400`);
      assert.equal(unconf.json?.code, 'CONFIRMATION_REQUIRED');
    }

    for (const extraField of ['root', 'path', 'dir', 'target', 'extra']) {
      const badField = await rawHttpRequest({
        port: srvAcl.port,
        method: 'POST',
        reqPath: '/api/doctor/reset-storage-acl',
        headers: authHdrs,
        body: { confirmed: true, [extraField]: 'C:\\Users\\Victim\\AppData\\Local' },
      });
      assert.equal(badField.status, 400, `Extra field "${extraField}" must return 400`);
      assert.equal(badField.json?.code, 'UNSUPPORTED_FIELD');
    }
    assert.equal(resetInvocations.length, 0, 'Rejected HTTP requests must never invoke resetStorageAcl');

    const okReset = await rawHttpRequest({
      port: srvAcl.port,
      method: 'POST',
      reqPath: '/api/doctor/reset-storage-acl',
      headers: authHdrs,
      body: { confirmed: true },
    });
    assert.equal(okReset.status, 200);
    assert.equal(okReset.json?.ok, true);
    assert.equal(okReset.json?.reset, true);
    assert.equal(okReset.json?.doctor?.ok, true, 'Successful reset must return refreshed doctor report');
    assert.ok(Array.isArray(okReset.json?.doctor?.checks) && okReset.json.doctor.checks.length >= 3);
    assert.equal(resetInvocations.length, 1);
    assert.equal(resetInvocations[0]?.confirmExplicit, true);

    // Timeout error returns 504 WCU_ACL_RESET_TIMEOUT with safe-to-retry bilingual guidance
    const timeoutErr = new Error('Command timed out on C:\\Users\\SecretBob\\AppData\\Local\\dsh-computer-use-win');
    timeoutErr.code = 'ETIMEDOUT';
    timeoutErr.killed = true;
    timeoutErr.signal = 'SIGTERM';
    nextResetErr = timeoutErr;
    const timeoutReset = await rawHttpRequest({
      port: srvAcl.port,
      method: 'POST',
      reqPath: '/api/doctor/reset-storage-acl',
      headers: authHdrs,
      body: { confirmed: true },
    });
    assert.equal(timeoutReset.status, 504);
    assert.equal(timeoutReset.json?.code, 'WCU_ACL_RESET_TIMEOUT');
    assert.match(String(timeoutReset.json?.message || ''), /安全重试/);
    assert.match(String(timeoutReset.json?.messageEn || ''), /safe to retry/i);
    assert.equal(JSON.stringify(timeoutReset.json).includes('SecretBob'), false);

    // Hard-link ELOOP error returns 400 ELOOP mentioning hard link in both locales
    const hardlinkErr = new Error('Hard link is not allowed inside managed subtree [WCU-ACL-HARDLINK-DENIED].');
    hardlinkErr.code = 'ELOOP';
    nextResetErr = hardlinkErr;
    const hardlinkReset = await rawHttpRequest({
      port: srvAcl.port,
      method: 'POST',
      reqPath: '/api/doctor/reset-storage-acl',
      headers: authHdrs,
      body: { confirmed: true },
    });
    assert.equal(hardlinkReset.status, 400);
    assert.equal(hardlinkReset.json?.code, 'ELOOP');
    assert.match(String(hardlinkReset.json?.message || ''), /硬链接/);
    assert.match(String(hardlinkReset.json?.messageEn || ''), /hard link/i);
  } finally {
    srvAcl.server.closeAllConnections?.();
    await srvAcl.close();
  }

  // 8B. Standalone Web UI interactive ACL reset gating:
  //     - Renders reset button ONLY for STORAGE_ACL_DENIED (NOT STORAGE_REPARSE_POINT_DENIED)
  //     - First click opens inline confirmation without sending POST; Cancel closes without POST
  //     - Confirm click sends POST /api/doctor/reset-storage-acl with X-WCU-Token & { confirmed: true },
  //       refreshes doctor list, and updates status bar.
  const uiResetCalls = [];
  const srvAclUi = await startSettingsWebServer({
    env: aclWebEnv,
    idleSeconds: 60,
    checkAcl: false,
    resetStorageAcl: async (opts) => {
      uiResetCalls.push(opts);
      return { ok: true, reset: true };
    },
  });
  try {
    const appJs = await rawHttpRequest({ port: srvAclUi.port, reqPath: '/app.js', headers: { Host: srvAclUi.host } });
    assert.equal(appJs.status, 200);

    const els = new Map();
    const mkEl = (tag = 'div', id = '') => {
      const el = {
        tagName: tag.toUpperCase(),
        id,
        className: '',
        value: '',
        placeholder: '',
        checked: false,
        disabled: false,
        dataset: {},
        attrs: new Map(),
        children: [],
        listeners: new Map(),
        classList: {
          add(cls) { this._set = this._set || new Set(); this._set.add(cls); },
          remove(cls) { this._set = this._set || new Set(); this._set.delete(cls); },
          contains(cls) { return Boolean(this._set?.has(cls)); },
        },
        setAttribute(k, v) { this.attrs.set(k, String(v)); },
        getAttribute(k) { return this.attrs.get(k) ?? null; },
        appendChild(child) {
          this.children.push(child);
          if (child.id) els.set(child.id, child);
          if (this.tagName === 'SELECT' && child.tagName === 'OPTION') {
            if (child.selected || this.children.length === 1) this.value = child.value;
          }
          return child;
        },
        addEventListener(ev, fn) { this.listeners.set(ev, fn); },
        click() { return this.listeners.get('click')?.(); },
      };
      Object.defineProperty(el, 'textContent', {
        get() { return this._tc || ''; },
        set(v) { this._tc = String(v); if (v === '') this.children = []; },
      });
      if (id) els.set(id, el);
      return el;
    };

    const findEl = (node, pred) => {
      if (!node) return null;
      if (pred(node)) return node;
      for (const ch of node.children || []) {
        const hit = findEl(ch, pred);
        if (hit) return hit;
      }
      return null;
    };

    for (const id of [
      'page-title', 'page-subtitle', 'harness-badge', 'version-badge',
      'btn-check-update', 'btn-theme', 'btn-lang', 'btn-shutdown',
      'pair-box', 'pair-heading', 'pair-hint', 'pair-input', 'btn-pair',
      'status-bar', 'settings-root',
      'doctor-title', 'doctor-summary', 'btn-copy-doctor', 'btn-doctor', 'btn-toggle-doctor',
      'doctor-list', 'doctor-raw-wrap', 'doctor-raw-summary', 'doctor-out',
      'sec-caps-title', 'sec-caps-tag', 'sec-caps-grid',
      'browser-lane-title', 'browser-lane-rec', 'browser-lane-note', 'browser-fallback-summary', 'sec-browser-fallback',
      'sec-work-title', 'sec-work-grid',
      'sec-takeover-title', 'sec-takeover-tag', 'sec-takeover-main', 'takeover-more-summary', 'sec-takeover-more',
      'sec-host-extra', 'sec-host-extra-title', 'host-pref-browser', 'host-pref-work', 'host-pref-extra',
      'sec-recovery-title', 'recovery-hint', 'resume-pid', 'btn-resume-pid', 'btn-resume-all',
      'save-bar', 'dirty-summary', 'dirty-restart-pill', 'btn-reset', 'btn-save',
    ]) mkEl('div', id);

    const baseChecks = [
      { id: 'node_runtime', ok: true, version: '24.15.0', required: '>=22' },
      { id: 'native_helpers', ok: true, presentCount: 4, expectedCount: 4 },
      { id: 'standalone_settings', ok: true, exists: true, version: 1 },
    ];
    let doctorOverride = {
      ok: false,
      packageVersion: '0.7.1',
      platform: 'win32',
      harnessNamespace: 'antigravity',
      checks: [
        ...baseChecks,
        {
          id: 'shared_extension_host',
          ok: false,
          status: 'reparse_denied',
          code: 'STORAGE_REPARSE_POINT_DENIED',
          ruleHint: { kind: 'reparse_point', target: 'root' },
          error: 'reparse point',
        },
      ],
    };
    const resetPostLog = [];
    const sandbox = {
      location: { hash: `#pair=${srvAclUi.pairCode}` },
      history: { replaceState() {} },
      document: {
        title: 'Computer Use Win — 设置',
        documentElement: {
          lang: 'zh-CN',
          setAttribute() {},
          removeAttribute() {},
        },
        getElementById: id => els.get(id) || null,
        createElement: tag => mkEl(tag),
        createElementNS: (_ns, tag) => mkEl(tag),
      },
      fetch: async (url, opts = {}) => {
        if (url === '/api/doctor/reset-storage-acl') {
          resetPostLog.push({ method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body });
        }
        if (url === '/api/doctor' && doctorOverride) {
          return { ok: true, status: 200, json: async () => doctorOverride };
        }
        const res = await rawHttpRequest({
          port: srvAclUi.port,
          method: opts.method || 'GET',
          reqPath: url,
          headers: { Host: srvAclUi.host, Origin: srvAclUi.origin, 'Sec-Fetch-Site': 'same-origin', ...(opts.headers || {}) },
          body: opts.body,
        });
        return { ok: res.status >= 200 && res.status < 300, status: res.status, json: async () => res.json };
      },
      console,
    };

    vm.runInNewContext(appJs.text, sandbox);
    await new Promise(r => setTimeout(r, 150));

    // STORAGE_REPARSE_POINT_DENIED must NOT render reset button
    const doctorList = els.get('doctor-list');
    assert.equal(findEl(doctorList, el => el.dataset.wcuAclReset === 'true'), null, 'STORAGE_REPARSE_POINT_DENIED must not render reset button');

    // Switch to STORAGE_ACL_DENIED -> reset button renders
    doctorOverride = {
      ok: false,
      packageVersion: '0.7.1',
      platform: 'win32',
      harnessNamespace: 'antigravity',
      checks: [
        ...baseChecks,
        {
          id: 'shared_extension_host',
          ok: false,
          status: 'acl_denied',
          code: 'STORAGE_ACL_DENIED',
          ruleHint: {
            kind: 'allow_rule',
            ruleSource: 'inherited',
            target: 'root',
            principal: 'local group: CodexSandboxUsers',
            rights: 'ReadAndExecute, Synchronize',
            unresolvedSid: false,
          },
          error: 'acl denied',
        },
      ],
    };
    await els.get('btn-doctor').listeners.get('click')();
    const resetBtn = findEl(doctorList, el => el.dataset.wcuAclReset === 'true');
    assert.ok(resetBtn, 'STORAGE_ACL_DENIED must render reset button');
    assert.equal(resetBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(findEl(doctorList, el => el.dataset.wcuAclConfirmBox === 'true'), null, 'Confirm box must stay closed before first click');

    // First click opens inline confirmation WITHOUT sending POST
    resetBtn.click();
    assert.equal(resetPostLog.length, 0, 'First click on reset button must NOT send POST');
    assert.equal(uiResetCalls.length, 0);
    const confirmBox = findEl(doctorList, el => el.dataset.wcuAclConfirmBox === 'true');
    assert.ok(confirmBox, 'First click on reset button must expand inline confirmation box');
    const confirmPrompt = findEl(confirmBox, el => el.className === 'wcu-doctor-confirm-text');
    assert.ok(confirmPrompt && /SYSTEM/.test(confirmPrompt.textContent) && /管理员/.test(confirmPrompt.textContent) && /无法再读取该目录/.test(confirmPrompt.textContent), 'Standalone ACL reset confirmation must disclose retained principals (user, SYSTEM, Administrators) and sandbox side effect');
    const cancelBtn = findEl(confirmBox, el => el.dataset.wcuAclCancelBtn === 'true');
    assert.ok(cancelBtn, 'Inline confirmation box must render cancel button');

    // Cancel closes confirmation WITHOUT sending POST
    cancelBtn.click();
    assert.equal(findEl(doctorList, el => el.dataset.wcuAclConfirmBox === 'true'), null, 'Cancel must close inline confirmation box');
    assert.equal(resetPostLog.length, 0, 'Cancel must NOT send POST');

    // Re-open and click Confirm -> sends authenticated POST with { confirmed: true }, refreshes doctor list & status bar
    findEl(doctorList, el => el.dataset.wcuAclReset === 'true').click();
    assert.equal(resetPostLog.length, 0);
    const confirmBtn = findEl(doctorList, el => el.dataset.wcuAclConfirmBtn === 'true');
    assert.ok(confirmBtn, 'Inline confirmation box must render confirm button');
    confirmBtn.click();
    await new Promise(r => setTimeout(r, 150));

    assert.equal(resetPostLog.length, 1, 'Clicking confirm must send exactly one POST /api/doctor/reset-storage-acl');
    assert.equal(resetPostLog[0].method, 'POST');
    assert.ok(typeof resetPostLog[0].headers['X-WCU-Token'] === 'string' && resetPostLog[0].headers['X-WCU-Token'].length >= 64, 'POST must include X-WCU-Token');
    assert.deepEqual(JSON.parse(resetPostLog[0].body), { confirmed: true });
    assert.equal(uiResetCalls.length, 1, 'Server must invoke injected resetStorageAcl once');
    assert.equal(findEl(doctorList, el => el.dataset.wcuAclReset === 'true'), null, 'Refreshed healthy doctor list must remove reset button');
    assert.equal(findEl(doctorList, el => el.dataset.wcuAclConfirmBox === 'true'), null, 'Refreshed healthy doctor list must close confirm box');
    assert.equal(els.get('status-bar').textContent, '已收紧 CUWin 数据目录权限并重新检查。');
  } finally {
    srvAclUi.server.closeAllConnections?.();
    await srvAclUi.close();
  }

  // 8C. Issue #219 red-team P1-1:
  //     - Legitimate migrated %USERPROFILE%\.dsh -> <migrated> junction must NOT false-positive
  //       as STORAGE_REPARSE_POINT_DENIED in runStandaloneDoctorAsync / runStandaloneDoctor.
  //     - Leaf .dsh\dsh-computer-use-win itself being a junction MUST be blocked as
  //       STORAGE_REPARSE_POINT_DENIED with ruleHint { kind: 'reparse_point', target: 'root' }.
  if (process.platform === 'win32') {
    const { writeFileSync } = await import('node:fs');
    const migratedBase = path.join(scratch, 'migrated-dsh-junction-case');
    const migratedHome = path.join(migratedBase, 'user-profile');
    const migratedTarget = path.join(migratedBase, 'd-drive-dsh-data');
    const migratedExtRoot = path.join(migratedTarget, 'dsh-computer-use-win');
    const migratedHostDir = path.join(migratedExtRoot, 'browser-host');
    const migratedEmptyLocal = path.join(migratedBase, 'empty-local');
    mkdirSync(migratedHome, { recursive: true });
    mkdirSync(migratedHostDir, { recursive: true });
    mkdirSync(migratedEmptyLocal, { recursive: true });
    makePrivateTemp(migratedTarget);
    writeFileSync(path.join(migratedHostDir, 'host-config.json'), '{}\n', 'utf8');
    symlinkSync(migratedTarget, path.join(migratedHome, '.dsh'), 'junction');

    const migratedEnv = {
      ...process.env,
      USERPROFILE: migratedHome,
      LOCALAPPDATA: migratedEmptyLocal,
      WCU_HARNESS_ID: 'antigravity',
    };
    delete migratedEnv.DSH_HOME;

    const migratedAsyncDoc = await runStandaloneDoctorAsync({ env: migratedEnv });
    const migratedAsyncExt = migratedAsyncDoc.checks.find(c => c.id === 'shared_extension_host');
    assert.notEqual(
      migratedAsyncExt?.code,
      'STORAGE_REPARSE_POINT_DENIED',
      'Legitimate %USERPROFILE%\\.dsh -> <migrated> junction must not false-positive as STORAGE_REPARSE_POINT_DENIED',
    );
    assert.equal(migratedAsyncExt?.ok, true, `Expected healthy migrated extension host, got: ${JSON.stringify(migratedAsyncExt)}`);
    assert.equal(migratedAsyncExt?.status, 'present');

    const migratedSyncDoc = runStandaloneDoctor({ env: migratedEnv });
    const migratedSyncExt = migratedSyncDoc.checks.find(c => c.id === 'shared_extension_host');
    assert.notEqual(migratedSyncExt?.code, 'STORAGE_REPARSE_POINT_DENIED');
    assert.equal(migratedSyncExt?.ok, true);

    const leafJuncBase = path.join(scratch, 'leaf-dsh-junction-case');
    const leafJuncHome = path.join(leafJuncBase, 'user-profile');
    const leafJuncDshDir = path.join(leafJuncHome, '.dsh');
    const leafJuncTarget = path.join(leafJuncBase, 'leaf-target');
    const leafJuncEmptyLocal = path.join(leafJuncBase, 'empty-local');
    mkdirSync(leafJuncDshDir, { recursive: true });
    mkdirSync(leafJuncTarget, { recursive: true });
    mkdirSync(leafJuncEmptyLocal, { recursive: true });
    makePrivateTemp(leafJuncDshDir);
    makePrivateTemp(leafJuncTarget);
    symlinkSync(leafJuncTarget, path.join(leafJuncDshDir, 'dsh-computer-use-win'), 'junction');

    const leafJuncEnv = {
      ...process.env,
      USERPROFILE: leafJuncHome,
      LOCALAPPDATA: leafJuncEmptyLocal,
      WCU_HARNESS_ID: 'antigravity',
    };
    delete leafJuncEnv.DSH_HOME;

    for (const leafDoc of [
      await runStandaloneDoctorAsync({ env: leafJuncEnv }),
      runStandaloneDoctor({ env: leafJuncEnv }),
    ]) {
      assert.equal(leafDoc.ok, false, 'Leaf .dsh\\dsh-computer-use-win junction must fail standalone doctor');
      const leafExt = leafDoc.checks.find(c => c.id === 'shared_extension_host');
      assert.equal(leafExt?.ok, false);
      assert.equal(leafExt?.code, 'STORAGE_REPARSE_POINT_DENIED');
      assert.deepEqual(leafExt?.ruleHint, { kind: 'reparse_point', target: 'root' });
    }
  }
}

// ============================================================================
// 9. Standalone Web UI recovery, DOM normalization sync, numeric validation,
//    and owner-mismatch ACL button suppression
// ============================================================================
{
  const sha256Hex = buf => createHash('sha256').update(buf).digest('hex');

  const pairServer = async srv => {
    const pairRes = await rawHttpRequest({
      port: srv.port,
      method: 'POST',
      reqPath: '/api/pair',
      headers: { Host: srv.host, Origin: srv.origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
      body: { pairCode: srv.pairCode },
    });
    assert.equal(pairRes.status, 200);
    const token = pairRes.json?.token;
    assert.ok(token);
    return {
      token,
      getHeaders: { Host: srv.host, 'X-WCU-Token': token },
      postHeaders: {
        Host: srv.host,
        Origin: srv.origin,
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
        'X-WCU-Token': token,
      },
    };
  };

  // 9A. Confirmed corrupt settings.json -> GET exposes STANDALONE_SETTINGS_CORRUPT + hash,
  //     POST /api/settings/recover enforces auth/origin/confirmed/allowlist/concurrency,
  //     preserves exact corrupt bytes in unique sibling backup, and writes clean defaults.
  {
    const recLocal = path.join(scratch, 'LocalAppData-corrupt-recover');
    mkdirSync(recLocal, { recursive: true });
    const recEnv = { ...process.env, LOCALAPPDATA: recLocal, USERPROFILE: scratch, WCU_HARNESS_ID: 'antigravity' };
    const recFile = standaloneSettingsPath(recEnv);
    const recDir = path.dirname(recFile);
    mkdirSync(recDir, { recursive: true });
    const corruptBytes1 = Buffer.from('{"schemaVersion":1,"settings":{"broken":', 'utf8');
    const corruptBytes2 = Buffer.from('not-json-at-all-second-edit', 'utf8');
    writeFileSync(recFile, corruptBytes1);

    const srvRec = await startSettingsWebServer({ env: recEnv, idleSeconds: 60, checkAcl: false });
    try {
      const noAuth = await rawHttpRequest({
        port: srvRec.port,
        method: 'POST',
        reqPath: '/api/settings/recover',
        headers: { Host: srvRec.host, Origin: srvRec.origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
        body: { confirmed: true },
      });
      assert.equal(noAuth.status, 401, 'POST /api/settings/recover without token must return 401');

      const { getHeaders, postHeaders } = await pairServer(srvRec);

      const badOrigin = await rawHttpRequest({
        port: srvRec.port,
        method: 'POST',
        reqPath: '/api/settings/recover',
        headers: { ...postHeaders, Origin: 'http://evil.example' },
        body: { confirmed: true },
      });
      assert.equal(badOrigin.status, 403);
      assert.equal(badOrigin.json?.error, 'FORBIDDEN_ORIGIN');

      const stateRes = await rawHttpRequest({ port: srvRec.port, reqPath: '/api/state', headers: getHeaders });
      assert.equal(stateRes.status, 422);
      assert.equal(stateRes.json?.ok, false);
      assert.equal(stateRes.json?.code, 'STANDALONE_SETTINGS_CORRUPT');
      assert.equal(stateRes.json?.corrupt, true);
      assert.equal(stateRes.json?.recoverable, true);
      assert.equal(stateRes.json?.corruptHash, sha256Hex(corruptBytes1));

      for (const badBody of [{}, { confirmed: false }, { confirmed: 'true' }]) {
        const unconf = await rawHttpRequest({
          port: srvRec.port,
          method: 'POST',
          reqPath: '/api/settings/recover',
          headers: postHeaders,
          body: badBody,
        });
        assert.equal(unconf.status, 400, `Missing/non-true confirmed (${JSON.stringify(badBody)}) must return 400`);
        assert.equal(unconf.json?.code, 'CONFIRMATION_REQUIRED');
      }

      const extraField = await rawHttpRequest({
        port: srvRec.port,
        method: 'POST',
        reqPath: '/api/settings/recover',
        headers: postHeaders,
        body: { confirmed: true, path: 'C:\\Windows\\System32' },
      });
      assert.equal(extraField.status, 400);
      assert.equal(extraField.json?.code, 'UNSUPPORTED_FIELD');

      for (const badHashBody of [
        { confirmed: true },
        { confirmed: true, expectedCorruptHash: '' },
        { confirmed: true, expectedCorruptHash: 'not-a-valid-sha256' },
      ]) {
        const badHash = await rawHttpRequest({
          port: srvRec.port,
          method: 'POST',
          reqPath: '/api/settings/recover',
          headers: postHeaders,
          body: badHashBody,
        });
        assert.equal(badHash.status, 400, `Missing/invalid expectedCorruptHash (${JSON.stringify(badHashBody)}) must return 400`);
        assert.equal(badHash.json?.code, 'INVALID_EXPECTED_CORRUPT_HASH');
      }

      // Concurrent edit to DIFFERENT corrupt bytes while holding stale corruptHash -> 409, no backup, no overwrite
      writeFileSync(recFile, corruptBytes2);
      const staleHashRes = await rawHttpRequest({
        port: srvRec.port,
        method: 'POST',
        reqPath: '/api/settings/recover',
        headers: postHeaders,
        body: { confirmed: true, expectedCorruptHash: sha256Hex(corruptBytes1) },
      });
      assert.equal(staleHashRes.status, 409);
      assert.equal(staleHashRes.json?.code, 'STANDALONE_SETTINGS_CONCURRENT_MODIFICATION');
      assert.deepEqual(readFileSync(recFile), corruptBytes2, 'Stale corruptHash must not overwrite newer disk content');
      assert.deepEqual(readdirSync(recDir).filter(f => f.startsWith('settings.corrupt-')), [], 'Rejected recovery must not create backups');

      // Confirmed recovery with matching hash succeeds, creates sibling backup with exact bytes, writes clean defaults
      const okRec = await rawHttpRequest({
        port: srvRec.port,
        method: 'POST',
        reqPath: '/api/settings/recover',
        headers: postHeaders,
        body: { confirmed: true, expectedCorruptHash: sha256Hex(corruptBytes2) },
      });
      assert.equal(okRec.status, 200);
      assert.equal(okRec.json?.ok, true);
      assert.equal(okRec.json?.recovered, true);
      assert.equal(Number.isSafeInteger(okRec.json?.version) && okRec.json.version > 1, true, 'Recovered version must jump past low pre-corruption versions (> 1)');
      assert.deepEqual(okRec.json?.settings, {});
      assert.equal(okRec.json?.restartRequired, true);
      assert.match(String(okRec.json?.backupFile || ''), /^settings\.corrupt-[A-Za-z0-9_-]+\.json$/);
      assert.equal(String(okRec.json?.backupFile).includes('\\') || String(okRec.json?.backupFile).includes('/'), false, 'backupFile must be basename-only');

      const backupPath1 = path.join(recDir, okRec.json.backupFile);
      assert.equal(existsSync(backupPath1), true, 'Sibling backup file must exist on disk');
      assert.deepEqual(readFileSync(backupPath1), corruptBytes2, 'Backup file must preserve exact original corrupt bytes');

      const afterState = await rawHttpRequest({ port: srvRec.port, reqPath: '/api/state', headers: getHeaders });
      assert.equal(afterState.status, 200);
      assert.equal(afterState.json?.version, okRec.json.version);
      assert.deepEqual(afterState.json?.settings, {});

      // Stale tab carrying pre-corruption expectedVersion: 1 MUST be rejected with 409 conflict!
      const staleSaveAfterRec = await rawHttpRequest({
        port: srvRec.port,
        method: 'POST',
        reqPath: '/api/settings',
        headers: postHeaders,
        body: { expectedVersion: 1, patch: { indicatorEnabled: false } },
      });
      assert.equal(staleSaveAfterRec.status, 409, 'Stale expectedVersion: 1 after recovery must fail with 409 conflict');
      assert.equal(staleSaveAfterRec.json?.code, 'STANDALONE_SETTINGS_VERSION_CONFLICT');
      assert.equal(staleSaveAfterRec.json?.currentVersion, okRec.json.version);

      // Fresh save using the recovered version succeeds and increments monotonically (+1)
      const freshSaveAfterRec = await rawHttpRequest({
        port: srvRec.port,
        method: 'POST',
        reqPath: '/api/settings',
        headers: postHeaders,
        body: { expectedVersion: okRec.json.version, patch: { indicatorEnabled: false } },
      });
      assert.equal(freshSaveAfterRec.status, 200);
      assert.equal(freshSaveAfterRec.json?.version, okRec.json.version + 1);

      // Non-UTF-8 raw binary bytes preserved bit-for-bit & existing backups never clobbered
      const rawNonUtf8 = Buffer.from([0xff, 0xfe, 0x00, 0x7b, 0x80]);
      writeFileSync(recFile, rawNonUtf8);
      const binRec = await recoverCorruptStandaloneSettings({ env: recEnv, filePath: recFile, checkAcl: false });
      assert.equal(binRec.version > okRec.json.version, true, 'Subsequent recovery version must be strictly monotonic');
      assert.notEqual(binRec.backupFile, okRec.json.backupFile, 'Second backup must use a distinct filename');
      assert.deepEqual(readFileSync(backupPath1), corruptBytes2, 'Earlier backup must never be clobbered');
      assert.deepEqual(readFileSync(path.join(recDir, binRec.backupFile)), rawNonUtf8, 'Binary/invalid-UTF-8 bytes must be preserved bit-for-bit');

      // Non-object JSON (e.g. "null" and "[1,2]") is confirmed STANDALONE_SETTINGS_CORRUPT and recoverable
      const arrayBytes = Buffer.from('[1, 2, 3]', 'utf8');
      writeFileSync(recFile, arrayBytes);
      const stArr = await rawHttpRequest({ port: srvRec.port, reqPath: '/api/state', headers: getHeaders });
      assert.equal(stArr.status, 422);
      assert.equal(stArr.json?.code, 'STANDALONE_SETTINGS_CORRUPT');
      assert.equal(stArr.json?.corrupt, true);
      assert.equal(stArr.json?.recoverable, true);
      assert.equal(stArr.json?.corruptHash, sha256Hex(arrayBytes));
      const arrRec = await rawHttpRequest({
        port: srvRec.port,
        method: 'POST',
        reqPath: '/api/settings/recover',
        headers: postHeaders,
        body: { confirmed: true, expectedCorruptHash: stArr.json.corruptHash },
      });
      assert.equal(arrRec.status, 200);
      assert.equal(arrRec.json?.version > binRec.version, true);
      assert.deepEqual(readFileSync(path.join(recDir, arrRec.json.backupFile)), arrayBytes);
    } finally {
      srvRec.server.closeAllConnections?.();
      await srvRec.close();
    }
  }

  // 9B. Concurrently repaired or deleted settings.json -> 409 STANDALONE_SETTINGS_ALREADY_VALID, zero overwrite
  {
    const repLocal = path.join(scratch, 'LocalAppData-corrupt-repaired');
    mkdirSync(repLocal, { recursive: true });
    const repEnv = { ...process.env, LOCALAPPDATA: repLocal, USERPROFILE: scratch, WCU_HARNESS_ID: 'antigravity' };
    const repFile = standaloneSettingsPath(repEnv);
    const repDir = path.dirname(repFile);
    mkdirSync(repDir, { recursive: true });
    const initialCorrupt = Buffer.from('{corrupt', 'utf8');
    writeFileSync(repFile, initialCorrupt);

    const srvRep = await startSettingsWebServer({ env: repEnv, idleSeconds: 60, checkAcl: false });
    try {
      const { getHeaders, postHeaders } = await pairServer(srvRep);
      const stCorrupt = await rawHttpRequest({ port: srvRep.port, reqPath: '/api/state', headers: getHeaders });
      assert.equal(stCorrupt.status, 422);
      assert.equal(stCorrupt.json?.code, 'STANDALONE_SETTINGS_CORRUPT');

      // Another process repairs settings.json into valid JSON before POST /api/settings/recover
      const validPayload = JSON.stringify({
        schemaVersion: 1,
        version: 7,
        updatedAt: '2026-12-22T00:00:00.000Z',
        settings: { toolPreset: 'lite', progressOverlayOpacity: 77 },
      }, null, 2) + '\n';
      writeFileSync(repFile, validPayload, 'utf8');

      const conflictRes = await rawHttpRequest({
        port: srvRep.port,
        method: 'POST',
        reqPath: '/api/settings/recover',
        headers: postHeaders,
        body: { confirmed: true, expectedCorruptHash: stCorrupt.json.corruptHash },
      });
      assert.equal(conflictRes.status, 409, 'Concurrently repaired settings.json must return 409');
      assert.equal(conflictRes.json?.code, 'STANDALONE_SETTINGS_ALREADY_VALID');
      assert.equal(readFileSync(repFile, 'utf8'), validPayload, 'Concurrently repaired valid settings.json must NEVER be overwritten');
      assert.deepEqual(readdirSync(repDir).filter(f => f.startsWith('settings.corrupt-')), [], 'Valid file must not spawn backup');

      // Deleted settings.json -> 409 STANDALONE_SETTINGS_ALREADY_VALID, does not recreate file
      rmSync(repFile, { force: true });
      const deletedRes = await rawHttpRequest({
        port: srvRep.port,
        method: 'POST',
        reqPath: '/api/settings/recover',
        headers: postHeaders,
        body: { confirmed: true, expectedCorruptHash: stCorrupt.json.corruptHash },
      });
      assert.equal(deletedRes.status, 409);
      assert.equal(deletedRes.json?.code, 'STANDALONE_SETTINGS_ALREADY_VALID');
      assert.equal(existsSync(repFile), false, 'Recovery on deleted settings.json must not recreate file');
    } finally {
      srvRep.server.closeAllConnections?.();
      await srvRep.close();
    }
  }

  // 9C. Permission-denied / unreadable / non-file / oversized -> NEVER STANDALONE_SETTINGS_CORRUPT,
  //     and recovery refuses without overwriting.
  {
    const unreadLocal = path.join(scratch, 'LocalAppData-unreadable');
    mkdirSync(unreadLocal, { recursive: true });
    const unreadEnv = { ...process.env, LOCALAPPDATA: unreadLocal, USERPROFILE: scratch, WCU_HARNESS_ID: 'antigravity' };
    const unreadFile = standaloneSettingsPath(unreadEnv);
    const unreadDir = path.dirname(unreadFile);
    mkdirSync(unreadDir, { recursive: true });

    // (1) Real NTFS Deny ReadData permission error on Windows
    if (process.platform === 'win32') {
      const protectedBytes = Buffer.from(JSON.stringify({
        schemaVersion: 1,
        version: 3,
        settings: { toolPreset: 'lazy' },
      }), 'utf8');
      writeFileSync(unreadFile, protectedBytes);
      const psExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const setDenyRead = file => {
        execFileSync(psExe, [
          '-NoProfile', '-NonInteractive', '-Command',
          '$ErrorActionPreference="Stop"; $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User; $acl=[Security.AccessControl.FileSecurity]::new(); $acl.SetAccessRuleProtection($true,$false); $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,"FullControl","Allow")); $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,"ReadData","Deny")); [IO.File]::SetAccessControl($env:WCU_TEST_F,$acl)',
        ], { windowsHide: true, env: { ...process.env, WCU_TEST_F: file } });
      };
      const restoreFullControl = file => {
        execFileSync(psExe, [
          '-NoProfile', '-NonInteractive', '-Command',
          '$ErrorActionPreference="Stop"; $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User; $acl=[Security.AccessControl.FileSecurity]::new(); $acl.SetAccessRuleProtection($true,$false); $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,"FullControl","Allow")); [IO.File]::SetAccessControl($env:WCU_TEST_F,$acl)',
        ], { windowsHide: true, env: { ...process.env, WCU_TEST_F: file } });
      };
      const srvPerm = await startSettingsWebServer({ env: unreadEnv, idleSeconds: 60, checkAcl: false });
      try {
        setDenyRead(unreadFile);
        assert.throws(
          () => readStandaloneSettingsRecord(unreadFile),
          err => err.code === 'STANDALONE_SETTINGS_UNREADABLE',
          'Permission-denied settings.json must throw STANDALONE_SETTINGS_UNREADABLE, never STANDALONE_SETTINGS_CORRUPT',
        );
        await assert.rejects(
          () => resetStandaloneSettings({ filePath: unreadFile, checkAcl: false }),
          err => err.code === 'STANDALONE_SETTINGS_UNREADABLE',
          'resetStandaloneSettings must never swallow permission-denied errors',
        );
        const { getHeaders, postHeaders } = await pairServer(srvPerm);
        const stPerm = await rawHttpRequest({ port: srvPerm.port, reqPath: '/api/state', headers: getHeaders });
        assert.equal(stPerm.status, 403);
        assert.equal(stPerm.json?.code, 'STANDALONE_SETTINGS_UNREADABLE');
        assert.equal(stPerm.json?.corrupt, false);
        assert.equal(stPerm.json?.recoverable, false);
        assert.equal(stPerm.json?.corruptHash, undefined);

        const recPerm = await rawHttpRequest({
          port: srvPerm.port,
          method: 'POST',
          reqPath: '/api/settings/recover',
          headers: postHeaders,
          body: { confirmed: true, expectedCorruptHash: 'a'.repeat(64) },
        });
        assert.equal(recPerm.status, 403);
        assert.equal(recPerm.json?.code, 'STANDALONE_SETTINGS_UNREADABLE');
        assert.equal(recPerm.json?.recovered, false);
      } finally {
        restoreFullControl(unreadFile);
        srvPerm.server.closeAllConnections?.();
        await srvPerm.close();
      }
      assert.deepEqual(readFileSync(unreadFile), protectedBytes, 'Unreadable settings.json must remain byte-for-byte untouched');
      assert.deepEqual(readdirSync(unreadDir).filter(f => f.startsWith('settings.corrupt-')), []);
      rmSync(unreadFile, { force: true });
    }

    // (2) Directory at settings.json path (EISDIR / non-regular file) -> STANDALONE_SETTINGS_UNSAFE_PATH
    mkdirSync(unreadFile, { recursive: true });
    const srvDirTarget = await startSettingsWebServer({ env: unreadEnv, idleSeconds: 60, checkAcl: false });
    try {
      const { getHeaders, postHeaders } = await pairServer(srvDirTarget);
      const stDir = await rawHttpRequest({ port: srvDirTarget.port, reqPath: '/api/state', headers: getHeaders });
      assert.equal(stDir.status, 403);
      assert.equal(stDir.json?.code, 'STANDALONE_SETTINGS_UNSAFE_PATH');
      assert.equal(stDir.json?.corrupt, false);
      assert.equal(stDir.json?.recoverable, false);
      const recDirRes = await rawHttpRequest({
        port: srvDirTarget.port,
        method: 'POST',
        reqPath: '/api/settings/recover',
        headers: postHeaders,
        body: { confirmed: true, expectedCorruptHash: 'b'.repeat(64) },
      });
      assert.equal(recDirRes.status, 403);
      assert.equal(recDirRes.json?.code, 'STANDALONE_SETTINGS_UNSAFE_PATH');
    } finally {
      srvDirTarget.server.closeAllConnections?.();
      await srvDirTarget.close();
      rmSync(unreadFile, { recursive: true, force: true });
    }

    // (3) Oversized settings.json (> 64 KiB) -> STANDALONE_SETTINGS_TOO_LARGE, never corrupt, recovery refuses
    const hugeBuf = Buffer.alloc(70 * 1024, 0x20);
    writeFileSync(unreadFile, hugeBuf);
    const srvHuge = await startSettingsWebServer({ env: unreadEnv, idleSeconds: 60, checkAcl: false });
    try {
      const { getHeaders, postHeaders } = await pairServer(srvHuge);
      const stHuge = await rawHttpRequest({ port: srvHuge.port, reqPath: '/api/state', headers: getHeaders });
      assert.equal(stHuge.status, 422);
      assert.equal(stHuge.json?.code, 'STANDALONE_SETTINGS_TOO_LARGE');
      assert.equal(stHuge.json?.corrupt, false);
      assert.equal(stHuge.json?.recoverable, false);
      const recHuge = await rawHttpRequest({
        port: srvHuge.port,
        method: 'POST',
        reqPath: '/api/settings/recover',
        headers: postHeaders,
        body: { confirmed: true, expectedCorruptHash: 'c'.repeat(64) },
      });
      assert.equal(recHuge.status, 422);
      assert.equal(recHuge.json?.code, 'STANDALONE_SETTINGS_TOO_LARGE');
      assert.equal(readFileSync(unreadFile).length, hugeBuf.length, 'Oversized file must remain untouched');
    } finally {
      srvHuge.server.closeAllConnections?.();
      await srvHuge.close();
    }

    // (4) Junction on ancestor directory -> INVALID_WCU_DATA_DIR, never corrupt, recovery refuses without overwriting target
    if (process.platform === 'win32') {
      const juncTargetDir = path.join(scratch, 'recover-junc-target');
      const juncLinkDir = path.join(scratch, 'recover-junc-link');
      mkdirSync(juncTargetDir, { recursive: true });
      const juncTargetFile = path.join(juncTargetDir, 'settings.json');
      writeFileSync(juncTargetFile, '{corrupt', 'utf8');
      symlinkSync(juncTargetDir, juncLinkDir, 'junction');
      await assert.rejects(
        () => recoverCorruptStandaloneSettings({ filePath: path.join(juncLinkDir, 'settings.json'), checkAcl: false }),
        err => err.code === 'INVALID_WCU_DATA_DIR' || err.code === 'STANDALONE_SETTINGS_UNSAFE_PATH',
        'Junction ancestor must be rejected by recoverCorruptStandaloneSettings without touching target',
      );
      assert.equal(readFileSync(juncTargetFile, 'utf8'), '{corrupt', 'Junction target file must stay untouched');
      assert.deepEqual(readdirSync(juncTargetDir).filter(f => f.startsWith('settings.corrupt-')), []);
    }
  }

  // 9D. Web UI VM contract tests for ALL 4 fixes:
  //     (1) Recovery UI shown ONLY for confirmed STANDALONE_SETTINGS_CORRUPT (2-step confirm, never on unreadable errors)
  //     (2) Normalized res.effective written back to form DOM on save (zero false dirty state)
  //     (3) Empty / non-integer / out-of-range numeric input blocked with bilingual inline validation
  //     (4) reset_storage_acl button hidden when ruleHint?.kind === 'owner' (manual icacls guidance preserved)
  {
    // Pairing and recovery run in fire-and-forget listeners. Their final status follows
    // the settings response and any follow-up doctor request, including a 409 reload.
    const waitForStatusChange = async (els, start) => {
      const bar = els.get('status-bar');
      const before = bar.textContent;
      start();
      const deadline = performance.now() + 5000;
      while (bar.textContent === before) {
        assert.ok(performance.now() < deadline, 'Settings UI did not report a result');
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    };
    const buildRichUiHarness = async (srv, { doctorOverrideRef, interceptFetch } = {}) => {
      const shellRes = await rawHttpRequest({ port: srv.port, reqPath: '/', headers: { Host: srv.host } });
      assert.equal(shellRes.status, 200);
      const appJs = await rawHttpRequest({ port: srv.port, reqPath: '/app.js', headers: { Host: srv.host } });
      assert.equal(appJs.status, 200);

      const els = new Map();
      const mkEl = (tag = 'div', id = '') => {
        const el = {
          tagName: tag.toUpperCase(),
          id,
          className: '',
          value: '',
          placeholder: '',
          checked: false,
          disabled: false,
          focused: false,
          dataset: {},
          attrs: new Map(),
          children: [],
          listeners: new Map(),
          classList: {
            add(cls) { this._set = this._set || new Set(); this._set.add(cls); },
            remove(cls) { this._set = this._set || new Set(); this._set.delete(cls); },
            contains(cls) { return Boolean(this._set?.has(cls)); },
          },
          setAttribute(k, v) { this.attrs.set(k, String(v)); },
          getAttribute(k) { return this.attrs.get(k) ?? null; },
          removeAttribute(k) { this.attrs.delete(k); },
          focus() { this.focused = true; },
          appendChild(child) {
            this.children.push(child);
            if (child.id) els.set(child.id, child);
            if (this.tagName === 'SELECT' && child.tagName === 'OPTION') {
              if (child.selected || this.children.length === 1) this.value = child.value;
            }
            return child;
          },
          addEventListener(ev, fn) {
            const list = this.listeners.get(ev) || [];
            list.push(fn);
            this.listeners.set(ev, list);
          },
          dispatch(ev) {
            const list = this.listeners.get(ev) || [];
            let last;
            for (const fn of list) last = fn({ target: this });
            return last;
          },
          click() { return this.dispatch('click'); },
        };
        Object.defineProperty(el, 'textContent', {
          get() { return this._tc || ''; },
          set(v) { this._tc = String(v); if (v === '') this.children = []; },
        });
        if (id) els.set(id, el);
        return el;
      };

      for (const id of [
        'page-title', 'page-subtitle', 'harness-badge', 'version-badge',
        'btn-check-update', 'btn-theme', 'btn-lang', 'btn-shutdown',
        'pair-box', 'pair-heading', 'pair-hint', 'pair-input', 'btn-pair',
        'status-bar', 'settings-root',
        'corrupt-recovery-box', 'corrupt-recovery-title', 'corrupt-recovery-desc',
        'corrupt-recovery-actions', 'btn-corrupt-recover', 'btn-corrupt-reload',
        'corrupt-confirm-box', 'corrupt-confirm-text', 'btn-corrupt-confirm', 'btn-corrupt-cancel',
        'doctor-title', 'doctor-summary', 'btn-copy-doctor', 'btn-doctor', 'btn-toggle-doctor',
        'doctor-list', 'doctor-raw-wrap', 'doctor-raw-summary', 'doctor-out',
        'sec-caps-title', 'sec-caps-tag', 'sec-caps-grid',
        'browser-lane-title', 'browser-lane-rec', 'browser-lane-note', 'browser-fallback-summary', 'sec-browser-fallback',
        'sec-work-title', 'sec-work-grid',
        'sec-takeover-title', 'sec-takeover-tag', 'sec-takeover-main', 'takeover-more-summary', 'sec-takeover-more',
        'sec-host-extra', 'sec-host-extra-title', 'host-pref-browser', 'host-pref-work', 'host-pref-extra',
        'sec-recovery-title', 'recovery-hint', 'resume-pid', 'btn-resume-pid', 'btn-resume-all',
        'save-bar', 'dirty-summary', 'dirty-restart-pill', 'btn-reset', 'btn-save',
      ]) mkEl('div', id);

      for (const hid of ['pair-box', 'status-bar', 'corrupt-recovery-box', 'corrupt-confirm-box', 'settings-root']) {
        els.get(hid).classList.add('hidden');
      }

      const fetchLog = [];
      const sandbox = {
        location: { hash: `#pair=${srv.pairCode}` },
        history: { replaceState() {} },
        document: {
          title: 'Computer Use Win — 设置',
          documentElement: {
            lang: 'zh-CN',
            setAttribute() {},
            removeAttribute() {},
          },
          getElementById: id => els.get(id) || null,
          createElement: tag => mkEl(tag),
          createElementNS: (_ns, tag) => mkEl(tag),
        },
        fetch: async (url, opts = {}) => {
          fetchLog.push({ url, method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body });
          if (typeof interceptFetch === 'function') {
            const intercepted = await interceptFetch(url, opts);
            if (intercepted) return intercepted;
          }
          if (url === '/api/doctor' && doctorOverrideRef?.current) {
            return { ok: true, status: 200, json: async () => doctorOverrideRef.current };
          }
          const res = await rawHttpRequest({
            port: srv.port,
            method: opts.method || 'GET',
            reqPath: url,
            headers: { Host: srv.host, Origin: srv.origin, 'Sec-Fetch-Site': 'same-origin', ...(opts.headers || {}) },
            body: opts.body,
          });
          if (url === '/api/settings/recover' && true) {
            console.log('DEFERRED_RECOVERY', res.status);
            await new Promise(r => setTimeout(r, 420));
          }
          return { ok: res.status >= 200 && res.status < 300, status: res.status, json: async () => res.json };
        },
        console,
      };
      await waitForStatusChange(els, () => vm.runInNewContext(appJs.text, sandbox));
      return { els, fetchLog, shellText: shellRes.text };
    };

    const findEl = (node, pred) => {
      if (!node) return null;
      if (pred(node)) return node;
      for (const ch of node.children || []) {
        const hit = findEl(ch, pred);
        if (hit) return hit;
      }
      return null;
    };

    // 9D-1a: Non-corrupt unreadable /api/state error MUST NOT show recovery UI
    {
      const uiUnreadLocal = path.join(scratch, 'LocalAppData-ui-unread');
      mkdirSync(uiUnreadLocal, { recursive: true });
      const uiUnreadEnv = { ...process.env, LOCALAPPDATA: uiUnreadLocal, USERPROFILE: scratch, WCU_HARNESS_ID: 'antigravity' };
      const srvUiUnread = await startSettingsWebServer({ env: uiUnreadEnv, idleSeconds: 60, checkAcl: false });
      try {
        const { els } = await buildRichUiHarness(srvUiUnread, {
          interceptFetch: async url => {
            if (url === '/api/state') {
              return {
                ok: false,
                status: 403,
                json: async () => ({
                  ok: false,
                  code: 'STANDALONE_SETTINGS_UNREADABLE',
                  corrupt: false,
                  recoverable: false,
                  error: 'Permission denied',
                }),
              };
            }
            return null;
          },
        });
        assert.equal(els.get('corrupt-recovery-box').classList.contains('hidden'), true, 'Recovery box MUST remain hidden for STANDALONE_SETTINGS_UNREADABLE');
        assert.equal(els.get('corrupt-confirm-box').classList.contains('hidden'), true);
        assert.equal(els.get('settings-root').classList.contains('hidden'), true);
        assert.equal(els.get('pair-box').classList.contains('hidden'), true, 'Already-authenticated session must not re-show pair-box');
        assert.match(els.get('status-bar').textContent, /权限不足|无法读取/);
      } finally {
        srvUiUnread.server.closeAllConnections?.();
        await srvUiUnread.close();
      }
    }

    // 9D-1c: UI recovery when settings.json is concurrently repaired before clicking Confirm ->
    //        receives 409 STANDALONE_SETTINGS_ALREADY_VALID, reloads valid settings without overwriting!
    {
      const uiRaceLocal = path.join(scratch, 'LocalAppData-ui-race');
      mkdirSync(uiRaceLocal, { recursive: true });
      const uiRaceEnv = { ...process.env, LOCALAPPDATA: uiRaceLocal, USERPROFILE: scratch, WCU_HARNESS_ID: 'antigravity' };
      const uiRaceFile = standaloneSettingsPath(uiRaceEnv);
      mkdirSync(path.dirname(uiRaceFile), { recursive: true });
      writeFileSync(uiRaceFile, '{broken-before-race', 'utf8');
      const srvRace = await startSettingsWebServer({ env: uiRaceEnv, idleSeconds: 60, checkAcl: false });
      try {
        const { els } = await buildRichUiHarness(srvRace);
        assert.equal(els.get('corrupt-recovery-box').classList.contains('hidden'), false);
        els.get('btn-corrupt-recover').click();
        assert.equal(els.get('corrupt-confirm-box').classList.contains('hidden'), false);

        // External process repairs settings.json right before user clicks Confirm
        writeFileSync(uiRaceFile, JSON.stringify({
          schemaVersion: 1,
          version: 9,
          updatedAt: '2026-12-22T00:00:00.000Z',
          settings: { toolPreset: 'lazy', progressOverlayOpacity: 91 },
        }, null, 2) + '\n', 'utf8');

        await waitForStatusChange(els, () => els.get('btn-corrupt-confirm').click());

        assert.equal(els.get('corrupt-recovery-box').classList.contains('hidden'), true, 'Recovery box must hide after reloading repaired file');
        assert.equal(els.get('settings-root').classList.contains('hidden'), false, 'Repaired settings must load into UI');
        assert.equal(els.get('f-toolPreset').value, 'lazy');
        assert.equal(els.get('f-progressOverlayOpacity').value, '91');
        assert.equal(readStandaloneSettingsRecord(uiRaceEnv).version, 9, 'Repaired settings file must NOT be overwritten');
        assert.match(els.get('status-bar').textContent, /未执行覆盖|已有效/);
      } finally {
        srvRace.server.closeAllConnections?.();
        await srvRace.close();
      }
    }

    // 9D-1b: Confirmed corrupt settings.json -> recovery card with 2-step inline confirmation -> unlocks settings cleanly
    //        AND subsequently verifies Fixes 2, 3, and 4 on the live recovered session!
    {
      const uiFlowLocal = path.join(scratch, 'LocalAppData-ui-flow');
      mkdirSync(uiFlowLocal, { recursive: true });
      const uiFlowEnv = { ...process.env, LOCALAPPDATA: uiFlowLocal, USERPROFILE: scratch, WCU_HARNESS_ID: 'antigravity' };
      const uiFlowFile = standaloneSettingsPath(uiFlowEnv);
      const uiFlowDir = path.dirname(uiFlowFile);
      mkdirSync(uiFlowDir, { recursive: true });
      const corruptUiBytes = Buffer.from('{"broken_ui_json":', 'utf8');
      writeFileSync(uiFlowFile, corruptUiBytes);

      const doctorOverrideRef = { current: null };
      const srvFlow = await startSettingsWebServer({ env: uiFlowEnv, idleSeconds: 60, checkAcl: false });
      try {
        const { els, fetchLog, shellText } = await buildRichUiHarness(srvFlow, { doctorOverrideRef });
        assert.match(shellText, /id="corrupt-recovery-box"/);
        assert.match(shellText, /id="btn-corrupt-recover"/);

        // Initially corrupt: recovery box visible, confirm box hidden, settings hidden, pair box hidden
        assert.equal(els.get('corrupt-recovery-box').classList.contains('hidden'), false, 'Recovery box must be shown on confirmed STANDALONE_SETTINGS_CORRUPT');
        assert.equal(els.get('corrupt-confirm-box').classList.contains('hidden'), true, 'Confirm box must stay closed before first click');
        assert.equal(els.get('settings-root').classList.contains('hidden'), true);
        assert.equal(els.get('pair-box').classList.contains('hidden'), true);

        // First click opens inline confirm box WITHOUT calling POST /api/settings/recover
        els.get('btn-corrupt-recover').click();
        assert.equal(els.get('corrupt-confirm-box').classList.contains('hidden'), false);
        assert.equal(els.get('btn-corrupt-recover').getAttribute('aria-expanded'), 'true');
        assert.equal(fetchLog.filter(r => r.url === '/api/settings/recover').length, 0, 'First click must NOT send recovery POST');

        // Cancel closes confirm box WITHOUT calling POST
        els.get('btn-corrupt-cancel').click();
        assert.equal(els.get('corrupt-confirm-box').classList.contains('hidden'), true);
        assert.equal(fetchLog.filter(r => r.url === '/api/settings/recover').length, 0);

        // Re-open and confirm -> sends POST /api/settings/recover with confirmed:true + expectedCorruptHash
        els.get('btn-corrupt-recover').click();
        await waitForStatusChange(els, () => els.get('btn-corrupt-confirm').click());

        console.log('RECOVERY_SAMPLE', {hidden:els.get('corrupt-recovery-box').classList.contains('hidden')});
        assert.equal(els.get('corrupt-recovery-box').classList.contains('hidden'), true);
        const recoverCalls = fetchLog.filter(r => r.url === '/api/settings/recover');
        assert.equal(recoverCalls.length, 1, 'Confirm click must send exactly one POST /api/settings/recover');
        assert.deepEqual(JSON.parse(recoverCalls[0].body), {
          confirmed: true,
          expectedCorruptHash: sha256Hex(corruptUiBytes),
        });
        assert.equal(els.get('corrupt-recovery-box').classList.contains('hidden'), true, 'Recovery box must hide after recovery');
        assert.equal(els.get('settings-root').classList.contains('hidden'), false, 'Settings root must become visible after recovery');
        assert.match(els.get('status-bar').textContent, /settings\.corrupt-[A-Za-z0-9_-]+\.json/);
        const backups = readdirSync(uiFlowDir).filter(f => f.startsWith('settings.corrupt-'));
        assert.equal(backups.length, 1);
        assert.deepEqual(readFileSync(path.join(uiFlowDir, backups[0])), corruptUiBytes);
        console.log('RECOVERY_VERIFIED', recoverCalls.length, backups.length);

        // 9D-2: Normalized res.effective written back to DOM on save (zero false dirty state!)
        // (a) Shortcut canonicalization: Shift+Ctrl+A -> Ctrl+Shift+A
        const stopInput = els.get('f-stopShortcut');
        stopInput.value = 'Shift+Ctrl+A';
        stopInput.dispatch('input');
        assert.equal(els.get('dirty-summary').dataset.dirty, 'true');
        await els.get('btn-save').click();
        assert.equal(stopInput.value, 'Ctrl+Shift+A', 'Normalized shortcut must be written back to DOM input');
        assert.equal(els.get('dirty-summary').dataset.dirty, 'false', 'Normalized shortcut save must immediately clear dirty state');

        // (b) indicatorText stripped & trimmed: '  Custom\u200bBanner  ' -> 'CustomBanner'
        const textInput = els.get('f-indicatorText');
        textInput.value = '  Custom\u200bBanner  ';
        textInput.dispatch('input');
        assert.equal(els.get('dirty-summary').dataset.dirty, 'true');
        await els.get('btn-save').click();
        assert.equal(textInput.value, 'CustomBanner', 'Normalized indicatorText must be written back to DOM input');
        assert.equal(els.get('dirty-summary').dataset.dirty, 'false', 'Normalized indicatorText save must immediately clear dirty state');

        // (c) Clearing indicatorText to whitespace restores branded default in DOM without dirty state
        textInput.value = '   ';
        textInput.dispatch('input');
        assert.equal(els.get('dirty-summary').dataset.dirty, 'true');
        await els.get('btn-save').click();
        assert.equal(textInput.value, 'Antigravity 正在使用你的电脑', 'Cleared indicatorText must show effective branded default');
        assert.equal(els.get('dirty-summary').dataset.dirty, 'false');

        // (d) Opacity whitespace/leading zero normalized to canonical integer & range slider synced
        const opacityInput = els.get('f-progressOverlayOpacity');
        const opacityRange = els.get('f-progressOverlayOpacity-range');
        opacityInput.value = ' 085 ';
        opacityInput.dispatch('input');
        await els.get('btn-save').click();
        assert.equal(opacityInput.value, '85');
        assert.equal(opacityRange.value, '85');
        assert.equal(els.get('dirty-summary').dataset.dirty, 'false');
        assert.equal(readStandaloneSettingsRecord(uiFlowEnv).effective.progressOverlayOpacity, 85);

        // 9D-3: Empty / invalid numeric input on progressOverlayOpacity blocked before submit!
        const settingsPostsBefore = fetchLog.filter(r => r.url === '/api/settings').length;
        for (const badVal of ['', '   ', '60.5', 'abc', '20', '150']) {
          opacityInput.value = badVal;
          opacityInput.dispatch('input');
          assert.equal(opacityInput.getAttribute('aria-invalid'), 'true', `Invalid opacity "${badVal}" must set aria-invalid`);
          assert.equal(els.get('err-progressOverlayOpacity').classList.contains('hidden'), false, `Invalid opacity "${badVal}" must show inline error`);
          await els.get('btn-save').click();
          assert.equal(
            fetchLog.filter(r => r.url === '/api/settings').length,
            settingsPostsBefore,
            `Invalid opacity "${badVal}" MUST NOT submit POST /api/settings`,
          );
          assert.match(els.get('status-bar').className, /\berr\b/);
        }
        assert.equal(
          readStandaloneSettingsRecord(uiFlowEnv).effective.progressOverlayOpacity,
          85,
          'Empty/invalid opacity must NEVER silently reset disk setting back to default 60',
        );

        // Verify EN validation message too when empty
        opacityInput.value = '';
        els.get('btn-lang').click();
        await els.get('btn-save').click();
        assert.equal(fetchLog.filter(r => r.url === '/api/settings').length, settingsPostsBefore);
        assert.match(els.get('status-bar').textContent, /cannot be empty/i);
        assert.match(els.get('err-progressOverlayOpacity').textContent, /40.*100/);

        // Fixing value clears inline error and saves cleanly
        const enOpacityInput = els.get('f-progressOverlayOpacity');
        enOpacityInput.value = '72';
        enOpacityInput.dispatch('input');
        assert.equal(enOpacityInput.getAttribute('aria-invalid'), null);
        assert.equal(els.get('err-progressOverlayOpacity').classList.contains('hidden'), true);
        await els.get('btn-save').click();
        assert.equal(fetchLog.filter(r => r.url === '/api/settings').length, settingsPostsBefore + 1);
        assert.equal(readStandaloneSettingsRecord(uiFlowEnv).effective.progressOverlayOpacity, 72);
        assert.equal(els.get('dirty-summary').dataset.dirty, 'false');

        // 9D-4: Hide/suppress reset_storage_acl button when ruleHint?.kind === 'owner'
        const baseDoctorChecks = [
          { id: 'node_runtime', ok: true, version: '24.15.0', required: '>=22' },
          { id: 'native_helpers', ok: true, presentCount: 4, expectedCount: 4 },
          { id: 'standalone_settings', ok: true, exists: true, version: 5 },
        ];
        // First open confirm box on allow_rule to prove switching to owner also closes confirm box
        doctorOverrideRef.current = {
          ok: false,
          packageVersion: '0.7.1',
          platform: 'win32',
          harnessNamespace: 'antigravity',
          checks: [
            ...baseDoctorChecks,
            {
              id: 'shared_extension_host',
              ok: false,
              status: 'acl_denied',
              code: 'STORAGE_ACL_DENIED',
              ruleHint: {
                kind: 'allow_rule',
                ruleSource: 'inherited',
                target: 'root',
                principal: 'local group: CodexSandboxUsers',
                rights: 'ReadAndExecute',
                unresolvedSid: false,
              },
              error: 'acl denied',
            },
          ],
        };
        await els.get('btn-doctor').click();
        const allowResetBtn = findEl(els.get('doctor-list'), el => el.dataset.wcuAclReset === 'true');
        assert.ok(allowResetBtn, 'allow_rule STORAGE_ACL_DENIED must still render reset button');
        allowResetBtn.click();
        assert.ok(findEl(els.get('doctor-list'), el => el.dataset.wcuAclConfirmBox === 'true'));

        // Now render owner mismatch STORAGE_ACL_DENIED -> button and confirm box MUST NOT render, manual icacls guidance preserved
        doctorOverrideRef.current = {
          ok: false,
          packageVersion: '0.7.1',
          platform: 'win32',
          harnessNamespace: 'antigravity',
          checks: [
            ...baseDoctorChecks,
            {
              id: 'shared_extension_host',
              ok: false,
              status: 'acl_denied',
              code: 'STORAGE_ACL_DENIED',
              ruleHint: { kind: 'owner', target: 'root', principal: 'account SID', unresolvedSid: false },
              error: 'untrusted owner',
            },
          ],
        };
        await els.get('btn-doctor').click();
        assert.equal(findEl(els.get('doctor-list'), el => el.dataset.wcuAclReset === 'true'), null, 'owner-mismatch STORAGE_ACL_DENIED must NOT render reset_storage_acl button');
        assert.equal(findEl(els.get('doctor-list'), el => el.dataset.wcuAclConfirmBox === 'true'), null, 'owner-mismatch STORAGE_ACL_DENIED must NOT render ACL confirm box');
        const ownerCardEn = els.get('doctor-list').children[3];
        assert.match(ownerCardEn.children[1].textContent, /untrusted owner/i);
        assert.match(ownerCardEn.children[1].textContent, /icacls/i);

        // Verify ZH owner guidance also hides reset button & mentions icacls
        els.get('btn-lang').click();
        assert.equal(findEl(els.get('doctor-list'), el => el.dataset.wcuAclReset === 'true'), null, 'ZH owner-mismatch STORAGE_ACL_DENIED must NOT render reset_storage_acl button');
        const ownerCardZh = els.get('doctor-list').children[3];
        assert.match(ownerCardZh.children[1].textContent, /所有者不受信任/);
        assert.match(ownerCardZh.children[1].textContent, /icacls/);
      } finally {
        srvFlow.server.closeAllConnections?.();
        await srvFlow.close();
      }
    }

    // 9D-5: In-flight user edits during delayed POST /api/settings MUST NOT be clobbered by save response
    //       (covers main fields, host toggles, and partialSuccess && mainSaved).
    {
      const inflightLocal = path.join(scratch, 'LocalAppData-ui-inflight');
      mkdirSync(inflightLocal, { recursive: true });
      const inflightEnv = { ...process.env, LOCALAPPDATA: inflightLocal, USERPROFILE: scratch, WCU_HARNESS_ID: 'antigravity' };
      let hostToggle = false;
      let hostVer = 0;
      let forceHostFail = false;
      const srvInflight = await startSettingsWebServer({
        env: inflightEnv,
        idleSeconds: 60,
        checkAcl: false,
        hostPreferences: {
          title: 'Test Host',
          version: () => hostVer,
          items: () => [{
            id: 'preferExternalBrowser',
            section: 'browser',
            type: 'boolean',
            label: '优先使用外部本地浏览器',
            description: '测试描述',
            value: hostToggle,
          }],
          apply: async patch => {
            if (forceHostFail) {
              throw Object.assign(new Error('HOST_PREFERENCE_VERSION_CONFLICT'), {
                code: 'HOST_PREFERENCE_VERSION_CONFLICT',
                currentHostVersion: hostVer + 1,
              });
            }
            if (Object.hasOwn(patch, 'preferExternalBrowser')) hostToggle = Boolean(patch.preferExternalBrowser);
            hostVer += 1;
            return { applied: Object.keys(patch), hostVersion: hostVer, message: 'host-ok' };
          },
        },
      });
      try {
        let releasePost = null;
        let delayNextSettingsPost = false;
        const { els } = await buildRichUiHarness(srvInflight, {
          interceptFetch: async (url, opts) => {
            if (url === '/api/settings' && opts?.method === 'POST' && delayNextSettingsPost) {
              delayNextSettingsPost = false;
              const gate = new Promise(resolve => { releasePost = resolve; });
              await gate;
            }
            return null;
          },
        });

        // (a) While saving Shift+Ctrl+A, user edits f-indicatorText & toggles host pref in flight
        const stopEl = els.get('f-stopShortcut');
        const draftEl = els.get('f-indicatorText');
        const hostEl = els.get('hp-preferExternalBrowser');
        assert.ok(stopEl && draftEl && hostEl);
        stopEl.value = 'Shift+Ctrl+A';
        stopEl.dispatch('input');
        delayNextSettingsPost = true;
        const savePromise = els.get('btn-save').click();
        await new Promise(r => setTimeout(r, 20));
        assert.ok(typeof releasePost === 'function', 'Expected delayed POST /api/settings in flight');

        draftEl.value = 'draft in flight';
        draftEl.dispatch('input');
        hostEl.checked = true;
        hostEl.dispatch('change');

        releasePost();
        releasePost = null;
        await savePromise;

        assert.equal(stopEl.value, 'Ctrl+Shift+A', 'Submitted unchanged field must still sync normalized server value');
        assert.equal(draftEl.value, 'draft in flight', 'In-flight edit to another main field MUST be preserved');
        assert.equal(els.get('hp-preferExternalBrowser').checked, true, 'In-flight host toggle edit MUST be preserved');
        assert.equal(els.get('dirty-summary').dataset.dirty, 'true', 'In-flight unsaved edits must keep dirty state true');

        // Subsequent save persists both preserved in-flight edits cleanly using updated version
        await els.get('btn-save').click();
        assert.equal(els.get('f-indicatorText').value, 'draft in flight');
        assert.equal(els.get('hp-preferExternalBrowser').checked, true);
        assert.equal(els.get('dirty-summary').dataset.dirty, 'false');
        assert.equal(readStandaloneSettingsRecord(inflightEnv).settings.indicatorText, 'draft in flight');
        assert.equal(hostToggle, true);

        // (b) Same protection on partialSuccess && mainSaved branch
        stopEl.value = 'Alt+Ctrl+K';
        stopEl.dispatch('input');
        els.get('hp-preferExternalBrowser').checked = false;
        els.get('hp-preferExternalBrowser').dispatch('change');
        forceHostFail = true;
        delayNextSettingsPost = true;
        const partialSavePromise = els.get('btn-save').click();
        await new Promise(r => setTimeout(r, 20));
        assert.ok(typeof releasePost === 'function');
        draftEl.value = 'draft during partial';
        draftEl.dispatch('input');
        releasePost();
        releasePost = null;
        await partialSavePromise;
        forceHostFail = false;

        assert.equal(stopEl.value, 'Ctrl+Alt+K', 'Submitted shortcut must sync normalized value on partialSuccess');
        assert.equal(draftEl.value, 'draft during partial', 'In-flight edit MUST be preserved on partialSuccess');
        assert.equal(els.get('hp-preferExternalBrowser').checked, false, 'Unsaved host toggle must remain preserved on partialSuccess');
        assert.equal(els.get('dirty-summary').dataset.dirty, 'true');
      } finally {
        srvInflight.server.closeAllConnections?.();
        await srvInflight.close();
      }
    }
  }

  // 9E. Backup-to-rename TOCTOU guard + monotonic post-recovery version against stale expectedVersion
  {
    // (1) External editor repairs settings.json between tmp write and renameSync ->
    //     recoverCorruptStandaloneSettings aborts with STANDALONE_SETTINGS_ALREADY_VALID,
    //     cleans up .tmp, and leaves the repaired valid file untouched!
    for (const raceKind of ['repaired_valid', 'changed_corrupt']) {
      const raceDir = mkdtempSync(path.join(scratch, `recover-toctou-${raceKind}-`));
      const raceFile = path.join(raceDir, 'settings.json');
      const v1 = await writeStandaloneSettingsPatch({ indicatorEnabled: false }, { filePath: raceFile, checkAcl: false });
      assert.equal(v1.version, 1);
      const validBytes = readFileSync(raceFile);
      const newerCorruptBytes = Buffer.from('{different-corrupt-after-tmp', 'utf8');
      writeFileSync(raceFile, '{broken-before-race', 'utf8');
      let corruptDigest = null;
      try { readStandaloneSettingsRecord(raceFile); } catch (err) { corruptDigest = err.contentHash; }
      assert.match(String(corruptDigest || ''), /^[a-f0-9]{64}$/);

      const origWriteFileSync = fs.writeFileSync;
      let injected = false;
      fs.writeFileSync = (targetArg, ...rest) => {
        const ret = origWriteFileSync(targetArg, ...rest);
        if (typeof targetArg === 'string' && targetArg.startsWith(`${raceFile}.`) && targetArg.endsWith('.tmp')) {
          origWriteFileSync(raceFile, raceKind === 'repaired_valid' ? validBytes : newerCorruptBytes);
          injected = true;
        }
        return ret;
      };
      syncBuiltinESMExports();
      try {
        await assert.rejects(
          () => recoverCorruptStandaloneSettings({ filePath: raceFile, expectedCorruptHash: corruptDigest, checkAcl: false }),
          err => err.code === (raceKind === 'repaired_valid' ? 'STANDALONE_SETTINGS_ALREADY_VALID' : 'STANDALONE_SETTINGS_CONCURRENT_MODIFICATION'),
          `Backup-to-rename race (${raceKind}) must abort before renameSync`,
        );
      } finally {
        fs.writeFileSync = origWriteFileSync;
        syncBuiltinESMExports();
      }
      assert.equal(injected, true, 'Test hook must have triggered right after tmp write');
      assert.deepEqual(
        readFileSync(raceFile),
        raceKind === 'repaired_valid' ? validBytes : newerCorruptBytes,
        `Disk file modified before renameSync (${raceKind}) must NOT be overwritten`,
      );
      assert.deepEqual(readdirSync(raceDir).filter(f => f.endsWith('.tmp')), [], 'Aborted recovery must clean up temporary files');
    }

    // (2) Non-race recovery produces monotonic version > 1 so stale tab holding expectedVersion: 1 gets conflict
    const verDir = mkdtempSync(path.join(scratch, 'recover-version-'));
    const verFile = path.join(verDir, 'settings.json');
    const pre = await writeStandaloneSettingsPatch({ indicatorEnabled: false }, { filePath: verFile, checkAcl: false });
    assert.equal(pre.version, 1);
    writeFileSync(verFile, '{broken-version-check', 'utf8');
    let verDigest = null;
    try { readStandaloneSettingsRecord(verFile); } catch (err) { verDigest = err.contentHash; }
    const rec = await recoverCorruptStandaloneSettings({ filePath: verFile, expectedCorruptHash: verDigest, checkAcl: false });
    assert.equal(Number.isSafeInteger(rec.version) && rec.version > pre.version, true, 'Recovered version must exceed pre-corruption version');
    await assert.rejects(
      () => writeStandaloneSettingsPatch({ indicatorEnabled: false }, { filePath: verFile, expectedVersion: pre.version, checkAcl: false }),
      err => err.code === 'STANDALONE_SETTINGS_VERSION_CONFLICT' && err.currentVersion === rec.version,
      'Stale expectedVersion: 1 must be rejected after recovery',
    );
    const post = await writeStandaloneSettingsPatch({ indicatorEnabled: false }, { filePath: verFile, expectedVersion: rec.version, checkAcl: false });
    assert.equal(post.version, rec.version + 1);
  }
}

try { rmSync(scratch, { recursive: true, force: true }); } catch {}
console.log('PASS v7-tierA-settings-cli-web');
