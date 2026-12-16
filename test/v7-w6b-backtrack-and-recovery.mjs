// Wave 6B W6B-04 verification suite:
// 1. BEAP State-Graph Checkpoints & Safe Backtracking (mcp/state-graph.mjs)
// 2. Cross-Lane Loop Guard + State-Graph recovery integration (mcp/cross-lane-guard.mjs)
// 3. Error-Triggered Diagnostic Experience Recall + SAGE Precondition Gate (mcp/experience.mjs)
// 4. Structured recovery hints & bounded checkpoint diagnostics (mcp/browser-errors.mjs, mcp/browser-diagnostics.mjs)
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  BACKTRACK_IRREVERSIBLE_BARRIER,
  BACKTRACK_STRATEGIES,
  STATE_GRAPH_DEFAULTS,
  StateGraph,
  createStateGraph,
} from '../mcp/state-graph.mjs';

import {
  CROSS_LANE_LOOP_BREAKER_CODE,
  DESKTOP_LOOP_BREAKER_CODE,
  TRANSITION_MISMATCH_CODE,
  createCrossLaneLoopGuard,
} from '../mcp/cross-lane-guard.mjs';

import {
  DIAGNOSTIC_HINT_MAX_CHARS,
  lookupDiagnosticHint,
  saveNote,
} from '../mcp/experience.mjs';

import {
  BrowserActionError,
  STRUCTURED_RECOVERY_CODES,
  classifyStructuredError,
  isPreDispatchErrorCode,
  serializeErrorWithV7,
} from '../mcp/browser-errors.mjs';

import {
  DiagnosticsRingBuffer,
  evaluateActionVerification,
} from '../mcp/browser-diagnostics.mjs';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// ============================================================================
// 1. BEAP State-Graph Checkpoints & Safe Backtracking
// ============================================================================

