// Iteration 1 W4c regression suite:
// 1. CrossLaneLoopGuard cleans matching DirtyEditLedger entries on TTL expiry and LRU eviction
// 2. CrossLaneLoopGuard W5 integration APIs (recordTransitionMismatch, delayed expectEffect,
//    external modal closure, privacy-curtain lift reset helpers)
// 3. StateGraph prevents desktop_escape from overriding cross-lane or cross-window backtracks
// 4. StateGraph.recordTransition invokes classifyIrreversibleAction and enforces irreversible barriers
import assert from 'node:assert/strict';

import {
  CROSS_LANE_LOOP_BREAKER_CODE,
  DESKTOP_LOOP_BREAKER_CODE,
  DirtyEditLedger,
  TRANSITION_MISMATCH_CODE,
  createCrossLaneLoopGuard,
  createDirtyEditLedger,
} from '../mcp/cross-lane-guard.mjs';

import {
  BACKTRACK_IRREVERSIBLE_BARRIER,
  classifyIrreversibleAction,
  createStateGraph,
} from '../mcp/state-graph.mjs';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// ============================================================================
// 1. DirtyEditLedger cleanup on TTL expiry & LRU eviction
// ============================================================================

test('CrossLaneLoopGuard clears DirtyEditLedger entries on session & desktop-window TTL expiry', () => {
  let nowMs = 100_000;
  const guard = createCrossLaneLoopGuard({
    desktopWindowTtlMs: 1_000,
    sessionTtlMs: 5_000,
    now: () => nowMs,
  });

  // t=100_000: dirty edit on window 101 in session s1 (enters both _desktopWindows and _sessions)
  guard.recordDesktopAfter({
    sessionId: 's1',
    windowHandle: 101,
    action: 'type_text',
    targetKey: 'editor_a',
    elementId: 'el_101',
    windowTitle: 'draft1.txt* - Notepad',
    hadEffect: false,
  });
  assert.equal(guard.dirtyEditLedger.isDirty('s1', 101), true);
  assert.ok(guard.getPendingCommit('s1'));

  // t=100_600: browser activity in same session s1 refreshes session TTL without evicting window 101
  nowMs = 100_600;
  guard.recordBrowserAfter({
    sessionId: 's1',
    tabKey: 't1',
    action: 'type_text',
    targetKey: 'note_input',
    elementId: 't1:5',
    hadEffect: false,
  });
  assert.equal(guard.getPendingCommit('s1').uncommittedCount, 2);

  // t=101_100: window 101 exceeds desktopWindowTtlMs (1000ms), while session s1 (500ms) is still active
  nowMs = 101_100;
  const winEvict = guard.pruneExpired();
  assert.equal(winEvict.evictedWindows, 1, 'desktop window 101 must expire before session s1');
  assert.equal(winEvict.evictedSessions, 0);
  assert.equal(guard.dirtyEditLedger.isDirty('s1', 101), false, 'expired desktop window must clear dirtyEditLedger entry');
  const pendingMid = guard.getPendingCommit('s1');
  assert.ok(pendingMid, 'active browser dirty field in still-alive session s1 must remain');
  assert.equal(pendingMid.uncommittedCount, 1);
  assert.equal(pendingMid.unsavedWindows.length, 0);

  // Also verify same-session window switch (102 -> 103) where window 102 leaves _desktopWindows via L1 reset
  // still expires cleanly from dirtyEditLedger after desktopWindowTtlMs while window 103 stays dirty.
  guard.recordDesktopAfter({
    sessionId: 's1',
    windowHandle: 102,
    action: 'type_text',
    targetKey: 'editor_b',
    elementId: 'el_102',
    windowTitle: 'draft2.txt* - Notepad',
    hadEffect: false,
  });
  nowMs = 101_700;
  guard.recordDesktopAfter({
    sessionId: 's1',
    windowHandle: 103,
    action: 'type_text',
    targetKey: 'editor_c',
    elementId: 'el_103',
    windowTitle: 'draft3.txt* - Notepad',
    hadEffect: false,
  });
  nowMs = 102_200;
  guard.pruneExpired();
  assert.equal(guard.dirtyEditLedger.isDirty('s1', 102), false, 'untracked stale window 102 must expire on TTL');
  assert.equal(guard.dirtyEditLedger.isDirty('s1', 103), true, 'active window 103 must survive');

  // t=107_300: session s1 exceeds sessionTtlMs (5000ms)
  nowMs = 107_300;
  const sessEvict = guard.pruneExpired();
  assert.equal(sessEvict.evictedSessions, 1);
  assert.equal(guard.dirtyEditLedger.isDirty('s1'), false, 'expired session must clear all dirtyEditLedger state');
  assert.equal(guard.dirtyEditLedger.isDirty('s1', 103), false);
  assert.equal(guard.getPendingCommit('s1'), null);
  assert.equal(guard.dirtyEditLedger.getStats().sessions, 0);
});

