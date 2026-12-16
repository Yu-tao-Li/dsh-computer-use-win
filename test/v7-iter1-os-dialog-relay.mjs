import assert from 'node:assert/strict';
import {
  BROWSER_OS_DIALOG_OPEN_CODE,
  NATIVE_DIALOG_EXECUTABLE_EXTENSIONS,
  NATIVE_DIALOG_PATH_DENIED_CODE,
  classifyOsDialogWindow,
  createActiveModalRelay,
  validateNativeDialogPath,
} from '../mcp/os-dialog-relay.mjs';
import { EXECUTABLE_OR_MACRO_EXTENSIONS } from '../mcp/artifact-bridge.mjs';

// ============================================================================
// 1. clearModal handle-targeted behavior & strict filter enforcement (B15 P2-4)
// ============================================================================
{
  let fakeNow = 1_760_000_000_000;
  const relay = createActiveModalRelay({ ttlMs: 120000, now: () => fakeNow });

  // 1a. Explicit dialogHandle strictly enforces supplied sessionId/browserTab/browserPid (fail-closed)
  relay.registerModal({
    dialogHandle: 0x3C4D,
    dialogKind: 'file_save',
    dialogTitle: '另存为',
    browserTab: 'web:t1',
    browserPid: 5000,
    ownerWindowHandle: 0x1A2B,
    sessionId: 'sess-A',
  });
  assert.equal(relay.checkTabWriteBlocked({ browserTab: 't1', browserPid: 5000 }).blocked, true);

  const rejectedDrifted = relay.clearModal({
    dialogHandle: 0x3C4D,
    browserTab: 'web:t999',
    browserPid: 9999,
  });
  assert.equal(rejectedDrifted.cleared, false);
  assert.equal(rejectedDrifted.clearedCount, 0);
  assert.deepEqual(rejectedDrifted.clearedHandles, []);
  assert.equal(relay.checkTabWriteBlocked({ browserTab: 't1', browserPid: 5000 }).blocked, true);

  const rejectedSession = relay.clearModal({
    dialogHandle: 0x3C4D,
    sessionId: 'sess-B',
  });
  assert.equal(rejectedSession.cleared, false);
  assert.equal(rejectedSession.clearedCount, 0);

  const clearedMatched = relay.clearModal({
    dialogHandle: 0x3C4D,
    browserTab: 'web:t1',
    browserPid: 5000,
    sessionId: 'sess-A',
  });
  assert.equal(clearedMatched.cleared, true);
  assert.equal(clearedMatched.clearedCount, 1);
  assert.deepEqual(clearedMatched.clearedHandles, [0x3C4D]);
  assert.deepEqual(relay.checkTabWriteBlocked({ browserTab: 't1', browserPid: 5000 }), { blocked: false });
  assert.equal(relay.shouldSuppressBrowserBringToFront({ browserTab: 't1', browserPid: 5000 }), false);

  // 1b. Modal registered with null browserTab/browserPid rejects mismatched filters, clears when omitted
  relay.registerModal({
    dialogHandle: 0x4D5E,
    dialogKind: 'file_open',
    dialogTitle: '打开',
    browserTab: null,
    browserPid: null,
  });
  const rejectedFromNull = relay.clearModal({
    dialogHandle: '0x4d5e',
    browserTab: 't1',
    tabId: 't1',
    browserPid: 4242,
  });
  assert.equal(rejectedFromNull.cleared, false);
  assert.equal(rejectedFromNull.clearedCount, 0);
  assert.equal(relay.listActive().length, 1);

  const clearedFromNull = relay.clearModal({
    dialogHandle: '0x4d5e',
  });
  assert.equal(clearedFromNull.cleared, true);
  assert.equal(clearedFromNull.clearedCount, 1);
  assert.deepEqual(clearedFromNull.clearedHandles, [0x4D5E]);
  assert.deepEqual(relay.listActive(), []);

  // 1c. Decimal string via hwnd alias rejects cross-session/mismatched owner, clears with matching filters
  relay.registerModal({
    dialogHandle: 0x5E6F,
    dialogKind: 'file_save',
    dialogTitle: 'Save As',
    browserTab: 'web:tab-alpha',
    browserPid: 6100,
    ownerWindowHandle: 0x1111,
    sessionId: 'sess-1',
  });
  const rejectedViaHwnd = relay.clearModal({
    hwnd: String(0x5E6F),
    ownerWindowHandle: 0x2222,
    sessionId: 'sess-2',
  });
  assert.equal(rejectedViaHwnd.cleared, false);
  assert.equal(rejectedViaHwnd.clearedCount, 0);
  assert.equal(relay.listActive().length, 1);

  const clearedViaHwnd = relay.clearModal({
    hwnd: String(0x5E6F),
    ownerWindowHandle: 0x1111,
    sessionId: 'sess-1',
  });
  assert.equal(clearedViaHwnd.cleared, true);
  assert.equal(clearedViaHwnd.clearedCount, 1);
  assert.deepEqual(clearedViaHwnd.clearedHandles, [0x5E6F]);

  // 1d. Explicit handle targets ONLY that modal: unmatched handle or mismatched filters never clear sibling modals
  relay.registerModal({
    dialogHandle: 0x6001,
    dialogKind: 'file_save',
    dialogTitle: 'Save As',
    browserTab: 't1',
    browserPid: 5000,
    sessionId: 'sess-A',
  });
  fakeNow += 100;
  relay.registerModal({
    dialogHandle: 0x6002,
    dialogKind: 'confirm_overwrite',
    dialogTitle: 'Confirm Save As',
    browserTab: 't1',
    browserPid: 5000,
    ownerWindowHandle: 0x6001,
    sessionId: 'sess-A',
  });

  const unmatchedHandle = relay.clearModal({
    dialogHandle: 0xDEAD,
    browserTab: 't1',
    browserPid: 5000,
  });
  assert.equal(unmatchedHandle.cleared, false);
  assert.equal(unmatchedHandle.clearedCount, 0);
  assert.equal(relay.listActive().length, 2);

  const rejectedChildDrifted = relay.clearModal({
    dialogHandle: 0x6002,
    browserTab: 'drifted-tab',
    browserPid: 9999,
  });
  assert.equal(rejectedChildDrifted.cleared, false);
  assert.equal(rejectedChildDrifted.clearedCount, 0);
  assert.equal(relay.listActive().length, 2);

  const clearedChildMatched = relay.clearModal({
    dialogHandle: 0x6002,
    browserTab: 't1',
    browserPid: 5000,
    sessionId: 'sess-A',
  });
  assert.equal(clearedChildMatched.cleared, true);
  assert.deepEqual(clearedChildMatched.clearedHandles, [0x6002]);
  assert.equal(relay.listActive().length, 1);
  assert.equal(relay.checkTabWriteBlocked({ browserTab: 't1' }).dialogHandle, 0x6001);

  relay.clearModal({ dialogHandle: 0x6001 });
  assert.equal(relay.listActive().length, 0);

  // 1e. Without explicit dialogHandle, AND-filtering across tab / pid / owner / session stays strict
  relay.registerModal({
    dialogHandle: 0x7001,
    dialogKind: 'file_open',
    dialogTitle: 'Open',
    browserTab: 't1',
    browserPid: 5000,
    ownerWindowHandle: 0xAA01,
    sessionId: 'sess-A',
  });
  relay.registerModal({
    dialogHandle: 0x7002,
    dialogKind: 'file_open',
    dialogTitle: 'Open',
    browserTab: 't2',
    browserPid: 5000,
    ownerWindowHandle: 0xAA02,
    sessionId: 'sess-B',
  });

  assert.equal(relay.clearModal({ browserTab: 't1', browserPid: 9999 }).cleared, false);
  assert.equal(relay.clearModal({ browserTab: 't1', sessionId: 'sess-B' }).cleared, false);
  assert.equal(relay.clearModal({ browserTab: 't1', ownerWindowHandle: 0xAA02 }).cleared, false);
  assert.equal(relay.listActive().length, 2);

  const exactAndClear = relay.clearModal({
    browserTab: 't1',
    browserPid: 5000,
    ownerWindowHandle: 0xAA01,
    sessionId: 'sess-A',
  });
  assert.equal(exactAndClear.cleared, true);
  assert.deepEqual(exactAndClear.clearedHandles, [0x7001]);
  assert.equal(relay.listActive().length, 1);
  assert.equal(relay.listActive()[0].dialogHandle, 0x7002);

  assert.equal(relay.clearModal({}).cleared, false);
  assert.equal(relay.listActive().length, 1);
}