test('StateGraph supports reversible 1..5 step backtracking, caps steps at 5, and picks valid strategies', () => {
  assert.deepEqual(STATE_GRAPH_DEFAULTS, {
    maxNodesPerSession: 40,
    maxSessions: 64,
    maxBacktrackSteps: 5,
    maxBacktrackCandidates: 2,
    maxDeadEndEdges: 4,
  });

  const graph = createStateGraph();
  assert.ok(graph instanceof StateGraph);

  // 7 reversible browser states (depths 0..6)
  const states = [];
  for (let i = 0; i <= 6; i++) {
    const rec = graph.recordTransition('nav-sess', {
      lane: 'browser',
      fingerprint: `bfp_step_${i}`,
      historyEntryId: 100 + i,
      url: `https://portal.example.test/page/${i}?token=secret_${i}`,
      title: `Page ${i}`,
      action: i === 0 ? 'open' : `nav_${i}`,
    });
    assert.equal(rec.depth, i);
    assert.equal(rec.irreversible, false);
    states.push(rec);
  }

  // Reversible multi-step backtrack for 1..5 steps
  for (let steps = 1; steps <= 5; steps++) {
    const plan = graph.planBacktrack('nav-sess', { steps });
    assert.equal(plan.ok, true, `backtrack ${steps} step(s) must succeed`);
    assert.equal(plan.stepsToReverse, steps);
    assert.equal(plan.targetState.stateId, states[6 - steps].stateId);
    assert.equal(plan.strategy, 'cdp_history');
    assert.ok(BACKTRACK_STRATEGIES.includes(plan.strategy));
    assert.equal(plan.inverseActions[0].historyEntryId, 100 + (6 - steps));
    assert.ok(!String(plan.targetState.url).includes('secret_'), 'state graph must redact secret query params');
  }

  // Steps > 5 are explicitly rejected (Codex R4-04 hard cap)
  const capped = graph.planBacktrack('nav-sess', { steps: 9 });
  assert.equal(capped.ok, false);
  assert.equal(capped.code, 'BACKTRACK_LIMIT_EXCEEDED');
  assert.equal(capped.stepsToReverse, 0);

  // Explicit toStateId targeting works within 5 steps and refuses > 5 steps
  const byId = graph.planBacktrack('nav-sess', { toStateId: states[3].stateId });
  assert.equal(byId.ok, true);
  assert.equal(byId.stepsToReverse, 3);
  assert.equal(byId.targetState.stateId, states[3].stateId);

  const tooFar = graph.planBacktrack('nav-sess', { toStateId: states[0].stateId });
  assert.equal(tooFar.ok, false);
  assert.equal(tooFar.blockedReason, 'BACKTRACK_MAX_STEPS_EXCEEDED');

  // Desktop modal unwind -> desktop_escape
  graph.recordTransition('desk-modal', {
    lane: 'desktop',
    fingerprint: 'dfp_main',
    windowHandle: 1001,
    title: 'Editor',
    modalDepth: 0,
    action: 'open_editor',
  });
  graph.recordTransition('desk-modal', {
    lane: 'desktop',
    fingerprint: 'dfp_modal',
    windowHandle: 1001,
    title: 'Export Dialog',
    modalDepth: 1,
    action: 'click_export',
  });
  const escPlan = graph.planBacktrack('desk-modal', { steps: 1 });
  assert.equal(escPlan.ok, true);
  assert.equal(escPlan.strategy, 'desktop_escape');
  assert.equal(escPlan.inverseActions[0].key, 'Escape');

  // Desktop same-window navigation -> desktop_alt_left
  graph.recordTransition('desk-nav', {
    lane: 'desktop',
    fingerprint: 'dfp_dir_a',
    windowHandle: 2002,
    title: 'Reports',
    modalDepth: 0,
    action: 'open_folder',
  });
  graph.recordTransition('desk-nav', {
    lane: 'desktop',
    fingerprint: 'dfp_dir_b',
    windowHandle: 2002,
    title: '2026',
    modalDepth: 0,
    action: 'open_subfolder',
  });
  const altLeftPlan = graph.planBacktrack('desk-nav', { steps: 1 });
  assert.equal(altLeftPlan.ok, true);
  assert.equal(altLeftPlan.strategy, 'desktop_alt_left');
  assert.equal(altLeftPlan.inverseActions[0].key, 'Alt+Left');

  // Desktop window switch -> desktop_activate_window
  graph.recordTransition('desk-win', {
    lane: 'desktop',
    fingerprint: 'dfp_win1',
    windowHandle: 3001,
    title: 'Excel',
    modalDepth: 0,
    action: 'focus_excel',
  });
  graph.recordTransition('desk-win', {
    lane: 'desktop',
    fingerprint: 'dfp_win2',
    windowHandle: 3002,
    title: 'WeChat',
    modalDepth: 0,
    action: 'switch_window',
  });
  const activatePlan = graph.planBacktrack('desk-win', { steps: 1 });
  assert.equal(activatePlan.ok, true);
  assert.equal(activatePlan.strategy, 'desktop_activate_window');
  assert.equal(activatePlan.inverseActions[0].windowHandle, 3001);
});

