import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { McpTestClient } from './mcp-test-client.mjs';
import { describeArgs } from '../mcp/diagnostics.mjs';
import { importDevtoolsFromFile, importDevtoolsRecording } from '../mcp/devtools-importer.mjs';
import {
  classifyOperation,
  collectApprovalRequirements,
  consumeGrantSnapshot,
  installHostPolicy,
  mintGrant,
  prepareApprovalCheck
} from '../mcp/policy.mjs';
import {
  RECORDER_PAGE_SCRIPT,
  WorkflowRecorder,
  buildRecorderScript,
  classifyWorkflowClickRisk,
  detectRiskyStep,
  discardDraft,
  getDraft,
  listDrafts,
  routeMatchesPrefix,
  routeMatchesTemplate,
  sanitizeUrlForWorkflow,
  summarizeDraft,
  writeDraft
} from '../mcp/workflow-recorder.mjs';
import * as workflowRefs from '../mcp/workflow-refs.mjs';
import {
  createImportRef,
  createIntentRef,
  createValuesRef
} from '../mcp/workflow-refs.mjs';
import {
  computeWorkflowDigest,
  executeBrowserWorkflow,
  getCase,
  getCaseSync,
  listCases,
  saveDraftAsWorkflow,
  summarizeWorkflowForModel,
  testCaseSchema
} from '../mcp/test-cases.mjs';

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-workflow-rec-'));
const casesDir = path.join(root, 'cases');
const experienceDir = path.join(root, 'experience');
const approvalSecret = 'test-approval-secret-0123456789abcdef';
const ledgerFile = path.join(root, 'approval-ledger.json');

