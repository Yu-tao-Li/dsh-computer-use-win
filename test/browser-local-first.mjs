// A plain new-tab opens in the user's own connected browser first (the
// extension's before remote debugging's, the Windows default browser first),
// and in the DSH browser only when none is connected; dsh:new-tab always
// opens the DSH browser. When the extension is installed or has connected
// before, the result explains the fallback.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BrowserLane, DSH_BROWSER } from '../mcp/browser.mjs';
import { NEW_TAB, isBrowserElementId } from '../mcp/catalog.mjs';
import { EXTENSION_IDS } from '../mcp/browser-extension-install.mjs';

assert.equal(NEW_TAB.exec('new-tab')?.[1], undefined);
assert.equal(NEW_TAB.exec('dsh:new-tab')?.[1], DSH_BROWSER);
assert.equal(NEW_TAB.exec('b1f2e:new-tab')?.[1], 'b1f2e');
assert.ok(isBrowserElementId('dsh:new-tab'), 'dsh:new-tab is a browser call');
assert.equal(NEW_TAB.exec('desktop:new-tab'), null);

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-local-first-'));
const env = { ...process.env };
for (const key of ['WCU_BROWSER_EXTENSION_PIPE', 'WCU_BROWSER_EXTENSION_SEEN_FILE', 'WCU_BROWSER_CDP_URL', 'WCU_BROWSER_BIDI_URL']) delete env[key];
const lane = new BrowserLane({ env: { ...env, WCU_BROWSER_APP: 'firefox' } });
try {
  lane.defaultAppReady = Promise.resolve('chrome'); lane.defaultApp = 'chrome';
  const agent = { key: 'bagent', name: 'Edge (agent)', source: 'agent', status: 'connected', cdp: { closed: false, close() {} } };
  lane.ensureAgent = async () => agent;
  const browser = (key, source, app) => ({ key, name: `${app} (${source})`, source, app, status: 'connected', cdp: { closed: false, close() {} } });
  const edge = browser('bedge', 'extension', 'edge'), chrome = browser('bchrome', 'extension', 'chrome'), remote = browser('bremote', 'user', 'chrome');

  assert.equal(await lane.newTabBrowser(undefined, {}), agent, 'Nothing of the user connected: the DSH browser');
  lane.browsers.set('remote', remote);
  assert.equal(await lane.newTabBrowser(undefined, {}), remote, 'A browser connected through remote debugging comes before the DSH browser');
  lane.browsers.set('edge', edge);
  assert.equal(await lane.newTabBrowser(undefined, {}), edge, 'The extension\'s browser comes before remote debugging');
  lane.browsers.set('chrome', chrome);
  assert.equal(await lane.newTabBrowser(undefined, {}), chrome, 'Of two extension browsers, the Windows default one');
  assert.equal(await lane.newTabBrowser(DSH_BROWSER, {}), agent, 'dsh:new-tab keeps the DSH browser');
  assert.equal(await lane.newTabBrowser('bedge', {}), edge, 'A named browser is used as named');
  await assert.rejects(lane.newTabBrowser('bnone', {}), /BROWSER_TAB_NOT_FOUND/);
  chrome.cdp.closed = true;
  assert.equal(await lane.newTabBrowser(undefined, {}), edge, 'A closed connection is skipped');

  // The listing puts that browser first and says where a plain new-tab opens.
  lane.discover = async () => [...lane.browsers.values()].filter(item => item.status === 'connected' && !item.cdp.closed);
  lane.pages = async () => [];
  lane.bidiBackend = async () => null;
  let listed = (await lane.annotateWindows({ windows: [] })).browserLane;
  assert.deepEqual(listed.browsers.map(item => item.id), ['bedge', 'bremote']);
  assert.match(listed.use, /opens a background tab in the user's own browser edge \(extension\)/);
  assert.match(listed.use, /"dsh:new-tab" opens the separate DSH browser/);
  assert.match(listed.extension.instruction, /a plain "new-tab" opens there/);

  // Only an explicit flag from the extension identifies a foreign lease. Attached alone does not.
  const emptyPages = lane.pages;
  const listedTarget = { type: 'page', targetId: 'test-lease', title: 'Example', url: 'https://example.org/', attached: true };
  for (const flag of [true, false, true, undefined]) {
    edge.cdp.send = async () => ({ targetInfos: [{ ...listedTarget, ...(flag === undefined ? {} : { leasedElsewhere: flag }) }] });
    lane.pages = async b => b === edge ? BrowserLane.prototype.pages.call(lane, b) : [];
    const view = (await lane.annotateWindows({ windows: [] })).browserLane;
    assert.equal(view.browsers[0].tabs[0].leasedElsewhere, flag || undefined);
    assert.match(view.extension.instruction, /leasedElsewhere/);
  }
  const held = lane.getBrowserTarget(edge, listedTarget.targetId);
  edge.cdp.send = async () => { throw Error('Target.attachToTarget: TAB_LEASED_BY_OTHER_SESSION: owner-private-id'); };
  await assert.rejects(lane.session(held), e => e.code === 'TAB_LEASED_BY_OTHER_SESSION' && e.message.includes('new-tab') && !e.message.includes('owner-private-id'));
  assert.equal(held.sessionId, null);
  held.sessionId = 'mock-held';
  edge.cdp.send = async method => { throw new Error(method + ': TAB_LEASED_BY_OTHER_SESSION: owner-private-id'); };
  for (const action of ['activate_window','close_window','send']) {
    const attempt = action === 'send' ? lane.send(held,'Page.navigate',{}) : lane.run(action,{browserTab:held.key},{});
    await assert.rejects(attempt, e => e.code === 'TAB_LEASED_BY_OTHER_SESSION' && e.message.includes('new-tab') && !e.message.includes('owner-private-id'),action);
  }
  held.sessionId = null;
  lane.pages = emptyPages;

  // With a Firefox DSH browser, a plain new-tab still goes to the user's
  // browser; dsh:new-tab goes to Firefox as its own new-tab.
  const calls = [];
  lane.bidiBackend = async () => ({ run: async (action, args) => { calls.push(['bidi', args.elementId]); return { meta: { ok: true } }; }, annotateWindows: async () => ({ browserLane: { browsers: [], use: 'Firefox use' } }) });
  lane.runPage = async (action, args) => { calls.push(['cdp', args.elementId]); return { meta: { ok: true } }; };
  await lane.run('set_value', { elementId: 'new-tab', value: 'https://example.com' }, {});
  await lane.run('set_value', { elementId: 'dsh:new-tab', value: 'https://example.com' }, {});
  assert.deepEqual(calls, [['cdp', 'new-tab'], ['bidi', 'new-tab']]);
  listed = (await lane.annotateWindows({ windows: [] })).browserLane;
  assert.match(listed.use, /user's own browser/, 'Firefox\'s listing text does not hide the user\'s browser');

  // Nothing of the user connected: Firefox opens the tab and explains the
  // fallback only when the extension is installed or has connected before.
  edge.status = 'disconnected'; remote.status = 'disconnected'; calls.length = 0;
  const seen = path.join(root, 'seen.json');
  lane.env = { ...lane.env, LOCALAPPDATA: root, WCU_BROWSER_EXTENSION_PIPE: 'pipe-for-test', WCU_BROWSER_EXTENSION_SEEN_FILE: seen };
  let result = await lane.run('set_value', { elementId: 'new-tab', value: 'https://example.com' }, {});
  assert.deepEqual(calls, [['bidi', 'new-tab']]);
  assert.equal(result.meta.note, undefined, 'An extension that was never installed leaves nothing to explain');
  await writeFile(seen, JSON.stringify({ edge: { at: '2026-12-04T00:00:00.000Z' } }));
  result = await lane.run('set_value', { elementId: 'new-tab', value: 'https://example.com' }, {});
  assert.match(result.meta.note, /not connected now/);
  result = await lane.run('set_value', { elementId: 'dsh:new-tab', value: 'https://example.com' }, {});
  assert.equal(result.meta.note, undefined, 'Asking for the DSH browser needs no explanation');
  const profile = path.join(root, 'Microsoft', 'Edge', 'User Data', 'Default');
  await mkdir(profile, { recursive: true });
  await writeFile(path.join(profile, 'Preferences'), JSON.stringify({
    extensions: { settings: { [EXTENSION_IDS[0]]: { path: root, state: 1 } } },
  }));
  lane.env = { ...lane.env, WCU_BROWSER_EXTENSION_SEEN_FILE: path.join(root, 'not-connected-yet.json') };
  result = await lane.run('set_value', { elementId: 'new-tab', value: 'https://example.com' }, {});
  assert.match(result.meta.note, /not connected now/, 'An installed extension that never connected still explains the fallback');
  lane.env = { ...lane.env, WCU_BROWSER_EXTENSION_PIPE: undefined };
  assert.deepEqual(await lane.localFallbackNote(), {}, 'With the extension switched off, nothing to explain');

  lane.bidiBackend = async () => null;
  listed = (await lane.annotateWindows({ windows: [] })).browserLane;
  assert.match(listed.use, /starts the DSH browser on demand/);
  console.log(JSON.stringify({ passed: true, localFirst: true, extensionBeforeRemote: true, defaultBrowserFirst: true, dshNewTab: true, firefoxDshBrowser: true, fallbackNote: true }));
} finally { lane.close(); }