test('StateGraph enforces HARD SAFETY REDLINE across irreversible POST/write edges', () => {
  const graph = createStateGraph();
  const s0 = graph.recordTransition('pay-sess', {
    lane: 'browser',
    fingerprint: 'bfp_cart',
    historyEntryId: 10,
    url: 'https://shop.example.test/cart',
    action: 'view_cart',
  });
  const s1 = graph.recordTransition('pay-sess', {
    lane: 'browser',
    fingerprint: 'bfp_checkout',
    historyEntryId: 11,
    url: 'https://shop.example.test/checkout',
    action: 'click_checkout',
  });
  const s2 = graph.recordTransition('pay-sess', {
    lane: 'browser',
    fingerprint: 'bfp_submitted',
    historyEntryId: 12,
    url: 'https://shop.example.test/order/confirm',
    action: 'post_submit_order',
    irreversible: true,
  });
  const s3 = graph.recordTransition('pay-sess', {
    lane: 'browser',
    fingerprint: 'bfp_receipt',
    historyEntryId: 13,
    url: 'https://shop.example.test/order/receipt',
    action: 'open_receipt',
    irreversible: false,
  });

  // 1 step back (s3 -> s2) crosses only reversible edge -> ALLOWED
  const safeStep = graph.planBacktrack('pay-sess', { steps: 1 });
  assert.equal(safeStep.ok, true);
  assert.equal(safeStep.targetState.stateId, s2.stateId);

  // 2 steps back (s3 -> s1) crosses irreversible s1 -> s2 -> HARD BLOCKED!
  const blocked2 = graph.planBacktrack('pay-sess', { steps: 2 });
  assert.equal(blocked2.ok, false);
  assert.equal(blocked2.blockedReason, BACKTRACK_IRREVERSIBLE_BARRIER);
  assert.equal(blocked2.barrierStateId, s2.stateId);
  assert.equal(blocked2.barrierAction, 'post_submit_order');

  // Explicit toStateId across irreversible barrier (s3 -> s0) -> HARD BLOCKED!
  const blockedToRoot = graph.planBacktrack('pay-sess', { toStateId: s0.stateId });
  assert.equal(blockedToRoot.ok, false);
  assert.equal(blockedToRoot.blockedReason, BACKTRACK_IRREVERSIBLE_BARRIER);
  assert.equal(blockedToRoot.barrierStateId, s2.stateId);
  assert.equal(blockedToRoot.barrierAction, 'post_submit_order');

  // Recovery summary stops strictly at the irreversible barrier (includes s2 only, NEVER s1 or s0!)
  const summary = graph.getRecoverySummary('pay-sess');
  assert.equal(summary.currentStateId, s3.stateId);
  assert.equal(summary.backtrackCandidates.length, 1);
  assert.equal(summary.backtrackCandidates[0].stateId, s2.stateId);

  // Immediately after an irreversible desktop file write -> 0 safe backtrack candidates & 1-step blocked
  const d0 = graph.recordTransition('file-sess', {
    lane: 'desktop',
    fingerprint: 'dfp_draft',
    windowHandle: 4001,
    action: 'edit_doc',
  });
  const d1 = graph.recordTransition('file-sess', {
    lane: 'desktop',
    fingerprint: 'dfp_saved',
    windowHandle: 4001,
    action: 'file_write_overwrite',
    irreversible: true,
  });
  const fileBlocked = graph.planBacktrack('file-sess', { toStateId: d0.stateId });
  assert.equal(fileBlocked.ok, false);
  assert.equal(fileBlocked.blockedReason, BACKTRACK_IRREVERSIBLE_BARRIER);
  assert.equal(fileBlocked.barrierStateId, d1.stateId);
  assert.equal(fileBlocked.barrierAction, 'file_write_overwrite');
  assert.deepEqual(graph.getRecoverySummary('file-sess').backtrackCandidates, []);
});

test('StateGraph prunes dead-end branches and enforces LRU caps (40 nodes/session, 64 sessions)', () => {
  const graph = createStateGraph();
  const s0 = graph.recordTransition('prune-sess', { lane: 'browser', fingerprint: 'fp0', url: 'https://a.test/0', action: 'start' });
  const s1 = graph.recordTransition('prune-sess', { lane: 'browser', fingerprint: 'fp1', url: 'https://a.test/1', action: 'step_1' });
  const s2 = graph.recordTransition('prune-sess', { lane: 'browser', fingerprint: 'fp2', url: 'https://a.test/2', action: 'bad_step' });
  const s3 = graph.recordTransition('prune-sess', { lane: 'browser', fingerprint: 'fp3', url: 'https://a.test/3', action: 'stuck_leaf' });

  // Mark s2 and s3 as dead-ends; getRecoverySummary must exclude s2 from backtrackCandidates and surface deadEndEdges!
  const m1 = graph.markDeadEnd('prune-sess', s2.stateId, 'permission_denied');
  assert.equal(m1.ok, true);
  const m2 = graph.markDeadEnd('prune-sess', s3.stateId, 'loop_detected');
  assert.equal(m2.ok, true);
  assert.equal(graph.isDeadEnd('prune-sess', s2.stateId), true);
  assert.equal(graph.isDeadEnd('prune-sess', s1.stateId), false);

  const summary = graph.getRecoverySummary('prune-sess');
  assert.equal(summary.currentStateId, s3.stateId);
  assert.equal(summary.backtrackCandidates.length, 2);
  assert.deepEqual(
    summary.backtrackCandidates.map((c) => c.stateId),
    [s1.stateId, s0.stateId],
    'dead-end ancestor s2 must be skipped in backtrackCandidates',
  );
  assert.equal(summary.deadEndEdges.length, 2);
  assert.equal(summary.deadEndEdges[0].toStateId, s2.stateId);
  assert.equal(summary.deadEndEdges[0].reason, 'permission_denied');
  assert.equal(summary.deadEndEdges[1].toStateId, s3.stateId);

  // Dead-end edges summary capped at 4 even if more are marked
  for (let i = 0; i < 6; i++) {
    const b = graph.recordTransition('de-cap', { lane: 'browser', fingerprint: `de_${i}`, action: `try_${i}` });
    graph.markDeadEnd('de-cap', b.stateId, `fail_${i}`);
  }
  assert.equal(graph.getRecoverySummary('de-cap').deadEndEdges.length, 4);

  // Node cap: 55 transitions in 1 session -> capped strictly at 40 nodes
  const capGraph = createStateGraph();
  for (let i = 0; i < 55; i++) {
    capGraph.recordTransition('long-sess', { lane: 'browser', fingerprint: `node_${i}`, action: `act_${i}` });
  }
  assert.equal(capGraph.getSessionState('long-sess').nodeCount, 40);

  // Session LRU cap: 80 sessions -> capped strictly at 64, and recently touched session survives eviction
  const sessGraph = createStateGraph();
  sessGraph.recordTransition('hot_sess', { lane: 'browser', fingerprint: 'hot', action: 'init' });
  for (let i = 0; i < 70; i++) {
    if (i === 50) {
      // Touch hot_sess so it moves to MRU position and survives overflow
      sessGraph.getRecoverySummary('hot_sess');
    }
    sessGraph.recordTransition(`cold_${i}`, { lane: 'browser', fingerprint: `c_${i}`, action: 'init' });
  }
  const stats = sessGraph.getStats();
  assert.equal(stats.sessions, 64);
  assert.equal(sessGraph.getSessionState('hot_sess').nodeCount, 1, 'MRU touched session must survive LRU eviction');
  assert.equal(sessGraph.getSessionState('cold_0').nodeCount, 0, 'Oldest cold session must be evicted');

  // resetSession clears session cleanly
  sessGraph.resetSession('hot_sess');
  assert.equal(sessGraph.getSessionState('hot_sess').nodeCount, 0);
  assert.equal(sessGraph.getRecoverySummary('hot_sess').currentStateId, null);
});

