// W5-06 comprehensive acceptance & adversarial suite:
// 1. 7-signal UiaSelectorBundle, stability scoring (WinForms/numeric ID penalties, PII/path scrubbing) & candidate matching
// 2. Desktop 6-gate read-only UIA self-healing (write block, readonly_nav, window boundary, budget, runtimeId conflict, live recheck)
// 3. Desktop & mixed browser+desktop turn-trace compilation to v2 drafts, $artifact:download_N linking, R2-01/R2-06 preservation
// 4. Desktop app key normalization (WPS #et/#wpp/#wps + UWP ApplicationFrameHost unwrapping), mixed dual-anchor recall & zero-pollution guard

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import * as learning from '../mcp/experience.mjs';
import {
  LEARNED_INDEX_VERSION,
  applyLearnedRecallPreStep,
  buildWorkflowEntry,
  formatRecallContext,
  hasEnabledItems,
  matchLearnedCandidates,
  matchWorkflowsForApp,
  normalizeDesktopAppKey,
  syncLearnedIndex
} from '../mcp/learned-index.mjs';
import {
  buildSelectorBundle,
  buildUiaSelectorBundle,
  buildWindowTitlePattern,
  compressRecordedSteps,
  isDynamicUiaAutomationId,
  matchUiaCandidate,
  normalizeDesktopClassName,
  scoreSelectorStability,
  scoreUiaSelectorStability
} from '../mcp/selector-bundle.mjs';
import {
  appendDriftLog,
  attemptReadOnlySelfHeal,
  classifyStepSafety,
  evaluateUiaHealing,
  readDriftLogs
} from '../mcp/workflow-healing.mjs';
import {
  FORBIDDEN_ARTIFACT_EXTENSIONS,
  SAFE_DESKTOP_TRACE_KEYS,
  SAFE_TRACE_KEYS,
  WORKFLOWS_ROUTE,
  compileTurnTraceToDraft,
  createWorkflowHttpHandler,
  readRedactedTurnTrace
} from '../mcp/workflow-http.mjs';

const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-v7-w5-mixed-'));
const casesDir = path.join(tmpRoot, 'test-cases');
const expDir = path.join(tmpRoot, 'experience');
const indexFile = path.join(tmpRoot, 'learned-index.json');
const controlDir = path.join(tmpRoot, 'control');
await mkdir(controlDir, { recursive: true });

const env = {
  ...process.env,
  WCU_TEST_CASE_DIR: casesDir,
  WCU_EXPERIENCE_DIR: expDir,
  WCU_LEARNED_INDEX_FILE: indexFile,
  WCU_CONTROL_DIR: controlDir
};

const report = {};

