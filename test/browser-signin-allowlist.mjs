// Per-site isolated persistent sign-ins (#133): policy normalization,
// subdomains vs exact matching, multi-profile isolation, full navigation &
// popup confinement with 0 leaked requests, multi-server conflict handling,
// legacy profile preservation, and safe inspection/clearing API.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import {
  effectiveSignInPolicyKey,
  getRegistrableDomain,
  isPublicSuffix,
  isSignInPolicyTightening,
  isUrlAllowedInSiteScope,
  matchSignInSite,
  normalizeSignInSite,
  normalizeSignInSites,
  parseSignInSitesEnv,
  parseSignInSitesInput,
  safeDisplayOrigin,
  shouldBlockSubresourceInSiteScope,
} from '../mcp/browser-signin-policy.mjs';
import {
  clearKeptProfiles,
  createBrowserSignInHandler,
  inspectKeptProfiles,
  SITE_PROFILE_META_FILE,
} from '../mcp/browser-signin-store.mjs';
import { acquireProfileLock } from '../mcp/browser-profile-lock.mjs';
import { BidiBrowserLane } from '../mcp/browser-bidi.mjs';
import { installHostPolicy, isBrowserSignInGatedCall } from '../mcp/policy.mjs';
import { browserRoutingInstructions, normalizeSettings, repairStaleSettings, toolSelectionKey } from '../mcp/settings.mjs';
import { McpTestClient } from './mcp-test-client.mjs';

