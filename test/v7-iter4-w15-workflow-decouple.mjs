// Iteration 4 W15 regression suite:
//   - I4-R4 #4: Parasitic top-level import decoupling in test-cases.mjs, workflow-http.mjs,
//     workflow-healing.mjs, experience.mjs while preserving sync signatures and schema exports.
//   - I4-R6 M1/M5: shouldAbortHealingRetry (duck-typed + real StateGraph integration) and
//     buildWarmStartRecoveryHint (recipe warm-start recovery guidance with safety invariants).
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  WORKFLOW_OPERATIONS,
  caseStepSchema,
  computeWorkflowDigest,
  deleteCase,
  getCase,
  getCaseSync,
  normalizeWorkflowAliases,
  resolvePrimaryDesktopCandidate,
  saveCase,
  saveDraftAsWorkflow,
  testCaseSchema,
  updateWorkflowMeta,
  validateCaseRequest,
  windowRegionSchema
} from '../mcp/test-cases.mjs';
import { experienceSchema } from '../mcp/experience.mjs';
import {
  appendDriftLog,
  assembleSafeQueryUrl,
  attemptReadOnlySelfHeal,
  buildWarmStartRecoveryHint,
  classifyStepSafety,
  dismissDriftEntry,
  evaluateUiaHealing,
  isSensitiveQueryKey,
  markDriftEntryApplied,
  readDriftLogs,
  shouldAbortHealingRetry
} from '../mcp/workflow-healing.mjs';
import {
  WORKFLOWS_ROUTE,
  compileTurnTraceToDraft,
  createWorkflowHttpHandler,
  exportPortableWorkflowBundle,
  validatePortableWorkflowBundle
} from '../mcp/workflow-http.mjs';
import { createDraftObject, writeDraft } from '../mcp/workflow-recorder.mjs';
import { createStateGraph } from '../mcp/state-graph.mjs';
import { EXECUTABLE_OR_MACRO_EXTENSIONS } from '../mcp/artifact-bridge.mjs';
import { normalizeDesktopAppKey } from '../mcp/learned-index.mjs';
import { collectWorkflowOrigins } from '../mcp/policy.mjs';

const MCP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../mcp');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

async function collectStaticImportGraph(entryFile) {
  const seen = new Set();
  const queue = [entryFile];
  const directByFile = new Map();
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    const source = await readFile(path.join(MCP_DIR, file), 'utf8');
    const deps = [];
    const re = /^\s*import\s+(?:[\s\S]*?\s+from\s+)?['"](\.\/[^'"]+)['"]/gm;
    let m;
    while ((m = re.exec(source))) {
      const dep = m[1].replace(/^\.\//, '');
      if (!deps.includes(dep)) deps.push(dep);
      if (!seen.has(dep)) queue.push(dep);
    }
    directByFile.set(file, deps);
  }
  seen.delete(entryFile);
  return {
    direct: directByFile.get(entryFile) ?? [],
    transitive: [...seen].sort()
  };
}

function invokeHttpHandler(handler, { method = 'GET', url = WORKFLOWS_ROUTE, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? '' : JSON.stringify(body);
    const req = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []);
    req.method = method;
    req.url = url;
    req.headers = {
      host: '127.0.0.1:43123',
      ...(payload ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload, 'utf8')) } : {})
    };
    req.socket = { remoteAddress: '127.0.0.1' };
    let statusCode = 200;
    let headers = {};
    const chunks = [];
    const res = {
      writeHead(code, hdrs = {}) {
        statusCode = code;
        headers = hdrs;
      },
      end(data) {
        if (data) chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data)));
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch {}
        resolve({ statusCode, headers, raw, json });
      }
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}

