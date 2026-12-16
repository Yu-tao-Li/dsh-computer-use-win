// Real MCP stdio end-to-end verification for `desktop_workflow` and `mixed_workflow`
// through the actual `windows_computer_use_batch` (`testCase.operation = 'run'`) entrypoint
// with ZERO custom test adapters:
// 1. Real WinForms non-sensitive editor + real `server.mjs` UIA target resolution (`desktop_workflow`)
// 2. Write-step drift on real `desktop_workflow` fails closed pre-dispatch (`WORKFLOW_MANUAL_BARRIER`)
// 3. Real `mixed_workflow` (live local HTTP page + live WinForms window in one `batch` `testCase.run` call)
// 4. Unconfirmed write (`verified: false` / `verification: 'unconfirmed'` / `v7.outcome: 'unconfirmed'`)
//    halts subsequent dependent steps and preserves `WORKFLOW_STEP_UNCONFIRMED`
// 5. Ordinary `browser_workflow` still rejects mixed `browserTab` + `nativeWindowHandle` targets

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

import {
  computeWorkflowContentDigest,
  executeDesktopWorkflow,
  executeMixedWorkflow,
  extractDesktopCandidatesFromTree,
  resolvePrimaryDesktopCandidate,
  saveCase,
} from '../mcp/test-cases.mjs';
import { buildSelectorBundle, buildUiaSelectorBundle } from '../mcp/selector-bundle.mjs';
import { createValuesRef } from '../mcp/workflow-refs.mjs';
import { McpTestClient } from './mcp-test-client.mjs';
import { psDotSourceCoreReferences } from './netfx-helpers.mjs';

const WINFORMS_SCRIPT = String.raw`
param([Parameter(Mandatory=$true)][string]$Title, [Parameter(Mandatory=$true)][string]$ReadyFile)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
__WCU_CORE_REFS__
Add-Type -ReferencedAssemblies (Get-HelperReferences) -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;
public class WfNoActivateForm : Form {
  private const int WS_EX_NOACTIVATE = 0x08000000;
  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams {
    get {
      CreateParams cp = base.CreateParams;
      cp.ExStyle |= WS_EX_NOACTIVATE;
      return cp;
    }
  }
}
public static class WfNoActivate {
  public const int SW_SHOWNOACTIVATE = 4;
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
}
"@

$form = New-Object WfNoActivateForm
$form.Text = $Title
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.Location = New-Object System.Drawing.Point(120, 120)
$form.Size = New-Object System.Drawing.Size(440, 220)
$form.ShowInTaskbar = $false
$form.TopMost = $false

$lbl = New-Object System.Windows.Forms.Label
$lbl.Name = 'note-status-lbl'
$lbl.Text = 'IDLE'
$lbl.Location = New-Object System.Drawing.Point(16, 16)
$lbl.Size = New-Object System.Drawing.Size(390, 24)
$form.Controls.Add($lbl)

$txt = New-Object System.Windows.Forms.TextBox
$txt.Name = 'memo-input-box'
$txt.AccessibleName = 'Memo Input'
$txt.Location = New-Object System.Drawing.Point(16, 52)
$txt.Size = New-Object System.Drawing.Size(380, 26)
$form.Controls.Add($txt)

$btn = New-Object System.Windows.Forms.Button
$btn.Name = 'apply-memo-btn'
$btn.Text = 'Apply Memo'
$btn.AccessibleName = 'Apply Memo'
$btn.Location = New-Object System.Drawing.Point(16, 94)
$btn.Size = New-Object System.Drawing.Size(140, 32)
$script:applyCount = 0
$btn.Add_Click({
  $script:applyCount++
  $lbl.Text = "APPLIED:$($script:applyCount):$($txt.Text)"
})
$form.Controls.Add($btn)

$form.Add_Shown({
  $ready = @{
    hwnd = $form.Handle.ToInt64()
    pid = $PID
    title = $Title
  } | ConvertTo-Json -Compress
  [System.IO.File]::WriteAllText($ReadyFile, $ready, [System.Text.UTF8Encoding]::new($false))
})

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 50
$timer.Add_Tick({
  if ([System.IO.File]::Exists($ReadyFile + '.stop')) {
    $timer.Stop()
    $form.Close()
  }
})
$timer.Start()

$null = $form.Handle
[WfNoActivate]::ShowWindow($form.Handle, [WfNoActivate]::SW_SHOWNOACTIVATE) | Out-Null
[System.Windows.Forms.Application]::Run($form)
`;

