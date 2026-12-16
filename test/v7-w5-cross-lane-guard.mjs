// Unit tests for W5-02 Cross-Lane Unified v7 & Loop Guard Core:
// - mcp/browser-errors.mjs desktop backend & pre-dispatch rejection parity
// - mcp/cross-lane-guard.mjs buildDesktopV7, computeDesktopBusinessFingerprint,
//   hasDesktopVisibleEffect, CrossLaneLoopGuard (L1 single-window + L2 cross-lane A<->B)
import assert from 'node:assert/strict';

import {
  BrowserActionError,
  DESKTOP_V7_BACKENDS,
  VALID_V7_BACKENDS,
  buildMetaV7,
  isPreDispatchErrorCode,
  isValidV7Backend,
  serializeErrorWithV7,
  shouldBlockBatchNextWrite,
} from '../mcp/browser-errors.mjs';

import {
  CROSS_LANE_GUARD_DEFAULTS,
  CROSS_LANE_LOOP_BREAKER_CODE,
  CROSS_LANE_SUGGESTED_ACTION,
  CrossLaneLoopGuard,
  DESKTOP_LOOP_BREAKER_CODE,
  buildDesktopV7,
  computeBrowserBusinessFingerprint,
  computeDesktopBusinessFingerprint,
  createCrossLaneLoopGuard,
  hasDesktopVisibleEffect,
} from '../mcp/cross-lane-guard.mjs';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// ============================================================================
// 1. browser-errors.mjs desktop extension & backward compatibility
// ============================================================================

test('buildMetaV7 supports desktop backends while preserving default cdp fallback', () => {
  assert.deepEqual(DESKTOP_V7_BACKENDS, ['uia', 'uia_background', 'desktop_vm']);
  for (const b of ['cdp', 'extension_020', 'extension_012', 'bidi', 'uia', 'uia_background', 'desktop_vm']) {
    assert.equal(isValidV7Backend(b), true);
    assert.ok(VALID_V7_BACKENDS.includes(b));
    const v7 = buildMetaV7({ backend: b, dispatch: 'sent', outcome: 'confirmed' });
    assert.equal(v7.v, 1);
    assert.equal(v7.backend, b);
  }

  // Backward compatibility: omitted or invalid backend MUST still fall back to 'cdp'
  assert.equal(buildMetaV7().backend, 'cdp');
  assert.equal(buildMetaV7({ backend: 'unknown_backend' }).backend, 'cdp');
  assert.equal(isValidV7Backend('unknown_backend'), false);
});

test('all desktop & cross-lane pre-dispatch error codes map strictly to not_sent/rejected', () => {
  const desktopPreDispatchCodes = [
    'ELEVATED_TARGET_DENIED',
    'WCU_ELEVATED_WINDOW_UIPI',
    'WCU_SECURE_DESKTOP_BLOCKED',
    'WCU_TARGET_MODAL_BLOCKED',
    'WCU_WINDOW_ON_OTHER_VIRTUAL_DESKTOP',
    'POINT_COVERED',
    'ELEMENT_OFFSCREEN',
    'ELEMENT_DISABLED',
    'DESKTOP_PASSWORD_FIELD_BLOCKED',
    'CROSS_LANE_LOOP_CIRCUIT_BREAKER',
    'DESKTOP_LOOP_CIRCUIT_BREAKER',
    'BROWSER_OS_DIALOG_OPEN',
    'WCU_ARTIFACT_EXECUTABLE_FORBIDDEN',
    'WCU_ARTIFACT_TOCTOU_CHANGED',
  ];

  for (const code of desktopPreDispatchCodes) {
    assert.equal(isPreDispatchErrorCode(code), true, `${code} must be recognized as pre-dispatch`);

    const err = new BrowserActionError(code, `blocked by ${code}`, { backend: 'uia' });
    assert.equal(err.v7.backend, 'uia');
    assert.equal(err.v7.dispatch, 'not_sent', `${code} BrowserActionError dispatch must be not_sent`);
    assert.equal(err.v7.outcome, 'rejected', `${code} BrowserActionError outcome must be rejected`);

    const serialized = serializeErrorWithV7(new Error(`${code}: refused before dispatch`), { backend: 'uia' });
    assert.equal(serialized.ok, false);
    assert.equal(serialized.channel, 'desktop');
    assert.equal(serialized.code, code);
    assert.equal(serialized.verification, 'blocked');
    assert.equal(serialized.v7.backend, 'uia');
    assert.equal(serialized.v7.dispatch, 'not_sent');
    assert.equal(serialized.v7.outcome, 'rejected');
  }
});

