// Iteration 6 Wave-W10 Verification Suite (strictly headless):
// 1. Zero-dep mcp/shared-utils.mjs consolidation (exactKeys, readJsonBody, checkMaxDepth,
//    normalizeSessionId, normalizeTabKey, fnv1a53Base36, hammingDistanceHex64) & I6-R4 bloat veto
// 2. Dead export removal (ARTIFACT_MAX_HASH_BYTES in artifact-bridge.mjs, DOCTOR_LAYERS in doctor.mjs)
// 3. Bidirectional Desktop <-> Browser $snippet: support in mcp/artifact-bridge.mjs:
//    - sourceLane:'desktop', appName, windowTitle, sourceKind (Excel/Word/PPT COM, UIA Tables, File Explorer)
//    - 17 enumerable ARTIFACT_ERROR_CODES invariant, exact sessionId isolation
//    - sensitive/OTP/password/password-manager refusal (text + HTML + CSV + vertical UIA table + appName)
//    - spreadsheet formula-injection detection (TSV + CSV + HTML + bare \r/\uFEFF/\v) across desktop & browser targets
// 4. Turn Report bilingual ZH/EN REPORT_ERROR_HINTS for all 6 Iteration-6 error codes
//    preserving XSS escaping, zero <script>, strict CSP, secret redaction, and privacy curtain
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as sharedUtils from '../mcp/shared-utils.mjs';
import {
  exactKeys,
  readJsonBody,
  checkMaxDepth,
  normalizeSessionId,
  normalizeTabKey,
  fnv1a53Base36,
  hammingDistanceHex64,
} from '../mcp/shared-utils.mjs';
import * as artifactBridgeMod from '../mcp/artifact-bridge.mjs';
import {
  ARTIFACT_ERROR_CODES,
  ARTIFACT_FULL_HASH_MAX_BYTES,
  SNIPPET_ERROR_CODES,
  SNIPPET_REF_RE,
  createArtifactBridge,
  detectSpreadsheetFormulaInjection,
} from '../mcp/artifact-bridge.mjs';
import * as doctorMod from '../mcp/doctor.mjs';
import {
  DOCTOR_FIX_ACTIONS,
  DOCTOR_LAYER_LABELS,
  createDoctorHttpHandler,
} from '../mcp/doctor.mjs';
import {
  REPORT_CSP,
  buildOfflineTurnReport,
  createTurnReportHttpHandler,
} from '../mcp/turn-report.mjs';
import {
  EMBEDDED_BUILTIN_RECIPES_STAMP,
  validateRecipeManifest,
} from '../mcp/recipe-store.mjs';
import { parseDevtoolsJson } from '../mcp/devtools-importer.mjs';
import { createActiveModalRelay } from '../mcp/os-dialog-relay.mjs';
import { hammingDistanceHex } from '../mcp/visual-controls.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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
  assert.equal(caught.code, expectedCode, `Expected ${expectedCode} (${label}), got ${caught.code}: ${caught.message}`);
  return caught;
}

function mockRequest(payload, { method = 'POST', url = '/', headers = {} } = {}) {
  const chunks = Array.isArray(payload) ? payload : [payload];
  const stream = Readable.from(chunks);
  stream.method = method;
  stream.url = url;
  stream.headers = { host: '127.0.0.1:8080', ...headers };
  stream.socket = { remoteAddress: '127.0.0.1' };
  return stream;
}

function mockResponse() {
  const state = { status: 0, headers: {}, body: '' };
  return {
    state,
    writeHead(status, headers = {}) {
      state.status = status;
      state.headers = headers;
    },
    end(chunk = '') {
      state.body += String(chunk);
    },
  };
}

