// Wave 6A W6A-13 regression suite:
// 1. R3-06 deterministic promise-order tests against real createExtensionSyncController
//    (old loaded -> new foreground GET hangs -> overlapping/failing poll -> fg GET never dropped,
//     no permanent button deadlock, foreground failure/timeout always retryable, rapid A->B->C switch)
// 2. HandoffClientStore runtime tests (monotonic revision guard, submitAction force refresh against
//    pre-action poll resurrection, focus never locks stop, late focus never resurrects stopped handoff,
//    SSE exponential backoff)
// 3. WCU_HYPERV_DESKTOP_LOCKED mapping across Hyper-V / WinRM / VirtualBox + ERROR_HELP_MAP + zero false-green
// 4. DoctorPanel (doctorSeqRef, open_store & non-Settings fallback guides,
//    compact tooltip + warn/error wrap), WorkflowRunDialog (detailLoading + valuesRef invalidation),
//    Learned draft double-click guard, ComposerDialogShell aria-label, ComposerToggle Esc stopPropagation + focus return
// 5. Dark/light WCAG AA (>=4.5:1) contrast math for inlineWidgetCss Doctor badges & link fallbacks,
//    arts.compact light-mode visibility, zero hardcoded Chinese punctuation in main.js,
//    100% zh.json/en.json key parity + copy budgets + DOM contract invariants
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { TOOL_CATALOG, TOOL_NAMES, LITE_TOOL_NAMES } from '../mcp/catalog.mjs';
import { SETTINGS_SCHEMA, CLIENT_DEFAULT_SETTINGS } from '../mcp/settings-schema.mjs';
import { DEFAULT_INDICATOR_TEXT_LIST } from '../mcp/overlay-strings.mjs';
import { PUBLIC_SUFFIX_DATA } from '../mcp/public-suffix-list.mjs';
import { HARNESS_CATALOG } from '../mcp/harness-catalog.mjs';

const ROOT = new URL('../', import.meta.url);
const readText = (rel) => fs.readFileSync(new URL(rel, ROOT), 'utf8');
const pkg = JSON.parse(readText('package.json'));
const zh = JSON.parse(readText('client/strings/zh.json'));
const en = JSON.parse(readText('client/strings/en.json'));
const mainSource = readText('client/src/main.js');

// Assemble the real client module in memory exactly like scripts/build-client.mjs
// without touching mcp/client.js on disk.
function compileClientInMemory() {
  const groups = ['observe', 'input', 'windows', 'other'].map((group) => [
    group,
    TOOL_CATALOG.filter((tool) => tool.group === group)
      .sort((a, b) => a.uiOrder - b.uiOrder)
      .map((tool) => [tool.name]),
  ]);
  const desktopOnlyToolNames = TOOL_CATALOG.filter((tool) => tool.desktopOnly).map((tool) => tool.name);
  const data = {
    PLUGIN_VERSION: pkg.version,
    allToolNames: TOOL_NAMES,
    liteToolNames: LITE_TOOL_NAMES,
    desktopOnlyToolNames,
    toolGroups: groups,
    defaults: CLIENT_DEFAULT_SETTINGS,
    settingRules: Object.fromEntries(
      Object.entries(SETTINGS_SCHEMA).map(([key, { type, min, max, maxLength, maxItems }]) => [
        key,
        { type, min, max, maxLength, maxItems },
      ]),
    ),
    dictionaries: { zh, en },
    defaultIndicatorTexts: [...DEFAULT_INDICATOR_TEXT_LIST],
    pslData: PUBLIC_SUFFIX_DATA,
    harnessCatalog: HARNESS_CATALOG,
  };
  let source = mainSource.replace(/\r\n?/g, '\n').replace(/__WCU_BUILD_([A-Za-z_]+)__/g, (_, key) => {
    if (!(key in data)) throw new Error('Unknown build placeholder: ' + key);
    return JSON.stringify(data[key], null, 2)
      .replaceAll('<', '\\u003c')
      .replaceAll('\u2028', '\\u2028')
      .replaceAll('\u2029', '\\u2029');
  });
  source = source.replace(/const PLUGIN_VERSION = "([^"]+)";/, "const PLUGIN_VERSION = '$1';");
  return source;
}

