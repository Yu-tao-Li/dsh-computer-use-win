// Iteration 3 Wave-3A (Iter3-W07): B13 Audit Fixes Verification Suite
// Covers:
//   1. learned-index.mjs: no per-step forceRebuild:true, on-demand getCase instead of
//      full listCaseDetails, 3s in-process TTL cache with instant mtime/version invalidation.
//   2. host-compat.mjs: GA bridge versions '0.2.2' and '0.3.0' supported.
//   3. Experience & Learned-Index 5 correctness fixes + appendDriftLog .catch(() => {}):
//      - experience-learner.mjs:76 source.kind DSH v4 namespace ('plugin:windows-computer-use')
//      - learned-index.mjs:1346 turn=0 cooldown boundary (no bypass)
//      - learned-index.mjs:207 win:wps#wps -> win:wps#wpswriter unification
//      - learned-index.mjs:666 buildNoteAppEntry real needsRecheck propagation
//      - experience.mjs:1285 user Stop/cancel neutrality (never penalizes/demotes notes)
//      - test-cases.mjs appendDriftLog unhandled rejection guards
//   4. workflow-recorder.mjs, workflow-http.mjs & workflow-healing.mjs:
//      - Lock-safe append-first turn-trace.jsonl, preserving double_click / type_text / select
//      - selectorBundle.entries fallback reading + patterns / ancestor.className UIA scoring

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import * as learning from '../mcp/experience.mjs';
import { installLearner, reviewWithModel } from '../mcp/experience-learner.mjs';
import { bridgeSupport, isTestedBridgeVersion, testedBridges } from '../mcp/host-compat.mjs';
import {
  LEARNED_INDEX_CACHE_TTL_MS,
  applyLearnedRecallPreStep,
  buildWorkflowEntry,
  createSessionRecallTracker,
  formatRecallContext,
  invalidateLearnedIndexCache,
  matchLearnedCandidates,
  normalizeDesktopAppKey,
  readOrRebuildLearnedIndex,
  syncLearnedIndex,
  verifyCandidatesAgainstSources
} from '../mcp/learned-index.mjs';
import { loadRecipeIndex, resolveRecipeRoots } from '../mcp/recipe-store.mjs';
import { buildSelectorBundle, buildUiaSelectorBundle } from '../mcp/selector-bundle.mjs';
import { saveCase, updateWorkflowMeta } from '../mcp/test-cases.mjs';
import {
  attemptReadOnlySelfHeal,
  evaluateUiaHealing,
  extractHintsFromSelectorBundleEntries
} from '../mcp/workflow-healing.mjs';
import { compileTurnTraceToDraft, readRedactedTurnTrace } from '../mcp/workflow-http.mjs';
import {
  RECORDER_PAGE_SCRIPT,
  WorkflowRecorder,
  appendTurnTraceEntry,
  buildRecorderScript,
  patchRecentTurnTraceArtifacts
} from '../mcp/workflow-recorder.mjs';

const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-iter3-w07-'));

function makeEnv(baseDir) {
  return {
    ...process.env,
    DSH_HOME: path.join(baseDir, 'dsh-home'),
    WCU_EXPERIENCE_DIR: path.join(baseDir, 'experience'),
    WCU_TEST_CASE_DIR: path.join(baseDir, 'test-cases'),
    WCU_LEARNED_INDEX_FILE: path.join(baseDir, 'learned-index.json'),
    WCU_RECIPES_DIR: path.join(baseDir, 'recipes'),
    WCU_CONTROL_DIR: path.join(baseDir, 'control')
  };
}

const report = {};