// ---------------------------------------------------------------------------
// 1. Unit tests: URL sanitization, DevTools importer, WorkflowRecorder CDP hooks
// ---------------------------------------------------------------------------
{
  const sanitized = sanitizeUrlForWorkflow('https://alice:pw123@shop.example.com:8443/checkout/step1?token=secret_tok#frag');
  assert.equal(sanitized.origin, 'https://shop.example.com:8443');
  assert.equal(sanitized.urlTemplate, 'https://shop.example.com:8443/checkout/step1');
  const tokenPath = sanitizeUrlForWorkflow('https://shop.example.com/auth/eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjMifQ.abc123def456/next');
  assert.equal(tokenPath.urlTemplate, 'https://shop.example.com/auth/:token/next');
  assert.equal(tokenPath.pathRedacted, true);
  assert.equal(sanitized.queryOrHashRedacted, true);
  assert.equal(tokenPath.queryOrHashRedacted, false);
  assert.throws(() => sanitizeUrlForWorkflow('javascript:alert(1)'), /INVALID_WORKFLOW_URL/);
  assert.throws(() => sanitizeUrlForWorkflow('file://server/share/a'), /INVALID_WORKFLOW_URL/);
  assert.throws(() => sanitizeUrlForWorkflow('file://localhost/tmp/a.html'), /INVALID_WORKFLOW_URL/);
  assert.equal(sanitizeUrlForWorkflow('file:///tmp/a.html').urlTemplate, 'file:///tmp/a.html');
  const site = 'https://shop.example.com';
  assert.equal(routeMatchesTemplate(site + '/order/', site + '/order'), false);
  assert.equal(routeMatchesTemplate(site + '/a//b', site + '/a/b'), false);
  assert.equal(routeMatchesTemplate(site + '/order?project=second', site + '/order'), false);
  assert.equal(routeMatchesTemplate(site + '/order#other', site + '/order'), false);
  assert.equal(routeMatchesPrefix(site + '/order/123', site + '/order/'), true);
  assert.equal(routeMatchesPrefix(site + '/order', site + '/order/'), false);
  assert.equal(routeMatchesPrefix(site + '/order/123', site + '/'), true);

  // Verify browser-side recorder script compiles cleanly, never references .value, and rejects synthetic isTrusted:false events.
  new vm.Script(RECORDER_PAGE_SCRIPT);
  assert.doesNotMatch(RECORDER_PAGE_SCRIPT, /\.value\b/);
  assert.doesNotMatch(RECORDER_PAGE_SCRIPT, /\.innerHTML\b/);
  assert.doesNotMatch(RECORDER_PAGE_SCRIPT, /\.outerHTML\b/);
  {
    const listeners = new Map();
    const emitted = [];
    const fakeBtn = {
      nodeType: 1,
      tagName: 'BUTTON',
      id: 'go-btn',
      innerText: 'Go',
      classList: [],
      getAttribute: (k) => (k === 'data-testid' ? 'go-btn' : null),
      closest: () => null,
      querySelector: () => null
    };
    const sandbox = {
      globalThis: {},
      document: {
        addEventListener: (type, fn) => listeners.set(type, fn),
        removeEventListener: (type) => listeners.delete(type),
        querySelectorAll: () => [fakeBtn],
        querySelector: () => null
      }
    };
    sandbox.globalThis = sandbox;
    sandbox.__wcuRecordEvent = (payload) => emitted.push(JSON.parse(payload));
    vm.runInNewContext(buildRecorderScript('nonce-abc'), sandbox);
    listeners.get('click')({ isTrusted: false, target: fakeBtn });
    assert.equal(emitted.length, 0, 'Synthetic isTrusted:false DOM click must be ignored');
    listeners.get('click')({ isTrusted: true, target: fakeBtn });
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].token, 'nonce-abc');
    sandbox.__wcuRecorderCleanup();
  }

  // DevTools Recorder JSON importer: strict rules, doubleClick, Enter coalescing, depth cap, non-main target, assertedEvents.
  const imported = importDevtoolsRecording({
    title: 'Checkout flow',
    steps: [
      { type: 'setViewport', width: 1280, height: 800 },
      { type: 'navigate', url: 'https://user:pass@shop.example.com/cart?session=leak#top' },
      { type: 'waitForElement', selectors: [['[data-testid="promo"]']], timeout: 2500 },
      { type: 'change', selectors: [['#promo-code'], ['aria/Promo Code']], value: 'RAW_PROMO_SECRET_999' },
      { type: 'change', selectors: [['input[name="password"]']], value: 'MY_RAW_PASSWORD_XYZ' },
      { type: 'keyDown', key: 'Enter' },
      { type: 'keyUp', key: 'Enter' },
      { type: 'doubleClick', selectors: [['[data-testid="expand"]']] },
      { type: 'click', selectors: [['aria/Submit Order[role="button"]'], ['text/Submit Order']], assertedEvents: [{ type: 'navigation', url: 'https://shop.example.com/done?order=1' }] }
    ]
  });
  const importedJson = JSON.stringify(imported);
  assert.equal(imported.source, 'devtools');
  assert.equal(imported.hasRiskySteps, true);
  assert.equal(imported.expectedOrigin, 'https://shop.example.com');
  assert.deepEqual(imported.viewport, { width: 1280, height: 800 });
  assert.ok(!importedJson.includes('RAW_PROMO_SECRET_999'));
  assert.ok(!importedJson.includes('MY_RAW_PASSWORD_XYZ'));
  assert.ok(!importedJson.includes('session=leak'));
  assert.ok(!importedJson.includes('#top'));
  assert.ok(!importedJson.includes('order=1'));
  assert.ok(!importedJson.includes('user:pass'));
  assert.equal(imported.steps.some((s) => s.type === 'set_value' && s.sensitive === true), true);
  assert.equal(imported.steps.some((s) => s.type === 'click' && s.clickCount === 2), true);
  assert.equal(imported.steps.some((s) => s.type === 'click' && s.risky === true), true);
  const enterStep = imported.steps.find((s) => s.type === 'keypress' && s.key === 'Enter');
  assert.ok(enterStep);
  assert.equal(enterStep.risky, true);
  assert.equal(enterStep.riskReason, 'enter_keypress_submit');
  assert.equal(imported.steps.filter((s) => s.type === 'keypress' && s.key === 'Enter').length, 1, 'keyDown+keyUp Enter coalesced into 1 keypress');
  assert.equal(imported.steps.at(-1).type, 'wait_for');
  assert.equal(imported.steps.at(-1).urlPrefix, 'https://shop.example.com/done');

  assert.throws(
    () =>
      importDevtoolsRecording({
        title: 'Non-Enter key rejected',
        steps: [{ type: 'keyDown', key: 'a' }]
      }),
    /WORKFLOW_IMPORT_UNSUPPORTED_STEP/
  );
  assert.throws(
    () =>
      importDevtoolsRecording({
        title: 'Modifier key rejected',
        steps: [{ type: 'keyDown', key: 'Control' }, { type: 'keyDown', key: 'Enter', ctrlKey: true }]
      }),
    /WORKFLOW_IMPORT_UNSUPPORTED_STEP/
  );
  // Reject non-primary click buttons and unimplemented waitForElement predicates (never silently downgrade):
  assert.throws(
    () => importDevtoolsRecording({ title: 'Right click', steps: [{ type: 'click', button: 'secondary', selectors: [['#btn']] }] }),
    /WORKFLOW_IMPORT_UNSUPPORTED_STEP/
  );
  assert.throws(
    () => importDevtoolsRecording({ title: 'Middle double click', steps: [{ type: 'doubleClick', button: 'auxiliary', selectors: [['#btn']] }] }),
    /WORKFLOW_IMPORT_UNSUPPORTED_STEP/
  );
  for (const extra of [{ visible: false }, { visible: true }, { count: 2 }, { operator: '>=' }, { properties: { disabled: false } }, { attributes: { role: 'button' } }]) {
    assert.throws(
      () => importDevtoolsRecording({ title: 'Wait predicate', steps: [{ type: 'waitForElement', selectors: [['#btn']], ...extra }] }),
      /WORKFLOW_IMPORT_UNSUPPORTED_STEP/
    );
  }
  assert.throws(
    () =>
      importDevtoolsRecording({
        title: 'Multi-segment chain rejected',
        steps: [{ type: 'click', selectors: [['#shadow-host', '#inner-btn']] }]
      }),
    /WORKFLOW_IMPORT/
  );
  assert.throws(() => importDevtoolsFromFile('\\\\fileserver\\share\\devtools.json'), /WORKFLOW_IMPORT_INVALID/);
  assert.throws(() => importDevtoolsFromFile('file:///C:/secret/devtools.json'), /WORKFLOW_IMPORT_INVALID/);

  assert.throws(
    () =>
      importDevtoolsRecording({
        title: 'Bad expr',
        steps: [{ type: 'waitForExpression', expression: 'window.x === 1' }]
      }),
    /WORKFLOW_IMPORT_UNSUPPORTED_STEP/
  );
  assert.throws(
    () =>
      importDevtoolsRecording({
        title: 'Bad target',
        steps: [{ type: 'click', target: 'popup-1', selectors: [['#btn']] }]
      }),
    /WORKFLOW_IMPORT_UNSUPPORTED_STEP/
  );
  assert.throws(
    () =>
      importDevtoolsRecording({
        title: 'Bad frame',
        steps: [{ type: 'click', frame: [0], selectors: [['#btn']] }]
      }),
    /WORKFLOW_IMPORT_UNSUPPORTED_FRAME/
  );
  assert.throws(
    () =>
      importDevtoolsRecording({
        title: 'Too long',
        steps: Array.from({ length: 101 }, () => ({ type: 'click', selectors: [['#btn']] }))
      }),
    /WORKFLOW_IMPORT_INVALID/
  );
  {
    let deep = { a: 1 };
    for (let i = 0; i < 40; i++) deep = { nested: deep };
    assert.throws(
      () => importDevtoolsRecording({ title: 'Too deep', steps: [{ type: 'click', selectors: [['#btn']], extra: deep }] }),
      /maximum nesting depth/
    );
  }

  // WorkflowRecorder mock BrowserLane lifecycle, guards, and CDP cleanup.
  const recorder = new WorkflowRecorder({ env: { WCU_TEST_CASE_DIR: casesDir } });
  const cdpSent = [];
  const cdpHandlers = new Set();
  const recordingFlags = [];
  const cleanups = new Map();
  const makeMockTab = (source, headless, opts = {}) => ({
    key: 't11223344',
    targetId: 'target-1',
    mainFrameId: 'frame-main',
    sessionId: 'sess-1',
    url: opts.url ?? 'https://app.example.com/form?token=abc#sec',
    title: opts.title ?? 'Demo Form',
    closed: false,
    browser: {
      source,
      headless,
      cdp: {
        send: async (method, params) => {
          cdpSent.push({ method, params });
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame-main' } } };
          if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-42' };
          if (method === 'Page.createIsolatedWorld') {
            if (opts.failIsolation) throw new Error('isolated world unsupported');
            return { executionContextId: 777 };
          }
          if (method === 'DOM.describeNode') {
            if (typeof opts.describeNode === 'function') return opts.describeNode(params);
            return { node: { backendNodeId: params?.backendNodeId ?? 1, attributes: ['type', 'text', 'name', 'promo'] } };
          }
          if (method === 'DOM.resolveNode') {
            if (typeof opts.resolveNode === 'function') return opts.resolveNode(params);
            return { object: { objectId: `mock-obj-${params?.backendNodeId ?? 1}` } };
          }
          if (method === 'Runtime.callFunctionOn') {
            if (typeof opts.callFunctionOn === 'function') return opts.callFunctionOn(params);
            if (String(params?.functionDeclaration ?? '').includes('aria-labelledby')) {
              return { result: { value: { inputType: 'text', autocomplete: '', name: 'promo', id: '', ariaLabel: '', placeholder: '' } } };
            }
            return { result: { value: null } };
          }
          if (method === 'Runtime.evaluate' && String(params.expression).includes('location.href')) {
            return {
              result: {
                value: {
                  href: opts.url ?? 'https://app.example.com/form?token=abc#sec',
                  title: opts.domTitle !== undefined ? opts.domTitle : 'Demo Form'
                }
              }
            };
          }
          return {};
        }
      }
    }
  });
  let currentTab = makeMockTab('user', false);
  let automationHook = null;
  const mockLane = {
    findTab: async () => currentTab,
    session: async () => currentTab.sessionId,
    send: async (tab, method, params) => tab.browser.cdp.send(method, params),
    onCdpEvent: (_tab, fn) => {
      cdpHandlers.add(fn);
      return () => cdpHandlers.delete(fn);
    },
    setRecordingActive: (tabKey, active) => recordingFlags.push({ tabKey, active }),
    registerRecordingCleanup: (tabKey, fn) => cleanups.set(tabKey, fn),
    setRecordingAutomationHook: (_tabKey, fn) => { automationHook = fn; }
  };

  await assert.rejects(() => recorder.start({ lane: mockLane, browserTab: 't11223344' }), /WCU_POLICY_DENIED/);
  currentTab = makeMockTab('agent', true);
  await assert.rejects(
    () => recorder.start({ lane: mockLane, browserTab: 't11223344' }),
    /WORKFLOW_RECORDING_REQUIRES_VISIBLE_BROWSER/
  );

  // Fail closed with WORKFLOW_ISOLATION_UNAVAILABLE (NO main-world fallback!) when Page.createIsolatedWorld fails:
  currentTab = makeMockTab('agent', false, { failIsolation: true });
  cdpSent.length = 0;
  await assert.rejects(
    () => recorder.start({ lane: mockLane, browserTab: 't11223344' }),
    /WORKFLOW_ISOLATION_UNAVAILABLE/
  );
  assert.equal(
    cdpSent.some((c) => c.method === 'Runtime.evaluate' && String(c.params?.expression).includes('__wcuRecorderInstalled') && !c.params?.contextId),
    false,
    'Must NEVER fall back to main-world Runtime.evaluate'
  );

  // Empty <title> falls back to safe default and NEVER leaks raw tab.title containing ?token=SECRET#frag:
  cdpSent.length = 0;
  currentTab = makeMockTab('agent', false, {
    url: 'https://app.example.com/reset/abcdef0123456789abcdef0123456789?token=LEAKED_RESET_SECRET#frag99',
    title: 'app.example.com/reset/abcdef0123456789abcdef0123456789?token=LEAKED_RESET_SECRET',
    domTitle: ''
  });
  const secretUrlStart = await recorder.start({ lane: mockLane, browserTab: 't11223344' });
  const { draft: secretTitleDraft } = await recorder.stop({ browserTab: 't11223344' });
  assert.equal(secretUrlStart.origin, 'https://app.example.com');
  assert.equal(secretTitleDraft.title, 'Recorded workflow');
  assert.equal(secretTitleDraft.expectedTitleHint, undefined);
  assert.ok(!JSON.stringify(secretTitleDraft).includes('LEAKED_RESET_SECRET'));
  assert.ok(!JSON.stringify(secretTitleDraft).includes('abcdef0123456789'));

  // Full isolated-world recording + subframe rejection + suppressAutoEvents + click->navigation wait_for:
  cdpSent.length = 0;
  recordingFlags.length = 0;
  currentTab = makeMockTab('agent', false);
  const started = await recorder.start({ lane: mockLane, browserTab: 't11223344', name: 'Login Demo' });
  assert.equal(started.recording, true);
  assert.equal(started.origin, 'https://app.example.com');
  assert.deepEqual(recordingFlags, [{ tabKey: 't11223344', active: true }]);
  assert.ok(cdpSent.some((c) => c.method === 'Runtime.addBinding' && c.params.name === '__wcuRecordEvent' && c.params.executionContextName?.startsWith('wcu_recorder_')));
  assert.ok(cdpSent.some((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument' && c.params.worldName?.startsWith('wcu_recorder_')));
  assert.ok(cdpSent.some((c) => c.method === 'Page.createIsolatedWorld' && c.params.worldName?.startsWith('wcu_recorder_')));
  const isolatedEval = cdpSent.find((c) => c.method === 'Runtime.evaluate' && c.params.contextId === 777 && String(c.params.expression).includes('__wcuRecorderInstalled'));
  assert.ok(isolatedEval);
  const tokenMatch = /const TOKEN = "([^"]+)"/.exec(isolatedEval.params.expression);
  assert.ok(tokenMatch?.[1]);
  const worldMatch = /worldName/.test(JSON.stringify(cdpSent)) ? cdpSent.find((c) => c.params?.worldName)?.params.worldName : '';
  const recordToken = tokenMatch[1];

  // Subframe executionContextCreated MUST be ignored; main-frame isolated executionContextCreated is registered:
  for (const fn of cdpHandlers) {
    fn({
      method: 'Runtime.executionContextCreated',
      sessionId: 'sess-1',
      params: { context: { id: 888, name: worldMatch, auxData: { frameId: 'subframe-2', isDefault: false } } }
    });
    fn({
      method: 'Runtime.bindingCalled',
      sessionId: 'sess-1',
      params: {
        name: '__wcuRecordEvent',
        executionContextId: 888,
        payload: JSON.stringify({ kind: 'click', selector: '#spoofed-subframe', token: recordToken })
      }
    });
    fn({
      method: 'Runtime.bindingCalled',
      sessionId: 'sess-1',
      params: {
        name: '__wcuRecordEvent',
        executionContextId: 1,
        payload: JSON.stringify({ kind: 'click', selector: '#spoofed-wrong-ctx', token: recordToken })
      }
    });
    fn({
      method: 'Runtime.bindingCalled',
      sessionId: 'sess-1',
      params: {
        name: '__wcuRecordEvent',
        executionContextId: 777,
        payload: JSON.stringify({ kind: 'click', selector: '#spoofed-wrong-token', token: 'wrong-token' })
      }
    });
    // Automated tool action during recording MUST be suppressed:
    if (typeof automationHook === 'function') {
      automationHook(true);
      fn({
        method: 'Runtime.bindingCalled',
        sessionId: 'sess-1',
        params: {
          name: '__wcuRecordEvent',
          executionContextId: 777,
          payload: JSON.stringify({ kind: 'click', selector: '#automated-ignored', token: recordToken })
        }
      });
      automationHook(false);
    }
  }

  // Simulate Page.frameNavigated, valid isolated-world binding events, and popup Target.targetCreated.
  for (const fn of cdpHandlers) {
    fn({
      method: 'Page.frameNavigated',
      sessionId: 'sess-1',
      params: { frame: { url: 'https://user:pw@app.example.com/login?otp=9999#done' } }
    });
    fn({
      method: 'Runtime.bindingCalled',
      sessionId: 'sess-1',
      params: {
        name: '__wcuRecordEvent',
        executionContextId: 777,
        payload: JSON.stringify({
          token: recordToken,
          kind: 'set_value',
          tag: 'input',
          inputType: 'text',
          autocomplete: 'one-time-code',
          name: 'otp_code',
          selector: 'input[name="otp_code"]',
          fallbackSelectors: ['#otp']
        })
      }
    });
    fn({
      method: 'Runtime.bindingCalled',
      sessionId: 'sess-1',
      params: {
        name: '__wcuRecordEvent',
        executionContextId: 777,
        payload: JSON.stringify({
          token: recordToken,
          kind: 'captcha_barrier',
          selector: '.g-recaptcha'
        })
      }
    });
    fn({
      method: 'Runtime.bindingCalled',
      sessionId: 'sess-1',
      params: {
        name: '__wcuRecordEvent',
        executionContextId: 777,
        payload: JSON.stringify({
          token: recordToken,
          kind: 'click',
          tag: 'button',
          inputType: 'submit',
          selector: '[data-testid="submit-btn"]',
          fallbackSelectors: ['button[type="submit"]'],
          textHint: 'Confirm Payment',
          isSubmit: true
        })
      }
    });
    fn({
      method: 'Page.frameNavigated',
      sessionId: 'sess-1',
      params: { frame: { id: 'frame-main', url: 'https://app.example.com/receipt?id=777' } }
    });
    fn({
      method: 'Target.targetCreated',
      params: { targetInfo: { targetId: 'popup-2', openerId: 'target-1', type: 'page' } }
    });
  }

  const { draft } = await recorder.stop({ browserTab: 't11223344' });
  assert.equal(cdpHandlers.size, 0, 'CDP event listener unsubscribed on stop');
  assert.equal(recordingFlags.at(-1).active, false);
  assert.ok(cdpSent.some((c) => c.method === 'Page.removeScriptToEvaluateOnNewDocument' && c.params.identifier === 'script-42'));
  assert.ok(cdpSent.some((c) => c.method === 'Runtime.removeBinding' && c.params.name === '__wcuRecordEvent'));
  assert.ok(cdpSent.some((c) => c.method === 'Runtime.evaluate' && c.params.contextId === 777 && String(c.params.expression).includes('__wcuRecorderCleanup')));

  const draftStr = JSON.stringify(draft);
  assert.ok(!draftStr.includes('spoofed-subframe'));
  assert.ok(!draftStr.includes('spoofed-wrong-ctx'));
  assert.ok(!draftStr.includes('spoofed-wrong-token'));
  assert.ok(!draftStr.includes('automated-ignored'));
  assert.ok(!draftStr.includes('otp=9999'));
  assert.ok(!draftStr.includes('#done'));
  assert.ok(!draftStr.includes('user:pw'));
  assert.equal(draft.steps[0].urlTemplate, 'https://app.example.com/login');
  assert.equal(draft.steps[1].sensitive, true);
  assert.equal(draft.steps[2].type, 'manual_barrier');
  assert.equal(draft.steps[3].risky, true);
  assert.equal(draft.steps[4].type, 'wait_for');
  assert.equal(draft.steps[4].urlPrefix, 'https://app.example.com/receipt');
  assert.equal(draft.steps[5].type, 'manual_barrier');
  assert.equal(draft.steps[5].reason, 'POPUP_TAB_UNSUPPORTED');
  assert.equal(draft.hasManualBarriers, true);
  assert.equal(draft.hasRiskySteps, true);

  // Manual barrier halt check + signed workflowDigests/workflowSteps approval during replay:
  await writeDraft(draft, { WCU_TEST_CASE_DIR: casesDir });
  const savedBarrier = await saveDraftAsWorkflow(
    { draftId: draft.draftId, name: 'Barrier Case' },
    { WCU_TEST_CASE_DIR: casesDir }
  );
  assert.equal(savedBarrier.hasManualBarriers, true);
  const barrierDef = await getCase('Barrier Case', { WCU_TEST_CASE_DIR: casesDir });
  const barrierSync = getCaseSync('Barrier Case', { WCU_TEST_CASE_DIR: casesDir });
  assert.equal(barrierSync.digest, computeWorkflowDigest(barrierDef));
  const barrierRiskyIndices = new Set(
    barrierDef.steps.map((s, idx) => (s.risky === true ? idx : -1)).filter((idx) => idx >= 0)
  );
  const barrierGrants = {
    workflowDigests: new Map([['Barrier Case', barrierDef.digest]]),
    workflowSteps: new Map([['Barrier Case', barrierRiskyIndices]])
  };
  await assert.rejects(
    () =>
      executeBrowserWorkflow(
        { operation: 'run', name: 'Barrier Case' },
        barrierDef,
        {
          lane: mockLane,
          tab: makeMockTab('user', false),
          state: async () => ({ url: 'https://app.example.com/login', closed: false, dialog: false }),
          call: async () => ({ ok: true }),
          allowed: () => true,
          deadline: Date.now() + 10000,
          check: () => {},
          env: { WCU_TEST_CASE_DIR: casesDir },
          approvalGrants: barrierGrants
        }
      ),
    /WCU_POLICY_DENIED/
  );
  const barrierRun = await executeBrowserWorkflow(
    { operation: 'run', name: 'Barrier Case' },
    barrierDef,
    {
      lane: { ...mockLane, idFor: (t, id) => `${t.key}:${id}`, getBackendNodeForSelector: async () => ({ backendNodeId: 11, count: 1 }) },
      tab: currentTab,
      state: async () => ({ url: 'https://app.example.com/login', closed: false, dialog: false }),
      call: async () => ({ ok: true }),
      allowed: () => true,
      deadline: Date.now() + 10000,
      check: () => {},
      env: { WCU_TEST_CASE_DIR: casesDir },
      approvalGrants: barrierGrants,
      resolvedValues: { field_1: '654321' }
    }
  );
  assert.equal(barrierRun.ok, false);
  assert.equal(barrierRun.reason, 'WORKFLOW_MANUAL_BARRIER');

  // Sensitive field ALWAYS halts with WORKFLOW_MANUAL_BARRIER even when runtime values are provided:
  const sensitiveDraft = importDevtoolsRecording({
    title: 'Sensitive Barrier Only',
    steps: [{ type: 'change', selectors: [['input[name="password"]']], value: 'IGNORED' }]
  });
  sensitiveDraft.expectedOrigin = 'https://app.example.com';
  await writeDraft(sensitiveDraft, { WCU_TEST_CASE_DIR: casesDir });
  await saveDraftAsWorkflow(
    { draftId: sensitiveDraft.draftId, name: 'Sensitive Barrier Case' },
    { WCU_TEST_CASE_DIR: casesDir }
  );
  const sensitiveDef = await getCase('Sensitive Barrier Case', { WCU_TEST_CASE_DIR: casesDir });
  // Also verify inline input.values is hard-rejected on v2 executeBrowserWorkflow!
  await assert.rejects(
    () =>
      executeBrowserWorkflow(
        { operation: 'run', name: 'Sensitive Barrier Case', values: { field_1: 'INLINE_REJECTED' } },
        sensitiveDef,
        {
          lane: { ...mockLane, idFor: (t, id) => `${t.key}:${id}`, getBackendNodeForSelector: async () => ({ backendNodeId: 12, count: 1 }) },
          tab: currentTab,
          state: async () => ({ url: 'https://app.example.com/login', closed: false, dialog: false }),
          call: async () => { throw new Error('Should never dispatch set_value'); },
          allowed: () => true,
          deadline: Date.now() + 10000,
          check: () => {},
          env: { WCU_TEST_CASE_DIR: casesDir }
        }
      ),
    /INVALID_TEST_CASE/
  );
  const sensitiveRun = await executeBrowserWorkflow(
    { operation: 'run', name: 'Sensitive Barrier Case' },
    sensitiveDef,
    {
      lane: { ...mockLane, idFor: (t, id) => `${t.key}:${id}`, getBackendNodeForSelector: async () => ({ backendNodeId: 12, count: 1 }) },
      tab: currentTab,
      state: async () => ({ url: 'https://app.example.com/login', closed: false, dialog: false }),
      call: async () => { throw new Error('Should never dispatch set_value on sensitive field'); },
      allowed: () => true,
      deadline: Date.now() + 10000,
      check: () => {},
      env: { WCU_TEST_CASE_DIR: casesDir },
      policyApproved: true,
      resolvedValues: { field_1: 'SHOULD_STILL_BARRIER' }
    }
  );
  assert.equal(sensitiveRun.ok, false);
  assert.equal(sensitiveRun.reason, 'WORKFLOW_MANUAL_BARRIER');
  assert.equal(sensitiveRun.barrier, 'SENSITIVE_INPUT');

  // BROWSER_VALUE_REJECTED raw error message must NEVER leak typed runtime values:
  const errDraft = importDevtoolsRecording({
    title: 'Value Error Redaction',
    steps: [{ type: 'change', selectors: [['input[name="promo"]']], value: 'IGNORED' }]
  });
  errDraft.expectedOrigin = 'https://app.example.com';
  await writeDraft(errDraft, { WCU_TEST_CASE_DIR: casesDir });
  await saveDraftAsWorkflow(
    { draftId: errDraft.draftId, name: 'Value Error Case' },
    { WCU_TEST_CASE_DIR: casesDir }
  );
  const errDef = await getCase('Value Error Case', { WCU_TEST_CASE_DIR: casesDir });
  const errRun = await executeBrowserWorkflow(
    { operation: 'run', name: 'Value Error Case' },
    errDef,
    {
      lane: { ...mockLane, idFor: (t, id) => `${t.key}:${id}`, getBackendNodeForSelector: async () => ({ backendNodeId: 13, count: 1 }) },
      tab: currentTab,
      state: async () => ({ url: 'https://app.example.com/login', closed: false, dialog: false }),
      call: async () => { throw new Error('BROWSER_VALUE_REJECTED: field rejected MY_SUPER_SECRET_INPUT_VALUE'); },
      allowed: () => true,
      deadline: Date.now() + 10000,
      check: () => {},
      env: { WCU_TEST_CASE_DIR: casesDir },
      resolvedValues: { field_1: 'MY_SUPER_SECRET_INPUT_VALUE' }
    }
  );
  assert.equal(errRun.ok, false);
  assert.equal(errRun.reason, 'BROWSER_VALUE_REJECTED');
  assert.ok(!JSON.stringify(errRun).includes('MY_SUPER_SECRET_INPUT_VALUE'));

  // Multi-token autocomplete="billing cc-number" on live DOM halts with WORKFLOW_MANUAL_BARRIER:
  const multiTokenTab = makeMockTab('agent', false, {
    describeNode: () => ({
      node: { backendNodeId: 14, attributes: ['type', 'text', 'name', 'card', 'autocomplete', 'billing cc-number'] }
    })
  });
  const multiTokenRun = await executeBrowserWorkflow(
    { operation: 'run', name: 'Value Error Case' },
    errDef,
    {
      lane: { ...mockLane, idFor: (t, id) => `${t.key}:${id}`, getBackendNodeForSelector: async () => ({ backendNodeId: 14, count: 1 }) },
      tab: multiTokenTab,
      state: async () => ({ url: 'https://app.example.com/login', closed: false, dialog: false }),
      call: async () => { throw new Error('Should never dispatch set_value on billing cc-number'); },
      allowed: () => true,
      deadline: Date.now() + 10000,
      check: () => {},
      env: { WCU_TEST_CASE_DIR: casesDir },
      resolvedValues: { field_1: '4111111111111111' }
    }
  );
  assert.equal(multiTokenRun.ok, false);
  assert.equal(multiTokenRun.reason, 'WORKFLOW_MANUAL_BARRIER');
  assert.equal(multiTokenRun.barrier, 'SENSITIVE_INPUT');
  assert.equal(multiTokenRun.detail, 'live_sensitive_field');

  // Fail-closed when DOM.describeNode throws or returns null/unknown element info on set_value:
  for (const describeNode of [
    () => { throw new Error('DOM inspection failed'); },
    () => null,
    () => ({ node: {} })
  ]) {
    const unverifiedTab = makeMockTab('agent', false, { describeNode });
    const unverifiedRun = await executeBrowserWorkflow(
      { operation: 'run', name: 'Value Error Case' },
      errDef,
      {
        lane: { ...mockLane, idFor: (t, id) => `${t.key}:${id}`, getBackendNodeForSelector: async () => ({ backendNodeId: 15, count: 1 }) },
        tab: unverifiedTab,
        state: async () => ({ url: 'https://app.example.com/login', closed: false, dialog: false }),
        call: async () => { throw new Error('Should never dispatch set_value on unverified input'); },
        allowed: () => true,
        deadline: Date.now() + 10000,
        check: () => {},
        env: { WCU_TEST_CASE_DIR: casesDir },
        resolvedValues: { field_1: 'SHOULD_NOT_FILL' }
      }
    );
    assert.equal(unverifiedRun.ok, false);
    assert.equal(unverifiedRun.reason, 'WORKFLOW_MANUAL_BARRIER');
    assert.equal(unverifiedRun.barrier, 'SENSITIVE_INPUT');
    assert.equal(unverifiedRun.detail, 'unverified_input');
  }

  // Specific risk classifier + default-risky click classification for v2 workflows:
  assert.deepEqual(detectRiskyStep({ tag: 'button', selector: '.icon-btn' }), {
    risky: true,
    riskReason: 'unlabeled_button_click'
  });
  assert.deepEqual(detectRiskyStep({ tag: 'div', role: 'button', selector: '[data-testid="icon-btn"]' }), {
    risky: true,
    riskReason: 'unlabeled_button_click'
  });
  assert.deepEqual(detectRiskyStep({ tag: 'input', inputType: 'image', selector: '.img-btn' }), {
    risky: true,
    riskReason: 'unlabeled_button_click'
  });
  assert.deepEqual(detectRiskyStep({ tag: 'button', selector: '#search-btn', textHint: 'Search' }), { risky: false });
  assert.deepEqual(classifyWorkflowClickRisk({ tag: 'button', selector: '#search-btn', textHint: 'Search' }), {
    risky: true,
    riskReason: 'interactive_click'
  });

  const iconImport = importDevtoolsRecording({
    title: 'Icon Button Import',
    steps: [
      { type: 'click', selectors: [['button.icon-only']] },
      { type: 'click', selectors: [['button[aria-label="Search"]']] },
      { type: 'click', selectors: [['#icon-only']] }
    ]
  });
  assert.equal(iconImport.steps[0].risky, true);
  assert.equal(iconImport.steps[0].riskReason, 'unlabeled_button_click');
  assert.equal(iconImport.steps[1].risky, true);
  assert.equal(iconImport.steps[1].riskReason, 'interactive_click');
  assert.equal(iconImport.steps[2].risky, true);
  assert.equal(iconImport.steps[2].riskReason, 'interactive_click');

  // Strict field-whitelisted draft summary: ZERO page title, description, selector, or URL template leakage!
  const summaryCheck = summarizeDraft(iconImport);
  assert.equal(Object.hasOwn(summaryCheck, 'title'), false);
  assert.equal(Object.hasOwn(summaryCheck, 'description'), false);
  assert.equal(summaryCheck.steps.some((s) => Object.hasOwn(s, 'selector') || Object.hasOwn(s, 'urlTemplate') || Object.hasOwn(s, 'urlPrefix')), false);
  assert.ok(!JSON.stringify(summaryCheck).includes('Icon Button Import'));
  assert.ok(!JSON.stringify(summaryCheck).includes('button.icon-only'));

  // Public schema MUST NOT expose devtoolsJson, devtoolsPath, or valuesPath!
  assert.equal(Object.hasOwn(testCaseSchema.properties, 'devtoolsJson'), false);
  assert.equal(Object.hasOwn(testCaseSchema.properties, 'devtoolsPath'), false);
  assert.equal(Object.hasOwn(testCaseSchema.properties, 'valuesPath'), false);
  assert.ok(Object.hasOwn(testCaseSchema.properties, 'importRef'));
  assert.ok(Object.hasOwn(testCaseSchema.properties, 'valuesRef'));
  assert.ok(Object.hasOwn(testCaseSchema.properties, 'intentRef'));

  // S2 Blocker 1 full closure: #icon-only click -> real host pre-execute prompts -> Deny = 0 clicks / Approve = 1 click!
  const saveIdClickCase = async (selector, caseName) => {
    const d = importDevtoolsRecording({
      title: caseName,
      steps: [{ type: 'click', selectors: [[selector]] }]
    });
    d.expectedOrigin = 'https://app.example.com';
    await writeDraft(d, { WCU_TEST_CASE_DIR: casesDir });
    await saveDraftAsWorkflow({ draftId: d.draftId, name: caseName }, { WCU_TEST_CASE_DIR: casesDir });
    return getCase(caseName, { WCU_TEST_CASE_DIR: casesDir });
  };
  const iconOnlyDef = await saveIdClickCase('#icon-only', 'Icon Only Id Click');
  assert.equal(iconOnlyDef.risky, true);
  assert.equal(iconOnlyDef.steps[0].risky, true);
  const iconOnlyEnv = { ...process.env, WCU_TEST_CASE_DIR: casesDir };
  const iconRunArgs = { browserTab: 't11223344', testCase: { operation: 'run', name: 'Icon Only Id Click' } };
  const hostDecision = classifyOperation('windows_computer_use_batch', iconRunArgs, iconOnlyEnv);
  assert.equal(hostDecision.kind, 'ask', 'Host pre-execute MUST ask for #icon-only workflow click');
  const hostReqs = collectApprovalRequirements('windows_computer_use_batch', iconRunArgs, iconOnlyEnv);
  assert.deepEqual(hostReqs.workflowRunEntries[0]?.riskySteps, [0], 'Signed grant MUST include step 0');

  let dispatchedClicks = 0;
  const iconOnlyTab = makeMockTab('agent', false, {
    describeNode: () => ({ node: { nodeName: 'BUTTON', backendNodeId: 21, attributes: ['id', 'icon-only', 'type', 'button'] } })
  });
  // Unapproved (denied) -> WCU_APPROVAL_REQUIRED, 0 clicks:
  await assert.rejects(
    () =>
      executeBrowserWorkflow(
        { operation: 'run', name: 'Icon Only Id Click' },
        iconOnlyDef,
        {
          lane: { ...mockLane, idFor: (t, id) => `${t.key}:${id}`, getBackendNodeForSelector: async () => ({ backendNodeId: 21, count: 1 }) },
          tab: iconOnlyTab,
          state: async () => ({ url: 'https://app.example.com/login', closed: false, dialog: false }),
          call: async () => { dispatchedClicks++; return { ok: true }; },
          allowed: () => true,
          deadline: Date.now() + 10000,
          check: () => {},
          env: iconOnlyEnv
        }
      ),
    /WCU_APPROVAL_REQUIRED/
  );
  assert.equal(dispatchedClicks, 0, 'Denied #icon-only click must dispatch 0 clicks');

  // Approved via real installHostPolicy pre-execute -> execute -> mintGrant -> consumeGrantSnapshot -> 1 click!
  {
    const handlers = new Map();
    const mockCtx = {
      on: (event, fn) => { handlers.set(event, fn); return () => handlers.delete(event); },
      get: () => null
    };
    const prevDir = process.env.WCU_TEST_CASE_DIR;
    process.env.WCU_TEST_CASE_DIR = casesDir;
    try {
      installHostPolicy(mockCtx, { approvalSecret, hostPorts: [], hostPortFile: '', userTabsFile: '' });
      const execObj = { name: 'windows_computer_use_batch', arguments: { ...iconRunArgs }, agent: null };
      const preRes = await handlers.get('tools/pre-execute')(execObj, async () => ({ kind: 'allow' }));
      assert.equal(preRes.kind, 'ask', 'Real installHostPolicy pre-execute must prompt user for #icon-only click');
      let mintedToken = null;
      await handlers.get('tools/execute')(execObj, async () => {
        mintedToken = execObj.arguments._wcuApproval;
        return { ok: true };
      });
      assert.ok(mintedToken, 'Approved execute must mint signed grant');
      const consumed = consumeGrantSnapshot(mintedToken, 'windows_computer_use_batch', iconRunArgs, approvalSecret, new Map(), Date.now(), undefined, { env: iconOnlyEnv });
      assert.equal(consumed.ok, true);
      const approvedIconRes = await executeBrowserWorkflow(
        { operation: 'run', name: 'Icon Only Id Click' },
        iconOnlyDef,
        {
          lane: { ...mockLane, idFor: (t, id) => `${t.key}:${id}`, getBackendNodeForSelector: async () => ({ backendNodeId: 21, count: 1 }) },
          tab: iconOnlyTab,
          state: async () => ({ url: 'https://app.example.com/login', closed: false, dialog: false }),
          call: async () => { dispatchedClicks++; return { ok: true }; },
          allowed: () => true,
          deadline: Date.now() + 10000,
          check: () => {},
          env: iconOnlyEnv,
          approvalGrants: consumed.grants
        }
      );
      assert.equal(approvedIconRes.ok, true);
      assert.equal(dispatchedClicks, 1, 'Approved #icon-only click must dispatch exactly 1 click');
    } finally {
      if (prevDir === undefined) delete process.env.WCU_TEST_CASE_DIR;
      else process.env.WCU_TEST_CASE_DIR = prevDir;
    }
  }

  // Defense-in-depth: legacy/hand-edited risky:false click with [aria-label="Next"] targeting a real submit button
  // MUST NOT skip live DOM inspection and MUST halt cleanly with WORKFLOW_MANUAL_BARRIER (0 clicks, no deadlock loop)!
  {
    let labeledClicks = 0;
    const legacyLabeledDef = {
      version: 2,
      kind: 'browser_workflow',
      name: 'Legacy Labeled Submit',
      source: 'devtools',
      target: { kind: 'browser', origin: 'https://app.example.com' },
      parameters: [],
      risky: false,
      hasRiskySteps: false,
      hasManualBarriers: false,
      steps: [{ type: 'click', selector: 'button[aria-label="Next"]', textHint: 'Next', risky: false }]
    };
    legacyLabeledDef.digest = computeWorkflowDigest(legacyLabeledDef);
    const submitTargetTab = makeMockTab('agent', false, {
      describeNode: () => ({
        node: {
          nodeName: 'BUTTON',
          backendNodeId: 25,
          attributes: ['aria-label', 'Next', 'type', 'submit'],
          children: [{ nodeType: 3, nodeValue: 'Next' }]
        }
      })
    });
    const labeledBarrier = await executeBrowserWorkflow(
      { operation: 'run', name: 'Legacy Labeled Submit' },
      legacyLabeledDef,
      {
        lane: { ...mockLane, idFor: (t, id) => `${t.key}:${id}`, getBackendNodeForSelector: async () => ({ backendNodeId: 25, count: 1 }) },
        tab: submitTargetTab,
        state: async () => ({ url: 'https://app.example.com/form', closed: false, dialog: false }),
        call: async () => { labeledClicks++; return { ok: true }; },
        allowed: () => true,
        deadline: Date.now() + 10000,
        check: () => {},
        env: iconOnlyEnv
      }
    );
    assert.equal(labeledBarrier.ok, false);
    assert.equal(labeledBarrier.reason, 'WORKFLOW_MANUAL_BARRIER');
    assert.equal(labeledBarrier.barrier, 'UNAPPROVED_RISKY_CLICK');
    assert.equal(labeledBarrier.detail, 'submit_button');
    assert.equal(labeledClicks, 0, 'Labeled submit button with risky:false must NEVER bypass live inspection');

    // Unverified DOM on legacy risky:false click also halts cleanly with WORKFLOW_MANUAL_BARRIER (0 clicks):
    const unverifiedLegacyTab = makeMockTab('agent', false, {
      describeNode: () => { throw new Error('DOM.describeNode failed'); }
    });
    const unverifiedLegacyRes = await executeBrowserWorkflow(
      { operation: 'run', name: 'Legacy Labeled Submit' },
      legacyLabeledDef,
      {
        lane: { ...mockLane, idFor: (t, id) => `${t.key}:${id}`, getBackendNodeForSelector: async () => ({ backendNodeId: 26, count: 1 }) },
        tab: unverifiedLegacyTab,
        state: async () => ({ url: 'https://app.example.com/form', closed: false, dialog: false }),
        call: async () => { labeledClicks++; return { ok: true }; },
        allowed: () => true,
        deadline: Date.now() + 10000,
        check: () => {},
        env: iconOnlyEnv
      }
    );
    assert.equal(unverifiedLegacyRes.ok, false);
    assert.equal(unverifiedLegacyRes.reason, 'WORKFLOW_MANUAL_BARRIER');
    assert.equal(unverifiedLegacyRes.detail, 'unverified_click_target');
    assert.equal(labeledClicks, 0);

    // Round 3 P1 fail-closed fault injection: DOM.describeNode gives type=text + aria-labelledby=code-label,
    // DOM.resolveNode succeeds, Runtime.callFunctionOn throws (or returns exception / empty resolveNode) ->
    // MUST return unverified_input (0 set_value dispatched), while normal input still succeeds!
    const ariaLabelledDraft = importDevtoolsRecording({
      title: 'Aria Labelled Input Fault Injection',
      steps: [
        { type: 'navigate', url: 'https://app.example.com/form' },
        { type: 'change', selectors: [['#code-input']], value: 'IGNORED' }
      ]
    });
    await writeDraft(ariaLabelledDraft, { WCU_TEST_CASE_DIR: casesDir });
    await saveDraftAsWorkflow({ draftId: ariaLabelledDraft.draftId, name: 'Aria Labelled Input Case' }, { WCU_TEST_CASE_DIR: casesDir });
    const ariaLabelledDef = await getCase('Aria Labelled Input Case', { WCU_TEST_CASE_DIR: casesDir });
    for (const fault of [
      {
        label: 'Runtime.callFunctionOn throws',
        tabOpts: {
          url: 'https://app.example.com/form',
          describeNode: () => ({ node: { backendNodeId: 33, attributes: ['type', 'text', 'id', 'code-input', 'aria-labelledby', 'code-label'] } }),
          resolveNode: () => ({ object: { objectId: 'obj-code-33' } }),
          callFunctionOn: () => { throw new Error('Runtime.callFunctionOn failed'); }
        }
      },
      {
        label: 'Runtime.callFunctionOn exceptionDetails',
        tabOpts: {
          url: 'https://app.example.com/form',
          describeNode: () => ({ node: { backendNodeId: 33, attributes: ['type', 'text', 'id', 'code-input', 'aria-labelledby', 'code-label'] } }),
          resolveNode: () => ({ object: { objectId: 'obj-code-33' } }),
          callFunctionOn: () => ({ exceptionDetails: { text: 'Uncaught Error' } })
        }
      },
      {
        label: 'DOM.resolveNode returns no objectId',
        tabOpts: {
          url: 'https://app.example.com/form',
          describeNode: () => ({ node: { backendNodeId: 33, attributes: ['type', 'text', 'id', 'code-input', 'aria-labelledby', 'code-label'] } }),
          resolveNode: () => ({})
        }
      }
    ]) {
      let dispatchedSetValues = 0;
      const faultTab = makeMockTab('agent', false, fault.tabOpts);
      const faultRes = await executeBrowserWorkflow(
        { operation: 'run', name: 'Aria Labelled Input Case' },
        ariaLabelledDef,
        {
          lane: { ...mockLane, idFor: (t, id) => `${t.key}:${id}`, getBackendNodeForSelector: async () => ({ backendNodeId: 33, count: 1 }) },
          tab: faultTab,
          state: async () => ({ url: 'https://app.example.com/form', closed: false, dialog: false }),
          call: async (act, input) => {
            if (act === 'set_value' && !String(input?.elementId).endsWith(':address')) dispatchedSetValues++;
            return { ok: true };
          },
          allowed: () => true,
          deadline: Date.now() + 10000,
          check: () => {},
          env: iconOnlyEnv,
          resolvedValues: { field_1: 'SHOULD_NOT_WRITE' }
        }
      );
      assert.equal(faultRes.ok, false, `${fault.label} must fail closed`);
      assert.equal(faultRes.reason, 'WORKFLOW_MANUAL_BARRIER');
      assert.equal(faultRes.barrier, 'SENSITIVE_INPUT');
      assert.equal(faultRes.detail, 'unverified_input');
      assert.equal(dispatchedSetValues, 0, `${fault.label} must dispatch 0 set_value calls`);
    }
    // Positive control: normal input with valid DOM.resolveNode + Runtime.callFunctionOn succeeds:
    let normalSetValues = 0;
    const normalInputTab = makeMockTab('agent', false, { url: 'https://app.example.com/form' });
    const normalRes = await executeBrowserWorkflow(
      { operation: 'run', name: 'Aria Labelled Input Case' },
      ariaLabelledDef,
      {
        lane: { ...mockLane, idFor: (t, id) => `${t.key}:${id}`, getBackendNodeForSelector: async () => ({ backendNodeId: 33, count: 1 }) },
        tab: normalInputTab,
        state: async () => ({ url: 'https://app.example.com/form', closed: false, dialog: false }),
        call: async (act, input) => {
          if (act === 'set_value' && !String(input?.elementId).endsWith(':address')) normalSetValues++;
          return { ok: true };
        },
        allowed: () => true,
        deadline: Date.now() + 10000,
        check: () => {},
        env: iconOnlyEnv,
        resolvedValues: { field_1: 'benign_val' }
      }
    );
    assert.equal(normalRes.ok, true);
    assert.equal(normalSetValues, 1);
  }

  // S1 single-read pre-approval check: display prompt and gated snapshot come from ONE single resolution pass!
  {
    let statCalls = 0;
    const fakeUploadPath = path.join(root, 's1-upload.txt');
    await writeFile(fakeUploadPath, 'hello', 'utf8');
    const singlePass = prepareApprovalCheck(
      'windows_computer_use_set_value',
      { elementId: 't1:42', value: fakeUploadPath },
      {
        env: process.env,
        inWsl: false,
        browserFs: 'win32',
        stat: (p) => {
          statCalls++;
          return { isFile: () => p === fakeUploadPath, dev: 1, ino: 100, size: 5, mtimeMs: 1234 };
        },
        realpath: (p) => p
      }
    );
    assert.equal(singlePass.decision.kind, 'ask');
    assert.equal(singlePass.reqs.uploadEntries.length, 1);
    assert.equal(statCalls, 2, 'Single prepareApprovalCheck should stat only once in existingLocalFile + once in resolveUploadTarget (no double pass)');
  }

  // P1-3: Unverified HTTP workflow minting route is NOT exported/exposed in 0.6.9; saveDraftAsWorkflow reuses verified snapshot!
  assert.equal('createWorkflowLocalHandler' in workflowRefs, false, 'HTTP workflow handler must not be exposed in 0.6.9');
  assert.equal('WORKFLOW_ROUTE' in workflowRefs, false);
  {
    const snapDraft = importDevtoolsRecording({
      title: 'Single Snapshot Save',
      steps: [{ type: 'navigate', url: 'https://app.example.com/snap-original' }]
    });
    await writeDraft(snapDraft, { WCU_TEST_CASE_DIR: casesDir });
    // Mutate disk draft after verification to confirm saveDraftAsWorkflow uses the preloaded verified snapshot:
    const mutatedDisk = structuredClone(snapDraft);
    mutatedDisk.steps[0].urlTemplate = 'https://app.example.com/tampered-after-verify';
    await writeDraft(mutatedDisk, { WCU_TEST_CASE_DIR: casesDir });
    await saveDraftAsWorkflow({ draftId: snapDraft.draftId, name: 'Verified Snapshot Case' }, { WCU_TEST_CASE_DIR: casesDir }, snapDraft);
    const savedSnapDef = await getCase('Verified Snapshot Case', { WCU_TEST_CASE_DIR: casesDir });
    assert.equal(savedSnapDef.steps[0].urlTemplate, 'https://app.example.com/snap-original', 'saveDraftAsWorkflow must persist the preloaded verified snapshot, not a re-read mutated file');
  }

  // P1-1: Same-origin wrong route after navigate, prefix collision (/intended vs /intended-evil), and conflicting selectors -> 0 clicks!
  {
    // (a) Same-origin wrong route after navigate: navigate expects /intended, page actually sits at /different -> 0 clicks!
    const routeDraft = importDevtoolsRecording({
      title: 'Route Guard Check',
      steps: [
        { type: 'navigate', url: 'https://app.example.com/intended' },
        { type: 'click', selectors: [['#confirm-btn']] }
      ]
    });
    await writeDraft(routeDraft, { WCU_TEST_CASE_DIR: casesDir });
    await saveDraftAsWorkflow({ draftId: routeDraft.draftId, name: 'Same Origin Wrong Route' }, { WCU_TEST_CASE_DIR: casesDir });
    const routeDef = await getCase('Same Origin Wrong Route', { WCU_TEST_CASE_DIR: casesDir });
    const routeGrant = {
      workflowDigests: new Map([['Same Origin Wrong Route', routeDef.digest]]),
      workflowSteps: new Map([['Same Origin Wrong Route', new Set([1])]])
    };
    let wrongRouteClicks = 0;
    const wrongRouteRes = await executeBrowserWorkflow(
      { operation: 'run', name: 'Same Origin Wrong Route' },
      routeDef,
      {
        lane: { ...mockLane, idFor: (t, id) => `${t.key}:${id}`, getBackendNodeForSelector: async () => ({ backendNodeId: 50, count: 1 }) },
        tab: currentTab,
        state: async () => ({ url: 'https://app.example.com/different', closed: false, dialog: false }),
        call: async (action) => {
          if (action === 'click') wrongRouteClicks++;
          return { ok: true };
        },
        allowed: () => true,
        deadline: Date.now() + 10000,
        check: () => {},
        env: iconOnlyEnv,
        approvalGrants: routeGrant
      }
    );
    assert.equal(wrongRouteRes.ok, false);
    assert.equal(wrongRouteRes.reason, 'WORKFLOW_PAGE_DRIFT');
    assert.equal(wrongRouteClicks, 0, 'Same-origin wrong route (/different vs /intended) must dispatch 0 clicks even with valid grant');

    const start = 'https://app.example.com/intended';
    const crossSite = 'https://other.example.com/continue';
    const crossSiteSteps = importDevtoolsRecording({
      title: 'Cross-site navigation',
      steps: [
        { type: 'navigate', url: start },
        { type: 'click', selectors: [['#follow']], assertedEvents: [{ type: 'navigation', url: crossSite }] },
        { type: 'click', selectors: [['#finish']] }
      ]
    }).steps;
    const replayFixture = async (steps, { afterClick, afterLookup } = {}) => {
      const def = { ...routeDef, steps };
      def.digest = computeWorkflowDigest(def);
      let currentUrl = start;
      const actions = [];
      const result = await executeBrowserWorkflow(
        { operation: 'run', name: def.name },
        def,
        {
          lane: {
            ...mockLane,
            getBackendNodeForSelector: async () => {
              if (afterLookup) currentUrl = afterLookup;
              return { backendNodeId: 50, count: 1 };
            }
          },
          tab: currentTab,
          state: async () => ({ url: currentUrl, closed: false, dialog: false }),
          call: async (action, input) => {
            actions.push(action);
            if (action === 'set_value') currentUrl = input.value;
            if (action === 'click' && afterClick) currentUrl = afterClick;
            return { ok: true };
          },
          allowed: () => true,
          deadline: Date.now() + 2000,
          check: () => {},
          env: iconOnlyEnv,
          approvalGrants: {
            workflowDigests: new Map([[def.name, def.digest]]),
            workflowSteps: new Map([[def.name, new Set(steps.flatMap((step, index) => step.risky ? [index] : []))]])
          }
        }
      );
      return { result, actions };
    };
    const crossSiteReplay = await replayFixture(crossSiteSteps, { afterClick: crossSite });
    assert.equal(crossSiteReplay.result.ok, true, 'The expected destination may already be loaded before wait_for');
    assert.deepEqual(crossSiteReplay.actions, ['set_value', 'click', 'click']);
    const unexpectedSite = await replayFixture(crossSiteSteps, { afterClick: 'https://elsewhere.example.com/continue' });
    assert.equal(unexpectedSite.result.reason, 'WORKFLOW_PAGE_DRIFT');
    assert.deepEqual(unexpectedSite.actions, ['set_value', 'click']);
    const changedDuringLookup = await replayFixture(routeDef.steps, { afterLookup: start + '/' });
    assert.equal(changedDuringLookup.result.reason, 'WORKFLOW_PAGE_DRIFT');
    assert.deepEqual(changedDuringLookup.actions, ['set_value']);
    const privateSteps = importDevtoolsRecording({
      title: 'Private path',
      steps: [{ type: 'navigate', url: 'https://app.example.com/reset/synthetic-private-path' }]
    }).steps;
    const privateReplay = await replayFixture(privateSteps);
    assert.equal(privateReplay.result.reason, 'WORKFLOW_MANUAL_BARRIER');
    assert.equal(privateReplay.result.barrier, 'REDACTED_NAVIGATION_URL');
    assert.deepEqual(privateReplay.actions, []);
    const privateAction = await replayFixture([
      { type: 'click', selector: '#record', risky: true, expectedRoute: privateSteps[0].urlTemplate }
    ]);
    assert.equal(privateAction.result.barrier, 'REDACTED_ACTION_ROUTE');
    assert.deepEqual(privateAction.actions, []);

    // (b) Segment prefix collision: wait_for urlPrefix=/intended must NOT match /intended-evil (0 clicks)!
    const prefixDraft = importDevtoolsRecording({
      title: 'Prefix Collision Check',
      steps: [
        { type: 'click', selectors: [['#go']], assertedEvents: [{ type: 'navigation', url: 'https://app.example.com/intended' }] },
        { type: 'click', selectors: [['#final-btn']] }
      ]
    });
    prefixDraft.expectedOrigin = 'https://app.example.com';
    prefixDraft.expectedRoute = 'https://app.example.com/start';
    prefixDraft.steps[0].expectedRoute = 'https://app.example.com/start';
    prefixDraft.steps[1].timeoutMs = 200;
    await writeDraft(prefixDraft, { WCU_TEST_CASE_DIR: casesDir });
    await saveDraftAsWorkflow({ draftId: prefixDraft.draftId, name: 'Prefix Collision Case' }, { WCU_TEST_CASE_DIR: casesDir });
    const prefixDef = await getCase('Prefix Collision Case', { WCU_TEST_CASE_DIR: casesDir });
    const prefixGrant = {
      workflowDigests: new Map([['Prefix Collision Case', prefixDef.digest]]),
      workflowSteps: new Map([['Prefix Collision Case', new Set([0, 2])]])
    };
    let currentMockUrl = 'https://app.example.com/start';
    let finalClicks = 0;
    const prefixRes = await executeBrowserWorkflow(
      { operation: 'run', name: 'Prefix Collision Case' },
      prefixDef,
      {
        lane: { ...mockLane, idFor: (t, id) => `${t.key}:${id}`, getBackendNodeForSelector: async () => ({ backendNodeId: 51, count: 1 }) },
        tab: currentTab,
        state: async () => ({ url: currentMockUrl, closed: false, dialog: false }),
        call: async (action) => {
          if (action === 'click') {
            if (currentMockUrl === 'https://app.example.com/start') currentMockUrl = 'https://app.example.com/intended-evil';
            else finalClicks++;
          }
          return { ok: true };
        },
        allowed: () => true,
        deadline: Date.now() + 10000,
        check: () => {},
        env: iconOnlyEnv,
        approvalGrants: prefixGrant
      }
    );
    assert.equal(prefixRes.ok, false);
    assert.equal(prefixRes.reason, 'WORKFLOW_WAIT_TIMEOUT', '/intended-evil must NOT match urlPrefix /intended');
    assert.equal(finalClicks, 0);

    // (c) Conflicting multi-candidate selectors pointing to DIFFERENT nodes -> WORKFLOW_TARGET_NOT_FOUND (conflicting:true), 0 clicks, NO selector leaked!
    const conflictDraft = importDevtoolsRecording({
      title: 'Conflict Selector Check',
      steps: [{ type: 'click', selectors: [['#btn-a'], ['[aria-label="SYNTH_PRIV_MARKER_7391"]']] }]
    });
    conflictDraft.expectedOrigin = 'https://app.example.com';
    conflictDraft.expectedRoute = 'https://app.example.com/intended';
    await writeDraft(conflictDraft, { WCU_TEST_CASE_DIR: casesDir });
    await saveDraftAsWorkflow({ draftId: conflictDraft.draftId, name: 'Conflict Selector Case' }, { WCU_TEST_CASE_DIR: casesDir });
    const conflictDef = await getCase('Conflict Selector Case', { WCU_TEST_CASE_DIR: casesDir });
    const conflictGrant = {
      workflowDigests: new Map([['Conflict Selector Case', conflictDef.digest]]),
      workflowSteps: new Map([['Conflict Selector Case', new Set([0])]])
    };
    let conflictClicks = 0;
    const conflictRes = await executeBrowserWorkflow(
      { operation: 'run', name: 'Conflict Selector Case' },
      conflictDef,
      {
        lane: {
          ...mockLane,
          idFor: (t, id) => `${t.key}:${id}`,
          getBackendNodeForSelector: async (_t, sel) => (sel === '#btn-a' ? { backendNodeId: 101, count: 1 } : { backendNodeId: 102, count: 1 })
        },
        tab: currentTab,
        state: async () => ({ url: 'https://app.example.com/intended', closed: false, dialog: false }),
        call: async () => { conflictClicks++; return { ok: true }; },
        allowed: () => true,
        deadline: Date.now() + 10000,
        check: () => {},
        env: iconOnlyEnv,
        approvalGrants: conflictGrant
      }
    );
    assert.equal(conflictRes.ok, false);
    assert.equal(conflictRes.reason, 'WORKFLOW_TARGET_NOT_FOUND');
    assert.equal(conflictRes.conflicting, true);
    assert.equal(conflictRes.distinctMatches, 2);
    assert.equal(Object.hasOwn(conflictRes, 'selector'), false, 'WORKFLOW_TARGET_NOT_FOUND must NEVER return step.selector to model');
    assert.equal(conflictClicks, 0);
  }

  // P1-2: Unified synthetic private marker assertion across encoded URLs, recorder, importer, draft summary, show, missing target, and diagnostics!
  {
    const MARK = 'SYNTH_PRIV_MARKER_7391';
    // Encoded URL path segment normalization: /%72eset/<MARK> -> /reset/:token
    const encodedReset = sanitizeUrlForWorkflow(`https://app.example.com/%72eset/${MARK}`);
    assert.equal(encodedReset.urlTemplate, 'https://app.example.com/reset/:token');
    assert.equal(encodedReset.pathRedacted, true);
    assert.ok(!encodedReset.urlTemplate.includes(MARK));
    assert.throws(() => sanitizeUrlForWorkflow(`https://app.example.com/%2572eset/${MARK}`), /INVALID_WORKFLOW_URL/);
    assert.throws(() => sanitizeUrlForWorkflow('https://app.example.com/a/%2e%2e/admin'), /INVALID_WORKFLOW_URL/);
    assert.throws(() => sanitizeUrlForWorkflow('https://app.example.com/%ZZbad'), /INVALID_WORKFLOW_URL/);

    // Recorder never leaks title on start(), neutralizes parameter keys to field_1, and turns unsafe encoded navigation into manual_barrier:
    const privRecorder = new WorkflowRecorder({ env: { WCU_TEST_CASE_DIR: casesDir } });
    const privTab = makeMockTab('agent', false, { url: 'https://app.example.com/form', domTitle: `Private ${MARK}` });
    const privStart = await privRecorder.start({ lane: { ...mockLane, findTab: async () => privTab }, browserTab: 't11223344' });
    assert.equal(Object.hasOwn(privStart, 'title'), false, 'start_record must NOT echo page title to model');
    assert.ok(!JSON.stringify(privStart).includes(MARK));
    const privToken = /const TOKEN = "([^"]+)"/.exec(
      cdpSent.filter((c) => c.method === 'Runtime.evaluate' && String(c.params?.expression).includes('const TOKEN')).at(-1).params.expression
    )[1];
    for (const fn of cdpHandlers) {
      fn({
        method: 'Runtime.bindingCalled',
        sessionId: 'sess-1',
        params: {
          name: '__wcuRecordEvent',
          executionContextId: 777,
          payload: JSON.stringify({
            token: privToken,
            kind: 'set_value',
            tag: 'input',
            inputType: 'text',
            ariaLabel: MARK,
            placeholder: MARK,
            name: MARK,
            selector: `[aria-label="${MARK}"]`
          })
        }
      });
      fn({
        method: 'Page.frameNavigated',
        sessionId: 'sess-1',
        params: { frame: { url: `https://app.example.com/%2572eset/${MARK}` } }
      });
    }
    const { draft: privDraft } = await privRecorder.stop({ browserTab: 't11223344' });
    assert.equal(privDraft.steps[0].inputKey, 'field_1', 'Parameter key must be neutral field_1, never derived from page aria-label/placeholder');
    assert.equal(privDraft.steps[1].type, 'manual_barrier');
    assert.equal(privDraft.steps[1].reason, 'UNSAFE_NAVIGATION_URL');
    const privSummary = summarizeDraft(privDraft);
    assert.ok(!JSON.stringify(privSummary).includes(MARK), 'summarizeDraft must NOT leak synthetic marker');

    // Target not found with private ARIA selector must NOT leak selector or MARK:
    const missDraft = importDevtoolsRecording({
      title: `Title ${MARK}`,
      steps: [
        { type: 'navigate', url: 'https://app.example.com/form' },
        { type: 'change', selectors: [[`aria/${MARK}`]], value: 'DISCARDED' },
        { type: 'click', selectors: [[`aria/${MARK}[role="button"]`]] }
      ]
    });
    assert.equal(missDraft.steps[1].inputKey, 'field_1');
    assert.ok(!JSON.stringify(summarizeDraft(missDraft)).includes(MARK));
    await writeDraft(missDraft, { WCU_TEST_CASE_DIR: casesDir });
    await saveDraftAsWorkflow({ draftId: missDraft.draftId, name: 'Private Marker Case' }, { WCU_TEST_CASE_DIR: casesDir });
    const missDef = await getCase('Private Marker Case', { WCU_TEST_CASE_DIR: casesDir });
    assert.ok(!JSON.stringify(summarizeWorkflowForModel(missDef)).includes(MARK), 'show v2 must NOT leak synthetic marker');
    const missGrant = {
      workflowDigests: new Map([['Private Marker Case', missDef.digest]]),
      workflowSteps: new Map([['Private Marker Case', new Set([2])]])
    };
    const missRes = await executeBrowserWorkflow(
      { operation: 'run', name: 'Private Marker Case' },
      missDef,
      {
        lane: { ...mockLane, idFor: (t, id) => `${t.key}:${id}`, getBackendNodeForSelector: async () => ({ count: 0 }) },
        tab: currentTab,
        state: async () => ({ url: 'https://app.example.com/form', closed: false, dialog: false }),
        call: async () => ({ ok: true }),
        allowed: () => true,
        deadline: Date.now() + 10000,
        check: () => {},
        env: iconOnlyEnv,
        approvalGrants: missGrant,
        resolvedValues: { field_1: 'ok' }
      }
    );
    assert.equal(missRes.ok, false);
    assert.equal(missRes.reason, 'WORKFLOW_TARGET_NOT_FOUND');
    assert.equal(Object.hasOwn(missRes, 'selector'), false);
    assert.ok(!JSON.stringify(missRes).includes(MARK), 'WORKFLOW_TARGET_NOT_FOUND must NOT leak synthetic marker');
  }

  // Concurrent WorkflowRecorder.stop() calls MUST yield one single draftId (no duplicate drafts)
  // and Page.navigatedWithinDocument transitions MUST update route/query-redaction state:
  {
    const concRec = new WorkflowRecorder({ env: { WCU_TEST_CASE_DIR: casesDir } });
    const concTab = makeMockTab('agent', false, { url: 'https://app.example.com/spa' });
    await concRec.start({ lane: { ...mockLane, findTab: async () => concTab }, browserTab: 't11223344' });
    const spaToken = /const TOKEN = "([^"]+)"/.exec(
      cdpSent.filter((c) => c.method === 'Runtime.evaluate' && String(c.params?.expression).includes('const TOKEN')).at(-1).params.expression
    )[1];
    for (const fn of cdpHandlers) {
      fn({
        method: 'Page.navigatedWithinDocument',
        sessionId: 'sess-1',
        params: { frameId: 'frame-main', url: 'https://app.example.com/spa/items?project=first' }
      });
      fn({
        method: 'Runtime.bindingCalled',
        sessionId: 'sess-1',
        params: {
          name: '__wcuRecordEvent',
          executionContextId: 777,
          payload: JSON.stringify({ token: spaToken, kind: 'click', tag: 'button', selector: '#delete-item' })
        }
      });
    }
    const [stopA, stopB] = await Promise.all([
      concRec.stop({ browserTab: 't11223344' }),
      concRec.stop({ browserTab: 't11223344' })
    ]);
    assert.equal(stopA.draft.draftId, stopB.draft.draftId, 'Concurrent stop() calls must share one draftId');
    assert.equal(stopA.draft.steps[0].type, 'navigate');
    assert.equal(stopA.draft.steps[0].urlTemplate, 'https://app.example.com/spa/items');
    assert.equal(stopA.draft.steps[0].queryOrHashRedacted, true);
    assert.equal(stopA.draft.steps[1].type, 'click');
    assert.equal(stopA.draft.steps[1].expectedRoute, 'https://app.example.com/spa/items');
    assert.equal(stopA.draft.steps[1].queryOrHashRedacted, true);
    assert.ok(!JSON.stringify(stopA.draft).includes('project=first'));
  }

  // Diagnostics redaction checks (including importRef, valuesRef, intentRef, plus legacy keys):
  const redacted = describeArgs({
    testCase: {
      operation: 'import_devtools',
      draftId: 'draft-secret-id-1234',
      importRef: 'wcu-ref-0123456789abcdef0123456789abcdef',
      valuesRef: 'wcu-ref-fedcba9876543210fedcba9876543210',
      intentRef: 'wcu-ref-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      devtoolsPath: 'C:\\secret\\devtools.json',
      valuesPath: 'C:\\secret\\values.json',
      devtoolsJson: { title: 'Login', steps: [{ type: 'change', value: 'SecretPass123!' }] },
      values: { otp_code: '654321', pin: '998877' }
    }
  });
  const redactedText = JSON.stringify(redacted);
  assert.ok(!redactedText.includes('SecretPass123!'));
  assert.ok(!redactedText.includes('654321'));
  assert.ok(!redactedText.includes('998877'));
  assert.ok(!redactedText.includes('draft-secret-id-1234'));
  assert.ok(!redactedText.includes('wcu-ref-012345'));
  assert.ok(!redactedText.includes('devtools.json'));
  assert.ok(!redactedText.includes('values.json'));
  assert.equal(redacted.testCase.values, '<test inputs omitted>');
  assert.equal(redacted.testCase.devtoolsJson, '<devtools json omitted>');
  assert.equal(redacted.testCase.devtoolsPath, '<devtools path omitted>');
  assert.equal(redacted.testCase.valuesPath, '<values path omitted>');
  assert.equal(redacted.testCase.draftId, '<draftId omitted>');
  assert.equal(redacted.testCase.importRef, '<workflow ref omitted>');
  assert.equal(redacted.testCase.valuesRef, '<workflow ref omitted>');
  assert.equal(redacted.testCase.intentRef, '<workflow ref omitted>');
}

