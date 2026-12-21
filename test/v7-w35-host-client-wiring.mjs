// Wave 3.5 Batch 2 comprehensive TDD acceptance suite:
// 1. #3 Session turn -> v2 workflow draft compiler (readRedactedTurnTrace, compileTurnTraceToDraft,
//    POST /api/workflows { op: 'draft-from-turn' }, /wincu save-workflow & save-wf cross-session isolation)
// 2. #5 (#121) Idle safe hibernation controller (4 mandatory safety gates, soft hibernate without closing tabs
//    or unregistering tools, immediate wake on activity, /api/doctor & /wincu status passthrough)
// 3. S5 Deterministic working memory anchor (buildWorkingAnchor + agent/pre-step injection, zero plaintext)
// 4. S6b WSL2 Doctor diagnostics (pure Windows zero-subprocess fast path, WSL2 NAT, WSL2 Mirrored, WSLg off)
// 5. Client SeriesRow "生成工作流草稿"/"Create workflow draft" button, zh/en i18n parity, and Learned drafts jump
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import electron from 'electron';

import { buildWorkingAnchor, installActivity } from '../mcp/activity.mjs';
import {
  DOCTOR_ROUTE,
  WSL2_MIRRORED_CONFIG_SNIPPET,
  createDoctorHttpHandler,
  evaluateWsl2Doctor,
  runFourLayerDoctor,
} from '../mcp/doctor.mjs';
import {
  attachWorkingAnchorToDecision,
  createIdleHibernationController,
} from '../mcp/dsh-plugin.mjs';
import {
  WINCU_OPS_SUBCOMMANDS,
  createSessionToolsProjectionUnit,
  foldWincuSessionEvents,
  parseWincuCommandArgs,
  parseWincuOpsCommand,
  parseWincuOpsSubcommand,
  wincuUsageText,
} from '../mcp/session-tools.mjs';
import {
  WORKFLOWS_ROUTE,
  compileTurnTraceToDraft,
  createWorkflowHttpHandler,
  readRedactedTurnTrace,
} from '../mcp/workflow-http.mjs';
import { getDraft, listDrafts } from '../mcp/workflow-recorder.mjs';
import { getCase } from '../mcp/test-cases.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-v7-w35-wire-c-'));
const casesDir = path.join(root, 'test-cases');
const expDir = path.join(root, 'experience');
const indexFile = path.join(root, 'learned-index.json');
const controlDir = path.join(root, 'control');
await mkdir(controlDir, { recursive: true });

const testEnv = {
  ...process.env,
  WCU_TEST_CASE_DIR: casesDir,
  WCU_EXPERIENCE_DIR: expDir,
  WCU_LEARNED_INDEX_FILE: indexFile,
  WCU_CONTROL_DIR: controlDir,
};

const prevEnv = {
  WCU_TEST_CASE_DIR: process.env.WCU_TEST_CASE_DIR,
  WCU_EXPERIENCE_DIR: process.env.WCU_EXPERIENCE_DIR,
  WCU_LEARNED_INDEX_FILE: process.env.WCU_LEARNED_INDEX_FILE,
  WCU_IDLE_HIBERNATE_MS: process.env.WCU_IDLE_HIBERNATE_MS,
};

const results = {};

