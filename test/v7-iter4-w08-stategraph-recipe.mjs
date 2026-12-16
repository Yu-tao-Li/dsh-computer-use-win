// Iteration 4 W08 regression suite:
// 1. VLAA-GUI Stateful k-Cycle Detector (k in [2, 5]) in mcp/state-graph.mjs
// 2. Forward isDeadEnd(stateSig, actionSig) Guard & auto-reset in mcp/state-graph.mjs
// 3. WALT/Skim Recipe Warm-Start Fallback & lazy-import cold-start savings in mcp/recipe-store.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CYCLE_DETECTOR_DEFAULTS,
  DEAD_END_ACTION_BLOCKED,
  DEAD_END_GUARD_DEFAULTS,
  STATE_CYCLE_DETECTED,
  STATE_GRAPH_DEFAULTS,
  createStateGraph,
} from '../mcp/state-graph.mjs';

import {
  EMBEDDED_BUILTIN_RECIPES,
  RECIPE_WARM_START_MAX_OUTLINE_CHARS,
  buildRecipeWarmStartFallback,
  dryRunRecipe,
  evaluateRecipeExtraction,
  sanitizeRecipeCurrentUrl,
  summarizeCompactOutlineHint,
} from '../mcp/recipe-store.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// ============================================================================
// 1. VLAA-GUI Stateful k-Cycle Detector (k in [2, 5])
// ============================================================================

test('StateGraph detects k=2 alternating zero-progress cycle (direct & with entry anchor)', () => {
  assert.equal(STATE_CYCLE_DETECTED, 'STATE_CYCLE_DETECTED');
  assert.equal(DEAD_END_ACTION_BLOCKED, 'DEAD_END_ACTION_BLOCKED');
  assert.deepEqual(CYCLE_DETECTOR_DEFAULTS, { minPeriod: 2, maxPeriod: 5, maxHistoryEntries: 40 });
  assert.deepEqual(DEAD_END_GUARD_DEFAULTS, {
    failureThreshold: 2,
    maxEntriesPerSession: 64,
    ttlMs: 5 * 60 * 1000,
  });
  // Existing STATE_GRAPH_DEFAULTS contract must remain untouched
  assert.deepEqual(STATE_GRAPH_DEFAULTS, {
    maxNodesPerSession: 40,
    maxSessions: 64,
    maxBacktrackSteps: 5,
    maxBacktrackCandidates: 2,
    maxDeadEndEdges: 4,
  });

  const graph = createStateGraph();

  // Case A: Direct A -> B -> A -> B (4 transitions)
  const r1 = graph.recordTransition('k2-direct', { lane: 'browser', fingerprint: 'state_A', action: 'go_A' });
  const r2 = graph.recordTransition('k2-direct', { lane: 'browser', fingerprint: 'state_B', action: 'go_B' });
  const r3 = graph.recordTransition('k2-direct', { lane: 'browser', fingerprint: 'state_A', action: 'go_A' });
  assert.equal(r1.cycleDetected, null);
  assert.equal(r2.cycleDetected, null);
  assert.equal(r3.cycleDetected, null);
  assert.equal(graph.detectCycle('k2-direct'), null);

  const r4 = graph.recordTransition('k2-direct', { lane: 'browser', fingerprint: 'state_B', action: 'go_B' });
  assert.ok(r4.cycleDetected, '4th step completing A->B->A->B must trigger k=2 cycle');
  assert.equal(r4.cycleDetected.code, STATE_CYCLE_DETECTED);
  assert.equal(r4.cycleDetected.period, 2);
  assert.equal(r4.cycleDetected.zeroProgress, true);
  assert.equal(r4.cycleDetected.repetitions, 2);
  assert.deepEqual(r4.cycleDetected.states, ['state_A', 'state_B']);
  assert.deepEqual(r4.cycleDetected.actions, ['go_A', 'go_B']);
  assert.ok(typeof r4.cycleDetected.advice === 'string' && r4.cycleDetected.advice.includes('2-step'));

  // detectCycle() returns matching structured payload and getRecoverySummary exposes it
  const directCheck = graph.detectCycle('k2-direct');
  assert.equal(directCheck.period, 2);
  assert.deepEqual(directCheck.states, ['state_A', 'state_B']);
  const summary = graph.getRecoverySummary('k2-direct');
  assert.equal(summary.cycleDetected?.period, 2);

  // Case B: Entry anchor A(open) -> B(open_filter) -> A(close_filter) -> B(open_filter)
  graph.recordTransition('k2-entry', { lane: 'browser', fingerprint: 'page_list', action: 'open_page' });
  graph.recordTransition('k2-entry', { lane: 'browser', fingerprint: 'page_filter', action: 'open_filter' });
  const beforeClose = graph.recordTransition('k2-entry', { lane: 'browser', fingerprint: 'page_list', action: 'close_filter' });
  assert.equal(beforeClose.cycleDetected, null);

  const hit = graph.recordTransition('k2-entry', { lane: 'browser', fingerprint: 'page_filter', action: 'open_filter' });
  assert.ok(hit.cycleDetected, 'A(entry)->B->A->B must detect k=2 cycle on 4th state');
  assert.equal(hit.cycleDetected.period, 2);
  assert.deepEqual(hit.cycleDetected.states, ['page_list', 'page_filter']);
  // Actions must reflect the in-cycle repeating actions, NOT the one-time 'open_page' entry action
  assert.deepEqual(hit.cycleDetected.actions, ['close_filter', 'open_filter']);

  // Another full cycle pushes repetitions to 3 and keeps smallest period k=2 (never misreported as k=4)
  graph.recordTransition('k2-entry', { lane: 'browser', fingerprint: 'page_list', action: 'close_filter' });
  const rep3 = graph.recordTransition('k2-entry', { lane: 'browser', fingerprint: 'page_filter', action: 'open_filter' });
  assert.equal(rep3.cycleDetected.period, 2);
  assert.equal(rep3.cycleDetected.repetitions, 3);
});

