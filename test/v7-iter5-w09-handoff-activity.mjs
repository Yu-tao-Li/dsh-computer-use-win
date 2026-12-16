// Iteration 5 W09 regression & verification suite:
// 1. I5-R4 Rank 4: Break mcp/activity.mjs -> mcp/diagnostics.mjs cold-start leak
//    via zero-local-import leaf module mcp/redact-core.mjs (+ reference equality &
//    behavioral equivalence + V8 subprocess cold-import proof)
// 2. I5-R5 P0-1 & P2-8: mcp/handoff-store.mjs retains 1-file static closure
//    (0 static local imports), accepts & normalizes source:'side_panel' -> 'sidepanel'
//    on local/inbox channels while strictly rejecting HTTP spoofing, and provides
//    EN/ZH localized MANUAL_RESUME_PROMPTS + getManualResumePrompt(locale) wired
//    into buildHandoffResumePayload() and complete()
// 3. I5-R5 P2-10 & I5-R3 M3/M6: mcp/activity.mjs derives & emits laneMode
//    (quiet_browser / quiet_background / foreground_desktop) into progress JSON,
//    tracks session-scoped compactionEpoch, and stores/emits strictly redacted
//    zero-plaintext batchContinuation metadata.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import * as redactCore from '../mcp/redact-core.mjs';
import * as diagnostics from '../mcp/diagnostics.mjs';
import {
  HANDOFF_ROUTE,
  MANUAL_RESUME_PROMPT,
  MANUAL_RESUME_PROMPTS,
  buildHandoffResumePayload,
  createHandoffHttpHandler,
  createHandoffStore,
  getManualResumePrompt,
  readPrivacyCurtain,
  writeHandoffInboxAction,
} from '../mcp/handoff-store.mjs';
import {
  LANE_MODES,
  deriveLaneMode,
  installActivity,
  parseToolResultMetadata,
  sanitizeBatchContinuation,
} from '../mcp/activity.mjs';
import { createCompactionEpochStore } from '../mcp/dsh-plugin.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const MCP_DIR = path.join(REPO_ROOT, 'mcp');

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

