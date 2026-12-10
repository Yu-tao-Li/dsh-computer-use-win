// Issue #142 regression tests:
// 1. P0 blocked-tab recovery (close_window exemption, :address recovery, new-tab initial-block auto-close,
//    actionable origin/host-only error messages without leaking OAuth paths/tokens).
// 2. Opt-in allowlist shared-profile mode (browserSignInIsolation: 'shared') for cross-domain OAuth/SSO:
//    dedicated kept-allowlist-<browser> directory, 302 redirect roundtrip, window.open + opener postMessage,
//    allowlisted iframe, non-allowlisted confinement (0 leaked requests), multi-server policy conflict,
//    policy fingerprint subresource fix, reversible switching, and whole-profile store inspection/clear.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BrowserLane } from '../mcp/browser.mjs';
import {
  allowlistSharedProfileDirName,
  effectiveSignInPolicy,
  effectiveSignInPolicyKey,
  isSignInPolicyTightening,
  isUrlAllowedInSharedAllowlist,
  mergeAuthorizedSiteHistory,
  normalizeSignInSite,
  safeDisplayHost,
  shouldBlockSubresourceInSharedAllowlist,
  sitePolicyFingerprint,
  siteProfileDirName,
} from '../mcp/browser-signin-policy.mjs';
import { clearKeptProfiles, inspectKeptProfiles, SITE_PROFILE_META_FILE } from '../mcp/browser-signin-store.mjs';
import { browserRoutingInstructions, normalizeSettings, repairStaleSettings, toolSelectionKey } from '../mcp/settings.mjs';
import { McpTestClient } from './mcp-test-client.mjs';

