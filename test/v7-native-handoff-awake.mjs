// Native Windows C# helper verification for v0.7.0:
// 1. ProgressFrame interactive handoff buttons with zero focus steal
//    (removes WS_EX_TRANSPARENT while keeping WS_EX_NOACTIVATE + MA_NOACTIVATE),
//    emits exact handoff-action events, respects progressOverlayEnabled=false,
//    and restores original click-through lock state on handoff exit.
// 2. SetThreadExecutionState prevent-sleep lease (ES_CONTINUOUS | ES_SYSTEM_REQUIRED
//    only; strictly forbids ES_DISPLAY_REQUIRED) with guaranteed release on
//    enabled:false, Esc emergency stop, normal close, and unhandled exception/finally.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TakeoverControl } from '../mcp/takeover.mjs';
import { DEFAULT_SETTINGS } from '../mcp/settings.mjs';
import { HANDOFF_HELPER_KEYS, HELPER_KEYS, OVERLAY_STRINGS } from '../mcp/overlay-strings.mjs';

const ES_SYSTEM_REQUIRED = 0x00000001;
const ES_DISPLAY_REQUIRED = 0x00000002;
const ES_CONTINUOUS = 0x80000000;
const ES_KEEP_AWAKE = (ES_CONTINUOUS | ES_SYSTEM_REQUIRED) >>> 0;
const ES_CLEAR = ES_CONTINUOUS >>> 0;

const powershell = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-v7-native-handoff-awake-'));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function assertNoButtonOverlap(buttons, bounds) {
  for (let i = 0; i < buttons.length; i++) {
    const a = buttons[i];
    assert.ok(a.width >= 36 && a.height >= 20, `Button ${a.op} has legible size: ${JSON.stringify(a)}`);
    assert.ok(a.x >= 0 && a.y >= 0, `Button ${a.op} starts inside window: ${JSON.stringify(a)}`);
    assert.ok(a.x + a.width <= bounds.width + 1, `Button ${a.op} fits width: ${JSON.stringify({ a, bounds })}`);
    assert.ok(a.y + a.height <= bounds.height + 1, `Button ${a.op} fits height: ${JSON.stringify({ a, bounds })}`);
    for (let j = i + 1; j < buttons.length; j++) {
      const b = buttons[j];
      const separated =
        a.x + a.width <= b.x ||
        b.x + b.width <= a.x ||
        a.y + a.height <= b.y ||
        b.y + b.height <= a.y;
      assert.ok(separated, `Buttons ${a.op} and ${b.op} must not overlap: ${JSON.stringify({ a, b })}`);
    }
  }
}

