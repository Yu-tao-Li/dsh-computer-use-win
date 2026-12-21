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

  console.log(JSON.stringify({ passed: true, suite: 'v7-iter4-w11-dsh-host', results }));
} finally {
  rmSync(root, { recursive: true, force: true });
}