test('StateGraph detects k=3, k=4, and k=5 zero-progress multi-step cycles deterministically', () => {
  for (const k of [3, 4, 5]) {
    const graph = createStateGraph();
    const sid = `sess-k${k}`;
    const cycleStates = Array.from({ length: k }, (_, i) => `S_${i}`);
    const cycleActions = Array.from({ length: k }, (_, i) => `step_to_${i}`);

    // First entry + full first pass + (k - 1) steps of second pass => no premature trigger
    for (let step = 0; step < 2 * k - 1; step++) {
      const idx = step % k;
      const action = step === 0 ? 'enter_root' : cycleActions[idx];
      const rec = graph.recordTransition(sid, {
        lane: 'browser',
        fingerprint: cycleStates[idx],
        action,
      });
      assert.equal(rec.cycleDetected, null, `k=${k} must not false-trigger at step ${step + 1}/${2 * k}`);
    }

    // Final step completes 2 full passes of period k
    const finalIdx = (2 * k - 1) % k;
    const finalRec = graph.recordTransition(sid, {
      lane: 'browser',
      fingerprint: cycleStates[finalIdx],
      action: cycleActions[finalIdx],
    });
    assert.ok(finalRec.cycleDetected, `k=${k} cycle must be detected at step ${2 * k}`);
    assert.equal(finalRec.cycleDetected.period, k);
    assert.deepEqual(finalRec.cycleDetected.states, cycleStates);
    assert.deepEqual(finalRec.cycleDetected.actions, cycleActions);
    assert.equal(finalRec.cycleDetected.zeroProgress, true);
    assert.ok(finalRec.cycleDetected.advice.includes(`${k}-step`));
  }
});