// 1. Unit tests for domain normalization, matching, and fail-closed boundaries
{
  assert.deepEqual(normalizeSignInSite('GitHub.COM.'), { ok: true, site: 'github.com' });
  assert.deepEqual(normalizeSignInSite('https://Docs.GitHub.com/en/get-started?x=1#top'), { ok: true, site: 'docs.github.com' });
  assert.deepEqual(normalizeSignInSite('*.example.org'), { ok: true, site: 'example.org' });
  assert.deepEqual(normalizeSignInSite('http://site-a.localhost:8080/page'), { ok: true, site: 'site-a.localhost' });

  for (const [bad, expectedReason] of [
    ['', 'empty'],
    ['http://github.com', 'scheme'],
    ['ftp://github.com', 'scheme'],
    ['file:///C:/Windows', 'scheme'],
    ['javascript:alert(1)', 'scheme'],
    ['127.0.0.1', 'ip'],
    ['192.168.1.10', 'ip'],
    ['[::1]', 'ip'],
    ['com', 'singleLabel'],
    ['localhost', 'singleLabel'],
    ['com.cn', 'publicSuffix'],
    ['co.uk', 'publicSuffix'],
    ['github.io', 'publicSuffix'],
    ['pages.dev', 'publicSuffix'],
    ['duckdns.org', 'publicSuffix'],
    ['s3.amazonaws.com', 'publicSuffix'],
    ['eu.org', 'publicSuffix'],
    ['blogspot.com', 'publicSuffix'],
    ['foo.ck', 'publicSuffix'],
    ['https://example.com:8443/app', 'port'],
    ['user:pass@github.com', 'credentials'],
    ['https://user:pass@github.com', 'credentials'],
    ['a*b.example.com', 'wildcard'],
  ]) {
    const res = normalizeSignInSite(bad);
    assert.equal(res.ok, false, `Expected reject for ${bad}: ${JSON.stringify(res)}`);
    assert.equal(res.reason, expectedReason, `Expected reason ${expectedReason} for ${bad}, got ${res.reason}`);
  }
  // Official Mozilla PSL private tenant hosts & exception rules are accepted
  assert.deepEqual(normalizeSignInSite('a.duckdns.org'), { ok: true, site: 'a.duckdns.org' });
  assert.deepEqual(normalizeSignInSite('www.ck'), { ok: true, site: 'www.ck' });
  assert.deepEqual(normalizeSignInSite('https://example.com:443/default-port'), { ok: true, site: 'example.com' });
  assert.equal(isPublicSuffix('duckdns.org'), true);
  assert.equal(getRegistrableDomain('a.duckdns.org'), 'a.duckdns.org');
  assert.notEqual(getRegistrableDomain('a.duckdns.org'), getRegistrableDomain('b.duckdns.org'));
  assert.equal(safeDisplayOrigin('https://secret.example.com/private/token?a=1#h'), 'https://secret.example.com');
  assert.equal(shouldBlockSubresourceInSiteScope('http://sub.site-a.localhost:8080/api', { site: 'site-a.localhost', sites: ['site-a.localhost'], match: 'exact' }).blocked, true);
  assert.equal(shouldBlockSubresourceInSiteScope('http://site-b.localhost:8080/api', { site: 'site-a.localhost', sites: ['site-a.localhost', 'site-b.localhost'], match: 'subdomains' }).blocked, true);
  assert.equal(shouldBlockSubresourceInSiteScope('https://cdn.jsdelivr.net/npm/x.js', { site: 'site-a.localhost', sites: ['site-a.localhost'], match: 'exact' }).blocked, false);

  assert.deepEqual(
    normalizeSignInSites(['https://GitHub.com/login', 'github.com', 'docs.github.com']),
    ['github.com', 'docs.github.com']
  );
  assert.throws(() => normalizeSignInSites('github.com'));
  assert.throws(() => normalizeSignInSites(Array.from({ length: 65 }, (_, i) => `s${i}.example.com`)));

  const parsedInput = parseSignInSitesInput('github.com, https://notion.so/home; bad, com.cn');
  assert.deepEqual(parsedInput.sites, ['github.com', 'notion.so']);
  assert.equal(parsedInput.invalid.length, 2);

  assert.deepEqual(parseSignInSitesEnv('{malformed json'), []);
  assert.deepEqual(parseSignInSitesEnv(''), []);
  assert.deepEqual(parseSignInSitesEnv('["github.com","http://evil.com","com.cn"]'), ['github.com']);

  // Public domains require https:; http:// never matches persistent profiles.
  assert.equal(matchSignInSite('https://github.com/settings', { sites: ['github.com'], match: 'subdomains' }), 'github.com');
  assert.equal(matchSignInSite('https://gist.github.com/a', { sites: ['github.com'], match: 'subdomains' }), 'github.com');
  assert.equal(matchSignInSite('http://github.com/settings', { sites: ['github.com'], match: 'subdomains' }), null);
  assert.equal(matchSignInSite('https://evilgithub.com/', { sites: ['github.com'], match: 'subdomains' }), null);

  // Exact mode excludes subdomains.
  assert.equal(matchSignInSite('https://github.com/', { sites: ['github.com'], match: 'exact' }), 'github.com');
  assert.equal(matchSignInSite('https://gist.github.com/', { sites: ['github.com'], match: 'exact' }), null);

  // Most-specific rule wins and isolates admin.example.com from example.com.
  const multi = ['example.com', 'admin.example.com'];
  assert.equal(matchSignInSite('https://admin.example.com/panel', { sites: multi, match: 'subdomains' }), 'admin.example.com');
  assert.equal(matchSignInSite('https://www.example.com/', { sites: multi, match: 'subdomains' }), 'example.com');
  assert.deepEqual(
    isUrlAllowedInSiteScope('https://admin.example.com/panel', { site: 'example.com', sites: multi, match: 'subdomains' }),
    { allowed: false, matchedSite: 'admin.example.com' }
  );
  assert.deepEqual(
    isUrlAllowedInSiteScope('https://www.example.com/home', { site: 'example.com', sites: multi, match: 'subdomains' }),
    { allowed: true, matchedSite: 'example.com' }
  );

  // Settings schema & toolSelectionKey integration
  const defaults = normalizeSettings({});
  assert.equal(defaults.browserSignInMode, 'all');
  assert.equal(defaults.browserSignInMatch, 'subdomains');
  assert.deepEqual(defaults.browserSignInSites, []);
  const keyA = toolSelectionKey({ browserSignIn: true, browserSignInMode: 'allowlist', browserSignInMatch: 'subdomains', browserSignInSites: ['github.com'] });
  const keyB = toolSelectionKey({ browserSignIn: true, browserSignInMode: 'allowlist', browserSignInMatch: 'exact', browserSignInSites: ['github.com'] });
  const keyC = toolSelectionKey({ browserSignIn: true, browserSignInMode: 'allowlist', browserSignInMatch: 'subdomains', browserSignInSites: ['notion.so'] });
  assert.notEqual(keyA, keyB);
  assert.notEqual(keyA, keyC);

  const repaired = repairStaleSettings({ browserSignInMode: 'bogus', browserSignInMatch: 'bogus', browserSignInSites: ['github.com', 'com.cn'] });
  assert.equal(repaired.value.browserSignInMode, undefined);
  assert.equal(repaired.value.browserSignInMatch, undefined);
  assert.deepEqual(repaired.value.browserSignInSites, ['github.com']);

  // Model prompt privacy: never inject user's private allowlist domains into model instructions,
  // and direct external URL opens to dsh:new-tab (not personal browser new-tab).
  const promptInstr = browserRoutingInstructions({
    browserEnabled: true,
    browserSignIn: true,
    browserSignInMode: 'allowlist',
    browserSignInMatch: 'exact',
    browserSignInSites: ['internal-secret-corp.example'],
  });
  assert.equal(promptInstr.includes('internal-secret-corp.example'), false, 'Allowlist domains must not leak into model instructions');
  assert.ok(promptInstr.includes('"dsh:new-tab"'), 'Routing instructions must recommend dsh:new-tab for external isolated opens');

  // Synchronous policy tightening gate in mcp/policy.mjs (pre-execute & execute)
  assert.equal(isBrowserSignInGatedCall('windows_computer_use_set_value', { elementId: 'new-tab', value: 'https://example.com' }), true);
  assert.equal(isBrowserSignInGatedCall('windows_computer_use_list_windows', {}), true);
  assert.equal(isBrowserSignInGatedCall('windows_computer_use_click', { nativeWindowHandle: 123 }), false);
  {
    let pending = true;
    const hooks = {};
    const fakeCtx = { on: (name, fn) => { hooks[name] = fn; return () => {}; } };
    installHostPolicy(fakeCtx, { browserSignInPending: () => pending });
    const preDenied = await hooks['tools/pre-execute'](
      { name: 'windows_computer_use_set_value', arguments: JSON.stringify({ elementId: 'new-tab', value: 'https://github.com' }) },
      async () => ({ kind: 'allow' })
    );
    assert.equal(preDenied.kind, 'deny');
    assert.match(preDenied.reason, /WCU_BROWSER_SIGNIN_APPLYING/);
    const preDesktopOk = await hooks['tools/pre-execute'](
      { name: 'windows_computer_use_click', arguments: JSON.stringify({ nativeWindowHandle: 123 }) },
      async () => ({ kind: 'allow' })
    );
    assert.equal(preDesktopOk.kind, 'allow');
    await assert.rejects(
      () => hooks['tools/execute'](
        { name: 'windows_computer_use_click', arguments: JSON.stringify({ browserTab: 't1', elementId: 't1:1' }) },
        async () => ({ ok: true })
      ),
      /WCU_BROWSER_SIGNIN_APPLYING/
    );
    pending = false;
    const preAllowed = await hooks['tools/pre-execute'](
      { name: 'windows_computer_use_set_value', arguments: JSON.stringify({ elementId: 'new-tab', value: 'https://github.com' }) },
      async () => ({ kind: 'allow' })
    );
    assert.equal(preAllowed.kind, 'allow');
  }

  // Effective sign-in policy key alignment with toolSelectionKey (regression for
  // allowlist -> off -> restore-defaults permanent lockout) & real dsh-plugin.mjs
  // settings-save -> bridge-apply lifecycle test.
  {
    const offAllowlist = normalizeSettings({ browserEnabled: true, browserSignIn: false, browserSignInMode: 'allowlist', browserSignInMatch: 'exact', browserSignInSites: ['site-a.localhost'] });
    const offDefaults = normalizeSettings({ browserEnabled: true, browserSignIn: false, browserSignInMode: 'all', browserSignInMatch: 'subdomains', browserSignInSites: [] });
    assert.equal(toolSelectionKey(offAllowlist), toolSelectionKey(offDefaults));
    assert.equal(effectiveSignInPolicyKey(offAllowlist), effectiveSignInPolicyKey(offDefaults), 'Off allowlist and off defaults must produce identical effective sign-in policy keys');
    assert.equal(isSignInPolicyTightening(offAllowlist, offDefaults), false);

    const allWithHiddenSites = normalizeSettings({ browserEnabled: true, browserSignIn: true, browserSignInMode: 'all', browserSignInMatch: 'exact', browserSignInSites: ['site-a.localhost'] });
    const allDefaults = normalizeSettings({ browserEnabled: true, browserSignIn: true, browserSignInMode: 'all', browserSignInMatch: 'subdomains', browserSignInSites: [] });
    assert.equal(toolSelectionKey(allWithHiddenSites), toolSelectionKey(allDefaults));
    assert.equal(effectiveSignInPolicyKey(allWithHiddenSites), effectiveSignInPolicyKey(allDefaults));
    assert.equal(isSignInPolicyTightening(allDefaults, normalizeSettings({ browserEnabled: true, browserSignIn: true, browserSignInMode: 'allowlist', browserSignInSites: ['site-a.localhost'] })), true);

    // Real dsh-plugin.mjs apply() settings-save -> bridge-apply -> policy gate integration
    const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-dsh-apply-'));
    const pkgDir = path.join(fixtureRoot, 'pkg');
    const peerDir = path.join(pkgDir, 'node_modules', '@deepseek-ai');
    const fakeBridgeDir = path.join(peerDir, 'dsh-mcp-client');
    const cleanups = [];
    try {
      await mkdir(fakeBridgeDir, { recursive: true });
      await cp(path.join(import.meta.dirname, '../mcp'), path.join(pkgDir, 'mcp'), { recursive: true });
      await symlink(path.join(import.meta.dirname, '../scripts'), path.join(pkgDir, 'scripts'), 'junction');
      await cp(path.join(import.meta.dirname, '../package.json'), path.join(pkgDir, 'package.json'));
      await writeFile(path.join(fakeBridgeDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-mcp-client', version: '0.2.2', type: 'module', main: './index.mjs' }));
      await writeFile(path.join(fakeBridgeDir, 'index.mjs'), 'export default function fakeBridge() {}\n');
      for (const peer of ['schemastery', 'cosmokit']) {
        await symlink(path.join(import.meta.dirname, '../node_modules/@deepseek-ai', peer), path.join(peerDir, peer), 'junction');
      }
      const adapter = await import(pathToFileURL(path.join(pkgDir, 'mcp/dsh-plugin.mjs')).href);

      let storedCfg = normalizeSettings({ browserEnabled: true, browserSignIn: true, browserSignInMode: 'allowlist', browserSignInMatch: 'subdomains', browserSignInSites: ['site-a.localhost'] });
      let watchCb = null;
      const hooks = new Map();
      const routes = new Map();
      let nextBridgeControl = null;
      const bridgeCalls = [];

      const fakeCtx = {
        logger: { info() {}, warn() {}, error() {}, debug() {} },
        fiber: { entry: { options: { id: 'wincu-test', config: storedCfg } } },
        get: () => undefined,
        effect: fn => { const undo = fn(); if (typeof undo === 'function') cleanups.push(undo); },
        on: (name, fn) => {
          if (!hooks.has(name)) hooks.set(name, []);
          hooks.get(name).push(fn);
          return () => {};
        },
        inject: (deps, cb) => {
          if (deps.includes('webServer')) {
            cb({
              logger: fakeCtx.logger,
              get: () => undefined,
              effect: fakeCtx.effect,
              webServer: {
                port: 7777,
                register: ({ path: routePath, handler }) => { routes.set(routePath, handler); return () => routes.delete(routePath); },
              },
            });
          } else if (deps.includes('settings')) {
            cb({
              effect: fakeCtx.effect,
              on: () => {},
              settings: {
                register: (_ns, _schema, _opts) => ({
                  get: () => storedCfg,
                  update: async patch => { storedCfg = normalizeSettings({ ...storedCfg, ...patch }); if (watchCb) await watchCb(storedCfg); },
                  watch: cbFn => { watchCb = cbFn; return () => { watchCb = null; }; },
                }),
              },
            });
          }
        },
        plugin: (_bridge, options) => {
          bridgeCalls.push(options);
          const ctrl = nextBridgeControl;
          nextBridgeControl = null;
          let disposed = false;
          const p = ctrl
            ? new Promise((resolve, reject) => { ctrl.resolve = () => resolve({ ok: true }); ctrl.reject = reject; })
            : Promise.resolve({ ok: true });
          p.dispose = async () => { disposed = true; };
          p.await = async () => {};
          p.isDisposed = () => disposed;
          return p;
        },
      };

      await adapter.apply(fakeCtx, storedCfg);
      const runPre = async (toolName, toolArgs) => {
        const list = hooks.get('tools/pre-execute') ?? [];
        let idx = 0;
        const next = async () => idx < list.length ? list[idx++]({ name: toolName, arguments: JSON.stringify(toolArgs) }, next) : { kind: 'allow' };
        return next();
      };
      const runExec = async (toolName, toolArgs) => {
        const list = hooks.get('tools/execute') ?? [];
        let idx = 0;
        const next = async () => idx < list.length ? list[idx++]({ name: toolName, arguments: JSON.stringify(toolArgs) }, next) : { ok: true };
        return next();
      };
      const getSignInStatus = async () => {
        const h = routes.get('/dsh-computer-use-win/api/browser-signin');
        const req = new (await import('node:events')).EventEmitter();
        req.method = 'GET';
        req.headers = { host: '127.0.0.1:7777', 'x-wcu-request': '1' };
        req.socket = { remoteAddress: '127.0.0.1' };
        let body;
        const res = { writeHead() {}, end: t => { body = JSON.parse(t); } };
        const p = h(req, res);
        req.emit('end');
        await p;
        return body;
      };

      assert.equal((await getSignInStatus()).applying, false);
      assert.equal((await runPre('windows_computer_use_list_windows', {})).kind, 'allow');

      // Repro Codex Round 2 P1: allowlist -> turn off browserSignIn -> restore defaults.
      storedCfg = normalizeSettings({ ...storedCfg, browserSignIn: false });
      await watchCb(storedCfg);
      assert.equal((await getSignInStatus()).applying, false, 'Turning off browserSignIn settles cleanly');
      const callsBeforeRestore = bridgeCalls.length;
      storedCfg = normalizeSettings({ ...storedCfg, browserSignIn: false, browserSignInMode: 'all', browserSignInMatch: 'subdomains', browserSignInSites: [] });
      await watchCb(storedCfg);
      assert.equal(bridgeCalls.length, callsBeforeRestore, 'Restoring hidden allowlist defaults while browserSignIn=false does not force a bridge restart');
      assert.equal((await getSignInStatus()).applying, false, 'Restore defaults while browserSignIn=false must NOT lock applying=true');
      assert.equal((await runPre('windows_computer_use_list_windows', {})).kind, 'allow', 'list_windows must remain allowed after restore defaults');
      assert.equal((await runExec('windows_computer_use_set_value', { elementId: 'new-tab', value: 'https://example.com' })).ok, true);

      // Re-enable in 'all' mode, then tighten all -> allowlist while pausing/failing bridge restart
      storedCfg = normalizeSettings({ ...storedCfg, browserSignIn: true, browserSignInMode: 'all' });
      await watchCb(storedCfg);
      assert.equal((await getSignInStatus()).applying, false);

      const failCtrl = {};
      nextBridgeControl = failCtrl;
      storedCfg = normalizeSettings({ ...storedCfg, browserSignIn: true, browserSignInMode: 'allowlist', browserSignInSites: ['site-a.localhost'] });
      const tightenPromise = watchCb(storedCfg);
      for (let i = 0; i < 40 && !failCtrl.reject; i++) await delay(15);
      assert.ok(failCtrl.reject, 'Tightening bypasses 700ms settle delay and invokes bridge replacement immediately');
      assert.equal((await getSignInStatus()).applying, true, 'API reports applying=true during tightening bridge swap');
      const blockedPre = await runPre('windows_computer_use_set_value', { elementId: 'new-tab', value: 'https://site-a.localhost' });
      assert.equal(blockedPre.kind, 'deny');
      assert.match(blockedPre.reason, /WCU_BROWSER_SIGNIN_APPLYING/);
      assert.equal((await runPre('windows_computer_use_list_windows', {})).kind, 'deny');
      await assert.rejects(() => runExec('windows_computer_use_list_windows', {}), /WCU_BROWSER_SIGNIN_APPLYING/);
      await assert.rejects(() => runExec('windows_computer_use_health', {}), /WCU_DESKTOP_SWITCHING/);

      // Bridge failure stays fail-closed until a subsequent restart succeeds
      failCtrl.reject(new Error('Simulated bridge failure'));
      await tightenPromise.catch(() => {});
      assert.equal((await getSignInStatus()).applying, true, 'Failed tightening bridge stays fail-closed (applying=true)');
      assert.equal((await runPre('windows_computer_use_set_value', { elementId: 'new-tab', value: 'https://site-a.localhost' })).kind, 'deny');

      // Retry succeeds -> gate clears cleanly
      await watchCb(storedCfg);
      assert.equal((await getSignInStatus()).applying, false, 'Successful retry clears applying gate');
      assert.equal((await runPre('windows_computer_use_list_windows', {})).kind, 'allow');
      assert.equal((await runPre('windows_computer_use_set_value', { elementId: 'new-tab', value: 'https://site-a.localhost' })).kind, 'allow');
    } finally {
      for (const fn of cleanups) { try { fn(); } catch {} }
      await rm(fixtureRoot, { recursive: true, force: true }).catch(() => {});
    }
  }

  // Firefox BiDi fails closed when allowlist mode is requested.
  const bidi = new BidiBrowserLane({ env: { WCU_BROWSER_SIGNIN: '1', WCU_BROWSER_SIGNIN_MODE: 'allowlist', WCU_BROWSER_SIGNIN_SITES: '["github.com"]' } });
  await assert.rejects(() => bidi.ensure(), /BROWSER_SIGNIN_ALLOWLIST_UNSUPPORTED_IN_FIREFOX/);
  bidi.close();
}

// 2. Live Chromium end-to-end tests over real MCP server.mjs
const hits = [];
const server = http.createServer((req, res) => {
  const hostHeader = String(req.headers.host ?? '').toLowerCase();
  const host = hostHeader.split(':')[0];
  const port = server.address()?.port ?? 0;
  const bodyChunks = [];
  req.on('data', chunk => bodyChunks.push(chunk));
  req.on('end', () => {
    const bodyText = Buffer.concat(bodyChunks).toString('utf8');
    hits.push({ host, url: req.url, method: req.method, cookie: req.headers.cookie ?? '', body: bodyText });
    if (req.url === '/sw.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
      res.end('self.addEventListener("install",()=>self.skipWaiting());self.addEventListener("activate",e=>e.waitUntil(self.clients.claim()));');
      return;
    }
    if (req.url === '/set') {
      const domainAttr = host === 'site-a.localhost' ? '; Domain=site-a.localhost' : '';
      res.setHeader('set-cookie', [
        `who=${host}-signed; Path=/; Max-Age=3600${domainAttr}`,
        `visit=${host}-sess; Path=/${domainAttr}`,
      ]);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><title>set-${host}</title><h1>setting</h1><p id="status">pending</p><script>(async()=>{try{
        localStorage.setItem('lsKey', ${JSON.stringify(host + '-ls')});
        await new Promise((resolve, reject) => {
          const open = indexedDB.open('wcu_test_db', 1);
          open.onupgradeneeded = () => open.result.createObjectStore('kv');
          open.onsuccess = () => {
            const tx = open.result.transaction('kv', 'readwrite');
            tx.objectStore('kv').put(${JSON.stringify(host + '-idb')}, 'k');
            tx.oncomplete = () => { open.result.close(); resolve(); };
            tx.onerror = () => reject(tx.error);
          };
          open.onerror = () => reject(open.error);
        });
        let swState = 'none';
        try {
          await navigator.serviceWorker.register('/sw.js');
          swState = 'registered';
        } catch (e) { swState = 'err:' + (e?.message || e); }
        document.getElementById('status').textContent = 'stored-' + swState;
      }catch(err){document.getElementById('status').textContent='FAIL:'+(err?.name||'')+':'+(err?.message||err);}})();</script>`);
      return;
    }
    if (req.url === '/state') {
      const cookie = req.headers.cookie ?? '';
      const who = /who=([^;]+)/.exec(cookie)?.[1] ?? 'none';
      const visit = /visit=([^;]+)/.exec(cookie)?.[1] ?? 'none';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><title>state-${host}</title>
        <h1 id="cookie">cookie:${who}|${visit}</h1>
        <h2 id="ls">ls:pending</h2>
        <h3 id="idb">idb:pending</h3>
        <h4 id="sw">sw:pending</h4>
        <a id="to-b-link" href="http://site-b.localhost:${port}/from-link">Go Site B</a>
        <a id="to-b-popup" href="http://site-b.localhost:${port}/from-blank-link" target="_blank">Popup Site B</a>
        <a id="to-sub-link" href="http://sub.site-a.localhost:${port}/state">Go Sub A</a>
        <a id="to-admin-link" href="http://admin.site-a.localhost:${port}/state">Go Admin A</a>
        <button id="js-popup" onclick="window.open('http://site-b.localhost:${port}/from-js-popup')">JS Popup B</button>
        <button id="js-blank-popup" onclick="const w=window.open('about:blank');if(w)w.location.href='http://site-b.localhost:${port}/from-blank-popup';">Blank Popup B</button>
        <form id="post-b" method="POST" action="http://site-b.localhost:${port}/from-form">
          <input type="hidden" name="secret" value="must-not-leak">
          <button id="submit-b" type="submit">Submit B</button>
        </form>
        <script>(async()=>{
          document.getElementById('ls').textContent = 'ls:' + (localStorage.getItem('lsKey') || 'none');
          let idbVal = 'none';
          try {
            idbVal = await new Promise((resolve) => {
              const open = indexedDB.open('wcu_test_db', 1);
              open.onupgradeneeded = () => { if (!open.result.objectStoreNames.contains('kv')) open.result.createObjectStore('kv'); };
              open.onsuccess = () => {
                if (!open.result.objectStoreNames.contains('kv')) { open.result.close(); return resolve('none'); }
                const tx = open.result.transaction('kv', 'readonly');
                const get = tx.objectStore('kv').get('k');
                get.onsuccess = () => { const v = get.result || 'none'; open.result.close(); resolve(v); };
                get.onerror = () => { open.result.close(); resolve('none'); };
              };
              open.onerror = () => resolve('none');
            });
          } catch {}
          document.getElementById('idb').textContent = 'idb:' + idbVal;
          let swCount = 0;
          try { swCount = (await navigator.serviceWorker.getRegistrations()).length; } catch {}
          document.getElementById('sw').textContent = 'sw:' + swCount;
          document.body.dataset.ready = '1';
        })();</script>`);
      return;
    }
    if (req.url === '/redirect-to-b') {
      res.writeHead(302, { Location: `http://site-b.localhost:${port}/from-302` });
      res.end();
      return;
    }
    if (req.url === '/redirect-to-sub') {
      res.writeHead(302, { Location: `http://sub.site-a.localhost:${port}/state` });
      res.end();
      return;
    }
    if (req.url === '/embed-sub') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><title>embed-sub</title><button id="sub-secret-btn">Subdomain Secret Button</button>`);
      return;
    }
    if (req.url === '/embed-third') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><title>embed-third</title><button id="third-secret-btn">Third Party Secret Button</button>`);
      return;
    }
    if (req.url === '/asset.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'access-control-allow-origin': '*' });
      res.end(`document.getElementById('cdn-status').textContent='cdn-ok';`);
      return;
    }
    if (req.url === '/iframe-attack') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><title>iframe-attack</title>
        <h1>iframe-host</h1>
        <p id="cdn-status">cdn-pending</p>
        <p id="fetch-status">fetch-pending</p>
        <iframe id="sub-frame" src="http://sub.site-a.localhost:${port}/embed-sub"></iframe>
        <iframe id="third-frame" src="http://third-party.localhost:${port}/embed-third"></iframe>
        <script src="http://cdn-static.localhost:${port}/asset.js"></script>
        <script>(async()=>{
          let subBlocked = false, bBlocked = false;
          try { await fetch('http://sub.site-a.localhost:${port}/sub-api', { credentials: 'include' }); } catch { subBlocked = true; }
          try { await fetch('http://site-b.localhost:${port}/b-api'); } catch { bBlocked = true; }
          document.getElementById('fetch-status').textContent = 'sub:' + subBlocked + '|b:' + bBlocked;
        })();</script>`);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>${host}${req.url}</title><h1>${host}${req.url}</h1>`);
  });
});

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const siteUrl = (host, pathname = '/state') => `http://${host}:${port}${pathname}`;

