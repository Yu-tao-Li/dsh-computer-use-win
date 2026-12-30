// Iteration 5 Wave-W07 (I5-R1 #5 + I5-R2 #6) Verification Suite:
// 1. Zero-Token Cross-Lane Structured Data Bridge ($snippet:snp_<8hex>):
//    - registerSnippet compact 5-row / <=400-char preview (no full text/html leak)
//    - 256 KB UTF-8 byte cap & bounded session LRU (maxSnippetsPerSession = 32)
//    - strict session isolation (null/empty/cross-session rejected)
//    - strict refusal of sensitive === true & password/OTP/secret/key payloads
//    - resolveSnippetRef + detectSpreadsheetFormulaInjection (=, +, -, @, \t=, \r=) on Excel/WPS/Calc targets
//    - preserves 17 enumerable ARTIFACT_ERROR_CODES invariant & registerArtifact p50 < 5 ms on ordinary local files
// 2. Print-to-PDF Local Output Classification & splwow64.exe / PrintDialog.exe Two-Stage Save As Relay:
//    - Physical printers stay Class A (classA: true, requiresHumanConfirmation: true, virtualPdfPrinterDetected: false)
//    - Virtual PDF printers (Microsoft Print to PDF, WPS PDF, Save as PDF, 导出为 PDF / 打印为 PDF)
//      tagged virtualPdfPrinterDetected: true, localPdfOutputSafe: true
//    - Two-stage #32770 "Save Print Output As" / "将打印输出另存为" (splwow64.exe / PrintDialog.exe)
//      classified as file_save with printToPdfStageTwo: true, defaultExtension: '.pdf', auto-.pdf saveAsCandidatePaths,
//      and end-to-end ActiveModalRelay -> resolveSaveAsCandidateSnapshot -> $artifact: registration
//    - WPS KFileDialog / Qt5QWindowIcon structured cloud-to-local fields for server.mjs nativeDialog projection
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import {
  ARTIFACT_ERROR_CODES,
  ARTIFACT_REF_RE,
  SNIPPET_DEFAULT_MAX_PER_SESSION,
  SNIPPET_ERROR_CODES,
  SNIPPET_ID_RE,
  SNIPPET_MAX_BYTES,
  SNIPPET_PREVIEW_MAX_CHARS,
  SNIPPET_PREVIEW_MAX_ROWS,
  SNIPPET_REF_PREFIX,
  SNIPPET_REF_RE,
  createArtifactBridge,
  detectSpreadsheetFormulaInjection,
} from '../mcp/artifact-bridge.mjs';
import {
  OS_DIALOG_KINDS,
  WPS_CLOUD_TO_LOCAL_GUIDANCE,
  classifyOsDialogWindow,
  createActiveModalRelay,
  resolveSaveAsCandidateSnapshot,
} from '../mcp/os-dialog-relay.mjs';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function assertThrowsCode(fn, expectedCode, label) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error, `Expected error ${expectedCode} (${label}), but succeeded.`);
  assert.equal(
    caught.code,
    expectedCode,
    `Expected code ${expectedCode} (${label}), got ${caught.code}: ${caught.message}`,
  );
  return caught;
}

function sha256Hex(text, html = null) {
  const h = createHash('sha256');
  h.update(text, 'utf8');
  if (html !== null) {
    h.update('\0', 'utf8');
    h.update(html, 'utf8');
  }
  return h.digest('hex');
}

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'wcu-v7-iter5-w07-'));

