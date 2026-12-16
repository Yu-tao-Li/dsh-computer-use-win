// W5S2-04 Takeover Native Handoff & IME Sync integration test suite:
// 1. Static & contract guards: zero CJK outside comments in mcp/takeover.mjs,
//    R2-08 updateRuntimeFlags() state persistence preserved intact.
// 2. syncHandoffFromFile() unit & mock-helper state machine:
//    - Missing handoff.json: zero file reads, zero IPC, zero missingControls pollution
//    - Active handoff.json without live helper: never force-spawns, caches waiting state
//    - Live helper + revision/state transitions (awaiting_human -> resuming_verify -> idle)
//    - Dedup on unchanged stat/revision, auto-clear on idle & file removal,
//      re-sync after helper restart, corrupt JSON resilience, manual sendHandoff preservation
// 3. Live Windows C# ProgressFrame + real HandoffStore bidirectional handoff loop:
//    - Non-activating soft pause button (||) click -> WS_EX_NOACTIVATE + MA_NOACTIVATE,
//      exact handoff-action callback, compatible with C# handoff-inbox.jsonl (exactly 1 line,
//      zero duplicate writes), store transitions to paused_by_user, poll auto-pushes to overlay
//    - Overlay complete/stop button click -> inbox -> resuming_verify -> idle -> auto-clear
//      and full restoration of original WS_EX_TRANSPARENT click-through lock state
//    - Class A handoff (privacyCurtain:true, allowApproveOnce:false) 3-button layout + sessionId
//    - handleHandoffAction edge cases (invalid op ignored, null callback safe, async rejection caught)
// 4. ensureStartedForComposing() (fixes 11_background_desktop first foreground borrow IME skip):
//    - Strictly respects NODE_ENV=test + WCU_TEST_NO_TAKEOVER=1 (never spawns in isolated tests)
//    - Preserves composing() returning null when helper is not running by default
//    - Idempotent concurrent startup (single helper PID, unarmed, 0 UI windows),
//      real WM_IME_CONTROL + 6 modern Chinese IME candidate class detection immediately works,
//      composing({ ensureStarted: true }) one-shot path, and idle auto-retirement
//    - Short timeout graceful fallback (returns false without throwing or blocking) & failure guards
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TakeoverControl, atomicJson } from '../mcp/takeover.mjs';
import { createHandoffStore, writeHandoffInboxAction } from '../mcp/handoff-store.mjs';
import { DEFAULT_SETTINGS } from '../mcp/settings.mjs';
import { OVERLAY_STRINGS } from '../mcp/overlay-strings.mjs';

const powershell = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-w5-takeover-handoff-sync-'));

const EXPECTED_IME_CLASSES = [
  'SoPY_Comp',
  'WeaselCandidate',
  'WeType.NativeCandidate.Direct2D.v2',
  'Microsoft.IME.UIManager.CandidateWindow.Host',
  'QQPinyinCompWnd',
  'BaiduIME_Comp',
];