const root = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), 'sa-')));
const local = path.join(root, 'l');
const dshHome = path.join(root, 'd');
const agentDir = path.join(root, 'p');
await mkdir(local, { recursive: true });
await mkdir(dshHome, { recursive: true });
await mkdir(agentDir, { recursive: true });

const clients = [];
const browsersOn = dir => Number(execFileSync('powershell.exe', ['-NoProfile', '-Command',
  `@(Get-CimInstance Win32_Process -Filter "Name='chrome.exe' or Name='msedge.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${dir}') -and -not $_.CommandLine.Contains('--type=') }).Count`],
  { encoding: 'utf8', windowsHide: true }).trim());

async function startServer(env = {}) {
  const client = new McpTestClient(process.execPath, [path.join(import.meta.dirname, '../mcp/server.mjs')], {
    env: {
      ...process.env,
      LOCALAPPDATA: local,
      DSH_HOME: dshHome,
      WCU_BROWSER_HEADLESS: '1',
      WCU_BROWSER_PROFILE: agentDir,
      WCU_BROWSER_APP: 'edge',
      WCU_BROWSER_SIGNIN: '1',
      WCU_BROWSER_SIGNIN_MODE: 'allowlist',
      WCU_BROWSER_SIGNIN_MATCH: 'subdomains',
      WCU_BROWSER_SIGNIN_SITES: '[]',
      ...env,
    },
  });
  clients.push(client);
  await client.init();
  return client;
}