test('CrossLaneLoopGuard expires standalone dirtyEditLedger entries (e.g. hadEffect:true) while protecting active sessions', () => {
  let nowMs = 50_000;
  const sharedLedger = createDirtyEditLedger({ now: () => nowMs });
  const guard = createCrossLaneLoopGuard({
    desktopWindowTtlMs: 2_000,
    sessionTtlMs: 2_000,
    now: () => nowMs,
    dirtyEditLedger: sharedLedger,
  });

  // Session s_eff has hadEffect:true so it is not kept in _sessions/_desktopWindows,
  // yet its dirty edit remains in dirtyEditLedger until saved or TTL-expired.
  guard.recordDesktopAfter({
    sessionId: 's_eff',
    windowHandle: 301,
    action: 'type_text',
    elementId: 'ed_301',
    windowTitle: 'report.txt* - Notepad',
    hadEffect: true,
  });
  assert.equal(guard.dirtyEditLedger.isDirty('s_eff', 301), true);

  // Session s_active stays in _sessions/_desktopWindows and gets touched via preCheck before TTL.
  guard.recordDesktopAfter({
    sessionId: 's_active',
    windowHandle: 302,
    action: 'type_text',
    elementId: 'ed_302',
    windowTitle: 'active.txt* - Notepad',
    hadEffect: false,
  });

  // t=51_500: touch s_active (refreshes its guard TTL), leave s_eff untouched
  nowMs = 51_500;
  guard.preCheckDesktop({ sessionId: 's_active', windowHandle: 302, action: 'click', targetKey: 'btn' });

  // t=52_500: s_eff is >2000ms idle -> must expire; s_active was touched 1000ms ago -> must survive
  nowMs = 52_500;
  assert.equal(guard.getPendingCommit('s_eff'), null, 'idle standalone dirtyEditLedger session must expire on TTL');
  assert.equal(sharedLedger.isDirty('s_eff', 301), false);
  assert.equal(sharedLedger.isDirty('s_active', 302), true, 'actively touched guard session must not lose dirtyEditLedger early');
  assert.ok(guard.getPendingCommit('s_active'));
});