test('shouldBlockBatchNextWrite enforces fail-closed terminal barrier for desktop backends', () => {
  for (const backend of ['uia', 'uia_background', 'desktop_vm']) {
    // Only sent + confirmed is allowed to proceed when requiresTerminal === true
    assert.equal(
      shouldBlockBatchNextWrite({ v: 1, backend, dispatch: 'sent', outcome: 'confirmed' }, true),
      false,
      `${backend} sent+confirmed must proceed`,
    );

    // Every non-terminal or not_sent state MUST block
    assert.equal(shouldBlockBatchNextWrite({ v: 1, backend, dispatch: 'sent', outcome: 'unconfirmed' }, true), true);
    assert.equal(shouldBlockBatchNextWrite({ v: 1, backend, dispatch: 'sent', outcome: 'pending' }, true), true);
    assert.equal(shouldBlockBatchNextWrite({ v: 1, backend, dispatch: 'not_sent', outcome: 'rejected' }, true), true);
    assert.equal(shouldBlockBatchNextWrite({ v: 1, backend, dispatch: 'not_sent', outcome: 'confirmed' }, true), true);
    assert.equal(shouldBlockBatchNextWrite({ v: 1, backend, dispatch: 'unknown', outcome: 'unconfirmed' }, true), true);

    // Legacy non-terminal mode does not block
    assert.equal(shouldBlockBatchNextWrite({ v: 1, backend, dispatch: 'sent', outcome: 'unconfirmed' }, false), false);
  }

  // Missing v7 or invalid backend MUST fail-closed
  assert.equal(shouldBlockBatchNextWrite(undefined, true), true);
  assert.equal(shouldBlockBatchNextWrite(null, true), true);
  assert.equal(shouldBlockBatchNextWrite({}, true), true);
  assert.equal(shouldBlockBatchNextWrite({ backend: 'bogus', dispatch: 'sent', outcome: 'confirmed' }, true), true);
});

// ============================================================================
// 2. buildDesktopV7 deterministic schema & safety invariants
// ============================================================================

test('buildDesktopV7 enforces strict four-state contract and retryable=false on sent unsettled writes', () => {
  // 1. Read-only observations -> not_sent / confirmed
  for (const readAction of ['snapshot', 'list_windows', 'accessibility_tree', 'find', 'element_info', 'ocr', 'screenshot', 'wait_for']) {
    const v7 = buildDesktopV7({ backend: 'uia_background', action: readAction });
    assert.equal(v7.v, 1);
    assert.equal(v7.backend, 'uia_background');
    assert.equal(v7.dispatch, 'not_sent');
    assert.equal(v7.outcome, 'confirmed');
    assert.equal(v7.diagnostics, undefined);
  }

  // 2. Write with explicit observed state/value change -> sent / confirmed
  const writeConfirmed = buildDesktopV7({
    backend: 'uia',
    action: 'set_value',
    verification: 'observed',
    changed: true,
    visualEvidence: { method: 'uia_readback', matched: true },
    security: { passwordFieldChecked: true },
  });
  assert.equal(writeConfirmed.v, 1);
  assert.equal(writeConfirmed.backend, 'uia');
  assert.equal(writeConfirmed.dispatch, 'sent');
  assert.equal(writeConfirmed.outcome, 'confirmed');
  assert.deepEqual(writeConfirmed.visualEvidence, { method: 'uia_readback', matched: true });
  assert.deepEqual(writeConfirmed.security, { passwordFieldChecked: true });
  assert.equal(shouldBlockBatchNextWrite(writeConfirmed, true), false);

  const writeChangedOnly = buildDesktopV7({
    backend: 'desktop_vm',
    action: 'click',
    changed: true,
  });
  assert.equal(writeChangedOnly.backend, 'desktop_vm');
  assert.equal(writeChangedOnly.dispatch, 'sent');
  assert.equal(writeChangedOnly.outcome, 'confirmed');

  // 3. Sent write WITHOUT observed change -> ALWAYS sent / unconfirmed / retryable: false
  const sentOnly = buildDesktopV7({
    action: 'click',
    verification: 'sent',
    recovery: { retryable: true, suggestedAction: 'retry_click' },
  });
  assert.equal(sentOnly.backend, 'uia');
  assert.equal(sentOnly.dispatch, 'sent');
  assert.equal(sentOnly.outcome, 'unconfirmed');
  assert.equal(sentOnly.recovery.retryable, false, 'sent+unconfirmed MUST override retryable to false');
  assert.equal(sentOnly.recovery.suggestedAction, 'read_only_recheck');
  assert.equal(shouldBlockBatchNextWrite(sentOnly, true), true);

  // Explicit noVisibleEffect or changed:false overrides even verification:'observed' (fail-closed)
  const contradicted = buildDesktopV7({
    action: 'click',
    verification: 'observed',
    changed: true,
    noVisibleEffect: true,
  });
  assert.equal(contradicted.dispatch, 'sent');
  assert.equal(contradicted.outcome, 'unconfirmed');
  assert.equal(contradicted.noVisibleEffect, true);
  assert.equal(contradicted.recovery.retryable, false);

  const changedFalse = buildDesktopV7({
    action: 'set_value',
    verification: 'observed',
    changed: false,
  });
  assert.equal(changedFalse.dispatch, 'sent');
  assert.equal(changedFalse.outcome, 'unconfirmed');
  assert.equal(changedFalse.recovery.retryable, false);

  // Post-dispatch error (non-pre-dispatch code) -> sent / unconfirmed / retryable: false
  const pasteUnconfirmed = buildDesktopV7({
    action: 'type_text',
    errorCode: 'COMPUTER_USE_PASTE_UNCONFIRMED',
    recovery: { retryable: true, suggestedAction: 'paste_again' },
  });
  assert.equal(pasteUnconfirmed.dispatch, 'sent');
  assert.equal(pasteUnconfirmed.outcome, 'unconfirmed');
  assert.equal(pasteUnconfirmed.reason, 'computer_use_paste_unconfirmed');
  assert.equal(pasteUnconfirmed.recovery.retryable, false);
  assert.equal(pasteUnconfirmed.recovery.suggestedAction, 'read_only_recheck');

  // 4. Pending write -> sent / pending / retryable: false
  const pendingWrite = buildDesktopV7({
    action: 'click',
    pending: true,
    recovery: { retryable: true, suggestedAction: 'reclick' },
  });
  assert.equal(pendingWrite.dispatch, 'sent');
  assert.equal(pendingWrite.outcome, 'pending');
  assert.equal(pendingWrite.recovery.retryable, false);
  assert.equal(pendingWrite.recovery.suggestedAction, 'read_only_recheck');
  assert.equal(shouldBlockBatchNextWrite(pendingWrite, true), true);

  // 5. Pre-dispatch rejection -> not_sent / rejected
  const uipiBlocked = buildDesktopV7({
    action: 'click',
    errorCode: 'WCU_ELEVATED_WINDOW_UIPI',
  });
  assert.equal(uipiBlocked.dispatch, 'not_sent');
  assert.equal(uipiBlocked.outcome, 'rejected');
  assert.equal(uipiBlocked.reason, 'wcu_elevated_window_uipi');
  assert.equal(uipiBlocked.recovery.retryable, false);
  assert.equal(uipiBlocked.recovery.suggestedAction, 'human_handoff_required');
  assert.equal(shouldBlockBatchNextWrite(uipiBlocked, true), true);

  const pwdBlocked = buildDesktopV7({
    action: 'type_text',
    errorCode: 'DESKTOP_PASSWORD_FIELD_BLOCKED',
  });
  assert.equal(pwdBlocked.dispatch, 'not_sent');
  assert.equal(pwdBlocked.outcome, 'rejected');
  assert.equal(pwdBlocked.recovery.retryable, false);

  // Invalid backend falls back to 'uia' for desktop builder
  const fallbackDesktop = buildDesktopV7({ backend: 'cdp', action: 'snapshot' });
  assert.equal(fallbackDesktop.backend, 'uia');
});

