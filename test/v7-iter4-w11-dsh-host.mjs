// Iteration 4 Wave-11 (I4-W11) comprehensive regression suite:
// 1. I4-R4 #6: Host `read_image` wincu temp screenshots folded at stride-6 boundary
//    while arbitrary user/project images (e.g. Desktop\chart.png) are NEVER folded.
// 2. Codex R13: Quantized stride=6 KV-cache prefix stability (20 steps <= 3 prefix
//    mutations) with `read_image` + causal summaries + honest stride-6 doc comments.
// 3. I4-R6 M3: Deterministic 1-line causal narrative (`<action> <target> -> <outcome>`)
//    and per-session `Working Anchor` (`confirmedSlots` + `unsettledRisk`) with strict
//    URL/sensitive redaction and unconfirmed/error/blocked non-confirmation invariants.
// 4. Live Bug I4-R3: `/wincu resume` surfaces `manualResumeRequired` & `manualResumePrompt`
//    in both command response and formatted user text when turn ended before resume.
// 5. I4-R5: `progress-summary.mjs` timeout `lastInput` handling (bounded recovery after
//    cooldown, zero infinite retry loop on persistent timeouts or non-timeout errors).
// 6. I4-R4 #4: `dsh-plugin.mjs` Tier 1/2 cold-start lazy `import()` static audit,
//    zero broken sync exports, and cold-import latency check.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  attachWorkingAnchorToDecision,
  buildCompactionWorkingAnchor,
  compactHistoricalObservations,
  compactHistoricalObservationsWithAnchor,
  computeExtensionHostFingerprint,
  createHostDoctorProbes,
  createHostTaintBridge,
  extractActiveAppHint,
  formatCausalStepNarrative,
  matchHandoffVerifyTarget,
  resolveCustomExtensionBrowser,
  resolveExtensionBrowsersFor,
} from '../mcp/dsh-plugin.mjs';
import { PLAN_NUDGE_TEXT, REDUNDANT_PLAN_ANCHOR_TAG } from '../mcp/activity.mjs';
import { createProgressSummarizer } from '../mcp/progress-summary.mjs';
import { buildOfflineTurnReport } from '../mcp/turn-report.mjs';
import {
  EXPECTED_NATIVE_DLL_HELPERS,
  inspectNativeDllManifest,
  runFourLayerDoctor,
} from '../mcp/doctor.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const root = mkdtempSync(path.join(os.tmpdir(), 'wcu-iter4-w11-'));
const results = {};

function countInlineImages(messages) {
  let total = 0;
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    if (!Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'image' || part.type === 'image_url') total++;
      if ((part.type === 'tool-result' || part.type === 'tool_result') && Array.isArray(part.content)) {
        for (const inner of part.content) {
          if (inner && typeof inner === 'object' && (inner.type === 'image' || inner.type === 'image_url')) total++;
        }
      }
    }
  }
  return total;
}

function makeReadImagePair(callId, filePath, { style = 'openai', imageData = 'BASE64_SHOT_PAYLOAD_' + 'X'.repeat(1600), extraImages = 0 } = {}) {
  const imgBlocks = [
    { type: 'text', text: `Loaded image metadata (${path.win32.basename(filePath)})` },
    { type: 'image', data: imageData, mimeType: 'image/png' },
  ];
  for (let i = 0; i < extraImages; i++) {
    imgBlocks.push({ type: 'image_url', image_url: { url: `data:image/png;base64,EXTRA_${i}_${'Y'.repeat(800)}` } });
  }
  if (style === 'anthropic') {
    return [
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: callId, toolName: 'read_image', args: { path: filePath } }],
      },
      {
        role: 'user',
        content: [{ type: 'tool-result', toolCallId: callId, toolName: 'read_image', content: imgBlocks }],
      },
    ];
  }
  return [
    {
      role: 'assistant',
      tool_calls: [{ id: callId, type: 'function', function: { name: 'read_image', arguments: JSON.stringify({ path: filePath }) } }],
    },
    {
      role: 'tool',
      tool_call_id: callId,
      name: 'read_image',
      content: imgBlocks,
    },
  ];
}

function makeWincuObs(step, { tool = 'snapshot', url, title, winTitle, outcome = 'confirmed', extra = {}, isError = false } = {}) {
  const payload = {
    ok: outcome !== 'failed' && outcome !== 'rejected' && outcome !== 'blocked' && !isError,
    action: tool,
    ...(url ? { tab: { url, title: title ?? `Step ${step}` } } : {}),
    ...(winTitle ? { windowObservation: { hwnd: 500 + step, title: winTitle } } : {}),
    v7: { v: 1, backend: url ? 'cdp' : 'uia', dispatch: 'not_sent', outcome },
    outline: `OUTLINE_STEP_${step}_` + 'Q'.repeat(700),
    ...extra,
  };
  return {
    role: 'tool',
    toolName: `mcp__wincu__windows_computer_use_${tool}`,
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text: JSON.stringify(payload) }],
  };
}