test('CrossLaneLoopGuard clears DirtyEditLedger entries on session & desktop-window LRU eviction', () => {
  let nowMs = 10_000;
  // A. Session LRU eviction
  {
    const guard = createCrossLaneLoopGuard({
      maxSessions: 2,
      maxDesktopWindows: 8,
      now: () => nowMs,
    });

    guard.recordDesktopAfter({
      sessionId: 's1',
      windowHandle: 101,
      action: 'type_text',
      elementId: 'e1',
      windowTitle: 's1.txt* - Notepad',
      hadEffect: false,
    });
    guard.recordState('s1', { lane: 'desktop', windowHandle: 101, title: 's1', action: 'edit' });

    nowMs += 100;
    guard.recordDesktopAfter({
      sessionId: 's2',
      windowHandle: 201,
      action: 'type_text',
      elementId: 'e2',
      windowTitle: 's2.txt* - Notepad',
      hadEffect: false,
    });
    guard.recordState('s2', { lane: 'desktop', windowHandle: 201, title: 's2', action: 'edit' });

    // Touch s1 so s2 becomes LRU
    nowMs += 100;
    guard.preCheckDesktop({ sessionId: 's1', windowHandle: 101, action: 'click', targetKey: 'noop' });

    // Insert s3 -> evicts s2 from _sessions, L1, stateGraph, AND dirtyEditLedger
    nowMs += 100;
    guard.recordDesktopAfter({
      sessionId: 's3',
      windowHandle: 301,
      action: 'type_text',
      elementId: 'e3',
      windowTitle: 's3.txt* - Notepad',
      hadEffect: false,
    });

    assert.equal(guard.dirtyEditLedger.isDirty('s2', 201), false, 'LRU-evicted session s2 must clear dirtyEditLedger');
    assert.equal(guard.getPendingCommit('s2'), null);
    assert.equal(guard.getRecoverySummary('s2').currentStateId, null);

    assert.equal(guard.dirtyEditLedger.isDirty('s1', 101), true, 'MRU session s1 must retain dirtyEditLedger');
    assert.equal(guard.dirtyEditLedger.isDirty('s3', 301), true, 'new session s3 must retain dirtyEditLedger');
  }

  // B. Desktop-window LRU eviction (maxDesktopWindows < maxSessions so only _evictDesktopOverflow fires)
  {
    const guard = createCrossLaneLoopGuard({
      maxDesktopWindows: 2,
      maxSessions: 4,
      now: () => nowMs,
    });

    guard.recordDesktopAfter({
      sessionId: 'w_s1',
      windowHandle: 501,
      action: 'type_text',
      elementId: 'f501',
      windowTitle: 'a.txt* - Notepad',
      hadEffect: false,
    });
    nowMs += 100;
    guard.recordDesktopAfter({
      sessionId: 'w_s2',
      windowHandle: 502,
      action: 'type_text',
      elementId: 'f502',
      windowTitle: 'b.txt* - Notepad',
      hadEffect: false,
    });
    // Also attach a browser dirty field in w_s2 to verify window eviction does NOT wipe unrelated browser fields
    guard.recordBrowserAfter({
      sessionId: 'w_s2',
      tabKey: 't_b',
      action: 'type_text',
      elementId: 't_b:1',
      hadEffect: false,
    });
    // Touch w_s1/501 so w_s2/502 becomes LRU in _desktopWindows
    nowMs += 100;
    guard.preCheckDesktop({ sessionId: 'w_s1', windowHandle: 501, action: 'click', targetKey: 'noop' });
    // Insert w_s3/503 -> triggers _evictDesktopOverflow() for w_s2/502 without evicting session w_s2
    nowMs += 100;
    guard.recordDesktopAfter({
      sessionId: 'w_s3',
      windowHandle: 503,
      action: 'type_text',
      elementId: 'f503',
      windowTitle: 'c.txt* - Notepad',
      hadEffect: false,
    });

    assert.equal(guard._sessions.size, 3, 'all 3 sessions must remain within maxSessions=4');
    assert.equal(guard._desktopWindows.size, 2, '_desktopWindows must stay capped at maxDesktopWindows=2');
    assert.equal(guard.dirtyEditLedger.isDirty('w_s2', 502), false, 'LRU-evicted window 502 must clear dirty window & fields');
    assert.equal(guard.getPendingCommit('w_s2')?.uncommittedCount, 1, 'unrelated browser field in surviving session w_s2 stays intact');
    assert.equal(guard.getPendingCommit('w_s2')?.unsavedWindows.length, 0);
    assert.equal(guard.dirtyEditLedger.isDirty('w_s1', 501), true, 'MRU window 501 must stay dirty');
    assert.equal(guard.dirtyEditLedger.isDirty('w_s3', 503), true, 'new window 503 must stay dirty');
  }

  // C. DirtyEditLedger internal maxWindowsPerSession eviction also clears orphaned desktop fields
  {
    const ledger = new DirtyEditLedger({ maxWindowsPerSession: 2 });
    ledger.recordEdit({ sessionId: 'cap', lane: 'desktop', windowHandle: 901, elementId: 'e901', windowTitle: 'w1*' });
    ledger.recordEdit({ sessionId: 'cap', lane: 'desktop', windowHandle: 902, elementId: 'e902', windowTitle: 'w2*' });
    ledger.recordEdit({ sessionId: 'cap', lane: 'desktop', windowHandle: 903, elementId: 'e903', windowTitle: 'w3*' });
    assert.equal(ledger.isDirty('cap', 901), false, 'evicted window 901 must not retain orphaned dirty fields');
    assert.equal(ledger.isDirty('cap', 902), true);
    assert.equal(ledger.isDirty('cap', 903), true);
  }
});

// ============================================================================
// 2. W5 Integration APIs: recordTransitionMismatch & reset helpers
// ============================================================================

