// Issue #241 regression suite:
// 1) Authoritative system-tray notification icon exemption for standalone default invoke
//    without weakening generic isExecutableOrScriptPath / NTFS ADS / File Explorer protection.
// 2) Host policy (effectivePolicy='never' targeted deny with WCU_APPROVAL_REQUIRED guidance,
//    ask/cancel/no-service/downstream-deny preserved, elementId-bound timeline extraction).
// 3) MCP server end-to-end (structured find/tree/element_info -> invoke, cross-window/PID/ID
//    isolation, outline/spoof fail-closed, desktop channel + v7.backend='uia', zero privacy echo,
//    live PS TOCTOU re-verify forwarding & fail-closed).
// 4) Real PowerShell syntax check of scripts/windows-uia.ps1.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { McpTestClient } from './mcp-test-client.mjs';
import { copyExtensionFixture } from './copy-extension-fixture.mjs';
import {
  classifyDesktopDangerousAction,
  consumeGrantSnapshot,
  installHostPolicy,
  isExecutableOrScriptPath,
  isExplorerTrayNotificationInvokeExempt,
  mintGrant,
  prepareApprovalCheck,
  stampAuthoritativeTrayIconEvidence,
} from '../mcp/policy.mjs';
import { extractTargetWindowFromTimeline } from '../mcp/dsh-plugin.mjs';

process.env.NODE_ENV = 'test';
process.env.WCU_TEST_NO_TAKEOVER = '1';

const PFX = 'windows_computer_use_';
const TRAY_CLASSES = [
  'Shell_TrayWnd',
  'Shell_SecondaryTrayWnd',
  'NotifyIconOverflowWindow',
  'TopLevelWindowForOverflowXamlIsland',
];

function assertNoSensitiveLeak(objOrText, forbiddenTokens = ['QQ', '123456', 'secret_acct', '987654', '记事本', '已打开']) {
  const serialized = typeof objOrText === 'string' ? objOrText : JSON.stringify(objOrText);
  for (const tok of forbiddenTokens) {
    assert.equal(serialized.includes(tok), false, `Must not leak sensitive tooltip/account token "${tok}" in: ${serialized}`);
  }
}

async function readMockLog(logPath) {
  try {
    const raw = await readFile(logPath, 'utf8');
    return raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(l => JSON.parse(l));
  } catch {
    return [];
  }
}

async function stopClient(client) {
  if (!client?.child) return;
  try { client.child.stdin.end(); } catch {}
  const timer = setTimeout(() => { try { client.child.kill(); } catch {} }, 5000);
  if (client.child.exitCode === null) {
    await new Promise(resolve => client.child.once('exit', resolve));
  }
  clearTimeout(timer);
}