// --- Part 1: Pure policy, fingerprint, tightening & prompt contract ---
{
  const defaults = normalizeSettings({});
  assert.equal(defaults.browserSignInIsolation, 'isolated', 'Default allowlist isolation must remain isolated');

  const repaired = repairStaleSettings({ browserSignInIsolation: 'bogus' });
  assert.equal(repaired.value.browserSignInIsolation, undefined);

  // Codex fingerprint fix: adding/removing ANY other allowlisted site must change the fingerprint in isolated mode.
  const fpA = sitePolicyFingerprint({ site: 'app.localhost', sites: ['app.localhost'], match: 'subdomains', isolation: 'isolated' });
  const fpAB = sitePolicyFingerprint({ site: 'app.localhost', sites: ['app.localhost', 'idp.localhost'], match: 'subdomains', isolation: 'isolated' });
  const fpABReordered = sitePolicyFingerprint({ site: 'app.localhost', sites: ['idp.localhost', 'app.localhost'], match: 'subdomains', isolation: 'isolated' });
  assert.notEqual(fpA, fpAB, 'Adding another allowlisted site must change isolated sitePolicyFingerprint');
  assert.equal(fpAB, fpABReordered, 'Fingerprint must be order-independent');

  const fpShared1 = sitePolicyFingerprint({ sites: ['app.localhost', 'idp.localhost'], match: 'subdomains', isolation: 'shared' });
  const fpShared2 = sitePolicyFingerprint({ sites: ['app.localhost', 'idp.localhost'], match: 'exact', isolation: 'shared' });
  assert.notEqual(fpShared1, fpShared2);
  assert.notEqual(fpAB, fpShared1);

  // Tightening rules: shared -> isolated and removing sites in shared both tighten; isolated -> shared does not.
  const sharedBase = { browserEnabled: true, browserSignIn: true, browserSignInMode: 'allowlist', browserSignInMatch: 'subdomains', browserSignInIsolation: 'shared', browserSignInSites: ['app.localhost', 'idp.localhost'] };
  const isoBase = { ...sharedBase, browserSignInIsolation: 'isolated' };
  const sharedRemoved = { ...sharedBase, browserSignInSites: ['app.localhost'] };
  assert.equal(isSignInPolicyTightening(sharedBase, isoBase), true, 'shared -> isolated must tighten');
  assert.equal(isSignInPolicyTightening(isoBase, sharedBase), false, 'isolated -> shared is not tightening');
  assert.equal(isSignInPolicyTightening(sharedBase, sharedRemoved), true, 'removing a site in shared must tighten');
  assert.notEqual(toolSelectionKey(sharedBase), toolSelectionKey(isoBase));
  assert.notEqual(effectiveSignInPolicyKey(sharedBase), effectiveSignInPolicyKey(isoBase));
  assert.equal(effectiveSignInPolicy(sharedBase).isolation, 'shared');

  // Shared allowlist document + subresource rules
  assert.deepEqual(isUrlAllowedInSharedAllowlist('https://idp.example.com/auth', { sites: ['app.example.com', 'idp.example.com'], match: 'exact' }), { allowed: true, matchedSite: 'idp.example.com' });
  assert.deepEqual(isUrlAllowedInSharedAllowlist('https://sub.idp.example.com/auth', { sites: ['app.example.com', 'idp.example.com'], match: 'exact' }), { allowed: false, matchedSite: null });
  assert.equal(shouldBlockSubresourceInSharedAllowlist('https://sub.idp.example.com/api', { sites: ['app.example.com', 'idp.example.com'], match: 'exact' }).blocked, true);
  assert.equal(shouldBlockSubresourceInSharedAllowlist('http://idp.example.com/api', { sites: ['app.example.com', 'idp.example.com'], match: 'subdomains' }).blocked, true);
  assert.equal(shouldBlockSubresourceInSharedAllowlist('https://cdn.jsdelivr.net/app.js', { sites: ['app.example.com', 'idp.example.com'], match: 'exact' }).blocked, false);

  // Codex Round-2 P1: Removed historical sites (including completely independent eTLD+1 domains)
  // remain blocked as subresources in shared profile (incl. subdomains & exact switches).
  assert.deepEqual(mergeAuthorizedSiteHistory(['IDP.Other-Idp.ORG.'], ['app.example.com', 'idp.other-idp.org']), ['app.example.com', 'idp.other-idp.org']);
  const removedRes = shouldBlockSubresourceInSharedAllowlist('https://idp.other-idp.org/pixel', {
    sites: ['app.example.com'],
    match: 'subdomains',
    historicalSites: ['app.example.com', 'idp.other-idp.org'],
  });
  assert.equal(removedRes.blocked, true);
  assert.equal(removedRes.reason, 'removedSiteCookieScope');
  assert.equal(
    shouldBlockSubresourceInSharedAllowlist('https://sub.idp.other-idp.org/api', {
      sites: ['app.example.com'],
      match: 'exact',
      historicalSites: ['app.example.com', 'idp.other-idp.org'],
    }).blocked,
    true
  );
  assert.equal(
    shouldBlockSubresourceInSharedAllowlist('https://cdn.jsdelivr.net/app.js', {
      sites: ['app.example.com'],
      match: 'exact',
      historicalSites: ['app.example.com', 'idp.other-idp.org'],
    }).blocked,
    false
  );
  assert.equal(
    shouldBlockSubresourceInSharedAllowlist('https://cdn.jsdelivr.net/app.js', {
      sites: ['app.example.com'],
      match: 'subdomains',
      unknownHistory: true,
    }).blocked,
    true,
    'Unknown history on existing Chromium profile must fail closed on non-allowlisted subresources'
  );

  // Codex Round-2 P2-1: openTab must NOT delete tab indices or report "closed automatically"
  // when Target.closeTarget fails ({ success: false }) or times out.
  for (const mode of ['falseResult', 'throwTimeout', 'stillListed']) {
    const unitLane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_HEADLESS: '1', WCU_BROWSER_SIGNIN: '0' } });
    const fakeBrowser = {
      key: 'bunit142',
      source: 'agent',
      headless: true,
      allowedSite: 'app.localhost',
      cdp: {
        closed: false,
        async send(method) {
          if (method === 'Target.createTarget') return { targetId: 'target-blocked-1' };
          if (method === 'Target.closeTarget') {
            if (mode === 'falseResult') return { success: false };
            if (mode === 'throwTimeout') throw new Error('BROWSER_TIMEOUT: closeTarget timed out');
            return { success: true };
          }
          if (method === 'Target.getTargets') {
            return { targetInfos: [{ targetId: 'target-blocked-1', type: 'page', url: 'chrome-error://chromewebdata/' }] };
          }
          return {};
        },
      },
    };
    unitLane.newTabBrowser = async () => fakeBrowser;
    unitLane.session = async tab => { tab.sessionId = 'sess-blocked-1'; unitLane.bySession.set(tab.sessionId, tab); return tab.sessionId; };
    unitLane.navigate = async tab => {
      throw new Error(unitLane.siteIsolationDeniedMessage('http://evil.localhost/oauth', tab.browser, null, tab.key));
    };
    let caught = null;
    try {
      await unitLane.openTab(undefined, 'http://app.localhost/redirect', {}, null);
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, `Expected BROWSER_SITE_ISOLATION_DENIED for mode=${mode}`);
    assert.match(caught.message, /BROWSER_SITE_ISOLATION_DENIED/);
    assert.match(caught.message, /close_window on browserTab/, `Failed close (${mode}) must preserve close_window guidance`);
    assert.equal(/closed automatically/i.test(caught.message), false, `Failed close (${mode}) must NOT claim auto-closed`);
    const keptTab = unitLane.byTarget.get('target-blocked-1');
    assert.ok(keptTab, `Failed close (${mode}) must keep byTarget index`);
    assert.equal(unitLane.tabs.has(keptTab.key), true, `Failed close (${mode}) must keep tabs index`);
    assert.equal(unitLane.bySession.has('sess-blocked-1'), true, `Failed close (${mode}) must keep bySession index`);
    assert.equal(Boolean(keptTab.closed), false, `Failed close (${mode}) must not mark tab.closed`);
    unitLane.close();
  }

  // Codex Round-3 P1: If persisting cumulative shared-allowlist history fails (e.g. EBUSY),
  // launchAgent MUST fail explicitly with BROWSER_SIGNIN_HISTORY_PERSIST_FAILED BEFORE
  // launching any shared host or writing client leases, leaving the old valid record intact.
  {
    const persistRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-shared-history-fail-'));
    try {
      const failLane = new BrowserLane({
        env: {
          ...process.env,
          WCU_BROWSER_HEADLESS: '1',
          WCU_BROWSER_APP: 'edge',
          WCU_BROWSER_PROFILE: persistRoot,
          WCU_BROWSER_SIGNIN: '1',
          WCU_BROWSER_SIGNIN_MODE: 'allowlist',
          WCU_BROWSER_SIGNIN_ISOLATION: 'shared',
          WCU_BROWSER_SIGNIN_MATCH: 'subdomains',
          WCU_BROWSER_SIGNIN_SITES: JSON.stringify(['app.localhost', 'new-idp.localhost']),
        },
      });
      const fakeExe = { key: 'edge', name: 'Microsoft Edge', path: 'C:\\fake\\msedge.exe' };
      const sharedDir = failLane.keptDir(fakeExe, null, { sharedAllowlist: true });
      await mkdir(sharedDir, { recursive: true });
      const historyFile = path.join(sharedDir, '.wcu-signin-shared-history.json');
      await writeFile(historyFile, JSON.stringify({ version: 1, everAuthorizedSites: ['app.localhost'] }));

      failLane.agentExecutable = () => fakeExe;
      failLane.keptBrowser = async () => null;
      failLane._writeJsonAtomic = () => {
        const err = new Error('EBUSY: resource busy or locked');
        err.code = 'EBUSY';
        throw err;
      };

      await assert.rejects(
        () => failLane.launchAgent({ kept: true, site: null, sharedAllowlist: true, slotKey: 'allowlist-shared' }),
        /BROWSER_SIGNIN_HISTORY_PERSIST_FAILED/
      );
      const entries = readdirSync(sharedDir);
      assert.equal(entries.some(name => name.startsWith('dsh-client-') || name.startsWith('dsh-host-') || name.endsWith('.pending')), false,
        `Failed history commit must not spawn host, write leases, or leave pending files: ${JSON.stringify(entries)}`);
      const preserved = JSON.parse(readFileSync(historyFile, 'utf8'));
      assert.deepEqual(preserved.everAuthorizedSites, ['app.localhost'], 'Existing valid history record must stay intact');
      assert.equal(failLane.browsers.size, 0, 'No shared browser may be registered when history commit fails');
      failLane.close();

      // Codex Round-4 P1: If the authoritative history file is corrupted/missing on an existing
      // Chromium profile, a valid-but-stale display metadata file (.wcu-signin-site.json) MUST NOT
      // clear unknownHistory back to false.
      await mkdir(path.join(sharedDir, 'Default'), { recursive: true });
      await writeFile(
        path.join(sharedDir, SITE_PROFILE_META_FILE),
        JSON.stringify({ version: 2, kind: 'allowlist-shared', sites: ['app.localhost'], everAuthorizedSites: ['app.localhost'] })
      );
      await writeFile(historyFile, '{corrupt json!!!');
      const recoverLane = new BrowserLane({
        env: {
          ...process.env,
          WCU_BROWSER_HEADLESS: '1',
          WCU_BROWSER_APP: 'edge',
          WCU_BROWSER_PROFILE: persistRoot,
          WCU_BROWSER_SIGNIN: '1',
          WCU_BROWSER_SIGNIN_MODE: 'allowlist',
          WCU_BROWSER_SIGNIN_ISOLATION: 'shared',
          WCU_BROWSER_SIGNIN_MATCH: 'subdomains',
          WCU_BROWSER_SIGNIN_SITES: JSON.stringify(['app.localhost']),
        },
      });
      const recoveredHistory = recoverLane.commitSharedAllowlistHistory(sharedDir);
      assert.equal(recoveredHistory.unknownHistory, true, 'Corrupt authoritative history must stay unknownHistory:true even when display metadata is valid');
      const rewritten = JSON.parse(readFileSync(historyFile, 'utf8'));
      assert.equal(rewritten.unknownHistory, true, 'Rewritten authoritative history must persist unknownHistory:true');
      recoverLane.close();
    } finally {
      await rm(persistRoot, { recursive: true, force: true }).catch(() => { });
    }
  }

  // Bare host extraction must be safe and directly accepted by normalizeSignInSite.
  const bare = safeDisplayHost('https://Login.MicrosoftOnline.COM:443/common/oauth2?code=TOPSECRET#frag');
  assert.equal(bare, 'login.microsoftonline.com');
  assert.deepEqual(normalizeSignInSite(bare), { ok: true, site: 'login.microsoftonline.com' });

  // Model routing instructions branch on shared mode without leaking domain names.
  const sharedInstr = browserRoutingInstructions({
    browserEnabled: true,
    browserSignIn: true,
    browserSignInMode: 'allowlist',
    browserSignInMatch: 'subdomains',
    browserSignInIsolation: 'shared',
    browserSignInSites: ['secret-rp.example', 'secret-idp.example'],
  });
  assert.match(sharedInstr, /share one persistent profile/i);
  assert.match(sharedInstr, /OAuth\/SSO/i);
  assert.equal(sharedInstr.includes('secret-rp.example'), false, 'Allowlist domains must not leak into shared instructions');
  assert.equal(sharedInstr.includes('secret-idp.example'), false, 'Allowlist domains must not leak into shared instructions');
}

