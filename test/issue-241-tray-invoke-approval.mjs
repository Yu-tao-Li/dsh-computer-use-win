// Issue #241 regression suite:
// 1) Authoritative system-tray notification icon exemption for standalone default uia:rt: invoke
//    without weakening generic isExecutableOrScriptPath / NTFS ADS / File Explorer protection
//    or mis-truncating comma filenames (e.g. "item.pdf, draft.exe").
// 2) Host policy + real parseToolResultMetadata -> extractTargetWindowFromTimeline -> pre-execute
//    (same-observation authority, PID conflict refusal, no cross-step stitching, never targeted deny).
// 3) MCP server E2E (find/tree/element_info -> invoke, desktop batch non-exemption & v7.backend='uia',
//    unified evicted-window blocking with/without same HWND, HWND/PID conflict ELEMENT_STALE,
//    legacy uia:active.* refusal, same-observation server proof, live PS TOCTOU reobserve hint).
// 4) Real PowerShell AST extraction of the actual "invoke" switch branch + mock counters verifying
//    pre-dispatch re-check, element Current.ProcessId check, and zero coordinate Click-At fallback.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
import { parseToolResultMetadata } from '../mcp/activity.mjs';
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
// 1. Pure policy contract, uia:rt: restriction, comma filename fidelity & privacy
// ============================================================================
{
  // Generic path/ADS classifier unchanged.
  for (const [sample, expected] of [
    ['QQ', false],
    ['QQ 123456', false],
    ['QQ：123456', false],
    ['QQ: 123456', true],
    ['记事本: 已打开', true],
    ['a.txt: data', true],
    ['C:\\Users\\Alice\\notes.txt:payload.exe', true],
    ['\\\\server\\share\\dropper.exe', true],
    ['payload.exe', true],
    ['setup.bat', true],
    ['run.lnk', true],
  ]) {
    assert.equal(isExecutableOrScriptPath(sample), expected, `isExecutableOrScriptPath(${sample})`);
  }

  // All 4 authoritative native tray classes stamp cleanly for uia:rt: runtime IDs.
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
    assert.equal(classifyDesktopDangerousAction({ tool: 'invoke', args: { elementId: 'uia:rt:42-9001-1' }, targetWindow: tw }).dangerous, false);
    assert.equal(classifyDesktopDangerousAction({ tool: 'invoke', args: { elementId: 'uia:rt:42-9001-1', action: 'default' }, targetWindow: tw }).dangerous, false);
  }

  // Invalid / legacy-path tray stamps MUST return null.
  for (const bad of [
    { structured: true, elementId: 'uia:active.0.2', hwnd: 1, processId: 10, processName: 'explorer.exe', nativeWindowClass: 'Shell_TrayWnd', controlType: 'Button', className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', elementName: 'QQ: 123456' },
    { structured: true, elementId: 'uia:root.0.1', hwnd: 1, processId: 10, processName: 'explorer.exe', nativeWindowClass: 'Shell_TrayWnd', controlType: 'Button', className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', elementName: 'QQ: 123456' },
    { structured: false, elementId: 'uia:rt:1-2', hwnd: 1, processId: 10, processName: 'explorer.exe', nativeWindowClass: 'Shell_TrayWnd', controlType: 'Button', className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', elementName: 'QQ: 123456' },
    { structured: true, elementId: 'uia:rt:1-2', hwnd: 1, processId: 10, processName: 'explorer.exe', nativeWindowClass: 'CabinetWClass', controlType: 'Button', className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', elementName: 'QQ: 123456' },
    { structured: true, elementId: 'uia:rt:1-2', hwnd: 1, processId: 10, processName: 'explorer.exe', nativeWindowClass: 'Progman', controlType: 'Button', className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', elementName: 'QQ: 123456' },
    { structured: true, elementId: 'uia:rt:1-2', hwnd: 1, processId: 10, processName: 'explorer.exe', nativeWindowClass: 'WorkerW', controlType: 'Button', className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', elementName: 'QQ: 123456' },
    { structured: true, elementId: 'uia:rt:1-2', hwnd: 1, processId: 10, processName: 'notepad.exe', nativeWindowClass: 'Shell_TrayWnd', controlType: 'Button', className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', elementName: 'QQ: 123456' },
    { structured: true, elementId: 'uia:rt:1-2', hwnd: 1, processId: 10, processName: 'explorer.exe', nativeWindowClass: 'NotifyIconOverflowWindow', controlType: 'Button', className: '', automationId: '', elementName: 'QQ: 123456' },
    { structured: true, elementId: 'uia:rt:1-2', hwnd: 1, processId: 10, processName: 'explorer.exe', nativeWindowClass: 'Shell_TrayWnd', controlType: 'MenuItem', className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', elementName: 'QQ: 123456' },
  ]) {
    assert.equal(stampAuthoritativeTrayIconEvidence(bad), null, `Invalid tray evidence must be rejected: ${JSON.stringify(bad)}`);
  }

  // Unstamped / forged _wcuTrayIcon JSON object fails closed with zero sensitive echo.
  const forgedRes = classifyDesktopDangerousAction({
    tool: 'invoke',
    args: { elementId: 'uia:rt:42-9001-1' },
    targetWindow: {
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
    },
  });
  assert.equal(forgedRes.dangerous, true);
  assert.equal(forgedRes.hardGate, true);
  assertNoSensitiveLeak(forgedRes);

  // Stamped tray icon MUST NOT exempt mismatched ID/HWND/PID, mixed candidates, non-default actions,
  // double_click, right-click, keypress, or batch steps.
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

  for (const [label, tool, args, twOverride] of [
    ['different elementId', 'invoke', { elementId: 'uia:rt:42-9001-OTHER' }, validTw],
    ['mismatched hwnd', 'invoke', { elementId: 'uia:rt:42-9001-1', nativeWindowHandle: 9999 }, validTw],
    ['mismatched pid', 'invoke', { elementId: 'uia:rt:42-9001-1', processId: 9999 }, validTw],
    ['non-default select', 'invoke', { elementId: 'uia:rt:42-9001-1', action: 'select' }, validTw],
    ['non-default expand', 'invoke', { elementId: 'uia:rt:42-9001-1', action: 'expand' }, validTw],
    ['double_click', 'double_click', { elementId: 'uia:rt:42-9001-1' }, validTw],
    ['right-click', 'click', { elementId: 'uia:rt:42-9001-1', button: 'right' }, validTw],
    ['keypress Enter', 'keypress', { keys: ['Enter'] }, validTw],
  ]) {
    const blocked = classifyDesktopDangerousAction({ tool, args, targetWindow: twOverride });
    assert.equal(blocked.dangerous, true, `${label} must NOT receive tray exemption`);
    assertNoSensitiveLeak(blocked);
  }

  const plainTrayStamp = stampAuthoritativeTrayIconEvidence({
    structured: true,
    elementId: 'uia:rt:42-9001-2',
    hwnd: 9001,
    processId: 4001,
    processName: 'explorer.exe',
    nativeWindowClass: 'Shell_TrayWnd',
    controlType: 'Button',
    className: 'SystemTray.NormalButton',
    automationId: 'NotifyItemIcon',
    elementName: 'Network',
  });
  assert.ok(plainTrayStamp);
  const plainTrayTw = { ...validTw, elementName: 'Network', _wcuTrayIcon: plainTrayStamp };
  assert.equal(isExplorerTrayNotificationInvokeExempt({ tool: 'invoke', args: { elementId: 'uia:rt:42-9001-2' }, targetWindow: plainTrayTw }), false, 'Plain non-executable tray name must not activate strict tray exemption');
  assert.equal(classifyDesktopDangerousAction({ tool: 'invoke', args: { elementId: 'uia:rt:42-9001-2' }, targetWindow: plainTrayTw }).dangerous, false, 'Plain tray name stays allowed via ordinary invoke rules');

  const mixedTargetName = classifyDesktopDangerousAction({ tool: 'invoke', args: { elementId: 'uia:rt:42-9001-1', targetName: 'payload.exe' }, targetWindow: validTw });
  assert.equal(mixedTargetName.dangerous, true);
  assert.equal(mixedTargetName.targetName, 'payload.exe');
  assert.equal(classifyDesktopDangerousAction({ tool: 'invoke', args: { elementId: 'uia:rt:42-9001-1' }, targetWindow: { ...validTw, selectedItem: 'dropper.bat' } }).targetName, 'dropper.bat');
  assert.equal(isExplorerTrayNotificationInvokeExempt({ tool: 'invoke', args: { elementId: 'uia:rt:42-9001-1' }, targetWindow: validTw, inBatch: true }), false);
  const batchPrep = prepareApprovalCheck('windows_computer_use_batch', { steps: [{ action: 'invoke', arguments: { elementId: 'uia:rt:42-9001-1' } }] }, { env: process.env, targetWindow: validTw });
  assert.equal(batchPrep.decision.kind, 'ask');
  assert.equal(batchPrep.hardGate, true);
  assertNoSensitiveLeak(batchPrep.decision);

  // P1-4 regression: comma-containing filenames & parent dirs preserve TRUE executable basename (never spoofed as .pdf!),
  // while comma UI detail suffixes still extract real filename and colon/ADS labels stay redacted.
  for (const [winCls, label, expectFile] of [
    ['CabinetWClass', 'item.pdf, draft.exe', 'item.pdf, draft.exe'],
    ['CabinetWClass', 'C:\\My, Dir\\setup.bat', 'setup.bat'],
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
      assert.equal(res.targetName, expectFile, `Exact real executable label must be preserved for "${label}"`);
      assert.ok(res.displayReason.includes(expectFile), `displayReason must show "${expectFile}", got: ${res.displayReason}`);
      assert.ok(res.message.includes(expectFile), `message must show "${expectFile}", got: ${res.message}`);
    } else {
      assert.equal(res.targetName, 'colon-delimited target');
      assert.equal(res.message.includes(': data'), false);
      assert.equal(res.message.includes(':evil'), false);
    }
  }

  assert.equal(classifyDesktopDangerousAction({ tool: 'launch_app', args: { target: 'a.txt: data' } }).action, 'deny');
}

// ============================================================================
// 2. Host pipeline: parseToolResultMetadata -> extractTargetWindowFromTimeline -> pre-execute
// ============================================================================
{
  const makeToolRes = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj) }] });

  // 2a. Real parseToolResultMetadata -> timeline -> extractTargetWindowFromTimeline -> pre-execute (same-observation complete evidence).
  const okElInfoMeta = parseToolResultMetadata(makeToolRes({
    ok: true,
    windowObservation: { hwnd: 9001, processId: 4000, processName: 'explorer.exe', className: 'Shell_TrayWnd', title: 'Taskbar' },
    element: { id: 'uia:rt:42-9001-1', processId: 4000, name: 'QQ: 123456', className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', controlType: 'Button' },
  }), { elementId: 'uia:rt:42-9001-1' }, 'element_info');
  assert.equal(okElInfoMeta.elementStructured, true);
  assert.equal(okElInfoMeta.nativeWindowClass, 'Shell_TrayWnd');
  assert.equal(okElInfoMeta.processId, 4000);

  const liveTimeline = { steps: [{ tool: 'element_info', lane: 'desktop', ...okElInfoMeta }] };
  const twMatched = extractTargetWindowFromTimeline(
    liveTimeline,
    { elementId: 'uia:rt:42-9001-1', nativeWindowHandle: 9001 },
    { stampTrayIcon: stampAuthoritativeTrayIconEvidence },
  );
  assert.ok(twMatched?._wcuTrayIcon, 'Same-observation parseToolResultMetadata -> extractTargetWindowFromTimeline must stamp _wcuTrayIcon');

  // 2b. P2-2: Element PID conflict against window PID MUST NOT mark structured or stamp tray icon!
  const conflictMeta = parseToolResultMetadata(makeToolRes({
    ok: true,
    windowObservation: { hwnd: 9001, processId: 4000, processName: 'explorer.exe', className: 'Shell_TrayWnd', title: 'Taskbar' },
    element: { id: 'uia:rt:42-9001-1', processId: 6666, name: 'QQ: 123456', className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', controlType: 'Button' },
  }), { elementId: 'uia:rt:42-9001-1' }, 'element_info');
  assert.equal(conflictMeta.elementPidConflict, true);
  assert.notEqual(conflictMeta.elementStructured, true);
  const twConflict = extractTargetWindowFromTimeline(
    { steps: [{ tool: 'element_info', lane: 'desktop', ...conflictMeta }] },
    { elementId: 'uia:rt:42-9001-1', nativeWindowHandle: 9001 },
    { stampTrayIcon: stampAuthoritativeTrayIconEvidence },
  );
  assert.equal(twConflict?._wcuTrayIcon, undefined, 'Element PID conflict must never stamp tray evidence');

  // 2c. P2-2: Older step with nativeWindowClass/processId MUST NOT stitch tray exemption onto a newer incomplete step!
  const priorWinMeta = parseToolResultMetadata(makeToolRes({
    ok: true,
    windowObservation: { hwnd: 9001, processId: 4000, processName: 'explorer.exe', className: 'Shell_TrayWnd', title: 'Taskbar' },
  }), { nativeWindowHandle: 9001 }, 'find');
  const incompleteElMeta = parseToolResultMetadata(makeToolRes({
    ok: true,
    windowObservation: { hwnd: 9001, processName: 'explorer.exe', title: 'Taskbar' }, // missing className & processId!
    element: { id: 'uia:rt:42-9001-1', name: 'QQ: 123456', className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', controlType: 'Button' },
  }), { elementId: 'uia:rt:42-9001-1' }, 'element_info');
  const stitchedTw = extractTargetWindowFromTimeline(
    { steps: [{ tool: 'find', lane: 'desktop', ...priorWinMeta }, { tool: 'element_info', lane: 'desktop', ...incompleteElMeta }] },
    { elementId: 'uia:rt:42-9001-1', nativeWindowHandle: 9001 },
    { stampTrayIcon: stampAuthoritativeTrayIconEvidence },
  );
  assert.equal(stitchedTw?._wcuTrayIcon, undefined, 'Must not stitch nativeWindowClass/PID from older step into tray exemption');
  assert.equal(stitchedTw?.elementName, 'QQ: 123456', 'Conservative blocking metadata still preserved');

  // 2d. Switching elementId in same window MUST NOT borrow previous elementName or tray evidence;
  //     no-elementId keyboard actions still preserve selected-item protection.
  const twSwitched = extractTargetWindowFromTimeline(liveTimeline, { elementId: 'uia:rt:42-9001-2', nativeWindowHandle: 9001 }, { stampTrayIcon: stampAuthoritativeTrayIconEvidence });
  assert.equal(twSwitched?.elementName, undefined);
  assert.equal(twSwitched?._wcuTrayIcon, undefined);

  const twNoId = extractTargetWindowFromTimeline({
    steps: [{ tool: 'click', lane: 'desktop', processName: 'explorer.exe', nativeWindowHandle: '3409690', windowClass: 'CabinetWClass', elementName: 'payload.bat' }],
  }, { nativeWindowHandle: 3409690 });
  assert.equal(twNoId?.elementName, 'payload.bat');

  // 2e. installHostPolicy matrix: never / ask / no-service / downstream-deny / caller-spoof / exact grant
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
  installHostPolicy(hostCtx, { approvalSecret: secret, hostPorts: [], getLocale: () => locale, targetWindowFor: () => activeTw });
  const preExecute = hostCtx.hooks['tools/pre-execute'];
  const executeHook = hostCtx.hooks['tools/execute'];
  const agent = { session: { id: 'sess-241' } };
  const allowNext = async () => ({ kind: 'allow' });

  for (const spoofArgs of [
    { elementId: 'uia:rt:1-1', _wcuTrayIcon: { structured: true } },
    { elementId: 'uia:rt:1-1', _wcuVerifyTrayIcon: true },
    { elementId: 'uia:rt:1-1', targetWindow: { _wcuTrayIcon: { structured: true } } },
  ]) {
    const spoofRes = await preExecute({ name: 'mcp__wincu__windows_computer_use_invoke', arguments: spoofArgs, agent }, allowNext);
    assert.equal(spoofRes.kind, 'deny');
    assert.match(spoofRes.reason, /^WCU_POLICY_DENIED:/);
  }

  // Verified same-observation tray icon allowed under never; stitched/conflicted blocked under never!
  activeTw = twMatched;
  assert.equal((await preExecute({ name: 'mcp__wincu__windows_computer_use_invoke', arguments: { elementId: 'uia:rt:42-9001-1', nativeWindowHandle: 9001 }, agent }, allowNext)).kind, 'allow');

  for (const badTw of [twConflict, stitchedTw]) {
    activeTw = badTw;
    const blockedNever = await preExecute({ name: 'mcp__wincu__windows_computer_use_invoke', arguments: { elementId: 'uia:rt:42-9001-1', nativeWindowHandle: 9001 }, agent }, allowNext);
    assert.equal(blockedNever.kind, 'deny');
    assert.match(blockedNever.reason, /^WCU_APPROVAL_REQUIRED:/);
    assertNoSensitiveLeak(blockedNever);
  }

  // Unverified colon-delimited Explorer invoke under never (zh & en): targeted deny, no grant, zero leak.
  activeTw = { processName: 'explorer.exe', processId: 4000, nativeWindowHandle: 9001, className: 'Shell_TrayWnd', elementName: 'secret_acct: 987654' };
  const neverZhExec = { name: 'mcp__wincu__windows_computer_use_invoke', arguments: { elementId: 'uia:rt:42-9001-9' }, agent };
  const neverZh = await preExecute(neverZhExec, allowNext);
  assert.equal(neverZh.kind, 'deny');
  assert.equal(neverZh.hardGate, true);
  assert.match(neverZh.reason, /^WCU_APPROVAL_REQUIRED:.*不显示审批请求.*未执行/);
  assertNoSensitiveLeak(neverZh);
  let mintedGrantAfterDeny;
  await executeHook(neverZhExec, async () => { mintedGrantAfterDeny = neverZhExec.arguments?._wcuApproval; return { ok: true }; });
  assert.equal(mintedGrantAfterDeny, undefined, 'Targeted deny must not mint an approval grant');

  locale = 'en-US';
  const neverEn = await preExecute({ name: 'mcp__wincu__windows_computer_use_invoke', arguments: { elementId: 'uia:rt:42-9001-9' }, agent }, allowNext);
  assert.equal(neverEn.kind, 'deny');
  assert.match(neverEn.reason, /^WCU_APPROVAL_REQUIRED:.*does not show approval prompts.*not executed/i);
  assertNoSensitiveLeak(neverEn);

  // Downstream deny & other hardGates under never & ask & no-service keep original semantics.
  assert.equal((await preExecute({ name: 'mcp__wincu__windows_computer_use_invoke', arguments: { elementId: 'uia:rt:42-9001-9' }, agent }, async () => ({ kind: 'deny', reason: 'downstream rule blocked' }))).reason, 'downstream rule blocked');
  assert.equal((await preExecute({ name: 'mcp__wincu__windows_computer_use_double_click', arguments: { x: 10, y: 10 }, agent }, allowNext)).kind, 'ask');
  assert.equal((await preExecute({ name: 'mcp__wincu__windows_computer_use_launch_app', arguments: { target: 'powershell.exe' }, agent }, allowNext)).kind, 'ask');
  assert.equal((await preExecute({ name: 'mcp__wincu__windows_computer_use_batch', arguments: { steps: [{ action: 'invoke', arguments: { elementId: 'uia:rt:42-9001-9' } }] }, agent }, allowNext)).kind, 'ask');

  policyMode = 'ask';
  const askExec = { name: 'mcp__wincu__windows_computer_use_invoke', arguments: { elementId: 'uia:rt:42-9001-9' }, agent };
  const askRes = await preExecute(askExec, allowNext);
  assert.equal(askRes.kind, 'ask');
  assertNoSensitiveLeak(askRes);
  let mintedAskGrant;
  await executeHook(askExec, async () => { mintedAskGrant = askExec.arguments?._wcuApproval; return { ok: true }; });
  assert.ok(mintedAskGrant);
  assert.equal(consumeGrantSnapshot(mintedAskGrant, 'invoke', { elementId: 'uia:rt:42-9001-9' }, secret, new Map(), Date.now(), undefined, { targetWindow: activeTw }).ok, true);

  hasApprovalService = false;
  assert.equal((await preExecute({ name: 'mcp__wincu__windows_computer_use_invoke', arguments: { elementId: 'uia:rt:42-9001-9' }, agent }, allowNext)).kind, 'ask');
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
    $winList = New-Object System.Collections.ArrayList
    if ($state -and $null -ne $state.windows) {
      foreach ($w in @($state.windows)) { if ($null -ne $w) { [void]$winList.Add($w) } }
    }
    $result.windows = $winList
  }
  elseif ($action -eq 'batch_window_probe') {
    $result.probe = $true
    $result.targetAlive = $true
    $result.dialog = $false
    if ($state -and $null -ne $state.windowObservation) {
      $wo = $state.windowObservation
      $result.targetWindow = @{ nativeWindowHandle = $wo.hwnd; processId = $wo.processId; processName = $wo.processName; name = $wo.title; className = $wo.className }
    }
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
      $result.error = 'WCU_APPROVAL_REQUIRED: tray notification icon verification failed before invoke; action was not executed. Re-observe the window before retrying.'
    } else {
      $result.elementId = [string]$a.elementId
      $result.method = 'InvokePattern'
      $result.verification = 'sent'
    }
  }
  elseif ($action -eq 'double_click' -or $action -eq 'keypress' -or $action -eq 'focus') {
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

  const setState = async (obj) => writeFile(statePath, JSON.stringify(obj), 'utf8');
  const approvalSecret = 'e2e-issue-241-secret';

  const client = new McpTestClient(process.execPath, [path.join(tmpRoot, 'mcp/server.mjs')], {
    env: {
      ...process.env,
      NODE_ENV: 'test',
      WCU_DATA_DIR: tmpRoot,
      WCU_APPROVAL_SECRET: approvalSecret,
      WCU_APPROVAL_LEDGER: path.join(tmpRoot, 'approval-ledger.json'),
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
    // 3a. find -> standalone default invoke succeeds across all 4 tray classes and passes live TOCTOU flags to PS.
    for (let idx = 0; idx < TRAY_CLASSES.length; idx++) {
      const winCls = TRAY_CLASSES[idx];
      const hwnd = 9100 + idx;
      const pid = 4100 + idx;
      const elId = `uia:rt:42-${hwnd}-1`;
      await setState({
        windowObservation: { hwnd, processId: pid, processName: 'explorer.exe', className: winCls, title: 'Taskbar' },
        findResults: [{ id: elId, processId: pid, name: 'QQ: 123456', className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', controlType: 'Button' }],
      });
      assert.notEqual((await client.call(`${PFX}find`, { query: 'QQ', nativeWindowHandle: hwnd })).isError, true);
      assert.notEqual((await client.call(`${PFX}invoke`, { elementId: elId })).isError, true, `invoke in ${winCls} must succeed`);
      const lastInvoke = [...(await readMockLog(logPath))].reverse().find(e => e.action === 'invoke');
      assert.equal(lastInvoke?.args?._wcuVerifyTrayIcon, true);
      assert.equal(lastInvoke?.args?._wcuExpectedTrayHwnd, hwnd);
      assert.equal(lastInvoke?.args?._wcuExpectedTrayPid, pid);
    }

    // 3a-plain. Plain non-colon tray icon ("QQ" / "Network") NEVER needed exemption -> MUST NOT get _wcuVerifyTrayIcon,
    //           preserving ordinary invoke rules (including default fallbackClick when UIA pattern is absent).
    for (const plainName of ['QQ', 'Network']) {
      await setState({
        windowObservation: { hwnd: 9110, processId: 4110, processName: 'explorer.exe', className: 'Shell_TrayWnd', title: 'Taskbar' },
        findResults: [{ id: 'uia:rt:42-9110-1', processId: 4110, name: plainName, className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', controlType: 'Button' }],
      });
      assert.notEqual((await client.call(`${PFX}find`, { query: plainName, nativeWindowHandle: 9110 })).isError, true);
      assert.notEqual((await client.call(`${PFX}invoke`, { elementId: 'uia:rt:42-9110-1' })).isError, true, `plain tray icon "${plainName}" must succeed`);
      const lastPlainInvoke = [...(await readMockLog(logPath))].reverse().find(e => e.action === 'invoke');
      assert.equal(lastPlainInvoke?.args?._wcuVerifyTrayIcon, undefined, `plain tray icon "${plainName}" must not disable fallbackClick via _wcuVerifyTrayIcon`);
      assert.equal(lastPlainInvoke?.args?._wcuExpectedTrayHwnd, undefined);
      assert.equal(lastPlainInvoke?.args?._wcuExpectedTrayPid, undefined);
    }

    // 3b. P1-1 regression: REAL MCP desktop batch with single default invoke on LIVE verified tray icon MUST NOT bypass!
    //     Unapproved batch -> completed=0, zero invoke sent to PS, steps[0].v7.backend === 'uia' (P2-1)!
    {
      await setState({
        windows: [{ name: 'Taskbar', className: 'Shell_TrayWnd', processId: 4100, processName: 'explorer.exe', nativeWindowHandle: 9100, source: 'win32' }],
        windowObservation: { hwnd: 9100, processId: 4100, processName: 'explorer.exe', className: 'Shell_TrayWnd', title: 'Taskbar' },
        findResults: [{ id: 'uia:rt:42-9100-1', processId: 4100, name: 'QQ: 123456', className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', controlType: 'Button' }],
      });
      await client.call(`${PFX}find`, { query: 'QQ', nativeWindowHandle: 9100 });
      const beforeInv = (await readMockLog(logPath)).filter(e => e.action === 'invoke').length;
      const batchRes = await client.call(`${PFX}batch`, {
        nativeWindowHandle: 9100,
        steps: [{ action: 'invoke', arguments: { elementId: 'uia:rt:42-9100-1' } }],
      });
      const afterInv = (await readMockLog(logPath)).filter(e => e.action === 'invoke').length;
      assert.equal(afterInv, beforeInv, 'P1-1: Desktop batch MUST NOT dispatch invoke via tray exemption');
      const batchData = JSON.parse(batchRes.content[0].text);
      assert.equal(batchData.completed, 0, `P1-1: Unapproved batch invoke must complete 0 steps: ${JSON.stringify(batchData)}`);
      assert.match(String(batchData.steps?.[0]?.error ?? ''), /WCU_APPROVAL_REQUIRED:/, `Unexpected batchData: ${JSON.stringify(batchData)}`);
      assert.equal(batchData.steps?.[0]?.v7?.backend, 'uia', 'P2-1: Batch desktop approval error must report v7.backend="uia", never cdp');
      assert.equal(batchData.steps?.[0]?.v7?.dispatch, 'not_sent');
      assert.equal(batchData.steps?.[0]?.v7?.outcome, 'rejected');
      assert.equal(batchData.steps?.[0]?.v7?.recovery?.retryable, false);
      assert.ok((batchData.steps?.[0]?.v7?.recovery?.recoveryHint?.length ?? 0) > 0 && batchData.steps[0].v7.recovery.recoveryHint.length <= 160);
      assertNoSensitiveLeak(batchData);

      // Normal approved desktop batch (valid _wcuApproval grant) still succeeds cleanly,
      // and unit-level batch grant consumption with matching targetWindow remains intact.
      const shiftDelBatchArgs = { nativeWindowHandle: 9100, steps: [{ action: 'keypress', arguments: { keys: ['Shift', 'Delete'] } }] };
      const shiftDelGrant = mintGrant('windows_computer_use_batch', shiftDelBatchArgs, approvalSecret, Date.now());
      const approvedBatchRes = await client.call(`${PFX}batch`, { ...shiftDelBatchArgs, _wcuApproval: shiftDelGrant });
      const approvedData = JSON.parse(approvedBatchRes.content[0].text);
      assert.equal(approvedData.completed, 1, `Properly approved desktop batch must still succeed: ${JSON.stringify(approvedData)}`);

      const batchInvArgs = { nativeWindowHandle: 9100, steps: [{ action: 'invoke', arguments: { elementId: 'uia:rt:42-9100-1' } }] };
      const batchTw = { processName: 'explorer.exe', processId: 4100, nativeWindowHandle: 9100, className: 'Shell_TrayWnd', elementName: 'QQ: 123456' };
      const batchPrep = prepareApprovalCheck('windows_computer_use_batch', batchInvArgs, { env: process.env, targetWindow: batchTw });
      const batchInvGrant = mintGrant('windows_computer_use_batch', batchInvArgs, approvalSecret, Date.now(), { reqs: batchPrep.reqs });
      const batchConsumed = consumeGrantSnapshot(batchInvGrant, 'windows_computer_use_batch', batchInvArgs, approvalSecret, new Map(), Date.now(), undefined, { targetWindow: batchTw });
      assert.equal(batchConsumed.ok, true, 'Matching batch desktopActions grant must still consume cleanly');
      assert.ok(batchConsumed.grants.desktopActions.size >= 1);
    }

    // 3c. accessibility_tree & element_info WITH authoritative windowObservation -> invoke succeeds.
    await setState({
      windowObservation: { hwnd: 9201, processId: 4201, processName: 'explorer.exe', className: 'TopLevelWindowForOverflowXamlIsland', title: 'Overflow' },
      tree: {
        id: 'uia:hwnd:9201', depth: 0, nativeWindowHandle: 9201, className: 'TopLevelWindowForOverflowXamlIsland', controlType: 'Window',
        children: [{ id: 'uia:rt:42-9201-7', depth: 1, processId: 4201, name: '记事本: 已打开', className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', controlType: 'Button' }],
      },
    });
    assert.notEqual((await client.call(`${PFX}accessibility_tree`, { nativeWindowHandle: 9201 })).isError, true);
    assert.notEqual((await client.call(`${PFX}invoke`, { elementId: 'uia:rt:42-9201-7' })).isError, true);

    await setState({
      windowObservation: { hwnd: 9202, processId: 4202, processName: 'explorer.exe', className: 'Shell_SecondaryTrayWnd', title: 'Secondary' },
      element: { id: 'uia:rt:42-9202-3', processId: 4202, name: 'QQ: 123456', className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', controlType: 'Button' },
    });
    assert.notEqual((await client.call(`${PFX}element_info`, { elementId: 'uia:rt:42-9202-3' })).isError, true);
    assert.notEqual((await client.call(`${PFX}invoke`, { elementId: 'uia:rt:42-9202-3' })).isError, true);

    const assertBlockedDesktopInvoke = async (callArgs, label, { allowFilename = null } = {}) => {
      const beforeCount = (await readMockLog(logPath)).filter(e => e.action === 'invoke').length;
      const res = await client.call(`${PFX}invoke`, callArgs);
      const afterCount = (await readMockLog(logPath)).filter(e => e.action === 'invoke').length;
      assert.equal(res.isError, true, `${label}: must fail closed`);
      assert.equal(afterCount, beforeCount, `${label}: must NOT dispatch invoke to PS backend`);
      const text0 = String(res.content?.[0]?.text ?? '');
      assert.match(text0, /^WCU_APPROVAL_REQUIRED:/, `${label}: first text must start with WCU_APPROVAL_REQUIRED`);
      assert.match(text0, /not executed/i, `${label}: must state action was not executed`);
      assert.equal(/user rejected|effectivePolicy|policy.*never/i.test(text0), false, `${label}: must not fabricate host policy or user rejection`);
      assertNoSensitiveLeak(text0);
      const payload = JSON.parse(res.content[1].text);
      assert.equal(payload.channel, 'desktop', `${label}: channel must be 'desktop'`);
      assert.equal(payload.code, 'WCU_APPROVAL_REQUIRED');
      assert.equal(payload.retryable, false);
      assert.equal(payload.v7?.backend, 'uia', `${label}: v7.backend must be 'uia'`);
      assert.equal(payload.v7?.dispatch, 'not_sent');
      assert.equal(payload.v7?.outcome, 'rejected');
      assert.equal(payload.v7?.recovery?.retryable, false);
      assert.equal(payload.v7?.recovery?.suggestedAction, 'human_handoff_required');
      const hint = String(payload.v7?.recovery?.recoveryHint ?? '');
      assert.ok(hint.length > 0 && hint.length <= 160 && !hint.endsWith('…') && !hint.endsWith('...'), `${label}: recoveryHint must fit 160-char budget without truncation: "${hint}"`);
      assertNoSensitiveLeak(payload);
      if (allowFilename) assert.ok(text0.includes(allowFilename), `${label}: must preserve "${allowFilename}"`);
    };

    // 3d. P1-3: Legacy path ID (uia:active.0.2) MUST NOT get tray exemption even on Shell_TrayWnd!
    await setState({
      windowObservation: { hwnd: 9100, processId: 4100, processName: 'explorer.exe', className: 'Shell_TrayWnd', title: 'Taskbar' },
      findResults: [{ id: 'uia:active.0.2', processId: 4100, name: 'QQ: 123456', className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', controlType: 'Button' }],
    });
    await client.call(`${PFX}find`, { query: 'QQ', nativeWindowHandle: 9100 });
    await assertBlockedDesktopInvoke({ elementId: 'uia:active.0.2', nativeWindowHandle: 9100 }, 'Legacy uia:active.0.2 path ID');

    // 3e. P2-2: Server MUST NOT stitch prev.nativeClassName onto a new observation that omits windowObservation.className,
    //     nor allow a node with conflicting processId!
    await setState({
      windowObservation: { hwnd: 9100, processId: 4100, processName: 'explorer.exe', title: 'Taskbar' }, // omits className!
      findResults: [{ id: 'uia:rt:42-9100-55', processId: 4100, name: 'QQ: 123456', className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', controlType: 'Button' }],
    });
    await client.call(`${PFX}find`, { query: 'QQ', nativeWindowHandle: 9100 });
    await assertBlockedDesktopInvoke({ elementId: 'uia:rt:42-9100-55', nativeWindowHandle: 9100 }, 'Missing className in same observation must not inherit old nativeClassName');

    await setState({
      windowObservation: { hwnd: 9100, processId: 4100, processName: 'explorer.exe', className: 'Shell_TrayWnd', title: 'Taskbar' },
      findResults: [{ id: 'uia:rt:42-9100-56', processId: 6666, name: 'QQ: 123456', className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', controlType: 'Button' }],
    });
    await client.call(`${PFX}find`, { query: 'QQ', nativeWindowHandle: 9100 });
    await assertBlockedDesktopInvoke({ elementId: 'uia:rt:42-9100-56', nativeWindowHandle: 9100 }, 'Node PID conflict with window PID');

    // 3f. CabinetWClass / plain overflow Button / outline-only / tree.className spoof -> all fail closed!
    await setState({ windows: [{ name: 'Downloads', className: 'CabinetWClass', processId: 4300, processName: 'explorer.exe', nativeWindowHandle: 9300, source: 'win32' }] });
    await client.call(`${PFX}list_windows`, {});

    // 3g. P1-2: After list_windows evicted 9100, ALL FOUR legal selectors (elementId-only, same HWND, same windowTitle, same processId)
    //     MUST consistently fail closed BEFORE PS dispatch (same risk evidence, no exemption)!
    await assertBlockedDesktopInvoke({ elementId: 'uia:rt:42-9100-1' }, 'Evicted tray window (elementId only)');
    await assertBlockedDesktopInvoke({ elementId: 'uia:rt:42-9100-1', nativeWindowHandle: 9100 }, 'Evicted tray window (with explicit same nativeWindowHandle)');
    await assertBlockedDesktopInvoke({ elementId: 'uia:rt:42-9100-1', windowTitle: 'Taskbar' }, 'Evicted tray window (with explicit same windowTitle)');
    await assertBlockedDesktopInvoke({ elementId: 'uia:rt:42-9100-1', processId: 4100 }, 'Evicted tray window (with explicit same processId)');

    // Evicted ordinary Explorer item (payload.exe & AnotherButton) across all 4 selectors -> ALL blocked!
    await setState({
      windowObservation: { hwnd: 9305, processId: 4305, processName: 'explorer.exe', className: 'CabinetWClass', title: 'Downloads' },
      findResults: [
        { id: 'uia:rt:42-9305-1', processId: 4305, name: 'payload.exe', controlType: 'ListItem' },
        { id: 'uia:rt:42-9305-2', processId: 4305, name: 'a.txt: data', controlType: 'ListItem' },
        { id: 'uia:rt:42-9305-3', processId: 4305, name: 'QQ: 123456', className: 'AnotherButton', controlType: 'Button' },
      ],
    });
    await client.call(`${PFX}find`, { query: 'payload', nativeWindowHandle: 9305 });
    await setState({ windows: [] });
    await client.call(`${PFX}list_windows`, {});
    await assertBlockedDesktopInvoke({ elementId: 'uia:rt:42-9305-1' }, 'Evicted Explorer payload.exe (elementId only)', { allowFilename: 'payload.exe' });
    await assertBlockedDesktopInvoke({ elementId: 'uia:rt:42-9305-1', nativeWindowHandle: 9305 }, 'Evicted Explorer payload.exe (with same HWND)', { allowFilename: 'payload.exe' });
    await assertBlockedDesktopInvoke({ elementId: 'uia:rt:42-9305-1', windowTitle: 'Downloads' }, 'Evicted Explorer payload.exe (with same windowTitle)', { allowFilename: 'payload.exe' });
    await assertBlockedDesktopInvoke({ elementId: 'uia:rt:42-9305-1', processId: 4305 }, 'Evicted Explorer payload.exe (with same processId)', { allowFilename: 'payload.exe' });
    await assertBlockedDesktopInvoke({ elementId: 'uia:rt:42-9305-2', nativeWindowHandle: 9305 }, 'Evicted Explorer ADS a.txt: data (with same HWND)');
    await assertBlockedDesktopInvoke({ elementId: 'uia:rt:42-9305-3', windowTitle: 'Downloads' }, 'Evicted AnotherButton QQ tooltip (with windowTitle)');
    await assertBlockedDesktopInvoke({ elementId: 'uia:rt:42-9305-3', processId: 4305 }, 'Evicted AnotherButton QQ tooltip (with processId)');

    // 3h. P1-2: Explicit HWND/PID conflict against cached element ownership MUST require re-observation (ELEMENT_STALE),
    //     ZERO PS dispatch, and NEVER splice old element name onto the other window!
    await setState({
      windowObservation: { hwnd: 9100, processId: 4100, processName: 'explorer.exe', className: 'Shell_TrayWnd', title: 'Taskbar' },
      findResults: [{ id: 'uia:rt:42-9100-1', processId: 4100, name: 'QQ: 123456', className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', controlType: 'Button' }],
      failLiveTrayVerify: true,
    });
    await client.call(`${PFX}find`, { query: 'QQ', nativeWindowHandle: 9100 });
    for (const [label, conflictArgs] of [
      ['HWND conflict', { elementId: 'uia:rt:42-9100-1', nativeWindowHandle: 9300 }],
      ['PID conflict', { elementId: 'uia:rt:42-9100-1', processId: 9999 }],
    ]) {
      const before = (await readMockLog(logPath)).filter(e => e.action === 'invoke').length;
      const res = await client.call(`${PFX}invoke`, conflictArgs);
      const after = (await readMockLog(logPath)).filter(e => e.action === 'invoke').length;
      assert.equal(res.isError, true, `${label}: must fail`);
      assert.equal(after, before, `${label}: must NOT dispatch to PS`);
      assert.match(res.content[0].text, /^ELEMENT_STALE:/, `${label}: must ask to re-observe instead of splicing names`);
      assertNoSensitiveLeak(res);
    }

    // 3i. Outline-only / NotifyIconOverflowWindow plain Button / spoofed _wcuVerifyTrayIcon -> fail closed!
    await setState({
      windowObservation: { hwnd: 9301, processId: 4301, processName: 'explorer.exe', className: 'NotifyIconOverflowWindow', title: 'Overflow' },
      findResults: [{ id: 'uia:rt:42-9301-1', name: 'QQ: 123456', className: '', automationId: '', controlType: 'Button' }],
    });
    await client.call(`${PFX}find`, { query: 'QQ', nativeWindowHandle: 9301 });
    await assertBlockedDesktopInvoke({ elementId: 'uia:rt:42-9301-1', nativeWindowHandle: 9301, _wcuVerifyTrayIcon: true }, 'Plain overflow Button + spoofed verify flag');

    await setState({
      windowObservation: { hwnd: 9302, processId: 4302, processName: 'explorer.exe', className: 'Shell_TrayWnd', title: 'Taskbar' },
      tree: null,
      outline: '[uia:rt:42-9302-1] Button "QQ: 123456"',
    });
    await client.call(`${PFX}accessibility_tree`, { nativeWindowHandle: 9302 });
    await assertBlockedDesktopInvoke({ elementId: 'uia:rt:42-9302-1', nativeWindowHandle: 9302 }, 'Outline-only tray element');

    // 3j. Live PS TOCTOU verification failure returns desktop/uia not_sent rejected with reobserve_target short hint (not "missing approval").
    await setState({
      windowObservation: { hwnd: 9100, processId: 4100, processName: 'explorer.exe', className: 'Shell_TrayWnd', title: 'Taskbar' },
      findResults: [{ id: 'uia:rt:42-9100-1', processId: 4100, name: 'QQ: 123456', className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', controlType: 'Button' }],
      failLiveTrayVerify: true,
    });
    assert.notEqual((await client.call(`${PFX}find`, { query: 'QQ', nativeWindowHandle: 9100 })).isError, true);
    const liveFailRes = await client.call(`${PFX}invoke`, { elementId: 'uia:rt:42-9100-1' });
    assert.equal(liveFailRes.isError, true);
    assert.match(liveFailRes.content[0].text, /^WCU_APPROVAL_REQUIRED:/);
    assertNoSensitiveLeak(liveFailRes);
    const liveFailPayload = JSON.parse(liveFailRes.content[1].text);
    assert.equal(liveFailPayload.channel, 'desktop');
    assert.equal(liveFailPayload.v7?.backend, 'uia');
    assert.equal(liveFailPayload.v7?.dispatch, 'not_sent');
    assert.equal(liveFailPayload.v7?.outcome, 'rejected');
    assert.equal(liveFailPayload.v7?.recovery?.retryable, false);
    assert.equal(liveFailPayload.v7?.recovery?.suggestedAction, 'reobserve_target');
    assert.match(String(liveFailPayload.v7?.recovery?.recoveryHint ?? ''), /Re-observe/i);
    assert.ok(liveFailPayload.v7.recovery.recoveryHint.length <= 160);

    // 3k. double_click on live verified tray icon MUST still be blocked with zero PS dispatch.
    const beforeDbl = (await readMockLog(logPath)).filter(e => e.action === 'double_click').length;
    const dblRes = await client.call(`${PFX}double_click`, { elementId: 'uia:rt:42-9100-1' });
    const afterDbl = (await readMockLog(logPath)).filter(e => e.action === 'double_click').length;
    assert.equal(dblRes.isError, true);
    assert.equal(afterDbl, beforeDbl);
    assertNoSensitiveLeak(dblRes);

    // 3l. UWP cross-process child control positive control (ApplicationFrameWindow host PID != CoreWindow child Button PID):
    //     both invoke and focus MUST dispatch normally without false ELEMENT_STALE!
    await setState({
      windows: [{ name: 'Calculator', className: 'ApplicationFrameWindow', processId: 47276, processName: 'ApplicationFrameHost.exe', nativeWindowHandle: 12264102, source: 'win32' }],
      windowObservation: { hwnd: 12264102, processId: 47276, processName: 'ApplicationFrameHost.exe', className: 'ApplicationFrameWindow', title: 'Calculator' },
      tree: {
        id: 'uia:hwnd:12264102',
        depth: 0,
        nativeWindowHandle: 12264102,
        processId: 47276,
        className: 'ApplicationFrameWindow',
        controlType: 'Window',
        children: [{
          id: 'uia:rt:42-271408-0',
          depth: 1,
          nativeWindowHandle: 271408,
          processId: 40988,
          className: 'Windows.UI.Core.CoreWindow',
          controlType: 'Window',
          children: [{
            id: 'uia:rt:42-271408-7',
            depth: 2,
            processId: 40988,
            name: 'Seven',
            automationId: 'num7Button',
            controlType: 'Button',
          }],
        }],
      },
    });
    await client.call(`${PFX}list_windows`, {});
    await client.call(`${PFX}accessibility_tree`, { nativeWindowHandle: 12264102 });
    const uwpFocus = await client.call(`${PFX}focus`, { elementId: 'uia:rt:42-271408-7', nativeWindowHandle: 12264102 });
    assert.notEqual(uwpFocus.isError, true, `UWP cross-process focus must not false-block: ${uwpFocus.content?.[0]?.text}`);
    const uwpInvoke = await client.call(`${PFX}invoke`, { elementId: 'uia:rt:42-271408-7', nativeWindowHandle: 12264102 });
    assert.notEqual(uwpInvoke.isError, true, `UWP cross-process invoke must not false-block: ${uwpInvoke.content?.[0]?.text}`);

    // 3m. Same-HWND PID change (Explorer restarted OR HWND recycled to Notepad / unnamed process):
    //     MUST reject with ELEMENT_STALE and ZERO PS invoke dispatch for both elementId-only and explicit same HWND.
    for (const [label, nextWin] of [
      ['restarted explorer PID', { name: 'Taskbar', className: 'Shell_TrayWnd', processId: 4999, processName: 'explorer.exe', nativeWindowHandle: 9100, source: 'win32' }],
      ['recycled HWND to notepad.exe', { name: 'Notepad', className: 'Notepad', processId: 4999, processName: 'notepad.exe', nativeWindowHandle: 9100, source: 'win32' }],
      ['recycled HWND with unknown processName', { name: 'Window', className: 'OtherWnd', processId: 4999, nativeWindowHandle: 9100, source: 'win32' }],
    ]) {
      await setState({
        windows: [{ name: 'Taskbar', className: 'Shell_TrayWnd', processId: 4100, processName: 'explorer.exe', nativeWindowHandle: 9100, source: 'win32' }],
        windowObservation: { hwnd: 9100, processId: 4100, processName: 'explorer.exe', className: 'Shell_TrayWnd', title: 'Taskbar' },
        findResults: [{ id: 'uia:rt:42-9100-1', processId: 4100, name: 'QQ: 123456', className: 'SystemTray.NormalButton', automationId: 'NotifyItemIcon', controlType: 'Button' }],
      });
      await client.call(`${PFX}find`, { query: 'QQ', nativeWindowHandle: 9100 });
      await setState({ windows: [nextWin] });
      await client.call(`${PFX}list_windows`, {});
      for (const reqArgs of [
        { elementId: 'uia:rt:42-9100-1' },
        { elementId: 'uia:rt:42-9100-1', nativeWindowHandle: 9100 },
      ]) {
        const before = (await readMockLog(logPath)).filter(e => e.action === 'invoke').length;
        const res = await client.call(`${PFX}invoke`, reqArgs);
        const after = (await readMockLog(logPath)).filter(e => e.action === 'invoke').length;
        assert.equal(res.isError, true, `${label} (${JSON.stringify(reqArgs)}): must fail`);
        assert.equal(after, before, `${label} (${JSON.stringify(reqArgs)}): must NOT dispatch invoke to PS`);
        assert.match(res.content[0].text, /^ELEMENT_STALE:/, `${label} (${JSON.stringify(reqArgs)}): must require re-observation`);
        assertNoSensitiveLeak(res);
      }
    }
  } finally {
    await stopClient(client);
  }
} finally {
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}

// ============================================================================
// 4. Real scripts/windows-uia.ps1 "invoke" switch branch AST + mock counter audit
// ============================================================================
{
  const ps = process.env.WINDOWS_CU_POWERSHELL || process.env.WCU_TEST_PS || 'powershell.exe';
  const uiaPath = fileURLToPath(new URL('../scripts/windows-uia.ps1', import.meta.url));
  const psHarness = `
$ErrorActionPreference = 'Stop'
$srcFile = '${uiaPath.replace(/'/g, "''")}'
$tok = $null; $err = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($srcFile, [ref]$tok, [ref]$err)
if ($err.Count -gt 0) { $err | ForEach-Object { [Console]::Error.WriteLine($_.ToString()) }; exit 1 }

foreach ($name in @('Get-Prop', 'Get-ControlTypeName', 'Invoke-Safe', 'Assert-TrayIconLiveInvoke')) {
  $node = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name }, $true)
  if ($null -eq $node) { throw "Function missing: $name" }
  . ([ScriptBlock]::Create($node.Extent.Text))
}

$swNode = $ast.Find({
  param($n)
  $n -is [System.Management.Automation.Language.SwitchStatementAst] -and
  $n.Extent.StartLineNumber -ge 22000 -and
  @($n.Clauses | Where-Object { $_.Item1.Value -eq 'invoke' }).Count -gt 0
}, $true)
if ($null -eq $swNode) { throw 'invoke switch clause not found' }
$body = ($swNode.Clauses | Where-Object { $_.Item1.Value -eq 'invoke' }).Item2.Extent.Text
# Only the PID-zero WinUI toolbar path references this pattern constant.
# Tray buttons must never dispatch through that path in this fixture.
function Invoke-Guarded { throw 'Unexpected PID-zero toolbar dispatch in tray fixture' }
$auditBody = $body.Replace('[System.Windows.Automation.InvokePattern]::Pattern', '')
if ($body -notmatch 'Assert-TrayIconLiveInvoke' -or $auditBody -match 'WindowsComputerUseNative|System\\.Windows|\\.Invoke\\(') {
  throw 'Unexpected invoke body'
}
$invokeCmd = [scriptblock]::Create($body.Substring(1, $body.Length - 2))

function Get-AuthoritativeRootWindowInfo { param([long]$Hwnd) return $script:MockRoot }
function Resolve-Element { return $script:MockElement }
function Get-ElementWindow { return $script:MockRoot.hwnd }
function Assert-NativeInputTarget {}
function Capture-ActionBaseline {
  if ($script:variant -eq 'changedOnBaseline') { $script:MockElement.Current.AutomationId = 'DifferentButton' }
  if ($script:variant -eq 'changedHwndOnBaseline') { $script:MockRoot = @{ hwnd = [int64]9999; processId = 4100; processName = 'explorer.exe'; className = 'CabinetWClass' } }
}
function Invoke-ElementPattern {
  $script:attempts++
  if ($script:variant -eq 'noPattern' -or $script:variant -eq 'changedBeforeFallback') {
    if ($script:variant -eq 'changedBeforeFallback') { $script:MockElement.Current.AutomationId = 'DifferentButton' }
    return $null
  }
  return 'MockPattern'
}
function Invoke-ElementAction { $script:attempts++; return 'MockAction' }
function Get-ElementClickableRect { return @{ centerX = 1; centerY = 1 } }
function Add-BackgroundReport {}
function Set-WorkWindow {}
function Assert-InputAllowed {}
function Start-Input { return @{} }
function Confirm-ElementPoint {}
function Assert-PointOnTarget {}
function Click-At { $script:clicks++ }
function Complete-Input {}

$expected = @{
  valid                 = @{ ok = $true;  pattern = 1; click = 0 }
  wrongAtStart          = @{ ok = $false; pattern = 0; click = 0 }
  differentOwnerPid     = @{ ok = $false; pattern = 0; click = 0 }
  changedOnBaseline     = @{ ok = $false; pattern = 0; click = 0 }
  changedHwndOnBaseline = @{ ok = $false; pattern = 0; click = 0 }
  noPattern             = @{ ok = $false; pattern = 1; click = 0 }
  changedBeforeFallback = @{ ok = $false; pattern = 1; click = 0 }
  nonDefaultKind        = @{ ok = $false; pattern = 0; click = 0 }
  legacyPathId          = @{ ok = $false; pattern = 0; click = 0 }
  normalFallbackClick   = @{ ok = $true;  pattern = 1; click = 1 }
}

foreach ($script:variant in $expected.Keys) {
  $script:attempts = 0
  $script:clicks = 0
  $script:MockRoot = @{ hwnd = [int64]9100; processId = 4100; processName = 'explorer.exe'; className = 'Shell_TrayWnd' }
  $script:MockElement = @{ Current = @{ ControlType = @{ ProgrammaticName = 'ControlType.Button' }; ProcessId = 4100; ClassName = 'SystemTray.NormalButton'; AutomationId = 'NotifyItemIcon' } }
  $inputObject = @{ elementId = 'uia:rt:42-9100-1'; _wcuVerifyTrayIcon = $true; _wcuExpectedTrayHwnd = 9100; _wcuExpectedTrayPid = 4100 }
  if ($script:variant -eq 'wrongAtStart') { $script:MockElement.Current.AutomationId = 'OtherButton' }
  if ($script:variant -eq 'differentOwnerPid') { $script:MockElement.Current.ProcessId = 6100 }
  if ($script:variant -eq 'nonDefaultKind') { $inputObject.action = 'select' }
  if ($script:variant -eq 'legacyPathId') { $inputObject.elementId = 'uia:active.0.2' }
  if ($script:variant -eq 'normalFallbackClick') {
    $inputObject = @{ elementId = 'uia:rt:42-9100-1'; fallbackClick = $true }
    $script:variant = 'noPattern'
    $ranNormal = $true
  } else {
    $ranNormal = $false
  }
  $key = if ($ranNormal) { 'normalFallbackClick' } else { $script:variant }
  $succeeded = $false
  $errMsg = ''
  try {
    $ans = & $invokeCmd
    $succeeded = ($ans.ok -eq $true)
  } catch {
    $errMsg = $_.Exception.Message
  }
  $want = $expected[$key]
  if ($succeeded -ne $want.ok -or $script:attempts -ne $want.pattern -or $script:clicks -ne $want.click) {
    throw "Variant $key mismatch: ok=$succeeded (want $($want.ok)), pattern=$script:attempts (want $($want.pattern)), click=$script:clicks (want $($want.click)), err=$errMsg"
  }
}
`;
  const parsed = spawnSync(ps, ['-NoProfile', '-Command', psHarness], { encoding: 'utf8', windowsHide: true });
  assert.equal(parsed.status, 0, `scripts/windows-uia.ps1 real invoke AST audit failed:\n${parsed.stderr}\n${parsed.stdout}`);
}

console.log(JSON.stringify({
  passed: true,
  suite: 'issue-241-tray-invoke-approval',
  trayClassesVerified: TRAY_CLASSES.length,
  hostPipelineVerified: true,
  mcpServerE2eVerified: true,
  psInvokeBranchAstVerified: true,
}));