async function startServer(handler) {
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:"'])\/\/.*$/gm, '$1');

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-iter5-w09-'));
const results = {};

try {
  // =========================================================================
  // 1. I5-R4 Rank 4: redact-core.mjs & activity.mjs Cold-Start Decoupling
  // =========================================================================
  {
    const redactInfo = await getStaticRelativeImports('redact-core.mjs');
    assert.deepEqual(redactInfo.imports, [], `mcp/redact-core.mjs must have ZERO local imports, found: ${redactInfo.imports.join(', ')}`);
    assert.equal(/[\u4e00-\u9fff]/.test(stripComments(redactInfo.src)), false, 'mcp/redact-core.mjs must contain zero Chinese chars');
    const redactLineCount = redactInfo.src.split(/\r?\n/).length;
    assert.ok(redactLineCount <= 120, `mcp/redact-core.mjs should remain a tiny leaf module, got ${redactLineCount} lines`);

    const activityInfo = await getStaticRelativeImports('activity.mjs');
    assert.equal(/[\u4e00-\u9fff]/.test(stripComments(activityInfo.src)), false, 'mcp/activity.mjs non-comment code must contain zero Chinese chars');
    assert.ok(activityInfo.imports.includes('redact-core.mjs'), 'mcp/activity.mjs must statically import ./redact-core.mjs');
    assert.equal(activityInfo.imports.includes('diagnostics.mjs'), false, 'mcp/activity.mjs must NOT directly import ./diagnostics.mjs');

    const activityGraph = await computeTransitiveStaticImports('activity.mjs');
    assert.equal(
      activityGraph.has('diagnostics.mjs'),
      false,
      `mcp/activity.mjs transitive static import graph must NOT include diagnostics.mjs (chain: ${activityGraph.get('diagnostics.mjs')?.join(' -> ')})`,
    );

    // 100% reference equality & backward compatibility from diagnostics.mjs
    assert.strictEqual(diagnostics.describeArgs, redactCore.describeArgs, 'diagnostics.describeArgs must be exact reference from redact-core.mjs');
    assert.strictEqual(diagnostics.makeRedactor, redactCore.makeRedactor, 'diagnostics.makeRedactor must be exact reference from redact-core.mjs');

    // Behavioral equivalence checks on makeRedactor & describeArgs
    const redact = redactCore.makeRedactor({ user: 'Alice', host: 'WORKSTATION-9', secrets: ['super-secret-value-1'] });
    assert.equal(redact('Read C:\\Users\\Alice\\Docs\\secret.txt'), 'Read <path>');
    assert.equal(redact('https://bank.example/pay?tok=1 alice@corp.test Bearer abc.xyz sk-0123456789abcdef123'), '<url> <email> <secret> <secret>');
    assert.equal(redact('Alice on WORKSTATION-9 with super-secret-value-1'), '<user> on <computer> with <secret>');
    assert.equal(redact('Cookie: sid=PRIVATE_COOKIE'), 'Cookie: <secret>');
    assert.equal(redact(JSON.stringify({ headers: { Authorization: ['PRIVATE_ARR'] } })), '<redacted diagnostic entry>');

    assert.deepEqual(
      redactCore.describeArgs({
        text: 'sensitive payload',
        elementId: 't1:42',
        _wcuApproval: { token: 'omit' },
        values: { secret: 'omit' },
        steps: [{ action: 'type_text', arguments: { text: 'abc' } }],
      }),
      {
        text: '<17 chars>',
        elementId: 't1:42',
        values: '<test inputs omitted>',
        steps: [{ action: 'type_text', arguments: { text: '<3 chars>' } }],
      },
    );

    // Runtime V8 cold-import subprocess proof: importing activity.mjs never loads diagnostics.mjs
    const hookFile = path.join(root, 'load-tracker.mjs');
    await writeFile(
      hookFile,
      `
import { registerHooks } from 'node:module';
const loaded = [];
globalThis.__WCU_LOADED_URLS = loaded;
if (typeof registerHooks === 'function') {
  registerHooks({
    load(url, context, nextLoad) {
      loaded.push(String(url));
      return nextLoad(url, context);
    }
  });
}
`,
      'utf8',
    );
    const probeScript = path.join(root, 'activity-cold-probe.mjs');
    const activityUrl = pathToFileURL(path.join(MCP_DIR, 'activity.mjs')).href;
    await writeFile(
      probeScript,
      `
const m = await import(${JSON.stringify(activityUrl)});
m.deriveLaneMode({ desktop: false, browser: true });
m.sanitizeBatchContinuation({ completedSteps: 1, failedStepIndex: 1, remainingCount: 2, committedWriteIndices: [0], resumeHint: 'safe' });
const basenames = (globalThis.__WCU_LOADED_URLS || []).map((u) => u.split('/').pop());
console.log(JSON.stringify({ hookSupported: basenames.length > 0, loaded: basenames }));
`,
      'utf8',
    );
    const probeEnv = {
      ...process.env,
      NODE_ENV: 'test',
      WCU_BROWSER_HEADLESS: '1',
      WCU_TEST_NO_TAKEOVER: '1',
      WCU_INDICATOR: '0',
      WCU_BIDI_OFFLINE: '1',
    };
    const { stdout } = await execFileAsync(
      process.execPath,
      ['--import', pathToFileURL(hookFile).href, probeScript],
      { env: probeEnv, windowsHide: true },
    );
    const probeOut = JSON.parse(stdout.trim());
    if (probeOut.hookSupported) {
      assert.ok(probeOut.loaded.includes('redact-core.mjs'), 'Runtime import of activity.mjs must load redact-core.mjs');
      assert.equal(
        probeOut.loaded.includes('diagnostics.mjs'),
        false,
        `Runtime cold import of activity.mjs must NEVER load diagnostics.mjs, loaded: ${probeOut.loaded.join(', ')}`,
      );
    }

    results.redactCoreDecoupling = {
      passed: true,
      redactLineCount,
      activityStaticClosureSize: activityGraph.size,
      runtimeHookVerified: probeOut.hookSupported,
    };
  }

  // =========================================================================
  // 2. I5-R5 P0-1 & P2-8: handoff-store.mjs 1-File Closure, side_panel & EN/ZH
  // =========================================================================
  {
    // 2a. Retain strict 1-file static transitive closure (ZERO local static imports!)
    const handoffInfo = await getStaticRelativeImports('handoff-store.mjs');
    const handoffGraph = await computeTransitiveStaticImports('handoff-store.mjs');
    assert.deepEqual(
      handoffInfo.imports,
      [],
      `mcp/handoff-store.mjs must retain 0 static local imports, found: ${handoffInfo.imports.join(', ')}`,
    );
    assert.equal(handoffGraph.size, 1, 'mcp/handoff-store.mjs static transitive closure must remain exactly 1 file');

    // 2b. side_panel acceptance & normalization across inbox, direct, stop, focus, approve_once, dedup, AND strict HTTP rejection!
    const dir = path.join(root, 'handoff-side-panel');
    const store = createHandoffStore({ controlDir: dir, watchInbox: false });
    const prodHttpSrv = await startServer(createHandoffHttpHandler(store));
    try {
      // Inbox OOB completion with source:'side_panel' (no sessionId) -> accepted & normalized to 'sidepanel'
      const rec1 = store.requestHandoff({ sessionId: 'sess-sp-1', reason: 'login_required' });
      await writeHandoffInboxAction(dir, {
        handoffId: rec1.handoffId,
        revision: rec1.revision,
        op: 'complete',
        source: 'side_panel',
      });
      const polled = store.pollInbox();
      assert.equal(polled.length, 1);
      assert.equal(polled[0].result.ok, true, 'Local inbox complete from side_panel must succeed');
      assert.equal(polled[0].result.applied, true);
      assert.equal(polled[0].result.handoff.resolvedSource, 'sidepanel', 'side_panel must normalize to sidepanel');
      assert.equal(store.getSnapshot().state, 'resuming_verify');
      assert.equal(readPrivacyCurtain(dir).privacyCurtain, false);
      store.completeVerification(rec1.handoffId, { sessionId: 'sess-sp-1' });

      // Direct store.complete() & approve_once & focus & stop with source:'side_panel'
      const rec2 = store.requestHandoff({ sessionId: 'sess-sp-2', reason: 'high_risk_confirm', allowApproveOnce: true });
      const focusRes = store.handleAction({
        op: 'focus',
        handoffId: rec2.handoffId,
        revision: rec2.revision,
        sessionId: 'sess-sp-2',
        source: 'side_panel',
      });
      assert.equal(focusRes.ok, true);
      assert.equal(focusRes.handoff.lastFocusSource, 'sidepanel');

      // STRICT HTTP security guard: spoofing source:'side_panel' over HTTP MUST STILL be rejected with 403 UNTRUSTED_SOURCE!
      const httpSidePanel = await fetch(`${prodHttpSrv.baseUrl}${HANDOFF_ROUTE}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-wcu-request': '1',
          origin: prodHttpSrv.baseUrl,
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify({
          op: 'complete',
          handoffId: rec2.handoffId,
          revision: rec2.revision,
          sessionId: 'sess-sp-2',
          source: 'side_panel',
        }),
      });
      assert.equal(httpSidePanel.status, 403, 'HTTP POST spoofing source: side_panel must be rejected with 403');
      assert.equal((await httpSidePanel.json()).error, 'UNTRUSTED_SOURCE');
      assert.equal(store.getSnapshot().state, 'awaiting_human', 'Rejected HTTP side_panel must NOT lift privacy curtain');
      assert.equal(readPrivacyCurtain(dir).privacyCurtain, true);

      // Direct complete() with source:'side_panel' + matching sessionId succeeds & normalizes
      const directComp = store.complete({
        handoffId: rec2.handoffId,
        revision: rec2.revision,
        sessionId: 'sess-sp-2',
        source: 'side_panel',
      });
      assert.equal(directComp.ok, true);
      assert.equal(directComp.applied, true);
      assert.equal(directComp.handoff.resolvedSource, 'sidepanel');
      store.completeVerification(rec2.handoffId, { sessionId: 'sess-sp-2' });

      // Cross-channel dedup between *.json (side_panel) and handoff-inbox.jsonl (sidepanel)
      const rec3 = store.requestHandoff({ sessionId: 'sess-sp-3', reason: 'captcha' });
      const nowTs = Date.now();
      await writeHandoffInboxAction(dir, {
        handoffId: rec3.handoffId,
        revision: rec3.revision,
        op: 'complete',
        source: 'side_panel',
      });
      await writeFile(
        path.join(dir, 'handoff-inbox.jsonl'),
        JSON.stringify({
          handoffId: rec3.handoffId,
          revision: rec3.revision,
          op: 'complete',
          source: 'sidepanel',
          createdAt: nowTs,
        }) + '\n',
        'utf8',
      );
      const dedupPolled = store.pollInbox();
      assert.equal(dedupPolled.length, 1, 'Mirror side_panel/*.json + sidepanel/jsonl must collapse into 1 action');
      assert.equal(dedupPolled[0].result.ok, true);
      assert.equal(dedupPolled[0].result.handoff.resolvedSource, 'sidepanel');
      store.completeVerification(rec3.handoffId, { sessionId: 'sess-sp-3' });
    } finally {
      store.close();
      await prodHttpSrv.close();
    }

    // 2c. Localized MANUAL_RESUME_PROMPTS & getManualResumePrompt(locale)
    assert.equal(MANUAL_RESUME_PROMPT, MANUAL_RESUME_PROMPTS.zh);
    assert.ok(typeof MANUAL_RESUME_PROMPTS.zh === 'string' && MANUAL_RESUME_PROMPTS.zh.length > 10);
    assert.ok(typeof MANUAL_RESUME_PROMPTS.en === 'string' && MANUAL_RESUME_PROMPTS.en.length > 10);
    assert.equal(/[\u4e00-\u9fff]/.test(MANUAL_RESUME_PROMPTS.en), false, 'English manual resume prompt must contain zero Chinese chars');

    assert.equal(getManualResumePrompt(), MANUAL_RESUME_PROMPTS.zh);
    assert.equal(getManualResumePrompt(undefined), MANUAL_RESUME_PROMPTS.zh);
    assert.equal(getManualResumePrompt('zh'), MANUAL_RESUME_PROMPTS.zh);
    assert.equal(getManualResumePrompt('zh-CN'), MANUAL_RESUME_PROMPTS.zh);
    assert.equal(getManualResumePrompt('ja-JP'), MANUAL_RESUME_PROMPTS.zh);
    assert.equal(getManualResumePrompt('en'), MANUAL_RESUME_PROMPTS.en);
    assert.equal(getManualResumePrompt('en-US'), MANUAL_RESUME_PROMPTS.en);
    assert.equal(getManualResumePrompt('EN_GB'), MANUAL_RESUME_PROMPTS.en);

    // buildHandoffResumePayload optional locale wiring (no breakage for in-turn or default ZH)
    const zhPayload = buildHandoffResumePayload({
      handoffId: 'hf_loc_zh',
      suspendMode: 'turn_ended_manual_resume',
    });
    assert.equal(zhPayload.manualResumeRequired, true);
    assert.equal(zhPayload.manualResumePrompt, MANUAL_RESUME_PROMPTS.zh);

    const enPayload = buildHandoffResumePayload(
      { handoffId: 'hf_loc_en', suspendMode: 'turn_ended_manual_resume' },
      { locale: 'en-US' },
    );
    assert.equal(enPayload.manualResumeRequired, true);
    assert.equal(enPayload.manualResumePrompt, MANUAL_RESUME_PROMPTS.en);

    const inTurnPayload = buildHandoffResumePayload(
      { handoffId: 'hf_in_turn', suspendMode: 'in_turn_middleware' },
      { locale: 'en' },
    );
    assert.equal(inTurnPayload.manualResumeRequired, false);
    assert.equal(inTurnPayload.manualResumePrompt, undefined);

    // End-to-end store complete() localization (explicit EN locale + default ZH + dynamic getLocale)
    let dynamicLocale = 'en-US';
    const locDir = path.join(root, 'handoff-locale');
    const locStore = createHandoffStore({ controlDir: locDir, getLocale: () => dynamicLocale });
    try {
      const rEn = locStore.requestHandoff({ sessionId: 'sess-loc', reason: '2fa_code' });
      const waiterEn = locStore.awaitResolution(rEn.handoffId);
      const endedEn = locStore.markTurnEnded(rEn.handoffId);
      const turnEndedEvt = await waiterEn;
      assert.equal(turnEndedEvt.manualResumePrompt, MANUAL_RESUME_PROMPTS.en);

      const doneEn = locStore.complete({
        handoffId: rEn.handoffId,
        revision: endedEn.revision,
        sessionId: 'sess-loc',
        source: 'side_panel',
        locale: 'en-GB',
      });
      assert.equal(doneEn.ok, true);
      assert.equal(doneEn.manualResumeRequired, true);
      assert.equal(doneEn.manualResumePrompt, MANUAL_RESUME_PROMPTS.en);
      assert.equal(doneEn.resumePayload.manualResumePrompt, MANUAL_RESUME_PROMPTS.en);
      locStore.completeVerification(rEn.handoffId, { sessionId: 'sess-loc' });

      // Explicit zh override overrides store getLocale='en-US'
      const rZh = locStore.requestHandoff({ sessionId: 'sess-loc', reason: 'password' });
      const endedZh = locStore.markTurnEnded(rZh.handoffId, { locale: 'zh-CN' });
      const doneZh = locStore.complete({
        handoffId: rZh.handoffId,
        revision: endedZh.revision,
        sessionId: 'sess-loc',
        source: 'chat_card',
        locale: 'zh-CN',
      });
      assert.equal(doneZh.manualResumePrompt, MANUAL_RESUME_PROMPTS.zh);
      assert.equal(doneZh.resumePayload.manualResumePrompt, MANUAL_RESUME_PROMPTS.zh);
      locStore.completeVerification(rZh.handoffId, { sessionId: 'sess-loc' });

      // Default store with no locale defaults cleanly to zh
      dynamicLocale = '';
      const rDefault = locStore.requestHandoff({ sessionId: 'sess-loc', reason: 'captcha' });
      const endedDef = locStore.markTurnEnded(rDefault.handoffId);
      const doneDef = locStore.complete({
        handoffId: rDefault.handoffId,
        revision: endedDef.revision,
        sessionId: 'sess-loc',
        source: 'chat_card',
      });
      assert.equal(doneDef.manualResumePrompt, MANUAL_RESUME_PROMPTS.zh);
      assert.equal(doneDef.resumePayload.manualResumePrompt, MANUAL_RESUME_PROMPTS.zh);
      locStore.completeVerification(rDefault.handoffId, { sessionId: 'sess-loc' });
    } finally {
      locStore.close();
    }

    results.handoffSidePanelAndLocale = { passed: true, handoffStaticClosureSize: handoffGraph.size };
  }

  // =========================================================================
  // 3. I5-R5 P2-10 & I5-R3 M3/M6: activity.mjs laneMode, compactionEpoch, batchContinuation
  // =========================================================================
  {
    assert.deepEqual(LANE_MODES, ['quiet_browser', 'quiet_background', 'foreground_desktop']);
    assert.equal(deriveLaneMode({ desktop: true, browser: true }), 'foreground_desktop');
    assert.equal(deriveLaneMode({ desktop: false, browser: true }), 'quiet_browser');
    assert.equal(deriveLaneMode({ desktop: false, browser: false }), 'quiet_background');

    // Pure sanitizeBatchContinuation zero-plaintext & strict-schema checks
    const dirtyRaw = {
      completedSteps: 2,
      failedStepIndex: 2,
      remainingCount: 3,
      committedWriteIndices: [0, 1, 1, -2, 'bad', 1.5, { evil: 'secret' }],
      doNotReplayIndices: [0, 1, 'oops'],
      resumeHint: 'Resume step 2; avoid text="TOP_SECRET_INPUT" password=hunter2 at C:\\Users\\Alice\\payroll.xlsx https://bank.example/pay?tok=LEAK alice@corp.test Bearer secret_tok_999',
      typedText: 'NEVER_KEEP_PLAINTEXT',
      steps: [{ action: 'type_text', arguments: { text: 'NEVER_KEEP_STEPS' } }],
      url: 'https://bank.example/secret?a=1',
    };
    const cleanBc = sanitizeBatchContinuation(dirtyRaw);
    assert.deepEqual(Object.keys(cleanBc).sort(), [
      'committedWriteIndices',
      'completedSteps',
      'doNotReplayIndices',
      'failedStepIndex',
      'remainingCount',
      'resumeHint',
    ]);
    assert.equal(cleanBc.completedSteps, 2);
    assert.equal(cleanBc.failedStepIndex, 2);
    assert.equal(cleanBc.remainingCount, 3);
    assert.deepEqual(cleanBc.committedWriteIndices, [0, 1]);
    assert.deepEqual(cleanBc.doNotReplayIndices, [0, 1]);
    const serializedClean = JSON.stringify(cleanBc);
    for (const forbidden of [
      'TOP_SECRET_INPUT',
      'hunter2',
      'payroll.xlsx',
      'Alice',
      'bank.example',
      'LEAK',
      'alice@corp.test',
      'secret_tok_999',
      'NEVER_KEEP_PLAINTEXT',
      'NEVER_KEEP_STEPS',
    ]) {
      assert.equal(serializedClean.includes(forbidden), false, `sanitizeBatchContinuation leaked forbidden text: ${forbidden}`);
    }
    // Omitted doNotReplayIndices defaults to committedWriteIndices
    const defaultedReplay = sanitizeBatchContinuation({
      completedSteps: 1,
      failedStepIndex: 1,
      remainingCount: 2,
      committedWriteIndices: [0],
      resumeHint: 'Verify read-only before continuing.',
    });
    assert.deepEqual(defaultedReplay.doNotReplayIndices, [0]);
    assert.equal(sanitizeBatchContinuation(null), null);
    assert.equal(sanitizeBatchContinuation('bad'), null);

    // Live installActivity harness verifying laneMode transitions, compactionEpoch, and batchContinuation in activity.json!
    const actFile = path.join(root, 'iter5-w09-activity.json');
    const handlers = {};
    const disposers = [];
    let settings = { progressOverlayEnabled: true, desktopTarget: 'fast' };
    const activity = installActivity(
      {
        on: (name, fn) => { handlers[name] = fn; },
        effect: (fn) => disposers.push(fn()),
        logger: { error: (e) => { throw e; }, warn: () => {} },
      },
      actFile,
      { getSettings: () => settings, lingerMs: 0 },
    );

    const readAct = async () => JSON.parse(await readFile(actFile, 'utf8'));
    const runStep = (agent, name, args, payload, { isError = false } = {}) =>
      handlers['tools/execute'](
        {
          name: `mcp__wincu__windows_computer_use_${name}`,
          arguments: args,
          agent,
          signal: new AbortController().signal,
        },
        async () => ({ isError, content: [{ type: 'text', text: JSON.stringify(payload) }] }),
      );
    const endTurn = (sessionId, turn) => {
      handlers['session/event']?.({ id: sessionId }, { type: 'turn/end', data: { turn, reason: { kind: 'done' } } });
    };

    try {
      // Idle initial state
      const idleJson = await readAct();
      assert.equal(idleJson.active, false);
      assert.equal(idleJson.indicator, false);
      assert.equal(idleJson.laneMode, null);
      assert.equal(idleJson.compactionEpoch, 0);
      assert.equal(idleJson.batchContinuation, undefined);

      const agentA1 = { session: { id: 'sess-lane-a' }, phase: { kind: 'running', turn: 1 } };

      // 3a. Quiet browser -> laneMode = 'quiet_browser', indicator = false
      await runStep(agentA1, 'snapshot', { browserTab: 't1' }, { ok: true, channel: 'browser', tab: { url: 'https://app.test', title: 'App' } });
      let snap = await readAct();
      assert.equal(snap.active, true);
      assert.equal(snap.indicator, false);
      assert.equal(snap.laneMode, 'quiet_browser');
      assert.equal(snap.progress.laneMode, 'quiet_browser');

      // Neutral list_windows & wait during browser series keep 'quiet_browser'
      await runStep(agentA1, 'list_windows', {}, { ok: true, windows: [] });
      await runStep(agentA1, 'wait', { milliseconds: 50 }, { ok: true });
      snap = await readAct();
      assert.equal(snap.indicator, false);
      assert.equal(snap.laneMode, 'quiet_browser');
      assert.equal(snap.progress.laneMode, 'quiet_browser');

      // 3b. Background-first / quiet desktop call -> laneMode = 'quiet_background', indicator = false
      await runStep(agentA1, 'click', { elementId: 'uia:rt:10' }, { ok: true, deliveredTo: { title: 'Notes - Notepad', processName: 'notepad.exe' } });
      snap = await readAct();
      assert.equal(snap.indicator, false);
      assert.equal(snap.laneMode, 'quiet_background');
      assert.equal(snap.progress.laneMode, 'quiet_background');

      // 3c. Foreground takeover call -> laneMode = 'foreground_desktop', indicator = true
      await runStep(agentA1, 'click', { x: 100, y: 200 }, { ok: true });
      snap = await readAct();
      assert.equal(snap.indicator, true);
      assert.equal(snap.laneMode, 'foreground_desktop');
      assert.equal(snap.progress.laneMode, 'foreground_desktop');

      // Quiet read during foreground takeover keeps foreground_desktop
      await runStep(agentA1, 'screenshot', {}, { ok: true });
      snap = await readAct();
      assert.equal(snap.indicator, true);
      assert.equal(snap.laneMode, 'foreground_desktop');

      // Switching back to browser -> quiet_browser, indicator = false
      await runStep(agentA1, 'click', { browserTab: 't1', elementId: 't1:8' }, { ok: true, channel: 'browser' });
      snap = await readAct();
      assert.equal(snap.indicator, false);
      assert.equal(snap.laneMode, 'quiet_browser');
      assert.equal(snap.progress.laneMode, 'quiet_browser');

      // Foreground again, then explicit desktop:'background' -> quiet_background, indicator = false
      await runStep(agentA1, 'snapshot', { windowTitle: 'Notepad', activate: true }, { ok: true });
      assert.equal((await readAct()).laneMode, 'foreground_desktop');
      await runStep(agentA1, 'launch_app', { target: 'notepad', desktop: 'background' }, { ok: true });
      snap = await readAct();
      assert.equal(snap.indicator, false);
      assert.equal(snap.laneMode, 'quiet_background');
      assert.equal(snap.progress.laneMode, 'quiet_background');

      // 3d. Session-scoped compactionEpoch
      assert.equal(activity.getCompactionEpoch('sess-lane-a'), 0);
      assert.equal(activity.getCompactionEpoch('sess-lane-b'), 0);
      assert.equal(activity.bumpCompactionEpoch('sess-lane-a'), 1);
      assert.equal(activity.getCompactionEpoch('sess-lane-a'), 1);
      assert.equal(activity.getCompactionEpoch('sess-lane-b'), 0, 'compactionEpoch must stay isolated per session');
      assert.equal((await readAct()).compactionEpoch, 1, 'Active owner activity.json must emit updated compactionEpoch');

      // Bumping another session does not pollute active owner's activity.json
      assert.equal(activity.bumpCompactionEpoch('sess-lane-b', 2), 2);
      assert.equal((await readAct()).compactionEpoch, 1, 'Inactive session compactionEpoch must not overwrite active owner file');

      // Host session/event context/compacted increments active session epoch too
      handlers['session/event']({ id: 'sess-lane-a' }, { type: 'context/compacted', data: { turn: 1 } });
      assert.equal(activity.getCompactionEpoch('sess-lane-a'), 2);
      assert.equal((await readAct()).compactionEpoch, 2);

      // Invalid delta safely increments by 1 integer
      assert.equal(activity.bumpCompactionEpoch('sess-lane-a', -9), 3);

      // R3 P2-1: Monotonic syncCompactionEpoch + live createCompactionEpochStore -> activity.bumpCompactionEpoch wiring
      assert.equal(activity.syncCompactionEpoch('sess-lane-a', 2), 3, 'syncCompactionEpoch must never decrease epoch');
      assert.equal(activity.syncCompactionEpoch('sess-lane-a', 5), 5, 'syncCompactionEpoch must advance to higher epoch');
      assert.equal((await readAct()).compactionEpoch, 5, 'syncCompactionEpoch must publish updated epoch to activity.json');

      const wiredEpochStore = createCompactionEpochStore({
        maxSessions: 8,
        onEpochAdvance: (sid, nextEpoch) => {
          const cur = activity.getCompactionEpoch(sid);
          const delta = nextEpoch > cur ? (nextEpoch - cur) : 1;
          activity.bumpCompactionEpoch(sid, delta);
        },
      });
      const wiredRec1 = wiredEpochStore.recordFold('sess-lane-a', 'fold-sig-1');
      assert.equal(wiredRec1.advanced, true);
      assert.equal(activity.getCompactionEpoch('sess-lane-a'), 6, 'wired compactionEpochStore advance must bump activity compactionEpoch');
      assert.equal((await readAct()).compactionEpoch, 6, 'wired compactionEpochStore advance must immediately emit compactionEpoch > 0 in activity.json');
      const wiredRecDup = wiredEpochStore.recordFold('sess-lane-a', 'fold-sig-1');
      assert.equal(wiredRecDup.advanced, false);
      assert.equal((await readAct()).compactionEpoch, 6, 'duplicate fold signature must not spuriously bump activity.json');

      // Source audit: mcp/dsh-plugin.mjs wires compactionEpochStore -> activity.bumpCompactionEpoch
      const dshPluginSrc = await readFile(path.join(MCP_DIR, 'dsh-plugin.mjs'), 'utf8');
      assert.ok(
        dshPluginSrc.includes('activity.bumpCompactionEpoch'),
        'mcp/dsh-plugin.mjs must wire compactionEpochStore increments into activity.bumpCompactionEpoch',
      );

      // 3e. batchContinuation capture from partial batch failure (with plaintext redaction!)
      await runStep(
        agentA1,
        'batch',
        { browserTab: 't1', steps: [{ action: 'click' }, { action: 'type_text' }, { action: 'click' }] },
        {
          ok: false,
          action: 'batch',
          planned: 5,
          completed: 2,
          stopReason: 'error',
          batchContinuation: {
            completedSteps: 2,
            failedStepIndex: 2,
            remainingCount: 3,
            committedWriteIndices: [0, 1],
            doNotReplayIndices: [0, 1],
            resumeHint: 'Verify state after text="PRIVATE_BATCH_TEXT" at C:\\Users\\Alice\\doc.txt',
            rawSecretPayload: 'SHOULD_BE_DROPPED',
          },
        },
        { isError: true },
      );
      const afterBatchFailRaw = await readFile(actFile, 'utf8');
      assert.equal(afterBatchFailRaw.includes('PRIVATE_BATCH_TEXT'), false, 'activity.json must NEVER leak batch plaintext');
      assert.equal(afterBatchFailRaw.includes('SHOULD_BE_DROPPED'), false, 'activity.json must drop extra continuation fields');
      assert.equal(afterBatchFailRaw.includes('Alice'), false, 'activity.json must redact local paths in resumeHint');

      const afterBatchFail = JSON.parse(afterBatchFailRaw);
      assert.deepEqual(afterBatchFail.batchContinuation, {
        completedSteps: 2,
        failedStepIndex: 2,
        remainingCount: 3,
        committedWriteIndices: [0, 1],
        doNotReplayIndices: [0, 1],
        resumeHint: 'Verify state after text=<redacted> at <path>',
      });
      assert.deepEqual(activity.getBatchContinuation('sess-lane-a'), afterBatchFail.batchContinuation);
      assert.equal(activity.getBatchContinuation('sess-lane-b'), null, 'batchContinuation must remain session-isolated');

      // Read-only verification snapshot after failed batch MUST keep batchContinuation intact
      await runStep(agentA1, 'snapshot', { browserTab: 't1' }, { ok: true, channel: 'browser' });
      assert.equal(activity.getBatchContinuation('sess-lane-a')?.failedStepIndex, 2);
      assert.equal((await readAct()).batchContinuation?.failedStepIndex, 2);

      // Legacy failed batch without explicit batchContinuation auto-derives safe metadata
      await runStep(
        agentA1,
        'batch',
        { browserTab: 't1', steps: [{ action: 'click' }, { action: 'type_text' }, { action: 'click' }, { action: 'click' }] },
        {
          ok: false,
          action: 'batch',
          planned: 4,
          completed: 2,
          stopReason: 'navigation',
          steps: [
            { index: 1, action: 'click', ok: true },
            { index: 2, action: 'type_text', ok: true },
            { index: 3, action: 'click', ok: false, error: 'TARGET_NOT_FOUND' },
          ],
        },
        { isError: true },
      );
      const derivedBc = activity.getBatchContinuation('sess-lane-a');
      assert.equal(derivedBc.completedSteps, 2);
      assert.equal(derivedBc.failedStepIndex, 2);
      assert.equal(derivedBc.remainingCount, 2);
      assert.deepEqual(derivedBc.committedWriteIndices, [0, 1]);
      assert.deepEqual(derivedBc.doNotReplayIndices, [0, 1]);
      assert.match(derivedBc.resumeHint, /navigation/);

      // Subsequent successful batch clears stale batchContinuation
      await runStep(agentA1, 'batch', { browserTab: 't1', steps: [{ action: 'click' }] }, { ok: true, action: 'batch', planned: 1, completed: 1, stopReason: 'completed', steps: [{ index: 1, action: 'click', ok: true }] });
      assert.equal(activity.getBatchContinuation('sess-lane-a'), null);
      assert.equal((await readAct()).batchContinuation, undefined);

      // Explicit setBatchContinuation / getSessionState / clearBatchContinuation
      const setRes = activity.setBatchContinuation('sess-lane-a', {
        completedSteps: 1,
        failedStepIndex: 1,
        remainingCount: 1,
        committedWriteIndices: [0],
        resumeHint: 'Retry step 1 read-only first.',
      });
      assert.equal(setRes.failedStepIndex, 1);
      assert.deepEqual(activity.getSessionState('sess-lane-a'), {
        sessionId: 'sess-lane-a',
        compactionEpoch: 6,
        batchContinuation: setRes,
      });
      assert.equal((await readAct()).batchContinuation?.failedStepIndex, 1);

      activity.clearBatchContinuation('sess-lane-a');
      assert.equal(activity.getBatchContinuation('sess-lane-a'), null);
      assert.equal((await readAct()).batchContinuation, undefined);

      // compactionEpoch persists across turn boundary for same session
      endTurn('sess-lane-a', 1);
      const afterEnd = await readAct();
      assert.equal(afterEnd.active, false);
      assert.equal(afterEnd.laneMode, null);
      assert.equal(afterEnd.compactionEpoch, 0, 'Idle activity.json must not leak previous session epoch');

      const agentA2 = { session: { id: 'sess-lane-a' }, phase: { kind: 'running', turn: 2 } };
      await runStep(agentA2, 'snapshot', { browserTab: 't1' }, { ok: true, channel: 'browser' });
      const turn2Act = await readAct();
      assert.equal(turn2Act.laneMode, 'quiet_browser');
      assert.equal(turn2Act.compactionEpoch, 6, 'Session compactionEpoch must persist into Turn 2 of same session');

      // Direct parseToolResultMetadata contract check for batchContinuation
      const parsedMeta = parseToolResultMetadata(
        {
          isError: true,
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: false,
              batchContinuation: {
                completedSteps: 3,
                failedStepIndex: 3,
                remainingCount: 1,
                committedWriteIndices: [1, 2],
                doNotReplayIndices: [1, 2],
                resumeHint: 'Skip writes [1,2] and resume step 3.',
              },
            }),
          }],
        },
        { browserTab: 't1' },
        'batch',
      );
      assert.deepEqual(parsedMeta.batchContinuation, {
        completedSteps: 3,
        failedStepIndex: 3,
        remainingCount: 1,
        committedWriteIndices: [1, 2],
        doNotReplayIndices: [1, 2],
        resumeHint: 'Skip writes [1,2] and resume step 3.',
      });
    } finally {
      for (const d of disposers) d?.();
    }

    results.activityLaneEpochAndContinuation = { passed: true };
  }

  console.log(JSON.stringify({ passed: true, suite: 'v7-iter5-w09-handoff-activity', ...results }));
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