async function readTraceLines(file) {
  const raw = await readFile(file, 'utf8');
  return raw
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

const results = {};

try {
  // 0. Static sanity: windows-takeover.cs uses all HELPER_KEYS + HANDOFF_HELPER_KEYS and has zero CJK outside comments.
  {
    const csSource = await readFile(new URL('../scripts/windows-takeover.cs', import.meta.url), 'utf8');
    const stripped = csSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:"'])\/\/.*$/gm, '$1');
    assert.equal(/[\u4e00-\u9fff]/.test(stripped), false, 'windows-takeover.cs must contain no CJK literals');
    for (const key of [...HELPER_KEYS, ...HANDOFF_HELPER_KEYS]) {
      assert.ok(csSource.includes(`"${key}"`), `windows-takeover.cs must reference localization key "${key}"`);
    }
    results.i18nKeyAlignment = true;
  }

  // 1. Respect progressOverlayEnabled=false: never force-spawn or pop up overlay on handoff.
  {
    const disabledCtrl = new TakeoverControl({
      powershell,
      testMode: true,
      locale: 'zh',
      config: {
        ...DEFAULT_SETTINGS,
        progressOverlayEnabled: false,
        indicatorEnabled: false,
        cursorIndicatorEnabled: false,
      },
    });
    disabledCtrl.disabledForTest = false;
    try {
      const skipped = await disabledCtrl.sendHandoff({
        active: true,
        state: 'awaiting_human',
        handoffId: 'hf_disabled_1',
        revision: 1,
        headline: 'Login required',
        domain: 'bank.example.com',
        privacyCurtain: true,
      });
      assert.equal(skipped.ok, true);
      assert.equal(skipped.skipped, true, 'sendHandoff must skip spawning when progressOverlayEnabled is false');
      assert.equal(disabledCtrl.child ?? null, null, 'Helper process must not be spawned when overlay is disabled');

      // Even when helper IS already running, sending handoff with overlayEnabled=false must NOT pop up ProgressFrame.
      const before = await disabledCtrl.command('status');
      assert.equal(before.progressVisible, false);
      assert.equal(before.uiWindowCount, 0);

      await disabledCtrl.sendHandoff({
        active: true,
        state: 'awaiting_human',
        handoffId: 'hf_disabled_2',
        revision: 2,
        headline: 'Login required',
        domain: 'bank.example.com',
        privacyCurtain: true,
      });
      const after = await disabledCtrl.command('status');
      assert.equal(after.progressVisible, false, 'Handoff must never pop up ProgressFrame when progressOverlayEnabled is false');
      assert.equal(after.uiWindowCount, 0, 'No overlay window may be created when progressOverlayEnabled is false');
      results.respectsOverlayDisabled = true;
    } finally {
      await disabledCtrl.close();
    }
  }

  // 2. Interactive Handoff Buttons on locked ProgressFrame + Zero Focus Steal + Restore Click-Through.
  {
    const receivedActions = [];
    const ctrl = new TakeoverControl({
      powershell,
      testMode: true,
      locale: 'zh',
      config: {
        ...DEFAULT_SETTINGS,
        progressOverlayEnabled: true,
        progressOverlayLocked: true,
        indicatorEnabled: false,
        cursorIndicatorEnabled: false,
      },
      onHandoffAction: (msg) => receivedActions.push(msg),
    });
    ctrl.disabledForTest = false;
    try {
      const settings = {
        ...DEFAULT_SETTINGS,
        progressOverlayEnabled: true,
        progressOverlayLocked: true,
        progressOverlayPosition: 'custom',
        progressOverlayX: 120,
        progressOverlayY: 120,
        progressOverlayWidth: 380,
        progressOverlayHeight: 260,
      };
      await ctrl.command('progress', {
        enabled: true,
        settings,
        progress: {
          step: 2,
          status: 'thinking',
          reasoning: 'Checking account security page before continuing.',
        },
      });
      await pause(60);

      const lockedStatus = await ctrl.command('status');
      assert.equal(lockedStatus.progressVisible, true);
      assert.equal(lockedStatus.progressLocked, true);
      assert.equal(lockedStatus.progressClickThrough, true, 'Locked progress overlay starts click-through');
      assert.equal(lockedStatus.progressTransparent, true, 'WS_EX_TRANSPARENT set while locked');
      assert.equal(lockedStatus.progressNoActivate, true, 'WS_EX_NOACTIVATE set');
      assert.notEqual(lockedStatus.foreground, lockedStatus.progressWindow, 'Progress overlay must not steal focus');
      assert.equal((await ctrl.command('test_progress_hittest', { x: 180, y: 210 })).hit, -1, 'Locked window is HTTRANSPARENT');

      // Activate handoff (3 buttons: focus, complete, stop) in zh locale
      await ctrl.sendHandoff({
        active: true,
        state: 'awaiting_human',
        handoffId: 'hf_native_01',
        revision: 4,
        headline: 'Please enter the SMS code',
        instruction: 'Complete 2FA in your browser window, then click Done.',
        domain: 'secure.example.com',
        privacyCurtain: true,
        riskLevel: 'high',
        allowApproveOnce: false,
      });
      await pause(60);

      const handoffStatus = await ctrl.command('status');
      assert.equal(handoffStatus.progressVisible, true);
      assert.equal(handoffStatus.progressLocked, true, 'User saved lock preference stays true');
      assert.equal(handoffStatus.progressEffectiveLocked, false, 'Effective lock lifts temporarily for handoff');
      assert.equal(handoffStatus.progressClickThrough, false, 'Click-through must be temporarily removed during handoff');
      assert.equal(handoffStatus.progressTransparent, false, 'WS_EX_TRANSPARENT must be removed during handoff');
      assert.equal(handoffStatus.progressNoActivate, true, 'WS_EX_NOACTIVATE must remain strictly set during handoff');
      assert.notEqual(handoffStatus.foreground, handoffStatus.progressWindow, 'Activating handoff must not steal focus');
      assert.equal(handoffStatus.handoff.active, true);
      assert.equal(handoffStatus.handoff.handoffId, 'hf_native_01');
      assert.equal(handoffStatus.handoff.revision, 4);
      assert.equal(handoffStatus.handoff.domain, 'secure.example.com');
      assert.equal(handoffStatus.handoff.privacyCurtain, true);
      assert.equal(handoffStatus.handoff.riskLevel, 'high');
      assert.equal(handoffStatus.handoff.allowApproveOnce, false);

      assert.deepEqual(
        handoffStatus.handoff.buttons.map((b) => b.op),
        ['focus', 'complete', 'stop'],
        '3 buttons shown when allowApproveOnce=false'
      );
      assert.deepEqual(
        handoffStatus.handoff.buttons.map((b) => b.label),
        [
          OVERLAY_STRINGS.zh.handoffFocusBtn,
          OVERLAY_STRINGS.zh.handoffCompleteBtn,
          OVERLAY_STRINGS.zh.handoffStopBtn,
        ],
        'Button labels follow zh overlay strings'
      );
      assertNoButtonOverlap(handoffStatus.handoff.buttons, handoffStatus.progressBounds);

      // Verify GDI+ rendering succeeds cleanly in handoff mode
      const handoffPng = path.join(root, 'handoff-3btn-zh.png');
      const cap3 = await ctrl.command('test_render_progress', { path: handoffPng });
      assert.equal(cap3.ok, true);

      // Click all 3 buttons via real Win32 WM_NCHITTEST + WM_MOUSEACTIVATE + WM_LBUTTONDOWN
      for (const op of ['focus', 'complete', 'stop']) {
        const beforeCount = receivedActions.length;
        const clicked = await ctrl.command('test_handoff_click', { op });
        assert.equal(clicked.click.hit, 1, `Button ${op} hit-test must return HTCLIENT (1)`);
        assert.equal(clicked.click.mouseActivate, 3, `Button ${op} WM_MOUSEACTIVATE must return MA_NOACTIVATE (3)`);
        assert.notEqual(clicked.foreground, handoffStatus.progressWindow, `Clicking ${op} must never steal foreground focus`);
        assert.equal(receivedActions.length, beforeCount + 1, `Clicking ${op} must emit one handoff-action`);
        const evt = receivedActions[receivedActions.length - 1];
        assert.deepEqual(evt, {
          kind: 'handoff-action',
          handoffId: 'hf_native_01',
          revision: 4,
          op,
          source: 'native_overlay',
        });
      }

      // Switch to allowApproveOnce=true + English locale -> 4 buttons, including approve_once
      ctrl.locale = 'en';
      await ctrl.sendHandoff({
        active: true,
        state: 'awaiting_human',
        handoffId: 'hf_native_01',
        revision: 5,
        headline: 'Confirm order submission',
        instruction: 'Review target details before approving this one-time action.',
        domain: 'shop.example.com',
        privacyCurtain: true,
        riskLevel: 'medium',
        allowApproveOnce: true,
      });
      await pause(60);

      const approveStatus = await ctrl.command('status');
      assert.deepEqual(
        approveStatus.handoff.buttons.map((b) => b.op),
        ['focus', 'approve_once', 'complete', 'stop'],
        '4 buttons shown when allowApproveOnce=true'
      );
      assert.deepEqual(
        approveStatus.handoff.buttons.map((b) => b.label),
        [
          OVERLAY_STRINGS.en.handoffFocusBtn,
          OVERLAY_STRINGS.en.handoffApproveOnceBtn,
          OVERLAY_STRINGS.en.handoffCompleteBtn,
          OVERLAY_STRINGS.en.handoffStopBtn,
        ],
        'Button labels follow en overlay strings'
      );
      assertNoButtonOverlap(approveStatus.handoff.buttons, approveStatus.progressBounds);

      const handoff4Png = path.join(root, 'handoff-4btn-en.png');
      await ctrl.command('test_render_progress', { path: handoff4Png });

      const approveClick = await ctrl.command('test_handoff_click', { op: 'approve_once' });
      assert.equal(approveClick.click.hit, 1);
      assert.equal(approveClick.click.mouseActivate, 3);
      assert.notEqual(approveClick.foreground, approveStatus.progressWindow);
      assert.deepEqual(receivedActions[receivedActions.length - 1], {
        kind: 'handoff-action',
        handoffId: 'hf_native_01',
        revision: 5,
        op: 'approve_once',
        source: 'native_overlay',
      });

      // Sending a normal progress update WHILE handoff is active must keep handoff clickable and preserve handoff strings
      await ctrl.command('progress', {
        enabled: true,
        settings,
        progress: { step: 3, status: 'thinking', reasoning: 'Updated progress text in background.' },
      });
      const duringUpdate = await ctrl.command('status');
      assert.equal(duringUpdate.handoff.active, true);
      assert.equal(duringUpdate.progressTransparent, false, 'Progress update must not re-enable WS_EX_TRANSPARENT during handoff');
      assert.equal(duringUpdate.progressNoActivate, true);
      assert.equal(duringUpdate.handoff.buttons[0].label, OVERLAY_STRINGS.en.handoffFocusBtn, 'Words.Use merge preserves handoff strings');

      // Exit handoff -> immediately restore click-through lock state & normal progress layout
      await ctrl.sendHandoff({
        active: false,
        state: 'idle',
        handoffId: 'hf_native_01',
        revision: 6,
      });
      await pause(60);

      const restored = await ctrl.command('status');
      assert.equal(restored.handoff.active, false);
      assert.equal(restored.progressVisible, true, 'Underlying progress window remains visible after handoff');
      assert.equal(restored.progressLocked, true);
      assert.equal(restored.progressEffectiveLocked, true);
      assert.equal(restored.progressClickThrough, true, 'Original WS_EX_TRANSPARENT click-through must be restored on exit');
      assert.equal(restored.progressTransparent, true);
      assert.equal(restored.progressNoActivate, true);
      assert.equal((await ctrl.command('test_progress_hittest', { x: 180, y: 210 })).hit, -1, 'HTTRANSPARENT restored');
      assert.ok(restored.progressContent.includes('Updated progress text in background.'), 'Normal progress content restored');

      // Close normal progress, then verify handoff-only popup opens when overlayEnabled=true and closes cleanly on exit
      await ctrl.command('progress', { enabled: false, settings });
      assert.equal((await ctrl.command('status')).progressVisible, false);

      await ctrl.sendHandoff({
        active: true,
        state: 'paused_by_user',
        handoffId: 'hf_standalone_1',
        revision: 1,
        privacyCurtain: true,
        riskLevel: 'low',
      });
      const standalone = await ctrl.command('status');
      assert.equal(standalone.progressVisible, true, 'Standalone handoff opens overlay when progressOverlayEnabled=true');
      assert.equal(standalone.progressTransparent, false);
      assert.equal(standalone.progressNoActivate, true);
      assert.notEqual(standalone.foreground, standalone.progressWindow);

      await ctrl.sendHandoff({ active: false, state: 'idle', handoffId: 'hf_standalone_1', revision: 2 });
      const closedAfter = await ctrl.command('status');
      assert.equal(closedAfter.progressVisible, false, 'Handoff-spawned overlay closes cleanly on exit when no progress is active');
      assert.equal(closedAfter.uiWindowCount, 0);

      results.interactiveHandoff = true;
      results.zeroFocusSteal = true;
      results.clickThroughRestore = true;
    } finally {
      await ctrl.close();
    }
  }

  // 3. SetThreadExecutionState prevent-sleep: true -> false, Esc emergency stop, normal close.
  {
    const traceFile = path.join(root, 'power-trace-normal.jsonl');
    const prevTraceEnv = process.env.WCU_TEST_POWER_TRACE_FILE;
    process.env.WCU_TEST_POWER_TRACE_FILE = traceFile;
    const ctrl = new TakeoverControl({
      powershell,
      testMode: true,
      locale: 'en',
      config: {
        ...DEFAULT_SETTINGS,
        progressOverlayEnabled: false,
        indicatorEnabled: false,
        cursorIndicatorEnabled: false,
      },
    });
    ctrl.disabledForTest = false;
    try {
      const initial = await ctrl.command('status');
      assert.equal(initial.keepAwake, false);
      assert.equal(initial.keepAwakeSystemRequired, false);
      assert.equal(initial.keepAwakeDisplayRequired, false);
      assert.equal(initial.keepAwakeThreadState & (ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED), 0);

      // Enable prevent-sleep: ES_CONTINUOUS | ES_SYSTEM_REQUIRED only, NEVER ES_DISPLAY_REQUIRED
      await ctrl.setKeepAwake(true);
      const awake = await ctrl.command('status');
      assert.equal(awake.keepAwake, true);
      assert.equal(awake.keepAwakeFlags >>> 0, ES_KEEP_AWAKE, 'Applied flags must be ES_CONTINUOUS | ES_SYSTEM_REQUIRED');
      assert.equal(awake.keepAwakeThreadState >>> 0, ES_KEEP_AWAKE, 'Live Win32 kernel state must equal ES_CONTINUOUS | ES_SYSTEM_REQUIRED');
      assert.equal(awake.keepAwakeSystemRequired, true, 'ES_SYSTEM_REQUIRED must be set');
      assert.equal(awake.keepAwakeDisplayRequired, false, 'ES_DISPLAY_REQUIRED must NEVER be set');

      // Disable prevent-sleep: immediately returns to ES_CONTINUOUS (0x80000000)
      await ctrl.setKeepAwake(false);
      const released = await ctrl.command('status');
      assert.equal(released.keepAwake, false);
      assert.equal(released.keepAwakeThreadState >>> 0, ES_CLEAR, 'Live Win32 kernel state must clear to ES_CONTINUOUS');
      assert.equal(released.keepAwakeSystemRequired, false);
      assert.equal(released.keepAwakeDisplayRequired, false);

      // Esc emergency stop must immediately release prevent-sleep lease on the same UI thread
      await ctrl.begin();
      await ctrl.setKeepAwake(true);
      assert.equal((await ctrl.command('status')).keepAwakeThreadState >>> 0, ES_KEEP_AWAKE);

      const escStopped = await ctrl.command('test_key', { vk: 0x1b, injected: false });
      assert.equal(escStopped.paused, true);
      assert.equal(escStopped.cancelled, true);
      assert.equal(escStopped.keepAwake, false, 'Esc emergency stop must release keep-awake');
      assert.equal(escStopped.keepAwakeSystemRequired, false);
      assert.equal(escStopped.keepAwakeDisplayRequired, false);
      assert.equal(escStopped.keepAwakeThreadState >>> 0, ES_CLEAR, 'Kernel execution state must clear on Esc stop');
      await ctrl.command('test_key', { vk: 0x1b, down: false });
      await ctrl.end();
      await ctrl.resumeOperation();

      // Re-enable keep-awake and close process directly -> verify trace shows clean release before exit
      await ctrl.command('power_keep_awake', { enabled: true });
      assert.equal((await ctrl.command('status')).keepAwakeThreadState >>> 0, ES_KEEP_AWAKE);
      await ctrl.close();

      const entries = await readTraceLines(traceFile);
      assert.ok(entries.length >= 6, `Expected full power trace lifecycle, got ${entries.length} entries`);
      const threadIds = new Set(entries.map((e) => e.threadId));
      assert.equal(threadIds.size, 1, `All SetThreadExecutionState calls must run on the exact same UI thread: ${JSON.stringify(entries)}`);
      for (const entry of entries) {
        assert.equal((entry.flags & ES_DISPLAY_REQUIRED), 0, `ES_DISPLAY_REQUIRED must never appear: ${JSON.stringify(entry)}`);
        assert.equal((entry.threadState & ES_DISPLAY_REQUIRED), 0, `Kernel threadState must never include ES_DISPLAY_REQUIRED: ${JSON.stringify(entry)}`);
      }
      assert.ok(entries.some((e) => e.event === 'release_stop' && (e.previousState >>> 0) === ES_KEEP_AWAKE && (e.threadState >>> 0) === ES_CLEAR), 'Esc stop must release live kernel lease');
      const last = entries[entries.length - 1];
      assert.equal(last.enabled, false);
      assert.equal(last.previousState >>> 0, ES_KEEP_AWAKE, 'Close release must observe active kernel lease before clearing');
      assert.equal(last.threadState >>> 0, ES_CLEAR, 'Final state before exit must be ES_CONTINUOUS only');

      results.keepAwakeLifecycleAndEsc = true;
    } finally {
      await ctrl.close();
      if (prevTraceEnv === undefined) delete process.env.WCU_TEST_POWER_TRACE_FILE;
      else process.env.WCU_TEST_POWER_TRACE_FILE = prevTraceEnv;
    }
  }

  // 4. Unhandled exception teardown: Dispose / Host.Run finally MUST release SetThreadExecutionState on the same UI thread!
  {
    const crashTraceFile = path.join(root, 'power-trace-crash.jsonl');
    const prevTraceEnv = process.env.WCU_TEST_POWER_TRACE_FILE;
    process.env.WCU_TEST_POWER_TRACE_FILE = crashTraceFile;
    const ctrl = new TakeoverControl({
      powershell,
      testMode: true,
      locale: 'en',
      config: {
        ...DEFAULT_SETTINGS,
        progressOverlayEnabled: false,
        indicatorEnabled: false,
        cursorIndicatorEnabled: false,
      },
    });
    ctrl.disabledForTest = false;
    try {
      await ctrl.command('power_keep_awake', { enabled: true });
      const active = await ctrl.command('status');
      assert.equal(active.keepAwakeThreadState >>> 0, ES_KEEP_AWAKE);

      const child = ctrl.child;
      const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
      await ctrl.command('test_crash_exit');
      const exitCode = await Promise.race([
        exited,
        pause(5000).then(() => 'timeout'),
      ]);
      assert.notEqual(exitCode, 'timeout', 'Simulated crash must terminate helper cleanly');

      const entries = await readTraceLines(crashTraceFile);
      assert.ok(entries.length >= 2, `Expected set + teardown release in crash trace: ${JSON.stringify(entries)}`);
      const setEntry = entries[0];
      const releaseEntry = entries[entries.length - 1];
      assert.equal(setEntry.event, 'set');
      assert.equal(setEntry.threadState >>> 0, ES_KEEP_AWAKE);
      assert.ok(
        releaseEntry.event === 'release_dispose' || releaseEntry.event === 'release_finally',
        `Expected dispose/finally release on exception, got ${JSON.stringify(releaseEntry)}`
      );
      assert.equal(releaseEntry.threadId, setEntry.threadId, 'Crash teardown release must run on the exact same UI thread');
      assert.equal(releaseEntry.previousState >>> 0, ES_KEEP_AWAKE, 'Kernel held ES_SYSTEM_REQUIRED right up to teardown');
      assert.equal(releaseEntry.threadState >>> 0, ES_CLEAR, 'Kernel execution state cleared completely in finally/dispose');
      assert.equal(releaseEntry.flags & ES_DISPLAY_REQUIRED, 0);

      results.keepAwakeExceptionCleanup = true;
    } finally {
      await ctrl.close().catch(() => {});
      if (prevTraceEnv === undefined) delete process.env.WCU_TEST_POWER_TRACE_FILE;
      else process.env.WCU_TEST_POWER_TRACE_FILE = prevTraceEnv;
    }
  }

  console.log(JSON.stringify({ passed: true, suite: 'v7-native-handoff-awake', ...results }));
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
