import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { cp, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  McpTestClient,
  REPO_ROOT,
  createDshHostFixture,
  createFakeUiaRoot,
  createHttpTestServer,
  createSamplePngBuffer,
  parseToolJson,
  resolveDshModules,
  runElectronUiScenario,
  runPowerShell,
  toolErrorText,
  until,
  withFakeUiaSession,
  withTempDir,
} from './helpers.mjs';

const settingsSchemaMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/settings-schema.mjs')).href);
const settingsMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/settings.mjs')).href);
const vmBackendsMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/vm-backends.mjs')).href);
const hypervRelayMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/hyperv-relay.mjs')).href);
const dshPluginMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/dsh-plugin.mjs')).href);
const diagnosticsMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/diagnostics.mjs')).href);
const restartMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/restart.mjs')).href);
const policyMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/policy.mjs')).href);

const PFX = 'windows_computer_use_';

export const tier1Tests = [
  // =========================================================================
  // F1: desktopTarget (quiet / fast / hyperv) & Work Mode Selection (5 tests)
  // =========================================================================
  {
    id: 'T1-F1-01',
    tier: 1,
    feature: 'F1',
    issues: [],
    name: 'SETTINGS_SCHEMA default desktopTarget is quiet and legacy targets migrate cleanly',
    async run() {
      const { DEFAULT_SETTINGS } = settingsSchemaMod;
      const { normalizeSettings, repairStaleSettings } = settingsMod;
      assert.equal(DEFAULT_SETTINGS.desktopTarget, 'quiet');
      assert.equal(normalizeSettings({}).desktopTarget, 'quiet');
      assert.equal(normalizeSettings({ desktopTarget: 'current' }).desktopTarget, 'quiet');
      assert.equal(normalizeSettings({ desktopTarget: 'background' }).desktopTarget, 'quiet');
      assert.deepEqual(repairStaleSettings({ desktopTarget: 'current' }), {
        value: { desktopTarget: 'quiet' },
        repaired: [],
        migrated: true,
      });
      assert.equal(repairStaleSettings({ desktopTarget: 'fast' }).migrated, false);
    },
  },
  {
    id: 'T1-F1-02',
    tier: 1,
    feature: 'F1',
    issues: [],
    name: 'toolSelectionKey shares server across quiet/fast and isolates hyperv with browserAttachUser=false',
    async run() {
      const { normalizeSettings, toolSelectionKey } = settingsMod;
      assert.equal(toolSelectionKey({ desktopTarget: 'quiet' }), toolSelectionKey({ desktopTarget: 'fast' }));
      assert.notEqual(
        toolSelectionKey({ desktopTarget: 'quiet' }),
        toolSelectionKey({ desktopTarget: 'hyperv', vmBackend: 'hyperv', hypervVm: 'Win11' }),
      );
      assert.equal(normalizeSettings({ desktopTarget: 'fast', browserAttachUser: true }).browserAttachUser, true);
      assert.equal(normalizeSettings({ desktopTarget: 'hyperv', browserAttachUser: true }).browserAttachUser, false);
    },
  },
  {
    id: 'T1-F1-03',
    tier: 1,
    feature: 'F1',
    issues: [],
    name: 'MCP stdio quiet work mode checks input_state and marks _wcuLowDisruption on pointer click',
    async run() {
      await withFakeUiaSession({ WCU_SETTINGS_JSON: JSON.stringify({ desktopTarget: 'quiet' }) }, async ({ client, fake }) => {
        const health = parseToolJson(await client.call(`${PFX}health`, {}));
        assert.equal(health.workMode, 'quiet');
        await fake.clearLog();
        const click = await client.call(`${PFX}click`, { x: 10, y: 12, activate: true });
        assert.notEqual(click.isError, true, toolErrorText(click));
        const invoke = await client.call(`${PFX}invoke`, { elementId: 'uia:rt:1.2.3' });
        assert.notEqual(invoke.isError, true, toolErrorText(invoke));
        const reqs = await fake.readRequests();
        assert.deepEqual(reqs.map(r => r.action), ['input_state', 'click', 'invoke']);
        assert.equal(reqs[1].args.activate, false);
        assert.equal(reqs[1].args._wcuLowDisruption, true);
        assert.equal(reqs[2].args._wcuLowDisruption, true);
      });
    },
  },
  {
    id: 'T1-F1-04',
    tier: 1,
    feature: 'F1',
    issues: [],
    name: 'MCP stdio fast work mode keeps target foregrounded on input without input_state pre-check',
    async run() {
      await withFakeUiaSession({ WCU_SETTINGS_JSON: JSON.stringify({ desktopTarget: 'fast' }) }, async ({ client, fake }) => {
        const health = parseToolJson(await client.call(`${PFX}health`, {}));
        assert.equal(health.workMode, 'fast');
        await fake.clearLog();
        await client.call(`${PFX}click`, { x: 8, y: 8 });
        await client.call(`${PFX}find`, { query: 'OK', nativeWindowHandle: 100, ocrFallback: false });
        const reqs = await fake.readRequests();
        assert.deepEqual(reqs.map(r => r.action), ['click', 'find']);
        assert.equal(reqs[0].args.activate, true);
        assert.equal(reqs[1].args.activate, false);
        assert.ok(reqs.every(r => r.args._wcuLowDisruption === undefined));
      });
    },
  },
  {
    id: 'T1-F1-05',
    tier: 1,
    feature: 'F1',
    issues: [],
    name: 'Standalone MCP stdio without WCU_SETTINGS_JSON runs in direct workMode',
    async run() {
      await withFakeUiaSession({}, async ({ client, fake }) => {
        const health = parseToolJson(await client.call(`${PFX}health`, {}));
        assert.equal(health.workMode, 'direct');
        await fake.clearLog();
        await client.call(`${PFX}click`, { x: 5, y: 5, activate: true });
        await client.call(`${PFX}click`, { x: 5, y: 5 });
        const reqs = await fake.readRequests();
        assert.deepEqual(reqs.map(r => r.action), ['click', 'click']);
        assert.equal(reqs[0].args.activate, true);
        assert.equal(reqs[1].args.activate, false);
      });
    },
  },

  // =========================================================================
  // F2: Issue #101 Pluggable VM Backend Adapter & WinRM Hardening (6 tests)
  // =========================================================================
  {
    id: 'T1-F2-01',
    tier: 1,
    feature: 'F2',
    issues: ['101'],
    name: 'VM_BACKENDS exposes pluggable hyperv and winrm adapters conforming to backend contract',
    async run() {
      const { VM_BACKENDS, vmBackend, hypervBackend, winrmBackend } = vmBackendsMod;
      assert.equal(vmBackend(), hypervBackend);
      assert.equal(vmBackend('hyperv'), hypervBackend);
      assert.equal(vmBackend('winrm'), winrmBackend);
      assert.equal(VM_BACKENDS.hyperv, hypervBackend);
      assert.equal(VM_BACKENDS.winrm, winrmBackend);
      for (const [b, id] of [[hypervBackend, 'hyperv'], [winrmBackend, 'winrm']]) {
        assert.equal(b.id, id);
        assert.equal(typeof b.start, 'function');
        assert.equal(typeof b.configure, 'function');
        assert.equal(typeof b.probe, 'function');
        assert.equal(b.capabilities.isolatedDesktop, true);
        assert.equal(b.capabilities.guestNodeMajor, 22);
      }
      assert.equal(winrmBackend.capabilities.network, true);
    },
  },
  {
    id: 'T1-F2-02',
    tier: 1,
    feature: 'F2',
    issues: ['101'],
    name: 'parseRemoteHost accepts IPv4, hostname, custom port, .local, and bracketed IPv6',
    async run() {
      const { parseRemoteHost } = vmBackendsMod;
      assert.deepEqual(parseRemoteHost('192.168.56.10'), { host: '192.168.56.10', port: 5985 });
      assert.deepEqual(parseRemoteHost('  win11-vm:5986  '), { host: 'win11-vm', port: 5986 });
      assert.deepEqual(parseRemoteHost('[fe80::1]:5985'), { host: 'fe80::1', port: 5985 });
      assert.deepEqual(parseRemoteHost('guest.local'), { host: 'guest.local', port: 5985 });
    },
  },
  {
    id: 'T1-F2-03',
    tier: 1,
    feature: 'F2',
    issues: ['101'],
    name: 'HYPERV_ROUTE GET ?backend= routes probe requests to selected backend over real HTTP server',
    async run() {
      const { createHypervSetupHandler, HYPERV_ROUTE } = hypervRelayMod;
      const probedBackends = [];
      const handler = createHypervSetupHandler({
        settings: () => ({ vmBackend: 'hyperv', hypervVm: 'Win11', remoteHost: '' }),
        probe: async backend => {
          probedBackends.push(backend);
          return { ok: true, backend: backend || 'hyperv', available: true, reason: null };
        },
        setup: async () => ({ ok: true, missing: null }),
      });
      const srv = await createHttpTestServer((req, res) => {
        if (req.url?.startsWith(HYPERV_ROUTE)) return handler(req, res);
        res.writeHead(404); res.end();
      });
      try {
        for (const q of ['winrm', 'hyperv', 'wsb']) {
          const resp = await fetch(`${srv.baseUrl}${HYPERV_ROUTE}?backend=${q}`, {
            headers: srv.trustedHeaders(),
          });
          assert.equal(resp.status, 200);
          const body = await resp.json();
          assert.equal(body.ok, true);
          assert.equal(body.backend, q);
        }
        assert.deepEqual(probedBackends, ['winrm', 'hyperv', 'wsb']);
      } finally {
        await srv.close();
      }
    },
  },
  {
    id: 'T1-F2-04',
    tier: 1,
    feature: 'F2',
    issues: ['101'],
    name: 'HYPERV_ROUTE POST configures WinRM target and triggers reconnect when settings still match',
    async run() {
      const { createHypervSetupHandler, HYPERV_ROUTE } = hypervRelayMod;
      const setups = [], reconnects = [];
      const handler = createHypervSetupHandler({
        settings: () => ({ vmBackend: 'winrm', remoteHost: '192.168.56.25', hypervVm: '' }),
        probe: async () => ({ ok: true, backend: 'winrm', available: true, reason: null }),
        setup: async (target, backendId) => {
          setups.push([target, backendId]);
          return { ok: true, missing: null };
        },
        reconnect: async (target, backendId) => { reconnects.push([target, backendId]); },
      });
      const srv = await createHttpTestServer((req, res) => handler(req, res));
      try {
        const resp = await fetch(`${srv.baseUrl}${HYPERV_ROUTE}`, {
          method: 'POST',
          headers: srv.trustedHeaders(),
        });
        assert.equal(resp.status, 200);
        const data = await resp.json();
        assert.deepEqual(data, { ok: true, missing: null });
        assert.deepEqual(setups, [['192.168.56.25', 'winrm']]);
        assert.deepEqual(reconnects, [['192.168.56.25', 'winrm']]);
      } finally {
        await srv.close();
      }
    },
  },
  {
    id: 'T1-F2-05',
    tier: 1,
    feature: 'F2',
    issues: ['101'],
    name: 'Non-elevated winrmBackend.probe() inspects local WinRM readiness and returns structured details',
    async run() {
      const res = await vmBackendsMod.winrmBackend.probe();
      assert.equal(res.ok, true);
      assert.equal(res.backend, 'winrm');
      assert.equal(typeof res.available, 'boolean');
      // Issue #101: winrmBackend.probe() must genuinely inspect local WinRM service/TrustedHosts
      // instead of returning a static hardcoded { available: true, reason: null } object.
      assert.ok(res.details && typeof res.details === 'object', 'winrmBackend.probe() must include inspected WinRM details');
      assert.ok('serviceStatus' in res.details || 'winrmService' in res.details || 'trustedHosts' in res.details,
        'winrmBackend.probe() details must report WinRM service or TrustedHosts state');
    },
  },
  {
    id: 'T1-F2-06',
    tier: 1,
    feature: 'F2',
    issues: ['101'],
    name: 'scripts/hyperv-desktop.ps1 Connect-Target establishes WinRM session with Negotiate auth and custom port',
    async run() {
      const psScript = `
$ErrorActionPreference = 'Stop'
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile('${path.join(REPO_ROOT, 'scripts/hyperv-desktop.ps1').replaceAll("'", "''")}', [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }
$connect = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Connect-Target' }, $true)
. ([scriptblock]::Create($connect.Extent.Text))
function New-PSSessionOption { param($OpenTimeout, $OperationTimeout) @{ open = $OpenTimeout; operation = $OperationTimeout } }
function New-PSSession { [CmdletBinding()] param($ComputerName, $Port, $Credential, $Authentication, $SessionOption)
  @{ host = $ComputerName; port = $Port; auth = $Authentication; user = $Credential.UserName; open = $SessionOption.open }
}
$sec = [Security.SecureString]::new(); $sec.AppendChar('p'); $sec.MakeReadOnly()
$cred = [pscredential]::new('GuestAdmin', $sec)
$sess = Connect-Target @{ Kind = 'WinRM'; Host = 'win11.local'; Port = 5986 } $cred
[Console]::WriteLine(($sess | ConvertTo-Json -Compress))
`;
      const out = await runPowerShell(psScript);
      assert.equal(out.code, 0, out.stderr);
      const parsed = JSON.parse(out.stdout.trim());
      assert.equal(parsed.host, 'win11.local');
      assert.equal(parsed.port, 5986);
      assert.equal(parsed.auth, 'Negotiate');
      assert.equal(parsed.user, 'GuestAdmin');
    },
  },

  // =========================================================================
  // F3: Isolated Desktop Relay (hyperv-relay.mjs, grants, PNG delivery) (5 tests)
  // =========================================================================
  {
    id: 'T1-F3-01',
    tier: 1,
    feature: 'F3',
    issues: ['101', '105'],
    name: 'hyperv-relay.mjs proxies MCP initialize, tools/list, and tools/call over stdio via loopback worker',
    async run() {
      await withTempDir('wcu-e2e-relay-', async root => {
        await cp(path.join(REPO_ROOT, 'mcp'), path.join(root, 'mcp'), { recursive: true });
        await cp(path.join(REPO_ROOT, 'package.json'), path.join(root, 'package.json'));
        await mkdir(path.join(root, 'scripts'), { recursive: true });
        await writeFile(path.join(root, 'scripts/hyperv-desktop.ps1'), `param([string]$Mode,[string]$Backend,[string]$VMName,[string]$Target)
if ($Mode -eq 'Relay') {
  while($null -ne ($line = [Console]::In.ReadLine())) {
    if (-not $line.Trim()) { continue }
    $msg = $line | ConvertFrom-Json
    if ($msg.method -eq 'initialize') {
      [Console]::WriteLine((@{ jsonrpc='2.0'; id=$msg.id; result=@{ protocolVersion='2025-06-18'; capabilities=@{ tools=@{ listChanged=$true } }; serverInfo=@{ name='windows-computer-use'; version='0.6.4' } } } | ConvertTo-Json -Compress -Depth 8))
    } elseif ($msg.method -eq 'tools/list') {
      [Console]::WriteLine((@{ jsonrpc='2.0'; id=$msg.id; result=@{ tools=@(@{ name='windows_computer_use_health'; inputSchema=@{ type='object'; properties=@{} } }) } } | ConvertTo-Json -Compress -Depth 8))
    } elseif ($msg.method -eq 'tools/call') {
      [Console]::WriteLine((@{ jsonrpc='2.0'; id=$msg.id; result=@{ content=@(@{ type='text'; text=(@{ ok=$true; backend=$Backend; target=$Target } | ConvertTo-Json -Compress) }) } } | ConvertTo-Json -Compress -Depth 8))
    }
  }
}
`, 'utf8');
        const client = new McpTestClient(process.execPath, [path.join(root, 'mcp/hyperv-relay.mjs')], {
          env: { ...process.env, WCU_VM_BACKEND: 'winrm', WCU_REMOTE_HOST: '10.1.2.3' },
        });
        try {
          const init = await client.init();
          assert.equal(init.serverInfo.name, 'windows-computer-use');
          const list = await client.request('tools/list');
          assert.equal(list.tools[0].name, 'windows_computer_use_health');
          const res = parseToolJson(await client.call('windows_computer_use_health', {}));
          assert.equal(res.ok, true);
          assert.equal(res.backend, 'WinRM');
          assert.equal(res.target, '10.1.2.3');
        } finally {
          await client.close();
        }
      });
    },
  },
  {
    id: 'T1-F3-02',
    tier: 1,
    feature: 'F3',
    issues: ['101', '105'],
    name: 'hyperv-relay.mjs consumes host _wcuApproval grant once and re-mints isolated guest grant',
    async run() {
      await withTempDir('wcu-e2e-grant-', async root => {
        await cp(path.join(REPO_ROOT, 'mcp'), path.join(root, 'mcp'), { recursive: true });
        await cp(path.join(REPO_ROOT, 'package.json'), path.join(root, 'package.json'));
        await mkdir(path.join(root, 'scripts'), { recursive: true });
        const hostSecret = 'host-secret-for-e2e-testing-32bytes!';
        const hostLedger = path.join(root, 'host-ledger.json');
        const guestCapture = path.join(root, 'guest-capture.json');
        await writeFile(path.join(root, 'scripts/hyperv-desktop.ps1'), `param([string]$Mode,[string]$Backend,[string]$VMName,[string]$Target)
while($null -ne ($line = [Console]::In.ReadLine())) {
  if (-not $line.Trim()) { continue }
  $msg = $line | ConvertFrom-Json
  if ($msg.method -eq 'initialize') {
    [Console]::WriteLine((@{ jsonrpc='2.0'; id=$msg.id; result=@{ protocolVersion='2025-06-18'; capabilities=@{}; serverInfo=@{ name='wcu'; version='0.6.4' } } } | ConvertTo-Json -Compress -Depth 6))
  } elseif ($msg.method -eq 'tools/call') {
    [IO.File]::WriteAllText('${guestCapture.replaceAll("'", "''")}', (@{ guestSecret=$env:WCU_APPROVAL_SECRET; guestToken=$msg.params.arguments._wcuApproval } | ConvertTo-Json -Compress))
    [Console]::WriteLine((@{ jsonrpc='2.0'; id=$msg.id; result=@{ content=@(@{ type='text'; text='{"ok":true}' }) } } | ConvertTo-Json -Compress -Depth 6))
  }
}
`, 'utf8');
        const args = { target: 'notepad.exe', arguments: 'note.txt' };
        const hostToken = policyMod.mintGrant('launch_app', args, hostSecret);
        const client = new McpTestClient(process.execPath, [path.join(root, 'mcp/hyperv-relay.mjs')], {
          env: {
            ...process.env,
            WCU_VM_BACKEND: 'winrm',
            WCU_REMOTE_HOST: '10.1.2.4',
            WCU_APPROVAL_SECRET: hostSecret,
            WCU_APPROVAL_LEDGER: hostLedger,
          },
        });
        try {
          await client.init();
          const res = await client.call(`${PFX}launch_app`, { ...args, _wcuApproval: hostToken });
          assert.notEqual(res.isError, true, toolErrorText(res));
          const captured = JSON.parse(await readFile(guestCapture, 'utf8'));
          assert.ok(captured.guestSecret && captured.guestSecret !== hostSecret, 'Guest must receive isolated secret');
          assert.ok(captured.guestToken && captured.guestToken !== hostToken, 'Guest must receive re-minted token');
          const guestUsed = new Map();
          assert.equal(
            policyMod.consumeGrant(captured.guestToken, 'launch_app', args, captured.guestSecret, guestUsed),
            true,
            'Re-minted token must verify under guestSecret',
          );
        } finally {
          await client.close();
        }
      });
    },
  },
  {
    id: 'T1-F3-03',
    tier: 1,
    feature: 'F3',
    issues: ['101', '105'],
    name: 'hyperv-relay.mjs deliverImages spills valid PNG screenshot to host file and strips inline base64',
    async run() {
      await withTempDir('wcu-e2e-img-', async root => {
        await cp(path.join(REPO_ROOT, 'mcp'), path.join(root, 'mcp'), { recursive: true });
        await cp(path.join(REPO_ROOT, 'package.json'), path.join(root, 'package.json'));
        await mkdir(path.join(root, 'scripts'), { recursive: true });
        const pngBuf = createSamplePngBuffer();
        const pngB64 = pngBuf.toString('base64');
        await writeFile(path.join(root, 'scripts/hyperv-desktop.ps1'), `param([string]$Mode,[string]$Backend,[string]$VMName,[string]$Target)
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
        const client = new McpTestClient(process.execPath, [path.join(root, 'mcp/hyperv-relay.mjs')], {
          env: { ...process.env, WCU_VM_BACKEND: 'winrm', WCU_REMOTE_HOST: '10.1.2.5' },
        });
        let deliveredPath = null;
        try {
          await client.init();
          const result = await client.call(`${PFX}screenshot`, {});
          assert.notEqual(result.isError, true, toolErrorText(result));
          assert.equal(result.content.some(p => p.type === 'image'), false, 'Inline image block must be stripped');
          const parsed = parseToolJson(result);
          assert.equal(parsed.screenshot.delivery, 'file');
          assert.equal(parsed.screenshot.base64, undefined);
          assert.ok(parsed.screenshot.readHint);
          deliveredPath = parsed.screenshot.path;
          const diskBytes = await readFile(deliveredPath);
          assert.equal(diskBytes.equals(pngBuf), true);
        } finally {
          await client.close();
          if (deliveredPath) await import('node:fs/promises').then(fs => fs.unlink(deliveredPath).catch(() => {}));
        }
      });
    },
  },
  {
    id: 'T1-F3-04',
    tier: 1,
    feature: 'F3',
    issues: ['101', '105'],
    name: 'bridgeConfig selects hyperv-relay.mjs for desktopTarget=hyperv and populates backend env vars',
    async run() {
      const { bridgeConfig } = dshPluginMod;
      const winrmCfg = bridgeConfig({ desktopTarget: 'hyperv', vmBackend: 'winrm', remoteHost: '192.168.56.20' });
      assert.match(winrmCfg.args[0], /hyperv-relay\.mjs$/);
      assert.equal(winrmCfg.env.WCU_VM_BACKEND, 'winrm');
      assert.equal(winrmCfg.env.WCU_REMOTE_HOST, '192.168.56.20');
      const hvCfg = bridgeConfig({ desktopTarget: 'hyperv', vmBackend: 'hyperv', hypervVm: 'Win11Dev' });
      assert.match(hvCfg.args[0], /hyperv-relay\.mjs$/);
      assert.equal(hvCfg.env.WCU_VM_BACKEND, 'hyperv');
      assert.equal(hvCfg.env.WCU_HYPERV_VM, 'Win11Dev');
    },
  },
  {
    id: 'T1-F3-05',
    tier: 1,
    feature: 'F3',
    issues: ['101', '105'],
    name: 'scripts/hyperv-desktop.ps1 Start-GuestWorker relays NDJSON files (in-0.ndjson -> out.ndjson) with real mcp/server.mjs',
    async run() {
      await withTempDir('wcu-e2e-guestworker-', async root => {
        await cp(path.join(REPO_ROOT, 'mcp'), path.join(root, 'mcp'), { recursive: true });
        await cp(path.join(REPO_ROOT, 'package.json'), path.join(root, 'package.json'));
        await mkdir(path.join(root, 'scripts'), { recursive: true });
        await cp(path.join(REPO_ROOT, 'scripts/hyperv-desktop.ps1'), path.join(root, 'scripts/hyperv-desktop.ps1'));
        await writeFile(path.join(root, 'scripts/windows-uia.ps1'), `param([switch]$Persistent)
[Console]::WriteLine((@{type='ready';protocol=1;pid=$PID}|ConvertTo-Json -Compress))
while($null -ne ($line=[Console]::In.ReadLine())) {
  $r = $line | ConvertFrom-Json
  [Console]::WriteLine((@{id=$r.id;ok=$true;action=$r.action;windows=@()}|ConvertTo-Json -Compress))
}
`, 'utf8');
        const sidOut = await runPowerShell('[Console]::WriteLine((Get-Process -Id $PID).SessionId)');
        assert.equal(sidOut.code, 0, sidOut.stderr);
        const sessionId = Number(sidOut.stdout.trim());
        await writeFile(path.join(root, 'lease'), '1', 'utf8');
        await writeFile(path.join(root, 'worker.json'), JSON.stringify({
          sessionId: sessionId > 0 ? sessionId : 1,
          node: process.execPath,
          environment: { NODE_ENV: 'test', WCU_TEST_NO_TAKEOVER: '1', WCU_BROWSER_LANE: 'off', WCU_INDICATOR: '0' },
        }), 'utf8');

        const guestProc = (await import('node:child_process')).spawn(
          path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'),
          ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts/hyperv-desktop.ps1'), '-Mode', 'Guest', '-GuestRoot', root],
          { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
        );
        try {
          if (sessionId <= 0) {
            // Non-interactive Session 0 cannot satisfy interactive SessionId > 0 guard in Guest mode; assert expected guard error cleanly.
            await new Promise(resolve => guestProc.once('close', resolve));
            const failed = await readFile(path.join(root, 'failed'), 'utf8');
            assert.match(failed, /WCU_HYPERV_WRONG_SESSION/);
            return;
          }
          await until(async () => {
            try { await stat(path.join(root, 'ready')); return true; } catch { return false; }
          }, 15000, 'guest ready file');
          await writeFile(path.join(root, 'in-0.ndjson'),
            JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } } }) + '\n' +
            JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n' +
            JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: `${PFX}health`, arguments: {} } }) + '\n',
            'utf8');
          await until(async () => {
            const out = await readFile(path.join(root, 'out.ndjson'), 'utf8').catch(() => '');
            return out.includes('"id":2');
          }, 15000, 'guest out.ndjson id 2');
          const outText = await readFile(path.join(root, 'out.ndjson'), 'utf8');
          assert.match(outText, /windows-computer-use/);
          assert.match(outText, /"id":2/);
          await import('node:fs/promises').then(fs => fs.unlink(path.join(root, 'lease')));
          await until(async () => {
            try { await stat(path.join(root, 'closed')); return true; } catch { return false; }
          }, 10000, 'guest closed file');
        } finally {
          try { guestProc.kill('SIGKILL'); } catch {}
        }
      });
    },
  },

  // =========================================================================
  // F4: Issue #105 Windows Sandbox (wsb) Work Mode (6 tests)
  // =========================================================================
  {
    id: 'T1-F4-01',
    tier: 1,
    feature: 'F4',
    issues: ['105'],
    name: 'SETTINGS_SCHEMA and normalizeSettings accept vmBackend="wsb" and isolate its toolSelectionKey',
    async run() {
      const { SETTING_CHOICES } = settingsSchemaMod;
      const { normalizeSettings, toolSelectionKey } = settingsMod;
      assert.ok(SETTING_CHOICES.vmBackend.includes('wsb'), 'SETTINGS_SCHEMA vmBackend enum must include wsb');
      const normalized = normalizeSettings({ desktopTarget: 'hyperv', vmBackend: 'wsb' });
      assert.equal(normalized.vmBackend, 'wsb');
      assert.notEqual(
        toolSelectionKey({ desktopTarget: 'hyperv', vmBackend: 'wsb' }),
        toolSelectionKey({ desktopTarget: 'hyperv', vmBackend: 'hyperv', hypervVm: 'Win11' }),
      );
      assert.notEqual(
        toolSelectionKey({ desktopTarget: 'hyperv', vmBackend: 'wsb' }),
        toolSelectionKey({ desktopTarget: 'hyperv', vmBackend: 'winrm', remoteHost: '10.0.0.1' }),
      );
    },
  },
  {
    id: 'T1-F4-02',
    tier: 1,
    feature: 'F4',
    issues: ['105'],
    name: 'VM_BACKENDS registers wsbBackend implementing pluggable backend interface and ephemeral capability',
    async run() {
      const { VM_BACKENDS, vmBackend } = vmBackendsMod;
      const wsb = VM_BACKENDS.wsb ?? vmBackend('wsb');
      assert.equal(wsb.id, 'wsb');
      assert.equal(typeof wsb.start, 'function');
      assert.equal(typeof wsb.configure, 'function');
      assert.equal(typeof wsb.probe, 'function');
      assert.equal(wsb.capabilities.isolatedDesktop, true);
      assert.equal(wsb.capabilities.ephemeral, true);
    },
  },
  {
    id: 'T1-F4-03',
    tier: 1,
    feature: 'F4',
    issues: ['105'],
    name: 'wsbBackend.probe() executes read-only on Windows host and returns structured availability JSON',
    async run() {
      const wsb = vmBackendsMod.VM_BACKENDS.wsb ?? vmBackendsMod.vmBackend('wsb');
      const res = await wsb.probe();
      assert.equal(res.ok, true);
      assert.equal(res.backend, 'wsb');
      assert.equal(typeof res.available, 'boolean');
      assert.ok(res.reason === null || typeof res.reason === 'string');
    },
  },
  {
    id: 'T1-F4-04',
    tier: 1,
    feature: 'F4',
    issues: ['105'],
    name: 'scripts/wsb-desktop.ps1 exists with valid UTF-8 BOM, AST, and .wsb XML MappedFolders/LogonCommand',
    async run() {
      const wsbPath = path.join(REPO_ROOT, 'scripts/wsb-desktop.ps1');
      const bytes = await readFile(wsbPath);
      assert.equal(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf, true, 'wsb-desktop.ps1 must have UTF-8 BOM');
      const psScript = `
$ErrorActionPreference = 'Stop'
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile('${wsbPath.replaceAll("'", "''")}', [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }
$fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'New-WsbConfigXml' }, $true)
if (-not $fn) { throw 'New-WsbConfigXml not found' }
. ([scriptblock]::Create($fn.Extent.Text))
$xml = New-WsbConfigXml 'C:\\HostWorker' 'C:\\HostNode' 'C:\\HostRelay'
[Console]::WriteLine((@{ parsed=$true; xml=$xml } | ConvertTo-Json -Compress))
`;
      const out = await runPowerShell(psScript);
      assert.equal(out.code, 0, out.stderr);
      const parsed = JSON.parse(out.stdout.trim());
      assert.equal(parsed.parsed, true);
      assert.match(parsed.xml, /<Configuration>/);
      assert.match(parsed.xml, /<MappedFolders>/);
      assert.match(parsed.xml, /<SandboxFolder>C:\\WincuRelay<\/SandboxFolder>/i);
      assert.match(parsed.xml, /<ReadOnly>false<\/ReadOnly>/i);
      assert.match(parsed.xml, /<LogonCommand>/);
    },
  },
  {
    id: 'T1-F4-05',
    tier: 1,
    feature: 'F4',
    issues: ['105'],
    name: 'HYPERV_ROUTE POST configures vmBackend="wsb" without requiring hypervVm or remoteHost and reconnects',
    async run() {
      const { createHypervSetupHandler, HYPERV_ROUTE } = hypervRelayMod;
      const calls = [], reconnects = [];
      const handler = createHypervSetupHandler({
        settings: () => ({ vmBackend: 'wsb', hypervVm: '', remoteHost: '' }),
        probe: async () => ({ ok: true, backend: 'wsb', available: true, reason: null }),
        setup: async (target, backendId) => { calls.push([target, backendId]); return { ok: true, missing: null }; },
        reconnect: async (target, backendId) => { reconnects.push([target, backendId]); },
      });
      const srv = await createHttpTestServer((req, res) => handler(req, res));
      try {
        const resp = await fetch(`${srv.baseUrl}${HYPERV_ROUTE}`, {
          method: 'POST',
          headers: srv.trustedHeaders(),
        });
        assert.equal(resp.status, 200);
        assert.equal(calls.length, 1);
        assert.equal(calls[0][1], 'wsb');
        assert.equal(reconnects.length, 1);
        assert.equal(reconnects[0][1], 'wsb');
      } finally {
        await srv.close();
      }
    },
  },
  {
    id: 'T1-F4-06',
    tier: 1,
    feature: 'F4',
    issues: ['105'],
    name: 'Electron UI renders wsb radio option, probes ?backend=wsb, and allows Configure without target input',
    async run() {
      const res = await runElectronUiScenario('settings-vm-backends');
      assert.equal(res.ok, true);
      assert.equal(res.hasWsbRadio, true);
      assert.equal(res.fetchCalls.some(c => c.url.includes('backend=wsb')), true);
      assert.equal(res.hasTargetInputInWsb, false);
      assert.equal(res.configureBtnDisabledBeforeSave, true);
      assert.equal(res.postConfigureCalls.length, 1);
      assert.equal(res.configureResultTone, 'success');
    },
  },

  // =========================================================================
  // F5: Issue #104 Part 1 Component Decoupling (Schemas, Instructions, Fail-Closed) (6 tests)
  // =========================================================================
  {
    id: 'T1-F5-01',
    tier: 1,
    feature: 'F5',
    issues: ['104'],
    name: 'SETTINGS_SCHEMA includes computerUseEnabled and browserEnabled defaulting true and affects toolSelectionKey',
    async run() {
      const { DEFAULT_SETTINGS, SETTINGS_SCHEMA } = settingsSchemaMod;
      const { toolSelectionKey } = settingsMod;
      assert.equal(SETTINGS_SCHEMA.computerUseEnabled?.type, 'boolean');
      assert.equal(SETTINGS_SCHEMA.browserEnabled?.type, 'boolean');
      assert.equal(DEFAULT_SETTINGS.computerUseEnabled, true);
      assert.equal(DEFAULT_SETTINGS.browserEnabled, true);
      assert.notEqual(
        toolSelectionKey({ computerUseEnabled: true, browserEnabled: true }),
        toolSelectionKey({ computerUseEnabled: false, browserEnabled: true }),
      );
      assert.notEqual(
        toolSelectionKey({ computerUseEnabled: true, browserEnabled: true }),
        toolSelectionKey({ computerUseEnabled: true, browserEnabled: false }),
      );
    },
  },
  {
    id: 'T1-F5-02',
    tier: 1,
    feature: 'F5',
    issues: ['104'],
    name: 'MCP stdio with (computerUseEnabled=true, browserEnabled=true) exposes all 26 tools and both instruction blocks',
    async run() {
      await withFakeUiaSession({
        WCU_COMPUTER_USE_ENABLED: '1',
        WCU_BROWSER_ENABLED: '1',
      }, async ({ client, init }) => {
        const listed = (await client.request('tools/list')).tools;
        assert.equal(listed.length, 26);
        assert.ok(listed.some(t => t.name === `${PFX}launch_app`));
        assert.ok(listed.some(t => t.name === `${PFX}ocr`));
        const setVal = listed.find(t => t.name === `${PFX}set_value`);
        assert.ok(setVal.inputSchema.properties.browserTab);
        assert.match(init.instructions, /browser/i);
      });
    },
  },
  {
    id: 'T1-F5-03',
    tier: 1,
    feature: 'F5',
    issues: ['104'],
    name: 'MCP stdio with (computerUseEnabled=false, browserEnabled=true) hides desktop-only tools and desktop instructions',
    async run() {
      await withFakeUiaSession({
        WCU_COMPUTER_USE_ENABLED: '0',
        WCU_BROWSER_ENABLED: '1',
      }, async ({ client, init }) => {
        const listed = (await client.request('tools/list')).tools;
        const names = listed.map(t => t.name);
        assert.equal(names.includes(`${PFX}launch_app`), false, 'launch_app must be hidden when computerUseEnabled=false');
        assert.equal(names.includes(`${PFX}ocr`), false, 'ocr must be hidden when computerUseEnabled=false');
        assert.equal(names.includes(`${PFX}move_window`), false, 'move_window must be hidden when computerUseEnabled=false');
        assert.equal(names.includes(`${PFX}tools`), true);
        assert.equal(names.includes(`${PFX}set_value`), true);
        const setVal = listed.find(t => t.name === `${PFX}set_value`);
        assert.ok(setVal.inputSchema.properties.browserTab, 'browserTab must remain in browser-only mode');
        assert.equal(setVal.inputSchema.properties.nativeWindowHandle, undefined, 'desktop-only params must be pruned');
        assert.doesNotMatch(init.instructions || '', /Excel:/, 'desktopInstructions must be omitted');
      });
    },
  },
  {
    id: 'T1-F5-04',
    tier: 1,
    feature: 'F5',
    issues: ['104'],
    name: 'MCP stdio with (computerUseEnabled=true, browserEnabled=false) omits browserTab schema param and browser instructions',
    async run() {
      await withFakeUiaSession({
        WCU_COMPUTER_USE_ENABLED: '1',
        WCU_BROWSER_ENABLED: '0',
      }, async ({ client, init }) => {
        const listed = (await client.request('tools/list')).tools;
        const setVal = listed.find(t => t.name === `${PFX}set_value`);
        assert.ok(setVal, 'set_value must remain for desktop UIA');
        assert.equal(setVal.inputSchema.properties.browserTab, undefined, 'browserTab param must be omitted when browserEnabled=false');
        assert.ok(listed.some(t => t.name === `${PFX}launch_app`));
        assert.doesNotMatch(init.instructions || '', /Browser-first policy|browserTab/i, 'browserRoutingInstructions must be omitted');
      });
    },
  },
  {
    id: 'T1-F5-05',
    tier: 1,
    feature: 'F5',
    issues: ['104'],
    name: 'MCP stdio with (computerUseEnabled=false, browserEnabled=false) exposes 0 action tools and omits instructions',
    async run() {
      await withFakeUiaSession({
        WCU_COMPUTER_USE_ENABLED: '0',
        WCU_BROWSER_ENABLED: '0',
      }, async ({ client, init }) => {
        const listed = (await client.request('tools/list')).tools;
        const actionTools = listed.filter(t => t.name !== `${PFX}tools`);
        assert.equal(actionTools.length, 0, `Expected 0 action tools, got: ${actionTools.map(t => t.name)}`);
        assert.equal(Object.hasOwn(init, 'instructions'), false, 'No instructions should be advertised when both lanes are off');
      });
    },
  },
  {
    id: 'T1-F5-06',
    tier: 1,
    feature: 'F5',
    issues: ['104'],
    name: 'bridgeConfig propagates WCU_COMPUTER_USE_ENABLED and WCU_BROWSER_ENABLED flags',
    async run() {
      const { bridgeConfig } = dshPluginMod;
      const b1 = bridgeConfig({ computerUseEnabled: false, browserEnabled: true });
      assert.equal(b1.env.WCU_COMPUTER_USE_ENABLED, '0');
      assert.equal(b1.env.WCU_BROWSER_ENABLED, '1');
      const b2 = bridgeConfig({ computerUseEnabled: true, browserEnabled: false });
      assert.equal(b2.env.WCU_COMPUTER_USE_ENABLED, '1');
      assert.equal(b2.env.WCU_BROWSER_ENABLED, '0');
    },
  },

  // =========================================================================
  // F6: Issue #104 Part 1 Browser Lane & Settings UI Decoupling (5 tests)
  // =========================================================================
  {
    id: 'T1-F6-01',
    tier: 1,
    feature: 'F6',
    issues: ['104'],
    name: 'Browser-only mode (computerUseEnabled=false) spawns 0 PowerShell helpers across initialize, tools/list, health, list_windows',
    async run() {
      await withFakeUiaSession({
        WCU_COMPUTER_USE_ENABLED: '0',
        WCU_BROWSER_ENABLED: '1',
      }, async ({ client, fake }) => {
        await client.request('tools/list');
        const health = parseToolJson(await client.call(`${PFX}health`, {}));
        assert.equal(health.ok, true);
        const list = parseToolJson(await client.call(`${PFX}list_windows`, {}));
        assert.deepEqual(list.windows, []);
        assert.equal(await fake.spawnCount(), 0, 'Browser-only mode must spawn 0 PowerShell processes');
      });
    },
  },
  {
    id: 'T1-F6-02',
    tier: 1,
    feature: 'F6',
    issues: ['104'],
    name: 'Desktop-only mode (browserEnabled=false) keeps browserLane disabled in health/list_windows',
    async run() {
      await withFakeUiaSession({
        WCU_COMPUTER_USE_ENABLED: '1',
        WCU_BROWSER_ENABLED: '0',
        WCU_BROWSER_LANE: undefined,
      }, async ({ client }) => {
        const health = parseToolJson(await client.call(`${PFX}health`, {}));
        assert.equal(health.browserEnabled, false);
        const list = parseToolJson(await client.call(`${PFX}list_windows`, {}));
        assert.ok(!list.browserLane || list.browserLane.enabled === false || list.browserLane.agent?.state === 'disabled',
          'list_windows must not start or advertise active browserLane when browserEnabled=false');
      });
    },
  },
  {
    id: 'T1-F6-03',
    tier: 1,
    feature: 'F6',
    issues: ['104'],
    name: 'Electron settings UI renders independent computerUseEnabled and browserEnabled switches',
    async run() {
      const res = await runElectronUiScenario('settings-decoupling');
      assert.equal(res.ok, true);
      assert.equal(res.cuSwitch, true);
      assert.equal(res.brSwitch, true);
    },
  },
  {
    id: 'T1-F6-04',
    tier: 1,
    feature: 'F6',
    issues: ['104'],
    name: 'Electron settings UI saving computerUseEnabled=false preserves browserEnabled=true atomically',
    async run() {
      const res = await runElectronUiScenario('settings-decoupling');
      assert.equal(res.saved.computerUseEnabled, false);
      assert.equal(res.saved.browserEnabled, true);
    },
  },
  {
    id: 'T1-F6-05',
    tier: 1,
    feature: 'F6',
    issues: ['104'],
    name: 'Electron settings UI toggling browserEnabled=false disables/hides browser-only controls and turning it back on restores them',
    async run() {
      const res = await runElectronUiScenario('settings-decoupling');
      assert.equal(res.attachDisabled, true);
      assert.equal(res.saved.browserEnabled, true);
    },
  },

  // =========================================================================
  // F7: Issue #104 Part 2 Per-Conversation Composer Toggle & Session Injection (6 tests)
  // =========================================================================
  {
    id: 'T1-F7-01',
    tier: 1,
    feature: 'F7',
    issues: ['104'],
    name: 'mcp/client.js registers per-conversation composer slot in conversation.input.left or right',
    async run() {
      const res = await runElectronUiScenario('composer-slot');
      assert.equal(res.ok, true);
      assert.ok(res.slotEntries.length > 0);
    },
  },
  {
    id: 'T1-F7-02',
    tier: 1,
    feature: 'F7',
    issues: ['104'],
    name: 'DSH plugin registers sessionProjections and commands, defaulting new sessions to global settings',
    async run() {
      const host = await createDshHostFixture();
      try {
        await until(() => host.wincuToolNames().length === 26, 20000, '26 tools registered');
        const { session } = await host.createAgentSession('sess-default');
        const snap = host.sessionProjections.snapshot(session);
        const wincuProj = Object.entries(snap.values).find(([k]) => /wincu|computerUse/i.test(k));
        assert.ok(wincuProj, `Expected wincu session projection, got keys: ${Object.keys(snap.values).join(', ')}`);
      } finally {
        await host.dispose();
      }
    },
  },
  {
    id: 'T1-F7-03',
    tier: 1,
    feature: 'F7',
    issues: ['104'],
    name: 'DSH command updates per-session Computer Use state in sessionProjections without restarting MCP bridge',
    async run() {
      const host = await createDshHostFixture();
      try {
        await until(() => host.wincuToolNames().length === 26, 20000, '26 tools registered');
        const { agent, session } = await host.createAgentSession('sess-cmd');
        const registeredCmds = [...(host.commandRuntime?.list?.() ?? [])].map(c => c.name);
        const wincuCmd = registeredCmds.find(n => /wincu|computer-use/i.test(n));
        assert.ok(wincuCmd, `Expected registered wincu slash command, got: ${registeredCmds.join(', ')}`);
        await host.commandRuntime.execute(agent, `/${wincuCmd} off`, new AbortController().signal);
        const snap = host.sessionProjections.snapshot(session);
        const val = Object.entries(snap.values).find(([k]) => /wincu|computerUse/i.test(k))?.[1];
        assert.ok(val && val.computerUse === false, `Expected session computerUse=false, got ${JSON.stringify(snap.values)}`);
        assert.equal(host.wincuToolNames().length, 26, 'Global tools must remain alive without MCP restart');
      } finally {
        await host.dispose();
      }
    },
  },
  {
    id: 'T1-F7-04',
    tier: 1,
    feature: 'F7',
    issues: ['104'],
    name: 'SystemPrompt.assemble removes mcp__wincu__* tools and mcp:wincu section for disabled sessionA only',
    async run() {
      const host = await createDshHostFixture();
      try {
        await until(() => host.wincuToolNames().length === 26, 20000, '26 tools registered');
        const sA = await host.createAgentSession('sess-A');
        const sB = await host.createAgentSession('sess-B');
        const resp = await fetch(`${host.baseUrl}/dsh-computer-use-win/api/session-tools`, {
          method: 'POST',
          headers: { ...host.trustedHeaders(), 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: sA.session.id, computerUse: false, browser: false }),
        });
        await resp.arrayBuffer();
        assert.equal(resp.status, 200);
        const asmA = await host.systemPrompt.assemble({ scope: sA.agent, agent: sA.agent });
        const asmB = await host.systemPrompt.assemble({ scope: sB.agent, agent: sB.agent });
        assert.equal(asmA.tools.some(t => t.name.startsWith('mcp__wincu__')), false, 'sessionA must omit wincu tools');
        assert.equal(asmA.sections.some(sec => sec.name === 'mcp:wincu'), false, 'sessionA must omit mcp:wincu section');
        assert.equal(asmB.tools.some(t => t.name.startsWith('mcp__wincu__')), true, 'sessionB must retain wincu tools');
        assert.equal(asmB.sections.some(sec => sec.name === 'mcp:wincu'), true, 'sessionB must retain mcp:wincu section');
      } finally {
        await host.dispose();
      }
    },
  },
  {
    id: 'T1-F7-05',
    tier: 1,
    feature: 'F7',
    issues: ['104'],
    name: 'POST /dsh-computer-use-win/api/session-tools toggles per-session state over HTTP WebServer',
    async run() {
      const host = await createDshHostFixture();
      try {
        await until(() => host.wincuToolNames().length === 26, 20000, '26 tools registered');
        const { session, agent } = await host.createAgentSession('sess-http');
        const offResp = await fetch(`${host.baseUrl}/dsh-computer-use-win/api/session-tools`, {
          method: 'POST',
          headers: { ...host.trustedHeaders(), 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: session.id, computerUse: false, browser: false }),
        });
        await offResp.arrayBuffer();
        assert.equal(offResp.status, 200);
        const asmOff = await host.systemPrompt.assemble({ scope: agent, agent });
        assert.equal(asmOff.tools.some(t => t.name.startsWith('mcp__wincu__')), false);

        const onResp = await fetch(`${host.baseUrl}/dsh-computer-use-win/api/session-tools`, {
          method: 'POST',
          headers: { ...host.trustedHeaders(), 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: session.id, computerUse: true, browser: true }),
        });
        await onResp.arrayBuffer();
        assert.equal(onResp.status, 200);
        const asmOn = await host.systemPrompt.assemble({ scope: agent, agent });
        assert.equal(asmOn.tools.some(t => t.name.startsWith('mcp__wincu__')), true);
      } finally {
        await host.dispose();
      }
    },
  },
  {
    id: 'T1-F7-06',
    tier: 1,
    feature: 'F7',
    issues: ['104'],
    name: 'Electron composer slot renders toggle button from useProjection and calls remote.commands.execute on click',
    async run() {
      const res = await runElectronUiScenario('composer-slot');
      assert.equal(res.ok, true);
      assert.equal(res.commandCalls.length, 1);
      assert.equal(res.commandCalls[0].sessionId, 'sess-e2e-1');
    },
  },

  // =========================================================================
  // F8: Baseline User Workflows: MCP Lifecycle, Presets, Policy, Diagnostics, Restart (5 tests)
  // =========================================================================
  {
    id: 'T1-F8-01',
    tier: 1,
    feature: 'F8',
    issues: [],
    name: 'MCP stdio lifecycle supports initialize, ping, tools/list, resources/list, and resources/read',
    async run() {
      await withFakeUiaSession({}, async ({ client, init }) => {
        assert.equal(init.serverInfo.name, 'windows-computer-use');
        assert.deepEqual(await client.request('ping'), {});
        const resources = await client.request('resources/list');
        assert.ok(Array.isArray(resources.resources) && resources.resources.length > 0);
        const firstUri = resources.resources[0].uri;
        assert.match(firstUri, /^windows-computer-use:\/\/wiki\//);
        const content = await client.request('resources/read', { uri: firstUri });
        assert.ok(content.contents[0].text.length > 20);
      });
    },
  },
  {
    id: 'T1-F8-02',
    tier: 1,
    feature: 'F8',
    issues: [],
    name: 'Tool presets (full=26, lite=12, lazy=1, custom) and windows_computer_use_tools enable/disable/reset work with list_changed',
    async run() {
      await withFakeUiaSession({ WCU_TOOL_MODE: 'lazy' }, async ({ client }) => {
        const initTools = (await client.request('tools/list')).tools;
        assert.deepEqual(initTools.map(t => t.name), [`${PFX}tools`]);
        const listRes = parseToolJson(await client.call(`${PFX}tools`, { operation: 'list' }));
        assert.equal(listRes.mode, 'lazy');
        assert.equal(listRes.tools.length, 25);

        const desc = parseToolJson(await client.call(`${PFX}tools`, { operation: 'describe', names: ['wait'] }));
        assert.equal(desc.name, `${PFX}wait`);

        const notifBefore = client.notifications.length;
        parseToolJson(await client.call(`${PFX}tools`, { operation: 'enable', names: ['*'] }));
        assert.equal((await client.request('tools/list')).tools.length, 26);
        assert.equal(client.notifications.length, notifBefore + 1);
        assert.equal(client.notifications.at(-1).method, 'notifications/tools/list_changed');

        parseToolJson(await client.call(`${PFX}tools`, { operation: 'disable', names: ['*'] }));
        assert.deepEqual((await client.request('tools/list')).tools.map(t => t.name), [`${PFX}tools`]);

        parseToolJson(await client.call(`${PFX}tools`, { operation: 'enable', names: ['wait', 'health'] }));
        assert.equal((await client.request('tools/list')).tools.length, 3);

        parseToolJson(await client.call(`${PFX}tools`, { operation: 'reset' }));
        assert.deepEqual((await client.request('tools/list')).tools.map(t => t.name), [`${PFX}tools`]);
      });
    },
  },
  {
    id: 'T1-F8-03',
    tier: 1,
    feature: 'F8',
    issues: [],
    name: 'installHostPolicy mints single-use HMAC grant for launch_app and strips _wcuApproval before PS worker',
    async run() {
      const host = await createDshHostFixture({ withPolicy: true, withProjections: false, withCommands: false, withSessions: false });
      try {
        await until(() => host.wincuToolNames().length === 26, 20000, '26 tools');
        const { agent } = await host.createAgentSession('policy-allow');
        host.approvalState.choice = 'allowed-once';
        const res = await host.executeTool(agent, 'launch_app', { target: 'notepad.exe', arguments: 'safe.txt' });
        assert.notEqual(res.isError, true, JSON.stringify(res));
        const dispatches = await host.readDispatches();
        assert.equal(dispatches.length, 1);
        assert.equal(dispatches[0].args._wcuLaunchApproved, true);
        assert.equal(dispatches[0].args._wcuApproval, undefined);
      } finally {
        await host.dispose();
      }
    },
  },
  {
    id: 'T1-F8-04',
    tier: 1,
    feature: 'F8',
    issues: [],
    name: 'makeRedactor and describeArgs redact secrets, user/host names, paths, and typed values',
    async run() {
      const { makeRedactor, describeArgs } = diagnosticsMod;
      const redact = makeRedactor({
        user: 'AliceAdmin',
        host: 'DEV-WORKSTATION',
        home: 'C:\\Users\\AliceAdmin',
        secrets: ['my-super-secret-grant-token'],
      });
      const sample = 'User AliceAdmin on DEV-WORKSTATION at C:\\Users\\AliceAdmin\\secret.txt token=sk-1234567890abcdef1234 my-super-secret-grant-token';
      const cleaned = redact(sample);
      assert.equal(cleaned.includes('AliceAdmin'), false);
      assert.equal(cleaned.includes('DEV-WORKSTATION'), false);
      assert.equal(cleaned.includes('sk-1234567890'), false);
      assert.equal(cleaned.includes('my-super-secret-grant-token'), false);
      const argsSummary = describeArgs({ text: 'secret password 123', action: 'type_text' }, redact);
      assert.equal(argsSummary.text, '<19 chars>');
      assert.equal(argsSummary.action, 'type_text');
    },
  },
  {
    id: 'T1-F8-05',
    tier: 1,
    feature: 'F8',
    issues: [],
    name: 'RESTART_ROUTE GET/POST handles supported and unsupported host executables cleanly over HTTP',
    async run() {
      const { createRestartHandler, RESTART_ROUTE } = restartMod;
      const unsupportedSrv = await createHttpTestServer(createRestartHandler({ executable: null }));
      const started = [];
      const supportedSrv = await createHttpTestServer(createRestartHandler({
        executable: 'C:\\Program Files\\DSH\\DSH Desktop.exe',
        start: async exe => { started.push(exe); },
      }));
      try {
        const g1 = await fetch(`${unsupportedSrv.baseUrl}${RESTART_ROUTE}`, { headers: unsupportedSrv.trustedHeaders() });
        assert.equal(g1.status, 200);
        assert.deepEqual(await g1.json(), { supported: false });
        const p1 = await fetch(`${unsupportedSrv.baseUrl}${RESTART_ROUTE}`, { method: 'POST', headers: unsupportedSrv.trustedHeaders() });
        assert.equal(p1.status, 409);
        assert.equal((await p1.json()).error, 'WCU_RESTART_UNSUPPORTED');

        const g2 = await fetch(`${supportedSrv.baseUrl}${RESTART_ROUTE}`, { headers: supportedSrv.trustedHeaders() });
        assert.deepEqual(await g2.json(), { supported: true });
        const p2 = await fetch(`${supportedSrv.baseUrl}${RESTART_ROUTE}`, { method: 'POST', headers: supportedSrv.trustedHeaders() });
        assert.equal(p2.status, 200);
        assert.deepEqual(started, ['C:\\Program Files\\DSH\\DSH Desktop.exe']);
      } finally {
        await unsupportedSrv.close();
        await supportedSrv.close();
      }
    },
  },
];