test('StateGraph NEVER false-positives as a cycle on productive progression (pagination, business delta, URL advance, write, different actions, self-loop)', () => {
  const graph = createStateGraph();

  // 1. Pagination alternating list <-> detail while businessFingerprint advances
  const paginationSteps = [
    { fingerprint: 'list_view', businessFingerprint: 'page=1;rows=1..10', action: 'open_list' },
    { fingerprint: 'detail_view', businessFingerprint: 'item=101', action: 'open_row' },
    { fingerprint: 'list_view', businessFingerprint: 'page=2;rows=11..20', action: 'back_and_next' },
    { fingerprint: 'detail_view', businessFingerprint: 'item=201', action: 'open_row' },
    { fingerprint: 'list_view', businessFingerprint: 'page=3;rows=21..30', action: 'back_and_next' },
    { fingerprint: 'detail_view', businessFingerprint: 'item=301', action: 'open_row' },
  ];
  for (const step of paginationSteps) {
    const rec = graph.recordTransition('prod-pagination', { lane: 'browser', ...step });
    assert.equal(rec.cycleDetected, null, 'Advancing businessFingerprint during pagination must NEVER trigger cycle');
  }
  assert.equal(graph.detectCycle('prod-pagination'), null);

  // 2. Pagination with advancing URL query params (?page=1 -> ?page=2) even if template fingerprint matches
  const urlPagSteps = [
    { fingerprint: 'tpl_list', url: 'https://shop.example.org/items?page=1', action: 'load' },
    { fingerprint: 'tpl_filter', url: 'https://shop.example.org/items?page=1&sort=asc', action: 'toggle_sort' },
    { fingerprint: 'tpl_list', url: 'https://shop.example.org/items?page=2', action: 'next_page' },
    { fingerprint: 'tpl_filter', url: 'https://shop.example.org/items?page=2&sort=asc', action: 'toggle_sort' },
  ];
  for (const step of urlPagSteps) {
    const rec = graph.recordTransition('prod-url', { lane: 'browser', ...step });
    assert.equal(rec.cycleDetected, null, 'Advancing URL query pagination must NEVER trigger cycle');
  }

  // 3. Explicit confirmed business/value delta inside repeated shell states
  graph.recordTransition('prod-delta', { lane: 'browser', fingerprint: 'A', action: 'act_a' });
  graph.recordTransition('prod-delta', { lane: 'browser', fingerprint: 'B', action: 'act_b' });
  graph.recordTransition('prod-delta', { lane: 'browser', fingerprint: 'A', action: 'act_a', businessDelta: true });
  const deltaRec = graph.recordTransition('prod-delta', { lane: 'browser', fingerprint: 'B', action: 'act_b' });
  assert.equal(deltaRec.cycleDetected, null, 'Confirmed businessDelta must prevent cycle false positive');

  // 4. Irreversible action inside the window means real side effect occurred (not zero-progress)
  graph.recordTransition('prod-write', { lane: 'browser', fingerprint: 'A', action: 'open' });
  graph.recordTransition('prod-write', { lane: 'browser', fingerprint: 'B', action: 'submit_batch', irreversible: true });
  graph.recordTransition('prod-write', { lane: 'browser', fingerprint: 'A', action: 'return_form' });
  const writeRec = graph.recordTransition('prod-write', { lane: 'browser', fingerprint: 'B', action: 'submit_batch', irreversible: true });
  assert.equal(writeRec.cycleDetected, null, 'Irreversible writes must not be classified as zero-progress cycle');

  // 5. Same state revisit with DIFFERENT action sequence (trying a new strategy)
  graph.recordTransition('prod-alt-act', { lane: 'browser', fingerprint: 'A', action: 'open' });
  graph.recordTransition('prod-alt-act', { lane: 'browser', fingerprint: 'B', action: 'click_tab_1' });
  graph.recordTransition('prod-alt-act', { lane: 'browser', fingerprint: 'A', action: 'back' });
  const altActRec = graph.recordTransition('prod-alt-act', { lane: 'browser', fingerprint: 'B', action: 'click_tab_2' });
  assert.equal(altActRec.cycleDetected, null, 'Trying a different action from A must not trigger cycle');

  // 6. Degenerate k=1 self-loop A -> A -> A -> A must NOT false-positive as k=2 cycle
  for (let i = 0; i < 6; i++) {
    const rec = graph.recordTransition('self-loop', { lane: 'browser', fingerprint: 'same_A', action: 'click_noop' });
    assert.equal(rec.cycleDetected, null, 'k=1 self-loop must not masquerade as k>=2 cycle');
  }
});

// ============================================================================
// 2. Forward isDeadEnd(stateSig, actionSig) Guard & Clean State-Advance Reset
// ============================================================================