// ---------------------------------------------------------------------------
// 1. Backward-compatible schema & sync function exports
// ---------------------------------------------------------------------------
assert.equal(windowRegionSchema.type, 'array');
assert.equal(windowRegionSchema.minItems, 4);
assert.equal(windowRegionSchema.maxItems, 4);
assert.equal(caseStepSchema.type, 'array');
assert.equal(testCaseSchema.type, 'object');
assert.deepEqual(testCaseSchema.required, ['operation']);
assert.deepEqual(testCaseSchema.properties.operation.enum, [...WORKFLOW_OPERATIONS]);
assert.equal(experienceSchema.type, 'object');
assert.deepEqual(experienceSchema.properties.operation.enum, ['list', 'save', 'forget', 'recent']);

for (const [name, fn] of [
  ['validateCaseRequest', validateCaseRequest],
  ['getCaseSync', getCaseSync],
  ['normalizeWorkflowAliases', normalizeWorkflowAliases],
  ['resolvePrimaryDesktopCandidate', resolvePrimaryDesktopCandidate],
  ['computeWorkflowDigest', computeWorkflowDigest],
  ['classifyStepSafety', classifyStepSafety],
  ['assembleSafeQueryUrl', assembleSafeQueryUrl],
  ['evaluateUiaHealing', evaluateUiaHealing],
  ['shouldAbortHealingRetry', shouldAbortHealingRetry],
  ['buildWarmStartRecoveryHint', buildWarmStartRecoveryHint],
  ['exportPortableWorkflowBundle', exportPortableWorkflowBundle],
  ['validatePortableWorkflowBundle', validatePortableWorkflowBundle],
  ['compileTurnTraceToDraft', compileTurnTraceToDraft],
  ['createWorkflowHttpHandler', createWorkflowHttpHandler]
]) {
  assert.equal(typeof fn, 'function', `${name} must be exported`);
  assert.equal(fn instanceof AsyncFunction, false, `${name} must remain synchronous`);
}

// ---------------------------------------------------------------------------
// 2. I4-R4 #4: Static import graph decoupling assertions
// ---------------------------------------------------------------------------
const expGraph = await collectStaticImportGraph('experience.mjs');
assert.deepEqual(expGraph.transitive, ['data-paths.mjs', 'harness-brand.mjs'], 'experience imports must stay limited to data paths and harness identity');

const tcGraph = await collectStaticImportGraph('test-cases.mjs');
for (const forbidden of [
  'devtools-importer.mjs',
  'public-suffix-list.mjs',
  'policy.mjs',
  'workflow-refs.mjs',
  'workflow-healing.mjs',
  'experience.mjs',
  'artifact-bridge.mjs',
  'takeover.mjs',
  'learned-index.mjs',
  'experience-learner.mjs'
]) {
  assert.equal(
    tcGraph.transitive.includes(forbidden),
    false,
    `test-cases.mjs must not statically pull ${forbidden} (got: ${tcGraph.transitive.join(', ')})`
  );
}

const httpGraph = await collectStaticImportGraph('workflow-http.mjs');
for (const forbidden of [
  'devtools-importer.mjs',
  'public-suffix-list.mjs',
  'learned-index.mjs',
  'experience-learner.mjs',
  'recipe-store.mjs',
  'policy.mjs',
  'workflow-refs.mjs',
  'workflow-healing.mjs',
  'test-cases.mjs',
  'experience.mjs',
  'artifact-bridge.mjs',
  'takeover.mjs'
]) {
  assert.equal(
    httpGraph.transitive.includes(forbidden),
    false,
    `workflow-http.mjs must not statically pull ${forbidden} (got: ${httpGraph.transitive.join(', ')})`
  );
}

const healGraph = await collectStaticImportGraph('workflow-healing.mjs');
for (const forbidden of ['experience.mjs', 'state-graph.mjs', 'recipe-store.mjs']) {
  assert.equal(
    healGraph.direct.includes(forbidden),
    false,
    `workflow-healing.mjs must not statically import ${forbidden}`
  );
  assert.equal(
    healGraph.transitive.includes(forbidden),
    false,
    `workflow-healing.mjs must not transitively pull ${forbidden}`
  );
}