test('CrossLaneLoopGuard W5 reset helpers & recordTransitionMismatch work cleanly across all 4 server.mjs scenarios', () => {
  const dFp = 'dfp_w5desk00001';
  const bFp = 'bfp_w5web000001';

  // Scenario A: Browser delayed expectEffect confirmation clears loop counters without disturbing dirtyEditLedger
  {
    const guard = createCrossLaneLoopGuard();
    guard.recordDirtyEdit({ sessionId: 's_delay', lane: 'browser', tabKey: 't1', elementId: 't1:draft' });
    for (let i = 0; i < 2; i++) {
      guard.recordDesktopAfter({ sessionId: 's_delay', windowHandle: 700, action: 'click', targetKey: 'd_btn', businessFingerprint: dFp, hadEffect: false, skipDirtyLedger: true });
      guard.recordBrowserAfter({ sessionId: 's_delay', tabKey: 't1', action: 'click', targetKey: 'b_btn', businessFingerprint: bFp, hadEffect: false, skipDirtyLedger: true });
    }
    assert.equal(
      guard.preCheckBrowser({ sessionId: 's_delay', tabKey: 't1', action: 'click', targetKey: 'b_btn', businessFingerprint: bFp }).code,
      CROSS_LANE_LOOP_BREAKER_CODE,
    );

    const confirmed = guard.recordBrowserAfter({
      sessionId: 's_delay',
      tabKey: 't1',
      action: 'click',
      targetKey: 'b_btn',
      businessFingerprint: bFp,
      hadEffect: true,
      skipDirtyLedger: true,
    });
    assert.equal(confirmed.noVisibleEffect, false);
    assert.equal(confirmed.loopDetected, false);
    assert.equal(guard.getSessionState('s_delay').size, 0);
    assert.equal(guard.getWindowState(700, 's_delay').size, 0);
    assert.equal(
      guard.preCheckBrowser({ sessionId: 's_delay', tabKey: 't1', action: 'click', targetKey: 'b_btn', businessFingerprint: bFp }).allowed,
      true,
    );
    assert.equal(guard.getPendingCommit('s_delay')?.uncommittedCount, 1, 'skipDirtyLedger preserves browser dirty edit');
  }

  // Scenario B: External modal closure resets targeted window / session loop counters without wiping stateGraph/dirtyEditLedger
  {
    const guard = createCrossLaneLoopGuard();
    guard.recordState('s_modal', { lane: 'desktop', windowHandle: 801, title: 'Main', action: 'open_main' });
    guard.recordDirtyEdit({ sessionId: 's_modal', lane: 'desktop', windowHandle: 801, elementId: 'ed_1', windowTitle: 'Main*' });

    // Trip L1 desktop loop on window 801 across two sessions
    for (const sid of ['s_modal', 's_modal_2']) {
      guard.recordDesktopAfter({ sessionId: sid, windowHandle: 801, action: 'click', targetKey: 'ok', businessFingerprint: dFp, hadEffect: false, skipDirtyLedger: true });
      guard.recordDesktopAfter({ sessionId: sid, windowHandle: 801, action: 'click', targetKey: 'ok', businessFingerprint: dFp, hadEffect: false, skipDirtyLedger: true });
      assert.equal(
        guard.preCheckDesktop({ sessionId: sid, windowHandle: 801, action: 'click', targetKey: 'ok', businessFingerprint: dFp }).code,
        DESKTOP_LOOP_BREAKER_CODE,
      );
    }

    // External modal closure affecting hwnd 801 across all sessions
    guard.onExternalChange({ hwnd: 801, allSessions: true });
    assert.equal(guard.preCheckDesktop({ sessionId: 's_modal', windowHandle: 801, action: 'click', targetKey: 'ok', businessFingerprint: dFp }).allowed, true);
    assert.equal(guard.preCheckDesktop({ sessionId: 's_modal_2', windowHandle: 801, action: 'click', targetKey: 'ok', businessFingerprint: dFp }).allowed, true);
    assert.ok(guard.getRecoverySummary('s_modal').currentStateId, 'onExternalChange must preserve stateGraph');
    assert.equal(guard.dirtyEditLedger.isDirty('s_modal', 801), true, 'onExternalChange must preserve dirtyEditLedger');

    // Explicit closed-window dirty cleanup works cleanly
    guard.dirtyEditLedger.clearWindow('s_modal', 801);
    assert.equal(guard.dirtyEditLedger.isDirty('s_modal', 801), false);
  }

  // Scenario C: Privacy-curtain lift resets single session or allSessions without wiping stateGraph/dirtyEditLedger
  {
    const guard = createCrossLaneLoopGuard();
    guard.recordState('s_c1', { lane: 'desktop', windowHandle: 901, title: 'Bank', action: 'open' });
    guard.recordDirtyEdit({ sessionId: 's_c1', lane: 'desktop', windowHandle: 901, elementId: 'f1', windowTitle: 'Notes*' });

    for (const sid of ['s_c1', 's_c2']) {
      guard.recordDesktopAfter({ sessionId: sid, windowHandle: 901, action: 'click', targetKey: 'pay', businessFingerprint: dFp, hadEffect: false, skipDirtyLedger: true });
      guard.recordDesktopAfter({ sessionId: sid, windowHandle: 901, action: 'click', targetKey: 'pay', businessFingerprint: dFp, hadEffect: false, skipDirtyLedger: true });
      assert.equal(guard.preCheckDesktop({ sessionId: sid, windowHandle: 901, action: 'click', targetKey: 'pay', businessFingerprint: dFp }).allowed, false);
    }

    guard.onHumanIntervention({ allSessions: true });
    assert.equal(guard.preCheckDesktop({ sessionId: 's_c1', windowHandle: 901, action: 'click', targetKey: 'pay', businessFingerprint: dFp }).allowed, true);
    assert.equal(guard.preCheckDesktop({ sessionId: 's_c2', windowHandle: 901, action: 'click', targetKey: 'pay', businessFingerprint: dFp }).allowed, true);
    assert.ok(guard.getRecoverySummary('s_c1').currentStateId, 'privacy-curtain lift must preserve stateGraph');
    assert.equal(guard.dirtyEditLedger.isDirty('s_c1', 901), true, 'privacy-curtain lift must preserve dirtyEditLedger');

    // Object-form resetWindow & resetTab helpers
    guard.recordDesktopAfter({ sessionId: 's_c1', windowHandle: 901, action: 'click', targetKey: 'x', businessFingerprint: dFp, hadEffect: false, skipDirtyLedger: true });
    assert.equal(guard.getWindowState(901, 's_c1').size, 1);
    guard.resetWindow({ windowHandle: 901, sessionId: 's_c1' });
    assert.equal(guard.getWindowState(901, 's_c1').size, 0);
    assert.equal(guard.getSessionState('s_c1').size, 1);
    guard.resetTab({ tabKey: 't1', sessionId: 's_c1' });
    assert.equal(guard.getSessionState('s_c1').size, 0);
  }

  // Scenario D: recordTransitionMismatch on browser & desktop, plus markCurrentDeadEnd control
  {
    const guard = createCrossLaneLoopGuard();
    const s0 = guard.recordState('s_tm', { lane: 'browser', historyEntryId: 1, url: 'https://app.test/home', action: 'open_home' });
    const s1 = guard.recordState('s_tm', { lane: 'browser', historyEntryId: 2, url: 'https://app.test/err', action: 'click_bad' });

    const peekMismatch = guard.recordTransitionMismatch({
      sessionId: 's_tm',
      lane: 'browser',
      action: 'click',
      targetKey: 't1:9',
      reason: 'url_change_mismatch',
      markCurrentDeadEnd: false,
    });
    assert.equal(peekMismatch.ok, false);
    assert.equal(peekMismatch.transitionMismatch, true);
    assert.equal(peekMismatch.code, TRANSITION_MISMATCH_CODE);
    assert.equal(peekMismatch.v7.outcome, 'unconfirmed');
    assert.equal(peekMismatch.recovery.retryable, false);
    assert.equal(peekMismatch.recovery.deadEndEdges.length, 0, 'markCurrentDeadEnd:false must not mark dead-end');

    const markedMismatch = guard.recordTransitionMismatch({
      sessionId: 's_tm',
      lane: 'browser',
      action: 'click',
      targetKey: 't1:9',
      reason: 'transition_mismatch',
    });
    assert.equal(markedMismatch.code, TRANSITION_MISMATCH_CODE);
    assert.equal(markedMismatch.recovery.backtrackCandidates[0].stateId, s0.stateId);
    assert.equal(markedMismatch.recovery.deadEndEdges[0].toStateId, s1.stateId);
    assert.ok(markedMismatch.recovery.escalationLadder);
    assert.equal(markedMismatch.v7.recovery.backtrackCandidates[0].stateId, s0.stateId);
  }
});