// ---------------------------------------------------------------------------
// 2. End-to-End MCP Server + Real Headless Chromium Workflow Lifecycle & Replay
// ---------------------------------------------------------------------------
let submissions = [];
const site = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/submit') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      submissions.push(JSON.parse(body));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }
  if (req.url?.startsWith('/other-origin')) {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end('<title>Other</title><h1>Other page</h1>');
    return;
  }
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(`
    <title>Workflow Checkout Fixture</title>
    <main>
      <label>Username <input data-testid="user-input" name="username" type="text"></label>
      <label>Coupon <input data-testid="coupon-input" name="coupon" type="text"></label>
      <label>Secret PIN <input id="pin-field" name="secret_pin" type="password"></label>
      <input id="otp-aria" type="text" aria-label="Verification code">
      <label for="otp-linked">One-time verification code</label>
      <input id="otp-linked" type="text">
      <button id="project-action" type="button" onclick="
        const project = new URLSearchParams(location.search).get('project') || 'project-fallback';
        fetch('/submit', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ project })
        });
      ">Run Project Action</button>
      <button data-testid="pay-btn" type="button" onclick="
        fetch('/submit', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            username: document.querySelector('[data-testid=user-input]').value,
            coupon: document.querySelector('[data-testid=coupon-input]').value,
            pin: document.querySelector('#pin-field').value,
            otpAria: document.querySelector('#otp-aria').value,
            otpLinked: document.querySelector('#otp-linked').value
          })
        }).then(() => { document.getElementById('status').textContent = 'Order confirmed'; });
      ">Submit Order</button>
      <div id="status">Idle</div>
    </main>
  `);
});
await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
const port = site.address().port;
const baseUrl = `http://127.0.0.1:${port}/checkout`;