test('Forward isDeadEnd(stateSig, actionSig) marks dead ends after >=2 failures/noVisibleEffect and resets cleanly on state/business advance', () => {
  let nowMs = 1_000_000;
  const graph = createStateGraph({ deadEndTtlMs: 30_000, now: () => nowMs });

  // Initial state on default session (2-arg forward API)
  graph.recordTransition({ lane: 'browser', fingerprint: 'fp_checkout', action: 'open_checkout' });
  assert.deepEqual(graph.isDeadEnd('fp_checkout', 'click:apply_coupon'), {
    deadEnd: false,
    count: 0,
    reason: null,
    alternativeHint: null,
  });

  // 1st noVisibleEffect -> count=1, still allowed for one retry (deadEnd: false)
  const fail1 = graph.recordTransition({
    lane: 'browser',
    fingerprint: 'fp_checkout',
    action: 'click',
    targetKey: 'apply_coupon',
    noVisibleEffect: true,
    dedupeIfUnchanged: true,
  });
  assert.equal(fail1.deadEndMarked, undefined);
  const check1 = graph.isDeadEnd('fp_checkout', 'click:apply_coupon');
  assert.equal(check1.deadEnd, false);
  assert.equal(check1.count, 1);
  assert.equal(check1.reason, 'noVisibleEffect');
  assert.equal(check1.alternativeHint, null);

  // 2nd noVisibleEffect -> reaches threshold >=2 -> marked deadEnd: true!
  const fail2 = graph.recordTransition({
    lane: 'browser',
    fingerprint: 'fp_checkout',
    action: 'click',
    targetKey: 'apply_coupon',
    noVisibleEffect: true,
    dedupeIfUnchanged: true,
  });
  assert.ok(fail2.deadEndMarked, '2nd noVisibleEffect must emit deadEndMarked');
  assert.equal(fail2.deadEndMarked.count, 2);
  const check2 = graph.isDeadEnd('fp_checkout', 'click:apply_coupon');
  assert.equal(check2.deadEnd, true);
  assert.equal(check2.count, 2);
  assert.equal(check2.reason, 'noVisibleEffect');
  assert.ok(typeof check2.alternativeHint === 'string' && check2.alternativeHint.length > 10);

  // Different action on same state is NOT blocked
  assert.equal(graph.isDeadEnd('fp_checkout', 'click:edit_address').deadEnd, false);

  // Genuine state change (new page/document fingerprint) auto-clears old dead-end marks!
  graph.recordTransition({ lane: 'browser', fingerprint: 'fp_cart_updated', action: 'click:edit_address' });
  assert.deepEqual(graph.isDeadEnd('fp_checkout', 'click:apply_coupon'), {
    deadEnd: false,
    count: 0,
    reason: null,
    alternativeHint: null,
  });

  // Later legitimate return to fp_checkout is NEVER blocked by stale marks
  graph.recordTransition({ lane: 'browser', fingerprint: 'fp_checkout', action: 'return_checkout' });
  assert.equal(graph.isDeadEnd('fp_checkout', 'click:apply_coupon').deadEnd, false);

  // Same stateSig but advancing businessFingerprint also cleanly clears dead-end marks
  graph.recordTransition('biz-sess', {
    lane: 'browser',
    fingerprint: 'fp_table',
    businessFingerprint: 'rows_v1',
    action: 'click:export',
    failed: true,
    error: 'BUTTON_DISABLED',
  });
  graph.recordTransition('biz-sess', {
    lane: 'browser',
    fingerprint: 'fp_table',
    businessFingerprint: 'rows_v1',
    action: 'click:export',
    failed: true,
    error: 'BUTTON_DISABLED',
  });
  const blockedBiz = graph.isDeadEnd('biz-sess', 'fp_table', 'click:export');
  assert.equal(blockedBiz.deadEnd, true);
  assert.equal(blockedBiz.count, 2);
  assert.equal(blockedBiz.reason, 'BUTTON_DISABLED');

  // Business data changes (rows_v1 -> rows_v2) -> clears dead-end so retry works
  graph.recordTransition('biz-sess', {
    lane: 'browser',
    fingerprint: 'fp_table',
    businessFingerprint: 'rows_v2',
    action: 'select_row',
  });
  assert.equal(graph.isDeadEnd('biz-sess', 'fp_table', 'click:export').deadEnd, false);

  // TTL auto-expiry test with deterministic clock
  graph.markDeadEnd('ttl-sess', 'fp_dialog', 'click:retry', 'timeout');
  assert.equal(graph.isDeadEnd('ttl-sess', 'fp_dialog', 'click:retry').deadEnd, true);
  nowMs += 30_001;
  assert.deepEqual(graph.isDeadEnd('ttl-sess', 'fp_dialog', 'click:retry'), {
    deadEnd: false,
    count: 0,
    reason: null,
    alternativeHint: null,
  });
});

