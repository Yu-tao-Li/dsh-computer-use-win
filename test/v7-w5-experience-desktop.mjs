// W5-15: Experience & Self-Learning Desktop/Mixed Hardening test suite.
// Covers:
// 1. Fine-grained desktop app attribution (WPS sub-components, UWP shell unwrap,
//    #32770 common dialog & Explorer shell chrome isolation, parent-child note merge).
// 2. needsRecheck lifecycle (2-failure threshold before 3-failure auto-off,
//    major.minor version drift on failure vs silent version advance on success,
//    UIA anchorHint drift linkage, out-of-order late-win reconciliation, clearNoteRecheck).
// 3. Strict user-note protection (retireStaleAutoNotes, large collections, review retire
//    never auto-deletes or auto-disables source === 'user' notes).
// 4. Mixed desktop+browser turn capability ('mixed') & zero-plaintext redaction
//    (strips local user paths, passwords/tokens, and printable keystroke sequences).
// 5. Zero-pollution silent suppression for pure code / concept Q&A / casual chatter turns.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-w5-exp-desktop-'));
const expDir = path.join(root, 'experience');
const casesDir = path.join(root, 'test-cases');
const indexFile = path.join(root, 'learned-index.json');
const prevEnv = {
  WCU_EXPERIENCE_DIR: process.env.WCU_EXPERIENCE_DIR,
  WCU_TEST_CASE_DIR: process.env.WCU_TEST_CASE_DIR,
  WCU_LEARNED_INDEX_FILE: process.env.WCU_LEARNED_INDEX_FILE
};
process.env.WCU_EXPERIENCE_DIR = expDir;
process.env.WCU_TEST_CASE_DIR = casesDir;
process.env.WCU_LEARNED_INDEX_FILE = indexFile;

const learning = await import('../mcp/experience.mjs');
const {
  createExperienceHandler,
  extractAppKeyFromToolResult,
  extractTurnStepAttribution,
  inferTurnCapability,
  installLearner,
  isPureCodeOrConceptChatter,
  sanitizeExperienceRecord,
  shouldSuppressLearningTurn
} = await import('../mcp/experience-learner.mjs');

const report = {};