// Second server for real origin drift testing.
const otherSite = http.createServer((_req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end('<title>Drifted Origin</title><h1>Drifted</h1>');
});
await new Promise((resolve) => otherSite.listen(0, '127.0.0.1', resolve));
const otherOriginUrl = `http://127.0.0.1:${otherSite.address().port}/`;

const client = new McpTestClient(process.execPath, [path.resolve(import.meta.dirname, '../mcp/server.mjs')], {
  env: {
    ...process.env,
    NODE_ENV: 'test',
    WCU_TEST_NO_TAKEOVER: '1',
    WCU_TEST_CASE_DIR: casesDir,
    WCU_EXPERIENCE_DIR: experienceDir,
    WCU_LEARNING_MODE: 'auto',
    WCU_BROWSER_HEADLESS: '1',
    WCU_COMPUTER_USE_ENABLED: '0',
    WCU_BROWSER_ENABLED: '1',
    WCU_BROWSER_APP: 'chrome',
    WCU_BROWSER_PROFILE: path.join(root, 'browser'),
    WCU_TOOL_MODE: 'full',
    WCU_APPROVAL_SECRET: approvalSecret,
    WCU_APPROVAL_LEDGER: ledgerFile
  }
});

async function invoke(name, args = {}, expectError = false) {
  const result = await client.call('windows_computer_use_' + name, args);
  const text = result.content[0].text;
  assert.equal(Boolean(result.isError), expectError, text);
  let data = null;
  try { data = JSON.parse(text); } catch {}
  return { raw: text, data };
}