// --- Part 2: Local RP + IdP + Evil + CDN HTTP test fixture ---
let evilHits = 0;
let evilCookies = [];
let removedIdpSubresHits = 0;
let removedIdpSubresCookies = [];
let cdnHits = 0;
const server = http.createServer((req, res) => {
  const hostHeader = String(req.headers.host || '').toLowerCase();
  const host = hostHeader.split(':')[0];
  const url = new URL(req.url, `http://${hostHeader || '127.0.0.1'}`);
  const port = server.address().port;
  const cookie = String(req.headers.cookie || '');

  if (host === 'cdn.localhost') {
    cdnHits++;
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('content-type', 'text/plain; charset=utf-8');
    res.end('CDN_ASSET_OK');
    return;
  }

  if (host === 'evil.localhost') {
    evilHits++;
    if (cookie) evilCookies.push(cookie);
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><title>EVIL</title><p>evil-hit-${evilHits}; cookie=${cookie || 'none'}</p>`);
    return;
  }

  res.setHeader('content-type', 'text/html; charset=utf-8');
  if (host === 'app.localhost') {
    if (url.pathname === '/home') {
      const rpSignedIn = /rp_session=ok142/.test(cookie);
      res.end(`<!doctype html><title>APP-HOME</title>
        <h1>RP=${rpSignedIn ? 'SIGNED-IN' : 'GUEST'}</h1>
        <p id="popup-status">POPUP=NONE</p>
        <a id="sso-redirect" href="http://app.localhost:${port}/start-sso">Sign in via Redirect SSO</a>
        <a id="evil-link" href="http://evil.localhost:${port}/oauth?token=SUPERSECRET_TOKEN_142">Go External</a>
        <button id="sso-popup" onclick="window.open('http://idp.localhost:${port}/popup?origin=' + encodeURIComponent(location.origin), 'sso', 'width=500,height=500')">Sign in via Popup SSO</button>
        <button id="evil-popup" onclick="window.open('http://evil.localhost:${port}/steal?secret=XYZ', 'evil')">Open Evil Popup</button>
        <iframe id="idp-frame" src="http://idp.localhost:${port}/frame"></iframe>
        <iframe id="evil-frame" src="http://evil.localhost:${port}/frame"></iframe>
        <script>
          window.addEventListener('message', ev => {
            if (ev.origin === 'http://idp.localhost:${port}' && ev.data === 'IDP_POPUP_OK') {
              document.getElementById('popup-status').textContent = 'POPUP=VERIFIED';
            }
          });
        </script>`);
      return;
    }
    if (url.pathname === '/start-sso') {
      res.statusCode = 302;
      res.setHeader('location', `http://idp.localhost:${port}/authorize?returnTo=${encodeURIComponent(`http://app.localhost:${port}/callback`)}`);
      res.end();
      return;
    }
    if (url.pathname === '/redirect-evil') {
      res.statusCode = 302;
      res.setHeader('location', `http://evil.localhost:${port}/secret-path?token=LEAKCHECK999`);
      res.end();
      return;
    }
    if (url.pathname === '/callback') {
      const code = url.searchParams.get('code');
      if (code === 'valid-sso-code') {
        res.setHeader('set-cookie', 'rp_session=ok142; Path=/; Max-Age=3600');
      }
      res.statusCode = 302;
      res.setHeader('location', `http://app.localhost:${port}/home`);
      res.end();
      return;
    }
    if (url.pathname === '/subres-check') {
      const rpSignedIn = /rp_session=ok142/.test(cookie);
      res.end(`<!doctype html><title>SUBRES-CHECK</title>
        <p id="rp">RP=${rpSignedIn ? 'SIGNED-IN' : 'GUEST'}</p>
        <p id="out">PENDING</p>
        <img id="idp-img" src="http://idp.localhost:${port}/subres-probe?kind=img" />
        <script>
          (async () => {
            const probe = async (u, creds) => {
              try {
                const r = await fetch(u, creds ? { credentials: 'include' } : {});
                return r.ok ? 'OK' : 'HTTP_' + r.status;
              } catch {
                return 'BLOCKED';
              }
            };
            const idp = await probe('http://idp.localhost:${port}/subres-probe?kind=fetch', true);
            const subIdp = await probe('http://sub.idp.localhost:${port}/subres-probe?kind=sub', true);
            const cdn = await probe('http://cdn.localhost:${port}/asset.txt', false);
            document.getElementById('out').textContent = 'IDP=' + idp + ' SUBIDP=' + subIdp + ' CDN=' + cdn;
          })();
        </script>`);
      return;
    }
  }

  if (host === 'idp.localhost' || host === 'sub.idp.localhost') {
    if (url.pathname === '/subres-probe') {
      removedIdpSubresHits++;
      if (cookie) removedIdpSubresCookies.push({ host, cookie });
      res.setHeader('access-control-allow-origin', `http://app.localhost:${port}`);
      res.setHeader('access-control-allow-credentials', 'true');
      res.setHeader('content-type', 'text/plain; charset=utf-8');
      res.end(`LEAKED:${cookie}`);
      return;
    }
  }

  if (host === 'idp.localhost') {
    if (url.pathname === '/authorize') {
      const returnTo = url.searchParams.get('returnTo') || `http://app.localhost:${port}/callback`;
      res.setHeader('set-cookie', 'idp_user=alice142; Path=/; Max-Age=3600');
      res.statusCode = 302;
      res.setHeader('location', `${returnTo}?code=valid-sso-code`);
      res.end();
      return;
    }
    if (url.pathname === '/popup') {
      const targetOrigin = url.searchParams.get('origin') || '*';
      const hasIdp = /idp_user=alice142/.test(cookie);
      res.end(`<!doctype html><title>IDP-POPUP</title>
        <p id="status">IDP_POPUP_HAS_COOKIE=${hasIdp}; HAS_OPENER=${'pending'}</p>
        <script>
          const hasOpener = Boolean(window.opener);
          document.getElementById('status').textContent = 'IDP_POPUP_HAS_COOKIE=${hasIdp}; HAS_OPENER=' + hasOpener;
          if (window.opener) {
            window.opener.postMessage('IDP_POPUP_OK', ${JSON.stringify(targetOrigin)});
          }
        </script>`);
      return;
    }
    if (url.pathname === '/frame') {
      res.end(`<!doctype html><title>IDP-FRAME</title><p>IDP_IFRAME_LOADED</p>`);
      return;
    }
  }

  res.statusCode = 404;
  res.end('not found');
});

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const siteUrl = (host, p = '/home') => `http://${host}:${port}${p}`;