// ============================================================================
// 3. computeDesktopBusinessFingerprint & focus-jitter stripping
// ============================================================================

test('computeDesktopBusinessFingerprint strips pure focus jitter while tracking real business state changes', () => {
  const base = {
    windowHandle: 0x1a2b,
    title: '  Q4_Report.xlsx  -  Excel ',
    processName: 'EXCEL.EXE',
    modalHandle: null,
    focusedId: 'cell_A1',
    scrollPct: 25,
    valueDigest: 'row1:1200',
    visualDigest: 'vis_abc',
  };

  const fpBase = computeDesktopBusinessFingerprint(base);
  assert.match(fpBase, /^dfp_[0-9a-z]{11}$/);

  // Pure focus jitter, hex/dec HWND equivalence, casing/whitespace normalization -> IDENTICAL fingerprint
  const fpJittered = computeDesktopBusinessFingerprint({
    ...base,
    windowHandle: '6699',
    title: 'Q4_Report.xlsx - Excel',
    processName: 'excel',
    focusedId: 'ribbon_home_btn_99',
    scrollPct: 25.0,
  });
  assert.equal(fpJittered, fpBase, 'pure focusedId jitter and harmless formatting must NOT alter business fingerprint');

  // Every meaningful business state dimension MUST change the fingerprint
  const mutations = [
    ['windowHandle', { ...base, windowHandle: 0x1a2c }],
    ['title', { ...base, title: 'Q4_Report.xlsx* - Excel' }],
    ['processName', { ...base, processName: 'wps.exe' }],
    ['modalHandle', { ...base, modalHandle: 0x3c4d }],
    ['scrollPct', { ...base, scrollPct: 40 }],
    ['valueDigest', { ...base, valueDigest: 'row2:3400' }],
    ['visualDigest', { ...base, visualDigest: 'vis_def' }],
  ];
  for (const [field, state] of mutations) {
    assert.notEqual(
      computeDesktopBusinessFingerprint(state),
      fpBase,
      `changing ${field} MUST produce a different desktop business fingerprint`,
    );
  }

  // Empty call is deterministic and safe
  assert.match(computeDesktopBusinessFingerprint(), /^dfp_[0-9a-z]{11}$/);
});

// ============================================================================
// 4. L1 Desktop Single-Window Loop Guard (repeat, scroll-bottom, ping-pong)
// ============================================================================