// ============================================================================
// 2. registerModal preserves non-null metadata on same-handle refresh
// ============================================================================
{
  let fakeNow = 1_760_100_000_000;
  const relay = createActiveModalRelay({ ttlMs: 120000, now: () => fakeNow });

  const initial = relay.registerModal({
    dialogHandle: 0x8100,
    dialogKind: 'file_save',
    dialogTitle: '另存为',
    ownerWindowHandle: 0x1A2B,
    browserTab: 'web:t1',
    tabId: 'tab-42',
    targetId: 'CDP-TGT-1',
    browserPid: 6001,
    sessionId: 'sess-A',
  });
  assert.equal(initial.ownerWindowHandle, 0x1A2B);
  assert.equal(initial.browserTab, 'web:t1');
  assert.equal(initial.tabId, 'tab-42');
  assert.equal(initial.targetId, 'CDP-TGT-1');
  assert.equal(initial.sessionId, 'sess-A');
  assert.equal(initial.createdAt, 1_760_100_000_000);

  // 2a. Refresh same handle with null / blank fields must preserve existing metadata
  fakeNow += 4000;
  const refreshedNull = relay.registerModal({
    dialogHandle: '0x8100',
    dialogKind: '',
    dialogTitle: '',
    ownerWindowHandle: null,
    browserTab: null,
    tabId: null,
    targetId: null,
    browserPid: null,
    sessionId: null,
  });
  assert.equal(refreshedNull.ownerWindowHandle, 0x1A2B);
  assert.equal(refreshedNull.browserTab, 'web:t1');
  assert.equal(refreshedNull.tabId, 'tab-42');
  assert.equal(refreshedNull.targetId, 'CDP-TGT-1');
  assert.equal(refreshedNull.browserPid, 6001);
  assert.equal(refreshedNull.dialogKind, 'file_save');
  assert.equal(refreshedNull.dialogTitle, '另存为');
  assert.equal(refreshedNull.sessionId, 'sess-A');
  assert.equal(refreshedNull.createdAt, 1_760_100_000_000);
  assert.equal(refreshedNull.updatedAt, 1_760_100_004_000);
  assert.equal(refreshedNull.expiresAt, 1_760_100_124_000);

  // Preserved tab keys, owner handle, and session index must remain active
  assert.equal(relay.checkTabWriteBlocked({ browserTab: 't1' }).blocked, true);
  assert.equal(relay.checkTabWriteBlocked({ tabId: 'tab-42' }).blocked, true);
  assert.equal(relay.checkTabWriteBlocked({ targetId: 'CDP-TGT-1' }).blocked, true);
  assert.equal(relay.checkTabWriteBlocked({ ownerWindowHandle: 0x1A2B }).blocked, true);
  assert.equal(relay.checkTabWriteBlocked({ browserTab: 't1' }).code, BROWSER_OS_DIALOG_OPEN_CODE);
  assert.equal(relay.getActiveForSession('sess-A').length, 1);

  // 2b. Refresh with undefined (omitted) or invalid 0 handle also preserves existing metadata
  fakeNow += 1000;
  const refreshedOmitted = relay.registerModal({
    dialogHandle: 0x8100,
    ownerWindowHandle: 0,
  });
  assert.equal(refreshedOmitted.ownerWindowHandle, 0x1A2B);
  assert.equal(refreshedOmitted.browserTab, 'web:t1');
  assert.equal(refreshedOmitted.sessionId, 'sess-A');

  // 2c. Refresh with explicit NEW non-null values updates metadata cleanly
  fakeNow += 1000;
  const refreshedNew = relay.registerModal({
    dialogHandle: 0x8100,
    ownerWindowHandle: 0x2B3C,
    browserTab: 'web:t2',
    browserPid: 7002,
    dialogKind: 'confirm_overwrite',
    dialogTitle: '确认另存为',
    sessionId: 'sess-B',
  });
  assert.equal(refreshedNew.ownerWindowHandle, 0x2B3C);
  assert.equal(refreshedNew.browserTab, 'web:t2');
  assert.equal(refreshedNew.browserPid, 7002);
  assert.equal(refreshedNew.dialogKind, 'confirm_overwrite');
  assert.equal(refreshedNew.dialogTitle, '确认另存为');
  assert.equal(refreshedNew.sessionId, 'sess-B');
  assert.equal(relay.checkTabWriteBlocked({ browserTab: 't1' }).blocked, false);
  assert.equal(relay.checkTabWriteBlocked({ browserTab: 't2' }).blocked, true);
  assert.deepEqual(relay.getActiveForSession('sess-A'), []);
  assert.equal(relay.getActiveForSession('sess-B').length, 1);

  // 2d. Refresh specifying the same browserTab preserves existing tabId/targetId aliases
  relay.registerModal({
    dialogHandle: 0x8200,
    dialogKind: 'file_open',
    dialogTitle: 'Open',
    browserTab: 'web:t10',
    tabId: '10',
    targetId: 'target-10',
    ownerWindowHandle: 0x3333,
    sessionId: 'sess-C',
  });
  const sameTabRefresh = relay.registerModal({
    dialogHandle: 0x8200,
    browserTab: 't10',
  });
  assert.equal(sameTabRefresh.tabId, '10');
  assert.equal(sameTabRefresh.targetId, 'target-10');
  assert.equal(sameTabRefresh.ownerWindowHandle, 0x3333);
  assert.equal(sameTabRefresh.sessionId, 'sess-C');
  assert.equal(relay.checkTabWriteBlocked({ targetId: 'target-10' }).blocked, true);

  // 2e. Expired modal entry must NOT leak stale metadata into a fresh registration
  fakeNow += 120001;
  const freshAfterExpiry = relay.registerModal({
    dialogHandle: 0x8200,
    dialogKind: 'file_open',
  });
  assert.equal(freshAfterExpiry.ownerWindowHandle, null);
  assert.equal(freshAfterExpiry.browserTab, null);
  assert.equal(freshAfterExpiry.sessionId, null);
}