try {
  // =========================================================================
  // 1. I4-R4 #6: Host `read_image` Wincu Temp Screenshot Stride-6 Compaction
  // =========================================================================
  {
    const userChartPath = 'C:\\Users\\me\\Desktop\\chart.png';
    const projectFakeWincuPath = 'C:\\Users\\me\\Projects\\demo\\windows-computer-use-999.png';
    const traversalPath = 'C:\\Users\\me\\AppData\\Local\\Temp\\..\\..\\Users\\me\\Desktop\\windows-computer-use-777.png';
    const tempPersonalPath = 'C:\\Users\\me\\AppData\\Local\\Temp\\family-photo.png';
    const winTempShot1 = 'C:\\Users\\me\\AppData\\Local\\Temp\\windows-computer-use-123.png';
    const posixTmpShot2 = '/tmp/wcu-shot-456.png';
    const browserShot3 = path.join(os.tmpdir(), 'dsh-wcu-browser-screenshots', '12345678-1234-4234-8234-123456789abc.png');
    const bareShot4 = 'windows-computer-use-789.png';
    const winTempShot5 = 'C:\\Users\\me\\AppData\\Local\\Temp\\windows-computer-use-500.png';
    const winTempShot6 = 'C:\\Users\\me\\AppData\\Local\\Temp\\windows-computer-use-600.png';

    const messages = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Analyze chart and automate desktop' },
          { type: 'image', data: 'USER_UPLOADED_IMG_KEEP', mimeType: 'image/png' },
        ],
      },
      // Protected user/project/traversal images (MUST NEVER be folded)
      ...makeReadImagePair('ri_user_chart', userChartPath, { style: 'openai', imageData: 'CHART_PNG_KEEP' }),
      ...makeReadImagePair('ri_proj_fake', projectFakeWincuPath, { style: 'anthropic', imageData: 'PROJ_PNG_KEEP' }),
      ...makeReadImagePair('ri_traversal', traversalPath, { style: 'openai', imageData: 'TRAVERSAL_PNG_KEEP' }),
      ...makeReadImagePair('ri_tmp_personal', tempPersonalPath, { style: 'openai', imageData: 'PERSONAL_PNG_KEEP' }),
      // 6 wincu temp screenshots interleaved with 6 wincu screenshot metadata calls (file-delivery mode)
      makeWincuObs(1, { tool: 'screenshot', winTitle: 'App 1' }),
      ...makeReadImagePair('ri_wcu_1', winTempShot1, { style: 'openai', extraImages: 1 }),
      makeWincuObs(2, { tool: 'screenshot', winTitle: 'App 2' }),
      ...makeReadImagePair('ri_wcu_2', posixTmpShot2, { style: 'anthropic' }),
      makeWincuObs(3, { tool: 'screenshot', winTitle: 'App 3' }),
      ...makeReadImagePair('ri_wcu_3', browserShot3, { style: 'openai' }),
      makeWincuObs(4, { tool: 'screenshot', winTitle: 'App 4' }),
      ...makeReadImagePair('ri_wcu_4', bareShot4, { style: 'anthropic' }),
      makeWincuObs(5, { tool: 'screenshot', winTitle: 'App 5' }),
      ...makeReadImagePair('ri_wcu_5', winTempShot5, { style: 'openai' }),
      makeWincuObs(6, { tool: 'screenshot', winTitle: 'App 6' }),
      ...makeReadImagePair('ri_wcu_6', winTempShot6, { style: 'openai' }),
    ];

    const originalClone = structuredClone(messages);
    const compacted = compactHistoricalObservations(messages, { keepRecent: 3, keepRecentImages: 1, stride: 6 });
    assert.deepEqual(messages, originalClone, 'input messages must never be mutated');
    assert.equal(compacted.length, messages.length, 'compaction must preserve message array length');

    // All 5 non-wincu images MUST remain 100% verbatim!
    const serialized = JSON.stringify(compacted);
    for (const token of ['USER_UPLOADED_IMG_KEEP', 'CHART_PNG_KEEP', 'PROJ_PNG_KEEP', 'TRAVERSAL_PNG_KEEP', 'PERSONAL_PNG_KEEP']) {
      assert.ok(serialized.includes(token), `protected image ${token} must NEVER be folded`);
    }
    assert.equal(serialized.includes('[compacted wincu screenshot: chart.png]'), false, 'Desktop chart.png must never be folded');

    // Old wincu read_image screenshots MUST be folded to `[compacted wincu screenshot: <basename>]`
    assert.ok(
      serialized.includes('[compacted wincu screenshot: windows-computer-use-123.png] (images=2)'),
      'multi-image temp wincu read_image must collapse to [compacted wincu screenshot: <basename>] (images=2)',
    );
    assert.ok(
      serialized.includes('[compacted wincu screenshot: wcu-shot-456.png]'),
      '/tmp/wcu-shot-456.png must be folded at stride-6 boundary',
    );
    assert.ok(
      serialized.includes('[compacted wincu screenshot: 12345678-1234-4234-8234-123456789abc.png]'),
      'dsh-wcu-browser-screenshots UUID png must be folded at stride-6 boundary',
    );
    assert.ok(
      serialized.includes('[compacted wincu screenshot: windows-computer-use-789.png]'),
      'bare windows-computer-use-789.png must be folded at stride-6 boundary',
    );
    // Latest wincu screenshot remains inline
    const wcuSection = compacted.slice(9);
    const remainingWcuImages = countInlineImages(wcuSection);
    assert.ok(remainingWcuImages >= 1 && remainingWcuImages <= 2, `expected 1-2 latest wincu read_image shots retained at boundary, got ${remainingWcuImages}`);
    // Verify original full Windows temp path is NOT leaked in placeholder
    const foldedPlaceholders = serialized.match(/\[compacted wincu screenshot:[^\]]+\]/g) ?? [];
    assert.ok(foldedPlaceholders.length >= 4);
    for (const ph of foldedPlaceholders) {
      assert.equal(/AppData|Users/i.test(ph), false, `placeholder must emit basename only, not full path: ${ph}`);
    }

    results.i4r4HostReadImageCompaction = { passed: true, foldedCount: foldedPlaceholders.length, remainingWcuImages };
  }

  // =========================================================================
  // 2. Codex R13: Stride-6 Prefix Stability (20 Steps <= 3 Mutations) & Honest Comments
  // =========================================================================
  {
    const history = [{ role: 'user', content: [{ type: 'text', text: 'Run 20-step mixed workflow with screenshots' }] }];
    const snapshots = [];
    let prefixMutations = 0;

    // 20-step workflow: 20 wincu observations with host `read_image` on steps 4, 8, 10, 14, 16, 20
    // (1 image before step 6, multiple across subsequent stride-6 windows).
    for (let step = 1; step <= 20; step++) {
      const isShotStep = [4, 8, 10, 14, 16, 20].includes(step);
      history.push(makeWincuObs(step, {
        tool: isShotStep ? 'screenshot' : 'snapshot',
        url: isShotStep ? undefined : `https://portal.example.test/step/${step}?session=leak_${step}`,
        title: isShotStep ? undefined : `Step ${step}`,
        winTitle: isShotStep ? `Editor Window ${step}` : undefined,
      }));
      if (isShotStep) {
        history.push(...makeReadImagePair(`ri_step_${step}`, `C:\\Users\\me\\AppData\\Local\\Temp\\windows-computer-use-step-${step}.png`));
      }
      const compacted = compactHistoricalObservations(history, { keepRecent: 3, keepRecentImages: 1, stride: 6 });
      if (snapshots.length > 0) {
        const prev = snapshots[snapshots.length - 1];
        const prefixNow = compacted.slice(0, prev.length);
        if (JSON.stringify(prefixNow) !== JSON.stringify(prev)) {
          prefixMutations++;
        }
      }
      snapshots.push(compacted);
    }

    assert.ok(
      prefixMutations <= 3,
      `20-step workflow with read_image + causal summaries must have <= 3 prefix mutations, got ${prefixMutations}`,
    );
    // Steps 6..11 must keep step-6 prefix 100% byte-identical even though read_image shots arrive at steps 8 and 10
    const snap6 = snapshots[5];
    for (let s = 7; s <= 11; s++) {
      assert.deepEqual(
        snapshots[s - 1].slice(0, snap6.length),
        snap6,
        `step ${s} must preserve byte-identical KV-cache prefix across stride-6 window [6..11]`,
      );
    }
    // At step 12 boundary, earlier read_image shots from steps 4, 8, 10 are folded cleanly
    const snap12Text = JSON.stringify(snapshots[11]);
    assert.ok(snap12Text.includes('[compacted wincu screenshot: windows-computer-use-step-4.png]'));
    assert.ok(snap12Text.includes('[compacted wincu screenshot: windows-computer-use-step-8.png]'));

    // Also verify 10 screenshot+read_image rounds (= 20 tool steps): <= 3 mutations
    const pairHistory = [{ role: 'user', content: [{ type: 'text', text: '10 screenshot+read_image rounds' }] }];
    let pairMutations = 0;
    let prevPair = null;
    for (let r = 1; r <= 10; r++) {
      pairHistory.push(makeWincuObs(r, { tool: 'screenshot', winTitle: `Shot ${r}` }));
      const c1 = compactHistoricalObservations(pairHistory, { keepRecent: 3, keepRecentImages: 1, stride: 6 });
      if (prevPair && JSON.stringify(c1.slice(0, prevPair.length)) !== JSON.stringify(prevPair)) pairMutations++;
      prevPair = c1;

      pairHistory.push(...makeReadImagePair(`pair_ri_${r}`, `C:\\Temp\\windows-computer-use-r${r}.png`));
      const c2 = compactHistoricalObservations(pairHistory, { keepRecent: 3, keepRecentImages: 1, stride: 6 });
      if (prevPair && JSON.stringify(c2.slice(0, prevPair.length)) !== JSON.stringify(prevPair)) pairMutations++;
      prevPair = c2;
    }
    assert.ok(pairMutations <= 3, `20-tool-step screenshot+read_image loop must have <= 3 mutations, got ${pairMutations}`);

    // Honest comments audit (Codex R13)
    const pluginSrc = readFileSync(path.join(REPO_ROOT, 'mcp', 'dsh-plugin.mjs'), 'utf8');
    assert.match(pluginSrc, /steps 6[–-]11[\s\S]{0,180}stride[\s\S]{0,180}KV-cache/i, 'dsh-plugin.mjs must honestly document stride-6 image window tradeoff');

    results.codexR13Stride6Stability = { passed: true, prefixMutationsIn20Steps: prefixMutations, pairLoopMutations: pairMutations };
  }

  // =========================================================================
  // 3. I4-R6 M3: Causal Behavior Narrative + Working Anchor + Security Invariants
  // =========================================================================
  {
    // 3a. Pure causal narrative formatter + URL sanitization (origin + pathname only)
    const urlNarrative = formatCausalStepNarrative('snapshot', {
      ok: true,
      url: 'https://alice:hunter2@portal.example.test/orders/42?token=secret_tok&page=2#section-billing',
      v7: { outcome: 'confirmed' },
    });
    assert.match(urlNarrative, /^snapshot https:\/\/portal\.example\.test\/orders\/42 -> confirmed$/);
    for (const forbidden of ['alice', 'hunter2', 'token=secret_tok', 'section-billing']) {
      assert.equal(urlNarrative.includes(forbidden), false, `URL narrative must strip ${forbidden}`);
    }

    // 3b. Sensitive / password redaction invariant: NEVER leak raw values, sensitive label/key, or query params
    const sensitiveNarrative = formatCausalStepNarrative(
      'set_value',
      {
        ok: true,
        sensitive: true,
        fieldLabel: 'MasterPasswordKey',
        target: { label: 'Corporate_Secret_Label', key: 'API_KEY_FIELD' },
        url: 'https://bob:pw99@vault.example.test/secret?api_key=sk_live_12345#frag',
        v7: { outcome: 'confirmed' },
      },
      {
        callArgs: {
          fieldLabel: 'MasterPasswordKey',
          label: 'Corporate_Secret_Label',
          value: 'SUPER_SECRET_PASSWORD_999',
          text: 'RAW_TEXT_SECRET',
        },
      },
    );
    assert.equal(sensitiveNarrative, 'set_value [redacted] -> confirmed');
    for (const leak of ['MasterPasswordKey', 'Corporate_Secret_Label', 'API_KEY_FIELD', 'SUPER_SECRET_PASSWORD_999', 'RAW_TEXT_SECRET', 'bob', 'pw99', 'sk_live_12345', 'vault.example.test']) {
      assert.equal(sensitiveNarrative.includes(leak), false, `sensitive narrative must never leak ${leak}`);
    }

    const passwordNarrative = formatCausalStepNarrative(
      'type_text',
      { ok: true, isPassword: true, title: 'SSO Login', v7: { outcome: 'confirmed' } },
      { callArgs: { name: 'OTP_6_DIGIT', text: '884219' } },
    );
    assert.equal(passwordNarrative, 'type_text [redacted] -> confirmed');
    assert.equal(passwordNarrative.includes('884219'), false);
    assert.equal(passwordNarrative.includes('OTP_6_DIGIT'), false);

    // 3c. Non-confirmation & settleRisks invariant:
    //     unconfirmed / pending / blocked / failed / isError MUST NEVER enter confirmedSlots
    //     and MUST NEVER honor settleRisks!
    const syntheticSlots = [
      // Step 1: confirmed write that opens an unsaved risk
      {
        msgIndex: 1,
        blockIndex: -1,
        tool: 'set_value',
        isError: false,
        parsed: {
          ok: true,
          fieldLabel: 'Invoice Total',
          windowObservation: { title: 'invoice.xlsx* - Excel' },
          risks: ['unsaved_edit', 'pending_approval'],
          v7: { outcome: 'confirmed' },
        },
      },
      // Step 2: sensitive confirmed write -> MUST appear in confirmedSlots as [redacted] only
      {
        msgIndex: 2,
        blockIndex: -1,
        tool: 'set_value',
        isError: false,
        parsed: {
          ok: true,
          sensitive: true,
          fieldLabel: 'SECRET_PIN_LABEL',
          url: 'https://admin:pwd@bank.example.test/auth?otp=777777#h',
          v7: { outcome: 'confirmed' },
        },
        callArgs: { label: 'SECRET_PIN_LABEL', value: '991122' },
      },
      // Step 3: v7.outcome = 'unconfirmed' attempting to settleRisks -> MUST BE IGNORED
      {
        msgIndex: 3,
        blockIndex: -1,
        tool: 'click',
        isError: false,
        parsed: {
          ok: true,
          fieldLabel: 'Save Draft',
          settleRisks: ['unsaved_edit'],
          v7: { outcome: 'unconfirmed' },
        },
      },
      // Step 4: v7.outcome = 'pending' attempting to settleRisks -> MUST BE IGNORED
      {
        msgIndex: 4,
        blockIndex: -1,
        tool: 'click',
        isError: false,
        parsed: {
          ok: true,
          fieldLabel: 'Submit',
          settleRisks: ['pending_approval'],
          v7: { outcome: 'pending' },
        },
      },
      // Step 5: v7.outcome = 'blocked' attempting to settleRisks -> MUST BE IGNORED
      {
        msgIndex: 5,
        blockIndex: -1,
        tool: 'invoke',
        isError: false,
        parsed: {
          ok: false,
          errorCode: 'WCU_POLICY_BLOCKED',
          settleRisks: ['unsaved_edit', 'pending_approval'],
          v7: { outcome: 'blocked' },
        },
      },
      // Step 6: v7.outcome = 'failed' attempting to settleRisks -> MUST BE IGNORED
      {
        msgIndex: 6,
        blockIndex: -1,
        tool: 'keypress',
        isError: false,
        parsed: {
          ok: false,
          settleRisks: ['unsaved_edit'],
          v7: { outcome: 'failed' },
        },
      },
      // Step 7: isError = true EVEN WITH ok:true & v7.outcome='confirmed' & settleRisks -> MUST BE IGNORED
      {
        msgIndex: 7,
        blockIndex: -1,
        tool: 'click',
        isError: true,
        parsed: {
          ok: true,
          fieldLabel: 'Force Confirm',
          settleRisks: ['unsaved_edit', 'pending_approval'],
          v7: { outcome: 'confirmed' },
        },
      },
    ];

    const anchorUnsettled = buildCompactionWorkingAnchor(syntheticSlots);
    assert.ok(anchorUnsettled, 'Working Anchor must be built from compacted slots');
    assert.equal(
      anchorUnsettled.confirmedSlots.length,
      2,
      `ONLY the 2 genuinely confirmed slots may register; got ${JSON.stringify(anchorUnsettled.confirmedSlots)}`,
    );
    assert.equal(anchorUnsettled.confirmedSlots[1].target, '[redacted]', 'sensitive confirmed slot must be redacted');
    const anchorJson = JSON.stringify(anchorUnsettled);
    for (const leak of ['SECRET_PIN_LABEL', '991122', 'admin', 'pwd', 'otp=777777', 'bank.example.test']) {
      assert.equal(anchorJson.includes(leak), false, `Working Anchor must never leak ${leak}`);
    }
    assert.ok(
      anchorUnsettled.unsettledRisk.includes('unsaved_edit'),
      `unsaved_edit must remain unsettled after unconfirmed/pending/blocked/failed/isError attempts: ${JSON.stringify(anchorUnsettled.unsettledRisk)}`,
    );
    assert.ok(
      anchorUnsettled.unsettledRisk.includes('pending_approval'),
      `pending_approval must remain unsettled: ${JSON.stringify(anchorUnsettled.unsettledRisk)}`,
    );

    // Step 8: genuinely confirmed step with settleRisks DOES settle matching risks
    const anchorSettled = buildCompactionWorkingAnchor([
      ...syntheticSlots,
      {
        msgIndex: 8,
        blockIndex: -1,
        tool: 'keypress',
        isError: false,
        parsed: {
          ok: true,
          fieldLabel: 'Save',
          settleRisks: ['unsaved_edit', 'unsaved_window'],
          v7: { outcome: 'confirmed' },
        },
      },
    ]);
    assert.equal(anchorSettled.confirmedSlots.length, 3);
    assert.equal(anchorSettled.unsettledRisk.includes('unsaved_edit'), false, 'genuinely confirmed step must settle unsaved_edit');
    assert.equal(anchorSettled.unsettledRisk.includes('unsaved_window'), false, 'genuinely confirmed step must settle unsaved_window');
    assert.ok(anchorSettled.unsettledRisk.includes('pending_approval'), 'unrelated risk must stay unsettled');

    // 3d. End-to-end compaction produces causal summary + updates per-session Working Anchor store
    const anchorStore = new Map();
    const sixStepHistory = [
      { role: 'user', content: [{ type: 'text', text: 'Fill form and save' }] },
      makeWincuObs(1, {
        tool: 'snapshot',
        url: 'https://user1:pw1@app.example.test/form?secret=abc#top',
        title: 'Order Form',
        outcome: 'confirmed',
      }),
      makeWincuObs(2, {
        tool: 'ocr',
        winTitle: 'Dialog.txt* - Notepad',
        outcome: 'unconfirmed',
        extra: { risks: ['ocr_low_conf'], settleRisks: ['never_settled'] },
      }),
      makeWincuObs(3, {
        tool: 'snapshot',
        url: 'https://app.example.test/review?debug=1',
        title: 'Review',
        outcome: 'confirmed',
        extra: { sensitive: true, fieldLabel: 'CVV_CODE' },
      }),
      makeWincuObs(4, { tool: 'snapshot', url: 'https://app.example.test/s4', title: 'S4' }),
      makeWincuObs(5, { tool: 'snapshot', url: 'https://app.example.test/s5', title: 'S5' }),
      makeWincuObs(6, { tool: 'snapshot', url: 'https://app.example.test/s6', title: 'S6' }),
    ];
    const { messages: compMsgs, anchor: compAnchor } = compactHistoricalObservationsWithAnchor(sixStepHistory, {
      sessionId: 'sess-causal-1',
      workingAnchorStore: anchorStore,
    });
    assert.ok(compAnchor, 'compaction at stride-6 boundary must emit Working Anchor');
    assert.equal(anchorStore.get('sess-causal-1'), compAnchor, 'per-session anchor store must be updated');
    assert.equal(compAnchor.confirmedSlots.length, 2, 'only confirmed obs 1 and 3 register; unconfirmed obs 2 does not');
    assert.ok(compAnchor.unsettledRisk.includes('ocr_low_conf'));
    assert.ok(compAnchor.unsettledRisk.includes('ocr:unconfirmed'));
    // Verify causal narrative arrow & redaction in compacted messages
    const c1 = compMsgs[1].content[0].text;
    const c2 = compMsgs[2].content[0].text;
    const c3 = compMsgs[3].content[0].text;
    assert.match(c1, /^\[compacted snapshot\] snapshot "Order Form" origin=https:\/\/app\.example\.test\/form -> v7=confirmed$/);
    assert.equal(c1.includes('user1') || c1.includes('pw1') || c1.includes('secret=abc') || c1.includes('#top'), false);
    assert.match(c2, /-> v7=unconfirmed/);
    assert.equal(c3, '[compacted snapshot] snapshot [redacted] -> v7=confirmed');
    assert.equal(c3.includes('CVV_CODE'), false);

    // Attach compaction anchor cleanly via attachWorkingAnchorToDecision
    const withAnchorDec = attachWorkingAnchorToDecision(
      { kind: 'enter', messages: compMsgs },
      null,
      { compactionAnchor: compAnchor },
    );
    assert.equal(withAnchorDec.messages.length, compMsgs.length + 1);
    const surfacedText = withAnchorDec.messages.at(-1).content[0].text;
    assert.match(surfacedText, /\[Working Anchor\].*confirmedSlots=2.*unsettledRisk=/);
    assert.ok(surfacedText.includes('ocr_low_conf'));
    assert.equal(surfacedText.includes('CVV_CODE'), false);

    results.i4r6CausalAndWorkingAnchor = { passed: true, surfacedText };
  }

  // =========================================================================
  // 4. Live Bug I4-R3: `/wincu resume` Surfacing `manualResumeRequired` & `manualResumePrompt`
  // =========================================================================
  {
    const livePluginRoot = path.join(root, 'live-resume-plugin');
    const livePeers = path.join(livePluginRoot, 'node_modules', '@deepseek-ai');
    mkdirSync(path.join(livePeers, 'dsh-mcp-client'), { recursive: true });
    cpSync(path.join(REPO_ROOT, 'mcp'), path.join(livePluginRoot, 'mcp'), {
      recursive: true,
      filter: (src) => !/^FILE_(LOG|INDEX|HISTORY)\./.test(path.basename(String(src))) && !String(src).endsWith('.file-log.lock'),
    });
    cpSync(path.join(REPO_ROOT, 'package.json'), path.join(livePluginRoot, 'package.json'));
    for (const pkg of ['schemastery', 'cosmokit']) {
      symlinkSync(path.join(REPO_ROOT, 'node_modules', '@deepseek-ai', pkg), path.join(livePeers, pkg), 'junction');
    }
    writeFileSync(
      path.join(livePeers, 'dsh-mcp-client', 'package.json'),
      JSON.stringify({ name: '@deepseek-ai/dsh-mcp-client', version: '0.2.2', type: 'module', main: './index.mjs' }),
    );
    writeFileSync(
      path.join(livePeers, 'dsh-mcp-client', 'index.mjs'),
      'export const name = "dsh-mcp-client-stub"; export function apply() {}\n',
    );
    const liveAdapter = await import(pathToFileURL(path.join(livePluginRoot, 'mcp', 'dsh-plugin.mjs')).href);

    const hooks = new Map();
    const disposers = [];
    let registeredWincuCmd = null;
    const liveCtx = {
      logger: { info() {}, warn() {}, error() {} },
      tools: { schemas: () => [] },
      get: () => undefined,
      emit() {},
      effect(fn) {
        const cleanup = fn();
        if (typeof cleanup === 'function') disposers.push(cleanup);
        return () => {};
      },
      on(event, handler) {
        const list = hooks.get(event) ?? [];
        list.push(handler);
        hooks.set(event, list);
        return () => {};
      },
      inject(names, fn) {
        if (names.length === 1 && names[0] === 'commands') {
          fn({
            ...liveCtx,
            commands: {
              register(cmd) {
                registeredWincuCmd = cmd;
                return () => { registeredWincuCmd = null; };
              },
            },
          });
        }
        return () => {};
      },
      plugin() {
        return { dispose: async () => {}, await: async () => {}, then: (r) => Promise.resolve().then(r) };
      },
    };

    const prevDshHome4 = process.env.DSH_HOME;
    const isoDshHome4 = path.join(root, 'iso-dsh-sec4');
    mkdirSync(path.join(isoDshHome4, 'dsh-computer-use-win'), { recursive: true });
    process.env.DSH_HOME = isoDshHome4;
    try {
      await liveAdapter.apply(liveCtx, {
        computerUseEnabled: true,
        browserEnabled: true,
        browserExtension: false,
        indicatorEnabled: false,
        progressOverlayEnabled: false,
        taskListMode: 'auto',
      });
      assert.ok(registeredWincuCmd && typeof registeredWincuCmd.handler === 'function', '/wincu command must be registered');

      const sid = 'sess-i4r3-resume';
      const fakeAgent = { id: sid, session: { id: sid }, phase: { kind: 'running', turn: 1 } };
      const parseCmdBlock = (text) => {
        const m = /<!--wcu-cmd:v1:(\{[\s\S]*\})-->/.exec(String(text ?? ''));
        assert.ok(m, `missing structured wcu-cmd block in: ${text}`);
        return JSON.parse(m[1]);
      };

      // Case 4a: Turn ended while paused -> markTurnEnded sets suspendMode='turn_ended_manual_resume'
      //          `/wincu resume` MUST surface manualResumeRequired=true & manualResumePrompt in BOTH
      //          the command result object, the structured command block, AND the formatted user text!
      const pauseOut = await registeredWincuCmd.handler({ commandId: 'c1', agent: fakeAgent, rawInput: 'pause', sessionId: sid });
      assert.equal(pauseOut.kind, 'success');
      assert.equal(parseCmdBlock(pauseOut.text).state, 'paused_by_user');

      // Fire session/event turn/end so handoffStore transitions suspendMode -> 'turn_ended_manual_resume'
      for (const fn of hooks.get('session/event') ?? []) {
        fn({ id: sid }, { type: 'turn/end', data: { turn: 1 } });
      }

      const manualResumeOut = await registeredWincuCmd.handler({ commandId: 'c2', agent: fakeAgent, rawInput: 'resume', sessionId: sid });
      assert.equal(manualResumeOut.kind, 'success');
      assert.equal(manualResumeOut.manualResumeRequired, true, 'command response must explicitly expose manualResumeRequired=true');
      assert.ok(
        typeof manualResumeOut.manualResumePrompt === 'string' && manualResumeOut.manualResumePrompt.length > 10,
        'command response must explicitly expose non-empty manualResumePrompt',
      );
      const manualBlock = parseCmdBlock(manualResumeOut.text);
      assert.equal(manualBlock.cmd, 'resume');
      assert.equal(manualBlock.resumed, true);
      assert.equal(manualBlock.state, 'resuming_verify');
      assert.equal(manualBlock.manualResumeRequired, true, 'structured block must include manualResumeRequired=true');
      assert.equal(manualBlock.manualResumePrompt, manualResumeOut.manualResumePrompt, 'structured block must include exact manualResumePrompt');
      assert.ok(
        manualResumeOut.text.includes(manualResumeOut.manualResumePrompt),
        'formatted user message must present manualResumePrompt to the user',
      );
      // Must NOT falsely claim automatic resume succeeded
      assert.equal(manualResumeOut.text.startsWith('已恢复执行，'), false, 'must not claim automatic resume when manual chat prompt is required');
      assert.equal(manualResumeOut.text.startsWith('Resumed automation;'), false, 'must not claim automatic resume in English when manual chat prompt is required');

      // Case 4b: In-turn pause/resume (turn still running) -> manualResumeRequired=false, no manualResumePrompt
      const pauseInTurn = await registeredWincuCmd.handler({ commandId: 'c3', agent: fakeAgent, rawInput: 'pause', sessionId: sid });
      assert.equal(pauseInTurn.kind, 'success');
      const autoResumeOut = await registeredWincuCmd.handler({ commandId: 'c4', agent: fakeAgent, rawInput: 'resume', sessionId: sid });
      assert.equal(autoResumeOut.kind, 'success');
      assert.equal(autoResumeOut.manualResumeRequired, false);
      assert.equal(autoResumeOut.manualResumePrompt, undefined);
      const autoBlock = parseCmdBlock(autoResumeOut.text);
      assert.equal(autoBlock.resumed, true);
      assert.equal(autoBlock.manualResumeRequired, false);
      assert.equal(autoBlock.manualResumePrompt, undefined);

      // Case 4c: Live agent/pre-step wires per-session compaction Working Anchor cleanly without breaking prefix
      const runChain = async (eventName, args, finalFn) => {
        const list = hooks.get(eventName) ?? [];
        let idx = 0;
        const invoke = async () => (idx >= list.length ? await finalFn() : await list[idx++](...args, invoke));
        return await invoke();
      };
      const liveSixMsgs = [
        { role: 'user', content: [{ type: 'text', text: 'Automate live session' }] },
        makeWincuObs(1, { tool: 'screenshot', winTitle: 'Live 1' }),
        ...makeReadImagePair('live_ri_1', 'C:\\Temp\\windows-computer-use-live-1.png'),
        makeWincuObs(2, { tool: 'snapshot', url: 'https://live.example.test/2?q=secret', title: 'Live 2' }),
        makeWincuObs(3, { tool: 'snapshot', url: 'https://live.example.test/3', title: 'Live 3', outcome: 'unconfirmed' }),
        makeWincuObs(4, { tool: 'snapshot', url: 'https://live.example.test/4', title: 'Live 4' }),
        makeWincuObs(5, { tool: 'snapshot', url: 'https://live.example.test/5', title: 'Live 5' }),
        makeWincuObs(6, { tool: 'snapshot', url: 'https://live.example.test/6', title: 'Live 6' }),
      ];
      const liveDec = await runChain(
        'agent/pre-step',
        [{ agent: fakeAgent, turn: 2, messages: [] }],
        async () => ({ kind: 'enter', messages: liveSixMsgs }),
      );
      const lastMsgText = liveDec.messages.at(-1)?.content?.[0]?.text ?? '';
      assert.match(lastMsgText, /\[Working Anchor\].*confirmedSlots=.*unsettledRisk=/, `live agent/pre-step must surface Working Anchor on compaction, got: ${lastMsgText}`);
      assert.ok(lastMsgText.includes('snapshot:unconfirmed'), 'unconfirmed step risk must appear in live Working Anchor');
      assert.equal(JSON.stringify(liveDec.messages).includes('q=secret'), false);

      results.i4r3ManualResumeSurfacing = { passed: true, manualResumePromptLen: manualResumeOut.manualResumePrompt.length };
    } finally {
      if (prevDshHome4 === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevDshHome4;
      for (const dispose of disposers) {
        try { dispose?.(); } catch {}
      }
    }
  }

  // =========================================================================
  // 5. I4-R5: `progress-summary.mjs` Timeout `lastInput` Leak & Bounded Recovery
  // =========================================================================
  {
    const flush = () => new Promise((r) => setImmediate(r));
    const settle = async () => { await flush(); await flush(); };
    const mkOwner = (step = 2, reasoning = 'Inspecting invoice table.') => ({
      id: 'sess-prog',
      turn: 1,
      session: { id: 'sess-prog' },
      progress: {
        step,
        status: 'thinking',
        tool: '',
        reasoning,
        reply: '',
        steps: [{ step, actions: [{ label: '读取页面', state: 'done' }], reasoning, reply: '' }],
      },
    });

    // 5a. Non-timeout failure keeps lastInput locked -> ZERO retry loop on identical input
    let errCalls = 0;
    const errSumm = createProgressSummarizer({}, {
      getSettings: () => ({ progressOverlayMode: 'summary', progressOverlayEnabled: true }),
      initialDelayMs: 0,
      intervalMs: 0,
      request: async () => { errCalls++; throw new Error('HTTP 429 quota exceeded'); },
    });
    const errOwner = mkOwner();
    errSumm.update(errOwner);
    await settle();
    errSumm.update(errOwner);
    await settle();
    errSumm.update(errOwner);
    await settle();
    assert.equal(errCalls, 1, 'non-timeout failure must not clear lastInput or trigger retry loop');
    assert.equal(errOwner.progress.summaryStatus, 'unavailable');
    errSumm.close();

    // 5b. Transient timeout does NOT permanently poison lastInput:
    //     respects intervalMs cooldown after timeout, then recovers cleanly once healthy!
    let clock = 1000;
    let transientCalls = 0;
    let shouldHang = true;
    const recSumm = createProgressSummarizer({}, {
      getSettings: () => ({ progressOverlayMode: 'summary', progressOverlayEnabled: true }),
      initialDelayMs: 0,
      intervalMs: 500,
      timeoutMs: 20,
      now: () => clock,
      request: () => {
        transientCalls++;
        if (shouldHang) return new Promise(() => {});
        return Promise.resolve('已恢复进度总结。');
      },
    });
    const recOwner = mkOwner();
    recSumm.update(recOwner);
    await settle();
    assert.equal(transientCalls, 1);
    clock += 25;
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(recOwner.progress.summaryStatus, 'unavailable', 'timed out request marks status unavailable');

    // Inside cooldown window (clock only +200ms < 500ms): MUST NOT retry yet
    shouldHang = false;
    clock += 200;
    recSumm.update(recOwner);
    await settle();
    assert.equal(transientCalls, 1, 'must respect intervalMs cooldown after timeout');

    // After cooldown window (clock +500ms): bounded retry recovers cleanly!
    clock += 500;
    recSumm.update(recOwner);
    await settle();
    assert.equal(transientCalls, 2, 'must recover after cooldown when transient timeout resolves');
    assert.equal(recOwner.progress.summaryStatus, 'ready');
    assert.equal(recOwner.progress.summary, '已恢复进度总结。');
    recSumm.close();

    // 5c. Persistent timeout on identical input is strictly bounded (at most 1 retry, NEVER infinite loop)
    let pClock = 1000;
    let persistCalls = 0;
    const persistSumm = createProgressSummarizer({}, {
      getSettings: () => ({ progressOverlayMode: 'summary', progressOverlayEnabled: true }),
      initialDelayMs: 0,
      intervalMs: 100,
      timeoutMs: 15,
      now: () => pClock,
      request: () => { persistCalls++; return new Promise(() => {}); },
    });
    const pOwner = mkOwner();
    persistSumm.update(pOwner);
    pClock += 20;
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(persistCalls, 1);

    // 1st bounded retry after cooldown also times out
    pClock += 200;
    persistSumm.update(pOwner);
    pClock += 20;
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(persistCalls, 2);

    // Subsequent calls with IDENTICAL input must NOT keep looping even after cooldown!
    pClock += 5000;
    persistSumm.update(pOwner);
    await settle();
    pClock += 5000;
    persistSumm.update(pOwner);
    await settle();
    assert.equal(persistCalls, 2, 'persistent timeouts on identical input must cap retries and never infinite-loop');

    // Brand-new step input resets eligibility cleanly
    pOwner.progress.step = 3;
    pOwner.progress.steps.push({ step: 3, actions: [{ label: '点击确认', state: 'done' }], reasoning: 'New step', reply: '' });
    pClock += 500;
    persistSumm.update(pOwner);
    await settle();
    assert.equal(persistCalls, 3, 'new step input must be allowed after persistent timeout on old input');
    persistSumm.close();

    results.i4r5ProgressSummaryTimeout = { passed: true, errCalls, transientCalls, persistCalls };
  }

  // =========================================================================
  // 6. I4-R4 #4: `dsh-plugin.mjs` Cold-Start Lazy `import()` Audit & Sync Exports
  // =========================================================================
  {
    const pluginSrc = readFileSync(path.join(REPO_ROOT, 'mcp', 'dsh-plugin.mjs'), 'utf8');
    const mustBeLazy = [
      './learned-index.mjs',
      './experience-learner.mjs',
      './experience.mjs',
      './handoff-store.mjs',
      './diagnostics.mjs',
      './browser-extension-install.mjs',
      './cross-lane-guard.mjs',
      './state-graph.mjs',
      './invisible-text-guard.mjs',
      './artifact-bridge.mjs',
      './browser-errors.mjs',
      './background-desktop.mjs',
      './policy.mjs',
      './session-tools.mjs',
    ];
    for (const mod of mustBeLazy) {
      const staticRe = new RegExp(`^import\\s+[\\s\\S]*?from\\s+['"]${mod.replace('.', '\\.')}['"]`, 'm');
      assert.equal(staticRe.test(pluginSrc), false, `${mod} must NOT be statically imported at top level of dsh-plugin.mjs`);
    }
    for (const directLazy of [
      './learned-index.mjs',
      './experience-learner.mjs',
      './handoff-store.mjs',
      './diagnostics.mjs',
      './browser-extension-install.mjs',
      './cross-lane-guard.mjs',
      './background-desktop.mjs',
      './policy.mjs',
      './session-tools.mjs',
    ]) {
      assert.ok(pluginSrc.includes(`import('${directLazy}')`), `${directLazy} must be loaded via cached dynamic import()`);
    }

    // Verify all synchronous exports work immediately without pre-loading lazy modules
    assert.equal(resolveCustomExtensionBrowser('D:\\Any\\chromium.exe', { lookup: () => 'chromium' }), 'chromium');
    assert.ok(Array.isArray(resolveExtensionBrowsersFor({ browserApp: 'auto' }, { env: {} })));
    assert.equal(computeExtensionHostFingerprint({ pluginRoot: '' }), null);
    assert.deepEqual(
      extractActiveAppHint({ steps: [{ lane: 'desktop', processName: 'et.exe', windowTitle: 'Q4.xlsx' }] }),
      { key: 'win:wps#et', queryHint: 'win:wps#et wps表格' },
    );
    assert.equal(
      matchHandoffVerifyTarget(
        { where: { origin: 'https://a.test' } },
        'snapshot',
        {},
        { content: [{ type: 'text', text: JSON.stringify({ ok: true, url: 'https://a.test/home' }) }] },
      ).matched,
      true,
    );
    const bridge = createHostTaintBridge();
    assert.equal(typeof bridge.ledger.setUserScope, 'function');

    // Measure isolated cold import latency (single fresh Node process)
    const pluginUrl = pathToFileURL(path.join(REPO_ROOT, 'mcp', 'dsh-plugin.mjs')).href;
    const coldMs = Number(
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const t0=performance.now(); await import(${JSON.stringify(pluginUrl)}); console.log((performance.now()-t0).toFixed(2));`,
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            NODE_ENV: 'test',
            WCU_BROWSER_HEADLESS: '1',
            WCU_TEST_NO_TAKEOVER: '1',
            WCU_INDICATOR: '0',
            WCU_BIDI_OFFLINE: '1',
          },
        },
      ).trim(),
    );
    assert.ok(Number.isFinite(coldMs) && coldMs > 0, `expected valid cold import duration, got ${coldMs}`);

    results.i4r4ColdStartLazyImports = { passed: true, auditedLazyModules: mustBeLazy.length, coldImportMs: coldMs };
  }

  // =========================================================================
  // 7. Wave4D-5 R3 P1-2 + Honest Probes: `targetProbe()` never fabricates
  //    `activeTabs` from `connectedBrowsers`, resolves real tab records cleanly,
  //    and `extensionPipe()` awaits `readExtDiag()` cleanly
  // =========================================================================
  {
    const extHostDir = path.join(root, 'r3-p1-2-ext');
    mkdirSync(extHostDir, { recursive: true });
    const secretFile = path.join(extHostDir, 'secret');
    const stateFile = path.join(extHostDir, 'state.json');
    const userTabsFile = path.join(extHostDir, 'user-tabs.json');
    const runtimeStateFile = path.join(extHostDir, 'runtime-state.json');
    writeFileSync(secretFile, 's'.repeat(32));

    // 7a. Async diagnostics returning 2 connected browsers with 0 tab records ->
    //     extensionPipe awaits readExtDiag() and reports connectedBrowsers, while targetProbe honestly reports activeTabs === 0
    const probesOk = createHostDoctorProbes({
      getDesired: () => ({ desktopTarget: 'quiet', browserEnabled: true, browserExtension: true }),
      runtime: {
        browserExtension: { secretFile, stateFile },
        userTabsFile: path.join(extHostDir, 'missing-tabs.json'),
      },
      getExtensionDiagnostics: async () => ({
        connected: [
          { app: 'edge', extensionVersion: '0.2.0' },
          { app: 'chrome', extensionVersion: '0.2.0' },
        ],
      }),
    });
    const pipeResOk = await probesOk.extensionPipe();
    assert.equal(pipeResOk.connected, true);
    assert.equal(pipeResOk.connectedBrowsers.length, 2, 'extensionPipe must await readExtDiag() and report connectedBrowsers');
    const probeResOk = await probesOk.targetProbe();
    assert.equal(probeResOk.activeTabs, 0, 'targetProbe must NOT fabricate activeTabs from connectedBrowsers when 0 tab records exist');
    assert.equal(Object.hasOwn(probeResOk, 'authorizedTabCount'), false, 'targetProbe must NOT fabricate authorizedTabCount when stateFile omits it');

    // 7b. Real tab records in userTabsFile -> targetProbe resolves activeTabs > 0
    writeFileSync(userTabsFile, JSON.stringify({ tabs: [{ id: 't1' }, { id: 't2' }] }));
    const probesUserTabs = createHostDoctorProbes({
      getDesired: () => ({ desktopTarget: 'quiet', browserEnabled: true, browserExtension: true }),
      runtime: {
        browserExtension: { secretFile, stateFile },
        userTabsFile,
      },
    });
    const probeResUserTabs = await probesUserTabs.targetProbe();
    assert.equal(probeResUserTabs.activeTabs, 2, 'targetProbe must resolve activeTabs from real userTabsFile records');

    // 7c. Real activeTabs & authorizedTabCount in runtime stateFile -> targetProbe reports real counts
    writeFileSync(runtimeStateFile, JSON.stringify({ activeTabs: 3, authorizedTabCount: 1 }));
    const probesState = createHostDoctorProbes({
      getDesired: () => ({ desktopTarget: 'quiet', browserEnabled: true, browserExtension: true }),
      runtime: {
        stateFile: runtimeStateFile,
        browserExtension: { secretFile, stateFile },
        userTabsFile,
      },
    });
    const probeResState = await probesState.targetProbe();
    assert.equal(probeResState.activeTabs, 3, 'targetProbe must resolve real activeTabs from stateFile');
    assert.equal(probeResState.authorizedTabCount, 1, 'targetProbe must report real authorizedTabCount from stateFile');

    // 7d. Rejecting diagnostics -> targetProbe stays clean (zero unhandled rejection) and returns 0
    const probesFail = createHostDoctorProbes({
      getDesired: () => ({ desktopTarget: 'quiet', browserEnabled: true, browserExtension: true }),
      runtime: {
        browserExtension: { secretFile, stateFile },
        userTabsFile: path.join(extHostDir, 'missing-tabs.json'),
      },
      getExtensionDiagnostics: async () => {
        throw new Error('simulated diagnostics read failure');
      },
    });
    const probeResFail = await probesFail.targetProbe();
    assert.equal(probeResFail.activeTabs, 0, 'targetProbe must return 0 cleanly when diagnostics reject');

    results.r3P12TargetProbeAwaitExtDiag = {
      passed: true,
      idleActiveTabs: probeResOk.activeTabs,
      userTabsActiveTabs: probeResUserTabs.activeTabs,
      stateActiveTabs: probeResState.activeTabs,
      stateAuthorizedTabCount: probeResState.authorizedTabCount,
    };
  }

  // =========================================================================
  // 8. Wave4D-5 R3 P1-3 & P2-2: Unconfirmed/Pending/Verified-False Guard,
  //    Object `unsettledRisk`, and Relative URL Secret Redaction
  // =========================================================================
  {
    // 8a. Desktop type_text `{ ok: true, verified: false, verification: 'unconfirmed' }` & top-level `outcome` & `confirmed: false`
    const unconfirmedSlots = [
      {
        msgIndex: 1,
        blockIndex: -1,
        tool: 'set_value',
        isError: false,
        parsed: {
          ok: true,
          fieldLabel: 'Order Note',
          risks: ['unsaved_edit', 'pending_sync'],
          v7: { outcome: 'confirmed' },
        },
      },
      {
        msgIndex: 2,
        blockIndex: -1,
        tool: 'type_text',
        isError: false,
        parsed: {
          ok: true,
          fieldLabel: 'Memo',
          verified: false,
          verification: 'unconfirmed',
          settleRisks: ['unsaved_edit'],
        },
      },
      {
        msgIndex: 3,
        blockIndex: -1,
        tool: 'click',
        isError: false,
        parsed: {
          ok: true,
          fieldLabel: 'Top Outcome Pending',
          outcome: 'pending',
          settleRisks: ['unsaved_edit', 'pending_sync'],
        },
      },
      {
        msgIndex: 4,
        blockIndex: -1,
        tool: 'click',
        isError: false,
        parsed: {
          ok: true,
          fieldLabel: 'Verified False Override',
          v7: { outcome: 'confirmed' },
          verified: false,
          settleRisks: ['unsaved_edit'],
        },
      },
      {
        msgIndex: 5,
        blockIndex: -1,
        tool: 'click',
        isError: false,
        parsed: {
          ok: true,
          fieldLabel: 'Confirmed False Override',
          v7: { outcome: 'confirmed' },
          confirmed: false,
          settleRisks: ['pending_sync'],
        },
      },
      {
        msgIndex: 6,
        blockIndex: -1,
        tool: 'click',
        isError: false,
        parsed: {
          ok: true,
          fieldLabel: 'Unverified Step',
          verification: 'unverified',
          settleRisks: ['unsaved_edit'],
        },
      },
      {
        msgIndex: 7,
        blockIndex: -1,
        tool: 'click',
        isError: false,
        parsed: {
          ok: true,
          fieldLabel: 'Pending Verification',
          verification: 'pending',
          settleRisks: ['pending_sync'],
        },
      },
    ];
    const guardedAnchor = buildCompactionWorkingAnchor(unconfirmedSlots);
    assert.equal(guardedAnchor.confirmedSlots.length, 1, 'ONLY step 1 may register confirmedSlots; unconfirmed/pending/verified=false/confirmed=false MUST NOT');
    assert.ok(guardedAnchor.unsettledRisk.includes('unsaved_edit'), 'unsaved_edit must remain unsettled');
    assert.ok(guardedAnchor.unsettledRisk.includes('pending_sync'), 'pending_sync must remain unsettled');
    assert.ok(guardedAnchor.unsettledRisk.includes('type_text:unconfirmed'), 'desktop type_text unconfirmed must be recorded as unsettled risk');
    assert.equal(
      formatCausalStepNarrative('type_text', { ok: true, verified: false, verification: 'unconfirmed', fieldLabel: 'Memo' }),
      'type_text "Memo" -> unconfirmed',
    );
    assert.equal(
      formatCausalStepNarrative('click', { ok: true, outcome: 'pending', fieldLabel: 'Submit' }),
      'click "Submit" -> pending',
    );

    // 8b. Object entries in `parsed.unsettledRisk` + relative URL `?query` & `#hash` stripping
    const objRiskAnchor = buildCompactionWorkingAnchor([
      {
        msgIndex: 1,
        blockIndex: -1,
        tool: 'snapshot',
        isError: false,
        parsed: {
          ok: true,
          url: '/cb?token=top_secret_val#frag_secret',
          unsettledRisk: [
            { label: '/cb?token=secret_risk#hash_risk', kind: 'ignored_when_label_present' },
            { kind: 'pending_save_as' },
            { key: 'dialog_open' },
            { label: 'redirect:./oauth/callback?code=auth_secret_99#state_secret' },
            { label: '../return?api_key=sk_live_rel#top' },
            { label: '//bob:pw42@evil.test/hook?sig=proto_secret#h' },
            {},
          ],
          v7: { outcome: 'confirmed' },
        },
      },
      {
        msgIndex: 2,
        blockIndex: -1,
        tool: 'click',
        isError: false,
        parsed: {
          ok: true,
          fieldLabel: 'Single Obj Risk',
          unsettledRisk: { kind: 'single_obj_risk' },
          v7: { outcome: 'confirmed' },
        },
      },
    ]);
    const objRiskJson = JSON.stringify(objRiskAnchor);
    assert.equal(objRiskJson.includes('[object Object]'), false, 'object unsettledRisk MUST NEVER serialize to [object Object]');
    for (const secret of [
      'top_secret_val',
      'frag_secret',
      'secret_risk',
      'hash_risk',
      'auth_secret_99',
      'state_secret',
      'sk_live_rel',
      'proto_secret',
      'pw42',
    ]) {
      assert.equal(objRiskJson.includes(secret), false, `relative URL secret ${secret} must NEVER leak in Working Anchor`);
    }
    assert.ok(objRiskAnchor.unsettledRisk.includes('/cb'), `expected sanitized relative path /cb in ${JSON.stringify(objRiskAnchor.unsettledRisk)}`);
    assert.ok(objRiskAnchor.unsettledRisk.includes('pending_save_as'));
    assert.ok(objRiskAnchor.unsettledRisk.includes('dialog_open'));
    assert.ok(objRiskAnchor.unsettledRisk.includes('single_obj_risk'));
    assert.ok(objRiskAnchor.unsettledRisk.includes('redirect:./oauth/callback'));
    assert.ok(objRiskAnchor.unsettledRisk.includes('../return'));
    assert.ok(objRiskAnchor.unsettledRisk.includes('//evil.test/hook'));
    assert.equal(objRiskAnchor.confirmedSlots[0].target, '/cb');

    const relNarrative = formatCausalStepNarrative('snapshot', {
      ok: true,
      url: '/cb?token=secret_nav#frag_nav',
      v7: { outcome: 'confirmed' },
    });
    assert.equal(relNarrative, 'snapshot "/cb" -> confirmed');
    assert.equal(relNarrative.includes('secret_nav') || relNarrative.includes('frag_nav'), false);

    results.r3P13AndP22AnchorGuards = { passed: true, unsettledRisk: objRiskAnchor.unsettledRisk };
  }

  // =========================================================================
  // 9. Wave4D-5 R3 P2-3: Monotonic Compaction Cutoff (Zero Anchored-vs-Tail Inversion)
  // =========================================================================
  {
    // 9a. Image inversion repro: 1 anchored image BEFORE obs 6 + 7 tail images AFTER obs 6
    const invImgHistory = [{ role: 'user', content: [{ type: 'text', text: 'Monotonic image folding check' }] }];
    for (let s = 1; s <= 6; s++) {
      invImgHistory.push(makeWincuObs(s, { tool: 'snapshot', url: `https://mono.test/s${s}`, title: `S${s}` }));
      if (s === 4) {
        invImgHistory.push(...makeReadImagePair('mono_ri_0', 'C:\\Temp\\windows-computer-use-mono-0.png', { imageData: 'IMG_DATA_0' }));
      }
    }
    for (let t = 1; t <= 7; t++) {
      invImgHistory.push(...makeReadImagePair(`mono_ri_${t}`, `C:\\Temp\\windows-computer-use-mono-${t}.png`, { imageData: `IMG_DATA_${t}` }));
    }
    const monoImgCompacted = compactHistoricalObservations(invImgHistory, { keepRecent: 3, keepRecentImages: 1, stride: 6 });
    const monoImgText = JSON.stringify(monoImgCompacted);
    // Chronological statuses for images 0..7: older images 0..5 MUST be folded; newer 6..7 remain inline!
    const imgFoldStates = [];
    for (let i = 0; i <= 7; i++) {
      const folded = monoImgText.includes(`[compacted wincu screenshot: windows-computer-use-mono-${i}.png]`);
      const inline = monoImgText.includes(`IMG_DATA_${i}`);
      assert.notEqual(folded, inline, `image ${i} must be exclusively folded or inline`);
      imgFoldStates.push(folded);
    }
    assert.deepEqual(
      imgFoldStates,
      [true, true, true, true, true, true, false, false],
      `older anchored image 0 MUST fold before newer tail images (zero inversion); got ${JSON.stringify(imgFoldStates)}`,
    );

    // Verify 20-step prefix stability across anchored + burst tail images stays <= 3 mutations
    const burstHistory = [{ role: 'user', content: [{ type: 'text', text: '20-step burst image stability' }] }];
    let burstMutations = 0;
    let prevBurst = null;
    for (let step = 1; step <= 20; step++) {
      if (step <= 6) {
        burstHistory.push(makeWincuObs(step, { tool: 'snapshot', url: `https://mono.test/b${step}`, title: `B${step}` }));
        if (step === 4) {
          burstHistory.push(...makeReadImagePair('b_ri_0', 'C:\\Temp\\windows-computer-use-b0.png', { imageData: 'B_IMG_0' }));
        }
      } else {
        burstHistory.push(...makeReadImagePair(`b_ri_${step}`, `C:\\Temp\\windows-computer-use-b${step}.png`, { imageData: `B_IMG_${step}` }));
      }
      const cur = compactHistoricalObservations(burstHistory, { keepRecent: 3, keepRecentImages: 1, stride: 6 });
      if (prevBurst && JSON.stringify(cur.slice(0, prevBurst.length)) !== JSON.stringify(prevBurst)) {
        burstMutations++;
      }
      prevBurst = cur;
    }
    assert.ok(burstMutations <= 3, `20-step anchored+tail image burst must have <= 3 prefix mutations, got ${burstMutations}`);

    // 9b. Action-outline inversion repro: 2 anchored heavy batch actions BEFORE obs 6 + 8 tail heavy batch actions AFTER obs 6
    const makeHeavyBatch = (id) => ({
      role: 'tool',
      toolName: 'mcp__wincu__windows_computer_use_batch',
      content: JSON.stringify({
        ok: true,
        action: 'batch',
        completed: 2,
        results: [{ ok: true, detail: `BATCH_RAW_${id}_` + 'R'.repeat(700) }],
        v7: { outcome: 'confirmed' },
      }),
    });
    const invActHistory = [{ role: 'user', content: [{ type: 'text', text: 'Monotonic action compaction check' }] }];
    for (let s = 1; s <= 6; s++) {
      invActHistory.push(makeWincuObs(s, { tool: 'snapshot', url: `https://mono.test/a${s}`, title: `A${s}` }));
      if (s === 2) invActHistory.push(makeHeavyBatch(0));
      if (s === 4) invActHistory.push(makeHeavyBatch(1));
    }
    for (let t = 2; t <= 9; t++) {
      invActHistory.push(makeHeavyBatch(t));
    }
    const monoActCompacted = compactHistoricalObservations(invActHistory, {
      keepRecent: 3,
      keepRecentActionOutlines: 2,
      stride: 6,
    });
    const monoActText = JSON.stringify(monoActCompacted);
    const actCompactStates = [];
    for (let i = 0; i <= 9; i++) {
      actCompactStates.push(!monoActText.includes(`BATCH_RAW_${i}_`));
    }
    assert.deepEqual(
      actCompactStates,
      [true, true, true, true, true, true, false, false, false, false],
      `older anchored actions 0..1 MUST compact before newer tail actions (zero inversion); got ${JSON.stringify(actCompactStates)}`,
    );

    results.r3P23MonotonicCompaction = { passed: true, burstMutations };
  }

  // =========================================================================
  // 10. Wave4D-5 R3 P2-1: Turn Report `read_image` Regex + `(images=N)` & `privacyCurtain` Skip
  // =========================================================================
  {
    const reportBuilt = buildOfflineTurnReport({
      sessionId: 'sess-r3-p2-1',
      turnId: '7',
      steps: [
        {
          index: 1,
          tool: 'windows_computer_use_snapshot',
          ok: true,
          status: 'observed',
          workingAnchor: '[Working Anchor] confirmedSlots=1[snapshot(Dashboard)] unsettledRisk=none',
        },
        {
          index: 2,
          tool: 'read_image',
          ok: true,
          status: 'observed',
          compacted: true,
          message: {
            content: [{ type: 'text', text: '[compacted wincu screenshot: windows-computer-use-123.png] (images=3)' }],
          },
        },
        {
          index: 3,
          tool: 'read_image',
          ok: true,
          status: 'observed',
          message: {
            content: [{ type: 'text', text: '[compacted wincu screenshot: wcu-shot-456.png]' }],
          },
        },
        {
          index: 4,
          tool: 'read_image',
          ok: true,
          status: 'observed',
          message: {
            content: [{ type: 'text', text: '[compacted image: read_image] (images=2)' }],
          },
        },
        {
          index: 5,
          tool: 'windows_computer_use_type_text',
          ok: true,
          privacyCurtain: true,
          workingAnchor: '[Working Anchor] LEAKED_PRIVACY_CURTAIN_ANCHOR',
        },
        {
          index: 6,
          tool: 'windows_computer_use_type_text',
          ok: true,
          receipt: { privacyCurtain: true, workingAnchor: '[Working Anchor] LEAKED_RECEIPT_PRIVACY_ANCHOR' },
        },
      ],
    }, { locale: 'en' });

    assert.equal(
      reportBuilt.readImageCompactedCount,
      6,
      `turn-report must count [compacted wincu screenshot: ...] (images=3) + (1) + [compacted image: read_image] (images=2) = 6, got ${reportBuilt.readImageCompactedCount}`,
    );
    assert.ok(reportBuilt.html.includes('data-wcu-read-image-compacted="6"'));
    assert.equal(reportBuilt.workingAnchor.includes('LEAKED_PRIVACY_CURTAIN_ANCHOR'), false, 'extractWorkingAnchorSummary must skip privacyCurtain steps');
    assert.equal(reportBuilt.workingAnchor.includes('LEAKED_RECEIPT_PRIVACY_ANCHOR'), false, 'extractWorkingAnchorSummary must skip receipt.privacyCurtain steps');
    assert.ok(reportBuilt.workingAnchor.includes('Dashboard'), 'non-privacy earlier step Working Anchor must still be surfaced');

    results.r3P21TurnReportCompactedAndPrivacy = {
      passed: true,
      readImageCompactedCount: reportBuilt.readImageCompactedCount,
      workingAnchor: reportBuilt.workingAnchor,
    };
  }

  // =========================================================================
  // 11. Wave4D-5 Doctor Regression: Non-win32 / WSL2 NAT Skips Windows 4-DLL Error
  //     While Keeping Strict Windows 4-DLL SHA-256 Enforcement
  // =========================================================================
  {
    const linuxSkipped = inspectNativeDllManifest({ platform: 'linux' });
    assert.equal(linuxSkipped.applicable, false);
    assert.equal(linuxSkipped.checked, false);
    assert.equal(linuxSkipped.ok, true);
    assert.equal(linuxSkipped.status, 'skipped');
    assert.equal(linuxSkipped.healthy, true);
    assert.equal(linuxSkipped.code, 'NOT_APPLICABLE');

    const healthyProbes = {
      desktopBackend: { bridgeState: 'connected', registeredTools: 26, configuredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true },
      extensionPipe: { enabled: true, listener: { state: 'listening' }, hostStatus: { state: 'connected' }, secretReadable: true, configReadable: true },
      extensionConnection: { enabled: true, connected: [{ app: 'edge', extensionVersion: '0.2.0', capabilities: { handoffSync: 1 } }] },
      targetProbe: { activeTabs: 1, managedBrowserAlive: true },
    };
    const natPortPath = '/mnt/c/Users/Alice/AppData/Local/Google/Chrome/User Data/DevToolsActivePort';
    const wslNatReport = await runFourLayerDoctor(healthyProbes, {
      env: { WSL_DISTRO_NAME: 'Ubuntu-24.04', DISPLAY: ':0', WCU_WIN_LOCALAPPDATA: '/mnt/c/Users/Alice/AppData/Local' },
      deps: {
        platform: 'linux',
        wsl: true,
        networkingMode: 'nat',
        existsSync: (p) => p === '/tmp/.X11-unix/X0',
        lstatSync: (p) => (p === natPortPath ? { isFile: () => true, size: 42 } : (() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); })()),
        readFileSync: (p) => (p === natPortPath ? '9222\n/devtools/browser/abc\n' : ''),
        findLinuxBrowserExecutable: () => ({ key: 'chromium', name: 'Chromium', path: '/usr/bin/chromium' }),
      },
    });
    assert.equal(wslNatReport.layers[0].status, 'ok', 'WSL2 Linux host must not fail Layer 1 on Windows DLL manifest');
    assert.equal(wslNatReport.nativeManifest.status, 'skipped');
    assert.equal(wslNatReport.overall, 'warn', 'WSL2 NAT overall must be warn, not NATIVE_MANIFEST_INTEGRITY_ERROR');

    // On Windows (platform: 'win32'), tampered/missing DLL MUST still strictly fail with status: 'error'
    const badWinNativeDir = path.join(root, 'r3-win32-bad-native');
    mkdirSync(badWinNativeDir, { recursive: true });
    const pkgVer = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version;
    const badHelpers = {};
    for (const h of EXPECTED_NATIVE_DLL_HELPERS) {
      const file = `wcu-${h}-netfx.dll`;
      const bytes = Buffer.from(`MZ-${h}`);
      writeFileSync(path.join(badWinNativeDir, file), h === 'ocr' ? Buffer.from('TAMPERED') : bytes);
      badHelpers[h] = {
        file,
        sourceHash: '0123456789abcdef',
        sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      };
    }
    writeFileSync(path.join(badWinNativeDir, 'manifest.json'), JSON.stringify({
      schemaVersion: 1,
      version: pkgVer,
      runtime: 'netfx-clr4',
      helpers: badHelpers,
    }));
    const winTamperedReport = await runFourLayerDoctor(healthyProbes, {
      deps: { platform: 'win32', nativeDir: badWinNativeDir },
    });
    assert.equal(winTamperedReport.layers[0].status, 'error');
    assert.equal(winTamperedReport.layers[0].healthy, false);
    assert.equal(winTamperedReport.layers[0].code, 'NATIVE_MANIFEST_INTEGRITY_ERROR');
    assert.equal(winTamperedReport.overall, 'error');

    results.doctorNonWin32SkipAndWin32Strict = { passed: true, wslOverall: wslNatReport.overall, winCode: winTamperedReport.layers[0].code };
  }

  // =========================================================================
  // 12. Issue #267: Working Anchor Surface Dedup, Active Scoping, Commit-Confirmed
  //     Plan/Dirty/Handoff Lifecycle & Compaction / Fork / Restore Semantics
  // =========================================================================
  {
    const livePluginRoot = path.join(root, 'live-issue-267-plugin');
    const livePeers = path.join(livePluginRoot, 'node_modules', '@deepseek-ai');
    mkdirSync(path.join(livePeers, 'dsh-mcp-client'), { recursive: true });
    cpSync(path.join(REPO_ROOT, 'mcp'), path.join(livePluginRoot, 'mcp'), {
      recursive: true,
      filter: (src) => !/^FILE_(LOG|INDEX|HISTORY)\./.test(path.basename(String(src))) && !String(src).endsWith('.file-log.lock'),
    });
    cpSync(path.join(REPO_ROOT, 'package.json'), path.join(livePluginRoot, 'package.json'));
    for (const pkg of ['schemastery', 'cosmokit']) {
      symlinkSync(path.join(REPO_ROOT, 'node_modules', '@deepseek-ai', pkg), path.join(livePeers, pkg), 'junction');
    }
    writeFileSync(
      path.join(livePeers, 'dsh-mcp-client', 'package.json'),
      JSON.stringify({ name: '@deepseek-ai/dsh-mcp-client', version: '0.2.2', type: 'module', main: './index.mjs' }),
    );
    writeFileSync(
      path.join(livePeers, 'dsh-mcp-client', 'index.mjs'),
      'export const name = "dsh-mcp-client-stub"; export function apply() {}\n',
    );
    const liveAdapter = await import(pathToFileURL(path.join(livePluginRoot, 'mcp', 'dsh-plugin.mjs')).href);

    const hooks = new Map();
    const routes = new Map();
    const disposers = [];
    let registeredWincuCmd = null;
    const liveCtx = {
      logger: { info() {}, warn() {}, error() {} },
      tools: { schemas: () => [] },
      get: () => undefined,
      emit() {},
      effect(fn) {
        const cleanup = fn();
        if (typeof cleanup === 'function') disposers.push(cleanup);
        return () => {};
      },
      on(event, handler, opts) {
        const list = hooks.get(event) ?? [];
        if (opts?.prepend) list.unshift(handler);
        else list.push(handler);
        hooks.set(event, list);
        return () => {
          const cur = hooks.get(event);
          if (!cur) return;
          const idx = cur.indexOf(handler);
          if (idx >= 0) cur.splice(idx, 1);
        };
      },
      inject(names, fn) {
        if (names.length === 1 && names[0] === 'commands') {
          fn({
            ...liveCtx,
            commands: {
              register(cmd) {
                registeredWincuCmd = cmd;
                return () => { registeredWincuCmd = null; };
              },
            },
          });
        }
        if (names.includes('webServer')) {
          fn({
            ...liveCtx,
            webServer: {
              port: 7000,
              register({ path: routePath, handler }) {
                routes.set(routePath, handler);
                return () => { routes.delete(routePath); };
              },
            },
          });
        }
        return () => {};
      },
      plugin() {
        return { dispose: async () => {}, await: async () => {}, then: (r) => Promise.resolve().then(r) };
      },
    };

    const runChain = async (eventName, args, finalFn) => {
      const list = hooks.get(eventName) ?? [];
      let idx = 0;
      const invoke = async () => (idx >= list.length ? await finalFn() : await list[idx++](...args, invoke));
      return await invoke();
    };
    const emitSessionEvent = (sess, ev) => {
      for (const fn of hooks.get('session/event') ?? []) fn(sess, ev);
    };
    const isAnchorMsg = (m) =>
      m?.role === 'user' && m?.source?.kind === 'plugin:windows-computer-use' && m?.source?.form === 'working-anchor';

    // Faithful DSH Session surface double (supports surface.nodes, eventAt, deriveEventMessage,
    // deriveMessages, surfaceOp replace, fork, restore, and optional legacy events-only mode).
    const createSurfaceSession = (id, { seedEvents = [], legacyOnly = false } = {}) => {
      const log = [];
      const nodes = [];
      let replaceGeneration = 0;
      const deriveEventMessage = (ev) => {
        if (!ev) return null;
        if (ev.type === 'user/message') return ev.data;
        if (ev.type === 'assistant/message' || ev.type === 'tool/result') return ev.data?.message ?? null;
        return null;
      };
      const sess = {
        id,
        get events() { return [...log]; },
        snapshotEvents() { return [...log]; },
        append(type, data, opts = {}) {
          const ev = {
            type,
            seq: log.length,
            data: structuredClone(data),
            ...(opts?.surfaceOp !== undefined ? { surfaceOp: structuredClone(opts.surfaceOp) } : {}),
            ...(opts?.sourceEventSeqs !== undefined ? { sourceEventSeqs: [...opts.sourceEventSeqs] } : {}),
          };
          if (type === 'user/message' || type === 'assistant/message' || type === 'tool/result') {
            const op = ev.surfaceOp ?? 'append';
            if (op === 'append') {
              nodes.push(ev.seq);
            } else if (op && typeof op === 'object' && op.op === 'replace') {
              const sIdx = nodes.indexOf(op.start);
              const eIdx = nodes.indexOf(op.end);
              assert.ok(sIdx >= 0 && eIdx >= sIdx, `invalid replace range ${op.start}..${op.end}`);
              nodes.splice(sIdx, eIdx - sIdx + 1, ev.seq);
              replaceGeneration += 1;
            }
          }
          log.push(ev);
          emitSessionEvent(sess, ev);
          return ev;
        },
        replaceRange(startSeq, endSeq, summaryText = '[Compacted summary]') {
          const sIdx = nodes.indexOf(startSeq);
          const eIdx = nodes.indexOf(endSeq);
          const shadowed = nodes.slice(sIdx, eIdx + 1);
          return sess.append('user/message', {
            id: `compact-${log.length}`,
            role: 'user',
            source: { kind: 'plugin:live-compact', form: 'compaction-summary' },
            content: [{ type: 'text', text: summaryText }],
          }, { surfaceOp: { op: 'replace', start: startSeq, end: endSeq }, sourceEventSeqs: shadowed });
        },
        fork(childId, throughSeq = log.length - 1) {
          return createSurfaceSession(childId, { seedEvents: log.slice(0, throughSeq + 1), legacyOnly });
        },
      };
      if (!legacyOnly) {
        sess.surface = {
          get nodes() { return [...nodes]; },
          get replaceGeneration() { return replaceGeneration; },
        };
        sess.eventAt = (seq) => log[seq];
        sess.deriveEventMessage = deriveEventMessage;
        sess.deriveMessages = () => nodes.map((seq) => deriveEventMessage(log[seq])).filter(Boolean);
      }
      for (const raw of seedEvents) {
        const ev = structuredClone(raw);
        if (ev.type === 'user/message' || ev.type === 'assistant/message' || ev.type === 'tool/result') {
          const op = ev.surfaceOp ?? 'append';
          if (op === 'append') nodes.push(ev.seq);
          else if (op && typeof op === 'object' && op.op === 'replace') {
            const sIdx = nodes.indexOf(op.start);
            const eIdx = nodes.indexOf(op.end);
            if (sIdx >= 0 && eIdx >= sIdx) {
              nodes.splice(sIdx, eIdx - sIdx + 1, ev.seq);
              replaceGeneration += 1;
            }
          }
        }
        log.push(ev);
      }
      return sess;
    };

    const runCommittedStep = async (agentObj, turn, claimed = [], { commit = true, abortAfterPreStep = false, appendThrows = false } = {}) => {
      const dec = await runChain(
        'agent/pre-step',
        [{ agent: agentObj, turn, messages: claimed }],
        async () => ({ kind: 'enter', messages: [...claimed] }),
      );
      if (!commit || abortAfterPreStep || dec?.kind !== 'enter') {
        return { dec, committed: [], requestMessages: agentObj.session.deriveMessages?.() ?? [] };
      }
      const committed = [];
      for (const msg of dec.messages ?? []) {
        if (appendThrows) {
          // Simulate host append throwing before event enters log.
          return { dec, committed, failed: true, requestMessages: agentObj.session.deriveMessages?.() ?? [] };
        }
        committed.push(agentObj.session.append('user/message', msg, { surfaceOp: 'append' }));
      }
      const requestMessages = agentObj.session.deriveMessages?.() ?? [];
      return { dec, committed, requestMessages };
    };

    const prevDshHome267 = process.env.DSH_HOME;
    const isoDshHome267 = path.join(root, 'iso-dsh-267');
    mkdirSync(path.join(isoDshHome267, 'dsh-computer-use-win'), { recursive: true });
    process.env.DSH_HOME = isoDshHome267;
    try {
      await liveAdapter.apply(liveCtx, {
        computerUseEnabled: true,
        browserEnabled: true,
        browserExtension: false,
        indicatorEnabled: false,
        progressOverlayEnabled: false,
        taskListMode: 'plan',
      });

      const execWcu = (agentObj, shortTool, args, responseObj) =>
        runChain(
          'tools/execute',
          [{ name: `mcp__wincu__windows_computer_use_${shortTool}`, arguments: args, agent: agentObj }],
          async () => ({ isError: false, content: [{ type: 'text', text: JSON.stringify(responseObj) }] }),
        );

      // 12a. Core #267 repro: 9 WCU steps in Turn 1 -> turn/end -> Turn 2 (3 pure-code steps),
      //      Turn 3 (1 zero-tool reply), Turn 4 (33 pure-code steps) => 0 new working-anchor injections,
      //      even after Live Compact replaces Turn 1's anchor!
      const s1 = createSurfaceSession('sess-267-main');
      const a1 = { id: s1.id, session: s1, phase: { kind: 'running', turn: 1 } };
      s1.append('turn/start', { turn: 1 });
      // Provide plan on step 1 so planNudge does not interfere with 12a; execute 9 WCU desktop steps.
      await execWcu(a1, 'snapshot', { plan: ['Inspect', 'Edit', 'Verify'], task: 'Inspect' }, {
        ok: true, action: 'snapshot', window: { name: 'Editor - Demo', processName: 'notepad.exe', nativeWindowHandle: 4001 },
      });
      for (let i = 2; i <= 9; i++) {
        await execWcu(a1, i <= 4 ? 'click' : 'snapshot', { nativeWindowHandle: 4001 }, {
          ok: true, action: i <= 4 ? 'click' : 'snapshot', window: { name: 'Editor - Demo', processName: 'notepad.exe', nativeWindowHandle: 4001 },
          ...(i === 6 ? { handoffState: 'awaiting_human' } : {}), // stale step handoffState must NOT override live idle!
        });
      }
      // Step in Turn 1 emits anchor ONCE (and verifies stale step handoffState is NOT resurrected while idle)
      const t1Step1 = await runCommittedStep(a1, 1, []);
      const t1Anchors1 = t1Step1.committed.filter((e) => isAnchorMsg(e.data));
      assert.equal(t1Anchors1.length, 1, 'active Turn 1 at 9 steps must emit Working Anchor once');
      assert.match(t1Anchors1[0].data.content[0].text, /\[Working Anchor\] steps=9 writes=3/);
      assert.equal(t1Anchors1[0].data.content[0].text.includes('handoff='), false, 'old step handoffState must NOT override live idle');
      const t1AnchorSeq = t1Anchors1[0].seq;

      // Active Turn 1: 32 more unchanged steps MUST inject 0 additional anchors!
      let activeTurnExtra = 0;
      for (let k = 0; k < 32; k++) {
        const res = await runCommittedStep(a1, 1, []);
        activeTurnExtra += res.committed.filter((e) => isAnchorMsg(e.data)).length;
      }
      assert.equal(activeTurnExtra, 0, '32 unchanged steps in active WCU turn must add 0 duplicate anchors');

      // End Turn 1 cleanly
      s1.append('turn/end', { turn: 1, reason: { kind: 'completed' } });

      // Turn 2 (3 pure-code steps), Turn 3 (1 zero-tool reply), Turn 4 (33 pure-code steps)
      let crossTurnInjections = 0;
      for (const [turnNum, stepCount] of [[2, 3], [3, 1], [4, 33]]) {
        a1.phase = { kind: 'running', turn: turnNum };
        s1.append('turn/start', { turn: turnNum });
        for (let stepIdx = 0; stepIdx < stepCount; stepIdx++) {
          const claimed = stepIdx === 0
            ? [{ id: `u-${turnNum}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `Pure code task turn ${turnNum}` }] }]
            : [];
          const res = await runCommittedStep(a1, turnNum, claimed);
          crossTurnInjections += res.committed.filter((e) => isAnchorMsg(e.data)).length;
        }
        // Compact Turn 1's anchor mid-Turn 4: completed old WCU task MUST NOT zombie-resurrect!
        if (turnNum === 4) {
          s1.replaceRange(t1AnchorSeq, t1AnchorSeq, '[Compacted old desktop turn 1]');
          for (let afterCut = 0; afterCut < 5; afterCut++) {
            const resAfterCut = await runCommittedStep(a1, turnNum, []);
            crossTurnInjections += resAfterCut.committed.filter((e) => isAnchorMsg(e.data)).length;
          }
        }
        s1.append('turn/end', { turn: turnNum, reason: { kind: 'completed' } });
      }
      assert.equal(crossTurnInjections, 0, 'Turns 2(3)+3(1)+4(33+5 post-compact) pure-code steps must inject 0 old anchors');

      // Unknown turn (undefined) after completed Turn 1 must ALSO inject 0!
      const unknownTurnRes = await runCommittedStep({ id: s1.id, session: s1, phase: { kind: 'idle' } }, undefined, []);
      assert.equal(unknownTurnRes.committed.filter((e) => isAnchorMsg(e.data)).length, 0, 'unknown turn after done timeline must inject 0');

      // Turn 5: actually calls a WCU tool -> priorContext resumes cross-turn continuity cleanly!
      a1.phase = { kind: 'running', turn: 5 };
      s1.append('turn/start', { turn: 5 });
      await execWcu(a1, 'snapshot', { plan: ['Continue'], task: 'Continue', nativeWindowHandle: 4001 }, {
        ok: true, action: 'snapshot', window: { name: 'Editor - Demo', processName: 'notepad.exe', nativeWindowHandle: 4001 },
      });
      const t5Res = await runCommittedStep(a1, 5, []);
      const t5Anchors = t5Res.committed.filter((e) => isAnchorMsg(e.data));
      assert.equal(t5Anchors.length, 1, 'Turn 5 after real WCU call must resume continuity anchor via priorContext');
      assert.match(t5Anchors[0].data.content[0].text, /steps=1.*prev=t1:/);

      // Ended with stopped/failed: next pure-code turn must NOT treat it as active either!
      s1.append('turn/end', { turn: 5, reason: { kind: 'aborted', reason: { kind: 'user' } } });
      a1.phase = { kind: 'running', turn: 6 };
      s1.append('turn/start', { turn: 6 });
      const t6AfterStop = await runCommittedStep(a1, 6, []);
      assert.equal(t6AfterStop.committed.filter((e) => isAnchorMsg(e.data)).length, 0, 'stopped prior turn must not inject on pure-code turn');
      s1.append('turn/end', { turn: 6, reason: { kind: 'completed' } });

      // 12b. Human-typed identical text MUST NOT suppress plugin anchor; A -> B -> A MUST re-emit;
      //      Summary + one-shot PLAN_NUDGE fading MUST NOT re-emit identical summary;
      //      Reject / abort / append failure MUST NOT consume planNudge; next turn planNudge MUST fire!
      const s2 = createSurfaceSession('sess-267-semantics');
      const a2 = { id: s2.id, session: s2, phase: { kind: 'running', turn: 1 } };
      s2.append('turn/start', { turn: 1 });
      // 5 list_windows probe steps WITHOUT plan -> triggers BOTH 5-step summary AND needsPlanNudge!
      for (let i = 1; i <= 5; i++) {
        await execWcu(a2, 'list_windows', {}, {
          ok: true, action: 'list_windows', windows: [{ name: 'Doc.txt - Notepad', processName: 'notepad.exe', nativeWindowHandle: 5001 }],
          window: { name: 'Doc.txt - Notepad', processName: 'notepad.exe', nativeWindowHandle: 5001 },
        });
      }
      // Human types the exact expected anchor text first!
      const spoofedText = '[Working Anchor] steps=5 writes=0 downloads=0';
      s2.append('user/message', {
        id: 'human-spoof-1',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: spoofedText }],
      }, { surfaceOp: 'append' });

      // Upstream reject BEFORE commit -> must NOT consume planNudge!
      const disposeReject = liveCtx.on('agent/pre-step', async () => ({ kind: 'reject', reason: 'test_reject' }), { prepend: false });
      const rejected = await runCommittedStep(a2, 1, []);
      disposeReject();
      assert.equal(rejected.dec.kind, 'reject');

      // Abort & append failure before commit -> must NOT consume planNudge!
      const aborted = await runCommittedStep(a2, 1, [], { abortAfterPreStep: true });
      assert.equal(aborted.dec.messages.filter(isAnchorMsg).length, 1);
      assert.ok(aborted.dec.messages.at(-1).content[0].text.includes(PLAN_NUDGE_TEXT), 'planNudge must survive earlier reject');
      const failedAppend = await runCommittedStep(a2, 1, [], { appendThrows: true });
      assert.equal(failedAppend.failed, true);
      assert.ok(failedAppend.dec.messages.at(-1).content[0].text.includes(PLAN_NUDGE_TEXT), 'planNudge must survive earlier abort');

      // Real commit succeeds despite human-typed identical text!
      const firstCommit = await runCommittedStep(a2, 1, []);
      const firstAnchorEv = firstCommit.committed.find((e) => isAnchorMsg(e.data));
      assert.ok(firstAnchorEv, 'human-typed identical text must NOT suppress plugin anchor');
      assert.ok(firstAnchorEv.data.content[0].text.includes(spoofedText));
      assert.ok(firstAnchorEv.data.content[0].text.includes(PLAN_NUDGE_TEXT), 'planNudge must commit on retry after append failure');

      // Next step: planNudge is now confirmed consumed -> summary A stays unchanged -> MUST NOT re-emit A!
      const afterPlanFade = await runCommittedStep(a2, 1, []);
      assert.equal(afterPlanFade.committed.filter((e) => isAnchorMsg(e.data)).length, 0, 'fading one-shot PLAN_NUDGE must NOT spuriously re-emit identical summary');

      // A -> B -> C -> A via pause handoff (B) -> resume (C: resuming_verify) -> stop back to idle (exact A!)
      const callHandoffRoute = async (method, bodyObj = null, query = '') => {
        const handler = routes.get('/dsh-computer-use-win/api/handoff');
        assert.equal(typeof handler, 'function', 'handoff route must be registered');
        const payload = bodyObj ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null;
        let statusCode = 0;
        let outBody = '';
        const req = {
          method,
          url: '/dsh-computer-use-win/api/handoff' + query,
          headers: {
            host: '127.0.0.1:7000',
            origin: 'http://127.0.0.1:7000',
            'sec-fetch-site': 'same-origin',
            'x-wcu-request': '1',
            ...(payload ? { 'content-type': 'application/json' } : {}),
          },
          socket: { remoteAddress: '127.0.0.1' },
          async *[Symbol.asyncIterator]() { if (payload) yield payload; },
        };
        const res = {
          destroyed: false,
          writableEnded: false,
          headersSent: false,
          writeHead(s) { statusCode = s; this.headersSent = true; },
          end(b) { outBody = String(b ?? ''); this.writableEnded = true; },
        };
        await handler(req, res);
        return { statusCode, body: outBody ? JSON.parse(outBody) : null };
      };
      const stopActiveHandoff = async (sid) => {
        const snap = await callHandoffRoute('GET', null, `?sessionId=${encodeURIComponent(sid)}`);
        assert.equal(snap.statusCode, 200);
        const stopRes = await callHandoffRoute('POST', {
          op: 'stop',
          handoffId: snap.body?.handoffId,
          revision: snap.body?.current?.revision,
          sessionId: sid,
          source: 'chat_card',
        });
        assert.equal(stopRes.statusCode, 200, `stop failed: ${JSON.stringify(stopRes.body)}`);
        return stopRes;
      };
      const pause1 = await registeredWincuCmd.handler({ commandId: 'p267-1', agent: a2, rawInput: 'pause', sessionId: s2.id });
      assert.equal(pause1.kind, 'success');
      const stepB = await runCommittedStep(a2, 1, []);
      const anchorB = stepB.committed.find((e) => isAnchorMsg(e.data));
      assert.ok(anchorB && anchorB.data.content[0].text.includes('handoff=paused_by_user'), 'transition A->B must emit B');
      // Another session must NOT receive s2's paused handoff!
      const sOther = createSurfaceSession('sess-267-other');
      const aOther = { id: sOther.id, session: sOther, phase: { kind: 'running', turn: 1 } };
      const otherStep = await runCommittedStep(aOther, 1, []);
      assert.equal(otherStep.committed.filter((e) => isAnchorMsg(e.data)).length, 0, 'other session must not receive s2 handoff');
      // Unchanged step while paused -> 0 duplicates
      const stepB2 = await runCommittedStep(a2, 1, []);
      assert.equal(stepB2.committed.filter((e) => isAnchorMsg(e.data)).length, 0, 'unchanged paused step must skip');
      // Resume -> resuming_verify (C)
      const resume1 = await registeredWincuCmd.handler({ commandId: 'r267-1', agent: a2, rawInput: 'resume', sessionId: s2.id });
      assert.equal(resume1.kind, 'success');
      const stepC = await runCommittedStep(a2, 1, []);
      const anchorC = stepC.committed.find((e) => isAnchorMsg(e.data));
      assert.ok(anchorC && anchorC.data.content[0].text.includes('handoff=resuming_verify'), 'transition B->C must emit resuming_verify');
      // Clear handoff back to idle via stop without incrementing step count -> exact A -> B -> C -> A MUST re-emit A!
      await stopActiveHandoff(s2.id);
      const stepA2 = await runCommittedStep(a2, 1, []);
      const anchorA2 = stepA2.committed.find((e) => isAnchorMsg(e.data));
      assert.ok(anchorA2 && !anchorA2.data.content[0].text.includes('handoff='), 'A->B->C->A transition MUST re-emit A despite earlier A in history');
      assert.equal(anchorA2.data.content[0].text, spoofedText);

      // 12c. Compaction tests: unrelated cut, covered cut, in-place text tamper, heterogeneous block,
      //      and outer prepend:true cut AFTER await next() (same-step vs next-step boundary).
      const fillerSeq = s2.append('user/message', { id: 'filler-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'unrelated' }] }, { surfaceOp: 'append' }).seq;
      s2.replaceRange(fillerSeq, fillerSeq, '[Compacted unrelated]');
      const afterUnrelatedCut = await runCommittedStep(a2, 1, []);
      assert.equal(afterUnrelatedCut.committed.filter((e) => isAnchorMsg(e.data)).length, 0, 'unrelated compaction leaving latest anchor visible must not re-emit');

      // Cut range covering latest anchor -> active turn restores ONCE!
      s2.replaceRange(anchorA2.seq, anchorA2.seq, '[Compacted active anchor]');
      const afterCoveredCut = await runCommittedStep(a2, 1, []);
      const restoredEv = afterCoveredCut.committed.find((e) => isAnchorMsg(e.data));
      assert.ok(restoredEv && restoredEv.data.content[0].text === spoofedText, 'active turn must restore anchor once after covered cut');
      const afterRestoreQuiet = await runCommittedStep(a2, 1, []);
      assert.equal(afterRestoreQuiet.committed.filter((e) => isAnchorMsg(e.data)).length, 0, 'step after restore must stay quiet');

      // In-place text change without changing id (simulated via attachWorkingAnchorToDecision) & heterogeneous block
      const editedSameId = { ...restoredEv.data, content: [{ type: 'text', text: '[Working Anchor] [truncated]' }] };
      const decAfterEdit = attachWorkingAnchorToDecision({ kind: 'enter', messages: [] }, {
        steps: Array.from({ length: 5 }, () => ({ tool: 'list_windows', ok: true })),
      }, { existingMessages: [editedSameId] });
      assert.equal(decAfterEdit.messages.filter(isAnchorMsg).length, 1, 'altered text with same id must not suppress re-emission');
      const heteroMsg = { ...restoredEv.data, content: [{ type: 'text', text: spoofedText }, { type: 'image', mimeType: 'image/png', data: 'AA==' }] };
      const decAfterHetero = attachWorkingAnchorToDecision({ kind: 'enter', messages: [] }, {
        steps: Array.from({ length: 5 }, () => ({ tool: 'list_windows', ok: true })),
      }, { existingMessages: [heteroMsg] });
      assert.equal(decAfterHetero.messages.filter(isAnchorMsg).length, 1, 'heterogeneous non-text content must not be treated as equivalent');

      // Outer prepend:true plugin cutting AFTER await next() (Live Compact timing)
      let outerDidCut = false;
      const disposeOuterCompact = liveCtx.on('agent/pre-step', async (payload, next) => {
        const decision = await next();
        if (!outerDidCut) {
          outerDidCut = true;
          payload.agent.session.replaceRange(restoredEv.seq, restoredEv.seq, '[Outer post-next cut]');
        }
        return decision;
      }, { prepend: true });
      const sameStepOuterCut = await runCommittedStep(a2, 1, []);
      disposeOuterCompact();
      assert.equal(outerDidCut, true);
      // Honestly assert the Cordis outer post-next() boundary: current request lost the shadowed anchor,
      // and the very next observable agent/pre-step immediately recovers it for the active turn!
      assert.equal(sameStepOuterCut.requestMessages.some((m) => isAnchorMsg(m) && m.content?.[0]?.text === spoofedText), false);
      const nextStepRecover = await runCommittedStep(a2, 1, []);
      const recoveredAfterOuter = nextStepRecover.committed.find((e) => isAnchorMsg(e.data));
      assert.ok(recoveredAfterOuter && recoveredAfterOuter.data.content[0].text === spoofedText, 'next observable pre-step must recover anchor shadowed by outer post-next cut');

      // 12d. Turn 2 plan nudge MUST NOT be suppressed by Turn 1's earlier identical PLAN_NUDGE_TEXT!
      //      Dirty edit appear -> quiet -> Ctrl+S clear -> re-dirty same doc (<5 steps in Turn 2) -> re-emit!
      s2.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
      a2.phase = { kind: 'running', turn: 2 };
      s2.append('turn/start', { turn: 2 });
      // list_windows probe triggers Turn 2 planNudge despite Turn 1 having committed the exact same PLAN_NUDGE_TEXT
      await execWcu(a2, 'list_windows', {}, {
        ok: true, action: 'list_windows', windows: [{ name: 'notes.txt* - Notepad', processName: 'notepad.exe', nativeWindowHandle: 5002 }],
      });
      const t2PlanOnly = await runCommittedStep(a2, 2, []);
      const t2PlanMsg = t2PlanOnly.committed.find((e) => isAnchorMsg(e.data));
      assert.ok(t2PlanMsg && t2PlanMsg.data.content[0].text.includes(PLAN_NUDGE_TEXT), 'Turn 2 planNudge must NOT be suppressed by Turn 1 historical sentence');
      // Same-turn duplicate planNudge must NOT fire again after commit
      const t2PlanRepeat = await runCommittedStep(a2, 2, []);
      assert.equal(t2PlanRepeat.committed.filter((e) => isAnchorMsg(e.data)).length, 0, 'same-turn planNudge must not repeat after commit');

      // Now execute planned set_value producing dirty state (<5 steps in Turn 2)
      await execWcu(a2, 'set_value', { plan: ['Edit notes'], task: 'Edit notes', nativeWindowHandle: 5002, elementId: 'e1', value: 'x' }, {
        ok: true, action: 'set_value', windowObservation: { hwnd: 5002, title: 'notes.txt* - Notepad', processName: 'notepad.exe' },
        v7: { v: 1, backend: 'uia', dispatch: 'sent', outcome: 'confirmed' },
      });
      const t2Dirty1 = await runCommittedStep(a2, 2, []);
      const t2DirtyMsg1 = t2Dirty1.committed.find((e) => isAnchorMsg(e.data));
      assert.ok(t2DirtyMsg1, 'Turn 2 must emit dirty reminder');
      assert.match(t2DirtyMsg1.data.content[0].text, /UNSAVED:.*notes\.txt/i);
      // Next unchanged step in Turn 2 -> 0 duplicates!
      const t2DirtyQuiet = await runCommittedStep(a2, 2, []);
      assert.equal(t2DirtyQuiet.committed.filter((e) => isAnchorMsg(e.data)).length, 0, 'unchanged dirty step must skip');
      // Ctrl+S clears dirty state -> no dirty reminder
      await execWcu(a2, 'keypress', { nativeWindowHandle: 5002, keys: 'Ctrl+S' }, {
        ok: true, action: 'keypress', v7: { backend: 'uia', outcome: 'confirmed' },
      });
      const t2Clean = await runCommittedStep(a2, 2, []);
      assert.equal(t2Clean.committed.filter((e) => isAnchorMsg(e.data) && /UNSAVED:|UNCOMMITTED:/.test(e.data.content[0].text)).length, 0, 'Ctrl+S must clear dirty reminder');
      // Re-edit same doc in same turn -> dirty rev bumped -> MUST re-emit [UNSAVED: notes.txt]!
      await execWcu(a2, 'set_value', { nativeWindowHandle: 5002, elementId: 'e1', value: 'y' }, {
        ok: true, action: 'set_value', windowObservation: { hwnd: 5002, title: 'notes.txt* - Notepad', processName: 'notepad.exe' },
        v7: { v: 1, backend: 'uia', dispatch: 'sent', outcome: 'confirmed' },
      });
      const t2DirtyAgain = await runCommittedStep(a2, 2, []);
      const t2DirtyMsg2 = t2DirtyAgain.committed.find((e) => isAnchorMsg(e.data));
      assert.ok(t2DirtyMsg2 && /UNSAVED:.*notes\.txt/i.test(t2DirtyMsg2.data.content[0].text), 're-dirty after save must re-emit UNSAVED reminder');

      // Two distinct handoffs with identical text on a <5-step turn MUST both emit!
      const pH1 = await registeredWincuCmd.handler({ commandId: 'ph-1', agent: a2, rawInput: 'pause', sessionId: s2.id });
      assert.equal(pH1.kind, 'success');
      const h1Step = await runCommittedStep(a2, 2, []);
      assert.ok(h1Step.committed.some((e) => isAnchorMsg(e.data) && e.data.content[0].text.includes('handoff=paused_by_user')), 'first distinct handoff must emit');
      await stopActiveHandoff(s2.id);
      const pH2 = await registeredWincuCmd.handler({ commandId: 'ph-2', agent: a2, rawInput: 'pause', sessionId: s2.id });
      assert.equal(pH2.kind, 'success');
      const h2Step = await runCommittedStep(a2, 2, []);
      assert.ok(h2Step.committed.some((e) => isAnchorMsg(e.data) && e.data.content[0].text.includes('handoff=paused_by_user')), 'second distinct handoff with identical text must also emit');
      await stopActiveHandoff(s2.id);
      s2.append('turn/end', { turn: 2, reason: { kind: 'completed' } });

      // 12e. Cross-turn unresolved dirty edit recovery + bounded decay (P1),
      //      short-turn redundant-plan + handoff coexistence & lifecycle (P2-1),
      //      and content-verified commit confirmation (P2-2).
      {
        // P1a: Unresolved doc-editor edit without '*' title survives turn/end;
        //      uncompressed -> 0 duplicate; compacted -> recovers ONCE without routine summary;
        //      returning to same doc via snapshot retains UNSAVED; pure-code turn end drops stale debt.
        const sDirty = createSurfaceSession('sess-267-p1-dirty');
        const aDirty = { id: sDirty.id, session: sDirty, phase: { kind: 'running', turn: 1 } };
        sDirty.append('turn/start', { turn: 1 });
        await execWcu(aDirty, 'set_value', { plan: ['Edit notes'], task: 1, nativeWindowHandle: 5002, elementId: 'e1', value: 'draft' }, {
          ok: true, action: 'set_value', windowObservation: { hwnd: 5002, title: 'notes.txt - Notepad', processName: 'notepad.exe' },
          v7: { v: 1, backend: 'uia', dispatch: 'sent', outcome: 'confirmed' },
        });
        const d1 = await runCommittedStep(aDirty, 1, []);
        const d1Ev = d1.committed.find((e) => isAnchorMsg(e.data));
        assert.ok(d1Ev && /\[UNSAVED:\s*notes\.txt - Notepad \| 1 pending\]/.test(d1Ev.data.content[0].text), 'T1 must emit UNSAVED for doc editor without *');
        sDirty.append('turn/end', { turn: 1, reason: { kind: 'completed' } });

        // Uncompressed control: T2 sees visible UNSAVED -> 0 duplicate!
        aDirty.phase = { kind: 'running', turn: 2 };
        sDirty.append('turn/start', { turn: 2 });
        const d2Uncompressed = await runCommittedStep(aDirty, 2, []);
        assert.equal(d2Uncompressed.committed.filter((e) => isAnchorMsg(e.data)).length, 0, 'uncompressed visible UNSAVED must not duplicate on T2');

        // Compacted: cut T1 anchor -> T2 recovers UNSAVED once WITHOUT resurrecting routine summary!
        sDirty.replaceRange(d1Ev.seq, d1Ev.seq, '[Cut dirty anchor]');
        const d2AfterCut = await runCommittedStep(aDirty, 2, []);
        const d2Rec = d2AfterCut.committed.find((e) => isAnchorMsg(e.data));
        assert.ok(d2Rec && /\[UNSAVED:\s*notes\.txt - Notepad \| 1 pending\]/.test(d2Rec.data.content[0].text), 'compacted T2 must recover unresolved UNSAVED once');
        assert.equal(d2Rec.data.content[0].text.includes('[Working Anchor]'), false, 'cross-turn dirty recovery must NOT resurrect routine summary');
        const d2AfterCutQuiet = await runCommittedStep(aDirty, 2, []);
        assert.equal(d2AfterCutQuiet.committed.filter((e) => isAnchorMsg(e.data)).length, 0, 'step after dirty recovery must stay quiet');

        // Return to same doc (title still has no '*') -> snapshot keeps UNSAVED intact!
        await execWcu(aDirty, 'snapshot', { plan: ['Verify notes'], task: 1, nativeWindowHandle: 5002 }, {
          ok: true, action: 'snapshot', window: { name: 'notes.txt - Notepad', processName: 'notepad.exe', nativeWindowHandle: 5002 },
        });
        const d2Resume = await runCommittedStep(aDirty, 2, []);
        const d2ResumeEv = d2Resume.committed.find((e) => isAnchorMsg(e.data));
        assert.ok(d2ResumeEv && /\[UNSAVED:\s*notes\.txt - Notepad \| 1 pending\]/.test(d2ResumeEv.data.content[0].text), 'returning to same doc in T2 must retain UNSAVED');
        assert.match(d2ResumeEv.data.content[0].text, /steps=1.*prev=t1:desktop/);
        const d2ResumeQuiet = await runCommittedStep(aDirty, 2, []);
        assert.equal(d2ResumeQuiet.committed.filter((e) => isAnchorMsg(e.data)).length, 0, 'unchanged step after T2 snapshot must stay quiet');
        sDirty.append('turn/end', { turn: 2, reason: { kind: 'completed' } });

        // Bounded carry-over: T3 is a pure-code turn (0 WCU calls) that finishes -> T4 cut must NOT resurrect stale debt forever!
        aDirty.phase = { kind: 'running', turn: 3 };
        sDirty.append('turn/start', { turn: 3 });
        const d3Pure = await runCommittedStep(aDirty, 3, []);
        assert.equal(d3Pure.committed.filter((e) => isAnchorMsg(e.data)).length, 0, 'T3 pure-code with visible UNSAVED emits 0 duplicates');
        sDirty.append('turn/end', { turn: 3, reason: { kind: 'completed' } });
        sDirty.replaceRange(d2ResumeEv.seq, d2ResumeEv.seq, '[Cut old debt]');
        aDirty.phase = { kind: 'running', turn: 4 };
        sDirty.append('turn/start', { turn: 4 });
        const d4PureAfterIdle = await runCommittedStep(aDirty, 4, []);
        assert.equal(d4PureAfterIdle.committed.filter((e) => isAnchorMsg(e.data)).length, 0, 'completed pure-code turn must drop stale unacted dirty debt');
        sDirty.append('turn/end', { turn: 4, reason: { kind: 'completed' } });

        // P1b: Saved (Ctrl+S) and Closed (close_window) controls must NEVER resurrect UNSAVED after compaction!
        for (const resolutionKind of ['saved', 'closed']) {
          const sRes = createSurfaceSession(`sess-267-p1-${resolutionKind}`);
          const aRes = { id: sRes.id, session: sRes, phase: { kind: 'running', turn: 1 } };
          sRes.append('turn/start', { turn: 1 });
          await execWcu(aRes, 'set_value', { plan: ['Edit'], task: 1, nativeWindowHandle: 5010, elementId: 'e1', value: 'v' }, {
            ok: true, action: 'set_value', windowObservation: { hwnd: 5010, title: 'doc.txt - Notepad', processName: 'notepad.exe' },
            v7: { v: 1, backend: 'uia', dispatch: 'sent', outcome: 'confirmed' },
          });
          const e1 = (await runCommittedStep(aRes, 1, [])).committed.find((e) => isAnchorMsg(e.data));
          assert.ok(e1);
          if (resolutionKind === 'saved') {
            await execWcu(aRes, 'keypress', { nativeWindowHandle: 5010, keys: 'Ctrl+S' }, {
              ok: true, action: 'keypress', v7: { backend: 'uia', outcome: 'confirmed' },
            });
          } else {
            await execWcu(aRes, 'close_window', { nativeWindowHandle: 5010 }, {
              ok: true, action: 'close_window', closed: true, windowObservation: { hwnd: 5010, title: 'doc.txt - Notepad', processName: 'notepad.exe' },
              v7: { backend: 'uia', outcome: 'confirmed' },
            });
          }
          sRes.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
          sRes.replaceRange(e1.seq, e1.seq, '[Cut resolved]');
          aRes.phase = { kind: 'running', turn: 2 };
          sRes.append('turn/start', { turn: 2 });
          const r2Pre = await runCommittedStep(aRes, 2, []);
          assert.equal(r2Pre.committed.filter((e) => isAnchorMsg(e.data)).length, 0, `${resolutionKind} doc must not resurrect UNSAVED on T2`);
          await execWcu(aRes, 'snapshot', { plan: ['Check'], task: 1, nativeWindowHandle: 5010 }, {
            ok: true, action: 'snapshot', window: { name: 'doc.txt - Notepad', processName: 'notepad.exe', nativeWindowHandle: 5010 },
          });
          const r2Snap = await runCommittedStep(aRes, 2, []);
          assert.equal(r2Snap.committed.some((e) => isAnchorMsg(e.data) && /UNSAVED:|UNCOMMITTED:/.test(e.data.content[0].text)), false, `${resolutionKind} doc must not show UNSAVED after T2 snapshot`);
          sRes.append('turn/end', { turn: 2, reason: { kind: 'completed' } });
        }

        // P2-1a: Short turn (<5 steps) with redundant plan MUST NOT swallow live handoff (committed or uncommitted before pause),
        //        and pure compactionAnchor MUST ALSO surface handoff exactly once!
        const sShortHandoff = createSurfaceSession('sess-267-p2-short-handoff');
        const aShortHandoff = { id: sShortHandoff.id, session: sShortHandoff, phase: { kind: 'running', turn: 1 } };
        sShortHandoff.append('turn/start', { turn: 1 });
        const snapShort = (args = {}) => execWcu(aShortHandoff, 'snapshot', args, {
          ok: true, action: 'snapshot', window: { name: 'Draft - Editor', processName: 'notepad.exe', nativeWindowHandle: 9381 },
        });
        await snapShort({ plan: ['Inspect', 'Edit'], task: 1 });
        await snapShort({ plan: ['Inspect', 'Edit'], task: 2 });
        const shBefore = (await runCommittedStep(aShortHandoff, 1, [])).committed.filter((e) => isAnchorMsg(e.data)).map((e) => e.data.content[0].text);
        assert.equal(shBefore.length, 1);
        assert.ok(shBefore[0].includes(REDUNDANT_PLAN_ANCHOR_TAG));

        const shPause = await registeredWincuCmd.handler({ commandId: 'p267-sh-pause', agent: aShortHandoff, rawInput: 'pause', sessionId: sShortHandoff.id });
        assert.equal(shPause.kind, 'success');
        const shDuring = (await runCommittedStep(aShortHandoff, 1, [])).committed.filter((e) => isAnchorMsg(e.data)).map((e) => e.data.content[0].text);
        assert.equal(shDuring.length, 1, 'pause during short-turn redundant plan must emit handoff');
        assert.equal((shDuring[0].match(/\bhandoff=/g) ?? []).length, 1, 'handoff tag must appear exactly once');
        assert.ok(shDuring[0].includes('handoff=paused_by_user'));

        const shQuiet = (await runCommittedStep(aShortHandoff, 1, [])).committed.filter((e) => isAnchorMsg(e.data));
        assert.equal(shQuiet.length, 0, 'unchanged paused short-turn step must stay quiet');

        const shResume = await registeredWincuCmd.handler({ commandId: 'p267-sh-resume', agent: aShortHandoff, rawInput: 'resume', sessionId: sShortHandoff.id });
        assert.equal(shResume.kind, 'success');
        const shAfterResume = (await runCommittedStep(aShortHandoff, 1, [])).committed.filter((e) => isAnchorMsg(e.data)).map((e) => e.data.content[0].text);
        assert.equal(shAfterResume.length, 1, 'resume during short-turn redundant plan must emit resuming_verify');
        assert.ok(shAfterResume[0].includes('handoff=resuming_verify'));
        await stopActiveHandoff(sShortHandoff.id);
        sShortHandoff.append('turn/end', { turn: 1, reason: { kind: 'completed' } });

        // Uncommitted redundant plan + immediate pause before pre-step -> BOTH plan=recorded AND handoff=paused_by_user!
        const sUncommHandoff = createSurfaceSession('sess-267-p2-uncomm-handoff');
        const aUncommHandoff = { id: sUncommHandoff.id, session: sUncommHandoff, phase: { kind: 'running', turn: 1 } };
        sUncommHandoff.append('turn/start', { turn: 1 });
        await execWcu(aUncommHandoff, 'snapshot', { plan: ['A', 'B'], task: 1 }, { ok: true, action: 'snapshot', window: { name: 'Doc', processName: 'notepad.exe', nativeWindowHandle: 9382 } });
        await execWcu(aUncommHandoff, 'snapshot', { plan: ['A', 'B'], task: 2 }, { ok: true, action: 'snapshot', window: { name: 'Doc', processName: 'notepad.exe', nativeWindowHandle: 9382 } });
        await registeredWincuCmd.handler({ commandId: 'p267-uh-pause', agent: aUncommHandoff, rawInput: 'pause', sessionId: sUncommHandoff.id });
        const uhCombined = (await runCommittedStep(aUncommHandoff, 1, [])).committed.filter((e) => isAnchorMsg(e.data)).map((e) => e.data.content[0].text);
        assert.equal(uhCombined.length, 1);
        assert.ok(uhCombined[0].includes(REDUNDANT_PLAN_ANCHOR_TAG) && uhCombined[0].includes('handoff=paused_by_user'), 'uncommitted redundant plan + pause must include both');
        await stopActiveHandoff(sUncommHandoff.id);
        sUncommHandoff.append('turn/end', { turn: 1, reason: { kind: 'completed' } });

        // Pure compactionAnchor + live handoff -> handoff appears exactly once!
        const decCompHandoff = attachWorkingAnchorToDecision({ kind: 'enter', messages: [] }, null, {
          compactionAnchor: '[Working Anchor] confirmedSlots=2 unsettledRisk=none',
          activeHandoffState: 'paused_by_user',
        });
        const compHandoffText = decCompHandoff.messages.at(-1)?.content?.[0]?.text ?? '';
        assert.ok(compHandoffText.includes('handoff=paused_by_user') && compHandoffText.includes('confirmedSlots=2'));
        assert.equal((compHandoffText.match(/\bhandoff=/g) ?? []).length, 1);

        // P2-1b: Redundant plan -> no plan -> redundant plan (surface-covered) -> no plan -> step 5 MUST NOT leak stale plan=recorded!
        const sRed = createSurfaceSession('sess-267-p2-redundant');
        const aRed = { id: sRed.id, session: sRed, phase: { kind: 'running', turn: 1 } };
        sRed.append('turn/start', { turn: 1 });
        const snapRed = (args = {}) => execWcu(aRed, 'snapshot', args, {
          ok: true, action: 'snapshot', window: { name: 'Draft - Editor', processName: 'notepad.exe', nativeWindowHandle: 9383 },
        });
        const redPlan = { plan: ['Inspect', 'Edit'], task: 1 };
        await snapRed(redPlan);
        await snapRed(redPlan);
        const redFirst = (await runCommittedStep(aRed, 1, [])).committed.filter((e) => isAnchorMsg(e.data)).map((e) => e.data.content[0].text);
        assert.equal(redFirst.length, 1);
        assert.ok(redFirst[0].includes(REDUNDANT_PLAN_ANCHOR_TAG));
        await snapRed();
        assert.equal((await runCommittedStep(aRed, 1, [])).committed.filter((e) => isAnchorMsg(e.data)).length, 0);
        await snapRed(redPlan);
        const redSecond = (await runCommittedStep(aRed, 1, [])).committed.filter((e) => isAnchorMsg(e.data));
        assert.equal(redSecond.length, 0, 'step 4 repeated plan covered by live surface must not spam duplicate');
        await snapRed();
        const redStep5 = (await runCommittedStep(aRed, 1, [])).committed.filter((e) => isAnchorMsg(e.data)).map((e) => e.data.content[0].text);
        assert.equal(redStep5.length, 1);
        assert.match(redStep5[0], /steps=5/);
        assert.equal(redStep5[0].includes(REDUNDANT_PLAN_ANCHOR_TAG), false, 'step 5 after planless call must NOT retain stale plan=recorded');
        sRed.append('turn/end', { turn: 1, reason: { kind: 'completed' } });

        // P2-2: Content-verified commit confirmation:
        //       (a) same-id full redaction must NOT confirm planNudge;
        //       (b) unproposed identical text must NOT confirm current turn planNudge;
        //       (c) stripping one component (planNudge) while keeping summary must retry stripped component;
        //       (d) normal unmodified commit confirms once and stays quiet.
        const sConf = createSurfaceSession('sess-267-p2-confirm');
        const aConf = { id: sConf.id, session: sConf, phase: { kind: 'running', turn: 1 } };
        sConf.append('turn/start', { turn: 1 });
        await execWcu(aConf, 'list_windows', {}, { ok: true, action: 'list_windows', windows: [] });
        // Unproposed message with same source + PLAN_NUDGE_TEXT must NOT confirm current turn's planNudge!
        sConf.append('user/message', {
          id: 'unproposed-nudge-1',
          role: 'user',
          source: { kind: 'plugin:windows-computer-use', form: 'working-anchor' },
          content: [{ type: 'text', text: PLAN_NUDGE_TEXT }],
        }, { surfaceOp: 'append' });
        const proposed1 = (await runCommittedStep(aConf, 1, [], { commit: false })).dec.messages.filter(isAnchorMsg);
        assert.equal(proposed1.length, 1, 'unproposed message must NOT consume current turn planNudge');
        // Outer plugin keeps same id & source, rewrites content to [redacted by outer plugin], then appends!
        sConf.append('user/message', {
          ...proposed1[0],
          content: [{ type: 'text', text: '[redacted by outer plugin]' }],
        }, { surfaceOp: 'append' });
        const retryAfterRedact = (await runCommittedStep(aConf, 1, [], { commit: false })).dec.messages.filter(isAnchorMsg);
        assert.equal(retryAfterRedact.length, 1, 'same-id redacted content must NOT confirm planNudge');
        assert.ok(retryAfterRedact[0].content[0].text.includes(PLAN_NUDGE_TEXT));

        // Now add 4 more list_windows steps (total 5) so proposal contains BOTH summary AND PLAN_NUDGE_TEXT;
        // outer plugin strips PLAN_NUDGE_TEXT while keeping summary & same id -> planNudge must still retry!
        for (let i = 0; i < 4; i++) {
          await execWcu(aConf, 'list_windows', {}, { ok: true, action: 'list_windows', windows: [] });
        }
        const proposedMulti = (await runCommittedStep(aConf, 1, [], { commit: false })).dec.messages.filter(isAnchorMsg);
        assert.equal(proposedMulti.length, 1);
        assert.ok(proposedMulti[0].content[0].text.includes('[Working Anchor] steps=5'));
        assert.ok(proposedMulti[0].content[0].text.includes(PLAN_NUDGE_TEXT));
        sConf.append('user/message', {
          ...proposedMulti[0],
          content: [{ type: 'text', text: '[Working Anchor] steps=5 writes=0 downloads=0' }],
        }, { surfaceOp: 'append' });
        const retryStripped = await runCommittedStep(aConf, 1, []);
        const committedStripped = retryStripped.committed.filter((e) => isAnchorMsg(e.data)).map((e) => e.data.content[0].text);
        assert.equal(committedStripped.length, 1, 'stripping PLAN_NUDGE_TEXT component must retry on next step');
        assert.ok(committedStripped[0].includes(PLAN_NUDGE_TEXT));
        // Now committed unmodified -> next unchanged step stays 100% quiet!
        const afterCleanCommit = await runCommittedStep(aConf, 1, []);
        assert.equal(afterCleanCommit.committed.filter((e) => isAnchorMsg(e.data)).length, 0, 'normal unmodified commit confirms once and stays quiet');
        sConf.append('turn/end', { turn: 1, reason: { kind: 'completed' } });

        // R3 controls:
        // (1) Unconfirmed close_window (modalDialogDetected / closed:false / omitted) and closing a DIFFERENT
        //     same-process HWND (5003) MUST NOT clear dirty HWND 5002 on current turn or after cut on T2!
        for (const closeScenario of ['vetoed_modal', 'omitted_closed', 'other_hwnd']) {
          const sClose = createSurfaceSession(`sess-267-r3-close-${closeScenario}`);
          const aClose = { id: sClose.id, session: sClose, phase: { kind: 'running', turn: 1 } };
          sClose.append('turn/start', { turn: 1 });
          await execWcu(aClose, 'set_value', { plan: ['Edit'], task: 1, nativeWindowHandle: 5002, elementId: 'e1', value: 'v' }, {
            ok: true, action: 'set_value', windowObservation: { hwnd: 5002, title: 'notes.txt - Notepad', processName: 'notepad.exe' },
            v7: { v: 1, backend: 'uia', dispatch: 'sent', outcome: 'confirmed' },
          });
          for (let i = 0; i < 3; i++) {
            await execWcu(aClose, 'snapshot', { nativeWindowHandle: 5002 }, {
              ok: true, action: 'snapshot', window: { name: 'notes.txt - Notepad', processName: 'notepad.exe', nativeWindowHandle: 5002 },
            });
          }
          if (closeScenario === 'vetoed_modal') {
            await execWcu(aClose, 'close_window', { nativeWindowHandle: 5002 }, {
              ok: true, action: 'close_window', posted: true, closed: false, modalDialogDetected: true,
              windowObservation: { hwnd: 5002, title: 'notes.txt - Notepad', processName: 'notepad.exe' },
            });
            await execWcu(aClose, 'keypress', { nativeWindowHandle: 5002, keys: 'Escape' }, {
              ok: true, action: 'keypress', windowObservation: { hwnd: 5002, title: 'notes.txt - Notepad', processName: 'notepad.exe' },
            });
          } else if (closeScenario === 'omitted_closed') {
            await execWcu(aClose, 'close_window', { nativeWindowHandle: 5002 }, {
              ok: true, action: 'close_window', posted: true,
              windowObservation: { hwnd: 5002, title: 'notes.txt - Notepad', processName: 'notepad.exe' },
            });
          } else {
            await execWcu(aClose, 'close_window', { nativeWindowHandle: 5003 }, {
              ok: true, action: 'close_window', closed: true,
              windowObservation: { hwnd: 5003, title: 'another.txt - Notepad', processName: 'notepad.exe' },
            });
          }
          const t1CloseRes = await runCommittedStep(aClose, 1, []);
          const t1CloseEv = t1CloseRes.committed.find((e) => isAnchorMsg(e.data));
          assert.ok(t1CloseEv && /\[UNSAVED:\s*notes\.txt - Notepad/.test(t1CloseEv.data.content[0].text), `${closeScenario} must keep UNSAVED on current turn`);
          sClose.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
          sClose.replaceRange(t1CloseEv.seq, t1CloseEv.seq, '[Cut]');
          aClose.phase = { kind: 'running', turn: 2 };
          sClose.append('turn/start', { turn: 2 });
          const t2CloseRes = await runCommittedStep(aClose, 2, []);
          const t2CloseEv = t2CloseRes.committed.find((e) => isAnchorMsg(e.data));
          assert.ok(t2CloseEv && /\[UNSAVED:\s*notes\.txt - Notepad/.test(t2CloseEv.data.content[0].text), `${closeScenario} must recover UNSAVED on T2 after cut`);
          // Confirmed close of actual dirty HWND 5002 DOES clear!
          await execWcu(aClose, 'close_window', { nativeWindowHandle: 5002 }, {
            ok: true, action: 'close_window', closed: true,
            windowObservation: { hwnd: 5002, title: 'notes.txt - Notepad', processName: 'notepad.exe' },
          });
          sClose.append('turn/end', { turn: 2, reason: { kind: 'completed' } });
          sClose.replaceRange(t2CloseEv.seq, t2CloseEv.seq, '[Cut after real close]');
          aClose.phase = { kind: 'running', turn: 3 };
          sClose.append('turn/start', { turn: 3 });
          const t3AfterRealClose = await runCommittedStep(aClose, 3, []);
          assert.equal(t3AfterRealClose.committed.filter((e) => isAnchorMsg(e.data)).length, 0, `${closeScenario}: real close of HWND 5002 must clear UNSAVED`);
          sClose.append('turn/end', { turn: 3, reason: { kind: 'completed' } });
        }

        // (2) P2-1: Pure non-WCU session with 1000 user/messages + 33 empty pre-steps -> ZERO eventAt scans!
        //     And deduped active pre-step scans committed surface at most ONCE!
        const sScan = createSurfaceSession('sess-267-r3-zero-scan');
        const aScan = { id: sScan.id, session: sScan, phase: { kind: 'running', turn: 1 } };
        for (let i = 0; i < 1000; i++) {
          sScan.append('user/message', { id: `u-bulk-${i}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `msg ${i}` }] }, { surfaceOp: 'append' });
        }
        let eventAtCalls = 0;
        const origEventAt = sScan.eventAt.bind(sScan);
        sScan.eventAt = (seq) => { eventAtCalls++; return origEventAt(seq); };
        sScan.append('turn/start', { turn: 1 });
        for (let i = 0; i < 33; i++) {
          const emptyStep = await runCommittedStep(aScan, 1, []);
          assert.equal(emptyStep.committed.filter((e) => isAnchorMsg(e.data)).length, 0);
        }
        assert.equal(eventAtCalls, 0, `pure non-WCU turns with no pending reminder must perform 0 surface eventAt scans, got ${eventAtCalls}`);
        // Active turn with committed anchor right at tail -> deduped pre-step hits latest node in 1 eventAt call (not 2 scans!)
        await execWcu(aScan, 'snapshot', { plan: ['Step'], task: 1 }, { ok: true, action: 'snapshot', window: { name: 'ScanWin', processName: 'notepad.exe', nativeWindowHandle: 9401 } });
        await execWcu(aScan, 'snapshot', { plan: ['Step'], task: 2 }, { ok: true, action: 'snapshot', window: { name: 'ScanWin', processName: 'notepad.exe', nativeWindowHandle: 9401 } });
        await runCommittedStep(aScan, 1, []);
        eventAtCalls = 0;
        const dedupOnce = await runCommittedStep(aScan, 1, []);
        assert.equal(dedupOnce.committed.filter((e) => isAnchorMsg(e.data)).length, 0);
        assert.equal(eventAtCalls, 1, `deduped pre-step with tail anchor must scan committed surface once (1 eventAt call), got ${eventAtCalls}`);
        // Abort after pre-step (before append) -> turn/end MUST clear stale pendingProposals so Turn 2 empty steps do 0 scans!
        for (let i = 0; i < 3; i++) {
          await execWcu(aScan, 'snapshot', { nativeWindowHandle: 9401 }, { ok: true, action: 'snapshot', window: { name: 'ScanWin', processName: 'notepad.exe', nativeWindowHandle: 9401 } });
        }
        const abortedScan = await runCommittedStep(aScan, 1, [], { abortAfterPreStep: true });
        assert.equal(abortedScan.dec.messages.filter(isAnchorMsg).length, 1);
        sScan.append('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } });
        aScan.phase = { kind: 'running', turn: 2 };
        sScan.append('turn/start', { turn: 2 });
        eventAtCalls = 0;
        for (let i = 0; i < 33; i++) {
          const postAbortEmpty = await runCommittedStep(aScan, 2, []);
          assert.equal(postAbortEmpty.committed.filter((e) => isAnchorMsg(e.data)).length, 0);
        }
        assert.equal(eventAtCalls, 0, `pure non-WCU steps after aborted pre-step + turn/end must perform 0 surface eventAt scans, got ${eventAtCalls}`);
        sScan.append('turn/end', { turn: 2, reason: { kind: 'completed' } });

        // (3) P2-2: Window title containing 'handoff=foo' or 'handoff=paused_by_user' must NEVER be rewritten
        //     or spoof a live handoff tag; real handoff appears structurally ONCE outside quotes!
        const sQuote = createSurfaceSession('sess-267-r3-quoted-handoff');
        const aQuote = { id: sQuote.id, session: sQuote, phase: { kind: 'running', turn: 1 } };
        sQuote.append('turn/start', { turn: 1 });
        for (let i = 1; i <= 5; i++) {
          await execWcu(aQuote, 'snapshot', { ...(i === 1 ? { plan: ['Check'] } : {}), task: 1, nativeWindowHandle: 9402 }, {
            ok: true, action: 'snapshot', window: { name: 'handoff=foo', processName: 'notepad.exe', nativeWindowHandle: 9402 },
          });
        }
        await registeredWincuCmd.handler({ commandId: 'p267-r3-quote-pause', agent: aQuote, rawInput: 'pause', sessionId: sQuote.id });
        const qRes = await runCommittedStep(aQuote, 1, []);
        const qText = qRes.committed.find((e) => isAnchorMsg(e.data))?.data?.content?.[0]?.text ?? '';
        assert.ok(qText.includes('win="notepad.exe:handoff=foo"'), `window title containing handoff= must stay intact with closing quote, got: ${qText}`);
        assert.ok(qText.includes(' handoff=paused_by_user'), `live handoff tag must appear outside quotes, got: ${qText}`);
        assert.equal((qText.replace(/"(?:\\.|[^"\\])*"/g, '""').match(/\bhandoff=/g) ?? []).length, 1, `system handoff tag must appear exactly once outside quotes, got: ${qText}`);
        await stopActiveHandoff(sQuote.id);
        sQuote.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
      }

      // 12f. Fork (inherited vs pre-anchor), Restore/restart, Cross-session, Disabled capabilities, Legacy events-only session
      const sForkBase = createSurfaceSession('sess-267-fork-parent');
      const aForkBase = { id: sForkBase.id, session: sForkBase, phase: { kind: 'running', turn: 1 } };
      sForkBase.append('turn/start', { turn: 1 });
      const preAnchorSeq = sForkBase.append('user/message', { id: 'fb-u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'start' }] }, { surfaceOp: 'append' }).seq;
      for (let i = 1; i <= 5; i++) {
        await execWcu(aForkBase, 'snapshot', { ...(i === 1 ? { plan: ['Step'] } : {}), task: 'Step', nativeWindowHandle: 6001 }, {
          ok: true, action: 'snapshot', window: { name: 'ForkWin', processName: 'notepad.exe', nativeWindowHandle: 6001 },
        });
      }
      const parentAnchor = await runCommittedStep(aForkBase, 1, []);
      const parentAnchorEv = parentAnchor.committed.find((e) => isAnchorMsg(e.data));
      assert.ok(parentAnchorEv);
      // Fork AFTER anchor (inherits parent surface) -> child with same active timeline skips!
      const sForkAfter = sForkBase.fork('sess-267-fork-after', parentAnchorEv.seq);
      const decForkAfter = attachWorkingAnchorToDecision({ kind: 'enter', messages: [] }, {
        steps: Array.from({ length: 5 }, () => ({ tool: 'snapshot', ok: true, window: { name: 'ForkWin', processName: 'notepad.exe', nativeWindowHandle: 6001 } })),
      }, { session: sForkAfter });
      assert.equal(decForkAfter.messages.filter(isAnchorMsg).length, 0, 'fork inheriting anchor on surface must skip duplicate');
      // Fork BEFORE anchor (surface lacks anchor) -> child emits!
      const sForkBefore = sForkBase.fork('sess-267-fork-before', preAnchorSeq);
      const decForkBefore = attachWorkingAnchorToDecision({ kind: 'enter', messages: [] }, {
        steps: Array.from({ length: 5 }, () => ({ tool: 'snapshot', ok: true, window: { name: 'ForkWin', processName: 'notepad.exe', nativeWindowHandle: 6001 } })),
      }, { session: sForkBefore });
      assert.equal(decForkBefore.messages.filter(isAnchorMsg).length, 1, 'fork before anchor must emit');
      // Restore/restart (brand-new Session seeded from persisted events) -> skips when visible, emits when replaced!
      const sRestored = createSurfaceSession('sess-267-fork-parent', { seedEvents: sForkBase.snapshotEvents() });
      const decRestored = attachWorkingAnchorToDecision({ kind: 'enter', messages: [] }, {
        steps: Array.from({ length: 5 }, () => ({ tool: 'snapshot', ok: true, window: { name: 'ForkWin', processName: 'notepad.exe', nativeWindowHandle: 6001 } })),
      }, { session: sRestored });
      assert.equal(decRestored.messages.filter(isAnchorMsg).length, 0, 'restored session with visible anchor must skip without in-memory cache');
      // Cross-session isolation with identical anchor text
      const sCross = createSurfaceSession('sess-267-cross');
      const decCross = attachWorkingAnchorToDecision({ kind: 'enter', messages: [] }, {
        steps: Array.from({ length: 5 }, () => ({ tool: 'snapshot', ok: true, window: { name: 'ForkWin', processName: 'notepad.exe', nativeWindowHandle: 6001 } })),
      }, { session: sCross });
      assert.equal(decCross.messages.filter(isAnchorMsg).length, 1, 'independent session must not be suppressed by another session');
      // Legacy events-only session (no deriveMessages / no surface.nodes) with surfaceOp replace fallback
      const sLegacy = createSurfaceSession('sess-267-legacy', { seedEvents: sForkBase.snapshotEvents(), legacyOnly: true });
      const decLegacySkip = attachWorkingAnchorToDecision({ kind: 'enter', messages: [] }, {
        steps: Array.from({ length: 5 }, () => ({ tool: 'snapshot', ok: true, window: { name: 'ForkWin', processName: 'notepad.exe', nativeWindowHandle: 6001 } })),
      }, { session: sLegacy });
      assert.equal(decLegacySkip.messages.filter(isAnchorMsg).length, 0, 'legacy events-only session with visible anchor must skip');
      sLegacy.replaceRange(parentAnchorEv.seq, parentAnchorEv.seq, '[Legacy compact]');
      const decLegacyRestore = attachWorkingAnchorToDecision({ kind: 'enter', messages: [] }, {
        steps: Array.from({ length: 5 }, () => ({ tool: 'snapshot', ok: true, window: { name: 'ForkWin', processName: 'notepad.exe', nativeWindowHandle: 6001 } })),
      }, { session: sLegacy });
      assert.equal(decLegacyRestore.messages.filter(isAnchorMsg).length, 1, 'legacy events-only session must restore after surfaceOp replace');

      // Both desktop & browser disabled via /wincu off -> 0 injections even when active anchor was compacted away!
      sForkBase.replaceRange(parentAnchorEv.seq, parentAnchorEv.seq, '[Compact before off]');
      await registeredWincuCmd.handler({ commandId: 'off-267', agent: aForkBase, rawInput: 'off', sessionId: sForkBase.id });
      const sOffRes = await runCommittedStep(aForkBase, 1, []);
      assert.equal(sOffRes.committed.filter((e) => isAnchorMsg(e.data)).length, 0, 'both capabilities disabled must inject 0 anchors');
      sForkBase.append('turn/end', { turn: 1, reason: { kind: 'completed' } });

      results.issue267WorkingAnchorDedupAndScoping = {
        passed: true,
        activeTurnExtra,
        crossTurnInjections,
        outerPostNextRecovered: true,
      };
    } finally {
      if (prevDshHome267 === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevDshHome267;
      for (const dispose of disposers) {
        try { dispose?.(); } catch {}
      }
    }
  }

  console.log(JSON.stringify({ passed: true, suite: 'v7-iter4-w11-dsh-host', results }));
} finally {
  rmSync(root, { recursive: true, force: true });
}
