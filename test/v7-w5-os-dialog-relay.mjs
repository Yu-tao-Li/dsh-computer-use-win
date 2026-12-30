import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  OS_DIALOG_KINDS,
  BROWSER_OS_DIALOG_OPEN_CODE,
  NATIVE_DIALOG_PATH_DENIED_CODE,
  DEFAULT_MODAL_RELAY_TTL_MS,
  NATIVE_DIALOG_EXECUTABLE_EXTENSIONS,
  DEFAULT_BLOCKED_SYSTEM_DIRS,
  classifyOsDialogWindow,
  classifySaveDialogButton,
  classifySaveDialogAction,
  createActiveModalRelay,
  validateNativeDialogPath,
} from '../mcp/os-dialog-relay.mjs';

// ============================================================================
// 0. Exported constants contract
// ============================================================================
{
  assert.deepEqual(OS_DIALOG_KINDS, [
    'file_open',
    'file_save',
    'confirm_overwrite',
    'confirm_exit',
    'confirm_choice',
    'external_protocol',
    'print_dialog',
  ]);
  assert.ok(Object.isFrozen(OS_DIALOG_KINDS));
  assert.equal(BROWSER_OS_DIALOG_OPEN_CODE, 'BROWSER_OS_DIALOG_OPEN');
  assert.equal(NATIVE_DIALOG_PATH_DENIED_CODE, 'WCU_NATIVE_DIALOG_PATH_DENIED');
  assert.equal(DEFAULT_MODAL_RELAY_TTL_MS, 120000);
  assert.ok(Object.isFrozen(NATIVE_DIALOG_EXECUTABLE_EXTENSIONS));
  assert.ok(Object.isFrozen(DEFAULT_BLOCKED_SYSTEM_DIRS));
}