const root = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), 'wcu-signin-sso-')));
const local = path.join(root, 'local');
const dshHome = path.join(root, '.dsh');
const agentDir = path.join(root, 'agent-browser');
await mkdir(local, { recursive: true });
await mkdir(dshHome, { recursive: true });
await mkdir(agentDir, { recursive: true });
const clients = [];

async function startServer(extraEnv = {}) {
  if (process.env.WCU_SSO_TRACE) console.error('[START]', JSON.stringify(extraEnv));
  const client = new McpTestClient(process.execPath, [path.join(import.meta.dirname, '../mcp/server.mjs')], {
    env: {
      ...process.env,
      LOCALAPPDATA: local,
      DSH_HOME: dshHome,
      WCU_BROWSER_HEADLESS: '1',
      WCU_BROWSER_APP: 'edge',
      WCU_BROWSER_PROFILE: agentDir,
      WCU_BROWSER_ATTACH_USER: '0',
      WCU_BROWSER_EXTENSION_PIPE: '',
      WCU_BROWSER_SIGNIN: '1',
      WCU_BROWSER_SIGNIN_MODE: 'allowlist',
      WCU_BROWSER_SIGNIN_MATCH: 'subdomains',
      WCU_BROWSER_SIGNIN_ISOLATION: 'isolated',
      ...extraEnv,
    },
  });
  clients.push(client);
  await client.init();
  if (process.env.WCU_SSO_TRACE) console.error('[STARTED]');
  return client;
}