// ============================================================================
// 1. Zero-Dep mcp/shared-utils.mjs Contract & Bloat-Veto Verification
// ============================================================================
test('mcp/shared-utils.mjs has zero imports, exports all 7 primitives, and stays compact', () => {
  const src = readFileSync(path.join(ROOT, 'mcp', 'shared-utils.mjs'), 'utf8');
  assert.equal(/\bimport\s+/.test(src), false, 'shared-utils.mjs must have zero imports (zero local or external deps)');
  assert.equal(/\brequire\s*\(/.test(src), false, 'shared-utils.mjs must not call require()');

  const exportedNames = Object.keys(sharedUtils).sort();
  assert.deepEqual(exportedNames, [
    'checkMaxDepth',
    'exactKeys',
    'fnv1a53Base36',
    'hammingDistanceHex64',
    'normalizeSessionId',
    'normalizeTabKey',
    'readJsonBody',
  ]);
  for (const name of exportedNames) {
    assert.equal(typeof sharedUtils[name], 'function', `${name} must be a function`);
  }

  const rawBytes = Buffer.byteLength(src, 'utf8');
  const gzBytes = gzipSync(Buffer.from(src, 'utf8')).length;
  assert.ok(rawBytes < 6 * 1024, `shared-utils.mjs raw size should stay compact (<6 KiB), got ${rawBytes}`);
  assert.ok(gzBytes < 2500, `shared-utils.mjs gzip size should stay compact (<2500 B), got ${gzBytes}`);
});

test('owned modules import shared-utils.mjs with zero local duplicated definitions and dead exports removed', () => {
  const expectedImports = [
    ['mcp/doctor.mjs', ['exactKeys', 'readJsonBody']],
    ['mcp/turn-report.mjs', ['exactKeys', 'readJsonBody']],
    ['mcp/recipe-store.mjs', ['checkMaxDepth', 'exactKeys', 'readJsonBody']],
    ['mcp/devtools-importer.mjs', ['checkMaxDepth']],
    ['mcp/artifact-bridge.mjs', ['normalizeSessionId']],
    ['mcp/os-dialog-relay.mjs', ['normalizeTabKey']],
  ];
  for (const [relPath, helpers] of expectedImports) {
    const src = readFileSync(path.join(ROOT, relPath), 'utf8');
    assert.match(src, /from\s+['"]\.\/shared-utils\.mjs['"]/, `${relPath} must import from ./shared-utils.mjs`);
    for (const fn of helpers) {
      assert.equal(
        new RegExp(`\\bfunction\\s+${fn}\\s*\\(`).test(src),
        false,
        `${relPath} must not retain a local duplicated definition of ${fn}()`,
      );
    }
  }

  // Verified dead exports deleted while live exports stay intact
  assert.equal(Object.hasOwn(artifactBridgeMod, 'ARTIFACT_MAX_HASH_BYTES'), false, 'dead export ARTIFACT_MAX_HASH_BYTES must be removed');
  assert.equal(ARTIFACT_FULL_HASH_MAX_BYTES, 256 * 1024 * 1024);
  assert.equal(Object.hasOwn(doctorMod, 'DOCTOR_LAYERS'), false, 'dead export DOCTOR_LAYERS must be removed');
  assert.ok(DOCTOR_LAYER_LABELS.desktop_backend && DOCTOR_FIX_ACTIONS.length === 9);
  assert.equal(DOCTOR_FIX_ACTIONS.includes('reset_storage_acl'), true, 'DOCTOR_FIX_ACTIONS must include reset_storage_acl');

  // Embedded builtin recipes stay bit-for-bit identical after builder deduplication
  assert.equal(EMBEDDED_BUILTIN_RECIPES_STAMP, '8ddbe0918d5b5b3e');
});

test('shared-utils primitives: exactKeys, checkMaxDepth, normalizeSessionId, normalizeTabKey, fnv1a53Base36, hammingDistanceHex64', () => {
  // exactKeys
  assert.equal(exactKeys({ a: 1, b: 2 }, ['a', 'b', 'c']), true);
  assert.equal(exactKeys({ a: 1, extra: 2 }, ['a', 'b']), false);
  assert.equal(exactKeys({ a: 1 }, new Set(['a', 'b'])), true);
  assert.equal(exactKeys({}, ['a']), true);
  assert.equal(exactKeys(null, ['a']), false);
  assert.equal(exactKeys([], ['0']), false);

  // checkMaxDepth (exact boundary + circular guard)
  const depth3 = { a: { b: { c: 1 } } };
  assert.doesNotThrow(() => checkMaxDepth(depth3, 3));
  assert.throws(() => checkMaxDepth(depth3, 2, 'CUSTOM_DEPTH_ERR'), /CUSTOM_DEPTH_ERR/);
  assert.throws(() => checkMaxDepth({ a: [{ b: [1] }] }, { maxDepth: 3, message: 'OPT_ERR' }), /OPT_ERR/);
  const circular = {};
  circular.self = circular;
  assert.throws(() => checkMaxDepth(circular, 8, 'CIRCULAR_BOUNDED'), /CIRCULAR_BOUNDED/);

  // Integration check through devtools-importer.mjs & recipe-store.mjs
  let deep = { x: 1 };
  for (let i = 0; i < 34; i += 1) deep = { nested: deep };
  assert.throws(
    () => parseDevtoolsJson({ title: 'Deep', steps: [{ type: 'navigate', url: 'https://example.com', extra: deep }] }),
    /WORKFLOW_IMPORT_INVALID.*nesting depth \(32\)/,
  );
  assert.throws(() => validateRecipeManifest(deep), /RECIPE_INVALID.*nesting depth \(24\)/);

  // normalizeSessionId (fail-closed default + explicit fallback)
  assert.equal(normalizeSessionId('  sess-alpha  '), 'sess-alpha');
  assert.equal(normalizeSessionId(null), null);
  assert.equal(normalizeSessionId(undefined), null);
  assert.equal(normalizeSessionId(''), null);
  assert.equal(normalizeSessionId('   '), null);
  assert.equal(normalizeSessionId(12345), null);
  assert.equal(normalizeSessionId('a'.repeat(161)), null);
  assert.equal(normalizeSessionId('bad\nid'), null);
  assert.equal(normalizeSessionId('bad\x00id'), null);
  assert.equal(normalizeSessionId(null, 'default'), 'default');
  assert.equal(normalizeSessionId('', 'default'), 'default');
  assert.equal(normalizeSessionId(42, 'default'), '42');

  // normalizeTabKey (default os-dialog-relay semantics + configurable mode)
  assert.equal(normalizeTabKey('web:Tab-ABC'), 'tab-abc');
  assert.equal(normalizeTabKey('  WEB:123  '), '123');
  assert.equal(normalizeTabKey(99), '99');
  assert.equal(normalizeTabKey('web:'), '');
  assert.equal(normalizeTabKey(null), '');
  assert.equal(normalizeTabKey('  Tab-X  ', { fallback: null, stripWebPrefix: false, lower: false }), 'Tab-X');
  assert.equal(normalizeTabKey('   ', { fallback: null }), null);

  // Integration check through os-dialog-relay.mjs
  const relay = createActiveModalRelay();
  relay.registerModal({ dialogHandle: 0x1001, dialogKind: 'file_open', browserTab: 'WEB:Tab-77', sessionId: 's1' });
  assert.equal(relay.shouldSuppressBrowserBringToFront({ browserTab: 'tab-77' }), true);
  assert.equal(relay.shouldSuppressBrowserBringToFront({ browserTab: 'tab-88' }), false);

  // fnv1a53Base36 (deterministic 11-char base36, exact FNV-1a 53-bit digest)
  const hEmpty = fnv1a53Base36('');
  const hHello = fnv1a53Base36('hello');
  assert.match(hEmpty, /^[0-9a-z]{11}$/);
  assert.match(hHello, /^[0-9a-z]{11}$/);
  assert.notEqual(hEmpty, hHello);
  assert.equal(hEmpty, fnv1a53Base36(null));
  // Reference 53-bit FNV-1a check: 0xcbf29ce484222325n & ((1n<<53n)-1n)
  assert.equal(hEmpty, (0xcbf29ce484222325n & ((1n << 53n) - 1n)).toString(36).padStart(11, '0'));

  // hammingDistanceHex64 (bare 16-hex + dhash64: prefix + parity with visual-controls)
  assert.equal(hammingDistanceHex64('0000000000000000', '0000000000000000'), 0);
  assert.equal(hammingDistanceHex64('0000000000000000', '000000000000000f'), 4);
  assert.equal(hammingDistanceHex64('0000000000000000', 'FFFFFFFFFFFFFFFF'), 64);
  assert.equal(
    hammingDistanceHex64('dhash64:0000000000000000:1111111111111111', 'dhash64:00000000000000ff:2222222222222222'),
    8,
  );
  assert.equal(
    hammingDistanceHex64('a1b2c3d4e5f60718', '1807f6e5d4c3b2a1'),
    hammingDistanceHex('a1b2c3d4e5f60718', '1807f6e5d4c3b2a1'),
  );
  assert.equal(hammingDistanceHex64('short', '0000000000000000'), 64);
  assert.equal(hammingDistanceHex64(null, '0000000000000000'), 64);
});

test('readJsonBody handles chunked JSON, empty bodies, Content-Length, size caps, and doctor/turn-report handlers', async () => {
  const okRes = await readJsonBody(mockRequest(['{"op":', '"fix","action":"restart_bridge"}']), 1024);
  assert.equal(okRes.ok, true);
  assert.deepEqual(okRes.body, { op: 'fix', action: 'restart_bridge' });
  assert.ok(okRes.bytes > 0);

  const emptyDefault = await readJsonBody(mockRequest('   '), 1024);
  assert.equal(emptyDefault.ok, true);
  assert.deepEqual(emptyDefault.body, {});

  const emptyDisallowed = await readJsonBody(mockRequest(''), { limit: 1024, allowEmpty: false, invalidJsonError: 'INVALID_JSON' });
  assert.deepEqual(emptyDisallowed, { ok: false, status: 400, error: 'INVALID_JSON' });

  const tooBig = await readJsonBody(mockRequest(`{"x":"${'a'.repeat(300)}"}`), 128);
  assert.deepEqual(tooBig, { ok: false, status: 413, error: 'PAYLOAD_TOO_LARGE' });

  const clTooBig = await readJsonBody(mockRequest('{}', { headers: { 'content-length': '99999' } }), { limit: 128, checkContentLength: true });
  assert.deepEqual(clTooBig, { ok: false, status: 413, error: 'PAYLOAD_TOO_LARGE' });

  const arrayBody = await readJsonBody(mockRequest('[1,2,3]'), 1024);
  assert.deepEqual(arrayBody, { ok: false, status: 400, error: 'INVALID_BODY' });

  const malformed = await readJsonBody(mockRequest('{bad json'), 1024);
  assert.deepEqual(malformed, { ok: false, status: 400, error: 'INVALID_BODY' });

  // Doctor handler preserves exact 8 KiB body limit via shared readJsonBody & exactKeys
  const docHandler = createDoctorHttpHandler({ trustedRequest: () => true });
  const docBigRes = mockResponse();
  await docHandler(mockRequest(`{"op":"fix","action":"restart_bridge","pad":"${'z'.repeat(9000)}"}`), docBigRes);
  assert.equal(docBigRes.state.status, 413);
  assert.equal(JSON.parse(docBigRes.state.body).error, 'PAYLOAD_TOO_LARGE');

  const docExtraKeyRes = mockResponse();
  await docHandler(mockRequest('{"op":"fix","action":"restart_bridge","sneaky":1}'), docExtraKeyRes);
  assert.equal(docExtraKeyRes.state.status, 400);
  assert.equal(JSON.parse(docExtraKeyRes.state.body).error, 'INVALID_BODY');

  // Turn report handler uses shared readJsonBody & exactKeys
  const repHandler = createTurnReportHttpHandler({ trustedRequest: () => true });
  const repExtraRes = mockResponse();
  await repHandler(mockRequest('{"sessionId":"s1","unknownField":true}'), repExtraRes);
  assert.equal(repExtraRes.state.status, 400);
  assert.equal(JSON.parse(repExtraRes.state.body).error, 'INVALID_BODY');
});

// ============================================================================
// 2. Bidirectional Desktop <-> Browser $snippet: Support (mcp/artifact-bridge.mjs)
// ============================================================================
test('bidirectional $snippet: cleanly supports desktop structured excerpts (Excel/Word/PPT COM, UIA Tables, File Explorer) alongside browser tables', () => {
  const bridge = createArtifactBridge({ allowedRoots: [ROOT] });

  // 2a. Excel COM TSV excerpt -> pasted into Browser form
  const excelSnp = bridge.registerSnippet({
    sessionId: 'sess-bi',
    sourceLane: 'desktop',
    appName: 'EXCEL.EXE',
    windowTitle: 'Q4_Budget.xlsx - Excel',
    sourceKind: 'excel_com',
    format: 'tsv',
    text: 'Department\tQ3\tQ4\nR&D\t120000\t135000\nSales\t95000\t110000\nOps\t64000\t71000',
  });
  assert.ok(SNIPPET_REF_RE.test(excelSnp.ref));
  assert.equal(excelSnp.sourceLane, 'desktop', 'sourceLane:desktop must be preserved (not remapped to desktop_file)');
  assert.equal(excelSnp.appName, 'EXCEL.EXE');
  assert.equal(excelSnp.windowTitle, 'Q4_Budget.xlsx - Excel');
  assert.equal(excelSnp.sourceKind, 'excel_com');
  assert.deepEqual(excelSnp.headers, ['Department', 'Q3', 'Q4']);
  assert.equal(excelSnp.rowCount, 3);
  assert.equal(excelSnp.colCount, 3);
  assert.equal(Object.hasOwn(excelSnp, 'text'), false, 'compact summary must never leak full text');

  const excelToBrowser = bridge.resolveSnippetRef(excelSnp.ref, {
    sessionId: 'sess-bi',
    targetApp: 'chrome.exe',
    targetFormat: 'text',
  });
  assert.equal(excelToBrowser.sourceLane, 'desktop');
  assert.equal(excelToBrowser.appName, 'EXCEL.EXE');
  assert.equal(excelToBrowser.windowTitle, 'Q4_Budget.xlsx - Excel');
  assert.equal(excelToBrowser.sourceKind, 'excel_com');
  assert.equal(excelToBrowser.spreadsheetTarget, false);
  assert.equal(excelToBrowser.formulaInjectionRisk, false);
  assert.ok(excelToBrowser.tsv.includes('R&D\t120000\t135000'));

  // 2b. Word COM & PPT COM structured text/markdown excerpts
  const wordSnp = bridge.registerSnippet({
    sessionId: 'sess-bi',
    sourceLane: 'desktop',
    appName: 'WINWORD.EXE',
    windowTitle: 'Proposal_2026.docx - Word',
    sourceKind: 'word_com',
    format: 'text',
    text: 'Executive Summary\nDeliverables complete on schedule, total budget $48,000.\nApproved by Engineering.',
  });
  assert.equal(wordSnp.sourceLane, 'desktop');
  assert.equal(wordSnp.appName, 'WINWORD.EXE');
  assert.equal(wordSnp.rowCount, 3);
  assert.equal(bridge.resolveSnippetRef(wordSnp.ref, { sessionId: 'sess-bi', targetApp: 'msedge.exe' }).text.includes('$48,000'), true);

  const pptSnp = bridge.registerSnippet({
    sessionId: 'sess-bi',
    sourceLane: 'desktop',
    processName: 'POWERPNT.EXE',
    windowTitle: 'Board_Deck.pptx - PowerPoint',
    sourceKind: 'ppt_com',
    format: 'markdown',
    text: '# Slide 1: Q4 Review\n- ARR grew 22% YoY\n- Net retention 118%',
  });
  assert.equal(pptSnp.sourceLane, 'desktop');
  assert.equal(pptSnp.appName, 'POWERPNT.EXE');
  assert.equal(pptSnp.sourceKind, 'ppt_com');

  // 2c. UIA Table excerpt (2D rows + explicit headers)
  const uiaSnp = bridge.registerSnippet({
    sessionId: 'sess-bi',
    sourceLane: 'desktop',
    appName: 'erp-client.exe',
    windowTitle: 'Purchase Orders - ERP Desktop',
    sourceKind: 'uia_table',
    format: 'table',
    headers: ['OrderID', 'Vendor', 'Amount', 'Status'],
    rows: [
      ['PO-101', 'Acme', '4200.00', 'Approved'],
      ['PO-102', 'Globex', '8900.50', 'Pending'],
    ],
  });
  assert.equal(uiaSnp.sourceLane, 'desktop');
  assert.equal(uiaSnp.appName, 'erp-client.exe');
  assert.equal(uiaSnp.rowCount, 2);
  assert.equal(uiaSnp.colCount, 4);
  assert.equal(bridge.resolveSnippetRef(uiaSnp.ref, { sessionId: 'sess-bi' }).tsv, 'OrderID\tVendor\tAmount\tStatus\nPO-101\tAcme\t4200.00\tApproved\nPO-102\tGlobex\t8900.50\tPending');

  // 2d. File Explorer listing excerpt (structured object rows)
  const explorerSnp = bridge.registerSnippet({
    sessionId: 'sess-bi',
    sourceLane: 'desktop',
    appName: 'explorer.exe',
    windowTitle: 'Downloads - File Explorer',
    sourceKind: 'file_explorer',
    format: 'table',
    rows: [
      { Name: 'Q4_Report.pdf', Type: 'PDF Document', Size: '1.2 MB', Modified: '2026-12-10' },
      { Name: 'Invoices.xlsx', Type: 'Excel Worksheet', Size: '48 KB', Modified: '2026-12-12' },
    ],
  });
  assert.equal(explorerSnp.sourceLane, 'desktop');
  assert.equal(explorerSnp.appName, 'explorer.exe');
  assert.deepEqual(explorerSnp.headers, ['Name', 'Type', 'Size', 'Modified']);
  assert.equal(explorerSnp.rowCount, 2);
  assert.equal(explorerSnp.colCount, 4);
  assert.equal(
    bridge.resolveSnippetRef(explorerSnp.ref, { sessionId: 'sess-bi' }).tsv,
    'Name\tType\tSize\tModified\nQ4_Report.pdf\tPDF Document\t1.2 MB\t2026-12-10\nInvoices.xlsx\tExcel Worksheet\t48 KB\t2026-12-12',
  );

  // 2e. Browser table alongside desktop excerpts + sourceLane filtering on listSnippets
  const browserSnp = bridge.registerSnippet({
    sessionId: 'sess-bi',
    sourceLane: 'browser_cdp',
    origin: 'https://portal.example.test/orders',
    windowTitle: 'Orders - Chrome',
    format: 'tsv',
    text: 'SKU\tQty\nA1\t10\nB2\t20',
    tainted: true,
  });
  assert.equal(browserSnp.sourceLane, 'browser_cdp');
  assert.equal(browserSnp.appName, null);

  assert.equal(bridge.listSnippets({ sessionId: 'sess-bi' }).length, 6);
  assert.equal(bridge.listSnippets({ sessionId: 'sess-bi', sourceLane: 'desktop' }).length, 5);
  assert.equal(bridge.listSnippets({ sessionId: 'sess-bi', sourceLane: 'browser' }).length, 1);

  // Preserve exact 17 enumerable ARTIFACT_ERROR_CODES invariant
  assert.equal(Object.values(ARTIFACT_ERROR_CODES).length, 17);
});

test('desktop $snippet: enforces exact sessionId ownership, sensitive/OTP/password refusal, and formula-injection detection across TSV/CSV/HTML/bare-CR/BOM/VT', () => {
  const bridge = createArtifactBridge({ allowedRoots: [ROOT] });

  // Session isolation on desktop snippets
  for (const badSid of [null, undefined, '', '   ']) {
    assertThrowsCode(
      () => bridge.registerSnippet({ sessionId: badSid, sourceLane: 'desktop', appName: 'EXCEL.EXE', text: 'A\tB\n1\t2' }),
      ARTIFACT_ERROR_CODES.SESSION_MISMATCH,
      `empty/null sessionId (${JSON.stringify(badSid)})`,
    );
  }
  const ownedDesktop = bridge.registerSnippet({
    sessionId: 'sess-owner-d',
    sourceLane: 'desktop',
    appName: 'EXCEL.EXE',
    windowTitle: 'Internal.xlsx',
    text: 'Dept\tHeadcount\nEng\t42',
  });
  assertThrowsCode(
    () => bridge.resolveSnippetRef(ownedDesktop.ref, { sessionId: 'sess-other-d' }),
    ARTIFACT_ERROR_CODES.SESSION_MISMATCH,
    'cross-session desktop snippet access must fail closed',
  );

  // Sensitive / OTP / password refusal for desktop excerpts (text, HTML, CSV, vertical UIA table, object rows, password-manager appName)
  const sensitiveDesktopCases = [
    { label: 'desktop password manager appName with generic title', appName: 'KeePassXC.exe', windowTitle: 'My Vault', text: 'corp-login\tAbc12345!' },
    { label: 'desktop CredentialUIBroker appName', appName: 'CredentialUIBroker.exe', windowTitle: 'Sign in', text: 'admin\txYz789' },
    { label: 'desktop vertical 2-col UIA table with Password row', appName: 'settings.exe', rows: [['Field', 'Value'], ['Username', 'alice'], ['Password', 'hunter2']] },
    { label: 'desktop object rows with Password column', appName: 'erp.exe', rows: [{ User: 'alice', Password: 'S3cr3t!Pass' }] },
    { label: 'desktop CSV password column', appName: 'EXCEL.EXE', format: 'csv', text: 'username,password\nalice,MyPass123!' },
    { label: 'desktop HTML OTP snippet', appName: 'outlook.exe', format: 'html', html: '<p>Your verification code is <b>482910</b></p>' },
    { label: 'desktop Chinese OTP text', appName: 'WeChat.exe', format: 'text', text: '您的验证码为：492817，5分钟内有效' },
  ];
  for (const tc of sensitiveDesktopCases) {
    assertThrowsCode(
      () => bridge.registerSnippet({ sessionId: 'sess-sec-d', sourceLane: 'desktop', ...tc }),
      SNIPPET_ERROR_CODES.SENSITIVE_FORBIDDEN,
      tc.label,
    );
  }
  assert.deepEqual(bridge.listSnippets({ sessionId: 'sess-sec-d' }), []);

  // Formula-injection detection on desktop snippets (TSV, CSV, HTML, bare \r, \uFEFF, \v) targeting Desktop Excel AND Browser Google Sheets
  const formulaPayloads = [
    { label: 'File Explorer malicious filename object row', appName: 'explorer.exe', sourceKind: 'file_explorer', rows: [{ Name: "=CMD|' /C calc'!A0.csv", Size: '1 KB' }] },
    { label: 'Desktop TSV formula', appName: 'EXCEL.EXE', format: 'tsv', text: "Item\tFormula\nA\t=CMD|' /C calc'!A0" },
    { label: 'Desktop CSV formula', appName: 'EXCEL.EXE', format: 'csv', text: 'Name,Formula\nAlice,=cmd|calc!A0' },
    { label: 'Desktop HTML formula', appName: 'WINWORD.EXE', format: 'html', html: '<table><tr><td>Alice</td><td>&#61;1+1</td></tr></table>' },
    { label: 'Desktop bare-CR formula', appName: 'notepad.exe', format: 'text', text: 'Alice\r=cmd|calc!A0' },
    { label: 'Desktop BOM formula', appName: 'notepad.exe', format: 'text', text: '\uFEFF=1+1' },
    { label: 'Desktop VT formula', appName: 'notepad.exe', format: 'text', text: '\v=1+1' },
  ];
  for (const tc of formulaPayloads) {
    const rec = bridge.registerSnippet({
      sessionId: 'sess-fi-d',
      sourceLane: 'desktop',
      ...tc,
    });
    // Targeting Excel desktop
    const toExcel = bridge.resolveSnippetRef(rec.ref, { sessionId: 'sess-fi-d', targetApp: 'EXCEL.EXE' });
    assert.equal(toExcel.spreadsheetTarget, true, `${tc.label} -> EXCEL.EXE spreadsheetTarget`);
    assert.equal(toExcel.formulaInjectionRisk, true, `${tc.label} -> EXCEL.EXE must flag formulaInjectionRisk`);
    assert.ok(toExcel.dangerousCells.length >= 1);

    // Targeting browser Google Sheets via targetOrigin
    const toSheets = bridge.resolveSnippetRef(rec.ref, {
      sessionId: 'sess-fi-d',
      targetApp: 'chrome.exe',
      targetOrigin: 'https://docs.google.com/spreadsheets/d/12345',
    });
    assert.equal(toSheets.spreadsheetTarget, true, `${tc.label} -> Google Sheets spreadsheetTarget`);
    assert.equal(toSheets.formulaInjectionRisk, true, `${tc.label} -> Google Sheets must flag formulaInjectionRisk`);

    // Targeting plain browser text input -> non-spreadsheet
    const toPlainWeb = bridge.resolveSnippetRef(rec.ref, {
      sessionId: 'sess-fi-d',
      targetApp: 'chrome.exe',
      targetFormat: 'text',
    });
    assert.equal(toPlainWeb.spreadsheetTarget, false);
    assert.equal(toPlainWeb.formulaInjectionRisk, false);
  }

  // Direct formula check sanity for bare \r, \uFEFF, \v
  assert.equal(detectSpreadsheetFormulaInjection('Alice\r=1+1').formulaInjectionRisk, true);
  assert.equal(detectSpreadsheetFormulaInjection('\uFEFF=1+1').formulaInjectionRisk, true);
  assert.equal(detectSpreadsheetFormulaInjection('\v=1+1').formulaInjectionRisk, true);
});

// ============================================================================
// 3. Turn Report Bilingual ZH/EN REPORT_ERROR_HINTS for All 6 Iter-6 Error Codes
// ============================================================================
test('turn-report.mjs renders bilingual ZH/EN plain-language hints for all 6 Iter-6 error codes with XSS escaping, CSP, and privacy curtain', () => {
  const iter6Codes = [
    { code: 'BATCH_PARALLEL_IMAGE_BUDGET_EXCEEDED', tag: 'policy_limit', lane: 'browser' },
    { code: 'BROWSER_NETWORK_UNAVAILABLE', tag: 'connection_lost', lane: 'browser' },
    { code: 'BRIDGE_DIALOG_STILL_OPEN', tag: 'os_dialog', lane: 'bridge' },
    { code: 'WCU_MEMORY_WRITE_APPROVAL', tag: 'approval_required', lane: 'desktop' },
    { code: 'WCU_CONFIDENTIAL_PUBLIC_SINK_APPROVAL', tag: 'approval_required', lane: 'browser' },
    { code: 'WCU_SCOPE_ENVELOPE_VIOLATION', tag: 'security_blocked', lane: 'desktop' },
  ];

  const xss = '<script>alert("xss")</script><img src=x onerror=alert(1)>';
  const secret = 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sigSecret999 C:\\Users\\Alice\\secret.txt';

  const calls = iter6Codes.map((item, idx) => ({
    index: idx + 1,
    tool: 'windows_computer_use_batch',
    lane: item.lane,
    ok: false,
    status: 'blocked',
    errorCode: item.code,
    error: `${item.code}: ${xss} ${secret}`,
    durationMs: 30 + idx,
  }));

  // Privacy curtain step with an Iter-6 error code MUST suppress hint and error details
  calls.push({
    index: calls.length + 1,
    tool: 'windows_computer_use_type_text',
    lane: 'browser',
    privacyCurtain: true,
    errorCode: 'WCU_CONFIDENTIAL_PUBLIC_SINK_APPROVAL',
    error: 'WCU_CONFIDENTIAL_PUBLIC_SINK_APPROVAL: PRIVACY_LEAK_CANARY',
  });

  const zhBuilt = buildOfflineTurnReport({ sessionId: 'sess-i6', turnId: '6', locale: 'zh', calls }, { locale: 'zh' });
  const enBuilt = buildOfflineTurnReport({ sessionId: 'sess-i6', turnId: '6', locale: 'en', calls }, { locale: 'en' });

  for (const [lang, rep] of [['zh', zhBuilt], ['en', enBuilt]]) {
    const html = rep.html;
    assert.ok(html.includes(REPORT_CSP), `${lang}: strict CSP header must be intact`);
    assert.equal(/<script\b/i.test(html), false, `${lang}: zero <script> tags allowed`);
    assert.equal(/<[^>]*\bon(?:error|load|click|mouseover)\s*=/i.test(html), false, `${lang}: zero inline event handlers allowed`);
    assert.ok(html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'), `${lang}: XSS payload must be HTML-escaped`);
    assert.equal(html.includes('sigSecret999'), false, `${lang}: JWT secret must be redacted`);
    assert.equal(html.includes('C:\\Users\\Alice'), false, `${lang}: local user path must be redacted`);
    assert.equal(html.includes('PRIVACY_LEAK_CANARY'), false, `${lang}: privacy curtain must suppress error text`);

    const explainMatches = [...html.matchAll(/<div class="wcu-err-explain" data-wcu-error-tag="([^"]+)">([\s\S]*?)<\/div>/g)];
    assert.equal(explainMatches.length, 6, `${lang}: expected exactly 6 hints (privacy curtain step suppressed), got ${explainMatches.length}`);
    for (let i = 0; i < iter6Codes.length; i += 1) {
      assert.equal(explainMatches[i][1], iter6Codes[i].tag, `${lang}: ${iter6Codes[i].code} tag mismatch`);
      const textOnly = explainMatches[i][2].replace(/<[^>]+>/g, '').trim();
      assert.ok(textOnly.length >= 20, `${lang}: ${iter6Codes[i].code} hint text too short`);
      if (lang === 'zh') {
        assert.match(textOnly, /[\u4e00-\u9fff]/, `zh hint for ${iter6Codes[i].code} must contain Chinese text`);
      } else {
        assert.equal(/[\u4e00-\u9fff]/.test(textOnly), false, `en hint for ${iter6Codes[i].code} must be English`);
      }
    }
  }
});

// ============================================================================
// Execute all tests sequentially
// ============================================================================
let passed = 0;
for (const { name, fn } of tests) {
  await fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}
console.log(`ALL ${passed}/${tests.length} v7-iter6-w10-shared-utils-bloat tests passed.`);
