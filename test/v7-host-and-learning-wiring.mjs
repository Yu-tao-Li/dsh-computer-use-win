// Wave 2.3 integration tests: workflow recording (IME + Shadow DOM + 5D bundle),
// tiered read-only self-healing + SHA-256 invariance vs write-step handoff lock,
// hardened single-use refs, self-learning recall v3 + per-app attribution isolation,
// permanent /wincu ops commands without toggle projection pollution,
// tools/execute 90s timeout detachment without write replay, and preventSleepDuringTasks.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import {
  RECORDER_PAGE_SCRIPT,
  WorkflowRecorder,
  buildRecorderScript,
  computeWorkflowDigest,
  createDraftObject,
  writeDraft
} from '../mcp/workflow-recorder.mjs';
import {
  executeBrowserWorkflow,
  getCase,
  saveDraftAsWorkflow
} from '../mcp/test-cases.mjs';
import {
  consumeValuesRef,
  createValuesRef,
  sweepExpiredRefsSync
} from '../mcp/workflow-refs.mjs';
import { readDriftLogs } from '../mcp/workflow-healing.mjs';
import {
  LEARNED_INDEX_VERSION,
  MAX_INDEX_KEYWORDS,
  applyLearnedRecallPreStep,
  createSessionRecallTracker,
  extractIndexKeywords,
  formatRecallContext,
  matchLearnedCandidates,
  syncLearnedIndex,
  verifyCandidatesAgainstSources
} from '../mcp/learned-index.mjs';
import * as learning from '../mcp/experience.mjs';
import { createExperienceHandler, installLearner, resolvePerAppOutcome } from '../mcp/experience-learner.mjs';
import {
  HANDOFF_HELPER_KEYS,
  HELPER_KEYS,
  OVERLAY_STRINGS,
  handoffStrings
} from '../mcp/overlay-strings.mjs';
import { DEFAULT_SETTINGS, SETTINGS_SCHEMA, createSettingsFields } from '../mcp/settings-schema.mjs';
import { normalizeSettings, repairStaleSettings, shouldPreventSleep } from '../mcp/settings.mjs';
import { installActivity } from '../mcp/activity.mjs';
import { TakeoverControl } from '../mcp/takeover.mjs';
import {
  WINCU_OPS_SUBCOMMANDS,
  createSessionToolsProjectionUnit,
  foldWincuSessionEvents,
  formatWincuCommandBlock,
  parseWincuCommandArgs,
  parseWincuOpsSubcommand
} from '../mcp/session-tools.mjs';
import { createHandoffStore } from '../mcp/handoff-store.mjs';
import {
  bridgeConfig,
  createHandoffExecuteMiddleware
} from '../mcp/dsh-plugin.mjs';

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-v7-wiring-'));
const casesDir = path.join(root, 'test-cases');
const expDir = path.join(root, 'experience');
const indexFile = path.join(root, 'learned-index.json');
const controlDir = path.join(root, 'control');
const builtinRecipesDir = path.join(root, 'builtin-recipes');
await cp(new URL('../recipes/builtin', import.meta.url), builtinRecipesDir, {
  recursive: true,
  filter: (src) => !/^FILE_(LOG|INDEX|HISTORY)\./.test(path.basename(String(src))) && !String(src).endsWith('.file-log.lock')
});
const testEnv = {
  ...process.env,
  WCU_TEST_CASE_DIR: casesDir,
  WCU_EXPERIENCE_DIR: expDir,
  WCU_LEARNED_INDEX_FILE: indexFile,
  builtinDir: builtinRecipesDir,
  dataDir: path.join(root, 'recipes-data')
};

const prevEnv = {
  WCU_TEST_CASE_DIR: process.env.WCU_TEST_CASE_DIR,
  WCU_EXPERIENCE_DIR: process.env.WCU_EXPERIENCE_DIR,
  WCU_LEARNED_INDEX_FILE: process.env.WCU_LEARNED_INDEX_FILE
};
process.env.WCU_TEST_CASE_DIR = casesDir;
process.env.WCU_EXPERIENCE_DIR = expDir;
process.env.WCU_LEARNED_INDEX_FILE = indexFile;

const results = {};