test('Detected k-cycle automatically feeds forward isDeadEnd() and clears cleanly upon escaping the cycle', () => {
  const graph = createStateGraph();
  const sid = 'cycle-deadend-sess';

  graph.recordTransition(sid, { lane: 'browser', fingerprint: 'A', action: 'enter' });
  graph.recordTransition(sid, { lane: 'browser', fingerprint: 'B', action: 'open_modal' });
  graph.recordTransition(sid, { lane: 'browser', fingerprint: 'A', action: 'dismiss_modal' });
  const cyc = graph.recordTransition(sid, { lane: 'browser', fingerprint: 'B', action: 'open_modal' });
  assert.equal(cyc.cycleDetected?.period, 2);

  // Both cycle edges (A --open_modal--> B) and (B --dismiss_modal--> A) are now marked dead-end
  const edgeAB = graph.isDeadEnd(sid, 'A', 'open_modal');
  const edgeBA = graph.isDeadEnd(sid, 'B', 'dismiss_modal');
  assert.equal(edgeAB.deadEnd, true);
  assert.equal(edgeAB.reason, 'k_cycle_period_2');
  assert.ok(edgeAB.alternativeHint.includes('2-step'));
  assert.equal(edgeBA.deadEnd, true);
  assert.equal(edgeBA.reason, 'k_cycle_period_2');

  // Session isolation: another session must NOT see cycle or dead-ends from sid
  assert.equal(graph.detectCycle('other-sess'), null);
  assert.equal(graph.isDeadEnd('other-sess', 'A', 'open_modal').deadEnd, false);

  // Legacy node-id API remains 100% strict boolean compatible
  const legacyRes = graph.markDeadEnd(sid, cyc.stateId, 'manual_prune');
  assert.equal(legacyRes.ok, true);
  assert.equal(graph.isDeadEnd(sid, cyc.stateId), true);
  assert.equal(graph.isDeadEnd(sid, 'st_1'), false);

  // Escaping the cycle to a genuinely new state C clears forward dead-end marks
  const escaped = graph.recordTransition(sid, { lane: 'browser', fingerprint: 'C', action: 'navigate_settings' });
  assert.equal(escaped.cycleDetected, null);
  assert.equal(graph.isDeadEnd(sid, 'A', 'open_modal').deadEnd, false);
  assert.equal(graph.isDeadEnd(sid, 'B', 'dismiss_modal').deadEnd, false);
});

// ============================================================================
// 3. WALT/Skim Recipe Warm-Start Fallback & Lazy Imports (mcp/recipe-store.mjs)
// ============================================================================