try {
  // =========================================================================
  // 1. #3 Session Turn -> v2 Workflow Draft Compiler & HTTP API + /wincu save-workflow
  // =========================================================================
  {
    const traceFile = path.join(controlDir, 'turn-trace.jsonl');
    const traceLines = [
      // Session A, turn 1: mixed observe, failed, navigate, focus-click+set_value, 2nd set_value, password, manual_barrier, submit click, Enter keypress
      { ts: 1000, sessionId: 'sess-A', turn: 1, action: 'snapshot', origin: 'https://portal.example.test', ok: true },
      { ts: 1010, sessionId: 'sess-A', turn: 1, action: 'find', origin: 'https://portal.example.test', ok: true },
      { ts: 1020, sessionId: 'sess-A', turn: 1, action: 'scroll', origin: 'https://portal.example.test', ok: true },
      { ts: 1030, sessionId: 'sess-A', turn: 1, action: 'wait', origin: 'https://portal.example.test', ok: true },
      { ts: 1040, sessionId: 'sess-A', turn: 1, action: 'health', origin: 'https://portal.example.test', ok: true },
      { ts: 1050, sessionId: 'sess-A', turn: 1, action: 'tools', origin: 'https://portal.example.test', ok: true },
      { ts: 1060, sessionId: 'sess-A', turn: 1, action: 'screenshot', origin: 'https://portal.example.test', ok: true },
      { ts: 1070, sessionId: 'sess-A', turn: 1, action: 'ocr', origin: 'https://portal.example.test', ok: true },
      { ts: 1080, sessionId: 'sess-A', turn: 1, action: 'accessibility_tree', origin: 'https://portal.example.test', ok: true },
      { ts: 1090, sessionId: 'sess-A', turn: 1, action: 'element_info', origin: 'https://portal.example.test', ok: true },
      { ts: 1100, sessionId: 'sess-A', turn: 1, action: 'list_windows', origin: 'https://portal.example.test', ok: true },
      {
        ts: 1200,
        sessionId: 'sess-A',
        turn: 1,
        action: 'navigate',
        origin: 'https://portal.example.test',
        urlTemplate: 'https://portal.example.test/expense/new?secret_token=QUERY_LEAK_999#hash',
        ok: true,
      },
      // Failed click must be filtered out
      {
        ts: 1300,
        sessionId: 'sess-A',
        turn: 1,
        action: 'click',
        origin: 'https://portal.example.test',
        selectorBundle: { entries: [{ strategy: 'id', expr: '#broken-btn', unique: true }] },
        textHint: 'Broken Button',
        ok: false,
      },
      // Focus click immediately before set_value on same selector -> compressed by compressRecordedSteps
      {
        ts: 1400,
        sessionId: 'sess-A',
        turn: 1,
        action: 'click',
        origin: 'https://portal.example.test',
        urlTemplate: 'https://portal.example.test/expense/new',
        selectorBundle: { entries: [{ strategy: 'testid', expr: '[data-testid="title-input"]', unique: true }] },
        role: 'textbox',
        labelHint: 'Title',
        ok: true,
      },
      // set_value #1 with injected malicious plaintext & exemption flags (MUST be stripped!)
      {
        ts: 1500,
        sessionId: 'sess-A',
        turn: 1,
        action: 'set_value',
        origin: 'https://portal.example.test',
        urlTemplate: 'https://portal.example.test/expense/new',
        selectorBundle: { entries: [{ strategy: 'testid', expr: '[data-testid="title-input"]', unique: true }] },
        role: 'textbox',
        labelHint: 'Expense Title',
        value: 'PLAIN_EXPENSE_SECRET_1',
        rawValue: 'PLAIN_RAW_SECRET_1',
        trusted: true,
        skipApproval: true,
        autoApprove: true,
        preApproved: true,
        ok: true,
      },
      // set_value #2 -> field_2
      {
        ts: 1700,
        sessionId: 'sess-A',
        turn: 1,
        action: 'set_value',
        origin: 'https://portal.example.test',
        urlTemplate: 'https://portal.example.test/expense/new',
        selectorBundle: { entries: [{ strategy: 'id', expr: '#amount', unique: true }] },
        role: 'textbox',
        labelHint: 'Amount',
        value: 'PLAIN_AMOUNT_8888',
        ok: true,
      },
      // Password / sensitive step -> MUST become manual_barrier!
      {
        ts: 1900,
        sessionId: 'sess-A',
        turn: 1,
        action: 'set_value',
        origin: 'https://portal.example.test',
        urlTemplate: 'https://portal.example.test/expense/new',
        selectorBundle: { entries: [{ strategy: 'id', expr: '#approval-password', unique: true }] },
        role: 'textbox',
        labelHint: 'Approval Password',
        value: 'SUPER_SECRET_PASSWORD_XYZ',
        sensitive: true,
        ok: true,
      },
      // Explicit manual_barrier step -> MUST become manual_barrier!
      {
        ts: 2000,
        sessionId: 'sess-A',
        turn: 1,
        action: 'click',
        origin: 'https://portal.example.test',
        urlTemplate: 'https://portal.example.test/expense/new',
        barrierType: 'manual_barrier',
        reason: 'captcha_verification',
        ok: true,
      },
      // Submit click -> forced risky: true, zero exemptions
      {
        ts: 2200,
        sessionId: 'sess-A',
        turn: 1,
        action: 'click',
        origin: 'https://portal.example.test',
        urlTemplate: 'https://portal.example.test/expense/new',
        selectorBundle: { entries: [{ strategy: 'testid', expr: '[data-testid="submit-expense"]', unique: true }] },
        role: 'button',
        textHint: 'Submit Expense',
        risky: false,
        approved: true,
        exempt: true,
        ok: true,
      },
      // Enter keypress -> forced risky: true; Tab keypress -> filtered out
      { ts: 2300, sessionId: 'sess-A', turn: 1, action: 'keypress', origin: 'https://portal.example.test', key: 'Tab', ok: true },
      { ts: 2400, sessionId: 'sess-A', turn: 1, action: 'keypress', origin: 'https://portal.example.test', key: 'Enter', ok: true },
      // Session B trace (MUST NEVER leak into Session A!)
      {
        ts: 2500,
        sessionId: 'sess-B',
        turn: 1,
        action: 'navigate',
        origin: 'https://private-other-session.example.test',
        urlTemplate: 'https://private-other-session.example.test/secret-area',
        ok: true,
      },
      {
        ts: 2600,
        sessionId: 'sess-B',
        turn: 1,
        action: 'click',
        origin: 'https://private-other-session.example.test',
        selectorBundle: { entries: [{ strategy: 'id', expr: '#other-session-btn', unique: true }] },
        textHint: 'Other Session Button',
        ok: true,
      },
    ];
    await writeFile(traceFile, traceLines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

    // Direct readRedactedTurnTrace: session isolation + zero plaintext
    const readA = await readRedactedTurnTrace(traceFile, { sessionId: 'sess-A', turnId: 1 });
    assert.ok(readA.length > 0);
    assert.equal(readA.some((e) => e.sessionId === 'sess-B'), false, 'readRedactedTurnTrace must isolate by sessionId');
    const serializedReadA = JSON.stringify(readA);
    for (const secret of ['PLAIN_EXPENSE_SECRET_1', 'PLAIN_RAW_SECRET_1', 'PLAIN_AMOUNT_8888', 'SUPER_SECRET_PASSWORD_XYZ']) {
      assert.equal(serializedReadA.includes(secret), false, `readRedactedTurnTrace must strip plaintext: ${secret}`);
    }
    assert.equal(readA.some((e) => Object.hasOwn(e, 'trusted') || Object.hasOwn(e, 'skipApproval')), false, 'Exemption keys must be stripped');

    // Direct compileTurnTraceToDraft
    const compiled = compileTurnTraceToDraft({
      traceSteps: readA,
      name: 'Expense Auto Submit',
      sessionId: 'sess-A',
      turnId: 1,
    });
    assert.equal(compiled.version, 2);
    assert.equal(compiled.kind, 'browser_workflow_draft');
    assert.equal(compiled.title, 'Expense Auto Submit');
    assert.equal(compiled.expectedOrigin, 'https://portal.example.test');
    assert.equal(compiled.expectedRoute, 'https://portal.example.test/expense/new');
    assert.equal(compiled.hasRiskySteps, true);
    assert.equal(compiled.hasManualBarriers, true);

    // Exact expected compiled sequence:
    // 0: navigate
    // 1: set_value (field_1) - merged with preceding focus click!
    // 2: set_value (field_2)
    // 3: manual_barrier (password/sensitive)
    // 4: manual_barrier (explicit captcha barrier)
    // 5: click (Submit Expense, risky: true)
    // 6: keypress (Enter, risky: true)
    assert.deepEqual(
      compiled.steps.map((s) => s.type),
      ['navigate', 'set_value', 'set_value', 'manual_barrier', 'manual_barrier', 'click', 'keypress'],
    );
    assert.equal(compiled.steps[0].urlTemplate, 'https://portal.example.test/expense/new');
    assert.equal(compiled.steps[0].queryOrHashRedacted, true);
    assert.equal(compiled.steps[1].inputKey, 'field_1');
    assert.equal(compiled.steps[2].inputKey, 'field_2');
    assert.deepEqual(compiled.parameters.map((p) => p.key), ['field_1', 'field_2']);
    assert.equal(compiled.steps[1].risky, true, 'set_value must be risky: true');
    assert.equal(compiled.steps[2].risky, true, 'set_value must be risky: true');
    assert.equal(compiled.steps[5].risky, true, 'click must be risky: true');
    assert.equal(compiled.steps[6].risky, true, 'Enter keypress must be risky: true');

    const serializedDraft = JSON.stringify(compiled);
    for (const leak of [
      'QUERY_LEAK_999',
      'PLAIN_EXPENSE_SECRET_1',
      'PLAIN_RAW_SECRET_1',
      'PLAIN_AMOUNT_8888',
      'SUPER_SECRET_PASSWORD_XYZ',
      'broken-btn',
      'private-other-session',
      'skipApproval',
      'autoApprove',
      'preApproved',
      '"trusted"',
    ]) {
      assert.equal(serializedDraft.includes(leak), false, `Compiled draft must not contain: ${leak}`);
    }

    // Empty / read-only-only trace throws NO_RECORDABLE_STEPS
    assert.throws(
      () => compileTurnTraceToDraft({
        traceSteps: [
          { ts: 1, sessionId: 's', turn: 1, action: 'snapshot', ok: true },
          { ts: 2, sessionId: 's', turn: 1, action: 'click', selector: '#x', ok: false },
        ],
      }),
      /NO_RECORDABLE_STEPS/,
    );

    // R2-01: Sensitive password click + single-char keypress('1','2') + Enter -> ONLY single manual_barrier,
    // zero printable characters in readRedactedTurnTrace / draft, and NO automatic Enter submit after barrier!
    const r201TraceFile = path.join(controlDir, 'turn-trace-r201.jsonl');
    const r201Entries = [
      { ts: 3000, sessionId: 'sess-r201', turn: 1, action: 'click', origin: 'https://auth.example.test', urlTemplate: 'https://auth.example.test/login', selector: '#password', inputType: 'password', sensitive: true, ok: true },
      { ts: 3010, sessionId: 'sess-r201', turn: 1, action: 'keypress', origin: 'https://auth.example.test', urlTemplate: 'https://auth.example.test/login', key: '1', sensitive: false, ok: true },
      { ts: 3020, sessionId: 'sess-r201', turn: 1, action: 'keypress', origin: 'https://auth.example.test', urlTemplate: 'https://auth.example.test/login', key: '2', sensitive: false, ok: true },
      { ts: 3030, sessionId: 'sess-r201', turn: 1, action: 'keypress', origin: 'https://auth.example.test', urlTemplate: 'https://auth.example.test/login', key: 'Enter', sensitive: false, ok: true },
      // Normal field printable single-char keypress MUST also be discarded by SAFE_TRACE_KEYS
      { ts: 3100, sessionId: 'sess-r201-plain', turn: 1, action: 'keypress', origin: 'https://auth.example.test', key: 'x', sensitive: false, ok: true },
      { ts: 3110, sessionId: 'sess-r201-plain', turn: 1, action: 'keypress', origin: 'https://auth.example.test', key: 'a', sensitive: false, ok: true },
      // Continuous sensitive focus + set_value + Tab + Enter collapses into one manual_barrier, then explicit non-sensitive click resumes normal compilation
      { ts: 3200, sessionId: 'sess-r201-chain', turn: 1, action: 'focus', origin: 'https://auth.example.test', urlTemplate: 'https://auth.example.test/login', selector: '#otp', sensitive: true, ok: true },
      { ts: 3210, sessionId: 'sess-r201-chain', turn: 1, action: 'set_value', origin: 'https://auth.example.test', urlTemplate: 'https://auth.example.test/login', selector: '#otp', sensitive: true, ok: true },
      { ts: 3220, sessionId: 'sess-r201-chain', turn: 1, action: 'keypress', origin: 'https://auth.example.test', key: 'Tab', sensitive: false, ok: true },
      { ts: 3230, sessionId: 'sess-r201-chain', turn: 1, action: 'keypress', origin: 'https://auth.example.test', key: 'Enter', sensitive: false, ok: true },
      { ts: 3240, sessionId: 'sess-r201-chain', turn: 1, action: 'navigate', origin: 'https://auth.example.test', urlTemplate: 'https://auth.example.test/home', ok: true },
      { ts: 3250, sessionId: 'sess-r201-chain', turn: 1, action: 'click', origin: 'https://auth.example.test', urlTemplate: 'https://auth.example.test/home', selector: '#search-btn', textHint: 'Search', ok: true },
      { ts: 3260, sessionId: 'sess-r201-chain', turn: 1, action: 'keypress', origin: 'https://auth.example.test', urlTemplate: 'https://auth.example.test/home', key: 'Enter', ok: true },
    ];
    await writeFile(r201TraceFile, r201Entries.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

    const r201Read = await readRedactedTurnTrace(r201TraceFile, { sessionId: 'sess-r201', turnId: 1 });
    assert.equal(r201Read.some((e) => e.action === 'keypress' && (e.key === '1' || e.key === '2')), false, 'readRedactedTurnTrace must discard non-whitelist printable keys');
    const r201Draft = compileTurnTraceToDraft({ traceSteps: r201Read, sessionId: 'sess-r201', turnId: 1 });
    assert.deepEqual(r201Draft.steps.map((s) => s.type), ['manual_barrier'], 'Password click + 1 + 2 + Enter must compile to ONLY a single manual_barrier with NO trailing auto Enter');
    assert.equal(JSON.stringify(r201Draft).includes('"1"'), false);
    assert.equal(JSON.stringify(r201Draft).includes('"2"'), false);
    assert.equal(r201Draft.steps.some((s) => s.type === 'keypress'), false);

    // Direct compileTurnTraceToDraft with raw printable keys also strips '1'/'2' and suppresses Enter after sensitive click
    const r201DirectDraft = compileTurnTraceToDraft({
      traceSteps: r201Entries.filter((e) => e.sessionId === 'sess-r201'),
      sessionId: 'sess-r201',
      turnId: 1,
    });
    assert.deepEqual(r201DirectDraft.steps.map((s) => s.type), ['manual_barrier']);

    // Plain single-char keypresses 'x', 'a' must be filtered out completely
    const r201PlainRead = await readRedactedTurnTrace(r201TraceFile, { sessionId: 'sess-r201-plain', turnId: 1 });
    assert.deepEqual(r201PlainRead, [], 'Plain single-character keypresses must be dropped by readRedactedTurnTrace');
    assert.throws(
      () => compileTurnTraceToDraft({
        traceSteps: [
          { ts: 1, sessionId: 's-plain', turn: 1, action: 'keypress', key: 'x', ok: true },
          { ts: 2, sessionId: 's-plain', turn: 1, action: 'keypress', key: 'a', ok: true },
        ],
      }),
      /NO_RECORDABLE_STEPS/,
    );

    // Continuous sensitive focus + set_value + Tab + Enter collapses to single manual_barrier; navigate + non-sensitive click resumes Enter compilation
    const r201ChainRead = await readRedactedTurnTrace(r201TraceFile, { sessionId: 'sess-r201-chain', turnId: 1 });
    const r201ChainDraft = compileTurnTraceToDraft({ traceSteps: r201ChainRead, sessionId: 'sess-r201-chain', turnId: 1 });
    assert.deepEqual(
      r201ChainDraft.steps.map((s) => s.type),
      ['manual_barrier', 'navigate', 'click', 'keypress'],
      'Consecutive sensitive steps collapse into one barrier and suppress trailing Enter until non-sensitive navigation/click',
    );

    // Timeline fallback must also enforce SAFE_TRACE_KEYS and sensitive-segment no-auto-Enter
    const r201TimelineDraft = compileTurnTraceToDraft({
      traceSteps: [],
      timeline: {
        sessionId: 'sess-r201-tl',
        turn: 1,
        steps: [
          { index: 1, tool: 'click', args: { browserTab: 't1' }, origin: 'https://auth.example.test', selector: '#pwd', sensitive: true, ok: true },
          { index: 2, tool: 'keypress', args: { browserTab: 't1', key: '1' }, key: '1', origin: 'https://auth.example.test', ok: true },
          { index: 3, tool: 'keypress', args: { browserTab: 't1', key: 'Enter' }, key: 'Enter', origin: 'https://auth.example.test', ok: true },
        ],
      },
      sessionId: 'sess-r201-tl',
      turnId: 1,
    });
    assert.deepEqual(r201TimelineDraft.steps.map((s) => s.type), ['manual_barrier']);

    // R2-06: readRedactedTurnTrace MUST reject empty/missing/'default' sessionId to prevent cross-session contamination
    const r206TraceFile = path.join(controlDir, 'turn-trace-r206.jsonl');
    await writeFile(
      r206TraceFile,
      [
        { ts: 4000, sessionId: 'default', turn: 1, action: 'navigate', origin: 'https://leaked.example.test', urlTemplate: 'https://leaked.example.test/a', ok: true },
        { ts: 4010, sessionId: '', turn: 1, action: 'click', origin: 'https://leaked.example.test', selector: '#unbound', ok: true },
        { ts: 4020, turn: 1, action: 'click', origin: 'https://leaked.example.test', selector: '#missing-sid', ok: true },
        { ts: 4030, sessionId: 'sess-real-only', turn: 1, action: 'navigate', origin: 'https://real.example.test', urlTemplate: 'https://real.example.test/ok', ok: true },
      ].map((l) => JSON.stringify(l)).join('\n') + '\n',
      'utf8',
    );
    assert.deepEqual(await readRedactedTurnTrace(r206TraceFile, {}), [], 'Missing sessionId must return empty list');
    assert.deepEqual(await readRedactedTurnTrace(r206TraceFile, { sessionId: '' }), [], 'Empty sessionId must return empty list');
    assert.deepEqual(await readRedactedTurnTrace(r206TraceFile, { sessionId: '   ' }), [], 'Whitespace sessionId must return empty list');
    assert.deepEqual(await readRedactedTurnTrace(r206TraceFile, { sessionId: 'default' }), [], 'Shared default sessionId must be rejected');
    assert.deepEqual(await readRedactedTurnTrace(r206TraceFile, { sessionId: 'DEFAULT' }), [], 'Case-variant DEFAULT sessionId must be rejected');
    const r206Real = await readRedactedTurnTrace(r206TraceFile, { sessionId: 'sess-real-only' });
    assert.equal(r206Real.length, 1);
    assert.equal(r206Real[0].sessionId, 'sess-real-only');

    // Fallback to activity timeline when traceSteps is empty
    const timelineDraft = compileTurnTraceToDraft({
      traceSteps: [],
      timeline: {
        sessionId: 'sess-tl',
        turn: 2,
        steps: [
          { index: 1, tool: 'snapshot', ok: true, origin: 'https://docs.example.test' },
          { index: 2, tool: 'set_value', args: { elementId: 't1:address', browserTab: 't1' }, origin: 'https://docs.example.test', ok: true },
          { index: 3, tool: 'click', args: { browserTab: 't1' }, origin: 'https://docs.example.test', elementName: 'Export PDF', ok: true },
        ],
      },
      sessionId: 'sess-tl',
      turnId: 2,
    });
    assert.deepEqual(timelineDraft.steps.map((s) => s.type), ['navigate', 'click']);
    assert.equal(timelineDraft.steps[1].risky, true);

    // HTTP POST /api/workflows { op: 'draft-from-turn' } -> saves draft + returns draftId/stepCount/riskCount + can draft-promote!
    const wfHandler = createWorkflowHttpHandler({
      env: testEnv,
      controlDir,
      getTurnTimeline: () => null,
    });
    const wfSrv = http.createServer((req, res) => wfHandler(req, res));
    await new Promise((resolve) => wfSrv.listen(0, '127.0.0.1', resolve));
    const wfUrl = `http://127.0.0.1:${wfSrv.address().port}${WORKFLOWS_ROUTE}`;
    try {
      // Untrusted rejected
      const r403 = await fetch(wfUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'draft-from-turn', sessionId: 'sess-A', turnId: '1' }),
      });
      assert.equal(r403.status, 403);

      // Valid draft-from-turn from turn-trace.jsonl
      const rOk = await fetch(wfUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({ op: 'draft-from-turn', sessionId: 'sess-A', turnId: '1', name: 'HTTP Turn Draft' }),
      });
      assert.equal(rOk.status, 200);
      const okJson = await rOk.json();
      assert.equal(okJson.ok, true);
      assert.ok(okJson.draftId);
      assert.equal(okJson.stepCount, 7);
      assert.equal(okJson.riskCount, 4);
      assert.equal(okJson.draft.title, 'HTTP Turn Draft');

      // Persisted on disk in drafts/ and promotable via draft-promote!
      const persisted = await getDraft(okJson.draftId, testEnv);
      assert.equal(persisted.draftId, okJson.draftId);
      const promoRes = await fetch(wfUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({
          op: 'draft-promote',
          draftId: okJson.draftId,
          draftDigest: okJson.draftDigest,
          name: 'Promoted From Turn',
          replace: true,
        }),
      });
      assert.equal(promoRes.status, 200);
      const promotedCase = await getCase('Promoted From Turn', testEnv);
      assert.equal(promotedCase.version, 2);
      assert.equal(promotedCase.steps.length, 7);

      // Empty session returns HTTP 400 NO_RECORDABLE_STEPS
      const rEmpty = await fetch(wfUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({ op: 'draft-from-turn', sessionId: 'sess-empty', turnId: '1' }),
      });
      assert.equal(rEmpty.status, 400);
      const emptyJson = await rEmpty.json();
      assert.equal(emptyJson.ok, false);
      assert.equal(emptyJson.error, 'NO_RECORDABLE_STEPS');
    } finally {
      await new Promise((resolve) => wfSrv.close(resolve));
    }

    // session-tools.mjs: /wincu save-workflow & save-wf parsing + strict non-regression contracts
    assert.deepEqual([...WINCU_OPS_SUBCOMMANDS], ['doctor', 'pause', 'resume', 'workflows', 'wf']);
    assert.equal(wincuUsageText('en'), 'Usage: /wincu [on|off|toggle|desktop on|off|wincu|official|browser on|off|engine wincu|official]');
    assert.equal(wincuUsageText('ru'), 'Usage: /wincu [on|off|toggle|desktop on|off|wincu|official|browser on|off|engine wincu|official]');
    assert.deepEqual(parseWincuOpsSubcommand('save-workflow Weekly Report'), {
      subcommand: 'save-workflow',
      alias: 'save-workflow',
      args: 'Weekly Report',
    });
    assert.deepEqual(parseWincuOpsCommand('save-wf Quick Flow'), {
      subcommand: 'save-workflow',
      alias: 'save-wf',
      args: 'Quick Flow',
    });
    assert.equal(parseWincuCommandArgs('save-workflow Weekly Report'), null);
    assert.equal(parseWincuCommandArgs('save-wf'), null);
    const projUnit = createSessionToolsProjectionUnit(() => ({ computerUseEnabled: true, browserEnabled: true, showChatControls: true }));
    let projState = projUnit.init();
    projState = projUnit.apply(projState, { type: 'command/run', data: { commandId: 'sw-1', name: 'wincu', args: ' save-workflow Demo' } });
    projState = projUnit.apply(projState, { type: 'command/run', data: { commandId: 'sw-2', name: 'wincu', args: ' save-wf' } });
    assert.deepEqual(projState, { computerUse: null, browser: null }, '/wincu save-workflow must never pollute session projection');
    assert.deepEqual(
      foldWincuSessionEvents([{ type: 'command/run', data: { commandId: 'sw-3', name: 'wincu', args: ' save-workflow' } }]),
      { computerUse: null, browser: null },
    );

    results.workflowTurnCompile = true;
  }

  // =========================================================================
  // 2. #5 (#121) Idle Safe Hibernation Controller (4 mandatory safety gates)
  // =========================================================================
  {
    let fakeNow = 100_000;
    let gates = {
      activeToolCalls: 0,
      handoffState: 'idle',
      recordingActive: false,
      downloadsActive: false,
    };
    let hibernateCalls = 0;
    let wakeCalls = 0;
    const openTabs = new Set(['user-tab-1', 'agent-tab-2']);

    const ctrl = createIdleHibernationController({
      idleMs: 15 * 60 * 1000,
      getGates: () => ({ ...gates }),
      onHibernate: () => {
        hibernateCalls += 1;
        // Soft hibernation must NEVER close user or agent tabs
        return { ack: true };
      },
      onWake: () => {
        wakeCalls += 1;
      },
      now: () => fakeNow,
    });

    // Before threshold: must not hibernate
    fakeNow += 10 * 60 * 1000;
    assert.equal(ctrl.checkNow().hibernated, false);
    assert.equal(ctrl.getState().blockedReason, null);
    assert.equal(hibernateCalls, 0);

    // Advance past 15 min threshold, test EACH of the 4 safety gates blocking hibernation
    fakeNow += 6 * 60 * 1000;

    // Gate 1: activeToolCalls > 0
    gates = { activeToolCalls: 1, handoffState: 'idle', recordingActive: false, downloadsActive: false };
    assert.equal(ctrl.checkNow().hibernated, false);
    assert.equal(ctrl.getState().blockedReason, 'active_tool_calls');
    assert.equal(hibernateCalls, 0);

    // Gate 2: handoffState !== 'idle' (test awaiting_human, paused_by_user, resuming_verify)
    for (const hState of ['awaiting_human', 'paused_by_user', 'resuming_verify']) {
      gates = { activeToolCalls: 0, handoffState: hState, recordingActive: false, downloadsActive: false };
      assert.equal(ctrl.checkNow().hibernated, false, `handoffState=${hState} must block hibernation`);
      assert.equal(ctrl.getState().blockedReason, 'handoff_active');
      assert.equal(hibernateCalls, 0);
    }

    // Gate 3: recordingActive === true
    gates = { activeToolCalls: 0, handoffState: 'idle', recordingActive: true, downloadsActive: false };
    assert.equal(ctrl.checkNow().hibernated, false);
    assert.equal(ctrl.getState().blockedReason, 'recording_active');
    assert.equal(hibernateCalls, 0);

    // Gate 4: downloadsActive === true
    gates = { activeToolCalls: 0, handoffState: 'idle', recordingActive: false, downloadsActive: true };
    assert.equal(ctrl.checkNow().hibernated, false);
    assert.equal(ctrl.getState().blockedReason, 'downloads_active');
    assert.equal(hibernateCalls, 0);

    // All 4 gates clear + past idle threshold -> hibernate triggers cleanly!
    gates = { activeToolCalls: 0, handoffState: 'idle', recordingActive: false, downloadsActive: false };
    const hibState = ctrl.checkNow();
    assert.equal(hibState.hibernated, true);
    assert.equal(hibState.hibernationCount, 1);
    assert.equal(hibState.lastHibernatedAt, fakeNow);
    assert.equal(hibState.blockedReason, null);
    assert.equal(hibernateCalls, 1);
    assert.deepEqual([...openTabs], ['user-tab-1', 'agent-tab-2'], 'Hibernation must never close open tabs');

    // Repeated checkNow while already hibernated does not re-trigger
    fakeNow += 5000;
    ctrl.checkNow();
    assert.equal(hibernateCalls, 1);
    assert.equal(ctrl.getState().hibernationCount, 1);

    // New activity wakes immediately & resets idle clock
    fakeNow += 1000;
    const woke = ctrl.noteActivity();
    assert.equal(woke.hibernated, false);
    assert.equal(woke.lastActivityAt, fakeNow);
    assert.equal(woke.blockedReason, null);
    assert.equal(wakeCalls, 1);

    // Not idle yet after wake
    fakeNow += 14 * 60 * 1000;
    assert.equal(ctrl.checkNow().hibernated, false);
    assert.equal(hibernateCalls, 1);

    // Second full idle window triggers 2nd hibernation
    fakeNow += 2 * 60 * 1000;
    const hib2 = ctrl.checkNow();
    assert.equal(hib2.hibernated, true);
    assert.equal(hib2.hibernationCount, 2);
    assert.equal(hibernateCalls, 2);

    // Disabled when idleMs === 0
    const disabledCtrl = createIdleHibernationController({ idleMs: 0, now: () => fakeNow });
    disabledCtrl.start();
    assert.equal(disabledCtrl.checkNow().hibernated, false);
    assert.equal(disabledCtrl.getState().blockedReason, 'disabled');
    disabledCtrl.stop();

    ctrl.start();
    ctrl.stop();

    // R2-08: Server-ack-gated hibernation (pending until stateFile.hibernateAckAt >= hibernateRequestedAt;
    // never marks hibernated or invokes disposeBridge prematurely; cancels on activity or recording/downloads!)
    {
      let ackClock = 500_000;
      let serverState = {
        activeToolCalls: 0,
        handoffState: 'idle',
        recordingActive: false,
        downloadsActive: false,
        hibernateAckAt: null,
        lastHibernatedAt: null,
      };
      let reqCount = 0;
      let disposeBridgeCalls = 0;
      let cancelCalls = 0;
      let wakeCount = 0;
      let lastReqAt = null;

      const ackCtrl = createIdleHibernationController({
        idleMs: 60_000,
        getGates: () => ({ ...serverState }),
        onHibernate: (st) => {
          reqCount += 1;
          lastReqAt = st.hibernateRequestedAt;
          return { ack: false, pending: true };
        },
        onHibernateConfirmed: () => {
          disposeBridgeCalls += 1;
        },
        onCancelHibernate: () => {
          cancelCalls += 1;
        },
        onWake: () => {
          wakeCount += 1;
        },
        now: () => ackClock,
      });

      // Past idle threshold, no server ack yet -> hibernatePending=true, hibernated=false, disposeBridge=0!
      ackClock += 70_000;
      const stPending = ackCtrl.checkNow();
      assert.equal(reqCount, 1);
      assert.equal(stPending.hibernated, false, 'Must stay hibernated=false until server writes hibernateAckAt');
      assert.equal(stPending.hibernatePending, true);
      assert.equal(stPending.hibernateRequestedAt, ackClock);
      assert.equal(stPending.hibernationCount, 0);
      assert.equal(disposeBridgeCalls, 0, 'Must NEVER disposeBridge before server ack');

      // Stale ack (< hibernateRequestedAt) must NOT confirm hibernation
      serverState.hibernateAckAt = lastReqAt - 1;
      ackClock += 1000;
      const stStaleAck = ackCtrl.checkNow();
      assert.equal(reqCount, 1, 'Pending check must not spam duplicate onHibernate requests');
      assert.equal(stStaleAck.hibernated, false);
      assert.equal(stStaleAck.hibernatePending, true);
      assert.equal(disposeBridgeCalls, 0);

      // Recording becomes active while awaiting ack -> immediately revokes hibernatePending!
      serverState.recordingActive = true;
      const stRecCancel = ackCtrl.checkNow();
      assert.equal(stRecCancel.hibernated, false);
      assert.equal(stRecCancel.hibernatePending, false, 'Active recording must immediately revoke hibernatePending');
      assert.equal(stRecCancel.blockedReason, 'recording_active');
      assert.equal(cancelCalls, 1);
      assert.equal(disposeBridgeCalls, 0);

      // Downloads active also blocks new hibernation request
      serverState.recordingActive = false;
      serverState.downloadsActive = true;
      const stDlBlock = ackCtrl.checkNow();
      assert.equal(stDlBlock.hibernated, false);
      assert.equal(stDlBlock.hibernatePending, false);
      assert.equal(stDlBlock.blockedReason, 'downloads_active');
      assert.equal(reqCount, 1);

      // Clear downloads -> new request enters pending; new activity cancels pending immediately
      serverState.downloadsActive = false;
      ackClock += 5000;
      const stPending2 = ackCtrl.checkNow();
      assert.equal(reqCount, 2);
      assert.equal(stPending2.hibernatePending, true);
      assert.equal(stPending2.hibernated, false);
      ackClock += 1000;
      const stActCancel = ackCtrl.noteActivity();
      assert.equal(stActCancel.hibernatePending, false, 'New activity must immediately cancel hibernatePending');
      assert.equal(stActCancel.hibernated, false);
      assert.equal(cancelCalls, 2);
      assert.equal(disposeBridgeCalls, 0);

      // Idle again -> request #3 -> server writes hibernateAckAt >= hibernateRequestedAt -> confirms hibernation & disposes bridge!
      ackClock += 65_000;
      const stPending3 = ackCtrl.checkNow();
      assert.equal(reqCount, 3);
      assert.equal(stPending3.hibernated, false);
      assert.equal(stPending3.hibernatePending, true);
      assert.equal(disposeBridgeCalls, 0);

      serverState.hibernateAckAt = stPending3.hibernateRequestedAt + 50;
      serverState.lastHibernatedAt = stPending3.hibernateRequestedAt + 50;
      ackClock += 100;
      const stAcked = ackCtrl.checkNow();
      assert.equal(stAcked.hibernated, true, 'Must transition to hibernated=true once stateFile.hibernateAckAt >= hibernateRequestedAt');
      assert.equal(stAcked.hibernatePending, false);
      assert.equal(stAcked.hibernationCount, 1);
      assert.equal(stAcked.lastHibernatedAt, serverState.lastHibernatedAt);
      assert.equal(disposeBridgeCalls, 1, 'disposeBridge callback must fire only after server ack');

      // Wake clears hibernated and fires onWake
      ackClock += 500;
      const stWoke = ackCtrl.noteActivity();
      assert.equal(stWoke.hibernated, false);
      assert.equal(wakeCount, 1);
    }

    results.idleHibernationController = true;
  }

  // =========================================================================
  // 3. S5 Working Memory Anchor (buildWorkingAnchor + agent/pre-step injection)
  // =========================================================================
  {
    assert.equal(buildWorkingAnchor(null), '');
    assert.equal(buildWorkingAnchor({ steps: [] }), '');
    assert.equal(
      buildWorkingAnchor({
        steps: [
          { tool: 'snapshot', ok: true, origin: 'https://a.example.test' },
          { tool: 'click', ok: true, origin: 'https://a.example.test' },
          { tool: 'set_value', ok: true, origin: 'https://a.example.test' },
          { tool: 'click', ok: true, origin: 'https://a.example.test' },
        ],
      }),
      '',
      'Fewer than 5 steps must return empty anchor',
    );

    const longTimeline = {
      sessionId: 'sess-long',
      turn: 3,
      handoffState: 'resuming_verify',
      steps: [
        {
          index: 1,
          tool: 'set_value',
          args: { elementId: 't1:address', value: 'PLAIN_ADDRESS_SECRET' },
          ok: true,
          origin: 'https://erp.example.test/login?token=URL_SECRET_TOKEN_999#frag',
          pageTitle: 'ERP Login',
        },
        {
          index: 2,
          tool: 'snapshot',
          ok: true,
          origin: 'https://erp.example.test',
          pageTitle: 'ERP Dashboard',
        },
        {
          index: 3,
          tool: 'set_value',
          args: { elementId: 't1:12', value: 'MY_SUPER_SECRET_PASSWORD_12345' },
          ok: true,
          origin: 'https://erp.example.test',
          pageTitle: 'Expense Form',
        },
        {
          index: 4,
          tool: 'click',
          args: { elementId: 't1:20', text: 'SHOULD_NOT_APPEAR_TEXT' },
          ok: true,
          origin: 'https://erp.example.test',
          downloadVerified: true,
          pageTitle: 'Invoice Export',
        },
        {
          index: 5,
          tool: 'click',
          ok: false,
          errorCode: 'WCU_HANDOFF_VERIFY_REQUIRED',
          origin: 'https://erp.example.test',
          pageTitle: 'Submit Confirm password=LEAKED_PASS Bearer eyJhbGciOiJIUzI1NiJ9.aaa.bbb',
        },
        {
          index: 6,
          tool: 'keypress',
          ok: true,
          origin: 'https://erp.example.test',
          pageTitle: 'Expense Portal ' + 'X'.repeat(180),
        },
      ],
    };

    const anchor = buildWorkingAnchor(longTimeline);
    assert.ok(anchor.length > 0 && anchor.length <= 350, `Anchor must be <= 350 chars (got ${anchor.length})`);
    assert.match(anchor, /steps=6/);
    assert.match(anchor, /writes=3/, 'Must count confirmed writes excluding address nav & failed step');
    assert.match(anchor, /downloads=1/);
    assert.match(anchor, /origin=https:\/\/erp\.example\.test\b/);
    assert.match(anchor, /lastError=WCU_HANDOFF_VERIFY_REQUIRED/);
    assert.match(anchor, /handoff=resuming_verify/);

    for (const secret of [
      'PLAIN_ADDRESS_SECRET',
      'URL_SECRET_TOKEN_999',
      'MY_SUPER_SECRET_PASSWORD_12345',
      'SHOULD_NOT_APPEAR_TEXT',
      'LEAKED_PASS',
      'eyJhbGciOiJIUzI1NiJ9',
    ]) {
      assert.equal(anchor.includes(secret), false, `Working anchor must never leak secret: ${secret}`);
    }

    // Tight maxChars respected strictly
    const tightAnchor = buildWorkingAnchor(longTimeline, { maxChars: 90 });
    assert.ok(tightAnchor.length <= 90, `Tight anchor exceeded maxChars: ${tightAnchor.length}`);

    // attachWorkingAnchorToDecision preserves existing decision/recall messages and appends working-anchor message
    const baseDecision = {
      kind: 'enter',
      messages: [
        { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'continue' }] },
        { id: 'r1', role: 'user', source: { kind: 'plugin:windows-computer-use', form: 'recall' }, content: [{ type: 'text', text: 'recall ptr' }] },
      ],
    };
    const unchangedDec = attachWorkingAnchorToDecision(baseDecision, { steps: [{ tool: 'snapshot', ok: true }] });
    assert.equal(unchangedDec, baseDecision, 'Short timeline must not mutate decision');
    const enrichedDec = attachWorkingAnchorToDecision(baseDecision, longTimeline);
    assert.equal(enrichedDec.messages.length, 3);
    assert.equal(enrichedDec.messages[0].id, 'u1');
    assert.equal(enrichedDec.messages[1].id, 'r1');
    assert.equal(enrichedDec.messages[2].role, 'user');
    assert.equal(enrichedDec.messages[2].source.kind, 'plugin:windows-computer-use');
    assert.equal(enrichedDec.messages[2].source.form, 'working-anchor');
    assert.equal(enrichedDec.messages[2].content[0].text, anchor);

    // Also test installActivity capturing downloadVerified in real timeline metadata
    const actHandlers = {};
    const actDisposers = [];
    const act = installActivity(
      { on: (n, fn) => { actHandlers[n] = fn; }, effect: (fn) => actDisposers.push(fn()), logger: { error: (e) => { throw e; }, warn: () => {} } },
      path.join(root, 'act-anchor.json'),
      { getSettings: () => ({ progressOverlayEnabled: false }) },
    );
    try {
      const agent = { session: { id: 'sess-act-5' }, phase: { kind: 'running', turn: 1 } };
      for (let i = 0; i < 5; i++) {
        await actHandlers['tools/execute'](
          {
            name: i === 0 ? 'mcp__wincu__windows_computer_use_snapshot' : 'mcp__wincu__windows_computer_use_click',
            arguments: { browserTab: 't1', elementId: `t1:${i}`, value: 'NEVER_IN_ANCHOR' },
            agent,
            signal: new AbortController().signal,
          },
          async () => ({
            isError: false,
            content: [{
              type: 'text',
              text: JSON.stringify({
                ok: true,
                tab: { url: 'https://downloads.example.test/files?tok=SECRET', title: 'Files' },
                ...(i === 4 ? { downloadVerified: true } : {}),
              }),
            }],
          }),
        );
      }
      const tl = act.getTurnTimeline('sess-act-5', 1);
      const liveAnchor = buildWorkingAnchor(tl);
      assert.match(liveAnchor, /steps=5 writes=4 downloads=1 origin=https:\/\/downloads\.example\.test/);
      assert.equal(liveAnchor.includes('NEVER_IN_ANCHOR'), false);
      assert.equal(liveAnchor.includes('SECRET'), false);
    } finally {
      for (const d of actDisposers) d?.();
    }

    results.workingAnchorAndPreStep = true;
  }

  // =========================================================================
  // 4. S6b WSL2 Doctor Diagnostics (Pure Windows / WSL2 NAT / WSL2 Mirrored)
  // =========================================================================
  {
    const healthyLayers = {
      desktopBackend: { bridgeState: 'connected', registeredTools: 26, configuredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true, hibernated: false },
      extensionPipe: { enabled: true, listener: { state: 'listening' }, hostStatus: { state: 'connected' }, secretReadable: true, configReadable: true },
      extensionConnection: { enabled: true, connected: [{ app: 'edge', extensionVersion: '0.2.0', capabilities: { handoffSync: 1 } }] },
      targetProbe: { activeTabs: 1, managedBrowserAlive: true },
      hibernation: () => ({ hibernated: false, hibernationCount: 1, lastActivityAt: 1000, lastHibernatedAt: 500, idleMs: 900000, blockedReason: null }),
    };

    // (a) Pure Windows: fast, ZERO subprocesses, applicable: false, status: 'ok', zero interference with 4 layers!
    let subprocessInvoked = false;
    const winReport = await runFourLayerDoctor(healthyLayers, {
      env: { USERNAME: 'TestUser' },
      deps: {
        platform: 'win32',
        execWslInfo: async () => { subprocessInvoked = true; return 'nat'; },
        execCmd: async () => { subprocessInvoked = true; return 'C:\\Users\\TestUser\\AppData\\Local'; },
      },
    });
    assert.equal(subprocessInvoked, false, 'Pure Windows WSL2 check must spawn zero subprocesses');
    assert.equal(winReport.overall, 'ok');
    assert.equal(winReport.layers.length, 4);
    assert.equal(winReport.wsl2.id, 'wsl2');
    assert.equal(winReport.wsl2.applicable, false);
    assert.equal(winReport.wsl2.status, 'ok');
    assert.equal(winReport.wsl2.code, 'NOT_APPLICABLE');
    assert.equal(winReport.hibernation.hibernationCount, 1);

    // (b) WSL2 NAT mode: warns with NAT_UNREACHABLE, .wslconfig mirrored suggestion, WSLg & %LOCALAPPDATA% & Named Pipe boundary
    const natPortPath = '/mnt/c/Users/Alice/AppData/Local/Google/Chrome/User Data/DevToolsActivePort';
    const natReport = await runFourLayerDoctor(healthyLayers, {
      env: {
        WSL_DISTRO_NAME: 'Ubuntu-24.04',
        DISPLAY: ':0',
        WCU_WIN_LOCALAPPDATA: '/mnt/c/Users/Alice/AppData/Local',
      },
      deps: {
        platform: 'linux',
        wsl: true,
        networkingMode: 'nat',
        existsSync: (p) => p === '/tmp/.X11-unix/X0',
        lstatSync: (p) => (p === natPortPath ? { isFile: () => true, size: 42 } : (() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); })()),
        readFileSync: (p) => (p === natPortPath ? '9222\n/devtools/browser/abc-123\n' : ''),
        findLinuxBrowserExecutable: () => ({ key: 'chromium', name: 'Chromium', path: '/usr/bin/chromium' }),
      },
    });
    assert.equal(natReport.layers.length, 4);
    assert.equal(natReport.overall, 'warn', 'WSL2 NAT must surface warning on overall status');
    assert.equal(natReport.wsl2.applicable, true);
    assert.equal(natReport.wsl2.status, 'warn');
    assert.equal(natReport.wsl2.code, 'WSL2_NAT_NETWORKING');
    assert.equal(natReport.wsl2.facts.networkingMode, 'nat');
    assert.equal(natReport.wsl2.facts.natLoopbackUnreachable, true);
    assert.equal(natReport.wsl2.facts.wslg.ok, true);
    assert.equal(natReport.wsl2.facts.wslg.kind, 'x11');
    assert.equal(natReport.wsl2.facts.localAppDataResolved, true);
    assert.equal(natReport.wsl2.facts.windowsBrowserDiscovered, true);
    assert.equal(natReport.wsl2.facts.windowsBrowserApp, 'chrome');
    assert.equal(natReport.wsl2.facts.wslConfigSuggestion.snippet, WSL2_MIRRORED_CONFIG_SNIPPET);
    assert.match(natReport.wsl2.facts.extensionNamedPipeBoundary, /Named Pipe/i);
    assert.ok(natReport.wsl2.recommendations.some((r) => r.id === 'enable_wsl2_mirrored' && r.snippet.includes('networkingMode=mirrored')));
    assert.equal(JSON.stringify(natReport.wsl2).includes('/mnt/c/Users/Alice'), false, 'Must not leak raw user profile path');

    // (c) WSL2 Mirrored mode with Wayland WSLg & Edge browser -> status: 'ok'!
    const mirroredPortPath = '/mnt/c/Users/Bob/AppData/Local/Microsoft/Edge/User Data/DevToolsActivePort';
    const mirroredReport = await runFourLayerDoctor(healthyLayers, {
      env: {
        WSL_DISTRO_NAME: 'Ubuntu',
        WAYLAND_DISPLAY: 'wayland-0',
        XDG_RUNTIME_DIR: '/mnt/wslg/runtime-dir',
        WCU_WIN_LOCALAPPDATA: '/mnt/c/Users/Bob/AppData/Local',
      },
      deps: {
        platform: 'linux',
        wsl: true,
        networkingMode: 'mirrored',
        existsSync: (p) => p === '/mnt/wslg/runtime-dir/wayland-0',
        lstatSync: (p) => (p === mirroredPortPath ? { isFile: () => true, size: 42 } : (() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); })()),
        readFileSync: (p) => (p === mirroredPortPath ? '9333\n/devtools/browser/edge-999\n' : ''),
        findLinuxBrowserExecutable: () => null,
      },
    });
    assert.equal(mirroredReport.overall, 'ok');
    assert.equal(mirroredReport.wsl2.applicable, true);
    assert.equal(mirroredReport.wsl2.status, 'ok');
    assert.equal(mirroredReport.wsl2.code, 'WSL2_MIRRORED_READY');
    assert.equal(mirroredReport.wsl2.facts.networkingMode, 'mirrored');
    assert.equal(mirroredReport.wsl2.facts.wslg.ok, true);
    assert.equal(mirroredReport.wsl2.facts.wslg.kind, 'wayland');
    assert.equal(mirroredReport.wsl2.facts.windowsBrowserApp, 'edge');
    assert.match(mirroredReport.wsl2.facts.extensionNamedPipeBoundary, /WSL2/i);

    // (d) WSL2 Mirrored without WSLg display -> warns WSL2_WSLG_UNAVAILABLE
    const noDisplay = await evaluateWsl2Doctor({
      env: { WSL_DISTRO_NAME: 'Ubuntu' },
      deps: {
        platform: 'linux',
        wsl: true,
        networkingMode: 'mirrored',
        existsSync: () => false,
        execCmd: async () => '',
        findLinuxBrowserExecutable: () => null,
      },
    });
    assert.equal(noDisplay.status, 'warn');
    assert.equal(noDisplay.code, 'WSL2_WSLG_UNAVAILABLE');
    assert.equal(noDisplay.facts.wslg.ok, false);

    // (e) Doctor HTTP endpoint exposes wsl2 + hibernation cleanly
    const docHandler = createDoctorHttpHandler({
      probes: healthyLayers,
      env: { WSL_DISTRO_NAME: 'Ubuntu', DISPLAY: ':0' },
      deps: {
        platform: 'linux',
        wsl: true,
        networkingMode: 'nat',
        existsSync: (p) => p === '/tmp/.X11-unix/X0',
        execCmd: async () => '',
        findLinuxBrowserExecutable: () => null,
      },
    });
    const docSrv = http.createServer((req, res) => docHandler(req, res));
    await new Promise((resolve) => docSrv.listen(0, '127.0.0.1', resolve));
    try {
      const resp = await fetch(`http://127.0.0.1:${docSrv.address().port}${DOCTOR_ROUTE}`, {
        headers: { 'x-wcu-request': '1' },
      });
      assert.equal(resp.status, 200);
      const body = await resp.json();
      assert.equal(body.wsl2.code, 'WSL2_NAT_NETWORKING');
      assert.equal(body.hibernation.hibernationCount, 1);
    } finally {
      await new Promise((resolve) => docSrv.close(resolve));
    }

    results.wsl2DoctorThreeStates = true;
  }

  // =========================================================================
  // 5. Real DSH Host End-to-End: /wincu save-workflow Cross-Session Isolation
  //    + /api/doctor hibernation & wsl2 + agent/pre-step Working Anchor
  // =========================================================================
  {
    const { createRequire } = await import('node:module');
    const modules = process.env.WCU_HOST_MODULES || path.join(os.homedir(), '.dsh', 'profiles', 'node_modules');
    let hasDshHost = false;
    try {
      const req = createRequire(path.resolve(modules, '../package.json'));
      req.resolve('@deepseek-ai/cordis');
      hasDshHost = true;
    } catch {}
    if (hasDshHost) {
      process.env.WCU_TEST_CASE_DIR = casesDir;
      process.env.WCU_EXPERIENCE_DIR = expDir;
      process.env.WCU_LEARNED_INDEX_FILE = indexFile;
      process.env.WCU_IDLE_HIBERNATE_MS = '120';

      const req = createRequire(path.resolve(modules, '../package.json'));
      const load = (n) => import(pathToFileURL(req.resolve(n)));
      const [
        { Context },
        { SystemPrompt },
        { ToolRuntime },
        { createScope },
        sessionMod,
        persistencePlugin,
        { SessionProjectionRegistry },
        { CommandRuntime },
        { AgentRegistry },
        { WebServer },
      ] = await Promise.all([
        load('@deepseek-ai/cordis'),
        load('@deepseek-ai/dsh-system-prompt'),
        load('@deepseek-ai/dsh-tools'),
        load('@deepseek-ai/dsh-scope'),
        load('@deepseek-ai/dsh-session'),
        load('@deepseek-ai/dsh-session-persistence-jsonl'),
        load('@deepseek-ai/dsh-session-projection'),
        load('@deepseek-ai/dsh-commands'),
        load('@deepseek-ai/dsh-agent'),
        load('@deepseek-ai/dsh-host-webserver'),
      ]);
      const SessionStore = sessionMod.SessionStore ?? (await load('@deepseek-ai/dsh-session-store')).SessionStore;
      const legacyPersistence = typeof persistencePlugin.apply !== 'function';
      let InvariantRegistry, PersistedSessionDataService, NativeToolExecutor;
      try { ({ InvariantRegistry } = await load('@deepseek-ai/dsh-invariants')); } catch {}
      try { ({ PersistedSessionDataService } = await load('@deepseek-ai/dsh-session-data-persisted')); } catch {}
      try { NativeToolExecutor = await load('@deepseek-ai/dsh-tool-executor-native'); } catch {}
      if (!NativeToolExecutor) {
        try { NativeToolExecutor = await load('@deepseek-ai/dsh-tool-registry-native'); } catch {}
      }

      const pluginRoot = path.join(root, 'dsh-plugin-fixture');
      const persistRoot = path.join(root, 'dsh-persist');
      await mkdir(persistRoot, { recursive: true });
      for (const entry of ['mcp', 'scripts', 'recipes', 'package.json']) {
        await cp(new URL('../' + entry, import.meta.url), path.join(pluginRoot, entry), {
          recursive: true,
          filter: (src) => !/^FILE_(LOG|INDEX|HISTORY)\./.test(path.basename(String(src))) && !String(src).endsWith('.file-log.lock'),
        });
      }
      const peers = path.join(pluginRoot, 'node_modules/@deepseek-ai');
      await mkdir(peers, { recursive: true });
      for (const pkg of ['schemastery', 'cosmokit', 'dsh-mcp-client']) {
        await symlink(path.dirname(req.resolve('@deepseek-ai/' + pkg + '/package.json')), path.join(peers, pkg), 'junction');
      }

      const adapter = await import(pathToFileURL(path.join(pluginRoot, 'mcp/dsh-plugin.mjs')));
      const ctx = new Context();
      if (InvariantRegistry) await ctx.plugin(InvariantRegistry);
      if (!legacyPersistence) await ctx.plugin(persistencePlugin, { root: persistRoot, compression: 'none' });
      if (PersistedSessionDataService) await ctx.plugin(PersistedSessionDataService);
      await ctx.plugin(SessionStore);
      await ctx.plugin(SystemPrompt);
      await ctx.plugin(ToolRuntime, NativeToolExecutor ? {} : { mode: 'native' });
      if (NativeToolExecutor) await ctx.plugin(NativeToolExecutor);
      await ctx.plugin(SessionProjectionRegistry);
      await ctx.plugin(CommandRuntime);
      await ctx.plugin(AgentRegistry);
      await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
      ctx.on('webserver/authorize', () => ({ kind: 'allow', peer: { signal: new AbortController().signal } }), { global: true });
      if (legacyPersistence) await ctx.plugin(persistencePlugin.JsonlSessionPersistence, { root: persistRoot, compression: 'none' });
      ctx.provide('profileContext', { home: root, dir: root, name: 'w35-test-profile' });

      const fork = ctx.plugin(adapter, {
        showChatControls: false,
        indicatorEnabled: false,
        progressOverlayEnabled: false,
        computerUseEnabled: false,
        browserEnabled: false,
      });
      await fork;

      const webServer = ctx.get('webServer');
      const deadline = Date.now() + 10_000;
      while (!webServer.port && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      const base = `http://127.0.0.1:${webServer.port}`;
      const sessions = ctx.get('sessions');
      const commands = ctx.get('commands');

      const makeSession = async (id) => {
        let sess, handle;
        if (typeof sessions.create === 'function') {
          sess = await sessions.create(id);
        } else {
          const sessionData = ctx.get('sessionData');
          const data = await sessionData.create(id, undefined, {});
          sess = sessions.prepare(data, { mode: 'create' });
          await data.flush();
          const detach = sessions.enter(sess);
          sessions.announce(sess);
          handle = { data, detach };
        }
        const agent = { id, session: sess };
        const scope = createScope(ctx, agent);
        agent.ctx = scope.ctx;
        const unreg = ctx.get('agents').register(agent);
        await unreg;
        return {
          sess,
          agent,
          runCmd: (line) => {
            const sig = new AbortController().signal;
            return CommandRuntime.prototype.execute.length === 3
              ? commands.execute(agent, line, sig)
              : commands.execute(agent, line, [], sig);
          },
          cleanup: async () => {
            await unreg();
            scope.dispose();
            if (handle) {
              try { handle.detach(); } catch {}
              try { await handle.data.close(); } catch {}
            }
          },
        };
      };

      const sA = await makeSession('sess-w35-a');
      const sB = await makeSession('sess-w35-b');
      try {
        // Locate live controlDir created by this adapter (dsh-wcu-control-<pid>-*)
        const { readdirSync, statSync } = await import('node:fs');
        const tmpDir = os.tmpdir();
        const ctrlDirName = readdirSync(tmpDir)
          .filter((n) => n.startsWith(`dsh-wcu-control-${process.pid}-`))
          .sort((a, b) => statSync(path.join(tmpDir, b)).mtimeMs - statSync(path.join(tmpDir, a)).mtimeMs)[0];
        assert.ok(ctrlDirName, 'Live plugin controlDir must exist');
        const liveTraceFile = path.join(tmpDir, ctrlDirName, 'turn-trace.jsonl');
        await writeFile(
          liveTraceFile,
          [
            JSON.stringify({ ts: 100, sessionId: 'sess-w35-a', turn: 1, action: 'navigate', origin: 'https://alpha.example.test', urlTemplate: 'https://alpha.example.test/form', ok: true }),
            JSON.stringify({ ts: 200, sessionId: 'sess-w35-a', turn: 1, action: 'set_value', origin: 'https://alpha.example.test', selectorBundle: { entries: [{ strategy: 'id', expr: '#alpha-note', unique: true }] }, labelHint: 'Note', value: 'PLAIN_ALPHA_SECRET', ok: true }),
            JSON.stringify({ ts: 300, sessionId: 'sess-w35-a', turn: 1, action: 'click', origin: 'https://alpha.example.test', selectorBundle: { entries: [{ strategy: 'id', expr: '#alpha-submit', unique: true }] }, textHint: 'Save', ok: true }),
          ].join('\n') + '\n',
          'utf8',
        );

        // Session A runs /wincu save-workflow Alpha Flow -> SUCCEEDS & saves draft!
        const saveA = await sA.runCmd('/wincu save-workflow Alpha Flow');
        assert.equal(saveA.result.kind, 'success');
        const mA = /<!--wcu-cmd:v1:(\{[\s\S]*\})-->/.exec(saveA.result.text);
        assert.ok(mA);
        const blockA = JSON.parse(mA[1]);
        assert.equal(blockA.cmd, 'save-workflow');
        assert.equal(blockA.ok, true);
        assert.equal(blockA.title, 'Alpha Flow');
        assert.equal(blockA.stepCount, 3);
        assert.equal(blockA.riskCount, 2);
        const draftA = await getDraft(blockA.draftId, testEnv);
        assert.equal(draftA.expectedOrigin, 'https://alpha.example.test');
        assert.equal(JSON.stringify(draftA).includes('PLAIN_ALPHA_SECRET'), false);

        // Session B (NO trace steps) runs /wincu save-wf -> MUST fail closed with NO_RECORDABLE_STEPS (zero cross-session leak!)
        const saveB = await sB.runCmd('/wincu save-wf Stolen');
        assert.equal(saveB.result.kind, 'error', 'Session B must NOT compile Session A trace');
        const mB = /<!--wcu-cmd:v1:(\{[\s\S]*\})-->/.exec(saveB.result.text);
        assert.ok(mB);
        const blockB = JSON.parse(mB[1]);
        assert.equal(blockB.cmd, 'save-workflow');
        assert.equal(blockB.ok, false);
        assert.equal(blockB.error, 'NO_RECORDABLE_STEPS');

        // R2-08: /api/doctor & /wincu status reflect server-ack-gated soft hibernation:
        // 1) Host writes hibernateRequestedAt to settings.json and stays hibernatePending=true, hibernated=false
        //    until state.json records hibernateAckAt >= hibernateRequestedAt (with recordingActive/downloadsActive=false).
        const liveSettingsPath = path.join(tmpDir, ctrlDirName, 'settings.json');
        const liveStatePath = path.join(tmpDir, ctrlDirName, 'state.json');
        const waitReqDeadline = Date.now() + 3000;
        let liveDoc = null;
        let liveSettingsJson = null;
        while (Date.now() < waitReqDeadline) {
          liveDoc = await (await fetch(`${base}${DOCTOR_ROUTE}?fresh=1`, { headers: { 'x-wcu-request': '1' } })).json();
          try { liveSettingsJson = JSON.parse(await readFile(liveSettingsPath, 'utf8')); } catch {}
          if (Number.isFinite(liveSettingsJson?.hibernateRequestedAt) && (liveDoc?.hibernation?.hibernatePending === true || liveDoc?.hibernation?.hibernated === true)) break;
          await new Promise((r) => setTimeout(r, 60));
        }
        assert.equal(liveDoc.ok, true);
        assert.equal(liveDoc.layers.length, 4);
        assert.equal(liveDoc.wsl2.id, 'wsl2');
        assert.ok(Number.isFinite(liveSettingsJson?.hibernateRequestedAt), 'Soft hibernation must write hibernateRequestedAt to settings.json');
        if (liveDoc.hibernation.hibernated === false) {
          assert.equal(liveDoc.hibernation.hibernatePending, true, 'Before server ack, host must report hibernatePending=true and hibernated=false');
          // Simulate server real ack written to state.json once idle gates are clear
          await writeFile(
            liveStatePath,
            JSON.stringify({
              pid: process.pid,
              active: 0,
              recordingActive: false,
              downloadsActive: false,
              hibernateAckAt: liveSettingsJson.hibernateRequestedAt,
              lastHibernatedAt: new Date().toISOString(),
            }),
            'utf8',
          );
        }
        const waitHibDeadline = Date.now() + 3000;
        while (Date.now() < waitHibDeadline) {
          liveDoc = await (await fetch(`${base}${DOCTOR_ROUTE}?fresh=1`, { headers: { 'x-wcu-request': '1' } })).json();
          if (liveDoc?.hibernation?.hibernated === true) break;
          await new Promise((r) => setTimeout(r, 60));
        }
        assert.equal(liveDoc.hibernation.hibernated, true, 'Live host must transition to hibernated=true once stateFile.hibernateAckAt >= hibernateRequestedAt');
        assert.equal(liveDoc.hibernation.hibernatePending, false);
        assert.ok(liveDoc.hibernation.hibernationCount >= 1);
        const statusOut = await sA.runCmd('/wincu status');
        assert.equal(statusOut.result.kind, 'success');
        assert.match(statusOut.result.text, /空闲休眠中|Idle hibernated/);

        results.realDshHostCrossSessionSaveWorkflow = true;
      } finally {
        await sB.cleanup();
        await sA.cleanup();
        await fork.dispose().catch(() => {});
        await ctx.fiber.dispose().catch(() => {});
      }
    }
  }

  // =========================================================================
  // 6. Client SeriesRow "生成工作流草稿" / "Create workflow draft" + zh/en parity + Learned jump
  // =========================================================================
  {
    const zh = JSON.parse(await readFile(path.join(REPO_ROOT, 'client/strings/zh.json'), 'utf8'));
    const en = JSON.parse(await readFile(path.join(REPO_ROOT, 'client/strings/en.json'), 'utf8'));
    assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort(), 'zh.json and en.json keys must match 100%');
    assert.equal(zh.turnSaveWorkflow, '生成工作流草稿');
    assert.equal(en.turnSaveWorkflow, 'Create workflow draft');
    for (const k of ['turnSaveWorkflow', 'turnSaveWorkflowRunning', 'turnSaveWorkflowSaved', 'turnSaveWorkflowOpen', 'turnSaveWorkflowEmpty', 'turnSaveWorkflowFailed']) {
      assert.ok(typeof zh[k] === 'string' && zh[k].length > 0, `zh.${k} missing`);
      assert.ok(typeof en[k] === 'string' && en[k].length > 0, `en.${k} missing`);
    }

    // Verify in real Electron renderer against built mcp/client.js!
    function electronSeriesSaveRunner() {
      const { app, BrowserWindow } = require('electron');
      const fs = require('node:fs');
      const path = require('node:path');
      const assert = require('node:assert/strict');

      app.commandLine.appendSwitch('disable-gpu');
      app.setPath('userData', path.join(process.env.WCU_W35_TEST_ROOT, 'user-data'));

      app.whenReady().then(async () => {
        const win = new BrowserWindow({
          show: false,
          width: 1024,
          height: 900,
          webPreferences: {
            nodeIntegration: true,
            contextIsolation: false,
            sandbox: false,
            offscreen: true,
            backgroundThrottling: false,
          },
        });
        const evalJs = (code) => win.webContents.executeJavaScript(code);
        const waitFor = async (expr, timeoutMs = 10000) => {
          const end = Date.now() + timeoutMs;
          while (Date.now() < end) {
            if (await evalJs('Boolean(' + expr + ')')) return;
            await new Promise((r) => setTimeout(r, 25));
          }
          throw new Error('Timed out waiting for: ' + expr);
        };

        await win.loadURL('data:text/html,<html><meta charset="utf-8"><body><div id="settings"></div><div id="chat"></div></body></html>');
        await evalJs(
          'const nativeRequire = window.require;' +
          'window.__React = nativeRequire(' + JSON.stringify(process.env.WCU_REACT_ENTRY) + ');' +
          'window.__ReactDOM = nativeRequire(' + JSON.stringify(process.env.WCU_REACT_DOM_BASE) + ');' +
          'window.__ReactDOMClient = nativeRequire(' + JSON.stringify(process.env.WCU_REACT_DOM_CLIENT) + ');' +
          'window.require = undefined;' +
          'window.__wcuUpdateDelayMs = -1;' +
          'window.__ModuleLoader__ = { load: entry => { window.clientModule = entry.factory(name => name === "react" ? window.__React : name === "react-dom" ? window.__ReactDOM : name === "react-dom/client" ? window.__ReactDOMClient : nativeRequire(name)); } };' +
          'void 0;',
        );
        await evalJs(fs.readFileSync(path.join(process.env.WCU_REPO_ROOT, 'mcp/client.js'), 'utf8'));

        await evalJs(`
          window.__calls = [];
          window.__drafts = [];
          window.__failNextSave = false;
          window.fetch = async (url, init = {}) => {
            const u = String(url);
            const method = String(init.method || 'GET').toUpperCase();
            const headers = init.headers || {};
            const body = init.body ? JSON.parse(init.body) : undefined;
            window.__calls.push({ url: u, method, headers, body });
            const jsonRes = (status, data) => ({ status, ok: status >= 200 && status < 300, json: async () => data });
            if (u.startsWith('/dsh-computer-use-win/api/experience')) {
              return jsonRes(200, { ok: true, notes: 0, pending: 0, reviewing: false, apps: [], workflows: [] });
            }
            if (u.startsWith('/dsh-computer-use-win/api/recipes')) {
              return jsonRes(200, { ok: true, recipes: [] });
            }
            if (u.startsWith('/dsh-computer-use-win/api/workflows')) {
              if (headers['x-wcu-request'] !== '1') return jsonRes(403, { ok: false, error: 'FORBIDDEN' });
              if (method === 'GET' && u.includes('op=list')) {
                return jsonRes(200, { ok: true, workflows: [], drafts: window.__drafts, pendingDriftTotal: 0 });
              }
              if (method === 'POST' && body.op === 'draft-from-turn') {
                if (window.__failNextSave) {
                  window.__failNextSave = false;
                  return jsonRes(400, { ok: false, error: 'NO_RECORDABLE_STEPS' });
                }
                const draft = { draftId: 'draft-turn-001', title: 'Workflow (portal.example.test)', expectedOrigin: 'https://portal.example.test', stepCount: 4, draftDigest: 'dg-1' };
                window.__drafts = [draft];
                return jsonRes(200, { ok: true, draftId: draft.draftId, draft, stepCount: 4, riskCount: 2 });
              }
            }
            if (u.startsWith('/dsh-computer-use-win/api/doctor')) return jsonRes(404, {});
            if (u.startsWith('/dsh-computer-use-win/api/handoff')) return jsonRes(404, {});
            if (u.startsWith('/dsh-computer-use-win/api/npm-update')) return jsonRes(404, {});
            if (u.startsWith('/dsh-computer-use-win/api/browser-extension')) return jsonRes(200, { ok: true, available: true, browsers: [] });
            return jsonRes(404, {});
          };

          window.slotsMap = new Map();
          const snap = { value: { computerUseEnabled: true, browserEnabled: true, learningMode: 'explicit', desktopTarget: 'quiet', browserExtension: true }, revision: 1, writable: true };
          const scope = { getSnapshot: () => snap, subscribe: () => () => {}, load: async () => {}, mutate: async () => true };
          const ctx = {
            effect: (fn) => { fn(); },
            locale: { register: (_ns, dict) => { window.dict = dict; return () => {}; }, bind: () => (k) => window.dict.zh[k] ?? k },
            slots: {
              inject: (_n, f) => { const out = f(); if (out && typeof out.next === 'function') for (const _ of out) {} },
              register: (entry, component) => { window.slotsMap.set(entry.name + ':' + (entry.key || entry.id || ''), { entry, component }); return () => {}; },
            },
            uiConversation: { events: { register: () => () => {} } },
            configForms: { get: () => scope, describe: () => ({ acceptView: () => {}, load: async () => {} }) },
            inject: (names, fn) => { if (names.includes('uiConversation') || names.includes('configForms')) fn(ctx); },
          };
          window.clientModule.apply(ctx);
          window.tZh = (k) => window.dict.zh[k] ?? k;
          window.tEn = (k) => window.dict.en[k] ?? k;

          const settingsSlot = window.slotsMap.get('settings.section:computer-use');
          const SeriesRow = window.slotsMap.get('conversation.chat.node:wincu-series').component;
          const WincuCmd = window.slotsMap.get('conversation.chat.commandview:wincu').component;
          window.settingsRoot = window.__ReactDOMClient.createRoot(document.getElementById('settings'));
          window.chatRoot = window.__ReactDOMClient.createRoot(document.getElementById('chat'));

          window.settingsRoot.render(window.__React.createElement(settingsSlot.component, { ...settingsSlot.entry.inject(), t: window.tZh }));
          const seriesNode = {
            id: '7',
            visibility: 'visible',
            data: {
              sessionId: 'sess-ui-w35',
              ended: true,
              reason: 'completed',
              calls: [
                { id: 'c1', name: 'mcp__wincu__windows_computer_use_click', args: { browserTab: 't1' }, seq: 1, status: 'completed', message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: '{"ok":true}' }] } },
              ],
            },
          };
          window.seriesNode = seriesNode;
          window.SeriesRow = SeriesRow;
          window.WincuCmd = WincuCmd;
          window.chatRoot.render(window.__React.createElement(SeriesRow, { node: seriesNode, t: window.tZh }));
          void 0;
        `);

        await waitFor("document.querySelector('[data-wincu-save-workflow=\"idle\"]') && document.querySelector('[data-wincu-learned]')");
        assert.equal(await evalJs("document.querySelector('[data-wincu-save-workflow]').textContent"), '生成工作流草稿');
        assert.equal(await evalJs("Boolean(document.querySelector('[data-wincu-turn-report]'))"), true);

        // Click "生成工作流草稿" -> calls POST /api/workflows { op: 'draft-from-turn' }, shows inline saved status, AND auto-opens Learned drafts panel!
        await evalJs("document.querySelector('[data-wincu-save-workflow]').click()");
        await waitFor("document.querySelector('[data-wincu-save-workflow-status=\"saved\"]') && document.querySelector('[data-wincu-draft=\"draft-turn-001\"]')");
        const postCall = await evalJs("window.__calls.find(c => c.url === '/dsh-computer-use-win/api/workflows' && c.method === 'POST' && c.body?.op === 'draft-from-turn')");
        assert.deepEqual(postCall.body, { op: 'draft-from-turn', sessionId: 'sess-ui-w35', turnId: '7' });
        assert.equal(postCall.headers['x-wcu-request'], '1');
        assert.equal(await evalJs("!document.querySelector('[data-wincu-learned-panel=\"workflows\"]').hidden"), true, 'Learned workbench must auto-switch to workflows/drafts tab');

        // Error path: NO_RECORDABLE_STEPS shows friendly localized message (test EN too!)
        await evalJs(`
          window.__failNextSave = true;
          window.chatRoot.render(window.__React.createElement(window.SeriesRow, { node: { ...window.seriesNode, id: '8' }, t: window.tEn }));
        `);
        await waitFor("document.querySelector('[data-wincu-save-workflow]').textContent === 'Create workflow draft'");
        await evalJs("document.querySelector('[data-wincu-save-workflow]').click()");
        await waitFor("document.querySelector('[data-wincu-save-workflow-status=\"failed\"]')");
        assert.match(await evalJs("document.querySelector('[data-wincu-save-workflow-status=\"failed\"]').textContent"), /No browser steps in this turn can be saved as a draft/i);

        // WincuCommandRow renders /wincu save-workflow block cleanly with zero raw comment leak
        await evalJs(`
          const cmdText = 'Saved draft\\n<!--wcu-cmd:v1:' + JSON.stringify({ cmd: 'save-workflow', ok: true, draftId: 'draft-turn-001', title: 'Flow', stepCount: 4 }) + '-->';
          window.chatRoot.render(window.__React.createElement(window.WincuCmd, { node: { outcome: { kind: 'success', text: cmdText } }, t: window.tZh }));
        `);
        await waitFor("document.querySelector('[data-wincu-cmd-kind=\"save-workflow\"]')");
        assert.equal(await evalJs("document.getElementById('chat').textContent.includes('<!--wcu-cmd')"), false);
        assert.equal(await evalJs("Boolean(document.querySelector('[data-wincu-cmd-open-draft=\"draft-turn-001\"]'))"), true);

        console.log(JSON.stringify({ clientUiPassed: true }));
        win.destroy();
        app.quit();
      }).catch((err) => {
        console.error(err);
        process.exit(1);
      });
    }

    const runnerPath = path.join(root, 'w35-client-series-save.cjs');
    await writeFile(runnerPath, '(' + electronSeriesSaveRunner.toString() + ')();\n', 'utf8');
    const eEnv = {
      ...process.env,
      ELECTRON_NO_ATTACH_CONSOLE: '1',
      WCU_W35_TEST_ROOT: root,
      WCU_REPO_ROOT: REPO_ROOT,
      WCU_REACT_ENTRY: fileURLToPath(import.meta.resolve('react')),
      WCU_REACT_DOM_BASE: fileURLToPath(import.meta.resolve('react-dom')),
      WCU_REACT_DOM_CLIENT: fileURLToPath(import.meta.resolve('react-dom/client')),
    };
    delete eEnv.ELECTRON_RUN_AS_NODE;
    const res = spawnSync(electron, [runnerPath], {
      env: eEnv,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 90000,
      maxBuffer: 2 * 1024 * 1024,
    });
    assert.ifError(res.error);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const parsed = JSON.parse(res.stdout.trim().split(/\r?\n/).at(-1));
    assert.equal(parsed.clientUiPassed, true);

    results.clientSaveWorkflowButtonAndJump = true;
  }

  console.log(JSON.stringify({ passed: true, suite: 'v7-w35-host-client-wiring', ...results }));
} finally {
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