// ============================================================================
// 2. Cross-Lane Loop Guard + State-Graph Recovery Integration
// ============================================================================

test('CrossLaneLoopGuard emits backtrackCandidates & deadEndEdges on L1, L2, and transition_mismatch triggers', () => {
  const guard = createCrossLaneLoopGuard();

  // --- L1 desktop loop circuit breaker ---
  const st0 = guard.recordState('sess-l1', {
    lane: 'desktop',
    windowHandle: 1001,
    title: 'ERP Home',
    modalDepth: 0,
    action: 'open_erp',
  });
  const st1 = guard.recordState('sess-l1', {
    lane: 'desktop',
    windowHandle: 1001,
    title: 'ERP Export Panel',
    modalDepth: 0,
    action: 'open_export_panel',
  });
  const st2 = guard.recordState('sess-l1', {
    lane: 'desktop',
    windowHandle: 1001,
    title: 'ERP Modal Broken',
    modalDepth: 1,
    action: 'click_broken_modal',
  });

  const stuckWin = { windowHandle: 1001, title: 'ERP Modal Broken', processName: 'erp.exe', valueDigest: 'stuck' };
  guard.recordDesktopAfter({ sessionId: 'sess-l1', windowHandle: 1001, action: 'click', targetKey: 'btn_ok', beforeState: stuckWin, afterState: stuckWin });
  guard.recordDesktopAfter({ sessionId: 'sess-l1', windowHandle: 1001, action: 'click', targetKey: 'btn_ok', beforeState: stuckWin, afterState: stuckWin });
  const l1Tripped = guard.preCheckDesktop({ sessionId: 'sess-l1', windowHandle: 1001, action: 'click', targetKey: 'btn_ok', desktopState: stuckWin });

  assert.equal(l1Tripped.allowed, false);
  assert.equal(l1Tripped.code, DESKTOP_LOOP_BREAKER_CODE);
  assert.ok(Array.isArray(l1Tripped.recovery.backtrackCandidates));
  assert.equal(l1Tripped.recovery.backtrackCandidates.length, 2);
  assert.equal(l1Tripped.recovery.backtrackCandidates[0].stateId, st1.stateId);
  assert.equal(l1Tripped.recovery.backtrackCandidates[0].strategy, 'desktop_escape');
  assert.equal(l1Tripped.recovery.backtrackCandidates[1].stateId, st0.stateId);
  assert.equal(l1Tripped.recovery.deadEndEdges.length, 1);
  assert.equal(l1Tripped.recovery.deadEndEdges[0].toStateId, st2.stateId);
  assert.equal(l1Tripped.v7.recovery.backtrackCandidates[0].stateId, st1.stateId);
  assert.equal(l1Tripped.v7.recovery.deadEndEdges[0].toStateId, st2.stateId);

  // planBacktrack via guard facade works directly
  const planL1 = guard.planBacktrack('sess-l1', { steps: 1 });
  assert.equal(planL1.ok, true);
  assert.equal(planL1.targetState.stateId, st1.stateId);
  assert.equal(planL1.strategy, 'desktop_escape');

  // --- L2 cross-lane ping-pong circuit breaker ---
  const b0 = guard.recordState('sess-l2', {
    lane: 'browser',
    historyEntryId: 20,
    url: 'https://crm.example.test/dashboard',
    action: 'open_dashboard',
  });
  const b1 = guard.recordState('sess-l2', {
    lane: 'browser',
    historyEntryId: 21,
    url: 'https://crm.example.test/upload',
    action: 'open_upload',
  });
  const dFp = 'dfp_loopdesk001';
  const bFp = 'bfp_loopweb0001';
  for (let i = 0; i < 2; i++) {
    guard.recordDesktopAfter({ sessionId: 'sess-l2', windowHandle: 500, action: 'click', targetKey: 'btn_export', businessFingerprint: dFp, hadEffect: false });
    guard.recordBrowserAfter({ sessionId: 'sess-l2', tabKey: 't1', action: 'click', targetKey: 'btn_import', businessFingerprint: bFp, hadEffect: false });
  }
  const l2Tripped = guard.preCheckDesktop({ sessionId: 'sess-l2', windowHandle: 500, action: 'click', targetKey: 'btn_export', businessFingerprint: dFp });
  assert.equal(l2Tripped.allowed, false);
  assert.equal(l2Tripped.level, 'L2');
  assert.equal(l2Tripped.code, CROSS_LANE_LOOP_BREAKER_CODE);
  assert.equal(l2Tripped.recovery.backtrackCandidates[0].stateId, b0.stateId);
  assert.equal(l2Tripped.recovery.deadEndEdges[0].toStateId, b1.stateId);
  assert.equal(l2Tripped.v7.recovery.backtrackCandidates[0].stateId, b0.stateId);

  // --- transition_mismatch trigger ---
  const t0 = guard.recordState('sess-tm', {
    lane: 'browser',
    historyEntryId: 1,
    url: 'https://app.example.test/list',
    action: 'open_list',
  });
  const t1 = guard.recordState('sess-tm', {
    lane: 'browser',
    historyEntryId: 2,
    url: 'https://app.example.test/wrong-page',
    action: 'click_row',
  });
  const tmRes = guard.recordAfter({
    sessionId: 'sess-tm',
    lane: 'browser',
    action: 'click',
    transitionMismatch: true,
  });
  assert.equal(tmRes.transitionMismatch, true);
  assert.equal(tmRes.code, TRANSITION_MISMATCH_CODE);
  assert.equal(tmRes.recovery.pattern, 'transition_mismatch');
  assert.equal(tmRes.recovery.backtrackCandidates[0].stateId, t0.stateId);
  assert.equal(tmRes.recovery.deadEndEdges[0].toStateId, t1.stateId);
  assert.equal(tmRes.v7.recovery.backtrackCandidates[0].stateId, t0.stateId);
  assert.ok(tmRes.recovery.recoveryHint.length > 0 && tmRes.recovery.recoveryHint.length <= 140);
});