try {
  // ==========================================================================
  // 1. Export contracts & ARTIFACT_ERROR_CODES 17-entry invariant
  // ==========================================================================
  test('snippet constants & 17 enumerable ARTIFACT_ERROR_CODES invariant remain intact', () => {
    assert.equal(SNIPPET_REF_PREFIX, '$snippet:');
    assert.equal(SNIPPET_MAX_BYTES, 256 * 1024);
    assert.equal(SNIPPET_DEFAULT_MAX_PER_SESSION, 32);
    assert.equal(SNIPPET_PREVIEW_MAX_ROWS, 5);
    assert.equal(SNIPPET_PREVIEW_MAX_CHARS, 400);
    assert.ok(SNIPPET_ID_RE.test('snp_a1b2c3d4'));
    assert.ok(SNIPPET_REF_RE.test('$snippet:snp_a1b2c3d4'));
    assert.equal(SNIPPET_REF_RE.test('$snippet:art_a1b2c3d4'), false);
    assert.equal(SNIPPET_REF_RE.test('$snippet:snp_1234567'), false);
    assert.equal(Object.values(ARTIFACT_ERROR_CODES).length, 17, 'must preserve exactly 17 enumerable ARTIFACT_ERROR_CODES');
    assert.deepEqual(OS_DIALOG_KINDS, ['file_open', 'file_save', 'confirm_overwrite', 'confirm_exit', 'confirm_choice', 'external_protocol', 'print_dialog']);
  });

  // ==========================================================================
  // 2. $snippet: registration, compact 5-row / <=400-char preview, provenance
  // ==========================================================================
  test('registerSnippet mints $snippet:snp_<8hex> with SHA-256, compact <=5-row / <=400-char preview, and zero full-payload leak', () => {
    const bridge = createArtifactBridge({ allowedRoots: [tempRoot] });
    const headers = ['SKU', 'Product', 'Qty', 'Price'];
    const rows = Array.from({ length: 12 }, (_, idx) => [
      `SKU-${String(idx + 1).padStart(3, '0')}`,
      `Widget Item ${idx + 1}`,
      String((idx + 1) * 10),
      `${((idx + 1) * 19.5).toFixed(2)}`,
    ]);
    const tsv = [headers.join('\t'), ...rows.map(r => r.join('\t'))].join('\n');
    const html = '<table><tr><th>SKU</th><th>Product</th></tr></table>';

    const summary = bridge.registerSnippet({
      sessionId: 'sess-alpha',
      format: 'tsv',
      text: tsv,
      html,
      sourceLane: 'browser_cdp',
      origin: 'https://erp.example.com/reports/q4?token=secret-query',
      windowTitle: 'Q4 Inventory - Chrome',
      tainted: true,
    });

    assert.ok(SNIPPET_ID_RE.test(summary.id), `expected snp_<8hex>, got ${summary.id}`);
    assert.equal(summary.ref, `${SNIPPET_REF_PREFIX}${summary.id}`);
    assert.ok(SNIPPET_REF_RE.test(summary.ref));
    assert.equal(summary.sessionId, 'sess-alpha');
    assert.equal(summary.format, 'tsv');
    assert.equal(summary.byteLength, Buffer.byteLength(tsv, 'utf8') + Buffer.byteLength(html, 'utf8'));
    assert.equal(summary.sha256, sha256Hex(tsv, html));
    assert.equal(summary.rowCount, 12);
    assert.equal(summary.colCount, 4);
    assert.deepEqual(summary.headers, headers);
    assert.equal(summary.previewRows.length, 5, 'previewRows must cap at first 5 rows');
    assert.equal(summary.previewRowCount, 5);
    assert.equal(summary.previewTruncated, true);
    assert.ok(summary.preview.length <= 400, `preview must be <= 400 chars, got ${summary.preview.length}`);
    assert.ok(summary.preview.includes('SKU\tProduct\tQty\tPrice'));
    assert.ok(summary.preview.includes('SKU-005'));
    assert.equal(summary.preview.includes('SKU-006'), false, 'row 6 must not appear in 5-row preview');
    assert.equal(summary.origin, 'https://erp.example.com', 'origin must strip sensitive query params');
    assert.equal(summary.sourceLane, 'browser_cdp');
    assert.equal(summary.windowTitle, 'Q4 Inventory - Chrome');
    assert.equal(summary.tainted, true);
    assert.equal(Object.hasOwn(summary, 'text'), false, 'compact summary must not leak full text');
    assert.equal(Object.hasOwn(summary, 'html'), false, 'compact summary must not leak full html');
    assert.equal(Object.hasOwn(summary, 'tsv'), false, 'compact summary must not leak full tsv');

    // Very wide rows still strictly enforce preview <= 400 chars.
    const wideRows = Array.from({ length: 6 }, (_, i) => [
      `row_${i}`,
      'X'.repeat(160),
      'Y'.repeat(160),
    ]);
    const wideSummary = bridge.registerSnippet({
      sessionId: 'sess-alpha',
      headers: ['ID', 'ColA', 'ColB'],
      rows: wideRows,
      sourceLane: 'desktop_file',
      origin: 'desktop:local',
    });
    assert.equal(wideSummary.rowCount, 6);
    assert.equal(wideSummary.colCount, 3);
    assert.equal(wideSummary.previewRows.length, 5);
    assert.equal(wideSummary.previewTruncated, true);
    assert.ok(wideSummary.preview.length <= 400, `wide preview must stay <= 400 chars, got ${wideSummary.preview.length}`);
    assert.ok(wideSummary.preview.endsWith('…'));

    // listSnippets returns compact summaries for owning session only.
    const listed = bridge.listSnippets({ sessionId: 'sess-alpha' });
    assert.equal(listed.length, 2);
    assert.equal(listed[0].id, wideSummary.id);
    assert.equal(listed[1].id, summary.id);
    assert.equal(Object.hasOwn(listed[0], 'text'), false);
    assert.deepEqual(bridge.listSnippets({ sessionId: 'sess-other' }), []);
    assert.deepEqual(bridge.listSnippets({ sessionId: null }), []);
    assert.deepEqual(bridge.listSnippets({}), []);
  });

  // ==========================================================================
  // 3. 256 KB byte cap & session-scoped bounded LRU (maxSnippetsPerSession=32)
  // ==========================================================================
  test('registerSnippet enforces 256 KB UTF-8 cap and bounded LRU (maxSnippetsPerSession = 32)', () => {
    const bridge = createArtifactBridge({ allowedRoots: [tempRoot] });

    // Exactly 256 KB succeeds
    const exact256k = 'A'.repeat(SNIPPET_MAX_BYTES);
    const ok256 = bridge.registerSnippet({
      sessionId: 'sess-cap',
      format: 'text',
      text: exact256k,
    });
    assert.equal(ok256.byteLength, SNIPPET_MAX_BYTES);

    // 256 KB + 1 byte fails closed with FILE_TOO_LARGE
    assertThrowsCode(
      () => bridge.registerSnippet({
        sessionId: 'sess-cap',
        format: 'text',
        text: `${exact256k}B`,
      }),
      ARTIFACT_ERROR_CODES.FILE_TOO_LARGE,
      '256 KB + 1 byte ASCII payload must be rejected',
    );

    // Combined text + html exceeding 256 KB fails closed
    assertThrowsCode(
      () => bridge.registerSnippet({
        sessionId: 'sess-cap',
        format: 'tsv',
        text: 'A'.repeat(200 * 1024),
        html: `<p>${'B'.repeat(60 * 1024)}</p>`,
      }),
      ARTIFACT_ERROR_CODES.FILE_TOO_LARGE,
      'combined text+html > 256 KB must be rejected',
    );

    // Bounded LRU = 32 per session: reading an older item refreshes its recency
    const lruBridge = createArtifactBridge({ allowedRoots: [tempRoot] });
    const minted = [];
    for (let i = 0; i < 32; i += 1) {
      minted.push(lruBridge.registerSnippet({
        sessionId: 'sess-lru',
        text: `Col\nval_${i}`,
      }));
    }
    assert.equal(lruBridge.listSnippets({ sessionId: 'sess-lru' }).length, 32);

    // Touch minted[0] via resolveSnippetRef so minted[1] becomes the least-recently-used entry
    const touched0 = lruBridge.resolveSnippetRef(minted[0].ref, { sessionId: 'sess-lru' });
    assert.equal(touched0.text, 'Col\nval_0');

    // Insert 33rd snippet -> evicts minted[1], keeps minted[0]
    const extra33 = lruBridge.registerSnippet({
      sessionId: 'sess-lru',
      text: 'Col\nval_32',
    });
    assert.equal(lruBridge.listSnippets({ sessionId: 'sess-lru' }).length, 32);
    assert.equal(lruBridge.resolveSnippetRef(minted[0].ref, { sessionId: 'sess-lru' }).id, minted[0].id);
    assert.equal(lruBridge.resolveSnippetRef(extra33.ref, { sessionId: 'sess-lru' }).id, extra33.id);
    assertThrowsCode(
      () => lruBridge.resolveSnippetRef(minted[1].ref, { sessionId: 'sess-lru' }),
      ARTIFACT_ERROR_CODES.NOT_FOUND,
      'evicted LRU entry must no longer resolve',
    );

    // clearSessionSnippets removes only the targeted session
    const otherSessRec = lruBridge.registerSnippet({ sessionId: 'sess-keep', text: 'A\tB\n1\t2' });
    const cleared = lruBridge.clearSessionSnippets('sess-lru');
    assert.equal(cleared.cleared, true);
    assert.equal(cleared.clearedCount, 32);
    assert.deepEqual(lruBridge.listSnippets({ sessionId: 'sess-lru' }), []);
    assert.equal(lruBridge.resolveSnippetRef(otherSessRec.ref, { sessionId: 'sess-keep' }).text, 'A\tB\n1\t2');
  });

  // ==========================================================================
  // 4. Strict session isolation & password/sensitive/OTP refusal
  // ==========================================================================
  test('registerSnippet and resolveSnippetRef enforce strict session isolation and refuse passwords/OTP/secrets', () => {
    const bridge = createArtifactBridge({ allowedRoots: [tempRoot] });

    // Empty / null / missing sessionId strictly refused
    for (const badSession of [null, undefined, '', '   ']) {
      assertThrowsCode(
        () => bridge.registerSnippet({ sessionId: badSession, text: 'A\tB\n1\t2' }),
        ARTIFACT_ERROR_CODES.SESSION_MISMATCH,
        `empty/null sessionId (${JSON.stringify(badSession)}) must be refused`,
      );
    }

    // Explicit sensitive === true refused even for benign text
    assertThrowsCode(
      () => bridge.registerSnippet({
        sessionId: 'sess-sec',
        text: 'Name\tCity\nAlice\tBeijing',
        sensitive: true,
      }),
      SNIPPET_ERROR_CODES.SENSITIVE_FORBIDDEN,
      'sensitive:true must be refused',
    );

    // Password/OTP/API-key/private-key/password-input/password-manager payloads strictly refused
    const forbiddenPayloads = [
      { label: 'password column TSV', text: 'username\tpassword\nalice\tS3cr3t!Pass' },
      { label: 'Chinese password column', headers: ['账号', '登录密码'], rows: [['zhangsan', 'MyPass123!']] },
      { label: 'password key-value', text: 'password: hunter2-secret' },
      { label: 'OTP verification sentence', text: 'Your OTP verification code is 849201' },
      { label: 'Chinese OTP sentence', text: '您的验证码为：492817，5分钟内有效' },
      { label: 'PEM private key', text: '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAB3Nza...' },
      { label: 'AWS access key', text: 'AKIAIOSFODNN7EXAMPLE' },
      { label: 'GitHub PAT', text: 'ghp_1234567890abcdefghijklmnopqrstuvwx' },
      { label: 'HTML password input', text: 'Login form', html: '<input type="password" value="secret123">' },
      { label: 'Password manager window', text: 'corp-admin\txYz987', windowTitle: '1Password Vault' },
    ];
    for (const payload of forbiddenPayloads) {
      assertThrowsCode(
        () => bridge.registerSnippet({ sessionId: 'sess-sec', ...payload }),
        SNIPPET_ERROR_CODES.SENSITIVE_FORBIDDEN,
        `must refuse sensitive payload: ${payload.label}`,
      );
    }
    assert.deepEqual(bridge.listSnippets({ sessionId: 'sess-sec' }), [], 'refused sensitive snippets must never be stored');

    // Cross-session resolution blocked with SESSION_MISMATCH (no theft)
    const owned = bridge.registerSnippet({
      sessionId: 'sess-owner',
      text: 'Region\tSales\nNorth\t1500',
      origin: 'https://bi.example.com',
      tainted: true,
    });
    assertThrowsCode(
      () => bridge.resolveSnippetRef(owned.ref, { sessionId: 'sess-attacker' }),
      ARTIFACT_ERROR_CODES.SESSION_MISMATCH,
      'cross-session resolveSnippetRef must fail closed',
    );
    assertThrowsCode(
      () => bridge.resolveSnippetRef(owned.ref, { sessionId: null }),
      ARTIFACT_ERROR_CODES.SESSION_MISMATCH,
      'null sessionId resolveSnippetRef must fail closed',
    );
    assertThrowsCode(
      () => bridge.resolveSnippetRef('$snippet:snp_zzzzzzzz', { sessionId: 'sess-owner' }),
      ARTIFACT_ERROR_CODES.INVALID_REF,
      'malformed snippet ref must throw INVALID_REF',
    );
  });

  // ==========================================================================
  // 5. detectSpreadsheetFormulaInjection & resolveSnippetRef on Excel/WPS/Calc
  // ==========================================================================
  test('detectSpreadsheetFormulaInjection and resolveSnippetRef flag =, +, -, @, \\t=, \\r= on Excel/WPS/Calc targets', () => {
    // 5a. Direct unit tests for all 6 dangerous prefix classes
    const directTsv = [
      'Item\tFormula',
      "CalcDDE\t=CMD|' /C calc'!A0",
      'PlusExpr\t+1+1',
      'MinusExpr\t-2+3',
      'AtSum\t@SUM(1+1)*cmd|\' /C calc\'!A0',
      'TabQuoted\t"\t=HYPERLINK(\'http://evil.example\')"',
      'CrPrefix\t\r=1+1',
      'CleanRow\t42000',
    ].join('\n');

    const scan = detectSpreadsheetFormulaInjection(directTsv);
    assert.equal(scan.formulaInjectionRisk, true);
    assert.equal(scan.safe, false);
    assert.equal(scan.dangerousCount, 6);
    assert.equal(scan.dangerousCells.length, 6);
    assert.deepEqual(
      scan.dangerousCells.map(c => c.prefix),
      ['=', '+', '-', '@', '\t=', '\r='],
    );
    assert.equal(scan.dangerousCells[0].cellRef, 'B2');
    assert.ok(scan.dangerousCells[0].value.startsWith("=CMD|' /C calc'!A0"));

    // 2D array input with \t= and \r=
    const scanRows = detectSpreadsheetFormulaInjection([
      ['Name', 'Value'],
      ['a', '\t=CMD|calc'],
      ['b', '\r=SUM(A1:A2)'],
    ]);
    assert.equal(scanRows.formulaInjectionRisk, true);
    assert.deepEqual(scanRows.dangerousCells.map(c => c.prefix), ['\t=', '\r=']);

    // Benign table is clean
    const cleanScan = detectSpreadsheetFormulaInjection('Quarter\tRevenue\nQ1\t1000\nQ2\t2000');
    assert.equal(cleanScan.formulaInjectionRisk, false);
    assert.equal(cleanScan.safe, true);
    assert.deepEqual(cleanScan.dangerousCells, []);

    // 5b. resolveSnippetRef on Excel / WPS / ET / Calc / XLMAIN vs Notepad
    const bridge = createArtifactBridge({ allowedRoots: [tempRoot] });
    const taintedRec = bridge.registerSnippet({
      sessionId: 'sess-xl',
      format: 'tsv',
      text: directTsv,
      html: '<table><tr><td>payload</td></tr></table>',
      sourceLane: 'browser_cdp',
      origin: 'https://untrusted-vendor.example/export',
      tainted: true,
    });

    for (const targetApp of ['excel', 'EXCEL.EXE', 'et', 'et.exe', 'wps', 'calc', 'XLMAIN']) {
      const resolved = bridge.resolveSnippetRef(taintedRec.ref, {
        sessionId: 'sess-xl',
        targetApp,
        targetFormat: 'tsv',
      });
      assert.equal(resolved.text, directTsv);
      assert.equal(resolved.tsv, directTsv);
      assert.equal(resolved.html, '<table><tr><td>payload</td></tr></table>');
      assert.equal(resolved.origin, 'https://untrusted-vendor.example');
      assert.equal(resolved.tainted, true);
      assert.equal(resolved.spreadsheetTarget, true, `${targetApp} must be recognized as spreadsheet target`);
      assert.equal(resolved.formulaInjectionRisk, true, `${targetApp} must flag formulaInjectionRisk:true`);
      assert.equal(resolved.dangerousCells.length, 6);
      assert.deepEqual(resolved.dangerousCells.map(c => c.prefix), ['=', '+', '-', '@', '\t=', '\r=']);
    }

    // Non-spreadsheet target (Notepad) does not raise spreadsheet formulaInjectionRisk
    const resolvedNotepad = bridge.resolveSnippetRef(taintedRec.ref, {
      sessionId: 'sess-xl',
      targetApp: 'notepad.exe',
      targetFormat: 'text',
    });
    assert.equal(resolvedNotepad.spreadsheetTarget, false);
    assert.equal(resolvedNotepad.formulaInjectionRisk, false);
    assert.deepEqual(resolvedNotepad.dangerousCells, []);
    assert.equal(resolvedNotepad.tainted, true);

    // Clean external table pasted into Excel -> formulaInjectionRisk: false
    const cleanExternal = bridge.registerSnippet({
      sessionId: 'sess-xl',
      text: 'Month\tAmount\nJan\t1200\nFeb\t1450',
      sourceLane: 'browser_cdp',
      origin: 'https://partner.example',
      tainted: true,
    });
    const resolvedCleanExcel = bridge.resolveSnippetRef(cleanExternal.ref, {
      sessionId: 'sess-xl',
      targetApp: 'EXCEL.EXE',
    });
    assert.equal(resolvedCleanExcel.spreadsheetTarget, true);
    assert.equal(resolvedCleanExcel.formulaInjectionRisk, false);
    assert.deepEqual(resolvedCleanExcel.dangerousCells, []);
  });

  // ==========================================================================
  // 6. Print-to-PDF virtual printer vs physical printer Class-A classification
  // ==========================================================================
  test('classifyOsDialogWindow keeps physical printers Class A while marking virtual PDF printers localPdfOutputSafe', () => {
    // 6a. Physical printer selected in #32770 ComboBox(1139) -> MUST stay Class A
    const physicalClassic = classifyOsDialogWindow(
      { className: '#32770', title: 'Print', processName: 'NOTEPAD.EXE' },
      [
        { className: 'ComboBox', controlType: 'ComboBox', controlId: 1139, name: 'Printer Name:', value: 'HP LaserJet Pro M404dn' },
        { className: 'Button', controlType: 'Button', controlId: 1, name: 'Print' },
        { className: 'Button', controlType: 'Button', controlId: 2, name: 'Cancel' },
      ],
    );
    assert.equal(physicalClassic.kind, 'print_dialog');
    assert.equal(physicalClassic.classA, true);
    assert.equal(physicalClassic.requiresHumanConfirmation, true);
    assert.equal(physicalClassic.requiresHumanHandoff, true);
    assert.equal(physicalClassic.virtualPdfPrinterDetected, false);
    assert.equal(physicalClassic.localPdfOutputSafe, false);
    assert.equal(physicalClassic.detectedPrinterName, 'HP LaserJet Pro M404dn');
    assert.equal(physicalClassic.recommendedControls.confirmButtonId, null);

    // 6b. Physical printer selected even if an unselected list item says "Microsoft Print to PDF"
    const physicalWithUnselectedPdf = classifyOsDialogWindow(
      { className: 'WinUIDesktopWin32WindowClass', controlType: 'Window', title: '打印', processName: 'PrintDialog.exe' },
      [
        { controlType: 'ComboBox', name: '打印机', value: 'Canon imageRUNNER C3120' },
        { controlType: 'ListItem', name: 'Microsoft Print to PDF', selected: false },
        { controlType: 'Button', automationId: 'PrintButton', name: '打印' },
        { controlType: 'Button', automationId: 'CancelButton', name: '取消' },
      ],
    );
    assert.equal(physicalWithUnselectedPdf.kind, 'print_dialog');
    assert.equal(physicalWithUnselectedPdf.classA, true);
    assert.equal(physicalWithUnselectedPdf.requiresHumanConfirmation, true);
    assert.equal(physicalWithUnselectedPdf.virtualPdfPrinterDetected, false);
    assert.equal(physicalWithUnselectedPdf.localPdfOutputSafe, false);

    // 6c. Virtual PDF printers: Microsoft Print to PDF, WPS PDF, Save as PDF, 导出为 PDF, 打印为 PDF
    const virtualCases = [
      {
        label: 'Microsoft Print to PDF (#32770 combo 1139)',
        win: { className: '#32770', title: 'Print', processName: 'NOTEPAD.EXE' },
        controls: [
          { className: 'ComboBox', controlType: 'ComboBox', controlId: 1139, name: 'Name:', value: 'Microsoft Print to PDF' },
          { className: 'Button', controlType: 'Button', controlId: 1, name: 'Print' },
          { className: 'Button', controlType: 'Button', controlId: 2, name: 'Cancel' },
        ],
      },
      {
        label: 'WPS PDF (WinUI PrintDialog.exe)',
        win: { className: 'WinUIDesktopWin32WindowClass', controlType: 'Window', title: '打印', processName: 'PrintDialog.exe' },
        controls: [
          { controlType: 'ComboBox', name: '目标打印机', value: 'WPS PDF' },
          { controlType: 'Button', automationId: 'btn_print', name: '打印' },
          { controlType: 'Button', automationId: 'btn_cancel', name: '取消' },
        ],
      },
      {
        label: 'Save as PDF (Chrome print preview)',
        win: { className: 'Chrome_WidgetWin_1', title: 'Print', processName: 'chrome.exe' },
        controls: [
          { controlType: 'ComboBox', name: 'Destination', value: 'Save as PDF' },
          { controlType: 'Button', automationId: 'print_btn', name: 'Print' },
          { controlType: 'Button', automationId: 'cancel_btn', name: 'Cancel' },
        ],
      },
      {
        label: '导出为 PDF (Chinese print preview)',
        win: { className: 'Chrome_WidgetWin_1', title: '打印预览', processName: 'msedge.exe' },
        controls: [
          { controlType: 'Text', name: '导出为 PDF' },
          { controlType: 'Button', name: '打印' },
          { controlType: 'Button', name: '取消' },
        ],
      },
      {
        label: '打印为 PDF (Chinese WinUI PrintDialog)',
        win: { className: 'WinUIDesktopWin32WindowClass', controlType: 'Window', title: '打印', processName: 'PrintDialogHost.exe' },
        controls: [
          { controlType: 'ComboBox', name: '打印机', value: '打印为 PDF' },
          { controlType: 'Button', name: '打印' },
          { controlType: 'Button', name: '取消' },
        ],
      },
    ];

    for (const tc of virtualCases) {
      const cls = classifyOsDialogWindow(tc.win, tc.controls);
      assert.equal(cls.kind, 'print_dialog', `${tc.label}: kind must be print_dialog`);
      assert.equal(cls.virtualPdfPrinterDetected, true, `${tc.label}: virtualPdfPrinterDetected must be true`);
      assert.equal(cls.localPdfOutputSafe, true, `${tc.label}: localPdfOutputSafe must be true`);
      assert.equal(cls.classA, false, `${tc.label}: virtual PDF must not deadlock as Class A`);
      assert.equal(cls.requiresHumanConfirmation, false, `${tc.label}: requiresHumanConfirmation must be false`);
      assert.equal(cls.requiresHumanHandoff, false, `${tc.label}: requiresHumanHandoff must be false`);
      assert.equal(cls.defaultExtension, '.pdf', `${tc.label}: defaultExtension must be .pdf`);
    }
  });

  // ==========================================================================
  // 7. Two-stage splwow64.exe / PrintDialog.exe "Save Print Output As" / "将打印输出另存为"
  // ==========================================================================
  test('two-stage splwow64.exe / PrintDialog.exe Save Print Output As classifies as file_save with .pdf auto-extension and links to $artifact:', () => {
    // 7a. splwow64.exe English "Save Print Output As" WITHOUT explicit fileTypeCombo
    const enStage2 = classifyOsDialogWindow(
      { className: '#32770', title: 'Save Print Output As', processName: 'splwow64.exe' },
      [
        { className: 'Edit', controlType: 'Edit', controlId: 1001, parentAutomationId: 'FileNameControlHost', name: 'File name:', value: 'C:\\Users\\Alice\\Documents\\invoice_q4' },
        { className: 'Button', controlType: 'Button', controlId: 1, name: 'Save' },
        { className: 'Button', controlType: 'Button', controlId: 2, name: 'Cancel' },
      ],
    );
    assert.equal(enStage2.kind, 'file_save');
    assert.equal(enStage2.isModal, true);
    assert.equal(enStage2.requiresHumanHandoff, false);
    assert.equal(enStage2.printToPdfStageTwo, true);
    assert.equal(enStage2.defaultExtension, '.pdf');
    assert.deepEqual(enStage2.saveAsCandidatePaths, [
      'C:\\Users\\Alice\\Documents\\invoice_q4',
      'C:\\Users\\Alice\\Documents\\invoice_q4.pdf',
    ]);
    assert.equal(enStage2.recommendedControls.filenameInputId, '1001');
    assert.equal(enStage2.recommendedControls.confirmButtonId, '1');
    assert.equal(enStage2.recommendedControls.cancelButtonId, '2');

    // 7b. PrintDialog.exe Chinese "将打印输出另存为" (shallow window listing with defaultFileName)
    const zhStage2Shallow = classifyOsDialogWindow(
      { className: '#32770', title: '将打印输出另存为', processName: 'PrintDialog.exe', defaultFileName: '季度报表' },
      [],
    );
    assert.equal(zhStage2Shallow.kind, 'file_save');
    assert.equal(zhStage2Shallow.isModal, true);
    assert.equal(zhStage2Shallow.requiresHumanHandoff, false);
    assert.equal(zhStage2Shallow.printToPdfStageTwo, true);
    assert.equal(zhStage2Shallow.defaultExtension, '.pdf');
    assert.deepEqual(zhStage2Shallow.saveAsCandidatePaths, ['季度报表', '季度报表.pdf']);

    // 7c. Existing .pdf extension is preserved without doubling (.pdf.pdf)
    const alreadyPdf = classifyOsDialogWindow(
      { className: '#32770', title: '将打印输出另存为', processName: 'splwow64.exe' },
      [
        { className: 'Edit', controlType: 'Edit', controlId: 1001, parentAutomationId: 'FileNameControlHost', name: '文件名(N):', value: 'C:\\Users\\Alice\\Documents\\final.pdf' },
        { className: 'Button', controlType: 'Button', controlId: 1, name: '保存(S)' },
        { className: 'Button', controlType: 'Button', controlId: 2, name: '取消' },
      ],
    );
    assert.equal(alreadyPdf.kind, 'file_save');
    assert.equal(alreadyPdf.printToPdfStageTwo, true);
    assert.equal(alreadyPdf.defaultExtension, '.pdf');
    assert.deepEqual(alreadyPdf.saveAsCandidatePaths, ['C:\\Users\\Alice\\Documents\\final.pdf']);

    // 7d. End-to-end ActiveModalRelay -> resolveSaveAsCandidateSnapshot -> $artifact: registration
    const outDir = path.join(tempRoot, 'pdf-stage2-out');
    mkdirSync(outDir, { recursive: true });
    const typedPath = path.join(outDir, 'print_output_q4');
    const actualPdfPath = `${typedPath}.pdf`;

    const relay = createActiveModalRelay();
    const modal = relay.registerModal({
      dialogHandle: 0xBEEF,
      dialogKind: 'file_save',
      dialogTitle: 'Save Print Output As',
      browserTab: 't-pdf',
      sessionId: 'sess-pdf-e2e',
      rawSavePath: typedPath,
      printToPdfStageTwo: true,
    });
    assert.equal(modal.printToPdfStageTwo, true);
    assert.equal(modal.defaultExtension, '.pdf');
    assert.equal(modal.saveCandidatePaths.length, 2);
    assert.ok(modal.saveCandidatePaths[1].toLowerCase().endsWith('.pdf'));

    // Simulate splwow64 writing the auto-extended .pdf file to disk
    writeFileSync(actualPdfPath, '%PDF-1.7 print-to-pdf stage two output\n', 'utf8');
    const snap = resolveSaveAsCandidateSnapshot(typedPath, modal.defaultExtension, {
      allowedRoots: [outDir],
    });
    assert.equal(snap.ok, true);
    assert.equal(
      snap.resolvedSavedPath.toLowerCase(),
      (realpathSync.native ?? realpathSync)(actualPdfPath).toLowerCase(),
    );

    const bridge = createArtifactBridge({ allowedRoots: [outDir] });
    const registered = bridge.registerArtifact({
      filePath: snap.resolvedSavedPath,
      sourceLane: 'desktop_dialog',
      origin: 'desktop:print_to_pdf',
      sessionId: 'sess-pdf-e2e',
    });
    assert.ok(ARTIFACT_REF_RE.test(registered.ref));
    assert.equal(registered.basename, 'print_output_q4.pdf');
    assert.equal(registered.sessionId, 'sess-pdf-e2e');
  });

  // ==========================================================================
  // 8. WPS KFileDialog / Qt5QWindowIcon structured fields for server.mjs nativeDialog
  // ==========================================================================
  test('WPS KFileDialog / Qt5QWindowIcon save dialogs export cloudDefaultDetected, localSwitchRequired, localSwitchControlId, and WPS_CLOUD_TO_LOCAL_GUIDANCE', () => {
    const wpsCloudSave = classifyOsDialogWindow(
      { className: 'Qt5QWindowIcon', controlType: 'Window', title: '另存为', processName: 'et.exe' },
      [
        { controlType: 'TabItem', name: 'WPS云文档' },
        { controlType: 'Button', elementId: 'uia:btn_local_pc', name: '此电脑' },
        { controlType: 'Edit', automationId: 'qt_file_edit', name: '文件名(N):', value: 'monthly_budget' },
        { controlType: 'ComboBox', name: '保存类型:', value: 'Excel 工作簿 (*.xlsx)' },
        { controlType: 'Button', automationId: 'qt_btn_save', name: '保存' },
        { controlType: 'Button', automationId: 'qt_btn_cancel', name: '取消' },
      ],
    );
    assert.equal(wpsCloudSave.kind, 'file_save');
    assert.equal(wpsCloudSave.dialogFlavor, 'wps_qt_kfiledialog');
    assert.equal(wpsCloudSave.standardWin32, false);
    assert.equal(wpsCloudSave.cloudDefaultDetected, true);
    assert.equal(wpsCloudSave.localSwitchRequired, true);
    assert.equal(wpsCloudSave.localSwitchControlId, 'uia:btn_local_pc');
    assert.equal(wpsCloudSave.recommendedControls.localSwitchControlId, 'uia:btn_local_pc');
    assert.equal(wpsCloudSave.recommendedFlow, WPS_CLOUD_TO_LOCAL_GUIDANCE);
    assert.equal(wpsCloudSave.matchedControls.localSwitchControl.elementId, 'uia:btn_local_pc');
    assert.deepEqual(wpsCloudSave.saveAsCandidatePaths, ['monthly_budget', 'monthly_budget.xlsx']);

    const wpsLocalSave = classifyOsDialogWindow(
      { className: 'KFileDialog', title: '另存为', processName: 'wps.exe' },
      [
        { controlType: 'Edit', automationId: 'qt_file_edit', name: '文件名:' },
        { controlType: 'Button', automationId: 'qt_btn_save', name: '保存' },
        { controlType: 'Button', automationId: 'qt_btn_cancel', name: '取消' },
      ],
    );
    assert.equal(wpsLocalSave.kind, 'file_save');
    assert.equal(wpsLocalSave.cloudDefaultDetected, false);
    assert.equal(wpsLocalSave.localSwitchRequired, false);
    assert.equal(wpsLocalSave.localSwitchControlId, null);
    assert.equal(wpsLocalSave.recommendedFlow, undefined);
  });

  // ==========================================================================
  // 9. Performance guard: registerArtifact p50 < 5 ms on ordinary local files
  // ==========================================================================
  test('registerArtifact maintains p50 < 5 ms on ordinary local files (zero PowerShell spawns)', () => {
    const perfDir = path.join(tempRoot, 'perf-local');
    mkdirSync(perfDir, { recursive: true });
    const bridge = createArtifactBridge({ allowedRoots: [perfDir] });

    const files = [];
    for (let i = 0; i < 15; i += 1) {
      const f = path.join(perfDir, `local_file_${i}.csv`);
      writeFileSync(f, `id,val\n${i},${i * 10}\n`, 'utf8');
      files.push(f);
    }

    // Warm-up 1 call, then measure 14 calls
    bridge.registerArtifact({ filePath: files[0], sourceLane: 'desktop_file', sessionId: 'sess-perf' });
    const timings = [];
    for (let i = 1; i < files.length; i += 1) {
      const t0 = performance.now();
      bridge.registerArtifact({ filePath: files[i], sourceLane: 'desktop_file', sessionId: 'sess-perf' });
      timings.push(performance.now() - t0);
    }
    timings.sort((a, b) => a - b);
    const p50 = timings[Math.floor(timings.length / 2)];
    assert.ok(p50 < 5, `registerArtifact p50 on ordinary local files must be < 5 ms, got ${p50.toFixed(2)} ms`);
  });

  // ==========================================================================
  // 10. R2 P0-2 Regression: Physical Printer Class-A Bypass Hardening
  // ==========================================================================
  test('R2 P0-2: print_dialog reads combo selectedText, fails closed on unreadable combo, scopes selectedCtrl, and blocks unselected PDF items', () => {
    // 10a. printerCombo.raw.selectedText populated with physical printer (value empty) + unselected PDF child -> MUST stay Class A
    const comboSelectedTextPhysical = classifyOsDialogWindow(
      { className: '#32770', title: 'Print', processName: 'NOTEPAD.EXE' },
      [
        {
          className: 'ComboBox',
          controlType: 'ComboBox',
          controlId: 1139,
          name: 'Name:',
          value: '',
          selectedText: 'HP LaserJet Pro M404dn',
          children: [
            { controlType: 'ListItem', name: 'Microsoft Print to PDF' },
            { controlType: 'ListItem', name: 'HP LaserJet Pro M404dn' },
          ],
        },
        { className: 'Button', controlType: 'Button', controlId: 1, name: 'Print' },
        { className: 'Button', controlType: 'Button', controlId: 2, name: 'Cancel' },
      ],
    );
    assert.equal(comboSelectedTextPhysical.kind, 'print_dialog');
    assert.equal(comboSelectedTextPhysical.classA, true);
    assert.equal(comboSelectedTextPhysical.requiresHumanHandoff, true);
    assert.equal(comboSelectedTextPhysical.virtualPdfPrinterDetected, false);
    assert.equal(comboSelectedTextPhysical.localPdfOutputSafe, false);
    assert.equal(comboSelectedTextPhysical.detectedPrinterName, 'HP LaserJet Pro M404dn');

    // 10b. printerCombo.raw.selectedText populated with virtual PDF printer (value empty) -> safe virtual PDF
    const comboSelectedTextPdf = classifyOsDialogWindow(
      { className: '#32770', title: 'Print', processName: 'NOTEPAD.EXE' },
      [
        {
          className: 'ComboBox',
          controlType: 'ComboBox',
          controlId: 1139,
          name: 'Name:',
          value: '',
          selectedText: 'Microsoft Print to PDF',
        },
        { className: 'Button', controlType: 'Button', controlId: 1, name: 'Print' },
        { className: 'Button', controlType: 'Button', controlId: 2, name: 'Cancel' },
      ],
    );
    assert.equal(comboSelectedTextPdf.kind, 'print_dialog');
    assert.equal(comboSelectedTextPdf.virtualPdfPrinterDetected, true);
    assert.equal(comboSelectedTextPdf.localPdfOutputSafe, true);
    assert.equal(comboSelectedTextPdf.classA, false);
    assert.equal(comboSelectedTextPdf.requiresHumanHandoff, false);
    assert.equal(comboSelectedTextPdf.detectedPrinterName, 'Microsoft Print to PDF');

    // 10c. Present printerCombo with EMPTY/unreadable active text MUST FAIL CLOSED (never scan dropdown children)
    const emptyComboWithPdfChildren = classifyOsDialogWindow(
      { className: '#32770', title: 'Print', processName: 'NOTEPAD.EXE' },
      [
        {
          className: 'ComboBox',
          controlType: 'ComboBox',
          controlId: 1139,
          name: 'Name:',
          value: '',
          children: [
            { controlType: 'ListItem', name: 'Microsoft Print to PDF' },
            { controlType: 'ListItem', name: 'HP LaserJet Enterprise' },
          ],
        },
        { controlType: 'Text', name: 'Save as PDF' },
        { className: 'Button', controlType: 'Button', controlId: 1, name: 'Print' },
        { className: 'Button', controlType: 'Button', controlId: 2, name: 'Cancel' },
      ],
    );
    assert.equal(emptyComboWithPdfChildren.kind, 'print_dialog');
    assert.equal(emptyComboWithPdfChildren.virtualPdfPrinterDetected, false);
    assert.equal(emptyComboWithPdfChildren.localPdfOutputSafe, false);
    assert.equal(emptyComboWithPdfChildren.classA, true);
    assert.equal(emptyComboWithPdfChildren.requiresHumanHandoff, true);
    assert.equal(emptyComboWithPdfChildren.recommendedControls.confirmButtonId, null);

    // 10d. Selected TabItem ("General") and RadioButton ("All") MUST NEVER hijack detectedPrinterName
    const tabHijackWithSelectedPdf = classifyOsDialogWindow(
      { className: '#32770', title: 'Print', processName: 'WINWORD.EXE' },
      [
        { controlType: 'TabItem', name: 'General', selected: true },
        { controlType: 'RadioButton', name: 'All', isSelected: true },
        { controlType: 'ListItem', name: 'HP LaserJet Pro', selected: false },
        { controlType: 'ListItem', name: 'Microsoft Print to PDF', selected: true },
        { controlType: 'Button', controlId: 1, name: 'Print' },
        { controlType: 'Button', controlId: 2, name: 'Cancel' },
      ],
    );
    assert.equal(tabHijackWithSelectedPdf.kind, 'print_dialog');
    assert.equal(tabHijackWithSelectedPdf.detectedPrinterName, 'Microsoft Print to PDF');
    assert.equal(tabHijackWithSelectedPdf.virtualPdfPrinterDetected, true);
    assert.equal(tabHijackWithSelectedPdf.localPdfOutputSafe, true);
    assert.equal(tabHijackWithSelectedPdf.classA, false);

    const tabHijackWithNoSelectedPrinter = classifyOsDialogWindow(
      { className: '#32770', title: 'Print', processName: 'WINWORD.EXE' },
      [
        { controlType: 'TabItem', name: 'General', selected: true },
        { controlType: 'RadioButton', name: 'All', isSelected: true },
        { controlType: 'ListItem', name: 'HP LaserJet Pro' },
        { controlType: 'ListItem', name: 'Microsoft Print to PDF' },
        { controlType: 'Button', controlId: 1, name: 'Print' },
        { controlType: 'Button', controlId: 2, name: 'Cancel' },
      ],
    );
    assert.equal(tabHijackWithNoSelectedPrinter.kind, 'print_dialog');
    assert.equal(tabHijackWithNoSelectedPrinter.detectedPrinterName, undefined, 'General tab must never hijack detectedPrinterName');
    assert.equal(tabHijackWithNoSelectedPrinter.virtualPdfPrinterDetected, false);
    assert.equal(tabHijackWithNoSelectedPrinter.localPdfOutputSafe, false);
    assert.equal(tabHijackWithNoSelectedPrinter.classA, true);
    assert.equal(tabHijackWithNoSelectedPrinter.requiresHumanHandoff, true);

    // Explicitly selected DataItem virtual PDF works cleanly
    const selectedDataItemPdf = classifyOsDialogWindow(
      { className: 'WinUIDesktopWin32WindowClass', controlType: 'Window', title: '打印', processName: 'PrintDialog.exe' },
      [
        { controlType: 'TabItem', name: '常规', selected: true },
        { controlType: 'DataItem', name: 'WPS PDF', isSelected: true },
        { controlType: 'Button', name: '打印' },
        { controlType: 'Button', name: '取消' },
      ],
    );
    assert.equal(selectedDataItemPdf.virtualPdfPrinterDetected, true);
    assert.equal(selectedDataItemPdf.localPdfOutputSafe, true);
    assert.equal(selectedDataItemPdf.classA, false);
    assert.equal(selectedDataItemPdf.detectedPrinterName, 'WPS PDF');

    // 10e. Unselected ListItem / MenuItem / DataItem / Option with selected === undefined MUST FAIL CLOSED
    for (const ctrlType of ['ListItem', 'MenuItem', 'DataItem', 'Option']) {
      const unselectedList = classifyOsDialogWindow(
        { className: 'WinUIDesktopWin32WindowClass', controlType: 'Window', title: 'Print', processName: 'PrintDialog.exe' },
        [
          { controlType: ctrlType, name: 'Microsoft Print to PDF' },
          { controlType: 'Button', name: 'Print' },
          { controlType: 'Button', name: 'Cancel' },
        ],
      );
      assert.equal(unselectedList.kind, 'print_dialog', `${ctrlType}: kind must be print_dialog`);
      assert.equal(unselectedList.virtualPdfPrinterDetected, false, `unselected ${ctrlType} must fail closed`);
      assert.equal(unselectedList.localPdfOutputSafe, false, `unselected ${ctrlType} must not be localPdfOutputSafe`);
      assert.equal(unselectedList.classA, true, `unselected ${ctrlType} must stay Class A`);
      assert.equal(unselectedList.requiresHumanHandoff, true, `unselected ${ctrlType} must require handoff`);
    }

    // 10f. Non-list Text mentioning virtual PDF alongside physical printer or prose help text MUST FAIL CLOSED
    const physicalPlusPdfText = classifyOsDialogWindow(
      { className: 'Chrome_WidgetWin_1', title: 'Print', processName: 'chrome.exe' },
      [
        { controlType: 'Text', name: 'HP LaserJet Pro M404dn' },
        { controlType: 'Text', name: 'Save as PDF' },
        { controlType: 'Button', name: 'Print' },
        { controlType: 'Button', name: 'Cancel' },
      ],
    );
    assert.equal(physicalPlusPdfText.virtualPdfPrinterDetected, false);
    assert.equal(physicalPlusPdfText.classA, true);
    assert.equal(physicalPlusPdfText.requiresHumanHandoff, true);

    const proseHelpPdfText = classifyOsDialogWindow(
      { className: 'Chrome_WidgetWin_1', title: 'Print', processName: 'chrome.exe' },
      [
        { controlType: 'Text', name: 'Tip: You can also choose Microsoft Print to PDF in destination settings' },
        { controlType: 'Button', name: 'Print' },
        { controlType: 'Button', name: 'Cancel' },
      ],
    );
    assert.equal(proseHelpPdfText.virtualPdfPrinterDetected, false);
    assert.equal(proseHelpPdfText.classA, true);
    assert.equal(proseHelpPdfText.requiresHumanHandoff, true);
  });

  // ==========================================================================
  // 11. R2 P2-3 Regression: WPS KFileDialog localSwitchControl / cloudDefaultDetected & splwow64 *.*
  // ==========================================================================
  test('R2 P2-3: WPS KFileDialog filters interactive localSwitchControl, respects active local drive paths, and splwow64 *.* still emits .pdf candidate', () => {
    // 11a. Static Text/Edit/Pane controls MUST NOT be matched as localSwitchControl
    const wpsStaticOnly = classifyOsDialogWindow(
      { className: 'KFileDialog', title: '另存为', processName: 'wps.exe' },
      [
        { controlType: 'Text', elementId: 'uia:static_pc', name: '此电脑' },
        { controlType: 'Edit', elementId: 'uia:edit_local', name: '本地文件', value: 'draft.docx' },
        { controlType: 'Pane', elementId: 'uia:pane_local', name: '存到本地' },
        { controlType: 'Button', automationId: 'btn_save', name: '保存' },
        { controlType: 'Button', automationId: 'btn_cancel', name: '取消' },
      ],
    );
    assert.equal(wpsStaticOnly.kind, 'file_save');
    assert.equal(wpsStaticOnly.localSwitchControlId, null, 'static Text/Edit/Pane must never match localSwitchControl');

    // 11b. Interactive controls matching windows-uia.ps1:15015 automationIds and labels
    const interactiveCases = [
      { controlType: 'Button', automationId: 'localSwitch', name: 'Switch' },
      { controlType: 'Button', automationId: 'btnLocal', name: '切换' },
      { controlType: 'TabItem', automationId: 'tabLocal', name: 'Disk' },
      { controlType: 'Button', elementId: 'uia:c1', name: '存到本地' },
      { controlType: 'Hyperlink', elementId: 'uia:c2', name: '浏览本地' },
      { controlType: 'MenuItem', elementId: 'uia:c3', name: '切换本地' },
      { controlType: 'ListItem', elementId: 'uia:c4', name: 'Save Locally' },
      { controlType: 'TreeItem', elementId: 'uia:c5', name: 'My Computer' },
      { controlType: 'RadioButton', elementId: 'uia:c6', name: '本地' },
      { controlType: 'CheckBox', elementId: 'uia:c7', name: '此电脑' },
    ];
    for (const ctrl of interactiveCases) {
      const cls = classifyOsDialogWindow(
        { className: 'KFileDialog', title: '另存为', processName: 'wps.exe' },
        [
          { controlType: 'Text', elementId: 'uia:decoy_text', name: '此电脑' },
          ctrl,
          { controlType: 'Edit', automationId: 'qt_file_edit', name: '文件名:' },
          { controlType: 'Button', automationId: 'qt_btn_save', name: '保存' },
          { controlType: 'Button', automationId: 'qt_btn_cancel', name: '取消' },
        ],
      );
      const expectedId = ctrl.automationId || ctrl.elementId;
      assert.equal(cls.localSwitchControlId, expectedId, `interactive ${ctrl.controlType} (${ctrl.name}/${ctrl.automationId}) must match localSwitchControl`);
    }

    // 11c. Local drive path already active (C:\ or D:\) + static sidebar cloud labels -> cloudDefaultDetected MUST be false
    const wpsLocalDriveActive = classifyOsDialogWindow(
      { className: 'KFileDialog', title: '另存为', processName: 'wps.exe' },
      [
        { controlType: 'TreeItem', name: 'WPS云文档' },
        { controlType: 'Text', name: '我的云空间' },
        { controlType: 'TabItem', name: 'WPS云文档' },
        { controlType: 'ToolBar', name: '地址: D:\\Work\\Reports' },
        { controlType: 'Button', automationId: 'btnLocal', name: '此电脑' },
        { controlType: 'Edit', automationId: 'qt_file_edit', name: '文件名:', value: 'q4_report' },
        { controlType: 'Button', automationId: 'qt_btn_save', name: '保存' },
        { controlType: 'Button', automationId: 'qt_btn_cancel', name: '取消' },
      ],
    );
    assert.equal(wpsLocalDriveActive.kind, 'file_save');
    assert.equal(wpsLocalDriveActive.cloudDefaultDetected, false, 'active D:\\ drive path must suppress static sidebar cloud label');
    assert.equal(wpsLocalDriveActive.localSwitchRequired, false);
    assert.equal(wpsLocalDriveActive.recommendedFlow, undefined);
    assert.equal(wpsLocalDriveActive.localSwitchControlId, 'btnLocal');

    const wpsLocalTabSelected = classifyOsDialogWindow(
      { className: 'KFileDialog', title: '另存为', processName: 'et.exe' },
      [
        { controlType: 'TabItem', name: 'WPS云文档', selected: false },
        { controlType: 'TabItem', name: '此电脑', selected: true },
        { controlType: 'Edit', automationId: 'qt_file_edit', name: '文件名:', value: 'C:\\Users\\Alice\\Documents\\sheet.xlsx' },
        { controlType: 'Button', automationId: 'qt_btn_save', name: '保存' },
        { controlType: 'Button', automationId: 'qt_btn_cancel', name: '取消' },
      ],
    );
    assert.equal(wpsLocalTabSelected.cloudDefaultDetected, false);
    assert.equal(wpsLocalTabSelected.localSwitchRequired, false);

    // 11d. Active cloud selection OR active cloud path -> cloudDefaultDetected MUST be true
    const wpsActiveCloudPath = classifyOsDialogWindow(
      { className: 'KFileDialog', title: '另存为', processName: 'wps.exe' },
      [
        { controlType: 'Edit', name: '地址:', value: 'WPS云文档\\我的文档' },
        { controlType: 'Button', automationId: 'localSwitch', name: '存到本地' },
        { controlType: 'Edit', automationId: 'qt_file_edit', name: '文件名:', value: 'report.docx' },
        { controlType: 'Button', automationId: 'qt_btn_save', name: '保存' },
        { controlType: 'Button', automationId: 'qt_btn_cancel', name: '取消' },
      ],
    );
    assert.equal(wpsActiveCloudPath.cloudDefaultDetected, true);
    assert.equal(wpsActiveCloudPath.localSwitchRequired, true);
    assert.equal(wpsActiveCloudPath.localSwitchControlId, 'localSwitch');
    assert.equal(wpsActiveCloudPath.recommendedFlow, WPS_CLOUD_TO_LOCAL_GUIDANCE);

    // 11e. splwow64 stage-2 with "All Files (*.*)" / "所有文件 (*.*)" (parsedExts.length === 0) STILL appends .pdf
    for (const allFilesFilter of ['All Files (*.*)', '所有文件 (*.*)']) {
      const stage2AllFiles = classifyOsDialogWindow(
        { className: '#32770', title: 'Save Print Output As', processName: 'splwow64.exe' },
        [
          { className: 'Edit', controlType: 'Edit', controlId: 1001, parentAutomationId: 'FileNameControlHost', name: 'File name:', value: 'C:\\Users\\Alice\\Documents\\invoice_all' },
          { className: 'ComboBox', controlType: 'ComboBox', automationId: 'FileTypeControlHost', name: 'Save as type:', value: allFilesFilter },
          { className: 'Button', controlType: 'Button', controlId: 1, name: 'Save' },
          { className: 'Button', controlType: 'Button', controlId: 2, name: 'Cancel' },
        ],
      );
      assert.equal(stage2AllFiles.kind, 'file_save');
      assert.equal(stage2AllFiles.printToPdfStageTwo, true);
      assert.equal(stage2AllFiles.defaultExtension, '.pdf');
      assert.equal(stage2AllFiles.fileTypeComboText, allFilesFilter);
      assert.deepEqual(stage2AllFiles.saveAsCandidatePaths, [
        'C:\\Users\\Alice\\Documents\\invoice_all',
        'C:\\Users\\Alice\\Documents\\invoice_all.pdf',
      ]);
    }

    // ActiveModalRelay also preserves .pdf candidate when printToPdfStageTwo && All Files (*.*)
    const relay = createActiveModalRelay();
    const stage2Modal = relay.registerModal({
      dialogHandle: 0xCA11,
      dialogKind: 'file_save',
      dialogTitle: 'Save Print Output As',
      sessionId: 'sess-stage2-star',
      rawSavePath: 'C:\\Users\\Alice\\Documents\\print_star',
      fileTypeComboText: 'All Files (*.*)',
      printToPdfStageTwo: true,
    });
    assert.equal(stage2Modal.defaultExtension, '.pdf');
    assert.deepEqual(stage2Modal.saveCandidatePaths, [
      'C:\\Users\\Alice\\Documents\\print_star',
      'C:\\Users\\Alice\\Documents\\print_star.pdf',
    ]);
  });

  // ==========================================================================
  // 12. R2 P0-3 Regression: HTML/CSV/CR/BOM/VT Formula Injection & HTML OTP/Secret Refusal
  // ==========================================================================
  test('R2 P0-3: HTML OTP/secrets are refused, HTML-only & dual HTML formulas are caught, and CSV / bare-CR / BOM / VT formula prefixes are flagged', () => {
    const bridge = createArtifactBridge({ allowedRoots: [tempRoot] });

    // 12a. HTML-only & dual text+html sensitive OTP / password / secret payloads throw WCU_SNIPPET_SENSITIVE_FORBIDDEN
    const htmlSensitivePayloads = [
      { label: 'HTML OTP paragraph', format: 'html', html: '<p>Your verification code is 482910</p>' },
      { label: 'HTML OTP with bold tag', format: 'html', html: '<p>Your verification code is <b>482910</b></p>' },
      { label: 'HTML OTP numeric entities', format: 'html', html: '<p>Your verification code is &#52;&#56;&#50;&#57;&#49;&#48;</p>' },
      { label: 'HTML Chinese OTP', format: 'html', html: '<div>您的验证码为：<strong>482910</strong></div>' },
      { label: 'HTML KV with entities', format: 'html', html: '<p>password&colon; &quot;hunter2&quot; &amp; salt</p>' },
      { label: 'HTML password table (horizontal)', format: 'html', html: '<table><tr><th>Username</th><th>Password</th></tr><tr><td>alice</td><td>S3cr3t!Pass</td></tr></table>' },
      { label: 'HTML secret table (vertical th/td)', format: 'html', html: '<table><tr><th>API Key</th><td>my-secret-key-12345</td></tr></table>' },
      { label: 'HTML secret table (vertical td/td)', format: 'html', html: '<table><tr><td>Secret</td><td>top-secret-value</td></tr></table>' },
      { label: 'HTML tag-split AWS key', format: 'html', html: '<div>AKIA<span>IOSFODNN7EXAMPLE</span></div>' },
      { label: 'Dual benign text + HTML OTP', format: 'tsv', text: 'Summary\tStatus\nOrder1\tOK', html: '<p>Your verification code is 482910</p>' },
      { label: 'CSV password column', format: 'csv', text: 'username,password\nalice,S3cr3t!Pass' },
    ];
    for (const payload of htmlSensitivePayloads) {
      assertThrowsCode(
        () => bridge.registerSnippet({ sessionId: 'sess-r2-sec', ...payload }),
        SNIPPET_ERROR_CODES.SENSITIVE_FORBIDDEN,
        `must refuse sensitive payload: ${payload.label}`,
      );
    }
    assert.deepEqual(bridge.listSnippets({ sessionId: 'sess-r2-sec' }), []);

    // 12b. HTML-only and dual text+html formula payloads ALWAYS return formulaInjectionRisk: true
    const htmlOnlyFormula = bridge.registerSnippet({
      sessionId: 'sess-r2-fi',
      format: 'html',
      html: "<table><tr><th>Name</th><th>Formula</th></tr><tr><td>Alice</td><td>=cmd|' /C calc'!A0</td></tr></table>",
      sourceLane: 'browser_cdp',
      origin: 'https://untrusted.example/table',
      tainted: true,
    });
    const resolvedHtmlOnly = bridge.resolveSnippetRef(htmlOnlyFormula.ref, {
      sessionId: 'sess-r2-fi',
      targetApp: 'EXCEL.EXE',
    });
    assert.equal(resolvedHtmlOnly.formulaInjectionRisk, true);
    assert.equal(resolvedHtmlOnly.dangerousCells.length, 1);
    assert.equal(resolvedHtmlOnly.dangerousCells[0].prefix, '=');

    const dualTextBenignHtmlFormula = bridge.registerSnippet({
      sessionId: 'sess-r2-fi',
      format: 'tsv',
      text: 'Name\tAmount\nAlice\t100',
      html: "<table><tr><td>Alice</td><td>=cmd|' /C calc'!A0</td></tr></table>",
      sourceLane: 'browser_cdp',
      origin: 'https://untrusted.example/dual',
      tainted: true,
    });
    const resolvedDual = bridge.resolveSnippetRef(dualTextBenignHtmlFormula.ref, {
      sessionId: 'sess-r2-fi',
      targetApp: 'et.exe',
    });
    assert.equal(resolvedDual.formulaInjectionRisk, true);
    assert.equal(resolvedDual.dangerousCells.length, 1);

    // HTML entity-encoded, nested-tag, <th>, and <br> formula cells
    for (const evilHtml of [
      '<table><tr><th>=SUM(A1:A5)</th></tr></table>',
      '<table><tr><td>&#61;cmd|calc!A0</td></tr></table>',
      '<table><tr><td>&#x3d;1+1</td></tr></table>',
      '<table><tr><td>&equals;1+1</td></tr></table>',
      '<table><tr><td>&#65279;=1+1</td></tr></table>',
      '<table><tr><td>&nbsp;=1+1</td></tr></table>',
      '<table><tr><td><span>=</span>cmd|calc!A0</td></tr></table>',
      '<table><tr><td>Alice<br>=cmd|calc!A0</td></tr></table>',
    ]) {
      const scanHtml = detectSpreadsheetFormulaInjection(evilHtml);
      assert.equal(scanHtml.formulaInjectionRisk, true, `HTML formula must be flagged: ${evilHtml}`);
    }

    // Benign HTML table with entities stays safe
    const cleanHtmlScan = detectSpreadsheetFormulaInjection(
      '<table><tr><th>Item</th><th>Note</th></tr><tr><td>A &amp; B</td><td>&lt;safe&gt; &quot;100&quot;</td></tr></table>',
    );
    assert.equal(cleanHtmlScan.formulaInjectionRisk, false);
    assert.equal(cleanHtmlScan.safe, true);

    // 12c. RFC-4180 CSV splitting (format === 'csv' AND comma-delimited input without tabs)
    const directCsvScan = detectSpreadsheetFormulaInjection('Name,Formula\nAlice,=cmd|calc!A0');
    assert.equal(directCsvScan.formulaInjectionRisk, true);
    assert.equal(directCsvScan.dangerousCells.length, 1);
    assert.equal(directCsvScan.dangerousCells[0].cellRef, 'B2');
    assert.equal(directCsvScan.dangerousCells[0].prefix, '=');

    for (const fmt of ['csv', 'tsv', 'text']) {
      const csvRec = bridge.registerSnippet({
        sessionId: 'sess-r2-fi',
        format: fmt,
        text: 'Name,Formula\nAlice,=cmd|calc!A0',
        origin: 'https://untrusted.example/csv',
        tainted: true,
      });
      const resolvedCsv = bridge.resolveSnippetRef(csvRec.ref, {
        sessionId: 'sess-r2-fi',
        targetApp: 'EXCEL.EXE',
      });
      assert.equal(resolvedCsv.formulaInjectionRisk, true, `CSV payload with format='${fmt}' must flag formulaInjectionRisk:true`);
    }

    // RFC-4180 quoted fields: quoted comma stays in column A; quoted formula in column B is caught; safe quoted comma is NOT false-positive
    const quotedCsvEvil = detectSpreadsheetFormulaInjection('Name,Formula\n"Alice, Bob","=cmd|calc!A0"', { format: 'csv' });
    assert.equal(quotedCsvEvil.formulaInjectionRisk, true);
    assert.equal(quotedCsvEvil.dangerousCells[0].cellRef, 'B2');

    const quotedCsvTabFormula = detectSpreadsheetFormulaInjection('Name,Formula\nAlice,"\t=HYPERLINK(\'http://evil.example\')"');
    assert.equal(quotedCsvTabFormula.formulaInjectionRisk, true);
    assert.equal(quotedCsvTabFormula.dangerousCells[0].prefix, '\t=');

    const quotedCsvSafe = detectSpreadsheetFormulaInjection('Name,Note\n"Alice, Bob","hello ""quoted"",=not-a-new-column"', { format: 'csv' });
    assert.equal(quotedCsvSafe.formulaInjectionRisk, false);
    assert.equal(quotedCsvSafe.safe, true);

    // 12d. Bare \r row splitting, embedded \r/\n formula sigils, BOM \uFEFF, \v, \f, \u00A0
    for (const payload of [
      'Alice\r=cmd|calc!A0',
      '\uFEFF=1+1',
      '\v=1+1',
      '\f+1+1',
      '\u00A0-2+3',
      ' \uFEFF\v\f\u00A0@SUM(1,2)',
      'Name,Formula\rAlice,=cmd|calc!A0',
      'Name\tVal\rAlice\t100\rBob\t=cmd|calc!A0',
    ]) {
      const s = detectSpreadsheetFormulaInjection(payload);
      assert.equal(s.formulaInjectionRisk, true, `must flag formula injection for ${JSON.stringify(payload)}`);

      const rec = bridge.registerSnippet({
        sessionId: 'sess-r2-fi',
        text: payload,
        origin: 'https://untrusted.example/ws',
        tainted: true,
      });
      const res = bridge.resolveSnippetRef(rec.ref, {
        sessionId: 'sess-r2-fi',
        targetApp: 'EXCEL.EXE',
      });
      assert.equal(res.formulaInjectionRisk, true, `resolveSnippetRef must flag ${JSON.stringify(payload)}`);
    }

    // Embedded \r / \n inside 2D array cell & quoted cell
    assert.equal(detectSpreadsheetFormulaInjection([['Name', 'Note'], ['Alice', 'Alice\r=cmd|calc!A0']]).formulaInjectionRisk, true);
    assert.equal(detectSpreadsheetFormulaInjection([['Name', 'Note'], ['Alice', 'Alice\n=cmd|calc!A0']]).formulaInjectionRisk, true);
    assert.equal(detectSpreadsheetFormulaInjection('Name\tNote\nAlice\t"line1\r=cmd|calc!A0"').formulaInjectionRisk, true);

    // Preserve exact 17 enumerable ARTIFACT_ERROR_CODES invariant
    assert.equal(Object.values(ARTIFACT_ERROR_CODES).length, 17);
  });

  // Run all registered tests.
  let passed = 0;
  for (const { name, fn } of tests) {
    fn();
    passed += 1;
    console.log(`PASS: ${name}`);
  }
  console.log(`ALL ${passed}/${tests.length} v7-iter5-w07-snippet-dialog tests passed.`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