test('CrossLaneLoopGuard L1 warns on 2nd ineffective desktop repeat and hard-breaks on 3rd attempt', () => {
  assert.deepEqual(CROSS_LANE_GUARD_DEFAULTS, {
    desktopRingSize: 8,
    crossRingSize: 12,
    warnThreshold: 2,
    breakThreshold: 3,
    pingPongCycles: 2,
  });
  assert.equal(DESKTOP_LOOP_BREAKER_CODE, 'DESKTOP_LOOP_CIRCUIT_BREAKER');
  assert.equal(CROSS_LANE_LOOP_BREAKER_CODE, 'CROSS_LANE_LOOP_CIRCUIT_BREAKER');

  const guard = createCrossLaneLoopGuard();
  assert.ok(guard instanceof CrossLaneLoopGuard);

  const winState1 = {
    windowHandle: 1001,
    title: 'ERP Client',
    processName: 'erp.exe',
    focusedId: 'btn_submit',
    valueDigest: 'v1',
    visualDigest: 'img1',
  };
  // Jittered focus state with identical business fingerprint
  const winState1Jitter = { ...winState1, focusedId: 'root_panel' };

  // Attempt 1: allowed, no warning yet
  assert.deepEqual(
    guard.preCheck({ sessionId: 's1', lane: 'desktop', windowHandle: 1001, action: 'click', targetKey: 'btn_submit', desktopState: winState1 }),
    { allowed: true },
  );
  const r1 = guard.recordAfter({
    sessionId: 's1',
    lane: 'desktop',
    windowHandle: 1001,
    action: 'click',
    targetKey: 'btn_submit',
    beforeState: winState1,
    afterState: winState1Jitter,
  });
  assert.equal(r1.noVisibleEffect, true);
  assert.equal(r1.loopDetected, false);
  assert.equal(r1.warn, false);
  assert.equal(r1.repeatCount, 1);
  assert.equal(r1.recovery, null);

  // Attempt 2: allowed, triggers warning (warnThreshold = 2)
  assert.deepEqual(
    guard.preCheck({ sessionId: 's1', lane: 'desktop', windowHandle: 1001, action: 'click', targetKey: 'btn_submit', desktopState: winState1Jitter }),
    { allowed: true },
  );
  const r2 = guard.recordAfter({
    sessionId: 's1',
    lane: 'desktop',
    windowHandle: 1001,
    action: 'click',
    targetKey: 'btn_submit',
    beforeState: winState1Jitter,
    afterState: winState1,
    noVisibleEffect: true,
  });
  assert.equal(r2.noVisibleEffect, true);
  assert.equal(r2.loopDetected, true);
  assert.equal(r2.warn, true);
  assert.equal(r2.repeatCount, 2);
  assert.equal(r2.pattern, 'repeat');
  assert.equal(r2.level, 'L1');
  assert.equal(r2.recovery.retryable, false);
  assert.equal(r2.recovery.suggestedAction, CROSS_LANE_SUGGESTED_ACTION);

  // Attempt 3: hard circuit breaker BEFORE dispatch!
  const blocked = guard.preCheck({
    sessionId: 's1',
    lane: 'desktop',
    windowHandle: 1001,
    action: 'click',
    targetKey: 'btn_submit',
    desktopState: winState1,
  });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.level, 'L1');
  assert.equal(blocked.code, DESKTOP_LOOP_BREAKER_CODE);
  assert.equal(blocked.dispatch, 'not_sent');
  assert.equal(blocked.outcome, 'rejected');
  assert.equal(blocked.repeatCount, 3);
  assert.equal(blocked.pattern, 'repeat');
  assert.equal(blocked.suggestedAction, CROSS_LANE_SUGGESTED_ACTION);
  assert.equal(blocked.v7.backend, 'uia');
  assert.equal(blocked.v7.dispatch, 'not_sent');
  assert.equal(blocked.v7.outcome, 'rejected');
  assert.equal(shouldBlockBatchNextWrite(blocked.v7, true), true);

  // Different target or different window remains allowed for recovery
  assert.equal(
    guard.preCheck({ sessionId: 's1', lane: 'desktop', windowHandle: 1001, action: 'click', targetKey: 'btn_cancel', desktopState: winState1 }).allowed,
    true,
  );
  assert.equal(
    guard.preCheck({ sessionId: 's1', lane: 'desktop', windowHandle: 2002, action: 'click', targetKey: 'btn_submit', desktopState: { ...winState1, windowHandle: 2002 } }).allowed,
    true,
  );

  // Real business state change (valueDigest mutated) automatically clears stale loop state
  const winStateChanged = { ...winState1, valueDigest: 'v2' };
  assert.equal(
    guard.preCheck({ sessionId: 's1', lane: 'desktop', windowHandle: 1001, action: 'click', targetKey: 'btn_submit', desktopState: winStateChanged }).allowed,
    true,
  );
  assert.equal(guard.getWindowState(1001, 's1').size, 0);
});