async function call(client, tool, args, expectErrorPattern = null) {
  if (process.env.WCU_SSO_TRACE) console.error('[CALL]', tool, JSON.stringify(args).slice(0, 140));
  const response = await client.call('windows_computer_use_' + tool, args);
  if (process.env.WCU_SSO_TRACE) console.error('[DONE]', tool, response.isError ? 'ERR' : 'OK');
  if (expectErrorPattern) {
    assert.equal(response.isError, true, `Expected error matching ${expectErrorPattern}, got: ${JSON.stringify(response)}`);
    assert.match(response.content[0].text, expectErrorPattern);
    return response.content[0].text;
  }
  assert.ok(!response.isError, JSON.stringify(response));
  return { meta: JSON.parse(response.content[0].text), page: response.content[1]?.text ?? '' };
}

async function endServer(client) {
  if (process.env.WCU_SSO_TRACE) console.error('[END] closing stdin');
  client.child.stdin.end();
  for (let i = 0; i < 150 && client.child.exitCode === null && client.child.signalCode === null; i++) await delay(100);
  if (process.env.WCU_SSO_TRACE) console.error('[ENDED]', client.child.exitCode, client.child.signalCode);
  assert.ok(client.child.exitCode !== null || client.child.signalCode !== null, 'server exits when stdin closes');
}

