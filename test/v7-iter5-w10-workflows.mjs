// Iteration 5 W10 regression suite:
//   1. I5-R5 P1-6: Multi-step workflow drift Repin re-anchoring & atomic batch apply-all / driftIds
//   2. I5-R5 P2-8: EN/ZH localization for triggerPrompt (workflow-http.mjs) & drift step labels (workflow-healing.mjs)
//   3. I5-R2 #5:   WeChat 4.0 Weixin.exe canonical app key -> win:wechat
//   4. I5-R5 P0-2: Extension side-panel user-initiated recording (rec-ui-*) full lifecycle & redacted draft save

import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  appendDriftLog,
  assembleSafeQueryUrl,
  attemptReadOnlySelfHeal,
  evaluateUiaHealing,
  formatDriftStepLabel,
  markDriftEntriesApplied,
  markDriftEntryApplied,
  readDriftLogs
} from '../mcp/workflow-healing.mjs';
import {
  WORKFLOWS_ROUTE,
  compileTurnTraceToDraft,
  createWorkflowHttpHandler
} from '../mcp/workflow-http.mjs';
import {
  WorkflowRecorder,
  computeWorkflowDigest,
  getDraft,
  ingestSidePanelRecordingEvent,
  listDrafts
} from '../mcp/workflow-recorder.mjs';
import { computeWorkflowRevision, getCase, saveCase } from '../mcp/test-cases.mjs';
import { consumeValuesRef } from '../mcp/workflow-refs.mjs';

function invokeHttpHandler(handler, { method = 'GET', url = WORKFLOWS_ROUTE, headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? '' : JSON.stringify(body);
    const req = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []);
    req.method = method;
    req.url = url;
    req.headers = {
      host: '127.0.0.1:43199',
      'x-wcu-request': '1',
      ...(payload ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload, 'utf8')) } : {}),
      ...headers
    };
    req.socket = { remoteAddress: '127.0.0.1' };
    let statusCode = 200;
    let resHeaders = {};
    const chunks = [];
    const res = {
      writeHead(code, hdrs = {}) {
        statusCode = code;
        resHeaders = hdrs;
      },
      end(data) {
        if (data) chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data)));
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch {}
        resolve({ statusCode, headers: resHeaders, raw, json });
      }
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}

function makeSixStepWorkflow(name) {
  const wf = {
    version: 2,
    kind: 'browser_workflow',
    name,
    description: 'Multi-step search workflow',
    source: 'recorded',
    target: {
      kind: 'browser',
      origin: 'https://portal.example.test',
      route: 'https://portal.example.test/search'
    },
    parameters: [
      { key: 'query_term', inputType: 'text', sensitive: false, required: true }
    ],
    risky: true,
    hasRiskySteps: true,
    hasManualBarriers: false,
    steps: [
      { type: 'navigate', urlTemplate: 'https://portal.example.test/search', origin: 'https://portal.example.test' },
      { type: 'click', selector: '[data-testid="tab-papers-v1"]', actionIntent: 'readonly_nav', risky: false, textHint: 'Papers' },
      { type: 'set_value', selector: '#query-input', inputKey: 'query_term', inputType: 'text', sensitive: false, required: true },
      { type: 'click', selector: '[data-testid="filter-open-v1"]', actionIntent: 'readonly_nav', risky: false, textHint: 'Filter' },
      { type: 'click', selector: '[data-testid="sort-recent-v1"]', actionIntent: 'readonly_nav', risky: false, textHint: 'Sort' },
      { type: 'click', selector: '[data-testid="run-search"]', risky: true, riskReason: 'interactive_click', textHint: 'Search' }
    ]
  };
  wf.digest = computeWorkflowDigest(wf);
  return wf;
}

const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-i5-w10-'));
const casesDir = path.join(tmpRoot, 'test-cases');
const expDir = path.join(tmpRoot, 'experience');
const env = {
  ...process.env,
  WCU_TEST_CASE_DIR: casesDir,
  WCU_EXPERIENCE_DIR: expDir
};

