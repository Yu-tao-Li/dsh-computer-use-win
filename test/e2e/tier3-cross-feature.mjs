import assert from 'node:assert/strict';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  McpTestClient,
  REPO_ROOT,
  createDshHostFixture,
  createSamplePngBuffer,
  parseToolJson,
  runElectronUiScenario,
  toolErrorText,
  until,
  withFakeUiaSession,
  withTempDir,
} from './helpers.mjs';

const settingsMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/settings.mjs')).href);
const dshPluginMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/dsh-plugin.mjs')).href);
const policyMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/policy.mjs')).href);

const PFX = 'windows_computer_use_';

export const tier3Tests = [
  {
    id: 'T3-01',
    tier: 3,
    feature: 'F4',
    features: ['F4', 'F8'],
    issues: ['105'],
    name: 'wsb backend + lazy preset: bridgeConfig wires WCU_VM_BACKEND=wsb + WCU_TOOL_MODE=lazy and relay unlocks tools on enable',
    async run() {
      const cfg = dshPluginMod.bridgeConfig({ desktopTarget: 'hyperv', vmBackend: 'wsb', toolPreset: 'lazy' });
      assert.match(cfg.args[0], /hyperv-relay\.mjs$/);
      assert.equal(cfg.env.WCU_VM_BACKEND, 'wsb');
      assert.equal(cfg.env.WCU_TOOL_MODE, 'lazy');

      await withTempDir('wcu-e2e-t3-wsblazy-', async root => {
        await cp(path.join(REPO_ROOT, 'mcp'), path.join(root, 'mcp'), { recursive: true });
        await cp(path.join(REPO_ROOT, 'package.json'), path.join(root, 'package.json'));
        await mkdir(path.join(root, 'scripts'), { recursive: true });
        await writeFile(path.join(root, 'scripts/windows-uia.ps1'), `param([switch]$Persistent)
[Console]::WriteLine((@{type='ready';protocol=1;pid=$PID}|ConvertTo-Json -Compress))
while($null -ne ($line=[Console]::In.ReadLine())) {
  $r = $line | ConvertFrom-Json
  [Console]::WriteLine((@{id=$r.id;ok=$true;action=$r.action;windows=@()}|ConvertTo-Json -Compress))
}
`, 'utf8');
        await writeFile(path.join(root, 'scripts/wsb-desktop.ps1'), `param([string]$Mode)
if ($Mode -eq 'Relay') {
  & node '${path.join(root, 'mcp/server.mjs').replaceAll("'", "''")}'
}
`, 'utf8');
        const client = new McpTestClient(process.execPath, [path.join(root, 'mcp/hyperv-relay.mjs')], {
          env: { ...process.env, ...cfg.env, WCU_BROWSER_LANE: 'off' },
        });
        try {
          await client.init();
          const initial = (await client.request('tools/list')).tools;
          assert.deepEqual(initial.map(t => t.name), [`${PFX}tools`]);
          parseToolJson(await client.call(`${PFX}tools`, { operation: 'enable', names: ['*'] }));
          const unlocked = (await client.request('tools/list')).tools;
          assert.equal(unlocked.length, 26);
        } finally {
          await client.close();
        }
      });
    },
  },
  {
    id: 'T3-02',
    tier: 3,
    feature: 'F2',
    features: ['F2', 'F8'],
    issues: ['101'],
    name: 'winrm backend + lazy preset: selective tool enable and approved launch_app over relay',
    async run() {
      await withTempDir('wcu-e2e-t3-winrmlazy-', async root => {
        await cp(path.join(REPO_ROOT, 'mcp'), path.join(root, 'mcp'), { recursive: true });
        await cp(path.join(REPO_ROOT, 'package.json'), path.join(root, 'package.json'));
        await mkdir(path.join(root, 'scripts'), { recursive: true });
        await writeFile(path.join(root, 'scripts/windows-uia.ps1'), `param([switch]$Persistent)
[Console]::WriteLine((@{type='ready';protocol=1;pid=$PID}|ConvertTo-Json -Compress))
while($null -ne ($line=[Console]::In.ReadLine())) {
  $r = $line | ConvertFrom-Json
  [Console]::WriteLine((@{id=$r.id;ok=$true;action=$r.action;approved=$r.args._wcuLaunchApproved}|ConvertTo-Json -Compress))
}
`, 'utf8');
        await writeFile(path.join(root, 'scripts/hyperv-desktop.ps1'), `param([string]$Mode)
if ($Mode -eq 'Relay') {
  & node '${path.join(root, 'mcp/server.mjs').replaceAll("'", "''")}'
}
`, 'utf8');
        const secret = 't3-winrm-lazy-secret-32-bytes-ok';
        const ledger = path.join(root, 'ledger.json');
        const cfg = dshPluginMod.bridgeConfig({ desktopTarget: 'hyperv', vmBackend: 'winrm', remoteHost: '192.168.56.30', toolPreset: 'lazy' });
        const client = new McpTestClient(process.execPath, [path.join(root, 'mcp/hyperv-relay.mjs')], {
          env: { ...process.env, ...cfg.env, WCU_APPROVAL_SECRET: secret, WCU_APPROVAL_LEDGER: ledger, WCU_BROWSER_LANE: 'off' },
        });
        try {
          await client.init();
          assert.equal((await client.request('tools/list')).tools.length, 1);
          parseToolJson(await client.call(`${PFX}tools`, { operation: 'enable', names: ['launch_app'] }));
          assert.equal((await client.request('tools/list')).tools.length, 2);
          const args = { target: 'notepad.exe', arguments: 'safe.txt' };
          const token = policyMod.mintGrant('launch_app', args, secret);
          const res = parseToolJson(await client.call(`${PFX}launch_app`, { ...args, _wcuApproval: token }));
          assert.equal(res.ok, true);
          assert.equal(res.approved, true);
        } finally {
          await client.close();
        }
      });
    },
  },
  {
    id: 'T3-03',
    tier: 3,
    feature: 'F5',
    features: ['F5', 'F6', 'F8'],
    issues: ['104'],
    name: 'browserOnly (computerUseEnabled=false, browserEnabled=true) + lazy preset omits desktop tools even after enable ["*"]',
    async run() {
      await withFakeUiaSession({
        WCU_TOOL_MODE: 'lazy',
        WCU_COMPUTER_USE_ENABLED: '0',
        WCU_BROWSER_ENABLED: '1',
      }, async ({ client, fake, init }) => {
        assert.deepEqual((await client.request('tools/list')).tools.map(t => t.name), [`${PFX}tools`]);
        assert.doesNotMatch(init.instructions || '', /Excel:/);
        parseToolJson(await client.call(`${PFX}tools`, { operation: 'enable', names: ['*'] }));
        const unlocked = (await client.request('tools/list')).tools.map(t => t.name);
        assert.equal(unlocked.includes(`${PFX}launch_app`), false);
        assert.equal(unlocked.includes(`${PFX}ocr`), false);
        assert.equal(unlocked.includes(`${PFX}set_value`), true);
        assert.equal(await fake.spawnCount(), 0);
      });
    },
  },
  {
    id: 'T3-04',
    tier: 3,
    feature: 'F7',
    features: ['F5', 'F7'],
    issues: ['104'],
    name: 'Global browserOnly + per-session toggle OFF isolates sessionA while sessionB keeps browser tools',
    async run() {
      const host = await createDshHostFixture({
        initialConfig: { computerUseEnabled: false, browserEnabled: true, toolPreset: 'full', mode: 'full', indicatorEnabled: false, progressOverlayEnabled: false },
      });
      try {
        await until(() => host.wincuToolNames().length === 23, 20000, '23 browser-only tools registered');
        const globalTools = host.wincuToolNames();
        assert.equal(globalTools.length, 23);
        assert.equal(globalTools.some(n => n.endsWith('launch_app')), false, 'Global desktop launch_app hidden in browserOnly');
        assert.equal(globalTools.some(n => n.endsWith('ocr')), false, 'Global desktop ocr hidden in browserOnly');
        assert.equal(globalTools.some(n => n.endsWith('move_window')), false, 'Global desktop move_window hidden in browserOnly');
        const sA = await host.createAgentSession('t3-sess-A');
        const sB = await host.createAgentSession('t3-sess-B');
        const resp = await fetch(`${host.baseUrl}/dsh-computer-use-win/api/session-tools`, {
          method: 'POST',
          headers: { ...host.trustedHeaders(), 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: sA.session.id, computerUse: false, browser: false }),
        });
        await resp.arrayBuffer();
        assert.equal(resp.status, 200);
        const asmA = await host.systemPrompt.assemble({ scope: sA.agent, agent: sA.agent });
        const asmB = await host.systemPrompt.assemble({ scope: sB.agent, agent: sB.agent });
        assert.equal(asmA.tools.filter(t => t.name.startsWith('mcp__wincu__')).length, 0);
        assert.equal(asmA.sections.some(sec => sec.name === 'mcp:wincu'), false);
        assert.equal((await host.executeTool(sA.agent, 'wait', { milliseconds: 1 })).isError, true);

        const bWincuTools = asmB.tools.filter(t => t.name.startsWith('mcp__wincu__'));
        assert.equal(bWincuTools.length, 23);
        assert.equal(bWincuTools.some(t => t.name === `mcp__wincu__${PFX}set_value`), true);
        assert.equal(bWincuTools.some(t => t.name.endsWith('launch_app')), false);
        assert.equal(asmB.sections.some(sec => sec.name === 'mcp:wincu'), true);
        assert.notEqual((await host.executeTool(sB.agent, 'wait', { milliseconds: 1 })).isError, true);
        assert.equal((await host.executeTool(sB.agent, 'launch_app', { target: 'notepad.exe' })).isError, true);
      } finally {
        await host.dispose();
      }
    },
  },
  {
    id: 'T3-05',
    tier: 3,
    feature: 'F1',
    features: ['F1', 'F5', 'F6'],
    issues: ['104'],
    name: 'desktopOnly (browserEnabled=false) preserves quiet vs fast workMode while rejecting browser calls',
    async run() {
      await withFakeUiaSession({
        WCU_COMPUTER_USE_ENABLED: '1',
        WCU_BROWSER_ENABLED: '0',
        WCU_SETTINGS_JSON: JSON.stringify({ desktopTarget: 'quiet', browserEnabled: false }),
      }, async ({ client, fake }) => {
        const health = parseToolJson(await client.call(`${PFX}health`, {}));
        assert.equal(health.workMode, 'quiet');
        await fake.clearLog();
        const click = await client.call(`${PFX}click`, { x: 10, y: 10 });
        assert.notEqual(click.isError, true, toolErrorText(click));
        const reqs = await fake.readRequests();
        assert.deepEqual(reqs.map(r => r.action), ['input_state', 'click']);
        assert.equal(reqs[1].args._wcuLowDisruption, true);
        const browserCall = await client.call(`${PFX}set_value`, { elementId: 'new-tab', value: 'http://127.0.0.1:1/' });
        assert.equal(browserCall.isError, true);
        assert.match(toolErrorText(browserCall), /WCU_BROWSER_DISABLED/);
      });
    },
  },
  {
    id: 'T3-06',
    tier: 3,
    feature: 'F1',
    features: ['F1', 'F2', 'F8'],
    issues: ['101'],
    name: 'toolSelectionKey & bridgeConfig react cleanly when switching quiet -> hyperv/winrm -> wsb',
    async run() {
      const kQuiet = settingsMod.toolSelectionKey({ desktopTarget: 'quiet' });
      const kWinrm = settingsMod.toolSelectionKey({ desktopTarget: 'hyperv', vmBackend: 'winrm', remoteHost: '10.0.0.5' });
      const kWsb = settingsMod.toolSelectionKey({ desktopTarget: 'hyperv', vmBackend: 'wsb' });
      assert.notEqual(kQuiet, kWinrm);
      assert.notEqual(kWinrm, kWsb);
      const bWinrm = dshPluginMod.bridgeConfig({ desktopTarget: 'hyperv', vmBackend: 'winrm', remoteHost: '10.0.0.5' });
      const bWsb = dshPluginMod.bridgeConfig({ desktopTarget: 'hyperv', vmBackend: 'wsb' });
      assert.equal(bWinrm.env.WCU_VM_BACKEND, 'winrm');
      assert.equal(bWinrm.env.WCU_REMOTE_HOST, '10.0.0.5');
      assert.equal(bWsb.env.WCU_VM_BACKEND, 'wsb');
    },
  },
  {
    id: 'T3-07',
    tier: 3,
    feature: 'F3',
    features: ['F3', 'F4'],
    issues: ['105'],
    name: 'wsb relay + deliverImages + grant re-minting: approved call consumes host grant and spills PNG screenshot to file',
    async run() {
      await withTempDir('wcu-e2e-t3-wsbimg-', async root => {
        await cp(path.join(REPO_ROOT, 'mcp'), path.join(root, 'mcp'), { recursive: true });
        await cp(path.join(REPO_ROOT, 'package.json'), path.join(root, 'package.json'));
        await mkdir(path.join(root, 'scripts'), { recursive: true });
        const pngBuf = createSamplePngBuffer();
        const pngB64 = pngBuf.toString('base64');
        await writeFile(path.join(root, 'scripts/wsb-desktop.ps1'), `param([string]$Mode)
while($null -ne ($line = [Console]::In.ReadLine())) {
  if (-not $line.Trim()) { continue }
  $msg = $line | ConvertFrom-Json
  if ($msg.method -eq 'initialize') {
    [Console]::WriteLine((@{ jsonrpc='2.0'; id=$msg.id; result=@{ protocolVersion='2025-06-18'; capabilities=@{}; serverInfo=@{ name='wcu'; version='0.6.4' } } } | ConvertTo-Json -Compress -Depth 6))
  } elseif ($msg.method -eq 'tools/call') {
    $meta = @{ ok=$true; screenshot=@{ mimeType='image/png'; base64='${pngB64}'; imageScale=1 } } | ConvertTo-Json -Compress -Depth 6
    [Console]::WriteLine((@{ jsonrpc='2.0'; id=$msg.id; result=@{ content=@(@{ type='text'; text=$meta }, @{ type='image'; mimeType='image/png'; data='${pngB64}' }) } } | ConvertTo-Json -Compress -Depth 8))
  }
}
`, 'utf8');
        const secret = 'wsb-relay-grant-secret-32-bytes!';
        const ledger = path.join(root, 'ledger.json');
        const args = { target: 'notepad.exe' };
        const token = policyMod.mintGrant('launch_app', args, secret);
        const client = new McpTestClient(process.execPath, [path.join(root, 'mcp/hyperv-relay.mjs')], {
          env: { ...process.env, WCU_VM_BACKEND: 'wsb', WCU_APPROVAL_SECRET: secret, WCU_APPROVAL_LEDGER: ledger },
        });
        let pngPath = null;
        try {
          await client.init();
          const res = await client.call(`${PFX}launch_app`, { ...args, _wcuApproval: token });
          assert.notEqual(res.isError, true, toolErrorText(res));
          const parsed = parseToolJson(res);
          assert.equal(parsed.screenshot.delivery, 'file');
          pngPath = parsed.screenshot.path;
          assert.equal((await readFile(pngPath)).equals(pngBuf), true);
        } finally {
          await client.close();
          if (pngPath) await import('node:fs/promises').then(fs => fs.unlink(pngPath).catch(() => {}));
        }
      });
    },
  },
  {
    id: 'T3-08',
    tier: 3,
    feature: 'F6',
    features: ['F5', 'F6'],
    issues: ['104'],
    name: 'Electron UI computerUseEnabled=false save syncs through bridgeConfig to mcp/server.mjs with 0 PS spawns',
    async run() {
      const uiRes = await runElectronUiScenario('settings-decoupling');
      assert.equal(uiRes.saved.computerUseEnabled, false);
      const cfg = dshPluginMod.bridgeConfig(uiRes.saved);
      await withFakeUiaSession(cfg.env, async ({ client, fake }) => {
        const listed = (await client.request('tools/list')).tools;
        assert.equal(listed.some(t => t.name === `${PFX}launch_app`), false);
        assert.equal(await fake.spawnCount(), 0);
      });
    },
  },
  {
    id: 'T3-09',
    tier: 3,
    feature: 'F6',
    features: ['F1', 'F4', 'F6'],
    issues: ['104', '105'],
    name: 'browserFirst=true + browserAttachUser=true is forced false in wsb, hyperv, and firefox modes',
    async run() {
      const { normalizeSettings } = settingsMod;
      const wsb = normalizeSettings({ desktopTarget: 'hyperv', vmBackend: 'wsb', browserEnabled: true, browserFirst: true, browserAttachUser: true });
      const hv = normalizeSettings({ desktopTarget: 'hyperv', vmBackend: 'hyperv', browserEnabled: true, browserFirst: true, browserAttachUser: true });
      const ff = normalizeSettings({ desktopTarget: 'quiet', browserEnabled: true, browserApp: 'firefox', browserFirst: true, browserAttachUser: true });
      assert.equal(wsb.browserAttachUser, false);
      assert.equal(hv.browserAttachUser, false);
      assert.equal(ff.browserAttachUser, false);
    },
  },
  {
    id: 'T3-10',
    tier: 3,
    feature: 'F7',
    features: ['F7', 'F8'],
    issues: ['104'],
    name: 'Per-session toggle OFF stays enforced while global lazy tools management enables new tools',
    async run() {
      const host = await createDshHostFixture({
        initialConfig: { toolPreset: 'lazy', indicatorEnabled: false, progressOverlayEnabled: false },
      });
      try {
        await until(() => host.wincuToolNames().length === 1, 20000, 'lazy 1 tool');
        const { agent, session } = await host.createAgentSession('t3-lazy-sess');
        const sB = await host.createAgentSession('t3-lazy-open');
        const r1 = await fetch(`${host.baseUrl}/dsh-computer-use-win/api/session-tools`, {
          method: 'POST',
          headers: { ...host.trustedHeaders(), 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: session.id, computerUse: false, browser: false }),
        });
        await r1.arrayBuffer();
        assert.equal(r1.status, 200);
        await host.executeTool({ ctx: host.ctx }, 'tools', { operation: 'enable', names: ['wait', 'health'] });
        await until(() => host.wincuToolNames().length === 3, 10000, 'global 3 tools');
        assert.deepEqual(host.wincuToolNames(agent), [], 'Restricted session must remain empty when global tools expand');

        const openTools = host.wincuToolNames(sB.agent);
        assert.equal(openTools.length, 3);
        assert.equal(openTools.some(n => n.endsWith('wait')), true);
        assert.equal(openTools.some(n => n.endsWith('health')), true);

        const asmA = await host.systemPrompt.assemble({ scope: agent, agent });
        const asmB = await host.systemPrompt.assemble({ scope: sB.agent, agent: sB.agent });
        assert.equal(asmA.tools.filter(t => t.name.startsWith('mcp__wincu__')).length, 0);
        assert.equal(asmA.sections.some(sec => sec.name === 'mcp:wincu'), false);
        assert.equal(asmB.tools.filter(t => t.name.startsWith('mcp__wincu__')).length, 3);

        assert.equal((await host.executeTool(agent, 'wait', { milliseconds: 1 })).isError, true);
        assert.notEqual((await host.executeTool(sB.agent, 'wait', { milliseconds: 1 })).isError, true);
      } finally {
        await host.dispose();
      }
    },
  },
  {
    id: 'T3-11',
    tier: 3,
    feature: 'F2',
    features: ['F2', 'F4', 'F6'],
    issues: ['101', '105'],
    name: 'Electron UI switches between hyperv (home-edition banner), winrm, and wsb probes cleanly',
    async run() {
      const res = await runElectronUiScenario('settings-vm-backends');
      assert.equal(res.ok, true);
      assert.equal(res.hypervProbeWait, true);
      assert.equal(res.hasWsbRadio, true);
      assert.equal(res.fetchCalls.some(c => c.url.includes('backend=wsb')), true);
    },
  },
  {
    id: 'T3-12',
    tier: 3,
    feature: 'F7',
    features: ['F3', 'F7', 'F8'],
    issues: ['104'],
    name: 'DSH Host toggling sessionA ON -> OFF -> ON preserves sibling sessionB approval grants and tool execution',
    async run() {
      const host = await createDshHostFixture({ withPolicy: true });
      try {
        await until(() => host.wincuToolNames().length === 26, 20000, '26 tools');
        const sA = await host.createAgentSession('t3-grant-A');
        const sB = await host.createAgentSession('t3-grant-B');
        host.approvalState.choice = 'allowed-once';

        const rOff = await fetch(`${host.baseUrl}/dsh-computer-use-win/api/session-tools`, {
          method: 'POST',
          headers: { ...host.trustedHeaders(), 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: sA.session.id, computerUse: false, browser: false }),
        });
        await rOff.arrayBuffer();
        const deniedA = await host.executeTool(sA.agent, 'launch_app', { target: 'notepad.exe' });
        assert.equal(deniedA.isError, true);

        const okB = await host.executeTool(sB.agent, 'launch_app', { target: 'notepad.exe' });
        assert.notEqual(okB.isError, true, JSON.stringify(okB));

        const rOn = await fetch(`${host.baseUrl}/dsh-computer-use-win/api/session-tools`, {
          method: 'POST',
          headers: { ...host.trustedHeaders(), 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: sA.session.id, computerUse: true, browser: true }),
        });
        await rOn.arrayBuffer();
        const okA = await host.executeTool(sA.agent, 'launch_app', { target: 'notepad.exe' });
        assert.notEqual(okA.isError, true, JSON.stringify(okA));
      } finally {
        await host.dispose();
      }
    },
  },
];