try {
  // =========================================================================
  // Suite 1: B13 P0 — learned-index performance cliff & 3s TTL cache
  // =========================================================================
  {
    const learnedSrc = await readFile(new URL('../mcp/learned-index.mjs', import.meta.url), 'utf8');
    assert.equal(
      /loadRecipeIndex\s*\([^)]*forceRebuild\s*:\s*true/.test(learnedSrc),
      false,
      'mcp/learned-index.mjs MUST NEVER call loadRecipeIndex with forceRebuild: true'
    );
    assert.equal(LEARNED_INDEX_CACHE_TTL_MS, 3000, 'TTL cache must be 3000ms');

    const env = makeEnv(path.join(tempRoot, 'suite1-perf-ttl'));
    const roots = resolveRecipeRoots(env);

    // Warm up recipes/index.json on disk.
    const warmedRecipes = await loadRecipeIndex(env, { forceRebuild: false });
    assert.ok(warmedRecipes.recipes.length > 0, 'Embedded builtin recipes should be indexed');
    const recipeIndexBefore = await stat(roots.indexFile, { bigint: true });

    // Save multiple workflows so verifyCandidatesAgainstSources only reads matched entries via getCase.
    for (let i = 1; i <= 6; i++) {
      await saveCase(
        {
          version: 1,
          name: `monthly-flow-${i}`,
          description: `月度财务核对流程编号 ${i}`,
          target: { kind: 'window', key: String(i).repeat(64) },
          appKey: 'win:excel',
          appLabel: 'Excel',
          steps: [
            { action: 'click', name: `导出报表${i}`, controlType: 'Button' },
            { action: 'expect', name: '导出完成', controlType: 'Text' }
          ]
        },
        true,
        env
      );
    }

    // Build initial learned index (populates 3s in-process TTL cache).
    const idx1 = await readOrRebuildLearnedIndex(env);
    const idx2 = await readOrRebuildLearnedIndex(env);
    assert.equal(idx1, idx2, 'Back-to-back readOrRebuildLearnedIndex within 3s must hit in-process TTL cache');

    // Run repeated pre-step recalls matching a builtin recipe AND a workflow.
    const wikiQuery = [{ id: 'u-wiki', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '帮我在维基百科搜索 Transformer 词条' }] }];
    for (let step = 0; step < 3; step++) {
      const dec = await applyLearnedRecallPreStep({
        messages: wikiQuery,
        decision: { kind: 'enter', messages: wikiQuery },
        sessionState: { computerUse: true, browser: true },
        globalSettings: { learningMode: 'explicit' },
        env
      });
      assert.equal(dec.messages.length, 2, `Step ${step + 1} should recall wikipedia recipe`);
    }
    const recipeIndexAfter = await stat(roots.indexFile, { bigint: true });
    assert.equal(
      recipeIndexAfter.mtimeNs,
      recipeIndexBefore.mtimeNs,
      'Per-step recall MUST NOT force-rebuild or rewrite recipes/index.json'
    );

    // Verify on-demand workflow verification via getCase + immediate invalidation on external write!
    const wfCandidates = matchLearnedCandidates(idx1, {
      queryText: '执行 monthly-flow-3',
      activeCapabilities: { computerUse: true, browser: true },
      learningMode: 'explicit'
    });
    assert.equal(wfCandidates.length, 1);
    assert.equal(wfCandidates[0].name, 'monthly-flow-3');

    const verifiedBefore = await verifyCandidatesAgainstSources(wfCandidates, {
      learningMode: 'explicit',
      activeCapabilities: { computerUse: true, browser: true },
      queryText: '执行 monthly-flow-3',
      env
    });
    assert.equal(verifiedBefore.length, 1);

    // External write via updateWorkflowMeta must IMMEDIATELY invalidate both verify & 3s TTL cache!
    await updateWorkflowMeta('monthly-flow-3', { disabled: true }, env);
    const verifiedAfter = await verifyCandidatesAgainstSources(wfCandidates, {
      learningMode: 'explicit',
      activeCapabilities: { computerUse: true, browser: true },
      queryText: '执行 monthly-flow-3',
      env
    });
    assert.deepEqual(verifiedAfter, [], 'On-demand getCase must immediately observe disabled workflow');

    const idxAfterExternalWrite = await readOrRebuildLearnedIndex(env);
    assert.notEqual(idxAfterExternalWrite, idx2, '3s TTL cache must invalidate immediately after external workflow update');
    const wf3Entry = idxAfterExternalWrite.entries.find((e) => e.kind === 'workflow' && e.name === 'monthly-flow-3');
    assert.equal(wf3Entry?.enabled, false, 'Refreshed index must reflect disabled:true immediately');

    // External note save must also immediately invalidate the 3s TTL cache!
    await learning.saveNote(
      { key: 'win:notepad', label: 'Notepad', kind: 'window' },
      { text: '另存为前先确认 UTF-8 编码选项。', source: 'user' },
      env
    );
    const idxAfterNoteSave = await readOrRebuildLearnedIndex(env);
    assert.notEqual(idxAfterNoteSave, idxAfterExternalWrite, '3s TTL cache must invalidate immediately after saveNote');
    assert.ok(
      idxAfterNoteSave.entries.some((e) => e.id === 'note-app:win:notepad'),
      'Newly saved note must be visible immediately without waiting 3s'
    );

    // Explicit invalidateLearnedIndexCache forces fresh reload even if mtimes unchanged.
    const idxCached = await readOrRebuildLearnedIndex(env);
    assert.equal(idxCached, idxAfterNoteSave);
    invalidateLearnedIndexCache(env);
    const idxReloaded = await readOrRebuildLearnedIndex(env);
    assert.notEqual(idxReloaded, idxCached, 'invalidateLearnedIndexCache must evict in-process entry');

    // Sanitized workflow name (e.g. '{{secret_var}}' rewritten to '{ {secret_var} }' without truncation)
    // must still resolve via lazy fallback and recall properly!
    await saveCase(
      {
        version: 1,
        name: '月度差旅报销 {{secret_var}} 审批流程',
        aliases: ['差旅报销'],
        description: '月度差旅报销提交流程',
        target: { kind: 'window', key: '9'.repeat(64) },
        appKey: 'win:excel',
        appLabel: 'Excel',
        steps: [
          { action: 'click', name: '提交报销单', controlType: 'Button' },
          { action: 'expect', name: '提交成功', controlType: 'Text' }
        ]
      },
      true,
      env
    );
    const idxWithSanitized = await readOrRebuildLearnedIndex(env);
    const sanitizedMatches = matchLearnedCandidates(idxWithSanitized, {
      queryText: '帮我按流程做差旅报销',
      activeCapabilities: { computerUse: true, browser: true },
      learningMode: 'explicit'
    });
    assert.equal(sanitizedMatches.length, 1, 'Sanitized-name workflow must match in index');
    assert.equal(sanitizedMatches[0].name.includes('{{secret_var}}'), false, 'Index display name must sanitize braces');
    assert.equal(sanitizedMatches[0].name.endsWith('…'), false, 'Sanitized name is not truncated');
    const verifiedSanitized = await verifyCandidatesAgainstSources(sanitizedMatches, {
      learningMode: 'explicit',
      activeCapabilities: { computerUse: true, browser: true },
      queryText: '帮我按流程做差旅报销',
      env
    });
    assert.equal(verifiedSanitized.length, 1, 'verifyCandidatesAgainstSources must resolve sanitized workflow name via lazy fallback');
    assert.equal(verifiedSanitized[0].id, sanitizedMatches[0].id);

    const preSanitized = await applyLearnedRecallPreStep({
      messages: [{ id: 'u-san', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '帮我按流程做差旅报销' }] }],
      decision: { kind: 'enter', messages: [{ id: 'u-san', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '帮我按流程做差旅报销' }] }] },
      sessionState: { computerUse: true, browser: true },
      globalSettings: { learningMode: 'explicit' },
      env
    });
    assert.equal(preSanitized.messages.length, 2, 'Pre-step recall must succeed for sanitized workflow names');
    assert.equal(preSanitized.messages[1].content[0].text.includes('{{secret_var}}'), false);

    report.learnedIndexPerfAndTtl = true;
  }

  // =========================================================================
  // Suite 2: B13 P0 — host-compat.mjs GA bridge versions ('0.2.2', '0.3.0')
  // =========================================================================
  {
    assert.equal(testedBridges.has('0.2.2'), true, 'testedBridges must include GA 0.2.2');
    assert.equal(testedBridges.has('0.3.0'), true, 'testedBridges must include GA 0.3.0');
    assert.equal(isTestedBridgeVersion('0.2.2'), true);
    assert.equal(isTestedBridgeVersion('0.3.0'), true);
    assert.equal(isTestedBridgeVersion('0.3.0-alpha.1'), true);
    assert.equal(isTestedBridgeVersion('0.2.2-rc.5'), true);
    assert.equal(isTestedBridgeVersion('0.1.0-rc.6'), true);
    assert.equal(isTestedBridgeVersion('9.9.9-unknown'), false);

    const s022 = bridgeSupport('0.2.2');
    assert.deepEqual(s022, {
      version: '0.2.2',
      tested: true,
      legacyApprovalUiUnverified: false,
      peerMismatches: []
    });
    const s030 = bridgeSupport('0.3.0');
    assert.deepEqual(s030, {
      version: '0.3.0',
      tested: true,
      legacyApprovalUiUnverified: false,
      peerMismatches: []
    });
    const s010 = bridgeSupport('0.1.0-rc.7');
    assert.equal(s010.tested, true);
    assert.equal(s010.legacyApprovalUiUnverified, true);

    report.hostCompatGaVersions = true;
  }

  // =========================================================================
  // Suite 3: B13 P0 — Experience & Learned-Index 5 correctness fixes + drift catch
  // =========================================================================
  {
    const env = makeEnv(path.join(tempRoot, 'suite3-correctness'));

    // 3a) experience-learner.mjs:76 — DSH v4 source.kind namespace
    let capturedOptions = null;
    const mockCtx = {
      get(name) {
        if (name !== 'llm') return null;
        return {
          async prepareCall() {
            return {
              config: { provider: 'stub', model: 'stub-model' },
              async *stream(options) {
                capturedOptions = options;
                yield { type: 'text-delta', text: '{"notes":[],"retire":[]}' };
                yield { type: 'finish', reason: { kind: 'stop' } };
              }
            };
          }
        };
      }
    };
    const ac = new AbortController();
    await reviewWithModel(mockCtx, { provider: 'stub', model: 'stub-model', sessionId: 's-v4' }, 'App win:notepad', ac.signal, 'zh');
    assert.ok(capturedOptions, 'reviewWithModel must invoke call.stream');
    assert.equal(capturedOptions.purpose, 'computer-use-learning');
    assert.deepEqual(
      capturedOptions.messages[0].source,
      { kind: 'plugin:windows-computer-use', form: 'learning-review' },
      'Review message must use DSH v4 plugin:windows-computer-use namespace'
    );

    // 3b) learned-index.mjs:1346 — turn=0 recall cooldown boundary (no bypass)
    const tracker = createSessionRecallTracker({ cooldownTurns: 4 });
    const cand = [{ id: 'note-app:win:notepad', kind: 'note' }];
    assert.equal(tracker.filterCandidates('sess-zero', cand, { turn: 0 }).length, 1, 'First recall at turn=0 allowed');
    tracker.markRecalled('sess-zero', cand, { turn: 0 });
    assert.equal(tracker.filterCandidates('sess-zero', cand, { turn: 0 }).length, 0, 'Repeat recall at turn=0 MUST be suppressed');
    assert.equal(tracker.filterCandidates('sess-zero', cand, { turn: 1 }).length, 0, 'Recall at turn=1 within cooldown=4 suppressed');
    assert.equal(tracker.filterCandidates('sess-zero', cand, { turn: 3 }).length, 0, 'Recall at turn=3 within cooldown=4 suppressed');
    assert.equal(tracker.filterCandidates('sess-zero', cand, { turn: 4 }).length, 1, 'Recall at turn=4 (0 + 4) allowed again');

    // End-to-end applyLearnedRecallPreStep at turn=0
    await learning.saveNote(
      { key: 'web:cnki.net', label: 'cnki.net', kind: 'site' },
      { text: '知网高级检索优先选择主题字段并设置核心期刊筛选。', source: 'user' },
      env
    );
    await syncLearnedIndex(env);
    const preTracker = createSessionRecallTracker({ cooldownTurns: 4 });
    const cnkiMsg = [{ id: 'u-cnki', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '帮我在知网检索核心期刊论文' }] }];
    const pre0First = await applyLearnedRecallPreStep({
      messages: cnkiMsg,
      decision: { kind: 'enter', messages: cnkiMsg },
      sessionState: { computerUse: true, browser: true },
      globalSettings: { learningMode: 'explicit' },
      recallTracker: preTracker,
      sessionId: 'sess-pre-zero',
      turn: 0,
      env
    });
    assert.equal(pre0First.messages.length, 2, 'First pre-step at turn=0 recalls cnki note');
    const pre0Second = await applyLearnedRecallPreStep({
      messages: cnkiMsg,
      decision: { kind: 'enter', messages: cnkiMsg },
      sessionState: { computerUse: true, browser: true },
      globalSettings: { learningMode: 'explicit' },
      recallTracker: preTracker,
      sessionId: 'sess-pre-zero',
      turn: 0,
      env
    });
    assert.equal(pre0Second.messages.length, 1, 'Second pre-step at turn=0 MUST NOT bypass cooldown');

    // Omitted turn (undefined/null) also respects cooldown
    const omitTracker = createSessionRecallTracker({ cooldownTurns: 4 });
    assert.equal(omitTracker.filterCandidates('sess-omit', cand, { turn: undefined }).length, 1);
    omitTracker.markRecalled('sess-omit', cand, { turn: undefined });
    assert.equal(omitTracker.filterCandidates('sess-omit', cand, { turn: null }).length, 0);

    // 3c) learned-index.mjs:207 — win:wps#wps -> win:wps#wpswriter unification
    assert.equal(
      normalizeDesktopAppKey({ processName: 'wps.exe', windowClass: 'OpusApp', windowTitle: '毕业论文.docx - WPS 文字' }),
      'win:wps#wpswriter',
      'WPS Writer window must normalize to canonical win:wps#wpswriter'
    );
    assert.equal(
      normalizeDesktopAppKey({ processName: 'win:wps#wps' }),
      'win:wps#wpswriter',
      'Explicit legacy win:wps#wps must canonicalize to win:wps#wpswriter'
    );
    assert.equal(
      normalizeDesktopAppKey({ processName: 'wpsoffice.exe', windowTitle: '方案.wps - 金山文字' }),
      'win:wps#wpswriter'
    );
    assert.equal(
      normalizeDesktopAppKey({ processName: 'wps.exe', windowClass: 'XLMAIN', windowTitle: '报表.xlsx - WPS 表格' }),
      learning.resolveDesktopAppKey({ processName: 'wps.exe', windowClass: 'XLMAIN', windowTitle: '报表.xlsx - WPS 表格' }).key
    );
    assert.equal(
      normalizeDesktopAppKey({ processName: 'wps.exe', windowClass: 'OpusApp', windowTitle: '论文.docx - WPS 文字' }),
      learning.resolveDesktopAppKey({ processName: 'wps.exe', windowClass: 'OpusApp', windowTitle: '论文.docx - WPS 文字' }).key
    );
    const v1WfEntry = buildWorkflowEntry({
      version: 1,
      name: 'wps-legacy-wf',
      target: { kind: 'window' },
      appKey: 'win:wps#wps',
      appLabel: 'WPS 文字',
      steps: []
    });
    assert.deepEqual(v1WfEntry.appKeys, ['win:wps#wpswriter'], 'v1 workflow entry must canonicalize legacy win:wps#wps');

    // 3d) learned-index.mjs:666 — buildNoteAppEntry real needsRecheck propagation
    const recheckApp = { key: 'win:calcapp', label: 'CalcApp', kind: 'window' };
    const savedRecheckNote = (
      await learning.saveNote(recheckApp, { text: '点击科学模式菜单再输入对数函数。', source: 'user' }, env)
    ).note;
    let recheckIdx = await syncLearnedIndex(env);
    let noteEntry = recheckIdx.entries.find((e) => e.id === 'note-app:win:calcapp');
    assert.equal(noteEntry?.needsRecheck, false, 'Healthy note app entry must have needsRecheck: false');

    await learning.markNotesNeedsRecheck(recheckApp.key, { ids: [savedRecheckNote.id], reason: 'ui_drift_detected' }, env);
    recheckIdx = await syncLearnedIndex(env);
    noteEntry = recheckIdx.entries.find((e) => e.id === 'note-app:win:calcapp');
    assert.equal(noteEntry?.needsRecheck, true, 'App with active needsRecheck note MUST propagate needsRecheck: true');
    const formattedRecheck = formatRecallContext([noteEntry]);
    assert.match(formattedRecheck, /\[NEEDS RECHECK\]/, 'formatRecallContext must surface [NEEDS RECHECK] for flagged notes');

    await learning.clearNoteRecheck(recheckApp.key, savedRecheckNote.id, {}, env);
    recheckIdx = await syncLearnedIndex(env);
    noteEntry = recheckIdx.entries.find((e) => e.id === 'note-app:win:calcapp');
    assert.equal(noteEntry?.needsRecheck, false, 'Clearing note recheck must reset index entry needsRecheck to false');

    // 3e) experience.mjs:1285 — user Stop/cancel is strictly neutral (never penalizes healthy notes)
    const stopApp = { key: 'win:stoptest', label: 'StopTest', kind: 'window' };
    const autoNote = (await learning.saveNote(stopApp, { text: '打开侧边栏后使用列表项 invoke。', source: 'auto' }, env)).note;
    const userNote = (await learning.saveNote(stopApp, { text: '导出前检查编码为 UTF-8。', source: 'user' }, env)).note;

    // Give both notes 2 wins first.
    await learning.recordOutcome(stopApp.key, [autoNote.id, userNote.id], 'done', {}, env);
    await learning.recordOutcome(stopApp.key, [autoNote.id, userNote.id], 'done', {}, env);
    // User stops 5 times (untimed) + 4 times (timed): MUST NOT increment losses, streak, needsRecheck, or off!
    for (let i = 0; i < 5; i++) {
      await learning.recordOutcome(stopApp.key, [autoNote.id, userNote.id], 'stopped', {}, env);
    }
    const baseAt = Date.parse('2026-12-10T00:00:00.000Z');
    for (let i = 0; i < 4; i++) {
      await learning.recordOutcome(stopApp.key, [autoNote.id, userNote.id], 'stopped', { at: baseAt + i * 10000 }, env);
    }
    const stopAppAfter = await learning.readApp(stopApp.key, env);
    for (const id of [autoNote.id, userNote.id]) {
      const n = stopAppAfter.notes.find((item) => item.id === id);
      assert.equal(n.wins, 2, 'Wins must remain untouched after user Stop');
      assert.equal(n.losses, 0, 'User Stop MUST NEVER increment note losses');
      assert.equal(n.streak, 0, 'User Stop MUST NEVER increment failure streak');
      assert.equal(n.needsRecheck, undefined, 'User Stop MUST NEVER flag needsRecheck');
      assert.equal(n.off, false, 'User Stop MUST NEVER disable healthy notes');
      assert.equal(n.recentOutcomes, undefined, 'Timed user Stop MUST NOT pollute recentOutcomes');
    }

    // End-to-end learner test: turn/end with reason.kind === 'aborted' (user clicked Stop) must not debit note!
    const prevEnv = {
      DSH_HOME: process.env.DSH_HOME,
      WCU_EXPERIENCE_DIR: process.env.WCU_EXPERIENCE_DIR,
      WCU_TEST_CASE_DIR: process.env.WCU_TEST_CASE_DIR
    };
    process.env.DSH_HOME = env.DSH_HOME;
    process.env.WCU_EXPERIENCE_DIR = env.WCU_EXPERIENCE_DIR;
    process.env.WCU_TEST_CASE_DIR = env.WCU_TEST_CASE_DIR;
    try {
      const handlers = {};
      const learner = installLearner(
        {
          on(ev, fn) { (handlers[ev] ??= []).push(fn); },
          effect() {},
          logger: { warn() {} }
        },
        { getSettings: () => ({ learningMode: 'explicit' }) }
      );
      const sess = { id: 'sess-user-stop', requestHeader: () => ({ config: { provider: 'stub', model: 'm' } }) };
      const exec = {
        name: 'windows_computer_use_snapshot',
        arguments: {},
        agent: { session: sess, phase: { kind: 'running', turn: 1 } }
      };
      for (const fn of handlers['tools/execute'] ?? []) {
        await fn(exec, async () => ({
          isError: false,
          content: [{ type: 'text', text: JSON.stringify({ window: { application: 'StopTest.exe' } }) }]
        }));
      }
      await learning.appendChannel({ at: Date.now(), kind: 'shown', turn: 'sess-user-stop:1', app: stopApp.key, ids: [autoNote.id] }, env);
      for (const fn of handlers['session/event'] ?? []) {
        fn(sess, { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } });
      }
      await learner.settled();
      const afterAbort = (await learning.readApp(stopApp.key, env)).notes.find((n) => n.id === autoNote.id);
      assert.equal(afterAbort.losses, 0, 'User abort turn/end must NOT penalize healthy experience note');
      assert.equal(afterAbort.streak, 0);
      assert.equal(afterAbort.off, false);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    // 3f) Verify all appendDriftLog calls in mcp/test-cases.mjs guard against unhandled rejections
    const testCasesSrc = await readFile(new URL('../mcp/test-cases.mjs', import.meta.url), 'utf8');
    const driftCalls = [...testCasesSrc.matchAll(/await\s+appendDriftLog\([^;\n]+/g)].map((m) => m[0]);
    assert.ok(driftCalls.length >= 3, `Expected >= 3 appendDriftLog calls in test-cases.mjs, found ${driftCalls.length}`);
    for (const callExpr of driftCalls) {
      assert.match(callExpr, /\.catch\(\s*\(\)\s*=>\s*\{\s*\}\s*\)/, `appendDriftLog call missing .catch(() => {}): ${callExpr}`);
    }

    report.correctnessFiveFixes = true;
  }

  // =========================================================================
  // Suite 4: B13 P0/P1 — workflow-recorder.mjs, workflow-http.mjs & workflow-healing.mjs
  // =========================================================================
  {
    const env = makeEnv(path.join(tempRoot, 'suite4-recorder-healing'));
    const traceFile = path.join(env.WCU_CONTROL_DIR, 'turn-trace.jsonl');

    // 4a) Lock-safe append-first turn-trace.jsonl: preserves double_click, type_text, select; strips plaintext
    const nowTs = Date.now();
    const rNav = appendTurnTraceEntry(
      {
        ts: nowTs,
        sessionId: 'sess-rec-1',
        turn: 1,
        surface: 'browser',
        action: 'navigate',
        origin: 'https://app.example.test',
        urlTemplate: 'https://app.example.test/reports'
      },
      { traceFile }
    );
    assert.equal(rNav.ok, true);
    assert.equal(rNav.mode, 'append');

    const rDbl = appendTurnTraceEntry(
      {
        ts: nowTs + 100,
        sessionId: 'sess-rec-1',
        turn: 1,
        surface: 'browser',
        action: 'double_click',
        origin: 'https://app.example.test',
        urlTemplate: 'https://app.example.test/reports',
        selector: '[data-testid="folder-row-1"]',
        textHint: 'Q4 Folder'
      },
      { traceFile }
    );
    assert.equal(rDbl.ok, true);
    assert.equal(rDbl.record.action, 'double_click', 'double_click MUST NOT be flattened into click');
    assert.equal(rDbl.record.clickCount, 2);

    const rType = appendTurnTraceEntry(
      {
        ts: nowTs + 200,
        sessionId: 'sess-rec-1',
        turn: 1,
        surface: 'browser',
        action: 'type_text',
        origin: 'https://app.example.test',
        urlTemplate: 'https://app.example.test/reports',
        selector: '#filter-input',
        labelHint: 'Keyword',
        text: 'SHOULD_BE_STRIPPED_SECRET',
        value: 'SHOULD_ALSO_BE_STRIPPED'
      },
      { traceFile }
    );
    assert.equal(rType.ok, true);
    assert.equal(rType.record.action, 'type_text', 'type_text must be preserved in turn-trace.jsonl');
    assert.equal(Object.hasOwn(rType.record, 'text'), false);
    assert.equal(Object.hasOwn(rType.record, 'value'), false);

    const rSel = appendTurnTraceEntry(
      {
        ts: nowTs + 300,
        sessionId: 'sess-rec-1',
        turn: 1,
        surface: 'browser',
        action: 'select',
        origin: 'https://app.example.test',
        urlTemplate: 'https://app.example.test/reports',
        selector: 'select[name="region"]',
        labelHint: 'Region',
        value: 'us-east'
      },
      { traceFile }
    );
    assert.equal(rSel.ok, true);
    assert.equal(rSel.record.action, 'select', 'select must be preserved in turn-trace.jsonl');
    assert.equal(rSel.record.inputType, 'select');
    assert.equal(Object.hasOwn(rSel.record, 'value'), false);
    assert.equal(existsSync(`${traceFile}.lock`), false, 'Lock file must be cleaned up after write');

    // Verify patchRecentTurnTraceArtifacts uses lock-safe path, patches double_click producer cleanly,
    // and uses append-only path when appending unmatched download record.
    const patchRes = patchRecentTurnTraceArtifacts({
      sessionId: 'sess-rec-1',
      turn: 1,
      traceFile,
      artifacts: [
        {
          artifactId: 'art_11223344',
          fileName: 'q4.csv',
          origin: 'https://app.example.test',
          sha256: 'a'.repeat(64),
          ts: nowTs + 150
        }
      ]
    });
    assert.equal(patchRes.ok, true);
    assert.equal(patchRes.patched, 1, 'double_click producer step must be patched cleanly');
    assert.equal(existsSync(`${traceFile}.lock`), false, 'Lock file must be cleaned up after patch');

    const appendOnlyPatch = patchRecentTurnTraceArtifacts({
      sessionId: 'sess-rec-other',
      turn: 9,
      traceFile,
      artifacts: [
        {
          artifactId: 'art_55667788',
          fileName: 'summary.pdf',
          origin: 'https://app.example.test',
          sha256: 'b'.repeat(64),
          ts: nowTs + 500
        }
      ]
    });
    assert.equal(appendOnlyPatch.ok, true);
    assert.equal(appendOnlyPatch.patched, 0);
    assert.equal(appendOnlyPatch.appended, 1);

    const rawTrace = await readFile(traceFile, 'utf8');
    assert.equal(rawTrace.includes('SHOULD_BE_STRIPPED_SECRET'), false);
    assert.equal(rawTrace.includes('SHOULD_ALSO_BE_STRIPPED'), false);

    // Compile turn-trace.jsonl -> draft and verify double_click, type_text, select all survive!
    const traceSteps = await readRedactedTurnTrace(traceFile, { sessionId: 'sess-rec-1', turnId: '1' });
    assert.deepEqual(
      traceSteps.map((s) => s.action),
      ['navigate', 'double_click', 'type_text', 'select']
    );
    const compiledDraft = compileTurnTraceToDraft({ traceSteps, name: 'Reports Flow', sessionId: 'sess-rec-1', turnId: '1' });
    const dblStep = compiledDraft.steps.find((s) => s.type === 'click' && s.selector === '[data-testid="folder-row-1"]');
    assert.equal(dblStep?.clickCount, 2, 'Compiled draft must preserve double_click as clickCount: 2');
    const typeStep = compiledDraft.steps.find((s) => s.type === 'set_value' && s.selector === '#filter-input');
    assert.equal(typeStep?.inputMethod, 'type_text', 'Compiled draft must preserve type_text inputMethod');
    const selectStep = compiledDraft.steps.find((s) => s.type === 'set_value' && s.selector === 'select[name="region"]');
    assert.equal(selectStep?.inputType, 'select', 'Compiled draft must preserve select inputType');

    // Verify browser-side buildRecorderScript emits double_click & select with zero .value/.innerHTML/.outerHTML
    new vm.Script(RECORDER_PAGE_SCRIPT);
    assert.doesNotMatch(RECORDER_PAGE_SCRIPT, /\.value\b/);
    assert.doesNotMatch(RECORDER_PAGE_SCRIPT, /\.innerHTML\b/);
    assert.doesNotMatch(RECORDER_PAGE_SCRIPT, /\.outerHTML\b/);
    {
      const listeners = new Map();
      const emitted = [];
      const fakeRow = {
        nodeType: 1,
        tagName: 'DIV',
        id: 'row-item-1',
        innerText: 'Project Alpha',
        classList: [],
        getAttribute: (k) => (k === 'role' ? 'listitem' : k === 'data-testid' ? 'row-alpha' : null),
        closest: () => null,
        querySelector: () => null
      };
      const fakeSelect = {
        nodeType: 1,
        tagName: 'SELECT',
        id: 'region-select',
        classList: [],
        getAttribute: (k) => (k === 'name' ? 'region' : k === 'aria-label' ? 'Region' : null),
        closest: () => null,
        querySelector: () => null
      };
      const sandbox = {
        globalThis: {},
        document: {
          addEventListener: (type, fn) => listeners.set(type, fn),
          removeEventListener: (type) => listeners.delete(type),
          querySelectorAll: (sel) => (sel.includes('region') ? [fakeSelect] : [fakeRow]),
          querySelector: () => null
        }
      };
      sandbox.globalThis = sandbox;
      sandbox.__wcuRecordEvent = (payload) => emitted.push(JSON.parse(payload));
      vm.runInNewContext(buildRecorderScript('tok-w07'), sandbox);

      listeners.get('dblclick')({ isTrusted: true, target: fakeRow });
      listeners.get('change')({ isTrusted: true, type: 'change', target: fakeSelect });
      assert.equal(emitted.length, 2);
      assert.equal(emitted[0].kind, 'double_click');
      assert.equal(emitted[0].clickCount, 2);
      assert.equal(emitted[1].kind, 'select');
      assert.equal(emitted[1].inputType, 'select');
      sandbox.__wcuRecorderCleanup();

      // Verify WorkflowRecorder.recordDomEvent handles double_click, type_text, select cleanly
      const rec = new WorkflowRecorder({ env });
      const sess = { steps: [], usedKeys: new Set(), lastSetValueBySelector: new Map(), lastClickAt: 0, lastNavigatedUrl: 'https://app.example.test/reports' };
      rec.recordDomEvent(sess, { ...emitted[0], timestamp: 1000 });
      rec.recordDomEvent(sess, { kind: 'type_text', selector: '#search-box', labelHint: 'Search', timestamp: 1100 });
      rec.recordDomEvent(sess, { ...emitted[1], timestamp: 1200 });
      assert.equal(sess.steps.length, 3);
      assert.equal(sess.steps[0].clickCount, 2);
      assert.equal(sess.steps[1].inputMethod, 'type_text');
      assert.equal(sess.steps[2].inputType, 'select');
    }

    // 4b) workflow-healing.mjs: selectorBundle.entries fallback reading
    const bundleWithAria = buildSelectorBundle([
      { strategy: 'aria', expr: 'aria/Citations[role="tab"]', unique: true },
      { strategy: 'css', expr: 'div.tabs > button.citations-tab', unique: true }
    ]);
    const extractedHints = extractHintsFromSelectorBundleEntries(bundleWithAria.entries);
    assert.equal(extractedHints.textHint, 'Citations');
    assert.equal(extractedHints.role, 'tab');
    assert.ok(extractedHints.fallbackSelectors.length >= 2);

    let receivedLocator = null;
    const healedFromBundleEntries = await attemptReadOnlySelfHeal({
      step: {
        type: 'click',
        selector: '#broken-old-tab',
        actionIntent: 'readonly_nav',
        risky: false,
        origin: 'https://papers.example.test',
        selectorBundle: bundleWithAria
      },
      locateFn: async ({ locator }) => {
        receivedLocator = locator;
        assert.equal(locator.text, 'Citations', 'Must extract text from selectorBundle.entries');
        assert.equal(locator.controlType, 'tab', 'Must extract role/controlType from selectorBundle.entries');
        return {
          ok: true,
          count: 1,
          matches: [{ backendNodeId: 77, text: 'Citations', origin: 'https://papers.example.test', suggestedSelector: '[data-testid="tab-citations"]' }]
        };
      },
      tabOrigin: 'https://papers.example.test',
      workflowName: 'paper-tabs',
      workflowDigest: 'c'.repeat(64)
    });
    assert.equal(healedFromBundleEntries.healed, true, 'Read-only self-heal must succeed via selectorBundle.entries fallback');
    assert.equal(healedFromBundleEntries.target.backendNodeId, 77);
    assert.ok(Array.isArray(receivedLocator?.fallbackSelectors) && receivedLocator.fallbackSelectors.length >= 2);

    // Risky text inside selectorBundle.entries must STILL be blocked fail-closed!
    const riskyBundleStep = {
      type: 'click',
      selector: '#generic-btn',
      actionIntent: 'readonly_nav',
      risky: false,
      origin: 'https://papers.example.test',
      selectorBundle: buildSelectorBundle([{ strategy: 'aria', expr: 'aria/Delete Account[role="button"]', unique: true }])
    };
    const riskyBlocked = await attemptReadOnlySelfHeal({
      step: riskyBundleStep,
      locateFn: async () => { throw Error('must not be called for risky bundle entry'); },
      tabOrigin: 'https://papers.example.test'
    });
    assert.equal(riskyBlocked.healed, false);
    assert.equal(riskyBlocked.reason, 'write_step_heal_forbidden');

    // 4c) workflow-healing.mjs: patterns & ancestor.className scoring & disambiguation
    const iconToolbarBundle = buildUiaSelectorBundle({
      windowSpec: { processName: 'wps', windowClass: 'ETMain', windowTitle: '报表.xlsx - WPS 表格' },
      controlType: 'Button',
      className: 'RibbonIconBtn',
      ancestorSig: [{ controlType: 'Pane', className: 'RibbonToolbar' }],
      patterns: ['Invoke']
    });
    const iconStep = {
      surface: 'desktop',
      type: 'desktop_click',
      actionIntent: 'readonly_nav',
      risky: false,
      windowSpec: iconToolbarBundle.windowSpec,
      uiaBundle: iconToolbarBundle
    };
    const rightIconCandidate = {
      runtimeId: 'rt:90-1',
      processName: 'wps',
      windowClass: 'ETMain',
      windowTitle: '汇总.xlsx - WPS 表格',
      controlType: 'Button',
      className: 'RibbonIconBtn',
      ancestorSig: [{ controlType: 'Pane', className: 'RibbonToolbar' }],
      patterns: ['Invoke'],
      isEnabled: true,
      isOffscreen: false
    };
    const decoyIconCandidate = {
      runtimeId: 'rt:90-2',
      processName: 'wps',
      windowClass: 'ETMain',
      windowTitle: '汇总.xlsx - WPS 表格',
      controlType: 'Button',
      className: 'RibbonIconBtn',
      ancestorSig: [{ controlType: 'Pane', className: 'StatusBar' }],
      patterns: ['SelectionItem'],
      isEnabled: true,
      isOffscreen: false
    };
    const uiaHealed = evaluateUiaHealing({
      step: iconStep,
      candidates: [decoyIconCandidate, rightIconCandidate],
      budgetRemaining: 3,
      workflowName: 'wps-toolbar-nav',
      workflowDigest: 'd'.repeat(64)
    });
    assert.equal(uiaHealed.healed, true, `Expected patterns + ancestor.className healing to succeed, got: ${JSON.stringify(uiaHealed)}`);
    assert.equal(uiaHealed.target.runtimeId, 'rt:90-1');
    assert.ok(uiaHealed.match.matchedSignals.includes('patterns'));
    assert.ok(uiaHealed.match.matchedSignals.includes('ancestorClassName'));

    // Same-name disambiguation by ancestor.className + patterns (when one matches and decoy mismatches both)
    const namedBundle = buildUiaSelectorBundle({
      windowSpec: { processName: 'excel', windowClass: 'XLMAIN', windowTitle: '2026.xlsx - Excel' },
      controlType: 'Button',
      name: '筛选',
      ancestorSig: [{ controlType: 'Pane', name: '工具栏', className: 'NetUIRibbonBar' }],
      patterns: ['Invoke']
    });
    const namedStep = {
      surface: 'desktop',
      type: 'desktop_click',
      actionIntent: 'readonly_nav',
      risky: false,
      windowSpec: namedBundle.windowSpec,
      uiaBundle: namedBundle
    };
    const disambiguated = evaluateUiaHealing({
      step: namedStep,
      candidates: [
        {
          runtimeId: 'rt:91-1',
          processName: 'excel',
          windowClass: 'XLMAIN',
          windowTitle: '2026.xlsx - Excel',
          controlType: 'Button',
          name: '筛选',
          ancestorSig: [{ controlType: 'Pane', name: '工具栏', className: 'NetUIRibbonBar' }],
          patterns: ['Invoke'],
          isEnabled: true,
          isOffscreen: false
        },
        {
          runtimeId: 'rt:91-2',
          processName: 'excel',
          windowClass: 'XLMAIN',
          windowTitle: '2026.xlsx - Excel',
          controlType: 'Button',
          name: '筛选',
          ancestorSig: [{ controlType: 'Pane', name: '工具栏', className: 'FooterStatusStrip' }],
          patterns: ['Value'],
          isEnabled: true,
          isOffscreen: false
        }
      ],
      budgetRemaining: 3
    });
    assert.equal(disambiguated.healed, true, 'Unique patterns + ancestor.className alignment should disambiguate decoy');
    assert.equal(disambiguated.target.runtimeId, 'rt:91-1');

    // Genuine duplicate candidates still fail closed with uia_runtime_id_conflict
    const dupConflict = evaluateUiaHealing({
      step: iconStep,
      candidates: [
        rightIconCandidate,
        { ...rightIconCandidate, runtimeId: 'rt:90-99' }
      ],
      budgetRemaining: 3
    });
    assert.equal(dupConflict.healed, false);
    assert.equal(dupConflict.reason, 'uia_runtime_id_conflict');

    report.recorderAndHealing = true;
  }

  console.log(JSON.stringify({ passed: true, suite: 'v7-iter3-w07-learning-healing', ...report }));
} finally {
  await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
}