// ============================================================================
// 1. classifyOsDialogWindow: 5 native dialog classes + adversarial boundaries
// ============================================================================
{
  // 1a. file_open: modern IFileOpenDialog (#32770 + ID=1148 + competing ToolbarWindow32(1001))
  const openWin = {
    className: '#32770',
    title: '打开',
    processId: 4001,
    processName: 'chrome.exe',
    nativeWindowHandle: 10010,
  };
  const openChildren = [
    { className: 'ToolbarWindow32', controlType: 'ToolBar', controlId: 1001, automationId: '1001', name: '地址: C:\\Users\\Alice\\Downloads', nativeWindowHandle: 10011 },
    { className: 'DUIViewWndClassName', controlType: 'Pane', children: [
      { className: 'SHELLDLL_DefView', controlType: 'Pane' },
    ] },
    { className: 'ComboBoxEx32', controlType: 'ComboBox', controlId: 1148, automationId: '1148', children: [
      { className: 'Edit', controlType: 'Edit', controlId: 1148, automationId: '1148', name: '文件名(N):', nativeWindowHandle: 10012 },
    ] },
    { className: 'Button', controlType: 'Button', controlId: 1, automationId: '1', name: '打开(O)', nativeWindowHandle: 10013 },
    { className: 'Button', controlType: 'Button', controlId: 2, automationId: '2', name: '取消', nativeWindowHandle: 10014 },
  ];
  const openRes = classifyOsDialogWindow(openWin, openChildren);
  assert.equal(openRes.kind, 'file_open');
  assert.equal(openRes.isModal, true);
  assert.equal(openRes.requiresHumanHandoff, false);
  assert.deepEqual(openRes.recommendedControls, {
    filenameInputId: '1148',
    confirmButtonId: '1',
    cancelButtonId: '2',
  });
  assert.equal(openRes.matchedControls.filenameInput.nativeWindowHandle, 10012);
  assert.ok(openRes.reason.includes('1148'));

  // 1b. file_open: zero-locale structural recognition (Japanese title, no English/Chinese strings)
  const openJp = classifyOsDialogWindow(
    { className: '#32770', title: 'ファイルを開く' },
    [
      { className: 'ComboBoxEx32', controlId: 1148 },
      { className: 'Edit', controlId: 1148 },
      { className: 'Button', controlId: 1, name: '開く(O)' },
      { className: 'Button', controlId: 2, name: 'キャンセル' },
    ]
  );
  assert.equal(openJp.kind, 'file_open');
  assert.equal(openJp.isModal, true);
  assert.equal(openJp.requiresHumanHandoff, false);
  assert.equal(openJp.recommendedControls.filenameInputId, '1148');

  // 1c. file_open: raw Win32 EnumChildWindows where ComboBoxEx32(1148) wraps child Edit(1001)
  const openWin32Nested = classifyOsDialogWindow(
    { className: '#32770', title: 'Open' },
    [
      { className: 'ToolbarWindow32', controlId: 1001, name: 'Address: C:\\Work' },
      { className: 'ComboBoxEx32', controlId: 1148, children: [
        { className: 'ComboBox', controlId: 1148, children: [
          { className: 'Edit', controlId: 1001, nativeWindowHandle: 10025 },
        ] },
      ] },
      { className: 'Button', controlId: 1, name: '&Open' },
      { className: 'Button', controlId: 2, name: 'Cancel' },
    ]
  );
  assert.equal(openWin32Nested.kind, 'file_open');
  assert.equal(openWin32Nested.recommendedControls.filenameInputId, '1001');
  assert.equal(openWin32Nested.matchedControls.filenameInput.nativeWindowHandle, 10025);

  // 1d. file_open: Open button + named filename Edit (no 1148)
  const openByButton = classifyOsDialogWindow(
    { className: '#32770', title: '选择要上传的文件' },
    [
      { className: 'Edit', controlType: 'Edit', name: '文件名(N):', elementId: 'uia:rt:1-8' },
      { className: 'Button', controlType: 'Button', name: '打开(O)', controlId: 1 },
      { className: 'Button', controlType: 'Button', name: '取消', controlId: 2 },
    ]
  );
  assert.equal(openByButton.kind, 'file_open');
  assert.equal(openByButton.recommendedControls.filenameInputId, 'uia:rt:1-8');
  assert.equal(openByButton.recommendedControls.confirmButtonId, '1');

  // 1e. file_save: Vista+ IFileSaveDialog nested tree distinguishing FileNameControlHost Edit(1001)
  //     from Address Bar ToolbarWindow32(1001)
  const saveWin = {
    className: '#32770',
    title: '另存为',
    processId: 4001,
    processName: 'msedge.exe',
    nativeWindowHandle: 20010,
  };
  const saveNestedChildren = [
    {
      className: 'WorkerW',
      children: [
        {
          className: 'ReBarWindow32',
          children: [
            {
              className: 'ToolbarWindow32',
              controlType: 'ToolBar',
              controlId: 1001,
              automationId: '1001',
              name: '地址: C:\\Users\\Alice\\Documents',
              elementId: 'uia:addr:1001',
              nativeWindowHandle: 20011,
            },
          ],
        },
      ],
    },
    {
      className: 'DUIViewWndClassName',
      controlType: 'Pane',
      children: [
        {
          className: 'DirectUIHWND',
          controlType: 'Pane',
          children: [
            {
              className: 'FloatNotifySink',
              controlType: 'Pane',
              children: [
                {
                  className: 'ComboBox',
                  controlType: 'ComboBox',
                  automationId: 'FileNameControlHost',
                  name: '文件名(N):',
                  children: [
                    {
                      className: 'Edit',
                      controlType: 'Edit',
                      controlId: 1001,
                      automationId: '1001',
                      name: '文件名(N):',
                      elementId: 'uia:save-filename:1001',
                      nativeWindowHandle: 20012,
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
    { className: 'Button', controlType: 'Button', controlId: 1, automationId: '1', name: '保存(S)', nativeWindowHandle: 20013 },
    { className: 'Button', controlType: 'Button', controlId: 2, automationId: '2', name: '取消', nativeWindowHandle: 20014 },
  ];
  const saveRes = classifyOsDialogWindow(saveWin, saveNestedChildren);
  assert.equal(saveRes.kind, 'file_save');
  assert.equal(saveRes.isModal, true);
  assert.equal(saveRes.requiresHumanHandoff, false);
  assert.deepEqual(saveRes.recommendedControls, {
    filenameInputId: '1001',
    confirmButtonId: '1',
    cancelButtonId: '2',
  });
  assert.equal(saveRes.matchedControls.filenameInput.elementId, 'uia:save-filename:1001');
  assert.equal(saveRes.matchedControls.filenameInput.nativeWindowHandle, 20012);
  assert.equal(saveRes.matchedControls.filenameInput.className, 'Edit');
  assert.notEqual(saveRes.matchedControls.filenameInput.nativeWindowHandle, 20011);

  // 1f. file_save: flat controls list with competing ToolbarWindow32(1001) BEFORE Edit(1001)
  const saveFlatRes = classifyOsDialogWindow(
    { className: '#32770', title: 'Save As' },
    [
      { className: 'ToolbarWindow32', controlId: 1001, name: 'Address: C:\\Work', nativeWindowHandle: 21001 },
      { className: 'Edit', controlId: 1001, parentAutomationId: 'FileNameControlHost', parentClassName: 'FloatNotifySink', name: 'File name:', nativeWindowHandle: 21002 },
      { className: 'Button', controlId: 1, name: '&Save' },
      { className: 'Button', controlId: 2, name: 'Cancel' },
    ]
  );
  assert.equal(saveFlatRes.kind, 'file_save');
  assert.equal(saveFlatRes.recommendedControls.filenameInputId, '1001');
  assert.equal(saveFlatRes.matchedControls.filenameInput.nativeWindowHandle, 21002);

  // 1g. Adversarial: #32770 with ONLY ToolbarWindow32(1001) MUST NEVER return filenameInputId === '1001'
  const truncatedSave = classifyOsDialogWindow(
    { className: '#32770', title: '另存为' },
    [
      { className: 'DUIViewWndClassName' },
      { className: 'ToolbarWindow32', controlType: 'ToolBar', controlId: 1001, automationId: '1001', name: '地址: C:\\Work', nativeWindowHandle: 22001 },
      { className: 'Button', controlId: 1, name: '保存(S)' },
      { className: 'Button', controlId: 2, name: '取消' },
    ]
  );
  assert.equal(truncatedSave.kind, 'file_save');
  assert.equal(truncatedSave.recommendedControls.filenameInputId, null);
  assert.equal(truncatedSave.matchedControls.filenameInput, null);

  // 1h. file_save: legacy GetSaveFileName with ID=1152 + Save/保存 button
  const legacySave = classifyOsDialogWindow(
    { className: '#32770', title: '导出数据' },
    [
      { className: 'SHELLDLL_DefView' },
      { className: 'Edit', controlId: 1152, name: '文件名(N):', nativeWindowHandle: 23001 },
      { className: 'Button', controlId: 1, name: '保存(S)' },
      { className: 'Button', controlId: 2, name: '取消' },
    ]
  );
  assert.equal(legacySave.kind, 'file_save');
  assert.equal(legacySave.isModal, true);
  assert.equal(legacySave.requiresHumanHandoff, false);
  assert.deepEqual(legacySave.recommendedControls, {
    filenameInputId: '1152',
    confirmButtonId: '1',
    cancelButtonId: '2',
  });

  // 1i. Adversarial: "Save Print Output As" (#32770 with FileNameControlHost -> Edit(1001)) is file_save, NOT print_dialog
  const printToPdfSave = classifyOsDialogWindow(
    { className: '#32770', title: '将打印输出另存为' },
    [
      { className: 'ToolbarWindow32', controlId: 1001, name: '地址: C:\\Docs' },
      { className: 'Edit', controlId: 1001, parentAutomationId: 'FileNameControlHost', name: '文件名(N):' },
      { className: 'Button', controlId: 1, name: '保存(S)' },
      { className: 'Button', controlId: 2, name: '取消' },
    ]
  );
  assert.equal(printToPdfSave.kind, 'file_save');
  assert.equal(printToPdfSave.recommendedControls.filenameInputId, '1001');

  // 1j. confirm_overwrite: English "Confirm Save As" with CommandButton_6/7 -> MUST require human handoff, confirmButtonId null
  const overwriteEn = classifyOsDialogWindow(
    { className: '#32770', title: 'Confirm Save As', ownerWindowHandle: 20010, ownerClassName: '#32770' },
    [
      { className: 'DirectUIHWND', children: [
        { controlType: 'Text', name: 'report.xlsx already exists. Do you want to replace it?' },
        { controlType: 'Button', automationId: 'CommandButton_6', name: 'Yes' },
        { controlType: 'Button', automationId: 'CommandButton_7', name: 'No' },
      ] },
    ]
  );
  assert.equal(overwriteEn.kind, 'confirm_overwrite');
  assert.equal(overwriteEn.isModal, true);
  assert.equal(overwriteEn.requiresHumanHandoff, true);
  assert.equal(overwriteEn.recommendedControls.filenameInputId, null);
  assert.equal(overwriteEn.recommendedControls.confirmButtonId, null);
  assert.equal(overwriteEn.recommendedControls.cancelButtonId, 'CommandButton_7');
  assert.equal(overwriteEn.matchedControls.overwriteConfirmButton.id, 'CommandButton_6');

  // 1k. confirm_overwrite: Chinese "确认另存为" with CommandButton_6/7
  const overwriteZh = classifyOsDialogWindow(
    { className: '#32770', title: '确认另存为', ownerWindowHandle: 20010 },
    [
      { controlType: 'Text', name: 'Q4报表.xlsx 已存在。要替换它吗？' },
      { controlType: 'Button', automationId: 'CommandButton_6', name: '是(Y)' },
      { controlType: 'Button', automationId: 'CommandButton_7', name: '否(N)' },
    ]
  );
  assert.equal(overwriteZh.kind, 'confirm_overwrite');
  assert.equal(overwriteZh.isModal, true);
  assert.equal(overwriteZh.requiresHumanHandoff, true);
  assert.equal(overwriteZh.recommendedControls.confirmButtonId, null);
  assert.equal(overwriteZh.recommendedControls.cancelButtonId, 'CommandButton_7');

  // 1l. A nested Yes/No pair does not prove that No cancels a file operation.
  const choiceStructural = classifyOsDialogWindow(
    { className: '#32770', title: '', ownerClassName: '#32770', ownerWindowHandle: 20010 },
    [
      { controlType: 'Button', automationId: 'CommandButton_6', name: 'はい' },
      { controlType: 'Button', automationId: 'CommandButton_7', name: 'いいえ' },
    ]
  );
  assert.equal(choiceStructural.kind, 'confirm_choice');
  assert.equal(choiceStructural.requiresHumanHandoff, true);
  assert.equal(choiceStructural.recommendedControls.confirmButtonId, null);
  assert.equal(choiceStructural.recommendedControls.cancelButtonId, null);
  for (const [body, kind] of [
    [[], 'confirm_choice'],
    [['Keep personal settings?'], 'confirm_choice'],
    [['是否保留个人设置？'], 'confirm_choice'],
    [['Exit setup?', 'Your changes will be discarded.'], 'confirm_choice'],
    [['退出并删除数据？'], 'confirm_choice'],
    [['Do you want to replace it and delete your old settings?'], 'confirm_choice'],
    [['是否覆盖原有设置并退出？'], 'confirm_choice'],
    [['file.txt already exists.', 'Keep personal settings?'], 'confirm_choice'],
    [['Are you sure you want to quit Setup?'], 'confirm_exit'],
    [['确定要退出安装程序吗？'], 'confirm_exit'],
  ]) {
    const win = { className: '#32770', title: 'Setup', dialogMeta: { kind: 'confirm_choice', ownerHwnd: 21 } };
    const yes = { controlType: 'Button', automationId: '6', name: 'Yes' };
    const no = { controlType: 'Button', automationId: '7', name: 'No' };
    const cls = classifyOsDialogWindow(win, [...body.map(name => ({ controlType: 'Text', name })), yes, no]);
    assert.equal(cls.kind, kind, body.join(' '));
    assert.equal(cls.recommendedControls.cancelButtonId, null);
    for (const btn of [yes, no]) {
      const verdict = classifySaveDialogButton(btn, cls);
      assert.equal(verdict.requiresHumanHandoff, true);
      assert.equal(verdict.shouldRegisterArtifact, false);
    }
    for (const key of ['Escape', 'Enter']) {
      const result = classifySaveDialogAction({ action: 'keypress', args: { keys: [key] }, dialogClassification: cls });
      assert.equal(result.requiresHumanHandoff, true);
    }
    const relay = createActiveModalRelay();
    relay.registerModal({ dialogHandle: 22, dialogKind: kind, ownerWindowHandle: 21, sessionId: 'choice' });
    assert.equal(relay.getImmediateHandoffModal({ parentDialogHandle: 21, sessionId: 'choice' })?.canonicalKind, kind);
  }

  // 1m. external_protocol: Chinese Chrome/Edge prompts (WeChat / Feishu / DingTalk / Zoom / VS Code)
  for (const title of [
    '要打开微信吗？',
    '要打开 飞书 吗？',
    '要打开 钉钉 吗？',
    '要打开 Zoom Meetings 吗？',
    '要打开 VS Code 吗？',
  ]) {
    const extRes = classifyOsDialogWindow(
      { className: 'Chrome_WidgetWin_1', title, processName: 'chrome.exe' },
      [
        { controlType: 'Text', name: 'https://portal.example.com 想打开此应用。' },
        { controlType: 'Button', automationId: 'open_ext', name: '打开' },
        { controlType: 'Button', automationId: 'cancel_ext', name: '取消' },
      ]
    );
    assert.equal(extRes.kind, 'external_protocol', `expected external_protocol for ${title}`);
    assert.equal(extRes.isModal, true);
    assert.equal(extRes.requiresHumanHandoff, true);
    assert.equal(extRes.riskLevel, 'high');
    assert.equal(extRes.recommendedControls.confirmButtonId, null, 'must never recommend auto-clicking Open');
    assert.equal(extRes.recommendedControls.cancelButtonId, 'cancel_ext');
  }

  // 1n. external_protocol: English "Open .* application" and generic Chrome_WidgetWin with protocol hint
  const extEn = classifyOsDialogWindow(
    { className: 'Chrome_WidgetWin_1', title: 'Open Zoom Meetings application', processName: 'msedge.exe' },
    [
      { controlType: 'Text', name: 'https://zoom.us wants to open this application.' },
      { controlType: 'Button', name: 'Open Zoom Meetings' },
      { controlType: 'Button', automationId: 'cancel_btn', name: 'Cancel' },
    ]
  );
  assert.equal(extEn.kind, 'external_protocol');
  assert.equal(extEn.isModal, true);
  assert.equal(extEn.requiresHumanHandoff, true);
  assert.equal(extEn.recommendedControls.confirmButtonId, null);
  assert.equal(extEn.recommendedControls.cancelButtonId, 'cancel_btn');

  const extSchemeOnly = classifyOsDialogWindow(
    { className: 'Chrome_WidgetWin_1', title: '', processName: 'chrome.exe' },
    [
      { controlType: 'Text', name: 'Allow site to launch weixin://dl/chat?id=123' },
      { controlType: 'Button', name: '打开微信' },
      { controlType: 'Button', automationId: 'btn_cancel', name: '取消' },
    ]
  );
  assert.equal(extSchemeOnly.kind, 'external_protocol');
  assert.equal(extSchemeOnly.requiresHumanHandoff, true);
  assert.equal(extSchemeOnly.detectedProtocol, 'weixin:');
  assert.equal(extSchemeOnly.recommendedControls.confirmButtonId, null);

  // 1o. print_dialog: classic #32770 Print, browser Print Preview, and UWP PrintDialog
  const printClassic = classifyOsDialogWindow(
    { className: '#32770', title: '打印', processName: 'chrome.exe' },
    [
      { className: 'ComboBox', controlId: 1139, name: '打印机名称' },
      { className: 'Button', controlId: 1, name: '打印' },
      { className: 'Button', controlId: 2, name: '取消' },
    ]
  );
  assert.equal(printClassic.kind, 'print_dialog');
  assert.equal(printClassic.isModal, true);
  assert.equal(printClassic.requiresHumanHandoff, true);
  assert.equal(printClassic.recommendedControls.confirmButtonId, null);
  assert.equal(printClassic.recommendedControls.cancelButtonId, '2');

  const printPreview = classifyOsDialogWindow(
    { className: 'Chrome_WidgetWin_1', title: '打印预览', processName: 'chrome.exe' },
    [
      { controlType: 'Text', name: '目标打印机' },
      { controlType: 'Button', name: '打印' },
      { controlType: 'Button', automationId: 'print_cancel', name: '取消' },
    ]
  );
  assert.equal(printPreview.kind, 'print_dialog');
  assert.equal(printPreview.isModal, true);
  assert.equal(printPreview.requiresHumanHandoff, true);
  assert.equal(printPreview.recommendedControls.cancelButtonId, 'print_cancel');

  const printUwp = classifyOsDialogWindow(
    { className: 'ApplicationFrameWindow', title: 'Print', processName: 'PrintDialog.exe' },
    []
  );
  assert.equal(printUwp.kind, 'print_dialog');
  assert.equal(printUwp.isModal, true);

  // 1p. False-positive guards: normal main browser tabs and regular app windows must NOT match
  const mainTabExtTitle = classifyOsDialogWindow(
    { className: 'Chrome_WidgetWin_1', title: 'Open VS Code application guide - Google Chrome', processName: 'chrome.exe' },
    []
  );
  assert.equal(mainTabExtTitle.kind, 'none');
  assert.equal(mainTabExtTitle.isModal, false);

  const mainTabZhTitle = classifyOsDialogWindow(
    { className: 'Chrome_WidgetWin_1', title: '要打开微信吗？ - 讨论 - Google Chrome', processName: 'chrome.exe' },
    []
  );
  assert.equal(mainTabZhTitle.kind, 'none');
  assert.equal(mainTabZhTitle.isModal, false);

  const mainTabPrintTitle = classifyOsDialogWindow(
    { className: 'Chrome_WidgetWin_1', title: 'Print - MDN Web Docs - Google Chrome', processName: 'chrome.exe' },
    []
  );
  assert.equal(mainTabPrintTitle.kind, 'none');
  assert.equal(mainTabPrintTitle.isModal, false);

  const regularApp = classifyOsDialogWindow({ className: 'Notepad', title: 'notes.txt - Notepad' }, []);
  assert.equal(regularApp.kind, 'none');
  assert.equal(regularApp.isModal, false);

  const invalidWin = classifyOsDialogWindow(null);
  assert.equal(invalidWin.kind, 'none');
  assert.equal(invalidWin.isModal, false);
}

// ============================================================================
// 2. createActiveModalRelay: focus mutex, write block, reconcile, TTL, session
// ============================================================================
{
  let fakeNow = 1_700_000_000_000;
  const relay = createActiveModalRelay({ ttlMs: 120000, now: () => fakeNow });

  // Initially unlocked
  assert.equal(relay.shouldSuppressBrowserBringToFront({ browserTab: 't1', browserPid: 5000 }), false);
  assert.deepEqual(relay.checkTabWriteBlocked({ browserTab: 't1' }), { blocked: false });
  assert.deepEqual(relay.getActiveForSession('sess-A'), []);

  // Missing dialogHandle must throw
  assert.throws(() => relay.registerModal({ browserTab: 't1' }), /INVALID_MODAL_RELAY/);

  // Register file_open modal on tab t1 (pid 5000, session sess-A)
  const reg1 = relay.registerModal({
    browserTab: 'web:t1',
    browserPid: 5000,
    dialogHandle: 0x3C4D,
    dialogKind: 'file_open',
    dialogTitle: '打开',
    ownerWindowHandle: 0x1A2B,
    sessionId: 'sess-A',
  });
  assert.equal(reg1.active, true);
  assert.equal(reg1.dialogHandle, 0x3C4D);
  assert.equal(reg1.dialogKind, 'file_open');

  // Suppress bringToFront for same tab & sibling tab in same browser process (unless separate ownerWindowHandle)
  assert.equal(relay.shouldSuppressBrowserBringToFront({ browserTab: 't1' }), true);
  assert.equal(relay.shouldSuppressBrowserBringToFront({ browserTab: 'web:T1' }), true);
  assert.equal(relay.shouldSuppressBrowserBringToFront({ browserTab: 't2', browserPid: 5000 }), true);
  assert.equal(relay.shouldSuppressBrowserBringToFront({ browserTab: 't2', browserPid: 5000, ownerWindowHandle: 0x9999 }), false);
  assert.equal(relay.shouldSuppressBrowserBringToFront({ browserPid: 5000 }), true);
  // Unrelated browser tab / process is NOT suppressed
  assert.equal(relay.shouldSuppressBrowserBringToFront({ browserTab: 't9', browserPid: 9999 }), false);
  assert.equal(relay.shouldSuppressBrowserBringToFront({ browserTab: 't9' }), false);

  // checkTabWriteBlocked returns BROWSER_OS_DIALOG_OPEN for same tab & unknown-tab same PID, but does not lock unrelated sibling tab
  const block1 = relay.checkTabWriteBlocked({ browserTab: 't1' });
  assert.equal(block1.blocked, true);
  assert.equal(block1.code, 'BROWSER_OS_DIALOG_OPEN');
  assert.equal(block1.dialogHandle, 0x3C4D);
  assert.equal(block1.dialogKind, 'file_open');
  assert.equal(block1.suggestedAction, 'handle_os_dialog_on_desktop');
  assert.equal(block1.requiresHumanHandoff, false);

  const blockSibling = relay.checkTabWriteBlocked({ browserTab: 't2', browserPid: 5000 });
  assert.equal(blockSibling.blocked, false);

  const blockUnknownTabSamePid = relay.checkTabWriteBlocked({ browserPid: 5000 });
  assert.equal(blockUnknownTabSamePid.blocked, true);
  assert.equal(blockUnknownTabSamePid.code, 'BROWSER_OS_DIALOG_OPEN');
  assert.equal(blockUnknownTabSamePid.dialogHandle, 0x3C4D);

  const otherTabOk = relay.checkTabWriteBlocked({ browserTab: 't9', browserPid: 9999 });
  assert.deepEqual(otherTabOk, { blocked: false });

  // Nested confirm_overwrite child modal on same tab takes precedence in newest-first order
  fakeNow += 500;
  relay.registerModal({
    browserTab: 't1',
    browserPid: 5000,
    dialogHandle: 0x3C4E,
    dialogKind: 'confirm_overwrite',
    dialogTitle: '确认另存为',
    ownerWindowHandle: 0x3C4D,
    sessionId: 'sess-A',
  });

  const blockTop = relay.checkTabWriteBlocked({ browserTab: 't1' });
  assert.equal(blockTop.blocked, true);
  assert.equal(blockTop.dialogHandle, 0x3C4E);
  assert.equal(blockTop.dialogKind, 'confirm_overwrite');
  assert.equal(blockTop.suggestedAction, 'human_handoff_required');
  assert.equal(blockTop.requiresHumanHandoff, true);

  // Working Anchor v2 consumption via getActiveForSession
  const sessActive = relay.getActiveForSession('sess-A');
  assert.equal(sessActive.length, 2);
  assert.equal(sessActive[0].kind, 'confirm_overwrite');
  assert.equal(sessActive[0].handle, 0x3C4E);
  assert.equal(sessActive[1].kind, 'file_open');
  assert.equal(sessActive[1].handle, 0x3C4D);
  assert.deepEqual(relay.getActiveForSession('sess-B'), []);

  // Empty clearModal({}) must not wipe active locks
  assert.equal(relay.clearModal({}).cleared, false);
  assert.equal(relay.getActiveForSession('sess-A').length, 2);

  // Clearing only child modal keeps parent file_open modal locked
  const clearChild = relay.clearModal({ dialogHandle: '0x3c4e', browserTab: 't1' });
  assert.equal(clearChild.cleared, true);
  assert.equal(clearChild.clearedCount, 1);
  assert.equal(relay.checkTabWriteBlocked({ browserTab: 't1' }).dialogHandle, 0x3C4D);

  // reconcileLiveWindows: when handle is still present (hex string or window object), keep lock
  const recKeep = relay.reconcileLiveWindows([
    { nativeWindowHandle: 0x1A2B },
    { nativeWindowHandle: 0x3C4D },
  ]);
  assert.equal(recKeep.releasedCount, 0);
  assert.equal(recKeep.remainingCount, 1);
  assert.equal(relay.shouldSuppressBrowserBringToFront({ browserTab: 't1' }), true);

  // reconcileLiveWindows: dialog closed (handle vanished from live windows) -> auto-release lock!
  const recClosed = relay.reconcileLiveWindows([0x1A2B, 0x9999]);
  assert.equal(recClosed.releasedCount, 1);
  assert.deepEqual(recClosed.releasedHandles, [0x3C4D]);
  assert.equal(recClosed.remainingCount, 0);
  assert.equal(relay.shouldSuppressBrowserBringToFront({ browserTab: 't1', browserPid: 5000 }), false);
  assert.deepEqual(relay.checkTabWriteBlocked({ browserTab: 't1', browserPid: 5000 }), { blocked: false });
  assert.deepEqual(relay.getActiveForSession('sess-A'), []);

  // external_protocol & print_dialog suggestedAction + automatic TTL expiry
  relay.registerModal({
    browserTab: 't3',
    browserPid: 7000,
    dialogHandle: 70001,
    dialogKind: 'external_protocol',
    dialogTitle: '要打开微信吗？',
    sessionId: 'sess-B',
  });
  const extBlock = relay.checkTabWriteBlocked({ browserTab: 't3' });
  assert.equal(extBlock.blocked, true);
  assert.equal(extBlock.code, 'BROWSER_OS_DIALOG_OPEN');
  assert.equal(extBlock.suggestedAction, 'human_handoff_required');
  assert.equal(extBlock.requiresHumanHandoff, true);

  relay.registerModal({
    browserTab: 't4',
    browserPid: 7001,
    dialogHandle: 70002,
    dialogKind: 'print_dialog',
    dialogTitle: '打印',
    sessionId: 'sess-C',
  });
  assert.equal(relay.checkTabWriteBlocked({ browserTab: 't4' }).suggestedAction, 'handle_or_cancel_os_print_dialog');

  // Advance clock past TTL (120000 ms) -> automatic release
  fakeNow += 120001;
  assert.equal(relay.shouldSuppressBrowserBringToFront({ browserTab: 't3', browserPid: 7000 }), false);
  assert.deepEqual(relay.checkTabWriteBlocked({ browserTab: 't3' }), { blocked: false });
  assert.deepEqual(relay.getActiveForSession('sess-B'), []);
  assert.deepEqual(relay.listActive(), []);

  // reconcileLiveWindows ignores null/invalid input without wiping active locks
  relay.registerModal({
    browserTab: 't5',
    browserPid: 8000,
    dialogHandle: 80001,
    dialogKind: 'file_save',
    dialogTitle: '另存为',
    sessionId: 'sess-D',
  });
  assert.equal(relay.reconcileLiveWindows(null).remainingCount, 1);
  assert.equal(relay.clearModal({ browserTab: 't5' }).clearedCount, 1);
  assert.equal(relay.listActive().length, 0);
}

// ============================================================================
// 3. validateNativeDialogPath: lexical + adversarial + real Windows junctions
// ============================================================================
{
  const roots = ['C:\\Users\\Alice\\Documents', 'D:\\Workspace\\Exports'];

  // 3a. Valid open & save paths with normalization (forward slashes, lowercase drive, single dot)
  const validOpen = validateNativeDialogPath('c:/Users/Alice/Documents/./Q4/report.pdf', {
    mode: 'open',
    allowedRoots: roots,
  });
  assert.equal(validOpen.ok, true);
  assert.equal(validOpen.normalizedPath, 'C:\\Users\\Alice\\Documents\\Q4\\report.pdf');
  assert.equal(validOpen.withinAllowedRoots, true);
  assert.equal(validOpen.extension, '.pdf');
  assert.equal(validOpen.code, null);

  const validSave = validateNativeDialogPath('D:\\Workspace\\Exports\\summary.xlsx', {
    mode: 'save',
    allowedRoots: roots,
  });
  assert.equal(validSave.ok, true);
  assert.equal(validSave.withinAllowedRoots, true);
  assert.equal(validSave.extension, '.xlsx');

  // 3b. Directory traversal (..) blocked before normalization
  for (const badPath of [
    'C:\\Users\\Alice\\Documents\\..\\secret.txt',
    'C:/Users/Alice/Documents/sub/../../Windows/win.ini',
    'C:\\Users\\Alice\\Documents\\..',
    'C:\\Users\\Alice\\Documents\\...\\a.txt',
  ]) {
    const r = validateNativeDialogPath(badPath, { mode: 'open', allowedRoots: roots });
    assert.equal(r.ok, false, `must block traversal: ${badPath}`);
    assert.equal(r.code, NATIVE_DIALOG_PATH_DENIED_CODE);
    assert.equal(r.reason, 'path_traversal');
  }

  // 3c. NTFS Alternate Data Streams (ADS) blocked
  for (const adsPath of [
    'C:\\Users\\Alice\\Documents\\report.txt:hidden.exe',
    'C:\\Users\\Alice\\Documents\\report.txt:Zone.Identifier:$DATA',
    'C:\\Users\\Alice\\Documents\\folder:stream\\report.pdf',
    'C:\\Users\\Alice\\Documents\\report.txt:',
  ]) {
    const r = validateNativeDialogPath(adsPath, { mode: 'open', allowedRoots: roots });
    assert.equal(r.ok, false, `must block ADS: ${adsPath}`);
    assert.equal(r.reason, 'ntfs_ads_blocked');
  }

  // 3d. UNC network shares & device namespaces blocked by default
  for (const uncPath of [
    '\\\\fileserver\\share\\report.pdf',
    '//192.168.1.50/share/report.pdf',
    'file://evil-host/share/report.pdf',
  ]) {
    const r = validateNativeDialogPath(uncPath, { mode: 'open' });
    assert.equal(r.ok, false, `must block UNC: ${uncPath}`);
    assert.equal(r.reason, 'unc_path_blocked');
  }

  for (const devPath of [
    '\\\\?\\C:\\Users\\Alice\\Documents\\report.pdf',
    '\\\\?\\UNC\\fileserver\\share\\report.pdf',
    '\\\\.\\pipe\\secret',
    '\\??\\C:\\Windows\\win.ini',
  ]) {
    const r = validateNativeDialogPath(devPath, { mode: 'open', allowUnc: true });
    assert.equal(r.ok, false, `must block device namespace: ${devPath}`);
    assert.equal(r.reason, 'device_namespace_blocked');
  }

  // Explicit allowUnc: true allows valid UNC inside allowedRoots, still enforces traversal/ADS/executable
  const uncFsOps = {
    lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true }),
    realpathSync: p => p,
  };
  const uncAllowed = validateNativeDialogPath('\\\\fileserver\\share\\reports\\q4.pdf', {
    mode: 'open',
    allowUnc: true,
    allowedRoots: ['\\\\fileserver\\share\\reports'],
    fsOps: uncFsOps,
  });
  assert.equal(uncAllowed.ok, true);
  assert.equal(uncAllowed.isUnc, true);
  assert.equal(uncAllowed.normalizedPath, '\\\\fileserver\\share\\reports\\q4.pdf');

  assert.equal(
    validateNativeDialogPath('\\\\fileserver\\share\\reports\\..\\secret.pdf', {
      mode: 'open',
      allowUnc: true,
      allowedRoots: ['\\\\fileserver\\share'],
      fsOps: uncFsOps,
    }).reason,
    'path_traversal'
  );
  assert.equal(
    validateNativeDialogPath('\\\\fileserver\\share\\reports\\drop.bat', {
      mode: 'open',
      allowUnc: true,
      allowedRoots: ['\\\\fileserver\\share'],
      fsOps: uncFsOps,
    }).reason,
    'executable_extension_blocked'
  );

  // 3e. Windows sensitive system & Startup persistence directories blocked (both open & save, even with allowExecutable: true)
  const sensitiveTargets = [
    'C:\\Windows\\win.ini',
    'C:\\Windows\\System32\\drivers\\etc\\hosts',
    'C:\\Windows\\SysWOW64\\config.txt',
    'C:\\Program Files\\Vendor\\app.cfg',
    'C:\\Program Files (x86)\\Vendor\\app.cfg',
    'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\StartUp\\boot.txt',
    'C:\\Users\\Alice\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\run.txt',
    'D:/Users/Bob/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup/hello.txt',
    'C:\\Users\\Alice\\AppData\\Roaming\\Microsoft\\Credentials\\blob.dat',
    'C:\\Users\\Alice\\.ssh\\id_ed25519',
  ];
  for (const target of sensitiveTargets) {
    for (const mode of ['open', 'save']) {
      const r = validateNativeDialogPath(target, { mode, allowExecutable: true });
      assert.equal(r.ok, false, `must block sensitive system path (${mode}): ${target}`);
      assert.equal(r.reason, 'blocked_system_directory');
    }
  }

  // Segment-boundary check: C:\WindowsBackup is NOT blocked by C:\Windows
  const nonSystemBoundary = validateNativeDialogPath('C:\\WindowsBackup\\notes.txt', {
    mode: 'open',
    allowedRoots: ['C:\\WindowsBackup'],
  });
  assert.equal(nonSystemBoundary.ok, true);

  // Custom blockedSystemDirs
  const customBlocked = validateNativeDialogPath('E:\\PrivateVault\\keys.txt', {
    mode: 'save',
    blockedSystemDirs: ['E:\\PrivateVault'],
    allowedRoots: ['E:\\'],
  });
  assert.equal(customBlocked.ok, false);
  assert.equal(customBlocked.reason, 'blocked_system_directory');

  // 3f. Executable & script extensions blocked when !allowExecutable (including trailing dot/space evasion)
  for (const exePath of [
    'C:\\Users\\Alice\\Documents\\setup.exe',
    'C:\\Users\\Alice\\Documents\\script.ps1',
    'C:\\Users\\Alice\\Documents\\run.bat',
    'C:\\Users\\Alice\\Documents\\launch.cmd',
    'C:\\Users\\Alice\\Documents\\macro.vbs',
    'C:\\Users\\Alice\\Documents\\helper.js',
    'C:\\Users\\Alice\\Documents\\link.lnk',
    'C:\\Users\\Alice\\Documents\\sheet.xlsm',
    'C:\\Users\\Alice\\Documents\\invoice.pdf.exe',
    'C:\\Users\\Alice\\Documents\\tricky.bat. ',
    'C:\\Users\\Alice\\Documents\\tricky.exe...',
  ]) {
    const rOpen = validateNativeDialogPath(exePath, { mode: 'open', allowedRoots: roots });
    assert.equal(rOpen.ok, false, `must block executable in open mode: ${exePath}`);
    assert.equal(rOpen.reason, 'executable_extension_blocked');

    const rSave = validateNativeDialogPath(exePath, { mode: 'save', allowedRoots: roots });
    assert.equal(rSave.ok, false, `must block executable in save mode: ${exePath}`);
    assert.equal(rSave.reason, 'executable_extension_blocked');
  }

  // Explicitly enabling allowExecutable permits non-system allowedRoots script
  const exeAllowed = validateNativeDialogPath('C:\\Users\\Alice\\Documents\\build.ps1', {
    mode: 'open',
    allowedRoots: roots,
    allowExecutable: true,
  });
  assert.equal(exeAllowed.ok, true);

  // 3g. allowedRoots containment & prefix boundary check
  assert.equal(
    validateNativeDialogPath('C:\\Users\\Alice\\DocumentsEvil\\report.pdf', {
      mode: 'open',
      allowedRoots: ['C:\\Users\\Alice\\Documents'],
    }).reason,
    'outside_allowed_roots'
  );
  assert.equal(
    validateNativeDialogPath('C:\\Users\\Alice\\Documents\\report.pdf', {
      mode: 'open',
      allowedRoots: [],
    }).reason,
    'outside_allowed_roots'
  );

  // 3h. Control chars, wildcards, reserved device names, relative paths, trailing-slash directory
  assert.equal(validateNativeDialogPath('C:\\Users\\Alice\\Documents\\a\0b.txt').reason, 'control_characters_blocked');
  assert.equal(validateNativeDialogPath('C:\\Users\\Alice\\Documents\\*.pdf').reason, 'wildcard_not_allowed');
  assert.equal(validateNativeDialogPath('C:\\Users\\Alice\\Documents\\CON.txt').reason, 'reserved_device_name');
  assert.equal(validateNativeDialogPath('C:\\Users\\Alice\\Documents\\NUL').reason, 'reserved_device_name');
  assert.equal(validateNativeDialogPath('report.pdf').reason, 'relative_path_not_allowed');
  assert.equal(validateNativeDialogPath('C:report.pdf').reason, 'relative_path_not_allowed');
  assert.equal(validateNativeDialogPath('C:\\Users\\Alice\\Documents\\').reason, 'directory_not_allowed');
  assert.equal(validateNativeDialogPath('C:\\').reason, 'invalid_file_path');
  assert.equal(validateNativeDialogPath('C:\\Users\\Alice\\Documents\\a.txt', { mode: 'delete' }).reason, 'invalid_mode');

  // 3i. Injected fsOps: leaf symlink, reparse point, and indirect realpath escape to System32
  const leafSymlinkRes = validateNativeDialogPath('C:\\Users\\Alice\\Documents\\link.pdf', {
    mode: 'open',
    allowedRoots: roots,
    fsOps: {
      lstatSync: () => ({ isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false }),
      realpathSync: p => p,
    },
  });
  assert.equal(leafSymlinkRes.ok, false);
  assert.equal(leafSymlinkRes.reason, 'symlink_or_junction_blocked');

  const reparsePointRes = validateNativeDialogPath('C:\\Users\\Alice\\Documents\\reparse.pdf', {
    mode: 'open',
    allowedRoots: roots,
    fsOps: {
      lstatSync: () => ({ isSymbolicLink: () => false, isReparsePoint: true, isDirectory: () => false, isFile: () => true }),
      realpathSync: p => p,
    },
  });
  assert.equal(reparsePointRes.ok, false);
  assert.equal(reparsePointRes.reason, 'symlink_or_junction_blocked');

  const realpathEscapeRes = validateNativeDialogPath('C:\\Users\\Alice\\Documents\\escaped.txt', {
    mode: 'open',
    allowedRoots: roots,
    fsOps: {
      lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true }),
      realpathSync: p => (p.toLowerCase().endsWith('escaped.txt') ? 'C:\\Windows\\System32\\drivers\\etc\\hosts' : p),
    },
  });
  assert.equal(realpathEscapeRes.ok, false);
  assert.equal(realpathEscapeRes.reason, 'blocked_system_directory');

  const realpathDivergeNoRoots = validateNativeDialogPath('C:\\Users\\Alice\\Documents\\alias.txt', {
    mode: 'open',
    fsOps: {
      lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true }),
      realpathSync: p => (p.toLowerCase().endsWith('alias.txt') ? 'C:\\Users\\Alice\\OtherDir\\real.txt' : p),
    },
  });
  assert.equal(realpathDivergeNoRoots.ok, false);
  assert.equal(realpathDivergeNoRoots.reason, 'symlink_or_junction_blocked');

  // 3j. Real Windows filesystem test: regular file succeeds in os.tmpdir(), while real
  //     directory junctions (both outside-escaping and inside-root) are blocked!
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wcu-os-dialog-relay-'));
  try {
    const allowedDir = path.join(tmpRoot, 'allowed');
    const outsideDir = path.join(tmpRoot, 'outside');
    const innerSubDir = path.join(allowedDir, 'real_sub');
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(innerSubDir, { recursive: true });

    const goodFile = path.join(allowedDir, 'report.csv');
    const outsideFile = path.join(outsideDir, 'secret.txt');
    const innerFile = path.join(innerSubDir, 'nested.txt');
    fs.writeFileSync(goodFile, 'col1,col2\n1,2\n', 'utf8');
    fs.writeFileSync(outsideFile, 'confidential', 'utf8');
    fs.writeFileSync(innerFile, 'nested', 'utf8');

    const escapingJunction = path.join(allowedDir, 'junc_escape');
    const internalJunction = path.join(allowedDir, 'junc_inner');
    fs.symlinkSync(outsideDir, escapingJunction, 'junction');
    fs.symlinkSync(innerSubDir, internalJunction, 'junction');

    // Regular file inside allowedDir (under AppData\Local\Temp) must PASS
    const realGood = validateNativeDialogPath(goodFile, {
      mode: 'open',
      allowedRoots: [allowedDir],
      requireExisting: true,
    });
    assert.equal(realGood.ok, true);
    assert.equal(realGood.withinAllowedRoots, true);

    // Existing directory passed as file path must FAIL
    const realDirFail = validateNativeDialogPath(innerSubDir, {
      mode: 'open',
      allowedRoots: [allowedDir],
    });
    assert.equal(realDirFail.ok, false);
    assert.equal(realDirFail.reason, 'directory_not_allowed');

    // File accessed through real Windows directory junction escaping allowedDir -> BLOCKED in open & save
    const viaEscapeOpen = validateNativeDialogPath(path.join(escapingJunction, 'secret.txt'), {
      mode: 'open',
      allowedRoots: [allowedDir],
    });
    assert.equal(viaEscapeOpen.ok, false);
    assert.equal(viaEscapeOpen.reason, 'symlink_or_junction_blocked');

    const viaEscapeSave = validateNativeDialogPath(path.join(escapingJunction, 'new_file.txt'), {
      mode: 'save',
      allowedRoots: [allowedDir],
    });
    assert.equal(viaEscapeSave.ok, false);
    assert.equal(viaEscapeSave.reason, 'symlink_or_junction_blocked');

    // File accessed through real Windows directory junction pointing INSIDE allowedDir -> STILL BLOCKED
    const viaInnerOpen = validateNativeDialogPath(path.join(internalJunction, 'nested.txt'), {
      mode: 'open',
      allowedRoots: [allowedDir],
    });
    assert.equal(viaInnerOpen.ok, false);
    assert.equal(viaInnerOpen.reason, 'symlink_or_junction_blocked');

    // requireExisting: true in open mode rejects missing file
    const missingFile = validateNativeDialogPath(path.join(allowedDir, 'missing.csv'), {
      mode: 'open',
      allowedRoots: [allowedDir],
      requireExisting: true,
    });
    assert.equal(missingFile.ok, false);
    assert.equal(missingFile.reason, 'file_not_found');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

console.log('PASS v7-w5-os-dialog-relay (5-class OS dialog classifier, ActiveModalRelay focus lock, #32770 path fence)');