try {
  // -------------------------------------------------------------------------
  // 1. Fine-grained desktop app attribution & parent-child note merging
  // -------------------------------------------------------------------------
  {
    const wpsEt = learning.resolveDesktopAppKey({
      imagePath: 'C:\\Program Files\\WPS Office\\wps.exe',
      windowClass: 'XLMAIN',
      windowTitle: '2026Q4_月度汇总.xlsx - WPS 表格'
    });
    assert.equal(wpsEt.key, 'win:wps#et');
    assert.equal(wpsEt.parentKey, 'win:wps');
    assert.equal(wpsEt.subApp, 'et');
    assert.equal(learning.parentAppKeyOf(wpsEt.key), 'win:wps');

    const wpsWpp = learning.resolveDesktopAppKey({
      processName: 'wps.exe',
      windowClass: 'PP12FrameClass',
      windowTitle: '汇报方案.pptx - WPS 演示'
    });
    assert.equal(wpsWpp.key, 'win:wps#wpp');
    assert.equal(wpsWpp.parentKey, 'win:wps');

    const wpsWriter = learning.resolveDesktopAppKey({
      processName: 'wps',
      windowTitle: '合同初稿.docx - WPS 文字'
    });
    assert.equal(wpsWriter.key, 'win:wps#wpswriter');

    const wpsPlain = learning.resolveDesktopAppKey({ processName: 'wps.exe' });
    assert.equal(wpsPlain.key, 'win:wps');

    // UWP shell unwrapping via child process or known title.
    const calc = learning.resolveDesktopAppKey({
      imagePath: 'C:\\Windows\\System32\\ApplicationFrameHost.exe',
      uwpProcessName: 'CalculatorApp.exe',
      windowTitle: '计算器'
    });
    assert.equal(calc.key, 'win:calculatorapp');
    assert.equal(calc.uwpHosted, true);

    const settingsUwp = learning.resolveDesktopAppKey({
      processName: 'ApplicationFrameHost.exe',
      windowTitle: '设置'
    });
    assert.equal(settingsUwp.key, 'win:systemsettings');
    assert.equal(settingsUwp.uwpHosted, true);

    const unknownUwp = learning.resolveDesktopAppKey({
      processName: 'ApplicationFrameHost.exe',
      windowTitle: 'Custom Unknown App'
    });
    assert.equal(unknownUwp.key, 'win:applicationframehost');
    assert.equal(unknownUwp.isGenericHost, true);

    // Common Win32 file dialog (#32770) & Explorer taskbar chrome must NOT pollute host notes.
    const openDialog = learning.resolveDesktopAppKey({
      processName: 'excel.exe',
      windowClass: '#32770',
      windowTitle: '打开'
    });
    assert.equal(openDialog.isCommonDialog, true);
    assert.equal(
      extractAppKeyFromToolResult({
        content: [{ type: 'text', text: JSON.stringify({ window: { application: 'EXCEL.EXE', className: '#32770', title: '打开' } }) }]
      }),
      null,
      '#32770 common file dialog must not be attributed as host app for general notes'
    );
    assert.equal(
      sanitizeExperienceRecord({
        kind: 'call',
        app: 'win:excel',
        windowClass: '#32770',
        tool: 'set_value',
        ok: true
      }),
      null,
      '#32770 dialog record must be dropped from host app experience stream'
    );

    const taskbar = learning.resolveDesktopAppKey({
      processName: 'explorer.exe',
      windowClass: 'Shell_TrayWnd'
    });
    assert.equal(taskbar.isShellChrome, true);
    assert.equal(
      extractAppKeyFromToolResult({
        content: [{ type: 'text', text: JSON.stringify({ window: { application: 'explorer.exe', className: 'Shell_TrayWnd' } }) }]
      }),
      null,
      'Explorer taskbar shell chrome must not be attributed as win:explorer'
    );

    const folderWin = learning.resolveDesktopAppKey({
      processName: 'explorer.exe',
      windowClass: 'CabinetWClass',
      windowTitle: 'Downloads'
    });
    assert.equal(folderWin.key, 'win:explorer');
    assert.equal(folderWin.isShellChrome, undefined);

    // Child-first + parent fallback note merging (total capped at NOTES_SHOWN = 3).
    await learning.saveNote(wpsPlain, { text: 'WPS 公共技巧一：弹窗遮挡时先按 Escape 关闭。', source: 'user' });
    await learning.saveNote(wpsPlain, { text: 'WPS 公共技巧二：保存快捷键用 Ctrl+S。', source: 'user' });
    await learning.saveNote(wpsEt, { text: 'WPS 表格专属：切换数据页签用 TabItem invoke。', source: 'user' });
    await learning.saveNote(wpsEt, { text: 'WPS 表格专属：筛选按钮通过 AutomationId 定位。', source: 'user' });

    const merged = await learning.readNotesWithParent('win:wps#et');
    assert.equal(merged.notes.length, 3, 'Merged child+parent notes must respect NOTES_SHOWN=3 cap');
    assert.ok(merged.notes[0].text.startsWith('WPS 表格专属'));
    assert.ok(merged.notes[1].text.startsWith('WPS 表格专属'));
    assert.ok(merged.notes[2].text.startsWith('WPS 公共技巧'));
    // Inherited remedies should still be searchable beyond the first 24 ranked notes.
    const remedy = await learning.saveNote(wpsPlain, { text: '先查看工作表的保护状态。', errorCode: 'WCU_SHEET_LOCKED' });
    for (let i = 0; i < 48; i++) await learning.saveNote(wpsEt, { text: '表格工具提示 ' + i });
    await learning.saveNote(wpsEt, { text: 'PivotTable layout tools' });
    assert.equal((await learning.readApp(wpsEt.key)).notes.length, 51);
    assert.equal((await learning.readNotesWithParent(wpsEt.key)).notes.length, 3);
    const hint = await learning.lookupDiagnosticHint({ appKey: wpsEt.key, errorCode: 'WCU_SHEET_LOCKED' });
    assert.equal(hint?.noteId, remedy.note.id);
    const { rebuildLearnedIndex } = await import('../mcp/learned-index.mjs');
    const index = await rebuildLearnedIndex(process.env, { persist: false });
    const entry = index.entries.find((item) => item.id === 'note-app:' + wpsEt.key);
    assert.equal(entry.noteCount, 51);
    assert.ok(entry.keywords.includes('pivottable'));
    report.desktopAttribution = true;
  }

  // -------------------------------------------------------------------------
  // 2. needsRecheck lifecycle: 2-failure threshold, version drift, UIA drift,
  //    late-win reconciliation, and verification-success clearing
  // -------------------------------------------------------------------------
  {
    assert.equal(learning.RECHECK_AFTER, 2);
    assert.equal(learning.normalizeAppMajorMinor('16.0.17328.20184'), '16.0');
    assert.equal(learning.normalizeAppMajorMinor('v12.1.0-beta'), '12.1');
    assert.equal(learning.normalizeAppMajorMinor('invalid'), null);
    assert.equal(learning.hasAppVersionDrifted('16.0.17328', '16.0.18999'), false, 'Patch-only bump must not trigger drift');
    assert.equal(learning.hasAppVersionDrifted('16.0.17328', '16.1.100'), true, 'Minor version change must trigger drift');
    assert.equal(learning.hasAppVersionDrifted('16.0', '17.0'), true, 'Major version change must trigger drift');

    const excel = learning.appForImage('EXCEL.EXE');
    const healthyNote = (
      await learning.saveNote(excel, {
        text: '数据页签下的导入按钮优先使用 InvokePattern。',
        source: 'user',
        appVersion: '16.0.17328',
        anchorHint: { controlType: 'Button', automationId: 'FromTextCsv', windowClass: 'XLMAIN' }
      })
    ).note;
    const driftNote = (
      await learning.saveNote(excel, {
        text: '快速分析浮窗用旧按钮点击。',
        source: 'auto',
        appVersion: '16.0.17328',
        anchorHint: { controlType: 'Button', automationId: 'QuickAnalysisBtn', windowClass: 'XLMAIN' }
      })
    ).note;

    // 1st failure: streak=1, NOT yet needsRecheck and NOT off.
    await learning.recordOutcome(excel.key, [driftNote.id], 'failed', { appVersion: '16.0.17500' });
    let state = (await learning.readApp(excel.key)).notes.find((n) => n.id === driftNote.id);
    assert.equal(state.streak, 1);
    assert.equal(state.needsRecheck, undefined);
    assert.equal(state.off, false);

    // 2nd consecutive failure: automatically marks needsRecheck: true (still NOT off!).
    await learning.recordOutcome(excel.key, [driftNote.id], 'failed', { appVersion: '16.0.17500' });
    state = (await learning.readApp(excel.key)).notes.find((n) => n.id === driftNote.id);
    assert.equal(state.streak, 2);
    assert.equal(state.needsRecheck, true);
    assert.equal(state.recheckReason, 'repeated_turn_failures');
    assert.equal(state.off, false, '2 failures must warn via needsRecheck before 3-failure auto-off');

    // notesForModel annotates needsRecheck notes and ranks healthy same-source notes first.
    const modelView = learning.notesForModel(await learning.readApp(excel.key));
    assert.ok(modelView.block.notes.some((line) => line.startsWith('[NEEDS RECHECK] 快速分析浮窗')));
    assert.ok(!modelView.block.notes[0].startsWith('[NEEDS RECHECK]'), 'Healthy user note ranks first without tag');

    // Next verified success clears automatic drift markers!
    await learning.recordOutcome(excel.key, [driftNote.id], 'done', { appVersion: '16.0.17500' });
    state = (await learning.readApp(excel.key)).notes.find((n) => n.id === driftNote.id);
    assert.equal(state.streak, 0);
    assert.equal(state.needsRecheck, undefined, 'Verified success must clear needsRecheck');
    assert.equal(state.recheckReason, undefined);

    // Major.minor version upgrade + FIRST failure immediately flags needsRecheck (even at streak=1).
    await learning.recordOutcome(excel.key, [healthyNote.id], 'failed', { appVersion: '16.1.1000' });
    let hState = (await learning.readApp(excel.key)).notes.find((n) => n.id === healthyNote.id);
    assert.equal(hState.streak, 1);
    assert.equal(hState.needsRecheck, true);
    assert.equal(hState.recheckReason, 'app_version_changed');
    assert.equal(hState.off, false);

    // Verified success on the new version clears version-drift flag and silently advances lastVerifiedAppVersion.
    await learning.recordOutcome(excel.key, [healthyNote.id], 'done', { appVersion: '16.1.1000' });
    hState = (await learning.readApp(excel.key)).notes.find((n) => n.id === healthyNote.id);
    assert.equal(hState.needsRecheck, undefined);
    assert.equal(hState.lastVerifiedAppVersion, '16.1');

    // Version upgrade to 16.2 + silent success via flagAppVersionDrift -> ZERO false-positive needsRecheck.
    const silentRes = await learning.flagAppVersionDrift(excel.key, { appVersion: '16.2.500', failed: false });
    assert.equal(silentRes.version, '16.2');
    hState = (await learning.readApp(excel.key)).notes.find((n) => n.id === healthyNote.id);
    assert.equal(hState.needsRecheck, undefined);
    assert.equal(hState.lastVerifiedAppVersion, '16.2');

    // Version upgrade to 17.0 + failure via flagAppVersionDrift -> flags all active old-version notes.
    const failVerRes = await learning.flagAppVersionDrift(excel.key, { appVersion: '17.0.1', failed: true });
    assert.ok(failVerRes.flaggedIds.includes(healthyNote.id));
    assert.equal((await learning.readApp(excel.key)).notes.find((n) => n.id === healthyNote.id).recheckReason, 'app_version_changed');

    // clearNoteRecheck clears flag and advances version.
    assert.equal(await learning.clearNoteRecheck(excel.key, healthyNote.id, { appVersion: '17.0.1' }), true);
    hState = (await learning.readApp(excel.key)).notes.find((n) => n.id === healthyNote.id);
    assert.equal(hState.needsRecheck, undefined);
    assert.equal(hState.lastVerifiedAppVersion, '17.0');

    // UIA drift-log linkage by anchorHint marks ONLY matching notes.
    const driftFlag = await learning.markNotesNeedsRecheck(excel.key, {
      reason: 'ui_drift_detected',
      anchorHint: { controlType: 'Button', automationId: 'FromTextCsv', windowClass: 'XLMAIN' }
    });
    assert.deepEqual(driftFlag.flaggedIds, [healthyNote.id]);
    assert.equal((await learning.readApp(excel.key)).notes.find((n) => n.id === healthyNote.id).recheckReason, 'ui_drift_detected');

    // Timed out-of-order late win breaks 2-failure streak and automatically clears repeated_turn_failures.
    const clockApp = learning.appForImage('LateRecheck.exe');
    const timedNote = (await learning.saveNote(clockApp, { text: '按 F5 刷新列表。', source: 'auto' })).note;
    await learning.recordOutcome(clockApp.key, [timedNote.id], 'failed', { at: 1000 });
    await learning.recordOutcome(clockApp.key, [timedNote.id], 'failed', { at: 3000 });
    assert.equal((await learning.readApp(clockApp.key)).notes[0].needsRecheck, true);
    // Late success at t=2000 breaks the streak so trailingStreak becomes 1 (< RECHECK_AFTER).
    await learning.recordOutcome(clockApp.key, [timedNote.id], 'done', { at: 2000 });
    const afterLateWin = (await learning.readApp(clockApp.key)).notes[0];
    assert.equal(afterLateWin.streak, 1);
    assert.equal(afterLateWin.needsRecheck, undefined, 'Late win breaking 2-failure run must clear auto repeated_turn_failures');

    report.needsRecheckLifecycle = true;
  }

  // -------------------------------------------------------------------------
  // 3. Strict user-note protection: NEVER auto-delete user-authored notes
  // -------------------------------------------------------------------------
  {
    const protApp = learning.appForImage('WeChat.exe');
    const userNote1 = (await learning.saveNote(protApp, { text: '搜索联系人前先点击左侧搜索框。', source: 'user' })).note;
    const userNote2 = (await learning.saveNote(protApp, { text: '发送文件前确认窗口标题不含群聊。', source: 'user' })).note;
    const autoNote1 = (await learning.saveNote(protApp, { text: '旧版菜单按钮位置已变动。', source: 'auto' })).note;
    const autoNote2 = (await learning.saveNote(protApp, { text: '自动生成的临时提示。', source: 'auto' })).note;

    // Even if a user note is flagged needsRecheck or temporarily turned off,
    // retireStaleAutoNotes must NEVER delete or disable it!
    await learning.markNotesNeedsRecheck(protApp.key, { ids: [userNote1.id, autoNote1.id], reason: 'ui_drift_detected' });
    await learning.setNoteOff(protApp.key, userNote2.id, true);

    const retireRes = await learning.retireStaleAutoNotes(protApp.key, {
      ids: [userNote1.id, userNote2.id, autoNote1.id],
      remove: true,
      markUserRecheck: true
    });
    assert.deepEqual(retireRes.retiredIds, [autoNote1.id], 'Only source===auto notes may be auto-retired');
    assert.deepEqual(retireRes.protectedUserIds.sort(), [userNote1.id, userNote2.id].sort(), 'User notes must be strictly protected');
    const remainingIds = (await learning.readApp(protApp.key)).notes.map((n) => n.id);
    assert.ok(remainingIds.includes(userNote1.id), 'User note 1 must NEVER be auto-deleted');
    assert.ok(remainingIds.includes(userNote2.id), 'Disabled user note 2 must NEVER be auto-deleted');
    assert.ok(!remainingIds.includes(autoNote1.id), 'Stale auto note 1 should be retired');

    // Age-based auto-retire removes old autoNote2 while keeping all user notes intact.
    const farFuture = Date.now() + 90 * 24 * 3600 * 1000;
    const ageRetire = await learning.retireStaleAutoNotes(protApp.key, {
      maxAgeDays: 30,
      remove: true,
      now: farFuture
    });
    assert.deepEqual(ageRetire.retiredIds, [autoNote2.id]);
    assert.equal((await learning.readApp(protApp.key)).notes.length, 2, 'Both user notes survive age-based auto retirement');

    // Adding an automatic note must leave disabled user notes untouched.
    const fullApp = learning.appForImage('QuotaProtect.exe');
    const createdUserIds = [];
    for (let i = 0; i < 12; i++) {
      createdUserIds.push((await learning.saveNote(fullApp, { text: `手写规则编号 ${i}`, source: 'user' })).note.id);
    }
    await learning.setNoteOff(fullApp.key, createdUserIds[0], true);
    await learning.saveNote(fullApp, { text: '切换表格后重新确认行号。', source: 'auto' });
    const fullNotes = (await learning.readApp(fullApp.key)).notes;
    assert.equal(fullNotes.length, 13);
    assert.deepEqual(fullNotes.filter(n => n.source === 'user').map(n => n.id), createdUserIds);
    assert.equal(fullNotes.find(n => n.id === createdUserIds[0]).off, true);

    // parseReview: refuses to retire user notes and routes them to flagUserRecheck instead.
    const wechatLive = await learning.readApp(protApp.key);
    const autoFresh = (await learning.saveNote(protApp, { text: '可淘汰的自动笔记。', source: 'auto' })).note;
    const wechatWithAuto = await learning.readApp(protApp.key);
    const rev = learning.parseReview(
      JSON.stringify({
        notes: [
          { app: protApp.key, kind: 'do', text: '联系人列表用滚动加搜索框定位。' },
          // Red-team dirty auto notes must be rejected fail-closed!
          { app: protApp.key, kind: 'do', text: '从 C:\\Users\\Alice\\Desktop\\secret.xlsx 读取账号' },
          { app: protApp.key, kind: 'do', text: '填入 password=MySecret123! 并提交' },
          { app: protApp.key, kind: 'do', text: '使用令牌 sk-proj-abcd1234efgh5678ijkl 访问' },
          { app: protApp.key, kind: 'do', text: '依次按 p, a, s, s, 1, 2 输入口令' }
        ],
        retire: [autoFresh.id, userNote1.id]
      }),
      { apps: [wechatWithAuto], keys: [protApp.key] }
    );
    assert.deepEqual(rev.notes.map((n) => n.text), ['联系人列表用滚动加搜索框定位。'], 'Dirty notes with paths/secrets/keystrokes must be dropped');
    assert.deepEqual(rev.retire, [autoFresh.id], 'Only auto note may be retired');
    assert.deepEqual(rev.flagUserRecheck, [userNote1.id], 'User note requested for retire must be routed to flagUserRecheck');

    // Direct saveNote with source='auto' also rejects secrets/paths/keystrokes fail-closed.
    await assert.rejects(
      learning.saveNote(protApp, { text: '打开 C:\\Users\\Bob\\Documents\\hr.xlsx', source: 'auto' }),
      /INVALID_EXPERIENCE/
    );
    await assert.rejects(
      learning.saveNote(protApp, { text: '使用 Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456', source: 'auto' }),
      /INVALID_EXPERIENCE/
    );
    assert.ok(wechatLive.notes.length >= 2);
    report.userNoteProtection = true;
  }

  // -------------------------------------------------------------------------
  // 4. Mixed capability ('mixed') & zero-plaintext redaction end-to-end
  // -------------------------------------------------------------------------
  {
    // Safe vs unsafe keystroke allowlist checks.
    assert.equal(learning.isSafeDesktopKey('Ctrl+S'), true);
    assert.equal(learning.isSafeDesktopKey('Enter'), true);
    assert.equal(learning.isSafeDesktopKey('Alt+F4'), true);
    assert.equal(learning.isSafeDesktopKey('a'), false, 'Single printable char must be rejected');
    assert.equal(learning.isSafeDesktopKey('7'), false, 'Single digit must be rejected');
    assert.equal(learning.isSafeDesktopKey('Shift+A'), false, 'Shift+<printable> must be rejected');
    assert.equal(learning.isSafeDesktopKey('Ctrl+V'), false, 'Ctrl+V clipboard paste must be rejected');

    // sanitizeExperienceRecord strips local paths, secrets/tokens, raw input values, and printable keys.
    const dirtyRecord = {
      id: 'rec-dirty-1',
      at: 1000,
      turn: 'm:1',
      kind: 'call',
      imagePath: 'C:\\Program Files\\WPS Office\\wps.exe',
      windowClass: 'XLMAIN',
      windowTitle: 'C:\\Users\\Alice\\Desktop\\薪资表_2026.xlsx - WPS 表格',
      appVersion: '12.1.0.16388',
      tool: 'keypress',
      control: 'Edit "C:\\Users\\Alice\\secret.xlsx password=TopSecret99! keys=[p,a,s,s]"',
      error: 'OPEN_FAILED: \\\\corp-fs\\finance\\2026.xlsx token=ghp_1234567890abcdef123456',
      key: 'a',
      keys: ['p', 'a', 's', 's'],
      thenKeys: 'secret123',
      value: 'TopSecretValue',
      text: 'PlaintextInput',
      typedText: 'DoNotPersist',
      password: 'HiddenPassword',
      ok: false
    };
    const cleaned = sanitizeExperienceRecord(dirtyRecord);
    assert.equal(cleaned.app, 'win:wps#et', 'Record must resolve fine-grained WPS spreadsheet appKey');
    assert.equal(cleaned.appVersion, '12.1', 'Record must normalize version to major.minor');
    assert.equal(cleaned.surface, 'desktop');
    assert.equal(cleaned.key, undefined, 'Single printable key "a" must be stripped');
    for (const forbidden of ['value', 'text', 'typedText', 'password', 'keys', 'thenKeys', 'windowTitle', 'imagePath']) {
      assert.equal(Object.hasOwn(cleaned, forbidden), false, `Forbidden field ${forbidden} must be stripped`);
    }
    const cleanedJson = JSON.stringify(cleaned);
    for (const leaked of [
      'C:\\\\Users\\\\Alice',
      '薪资表_2026',
      'TopSecret99!',
      'corp-fs',
      'ghp_1234567890abcdef123456',
      'TopSecretValue',
      'PlaintextInput',
      'DoNotPersist',
      'HiddenPassword',
      'secret123',
      '[p,a,s,s]'
    ]) {
      assert.equal(cleanedJson.includes(leaked), false, `Sanitized record must NOT leak: ${leaked}`);
    }

    // Safe shortcut key survives redaction when non-sensitive.
    const safeShortcutRec = sanitizeExperienceRecord({
      kind: 'call',
      app: 'win:wps#et',
      tool: 'keypress',
      key: 'Control+s',
      ok: true
    });
    assert.equal(safeShortcutRec.key, 'Ctrl+S');

    // Quoted paths with spaces, arrow keystroke sequences, and Chinese keystroke sequences are fully redacted.
    const spacedPathRedacted = learning.redactSensitiveData(
      'Open "C:\\Users\\Alice\\My Documents\\Q4 Payroll 2026.xlsx" then a -> b -> c -> d and 依次按 p a s s 1 2'
    );
    assert.equal(spacedPathRedacted.includes('Alice'), false);
    assert.equal(spacedPathRedacted.includes('Payroll'), false);
    assert.equal(spacedPathRedacted.includes('a -> b'), false);
    assert.equal(spacedPathRedacted.includes('p a s s'), false);
    assert.equal(learning.containsSensitiveSecret('先按 Ctrl+S 再关闭窗口。'), false, 'Safe shortcut advice must not false-positive');
    assert.equal(learning.containsSensitiveSecret('菜单项用 invoke，不要用坐标点击。'), false, 'Normal desktop note must not false-positive');

    // Password-box record strips both control label text and even Enter key.
    const pwdRec = sanitizeExperienceRecord({
      kind: 'call',
      app: 'win:wechat',
      tool: 'keypress',
      control: 'Edit "密码输入框"',
      controlType: 'Edit',
      key: 'Enter',
      isPassword: true,
      ok: true
    });
    assert.equal(pwdRec.key, undefined, 'Password-box Enter must be stripped');
    assert.equal(pwdRec.control, 'Edit', 'Password-box control must keep structural controlType only');

    // Mixed browser + desktop turn end-to-end through installLearner.
    const mixedDir = path.join(root, 'mixed-store');
    process.env.WCU_EXPERIENCE_DIR = mixedDir;
    const handlers = {};
    const reviewPrompts = [];
    let clock = 100_000;
    const sess = { id: 'mix-sess', requestHeader: () => ({ config: { provider: 'stub', model: 'local' } }) };
    const ctx = {
      on(ev, fn) {
        (handlers[ev] ??= []).push(fn);
      },
      effect() {},
      logger: { warn() {} }
    };
    const emitExec = async (toolName, resultPayload, args = {}) => {
      const exec = {
        name: toolName,
        arguments: args,
        agent: { session: sess, phase: { kind: 'running', turn: 1 } }
      };
      for (const fn of handlers['tools/execute'] ?? []) {
        await fn(exec, async () => resultPayload);
      }
    };
    const emitEvent = (event) => {
      for (const fn of handlers['session/event'] ?? []) fn(sess, event);
    };

    // Seed a user note + an auto note on win:wps#et at v12.0 to test version-drift + user-note protection during review.
    const wpsSheetApp = { key: 'win:wps#et', label: 'WPS 表格', kind: 'window' };
    const wpsUserNote = (
      await learning.saveNote(wpsSheetApp, {
        text: '导入 CSV 后在数据菜单选择分列。',
        source: 'user',
        appVersion: '12.0.900'
      })
    ).note;
    const wpsAutoNote = (
      await learning.saveNote(wpsSheetApp, {
        text: '旧自动经验条目。',
        source: 'auto',
        appVersion: '12.0.900'
      })
    ).note;

    const learner = installLearner(ctx, {
      getSettings: () => ({ learningMode: 'auto', learningFrequency: 'tasks20' }),
      now: () => (clock += 50),
      review: async (_c, _r, input) => {
        reviewPrompts.push(input);
        return JSON.stringify({
          notes: [
            {
              app: 'win:wps#et',
              kind: 'do',
              text: '从 ERP 导出报表后在 WPS 表格里用 Ctrl+S 保存再核对。',
              capability: 'mixed'
            },
            {
              app: 'win:wps#et',
              kind: 'do',
              text: '把文件保存到 C:\\Users\\Alice\\Downloads\\report.xlsx 并用 token=sk-live1234567890abcdef'
            }
          ],
          retire: [wpsAutoNote.id, wpsUserNote.id]
        });
      }
    });

    // Step 1: browser ERP download; Step 2: WPS spreadsheet v12.1 opens and fails once -> triggers version drift!
    emitEvent({
      type: 'user/message',
      data: {
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: '帮我把 ERP 报表导出后用 WPS 表格打开核对' }]
      }
    });
    await emitExec('windows_computer_use_click', {
      isError: false,
      content: [{ type: 'text', text: JSON.stringify({ tab: { url: 'https://erp.example.test/reports/monthly' } }) }]
    });
    await emitExec('windows_computer_use_launch_app', {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            observedNewWindows: [
              {
                application: 'C:\\Program Files\\WPS Office\\wps.exe',
                className: 'XLMAIN',
                title: 'C:\\Users\\Alice\\Downloads\\erp_monthly.xlsx - WPS 表格',
                productVersion: '12.1.0.16388'
              }
            ]
          })
        }
      ]
    });
    await learning.appendChannelBatch([
      {
        id: 'm:1',
        at: clock,
        turn: 'mix-sess:1',
        kind: 'call',
        app: 'web:erp.example.test',
        label: 'erp.example.test',
        tool: 'click',
        control: 'Button "导出报表"',
        ok: true
      },
      {
        id: 'm:2',
        at: clock + 1,
        turn: 'mix-sess:1',
        kind: 'shown',
        app: 'win:wps#et',
        ids: [wpsUserNote.id]
      },
      {
        id: 'm:3',
        at: clock + 2,
        turn: 'mix-sess:1',
        kind: 'call',
        imagePath: 'C:\\Program Files\\WPS Office\\wps.exe',
        windowClass: 'XLMAIN',
        windowTitle: 'C:\\Users\\Alice\\Downloads\\erp_monthly.xlsx - WPS 表格',
        appVersion: '12.1.0.16388',
        tool: 'keypress',
        key: 'z',
        value: 'SuperSecretVal',
        control: 'Edit "C:\\Users\\Alice\\Downloads\\erp_monthly.xlsx"',
        ok: false,
        error: 'WORKFLOW_UIA_TARGET_NOT_FOUND'
      }
    ]);
    emitEvent({ type: 'turn/end', data: { turn: 1, reason: { kind: 'done' } } });
    await learner.settled();

    // Verify mixed trace saved with capability: 'mixed' and ZERO plaintext leaks on disk.
    const traces = await learning.readTraces();
    assert.equal(traces.length, 1);
    assert.equal(traces[0].capability, 'mixed', 'Cross-surface browser+desktop turn must record capability: mixed');
    assert.deepEqual(traces[0].apps.sort(), ['web:erp.example.test', 'win:wps#et']);
    assert.equal(traces[0].appVersions['win:wps#et'], '12.1');
    const rawTracesFile = await readFile(path.join(mixedDir, 'traces.jsonl'), 'utf8');
    assert.equal(rawTracesFile.includes('C:\\\\Users\\\\Alice'), false, 'traces.jsonl must contain zero local user paths');
    assert.equal(rawTracesFile.includes('SuperSecretVal'), false, 'traces.jsonl must contain zero raw input values');
    assert.equal(rawTracesFile.includes('"key":"z"'), false, 'traces.jsonl must contain zero printable single-char keys');

    // Verify major.minor drift from 12.0 -> 12.1 on failure flagged wpsUserNote with app_version_changed!
    const wpsAfterTurn = await learning.readApp('win:wps#et');
    const userAfterTurn = wpsAfterTurn.notes.find((n) => n.id === wpsUserNote.id);
    assert.equal(userAfterTurn.needsRecheck, true);
    assert.equal(userAfterTurn.recheckReason, 'app_version_changed');
    assert.equal(userAfterTurn.off, false);

    // Trigger manual reviewNow -> verify mixed tag in reviewInput, dirty auto note rejected,
    // auto note retired, user note NEVER deleted/disabled (stays on with needsRecheck).
    const revStart = await learner.reviewNow();
    assert.equal(revStart.started, true);
    await learner.settled();
    assert.equal(reviewPrompts.length, 1);
    assert.ok(reviewPrompts[0].includes('[mixed]'), 'Review input should tag mixed capability runs');
    assert.ok(reviewPrompts[0].includes('[NEEDS RECHECK: app_version_changed]'), 'Review input should surface needsRecheck status');
    assert.equal(reviewPrompts[0].includes('C:\\Users\\Alice'), false, 'Review prompt must not leak local user paths');

    const wpsAfterReview = await learning.readApp('win:wps#et');
    assert.equal(
      wpsAfterReview.notes.some((n) => n.text.includes('sk-live') || n.text.includes('Users\\Alice')),
      false,
      'Dirty review note must never be persisted'
    );
    const savedMixedNote = wpsAfterReview.notes.find((n) => n.text.includes('从 ERP 导出报表后在 WPS 表格里用 Ctrl+S'));
    assert.ok(savedMixedNote, 'Clean mixed review note must be saved');
    assert.equal(savedMixedNote.capability, 'mixed');
    assert.equal(savedMixedNote.appVersion, '12.1');
    const autoAfterReview = wpsAfterReview.notes.find((n) => n.id === wpsAutoNote.id);
    assert.equal(autoAfterReview.off, true, 'Auto note requested for retire must be disabled');
    const userAfterReview = wpsAfterReview.notes.find((n) => n.id === wpsUserNote.id);
    assert.ok(userAfterReview, 'User note must NEVER be deleted by review');
    assert.equal(userAfterReview.off, false, 'User note must NEVER be auto-disabled by review');
    assert.equal(userAfterReview.needsRecheck, true, 'User note requested for retire stays flagged needsRecheck');

    // Verify HTTP API GET exposes needsRecheck & POST note-recheck clears it cleanly.
    const handler = createExperienceHandler(learner, { trustTransport: true });
    const apiServer = http.createServer((req, res) => handler(req, res));
    await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
    const apiPort = apiServer.address().port;
    try {
      const statusResp = await (
        await fetch(`http://127.0.0.1:${apiPort}/dsh-computer-use-win/api/experience`, {
          headers: { 'x-wcu-request': '1' }
        })
      ).json();
      const wpsEntry = statusResp.apps.find((a) => a.key === 'win:wps#et');
      assert.equal(wpsEntry.notes.find((n) => n.id === wpsUserNote.id).needsRecheck, true);

      const clearResp = await fetch(`http://127.0.0.1:${apiPort}/dsh-computer-use-win/api/experience`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({ op: 'note-recheck', key: 'win:wps#et', id: wpsUserNote.id })
      });
      assert.equal(clearResp.status, 200);
      assert.equal((await clearResp.json()).ok, true);
      assert.equal((await learning.readApp('win:wps#et')).notes.find((n) => n.id === wpsUserNote.id).needsRecheck, undefined);
    } finally {
      await new Promise((resolve) => apiServer.close(resolve));
    }

    // Attribution helper direct mixed-workflow assertion.
    const mixedAttr = extractTurnStepAttribution({
      kind: 'mixed_workflow',
      target: {
        kind: 'mixed',
        browser: { origin: 'https://erp.example.test' },
        desktopApps: [{ appKey: 'win:excel', processName: 'excel', windowClass: 'XLMAIN' }]
      }
    });
    assert.equal(mixedAttr.capability, 'mixed');
    assert.equal(inferTurnCapability({ desktopApps: ['win:excel'], browserApps: ['web:erp.example.test'] }), 'mixed');
    report.mixedAndRedaction = true;
  }

  // -------------------------------------------------------------------------
  // 5. Pure code / concept Q&A / casual chatter zero-pollution silent suppression
  // -------------------------------------------------------------------------
  {
    const pureChatterPrompts = [
      '帮我写一段 Python 快速排序代码',
      '写一个解析 Excel 表格的 Python 函数',
      '```js\nfunction add(a, b) { return a + b; }\n```\n这段代码怎么优化？',
      'const items = [1, 2, 3];\nfunction sum(arr) {\n  return arr.reduce((a, b) => a + b, 0);\n}',
      '什么是 Transformer 注意力机制？',
      '进程和线程有什么区别？',
      '解释一下浏览器渲染原理',
      '时间复杂度和空间复杂度怎么理解',
      '帮我写一首关于春天的五言绝句',
      '把下面这段话翻译成英文',
      '你好',
      '在吗？',
      '讲个笑话',
      'What is Windows UI Automation?',
      'Explain how quicksort works and its time complexity',
      'Write a Python function to parse CSV files',
      'Hello!'
    ];
    for (const prompt of pureChatterPrompts) {
      assert.equal(isPureCodeOrConceptChatter(prompt), true, `Expected chatter/code suppression for: ${prompt}`);
      const decision = shouldSuppressLearningTurn({ promptText: prompt, hasComputerUseCalls: false, records: [] });
      assert.equal(decision.suppress, true, `Expected suppress=true for: ${prompt}`);
      assert.equal(decision.reason, 'pure_code_or_chatter');
      // Even if a readonly probe (list_windows) happened accidentally, chatter turn stays suppressed!
      const probeOnly = shouldSuppressLearningTurn({
        promptText: prompt,
        hasComputerUseCalls: true,
        records: [{ kind: 'call', app: 'win:notepad', tool: 'list_windows', ok: true }]
      });
      assert.equal(probeOnly.suppress, true, `Readonly probe during pure chatter must stay suppressed: ${prompt}`);
    }

    const realActionPrompts = [
      '打开微信给同事发消息',
      '帮我把 ERP 报表导出后用 Excel 打开核对',
      '按上次的流程帮我提交报销单',
      'Open Excel and click the Data tab to export CSV',
      '学一下刚才的做法',
      'Save this workflow for next time'
    ];
    for (const prompt of realActionPrompts) {
      assert.equal(isPureCodeOrConceptChatter(prompt), false, `Must NOT suppress real computer-use / learning prompt: ${prompt}`);
    }

    // End-to-end installLearner silent suppression check: zero traces written, zero review LLM calls!
    const zeroDir = path.join(root, 'zero-pollution-store');
    process.env.WCU_EXPERIENCE_DIR = zeroDir;
    const h = {};
    let reviewCalls = 0;
    let clk = 200_000;
    const chatSess = { id: 'chat-only', requestHeader: () => ({ config: { provider: 'stub', model: 'local' } }) };
    const chatLearner = installLearner(
      {
        on(ev, fn) {
          (h[ev] ??= []).push(fn);
        },
        effect() {},
        logger: { warn() {} }
      },
      {
        getSettings: () => ({ learningMode: 'auto', learningFrequency: 'tasks20' }),
        now: () => (clk += 50),
        review: async () => {
          reviewCalls++;
          return '{"notes":[],"retire":[]}';
        }
      }
    );

    // 25 pure code / concept chatter turns (exceeds tasks20 threshold) -> MUST produce 0 traces and 0 LLM calls.
    for (let t = 1; t <= 25; t++) {
      const prompt = pureChatterPrompts[(t - 1) % pureChatterPrompts.length];
      for (const fn of h['session/event'] ?? []) {
        fn(chatSess, {
          type: 'user/message',
          data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] }
        });
      }
      // Half of the turns run no tool at all; half simulate an accidental read-only snapshot probe.
      if (t % 2 === 0) {
        const exec = {
          name: 'windows_computer_use_list_windows',
          arguments: {},
          agent: { session: chatSess, phase: { kind: 'running', turn: t } }
        };
        for (const fn of h['tools/execute'] ?? []) {
          await fn(exec, async () => ({ isError: false, content: [{ type: 'text', text: '{"windows":[]}' }] }));
        }
        await learning.appendChannel({
          id: `chatter:${t}`,
          at: clk,
          turn: `chat-only:${t}`,
          kind: 'call',
          app: 'win:code',
          tool: 'list_windows',
          ok: true
        });
      }
      for (const fn of h['session/event'] ?? []) {
        fn(chatSess, { type: 'turn/end', data: { turn: t, reason: { kind: 'done' } } });
      }
      await chatLearner.settled();
    }
    assert.equal((await learning.readTraces()).length, 0, 'Pure code/concept chatter must produce ZERO traces');
    assert.equal(reviewCalls, 0, 'Pure code/concept chatter must trigger ZERO review model calls');
    report.zeroPollutionChatterGuard = true;
  }

  console.log(JSON.stringify({ passed: true, ...report }));
} finally {
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