async function waitUntil(predicate, label, timeoutMs = 4000, intervalMs = 40) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    last = await predicate();
    if (last) return last;
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for: ${label}`);
    }
    await pause(intervalMs);
  }
}

const results = {};

try {
  // =========================================================================
  // 1. Zero-CJK contract on mcp/takeover.mjs + R2-08 updateRuntimeFlags()
  // =========================================================================
  {
    const takeoverPath = fileURLToPath(new URL('../mcp/takeover.mjs', import.meta.url));
    const src = await readFile(takeoverPath, 'utf8');
    const stripComments = (source) =>
      source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:"'])\/\/.*$/gm, '$1');
    assert.equal(
      /[\u4e00-\u9fff]/.test(stripComments(src)),
      false,
      'mcp/takeover.mjs must contain zero CJK characters outside comments'
    );

    const statePath = path.join(root, 'r2-08-state.json');
    const tc = new TakeoverControl({ stateFile: statePath, handoffFile: null, testMode: true });
    try {
      tc.updateRuntimeFlags(
        {
          recordingActive: true,
          downloadsActive: true,
          lastHibernatedAt: 1730000001234,
          hibernateAckAt: 1730000001000,
        },
        'w5s2-04-check'
      );
      const saved = JSON.parse(await readFile(statePath, 'utf8'));
      assert.equal(saved.recordingActive, true);
      assert.equal(saved.downloadsActive, true);
      assert.equal(saved.lastHibernatedAt, 1730000001234);
      assert.equal(saved.hibernateAckAt, 1730000001000);
      assert.equal(saved.reason, 'w5s2-04-check');

      const reloaded = new TakeoverControl({ stateFile: statePath, handoffFile: null, testMode: true });
      try {
        assert.equal(reloaded.lastHibernatedAt, 1730000001234);
        assert.equal(reloaded.hibernateAckAt, 1730000001000);
      } finally {
        await reloaded.close();
      }
    } finally {
      await tc.close();
    }
    results.zeroCjkAndRuntimeFlagsContract = true;
  }

  // =========================================================================
  // 2. syncHandoffFromFile() unit & mock-helper state machine
  // =========================================================================
  {
    const unitDir = path.join(root, 'unit-handoff-sync');
    const configFile = path.join(unitDir, 'settings.json');
    const activityFile = path.join(unitDir, 'activity.json');
    const handoffFile = path.join(unitDir, 'handoff.json');
    atomicJson(configFile, { ...DEFAULT_SETTINGS, progressOverlayEnabled: true });
    atomicJson(activityFile, { active: false, locale: 'zh' });

    const sent = [];
    const errors = [];
    const ctrl = new TakeoverControl({
      configFile,
      activityFile,
      testMode: true,
      config: { ...DEFAULT_SETTINGS, progressOverlayEnabled: true },
    });
    clearTimeout(ctrl.poll);
    ctrl.pollControls = () => {};
    ctrl.disabledForTest = false;
    ctrl.presentationError = (err) => errors.push(err?.message ?? String(err));
    ctrl.command = async (cmd, params) => {
      sent.push({ cmd, params: ctrl.withWords(cmd, params) });
      return { ok: true };
    };

    try {
      // 2a. Missing handoff.json -> no IPC, no missingControls pollution, no errors
      await ctrl.sync();
      assert.equal(sent.filter((s) => s.cmd === 'handoff').length, 0);
      assert.equal(ctrl.missingControls?.has('handoff') ?? false, false);
      assert.equal(errors.length, 0);

      // 2b. Manual sendHandoff without handoff.json must NOT be cleared by syncHandoffFromFile()
      const fakeChild = { exitCode: null, signalCode: null, stdin: { write: () => {} }, kill: () => {} };
      ctrl.child = fakeChild;
      await ctrl.sendHandoff({ active: true, state: 'awaiting_human', handoffId: 'hf_manual_1', revision: 1 });
      assert.equal(ctrl.handoffActive, true);
      const countAfterManual = sent.filter((s) => s.cmd === 'handoff').length;
      assert.equal(countAfterManual, 1);
      await ctrl.syncHandoffFromFile();
      assert.equal(ctrl.handoffActive, true, 'Missing handoff.json must not clobber direct sendHandoff()');
      assert.equal(sent.filter((s) => s.cmd === 'handoff').length, 1);
      await ctrl.sendHandoff({ active: false, state: 'idle', handoffId: 'hf_manual_1', revision: 2 });
      assert.equal(ctrl.handoffActive, false);

      // 2c. Active handoff.json when helper is NOT running -> never force-spawns, records waitingForHelper
      ctrl.child = null;
      sent.length = 0;
      atomicJson(handoffFile, {
        v: 1,
        state: 'awaiting_human',
        privacyCurtain: true,
        handoffId: 'hf_unit_1',
        revision: 1,
        active: { handoffId: 'hf_unit_1', state: 'awaiting_human', revision: 1, privacyCurtain: true },
      });
      const waitRes = await ctrl.syncHandoffFromFile();
      assert.equal(waitRes.waitingForHelper, true);
      assert.equal(ctrl.child, null, 'syncHandoffFromFile must not force-spawn helper');
      assert.equal(sent.length, 0);

      // 2d. Helper comes alive -> cached active handoff immediately pushes with 0 extra disk reads
      ctrl.child = fakeChild;
      const push1 = await ctrl.syncHandoffFromFile();
      assert.equal(push1.changed, true);
      assert.equal(push1.active, true);
      assert.equal(ctrl.handoffActive, true);
      assert.equal(sent.length, 1);
      assert.equal(sent[0].cmd, 'handoff');
      assert.equal(sent[0].params.handoffId, 'hf_unit_1');
      assert.equal(sent[0].params.revision, 1);
      assert.equal(sent[0].params.strings.handoffCompleteBtn, OVERLAY_STRINGS.zh.handoffCompleteBtn);

      // 2e. Repeated sync with unchanged handoff.json -> strictly deduped (0 extra IPC)
      const noop1 = await ctrl.syncHandoffFromFile();
      assert.equal(noop1.changed, false);
      assert.equal(sent.length, 1);

      // 2f. Revision bump -> pushes updated handoff
      atomicJson(handoffFile, {
        v: 1,
        state: 'awaiting_human',
        privacyCurtain: true,
        handoffId: 'hf_unit_1',
        revision: 2,
        active: { handoffId: 'hf_unit_1', state: 'awaiting_human', revision: 2, privacyCurtain: true, allowApproveOnce: true },
      });
      const push2 = await ctrl.syncHandoffFromFile();
      assert.equal(push2.changed, true);
      assert.equal(sent.length, 2);
      assert.equal(sent[1].params.revision, 2);

      // 2g. State change to resuming_verify -> pushes resuming_verify
      atomicJson(handoffFile, {
        v: 1,
        state: 'resuming_verify',
        privacyCurtain: false,
        handoffId: 'hf_unit_1',
        revision: 3,
        active: null,
        current: { handoffId: 'hf_unit_1', state: 'resuming_verify', revision: 3, privacyCurtain: false },
      });
      const push3 = await ctrl.syncHandoffFromFile();
      assert.equal(push3.changed, true);
      assert.equal(push3.state, 'resuming_verify');
      assert.equal(sent.length, 3);
      assert.equal(sent[2].params.state, 'resuming_verify');

      // 2h. Helper restarts (killHelper + new child) -> re-pushes cached active handoff to new helper
      ctrl.killHelper(new Error('simulated restart'), fakeChild, { failIfActive: false });
      ctrl.helperFailed = false;
      const fakeChild2 = { exitCode: null, signalCode: null, stdin: { write: () => {} }, kill: () => {} };
      ctrl.child = fakeChild2;
      const reSync = await ctrl.syncHandoffFromFile();
      assert.equal(reSync.changed, true);
      assert.equal(sent.length, 4);
      assert.equal(sent[3].params.handoffId, 'hf_unit_1');
      assert.equal(sent[3].params.state, 'resuming_verify');

      // 2i. Transition back to idle -> automatically sends clear command once, subsequent polls are no-ops
      atomicJson(handoffFile, {
        v: 1,
        state: 'idle',
        privacyCurtain: false,
        handoffId: null,
        revision: 4,
        active: null,
        current: null,
        lastResolved: { handoffId: 'hf_unit_1', state: 'idle', revision: 4 },
      });
      const clearRes = await ctrl.syncHandoffFromFile();
      assert.equal(clearRes.changed, true);
      assert.equal(clearRes.cleared, true);
      assert.equal(ctrl.handoffActive, false);
      assert.equal(sent.length, 5);
      assert.equal(sent[4].params.active, false);
      assert.equal(sent[4].params.state, 'idle');
      assert.equal(sent[4].params.handoffId, 'hf_unit_1');
      assert.equal(sent[4].params.revision, 4);

      const noopAfterClear = await ctrl.syncHandoffFromFile();
      assert.equal(noopAfterClear.changed, false);
      assert.equal(sent.length, 5);

      // 2j. Corrupt JSON never throws out of sync(), and recovers once valid JSON returns
      await writeFile(handoffFile, '{truncated json', 'utf8');
      const corruptRes = await ctrl.syncHandoffFromFile();
      assert.equal(corruptRes.ok, false);
      assert.ok(errors.length >= 1);

      atomicJson(handoffFile, {
        v: 1,
        state: 'paused_by_user',
        privacyCurtain: true,
        handoffId: 'hf_unit_2',
        revision: 5,
        active: { handoffId: 'hf_unit_2', state: 'paused_by_user', revision: 5, privacyCurtain: true },
      });
      const recovered = await ctrl.syncHandoffFromFile();
      assert.equal(recovered.ok, true);
      assert.equal(recovered.changed, true);
      assert.equal(sent.length, 6);
      assert.equal(sent[5].params.handoffId, 'hf_unit_2');

      // 2k. Deleting handoff.json while active -> automatically sends clear command
      await unlink(handoffFile);
      const removedClear = await ctrl.syncHandoffFromFile();
      assert.equal(removedClear.changed, true);
      assert.equal(removedClear.cleared, true);
      assert.equal(ctrl.handoffActive, false);
      assert.equal(sent.length, 7);
      assert.equal(sent[6].params.active, false);
      assert.equal(sent[6].params.state, 'idle');

      // 2l. handleHandoffAction edge cases (invalid op ignored, null callback safe, async rejection caught)
      assert.equal(ctrl.handleHandoffAction({ kind: 'handoff-action', op: 'invalid_op' }), false);
      assert.equal(ctrl.handleHandoffAction(null), false);
      const savedCb = ctrl.onHandoffAction;
      ctrl.onHandoffAction = null;
      assert.equal(ctrl.handleHandoffAction({ kind: 'handoff-action', op: 'pause' }), true);
      const errCountBeforeAsync = errors.length;
      ctrl.onHandoffAction = async () => {
        throw new Error('async handoff callback failure');
      };
      assert.equal(ctrl.handleHandoffAction({ kind: 'handoff-action', op: 'pause', source: 'native_overlay' }), true);
      await pause(30);
      assert.equal(errors.length, errCountBeforeAsync + 1, 'Rejected async onHandoffAction must be routed to presentationError');
      ctrl.onHandoffAction = savedCb;
    } finally {
      ctrl.child = null;
      await ctrl.close();
    }
    results.syncHandoffUnitStateMachine = true;
  }

  // =========================================================================
  // 3. Live C# ProgressFrame + real HandoffStore bidirectional handoff loop
  // =========================================================================
  {
    const controlDir = path.join(root, 'live-handoff-loop');
    const inboxJsonl = path.join(controlDir, 'handoff-inbox.jsonl');
    const store = createHandoffStore({ controlDir, watchInbox: false });

    const savedControlDir = process.env.WCU_CONTROL_DIR;
    const savedInboxFile = process.env.WCU_HANDOFF_INBOX_FILE;
    process.env.WCU_CONTROL_DIR = controlDir;
    delete process.env.WCU_HANDOFF_INBOX_FILE;

    const receivedActions = [];
    const pendingInboxWrites = [];
    const ctrl = new TakeoverControl({
      powershell,
      controlDir,
      testMode: true,
      locale: 'zh',
      config: {
        ...DEFAULT_SETTINGS,
        progressOverlayEnabled: true,
        progressOverlayLocked: true,
        indicatorEnabled: false,
        cursorIndicatorEnabled: false,
      },
      onHandoffAction: (evt) => {
        receivedActions.push(evt);
        pendingInboxWrites.push(writeHandoffInboxAction(controlDir, evt));
      },
    });
    ctrl.disabledForTest = false;

    try {
      const unlockedSettings = {
        ...DEFAULT_SETTINGS,
        progressOverlayEnabled: true,
        progressOverlayLocked: false,
        progressOverlayPosition: 'custom',
        progressOverlayX: 110,
        progressOverlayY: 110,
        progressOverlayWidth: 400,
        progressOverlayHeight: 270,
      };
      await ctrl.command('progress', {
        enabled: true,
        settings: unlockedSettings,
        progress: {
          step: 1,
          status: 'acting',
          reasoning: 'Running live desktop step before user clicks soft pause.',
        },
      });
      await pause(60);

      const initialStatus = await ctrl.command('status');
      assert.equal(initialStatus.progressVisible, true);
      assert.equal(initialStatus.progressLocked, false);
      assert.equal(initialStatus.progressNoActivate, true);
      assert.equal(initialStatus.handoff.active, false);

      // 3A. Click non-activating soft pause button (||) on native ProgressFrame
      const pauseClick = await ctrl.command('test_progress_pause_click');
      assert.equal(pauseClick.click.hit, 1, 'Soft pause button hit-test returns HTCLIENT');
      assert.equal(pauseClick.click.mouseActivate, 3, 'Soft pause WM_MOUSEACTIVATE returns MA_NOACTIVATE');
      assert.equal(pauseClick.click.noActivate, true, 'ProgressFrame keeps WS_EX_NOACTIVATE');
      assert.notEqual(pauseClick.foreground, initialStatus.progressWindow, 'Soft pause must never steal focus');

      // Verify exact handoff-action event delivered to onHandoffAction
      assert.equal(receivedActions.length, 1);
      assert.deepEqual(receivedActions[0], {
        kind: 'handoff-action',
        op: 'pause',
        source: 'native_overlay',
      });

      // Verify C# out-of-band handoff-inbox.jsonl has EXACTLY 1 record (zero duplicate writes!)
      const jsonlEntries = (await readFile(inboxJsonl, 'utf8'))
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      assert.equal(jsonlEntries.length, 1, 'handoff-inbox.jsonl must contain exactly 1 soft-pause entry');
      assert.equal(jsonlEntries[0].op, 'pause');
      assert.equal(jsonlEntries[0].source, 'native_overlay');

      // HandoffStore consumes handoff-inbox/*.json -> writes paused_by_user to handoff.json
      await Promise.all(pendingInboxWrites.splice(0));
      const polledPause = store.pollInbox();
      assert.equal(polledPause.length, 1);
      assert.equal(polledPause[0].result.ok, true);
      const pausedSnap = store.getSnapshot();
      assert.equal(pausedSnap.state, 'paused_by_user');
      assert.ok(pausedSnap.handoffId);

      // Without calling sendHandoff() manually, TakeoverControl's periodic poll MUST push paused_by_user to C#!
      const pausedOverlay = await waitUntil(async () => {
        const s = await ctrl.command('status');
        return s.handoff?.active === true && s.handoff?.state === 'paused_by_user' ? s : null;
      }, 'periodic poll pushes paused_by_user from handoff.json to C# ProgressFrame');
      assert.equal(pausedOverlay.handoff.handoffId, pausedSnap.handoffId);
      assert.equal(pausedOverlay.handoff.revision, pausedSnap.revision);
      assert.equal(pausedOverlay.progressTransparent, false, 'Overlay is interactive during handoff');
      assert.equal(pausedOverlay.progressNoActivate, true, 'WS_EX_NOACTIVATE remains strictly set');
      assert.notEqual(pausedOverlay.foreground, pausedOverlay.progressWindow);

      // 3B. Click Complete on native overlay -> resuming_verify -> completeVerification -> idle auto-clear!
      const completeClick = await ctrl.command('test_handoff_click', { op: 'complete' });
      assert.equal(completeClick.click.hit, 1);
      assert.equal(completeClick.click.mouseActivate, 3);
      assert.notEqual(completeClick.foreground, pausedOverlay.progressWindow);
      assert.equal(receivedActions.length, 2);
      assert.deepEqual(receivedActions[1], {
        kind: 'handoff-action',
        handoffId: pausedSnap.handoffId,
        revision: pausedSnap.revision,
        op: 'complete',
        source: 'native_overlay',
      });

      await Promise.all(pendingInboxWrites.splice(0));
      const polledComplete = store.pollInbox();
      assert.equal(polledComplete.length, 1);
      assert.equal(polledComplete[0].result.ok, true);
      assert.equal(store.getSnapshot().state, 'resuming_verify');

      // Periodic poll pushes resuming_verify automatically
      const resumingOverlay = await waitUntil(async () => {
        const s = await ctrl.command('status');
        return s.handoff?.active === true && s.handoff?.state === 'resuming_verify' ? s : null;
      }, 'periodic poll pushes resuming_verify to C# ProgressFrame');
      assert.equal(resumingOverlay.handoff.privacyCurtain, false);

      // Complete read-only verification -> store returns to idle -> periodic poll auto-clears overlay!
      const verified = store.completeVerification(pausedSnap.handoffId, { verifiedByTool: 'snapshot' });
      assert.equal(verified.ok, true);
      assert.equal(store.getSnapshot().state, 'idle');

      const clearedAfterPause = await waitUntil(async () => {
        const s = await ctrl.command('status');
        return s.handoff?.active === false ? s : null;
      }, 'periodic poll auto-clears handoff on idle');
      assert.equal(clearedAfterPause.progressVisible, true);
      assert.equal(clearedAfterPause.progressNoActivate, true);
      assert.equal(ctrl.handoffActive, false);

      // 3C. Locked click-through ProgressFrame + Class A handoff with sessionId ->
      //     syncHandoffFromFile() lifts WS_EX_TRANSPARENT -> click Stop -> idle restores WS_EX_TRANSPARENT!
      const lockedSettings = { ...unlockedSettings, progressOverlayLocked: true };
      await ctrl.command('progress', {
        enabled: true,
        settings: lockedSettings,
        progress: {
          step: 2,
          status: 'acting',
          reasoning: 'Locked click-through overlay before Class A handoff.',
        },
      });
      await pause(60);
      const lockedBefore = await ctrl.command('status');
      assert.equal(lockedBefore.progressLocked, true);
      assert.equal(lockedBefore.progressTransparent, true, 'Locked progress starts click-through');
      assert.equal(lockedBefore.progressClickThrough, true);

      const classARec = store.requestHandoff({
        sessionId: 'sess-w5-native',
        reason: 'password',
        riskLevel: 'high',
        allowApproveOnce: true, // Class A forces false
        where: { surface: 'desktop', domain: 'bank.example.com', windowTitle: 'Sign In' },
        whatToDo: { headline: 'Complete sign-in', instruction: 'Enter password and click Done.' },
      });
      assert.equal(classARec.allowApproveOnce, false);
      assert.equal(classARec.privacyCurtain, true);

      await ctrl.syncHandoffFromFile();
      const classAStatus = await ctrl.command('status');
      assert.equal(classAStatus.handoff.active, true);
      assert.equal(classAStatus.handoff.handoffId, classARec.handoffId);
      assert.equal(classAStatus.handoff.domain, 'bank.example.com');
      assert.equal(classAStatus.handoff.privacyCurtain, true);
      assert.equal(classAStatus.handoff.allowApproveOnce, false);
      assert.equal(classAStatus.progressTransparent, false, 'Class A handoff lifts WS_EX_TRANSPARENT temporarily');
      assert.equal(classAStatus.progressNoActivate, true, 'WS_EX_NOACTIVATE stays set');
      assert.deepEqual(
        classAStatus.handoff.buttons.map((b) => b.op),
        ['focus', 'complete', 'stop'],
        'Class A handoff renders 3 buttons (no approve_once)'
      );

      await ctrl.command('test_handoff_click', { op: 'stop' });
      assert.equal(receivedActions.length, 3);
      assert.deepEqual(receivedActions[2], {
        kind: 'handoff-action',
        handoffId: classARec.handoffId,
        revision: classARec.revision,
        op: 'stop',
        source: 'native_overlay',
        sessionId: 'sess-w5-native',
      });

      await Promise.all(pendingInboxWrites.splice(0));
      const polledStop = store.pollInbox();
      assert.equal(polledStop.length, 1);
      assert.equal(polledStop[0].result.stopped, true);
      assert.equal(store.getSnapshot().state, 'idle');

      await ctrl.syncHandoffFromFile();
      const afterStop = await ctrl.command('status');
      assert.equal(afterStop.handoff.active, false);
      assert.equal(afterStop.progressLocked, true);
      assert.equal(afterStop.progressClickThrough, true, 'Click-through restored after Stop');
      assert.equal(afterStop.progressTransparent, true, 'WS_EX_TRANSPARENT restored after Stop');
      assert.equal(afterStop.progressNoActivate, true);

      // Double-check handoff-inbox.jsonl STILL has only 1 entry (no extra lines written by TakeoverControl)
      const jsonlFinal = (await readFile(inboxJsonl, 'utf8')).trim().split(/\r?\n/).filter(Boolean);
      assert.equal(jsonlFinal.length, 1, 'TakeoverControl must never duplicate writes to handoff-inbox.jsonl');

      results.liveBidirectionalHandoffAndSoftPause = true;
    } finally {
      store.close();
      await ctrl.close();
      if (savedControlDir === undefined) delete process.env.WCU_CONTROL_DIR;
      else process.env.WCU_CONTROL_DIR = savedControlDir;
      if (savedInboxFile === undefined) delete process.env.WCU_HANDOFF_INBOX_FILE;
      else process.env.WCU_HANDOFF_INBOX_FILE = savedInboxFile;
    }
  }

  // =========================================================================
  // 4. ensureStartedForComposing(): first foreground borrow IME protection
  // =========================================================================
  {
    // 4A. Strictly respects NODE_ENV=test + WCU_TEST_NO_TAKEOVER=1 (isolated test safety)
    const prevNodeEnv = process.env.NODE_ENV;
    const prevNoTakeover = process.env.WCU_TEST_NO_TAKEOVER;
    process.env.NODE_ENV = 'test';
    process.env.WCU_TEST_NO_TAKEOVER = '1';
    const isolated = new TakeoverControl({ powershell, handoffFile: null, testMode: true });
    try {
      assert.equal(isolated.disabledForTest, true);
      assert.equal(isolated.helperDisabled, true);
      assert.equal(await isolated.ensureStartedForComposing(), false, 'Must not start helper under NODE_ENV=test + WCU_TEST_NO_TAKEOVER=1');
      assert.equal(isolated.child ?? null, null, 'Isolated test must spawn zero helper processes');
      assert.equal(await isolated.composing(), null);
      assert.equal(await isolated.composing({ ensureStarted: true }), null);
      assert.equal(isolated.child ?? null, null);
    } finally {
      await isolated.close();
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevNoTakeover === undefined) delete process.env.WCU_TEST_NO_TAKEOVER;
      else process.env.WCU_TEST_NO_TAKEOVER = prevNoTakeover;
    }

    // 4B. Live cold-start, idempotent concurrency, unarmed safety, real IME + 6 candidate classes, idle retirement
    const imeCtrl = new TakeoverControl({
      powershell,
      handoffFile: null,
      testMode: true,
      helperIdleMs: 180,
      config: {
        ...DEFAULT_SETTINGS,
        progressOverlayEnabled: false,
        indicatorEnabled: false,
        cursorIndicatorEnabled: false,
      },
    });
    imeCtrl.disabledForTest = false;
    try {
      // Before start: default composing() contract still returns null
      assert.equal(imeCtrl.child ?? null, null);
      assert.equal(await imeCtrl.composing(), null, 'Default composing() returns null when helper is not running');

      // Concurrent ensureStartedForComposing() calls share a single startup & single PID
      const [startedA, startedB] = await Promise.all([
        imeCtrl.ensureStartedForComposing(),
        imeCtrl.ensureStartedForComposing(),
      ]);
      assert.equal(startedA, true, 'First ensureStartedForComposing() must start helper');
      assert.equal(startedB, true, 'Concurrent ensureStartedForComposing() must share startup');
      assert.ok(imeCtrl.child && imeCtrl.child.pid > 0);
      const pid1 = imeCtrl.child.pid;

      // Subsequent idempotent call reuses exact same live helper PID
      assert.equal(await imeCtrl.ensureStartedForComposing(), true);
      assert.equal(imeCtrl.child.pid, pid1, 'Idempotent ensureStartedForComposing() must reuse running helper');

      // Helper started for composing must remain unarmed with 0 UI windows
      const st = await imeCtrl.command('status');
      assert.equal(st.armed, false, 'Composing pre-start must not arm Esc hook');
      assert.equal(st.uiWindowCount, 0, 'Composing pre-start must not open UI windows');

      // Verify 6 modern Chinese IME candidate window classes + live composing() detection immediately works!
      const imeMeta = await imeCtrl.command('test_ime_candidates');
      assert.deepEqual(imeMeta.classes, EXPECTED_IME_CLASSES);

      await imeCtrl.command('test_ime', { native: false, candidateVisible: true });
      assert.equal(
        await imeCtrl.composing(),
        true,
        'Modern Chinese IME candidate window must report composing=true immediately after ensureStartedForComposing()'
      );
      await imeCtrl.command('test_ime', { native: false, candidateVisible: false });
      assert.equal(await imeCtrl.composing(), false);

      // WM_IME_CONTROL native mode + keystroke tracking works immediately too
      await imeCtrl.command('test_ime', { native: true, candidateVisible: false });
      await imeCtrl.command('test_key', { vk: 0x4e, down: true, injected: false });
      await imeCtrl.command('test_key', { vk: 0x4e, down: false, injected: false });
      assert.equal(await imeCtrl.composing(), true, 'WM_IME_CONTROL native letter must report composing=true');
      await imeCtrl.command('test_key', { vk: 0x20, down: true, injected: false });
      await imeCtrl.command('test_key', { vk: 0x20, down: false, injected: false });
      assert.equal(await imeCtrl.composing(), false, 'Space commit must clear composing');

      // Idle retirement still cleans up helper started by ensureStartedForComposing()
      await waitUntil(() => imeCtrl.child === null, 'helper started for composing retires when idle', 4000, 40);
      assert.equal(imeCtrl.helperFailed, false, 'Idle retirement must not mark helperFailed');

      // One-shot composing({ ensureStarted: true }) restarts helper cleanly and returns boolean
      const oneShot = await imeCtrl.composing({ ensureStarted: true });
      assert.equal(typeof oneShot, 'boolean');
      assert.ok(imeCtrl.child && imeCtrl.child.pid > 0);
    } finally {
      await imeCtrl.close();
    }

    // 4C. Short timeout fallback, startup error safety, and disabled/paused/closed guards
    {
      const slowCtrl = new TakeoverControl({ handoffFile: null, testMode: true });
      slowCtrl.disabledForTest = false;
      let releaseSlow;
      let startCalls = 0;
      slowCtrl.start = () => {
        startCalls++;
        return new Promise((resolve) => {
          releaseSlow = resolve;
        });
      };
      try {
        const t0 = Date.now();
        const timedOut = await slowCtrl.ensureStartedForComposing({ timeoutMs: 40 });
        const elapsed = Date.now() - t0;
        assert.equal(timedOut, false, 'Short timeout must resolve false without throwing');
        assert.equal(startCalls, 1);
        assert.ok(elapsed < 1000, `Short timeout must return quickly, took ${elapsed}ms`);
        releaseSlow?.();
      } finally {
        await slowCtrl.close();
      }

      const failCtrl = new TakeoverControl({ handoffFile: null, testMode: true });
      failCtrl.disabledForTest = false;
      failCtrl.start = async () => {
        throw new Error('simulated helper launch failure');
      };
      try {
        assert.equal(await failCtrl.ensureStartedForComposing({ timeoutMs: 100 }), false);
      } finally {
        await failCtrl.close();
      }

      const guardCtrl = new TakeoverControl({ handoffFile: null, testMode: true, computerUseDisabled: true });
      guardCtrl.disabledForTest = false;
      let guardStarts = 0;
      guardCtrl.start = async () => { guardStarts++; };
      try {
        assert.equal(await guardCtrl.ensureStartedForComposing(), false);
        guardCtrl.computerUseDisabled = false;
        guardCtrl.backgroundOnly = true;
        assert.equal(await guardCtrl.ensureStartedForComposing(), false);
        guardCtrl.backgroundOnly = false;
        guardCtrl.paused = true;
        assert.equal(await guardCtrl.ensureStartedForComposing(), false);
        guardCtrl.paused = false;
        guardCtrl.helperFailed = true;
        assert.equal(await guardCtrl.ensureStartedForComposing(), false);
        assert.equal(guardStarts, 0, 'Guarded states must never invoke start()');
      } finally {
        await guardCtrl.close();
      }
    }

    results.ensureStartedForComposing = true;
  }

  console.log(JSON.stringify({ passed: true, suite: 'v7-w5-takeover-handoff-sync', ...results }));
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
