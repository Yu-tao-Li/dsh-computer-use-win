// Iteration 6 W14 verification & regression suite:
// 1. M8 Pre-Completion Hygiene Audit (mcp/state-graph.mjs):
//    - COMPLETION_HAZARD_CODES frozen contract & MAX_COMPLETION_HAZARDS = 5
//    - auditCompletionHazards() clean-state [], bounded <= 5, deterministic ordering & permutation invariance
//    - Strict zero-raw-text / zero-filenames / zero-PII redaction across all 5 hazard categories
//    - Support for Arrays, Sets, Maps, numeric counts, wrapper objects (e.g. DirtyEditLedger.getPendingCommit)
// 2. StateGraph core safety invariants remain 100% intact:
//    - MAX_BACKTRACK_STEPS <= 5, irreversible barrier refusal, clearDeadEnds, isDestructiveBurstLabel, 0 local imports
// 3. Bloat-Veto & Helper Hygiene:
//    - Dead export `normalizeInputKey` removed from mcp/workflow-recorder.mjs (0 callers across mcp/)
//    - mcp/activity.mjs strictly 0-Chinese & 0 diagnostics.mjs import (redact-core.mjs closure preserved)
//    - mcp/redact-core.mjs, mcp/diagnostics.mjs, mcp/workflow-http.mjs, mcp/workflow-recorder.mjs clean & regression-free
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BACKTRACK_IRREVERSIBLE_BARRIER,
  BACKTRACK_LIMIT_EXCEEDED,
  COMPLETION_HAZARD_CODES,
  MAX_BACKTRACK_STEPS,
  MAX_COMPLETION_HAZARDS,
  STATE_GRAPH_DEFAULTS,
  auditCompletionHazards,
  createStateGraph,
  isDestructiveBurstLabel,
} from '../mcp/state-graph.mjs';
import * as workflowRecorder from '../mcp/workflow-recorder.mjs';
import * as workflowHttp from '../mcp/workflow-http.mjs';
import * as redactCore from '../mcp/redact-core.mjs';
import * as diagnostics from '../mcp/diagnostics.mjs';
import { createDirtyEditLedger } from '../mcp/cross-lane-guard.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const MCP_DIR = path.join(REPO_ROOT, 'mcp');

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