test('CrossLaneLoopGuard L1 catches bottomed-out scroll (pctAfter === pctBefore) while allowing productive scrolling', () => {
  const guard = createCrossLaneLoopGuard();

  // Productive scrolls (20 -> 55 -> 100) keep resetting the loop counter
  assert.equal(hasDesktopVisibleEffect({ action: 'scroll', pctBefore: 20, pctAfter: 55 }), true);
  assert.equal(hasDesktopVisibleEffect({ action: 'scroll', pctBefore: 100, pctAfter: 100 }), false);

  for (const [pctBefore, pctAfter] of [[0, 35], [35, 70], [70, 100]]) {
    assert.equal(
      guard.preCheckDesktop({ sessionId: 'scr', windowHandle: 500, action: 'scroll', targetKey: 'list_main', scrollPct: pctBefore }).allowed,
      true,
    );
    const res = guard.recordDesktopAfter({
      sessionId: 'scr',
      windowHandle: 500,
      action: 'scroll',
      targetKey: 'list_main',
      pctBefore,
      pctAfter,
    });
    assert.equal(res.noVisibleEffect, false);
    assert.equal(res.loopDetected, false);
  }

  // Now stuck at bottom (100 -> 100): 1st ok, 2nd warns, 3rd hard-breaks
  assert.equal(guard.preCheckDesktop({ sessionId: 'scr', windowHandle: 500, action: 'scroll', targetKey: 'list_main', scrollPct: 100 }).allowed, true);
  const s1 = guard.recordDesktopAfter({ sessionId: 'scr', windowHandle: 500, action: 'scroll', targetKey: 'list_main', pctBefore: 100, pctAfter: 100 });
  assert.equal(s1.noVisibleEffect, true);
  assert.equal(s1.loopDetected, false);

  assert.equal(guard.preCheckDesktop({ sessionId: 'scr', windowHandle: 500, action: 'scroll', targetKey: 'list_main', scrollPct: 100 }).allowed, true);
  const s2 = guard.recordDesktopAfter({ sessionId: 'scr', windowHandle: 500, action: 'scroll', targetKey: 'list_main', pctBefore: 100, pctAfter: 100 });
  assert.equal(s2.noVisibleEffect, true);
  assert.equal(s2.loopDetected, true);
  assert.equal(s2.warn, true);
  assert.equal(s2.repeatCount, 2);

  const s3Blocked = guard.preCheckDesktop({ sessionId: 'scr', windowHandle: 500, action: 'scroll', targetKey: 'list_main', scrollPct: 100 });
  assert.equal(s3Blocked.allowed, false);
  assert.equal(s3Blocked.code, DESKTOP_LOOP_BREAKER_CODE);
  assert.equal(s3Blocked.dispatch, 'not_sent');
  assert.equal(s3Blocked.outcome, 'rejected');
  assert.equal(s3Blocked.pattern, 'repeat');
});

test('CrossLaneLoopGuard L1 detects single-window A<->B ping-pong after 2 cycles', () => {
  const guard = createCrossLaneLoopGuard();
  const fp = computeDesktopBusinessFingerprint({ windowHandle: 777, title: 'Settings', processName: 'app.exe', valueDigest: 'tab0' });

  const seq = [
    ['click', 'tab_A'],
    ['click', 'tab_B'],
    ['click', 'tab_A'],
    ['click', 'tab_B'],
  ];
  for (let i = 0; i < seq.length; i++) {
    const [action, targetKey] = seq[i];
    assert.equal(guard.preCheckDesktop({ sessionId: 'pp1', windowHandle: 777, action, targetKey, businessFingerprint: fp }).allowed, true);
    const res = guard.recordDesktopAfter({
      sessionId: 'pp1',
      windowHandle: 777,
      action,
      targetKey,
      businessFingerprint: fp,
      noVisibleEffect: true,
    });
    if (i < 3) {
      assert.equal(res.loopDetected, false);
    } else {
      assert.equal(res.loopDetected, true);
      assert.equal(res.level, 'L1');
      assert.equal(res.pattern, 'ping_pong');
      assert.equal(res.pingPongCycles, 2);
      assert.equal(res.repeatCount, 4);
    }
  }

  // 5th step in A<->B ping-pong MUST hard-break pre-dispatch
  const breakA = guard.preCheckDesktop({ sessionId: 'pp1', windowHandle: 777, action: 'click', targetKey: 'tab_A', businessFingerprint: fp });
  assert.equal(breakA.allowed, false);
  assert.equal(breakA.level, 'L1');
  assert.equal(breakA.code, DESKTOP_LOOP_BREAKER_CODE);
  assert.equal(breakA.dispatch, 'not_sent');
  assert.equal(breakA.outcome, 'rejected');
  assert.equal(breakA.pattern, 'ping_pong');
  assert.equal(breakA.pingPongCycles, 2);

  // Switching to a 3rd target C breaks out of ping-pong and is allowed
  assert.equal(guard.preCheckDesktop({ sessionId: 'pp1', windowHandle: 777, action: 'click', targetKey: 'tab_C', businessFingerprint: fp }).allowed, true);
});

// ============================================================================
// 5. L2 Session Cross-Lane A<->B Ping-Pong Circuit Breaker & Anti-False-Positive
// ============================================================================