// ============================================================================
// 3. StateGraph: desktop_escape never overrides cross-lane or cross-window backtracks
// ============================================================================

test('StateGraph prevents desktop_escape from overriding cross-lane (browser <-> desktop) backtracks', () => {
  const graph = createStateGraph();

  // Case A: browser -> desktop (with inverseHint:'Escape' & modalDepth:1)
  // Backtracking from desktop to browser MUST use cdp_history, never desktop_escape.
  const b0 = graph.recordTransition('xl-d2b', {
    lane: 'browser',
    fingerprint: 'bfp_list',
    url: 'https://portal.test/list',
    title: 'List',
    action: 'open_list',
    // Intentionally omit historyEntryId and tabKey to test fallback safety too
  });
  graph.recordTransition('xl-d2b', {
    lane: 'desktop',
    fingerprint: 'dfp_popup',
    windowHandle: 4001,
    title: 'File Dialog',
    modalDepth: 1,
    action: 'click',
    inverseHint: 'Escape',
  });

  const planD2B = graph.planBacktrack('xl-d2b', { steps: 1 });
  assert.equal(planD2B.ok, true);
  assert.equal(planD2B.targetStateId, b0.stateId);
  assert.equal(planD2B.strategy, 'cdp_history', 'desktop -> browser backtrack must never be overridden by desktop_escape');
  assert.equal(planD2B.plannedSteps[0].strategy, 'cdp_history');
  assert.equal(graph.getRecoverySummary('xl-d2b').backtrackCandidates[0].strategy, 'cdp_history');

  // Case B: desktop -> browser (with inverseHint:'Escape' on browser node)
  // Backtracking from browser to desktop MUST use desktop_activate_window, never desktop_escape.
  const d0 = graph.recordTransition('xl-b2d', {
    lane: 'desktop',
    fingerprint: 'dfp_excel',
    windowHandle: 4100,
    title: 'Book1.xlsx - Excel',
    modalDepth: 0,
    action: 'focus_excel',
  });
  graph.recordTransition('xl-b2d', {
    lane: 'browser',
    fingerprint: 'bfp_crm',
    url: 'https://crm.test/orders',
    historyEntryId: 5,
    modalDepth: 1,
    action: 'open_crm',
    inverseHint: 'Escape',
  });

  const planB2D = graph.planBacktrack('xl-b2d', { steps: 1 });
  assert.equal(planB2D.ok, true);
  assert.equal(planB2D.targetStateId, d0.stateId);
  assert.equal(planB2D.strategy, 'desktop_activate_window', 'browser -> desktop backtrack must use desktop_activate_window');
  assert.equal(planB2D.inverseActions[0].windowHandle, 4100);
  assert.equal(planB2D.plannedSteps[0].strategy, 'desktop_activate_window');
  assert.equal(graph.getRecoverySummary('xl-b2d').backtrackCandidates[0].strategy, 'desktop_activate_window');
});