async function getStaticRelativeImports(fileName) {
  const full = path.join(MCP_DIR, fileName);
  const src = await readFile(full, 'utf8');
  const found = new Set();
  const re = /^\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.\/[^'"]+)['"]/gm;
  let m;
  while ((m = re.exec(src))) {
    found.add(m[1].replace(/^\.\//, ''));
  }
  return { src, imports: [...found] };
}

async function computeTransitiveStaticImports(entryFile) {
  const visited = new Map();
  const stack = [[entryFile, [entryFile]]];
  while (stack.length) {
    const [cur, chain] = stack.pop();
    if (visited.has(cur)) continue;
    visited.set(cur, chain);
    const { imports } = await getStaticRelativeImports(cur);
    for (const next of imports) {
      if (!visited.has(next)) {
        stack.push([next, [...chain, next]]);
      }
    }
  }
  return visited;
}

// ============================================================================
// 1. M8 Pre-Completion Hygiene Audit (mcp/state-graph.mjs)
// ============================================================================

test('COMPLETION_HAZARD_CODES is frozen with exact canonical codes and clean inputs return []', () => {
  assert.equal(Object.isFrozen(COMPLETION_HAZARD_CODES), true);
  assert.equal(MAX_COMPLETION_HAZARDS, 5);
  assert.deepEqual(COMPLETION_HAZARD_CODES, {
    UNSAVED_DIRTY_WINDOW: 'unsaved_dirty_window',
    UNSUBMITTED_FORM_EDITS: 'unsubmitted_form_edits',
    ACTIVE_VALIDATION_ERRORS: 'active_validation_errors',
    PENDING_DOWNLOAD: 'pending_download',
    UNCONSUMED_ARTIFACT: 'unconsumed_artifact',
  });

  // All empty / nullish / invalid inputs must deterministically return []
  assert.deepEqual(auditCompletionHazards(), []);
  assert.deepEqual(auditCompletionHazards(undefined), []);
  assert.deepEqual(auditCompletionHazards(null), []);
  assert.deepEqual(auditCompletionHazards({}), []);
  assert.deepEqual(auditCompletionHazards([]), []);
  assert.deepEqual(auditCompletionHazards('invalid'), []);
  assert.deepEqual(auditCompletionHazards(123), []);

  assert.deepEqual(
    auditCompletionHazards({
      dirtyWindows: [],
      unsubmittedFormTabs: new Set(),
      activeValidationErrorTabs: new Map(),
      pendingDownloads: 0,
      unconsumedArtifacts: false,
    }),
    [],
  );

  // Resolved / inactive / empty items must NOT cause false positives
  assert.deepEqual(
    auditCompletionHazards({
      dirtyWindows: [
        null,
        undefined,
        '',
        '   ',
        {},
        { hwnd: 1001, dirty: false },
        { hwnd: 1002, saved: true },
        { hwnd: 1003, closed: true },
        { hwnd: 1004, isDirty: false },
      ],
      unsubmittedFormTabs: [
        { tabKey: 't1', submitted: true },
        { tabKey: 't2', dirty: false },
        { tabKey: 't3', editCount: 0 },
        { tabKey: 't4', uncommittedCount: 0 },
      ],
      activeValidationErrorTabs: [
        { tabKey: 't1', validationErrors: [] },
        { tabKey: 't2', errors: [] },
        { tabKey: 't3', errorCount: 0 },
        { tabKey: 't4', active: false },
        { tabKey: 't5', valid: true },
      ],
      pendingDownloads: [
        { id: 'dl_1', state: 'completed' },
        { id: 'dl_2', state: 'complete' },
        { id: 'dl_3', state: 'verified' },
        { id: 'dl_4', state: 'cancelled' },
        { id: 'dl_5', state: 'interrupted' },
        { id: 'dl_6', file: 'verified' },
        { id: 'dl_7', completed: true },
        { id: 'dl_8', pending: false },
      ],
      unconsumedArtifacts: [
        { artifactId: 'art_1111aaaa', consumed: true },
        { artifactId: 'art_2222bbbb', unconsumed: false },
        { artifactId: 'art_3333cccc', used: true },
        { artifactId: 'art_4444dddd', expired: true },
        { artifactId: 'art_5555eeee', status: 'revoked' },
      ],
    }),
    [],
  );
});

test('auditCompletionHazards emits all 5 bounded compact hazards deterministically with strict zero-PII/zero-filename redaction', () => {
  const dirtyInput = [
    {
      hwnd: '0x0400',
      processName: 'C:\\Users\\Alice\\Tools\\secret_editor.exe',
      title: '*Q4_Confidential_Payroll_Alice_Smith_SSN_123-45-6789.xlsx - Microsoft Excel',
      path: 'C:\\Users\\Alice\\Desktop\\secret_budget.docx',
      text: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
    },
    {
      appKey: 'win:notepad',
      title: '*passwords_hunter2.txt - Notepad',
    },
    {
      processName: 'WINWORD.EXE',
      windowTitle: '*merger_agreement_2026.docx - Word',
    },
  ];
  const formInput = [
    {
      tabKey: 't2',
      url: 'https://alice:hunter2@bank.example/wire?account=99887766&token=sk-live-secret123456',
      title: 'Wire Transfer to Bob - $50,000',
      fields: [{ label: 'Card Number', value: '4111-1111-1111-1111' }],
    },
    {
      browserTab: 'web:t1',
      url: 'https://hr.corp.internal/profile?email=alice@corp.test',
      title: 'HR Private Profile',
    },
  ];
  const validationInput = [
    {
      tabKey: 't_checkout',
      url: 'https://shop.bank.example/checkout?sid=SECRET_SID',
      validationErrors: [
        'Invalid SSN 123-45-6789 for alice@corp.test',
        'Phone +1-555-0199 is required',
      ],
    },
  ];
  const downloadInput = [
    {
      tabKey: 't3',
      filename: 'Q4_Confidential_Payroll_Alice.xlsx',
      suggestedFilename: 'tax_return_2026.pdf',
      path: 'C:\\Users\\Alice\\Downloads\\tax_return_2026.pdf.crdownload',
      url: 'https://files.bank.example/download/secret_report.pdf?sig=abcdef123456',
      state: 'inProgress',
    },
    {
      id: 'dl_7',
      filename: 'private_invoice_bob.pdf',
      state: 'downloading',
    },
    {
      id: 'dl_done',
      filename: 'already_finished.pdf',
      state: 'completed',
    },
  ];
  const artifactInput = [
    {
      artifactId: 'art_deadbeef',
      filename: 'employee_ssn_export.csv',
      basename: 'employee_ssn_export.csv',
      verifiedPath: 'C:\\Users\\Alice\\AppData\\Local\\Temp\\employee_ssn_export.csv',
      consumed: false,
    },
    {
      ref: '$artifact:art_1a2b3c4d',
      fileName: 'signed_contract_alice.pdf',
    },
    {
      slot: 'download_1',
      name: 'secret_archive.zip',
    },
    {
      artifactId: 'art_9999ffff',
      consumed: true,
    },
  ];

  const snapshotBefore = JSON.stringify({
    dirtyInput,
    formInput,
    validationInput,
    downloadInput,
    artifactInput,
  });

  const hazards = auditCompletionHazards({
    dirtyWindows: dirtyInput,
    unsubmittedFormTabs: formInput,
    activeValidationErrorTabs: validationInput,
    pendingDownloads: downloadInput,
    unconsumedArtifacts: artifactInput,
    extraUntrustedField: 'SUPER_SECRET_EXTRA_LEAK',
  });

  // Pure function: never mutates caller inputs
  assert.equal(
    JSON.stringify({ dirtyInput, formInput, validationInput, downloadInput, artifactInput }),
    snapshotBefore,
    'auditCompletionHazards must not mutate input collections',
  );

  // Bounded <= 5 entries, exact 3-key shape on every item
  assert.equal(Array.isArray(hazards), true);
  assert.equal(hazards.length, 5);
  assert.ok(hazards.length <= MAX_COMPLETION_HAZARDS);
  for (const item of hazards) {
    assert.deepEqual(Object.keys(item).sort(), ['code', 'count', 'targetHint']);
    assert.equal(typeof item.code, 'string');
    assert.equal(Number.isInteger(item.count) && item.count > 0, true);
    assert.equal(typeof item.targetHint, 'string');
    assert.ok(item.targetHint.length > 0 && item.targetHint.length <= 64);
  }

  assert.deepEqual(hazards, [
    {
      code: COMPLETION_HAZARD_CODES.UNSAVED_DIRTY_WINDOW,
      count: 3,
      targetHint: 'app:winword, hwnd:1024 (+1)',
    },
    {
      code: COMPLETION_HAZARD_CODES.UNSUBMITTED_FORM_EDITS,
      count: 2,
      targetHint: 'tab:t1, tab:t2',
    },
    {
      code: COMPLETION_HAZARD_CODES.ACTIVE_VALIDATION_ERRORS,
      count: 1,
      targetHint: 'tab:t_checkout',
    },
    {
      code: COMPLETION_HAZARD_CODES.PENDING_DOWNLOAD,
      count: 2,
      targetHint: 'dl_7, tab:t3',
    },
    {
      code: COMPLETION_HAZARD_CODES.UNCONSUMED_ARTIFACT,
      count: 3,
      targetHint: 'art_1a2b3c4d, art_deadbeef (+1)',
    },
  ]);

  // Permutation invariance: reversed arrays MUST produce byte-identical output
  const reversedHazards = auditCompletionHazards({
    dirtyWindows: [...dirtyInput].reverse(),
    unsubmittedFormTabs: [...formInput].reverse(),
    activeValidationErrorTabs: [...validationInput].reverse(),
    pendingDownloads: [...downloadInput].reverse(),
    unconsumedArtifacts: [...artifactInput].reverse(),
  });
  assert.deepEqual(reversedHazards, hazards, 'auditCompletionHazards must be deterministic regardless of input ordering');

  // Strict zero-raw-text / zero-filename / zero-PII / zero-path / zero-domain assertion
  const serialized = JSON.stringify(hazards);
  for (const forbidden of [
    'Alice',
    'alice',
    'Bob',
    'Payroll',
    'Confidential',
    'secret',
    'SECRET',
    'hunter2',
    '123-45-6789',
    '555-0199',
    '4111',
    '99887766',
    'eyJhbGci',
    'sk-live',
    'bank.example',
    'corp.test',
    'corp.internal',
    'Wire Transfer',
    'Card Number',
    'Invalid SSN',
    '.xlsx',
    '.docx',
    '.txt',
    '.pdf',
    '.csv',
    '.zip',
    '.exe',
    '.crdownload',
    'C:\\Users',
    'Downloads',
    'Temp',
    'tax_return',
    'employee_ssn',
    'signed_contract',
    'merger_agreement',
    'passwords',
    'SUPER_SECRET_EXTRA_LEAK',
  ]) {
    assert.equal(
      serialized.includes(forbidden),
      false,
      `completionHazards leaked forbidden token "${forbidden}" in ${serialized}`,
    );
  }
});

test('auditCompletionHazards redacts adversarial raw strings, sensitive keys, numeric PII, and handles Sets/Maps/counts/DirtyEditLedger', () => {
  // Raw strings / malicious keys / large numbers (SSN/phone) must all fall back to safe generic hints
  const adversarial = auditCompletionHazards({
    dirtyWindows: [
      '*secret_tax_2026.docx - Word',
      'C:\\Users\\Alice\\Desktop\\notes.txt',
      '13800138000',
      { processName: 'alice_password_mgr.exe', title: 'vault.kdbx*' },
      { processName: 'report_2026.pdf' },
    ],
    unsubmittedFormTabs: [
      'https://bank.example/form?ssn=123-45-6789',
      { tabKey: 'alice@corp.test', title: 'Private' },
      { tabKey: 'tab_secret_token' },
      { tabKey: 't_13800138000' },
    ],
    activeValidationErrorTabs: [
      'Error: invalid credit card 4111-2222-3333-4444',
      { tabKey: 'C:\\Users\\Alice\\form.html', validationErrors: ['Bad email alice@corp.test'] },
    ],
    pendingDownloads: [
      'C:\\Users\\Alice\\Downloads\\salary.pdf',
      { id: 13800138000, filename: 'phone_dump.csv' },
      { id: 'dl_secret123', filename: 'keys.pem' },
    ],
    unconsumedArtifacts: [
      'C:\\Users\\Alice\\secret.xlsx',
      { artifactId: 'salary_2026.xlsx', filename: 'salary_2026.xlsx' },
    ],
  });

  assert.deepEqual(adversarial, [
    { code: COMPLETION_HAZARD_CODES.UNSAVED_DIRTY_WINDOW, count: 5, targetHint: 'desktop_window' },
    { code: COMPLETION_HAZARD_CODES.UNSUBMITTED_FORM_EDITS, count: 4, targetHint: 'browser_tab' },
    { code: COMPLETION_HAZARD_CODES.ACTIVE_VALIDATION_ERRORS, count: 2, targetHint: 'browser_tab' },
    { code: COMPLETION_HAZARD_CODES.PENDING_DOWNLOAD, count: 3, targetHint: 'download' },
    { code: COMPLETION_HAZARD_CODES.UNCONSUMED_ARTIFACT, count: 2, targetHint: 'artifact' },
  ]);

  // Works seamlessly with DirtyEditLedger.getPendingCommit(), Sets, Maps, numeric counts, and huge item counts
  const ledger = createDirtyEditLedger();
  ledger.markDirty('sess-m8', 4096, { title: '*Q4_Private_Budget.xlsx - Excel', processName: 'excel.exe' });
  const pendingCommit = ledger.getPendingCommit('sess-m8');

  const mixed = auditCompletionHazards({
    dirtyWindows: pendingCommit,
    unsubmittedFormTabs: new Set(['t1', 't2', 't3', 't4', 't5', 't6']),
    activeValidationErrorTabs: new Map([
      ['k1', { tabKey: 'b1:t2', validationErrors: ['Required'] }],
    ]),
    pendingDownloads: 4,
    unconsumedArtifacts: Array.from({ length: 25 }, (_, i) => ({
      artifactId: `art_${(0x1000 + i).toString(16)}`,
      filename: `confidential_file_${i}.pdf`,
    })),
  });

  assert.equal(mixed.length, 5);
  assert.deepEqual(mixed[0], {
    code: COMPLETION_HAZARD_CODES.UNSAVED_DIRTY_WINDOW,
    count: 1,
    targetHint: 'hwnd:4096',
  });
  assert.deepEqual(mixed[1], {
    code: COMPLETION_HAZARD_CODES.UNSUBMITTED_FORM_EDITS,
    count: 6,
    targetHint: 'tab:t1, tab:t2 (+4)',
  });
  assert.deepEqual(mixed[2], {
    code: COMPLETION_HAZARD_CODES.ACTIVE_VALIDATION_ERRORS,
    count: 1,
    targetHint: 'tab:b1:t2',
  });
  assert.deepEqual(mixed[3], {
    code: COMPLETION_HAZARD_CODES.PENDING_DOWNLOAD,
    count: 4,
    targetHint: 'download',
  });
  assert.deepEqual(mixed[4], {
    code: COMPLETION_HAZARD_CODES.UNCONSUMED_ARTIFACT,
    count: 25,
    targetHint: 'art_1000, art_1001 (+23)',
  });
  assert.equal(JSON.stringify(mixed).includes('Private_Budget'), false);
  assert.equal(JSON.stringify(mixed).includes('confidential_file'), false);

  // Saving the dirty window clears DirtyEditLedger -> audit returns []
  ledger.markWindowSaved({ sessionId: 'sess-m8', windowHandle: 4096 });
  assert.deepEqual(auditCompletionHazards({ dirtyWindows: ledger.getPendingCommit('sess-m8') }), []);
});

// ============================================================================
// 2. StateGraph Core Safety Invariants 100% Intact
// ============================================================================

test('StateGraph keeps <= 5 backtrack limit, irreversible barrier, clearDeadEnds, isDestructiveBurstLabel, and 0 local imports intact', async () => {
  const sgInfo = await getStaticRelativeImports('state-graph.mjs');
  assert.deepEqual(sgInfo.imports, [], 'mcp/state-graph.mjs must remain a 0-local-import leaf module');

  assert.equal(MAX_BACKTRACK_STEPS, 5);
  assert.equal(STATE_GRAPH_DEFAULTS.maxBacktrackSteps, 5);

  const graph = createStateGraph();
  for (let i = 0; i < 7; i++) {
    graph.recordTransition('s-limit', {
      lane: 'browser',
      fingerprint: `fp_${i}`,
      url: `https://example.test/step/${i}`,
      action: `nav_${i}`,
    });
  }
  const tooFar = graph.planBacktrack('s-limit', { steps: 6 });
  assert.equal(tooFar.ok, false);
  assert.equal(tooFar.code, BACKTRACK_LIMIT_EXCEEDED);

  const okFive = graph.planBacktrack('s-limit', { steps: 5 });
  assert.equal(okFive.ok, true);
  assert.equal(okFive.stepsToReverse, 5);

  // Irreversible barrier blocks automatic backtrack
  graph.recordTransition('s-barrier', { lane: 'browser', fingerprint: 'b_0', url: 'https://shop.test/cart', action: 'open' });
  graph.recordTransition('s-barrier', { lane: 'browser', fingerprint: 'b_1', url: 'https://shop.test/paid', actionLabel: 'Confirm Payment' });
  const blocked = graph.planBacktrack('s-barrier', { steps: 1 });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, BACKTRACK_IRREVERSIBLE_BARRIER);

  // clearDeadEnds clears forward dead ends cleanly
  graph.markDeadEnd('s-dead', 'fp_x', 'click:btn', 'noVisibleEffect');
  assert.equal(graph.isDeadEnd('s-dead', 'fp_x', 'click:btn').deadEnd, true);
  const cleared = graph.clearDeadEnds('s-dead');
  assert.equal(cleared.ok, true);
  assert.equal(cleared.cleared, 1);
  assert.equal(graph.isDeadEnd('s-dead', 'fp_x', 'click:btn').deadEnd, false);

  // isDestructiveBurstLabel preserves EN/CJK/camelCase accuracy
  assert.equal(isDestructiveBurstLabel('Delete selected items'), true);
  assert.equal(isDestructiveBurstLabel('batchDeleteRows'), true);
  assert.equal(isDestructiveBurstLabel('彻底删除记录'), true);
  assert.equal(isDestructiveBurstLabel('View Details'), false);
  assert.equal(isDestructiveBurstLabel('刷新列表'), false);
});

// ============================================================================
// 3. Bloat-Veto Cleanup & Helper Hygiene
// ============================================================================

test('Dead export normalizeInputKey is removed from mcp/workflow-recorder.mjs with 0 references across mcp/', async () => {
  assert.equal('normalizeInputKey' in workflowRecorder, false, 'normalizeInputKey must be deleted from workflow-recorder.mjs');
  assert.equal(typeof workflowRecorder.nextNeutralInputKey, 'function', 'Active neutral key generator must remain exported');

  const mcpEntries = await readdir(MCP_DIR, { withFileTypes: true });
  for (const entry of mcpEntries) {
    if (!entry.isFile() || !entry.name.endsWith('.mjs')) continue;
    const src = await readFile(path.join(MCP_DIR, entry.name), 'utf8');
    assert.equal(
      /\bnormalizeInputKey\b/.test(src),
      false,
      `Dead symbol normalizeInputKey must not remain in mcp/${entry.name}`,
    );
  }
});

test('mcp/activity.mjs retains 0-Chinese & 0 diagnostics.mjs closure; redact-core, diagnostics & workflow-http remain clean', async () => {
  // mcp/activity.mjs: strictly 0 Chinese chars (even in comments) & 0 direct/transitive diagnostics.mjs import
  const activityInfo = await getStaticRelativeImports('activity.mjs');
  assert.equal(/[\u4e00-\u9fff]/.test(activityInfo.src), false, 'mcp/activity.mjs must contain strictly 0 Chinese characters');
  assert.ok(activityInfo.imports.includes('redact-core.mjs'), 'mcp/activity.mjs must import ./redact-core.mjs');
  assert.equal(activityInfo.imports.includes('diagnostics.mjs'), false, 'mcp/activity.mjs must not import ./diagnostics.mjs');
  const activityGraph = await computeTransitiveStaticImports('activity.mjs');
  assert.equal(activityGraph.has('diagnostics.mjs'), false, 'mcp/activity.mjs transitive graph must exclude diagnostics.mjs');

  // mcp/redact-core.mjs: 0 local imports, 0 Chinese, exact reference equality with diagnostics.mjs
  const redactInfo = await getStaticRelativeImports('redact-core.mjs');
  assert.deepEqual(redactInfo.imports, [], 'mcp/redact-core.mjs must have 0 local imports');
  assert.equal(/[\u4e00-\u9fff]/.test(redactInfo.src), false, 'mcp/redact-core.mjs must contain 0 Chinese characters');
  assert.strictEqual(diagnostics.describeArgs, redactCore.describeArgs);
  assert.strictEqual(diagnostics.makeRedactor, redactCore.makeRedactor);

  // mcp/diagnostics.mjs: unused existsSync import cleaned up while core exports stay intact
  const diagSrc = await readFile(path.join(MCP_DIR, 'diagnostics.mjs'), 'utf8');
  assert.equal(/\bexistsSync\b/.test(diagSrc), false, 'mcp/diagnostics.mjs should not carry unused existsSync import');
  assert.equal(typeof diagnostics.exportDiagnostics, 'function');
  assert.equal(typeof diagnostics.createDiagnosticsHandler, 'function');

  // mcp/workflow-http.mjs: retains lean static import closure & core exports
  const httpGraph = await computeTransitiveStaticImports('workflow-http.mjs');
  for (const forbidden of ['diagnostics.mjs', 'state-graph.mjs', 'test-cases.mjs', 'workflow-healing.mjs']) {
    assert.equal(httpGraph.has(forbidden), false, `mcp/workflow-http.mjs must not statically pull ${forbidden}`);
  }
  assert.equal(typeof workflowHttp.createWorkflowHttpHandler, 'function');
  assert.equal(typeof workflowHttp.exportPortableWorkflowBundle, 'function');
  assert.equal(typeof workflowHttp.validatePortableWorkflowBundle, 'function');
});

let failed = 0;
for (const t of tests) {
  try {
    await t.fn();
    console.log(`PASS: ${t.name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL: ${t.name}`);
    console.error(err);
  }
}

if (failed > 0) {
  console.error(`${failed}/${tests.length} v7-iter6-w14-completion-hygiene tests failed.`);
  process.exit(1);
}
console.log(`ALL ${tests.length}/${tests.length} v7-iter6-w14-completion-hygiene tests passed.`);