function parsePrimary(res) {
  const txt = res?.content?.[0]?.text ?? '';
  return JSON.parse(txt);
}

// ============================================================================
// Part 1: Deterministic Unconfirmed-Write Halt Verification (Desktop & Mixed)
// ============================================================================
{
  const rootUnit = await mkdtemp(path.join(os.tmpdir(), 'wcu-wf-unconfirmed-'));
  try {
    const unitEnv = {
      ...process.env,
      NODE_ENV: 'test',
      WCU_TEST_CASE_DIR: path.join(rootUnit, 'workflows'),
      WCU_CONTROL_DIR: path.join(rootUnit, 'control'),
      DSH_HOME: rootUnit,
      LOCALAPPDATA: rootUnit,
    };
    const winCtx = { processName: 'powershell', windowClass: 'WindowsForms10.Window.8.app.0', windowTitle: 'Memo Fixture' };
    const boxBundle = buildUiaSelectorBundle({
      windowSpec: { processName: 'powershell', windowClass: winCtx.windowClass, titlePattern: 'Memo Fixture' },
      processName: 'powershell',
      automationId: 'memo-input-box',
      controlType: 'Edit',
      name: 'Memo Input',
    });
    const btnBundle = buildUiaSelectorBundle({
      windowSpec: { processName: 'powershell', windowClass: winCtx.windowClass, titlePattern: 'Memo Fixture' },
      processName: 'powershell',
      automationId: 'apply-memo-btn',
      controlType: 'Button',
      name: 'Apply Memo',
    });
    const twoStepDeskWf = {
      version: 2,
      kind: 'desktop_workflow',
      surfaces: ['desktop'],
      name: 'unconfirmed-desk-wf',
      target: { kind: 'desktop', key: 'powershell', processName: 'powershell' },
      parameters: [{ key: 'memo_text', label: 'Memo', required: true }],
      steps: [
        { type: 'desktop_set_value', inputKey: 'memo_text', uiaBundle: boxBundle, windowSpec: boxBundle.windowSpec, risky: false },
        { type: 'desktop_click', uiaBundle: btnBundle, windowSpec: btnBundle.windowSpec, risky: false },
      ],
    };
    twoStepDeskWf.digest = computeWorkflowContentDigest(twoStepDeskWf);
    await saveCase(twoStepDeskWf, true, unitEnv);

    const dispatched = [];
    const deskRes = await executeDesktopWorkflow(twoStepDeskWf, {
      env: unitEnv,
      policyApproved: true,
      resolvedValues: { memo_text: 'NEVER_CONTINUE_IF_UNCONFIRMED' },
      desktop: {
        getWindowContext: async () => winCtx,
        findTargets: async ({ step }) => ({
          found: true,
          target: {
            ...winCtx,
            elementId: step.type === 'desktop_set_value' ? 'el_box' : 'el_btn',
            runtimeId: step.type === 'desktop_set_value' ? 'rt_box' : 'rt_btn',
            controlType: step.type === 'desktop_set_value' ? 'Edit' : 'Button',
            automationId: step.type === 'desktop_set_value' ? 'memo-input-box' : 'apply-memo-btn',
            isEnabled: true,
            isPassword: false,
          },
        }),
        call: async (tool, params) => {
          dispatched.push({ tool, params });
          return {
            ok: true,
            verified: false,
            verification: 'unconfirmed',
            v7: { outcome: 'unconfirmed', dispatch: 'sent', reason: 'hidden_text_unconfirmed' },
          };
        },
      },
    });
    assert.equal(deskRes.ok, false, `Unconfirmed desktop write must not return ok:true: ${JSON.stringify(deskRes)}`);
    assert.equal(deskRes.reason, 'WORKFLOW_STEP_UNCONFIRMED');
    assert.equal(deskRes.verification, 'unconfirmed');
    assert.equal(deskRes.verified, false);
    assert.equal(deskRes.completed, 0);
    assert.equal(deskRes.step, 1);
    assert.equal(dispatched.length, 1, 'Subsequent dependent desktop_click must NOT run after unconfirmed desktop_set_value');

    // Also verify missing resolver fails closed before dispatching anything.
    const noResolverDispatched = [];
    const noResolverRes = await executeDesktopWorkflow(twoStepDeskWf, {
      env: unitEnv,
      policyApproved: true,
      resolvedValues: { memo_text: 'BLOCKED' },
      desktopCall: async (tool, params) => {
        noResolverDispatched.push({ tool, params });
        return { ok: true };
      },
    });
    assert.equal(noResolverRes.ok, false);
    assert.equal(noResolverRes.reason, 'WORKFLOW_TARGET_NOT_FOUND');
    assert.equal(noResolverDispatched.length, 0, 'Missing desktop resolver must fail closed without dispatching set_value');

    // Also verify mixed_workflow stops subsequent step when browser set_value is unconfirmed.
    const mixedUnconfirmedWf = {
      version: 2,
      kind: 'mixed_workflow',
      surfaces: ['browser', 'desktop'],
      name: 'unconfirmed-mixed-wf',
      target: { kind: 'mixed', origin: 'http://127.0.0.1:9', route: 'http://127.0.0.1:9/form' },
      parameters: [{ key: 'note', label: 'Note', required: true }],
      steps: [
        {
          type: 'set_value',
          origin: 'http://127.0.0.1:9',
          expectedRoute: 'http://127.0.0.1:9/form',
          selector: '#note-input',
          selectorBundle: buildSelectorBundle([{ strategy: 'id', expr: '#note-input', unique: true }]),
          inputKey: 'note',
          risky: false,
        },
        { type: 'desktop_click', uiaBundle: btnBundle, windowSpec: btnBundle.windowSpec, risky: false },
      ],
    };
    mixedUnconfirmedWf.digest = computeWorkflowContentDigest(mixedUnconfirmedWf);
    const mixedDispatched = [];
    const mixedRes = await executeMixedWorkflow(mixedUnconfirmedWf, {
      env: unitEnv,
      policyApproved: true,
      resolvedValues: { note: 'UNCONFIRMED_WEB' },
      browser: {
        state: async () => ({ url: 'http://127.0.0.1:9/form', closed: false, dialog: false }),
        call: async (tool) => {
          mixedDispatched.push(`browser:${tool}`);
          return { ok: true, verified: false, verification: 'unconfirmed', v7: { outcome: 'unconfirmed', dispatch: 'sent' } };
        },
      },
      desktop: {
        findTargets: async () => ({ found: true, target: { ...winCtx, elementId: 'el_btn', controlType: 'Button', isEnabled: true, isPassword: false } }),
        call: async (tool) => {
          mixedDispatched.push(`desktop:${tool}`);
          return { ok: true };
        },
      },
    });
    assert.equal(mixedRes.ok, false);
    assert.equal(mixedRes.reason, 'WORKFLOW_STEP_UNCONFIRMED');
    assert.equal(mixedRes.verification, 'unconfirmed');
    assert.equal(mixedRes.completed, 0);
    assert.deepEqual(mixedDispatched, ['browser:set_value']);
  } finally {
    await rm(rootUnit, { recursive: true, force: true }).catch(() => {});
  }
}