// ---------------------------------------------------------------------------
// 3. Parity checks for sync local helpers vs authoritative modules
// ---------------------------------------------------------------------------
// 3a. Executable extension denylist parity in test-cases.mjs vs artifact-bridge.mjs
const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-i4-w15-'));
const env = { ...process.env, WCU_TEST_CASE_DIR: path.join(tempRoot, 'cases'), WCU_EXPERIENCE_DIR: path.join(tempRoot, 'exp') };

try {
  for (const ext of EXECUTABLE_OR_MACRO_EXTENSIONS) {
    if (!/^\.[a-z0-9]{1,12}$/i.test(ext)) continue;
    const badDraft = createDraftObject({
      source: 'recorded',
      title: 'ext-check',
      expectedOrigin: 'https://example.com',
      steps: [{ type: 'wait_artifact', slot: 'download_1', allowedExtensions: [ext] }]
    });
    await writeDraft(badDraft, env);
    await assert.rejects(
      () => saveDraftAsWorkflow({ draftId: badDraft.draftId, name: `bad-ext-${ext.slice(1)}` }, env),
      /INVALID_TEST_CASE: Forbidden or invalid artifact extension/,
      `test-cases.mjs must reject executable artifact extension ${ext}`
    );
  }

  // 3b. Sensitive query key parity in test-cases.mjs vs workflow-healing.mjs
  for (const key of ['token', 'access_token', 'apiKey', 'session_id', 'password', 'jwt', 'bearer', 'email']) {
    assert.equal(isSensitiveQueryKey(key), true);
    const badQueryDraft = createDraftObject({
      source: 'recorded',
      title: 'query-check',
      expectedOrigin: 'https://example.com',
      steps: [
        {
          type: 'navigate',
          urlTemplate: 'https://example.com/search',
          origin: 'https://example.com',
          queryParams: [{ name: key, paramKey: 'q' }]
        }
      ]
    });
    await writeDraft(badQueryDraft, env);
    await assert.rejects(
      () => saveDraftAsWorkflow({ draftId: badQueryDraft.draftId, name: `bad-q-${key}` }, env),
      /INVALID_TEST_CASE: Sensitive or invalid query parameter/
    );
  }

  // 3c. Desktop app key normalization parity in workflow-http.mjs vs learned-index.mjs
  for (const sample of [
    { processName: 'et.exe', expected: 'win:wps#et' },
    { processName: 'wpp.exe', expected: 'win:wps#wpp' },
    { processName: 'wps.exe', windowTitle: 'report.xlsx - WPS 表格', expected: 'win:wps#et' },
    { processName: 'wps.exe', windowTitle: 'deck.pptx - WPS 演示', expected: 'win:wps#wpp' },
    { processName: 'wps.exe', windowTitle: 'memo.docx - WPS 文字', expected: 'win:wps#wpswriter' },
    { processName: 'ApplicationFrameHost.exe', windowTitle: 'Settings', expected: 'win:systemsettings' },
    { processName: 'WeChatAppEx.exe', expected: 'win:wechat' }
  ]) {
    assert.equal(normalizeDesktopAppKey(sample), sample.expected);
    const draft = compileTurnTraceToDraft({
      title: `desk-${sample.expected}`,
      traceSteps: [
        {
          action: 'activate_window',
          surface: 'desktop',
          processName: sample.processName,
          windowTitle: sample.windowTitle || '',
          ok: true
        }
      ]
    });
    assert.equal(draft.steps[0].appKey, sample.expected, `compileTurnTraceToDraft must match normalizeDesktopAppKey for ${sample.processName}`);
  }

  // 3d. Origin collection parity in workflow-http.mjs vs policy.mjs
  const wfForBundle = {
    version: 2,
    kind: 'browser_workflow',
    name: 'Origin Parity Flow',
    source: 'recorded',
    target: { kind: 'browser', origin: 'https://docs.example.org', route: 'https://docs.example.org/guide' },
    parameters: [],
    steps: [
      { type: 'navigate', urlTemplate: 'https://docs.example.org/guide', origin: 'https://docs.example.org' },
      { type: 'wait_for', selector: 'main' }
    ]
  };
  wfForBundle.digest = computeWorkflowDigest(wfForBundle);
  const exported = exportPortableWorkflowBundle(wfForBundle);
  assert.deepEqual(exported.bundle.origins, collectWorkflowOrigins(wfForBundle).origins);
  const validatedBundle = validatePortableWorkflowBundle(exported.bundle);
  assert.equal(validatedBundle.suggestedName, 'Origin Parity Flow');

  // -------------------------------------------------------------------------
  // 4. Runtime lazy dynamic import paths (test-cases, workflow-healing, workflow-http)
  // -------------------------------------------------------------------------
  await saveCase(wfForBundle, true, env);
  const updatedMeta = await updateWorkflowMeta('Origin Parity Flow', { aliases: ['guide flow', 'Guide Flow'] }, env);
  assert.deepEqual(updatedMeta.aliases, ['guide flow']);
  const syncLookup = getCaseSync('Origin Parity Flow', env);
  assert.equal(syncLookup?.name, 'Origin Parity Flow');
  const fullLookup = await getCase('Origin Parity Flow', env);
  assert.deepEqual(fullLookup.aliases, ['guide flow']);

  // Lazy drift log locking in workflow-healing.mjs
  const drift = await appendDriftLog(env.WCU_TEST_CASE_DIR, {
    workflowName: 'Origin Parity Flow',
    workflowDigest: wfForBundle.digest,
    stepIndex: 1,
    oldSelector: 'main',
    suggestedSelector: '[role="main"]',
    suggestedScore: 86
  });
  assert.equal(drift.status, 'pending');
  const readDrifts = await readDriftLogs(env.WCU_TEST_CASE_DIR, 'Origin Parity Flow');
  assert.equal(readDrifts.length, 1);
  const dismissed = await dismissDriftEntry(env.WCU_TEST_CASE_DIR, 'Origin Parity Flow', drift.driftId);
  assert.equal(dismissed.updated, true);
  assert.equal(dismissed.entry.status, 'dismissed');
  const applied = await markDriftEntryApplied(env.WCU_TEST_CASE_DIR, 'Origin Parity Flow', drift.driftId);
  assert.equal(applied.updated, true);
  assert.equal(applied.entry.status, 'applied');

  // Lazy HTTP handler routes (list, devtools import-preview -> import-commit, workflow-edit, workflow-values-ref)
  const handler = createWorkflowHttpHandler({
    env,
    trustedRequest: () => true,
    onIndexChanged: async () => {}
  });

  const listRes = await invokeHttpHandler(handler, { method: 'GET', url: `${WORKFLOWS_ROUTE}?op=list` });
  assert.equal(listRes.statusCode, 200);
  assert.equal(listRes.json.ok, true);
  assert.equal(listRes.json.workflows.some((w) => w.name === 'Origin Parity Flow'), true);

  const devtoolsPayload = {
    title: 'DevTools Lazy Import',
    steps: [
      { type: 'navigate', url: 'https://portal.example.org/items' },
      { type: 'click', selectors: [['[data-testid="tab-open"]']] }
    ]
  };
  const previewRes = await invokeHttpHandler(handler, {
    method: 'POST',
    url: WORKFLOWS_ROUTE,
    body: { op: 'import-preview', format: 'devtools', devtoolsJson: devtoolsPayload }
  });
  assert.equal(previewRes.statusCode, 200);
  assert.equal(previewRes.json.ok, true);
  assert.match(previewRes.json.previewToken, /^wcu-preview-[a-f0-9]{48}$/);

  const commitRes = await invokeHttpHandler(handler, {
    method: 'POST',
    url: WORKFLOWS_ROUTE,
    body: {
      op: 'import-commit',
      previewToken: previewRes.json.previewToken,
      name: 'DevTools Lazy Import',
      aliases: ['lazy import']
    }
  });
  assert.equal(commitRes.statusCode, 200);
  assert.equal(commitRes.json.ok, true);
  assert.equal(commitRes.json.saved, 'DevTools Lazy Import');

  const editRes = await invokeHttpHandler(handler, {
    method: 'POST',
    url: WORKFLOWS_ROUTE,
    body: {
      op: 'workflow-edit',
      name: 'DevTools Lazy Import',
      revision: commitRes.json.revision,
      digest: commitRes.json.digest,
      patch: {
        description: 'Edited via lazy workflow-healing & test-cases imports',
        stepPatches: [{ stepIndex: 1, actionIntent: 'readonly_nav', risky: false }]
      }
    }
  });
  assert.equal(editRes.statusCode, 200);
  assert.equal(editRes.json.ok, true);

  const valRefRes = await invokeHttpHandler(handler, {
    method: 'POST',
    url: WORKFLOWS_ROUTE,
    body: {
      op: 'workflow-values-ref',
      name: 'DevTools Lazy Import',
      digest: editRes.json.digest,
      values: {}
    }
  });
  assert.equal(valRefRes.statusCode, 200);
  assert.equal(valRefRes.json.ok, true);
  assert.match(valRefRes.json.valuesRef, /^wcu-ref-[a-f0-9]{32,64}$/);

  const deleted = await deleteCase('Origin Parity Flow', {}, env);
  assert.equal(deleted, true);

  // -------------------------------------------------------------------------
  // 5. I4-R6 M1: shouldAbortHealingRetry (duck-typed + StateGraph + integration)
  // -------------------------------------------------------------------------
  assert.equal(shouldAbortHealingRetry(null, 's1', 'a1'), false);
  assert.equal(shouldAbortHealingRetry(undefined, 's1', 'a1'), false);
  assert.equal(shouldAbortHealingRetry({}, 's1', 'a1'), false);
  assert.equal(
    shouldAbortHealingRetry({ isDeadEnd: () => { throw new Error('boom'); } }, 's1', 'a1'),
    false
  );

  const duckGraph = {
    isDeadEnd: (stateSig, actionSig) => stateSig === 'https://app.test/list' && actionSig === 'click:#broken-tab'
  };
  assert.equal(shouldAbortHealingRetry(duckGraph, 'https://app.test/list', 'click:#broken-tab'), true);
  assert.equal(shouldAbortHealingRetry(duckGraph, 'https://app.test/list', 'click:#other-tab'), false);

  // Real StateGraph instance (zero circular import in workflow-healing.mjs)
  const sg = createStateGraph();
  const s1 = sg.recordTransition('sess-heal', { lane: 'browser', url: 'https://app.test/list', action: 'navigate' });
  const s2 = sg.recordTransition('sess-heal', {
    lane: 'browser',
    url: 'https://app.test/list#dead',
    action: 'click:#dead-filter'
  });
  sg.markDeadEnd('sess-heal', s2.stateId, 'selector_not_found');

  assert.equal(shouldAbortHealingRetry(sg, 'sess-heal', s2.stateId), true);
  assert.equal(shouldAbortHealingRetry(sg, 'sess-heal', s1.stateId), false);
  assert.equal(shouldAbortHealingRetry(sg, 'other-sess', s2.stateId), false);
  assert.equal(
    shouldAbortHealingRetry(sg, 'sess-heal', { fromStateId: s1.stateId, action: 'click:#dead-filter' }),
    true
  );
  assert.equal(
    shouldAbortHealingRetry(sg, { sessionId: 'sess-heal', fromStateId: s1.stateId }, 'click:#dead-filter'),
    true
  );
  assert.equal(
    shouldAbortHealingRetry(sg, { sessionId: 'sess-heal', fromStateId: s1.stateId }, 'click:#healthy-filter'),
    false
  );

  // Real StateGraph forward dead-end API (returns { deadEnd: boolean } objects — must NEVER coerce { deadEnd: false } to true!)
  assert.equal(shouldAbortHealingRetry(sg, 'state:pageA', 'click:#never-tried'), false);
  sg.markDeadEnd('default', 'state:pageA', 'click:#proven-dead', 'selector_not_found');
  assert.equal(shouldAbortHealingRetry(sg, 'state:pageA', 'click:#proven-dead'), true);
  assert.equal(shouldAbortHealingRetry(sg, 'state:pageA', 'click:#other-ok'), false);
  sg.markDeadEnd('sess-heal', 'state:pageB', 'click:#scoped-dead', 'selector_not_found');
  assert.equal(shouldAbortHealingRetry(sg, { sessionId: 'sess-heal', stateSig: 'state:pageB' }, 'click:#scoped-dead'), true);
  assert.equal(shouldAbortHealingRetry(sg, { sessionId: 'sess-heal', stateSig: 'state:pageB' }, 'click:#scoped-ok'), false);
  assert.equal(shouldAbortHealingRetry(sg, { sessionId: 'other-sess', stateSig: 'state:pageB' }, 'click:#scoped-dead'), false);

  // Integrated into attemptReadOnlySelfHeal: must abort BEFORE calling locateFn
  let locateCalls = 0;
  const abortedBrowserHeal = await attemptReadOnlySelfHeal({
    step: {
      type: 'click',
      actionIntent: 'readonly_nav',
      origin: 'https://app.test',
      selector: '#broken-tab',
      textHint: 'Overview'
    },
    tabOrigin: 'https://app.test',
    locateFn: async () => {
      locateCalls++;
      return { ok: true, count: 1, matches: [{ text: 'Overview', selector: '[role="tab"]' }] };
    },
    stateGraph: duckGraph,
    stateSig: 'https://app.test/list',
    actionSig: 'click:#broken-tab',
    workflowName: 'NavFlow',
    stepIndex: 2
  });
  assert.equal(locateCalls, 0, 'Dead-end guard must abort before calling locateFn');
  assert.equal(abortedBrowserHeal.healed, false);
  assert.equal(abortedBrowserHeal.code, 'WORKFLOW_HANDOFF_REQUIRED');
  assert.equal(abortedBrowserHeal.reason, 'dead_end_retry_aborted');
  assert.equal(abortedBrowserHeal.handoff.kind, 'dead_end_branch');

  // Integrated into evaluateUiaHealing: must abort before candidate matching
  const abortedDesktopHeal = evaluateUiaHealing({
    step: {
      type: 'desktop_click',
      surface: 'desktop',
      actionIntent: 'readonly_nav',
      windowSpec: { processName: 'notepad', windowClass: 'Notepad' },
      automationId: 'ViewMenuItem',
      controlType: 'MenuItem',
      name: 'View'
    },
    candidates: [
      { processName: 'notepad', windowClass: 'Notepad', automationId: 'ViewMenuItem', controlType: 'MenuItem', name: 'View' }
    ],
    stateGraph: { isDeadEnd: (s, a) => s === 'win:notepad' && a === 'desktop_click:ViewMenuItem' },
    stateSig: 'win:notepad',
    actionSig: 'desktop_click:ViewMenuItem'
  });
  assert.equal(abortedDesktopHeal.healed, false);
  assert.equal(abortedDesktopHeal.code, 'WORKFLOW_HANDOFF_REQUIRED');
  assert.equal(abortedDesktopHeal.reason, 'dead_end_retry_aborted');
  assert.equal(abortedDesktopHeal.gate, 4);

  // -------------------------------------------------------------------------
  // 6. I4-R6 M5: buildWarmStartRecoveryHint
  // -------------------------------------------------------------------------
  assert.equal(buildWarmStartRecoveryHint(null), null);
  assert.equal(buildWarmStartRecoveryHint(undefined), null);
  assert.equal(buildWarmStartRecoveryHint([]), null);
  assert.equal(buildWarmStartRecoveryHint({ ok: true, site: 'pypi-package-meta' }), null);

  // 6a. Read-only selector drift with selectorBundle + fallbackSelectors
  const driftHint = buildWarmStartRecoveryHint({
    ok: false,
    site: 'pypi-package-meta',
    command: 'search',
    readOnly: true,
    reason: 'RECIPE_WAIT_TIMEOUT',
    step: 2,
    selector: 'ul[aria-label="Search results"]',
    fallbackSelectors: ['ul[aria-label="Search results"]', 'a.package-snippet'],
    selectorBundle: {
      entries: [
        { strategy: 'aria', expr: 'ul[aria-label="Search results"]', score: 88 },
        { strategy: 'css', expr: 'main .left-layout__main', score: 70 },
        { strategy: 'css', expr: 'a.package-snippet', score: 78 }
      ]
    },
    steps: [
      { step: 1, type: 'navigate', ok: true },
      { step: 2, type: 'wait_for', ok: false, selector: 'ul[aria-label="Search results"]' }
    ]
  });
  assert.ok(driftHint);
  assert.equal(driftHint.source, 'recipe_warm_start');
  assert.equal(driftHint.site, 'pypi-package-meta');
  assert.equal(driftHint.command, 'search');
  assert.equal(driftHint.reason, 'RECIPE_WAIT_TIMEOUT');
  assert.equal(driftHint.failedStep, 2);
  assert.equal(driftHint.completedSteps, 1);
  assert.equal(driftHint.recoveryMode, 'selector_fallback_then_explore');
  assert.equal(driftHint.canAutoHeal, true);
  assert.equal(driftHint.suggestedAction, 'try_fallback_selectors');
  assert.deepEqual(driftHint.fallbackSelectors, ['a.package-snippet', 'main .left-layout__main']);
  assert.equal(driftHint.textHint, 'Search results');
  assert.match(driftHint.hint, /completed 1 step/i);

  // 6b. Mutating recipe MUST NOT auto-heal
  const writeHint = buildWarmStartRecoveryHint({
    ok: false,
    site: 'custom-site',
    command: 'submit_order',
    readOnly: false,
    reason: 'RECIPE_WAIT_TIMEOUT',
    step: 3,
    fallbackSelectors: ['#alt-submit']
  });
  assert.equal(writeHint.recoveryMode, 'manual_handoff');
  assert.equal(writeHint.canAutoHeal, false);

  // 6c. CAPTCHA / origin mismatch / unsupported backend MUST NOT auto-heal
  for (const [reason, expectedAction] of [
    ['CAPTCHA_CHALLENGE', 'handoff_or_reverify_scope'],
    ['RECIPE_ORIGIN_MISMATCH', 'handoff_or_reverify_scope'],
    ['RECIPE_UNSUPPORTED_BACKEND', 'run_recipe_in_chromium_cdp_tab']
  ]) {
    const blockedHint = buildWarmStartRecoveryHint({
      ok: false,
      site: 'npm-package-meta',
      command: 'search',
      readOnly: true,
      reason,
      step: 1
    });
    assert.equal(blockedHint.recoveryMode, 'manual_handoff');
    assert.equal(blockedHint.canAutoHeal, false);
    assert.equal(blockedHint.suggestedAction, expectedAction);
  }

  // 6d. Transient document change -> reread_and_continue
  const docChangeHint = buildWarmStartRecoveryHint({
    ok: false,
    site: 'mdn-web-docs',
    command: 'search',
    readOnly: true,
    reason: 'RECIPE_DOCUMENT_CHANGED',
    step: 2,
    steps: [{ step: 1, ok: true }]
  });
  assert.equal(docChangeHint.recoveryMode, 'reread_and_continue');
  assert.equal(docChangeHint.canAutoHeal, false);
  assert.equal(docChangeHint.suggestedAction, 'reobserve_current_page');
  assert.equal(docChangeHint.completedSteps, 1);

  console.log(
    JSON.stringify({
      passed: true,
      suite: 'v7-iter4-w15-workflow-decouple',
      staticImportCounts: {
        experience: expGraph.transitive.length,
        testCases: tcGraph.transitive.length,
        workflowHttp: httpGraph.transitive.length,
        workflowHealing: healGraph.transitive.length
      },
      lazyRuntimePaths: true,
      deadEndGuard: true,
      warmStartHint: true
    })
  );
} finally {
  await rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}
