// No packages required. Default: offline unit tests. --live additionally starts
// one owned headless Gecko instance; no registered Gecko => explicit skip.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, utimesSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { McpTestClient } from './mcp-test-client.mjs';
import { BidiConnection, BidiBrowserLane, BIDI_HANDSHAKE_TIMEOUTS, FIREFOX_PREFS, GECKO_APP_ID, geckoApplication, geckoPolicyBlock, geckoProfileBusy, geckoProfileName, discoverGecko, oemText, remoteValue, localValue, keyActions, bidiUrl, launchGecko } from '../mcp/browser-bidi.mjs';
import { domElement, domOutline } from '../mcp/browser-bidi-dom.mjs';
import { BrowserLane, appForProgId, isBrowserCall, isQuietCall } from '../mcp/browser.mjs';
import { normalizeSettings } from '../mcp/settings.mjs';
let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log('PASS ' + name); }
const remote = value => value?.sharedId ? { type: 'node', ...value } : Array.isArray(value) ? { type: 'array', value: value.map(remote) } :
  value === null ? { type: 'null' } : typeof value === 'object' ? { type: 'object', value: Object.entries(value).map(([key, v]) => [key, remote(v)]) } : localValue(value);

class FakeSocket extends EventTarget {
  sent = []; closed = false;
  send(message) { this.sent.push(JSON.parse(message)); }
  close() { this.closed = true; this.dispatchEvent(new Event('close')); }
  receive(data) { this.dispatchEvent(new MessageEvent('message', { data: typeof data === 'string' ? data : JSON.stringify(data) })); }
}
await test('BiDi out-of-order correlation, events and protocol errors', async () => {
  const socket = new FakeSocket(), c = new BidiConnection(socket); let event;
  c.listeners.add(e => { event = e; });
  const a = c.send('a'), b = c.send('b');
  socket.receive({ type: 'event', method: 'browsingContext.load', params: { context: 'c' } });
  socket.receive({ type: 'success', id: 2, result: { second: true } });
  socket.receive({ type: 'success', id: 1, result: { first: true } });
  assert.deepEqual(await b, { second: true }); assert.deepEqual(await a, { first: true }); assert.equal(event.method, 'browsingContext.load');
  const rejected = assert.rejects(c.send('session.new'), /session not created/);
  socket.receive({ type: 'error', id: 3, error: 'session not created', message: 'Maximum number of active sessions' });
  await rejected; assert.equal(c.pending.size, 0); c.close();
});
await test('timeout rejects once, never retries mutation, late reply ignored', async () => {
  const s = new FakeSocket(), c = new BidiConnection(s);
  await assert.rejects(c.send('input.performActions', {}, 10), /outcome unknown/);
  s.receive({ type: 'success', id: 1, result: {} }); assert.equal(s.sent.length, 1); assert.equal(c.pending.size, 0); c.close();
});
await test('close, malformed JSON and send failure reject pending work', async () => {
  for (const kind of ['close', 'malformed', 'send']) {
    const s = new FakeSocket(), c = new BidiConnection(s);
    if (kind === 'send') s.send = () => { throw new Error('write failed'); };
    const rejected = assert.rejects(c.send('pending'), /DISCONNECTED|PROTOCOL|write failed/);
    if (kind === 'close') s.close(); if (kind === 'malformed') s.receive('{');
    await rejected; assert.equal(c.pending.size, 0); c.close();
  }
});
await test('loopback restriction and endpoint /session normalization', async () => {
  await assert.rejects(BidiConnection.open('ws://example.com/session'), /BROWSER_ENDPOINT/);
  await assert.rejects(BidiConnection.open('ws://user:secret@127.0.0.1/session'), /BROWSER_ENDPOINT/);
  await assert.rejects(BidiConnection.open('ws://127.0.0.1/session#fragment'), /BROWSER_ENDPOINT/);
  class OpeningSocket extends FakeSocket { constructor(url) { super(); assert.equal(url, 'ws://127.0.0.1:1234/session'); queueMicrotask(() => this.dispatchEvent(new Event('open'))); } }
  const c = await BidiConnection.open('ws://127.0.0.1:1234', { WebSocketImpl: OpeningSocket }); c.close();
});
await test('remote/local value conversion preserves node references and Unicode', () => {
  const value = { entries: [{ node: { sharedId: 'document-node' }, name: '中文' }], nil: null, values: [true, 2] };
  assert.equal(remoteValue(remote(value)).entries[0].node.sharedId, 'document-node');
  assert.deepEqual(remoteValue(localValue({ value: '中文', array: [false, null, 3] })), { value: '中文', array: [false, null, 3] });
});
const fixtureDir = mkdtempSync(path.join(process.env.WCU_TEST_OUTPUT || os.tmpdir(), 'wcu-bidi-unit-'));
try {
  await test('engine detection accepts renamed branch exe and rejects wrong App.ID', async () => {
    const exe = path.join(fixtureDir, 'vantage-custom.exe'); writeFileSync(exe, 'fixture');
    writeFileSync(path.join(fixtureDir, 'application.ini'), `[App]\nName=Vantage\nVersion=153.5.1\nID=${GECKO_APP_ID}\n[Gecko]\nID=other\n`);
    assert.equal(geckoApplication(exe).name, 'Vantage'); assert.equal((await discoverGecko({ WCU_BROWSER_EXE: exe })).version, '153.5.1');
    assert.equal(appForProgId('FirefoxURL-variant123'), 'firefox'); assert.equal(appForProgId('VantageURL-unknown'), null);
    const lane = new BrowserLane({ env: { WCU_BROWSER_APP: 'chrome', WCU_BROWSER_EXE: exe, WCU_BROWSER_HEADLESS: '1' } });
    assert.equal((await lane.health()).backend, 'bidi'); assert.ok(!lane.bidi.owned); await lane.shutdown();
    writeFileSync(path.join(fixtureDir, 'application.ini'), '[App]\nName=Firefox\nID=wrong\n');
    assert.equal(geckoApplication(exe), null); await assert.rejects(discoverGecko({ WCU_BROWSER_EXE: exe }), /ENGINE_MISMATCH/);
    const explicit = new BrowserLane({ env: { WCU_BROWSER_APP: 'firefox', WCU_BROWSER_EXE: exe } });
    assert.equal(await explicit.bidiBackend(), null, 'Explicit non-Gecko exe keeps the CDP route'); await explicit.shutdown();
  });
  await test('the Windows default Firefox-family browser wins over App Paths order', async () => {
    const install = (folder, name) => {
      const dir = path.join(fixtureDir, folder); mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'application.ini'), `[App]\nName=${name}\nID=${GECKO_APP_ID}\n`);
      const exe = path.join(dir, name.toLowerCase() + '.exe'); writeFileSync(exe, 'fixture'); return exe;
    };
    const firefox = install('Mozilla Firefox', 'Firefox'), vantage = install('浏览器\\Vantage Browser', 'Vantage'), queries = [];
    const query = async args => {
      queries.push(args[1]);
      if (args[1] === 'HKCR\\FirefoxURL-194E8716761A8849\\shell\\open\\command') return `\r\nHKEY_CLASSES_ROOT\\FirefoxURL-194E8716761A8849\\shell\\open\\command\r\n    (Default)    REG_SZ    "${vantage}" -osint -url "%1"\r\n`;
      if (args[1].startsWith('HKLM')) return [firefox, vantage].map(exe => `\r\nHKEY_LOCAL_MACHINE\\...\\App Paths\\${path.basename(exe)}\r\n    (Default)    REG_SZ    ${exe}\r\n`).join('');
      return '';
    };
    assert.equal((await discoverGecko({}, undefined, query)).name, 'Firefox', 'Without a default, App Paths order decides');
    assert.equal((await discoverGecko({}, 'FirefoxURL-194E8716761A8849', query)).path, vantage, 'The default ProgId comes first');
    assert.equal(queries[2], 'HKCR\\FirefoxURL-194E8716761A8849\\shell\\open\\command');
    const lane = new BrowserLane({ env: { WCU_BROWSER_APP: 'firefox', WCU_BROWSER_HEADLESS: '1' } }); lane.progId = 'FirefoxURL-194E8716761A8849';
    assert.equal((await lane.bidiBackend()).progId, 'FirefoxURL-194E8716761A8849', 'Choosing Firefox passes the default ProgId on'); await lane.shutdown();
  });
} finally { rmSync(fixtureDir, { recursive: true, force: true }); }
await test('reg.exe output in the OEM code page keeps Chinese paths', () => {
  const gbk = Buffer.concat([Buffer.from('D:\\'), Buffer.from('c8edbcfe', 'hex'), Buffer.from('\\Vantage Browser\\vantage.exe')]);
  assert.equal(oemText(gbk, '936'), 'D:\\软件\\Vantage Browser\\vantage.exe');
  assert.equal(oemText(Buffer.from('C:\\Program Files'), '437'), 'C:\\Program Files', 'An OEM page TextDecoder lacks falls back to UTF-8');
});
await test('settings and existing browser/quiet routing accept Gecko without new tools', () => {
  assert.equal(normalizeSettings({ browserApp: 'firefox' }).browserApp, 'firefox');
  assert.ok(isBrowserCall({ elementId: 't123abc:42' })); assert.ok(isQuietCall('click', { browserTab: 't123abc' }));
  assert.equal(isQuietCall('launch_app', { target: 'notepad.exe' }), true);
  assert.equal(isQuietCall('launch_app', { target: 'notepad.exe', activate: true }), false, 'Bringing the app forward shows the takeover indicator, as activate_window does');
  assert.equal(appForProgId('MSEdgeHTM'), 'edge'); assert.equal(appForProgId('ChromeHTML'), 'chrome');
});
await test('Firefox OS default retains Chromium fallback until explicitly selected', async () => {
  const lane = new BrowserLane({ env: {} }); lane.resolveApp = async () => (lane.resolvedApp = 'firefox');
  assert.equal(await lane.bidiBackend(), null);
  assert.equal((await lane.health()).backend, undefined); assert.equal(lane.bidi, undefined);
  await lane.shutdown();
});
await test('visible launch refuses before profile or process side effects', async () => {
  await assert.rejects(launchGecko({ headless: false }), /VISIBLE_UNVERIFIED/);
});
await test('kept profiles are executable-specific; a live owner blocks, a dead owner\'s lock is taken over', async () => {
  assert.notEqual(geckoProfileName('C:/Firefox/browser.exe'), geckoProfileName('C:/Vantage/browser.exe'));
  const root = mkdtempSync(path.join(process.env.WCU_TEST_OUTPUT || os.tmpdir(), 'wcu-bidi-lock-'));
  try {
    const executable = path.join(root, 'fixture.exe'), profile = path.join(root, geckoProfileName(executable)), lock = path.join(profile, 'dsh-bidi-owner');
    let spawned = 0;
    const spawnImpl = () => {
      spawned++; const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.pid = 99996;
      child.kill = () => child.emit('exit', null, 'SIGTERM');
      queueMicrotask(() => child.stderr.emit('data', 'WebDriver BiDi listening on ws://127.0.0.1:1234\n')); return child;
    };
    mkdirSync(profile); writeFileSync(lock, String(process.ppid));
    await assert.rejects(launchGecko({ executable, root, keep: true, spawnImpl }), /BROWSER_PROFILE_BUSY.*running process/);
    assert.equal(spawned, 0, 'A second owner never spawns');
    // Windows process ids are multiples of 4, so 99999 is never a live process:
    // the lock of a server that crashed or was killed.
    writeFileSync(lock, '99999');
    const owned = await launchGecko({ executable, root, keep: true, spawnImpl });
    assert.equal(spawned, 1);
    await assert.rejects(launchGecko({ executable, root, keep: true, spawnImpl }), /BROWSER_PROFILE_BUSY.*running process/);
    assert.equal(spawned, 1, 'An active directory lock cannot be reaped or bypassed');
    await owned.stop(); assert.equal(existsSync(lock), false); assert.equal(existsSync(profile), true, 'The kept profile stays');
    writeFileSync(lock, '');
    await assert.rejects(launchGecko({ executable, root, keep: true, spawnImpl }), /BROWSER_PROFILE_BUSY/);
    const stale = new Date(Date.now() - 60_000);
    utimesSync(lock, stale, stale);
    const recovered = await launchGecko({ executable, root, keep:true, spawnImpl });
    await recovered.stop();
    assert.equal(spawned,2,'A stale empty PID file cannot permanently block the kept profile');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
await test('owned launch has isolated flags, parses split stderr and cleanup is idempotent', async () => {
  const root = mkdtempSync(path.join(process.env.WCU_TEST_OUTPUT || os.tmpdir(), 'wcu-bidi-launch-')), traces = [];
  try {
    assert.equal(FIREFOX_PREFS['app.update.disabledForTesting'], true);
    let capturedEnv;
    const owned = await launchGecko({ executable: path.join(root, 'fixture.exe'), root,
      env: { ...process.env, moz_disable_update_processing: '', WCU_APPROVAL_SECRET: 'must-strip' },
      trace: (kind, data) => traces.push({ kind, data }),
      spawnImpl: (exe, args, options) => {
        assert.ok(args.includes('-no-remote')); assert.ok(args.includes('-new-instance')); assert.ok(args.includes('-headless')); assert.equal(options.windowsHide, true);
        capturedEnv = options.env;
        const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.pid = 99999;
        child.kill = () => child.emit('exit', null, 'SIGTERM');
        queueMicrotask(() => { child.stderr.emit('data', 'WebDriver BiDi listen'); child.stderr.emit('data', 'ing on ws://127.0.0.1:1234\n'); }); return child;
      } });
    assert.equal(capturedEnv.MOZ_DISABLE_UPDATE_PROCESSING, '1');
    assert.equal(Object.keys(capturedEnv).filter(k => k.toUpperCase() === 'MOZ_DISABLE_UPDATE_PROCESSING').length, 1);
    assert.equal(capturedEnv.WCU_APPROVAL_SECRET, undefined);
    assert.match(readFileSync(path.join(owned.profile, 'user.js'), 'utf8'), /user_pref\("app\.update\.disabledForTesting", true\);/);
    assert.equal(owned.endpoint, 'ws://127.0.0.1:1234'); assert.equal(existsSync(owned.profile), true);
    await owned.stop(); await owned.stop(); assert.equal(existsSync(owned.profile), false); assert.ok(!traces.some(t => t.kind === 'cleanupError'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
await test('profile initialization failure releases only the newly acquired owner lock', async () => {
  const root = mkdtempSync(path.join(process.env.WCU_TEST_OUTPUT || os.tmpdir(), 'wcu-bidi-init-'));
  try {
    const executable = path.join(root, 'never-spawn.exe'), profile = path.join(root, geckoProfileName(executable));
    mkdirSync(profile); mkdirSync(path.join(profile, 'user.js'));
    await assert.rejects(launchGecko({ executable, root, keep: true }), /EISDIR|EPERM|EACCES/);
    assert.equal(existsSync(path.join(profile, 'dsh-bidi-owner')), false); assert.equal(existsSync(profile), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
// #109 follow-up: a second Firefox on a profile another one still has open
// waits without an error. The kept profile is checked first, and the launch
// stops at once with the reason instead of a 20 s timeout.
await test('a kept profile another Firefox still has open stops at once with the reason', async () => {
  const root = mkdtempSync(path.join(process.env.WCU_TEST_OUTPUT || os.tmpdir(), 'wcu-bidi-busy-'));
  try {
    const executable = path.join(root, 'fixture.exe'), profile = path.join(root, geckoProfileName(executable));
    let spawned = 0;
    const spawnImpl = () => {
      spawned++; const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.pid = 99996;
      child.kill = () => child.emit('exit', null, 'SIGTERM');
      queueMicrotask(() => child.stderr.emit('data', 'WebDriver BiDi listening on ws://127.0.0.1:1234\n')); return child;
    };
    const started = Date.now();
    await assert.rejects(launchGecko({ executable, root, keep: true, spawnImpl, profileBusy: async () => true }),
      error => /^BROWSER_PROFILE_IN_USE: the kept sign-in profile .* is open in another Firefox process.*end the fixture\.exe processes/s.test(error.message) && error.reason === 'profileInUse');
    assert.ok(Date.now() - started < 1500, 'It does not wait for the startup timeout');
    assert.equal(spawned, 0, 'No second browser is started on a busy profile');
    assert.equal(existsSync(path.join(profile, 'dsh-bidi-owner')), false, 'The owner lock is given back');
    const owned = await launchGecko({ executable, root, keep: true, spawnImpl, profileBusy: async () => false });
    assert.equal(spawned, 1); await owned.stop();
    let asked = 0;
    const temp = await launchGecko({ executable, root, spawnImpl, profileBusy: async () => { asked++; return true; } });
    assert.equal(asked, 0, 'A throwaway profile is new, so it is not checked'); await temp.stop();
    // parent.lock answers EBUSY while a browser has it open; one that is
    // closing lets go within the wait.
    const refuse = code => () => { throw Object.assign(new Error(code), { code }); };
    assert.equal(await geckoProfileBusy(profile), false, 'No parent.lock: not busy');
    assert.equal(await geckoProfileBusy(profile, { waitMs: 250, open: refuse('EBUSY') }), true);
    let tries = 0;
    assert.equal(await geckoProfileBusy(profile, { open: () => { if (++tries < 3) refuse('EBUSY')(); return 7; }, close: () => {} }), false, 'A lock let go within the wait is not busy');
    assert.equal(tries, 3);
    assert.equal(await geckoProfileBusy(profile, { waitMs: 250, open: refuse('EPERM') }), false, 'Only EBUSY means another process has it open');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
// #109: why a Firefox-family program did not start, said at once and in
// words the user can act on.
await test('a developer-tools policy stops the launch before it waits; failures name their cause', async () => {
  const root = mkdtempSync(path.join(process.env.WCU_TEST_OUTPUT || os.tmpdir(), 'wcu-bidi-start-'));
  try {
    const app = path.join(root, 'App'), exe = path.join(app, 'Iceweasel.exe');
    mkdirSync(path.join(app, 'distribution'), { recursive: true }); writeFileSync(exe, 'fixture');
    writeFileSync(path.join(app, 'application.ini'), `[App]\nName=Firefox\nVersion=161.0\nID=${GECKO_APP_ID}\n`);
    const noRegistry = async () => '';
    assert.equal(await geckoPolicyBlock(exe, { query: noRegistry }), null, 'No policy, no block');
    assert.equal(await geckoPolicyBlock(path.join(root, 'missing.exe'), { query: async () => { throw new Error('a non-Gecko program reads no policy'); } }), null);
    const policies = path.join(app, 'distribution', 'policies.json');
    writeFileSync(policies, '﻿{"policies":{"DisableDeveloperTools":false}}');
    assert.equal(await geckoPolicyBlock(exe, { query: noRegistry }), null, 'The policy set to false allows BiDi');
    writeFileSync(policies, '{"policies":{"DisableDeveloperTools":true}}');
    assert.deepEqual(await geckoPolicyBlock(exe, { query: noRegistry }), { source: policies });
    rmSync(policies);
    const asked = [];
    const registry = async args => { asked.push(args[1]); return args[1].startsWith('HKCU') ? '\r\nHKEY_CURRENT_USER\\SOFTWARE\\Policies\\Mozilla\\Firefox\r\n    DisableDeveloperTools    REG_DWORD    0x1\r\n' : ''; };
    assert.deepEqual(await geckoPolicyBlock(exe, { query: registry }), { source: 'HKCU\\SOFTWARE\\Policies\\Mozilla\\Firefox' });
    assert.deepEqual(asked, ['HKLM\\SOFTWARE\\Policies\\Mozilla\\Firefox', 'HKCU\\SOFTWARE\\Policies\\Mozilla\\Firefox'], 'Machine policies first; Iceweasel keeps Name=Firefox');
    assert.equal(await geckoPolicyBlock(exe, { query: async () => '    DisableDeveloperTools    REG_DWORD    0x0\r\n' }), null);
    let spawned = 0;
    // A program that never started has no pid and emits only 'error', as Node's does.
    const child = (behave, { started = true } = {}) => () => {
      spawned++; const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); if (started) c.pid = 99992;
      c.kill = () => c.emit('exit', null, 'SIGTERM'); queueMicrotask(() => behave(c)); return c;
    };
    await assert.rejects(launchGecko({ executable: exe, root, policy: async () => ({ source: 'HKLM\\SOFTWARE\\Policies\\Mozilla\\Firefox' }), spawnImpl: child(() => {}) }),
      /BROWSER_POLICY_BLOCKED: an enterprise policy \(DisableDeveloperTools, in HKLM\\SOFTWARE\\Policies\\Mozilla\\Firefox\) .*Firefox cannot start WebDriver BiDi.*about:policies/);
    assert.equal(spawned, 0, 'A blocked browser is not started and not waited for');
    const none = async () => null;
    await assert.rejects(launchGecko({ executable: exe, root, policy: none, spawnImpl: child(c => c.emit('exit', 3221225781, null)) }),
      /Firefox exited 3221225781 \(0xC0000135: a DLL it needs is missing\)\. Install the Microsoft Visual C\+\+ 2015-2022 x64 runtime/);
    await assert.rejects(launchGecko({ executable: exe, root, policy: none, spawnImpl: child(c => c.emit('exit', 1, null)) }), /Firefox exited 1; $/);
    const refused = Date.now();
    await assert.rejects(launchGecko({ executable: exe, root, policy: none, spawnImpl: child(c => c.emit('error', Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN', errno: -4094 })), { started: false }) }),
      /Windows refused to start .*Iceweasel\.exe \(spawn UNKNOWN\)\. Smart App Control or an application control policy/);
    assert.ok(Date.now() - refused < 1500, 'A program that never started is not waited for');
    await assert.rejects(launchGecko({ executable: exe, root, policy: none, spawnImpl: child(c => c.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })), { started: false }) }), /Iceweasel\.exe was not found/);
    await assert.rejects(launchGecko({ executable: exe, root, policy: none, timeoutMs: 60, spawnImpl: child(c => c.stderr.emit('data', '*** You are running in headless mode.\r\n')) }),
      /BROWSER_TIMEOUT: Firefox startup; .*Only the headless notice appeared: an enterprise policy \(DisableDeveloperTools\) may have turned off developer tools; about:policies/s);
    await assert.rejects(launchGecko({ executable: exe, root, policy: none, timeoutMs: 60, spawnImpl: child(c => c.stderr.emit('data', '*** You are running in headless mode.\r\nJavaScript error: x\r\n')) }),
      error => /BROWSER_TIMEOUT/.test(error.message) && !/about:policies/.test(error.message));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
await test('URLs and keys reject desktop shortcuts and ambiguous input', () => {
  assert.equal(bidiUrl('example.com/a'), 'https://example.com/a');
  assert.throws(() => bidiUrl('搜索词'), /search URL/); assert.throws(() => bidiUrl('javascript:alert(1)'), /INVALID_ARGUMENTS/);
  assert.throws(() => keyActions(['ctrl', 'l']), /BROWSER_UI_SHORTCUT/); assert.throws(() => keyActions(['a', 'b']), /one non-modifier/);
  assert.deepEqual(keyActions(['ctrl', 'a']).map(e => e.type), ['keyDown', 'keyDown', 'keyUp', 'keyUp']);
  assert.equal(keyActions(['Enter'])[0].value, '\uE007'); assert.equal(keyActions(['中'])[0].value, '中');
});

class FakeBidi {
  listeners = new Set(); calls = []; closed = false; value = ''; next = 0;
  emit(method, params) { for (const listener of this.listeners) listener({ type: 'event', method, params }); }
  async send(method, params, timeoutMs) {
    this.calls.push({ method, params, timeoutMs });
    if (method === 'browsingContext.create') return { context: `context-${++this.next}` };
    if (method === 'browsingContext.navigate') { this.emit('browsingContext.navigationStarted', { context: params.context, url: params.url }); return { navigation: 'n', url: params.url }; }
    if (method === 'browsingContext.getTree') return { contexts: Array.from({ length: this.next }, (_, i) => ({ context: `context-${i + 1}`, url: 'https://fixture.test' })) };
    if (method === 'script.callFunction') {
      if (params.functionDeclaration.includes(domOutline.toString())) return { type: 'success', result: remote({ title: 'Fixture', url: 'https://fixture.test', entries: [
        { node: { sharedId: 'field' }, role: 'textbox', name: '关键词', value: this.value, states: [] },
        { node: { sharedId: 'button' }, role: 'button', name: '提交', value: '', states: [] }], iframes: 0, truncated: false }) };
      if (params.arguments?.[0]?.value === 'set') this.value = params.arguments[1].value;
      return { type: 'success', result: remote(this.value) };
    }
    if (method === 'browsingContext.captureScreenshot') {
      const png = Buffer.alloc(24); Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png); png.writeUInt32BE(1280, 16); png.writeUInt32BE(720, 20); return { data: png.toString('base64') };
    }
    return {};
  }
  close() { this.closed = true; }
}
function fixture() { const connection = new FakeBidi(); const lane = new BidiBrowserLane({ env: {}, connection }); const tab = lane.tabFor({ context: 'context-1', url: 'https://fixture.test' }); connection.next = 1; return { connection, lane, tab }; }
await test('explicit endpoint health is cold and does not require a local executable', async () => {
  const lane = new BrowserLane({ env: { WCU_BROWSER_BIDI_URL: 'ws://127.0.0.1:1234', WCU_BROWSER_APP: 'edge', WCU_BROWSER_EXE: 'missing.exe' } });
  const health = await lane.health(); assert.equal(health.backend, 'bidi'); assert.equal(health.configuredEndpoint, true);
  assert.equal(health.agentBrowser, null); assert.equal(lane.bidi.connection, undefined); await lane.shutdown();
});
await test('configured endpoint ends only its own session and permits retry after busy', async () => {
  const open = BidiConnection.open;
  try {
    const rejected = new FakeBidi(); rejected.send = async function(method) { this.calls.push({ method }); throw new Error('Maximum number of active sessions'); };
    BidiConnection.open = async () => rejected;
    const lane = new BidiBrowserLane({ env: { WCU_BROWSER_BIDI_URL: 'ws://127.0.0.1:1234' } });
    await assert.rejects(lane.ensure(), /Maximum number/); assert.deepEqual(rejected.calls.map(c => c.method), ['session.new']);
    assert.equal(lane.connection, null); assert.equal(lane.owned, null);
    const accepted = new FakeBidi(); BidiConnection.open = async () => accepted;
    await lane.ensure(); assert.equal(lane.sessionOwned, true); await lane.shutdown();
    assert.ok(accepted.calls.some(c => c.method === 'session.end')); assert.ok(!accepted.calls.some(c => c.method === 'browser.close'));
  } finally { BidiConnection.open = open; }
});
await test('failed configured session subscription releases its created session', async () => {
  const open = BidiConnection.open;
  try {
    const connection = new FakeBidi(), send = connection.send.bind(connection);
    connection.send = async (method, params) => { if (method === 'session.subscribe') throw new Error('subscription failed'); return send(method, params); };
    BidiConnection.open = async () => connection;
    const lane = new BidiBrowserLane({ env: { WCU_BROWSER_BIDI_URL: 'ws://127.0.0.1:1234' } });
    await assert.rejects(lane.ensure(), /subscription failed/);
    assert.ok(connection.calls.some(c => c.method === 'session.end')); assert.ok(!connection.calls.some(c => c.method === 'browser.close'));
  } finally { BidiConnection.open = open; }
});
await test('concurrent endpoint callers wait for session initialization', async () => {
  const open = BidiConnection.open;
  try {
    const connection = new FakeBidi(), send = connection.send.bind(connection); let release;
    const initialized = new Promise(resolve => { release = resolve; }); let ready = false;
    connection.send = async (method, params) => {
      if (method === 'session.new') { await initialized; ready = true; }
      if (method === 'browsingContext.getTree') assert.equal(ready, true);
      return send(method, params);
    };
    BidiConnection.open = async () => connection;
    const lane = new BidiBrowserLane({ env: { WCU_BROWSER_BIDI_URL: 'ws://127.0.0.1:1234' } });
    const first = lane.ensure(); await Promise.resolve();
    const second = lane.annotateWindows({ windows: [] }); release();
    await Promise.all([first, second]); assert.equal(connection.calls.filter(c => c.method === 'session.new').length, 1);
    await lane.shutdown();
  } finally { BidiConnection.open = open; }
});
function delayedBidiConnection(onMessage) {
  const socket = new FakeSocket();
  const timers = new Set();
  const origSend = socket.send.bind(socket);
  socket.send = (raw) => {
    origSend(raw);
    const msg = JSON.parse(raw);
    const plan = onMessage(msg);
    if (!plan) return;
    const deliver = () => {
      if (socket.closed) return;
      if (plan.error) socket.receive({ type: 'error', id: msg.id, error: plan.error, message: plan.message || plan.error });
      else socket.receive({ type: 'success', id: msg.id, result: plan.result ?? {} });
    };
    if (plan.delayMs > 0) {
      const t = setTimeout(() => { timers.delete(t); deliver(); }, plan.delayMs);
      timers.add(t);
    } else {
      queueMicrotask(deliver);
    }
  };
  return { socket, connection: new BidiConnection(socket), cleanup: () => { for (const t of timers) clearTimeout(t); timers.clear(); } };
}
await test('handshake budget defaults, monotonic clock trimming and post-subscribe deadline guard', async () => {
  assert.deepEqual(BIDI_HANDSHAKE_TIMEOUTS, {
    totalMs: 35000,
    sessionNewMs: 15000,
    downloadBehaviorMs: 10000,
    coreSubscribeReserveMs: 15000,
    coreSubscribeMs: 20000,
  });
  const open = BidiConnection.open;
  try {
    // 1. Default production timeouts allocate 15 s / 10 s / 20 s on fast handshake.
    let nowMs = 1000;
    const defaultConn = new FakeBidi();
    BidiConnection.open = async () => defaultConn;
    const defaultLane = new BidiBrowserLane({ env: { WCU_BROWSER_BIDI_URL: 'ws://127.0.0.1:1234' } });
    defaultLane.handshakeClock = () => nowMs;
    await defaultLane.ensure();
    const sn = defaultConn.calls.find(c => c.method === 'session.new');
    const dl = defaultConn.calls.find(c => c.method === 'browser.setDownloadBehavior');
    const sub = defaultConn.calls.find(c => c.method === 'session.subscribe' && c.params?.events?.includes('network.beforeRequestSent'));
    assert.equal(sn.timeoutMs, 15000);
    assert.equal(dl.timeoutMs, 10000);
    assert.equal(sub.timeoutMs, 20000);
    assert.equal(defaultLane.downloadDirConfigured, true);
    await defaultLane.shutdown();

    // 2. Deterministic monotonic trimming on production 35 s ceiling:
    //    session.new=12 s -> downloadBehavior gets 8 s (preserving 15 s reserve);
    //    downloadBehavior=7 s -> core subscribe gets 16 s (remaining of 35 s).
    nowMs = 5000;
    const trimmedConn = new FakeBidi(), trimmedSend = trimmedConn.send.bind(trimmedConn);
    trimmedConn.send = async (method, params, timeoutMs) => {
      if (method === 'session.new') nowMs += 12000;
      if (method === 'browser.setDownloadBehavior') nowMs += 7000;
      if (method === 'session.subscribe' && params?.events?.includes('network.beforeRequestSent')) nowMs += 15999;
      return trimmedSend(method, params, timeoutMs);
    };
    BidiConnection.open = async () => trimmedConn;
    const trimmedLane = new BidiBrowserLane({ env: { WCU_BROWSER_BIDI_URL: 'ws://127.0.0.1:1234' } });
    trimmedLane.handshakeClock = () => nowMs;
    await trimmedLane.ensure();
    const tDl = trimmedConn.calls.find(c => c.method === 'browser.setDownloadBehavior');
    const tSub = trimmedConn.calls.find(c => c.method === 'session.subscribe' && c.params?.events?.includes('network.beforeRequestSent'));
    assert.equal(tDl.timeoutMs, 8000);
    assert.equal(tSub.timeoutMs, 16000);
    assert.equal(trimmedLane.downloadDirConfigured, true);
    await trimmedLane.shutdown();

    // 3. When remaining budget is already at/below 15 s reserve, downloadBehavior is skipped safely.
    nowMs = 9000;
    const skipDlConn = new FakeBidi(), skipSend = skipDlConn.send.bind(skipDlConn);
    skipDlConn.send = async (method, params, timeoutMs) => {
      if (method === 'session.new') nowMs += 20000;
      return skipSend(method, params, timeoutMs);
    };
    BidiConnection.open = async () => skipDlConn;
    const skipDlLane = new BidiBrowserLane({ env: { WCU_BROWSER_BIDI_URL: 'ws://127.0.0.1:1234' } });
    skipDlLane.handshakeClock = () => nowMs;
    await skipDlLane.ensure();
    assert.equal(skipDlConn.calls.filter(c => c.method === 'browser.setDownloadBehavior').length, 0);
    assert.equal(skipDlLane.downloadDirConfigured, false);
    const skipSub = skipDlConn.calls.find(c => c.method === 'session.subscribe' && c.params?.events?.includes('network.beforeRequestSent'));
    assert.equal(skipSub.timeoutMs, 15000);
    await skipDlLane.shutdown();

    // 4. Over-deadline success frame on core subscribe (>= 35 s) must still fail closed before optional RPCs or tab creation,
    //    release only our own session, reset both download capability flags, and permit a clean reconnect.
    nowMs = 20000;
    const overConn = new FakeBidi(), overSend = overConn.send.bind(overConn);
    overConn.send = async (method, params, timeoutMs) => {
      if (method === 'session.new') nowMs += 12000;
      if (method === 'browser.setDownloadBehavior') nowMs += 7000;
      if (method === 'session.subscribe' && params?.events?.includes('network.beforeRequestSent')) nowMs += 16000;
      return overSend(method, params, timeoutMs);
    };
    BidiConnection.open = async () => overConn;
    const overLane = new BidiBrowserLane({ env: { WCU_BROWSER_BIDI_URL: 'ws://127.0.0.1:1234' } });
    overLane.handshakeClock = () => nowMs;
    await assert.rejects(overLane.run('set_value', { elementId: 'new-tab', value: 'https://fixture.test' }), /BROWSER_TIMEOUT: session\.subscribe/);
    assert.equal(overConn.calls.filter(c => c.method === 'session.subscribe' && c.params?.events?.includes('network.beforeRequestSent')).length, 1);
    assert.equal(overConn.calls.filter(c => c.method === 'session.subscribe').length, 1, 'no optional subscribe after over-deadline core subscribe');
    assert.equal(overConn.calls.filter(c => c.method === 'network.addIntercept').length, 0);
    assert.equal(overConn.calls.filter(c => c.method === 'browsingContext.create').length, 0);
    assert.equal(overConn.calls.filter(c => c.method === 'session.end').length, 1);
    assert.equal(overConn.calls.filter(c => c.method === 'browser.close').length, 0);
    assert.equal(overLane.connection, null);
    assert.equal(overLane.downloadDirConfigured, false);
    assert.equal(overLane.downloadEventsSupported, false);

    const reconnectConn = new FakeBidi();
    BidiConnection.open = async () => reconnectConn;
    await overLane.ensure();
    assert.equal(overLane.sessionOwned, true);
    assert.equal(overLane.downloadDirConfigured, true);
    await overLane.shutdown();
  } finally { BidiConnection.open = open; }
});
await test('delayed download behavior and required subscribe succeed once; unsupported download degrades honestly', async () => {
  const open = BidiConnection.open;
  try {
    // Scaled 1:25 mirror of 6.0 s download config (> old 5 s) + 16.25 s required subscribe (> old 15 s) within 35 s ceiling.
    const delayed = delayedBidiConnection((msg) => {
      if (msg.method === 'browser.setDownloadBehavior') return { delayMs: 240, result: {} };
      if (msg.method === 'session.subscribe' && msg.params?.events?.includes('network.beforeRequestSent')) return { delayMs: 650, result: {} };
      if (msg.method === 'browsingContext.getTree') return { delayMs: 0, result: { contexts: [] } };
      return { delayMs: 0, result: {} };
    });
    BidiConnection.open = async () => delayed.connection;
    const lane = new BidiBrowserLane({ env: { WCU_BROWSER_BIDI_URL: 'ws://127.0.0.1:1234' } });
    lane.handshakeTimeouts = { totalMs: 1400, sessionNewMs: 600, downloadBehaviorMs: 400, coreSubscribeReserveMs: 600, coreSubscribeMs: 800 };
    try {
      await lane.ensure();
      assert.equal(lane.downloadDirConfigured, true);
      assert.equal((await lane.health()).capabilities.downloadDirIsolation, true);
      const coreSubs = delayed.socket.sent.filter(m => m.method === 'session.subscribe' && m.params?.events?.includes('network.beforeRequestSent'));
      assert.equal(coreSubs.length, 1, 'required subscribe must be sent once, never retried');
      assert.equal(delayed.socket.sent.filter(m => m.method === 'network.addIntercept').length, 1);
      await lane.shutdown();
    } finally { delayed.cleanup(); }

    // Explicit protocol error on browser.setDownloadBehavior still degrades immediately on external endpoint.
    const unsupported = delayedBidiConnection((msg) => {
      if (msg.method === 'browser.setDownloadBehavior') return { delayMs: 0, error: 'unknown command', message: 'unsupported' };
      if (msg.method === 'browsingContext.getTree') return { delayMs: 0, result: { contexts: [] } };
      return { delayMs: 0, result: {} };
    });
    BidiConnection.open = async () => unsupported.connection;
    const extLane = new BidiBrowserLane({ env: { WCU_BROWSER_BIDI_URL: 'ws://127.0.0.1:1234' } });
    try {
      const t0 = performance.now();
      await extLane.ensure();
      assert.ok(performance.now() - t0 < 1000, 'unsupported download behavior must fail fast');
      assert.equal(extLane.downloadDirConfigured, false);
      assert.equal((await extLane.health()).capabilities.downloadDirIsolation, false);
      await extLane.shutdown();
    } finally { unsupported.cleanup(); }
  } finally { BidiConnection.open = open; }
});
await test('unresponsive required subscribe fails closed on real BidiConnection, releases session, allows reconnect and honours cancel', async () => {
  const open = BidiConnection.open;
  try {
    // 1. Unresponsive required subscribe hits real BidiConnection timer once, creates no tab, ends own session, and allows reconnect.
    const hung = delayedBidiConnection((msg) => {
      if (msg.method === 'session.subscribe' && msg.params?.events?.includes('network.beforeRequestSent')) return null;
      if (msg.method === 'browsingContext.getTree') return { delayMs: 0, result: { contexts: [] } };
      return { delayMs: 0, result: {} };
    });
    BidiConnection.open = async () => hung.connection;
    const lane = new BidiBrowserLane({ env: { WCU_BROWSER_BIDI_URL: 'ws://127.0.0.1:1234' } });
    lane.handshakeTimeouts = { totalMs: 260, sessionNewMs: 100, downloadBehaviorMs: 80, coreSubscribeReserveMs: 100, coreSubscribeMs: 120 };
    try {
      await assert.rejects(lane.run('set_value', { elementId: 'new-tab', value: 'https://fixture.test' }), /BROWSER_TIMEOUT: session\.subscribe/);
      assert.equal(hung.socket.sent.filter(m => m.method === 'session.subscribe' && m.params?.events?.includes('network.beforeRequestSent')).length, 1);
      assert.equal(hung.socket.sent.filter(m => m.method === 'network.addIntercept').length, 0);
      assert.equal(hung.socket.sent.filter(m => m.method === 'browsingContext.create').length, 0);
      assert.equal(hung.socket.sent.filter(m => m.method === 'session.end').length, 1);
      assert.equal(hung.socket.sent.filter(m => m.method === 'browser.close').length, 0);
      assert.equal(lane.connection, null);
      assert.equal(lane.downloadDirConfigured, false);
      assert.equal(lane.downloadEventsSupported, false);
    } finally { hung.cleanup(); }

    const recovered = delayedBidiConnection((msg) => msg.method === 'browsingContext.getTree' ? { delayMs: 0, result: { contexts: [] } } : { delayMs: 0, result: {} });
    BidiConnection.open = async () => recovered.connection;
    try {
      await lane.ensure();
      assert.equal(lane.sessionOwned, true);
      assert.equal(lane.downloadDirConfigured, true);
      await lane.shutdown();
    } finally { recovered.cleanup(); }

    // 2. Request cancelled during handshake dispatches zero page commands.
    const cancelConn = delayedBidiConnection((msg) => {
      if (msg.method === 'session.new') return { delayMs: 80, result: {} };
      if (msg.method === 'browsingContext.getTree') return { delayMs: 0, result: { contexts: [] } };
      return { delayMs: 0, result: {} };
    });
    BidiConnection.open = async () => cancelConn.connection;
    const cancelLane = new BidiBrowserLane({ env: { WCU_BROWSER_BIDI_URL: 'ws://127.0.0.1:1234' } });
    const req = { cancelled: false };
    try {
      const pendingRun = cancelLane.run('set_value', { elementId: 'new-tab', value: 'https://fixture.test' }, req);
      await delay(10);
      req.cancelled = true;
      await assert.rejects(pendingRun, /COMPUTER_USE_CANCELLED/);
      assert.equal(cancelConn.socket.sent.filter(m => m.method === 'browsingContext.create').length, 0);
      await cancelLane.shutdown();
    } finally { cancelConn.cleanup(); }
  } finally { BidiConnection.open = open; }
});
await test('invalid browser context is diagnosed instead of issuing page commands', async () => {
  const { lane, connection } = fixture(); connection.send = async () => ({ contexts: [{ context: null }] });
  await assert.rejects(lane.refresh(), /BROWSER_BIDI_CONTEXT.*content-process/);
});
await test('DOM outline IDs stable, navigation IDs invalidated and never reused', async () => {
  const { connection, lane, tab } = fixture();
  const a = await lane.outline(tab), b = await lane.outline(tab); assert.equal(a.rows[0].id, b.rows[0].id);
  connection.emit('browsingContext.navigationStarted', { context: tab.context, url: 'https://other.test' });
  await assert.rejects(lane.run('click', { elementId: a.rows[0].id }), /BROWSER_ELEMENT_STALE/);
  const c = await lane.outline(tab); assert.notEqual(c.rows[0].id, a.rows[0].id);
  const other = fixture(); assert.notEqual(other.lane.idFor(other.tab, 'field'), c.rows[0].id);
});
await test('new-tab routing, address navigation, full/diff and field verification', async () => {
  const { lane } = fixture(); const r = await lane.run('set_value', { elementId: 'new-tab', value: 'https://fixture.test' });
  assert.equal(r.meta.opened.id, r.meta.tab.id); assert.equal(r.meta.channel, 'browser'); assert.match(r.text, /textbox "关键词"/);
  const tab = lane.tabs.get(r.meta.opened.id); const id = (await lane.outline(tab)).rows[0].id;
  const edit = await lane.run('set_value', { elementId: id, value: '中文' }); assert.equal(edit.meta.verifyValue, '中文'); assert.match(edit.text, /^\+ .*value="中文"/m);
  assert.equal((await lane.run('set_value', { elementId: `${tab.key}:address`, value: 'https://other.test' })).meta.pageChange, 'full');
});
await test('click modifiers and locate fail explicitly on Firefox BiDi tabs', async () => {
  const { lane, tab } = fixture();
  const btnId = (await lane.outline(tab)).rows[1].id;
  await assert.rejects(lane.run('click', { elementId: btnId, modifiers: ['Control'] }), /BROWSER_BIDI_UNSUPPORTED:.*modifiers/);
  await assert.rejects(lane.run('locate', { browserTab: tab.key, locator: { text: '提交' } }), /BROWSER_BIDI_UNSUPPORTED/);
});
// #109 follow-up: as in the Chromium lane, a navigation that is not
// interactive within 15 s keeps loading in its tab and the call says so.
await test('a navigation slower than 15 s keeps loading in its tab instead of failing', async () => {
  const { connection, lane, tab } = fixture(); lane.navigateAnswerMs = 40;
  const send = connection.send.bind(connection); let finishNav, failNav;
  connection.send = (method, params, timeoutMs) => {
    if (method !== 'browsingContext.navigate') return send(method, params);
    connection.calls.push({ method, params, timeoutMs });
    connection.emit('browsingContext.navigationStarted', { context: params.context, url: params.url });
    return new Promise((resolve, reject) => { finishNav = () => resolve({ navigation: 'n', url: params.url }); failNav = reject; });
  };
  const slow = await lane.run('set_value', { elementId: `${tab.key}:address`, value: 'https://slow.test/issues' });
  assert.equal(slow.meta.ok, true); assert.equal(slow.meta.stillLoading, true); assert.equal(slow.meta.navigatingTo, 'https://slow.test/issues');
  assert.match(slow.meta.verificationNote, /has not answered within 15 s; the tab keeps loading it/);
  assert.ok(connection.calls.at(-1).timeoutMs > 15000, 'The command stays pending past the 15 s answer');
  const read = await lane.run('snapshot', { browserTab: tab.key });
  assert.equal(read.meta.stillLoading, true, 'A read while it loads says so'); assert.equal(read.meta.navigatingTo, 'https://slow.test/issues');
  finishNav(); await delay(0);
  assert.equal(tab.navigatingTo, null, 'The late answer clears the mark');
  assert.equal((await lane.run('snapshot', { browserTab: tab.key })).meta.stillLoading, undefined);
  const opened = await lane.run('set_value', { elementId: 'new-tab', value: 'https://slow.test/new' });
  assert.equal(opened.meta.stillLoading, true, 'A slow new tab is opened and reported the same way'); assert.equal(opened.meta.opened.id, opened.meta.tab.id);
  failNav(new Error('BROWSER_TIMEOUT: browsingContext.navigate; outcome unknown')); await delay(0);
  assert.equal(lane.tabs.get(opened.meta.opened.id).navigatingTo, null, 'A late failure only clears the mark');
  connection.send = (method, params) => method === 'browsingContext.navigate' ? Promise.reject(new Error('BROWSER_BIDI_ERROR: unknown error: NS_ERROR_UNKNOWN_HOST')) : send(method, params);
  await assert.rejects(lane.run('set_value', { elementId: `${tab.key}:address`, value: 'https://nohost.test/' }), /NS_ERROR_UNKNOWN_HOST/, 'A navigation that fails within the 15 s still fails');
});
await test('invalid mixed targets, mismatched tabs and address misuse send no commands', async () => {
  const { connection, lane, tab } = fixture();
  for (const args of [{ browserTab: tab.key, x: 10 }, { elementId: `${tab.key}:1`, browserTab: 'tab-other' }, { elementId: `${tab.key}:address` }])
    await assert.rejects(lane.run('click', args), /INVALID_ARGUMENTS/);
  assert.equal(connection.calls.length, 0);
});
await test('queued cancellation prevents writes and queue survives rejected call', async () => {
  const { lane, connection, tab } = fixture(); const id = (await lane.outline(tab)).rows[0].id;
  let release; lane.queue = new Promise(resolve => { release = resolve; });
  const request = { cancelled: false }, pending = lane.run('set_value', { elementId: id, value: 'must-not-write' }, request);
  request.cancelled = true; release(); await assert.rejects(pending, /COMPUTER_USE_CANCELLED/); assert.equal(connection.value, '');
  assert.equal((await lane.run('set_value', { elementId: id, value: 'ok' })).meta.verifyValue, 'ok');
});
await test('click uses sharedId element origin and always releases virtual inputs', async () => {
  const { lane, connection, tab } = fixture(); const id = (await lane.outline(tab)).rows[1].id;
  await lane.run('click', { elementId: id });
  const sent = connection.calls.find(call => call.method === 'input.performActions');
  assert.deepEqual(sent.params.actions[0].actions[0].origin, { type: 'element', element: { sharedId: 'button' } });
  assert.ok(connection.calls.some(call => call.method === 'input.releaseActions'));
});
await test('prompt race returns promptly; blocks reads, stages Unicode answer, handles Enter', async () => {
  const { lane, connection, tab } = fixture();
  const pending = lane.untilPrompt(tab, () => new Promise(() => {}));
  connection.emit('browsingContext.userPromptOpened', { context: tab.context, type: 'prompt', message: '名字', defaultValue: '默认' });
  assert.equal(await pending, undefined); assert.equal(tab.promptWaiters.size, 0);
  await assert.rejects(lane.run('tree', { browserTab: tab.key }), /BROWSER_DIALOG_OPEN/);
  await lane.run('type_text', { browserTab: tab.key, text: '张三' });
  const r = await lane.run('keypress', { browserTab: tab.key, keys: ['Enter'] }); assert.equal(r.meta.handledDialog, 'accepted');
  assert.equal(connection.calls.find(call => call.method === 'browsingContext.handleUserPrompt').params.userText, '张三');
});
await test('wait_for observes, times out, validates query and honours cancellation', async () => {
  const { lane, tab } = fixture();
  assert.equal((await lane.run('wait_for', { browserTab: tab.key, condition: 'text', query: '关键词' })).meta.verification, 'observed');
  assert.equal((await lane.run('wait_for', { browserTab: tab.key, condition: 'text', query: 'missing', timeoutMs: 0 })).meta.verification, 'timeout');
  await assert.rejects(lane.run('wait_for', { browserTab: tab.key, condition: 'text' }), /requires query/);
  await assert.rejects(lane.run('wait_for', { browserTab: tab.key, condition: 'text', query: 'missing' }, { cancelled: true }), /CANCELLED/);
});
await test('screenshot returns actual PNG dimensions and explicit no-resize note', async () => {
  const { lane, tab } = fixture(); const r = await lane.run('screenshot', { browserTab: tab.key, maxWidth: 640 });
  assert.deepEqual([r.screenshot.width, r.screenshot.height], [1280, 720]); assert.match(r.screenshot.note, /does not resize.*640/);
});
await test('disabled lane and disconnected session reject before mutation', async () => {
  const { lane, connection, tab } = fixture(); lane.env.WCU_BROWSER_LANE = 'off';
  await assert.rejects(lane.run('set_value', { elementId: 'new-tab', value: 'https://fixture.test' }), /UNAVAILABLE/);
  delete lane.env.WCU_BROWSER_LANE; connection.closed = true;
  await assert.rejects(lane.run('tree', { browserTab: tab.key }), /DISCONNECTED/); assert.equal(connection.calls.length, 0);
});
await test('DOM setters reject detached/disabled/readonly without side effects', () => {
  const base = { isConnected: true, tagName: 'INPUT', type: 'text', matches: () => false, closest: () => null, getAttribute: () => null };
  assert.throws(() => domElement.call({ ...base, isConnected: false }, 'set', 'x'), /STALE/);
  assert.throws(() => domElement.call({ ...base, matches: () => true }, 'set', 'x'), /disabled/);
  assert.throws(() => domElement.call({ ...base, readOnly: true }, 'set', 'x'), /read-only/);
  assert.throws(() => domElement.call({ ...base, type: 'checkbox' }, 'set', 'maybe'), /true or false/);
  assert.throws(() => domElement.call({ ...base, type: 'radio', checked: true }, 'set', 'false'), /radio/);
  assert.equal(domElement.call({ ...base, type: 'password', value: 'secret' }, 'read'), '[redacted; length=6]');
});
await test('select options validate atomically and checkbox uses one click', () => {
  const base = { isConnected: true, matches: () => false, closest: () => null, getAttribute: () => null };
  const a = { value: 'a', text: '北京', selected: true }, b = { value: 'b', text: '上海', disabled: true };
  const select = { ...base, tagName: 'SELECT', options: [a, b] };
  assert.throws(() => domElement.call(select, 'set', '上海'), /OPTION_DISABLED/); assert.equal(a.selected, true);
  assert.throws(() => domElement.call(select, 'set', '不存在'), /OPTION_NOT_FOUND/);
  let clicks = 0; const box = { ...base, tagName: 'INPUT', type: 'checkbox', checked: false, click() { this.checked = !this.checked; clicks++; } };
  assert.equal(domElement.call(box, 'set', 'true'), 'checked'); domElement.call(box, 'set', 'true'); assert.equal(clicks, 1);
});
await test('DOM value validation preserves invalid number and dispatches setter events', () => {
  const saved = { document: globalThis.document, HTMLInputElement: globalThis.HTMLInputElement, InputEvent: globalThis.InputEvent };
  class Input { set value(value) { this.actual = value; } get value() { return this.actual; } }
  try {
    globalThis.HTMLInputElement = Input; globalThis.InputEvent = class extends Event {};
    globalThis.document = { createElement: () => ({ set value(v) { this.actual = this.type === 'number' && Number.isNaN(Number(v)) ? '' : v; }, get value() { return this.actual; } }) };
    const events = [], el = Object.assign(new Input(), { isConnected: true, tagName: 'INPUT', type: 'number', actual: '12', matches: () => false, closest: () => null, getAttribute: () => null, dispatchEvent: e => events.push(e.type) });
    assert.throws(() => domElement.call(el, 'set', 'abc'), /VALUE_REJECTED/); assert.equal(el.value, '12'); assert.deepEqual(events, []);
    assert.equal(domElement.call(el, 'set', '25'), '25'); assert.deepEqual(events, ['input', 'change']);
  } finally { Object.assign(globalThis, saved); }
});
await test('DOM outline heuristics label fields, omit hidden nodes, walk open shadow roots and flag frames', () => {
  const saved = { document: globalThis.document, location: globalThis.location, getComputedStyle: globalThis.getComputedStyle };
  const root = { activeElement: null, getElementById: () => null };
  const el = (tagName, text = '', attrs = {}, children = []) => ({ nodeType: 1, tagName, textContent: text, innerText: text,
    childNodes: [...(text ? [{ nodeType: 3, data: text }] : []), ...children],
    type: tagName === 'INPUT' ? 'text' : undefined, value: tagName === 'INPUT' ? '内容' : undefined,
    tabIndex: -1, getAttribute: name => attrs[name] ?? null, hasAttribute: name => name in attrs,
    getRootNode: () => root, getClientRects: () => [1], matches: () => false });
  const field = el('INPUT'); field.labels = [{ textContent: '姓名' }];
  const shadow = el('DIV'); shadow.shadowRoot = { childNodes: [el('BUTTON', '影子按钮')] };
  // A container keeps only the text no listed element inside it shows, and a
  // label's text stays with its control.
  const wrapped = el('INPUT'); wrapped.labels = [{ textContent: '城市' }];
  const label = el('LABEL', '城市', {}, [wrapped]); label.control = wrapped;
  const main = el('MAIN', '开头的说明', {}, [el('UL', '', {}, [el('LI', '', {}, [el('A', '链接一')]), el('LI', '纯文字')]), label,
    el('TABLE', '', {}, [el('TR', '', {}, [el('TD', '单元格')])])]);
  try {
    globalThis.location = { href: 'https://fixture.test' }; globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible' });
    globalThis.document = { title: '测试页', childNodes: [el('H1', '标题'), field, el('BUTTON', '隐藏', { 'aria-hidden': 'true' }), shadow, el('IFRAME'), main] };
    const outline = domOutline(); assert.deepEqual(outline.entries.map(e => [e.role, e.name]), [['heading', '标题'], ['textbox', '姓名'], ['button', '影子按钮'],
      ['main', '开头的说明'], ['list', ''], ['listitem', ''], ['link', '链接一'], ['listitem', '纯文字'], ['textbox', '城市'], ['table', ''], ['row', ''], ['cell', '单元格']]);
    assert.ok(outline.entries.every(e => !('own' in e)));
    assert.equal(outline.entries[1].value, '内容'); assert.equal(outline.iframes, 1); assert.equal(domOutline(1).truncated, true);
    globalThis.document.childNodes = [el('OUTPUT', '查询完成'), el('OUTPUT', '隐藏结果', { 'aria-hidden': 'true' })];
    assert.deepEqual(domOutline().entries.map(e => [e.role, e.name]), [['text', '查询完成']]);
  } finally { Object.assign(globalThis, saved); }
});
await test('tab ids are short and the started Firefox is reported headless', async () => {
  const { tab } = fixture(); assert.match(tab.key, /^t[0-9a-f]{16}$/);
  const lane = new BidiBrowserLane({ env: {}, executable: { path: 'C:/fixture/firefox.exe', name: 'Firefox' } });
  const health = await lane.health();
  assert.equal(health.visible, false, 'Show the browser window does not apply to the Firefox the plugin starts');
  assert.ok(health.limitations.some(text => text.includes('keyboard focus')));
});
await test('window annotation only associates owned Gecko PID and Mozilla class', async () => {
  const { lane } = fixture(); lane.owned = { child: { pid: 123 } };
  const result = await lane.annotateWindows({ windows: [{ processId: 123, className: 'MozillaWindowClass' }, { processId: 456, className: 'MozillaWindowClass' }, { processId: 123, className: 'OtherClass' }] });
  assert.equal(result.windows[0].browser, lane.key); assert.equal(result.windows[1].browser, undefined); assert.equal(result.windows[2].browser, undefined);
});
console.log(JSON.stringify({ offline: 'passed', tests: passed }));

if (!process.argv.includes('--live')) console.log('SKIP live Gecko: pass --live to execute real-browser checks');
else {
  const executable = await discoverGecko(process.env);
  if (!executable) console.log('SKIP live Gecko: no registered Firefox-family executable found');
  else {
    const root = process.env.WCU_TEST_OUTPUT || path.join(os.tmpdir(), 'wcu-bidi-live'); mkdirSync(root, { recursive: true });
    const createLiveDiag = () => {
      const startedAt = performance.now();
      let phase = 'init';
      const inFlight = new Map();
      const recent = [];
      const ALLOWED_RPC_ERRORS = new Set([
        'session not created', 'invalid argument', 'unknown command', 'unknown error',
        'no such frame', 'no such node', 'no such handle', 'no such request',
        'no such script', 'unable to capture screen', 'unsupported operation',
      ]);
      const ALLOWED_METHODS = new Set([
        'session.new', 'session.subscribe', 'session.end',
        'browser.setDownloadBehavior', 'browser.close',
        'network.addIntercept', 'network.continueRequest',
        'browsingContext.getTree', 'browsingContext.create', 'browsingContext.navigate',
        'browsingContext.close', 'browsingContext.captureScreenshot',
        'script.callFunction', 'input.performActions',
      ]);
      const record = entry => { recent.push(entry); if (recent.length > 24) recent.shift(); };
      return {
        setPhase(name) { phase = name; },
        trace(scope, getLane) {
          return (kind, data) => {
            const elapsedMs = Math.round(performance.now() - startedAt);
            if (kind === 'send' && data?.id != null) {
              const method = ALLOWED_METHODS.has(data.method) ? data.method : 'other';
              inFlight.set(`${scope}:${data.id}`, { scope, method, sentAt: elapsedMs });
            } else if (kind === 'receive' && data?.id != null) {
              const key = `${scope}:${data.id}`;
              const req = inFlight.get(key);
              // BidiConnection.receive traces before pending.delete(id), so !pending.has(id) classifies a true late reply.
              const pending = getLane?.()?.connection?.pending;
              const lateReply = pending instanceof Map ? !pending.has(data.id) : !req;
              const errorType = data.type === 'error'
                ? (ALLOWED_RPC_ERRORS.has(data.error) ? data.error : 'other_error')
                : undefined;
              if (req) {
                inFlight.delete(key);
                record({
                  scope, method: req.method, durationMs: elapsedMs - req.sentAt,
                  status: data.type === 'error' ? 'error' : 'ok',
                  ...(errorType ? { errorType } : {}),
                  lateReply,
                });
              } else {
                record({
                  scope, method: 'unknown', elapsedMs,
                  status: data.type === 'error' ? 'error' : 'ok',
                  ...(errorType ? { errorType } : {}),
                  lateReply: true,
                });
              }
            }
          };
        },
        reportFailure(scope, error) {
          const elapsedMs = Math.round(performance.now() - startedAt);
          const msg = String(error?.message || '');
          const errorCode = /^(BROWSER_[A-Z_]+|COMPUTER_USE_[A-Z_]+):/.exec(msg)?.[1] ?? 'ERROR';
          const rawTimedOut = /BROWSER_TIMEOUT:\s*([^;\s]+)/.exec(msg)?.[1] ?? null;
          const timedOutMethod = rawTimedOut ? (ALLOWED_METHODS.has(rawTimedOut) ? rawTimedOut : 'other') : null;
          const pending = [...inFlight.values()].map(r => ({
            scope: r.scope, method: r.method, waitingMs: elapsedMs - r.sentAt,
          }));
          console.error('LIVE_BIDI_FAILURE_DIAG ' + JSON.stringify({
            scope, phase, elapsedMs, errorCode, timedOutMethod, pending, recentRpcs: recent.slice(-12),
          }));
        },
      };
    };
    const coreDiag = createLiveDiag();
    let lane;
    const laneDiagTrace = coreDiag.trace('lane', () => lane);
    // Show the browser window stays on (HEADLESS 0): the started Firefox must
    // still run headless instead of failing every call.
    lane = new BidiBrowserLane({ executable, env: { ...process.env, WCU_BROWSER_HEADLESS: '0', WCU_BROWSER_PROFILE: root },
      trace: (kind, data) => {
        if (process.env.WCU_BIDI_TRACE) console.log(JSON.stringify({ kind, data }));
        laneDiagTrace(kind, data);
      } });
    try {
      coreDiag.setPhase('core.newTab');
      const html = '<meta charset="utf-8"><title>BiDi Fixture</title><h1>测试标题</h1><label>关键词<input></label><button onclick="document.querySelector(\'p\').textContent=\'已点击\'">提交</button><p>未点击</p><label>记住<input type="checkbox"></label><select aria-label="城市"><option value="bj">北京</option><option value="sh">上海</option></select><div contenteditable="true" aria-label="编辑器">原文</div><button onclick="alert(\'你好\')">弹窗</button><ul><li><a href="#one">链接一</a></li><li>纯文字</li></ul><div style="height:2000px"></div>';
      const r = await lane.run('set_value', { elementId: 'new-tab', value: 'data:text/html;charset=utf-8,' + encodeURIComponent(html) });
      coreDiag.setPhase('core.actions');
      const tab = r.meta.opened.id, element = async query => (await lane.run('find', { browserTab: tab, query })).meta.results[0].id;
      assert.match(r.text, /heading "测试标题"/); assert.match(tab, /^t[0-9a-f]{16}$/);
      assert.match(r.text, /list ""/); assert.match(r.text, /link "链接一"/); assert.match(r.text, /listitem "纯文字"/);
      assert.equal((r.text.match(/链接一/g) ?? []).length, 1, 'A link text appears once, not again in its list and list item');
      assert.equal((r.text.match(/关键词/g) ?? []).length, 1, 'A label text appears once, as its field name');
      const field = await element('关键词');
      assert.equal((await lane.run('set_value', { elementId: field, value: '中文' })).meta.verifyValue, '中文');
      await lane.run('focus', { elementId: field }); await lane.run('keypress', { browserTab: tab, keys: ['ctrl', 'a'] });
      assert.equal((await lane.run('type_text', { browserTab: tab, text: '键盘中文' })).meta.verifyValue, '键盘中文');
      await lane.run('click', { elementId: await element('提交') });
      assert.equal((await lane.run('wait_for', { browserTab: tab, condition: 'text', query: '已点击' })).meta.verification, 'observed');
      assert.equal((await lane.run('set_value', { elementId: await element('记住'), value: 'true' })).meta.verifyValue, 'checked');
      assert.equal((await lane.run('set_value', { elementId: await element('城市'), value: '上海' })).meta.verifyValue, '上海');
      assert.equal((await lane.run('set_value', { elementId: await element('编辑器'), value: '新文本' })).meta.verifyValue, '新文本');
      const screenshot = await lane.run('screenshot', { browserTab: tab }); assert.ok(screenshot.screenshot.width > 0);
      const scroll = await lane.run('scroll', { browserTab: tab, deltaY: 300 }); assert.ok(scroll.meta.pageScroll.after[1] > 0);
      assert.equal((await lane.run('click', { elementId: await element('弹窗') })).meta.dialog.type, 'alert');
      await lane.run('keypress', { browserTab: tab, keys: ['Enter'] });
      const second = await lane.run('set_value', { elementId: 'new-tab', value: 'about:blank' });
      assert.notEqual(second.meta.opened.id, tab);
      await lane.run('set_value', { elementId: `${tab}:address`, value: 'about:blank' });
      await assert.rejects(lane.run('click', { elementId: field }), /STALE/);
      await lane.run('close_window', { browserTab: second.meta.opened.id });
      await lane.run('close_window', { browserTab: tab }); console.log('PASS live Gecko core lane workflow');
    } catch (error) {
      coreDiag.reportFailure('core', error);
      throw error;
    } finally { await lane.shutdown(); }
    // Emulate a caller-provided endpoint using another test-owned browser.
    // The lane must leave this browser alive and release only its own session.
    const extDiag = createLiveDiag();
    let owned, external, competing, verify, client;
    try {
      extDiag.setPhase('external.launchGecko');
      owned = await launchGecko({ executable: executable.path, root, headless: true });
      external = new BidiBrowserLane({ env: { WCU_BROWSER_BIDI_URL: owned.endpoint }, trace: extDiag.trace('external', () => external) });
      competing = new BidiBrowserLane({ env: { WCU_BROWSER_BIDI_URL: owned.endpoint }, trace: extDiag.trace('competing', () => competing) });
      extDiag.setPhase('external.annotateWindows');
      const listing = await external.annotateWindows({ windows: [] });
      assert.equal(listing.browserLane.browsers[0].source, 'configured'); assert.equal(external.owned, undefined);
      extDiag.setPhase('external.newTab');
      const opened = await external.run('set_value', { elementId: 'new-tab', value: 'data:text/html,<h1>External fixture</h1>' });
      extDiag.setPhase('competing.busy');
      await assert.rejects(competing.ensure(), /Maximum number of active sessions/);
      extDiag.setPhase('external.tree');
      assert.match((await external.run('tree', { browserTab: opened.meta.opened.id })).text, /External fixture/);
      extDiag.setPhase('external.shutdown');
      await external.shutdown(); assert.equal(owned.exited, false);
      extDiag.setPhase('competing.ensure');
      await competing.ensure();
      assert.ok([...competing.tabs.values()].some(t => /External%20fixture|External fixture/.test(t.url)));
      extDiag.setPhase('competing.shutdown');
      await competing.shutdown(); assert.equal(owned.exited, false);
      const liveHttp = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('<!doctype html><meta charset="utf-8"><h1>MCP BiDi fixture</h1><label>Name<input></label>');
      });
      await new Promise(resolve => liveHttp.listen(0, '127.0.0.1', resolve));
      const liveOrigin = `http://127.0.0.1:${liveHttp.address().port}`;
      try {
        extDiag.setPhase('mcpClient');
        client = new McpTestClient(process.execPath, [path.join(import.meta.dirname, '../mcp/server.mjs')], {
          env: { ...process.env, WCU_BROWSER_BIDI_URL: owned.endpoint, WCU_INDICATOR: '0', WCU_TEST_NO_TAKEOVER: '1', WCU_ALLOW_LOCALHOST_TEST: '1' },
        });
        const call = async (name, args) => {
          const result = await client.call('windows_computer_use_' + name, args);
          assert.ok(!result.isError, JSON.stringify(result)); return result;
        };
        await client.init();
        const mcpPage = await call('set_value', { elementId: 'new-tab', value: `${liveOrigin}/bidi-mcp-fixture` });
        const mcpMeta = JSON.parse(mcpPage.content.find(c => c.type === 'text').text);
        assert.equal(mcpMeta.backend, 'bidi');
        const found = await call('find', { browserTab: mcpMeta.opened.id, query: 'Name' });
        const field = JSON.parse(found.content.find(c => c.type === 'text').text).results[0].id;
        const set = await call('set_value', { elementId: field, value: 'MCP 中文' });
        assert.equal(JSON.parse(set.content.find(c => c.type === 'text').text).verifyValue, 'MCP 中文');
        assert.ok((await call('screenshot', { browserTab: mcpMeta.opened.id })).content.some(c => c.type === 'image' && c.mimeType === 'image/png'));
        client.child.stdin.end();
        for (let i = 0; client.child.exitCode === null && i < 50; i++) await delay(100);
        assert.equal(client.child.exitCode, 0, client.stderr); assert.equal(owned.exited, false);
      } finally {
        await new Promise(resolve => liveHttp.close(resolve));
      }
      extDiag.setPhase('verify.close');
      verify = await BidiConnection.open(owned.endpoint);
      await verify.send('session.new', { capabilities: {} });
      assert.ok((await verify.send('browsingContext.getTree')).contexts.length >= 2);
      await verify.send('browser.close'); console.log('PASS configured BiDi endpoint: existing tabs, busy-session isolation, browser survives shutdown and reconnect; real MCP read/write/screenshot and graceful exit');
    } catch (error) {
      extDiag.reportFailure('external', error);
      throw error;
    } finally { if (client?.child.exitCode === null) client.close(); await external?.shutdown(); await competing?.shutdown(); verify?.close(); await owned?.stop(); }
  }
}
