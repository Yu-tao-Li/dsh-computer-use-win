// W6B-05 End-to-End Acceptance & Adversarial Suite:
// - WF-01: First-class desktop_workflow & mixed_workflow lifecycle (draft-from-turn -> draft-edit -> draft-promote -> workflow-edit -> export/import -> valuesRef)
// - WF-02 & WF-04: Parameterized executeDesktopWorkflow & executeMixedWorkflow replayer, $artifact:download_N -> $artifact:art_xxxxxxxx runtime slot map + real artifact-bridge verification, 6-gate UIA self-healing + drift-logs.json + workflow-repin (suggestedUiaBundle & suggestedSelector)
// - WF-05: Eliminate fallback conflict poisoning for both browser resolveWorkflowTarget & desktop evaluateUiaHealing
// - WF-06: Synced Vue/Element/AntD/Tailwind/HeadlessUI recorder filters + numeric/date route generalization + harmless query/hash tolerance
// - WF-07: Enhanced CJK/parenthesized/underscore window title patterns & expanded dynamic text detection

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import { createArtifactBridge } from '../mcp/artifact-bridge.mjs';
import {
  buildUiaSelectorBundle,
  buildWindowTitlePattern,
  isDynamicText,
  scoreSelectorStability,
  scoreUiaSelectorStability
} from '../mcp/selector-bundle.mjs';
import {
  computeWorkflowContentDigest,
  computeWorkflowRevision,
  executeDesktopWorkflow,
  executeMixedWorkflow,
  getCase,
  resolveWorkflowTarget,
  saveCase
} from '../mcp/test-cases.mjs';
import {
  appendDriftLog,
  evaluateUiaHealing,
  readDriftLogs,
  routeMatchesForReplay
} from '../mcp/workflow-healing.mjs';
import {
  WORKFLOWS_ROUTE,
  compileTurnTraceToDraft,
  createWorkflowHttpHandler,
  exportPortableWorkflowBundle
} from '../mcp/workflow-http.mjs';
import {
  RECORDER_PAGE_SCRIPT,
  computeDraftDigest,
  generalizeWorkflowRoute,
  routeMatchesTemplate,
  sanitizeUrlForWorkflow,
  testCasesRoot
} from '../mcp/workflow-recorder.mjs';
import { consumeValuesRef, createValuesRef } from '../mcp/workflow-refs.mjs';

function makeEnv(root) {
  return {
    ...process.env,
    DSH_HOME: root,
    LOCALAPPDATA: path.join(root, 'localappdata'),
    WCU_EXPERIENCE_DIR: path.join(root, 'experience'),
    WCU_TEST_CASE_DIR: path.join(root, 'workflows'),
    WCU_CONTROL_DIR: path.join(root, 'control')
  };
}

async function callHttp(handler, method, body, { query = '' } = {}) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const req = {
    method,
    url: `${WORKFLOWS_ROUTE}${query}`,
    socket: { remoteAddress: '127.0.0.1' },
    headers: {
      host: '127.0.0.1:4321',
      origin: 'http://127.0.0.1:4321',
      'x-wcu-request': '1',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {})
    },
    async *[Symbol.asyncIterator]() {
      if (payload) yield Buffer.from(payload, 'utf8');
    }
  };
  let status = 0;
  let raw = '';
  const res = {
    writeHead(code) {
      status = code;
    },
    end(chunk = '') {
      raw += String(chunk);
    }
  };
  await handler(req, res);
  assert.ok(status > 0, `Expected HTTP response status for ${method}`);
  return { status, json: raw ? JSON.parse(raw) : null, text: raw };
}

const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-v7-w6b-mixed-'));