// ============================================================================
// 3. WinUI3 & controlType:'Window' confirm_overwrite recognition + guards
// ============================================================================
{
  // 3a. WinUIDesktopWin32WindowClass + controlType:'Window' English Confirm Save As
  const winUiEn = classifyOsDialogWindow(
    {
      className: 'WinUIDesktopWin32WindowClass',
      controlType: 'Window',
      title: 'Confirm Save As',
      processName: 'Notepad.exe',
      ownerWindowHandle: 40001,
    },
    [
      { controlType: 'Text', name: 'report.txt already exists. Do you want to replace it?' },
      { controlType: 'Button', automationId: 'PrimaryButton', name: 'Yes' },
      { controlType: 'Button', automationId: 'CloseButton', name: 'No' },
    ],
  );
  assert.equal(winUiEn.kind, 'confirm_overwrite');
  assert.equal(winUiEn.dialogFlavor, 'winui3_confirm_overwrite');
  assert.equal(winUiEn.standardWin32, false);
  assert.equal(winUiEn.isModal, true);
  assert.equal(winUiEn.requiresHumanHandoff, true);
  assert.equal(winUiEn.riskLevel, 'high');
  assert.equal(winUiEn.handoffReason, 'confirm_overwrite');
  assert.equal(winUiEn.recommendedControls.filenameInputId, null);
  assert.equal(winUiEn.recommendedControls.confirmButtonId, null);
  assert.equal(winUiEn.recommendedControls.cancelButtonId, 'CloseButton');
  assert.equal(winUiEn.matchedControls.overwriteConfirmButton.id, 'PrimaryButton');

  // 3b. WinUIDesktopWin32WindowClass + controlType:'Window' Chinese 确认另存为
  const winUiZh = classifyOsDialogWindow(
    {
      className: 'WinUIDesktopWin32WindowClass',
      controlType: 'Window',
      title: '确认另存为',
      processName: 'Notepad.exe',
    },
    [
      { controlType: 'Text', name: '汇总.txt 已存在。要替换它吗？' },
      { controlType: 'Button', automationId: 'btn_replace', name: '替换' },
      { controlType: 'Button', automationId: 'btn_cancel', name: '取消' },
    ],
  );
  assert.equal(winUiZh.kind, 'confirm_overwrite');
  assert.equal(winUiZh.requiresHumanHandoff, true);
  assert.equal(winUiZh.recommendedControls.confirmButtonId, null);
  assert.equal(winUiZh.recommendedControls.cancelButtonId, 'btn_cancel');
  assert.equal(winUiZh.matchedControls.overwriteConfirmButton.id, 'btn_replace');

  // 3c. WinUI3 in-process ContentDialog with generic app title + Text body alongside sibling Document
  const winUiInProcess = classifyOsDialogWindow(
    {
      className: 'WinUIDesktopWin32WindowClass',
      controlType: 'Window',
      title: '记事本',
      processName: 'Notepad.exe',
    },
    [
      { controlType: 'Document', name: 'Text Editor', value: 'plain document content' },
      { controlType: 'Text', name: 'draft.txt 已存在。要替换它吗？' },
      { controlType: 'Button', automationId: 'PrimaryButton', name: '覆盖文件' },
      { controlType: 'Button', automationId: 'SecondaryButton', name: '取消' },
    ],
  );
  assert.equal(winUiInProcess.kind, 'confirm_overwrite');
  assert.equal(winUiInProcess.requiresHumanHandoff, true);
  assert.equal(winUiInProcess.recommendedControls.confirmButtonId, null);
  assert.equal(winUiInProcess.recommendedControls.cancelButtonId, 'SecondaryButton');

  // 3d. WinUIDesktopWin32WindowClass shallow window-list entry (no controlType, empty children)
  const winUiShallow = classifyOsDialogWindow(
    {
      className: 'WinUIDesktopWin32WindowClass',
      title: 'Confirm Save As',
      processName: 'mspaint.exe',
    },
    [],
  );
  assert.equal(winUiShallow.kind, 'confirm_overwrite');
  assert.equal(winUiShallow.requiresHumanHandoff, true);
  assert.equal(winUiShallow.recommendedControls.confirmButtonId, null);
  assert.equal(winUiShallow.recommendedControls.cancelButtonId, null);

  // 3e. WinUI3 locale-neutral structural match (empty title + file_save / #32770 owner + Replace/Cancel)
  const winUiStructural = classifyOsDialogWindow(
    {
      className: 'WinUIDesktopWin32WindowClass',
      controlType: 'Window',
      title: '',
      ownerClassName: '#32770',
      ownerWindowHandle: 40002,
    },
    [
      { controlType: 'Button', automationId: 'PrimaryButton', name: 'Replace file' },
      { controlType: 'Button', automationId: 'CloseButton', name: 'Cancel' },
    ],
  );
  assert.equal(winUiStructural.kind, 'confirm_overwrite');
  assert.equal(winUiStructural.requiresHumanHandoff, true);
  assert.equal(winUiStructural.recommendedControls.confirmButtonId, null);
  assert.equal(winUiStructural.recommendedControls.cancelButtonId, 'CloseButton');

  // 3f. Generic controlType:'Window' (non-#32770, non-WinUI3 class) overwrite dialog
  const genericWindowOverwrite = classifyOsDialogWindow(
    {
      className: 'ApplicationFrameWindow',
      controlType: 'Window',
      title: 'File already exists',
      processName: 'Photos.exe',
    },
    [
      { controlType: 'Text', name: 'photo.png already exists. Do you want to replace it?' },
      { controlType: 'Button', automationId: 'ok_replace', name: 'Overwrite' },
      { controlType: 'Button', automationId: 'no_cancel', name: 'Cancel' },
    ],
  );
  assert.equal(genericWindowOverwrite.kind, 'confirm_overwrite');
  assert.equal(genericWindowOverwrite.requiresHumanHandoff, true);
  assert.equal(genericWindowOverwrite.recommendedControls.confirmButtonId, null);
  assert.equal(genericWindowOverwrite.recommendedControls.cancelButtonId, 'no_cancel');

  // 3g. Classic #32770 and controlType:'Dialog' remain intact
  const classic32770 = classifyOsDialogWindow(
    { className: '#32770', title: 'Confirm Save As', ownerClassName: '#32770' },
    [
      { controlType: 'Button', automationId: 'CommandButton_6', name: 'Yes' },
      { controlType: 'Button', automationId: 'CommandButton_7', name: 'No' },
    ],
  );
  assert.equal(classic32770.kind, 'confirm_overwrite');
  assert.equal(classic32770.recommendedControls.cancelButtonId, 'CommandButton_7');
  assert.equal(classic32770.dialogFlavor, undefined);

  const genericDialog = classifyOsDialogWindow(
    { className: 'CustomDialogClass', controlType: 'Dialog', title: '确认覆盖' },
    [
      { controlType: 'Button', automationId: 'yes_btn', name: '覆盖' },
      { controlType: 'Button', automationId: 'no_btn', name: '取消' },
    ],
  );
  assert.equal(genericDialog.kind, 'confirm_overwrite');
  assert.equal(genericDialog.requiresHumanHandoff, true);

  // 3h. False-positive guards for WinUI3 and controlType:'Window'
  // Document editor whose editable Document body mentions "already exists" must NOT trigger
  const notepadDocBody = classifyOsDialogWindow(
    {
      className: 'WinUIDesktopWin32WindowClass',
      controlType: 'Window',
      title: 'notes.txt - Notepad',
      processName: 'Notepad.exe',
    },
    [
      { controlType: 'Document', name: 'Text Editor', value: 'report.txt already exists. Do you want to replace it?' },
    ],
  );
  assert.equal(notepadDocBody.kind, 'none');

  // Main window explicitly flagged isMainWindow:true must NOT trigger
  const winUiMainFlagged = classifyOsDialogWindow(
    {
      className: 'WinUIDesktopWin32WindowClass',
      controlType: 'Window',
      title: 'Confirm Save As.txt - Notepad',
      isMainWindow: true,
    },
    [],
  );
  assert.equal(winUiMainFlagged.kind, 'none');

  // Main browser window with controlType:'Window' and overwrite phrase in page title must NOT trigger
  const browserMainWindow = classifyOsDialogWindow(
    {
      className: 'Chrome_WidgetWin_1',
      controlType: 'Window',
      title: 'Confirm Save As documentation - Google Chrome',
      processName: 'chrome.exe',
    },
    [],
  );
  assert.equal(browserMainWindow.kind, 'none');

  // WPS main window with controlType:'Window' must NOT trigger
  const wpsMainWindow = classifyOsDialogWindow(
    {
      className: 'Qt5QWindowIcon',
      controlType: 'Window',
      title: '确认另存为说明.docx - WPS 文字',
      processName: 'wps.exe',
    },
    [],
  );
  assert.equal(wpsMainWindow.kind, 'none');

  // WinUI3 PrintDialog must still classify as print_dialog
  const winUiPrint = classifyOsDialogWindow(
    {
      className: 'WinUIDesktopWin32WindowClass',
      controlType: 'Window',
      title: '打印',
      processName: 'PrintDialog.exe',
    },
    [],
  );
  assert.equal(winUiPrint.kind, 'print_dialog');

  // WinUI3 Find & Replace dialog must NOT trigger confirm_overwrite
  const winUiFindReplace = classifyOsDialogWindow(
    {
      className: 'WinUIDesktopWin32WindowClass',
      controlType: 'Window',
      title: 'Find and Replace',
      processName: 'Notepad.exe',
    },
    [
      { controlType: 'Edit', name: 'Find what' },
      { controlType: 'Edit', name: 'Replace with' },
      { controlType: 'Button', name: 'Replace' },
      { controlType: 'Button', name: 'Close' },
    ],
  );
  assert.equal(winUiFindReplace.kind, 'none');

  // Generic Yes/No dialog without overwrite text/title and without file-dialog owner must NOT trigger
  const winUiGenericYesNo = classifyOsDialogWindow(
    {
      className: 'WinUIDesktopWin32WindowClass',
      controlType: 'Window',
      title: 'Exit application',
      ownerWindowHandle: 99999,
      processName: 'MyApp.exe',
    },
    [
      { controlType: 'Text', name: 'Are you sure you want to exit?' },
      { controlType: 'Button', name: 'Yes' },
      { controlType: 'Button', name: 'No' },
    ],
  );
  assert.equal(winUiGenericYesNo.kind, 'none');
}

