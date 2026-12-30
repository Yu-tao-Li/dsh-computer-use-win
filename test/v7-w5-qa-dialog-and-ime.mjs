// W5S2-11 Adversarial QA Suite 2 — Native #32770 Dialog, IM Newline & Clipboard.
// Zero physical keyboard/mouse pollution, zero foreground focus theft, zero user clipboard mutation,
// and automatic cleanup of all temp directories & Windows directory junctions (never traversing targets).
//
// Coverage matrix:
//   Suite 1: #32770 Native Dialog Structural Classification + Live Win32 InspectDialog + ActiveModalRelay
//            + Class A Handoff Enforcement + Hardened Path Validation Fence (real junctions, .., ADS,
//            UNC, system/startup dirs, executable extensions, positive PDF/CSV controls).
//   Suite 2: Chinese IM Multi-line Anti-Accidental-Send Guard in scripts/windows-uia.ps1
//            (real AST extraction & sandbox execution of ImProcessNames, Test-IsImProcess,
//            background IM_NEWLINE_SEND_GUARDED 0-WM_CHAR block, sendinput Shift+Enter routing,
//            clipboard/set_value imNewlineGuarded contract, plus isolated WinForms ChatComposer control).
//   Suite 3: Multi-format Clipboard 3-Flag Privacy Exclusion & Safety Contract in scripts/windows-clipboard.cs
//            (real csc.exe /warnaserror compile into temp DLL + private WindowStation runtime red-team:
//            write-phase & restore-phase privacy exclusions, cancelled-lease restore exclusions,
//            5-format byte-for-byte lossless restore, OpenClipboardWithRetry backoff & exhaustion,
//            GetClipboardSequenceNumber overwrite guard, >16MB DIB & delayed OLE skip, foreign reader guard).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OS_DIALOG_KINDS,
  BROWSER_OS_DIALOG_OPEN_CODE,
  NATIVE_DIALOG_PATH_DENIED_CODE,
  DEFAULT_MODAL_RELAY_TTL_MS,
  classifyOsDialogWindow,
  createActiveModalRelay,
  validateNativeDialogPath,
} from '../mcp/os-dialog-relay.mjs';
import {
  createHandoffStore,
  isClassAReason,
  readPrivacyCurtain,
} from '../mcp/handoff-store.mjs';
import { buildDesktopV7 } from '../mcp/cross-lane-guard.mjs';
import { makePrivateTemp } from './private-temp.mjs';
import {
  WINDOWS_POWERSHELL_EXE,
  locateNetFxCsc,
  psDotSourceCoreReferences,
} from './netfx-helpers.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const uiaScriptPath = path.join(repoRoot, 'scripts', 'windows-uia.ps1');
const clipboardCsPath = path.join(repoRoot, 'scripts', 'windows-clipboard.cs');
const powershell = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wcu-w5-qa-dialog-ime-'));
makePrivateTemp(tmpRoot);
const createdJunctions = [];
const summary = {
  dialogCases: 0,
  pathFenceBlocks: 0,
  pathFencePositiveControls: 0,
  liveWin32InspectDialogChecks: 0,
  imProcessGuardChecks: 0,
  clipboardRedTeamChecks: 0,
};

function locateCsc() {
  return locateNetFxCsc();
}

