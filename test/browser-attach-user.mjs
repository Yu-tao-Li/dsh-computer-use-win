import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import http from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { BrowserLane } from '../mcp/browser.mjs';
import { bridgeConfig } from '../mcp/dsh-plugin.mjs';
import { normalizeSettings, toolSelectionKey, browserRoutingInstructions } from '../mcp/settings.mjs';

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-attach-'));
const profile = app => path.join(root, app === 'chrome' ? 'Google/Chrome/User Data' : 'Microsoft/Edge/User Data');
for (const app of ['chrome','edge']) await mkdir(profile(app), { recursive: true });
const portFile = (app, port, route = 'fixture') => writeFile(path.join(profile(app), 'DevToolsActivePort'), `${port}\n/devtools/browser/${route}`);
let handshakes = 0;
const sockets = new Set();
const held = net.createServer(socket => { handshakes++; sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
await new Promise(resolve => held.listen(0, '127.0.0.1', resolve));
await portFile('chrome', held.address().port); await portFile('edge', held.address().port, 'edge');
const env = { ...process.env, LOCALAPPDATA: root, WCU_BROWSER_APP: 'chrome', WCU_BROWSER_ATTACH_USER: '1', WCU_BROWSER_ATTACH_TIMEOUT_MS: '200' };
const selectedEdgeEnv = { ...env, WCU_BROWSER_ATTACH_APP: 'edge' };
  const explicitEdge = new BrowserLane({env:selectedEdgeEnv});
  try { assert.equal((await explicitEdge.userCandidate())?.app,'edge','The fallback uses the explicit browser independently of the dedicated choice'); } finally { explicitEdge.close(); }
delete env.WCU_BROWSER_CDP_URL;
const lane = new BrowserLane({ env });
// The Windows default browser is read from the registry; tests set it.
lane.defaultAppReady = Promise.resolve('chrome');
try {
  // Remote debugging offers the user's browser in which it is turned on, the
  // Windows default one first; which browser DSH starts plays no part.
  for (const [defaultApp, app, expected] of [['edge','chrome','edge'], ['chrome','firefox','chrome'], ['firefox','edge','chrome'], [null,'custom','chrome']]) {
    const probe = new BrowserLane({ env: { ...env, WCU_BROWSER_APP: app } });
    probe.defaultAppReady = Promise.resolve(defaultApp);
    try { assert.equal((await probe.userCandidate())?.name, expected + ' (user)', `default ${defaultApp}, DSH browser ${app}`); }
    finally { probe.close(); }
  }
  assert.equal(bridgeConfig({ browserAttachUser: true }).env.WCU_BROWSER_ATTACH_USER, '1');
  assert.equal(normalizeSettings({ browserAttachUser: true, browserApp: 'firefox' }).browserAttachUser, true, 'Firefox as the DSH browser leaves remote debugging alone');
  assert.equal(normalizeSettings({ browserAttachUser: true, desktopTarget: 'hyperv' }).browserAttachUser, false, 'A VM work mode cannot reach the user\'s browser');
  assert.notEqual(toolSelectionKey({}), toolSelectionKey({ browserAttachUser: true }));
  assert.match(browserRoutingInstructions({ browserAttachUser: true }), /Only operate tabs the user mentioned/);
  assert.match(browserRoutingInstructions({ browserAttachUser: true }), /without connecting or asking again/);
  const listed = (await lane.annotateWindows({ windows: [] })).browserLane;
  assert.equal(handshakes, 0); assert.equal(listed.browsers.length, 1);
  assert.match(listed.browsers[0].name, /chrome/); assert.equal(listed.browsers[0].status, 'available');
  const key = listed.browsers[0].id, args = { elementId: key + ':connect', value: 'connect' };
  // Wait until the fixture actually accepts the connection before testing
  // concurrency or cancellation. A failed attach must also end the wait.
  async function startAttach(request) {
    const accepted = once(held, 'connection', { signal: AbortSignal.timeout(5000) });
    const result = lane.run('set_value', args, request);
    await Promise.race([accepted, result]);
    return { result };
  }
  const { result: pending } = await startAttach({});
  assert.equal(handshakes, 1);
  await assert.rejects(lane.run('set_value',args,{}),/BROWSER_ATTACH_IN_PROGRESS/);
  assert.equal(handshakes,1,'Concurrent explicit requests cannot stack consent prompts');
  assert.equal((await lane.annotateWindows({ windows: [] })).browserLane.browsers[0].status, 'waitingForPermission');
  await assert.rejects(pending, /No automatic retry/);
  for (let i = 0; i < 3; i++) await lane.annotateWindows({ windows: [] });
  assert.equal(handshakes, 1, 'Listing after timeout must not repeat the handshake');
  assert.equal((await lane.annotateWindows({ windows: [] })).browserLane.browsers[0].status, 'timedOut');
  await assert.rejects(lane.run('set_value', args, {})); assert.equal(handshakes, 2, 'An explicit retry makes one new handshake');
  const request = {};
  const { result: cancelled } = await startAttach(request);
  assert.equal(handshakes, 3, 'Cancellation exercises a pending handshake');
  request.cancelled = true;
  await assert.rejects(cancelled, /COMPUTER_USE_CANCELLED/);
  const count = handshakes; await lane.annotateWindows({ windows: [] }); assert.equal(handshakes, count);
  await portFile('chrome', held.address().port, 'changed-after-restart');
  assert.equal((await lane.userCandidate()).key, key);
  assert.match((await lane.userCandidate()).url, /changed-after-restart$/);
  await portFile('chrome', 70000); assert.match((await lane.userCandidate()).name, /edge/, 'A broken file falls through to the next browser');
  await portFile('edge', 0); assert.equal(await lane.userCandidate(), null);
  await portFile('chrome', held.address().port, 'changed-after-restart'); await portFile('edge', held.address().port, 'edge');
  const off = new BrowserLane({ env: { ...env, WCU_BROWSER_ATTACH_USER: '0' } });
  try { assert.equal(await off.userCandidate(), null); } finally { off.close(); }
} finally { lane.close(); for (const socket of sockets) socket.destroy(); await new Promise(r => held.close(r)); }

// A real, task-owned headless browser behind a counted TCP proxy. It models
// the consent-success case without touching the user's actual profile.
const owner = new BrowserLane({ env: { ...process.env, WCU_BROWSER_HEADLESS: '1', WCU_BROWSER_SIGNIN:'1', WCU_BROWSER_PROFILE: path.join(root, 'agent'), WCU_BROWSER_APP: 'chrome', WCU_BROWSER_ATTACH_USER: '0' } });
let proxy, user, site;
const proxySockets = new Set(); let connections = 0;
try {
  const browser = await owner.ensureAgent({}); const endpoint = new URL(browser.url);
  const pipeMatch = browser.url.startsWith('ws+pipe://') ? /^\/devtools\/pipe\/([a-z0-9._-]+)(\/devtools\/.*)$/i.exec(endpoint.pathname) : null;
  proxy = net.createServer(socket => { connections++; proxySockets.add(socket); const upstream = pipeMatch ? net.connect(`\\\\.\\pipe\\${pipeMatch[1]}`) : net.connect(Number(endpoint.port), '127.0.0.1'); proxySockets.add(upstream); socket.pipe(upstream).pipe(socket); socket.on('error', () => upstream.destroy()); upstream.on('error', () => socket.destroy()); });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  await writeFile(path.join(profile('chrome'), 'DevToolsActivePort'), `${proxy.address().port}\n${pipeMatch ? pipeMatch[2] : endpoint.pathname}`);
  site = http.createServer((request, response) => response.end('<!doctype html><title>User attach fixture</title><h1>Fixture</h1>'));
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${site.address().port}/?token=fixture#fragment`;
  await owner.openTab(browser.key, url, {});
  const userTabsFile = path.join(root, 'user-tabs.json');
  user = new BrowserLane({ env: { ...env, WCU_BROWSER_ATTACH_TIMEOUT_MS: '3000', WCU_USER_TABS_FILE: userTabsFile } });
  user.defaultAppReady = Promise.resolve('chrome');
  const first = (await user.annotateWindows({ windows: [] })).browserLane.browsers[0];
  assert.equal(connections, 0);
  await user.run('set_value', { elementId: first.connect, value: 'connect' }, {});
  assert.equal(connections, 1);
  // A later conversation of the same server finds it connected and is told
  // not to ask the user to allow it again.
  const attached = (await user.annotateWindows({ windows: [] })).browserLane;
  assert.equal(attached.browsers[0].status, 'connected');
  assert.equal(attached.browsers[0].connect, undefined);
  assert.equal(attached.attachUser.connected, true);
  assert.doesNotMatch(attached.attachUser.instruction, /Ask the user to allow/);
  await user.run('set_value', { elementId: first.connect, value: 'connect' }, {});
  assert.equal(connections,1,'An established connection is reused without a handshake');
  await assert.rejects(user.run('set_value',{elementId:first.connect,value:'connect'},{cancelled:true}),/COMPUTER_USE_CANCELLED/);
  assert.ok((await browser.cdp.send('Browser.getVersion')).product);
  let listed = (await user.annotateWindows({ windows: [] })).browserLane.browsers[0];
  assert.ok(listed.tabs.every(tab => !tab.url.includes('token=') && !tab.url.includes('#')));
  const existingTab = listed.tabs.find(tab => tab.url.startsWith(`http://127.0.0.1:${site.address().port}`));
  assert.ok(existingTab, 'Existing user tab is listed');
  assert.equal(JSON.parse(await readFile(userTabsFile, 'utf8')).tabs[existingTab.id]?.approved, false);
  await assert.rejects(user.run('snapshot', { browserTab: existingTab.id }, {}), /WCU_APPROVAL_REQUIRED/);
  await user.run('snapshot', { browserTab: existingTab.id }, { policyApproved: true });
  assert.equal(JSON.parse(await readFile(userTabsFile, 'utf8')).tabs[existingTab.id]?.approved, true);
  await user.run('set_value', { elementId: first.id + ':new-tab', value: url }, {});
  listed = (await user.annotateWindows({ windows: [] })).browserLane.browsers[0];
  assert.ok(listed.tabs.some(tab => tab.url.includes('token=')), 'Tabs DSH opened can retain their full URL');
  // The browser drops the connection (it quits, or debugging is stopped
  // there): the listing says so and connecting again makes one new handshake.
  for (const socket of proxySockets) socket.destroy();
  let dropped;
  for (const until = Date.now() + 5000; Date.now() < until; await new Promise(r => setTimeout(r, 50))) {
    dropped = (await user.annotateWindows({ windows: [] })).browserLane;
    if (dropped.browsers[0].connect) break;
  }
  assert.equal(dropped.browsers[0].status, 'disconnected');
  assert.equal(dropped.browsers[0].connect, first.connect);
  assert.equal(dropped.attachUser.connected, undefined);
  assert.match(dropped.attachUser.instruction, /Ask the user to allow/);
  assert.equal(connections, 1, 'Listing after a dropped connection makes no handshake');
  await user.run('set_value', { elementId: first.connect, value: 'connect' }, {});
  assert.equal(connections, 2);
  assert.equal((await user.annotateWindows({ windows: [] })).browserLane.browsers[0].status, 'connected');
  await user.shutdown();
  assert.ok((await browser.cdp.send('Browser.getVersion')).product, 'Disconnecting must leave the user browser running');
  console.log(JSON.stringify({ passed: true, listMakesNoHandshake: true, explicitSingleHandshake: true, timeoutNoRetry: true, cancellation: true, debuggingBrowserFound: true, endpointReload: true, realBrowserSuccess: true, userBrowserSurvives: true, queryRedaction: true, connectedNeedsNoNewAllow: true, droppedShowsDisconnected: true, root }));
} finally {
  user?.close(); await owner.shutdown(); for (const socket of proxySockets) socket.destroy();
  if (proxy) await new Promise(resolve => proxy.close(resolve)); if (site) await new Promise(resolve => site.close(resolve));
}