try {
  await client.init();

  const refEnv = { ...process.env, WCU_TEST_CASE_DIR: casesDir };
  const mintWithEnv = (tool, args) =>
    mintGrant(tool, args, approvalSecret, Date.now(), { env: refEnv });

  // Model MUST NOT be able to pass raw devtoolsJson, devtoolsPath, or valuesPath directly!
  const devtoolsPayload = {
    title: 'Order Checkout Secret Title',
    steps: [
      { type: 'navigate', url: baseUrl },
      { type: 'waitForElement', selectors: [['[data-testid="user-input"]']], timeout: 4000 },
      { type: 'change', selectors: [['[data-testid="user-input"]']], value: 'RAW_USER_DO_NOT_SAVE' },
      { type: 'change', selectors: [['[data-testid="coupon-input"]']], value: 'RAW_COUPON_DO_NOT_SAVE' },
      { type: 'click', selectors: [['[data-testid="pay-btn"]'], ['text/Submit Order']] }
    ]
  };
  await invoke('batch', { testCase: { operation: 'import_devtools', devtoolsJson: devtoolsPayload } }, true);
  await invoke('batch', { testCase: { operation: 'import_devtools', devtoolsPath: path.join(root, 'x.json') } }, true);

  // Trusted local CLI creates opaque single-use importRef (zero raw secrets exposed to model):
  const devtoolsFile = path.join(root, 'devtools-export.json');
  await writeFile(devtoolsFile, JSON.stringify(devtoolsPayload), 'utf8');
  const cliImportOut = JSON.parse(
    execFileSync(
      process.execPath,
      [path.resolve(import.meta.dirname, '../scripts/workflow-local.mjs'), 'import', devtoolsFile],
      { encoding: 'utf8', env: refEnv, windowsHide: true }
    )
  );
  assert.match(cliImportOut.importRef, /^wcu-ref-/);
  assert.ok(!JSON.stringify(cliImportOut).includes('RAW_USER_DO_NOT_SAVE'));
  assert.ok(!JSON.stringify(cliImportOut).includes('Order Checkout Secret Title'));

  const throwaway = (await invoke('batch', {
    testCase: { operation: 'import_devtools', importRef: cliImportOut.importRef, name: 'Throwaway' }
  })).data;
  assert.equal(throwaway.stepCount, 5);
  assert.equal(Object.hasOwn(throwaway, 'title'), false);
  assert.ok(!JSON.stringify(throwaway).includes('RAW_USER_DO_NOT_SAVE'));
  assert.ok(!JSON.stringify(throwaway).includes('SECRET_URL_TOKEN'));
  assert.ok(!JSON.stringify(throwaway).includes('[data-testid="pay-btn"]'));
  // Single-use importRef replay MUST fail:
  await invoke('batch', { testCase: { operation: 'import_devtools', importRef: cliImportOut.importRef } }, true);

  await invoke('batch', { testCase: { operation: 'discard_draft', draftId: throwaway.draftId } });
  assert.equal((await invoke('batch', { testCase: { operation: 'list_drafts' } })).data.drafts.some((d) => d.draftId === throwaway.draftId), false);

  const importRef2 = await createImportRef({ devtoolsJson: devtoolsPayload, env: refEnv });
  const imported = (await invoke('batch', {
    testCase: { operation: 'import_devtools', importRef: importRef2.importRef }
  })).data;
  assert.equal(imported.hasRiskySteps, true);
  assert.deepEqual(imported.parameters.map((p) => p.key), ['field_1', 'field_2']);
  const draftList = (await invoke('batch', { testCase: { operation: 'list_drafts' } })).data.drafts;
  assert.equal(draftList.some((d) => d.draftId === imported.draftId), true);
  assert.equal(draftList.every((d) => !Object.hasOwn(d, 'title')), true, 'list_drafts must not expose page/import titles');

  // save_draft WITHOUT user confirmation or intentRef MUST fail closed with WCU_APPROVAL_REQUIRED!
  const unapprovedSave = await invoke(
    'batch',
    {
      testCase: {
        operation: 'save_draft',
        draftId: imported.draftId,
        name: 'Live Checkout Workflow',
        description: 'Submit checkout order'
      }
    },
    true
  );
  assert.match(unapprovedSave.raw, /WCU_APPROVAL_REQUIRED/);

  // Confirm & promote draft via signed host approval grant:
  const saveArgs = {
    testCase: {
      operation: 'save_draft',
      draftId: imported.draftId,
      name: 'Live Checkout Workflow',
      description: 'Submit checkout order'
    }
  };
  const saved = (await invoke('batch', { ...saveArgs, _wcuApproval: mintWithEnv('batch', saveArgs) })).data;
  assert.equal(saved.saved, 'Live Checkout Workflow');
  assert.equal(saved.hasRiskySteps, true);
  assert.equal((await invoke('batch', { testCase: { operation: 'list_drafts' } })).data.drafts.some((d) => d.draftId === imported.draftId), false);
  assert.ok((await invoke('batch', { testCase: { operation: 'list' } })).data.cases.includes('Live Checkout Workflow'));

  const shown = (await invoke('batch', { testCase: { operation: 'show', name: 'Live Checkout Workflow' } })).data;
  assert.equal(shown.definition.version, 2);
  assert.equal(shown.definition.risky, true);
  assert.equal(shown.definition.steps.some((s) => Object.hasOwn(s, 'selector') || Object.hasOwn(s, 'urlTemplate')), false, 'show v2 must use strict field whitelist');
  assert.ok(!JSON.stringify(shown).includes('RAW_USER_DO_NOT_SAVE'));
  assert.ok(!JSON.stringify(shown).includes('RAW_COUPON_DO_NOT_SAVE'));
  assert.ok(!JSON.stringify(shown).includes('SECRET_URL_TOKEN'));

  // Sync risk metadata & digest check used by policy.mjs:
  const syncMeta = getCaseSync('Live Checkout Workflow', { WCU_TEST_CASE_DIR: casesDir });
  assert.equal(syncMeta.version, 2);
  assert.equal(syncMeta.hasRiskySteps, true);
  assert.equal(syncMeta.digest, shown.definition.digest);

  // Open a headless tab: start_record WITHOUT confirmation fails closed with WCU_APPROVAL_REQUIRED,
  // and WITH trusted local intentRef proceeds to check visible browser requirement (and single-use rejects replay).
  const opened = (await invoke('set_value', { elementId: 'new-tab', value: baseUrl })).data;
  const tabId = opened.opened.id;
  const recUnapproved = await invoke(
    'batch',
    { browserTab: tabId, testCase: { operation: 'start_record' } },
    true
  );
  assert.match(recUnapproved.raw, /WCU_APPROVAL_REQUIRED/);
  const recIntent = await createIntentRef({ operation: 'start_record', browserTab: tabId, env: refEnv });
  const recHeadlessErr = await invoke(
    'batch',
    { browserTab: tabId, testCase: { operation: 'start_record', intentRef: recIntent.intentRef } },
    true
  );
  assert.match(recHeadlessErr.raw, /WORKFLOW_RECORDING_REQUIRES_VISIBLE_BROWSER/);
  // Replaying consumed intentRef fails closed with WCU_APPROVAL_REQUIRED:
  const recReplayErr = await invoke(
    'batch',
    { browserTab: tabId, testCase: { operation: 'start_record', intentRef: recIntent.intentRef } },
    true
  );
  assert.match(recReplayErr.raw, /WCU_APPROVAL_REQUIRED/);

  // Inline model-supplied `values` on v2 run MUST be rejected!
  const inlineValArgs = {
    browserTab: tabId,
    testCase: {
      operation: 'run',
      name: 'Live Checkout Workflow',
      values: { field_1: 'alice_inline', field_2: 'INLINE_REJECTED' }
    }
  };
  const inlineValRes = await invoke(
    'batch',
    { ...inlineValArgs, _wcuApproval: mintWithEnv('batch', inlineValArgs) },
    true
  );
  assert.match(inlineValRes.raw, /INVALID_TEST_CASE/);
  assert.equal(submissions.length, 0);

  // Trusted local CLI mints single-use valuesRef bound to workflow name + digest + profile:
  const valuesFile = path.join(root, 'runtime-values.json');
  await writeFile(valuesFile, JSON.stringify({ field_1: 'alice_runtime', field_2: 'SAVE_COUPON_20' }), 'utf8');
  const cliValuesOut = JSON.parse(
    execFileSync(
      process.execPath,
      [path.resolve(import.meta.dirname, '../scripts/workflow-local.mjs'), 'values', 'Live Checkout Workflow', '--file', valuesFile],
      { encoding: 'utf8', env: refEnv, windowsHide: true }
    )
  );
  assert.match(cliValuesOut.valuesRef, /^wcu-ref-/);
  assert.ok(!JSON.stringify(cliValuesOut).includes('alice_runtime'));
  assert.ok(!JSON.stringify(cliValuesOut).includes('SAVE_COUPON_20'));

  // Verify confirmation gate blocks unapproved run of risky workflow (without consuming valuesRef):
  const unapprovedRun = await invoke(
    'batch',
    {
      browserTab: tabId,
      testCase: {
        operation: 'run',
        name: 'Live Checkout Workflow',
        valuesRef: cliValuesOut.valuesRef
      }
    },
    true
  );
  assert.match(unapprovedRun.data?.reason ?? unapprovedRun.raw, /WCU_APPROVAL_REQUIRED/);
  assert.equal(submissions.length, 0);

  // Mint single-use approval grant and execute workflow against real headless Chromium using valuesRef!
  const runArgs = {
    browserTab: tabId,
    testCase: {
      operation: 'run',
      name: 'Live Checkout Workflow',
      valuesRef: cliValuesOut.valuesRef
    }
  };
  const grant = mintWithEnv('batch', runArgs);
  const approvedRun = await invoke('batch', { ...runArgs, _wcuApproval: grant });
  assert.equal(approvedRun.data.ok, true);
  assert.equal(approvedRun.data.completed, 5);
  assert.equal(submissions.length, 1);
  assert.deepEqual(submissions[0], { username: 'alice_runtime', coupon: 'SAVE_COUPON_20', pin: '', otpAria: '', otpLinked: '' });

  // Zero leakage in LLM response, saved markdown, and experience calls.jsonl:
  assert.ok(!approvedRun.raw.includes('alice_runtime'));
  assert.ok(!approvedRun.raw.includes('SAVE_COUPON_20'));
  assert.ok(!approvedRun.raw.includes('SECRET_URL_TOKEN'));
  const savedMd = await readFile(saved.file, 'utf8');
  assert.ok(!savedMd.includes('SAVE_COUPON_20'));
  assert.ok(!savedMd.includes('alice_runtime'));
  assert.ok(!savedMd.includes('SECRET_URL_TOKEN'));
  await new Promise((r) => setTimeout(r, 150));
  const callsLog = await readFile(path.join(experienceDir, 'calls.jsonl'), 'utf8').catch(() => '');
  assert.ok(!callsLog.includes('SAVE_COUPON_20'));
  assert.ok(!callsLog.includes('alice_runtime'));
  assert.ok(!callsLog.includes('SECRET_URL_TOKEN'));

  // Replaying the same single-use grant fails:
  const replayGrant = await invoke('batch', { ...runArgs, _wcuApproval: grant }, true);
  assert.match(replayGrant.raw, /invalid, expired or already used approval grant/);

  // Replaying the consumed valuesRef with a fresh grant also fails (single-use ref):
  const replayRefRun = await invoke('batch', { ...runArgs, _wcuApproval: mintWithEnv('batch', runArgs) }, true);
  assert.match(replayRefRun.raw, /WORKFLOW_REF_INVALID/);

  // Live DOM <input type="password"> ALWAYS halts with WORKFLOW_MANUAL_BARRIER even if marked non-sensitive and valuesRef provided!
  const livePasswordDraft = importDevtoolsRecording({
    title: 'Live Password Barrier',
    steps: [
      { type: 'navigate', url: baseUrl },
      { type: 'change', selectors: [['#pin-field']], value: 'IGNORED' }
    ]
  });
  livePasswordDraft.steps[1].sensitive = false;
  livePasswordDraft.parameters[0].sensitive = false;
  await writeDraft(livePasswordDraft, { WCU_TEST_CASE_DIR: casesDir });
  const savePwIntent = await createIntentRef({
    operation: 'save_draft',
    draftId: livePasswordDraft.draftId,
    name: 'Live Password Barrier Workflow',
    env: refEnv
  });
  await invoke('batch', {
    testCase: {
      operation: 'save_draft',
      draftId: livePasswordDraft.draftId,
      name: 'Live Password Barrier Workflow',
      intentRef: savePwIntent.intentRef
    }
  });
  const livePwRef = await createValuesRef({
    name: 'Live Password Barrier Workflow',
    values: { field_1: 'NEVER_FILL_THIS_PIN_888' },
    env: refEnv
  });
  const livePwRun = await invoke('batch', {
    browserTab: tabId,
    testCase: {
      operation: 'run',
      name: 'Live Password Barrier Workflow',
      valuesRef: livePwRef.valuesRef
    }
  }, true);
  assert.equal(livePwRun.data.ok, false);
  assert.equal(livePwRun.data.reason, 'WORKFLOW_MANUAL_BARRIER');
  assert.equal(livePwRun.data.barrier, 'SENSITIVE_INPUT');
  assert.ok(!livePwRun.raw.includes('NEVER_FILL_THIS_PIN_888'));

  // Round 3 live Chromium repro #1: plain <input type="text" aria-label="Verification code"> AND
  // <label for="otp-linked">One-time verification code</label> MUST halt with SENSITIVE_INPUT (0 writes)!
  for (const [sel, wfName] of [
    ['#otp-aria', 'Live Aria OTP Barrier'],
    ['#otp-linked', 'Live Linked Label OTP Barrier']
  ]) {
    const otpDraft = importDevtoolsRecording({
      title: wfName,
      steps: [
        { type: 'navigate', url: baseUrl },
        { type: 'change', selectors: [[sel]], value: 'IGNORED' }
      ]
    });
    otpDraft.steps[1].sensitive = false;
    otpDraft.parameters[0].sensitive = false;
    await writeDraft(otpDraft, { WCU_TEST_CASE_DIR: casesDir });
    const otpSaveIntent = await createIntentRef({ operation: 'save_draft', draftId: otpDraft.draftId, name: wfName, env: refEnv });
    await invoke('batch', { testCase: { operation: 'save_draft', draftId: otpDraft.draftId, name: wfName, intentRef: otpSaveIntent.intentRef } });
    const otpRef = await createValuesRef({ name: wfName, values: { field_1: 'OTP_654321' }, env: refEnv });
    const otpRun = await invoke('batch', {
      browserTab: tabId,
      testCase: { operation: 'run', name: wfName, valuesRef: otpRef.valuesRef }
    }, true);
    assert.equal(otpRun.data.ok, false, `${wfName} must stop on live sensitive input`);
    assert.equal(otpRun.data.reason, 'WORKFLOW_MANUAL_BARRIER');
    assert.equal(otpRun.data.barrier, 'SENSITIVE_INPUT');
    assert.equal(otpRun.data.detail, 'live_sensitive_field');
    assert.ok(!otpRun.raw.includes('OTP_654321'));
  }

  // Round 3 live Chromium repro #2: query/hash-selected route (?project=first) MUST NOT silently click project-fallback!
  {
    const beforeSub = submissions.length;
    const queryDraft = importDevtoolsRecording({
      title: 'Query Project Action',
      steps: [
        { type: 'navigate', url: `${baseUrl}?project=first#panel` },
        { type: 'click', selectors: [['#project-action']] }
      ]
    });
    assert.ok(!JSON.stringify(queryDraft).includes('project=first'));
    assert.equal(queryDraft.steps[0].queryOrHashRedacted, true);
    assert.equal(queryDraft.steps[1].queryOrHashRedacted, true);
    await writeDraft(queryDraft, { WCU_TEST_CASE_DIR: casesDir });
    const qIntent = await createIntentRef({ operation: 'save_draft', draftId: queryDraft.draftId, name: 'Query Project Workflow', env: refEnv });
    await invoke('batch', { testCase: { operation: 'save_draft', draftId: queryDraft.draftId, name: 'Query Project Workflow', intentRef: qIntent.intentRef } });
    const qArgs = { browserTab: tabId, testCase: { operation: 'run', name: 'Query Project Workflow' } };
    const qRes = await invoke('batch', { ...qArgs, _wcuApproval: mintWithEnv('batch', qArgs) }, true);
    assert.equal(qRes.data.ok, false);
    assert.equal(qRes.data.reason, 'WORKFLOW_MANUAL_BARRIER');
    assert.equal(qRes.data.barrier, 'REDACTED_QUERY_OR_HASH_URL');
    assert.equal(submissions.length, beforeSub, 'Stripped query navigate must dispatch 0 clicks to project-fallback');

    // Also verify clean recorded click on /checkout refuses to click when live tab is at /checkout?project=second!
    const cleanClickDraft = importDevtoolsRecording({
      title: 'Clean Checkout Click',
      steps: [{ type: 'click', selectors: [['#project-action']] }]
    });
    cleanClickDraft.expectedOrigin = `http://127.0.0.1:${port}`;
    cleanClickDraft.expectedRoute = baseUrl;
    cleanClickDraft.steps[0].expectedRoute = baseUrl;
    await writeDraft(cleanClickDraft, { WCU_TEST_CASE_DIR: casesDir });
    const cIntent = await createIntentRef({ operation: 'save_draft', draftId: cleanClickDraft.draftId, name: 'Clean Checkout Click', env: refEnv });
    await invoke('batch', { testCase: { operation: 'save_draft', draftId: cleanClickDraft.draftId, name: 'Clean Checkout Click', intentRef: cIntent.intentRef } });
    const queryTab = (await invoke('set_value', { elementId: 'new-tab', value: `${baseUrl}?project=second` })).data.opened.id;
    const cArgs = { browserTab: queryTab, testCase: { operation: 'run', name: 'Clean Checkout Click' } };
    const cRes = await invoke('batch', { ...cArgs, _wcuApproval: mintWithEnv('batch', cArgs) }, true);
    assert.equal(cRes.data.ok, false);
    assert.equal(cRes.data.reason, 'WORKFLOW_PAGE_DRIFT');
    assert.equal(submissions.length, beforeSub, 'Clean route click must NOT fire on /checkout?project=second');
  }

  // createValuesRef rejects sensitive parameters upfront (never even stashed on disk):
  await assert.rejects(
    () => createValuesRef({ name: 'Sensitive Barrier Case', values: { field_1: 'NO_STASH' }, env: refEnv }),
    /sensitive parameters cannot be supplied/
  );

  // Explicit browserTab is required on version: 2 run (must NOT auto-select active tab):
  const tablessRef = await createValuesRef({
    name: 'Live Checkout Workflow',
    values: { field_1: 'alice_runtime', field_2: 'SAVE_COUPON_20' },
    env: refEnv
  });
  const tablessRunArgs = {
    testCase: {
      operation: 'run',
      name: 'Live Checkout Workflow',
      valuesRef: tablessRef.valuesRef
    }
  };
  const tablessRun = await invoke(
    'batch',
    { ...tablessRunArgs, _wcuApproval: mintWithEnv('batch', tablessRunArgs) },
    true
  );
  assert.match(tablessRun.raw, /INVALID_ARGUMENTS: browser workflow run requires one explicit browserTab/);

  // Test real origin drift halt (WORKFLOW_PAGE_DRIFT) when workflow doesn't start with navigate:
  const driftDraft = importDevtoolsRecording({
    title: 'Drift Only Click',
    steps: [{ type: 'click', selectors: [['[data-testid="pay-btn"]']] }]
  });
  driftDraft.expectedOrigin = `http://127.0.0.1:${port}`;
  await writeDraft(driftDraft, { WCU_TEST_CASE_DIR: casesDir });
  await saveDraftAsWorkflow(
    { draftId: driftDraft.draftId, name: 'Drift Click Case' },
    { WCU_TEST_CASE_DIR: casesDir }
  );
  const driftTab = (await invoke('set_value', { elementId: 'new-tab', value: otherOriginUrl })).data.opened.id;
  const driftArgs = { browserTab: driftTab, testCase: { operation: 'run', name: 'Drift Click Case' } };
  const driftRes = await invoke(
    'batch',
    { ...driftArgs, _wcuApproval: mintWithEnv('batch', driftArgs) },
    true
  );
  assert.equal(driftRes.data.ok, false);
  assert.equal(driftRes.data.reason, 'WORKFLOW_PAGE_DRIFT');

  // Verify zero screenshots saved in casesDir/drafts:
  const draftFiles = await readdir(path.join(casesDir, 'drafts')).catch(() => []);
  assert.ok(draftFiles.every((f) => !/\.(?:png|jpe?g|webp)$/i.test(f)));

  console.log(
    JSON.stringify({
      passed: true,
      unitRecorderAndImporter: true,
      liveChromiumReplay: true,
      confirmationGateEnforced: true,
      singleUseGrantEnforced: true,
      trustedLocalRefsEnforced: true,
      originDriftStopped: true,
      privacyAndRedactionVerified: true
    })
  );
} finally {
  client.close();
  site.closeAllConnections();
  otherSite.closeAllConnections();
  await new Promise((resolve) => site.close(resolve));
  await new Promise((resolve) => otherSite.close(resolve));
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
