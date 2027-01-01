import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  McpTestClient,
  REPO_ROOT,
  createDshHostFixture,
  createFakeUiaRoot,
  createHttpTestServer,
  createSamplePngBuffer,
  createWsbTestShim,
  parseToolJson,
  runElectronUiScenario,
  runPowerShell,
  toolErrorText,
  until,
  withTempDir,
} from './helpers.mjs';

const execFileAsync = promisify(execFile);
const settingsMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/settings.mjs')).href);
const hypervRelayMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/hyperv-relay.mjs')).href);
const dshPluginMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/dsh-plugin.mjs')).href);
const diagnosticsMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/diagnostics.mjs')).href);
const policyMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/policy.mjs')).href);

const PFX = 'windows_computer_use_';

export const tier4Tests = [
  {
    id: 'T4-01',
    tier: 4,
    feature: 'F2',
    features: ['F1', 'F2', 'F3', 'F8'],
    issues: ['101'],
    name: 'Scenario 1: Windows Home Hyper-V probe -> WinRM fallback configure -> isolated MCP relay session',
    async run() {
      let currentSettings = { desktopTarget: 'hyperv', vmBackend: 'hyperv', hypervVm: '', remoteHost: '' };
      const reconnects = [];
      const handler = hypervRelayMod.createHypervSetupHandler({
        settings: () => currentSettings,
        probe: async backend => {
          if (backend === 'winrm') return { ok: true, backend: 'winrm', available: true, reason: null, details: { serviceRunning: true } };
          return { ok: true, backend: 'hyperv', available: false, reason: 'home-edition', edition: 'CoreCountrySpecific' };
        },
        setup: async (target, backendId) => ({ ok: true, missing: null, target, backendId }),
        reconnect: async (target, backendId) => { reconnects.push([target, backendId]); },
      });
      const srv = await createHttpTestServer(handler);
      try {
        // 1. User probes Hyper-V -> receives home-edition.
        const hvProbe = await (await fetch(`${srv.baseUrl}${hypervRelayMod.HYPERV_ROUTE}?backend=hyperv`, { headers: srv.trustedHeaders() })).json();
        assert.equal(hvProbe.available, false);
        assert.equal(hvProbe.reason, 'home-edition');

        // 2. User switches to WinRM, saves remoteHost, probes WinRM, and configures connection.
        currentSettings = { desktopTarget: 'hyperv', vmBackend: 'winrm', hypervVm: '', remoteHost: '192.168.56.40' };
        const wrProbe = await (await fetch(`${srv.baseUrl}${hypervRelayMod.HYPERV_ROUTE}?backend=winrm`, { headers: srv.trustedHeaders() })).json();
        assert.equal(wrProbe.available, true);
        const cfgResp = await (await fetch(`${srv.baseUrl}${hypervRelayMod.HYPERV_ROUTE}`, { method: 'POST', headers: srv.trustedHeaders() })).json();
        assert.equal(cfgResp.ok, true);
        assert.deepEqual(reconnects, [['192.168.56.40', 'winrm']]);

        // 3. Bridge runs hyperv-relay.mjs over stdio against loopback WinRM worker + grant re-minting.
        await withTempDir('wcu-e2e-t4-s1-', async root => {
          await cp(path.join(REPO_ROOT, 'mcp'), path.join(root, 'mcp'), { recursive: true });
          await cp(path.join(REPO_ROOT, 'package.json'), path.join(root, 'package.json'));
          await mkdir(path.join(root, 'scripts'), { recursive: true });
          await writeFile(path.join(root, 'scripts/windows-uia.ps1'), `param([switch]$Persistent)
[Console]::WriteLine((@{type='ready';protocol=1;pid=$PID}|ConvertTo-Json -Compress))
while($null -ne ($line=[Console]::In.ReadLine())) {
  $r = $line | ConvertFrom-Json
  [Console]::WriteLine((@{id=$r.id;ok=$true;action=$r.action;windows=@();approved=$r.args._wcuLaunchApproved}|ConvertTo-Json -Compress))
}
`, 'utf8');
          await writeFile(path.join(root, 'scripts/hyperv-desktop.ps1'), `param([string]$Mode,[string]$Backend,[string]$Target)
if ($Mode -eq 'Relay') { & node '${path.join(root, 'mcp/server.mjs').replaceAll("'", "''")}' }
`, 'utf8');
          const secret = 't4-scenario1-secret-32-bytes-ok!';
          const ledger = path.join(root, 'ledger.json');
          const bridge = dshPluginMod.bridgeConfig(currentSettings);
          const client = new McpTestClient(process.execPath, [path.join(root, 'mcp/hyperv-relay.mjs')], {
            env: { ...process.env, ...bridge.env, WCU_APPROVAL_SECRET: secret, WCU_APPROVAL_LEDGER: ledger, WCU_BROWSER_LANE: 'off' },
          });
          try {
            await client.init();
            assert.equal(parseToolJson(await client.call(`${PFX}health`, {})).ok, true);
            assert.deepEqual(parseToolJson(await client.call(`${PFX}list_windows`, {})).windows, []);
            const launchArgs = { target: 'notepad.exe', arguments: 'safe.txt' };
            const grant = policyMod.mintGrant('launch_app', launchArgs, secret);
            const launched = parseToolJson(await client.call(`${PFX}launch_app`, { ...launchArgs, _wcuApproval: grant }));
            assert.equal(launched.ok, true);
            assert.equal(launched.approved, true);
          } finally {
            await client.close();
          }
        });
      } finally {
        await srv.close();
      }
    },
  },
  {
    id: 'T4-02',
    tier: 4,
    feature: 'F4',
    features: ['F1', 'F3', 'F4', 'F8'],
    issues: ['105'],
    name: 'Scenario 2: WSB workflow (probe -> configure -> .wsb XML -> MappedFolder relay -> file PNG screenshot -> teardown)',
    async run() {
      const wsbPs = path.join(REPO_ROOT, 'scripts/wsb-desktop.ps1');
      assert.equal(existsSync(wsbPs), true, 'scripts/wsb-desktop.ps1 must exist');

      const handler = hypervRelayMod.createHypervSetupHandler({
        settings: () => ({ vmBackend: 'wsb', hypervVm: '', remoteHost: '' }),
        probe: async backend => ({ ok: true, backend: backend || 'wsb', available: true, reason: null }),
        setup: async (_target, backendId) => ({ ok: true, backend: backendId, missing: null }),
      });
      const srv = await createHttpTestServer(handler);
      let deliveredPng = null;
      try {
        const probe = await (await fetch(`${srv.baseUrl}${hypervRelayMod.HYPERV_ROUTE}?backend=wsb`, { headers: srv.trustedHeaders() })).json();
        assert.equal(probe.backend, 'wsb');
        const cfg = await (await fetch(`${srv.baseUrl}${hypervRelayMod.HYPERV_ROUTE}`, { method: 'POST', headers: srv.trustedHeaders() })).json();
        assert.equal(cfg.ok, true);

        await withTempDir('wcu-e2e-t4-wsb-', async root => {
          await cp(path.join(REPO_ROOT, 'mcp'), path.join(root, 'mcp'), { recursive: true });
          await cp(path.join(REPO_ROOT, 'package.json'), path.join(root, 'package.json'));
          await mkdir(path.join(root, 'scripts'), { recursive: true });
          // Copy the REAL scripts/wsb-desktop.ps1 so .wsb XML builder, MappedFolder NDJSON relay,
          // settings.json/activity.json mirroring, and lease/closed teardown execute end-to-end.
          await cp(wsbPs, path.join(root, 'scripts/wsb-desktop.ps1'));
          const pngBuf = createSamplePngBuffer();
          const pngB64 = pngBuf.toString('base64');
          await writeFile(path.join(root, 'scripts/windows-uia.ps1'), `param([switch]$Persistent)
[Console]::WriteLine((@{type='ready';protocol=1;pid=$PID}|ConvertTo-Json -Compress))
while($null -ne ($line=[Console]::In.ReadLine())) {
  $r = $line | ConvertFrom-Json
  if ($r.action -eq 'screenshot') {
    [Console]::WriteLine((@{id=$r.id;ok=$true;action='screenshot';screenshot=@{mimeType='image/png';base64='${pngB64}';width=1;height=1;dpiScale=1;imageScale=1}}|ConvertTo-Json -Depth 6 -Compress))
  } else {
    [Console]::WriteLine((@{id=$r.id;ok=$true;action=$r.action;windows=@()}|ConvertTo-Json -Compress))
  }
}
`, 'utf8');
          const shimExe = await createWsbTestShim(root);
          const xmlTraceFile = path.join(root, 'captured.wsb');
          const traceFile = path.join(root, 'wsb-trace.json');
          const hostSettingsFile = path.join(root, 'host-settings.json');
          const hostActivityFile = path.join(root, 'host-activity.json');
          const initialSettingsText = JSON.stringify({ desktopTarget: 'hyperv', vmBackend: 'wsb', mode: 'full' });
          const updatedSettingsText = JSON.stringify({ desktopTarget: 'hyperv', vmBackend: 'wsb', mode: 'lite', indicatorText: 'Mirrored' });
          const activityText = JSON.stringify({ active: true, step: 'screenshot' });
          await writeFile(hostSettingsFile, initialSettingsText, 'utf8');
          await writeFile(hostActivityFile, activityText, 'utf8');

          const bridge = dshPluginMod.bridgeConfig({ desktopTarget: 'hyperv', vmBackend: 'wsb' });
          const client = new McpTestClient(process.execPath, [path.join(root, 'mcp/hyperv-relay.mjs')], {
            env: {
              ...process.env,
              ...bridge.env,
              NODE_ENV: 'test',
              WCU_WSB_TEST_EXE: shimExe,
              WCU_E2E_WSB_SHIM_MODE: 'guest',
              WCU_E2E_WSB_XML_FILE: xmlTraceFile,
              WCU_E2E_WSB_TRACE_FILE: traceFile,
              WCU_HOST_NODE: process.execPath,
              WCU_CONFIG_FILE: hostSettingsFile,
              WCU_ACTIVITY_FILE: hostActivityFile,
              WCU_BROWSER_LANE: 'off',
            },
          });
          try {
            await client.init();
            // Update host settings mid-session and wait briefly so Relay mirrors the change into <MappedFolder>/settings.json.
            await writeFile(hostSettingsFile, updatedSettingsText, 'utf8');
            const health = parseToolJson(await client.call(`${PFX}health`, {}));
            assert.equal(health.ok, true);
            const shot = await client.call(`${PFX}screenshot`, {});
            assert.notEqual(shot.isError, true, toolErrorText(shot));
            assert.equal(shot.content.some(p => p.type === 'image'), false, 'Inline PNG must be stripped on host');
            const parsed = parseToolJson(shot);
            const shotMeta = parsed.screenshot ?? parsed;
            assert.equal(shotMeta.delivery, 'file');
            deliveredPng = shotMeta.path;
            assert.equal((await readFile(deliveredPng)).equals(pngBuf), true);
          } finally {
            await client.close();
          }

          await until(() => existsSync(traceFile) && existsSync(xmlTraceFile), 10000, 'WSB guest trace artifacts');
          const wsbXml = await readFile(xmlTraceFile, 'utf8');
          assert.match(wsbXml, /<Configuration>/);
          assert.match(wsbXml, /<MappedFolders>/);
          assert.match(wsbXml, /<SandboxFolder>C:\\WincuRelay<\/SandboxFolder>/i);
          assert.match(wsbXml, /<ReadOnly>false<\/ReadOnly>/i);
          assert.match(wsbXml, /<LogonCommand>/);
          assert.match(wsbXml, /wsb-desktop\.ps1.*-Mode Guest/i);

          const trace = JSON.parse(await readFile(traceFile, 'utf8'));
          assert.equal(trace.readyExists, true, 'Guest worker must write ready file in MappedFolder');
          assert.ok(trace.outNdjsonBytes > 0, 'Guest worker must write JSON-RPC responses to out.ndjson');
          assert.equal(trace.closedExists, true, 'Teardown must delete lease and wait for guest closed file');
          assert.equal(trace.settingsJson, updatedSettingsText, 'Relay must mirror updated settings.json into MappedFolder');
          assert.equal(trace.activityJson, activityText, 'Relay must mirror activity.json into MappedFolder');
          assert.equal(trace.guestExitCode, 0);

          const stageDir = path.dirname(trace.relayDir);
          await until(() => !existsSync(stageDir), 5000, 'WSB staging dir cleanup');
          const leakedWsbDirs = (await readdir(os.tmpdir())).filter(name => name === path.basename(stageDir));
          assert.deepEqual(leakedWsbDirs, [], 'WSB Relay teardown must remove staging directory');
        });
      } finally {
        await srv.close();
        if (deliveredPng) await unlink(deliveredPng).catch(() => {});
      }
    },
  },
  {
    id: 'T4-03',
    tier: 4,
    feature: 'F6',
    features: ['F5', 'F6', 'F8'],
    issues: ['104'],
    name: 'Scenario 3: Browser-only + lazy preset starts no desktop backend, reduces context, and navigates local headless page',
    async run() {
      const pageSrv = await createHttpTestServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><head><title>E2E Browser Fixture</title></head><body><h1>Browser Only Heading</h1><button id="btn">Click Fixture</button></body></html>');
      });
      const fake = await createFakeUiaRoot();
      await withTempDir('wcu-e2e-t4-browser-', async profileDir => {
        // Measure baseline full tool list payload size vs browserOnly + lazy.
        const fullClient = new McpTestClient(process.execPath, [fake.serverPath], {
          env: { ...process.env, WCU_TOOL_MODE: 'full', WCU_BROWSER_LANE: 'off', WCU_FAKE_SPAWN_LOG: fake.spawnLogFile },
        });
        const browserOnlyClient = new McpTestClient(process.execPath, [fake.serverPath], {
          env: {
            ...process.env,
            WCU_TOOL_MODE: 'lazy',
            WCU_COMPUTER_USE_ENABLED: '0',
            WCU_BROWSER_ENABLED: '1',
            WCU_BROWSER_VISIBLE: '0',
            WCU_BROWSER_HEADLESS: '1',
            WCU_BROWSER_PROFILE: profileDir,
            WCU_FAKE_SPAWN_LOG: fake.spawnLogFile,
            WCU_SETTINGS_JSON: JSON.stringify({ computerUseEnabled: false, browserEnabled: true, toolPreset: 'lazy', browserVisible: false }),
          },
        });
        try {
          await fullClient.init();
          const fullTools = await fullClient.request('tools/list');
          const fullSize = JSON.stringify(fullTools).length;
          await fullClient.close();

          const init = await browserOnlyClient.init();
          const lazyTools = await browserOnlyClient.request('tools/list');
          assert.equal(lazyTools.tools.length, 1);
          assert.ok(JSON.stringify(lazyTools).length < fullSize, 'Lazy browser-only tool schema must reduce context size');
          assert.doesNotMatch(init.instructions || '', /Excel:/);

          parseToolJson(await browserOnlyClient.call(`${PFX}tools`, { operation: 'enable', names: ['set_value', 'snapshot', 'close_window', 'list_windows'] }));
          const nav = await browserOnlyClient.call(`${PFX}set_value`, { elementId: 'new-tab', value: pageSrv.baseUrl });
          if (nav.isError && /BROWSER_LANE_UNAVAILABLE: Google Chrome or Microsoft Edge is needed/.test(toolErrorText(nav))) {
            // If Chromium/Edge binary is absent on host, still assert the desktop backend stayed off.
            assert.equal(await fake.spawnCount(), 0);
            return;
          }
          assert.notEqual(nav.isError, true, toolErrorText(nav));
          const navMeta = parseToolJson(nav);
          const tabId = navMeta.opened?.id || navMeta.tabId || navMeta.browserTab;
          assert.ok(tabId, `Expected opened tab id in ${JSON.stringify(navMeta)}`);
          const snap = await browserOnlyClient.call(`${PFX}snapshot`, { browserTab: tabId, includeScreenshot: false });
          assert.notEqual(snap.isError, true, toolErrorText(snap));
          const allText = snap.content.map(c => c.text || '').join('\n');
          assert.match(allText, /Browser Only Heading|Click Fixture|E2E Browser Fixture/);
          await browserOnlyClient.call(`${PFX}close_window`, { browserTab: tabId });
          assert.equal(await fake.spawnCount(), 0, 'Browser-only workflow must never start the desktop backend');
        } finally {
          await fullClient.close();
          await browserOnlyClient.close();
          await fake.cleanup();
          await pageSrv.close();
        }
      });
    },
  },
  {
    id: 'T4-04',
    tier: 4,
    feature: 'F7',
    features: ['F5', 'F6', 'F7', 'F8'],
    issues: ['104'],
    name: 'Scenario 4: Concurrent two-session DSH Host toggles Session A OFF/ON via command & HTTP without restarting MCP',
    async run() {
      const host = await createDshHostFixture();
      try {
        await until(() => host.wincuToolNames().length === 26, 20000, '26 tools');
        const sA = await host.createAgentSession('live-sess-A');
        const sB = await host.createAgentSession('live-sess-B');

        // Turn 1: both sessions see tools and mcp:wincu section.
        assert.equal((await host.systemPrompt.assemble({ scope: sA.agent, agent: sA.agent })).tools.some(t => t.name.startsWith('mcp__wincu__')), true);
        assert.equal((await host.systemPrompt.assemble({ scope: sB.agent, agent: sB.agent })).tools.some(t => t.name.startsWith('mcp__wincu__')), true);

        // Session A toggles OFF via DSH slash command.
        const cmds = [...(host.commandRuntime?.list?.() ?? [])].map(c => c.name);
        const wincuCmd = cmds.find(n => /wincu|computer-use/i.test(n));
        assert.ok(wincuCmd, `Missing wincu command in [${cmds.join(', ')}]`);
        await host.commandRuntime.execute(sA.agent, `/${wincuCmd} off`, new AbortController().signal);

        // Session A has 0 wincu tools & no mcp:wincu section; Session B still executes tools cleanly!
        const asmAOff = await host.systemPrompt.assemble({ scope: sA.agent, agent: sA.agent });
        assert.equal(asmAOff.tools.some(t => t.name.startsWith('mcp__wincu__')), false);
        assert.equal(asmAOff.sections.some(sec => sec.name === 'mcp:wincu'), false);
        const deniedA = await host.executeTool(sA.agent, 'wait', { milliseconds: 10 });
        assert.equal(deniedA.isError, true);

        const okB = await host.executeTool(sB.agent, 'wait', { milliseconds: 10 });
        assert.notEqual(okB.isError, true, JSON.stringify(okB));

        // Session A toggles back ON via HTTP fallback route; tools reappear with zero MCP restart.
        const onResp = await fetch(`${host.baseUrl}/dsh-computer-use-win/api/session-tools`, {
          method: 'POST',
          headers: { ...host.trustedHeaders(), 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: sA.session.id, computerUse: true, browser: true }),
        });
        await onResp.arrayBuffer();
        assert.equal(onResp.status, 200);
        const asmAOn = await host.systemPrompt.assemble({ scope: sA.agent, agent: sA.agent });
        assert.equal(asmAOn.tools.some(t => t.name.startsWith('mcp__wincu__')), true);
        assert.equal(asmAOn.sections.some(sec => sec.name === 'mcp:wincu'), true);
      } finally {
        await host.dispose();
      }
    },
  },
  {
    id: 'T4-05',
    tier: 4,
    feature: 'F8',
    features: ['F1', 'F7', 'F8'],
    issues: ['104'],
    name: 'Scenario 5: Legacy 0.1.x upgrade + stale settings repair + redacted diagnostics export',
    async run() {
      const legacyInput = { desktopTarget: 'background', toolPreset: 'custom', enabledTools: ['wait', 'removed_tool_v0'] };
      const repaired = settingsMod.repairStaleSettings(legacyInput);
      assert.equal(repaired.migrated, true);
      assert.equal(repaired.value.desktopTarget, 'quiet');
      assert.deepEqual(repaired.value.enabledTools, ['wait']);
      assert.ok(repaired.repaired.length >= 1);

      const host = await createDshHostFixture({
        useLegacy: true,
        withWebServer: true,
        initialConfig: { indicatorEnabled: false, desktopTarget: 'quiet', toolPreset: 'custom', enabledTools: ['wait'] },
      });
      try {
        await until(() => host.wincuToolNames().length === 1, 20000, 'legacy 1 tool');
        await host.settingsService.update('windows-computer-use', { enabledTools: ['wait', 'health'] });
        await until(() => host.wincuToolNames().length === 2, 15000, 'legacy 2 tools');

        // Also verify diagnostics redaction over HTTP POST handler without opening Explorer/Browser.
        const diagSrv = await createHttpTestServer(diagnosticsMod.createDiagnosticsHandler({
          collect: async () => {
            const redact = diagnosticsMod.makeRedactor({ secrets: ['secret-99999999'] });
            const redacted = redact('User secret-99999999 sk-1234567890abcdef1234');
            assert.equal(redacted.includes('secret-99999999'), false);
            assert.equal(redacted.includes('sk-1234567890'), false);
            return { cancelled: true };
          },
          open: async () => ({ folderOpened: false, issueOpened: false }),
        }));
        try {
          const resp = await fetch(`${diagSrv.baseUrl}${diagnosticsMod.DIAGNOSTICS_ROUTE}`, {
            method: 'POST',
            headers: diagSrv.trustedHeaders(),
          });
          assert.equal(resp.status, 200);
        } finally {
          await diagSrv.close();
        }
      } finally {
        await host.dispose();
      }
    },
  },
  {
    id: 'T4-06',
    tier: 4,
    feature: 'F8',
    features: ['F1', 'F5', 'F6', 'F7', 'F8'],
    issues: ['104'],
    name: 'Scenario 6: Live mcp/server.mjs --self-test + live stdio roundtrip (file PNG) + Electron UI roundtrip',
    async run() {
      // 1. Live --self-test.
      let selfTestStdout = '';
      try {
        const res = await execFileAsync(process.execPath, [path.join(REPO_ROOT, 'mcp/server.mjs'), '--self-test'], {
          windowsHide: true,
          timeout: 45000,
          encoding: 'utf8',
          env: { ...process.env, WCU_TEST_NO_TAKEOVER: '1', WCU_INDICATOR: '0', WCU_BROWSER_HEADLESS: '1', WCU_BROWSER_VISIBLE: '0' },
        });
        selfTestStdout = res.stdout;
      } catch (err) {
        if (err.stdout) selfTestStdout = err.stdout;
        else throw err;
      }
      const selfTest = JSON.parse(selfTestStdout.trim());
      assert.equal(selfTest.server?.name, 'windows-computer-use');
      assert.equal(selfTest.tools, 25);
      assert.equal(selfTest.backend?.ok, true);
      assert.equal(selfTest.backend?.uiAutomation, true);
      const canScreenshot = selfTest.ok === true && selfTest.screenshot?.ok === true;

      // 2. Live stdio roundtrip with real Windows UIA backend (read-only: health, list_windows, wait, snapshot).
      await withTempDir('wcu-e2e-t4-live-', async tmp => {
        const client = new McpTestClient(process.execPath, [path.join(REPO_ROOT, 'mcp/server.mjs')], {
          env: {
            ...process.env,
            TEMP: tmp,
            TMP: tmp,
            WCU_IMAGE_MODE: 'file',
            WCU_TEST_NO_TAKEOVER: '1',
            WCU_INDICATOR: '0',
            WCU_BROWSER_LANE: 'off',
          },
        });
        let shotPath = null;
        try {
          await client.init();
          const health = parseToolJson(await client.call(`${PFX}health`, {}));
          assert.equal(health.ok, true);
          const wins = parseToolJson(await client.call(`${PFX}list_windows`, {}));
          assert.equal(wins.ok, true);
          assert.ok(Array.isArray(wins.windows));
          const waited = parseToolJson(await client.call(`${PFX}wait`, { milliseconds: 20 }));
          assert.equal(waited.ok, true);
          const snap = parseToolJson(await client.call(`${PFX}snapshot`, { includeScreenshot: canScreenshot, maxDepth: 1, maxNodes: 5 }));
          assert.equal(snap.ok, true);
          if (canScreenshot && snap.screenshot?.path) {
            shotPath = snap.screenshot.path;
            const bytes = await readFile(shotPath);
            assert.ok(bytes.length > 100);
            assert.equal(bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')), true);
          }
        } finally {
          await client.close();
          if (shotPath) await unlink(shotPath).catch(() => {});
        }
      });

      // 3. Electron UI settings + composer slot roundtrip.
      const uiRes = await runElectronUiScenario('composer-slot');
      assert.equal(uiRes.ok, true);
      assert.ok(uiRes.slotEntries.length > 0);
    },
  },
];