test('evaluateRecipeExtraction and buildRecipeWarmStartFallback return warm-start payload on DOM miss with open loaded tab', () => {
  const listStep = {
    type: 'extract',
    mode: 'list',
    containerSelector: 'li.mw-search-result',
    selectorBundle: {
      version: 1,
      entries: [
        { strategy: 'css', expr: 'li.mw-search-result', score: 82 },
        { strategy: 'css', expr: 'ul.mw-search-results > li', score: 76 },
      ],
    },
    fields: {
      title: { selector: '.mw-search-result-heading a', attr: 'text', required: true },
      url: { selector: '.mw-search-result-heading a', attr: 'href', sameOriginOnly: true },
    },
  };

  // 1. Extraction miss (extractedCount === 0) on an already-open loaded tab -> warmStartFallback: true
  const missList = evaluateRecipeExtraction(
    listStep,
    { containerCount: 0, data: [] },
    {
      site: 'wikipedia-summary',
      command: 'search',
      tabKey: 't_wiki_42',
      currentUrl: 'https://en.wikipedia.org/w/index.php?search=Transformer&token=SUPER_SECRET_JWT_12345',
      matchedSteps: [
        { step: 1, type: 'navigate', ok: true },
        { step: 2, type: 'wait_for', ok: true },
      ],
      failedAtStep: 3,
      liveOutline: 'Heading: Search results\nMain: New redesigned result cards\nLink: Transformer (deep learning architecture)',
    },
  );
  assert.equal(missList.ok, false);
  assert.equal(missList.warmStartFallback, true);
  assert.equal(missList.reason, 'RECIPE_EXTRACT_EMPTY');
  assert.equal(missList.tabKey, 't_wiki_42');
  assert.ok(missList.currentUrl.startsWith('https://en.wikipedia.org/w/index.php?search=Transformer'));
  assert.equal(missList.currentUrl.includes('SUPER_SECRET_JWT_12345'), false, 'Sensitive URL param must be redacted');
  assert.equal(missList.matchedSteps.length, 2);
  assert.equal(missList.failedAtStep, 3);
  assert.equal(missList.extractedCount, 0);
  assert.ok(missList.compactOutlineHint.includes('New redesigned result cards'));
  assert.ok(missList.compactOutlineHint.length <= RECIPE_WARM_START_MAX_OUTLINE_CHARS);
  assert.ok(missList.advice.includes('t_wiki_42') && /do NOT reopen/i.test(missList.advice));
  assert.equal(missList.preserveTab, true);
  assert.equal(missList.skipReopen, true);
  assert.equal(missList.recommendedNextAction.browserTab, 't_wiki_42');

  // 2. Required field missing (single mode) on loaded tab -> warmStartFallback: true with missingFields
  const singleStep = {
    type: 'extract',
    mode: 'single',
    containerSelector: '#product-card',
    fields: {
      title: { selector: 'h1', attr: 'text', required: true },
      price: { selector: '.price-tag', attr: 'text', required: true },
    },
  };
  const missReq = evaluateRecipeExtraction(
    singleStep,
    { containerCount: 1, data: { title: 'Widget Pro', price: '' } },
    {
      site: 'shop-meta',
      command: 'detail',
      tabKey: 't_shop_9',
      currentUrl: 'https://shop.example.org/catalog/widget-pro',
      failedAtStep: 2,
      pageTitle: 'Widget Pro - Catalog',
      headings: ['Widget Pro', 'Specifications'],
    },
  );
  assert.equal(missReq.ok, false);
  assert.equal(missReq.warmStartFallback, true);
  assert.equal(missReq.reason, 'RECIPE_REQUIRED_FIELD_MISSING');
  assert.deepEqual(missReq.missingFields, ['price']);
  assert.equal(missReq.tabKey, 't_shop_9');
  assert.equal(missReq.currentUrl, 'https://shop.example.org/catalog/widget-pro');
  assert.equal(missReq.failedAtStep, 2);
  assert.equal(missReq.matchedSteps.length, 1);
  assert.ok(missReq.compactOutlineHint.includes('Widget Pro'));
  assert.ok(missReq.advice.includes('price'));

  // 3. Valid extraction hit -> ok: true, warmStartFallback: false
  const hit = evaluateRecipeExtraction(singleStep, {
    containerCount: 1,
    data: { title: 'Widget Pro', price: '$49' },
  }, { tabKey: 't_shop_9', currentUrl: 'https://shop.example.org/catalog/widget-pro' });
  assert.equal(hit.ok, true);
  assert.equal(hit.warmStartFallback, false);
  assert.equal(hit.extractedCount, 1);
  assert.deepEqual(hit.missingFields, []);

  // 4. Unloaded / blank / closed tab -> warmStartFallback: false (honest negative)
  const closedTab = buildRecipeWarmStartFallback({
    tabKey: 't_dead',
    currentUrl: 'https://en.wikipedia.org/wiki/Node',
    tabClosed: true,
    failedAtStep: 3,
  });
  assert.equal(closedTab.ok, false);
  assert.equal(closedTab.warmStartFallback, false);

  const blankTab = buildRecipeWarmStartFallback({
    tabKey: 't_blank',
    currentUrl: 'about:blank',
    failedAtStep: 3,
  });
  assert.equal(blankTab.ok, false);
  assert.equal(blankTab.warmStartFallback, false);

  // 5. Compact outline truncation & token redaction
  const longOutline = `Header eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc12345.sig67890 ${'item '.repeat(250)}`;
  const hint = summarizeCompactOutlineHint(longOutline, { maxChars: 180 });
  assert.ok(hint.length <= 180);
  assert.equal(hint.includes('eyJhbGci'), false, 'JWT in outline hint must be redacted');
  assert.equal(sanitizeRecipeCurrentUrl('https://example.org/a?q=ok&api_key=SECRET'), 'https://example.org/a?q=ok&api_key=[redacted]');
});