// ============================================================================
// 1. Pure policy contract & unforgeable tray icon evidence
// ============================================================================
{
  // Generic path/ADS classifier must remain completely unchanged.
  assert.equal(isExecutableOrScriptPath('QQ'), false);
  assert.equal(isExecutableOrScriptPath('QQ 123456'), false);
  assert.equal(isExecutableOrScriptPath('QQ：123456'), false);
  assert.equal(isExecutableOrScriptPath('QQ: 123456'), true);
  assert.equal(isExecutableOrScriptPath('记事本: 已打开'), true);
  assert.equal(isExecutableOrScriptPath('a.txt: data'), true);
  assert.equal(isExecutableOrScriptPath('C:\\Users\\Alice\\notes.txt:payload.exe'), true);
  assert.equal(isExecutableOrScriptPath('\\\\server\\share\\dropper.exe'), true);
  assert.equal(isExecutableOrScriptPath('payload.exe'), true);
  assert.equal(isExecutableOrScriptPath('setup.bat'), true);
  assert.equal(isExecutableOrScriptPath('run.lnk'), true);

  // All 4 authoritative native tray classes stamp cleanly when full evidence is present.
  for (const winCls of TRAY_CLASSES) {
    const stamped = stampAuthoritativeTrayIconEvidence({
      structured: true,
      elementId: 'uia:rt:42-9001-1',
      hwnd: 9001,
      processId: 4000,
      processName: 'explorer.exe',
      nativeWindowClass: winCls,
      controlType: 'Button',
      className: 'SystemTray.NormalButton',
      automationId: 'NotifyItemIcon',
      elementName: 'QQ: 123456',
    });
    assert.ok(stamped, `Expected valid tray stamp for ${winCls}`);
    const tw = {
      processName: 'explorer.exe',
      processId: 4000,
      nativeWindowHandle: 9001,
      className: winCls,
      nativeWindowClass: winCls,
      elementName: 'QQ: 123456',
      _wcuTrayIcon: stamped,
    };
    const resDefault = classifyDesktopDangerousAction({
      tool: 'invoke',
      args: { elementId: 'uia:rt:42-9001-1' },
      targetWindow: tw,
    });
    assert.equal(resDefault.dangerous, false, `Default invoke on verified tray icon in ${winCls} must be allowed`);
    const resExplicitDefault = classifyDesktopDangerousAction({
      tool: 'invoke',
      args: { elementId: 'uia:rt:42-9001-1', action: 'default' },
      targetWindow: tw,
    });
    assert.equal(resExplicitDefault.dangerous, false, `Explicit default invoke in ${winCls} must be allowed`);
  }

  // Invalid tray stamps MUST return null.
  for (const bad of [
    { structured: false, elementId: 'e1', hwnd: 1, processId: 10, processName: 'explorer.exe', nativeWindowClass: 'Shell_TrayWnd', controlType: 'Button', className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', elementName: 'QQ: 123456' },
    { structured: true, elementId: 'e1', hwnd: 1, processId: 10, processName: 'explorer.exe', nativeWindowClass: 'CabinetWClass', controlType: 'Button', className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', elementName: 'QQ: 123456' },
    { structured: true, elementId: 'e1', hwnd: 1, processId: 10, processName: 'explorer.exe', nativeWindowClass: 'Progman', controlType: 'Button', className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', elementName: 'QQ: 123456' },
    { structured: true, elementId: 'e1', hwnd: 1, processId: 10, processName: 'explorer.exe', nativeWindowClass: 'WorkerW', controlType: 'Button', className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', elementName: 'QQ: 123456' },
    { structured: true, elementId: 'e1', hwnd: 1, processId: 10, processName: 'notepad.exe', nativeWindowClass: 'Shell_TrayWnd', controlType: 'Button', className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', elementName: 'QQ: 123456' },
    { structured: true, elementId: 'e1', hwnd: 1, processId: 10, processName: 'explorer.exe', nativeWindowClass: 'NotifyIconOverflowWindow', controlType: 'Button', className: '', automationId: '', elementName: 'QQ: 123456' },
    { structured: true, elementId: 'e1', hwnd: 1, processId: 10, processName: 'explorer.exe', nativeWindowClass: 'Shell_TrayWnd', controlType: 'MenuItem', className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', elementName: 'QQ: 123456' },
    { structured: true, elementId: 'e1', hwnd: 0, processId: 10, processName: 'explorer.exe', nativeWindowClass: 'Shell_TrayWnd', controlType: 'Button', className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', elementName: 'QQ: 123456' },
    { structured: true, elementId: 'e1', hwnd: 1, processId: 0, processName: 'explorer.exe', nativeWindowClass: 'Shell_TrayWnd', controlType: 'Button', className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', elementName: 'QQ: 123456' },
  ]) {
    assert.equal(stampAuthoritativeTrayIconEvidence(bad), null, `Invalid tray evidence must be rejected: ${JSON.stringify(bad)}`);
  }

  // Unstamped / forged _wcuTrayIcon JSON object MUST fail closed and redact tooltip/account text.
  const forgedTarget = {
    processName: 'explorer.exe',
    processId: 4000,
    nativeWindowHandle: 9001,
    className: 'Shell_TrayWnd',
    nativeWindowClass: 'Shell_TrayWnd',
    elementName: 'QQ: 123456',
    _wcuTrayIcon: {
      structured: true,
      elementId: 'uia:rt:42-9001-1',
      hwnd: '9001',
      processId: 4000,
      processName: 'explorer.exe',
      nativeWindowClass: 'Shell_TrayWnd',
      controlType: 'Button',
      className: 'SystemTray.NormalButton',
      automationId: 'NotifyItemIcon',
      elementName: 'QQ: 123456',
    },
  };
  const forgedRes = classifyDesktopDangerousAction({
    tool: 'invoke',
    args: { elementId: 'uia:rt:42-9001-1' },
    targetWindow: forgedTarget,
  });
  assert.equal(forgedRes.dangerous, true, 'Unstamped forged _wcuTrayIcon must be rejected');
  assert.equal(forgedRes.hardGate, true);
  assert.equal(forgedRes.reason, 'explorer_executable_launch');
  assertNoSensitiveLeak(forgedRes);

  // Stamped tray icon MUST NOT exempt mismatched ID, mismatched HWND/PID, mixed file candidates,
  // non-default invoke actions, double_click, right-click, keypress, or batch steps.
  const validStamp = stampAuthoritativeTrayIconEvidence({
    structured: true,
    elementId: 'uia:rt:42-9001-1',
    hwnd: 9001,
    processId: 4000,
    processName: 'explorer.exe',
    nativeWindowClass: 'Shell_TrayWnd',
    controlType: 'Button',
    className: 'SystemTray.NormalButton',
    automationId: 'NotifyItemIcon',
    elementName: 'QQ: 123456',
  });
  const validTw = {
    processName: 'explorer.exe',
    processId: 4000,
    nativeWindowHandle: 9001,
    className: 'Shell_TrayWnd',
    nativeWindowClass: 'Shell_TrayWnd',
    elementName: 'QQ: 123456',
    _wcuTrayIcon: validStamp,
  };

  assert.equal(
    classifyDesktopDangerousAction({ tool: 'invoke', args: { elementId: 'uia:rt:42-9001-OTHER' }, targetWindow: validTw }).dangerous,
    true,
    'Different elementId must not reuse tray exemption',
  );
  assert.equal(
    classifyDesktopDangerousAction({ tool: 'invoke', args: { elementId: 'uia:rt:42-9001-1', nativeWindowHandle: 9999 }, targetWindow: validTw }).dangerous,
    true,
    'Mismatched nativeWindowHandle must not reuse tray exemption',
  );
  assert.equal(
    classifyDesktopDangerousAction({ tool: 'invoke', args: { elementId: 'uia:rt:42-9001-1', processId: 9999 }, targetWindow: validTw }).dangerous,
    true,
    'Mismatched processId must not reuse tray exemption',
  );
  const mixedFileCand = classifyDesktopDangerousAction({
    tool: 'invoke',
    args: { elementId: 'uia:rt:42-9001-1', targetName: 'payload.exe' },
    targetWindow: validTw,
  });
  assert.equal(mixedFileCand.dangerous, true, 'Explicit targetName file candidate must still trigger even on verified tray icon');
  assert.equal(mixedFileCand.targetName, 'payload.exe', 'Real executable filename must remain visible for human review');
  assert.match(mixedFileCand.displayReason, /payload\.exe/);

  const mixedSelectedItem = classifyDesktopDangerousAction({
    tool: 'invoke',
    args: { elementId: 'uia:rt:42-9001-1' },
    targetWindow: { ...validTw, selectedItem: 'dropper.bat' },
  });
  assert.equal(mixedSelectedItem.dangerous, true, 'Independent selectedItem file candidate must still trigger');
  assert.equal(mixedSelectedItem.targetName, 'dropper.bat');

  for (const [tool, args] of [
    ['invoke', { elementId: 'uia:rt:42-9001-1', action: 'select' }],
    ['invoke', { elementId: 'uia:rt:42-9001-1', action: 'expand' }],
    ['double_click', { elementId: 'uia:rt:42-9001-1' }],
    ['click', { elementId: 'uia:rt:42-9001-1', button: 'right' }],
    ['keypress', { keys: ['Enter'] }],
  ]) {
    const blocked = classifyDesktopDangerousAction({ tool, args, targetWindow: validTw });
    assert.equal(blocked.dangerous, true, `${tool} ${JSON.stringify(args)} must NOT receive tray invoke exemption`);
    assertNoSensitiveLeak(blocked);
  }

  // Batch invoke step MUST NOT receive tray exemption.
  assert.equal(
    isExplorerTrayNotificationInvokeExempt({ tool: 'invoke', args: { elementId: 'uia:rt:42-9001-1' }, targetWindow: validTw, inBatch: true }),
    false,
  );
  const batchPrep = prepareApprovalCheck(
    'windows_computer_use_batch',
    { steps: [{ action: 'invoke', arguments: { elementId: 'uia:rt:42-9001-1' } }] },
    { env: process.env, targetWindow: validTw },
  );
  assert.equal(batchPrep.decision.kind, 'ask', 'Batch invoke must remain gated');
  assert.equal(batchPrep.hardGate, true);
  assertNoSensitiveLeak(batchPrep.decision);

  // Real File Explorer / Desktop targets remain strictly gated, with real filenames preserved and ADS redacted.
  for (const [winCls, label, expectFile] of [
    ['CabinetWClass', 'payload.exe', 'payload.exe'],
    ['CabinetWClass', 'payload.exe, Application, 128 KB', 'payload.exe'],
    ['CabinetWClass', 'run.lnk', 'run.lnk'],
    ['Progman', 'setup.bat', 'setup.bat'],
    ['WorkerW', 'a.txt: data', null],
    ['CabinetWClass', 'C:\\Users\\Alice\\notes.txt:evil', null],
  ]) {
    const res = classifyDesktopDangerousAction({
      tool: 'invoke',
      args: { elementId: 'uia:rt:1-2-3' },
      targetWindow: { processName: 'explorer.exe', processId: 4000, nativeWindowHandle: 2001, className: winCls, elementName: label },
    });
    assert.equal(res.dangerous, true, `${winCls} ${label} must stay blocked`);
    assert.equal(res.hardGate, true);
    if (expectFile) {
      assert.equal(res.targetName, expectFile);
      assert.match(res.displayReason, new RegExp(expectFile.replace('.', '\\.')));
    } else {
      assert.equal(res.targetName, 'colon-delimited target');
      assert.equal(res.message.includes(': data'), false);
      assert.equal(res.message.includes(':evil'), false);
    }
  }

  // launch_app ADS/URI/executable protections remain untouched.
  const launchAds = classifyDesktopDangerousAction({
    tool: 'launch_app',
    args: { target: 'a.txt: data' },
  });
  assert.equal(launchAds.action, 'deny');
  assert.equal(launchAds.reason, 'ntfs_ads_launch');
}

// ============================================================================
// 2. Host policy & timeline binding (dsh-plugin + policy installHostPolicy)
// ============================================================================
{
  const trayTimeline = {
    steps: [
      {
        tool: 'element_info',
        lane: 'desktop',
        processName: 'explorer.exe',
        processId: 4000,
        nativeWindowHandle: '9001',
        windowClass: 'Shell_TrayWnd',
        nativeWindowClass: 'Shell_TrayWnd',
        elementId: 'uia:rt:42-9001-1',
        elementName: 'QQ: 123456',
        elementStructured: true,
        elementClassName: 'SystemTray.NormalButton',
        elementAutomationId: 'NotifyItemIcon',
        elementControlType: 'Button',
      },
    ],
  };

  // Exact matching elementId carries stamped tray icon evidence.
  const twMatched = extractTargetWindowFromTimeline(
    trayTimeline,
    { elementId: 'uia:rt:42-9001-1', nativeWindowHandle: 9001 },
    { stampTrayIcon: stampAuthoritativeTrayIconEvidence },
  );
  assert.ok(twMatched?._wcuTrayIcon, 'Matching elementId with authoritative tray metadata must stamp _wcuTrayIcon');
  assert.equal(
    prepareApprovalCheck('windows_computer_use_invoke', { elementId: 'uia:rt:42-9001-1', nativeWindowHandle: 9001 }, { env: process.env, targetWindow: twMatched }).decision.kind,
    'allow',
  );

  // Same window, DIFFERENT elementId MUST NOT borrow previous icon's elementName or tray evidence!
  const twSwitched = extractTargetWindowFromTimeline(
    trayTimeline,
    { elementId: 'uia:rt:42-9001-2', nativeWindowHandle: 9001 },
    { stampTrayIcon: stampAuthoritativeTrayIconEvidence },
  );
  assert.equal(twSwitched?.elementName, undefined, 'Switching elementId in same window must not borrow previous elementName');
  assert.equal(twSwitched?._wcuTrayIcon, undefined, 'Switching elementId in same window must not borrow previous tray evidence');

  // Keyboard action WITHOUT elementId in File Explorer MUST still preserve selected-item protection.
  const explorerKeyTimeline = {
    steps: [
      {
        tool: 'click',
        lane: 'desktop',
        processName: 'explorer.exe',
        nativeWindowHandle: '3409690',
        windowClass: 'CabinetWClass',
        elementName: 'payload.bat',
      },
    ],
  };
  const twNoId = extractTargetWindowFromTimeline(explorerKeyTimeline, { nativeWindowHandle: 3409690 });
  assert.equal(twNoId?.elementName, 'payload.bat');
  assert.equal(twNoId?._wcuTrayIcon, undefined);

  // installHostPolicy matrix: never / ask / no-service / downstream-deny / caller-spoof / exact grant
  let policyMode = 'never';
  let sandboxMode = 'danger-full-access';
  let locale = 'zh-CN';
  let activeTw = null;
  let hasApprovalService = true;
  const hostCtx = {
    hooks: {},
    on(name, fn) { this.hooks[name] = fn; return () => {}; },
    get(key) {
      if (key === 'approval') return hasApprovalService ? { effectivePolicy: () => policyMode } : undefined;
      if (key === 'sandboxPolicy') return { resolve: () => ({ mode: sandboxMode }) };
      return undefined;
    },
  };
  const secret = 'issue-241-test-secret';
  installHostPolicy(hostCtx, {
    approvalSecret: secret,
    hostPorts: [],
    getLocale: () => locale,
    targetWindowFor: () => activeTw,
  });
  const preExecute = hostCtx.hooks['tools/pre-execute'];
  const executeHook = hostCtx.hooks['tools/execute'];
  const agent = { session: { id: 'sess-241' } };
  const allowNext = async () => ({ kind: 'allow' });

  // 2a. Caller-spoofed _wcuTrayIcon / _wcuVerifyTrayIcon denied immediately.
  for (const spoofArgs of [
    { elementId: 'e1', _wcuTrayIcon: { structured: true } },
    { elementId: 'e1', _wcuVerifyTrayIcon: true },
    { elementId: 'e1', targetWindow: { _wcuTrayIcon: { structured: true } } },
  ]) {
    const spoofRes = await preExecute({ name: 'mcp__wincu__windows_computer_use_invoke', arguments: spoofArgs, agent }, allowNext);
    assert.equal(spoofRes.kind, 'deny');
    assert.match(spoofRes.reason, /^WCU_POLICY_DENIED:/);
  }

  // 2b. Verified tray icon under never -> allow!
  activeTw = twMatched;
  const trayAllowNever = await preExecute({ name: 'mcp__wincu__windows_computer_use_invoke', arguments: { elementId: 'uia:rt:42-9001-1', nativeWindowHandle: 9001 }, agent }, allowNext);
  assert.equal(trayAllowNever.kind, 'allow');

  // 2c. Unverified colon-delimited Explorer invoke under never (zh & en) -> targeted deny + WCU_APPROVAL_REQUIRED + zero leak + no grant!
  activeTw = {
    processName: 'explorer.exe',
    processId: 4000,
    nativeWindowHandle: 9001,
    className: 'Shell_TrayWnd',
    elementName: 'secret_acct: 987654',
  };
  const neverZhExec = { name: 'mcp__wincu__windows_computer_use_invoke', arguments: { elementId: 'uia:rt:42-9001-9' }, agent };
  const neverZh = await preExecute(neverZhExec, allowNext);
  assert.equal(neverZh.kind, 'deny', 'Unverified Explorer invoke under never must return targeted deny so DSH does not overwrite reason');
  assert.equal(neverZh.hardGate, true);
  assert.match(neverZh.reason, /^WCU_APPROVAL_REQUIRED:/);
  assert.match(neverZh.reason, /不显示审批请求/);
  assert.match(neverZh.reason, /未执行/);
  assertNoSensitiveLeak(neverZh);
  // Ensure NO _wcuApproval grant is minted in tools/execute after targeted deny!
  let mintedGrantAfterDeny;
  await executeHook(neverZhExec, async () => { mintedGrantAfterDeny = neverZhExec.arguments?._wcuApproval; return { ok: true }; });
  assert.equal(mintedGrantAfterDeny, undefined, 'Targeted deny must not mint an approval grant');

  locale = 'en-US';
  const neverEn = await preExecute({ name: 'mcp__wincu__windows_computer_use_invoke', arguments: { elementId: 'uia:rt:42-9001-9' }, agent }, allowNext);
  assert.equal(neverEn.kind, 'deny');
  assert.match(neverEn.reason, /^WCU_APPROVAL_REQUIRED:/);
  assert.match(neverEn.reason, /does not show approval prompts/i);
  assert.match(neverEn.reason, /not executed/i);
  assertNoSensitiveLeak(neverEn);

  // 2d. Existing downstream deny is NEVER overwritten.
  const downstreamDeny = await preExecute(
    { name: 'mcp__wincu__windows_computer_use_invoke', arguments: { elementId: 'uia:rt:42-9001-9' }, agent },
    async () => ({ kind: 'deny', reason: 'downstream rule blocked' }),
  );
  assert.equal(downstreamDeny.kind, 'deny');
  assert.equal(downstreamDeny.reason, 'downstream rule blocked');

  // 2e. Other hardGates under never (double_click / launch_app / batch) keep ask semantics unchanged!
  const neverDbl = await preExecute({ name: 'mcp__wincu__windows_computer_use_double_click', arguments: { x: 10, y: 10 }, agent }, allowNext);
  assert.equal(neverDbl.kind, 'ask', 'double_click hardGate under never must stay ask');
  const neverLaunch = await preExecute({ name: 'mcp__wincu__windows_computer_use_launch_app', arguments: { target: 'powershell.exe' }, agent }, allowNext);
  assert.equal(neverLaunch.kind, 'ask', 'launch_app hardGate under never must stay ask');
  const neverBatch = await preExecute({
    name: 'mcp__wincu__windows_computer_use_batch',
    arguments: { steps: [{ action: 'invoke', arguments: { elementId: 'uia:rt:42-9001-9' } }] },
    agent,
  }, allowNext);
  assert.equal(neverBatch.kind, 'ask', 'batch invoke hardGate under never must stay ask');

  // 2f. ask policy & no-approval-service STILL return ask (normal interactive dialog + exact grant flow preserved).
  policyMode = 'ask';
  const askExec = { name: 'mcp__wincu__windows_computer_use_invoke', arguments: { elementId: 'uia:rt:42-9001-9' }, agent };
  const askRes = await preExecute(askExec, allowNext);
  assert.equal(askRes.kind, 'ask', 'Under ask policy, Explorer invoke must still return ask for interactive prompt');
  assertNoSensitiveLeak(askRes);
  // Simulate user approving once -> tools/execute mints bound grant -> consumes cleanly.
  let mintedAskGrant;
  await executeHook(askExec, async () => { mintedAskGrant = askExec.arguments?._wcuApproval; return { ok: true }; });
  assert.ok(mintedAskGrant, 'Approved ask must mint _wcuApproval grant');
  const consumed = consumeGrantSnapshot(mintedAskGrant, 'invoke', { elementId: 'uia:rt:42-9001-9' }, secret, new Map(), Date.now(), undefined, { targetWindow: activeTw });
  assert.equal(consumed.ok, true);

  hasApprovalService = false;
  const noSvcRes = await preExecute({ name: 'mcp__wincu__windows_computer_use_invoke', arguments: { elementId: 'uia:rt:42-9001-9' }, agent }, allowNext);
  assert.equal(noSvcRes.kind, 'ask', 'Missing approval service must keep ask semantics');
}

// ============================================================================
// 3. Live MCP Server E2E (Mock PowerShell Backend)
// ============================================================================
const MOCK_PS1 = `param([switch]$Persistent)
Import-Module "$PSHOME/Modules/Microsoft.PowerShell.Utility/Microsoft.PowerShell.Utility.psd1" -ErrorAction Stop
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)

function Read-MockState {
  $p = $env:WCU_MOCK_STATE_FILE
  if ($p -and [System.IO.File]::Exists($p)) {
    try {
      $txt = [System.IO.File]::ReadAllText($p, $utf8NoBom)
      if ($txt.Trim()) { return ($txt | ConvertFrom-Json) }
    } catch {}
  }
  return $null
}

function Append-MockLog($action, $argsObj) {
  $lp = $env:WCU_MOCK_LOG_FILE
  if (-not $lp) { return }
  $entry = @{ action = $action; args = $argsObj } | ConvertTo-Json -Depth 12 -Compress
  [System.IO.File]::AppendAllText($lp, $entry + [Environment]::NewLine, $utf8NoBom)
}

[Console]::WriteLine((@{ type = 'ready'; protocol = 1; pid = $PID } | ConvertTo-Json -Compress))

while ($null -ne ($line = [Console]::In.ReadLine())) {
  if (-not $line.Trim()) { continue }
  $req = $line | ConvertFrom-Json
  $action = [string]$req.action
  $a = $req.args
  Append-MockLog $action $a
  $state = Read-MockState
  $result = @{ id = $req.id; ok = $true; action = $action }

  if ($action -eq 'health') {
    $result.inputDesktopAvailable = $true; $result.pid = $PID
  }
  elseif ($action -eq 'disarm_input_hold' -or $action -eq 'release_input') {
    $result.disarmed = $true
  }
  elseif ($action -eq 'list_windows') {
    $result.windows = @($state.windows)
  }
  elseif ($action -eq 'find') {
    $result.results = @($state.findResults)
    $result.scannedNodes = 5
    $result.truncated = $false
    if ($null -ne $state.windowObservation) { $result.windowObservation = $state.windowObservation }
  }
  elseif ($action -eq 'tree' -or $action -eq 'accessibility_tree') {
    if ($null -ne $state.tree) { $result.tree = $state.tree }
    if ($null -ne $state.outline) { $result.outline = [string]$state.outline }
    if ($null -ne $state.windowObservation) { $result.windowObservation = $state.windowObservation }
  }
  elseif ($action -eq 'element_info') {
    if ($null -ne $state.element) { $result.element = $state.element }
    if ($null -ne $state.windowObservation) { $result.windowObservation = $state.windowObservation }
  }
  elseif ($action -eq 'invoke') {
    if ($state -and $state.failLiveTrayVerify -eq $true -and $a._wcuVerifyTrayIcon -eq $true) {
      $result.ok = $false
      $result.error = 'WCU_APPROVAL_REQUIRED: tray notification icon verification failed before invoke; action was not executed and requires explicit human confirmation.'
    } else {
      $result.elementId = [string]$a.elementId
      $result.method = 'InvokePattern'
      $result.verification = 'sent'
    }
  }
  elseif ($action -eq 'double_click') {
    $result.verification = 'sent'
  }
  [Console]::WriteLine(($result | ConvertTo-Json -Depth 16 -Compress))
}
`;

const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-issue241-'));
try {
  await copyExtensionFixture(tmpRoot);
  await cp(new URL('../mcp', import.meta.url), path.join(tmpRoot, 'mcp'), {
    recursive: true,
    filter: source => !/^FILE_(LOG|INDEX|HISTORY)\./.test(path.basename(String(source))) && !String(source).endsWith('.file-log.lock'),
  });
  await mkdir(path.join(tmpRoot, 'scripts'), { recursive: true });
  const mockPs1Path = path.join(tmpRoot, 'scripts/windows-uia.ps1');
  const statePath = path.join(tmpRoot, 'state.json');
  const logPath = path.join(tmpRoot, 'log.jsonl');
  await writeFile(mockPs1Path, MOCK_PS1, 'utf8');

  const setState = async (obj) => {
    await writeFile(statePath, JSON.stringify(obj), 'utf8');
  };

  const client = new McpTestClient(process.execPath, [path.join(tmpRoot, 'mcp/server.mjs')], {
    env: {
      ...process.env,
      NODE_ENV: 'test',
      WCU_DATA_DIR: tmpRoot,
      WCU_MOCK_STATE_FILE: statePath,
      WCU_MOCK_LOG_FILE: logPath,
      WCU_TEST_NO_TAKEOVER: '1',
      WCU_BROWSER_ENABLED: '0',
      WCU_WORK_MODE: 'quiet',
      WCU_TOOL_MODE: 'full',
    },
  });
  await client.init();

  try {
    // 3a. find -> invoke succeeds across all 4 tray classes and passes live TOCTOU verify flags to PS.
    for (let idx = 0; idx < TRAY_CLASSES.length; idx++) {
      const winCls = TRAY_CLASSES[idx];
      const hwnd = 9100 + idx;
      const pid = 4100 + idx;
      const elId = `uia:rt:42-${hwnd}-1`;
      await setState({
        windowObservation: { hwnd, processId: pid, processName: 'explorer.exe', className: winCls, title: 'Taskbar' },
        findResults: [{
          id: elId,
          name: 'QQ: 123456',
          className: 'SystemTray.NormalButton',
          automationId: 'NotifyItemIcon',
          controlType: 'Button',
          boundingBox: { x: 1800, y: 1050, width: 24, height: 24 },
        }],
      });
      const findRes = await client.call(`${PFX}find`, { query: 'QQ', nativeWindowHandle: hwnd });
      assert.notEqual(findRes.isError, true, `find on ${winCls} failed: ${findRes.content?.[0]?.text}`);

      const invRes = await client.call(`${PFX}invoke`, { elementId: elId });
      assert.notEqual(invRes.isError, true, `invoke on verified tray icon in ${winCls} must succeed: ${invRes.content?.[0]?.text}`);
      const logs = await readMockLog(logPath);
      const lastInvoke = [...logs].reverse().find(e => e.action === 'invoke');
      assert.equal(lastInvoke?.args?._wcuVerifyTrayIcon, true, `Server must pass _wcuVerifyTrayIcon for ${winCls}`);
      assert.equal(lastInvoke?.args?._wcuExpectedTrayHwnd, hwnd);
      assert.equal(lastInvoke?.args?._wcuExpectedTrayPid, pid);
    }

    // 3b. accessibility_tree -> invoke succeeds on structured tray icon.
    await setState({
      windowObservation: { hwnd: 9201, processId: 4201, processName: 'explorer.exe', className: 'TopLevelWindowForOverflowXamlIsland', title: 'System tray overflow window.' },
      tree: {
        id: 'uia:hwnd:9201',
        depth: 0,
        nativeWindowHandle: 9201,
        name: 'System tray overflow window.',
        className: 'TopLevelWindowForOverflowXamlIsland',
        controlType: 'Window',
        children: [{
          id: 'uia:rt:42-9201-7',
          depth: 1,
          name: '记事本: 已打开',
          className: 'SystemTray.NormalButton',
          automationId: 'NotifyItemIcon',
          controlType: 'Button',
        }],
      },
    });
    const treeRes = await client.call(`${PFX}accessibility_tree`, { nativeWindowHandle: 9201 });
    assert.notEqual(treeRes.isError, true);
    const treeInv = await client.call(`${PFX}invoke`, { elementId: 'uia:rt:42-9201-7' });
    assert.notEqual(treeInv.isError, true, `tree -> invoke on verified tray icon must succeed: ${treeInv.content?.[0]?.text}`);
    {
      const logs = await readMockLog(logPath);
      const lastInvoke = [...logs].reverse().find(e => e.action === 'invoke');
      assert.equal(lastInvoke?.args?._wcuVerifyTrayIcon, true, 'tree -> invoke must pass _wcuVerifyTrayIcon');
      assert.equal(lastInvoke?.args?._wcuExpectedTrayHwnd, 9201);
      assert.equal(lastInvoke?.args?._wcuExpectedTrayPid, 4201);
    }

    // 3c. element_info WITH authoritative windowObservation -> invoke succeeds.
    await setState({
      windowObservation: { hwnd: 9202, processId: 4202, processName: 'explorer.exe', className: 'Shell_SecondaryTrayWnd', title: 'Secondary Taskbar' },
      element: {
        id: 'uia:rt:42-9202-3',
        name: 'QQ: 123456',
        className: 'SystemTray.NormalButton',
        automationId: 'NotifyItemIcon',
        controlType: 'Button',
      },
    });
    const elInfoOk = await client.call(`${PFX}element_info`, { elementId: 'uia:rt:42-9202-3' });
    assert.notEqual(elInfoOk.isError, true);
    const elInfoInv = await client.call(`${PFX}invoke`, { elementId: 'uia:rt:42-9202-3' });
    assert.notEqual(elInfoInv.isError, true, `element_info -> invoke with authoritative window must succeed: ${elInfoInv.content?.[0]?.text}`);
    {
      const logs = await readMockLog(logPath);
      const lastInvoke = [...logs].reverse().find(e => e.action === 'invoke');
      assert.equal(lastInvoke?.args?._wcuVerifyTrayIcon, true, 'element_info -> invoke must pass _wcuVerifyTrayIcon');
      assert.equal(lastInvoke?.args?._wcuExpectedTrayHwnd, 9202);
      assert.equal(lastInvoke?.args?._wcuExpectedTrayPid, 4202);
    }

    // Helper for asserting fail-closed desktop WCU_APPROVAL_REQUIRED with zero PS dispatch & zero sensitive leak.
    const assertBlockedDesktopInvoke = async (callArgs, label, { allowFilename = null } = {}) => {
      const beforeCount = (await readMockLog(logPath)).filter(e => e.action === 'invoke').length;
      const res = await client.call(`${PFX}invoke`, callArgs);
      const afterCount = (await readMockLog(logPath)).filter(e => e.action === 'invoke').length;
      assert.equal(res.isError, true, `${label}: must fail closed`);
      assert.equal(afterCount, beforeCount, `${label}: must NOT dispatch invoke to PS backend`);
      const text0 = String(res.content?.[0]?.text ?? '');
      assert.match(text0, /^WCU_APPROVAL_REQUIRED:/, `${label}: first text must start with WCU_APPROVAL_REQUIRED`);
      assert.match(text0, /not executed/i, `${label}: must state action was not executed`);
      assert.equal(/user rejected|effectivePolicy|policy.*never/i.test(text0), false, `${label}: MCP server must not fabricate host policy or user rejection`);
      assertNoSensitiveLeak(text0);
      assert.ok(res.content.length >= 2, `${label}: must attach structured V7 error payload`);
      const payload = JSON.parse(res.content[1].text);
      assert.equal(payload.channel, 'desktop', `${label}: desktop approval error must report channel='desktop' (never browser)`);
      assert.equal(payload.code, 'WCU_APPROVAL_REQUIRED');
      assert.equal(payload.retryable, false);
      assert.equal(payload.v7?.backend, 'uia', `${label}: v7.backend must be 'uia' (never cdp)`);
      assert.equal(payload.v7?.dispatch, 'not_sent');
      assert.equal(payload.v7?.outcome, 'rejected');
      assert.equal(payload.v7?.recovery?.retryable, false);
      assert.equal(payload.v7?.recovery?.suggestedAction, 'human_handoff_required');
      assert.ok(payload.v7?.recovery?.recoveryHint && /not executed/i.test(payload.v7.recovery.recoveryHint), `${label}: v7.recovery.recoveryHint must explain non-execution`);
      assertNoSensitiveLeak(payload);
      if (allowFilename) {
        assert.match(text0, new RegExp(allowFilename.replace('.', '\\.')), `${label}: real file name should remain legible`);
      }
    };

    // 3d. element_info WITHOUT authoritative windowObservation (only Explorer window previously known as CabinetWClass) -> fail closed!
    await setState({
      windows: [{ name: 'Downloads', className: 'CabinetWClass', processId: 4300, processName: 'explorer.exe', nativeWindowHandle: 9300, source: 'win32' }],
    });
    await client.call(`${PFX}list_windows`, {});
    await setState({
      windowObservation: null,
      element: {
        id: 'uia:rt:42-9300-1',
        name: 'QQ: 123456',
        className: 'SystemTray.NormalButton',
        automationId: 'NotifyItemIcon',
        controlType: 'Button',
      },
    });
    await client.call(`${PFX}element_info`, { elementId: 'uia:rt:42-9300-1', nativeWindowHandle: 9300 });
    await assertBlockedDesktopInvoke({ elementId: 'uia:rt:42-9300-1', nativeWindowHandle: 9300 }, 'CabinetWClass tray-spoof');

    // 3e. NotifyIconOverflowWindow plain Button (without SystemTray.NormalButton + NotifyItemIcon) -> fail closed!
    await setState({
      windowObservation: { hwnd: 9301, processId: 4301, processName: 'explorer.exe', className: 'NotifyIconOverflowWindow', title: 'Overflow' },
      findResults: [{
        id: 'uia:rt:42-9301-1',
        name: 'QQ: 123456',
        className: '',
        automationId: '',
        controlType: 'Button',
      }],
    });
    await client.call(`${PFX}find`, { query: 'QQ', nativeWindowHandle: 9301 });
    await assertBlockedDesktopInvoke({ elementId: 'uia:rt:42-9301-1', nativeWindowHandle: 9301 }, 'Overflow plain Button without SystemTray/NotifyItemIcon');

    // 3f. Outline-only observation (no structured results/tree) -> fail closed!
    await setState({
      windowObservation: { hwnd: 9302, processId: 4302, processName: 'explorer.exe', className: 'Shell_TrayWnd', title: 'Taskbar' },
      tree: null,
      outline: '[uia:rt:42-9302-1] Button "QQ: 123456"',
    });
    await client.call(`${PFX}accessibility_tree`, { nativeWindowHandle: 9302 });
    await assertBlockedDesktopInvoke({ elementId: 'uia:rt:42-9302-1', nativeWindowHandle: 9302 }, 'Outline-only tray element');

    // 3g. tree.className spoof when authoritative windowObservation omits className -> fail closed!
    await setState({
      windowObservation: { hwnd: 9303, processId: 4303, processName: 'explorer.exe', title: 'Downloads' },
      tree: {
        id: 'uia:hwnd:9303',
        depth: 0,
        nativeWindowHandle: 9303,
        className: 'Shell_TrayWnd',
        controlType: 'Window',
        children: [{
          id: 'uia:rt:42-9303-1',
          depth: 1,
          name: 'QQ: 123456',
          className: 'SystemTray.NormalButton',
          automationId: 'NotifyItemIcon',
          controlType: 'Button',
        }],
      },
    });
    await client.call(`${PFX}accessibility_tree`, { nativeWindowHandle: 9303 });
    await assertBlockedDesktopInvoke({ elementId: 'uia:rt:42-9303-1', nativeWindowHandle: 9303 }, 'tree.className without authoritative windowObservation.className');

    // 3h. Same elementId with changed HWND / PID -> fail closed!
    await setState({
      windowObservation: { hwnd: 9304, processId: 4304, processName: 'explorer.exe', className: 'CabinetWClass', title: 'Downloads' },
      findResults: [{
        id: 'uia:rt:42-9202-3',
        name: 'QQ: 123456',
        className: 'SystemTray.NormalButton',
        automationId: 'NotifyItemIcon',
        controlType: 'Button',
      }],
    });
    await client.call(`${PFX}find`, { query: 'QQ', nativeWindowHandle: 9304 });
    await assertBlockedDesktopInvoke({ elementId: 'uia:rt:42-9202-3', nativeWindowHandle: 9304 }, 'Same elementId re-observed on CabinetWClass');

    // 3i. Spoofed internal _wcuVerifyTrayIcon / _wcuTrayIcon args stripped at entry -> unverified item STILL fails closed!
    await assertBlockedDesktopInvoke(
      { elementId: 'uia:rt:42-9301-1', nativeWindowHandle: 9301, _wcuVerifyTrayIcon: true, _wcuTrayIcon: { structured: true } },
      'Spoofed _wcuVerifyTrayIcon / _wcuTrayIcon on unverified item',
    );
    // And unknown targetName property is rejected by strict schema validation with zero PS dispatch.
    {
      const beforeCount = (await readMockLog(logPath)).filter(e => e.action === 'invoke').length;
      const badSchemaRes = await client.call(`${PFX}invoke`, { elementId: 'uia:rt:42-9100-1', targetName: 'payload.exe' });
      const afterCount = (await readMockLog(logPath)).filter(e => e.action === 'invoke').length;
      assert.equal(badSchemaRes.isError, true);
      assert.match(badSchemaRes.content[0].text, /^INVALID_ARGUMENTS:/);
      assert.equal(afterCount, beforeCount);
    }

    // 3j. Real File Explorer payload.exe and relative ADS with space -> fail closed!
    await setState({
      windowObservation: { hwnd: 9305, processId: 4305, processName: 'explorer.exe', className: 'CabinetWClass', title: 'Downloads' },
      findResults: [
        { id: 'uia:rt:42-9305-1', name: 'payload.exe', controlType: 'ListItem' },
        { id: 'uia:rt:42-9305-2', name: 'a.txt: data', controlType: 'ListItem' },
      ],
    });
    await client.call(`${PFX}find`, { query: 'payload', nativeWindowHandle: 9305 });
    await assertBlockedDesktopInvoke({ elementId: 'uia:rt:42-9305-1', nativeWindowHandle: 9305 }, 'Explorer payload.exe', { allowFilename: 'payload.exe' });
    await assertBlockedDesktopInvoke({ elementId: 'uia:rt:42-9305-2', nativeWindowHandle: 9305 }, 'Explorer ADS a.txt: data');

    // 3k. Stale/reconciled tray window (9100 evicted after list_windows) MUST fail closed BEFORE PS dispatch!
    await assertBlockedDesktopInvoke({ elementId: 'uia:rt:42-9100-1' }, 'Stale/reconciled tray window after list_windows eviction');

    // 3l. Re-observe live tray icon on 9100 -> cross-window mismatch MUST fail closed; live PS TOCTOU failure MUST abort with desktop/uia!
    await setState({
      windowObservation: { hwnd: 9100, processId: 4100, processName: 'explorer.exe', className: 'Shell_TrayWnd', title: 'Taskbar' },
      findResults: [{
        id: 'uia:rt:42-9100-1',
        name: 'QQ: 123456',
        className: 'SystemTray.NormalButton',
        automationId: 'NotifyItemIcon',
        controlType: 'Button',
      }],
      failLiveTrayVerify: true,
    });
    await client.call(`${PFX}find`, { query: 'QQ', nativeWindowHandle: 9100 });
    await assertBlockedDesktopInvoke({ elementId: 'uia:rt:42-9100-1', nativeWindowHandle: 9300 }, 'Cross-window nativeWindowHandle mismatch on live tray icon');

    const liveFailRes = await client.call(`${PFX}invoke`, { elementId: 'uia:rt:42-9100-1' });
    assert.equal(liveFailRes.isError, true, 'Live PS TOCTOU verify failure must abort invoke');
    assert.match(liveFailRes.content[0].text, /^WCU_APPROVAL_REQUIRED:/);
    assertNoSensitiveLeak(liveFailRes);
    const liveFailPayload = JSON.parse(liveFailRes.content[1].text);
    assert.equal(liveFailPayload.channel, 'desktop');
    assert.equal(liveFailPayload.v7?.backend, 'uia');
    assert.equal(liveFailPayload.v7?.dispatch, 'not_sent');
    assert.equal(liveFailPayload.v7?.outcome, 'rejected');
    assert.equal(liveFailPayload.v7?.recovery?.retryable, false);

    // 3m. double_click on live verified tray icon MUST still be blocked (no exemption expansion).
    const beforeDbl = (await readMockLog(logPath)).filter(e => e.action === 'double_click').length;
    const dblRes = await client.call(`${PFX}double_click`, { elementId: 'uia:rt:42-9100-1' });
    const afterDbl = (await readMockLog(logPath)).filter(e => e.action === 'double_click').length;
    assert.equal(dblRes.isError, true, 'double_click must NOT receive tray invoke exemption');
    assert.equal(afterDbl, beforeDbl, 'double_click must not dispatch to PS');
    assertNoSensitiveLeak(dblRes);
  } finally {
    await stopClient(client);
  }
} finally {
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}

// ============================================================================
// 4. PowerShell syntax + live Assert-TrayIconLiveInvoke AST execution check
// ============================================================================
{
  const ps = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';
  const uiaPath = path.resolve('scripts/windows-uia.ps1');
  const psHarness = `
$ErrorActionPreference = 'Stop'
$tokens = $null; $errs = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile('${uiaPath.replace(/'/g, "''")}', [ref]$tokens, [ref]$errs)
if ($errs.Count -gt 0) { $errs | ForEach-Object { [Console]::Error.WriteLine($_.ToString()) }; exit 1 }

# Verify Assert-TrayIconLiveInvoke runs inside "invoke" strictly BEFORE Invoke-ElementPattern and Click-At.
$src = [IO.File]::ReadAllText('${uiaPath.replace(/'/g, "''")}', [Text.Encoding]::UTF8)
$invIdx = $src.IndexOf('"invoke" {')
if ($invIdx -lt 0) { throw 'invoke handler not found' }
$invSlice = $src.Substring($invIdx, [Math]::Min(4500, $src.Length - $invIdx))
$guardPos = $invSlice.IndexOf('Assert-TrayIconLiveInvoke')
$patPos = $invSlice.IndexOf('Invoke-ElementPattern')
$clickPos = $invSlice.IndexOf('Click-At')
if ($guardPos -lt 0 -or $patPos -lt 0 -or $clickPos -lt 0 -or -not ($guardPos -lt $patPos -and $guardPos -lt $clickPos)) {
  throw "Assert-TrayIconLiveInvoke ordering invariant failed (guard=$guardPos, pat=$patPos, click=$clickPos)"
}

# Load the actual Assert-TrayIconLiveInvoke function from scripts/windows-uia.ps1 AST.
$fnAst = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Assert-TrayIconLiveInvoke' }, $true)
if ($null -eq $fnAst) { throw 'Assert-TrayIconLiveInvoke function AST not found' }
Invoke-Expression $fnAst.Extent.Text

function Invoke-Safe { param([scriptblock]$Block, $Default = $null) try { & $Block } catch { $Default } }
function Get-ControlTypeName { param($Ct) return [string]$Ct }
$script:MockRoot = @{ hwnd = [int64]9100; processId = 4100; processName = 'explorer.exe'; className = 'Shell_TrayWnd'; title = 'Taskbar' }
function Get-AuthoritativeRootWindowInfo { param([long]$Hwnd) return $script:MockRoot }

$goodEl = @{ Current = @{ ControlType = 'Button'; ClassName = 'SystemTray.NormalButton'; AutomationId = 'NotifyItemIcon' } }
# Pass case
Assert-TrayIconLiveInvoke -Element $goodEl -ElementHwnd 9100 -Kind 'default' -ExpectedHwnd 9100 -ExpectedPid 4100

# All 7 fail-closed cases must throw WCU_APPROVAL_REQUIRED:
$cases = @(
  @{ name = 'non-default-kind'; el = $goodEl; hwnd = 9100; kind = 'select'; expH = 9100; expP = 4100; root = $script:MockRoot },
  @{ name = 'wrong-hwnd'; el = $goodEl; hwnd = 9100; kind = 'default'; expH = 9999; expP = 4100; root = $script:MockRoot },
  @{ name = 'wrong-pid'; el = $goodEl; hwnd = 9100; kind = 'default'; expH = 9100; expP = 9999; root = $script:MockRoot },
  @{ name = 'non-explorer-proc'; el = $goodEl; hwnd = 9100; kind = 'default'; expH = 9100; expP = 4100; root = @{ hwnd = [int64]9100; processId = 4100; processName = 'notepad.exe'; className = 'Shell_TrayWnd' } },
  @{ name = 'cabinet-window-class'; el = $goodEl; hwnd = 9100; kind = 'default'; expH = 9100; expP = 4100; root = @{ hwnd = [int64]9100; processId = 4100; processName = 'explorer.exe'; className = 'CabinetWClass' } },
  @{ name = 'wrong-control-class'; el = @{ Current = @{ ControlType = 'Button'; ClassName = 'OtherButton'; AutomationId = 'NotifyItemIcon' } }; hwnd = 9100; kind = 'default'; expH = 9100; expP = 4100; root = $script:MockRoot },
  @{ name = 'wrong-automation-id'; el = @{ Current = @{ ControlType = 'Button'; ClassName = 'SystemTray.NormalButton'; AutomationId = 'OtherId' } }; hwnd = 9100; kind = 'default'; expH = 9100; expP = 4100; root = $script:MockRoot }
)
foreach ($c in $cases) {
  $script:MockRoot = $c.root
  $threw = $false
  try {
    Assert-TrayIconLiveInvoke -Element $c.el -ElementHwnd $c.hwnd -Kind $c.kind -ExpectedHwnd $c.expH -ExpectedPid $c.expP
  } catch {
    if ($_.Exception.Message -notmatch '^WCU_APPROVAL_REQUIRED:') { throw "Unexpected error for $($c.name): $($_.Exception.Message)" }
    $threw = $true
  }
  if (-not $threw) { throw "Case $($c.name) did NOT fail closed!" }
}
`;
  const parsed = spawnSync(ps, ['-NoProfile', '-Command', psHarness], { encoding: 'utf8', windowsHide: true });
  assert.equal(parsed.status, 0, `scripts/windows-uia.ps1 live guard check failed: ${parsed.stderr}`);
}

console.log(JSON.stringify({
  passed: true,
  suite: 'issue-241-tray-invoke-approval',
  trayClassesVerified: TRAY_CLASSES.length,
  hostMatrixVerified: true,
  mcpServerE2eVerified: true,
  psLiveGuardVerified: true,
}));