function loadClientHooks({ fetchImpl } = {}) {
  const compiled = compileClientInMemory();
  let definition = null;
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    AbortController,
    TextDecoder,
    URL,
    URLSearchParams,
    fetch: fetchImpl,
    __wcuEnableTestHooks: true,
    __wcuUpdateDelayMs: -1,
    window: {
      __ModuleLoader__: {
        load: (entry) => {
          definition = entry;
        },
      },
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(compiled, sandbox, { filename: 'client/src/main.js' });
  assert.ok(definition && typeof definition.factory === 'function', 'Client module must register with __ModuleLoader__');
  const reactStub = {
    createElement: () => null,
    Fragment: Symbol('Fragment'),
    useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useRef: (v) => ({ current: v }),
    useCallback: (fn) => fn,
    useSyncExternalStore: (_sub, get) => get(),
  };
  const mod = definition.factory((name) => {
    if (name === 'react') return reactStub;
    throw new Error('Stub module unavailable: ' + name);
  });
  const ctx = {
    effect: () => {},
    locale: {
      register: () => () => {},
      bind: () => (key) => zh[key] ?? key,
    },
    slots: {
      inject: () => {},
      register: () => () => {},
    },
    inject: () => {},
  };
  mod.apply(ctx);
  assert.ok(sandbox.__wcuTestHooks, 'Test hooks must be exposed when __wcuEnableTestHooks is true');
  return { hooks: sandbox.__wcuTestHooks, sandbox, compiled };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flushMicrotasks = () => new Promise((r) => setTimeout(r, 0));

function contrastRatio(hex1, hex2) {
  const lum = (hex) => {
    const clean = hex.replace('#', '');
    const rgb = [0, 2, 4].map((i) => parseInt(clean.slice(i, i + 2), 16) / 255);
    const lin = rgb.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
  };
  const l1 = lum(hex1);
  const l2 = lum(hex2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

// =========================================================================
// Suite 1: R3-06 deterministic promise-order regression on real production controller
// =========================================================================
{
  const { hooks } = loadClientHooks();
  assert.equal(typeof hooks.createExtensionSyncController, 'function');

  const OLD_KEY = JSON.stringify(['default', '']);
  const NEW_KEY = JSON.stringify(['custom', 'D:\\Portable\\Chrome\\chrome.exe']);
  const THIRD_KEY = JSON.stringify(['custom', 'D:\\Portable\\Brave\\brave.exe']);

  let currentKey = OLD_KEY;
  let extension = { ok: true, available: true, browsers: [{ id: 'edge', installed: true }] };
  let loadedKey = OLD_KEY;
  let loadingKey = null;
  let loadFailedKey = null;
  const pendingReqs = [];

  const computeUiState = () => {
    const stale = loadedKey !== currentKey;
    const failed = stale && loadingKey !== currentKey && loadFailedKey === currentKey;
    const syncing = stale && !failed;
    return { loadedKey, loadingKey, loadFailedKey, stale, failed, syncing, buttonDisabled: syncing };
  };

  const ctrl = hooks.createExtensionSyncController({
    request: (method) => {
      const d = deferred();
      pendingReqs.push({ method, ...d });
      return d.promise;
    },
    getCurrentKey: () => currentKey,
    onForegroundStart: (key) => {
      loadingKey = key;
      if (loadFailedKey === key) loadFailedKey = null;
    },
    onApply: (data, key) => {
      extension = data;
      loadedKey = key;
      loadFailedKey = null;
      if (loadingKey === key) loadingKey = null;
    },
    onForegroundError: (key) => {
      if (loadingKey === key) loadingKey = null;
      loadFailedKey = key;
    },
    onForegroundStale: (key) => {
      if (loadingKey === key) loadingKey = null;
    },
  });

  // 1a) Pre-existing poll starts on OLD_KEY, then config switches to NEW_KEY and foreground GET hangs.
  //     Another poll tries to fire (must be paused/skipped!).
  //     Then old poll fails, then foreground GET succeeds -> MUST NOT be dropped or deadlocked!
  const pollBeforeSwitch = ctrl.run('GET', { poll: true, key: OLD_KEY });
  assert.equal(pendingReqs.length, 1, 'Pre-switch poll started');
  assert.equal(ctrl.getState().pollInFlight, true);

  currentKey = NEW_KEY;
  const fgNew = ctrl.run('GET', { key: NEW_KEY });
  assert.equal(pendingReqs.length, 2, 'Foreground GET started for NEW_KEY');
  assert.equal(computeUiState().loadingKey, NEW_KEY);
  assert.equal(computeUiState().buttonDisabled, true, 'Button legitimately syncing while fg GET is in flight');

  // Overlapping poll while fg GET is in flight must be strictly skipped without incrementing fg seq
  const fgSeqBeforePoll = ctrl.getState().foregroundSeq;
  const skippedPoll = await ctrl.run('GET', { poll: true, key: NEW_KEY });
  assert.equal(skippedPoll, null, 'Poll must pause during foreground refresh');
  assert.equal(pendingReqs.length, 2, 'Paused poll must not issue network request');
  assert.equal(ctrl.getState().foregroundSeq, fgSeqBeforePoll, 'Poll must never touch foregroundSeq');

  // Pre-switch poll fails while fg GET is still in flight
  pendingReqs[0].resolve({ status: 503, data: { ok: false } });
  assert.equal(await pollBeforeSwitch, null);
  assert.equal(ctrl.getState().pollInFlight, false, 'Pre-switch poll cleared pollInFlight');
  assert.equal(loadingKey, NEW_KEY, 'Failed poll must not corrupt foreground loadingKey');
  assert.equal(loadFailedKey, null, 'Failed poll must not set foreground loadFailedKey');

  // Foreground GET succeeds -> MUST apply cleanly (never dropped!)
  const newPayload = { ok: true, available: true, browsers: [{ id: 'chrome', installed: true, customPath: true }] };
  pendingReqs[1].resolve({ status: 200, data: newPayload });
  assert.deepEqual(await fgNew, newPayload, 'Foreground GET must never be discarded by poll activity');
  assert.deepEqual(computeUiState(), {
    loadedKey: NEW_KEY,
    loadingKey: null,
    loadFailedKey: null,
    stale: false,
    failed: false,
    syncing: false,
    buttonDisabled: false,
  });
  assert.equal(extension.browsers[0].id, 'chrome');

  // 1b) Overlapping polls for the same config must never overlap
  const pollA = ctrl.run('GET', { poll: true, key: NEW_KEY });
  assert.equal(pendingReqs.length, 3);
  assert.equal(ctrl.getState().pollInFlight, true);
  const pollB = await ctrl.run('GET', { poll: true, key: NEW_KEY });
  assert.equal(pollB, null, 'Second overlapping poll must be skipped');
  assert.equal(pendingReqs.length, 3, 'No duplicate poll request sent');
  pendingReqs[2].resolve({ status: 200, data: newPayload });
  await pollA;
  assert.equal(ctrl.getState().pollInFlight, false);

  // 1c) Foreground GET HTTP 503 failure & network/timeout throw MUST clear loadingKey and enable retry!
  currentKey = THIRD_KEY;
  const fgFail503 = ctrl.run('GET', { key: THIRD_KEY });
  assert.equal(pendingReqs.length, 4);
  pendingReqs[3].resolve({ status: 503, data: { ok: false } });
  assert.equal(await fgFail503, null);
  assert.deepEqual(computeUiState(), {
    loadedKey: NEW_KEY,
    loadingKey: null,
    loadFailedKey: THIRD_KEY,
    stale: true,
    failed: true,
    syncing: false,
    buttonDisabled: false,
  }, '503 failure must clear loadingKey, mark failed, and leave button clickable for retry');

  // Retry throws (timeout / network error) -> STILL retryable!
  const fgThrow = ctrl.run('GET', { key: THIRD_KEY });
  assert.equal(pendingReqs.length, 5);
  pendingReqs[4].reject(new Error('Request timed out'));
  assert.equal(await fgThrow, null);
  assert.deepEqual(computeUiState(), {
    loadedKey: NEW_KEY,
    loadingKey: null,
    loadFailedKey: THIRD_KEY,
    stale: true,
    failed: true,
    syncing: false,
    buttonDisabled: false,
  }, 'Timeout/network throw must never leave button permanently disabled');

  // User retries again -> succeeds cleanly!
  const fgRetryOk = ctrl.run('GET', { key: THIRD_KEY });
  const thirdPayload = { ok: true, available: true, browsers: [{ id: 'brave', installed: true, customPath: true }] };
  pendingReqs[5].resolve({ status: 200, data: thirdPayload });
  assert.deepEqual(await fgRetryOk, thirdPayload);
  assert.equal(computeUiState().loadedKey, THIRD_KEY);
  assert.equal(computeUiState().buttonDisabled, false);

  // 1d) Rapid browser switch THIRD_KEY -> OLD_KEY -> NEW_KEY: stale response for OLD_KEY cannot overwrite NEW_KEY
  currentKey = OLD_KEY;
  const fgOldSlow = ctrl.run('GET', { key: OLD_KEY });
  currentKey = NEW_KEY;
  const fgNewFast = ctrl.run('GET', { key: NEW_KEY });
  pendingReqs[7].resolve({ status: 200, data: newPayload });
  await fgNewFast;
  pendingReqs[6].resolve({ status: 200, data: { ok: true, available: true, browsers: [{ id: 'edge' }] } });
  assert.equal(await fgOldSlow, null, 'Out-of-order slower foreground GET must be discarded');
  assert.equal(loadedKey, NEW_KEY);
  assert.equal(extension.browsers[0].id, 'chrome');
}

// =========================================================================
// Suite 2: HandoffClientStore monotonic revision, force refresh, focus non-blocking stop, SSE backoff
// =========================================================================
{
  const fetchQueue = [];
  const fetchLog = [];
  const fetchImpl = async (url, init = {}) => {
    const method = String(init.method || 'GET').toUpperCase();
    const body = init.body ? JSON.parse(init.body) : undefined;
    const entry = { url: String(url), method, body, d: deferred() };
    fetchLog.push(entry);
    fetchQueue.push(entry);
    const res = await entry.d.promise;
    return {
      status: res.status,
      ok: res.status >= 200 && res.status < 300,
      json: async () => res.body,
    };
  };

  const { hooks } = loadClientHooks({ fetchImpl });
  const store = hooks.createHandoffClientStore();

  // 2a) Monotonic revision guard
  const rec5 = { handoffId: 'hf-1', state: 'awaiting_human', revision: 5, whatToDo: { headline: 'Rev 5' } };
  const rec4 = { handoffId: 'hf-1', state: 'awaiting_human', revision: 4, whatToDo: { headline: 'Stale Rev 4' } };
  const rec6 = { handoffId: 'hf-1', state: 'awaiting_human', revision: 6, whatToDo: { headline: 'Rev 6' } };
  assert.equal(store.applySnapshot({ state: 'awaiting_human', active: rec5, revision: 5 }), true);
  assert.equal(store.getSnapshot().revision, 5);
  assert.equal(store.applySnapshot({ state: 'awaiting_human', active: rec4, revision: 4 }), false, 'Older revision must be rejected');
  assert.equal(store.getSnapshot().revision, 5);
  assert.equal(store.getSnapshot().active.whatToDo.headline, 'Rev 5');
  assert.equal(store.applySnapshot({ state: 'awaiting_human', active: rec6, revision: 6 }), true);
  assert.equal(store.getSnapshot().revision, 6);

  // 2b) submitAction calls refresh({ force: true }) and pre-action in-flight poll cannot resurrect closed card
  const prePoll = store.refresh();
  await flushMicrotasks();
  assert.equal(fetchLog.length, 1);
  assert.equal(fetchLog[0].method, 'GET');

  const completePromise = store.submitAction({ op: 'complete', handoffId: 'hf-1', revision: 6 });
  await flushMicrotasks();
  assert.equal(fetchLog.length, 2);
  assert.equal(fetchLog[1].method, 'POST');
  assert.equal(fetchLog[1].body.op, 'complete');

  // Complete succeeds -> triggers force refresh (3rd request, NOT reusing fetchLog[0]!)
  fetchLog[1].d.resolve({ status: 200, body: { ok: true, state: 'idle' } });
  await completePromise;
  await flushMicrotasks();
  assert.equal(fetchLog.length, 3, 'submitAction must fire a fresh forced GET rather than reusing pre-action poll');
  assert.equal(fetchLog[2].method, 'GET');

  // Now the stale pre-action poll resolves with old active hf-1 rev 6 -> MUST NOT resurrect card!
  fetchLog[0].d.resolve({ status: 200, body: { ok: true, state: 'awaiting_human', active: rec6, revision: 6 } });
  await prePoll;
  assert.equal(store.getSnapshot().active, null, 'Stale pre-action poll must never resurrect completed handoff');

  // Fresh post-action forced GET resolves idle
  fetchLog[2].d.resolve({ status: 200, body: { ok: true, state: 'idle', active: null, revision: 7 } });
  await flushMicrotasks();
  assert.equal(store.getSnapshot().active, null);
  assert.equal(store.getSnapshot().revision, 7);

  // 2c) focus does NOT lock stop (busyOp==='focus'), and stop preempts in-flight focus
  const rec8 = { handoffId: 'hf-2', state: 'awaiting_human', revision: 8, whatToDo: { headline: 'Need focus' } };
  store.applySnapshot({ state: 'awaiting_human', active: rec8, revision: 8 });
  const focusPromise = store.submitAction({ op: 'focus', handoffId: 'hf-2', revision: 8 });
  await flushMicrotasks();
  assert.equal(store.getSnapshot().busy, true);
  assert.equal(store.getSnapshot().busyOp, 'focus');
  assert.equal(store.getSnapshot().busyOp === 'stop', false, 'Stop button must stay enabled during focus');

  const stopPromise = store.submitAction({ op: 'stop', handoffId: 'hf-2', revision: 8 });
  await flushMicrotasks();
  assert.equal(store.getSnapshot().busyOp, 'stop', 'Stop takes priority over focus');

  // Resolve stop first
  const stopReq = fetchLog.find((c) => c.method === 'POST' && c.body?.op === 'stop');
  const focusReq = fetchLog.find((c) => c.method === 'POST' && c.body?.op === 'focus');
  stopReq.d.resolve({ status: 200, body: { ok: true, state: 'idle', revision: 9 } });
  await stopPromise;
  assert.equal(store.getSnapshot().active, null);

  // Late focus resolves with old rec8 -> must NOT resurrect stopped handoff!
  focusReq.d.resolve({ status: 200, body: { ok: true, focused: true, handoff: rec8 } });
  await focusPromise;
  assert.equal(store.getSnapshot().active, null, 'Late focus response must not resurrect stopped handoff');
  assert.equal(store.getSnapshot().busy, false);
  assert.equal(store.getSnapshot().busyOp, '');

  // Drain any queued forced GETs cleanly
  for (const call of fetchLog) {
    call.d.resolve({ status: 200, body: { ok: true, state: 'idle', active: null, revision: 9 } });
  }
  await flushMicrotasks();

  // 2d) Exponential backoff array sanity
  assert.ok(Array.isArray(store.SSE_BACKOFF_MS) && store.SSE_BACKOFF_MS.length >= 4);
  for (let i = 1; i < store.SSE_BACKOFF_MS.length; i++) {
    assert.ok(store.SSE_BACKOFF_MS[i] > store.SSE_BACKOFF_MS[i - 1], 'SSE reconnect backoff must grow strictly');
  }
}

// =========================================================================
// Suite 3: WCU_HYPERV_DESKTOP_LOCKED mapping & zero false-green guard
// =========================================================================
{
  const { hooks } = loadClientHooks();
  for (const [name, table] of [
    ['HYPERV_ISSUES', hooks.HYPERV_ISSUES],
    ['WINRM_ISSUES', hooks.WINRM_ISSUES],
    ['VBOX_ISSUES', hooks.VBOX_ISSUES],
  ]) {
    const entry = table.WCU_HYPERV_DESKTOP_LOCKED;
    assert.ok(Array.isArray(entry) && typeof entry[0] === 'string', `${name} must map WCU_HYPERV_DESKTOP_LOCKED`);
    assert.ok(entry[0] in zh && zh[entry[0]].includes('锁屏'), `zh.${entry[0]} must explain guest desktop lock`);
    assert.ok(entry[0] in en && /locked/i.test(en[entry[0]]), `en.${entry[0]} must explain guest desktop lock`);
  }
  const zhHelp = hooks.humanizeError('WCU_HYPERV_DESKTOP_LOCKED', (k) => zh[k]);
  const enHelp = hooks.humanizeError('WCU_HYPERV_DESKTOP_LOCKED', (k) => en[k]);
  assert.equal(zhHelp?.code, 'WCU_HYPERV_DESKTOP_LOCKED');
  assert.match(zhHelp.summary, /锁屏/);
  assert.equal(enHelp?.code, 'WCU_HYPERV_DESKTOP_LOCKED');
  assert.match(enHelp.summary, /locked/i);
  assert.match(
    mainSource,
    /data\.missing\|\|\(data\.guestLocked\?'WCU_HYPERV_DESKTOP_LOCKED':''\)/,
    'configureHyperv must check guestLocked fallback',
  );
  assert.match(
    mainSource,
    /issue\?\{text:t\(issue\[0\]\),tone:'warning',step:issue\[1\]\}:missingCode\?\{text:t\(failedKey\)/,
    'configureHyperv must never render green readyKey when data.missing is non-empty',
  );
}

// =========================================================================
// Suite 4: Dictionary 100% parity, zero hardcoded Chinese punctuation, copy budgets & jargon cleanup
// =========================================================================
{
  const zhKeys = Object.keys(zh).sort();
  const enKeys = Object.keys(en).sort();
  assert.deepEqual(zhKeys, enKeys, 'zh.json and en.json must have 100% identical key sets');
  assert.equal(zh.kvSep, '：');
  assert.equal(en.kvSep, ': ');

  // Verify every t('...') / tr('...') call in client/src/main.js exists in both dictionaries
  for (const m of mainSource.matchAll(/\b(?:t|tr)\('([^']+)'\)/g)) {
    assert.ok(m[1] in zh, `Missing zh key referenced in main.js: ${m[1]}`);
    assert.ok(m[1] in en, `Missing en key referenced in main.js: ${m[1]}`);
  }

  // Zero hardcoded Chinese full-width colon or corner quotes in client/src/main.js
  assert.equal(/[：「」]/.test(mainSource), false, 'client/src/main.js must contain zero hardcoded ： or 「」');

  // Engineering jargon cleaned up
  assert.notEqual(en.wfRunMintBtn, 'Issue valuesRef', 'English UI must not expose raw "Issue valuesRef"');
  assert.equal(/valuesRef/i.test(en.wfRunMintBtn), false);
  assert.equal(/4 层 Doctor/.test(zh.composerDoctor), false);

  // Copy budgets matching test/ui-copy.mjs
  for (const [locale, entries] of Object.entries({ zh, en })) {
    assert.ok(entries.signInStepHidden.includes(entries.browserVisible));
    for (const [key, value] of Object.entries(entries)) {
      let limit;
      if (/(?:Hint)$/.test(key)) limit = locale === 'zh' ? 45 : 140;
      if (/(?:Info)$/.test(key)) limit = locale === 'zh' ? 50 : 160;
      if (/^(?:attachStep[12]|attachRisk[12]|signInStep\w+|signInRisk[123]|firefoxNotice|modeQuietNote\d|hypervStep\d|winrmStep\d|wsbStep\d)$/.test(key)) {
        limit = locale === 'zh' ? 60 : 170;
      }
      if (/^(?:progressSync|previewTitle|clearShortcutTitle)$/.test(key)) limit = locale === 'zh' ? 30 : 100;
      if (/^(?:progressModeSource|progressModeSummary|browserApp_\w+)$/.test(key)) limit = locale === 'zh' ? 16 : 28;
      if (limit) {
        assert.ok([...value].length <= limit, `${locale}.${key} exceeded display budget: ${[...value].length} > ${limit}`);
      }
    }
  }
}

// =========================================================================
// Suite 5: Contrast math (WCAG AA >= 4.5:1), arts.compact, a11y & UI contracts
// =========================================================================
{
  // Doctor badge contrast in both light (#ffffff) and dark (#232324) themes
  for (const [label, hex] of [
    ['light ok', '#156f40'],
    ['light warn', '#8a4b00'],
    ['light err', '#b92b2b'],
    ['light link', '#2563eb'],
  ]) {
    assert.ok(mainSource.includes(hex), `main.js must define ${label} token ${hex}`);
    const ratio = contrastRatio(hex, '#ffffff');
    assert.ok(ratio >= 4.5, `${label} (${hex} on #ffffff) contrast ${ratio.toFixed(2)} must be >= 4.5`);
  }
  for (const [label, hex] of [
    ['dark ok', '#4ade80'],
    ['dark warn', '#fbbf24'],
    ['dark err', '#f87171'],
    ['dark link', '#71a7ff'],
  ]) {
    assert.ok(mainSource.includes(hex), `main.js must define ${label} token ${hex}`);
    const ratio = contrastRatio(hex, '#232324');
    assert.ok(ratio >= 4.5, `${label} (${hex} on #232324) contrast ${ratio.toFixed(2)} must be >= 4.5`);
  }
  // Old low-contrast hardcoded hexes removed from inlineWidgetCss badges
  assert.equal(mainSource.includes('color:#1b7f4b'), false, 'Hardcoded dark-unreadable #1b7f4b removed');
  assert.equal(mainSource.includes('color:#a15c00'), false, 'Hardcoded dark-unreadable #a15c00 removed');

  // arts.compact uses a-ink inside white a-win (not invisible white a-text)
  const compactMatch = mainSource.match(/compact:on=>drawing\([^\n]+/);
  assert.ok(compactMatch, 'arts.compact must exist');
  assert.equal(compactMatch[0].includes("box('a-text'"), false, 'arts.compact must not draw white a-text on light a-win');
  assert.equal(compactMatch[0].includes("box('a-ink'"), true, 'arts.compact must use theme-aware a-ink');

  // R3-06 named refs & polling pause + launchStore latest key
  assert.ok(mainSource.includes('extensionForegroundSeqRef'));
  assert.ok(mainSource.includes('extensionPollSeqRef'));
  assert.ok(mainSource.includes('extensionPollInFlightRef'));
  assert.ok(mainSource.includes('if(extensionConfigSyncing||extensionLoadingKey===extensionBrowserKey)return;'));
  assert.ok(mainSource.includes("void loadExtension('GET',{key:extensionBrowserKeyRef.current});"));

  // HandoffCard stop button never locked by focus
  assert.ok(mainSource.includes("disabled:snap.busyOp==='stop','data-danger':true,'data-wincu-handoff-action':'stop'"));

  // DoctorPanel: doctorSeqRef lock, open_store handled, tooltip + warn/error wrap, 2 non-Settings fallback mounts
  assert.ok(mainSource.includes('const doctorSeqRef=React.useRef(0);'));
  assert.ok(mainSource.includes('},[initialReport]);'), 'DoctorPanel load depends only on initialReport');
  assert.ok(mainSource.includes("if(action==='open_store')"));
  assert.ok(mainSource.includes("h('p',{className:'wcu-doctor-detail',title:detailText||undefined},detailText)"));
  assert.ok(mainSource.includes('[data-wincu-settings] .wcu-doctor-layer:not([data-status="ok"]) .wcu-doctor-detail{white-space:normal}'));
  assert.equal(
    (mainSource.match(/onOpenExtensionGuide:\(\)=>(?:t|tr)\('doctorExtGuideFallback'\)/g) || []).length,
    2,
    'All 2 non-Settings DoctorPanel mounts (WincuCommandRow, SidebarMonitorPane) pass fallback guidance',
  );

  // WorkflowRunDialog & Learned draft guard
  assert.ok(mainSource.includes('const [detailLoading,setDetailLoading]=React.useState(needsFetch);'));
  assert.ok(mainSource.includes('setIssued(null);if(error)setError('));
  assert.ok(mainSource.includes('const draftActionInFlightRef=React.useRef(false);'));

  // ComposerDialogShell aria-label & ComposerToggle Esc stopPropagation + focus return
  assert.ok(mainSource.includes("'aria-label':closeLabel,title:closeLabel,'data-wincu-dialog-close':true"));
  assert.ok(mainSource.includes("if(e.key==='Escape'){\n              e.preventDefault();\n              e.stopPropagation();\n              setMenuOpen(false);\n              try{triggerRef.current?.focus({preventScroll:true});}catch{}"));

  // DOM contracts preserved: 6 top-level <section> cards in SettingsCard + removed presets/density/logo negative contracts
  const { hooks } = loadClientHooks();
  assert.equal(hooks.PRESET_ORDER, undefined, 'PRESET_ORDER must not be exposed');
  assert.equal(hooks.SCENE_PRESETS, undefined, 'SCENE_PRESETS must not be exposed');
  assert.equal(hooks.computePresetDiff, undefined, 'computePresetDiff must not be exposed');
  assert.equal(mainSource.includes('data-wincu-presets'), false, 'data-wincu-presets must be removed');
  assert.equal(mainSource.includes('data-wincu-density'), false, 'data-wincu-density must be removed');
  assert.equal(mainSource.includes('cuwinLogo'), false, 'cuwinLogo must be removed');
  assert.equal(mainSource.includes('[data-wincu-native] .wcu-title-row{order:-1}'), false, '.wcu-title-row{order:-1} must be removed');
  const settingsCardBody = mainSource.slice(mainSource.indexOf('function SettingsCard('), mainSource.indexOf('const actionKeys='));
  const sectionMatches = settingsCardBody.match(/h\('section',\{className:'wcu-section'/g) || [];
  assert.equal(sectionMatches.length, 6, 'SettingsCard keeps exact 6 <section> cards');
}

console.log(JSON.stringify({
  passed: true,
  suite: 'v7-w6-client-ux-r306',
  localeKeys: Object.keys(zh).length,
  checks: [
    'r3-06-deterministic-extension-sync',
    'handoff-monotonic-revision-force-refresh-focus-stop-sse-backoff',
    'hyperv-winrm-vbox-desktop-locked-mapping',
    'doctor-seq-open-store-fallback-tooltip',
    'workflow-run-loading-valuesref-invalidation-draft-reentry',
    'contrast-aa-arts-compact-a11y-bilingual-purity',
  ],
}));