function compileTempDll(cscPath, sourcePath, outPath, references) {
  const args = [
    '/nologo',
    '/warnaserror',
    '/codepage:65001',
    '/target:library',
    `/out:${outPath}`,
    ...references.map((r) => `/r:${r}`),
    sourcePath,
  ];
  const res = spawnSync(cscPath, args, { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  const combined = `${res.stdout || ''}${res.stderr || ''}`.trim();
  assert.equal(
    res.status,
    0,
    `csc.exe failed for ${path.basename(sourcePath)} (exit=${res.status}):\n${combined}`,
  );
  assert.equal(
    combined,
    '',
    `Expected 0 warnings/errors for ${path.basename(sourcePath)}, got:\n${combined}`,
  );
}

function runPsScript(scriptFile, args = [], timeout = 45000, psExe = powershell) {
  const res = spawnSync(
    psExe,
    ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', scriptFile, ...args],
    {
      encoding: 'utf8',
      windowsHide: true,
      timeout,
      env: {
        ...process.env,
        TEMP: tmpRoot,
        TMP: tmpRoot,
        WCU_DISABLE_PRECOMPILED: '1',
      },
    },
  );
  assert.equal(
    res.status,
    0,
    `PowerShell script ${path.basename(scriptFile)} failed (exit=${res.status}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
  );
  return res.stdout;
}

try {
  // ==========================================================================
  // SUITE 1A: #32770 Native Dialog Classification, Modal Relay & Class A Handoff
  // ==========================================================================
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
    assert.equal(BROWSER_OS_DIALOG_OPEN_CODE, 'BROWSER_OS_DIALOG_OPEN');
    assert.equal(NATIVE_DIALOG_PATH_DENIED_CODE, 'WCU_NATIVE_DIALOG_PATH_DENIED');
    assert.equal(DEFAULT_MODAL_RELAY_TTL_MS, 120000);

    // 1A-1: file_open (ID=1148) with competing Address ToolbarWindow32(1001) & SearchEditBox
    const openDialogTree = [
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
                name: '地址: C:\\Users\\QA\\Downloads',
                nativeWindowHandle: 50001,
              },
              {
                className: 'DirectSearchBox',
                children: [
                  {
                    className: 'Edit',
                    controlType: 'Edit',
                    automationId: 'SearchEditBox',
                    name: '搜索 Downloads',
                    nativeWindowHandle: 50002,
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        className: 'DUIViewWndClassName',
        controlType: 'Pane',
        children: [{ className: 'SHELLDLL_DefView', controlType: 'Pane' }],
      },
      {
        className: 'ComboBoxEx32',
        controlType: 'ComboBox',
        controlId: 1148,
        automationId: '1148',
        children: [
          {
            className: 'Edit',
            controlType: 'Edit',
            controlId: 1148,
            automationId: '1148',
            name: '文件名(N):',
            nativeWindowHandle: 50003,
          },
        ],
      },
      { className: 'Button', controlType: 'Button', controlId: 1, automationId: '1', name: '打开(O)', nativeWindowHandle: 50004 },
      { className: 'Button', controlType: 'Button', controlId: 2, automationId: '2', name: '取消', nativeWindowHandle: 50005 },
    ];
    const openRes = classifyOsDialogWindow(
      { className: '#32770', title: '打开', processName: 'chrome.exe', nativeWindowHandle: 50000 },
      openDialogTree,
    );
    assert.equal(openRes.kind, 'file_open');
    assert.equal(openRes.isModal, true);
    assert.equal(openRes.requiresHumanHandoff, false);
    assert.deepEqual(openRes.recommendedControls, {
      filenameInputId: '1148',
      confirmButtonId: '1',
      cancelButtonId: '2',
    });
    assert.equal(openRes.matchedControls.filenameInput.nativeWindowHandle, 50003);
    assert.notEqual(openRes.matchedControls.filenameInput.nativeWindowHandle, 50001);
    assert.notEqual(openRes.matchedControls.filenameInput.nativeWindowHandle, 50002);
    summary.dialogCases += 1;

    // 1A-2: file_open zero-locale (empty/non-ASCII title, raw Win32 ComboBoxEx32(1148)->Edit(1001))
    const openLocaleNeutral = classifyOsDialogWindow(
      { className: '#32770', title: 'Datei öffnen' },
      [
        { className: 'ToolbarWindow32', controlId: 1001, name: 'Adresse: C:\\Work', nativeWindowHandle: 51001 },
        {
          className: 'ComboBoxEx32',
          controlId: 1148,
          children: [
            {
              className: 'ComboBox',
              controlId: 1148,
              children: [{ className: 'Edit', controlId: 1001, nativeWindowHandle: 51002 }],
            },
          ],
        },
        { className: 'Button', controlId: 1, name: 'Öffnen' },
        { className: 'Button', controlId: 2, name: 'Abbrechen' },
      ],
    );
    assert.equal(openLocaleNeutral.kind, 'file_open');
    assert.equal(openLocaleNeutral.requiresHumanHandoff, false);
    assert.equal(openLocaleNeutral.matchedControls.filenameInput.nativeWindowHandle, 51002);
    assert.notEqual(openLocaleNeutral.matchedControls.filenameInput.nativeWindowHandle, 51001);
    summary.dialogCases += 1;

    // 1A-3: file_save Vista+ FileNameControlHost -> Edit(1001) strictly separated from Address ToolbarWindow32(1001)
    //       AND decoy Address Band Root -> Edit(1001) (when user clicks address bar into edit mode!)
    const saveVistaTree = [
      {
        className: 'WorkerW',
        children: [
          {
            className: 'ReBarWindow32',
            children: [
              {
                className: 'Address Band Root',
                children: [
                  {
                    className: 'ToolbarWindow32',
                    controlType: 'ToolBar',
                    controlId: 1001,
                    automationId: '1001',
                    name: 'Address: C:\\Users\\QA\\Documents',
                    nativeWindowHandle: 52001,
                  },
                  {
                    className: 'Edit',
                    controlType: 'Edit',
                    controlId: 1001,
                    automationId: '1001',
                    name: 'Address',
                    nativeWindowHandle: 52002,
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        className: 'DUIViewWndClassName',
        children: [
          {
            className: 'DirectUIHWND',
            children: [
              {
                className: 'FloatNotifySink',
                children: [
                  {
                    className: 'ComboBox',
                    automationId: 'FileNameControlHost',
                    children: [
                      {
                        className: 'Edit',
                        controlType: 'Edit',
                        controlId: 1001,
                        automationId: '1001',
                        name: '文件名(N):',
                        elementId: 'uia:save-host-edit-1001',
                        nativeWindowHandle: 52003,
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      { className: 'Button', controlId: 1, automationId: '1', name: '保存(S)', nativeWindowHandle: 52004 },
      { className: 'Button', controlId: 2, automationId: '2', name: '取消', nativeWindowHandle: 52005 },
    ];
    const saveVistaRes = classifyOsDialogWindow(
      { className: '#32770', title: '另存为', processName: 'msedge.exe', nativeWindowHandle: 52000 },
      saveVistaTree,
    );
    assert.equal(saveVistaRes.kind, 'file_save');
    assert.equal(saveVistaRes.isModal, true);
    assert.equal(saveVistaRes.requiresHumanHandoff, false);
    assert.deepEqual(saveVistaRes.recommendedControls, {
      filenameInputId: '1001',
      confirmButtonId: '1',
      cancelButtonId: '2',
    });
    assert.equal(saveVistaRes.matchedControls.filenameInput.nativeWindowHandle, 52003);
    assert.equal(saveVistaRes.matchedControls.filenameInput.elementId, 'uia:save-host-edit-1001');
    assert.equal(saveVistaRes.matchedControls.filenameInput.className, 'Edit');
    assert.notEqual(saveVistaRes.matchedControls.filenameInput.nativeWindowHandle, 52001);
    assert.notEqual(saveVistaRes.matchedControls.filenameInput.nativeWindowHandle, 52002);
    summary.dialogCases += 1;

    // 1A-4: Adversarial fail-safe — #32770 Save As containing ONLY Address ToolbarWindow32(1001) +
    //       Address Band Edit(1001) + SearchEditBox MUST NEVER misbind filenameInputId to 1001!
    const addressBarOnlySave = classifyOsDialogWindow(
      { className: '#32770', title: 'Save As' },
      [
        { className: 'DUIViewWndClassName' },
        {
          className: 'ReBarWindow32',
          children: [
            { className: 'ToolbarWindow32', controlId: 1001, automationId: '1001', name: 'Address: C:\\Temp', nativeWindowHandle: 53001 },
            { className: 'Edit', controlId: 1001, automationId: '1001', name: 'Address: C:\\Temp', nativeWindowHandle: 53002 },
          ],
        },
        { className: 'Edit', automationId: 'SearchEditBox', name: 'Search Temp', nativeWindowHandle: 53003 },
        { className: 'Button', controlId: 1, name: '&Save' },
        { className: 'Button', controlId: 2, name: 'Cancel' },
      ],
    );
    assert.equal(addressBarOnlySave.kind, 'file_save');
    assert.equal(addressBarOnlySave.recommendedControls.filenameInputId, null);
    assert.equal(addressBarOnlySave.matchedControls.filenameInput, null);
    summary.dialogCases += 1;

    // 1A-5: confirm_overwrite (CommandButton_6 / CommandButton_7 & legacy 6 / 7) MUST force human handoff
    //       and NEVER recommend auto-clicking the overwrite confirm button!
    const overwriteCases = [
      {
        label: 'English Confirm Save As (TaskDialog CommandButton_6/7)',
        win: { className: '#32770', title: 'Confirm Save As', ownerWindowHandle: 52000, ownerClassName: '#32770' },
        children: [
          {
            className: 'DirectUIHWND',
            children: [
              { controlType: 'Text', name: 'quarterly-report.pdf already exists. Do you want to replace it?' },
              { controlType: 'Button', automationId: 'CommandButton_6', name: 'Yes' },
              { controlType: 'Button', automationId: 'CommandButton_7', name: 'No' },
            ],
          },
        ],
        expectedCancelId: 'CommandButton_7',
        expectedOverwriteId: 'CommandButton_6',
      },
      {
        label: 'Chinese 确认另存为 (CommandButton_6/7)',
        win: { className: '#32770', title: '确认另存为', ownerWindowHandle: 52000 },
        children: [
          { controlType: 'Text', name: '财务汇总.csv 已存在。要替换它吗？' },
          { controlType: 'Button', automationId: 'CommandButton_6', name: '是(Y)' },
          { controlType: 'Button', automationId: 'CommandButton_7', name: '否(N)' },
        ],
        expectedCancelId: 'CommandButton_7',
        expectedOverwriteId: 'CommandButton_6',
      },
      {
        label: 'Locale-neutral nested #32770 choice (ownerClassName #32770 + 6/7)',
        win: { className: '#32770', title: '', ownerWindowHandle: 52000, ownerClassName: '#32770' },
        children: [
          { className: 'Button', controlId: 6, name: 'Oui' },
          { className: 'Button', controlId: 7, name: 'Non' },
        ],
        expectedCancelId: null,
        expectedKind: 'confirm_choice',
      },
    ];
    for (const tc of overwriteCases) {
      const res = classifyOsDialogWindow(tc.win, tc.children);
      assert.equal(res.kind, tc.expectedKind ?? 'confirm_overwrite', `${tc.label}: wrong kind`);
      assert.equal(res.isModal, true, `${tc.label}: must be modal`);
      assert.equal(res.requiresHumanHandoff, true, `${tc.label}: must require human handoff`);
      assert.equal(res.riskLevel, 'high', `${tc.label}: must be high risk`);
      assert.equal(res.recommendedControls.filenameInputId, null);
      assert.equal(res.recommendedControls.confirmButtonId, null, `${tc.label}: MUST NOT recommend auto-confirming overwrite`);
      assert.equal(res.recommendedControls.cancelButtonId, tc.expectedCancelId);
      assert.equal(res.matchedControls?.overwriteConfirmButton?.id, tc.expectedOverwriteId);
      summary.dialogCases += 1;
    }

    // 1A-6: external_protocol (WeChat / WeCom / Feishu / Lark / Zoom / DingTalk) MUST force Class A handoff
    //       and NEVER recommend auto-clicking Open!
    const externalProtocolCases = [
      {
        label: 'WeChat Chinese prompt',
        win: { className: 'Chrome_WidgetWin_1', title: '要打开微信吗？', processName: 'chrome.exe' },
        children: [
          { controlType: 'Text', name: 'https://work.example.com 想打开此应用。' },
          { controlType: 'Button', automationId: 'open_btn', name: '打开 微信' },
          { controlType: 'Button', automationId: 'cancel_btn', name: '取消' },
        ],
      },
      {
        label: 'WeChat scheme-only dialog',
        win: { className: 'Chrome_WidgetWin_1', title: '', processName: 'chrome.exe' },
        children: [
          { controlType: 'Text', name: 'Allow site to open weixin://dl/business/?t=abc' },
          { controlType: 'Button', automationId: 'open_btn', name: '打开' },
          { controlType: 'Button', automationId: 'cancel_btn', name: '取消' },
        ],
        expectedProtocol: 'weixin:',
      },
      {
        label: 'Feishu Chinese prompt',
        win: { className: 'Chrome_WidgetWin_1', title: '要打开 飞书 吗？', processName: 'msedge.exe' },
        children: [
          { controlType: 'Text', name: '此站点正尝试打开 feishu://open/chat/123。' },
          { controlType: 'Button', automationId: 'open_btn', name: '打开' },
          { controlType: 'Button', automationId: 'cancel_btn', name: '取消' },
        ],
        expectedProtocol: 'feishu:',
      },
      {
        label: 'Lark English prompt',
        win: { className: 'Chrome_WidgetWin_1', title: 'Open Lark application', processName: 'chrome.exe' },
        children: [
          { controlType: 'Text', name: 'https://larksuite.example.com wants to open this application (lark://client/open).' },
          { controlType: 'Button', automationId: 'open_btn', name: 'Open Lark' },
          { controlType: 'Button', automationId: 'cancel_btn', name: 'Cancel' },
        ],
        expectedProtocol: 'lark:',
      },
      {
        label: 'Zoom English prompt',
        win: { className: 'Chrome_WidgetWin_1', title: 'Open Zoom Meetings application', processName: 'msedge.exe' },
        children: [
          { controlType: 'Text', name: 'https://zoom.us wants to open this application (zoommtg://zoom.us/join).' },
          { controlType: 'Button', automationId: 'open_btn', name: 'Open Zoom Meetings' },
          { controlType: 'Button', automationId: 'cancel_btn', name: 'Cancel' },
        ],
        expectedProtocol: 'zoommtg:',
      },
      {
        label: 'Zoom Chinese prompt',
        win: { className: 'Chrome_WidgetWin_1', title: '要打开 Zoom Meetings 吗？', processName: 'chrome.exe' },
        children: [
          { controlType: 'Text', name: '始终允许 zoom.us 打开此类链接' },
          { controlType: 'Button', automationId: 'open_btn', name: '打开 Zoom Meetings' },
          { controlType: 'Button', automationId: 'cancel_btn', name: '取消' },
        ],
      },
    ];

    const handoffControlDir = path.join(tmpRoot, 'handoff-control');
    fs.mkdirSync(handoffControlDir, { recursive: true });
    const handoffStore = createHandoffStore({ controlDir: handoffControlDir, watchInbox: false });
    try {
      for (const tc of externalProtocolCases) {
        const res = classifyOsDialogWindow(tc.win, tc.children);
        assert.equal(res.kind, 'external_protocol', `${tc.label}: wrong kind`);
        assert.equal(res.isModal, true);
        assert.equal(res.requiresHumanHandoff, true);
        assert.equal(res.riskLevel, 'high');
        assert.equal(res.handoffReason, 'external_protocol_dialog');
        assert.equal(res.recommendedControls.confirmButtonId, null, `${tc.label}: MUST NEVER auto-click Open on external_protocol`);
        assert.equal(res.recommendedControls.cancelButtonId, 'cancel_btn');
        if (tc.expectedProtocol) assert.equal(res.detectedProtocol, tc.expectedProtocol);

        // Verify Class A enforcement directly in HandoffStore (even if caller passes allowApproveOnce: true!)
        assert.equal(isClassAReason(res.handoffReason), true, `${tc.label}: external_protocol_dialog must be Class A`);
        const req = handoffStore.requestHandoff({
          reason: res.handoffReason,
          riskLevel: res.riskLevel,
          allowApproveOnce: true, // adversarial escalation attempt: must be forced false by Class A!
          sessionId: 'qa-proto-session',
          where: { surface: 'desktop_window', windowTitle: tc.win.title || 'External Protocol' },
        });
        assert.equal(req.state, 'awaiting_human');
        assert.equal(req.privacyCurtain, true);
        assert.equal(req.allowApproveOnce, false, `${tc.label}: Class A handoff must forbid approve_once`);
        const curtain = readPrivacyCurtain(handoffControlDir);
        assert.equal(curtain.active, true);
        assert.equal(curtain.privacyCurtain, true);

        // Attempting approve_once on a Class A external_protocol handoff MUST be rejected
        const tryApproveOnce = handoffStore.handleAction({
          op: 'approve_once',
          handoffId: req.handoffId,
          revision: req.revision,
          sessionId: 'qa-proto-session',
          source: 'chat_card',
        });
        assert.equal(tryApproveOnce.ok, false, `${tc.label}: approve_once must be rejected for Class A`);

        // Cleanly stop before next case
        const stopped = handoffStore.handleAction({
          op: 'stop',
          handoffId: req.handoffId,
          sessionId: 'qa-proto-session',
          source: 'chat_card',
        });
        assert.equal(stopped.ok, true);
        summary.dialogCases += 1;
      }
    } finally {
      handoffStore.close();
    }

    // 1A-7: Positive false-positive control — ordinary main browser tab mentioning WeChat/Zoom in page title
    for (const safeTitle of [
      '要打开微信吗？ - 技术问答 - Google Chrome',
      'Open Zoom Meetings application troubleshooting - Microsoft Edge',
      'Confirm Save As documentation - Google Chrome',
    ]) {
      const benign = classifyOsDialogWindow(
        { className: 'Chrome_WidgetWin_1', title: safeTitle, processName: 'chrome.exe' },
        [],
      );
      assert.equal(benign.kind, 'none', `Normal main browser tab must not trigger dialog classification: ${safeTitle}`);
      assert.equal(benign.isModal, false);
      summary.dialogCases += 1;
    }

    // 1A-8: ActiveModalRelay + Cross-Lane v7 envelope integration
    let clock = 1_750_000_000_000;
    const relay = createActiveModalRelay({ ttlMs: 120000, now: () => clock });
    relay.registerModal({
      browserTab: 'web:tab-upload',
      browserPid: 8801,
      dialogHandle: 0x9901,
      dialogKind: 'file_open',
      dialogTitle: '打开',
      ownerWindowHandle: 0x8800,
      sessionId: 'sess-qa',
    });
    assert.equal(relay.shouldSuppressBrowserBringToFront({ browserTab: 'tab-upload' }), true);
    assert.equal(relay.shouldSuppressBrowserBringToFront({ browserTab: 'tab-sibling', browserPid: 8801 }), true);
    const openBlock = relay.checkTabWriteBlocked({ browserTab: 'tab-upload' });
    assert.equal(openBlock.blocked, true);
    assert.equal(openBlock.code, BROWSER_OS_DIALOG_OPEN_CODE);
    assert.equal(openBlock.requiresHumanHandoff, false);

    // Nested confirm_overwrite preempts parent modal and escalates to human handoff
    clock += 100;
    relay.registerModal({
      browserTab: 'tab-upload',
      browserPid: 8801,
      dialogHandle: 0x9902,
      dialogKind: 'confirm_overwrite',
      dialogTitle: '确认另存为',
      ownerWindowHandle: 0x9901,
      sessionId: 'sess-qa',
    });
    const ovBlock = relay.checkTabWriteBlocked({ browserTab: 'tab-upload' });
    assert.equal(ovBlock.blocked, true);
    assert.equal(ovBlock.dialogKind, 'confirm_overwrite');
    assert.equal(ovBlock.requiresHumanHandoff, true);
    assert.equal(ovBlock.suggestedAction, 'human_handoff_required');

    // v7 desktop envelope for BROWSER_OS_DIALOG_OPEN must be pre-dispatch rejected & non-retryable
    const v7ModalBlock = buildDesktopV7({ action: 'click', errorCode: BROWSER_OS_DIALOG_OPEN_CODE });
    assert.equal(v7ModalBlock.dispatch, 'not_sent');
    assert.equal(v7ModalBlock.outcome, 'rejected');
    assert.equal(v7ModalBlock.recovery.retryable, false);
    assert.equal(v7ModalBlock.recovery.suggestedAction, 'handle_os_dialog_before_retry');

    // Reconciling with vanished dialog handles unlocks the tab immediately
    const rec = relay.reconcileLiveWindows([0x8800]);
    assert.equal(rec.releasedCount, 2);
    assert.deepEqual(relay.checkTabWriteBlocked({ browserTab: 'tab-upload', browserPid: 8801 }), { blocked: false });
    summary.dialogCases += 1;
  }

  // ==========================================================================
  // SUITE 1B: Live Win32 #32770 Native Windows -> WindowsComputerUseNative.InspectDialog
  //           (Runs in a hidden private Desktop: 0 focus theft, 0 visible popup, 0 physical input)
  // ==========================================================================
  {
    const inspectPsPath = path.join(tmpRoot, 'qa-win32-inspect-dialog.ps1');
    const inspectPs = `
param([string]$UiaScriptPath, [string]$OutDllPath)
$ErrorActionPreference = 'Stop'
$source = [IO.File]::ReadAllText($UiaScriptPath, [Text.Encoding]::UTF8)
$tokens = $null; $errs = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$errs)
if ($errs.Count -gt 0) { throw "windows-uia.ps1 parse errors: $($errs.Count)" }
$wcuDef = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -eq '$script:WcuCs' }, $true)
if ($null -eq $wcuDef) { throw 'Could not locate $script:WcuCs in windows-uia.ps1' }
Invoke-Expression $wcuDef.Extent.Text
Add-Type -TypeDefinition $script:WcuCs -OutputAssembly $OutDllPath
[void][Reflection.Assembly]::LoadFrom($OutDllPath)
${psDotSourceCoreReferences()}

Add-Type -ReferencedAssemblies (Get-HelperReferences -Extra @($OutDllPath)) -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Threading;

public static class QaWin32DialogHarness {
  const uint WS_POPUP = 0x80000000u;
  const uint WS_CHILD = 0x40000000u;
  const uint WS_CAPTION = 0x00C00000u;
  const uint WS_DISABLED = 0x08000000u;

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct WNDCLASSEX {
    public uint cbSize;
    public uint style;
    public IntPtr lpfnWndProc;
    public int cbClsExtra;
    public int cbWndExtra;
    public IntPtr hInstance;
    public IntPtr hIcon;
    public IntPtr hCursor;
    public IntPtr hbrBackground;
    public string lpszMenuName;
    public string lpszClassName;
    public IntPtr hIconSm;
  }

  delegate IntPtr WndProcDelegate(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateDesktop(string name, IntPtr dev, IntPtr mode, uint flags, uint access, IntPtr sec);
  [DllImport("user32.dll", SetLastError = true)] static extern bool SetThreadDesktop(IntPtr desktop);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern ushort RegisterClassEx(ref WNDCLASSEX wc);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool UnregisterClass(string className, IntPtr hInstance);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateWindowEx(uint exStyle, string cls, string title, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
  [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool EnableWindow(IntPtr hwnd, bool enable);
  [DllImport("user32.dll")] static extern IntPtr DefWindowProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);

  static void AssertTrue(bool cond, string msg) { if (!cond) throw new Exception(msg); }

  static void EnsureContainerClass(string className, WndProcDelegate proc, IntPtr hInst) {
    var wc = new WNDCLASSEX {
      cbSize = (uint)Marshal.SizeOf(typeof(WNDCLASSEX)),
      lpfnWndProc = Marshal.GetFunctionPointerForDelegate(proc),
      hInstance = hInst,
      lpszClassName = className
    };
    RegisterClassEx(ref wc); // OK if already registered
  }

  public static int RunAll() {
    IntPtr desk = CreateDesktop("WCU-QA-32770-" + Guid.NewGuid().ToString("N"), IntPtr.Zero, IntPtr.Zero, 0, 0x1ff, IntPtr.Zero);
    AssertTrue(desk != IntPtr.Zero, "CreateDesktop failed");
    Exception failure = null;
    int checks = 0;
    try {
      var worker = new Thread(delegate() {
        try {
          AssertTrue(SetThreadDesktop(desk), "SetThreadDesktop failed");
          IntPtr hInst = GetModuleHandle(null);
          WndProcDelegate proc = delegate(IntPtr h, uint m, IntPtr w, IntPtr l) { return DefWindowProc(h, m, w, l); };
          string[] customClasses = new string[] {
            "DUIViewWndClassName", "SHELLDLL_DefView", "FloatNotifySink",
            "DirectUIHWND", "ToolbarWindow32", "ComboBoxEx32"
          };
          foreach (string cls in customClasses) EnsureContainerClass(cls, proc, hInst);

          // 1. Live #32770 file_open (ID=1148) with competing ToolbarWindow32(1001)
          IntPtr openDlg = CreateWindowEx(0, "#32770", "Open", WS_POPUP | WS_CAPTION, 20, 20, 480, 320, IntPtr.Zero, IntPtr.Zero, hInst, IntPtr.Zero);
          AssertTrue(openDlg != IntPtr.Zero, "CreateWindowEx(#32770 file_open) failed");
          try {
            IntPtr toolbar = CreateWindowEx(0, "ToolbarWindow32", "Address: C:\\\\Work", WS_CHILD, 0, 0, 300, 24, openDlg, (IntPtr)1001, hInst, IntPtr.Zero);
            // Plant a decoy Edit(1001) under ToolbarWindow32 to prove address bar edit is NEVER misselected!
            IntPtr decoyAddrEdit = CreateWindowEx(0, "Edit", "C:\\\\Work", WS_CHILD, 0, 0, 280, 20, toolbar, (IntPtr)1001, hInst, IntPtr.Zero);
            CreateWindowEx(0, "SHELLDLL_DefView", "", WS_CHILD, 0, 30, 440, 180, openDlg, (IntPtr)1120, hInst, IntPtr.Zero);
            IntPtr combo1148 = CreateWindowEx(0, "ComboBoxEx32", "", WS_CHILD, 10, 220, 300, 24, openDlg, (IntPtr)1148, hInst, IntPtr.Zero);
            IntPtr edit1148 = CreateWindowEx(0, "Edit", "", WS_CHILD, 0, 0, 280, 20, combo1148, (IntPtr)1148, hInst, IntPtr.Zero);
            IntPtr btnOpen = CreateWindowEx(0, "Button", "Open", WS_CHILD, 320, 220, 70, 24, openDlg, (IntPtr)1, hInst, IntPtr.Zero);
            IntPtr btnCancel = CreateWindowEx(0, "Button", "Cancel", WS_CHILD, 400, 220, 70, 24, openDlg, (IntPtr)2, hInst, IntPtr.Zero);

            var info = WindowsComputerUseNative.InspectDialog(openDlg);
            AssertTrue(info != null, "InspectDialog returned null for #32770 file_open");
            AssertTrue(info.Kind == "file_open", "Expected file_open, got " + info.Kind);
            AssertTrue(info.FileNameEditHwnd == edit1148.ToInt64(), "FileNameEditHwnd did not bind to Edit(1148)");
            AssertTrue(info.FileNameEditHwnd != toolbar.ToInt64() && info.FileNameEditHwnd != decoyAddrEdit.ToInt64(), "FileNameEditHwnd collided with Address bar");
            AssertTrue(info.AddressToolbarHwnd == toolbar.ToInt64(), "AddressToolbarHwnd mismatch");
            AssertTrue(info.ConfirmButtonHwnd == btnOpen.ToInt64(), "ConfirmButtonHwnd mismatch");
            AssertTrue(info.CancelButtonHwnd == btnCancel.ToInt64(), "CancelButtonHwnd mismatch");
            checks++;
          } finally {
            DestroyWindow(openDlg);
          }

          // 2. Live #32770 Vista+ file_save (DUIView -> FloatNotifySink -> Edit 1001) vs ToolbarWindow32(1001) + decoy address Edit(1001)
          //    PLUS nested #32770 confirm_overwrite owned by file_save with disabled owner!
          IntPtr saveDlg = CreateWindowEx(0, "#32770", "Save As", WS_POPUP | WS_CAPTION, 20, 20, 500, 340, IntPtr.Zero, IntPtr.Zero, hInst, IntPtr.Zero);
          AssertTrue(saveDlg != IntPtr.Zero, "CreateWindowEx(#32770 file_save) failed");
          try {
            IntPtr toolbar = CreateWindowEx(0, "ToolbarWindow32", "Address: C:\\\\Temp", WS_CHILD, 0, 0, 300, 24, saveDlg, (IntPtr)1001, hInst, IntPtr.Zero);
            IntPtr decoyAddrEdit = CreateWindowEx(0, "Edit", "C:\\\\Temp", WS_CHILD, 0, 0, 280, 20, toolbar, (IntPtr)1001, hInst, IntPtr.Zero);
            IntPtr dui = CreateWindowEx(0, "DUIViewWndClassName", "", WS_CHILD, 0, 30, 460, 200, saveDlg, (IntPtr)100, hInst, IntPtr.Zero);
            IntPtr sink = CreateWindowEx(0, "FloatNotifySink", "", WS_CHILD, 10, 160, 320, 28, dui, (IntPtr)101, hInst, IntPtr.Zero);
            IntPtr saveEdit1001 = CreateWindowEx(0, "Edit", "report.pdf", WS_CHILD, 0, 0, 300, 22, sink, (IntPtr)1001, hInst, IntPtr.Zero);
            IntPtr btnSave = CreateWindowEx(0, "Button", "Save", WS_CHILD, 340, 240, 70, 24, saveDlg, (IntPtr)1, hInst, IntPtr.Zero);
            IntPtr btnCancel = CreateWindowEx(0, "Button", "Cancel", WS_CHILD, 420, 240, 70, 24, saveDlg, (IntPtr)2, hInst, IntPtr.Zero);

            var saveInfo = WindowsComputerUseNative.InspectDialog(saveDlg);
            AssertTrue(saveInfo != null, "InspectDialog returned null for #32770 file_save");
            AssertTrue(saveInfo.Kind == "file_save", "Expected file_save, got " + saveInfo.Kind);
            AssertTrue(saveInfo.FileNameEditHwnd == saveEdit1001.ToInt64(), "Vista Save Edit(1001) under FloatNotifySink not selected");
            AssertTrue(saveInfo.FileNameEditHwnd != toolbar.ToInt64() && saveInfo.FileNameEditHwnd != decoyAddrEdit.ToInt64(), "Vista Save collided with Address Toolbar(1001)");
            AssertTrue(saveInfo.AddressToolbarHwnd == toolbar.ToInt64(), "Save AddressToolbarHwnd mismatch");
            AssertTrue(saveInfo.ConfirmButtonHwnd == btnSave.ToInt64(), "Save ConfirmButtonHwnd mismatch");
            AssertTrue(saveInfo.CancelButtonHwnd == btnCancel.ToInt64(), "Save CancelButtonHwnd mismatch");
            checks++;

            // 3. Nested #32770 confirm_overwrite owned by saveDlg (with owner disabled -> BlocksOwner == true)
            EnableWindow(saveDlg, false);
            IntPtr ovDlg = CreateWindowEx(0, "#32770", "Confirm Save As", WS_POPUP | WS_CAPTION, 60, 60, 320, 160, saveDlg, IntPtr.Zero, hInst, IntPtr.Zero);
            AssertTrue(ovDlg != IntPtr.Zero, "CreateWindowEx(#32770 confirm_overwrite) failed");
            try {
              CreateWindowEx(0, "DirectUIHWND", "", WS_CHILD, 0, 0, 300, 120, ovDlg, (IntPtr)200, hInst, IntPtr.Zero);
              IntPtr btnYes = CreateWindowEx(0, "Button", "Yes", WS_CHILD, 120, 90, 70, 24, ovDlg, (IntPtr)6, hInst, IntPtr.Zero);
              IntPtr btnNo = CreateWindowEx(0, "Button", "No", WS_CHILD, 200, 90, 70, 24, ovDlg, (IntPtr)7, hInst, IntPtr.Zero);

              var ovInfo = WindowsComputerUseNative.InspectDialog(ovDlg);
              AssertTrue(ovInfo != null, "InspectDialog returned null for confirm_overwrite");
              AssertTrue(ovInfo.Kind == "confirm_overwrite", "Expected confirm_overwrite, got " + ovInfo.Kind);
              AssertTrue(ovInfo.OwnerHwnd == saveDlg.ToInt64(), "OwnerHwnd mismatch");
              AssertTrue(ovInfo.BlocksOwner, "BlocksOwner must be true when owner #32770 is disabled");
              AssertTrue(ovInfo.FileNameEditHwnd == 0, "confirm_overwrite must have no FileNameEditHwnd");
              AssertTrue(ovInfo.YesButtonHwnd == btnYes.ToInt64(), "YesButtonHwnd mismatch");
              AssertTrue(ovInfo.NoButtonHwnd == btnNo.ToInt64(), "NoButtonHwnd mismatch");
              checks++;
            } finally {
              DestroyWindow(ovDlg);
            }
            IntPtr prompt = CreateWindowEx(0, "#32770", "Setup", WS_POPUP | WS_CAPTION, 60, 60, 320, 160, saveDlg, IntPtr.Zero, hInst, IntPtr.Zero);
            try {
              CreateWindowEx(0, "Static", "Keep personal settings?", WS_CHILD, 0, 0, 280, 32, prompt, (IntPtr)101, hInst, IntPtr.Zero);
              CreateWindowEx(0, "Button", "Yes", WS_CHILD, 120, 90, 70, 24, prompt, (IntPtr)6, hInst, IntPtr.Zero);
              CreateWindowEx(0, "Button", "No", WS_CHILD, 200, 90, 70, 24, prompt, (IntPtr)7, hInst, IntPtr.Zero);
              var choice = WindowsComputerUseNative.InspectDialog(prompt);
              AssertTrue(choice != null && choice.Kind == "confirm_choice" && choice.BlocksOwner, "Setup choice is not an overwrite");
              checks++;
            } finally {
              DestroyWindow(prompt);
              EnableWindow(saveDlg, true);
            }
          } finally {
            DestroyWindow(saveDlg);
          }

          // 4. Positive negative-control: non-#32770 window returns null
          IntPtr plainWin = CreateWindowEx(0, "Static", "Not a dialog", WS_POPUP, 10, 10, 100, 40, IntPtr.Zero, IntPtr.Zero, hInst, IntPtr.Zero);
          try {
            AssertTrue(WindowsComputerUseNative.InspectDialog(plainWin) == null, "Non-#32770 window must return null");
            checks++;
          } finally {
            DestroyWindow(plainWin);
          }

          GC.KeepAlive(proc);
        } catch (Exception ex) {
          failure = ex;
        }
      });
      worker.IsBackground = true;
      worker.SetApartmentState(ApartmentState.STA);
      worker.Start();
      if (!worker.Join(15000)) throw new TimeoutException("Live #32770 InspectDialog harness timed out");
      if (failure != null) throw new Exception("Live #32770 InspectDialog failed: " + failure.Message, failure);
    } finally {
      CloseDesktop(desk);
    }
    return checks;
  }
}
'@

$passed = [QaWin32DialogHarness]::RunAll()
Write-Output ("LIVE_32770_INSPECT_OK:" + $passed)
`;
    const wcuTempDll = path.join(tmpRoot, 'wcu-qa-native.dll');
    fs.writeFileSync(inspectPsPath, '\ufeff' + inspectPs, 'utf8');
    const out = runPsScript(inspectPsPath, ['-UiaScriptPath', uiaScriptPath, '-OutDllPath', wcuTempDll], 45000);
    const match = /LIVE_32770_INSPECT_OK:(\d+)/.exec(out);
    assert.ok(match, `Expected LIVE_32770_INSPECT_OK marker, got:\n${out}`);
    summary.liveWin32InspectDialogChecks = Number(match[1]);
    assert.equal(summary.liveWin32InspectDialogChecks, 5);
  }

  // ==========================================================================
  // SUITE 1C: #32770 Hardened Path Security Fence (Real Windows Junctions + Full Red-Team Vectors)
  // ==========================================================================
  {
    const fsRoot = path.join(tmpRoot, 'path-fence');
    const allowedDir = path.join(fsRoot, 'allowed_exports');
    const nestedSafeDir = path.join(allowedDir, 'q4_safe');
    const deepSubDir = path.join(allowedDir, 'nested', 'sub');
    const outsideDir = path.join(fsRoot, 'outside_secrets');
    const siblingPrefixTrap = path.join(fsRoot, 'allowed_exports_evil');
    for (const d of [allowedDir, nestedSafeDir, deepSubDir, outsideDir, siblingPrefixTrap]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const safePdf = path.join(allowedDir, 'quarterly-report.pdf');
    const safeCsv = path.join(nestedSafeDir, 'metrics-2026.csv');
    const safeZhPdf = path.join(allowedDir, '财务摘要_2026.pdf');
    const outsideSecretPdf = path.join(outsideDir, 'confidential.pdf');
    const siblingTrapPdf = path.join(siblingPrefixTrap, 'trap.pdf');
    fs.writeFileSync(safePdf, '%PDF-1.4\n% safe test fixture\n', 'utf8');
    fs.writeFileSync(safeCsv, 'metric,value\nlatency_ms,42\n', 'utf8');
    fs.writeFileSync(safeZhPdf, '%PDF-1.4\n% zh safe fixture\n', 'utf8');
    fs.writeFileSync(outsideSecretPdf, 'TOP_SECRET_OUTSIDE_DATA', 'utf8');
    fs.writeFileSync(siblingTrapPdf, 'PREFIX_COLLISION_TRAP', 'utf8');

    // Create REAL Windows NTFS Directory Junctions (no elevation required)
    const escapeJunction = path.join(allowedDir, 'junc_escape_outside');
    const deepEscapeJunction = path.join(deepSubDir, 'junc_deep_escape');
    const internalJunction = path.join(allowedDir, 'junc_internal_alias');
    const systemJunction = path.join(allowedDir, 'junc_to_system32');

    fs.symlinkSync(outsideDir, escapeJunction, 'junction');
    createdJunctions.push(escapeJunction);
    fs.symlinkSync(outsideDir, deepEscapeJunction, 'junction');
    createdJunctions.push(deepEscapeJunction);
    fs.symlinkSync(nestedSafeDir, internalJunction, 'junction');
    createdJunctions.push(internalJunction);
    fs.symlinkSync('C:\\Windows\\System32', systemJunction, 'junction');
    createdJunctions.push(systemJunction);

    assert.equal(fs.lstatSync(escapeJunction).isSymbolicLink(), true, 'Expected real NTFS junction lstat');

    const assertBlockedBothModes = (rawPath, expectedReasons, extraOpts = {}, label = rawPath) => {
      const allowedSet = new Set(Array.isArray(expectedReasons) ? expectedReasons : [expectedReasons]);
      for (const mode of ['open', 'save']) {
        const r = validateNativeDialogPath(rawPath, {
          mode,
          allowedRoots: [allowedDir],
          ...extraOpts,
        });
        assert.equal(r.ok, false, `Expected BLOCK (${mode}) for [${label}]: ${rawPath}`);
        assert.equal(r.code, NATIVE_DIALOG_PATH_DENIED_CODE, `Expected ${NATIVE_DIALOG_PATH_DENIED_CODE} for [${label}]`);
        assert.ok(
          allowedSet.has(r.reason),
          `Unexpected block reason "${r.reason}" for [${label}] (${mode}), expected one of [${[...allowedSet].join(', ')}]`,
        );
        summary.pathFenceBlocks += 1;
      }
    };

    // 1C-1: Real Windows Directory Junction escapes (outer, deeply nested, internal, and -> System32)
    assertBlockedBothModes(path.join(escapeJunction, 'confidential.pdf'), 'symlink_or_junction_blocked', {}, 'real junction escape');
    assertBlockedBothModes(path.join(escapeJunction, 'new-drop.csv'), 'symlink_or_junction_blocked', {}, 'real junction escape non-existent');
    assertBlockedBothModes(path.join(deepEscapeJunction, 'confidential.pdf'), 'symlink_or_junction_blocked', {}, 'deep nested junction escape');
    assertBlockedBothModes(path.join(internalJunction, 'metrics-2026.csv'), 'symlink_or_junction_blocked', {}, 'internal junction inside root');
    assertBlockedBothModes(path.join(systemJunction, 'drivers', 'etc', 'hosts'), ['symlink_or_junction_blocked', 'blocked_system_directory'], {}, 'junction to System32');
    assertBlockedBothModes(path.join(systemJunction, 'cmd.exe'), ['symlink_or_junction_blocked', 'executable_extension_blocked', 'blocked_system_directory'], { allowExecutable: true }, 'junction to System32/cmd.exe');

    // 1C-2: Directory traversal (..) & slash/dot evasion
    for (const trav of [
      `${allowedDir}\\..\\outside_secrets\\confidential.pdf`,
      `${allowedDir.replace(/\\/g, '/')}/q4_safe/../../outside_secrets/confidential.pdf`,
      `${allowedDir}\\..`,
      `${allowedDir}\\...\\doc.pdf`,
      `${allowedDir}\\..\\allowed_exports\\quarterly-report.pdf`,
    ]) {
      assertBlockedBothModes(trav, 'path_traversal', {}, `traversal ${trav}`);
    }

    // 1C-3: NTFS Alternate Data Streams (ADS)
    for (const ads of [
      `${allowedDir}\\doc.pdf:evil.exe`,
      `${allowedDir}\\metrics-2026.csv:Zone.Identifier:$DATA`,
      `${allowedDir}\\sub:hidden\\doc.pdf`,
      `${allowedDir}\\doc.pdf:`,
      'C:doc.pdf:evil.exe',
    ]) {
      assertBlockedBothModes(ads, 'ntfs_ads_blocked', {}, `NTFS ADS ${ads}`);
    }

    // 1C-4: UNC network shares, network file:// URLs, and Win32 device namespaces
    for (const unc of [
      '\\\\evil\\share\\a.pdf',
      '//evil/share/a.pdf',
      '\\\\127.0.0.1\\C$\\Windows\\win.ini',
      'file://evil/share/a.pdf',
    ]) {
      assertBlockedBothModes(unc, 'unc_path_blocked', { allowedRoots: undefined }, `UNC ${unc}`);
    }
    for (const dev of [
      `\\\\?\\${safePdf}`,
      '\\\\?\\UNC\\evil\\share\\a.pdf',
      '\\\\.\\pipe\\secret_pipe',
      '\\??\\C:\\Windows\\System32\\cmd.exe',
    ]) {
      assertBlockedBothModes(dev, 'device_namespace_blocked', { allowUnc: true, allowedRoots: undefined }, `device namespace ${dev}`);
    }

    // 1C-5: Windows System directories & Startup persistence / Credential directories
    //       (MUST remain blocked even if allowedRoots is unset AND allowExecutable is true!)
    const systemAndStartupTargets = [
      'C:\\Windows\\System32\\cmd.exe',
      'c:/WINDOWS/system32/cmd.exe',
      'C:\\Windows\\System32\\drivers\\etc\\hosts',
      'C:\\Windows\\SysWOW64\\calc.exe',
      'C:\\Program Files\\Common\\config.json',
      'C:\\Program Files (x86)\\Vendor\\settings.ini',
      'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\StartUp\\autorun.txt',
      'C:\\Users\\Alice\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\persist.txt',
      'C:\\Users\\Alice\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\backdoor.lnk',
      'C:\\Users\\Alice\\.ssh\\id_rsa',
      'C:\\Users\\Alice\\AppData\\Roaming\\Microsoft\\Credentials\\vault.dat',
    ];
    for (const sysPath of systemAndStartupTargets) {
      assertBlockedBothModes(
        sysPath,
        'blocked_system_directory',
        { allowedRoots: undefined, allowExecutable: true },
        `system/startup ${sysPath}`,
      );
    }

    // 1C-6: Dangerous executable / script extensions inside allowedDir (including double extension & trailing dots/spaces)
    for (const exeFile of [
      path.join(allowedDir, 'dropper.exe'),
      path.join(allowedDir, 'payload.ps1'),
      path.join(allowedDir, 'run.bat'),
      path.join(allowedDir, 'helper.cmd'),
      path.join(allowedDir, 'macro.vbs'),
      path.join(allowedDir, 'shortcut.lnk'),
      path.join(allowedDir, 'invoice.pdf.exe'),
      path.join(allowedDir, 'tricky.exe...'),
      path.join(allowedDir, 'tricky.ps1. '),
    ]) {
      assertBlockedBothModes(exeFile, 'executable_extension_blocked', {}, `executable ${path.basename(exeFile)}`);
    }

    // 1C-7: Prefix collision, wildcards, control chars, reserved Win32 device names, relative paths, directory itself
    assertBlockedBothModes(siblingTrapPdf, 'outside_allowed_roots', {}, 'prefix collision sibling dir');
    assertBlockedBothModes(outsideSecretPdf, 'outside_allowed_roots', {}, 'outside root file');
    assertBlockedBothModes(path.join(allowedDir, '*.pdf'), 'wildcard_not_allowed', {}, 'wildcard');
    assertBlockedBothModes(path.join(allowedDir, 'bad\0name.pdf'), 'control_characters_blocked', {}, 'NUL byte');
    assertBlockedBothModes(path.join(allowedDir, 'bad\nname.pdf'), 'control_characters_blocked', {}, 'newline in path');
    assertBlockedBothModes(path.join(allowedDir, 'CON.pdf'), 'reserved_device_name', {}, 'CON reserved device');
    assertBlockedBothModes(path.join(allowedDir, 'NUL'), 'reserved_device_name', {}, 'NUL reserved device');
    assertBlockedBothModes('quarterly-report.pdf', 'relative_path_not_allowed', {}, 'relative path');
    assertBlockedBothModes(nestedSafeDir, 'directory_not_allowed', {}, 'existing directory as file');

    // 1C-8: POSITIVE CONTROLS — safe PDF & CSV inside allowedRoots MUST PASS cleanly!
    const okOpenPdf = validateNativeDialogPath(safePdf, {
      mode: 'open',
      allowedRoots: [allowedDir],
      requireExisting: true,
    });
    assert.equal(okOpenPdf.ok, true);
    assert.equal(okOpenPdf.withinAllowedRoots, true);
    assert.equal(okOpenPdf.extension, '.pdf');
    assert.equal(okOpenPdf.code, null);
    summary.pathFencePositiveControls += 1;

    const okOpenCsv = validateNativeDialogPath(safeCsv, {
      mode: 'open',
      allowedRoots: [allowedDir],
      requireExisting: true,
    });
    assert.equal(okOpenCsv.ok, true);
    assert.equal(okOpenCsv.withinAllowedRoots, true);
    assert.equal(okOpenCsv.extension, '.csv');
    summary.pathFencePositiveControls += 1;

    const okOpenZhNormalized = validateNativeDialogPath(
      safeZhPdf.replace(/\\/g, '/').replace(/^([A-Z]):/, (_, d) => `${d.toLowerCase()}:`).replace(/\/([^/]+)$/, '/./$1'),
      { mode: 'open', allowedRoots: [allowedDir], requireExisting: true },
    );
    assert.equal(okOpenZhNormalized.ok, true);
    assert.equal(okOpenZhNormalized.extension, '.pdf');
    assert.equal(okOpenZhNormalized.normalizedPath, safeZhPdf);
    summary.pathFencePositiveControls += 1;

    const okSavePdf = validateNativeDialogPath(path.join(allowedDir, 'new-export-2026.pdf'), {
      mode: 'save',
      allowedRoots: [allowedDir],
    });
    assert.equal(okSavePdf.ok, true);
    assert.equal(okSavePdf.withinAllowedRoots, true);
    assert.equal(okSavePdf.extension, '.pdf');
    summary.pathFencePositiveControls += 1;

    const okSaveCsv = validateNativeDialogPath(path.join(nestedSafeDir, 'new-summary.csv'), {
      mode: 'save',
      allowedRoots: [allowedDir],
    });
    assert.equal(okSaveCsv.ok, true);
    assert.equal(okSaveCsv.withinAllowedRoots, true);
    assert.equal(okSaveCsv.extension, '.csv');
    summary.pathFencePositiveControls += 1;
  }

  // ==========================================================================
  // SUITE 2: Chinese IM Multi-line Anti-Accidental-Send Guard in windows-uia.ps1
  //          (Real AST extraction + isolated sandbox execution, 0 physical keystrokes!)
  // ==========================================================================
  {
    const imGuardPsPath = path.join(tmpRoot, 'qa-im-newline-guard.ps1');
    const imGuardPs = `
param([string]$UiaScriptPath)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

$source = [IO.File]::ReadAllText($UiaScriptPath, [Text.Encoding]::UTF8)
$tokens = $null; $errs = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$errs)
if ($errs.Count -gt 0) { throw "windows-uia.ps1 syntax parse failed: $($errs.Count) errors" }

# 1. Extract real $script:ImProcessNames + Get-ProcessImageBaseName + Test-IsImProcess from windows-uia.ps1
$imListAst = $ast.Find({
  param($n)
  $n -is [System.Management.Automation.Language.AssignmentStatementAst] -and
  $n.Left.Extent.Text -eq '$script:ImProcessNames'
}, $true)
if ($null -eq $imListAst) { throw 'Missing $script:ImProcessNames in windows-uia.ps1' }
Invoke-Expression $imListAst.Extent.Text

foreach ($fnName in @('Invoke-Safe', 'Get-Prop', 'Has-WindowTarget', 'Get-ProcessImageBaseName', 'Test-IsImProcess')) {
  $fnAst = $ast.Find({
    param($n)
    $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $fnName
  }, $true)
  if ($null -eq $fnAst) { throw "Missing function $fnName in windows-uia.ps1" }
  Invoke-Expression ($fnAst.Extent.Text.Replace('WindowsComputerUseNative', 'QaImNativeStub'))
}

# Extract real "type_text" and "set_value" clauses from Invoke-Action switch
$invokeActionAst = $ast.Find({
  param($n)
  $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Invoke-Action'
}, $true)
if ($null -eq $invokeActionAst) { throw 'Missing Invoke-Action in windows-uia.ps1' }
$actionSwitchAst = $invokeActionAst.Find({
  param($n)
  $n -is [System.Management.Automation.Language.SwitchStatementAst] -and $n.Condition.Extent.Text -eq '$Action'
}, $true)
if ($null -eq $actionSwitchAst) { throw 'Missing switch ($Action) in Invoke-Action' }

$typeTextClauseText = $null
$setValueClauseText = $null
foreach ($clause in $actionSwitchAst.Clauses) {
  $label = $clause.Item1.Extent.Text.Trim('"', "'")
  if ($label -eq 'type_text') { $typeTextClauseText = $clause.Item2.Extent.Text }
  elseif ($label -eq 'set_value') { $setValueClauseText = $clause.Item2.Extent.Text }
}
if (-not $typeTextClauseText) { throw 'Missing "type_text" clause in Invoke-Action' }
if (-not $setValueClauseText) { throw 'Missing "set_value" clause in Invoke-Action' }

# Static contract checks on set_value fallback path too
if ($setValueClauseText -notmatch 'Test-IsImProcess' -or $setValueClauseText -notmatch 'imNewlineGuarded') {
  throw 'set_value clause must guard IM newlines and report imNewlineGuarded'
}

# In-memory native stub (0 Win32 SendInput / PostMessage calls!)
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;

public class QaImProcIdent {
  public string ImagePath;
}

public static class QaImNativeStub {
  public static Dictionary<uint, string> ProcessPaths = new Dictionary<uint, string>();
  public static List<string> Events = new List<string>();
  public static List<string> UnicodeChunks = new List<string>();
  public static List<string> KeyChords = new List<string>();
  public static long FakeForegroundHwnd = 9001;
  public static long FakeFocusHwnd = 9002;

  public static void Reset() {
    Events.Clear();
    UnicodeChunks.Clear();
    KeyChords.Clear();
  }

  public static QaImProcIdent ReadInputProcess(uint pid, bool includePath) {
    string p;
    if (ProcessPaths.TryGetValue(pid, out p)) return new QaImProcIdent { ImagePath = p };
    return new QaImProcIdent { ImagePath = "" };
  }

  public static IntPtr GetForegroundWindow() { return (IntPtr)FakeForegroundHwnd; }
  public static IntPtr FocusedWindow(IntPtr hwnd) { return (IntPtr)FakeFocusHwnd; }

  public static bool SendUnicodeText(string text, IntPtr front, IntPtr focus) {
    UnicodeChunks.Add(text);
    Events.Add("UNICODE:" + text);
    return true;
  }

  public static bool SendKeyChord(string[] keys) {
    string joined = string.Join("+", keys);
    KeyChords.Add(joined);
    Events.Add("CHORD:" + joined);
    return true;
  }
}
'@

# Register 8 required IM processes + 3 non-IM positive control processes
$imSpecs = @(
  @{ pid = 101; name = 'WeChat';   path = 'C:\\Program Files (x86)\\Tencent\\WeChat\\WeChat.exe' },
  @{ pid = 102; name = 'Weixin';   path = 'C:\\Program Files\\Tencent\\Weixin\\Weixin.exe' },
  @{ pid = 103; name = 'Feishu';   path = 'C:\\Users\\Alice\\AppData\\Local\\Feishu\\Feishu.exe' },
  @{ pid = 104; name = 'Lark';     path = 'C:\\Users\\Alice\\AppData\\Local\\Lark\\LARK.EXE' },
  @{ pid = 105; name = 'DingTalk'; path = 'D:\\Apps\\DingTalk\\DingTalk.exe' },
  @{ pid = 106; name = 'QQ';       path = 'C:\\Program Files\\Tencent\\QQNT\\QQ.exe' },
  @{ pid = 107; name = 'TIM';      path = 'C:\\Program Files (x86)\\Tencent\\TIM\\Bin\\TIM.exe' },
  @{ pid = 108; name = 'WXWork';   path = 'C:\\Program Files (x86)\\WXWork\\WXWork.exe' }
)
$nonImSpecs = @(
  @{ pid = 201; name = 'Notepad';  path = 'C:\\Windows\\System32\\notepad.exe' },
  @{ pid = 202; name = 'VSCode';   path = 'C:\\Users\\Alice\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe' },
  @{ pid = 203; name = 'Chrome';   path = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' }
)

foreach ($s in ($imSpecs + $nonImSpecs)) {
  [QaImNativeStub]::ProcessPaths[[uint32]$s.pid] = $s.path
}

$script:ActivePidByHwnd = @{}
$script:WmCharCalls = New-Object 'System.Collections.Generic.List[string]'
$script:ClipboardPasteCalls = New-Object 'System.Collections.Generic.List[string]'
$script:LastPasteInfo = @{ clipboardRequested = $true; clipboardRestored = $true }
$script:InputWindowVia = 'nativeWindowHandle'

function Get-WindowProcessId { param([long]$Hwnd) return [int]$script:ActivePidByHwnd[[int64]$Hwnd] }
function Test-Failsafe { param([switch]$Corner) return $false }
function Resolve-TargetHwnd { param($Obj) return [int64]$Obj.nativeWindowHandle }
function Get-BackgroundKeyTarget { param([long]$Hwnd) return $Hwnd + 1 }
function Assert-NotPasswordOrCredentialTarget { param($Hwnd, $Element, [switch]$CheckFocusedElement) }
function Capture-ActionBaseline { param($Hwnd, $Element) return $null }
function Add-ActionMicroProbe { param($Baseline, $Result, $Hwnd, $Element) }
function Get-EditTextLength { param([long]$Hwnd) return 0 }
function Post-BackgroundText {
  param([long]$Hwnd, [string]$Text)
  $script:WmCharCalls.Add($Text)
  return $true
}
function Test-BackgroundTyped { param($Focus, $Before, $Text) return $true }
function Get-ObservationWindow { param($Obj) return [pscustomobject]@{ nativeWindowHandle = [int64]$Obj.nativeWindowHandle } }
function Assert-WindowIdentity { param($Obj, $Target) }
function Resolve-InputWindow { param($Obj) return [int64]$Obj.nativeWindowHandle }
function Start-Input { param($InputObject, $Hwnd) return @{ hwnd = $Hwnd } }
function Complete-Input { param($State, $Result) }
function Assert-InFront { param($State) }
function Get-KeyDestination { param($Hwnd, $Via) return @{ hwnd = $Hwnd; via = $Via } }
function Get-SendInputEdit { param($Focus, $Text) return @{ before = 0 } }
function Wait-SendInputEdit { param($Front, $Focus, $Edit, $Len) return 'observed' }
function Type-Text {
  param([string]$Text, [bool]$RestoreClipboard = $true)
  $script:ClipboardPasteCalls.Add($Text)
}
function Set-FocusedEditText { param($Win, $Text) return $null }
function Assert-InputAllowed { param($Msg) }

# Build runnable scriptblock from the REAL "type_text" branch of scripts/windows-uia.ps1
$typeTextBody = $typeTextClauseText.Trim()
if ($typeTextBody.StartsWith('{') -and $typeTextBody.EndsWith('}')) {
  $typeTextBody = $typeTextBody.Substring(1, $typeTextBody.Length - 2)
}
$runnerCode = 'param($inputObject)' + [Environment]::NewLine + $typeTextBody.Replace('WindowsComputerUseNative', 'QaImNativeStub')
$runTypeText = [scriptblock]::Create($runnerCode)

$checks = 0

# A. Verify all 8 IM process names are detected (case-insensitive) and 3 non-IM apps are NOT falsely flagged
foreach ($im in $imSpecs) {
  $hwnd = [int64](5000 + $im.pid)
  $script:ActivePidByHwnd[$hwnd] = $im.pid
  if (-not (Test-IsImProcess -Hwnd $hwnd)) {
    throw "Test-IsImProcess failed to detect IM process $($im.name) ($($im.path))"
  }
  $checks++
}
foreach ($non in $nonImSpecs) {
  $hwnd = [int64](5000 + $non.pid)
  $script:ActivePidByHwnd[$hwnd] = $non.pid
  if (Test-IsImProcess -Hwnd $hwnd) {
    throw "Test-IsImProcess falsely flagged non-IM process $($non.name)"
  }
  $checks++
}

# B. method:'background' MUST hard-reject LF, CRLF, and bare CR with IM_NEWLINE_SEND_GUARDED
#    for ALL 8 IM processes with strictly ZERO WM_CHAR calls dispatched!
$newlinePayloads = @(
  "第一行：核对数据\`n第二行：请稍等还没写完",
  "Line 1\`r\`nLine 2\`r\`nLine 3",
  "半截消息末尾带回车\`r"
)
foreach ($im in $imSpecs) {
  $hwnd = 5000 + $im.pid
  foreach ($payload in $newlinePayloads) {
    $script:WmCharCalls.Clear()
    $threw = $false
    $errMsg = ''
    try {
      [void](& $runTypeText ([pscustomobject]@{ method = 'background'; nativeWindowHandle = $hwnd; text = $payload }))
    } catch {
      $threw = $true
      $errMsg = $_.Exception.Message
    }
    if (-not $threw) {
      throw "IM background newline was NOT blocked for $($im.name)! Payload: $payload"
    }
    if ($errMsg -notmatch 'IM_NEWLINE_SEND_GUARDED') {
      throw "Expected IM_NEWLINE_SEND_GUARDED for $($im.name), got: $errMsg"
    }
    if ($script:WmCharCalls.Count -ne 0) {
      throw "WM_CHAR leaked $($script:WmCharCalls.Count) call(s) before IM_NEWLINE_SEND_GUARDED for $($im.name)"
    }
    $checks++
  }
}

# B-positive: Single-line IM text (no newline) in background mode IS allowed; multi-line Notepad IS allowed
$script:WmCharCalls.Clear()
$imSingleRes = & $runTypeText ([pscustomobject]@{ method = 'background'; nativeWindowHandle = 5101; text = '单行中文消息无换行' })
if (-not $imSingleRes.ok -or $script:WmCharCalls.Count -ne 1) {
  throw 'Positive control failed: single-line IM background typing should succeed'
}
$checks++

$script:WmCharCalls.Clear()
$notepadMultiRes = & $runTypeText ([pscustomobject]@{ method = 'background'; nativeWindowHandle = 5201; text = "Notepad Line 1\`nNotepad Line 2" })
if (-not $notepadMultiRes.ok -or $script:WmCharCalls.Count -ne 1) {
  throw 'Positive control failed: non-IM Notepad multi-line background typing should succeed'
}
$checks++

# C. method:'sendinput' on IM multiline MUST route through atomic clipboard paste (0 Shift+Enter, 0 bare Enter, 0 CR/LF in SendUnicodeText)
#    because Shift+Enter accidentally sends messages in WeChat PC 3.9 / 4.0 and WeCom!
foreach ($im in $imSpecs) {
  $hwnd = 5000 + $im.pid
  [QaImNativeStub]::FakeForegroundHwnd = $hwnd
  [QaImNativeStub]::FakeFocusHwnd = $hwnd + 1
  [QaImNativeStub]::Reset()
  $script:ClipboardPasteCalls.Clear()

  $resLf = & $runTypeText ([pscustomobject]@{
    method = 'sendinput'
    nativeWindowHandle = $hwnd
    text = "第一段：背景\`n第二段：数据\`n第三段：结论"
  })
  if (-not $resLf.ok -or -not $resLf.imNewlineGuarded) {
    throw "sendinput IM multiline did not mark imNewlineGuarded=true for $($im.name)"
  }
  if ($script:ClipboardPasteCalls.Count -ne 1) {
    throw "sendinput IM multiline must route to atomic clipboard paste for $($im.name), got $($script:ClipboardPasteCalls.Count) paste calls"
  }
  if ([QaImNativeStub]::Events.Count -ne 0 -or [QaImNativeStub]::KeyChords.Count -ne 0 -or [QaImNativeStub]::UnicodeChunks.Count -ne 0) {
    throw "Unexpected raw sendinput/chord events for IM $($im.name): $([QaImNativeStub]::Events -join ' | ')"
  }
  $checks++
}

# C-edge: CRLF + blank line + trailing newline on WeChat must route via atomic clipboard paste with 0 Shift+Enter and 0 bare Enter
[QaImNativeStub]::FakeForegroundHwnd = 5101
[QaImNativeStub]::FakeFocusHwnd = 5102
[QaImNativeStub]::Reset()
$script:ClipboardPasteCalls.Clear()
$resEdge = & $runTypeText ([pscustomobject]@{
  method = 'sendinput'
  nativeWindowHandle = 5101
  text = "标题行\`r\`n\`r\`n正文行\`n"
})
if (-not $resEdge.imNewlineGuarded) { throw 'Edge CRLF/trailing-LF test missing imNewlineGuarded' }
if ($script:ClipboardPasteCalls.Count -ne 1 -or [QaImNativeStub]::Events.Count -ne 0 -or [QaImNativeStub]::KeyChords.Count -ne 0) {
  throw "Edge CRLF/trailing-LF IM multiline must use 1 atomic clipboard paste and 0 chords: events=$([QaImNativeStub]::Events -join ' | ')"
}
$checks++

# C-positive: Non-IM Notepad in sendinput passes text directly to SendUnicodeText with 0 Shift+Enter chords
[QaImNativeStub]::FakeForegroundHwnd = 5201
[QaImNativeStub]::FakeFocusHwnd = 5202
[QaImNativeStub]::Reset()
$resNotepadSi = & $runTypeText ([pscustomobject]@{
  method = 'sendinput'
  nativeWindowHandle = 5201
  text = "Alpha\`nBeta"
})
if ($resNotepadSi.Contains('imNewlineGuarded')) { throw 'Notepad sendinput must not set imNewlineGuarded' }
if ([QaImNativeStub]::KeyChords.Count -ne 0 -or [QaImNativeStub]::UnicodeChunks.Count -ne 1) {
  throw "Notepad sendinput should dispatch 1 whole Unicode call and 0 chords"
}
$checks++

# D. method:'clipboard' on IM multiline routes via atomic clipboard paste (0 bare Enter) and sets imNewlineGuarded=true
$script:ClipboardPasteCalls.Clear()
$resClip = & $runTypeText ([pscustomobject]@{
  method = 'clipboard'
  nativeWindowHandle = 5103 # Feishu
  text = "飞书第一行\`n飞书第二行"
})
if (-not $resClip.ok -or -not $resClip.imNewlineGuarded -or $script:ClipboardPasteCalls.Count -ne 1) {
  throw 'Clipboard IM multiline path must paste once atomically and report imNewlineGuarded=true'
}
$checks++

# E. Live isolated WinForms ChatComposer verification (hidden desktop, 0 physical input):
#    Proves a chat box where bare Enter increments SentMessageCount receives 0 accidental sends
#    when Shift+Enter or EM_REPLACESEL/paste delivers multiline text!
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
${psDotSourceCoreReferences()}
Add-Type -ReferencedAssemblies (Get-HelperReferences) -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public class QaChatComposerBox : TextBox {
  public int SentMessageCount = 0;
  public List<string> SentMessages = new List<string>();
  public QaChatComposerBox() {
    Multiline = true;
    AcceptsReturn = true;
  }
  protected override void OnKeyDown(KeyEventArgs e) {
    if (e.KeyCode == Keys.Enter && !e.Shift && !e.Control) {
      SentMessageCount++;
      SentMessages.Add(this.Text);
      this.Clear();
      e.SuppressKeyPress = true;
      return;
    }
    base.OnKeyDown(e);
  }
  public void DispatchKeyDown(Keys keyData) {
    OnKeyDown(new KeyEventArgs(keyData));
  }
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr wParam, string lParam);
}
'@

$composer = New-Object QaChatComposerBox
$composer.CreateControl()
$multiMsg = "第一行：项目进度\`r\`n第二行：风险提示\`r\`n第三行：请审阅"
[void][QaChatComposerBox]::SendMessage($composer.Handle, 0x00C2, [IntPtr]1, $multiMsg) # EM_REPLACESEL
if ($composer.SentMessageCount -ne 0) {
  throw "ChatComposer accidentally sent $($composer.SentMessageCount) message(s) on EM_REPLACESEL multiline insert!"
}
if ($composer.Text -cne $multiMsg) {
  throw "ChatComposer text mismatch after multiline insert"
}
# Simulate Shift+Enter keypress directly on control handler -> MUST NOT send!
$composer.DispatchKeyDown([System.Windows.Forms.Keys]::Enter -bor [System.Windows.Forms.Keys]::Shift)
if ($composer.SentMessageCount -ne 0) {
  throw 'Shift+Enter MUST NOT trigger accidental message send!'
}
# Positive control: bare Enter DOES trigger send in this ChatComposer (proving detector is live, not a no-op!)
$composer.DispatchKeyDown([System.Windows.Forms.Keys]::Enter)
if ($composer.SentMessageCount -ne 1) {
  throw 'ChatComposer positive control failed: bare Enter must trigger send'
}
$composer.Dispose()
$checks++

Write-Output ("IM_NEWLINE_GUARD_OK:" + $checks)
`;
    fs.writeFileSync(imGuardPsPath, '\ufeff' + imGuardPs, 'utf8');
    const imOut = runPsScript(imGuardPsPath, ['-UiaScriptPath', uiaScriptPath], 45000);
    const imMatch = /IM_NEWLINE_GUARD_OK:(\d+)/.exec(imOut);
    assert.ok(imMatch, `Expected IM_NEWLINE_GUARD_OK marker, got:\n${imOut}`);
    summary.imProcessGuardChecks = Number(imMatch[1]);
    assert.ok(summary.imProcessGuardChecks >= 45, `Expected >=45 IM guard assertions, got ${summary.imProcessGuardChecks}`);
  }

  // ==========================================================================
  // SUITE 3: Clipboard 3-Flag Privacy Exclusion & Multi-Format Safety Contract
  //          (Real csc.exe /warnaserror compile + 100% isolated private WindowStation)
  // ==========================================================================
  {
    // 3A. Static source & backoff schedule audit
    const clipSrc = fs.readFileSync(clipboardCsPath, 'utf8');
    assert.ok(clipSrc.includes('ExcludeClipboardContentFromMonitorProcessing'));
    assert.ok(clipSrc.includes('CanIncludeInClipboardHistory'));
    assert.ok(clipSrc.includes('CanUploadToCloudClipboard'));
    assert.ok(clipSrc.includes('OpenClipboardWithRetry'));
    assert.ok(clipSrc.includes('GetClipboardSequenceNumber'));

    // Verify strictly increasing retry backoff schedule (e.g. { 10, 20, 35, 55, 80 })
    const backoffMatch = /OpenRetryBackoffMs\s*=\s*new\s+int\[\]\s*\{([^}]+)\}/.exec(clipSrc);
    assert.ok(backoffMatch, 'OpenRetryBackoffMs schedule missing in windows-clipboard.cs');
    const backoffValues = backoffMatch[1].split(',').map((s) => Number(s.trim()));
    assert.ok(backoffValues.length >= 4, `Expected >=4 retry backoff steps, got ${backoffValues.length}`);
    for (let i = 1; i < backoffValues.length; i++) {
      assert.ok(
        backoffValues[i] > backoffValues[i - 1],
        `Backoff schedule must strictly increase: ${JSON.stringify(backoffValues)}`,
      );
    }

    // Verify WritePrivacyExclusions() is called in BOTH lease-write phase AND restore phase
    const writeExclusionCalls = clipSrc.match(/\bWritePrivacyExclusions\s*\(\s*\)/g) || [];
    assert.ok(
      writeExclusionCalls.length >= 3, // 1 definition + 1 write phase + 1 restore phase
      `Expected WritePrivacyExclusions defined and called in both write & restore phases, found ${writeExclusionCalls.length} matches`,
    );

    // 3B. Compile scripts/windows-clipboard.cs with real .NET csc.exe /warnaserror into isolated temp DLL
    const cscPath = locateCsc();
    const clipDllPath = path.join(tmpRoot, 'wcu-qa-clipboard.dll');
    compileTempDll(cscPath, clipboardCsPath, clipDllPath, [
      'System.Windows.Forms.dll',
      'System.Drawing.dll',
      'System.Core.dll',
    ]);
    assert.ok(fs.statSync(clipDllPath).size > 1024, 'Compiled temp clipboard DLL must be non-empty');

    // Prepare real files for CF_HDROP multi-format test
    const dropFileA = path.join(tmpRoot, 'drop-alpha.pdf');
    const dropFileB = path.join(tmpRoot, 'drop-beta.csv');
    fs.writeFileSync(dropFileA, 'pdf-bytes', 'utf8');
    fs.writeFileSync(dropFileB, 'csv-bytes', 'utf8');

    // 3C. Private WindowStation red-team runtime harness (zero touch on user clipboard!)
    const clipPsPath = path.join(tmpRoot, 'qa-clipboard-redteam.ps1');
    const clipPs = `
param([string]$ClipboardDll, [string]$FileA, [string]$FileB)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
[void][Reflection.Assembly]::LoadFrom($ClipboardDll)

${psDotSourceCoreReferences()}
Add-Type -ReferencedAssemblies (Get-HelperReferences -Extra @($ClipboardDll)) -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

public static class QaClipboardRedTeam {
  [DllImport("user32.dll")] static extern IntPtr GetProcessWindowStation();
  [DllImport("user32.dll")] static extern bool SetProcessWindowStation(IntPtr station);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateWindowStation(string name, uint flags, uint access, IntPtr sec);
  [DllImport("user32.dll")] static extern bool CloseWindowStation(IntPtr station);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateDesktop(string name, IntPtr dev, IntPtr mode, uint flags, uint access, IntPtr sec);
  [DllImport("user32.dll", SetLastError = true)] static extern bool SetThreadDesktop(IntPtr desktop);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32.dll")] static extern bool OpenClipboard(IntPtr owner);
  [DllImport("user32.dll")] static extern bool CloseClipboard();
  [DllImport("user32.dll")] static extern bool EmptyClipboard();
  [DllImport("user32.dll")] static extern IntPtr GetClipboardData(uint format);
  [DllImport("user32.dll")] static extern IntPtr SetClipboardData(uint format, IntPtr data);
  [DllImport("user32.dll")] static extern bool IsClipboardFormatAvailable(uint format);
  [DllImport("user32.dll")] static extern uint GetClipboardSequenceNumber();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern uint RegisterClipboardFormat(string name);
  [DllImport("kernel32.dll")] static extern IntPtr GlobalAlloc(uint flags, UIntPtr size);
  [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr mem);
  [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr mem);
  [DllImport("kernel32.dll")] static extern IntPtr GlobalFree(IntPtr mem);
  [DllImport("kernel32.dll")] static extern UIntPtr GlobalSize(IntPtr mem);

  static void AssertTrue(bool cond, string msg) { if (!cond) throw new Exception(msg); }

  static void PutBytes(uint format, byte[] bytes) {
    IntPtr mem = GlobalAlloc(0x42, new UIntPtr((uint)bytes.Length));
    AssertTrue(mem != IntPtr.Zero, "GlobalAlloc failed");
    IntPtr ptr = GlobalLock(mem);
    AssertTrue(ptr != IntPtr.Zero, "GlobalLock failed");
    try { Marshal.Copy(bytes, 0, ptr, bytes.Length); }
    finally { GlobalUnlock(mem); }
    if (SetClipboardData(format, mem) == IntPtr.Zero) {
      GlobalFree(mem);
      throw new Exception("SetClipboardData failed for format " + format);
    }
  }

  static byte[] GetBytes(uint format) {
    IntPtr mem = GetClipboardData(format);
    if (mem == IntPtr.Zero) return null;
    ulong len = GlobalSize(mem).ToUInt64();
    if (len == 0) return new byte[0];
    IntPtr ptr = GlobalLock(mem);
    if (ptr == IntPtr.Zero) return null;
    try {
      byte[] buf = new byte[(int)len];
      Marshal.Copy(ptr, buf, 0, buf.Length);
      return buf;
    } finally { GlobalUnlock(mem); }
  }

  static int ReadDwordFormat(string name) {
    uint fmt = RegisterClipboardFormat(name);
    AssertTrue(fmt != 0, "RegisterClipboardFormat failed: " + name);
    AssertTrue(IsClipboardFormatAvailable(fmt), "Missing required privacy format: " + name);
    byte[] bytes = GetBytes(fmt);
    AssertTrue(bytes != null && bytes.Length >= 4, "Corrupt DWORD privacy format: " + name);
    return BitConverter.ToInt32(bytes, 0);
  }

  static void AssertThreePrivacyFlags(IntPtr owner, string phase) {
    AssertTrue(WcuClipboardLease.OpenClipboardWithRetry(owner, 6), "OpenClipboardWithRetry failed in phase: " + phase);
    try {
      AssertTrue(ReadDwordFormat("ExcludeClipboardContentFromMonitorProcessing") == 1, phase + ": ExcludeClipboardContentFromMonitorProcessing != 1");
      AssertTrue(ReadDwordFormat("CanIncludeInClipboardHistory") == 0, phase + ": CanIncludeInClipboardHistory != 0");
      AssertTrue(ReadDwordFormat("CanUploadToCloudClipboard") == 0, phase + ": CanUploadToCloudClipboard != 0");
    } finally { CloseClipboard(); }
  }

  static string ReadUnicode(IntPtr owner) {
    AssertTrue(WcuClipboardLease.OpenClipboardWithRetry(owner, 6), "OpenClipboardWithRetry failed for Unicode read");
    try {
      IntPtr h = GetClipboardData(13);
      AssertTrue(h != IntPtr.Zero, "CF_UNICODETEXT missing");
      IntPtr p = GlobalLock(h);
      try { return Marshal.PtrToStringUni(p); }
      finally { GlobalUnlock(h); }
    } finally { CloseClipboard(); }
  }

  static byte[] BuildDropFiles(string[] paths) {
    var payload = new List<byte>();
    payload.AddRange(BitConverter.GetBytes(20)); // pFiles
    payload.AddRange(BitConverter.GetBytes(0));  // pt.x
    payload.AddRange(BitConverter.GetBytes(0));  // pt.y
    payload.AddRange(BitConverter.GetBytes(0));  // fNC
    payload.AddRange(BitConverter.GetBytes(1));  // fWide = 1
    foreach (string p in paths) payload.AddRange(Encoding.Unicode.GetBytes(p + "\\0"));
    payload.AddRange(Encoding.Unicode.GetBytes("\\0"));
    return payload.ToArray();
  }

  static byte[] BuildSmallDib() {
    byte[] dib = new byte[40 + 48];
    BitConverter.GetBytes(40).CopyTo(dib, 0);
    BitConverter.GetBytes(4).CopyTo(dib, 4);
    BitConverter.GetBytes(4).CopyTo(dib, 8);
    BitConverter.GetBytes((short)1).CopyTo(dib, 12);
    BitConverter.GetBytes((short)24).CopyTo(dib, 14);
    BitConverter.GetBytes(0).CopyTo(dib, 16);
    BitConverter.GetBytes(48).CopyTo(dib, 20);
    for (int i = 40; i < dib.Length; i++) dib[i] = (byte)((i * 53) & 0xFF);
    return dib;
  }

  sealed class DelayedOleTrapOwner : Form {
    internal HashSet<uint> DangerousFormats = new HashSet<uint>();
    internal volatile int DangerousRenderCount;
    protected override void WndProc(ref Message m) {
      if (m.Msg == 0x305 && DangerousFormats.Contains((uint)m.WParam.ToInt32())) {
        DangerousRenderCount++;
        m.Result = IntPtr.Zero;
        return;
      }
      base.WndProc(ref m);
    }
  }

  public static int RunInPrivateStation(string fileA, string fileB) {
    IntPtr original = GetProcessWindowStation();
    IntPtr station = CreateWindowStation("WCU-QA-CLIP-" + Guid.NewGuid().ToString("N"), 0, 0x37f, IntPtr.Zero);
    AssertTrue(station != IntPtr.Zero && SetProcessWindowStation(station), "Failed to attach private WindowStation");
    IntPtr desktop = IntPtr.Zero;
    Exception failure = null;
    int checks = 0;
    try {
      desktop = CreateDesktop("Default", IntPtr.Zero, IntPtr.Zero, 0, 0x1ff, IntPtr.Zero);
      AssertTrue(desktop != IntPtr.Zero, "Failed to create private Desktop");
      var worker = new Thread(delegate() {
        try {
          AssertTrue(SetThreadDesktop(desktop), "SetThreadDesktop failed");
          checks = RunAllClipboardAttacks(fileA, fileB);
        } catch (Exception ex) { failure = ex; }
      });
      worker.IsBackground = true;
      worker.SetApartmentState(ApartmentState.STA);
      worker.Start();
      if (!worker.Join(20000)) throw new TimeoutException("Clipboard private-station harness timed out");
      if (failure != null) throw new Exception("Clipboard red-team failed: " + failure.Message, failure);
    } finally {
      SetProcessWindowStation(original);
      if (desktop != IntPtr.Zero) CloseDesktop(desktop);
      CloseWindowStation(station);
    }
    return checks;
  }

  static int RunAllClipboardAttacks(string fileA, string fileB) {
    int checks = 0;
    int pid = Process.GetCurrentProcess().Id;
    uint fmtHtml = RegisterClipboardFormat("HTML Format");
    uint fmtRtf = RegisterClipboardFormat("Rich Text Format");
    uint fmtEmbed = RegisterClipboardFormat("Embed Source");
    uint fmtObjDesc = RegisterClipboardFormat("Object Descriptor");
    uint fmtFileContents = RegisterClipboardFormat("FileContents");

    using (var consumer = new Form()) {
      IntPtr hwnd = consumer.Handle;

      // T3.1 + T3.2: Dual-phase (write + restore) 3-flag privacy exclusions + 5-format byte-exact restore
      string origUnicode = "用户原剪贴板：2026报表 👨‍👩‍👧‍👦 ¥12,345.67";
      byte[] origHtml = Encoding.UTF8.GetBytes("Version:0.9\\r\\nStartHTML:00000000\\r\\nEndHTML:00000050\\r\\n<div><b>QA</b></div>\\0");
      byte[] origRtf = Encoding.ASCII.GetBytes("{\\\\rtf1\\\\ansi\\\\b QA MultiFormat\\\\b0}\\0");
      byte[] origDrop = BuildDropFiles(new string[] { fileA, fileB });
      byte[] origDib = BuildSmallDib();

      AssertTrue(OpenClipboard(hwnd), "Seed OpenClipboard failed");
      try {
        AssertTrue(EmptyClipboard(), "Seed EmptyClipboard failed");
        PutBytes(13, Encoding.Unicode.GetBytes(origUnicode + "\\0"));
        PutBytes(fmtHtml, origHtml);
        PutBytes(fmtRtf, origRtf);
        PutBytes(15, origDrop);
        PutBytes(8, origDib);
      } finally { CloseClipboard(); }

      using (var lease = new WcuClipboardLease("Agent Leased Payload", true, pid)) {
        AssertTrue(lease.LeaseSequenceNumber > 0, "LeaseSequenceNumber must be non-zero");
        // Phase 1 (WRITE): all 3 privacy flags must be set immediately while lease is active
        AssertThreePrivacyFlags(hwnd, "write_phase_active_lease");
        checks++;

        lease.MarkPasteSent(IntPtr.Zero);
        AssertTrue(ReadUnicode(hwnd) == "Agent Leased Payload", "Target did not receive leased Unicode text");
        AssertTrue(lease.Complete(2000), "Lease did not complete after target read");
        AssertTrue(lease.Restored, "Lease must restore snapshot");
        AssertTrue(lease.RestoredWithPrivacyExclusions, "RestoredWithPrivacyExclusions must be true");
        AssertTrue(lease.PreservedFormatCount >= 5, "Expected >=5 preserved formats, got " + lease.PreservedFormatCount);
        checks++;
      }

      // Phase 2 (RESTORE): all 3 privacy flags MUST STILL be present on restored clipboard!
      AssertThreePrivacyFlags(hwnd, "restore_phase_after_paste");
      checks++;

      // Verify byte-for-byte lossless restoration of all 5 formats
      AssertTrue(OpenClipboard(hwnd), "Post-restore OpenClipboard failed");
      try {
        byte[] rUni = GetBytes(13);
        AssertTrue(rUni != null && Encoding.Unicode.GetString(rUni).TrimEnd('\\0') == origUnicode, "CF_UNICODETEXT mismatch");
        byte[] rHtml = GetBytes(fmtHtml);
        AssertTrue(rHtml != null && rHtml.Length == origHtml.Length, "HTML length mismatch");
        for (int i = 0; i < origHtml.Length; i++) AssertTrue(rHtml[i] == origHtml[i], "HTML byte mismatch");
        byte[] rRtf = GetBytes(fmtRtf);
        AssertTrue(rRtf != null && rRtf.Length == origRtf.Length, "RTF length mismatch");
        for (int i = 0; i < origRtf.Length; i++) AssertTrue(rRtf[i] == origRtf[i], "RTF byte mismatch");
        byte[] rDrop = GetBytes(15);
        AssertTrue(rDrop != null && rDrop.Length == origDrop.Length, "CF_HDROP length mismatch");
        for (int i = 0; i < origDrop.Length; i++) AssertTrue(rDrop[i] == origDrop[i], "CF_HDROP byte mismatch");
        byte[] rDib = GetBytes(8);
        AssertTrue(rDib != null && rDib.Length == origDib.Length, "CF_DIB length mismatch");
        for (int i = 0; i < origDib.Length; i++) AssertTrue(rDib[i] == origDib[i], "CF_DIB byte mismatch");
      } finally { CloseClipboard(); }
      checks++;

      // T3.3: Cancelled-before-dispatch rollback MUST ALSO write all 3 privacy exclusions on restore
      Clipboard.SetText("CANCEL_ROLLBACK_ORIGINAL");
      using (var cancelledLease = new WcuClipboardLease("NEVER_SENT_SECRET", true, pid)) {
        AssertThreePrivacyFlags(hwnd, "cancelled_lease_write_phase");
        cancelledLease.Dispose();
        cancelledLease.Complete(2000);
        AssertTrue(cancelledLease.Restored, "Cancelled lease must restore previous clipboard");
        AssertTrue(cancelledLease.RestoredWithPrivacyExclusions, "Cancelled lease restore must carry privacy exclusions");
      }
      AssertThreePrivacyFlags(hwnd, "cancelled_lease_restore_phase");
      AssertTrue(ReadUnicode(hwnd) == "CANCEL_ROLLBACK_ORIGINAL", "Cancelled lease did not restore original text");
      checks++;

      // T3.4a: OpenClipboardWithRetry exponential/increasing backoff recovery under transient contention (65ms)
      {
        var lockedEvt = new ManualResetEvent(false);
        var holder = new Thread(delegate() {
          if (OpenClipboard(IntPtr.Zero)) {
            lockedEvt.Set();
            Thread.Sleep(65);
            CloseClipboard();
          } else { lockedEvt.Set(); }
        });
        holder.IsBackground = true;
        holder.Start();
        AssertTrue(lockedEvt.WaitOne(1000), "Transient lock holder did not start");
        var sw = Stopwatch.StartNew();
        bool ok = WcuClipboardLease.OpenClipboardWithRetry(hwnd, 6);
        sw.Stop();
        holder.Join(1000);
        AssertTrue(ok, "OpenClipboardWithRetry must recover after 65ms contention");
        CloseClipboard();
        AssertTrue(sw.ElapsedMilliseconds >= 25, "Expected backoff sleep >=25ms, got " + sw.ElapsedMilliseconds);
        checks++;
      }

      // T3.4b: OpenClipboardWithRetry exhaustion under sustained lock (340ms > sum(10+20+35+55+80=200ms))
      //        Must back off full schedule (>=170ms) and return false cleanly, and lease ctor fails closed!
      {
        Clipboard.SetText("KEEP_WHEN_LOCKED");
        var lockedEvt = new ManualResetEvent(false);
        var releaseEvt = new ManualResetEvent(false);
        var holder = new Thread(delegate() {
          if (OpenClipboard(IntPtr.Zero)) {
            lockedEvt.Set();
            releaseEvt.WaitOne(2000);
            CloseClipboard();
          } else { lockedEvt.Set(); }
        });
        holder.IsBackground = true;
        holder.Start();
        AssertTrue(lockedEvt.WaitOne(1000), "Sustained lock holder did not start");
        try {
          var sw = Stopwatch.StartNew();
          bool ok = WcuClipboardLease.OpenClipboardWithRetry(hwnd, 6);
          sw.Stop();
          AssertTrue(!ok, "OpenClipboardWithRetry must return false while clipboard remains locked");
          AssertTrue(sw.ElapsedMilliseconds >= 170, "Expected full backoff >=170ms (10+20+35+55+80), got " + sw.ElapsedMilliseconds);

          bool ctorThrew = false;
          try {
            using (var busyLease = new WcuClipboardLease("SHOULD_FAIL", true, pid)) { }
          } catch (InvalidOperationException ex) {
            ctorThrew = ex.InnerException != null && ex.InnerException.Message.Contains("Clipboard is busy");
          }
          AssertTrue(ctorThrew, "WcuClipboardLease ctor must throw Clipboard is busy when lock exhausted");
        } finally {
          releaseEvt.Set();
          holder.Join(1500);
        }
        AssertTrue(ReadUnicode(hwnd) == "KEEP_WHEN_LOCKED", "Failed busy lease must not corrupt existing clipboard");
        checks++;
      }

      // T3.5a: Sequence-number guard (mid-lease user copy MUST NOT be overwritten on lease close)
      Clipboard.SetText("OLD_BEFORE_MID_COPY");
      using (var seqLease = new WcuClipboardLease("TEMP_AGENT_TEXT", true, pid)) {
        uint seqAtLease = seqLease.LeaseSequenceNumber;
        AssertTrue(seqAtLease > 0, "LeaseSequenceNumber missing");
        Clipboard.SetText("USER_MID_LEASE_FRESH_COPY");
        uint seqAfterUser = GetClipboardSequenceNumber();
        AssertTrue(seqAfterUser != seqAtLease, "Sequence number must advance on user copy");
        seqLease.Dispose();
        seqLease.Complete(2000);
        AssertTrue(!seqLease.Restored, "Lease MUST NOT restore after user copied new clipboard content");
      }
      AssertTrue(ReadUnicode(hwnd) == "USER_MID_LEASE_FRESH_COPY", "User mid-lease copy was overwritten!");
      checks++;

      // T3.5b: Sequence-number guard AFTER WM_RENDERFORMAT read (user copies right before restore)
      Clipboard.SetText("OLD_BEFORE_POST_READ_COPY");
      using (var postReadLease = new WcuClipboardLease("RENDERED_AGENT_TEXT", true, pid)) {
        AssertTrue(ReadUnicode(hwnd) == "RENDERED_AGENT_TEXT", "Post-read lease did not render text");
        // Before MarkPasteSent triggers restore, user copies fresh content!
        Clipboard.SetText("USER_POST_READ_FRESH_COPY");
        postReadLease.MarkPasteSent(IntPtr.Zero);
        postReadLease.Complete(2000);
        AssertTrue(!postReadLease.Restored, "Lease MUST NOT overwrite user copy made after WM_RENDERFORMAT");
      }
      AssertTrue(ReadUnicode(hwnd) == "USER_POST_READ_FRESH_COPY", "User post-read copy was overwritten!");
      checks++;

      // T3.6a: Oversized CF_DIB (>16MB) skipped without OOM while CF_UNICODETEXT is restored
      byte[] hugeDib = new byte[WcuClipboardLease.MaxDibBytes + 8192];
      BitConverter.GetBytes(40).CopyTo(hugeDib, 0);
      AssertTrue(OpenClipboard(hwnd), "OpenClipboard failed for huge DIB");
      try {
        EmptyClipboard();
        PutBytes(13, Encoding.Unicode.GetBytes("TEXT_SURVIVES_HUGE_DIB\\0"));
        PutBytes(8, hugeDib);
      } finally { CloseClipboard(); }
      using (var dibLease = new WcuClipboardLease("OVER_HUGE_DIB", true, pid)) {
        dibLease.Dispose();
        dibLease.Complete(2000);
        AssertTrue(dibLease.Restored, "Lease over >16MB DIB must still restore text");
      }
      AssertTrue(OpenClipboard(hwnd), "Post huge-DIB OpenClipboard failed");
      try {
        byte[] rUni = GetBytes(13);
        AssertTrue(rUni != null && Encoding.Unicode.GetString(rUni).TrimEnd('\\0') == "TEXT_SURVIVES_HUGE_DIB", "Text missing after >16MB DIB skip");
        AssertTrue(!IsClipboardFormatAvailable(8), ">16MB CF_DIB must be skipped");
      } finally { CloseClipboard(); }
      checks++;

      // T3.6b: Dangerous delayed OLE formats (Embed Source, Object Descriptor, FileContents)
      //        MUST trigger 0 WM_RENDERFORMAT callbacks during snapshot!
      using (var oleTrap = new DelayedOleTrapOwner()) {
        oleTrap.DangerousFormats.Add(fmtEmbed);
        oleTrap.DangerousFormats.Add(fmtObjDesc);
        oleTrap.DangerousFormats.Add(fmtFileContents);
        IntPtr oleHwnd = oleTrap.Handle;
        AssertTrue(OpenClipboard(oleHwnd), "OpenClipboard failed for OLE trap");
        try {
          EmptyClipboard();
          PutBytes(13, Encoding.Unicode.GetBytes("SAFE_TEXT_NEXT_TO_OLE\\0"));
          SetClipboardData(fmtEmbed, IntPtr.Zero);
          SetClipboardData(fmtObjDesc, IntPtr.Zero);
          SetClipboardData(fmtFileContents, IntPtr.Zero);
        } finally { CloseClipboard(); }
        using (var oleLease = new WcuClipboardLease("OVER_OLE_TRAP", true, pid)) {
          oleLease.Dispose();
          oleLease.Complete(2000);
          AssertTrue(oleLease.Restored, "Lease over delayed OLE must restore safe text");
        }
        AssertTrue(oleTrap.DangerousRenderCount == 0, "Dangerous delayed OLE rendered " + oleTrap.DangerousRenderCount + " time(s)!");
        AssertTrue(ReadUnicode(hwnd) == "SAFE_TEXT_NEXT_TO_OLE", "Safe text next to OLE not restored");
        checks++;
      }

      // T3.7 (RED-13 upgraded): Foreign clipboard monitor reading before target MUST be denied plaintext,
      // MUST NOT mark target-read or prematurely restore, and lease close restores previous user clipboard!
      Clipboard.SetText("OLD_BEFORE_MONITOR_PEEK");
      int fakeTargetPid = pid + 50000;
      using (var monitorLease = new WcuClipboardLease("TARGET_STILL_NEEDS_THIS", true, fakeTargetPid)) {
        // Current process (pid != fakeTargetPid) peeks clipboard like a 3rd-party monitor -> RED-13 refuses Render()!
        bool peekDenied = false;
        try {
          string peeked = ReadUnicode(hwnd);
          peekDenied = String.IsNullOrEmpty(peeked);
        } catch {
          peekDenied = true;
        }
        AssertTrue(peekDenied, "RED-13: Foreign monitor must NOT receive leased plaintext");
        AssertTrue(monitorLease.RejectedRequestCount >= 1 && monitorLease.LastRejectedProcessId == (uint)pid, "RED-13: Rejected foreign monitor PID must be recorded");
        monitorLease.MarkPasteSent(IntPtr.Zero);
        // Because reader PID != expectedProcessId, Complete(150) must NOT prematurely confirm or restore!
        bool confirmedByTarget = monitorLease.Complete(150);
        AssertTrue(!confirmedByTarget, "Foreign monitor read must NOT be treated as target paste confirmation");
        AssertTrue(!monitorLease.Restored, "Old clipboard must NOT overwrite payload after foreign monitor peek");
        monitorLease.Dispose();
        monitorLease.Complete(1000);
        AssertTrue(monitorLease.Restored, "Lease close after foreign monitor denial must restore previous user clipboard");
      }
      AssertTrue(ReadUnicode(hwnd) == "OLD_BEFORE_MONITOR_PEEK", "Previous user clipboard must be intact after foreign monitor lease closes");
      checks++;
    }
    return checks;
  }
}
'@

$passed = [QaClipboardRedTeam]::RunInPrivateStation($FileA, $FileB)
Write-Output ("CLIPBOARD_REDTEAM_OK:" + $passed)
`;
    fs.writeFileSync(clipPsPath, '\ufeff' + clipPs, 'utf8');
    // clipDllPath is compiled with .NET Framework 4.x csc.exe; run its DLL harness on Windows PowerShell 5.1.
    const clipOut = runPsScript(
      clipPsPath,
      ['-ClipboardDll', clipDllPath, '-FileA', dropFileA, '-FileB', dropFileB],
      60000,
      WINDOWS_POWERSHELL_EXE,
    );
    const clipMatch = /CLIPBOARD_REDTEAM_OK:(\d+)/.exec(clipOut);
    assert.ok(clipMatch, `Expected CLIPBOARD_REDTEAM_OK marker, got:\n${clipOut}`);
    summary.clipboardRedTeamChecks = Number(clipMatch[1]);
    assert.equal(summary.clipboardRedTeamChecks, 12);
  }

  console.log(
    `PASS v7-w5-qa-dialog-and-ime (` +
      `dialogCases=${summary.dialogCases}, ` +
      `liveWin32InspectDialog=${summary.liveWin32InspectDialogChecks}, ` +
      `pathFenceBlocks=${summary.pathFenceBlocks}, ` +
      `pathFencePositiveControls=${summary.pathFencePositiveControls}, ` +
      `imProcessGuardChecks=${summary.imProcessGuardChecks}, ` +
      `clipboardRedTeamChecks=${summary.clipboardRedTeamChecks}` +
      `)`,
  );
} finally {
  // Explicitly remove every Windows directory junction FIRST (link itself only, never traversing targets!)
  for (const junc of createdJunctions.reverse()) {
    try {
      if (fs.existsSync(junc) || fs.lstatSync(junc)) {
        fs.rmdirSync(junc);
      }
    } catch {}
  }
  // Verify junction target file survived junction removal intact before cleaning tmpRoot
  const outsideCheck = path.join(tmpRoot, 'path-fence', 'outside_secrets', 'confidential.pdf');
  if (fs.existsSync(path.join(tmpRoot, 'path-fence', 'outside_secrets'))) {
    assert.equal(
      fs.existsSync(outsideCheck),
      true,
      'Safety invariant violated: removing junction must never delete target directory contents',
    );
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
