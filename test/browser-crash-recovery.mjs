// Regression tests for Issue #145: dead browser process detection, truthful health/listing,
// distinct BROWSER_PROCESS_EXITED errors, and clean relaunch across both direct-pipe and kept-profile modes.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BrowserLane, classifyChromiumConnectError, formatChromiumStartupFailure, resolveKeptHostStartupFailure } from '../mcp/browser.mjs';
import { profileLock } from '../mcp/browser-profile-lock.mjs';
import { makePrivateTemp } from './private-temp.mjs';

const executable = ['Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe']
  .flatMap(relative => [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean).map(root => path.join(root, relative)))
  .find(existsSync);
assert.ok(executable, 'Chrome or Edge is required');

const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-crash-recovery-'));
makePrivateTemp(tempRoot);

let sideEffectHits = 0;
let slowRelease = null;
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  res.setHeader('content-type', 'text/html; charset=utf-8');
  if (url.pathname === '/set-state') {
    res.setHeader('set-cookie', 'wcu_session=alive145; Path=/; Max-Age=3600');
    res.end(`<!doctype html><title>STATE-SET</title><script>localStorage.setItem('wcu_persist', 'kept-145');</script><p>State written</p>`);
    return;
  }
  if (url.pathname === '/check-state') {
    res.end(`<!doctype html><title>STATE-CHECK</title><p id="out"></p><script>
      const ls = localStorage.getItem('wcu_persist') || 'missing';
      const ck = document.cookie || 'none';
      document.getElementById('out').textContent = 'LS=' + ls + '; CK=' + ck;
    </script>`);
    return;
  }
  if (url.pathname === '/side-effect') {
    sideEffectHits++;
    res.end(`<!doctype html><title>SIDE-EFFECT-${sideEffectHits}</title><p>hit ${sideEffectHits}</p>`);
    return;
  }
  if (url.pathname === '/slow') {
    slowRelease = () => {
      try {
        res.end(`<!doctype html><title>SLOW-OK</title><p>done</p>`);
      } catch { }
    };
    return;
  }
  res.end(`<!doctype html><title>HELLO-145</title><main><button id="btn">Click Me</button></main>`);
});

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function killAndWait(pid, timeoutMs = 8000) {
  assert.ok(Number.isInteger(pid) && pid > 0, `expected positive pid, got ${pid}`);
  try { process.kill(pid, 'SIGKILL'); } catch {
    try { process.kill(pid); } catch { }
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isPidAlive(pid)) await delay(50);
  assert.equal(isPidAlive(pid), false, `browser process ${pid} did not exit after kill`);
}

function makeFakeBrowser(lane, overrides = {}) {
  const browser = {
    key: overrides.key ?? 'bfake1',
    url: overrides.url ?? 'pipe://fake/1',
    name: overrides.name ?? 'Fake Chrome (agent)',
    source: overrides.source ?? 'agent',
    status: overrides.status ?? 'connected',
    pid: overrides.pid ?? process.pid,
    pidNs: overrides.pidNs ?? lane.pidNs,
    agentSlot: overrides.agentSlot ?? 'ephemeral',
    gen: overrides.gen ?? ++lane.nextBrowserGen,
    cdp: overrides.cdp ?? {
      closed: false,
      lastOkAt: Date.now(),
      close() { this.closed = true; },
      async send() { return {}; },
    },
    ...overrides,
  };
  return browser;
}

const lanesToClose = [];
const createLane = (extraEnv = {}) => {
  const lane = new BrowserLane({
    env: {
      ...process.env,
      WCU_BROWSER_HEADLESS: '1',
      WCU_BROWSER_ATTACH_USER: '0',
      WCU_BROWSER_EXTENSION_PIPE: '',
      WCU_BROWSER_PROFILE: path.join(tempRoot, `profile-${lanesToClose.length}`),
      ...extraEnv,
    },
  });
  lanesToClose.push(lane);
  return lane;
};

