// Iteration 1 regression suite for mcp/activity.mjs:
// 1. Stale [Working Anchor] desktop window clearing on:
//    - complete (non-truncated) list_windows confirming anchored hwnd is absent
//    - close_window succeeding with closed: true
//    - any desktop action returning windowClosed: true
//    - multi-turn continuity (Turn 1 -> Turn 2) & truncated list_windows negative guard
// 2. dirtyWindows clearing in buildDirtyEditReminder after Save-As closure:
//    - osDialogClosed: true (with or without prior osDialog step, and after Ctrl+Shift+S)
//    - nativeDialog closed cleanly (closed: true / state: 'closed' / null)
//    - artifact_saved / registeredArtifact / batch bridge_wait_dialog save
//    - selective multi-window clearing + negative guards (cancel/Escape, file_open, plain list_windows)
// 3. Zero-Chinese invariant on non-comment code of mcp/activity.mjs
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildDirtyEditReminder,
  buildWorkingAnchor,
  installActivity,
  parseToolResultMetadata,
} from '../mcp/activity.mjs';

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-v7-iter1-activity-'));
const results = {};

function makeActivityHarness(fileName) {
  const handlers = {};
  const disposers = [];
  const activity = installActivity(
    {
      on: (name, fn) => { handlers[name] = fn; },
      effect: (fn) => disposers.push(fn()),
      logger: { error: (e) => { throw e; }, warn: () => {} },
    },
    path.join(root, fileName),
    { getSettings: () => ({ progressOverlayEnabled: false }) },
  );
  const runStep = (agent, name, args, payload, { isError = false } = {}) =>
    handlers['tools/execute'](
      {
        name: `mcp__wincu__windows_computer_use_${name}`,
        arguments: args,
        agent,
        signal: new AbortController().signal,
      },
      async () => ({ isError, content: [{ type: 'text', text: JSON.stringify(payload) }] }),
    );
  const endTurn = (sessionId, turn) => {
    handlers['session/event']?.({ id: sessionId }, { type: 'turn/end', data: { turn, reason: { kind: 'done' } } });
  };
  const dispose = () => {
    for (const d of disposers) d?.();
  };
  return { activity, runStep, endTurn, dispose };
}

