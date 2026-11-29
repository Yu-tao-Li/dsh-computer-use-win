import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  McpTestClient,
  REPO_ROOT,
  createDshHostFixture,
  createHttpTestServer,
  createWsbTestShim,
  parseToolJson,
  runElectronUiScenario,
  runPowerShell,
  toolErrorText,
  until,
  withFakeUiaSession,
  withTempDir,
} from './helpers.mjs';

const settingsMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/settings.mjs')).href);
const vmBackendsMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/vm-backends.mjs')).href);
const hypervRelayMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/hyperv-relay.mjs')).href);
const dshPluginMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/dsh-plugin.mjs')).href);
const diagnosticsMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/diagnostics.mjs')).href);
const policyMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/policy.mjs')).href);

const PFX = 'windows_computer_use_';

export const tier2Tests = [
  // =========================================================================
  // F1: Work Mode & Settings Boundaries (5 tests)
  // =========================================================================
  {
    id: 'T2-F1-01',
    tier: 2,
    feature: 'F1',
    issues: [],
    name: 'quiet mode refuses click with WCU_USER_INPUT_HELD when user keeps a key/button held',
    async run() {
      await withFakeUiaSession({
        WCU_SETTINGS_JSON: JSON.stringify({ desktopTarget: 'quiet' }),
        WCU_FAKE_HELD: '1',
        WCU_TEST_HELD_LIMIT_MS: '500',
      }, async ({ client, fake }) => {
        const res = await client.call(`${PFX}click`, { x: 10, y: 10 });
        assert.equal(res.isError, true);
        assert.match(toolErrorText(res), /WCU_USER_INPUT_HELD/);
        const reqs = await fake.readRequests();
        assert.equal(reqs.some(r => r.action === 'click'), false);
      });
    },
  },
  {
    id: 'T2-F1-02',
    tier: 2,
    feature: 'F1',
    issues: [],
    name: 'quiet mode blocks click over unrelated fullscreen app (WCU_USER_FULLSCREEN) but allows targeting that handle',
    async run() {
      await withFakeUiaSession({
        WCU_SETTINGS_JSON: JSON.stringify({ desktopTarget: 'quiet' }),
        WCU_FAKE_FULLSCREEN: '1',
        WCU_FAKE_FOREGROUND: '4242',
        WCU_TEST_FULLSCREEN_LIMIT_MS: '500',
      }, async ({ client, fake }) => {
        const blocked = await client.call(`${PFX}click`, { x: 10, y: 10 });
        assert.equal(blocked.isError, true);
        assert.match(toolErrorText(blocked), /WCU_USER_FULLSCREEN/);
        assert.equal((await fake.readRequests()).some(r => r.action === 'click'), false);

        const targeted = await client.call(`${PFX}click`, { x: 10, y: 10, nativeWindowHandle: 4242 });
        assert.notEqual(targeted.isError, true, toolErrorText(targeted));
        assert.equal((await fake.readRequests()).some(r => r.action === 'click'), true);
      });
    },
  },
  {
    id: 'T2-F1-03',
    tier: 2,
    feature: 'F1',
    issues: [],
    name: 'repairStaleSettings resets invalid enums/booleans and drops unknown tools, resetting all-unknown to default',
    async run() {
      const { repairStaleSettings, normalizeSettings, TOOL_NAMES } = settingsMod;
      const repaired = repairStaleSettings({
        desktopTarget: 'removed-mode',
        indicatorEnabled: 'yes',
        enabledTools: ['wait', 'nonexistent_tool'],
      });
      assert.equal(repaired.value.desktopTarget, undefined);
      assert.equal(repaired.value.indicatorEnabled, undefined);
      assert.deepEqual(repaired.value.enabledTools, ['wait']);
      assert.equal(repaired.repaired.length, 3);

      const allUnknown = repairStaleSettings({ enabledTools: ['only_unknown'] });
      assert.equal(allUnknown.value.enabledTools, undefined);
      assert.deepEqual(normalizeSettings(allUnknown.value).enabledTools, [...TOOL_NAMES]);
    },
  },
  {
    id: 'T2-F1-04',
    tier: 2,
    feature: 'F1',
    issues: [],
    name: 'normalizeSettings rejects colliding shortcuts, invalid shortcut keys, control chars, and out-of-range integers',
    async run() {
      const { normalizeSettings } = settingsMod;
      assert.throws(() => normalizeSettings({ stopShortcut: 'F8', progressLockShortcut: 'F8' }), /differ/);
      for (const bad of ['Esc', 'Ctrl', 'F25', 'Ctrl+Ctrl+K']) {
        assert.throws(() => normalizeSettings({ stopShortcut: bad }), /stopShortcut/);
      }
      assert.throws(() => normalizeSettings({ indicatorText: 'bad\nline' }), /indicatorText/);
      assert.throws(() => normalizeSettings({ indicatorText: '   ' }), /indicatorText/);
      assert.throws(() => normalizeSettings({ progressOverlayOpacity: 0 }), /progressOverlayOpacity/);
    },
  },
  {
    id: 'T2-F1-05',
    tier: 2,
    feature: 'F1',
    issues: [],
    name: 'WCU_ADAPTER_NOTICES surfaces repaired settings inside tools({ operation: "list" }).notices',
    async run() {
      const notice = { settingsRepaired: ['desktopTarget: "legacy_removed"', 'enabledTools: "ghost"'] };
      const env = dshPluginMod.bridgeConfig({}, { notices: notice }).env;
      await withFakeUiaSession({ WCU_ADAPTER_NOTICES: env.WCU_ADAPTER_NOTICES }, async ({ client }) => {
        const list = parseToolJson(await client.call(`${PFX}tools`, { operation: 'list' }));
        assert.deepEqual(list.notices, notice);
      });
    },
  },

  // =========================================================================
  // F2: Issue #101 VM Backend & WinRM Error / Corner Cases (6 tests)
  // =========================================================================
  {
    id: 'T2-F2-01',
    tier: 2,
    feature: 'F2',
    issues: ['101'],
    name: 'vmBackend() throws WCU_VM_BACKEND_UNKNOWN on unsupported backend ID',
    async run() {
      assert.throws(() => vmBackendsMod.vmBackend('vmware'), /WCU_VM_BACKEND_UNKNOWN/);
      assert.throws(() => vmBackendsMod.vmBackend(''), /WCU_VM_BACKEND_UNKNOWN/);
    },
  },
  {
    id: 'T2-F2-02',
    tier: 2,
    feature: 'F2',
    issues: ['101'],
    name: 'parseRemoteHost rejects empty, leading dash, whitespace, control chars, invalid ports, and bad IPv6',
    async run() {
      const { parseRemoteHost } = vmBackendsMod;
      for (const bad of ['', '   ', '-flag', 'a b', 'host:0', 'host:65536', 'host\nnext', '[notipv6]:5985', null, 123]) {
        assert.throws(() => parseRemoteHost(bad), /WCU_REMOTE_HOST_REQUIRED/, `Expected error for ${JSON.stringify(bad)}`);
      }
    },
  },
  {
    id: 'T2-F2-03',
    tier: 2,
    feature: 'F2',
    issues: ['101'],
    name: 'scripts/hyperv-desktop.ps1 Probe reports home-edition for Core* and not-enabled when Hyper-V cmdlets absent',
    async run() {
      const hypervPs = path.join(REPO_ROOT, 'scripts/hyperv-desktop.ps1');
      const psScript = `
$ErrorActionPreference = 'Stop'
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile('${hypervPs.replaceAll("'", "''")}', [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }
$probeIf = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.IfStatementAst] -and $n.Clauses[0].Item1.Extent.Text -match 'Mode\\s*-eq\\s*.Probe.' }, $true)
$probeBody = ($probeIf.Clauses[0].Item2.Extent.Text -replace '^\\s*\\{|\\}\\s*$','') -replace '\\bexit 0\\b',''
$sb = [scriptblock]::Create($probeBody)
$Backend = 'HyperV'
& {
  function Get-ItemPropertyValue { param($LiteralPath,$Name) 'CoreCountrySpecific' }
  function Get-Command { param($Name) $null }
  function Get-Service { param($Name) $null }
  & $sb
} | Out-Null
& {
  function Get-ItemPropertyValue { param($LiteralPath,$Name) 'Professional' }
  function Get-Command { param($Name) $null }
  function Get-Service { param($Name) $null }
  & $sb
} | Out-Null
`;
      const out = await runPowerShell(psScript);
      assert.equal(out.code, 0, out.stderr);
      const lines = out.stdout.trim().split(/\r?\n/).filter(l => l.trim().startsWith('{')).map(l => JSON.parse(l));
      assert.equal(lines.length, 2, `Expected 2 JSON lines, got: ${out.stdout}`);
      assert.equal(lines[0].available, false);
      assert.equal(lines[0].reason, 'home-edition');
      assert.equal(lines[1].available, false);
      assert.equal(lines[1].reason, 'not-enabled');
    },
  },
  {
    id: 'T2-F2-04',
    tier: 2,
    feature: 'F2',
    issues: ['101'],
    name: 'winrmBackend.probe() surfaces non-admin WinRM readiness state (Stopped service / TrustedHosts) instead of blind true',
    async run() {
      const res = await vmBackendsMod.winrmBackend.probe();
      assert.equal(res.ok, true);
      assert.equal(res.backend, 'winrm');
      // Inspect actual local WinRM status via PowerShell read-only check to compare.
      const ps = await runPowerShell(`
$svc = Get-Service -Name WinRM -ErrorAction SilentlyContinue
$th = $null
try { $th = (Get-Item WSMan:\\localhost\\Client\\TrustedHosts -ErrorAction Stop).Value } catch {}
[Console]::WriteLine((@{ status = $(if($svc){[string]$svc.Status}else{'Missing'}); trustedHosts = $th } | ConvertTo-Json -Compress))
`);
      assert.equal(ps.code, 0, ps.stderr);
      const actual = JSON.parse(ps.stdout.trim());
      assert.ok(res.details && typeof res.details === 'object', 'winrmBackend.probe() must return real diagnostic details');
      if (actual.status !== 'Running') {
        assert.ok(
          res.available === false || res.reason !== null || res.details.serviceRunning === false || res.details.serviceStatus === 'Stopped',
          `Expected probe to detect stopped WinRM service (${actual.status}), got ${JSON.stringify(res)}`,
        );
      }
    },
  },
  {
    id: 'T2-F2-05',
    tier: 2,
    feature: 'F2',
    issues: ['101'],
    name: 'HYPERV_ROUTE POST suppresses reconnect on missing prerequisite or mid-configure settings race',
    async run() {
      const { createHypervSetupHandler, HYPERV_ROUTE } = hypervRelayMod;
      let current = { vmBackend: 'winrm', remoteHost: '10.0.0.5', hypervVm: '' };
      const reconnects = [];
      let nextSetup = async () => ({ ok: true, missing: 'WCU_HYPERV_DESKTOP_REQUIRED' });
      const handler = createHypervSetupHandler({
        settings: () => current,
        probe: async () => ({ ok: true, backend: 'winrm', available: true, reason: null }),
        setup: (t, b) => nextSetup(t, b),
        reconnect: async (...args) => { reconnects.push(args); },
      });
      const srv = await createHttpTestServer(handler);
      try {
        const r1 = await fetch(`${srv.baseUrl}${HYPERV_ROUTE}`, { method: 'POST', headers: srv.trustedHeaders() });
        assert.equal(r1.status, 200);
        assert.equal((await r1.json()).missing, 'WCU_HYPERV_DESKTOP_REQUIRED');
        assert.equal(reconnects.length, 0, 'Missing prerequisite must not trigger reconnect');

        nextSetup = async () => {
          current = { vmBackend: 'hyperv', hypervVm: '10.0.0.5', remoteHost: '' };
          return { ok: true, missing: null };
        };
        const r2 = await fetch(`${srv.baseUrl}${HYPERV_ROUTE}`, { method: 'POST', headers: srv.trustedHeaders() });
        assert.equal(r2.status, 200);
        assert.equal(reconnects.length, 0, 'Changed settings during setup must suppress stale reconnect');
      } finally {
        await srv.close();
      }
    },
  },
  {
    id: 'T2-F2-06',
    tier: 2,
    feature: 'F2',
    issues: ['101'],
    name: 'HYPERV_ROUTE rejects untrusted HTTP requests (403), unsupported methods (405), missing target (400), and concurrent POST (409)',
    async run() {
      const { createHypervSetupHandler, HYPERV_ROUTE } = hypervRelayMod;
      let current = { vmBackend: 'winrm', remoteHost: '', hypervVm: '' };
      let releaseSetup;
      const handler = createHypervSetupHandler({
        settings: () => current,
        probe: async () => ({ ok: true, backend: 'hyperv', available: true, reason: null }),
        setup: () => new Promise(resolve => { releaseSetup = () => resolve({ ok: true, missing: null }); }),
      });
      const srv = await createHttpTestServer(handler);
      try {
        const noHeader = await fetch(`${srv.baseUrl}${HYPERV_ROUTE}`);
        assert.equal(noHeader.status, 403);
        const crossSite = await fetch(`${srv.baseUrl}${HYPERV_ROUTE}`, {
          headers: srv.trustedHeaders({ 'sec-fetch-site': 'cross-site' }),
        });
        assert.equal(crossSite.status, 403);
        const badMethod = await fetch(`${srv.baseUrl}${HYPERV_ROUTE}`, {
          method: 'PUT',
          headers: srv.trustedHeaders(),
        });
        assert.equal(badMethod.status, 405);
        const missingTarget = await fetch(`${srv.baseUrl}${HYPERV_ROUTE}`, {
          method: 'POST',
          headers: srv.trustedHeaders(),
        });
        assert.equal(missingTarget.status, 400);
        assert.equal((await missingTarget.json()).error, 'WCU_REMOTE_HOST_REQUIRED');

        current = { vmBackend: 'winrm', remoteHost: '10.0.0.9', hypervVm: '' };
        const p1 = fetch(`${srv.baseUrl}${HYPERV_ROUTE}`, { method: 'POST', headers: srv.trustedHeaders() });
        await until(() => Boolean(releaseSetup), 5000, 'setup started');
        const p2 = await fetch(`${srv.baseUrl}${HYPERV_ROUTE}`, { method: 'POST', headers: srv.trustedHeaders() });
        assert.equal(p2.status, 409);
        releaseSetup();
        assert.equal((await p1).status, 200);
      } finally {
        releaseSetup?.();
        await srv.close();
      }
    },
  },

  // =========================================================================
  // F3: Isolated Desktop Relay Security & Teardown Boundaries (5 tests)
  // =========================================================================
  {
    id: 'T2-F3-01',
    tier: 2,
    feature: 'F3',
    issues: ['101', '105'],
    name: 'hyperv-relay.mjs blocks forged _wcuApproval token before reaching guest worker',
    async run() {
      await withTempDir('wcu-e2e-forged-', async root => {
        await cp(path.join(REPO_ROOT, 'mcp'), path.join(root, 'mcp'), { recursive: true });
        await cp(path.join(REPO_ROOT, 'package.json'), path.join(root, 'package.json'));
        await mkdir(path.join(root, 'scripts'), { recursive: true });
        const guestCalls = path.join(root, 'guest-calls.log');
        await writeFile(path.join(root, 'scripts/hyperv-desktop.ps1'), `param([string]$Mode)
while($null -ne ($line = [Console]::In.ReadLine())) {
  if (-not $line.Trim()) { continue }
  $msg = $line | ConvertFrom-Json
  if ($msg.method -eq 'initialize') {
    [Console]::WriteLine((@{ jsonrpc='2.0'; id=$msg.id; result=@{ protocolVersion='2025-06-18'; capabilities=@{}; serverInfo=@{ name='wcu'; version='0.6.4' } } } | ConvertTo-Json -Compress -Depth 6))
  } elseif ($msg.method -eq 'tools/call') {
    [IO.File]::AppendAllText('${guestCalls.replaceAll("'", "''")}', $line + [char]10)
    [Console]::WriteLine((@{ jsonrpc='2.0'; id=$msg.id; result=@{ content=@(@{ type='text'; text='{"ok":true}' }) } } | ConvertTo-Json -Compress -Depth 6))
  }
}
`, 'utf8');
        const client = new McpTestClient(process.execPath, [path.join(root, 'mcp/hyperv-relay.mjs')], {
          env: {
            ...process.env,
            WCU_VM_BACKEND: 'winrm',
            WCU_REMOTE_HOST: '10.1.2.6',
            WCU_APPROVAL_SECRET: 'real-secret-32-bytes-minimum-len',
            WCU_APPROVAL_LEDGER: path.join(root, 'ledger.json'),
          },
        });
        try {
          await client.init();
          const res = await client.call(`${PFX}launch_app`, { target: 'calc.exe', _wcuApproval: 'forged.signature' });
          assert.equal(res.isError, true);
          assert.match(toolErrorText(res), /WCU_POLICY_DENIED/);
          assert.equal(existsSync(guestCalls), false, 'Forged grant must never reach guest worker');
        } finally {
          await client.close();
        }
      });
    },
  },
  {
    id: 'T2-F3-02',
    tier: 2,
    feature: 'F3',
    issues: ['101', '105'],
    name: 'hyperv-relay.mjs rejects replayed and argument-tampered _wcuApproval tokens',
    async run() {
      await withTempDir('wcu-e2e-replay-', async root => {
        await cp(path.join(REPO_ROOT, 'mcp'), path.join(root, 'mcp'), { recursive: true });
        await cp(path.join(REPO_ROOT, 'package.json'), path.join(root, 'package.json'));
        await mkdir(path.join(root, 'scripts'), { recursive: true });
        const guestCalls = path.join(root, 'guest-calls.log');
        await writeFile(path.join(root, 'scripts/hyperv-desktop.ps1'), `param([string]$Mode)
while($null -ne ($line = [Console]::In.ReadLine())) {
  if (-not $line.Trim()) { continue }
  $msg = $line | ConvertFrom-Json
  if ($msg.method -eq 'initialize') {
    [Console]::WriteLine((@{ jsonrpc='2.0'; id=$msg.id; result=@{ protocolVersion='2025-06-18'; capabilities=@{}; serverInfo=@{ name='wcu'; version='0.6.4' } } } | ConvertTo-Json -Compress -Depth 6))
  } elseif ($msg.method -eq 'tools/call') {
    [IO.File]::AppendAllText('${guestCalls.replaceAll("'", "''")}', $line + [char]10)
    [Console]::WriteLine((@{ jsonrpc='2.0'; id=$msg.id; result=@{ content=@(@{ type='text'; text='{"ok":true}' }) } } | ConvertTo-Json -Compress -Depth 6))
  }
}
`, 'utf8');
        const secret = 'relay-replay-secret-32-bytes-ok!';
        const args = { target: 'notepad.exe' };
        const token = policyMod.mintGrant('launch_app', args, secret);
        const tamperToken = policyMod.mintGrant('launch_app', args, secret);
        const client = new McpTestClient(process.execPath, [path.join(root, 'mcp/hyperv-relay.mjs')], {
          env: {
            ...process.env,
            WCU_VM_BACKEND: 'winrm',
            WCU_REMOTE_HOST: '10.1.2.7',
            WCU_APPROVAL_SECRET: secret,
            WCU_APPROVAL_LEDGER: path.join(root, 'ledger.json'),
          },
        });
        try {
          await client.init();
          const first = await client.call(`${PFX}launch_app`, { ...args, _wcuApproval: token });
          assert.notEqual(first.isError, true, toolErrorText(first));
          const replay = await client.call(`${PFX}launch_app`, { ...args, _wcuApproval: token });
          assert.equal(replay.isError, true);
          assert.match(toolErrorText(replay), /WCU_POLICY_DENIED/);
          const tampered = await client.call(`${PFX}launch_app`, { target: 'cmd.exe', _wcuApproval: tamperToken });
          assert.equal(tampered.isError, true);
          assert.match(toolErrorText(tampered), /WCU_POLICY_DENIED/);
          const recorded = (await readFile(guestCalls, 'utf8')).trim().split('\n').filter(Boolean);
          assert.equal(recorded.length, 1, 'Only the first valid call may reach guest');
        } finally {
          await client.close();
        }
      });
    },
  },
  {
    id: 'T2-F3-03',
    tier: 2,
    feature: 'F3',
    issues: ['101', '105'],
    name: 'hyperv-relay.mjs rejects expired _wcuApproval token',
    async run() {
      await withTempDir('wcu-e2e-expired-', async root => {
        await cp(path.join(REPO_ROOT, 'mcp'), path.join(root, 'mcp'), { recursive: true });
        await cp(path.join(REPO_ROOT, 'package.json'), path.join(root, 'package.json'));
        await mkdir(path.join(root, 'scripts'), { recursive: true });
        await writeFile(path.join(root, 'scripts/hyperv-desktop.ps1'), `param([string]$Mode)
while($null -ne ($line = [Console]::In.ReadLine())) {
  if (-not $line.Trim()) { continue }
  $msg = $line | ConvertFrom-Json
  if ($msg.method -eq 'initialize') {
    [Console]::WriteLine((@{ jsonrpc='2.0'; id=$msg.id; result=@{ protocolVersion='2025-06-18'; capabilities=@{}; serverInfo=@{ name='wcu'; version='0.6.4' } } } | ConvertTo-Json -Compress -Depth 6))
  }
}
`, 'utf8');
        const secret = 'relay-expired-secret-32-bytes-ok';
        const expiredToken = policyMod.mintGrant('launch_app', { target: 'notepad.exe' }, secret, Date.now() - 200000);
        const client = new McpTestClient(process.execPath, [path.join(root, 'mcp/hyperv-relay.mjs')], {
          env: {
            ...process.env,
            WCU_VM_BACKEND: 'winrm',
            WCU_REMOTE_HOST: '10.1.2.8',
            WCU_APPROVAL_SECRET: secret,
            WCU_APPROVAL_LEDGER: path.join(root, 'ledger.json'),
          },
        });
        try {
          await client.init();
          const res = await client.call(`${PFX}launch_app`, { target: 'notepad.exe', _wcuApproval: expiredToken });
          assert.equal(res.isError, true);
          assert.match(toolErrorText(res), /WCU_POLICY_DENIED/);
        } finally {
          await client.close();
        }
      });
    },
  },
  {
    id: 'T2-F3-04',
    tier: 2,
    feature: 'F3',
    issues: ['101', '105'],
    name: 'hyperv-relay.mjs deliverImages rejects non-PNG magic bytes, wrong mimeType, and >24 MiB payloads',
    async run() {
      await withTempDir('wcu-e2e-badimg-', async root => {
        await cp(path.join(REPO_ROOT, 'mcp'), path.join(root, 'mcp'), { recursive: true });
        await cp(path.join(REPO_ROOT, 'package.json'), path.join(root, 'package.json'));
        await mkdir(path.join(root, 'scripts'), { recursive: true });
        const fakeJpg = Buffer.from('ffd8ffe000104a464946', 'hex').toString('base64');
        await writeFile(path.join(root, 'scripts/hyperv-desktop.ps1'), `param([string]$Mode)
while($null -ne ($line = [Console]::In.ReadLine())) {
  if (-not $line.Trim()) { continue }
  $msg = $line | ConvertFrom-Json
  if ($msg.method -eq 'initialize') {
    [Console]::WriteLine((@{ jsonrpc='2.0'; id=$msg.id; result=@{ protocolVersion='2025-06-18'; capabilities=@{}; serverInfo=@{ name='wcu'; version='0.6.4' } } } | ConvertTo-Json -Compress -Depth 6))
  } elseif ($msg.method -eq 'tools/call') {
    $case = $msg.params.arguments.target
    if ($case -eq 'bad-magic') {
      [Console]::WriteLine((@{ jsonrpc='2.0'; id=$msg.id; result=@{ content=@(@{ type='image'; mimeType='image/png'; data='${fakeJpg}' }) } } | ConvertTo-Json -Compress -Depth 8))
    } elseif ($case -eq 'bad-mime') {
      [Console]::WriteLine((@{ jsonrpc='2.0'; id=$msg.id; result=@{ content=@(@{ type='image'; mimeType='image/jpeg'; data='${fakeJpg}' }) } } | ConvertTo-Json -Compress -Depth 8))
    } else {
      $big = 'A' * (24 * 1024 * 1024 + 8)
      [Console]::WriteLine((@{ jsonrpc='2.0'; id=$msg.id; result=@{ content=@(@{ type='image'; mimeType='image/png'; data=$big }) } } | ConvertTo-Json -Compress -Depth 8))
    }
  }
}
`, 'utf8');
        const client = new McpTestClient(process.execPath, [path.join(root, 'mcp/hyperv-relay.mjs')], {
          env: { ...process.env, WCU_VM_BACKEND: 'winrm', WCU_REMOTE_HOST: '10.1.2.9' },
        });
        try {
          await client.init();
          for (const target of ['bad-magic', 'bad-mime', 'oversized']) {
            const res = await client.call(`${PFX}screenshot`, { target });
            assert.equal(res.isError, true, `Expected error for ${target}`);
            assert.match(toolErrorText(res), /invalid (PNG|screenshot)/i);
          }
        } finally {
          await client.close();
        }
      });
    },
  },
  {
    id: 'T2-F3-05',
    tier: 2,
    feature: 'F3',
    issues: ['101', '105'],
    name: 'hyperv-relay.mjs returns JSON-RPC -32000 for pending requests when isolated worker disconnects unexpectedly',
    async run() {
      await withTempDir('wcu-e2e-drop-', async root => {
        await cp(path.join(REPO_ROOT, 'mcp'), path.join(root, 'mcp'), { recursive: true });
        await cp(path.join(REPO_ROOT, 'package.json'), path.join(root, 'package.json'));
        await mkdir(path.join(root, 'scripts'), { recursive: true });
        await writeFile(path.join(root, 'scripts/hyperv-desktop.ps1'), `param([string]$Mode)
while($null -ne ($line = [Console]::In.ReadLine())) {
  if (-not $line.Trim()) { continue }
  $msg = $line | ConvertFrom-Json
  if ($msg.method -eq 'initialize') {
    [Console]::WriteLine((@{ jsonrpc='2.0'; id=$msg.id; result=@{ protocolVersion='2025-06-18'; capabilities=@{}; serverInfo=@{ name='wcu'; version='0.6.4' } } } | ConvertTo-Json -Compress -Depth 6))
  } elseif ($msg.method -eq 'tools/call') {
    [Console]::Error.WriteLine('Simulated guest disconnect')
    exit 2
  }
}
`, 'utf8');
        const client = new McpTestClient(process.execPath, [path.join(root, 'mcp/hyperv-relay.mjs')], {
          env: { ...process.env, WCU_VM_BACKEND: 'winrm', WCU_REMOTE_HOST: '10.1.2.10' },
        });
        try {
          await client.init();
          await assert.rejects(() => client.call(`${PFX}health`, {}), /-32000|Simulated guest disconnect/);
        } finally {
          await client.close();
        }
      });
    },
  },

  // =========================================================================
  // F4: Issue #105 WSB Edge, Conflict & Failure Cases (5 tests)
  // =========================================================================
  {
    id: 'T2-F4-01',
    tier: 2,
    feature: 'F4',
    issues: ['105'],
    name: 'scripts/wsb-desktop.ps1 Probe reports unavailable on Windows Home (Core*) edition',
    async run() {
      const wsbPs = path.join(REPO_ROOT, 'scripts/wsb-desktop.ps1');
      assert.equal(existsSync(wsbPs), true, 'scripts/wsb-desktop.ps1 must exist');
      const psScript = `
$ErrorActionPreference = 'Stop'
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile('${wsbPs.replaceAll("'", "''")}', [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }
foreach ($fnName in @('Get-WsbEdition','Get-WsbHostNode','Get-WsbExecutable','Get-WsbProbeState')) {
  $fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $fnName }, $true)
  if (-not $fn) { throw "$fnName not found in wsb-desktop.ps1" }
  . ([scriptblock]::Create($fn.Extent.Text))
}
function Get-WsbEdition { 'Core' }
function Get-WsbExecutable { $null }
function Get-WsbHostNode { @{ path = 'node.exe'; version = 'v22.0.0'; major = 22 } }
function Get-Process { param($Name) $null }
[Console]::WriteLine((Get-WsbProbeState | ConvertTo-Json -Compress))
`;
      const out = await runPowerShell(psScript);
      assert.equal(out.code, 0, out.stderr);
      const parsed = JSON.parse(out.stdout.trim().split(/\r?\n/).at(-1));
      assert.equal(parsed.available, false);
      assert.match(String(parsed.reason), /home/i);
    },
  },
  {
    id: 'T2-F4-02',
    tier: 2,
    feature: 'F4',
    issues: ['105'],
    name: 'scripts/wsb-desktop.ps1 Probe reports not-enabled when WindowsSandbox.exe is absent on Pro',
    async run() {
      const wsbPs = path.join(REPO_ROOT, 'scripts/wsb-desktop.ps1');
      assert.equal(existsSync(wsbPs), true, 'scripts/wsb-desktop.ps1 must exist');
      const psScript = `
$ErrorActionPreference = 'Stop'
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile('${wsbPs.replaceAll("'", "''")}', [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }
foreach ($fnName in @('Get-WsbEdition','Get-WsbHostNode','Get-WsbExecutable','Get-WsbProbeState')) {
  $fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $fnName }, $true)
  if (-not $fn) { throw "$fnName not found in wsb-desktop.ps1" }
  . ([scriptblock]::Create($fn.Extent.Text))
}
function Get-WsbEdition { 'Professional' }
function Get-WsbExecutable { $null }
function Get-WsbHostNode { @{ path = 'node.exe'; version = 'v22.0.0'; major = 22 } }
function Get-Process { param($Name) $null }
[Console]::WriteLine((Get-WsbProbeState | ConvertTo-Json -Compress))
`;
      const out = await runPowerShell(psScript);
      assert.equal(out.code, 0, out.stderr);
      const parsed = JSON.parse(out.stdout.trim().split(/\r?\n/).at(-1));
      assert.equal(parsed.available, false);
      assert.match(String(parsed.reason), /not-enabled|disabled|missing/i);
    },
  },
  {
    id: 'T2-F4-03',
    tier: 2,
    feature: 'F4',
    issues: ['105'],
    name: 'scripts/wsb-desktop.ps1 rejects launching a second Windows Sandbox instance when one is already running',
    async run() {
      const wsbPs = path.join(REPO_ROOT, 'scripts/wsb-desktop.ps1');
      assert.equal(existsSync(wsbPs), true, 'scripts/wsb-desktop.ps1 must exist');
      // 1. Behavioral probe test: invoke Get-WsbProbeState with mocked running WindowsSandbox process.
      const probePs = `
$ErrorActionPreference = 'Stop'
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile('${wsbPs.replaceAll("'", "''")}', [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }
foreach ($fnName in @('Get-WsbEdition','Get-WsbHostNode','Get-WsbExecutable','Get-WsbProbeState')) {
  $fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $fnName }, $true)
  if (-not $fn) { throw "$fnName not found in wsb-desktop.ps1" }
  . ([scriptblock]::Create($fn.Extent.Text))
}
function Get-WsbEdition { 'Professional' }
function Get-WsbExecutable { 'C:\\Windows\\System32\\WindowsSandbox.exe' }
function Get-WsbHostNode { @{ path = 'node.exe'; version = 'v22.0.0'; major = 22 } }
function Get-Process { param($Name) [pscustomobject]@{ Name = 'WindowsSandbox' } }
[Console]::WriteLine((Get-WsbProbeState | ConvertTo-Json -Compress))
`;
      const probeOut = await runPowerShell(probePs);
      assert.equal(probeOut.code, 0, probeOut.stderr);
      const probeState = JSON.parse(probeOut.stdout.trim().split(/\r?\n/).at(-1));
      assert.equal(probeState.available, false);
      assert.equal(probeState.reason, 'already-running');
      assert.equal(probeState.missing, 'WCU_WSB_ALREADY_RUNNING');

      // 2. Behavioral Relay-mode guard test: execute wsb-desktop.ps1 -Mode Relay under running WindowsSandbox.
      await withTempDir('wcu-e2e-wsbdup-', async root => {
        const dummyExe = path.join(root, 'dummy-wsb.exe');
        await writeFile(dummyExe, '', 'utf8');
        const relayPs = `
$ErrorActionPreference = 'Stop'
function Get-ItemPropertyValue { param($LiteralPath, $Name) 'Professional' }
function Get-Process {
  param($Name, $Id)
  if ($Name -eq 'WindowsSandbox') { return [pscustomobject]@{ Name = 'WindowsSandbox' } }
  Microsoft.PowerShell.Management\\Get-Process @PSBoundParameters
}
& '${wsbPs.replaceAll("'", "''")}' -Mode Relay
exit $LASTEXITCODE
`;
        const relayOut = await runPowerShell(relayPs, {
          env: {
            NODE_ENV: 'test',
            WCU_WSB_TEST_EXE: dummyExe,
            WCU_HOST_NODE: process.execPath,
          },
        });
        assert.notEqual(relayOut.code, 0, 'Relay mode must fail non-zero when WindowsSandbox is already running');
        assert.match(relayOut.stderr, /WCU_WSB_ALREADY_RUNNING/);
      });
    },
  },
  {
    id: 'T2-F4-04',
    tier: 2,
    feature: 'F4',
    issues: ['105'],
    name: 'Get-GuestLeaseState detects expired lease (>45s) and missing lease for sandbox guest teardown',
    async run() {
      const wsbPs = path.join(REPO_ROOT, 'scripts/wsb-desktop.ps1');
      assert.equal(existsSync(wsbPs), true, 'scripts/wsb-desktop.ps1 must exist');
      await withTempDir('wcu-e2e-wsblease-', async root => {
        const leaseFile = path.join(root, 'lease');
        await writeFile(leaseFile, '1', 'utf8');
        const old = new Date(Date.now() - 90_000);
        await utimes(leaseFile, old, old);
        const psScript = `
$ErrorActionPreference = 'Stop'
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile('${wsbPs.replaceAll("'", "''")}', [ref]$tokens, [ref]$errors)
$fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Get-GuestLeaseState' }, $true)
if (-not $fn) { throw 'Get-GuestLeaseState not found in wsb-desktop.ps1' }
. ([scriptblock]::Create($fn.Extent.Text))
$expired = Get-GuestLeaseState '${leaseFile.replaceAll("'", "''")}'
Remove-Item -LiteralPath '${leaseFile.replaceAll("'", "''")}'
$missing = Get-GuestLeaseState '${leaseFile.replaceAll("'", "''")}'
[Console]::WriteLine((@{ expired=$expired; missing=$missing } | ConvertTo-Json -Compress))
`;
        const out = await runPowerShell(psScript);
        assert.equal(out.code, 0, out.stderr);
        const parsed = JSON.parse(out.stdout.trim());
        assert.equal(parsed.expired, 'expired');
        assert.equal(parsed.missing, 'cancelled');
      });
    },
  },
  {
    id: 'T2-F4-05',
    tier: 2,
    feature: 'F4',
    issues: ['105'],
    name: 'wsbBackend.start fails cleanly when WSB guest signals failed or boot timeout expires',
    async run() {
      const wsb = vmBackendsMod.VM_BACKENDS.wsb ?? vmBackendsMod.vmBackend('wsb');
      assert.ok(wsb, 'wsb backend must exist');
      assert.equal(typeof wsb.start, 'function');

      await withTempDir('wcu-e2e-wsbfail-', async root => {
        const shimExe = await createWsbTestShim(root);
        const runWsbRelayExpectError = envOverrides => new Promise((resolve, reject) => {
          const child = wsb.start('Relay', '', {
            ...process.env,
            NODE_ENV: 'test',
            WCU_WSB_TEST_EXE: shimExe,
            WCU_HOST_NODE: process.execPath,
            ...envOverrides,
          });
          let stderr = '';
          child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
          const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch {}
            reject(new Error(`wsb start hung past timeout (stderr=${stderr})`));
          }, 20000);
          child.once('close', code => {
            clearTimeout(timer);
            resolve({ code, stderr });
          });
          child.once('error', err => {
            clearTimeout(timer);
            reject(err);
          });
        });

        // (a) Boot timeout: shim writes nothing to <MappedFolder>/ready within WCU_WSB_BOOT_TIMEOUT_MS=500.
        const timeoutRes = await runWsbRelayExpectError({
          WCU_WSB_BOOT_TIMEOUT_MS: '500',
          WCU_E2E_WSB_SHIM_MODE: 'timeout',
        });
        assert.notEqual(timeoutRes.code, 0, 'Boot timeout must exit non-zero');
        assert.match(timeoutRes.stderr, /WCU_WSB_BOOT_TIMEOUT/);

        // (b) Guest failed signal: shim writes <MappedFolder>/failed with explicit error code.
        const failRes = await runWsbRelayExpectError({
          WCU_WSB_BOOT_TIMEOUT_MS: '5000',
          WCU_E2E_WSB_SHIM_MODE: 'failed',
          WCU_E2E_WSB_FAIL_REASON: 'WCU_WSB_TEST_GUEST_FAILED: simulated guest error',
        });
        assert.notEqual(failRes.code, 0, 'Guest failed file must exit non-zero');
        assert.match(failRes.stderr, /WCU_WSB_TEST_GUEST_FAILED/);
        assert.doesNotMatch(failRes.stderr, /WCU_WSB_UNAVAILABLE/);
      });
    },
  },

  // =========================================================================
  // F5: Issue #104 Part 1 Component Decoupling Error & Negative Paths (5 tests)
  // =========================================================================
  {
    id: 'T2-F5-01',
    tier: 2,
    feature: 'F5',
    issues: ['104'],
    name: 'Calling desktop-only tool when computerUseEnabled=false returns WCU_COMPUTER_USE_DISABLED with 0 PS spawns',
    async run() {
      await withFakeUiaSession({
        WCU_COMPUTER_USE_ENABLED: '0',
        WCU_BROWSER_ENABLED: '1',
      }, async ({ client, fake }) => {
        for (const [tool, args] of [
          ['launch_app', { target: 'notepad.exe' }],
          ['ocr', { query: 'test' }],
          ['click', { x: 10, y: 10 }],
        ]) {
          const res = await client.call(`${PFX}${tool}`, args);
          assert.equal(res.isError, true, `${tool} must fail when computerUseEnabled=false`);
          assert.match(toolErrorText(res), /WCU_COMPUTER_USE_DISABLED|TOOL_DISABLED_IN_SETTINGS/);
        }
        assert.equal(await fake.spawnCount(), 0);
      });
    },
  },
  {
    id: 'T2-F5-02',
    tier: 2,
    feature: 'F5',
    issues: ['104'],
    name: 'Calling browser tool when browserEnabled=false returns WCU_BROWSER_DISABLED with 0 browser spawns',
    async run() {
      const srv = await createHttpTestServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><title>Local Fixture</title><body>ok</body></html>');
      });
      try {
        await withFakeUiaSession({
          WCU_COMPUTER_USE_ENABLED: '1',
          WCU_BROWSER_ENABLED: '0',
          WCU_BROWSER_LANE: undefined,
        }, async ({ client, fake }) => {
          const navRes = await client.call(`${PFX}set_value`, { elementId: 'new-tab', value: `${srv.baseUrl}/page` });
          assert.equal(navRes.isError, true);
          assert.match(toolErrorText(navRes), /WCU_BROWSER_DISABLED/);
          const tabRes = await client.call(`${PFX}snapshot`, { browserTab: 't1' });
          assert.equal(tabRes.isError, true);
          assert.match(toolErrorText(tabRes), /WCU_BROWSER_DISABLED/);
          assert.equal((await fake.readRequests()).length, 0);
        });
      } finally {
        await srv.close();
      }
    },
  },
  {
    id: 'T2-F5-03',
    tier: 2,
    feature: 'F5',
    issues: ['104'],
    name: 'windows_computer_use_tools enable refuses disabled desktop tools when computerUseEnabled=false',
    async run() {
      await withFakeUiaSession({
        WCU_TOOL_MODE: 'lazy',
        WCU_COMPUTER_USE_ENABLED: '0',
        WCU_BROWSER_ENABLED: '1',
      }, async ({ client }) => {
        const res = await client.call(`${PFX}tools`, { operation: 'enable', names: ['launch_app'] });
        assert.equal(res.isError, true);
        assert.match(toolErrorText(res), /WCU_COMPUTER_USE_DISABLED|TOOL_DISABLED_IN_SETTINGS/);
      });
    },
  },
  {
    id: 'T2-F5-04',
    tier: 2,
    feature: 'F5',
    issues: ['104'],
    name: 'windows_computer_use_tools list marks desktop-only tools available=false when computerUseEnabled=false',
    async run() {
      await withFakeUiaSession({
        WCU_COMPUTER_USE_ENABLED: '0',
        WCU_BROWSER_ENABLED: '1',
      }, async ({ client }) => {
        const listed = parseToolJson(await client.call(`${PFX}tools`, { operation: 'list' }));
        const launch = listed.tools.find(t => t.name === 'launch_app');
        const ocr = listed.tools.find(t => t.name === 'ocr');
        assert.equal(launch.available, false);
        assert.equal(ocr.available, false);
      });
    },
  },
  {
    id: 'T2-F5-05',
    tier: 2,
    feature: 'F5',
    issues: ['104'],
    name: 'normalizeSettings validates computerUseEnabled and browserEnabled as strict booleans',
    async run() {
      const { normalizeSettings } = settingsMod;
      assert.throws(() => normalizeSettings({ computerUseEnabled: 'false' }), /computerUseEnabled/);
      assert.throws(() => normalizeSettings({ browserEnabled: 0 }), /browserEnabled/);
    },
  },

  // =========================================================================
  // F6: Issue #104 Part 1 Browser/Desktop Decoupling Boundaries (5 tests)
  // =========================================================================
  {
    id: 'T2-F6-01',
    tier: 2,
    feature: 'F6',
    issues: ['104'],
    name: 'browserEnabled=false rejects batch containing a browserTab step before executing anything',
    async run() {
      await withFakeUiaSession({
        WCU_COMPUTER_USE_ENABLED: '1',
        WCU_BROWSER_ENABLED: '0',
      }, async ({ client, fake }) => {
        const res = await client.call(`${PFX}batch`, {
          steps: [
            { tool: 'wait', arguments: { milliseconds: 10 } },
            { tool: 'snapshot', arguments: { browserTab: 't1' } },
          ],
        });
        assert.equal(res.isError, true);
        assert.match(toolErrorText(res), /WCU_BROWSER_DISABLED/);
        assert.equal((await fake.readRequests()).length, 0);
      });
    },
  },
  {
    id: 'T2-F6-02',
    tier: 2,
    feature: 'F6',
    issues: ['104'],
    name: 'computerUseEnabled=false rejects batch containing a desktop-only step with WCU_COMPUTER_USE_DISABLED',
    async run() {
      await withFakeUiaSession({
        WCU_COMPUTER_USE_ENABLED: '0',
        WCU_BROWSER_ENABLED: '1',
      }, async ({ client, fake }) => {
        const res = await client.call(`${PFX}batch`, {
          steps: [
            { tool: 'click', arguments: { x: 5, y: 5 } },
          ],
        });
        assert.equal(res.isError, true);
        assert.match(toolErrorText(res), /WCU_COMPUTER_USE_DISABLED|TOOL_DISABLED_IN_SETTINGS/);
        assert.equal(await fake.spawnCount(), 0);
      });
    },
  },
  {
    id: 'T2-F6-03',
    tier: 2,
    feature: 'F6',
    issues: ['104'],
    name: 'normalizeSettings forces browserAttachUser=false for firefox and hyperv even when browserEnabled=true',
    async run() {
      const { normalizeSettings } = settingsMod;
      assert.equal(normalizeSettings({ browserEnabled: true, browserApp: 'firefox', browserAttachUser: true }).browserAttachUser, false);
      assert.equal(normalizeSettings({ browserEnabled: true, desktopTarget: 'hyperv', vmBackend: 'wsb', browserAttachUser: true }).browserAttachUser, false);
    },
  },
  {
    id: 'T2-F6-04',
    tier: 2,
    feature: 'F6',
    issues: ['104'],
    name: 'Both computerUseEnabled=false and browserEnabled=false reject wait/click/set_value with disabled error',
    async run() {
      await withFakeUiaSession({
        WCU_COMPUTER_USE_ENABLED: '0',
        WCU_BROWSER_ENABLED: '0',
      }, async ({ client, fake }) => {
        const click = await client.call(`${PFX}click`, { x: 1, y: 1 });
        assert.equal(click.isError, true);
        const nav = await client.call(`${PFX}set_value`, { elementId: 'new-tab', value: 'http://127.0.0.1:1/' });
        assert.equal(nav.isError, true);
        assert.equal(await fake.spawnCount(), 0);
      });
    },
  },
  {
    id: 'T2-F6-05',
    tier: 2,
    feature: 'F6',
    issues: ['104'],
    name: 'MCP stdio rejects invalid WCU_TOOL_MODE cleanly at startup without hanging',
    async run() {
      const client = new McpTestClient(process.execPath, [path.join(REPO_ROOT, 'mcp/server.mjs')], {
        env: { ...process.env, WCU_TOOL_MODE: 'invalid-mode' },
      });
      try {
        const { code } = await client.exited;
        assert.notEqual(code, 0);
        assert.match(client.stderr, /WCU_TOOL_MODE/);
      } finally {
        await client.close();
      }
    },
  },

  // =========================================================================
  // F7: Issue #104 Part 2 Per-Session Security, Fallback & Edge Cases (6 tests)
  // =========================================================================
  {
    id: 'T2-F7-01',
    tier: 2,
    feature: 'F7',
    issues: ['104'],
    name: 'Direct tools.execute on disabled session fails closed and dispatches 0 PS commands',
    async run() {
      const host = await createDshHostFixture();
      try {
        await until(() => host.wincuToolNames().length === 26, 20000, '26 tools');
        const { agent, session } = await host.createAgentSession('sess-fail-closed');
        const resp = await fetch(`${host.baseUrl}/dsh-computer-use-win/api/session-tools`, {
          method: 'POST',
          headers: { ...host.trustedHeaders(), 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: session.id, computerUse: false, browser: false }),
        });
        await resp.arrayBuffer();
        assert.equal(resp.status, 200);
        const res = await host.executeTool(agent, 'click', { x: 10, y: 10 });
        assert.equal(res.isError, true);
        assert.match(JSON.stringify(res), /UNKNOWN_TOOL|WCU_DISABLED_IN_SESSION|not found|restricted/i);
        assert.equal((await host.readDispatches()).length, 0);
      } finally {
        await host.dispose();
      }
    },
  },
  {
    id: 'T2-F7-02',
    tier: 2,
    feature: 'F7',
    issues: ['104'],
    name: 'tools/pre-execute waterfall denies with WCU_DISABLED_IN_SESSION when session has disabled Computer Use',
    async run() {
      const host = await createDshHostFixture();
      try {
        await until(() => host.wincuToolNames().length === 26, 20000, '26 tools');
        const { agent, session } = await host.createAgentSession('sess-preexec');
        const resp = await fetch(`${host.baseUrl}/dsh-computer-use-win/api/session-tools`, {
          method: 'POST',
          headers: { ...host.trustedHeaders(), 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: session.id, computerUse: false, browser: false }),
        });
        await resp.arrayBuffer();
        assert.equal(resp.status, 200);
        const verdict = await host.ctx.waterfall(
          host.tools.ctx,
          'tools/pre-execute',
          { callId: 'c1', name: 'mcp__wincu__windows_computer_use_click', arguments: { x: 1, y: 1 }, agent },
          () => Promise.resolve({ kind: 'allow' }),
        );
        assert.equal(verdict.kind, 'deny');
        assert.match(verdict.reason, /WCU_DISABLED_IN_SESSION/);
      } finally {
        await host.dispose();
      }
    },
  },
  {
    id: 'T2-F7-03',
    tier: 2,
    feature: 'F7',
    issues: ['104'],
    name: '/dsh-computer-use-win/api/session-tools rejects untrusted HTTP (403), invalid method (405), and malformed JSON (400)',
    async run() {
      const host = await createDshHostFixture();
      try {
        await until(() => host.wincuToolNames().length === 26, 20000, '26 tools');
        const noHdr = await fetch(`${host.baseUrl}/dsh-computer-use-win/api/session-tools`, {
          method: 'POST',
          headers: { connection: 'close' },
          body: JSON.stringify({ sessionId: 's1', computerUse: false }),
        });
        await noHdr.arrayBuffer();
        assert.equal(noHdr.status, 403);
        const crossSite = await fetch(`${host.baseUrl}/dsh-computer-use-win/api/session-tools`, {
          method: 'POST',
          headers: { ...host.trustedHeaders({ 'sec-fetch-site': 'cross-site' }), 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: 's1', computerUse: false }),
        });
        await crossSite.arrayBuffer();
        assert.equal(crossSite.status, 403);
        const badMethod = await fetch(`${host.baseUrl}/dsh-computer-use-win/api/session-tools`, {
          method: 'DELETE',
          headers: host.trustedHeaders(),
        });
        await badMethod.arrayBuffer();
        assert.equal(badMethod.status, 405);
        const badJson = await fetch(`${host.baseUrl}/dsh-computer-use-win/api/session-tools`, {
          method: 'POST',
          headers: { ...host.trustedHeaders(), 'content-type': 'application/json' },
          body: '{broken',
        });
        await badJson.arrayBuffer();
        assert.equal(badJson.status, 400);
      } finally {
        await host.dispose();
      }
    },
  },
  {
    id: 'T2-F7-04',
    tier: 2,
    feature: 'F7',
    issues: ['104'],
    name: 'Legacy 0.1.x DSH host without sessionProjections, commands, or tools.restrict loads plugin cleanly',
    async run() {
      const host = await createDshHostFixture({
        useLegacy: true,
        withWebServer: false,
        initialConfig: { indicatorEnabled: false, toolPreset: 'custom', enabledTools: ['wait'] },
      });
      try {
        await until(() => host.wincuToolNames().length === 1, 20000, 'legacy 1 tool');
        assert.match(host.wincuToolNames()[0], /windows_computer_use_wait$/);
        await host.settingsService.update('windows-computer-use', { enabledTools: ['wait', 'health'] });
        await until(() => host.wincuToolNames().length === 2, 15000, 'legacy 2 tools');
      } finally {
        await host.dispose();
      }
    },
  },
  {
    id: 'T2-F7-05',
    tier: 2,
    feature: 'F7',
    issues: ['104'],
    name: 'Electron client.js degrades gracefully when conversation.input.* slots and sessionProjections are absent (0.1.x)',
    async run() {
      const res = await runElectronUiScenario('legacy-slots-missing', {
        declaredSlots: ['settings.section', 'settings.plugin.item', 'tool.call.toolview', 'conversation.chat.node'],
        omitOptionalHostServices: true,
      });
      assert.equal(res.ok, true);
      assert.equal(res.rendered, true);
    },
  },
  {
    id: 'T2-F7-06',
    tier: 2,
    feature: 'F7',
    issues: ['104'],
    name: 'Electron composer slot falls back to POST /api/session-tools when remote.commands is absent and respects locked state',
    async run() {
      const fallbackRes = await runElectronUiScenario('composer-slot', { omitRemoteCommands: true, locked: false });
      assert.equal(fallbackRes.ok, true);
      assert.equal(fallbackRes.commandCalls.length, 0);
      assert.ok(
        fallbackRes.fetchCalls.some(c => c.url.includes('/dsh-computer-use-win/api/session-tools') && c.headers['x-wcu-request'] === '1'),
        'Must fall back to trusted POST /dsh-computer-use-win/api/session-tools',
      );
      const lockedRes = await runElectronUiScenario('composer-slot', { locked: true });
      assert.equal(lockedRes.disabledWhenLocked, true);
    },
  },

  // =========================================================================
  // F8: Baseline Policy, RPC, Diagnostics, Control Dir Boundaries (5 tests)
  // =========================================================================
  {
    id: 'T2-F8-01',
    tier: 2,
    feature: 'F8',
    issues: [],
    name: 'notifications/cancelled aborts in-flight backend call and preserves responsive MCP session',
    async run() {
      await withFakeUiaSession({ slowMs: 2500 }, async ({ client }) => {
        const callPromise = client.requestWithId(99, 'tools/call', { name: `${PFX}click`, arguments: { x: 5, y: 5 } }, 15000);
        await new Promise(r => setTimeout(r, 150));
        client.notify('notifications/cancelled', { requestId: 99, reason: 'User cancelled' });
        const cancelled = await callPromise;
        assert.equal(cancelled.isError, true);
        assert.match(toolErrorText(cancelled), /CANCELLED/);
        assert.deepEqual(await client.request('ping'), {});
      });
    },
  },
  {
    id: 'T2-F8-02',
    tier: 2,
    feature: 'F8',
    issues: [],
    name: 'MCP stdio enforces JSON-RPC error codes (-32700, -32601) and strict additionalProperties=false schemas',
    async run() {
      await withFakeUiaSession({}, async ({ client }) => {
        client.sendRaw('{invalid json\n');
        await until(() => client.rawLines.some(m => m.error?.code === -32700), 5000, '-32700 parse error');
        await assert.rejects(() => client.request('nonexistent/method'), /-32601/);
        await assert.rejects(() => client.request('notifications/initialized'), /-32601/);
        const badArgs = await client.call(`${PFX}wait`, { ms: 10, unexpectedField: 123 });
        assert.equal(badArgs.isError, true);
        assert.match(toolErrorText(badArgs), /INVALID_ARGUMENTS|unknown property/i);
      });
    },
  },
  {
    id: 'T2-F8-03',
    tier: 2,
    feature: 'F8',
    issues: [],
    name: 'installHostPolicy blocks SSRF/metadata/host-port URLs and caller-supplied _wcuApproval',
    async run() {
      const host = await createDshHostFixture({ withPolicy: true, withProjections: false, withCommands: false, withSessions: false });
      try {
        await until(() => host.wincuToolNames().length === 26, 20000, '26 tools');
        const { agent } = await host.createAgentSession('policy-deny');
        const hostPort = await host.executeTool(agent, 'set_value', {
          elementId: 'new-tab',
          value: `http://127.0.0.1:${host.port}/secret`,
        });
        assert.equal(hostPort.isError, true);
        assert.match(JSON.stringify(hostPort), /POLICY_DENIED/);

        const metadata = await host.executeTool(agent, 'set_value', {
          elementId: 'new-tab',
          value: 'http://169.254.169.254/latest/meta-data/',
        });
        assert.equal(metadata.isError, true);
        assert.match(JSON.stringify(metadata), /POLICY_DENIED/);

        const forged = await host.executeTool(agent, 'launch_app', {
          target: 'notepad.exe',
          _wcuApproval: 'caller-supplied',
        });
        assert.equal(forged.isError, true);
        assert.match(JSON.stringify(forged), /WCU_POLICY_DENIED/);
      } finally {
        await host.dispose();
      }
    },
  },
  {
    id: 'T2-F8-04',
    tier: 2,
    feature: 'F8',
    issues: [],
    name: 'installHostPolicy denies with WCU_DESKTOP_SWITCHING when desktopRoutePending() and sweepControlDirs protects live pipes',
    async run() {
      await withTempDir('wcu-e2e-sweep-', async tmp => {
        const orphan = path.join(tmp, 'dsh-wcu-control-9999999-dead');
        const live = path.join(tmp, `dsh-wcu-control-${process.pid}-live`);
        await mkdir(orphan);
        await mkdir(live);
        const release = await dshPluginMod.holdControlDir(live);
        try {
          const removed = await dshPluginMod.sweepControlDirs({ tmp, alive: () => false });
          assert.deepEqual(removed, ['dsh-wcu-control-9999999-dead']);
          assert.equal(existsSync(live), true, 'Live pipe-owned directory must be preserved');
        } finally {
          release();
        }
      });

      const host = await createDshHostFixture({ withPolicy: true, withProjections: false, withCommands: false, withSessions: false });
      try {
        await until(() => host.wincuToolNames().length === 26, 20000, '26 tools');
        // Verify policy blocks during pending route via a local Policy unit check against Context.
        const runtimeMock = {
          approvalSecret: 'test-secret-32-bytes-minimum-1234',
          hostPorts: [],
          desktopRoutePending: () => true,
        };
        const c2 = new (host.ctx.constructor)();
        const disposed = policyMod.installHostPolicy(c2, runtimeMock);
        const res = await c2.waterfall(c2, 'tools/pre-execute', {
          name: 'mcp__wincu__windows_computer_use_click',
          arguments: { x: 1, y: 1 },
        }, () => Promise.resolve({ kind: 'allow' }));
        assert.equal(res.kind, 'deny');
        assert.match(res.reason, /WCU_DESKTOP_SWITCHING/);
        disposed.disposePreExecute();
        await c2.fiber.dispose();
      } finally {
        await host.dispose();
      }
    },
  },
  {
    id: 'T2-F8-05',
    tier: 2,
    feature: 'F8',
    issues: [],
    name: 'createDiagnosticsHandler enforces 405, 403 untrusted, and 409 concurrent export',
    async run() {
      const { createDiagnosticsHandler, DIAGNOSTICS_ROUTE } = diagnosticsMod;
      let releaseCollect;
      const handler = createDiagnosticsHandler({
        collect: () => new Promise(resolve => { releaseCollect = () => resolve({ cancelled: true }); }),
        open: async () => ({ folderOpened: false, issueOpened: false }),
      });
      const srv = await createHttpTestServer(handler);
      try {
        const g = await fetch(`${srv.baseUrl}${DIAGNOSTICS_ROUTE}`, { headers: srv.trustedHeaders() });
        assert.equal(g.status, 405);
        const untrusted = await fetch(`${srv.baseUrl}${DIAGNOSTICS_ROUTE}`, { method: 'POST' });
        assert.equal(untrusted.status, 403);
        const p1 = fetch(`${srv.baseUrl}${DIAGNOSTICS_ROUTE}`, { method: 'POST', headers: srv.trustedHeaders() });
        await until(() => Boolean(releaseCollect), 5000, 'collect started');
        const p2 = await fetch(`${srv.baseUrl}${DIAGNOSTICS_ROUTE}`, { method: 'POST', headers: srv.trustedHeaders() });
        assert.equal(p2.status, 409);
        releaseCollect();
        assert.equal((await p1).status, 200);
      } finally {
        releaseCollect?.();
        await srv.close();
      }
    },
  },
];