test('CrossLaneLoopGuard L2 hard-breaks Desktop_A -> Browser_B -> Desktop_A -> Browser_B on 5th step', () => {
  const guard = createCrossLaneLoopGuard();

  const desktopBase = {
    windowHandle: 9001,
    title: 'Report.xlsx - Excel',
    processName: 'EXCEL.EXE',
    valueDigest: 'cell_A1=100',
    visualDigest: 'xl_v1',
  };
  const browserBase = {
    url: 'https://portal.example.test/upload',
    docVersion: 4,
    outlineHash: '000000abcde',
  };
  assert.match(computeBrowserBusinessFingerprint(browserBase), /^bfp_[0-9a-z]{11}$/);

  const steps = [
    { lane: 'desktop', windowHandle: 9001, action: 'click', targetKey: 'btn_export', desktopState: { ...desktopBase, focusedId: 'focus_1' } },
    { lane: 'browser', tabKey: 't1', action: 'click', targetKey: 'btn_upload', browserState: browserBase },
    { lane: 'desktop', windowHandle: 9001, action: 'click', targetKey: 'btn_export', desktopState: { ...desktopBase, focusedId: 'focus_2' } },
    { lane: 'browser', tabKey: 't1', action: 'click', targetKey: 'btn_upload', browserState: browserBase },
  ];

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const pre = guard.preCheck({ sessionId: 'sess_cross', ...step });
    assert.equal(pre.allowed, true, `step ${i + 1} should be allowed`);
    const after = guard.recordAfter({
      sessionId: 'sess_cross',
      ...step,
      beforeState: step.lane === 'desktop' ? step.desktopState : step.browserState,
      afterState: step.lane === 'desktop' ? { ...desktopBase, focusedId: `after_${i}` } : browserBase,
    });
    assert.equal(after.noVisibleEffect, true);
    if (i === 3) {
      assert.equal(after.loopDetected, true);
      assert.equal(after.level, 'L2');
      assert.equal(after.pattern, 'cross_lane_ping_pong');
      assert.equal(after.pingPongCycles, 2);
      assert.equal(after.repeatCount, 4);
      assert.equal(after.code, CROSS_LANE_LOOP_BREAKER_CODE);
    }
  }

  // Step 5 (Desktop_A again) MUST hard-break as CROSS_LANE_LOOP_CIRCUIT_BREAKER before dispatch
  const step5Desktop = guard.preCheck({
    sessionId: 'sess_cross',
    lane: 'desktop',
    windowHandle: 9001,
    action: 'click',
    targetKey: 'btn_export',
    desktopState: { ...desktopBase, focusedId: 'focus_jitter_99' },
  });
  assert.equal(step5Desktop.allowed, false);
  assert.equal(step5Desktop.level, 'L2');
  assert.equal(step5Desktop.code, CROSS_LANE_LOOP_BREAKER_CODE);
  assert.equal(step5Desktop.dispatch, 'not_sent');
  assert.equal(step5Desktop.outcome, 'rejected');
  assert.equal(step5Desktop.pattern, 'cross_lane_ping_pong');
  assert.equal(step5Desktop.pingPongCycles, 2);
  assert.equal(step5Desktop.repeatCount, 4);
  assert.equal(step5Desktop.suggestedAction, CROSS_LANE_SUGGESTED_ACTION);
  assert.equal(step5Desktop.v7.dispatch, 'not_sent');
  assert.equal(step5Desktop.v7.outcome, 'rejected');
  assert.equal(step5Desktop.v7.backend, 'uia');
  assert.equal(step5Desktop.v7.recovery.pattern, 'cross_lane_ping_pong');

  // Step 5 trying Browser_B again is also hard-broken
  const step5Browser = guard.preCheck({
    sessionId: 'sess_cross',
    lane: 'browser',
    tabKey: 't1',
    action: 'click',
    targetKey: 'btn_upload',
    browserState: browserBase,
  });
  assert.equal(step5Browser.allowed, false);
  assert.equal(step5Browser.code, CROSS_LANE_LOOP_BREAKER_CODE);
  assert.equal(step5Browser.dispatch, 'not_sent');
  assert.equal(step5Browser.outcome, 'rejected');
  assert.equal(step5Browser.pattern, 'cross_lane_ping_pong');

  // Separate sessionId is completely isolated
  assert.equal(
    guard.preCheck({
      sessionId: 'sess_other',
      lane: 'desktop',
      windowHandle: 9001,
      action: 'click',
      targetKey: 'btn_export',
      desktopState: desktopBase,
    }).allowed,
    true,
  );
});

test('CrossLaneLoopGuard L2 works symmetrically when starting from Browser_B -> Desktop_A and honors custom pingPongCycles', () => {
  const guard = createCrossLaneLoopGuard({ pingPongCycles: 3 });
  const dFp = computeDesktopBusinessFingerprint({ windowHandle: 300, title: 'App', processName: 'app.exe', valueDigest: 'x' });
  const bFp = computeBrowserBusinessFingerprint({ url: 'https://example.test/a', docVersion: 1, outlineHash: 'h1' });

  // 3 complete cycles = 6 steps (steps 1..6 all allowed; step 5 must NOT prematurely trip L1!)
  for (let cycle = 0; cycle < 3; cycle++) {
    assert.equal(
      guard.preCheckBrowser({ sessionId: 'sym', tabKey: 't1', action: 'click', targetKey: 'web_btn', businessFingerprint: bFp }).allowed,
      true,
      `cycle ${cycle + 1} browser step must be allowed`,
    );
    guard.recordBrowserAfter({ sessionId: 'sym', tabKey: 't1', action: 'click', targetKey: 'web_btn', businessFingerprint: bFp, hadEffect: false });

    assert.equal(
      guard.preCheckDesktop({ sessionId: 'sym', windowHandle: 300, action: 'click', targetKey: 'desk_btn', businessFingerprint: dFp }).allowed,
      true,
      `cycle ${cycle + 1} desktop step must be allowed`,
    );
    const dAfter = guard.recordDesktopAfter({ sessionId: 'sym', windowHandle: 300, action: 'click', targetKey: 'desk_btn', businessFingerprint: dFp, hadEffect: false });
    if (cycle === 2) {
      assert.equal(dAfter.loopDetected, true);
      assert.equal(dAfter.pattern, 'cross_lane_ping_pong');
      assert.equal(dAfter.pingPongCycles, 3);
    }
  }

  // Step 7 triggers L2 cross-lane hard break
  const blocked7 = guard.preCheckBrowser({ sessionId: 'sym', tabKey: 't1', action: 'click', targetKey: 'web_btn', businessFingerprint: bFp });
  assert.equal(blocked7.allowed, false);
  assert.equal(blocked7.level, 'L2');
  assert.equal(blocked7.code, CROSS_LANE_LOOP_BREAKER_CODE);
  assert.equal(blocked7.pattern, 'cross_lane_ping_pong');
  assert.equal(blocked7.pingPongCycles, 3);
});