// ============================================================================
// Part 2: Live MCP Stdio `batch` `testCase.run` (Desktop + Mixed, 0 Custom Adapters)
// ============================================================================
const rawRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-mcp-wf-run-e2e-'));
const root = (realpathSync.native ?? realpathSync)(rawRoot);
const controlDir = path.join(root, 'control');
const casesDir = path.join(root, 'test-cases');
const dshHome = path.join(root, 'dsh-home');
const localAppData = path.join(root, 'local-appdata');
const browserProfileDir = path.join(root, 'browser-profile');
const fixturePs1 = path.join(root, 'memo-fixture.ps1');
const readyFile = path.join(root, 'memo-ready.json');
await Promise.all([
  mkdir(controlDir, { recursive: true }),
  mkdir(casesDir, { recursive: true }),
  mkdir(dshHome, { recursive: true }),
  mkdir(localAppData, { recursive: true }),
  mkdir(browserProfileDir, { recursive: true }),
]);
await writeFile(fixturePs1, '\uFEFF' + WINFORMS_SCRIPT.replace('__WCU_CORE_REFS__', psDotSourceCoreReferences()), 'utf8');

const portalSubmissions = [];
const httpServer = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET' && u.pathname === '/memo-portal') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Memo Portal</title></head>
<body>
  <main>
    <label for="portal-tag">Portal Tag</label>
    <input id="portal-tag" data-testid="portal-tag-input" aria-label="Portal Tag" type="text" />
    <button id="portal-apply" data-testid="portal-apply-btn" type="button">Record Tag</button>
    <div id="portal-status">READY</div>
  </main>
  <script>
    document.getElementById('portal-apply').addEventListener('click', async () => {
      const val = document.getElementById('portal-tag').value;
      await fetch('/api/record', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tag: val }) });
      document.getElementById('portal-status').textContent = 'RECORDED:' + val;
    });
  </script>