try {
  // --- Part 3: P0 Blocked-tab recovery & error message sanitization in isolated mode ---
  {
    evilHits = 0;
    const isoClient = await startServer({
      WCU_BROWSER_SIGNIN_ISOLATION: 'isolated',
      WCU_BROWSER_SIGNIN_SITES: JSON.stringify(['app.localhost', 'idp.localhost']),
    });

    const home = await call(isoClient, 'set_value', { elementId: 'new-tab', value: siteUrl('app.localhost', '/home') });
    const tabId = home.meta.opened.id;
    assert.match(home.page, /RP=GUEST/);

    // 3a. Clicking SSO redirect in isolated mode is blocked (idp.localhost is in Selected sites but isolated)
    //     and error gives actionable "Shared" + close_window guidance without leaking paths/tokens.
    const ssoLink = (await call(isoClient, 'find', { browserTab: tabId, query: 'Sign in via Redirect SSO' })).meta.results[0];
    assert.ok(ssoLink);
    const isoErr = await call(isoClient, 'click', { elementId: ssoLink.id }, /BROWSER_SITE_ISOLATION_DENIED/);
    assert.match(isoErr, /Shared/i, 'Isolated cross-allowlist block must suggest Shared mode');
    assert.match(isoErr, /close_window/i, 'Blocked error must mention close_window escape hatch');
    assert.equal(isoErr.includes('returnTo'), false, 'Error must never leak OAuth query parameters');

    // 3b. Recover blocked tab by navigating back via <tab>:address to an allowed URL.
    const recovered = await call(isoClient, 'set_value', { elementId: `${tabId}:address`, value: siteUrl('app.localhost', '/home') });
    assert.match(recovered.page, /APP-HOME/);

    // 3c. Trigger external non-allowlisted block (evil.localhost) with secret token in query, verify 0 hits and no token leak.
    const evilLink = (await call(isoClient, 'find', { browserTab: tabId, query: 'Go External' })).meta.results[0];
    assert.ok(evilLink);
    const extErr = await call(isoClient, 'click', { elementId: evilLink.id }, /BROWSER_SITE_ISOLATION_DENIED/);
    assert.equal(evilHits, 0, 'Blocked external navigation must send 0 bytes to evil.localhost');
    assert.match(extErr, /evil\.localhost/, 'Error must include bare host for user guidance');
    assert.equal(extErr.includes('SUPERSECRET_TOKEN_142'), false, 'Error must never leak OAuth token/query');
    assert.match(extErr, /close_window/i);

    // Reading the stuck error tab still explains BROWSER_SITE_ISOLATION_DENIED (not generic BROWSER_INTERNAL_PAGE).
    await call(isoClient, 'snapshot', { browserTab: tabId }, /BROWSER_SITE_ISOLATION_DENIED/);

    // P0: close_window MUST close the blocked DSH tab cleanly instead of looping on guardPage!
    const closed = await call(isoClient, 'close_window', { browserTab: tabId });
    assert.equal(closed.meta.closed, true, 'close_window must succeed on a blocked DSH tab');

    // 3d. Open one healthy tab, then open a new-tab that immediately 302-redirects to evil.localhost.
    //     Only the newly created blocked tab is auto-closed; the healthy tab survives untouched.
    const keeper = await call(isoClient, 'set_value', { elementId: 'new-tab', value: siteUrl('app.localhost', '/home') });
    const keeperId = keeper.meta.opened.id;
    const beforeList = await call(isoClient, 'list_windows', {});
    const beforeAppTabs = beforeList.meta.browserLane.browsers.find(b => b.site === 'app.localhost')?.tabs ?? [];
    const initBlockErr = await call(isoClient, 'set_value', { elementId: 'new-tab', value: siteUrl('app.localhost', '/redirect-evil') }, /BROWSER_SITE_ISOLATION_DENIED/);
    assert.equal(evilHits, 0, 'Initial blocked redirect must leak 0 requests to evil.localhost');
    assert.equal(initBlockErr.includes('LEAKCHECK999'), false, 'Initial blocked redirect must not leak query token');
    assert.match(initBlockErr, /closed automatically/i, 'Auto-closed initial tab error must say the tab was closed');
    assert.equal(/close_window on browserTab/.test(initBlockErr), false, 'Auto-closed initial tab error must not instruct caller to close the deleted tab');
    const afterList = await call(isoClient, 'list_windows', {});
    const appBrowser = afterList.meta.browserLane.browsers.find(b => b.site === 'app.localhost');
    assert.ok(appBrowser);
    assert.equal(appBrowser.tabs.length, beforeAppTabs.length, `Newly created blocked tab should be auto-closed, leaving tab count unchanged: ${JSON.stringify(appBrowser.tabs)}`);
    assert.ok(appBrowser.tabs.some(t => t.id === keeperId), 'Healthy keeper tab must survive untouched');
    assert.equal(appBrowser.tabs.some(t => /chrome-error|redirect-evil/i.test(t.url)), false, 'No blocked error tab may remain open');

    await endServer(isoClient);
  }

  // --- Part 4: Opt-in shared allowlist mode (browserSignInIsolation: 'shared') real OAuth/SSO flow ---
  {
    evilHits = 0;
    evilCookies = [];
    const sharedClient = await startServer({
      WCU_BROWSER_SIGNIN_ISOLATION: 'shared',
      WCU_BROWSER_SIGNIN_SITES: JSON.stringify(['app.localhost', 'idp.localhost']),
    });

    // Verify health reports shared isolation and dedicated kept-allowlist-<browser> directory.
    const health = await call(sharedClient, 'health', {});
    assert.equal(health.meta.browserLane.signInIsolation, 'shared');
    assert.ok(health.meta.browserLane.keptAllowlistProfile, 'health must report keptAllowlistProfile in shared mode');
    assert.match(path.basename(health.meta.browserLane.keptAllowlistProfile), /^kept-allowlist-edge$/);

    // 4a. Top-level 302 OAuth redirect: app.localhost -> idp.localhost -> app.localhost/callback -> signed in!
    const home = await call(sharedClient, 'set_value', { elementId: 'new-tab', value: siteUrl('app.localhost', '/home') });
    const tabId = home.meta.opened.id;
    assert.match(home.page, /RP=GUEST/);
    assert.match(home.page, /IDP_IFRAME_LOADED/, 'Allowlisted IdP iframe must load inside shared allowlist profile');
    assert.equal(evilHits, 0, 'Non-allowlisted evil iframe must be blocked with 0 leaked requests');

    const ssoLink = (await call(sharedClient, 'find', { browserTab: tabId, query: 'Sign in via Redirect SSO' })).meta.results[0];
    const afterSso = await call(sharedClient, 'click', { elementId: ssoLink.id });
    assert.match(afterSso.page, /RP=SIGNED-IN/, `Cross-domain OAuth 302 redirect should sign in RP, got:\n${afterSso.page}`);

    // 4b. window.open OAuth popup preserves native opener & postMessage + reads IdP cookie!
    const popupBtn = (await call(sharedClient, 'find', { browserTab: tabId, query: 'Sign in via Popup SSO', controlType: 'Button' })).meta.results[0];
    const afterPopup = await call(sharedClient, 'click', { elementId: popupBtn.id });
    assert.ok(Array.isArray(afterPopup.meta.openedTabs) && afterPopup.meta.openedTabs.length >= 1, 'Allowlisted OAuth popup must open');
    const popupTabId = afterPopup.meta.openedTabs[0].id;
    const popupSnap = await call(sharedClient, 'accessibility_tree', { browserTab: popupTabId });
    assert.match(popupSnap.page, /IDP_POPUP_HAS_COOKIE=true/);
    assert.match(popupSnap.page, /HAS_OPENER=true/);
    const parentSnap = await call(sharedClient, 'accessibility_tree', { browserTab: tabId });
    assert.match(parentSnap.page, /POPUP=VERIFIED/, 'postMessage from OAuth popup to opener must succeed');

    // 4c. Non-allowlisted popup & navigation are STILL blocked inside shared allowlist browser (0 leaked requests)!
    const evilPopupBtn = (await call(sharedClient, 'find', { browserTab: tabId, query: 'Open Evil Popup', controlType: 'Button' })).meta.results[0];
    const afterEvilPopup = await call(sharedClient, 'click', { elementId: evilPopupBtn.id });
    assert.ok(afterEvilPopup.meta.blockedPopups?.length >= 1, 'Non-allowlisted popup must be blocked in shared mode');
    assert.equal(evilHits, 0, 'Blocked evil popup must leak 0 requests');

    // 4d. Non-allowlisted URL opened via dsh:new-tab runs in a separate temporary profile with zero cookies!
    const evilTab = await call(sharedClient, 'set_value', { elementId: 'dsh:new-tab', value: siteUrl('evil.localhost', '/check') });
    assert.match(evilTab.page, /cookie=none/);
    assert.equal(evilCookies.length, 0, 'Ephemeral tab for non-allowlisted site must never carry shared allowlist cookies');

    // 4e. Concurrent server with different shared allowlist policy fails with BROWSER_SIGNIN_POLICY_CONFLICT.
    const conflictClient = await startServer({
      WCU_BROWSER_SIGNIN_ISOLATION: 'shared',
      WCU_BROWSER_SIGNIN_SITES: JSON.stringify(['app.localhost']),
    });
    await call(conflictClient, 'set_value', { elementId: 'new-tab', value: siteUrl('app.localhost', '/home') }, /BROWSER_SIGNIN_POLICY_CONFLICT/);
    await endServer(conflictClient);

    await endServer(sharedClient);

    // 4e2. Codex Round-2 P1: After shrinking the shared allowlist (removing idp.localhost),
    //      restarting across both subdomains and exact modes MUST keep app.localhost signed in
    //      while blocking ALL subresources to previously authorized idp.localhost / sub.idp.localhost
    //      (0 leaked cookies), still allowing unrelated cdn.localhost; and corrupted metadata fails closed.
    for (const matchMode of ['subdomains', 'exact']) {
      removedIdpSubresHits = 0;
      removedIdpSubresCookies = [];
      cdnHits = 0;
      const shrunkClient = await startServer({
        WCU_BROWSER_SIGNIN_ISOLATION: 'shared',
        WCU_BROWSER_SIGNIN_MATCH: matchMode,
        WCU_BROWSER_SIGNIN_SITES: JSON.stringify(['app.localhost']),
      });
      try {
        const opened = await call(shrunkClient, 'set_value', { elementId: 'new-tab', value: siteUrl('app.localhost', '/subres-check') });
        const checkTabId = opened.meta.opened.id;
        await call(shrunkClient, 'wait_for', { browserTab: checkTabId, condition: 'text', query: 'IDP=BLOCKED', timeoutMs: 8000 });
        const snap = await call(shrunkClient, 'accessibility_tree', { browserTab: checkTabId });
        assert.match(snap.page, /RP=SIGNED-IN/, `Remaining allowlisted site must stay signed in after shrink (${matchMode})`);
        assert.match(snap.page, /IDP=BLOCKED SUBIDP=BLOCKED CDN=OK/, `Removed historical site subresources must be blocked while unrelated CDN works (${matchMode}), got:\n${snap.page}`);
        assert.equal(removedIdpSubresHits, 0, `Removed historical site must receive 0 subresource requests (${matchMode})`);
        assert.equal(removedIdpSubresCookies.length, 0, `Removed historical site must receive 0 leaked cookies (${matchMode})`);
        assert.ok(cdnHits >= 1, `Unrelated never-authorized CDN should still load (${matchMode})`);
      } finally {
        await endServer(shrunkClient);
      }
    }

    // Corrupting ONLY the authoritative history file while display metadata remains valid
    // on an existing shared profile must still fail closed on external subresources.
    {
      const sharedDir = path.join(agentDir, allowlistSharedProfileDirName('edge', ''));
      await writeFile(path.join(sharedDir, '.wcu-signin-shared-history.json'), '{corrupt-authoritative');
      cdnHits = 0;
      const corruptClient = await startServer({
        WCU_BROWSER_SIGNIN_ISOLATION: 'shared',
        WCU_BROWSER_SIGNIN_MATCH: 'subdomains',
        WCU_BROWSER_SIGNIN_SITES: JSON.stringify(['app.localhost']),
      });
      try {
        const opened = await call(corruptClient, 'set_value', { elementId: 'new-tab', value: siteUrl('app.localhost', '/subres-check') });
        const checkTabId = opened.meta.opened.id;
        await call(corruptClient, 'wait_for', { browserTab: checkTabId, condition: 'text', query: 'CDN=BLOCKED', timeoutMs: 8000 });
        assert.equal(cdnHits, 0, 'Missing metadata on an existing shared profile must fail closed on non-allowlisted subresources');
      } finally {
        await endServer(corruptClient);
      }
    }

    // 4f. Store inspection recognizes both kept-allowlist-edge AND earlier kept-site-* on disk, and clears whole shared profile cleanly.
    const inspected = inspectKeptProfiles({
      agentDir,
      settings: { browserSignIn: true, browserSignInMode: 'allowlist', browserSignInIsolation: 'shared', browserSignInSites: ['app.localhost', 'idp.localhost'] },
      inWsl: false,
    });
    assert.equal(inspected.isolation, 'shared');
    const sharedEntry = inspected.profiles.find(p => p.kind === 'allowlist-shared');
    const siteEntry = inspected.profiles.find(p => p.kind === 'site' && p.site === 'app.localhost');
    assert.ok(sharedEntry, `Expected allowlist-shared profile in store: ${JSON.stringify(inspected.profiles)}`);
    assert.ok(siteEntry, 'Earlier per-site profile from isolated mode must remain intact on disk');
    assert.equal(sharedEntry.id, allowlistSharedProfileDirName('edge', ''));
    assert.equal(siteEntry.id, siteProfileDirName('edge', '', 'app.localhost'));

    const cleared = await clearKeptProfiles({
      agentDir,
      target: 'single',
      id: sharedEntry.id,
      settings: { browserSignIn: true, browserSignInMode: 'allowlist', browserSignInIsolation: 'shared', browserSignInSites: ['app.localhost', 'idp.localhost'] },
      inWsl: false,
    });
    assert.equal(cleared.ok, true);
    assert.deepEqual(cleared.removed, [sharedEntry.id]);
    assert.equal(existsSync(path.join(agentDir, sharedEntry.id)), false, 'Shared allowlist profile must be deleted as one unit');
    assert.equal(existsSync(path.join(agentDir, siteEntry.id)), true, 'Clearing shared profile must leave per-site isolated profile untouched');
  }

  console.log(JSON.stringify({ passed: true, suite: 'browser-signin-sso' }));
} finally {
  for (const client of clients) {
    try {
      if (client.child && client.child.exitCode === null && client.child.signalCode === null) {
        client.child.stdin.end();
        for (let i = 0; i < 40 && client.child.exitCode === null && client.child.signalCode === null; i++) await delay(50);
      }
      client.close();
    } catch { }
  }
  server.closeAllConnections();
  server.close();
  await delay(300);
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => { });
}