try {
  // =========================================================================
  // SUITE 1 + 2 + 3: Full Mixed Browser+Desktop Lifecycle, Replay, Self-Heal & Repin
  // =========================================================================
  {
    const env = makeEnv(path.join(tmpRoot, 's1-mixed-e2e'));
    const downloadsDir = path.join(tmpRoot, 's1-downloads');
    await mkdir(downloadsDir, { recursive: true });
    await mkdir(env.WCU_CONTROL_DIR, { recursive: true });

    const httpHandler = createWorkflowHttpHandler({
      env,
      onIndexChanged: async () => {}
    });

    // 1A. Compile mixed browser+desktop turn trace carrying runtime $artifact:art_a1b2c3d4
    //     AND symbolic $artifact:download_1 -> deterministically unified into download_1.
    const mixedTrace = [
      {
        ts: 1000,
        sessionId: 'sess-w6b',
        turn: 1,
        surface: 'browser',
        action: 'navigate',
        origin: 'https://erp.example.com',
        urlTemplate: 'https://erp.example.com/orders/882341/detail?utm_source=portal'
      },
      {
        ts: 1100,
        sessionId: 'sess-w6b',
        turn: 1,
        surface: 'browser',
        action: 'set_value',
        origin: 'https://erp.example.com',
        urlTemplate: 'https://erp.example.com/orders/882341/detail',
        selector: '[data-testid="month-input"]',
        labelHint: '账期月份',
        value: 'SECRET_BROWSER_VAL_9988'
      },
      {
        ts: 1200,
        sessionId: 'sess-w6b',
        turn: 1,
        surface: 'browser',
        action: 'click',
        origin: 'https://erp.example.com',
        urlTemplate: 'https://erp.example.com/orders/882341/detail',
        selector: '[data-testid="export-xlsx"]',
        textHint: '导出报表',
        downloadVerified: true,
        artifactRef: '$artifact:art_a1b2c3d4',
        basename: 'order_882341.xlsx'
      },
      {
        ts: 2000,
        sessionId: 'sess-w6b',
        turn: 1,
        surface: 'desktop',
        action: 'desktop_launch',
        launchTarget: 'EXCEL.EXE',
        processName: 'excel',
        windowClass: 'XLMAIN',
        windowTitle: '报表_2026.xlsx - Excel',
        artifactRef: '$artifact:art_a1b2c3d4'
      },
      {
        ts: 2500,
        sessionId: 'sess-w6b',
        turn: 1,
        surface: 'desktop',
        action: 'desktop_click',
        processName: 'excel',
        windowClass: 'XLMAIN',
        windowTitle: '报表_2026.xlsx - Excel',
        controlType: 'TabItem',
        automationId: 'TabDataOld',
        className: 'NetUIRibbonTab',
        name: '数据视图',
        ancestorSig: [{ controlType: 'Tab', automationId: 'RibbonTabs', name: '功能区选项卡' }],
        patterns: ['SelectionItem']
      },
      {
        ts: 3000,
        sessionId: 'sess-w6b',
        turn: 1,
        surface: 'desktop',
        action: 'desktop_set_value',
        processName: 'excel',
        windowClass: 'XLMAIN',
        windowTitle: '报表_2026.xlsx - Excel',
        controlType: 'Edit',
        automationId: 'DeptFilterBox',
        name: '部门筛选',
        value: 'SECRET_DESKTOP_VAL_7766'
      },
      {
        ts: 3500,
        sessionId: 'sess-w6b',
        turn: 1,
        surface: 'desktop',
        action: 'desktop_set_value',
        processName: 'excel',
        windowClass: 'XLMAIN',
        windowTitle: '报表_2026.xlsx - Excel',
        controlType: 'Edit',
        automationId: 'ImportRefBox',
        name: '导入文件路径',
        valueFrom: '$artifact:download_1'
      },
      {
        ts: 3800,
        sessionId: 'sess-w6b',
        turn: 1,
        surface: 'desktop',
        action: 'desktop_click',
        processName: 'excel',
        windowClass: 'XLMAIN',
        windowTitle: '报表_2026.xlsx - Excel',
        controlType: 'Button',
        automationId: 'BtnDeleteAll',
        name: '删除记录'
      },
      {
        ts: 3900,
        sessionId: 'sess-w6b',
        turn: 1,
        surface: 'desktop',
        action: 'desktop_click',
        processName: 'excel',
        windowClass: 'XLMAIN',
        windowTitle: '报表_2026.xlsx - Excel',
        controlType: 'Button',
        automationId: 'BtnUploadDoc',
        name: '上传附件'
      }
    ];

    const compileRes = await callHttp(httpHandler, 'POST', {
      op: 'draft-from-turn',
      sessionId: 'sess-w6b',
      turnId: 1,
      name: 'ERP 导出转 Excel 核对',
      traceSteps: mixedTrace
    });
    assert.equal(compileRes.status, 200, `draft-from-turn failed: ${compileRes.text}`);
    assert.equal(compileRes.json.kind, 'mixed_workflow_draft');
    assert.deepEqual(compileRes.json.surfaces, ['browser', 'desktop']);
    assert.equal(compileRes.json.artifactCount, 1);

    const draft = compileRes.json.draft;
    // Zero plaintext & zero local path leak assertions
    const draftJson = JSON.stringify(draft);
    assert.equal(draftJson.includes('SECRET_BROWSER_VAL_9988'), false);
    assert.equal(draftJson.includes('SECRET_DESKTOP_VAL_7766'), false);
    assert.equal(draftJson.includes('art_a1b2c3d4'), false, 'Runtime art_* ID must be compiled to symbolic download_1');
    assert.doesNotMatch(draftJson, /"value"\s*:/);

    assert.equal(draft.steps[2].producesArtifact?.slot, 'download_1');
    assert.deepEqual(draft.steps[2].producesArtifact?.allowedExtensions, ['.xlsx']);
    assert.equal(draft.steps[3].artifactArg?.ref, '$artifact:download_1');
    assert.equal(draft.steps[6].valueFrom, '$artifact:download_1');
    assert.deepEqual(draft.artifacts[0].consumerSteps, [4, 7]);
    assert.deepEqual(draft.parameters.map((p) => p.key), ['field_1', 'field_2']);

    // 1B. draft-edit: enforce strict risk-clearing gates!
    // (a) Clearing risky WITHOUT actionIntent === 'readonly_nav' MUST fail (400).
    const badClearNoIntent = await callHttp(httpHandler, 'POST', {
      op: 'draft-edit',
      draftId: draft.draftId,
      draftDigest: compileRes.json.draftDigest,
      patch: {
        stepPatches: [{ stepIndex: 4, risky: false, riskReason: null }]
      }
    });
    assert.equal(badClearNoIntent.status, 400, 'Must reject clearing risky when actionIntent !== readonly_nav');

    // (b) Clearing risky on destructive button ("删除记录") MUST fail (400).
    const badClearDestructive = await callHttp(httpHandler, 'POST', {
      op: 'draft-edit',
      draftId: draft.draftId,
      draftDigest: compileRes.json.draftDigest,
      patch: {
        stepPatches: [{ stepIndex: 7, actionIntent: 'readonly_nav', risky: false, riskReason: null }]
      }
    });
    assert.equal(badClearDestructive.status, 400, 'Must reject marking destructive step readonly_nav');

    // (c) Clearing risky on upload button ("上传附件") MUST fail (400).
    const badClearUpload = await callHttp(httpHandler, 'POST', {
      op: 'draft-edit',
      draftId: draft.draftId,
      draftDigest: compileRes.json.draftDigest,
      patch: {
        stepPatches: [{ stepIndex: 8, actionIntent: 'readonly_nav', risky: false, riskReason: null }]
      }
    });
    assert.equal(badClearUpload.status, 400, 'Must reject marking upload step readonly_nav');

    // (d) Clearing risky on desktop_set_value MUST fail (400).
    const badClearWrite = await callHttp(httpHandler, 'POST', {
      op: 'draft-edit',
      draftId: draft.draftId,
      draftDigest: compileRes.json.draftDigest,
      patch: {
        stepPatches: [{ stepIndex: 5, actionIntent: 'readonly_nav', risky: false }]
      }
    });
    assert.equal(badClearWrite.status, 400, 'Must reject marking desktop_set_value readonly_nav');

    // (e) Valid draft-edit: rename desktop & browser params, explicitly clear risky/riskReason on safe readonly_nav tab, remove steps 8 & 9
    const goodDraftEdit = await callHttp(httpHandler, 'POST', {
      op: 'draft-edit',
      draftId: draft.draftId,
      draftDigest: compileRes.json.draftDigest,
      patch: {
        removeSteps: [8, 9],
        stepPatches: [{ stepIndex: 4, actionIntent: 'readonly_nav', risky: false, riskReason: null }],
        parameterRenames: { field_1: 'month_code', field_2: 'dept_filter' }
      }
    });
    assert.equal(goodDraftEdit.status, 200, `draft-edit failed: ${goodDraftEdit.text}`);
    assert.equal(goodDraftEdit.json.draft.steps[1].inputKey, 'month_code');
    assert.equal(goodDraftEdit.json.draft.steps[5].inputKey, 'dept_filter');
    assert.equal(goodDraftEdit.json.draft.steps[4].actionIntent, 'readonly_nav');
    assert.equal(goodDraftEdit.json.draft.steps[4].risky, false);
    assert.equal(goodDraftEdit.json.draft.steps[4].riskReason, undefined);
    assert.deepEqual(goodDraftEdit.json.draft.parameters.map((p) => p.key), ['month_code', 'dept_filter']);

    // 1C. draft-promote -> mixed_workflow v2 + GET list/detail + exportPortableWorkflowBundle
    const promoteRes = await callHttp(httpHandler, 'POST', {
      op: 'draft-promote',
      draftId: draft.draftId,
      draftDigest: goodDraftEdit.json.draftDigest,
      name: 'erp-excel-mixed',
      aliases: ['月度跨端对账']
    });
    assert.equal(promoteRes.status, 200, `draft-promote failed: ${promoteRes.text}`);
    assert.equal(promoteRes.json.kind, 'mixed_workflow');

    const savedMixed = await getCase('erp-excel-mixed', env);
    assert.equal(savedMixed.version, 2);
    assert.equal(savedMixed.kind, 'mixed_workflow');
    assert.deepEqual(savedMixed.surfaces, ['browser', 'desktop']);
    assert.equal(savedMixed.desktopApps[0].appKey, 'win:excel');
    assert.equal(savedMixed.artifacts[0].slot, 'download_1');
    assert.equal(savedMixed.steps[4].actionIntent, 'readonly_nav');
    assert.equal(savedMixed.steps[4].risky, false);

    // GET list & detail support mixed_workflow
    const listRes = await callHttp(httpHandler, 'GET', undefined, { query: '?op=list' });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.workflows[0].kind, 'mixed_workflow');
    const detailRes = await callHttp(httpHandler, 'GET', undefined, { query: '?op=detail&name=erp-excel-mixed' });
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.json.stepStability[4].surface, 'desktop');
    assert.ok(detailRes.json.stepStability[4].bestScore >= 85);

    // exportPortableWorkflowBundle supports mixed_workflow with zero plaintext / zero paths
    const exported = exportPortableWorkflowBundle(savedMixed);
    assert.equal(exported.bundle.workflow.kind, 'mixed_workflow');
    assert.deepEqual(exported.bundle.workflow.surfaces, ['browser', 'desktop']);
    assert.doesNotMatch(JSON.stringify(exported.bundle), /"value"\s*:/);
    assert.doesNotMatch(JSON.stringify(exported.bundle), /[A-Za-z]:\\\\|file:\/\//i);

    // 2A. Real artifact-bridge + executeMixedWorkflow end-to-end replay
    const bridge = createArtifactBridge({
      controlDir: env.WCU_CONTROL_DIR,
      allowedRoots: [downloadsDir]
    });
    const xlsxFile = path.join(downloadsDir, 'order_991005.xlsx');
    await writeFile(xlsxFile, 'PK\x03\x04mock-xlsx-payload-v1', 'utf8');
    const registeredArt = bridge.registerArtifact({
      filePath: xlsxFile,
      sourceLane: 'browser_cdp',
      origin: 'https://erp.example.com',
      sessionId: 'sess-run-1'
    });
    assert.match(registeredArt.id, /^art_[0-9a-f]{8}$/);

    // Mint single-use valuesRef for mixed_workflow (verifies workflow-refs.mjs supports mixed_workflow)
    const valRefRes = await createValuesRef({
      name: 'erp-excel-mixed',
      values: { month_code: '2026-12', dept_filter: 'FINANCE' },
      env
    });
    assert.deepEqual(valRefRes.boundKeys, ['dept_filter', 'month_code']);

    // Unapproved risky mixed workflow MUST throw WCU_APPROVAL_REQUIRED
    await assert.rejects(
      () =>
        executeMixedWorkflow(savedMixed, {
          valuesRef: valRefRes.valuesRef,
          env,
          sessionId: 'sess-run-1',
          artifactBridge: bridge
        }),
      /WCU_APPROVAL_REQUIRED/
    );

    const browserCalls = [];
    const desktopCalls = [];
    let currentUrl = 'https://erp.example.com/orders/991005/detail?utm_source=email#top';

    const mockBrowserLane = {
      async getBackendNodeForSelector(_tab, sel) {
        if (sel === '[data-testid="month-input"]') return { backendNodeId: 11 };
        if (sel === '[data-testid="export-xlsx"]') return { backendNodeId: 12 };
        return { count: 0 };
      },
      async send(_tab, method, params) {
        if (method === 'DOM.describeNode' && params.backendNodeId === 11) {
          return { node: { attributes: ['type', 'text', 'data-testid', 'month-input'] } };
        }
        if (method === 'DOM.resolveNode') return { object: { objectId: `obj-${params.backendNodeId}` } };
        if (method === 'Runtime.callFunctionOn' && params.objectId === 'obj-11') {
          return {
            result: {
              value: { inputType: 'text', autocomplete: 'off', name: 'month', id: 'month-input', ariaLabel: '账期月份', placeholder: '' }
            }
          };
        }
        return {};
      }
    };

    const excelWinCtx = {
      processName: 'excel',
      windowClass: 'XLMAIN',
      windowTitle: 'order_991005.xlsx - Excel',
      frameworkId: 'Win32'
    };

    const runRes = await executeMixedWorkflow(savedMixed, {
      valuesRef: valRefRes.valuesRef,
      policyApproved: true,
      env,
      sessionId: 'sess-run-1',
      artifactBridge: bridge,
      browser: {
        lane: mockBrowserLane,
        tab: { key: 'tab-erp', url: currentUrl, browser: { source: 'agent' } },
        state: async () => ({ url: currentUrl, closed: false, dialog: false }),
        call: async (tool, args) => {
          browserCalls.push({ tool, args });
          if (tool === 'set_value' && args.elementId === 'tab-erp:address') {
            // Simulate dynamic numeric order ID + benign tracking query/hash on replay!
            currentUrl = 'https://erp.example.com/orders/991005/detail?utm_source=email#top';
            return { ok: true, verified: true };
          }
          if (tool === 'click' && args.elementId === 'tab-erp:12') {
            return { ok: true, verified: true, artifactId: registeredArt.id };
          }
          return { ok: true, verified: true };
        }
      },
      desktop: {
        getWindowContext: async () => excelWinCtx,
        findTargets: async ({ step, mode }) => {
          // Step 5 (index 4): readonly TabDataOld automationId dropped in minor app update & className upgraded -> primary miss, heal via uia_ancestor_name!
          if (step.type === 'desktop_click' && step.uiaBundle?.signals?.automationId === 'TabDataOld') {
            if (mode === 'primary') return { found: false };
            return {
              candidates: [
                {
                  runtimeId: 'rt:excel-2001',
                  ...excelWinCtx,
                  controlType: 'TabItem',
                  className: 'NetUIRibbonTabV2',
                  name: '数据视图',
                  ancestorSig: [{ controlType: 'Tab', automationId: 'RibbonTabs', name: '功能区选项卡' }],
                  patterns: ['SelectionItem'],
                  isEnabled: true,
                  isOffscreen: false,
                  isPassword: false
                }
              ]
            };
          }
          // Step 6 & 7 (desktop_set_value): primary hits cleanly
          if (step.type === 'desktop_set_value') {
            return {
              found: true,
              target: {
                runtimeId: `rt:excel-${step.uiaBundle?.signals?.automationId}`,
                ...excelWinCtx,
                controlType: 'Edit',
                automationId: step.uiaBundle?.signals?.automationId,
                name: step.uiaBundle?.signals?.name,
                isPassword: false,
                isEnabled: true
              }
            };
          }
          return { found: false };
        },
        call: async (tool, args) => {
          desktopCalls.push({ tool, args });
          return { ok: true, verified: true, windowContext: excelWinCtx };
        }
      }
    });

    assert.equal(runRes.ok, true, `executeMixedWorkflow failed: ${JSON.stringify(runRes)}`);
    assert.equal(runRes.kind, 'mixed_workflow');
    assert.equal(runRes.completed, 7);
    assert.deepEqual(runRes.healedSteps, [5], 'Readonly desktop TabItem drift should trigger 6-gate UIA self-heal');
    assert.equal(runRes.artifactSlots?.download_1, registeredArt.id);

    // Verify browser received parameterized value
    const browserInputCall = browserCalls.find((c) => c.tool === 'set_value' && c.args.elementId === 'tab-erp:11');
    assert.equal(browserInputCall?.args.value, '2026-12');

    // Verify desktop_launch & desktop_set_value(valueFrom) received resolved $artifact:art_<8hex> (NOT download_1!)
    const launchCall = desktopCalls.find((c) => c.tool === 'launch_app');
    assert.equal(launchCall?.args.artifactRef, `$artifact:${registeredArt.id}`);
    assert.equal(launchCall?.args.artifactArg?.ref, `$artifact:${registeredArt.id}`);
    const deptCall = desktopCalls.find((c) => c.args.stepIndex === 5);
    assert.equal(deptCall?.args.value, 'FINANCE');
    const importCall = desktopCalls.find((c) => c.args.stepIndex === 6);
    assert.equal(importCall?.args.value, `$artifact:${registeredArt.id}`);
    assert.equal(importCall?.args.artifactRef, `$artifact:${registeredArt.id}`);

    // Verify single-use valuesRef was consumed
    await assert.rejects(
      () => consumeValuesRef(valRefRes.valuesRef, { workflowName: 'erp-excel-mixed', workflowDigest: savedMixed.digest, env }),
      /WORKFLOW_REF_INVALID/
    );

    // Verify real drift-logs.json entry with suggestedUiaBundle was appended
    const driftLogsAfterRun = await readDriftLogs(testCasesRoot(env), 'erp-excel-mixed');
    assert.equal(driftLogsAfterRun.length, 1);
    assert.equal(driftLogsAfterRun[0].surface, 'desktop');
    assert.equal(driftLogsAfterRun[0].stepIndex, 4);
    assert.equal(driftLogsAfterRun[0].suggestedUiaBundle?.signals?.className, 'NetUIRibbonTabV2');
    assert.equal(driftLogsAfterRun[0].suggestedUiaBundle?.entries?.[0]?.strategy, 'uia_ancestor_name');
    assert.doesNotMatch(JSON.stringify(driftLogsAfterRun), /"value"\s*:/);

    // 2B. TOCTOU protection: mutating file on disk AFTER browser download MUST block desktop launch!
    await writeFile(xlsxFile, 'TAMPERED_CONTENT_AFTER_REGISTRATION', 'utf8');
    const toctouDesktopCalls = [];
    const toctouRes = await executeMixedWorkflow(savedMixed, {
      resolvedValues: { month_code: '2026-12', dept_filter: 'FINANCE' },
      policyApproved: true,
      env,
      sessionId: 'sess-run-1',
      artifactBridge: bridge,
      browser: {
        lane: mockBrowserLane,
        tab: { key: 'tab-erp', url: currentUrl, browser: { source: 'agent' } },
        state: async () => ({ url: currentUrl, closed: false, dialog: false }),
        call: async (tool, args) => {
          if (tool === 'click' && args.elementId === 'tab-erp:12') {
            return { ok: true, verified: true, artifactId: registeredArt.id };
          }
          return { ok: true, verified: true };
        }
      },
      desktop: {
        call: async (tool, args) => {
          toctouDesktopCalls.push({ tool, args });
          return { ok: true };
        }
      }
    });
    assert.equal(toctouRes.ok, false);
    assert.equal(toctouRes.reason, 'WCU_ARTIFACT_TOCTOU_CHANGED');
    assert.equal(toctouDesktopCalls.length, 0, 'Desktop backend must NEVER be invoked when artifact-bridge TOCTOU fails');

    // 2C. Write desktop step drift MUST NEVER auto-heal -> fail-closed WORKFLOW_MANUAL_BARRIER!
    const writeDriftCalls = [];
    const writeDeskBundle = buildUiaSelectorBundle({
      windowSpec: excelWinCtx,
      controlType: 'Edit',
      automationId: 'DeptFilterMissing',
      name: '部门筛选'
    });
    const pureDesktopWf = {
      version: 2,
      kind: 'desktop_workflow',
      name: 'desktop-write-barrier-check',
      source: 'recorded',
      surfaces: ['desktop'],
      desktopApps: [{ appKey: 'win:excel', processName: 'excel', windowClass: 'XLMAIN' }],
      target: { kind: 'desktop' },
      parameters: [{ key: 'dept_filter', inputType: 'text', sensitive: false, required: true }],
      risky: true,
      hasRiskySteps: true,
      hasManualBarriers: false,
      steps: [
        {
          surface: 'desktop',
          type: 'desktop_set_value',
          appKey: 'win:excel',
          windowSpec: writeDeskBundle.windowSpec,
          uiaBundle: writeDeskBundle,
          inputKey: 'dept_filter',
          inputType: 'text',
          sensitive: false,
          required: true,
          risky: true,
          riskReason: 'desktop_form_input_write'
        }
      ]
    };
    pureDesktopWf.digest = computeWorkflowContentDigest(pureDesktopWf);
    await saveCase(pureDesktopWf, true, env);

    const writeDriftRes = await executeDesktopWorkflow(pureDesktopWf, {
      resolvedValues: { dept_filter: 'FINANCE' },
      policyApproved: true,
      env,
      desktop: {
        getWindowContext: async () => excelWinCtx,
        findTargets: async ({ mode }) => {
          if (mode === 'primary') return { found: false };
          return {
            candidates: [
              {
                runtimeId: 'rt:excel-edit-99',
                ...excelWinCtx,
                controlType: 'Edit',
                automationId: 'DeptFilterNew',
                name: '部门筛选',
                isEnabled: true,
                isOffscreen: false,
                isPassword: false
              }
            ]
          };
        },
        call: async (tool, args) => {
          writeDriftCalls.push({ tool, args });
          return { ok: true };
        }
      }
    });
    assert.equal(writeDriftRes.ok, false);
    assert.equal(writeDriftRes.reason, 'WORKFLOW_MANUAL_BARRIER');
    assert.equal(writeDriftRes.code, 'WORKFLOW_HANDOFF_REQUIRED');
    assert.equal(writeDriftRes.healed, false);
    assert.equal(writeDriftCalls.length, 0, 'Write desktop step must never auto-heal or dispatch');

    // Pure desktop_workflow normal execution succeeds via executeDesktopWorkflow
    const okDeskCalls = [];
    const okDeskRes = await executeDesktopWorkflow(pureDesktopWf, {
      resolvedValues: { dept_filter: 'R_AND_D' },
      policyApproved: true,
      env,
      desktop: {
        findTargets: async () => ({
          found: true,
          target: { runtimeId: 'rt:excel-edit-1', ...excelWinCtx, controlType: 'Edit', automationId: 'DeptFilterMissing', isPassword: false }
        }),
        call: async (tool, args) => {
          okDeskCalls.push({ tool, args });
          return { ok: true };
        }
      }
    });
    assert.equal(okDeskRes.ok, true);
    assert.equal(okDeskRes.kind, 'desktop_workflow');
    assert.equal(okDeskCalls[0]?.args.value, 'R_AND_D');

    // 3. workflow-repin upgrades BOTH suggestedUiaBundle (desktop) AND suggestedSelector (browser)
    const beforeDeskRepin = await getCase('erp-excel-mixed', env);
    const deskRepinRes = await callHttp(httpHandler, 'POST', {
      op: 'workflow-repin',
      name: 'erp-excel-mixed',
      revision: computeWorkflowRevision(beforeDeskRepin),
      digest: computeWorkflowContentDigest(beforeDeskRepin),
      driftId: driftLogsAfterRun[0].driftId,
      stepIndex: 4,
      action: 'apply'
    });
    assert.equal(deskRepinRes.status, 200, `desktop workflow-repin failed: ${deskRepinRes.text}`);
    assert.equal(deskRepinRes.json.driftStatus, 'applied');
    const afterDeskRepin = await getCase('erp-excel-mixed', env);
    assert.equal(afterDeskRepin.steps[4].uiaBundle?.signals?.className, 'NetUIRibbonTabV2');
    assert.equal(afterDeskRepin.steps[4].uiaBundle?.entries?.[0]?.strategy, 'uia_ancestor_name');
    assert.notEqual(afterDeskRepin.digest, beforeDeskRepin.digest);

    // Append browser drift entry & repin suggestedSelector on step 2 (export-xlsx)
    const browserDrift = await appendDriftLog(testCasesRoot(env), {
      workflowName: 'erp-excel-mixed',
      workflowDigest: afterDeskRepin.digest,
      stepIndex: 2,
      healMethod: 'ax_locate_unique',
      oldSelector: '[data-testid="export-xlsx"]',
      suggestedSelector: '[data-testid="export-xlsx-v2"]',
      suggestedScore: 95
    });
    const browserRepinRes = await callHttp(httpHandler, 'POST', {
      op: 'workflow-repin',
      name: 'erp-excel-mixed',
      revision: computeWorkflowRevision(afterDeskRepin),
      digest: computeWorkflowContentDigest(afterDeskRepin),
      driftId: browserDrift.driftId,
      stepIndex: 2,
      action: 'apply'
    });
    assert.equal(browserRepinRes.status, 200, `browser workflow-repin failed: ${browserRepinRes.text}`);
    assert.equal(browserRepinRes.json.driftStatus, 'applied');
    const afterBothRepins = await getCase('erp-excel-mixed', env);
    assert.equal(afterBothRepins.steps[2].selector, '[data-testid="export-xlsx-v2"]');
    assert.ok(afterBothRepins.steps[2].fallbackSelectors.includes('[data-testid="export-xlsx"]'));
    assert.notEqual(afterBothRepins.digest, afterDeskRepin.digest);
  }

  // =========================================================================
  // SUITE 4: WF-05 Fallback Conflict Poisoning Fix (Browser & Desktop UIA)
  // =========================================================================
  {
    // 4A. Browser resolveWorkflowTarget: high-confidence anchor (score >= 85) immune to low-score structural fallback (< 60)
    const stepWithLowFallbacks = {
      type: 'click',
      selector: '[data-testid="open-panel"]',
      fallbackSelectors: ['div > button:nth-of-type(2)', 'div > button', 'text=展开']
    };
    const resBrowserSafe = await resolveWorkflowTarget(
      {
        async getBackendNodeForSelector(_tab, sel) {
          if (sel === '[data-testid="open-panel"]') return { backendNodeId: 101 };
          return { backendNodeId: 202 };
        },
        async send() {
          return { result: { value: 1 } };
        }
      },
      { key: 't1', browser: { source: 'agent' } },
      stepWithLowFallbacks
    );
    assert.equal(resBrowserSafe.found, true, `High-confidence testid must not be poisoned: ${JSON.stringify(resBrowserSafe)}`);
    assert.equal(resBrowserSafe.backendNodeId, 101);
    assert.equal(resBrowserSafe.conflicting, undefined);

    // Two conflicting high-confidence anchors still fail-closed
    const resBrowserConflict = await resolveWorkflowTarget(
      {
        async getBackendNodeForSelector(_tab, sel) {
          if (sel === '#anchor-a') return { backendNodeId: 101 };
          if (sel === '[data-testid="anchor-b"]') return { backendNodeId: 102 };
          return { count: 0 };
        }
      },
      { key: 't1', browser: { source: 'agent' } },
      { type: 'click', selector: '#anchor-a', fallbackSelectors: ['[data-testid="anchor-b"]'] }
    );
    assert.equal(resBrowserConflict.found, false);
    assert.equal(resBrowserConflict.conflicting, true);

    // 4B. Desktop evaluateUiaHealing: high-confidence uia_aid_scoped (>= 85) immune to low-score uia_class_type (< 60)
    const uiaBundle = buildUiaSelectorBundle({
      windowSpec: {
        processName: 'excel',
        windowClass: 'XLMAIN',
        titlePattern: { mode: 'endsWith', pattern: ' - Excel' }
      },
      automationId: 'TabOverview',
      controlType: 'TabItem',
      name: '概览',
      className: 'NetUIRibbonTab',
      ancestorSig: [{ controlType: 'Tab', automationId: 'RibbonTabs', name: '功能区' }],
      patterns: ['SelectionItem']
    });
    // Explicitly append a low-score structural fallback entry (score < 60, uia_class_type)
    uiaBundle.entries.push({
      strategy: 'uia_class_type',
      expr: 'uia://TabItem[class="NetUIRibbonTab"]',
      query: { controlType: 'TabItem', className: 'NetUIRibbonTab' },
      score: 52,
      unique: true
    });

    const uiaHealNotPoisoned = evaluateUiaHealing({
      step: {
        surface: 'desktop',
        type: 'desktop_click',
        actionIntent: 'readonly_nav',
        risky: false,
        windowSpec: uiaBundle.windowSpec,
        uiaBundle,
        textHint: '概览'
      },
      candidates: [
        {
          // Primary anchor matches uniquely (uia_aid_scoped score >= 85), className drifted!
          runtimeId: 'rt:tab-1',
          processName: 'excel',
          windowClass: 'XLMAIN',
          windowTitle: '汇总.xlsx - Excel',
          controlType: 'TabItem',
          automationId: 'TabOverview',
          name: '概览',
          className: 'NetUIRibbonTabV2',
          ancestorSig: [{ controlType: 'Tab', automationId: 'RibbonTabs', name: '功能区' }],
          patterns: ['SelectionItem'],
          isEnabled: true,
          isOffscreen: false,
          isPassword: false
        },
        {
          // Unrelated sibling that only matches low-score uia_class_type (< 60)
          runtimeId: 'rt:tab-2',
          processName: 'excel',
          windowClass: 'XLMAIN',
          windowTitle: '汇总.xlsx - Excel',
          controlType: 'TabItem',
          automationId: 'TabOther',
          name: '其他页面',
          className: 'NetUIRibbonTab',
          ancestorSig: [{ controlType: 'Tab', automationId: 'OtherBar', name: '其他' }],
          patterns: ['SelectionItem'],
          isEnabled: true,
          isOffscreen: false,
          isPassword: false
        }
      ],
      budgetRemaining: 3
    });
    assert.equal(uiaHealNotPoisoned.healed, true, `Low-score uia_class_type fallback must not poison uia_aid_scoped: ${JSON.stringify(uiaHealNotPoisoned)}`);
    assert.equal(uiaHealNotPoisoned.target.runtimeId, 'rt:tab-1');
  }

  // =========================================================================
  // SUITE 5: WF-06 & WF-07 Recorder Filters, Route Generalization, CJK Titles & Dynamic Text
  // =========================================================================
  {
    // 5A. Browser recorder script compiles cleanly, zero .value/.innerHTML/.outerHTML, filters Vue/Element/AntD/Tailwind/HeadlessUI
    new vm.Script(RECORDER_PAGE_SCRIPT);
    assert.doesNotMatch(RECORDER_PAGE_SCRIPT, /\.value\b/);
    assert.doesNotMatch(RECORDER_PAGE_SCRIPT, /\.innerHTML\b/);
    assert.doesNotMatch(RECORDER_PAGE_SCRIPT, /\.outerHTML\b/);

    const listeners = new Map();
    const emitted = [];
    const fakeEl = {
      nodeType: 1,
      tagName: 'BUTTON',
      id: 'el-id-9921-12',
      innerText: '详情',
      classList: ['bg-[#123456]', 'px-4', 'flex', 'data-v-a1b2c3d4', 'card-9f8e7d6c5b', 'action-btn'],
      parentElement: null,
      getAttribute: (k) => (k === 'role' ? 'button' : null),
      closest: () => null,
      querySelector: () => null
    };
    const sandbox = {
      globalThis: {},
      document: {
        addEventListener: (t, fn) => listeners.set(t, fn),
        removeEventListener: (t) => listeners.delete(t),
        querySelectorAll: (sel) => (sel === 'button.action-btn' ? [fakeEl] : []),
        querySelector: () => null
      }
    };
    sandbox.globalThis = sandbox;
    sandbox.__wcuRecordEvent = (raw) => emitted.push(JSON.parse(raw));
    vm.runInNewContext(RECORDER_PAGE_SCRIPT, sandbox);
    listeners.get('click')({ isTrusted: true, target: fakeEl });
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].id, undefined, 'ElementUI dynamic ID el-id-* must be stripped');
    assert.equal(emitted[0].selector, 'button.action-btn', 'Tailwind/Vue/hashed classes must be stripped leaving semantic class');

    // 5B. Numeric/date path generalization + harmless query/hash variations (while redacting tokens!)
    assert.equal(
      generalizeWorkflowRoute('https://erp.example.com/orders/882341/detail'),
      'https://erp.example.com/orders/:num/detail'
    );
    assert.equal(
      generalizeWorkflowRoute('https://erp.example.com/reports/2026-12-05/summary'),
      'https://erp.example.com/reports/:date/summary'
    );
    assert.equal(
      sanitizeUrlForWorkflow('https://erp.example.com/orders/882341/detail').routeTemplate,
      'https://erp.example.com/orders/:num/detail'
    );
    assert.equal(
      routeMatchesTemplate(
        'https://erp.example.com/orders/999002/detail?utm_source=email&_t=170000#top',
        'https://erp.example.com/orders/882341/detail'
      ),
      true
    );
    assert.equal(
      routeMatchesTemplate(
        'https://erp.example.com/orders/999002/detail',
        'https://erp.example.com/orders/:num/detail'
      ),
      true
    );
    assert.equal(
      routeMatchesTemplate(
        'https://erp.example.com/reports/2026-12-12/summary',
        'https://erp.example.com/reports/2026-01-03/summary'
      ),
      true
    );
    assert.equal(
      routeMatchesForReplay(
        'https://erp.example.com/orders/999002/detail?utm_source=mail#section-1',
        'https://erp.example.com/orders/882341/detail'
      ),
      true
    );
    // Token-like secrets & arbitrary business queries remain strictly guarded!
    assert.equal(
      sanitizeUrlForWorkflow('https://erp.example.com/auth/882341/next').urlTemplate,
      'https://erp.example.com/auth/:token/next'
    );
    assert.equal(
      routeMatchesTemplate(
        'https://erp.example.com/orders/999002/detail?token=secret_abc',
        'https://erp.example.com/orders/882341/detail'
      ),
      false
    );
    assert.equal(
      routeMatchesTemplate(
        'https://erp.example.com/orders/999002/detail?project=other',
        'https://erp.example.com/orders/882341/detail'
      ),
      false
    );

    // 5C. CJK / parenthesized / underscore window title patterns
    assert.deepEqual(buildWindowTitlePattern('微信 (张三)'), { mode: 'startsWith', pattern: '微信' });
    assert.deepEqual(buildWindowTitlePattern('微信（研发群）'), { mode: 'startsWith', pattern: '微信' });
    assert.deepEqual(buildWindowTitlePattern('文档-WPS'), { mode: 'endsWith', pattern: '-WPS' });
    assert.deepEqual(buildWindowTitlePattern('报表_2026.xlsx'), { mode: 'contains', pattern: '报表' });
    assert.equal(JSON.stringify(buildWindowTitlePattern('微信 (张三)')).includes('张三'), false);

    // 5D. Expanded dynamic text detection (single-digit counts, timestamps, dates, amounts)
    for (const dyn of ['第 1 页', '14:30', '12月5日', '¥9.9', '待办 3', '未读 (1)']) {
      assert.equal(isDynamicText(dyn), true, `Expected dynamic text detection for "${dyn}"`);
      const webScore = scoreSelectorStability({ strategy: 'aria', expr: `aria/${dyn}[role="button"]`, unique: true });
      assert.ok(webScore.volatileFlags.includes('dynamic_text'), `Browser aria score must flag dynamic_text for "${dyn}"`);
      const uiaScore = scoreUiaSelectorStability({ processName: 'excel', controlType: 'Button', name: dyn });
      assert.ok(uiaScore.volatileFlags.includes('dynamic_text'), `Desktop UIA score must flag dynamic_text for "${dyn}"`);
    }
  }

  console.log(
    JSON.stringify({
      passed: true,
      suite: 'v7-w6b-mixed-workflow-replay',
      wf01LifecycleAndExport: true,
      wf02Wf04MixedReplayAndSelfHealAndRepin: true,
      wf05FallbackConflictImmunity: true,
      wf06RecorderSyncAndRouteGeneralization: true,
      wf07CjkTitlePatternsAndDynamicText: true
    })
  );
} finally {
  await rm(tmpRoot, { recursive: true, force: true });
}