</body></html>`);
    return;
  }
  if (req.method === 'POST' && u.pathname === '/api/record') {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try { portalSubmissions.push(JSON.parse(body)); } catch {}
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
    return;
  }
  res.writeHead(404);
  res.end('not found');
});
await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
const portalOrigin = `http://127.0.0.1:${httpServer.address().port}`;
const portalUrl = `${portalOrigin}/memo-portal`;

const fixtureTitle = `WCU RealWf Fixture ${randomBytes(3).toString('hex')}`;
const winFormsProc = spawn(
  'powershell.exe',
  ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', fixturePs1, '-Title', fixtureTitle, '-ReadyFile', readyFile],
  { windowsHide: true, stdio: 'ignore' },
);

let mcp = null;
try {
  // Wait for WinForms fixture window to come up.
  let readyInfo = null;
  const readyDeadline = Date.now() + 20000;
  while (Date.now() < readyDeadline) {
    if (existsSync(readyFile)) {
      const { readFile } = await import('node:fs/promises');
      const raw = await readFile(readyFile, 'utf8').catch(() => '');
      if (raw.trim()) {
        readyInfo = JSON.parse(raw);
        break;
      }
    }
    await delay(100);
  }
  assert.ok(readyInfo && Number.isInteger(readyInfo.hwnd) && readyInfo.hwnd > 0, 'WinForms fixture failed to start');
  const winHwnd = readyInfo.hwnd;

  const testEnv = {
    ...process.env,
    NODE_ENV: 'test',
    WCU_TEST_NO_TAKEOVER: '1',
    WCU_INDICATOR: '0',
    WCU_BROWSER_HEADLESS: '1',
    WCU_BROWSER_PROFILE: browserProfileDir,
    WCU_BROWSER_ATTACH_USER: '0',
    WCU_BROWSER_SIGNIN: '0',
    WCU_BROWSER_SIGNIN_PROFILE: '0',
    // Empty string disables extension pipe (browser.mjs checks truthiness of WCU_BROWSER_EXTENSION_PIPE).
    WCU_BROWSER_EXTENSION_PIPE: '',
    WCU_BACKGROUND_DESKTOP: '0',
    WCU_TEST_CASE_DIR: casesDir,
    WCU_CONTROL_DIR: controlDir,
    DSH_HOME: dshHome,
    LOCALAPPDATA: localAppData,
    WCU_ALLOW_LOCALHOST_TEST: '1',
  };
  for (const leakKey of [
    'WCU_BROWSER_PROFILE_DIR',
    'WCU_BROWSER_EXTENSION_SECRET_FILE',
    'WCU_BROWSER_EXTENSION_SEEN_FILE',
    'WCU_BROWSER_CDP_URL',
    'WCU_BROWSER_BIDI_URL',
  ]) {
    delete testEnv[leakKey];
  }

  mcp = new McpTestClient(process.execPath, [path.resolve('mcp/server.mjs')], { env: testEnv });
  await mcp.init();

  // Inspect live WinForms UIA tree once to capture exact real windowClass & processName.
  const initTreeRes = await mcp.call('windows_computer_use_accessibility_tree', {
    nativeWindowHandle: winHwnd,
    detailLevel: 'full',
    maxDepth: 6,
  });
  assert.equal(initTreeRes.isError, undefined, `Initial WinForms tree failed: ${JSON.stringify(initTreeRes)}`);
  const initTree = parsePrimary(initTreeRes);
  const liveWinClass = String(initTree.tree?.className ?? '').trim();
  const liveProcName = String(initTree.tree?.processName ?? 'powershell').replace(/\.exe$/i, '').toLowerCase();
  assert.ok(liveWinClass.length > 0, 'WinForms className must be readable from live UIA tree');

  const winSpec = { processName: liveProcName, windowClass: liveWinClass, titlePattern: fixtureTitle };
  const memoBoxBundle = buildUiaSelectorBundle({
    windowSpec: winSpec,
    processName: liveProcName,
    automationId: 'memo-input-box',
    controlType: 'Edit',
    name: 'Memo Input',
  });
  const applyBtnBundle = buildUiaSelectorBundle({
    windowSpec: winSpec,
    processName: liveProcName,
    automationId: 'apply-memo-btn',
    controlType: 'Button',
    name: 'Apply Memo',
  });

  // 1) Save & run REAL v2 `desktop_workflow` through REAL MCP `windows_computer_use_batch`!
  const DESK_SECRET_INPUT = 'REAL_MCP_DESKTOP_BACKFILL_42';
  const deskWf = {
    version: 2,
    kind: 'desktop_workflow',
    surfaces: ['desktop'],
    name: 'real-mcp-memo-desk',
    target: { kind: 'desktop', key: liveProcName, processName: liveProcName },
    parameters: [{ key: 'memo_val', label: 'Memo Value', required: true }],
    steps: [
      { type: 'desktop_set_value', inputKey: 'memo_val', uiaBundle: memoBoxBundle, windowSpec: winSpec, risky: false },
      { type: 'desktop_click', uiaBundle: applyBtnBundle, windowSpec: winSpec, risky: false },
    ],
  };
  deskWf.digest = computeWorkflowContentDigest(deskWf);
  await saveCase(deskWf, true, testEnv);

  const deskValuesRef = await createValuesRef({
    name: deskWf.name,
    values: { memo_val: DESK_SECRET_INPUT },
    env: testEnv,
  });
  const deskRunRes = await mcp.call('windows_computer_use_batch', {
    nativeWindowHandle: winHwnd,
    testCase: { operation: 'run', name: deskWf.name, valuesRef: deskValuesRef.valuesRef },
  });
  assert.equal(
    deskRunRes.isError,
    undefined,
    `Real MCP desktop_workflow run failed: ${JSON.stringify(deskRunRes)} | initDiag=${JSON.stringify({
      winObs: initTree.windowObservation,
      extracted: extractDesktopCandidatesFromTree(initTree),
      primary: resolvePrimaryDesktopCandidate(memoBoxBundle, memoBoxBundle.entries[0], extractDesktopCandidatesFromTree(initTree).candidates),
    })}`,
  );
  const deskRunData = parsePrimary(deskRunRes);
  assert.equal(deskRunData.ok, true, `Expected ok:true from real MCP desktop_workflow: ${JSON.stringify(deskRunData)}`);
  assert.equal(deskRunData.completed, 2);
  assert.equal(
    JSON.stringify(deskRunRes).includes(DESK_SECRET_INPUT),
    false,
    'Real MCP desktop_workflow response must NEVER leak runtime valuesRef text',
  );

  // Confirm live WinForms label actually updated to APPLIED:1:<DESK_SECRET_INPUT>
  const afterDeskTree = parsePrimary(
    await mcp.call('windows_computer_use_accessibility_tree', {
      nativeWindowHandle: winHwnd,
      detailLevel: 'full',
      maxDepth: 6,
    }),
  );
  assert.ok(
    JSON.stringify(afterDeskTree).includes(`APPLIED:1:${DESK_SECRET_INPUT}`),
    `Expected WinForms label to show APPLIED:1:${DESK_SECRET_INPUT}, got tree: ${JSON.stringify(afterDeskTree).slice(0, 800)}`,
  );

  // 2) Write-step drift on real MCP `desktop_workflow` fails closed pre-dispatch (`WORKFLOW_MANUAL_BARRIER`)
  const driftedBundle = buildUiaSelectorBundle({
    windowSpec: winSpec,
    processName: liveProcName,
    automationId: 'nonexistent-drifted-box-999',
    controlType: 'Edit',
    name: 'Drifted Box',
  });
  const driftedDeskWf = {
    version: 2,
    kind: 'desktop_workflow',
    surfaces: ['desktop'],
    name: 'real-mcp-memo-drift',
    target: { kind: 'desktop', key: liveProcName, processName: liveProcName },
    parameters: [{ key: 'memo_val', label: 'Memo Value', required: true }],
    steps: [
      { type: 'desktop_set_value', inputKey: 'memo_val', uiaBundle: driftedBundle, windowSpec: winSpec, risky: false },
    ],
  };
  driftedDeskWf.digest = computeWorkflowContentDigest(driftedDeskWf);
  await saveCase(driftedDeskWf, true, testEnv);
  const driftRef = await createValuesRef({
    name: driftedDeskWf.name,
    values: { memo_val: 'SHOULD_NOT_WRITE' },
    env: testEnv,
  });
  const driftRunRes = await mcp.call('windows_computer_use_batch', {
    nativeWindowHandle: winHwnd,
    testCase: { operation: 'run', name: driftedDeskWf.name, valuesRef: driftRef.valuesRef },
  });
  const driftData = parsePrimary(driftRunRes);
  assert.equal(driftRunRes.isError, true);
  assert.equal(driftData.ok, false);
  assert.equal(driftData.code, 'WORKFLOW_HANDOFF_REQUIRED');
  assert.equal(driftData.handoff?.whatFailed, 'write_step_heal_forbidden');
  assert.equal(driftData.handoff?.outcomeStatus, 'not_executed');

  // 3) Real v2 `mixed_workflow` (browser + desktop in ONE real MCP `batch` `testCase.run` call!)
  const openTabRes = await mcp.call('windows_computer_use_set_value', {
    elementId: 'dsh:new-tab',
    value: portalUrl,
  });
  assert.equal(openTabRes.isError, undefined, `Opening local portal tab failed: ${JSON.stringify(openTabRes)}`);
  const tabKey = parsePrimary(openTabRes).opened?.id;
  assert.ok(tabKey, 'Expected opened browserTab id');

  const MIXED_WEB_TAG = 'MIXED_TAG_77';
  const MIXED_DESK_MEMO = 'MIXED_MEMO_88';
  const mixedWf = {
    version: 2,
    kind: 'mixed_workflow',
    surfaces: ['browser', 'desktop'],
    name: 'real-mcp-mixed-portal-memo',
    target: { kind: 'mixed', origin: portalOrigin, route: '/memo-portal' },
    parameters: [
      { key: 'portal_tag', label: 'Portal Tag', required: true },
      { key: 'memo_val', label: 'Memo Value', required: true },
    ],
    steps: [
      { type: 'navigate', origin: portalOrigin, urlTemplate: portalUrl, risky: false },
      {
        type: 'set_value',
        origin: portalOrigin,
        expectedRoute: portalUrl,
        selector: '[data-testid="portal-tag-input"]',
        selectorBundle: buildSelectorBundle([
          { strategy: 'testAttr', expr: '[data-testid="portal-tag-input"]', unique: true },
          { strategy: 'id', expr: '#portal-tag', unique: true },
        ]),
        inputKey: 'portal_tag',
        risky: false,
      },
      {
        type: 'click',
        origin: portalOrigin,
        expectedRoute: portalUrl,
        selector: '[data-testid="portal-apply-btn"]',
        selectorBundle: buildSelectorBundle([
          { strategy: 'testAttr', expr: '[data-testid="portal-apply-btn"]', unique: true },
          { strategy: 'id', expr: '#portal-apply', unique: true },
        ]),
        risky: false,
      },
      { type: 'desktop_set_value', inputKey: 'memo_val', uiaBundle: memoBoxBundle, windowSpec: winSpec, risky: false },
      { type: 'desktop_click', uiaBundle: applyBtnBundle, windowSpec: winSpec, risky: false },
    ],
  };
  mixedWf.digest = computeWorkflowContentDigest(mixedWf);
  await saveCase(mixedWf, true, testEnv);

  const mixedRef = await createValuesRef({
    name: mixedWf.name,
    values: { portal_tag: MIXED_WEB_TAG, memo_val: MIXED_DESK_MEMO },
    env: testEnv,
  });
  const mixedRunRes = await mcp.call('windows_computer_use_batch', {
    browserTab: tabKey,
    nativeWindowHandle: winHwnd,
    testCase: { operation: 'run', name: mixedWf.name, valuesRef: mixedRef.valuesRef },
  });
  assert.equal(mixedRunRes.isError, undefined, `Real MCP mixed_workflow run failed: ${JSON.stringify(mixedRunRes)}`);
  const mixedRunData = parsePrimary(mixedRunRes);
  assert.equal(mixedRunData.ok, true, `Expected ok:true from real MCP mixed_workflow: ${JSON.stringify(mixedRunData)}`);
  assert.equal(mixedRunData.completed, 5);
  assert.equal(JSON.stringify(mixedRunRes).includes(MIXED_WEB_TAG), false, 'Mixed workflow response must not leak web valuesRef');
  assert.equal(JSON.stringify(mixedRunRes).includes(MIXED_DESK_MEMO), false, 'Mixed workflow response must not leak desktop valuesRef');

  // Verify BOTH browser HTTP backend AND desktop WinForms window received exact live inputs!
  const waitSubDeadline = Date.now() + 5000;
  while (portalSubmissions.length === 0 && Date.now() < waitSubDeadline) await delay(50);
  assert.equal(portalSubmissions.length, 1, 'Live local portal must receive mixed_workflow submission');
  assert.equal(portalSubmissions[0].tag, MIXED_WEB_TAG);

  const afterMixedTree = parsePrimary(
    await mcp.call('windows_computer_use_accessibility_tree', {
      nativeWindowHandle: winHwnd,
      detailLevel: 'full',
      maxDepth: 6,
    }),
  );
  assert.ok(
    JSON.stringify(afterMixedTree).includes(`APPLIED:2:${MIXED_DESK_MEMO}`),
    `Expected WinForms label to show APPLIED:2:${MIXED_DESK_MEMO}`,
  );

  // 4) Ordinary `browser_workflow` MUST still reject mixed `browserTab + nativeWindowHandle` targets!
  const browserOnlyWf = {
    version: 2,
    kind: 'browser_workflow',
    name: 'real-mcp-browser-only',
    target: { kind: 'browser', origin: portalOrigin, route: portalUrl },
    parameters: [],
    steps: [{ type: 'navigate', origin: portalOrigin, urlTemplate: portalUrl, risky: false }],
  };
  browserOnlyWf.digest = computeWorkflowContentDigest(browserOnlyWf);
  await saveCase(browserOnlyWf, true, testEnv);
  const badMixedTargetRes = await mcp.call('windows_computer_use_batch', {
    browserTab: tabKey,
    nativeWindowHandle: winHwnd,
    testCase: { operation: 'run', name: browserOnlyWf.name },
  });
  assert.equal(badMixedTargetRes.isError, true, 'browser_workflow must still reject mixed browserTab + nativeWindowHandle');
  assert.match(String(badMixedTargetRes.content?.[0]?.text ?? ''), /INVALID_ARGUMENTS/);

  console.log(JSON.stringify({
    passed: true,
    suite: 'v7-w6b-mcp-workflow-run-e2e',
    unconfirmedWriteHalted: true,
    realMcpDesktopWorkflowPassed: true,
    realMcpDesktopDriftBlocked: true,
    realMcpMixedWorkflowPassed: true,
    browserOnlyMixedTargetRejected: true,
  }));
} finally {
  await writeFile(readyFile + '.stop', '1', 'utf8').catch(() => {});
  if (mcp?.child) {
    try { mcp.child.stdin.end(); } catch {}
    if (mcp.child.exitCode === null) {
      await Promise.race([
        new Promise(resolve => mcp.child.once('exit', resolve)),
        delay(8000),
      ]);
    }
    if (mcp.child.exitCode === null) {
      try { mcp.child.kill(); } catch {}
      await Promise.race([
        new Promise(resolve => mcp.child.once('exit', resolve)),
        delay(3000),
      ]);
    }
    if (mcp.child.exitCode === null && mcp.child.pid) {
      try { spawnSync('taskkill.exe', ['/PID', String(mcp.child.pid), '/T', '/F'], { windowsHide: true }); } catch {}
    }
  }
  if (winFormsProc.exitCode === null) {
    await Promise.race([
      new Promise(resolve => winFormsProc.once('exit', resolve)),
      delay(3000),
    ]);
    if (winFormsProc.exitCode === null) {
      try { winFormsProc.kill(); } catch {}
      if (winFormsProc.pid) {
        try { spawnSync('taskkill.exe', ['/PID', String(winFormsProc.pid), '/T', '/F'], { windowsHide: true }); } catch {}
      }
    }
  }
  await new Promise(resolve => httpServer.close(resolve));
  for (let i = 0; i < 15; i++) {
    try {
      await rm(root, { recursive: true, force: true });
      if (!existsSync(root)) break;
    } catch {}
    await delay(120);
  }
}
