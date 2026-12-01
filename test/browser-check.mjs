// The settings page's Check beside a custom browser path (#109): what the
// program is, whether it starts as the plugin starts it, and why not.
// Offline: fixtures stand for the browsers, and nothing real is started.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkBrowser, chromiumApplication, createBrowserCheckHandler, probeChromium, BROWSER_CHECK_ROUTE } from '../mcp/browser-check.mjs';
import { GECKO_APP_ID, launchGecko } from '../mcp/browser-bidi.mjs';

const root = mkdtempSync(path.join(process.env.WCU_TEST_OUTPUT || os.tmpdir(), 'wcu-browser-check-'));
try {
  const gecko = path.join(root, 'Iceweasel', 'App'), geckoExe = path.join(gecko, 'Iceweasel.exe');
  mkdirSync(gecko, { recursive: true }); writeFileSync(geckoExe, 'fixture');
  writeFileSync(path.join(gecko, 'application.ini'), `[App]\nName=Firefox\nVersion=161.0\nID=${GECKO_APP_ID}\n`);
  const chrome = path.join(root, 'Chromium'), chromeExe = path.join(chrome, 'chrome.exe');
  mkdirSync(path.join(chrome, '131.0.6778.86'), { recursive: true }); writeFileSync(chromeExe, 'fixture');
  writeFileSync(path.join(chrome, '131.0.6778.86', 'chrome.dll'), 'fixture');
  const electron = path.join(root, 'Some Electron App'), electronExe = path.join(electron, 'App.exe');
  mkdirSync(electron); writeFileSync(electronExe, 'fixture'); writeFileSync(path.join(electron, 'resources.pak'), 'fixture');

  // Inputs that never reach a launch.
  assert.equal((await checkBrowser({ executable: '' })).failure.reason, 'empty');
  assert.equal((await checkBrowser({ executable: 'Iceweasel.exe' })).failure.reason, 'notExe', 'A relative path is refused');
  assert.equal((await checkBrowser({ executable: path.join(gecko, 'application.ini') })).failure.reason, 'notExe');
  assert.equal((await checkBrowser({ executable: path.join(root, 'missing.exe') })).failure.reason, 'notFound');
  const never = async () => { throw new Error('must not start'); };
  const unknown = await checkBrowser({ executable: electronExe, launch: never, chromium: never });
  assert.deepEqual([unknown.engine, unknown.failure.reason], [null, 'unknownEngine'], 'An Electron app is not taken for a browser and is not started');
  assert.deepEqual(chromiumApplication(chromeExe), { engine: 'chromium', name: 'chrome', version: '131.0.6778.86' });

  // A Firefox-family program: started the way the lane starts it.
  let options;
  const ready = await checkBrowser({ executable: geckoExe, launch: async given => { options = given; return { stop: async () => {} }; } });
  assert.deepEqual([ready.engine, ready.name, ready.version, ready.started, ready.failure], ['gecko', 'Firefox', '161.0', true, null]);
  assert.equal(typeof ready.seconds, 'number');
  assert.deepEqual([options.executable, options.headless, options.keep], [geckoExe, true, false], 'Headless, with a throwaway profile');
  // The reasons from the real launch code reach the page.
  const blockedByPolicy = await checkBrowser({ executable: geckoExe,
    launch: given => launchGecko({ ...given, policy: async () => ({ source: 'HKLM\\SOFTWARE\\Policies\\Mozilla\\Firefox' }) }) });
  assert.deepEqual([blockedByPolicy.started, blockedByPolicy.failure.reason, blockedByPolicy.failure.source], [false, 'policy', 'HKLM\\SOFTWARE\\Policies\\Mozilla\\Firefox']);
  const fake = behave => () => { const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.pid = 99988; c.kill = () => c.emit('exit', null, 'SIGTERM'); queueMicrotask(() => behave(c)); return c; };
  const dll = await checkBrowser({ executable: geckoExe, launch: given => launchGecko({ ...given, policy: async () => null, spawnImpl: fake(c => c.emit('exit', 3221225781, null)) }) });
  assert.deepEqual([dll.failure.reason, dll.failure.exitCode], ['dll', 3221225781]);
  const notice = await checkBrowser({ executable: geckoExe, timeoutMs: 60, launch: given => launchGecko({ ...given, policy: async () => null, spawnImpl: fake(c => c.stderr.emit('data', '*** You are running in headless mode.\n')) }) });
  assert.deepEqual([notice.failure.reason, notice.failure.headlessOnly], ['timeout', true], 'A timeout with only the headless notice points to the policy');

  // A Chromium-family program: headless, a throwaway profile, DevTools must listen.
  let spawned, current, killed = 0;
  const chromium = behave => (exe, args) => { spawned = args; const c = current = new EventEmitter(); c.stderr = new EventEmitter(); c.pid = 99984; queueMicrotask(() => behave(c)); return c; };
  const endTree = async () => { killed++; current.emit('exit', 1, null); };
  const chromeReady = await checkBrowser({ executable: chromeExe, chromium: given => probeChromium({ ...given, spawnImpl: chromium(c => c.stderr.emit('data', '\nDevTools listening on ws://127.0.0.1:50001/devtools/browser/abc\n')), kill: endTree }) });
  assert.deepEqual([chromeReady.engine, chromeReady.started, killed], ['chromium', true, 1], 'Started, then its whole tree is ended');
  assert.ok(spawned.includes('--headless=new') && spawned.includes('--remote-debugging-port=0') && spawned.some(arg => arg.startsWith('--user-data-dir=')));
  const refused = await checkBrowser({ executable: chromeExe, chromium: given => probeChromium({ ...given, spawnImpl: (exe, args) => { const c = new EventEmitter(); c.stderr = new EventEmitter(); queueMicrotask(() => c.emit('error', Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN' }))); return c; }, kill: never }) });
  assert.equal(refused.failure.reason, 'blocked', 'Smart App Control: a program Windows refused');

  // The route: the plugin's own requests only; GET reads the saved path, POST checks it once.
  let checks = 0, saved = geckoExe;
  const gate = Promise.withResolvers();
  const handler = createBrowserCheckHandler({ settings: () => ({ browserPath: saved }), check: async ({ executable }) => {
    checks++;
    if (executable === geckoExe) await gate.promise;
    return { ok: true, path: executable, started: true };
  } });
  const server = createServer((request, response) => void handler(request, response));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}${BROWSER_CHECK_ROUTE}`, headers = { 'x-wcu-request': '1' };
  try {
    assert.equal((await fetch(url)).status, 403);
    assert.deepEqual(await (await fetch(url, { headers })).json(), { ok: true, path: geckoExe, exists: true, engine: 'gecko', name: 'Firefox', version: '161.0' });
    saved = chromeExe;
    assert.equal((await (await fetch(url, { headers })).json()).engine, 'chromium');
    assert.equal(checks, 0, 'GET starts nothing');
    assert.deepEqual(await (await fetch(url, { method: 'POST', headers })).json(), { ok: true, path: chromeExe, started: true });
    assert.equal(checks, 1);
    const post = () => fetch(url, { method: 'POST', headers }).then(r => r.json());
    // Deliver each POST before changing the saved path. The first check stays
    // open so a second caller can join it and a different path can start.
    saved = geckoExe;
    let arrived = once(server, 'request');
    const first = post();
    await arrived;
    arrived = once(server, 'request');
    const joined = post();
    await arrived;
    saved = chromeExe;
    arrived = once(server, 'request');
    const other = post();
    await arrived;
    gate.resolve();
    assert.deepEqual((await Promise.all([first, joined, other])).map(r => r.path), [geckoExe, geckoExe, chromeExe]);
    assert.equal(checks, 3, 'Concurrent checks share work only for the same saved path');
  } finally { server.close(); }
  console.log(JSON.stringify({ passed: true, cases: ['inputs', 'gecko', 'policy', 'dll', 'headless-notice', 'chromium', 'blocked', 'route'] }));
} finally { rmSync(root, { recursive: true, force: true }); }