try {
  // =========================================================================
  // 0. Zero-Chinese invariant on mcp/activity.mjs
  // =========================================================================
  {
    const activitySrc = await readFile(new URL('../mcp/activity.mjs', import.meta.url), 'utf8');
    const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:"'])\/\/.*$/gm, '$1');
    assert.equal(
      /[\u4e00-\u9fff]/.test(stripComments(activitySrc)),
      false,
      'mcp/activity.mjs non-comment code must contain zero Chinese characters',
    );
    results.zeroChineseInvariant = true;
  }

  // =========================================================================
  // 1. Stale [Working Anchor] Desktop Window Clearing
  // =========================================================================
  {
    const baseDesktopSteps = (hwnd = '0x1A2B') => [
      { tool: 'launch_app', ok: true, lane: 'desktop', desktopWindow: { title: 'Notes.txt - Notepad', processName: 'notepad.exe', handle: hwnd } },
      { tool: 'snapshot', ok: true, lane: 'desktop', desktopWindow: { title: 'Notes.txt - Notepad', processName: 'notepad.exe', handle: hwnd } },
      { tool: 'click', ok: true, lane: 'desktop', desktopWindow: { title: 'Notes.txt - Notepad', processName: 'notepad.exe', handle: hwnd } },
      { tool: 'type_text', ok: true, lane: 'desktop', desktopWindow: { title: 'Notes.txt - Notepad', processName: 'notepad.exe', handle: hwnd } },
    ];

    // 1a. Complete (non-truncated) list_windows confirming anchored hwnd is absent clears win=
    const clearedByList = buildWorkingAnchor({
      steps: [
        ...baseDesktopSteps('0x1A2B'),
        {
          tool: 'list_windows',
          ok: true,
          windows: [
            { nativeWindowHandle: '0x9999', name: 'File Explorer', processName: 'explorer.exe' },
          ],
        },
      ],
    });
    assert.match(clearedByList, /^\[Working Anchor\] steps=5/);
    assert.equal(clearedByList.includes('win='), false, `Complete list_windows missing 0x1A2B must clear win=, got: ${clearedByList}`);

    // 1b. Complete list_windows WITH matching decimal hwnd (6699 === 0x1A2B) preserves win=
    const keptByLiveList = buildWorkingAnchor({
      steps: [
        ...baseDesktopSteps('0x1A2B'),
        {
          tool: 'list_windows',
          ok: true,
          windows: [
            { nativeWindowHandle: 6699, name: 'Notes.txt - Notepad', processName: 'notepad.exe' },
            { nativeWindowHandle: 39321, name: 'File Explorer', processName: 'explorer.exe' },
          ],
        },
      ],
    });
    assert.match(keptByLiveList, /win="Notes\.txt - Notepad"/, 'Complete list_windows containing decimal 6699 (=== 0x1A2B) must keep win=');

    // 1c. Truncated list_windows MUST NOT prematurely clear the desktop anchor
    for (const truncVariant of [
      { truncated: true },
      { meta: { truncated: true } },
      { truncationReason: 'maxWindows (50) reached' },
      { hasMore: true },
      { totalWindows: 80 },
      { hiddenDesktopError: 'timeout' },
    ]) {
      const keptByTruncated = buildWorkingAnchor({
        steps: [
          ...baseDesktopSteps('0x1A2B'),
          {
            tool: 'list_windows',
            ok: true,
            windows: [{ nativeWindowHandle: '0x9999', name: 'File Explorer', processName: 'explorer.exe' }],
            ...truncVariant,
          },
        ],
      });
      assert.match(
        keptByTruncated,
        /win="Notes\.txt - Notepad"/,
        `Truncated list_windows (${JSON.stringify(truncVariant)}) must NOT clear win=, got: ${keptByTruncated}`,
      );
    }

    // 1d. close_window succeeding with closed: true clears matching desktop anchor
    const clearedByClose = buildWorkingAnchor({
      steps: [
        ...baseDesktopSteps('0x1A2B'),
        { tool: 'close_window', ok: true, closed: true, nativeWindowHandle: 6699 },
      ],
    });
    assert.equal(clearedByClose.includes('win='), false, `close_window(closed:true) for 6699 (0x1A2B) must clear win=, got: ${clearedByClose}`);

    // Negative guards for close_window:
    // - closed: false (e.g. save prompt veto) must NOT clear
    const keptByVetoedClose = buildWorkingAnchor({
      steps: [
        ...baseDesktopSteps('0x1A2B'),
        { tool: 'close_window', ok: true, closed: false, modalDialogDetected: true, nativeWindowHandle: '0x1A2B' },
      ],
    });
    assert.match(keptByVetoedClose, /win="Notes\.txt - Notepad"/, 'close_window(closed:false) must NOT clear win=');

    // - closing a DIFFERENT desktop window must NOT clear the anchored window
    const keptByOtherClose = buildWorkingAnchor({
      steps: [
        ...baseDesktopSteps('0x1A2B'),
        { tool: 'close_window', ok: true, closed: true, nativeWindowHandle: '0x8888' },
      ],
    });
    assert.match(keptByOtherClose, /win="Notes\.txt - Notepad"/, 'close_window on a different hwnd must NOT clear win=');

    // - closing a browser tab must NOT clear the desktop anchor
    const keptByBrowserClose = buildWorkingAnchor({
      steps: [
        ...baseDesktopSteps('0x1A2B'),
        { tool: 'close_window', ok: true, lane: 'browser', closed: true, args: { browserTab: 't1' } },
      ],
    });
    assert.match(keptByBrowserClose, /win="Notes\.txt - Notepad"/, 'browserTab close_window must NOT clear desktop win=');

    // - re-anchoring after close updates win= to the newly focused window
    const reanchoredAfterClose = buildWorkingAnchor({
      steps: [
        ...baseDesktopSteps('0x1A2B'),
        { tool: 'close_window', ok: true, closed: true, nativeWindowHandle: '0x1A2B' },
        { tool: 'activate_window', ok: true, lane: 'desktop', desktopWindow: { title: 'Budget.xlsx - Excel', processName: 'EXCEL.EXE', handle: '0x3C4D' } },
      ],
    });
    assert.match(reanchoredAfterClose, /win="Budget\.xlsx - Excel"/, 'New desktop window after close_window must anchor cleanly');
    assert.equal(reanchoredAfterClose.includes('Notepad'), false);

    // 1e. Action returning windowClosed: true clears desktop anchor and does not re-anchor its own echoed window
    const clearedByWindowClosed = buildWorkingAnchor({
      steps: [
        ...baseDesktopSteps('0x1A2B'),
        {
          tool: 'click',
          ok: true,
          windowClosed: true,
          lane: 'desktop',
          desktopWindow: { title: 'Notes.txt - Notepad', processName: 'notepad.exe', handle: '0x1A2B' },
        },
      ],
    });
    assert.equal(clearedByWindowClosed.includes('win='), false, `windowClosed:true must clear win= even when step echoes closed window, got: ${clearedByWindowClosed}`);

    // Transient #32770 dialog returning windowClosed: true must NOT clear main desktop anchor
    const keptAfterDialogClosed = buildWorkingAnchor({
      steps: [
        ...baseDesktopSteps('0x1A2B'),
        {
          tool: 'click',
          ok: true,
          windowClosed: true,
          lane: 'desktop',
          desktopWindow: { title: 'Save As', processName: 'notepad.exe', handle: '0x5555', windowClass: '#32770' },
        },
      ],
    });
    assert.match(keptAfterDialogClosed, /win="Notes\.txt - Notepad"/, 'Transient #32770 windowClosed must NOT clear parent desktop win=');

    // 1f. Live installActivity + multi-turn continuity (Turn 1 -> Turn 2)
    const h = makeActivityHarness('iter1-anchor.json');
    try {
      // Scenario A: Turn 1 closes window -> Turn 2 does NOT inherit closed window handle
      const t1Agent = { session: { id: 'sess-close-t1' }, phase: { kind: 'running', turn: 1 } };
      await h.runStep(t1Agent, 'activate_window', { windowTitle: 'Notepad' }, {
        ok: true,
        window: { name: 'Notes.txt - Notepad', processName: 'notepad.exe', nativeWindowHandle: '0x1A2B' },
      });
      await h.runStep(t1Agent, 'type_text', { text: 'hello' }, {
        ok: true,
        // Intentionally omit nativeWindowHandle here to verify handle inheritance from same window identity
        deliveredTo: { title: 'Notes.txt - Notepad', processName: 'notepad.exe' },
      });
      await h.runStep(t1Agent, 'click', { elementId: 'uia:rt:1' }, {
        ok: true,
        deliveredTo: { title: 'Notes.txt - Notepad', processName: 'notepad.exe' },
      });
      await h.runStep(t1Agent, 'click', { elementId: 'uia:rt:2' }, {
        ok: true,
        deliveredTo: { title: 'Notes.txt - Notepad', processName: 'notepad.exe' },
      });
      await h.runStep(t1Agent, 'close_window', { nativeWindowHandle: '0x1A2B' }, {
        ok: true,
        action: 'close_window',
        posted: true,
        closed: true,
        nativeWindowHandle: 6699,
      });

      const tl1 = h.activity.getTurnTimeline('sess-close-t1', 1);
      const anchorT1 = buildWorkingAnchor(tl1);
      assert.equal(anchorT1.includes('win='), false, `Turn 1 anchor after live close_window must clear win=, got: ${anchorT1}`);
      h.endTurn('sess-close-t1', 1);

      const t2Agent = { session: { id: 'sess-close-t1' }, phase: { kind: 'running', turn: 2 } };
      await h.runStep(t2Agent, 'snapshot', { browserTab: 't1' }, {
        ok: true,
        channel: 'browser',
        tab: { url: 'https://example.test/home', title: 'Home' },
      });
      const tl2 = h.activity.getTurnTimeline('sess-close-t1', 2);
      const anchorT2 = buildWorkingAnchor(tl2);
      assert.equal(anchorT2.includes('win='), false, `Turn 2 must not inherit closed desktop window, got: ${anchorT2}`);
      h.endTurn('sess-close-t1', 2);

      // Scenario B: Turn 1 leaves Notepad open -> Turn 2 calls truncated list_windows (keeps) then complete list_windows (clears)
      const s2t1 = { session: { id: 'sess-list-t2' }, phase: { kind: 'running', turn: 1 } };
      await h.runStep(s2t1, 'activate_window', { windowTitle: 'Notepad' }, {
        ok: true,
        window: { name: 'Draft.txt - Notepad', processName: 'notepad.exe', nativeWindowHandle: '0x2B3C' },
      });
      await h.runStep(s2t1, 'type_text', { text: 'draft' }, {
        ok: true,
        deliveredTo: { title: 'Draft.txt - Notepad', processName: 'notepad.exe' },
      });
      h.endTurn('sess-list-t2', 1);

      const s2t2 = { session: { id: 'sess-list-t2' }, phase: { kind: 'running', turn: 2 } };
      await h.runStep(s2t2, 'list_windows', { maxWindows: 1 }, {
        ok: true,
        truncated: true,
        truncationReason: 'maxWindows (1) reached',
        windows: [{ nativeWindowHandle: 99999, name: 'Other Window', processName: 'other.exe' }],
      });
      const anchorAfterTrunc = buildWorkingAnchor(h.activity.getTurnTimeline('sess-list-t2', 2));
      assert.match(anchorAfterTrunc, /win="Draft\.txt - Notepad"/, `Truncated list_windows in Turn 2 must preserve inherited win=, got: ${anchorAfterTrunc}`);

      await h.runStep(s2t2, 'list_windows', { maxWindows: 50 }, {
        ok: true,
        windows: [{ nativeWindowHandle: 99999, name: 'Other Window', processName: 'other.exe' }],
      });
      const anchorAfterComplete = buildWorkingAnchor(h.activity.getTurnTimeline('sess-list-t2', 2));
      assert.equal(anchorAfterComplete.includes('win='), false, `Complete list_windows in Turn 2 missing 0x2B3C must clear inherited win=, got: ${anchorAfterComplete}`);
    } finally {
      h.dispose();
    }

    // parseToolResultMetadata contract check for list_windows & windowClosed
    const lwMeta = parseToolResultMetadata(
      { isError: false, content: [{ type: 'text', text: JSON.stringify({ ok: true, windows: [{ nativeWindowHandle: '0x1A2B', name: 'A' }], truncated: true }) }] },
      { maxWindows: 1 },
      'list_windows',
    );
    assert.deepEqual(lwMeta.listedWindowHandles, ['6699']);
    assert.equal(lwMeta.windowListTruncated, true);

    const wcMeta = parseToolResultMetadata(
      { isError: false, content: [{ type: 'text', text: JSON.stringify({ ok: true, windowClosed: true }) }] },
      { nativeWindowHandle: '0x1A2B' },
      'click',
    );
    assert.equal(wcMeta.windowClosed, true);
    assert.equal(wcMeta.nativeWindowHandle, '0x1A2B');

    results.staleWorkingAnchorClearing = true;
  }

  // =========================================================================
  // 2. dirtyWindows Clearing After Successful Save-As Dialog Closure
  // =========================================================================
  {
    const editNotepadStep = (title = '*Untitled - Notepad', handle = '0x1A2B') => ({
      tool: 'type_text',
      ok: true,
      windowTitle: title,
      processName: 'notepad.exe',
      nativeWindowHandle: handle,
    });

    // Baseline: unsaved edit produces reminder
    const dirtyBefore = buildDirtyEditReminder({ steps: [editNotepadStep()] });
    assert.match(dirtyBefore, /\[UNSAVED: \*Untitled - Notepad/);

    // 2a. Ctrl+Shift+S opens Save As (still dirty!) -> osDialogClosed: true clears dirtyWindows
    const afterCtrlShiftSOnly = buildDirtyEditReminder({
      steps: [
        editNotepadStep('Untitled - Notepad', '0x1A2B'), // even without '*' in title!
        {
          tool: 'keypress',
          ok: true,
          args: { keys: ['Control', 'Shift', 's'] },
          windowTitle: 'Untitled - Notepad',
          processName: 'notepad.exe',
          nativeWindowHandle: '0x1A2B',
        },
      ],
    });
    assert.match(afterCtrlShiftSOnly, /\[UNSAVED: Untitled - Notepad/, 'Ctrl+Shift+S alone must NOT clear dirtyWindows before Save As completes');

    const clearedAfterSaveAsDialogClose = buildDirtyEditReminder({
      steps: [
        editNotepadStep('*Untitled - Notepad', '0x1A2B'),
        {
          tool: 'keypress',
          ok: true,
          args: { keys: ['Control', 'Shift', 's'] },
          windowTitle: '*Untitled - Notepad',
          processName: 'notepad.exe',
          nativeWindowHandle: '0x1A2B',
        },
        {
          tool: 'click',
          ok: true,
          osDialogClosed: true,
          // Even if the closing frame still echoes stale '*Untitled - Notepad' title, it must not re-dirty the window
          windowTitle: '*Untitled - Notepad',
          processName: 'notepad.exe',
          nativeWindowHandle: '0x5555',
          windowClass: '#32770',
        },
      ],
    });
    assert.equal(clearedAfterSaveAsDialogClose, '', `Save As closure with osDialogClosed:true must clear dirtyWindows, got: ${clearedAfterSaveAsDialogClose}`);

    // 2b. Direct action observing osDialogClosed: true (without prior explicit osDialog step) clears dirtyWindows
    const clearedDirectOsDialogClose = buildDirtyEditReminder({
      steps: [
        editNotepadStep('*Notes.txt - Notepad', '0x1A2B'),
        {
          tool: 'click',
          ok: true,
          osDialogClosed: true,
          processName: 'notepad.exe',
        },
      ],
    });
    assert.equal(clearedDirectOsDialogClose, '', `Direct osDialogClosed:true action must clear dirtyWindows, got: ${clearedDirectOsDialogClose}`);

    // 2c. nativeDialog closed cleanly (closed: true / state: 'closed' / active: false / null)
    for (const nativeDialogClosePayload of [
      { nativeDialog: { kind: 'file_save', closed: true, ownerWindowHandle: '0x1A2B' } },
      { nativeDialog: { kind: 'file_save', state: 'closed', ownerWindowHandle: '0x1A2B' } },
      { nativeDialog: { kind: 'file_save', active: false, ownerWindowHandle: '0x1A2B' } },
      { nativeDialog: null },
    ]) {
      const clearedNative = buildDirtyEditReminder({
        steps: [
          editNotepadStep('*Report.txt - Notepad', '0x1A2B'),
          { tool: 'click', ok: true, nativeDialog: { kind: 'file_save', title: 'Save As', active: true, ownerWindowHandle: '0x1A2B' } },
          { tool: 'click', ok: true, processName: 'notepad.exe', ...nativeDialogClosePayload },
        ],
      });
      assert.equal(
        clearedNative,
        '',
        `Clean nativeDialog closure (${JSON.stringify(nativeDialogClosePayload)}) must clear dirtyWindows, got: ${clearedNative}`,
      );
    }

    // 2d. artifact_saved / registeredArtifact clears dirtyWindows
    for (const saveSignal of [
      { event: 'artifact_saved', processName: 'notepad.exe' },
      { artifact_saved: true, nativeWindowHandle: '0x1A2B' },
      { artifactSaved: true, ownerWindowHandle: '0x1A2B' },
      { registeredArtifact: { id: 'art_doc1', basename: 'Report.txt', executableRisk: false }, processName: 'notepad.exe' },
      {
        tool: 'batch',
        steps: [{ action: 'bridge_wait_dialog', ok: true, dialogKind: 'file_save', registeredArtifact: { id: 'art_doc2', basename: 'Report.txt' } }],
        nativeWindowHandle: '0x1A2B',
      },
    ]) {
      const clearedArt = buildDirtyEditReminder({
        steps: [
          editNotepadStep('*Report.txt - Notepad', '0x1A2B'),
          { tool: 'click', ok: true, ...saveSignal },
        ],
      });
      assert.equal(
        clearedArt,
        '',
        `artifact_saved signal (${JSON.stringify(saveSignal)}) must clear dirtyWindows, got: ${clearedArt}`,
      );
    }

    // 2e. Selective multi-window clearing: saving Notepad clears Notepad while preserving dirty Word window
    const selectiveMultiWindow = buildDirtyEditReminder({
      steps: [
        editNotepadStep('*Notes.txt - Notepad', '0x1A2B'),
        {
          tool: 'type_text',
          ok: true,
          windowTitle: '*Budget.docx - Word',
          processName: 'WINWORD.EXE',
          nativeWindowHandle: '0x3C4D',
        },
        {
          tool: 'keypress',
          ok: true,
          args: { keys: ['Control', 'Shift', 's'] },
          windowTitle: '*Notes.txt - Notepad',
          processName: 'notepad.exe',
          nativeWindowHandle: '0x1A2B',
        },
        {
          tool: 'click',
          ok: true,
          osDialogClosed: true,
          windowTitle: 'Save As',
          windowClass: '#32770',
          nativeWindowHandle: '0x5555',
        },
      ],
    });
    assert.match(selectiveMultiWindow, /Budget\.docx - Word/, `Saving Notepad must keep dirty Word reminder, got: ${selectiveMultiWindow}`);
    assert.equal(selectiveMultiWindow.includes('Notes.txt'), false, `Saving Notepad must remove Notepad from dirtyWindows, got: ${selectiveMultiWindow}`);

    // 2f. Negative guards: cancel/Escape, file_open dialog, and plain list_windows MUST NOT clear dirtyWindows
    const keptAfterEscapeCancel = buildDirtyEditReminder({
      steps: [
        editNotepadStep('*Notes.txt - Notepad', '0x1A2B'),
        { tool: 'keypress', ok: true, args: { keys: ['Control', 'Shift', 's'] }, nativeWindowHandle: '0x1A2B', processName: 'notepad.exe' },
        { tool: 'keypress', ok: true, args: { keys: ['Escape'] }, osDialogClosed: true, windowClass: '#32770', nativeWindowHandle: '0x5555' },
      ],
    });
    assert.match(keptAfterEscapeCancel, /\[UNSAVED: \*Notes\.txt - Notepad/, 'Escape cancel on Save As must NOT clear dirtyWindows');

    const keptAfterCancelProp = buildDirtyEditReminder({
      steps: [
        editNotepadStep('*Notes.txt - Notepad', '0x1A2B'),
        { tool: 'click', ok: true, osDialog: { kind: 'file_save', title: 'Save As' } },
        { tool: 'click', ok: true, osDialogClosed: true, disposition: 'cancel', elementName: 'Cancel' },
      ],
    });
    assert.match(keptAfterCancelProp, /\[UNSAVED: \*Notes\.txt - Notepad/, 'Cancel button on Save As must NOT clear dirtyWindows');

    const keptAfterFileOpenClose = buildDirtyEditReminder({
      steps: [
        editNotepadStep('*Notes.txt - Notepad', '0x1A2B'),
        { tool: 'click', ok: true, osDialog: { kind: 'file_open', title: 'Open' } },
        { tool: 'click', ok: true, osDialogClosed: true, processName: 'notepad.exe' },
      ],
    });
    assert.match(keptAfterFileOpenClose, /\[UNSAVED: \*Notes\.txt - Notepad/, 'Closing file_open dialog must NOT clear dirtyWindows');

    const keptAfterPlainListWindows = buildDirtyEditReminder({
      steps: [
        editNotepadStep('*Notes.txt - Notepad', '0x1A2B'),
        { tool: 'list_windows', ok: true, windows: [{ nativeWindowHandle: '0x1A2B', name: '*Notes.txt - Notepad' }] },
      ],
    });
    assert.match(keptAfterPlainListWindows, /\[UNSAVED: \*Notes\.txt - Notepad/, 'Plain list_windows without Save As must NOT clear dirtyWindows');

    // list_windows AFTER Ctrl+Shift+S / Save As confirms dialog closed -> clears Notepad
    const clearedAfterSaveAsAndListWindows = buildDirtyEditReminder({
      steps: [
        editNotepadStep('*Notes.txt - Notepad', '0x1A2B'),
        { tool: 'keypress', ok: true, args: { keys: ['Control', 'Shift', 's'] }, nativeWindowHandle: '0x1A2B', processName: 'notepad.exe' },
        { tool: 'list_windows', ok: true, windows: [{ nativeWindowHandle: '0x1A2B', name: 'Notes.txt - Notepad' }] },
      ],
    });
    assert.equal(clearedAfterSaveAsAndListWindows, '', 'list_windows confirming Save As dialog disappeared must clear dirtyWindows');

    // Subsequent edit after Save As closure re-dirties window
    const reDirtiedAfterSave = buildDirtyEditReminder({
      steps: [
        editNotepadStep('*Notes.txt - Notepad', '0x1A2B'),
        { tool: 'click', ok: true, osDialogClosed: true, ownerWindowHandle: '0x1A2B', processName: 'notepad.exe' },
        editNotepadStep('*Notes.txt - Notepad', '0x1A2B'),
      ],
    });
    assert.match(reDirtiedAfterSave, /\[UNSAVED: \*Notes\.txt - Notepad/, 'New edit after Save As must re-mark dirtyWindows');

    // 2g. Live installActivity end-to-end: Ctrl+Shift+S (redacted keys in describeArgs!) -> Save As closure clears dirtyWindows
    const h = makeActivityHarness('iter1-dirty.json');
    try {
      const agent = { session: { id: 'sess-save-as' }, phase: { kind: 'running', turn: 1 } };
      await h.runStep(agent, 'type_text', { text: 'important draft' }, {
        ok: true,
        deliveredTo: { title: 'Draft.txt - Notepad', processName: 'notepad.exe', nativeWindowHandle: '0x1A2B' },
      });
      assert.match(buildDirtyEditReminder(h.activity.getTurnTimeline('sess-save-as', 1)), /\[UNSAVED: Draft\.txt - Notepad/);

      await h.runStep(agent, 'keypress', { keys: ['Control', 'Shift', 's'], nativeWindowHandle: '0x1A2B' }, {
        ok: true,
        deliveredTo: { title: 'Draft.txt - Notepad', processName: 'notepad.exe', nativeWindowHandle: '0x1A2B' },
      });
      const tlMid = h.activity.getTurnTimeline('sess-save-as', 1);
      assert.equal(tlMid.steps[1].isSaveAsShortcut, true, 'installActivity must preserve isSaveAsShortcut despite describeArgs redaction of keys');
      assert.match(buildDirtyEditReminder(tlMid), /\[UNSAVED: Draft\.txt - Notepad/, 'Window stays dirty while Save As dialog is open');

      await h.runStep(agent, 'click', { nativeWindowHandle: '0x5555', elementId: 'uia:rt:1' }, {
        ok: true,
        deliveredTo: { title: 'Save As', processName: 'notepad.exe', nativeWindowHandle: '0x5555', className: '#32770' },
        osDialogClosed: true,
        event: 'artifact_saved',
        registeredArtifact: { id: 'art_save1', basename: 'Draft.txt', executableRisk: false },
      });
      const tlAfter = h.activity.getTurnTimeline('sess-save-as', 1);
      assert.equal(tlAfter.steps[2].artifactSaved, true);
      assert.equal(buildDirtyEditReminder(tlAfter), '', 'Live Save-As closure + artifact_saved must clear dirtyWindows completely');
    } finally {
      h.dispose();
    }

    results.dirtyWindowsSaveAsClearing = true;
  }

  console.log(JSON.stringify({ passed: true, suite: 'v7-iter1-activity', ...results }));
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