test('CrossLaneLoopGuard NEVER false-positives on productive Excel-row -> Web-form cross-lane loops', () => {
  // Mode A: productive loop signaling hadEffect: true on writes
  const guardA = createCrossLaneLoopGuard();
  for (let row = 1; row <= 10; row++) {
    const xlBefore = { windowHandle: 800, title: 'Orders.xlsx - Excel', processName: 'excel.exe', valueDigest: `row_${row}`, scrollPct: row * 5 };
    const xlAfter = { ...xlBefore, valueDigest: `row_${row}_copied` };
    assert.equal(
      guardA.preCheckDesktop({ sessionId: 'excel_a', windowHandle: 800, action: 'keypress', targetKey: 'grid_cell', desktopState: xlBefore }).allowed,
      true,
    );
    const dRes = guardA.recordDesktopAfter({
      sessionId: 'excel_a',
      windowHandle: 800,
      action: 'keypress',
      targetKey: 'grid_cell',
      beforeState: xlBefore,
      afterState: xlAfter,
      hadEffect: true,
    });
    assert.equal(dRes.noVisibleEffect, false);
    assert.equal(dRes.loopDetected, false);

    const webBefore = { url: 'https://crm.example.test/import', docVersion: 1, outlineHash: `hash_${row}` };
    const webAfter = { url: 'https://crm.example.test/import', docVersion: 1, outlineHash: `hash_${row}_filled` };
    assert.equal(
      guardA.preCheckBrowser({ sessionId: 'excel_a', tabKey: 'crm', action: 'set_value', targetKey: 'order_input', browserState: webBefore }).allowed,
      true,
    );
    const bRes = guardA.recordBrowserAfter({
      sessionId: 'excel_a',
      tabKey: 'crm',
      action: 'set_value',
      targetKey: 'order_input',
      beforeState: webBefore,
      afterState: webAfter,
      hadEffect: true,
    });
    assert.equal(bRes.noVisibleEffect, false);
    assert.equal(bRes.loopDetected, false);
  }

  // Mode B: even if caller omits hadEffect (e.g. hadEffect: false on read/copy step),
  // advancing desktop valueDigest / browser outlineHash each row MUST reset L2 and never trip!
  const guardB = createCrossLaneLoopGuard();
  for (let row = 1; row <= 10; row++) {
    const dFp = computeDesktopBusinessFingerprint({
      windowHandle: 801,
      title: 'Orders.xlsx - Excel',
      processName: 'excel.exe',
      valueDigest: `row_${row}`,
    });
    const bFp = computeBrowserBusinessFingerprint({
      url: 'https://crm.example.test/import',
      docVersion: 1,
      outlineHash: `outline_row_${row}`,
    });

    assert.equal(
      guardB.preCheckDesktop({ sessionId: 'excel_b', windowHandle: 801, action: 'keypress', targetKey: 'grid_cell', businessFingerprint: dFp }).allowed,
      true,
      `Mode B row ${row} desktop must NOT be blocked`,
    );
    guardB.recordDesktopAfter({ sessionId: 'excel_b', windowHandle: 801, action: 'keypress', targetKey: 'grid_cell', businessFingerprint: dFp, hadEffect: false });

    assert.equal(
      guardB.preCheckBrowser({ sessionId: 'excel_b', tabKey: 'crm', action: 'set_value', targetKey: 'order_input', businessFingerprint: bFp }).allowed,
      true,
      `Mode B row ${row} browser must NOT be blocked`,
    );
    guardB.recordBrowserAfter({ sessionId: 'excel_b', tabKey: 'crm', action: 'set_value', targetKey: 'order_input', businessFingerprint: bFp, hadEffect: false });
  }

  // Mode C: desktop copy action leaves desktop fingerprint static (noVisibleEffect),
  // while the browser side makes real progress each iteration -> MUST reset both L1 and L2!
  const guardC = createCrossLaneLoopGuard();
  const staticExcelFp = computeDesktopBusinessFingerprint({
    windowHandle: 802,
    title: 'Orders.xlsx - Excel',
    processName: 'excel.exe',
    valueDigest: 'sheet_static',
  });
  for (let row = 1; row <= 10; row++) {
    assert.equal(
      guardC.preCheckDesktop({ sessionId: 'excel_c', windowHandle: 802, action: 'keypress', targetKey: 'ctrl_c', businessFingerprint: staticExcelFp }).allowed,
      true,
      `Mode C row ${row} desktop must NOT be tripped by L1 when browser is advancing`,
    );
    guardC.recordDesktopAfter({
      sessionId: 'excel_c',
      windowHandle: 802,
      action: 'keypress',
      targetKey: 'ctrl_c',
      businessFingerprint: staticExcelFp,
      noVisibleEffect: true,
    });

    const webFp = computeBrowserBusinessFingerprint({
      url: 'https://crm.example.test/import',
      docVersion: 1,
      outlineHash: `crm_row_${row}`,
    });
    assert.equal(
      guardC.preCheckBrowser({ sessionId: 'excel_c', tabKey: 'crm', action: 'set_value', targetKey: 'order_input', businessFingerprint: webFp }).allowed,
      true,
    );
    guardC.recordBrowserAfter({
      sessionId: 'excel_c',
      tabKey: 'crm',
      action: 'set_value',
      targetKey: 'order_input',
      businessFingerprint: webFp,
      hadEffect: true,
    });
  }
});