test('StateGraph prevents desktop_escape from overriding cross-window backtracks while preserving same-window modal Escape', () => {
  const graph = createStateGraph();

  // Case A: Single-step cross-window transition where server.mjs attaches inverseHint:'Escape'
  const w1 = graph.recordTransition('xw-single', {
    lane: 'desktop',
    fingerprint: 'dfp_w1',
    windowHandle: 5001,
    title: 'Word',
    modalDepth: 0,
    action: 'click',
    inverseHint: 'Escape',
  });
  graph.recordTransition('xw-single', {
    lane: 'desktop',
    fingerprint: 'dfp_w2',
    windowHandle: 5002,
    title: 'Notepad',
    modalDepth: 1,
    action: 'click',
    inverseHint: 'Escape',
  });

  const singleCross = graph.planBacktrack('xw-single', { steps: 1 });
  assert.equal(singleCross.ok, true);
  assert.equal(singleCross.targetStateId, w1.stateId);
  assert.equal(singleCross.strategy, 'desktop_activate_window', 'cross-window backtrack must use desktop_activate_window, not desktop_escape');
  assert.equal(singleCross.inverseActions[0].windowHandle, 5001);
  assert.equal(singleCross.plannedSteps[0].strategy, 'desktop_activate_window');

  // Case B: Multi-step: winA -> winB -> winB(modal)
  const m0 = graph.recordTransition('xw-multi', {
    lane: 'desktop',
    fingerprint: 'dfp_a',
    windowHandle: 6001,
    title: 'Window A',
    modalDepth: 0,
    action: 'open_a',
  });
  const m1 = graph.recordTransition('xw-multi', {
    lane: 'desktop',
    fingerprint: 'dfp_b',
    windowHandle: 6002,
    title: 'Window B',
    modalDepth: 0,
    action: 'activate_window',
    inverseHint: 'previous_window',
  });
  graph.recordTransition('xw-multi', {
    lane: 'desktop',
    fingerprint: 'dfp_b_modal',
    windowHandle: 6002,
    title: 'Window B Dialog',
    modalDepth: 1,
    action: 'click',
    inverseHint: 'Escape',
  });

  // 1 step back (same window 6002 modal -> base): desktop_escape MUST still apply!
  const step1SameWin = graph.planBacktrack('xw-multi', { steps: 1 });
  assert.equal(step1SameWin.ok, true);
  assert.equal(step1SameWin.targetStateId, m1.stateId);
  assert.equal(step1SameWin.strategy, 'desktop_escape', 'same-window modal unwind must still use desktop_escape');

  // 2 steps back (winB modal -> winA): cross-window -> top-level strategy must be desktop_activate_window,
  // while plannedSteps accurately keeps step 0 as desktop_escape and step 1 as desktop_activate_window.
  const step2CrossWin = graph.planBacktrack('xw-multi', { steps: 2 });
  assert.equal(step2CrossWin.ok, true);
  assert.equal(step2CrossWin.targetStateId, m0.stateId);
  assert.equal(step2CrossWin.strategy, 'desktop_activate_window');
  assert.equal(step2CrossWin.inverseActions[0].windowHandle, 6001);
  assert.equal(step2CrossWin.plannedSteps[0].strategy, 'desktop_escape');
  assert.equal(step2CrossWin.plannedSteps[1].strategy, 'desktop_activate_window');

  // Case C: Intermediate edge has Escape hint, followed by cross-window switch
  const c0 = graph.recordTransition('xw-mid-hint', {
    lane: 'desktop',
    fingerprint: 'dfp_c0',
    windowHandle: 7001,
    title: 'App 1',
    modalDepth: 0,
    action: 'open_1',
  });
  graph.recordTransition('xw-mid-hint', {
    lane: 'desktop',
    fingerprint: 'dfp_c1',
    windowHandle: 7001,
    title: 'App 1 Menu',
    modalDepth: 0,
    action: 'open_menu',
    inverseHint: 'Escape',
  });
  graph.recordTransition('xw-mid-hint', {
    lane: 'desktop',
    fingerprint: 'dfp_c2',
    windowHandle: 7002,
    title: 'App 2',
    modalDepth: 0,
    action: 'switch_2',
  });

  const crossMidPlan = graph.planBacktrack('xw-mid-hint', { steps: 2 });
  assert.equal(crossMidPlan.ok, true);
  assert.equal(crossMidPlan.targetStateId, c0.stateId);
  assert.equal(crossMidPlan.strategy, 'desktop_activate_window', 'intermediate Escape hint must not override cross-window backtrack');

  // Case D: Cross-window round-trip A -> B -> A(Escape) should not classify 2-step backtrack as desktop_escape
  graph.recordTransition('xw-roundtrip', {
    lane: 'desktop',
    fingerprint: 'dfp_rt0',
    windowHandle: 8001,
    title: 'Win A',
    modalDepth: 0,
    action: 'init',
  });
  graph.recordTransition('xw-roundtrip', {
    lane: 'desktop',
    fingerprint: 'dfp_rt1',
    windowHandle: 8002,
    title: 'Win B',
    modalDepth: 0,
    action: 'switch_b',
  });
  graph.recordTransition('xw-roundtrip', {
    lane: 'desktop',
    fingerprint: 'dfp_rt2',
    windowHandle: 8001,
    title: 'Win A Again',
    modalDepth: 0,
    action: 'click',
    inverseHint: 'Escape',
  });
  const rtPlan = graph.planBacktrack('xw-roundtrip', { steps: 2 });
  assert.equal(rtPlan.ok, true);
  assert.notEqual(rtPlan.strategy, 'desktop_escape', 'multi-step backtrack crossing another window must not use desktop_escape');
  assert.equal(rtPlan.plannedSteps[0].strategy, 'desktop_activate_window');
  assert.equal(rtPlan.plannedSteps[1].strategy, 'desktop_activate_window');
});

