import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  buildSelectorBundle,
  classifyInputPii,
  compressRecordedSteps,
  isImeComposingEvent,
  scoreSelectorStability
} from '../mcp/selector-bundle.mjs';
import {
  appendDriftLog,
  assembleSafeQueryUrl,
  attemptReadOnlySelfHeal,
  classifyStepSafety,
  dismissDriftEntry,
  readDriftLogs,
  validateTargetTextParam
} from '../mcp/workflow-healing.mjs';

const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-sel-heal-'));

try {
  // -------------------------------------------------------------------------
  // 1. IME composition filtering
  // -------------------------------------------------------------------------
  {
    assert.equal(isImeComposingEvent({ isComposing: true, key: 'Enter' }, 0, 1000), true);
    assert.equal(isImeComposingEvent({ keyCode: 229, key: 'Enter' }, 0, 1000), true);
    assert.equal(isImeComposingEvent({ which: 229, key: 'a' }, 0, 1000), true);
    assert.equal(isImeComposingEvent({ key: 'Process' }, 0, 1000), true);
    // Trailing Enter within 40ms of compositionend must be suppressed
    assert.equal(isImeComposingEvent({ key: 'Enter', isComposing: false, keyCode: 13 }, 1000, 1000), true);
    assert.equal(isImeComposingEvent({ key: 'Enter', isComposing: false, keyCode: 13 }, 1000, 1020), true);
    assert.equal(isImeComposingEvent({ key: 'Enter', isComposing: false, keyCode: 13 }, 1000, 1040), true);
    // Enter after 40ms window is a real user Enter
    assert.equal(isImeComposingEvent({ key: 'Enter', isComposing: false, keyCode: 13 }, 1000, 1041), false);
    assert.equal(isImeComposingEvent({ key: 'Enter', isComposing: false, keyCode: 13 }, 0, 5000), false);
    // Non-Enter key right after compositionend is not suppressed
    assert.equal(isImeComposingEvent({ key: 'Tab', isComposing: false, keyCode: 9 }, 1000, 1010), false);
    assert.equal(isImeComposingEvent(null, 1000, 1010), false);
  }

  // -------------------------------------------------------------------------
  // 2. Selector stability scoring & dynamic hash penalties
  // -------------------------------------------------------------------------
  {
    const sTestAttr = scoreSelectorStability({ strategy: 'testAttr', expr: '[data-testid="submit-order"]', unique: true });
    const sAria = scoreSelectorStability({ strategy: 'aria', expr: 'aria/Submit Order[role="button"]', unique: true });
    const sStableId = scoreSelectorStability({ strategy: 'stableId', expr: '#submit-order-btn', unique: true });
    const sPierce = scoreSelectorStability({ strategy: 'pierce', expr: 'pierce/app-shell >>> button.primary', unique: true });
    const sCss = scoreSelectorStability({ strategy: 'css', expr: 'form.checkout > button.primary-submit', unique: true });
    const sXpath = scoreSelectorStability({ strategy: 'xpath', expr: 'xpath///form[@name="checkout"]//button[@type="submit"]', unique: true });
    const sText = scoreSelectorStability({ strategy: 'text', expr: 'text=Submit', unique: true });

    assert.ok(sTestAttr.score > sAria.score, `testAttr (${sTestAttr.score}) > aria (${sAria.score})`);
    assert.ok(sAria.score > sStableId.score, `aria (${sAria.score}) > stableId (${sStableId.score})`);
    assert.ok(sStableId.score > sPierce.score, `stableId (${sStableId.score}) > pierce (${sPierce.score})`);
    assert.ok(sPierce.score > sCss.score, `pierce (${sPierce.score}) > css (${sCss.score})`);
    assert.ok(sCss.score > sXpath.score, `css (${sCss.score}) > xpath (${sXpath.score})`);
    assert.ok(sXpath.score > sText.score, `xpath (${sXpath.score}) > text (${sText.score})`);
    assert.ok(sTestAttr.score >= 90 && sTestAttr.score <= 100);
    assert.ok(sText.score >= 0 && sText.score <= 100);

    // Dynamic IDs heavily penalized
    const sRadixId = scoreSelectorStability({ strategy: 'id', expr: '#radix-:r1a:', unique: true });
    assert.ok(sRadixId.score <= 25, `radix ID must be heavily penalized, got ${sRadixId.score}`);
    assert.ok(sRadixId.volatileFlags.includes('dynamic_id'));
    assert.equal(sRadixId.stability, 'fragile');

    const sMuiId = scoreSelectorStability({ strategy: 'id', expr: '#mui-49281', unique: true });
    assert.ok(sMuiId.score <= 25);
    assert.ok(sMuiId.volatileFlags.includes('dynamic_id'));

    // CSS-in-JS & Tailwind arbitrary / long hex & base36 hashed classes heavily penalized
    const hashedSelectors = [
      'button.css-1a2b3c',
      'div.sc-bdVaJa > button',
      'button.card-9f8e7d6c5b',
      'div.panel_k9m2p7q4x1 > a',
      'button.bg-\\[#123456\\].px-4.py-2.text-sm'
    ];
    for (const expr of hashedSelectors) {
      const scored = scoreSelectorStability({ strategy: 'css', expr, unique: true });
      assert.ok(scored.score < 55, `Expected fragile score (<55) for "${expr}", got ${scored.score}`);
      assert.equal(scored.stability, 'fragile', `Expected fragile stability for "${expr}"`);
      assert.ok(
        scored.volatileFlags.includes('hashed_class') || scored.volatileFlags.includes('tailwind_utility'),
        `Expected hashed_class/tailwind_utility flag for "${expr}", got ${JSON.stringify(scored.volatileFlags)}`
      );
    }

    // Non-unique selector gets penalized
    const nonUnique = scoreSelectorStability({ strategy: 'testAttr', expr: '[data-testid="row-btn"]', unique: false });
    assert.ok(nonUnique.score < sTestAttr.score - 30);
    assert.ok(nonUnique.volatileFlags.includes('non_unique'));
  }

  // -------------------------------------------------------------------------
  // 3. buildSelectorBundle (5D sorted, expr-only zero .value, stability tier)
  // -------------------------------------------------------------------------
  {
    const bundle = buildSelectorBundle([
      { strategy: 'text', expr: 'text=提交', unique: true },
      { strategy: 'css', expr: 'div.css-1a2b3c > button:nth-of-type(2)', unique: true },
      { strategy: 'xpath', expr: 'xpath///form[@name="claim"]//button[@type="submit"]', unique: true },
      { strategy: 'testAttr', expr: '[data-testid="claim-submit"]', unique: true },
      { strategy: 'aria', expr: 'aria/提交[role="button"]', unique: true },
      { strategy: 'id', expr: '#claim-submit', unique: true },
      { strategy: 'pierce', expr: 'pierce/claim-app >>> button.submit', unique: true }
    ]);

    assert.equal(bundle.version, 1);
    assert.equal(bundle.stability, 'high');
    assert.equal(bundle.fragile, false);
    assert.equal(bundle.inShadowDom, true);
    assert.ok(bundle.shadowDepth >= 1);
    assert.ok(bundle.entries.length <= 6 && bundle.entries.length >= 5);
    assert.equal(bundle.entries[0].strategy, 'testAttr');
    assert.equal(bundle.entries[0].expr, '[data-testid="claim-submit"]');
    // Verify strictly descending score order and zero `value` fields
    for (let i = 0; i < bundle.entries.length; i++) {
      const entry = bundle.entries[i];
      assert.equal(typeof entry.expr, 'string');
      assert.equal(Object.hasOwn(entry, 'value'), false, 'SelectorBundle entry MUST NOT have a value property');
      if (i > 0) {
        assert.ok(bundle.entries[i - 1].score >= entry.score, 'Entries must be sorted descending by score');
      }
    }
    assert.doesNotMatch(JSON.stringify(bundle), /"value"\s*:/);

    // Medium stability bundle
    const mediumBundle = buildSelectorBundle([
      { strategy: 'css', expr: 'form.search-bar > button.search-btn', unique: true }
    ]);
    assert.equal(mediumBundle.stability, 'medium');
    assert.equal(mediumBundle.fragile, false);

    // Fragile bundle
    const fragileBundle = buildSelectorBundle([
      { strategy: 'css', expr: 'div.sc-bdVaJa > div:nth-of-type(3) > button:nth-of-type(2)', unique: true },
      { strategy: 'id', expr: '#radix-:r99:', unique: true }
    ]);
    assert.equal(fragileBundle.stability, 'fragile');
    assert.equal(fragileBundle.fragile, true);
    assert.ok(fragileBundle.bestScore < 55);
  }

  // -------------------------------------------------------------------------
  // 4. compressRecordedSteps (all 5 deterministic compression rules)
  // -------------------------------------------------------------------------
  {
    const rawSteps = [
      // Rule 4: noop & blank static click eliminated
      { type: 'noop', timestamp: 100 },
      { type: 'click', selector: 'body', noiseClick: true, expectedRoute: 'https://app.test/form', timestamp: 150 },
      // Rule 2: repeated focus & blur denoised
      { type: 'focus', selector: '#query', expectedRoute: 'https://app.test/form', timestamp: 200 },
      { type: 'focus', selector: '#query', expectedRoute: 'https://app.test/form', timestamp: 250 },
      { type: 'blur', selector: '#query', expectedRoute: 'https://app.test/form', timestamp: 280 },
      // Rule 1: click + set_value on same target merged, plus consecutive set_value merged with monotonic sensitive
      { type: 'click', selector: '#query', expectedRoute: 'https://app.test/form', isSubmit: false, risky: false, textHint: 'Search', timestamp: 300 },
      { type: 'set_value', selector: '#query', inputKey: 'field_1', expectedRoute: 'https://app.test/form', sensitive: false, timestamp: 500 },
      { type: 'set_value', selector: '#query', inputKey: 'field_2', expectedRoute: 'https://app.test/form', sensitive: true, timestamp: 700 },
      // Rule 3: adjacent same-direction micro-scrolls merged, opposite direction kept, zero-delta dropped
      { type: 'scroll', selector: 'window', deltaX: 0, deltaY: 120, expectedRoute: 'https://app.test/form', timestamp: 1000 },
      { type: 'scroll', selector: 'window', deltaX: 0, deltaY: 180, expectedRoute: 'https://app.test/form', timestamp: 1200 },
      { type: 'scroll', selector: 'window', deltaX: 0, deltaY: -90, expectedRoute: 'https://app.test/form', timestamp: 1400 },
      { type: 'scroll', selector: 'window', deltaX: 0, deltaY: 0, expectedRoute: 'https://app.test/form', timestamp: 1500 },
      // Rule 5: rapid duplicate clicks debounced (<=350ms), detail=2 merges to clickCount=2
      { type: 'click', selector: '#open-item', expectedRoute: 'https://app.test/form', risky: false, timestamp: 2000 },
      { type: 'click', selector: '#open-item', expectedRoute: 'https://app.test/form', detail: 2, risky: true, riskReason: 'interactive_click', timestamp: 2200 },
      // Separate click > 350ms later is NOT debounced
      { type: 'click', selector: '#open-item', expectedRoute: 'https://app.test/form', risky: true, riskReason: 'interactive_click', timestamp: 3500 },
      // Submit click followed by set_value must NOT be dropped!
      { type: 'click', selector: '#submit-btn', expectedRoute: 'https://app.test/form', isSubmit: true, risky: true, riskReason: 'submit_button', timestamp: 4000 },
      { type: 'set_value', selector: '#submit-btn', inputKey: 'field_3', expectedRoute: 'https://app.test/form', timestamp: 4100 }
    ];

    const compressed = compressRecordedSteps(rawSteps);
    // Noop, noiseClick, blur, redundant focus before set_value all removed
    assert.equal(compressed.some((s) => s.type === 'noop' || s.type === 'blur' || s.noiseClick), false);
    assert.equal(compressed.some((s) => s.type === 'focus' && s.selector === '#query'), false);

    // Merged set_value for #query keeps first inputKey and sensitive === true
    const queryInputs = compressed.filter((s) => s.type === 'set_value' && s.selector === '#query');
    assert.equal(queryInputs.length, 1);
    assert.equal(queryInputs[0].inputKey, 'field_1');
    assert.equal(queryInputs[0].sensitive, true);
    assert.equal(compressed.some((s) => s.type === 'click' && s.selector === '#query'), false);

    // Scrolls: two +Y merged to +300, one -90 kept separate, zero scroll removed
    const scrolls = compressed.filter((s) => s.type === 'scroll');
    assert.equal(scrolls.length, 2);
    assert.equal(scrolls[0].deltaY, 300);
    assert.equal(scrolls[1].deltaY, -90);

    // Debounced clicks on #open-item: first two became 1 double-click with risky=true, third stayed separate
    const itemClicks = compressed.filter((s) => s.type === 'click' && s.selector === '#open-item');
    assert.equal(itemClicks.length, 2);
    assert.equal(itemClicks[0].clickCount, 2);
    assert.equal(itemClicks[0].risky, true);

    // Submit click preserved
    assert.equal(compressed.some((s) => s.type === 'click' && s.selector === '#submit-btn' && s.isSubmit === true), true);
  }

  // -------------------------------------------------------------------------
  // 5. classifyInputPii (Tier A credentials/Luhn/ID card, Tier B email/phone, none)
  // -------------------------------------------------------------------------
  {
    const pw = classifyInputPii({ inputType: 'password', name: 'pass' });
    assert.equal(pw.tier, 'A');
    assert.equal(pw.structuralOnly, true);
    assert.equal(pw.requireBarrier, true);

    const otp = classifyInputPii({ autocomplete: 'one-time-code', ariaLabel: '短信验证码' });
    assert.equal(otp.tier, 'A');
    assert.equal(otp.structuralOnly, true);
    assert.equal(otp.requireBarrier, true);

    // Valid Luhn card number (4111-1111-1111-1111)
    const card = classifyInputPii({ labelHint: '卡号 4111-1111-1111-1111' });
    assert.equal(card.tier, 'A');
    assert.equal(card.structuralOnly, true);
    assert.equal(card.requireBarrier, true);

    // Valid Luhn without keyword
    const rawCard = classifyInputPii({ sampleText: '4242 4242 4242 4242' });
    assert.equal(rawCard.tier, 'A');
    assert.equal(rawCard.requireBarrier, true);

    // Invalid Luhn (4242424242424243 fails Luhn) without sensitive keywords -> none
    const notCard = classifyInputPii({ sampleText: 'order 4242424242424243' });
    assert.equal(notCard.tier, 'none');

    // Valid 18-digit Chinese ID card (11010519491231002X -> valid GB 11643-1999 checksum)
    const cnId = classifyInputPii({ sampleText: '11010519491231002X' });
    assert.equal(cnId.tier, 'A');
    assert.equal(cnId.structuralOnly, true);
    assert.equal(cnId.requireBarrier, true);

    // Invalid checksum 18-digit number -> not misclassified as ID card
    const badCnId = classifyInputPii({ sampleText: '110105194912310029' });
    assert.equal(badCnId.tier, 'none');

    // Tier B: email & phone
    const email = classifyInputPii({ inputType: 'email', name: 'contact_email' });
    assert.equal(email.tier, 'B');
    assert.equal(email.piiMask, 'email');

    const emailByText = classifyInputPii({ placeholder: 'alice@example.org' });
    assert.equal(emailByText.tier, 'B');
    assert.equal(emailByText.piiMask, 'email');

    const phone = classifyInputPii({ inputType: 'tel', name: 'mobile' });
    assert.equal(phone.tier, 'B');
    assert.equal(phone.piiMask, 'phone');

    const phoneByText = classifyInputPii({ labelHint: '13812345678' });
    assert.equal(phoneByText.tier, 'B');
    assert.equal(phoneByText.piiMask, 'phone');

    // Tier A takes precedence over Tier B
    const pwWithEmailHint = classifyInputPii({ inputType: 'password', placeholder: 'alice@example.org' });
    assert.equal(pwWithEmailHint.tier, 'A');

    // Plain field
    const plain = classifyInputPii({ inputType: 'text', name: 'keyword', placeholder: 'Search papers' });
    assert.equal(plain.tier, 'none');
  }

  // -------------------------------------------------------------------------
  // 6. classifyStepSafety (fail-closed readonly_nav vs write_or_risky)
  // -------------------------------------------------------------------------
  {
    assert.equal(classifyStepSafety({ type: 'wait_for', selector: '#results' }), 'readonly_nav');
    assert.equal(classifyStepSafety({ type: 'focus', selector: '#search' }), 'readonly_nav');
    assert.equal(classifyStepSafety({ type: 'navigate', urlTemplate: 'https://arxiv.org/search/', origin: 'https://arxiv.org' }), 'readonly_nav');
    assert.equal(
      classifyStepSafety({ type: 'click', selector: '[data-testid="tab-all"]', actionIntent: 'readonly_nav', risky: false, textHint: 'Overview' }),
      'readonly_nav'
    );

    // Fail-closed defaults & risky overrides
    assert.equal(classifyStepSafety({ type: 'click', selector: '#btn', textHint: 'Next' }), 'write_or_risky');
    assert.equal(classifyStepSafety({ type: 'click', selector: '#btn', actionIntent: 'readonly_nav', risky: true }), 'write_or_risky');
    assert.equal(
      classifyStepSafety({ type: 'click', selector: '#btn', actionIntent: 'readonly_nav', risky: false, textHint: '提交订单' }),
      'write_or_risky'
    );
    assert.equal(classifyStepSafety({ type: 'set_value', selector: '#q', inputKey: 'q' }), 'write_or_risky');
    assert.equal(classifyStepSafety({ type: 'keypress', key: 'Enter' }), 'write_or_risky');
    assert.equal(classifyStepSafety({ type: 'manual_barrier', reason: 'CAPTCHA' }), 'write_or_risky');
    assert.equal(classifyStepSafety(null), 'write_or_risky');
    assert.equal(classifyStepSafety({ type: 'unknown_future_op' }), 'write_or_risky');
  }

  // -------------------------------------------------------------------------
  // 7. attemptReadOnlySelfHeal (strict write block, origin, budget, uniqueness)
  // -------------------------------------------------------------------------
  {
    // H4: Write/risky step MUST NEVER call locateFn and MUST return WORKFLOW_HANDOFF_REQUIRED
    let locateCalls = 0;
    const writeHeal = await attemptReadOnlySelfHeal({
      step: { type: 'click', selector: '#pay-btn', risky: true, riskReason: 'submit_button', origin: 'https://erp.example.test', textHint: '支付' },
      locateFn: async () => {
        locateCalls++;
        return { ok: true, count: 1, matches: [{ backendNodeId: 99, text: '支付' }] };
      },
      tabOrigin: 'https://erp.example.test',
      healBudget: 3
    });
    assert.equal(writeHeal.healed, false);
    assert.equal(writeHeal.code, 'WORKFLOW_HANDOFF_REQUIRED');
    assert.equal(writeHeal.reason, 'write_step_heal_forbidden');
    assert.equal(locateCalls, 0, 'locateFn must NEVER be invoked for write_or_risky steps');

    // Cross-origin blocked before locateFn
    const readonlyStep = {
      type: 'click',
      selector: 'div.tabs > button:nth-of-type(2)',
      actionIntent: 'readonly_nav',
      risky: false,
      origin: 'https://erp.example.test',
      semanticHints: { role: 'tab', textHint: 'Citations', rowText: 'Paper A' }
    };
    const crossOriginHeal = await attemptReadOnlySelfHeal({
      step: readonlyStep,
      locateFn: async () => {
        locateCalls++;
        return { ok: true, count: 1, matches: [{ backendNodeId: 10, row: 'Paper A' }] };
      },
      tabOrigin: 'https://evil.example.test',
      healBudget: 3
    });
    assert.equal(crossOriginHeal.healed, false);
    assert.equal(crossOriginHeal.code, 'WORKFLOW_HANDOFF_REQUIRED');
    assert.equal(crossOriginHeal.reason, 'cross_origin_heal_forbidden');
    assert.equal(locateCalls, 0);

    // Budget exhausted (<=3/round)
    const budgetExhausted = await attemptReadOnlySelfHeal({
      step: readonlyStep,
      locateFn: async () => {
        locateCalls++;
        return { ok: true, count: 1, matches: [{ backendNodeId: 10, row: 'Paper A' }] };
      },
      tabOrigin: 'https://erp.example.test',
      healBudget: 3,
      healedSoFar: 3
    });
    assert.equal(budgetExhausted.healed, false);
    assert.equal(budgetExhausted.code, 'WORKFLOW_HANDOFF_REQUIRED');
    assert.equal(budgetExhausted.reason, 'heal_budget_exhausted');
    assert.equal(locateCalls, 0);

    // Ambiguous (count === 2) -> halt
    const ambiguous = await attemptReadOnlySelfHeal({
      step: readonlyStep,
      locateFn: async () => ({ ok: true, count: 2, matches: [{ backendNodeId: 10, row: 'Paper A' }, { backendNodeId: 11, row: 'Paper A' }] }),
      tabOrigin: 'https://erp.example.test',
      healBudget: 3
    });
    assert.equal(ambiguous.healed, false);
    assert.equal(ambiguous.code, 'WORKFLOW_HANDOFF_REQUIRED');
    assert.equal(ambiguous.reason, 'ambiguous_target');

    // Row identity drift -> halt
    const rowDrift = await attemptReadOnlySelfHeal({
      step: readonlyStep,
      locateFn: async () => ({ ok: true, count: 1, matches: [{ backendNodeId: 10, row: 'Paper B' }] }),
      tabOrigin: 'https://erp.example.test',
      healBudget: 3
    });
    assert.equal(rowDrift.healed, false);
    assert.equal(rowDrift.code, 'WORKFLOW_HANDOFF_REQUIRED');
    assert.equal(rowDrift.reason, 'identity_drift');

    // Live target escalated to risky -> halt
    const liveRisky = await attemptReadOnlySelfHeal({
      step: readonlyStep,
      locateFn: async () => ({ ok: true, count: 1, matches: [{ backendNodeId: 10, row: 'Paper A', text: 'Delete' }] }),
      tabOrigin: 'https://erp.example.test',
      healBudget: 3
    });
    assert.equal(liveRisky.healed, false);
    assert.equal(liveRisky.code, 'WORKFLOW_HANDOFF_REQUIRED');
    assert.equal(liveRisky.reason, 'live_target_risky');

    // Same-origin unique safe hit -> healed: true + driftEntry
    const healed = await attemptReadOnlySelfHeal({
      step: readonlyStep,
      locateFn: async () => ({
        ok: true,
        count: 1,
        matches: [{ backendNodeId: 42, row: 'Paper A', text: 'Citations', suggestedSelector: '[data-testid="tab-citations"]' }]
      }),
      tabOrigin: 'https://erp.example.test',
      healBudget: 3,
      workflowName: 'paper-check',
      workflowDigest: 'a'.repeat(64),
      stepIndex: 2
    });
    assert.equal(healed.healed, true);
    assert.equal(healed.target.backendNodeId, 42);
    assert.ok(healed.driftEntry.driftId.startsWith('drift-'));
    assert.equal(healed.driftEntry.workflowName, 'paper-check');
    assert.equal(healed.driftEntry.stepIndex, 2);
    assert.equal(healed.driftEntry.suggestedSelector, '[data-testid="tab-citations"]');
    assert.equal(healed.driftEntry.status, 'pending');
  }

  // -------------------------------------------------------------------------
  // 8. Drift log sidecar persistence (never mutates signed case-*.md)
  // -------------------------------------------------------------------------
  {
    const signedCaseFile = path.join(tmpRoot, 'case-demo-' + 'b'.repeat(64) + '.md');
    const signedBody = '# Signed workflow\n```json\n{"version":2}\n```\n';
    await writeFile(signedCaseFile, signedBody, 'utf8');
    const beforeHash = createHash('sha256').update(await readFile(signedCaseFile)).digest('hex');

    const e1 = await appendDriftLog(tmpRoot, {
      workflowName: 'wf-alpha',
      workflowDigest: 'a'.repeat(64),
      stepIndex: 1,
      healMethod: 'ax_locate_unique',
      oldSelector: 'div > button:nth-of-type(2)',
      suggestedSelector: '[data-testid="tab-alpha"]',
      suggestedScore: 95
    });
    const e2 = await appendDriftLog(tmpRoot, {
      workflowName: 'wf-beta',
      workflowDigest: 'c'.repeat(64),
      stepIndex: 0,
      healMethod: 'bundle_fallback',
      oldSelector: '.old',
      suggestedSelector: '[data-testid="tab-beta"]',
      suggestedScore: 95
    });

    const alphaLogs = await readDriftLogs(tmpRoot, 'wf-alpha');
    assert.equal(alphaLogs.length, 1);
    assert.equal(alphaLogs[0].driftId, e1.driftId);
    assert.equal(alphaLogs[0].status, 'pending');

    const allLogs = await readDriftLogs(tmpRoot);
    assert.equal(allLogs.length, 2);

    const dismissed = await dismissDriftEntry(tmpRoot, 'wf-alpha', e1.driftId);
    assert.equal(dismissed.updated, true);
    const afterDismiss = await readDriftLogs(tmpRoot, 'wf-alpha');
    assert.equal(afterDismiss[0].status, 'dismissed');

    // Signed case-*.md byte-for-byte intact
    const afterHash = createHash('sha256').update(await readFile(signedCaseFile)).digest('hex');
    assert.equal(afterHash, beforeHash, 'Sidecar drift log MUST NEVER alter signed case-*.md');
    assert.equal(e2.workflowName, 'wf-beta');
  }

  // -------------------------------------------------------------------------
  // 9. assembleSafeQueryUrl & validateTargetTextParam
  // -------------------------------------------------------------------------
  {
    const navStep = {
      type: 'navigate',
      urlTemplate: 'https://arxiv.org/search/',
      origin: 'https://arxiv.org',
      queryParams: [
        { name: 'query', paramKey: 'keyword', required: true, maxLen: 100 },
        { name: 'searchtype', paramKey: 'field', enum: ['all', 'title', 'author'], default: 'all' },
        { name: 'source', literal: 'header' }
      ]
    };

    const url = assembleSafeQueryUrl(navStep, { keyword: 'transformer attention', field: 'title' });
    const parsed = new URL(url);
    assert.equal(parsed.origin, 'https://arxiv.org');
    assert.equal(parsed.pathname, '/search/');
    assert.equal(parsed.searchParams.get('query'), 'transformer attention');
    assert.equal(parsed.searchParams.get('searchtype'), 'title');
    assert.equal(parsed.searchParams.get('source'), 'header');

    // Injection payload is safely percent-encoded into the single parameter; cannot add new params or hash
    const encoded = assembleSafeQueryUrl(navStep, { keyword: 'x&admin=1#evil' });
    const parsedEncoded = new URL(encoded);
    assert.equal(parsedEncoded.origin, 'https://arxiv.org');
    assert.equal(parsedEncoded.pathname, '/search/');
    assert.equal(parsedEncoded.hash, '');
    assert.equal(parsedEncoded.searchParams.has('admin'), false);
    assert.equal(parsedEncoded.searchParams.get('query'), 'x&admin=1#evil');

    // Reject sensitive query param names
    assert.throws(
      () =>
        assembleSafeQueryUrl(
          {
            type: 'navigate',
            urlTemplate: 'https://example.com/search',
            origin: 'https://example.com',
            queryParams: [{ name: 'access_token', paramKey: 'tok', required: true }]
          },
          { tok: 'abc' }
        ),
      /WORKFLOW_QUERY_PARAM_FORBIDDEN/
    );

    // Reject control characters
    assert.throws(() => assembleSafeQueryUrl(navStep, { keyword: 'abc\r\nX-Inject: 1' }), /WORKFLOW_QUERY_PARAM_INVALID/);
    // Reject exceeding maxLen
    assert.throws(() => assembleSafeQueryUrl(navStep, { keyword: 'a'.repeat(101) }), /WORKFLOW_QUERY_PARAM_INVALID/);
    // Reject non-whitelisted enum
    assert.throws(() => assembleSafeQueryUrl(navStep, { keyword: 'ok', field: 'evil_field' }), /WORKFLOW_QUERY_PARAM_INVALID/);
    // Reject mismatched step.origin
    assert.throws(
      () => assembleSafeQueryUrl({ ...navStep, origin: 'https://other.org' }, { keyword: 'ok' }),
      /WORKFLOW_QUERY_PARAM_INVALID/
    );

    // validateTargetTextParam: pure text equality, interactive role whitelist, zero CSS/XPath interpolation
    const clickStep = {
      type: 'click',
      selector: '[data-testid="dept-list"]',
      targetTextParam: {
        paramKey: 'dept',
        scopeSelector: '[data-testid="dept-list"]',
        role: 'option',
        exact: true,
        maxLen: 80
      }
    };
    const injectionPayload = "'], button#delete-all, [title='";
    const validated = validateTargetTextParam(clickStep, { dept: injectionPayload });
    assert.equal(validated.valid, true);
    assert.equal(validated.role, 'option');
    assert.equal(validated.targetText, injectionPayload);
    assert.equal(validated.risky, true);
    assert.equal(validated.matchesNode({ role: 'button', text: 'Delete All', id: 'delete-all' }), false);
    assert.equal(validated.matchesNode({ role: 'option', text: injectionPayload }), true);
    assert.equal(validated.matchesNode({ role: 'div', text: injectionPayload }), false);

    // Non-interactive role rejected
    assert.throws(
      () =>
        validateTargetTextParam(
          { type: 'click', targetTextParam: { paramKey: 'dept', role: 'script', exact: true } },
          { dept: 'Engineering' }
        ),
      /WORKFLOW_TARGET_TEXT_INVALID/
    );

    // Control chars / enum violations rejected
    assert.throws(() => validateTargetTextParam(clickStep, { dept: 'R&D\nDrop' }), /WORKFLOW_TARGET_TEXT_INVALID/);
    assert.throws(
      () =>
        validateTargetTextParam(
          { type: 'click', targetTextParam: { paramKey: 'dept', role: 'option', enum: ['研发部', '财务部'] } },
          { dept: '删除全表' }
        ),
      /WORKFLOW_TARGET_TEXT_INVALID/
    );
  }

  console.log('PASS: test/selector-and-healing.mjs');
} finally {
  await rm(tmpRoot, { recursive: true, force: true });
}