try {
  // =========================================================================
  // 1. I5-R5 P1-6: Multi-Step Drift Repin Re-Anchoring & Batch apply-all
  // =========================================================================
  {
    // 1a. Unit test: markDriftEntryApplied only supersedes SAME stepIndex and re-anchors OTHER unaltered steps
    const unitDir = path.join(tmpRoot, 'unit-reanchor');
    const d0 = 'a'.repeat(64);
    const d1 = 'b'.repeat(64);
    const dStale = '9'.repeat(64);

    const step1Primary = await appendDriftLog(unitDir, {
      workflowName: 'unit-wf',
      workflowDigest: d0,
      stepIndex: 1,
      oldSelector: '.old-1',
      suggestedSelector: '[data-testid="new-1a"]',
      suggestedScore: 95
    });
    const step1Sibling = await appendDriftLog(unitDir, {
      workflowName: 'unit-wf',
      workflowDigest: d0,
      stepIndex: 1,
      oldSelector: '.old-1',
      suggestedSelector: '[data-testid="new-1b"]',
      suggestedScore: 80
    });
    const step4Pending = await appendDriftLog(unitDir, {
      workflowName: 'unit-wf',
      workflowDigest: d0,
      stepIndex: 4,
      oldSelector: '.old-4',
      suggestedSelector: '[data-testid="new-4"]',
      suggestedScore: 92
    });
    const step5OldDigest = await appendDriftLog(unitDir, {
      workflowName: 'unit-wf',
      workflowDigest: dStale,
      stepIndex: 5,
      oldSelector: '.old-5',
      suggestedSelector: '[data-testid="new-5"]',
      suggestedScore: 90
    });
    const otherWfDrift = await appendDriftLog(unitDir, {
      workflowName: 'other-wf',
      workflowDigest: d0,
      stepIndex: 4,
      oldSelector: '.other',
      suggestedSelector: '[data-testid="other-new"]',
      suggestedScore: 90
    });

    const mark1 = await markDriftEntryApplied(unitDir, 'unit-wf', step1Primary.driftId, {
      newDigest: d1,
      previousDigest: d0
    });
    assert.equal(mark1.updated, true);
    assert.equal(mark1.entry.status, 'applied');
    assert.equal(mark1.supersededCount, 1, 'Only same-step sibling must be superseded');
    assert.equal(mark1.reanchoredCount, 1, 'Other step pending drift on previousDigest must be re-anchored');

    const unitLogs = await readDriftLogs(unitDir, 'unit-wf');
    const byId = new Map(unitLogs.map((e) => [e.driftId, e]));
    assert.equal(byId.get(step1Primary.driftId).status, 'applied');
    assert.equal(byId.get(step1Sibling.driftId).status, 'superseded');
    assert.equal(byId.get(step4Pending.driftId).status, 'pending', 'Step 5 drift MUST remain pending after Step 2 repin');
    assert.equal(byId.get(step4Pending.driftId).workflowDigest, d1, 'Step 5 drift MUST re-anchor to newDigest');
    assert.equal(byId.get(step4Pending.driftId).reanchoredFromDigest, d0, 'Audit field reanchoredFromDigest must preserve previousDigest');
    assert.equal(byId.get(step5OldDigest.driftId).workflowDigest, dStale, 'Stale older-digest drift must NOT be silently re-anchored');
    const otherLogs = await readDriftLogs(unitDir, 'other-wf');
    assert.equal(otherLogs[0].workflowDigest, d0, 'Different workflow drift must remain untouched');
    assert.equal(otherLogs[0].driftId, otherWfDrift.driftId);

    // 1b. HTTP end-to-end sequential 2-step Repin (Step 2 -> re-anchors Step 5 -> Step 5 applies cleanly!)
    const wfSeq = makeSixStepWorkflow('seq-repin-flow');
    await saveCase(wfSeq, true, env);
    const rev0 = computeWorkflowRevision(wfSeq);
    const digest0 = wfSeq.digest;

    const driftStep2a = await appendDriftLog(casesDir, {
      workflowName: wfSeq.name,
      workflowDigest: digest0,
      stepIndex: 1,
      oldSelector: '[data-testid="tab-papers-v1"]',
      suggestedSelector: '[data-testid="tab-papers-v2"]',
      suggestedScore: 95
    });
    const driftStep2b = await appendDriftLog(casesDir, {
      workflowName: wfSeq.name,
      workflowDigest: digest0,
      stepIndex: 1,
      oldSelector: '[data-testid="tab-papers-v1"]',
      suggestedSelector: '.papers-tab-fallback',
      suggestedScore: 70
    });
    const driftStep5 = await appendDriftLog(casesDir, {
      workflowName: wfSeq.name,
      workflowDigest: digest0,
      stepIndex: 4,
      oldSelector: '[data-testid="sort-recent-v1"]',
      suggestedSelector: '[data-testid="sort-recent-v2"]',
      suggestedScore: 96
    });

    const handler = createWorkflowHttpHandler({
      env,
      trustedRequest: () => true,
      onIndexChanged: async () => {}
    });

    // Apply Step 2 (index 1) first
    const repinStep2 = await invokeHttpHandler(handler, {
      method: 'POST',
      url: WORKFLOWS_ROUTE,
      body: {
        op: 'workflow-repin',
        name: wfSeq.name,
        revision: rev0,
        digest: digest0,
        driftId: driftStep2a.driftId,
        stepIndex: 1,
        action: 'apply'
      }
    });
    assert.equal(repinStep2.statusCode, 200, `Expected 200, got ${repinStep2.statusCode}: ${repinStep2.raw}`);
    assert.equal(repinStep2.json.driftStatus, 'applied');
    assert.equal(repinStep2.json.supersededCount, 1);
    assert.equal(repinStep2.json.reanchoredCount, 1);
    assert.notEqual(repinStep2.json.digest, digest0);

    // Confirm Step 5 drift stayed pending & re-anchored to repinStep2.json.digest
    const midLogs = await readDriftLogs(casesDir, wfSeq.name);
    const midById = new Map(midLogs.map((e) => [e.driftId, e]));
    assert.equal(midById.get(driftStep2b.driftId).status, 'superseded');
    assert.equal(midById.get(driftStep5.driftId).status, 'pending');
    assert.equal(midById.get(driftStep5.driftId).workflowDigest, repinStep2.json.digest);
    assert.equal(midById.get(driftStep5.driftId).reanchoredFromDigest, digest0);

    // Apply Step 5 (index 4) next — must succeed cleanly with zero WORKFLOW_DRIFT_STALE!
    const repinStep5 = await invokeHttpHandler(handler, {
      method: 'POST',
      url: WORKFLOWS_ROUTE,
      body: {
        op: 'workflow-repin',
        name: wfSeq.name,
        revision: repinStep2.json.revision,
        digest: repinStep2.json.digest,
        driftId: driftStep5.driftId,
        stepIndex: 4,
        action: 'apply'
      }
    });
    assert.equal(repinStep5.statusCode, 200, `Expected 200, got ${repinStep5.statusCode}: ${repinStep5.raw}`);
    assert.equal(repinStep5.json.driftStatus, 'applied');
    assert.notEqual(repinStep5.json.digest, repinStep2.json.digest);

    const savedSeq = await getCase(wfSeq.name, env);
    assert.equal(savedSeq.steps[1].selector, '[data-testid="tab-papers-v2"]');
    assert.equal(savedSeq.steps[4].selector, '[data-testid="sort-recent-v2"]');
    assert.equal(savedSeq.digest, repinStep5.json.digest);

    // 1c. HTTP end-to-end atomic batch `applyAll: true`
    const wfBatchAll = makeSixStepWorkflow('batch-apply-all-flow');
    await saveCase(wfBatchAll, true, env);
    const batchRev0 = computeWorkflowRevision(wfBatchAll);
    const batchDig0 = wfBatchAll.digest;

    const bStep2Weak = await appendDriftLog(casesDir, {
      workflowName: wfBatchAll.name,
      workflowDigest: batchDig0,
      stepIndex: 1,
      oldSelector: '[data-testid="tab-papers-v1"]',
      suggestedSelector: '.papers-weak',
      suggestedScore: 68
    });
    const bStep2Best = await appendDriftLog(casesDir, {
      workflowName: wfBatchAll.name,
      workflowDigest: batchDig0,
      stepIndex: 1,
      oldSelector: '[data-testid="tab-papers-v1"]',
      suggestedSelector: '[data-testid="tab-papers-batch"]',
      suggestedScore: 96
    });
    const bStep5 = await appendDriftLog(casesDir, {
      workflowName: wfBatchAll.name,
      workflowDigest: batchDig0,
      stepIndex: 4,
      oldSelector: '[data-testid="sort-recent-v1"]',
      suggestedSelector: '[data-testid="sort-recent-batch"]',
      suggestedScore: 94
    });

    const batchRes = await invokeHttpHandler(handler, {
      method: 'POST',
      url: WORKFLOWS_ROUTE,
      body: {
        op: 'workflow-repin',
        name: wfBatchAll.name,
        revision: batchRev0,
        digest: batchDig0,
        applyAll: true
      }
    });
    assert.equal(batchRes.statusCode, 200, `applyAll expected 200, got ${batchRes.statusCode}: ${batchRes.raw}`);
    assert.equal(batchRes.json.driftStatus, 'applied');
    assert.equal(batchRes.json.appliedCount, 2);
    assert.deepEqual(batchRes.json.appliedStepIndices, [1, 4]);
    assert.deepEqual(batchRes.json.appliedDriftIds, [bStep2Best.driftId, bStep5.driftId]);
    assert.equal(batchRes.json.supersededCount, 1);
    assert.equal(batchRes.json.reanchoredCount, 0);
    assert.notEqual(batchRes.json.digest, batchDig0);

    const savedBatchAll = await getCase(wfBatchAll.name, env);
    assert.equal(savedBatchAll.steps[1].selector, '[data-testid="tab-papers-batch"]');
    assert.equal(savedBatchAll.steps[4].selector, '[data-testid="sort-recent-batch"]');
    assert.equal(savedBatchAll.digest, batchRes.json.digest);
    const batchLogs = await readDriftLogs(casesDir, wfBatchAll.name);
    const batchById = new Map(batchLogs.map((e) => [e.driftId, e]));
    assert.equal(batchById.get(bStep2Best.driftId).status, 'applied');
    assert.equal(batchById.get(bStep5.driftId).status, 'applied');
    assert.equal(batchById.get(bStep2Weak.driftId).status, 'superseded');

    // Calling applyAll when 0 pending drifts remain is safely idempotent
    const emptyBatch = await invokeHttpHandler(handler, {
      method: 'POST',
      url: WORKFLOWS_ROUTE,
      body: {
        op: 'workflow-repin',
        name: wfBatchAll.name,
        revision: batchRes.json.revision,
        digest: batchRes.json.digest,
        applyAll: true
      }
    });
    assert.equal(emptyBatch.statusCode, 200);
    assert.equal(emptyBatch.json.appliedCount, 0);
    assert.equal(emptyBatch.json.digest, batchRes.json.digest);

    // 1d. HTTP partial batch `driftIds: [...]` applies selected steps atomically AND re-anchors unselected step!
    const wfPartial = makeSixStepWorkflow('batch-drift-ids-flow');
    await saveCase(wfPartial, true, env);
    const pRev0 = computeWorkflowRevision(wfPartial);
    const pDig0 = wfPartial.digest;

    const pStep2 = await appendDriftLog(casesDir, {
      workflowName: wfPartial.name,
      workflowDigest: pDig0,
      stepIndex: 1,
      oldSelector: '[data-testid="tab-papers-v1"]',
      suggestedSelector: '[data-testid="tab-papers-partial"]',
      suggestedScore: 95
    });
    const pStep4 = await appendDriftLog(casesDir, {
      workflowName: wfPartial.name,
      workflowDigest: pDig0,
      stepIndex: 3,
      oldSelector: '[data-testid="filter-open-v1"]',
      suggestedSelector: '[data-testid="filter-open-partial"]',
      suggestedScore: 95
    });
    const pStep5Untouched = await appendDriftLog(casesDir, {
      workflowName: wfPartial.name,
      workflowDigest: pDig0,
      stepIndex: 4,
      oldSelector: '[data-testid="sort-recent-v1"]',
      suggestedSelector: '[data-testid="sort-recent-later"]',
      suggestedScore: 95
    });

    // Reject duplicate stepIndex inside explicit driftIds
    const pStep2Dup = await appendDriftLog(casesDir, {
      workflowName: wfPartial.name,
      workflowDigest: pDig0,
      stepIndex: 1,
      oldSelector: '[data-testid="tab-papers-v1"]',
      suggestedSelector: '[data-testid="tab-papers-dup"]',
      suggestedScore: 91
    });
    const dupErr = await invokeHttpHandler(handler, {
      method: 'POST',
      url: WORKFLOWS_ROUTE,
      body: {
        op: 'workflow-repin',
        name: wfPartial.name,
        revision: pRev0,
        digest: pDig0,
        driftIds: [pStep2.driftId, pStep2Dup.driftId]
      }
    });
    assert.equal(dupErr.statusCode, 400);

    // Apply steps 2 & 4 via driftIds; step 5 stays pending and re-anchors to new digest!
    const partialRes = await invokeHttpHandler(handler, {
      method: 'POST',
      url: WORKFLOWS_ROUTE,
      body: {
        op: 'workflow-repin',
        name: wfPartial.name,
        revision: pRev0,
        digest: pDig0,
        driftIds: [pStep2.driftId, pStep4.driftId]
      }
    });
    assert.equal(partialRes.statusCode, 200, `partial driftIds failed: ${partialRes.raw}`);
    assert.equal(partialRes.json.appliedCount, 2);
    assert.equal(partialRes.json.supersededCount, 1);
    assert.equal(partialRes.json.reanchoredCount, 1);

    const partialLogs = await readDriftLogs(casesDir, wfPartial.name);
    const partialById = new Map(partialLogs.map((e) => [e.driftId, e]));
    assert.equal(partialById.get(pStep2Dup.driftId).status, 'superseded');
    assert.equal(partialById.get(pStep5Untouched.driftId).status, 'pending');
    assert.equal(partialById.get(pStep5Untouched.driftId).workflowDigest, partialRes.json.digest);
    assert.equal(partialById.get(pStep5Untouched.driftId).reanchoredFromDigest, pDig0);

    // Also test exact GUI payload shape (action: 'apply', applyAll: true, driftIds: [...]) with competing drifts on same step
    const wfGuiApplyAll = makeSixStepWorkflow('gui-apply-all-combined');
    await saveCase(wfGuiApplyAll, true, env);
    const gRev0 = computeWorkflowRevision(wfGuiApplyAll);
    const gDig0 = wfGuiApplyAll.digest;
    const g1Weak = await appendDriftLog(casesDir, {
      workflowName: wfGuiApplyAll.name,
      workflowDigest: gDig0,
      stepIndex: 1,
      oldSelector: '[data-testid="tab-papers-v1"]',
      suggestedSelector: '.weak-gui',
      suggestedScore: 65
    });
    const g1Best = await appendDriftLog(casesDir, {
      workflowName: wfGuiApplyAll.name,
      workflowDigest: gDig0,
      stepIndex: 1,
      oldSelector: '[data-testid="tab-papers-v1"]',
      suggestedSelector: '[data-testid="tab-papers-gui"]',
      suggestedScore: 98
    });
    const g4 = await appendDriftLog(casesDir, {
      workflowName: wfGuiApplyAll.name,
      workflowDigest: gDig0,
      stepIndex: 4,
      oldSelector: '[data-testid="sort-recent-v1"]',
      suggestedSelector: '[data-testid="sort-recent-gui"]',
      suggestedScore: 94
    });
    const guiBatchRes = await invokeHttpHandler(handler, {
      method: 'POST',
      url: WORKFLOWS_ROUTE,
      body: {
        op: 'workflow-repin',
        name: wfGuiApplyAll.name,
        revision: gRev0,
        digest: gDig0,
        action: 'apply',
        applyAll: true,
        driftIds: [g1Weak.driftId, g1Best.driftId, g4.driftId]
      }
    });
    assert.equal(guiBatchRes.statusCode, 200, `GUI combined applyAll+driftIds failed: ${guiBatchRes.raw}`);
    assert.equal(guiBatchRes.json.appliedCount, 2);
    assert.equal(guiBatchRes.json.supersededCount, 1);
    const savedGuiBatch = await getCase(wfGuiApplyAll.name, env);
    assert.equal(savedGuiBatch.steps[1].selector, '[data-testid="tab-papers-gui"]');
    assert.equal(savedGuiBatch.steps[4].selector, '[data-testid="sort-recent-gui"]');

    // Also verify markDriftEntriesApplied export works directly
    assert.equal(typeof markDriftEntriesApplied, 'function');

    // 1e. [R2 P1-4] workflow-repin rollback on drift-logs.json commit failure (single + batch driftIds + batch applyAll)
    {
      const rbCasesDir = path.join(tmpRoot, 'repin-rollback-cases');
      const rbEnv = { ...process.env, WCU_TEST_CASE_DIR: rbCasesDir, WCU_EXPERIENCE_DIR: expDir };
      let indexChangedCalls = 0;
      const rbHandler = createWorkflowHttpHandler({
        env: rbEnv,
        trustedRequest: () => true,
        onIndexChanged: async () => { indexChangedCalls++; }
      });

      // Helper: inflate drift-logs.json with compact single-line JSON just under 512 KiB so readDriftLogs()
      // succeeds, while markDriftEntryApplied()/markDriftEntriesApplied()'s pretty-printed JSON.stringify(..., null, 2)
      // exceeds MAX_DRIFT_FILE_BYTES (512 KiB) and fails deterministically AFTER saveCase(next, true, env).
      const driftFile = path.join(rbCasesDir, 'drift-logs.json');
      const inflateDriftStoreForPrettyWriteFailure = async () => {
        const cleanRaw = await readFile(driftFile, 'utf8');
        const store = JSON.parse(cleanRaw);
        const padded = { version: 1, entries: [...store.entries] };
        const filler = {
          driftId: 'drift-pad00001',
          workflowName: 'unrelated-pad-wf',
          workflowDigest: 'c'.repeat(64),
          stepIndex: 0,
          recordedAt: '2026-12-15T00:00:00.000Z',
          healMethod: 'ax_locate_unique',
          oldSelector: '.pad-old',
          suggestedSelector: '.pad-new',
          suggestedScore: 50,
          status: 'dismissed'
        };
        let padIdx = 0;
        while (Buffer.byteLength(JSON.stringify(padded), 'utf8') < 470 * 1024) {
          padIdx++;
          padded.entries.push({ ...filler, driftId: `drift-pad${String(padIdx).padStart(5, '0')}` });
        }
        const compactPayload = JSON.stringify(padded);
        assert.ok(Buffer.byteLength(compactPayload, 'utf8') <= 512 * 1024, 'compact drift-logs.json must stay readable');
        assert.ok(Buffer.byteLength(JSON.stringify(padded, null, 2) + '\n', 'utf8') > 512 * 1024, 'pretty-printed drift-logs.json must exceed 512 KiB');
        await writeFile(driftFile, compactPayload, 'utf8');
        return cleanRaw;
      };

      // 1e-i. Single-drift workflow-repin rollback
      const wfSingleRb = makeSixStepWorkflow('repin-rollback-single');
      await saveCase(wfSingleRb, true, rbEnv);
      const sRev0 = computeWorkflowRevision(wfSingleRb);
      const sDig0 = wfSingleRb.digest;
      const sDrift1 = await appendDriftLog(rbCasesDir, {
        workflowName: wfSingleRb.name,
        workflowDigest: sDig0,
        stepIndex: 1,
        oldSelector: '[data-testid="tab-papers-v1"]',
        suggestedSelector: '[data-testid="tab-papers-rb-single"]',
        suggestedScore: 95
      });
      const sDrift4 = await appendDriftLog(rbCasesDir, {
        workflowName: wfSingleRb.name,
        workflowDigest: sDig0,
        stepIndex: 4,
        oldSelector: '[data-testid="sort-recent-v1"]',
        suggestedSelector: '[data-testid="sort-recent-rb-single"]',
        suggestedScore: 94
      });
      const cleanSingleDrift = await inflateDriftStoreForPrettyWriteFailure();
      const singleFail = await invokeHttpHandler(rbHandler, {
        method: 'POST',
        url: WORKFLOWS_ROUTE,
        body: {
          op: 'workflow-repin',
          name: wfSingleRb.name,
          revision: sRev0,
          digest: sDig0,
          driftId: sDrift1.driftId,
          stepIndex: 1,
          action: 'apply'
        }
      });
      assert.equal(singleFail.statusCode, 500, `Expected 500 on sidecar write failure, got ${singleFail.statusCode}: ${singleFail.raw}`);
      assert.equal(indexChangedCalls, 0, 'Failed repin must not notify index change');
      const rolledBackSingle = await getCase(wfSingleRb.name, rbEnv);
      assert.equal(rolledBackSingle.digest, sDig0, 'Single repin failure must roll back signed case digest');
      assert.equal(computeWorkflowRevision(rolledBackSingle), sRev0, 'Single repin failure must roll back exact revision');
      assert.equal(rolledBackSingle.steps[1].selector, '[data-testid="tab-papers-v1"]', 'Single repin failure must restore prior selector');

      // After sidecar recovers, retrying the exact same pending drift succeeds (never stranded as WORKFLOW_DRIFT_STALE!)
      await writeFile(driftFile, cleanSingleDrift, 'utf8');
      const singleRetry = await invokeHttpHandler(rbHandler, {
        method: 'POST',
        url: WORKFLOWS_ROUTE,
        body: {
          op: 'workflow-repin',
          name: wfSingleRb.name,
          revision: sRev0,
          digest: sDig0,
          driftId: sDrift1.driftId,
          stepIndex: 1,
          action: 'apply'
        }
      });
      assert.equal(singleRetry.statusCode, 200, `Retry after single rollback must succeed: ${singleRetry.raw}`);
      assert.equal(singleRetry.json.driftStatus, 'applied');
      assert.equal(singleRetry.json.reanchoredCount, 1);
      const singleStep4After = (await readDriftLogs(rbCasesDir, wfSingleRb.name)).find((d) => d.driftId === sDrift4.driftId);
      assert.equal(singleStep4After.status, 'pending');
      assert.equal(singleStep4After.workflowDigest, singleRetry.json.digest);

      // 1e-ii. Batch (applyAll & driftIds) workflow-repin rollback
      for (const mode of ['applyAll', 'driftIds']) {
        const wfBatchRb = makeSixStepWorkflow(`repin-rollback-${mode}`);
        await saveCase(wfBatchRb, true, rbEnv);
        const bRev0 = computeWorkflowRevision(wfBatchRb);
        const bDig0 = wfBatchRb.digest;
        const bD1 = await appendDriftLog(rbCasesDir, {
          workflowName: wfBatchRb.name,
          workflowDigest: bDig0,
          stepIndex: 1,
          oldSelector: '[data-testid="tab-papers-v1"]',
          suggestedSelector: `[data-testid="tab-papers-rb-${mode}"]`,
          suggestedScore: 95
        });
        const bD4 = await appendDriftLog(rbCasesDir, {
          workflowName: wfBatchRb.name,
          workflowDigest: bDig0,
          stepIndex: 4,
          oldSelector: '[data-testid="sort-recent-v1"]',
          suggestedSelector: `[data-testid="sort-recent-rb-${mode}"]`,
          suggestedScore: 96
        });
        const cleanBatchDrift = await inflateDriftStoreForPrettyWriteFailure();
        const prevIndexCalls = indexChangedCalls;
        const batchReqBody = mode === 'applyAll'
          ? { op: 'workflow-repin', name: wfBatchRb.name, revision: bRev0, digest: bDig0, applyAll: true }
          : { op: 'workflow-repin', name: wfBatchRb.name, revision: bRev0, digest: bDig0, driftIds: [bD1.driftId, bD4.driftId] };
        const batchFail = await invokeHttpHandler(rbHandler, {
          method: 'POST',
          url: WORKFLOWS_ROUTE,
          body: batchReqBody
        });
        assert.equal(batchFail.statusCode, 500, `[${mode}] expected 500 on sidecar failure, got ${batchFail.statusCode}`);
        assert.equal(indexChangedCalls, prevIndexCalls);
        const rolledBackBatch = await getCase(wfBatchRb.name, rbEnv);
        assert.equal(rolledBackBatch.digest, bDig0, `[${mode}] batch failure must restore prior digest`);
        assert.equal(computeWorkflowRevision(rolledBackBatch), bRev0, `[${mode}] batch failure must restore prior revision`);
        assert.equal(rolledBackBatch.steps[1].selector, '[data-testid="tab-papers-v1"]');
        assert.equal(rolledBackBatch.steps[4].selector, '[data-testid="sort-recent-v1"]');

        // Restore sidecar and retry -> must succeed cleanly without WORKFLOW_DRIFT_STALE!
        await writeFile(driftFile, cleanBatchDrift, 'utf8');
        const batchRetry = await invokeHttpHandler(rbHandler, {
          method: 'POST',
          url: WORKFLOWS_ROUTE,
          body: batchReqBody
        });
        assert.equal(batchRetry.statusCode, 200, `[${mode}] retry after rollback must succeed: ${batchRetry.raw}`);
        assert.equal(batchRetry.json.appliedCount, 2);
        const savedAfterRetry = await getCase(wfBatchRb.name, rbEnv);
        assert.equal(savedAfterRetry.steps[1].selector, `[data-testid="tab-papers-rb-${mode}"]`);
        assert.equal(savedAfterRetry.steps[4].selector, `[data-testid="sort-recent-rb-${mode}"]`);
      }
    }

    // Verify write-step no-self-healing redline remains strictly intact!
    let writeLocateCalls = 0;
    const writeBlocked = await attemptReadOnlySelfHeal({
      step: { type: 'set_value', selector: '#query-input', inputKey: 'query_term', origin: 'https://portal.example.test' },
      locateFn: async () => { writeLocateCalls++; return { ok: true, count: 1, matches: [{ backendNodeId: 1 }] }; },
      tabOrigin: 'https://portal.example.test',
      stepIndex: 2
    });
    assert.equal(writeBlocked.healed, false);
    assert.equal(writeBlocked.reason, 'write_step_heal_forbidden');
    assert.equal(writeLocateCalls, 0);

    // Verify assembleSafeQueryUrl policy guards stay enforced after decoupling policy.mjs
    assert.throws(
      () => assembleSafeQueryUrl({ type: 'navigate', urlTemplate: 'http://169.254.169.254/latest/meta-data', origin: 'http://169.254.169.254' }, {}),
      /WCU_POLICY_DENIED/
    );
    assert.throws(
      () =>
        assembleSafeQueryUrl(
          { type: 'navigate', urlTemplate: 'http://127.0.0.1:43210/api', origin: 'http://127.0.0.1:43210' },
          {},
          { env: { WCU_HOST_PORTS: '43210' } }
        ),
      /WCU_POLICY_DENIED/
    );
  }

  // =========================================================================
  // 2. I5-R5 P2-8: EN/ZH Localization for triggerPrompt & Drift Step Labels
  // =========================================================================
  {
    const wfLoc = makeSixStepWorkflow('Paper Search Flow');
    await saveCase(wfLoc, true, env);
    const plainSecret = 'MY_LOCAL_PARAM_VALUE_42';

    // 2a. Dynamic getLocale callback: EN vs ZH
    let currentLocale = 'zh';
    const localizedHandler = createWorkflowHttpHandler({
      env,
      trustedRequest: () => true,
      getLocale: () => currentLocale,
      onIndexChanged: async () => {}
    });

    // ZH mode — exact Chinese wording
    const zhRes = await invokeHttpHandler(localizedHandler, {
      method: 'POST',
      url: WORKFLOWS_ROUTE,
      body: {
        op: 'workflow-values-ref',
        name: wfLoc.name,
        digest: wfLoc.digest,
        values: { query_term: plainSecret }
      }
    });
    assert.equal(zhRes.statusCode, 200);
    assert.equal(
      zhRes.json.triggerPrompt,
      `请运行已保存的工作流「Paper Search Flow」，使用本地参数凭证 valuesRef=${zhRes.json.valuesRef}（已绑定参数键：query_term）。`
    );
    assert.equal(zhRes.json.triggerPrompt.includes(plainSecret), false);

    // EN mode via getLocale ('en-US')
    currentLocale = 'en-US';
    const enRes = await invokeHttpHandler(localizedHandler, {
      method: 'POST',
      url: WORKFLOWS_ROUTE,
      body: {
        op: 'workflow-values-ref',
        name: wfLoc.name,
        digest: wfLoc.digest,
        values: { query_term: plainSecret }
      }
    });
    assert.equal(enRes.statusCode, 200);
    assert.equal(
      enRes.json.triggerPrompt,
      `Please run saved workflow "Paper Search Flow" using valuesRef="${enRes.json.valuesRef}" (bound parameter keys: query_term).`
    );
    assert.equal(/[\u4e00-\u9fff]/.test(enRes.json.triggerPrompt), false, 'EN triggerPrompt must contain zero Chinese chars');
    assert.equal(enRes.json.triggerPrompt.includes(plainSecret), false, 'EN triggerPrompt must contain zero plaintext values');

    // Verify EN valuesRef still consumes cleanly
    const consumedEn = await consumeValuesRef(enRes.json.valuesRef, {
      workflowName: wfLoc.name,
      workflowDigest: wfLoc.digest,
      env
    });
    assert.deepEqual(consumedEn, { query_term: plainSecret });

    // Fallback handler (no getLocale): defaults to ZH, supports ?locale=en and Accept-Language: en-US
    const wfOpt = {
      ...makeSixStepWorkflow('Paper Quick View'),
      parameters: [],
      steps: [
        { type: 'navigate', urlTemplate: 'https://portal.example.test/search', origin: 'https://portal.example.test' },
        { type: 'click', selector: '[data-testid="tab-papers-v1"]', actionIntent: 'readonly_nav', risky: false, textHint: 'Papers' }
      ]
    };
    wfOpt.digest = computeWorkflowDigest(wfOpt);
    await saveCase(wfOpt, true, env);

    const defaultHandler = createWorkflowHttpHandler({
      env,
      trustedRequest: () => true,
      onIndexChanged: async () => {}
    });
    const defZh = await invokeHttpHandler(defaultHandler, {
      method: 'POST',
      url: WORKFLOWS_ROUTE,
      body: { op: 'workflow-values-ref', name: wfOpt.name, digest: wfOpt.digest, values: {} }
    });
    assert.equal(defZh.statusCode, 200);
    assert.equal(
      defZh.json.triggerPrompt,
      `请运行已保存的工作流「Paper Quick View」，使用本地参数凭证 valuesRef=${defZh.json.valuesRef}。`
    );

    const queryEn = await invokeHttpHandler(defaultHandler, {
      method: 'POST',
      url: `${WORKFLOWS_ROUTE}?locale=en`,
      body: { op: 'workflow-values-ref', name: wfOpt.name, digest: wfOpt.digest, values: {} }
    });
    assert.equal(queryEn.statusCode, 200);
    assert.equal(
      queryEn.json.triggerPrompt,
      `Please run saved workflow "Paper Quick View" using valuesRef="${queryEn.json.valuesRef}".`
    );

    const headerEn = await invokeHttpHandler(defaultHandler, {
      method: 'POST',
      url: WORKFLOWS_ROUTE,
      headers: { 'accept-language': 'en-GB,en;q=0.9' },
      body: { op: 'workflow-values-ref', name: wfLoc.name, digest: wfLoc.digest, values: { query_term: plainSecret } }
    });
    assert.equal(headerEn.statusCode, 200);
    assert.ok(headerEn.json.triggerPrompt.startsWith('Please run saved workflow "Paper Search Flow" using valuesRef="'));

    // 2b. Drift step labels in workflow-healing.mjs (ZH default vs EN)
    assert.equal(formatDriftStepLabel(0), '第 1 步');
    assert.equal(formatDriftStepLabel(4), '第 5 步');
    assert.equal(formatDriftStepLabel(4, { locale: 'zh-CN' }), '第 5 步');
    assert.equal(formatDriftStepLabel(0, { locale: 'en' }), 'Step 1');
    assert.equal(formatDriftStepLabel(4, { locale: 'en-US' }), 'Step 5');

    const browserHandoffZh = await attemptReadOnlySelfHeal({
      step: { type: 'click', selector: '#pay', risky: true, origin: 'https://portal.example.test' },
      tabOrigin: 'https://portal.example.test',
      stepIndex: 2
    });
    assert.equal(browserHandoffZh.handoff.where, 'https://portal.example.test · 第 3 步');

    const browserHandoffEn = await attemptReadOnlySelfHeal({
      step: { type: 'click', selector: '#pay', risky: true, origin: 'https://portal.example.test' },
      tabOrigin: 'https://portal.example.test',
      stepIndex: 2,
      locale: 'en-US'
    });
    assert.equal(browserHandoffEn.handoff.where, 'https://portal.example.test · Step 3');

    const desktopStep = {
      type: 'desktop_click',
      surface: 'desktop',
      risky: true,
      windowSpec: { processName: 'notepad.exe' }
    };
    const desktopHandoffZh = evaluateUiaHealing({ step: desktopStep, stepIndex: 3 });
    assert.equal(desktopHandoffZh.handoff.where, 'win:notepad · 第 4 步');

    const desktopHandoffEn = evaluateUiaHealing({ step: desktopStep, stepIndex: 3, locale: 'en' });
    assert.equal(desktopHandoffEn.handoff.where, 'win:notepad · Step 4');
  }

  // =========================================================================
  // 3. I5-R2 #5: WeChat 4.0 Weixin.exe Canonical App Key -> win:wechat
  // =========================================================================
  {
    const variants = [
      { label: 'Weixin.exe', processName: 'Weixin.exe' },
      { label: 'weixin', processName: 'weixin' },
      { label: 'win:weixin', processName: 'win:weixin' },
      { label: 'full-path-Weixin.exe', processName: 'C:\\Program Files\\Tencent\\Weixin\\Weixin.exe' },
      { label: 'WeChat.exe', processName: 'WeChat.exe' },
      { label: 'WeChatAppEx.exe', processName: 'WeChatAppEx.exe' },
      { label: 'WeixinAppEx.exe', processName: 'WeixinAppEx.exe' },
      { label: 'UWP-host-Weixin', processName: 'ApplicationFrameHost.exe', childProcessName: 'Weixin.exe' }
    ];
    for (const sample of variants) {
      const draft = compileTurnTraceToDraft({
        name: `WeChat variant ${sample.label}`,
        traceSteps: [
          {
            action: 'activate_window',
            surface: 'desktop',
            processName: sample.processName,
            ...(sample.childProcessName ? { childProcessName: sample.childProcessName } : {}),
            windowTitle: '微信',
            ok: true
          }
        ]
      });
      assert.equal(draft.steps[0].appKey, 'win:wechat', `Expected win:wechat for ${sample.label}, got ${draft.steps[0].appKey}`);
      assert.equal(draft.desktopApps[0].appKey, 'win:wechat', `desktopApps must also unify to win:wechat for ${sample.label}`);
    }
  }

  // =========================================================================
  // 4. I5-R5 P0-2: Extension Side-Panel User-Initiated Recording (rec-ui-*)
  // =========================================================================
  {
    const spEnv = { ...process.env, WCU_TEST_CASE_DIR: path.join(tmpRoot, 'sp-cases') };
    const recorder = new WorkflowRecorder({ env: spEnv });
    const recId = 'rec-ui-a1b2c3d4e5f6';

    // Non-UI recording ID without UI source is cleanly ignored
    const nonUi = await recorder.ingestSidePanelRecordingEvent({
      method: 'DSH.recordingStarted',
      params: { recordingId: 'rec-agent-9999', origin: 'https://portal.example.test' }
    });
    assert.equal(nonUi.ok, false);
    assert.equal(nonUi.ignored, true);

    // 4a. Full user-initiated side-panel lifecycle with redaction redlines
    const started = await recorder.ingestSidePanelRecordingEvent({
      method: 'DSH.recordingStarted',
      params: {
        recordingId: recId,
        targetId: 'target-sp-1',
        origin: 'https://portal.example.test',
        title: 'https://portal.example.test/login?token=LEAKED_TITLE_TOK#frag',
        source: 'sidepanel',
        deadline: Date.now() + 300_000
      }
    });
    assert.equal(started.ok, true);
    assert.equal(started.recording, true);
    assert.equal(started.origin, 'https://portal.example.test');
    assert.equal(recorder.activeSession()?.recordingId, recId);

    // Normal text input carrying raw plaintext value -> value MUST be stripped!
    const ev1 = await recorder.ingestSidePanelRecordingEvent({
      method: 'DSH.recordingEvent',
      params: {
        recordingId: recId,
        targetId: 'target-sp-1',
        event: {
          kind: 'set_value',
          tag: 'input',
          inputType: 'text',
          name: 'keyword',
          selector: '#search-box',
          value: 'SECRET_USER_SEARCH_QUERY_123',
          rawValue: 'SECRET_RAW_VAL_456'
        }
      }
    });
    assert.equal(ev1.ok, true);
    assert.equal(ev1.stepCount, 1);

    // Sensitive password input -> MUST become manual_barrier (SENSITIVE_INPUT) with 0 plaintext & 0 password selector!
    const ev2 = await recorder.ingestSidePanelRecordingEvent({
      method: 'DSH.recordingEvent',
      params: {
        recordingId: recId,
        targetId: 'target-sp-1',
        event: {
          kind: 'set_value',
          tag: 'input',
          inputType: 'password',
          autocomplete: 'current-password',
          name: 'password',
          selector: 'input[name="password"]',
          value: 'MY_SUPER_SECRET_PASSWORD_789'
        }
      }
    });
    assert.equal(ev2.ok, true);
    assert.equal(ev2.barrier, 'SENSITIVE_INPUT');
    assert.equal(ev2.stepCount, 2);

    // Single-character keypresses and modified Enter MUST ALL be dropped (0 single-char keypresses)!
    for (const badKey of [
      { kind: 'keypress', key: 'a' },
      { kind: 'keypress', key: 'P' },
      { kind: 'keypress', key: '9' },
      { kind: 'keypress', key: 'Backspace' },
      { kind: 'keypress', key: 'Enter', ctrlKey: true },
      { kind: 'keydown', key: 's' }
    ]) {
      const kRes = await recorder.ingestSidePanelRecordingEvent({
        method: 'DSH.recordingEvent',
        params: { recordingId: recId, event: badKey }
      });
      assert.equal(kRes.stepCount, 2, `Key event ${JSON.stringify(badKey)} must NOT be recorded`);
    }

    // Clean Enter keypress IS recorded
    const evEnter = await recorder.ingestSidePanelRecordingEvent({
      method: 'DSH.recordingEvent',
      params: {
        recordingId: recId,
        event: { kind: 'keypress', key: 'Enter', isSubmit: true, selector: '#search-box' }
      }
    });
    assert.equal(evEnter.ok, true);
    assert.equal(evEnter.stepCount, 3);

    // Same-origin navigation with query/hash secret -> query/hash redacted
    const navSame = await recorder.ingestSidePanelRecordingEvent({
      method: 'DSH.recordingNavigated',
      params: {
        recordingId: recId,
        targetId: 'target-sp-1',
        origin: 'https://portal.example.test',
        url: 'https://portal.example.test/results?session=SECRET_SESS_XYZ#private_frag'
      }
    });
    assert.equal(navSame.ok, true);
    assert.equal(navSame.saved, false);
    assert.equal(navSame.stepCount, 4);

    // Click on result item
    const evClick = await recorder.ingestSidePanelRecordingEvent({
      method: 'DSH.recordingEvent',
      params: {
        recordingId: recId,
        event: {
          kind: 'click',
          tag: 'button',
          selector: '[data-testid="open-result"]',
          textHint: 'Open Details'
        }
      }
    });
    assert.equal(evClick.ok, true);
    assert.equal(evClick.stepCount, 5);

    // Stop recording -> persists browser_workflow_draft via writeDraft() and returns { ok: true, draftId, stepCount, saved: true }
    const stopped = await recorder.ingestSidePanelRecordingEvent({
      method: 'DSH.recordingStopped',
      params: {
        recordingId: recId,
        targetId: 'target-sp-1',
        reason: 'popup_stop_record'
      }
    });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.saved, true);
    assert.ok(typeof stopped.draftId === 'string' && stopped.draftId.startsWith('draft-'));
    assert.equal(stopped.stepCount, 5);
    assert.equal(stopped.notification?.method, 'DSH.recordingDraftSaved');
    assert.equal(stopped.notification?.params?.draftId, stopped.draftId);
    assert.equal(stopped.notification?.params?.stepCount, 5);
    assert.equal(recorder.activeSession(), null);

    // Verify persisted draft on disk!
    const persisted = await getDraft(stopped.draftId, spEnv);
    assert.equal(persisted.kind, 'browser_workflow_draft');
    assert.equal(persisted.source, 'recorded');
    assert.equal(persisted.expectedOrigin, 'https://portal.example.test');
    assert.equal(persisted.hasManualBarriers, true);
    assert.equal(persisted.steps.length, 5);
    assert.equal(persisted.steps[0].type, 'set_value');
    assert.equal(persisted.steps[0].inputKey, 'field_1');
    assert.equal(persisted.steps[1].type, 'manual_barrier');
    assert.equal(persisted.steps[1].reason, 'SENSITIVE_INPUT');
    assert.equal(persisted.steps[2].type, 'keypress');
    assert.equal(persisted.steps[2].key, 'Enter');
    assert.equal(persisted.steps[3].type, 'wait_for');
    assert.equal(persisted.steps[3].urlPrefix, 'https://portal.example.test/results');
    assert.equal(persisted.steps[4].type, 'click');

    // Strictly ZERO plaintext values, ZERO single-char keypresses, ZERO secret URL leaks!
    const serialized = JSON.stringify(persisted);
    for (const forbidden of [
      'SECRET_USER_SEARCH_QUERY_123',
      'SECRET_RAW_VAL_456',
      'MY_SUPER_SECRET_PASSWORD_789',
      'SECRET_SESS_XYZ',
      'private_frag',
      'LEAKED_TITLE_TOK',
      'input[name="password"]'
    ]) {
      assert.equal(serialized.includes(forbidden), false, `Draft MUST NOT contain "${forbidden}"`);
    }
    assert.doesNotMatch(serialized, /"value"\s*:/, 'Draft MUST contain zero value keys');
    assert.equal(
      persisted.steps.filter((s) => s.type === 'keypress').every((s) => s.key === 'Enter'),
      true,
      'Draft MUST contain zero single-char keypresses'
    );

    // 4b. Same-origin auto-stop boundary on cross-origin navigation
    const xRecId = 'rec-ui-xorigin-0001';
    const xStart = await recorder.ingestSidePanelRecordingEvent({
      method: 'DSH.recordingStarted',
      params: { recordingId: xRecId, targetId: 'target-sp-2', origin: 'https://portal.example.test', source: 'sidepanel' }
    });
    assert.equal(xStart.ok, true);
    await recorder.ingestSidePanelRecordingEvent({
      method: 'DSH.recordingEvent',
      params: {
        recordingId: xRecId,
        event: { kind: 'click', tag: 'a', selector: '[data-testid="external-link"]', textHint: 'Partner' }
      }
    });
    const xAutoStop = await recorder.ingestSidePanelRecordingEvent({
      method: 'DSH.recordingNavigated',
      params: {
        recordingId: xRecId,
        origin: 'https://other-site.example.net',
        url: 'https://other-site.example.net/oauth?token=CROSS_ORIGIN_SECRET'
      }
    });
    assert.equal(xAutoStop.ok, true);
    assert.equal(xAutoStop.autoStopped, true);
    assert.equal(xAutoStop.reason, 'cross_origin');
    assert.equal(xAutoStop.saved, true);
    assert.equal(xAutoStop.stepCount, 1);

    const xDraft = await getDraft(xAutoStop.draftId, spEnv);
    assert.equal(xDraft.steps.length, 1);
    assert.equal(JSON.stringify(xDraft).includes('other-site.example.net'), false, 'Cross-origin URL must NEVER leak into draft');
    assert.equal(JSON.stringify(xDraft).includes('CROSS_ORIGIN_SECRET'), false);

    // Late stop after cross-origin auto-stop is idempotently ignored (no duplicate draft)
    const lateStop = await recorder.ingestSidePanelRecordingEvent({
      method: 'DSH.recordingStopped',
      params: { recordingId: xRecId, reason: 'cross_origin' }
    });
    assert.equal(lateStop.ignored, true);
    assert.equal(lateStop.saved, false);

    // 4c. Empty 0-step side-panel recording does NOT persist an empty draft
    const emptyRecId = 'rec-ui-empty-0001';
    await recorder.ingestSidePanelRecordingEvent({
      method: 'DSH.recordingStarted',
      params: { recordingId: emptyRecId, origin: 'https://portal.example.test', source: 'sidepanel' }
    });
    const emptyStop = await recorder.ingestSidePanelRecordingEvent({
      method: 'DSH.recordingStopped',
      params: { recordingId: emptyRecId, reason: 'popup_stop_record' }
    });
    assert.equal(emptyStop.ok, true);
    assert.equal(emptyStop.saved, false);
    assert.equal(emptyStop.stepCount, 0);
    assert.equal(emptyStop.draftId, null);

    // Verify exact draft count on disk (2 saved drafts: full lifecycle + cross-origin auto-stop)
    const listed = await listDrafts(spEnv);
    assert.equal(listed.drafts.length, 2);

    // 4d. Standalone exported ingestSidePanelRecordingEvent + browser.mjs flattened { type, source: 'extension', browserId } envelope
    const soloEnv = { ...process.env, WCU_TEST_CASE_DIR: path.join(tmpRoot, 'sp-solo-cases') };
    const soloId = 'rec-ui-solo-0001';
    const soloStart = await ingestSidePanelRecordingEvent(
      { type: 'DSH.recordingStarted', recordingId: soloId, targetId: 't-ext-9', origin: 'https://solo.example.test', browserId: 'ext-browser-1', source: 'extension' },
      { env: soloEnv }
    );
    assert.equal(soloStart.ok, true);
    await ingestSidePanelRecordingEvent(
      { type: 'DSH.recordingEvent', recordingId: soloId, targetId: 't-ext-9', browserId: 'ext-browser-1', source: 'extension', event: { kind: 'click', selector: '#solo-btn', textHint: 'Run', tag: 'button' } },
      { env: soloEnv }
    );
    const soloStop = await ingestSidePanelRecordingEvent(
      { type: 'DSH.recordingStopped', recordingId: soloId, targetId: 't-ext-9', browserId: 'ext-browser-1', source: 'extension', reason: 'popup_stop_record' },
      { env: soloEnv }
    );
    assert.equal(soloStop.ok, true);
    assert.equal(soloStop.saved, true);
    assert.equal(soloStop.stepCount, 1);
    assert.equal(soloStop.browserId, 'ext-browser-1');
    const soloPersisted = await getDraft(soloStop.draftId, soloEnv);
    assert.equal(soloPersisted.kind, 'browser_workflow_draft');

    // 4e. [R2 P1-5] Side-panel recording starting on about:blank or omitted origin MUST pin first
    //     valid HTTP(S) event origin and auto-stop on cross-origin or non-HTTP(S) (e.g. file://) events!
    {
      const blankEnv = { ...process.env, WCU_TEST_CASE_DIR: path.join(tmpRoot, 'sp-blank-origin-cases') };
      const blankRecorder = new WorkflowRecorder({ env: blankEnv });

      // 4e-1: Start on about:blank -> pin first HTTP(S) event origin -> auto-stop on mismatched HTTP(S) event
      const recBlank = 'rec-ui-blank-0001';
      const blankStart = await blankRecorder.ingestSidePanelRecordingEvent({
        method: 'DSH.recordingStarted',
        params: { recordingId: recBlank, targetId: 't-blank-1', url: 'about:blank', source: 'sidepanel' }
      });
      assert.equal(blankStart.ok, true);
      assert.equal(blankStart.origin, undefined);

      const firstEv = await blankRecorder.ingestSidePanelRecordingEvent({
        method: 'DSH.recordingEvent',
        params: {
          recordingId: recBlank,
          origin: 'https://first.example.test',
          event: { kind: 'click', tag: 'button', selector: '[data-testid="start-btn"]', textHint: 'Start' }
        }
      });
      assert.equal(firstEv.ok, true);
      assert.equal(firstEv.saved, false);
      assert.equal(firstEv.stepCount, 1);
      assert.equal(blankRecorder.activeSession()?.expectedOrigin, 'https://first.example.test', 'First HTTP(S) event must pin expectedOrigin');

      const sameOrigEv = await blankRecorder.ingestSidePanelRecordingEvent({
        method: 'DSH.recordingEvent',
        params: {
          recordingId: recBlank,
          event: { kind: 'click', tag: 'button', selector: '[data-testid="next-btn"]', textHint: 'Next', url: 'https://first.example.test/step2' }
        }
      });
      assert.equal(sameOrigEv.ok, true);
      assert.equal(sameOrigEv.saved, false);
      assert.equal(sameOrigEv.stepCount, 2);

      const crossEv = await blankRecorder.ingestSidePanelRecordingEvent({
        method: 'DSH.recordingEvent',
        params: {
          recordingId: recBlank,
          origin: 'https://evil-cross.example.net',
          event: { kind: 'click', tag: 'button', selector: '#steal', textHint: 'Evil' }
        }
      });
      assert.equal(crossEv.ok, true);
      assert.equal(crossEv.reason, 'cross_origin');
      assert.equal(crossEv.autoStopped, true);
      assert.equal(crossEv.saved, true);
      assert.equal(crossEv.stepCount, 2);
      assert.equal(crossEv.origin, 'https://first.example.test');
      assert.equal(blankRecorder.activeSession(), null);
      const blankDraft = await getDraft(crossEv.draftId, blankEnv);
      assert.equal(blankDraft.expectedOrigin, 'https://first.example.test');
      assert.equal(blankDraft.steps.length, 2);
      assert.equal(JSON.stringify(blankDraft).includes('evil-cross.example.net'), false);

      // 4e-2: Start with omitted origin & url -> first event on file:// immediately auto-stops with 0 steps
      const recFile = 'rec-ui-omitted-file-0001';
      const omitStart = await blankRecorder.ingestSidePanelRecordingEvent({
        method: 'DSH.recordingStarted',
        params: { recordingId: recFile, targetId: 't-blank-2', source: 'sidepanel' }
      });
      assert.equal(omitStart.ok, true);
      assert.equal(omitStart.origin, undefined);

      const fileEv = await blankRecorder.ingestSidePanelRecordingEvent({
        method: 'DSH.recordingEvent',
        params: {
          recordingId: recFile,
          event: { kind: 'click', tag: 'a', selector: '#local-secret', url: 'file:///C:/Users/alice/secret.html' }
        }
      });
      assert.equal(fileEv.ok, true);
      assert.equal(fileEv.reason, 'cross_origin');
      assert.equal(fileEv.autoStopped, true);
      assert.equal(fileEv.saved, false);
      assert.equal(fileEv.stepCount, 0);
      assert.equal(fileEv.draftId, null);
      assert.equal(blankRecorder.activeSession(), null);

      // 4e-3: Start on about:blank -> invalid / non-HTTP(S) origin string (chrome:// / malformed) immediately auto-stops
      for (const [idx, badOrigin] of ['chrome://settings', 'javascript:alert(1)', 'not-a-valid-url'].entries()) {
        const recBad = `rec-ui-bad-orig-${idx}`;
        const badStart = await blankRecorder.ingestSidePanelRecordingEvent({
          method: 'DSH.recordingStarted',
          params: { recordingId: recBad, url: 'about:blank', source: 'sidepanel' }
        });
        assert.equal(badStart.ok, true);
        const badEv = await blankRecorder.ingestSidePanelRecordingEvent({
          method: 'DSH.recordingEvent',
          params: {
            recordingId: recBad,
            origin: badOrigin,
            event: { kind: 'click', tag: 'button', selector: '#x' }
          }
        });
        assert.equal(badEv.ok, true, `badOrigin=${badOrigin}`);
        assert.equal(badEv.reason, 'cross_origin', `badOrigin=${badOrigin} must trigger cross_origin`);
        assert.equal(badEv.autoStopped, true, `badOrigin=${badOrigin} must autoStop`);
        assert.equal(badEv.saved, false);
        assert.equal(badEv.stepCount, 0);
        assert.equal(blankRecorder.activeSession(), null);
      }

      // 4e-4: Start with omitted origin -> pin via rawDomEvent.origin -> subsequent file:// event auto-stops keeping only step 1
      const recPinThenFile = 'rec-ui-pin-file-0001';
      await blankRecorder.ingestSidePanelRecordingEvent({
        method: 'DSH.recordingStarted',
        params: { recordingId: recPinThenFile, source: 'sidepanel' }
      });
      const pinnedEv = await blankRecorder.ingestSidePanelRecordingEvent({
        method: 'DSH.recordingEvent',
        params: {
          recordingId: recPinThenFile,
          event: { kind: 'click', tag: 'button', selector: '#ok-btn', origin: 'https://pinned.example.test' }
        }
      });
      assert.equal(pinnedEv.ok, true);
      assert.equal(pinnedEv.stepCount, 1);
      assert.equal(blankRecorder.activeSession()?.expectedOrigin, 'https://pinned.example.test');

      const laterFileEv = await blankRecorder.ingestSidePanelRecordingEvent({
        method: 'DSH.recordingEvent',
        params: {
          recordingId: recPinThenFile,
          event: { kind: 'click', tag: 'button', selector: '#leak-btn', url: 'file:///C:/Windows/win.ini' }
        }
      });
      assert.equal(laterFileEv.ok, true);
      assert.equal(laterFileEv.reason, 'cross_origin');
      assert.equal(laterFileEv.autoStopped, true);
      assert.equal(laterFileEv.saved, true);
      assert.equal(laterFileEv.stepCount, 1);
      assert.equal(laterFileEv.origin, 'https://pinned.example.test');
      const pinnedDraft = await getDraft(laterFileEv.draftId, blankEnv);
      assert.equal(pinnedDraft.steps.length, 1);
      assert.equal(JSON.stringify(pinnedDraft).includes('win.ini'), false);
    }
  }

  console.log(
    JSON.stringify({
      passed: true,
      suite: 'v7-iter5-w10-workflows',
      p1_6_repinReanchorAndBatch: true,
      r2_p1_4_repinRollbackOnSidecarFailure: true,
      p2_8_enZhLocalization: true,
      r2_5_weixinCanonicalAppKey: true,
      p0_2_sidePanelRecordingDraftSave: true,
      r2_p1_5_aboutBlankSameOriginGuard: true
    })
  );
} finally {
  await rm(tmpRoot, { recursive: true, force: true });
}