async function call(client, tool, args, expectErrorPattern) {
  const response = await client.call('windows_computer_use_' + tool, args);
  const fullText = response.content.map(c => c.text ?? '').join('\n');
  if (expectErrorPattern) {
    assert.equal(response.isError, true, `Expected error matching ${expectErrorPattern}, got OK: ${fullText}`);
    assert.match(fullText, expectErrorPattern);
    return { text: fullText };
  }
  assert.ok(!response.isError, `Unexpected tool error: ${fullText}`);
  return { meta: JSON.parse(response.content[0].text), page: response.content[1]?.text ?? '' };
}

async function endServer(client) {
  client.child.stdin.end();
  for (let i = 0; i < 150 && client.child.exitCode === null && client.child.signalCode === null; i++) await delay(100);
  assert.ok(client.child.exitCode !== null || client.child.signalCode !== null, 'server exits when stdin closes');
}

async function waitForText(client, browserTab, query) {
  try {
    const res = await call(client, 'wait_for', { browserTab, condition: 'text', query, appear: true, timeoutMs: 10000, intervalMs: 100 });
    assert.equal(res.meta.ok, true, `Expected text ${query} to appear`);
  } catch (err) {
    try {
      const snap = await call(client, 'accessibility_tree', { browserTab });
      console.error(`PAGE_SNAPSHOT_ON_WAIT_FAIL(${query}):\n${snap.page}`);
    } catch { }
    throw err;
  }
}