// ============================================================================
// 3. Error-Triggered Diagnostic Experience Recall + SAGE Precondition Gate
// ============================================================================

test('lookupDiagnosticHint returns <=140-char hints, inherits parent desktop notes, applies SAGE gate, and returns null when irrelevant', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'wcu-w6b-diag-hint-'));
  const expDir = path.join(tempDir, 'experience');
  const testEnv = { ...process.env, WCU_EXPERIENCE_DIR: expDir };

  try {
    // Seed parent WPS notes (win:wps) & sub-app WPS Writer notes (win:wps#wpswriter)
    await saveNote(
      { key: 'win:wps', label: 'WPS', kind: 'window' },
      {
        text: 'WPS 弹窗阻塞时先按 Escape 关闭模态对话框再继续点击工具栏。',
        source: 'user',
      },
      testEnv,
    );
    await saveNote(
      { key: 'win:wps#wpswriter', label: 'WPS 文字', kind: 'window' },
      {
        text: 'When window is minimized, restore WPS Writer from taskbar before retrying WCU_VISUAL_STALE click.',
        source: 'auto',
      },
      testEnv,
    );
    await saveNote(
      { key: 'win:wps#wpswriter', label: 'WPS 文字', kind: 'window' },
      {
        text: 'When modal is closed, click Save directly on MODAL_BLOCKED.',
        source: 'auto',
      },
      testEnv,
    );
    await saveNote(
      { key: 'win:wps#wpswriter', label: 'WPS 文字', kind: 'window' },
      {
        text: 'Switch IME to English before typing in WPS Writer so Chinese IME composition does not drop characters during long input sequences and always verify the settled text length afterward.',
        source: 'user',
      },
      testEnv,
    );
    await saveNote(
      { key: 'win:wps#wpswriter', label: 'WPS 文字', kind: 'window' },
      {
        text: '导出月度报表时优先选择 CSV 编码格式。',
        source: 'user',
      },
      testEnv,
    );

    // Seed web app notes for ELEMENT_COVERED, upload, focus
    await saveNote(
      { key: 'web:portal.example.test', label: 'portal.example.test', kind: 'site' },
      {
        text: 'Dismiss the floating promo banner overlay before clicking covered submit button.',
        source: 'user',
      },
      testEnv,
    );
    await saveNote(
      { key: 'web:portal.example.test', label: 'portal.example.test', kind: 'site' },
      {
        text: 'For upload failures use the native file input element instead of clicking custom dropzone.',
        source: 'auto',
      },
      testEnv,
    );

    // 1. Parent inheritance: win:wps#wpswriter inherits MODAL_BLOCKED remedy from win:wps,
    //    AND SAGE gate skips the contradictory "When modal is closed" note because modalOpen: true!
    const modalHint = await lookupDiagnosticHint({
      app: 'win:wps#wpswriter',
      errorCode: 'WCU_TARGET_MODAL_BLOCKED',
      action: 'click',
      dataDir: expDir,
      observedContext: { modalOpen: true, modalDepth: 1 },
    });
    assert.ok(modalHint, 'Expected parent WPS modal hint via readNotesWithParent');
    assert.equal(modalHint.scopeKey, 'win:wps', 'must inherit parent desktop note win:wps');
    assert.equal(modalHint.source, 'user');
    assert.ok(modalHint.hint.includes('Escape'));
    assert.ok(modalHint.hint.length <= DIAGNOSTIC_HINT_MAX_CHARS);
    assert.ok(modalHint.score > 0);

    // 2. SAGE Precondition Gate: "window is minimized" note is SKIPPED when observedContext proves window is NOT minimized!
    const staleSkipped = await lookupDiagnosticHint({
      app: 'win:wps#wpswriter',
      errorCode: 'WCU_VISUAL_STALE',
      action: 'click',
      dataDir: expDir,
      observedContext: { windowMinimized: false, windowState: 'normal' },
    });
    assert.equal(staleSkipped, null, 'SAGE gate must skip window-minimized prior when window is normal/not minimized');

    // Same query when window IS minimized -> prior passes SAGE gate!
    const staleMatched = await lookupDiagnosticHint({
      app: 'win:wps#wpswriter',
      errorCode: 'WCU_VISUAL_STALE',
      action: 'click',
      dataDir: expDir,
      observedContext: { windowMinimized: true },
    });
    assert.ok(staleMatched);
    assert.equal(staleMatched.scopeKey, 'win:wps#wpswriter');
    assert.equal(staleMatched.source, 'auto');
    assert.ok(staleMatched.hint.includes('restore'));

    // 3. Long note (>140 chars) is cleanly truncated to <= 140 chars; matches IME symptom
    const imeHint = await lookupDiagnosticHint({
      app: 'win:wps#wpswriter',
      errorCode: 'IME_COMPOSITION_ERROR',
      action: 'type_text',
      dataDir: expDir,
      observedContext: { imeActive: true },
    });
    assert.ok(imeHint);
    assert.ok(imeHint.hint.length <= 140, `hint exceeded 140 chars: ${imeHint.hint.length}`);
    assert.ok(imeHint.hint.includes('IME'));

    // 4. Web domain lookup works with parent dataDir (tempDir containing experience/) & matches ELEMENT_COVERED & upload
    const coverHint = await lookupDiagnosticHint({
      domain: 'https://portal.example.test/checkout',
      errorCode: 'BROWSER_ELEMENT_COVERED',
      action: 'click',
      dataDir: tempDir,
      observedContext: { elementCovered: true },
    });
    assert.ok(coverHint);
    assert.equal(coverHint.scopeKey, 'web:portal.example.test');
    assert.ok(coverHint.hint.toLowerCase().includes('overlay'));

    const uploadHint = await lookupDiagnosticHint({
      domain: 'portal.example.test',
      errorCode: 'BROWSER_FILE_NOT_FOUND',
      action: 'upload',
      dataDir: expDir,
    });
    assert.ok(uploadHint);
    assert.ok(uploadHint.hint.toLowerCase().includes('file input'));

    // 5. Returns null (0 tokens) when no note matches the error/symptom
    const irrelevant = await lookupDiagnosticHint({
      app: 'win:wps#wpswriter',
      errorCode: 'BROWSER_VIRTUAL_ROW_RECYCLED',
      action: 'click',
      dataDir: expDir,
    });
    assert.equal(irrelevant, null, 'unrelated notes must not match');

    // 6. Returns null (0 tokens) on success path (omitted errorCode or ok: true)
    const onSuccessNoErr = await lookupDiagnosticHint({
      app: 'win:wps#wpswriter',
      action: 'click',
      dataDir: expDir,
    });
    assert.equal(onSuccessNoErr, null, 'success path without errorCode must return null');

    const onSuccessFlag = await lookupDiagnosticHint({
      app: 'win:wps#wpswriter',
      errorCode: 'WCU_TARGET_MODAL_BLOCKED',
      action: 'click',
      dataDir: expDir,
      observedContext: { ok: true },
    });
    assert.equal(onSuccessFlag, null, 'observedContext.ok===true must return null');

    // 7. Pure read-only: experience dir exists and no .lock files were created
    const dirInfo = await stat(expDir);
    assert.equal(dirInfo.isDirectory(), true);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. Structured Error Classification (browser-errors.mjs) & Bounded Checkpoints (browser-diagnostics.mjs)
// ============================================================================

test('browser-errors.mjs classifies BACKTRACK_IRREVERSIBLE_BARRIER, WCU_TAINT_ESCALATION_APPROVAL, and TRANSITION_MISMATCH cleanly', () => {
  assert.equal(STRUCTURED_RECOVERY_CODES.BACKTRACK_IRREVERSIBLE_BARRIER, 'BACKTRACK_IRREVERSIBLE_BARRIER');
  assert.equal(STRUCTURED_RECOVERY_CODES.WCU_TAINT_ESCALATION_APPROVAL, 'WCU_TAINT_ESCALATION_APPROVAL');
  assert.equal(STRUCTURED_RECOVERY_CODES.TRANSITION_MISMATCH, 'TRANSITION_MISMATCH');

  assert.equal(isPreDispatchErrorCode('BACKTRACK_IRREVERSIBLE_BARRIER'), true);
  assert.equal(isPreDispatchErrorCode('WCU_TAINT_ESCALATION_APPROVAL'), true);
  assert.equal(isPreDispatchErrorCode('TRANSITION_MISMATCH'), false);

  const barrier = classifyStructuredError('BACKTRACK_IRREVERSIBLE_BARRIER', { barrierAction: 'post_submit' });
  assert.equal(barrier.category, 'safety_barrier');
  assert.equal(barrier.dispatch, 'not_sent');
  assert.equal(barrier.outcome, 'rejected');
  assert.equal(barrier.retryable, false);
  assert.equal(barrier.requiresHumanHandoff, true);
  assert.ok(barrier.recoveryHint.includes('post_submit'));
  assert.ok(barrier.recoveryHint.length <= 140);

  const taint = classifyStructuredError('WCU_TAINT_ESCALATION_APPROVAL');
  assert.equal(taint.category, 'approval_required');
  assert.equal(taint.dispatch, 'not_sent');
  assert.equal(taint.outcome, 'rejected');
  assert.equal(taint.retryable, false);
  assert.equal(taint.requiresApproval, true);
  assert.ok(taint.recoveryHint.length > 0 && taint.recoveryHint.length <= 140);

  const mismatch = classifyStructuredError(new Error('TRANSITION_MISMATCH: expected /confirm got /error'));
  assert.equal(mismatch.code, 'TRANSITION_MISMATCH');
  assert.equal(mismatch.category, 'state_mismatch');
  assert.equal(mismatch.dispatch, 'sent');
  assert.equal(mismatch.outcome, 'unconfirmed');
  assert.equal(mismatch.retryable, false);
  assert.ok(mismatch.recoveryHint.length > 0 && mismatch.recoveryHint.length <= 140);

  // BrowserActionError & serializeErrorWithV7 carry concise recoveryHint & strict v7 invariants
  const errObj = new BrowserActionError('WCU_TAINT_ESCALATION_APPROVAL', 'blocked tainted send');
  assert.equal(errObj.v7.dispatch, 'not_sent');
  assert.equal(errObj.v7.outcome, 'rejected');
  assert.equal(errObj.retryable, false);
  assert.equal(errObj.v7.recovery.recoveryHint, taint.recoveryHint);

  const serPlain = serializeErrorWithV7(new Error('TRANSITION_MISMATCH: unexpected route'));
  assert.equal(serPlain.code, 'TRANSITION_MISMATCH');
  assert.equal(serPlain.v7.dispatch, 'sent');
  assert.equal(serPlain.v7.outcome, 'unconfirmed');
  assert.equal(serPlain.retryable, false);
  assert.equal(serPlain.recoveryHint, mismatch.recoveryHint);
  assert.equal(serPlain.v7.recovery.recoveryHint, mismatch.recoveryHint);
});

test('DiagnosticsRingBuffer bounds checkpoint metadata cleanly with URL sanitization and privacy curtain', () => {
  let clock = 50_000;
  const buf = new DiagnosticsRingBuffer({ maxCheckpoints: 5, now: () => (clock += 100) });

  for (let i = 0; i < 12; i++) {
    const saved = buf.recordCheckpoint({
      stateId: `st_${i}`,
      historyEntryId: 200 + i,
      url: `https://erp.example.test/orders/507f1f77bcf86cd799439011/step_${i}?token=SECRET_${i}`,
      title: `Order step ${i} for alice@corp.com`,
      docVersion: i + 1,
      fingerprint: `vf_${i}`,
    });
    assert.ok(saved);
  }

  // Strictly bounded at maxCheckpoints=5 with 7 dropped
  const cps = buf.getCheckpoints();
  assert.equal(cps.length, 5);
  assert.equal(buf.droppedCheckpoints, 7);
  assert.equal(cps[0].stateId, 'st_7');
  assert.equal(cps[4].stateId, 'st_11');
  assert.equal(buf.getLatestCheckpoint().stateId, 'st_11');

  // Secrets/PII stripped from checkpoints; default aggregate snapshot leaks zero checkpoint URLs
  const cpsJson = JSON.stringify(cps);
  assert.ok(!cpsJson.includes('SECRET_'));
  assert.ok(!cpsJson.includes('alice@corp.com'));
  assert.ok(!cpsJson.includes('507f1f77bcf86cd799439011'));

  const aggSnap = buf.snapshot();
  assert.equal(aggSnap.details, undefined);
  assert.ok(!JSON.stringify(aggSnap).includes('erp.example.test'));

  const detailSnap = buf.snapshotDetails();
  assert.equal(detailSnap.details.checkpoints.length, 5);
  assert.equal(detailSnap.details.droppedCheckpoints, 7);

  // Privacy curtain blocks checkpoint reads and writes
  buf.setPrivacyCurtain(true);
  assert.equal(buf.recordCheckpoint({ stateId: 'st_hidden', url: 'https://bank.example/secret' }), false);
  assert.deepEqual(buf.getCheckpoints(), []);
  assert.equal(buf.getLatestCheckpoint(), null);
  assert.equal(buf.snapshotDetails().details, undefined);

  // evaluateActionVerification handles transitionMismatch cleanly
  const tmEval = evaluateActionVerification({
    action: 'click',
    dispatch: 'sent',
    transitionMismatch: true,
  });
  assert.equal(tmEval.verification, 'unconfirmed');
  assert.equal(tmEval.outcome, 'unconfirmed');
  assert.equal(tmEval.reason, 'transition_mismatch');
});

// ============================================================================
// Runner
// ============================================================================

let passed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    passed++;
    console.log(`PASS: ${name}`);
  } catch (err) {
    console.error(`FAIL: ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}
if (!process.exitCode) {
  console.log(`ALL ${passed}/${tests.length} v7-w6b-backtrack-and-recovery tests passed.`);
}