// ============================================================================
// 4. StateGraph.recordTransition invokes classifyIrreversibleAction
// ============================================================================

test('StateGraph.recordTransition invokes classifyIrreversibleAction and flags all irreversible classes', () => {
  const cases = [
    {
      name: 'action close_window',
      entry: { lane: 'desktop', windowHandle: 1001, action: 'close_window', fingerprint: 'cw1' },
      expectedReason: 'action_close_window',
    },
    {
      name: 'action launch_app',
      entry: { lane: 'desktop', windowHandle: 1002, action: 'launch_app', fingerprint: 'la1' },
      expectedReason: 'action_launch_app',
    },
    {
      name: 'action file_upload',
      entry: { lane: 'browser', url: 'https://app.test/up', action: 'file_upload', fingerprint: 'fu1' },
      expectedReason: 'action_file_upload',
    },
    {
      name: 'action submit',
      entry: { lane: 'browser', url: 'https://app.test/sub', action: 'submit', fingerprint: 'sub1' },
      expectedReason: 'action_submit',
    },
    {
      name: 'inputType submit',
      entry: { lane: 'browser', url: 'https://app.test/f', action: 'click', inputType: 'submit', fingerprint: 'it1' },
      expectedReason: 'submit_control',
    },
    {
      name: 'controlType submit',
      entry: { lane: 'desktop', windowHandle: 1003, action: 'invoke', controlType: 'submit', fingerprint: 'ct1' },
      expectedReason: 'submit_control',
    },
    {
      name: 'keypress Shift+Delete',
      entry: { lane: 'desktop', windowHandle: 1004, action: 'keypress', keys: 'Shift+Delete', fingerprint: 'sd1' },
      expectedReason: 'keypress_shift_delete',
    },
    {
      name: 'keypress Ctrl+Enter array',
      entry: { lane: 'browser', url: 'https://mail.test/compose', action: 'keypress', keys: ['Ctrl', 'Enter'], fingerprint: 'ce1' },
      expectedReason: 'keypress_ctrl_enter',
    },
    {
      name: 'elementName CJK irreversible label',
      entry: { lane: 'browser', url: 'https://shop.test/pay', action: 'click', elementName: '提交订单', fingerprint: 'el_zh' },
      expectedReason: 'irreversible_label_match',
    },
    {
      name: 'target object English irreversible label',
      entry: { lane: 'browser', url: 'https://shop.test/pay', action: 'click', target: { text: 'Confirm Payment' }, fingerprint: 'tgt_en' },
      expectedReason: 'irreversible_label_match',
    },
    {
      name: 'formSubmit true overrides explicit irreversible:false',
      entry: { lane: 'browser', url: 'https://shop.test/form', action: 'click', formSubmit: true, irreversible: false, fingerprint: 'fs1' },
      expectedReason: 'form_submit',
    },
  ];

  for (const tc of cases) {
    const graph = createStateGraph();
    const sid = `irrev_${tc.name}`;
    const base = graph.recordTransition(sid, {
      lane: tc.entry.lane,
      windowHandle: tc.entry.windowHandle,
      url: tc.entry.url ?? 'https://app.test/start',
      fingerprint: 'base_fp',
      action: 'open',
    });
    assert.equal(base.irreversible, false);

    // Direct sanity check that classifyIrreversibleAction agrees
    const direct = classifyIrreversibleAction(tc.entry);
    assert.equal(direct.irreversible, true, `${tc.name}: classifyIrreversibleAction must return true`);
    assert.equal(direct.reason, tc.expectedReason);

    // recordTransition must invoke classifyIrreversibleAction and flag node as irreversible
    const flagged = graph.recordTransition(sid, tc.entry);
    assert.equal(flagged.irreversible, true, `${tc.name}: recordTransition must flag irreversible=true`);
    assert.equal(flagged.irreversibleReason, tc.expectedReason, `${tc.name}: unexpected irreversibleReason`);

    // Backtracking across this node MUST fail with BACKTRACK_IRREVERSIBLE_BARRIER
    const plan = graph.planBacktrack(sid, { steps: 1 });
    assert.equal(plan.ok, false, `${tc.name}: planBacktrack must refuse crossing irreversible transition`);
    assert.equal(plan.code, BACKTRACK_IRREVERSIBLE_BARRIER);
    assert.equal(plan.barrierStateId, flagged.stateId);
    assert.equal(plan.barrierNode.irreversible, true);
    assert.equal(plan.barrierNode.irreversibleReason, tc.expectedReason);
    assert.deepEqual(graph.getRecoverySummary(sid).backtrackCandidates, []);
  }

  // Reversible transitions remain reversible (including explicit irreversible:false override on non-formSubmit)
  {
    const graph = createStateGraph();
    const s0 = graph.recordTransition('rev-sess', {
      lane: 'browser',
      url: 'https://app.test/1',
      fingerprint: 'r0',
      action: 'open',
    });
    const s1 = graph.recordTransition('rev-sess', {
      lane: 'browser',
      url: 'https://app.test/2',
      fingerprint: 'r1',
      action: 'click',
      elementName: 'Next Page',
    });
    assert.equal(s1.irreversible, false);
    assert.equal(s1.irreversibleReason, undefined);

    const s2 = graph.recordTransition('rev-sess', {
      lane: 'browser',
      url: 'https://app.test/3',
      fingerprint: 'r2',
      action: 'click',
      actionLabel: 'Save Preview',
      irreversible: false,
    });
    assert.equal(s2.irreversible, false, 'explicit irreversible:false (without formSubmit) must stay reversible');

    const back = graph.planBacktrack('rev-sess', { toStateId: s0.stateId });
    assert.equal(back.ok, true);
    assert.equal(back.stepsToReverse, 2);
  }

  // CrossLaneLoopGuard.recordState forwards classifier metadata to StateGraph.recordTransition
  {
    const guard = createCrossLaneLoopGuard();
    guard.recordState('guard-irrev', {
      lane: 'desktop',
      windowHandle: 2020,
      title: 'Explorer',
      action: 'open_folder',
    });
    const delNode = guard.recordState('guard-irrev', {
      lane: 'desktop',
      windowHandle: 2020,
      title: 'Explorer',
      action: 'keypress',
      keys: 'Shift+Delete',
    });
    assert.equal(delNode.irreversible, true);
    assert.equal(delNode.irreversibleReason, 'keypress_shift_delete');
    const blocked = guard.planBacktrack('guard-irrev', { steps: 1 });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, BACKTRACK_IRREVERSIBLE_BARRIER);
  }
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
  console.log(`ALL ${passed}/${tests.length} v7-iter1-state-guard tests passed.`);
}