const keptDirs = () => existsSync(agentDir) ? readdirSync(agentDir).filter(e => e.startsWith('kept-')) : [];
const trace = msg => { if (process.env.WCU_SIGNIN_TRACE === '1') process.stderr.write(`[signin-test ${new Date().toISOString()}] ${msg}\n`); };

try {
  // A. Empty allowlist fails closed (0 persistent profiles)
  trace('step A start');
  {
    const c1 = await startServer({ WCU_BROWSER_SIGNIN_SITES: '[]' });
    const setTab = (await call(c1, 'set_value', { elementId: 'new-tab', value: siteUrl('site-a.localhost', '/set') })).meta.opened.id;
    await waitForText(c1, setTab, 'stored-');
    assert.deepEqual(keptDirs(), [], 'Empty allowlist must create 0 kept-* directories');
    await endServer(c1);

    const c2 = await startServer({ WCU_BROWSER_SIGNIN_SITES: '[]' });
    const st = await call(c2, 'set_value', { elementId: 'new-tab', value: siteUrl('site-a.localhost', '/state') });
    await waitForText(c2, st.meta.opened.id, 'idb:none');
    const snap = (await call(c2, 'accessibility_tree', { browserTab: st.meta.opened.id })).page;
    assert.match(snap, /cookie:none\|none/);
    assert.match(snap, /ls:none/);
    assert.match(snap, /idb:none/);
    await endServer(c2);
  }

  // B. Per-site persistent profile + subdomains + non-allowlisted ephemeral + restart & SIGKILL survival
  trace('step B start');
  let siteADir;
  {
    const sitesJson = JSON.stringify(['site-a.localhost']);
    const c1 = await startServer({ WCU_BROWSER_SIGNIN_SITES: sitesJson, WCU_BROWSER_SIGNIN_MATCH: 'subdomains' });
    trace('B1: opening site-a /set');
    const aTab = (await call(c1, 'set_value', { elementId: 'new-tab', value: siteUrl('site-a.localhost', '/set') })).meta.opened.id;
    trace('B2: waiting stored-registered on ' + aTab);
    await waitForText(c1, aTab, 'stored-registered');

    // Subdomain shares site-a.localhost persistent profile under 'subdomains' mode
    trace('B3: opening sub.site-a /state');
    const subRes = await call(c1, 'set_value', { elementId: 'new-tab', value: siteUrl('sub.site-a.localhost', '/state') });
    trace('B4: waiting cookie on sub');
    await waitForText(c1, subRes.meta.opened.id, 'cookie:site-a.localhost-signed|site-a.localhost-sess');

    // Non-allowlisted site-b.localhost runs in a completely separate ephemeral browser
    trace('B5: opening site-b /set');
    const bTab = (await call(c1, 'set_value', { elementId: 'new-tab', value: siteUrl('site-b.localhost', '/set') })).meta.opened.id;
    trace('B6: waiting stored-registered on b');
    await waitForText(c1, bTab, 'stored-registered');

    trace('B7: listing windows');
    const listed = (await call(c1, 'list_windows', {})).meta.browserLane.browsers;
    const persistentA = listed.find(b => b.site === 'site-a.localhost' && b.persistent === true);
    const ephemeralB = listed.find(b => b.source === 'agent' && b.persistent === false);
    assert.ok(persistentA && ephemeralB, `Expected both site-a persistent and ephemeral browsers: ${JSON.stringify(listed)}`);
    assert.notEqual(persistentA.id, ephemeralB.id);
    assert.notEqual(persistentA.processId, ephemeralB.processId);

    const dirs = keptDirs();
    assert.equal(dirs.length, 1, `Only one kept-site directory expected: ${JSON.stringify(dirs)}`);
    assert.match(dirs[0], /^kept-site-(edge|chrome)-[a-f0-9]{24}$/);
    siteADir = path.join(agentDir, dirs[0]);
    const meta = JSON.parse(await readFile(path.join(siteADir, SITE_PROFILE_META_FILE), 'utf8'));
    assert.equal(meta.site, 'site-a.localhost');
    assert.equal(meta.matchMode, 'subdomains');
    trace('B8: ending c1');
    await endServer(c1);
    trace('B9: c1 ended, checking browsersOn');
    assert.equal(browsersOn(siteADir), 0, 'site-a persistent browser closed cleanly');

    // Restart: site-a survives (cookies + session cookie + localStorage + IndexedDB + ServiceWorker); site-b is clean
    trace('B10: starting c2');
    const c2 = await startServer({ WCU_BROWSER_SIGNIN_SITES: sitesJson, WCU_BROWSER_SIGNIN_MATCH: 'subdomains' });
    const aCheck = await call(c2, 'set_value', { elementId: 'new-tab', value: siteUrl('site-a.localhost', '/state') });
    trace('B11: waiting sw:1 on c2');
    await waitForText(c2, aCheck.meta.opened.id, 'sw:1');
    const aPage = (await call(c2, 'accessibility_tree', { browserTab: aCheck.meta.opened.id })).page;
    trace('B11b: aPage=' + JSON.stringify(aPage));
    assert.match(aPage, /cookie:site-a\.localhost-signed\|site-a\.localhost-sess/);
    assert.match(aPage, /ls:site-a\.localhost-ls/);
    assert.match(aPage, /idb:site-a\.localhost-idb/);
    assert.match(aPage, /sw:1/);

    trace('B12: opening site-b on c2');
    const bCheck = await call(c2, 'set_value', { elementId: 'new-tab', value: siteUrl('site-b.localhost', '/state') });
    await waitForText(c2, bCheck.meta.opened.id, 'sw:0');
    const bPage = (await call(c2, 'accessibility_tree', { browserTab: bCheck.meta.opened.id })).page;
    assert.match(bPage, /cookie:none\|none/);
    assert.match(bPage, /ls:none/);
    assert.match(bPage, /idb:none/);
    assert.match(bPage, /sw:0/);

    // Hard kill server (SIGKILL / crash simulation) -> site-a recovers and remains signed in
    trace('B13: killing c2');
    c2.child.kill();
    for (let i = 0; i < 100 && browsersOn(siteADir); i++) await delay(100);
    trace('B14: starting c3');
    const c3 = await startServer({ WCU_BROWSER_SIGNIN_SITES: sitesJson, WCU_BROWSER_SIGNIN_MATCH: 'subdomains' });
    const aAfterKill = await call(c3, 'set_value', { elementId: 'new-tab', value: siteUrl('site-a.localhost', '/state') });
    await waitForText(c3, aAfterKill.meta.opened.id, 'idb:site-a.localhost-idb');
    const aKillPage = (await call(c3, 'accessibility_tree', { browserTab: aAfterKill.meta.opened.id })).page;
    assert.match(aKillPage, /cookie:site-a\.localhost-signed\|site-a\.localhost-sess/);

    // C. Full navigation & popup confinement inside site-a persistent browser (ZERO hits to site-b.localhost)
    trace('step C start');
    const beforeHits = hits.length;
    const siteATab = aAfterKill.meta.opened.id;
    const siteABrowserId = aAfterKill.meta.opened.browser;

    // C1: :address to site-b rejected before request (origin-only error, recommends dsh:new-tab, never exposes pathname)
    const addrErr = await call(c3, 'set_value', { elementId: `${siteATab}:address`, value: siteUrl('site-b.localhost', '/secret-token-path/from-address') }, /BROWSER_SITE_ISOLATION_DENIED/);
    assert.equal(addrErr.text.includes('secret-token-path'), false, 'Isolation error must not leak external URL pathname');
    assert.ok(addrErr.text.includes('"dsh:new-tab"'), 'Isolation error must guide agent to dsh:new-tab');
    assert.equal(addrErr.text.includes('"new-tab" or'), false, 'Isolation error must not suggest personal-browser new-tab');

    // C2: explicit <siteBrowserId>:new-tab to site-b rejected
    await call(c3, 'set_value', { elementId: `${siteABrowserId}:new-tab`, value: siteUrl('site-b.localhost', '/from-browser-key') }, /BROWSER_SITE_ISOLATION_DENIED/);

    // C3: in-page link click to site-b blocked
    const linkHit = (await call(c3, 'find', { browserTab: siteATab, query: 'Go Site B', controlType: 'link' })).meta.results[0];
    assert.ok(linkHit, 'Go Site B link found');
    await call(c3, 'click', { elementId: linkHit.id }, /BROWSER_SITE_ISOLATION_DENIED/);
    // Reload site-a cleanly via :address
    await call(c3, 'set_value', { elementId: `${siteATab}:address`, value: siteUrl('site-a.localhost', '/state') });
    await waitForText(c3, siteATab, 'idb:site-a.localhost-idb');

    // C4: POST form submit to site-b blocked without sending POST body or cookies
    const formBtn = (await call(c3, 'find', { browserTab: siteATab, query: 'Submit B', controlType: 'button' })).meta.results[0];
    assert.ok(formBtn, 'Submit B button found');
    await call(c3, 'click', { elementId: formBtn.id }, /BROWSER_SITE_ISOLATION_DENIED/);
    await call(c3, 'set_value', { elementId: `${siteATab}:address`, value: siteUrl('site-a.localhost', '/state') });
    await waitForText(c3, siteATab, 'idb:site-a.localhost-idb');

    // C5: HTTP 302 redirect from site-a to site-b blocked
    await call(c3, 'set_value', { elementId: `${siteATab}:address`, value: siteUrl('site-a.localhost', '/redirect-to-b') }, /BROWSER_SITE_ISOLATION_DENIED/);
    await call(c3, 'set_value', { elementId: `${siteATab}:address`, value: siteUrl('site-a.localhost', '/state') });
    await waitForText(c3, siteATab, 'idb:site-a.localhost-idb');

    // C6: Popups (<a target=_blank> and window.open) gated BEFORE first request
    const popLink = (await call(c3, 'find', { browserTab: siteATab, query: 'Popup Site B', controlType: 'link' })).meta.results[0];
    assert.ok(popLink, 'Popup Site B link found');
    const popLinkRes = await call(c3, 'click', { elementId: popLink.id });
    assert.ok(!popLinkRes.meta.openedTabs?.length, `External popup link must not stay open: ${JSON.stringify(popLinkRes.meta)}`);
    assert.ok(popLinkRes.meta.blockedPopups?.length >= 1, `Expected blockedPopups report for link popup: ${JSON.stringify(popLinkRes.meta)}`);

    const jsPopBtn = (await call(c3, 'find', { browserTab: siteATab, query: 'JS Popup B', controlType: 'button' })).meta.results[0];
    assert.ok(jsPopBtn, 'JS Popup B button found');
    const jsPopRes = await call(c3, 'click', { elementId: jsPopBtn.id });
    assert.ok(!jsPopRes.meta.openedTabs?.length, `External window.open popup must not stay open: ${JSON.stringify(jsPopRes.meta)}`);
    assert.ok(jsPopRes.meta.blockedPopups?.length >= 1, `Expected blockedPopups report for JS popup: ${JSON.stringify(jsPopRes.meta)}`);

    const blankPopBtn = (await call(c3, 'find', { browserTab: siteATab, query: 'Blank Popup B', controlType: 'button' })).meta.results[0];
    assert.ok(blankPopBtn, 'Blank Popup B button found');
    const blankPopRes = await call(c3, 'click', { elementId: blankPopBtn.id });
    assert.ok(!blankPopRes.meta.openedTabs?.length, `about:blank-then-assign popup must not stay open: ${JSON.stringify(blankPopRes.meta)}`);
    assert.ok(blankPopRes.meta.blockedPopups?.length >= 1, `Expected blockedPopups report for blank popup: ${JSON.stringify(blankPopRes.meta)}`);

    // C6b: History back/forward confinement (Alt+Left after a blocked navigation must not navigate to site-b)
    await call(c3, 'set_value', { elementId: `${siteATab}:address`, value: siteUrl('site-a.localhost', '/state?step=2') });
    await call(c3, 'keypress', { browserTab: siteATab, keys: ['alt', 'left'] });
    const afterBack = (await call(c3, 'accessibility_tree', { browserTab: siteATab })).meta.tab.url;
    assert.ok(afterBack.startsWith(`http://site-a.localhost:${port}/state`), `Alt+Left stays inside site-a: ${afterBack}`);

    await delay(300);
    const leakedToB = hits.slice(beforeHits).filter(h => h.host === 'site-b.localhost');
    assert.deepEqual(leakedToB, [], `ZERO requests may reach site-b.localhost from site-a persistent browser: ${JSON.stringify(leakedToB)}`);

    // C7: Independent new-tab to site-b works cleanly in ephemeral browser
    const indB = await call(c3, 'set_value', { elementId: 'new-tab', value: siteUrl('site-b.localhost', '/independent') });
    assert.match(indB.page, /site-b\.localhost\/independent/);
    await endServer(c3);
  }

  // D. Exact domain match vs subdomains + most-specific multi-site isolation
  trace('step D start');
  {
    // Exact mode: site-a stays persistent, sub.site-a goes ephemeral & is blocked inside site-a persistent browser
    // including subframes (<iframe>), same-registrable-domain subresource fetch/cookie leaks, and cross-allowlist
    // subresources to site-b, while unrelated third-party static CDNs still load cleanly.
    const cExact = await startServer({ WCU_BROWSER_SIGNIN_SITES: JSON.stringify(['site-a.localhost', 'site-b.localhost']), WCU_BROWSER_SIGNIN_MATCH: 'exact' });
    const aExact = await call(cExact, 'set_value', { elementId: 'new-tab', value: siteUrl('site-a.localhost', '/state') });
    await waitForText(cExact, aExact.meta.opened.id, 'idb:site-a.localhost-idb');

    const beforeSubHits = hits.length;
    await call(cExact, 'set_value', { elementId: `${aExact.meta.opened.id}:address`, value: siteUrl('sub.site-a.localhost', '/state') }, /BROWSER_SITE_ISOLATION_DENIED/);
    await call(cExact, 'set_value', { elementId: `${aExact.meta.opened.id}:address`, value: siteUrl('site-a.localhost', '/redirect-to-sub') }, /BROWSER_SITE_ISOLATION_DENIED/);

    // Subframe & subresource confinement (exact mode with parent-domain cookie Domain=site-a.localhost):
    // Out-of-scope sub.site-a.localhost iframe + fetch, third-party.localhost iframe, and allowlisted site-b.localhost fetch
    // receive 0 requests and 0 leaked cookies; find sees 0 controls from either iframe; unrelated cdn-static.localhost script loads.
    await call(cExact, 'set_value', { elementId: `${aExact.meta.opened.id}:address`, value: siteUrl('site-a.localhost', '/iframe-attack') });
    await waitForText(cExact, aExact.meta.opened.id, 'cdn-ok');
    await waitForText(cExact, aExact.meta.opened.id, 'sub:true|b:true');
    const subIframeFind = await call(cExact, 'find', { browserTab: aExact.meta.opened.id, query: 'Subdomain Secret Button' });
    assert.equal(subIframeFind.meta.count, 0, 'Out-of-scope subdomain iframe controls must never be readable by find');
    const thirdIframeFind = await call(cExact, 'find', { browserTab: aExact.meta.opened.id, query: 'Third Party Secret Button' });
    assert.equal(thirdIframeFind.meta.count, 0, 'Out-of-scope external iframe controls must never be readable by find');
    const leakedToSub = hits.slice(beforeSubHits).filter(h => h.host === 'sub.site-a.localhost');
    assert.deepEqual(leakedToSub, [], `Exact mode must block redirects, iframes, and subresources to subdomain (0 bytes/cookies): ${JSON.stringify(leakedToSub)}`);
    const leakedToThird = hits.slice(beforeSubHits).filter(h => h.host === 'third-party.localhost');
    assert.deepEqual(leakedToThird, [], `Out-of-scope third-party iframe must receive 0 requests: ${JSON.stringify(leakedToThird)}`);
    const leakedSubresToB = hits.slice(beforeSubHits).filter(h => h.host === 'site-b.localhost');
    assert.deepEqual(leakedSubresToB, [], `Cross-allowlist subresource to site-b must receive 0 requests: ${JSON.stringify(leakedSubresToB)}`);

    // Opening sub.site-a via new-tab under exact mode routes to ephemeral browser (no site-a cookies!)
    const subEph = await call(cExact, 'set_value', { elementId: 'new-tab', value: siteUrl('sub.site-a.localhost', '/state') });
    await waitForText(cExact, subEph.meta.opened.id, 'cookie:none|none');
    assert.notEqual(subEph.meta.opened.browser, aExact.meta.opened.browser);
    await endServer(cExact);

    // Multi-site subdomains mode: site-a.localhost + admin.site-a.localhost get two separate persistent profiles
    const twoSites = JSON.stringify(['site-a.localhost', 'admin.site-a.localhost']);
    const cMulti = await startServer({ WCU_BROWSER_SIGNIN_SITES: twoSites, WCU_BROWSER_SIGNIN_MATCH: 'subdomains' });
    const aTab = (await call(cMulti, 'set_value', { elementId: 'new-tab', value: siteUrl('site-a.localhost', '/state') })).meta.opened;
    const adminTab = (await call(cMulti, 'set_value', { elementId: 'new-tab', value: siteUrl('admin.site-a.localhost', '/set') })).meta.opened;
    await waitForText(cMulti, adminTab.id, 'stored-registered');
    assert.notEqual(aTab.browser, adminTab.browser, 'admin.site-a.localhost must get its own isolated persistent browser');
    // Navigating from site-a persistent tab to admin.site-a is blocked because admin.site-a owns a narrower profile
    await call(cMulti, 'set_value', { elementId: `${aTab.id}:address`, value: siteUrl('admin.site-a.localhost', '/state') }, /BROWSER_SITE_ISOLATION_DENIED/);
    assert.equal(keptDirs().length, 2, 'Two independent kept-site directories created');

    // E. Dual concurrent MCP servers: same policy shares browser; mismatched policy fails with BROWSER_SIGNIN_POLICY_CONFLICT
    const cSharer = await startServer({ WCU_BROWSER_SIGNIN_SITES: twoSites, WCU_BROWSER_SIGNIN_MATCH: 'subdomains' });
    const aShared = await call(cSharer, 'set_value', { elementId: 'new-tab', value: siteUrl('site-a.localhost', '/state') });
    await waitForText(cSharer, aShared.meta.opened.id, 'idb:site-a.localhost-idb');
    assert.equal(browsersOn(siteADir), 1, 'Matching concurrent servers share one site-a browser');

    const cConflict = await startServer({ WCU_BROWSER_SIGNIN_SITES: JSON.stringify(['site-a.localhost']), WCU_BROWSER_SIGNIN_MATCH: 'exact' });
    await call(cConflict, 'set_value', { elementId: 'new-tab', value: siteUrl('site-a.localhost', '/state') }, /BROWSER_SIGNIN_POLICY_CONFLICT/);
    await endServer(cConflict);
    await endServer(cSharer);
    assert.equal(browsersOn(siteADir), 1, 'Ending sharing server leaves owner browser open');
    await endServer(cMulti);
    assert.equal(browsersOn(siteADir), 0);
  }

  // F. Store inspection, symlink/junction safety, path traversal refusal, inUse guard, and explicit clear
  trace('step F start');
  {
    // Legacy kept-edge directory + malicious junction outside agentDir
    const legacyDir = path.join(agentDir, 'kept-edge');
    await mkdir(path.join(legacyDir, 'Default'), { recursive: true });
    await writeFile(path.join(legacyDir, 'Default', 'marker.txt'), 'legacy-kept');
    const outsideTarget = path.join(root, 'outside-do-not-delete');
    await mkdir(outsideTarget, { recursive: true });
    await writeFile(path.join(outsideTarget, 'precious.txt'), 'keep-me');
    await symlink(outsideTarget, path.join(agentDir, 'kept-chrome'), 'junction');

    const inspected = inspectKeptProfiles({
      agentDir,
      settings: { browserSignIn: true, browserSignInMode: 'allowlist', browserSignInMatch: 'exact', browserSignInSites: ['admin.site-a.localhost'] },
      inWsl: false,
    });
    assert.equal(inspected.ok, true);
    assert.ok(!inspected.profiles.some(p => p.id === 'kept-chrome'), 'Junction named kept-chrome must be ignored');
    const siteAEntry = inspected.profiles.find(p => p.site === 'site-a.localhost');
    const adminEntry = inspected.profiles.find(p => p.site === 'admin.site-a.localhost');
    const legacyEntry = inspected.profiles.find(p => p.id === 'kept-edge');
    assert.ok(siteAEntry && siteAEntry.inAllowlist === false, 'Removed site-a stays on disk and shows as inactive');
    assert.ok(adminEntry && adminEntry.inAllowlist === true, 'Allowed admin.site-a shows as allowed');
    assert.ok(legacyEntry && legacyEntry.kind === 'all', 'Legacy kept-edge is preserved and listed');

    // Removing site-a from allowlist never silently deletes disk data; runtime uses ephemeral profile
    const cRemoved = await startServer({ WCU_BROWSER_SIGNIN_SITES: JSON.stringify(['admin.site-a.localhost']) });
    const aAfterRemove = await call(cRemoved, 'set_value', { elementId: 'new-tab', value: siteUrl('site-a.localhost', '/state') });
    await waitForText(cRemoved, aAfterRemove.meta.opened.id, 'idb:none');
    assert.ok(existsSync(siteADir), 'Removing site from allowlist must NOT silently delete disk data');
    await endServer(cRemoved);

    // Path traversal & invalid id refused
    const badClear = await clearKeptProfiles({ agentDir, target: 'single', id: '../outside-do-not-delete', inWsl: false });
    assert.equal(badClear.ok, false);
    assert.equal(badClear.error, 'INVALID_PROFILE_ID');

    // Active running server + agentsRunning=true -> clear refuses with reason: 'inUse'
    const cLive = await startServer({ WCU_BROWSER_SIGNIN_SITES: JSON.stringify(['site-a.localhost']) });
    const liveTab = await call(cLive, 'set_value', { elementId: 'new-tab', value: siteUrl('site-a.localhost', '/state') });
    await waitForText(cLive, liveTab.meta.opened.id, 'idb:site-a.localhost-idb');
    const inUseRes = await clearKeptProfiles({
      agentDir,
      target: 'single',
      id: siteAEntry.id,
      inWsl: false,
      agentsRunning: () => true,
    });
    assert.equal(inUseRes.ok, false);
    assert.equal(inUseRes.reason, 'inUse');
    assert.ok(existsSync(siteADir), 'In-use profile must not be deleted while an agent is running');
    await endServer(cLive);

    // Firefox BiDi lock coordination: a live dsh-bidi-owner lock marks the profile active
    // and prevents deletion until released.
    const ffId = 'kept-firefox-0123456789abcdef';
    const ffDir = path.join(agentDir, ffId);
    await mkdir(ffDir, { recursive: true });
    const releaseFfOwner = await acquireProfileLock(path.join(ffDir, 'dsh-bidi-owner'), { timeoutMs: 0 });
    try {
      const ffInspect = inspectKeptProfiles({ agentDir, inWsl: false });
      const ffEntry = ffInspect.profiles.find(p => p.id === ffId);
      assert.ok(ffEntry && ffEntry.active === true, 'Locked Firefox BiDi profile must report active: true');
      const ffBlocked = await clearKeptProfiles({ agentDir, target: 'single', id: ffId, inWsl: false });
      assert.equal(ffBlocked.ok, false);
      assert.equal(ffBlocked.reason, 'inUse');
      assert.ok(existsSync(ffDir), 'Locked Firefox BiDi profile must not be deleted');
    } finally {
      await releaseFfOwner();
    }
    const ffCleared = await clearKeptProfiles({ agentDir, target: 'single', id: ffId, inWsl: false });
    assert.equal(ffCleared.ok, true);
    assert.equal(existsSync(ffDir), false, 'Unlocked Firefox BiDi profile clears cleanly');

    // Trusted HTTP handler test (loopback socket check + proxy rejection + two-step single-use confirmToken)
    let applyingFlag = true;
    const handler = createBrowserSignInHandler({
      agentDir,
      settings: () => ({ browserSignIn: true, browserSignInMode: 'allowlist', browserSignInMatch: 'subdomains', browserSignInSites: [] }),
      policyApplying: () => applyingFlag,
      inWsl: false,
    });
    const invoke = async (method, headers, bodyObj, remoteAddress = '127.0.0.1') => {
      const req = new (await import('node:events')).EventEmitter();
      req.method = method;
      req.headers = headers;
      if (remoteAddress !== null) req.socket = { remoteAddress };
      req.destroy = () => {};
      const reply = {};
      const res = {
        writeHead: status => { reply.status = status; },
        end: text => { reply.body = JSON.parse(text); },
      };
      const p = handler(req, res);
      if (bodyObj !== undefined) req.emit('data', Buffer.from(JSON.stringify(bodyObj)));
      req.emit('end');
      await p;
      return reply;
    };

    // Untrusted requests rejected with 403: missing header, missing socket/remoteAddress, non-loopback socket, or forwarded proxy header
    assert.equal((await invoke('GET', { host: '127.0.0.1:7000' })).status, 403);
    assert.equal((await invoke('GET', { host: '127.0.0.1:7000', 'x-wcu-request': '1' }, undefined, null)).status, 403);
    assert.equal((await invoke('GET', { host: '127.0.0.1:7000', 'x-wcu-request': '1' }, undefined, '192.168.1.50')).status, 403);
    assert.equal((await invoke('GET', { host: '127.0.0.1:7000', 'x-wcu-request': '1', 'x-forwarded-for': '203.0.113.9' })).status, 403);

    const getOk = await invoke('GET', { host: '127.0.0.1:7000', 'x-wcu-request': '1' });
    assert.equal(getOk.status, 200);
    assert.equal(getOk.body.applying, true);
    assert.equal(getOk.body.profiles.length, 3);
    applyingFlag = false;

    // Direct clear without server-issued confirmToken is rejected (403 CONFIRMATION_REQUIRED)
    const noTok = await invoke('POST', { host: '127.0.0.1:7000', 'x-wcu-request': '1' }, { op: 'clear', target: 'single', id: siteAEntry.id });
    assert.equal(noTok.status, 403);
    assert.equal(noTok.body.error, 'CONFIRMATION_REQUIRED');

    // Prepare token for single site-a -> cannot be escalated to 'every' or another id
    const prepOne = await invoke('POST', { host: '127.0.0.1:7000', 'x-wcu-request': '1' }, { op: 'prepare-clear', target: 'single', id: siteAEntry.id });
    assert.equal(prepOne.status, 200);
    assert.ok(typeof prepOne.body.confirmToken === 'string' && prepOne.body.confirmToken.length >= 32);
    const escalated = await invoke('POST', { host: '127.0.0.1:7000', 'x-wcu-request': '1' }, { op: 'clear', target: 'every', confirmToken: prepOne.body.confirmToken });
    assert.equal(escalated.status, 403);
    assert.equal(escalated.body.error, 'CONFIRMATION_REQUIRED');

    // Valid single clear consumes token (replay fails)
    const clearOne = await invoke('POST', { host: '127.0.0.1:7000', 'x-wcu-request': '1' }, { op: 'clear', target: 'single', id: siteAEntry.id, confirmToken: prepOne.body.confirmToken });
    assert.equal(clearOne.status, 200);
    assert.equal(clearOne.body.ok, true);
    assert.deepEqual(clearOne.body.removed, [siteAEntry.id]);
    assert.equal(existsSync(siteADir), false);
    const replay = await invoke('POST', { host: '127.0.0.1:7000', 'x-wcu-request': '1' }, { op: 'clear', target: 'single', id: siteAEntry.id, confirmToken: prepOne.body.confirmToken });
    assert.equal(replay.status, 403);
    assert.equal(replay.body.error, 'CONFIRMATION_REQUIRED');

    // Clear remaining profiles ('every') with its own confirmation token -> leaves outside junction target intact
    const prepAll = await invoke('POST', { host: '127.0.0.1:7000', 'x-wcu-request': '1' }, { op: 'prepare-clear', target: 'every' });
    assert.equal(prepAll.status, 200);
    const clearAll = await invoke('POST', { host: '127.0.0.1:7000', 'x-wcu-request': '1' }, { op: 'clear', target: 'every', confirmToken: prepAll.body.confirmToken });
    assert.equal(clearAll.status, 200);
    assert.equal(clearAll.body.ok, true);
    assert.equal(clearAll.body.profiles.length, 0);
    assert.ok(existsSync(path.join(outsideTarget, 'precious.txt')), 'Junction target outside agentDir must survive clear-every untouched');
  }

  console.log(JSON.stringify({
    passed: true,
    emptyAllowlistFailClosed: true,
    perSiteIsolationVerified: true,
    restartAndKillSurvivalVerified: true,
    zeroLeakConfinementVerified: true,
    exactVsSubdomainsVerified: true,
    policyConflictDetected: true,
    storeInspectAndClearSafe: true,
  }));
} catch (err) {
  console.error('TEST_ERROR:', err);
  throw err;
} finally {
  trace('finally start');
  await Promise.allSettled(clients.map(client => {
    if (client.child.exitCode === null && client.child.signalCode === null) {
      return Promise.race([endServer(client), delay(12000)]).catch(() => { try { client.close(); } catch { } });
    }
    return Promise.resolve();
  }));
  for (const client of clients) {
    if (client.child.exitCode === null && client.child.signalCode === null) {
      try { client.close(); } catch { }
    }
  }
  server.closeAllConnections?.();
  server.close();
  await delay(500);
  await rm(root, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }).catch(() => { });
  trace('finally done');
}
