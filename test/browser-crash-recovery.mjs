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
import { BrowserLane } from '../mcp/browser.mjs';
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
  // the kept-profile host nor its child running. The fake never exits on EOF.
  {
    const profile = await mkdtemp(path.join(tempRoot, 'failed-start-'));
    const config = path.join(profile, 'config.json');
    const readyFile = path.join(profile, 'ready.json');
    const fake = `
      const { Socket } = require('node:net');
      const input = new Socket({ fd: 3, readable: true, writable: false });
      const output = new Socket({ fd: 4, readable: false, writable: true });
      input.once('data', () => {
        output.write(JSON.stringify({ id: 1, error: { message: 'fixture-rejected-' + process.pid } }) + '\\0');
      });
      setTimeout(() => process.exit(1), 30000);
    `;
    await writeFile(config, JSON.stringify({
      executablePath: process.execPath, executableName: 'fixture', args: ['-e', fake], profile, readyFile,
    }));
    const host = spawn(process.execPath, [path.resolve(import.meta.dirname, '../mcp/browser.mjs'), '--host-kept-profile', config],
      { windowsHide: true, timeout: 12000, stdio: 'inherit' });
    const code = await new Promise((resolve, reject) => {
      host.once('error', reject);
      host.once('exit', resolve);
    });
    const { error } = JSON.parse(await readFile(readyFile, 'utf8'));
    assert.match(error, /fixture-rejected-\d+$/);
    assert.equal(code, 0, 'host must exit by itself on a rejected handshake');
    assert.equal(isPidAlive(Number(error.split('-').at(-1))), false, 'failed startup left a child behind');
    assert.equal(existsSync(path.join(profile, 'DevToolsActivePort')), false);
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