test('dryRunRecipe returns warm-start fallback payload on live extraction miss while preserving precondition/invalidation precedence', async () => {
  const wikiManifest = EMBEDDED_BUILTIN_RECIPES.find((r) => r.site === 'wikipedia-summary');
  assert.ok(wikiManifest, 'wikipedia-summary builtin recipe must exist');

  // 1. Live probe shows page loaded on t_warm_1, but DOM changed so extract missed (extractedCount === 0)
  const dryFallback = await dryRunRecipe(
    wikiManifest,
    { query: 'State graph' },
    {
      command: 'search',
      probeFn: async ({ previewUrls }) => ({
        tabKey: 't_warm_1',
        currentUrl: previewUrls[0],
        pageLoaded: true,
        extractedCount: 0,
        liveOutline: 'Main: Wikipedia Search\nList: 12 new semantic result cards\nFirst: State diagram',
      }),
    },
  );
  assert.equal(dryFallback.ok, false);
  assert.equal(dryFallback.dryRun, true);
  assert.equal(dryFallback.warmStartFallback, true);
  assert.equal(dryFallback.reason, 'RECIPE_EXTRACT_EMPTY');
  assert.equal(dryFallback.tabKey, 't_warm_1');
  assert.ok(dryFallback.currentUrl.startsWith('https://en.wikipedia.org/w/index.php'));
  assert.equal(dryFallback.matchedSteps.length, 2);
  assert.equal(dryFallback.failedAtStep, 3);
  assert.equal(dryFallback.extractedCount, 0);
  assert.ok(dryFallback.compactOutlineHint.includes('12 new semantic result cards'));
  assert.ok(dryFallback.advice.includes('t_warm_1'));
  assert.equal(dryFallback.preserveTab, true);
  assert.equal(dryFallback.skipReopen, true);
  assert.equal(dryFallback.steps[2].ok, false);
  assert.equal(dryFallback.steps[2].warmStartFallback, true);

  // 2. Live probe shows extraction succeeded -> ok: true, no warmStartFallback
  const dryOk = await dryRunRecipe(
    wikiManifest,
    { query: 'State graph' },
    {
      command: 'search',
      probeFn: async ({ previewUrls }) => ({
        tabKey: 't_warm_1',
        currentUrl: previewUrls[0],
        extractedCount: 5,
      }),
    },
  );
  assert.equal(dryOk.ok, true);
  assert.equal(dryOk.warmStartFallback, undefined);

  // 3. Security/precondition blocks (LOGIN_REQUIRED / RATE_LIMITED) take precedence over warm-start
  const dryBlocked = await dryRunRecipe(
    wikiManifest,
    { query: 'State graph' },
    {
      command: 'search',
      probeFn: async ({ previewUrls }) => ({
        tabKey: 't_warm_1',
        currentUrl: previewUrls[0],
        text: 'Too Many Requests - please slow down',
        extractedCount: 0,
      }),
    },
  );
  assert.equal(dryBlocked.ok, false);
  assert.equal(dryBlocked.preconditions.blockedReason, 'RATE_LIMITED_OR_BLOCKED');
  assert.equal(dryBlocked.warmStartFallback, undefined);
});

test('mcp/recipe-store.mjs lazily imports heavy experience, experience-learner, and learned-index modules (I4-R4 #4)', async () => {
  const src = await readFile(path.join(repoRoot, 'mcp', 'recipe-store.mjs'), 'utf8');
  assert.doesNotMatch(
    src,
    /^\s*import\s+[\s\S]*?from\s+['"]\.\/experience\.mjs['"]/m,
    'experience.mjs must be lazy-loaded, not statically imported at top level',
  );
  assert.doesNotMatch(
    src,
    /^\s*import\s+[\s\S]*?from\s+['"]\.\/experience-learner\.mjs['"]/m,
    'experience-learner.mjs must be lazy-loaded, not statically imported at top level',
  );
  assert.doesNotMatch(
    src,
    /^\s*import\s+[\s\S]*?from\s+['"]\.\/learned-index\.mjs['"]/m,
    'learned-index.mjs must be lazy-loaded, not statically imported at top level',
  );
  assert.match(src, /import\(\s*['"]\.\/experience\.mjs['"]\s*\)/);
  assert.match(src, /import\(\s*['"]\.\/experience-learner\.mjs['"]\s*\)/);
  assert.match(src, /import\(\s*['"]\.\/learned-index\.mjs['"]\s*\)/);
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
  console.error(`${failed}/${tests.length} v7-iter4-w08-stategraph-recipe tests failed.`);
  process.exit(1);
}
console.log(`ALL ${tests.length}/${tests.length} v7-iter4-w08-stategraph-recipe tests passed.`);