test('CrossLaneLoopGuard clears counters immediately on navigation, human intervention, fingerprint shift, or real effect', () => {
  const buildTrippedGuard = () => {
    const g = createCrossLaneLoopGuard();
    const dFp = computeDesktopBusinessFingerprint({ windowHandle: 404, title: 'Doc', processName: 'app.exe', valueDigest: 'v1' });
    const bFp = computeBrowserBusinessFingerprint({ url: 'https://site.test/1', docVersion: 1, outlineHash: 'h1' });
    for (let i = 0; i < 2; i++) {
      g.recordDesktopAfter({ sessionId: 'rst', windowHandle: 404, action: 'click', targetKey: 'a', businessFingerprint: dFp, hadEffect: false });
      g.recordBrowserAfter({ sessionId: 'rst', tabKey: 't1', action: 'click', targetKey: 'b', businessFingerprint: bFp, hadEffect: false });
    }
    assert.equal(
      g.preCheckDesktop({ sessionId: 'rst', windowHandle: 404, action: 'click', targetKey: 'a', businessFingerprint: dFp }).code,
      CROSS_LANE_LOOP_BREAKER_CODE,
    );
    return { g, dFp, bFp };
  };

  // 1. Navigation resets
  {
    const { g, dFp } = buildTrippedGuard();
    g.onNavigation({ sessionId: 'rst', tabKey: 't1', url: 'https://site.test/2' });
    assert.equal(g.getSessionState('rst').size, 0);
    assert.equal(g.preCheckDesktop({ sessionId: 'rst', windowHandle: 404, action: 'click', targetKey: 'a', businessFingerprint: dFp }).allowed, true);
  }

  // 2. Human intervention / handoff recovery resets
  {
    const { g, dFp } = buildTrippedGuard();
    g.onHumanIntervention({ sessionId: 'rst' });
    assert.equal(g.getSessionState('rst').size, 0);
    assert.equal(g.preCheckDesktop({ sessionId: 'rst', windowHandle: 404, action: 'click', targetKey: 'a', businessFingerprint: dFp }).allowed, true);
  }

  // 3. External fingerprint advance on either lane resets on preCheck
  {
    const { g, bFp } = buildTrippedGuard();
    const dFpNew = computeDesktopBusinessFingerprint({ windowHandle: 404, title: 'Doc', processName: 'app.exe', valueDigest: 'v2_updated' });
    assert.equal(g.preCheckDesktop({ sessionId: 'rst', windowHandle: 404, action: 'click', targetKey: 'a', businessFingerprint: dFpNew }).allowed, true);
    assert.equal(g.preCheckBrowser({ sessionId: 'rst', tabKey: 't1', action: 'click', targetKey: 'b', businessFingerprint: bFp }).allowed, true);
  }

  // 4. Real effect on one lane clears both L1 and L2 immediately (no extra manual reset needed)
  {
    const { g, dFp, bFp } = buildTrippedGuard();
    const ok = g.recordBrowserAfter({ sessionId: 'rst', tabKey: 't1', action: 'click', targetKey: 'other', businessFingerprint: bFp, hadEffect: true });
    assert.equal(ok.noVisibleEffect, false);
    assert.equal(g.getSessionState('rst').size, 0);
    assert.equal(g.getWindowState(404, 'rst').size, 0);
    assert.equal(g.preCheckBrowser({ sessionId: 'rst', tabKey: 't1', action: 'click', targetKey: 'b', businessFingerprint: bFp }).allowed, true);
    assert.equal(g.preCheckDesktop({ sessionId: 'rst', windowHandle: 404, action: 'click', targetKey: 'a', businessFingerprint: dFp }).allowed, true);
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
  console.log(`ALL ${passed}/${tests.length} v7-w5-cross-lane-guard tests passed.`);
}