try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // --- Part A: Deterministic unit contracts ---
  {
    const unitLane = createLane({ WCU_BROWSER_SIGNIN: '0' });

    // 1. Late exit callback from an old generation must NOT evict a newer live browser at the same URL/slot.
    const url = 'pipe://same-url/1';
    const oldBrowser = makeFakeBrowser(unitLane, { key: 'bold1', url, agentSlot: 'ephemeral', gen: 1, pid: 999999 });
    const newBrowser = makeFakeBrowser(unitLane, { key: 'bnew2', url, agentSlot: 'ephemeral', gen: 2, pid: process.pid });
    unitLane.browsers.set(url, newBrowser);
    unitLane.evictDeadBrowser(oldBrowser, { provenDead: true, reason: 'late old-gen exit' });
    assert.equal(unitLane.browsers.get(url), newBrowser, 'late old-generation eviction must not remove the new generation');
    assert.equal(unitLane.exitedAgentSlots.has('ephemeral'), false, 'superseded old generation must not mark live slot dead');
    assert.equal(unitLane.agentStartup().state, 'ready');

    // 2. Cross-namespace / unknown PID must NEVER be treated as dead by probeBrowserLiveness or sweepDeadBrowsers.
    const remoteBrowser = makeFakeBrowser(unitLane, {
      key: 'bremote',
      url: 'ws://127.0.0.1:9222/devtools/browser/remote',
      pid: 999998,
      pidNs: unitLane.pidNs === 'win32' ? 'linux' : 'win32',
      agentSlot: 'remote',
    });
    unitLane.browsers.set(remoteBrowser.url, remoteBrowser);
    assert.equal(unitLane.probeBrowserLiveness(remoteBrowser).status, 'alive', 'cross-namespace PID must remain alive');
    unitLane.sweepDeadBrowsers();
    assert.equal(unitLane.browsers.get(remoteBrowser.url), remoteBrowser, 'sweep must not evict cross-namespace browser');

    // 3. Distinct launcher child exit must NOT evict a still-alive real browser PID.
    const launcherChild = { pid: 999997, exitCode: 0, signalCode: null, killed: false };
    const distinctPidBrowser = makeFakeBrowser(unitLane, {
      key: 'bdistinct',
      url: 'pipe://distinct/1',
      pid: process.pid,
      launcherPid: 999997,
      child: launcherChild,
      agentSlot: 'distinct',
    });
    assert.equal(unitLane.probeBrowserLiveness(distinctPidBrowser).status, 'alive', 'launcher exit with distinct live real PID must remain alive');

    // 4. Slow live browser timeout must stay BROWSER_TIMEOUT (never misclassified as BROWSER_PROCESS_EXITED).
    assert.throws(
      () => unitLane.reclassifyIfBrowserDead(newBrowser, new Error('BROWSER_TIMEOUT: Page.navigate timed out after 15000 ms')),
      err => /BROWSER_TIMEOUT/.test(err.message) && !/BROWSER_PROCESS_EXITED/.test(err.message),
      'live slow browser must preserve BROWSER_TIMEOUT'
    );

    // 5. Multi-slot coexistence: killing one slot keeps agentStartup ready while listing exitedSlots;
    //    killing the last live slot transitions agentStartup to dead.
    unitLane.browsers.delete(remoteBrowser.url);
    const slotB = makeFakeBrowser(unitLane, { key: 'bslotb', url: 'pipe://slot/b', agentSlot: 'site:example.com', pid: process.pid });
    unitLane.browsers.set(slotB.url, slotB);
    unitLane.evictDeadBrowser(slotB, { provenDead: true, reason: 'simulated crash slot B' });
    const partialStartup = unitLane.agentStartup();
    assert.equal(partialStartup.state, 'ready', 'another live slot should keep agent state ready');
    assert.equal(partialStartup.exitedSlots?.length, 1);
    assert.equal(partialStartup.exitedSlots[0].slotKey, 'site:example.com');
    unitLane.evictDeadBrowser(newBrowser, { provenDead: true, reason: 'simulated crash slot A' });
    const allDeadStartup = unitLane.agentStartup();
    assert.equal(allDeadStartup.state, 'dead', 'when all agent slots exit, agent state must be dead');
    assert.equal(allDeadStartup.exitedSlots?.length, 2);

    // 6. Pre-navigation 1-shot retry: dead transport during Target.createTarget auto-recovers once.
    const retryLane = createLane({ WCU_BROWSER_SIGNIN: '0' });
    let launchCalls = 0;
    const deadBeforeNav = makeFakeBrowser(retryLane, {
      key: 'bdead0',
      url: 'pipe://retry/dead',
      pid: 999991,
      cdp: {
        closed: true,
        lastOkAt: Date.now() - 5000,
        close() { this.closed = true; },
        async send() { throw new Error('BROWSER_DISCONNECTED: pipe closed'); },
      },
    });
    const freshAfterNav = makeFakeBrowser(retryLane, {
      key: 'bfresh1',
      url: 'pipe://retry/fresh',
      pid: process.pid,
      cdp: {
        closed: false,
        lastOkAt: Date.now(),
        close() { this.closed = true; },
        async send(method) {
          if (method === 'Target.createTarget') return { targetId: 'target-fresh-1' };
          return {};
        },
      },
    });
    retryLane.browsers.set(deadBeforeNav.url, deadBeforeNav);
    retryLane.newTabBrowser = async () => {
      launchCalls++;
      if (launchCalls === 1) return deadBeforeNav;
      retryLane.browsers.set(freshAfterNav.url, freshAfterNav);
      return freshAfterNav;
    };
    retryLane.session = async tab => { tab.sessionId = 'sess-fresh-1'; return tab.sessionId; };
    retryLane.navigate = async (tab, u) => { tab.url = u; tab.loading = false; };
    retryLane.settle = async () => { };
    const recoveredTab = await retryLane.openTab(undefined, `${baseUrl}/`, {}, null);
    assert.equal(launchCalls, 2, 'openTab must auto-retry once before navigation when transport is dead');
    assert.equal(recoveredTab.browser, freshAfterNav);

    // 7. Post-navigation crash MUST NOT replay the navigation (no duplicate HTTP side effects).
    const noReplayLane = createLane({ WCU_BROWSER_SIGNIN: '0' });
    sideEffectHits = 0;
    let noReplayLaunches = 0;
    const crashAfterNavBrowser = makeFakeBrowser(noReplayLane, {
      key: 'bcrashnav',
      url: 'pipe://noreplay/1',
      pid: process.pid,
      cdp: {
        closed: false,
        lastOkAt: Date.now(),
        close() { this.closed = true; },
        async send(method) {
          if (method === 'Target.createTarget') return { targetId: 'target-side-effect' };
          return {};
        },
      },
    });
    noReplayLane.browsers.set(crashAfterNavBrowser.url, crashAfterNavBrowser);
    noReplayLane.newTabBrowser = async () => {
      noReplayLaunches++;
      return crashAfterNavBrowser;
    };
    noReplayLane.session = async tab => { tab.sessionId = 'sess-side'; return tab.sessionId; };
    noReplayLane.navigate = async (_tab, u) => {
      await fetch(u);
      // Simulate the browser dying immediately after the request hit the server.
      crashAfterNavBrowser.pid = 999992;
      crashAfterNavBrowser.cdp.closed = true;
      throw new Error('BROWSER_DISCONNECTED: pipe closed mid-navigation');
    };
    await assert.rejects(
      () => noReplayLane.openTab(undefined, `${baseUrl}/side-effect`, {}, null),
      err => /BROWSER_PROCESS_EXITED/.test(err.message) && /not a network problem/i.test(err.message)
    );
    assert.equal(noReplayLaunches, 1, 'openTab must NEVER retry after navigate has started');
    assert.equal(sideEffectHits, 1, 'HTTP server must receive exactly 1 side-effect request');

    // 8. Codex P1-1: Pre-navigation recovery must pin to DSH agent route so a newly connected
    //    personal extension browser can NEVER hijack the retry, and cancellation stops retry.
    const pinLane = createLane({ WCU_BROWSER_SIGNIN: '0' });
    const seenRouteKeys = [];
    const deadAgent = makeFakeBrowser(pinLane, {
      key: 'bdeadpin',
      url: 'pipe://pin/dead',
      pid: 999981,
      cdp: {
        closed: true,
        lastOkAt: Date.now() - 2000,
        close() { this.closed = true; },
        async send() { throw new Error('BROWSER_DISCONNECTED: pipe closed'); },
      },
    });
    const personalExt = makeFakeBrowser(pinLane, {
      key: 'bextpin',
      url: 'extension://bextpin/1',
      source: 'extension',
      pid: process.pid,
    });
    const freshAgent = makeFakeBrowser(pinLane, {
      key: 'bfreshpin',
      url: 'pipe://pin/fresh',
      pid: process.pid,
      cdp: {
        closed: false,
        lastOkAt: Date.now(),
        close() { this.closed = true; },
        async send(method) {
          if (method === 'Target.createTarget') return { targetId: 'target-pinned-agent' };
          return {};
        },
      },
    });
    pinLane.browsers.set(deadAgent.url, deadAgent);
    const origNewTabBrowser = pinLane.newTabBrowser.bind(pinLane);
    pinLane.newTabBrowser = async (key, req, u) => {
      seenRouteKeys.push(key ?? 'default');
      if (seenRouteKeys.length === 1) {
        // Personal extension connects mid-flight before the retry runs!
        pinLane.browsers.set(personalExt.url, personalExt);
        return deadAgent;
      }
      if (key === 'dsh') {
        pinLane.browsers.set(freshAgent.url, freshAgent);
        return freshAgent;
      }
      return origNewTabBrowser(key, req, u);
    };
    pinLane.session = async tab => { tab.sessionId = 'sess-pin'; return tab.sessionId; };
    pinLane.navigate = async (tab, u) => { tab.url = u; tab.loading = false; };
    pinLane.settle = async () => { };
    const pinnedTab = await pinLane.openTab(undefined, `${baseUrl}/`, {}, null);
    assert.deepEqual(seenRouteKeys, ['default', 'dsh'], 'Retry after dead agent must pin routeKey to dsh');
    assert.equal(pinnedTab.browser.source, 'agent', 'Personal extension must NEVER hijack an agent recovery retry');

    // 9. Codex P1-2: Live PID + disconnected CDP must report state "disconnected", NOT "dead".
    const discLane = createLane({ WCU_BROWSER_SIGNIN: '0' });
    const livePidDisc = makeFakeBrowser(discLane, {
      key: 'bdisc1',
      url: 'pipe://disc/1',
      pid: process.pid,
      wasConnected: true,
      cdp: { closed: true, lastOkAt: Date.now(), close() { this.closed = true; }, async send() { return {}; } },
    });
    discLane.browsers.set(livePidDisc.url, livePidDisc);
    const discProbe = discLane.probeBrowserLiveness(livePidDisc);
    assert.equal(discProbe.status, 'disconnected');
    discLane.evictDeadBrowser(livePidDisc, { provenDead: false, reason: discProbe.reason });
    assert.equal(discLane.agentStartup().state, 'disconnected', 'Disconnected transport with live PID must report disconnected, not dead');

    // 10. Codex P1-3: keptBrowser timeout must preserve DevToolsActivePort and refuse duplicate launch;
    //     ENOENT stale endpoint removes DevToolsActivePort and returns null.
    const keptProbeLane = createLane({ WCU_BROWSER_SIGNIN: '1', WCU_BROWSER_SIGNIN_MODE: 'all' });
    const fakeProfile = path.join(tempRoot, 'kept-timeout-profile');
    const { mkdir: mkdirAsync, writeFile: writeFileAsync } = await import('node:fs/promises');
    await mkdirAsync(fakeProfile, { recursive: true });
    const fakePortFile = path.join(fakeProfile, 'DevToolsActivePort');
    await writeFileAsync(fakePortFile, '0\n/devtools/pipe/dsh-wcu-cdp-timeouttest/devtools/browser/timeout-guid\n');
    keptProbeLane.connect = async () => { throw new Error('BROWSER_TIMEOUT: timed out connecting'); };
    await assert.rejects(
      () => keptProbeLane.keptBrowser(fakeProfile, { key: 'edge', name: 'Microsoft Edge', path: executable }),
      /BROWSER_PROFILE_BUSY/
    );
    assert.equal(existsSync(fakePortFile), true, 'BROWSER_TIMEOUT must NOT delete DevToolsActivePort');
    keptProbeLane.connect = async () => { const e = new Error('connect ENOENT'); e.code = 'ENOENT'; throw e; };
    const staleResult = await keptProbeLane.keptBrowser(fakeProfile, { key: 'edge', name: 'Microsoft Edge', path: executable });
    assert.equal(staleResult, null, 'ENOENT stale pipe should allow clean relaunch');
    assert.equal(existsSync(fakePortFile), false, 'ENOENT stale pipe should remove stale DevToolsActivePort');

    // 10b. Codex Round-2 P1: Transient ECONNRESET / EPIPE with a live peer lease (or unknown host status,
    //      or live host/chrome PID in dsh-host-meta.json) MUST preserve DevToolsActivePort, return
    //      BROWSER_PROFILE_BUSY, and never launch a duplicate browser. Only proven-dead host or absent
    //      endpoint with no live lease may clean up.
    {
      const peerChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      try {
        assert.ok(Number.isInteger(peerChild.pid) && peerChild.pid > 0);
        const leaseProfile = path.join(tempRoot, 'kept-lease-reset-profile');
        await mkdirAsync(leaseProfile, { recursive: true });
        const portFile = path.join(leaseProfile, 'DevToolsActivePort');
        const route = '/devtools/pipe/dsh-wcu-cdp-leasereset/devtools/browser/lease-guid';
        const expectedUrl = `ws+pipe://127.0.0.1${route}`;
        await writeFileAsync(portFile, `0\n${route}\n`);
        const leaseFile = path.join(leaseProfile, `dsh-client-${peerChild.pid}`);
        await writeFileAsync(leaseFile, expectedUrl);

        for (const code of ['ECONNRESET', 'EPIPE', 'ENOENT']) {
          keptProbeLane.connect = async () => { const e = new Error(`connect ${code}`); e.code = code; throw e; };
          await assert.rejects(
            () => keptProbeLane.keptBrowser(leaseProfile, { key: 'edge', name: 'Microsoft Edge', path: executable }),
            /BROWSER_PROFILE_BUSY/,
            `${code} with a live peer lease must return BROWSER_PROFILE_BUSY`
          );
          assert.equal(existsSync(portFile), true, `${code} with live peer lease must NOT delete DevToolsActivePort`);
        }

        // Even via launchAgent(), transient reset with live peer lease must abort instead of spawning a 2nd browser.
        const guardLane = createLane({
          WCU_BROWSER_SIGNIN: '1',
          WCU_BROWSER_SIGNIN_MODE: 'all',
          WCU_BROWSER_PROFILE: leaseProfile,
        });
        const keptDir = guardLane.keptDir({ key: 'edge', name: 'Microsoft Edge', path: executable }, null);
        await mkdirAsync(keptDir, { recursive: true });
        const keptPortFile = path.join(keptDir, 'DevToolsActivePort');
        await writeFileAsync(keptPortFile, `0\n${route}\n`);
        await writeFileAsync(path.join(keptDir, `dsh-client-${peerChild.pid}`), expectedUrl);
        guardLane.agentExecutable = () => ({ key: 'edge', name: 'Microsoft Edge', path: executable });
        guardLane.connect = async () => { const e = new Error('read ECONNRESET'); e.code = 'ECONNRESET'; throw e; };
        await assert.rejects(
          () => guardLane.ensureAgent({}, `${baseUrl}/`),
          /BROWSER_PROFILE_BUSY/,
          'ensureAgent must refuse launching a second browser when a peer lease is alive'
        );
        assert.equal(existsSync(keptPortFile), true, 'ensureAgent must preserve DevToolsActivePort on live peer ECONNRESET');

        // Remove peer lease: transient ECONNRESET with unknown host status must STILL preserve DevToolsActivePort.
        await rm(leaseFile, { force: true });
        keptProbeLane.connect = async () => { const e = new Error('read ECONNRESET'); e.code = 'ECONNRESET'; throw e; };
        await assert.rejects(
          () => keptProbeLane.keptBrowser(leaseProfile, { key: 'edge', name: 'Microsoft Edge', path: executable }),
          /BROWSER_PROFILE_BUSY/
        );
        assert.equal(existsSync(portFile), true, 'Unproven ECONNRESET without host exit proof must preserve DevToolsActivePort');

        // Live host/chrome PID recorded in dsh-host-meta.json also protects DevToolsActivePort even on ENOENT.
        const hostMetaFile = path.join(leaseProfile, 'dsh-host-meta.json');
        await writeFileAsync(hostMetaFile, JSON.stringify({
          url: expectedUrl,
          hostPid: peerChild.pid,
          chromePid: 999993,
          pidNs: keptProbeLane.pidNs,
        }));
        keptProbeLane.connect = async () => { const e = new Error('connect ENOENT'); e.code = 'ENOENT'; throw e; };
        await assert.rejects(
          () => keptProbeLane.keptBrowser(leaseProfile, { key: 'edge', name: 'Microsoft Edge', path: executable }),
          /BROWSER_PROFILE_BUSY/
        );
        assert.equal(existsSync(portFile), true, 'Live hostPid in dsh-host-meta.json must protect DevToolsActivePort');

        // Once both hostPid and chromePid are proven dead (and no live lease), cleanup succeeds even after ECONNRESET.
        await writeFileAsync(hostMetaFile, JSON.stringify({
          url: expectedUrl,
          hostPid: 999994,
          chromePid: 999993,
          pidNs: keptProbeLane.pidNs,
        }));
        keptProbeLane.connect = async () => { const e = new Error('read ECONNRESET'); e.code = 'ECONNRESET'; throw e; };
        const provenDeadRes = await keptProbeLane.keptBrowser(leaseProfile, { key: 'edge', name: 'Microsoft Edge', path: executable });
        assert.equal(provenDeadRes, null, 'Proven dead host+chrome with no live lease should allow clean relaunch');
        assert.equal(existsSync(portFile), false, 'Proven dead host+chrome should remove stale DevToolsActivePort');
        assert.equal(existsSync(hostMetaFile), false, 'Proven dead host+chrome should remove stale dsh-host-meta.json');
      } finally {
        try { peerChild.kill(); } catch { }
      }
    }

    // 11. Startup failure before ever reaching connected must keep agentStartup state "failed", not "dead".
    const failLane = createLane({ WCU_BROWSER_SIGNIN: '0' });
    const neverConnected = makeFakeBrowser(failLane, {
      key: 'bstartupfail',
      url: 'pipe://fail/1',
      pid: 999982,
      status: 'connecting',
      wasConnected: false,
    });
    failLane.agentStartError = { code: 'BROWSER_LANE_UNAVAILABLE', stage: 'startup', detail: 'exited during startup' };
    failLane.evictDeadBrowser(neverConnected, { provenDead: true, reason: 'exited during startup' });
    assert.equal(failLane.agentStartup().state, 'failed', 'Never-connected browser exit must preserve startup failed state');
  }

  // Rejected first RPC on a still-live inherited pipe must leave neither
  // the kept-profile host nor its child running, and must not leak raw CDP text.
  const runHostFixture = async (fakeScript, { executableKey = 'edge', executableName = 'Microsoft Edge', siteGuard = null, slowAttach = false } = {}) => {
    const profile = await mkdtemp(path.join(tempRoot, 'failed-start-'));
    const config = path.join(profile, 'config.json');
    const readyFile = path.join(profile, 'ready.json');
    const pidFile = path.join(profile, 'fake-child.pid');
    await writeFile(config, JSON.stringify({
      executablePath: process.execPath,
      executableName,
      executableKey,
      args: ['-e', fakeScript, pidFile],
      profile,
      readyFile,
      ...(siteGuard ? { siteGuard } : {}),
    }));
    const host = spawn(process.execPath, [path.resolve(import.meta.dirname, '../mcp/browser.mjs'), '--host-kept-profile', config],
      { windowsHide: true, timeout: slowAttach ? 24000 : 12000, stdio: 'inherit' });
    const exited = new Promise((resolve, reject) => {
      host.once('error', reject);
      host.once('exit', resolve);
    });
    if (slowAttach) {
      const lane = new BrowserLane({ env: {} });
      try {
        const browser = await profileLock(profile, async () => {
          for (let i = 0; i < 200 && !existsSync(readyFile); i++) await delay(25);
          const { url, ok } = JSON.parse(await readFile(readyFile, 'utf8'));
          assert.equal(ok, true, 'fixture must publish a ready endpoint before the slow attach');
          // The first timer expires while the starter still holds the lock.
          await delay(3300);
          return lane.connect({ url, name: 'fixture', source: 'agent' }, 3000);
        });
        // Stay connected without a lease past a second grace period, then
        // disconnect before the starter could write its first lease.
        await delay(3300);
        assert.equal((await browser.cdp.send('Browser.getVersion')).product, 'Fixture');
      } finally { lane.close(); }
    }
    const code = await exited;
    const ready = JSON.parse(await readFile(readyFile, 'utf8'));
    const childPid = existsSync(pidFile) ? Number((await readFile(pidFile, 'utf8')).trim()) : null;
    return { profile, code, ready, childPid };
  };

  {
    const fake = `
      const { writeFileSync } = require('node:fs');
      const { Socket } = require('node:net');
      writeFileSync(process.argv[1], String(process.pid));
      const input = new Socket({ fd: 3, readable: true, writable: false });
      const output = new Socket({ fd: 4, readable: false, writable: true });
      input.once('data', () => {
        output.write(JSON.stringify({ id: 1, error: { message: 'fixture-rejected-' + process.pid } }) + '\\0');
      });
      setTimeout(() => process.exit(1), 30000);
    `;
    const { profile, code, ready, childPid } = await runHostFixture(fake, { executableKey: 'custom', executableName: 'fixture' });
    assert.equal(ready.ok, false);
    assert.equal(ready.startup.stage, 'devtools');
    assert.equal(ready.startup.phase, 'Browser.getVersion');
    assert.equal(ready.startup.reason, 'cdp_error');
    assert.ok(!/fixture-rejected-/.test(ready.error), 'raw CDP error text must not leak into ready.error');
    assert.equal(code, 0, 'host must exit by itself on a rejected handshake');
    assert.ok(Number.isInteger(childPid) && childPid > 0);
    assert.equal(isPidAlive(childPid), false, 'failed startup left a child behind');
    assert.equal(existsSync(path.join(profile, 'DevToolsActivePort')), false);
    assert.equal(existsSync(path.join(profile, 'dsh-host-meta.json')), false);
  }

  // The owner dies before it registers a lease. The ready host must still
  // request a graceful close, without a second client or an external watcher.
  {
    const fake = `
      const { writeFileSync } = require('node:fs');
      const { Socket } = require('node:net');
      writeFileSync(process.argv[1], String(process.pid));
      const input = new Socket({ fd: 3, readable: true, writable: false });
      const output = new Socket({ fd: 4, readable: false, writable: true });
      let pending = '';
      input.on('data', chunk => {
        const parts = (pending + chunk.toString()).split('\\0');
        pending = parts.pop();
        for (const raw of parts) {
          const { id, method } = JSON.parse(raw);
          const close = method === 'Browser.close';
          if (close) writeFileSync(process.argv[1] + '.closed', method);
          const result = method === 'Browser.getVersion' ? { product: 'Fixture', userAgent: 'Fixture' } : {};
          output.write(JSON.stringify({ id, result }) + '\\0', () => { if (close) process.exit(0); });
        }
      });
      input.on('end', () => process.exit(1));
    `;
    await Promise.all([false, true].map(async slowAttach => {
      const { profile, code, ready, childPid } = await runHostFixture(fake, { executableKey: 'custom', executableName: 'fixture', slowAttach });
      assert.equal(ready.ok, true);
      assert.equal(ready.chromePid, childPid);
      assert.equal(code, 0, 'unclaimed host should exit without a forced kill');
      assert.equal(await readFile(path.join(profile, 'fake-child.pid.closed'), 'utf8'), 'Browser.close');
      assert.equal(isPidAlive(childPid), false);
      assert.equal(existsSync(path.join(profile, 'DevToolsActivePort')), false);
      assert.equal(existsSync(path.join(profile, 'dsh-host-meta.json')), false);
    }));
  }

  // Issue #293 kept-profile startup diagnostics: EOF-before-exit race, immediate exit 0,
  // pipe-closed without exit, siteGuard failure after handshake, close-before-publish during guard, and post-ready connect sanitization.
  {
    // 1. Pipe EOF arrives before child exit 0: host waits briefly and records real exitCode 0.
    const eofThenExit = `
      const { Socket } = require('node:net');
      const input = new Socket({ fd: 3, readable: true, writable: false });
      const output = new Socket({ fd: 4, readable: false, writable: true });
      input.once('data', () => {
        input.destroy();
        output.end();
        output.destroy();
        setTimeout(() => process.exit(0), 25);
      });
    `;
    const r1 = await runHostFixture(eofThenExit);
    assert.equal(r1.code, 0);
    assert.equal(r1.ready.ok, false);
    assert.equal(r1.ready.startup.stage, 'devtools');
    assert.equal(r1.ready.startup.phase, 'Browser.getVersion');
    assert.equal(r1.ready.startup.reason, 'exit');
    assert.equal(r1.ready.startup.exitCode, 0);
    assert.equal(r1.ready.startup.handshakeSucceeded, false);
    assert.equal(existsSync(path.join(r1.profile, 'DevToolsActivePort')), false);
    assert.equal(existsSync(path.join(r1.profile, 'dsh-host-meta.json')), false);

    // 2. Immediate exit 0 before handshake.
    const r2 = await runHostFixture('process.exit(0);');
    assert.equal(r2.code, 0);
    assert.equal(r2.ready.ok, false);
    assert.equal(r2.ready.startup.stage, 'devtools');
    assert.equal(r2.ready.startup.reason, 'exit');
    assert.equal(r2.ready.startup.exitCode, 0);
    assert.equal(existsSync(path.join(r2.profile, 'DevToolsActivePort')), false);

    // 3. Pipe EOF only while child stays alive: must report pipe_closed without inventing an exit code, then reap child.
    const eofOnly = `
      const { writeFileSync } = require('node:fs');
      const { Socket } = require('node:net');
      writeFileSync(process.argv[1], String(process.pid));
      const input = new Socket({ fd: 3, readable: true, writable: false });
      const output = new Socket({ fd: 4, readable: false, writable: true });
      input.once('data', () => {
        input.destroy();
        output.end();
        output.destroy();
      });
      setTimeout(() => process.exit(0), 30000);
    `;
    const r3 = await runHostFixture(eofOnly);
    assert.equal(r3.code, 0);
    assert.equal(r3.ready.ok, false);
    assert.equal(r3.ready.startup.stage, 'devtools');
    assert.equal(r3.ready.startup.reason, 'pipe_closed');
    assert.equal(r3.ready.startup.exitCode, undefined, 'host must never attribute its own child.kill() as browser exitCode');
    assert.ok(Number.isInteger(r3.childPid) && r3.childPid > 0);
    assert.equal(isPidAlive(r3.childPid), false, 'pipe-closed child must be reaped');
    assert.equal(existsSync(path.join(r3.profile, 'DevToolsActivePort')), false);

    // 4. First handshake succeeds, then Target.setAutoAttach is rejected: phase=Target.setAutoAttach, handshakeSucceeded=true.
    const guardReject = `
      const { writeFileSync } = require('node:fs');
      const { Socket } = require('node:net');
      writeFileSync(process.argv[1], String(process.pid));
      const input = new Socket({ fd: 3, readable: true, writable: false });
      const output = new Socket({ fd: 4, readable: false, writable: true });
      let buf = '';
      input.on('data', chunk => {
        buf += chunk.toString('utf8');
        const parts = buf.split('\\0');
        buf = parts.pop();
        for (const raw of parts) {
          if (!raw.trim()) continue;
          const msg = JSON.parse(raw);
          if (msg.method === 'Browser.getVersion') {
            output.write(JSON.stringify({ id: msg.id, result: { product: 'Edge/158' } }) + '\\0');
          } else if (msg.method === 'Target.setAutoAttach') {
            output.write(JSON.stringify({ id: msg.id, error: { message: 'secret-guard-error' } }) + '\\0');
          }
        }
      });
      setTimeout(() => process.exit(1), 30000);
    `;
    const r4 = await runHostFixture(guardReject, {
      siteGuard: { mode: 'isolated', site: 'example.com', sites: ['example.com'], matchMode: 'etld1' },
    });
    assert.equal(r4.code, 0);
    assert.equal(r4.ready.ok, false);
    assert.equal(r4.ready.startup.stage, 'devtools');
    assert.equal(r4.ready.startup.phase, 'Target.setAutoAttach');
    assert.equal(r4.ready.startup.reason, 'cdp_error');
    assert.equal(r4.ready.startup.handshakeSucceeded, true);
    assert.ok(!/secret-guard-error|example\.com/.test(r4.ready.error));
    assert.ok(Number.isInteger(r4.childPid) && r4.childPid > 0, 'siteGuard fixture must record positive child PID');
    assert.equal(isPidAlive(r4.childPid), false);
    assert.equal(existsSync(path.join(r4.profile, 'DevToolsActivePort')), false);

    // 5a. Close observed BEFORE publication (Browser.getVersion succeeds, then pipe closes before Target.setAutoAttach completes):
    //     must settle ready.ok=false with no url, no published endpoints, and no elevation hint.
    const closeBeforePublish = `
      const { writeFileSync } = require('node:fs');
      const { Socket } = require('node:net');
      writeFileSync(process.argv[1], String(process.pid));
      const input = new Socket({ fd: 3, readable: true, writable: false });
      const output = new Socket({ fd: 4, readable: false, writable: true });
      let buf = '';
      input.on('data', chunk => {
        buf += chunk.toString('utf8');
        const parts = buf.split('\\0');
        buf = parts.pop();
        for (const raw of parts) {
          if (!raw.trim()) continue;
          const msg = JSON.parse(raw);
          if (msg.method === 'Browser.getVersion') {
            output.write(JSON.stringify({ id: msg.id, result: { product: 'Edge/158' } }) + '\\0');
          } else if (msg.method === 'Target.setAutoAttach') {
            input.destroy();
            output.end();
            output.destroy();
            setTimeout(() => process.exit(0), 25);
          }
        }
      });
    `;
    const r5 = await runHostFixture(closeBeforePublish, {
      siteGuard: { mode: 'isolated', site: 'example.com', sites: ['example.com'], matchMode: 'etld1' },
    });
    assert.equal(r5.code, 0);
    assert.equal(r5.ready.ok, false);
    assert.equal(r5.ready.url, undefined);
    assert.equal(r5.ready.startup.stage, 'devtools');
    assert.equal(r5.ready.startup.phase, 'Target.setAutoAttach');
    assert.equal(r5.ready.startup.handshakeSucceeded, true);
    assert.ok(Number.isInteger(r5.childPid) && r5.childPid > 0);
    assert.equal(isPidAlive(r5.childPid), false);
    assert.equal(existsSync(path.join(r5.profile, 'DevToolsActivePort')), false);
    assert.equal(existsSync(path.join(r5.profile, 'dsh-host-meta.json')), false);

    // 5b. Post-ready parent first this.connect failure on a fresh kept profile must clean up PIDs,
    //     strip ws+pipe URL & raw path/CDP text, attach browserStartup, and never emit elevation hints.
    {
      const connectFailProfile = await mkdtemp(path.join(tempRoot, 'kept-connect-fail-'));
      const connectFailLane = new BrowserLane({
        env: {
          ...process.env,
          WCU_BROWSER_SIGNIN: '1',
          WCU_BROWSER_SIGNIN_MODE: 'all',
          WCU_BROWSER_HEADLESS: '1',
          WCU_BROWSER_ATTACH_USER: '0',
          WCU_BROWSER_PROFILE: connectFailProfile,
          WCU_BROWSER_EXE: executable,
        },
      });
      connectFailLane.extensionListener = { state: 'listening', role: 'primary', serverElevated: true };
      connectFailLane.agentExecutable = () => ({ key: 'edge', name: 'Microsoft Edge', path: executable });
      let seenCandidateUrl = '';
      connectFailLane.connect = async candidate => {
        seenCandidateUrl = String(candidate?.url || '');
        throw new Error(`could not connect to ${seenCandidateUrl} (C:\\Users\\Alice\\secret\\pipe-err)`);
      };
      let thrown = null;
      try {
        await connectFailLane.ensureAgent({});
      } catch (err) {
        thrown = err;
      }
      assert.ok(thrown, 'post-ready connect failure must reject ensureAgent');
      assert.match(seenCandidateUrl, /^ws\+pipe:\/\//, 'kept host must have published ready.ok=true with ws+pipe URL');
      assert.match(thrown.message, /^BROWSER_LANE_UNAVAILABLE: Microsoft Edge closed its DevTools pipe during startup \(connect\)/);
      assert.ok(!/ws\+pipe:|Alice|secret|pipe-err|administrator|elevated/i.test(thrown.message), `must sanitize connect error: ${thrown.message}`);
      const startupState = connectFailLane.agentStartup();
      assert.equal(startupState.state, 'failed');
      assert.equal(startupState.error.stage, 'devtools');
      assert.equal(startupState.error.phase, 'connect');
      assert.equal(startupState.error.reason, 'pipe_closed');
      assert.ok(!/ws\+pipe:|Alice|secret|pipe-err|administrator|elevated/i.test(startupState.error.detail));
      assert.ok(startupState.error.detail.length < 320);
      await delay(100);
      await connectFailLane.shutdown();
    }

    // 5c. Throwaway launchAgent connect failure preserves initial timeout / cdp_error classification
    //     (never overwritten by late child exit or kill, and CDP text containing "timed out" stays cdp_error).
    for (const [label, connectErr, expectedReason] of [
      ['real BROWSER_TIMEOUT', new Error('BROWSER_TIMEOUT: Browser.getVersion did not answer within 15000 ms'), 'timeout'],
      ['CDP rejection containing timed out', new Error('Target.setDiscoverTargets: operation timed out'), 'cdp_error'],
    ]) {
      const ephemProfile = await mkdtemp(path.join(tempRoot, 'ephem-classify-'));
      const ephemLane = new BrowserLane({
        env: {
          ...process.env,
          WCU_BROWSER_SIGNIN: '0',
          WCU_BROWSER_HEADLESS: '1',
          WCU_BROWSER_ATTACH_USER: '0',
          WCU_BROWSER_PROFILE: ephemProfile,
          WCU_BROWSER_EXE: process.execPath,
        },
      });
      ephemLane.extensionListener = { state: 'listening', role: 'primary', serverElevated: true };
      ephemLane.agentExecutable = () => ({ key: 'edge', name: 'Microsoft Edge', path: process.execPath });
      ephemLane.connect = async () => { throw connectErr; };
      let ephemErr = null;
      try {
        await ephemLane.ensureAgent({});
      } catch (err) {
        ephemErr = err;
      }
      assert.ok(ephemErr, `${label} must reject`);
      const st = ephemLane.agentStartup();
      assert.equal(st.state, 'failed', label);
      assert.equal(st.error.stage, 'devtools', label);
      assert.equal(st.error.phase, 'connect', label);
      assert.equal(st.error.reason, expectedReason, label);
      assert.equal('exitCode' in st.error, false, `${label} must not be overwritten by late exit`);
      assert.ok(!/administrator|elevated|operation timed out|15000 ms/i.test(ephemErr.message), `${label} leaked raw/elevation text: ${ephemErr.message}`);
      assert.ok(st.error.detail.length < 320, label);
      await ephemLane.shutdown();
    }

    // 6. Connect error classification (exact BROWSER_TIMEOUT vs CDP error containing "timed out").
    assert.equal(classifyChromiumConnectError(new Error('BROWSER_TIMEOUT: Browser.getVersion did not answer within 15000 ms')), 'timeout');
    assert.equal(classifyChromiumConnectError(new Error('BROWSER_TIMEOUT: timed out connecting to ws+pipe://127.0.0.1/devtools/pipe/abc')), 'timeout');
    assert.equal(classifyChromiumConnectError(new Error('timed out connecting to ws+pipe://127.0.0.1/devtools/pipe/abc')), 'timeout');
    assert.equal(classifyChromiumConnectError(new Error('Target.setDiscoverTargets: operation timed out')), 'cdp_error');
    assert.equal(classifyChromiumConnectError(new Error('BROWSER_DISCONNECTED: the browser closed its DevTools connection')), 'pipe_closed');
    assert.equal(classifyChromiumConnectError(new Error('ws+pipe://127.0.0.1/devtools/pipe/x closed before the WebSocket upgrade')), 'pipe_closed');
    assert.equal(classifyChromiumConnectError(new Error('could not connect to ws+pipe://127.0.0.1/devtools/pipe/x (ENOENT)')), 'pipe_closed');
    assert.equal(classifyChromiumConnectError(new Error('ws+pipe://127.0.0.1/devtools/pipe/x refused the WebSocket upgrade (HTTP/1.1 500)')), 'pipe_closed');
    assert.equal(classifyChromiumConnectError(new Error('arbitrary error'), { pipeClosed: true }), 'pipe_closed');

    // 7. Parent ready-vs-host precedence, strict whitelist stripping, and pure table tests.
    const browserBeatsHost = resolveKeptHostStartupFailure({
      ready: {
        ok: false,
        error: 'C:\\Users\\Alice\\secret\\raw-error',
        startup: { stage: 'devtools', phase: 'Browser.getVersion', reason: 'exit', exitCode: 0, handshakeSucceeded: false, extra: 'http://evil.test/leak', processError: 'ENOENT C:\\secret\\path' },
      },
      hostExit: { stage: 'host', phase: 'ready', reason: 'exit', exitCode: 0 },
    });
    assert.equal(browserBeatsHost.stage, 'devtools');
    assert.equal(browserBeatsHost.exitCode, 0);
    assert.equal('extra' in browserBeatsHost, false);
    assert.equal('processError' in browserBeatsHost, false, 'path-bearing raw processError must be stripped');
    assert.equal('handshakeSucceeded' in browserBeatsHost, false, 'contradictory exit + processError must not keep handshakeSucceeded');

    // Resolve -> format pipeline: clean early exit 0 keeps elevation hint, while contradictory exit + signal/processError degrades neutrally.
    const cleanResolved = resolveKeptHostStartupFailure({
      ready: { ok: false, startup: { stage: 'devtools', phase: 'Browser.getVersion', reason: 'exit', exitCode: 0, handshakeSucceeded: false } },
      hostExit: { stage: 'host', phase: 'ready', reason: 'exit', exitCode: 0 },
    });
    const cleanFormatted = formatChromiumStartupFailure({
      appKey: 'edge', appName: 'Microsoft Edge', platform: 'win32', inWsl: false, serverElevated: true, startup: cleanResolved,
    });
    assert.match(cleanFormatted.detail, /running elevated/i);
    assert.ok(cleanFormatted.detail.length < 320);

    for (const [label, contradictoryStartup] of [
      ['resolve->format exit 0 + signal', { stage: 'devtools', phase: 'Browser.getVersion', reason: 'exit', exitCode: 0, handshakeSucceeded: false, signal: 'SIGTERM' }],
      ['resolve->format exit 0 + processError', { stage: 'devtools', phase: 'Browser.getVersion', reason: 'exit', exitCode: 0, handshakeSucceeded: false, processError: 'ENOENT' }],
    ]) {
      const resolved = resolveKeptHostStartupFailure({ ready: { ok: false, startup: contradictoryStartup } });
      const formatted = formatChromiumStartupFailure({
        appKey: 'edge', appName: 'Microsoft Edge', platform: 'win32', inWsl: false, serverElevated: true, startup: resolved,
      });
      assert.equal(formatted.browserStartup.exitCode, 0, label);
      assert.ok(!/administrator|elevated|de-elevat/i.test(formatted.detail), `${label} must not emit elevation hint: ${formatted.detail}`);
      assert.ok(formatted.detail.length < 320, label);
    }

    for (const [label, hostInput, expected] of [
      ['host exit 0', { hostExit: { stage: 'host', phase: 'ready', reason: 'exit', exitCode: 0 } }, { stage: 'host', exitCode: 0 }],
      ['host signal', { hostExit: { stage: 'host', phase: 'ready', reason: 'signal', signal: 'SIGTERM' } }, { stage: 'host', signal: 'SIGTERM' }],
      ['host spawn_error', { hostExit: { stage: 'host', phase: 'launch', reason: 'spawn_error', processError: 'ENOENT' } }, { stage: 'host', processError: 'ENOENT' }],
      ['host timeout', { timedOut: true, readyMs: 25000 }, { stage: 'host', reason: 'timeout' }],
    ]) {
      const resolved = resolveKeptHostStartupFailure(hostInput);
      assert.equal(resolved.stage, expected.stage, label);
      const formatted = formatChromiumStartupFailure({ appKey: 'edge', appName: 'Microsoft Edge', platform: 'win32', serverElevated: true, startup: resolved });
      assert.equal(formatted.browserStartup.stage, 'host', label);
      assert.match(formatted.detail, /kept-profile host/, label);
      assert.ok(!/administrator|elevated/i.test(formatted.detail), `${label} must not guess Edge elevation`);
      assert.ok(formatted.detail.length < 320, label);
    }

    // 3-state elevation table for Windows real Edge early exit 0.
    const elevTrue = formatChromiumStartupFailure({
      appKey: 'edge', appName: 'Microsoft Edge', platform: 'win32', inWsl: false, serverElevated: true,
      startup: { stage: 'devtools', phase: 'Browser.getVersion', reason: 'exit', exitCode: 0, handshakeSucceeded: false },
    });
    assert.match(elevTrue.message, /^BROWSER_LANE_UNAVAILABLE: Microsoft Edge exited during startup \(code 0\)/);
    assert.match(elevTrue.detail, /running elevated/i);
    assert.match(elevTrue.detail, /administrator mode/i);
    assert.equal(elevTrue.browserStartup.serverElevated, true);
    assert.ok(elevTrue.detail.length < 320);

    const elevUnknown = formatChromiumStartupFailure({
      appKey: 'edge', appName: 'Microsoft Edge', platform: 'win32', inWsl: false, serverElevated: undefined,
      startup: { stage: 'devtools', phase: 'connect', reason: 'exit', exitCode: 0, handshakeSucceeded: false },
    });
    assert.match(elevUnknown.message, /^BROWSER_LANE_UNAVAILABLE: Microsoft Edge exited during startup \(code 0\)/);
    assert.match(elevUnknown.detail, /if DSH is running as administrator/i);
    assert.ok(!/this MCP server is running elevated/i.test(elevUnknown.detail));
    assert.equal('serverElevated' in elevUnknown.browserStartup, false);
    assert.ok(elevUnknown.detail.length < 320);

    const elevFalse = formatChromiumStartupFailure({
      appKey: 'edge', appName: 'Microsoft Edge', platform: 'win32', inWsl: false, serverElevated: false,
      startup: { stage: 'devtools', phase: 'Browser.getVersion', reason: 'exit', exitCode: 0, handshakeSucceeded: false },
    });
    assert.match(elevFalse.message, /^BROWSER_LANE_UNAVAILABLE: Microsoft Edge exited during startup \(code 0\)/);
    assert.ok(!/administrator|elevated/i.test(elevFalse.detail));
    assert.equal(elevFalse.browserStartup.serverElevated, false);
    assert.ok(elevFalse.detail.length < 320);

    // Counterexamples: Chrome, custom EXE, WSL, non-zero exit, pipe_closed, timeout, post-handshake phases,
    // contradictory field combinations, and missing/unknown evidence must NOT guess elevation.
    for (const [label, opts] of [
      ['chrome exit 0', { appKey: 'chrome', appName: 'Google Chrome', platform: 'win32', serverElevated: true, startup: { stage: 'devtools', phase: 'Browser.getVersion', reason: 'exit', exitCode: 0, handshakeSucceeded: false } }],
      ['custom exe exit 0', { appKey: 'custom', appName: 'C:\\Users\\Alice\\msedge.exe', platform: 'win32', serverElevated: true, startup: { stage: 'devtools', phase: 'Browser.getVersion', reason: 'exit', exitCode: 0, handshakeSucceeded: false } }],
      ['wsl edge exit 0', { appKey: 'edge', appName: 'Microsoft Edge', platform: 'win32', inWsl: true, serverElevated: true, startup: { stage: 'devtools', phase: 'Browser.getVersion', reason: 'exit', exitCode: 0, handshakeSucceeded: false } }],
      ['edge exit 1', { appKey: 'edge', appName: 'Microsoft Edge', platform: 'win32', serverElevated: true, startup: { stage: 'devtools', phase: 'Browser.getVersion', reason: 'exit', exitCode: 1, handshakeSucceeded: false } }],
      ['edge pipe_closed no code', { appKey: 'edge', appName: 'Microsoft Edge', platform: 'win32', serverElevated: true, startup: { stage: 'devtools', phase: 'Browser.getVersion', reason: 'pipe_closed', handshakeSucceeded: false } }],
      ['edge timeout', { appKey: 'edge', appName: 'Microsoft Edge', platform: 'win32', serverElevated: true, startup: { stage: 'devtools', phase: 'Browser.getVersion', reason: 'timeout', timeoutSec: 20, handshakeSucceeded: false } }],
      ['edge siteGuard exit 0', { appKey: 'edge', appName: 'Microsoft Edge', platform: 'win32', serverElevated: true, startup: { stage: 'devtools', phase: 'Target.setAutoAttach', reason: 'exit', exitCode: 0, handshakeSucceeded: true } }],
      ['edge post-handshake connect exit 0', { appKey: 'edge', appName: 'Microsoft Edge', platform: 'win32', serverElevated: true, startup: { stage: 'devtools', phase: 'connect', reason: 'exit', exitCode: 0, handshakeSucceeded: true } }],
      ['edge unknown stage exit 0', { appKey: 'edge', appName: 'Microsoft Edge', platform: 'win32', serverElevated: true, startup: { stage: 'bogus', phase: 'Browser.getVersion', reason: 'exit', exitCode: 0, handshakeSucceeded: false } }],
      ['edge missing handshakeSucceeded', { appKey: 'edge', appName: 'Microsoft Edge', platform: 'win32', serverElevated: true, startup: { stage: 'devtools', phase: 'Browser.getVersion', reason: 'exit', exitCode: 0 } }],
      ['edge missing phase', { appKey: 'edge', appName: 'Microsoft Edge', platform: 'win32', serverElevated: true, startup: { stage: 'devtools', reason: 'exit', exitCode: 0, handshakeSucceeded: false } }],
      ['edge contradictory timeout+exitCode 0', { appKey: 'edge', appName: 'Microsoft Edge', platform: 'win32', serverElevated: true, startup: { stage: 'devtools', phase: 'Browser.getVersion', reason: 'timeout', exitCode: 0, handshakeSucceeded: false } }],
      ['edge contradictory spawn_error+exitCode 0', { appKey: 'edge', appName: 'Microsoft Edge', platform: 'win32', serverElevated: true, startup: { stage: 'devtools', phase: 'launch', reason: 'spawn_error', exitCode: 0, handshakeSucceeded: false } }],
    ]) {
      const f = formatChromiumStartupFailure(opts);
      assert.ok(!/administrator|elevated|de-elevat/i.test(f.detail), `${label} must not emit elevation hint: ${f.detail}`);
      assert.ok(!/C:\\|Alice|https?:\/\//i.test(f.message), `${label} must not leak paths/URLs: ${f.message}`);
      assert.ok(f.detail.length < 320, `${label} exceeded 320 chars: ${f.detail.length}`);
      if (label.includes('contradictory')) {
        assert.equal('exitCode' in f.browserStartup, false, `${label} must strip contradictory exitCode`);
      }
    }
  }

  // CDP acknowledges Browser.close before the process exits. Don't kill it mid-shutdown.
  {
    const lane = createLane({ WCU_BROWSER_SIGNIN: '0' });
    let kills = 0;
    const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill() { kills++; } });
    const browser = makeFakeBrowser(lane, { child, tempProfileDir: path.join(tempRoot, 'graceful') });
    browser.cdp.send = async method => {
      assert.equal(method, 'Browser.close');
      setImmediate(() => { child.exitCode = 0; child.emit('exit', 0); });
    };
    lane.browsers.set(browser.url, browser);
    lane.agentChildren.add(child);
    await lane.shutdown();
    assert.equal(child.exitCode, 0);
    assert.equal(kills, 0);
  }

  // --- Part B: Real headless Chromium/Edge direct-pipe crash & recovery ---
  {
    const lane = createLane({ WCU_BROWSER_SIGNIN: '0' });
    const opened = await lane.run('set_value', { elementId: 'new-tab', value: `${baseUrl}/` }, {});
    const tabId = opened.meta.opened.id;
    assert.match(opened.text, /HELLO-145/);

    const aliveHealth = await lane.health();
    assert.equal(aliveHealth.agent.state, 'ready');
    assert.equal(aliveHealth.connected.length, 1);
    const oldPid = aliveHealth.connected[0].processId;
    assert.ok(Number.isInteger(oldPid) && oldPid > 0, 'health must report live browser PID');
    assert.ok(typeof aliveHealth.connected[0].lastCdpOkAt === 'string' && !Number.isNaN(Date.parse(aliveHealth.connected[0].lastCdpOkAt)), 'health must report lastCdpOkAt');
    assert.ok(Number.isInteger(aliveHealth.connected[0].lastCdpOkAgeMs) && aliveHealth.connected[0].lastCdpOkAgeMs >= 0);

    // Force-kill the real browser process out-of-band.
    await killAndWait(oldPid);
    await delay(150);

    const deadHealth = await lane.health();
    assert.equal(deadHealth.agent.state, 'dead', `expected dead after SIGKILL, got ${JSON.stringify(deadHealth.agent)}`);
    assert.equal(deadHealth.connected.length, 0, 'dead browser must be evicted from health.connected');
    assert.match(deadHealth.agent.hint ?? '', /new-tab/i);

    const deadList = await lane.annotateWindows({ windows: [] });
    assert.equal(deadList.browserLane.agent.state, 'dead');
    assert.equal(deadList.browserLane.browsers.length, 0, 'list_windows must not show ghost tabs from a dead browser');

    // Operating on the stale tab ID must immediately return BROWSER_PROCESS_EXITED (never BROWSER_TIMEOUT or generic tab-not-found).
    await assert.rejects(
      () => lane.run('tree', { browserTab: tabId }, {}),
      err => /BROWSER_PROCESS_EXITED/.test(err.message) && /not a network problem/i.test(err.message) && /new-tab/i.test(err.message),
      'stale tab after browser death must throw BROWSER_PROCESS_EXITED'
    );

    // Opening a new tab must automatically relaunch a fresh browser and clear the dead state.
    const relaunched = await lane.run('set_value', { elementId: 'new-tab', value: `${baseUrl}/` }, {});
    assert.match(relaunched.text, /HELLO-145/);
    const recoveredHealth = await lane.health();
    assert.equal(recoveredHealth.agent.state, 'ready');
    assert.equal(recoveredHealth.connected.length, 1);
    const newPid = recoveredHealth.connected[0].processId;
    assert.ok(Number.isInteger(newPid) && newPid > 0 && newPid !== oldPid, `expected new PID != ${oldPid}, got ${newPid}`);

    // Intentional shutdown must NOT record dead state.
    await lane.shutdown();
    const afterShutdown = lane.agentStartup();
    assert.notEqual(afterShutdown.state, 'dead', 'intentional shutdown must not report dead');
  }

  // --- Part C: Real headless Chromium/Edge kept-profile crash, stale DevToolsActivePort cleanup & state preservation ---
  {
    const keptRoot = path.join(tempRoot, 'kept-profile-test');
    const keptEnv = {
      WCU_BROWSER_PROFILE: keptRoot,
      WCU_BROWSER_SIGNIN: '1',
      WCU_BROWSER_SIGNIN_MODE: 'all',
    };

    // First persist a sign-in cleanly so Chromium flushes cookies/localStorage to the kept profile on disk.
    const seedLane = createLane(keptEnv);
    const seeded = await seedLane.run('set_value', { elementId: 'new-tab', value: `${baseUrl}/set-state` }, {});
    assert.match(seeded.text, /STATE-SET/);
    await seedLane.shutdown();

    // Now launch a fresh lane on the same kept profile, verify state loaded, then SIGKILL the browser mid-session.
    const lane = createLane(keptEnv);
    const first = await lane.run('set_value', { elementId: 'new-tab', value: `${baseUrl}/check-state` }, {});
    const oldTabId = first.meta.opened.id;
    assert.match(first.text, /LS=kept-145/, `seeded kept-profile state should load before crash, got:\n${first.text}`);

    const aliveHealth = await lane.health();
    assert.equal(aliveHealth.agent.state, 'ready');
    assert.ok(aliveHealth.keptProfile, 'keptProfile path must be reported');
    const oldPid = aliveHealth.connected[0].processId;
    assert.ok(Number.isInteger(oldPid) && oldPid > 0);
    const portFile = path.join(aliveHealth.keptProfile, 'DevToolsActivePort');
    assert.equal(existsSync(portFile), true, 'kept-profile host should write DevToolsActivePort while alive');

    // Kill the real browser process directly (simulating OOM/crash/Task Manager kill).
    await killAndWait(oldPid);
    // Allow kept-profile host to observe cdpPipe.onclose and clean up DevToolsActivePort.
    for (let i = 0; i < 40 && existsSync(portFile); i++) await delay(100);
    assert.equal(existsSync(portFile), false, 'kept-profile host must clean up stale DevToolsActivePort on browser death');

    const deadHealth = await lane.health();
    assert.equal(deadHealth.agent.state, 'dead', `expected dead for kept-profile crash, got ${JSON.stringify(deadHealth.agent)}`);
    assert.equal(deadHealth.connected.length, 0);

    await assert.rejects(
      () => lane.run('snapshot', { browserTab: oldTabId }, {}),
      err => /BROWSER_PROCESS_EXITED/.test(err.message) && /not a network problem/i.test(err.message)
    );

    // Relaunch with new-tab: must seamlessly recover on the SAME kept profile and preserve persisted sign-in state.
    const second = await lane.run('set_value', { elementId: 'new-tab', value: `${baseUrl}/check-state` }, {});
    assert.match(second.text, /LS=kept-145/, `kept-profile localStorage should survive browser crash & relaunch, got:\n${second.text}`);
    assert.match(second.text, /wcu_session=alive145/, `kept-profile cookie should survive browser crash & relaunch, got:\n${second.text}`);
    const recoveredHealth = await lane.health();
    assert.equal(recoveredHealth.agent.state, 'ready');
    assert.notEqual(recoveredHealth.connected[0].processId, oldPid);

    await lane.shutdown();
  }

  console.log(JSON.stringify({ passed: true, suite: 'browser-crash-recovery' }));
} finally {
  if (slowRelease) slowRelease();
  for (const lane of lanesToClose) {
    try { await lane.shutdown(2000); } catch { try { lane.close(); } catch { } }
  }
  server.closeAllConnections();
  server.close();
  await rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => { });
}