try {
  // =========================================================================
  // 1. Workflow Recording: zero-.value contract, Chinese IME 40ms Enter filter,
  //    Shadow DOM composedPath() + pierce/, 5D SelectorBundle, compression & PII
  // =========================================================================
  {
    assert.doesNotMatch(RECORDER_PAGE_SCRIPT, /\.value\b/, 'Recorder script must never access .value');
    assert.doesNotMatch(RECORDER_PAGE_SCRIPT, /\.innerHTML\b/, 'Recorder script must never access .innerHTML');
    assert.doesNotMatch(RECORDER_PAGE_SCRIPT, /\.outerHTML\b/, 'Recorder script must never access .outerHTML');

    // Execute buildRecorderScript in an isolated VM mock DOM to verify IME + Shadow DOM live logic.
    const listeners = new Map();
    const emitted = [];
    let fakeNow = 10_000;

    const makeEl = ({ tagName = 'DIV', id = '', attrs = {}, textContent = '', parentElement = null, rootNode = null, inForm = false } = {}) => {
      const el = {
        nodeType: 1,
        tagName: tagName.toUpperCase(),
        id,
        classList: [],
        className: '',
        parentElement,
        children: [],
        innerText: textContent,
        textContent,
        isContentEditable: false,
        getAttribute: (k) => (Object.hasOwn(attrs, k) ? attrs[k] : null),
        getRootNode: () => rootNode || mockDocument,
        closest: (sel) => {
          if (sel === 'form') return inForm ? { nodeType: 1, tagName: 'FORM' } : null;
          if (sel.includes('button') && el.tagName === 'BUTTON') return el;
          return null;
        }
      };
      return el;
    };

    const mockDocument = {
      querySelectorAll: (sel) => {
        if (sel === '#shadow-host' || sel === '[data-testid="ime-input"]') return [{}];
        return [];
      },
      querySelector: () => null,
      addEventListener: (type, fn) => {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener: (type, fn) => {
        const list = listeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      }
    };

    const shadowHost = makeEl({ tagName: 'DIV', id: 'shadow-host', rootNode: mockDocument });
    const shadowRoot = {
      host: shadowHost,
      querySelectorAll: (sel) => (sel === '[data-testid="shadow-btn"]' ? [{}] : []),
      querySelector: () => null
    };
    const shadowBtn = makeEl({
      tagName: 'BUTTON',
      attrs: { 'data-testid': 'shadow-btn', type: 'button' },
      textContent: 'Open Detail',
      rootNode: shadowRoot
    });
    const imeInput = makeEl({
      tagName: 'INPUT',
      attrs: { 'data-testid': 'ime-input', type: 'text' },
      rootNode: mockDocument,
      inForm: true
    });

    const sandbox = {
      document: mockDocument,
      Date: { now: () => fakeNow },
      CSS: { escape: (s) => String(s) },
      __wcuRecordEvent: (json) => emitted.push(JSON.parse(json))
    };
    sandbox.globalThis = sandbox;
    sandbox.window = sandbox;
    sandbox.window.top = sandbox;
    vm.runInNewContext(buildRecorderScript('tok-ime-shadow'), sandbox);

    const dispatch = (type, evt) => {
      for (const fn of listeners.get(type) ?? []) fn(evt);
    };

    // Chinese IME sequence: compositionstart -> isComposing/229/Process keydowns -> compositionend -> Enter at +20ms (MUST suppress)
    dispatch('compositionstart', { isTrusted: true });
    dispatch('keydown', { isTrusted: true, isComposing: true, key: 'Enter', target: imeInput });
    dispatch('keydown', { isTrusted: true, keyCode: 229, key: 'Enter', target: imeInput });
    dispatch('keydown', { isTrusted: true, key: 'Process', target: imeInput });
    dispatch('input', { isTrusted: true, type: 'input', isComposing: true, target: imeInput });
    dispatch('compositionend', { isTrusted: true });
    fakeNow += 20; // within 40ms IME trailing Enter window
    dispatch('keydown', { isTrusted: true, isComposing: false, keyCode: 13, key: 'Enter', target: imeInput });
    assert.equal(emitted.length, 0, 'IME composing events and Enter within 40ms of compositionend must be suppressed');

    // Genuine Enter at +100ms after compositionend MUST be emitted:
    fakeNow += 80;
    dispatch('keydown', { isTrusted: true, isComposing: false, keyCode: 13, key: 'Enter', target: imeInput });
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].kind, 'keypress');
    assert.equal(emitted[0].key, 'Enter');

    // Open Shadow DOM click using e.composedPath():
    dispatch('click', {
      isTrusted: true,
      target: shadowHost,
      composedPath: () => [shadowBtn, shadowRoot, shadowHost, mockDocument]
    });
    assert.equal(emitted.length, 2);
    assert.equal(emitted[1].kind, 'click');
    assert.equal(emitted[1].inShadowDom, true);
    assert.equal(emitted[1].shadowDepth, 1);
    assert.equal(emitted[1].selector, 'pierce/#shadow-host >>> [data-testid="shadow-btn"]');
    assert.ok(emitted[1].selectorCandidates.some((c) => c.strategy === 'pierce' && !Object.hasOwn(c, 'value')));

    // WorkflowRecorder compression + SelectorBundle + Tier A/B PII integration:
    const recorder = new WorkflowRecorder({ env: testEnv });
    const session = {
      steps: [],
      usedKeys: new Set(),
      lastSetValueBySelector: new Map(),
      lastNavigatedUrl: 'https://portal.example.test/profile',
      lastNavigatedQueryOrHashRedacted: false,
      lastClickAt: 0,
      lastCompositionEndAt: 0
    };
    const baseTs = 20_000;
    // Click on #email followed immediately by set_value on #email -> Rule 1 compresses redundant focus click!
    recorder.recordDomEvent(session, {
      kind: 'click',
      selector: '#email',
      tag: 'input',
      selectorCandidates: [
        { strategy: 'id', expr: '#email', unique: true },
        { strategy: 'css', expr: 'input[name="user_email"]', unique: true }
      ],
      timestamp: baseTs
    });
    recorder.recordDomEvent(session, {
      kind: 'set_value',
      selector: '#email',
      tag: 'input',
      inputType: 'email',
      name: 'user_email',
      selectorCandidates: [
        { strategy: 'id', expr: '#email', unique: true },
        { strategy: 'css', expr: 'input[name="user_email"]', unique: true }
      ],
      timestamp: baseTs + 100
    });
    // Consecutive set_value on same #email -> coalesced:
    recorder.recordDomEvent(session, {
      kind: 'set_value',
      selector: '#email',
      tag: 'input',
      inputType: 'email',
      name: 'user_email',
      timestamp: baseTs + 250
    });
    // Tier A sensitive field -> structural-only bundle, sensitive: true:
    recorder.recordDomEvent(session, {
      kind: 'set_value',
      selector: '#otp',
      tag: 'input',
      inputType: 'text',
      autocomplete: 'one-time-code',
      ariaLabel: 'Verification code',
      selectorCandidates: [
        { strategy: 'aria', expr: 'aria/Verification code', unique: true },
        { strategy: 'id', expr: '#otp', unique: true }
      ],
      timestamp: baseTs + 500
    });
    // IME trailing Enter within 40ms -> ignored by recorder too:
    recorder.recordDomEvent(session, { kind: 'compositionend', timestamp: baseTs + 600 });
    recorder.recordDomEvent(session, { kind: 'keypress', key: 'Enter', timestamp: baseTs + 625 });
    // Shadow DOM click:
    recorder.recordDomEvent(session, { ...emitted[1], timestamp: baseTs + 900 });

    // Run stop-equivalent compression path via WorkflowRecorder:
    const cdpHandlers = new Set();
    const rec2 = new WorkflowRecorder({ env: testEnv });
    const mockTab = {
      key: 't-rec-1',
      targetId: 'target-1',
      sessionId: 'sess-1',
      mainFrameId: 'frame-1',
      url: 'https://portal.example.test/profile',
      browser: {
        source: 'agent',
        headless: false,
        cdp: {
          send: async (m) => {
            if (m === 'Page.createIsolatedWorld') return { executionContextId: 42 };
            if (m === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'id-1' };
            if (m === 'Runtime.evaluate') return { result: { value: { href: 'https://portal.example.test/profile', title: 'Profile' } } };
            return {};
          }
        }
      }
    };
    await rec2.start({
      lane: {
        findTab: async () => mockTab,
        send: async (t, m, p) => t.browser.cdp.send(m, p),
        onCdpEvent: (_t, fn) => { cdpHandlers.add(fn); return () => cdpHandlers.delete(fn); }
      },
      browserTab: 't-rec-1',
      name: 'Shadow & IME Demo'
    });
    rec2.active.steps = session.steps;
    const { draft } = await rec2.stop({ browserTab: 't-rec-1' });
    // Redundant click before #email set_value was compressed out -> 3 steps: email set_value, otp set_value, shadow click!
    assert.equal(draft.steps.length, 3, 'Redundant focus click + duplicate set_value + IME trailing Enter must be compressed');
    assert.equal(draft.steps[0].type, 'set_value');
    assert.equal(draft.steps[0].piiMask, 'email', 'Tier B email input must carry piiMask=email');
    assert.ok(draft.steps[0].selectorBundle?.entries?.length >= 2, 'Step must carry 5D SelectorBundle');
    assert.equal(draft.steps[1].sensitive, true, 'Tier A OTP input must be sensitive');
    assert.equal(
      draft.steps[1].selectorBundle.entries.some((e) => e.strategy === 'aria'),
      false,
      'Tier A structuralOnly bundle must drop aria/text label selectors'
    );
    assert.equal(draft.steps[2].selectorBundle.inShadowDom, true);
    results.recordingImeShadowPii = true;
  }

  // =========================================================================
  // 2. Tiered Self-Healing Replay (readonly_nav -> drift sidecar & SHA-256 unchanged;
  //    write_or_risky -> ZERO locate calls & WORKFLOW_HANDOFF_REQUIRED),
  //    queryParams + targetTextParam + Codex <select> option_ambiguous + hardened refs
  // =========================================================================
  {
    const healDraft = createDraftObject({
      draftId: 'draft-heal-001',
      expectedOrigin: 'https://docs.example.test',
      expectedRoute: 'https://docs.example.test/list',
      steps: [
        {
          type: 'navigate',
          urlTemplate: 'https://docs.example.test/list',
          origin: 'https://docs.example.test',
          queryParams: [
            { name: 'tab', paramKey: 'tab_name', required: true, enum: ['open', 'closed'] }
          ]
        },
        {
          type: 'click',
          selector: '#old-next-tab-btn',
          textHint: 'Next Page',
          actionIntent: 'readonly_nav',
          risky: false
        }
      ]
    });
    await writeDraft(healDraft, testEnv);
    const saved = await saveDraftAsWorkflow(
      { draftId: healDraft.draftId, name: 'ReadOnly Heal Workflow' },
      testEnv
    );
    // Keep step 2 explicitly readonly_nav (risky: false) to simulate a read-only navigation tab/link step:
    const rawSavedBefore = await readFile(saved.file, 'utf8');
    // Re-sign a pure readonly_nav workflow file directly and compute its exact SHA-256 on disk:
    const readonlyDef = await getCase('ReadOnly Heal Workflow', testEnv);
    readonlyDef.steps[1].risky = false;
    delete readonlyDef.steps[1].riskReason;
    readonlyDef.risky = false;
    readonlyDef.hasRiskySteps = false;
    readonlyDef.digest = computeWorkflowDigest(readonlyDef);
    const { saveCase } = await import('../mcp/test-cases.mjs');
    await saveCase(readonlyDef, true, testEnv);

    const fileBytesBefore = await readFile(saved.file);
    const fileShaBefore = createHash('sha256').update(fileBytesBefore).digest('hex');
    const loadedDef = await getCase('ReadOnly Heal Workflow', testEnv);
    assert.equal(loadedDef.digest, readonlyDef.digest);

    let currentUrl = 'https://docs.example.test/list';
    let locateCalls = 0;
    let clickedEl = '';
    const safeDomTab = {
      key: 't-heal',
      url: 'https://docs.example.test/list?tab=open',
      browser: {
        source: 'agent',
        cdp: {
          send: async (m) => {
            if (m === 'DOM.resolveNode') return { object: { objectId: 'obj-99' } };
            if (m === 'Runtime.callFunctionOn') {
              return { result: { value: { tag: 'a', type: '', role: 'link', name: '', id: 'next-v2', ariaLabel: 'Next Page', text: 'Next Page', inForm: false } } };
            }
            return {};
          }
        }
      }
    };

    const healRes = await executeBrowserWorkflow(
      { operation: 'run', name: 'ReadOnly Heal Workflow' },
      loadedDef,
      {
        lane: {
          idFor: (t, id) => `${t.key}:${id}`,
          getBackendNodeForSelector: async () => ({ count: 0 }),
          send: (t, m, p) => t.browser.cdp.send(m, p)
        },
        tab: safeDomTab,
        state: async () => ({ url: currentUrl, closed: false, dialog: false }),
        call: async (act, inp) => {
          if (act === 'set_value' && inp.elementId.endsWith(':address')) currentUrl = inp.value;
          if (act === 'click') clickedEl = inp.elementId;
          return { ok: true };
        },
        allowed: () => true,
        deadline: Date.now() + 10_000,
        check: () => {},
        env: testEnv,
        resolvedValues: { tab_name: 'open' },
        locateFn: async () => {
          locateCalls++;
          return {
            ok: true,
            matches: [{ backendNodeId: 777, origin: 'https://docs.example.test', role: 'link', name: 'Next Page' }]
          };
        }
      }
    );
    assert.equal(healRes.ok, true, `Read-only step should self-heal cleanly: ${JSON.stringify(healRes)}`);
    assert.equal(currentUrl, 'https://docs.example.test/list?tab=open', 'Safe queryParams must be assembled');
    assert.equal(locateCalls, 1);
    assert.equal(clickedEl, 't-heal:777');
    assert.deepEqual(healRes.healedSteps, [2]);

    // Verify sidecar drift-logs.json recorded drift AND signed case-*.md SHA-256 is byte-for-byte unchanged!
    const driftEntries = await readDriftLogs(casesDir, 'ReadOnly Heal Workflow');
    assert.equal(driftEntries.length, 1, 'Drift sidecar must record the healed step');
    assert.equal(driftEntries[0].workflowDigest, readonlyDef.digest);
    const fileBytesAfter = await readFile(saved.file);
    const fileShaAfter = createHash('sha256').update(fileBytesAfter).digest('hex');
    assert.equal(fileShaAfter, fileShaBefore, 'Self-healing must NEVER modify signed case-*.md SHA-256');
    assert.ok(rawSavedBefore.length > 0);

    // Write / Submit step MUST NEVER invoke locateFn and MUST return WORKFLOW_HANDOFF_REQUIRED:
    const writeDraftObj = createDraftObject({
      draftId: 'draft-write-002',
      expectedOrigin: 'https://docs.example.test',
      expectedRoute: 'https://docs.example.test/form',
      steps: [
        { type: 'set_value', selector: '#missing-input', inputKey: 'field_1', inputType: 'text', sensitive: false, required: true },
        { type: 'click', selector: '#missing-submit', textHint: 'Submit Order', risky: true, riskReason: 'submit_button' }
      ]
    });
    await writeDraft(writeDraftObj, testEnv);
    await saveDraftAsWorkflow({ draftId: writeDraftObj.draftId, name: 'Write No Heal Workflow' }, testEnv);
    const writeDef = await getCase('Write No Heal Workflow', testEnv);
    let writeLocateCalls = 0;
    const writeRes = await executeBrowserWorkflow(
      { operation: 'run', name: 'Write No Heal Workflow' },
      writeDef,
      {
        lane: {
          idFor: (t, id) => `${t.key}:${id}`,
          getBackendNodeForSelector: async () => ({ count: 0 })
        },
        tab: safeDomTab,
        state: async () => ({ url: 'https://docs.example.test/form', closed: false, dialog: false }),
        call: async () => ({ ok: true }),
        allowed: () => true,
        deadline: Date.now() + 10_000,
        check: () => {},
        env: testEnv,
        resolvedValues: { field_1: 'hello' },
        approvalGrants: {
          workflowDigests: new Map([['Write No Heal Workflow', writeDef.digest]]),
          workflowSteps: new Map([['Write No Heal Workflow', new Set([1])]])
        },
        locateFn: async () => {
          writeLocateCalls++;
          return { ok: true, matches: [{ backendNodeId: 888, origin: 'https://docs.example.test', role: 'textbox', name: 'Input' }] };
        }
      }
    );
    assert.equal(writeRes.ok, false);
    assert.equal(writeRes.reason, 'WORKFLOW_HANDOFF_REQUIRED');
    assert.equal(writeRes.detail, 'write_step_heal_forbidden');
    assert.equal(writeLocateCalls, 0, 'Write step must NEVER call locateFn');
    assert.equal(Object.hasOwn(writeRes, 'selector'), false);

    // targetTextParam dynamic click without CSS interpolation:
    const dynClickDef = {
      version: 2,
      kind: 'browser_workflow',
      name: 'Dynamic Row Click',
      source: 'recorded',
      target: { kind: 'browser', origin: 'https://docs.example.test', route: 'https://docs.example.test/list' },
      parameters: [{ key: 'row_label', inputType: 'text_target', sensitive: false, required: true }],
      risky: true,
      hasRiskySteps: true,
      hasManualBarriers: false,
      steps: [{ type: 'click', targetTextParam: { paramKey: 'row_label', role: 'button' }, risky: true, riskReason: 'interactive_click' }]
    };
    dynClickDef.digest = computeWorkflowDigest(dynClickDef);
    let dynClicked = '';
    const dynRes = await executeBrowserWorkflow(
      { operation: 'run', name: 'Dynamic Row Click' },
      dynClickDef,
      {
        lane: { idFor: (t, id) => `${t.key}:${id}` },
        tab: safeDomTab,
        state: async () => ({ url: 'https://docs.example.test/list', closed: false, dialog: false }),
        call: async (act, inp) => { if (act === 'click') dynClicked = inp.elementId; return { ok: true }; },
        allowed: () => true,
        deadline: Date.now() + 10_000,
        check: () => {},
        env: testEnv,
        resolvedValues: { row_label: 'Approve Q4' },
        approvalGrants: {
          workflowDigests: new Map([['Dynamic Row Click', dynClickDef.digest]]),
          workflowSteps: new Map([['Dynamic Row Click', new Set([0])]])
        },
        locateFn: async () => ({
          ok: true,
          matches: [
            { backendNodeId: 501, role: 'button', name: 'Approve Q4' },
            { backendNodeId: 502, role: 'button', name: 'Approve Q3' }
          ]
        })
      }
    );
    assert.equal(dynRes.ok, true);
    assert.equal(dynClicked, 't-heal:501');

    // Preserve Codex ba3bd64 <select> option_ambiguous manual barrier:
    const selectDef = {
      version: 2,
      kind: 'browser_workflow',
      name: 'Select Ambiguous Test',
      source: 'recorded',
      target: { kind: 'browser', origin: 'https://docs.example.test', route: 'https://docs.example.test/form' },
      parameters: [{ key: 'field_1', inputType: 'select', sensitive: false, required: true }],
      risky: false,
      hasRiskySteps: false,
      hasManualBarriers: false,
      steps: [{ type: 'set_value', selector: '#city', inputKey: 'field_1', inputType: 'select', sensitive: false, required: true }]
    };
    selectDef.digest = computeWorkflowDigest(selectDef);
    const extTab = {
      key: 't-ext',
      targetId: 'ext-1',
      url: 'https://docs.example.test/form',
      browser: {
        source: 'extension',
        workflowReplay: true,
        key: 'b-ext',
        connectionId: 'conn-1',
        cdp: {
          send: async (m) => {
            if (m === 'DSH.workflowTabState') return { origin: 'https://docs.example.test', url: 'https://docs.example.test/form', documentVersion: 3 };
            if (m === 'DSH.workflowResolveSelector') return { status: 'found', backendNodeId: 40, documentVersion: 3 };
            if (m === 'DSH.workflowInspectInput') return { sensitive: false, documentVersion: 3 };
            if (m === 'DSH.workflowSetValue') return { ok: false, reason: 'option_ambiguous' };
            return {};
          }
        }
      }
    };
    const ambigRes = await executeBrowserWorkflow(
      { operation: 'run', name: 'Select Ambiguous Test' },
      selectDef,
      {
        lane: { send: (t, m, p) => t.browser.cdp.send(m, p) },
        tab: extTab,
        state: async () => ({ url: 'https://docs.example.test/form', closed: false, dialog: false }),
        call: async () => ({ ok: true }),
        allowed: () => true,
        deadline: Date.now() + 10_000,
        check: () => {},
        env: testEnv,
        resolvedValues: { field_1: 'Springfield' },
        approvalGrants: {
          workflowDigests: new Map([['Select Ambiguous Test', selectDef.digest]]),
          workflowSteps: new Map([['Select Ambiguous Test', new Set()]]),
          workflowRunEntries: [{
            personalReplay: true,
            browserSource: 'extension',
            name: 'Select Ambiguous Test',
            digest: selectDef.digest,
            allowedOrigin: 'https://docs.example.test',
            tabKey: 't-ext',
            browserKey: 'b-ext',
            connectionId: 'conn-1',
            tabGeneration: 'ext-1',
            tabOrigin: 'https://docs.example.test',
            documentVersion: 3
          }]
        }
      }
    );
    assert.equal(ambigRes.ok, false);
    assert.equal(ambigRes.reason, 'WORKFLOW_MANUAL_BARRIER');
    assert.equal(ambigRes.barrier, 'OPTION_AMBIGUOUS');

    // Hardened workflow-refs.mjs: concurrent single-use race + digest & taskId binding + expiry cleanup:
    const refCreated = await createValuesRef({
      name: 'Write No Heal Workflow',
      values: { field_1: 'secret-once' },
      taskId: 'task-alpha',
      sessionId: 'sess-alpha',
      env: testEnv
    });
    // Cross-task replay must fail (and consumes atomically? Wait: test concurrent valid calls first!):
    const refCross = await createValuesRef({
      name: 'Write No Heal Workflow',
      values: { field_1: 'bound-val' },
      taskId: 'task-A',
      env: testEnv
    });
    await assert.rejects(
      () => consumeValuesRef(refCross.valuesRef, { workflowName: 'Write No Heal Workflow', workflowDigest: writeDef.digest, taskId: 'task-B', env: testEnv }),
      /WORKFLOW_REF_INVALID/
    );
    const raceOutcomes = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        consumeValuesRef(refCreated.valuesRef, {
          workflowName: 'Write No Heal Workflow',
          workflowDigest: writeDef.digest,
          taskId: 'task-alpha',
          sessionId: 'sess-alpha',
          env: testEnv
        })
      )
    );
    const fulfilled = raceOutcomes.filter((r) => r.status === 'fulfilled');
    const rejected = raceOutcomes.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1, 'Exactly one concurrent consumeValuesRef must succeed');
    assert.equal(rejected.length, 4, 'All other concurrent consumes must fail');
    assert.equal(fulfilled[0].value.field_1, 'secret-once');

    const expRef = await createValuesRef({
      name: 'Write No Heal Workflow',
      values: { field_1: 'expiring' },
      ttlMs: 1000,
      now: 1000,
      env: testEnv
    });
    sweepExpiredRefsSync(testEnv, 5000);
    await assert.rejects(
      () => consumeValuesRef(expRef.valuesRef, { workflowName: 'Write No Heal Workflow', workflowDigest: writeDef.digest, env: testEnv, now: 5000 }),
      /WORKFLOW_REF_INVALID/
    );
    results.tieredHealingAndRefs = true;
  }

  // =========================================================================
  // 3. Self-Learning Recall v3 (24 kw 12+12 quota, PSL + bilingual synonyms,
  //    low-confidence soft anchor, recipes, session tracker) & Per-App Attribution
  // =========================================================================
  {
    assert.equal(LEARNED_INDEX_VERSION, 3);
    assert.equal(MAX_INDEX_KEYWORDS, 24);

    // 12 EN + 12 ZH independent quotas (English tokens must NOT crowd out Chinese bigrams):
    const mixedKw = extractIndexKeywords([
      'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo',
      '增值税发票核验差旅费报销审批单据归档复核流程提交确认'
    ]);
    assert.equal(mixedKw.length, 24);
    const enCount = mixedKw.filter((k) => /^[a-z0-9_-]+$/.test(k)).length;
    const zhCount = mixedKw.filter((k) => /[\p{Script=Han}]/u.test(k)).length;
    assert.equal(enCount, 12, 'English quota must be capped at 12 when Chinese bigrams fill the other 12');
    assert.equal(zhCount, 12, 'Chinese quota must preserve 12 dedicated slots');

    // Pure Chinese borrows unused EN slots up to 24:
    const pureZhKw = extractIndexKeywords(['增值税电子发票核验差旅费报销审批单据财务归档复核提交凭证导出明细汇总']);
    assert.ok(pureZhKw.length > 12 && pureZhKw.length <= 24, `Pure Chinese should borrow unused EN slots (got ${pureZhKw.length})`);

    // PSL registrable domain + Chinese synonyms (知网 -> kns.cnki.net) + soft-anchor business note:
    await learning.saveNote(
      { key: 'web:kns.cnki.net', label: 'kns.cnki.net', kind: 'site' },
      { text: '下载论文前先切换高级检索并勾选北大核心期刊。', kind: 'do', source: 'user' },
      testEnv
    );
    await learning.saveNote(
      { key: 'win:internal_erp_tool', label: 'InternalERP', kind: 'window' },
      { text: '提交差旅报销发票前必须先核验增值税税号并归档财务凭证。', kind: 'do', source: 'user' },
      testEnv
    );
    const idx = await syncLearnedIndex(testEnv);
    assert.equal(idx.version, 3);
    assert.ok(idx.entries.some((e) => e.kind === 'recipe'), 'Built-in site recipes must be indexed as kind=recipe');

    // Synonym + PSL domain match ("知网" matches web:kns.cnki.net via cnki.net registrable domain!):
    const cnkiHit = matchLearnedCandidates(idx, {
      queryText: '帮我在知网上检索一下最新论文',
      activeCapabilities: { computerUse: true, browser: true },
      learningMode: 'explicit'
    });
    assert.ok(cnkiHit.some((c) => c.appKeys.includes('web:kns.cnki.net') && c.confidence === 'high'), '知网 must match web:kns.cnki.net via PSL + synonym');

    // Soft-anchor low-confidence note recall (no mention of InternalERP, dense business keywords):
    const softHit = matchLearnedCandidates(idx, {
      queryText: '帮我核验增值税税号并提交差旅报销发票归档财务凭证',
      activeCapabilities: { computerUse: true, browser: true },
      learningMode: 'explicit'
    });
    const erpMatch = softHit.find((c) => c.appKeys.includes('win:internal_erp_tool'));
    assert.ok(erpMatch, 'Dense business keyword overlap should recall note without explicit app name');
    assert.equal(erpMatch.confidence, 'low');
    const verifiedSoft = await verifyCandidatesAgainstSources(softHit, {
      learningMode: 'explicit',
      activeCapabilities: { computerUse: true, browser: true },
      queryText: '帮我核验增值税税号并提交差旅报销发票归档财务凭证',
      env: testEnv
    });
    assert.ok(verifiedSoft.some((c) => c.appKeys.includes('win:internal_erp_tool') && c.confidence === 'low'));
    const formattedSoft = formatRecallContext(verifiedSoft);
    assert.match(formattedSoft, /<<<WCU_LEARNED_POINTERS_[A-F0-9]{12}/);
    assert.match(formattedSoft, /\[low-confidence\]/);

    // Generic / unrelated prompt MUST still yield zero recall:
    assert.deepEqual(
      matchLearnedCandidates(idx, {
        queryText: '按上次的老办法帮我做一下',
        activeCapabilities: { computerUse: true, browser: true },
        learningMode: 'explicit'
      }),
      []
    );
    assert.deepEqual(
      matchLearnedCandidates(idx, {
        queryText: '今天天气怎么样，讲个笑话吧',
        activeCapabilities: { computerUse: true, browser: true },
        learningMode: 'explicit'
      }),
      []
    );

    // Recipe recall on arXiv when browser ON, hidden when browser OFF:
    const arxivHit = matchLearnedCandidates(idx, {
      queryText: '帮我查一下 arxiv.org 上的这篇论文元数据',
      activeCapabilities: { computerUse: true, browser: true },
      learningMode: 'explicit'
    });
    assert.ok(arxivHit.some((c) => c.kind === 'recipe' && c.site.includes('arxiv')));
    const arxivBrowserOff = matchLearnedCandidates(idx, {
      queryText: '帮我查一下 arxiv.org 上的这篇论文元数据',
      activeCapabilities: { computerUse: true, browser: false },
      learningMode: 'explicit'
    });
    assert.equal(arxivBrowserOff.some((c) => c.kind === 'recipe'), false);

    // Session recall tracker: mid-conversation app switch + cooldownTurns: 4 + maxSessions LRU:
    const tracker = createSessionRecallTracker({ maxSessions: 2, cooldownTurns: 4 });
    const msg1 = [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '帮我在知网查论文' }] }];
    const dec1 = await applyLearnedRecallPreStep({
      messages: msg1,
      decision: { kind: 'enter', messages: msg1 },
      sessionState: { computerUse: true, browser: true },
      globalSettings: { learningMode: 'explicit' },
      recallTracker: tracker,
      sessionId: 'sess-track-1',
      turn: 1,
      env: testEnv
    });
    assert.equal(dec1.messages.length, 2, 'Turn 1 recalls cnki note');
    // Turn 2 (same query within cooldown 4): suppressed!
    const dec2Same = await applyLearnedRecallPreStep({
      messages: msg1,
      decision: { kind: 'enter', messages: msg1 },
      sessionState: { computerUse: true, browser: true },
      globalSettings: { learningMode: 'explicit' },
      recallTracker: tracker,
      sessionId: 'sess-track-1',
      turn: 2,
      env: testEnv
    });
    assert.equal(dec2Same.messages.length, 1, 'Same item must be suppressed within cooldownTurns=4');
    // Turn 2 mid-conversation switch to arxiv.org -> incremental recall fires!
    const dec2Switch = await applyLearnedRecallPreStep({
      messages: [],
      decision: { kind: 'enter', messages: [] },
      sessionState: { computerUse: true, browser: true },
      globalSettings: { learningMode: 'explicit' },
      recallTracker: tracker,
      sessionId: 'sess-track-1',
      turn: 2,
      activeAppHint: 'https://arxiv.org/abs/2401.00001',
      env: testEnv
    });
    assert.equal(dec2Switch.messages.length, 1, 'Mid-conversation app switch triggers incremental recall');
    assert.match(dec2Switch.messages[0].content[0].text, /arxiv/);
    // Turn 5 (1 + 4 = 5): cooldown expired -> cnki recalls again!
    const dec5 = await applyLearnedRecallPreStep({
      messages: msg1,
      decision: { kind: 'enter', messages: msg1 },
      sessionState: { computerUse: true, browser: true },
      globalSettings: { learningMode: 'explicit' },
      recallTracker: tracker,
      sessionId: 'sess-track-1',
      turn: 5,
      env: testEnv
    });
    assert.equal(dec5.messages.length, 2, 'Cooldown expires after 4 turns');
    // LRU eviction at maxSessions: 2:
    tracker.markRecalled('sess-track-2', [{ id: 'x' }], { turn: 1 });
    tracker.markRecalled('sess-track-3', [{ id: 'y' }], { turn: 1 });
    assert.equal(tracker.size(), 2);
    assert.equal(tracker.getState('sess-track-1'), null, 'Oldest session evicted at maxSessions=2');

    // Per-app credit/debit attribution isolation (App B fails 3x in turns where App A succeeded):
    assert.equal(
      resolvePerAppOutcome(
        'win:excel',
        [
          { kind: 'call', app: 'win:excel', ok: true },
          { kind: 'call', app: 'web:broken.test', ok: false }
        ],
        'failed'
      ),
      'done'
    );
    assert.equal(
      resolvePerAppOutcome(
        'web:broken.test',
        [
          { kind: 'call', app: 'win:excel', ok: true },
          { kind: 'call', app: 'web:broken.test', ok: false }
        ],
        'failed'
      ),
      'failed'
    );

    // End-to-end installLearner cross-app isolation over 3 turns:
    const noteA = (await learning.saveNote({ key: 'win:appgood', label: 'AppGood', kind: 'window' }, { text: '先按 Ctrl+S 再关闭窗口。', kind: 'do', source: 'user' })).note;
    const noteB = (await learning.saveNote({ key: 'web:appbad.test', label: 'appbad.test', kind: 'site' }, { text: '直接点击坏按钮。', kind: 'do', source: 'auto' })).note;
    const learnerHandlers = new Map();
    const learnerCtx = {
      on: (ev, fn) => { learnerHandlers.set(ev, fn); return () => {}; },
      effect: () => () => {},
      logger: { warn: () => {} }
    };
    let fakeClock = 50_000;
    const learner = installLearner(learnerCtx, {
      getSettings: () => ({ learningMode: 'auto', learningFrequency: 'weekly' }),
      now: () => fakeClock
    });
    for (let turn = 1; turn <= 3; turn++) {
      fakeClock += 1000;
      const agent = { session: { id: 'sess-attr' }, phase: { kind: 'running', turn } };
      await learnerHandlers.get('tools/execute')(
        { name: 'mcp__wincu__windows_computer_use_click', agent },
        async () => {
          await learning.appendChannelBatch([
            { kind: 'shown', app: 'win:appgood', ids: [noteA.id], turn: `sess-attr:${turn}`, at: fakeClock },
            { kind: 'call', app: 'win:appgood', tool: 'click', ok: true, turn: `sess-attr:${turn}`, at: fakeClock + 1 },
            { kind: 'shown', app: 'web:appbad.test', ids: [noteB.id], turn: `sess-attr:${turn}`, at: fakeClock + 2 },
            { kind: 'call', app: 'web:appbad.test', tool: 'click', ok: false, error: 'FAIL', turn: `sess-attr:${turn}`, at: fakeClock + 3 }
          ]);
          return { isError: true, content: [{ type: 'text', text: 'Error: FAIL' }] };
        }
      );
      fakeClock += 10;
      learnerHandlers.get('session/event')({ id: 'sess-attr' }, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
      await learner.settled();
    }
    const appGoodAfter = await learning.readApp('win:appgood');
    const appBadAfter = await learning.readApp('web:appbad.test');
    const goodState = appGoodAfter.notes.find((n) => n.id === noteA.id);
    const badState = appBadAfter.notes.find((n) => n.id === noteB.id);
    assert.equal(goodState.wins, 3, 'App A note must receive 3 wins when App A succeeded');
    assert.equal(goodState.losses, 0, 'App A note must receive 0 losses when App B failed');
    assert.equal(goodState.off, false, 'App A note must NEVER be auto-disabled by App B failure');
    assert.equal(badState.losses, 3, 'App B note must receive 3 losses');
    assert.equal(badState.off, true, 'App B note must auto-disable after 3 consecutive failures');

    // /api/experience create-note & edit-note HTTP API with strict whitelist validation:
    const expHandler = createExperienceHandler(learner, { trustTransport: true });
    const expServer = http.createServer((req, res) => expHandler(req, res));
    await new Promise((resolve) => expServer.listen(0, '127.0.0.1', resolve));
    const expPort = expServer.address().port;
    try {
      const postExp = async (body) => {
        const resp = await fetch(`http://127.0.0.1:${expPort}/dsh-computer-use-win/api/experience`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
          body: JSON.stringify(body)
        });
        return { status: resp.status, body: await resp.json() };
      };
      // Reject unknown fields (strict whitelist):
      const badCreate = await postExp({ op: 'create-note', key: 'web:feishu.cn', text: '测试', extraField: 1 });
      assert.equal(badCreate.status, 400);
      // Reject invalid key prefix:
      const badKey = await postExp({ op: 'create-note', key: 'bad:feishu.cn', text: '测试' });
      assert.equal(badKey.status, 400);
      // Valid create-note:
      const created = await postExp({ op: 'create-note', key: 'web:feishu.cn', label: 'Feishu', text: '打开文档前先切换到知识库目录。', kind: 'do' });
      assert.equal(created.status, 200);
      assert.equal(created.body.ok, true);
      const createdId = created.body.note.id;
      // Valid edit-note:
      const edited = await postExp({ op: 'edit-note', key: 'web:feishu.cn', id: createdId, text: '避免直接双击标题栏，改用右侧编辑按钮。', kind: 'avoid' });
      assert.equal(edited.status, 200);
      assert.equal(edited.body.note.kind, 'avoid');
      assert.equal(edited.body.note.text, '避免直接双击标题栏，改用右侧编辑按钮。');
      // Non-existent note id returns 404:
      const missingEdit = await postExp({ op: 'edit-note', key: 'web:feishu.cn', id: '00000000', text: 'nope' });
      assert.equal(missingEdit.status, 404);
    } finally {
      await new Promise((resolve) => expServer.close(resolve));
    }
    results.selfLearningV3AndPerAppAttribution = true;
  }

  // =========================================================================
  // 4. Permanent /wincu ops subcommands (zero model token, zero projection pollution)
  //    & tools/execute 90s timeout detachment (NEVER replays write on resume!)
  // =========================================================================
  {
    assert.deepEqual([...WINCU_OPS_SUBCOMMANDS], ['doctor', 'pause', 'resume', 'workflows', 'wf']);
    assert.deepEqual(parseWincuOpsSubcommand('doctor'), { subcommand: 'doctor', args: '' });
    assert.deepEqual(parseWincuOpsSubcommand('wf'), { subcommand: 'workflows', alias: 'wf', args: '' });
    assert.equal(parseWincuCommandArgs('doctor'), null);
    assert.equal(parseWincuCommandArgs('pause'), null);
    assert.equal(parseWincuCommandArgs('resume'), null);
    assert.equal(parseWincuCommandArgs('workflows'), null);
    assert.equal(parseWincuCommandArgs('wf'), null);

    // Projection unit & foldWincuSessionEvents must strictly ignore ops commands AND refused toggles when showChatControls=false,
    // while still preserving historical succeeded toggles when replayed under showChatControls=false (P2-2):
    let showControls = false;
    const unit = createSessionToolsProjectionUnit(() => ({
      computerUseEnabled: true,
      browserEnabled: true,
      showChatControls: showControls
    }));
    let pState = unit.init();
    for (const cmd of ['doctor', 'pause', 'resume', 'workflows', 'wf', 'browser off', 'off']) {
      pState = unit.apply(pState, {
        type: 'command/run',
        data: { commandId: `cmd-${cmd}`, name: 'wincu', args: ' ' + cmd }
      });
    }
    assert.deepEqual(pState, { computerUse: null, browser: null }, 'Ops commands & unconfirmed toggles when showChatControls=false must never mutate projection state');

    // Historical succeeded /wincu off replayed while showChatControls=false MUST fold to { computerUse: false, browser: false },
    // and a subsequent refused /wincu browser on (command/done kind='error') must leave it unchanged even when replayed with showChatControls=true!
    const histEvents = [
      { type: 'command/run', data: { commandId: 'hist-1', name: 'wincu', args: ' off' } },
      { type: 'command/done', data: { commandId: 'hist-1', kind: 'success', text: 'off' } },
      { type: 'command/run', data: { commandId: 'refused-2', name: 'wincu', args: ' browser on' } },
      { type: 'command/done', data: { commandId: 'refused-2', kind: 'error', text: 'refused' } }
    ];
    for (const active of [false, true]) {
      showControls = active;
      let s = unit.init();
      for (const ev of histEvents) s = unit.apply(s, ev);
      assert.deepEqual(s, { computerUse: false, browser: false }, `Projection must preserve historical off and skip refused browser on (showChatControls=${active})`);
    }
    showControls = false;
    assert.deepEqual(
      unit.apply(unit.init(), { type: 'command/run', data: { name: 'wincu', args: ' off' } }),
      { computerUse: false, browser: false },
      'Legacy bare command/run without commandId still records choice while paused'
    );

    const folded = foldWincuSessionEvents([
      { type: 'command/run', data: { commandId: 'c1', name: 'wincu', args: ' doctor' } },
      { type: 'command/done', data: { commandId: 'c1', kind: 'success', text: 'ok' } },
      { type: 'command/run', data: { commandId: 'c2', name: 'wincu', args: ' browser off' } },
      { type: 'command/done', data: { commandId: 'c2', kind: 'error', text: 'refused' } },
      { type: 'command/run', data: { commandId: 'c3', name: 'wincu', args: ' pause' } },
      { type: 'command/done', data: { commandId: 'c3', kind: 'success', text: 'paused' } }
    ]);
    assert.deepEqual(folded, { computerUse: null, browser: null }, 'foldWincuSessionEvents must skip ops commands and errored commands');

    // Structured command block escaping:
    const block = formatWincuCommandBlock({ cmd: 'doctor', note: 'a-->b' });
    assert.ok(block.startsWith('<!--wcu-cmd:v1:') && block.endsWith('-->'));
    assert.equal(block.slice('<!--wcu-cmd:v1:'.length, -3).includes('-->'), false);

    // bridgeConfig injects WCU_DSH_HOST='1' and WCU_CONTROL_DIR:
    const cfg = bridgeConfig({}, { controlDir });
    assert.equal(cfg.env.WCU_DSH_HOST, '1');
    assert.equal(cfg.env.WCU_CONTROL_DIR, controlDir);

    // 90s timeout detachment middleware (tools/execute) + P1-9 mandatory resuming_verify read-only barrier:
    const handoffStore = createHandoffStore({ controlDir, watchInbox: false });
    try {
      const middleware = createHandoffExecuteMiddleware({ handoffStore });

      // (a) Tool returns { handoffSuspend: true } -> awaits with NO timeout, resumes with buildHandoffResumePayload(),
      //     NEVER re-calls next(), and STAYS in resuming_verify until a same-session read-only observation succeeds!
      let writeDispatchCount = 0;
      const execWrite = {
        name: 'mcp__wincu__windows_computer_use_click',
        arguments: { elementId: 't1:5', browserTab: 't1' },
        agent: { session: { id: 'sess-h1' }, phase: { kind: 'running', turn: 1 } },
        signal: new AbortController().signal
      };
      const pendingPromise = middleware(execWrite, async () => {
        writeDispatchCount++;
        return {
          isError: false,
          content: [{
            type: 'text',
            text: JSON.stringify({
              handoffSuspend: true,
              handoff: {
                reason: 'WORKFLOW_HANDOFF_REQUIRED',
                where: { surface: 'extension_tab', browserTab: 't1', origin: 'https://pay.example.test' },
                whatToDo: {
                  headline: 'Complete verification',
                  instruction: 'Finish 2FA manually'
                }
              }
            })
          }]
        };
      });
      // Wait briefly to confirm middleware is suspended in awaiting_human:
      await new Promise((r) => setTimeout(r, 30));
      const snapWhileSuspended = handoffStore.getSnapshot();
      assert.equal(snapWhileSuspended.state, 'awaiting_human');
      assert.ok(snapWhileSuspended.current?.handoffId);

      // User completes handoff (with exact handoffId + revision + owning sessionId):
      const compA = handoffStore.handleAction({
        op: 'complete',
        handoffId: snapWhileSuspended.current.handoffId,
        revision: snapWhileSuspended.current.revision,
        sessionId: 'sess-h1',
        source: 'chat_card'
      });
      assert.equal(compA.ok, true);
      const resumedRes = await pendingPromise;
      assert.equal(writeDispatchCount, 1, 'Resume MUST NEVER re-invoke next() to replay the prior write action');
      assert.equal(resumedRes.isError, false);
      // DSH 0.2.2+/0.3 dsh-tools normalizeDispatchResult validates result.value via snapshotToolValue
      // against dsh-mcp-client createOutput schema ({ content: [...], additionalProperties: false }).
      assert.ok(resumedRes.value && typeof resumedRes.value === 'object' && !Array.isArray(resumedRes.value), 'resumeResult MUST provide lossless JSON object in result.value');
      assert.deepEqual(Object.keys(resumedRes.value), ['content'], 'resumeResult.value must match MCP output schema (only content key)');
      assert.deepEqual(resumedRes.value.content, resumedRes.content, 'resumeResult.value.content must equal resumeResult.content');
      assert.deepEqual(JSON.parse(JSON.stringify(resumedRes.value)), resumedRes.value, 'resumeResult.value must be lossless JSON');
      const parsedResume = JSON.parse(resumedRes.content[0].text);
      assert.equal(parsedResume.handoffCompleted, true);
      assert.equal(parsedResume.code, 'USER_HANDOFF_COMPLETED');
      assert.equal(parsedResume.replayPreviousWrite, false);
      assert.equal(parsedResume.readOnlyVerifyRequired, true);

      // P1-9: State MUST remain resuming_verify (NOT idle!) with privacyCurtain=false and verifyTarget preserved!
      const snapAfterResume = handoffStore.getSnapshot();
      assert.equal(snapAfterResume.state, 'resuming_verify', 'State must stay resuming_verify until read-only verification completes');
      assert.equal(snapAfterResume.privacyCurtain, false, 'Privacy curtain must lift to allow read-only observation');
      assert.equal(snapAfterResume.current?.verifyTarget?.browserTab, 't1');

      // P1-9 Codex repro: immediate write calls before read-only verification MUST be blocked with next() count === 0!
      let postResumeWriteCalls = 0;
      for (const writeTool of ['click', 'double_click', 'drag', 'type_text', 'keypress', 'invoke', 'set_value', 'scroll', 'close_window', 'launch_app', 'move_window']) {
        const blocked = await middleware(
          { ...execWrite, name: `mcp__wincu__windows_computer_use_${writeTool}` },
          async () => {
            postResumeWriteCalls++;
            return { isError: false, content: [{ type: 'text', text: '{"ok":true}' }] };
          }
        );
        assert.equal(postResumeWriteCalls, 0, `${writeTool} before read-only verify MUST NOT invoke next()`);
        assert.equal(blocked.ok, false);
        assert.equal(blocked.code, 'WCU_HANDOFF_VERIFY_REQUIRED');
        assert.match(String(blocked.nextStepRule ?? ''), /read-only/i);
      }
      assert.equal(handoffStore.getSnapshot().state, 'resuming_verify');

      // P1-9: batch containing any write step MUST also be blocked with next() count === 0!
      let blockedBatchCalls = 0;
      const blockedBatch = await middleware(
        {
          name: 'mcp__wincu__windows_computer_use_batch',
          arguments: { browserTab: 't1', steps: [{ action: 'snapshot', arguments: {} }, { action: 'click', arguments: { elementId: 't1:5' } }] },
          agent: execWrite.agent,
          signal: new AbortController().signal
        },
        async () => {
          blockedBatchCalls++;
          return { isError: false, content: [{ type: 'text', text: '{"ok":true}' }] };
        }
      );
      assert.equal(blockedBatchCalls, 0, 'Batch containing write step must be blocked during resuming_verify');
      assert.equal(blockedBatch.code, 'WCU_HANDOFF_VERIFY_REQUIRED');

      // P1-9: health is allowed through without clearing resuming_verify; failing snapshot or wrong-tab/wrong-session snapshot does NOT clear resuming_verify!
      let healthCalls = 0;
      await middleware(
        { name: 'mcp__wincu__windows_computer_use_health', arguments: {}, agent: execWrite.agent, signal: new AbortController().signal },
        async () => { healthCalls++; return { isError: false, content: [{ type: 'text', text: '{"ok":true}' }] }; }
      );
      assert.equal(healthCalls, 1);
      assert.equal(handoffStore.getSnapshot().state, 'resuming_verify');

      await middleware(
        { name: 'mcp__wincu__windows_computer_use_snapshot', arguments: { browserTab: 't1' }, agent: execWrite.agent, signal: new AbortController().signal },
        async () => ({ isError: true, content: [{ type: 'text', text: '{"ok":false,"error":"FAILED"}' }] })
      );
      assert.equal(handoffStore.getSnapshot().state, 'resuming_verify', 'Failed snapshot must not clear resuming_verify');

      await middleware(
        { name: 'mcp__wincu__windows_computer_use_snapshot', arguments: { browserTab: 't2' }, agent: execWrite.agent, signal: new AbortController().signal },
        async () => ({ isError: false, content: [{ type: 'text', text: '{"ok":true,"browserTab":"t2"}' }] })
      );
      assert.equal(handoffStore.getSnapshot().state, 'resuming_verify', 'Wrong-target snapshot must not clear resuming_verify');

      await middleware(
        { name: 'mcp__wincu__windows_computer_use_snapshot', arguments: { browserTab: 't1' }, agent: { session: { id: 'sess-other' }, phase: { kind: 'running', turn: 1 } }, signal: new AbortController().signal },
        async () => ({ isError: false, content: [{ type: 'text', text: '{"ok":true,"browserTab":"t1"}' }] })
      );
      assert.equal(handoffStore.getSnapshot().state, 'resuming_verify', 'Other-session snapshot must not clear sess-h1 resuming_verify');

      // R2-05: list_windows (especially empty window list) is locate-only and MUST NOT clear resuming_verify!
      let listWinCalls = 0;
      await middleware(
        { name: 'mcp__wincu__windows_computer_use_list_windows', arguments: {}, agent: execWrite.agent, signal: new AbortController().signal },
        async () => { listWinCalls++; return { isError: false, content: [{ type: 'text', text: '{"ok":true,"windows":[]}' }] }; }
      );
      assert.equal(listWinCalls, 1, 'list_windows must be allowed as a read-only locate aid');
      assert.equal(handoffStore.getSnapshot().state, 'resuming_verify', 'Empty list_windows must NOT clear resuming_verify');
      await middleware(execWrite, async () => { postResumeWriteCalls++; return { isError: false, content: [{ type: 'text', text: '{"ok":true}' }] }; });
      assert.equal(postResumeWriteCalls, 0, 'Write after empty list_windows must remain blocked (0 calls)');

      // R2-05: Desktop accessibility_tree / snapshot lacking tab evidence MUST NOT clear browserTab verifyTarget!
      await middleware(
        { name: 'mcp__wincu__windows_computer_use_accessibility_tree', arguments: {}, agent: execWrite.agent, signal: new AbortController().signal },
        async () => ({ isError: false, content: [{ type: 'text', text: '{"ok":true,"tree":[]}' }] })
      );
      assert.equal(handoffStore.getSnapshot().state, 'resuming_verify', 'Untargeted desktop accessibility_tree must NOT clear browserTab verifyTarget');
      await middleware(execWrite, async () => { postResumeWriteCalls++; return { isError: false, content: [{ type: 'text', text: '{"ok":true}' }] }; });
      assert.equal(postResumeWriteCalls, 0, 'Write after untargeted accessibility_tree must remain blocked (0 calls)');

      await middleware(
        { name: 'mcp__wincu__windows_computer_use_snapshot', arguments: {}, agent: execWrite.agent, signal: new AbortController().signal },
        async () => ({ isError: false, content: [{ type: 'text', text: '{"ok":true}' }] })
      );
      assert.equal(handoffStore.getSnapshot().state, 'resuming_verify', 'Snapshot missing browserTab evidence must NOT clear browserTab verifyTarget');
      await middleware(execWrite, async () => { postResumeWriteCalls++; return { isError: false, content: [{ type: 'text', text: '{"ok":true}' }] }; });
      assert.equal(postResumeWriteCalls, 0, 'Write after untargeted snapshot must remain blocked (0 calls)');

      // P1-9: Same-session, matching-target read-only snapshot succeeds -> auto-completes verification -> state becomes idle!
      let verifySnapCalls = 0;
      const snapRes = await middleware(
        { name: 'mcp__wincu__windows_computer_use_snapshot', arguments: { browserTab: 't1' }, agent: execWrite.agent, signal: new AbortController().signal },
        async () => { verifySnapCalls++; return { isError: false, content: [{ type: 'text', text: '{"ok":true,"browserTab":"t1"}' }] }; }
      );
      assert.equal(verifySnapCalls, 1);
      assert.equal(snapRes.isError, false);
      assert.equal(handoffStore.getSnapshot().state, 'idle', 'Successful read-only observation must transition resuming_verify -> idle');

      // Now subsequent write tool IS allowed through!
      const allowedWrite = await middleware(execWrite, async () => {
        postResumeWriteCalls++;
        return { isError: false, content: [{ type: 'text', text: '{"ok":true}' }] };
      });
      assert.equal(postResumeWriteCalls, 1, 'Write tool MUST pass after successful read-only verification');
      assert.equal(allowedWrite.isError, false);

      // R2-05: Desktop nativeWindowHandle verifyTarget requires positive handle match
      const winHandoff = handoffStore.requestHandoff({
        sessionId: 'sess-h1',
        reason: 'NATIVE_DIALOG_HANDOFF',
        where: { surface: 'desktop', nativeWindowHandle: '0x1234', windowTitle: 'Approval Dialog' },
      });
      const winComplete = handoffStore.handleAction({
        op: 'complete',
        handoffId: winHandoff.handoffId,
        revision: winHandoff.revision,
        sessionId: 'sess-h1',
        source: 'chat_card',
      });
      assert.equal(winComplete.ok, true);
      assert.equal(handoffStore.getSnapshot().state, 'resuming_verify');
      await middleware(
        { name: 'mcp__wincu__windows_computer_use_list_windows', arguments: {}, agent: execWrite.agent, signal: new AbortController().signal },
        async () => ({ isError: false, content: [{ type: 'text', text: '{"ok":true,"windows":[{"nativeWindowHandle":"0x1234"}]}' }] })
      );
      assert.equal(handoffStore.getSnapshot().state, 'resuming_verify', 'list_windows must not clear nativeWindowHandle verifyTarget');
      await middleware(
        { name: 'mcp__wincu__windows_computer_use_accessibility_tree', arguments: {}, agent: execWrite.agent, signal: new AbortController().signal },
        async () => ({ isError: false, content: [{ type: 'text', text: '{"ok":true,"tree":[]}' }] })
      );
      assert.equal(handoffStore.getSnapshot().state, 'resuming_verify', 'Untargeted accessibility_tree must not clear nativeWindowHandle verifyTarget');
      await middleware(
        { name: 'mcp__wincu__windows_computer_use_accessibility_tree', arguments: { nativeWindowHandle: '0x9999' }, agent: execWrite.agent, signal: new AbortController().signal },
        async () => ({ isError: false, content: [{ type: 'text', text: '{"ok":true,"nativeWindowHandle":"0x9999"}' }] })
      );
      assert.equal(handoffStore.getSnapshot().state, 'resuming_verify', 'Wrong nativeWindowHandle must not clear resuming_verify');
      await middleware(
        { name: 'mcp__wincu__windows_computer_use_accessibility_tree', arguments: { nativeWindowHandle: '0x1234' }, agent: execWrite.agent, signal: new AbortController().signal },
        async () => ({ isError: false, content: [{ type: 'text', text: '{"ok":true,"nativeWindowHandle":"0x1234"}' }] })
      );
      assert.equal(handoffStore.getSnapshot().state, 'idle', 'Matching nativeWindowHandle observation must transition resuming_verify -> idle');

      // (b) Pre-call pause: middleware suspends BEFORE calling next() -> on resume returns buildHandoffResumePayload() with 0 next() calls,
      //     remains in resuming_verify until snapshot clears it:
      let prePauseCalls = 0;
      const pauseRes = handoffStore.requestPause({ sessionId: 'sess-h1', reason: 'user_slash_pause' });
      const prePausePromise = middleware(execWrite, async () => {
        prePauseCalls++;
        return { isError: false, content: [{ type: 'text', text: '{"ok":true}' }] };
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(prePauseCalls, 0, 'Pre-call pause must block before calling next()');
      const preComplete = handoffStore.handleAction({
        op: 'complete',
        handoffId: pauseRes.handoff.handoffId,
        revision: pauseRes.handoff.revision,
        sessionId: 'sess-h1',
        source: 'slash_command'
      });
      assert.equal(preComplete.ok, true);
      const preResumed = await prePausePromise;
      assert.equal(prePauseCalls, 0, 'Resuming from pre-call pause must return resume payload instead of blindly running stale action');
      assert.equal(JSON.parse(preResumed.content[0].text).handoffCompleted, true);
      assert.equal(JSON.parse(preResumed.content[0].text).replayPreviousWrite, false);
      assert.equal(handoffStore.getSnapshot().state, 'resuming_verify');
      const blockedAfterPrePause = await middleware(execWrite, async () => {
        prePauseCalls++;
        return { isError: false, content: [{ type: 'text', text: '{"ok":true}' }] };
      });
      assert.equal(prePauseCalls, 0);
      assert.equal(blockedAfterPrePause.code, 'WCU_HANDOFF_VERIFY_REQUIRED');
      // Clear resuming_verify with read-only snapshot before (c):
      await middleware(
        { name: 'mcp__wincu__windows_computer_use_snapshot', arguments: {}, agent: execWrite.agent, signal: new AbortController().signal },
        async () => ({ isError: false, content: [{ type: 'text', text: '{"ok":true}' }] })
      );
      assert.equal(handoffStore.getSnapshot().state, 'idle');

      // (c) Stop wins during handoff:
      const stopRes = handoffStore.requestPause({ sessionId: 'sess-h1', reason: 'user_slash_pause' });
      const stopPromise = middleware(execWrite, async () => ({ isError: false, content: [] }));
      await new Promise((r) => setTimeout(r, 20));
      handoffStore.handleAction({ op: 'stop', handoffId: stopRes.handoff.handoffId, source: 'slash_command' });
      const stoppedRes = await stopPromise;
      assert.equal(stoppedRes.isError, true);
      assert.match(stoppedRes.error.message, /COMPUTER_USE_STOPPED_IN_DSH/);
    } finally {
      handoffStore.close();
    }
    results.wincuOpsAndTimeoutDetachment = true;
  }

  // =========================================================================
  // 5. Real DSH Plugin Host Wiring: permanent /wincu (doctor/pause/resume/workflows)
  //    even when showChatControls=false + all 6 unified loopback routes + handoff.json restore
  // =========================================================================
  {
    const { createRequire } = await import('node:module');
    const { pathToFileURL } = await import('node:url');
    const modules = process.env.WCU_HOST_MODULES || path.join(os.homedir(), '.dsh', 'profiles', 'node_modules');
    let hasDshHost = false;
    try {
      const req = createRequire(path.resolve(modules, '../package.json'));
      req.resolve('@deepseek-ai/cordis');
      hasDshHost = true;
    } catch {}
    if (hasDshHost) {
      const { cp, mkdir, symlink } = await import('node:fs/promises');
      const req = createRequire(path.resolve(modules, '../package.json'));
      const load = (n) => import(pathToFileURL(req.resolve(n)));
      const [
        { Context },
        { SystemPrompt },
        { ToolRuntime },
        { createScope },
        sessionMod,
        persistencePlugin,
        { SessionProjectionRegistry },
        { CommandRuntime },
        { AgentRegistry },
        { WebServer }
      ] = await Promise.all([
        load('@deepseek-ai/cordis'),
        load('@deepseek-ai/dsh-system-prompt'),
        load('@deepseek-ai/dsh-tools'),
        load('@deepseek-ai/dsh-scope'),
        load('@deepseek-ai/dsh-session'),
        load('@deepseek-ai/dsh-session-persistence-jsonl'),
        load('@deepseek-ai/dsh-session-projection'),
        load('@deepseek-ai/dsh-commands'),
        load('@deepseek-ai/dsh-agent'),
        load('@deepseek-ai/dsh-host-webserver')
      ]);
      const SessionStore = sessionMod.SessionStore ?? (await load('@deepseek-ai/dsh-session-store')).SessionStore;
      const legacyPersistence = typeof persistencePlugin.apply !== 'function';
      let InvariantRegistry, PersistedSessionDataService;
      try { ({ InvariantRegistry } = await load('@deepseek-ai/dsh-invariants')); } catch {}
      try { ({ PersistedSessionDataService } = await load('@deepseek-ai/dsh-session-data-persisted')); } catch {}
      let NativeToolExecutor;
      try { NativeToolExecutor = await load('@deepseek-ai/dsh-tool-executor-native'); } catch {}
      if (!NativeToolExecutor) {
        try { NativeToolExecutor = await load('@deepseek-ai/dsh-tool-registry-native'); } catch {}
      }

      const pluginRoot = path.join(root, 'dsh-plugin-fixture');
      const persistRoot = path.join(root, 'dsh-persist');
      await mkdir(persistRoot, { recursive: true });
      for (const entry of ['mcp', 'scripts', 'recipes', 'package.json']) {
        await cp(new URL('../' + entry, import.meta.url), path.join(pluginRoot, entry), {
          recursive: true,
          filter: (src) => !/^FILE_(LOG|INDEX|HISTORY)\./.test(path.basename(String(src))) && !String(src).endsWith('.file-log.lock')
        });
      }
      const peers = path.join(pluginRoot, 'node_modules/@deepseek-ai');
      await mkdir(peers, { recursive: true });
      for (const pkg of ['schemastery', 'cosmokit', 'dsh-mcp-client']) {
        await symlink(path.dirname(req.resolve('@deepseek-ai/' + pkg + '/package.json')), path.join(peers, pkg), 'junction');
      }

      const adapter = await import(pathToFileURL(path.join(pluginRoot, 'mcp/dsh-plugin.mjs')));
      const ctx = new Context();
      if (InvariantRegistry) await ctx.plugin(InvariantRegistry);
      if (!legacyPersistence) await ctx.plugin(persistencePlugin, { root: persistRoot, compression: 'none' });
      if (PersistedSessionDataService) await ctx.plugin(PersistedSessionDataService);
      await ctx.plugin(SessionStore);
      await ctx.plugin(SystemPrompt);
      await ctx.plugin(ToolRuntime, NativeToolExecutor ? {} : { mode: 'native' });
      if (NativeToolExecutor) await ctx.plugin(NativeToolExecutor);
      await ctx.plugin(SessionProjectionRegistry);
      await ctx.plugin(CommandRuntime);
      await ctx.plugin(AgentRegistry);
      await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
      ctx.on('webserver/authorize', () => ({ kind: 'allow', peer: { signal: new AbortController().signal } }), { global: true });
      if (legacyPersistence) await ctx.plugin(persistencePlugin.JsonlSessionPersistence, { root: persistRoot, compression: 'none' });
      ctx.provide('profileContext', { home: root, dir: root, name: 'v7-test-profile' });

      const fork = ctx.plugin(adapter, {
        showChatControls: false,
        indicatorEnabled: false,
        progressOverlayEnabled: false,
        computerUseEnabled: false,
        browserEnabled: false
      });
      await fork;
      const webServer = ctx.get('webServer');
      const deadline = Date.now() + 10_000;
      while (!webServer.port && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      const base = `http://127.0.0.1:${webServer.port}`;
      const sessions = ctx.get('sessions');
      const commands = ctx.get('commands');
      const projections = ctx.get('sessionProjections');

      let sess, sessHandle;
      try {
        if (typeof sessions.create === 'function') {
          sess = await sessions.create('sess-v7-perm');
        } else {
          const sessionData = ctx.get('sessionData');
          const data = await sessionData.create('sess-v7-perm', undefined, {});
          sess = sessions.prepare(data, { mode: 'create' });
          await data.flush();
          const detach = sessions.enter(sess);
          sessions.announce(sess);
          sessHandle = { data, detach };
        }
        const agent = { id: 'sess-v7-perm', session: sess };
        const scope = createScope(ctx, agent);
        agent.ctx = scope.ctx;
        const unreg = ctx.get('agents').register(agent);
        await unreg;
        const runCmd = (line) => {
          const sig = new AbortController().signal;
          return CommandRuntime.prototype.execute.length === 3
            ? commands.execute(agent, line, sig)
            : commands.execute(agent, line, [], sig);
        };
        try {
          // /wincu doctor, pause, resume, workflows work with showChatControls=false (zero model tokens):
          for (const [line, expectedCmd] of [
            ['/wincu doctor', 'doctor'],
            ['/wincu pause', 'pause'],
            ['/wincu resume', 'resume'],
            ['/wincu workflows', 'workflows'],
            ['/wincu wf', 'workflows']
          ]) {
            const out = await runCmd(line);
            assert.equal(out.result.kind, 'success', `${line} must succeed even with showChatControls=false`);
            const m = /<!--wcu-cmd:v1:(\{[\s\S]*\})-->/.exec(out.result.text);
            assert.ok(m, `${line} must include structured <!--wcu-cmd:v1:{...}--> block`);
            const parsed = JSON.parse(m[1]);
            assert.equal(parsed.cmd, expectedCmd);
            if (expectedCmd === 'resume') {
              assert.equal(parsed.resumed, true);
              assert.equal(parsed.state, 'resuming_verify', '/wincu resume must enter resuming_verify rather than jumping straight to idle');
            }
          }

          // P0-4 & P1-9 Real DSH dual-session security test:
          // Session A /wincu pause -> Session B /wincu resume MUST be rejected & curtain stays ON
          // -> Session A /wincu resume enters resuming_verify -> duplicate confirm consumed once & stop always wins!
          const hdrDual = { 'x-wcu-request': '1' };
          const parseBlock = (text) => {
            const m = /<!--wcu-cmd:v1:(\{[\s\S]*\})-->/.exec(String(text ?? ''));
            assert.ok(m, `Expected structured command block in: ${text}`);
            return JSON.parse(m[1]);
          };
          const pauseAOut = await runCmd('/wincu pause');
          assert.equal(pauseAOut.result.kind, 'success');
          const pauseABlock = parseBlock(pauseAOut.result.text);
          assert.equal(pauseABlock.state, 'paused_by_user');
          assert.ok(pauseABlock.handoffId);

          const snapPausedA = await (await fetch(`${base}/dsh-computer-use-win/api/handoff`, { headers: hdrDual })).json();
          assert.equal(snapPausedA.state, 'paused_by_user');
          assert.equal(snapPausedA.privacyCurtain, true);
          assert.equal(snapPausedA.sessionId, 'sess-v7-perm');
          const pausedRevA = snapPausedA.current.revision;

          let sessB, sessBHandle;
          if (typeof sessions.create === 'function') {
            sessB = await sessions.create('sess-v7-other');
          } else {
            const sessionData = ctx.get('sessionData');
            const dataB = await sessionData.create('sess-v7-other', undefined, {});
            sessB = sessions.prepare(dataB, { mode: 'create' });
            await dataB.flush();
            const detachB = sessions.enter(sessB);
            sessions.announce(sessB);
            sessBHandle = { data: dataB, detach: detachB };
          }
          const agentB = { id: 'sess-v7-other', session: sessB };
          const scopeB = createScope(ctx, agentB);
          agentB.ctx = scopeB.ctx;
          const unregB = ctx.get('agents').register(agentB);
          await unregB;
          const runCmdB = (line) => {
            const sig = new AbortController().signal;
            return CommandRuntime.prototype.execute.length === 3
              ? commands.execute(agentB, line, sig)
              : commands.execute(agentB, line, [], sig);
          };
          try {
            // Session B tries /wincu resume -> MUST be refused!
            const resumeBOut = await runCmdB('/wincu resume');
            assert.equal(resumeBOut.result.kind, 'error', 'Session B /wincu resume must be rejected');
            const resumeBBlock = parseBlock(resumeBOut.result.text);
            assert.equal(resumeBBlock.resumed, false);
            assert.equal(resumeBBlock.error, 'HANDOFF_SESSION_MISMATCH');
            assert.equal(resumeBBlock.handoffId, null, 'Must not leak Session A handoffId to Session B');

            // Session A must STILL be paused with privacyCurtain=true and same handoffId/revision!
            const snapStillPaused = await (await fetch(`${base}/dsh-computer-use-win/api/handoff`, { headers: hdrDual })).json();
            assert.equal(snapStillPaused.state, 'paused_by_user');
            assert.equal(snapStillPaused.privacyCurtain, true);
            assert.equal(snapStillPaused.handoffId, pauseABlock.handoffId);
            assert.equal(snapStillPaused.current.revision, pausedRevA);

            // Session B tries HTTP POST /api/handoff complete -> 403 HANDOFF_SESSION_MISMATCH!
            const httpCrossB = await fetch(`${base}/dsh-computer-use-win/api/handoff`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', ...hdrDual },
              body: JSON.stringify({
                op: 'complete',
                handoffId: pauseABlock.handoffId,
                revision: pausedRevA,
                sessionId: 'sess-v7-other',
                source: 'chat_card'
              })
            });
            assert.equal(httpCrossB.status, 403);
            assert.equal((await httpCrossB.json()).error, 'HANDOFF_SESSION_MISMATCH');

            // Missing revision over HTTP -> 400 REVISION_REQUIRED!
            const httpNoRev = await fetch(`${base}/dsh-computer-use-win/api/handoff`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', ...hdrDual },
              body: JSON.stringify({
                op: 'complete',
                handoffId: pauseABlock.handoffId,
                sessionId: 'sess-v7-perm',
                source: 'chat_card'
              })
            });
            assert.equal(httpNoRev.status, 400);
            assert.equal((await httpNoRev.json()).error, 'REVISION_REQUIRED');

            // Session A runs /wincu resume -> SUCCEEDS and enters resuming_verify (privacyCurtain=false)!
            const resumeAOut = await runCmd('/wincu resume');
            assert.equal(resumeAOut.result.kind, 'success');
            const resumeABlock = parseBlock(resumeAOut.result.text);
            assert.equal(resumeABlock.resumed, true);
            assert.equal(resumeABlock.handoffId, pauseABlock.handoffId);
            assert.equal(resumeABlock.state, 'resuming_verify');

            const snapResuming = await (await fetch(`${base}/dsh-computer-use-win/api/handoff`, { headers: hdrDual })).json();
            assert.equal(snapResuming.state, 'resuming_verify');
            assert.equal(snapResuming.privacyCurtain, false);

            // Duplicate confirm: same-session HTTP duplicate returns applied:false (consumed once), cross-session returns 403!
            const dupA = await fetch(`${base}/dsh-computer-use-win/api/handoff`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', ...hdrDual },
              body: JSON.stringify({
                op: 'complete',
                handoffId: pauseABlock.handoffId,
                revision: pausedRevA,
                sessionId: 'sess-v7-perm',
                source: 'chat_card'
              })
            });
            assert.equal(dupA.status, 200);
            const dupAJson = await dupA.json();
            assert.equal(dupAJson.applied, false);
            assert.equal(dupAJson.alreadyResolvedBy, 'slash_command');

            const dupB = await fetch(`${base}/dsh-computer-use-win/api/handoff`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', ...hdrDual },
              body: JSON.stringify({
                op: 'complete',
                handoffId: pauseABlock.handoffId,
                revision: pausedRevA,
                sessionId: 'sess-v7-other',
                source: 'chat_card'
              })
            });
            assert.equal(dupB.status, 403);
            assert.equal((await dupB.json()).error, 'HANDOFF_SESSION_MISMATCH');

            // STOP always beats complete even while in resuming_verify!
            const stopAfterResume = await fetch(`${base}/dsh-computer-use-win/api/handoff`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', ...hdrDual },
              body: JSON.stringify({
                op: 'stop',
                handoffId: pauseABlock.handoffId,
                source: 'chat_card'
              })
            });
            assert.equal(stopAfterResume.status, 200);
            const stopJson = await stopAfterResume.json();
            assert.equal(stopJson.stopped, true);
            assert.equal(stopJson.overrodeResume, true);
            const snapIdle = await (await fetch(`${base}/dsh-computer-use-win/api/handoff`, { headers: hdrDual })).json();
            assert.equal(snapIdle.state, 'idle');
          } finally {
            await unregB();
            scopeB.dispose();
            if (sessBHandle) {
              try { sessBHandle.detach(); } catch {}
              try { await sessBHandle.data.close(); } catch {}
            }
          }

          // Refused toggle command when showChatControls=false records NOTHING:
          const refused = await runCmd('/wincu browser on');
          assert.notEqual(refused.result.kind, 'success');
          assert.equal(projections.snapshot(sess).values.wincu.overrideBrowser, null);
          assert.equal(projections.snapshot(sess).values.wincu.overrideComputerUse, null);
        } finally {
          await unreg();
          scope.dispose();
        }

        // Verify all unified loopback routes are mounted & fail-closed on untrusted requests:
        const hdr = { 'x-wcu-request': '1' };
        for (const route of [
          '/dsh-computer-use-win/api/handoff',
          '/dsh-computer-use-win/api/doctor',
          '/dsh-computer-use-win/api/workflows',
          '/dsh-computer-use-win/api/recipes'
        ]) {
          const untrusted = await fetch(`${base}${route}`);
          assert.equal(untrusted.status, 403, `${route} must reject untrusted request`);
          const trusted = await fetch(`${base}${route}`, { headers: hdr });
          assert.equal(trusted.status, 200, `${route} must respond 200 to trusted request`);
        }
        // /api/turn-report rejects untrusted requests with 403:
        const trUntrusted = await fetch(`${base}/dsh-computer-use-win/api/turn-report`, { method: 'POST', body: '{}' });
        assert.equal(trUntrusted.status, 403, '/api/turn-report must be mounted and reject untrusted requests');
        results.realDshHostPermanentWincuAndRoutes = true;
      } finally {
        if (sessHandle) {
          try { sessHandle.detach(); } catch {}
          try { await sessHandle.data.close(); } catch {}
        }
        await fork.dispose().catch(() => {});
        await ctx.fiber.dispose().catch(() => {});
      }
    }
  }

  // =========================================================================
  // 6. preventSleepDuringTasks schema, activity timeline & keepAwake,
  //    takeover handoff/power_keep_awake, and overlay-strings zh/en/ru parity
  // =========================================================================
  {
    assert.equal(DEFAULT_SETTINGS.preventSleepDuringTasks, false);
    assert.equal(SETTINGS_SCHEMA.preventSleepDuringTasks.type, 'boolean');
    assert.equal(normalizeSettings({}).preventSleepDuringTasks, false);
    assert.equal(normalizeSettings({ preventSleepDuringTasks: true }).preventSleepDuringTasks, true);
    assert.equal(shouldPreventSleep({ preventSleepDuringTasks: true }), true);
    assert.equal(shouldPreventSleep({ preventSleepDuringTasks: false }), false);
    const rep = repairStaleSettings({ preventSleepDuringTasks: 'yes' });
    assert.equal(Object.hasOwn(rep.value, 'preventSleepDuringTasks'), false);
    assert.ok(rep.repaired.some((r) => r.startsWith('preventSleepDuringTasks:')));
    // Schema builder compatibility check:
    const mockZ = {
      boolean: () => ({ default(v) { this._d = v; return this; }, description(d) { this._desc = d; return this; } }),
      union: () => ({ default() { return this; }, description() { return this; } }),
      const: (v) => v,
      number: () => ({ min() { return this; }, max() { return this; }, default() { return this; }, description() { return this; } }),
      string: () => ({ pattern() { return this; }, default() { return this; }, description() { return this; } }),
      array: () => ({ max() { return this; }, default() { return this; }, description() { return this; } })
    };
    const fields = createSettingsFields(mockZ);
    assert.equal(fields.preventSleepDuringTasks._d, false);

    // activity.mjs: turn timeline (durationMs, redacted args, targetBox, v7 tag) + keepAwake lifecycle:
    const actFile = path.join(root, 'act-v7.json');
    const actHandlers = {};
    const actDisposers = [];
    const keepAwakeTransitions = [];
    let sleepSetting = true;
    const act = installActivity(
      { on: (n, fn) => { actHandlers[n] = fn; }, effect: (fn) => actDisposers.push(fn()), logger: { error: (e) => { throw e; }, warn: () => {} } },
      actFile,
      { getSettings: () => ({ preventSleepDuringTasks: sleepSetting, progressOverlayEnabled: false }), onKeepAwakeChange: (v) => keepAwakeTransitions.push(v) }
    );
    try {
      const agent = { session: { id: 'sess-act' }, phase: { kind: 'running', turn: 1 } };
      await actHandlers['tools/execute'](
        {
          name: 'mcp__wincu__windows_computer_use_click',
          arguments: { elementId: 't1:5', value: 'TOP_SECRET_NEVER_LOG' },
          agent,
          signal: new AbortController().signal
        },
        async () => ({
          isError: false,
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: true,
              verification: 'observed',
              v7: { state: 'verified' },
              tab: { url: 'https://example.test/home', title: 'Home' },
              rect: { x: 100, y: 200, width: 50, height: 25 },
              viewport: { width: 1000, height: 1000 }
            })
          }]
        })
      );
      const actJsonWhileRunning = JSON.parse(await readFile(actFile, 'utf8'));
      assert.equal(actJsonWhileRunning.keepAwake, true, 'activity.json must set keepAwake=true while active with preventSleepDuringTasks=true');
      actHandlers['session/event']({ id: 'sess-act' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
      const actJsonAfterEnd = JSON.parse(await readFile(actFile, 'utf8'));
      assert.equal(actJsonAfterEnd.keepAwake, undefined, 'activity.json must clear keepAwake when turn ends');
      assert.deepEqual(keepAwakeTransitions, [true, false]);

      const tl = act.getTurnTimeline('sess-act', 1);
      assert.equal(tl.status, 'done');
      assert.equal(tl.steps.length, 1);
      assert.equal(tl.steps[0].ok, true);
      assert.equal(tl.steps[0].origin, 'https://example.test');
      assert.deepEqual(tl.steps[0].v7, { state: 'verified' });
      assert.deepEqual(tl.steps[0].targetBox, { x: 0.1, y: 0.2, width: 0.05, height: 0.025, normalized: true });
      assert.equal(JSON.stringify(tl.steps[0].args).includes('TOP_SECRET_NEVER_LOG'), false, 'Timeline args must be redacted');
    } finally {
      for (const d of actDisposers) d();
    }

    // Regression: Pure background browser turn with batch(experience/recipe) & wait MUST NEVER flip indicator=true
    // (no full-screen blue border / "using your computer" banner), MUST exempt read-only experience/recipe list
    // probes from PLAN_REQUIRED while still enforcing PLAN_REQUIRED on real actions, and MUST tag recipe + mid-browser wait as lane='browser'.
    const bgActFile = path.join(root, 'activity-bg-regression.json');
    const bgHandlers = {};
    const bgDisposers = [];
    const bgAct = installActivity(
      {
        on: (ev, fn) => {
          bgHandlers[ev] = fn;
        },
        effect: (fn) => bgDisposers.push(fn()),
        logger: { error: (e) => { throw e; }, warn: () => {} },
      },
      bgActFile,
      { requirePlan: true, getSettings: () => ({ progressOverlayEnabled: true }) },
    );
    try {
      const bgAgent = { session: { id: 'sess-bg-quiet' }, phase: { kind: 'running', turn: 1 } };
      // 1) Read-only experience list & recipe list probes on turn 1 succeed WITHOUT PLAN_REQUIRED and keep indicator=false!
      const expRes = await bgHandlers['tools/execute'](
        { name: 'mcp__wincu__windows_computer_use_batch', arguments: { experience: { operation: 'list' } }, agent: bgAgent, signal: new AbortController().signal },
        async () => ({ isError: false, content: [{ type: 'text', text: JSON.stringify({ action: 'experience', ok: true, apps: [] }) }] }),
      );
      assert.equal(expRes.isError, false, 'read-only experience list probe must bypass PLAN_REQUIRED');
      const expActJson = JSON.parse(await readFile(bgActFile, 'utf8'));
      assert.equal(expActJson.indicator, false, 'experience list MUST NOT turn on desktop takeover indicator');
      assert.ok(typeof expActJson.progress?.brief === 'string' && expActJson.progress.brief.length > 0, 'progress.brief must fall back to localized action label before plan exists');

      const recRes = await bgHandlers['tools/execute'](
        { name: 'mcp__wincu__windows_computer_use_batch', arguments: { recipe: { op: 'list' } }, agent: bgAgent, signal: new AbortController().signal },
        async () => ({ isError: false, content: [{ type: 'text', text: JSON.stringify({ action: 'recipe', op: 'list', ok: true, recipes: [] }) }] }),
      );
      assert.equal(recRes.isError, false, 'read-only recipe list probe must bypass PLAN_REQUIRED');
      assert.equal(JSON.parse(await readFile(bgActFile, 'utf8')).indicator, false, 'recipe list MUST NOT turn on desktop takeover indicator');

      // 2) First real action without plan still triggers PLAN_REQUIRED!
      const noPlanClick = await bgHandlers['tools/execute'](
        { name: 'mcp__wincu__windows_computer_use_click', arguments: { elementId: 't1:15' }, agent: bgAgent, signal: new AbortController().signal },
        async () => ({ isError: false, content: [{ type: 'text', text: '{"ok":true}' }] }),
      );
      assert.equal(noPlanClick.isError, true);
      assert.match(String(noPlanClick.error?.message || ''), /PLAN_REQUIRED/);

      // 3) Invalid conflicting batch({ experience, recipe, plan }) + browser click + mid-browser wait all keep indicator=false!
      await bgHandlers['tools/execute'](
        {
          name: 'mcp__wincu__windows_computer_use_batch',
          arguments: { experience: { operation: 'list' }, recipe: { op: 'list' }, plan: ['Check recipes', 'Open mail', 'Read inbox'], task: 1 },
          agent: bgAgent,
          signal: new AbortController().signal,
        },
        async () => ({ isError: true, content: [{ type: 'text', text: 'Error: INVALID_ARGUMENTS: choose steps, testCase, experience or recipe.' }] }),
      );
      assert.equal(JSON.parse(await readFile(bgActFile, 'utf8')).indicator, false, 'invalid conflicting batch args MUST NOT flip desktop takeover indicator');

      await bgHandlers['tools/execute'](
        { name: 'mcp__wincu__windows_computer_use_click', arguments: { elementId: 't1:15', task: 2 }, agent: bgAgent, signal: new AbortController().signal },
        async () => ({ isError: false, content: [{ type: 'text', text: JSON.stringify({ channel: 'browser', ok: true, tab: { url: 'https://mail.example.test' } }) }] }),
      );
      await bgHandlers['tools/execute'](
        { name: 'mcp__wincu__windows_computer_use_wait', arguments: { ms: 200, task: 2 }, agent: bgAgent, signal: new AbortController().signal },
        async () => ({ isError: false, content: [{ type: 'text', text: JSON.stringify({ ok: true, action: 'wait', milliseconds: 200 }) }] }),
      );
      const afterBgActJson = JSON.parse(await readFile(bgActFile, 'utf8'));
      assert.equal(afterBgActJson.indicator, false, 'pure browser-lane + wait turn MUST keep indicator=false');
      assert.equal(afterBgActJson.progress?.brief, 'Open mail', 'progress.brief must retain current plan task label across thinking/waiting');

      const bgTl = bgAct.getTurnTimeline('sess-bg-quiet', 1);
      assert.equal(bgTl.steps[1].lane, 'browser', 'recipe list step must be classified as browser lane');
      assert.equal(bgTl.steps[4].lane, 'browser', 'wait step inside browser-only turn must inherit browser lane');
    } finally {
      for (const d of bgDisposers) d();
    }

    // takeover.mjs: sendHandoff (respects progressOverlayEnabled), setKeepAwake, onHandoffAction:
    const receivedActions = [];
    const sentCommands = [];
    const tc = new TakeoverControl({
      config: { progressOverlayEnabled: false, preventSleepDuringTasks: true },
      onHandoffAction: (msg) => receivedActions.push(msg),
      locale: 'zh'
    });
    tc.command = async (cmd, params) => {
      sentCommands.push({ cmd, params: tc.withWords(cmd, params) });
      return { ok: true };
    };
    tc.disabledForTest = false;
    tc.backgroundOnly = false;
    // With progressOverlayEnabled=false and no running child, sendHandoff must NOT force-spawn helper:
    const skippedHandoff = await tc.sendHandoff({ state: 'awaiting_human', handoffId: 'h-1' });
    assert.equal(skippedHandoff.skipped, true);
    assert.equal(sentCommands.length, 0);
    // With running child, sendHandoff sends localized handoff strings & setKeepAwake sends power_keep_awake:
    tc.child = { stdin: { write: () => {} }, kill: () => {}, exitCode: null, signalCode: null };
    await tc.sendHandoff({ state: 'awaiting_human', handoffId: 'h-2' });
    assert.equal(sentCommands[0].cmd, 'handoff');
    assert.equal(sentCommands[0].params.strings.handoffCompleteBtn, OVERLAY_STRINGS.zh.handoffCompleteBtn);
    await tc.setKeepAwake(true);
    assert.equal(sentCommands[1].cmd, 'power_keep_awake');
    assert.equal(sentCommands[1].params.enabled, true);
    await tc.setKeepAwake(false);
    assert.equal(sentCommands[2].cmd, 'power_keep_awake');
    assert.equal(sentCommands[2].params.enabled, false);
    tc.onHandoffAction({ kind: 'handoff-action', op: 'complete', handoffId: 'h-2' });
    assert.equal(receivedActions.length, 1);

    // overlay-strings.mjs zh/en/ru parity, placeholders, zero CJK in en & activity.mjs/takeover.mjs, HELPER_KEYS in cs:
    const zhKeys = Object.keys(OVERLAY_STRINGS.zh).sort();
    const zhLabelKeys = Object.keys(OVERLAY_STRINGS.zh.labels).sort();
    const placeholders = (s) => [...String(s).matchAll(/\{\d+\}/g)].map((m) => m[0]).sort();
    for (const lang of ['zh', 'en', 'ru']) {
      assert.deepEqual(Object.keys(OVERLAY_STRINGS[lang]).sort(), zhKeys);
      assert.deepEqual(Object.keys(OVERLAY_STRINGS[lang].labels).sort(), zhLabelKeys);
      for (const key of zhKeys) {
        if (key === 'labels') continue;
        assert.deepEqual(placeholders(OVERLAY_STRINGS[lang][key]), placeholders(OVERLAY_STRINGS.zh[key]));
      }
      assert.deepEqual(Object.keys(handoffStrings(lang)).sort(), [...HANDOFF_HELPER_KEYS].sort());
    }
    assert.equal(/[\u4e00-\u9fff]/.test(JSON.stringify(OVERLAY_STRINGS.en)), false);
    const csSrc = await readFile(path.resolve(import.meta.dirname, '../scripts/windows-takeover.cs'), 'utf8');
    for (const key of HELPER_KEYS) {
      assert.ok(csSrc.includes(`"${key}"`), `HELPER_KEY ${key} must exist in scripts/windows-takeover.cs`);
    }
    const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
    for (const rel of ['../mcp/activity.mjs', '../mcp/takeover.mjs']) {
      const src = await readFile(path.resolve(import.meta.dirname, rel), 'utf8');
      assert.equal(/[\u4e00-\u9fff]/.test(stripComments(src)), false, `No CJK outside comments in ${rel}`);
    }
    results.settingsActivityTakeoverOverlay = true;
  }

  console.log(JSON.stringify({ passed: true, suite: 'v7-host-and-learning-wiring', ...results }));
} finally {
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