// ============================================================================
// 4. Dangerous extension blocklist parity (45 extensions: .ocx + .sys union)
// ============================================================================
{
  assert.ok(Object.isFrozen(NATIVE_DIALOG_EXECUTABLE_EXTENSIONS));
  const nativeSet = new Set(NATIVE_DIALOG_EXECUTABLE_EXTENSIONS);
  assert.equal(NATIVE_DIALOG_EXECUTABLE_EXTENSIONS.length, 45, 'NATIVE_DIALOG_EXECUTABLE_EXTENSIONS must have 45 extensions');
  assert.equal(
    nativeSet.size,
    NATIVE_DIALOG_EXECUTABLE_EXTENSIONS.length,
    'NATIVE_DIALOG_EXECUTABLE_EXTENSIONS must not contain duplicates',
  );
  assert.ok(nativeSet.has('.ocx'), 'NATIVE_DIALOG_EXECUTABLE_EXTENSIONS must include .ocx');
  assert.ok(nativeSet.has('.sys'), 'NATIVE_DIALOG_EXECUTABLE_EXTENSIONS must include .sys');

  // Every extension in artifact-bridge EXECUTABLE_OR_MACRO_EXTENSIONS must be blocked here too
  for (const ext of EXECUTABLE_OR_MACRO_EXTENSIONS) {
    assert.ok(
      nativeSet.has(ext),
      `NATIVE_DIALOG_EXECUTABLE_EXTENSIONS missing artifact-bridge extension ${ext}`,
    );
  }
  assert.equal(
    NATIVE_DIALOG_EXECUTABLE_EXTENSIONS.length,
    new Set([...EXECUTABLE_OR_MACRO_EXTENSIONS, '.ocx', '.sys']).size,
    'NATIVE_DIALOG_EXECUTABLE_EXTENSIONS must match the exact 45-extension union with artifact-bridge',
  );

  const roots = ['C:\\Users\\Alice\\Documents'];
  for (const target of [
    'C:\\Users\\Alice\\Documents\\activex.ocx',
    'C:\\Users\\Alice\\Documents\\ACTIVEX.OCX',
    'C:\\Users\\Alice\\Documents\\activex.ocx. ',
    'C:\\Users\\Alice\\Documents\\driver.sys',
    'C:\\Users\\Alice\\Documents\\DRIVER.SYS',
    'C:\\Users\\Alice\\Documents\\driver.sys...',
  ]) {
    for (const mode of ['open', 'save']) {
      const blocked = validateNativeDialogPath(target, { mode, allowedRoots: roots });
      assert.equal(blocked.ok, false, `must block ${target} in ${mode} mode`);
      assert.equal(blocked.code, NATIVE_DIALOG_PATH_DENIED_CODE);
      assert.equal(blocked.reason, 'executable_extension_blocked');
    }
  }

  for (const allowedTarget of [
    'C:\\Users\\Alice\\Documents\\activex.ocx',
    'C:\\Users\\Alice\\Documents\\driver.sys',
  ]) {
    const okRes = validateNativeDialogPath(allowedTarget, {
      mode: 'open',
      allowedRoots: roots,
      allowExecutable: true,
    });
    assert.equal(okRes.ok, true, `allowExecutable:true should permit ${allowedTarget}`);
  }
}

console.log('PASS v7-iter1-os-dialog-relay (clearModal handle priority, registerModal metadata preservation, WinUI3 confirm_overwrite, .ocx/.sys blocklist parity)');