try {
  // =========================================================================
  // PART 1: 7-signal UiaSelectorBundle, stability scoring & candidate matching
  // =========================================================================
  {
    // Browser SelectorBundle remains 100% intact
    const webBundle = buildSelectorBundle([
      { strategy: 'testAttr', expr: '[data-testid="export-btn"]', unique: true },
      { strategy: 'aria', expr: 'aria/Export[role="button"]', unique: true }
    ]);
    assert.equal(webBundle.entries[0].strategy, 'testAttr');
    assert.ok(scoreSelectorStability('[data-testid="export-btn"]').score >= 90);

    // Rich 7-signal desktop UIA bundle with path & PII scrubbing
    const excelBundle = buildUiaSelectorBundle({
      windowSpec: {
        processName: 'C:\\Program Files\\Microsoft Office\\root\\Office16\\EXCEL.EXE',
        windowClass: 'XLMAIN',
        windowTitle: 'C:\\Users\\Alice\\Desktop\\2026Q4_alice@corp.com_报销.xlsx - Excel',
        frameworkId: 'Win32'
      },
      automationId: 'FromTextCsv',
      controlType: 'Button',
      name: '从文本/CSV (&T)',
      className: 'NetUIRibbonButton',
      ancestorSig: [
        { controlType: 'TabItem', name: '数据' },
        { controlType: 'Group', automationId: 'GroupGetTransformData', name: '获取和转换数据' }
      ],
      patterns: ['InvokePattern', 'LegacyIAccessible'],
      normalizedRect: [0.14234, 0.08512, 0.048, 0.062],
      value: 'MUST_NEVER_BE_CAPTURED'
    });

    assert.equal(excelBundle.version, 1);
    assert.equal(excelBundle.surface, 'desktop');
    assert.equal(excelBundle.windowSpec.processName, 'excel');
    assert.equal(excelBundle.windowSpec.windowClass, 'XLMAIN');
    assert.deepEqual(excelBundle.windowSpec.titlePattern, { mode: 'endsWith', pattern: ' - Excel' });
    assert.equal(excelBundle.windowSpec.frameworkId, 'Win32');
    assert.equal(excelBundle.signals.automationId, 'FromTextCsv');
    assert.equal(excelBundle.signals.controlType, 'Button');
    assert.equal(excelBundle.signals.name, '从文本/CSV');
    assert.equal(excelBundle.signals.className, 'NetUIRibbonButton');
    assert.equal(excelBundle.signals.ancestorSig.length, 2);
    assert.deepEqual(excelBundle.signals.patterns, ['Invoke', 'LegacyIAccessible']);
    assert.deepEqual(excelBundle.signals.normalizedRect, [0.1423, 0.0851, 0.048, 0.062]);
    assert.equal(excelBundle.stability, 'high');
    assert.equal(excelBundle.fragile, false);
    assert.ok(excelBundle.bestScore >= 90);
    assert.equal(excelBundle.entries[0].strategy, 'uia_aid_scoped');

    // Zero raw `value` key & zero local path / PII anywhere in serialized bundle
    const excelJson = JSON.stringify(excelBundle);
    assert.doesNotMatch(excelJson, /"value"\s*:/, 'UiaSelectorBundle must NEVER emit a "value" property');
    for (const forbidden of ['MUST_NEVER_BE_CAPTURED', 'C:\\\\Users', 'C:\\\\Program Files', 'Alice', 'alice@corp.com']) {
      assert.equal(excelJson.includes(forbidden), false, `Bundle leaked forbidden fragment: ${forbidden}`);
    }

    // PII & local path scrubbing in control name, ancestorSig, and raw window titles
    const piiBundle = buildUiaSelectorBundle({
      processName: 'myapp.exe',
      windowTitle: 'D:\\Private\\13812345678\\secret.docx',
      controlType: 'Button',
      name: '联系 bob@example.org 或 13812345678 打开 \\\\fileserver\\finance\\q4.xlsx',
      ancestorSig: [
        { controlType: 'Pane', name: '11010519491231002X' },
        { controlType: 'Group', name: '4111-1111-1111-1111' }
      ]
    });
    const piiJson = JSON.stringify(piiBundle);
    for (const secret of ['D:\\\\Private', '13812345678', 'bob@example.org', 'fileserver', '11010519491231002X', '4111-1111-1111-1111']) {
      assert.equal(piiJson.includes(secret), false, `PII/path leaked into UiaSelectorBundle: ${secret}`);
    }
    assert.equal(piiBundle.windowSpec.titlePattern, undefined, 'Pure path/PII title must be stripped completely');

    // Password / structuralOnly mode strips control name & ancestor names
    const pwBundle = buildUiaSelectorBundle({
      processName: 'wechat.exe',
      windowClass: 'WeChatLoginWndForPC',
      controlType: 'Edit',
      name: '请输入登录密码',
      className: 'Edit',
      ancestorSig: [{ controlType: 'Pane', automationId: 'LoginForm', name: '登录表单' }],
      patterns: ['Value'],
      isPassword: true
    });
    assert.equal(pwBundle.structuralOnly, true);
    assert.equal(pwBundle.signals.name, undefined);
    assert.equal(pwBundle.signals.ancestorSig[0].name, undefined);
    assert.equal(pwBundle.signals.ancestorSig[0].automationId, 'LoginForm');

    // Dynamic WinForms class & numeric-only automationId are heavily penalized
    const normWinForms = normalizeDesktopClassName('WindowsForms10.BUTTON.app.0.141b42a_r7_ad1');
    assert.equal(normWinForms.normalized, 'WindowsForms10.BUTTON.app');
    assert.equal(normWinForms.isDynamic, true);
    assert.equal(normWinForms.volatileKind, 'winforms_dynamic');

    assert.equal(isDynamicUiaAutomationId('1048576'), true);
    assert.equal(isDynamicUiaAutomationId('42'), true);
    assert.equal(isDynamicUiaAutomationId('FromTextCsv'), false);

    const numericIdBundle = buildUiaSelectorBundle({
      processName: 'erpclient.exe',
      windowClass: 'WindowsForms10.Window.8.app.0.141b42a_r7_ad1',
      automationId: '1048576',
      controlType: 'Button',
      className: 'WindowsForms10.BUTTON.app.0.141b42a_r7_ad1'
    });
    const numericScore = scoreUiaSelectorStability(numericIdBundle);
    assert.ok(numericScore.score < 55, `Numeric ID + dynamic WinForms class must be fragile (<55), got ${numericScore.score}`);
    assert.equal(numericScore.fragile, true);
    assert.ok(numericScore.volatileFlags.includes('dynamic_automation_id'));
    assert.ok(numericScore.volatileFlags.includes('volatile_class_name'));
    assert.ok(numericScore.score < scoreUiaSelectorStability(excelBundle).score - 35);

    // Reject absolute pixel rect (>1) while accepting normalized [0,1] rect
    const pixelRectBundle = buildUiaSelectorBundle({
      processName: 'excel',
      controlType: 'Button',
      name: '筛选',
      normalizedRect: [1280, 720, 120, 40]
    });
    assert.equal(pixelRectBundle.signals.normalizedRect, undefined, 'Absolute screen pixels must not be stored in normalizedRect');

    // matchUiaCandidate: title drift tolerated, accelerator stripped, cross-process/type/ancestor rejected
    const hitSame = matchUiaCandidate(excelBundle, {
      processName: 'EXCEL.EXE',
      windowClass: 'XLMAIN',
      windowTitle: '报销_2026-12.xlsx - Excel',
      frameworkId: 'Win32',
      automationId: 'FromTextCsv',
      controlType: 'Button',
      name: '从文本/CSV',
      className: 'NetUIRibbonButton',
      ancestorSig: [
        { controlType: 'TabItem', name: '数据' },
        { controlType: 'Group', automationId: 'GroupGetTransformData', name: '获取和转换数据' }
      ],
      patterns: ['Invoke'],
      normalizedRect: [0.15, 0.09, 0.05, 0.06]
    });
    assert.equal(hitSame.matched, true);
    assert.equal(hitSame.windowMatched, true);
    assert.equal(hitSame.ancestorMatched, true);
    assert.ok(hitSame.confidence >= 0.9);
    assert.equal(hitSame.matchedStrategy, 'uia_aid_scoped');

    // Fallback match when automationId disappears in minor app update
    const hitFallback = matchUiaCandidate(excelBundle, {
      processName: 'excel',
      windowClass: 'XLMAIN',
      windowTitle: '新表.xlsx - Excel',
      controlType: 'Button',
      name: '从文本/CSV (&T)',
      ancestorSig: [
        { controlType: 'TabItem', name: '数据' },
        { controlType: 'Group', automationId: 'GroupGetTransformData', name: '获取和转换数据' }
      ],
      patterns: ['Invoke']
    });
    assert.equal(hitFallback.matched, true);
    assert.equal(hitFallback.matchedStrategy, 'uia_ancestor_name');
    assert.ok(hitFallback.confidence >= 0.7);

    // Wrong process rejected
    const wrongProc = matchUiaCandidate(excelBundle, {
      processName: 'notepad.exe',
      windowClass: 'XLMAIN',
      automationId: 'FromTextCsv',
      controlType: 'Button',
      name: '从文本/CSV'
    });
    assert.equal(wrongProc.matched, false);
    assert.equal(wrongProc.reason, 'process_mismatch');

    // Wrong controlType rejected
    const wrongType = matchUiaCandidate(excelBundle, {
      processName: 'excel',
      windowClass: 'XLMAIN',
      automationId: 'FromTextCsv',
      controlType: 'Text',
      name: '从文本/CSV'
    });
    assert.equal(wrongType.matched, false);
    assert.equal(wrongType.reason, 'control_type_mismatch');

    // Wrong ancestor container rejected
    const wrongAncestor = matchUiaCandidate(excelBundle, {
      processName: 'excel',
      windowClass: 'XLMAIN',
      controlType: 'Button',
      name: '从文本/CSV',
      ancestorSig: [{ controlType: 'Group', automationId: 'OtherGroup', name: '其他分组' }]
    });
    assert.equal(wrongAncestor.matched, false);
    assert.equal(wrongAncestor.ancestorMatched, false);

    // Desktop compression rules (Rule 6: launch+activate, Rule 7: duplicate activate, Rule 8: click Edit + set_value)
    const editBundle = buildUiaSelectorBundle({
      processName: 'notepad',
      windowClass: 'Notepad',
      controlType: 'Edit',
      automationId: 'RichEditBox',
      name: '文本编辑器'
    });
    const compressedDesk = compressRecordedSteps([
      { surface: 'desktop', type: 'desktop_launch', appKey: 'win:notepad', processName: 'notepad', launchTarget: 'notepad.exe', risky: true, timestamp: 1000 },
      { surface: 'desktop', type: 'desktop_activate_window', appKey: 'win:notepad', windowSpec: { processName: 'notepad', windowClass: 'Notepad' }, timestamp: 2500 },
      { surface: 'desktop', type: 'desktop_activate_window', appKey: 'win:notepad', windowSpec: { processName: 'notepad', windowClass: 'Notepad' }, timestamp: 2600 },
      { surface: 'desktop', type: 'desktop_click', appKey: 'win:notepad', windowSpec: editBundle.windowSpec, uiaBundle: editBundle, risky: true, timestamp: 3000 },
      { surface: 'desktop', type: 'desktop_set_value', appKey: 'win:notepad', windowSpec: editBundle.windowSpec, uiaBundle: editBundle, risky: true, timestamp: 3500 }
    ]);
    assert.deepEqual(compressedDesk.map((s) => s.type), ['desktop_launch', 'desktop_set_value']);
    assert.equal(compressedDesk[0].waitForWindow?.windowClass, 'Notepad');

    // buildWindowTitlePattern strips local path and never outputs a `value` key
    const tp = buildWindowTitlePattern('*C:\\Users\\Me\\notes.txt - 记事本');
    assert.deepEqual(tp, { mode: 'endsWith', pattern: ' - 记事本' });
    assert.equal(Object.hasOwn(tp, 'value'), false);

    report.uiaSelectorBundle = true;
  }

  // =========================================================================
  // PART 2: Desktop 6-gate read-only UIA self-healing (evaluateUiaHealing)
  // =========================================================================
  {
    const navBundle = buildUiaSelectorBundle({
      windowSpec: {
        processName: 'excel',
        windowClass: 'XLMAIN',
        titlePattern: { mode: 'endsWith', pattern: ' - Excel' },
        frameworkId: 'Win32'
      },
      automationId: 'TabData',
      controlType: 'TabItem',
      name: '数据',
      ancestorSig: [{ controlType: 'Tab', automationId: 'RibbonTabs', name: '功能区选项卡' }],
      patterns: ['SelectionItem']
    });

    const readonlyDesktopStep = {
      surface: 'desktop',
      type: 'desktop_click',
      actionIntent: 'readonly_nav',
      risky: false,
      windowSpec: navBundle.windowSpec,
      uiaBundle: navBundle,
      textHint: '数据'
    };

    const safeCandidate = {
      runtimeId: 'rt:42-1001',
      processName: 'excel',
      windowClass: 'XLMAIN',
      windowTitle: '2026-12月报.xlsx - Excel',
      controlType: 'TabItem',
      automationId: 'TabData',
      name: '数据',
      ancestorSig: [{ controlType: 'Tab', automationId: 'RibbonTabs', name: '功能区选项卡' }],
      patterns: ['SelectionItem'],
      isPassword: false,
      isEnabled: true,
      isOffscreen: false
    };

    // Gate 1: risky === true or write/type/keypress/launch steps MUST NEVER heal
    for (const forbiddenStep of [
      { ...readonlyDesktopStep, risky: true },
      { surface: 'desktop', type: 'set_value', windowSpec: navBundle.windowSpec, uiaBundle: navBundle },
      { surface: 'desktop', type: 'desktop_set_value', windowSpec: navBundle.windowSpec, uiaBundle: navBundle },
      { surface: 'desktop', type: 'type_text', windowSpec: navBundle.windowSpec, uiaBundle: navBundle },
      { surface: 'desktop', type: 'keypress', key: 'Enter', windowSpec: navBundle.windowSpec },
      { surface: 'desktop', type: 'desktop_launch', processName: 'excel' },
      { surface: 'desktop', type: 'manual_barrier', reason: 'login' }
    ]) {
      const res = evaluateUiaHealing({ step: forbiddenStep, candidates: [safeCandidate], budgetRemaining: 3 });
      assert.equal(res.healed, false);
      assert.equal(res.code, 'WORKFLOW_HANDOFF_REQUIRED');
      assert.equal(res.gate, 1);
      assert.equal(res.reason, 'write_step_heal_forbidden');
    }

    // Gate 2: click without readonly_nav or with write keyword or targeting Edit control is rejected
    const noIntent = evaluateUiaHealing({
      step: { surface: 'desktop', type: 'desktop_click', risky: false, windowSpec: navBundle.windowSpec, uiaBundle: navBundle },
      candidates: [safeCandidate],
      budgetRemaining: 3
    });
    assert.equal(noIntent.healed, false);
    assert.equal(noIntent.code, 'WORKFLOW_HANDOFF_REQUIRED');
    assert.equal(noIntent.gate, 2);

    const writeWordStep = evaluateUiaHealing({
      step: { ...readonlyDesktopStep, textHint: '保存工作簿' },
      candidates: [safeCandidate],
      budgetRemaining: 3
    });
    assert.equal(writeWordStep.healed, false);
    assert.equal(writeWordStep.code, 'WORKFLOW_HANDOFF_REQUIRED');
    assert.equal(writeWordStep.gate, 2);

    assert.equal(classifyStepSafety(readonlyDesktopStep), 'readonly_nav');
    assert.equal(classifyStepSafety({ surface: 'desktop', type: 'desktop_set_value' }), 'write_or_risky');
    assert.equal(classifyStepSafety({ surface: 'desktop', type: 'desktop_activate_window', risky: false }), 'readonly_nav');

    // Gate 3: cross-process / cross-window candidates or windowContext blocked
    const wrongProcess = evaluateUiaHealing({
      step: readonlyDesktopStep,
      candidates: [{ ...safeCandidate, processName: 'notepad', windowClass: 'Notepad' }],
      budgetRemaining: 3
    });
    assert.equal(wrongProcess.healed, false);
    assert.equal(wrongProcess.code, 'WORKFLOW_HANDOFF_REQUIRED');
    assert.equal(wrongProcess.gate, 3);
    assert.equal(wrongProcess.reason, 'window_boundary_mismatch');

    const wrongCtx = evaluateUiaHealing({
      step: readonlyDesktopStep,
      candidates: [safeCandidate],
      windowContext: { processName: 'wps', windowClass: 'ETMain' },
      budgetRemaining: 3
    });
    assert.equal(wrongCtx.healed, false);
    assert.equal(wrongCtx.code, 'WORKFLOW_HANDOFF_REQUIRED');
    assert.equal(wrongCtx.gate, 3);

    // Gate 4: budget exhausted (<= 0) blocked
    const noBudget = evaluateUiaHealing({
      step: readonlyDesktopStep,
      candidates: [safeCandidate],
      budgetRemaining: 0
    });
    assert.equal(noBudget.healed, false);
    assert.equal(noBudget.code, 'WORKFLOW_HANDOFF_REQUIRED');
    assert.equal(noBudget.gate, 4);
    assert.equal(noBudget.reason, 'heal_budget_exhausted');

    // Gate 5: cross-candidate & cross-strategy runtimeId conflict detection
    const multiConflict = evaluateUiaHealing({
      step: readonlyDesktopStep,
      candidates: [
        safeCandidate,
        { ...safeCandidate, runtimeId: 'rt:42-2002' }
      ],
      budgetRemaining: 3
    });
    assert.equal(multiConflict.healed, false);
    assert.equal(multiConflict.code, 'WORKFLOW_HANDOFF_REQUIRED');
    assert.equal(multiConflict.gate, 5);
    assert.equal(multiConflict.conflicting, true);
    assert.equal(multiConflict.reason, 'uia_runtime_id_conflict');

    // Cross-strategy disagreement: strategy uia_aid hits rt:1 while strategy uia_name_type hits rt:2 -> conflict!
    const crossStrategyConflict = evaluateUiaHealing({
      step: readonlyDesktopStep,
      candidates: [
        { ...safeCandidate, runtimeId: 'rt:42-1', automationId: 'TabData', name: '其他标签' },
        { ...safeCandidate, runtimeId: 'rt:42-2', automationId: 'OtherId', name: '数据' }
      ],
      budgetRemaining: 3
    });
    assert.equal(crossStrategyConflict.healed, false);
    assert.equal(crossStrategyConflict.code, 'WORKFLOW_HANDOFF_REQUIRED');
    assert.equal(crossStrategyConflict.gate, 5);
    assert.equal(crossStrategyConflict.conflicting, true);
    assert.equal(crossStrategyConflict.reason, 'uia_runtime_id_conflict');

    // Gate 6: live zero-privilege-escalation recheck (isPassword, offscreen, write/destructive keywords)
    const livePassword = evaluateUiaHealing({
      step: readonlyDesktopStep,
      candidates: [{ ...safeCandidate, isPassword: true }],
      budgetRemaining: 3
    });
    assert.equal(livePassword.healed, false);
    assert.equal(livePassword.code, 'WORKFLOW_HANDOFF_REQUIRED');
    assert.equal(livePassword.gate, 6);
    assert.equal(livePassword.reason, 'live_target_password');

    const liveDestructive = evaluateUiaHealing({
      step: readonlyDesktopStep,
      candidates: [{ ...safeCandidate, name: '删除数据' }],
      budgetRemaining: 3
    });
    assert.equal(liveDestructive.healed, false);
    assert.equal(liveDestructive.code, 'WORKFLOW_HANDOFF_REQUIRED');
    assert.equal(liveDestructive.gate, 6);
    assert.equal(liveDestructive.reason, 'live_target_risky');

    const liveOffscreen = evaluateUiaHealing({
      step: readonlyDesktopStep,
      candidates: [{ ...safeCandidate, isOffscreen: true }],
      budgetRemaining: 3
    });
    assert.equal(liveOffscreen.healed, false);
    assert.equal(liveOffscreen.code, 'WORKFLOW_HANDOFF_REQUIRED');
    assert.equal(liveOffscreen.gate, 6);

    // All 6 gates pass -> healed: true + sidecar drift log (never mutates signed case-*.md)
    const healed = evaluateUiaHealing({
      step: readonlyDesktopStep,
      candidates: [
        { ...safeCandidate, processName: 'other_app', runtimeId: 'rt:99-1' }, // ignored out-of-boundary noise
        safeCandidate
      ],
      budgetRemaining: 3,
      workflowName: 'excel-nav-demo',
      workflowDigest: 'd'.repeat(64),
      stepIndex: 4
    });
    assert.equal(healed.healed, true);
    assert.equal(healed.remainingBudget, 2);
    assert.equal(healed.target.runtimeId, 'rt:42-1001');
    assert.equal(healed.driftEntry.surface, 'desktop');
    assert.equal(healed.driftEntry.status, 'pending');
    assert.ok(healed.suggestedUiaBundle?.entries?.length > 0);
    assert.doesNotMatch(JSON.stringify(healed.driftEntry), /"value"\s*:/);

    // Persist desktop drift entry to sidecar drift-logs.json without altering signed case file
    const signedCase = path.join(tmpRoot, 'case-desktop-' + 'e'.repeat(64) + '.md');
    await writeFile(signedCase, '# Signed\n```json\n{"version":2}\n```\n', 'utf8');
    const hashBefore = createHash('sha256').update(await readFile(signedCase)).digest('hex');
    const savedDrift = await appendDriftLog(tmpRoot, healed.driftEntry);
    assert.equal(savedDrift.surface, 'desktop');
    assert.equal(savedDrift.healMethod, healed.driftEntry.healMethod);
    const readBack = await readDriftLogs(tmpRoot, 'excel-nav-demo');
    assert.equal(readBack.length, 1);
    assert.equal(readBack[0].suggestedUiaBundle.windowSpec.processName, 'excel');
    const hashAfter = createHash('sha256').update(await readFile(signedCase)).digest('hex');
    assert.equal(hashAfter, hashBefore);

    // Browser attemptReadOnlySelfHeal still intact
    const browserWriteBlocked = await attemptReadOnlySelfHeal({
      step: { type: 'click', selector: '#pay', risky: true, origin: 'https://shop.test' },
      locateFn: async () => { throw Error('must not be called'); },
      tabOrigin: 'https://shop.test'
    });
    assert.equal(browserWriteBlocked.healed, false);
    assert.equal(browserWriteBlocked.code, 'WORKFLOW_HANDOFF_REQUIRED');

    report.desktopSixGateHealing = true;
  }

  // =========================================================================
  // PART 3: Desktop & mixed browser+desktop turn-trace compilation + $artifact
  // =========================================================================
  {
    assert.ok(SAFE_TRACE_KEYS.has('Enter'));
    assert.ok(SAFE_DESKTOP_TRACE_KEYS.has('Ctrl+S'));
    assert.equal(SAFE_DESKTOP_TRACE_KEYS.has('Ctrl+V'), false);
    assert.equal(SAFE_DESKTOP_TRACE_KEYS.has('a'), false);
    assert.ok(FORBIDDEN_ARTIFACT_EXTENSIONS.has('.exe'));
    assert.ok(FORBIDDEN_ARTIFACT_EXTENSIONS.has('.ps1'));
    assert.ok(FORBIDDEN_ARTIFACT_EXTENSIONS.has('.xlsm'));

    // 3A. Pure desktop turn -> kind: 'desktop_workflow_draft'
    const deskTraceFile = path.join(controlDir, 'turn-trace-desktop.jsonl');
    const deskLines = [
      // Launch + Activate merged by Rule 6
      { ts: 1000, sessionId: 'sess-desk', turn: 1, surface: 'desktop', action: 'launch_app', launchTarget: 'C:\\Program Files\\Microsoft Office\\EXCEL.EXE', processName: 'excel', ok: true },
      { ts: 2200, sessionId: 'sess-desk', turn: 1, surface: 'desktop', action: 'activate_window', processName: 'excel', windowClass: 'XLMAIN', windowTitle: 'C:\\Users\\Alice\\budget.xlsx - Excel', ok: true },
      // Click Edit + set_value merged by Rule 8, plaintext stripped, neutral field_1 assigned
      { ts: 3000, sessionId: 'sess-desk', turn: 1, surface: 'desktop', action: 'click', processName: 'excel', windowClass: 'XLMAIN', controlType: 'Edit', automationId: 'FormulaBar', name: '编辑栏', risky: false, skipApproval: true, ok: true },
      { ts: 3400, sessionId: 'sess-desk', turn: 1, surface: 'desktop', action: 'set_value', processName: 'excel', windowClass: 'XLMAIN', controlType: 'Edit', automationId: 'FormulaBar', name: '编辑栏', value: 'TOP_SECRET_FORMULA_123', trusted: true, ok: true },
      // type_text -> field_2, plaintext stripped
      { ts: 4000, sessionId: 'sess-desk', turn: 1, surface: 'desktop', action: 'type_text', processName: 'excel', windowClass: 'XLMAIN', controlType: 'Edit', automationId: 'SheetSearch', name: '查找内容', text: 'CONFIDENTIAL_QUERY', ok: true },
      // Single printable char dropped; Ctrl+S kept with risky: true; Ctrl+V folded to manual_barrier
      { ts: 4100, sessionId: 'sess-desk', turn: 1, surface: 'desktop', action: 'keypress', processName: 'excel', key: 'x', ok: true },
      { ts: 4200, sessionId: 'sess-desk', turn: 1, surface: 'desktop', action: 'keypress', processName: 'excel', key: 'Ctrl+S', ok: true },
      { ts: 4300, sessionId: 'sess-desk', turn: 1, surface: 'desktop', action: 'keypress', processName: 'excel', key: 'Ctrl+V', ok: true },
      // Desktop password box + single chars + Enter -> folded to single manual_barrier, NO auto Enter!
      { ts: 5000, sessionId: 'sess-desk', turn: 1, surface: 'desktop', action: 'set_value', processName: 'excel', windowClass: 'XLMAIN', controlType: 'Edit', name: '工作簿密码', isPassword: true, value: 'MY_WORKBOOK_PW_999', ok: true },
      { ts: 5010, sessionId: 'sess-desk', turn: 1, surface: 'desktop', action: 'keypress', processName: 'excel', key: '9', ok: true },
      { ts: 5020, sessionId: 'sess-desk', turn: 1, surface: 'desktop', action: 'keypress', processName: 'excel', key: 'Enter', ok: true },
      // Unsafe command host launch_app -> folded to manual_barrier (unsafe_launch_target)
      { ts: 6000, sessionId: 'sess-desk', turn: 1, surface: 'desktop', action: 'launch_app', launchTarget: 'C:\\Windows\\System32\\powershell.exe', ok: true }
    ];
    await writeFile(deskTraceFile, deskLines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

    // R2-06 still rejects default/empty sessionId
    assert.deepEqual(await readRedactedTurnTrace(deskTraceFile, { sessionId: 'default' }), []);
    assert.deepEqual(await readRedactedTurnTrace(deskTraceFile, { sessionId: '' }), []);

    const readDesk = await readRedactedTurnTrace(deskTraceFile, { sessionId: 'sess-desk', turnId: 1 });
    assert.equal(readDesk.some((e) => e.key === 'x' || e.key === '9'), false, 'Single printable keys must be stripped');
    const deskDraft = compileTurnTraceToDraft({ traceSteps: readDesk, sessionId: 'sess-desk', turnId: 1, name: 'Excel 桌面整理' });

    assert.equal(deskDraft.version, 2);
    assert.equal(deskDraft.kind, 'desktop_workflow_draft');
    assert.deepEqual(deskDraft.surfaces, ['desktop']);
    assert.equal(deskDraft.desktopApps[0].appKey, 'win:excel');
    assert.deepEqual(deskDraft.parameters.map((p) => p.key), ['field_1', 'field_2']);
    assert.equal(deskDraft.hasRiskySteps, true);
    assert.equal(deskDraft.hasManualBarriers, true);
    assert.equal(deskDraft.steps[0].type, 'desktop_launch');
    assert.equal(deskDraft.steps[0].launchTarget, 'EXCEL.EXE');
    assert.equal(deskDraft.steps[0].waitForWindow?.windowClass, 'XLMAIN');
    assert.equal(deskDraft.steps[0].risky, true);
    // All write/click/launch/keypress steps strictly risky: true
    for (const s of deskDraft.steps) {
      if (['desktop_launch', 'desktop_click', 'desktop_set_value', 'desktop_keypress'].includes(s.type)) {
        assert.equal(s.risky, true, `Desktop step ${s.type} MUST be risky: true`);
      }
    }
    // No Enter keypress was appended after the password manual_barrier!
    assert.equal(deskDraft.steps.some((s) => s.type === 'desktop_keypress' && s.key === 'Enter'), false);
    // Clipboard paste & unsafe launch target became manual_barriers
    assert.ok(deskDraft.steps.some((s) => s.type === 'manual_barrier' && s.reason === 'clipboard_paste_manual'));
    assert.ok(deskDraft.steps.some((s) => s.type === 'manual_barrier' && s.reason === 'unsafe_launch_target'));

    const deskDraftJson = JSON.stringify(deskDraft);
    for (const leak of [
      'TOP_SECRET_FORMULA_123',
      'CONFIDENTIAL_QUERY',
      'MY_WORKBOOK_PW_999',
      'C:\\\\Users',
      'C:\\\\Program Files',
      'C:\\\\Windows',
      'skipApproval',
      '"trusted"',
      'powershell'
    ]) {
      assert.equal(deskDraftJson.includes(leak), false, `Desktop draft leaked: ${leak}`);
    }

    // 3B. Mixed browser + desktop turn with verified non-executable $artifact:download_1
    const mixedTraceFile = path.join(controlDir, 'turn-trace-mixed.jsonl');
    const mixedLines = [
      { ts: 1000, sessionId: 'sess-mix', turn: 2, surface: 'browser', action: 'navigate', origin: 'https://erp.example.com', urlTemplate: 'https://erp.example.com/reports/monthly?token=SHOULD_STRIP', ok: true },
      { ts: 1200, sessionId: 'sess-mix', turn: 2, surface: 'browser', action: 'set_value', origin: 'https://erp.example.com', urlTemplate: 'https://erp.example.com/reports/monthly', selector: '#month-input', value: 'MONTH_SECRET_2025_07', ok: true },
      {
        ts: 1500,
        sessionId: 'sess-mix',
        turn: 2,
        surface: 'browser',
        action: 'click',
        origin: 'https://erp.example.com',
        urlTemplate: 'https://erp.example.com/reports/monthly',
        selector: '[data-testid="export-xlsx"]',
        textHint: '导出报表',
        downloadVerified: true,
        downloadPath: 'C:\\Users\\Alice\\Downloads\\erp_monthly_202612.xlsx',
        ok: true
      },
      {
        ts: 3000,
        sessionId: 'sess-mix',
        turn: 2,
        surface: 'desktop',
        action: 'launch_app',
        launchTarget: 'C:\\Program Files\\Microsoft Office\\root\\Office16\\EXCEL.EXE',
        processName: 'excel',
        windowClass: 'XLMAIN',
        windowTitle: 'erp_monthly_202612.xlsx - Excel',
        artifactPath: 'C:\\Users\\Alice\\Downloads\\erp_monthly_202612.xlsx',
        ok: true
      },
      {
        ts: 4500,
        sessionId: 'sess-mix',
        turn: 2,
        surface: 'desktop',
        action: 'set_value',
        processName: 'excel',
        windowClass: 'XLMAIN',
        controlType: 'Edit',
        automationId: 'FilterInput',
        name: '筛选条件',
        value: 'DEPT_FINANCE_SECRET',
        ok: true
      },
      {
        ts: 5000,
        sessionId: 'sess-mix',
        turn: 2,
        surface: 'desktop',
        action: 'click',
        processName: 'excel',
        windowClass: 'XLMAIN',
        controlType: 'Button',
        automationId: 'ApplyFilter',
        name: '应用筛选',
        ok: true
      }
    ];
    await writeFile(mixedTraceFile, mixedLines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

    const readMixed = await readRedactedTurnTrace(mixedTraceFile, { sessionId: 'sess-mix', turnId: 2 });
    // Even readRedactedTurnTrace must not leak local machine paths
    assert.equal(JSON.stringify(readMixed).includes('C:\\\\Users\\\\Alice'), false);

    const mixedDraft = compileTurnTraceToDraft({ traceSteps: readMixed, sessionId: 'sess-mix', turnId: 2, name: '月度ERP报表跨端核对' });
    assert.equal(mixedDraft.version, 2);
    assert.equal(mixedDraft.kind, 'mixed_workflow_draft');
    assert.deepEqual(mixedDraft.surfaces, ['browser', 'desktop']);
    assert.equal(mixedDraft.expectedOrigin, 'https://erp.example.com');
    assert.equal(mixedDraft.expectedRoute, 'https://erp.example.com/reports/monthly');
    assert.equal(mixedDraft.desktopApps[0].appKey, 'win:excel');
    assert.deepEqual(mixedDraft.parameters.map((p) => p.key), ['field_1', 'field_2']);
    assert.equal(mixedDraft.artifacts?.length, 1);
    assert.deepEqual(mixedDraft.artifacts[0], {
      slot: 'download_1',
      kind: 'downloaded_file',
      producerStep: 3,
      consumerSteps: [4],
      allowedExtensions: ['.xlsx']
    });
    assert.deepEqual(mixedDraft.steps[2].producesArtifact, {
      slot: 'download_1',
      kind: 'downloaded_file',
      allowedExtensions: ['.xlsx']
    });
    assert.deepEqual(mixedDraft.steps[3].artifactArg, {
      ref: '$artifact:download_1',
      mode: 'open_file'
    });
    assert.equal(mixedDraft.steps[3].risky, true);
    assert.equal(mixedDraft.steps[4].inputKey, 'field_2');
    assert.equal(mixedDraft.steps[4].risky, true);
    assert.equal(mixedDraft.steps[5].risky, true);

    const mixedJson = JSON.stringify(mixedDraft);
    for (const leak of ['C:\\\\Users', 'erp_monthly_202612.xlsx', 'SHOULD_STRIP', 'MONTH_SECRET_2025_07', 'DEPT_FINANCE_SECRET']) {
      assert.equal(mixedJson.includes(leak), false, `Mixed draft leaked secret/path: ${leak}`);
    }

    // 3C. Executable & NTFS ADS artifacts MUST NEVER link to $artifact:download_N
    for (const badPath of [
      'C:\\Users\\Alice\\Downloads\\installer.exe',
      'C:\\Users\\Alice\\Downloads\\macro.xlsm',
      'C:\\Users\\Alice\\Downloads\\report.xlsx:evil.exe'
    ]) {
      const badDraft = compileTurnTraceToDraft({
        traceSteps: [
          {
            ts: 100,
            sessionId: 'sess-bad-art',
            turn: 1,
            surface: 'browser',
            action: 'click',
            origin: 'https://erp.example.com',
            selector: '#dl-btn',
            downloadVerified: true,
            downloadPath: badPath,
            ok: true
          },
          {
            ts: 200,
            sessionId: 'sess-bad-art',
            turn: 1,
            surface: 'desktop',
            action: 'launch_app',
            launchTarget: 'EXCEL.EXE',
            artifactPath: badPath,
            ok: true
          }
        ],
        sessionId: 'sess-bad-art',
        turnId: 1
      });
      assert.equal(badDraft.artifacts, undefined, `Forbidden artifact ${badPath} must never create an artifact slot`);
      assert.equal(badDraft.steps.some((s) => s.producesArtifact || s.artifactArg), false);
      assert.ok(badDraft.steps.some((s) => s.type === 'manual_barrier' && s.reason === 'executable_artifact_forbidden'));
      assert.equal(JSON.stringify(badDraft).includes('C:\\\\Users'), false);
    }

    // Unverified download must NOT link to $artifact:download_1
    const unverifiedDraft = compileTurnTraceToDraft({
      traceSteps: [
        {
          ts: 100,
          sessionId: 'sess-unv',
          turn: 1,
          surface: 'browser',
          action: 'click',
          origin: 'https://erp.example.com',
          selector: '#dl-btn',
          downloadVerified: false,
          downloadPath: 'C:\\Users\\Alice\\Downloads\\unverified.xlsx',
          ok: true
        },
        {
          ts: 200,
          sessionId: 'sess-unv',
          turn: 1,
          surface: 'desktop',
          action: 'launch_app',
          launchTarget: 'EXCEL.EXE',
          artifactPath: 'C:\\Users\\Alice\\Downloads\\unverified.xlsx',
          ok: true
        }
      ],
      sessionId: 'sess-unv',
      turnId: 1
    });
    assert.equal(unverifiedDraft.artifacts, undefined);
    assert.equal(unverifiedDraft.steps[1].artifactArg, undefined);
    assert.equal(JSON.stringify(unverifiedDraft).includes('unverified.xlsx'), false);

    // 3D. Real HTTP loopback POST /api/workflows { op: 'draft-from-turn' } with mixed trace file
    const wfHandler = createWorkflowHttpHandler({ env, traceFile: mixedTraceFile });
    const srv = http.createServer((req, res) => wfHandler(req, res));
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${srv.address().port}${WORKFLOWS_ROUTE}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({ op: 'draft-from-turn', sessionId: 'sess-mix', turnId: 2, name: 'HTTP 混合草稿' })
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.equal(data.kind, 'mixed_workflow_draft');
      assert.deepEqual(data.surfaces, ['browser', 'desktop']);
      assert.equal(data.artifactCount, 1);
      assert.equal(JSON.stringify(data).includes('C:\\\\Users'), false);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }

    report.mixedWorkflowCompile = true;
  }

  // =========================================================================
  // PART 4: Desktop app key normalization, mixed dual-anchor recall & zero pollution
  // =========================================================================
  {
    assert.equal(LEARNED_INDEX_VERSION, 3);

    // WPS component disambiguation
    assert.equal(
      normalizeDesktopAppKey({ processName: 'wps.exe', windowClass: 'ETMain', windowTitle: '月度财务.xlsx - WPS 表格' }),
      'win:wps#et'
    );
    assert.equal(
      normalizeDesktopAppKey({ processName: 'et.exe' }),
      'win:wps#et'
    );
    assert.equal(
      normalizeDesktopAppKey({ processName: 'wps.exe', windowClass: 'WPPMain', windowTitle: '季度汇报.pptx - WPS 演示' }),
      'win:wps#wpp'
    );
    assert.equal(
      normalizeDesktopAppKey({ processName: 'wpp.exe' }),
      'win:wps#wpp'
    );
    assert.equal(
      normalizeDesktopAppKey({ processName: 'wps.exe', windowClass: 'OpusApp', windowTitle: '毕业论文.docx - WPS 文字' }),
      'win:wps#wpswriter'
    );
    assert.equal(
      normalizeDesktopAppKey({ processName: 'C:\\Users\\Alice\\AppData\\Local\\Kingsoft\\WPS Office\\wps.exe', windowTitle: 'WPS Office' }),
      'win:wps'
    );

    // UWP ApplicationFrameHost unwrapping
    assert.equal(
      normalizeDesktopAppKey({
        processName: 'ApplicationFrameHost.exe',
        windowClass: 'ApplicationFrameWindow',
        windowTitle: '计算器',
        childProcessName: 'CalculatorApp.exe'
      }),
      'win:calculatorapp'
    );
    assert.equal(
      normalizeDesktopAppKey({
        processName: 'C:\\Windows\\System32\\ApplicationFrameHost.exe',
        childProcessName: 'C:\\Windows\\ImmersiveControlPanel\\SystemSettings.exe'
      }),
      'win:systemsettings'
    );
    assert.equal(
      normalizeDesktopAppKey({ processName: 'C:\\Program Files\\Microsoft Office\\EXCEL.EXE' }),
      'win:excel'
    );
    assert.equal(normalizeDesktopAppKey({}), null);

    // Persist WPS component notes on disk and verify component isolation via real syncLearnedIndex
    await learning.saveNote(
      { key: 'win:wps#et', label: 'WPS 表格', kind: 'window' },
      { text: '筛选汇总透视表前先锁定首行标题并切换到数据选项卡。', kind: 'do', source: 'user' },
      env
    );
    await learning.saveNote(
      { key: 'win:wps#wpp', label: 'WPS 演示', kind: 'window' },
      { text: '母版排版调整前先切换到幻灯片母版视图再统一字号。', kind: 'do', source: 'user' },
      env
    );
    await learning.saveNote(
      { key: 'win:wps#wps', label: 'WPS 文字', kind: 'window' },
      { text: '长论文导出目录前先更新域并核对多级标题样式。', kind: 'do', source: 'user' },
      env
    );
    await learning.saveNote(
      { key: 'win:excel', label: 'Excel', kind: 'window' },
      { text: '核对财务对账单时优先使用数据透视表检查差异。', kind: 'do', source: 'user' },
      env
    );

    const diskIndex = await syncLearnedIndex(env);
    const hitWpp = matchLearnedCandidates(diskIndex, {
      queryText: '打开 WPS 演示帮我调整幻灯片母版字号',
      activeCapabilities: { computerUse: true, browser: true },
      learningMode: 'explicit'
    });
    assert.equal(hitWpp.length, 1);
    assert.equal(hitWpp[0].appKeys[0], 'win:wps#wpp', 'WPS 演示 query must hit win:wps#wpp without leaking #et/#wps');

    const hitEt = matchLearnedCandidates(diskIndex, {
      queryText: '用 WPS表格 做一下数据筛选和透视表汇总',
      activeCapabilities: { computerUse: true, browser: true },
      learningMode: 'explicit'
    });
    assert.equal(hitEt.length, 1);
    assert.equal(hitEt[0].appKeys[0], 'win:wps#et', 'WPS 表格 query must hit win:wps#et without leaking #wpp/#wps');

    // Mixed workflow entry building + dual-anchor synergy scoring + strict capability gating
    const mixedWorkflowEntry = buildWorkflowEntry({
      version: 2,
      kind: 'mixed_workflow',
      name: '月度ERP报表导出并打开核对',
      description: '从 ERP 门户下载月度报表并用 Excel 打开核对',
      aliases: ['ERP导出核对'],
      target: {
        kind: 'mixed',
        browser: { origin: 'https://erp.example.com', route: 'https://erp.example.com/reports' },
        desktopApps: [{ processName: 'EXCEL.EXE', windowClass: 'XLMAIN' }]
      },
      steps: [
        { surface: 'browser', type: 'navigate', origin: 'https://erp.example.com' },
        { surface: 'desktop', type: 'desktop_launch', appKey: 'win:excel', processName: 'excel' }
      ],
      hasRiskySteps: true
    });
    assert.equal(mixedWorkflowEntry.capability, 'mixed');
    assert.deepEqual(mixedWorkflowEntry.origins, ['https://erp.example.com']);
    assert.ok(mixedWorkflowEntry.appKeys.includes('web:erp.example.com'));
    assert.ok(mixedWorkflowEntry.appKeys.includes('win:excel'));

    const browserOnlyEntry = buildWorkflowEntry({
      version: 2,
      kind: 'browser_workflow',
      name: 'ERP月度页面查看',
      description: '打开 ERP 门户查看数据',
      target: { kind: 'browser', origin: 'https://erp.example.com', route: 'https://erp.example.com/home' },
      steps: [{ type: 'navigate', origin: 'https://erp.example.com' }]
    });

    const wpsEtWorkflow = buildWorkflowEntry({
      version: 2,
      kind: 'desktop_workflow',
      name: 'WPS表格自动汇总',
      target: { kind: 'desktop', desktopApps: [{ processName: 'wps.exe', windowClass: 'ETMain' }] },
      steps: [{ surface: 'desktop', type: 'desktop_click', appKey: 'win:wps#et' }]
    });
    const wpsCommonWorkflow = buildWorkflowEntry({
      version: 2,
      kind: 'desktop_workflow',
      name: 'WPS通用导出PDF',
      target: { kind: 'desktop', desktopApps: [{ processName: 'wps.exe' }] },
      steps: [{ surface: 'desktop', type: 'desktop_click', appKey: 'win:wps' }]
    });
    const wpsWppWorkflow = buildWorkflowEntry({
      version: 2,
      kind: 'desktop_workflow',
      name: 'WPS演示放映设置',
      target: { kind: 'desktop', desktopApps: [{ processName: 'wps.exe', windowClass: 'WPPMain' }] },
      steps: [{ surface: 'desktop', type: 'desktop_click', appKey: 'win:wps#wpp' }]
    });

    const combinedIndex = {
      version: LEARNED_INDEX_VERSION,
      entries: [
        ...diskIndex.entries,
        browserOnlyEntry,
        mixedWorkflowEntry,
        wpsCommonWorkflow,
        wpsEtWorkflow,
        wpsWppWorkflow
      ]
    };

    // Dual-anchor query hits mixed workflow with synergy bonus ahead of single-surface entries
    const dualHit = matchLearnedCandidates(combinedIndex, {
      queryText: '从 erp.example.com 导出月度报表再用 Excel 打开核对',
      activeCapabilities: { computerUse: true, browser: true },
      learningMode: 'explicit'
    });
    assert.ok(dualHit.length >= 1);
    assert.equal(dualHit[0].name, '月度ERP报表导出并打开核对');
    assert.equal(dualHit[0].capability, 'mixed');
    assert.equal(dualHit[0].dualAnchorMatched, true);

    const formattedMixed = formatRecallContext([dualHit[0]]);
    assert.ok(formattedMixed.includes('erp.example.com + excel'));

    // Capability gating: mixed requires BOTH computerUse && browser
    const mixedBrowserOff = matchLearnedCandidates(combinedIndex, {
      queryText: '从 erp.example.com 导出月度报表再用 Excel 打开核对',
      activeCapabilities: { computerUse: true, browser: false },
      learningMode: 'explicit'
    });
    assert.equal(mixedBrowserOff.some((c) => c.capability === 'mixed'), false, 'browser=false must hide mixed workflows');

    const mixedDesktopOff = matchLearnedCandidates(combinedIndex, {
      queryText: '从 erp.example.com 导出月度报表再用 Excel 打开核对',
      activeCapabilities: { computerUse: false, browser: true },
      learningMode: 'explicit'
    });
    assert.equal(mixedDesktopOff.some((c) => c.capability === 'mixed'), false, 'computerUse=false must hide mixed workflows');

    const mixedOnlyIdx = { version: LEARNED_INDEX_VERSION, entries: [mixedWorkflowEntry] };
    assert.equal(hasEnabledItems(mixedOnlyIdx, { activeCapabilities: { computerUse: true, browser: true } }).workflows, 1);
    assert.equal(hasEnabledItems(mixedOnlyIdx, { activeCapabilities: { computerUse: true, browser: false } }).workflows, 0);
    assert.equal(hasEnabledItems(mixedOnlyIdx, { activeCapabilities: { computerUse: false, browser: true } }).workflows, 0);

    // matchWorkflowsForApp: exact WPS component ranks before generic win:wps, never leaks sibling #wpp
    const etWfs = matchWorkflowsForApp(combinedIndex, { appKey: 'win:wps#et' });
    assert.deepEqual(etWfs.map((w) => w.name), ['WPS表格自动汇总', 'WPS通用导出PDF']);

    // Zero-pollution guard: harmless chat, generic nouns, and fenced code snippets recall 0 items
    const harmlessPrompts = [
      '帮我写一首关于秋天的七言绝句',
      '解释一下 Transformer 中的多头自注意力机制',
      '帮我写一段 Python 快速排序代码',
      '这个表格的数学公式怎么推导？',
      '请把这段英文翻译成中文：Hello world.',
      '帮我看看下面代码哪里有 bug：\n```js\nconst excel = loadSheet("wps");\nconsole.log(excel);\n```',
      '按上次的老办法帮我做一下',
      '写一个处理文档和文件的脚本思路'
    ];
    for (const prompt of harmlessPrompts) {
      const hits = matchLearnedCandidates(combinedIndex, {
        queryText: prompt,
        activeCapabilities: { computerUse: true, browser: true },
        learningMode: 'explicit'
      });
      assert.deepEqual(hits, [], `Harmless prompt MUST recall zero items: ${prompt}`);
    }

    // applyLearnedRecallPreStep with harmless prompt keeps decision completely untouched
    const baseDecision = {
      kind: 'enter',
      messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '帮我写一段快排代码' }] }]
    };
    const untouched = await applyLearnedRecallPreStep({
      messages: baseDecision.messages,
      decision: baseDecision,
      sessionState: { computerUse: true, browser: true },
      globalSettings: { learningMode: 'explicit' },
      env
    });
    assert.equal(untouched.messages.length, 1);

    report.desktopKeysAndMixedRecall = true;
  }

  console.log(JSON.stringify({ passed: true, suite: 'v7-w5-mixed-workflows', ...report }));
} finally {
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}
