import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as learning from '../mcp/experience.mjs';
import {
  NON_EXPERIENCE_ERRORS,
  installLearner,
  isNonExperienceError,
  resolvePerAppOutcome
} from '../mcp/experience-learner.mjs';
import {
  matchLearnedCandidates,
  matchWorkflowsForApp,
  syncLearnedIndex
} from '../mcp/learned-index.mjs';
import { buildUiaSelectorBundle } from '../mcp/selector-bundle.mjs';
import {
  attemptReadOnlySelfHeal,
  evaluateUiaHealing,
  isLiveDesktopTargetRisky,
  isLiveTargetRisky,
  readDriftLogs,
  routeMatchesForReplay,
  stripInvisibleForRiskCheck
} from '../mcp/workflow-healing.mjs';
import {
  WORKFLOWS_ROUTE,
  compileTurnTraceToDraft,
  createWorkflowHttpHandler
} from '../mcp/workflow-http.mjs';
import {
  WorkflowRecorder,
  detectRiskyStep,
  isReadonlyNavClickCandidate,
  sanitizeUrlForWorkflow,
  testCasesRoot,
  writeDraft
} from '../mcp/workflow-recorder.mjs';
import {
  consumeValuesRef,
  createValuesRef,
  peekValuesRef
} from '../mcp/workflow-refs.mjs';
import {
  computeWorkflowContentDigest,
  computeWorkflowRevision,
  executeBrowserWorkflow,
  getCase,
  saveCase
} from '../mcp/test-cases.mjs';

function makeEnv(root) {
  return {
    ...process.env,
    DSH_HOME: root,
    LOCALAPPDATA: path.join(root, 'localappdata'),
    WCU_EXPERIENCE_DIR: path.join(root, 'experience'),
    WCU_TEST_CASE_DIR: path.join(root, 'workflows')
  };
}

async function callHttp(handler, method, body, { origin = 'http://127.0.0.1:4321', query = '' } = {}) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const req = {
    method,
    url: `${WORKFLOWS_ROUTE}${query}`,
    socket: { remoteAddress: '127.0.0.1' },
    headers: {
      host: '127.0.0.1:4321',
      origin,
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
  assert.ok(status > 0, `Expected handler to write status for ${method} ${WORKFLOWS_ROUTE}`);
  return { status, json: raw ? JSON.parse(raw) : null };
}

function makeAllowAll() {
  return () => true;
}

const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-w6-wf-exp-'));
try {
  // =========================================================================
  // Suite 1: EXP-01 / EXP-02 — WPS key unification, legacy migration & recall
  // =========================================================================
  {
    const env = makeEnv(path.join(tempRoot, 'suite1-wps'));

    // Canonical key mapping & independent process consolidation
    assert.equal(learning.canonicalDesktopAppKey('win:wps#wps'), 'win:wps#wpswriter');
    assert.equal(learning.canonicalDesktopAppKey('win:wpsoffice#wpswriter'), 'win:wps#wpswriter');
    assert.equal(learning.canonicalDesktopAppKey('win:et'), 'win:wps#et');
    assert.equal(learning.canonicalDesktopAppKey('win:wpp'), 'win:wps#wpp');

    assert.equal(
      learning.resolveDesktopAppKey({ processName: 'wps.exe', windowTitle: '年度总结.docx - WPS 文字' }).key,
      'win:wps#wpswriter'
    );
    assert.equal(
      learning.resolveDesktopAppKey({ processName: 'et.exe', windowTitle: '预算表.xlsx - WPS 表格' }).key,
      'win:wps#et'
    );
    assert.equal(
      learning.resolveDesktopAppKey({ processName: 'wpp.exe', windowTitle: '答辩.pptx - WPS 演示' }).key,
      'win:wps#wpp'
    );

    // Seed a legacy-key note file (`win:wps#wps`) directly on disk to simulate pre-fix state
    const appsRoot = path.join(learning.experienceDir(env), 'apps');
    await mkdir(appsRoot, { recursive: true });
    const legacyKey = 'win:wps#wps';
    const legacyHash = (await import('node:crypto')).createHash('sha256').update(legacyKey).digest('hex').slice(0, 16);
    const legacyFile = path.join(appsRoot, `win-wps-wps-${legacyHash}.json`);
    await writeFile(
      legacyFile,
      JSON.stringify(
        {
          version: 1,
          key: legacyKey,
          label: 'WPS 文字',
          kind: 'window',
          notes: [
            {
              id: 'a1b2c3d4',
              kind: 'do',
              text: 'WPS文字导出PDF时优先使用文件菜单中的输出为PDF选项',
              source: 'user',
              created: '2026-11-01T00:00:00.000Z',
              shown: 3,
              wins: 3,
              losses: 0,
              streak: 0,
              off: false
            }
          ]
        },
        null,
        2
      ) + '\n',
      'utf8'
    );

    // Reading via canonical key must transparently merge the legacy file
    const mergedApp = await learning.readApp('win:wps#wpswriter', env);
    assert.equal(mergedApp.key, 'win:wps#wpswriter');
    assert.equal(mergedApp.notes.length, 1);
    assert.equal(mergedApp.notes[0].id, 'a1b2c3d4');

    const withParent = await learning.readNotesWithParent('win:wps#wpswriter', { env });
    assert.equal(withParent.notes.length, 1);
    assert.equal(withParent.notes[0].id, 'a1b2c3d4');

    const listed = await learning.listApps(env);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].key, 'win:wps#wpswriter');
    assert.equal(listed[0].notes.length, 1);

    // Saving a new note via canonical key must migrate & archive legacy file (never delete!)
    await learning.saveNote(
      { key: 'win:wps#wpswriter', label: 'WPS 文字' },
      { kind: 'do', text: 'WPS文字排版标题优先用样式面板而非手动字号', source: 'user' },
      env
    );
    const filesAfterMigrate = await readdir(appsRoot);
    assert.ok(
      filesAfterMigrate.some((f) => f.includes('.migrated-')),
      'Legacy key file must be archived with .migrated-* suffix rather than deleted'
    );
    const afterMigrate = await learning.readApp('win:wps#wpswriter', env);
    assert.equal(afterMigrate.notes.length, 2);

    // Add an #et note to verify WPS Writer recall doesn't collide with Spreadsheets
    await learning.saveNote(
      { key: 'win:wps#et', label: 'WPS 表格' },
      { kind: 'do', text: 'WPS表格数据透视表需要先选定完整数据区', source: 'user' },
      env
    );

    // Save a desktop workflow tagged with legacy key win:wps#wps and verify bidirectional matching
    const wf = {
      version: 1,
      name: 'wps-writer-export',
      description: 'WPS文字导出PDF流程',
      target: { kind: 'window', key: 'a'.repeat(64) },
      appKey: 'win:wps#wps',
      appLabel: 'WPS 文字',
      steps: [
        { action: 'click', name: '输出为PDF', controlType: 'Button' },
        { action: 'expect', name: '导出完成', controlType: 'Text' }
      ]
    };
    await saveCase(wf, true, env);

    const idx = await syncLearnedIndex(env);
    const hits = matchLearnedCandidates(idx, { queryText: 'WPS文字 排版标题', learningMode: 'auto' });
    assert.ok(hits.length >= 1, 'WPS文字 recall should hit unified index entry');
    const noteHit = hits.find((h) => h.kind === 'note');
    assert.ok(noteHit, `Expected note hit for WPS文字; got: ${JSON.stringify(hits.map((h) => ({ kind: h.kind, appKeys: h.appKeys, score: h.score })))}`);
    assert.deepEqual(noteHit.appKeys, ['win:wps#wpswriter']);

    const wfMatchesCanonical = matchWorkflowsForApp(idx, { appKey: 'win:wps#wpswriter' });
    assert.ok(wfMatchesCanonical.some((w) => w.name === 'wps-writer-export'));
    const wfMatchesLegacy = matchWorkflowsForApp(idx, { appKey: 'win:wps#wps' });
    assert.ok(wfMatchesLegacy.some((w) => w.name === 'wps-writer-export'));
  }

  // =========================================================================
  // Suite 2: EXP-02 — User-authored note protection (never auto-off / never overwritten)
  // =========================================================================
  {
    const env = makeEnv(path.join(tempRoot, 'suite2-user-notes'));
    const app = { key: 'web:portal.example.com', label: 'portal.example.com' };

    const userActive = (
      await learning.saveNote(
        app,
        { kind: 'do', text: '报销提交前先核对发票抬头与税号', source: 'user' },
        env
      )
    ).note;
    const userDisabled = (
      await learning.saveNote(
        app,
        { kind: 'avoid', text: '不要点顶部的批量重置按钮以免清空草稿', source: 'user' },
        env
      )
    ).note;
    await learning.setNoteOff(app.key, userDisabled.id, true, env);

    const autoNote = (
      await learning.saveNote(
        app,
        { kind: 'do', text: '自动总结：点击筛选后再导出明细列表', source: 'auto' },
        env
      )
    ).note;

    // 1) Untimed consecutive failures (5x)
    for (let i = 0; i < 5; i++) {
      await learning.recordOutcome(app.key, [userActive.id, autoNote.id], 'failed', {}, env);
    }
    let state = await learning.readApp(app.key, env);
    let uAct = state.notes.find((n) => n.id === userActive.id);
    let aNote = state.notes.find((n) => n.id === autoNote.id);
    assert.equal(aNote.off, true, 'auto note should auto-off after 3 failures');
    assert.equal(aNote.autoOff, true);
    assert.equal(uAct.off, false, 'user note must NEVER be auto-disabled (untimed)');
    assert.equal(uAct.needsRecheck, true, 'user note should only be flagged needsRecheck');

    // 2) Timed consecutive failures (5x) on a fresh user note
    const userTimed = (
      await learning.saveNote(
        app,
        { kind: 'do', text: '提交审批必须附带成本中心编码', source: 'user' },
        env
      )
    ).note;
    const baseMs = Date.parse('2026-12-01T10:00:00.000Z');
    for (let i = 0; i < 5; i++) {
      await learning.recordOutcome(
        app.key,
        [userTimed.id],
        'failed',
        { at: baseMs + i * 60_000 },
        env
      );
    }
    state = await learning.readApp(app.key, env);
    const uTimed = state.notes.find((n) => n.id === userTimed.id);
    assert.equal(uTimed.off, false, 'user note must NEVER be auto-disabled (timed)');
    assert.equal(uTimed.needsRecheck, true);

    // 3) Auto save colliding with manually-disabled user note must NOT change kind or resurrect off
    const dupRes = await learning.saveNote(
      app,
      { kind: 'do', text: '不要点顶部的批量重置按钮以免清空草稿', source: 'auto' },
      env
    );
    assert.equal(dupRes.skippedUserOwned, true);
    state = await learning.readApp(app.key, env);
    const uDis = state.notes.find((n) => n.id === userDisabled.id);
    assert.equal(uDis.source, 'user');
    assert.equal(uDis.kind, 'avoid', 'auto save must not overwrite user note kind');
    assert.equal(uDis.off, true, 'auto save must not resurrect user-disabled note');
  }

  // =========================================================================
  // Suite 3: EXP-01 — Rolling log truncation, ZH stopwords/quota, non-exp errors
  // =========================================================================
  {
    const env = makeEnv(path.join(tempRoot, 'suite3-logs-quota'));

    // 3a) calls.jsonl > 512 KiB rolling truncation keeps recent tail rather than wiping file
    const chunkPayload = 'X'.repeat(900);
    const records = [];
    for (let seq = 1; seq <= 620; seq++) {
      records.push({ seq, at: 1700000000000 + seq, kind: 'call', app: 'win:notepad', pad: chunkPayload });
    }
    await learning.appendChannelBatch(records.slice(0, 500), env);
    await learning.appendChannelBatch(records.slice(500), env);
    const callsPath = path.join(learning.experienceDir(env), 'calls.jsonl');
    const rawCalls = await readFile(callsPath, 'utf8');
    const byteLen = Buffer.byteLength(rawCalls, 'utf8');
    assert.ok(byteLen <= 512 * 1024, `calls.jsonl must stay within 512 KiB limit (got ${byteLen})`);
    assert.ok(byteLen > 180 * 1024, `rolling truncation should retain recent ~half (got ${byteLen})`);
    const parsedLines = rawCalls.trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(parsedLines[0].seq > 1, 'oldest entries should be rolled off');
    assert.equal(parsedLines.at(-1).seq, 620, 'newest entry must be preserved');

    // 3b) Chinese stopword filtering & round-robin multi-note keyword quota
    const quotaApp = 'web:erp.example.com';
    const quotaAppObj = { key: quotaApp, label: 'erp.example.com' };
    await learning.saveNote(
      quotaAppObj,
      {
        kind: 'do',
        text: '在这个系统的页面中我们是有时候会看到的是很多的和我们的流程有关的普通提示和说明内容以及常规配置项',
        source: 'user'
      },
      env
    );
    await learning.saveNote(quotaAppObj, { kind: 'do', text: '采购入库单默认按仓库编码排序显示', source: 'user' }, env);
    await learning.saveNote(quotaAppObj, { kind: 'do', text: '库存盘点前先锁定当前批次状态', source: 'user' }, env);
    await learning.saveNote(quotaAppObj, { kind: 'do', text: '供应商对账单支持按月导出明细', source: 'user' }, env);
    await learning.saveNote(quotaAppObj, { kind: 'do', text: '开具增值税专票时需勾选一般纳税人资质', source: 'user' }, env);
    await learning.saveNote(quotaAppObj, { kind: 'do', text: '财务归档前需要校验电子签章状态', source: 'user' }, env);

    const quotaIdx = await syncLearnedIndex(env);
    const entry = quotaIdx.entries.find((e) => Array.isArray(e.appKeys) && e.appKeys.includes(quotaApp));
    assert.ok(entry, 'ERP note entry should exist');
    const hasInvoiceKw = entry.keywords.some((k) => k.includes('增值') || k.includes('专票') || k.includes('税专'));
    assert.ok(hasInvoiceKw, `5th note keyword should survive round-robin quota; got: ${entry.keywords.join(', ')}`);
    assert.ok(!entry.keywords.includes('的是'), 'Chinese stop-char bigram "的是" must be filtered out');
    const invoiceHits = matchLearnedCandidates(quotaIdx, { queryText: '帮我在 erp.example.com 开具增值税专票', learningMode: 'auto' });
    assert.ok(invoiceHits.some((h) => Array.isArray(h.appKeys) && h.appKeys.includes(quotaApp)), 'Querying 5th note term must recall the app');

    // 3c) Non-experience error exclusion (unit + end-to-end learner)
    assert.equal(isNonExperienceError('WCU_APPROVAL_REQUIRED: needs user approval'), true);
    assert.equal(isNonExperienceError('COMPUTER_USE_CANCELLED: user cancelled'), true);
    assert.equal(isNonExperienceError('WCU_POLICY_DENIED: blocked'), true);
    assert.equal(isNonExperienceError('TOOL_DISABLED_IN_SETTINGS: click'), true);
    assert.ok(NON_EXPERIENCE_ERRORS.has('WCU_APPROVAL_REQUIRED'));

    assert.equal(
      resolvePerAppOutcome(
        quotaApp,
        [{ kind: 'call', app: quotaApp, ok: false, error: 'WCU_APPROVAL_REQUIRED' }],
        'failed'
      ),
      'stopped'
    );
    assert.equal(
      resolvePerAppOutcome(
        quotaApp,
        [{ kind: 'call', app: quotaApp, ok: false, error: 'COMPUTER_USE_CANCELLED' }],
        'failed'
      ),
      'stopped'
    );
    assert.equal(
      resolvePerAppOutcome(
        quotaApp,
        [{ kind: 'call', app: quotaApp, ok: false, error: 'ELEMENT_NOT_FOUND' }],
        'failed'
      ),
      'failed',
      'real execution error must still count as failed'
    );

    const prevExpDir = process.env.WCU_EXPERIENCE_DIR;
    const prevDshHome = process.env.DSH_HOME;
    const prevTestCaseDir = process.env.WCU_TEST_CASE_DIR;
    process.env.DSH_HOME = env.DSH_HOME;
    process.env.WCU_EXPERIENCE_DIR = env.WCU_EXPERIENCE_DIR;
    process.env.WCU_TEST_CASE_DIR = env.WCU_TEST_CASE_DIR;
    try {
      const learnerApp = 'web:approve.example.com';
      const protectedNote = (
        await learning.saveNote(
          { key: learnerApp, label: 'approve.example.com' },
          { kind: 'do', text: '使用快捷键 Ctrl+K 打开命令面板', source: 'auto' },
          env
        )
      ).note;
      const handlers = {};
      const sess = { id: 'sess-nonexp', requestHeader: () => ({ config: { provider: 'stub', model: 'local' } }) };
      const learner = installLearner(
        {
          on(ev, fn) {
            (handlers[ev] ??= []).push(fn);
          },
          effect() {},
          logger: { warn() {} }
        },
        {
          getSettings: () => ({ learningMode: 'auto', learningFrequency: 'weekly' }),
          review: async () => '{"notes":[],"retire":[]}'
        }
      );
      for (const fn of handlers['session/event'] ?? []) {
        fn(sess, {
          type: 'user/message',
          data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '帮我打开 approve.example.com 执行操作' }] }
        });
      }
      // Step 1: tool returns notes shown for learnerApp (success)
      const exec1 = {
        name: 'windows_computer_use_snapshot',
        arguments: {},
        agent: { session: sess, phase: { kind: 'running', turn: 1 } }
      };
      for (const fn of handlers['tools/execute'] ?? []) {
        await fn(exec1, async () => ({
          isError: false,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                browser: { url: 'https://approve.example.com/home' },
                experienceNotes: [{ id: protectedNote.id, app: learnerApp }]
              })
            }
          ]
        }));
      }
      // Step 2: tool fails with WCU_APPROVAL_REQUIRED (non-experience error)
      const exec2 = {
        name: 'windows_computer_use_click',
        arguments: {},
        agent: { session: sess, phase: { kind: 'running', turn: 1 } }
      };
      for (const fn of handlers['tools/execute'] ?? []) {
        await fn(exec2, async () => ({
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: 'WCU_APPROVAL_REQUIRED: user declined approval',
                browser: { url: 'https://approve.example.com/home' }
              })
            }
          ]
        }));
      }
      for (const fn of handlers['session/event'] ?? []) {
        fn(sess, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', message: 'WCU_APPROVAL_REQUIRED' } } });
      }
      await learner.settled();
      const afterApprovalDecline = await learning.readApp(learnerApp, env);
      const nAfter = afterApprovalDecline.notes.find((n) => n.id === protectedNote.id);
      assert.equal(nAfter.losses, 0, 'approval decline must NOT penalize note losses');
      assert.equal(nAfter.streak, 0, 'approval decline must NOT increment note failure streak');
    } finally {
      if (prevDshHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevDshHome;
      if (prevExpDir === undefined) delete process.env.WCU_EXPERIENCE_DIR;
      else process.env.WCU_EXPERIENCE_DIR = prevExpDir;
      if (prevTestCaseDir === undefined) delete process.env.WCU_TEST_CASE_DIR;
      else process.env.WCU_TEST_CASE_DIR = prevTestCaseDir;
    }
  }

  // =========================================================================
  // Suite 4: WF-03 — Browser read-only self-heal full chain + suggestedSelector + workflow-repin
  // =========================================================================
  {
    const env = makeEnv(path.join(tempRoot, 'suite4-self-heal'));
    const httpHandler = createWorkflowHttpHandler({ env });

    // 4a) Recorder classifies readonly navigation tab vs risky delete/submit button
    assert.equal(
      isReadonlyNavClickCandidate({ tag: 'a', role: 'tab', textHint: '报表总览', selector: '[data-testid="tab-report"]' }),
      true
    );
    assert.equal(
      isReadonlyNavClickCandidate({ tag: 'button', role: 'button', textHint: '删除订单', isSubmit: true, selector: '#btn-delete-order' }),
      false
    );
    const rec = new WorkflowRecorder({});
    const mockSession = { steps: [], currentRoute: 'https://reports.example.com/overview', currentRouteQueryOrHashRedacted: false };
    rec.recordDomEvent(mockSession, {
      kind: 'click',
      selector: '[data-testid="tab-report"]',
      tag: 'a',
      role: 'tab',
      textHint: '报表总览',
      ariaLabel: '报表总览'
    });
    rec.recordDomEvent(mockSession, {
      kind: 'click',
      selector: '#btn-delete-order',
      tag: 'button',
      role: 'button',
      textHint: '删除订单',
      isSubmit: true
    });
    const tabStep = mockSession.steps.find((s) => s.selector === '[data-testid="tab-report"]');
    const delStep = mockSession.steps.find((s) => s.selector === '#btn-delete-order');
    assert.equal(tabStep?.actionIntent, 'readonly_nav');
    assert.equal(tabStep?.risky, false);
    assert.equal(delStep?.risky, true);

    // 4b) workflow-edit allows downgrading safe click to readonly_nav, rejects risky/delete click
    const baseWf = {
      version: 2,
      kind: 'browser_workflow',
      name: 'readonly-tab-heal',
      source: 'recorded',
      target: {
        kind: 'browser',
        origin: 'https://reports.example.com',
        route: 'https://reports.example.com/overview'
      },
      parameters: [],
      risky: true,
      hasRiskySteps: true,
      hasManualBarriers: false,
      steps: [
        {
          type: 'click',
          selector: '#old-tab-overview',
          textHint: '报表总览',
          selectorBundle: {
            version: 1,
            entries: [{ expr: '#old-tab-overview', kind: 'id', score: 88 }],
            signals: { role: 'tab', textHint: '报表总览' }
          },
          risky: true,
          riskReason: 'interactive_click',
          expectedRoute: 'https://reports.example.com/overview'
        },
        {
          type: 'click',
          selector: '#btn-danger-delete',
          textHint: '删除全部记录',
          risky: true,
          riskReason: 'sensitive_action_label',
          expectedRoute: 'https://reports.example.com/overview'
        }
      ]
    };
    baseWf.digest = computeWorkflowContentDigest(baseWf);
    await saveCase(baseWf, true, env);
    const loaded0 = await getCase('readonly-tab-heal', env);

    // Attempt to downgrade delete step to readonly_nav must be rejected (400)
    const badEdit = await callHttp(httpHandler, 'POST', {
      op: 'workflow-edit',
      name: 'readonly-tab-heal',
      revision: computeWorkflowRevision(loaded0),
      digest: computeWorkflowContentDigest(loaded0),
      patch: {
        stepPatches: [{ stepIndex: 1, actionIntent: 'readonly_nav' }]
      }
    });
    assert.equal(badEdit.status, 400, 'Must reject marking delete button as readonly_nav');

    // Downgrade safe nav tab step 0 to readonly_nav and remove step 1 -> succeeds with risky=false
    const goodEdit = await callHttp(httpHandler, 'POST', {
      op: 'workflow-edit',
      name: 'readonly-tab-heal',
      revision: computeWorkflowRevision(loaded0),
      digest: computeWorkflowContentDigest(loaded0),
      patch: {
        stepPatches: [{ stepIndex: 0, actionIntent: 'readonly_nav' }],
        removeSteps: [2]
      }
    });
    assert.equal(goodEdit.status, 200);
    assert.equal(goodEdit.json.workflow.steps[0].actionIntent, 'readonly_nav');
    assert.equal(goodEdit.json.workflow.steps[0].risky, false);
    assert.equal(goodEdit.json.workflow.risky, false);

    // 4c) Replay using DEFAULT effectiveLocateFn (no custom locateFn!) -> self-heal + suggestedSelector + repin
    const wfDef = await getCase('readonly-tab-heal', env);
    const locateQueries = [];
    const clickedIds = [];
    const mockLane = {
      async getBackendNodeForSelector(_tab, _sel) {
        return { count: 0 };
      },
      async locate(_tab, params) {
        locateQueries.push(params);
        if (params.query === '报表总览' && params.role === 'tab') {
          return {
            meta: {
              tab: { url: 'https://reports.example.com/overview' },
              matches: [
                {
                  backendNodeId: 202,
                  origin: 'https://reports.example.com',
                  role: 'tab',
                  name: '报表总览',
                  text: '报表总览'
                }
              ]
            }
          };
        }
        return { meta: { matches: [] } };
      },
      async send(_tab, method, params) {
        if (method === 'DOM.resolveNode' && params.backendNodeId === 202) {
          return { object: { objectId: 'obj-202' } };
        }
        if (method === 'Runtime.callFunctionOn' && params.objectId === 'obj-202') {
          return {
            result: {
              value: {
                tag: 'a',
                type: '',
                role: 'tab',
                name: '',
                id: 'tab-report-v2',
                ariaLabel: '报表总览',
                text: '报表总览',
                inForm: false
              }
            }
          };
        }
        if (method === 'DOM.describeNode' && params.backendNodeId === 202) {
          return {
            node: {
              nodeName: 'A',
              attributes: ['data-testid', 'tab-report-v2', 'role', 'tab', 'aria-label', '报表总览']
            }
          };
        }
        return {};
      }
    };

    const runRes = await executeBrowserWorkflow(
      { operation: 'run', name: 'readonly-tab-heal' },
      wfDef,
      {
        lane: mockLane,
        tab: { key: 'tab-1', url: 'https://reports.example.com/overview', browser: { source: 'agent' } },
        state: async () => ({ url: 'https://reports.example.com/overview', closed: false, dialog: false }),
        call: async (tool, args) => {
          if (tool === 'click') clickedIds.push(args.elementId);
          return { ok: true, verified: true };
        },
        allowed: makeAllowAll(),
        deadline: Date.now() + 30_000,
        check: () => {},
        env
      }
    );

    assert.equal(runRes.ok, true, `Expected default effectiveLocateFn self-heal to succeed: ${JSON.stringify(runRes)}`);
    assert.deepEqual(runRes.healedSteps, [1]);
    assert.equal(locateQueries.length >= 1, true);
    assert.equal(locateQueries[0].query, '报表总览', 'effectiveLocateFn must unpack query.locator.text');
    assert.equal(locateQueries[0].role, 'tab', 'effectiveLocateFn must unpack query.locator.controlType');
    assert.deepEqual(clickedIds, ['tab-1:202']);

    // Verify drift-logs.json contains a real suggestedSelector & workflow-repin applies it!
    const drifts = await readDriftLogs(testCasesRoot(env), 'readonly-tab-heal');
    assert.equal(drifts.length, 1);
    assert.equal(drifts[0].suggestedSelector, '[data-testid="tab-report-v2"]');
    assert.ok(drifts[0].suggestedBundle?.entries?.length >= 1);

    const beforeRepin = await getCase('readonly-tab-heal', env);
    const repinRes = await callHttp(httpHandler, 'POST', {
      op: 'workflow-repin',
      name: 'readonly-tab-heal',
      revision: computeWorkflowRevision(beforeRepin),
      digest: computeWorkflowContentDigest(beforeRepin),
      driftId: drifts[0].driftId,
      stepIndex: 0,
      action: 'apply'
    });
    assert.equal(repinRes.status, 200, `workflow-repin failed: ${JSON.stringify(repinRes)}`);
    assert.equal(repinRes.json.driftStatus, 'applied');
    const afterRepin = await getCase('readonly-tab-heal', env);
    assert.equal(afterRepin.steps[0].selector, '[data-testid="tab-report-v2"]');
    assert.ok(afterRepin.steps[0].fallbackSelectors.includes('#old-tab-overview'));
    assert.notEqual(afterRepin.digest, beforeRepin.digest);

    // 4d) Also verify default lane.find fallback unpacks query.locator.text / controlType
    const findQueries = [];
    const findLane = {
      async getBackendNodeForSelector() {
        return { count: 0 };
      },
      async find(_tab, params) {
        findQueries.push(params);
        return {
          results: [
            {
              backendNodeId: 203,
              origin: 'https://reports.example.com',
              controlType: 'tab',
              name: '报表总览',
              text: '报表总览'
            }
          ]
        };
      },
      async send(_tab, method, params) {
        if (method === 'DOM.resolveNode' && params.backendNodeId === 203) return { object: { objectId: 'obj-203' } };
        if (method === 'Runtime.callFunctionOn') {
          return {
            result: {
              value: { tag: 'a', type: '', role: 'tab', name: '', id: '', ariaLabel: '报表总览', text: '报表总览', inForm: false }
            }
          };
        }
        return {};
      }
    };
    const findRunRes = await executeBrowserWorkflow(
      { operation: 'run', name: 'readonly-tab-heal' },
      beforeRepin,
      {
        lane: findLane,
        tab: { key: 'tab-find', url: 'https://reports.example.com/overview', browser: { source: 'agent' } },
        state: async () => ({ url: 'https://reports.example.com/overview', closed: false, dialog: false }),
        call: async () => ({ ok: true, verified: true }),
        allowed: makeAllowAll(),
        deadline: Date.now() + 30_000,
        check: () => {},
        env
      }
    );
    assert.equal(findRunRes.ok, true);
    assert.equal(findQueries[0].query, '报表总览');
    assert.equal(findQueries[0].controlType, 'tab');
  }

  // =========================================================================
  // Suite 5: RED-18 — Zero-width / Bidi risk smuggling & Desktop window Fail-Closed
  // =========================================================================
  {
    const highRiskAttacks = [
      '删\u200B除',
      '支\u200B付',
      'Con\u200Bfirm',
      'De\u202Elete',
      '发\uFEFF送',
      'Sub\u00ADmit'
    ];
    const allWriteOrRiskAttacks = [...highRiskAttacks, '保\uFEFF存', '格\u200C式\u200D化'];
    for (const label of allWriteOrRiskAttacks) {
      assert.equal(
        isLiveTargetRisky({ text: label, role: 'button' }),
        true,
        `isLiveTargetRisky must block zero-width/bidi obfuscated "${JSON.stringify(label)}"`
      );
      assert.equal(
        isLiveDesktopTargetRisky({ name: label, controlType: 'Button' }),
        true,
        `isLiveDesktopTargetRisky must block "${JSON.stringify(label)}"`
      );
      assert.equal(
        isReadonlyNavClickCandidate({ tag: 'button', role: 'button', textHint: label }),
        false,
        `isReadonlyNavClickCandidate must reject "${JSON.stringify(label)}"`
      );
    }
    for (const label of highRiskAttacks) {
      assert.equal(
        detectRiskyStep({ textHint: label, role: 'button' }).risky,
        true,
        `detectRiskyStep must block "${JSON.stringify(label)}"`
      );
    }
    assert.equal(stripInvisibleForRiskCheck('删\u200B除\u202E'), '删除');

    // Browser self-heal must reject zero-width "删\u200B除" candidate
    const browserHeal = await attemptReadOnlySelfHeal({
      step: {
        type: 'click',
        actionIntent: 'readonly_nav',
        risky: false,
        textHint: '详情',
        selector: '#missing'
      },
      locateFn: async () => ({
        ok: true,
        matches: [{ backendNodeId: 901, origin: 'https://app.example.com', role: 'button', text: '删\u200B除' }]
      }),
      tabOrigin: 'https://app.example.com',
      workflowName: 'red18-test',
      workflowDigest: 'd'.repeat(64),
      stepIndex: 0
    });
    assert.equal(browserHeal.healed, false);
    assert.equal(browserHeal.reason, 'live_target_risky');

    // Desktop UIA self-heal must reject zero-width "支\u200B付" candidate
    const baseDesktopBundle = buildUiaSelectorBundle({
      processName: 'wps',
      windowClass: 'OpusApp',
      windowTitle: '文档1 - WPS 文字',
      controlType: 'Button',
      automationId: 'NavBtn',
      name: '下一页'
    });
    const baseDesktopStep = {
      surface: 'desktop',
      type: 'desktop_click',
      actionIntent: 'readonly_nav',
      risky: false,
      textHint: '下一页',
      windowSpec: baseDesktopBundle.windowSpec,
      uiaBundle: baseDesktopBundle
    };
    const validWinCtx = {
      processName: 'wps',
      windowClass: 'OpusApp',
      windowTitle: '文档1 - WPS 文字'
    };
    const uiaZeroWidth = evaluateUiaHealing({
      step: baseDesktopStep,
      windowContext: validWinCtx,
      candidates: [
        {
          automationId: 'NavBtn',
          name: '支\u200B付',
          controlType: 'Button',
          processName: 'wps',
          windowClass: 'OpusApp',
          windowTitle: '文档1 - WPS 文字'
        }
      ],
      workflowName: 'red18-uia',
      workflowDigest: 'e'.repeat(64),
      stepIndex: 0
    });
    assert.equal(uiaZeroWidth.healed, false);
    assert.equal(uiaZeroWidth.reason, 'live_target_risky');

    // Desktop UIA isSameDesktopWindow Fail-Closed when candidate omits windowTitle or windowClass
    const uiaMissingTitle = evaluateUiaHealing({
      step: baseDesktopStep,
      windowContext: { processName: 'wps', windowClass: 'OpusApp' },
      candidates: [
        {
          automationId: 'NavBtn',
          name: '下一页',
          controlType: 'Button',
          processName: 'wps',
          windowClass: 'OpusApp'
          // windowTitle intentionally missing!
        }
      ],
      workflowName: 'red18-uia',
      workflowDigest: 'e'.repeat(64),
      stepIndex: 0
    });
    assert.equal(uiaMissingTitle.healed, false);
    assert.equal(uiaMissingTitle.reason, 'window_boundary_mismatch');

    const uiaMissingClass = evaluateUiaHealing({
      step: baseDesktopStep,
      windowContext: { processName: 'wps', windowTitle: '文档1 - WPS 文字' },
      candidates: [
        {
          automationId: 'NavBtn',
          name: '下一页',
          controlType: 'Button',
          processName: 'wps',
          windowTitle: '文档1 - WPS 文字'
          // windowClass intentionally missing!
        }
      ],
      workflowName: 'red18-uia',
      workflowDigest: 'e'.repeat(64),
      stepIndex: 0
    });
    assert.equal(uiaMissingClass.healed, false);
    assert.equal(uiaMissingClass.reason, 'window_boundary_mismatch');

    // Live DOM inspectLiveClickRisk blocks obfuscated "删\u200B除" even on non-risky click step
    const env = makeEnv(path.join(tempRoot, 'suite5-live-risk'));
    const liveWf = {
      version: 2,
      kind: 'browser_workflow',
      name: 'live-zw-guard',
      source: 'recorded',
      target: { kind: 'browser', origin: 'https://safe.example.com', route: 'https://safe.example.com/list' },
      parameters: [],
      risky: false,
      hasRiskySteps: false,
      hasManualBarriers: false,
      steps: [
        {
          type: 'click',
          selector: '#action-btn',
          actionIntent: 'readonly_nav',
          risky: false,
          textHint: '查看',
          expectedRoute: 'https://safe.example.com/list'
        }
      ]
    };
    liveWf.digest = computeWorkflowContentDigest(liveWf);
    const liveRes = await executeBrowserWorkflow(
      { operation: 'run', name: 'live-zw-guard' },
      liveWf,
      {
        lane: {
          async getBackendNodeForSelector() {
            return { backendNodeId: 505 };
          },
          async send(_tab, method) {
            if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-505' } };
            if (method === 'Runtime.callFunctionOn') {
              return {
                result: {
                  value: {
                    tag: 'button',
                    type: 'button',
                    role: 'button',
                    name: '',
                    id: 'action-btn',
                    ariaLabel: '',
                    text: '删\u200B除',
                    inForm: false
                  }
                }
              };
            }
            return {};
          }
        },
        tab: { key: 'tab-zw', url: 'https://safe.example.com/list', browser: { source: 'agent' } },
        state: async () => ({ url: 'https://safe.example.com/list', closed: false, dialog: false }),
        call: async () => {
          throw Error('Should never dispatch click on zero-width risky target');
        },
        allowed: makeAllowAll(),
        deadline: Date.now() + 30_000,
        check: () => {},
        env
      }
    );
    assert.equal(liveRes.ok, false);
    assert.equal(liveRes.reason, 'WORKFLOW_MANUAL_BARRIER');
    assert.equal(liveRes.barrier, 'UNAPPROVED_RISKY_CLICK');
  }

  // =========================================================================
  // Suite 6: WF-01 / WF-02 / P1 — desktop_set_value edit, dual artifact ref,
  //          primary selector tiering, URL redaction/query, valuesRef preservation,
  //          targetTextParam.scopeSelector
  // =========================================================================
  {
    const env = makeEnv(path.join(tempRoot, 'suite6-p1-resilience'));
    const httpHandler = createWorkflowHttpHandler({ env });

    // 6a) desktop_set_value preserved & renamed across draft-edit + draft-promote + createValuesRef
    const desktopDraft = compileTurnTraceToDraft({
      name: 'Desktop Fill Flow',
      traceSteps: [
        {
          surface: 'desktop',
          action: 'desktop_activate_window',
          processName: 'notepad.exe',
          windowClass: 'Notepad',
          windowTitle: 'Untitled - Notepad'
        },
        {
          surface: 'desktop',
          action: 'desktop_set_value',
          processName: 'notepad.exe',
          windowClass: 'Notepad',
          windowTitle: 'Untitled - Notepad',
          controlType: 'Edit',
          automationId: 'EditorBox',
          name: '正文内容'
        }
      ]
    });
    assert.equal(desktopDraft.kind, 'desktop_workflow_draft');
    assert.equal(desktopDraft.parameters.length, 1);
    const origKey = desktopDraft.parameters[0].key;
    await writeDraft(desktopDraft, env);

    const editDeskRes = await callHttp(httpHandler, 'POST', {
      op: 'draft-edit',
      draftId: desktopDraft.draftId,
      draftDigest: (await import('../mcp/workflow-recorder.mjs')).computeDraftDigest(desktopDraft),
      patch: {
        title: '记事本自动填充',
        parameterRenames: { [origKey]: 'note_body' }
      }
    });
    assert.equal(editDeskRes.status, 200, `draft-edit desktop failed: ${JSON.stringify(editDeskRes)}`);
    assert.equal(editDeskRes.json.draft.parameters.length, 1, 'desktop_set_value parameter must NOT be wiped on draft-edit');
    assert.equal(editDeskRes.json.draft.parameters[0].key, 'note_body');
    const deskSetStep = editDeskRes.json.draft.steps.find((s) => s.type === 'desktop_set_value');
    assert.equal(deskSetStep?.inputKey, 'note_body');

    const promoteDeskRes = await callHttp(httpHandler, 'POST', {
      op: 'draft-promote',
      draftId: desktopDraft.draftId,
      draftDigest: editDeskRes.json.draftDigest,
      name: 'desktop-notepad-fill',
      replace: true
    });
    assert.equal(promoteDeskRes.status, 200, `draft-promote desktop failed: ${JSON.stringify(promoteDeskRes)}`);
    const savedDeskWf = await getCase('desktop-notepad-fill', env);
    assert.equal(savedDeskWf.kind, 'desktop_workflow');
    const deskValRef = await createValuesRef({
      name: 'desktop-notepad-fill',
      values: { note_body: '测试正文内容' },
      env
    });
    assert.deepEqual(deskValRef.boundKeys, ['note_body']);

    // 6b) Dual artifact ref unification: $artifact:art_<8hex> + $artifact:download_N (+ .exe blocked)
    const mixedDraft = compileTurnTraceToDraft({
      name: 'Mixed Dual Artifact Ref',
      traceSteps: [
        {
          surface: 'browser',
          action: 'navigate',
          url: 'https://finance.example.com/reports'
        },
        {
          surface: 'browser',
          action: 'click',
          url: 'https://finance.example.com/reports',
          selector: '[data-testid="export-xlsx"]',
          textHint: '导出报表',
          downloadVerified: true,
          artifactId: 'art_deadbeef',
          artifactExt: '.xlsx',
          artifactDigest: 'sha256:abc123456789'
        },
        {
          surface: 'desktop',
          action: 'desktop_launch',
          launchTarget: 'et.exe',
          processName: 'et.exe',
          artifactRef: '$artifact:art_deadbeef'
        },
        {
          surface: 'desktop',
          action: 'desktop_set_value',
          processName: 'et.exe',
          windowClass: 'XLMAIN',
          windowTitle: 'WPS 表格',
          controlType: 'Edit',
          automationId: 'ImportPathBox',
          valueFrom: '$artifact:download_1'
        }
      ]
    });
    assert.equal(mixedDraft.kind, 'mixed_workflow_draft');
    const launchStep = mixedDraft.steps.find((s) => s.type === 'desktop_launch');
    const setArtStep = mixedDraft.steps.find((s) => s.type === 'desktop_set_value');
    assert.equal(launchStep?.artifactArg?.ref, '$artifact:download_1', '$artifact:art_deadbeef must unify to $artifact:download_1');
    assert.equal(setArtStep?.valueFrom, '$artifact:download_1');
    assert.equal(mixedDraft.artifacts?.length, 1);
    assert.equal(mixedDraft.artifacts[0].slot, 'download_1');
    assert.equal(mixedDraft.artifacts[0].consumerSteps.length, 2);

    // Executable .exe artifact via art_* must still be blocked as executable_artifact_forbidden
    const exeBlockedDraft = compileTurnTraceToDraft({
      name: 'Mixed Exe Blocked',
      traceSteps: [
        {
          surface: 'browser',
          action: 'click',
          url: 'https://finance.example.com/reports',
          selector: '#dl-exe',
          textHint: '下载工具',
          downloadVerified: true,
          artifactId: 'art_baadf00d',
          artifactExt: '.exe'
        },
        {
          surface: 'desktop',
          action: 'desktop_launch',
          launchTarget: 'explorer.exe',
          processName: 'explorer.exe',
          artifactRef: '$artifact:art_baadf00d'
        }
      ]
    });
    assert.ok(
      exeBlockedDraft.steps.some((s) => s.type === 'manual_barrier' && s.reason === 'executable_artifact_forbidden'),
      'Executable artifact via $artifact:art_* must still be blocked'
    );

    // 6c) resolveWorkflowTarget primary stable anchor short-circuits low-score structural fallback
    const tierWf = {
      version: 2,
      kind: 'browser_workflow',
      name: 'selector-tier-priority',
      source: 'recorded',
      target: { kind: 'browser', origin: 'https://ui.example.com', route: 'https://ui.example.com/v2/dashboard2026' },
      parameters: [],
      risky: false,
      hasRiskySteps: false,
      hasManualBarriers: false,
      steps: [
        {
          type: 'click',
          selector: '[data-testid="tab-2"]',
          fallbackSelectors: ['div > button:nth-of-type(2)'],
          actionIntent: 'readonly_nav',
          risky: false,
          textHint: '月度视图',
          expectedRoute: 'https://ui.example.com/v2/dashboard2026'
        }
      ]
    };
    tierWf.digest = computeWorkflowContentDigest(tierWf);
    const tierClicked = [];
    const tierRes = await executeBrowserWorkflow(
      { operation: 'run', name: 'selector-tier-priority' },
      tierWf,
      {
        lane: {
          async getBackendNodeForSelector(_tab, sel) {
            if (sel === '[data-testid="tab-2"]') return { backendNodeId: 101 };
            if (sel === 'div > button:nth-of-type(2)') return { backendNodeId: 102 };
            return { count: 0 };
          },
          async send(_tab, method) {
            if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-101' } };
            if (method === 'Runtime.callFunctionOn') {
              return { result: { value: { tag: 'a', type: '', role: 'tab', name: '', id: '', ariaLabel: '月度视图', text: '月度视图', inForm: false } } };
            }
            return {};
          }
        },
        tab: { key: 'tab-tier', url: 'https://ui.example.com/v2/dashboard2026?utm_source=mail&_t=1700000000#top', browser: { source: 'agent' } },
        state: async () => ({ url: 'https://ui.example.com/v2/dashboard2026?utm_source=mail&_t=1700000000#top', closed: false, dialog: false }),
        call: async (tool, args) => {
          if (tool === 'click') tierClicked.push(args.elementId);
          return { ok: true, verified: true };
        },
        allowed: makeAllowAll(),
        deadline: Date.now() + 30_000,
        check: () => {},
        env
      }
    );
    assert.equal(tierRes.ok, true, `Primary high-score anchor must not be poisoned by nth_position fallback: ${JSON.stringify(tierRes)}`);
    assert.deepEqual(tierClicked, ['tab-tier:101']);

    // Two conflicting stable primary anchors must still fail-closed with conflicting: true
    const conflictWf = {
      ...tierWf,
      name: 'selector-tier-conflict',
      steps: [
        {
          type: 'click',
          selector: '#btn-primary',
          fallbackSelectors: ['[data-testid="btn-secondary"]'],
          actionIntent: 'readonly_nav',
          risky: false,
          textHint: '月度视图',
          expectedRoute: 'https://ui.example.com/v2/dashboard2026'
        }
      ]
    };
    conflictWf.digest = computeWorkflowContentDigest(conflictWf);
    const conflictRes = await executeBrowserWorkflow(
      { operation: 'run', name: 'selector-tier-conflict' },
      conflictWf,
      {
        lane: {
          async getBackendNodeForSelector(_tab, sel) {
            if (sel === '#btn-primary') return { backendNodeId: 101 };
            if (sel === '[data-testid="btn-secondary"]') return { backendNodeId: 102 };
            return { count: 0 };
          }
        },
        tab: { key: 'tab-c', url: 'https://ui.example.com/v2/dashboard2026', browser: { source: 'agent' } },
        state: async () => ({ url: 'https://ui.example.com/v2/dashboard2026', closed: false, dialog: false }),
        call: async () => ({ ok: true, verified: true }),
        allowed: makeAllowAll(),
        deadline: Date.now() + 30_000,
        check: () => {},
        env
      }
    );
    assert.equal(conflictRes.ok, false);
    assert.equal(conflictRes.conflicting, true);

    // 6d) URL path redaction precision + benign tracking query / anchor hash tolerance
    assert.equal(
      sanitizeUrlForWorkflow('https://ui.example.com/v2/dashboard2026').urlTemplate,
      'https://ui.example.com/v2/dashboard2026',
      'Readable versioned segment /dashboard2026 must NOT be over-redacted to :token'
    );
    assert.equal(
      sanitizeUrlForWorkflow('https://ui.example.com/order/550e8400-e29b-41d4-a716-446655440000').urlTemplate,
      'https://ui.example.com/order/:token'
    );
    assert.equal(
      sanitizeUrlForWorkflow('https://ui.example.com/order/a1b2c3d4e5f6g7h8i9j0').urlTemplate,
      'https://ui.example.com/order/:token'
    );
    assert.equal(
      routeMatchesForReplay(
        'https://ui.example.com/v2/dashboard2026?utm_source=email&_t=123456#section-top',
        'https://ui.example.com/v2/dashboard2026'
      ),
      true
    );
    assert.equal(
      routeMatchesForReplay(
        'https://ui.example.com/v2/dashboard2026?token=secret123',
        'https://ui.example.com/v2/dashboard2026'
      ),
      false,
      'Sensitive query key must still trigger page drift'
    );
    assert.equal(
      routeMatchesForReplay(
        'https://ui.example.com/checkout?project=second',
        'https://ui.example.com/checkout'
      ),
      false,
      'Unknown business query key must still trigger page drift'
    );

    // 6e) valuesRef preserved across preflight page drift / redacted URL, consumed only on real execution
    const valWf = {
      version: 2,
      kind: 'browser_workflow',
      name: 'valuesref-preserve-wf',
      source: 'recorded',
      target: { kind: 'browser', origin: 'https://forms.example.com', route: 'https://forms.example.com/search' },
      parameters: [{ key: 'query_text', inputType: 'text', sensitive: false, required: true }],
      risky: false,
      hasRiskySteps: false,
      hasManualBarriers: false,
      steps: [
        {
          type: 'set_value',
          selector: '#search-input',
          inputKey: 'query_text',
          inputType: 'text',
          sensitive: false,
          required: true,
          expectedRoute: 'https://forms.example.com/search'
        }
      ]
    };
    valWf.digest = computeWorkflowContentDigest(valWf);
    await saveCase(valWf, true, env);

    const refOut = await createValuesRef({
      name: 'valuesref-preserve-wf',
      values: { query_text: 'quarterly report' },
      env
    });

    // Attempt 1: wrong page -> WORKFLOW_PAGE_DRIFT must NOT destroy valuesRef!
    const driftAttempt = await executeBrowserWorkflow(
      { operation: 'run', name: 'valuesref-preserve-wf', valuesRef: refOut.valuesRef },
      valWf,
      {
        lane: {},
        tab: { key: 'tab-v', url: 'https://forms.example.com/wrong-page', browser: { source: 'agent' } },
        state: async () => ({ url: 'https://forms.example.com/wrong-page', closed: false, dialog: false }),
        call: async () => ({ ok: true, verified: true }),
        allowed: makeAllowAll(),
        deadline: Date.now() + 30_000,
        check: () => {},
        env
      }
    );
    assert.equal(driftAttempt.ok, false);
    assert.equal(driftAttempt.reason, 'WORKFLOW_PAGE_DRIFT');

    // Token must still be intact on disk!
    const peeked = peekValuesRef(refOut.valuesRef, {
      workflowName: 'valuesref-preserve-wf',
      workflowDigest: valWf.digest,
      env
    });
    assert.equal(peeked.query_text, 'quarterly report');

    // Attempt 2: correct page -> reuses the SAME valuesRef and succeeds!
    const typedValues = [];
    const okAttempt = await executeBrowserWorkflow(
      { operation: 'run', name: 'valuesref-preserve-wf', valuesRef: refOut.valuesRef },
      valWf,
      {
        lane: {
          async getBackendNodeForSelector() {
            return { backendNodeId: 777 };
          },
          async send(_tab, method) {
            if (method === 'DOM.describeNode') return { node: { attributes: ['type', 'text', 'id', 'search-input'] } };
            if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-777' } };
            if (method === 'Runtime.callFunctionOn') {
              return { result: { value: { inputType: 'text', autocomplete: 'off', name: 'q', id: 'search-input', ariaLabel: 'Search', placeholder: '', labelText: 'Search' } } };
            }
            return {};
          }
        },
        tab: { key: 'tab-v', url: 'https://forms.example.com/search', browser: { source: 'agent' } },
        state: async () => ({ url: 'https://forms.example.com/search', closed: false, dialog: false }),
        call: async (tool, args) => {
          if (tool === 'set_value') typedValues.push(args.value);
          return { ok: true, verified: true };
        },
        allowed: makeAllowAll(),
        deadline: Date.now() + 30_000,
        check: () => {},
        env
      }
    );
    assert.equal(okAttempt.ok, true, `Expected valuesRef retry to succeed: ${JSON.stringify(okAttempt)}`);
    assert.deepEqual(typedValues, ['quarterly report']);

    // Attempt 3: now that it ran, single-use valuesRef must be consumed!
    await assert.rejects(
      () => consumeValuesRef(refOut.valuesRef, { workflowName: 'valuesref-preserve-wf', workflowDigest: valWf.digest, env }),
      /WORKFLOW_REF_INVALID/
    );

    // 6f) targetTextParam.scopeSelector forwarding + container scoping
    const scopedWf = {
      version: 2,
      kind: 'browser_workflow',
      name: 'scoped-target-text-wf',
      source: 'recorded',
      target: { kind: 'browser', origin: 'https://cards.example.com', route: 'https://cards.example.com/board' },
      parameters: [{ key: 'btn_label', inputType: 'text', sensitive: false, required: true }],
      risky: false,
      hasRiskySteps: false,
      hasManualBarriers: false,
      steps: [
        {
          type: 'click',
          actionIntent: 'readonly_nav',
          risky: false,
          targetTextParam: {
            paramKey: 'btn_label',
            role: 'button',
            scopeSelector: '#card-b'
          },
          expectedRoute: 'https://cards.example.com/board'
        }
      ]
    };
    scopedWf.digest = computeWorkflowContentDigest(scopedWf);
    const scopeLocateCalls = [];
    const scopeClicked = [];
    const scopeRes = await executeBrowserWorkflow(
      { operation: 'run', name: 'scoped-target-text-wf' },
      scopedWf,
      {
        resolvedValues: { btn_label: '展开详情' },
        lane: {
          async locate(_tab, params) {
            scopeLocateCalls.push(params);
            return {
              meta: {
                tab: { url: 'https://cards.example.com/board' },
                matches: [
                  { backendNodeId: 301, origin: 'https://cards.example.com', role: 'button', name: '展开详情', text: '展开详情' },
                  { backendNodeId: 302, origin: 'https://cards.example.com', role: 'button', name: '展开详情', text: '展开详情' }
                ]
              }
            };
          },
          async send(_tab, method, params) {
            if (method === 'DOM.resolveNode') return { object: { objectId: `obj-${params.backendNodeId}` } };
            if (method === 'Runtime.callFunctionOn') {
              if (params.arguments?.[0]?.value === '#card-b') {
                return { result: { value: params.objectId === 'obj-302' } };
              }
              return {
                result: {
                  value: { tag: 'button', type: 'button', role: 'button', name: '', id: 'expand-b', ariaLabel: '展开详情', text: '展开详情', inForm: false }
                }
              };
            }
            return {};
          }
        },
        tab: { key: 'tab-scope', url: 'https://cards.example.com/board', browser: { source: 'agent' } },
        state: async () => ({ url: 'https://cards.example.com/board', closed: false, dialog: false }),
        call: async (tool, args) => {
          if (tool === 'click') scopeClicked.push(args.elementId);
          return { ok: true, verified: true };
        },
        allowed: makeAllowAll(),
        deadline: Date.now() + 30_000,
        check: () => {},
        env
      }
    );
    assert.equal(scopeRes.ok, true, `Expected scopeSelector filtering to resolve unique button: ${JSON.stringify(scopeRes)}`);
    assert.equal(scopeLocateCalls[0].scopeSelector, '#card-b');
    assert.deepEqual(scopeClicked, ['tab-scope:302']);
  }

  console.log(
    JSON.stringify({
      passed: true,
      suite: 'v7-w6-workflow-experience-fixes',
      wpsKeyUnificationAndMigration: true,
      userNoteProtection: true,
      rollingLogAndQuotaAndNonExpErrors: true,
      browserReadonlyHealAndRepinChain: true,
      red18ZeroWidthAndWindowFailClosed: true,
      desktopEditDualArtifactTierUrlValuesRefScope: true
    })
  );
} finally {
  await rm(tempRoot, { recursive: true, force: true });
}
