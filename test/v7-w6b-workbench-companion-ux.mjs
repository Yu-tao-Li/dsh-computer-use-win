// Wave 6B W6B-07 regression & interactive closure suite:
// 1. zh.json / en.json 100% key parity (0 missing/extra, 0 empty, 0 placeholders) +
//    every t()/tr() key exists + 0 hardcoded Chinese punctuation in client/src/main.js +
//    exact 6-section DOM layout invariant & removed presets/density/logo negative contracts.
// 2. Client Quick Command Palette (Ctrl+Shift+K): renders null when closed, opens on Ctrl+Shift+K,
//    IME isComposing / keyCode=229 / compositionstart guard, ArrowDown/ArrowUp + Enter execution,
//    Escape close + focus restore, filtering commands & saved workflows, all required actions.
// 3. Client WorkflowRunDialog: mints single-use valuesRef, offers one-click "Send & Run Now"
//    via host composer/send bridge, and falls back gracefully to clipboard copy when bridge unavailable.
// 4. Extension sw.js: trusted UI 'start-recording' gate (rejects untrusted sender, chrome:// protected,
//    and incognito tabs; starts & stops on eligible https:// tab), webMcpTools payload with
//    strict autoInvokeAllowed:false, circuitBreaker sync + chrome.storage.session persistence +
//    SW restart hydration, and 6-factor Class B ticket minting via handoff-action confirm_once.
// 5. Extension library.js: Tab 2 Start Demo Recording invokes 'start-recording' -> live REC + Stop,
//    WebMCP read-only tool card (zero invoke controls), Circuit Breaker reset button disabled when
//    normal / enabled when tripped / disabled after reset, Class B confirm_once preserves ticketFactors,
//    Context Inbox confirm-send & discard immediate UI update + zero borrow checkbox reset glitches.
// 6. Extension popup.js: #allow disabled until hydrated, Reconnect-Now quick action on 'off'/'waiting',
//    zero dynamic JS (eval/new Function), zero new required manifest permissions.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { TOOL_CATALOG, TOOL_NAMES, LITE_TOOL_NAMES } from '../mcp/catalog.mjs';
import { SETTINGS_SCHEMA, CLIENT_DEFAULT_SETTINGS } from '../mcp/settings-schema.mjs';
import { DEFAULT_INDICATOR_TEXT_LIST } from '../mcp/overlay-strings.mjs';
import { PUBLIC_SUFFIX_DATA } from '../mcp/public-suffix-list.mjs';
import { HARNESS_CATALOG } from '../mcp/harness-catalog.mjs';
import { createCompanionController, buildHandoffActionMessage } from '../extension/library.js';

const ROOT = new URL('../', import.meta.url);
const readText = rel => fs.readFileSync(new URL(rel, ROOT), 'utf8');
const pkg = JSON.parse(readText('package.json'));
const zh = JSON.parse(readText('client/strings/zh.json'));
const en = JSON.parse(readText('client/strings/en.json'));
const mainSource = readText('client/src/main.js');
const swSource = readText('extension/sw.js');
const librarySource = readText('extension/library.js');
const libraryHtml = readText('extension/library.html');
const popupSource = readText('extension/popup.js');
const popupHtml = readText('extension/popup.html');
const manifest = JSON.parse(readText('extension/manifest.json'));

const PLACEHOLDER_RE = /\b(?:TODO|TBD|TBA|FIXME|XXX|placeholder|dummy|mock)\b|\?\?|\[insert\b/i;

// ---------------------------------------------------------------------------
// 1. Locale parity, zero placeholders, client DOM invariants & extension redlines
// ---------------------------------------------------------------------------
{
  const zhKeys = Object.keys(zh).sort();
  const enKeys = Object.keys(en).sort();
  const missingInEn = zhKeys.filter(k => !(k in en));
  const missingInZh = enKeys.filter(k => !(k in zh));
  assert.deepEqual(missingInEn, [], `Missing keys in en.json: ${missingInEn.join(', ')}`);
  assert.deepEqual(missingInZh, [], `Missing keys in zh.json: ${missingInZh.join(', ')}`);

  for (const key of zhKeys) {
    assert.equal(typeof zh[key], 'string', `zh.${key} must be string`);
    assert.equal(typeof en[key], 'string', `en.${key} must be string`);
    assert.ok(zh[key].trim().length > 0, `zh.${key} must not be empty`);
    assert.ok(en[key].trim().length > 0, `en.${key} must not be empty`);
    assert.equal(PLACEHOLDER_RE.test(zh[key]), false, `Placeholder detected in zh.${key}`);
    assert.equal(PLACEHOLDER_RE.test(en[key]), false, `Placeholder detected in en.${key}`);
  }

  for (const m of mainSource.matchAll(/\b(?:t|tr)\('([^']+)'\)/g)) {
    assert.ok(Object.hasOwn(zh, m[1]), `Missing zh key referenced in main.js: ${m[1]}`);
    assert.ok(Object.hasOwn(en, m[1]), `Missing en key referenced in main.js: ${m[1]}`);
  }
  assert.equal(/[：「」]/.test(mainSource), false, 'client/src/main.js must not leak hardcoded Chinese punctuation');

  const settingsCardStart = mainSource.indexOf('function Card(');
  const settingsCardEnd = mainSource.indexOf('const actionKeys=', settingsCardStart);
  assert.ok(settingsCardStart > 0 && settingsCardEnd > settingsCardStart, 'SettingsCard boundaries found');
  const settingsCardBody = mainSource.slice(settingsCardStart, settingsCardEnd);
  const sectionCount = (settingsCardBody.match(/h\('section',\{className:'wcu-section'/g) || []).length;
  assert.equal(sectionCount, 6, 'SettingsCard must preserve exact 6 <section class="wcu-section"> cards');
  assert.equal(mainSource.includes('__WCU_BUILD_PRESETS_MODULE__'), false, 'client/src/main.js must not reference __WCU_BUILD_PRESETS_MODULE__');
  assert.equal(mainSource.includes('data-wincu-presets'), false, 'client/src/main.js must not render data-wincu-presets');
  assert.equal(mainSource.includes('data-wincu-density'), false, 'client/src/main.js must not render data-wincu-density');
  assert.equal(mainSource.includes('cuwinLogo'), false, 'client/src/main.js must not define cuwinLogo');
  assert.equal(mainSource.includes('[data-wincu-native] .wcu-title-row{order:-1}'), false, 'client/src/main.js must not reorder .wcu-title-row');

  // Extension redlines: zero dynamic JS & zero new required manifest permissions
  for (const [name, src] of [
    ['extension/sw.js', swSource],
    ['extension/library.js', librarySource],
    ['extension/popup.js', popupSource],
  ]) {
    assert.equal(/\beval\s*\(/.test(src), false, `${name} must not call eval()`);
    assert.equal(/\bnew\s+Function\s*\(/.test(src), false, `${name} must not use new Function()`);
    assert.equal(/\b(?:TODO|TBD|TBA|FIXME|XXX)\b/.test(src), false, `${name} must not contain placeholders`);
  }
  assert.deepEqual(
    [...(manifest.permissions || [])].sort(),
    ['alarms', 'debugger', 'nativeMessaging', 'sidePanel', 'storage', 'tabGroups', 'tabs'],
    'extension/manifest.json required permissions must remain the same',
  );
}

// ---------------------------------------------------------------------------
// 2. Client Quick Command Palette (Ctrl+Shift+K) & WorkflowRunDialog Direct Send
// ---------------------------------------------------------------------------
function compileClientInMemory() {
  const groups = ['observe', 'input', 'windows', 'other'].map(group => [
    group,
    TOOL_CATALOG.filter(tool => tool.group === group)
      .sort((a, b) => a.uiOrder - b.uiOrder)
      .map(tool => [tool.name]),
  ]);
  const desktopOnlyToolNames = TOOL_CATALOG.filter(tool => tool.desktopOnly).map(tool => tool.name);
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

// Minimal deterministic React hook runtime for mounting QuickCommandPalette & WorkflowRunDialog in Node
function createMiniReact() {
  let activeInstance = null;

  function createElement(type, props, ...children) {
    return { type, props: props || {}, children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false) };
  }

  const React = {
    Fragment: Symbol('Fragment'),
    createElement,
    useState(init) {
      const inst = activeInstance;
      const idx = inst.cursor++;
      if (!(idx in inst.hooks)) {
        inst.hooks[idx] = typeof init === 'function' ? init() : init;
      }
      const setState = next => {
        const prev = inst.hooks[idx];
        const value = typeof next === 'function' ? next(prev) : next;
        if (!Object.is(prev, value)) {
          inst.hooks[idx] = value;
          inst.render();
        }
      };
      return [inst.hooks[idx], setState];
    },
    useRef(init) {
      const inst = activeInstance;
      const idx = inst.cursor++;
      if (!(idx in inst.hooks)) inst.hooks[idx] = { current: init };
      return inst.hooks[idx];
    },
    useCallback(fn, deps) {
      const inst = activeInstance;
      const idx = inst.cursor++;
      const prev = inst.hooks[idx];
      if (!prev || !deps || deps.some((d, i) => !Object.is(d, prev.deps[i]))) {
        inst.hooks[idx] = { fn, deps: deps ? [...deps] : null };
      }
      return inst.hooks[idx].fn;
    },
    useMemo(fn, deps) {
      const inst = activeInstance;
      const idx = inst.cursor++;
      const prev = inst.hooks[idx];
      if (!prev || !deps || deps.some((d, i) => !Object.is(d, prev.deps[i]))) {
        inst.hooks[idx] = { val: fn(), deps: deps ? [...deps] : null };
      }
      return inst.hooks[idx].val;
    },
    useEffect(fn, deps) {
      const inst = activeInstance;
      const idx = inst.cursor++;
      const prev = inst.hooks[idx];
      const changed = !prev || !deps || deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) {
        inst.pendingEffects.push({ idx, fn, deps: deps ? [...deps] : null });
      }
    },
    useLayoutEffect(fn, deps) {
      return React.useEffect(fn, deps);
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const [, setTick] = React.useState(0);
      React.useEffect(() => subscribe(() => setTick(t => t + 1)), [subscribe]);
      return getSnapshot();
    },
  };

  function mountComponent(Component, initialProps) {
    let props = { ...initialProps };
    const inst = {
      hooks: [],
      cursor: 0,
      pendingEffects: [],
      tree: null,
      render() {
        inst.cursor = 0;
        inst.pendingEffects = [];
        activeInstance = inst;
        try {
          inst.tree = Component(props);
        } finally {
          activeInstance = null;
        }
        // Attach lightweight dialog refs for <dialog>
        const attachRefs = node => {
          if (!node || typeof node !== 'object') return;
          if (node.props?.ref && typeof node.props.ref === 'object') {
            if (!node.props.ref.current) {
              const listeners = new Map();
              node.props.ref.current = {
                open: false,
                attrs: {},
                showModal() { this.open = true; },
                close() {
                  this.open = false;
                  for (const fn of listeners.get('close') || []) fn();
                },
                setAttribute(k, v) { this.attrs[k] = v; if (k === 'open') this.open = true; },
                focus() { this.focused = true; },
                addEventListener(type, fn) {
                  if (!listeners.has(type)) listeners.set(type, new Set());
                  listeners.get(type).add(fn);
                },
                removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
              };
            }
          }
          for (const ch of node.children || []) attachRefs(ch);
        };
        attachRefs(inst.tree);
        const effects = inst.pendingEffects.splice(0);
        for (const eff of effects) {
          const prev = inst.hooks[eff.idx];
          if (typeof prev?.cleanup === 'function') prev.cleanup();
          const cleanup = eff.fn();
          inst.hooks[eff.idx] = { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : null };
        }
      },
      update(nextProps) {
        props = { ...props, ...nextProps };
        inst.render();
      },
      unmount() {
        for (const h of inst.hooks) {
          if (typeof h?.cleanup === 'function') h.cleanup();
        }
      },
    };
    inst.render();
    return inst;
  }

  function findAll(tree, pred, out = []) {
    if (!tree || typeof tree !== 'object') return out;
    if (pred(tree)) out.push(tree);
    for (const ch of tree.children || []) findAll(ch, pred, out);
    return out;
  }

  return { React, mountComponent, findAll };
}

async function testClientWorkbenchUx() {
  const { React, mountComponent, findAll } = createMiniReact();
  const windowListeners = new Map();
  const dispatchedEvents = [];
  const clipboardWrites = [];
  const fetchCalls = [];
  const prevFocus = { focused: false, focus() { this.focused = true; } };

  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    fetchCalls.push({ url: u, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
    if (u.includes('/api/workflows?op=list')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            workflows: [
              { name: 'daily-invoice', origin: 'https://billing.example.com', stepCount: 4, aliases: ['invoice'] },
              { name: 'disabled-wf', origin: 'https://off.example.com', stepCount: 2, disabled: true },
            ],
          };
        },
      };
    }
    if (u.includes('/api/workflows') && init.method === 'POST') {
      const body = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            valuesRef: 'vref-single-use-991',
            triggerPrompt: `Run saved workflow "${body.name}" with valuesRef=vref-single-use-991`,
          };
        },
      };
    }
    if (u.includes('/api/turn-report')) {
      return { ok: true, status: 200, async json() { return { ok: true, fileName: 'turn-latest.html' }; } };
    }
    if (u.includes('/api/handoff')) {
      return { ok: true, status: 200, async json() { return { ok: true, active: null, state: 'paused' }; } };
    }
    return { ok: true, status: 200, async json() { return { ok: true }; } };
  };

  const sandboxWindow = {
    __ModuleLoader__: { load(entry) { definition = entry; } },
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { windowListeners.get(type)?.delete(fn); },
    dispatchEvent(ev) {
      dispatchedEvents.push(ev);
      for (const fn of [...(windowListeners.get(ev.type) || [])]) fn(ev);
      return true;
    },
  };

  let definition = null;
  const sandbox = {
    console,
    setTimeout: (fn, ms, ...a) => { const id = setTimeout(fn, ms, ...a); id?.unref?.(); return id; },
    clearTimeout,
    setInterval: (fn, ms, ...a) => { const id = setInterval(fn, ms, ...a); id?.unref?.(); return id; },
    clearInterval,
    AbortController,
    TextDecoder,
    URL,
    URLSearchParams,
    CustomEvent: class CustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail ?? null;
      }
    },
    navigator: {
      clipboard: {
        async writeText(text) { clipboardWrites.push(text); },
      },
    },
    document: {
      activeElement: prevFocus,
      querySelector() { return null; },
    },
    fetch: fetchImpl,
    __wcuEnableTestHooks: true,
    __wcuUpdateDelayMs: -1,
    window: sandboxWindow,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(compileClientInMemory(), sandbox, { filename: 'client/src/main.js' });
  assert.ok(definition && typeof definition.factory === 'function', 'client module loaded in memory');

  const mod = definition.factory(id => {
    if (id === 'react') return React;
    throw new Error('unexpected require: ' + id);
  });
  const ctx = {
    effect: () => {},
    inject: () => {},
    locale: { register: () => {}, bind: () => key => en[key] || key },
    slots: { inject: () => {}, register: () => {} },
  };
  mod.apply(ctx);
  const hooks = sandbox.__wcuTestHooks;
  assert.ok(hooks.QuickCommandPalette, 'QuickCommandPalette test hook exposed');
  assert.ok(hooks.WorkflowRunDialog, 'WorkflowRunDialog test hook exposed');

  // Pure helper checks: Ctrl+Shift+K shortcut, IME guards, filtering
  assert.equal(hooks.isQuickPaletteShortcut({ ctrlKey: true, shiftKey: true, key: 'K', code: 'KeyK' }), true);
  assert.equal(hooks.isQuickPaletteShortcut({ metaKey: true, shiftKey: true, key: 'k' }), true);
  assert.equal(hooks.isQuickPaletteShortcut({ ctrlKey: true, shiftKey: false, key: 'k' }), false, 'plain Ctrl+K must not open settings palette');
  assert.equal(hooks.isQuickPaletteShortcut({ ctrlKey: true, shiftKey: true, key: 'K', isComposing: true }), false, 'IME isComposing must not trigger palette');
  assert.equal(hooks.isQuickPaletteShortcut({ ctrlKey: true, shiftKey: true, key: 'Process', keyCode: 229 }), false, 'IME keyCode=229 must not trigger palette');
  assert.equal(hooks.isImeKeyEvent({ isComposing: true }), true);
  assert.equal(hooks.isImeKeyEvent({ nativeEvent: { isComposing: true } }), true);
  assert.equal(hooks.isImeKeyEvent({ keyCode: 229 }), true);
  assert.equal(hooks.isImeKeyEvent({ key: 'Enter' }), false);

  const sampleCmds = [
    { id: 'run-doctor', title: 'Run Doctor Health Check', desc: 'Re-check layers', keywords: 'doctor 自检' },
    { id: 'workflow:daily-invoice', title: 'daily-invoice', desc: 'billing', keywords: 'invoice 账单' },
  ];
  assert.deepEqual([...hooks.filterQuickCommands(sampleCmds, '')].map(c => c.id), ['run-doctor', 'workflow:daily-invoice']);
  assert.deepEqual([...hooks.filterQuickCommands(sampleCmds, 'doctor')].map(c => c.id), ['run-doctor']);
  assert.deepEqual([...hooks.filterQuickCommands(sampleCmds, '账单')].map(c => c.id), ['workflow:daily-invoice']);
  assert.deepEqual([...hooks.filterQuickCommands(sampleCmds, 'no-such-match')], []);

  // Mount QuickCommandPalette -> closed by default (renders null, zero DOM impact!)
  const toasts = [];
  const launchedWorkflows = [];
  const paletteInst = mountComponent(hooks.QuickCommandPalette, {
    t: key => en[key] || key,
    onToast: toast => { toasts.push(toast); },
    onLaunchWorkflow: wf => { launchedWorkflows.push(wf); },
    recording: false,
  });
  assert.equal(paletteInst.tree, null, 'QuickCommandPalette must render null when closed');

  // IME-composed Ctrl+Shift+K must NOT open palette
  sandboxWindow.dispatchEvent({ type: 'keydown', ctrlKey: true, shiftKey: true, key: 'K', isComposing: true, preventDefault() {} });
  assert.equal(paletteInst.tree, null, 'IME Ctrl+Shift+K must not open palette');

  // Real Ctrl+Shift+K opens palette & fetches saved workflows
  let prevented = false;
  sandboxWindow.dispatchEvent({ type: 'keydown', ctrlKey: true, shiftKey: true, key: 'K', code: 'KeyK', preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  await new Promise(r => setTimeout(r, 20));
  assert.ok(paletteInst.tree && paletteInst.tree.props['data-wincu-cmd-palette'] === 'true', 'Palette dialog rendered on Ctrl+Shift+K');

  // Verify all 4 core commands + enabled saved workflow (and removed toggle-density & disabled workflow excluded)
  const itemIds = findAll(paletteInst.tree, n => Boolean(n.props?.['data-wincu-cmd-item'])).map(n => n.props['data-wincu-cmd-item']);
  for (const required of ['run-doctor', 'pause-resume', 'export-turn-report', 'open-workflows', 'workflow:daily-invoice']) {
    assert.ok(itemIds.includes(required), `Palette must include command ${required}`);
  }
  assert.equal(itemIds.includes('toggle-density'), false, 'Removed toggle-density command must not appear in palette');
  assert.equal(itemIds.includes('workflow:disabled-wf'), false, 'Disabled workflow must not appear in quick launch');

  // IME compositionstart -> Enter inside palette input must NOT execute!
  const inputNode = findAll(paletteInst.tree, n => n.props?.['data-wincu-cmd-palette-input'] === 'true')[0];
  assert.ok(inputNode, 'Palette search input rendered');
  inputNode.props.onCompositionStart();
  inputNode.props.onKeyDown({ key: 'Enter', preventDefault() {} });
  assert.equal(dispatchedEvents.filter(e => e.type === hooks.DOCTOR_RUN_EVENT).length, 0, 'Enter during IME composition must not execute command');
  inputNode.props.onCompositionEnd();
  // Immediate post-composition Enter (<= 40ms) also guarded
  inputNode.props.onKeyDown({ key: 'Enter', preventDefault() {} });
  assert.equal(dispatchedEvents.filter(e => e.type === hooks.DOCTOR_RUN_EVENT).length, 0, 'Enter right after compositionend must be ignored');

  // Filter for "invoice" -> press Enter after IME window -> launches saved workflow!
  await new Promise(r => setTimeout(r, 55));
  findAll(paletteInst.tree, n => n.props?.['data-wincu-cmd-palette-input'] === 'true')[0].props.onChange({ target: { value: 'invoice' } });
  const filteredIds = findAll(paletteInst.tree, n => Boolean(n.props?.['data-wincu-cmd-item'])).map(n => n.props['data-wincu-cmd-item']);
  assert.deepEqual(filteredIds, ['workflow:daily-invoice']);
  findAll(paletteInst.tree, n => n.props?.['data-wincu-cmd-palette-input'] === 'true')[0].props.onKeyDown({ key: 'Enter', preventDefault() {} });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(launchedWorkflows.length, 1);
  assert.equal(launchedWorkflows[0].name, 'daily-invoice');
  assert.equal(paletteInst.tree, null, 'Palette closes after executing item');

  // Reopen palette -> Escape closes & restores focus
  prevFocus.focused = false;
  sandboxWindow.dispatchEvent({ type: 'keydown', ctrlKey: true, shiftKey: true, key: 'K', code: 'KeyK', preventDefault() {} });
  assert.ok(paletteInst.tree, 'Palette reopened');
  findAll(paletteInst.tree, n => n.props?.['data-wincu-cmd-palette-input'] === 'true')[0].props.onKeyDown({ key: 'Escape', preventDefault() {} });
  assert.equal(paletteInst.tree, null, 'Escape closes palette');
  assert.equal(prevFocus.focused, true, 'Escape restores previous focus');

  // Reopen palette -> execute Run Doctor via Enter (index 0)
  sandboxWindow.dispatchEvent({ type: 'keydown', ctrlKey: true, shiftKey: true, key: 'K', code: 'KeyK', preventDefault() {} });
  await new Promise(r => setTimeout(r, 15));
  findAll(paletteInst.tree, n => n.props?.['data-wincu-cmd-palette-input'] === 'true')[0].props.onKeyDown({ key: 'Enter', preventDefault() {} });
  await new Promise(r => setTimeout(r, 15));
  assert.ok(dispatchedEvents.some(e => e.type === hooks.DOCTOR_RUN_EVENT), 'Run Doctor command dispatches wcu:run-doctor');
  paletteInst.unmount();

  // WorkflowRunDialog: direct send bridge + graceful clipboard fallback
  const hostSent = [];
  sandboxWindow.dshDesktop = { chat: { async sendPrompt(text) { hostSent.push(text); return { ok: true }; } } };
  const directRes = await hooks.sendPromptToHostChat('Run workflow demo', { copyFallback: true });
  assert.deepEqual({ ...directRes }, { ok: true, mode: 'host', copied: false });
  assert.deepEqual(hostSent, ['Run workflow demo']);

  // Remove host bridge -> fallback copies to clipboard!
  delete sandboxWindow.dshDesktop;
  clipboardWrites.length = 0;
  let closedDialog = false;
  const wfDialogInst = mountComponent(hooks.WorkflowRunDialog, {
    t: key => en[key] || key,
    workflow: { name: 'daily-invoice', origin: 'https://billing.example.com' },
    initialDetail: {
      ok: true,
      digest: 'sha256:abc',
      workflow: {
        name: 'daily-invoice',
        target: { origin: 'https://billing.example.com' },
        parameters: [{ key: 'month', displayLabel: 'Month', required: true }],
      },
    },
    onClose: () => { closedDialog = true; },
  });
  const paramInput = findAll(wfDialogInst.tree, n => n.props?.['data-wincu-wf-param'] === 'month')[0];
  paramInput.props.onChange({ target: { value: '2026-12' } });
  const mintBtn = findAll(wfDialogInst.tree, n => n.props?.['data-wincu-wf-mint'] === true)[0];
  await mintBtn.props.onClick();
  await new Promise(r => setTimeout(r, 10));

  const copyBtn = findAll(wfDialogInst.tree, n => n.props?.['data-wincu-wf-copy-prompt'] === true)[0];
  const sendNowBtn = findAll(wfDialogInst.tree, n => n.props?.['data-wincu-wf-send-now'] === true)[0];
  assert.ok(copyBtn, 'WorkflowRunDialog retains Copy prompt flow');
  assert.ok(sendNowBtn, 'WorkflowRunDialog exposes one-click Send & Run Now button');
  assert.equal(closedDialog, false);

  // Click Send & Run Now with NO host bridge -> graceful clipboard fallback + status notice
  await sendNowBtn.props.onClick();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(clipboardWrites.length, 1);
  assert.match(clipboardWrites[0], /vref-single-use-991/);
  const fallbackStatus = findAll(wfDialogInst.tree, n => n.props?.['data-wincu-wf-send-status'] === 'fallback-copied')[0];
  assert.ok(fallbackStatus, 'Graceful copy-prompt fallback notice shown when host bridge unavailable');
  assert.equal(closedDialog, false, 'Dialog stays open on fallback so user sees copy notice');

  // Now provide host bridge -> clicking Send & Run Now dispatches directly and dismisses dialog
  const directReceived = [];
  sandboxWindow.dshDesktop = { chat: { async sendPrompt(text) { directReceived.push(text); return true; } } };
  await findAll(wfDialogInst.tree, n => n.props?.['data-wincu-wf-send-now'] === true)[0].props.onClick();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(directReceived.length, 1);
  assert.match(directReceived[0], /vref-single-use-991/);
  assert.equal(closedDialog, true, 'Dialog dismisses after successful direct send');
  wfDialogInst.unmount();
}

// ---------------------------------------------------------------------------
// 3. Extension sw.js: start-recording trusted UI gate, webMcpTools, circuitBreaker persistence, 6-factor ticket
// ---------------------------------------------------------------------------
async function createSwHarness({ initialSessionStorage = {} } = {}) {
  const activeTimeouts = new Set();
  const activeIntervals = new Set();
  const trackedSetTimeout = (fn, ms, ...args) => {
    const id = setTimeout((...a) => { activeTimeouts.delete(id); return fn(...a); }, ms, ...args);
    id?.unref?.();
    activeTimeouts.add(id);
    return id;
  };
  const trackedClearTimeout = id => { activeTimeouts.delete(id); clearTimeout(id); };
  const trackedSetInterval = (fn, ms, ...args) => {
    const id = setInterval(fn, ms, ...args);
    id?.unref?.();
    activeIntervals.add(id);
    return id;
  };
  const trackedClearInterval = id => { activeIntervals.delete(id); clearInterval(id); };
  const cleanup = () => {
    for (const id of [...activeTimeouts]) clearTimeout(id);
    for (const id of [...activeIntervals]) clearInterval(id);
    activeTimeouts.clear();
    activeIntervals.clear();
  };
  const localStore = { allowed: true };
  const sessionStore = { ...initialSessionStorage };
  const runtimeListeners = [];
  const onMessage = async (msg, sender) => {
    for (const fn of runtimeListeners) {
      let replied = false;
      let replyVal;
      const ret = fn(msg, sender, val => { replied = true; replyVal = val; });
      if (ret === true) {
        return await new Promise(resolve => {
          const check = () => (replied ? resolve(replyVal) : setTimeout(check, 2));
          check();
        });
      }
      if (replied) return replyVal;
    }
    return undefined;
  };

  let tabsList = [
    { id: 10, windowId: 1, active: true, incognito: false, url: 'https://app.example.com/dashboard', title: 'App Dashboard' },
    { id: 11, windowId: 1, active: false, incognito: false, url: 'chrome://settings', title: 'Settings' },
    { id: 12, windowId: 2, active: false, incognito: true, url: 'https://secret.example.com/bank', title: 'Incognito' },
  ];
  const debuggerAttached = new Set();
  const debuggerCommands = [];
  const emittedPortMessages = [];
  const nativePort = {
    onMessage: { addListener() {} },
    onDisconnect: { addListener() {} },
    postMessage(m) { emittedPortMessages.push(m); },
    disconnect() {},
  };

  const extId = 'testext1234567890abcdef1234567890';
  const chrome = {
    runtime: {
      id: extId,
      getManifest: () => ({ version: '0.2.0', name: 'DSH Browser Extension' }),
      getURL: path => `chrome-extension://${extId}/${String(path).replace(/^\//, '')}`,
      getContexts: async filter => {
        const all = [
          { contextType: 'SIDE_PANEL', documentId: 'doc-sp-1', documentUrl: `chrome-extension://${extId}/library.html` },
          { contextType: 'POPUP', documentId: 'doc-pop-1', documentUrl: `chrome-extension://${extId}/popup.html` },
        ];
        if (!filter) return all;
        return all.filter(c => (!filter.contextTypes || filter.contextTypes.includes(c.contextType))
          && (!filter.documentIds || filter.documentIds.includes(c.documentId)));
      },
      onMessage: { addListener: fn => runtimeListeners.push(fn) },
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      sendMessage: async () => ({}),
      connectNative: () => nativePort,
    },
    i18n: {
      getMessage: key => key,
      getUILanguage: () => 'en-US',
    },
    storage: {
      onChanged: { addListener() {} },
      local: {
        get: async keys => {
          if (typeof keys === 'string') return { [keys]: localStore[keys] };
          if (Array.isArray(keys)) return Object.fromEntries(keys.map(k => [k, localStore[k]]));
          return { ...localStore };
        },
        set: async obj => { Object.assign(localStore, obj); },
      },
      session: {
        get: async keys => {
          if (typeof keys === 'string') return { [keys]: sessionStore[keys] };
          if (Array.isArray(keys)) return Object.fromEntries(keys.map(k => [k, sessionStore[k]]));
          return { ...sessionStore };
        },
        set: async obj => { Object.assign(sessionStore, obj); },
        remove: async keys => { for (const k of (Array.isArray(keys) ? keys : [keys])) delete sessionStore[k]; },
      },
    },
    tabs: {
      query: async q => tabsList.filter(t => {
        if (q?.active && !t.active) return false;
        if (Number.isInteger(q?.windowId) && t.windowId !== q.windowId) return false;
        return true;
      }),
      get: async id => {
        const found = tabsList.find(t => t.id === id);
        if (!found) throw new Error('No tab with id ' + id);
        return { ...found };
      },
      update: async (id, patch) => {
        const found = tabsList.find(t => t.id === id);
        if (found) Object.assign(found, patch);
        return found;
      },
      onCreated: { addListener() {} },
      onUpdated: { addListener() {} },
      onActivated: { addListener() {} },
      onRemoved: { addListener() {} },
      onDetached: { addListener() {} },
      onAttached: { addListener() {} },
      onMoved: { addListener() {} },
      onReplaced: { addListener() {} },
      group: async () => 1,
      ungroup: async () => {},
    },
    windows: {
      get: async id => ({ id, type: 'normal', incognito: id === 2 }),
      getAll: async () => [{ id: 1, type: 'normal', incognito: false }],
      update: async () => ({}),
      onRemoved: { addListener() {} },
    },
    debugger: {
      getTargets: async () => tabsList.map(t => ({ id: `target-${t.id}`, type: 'page', tabId: t.id, url: t.url, title: t.title })),
      attach: async target => { debuggerAttached.add(target.tabId); },
      detach: async target => { debuggerAttached.delete(target.tabId); },
      sendCommand: async (target, method, params) => {
        debuggerCommands.push({ tabId: target.tabId, method, params });
        if (method === 'Page.getFrameTree') {
          const tab = tabsList.find(t => t.id === target.tabId);
          return { frameTree: { frame: { id: `frame-${target.tabId}`, url: tab?.url || '' } } };
        }
        if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-1' };
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 42 };
        return {};
      },
      onEvent: { addListener() {} },
      onDetach: { addListener() {} },
    },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {},
    },
    alarms: { create: async () => {}, clear: async () => true, onAlarm: { addListener() {} } },
    permissions: { contains: async () => false, onAdded: { addListener() {} }, onRemoved: { addListener() {} } },
    downloads: { onCreated: { addListener() {} }, onChanged: { addListener() {} }, search: async () => [] },
    sidePanel: { setPanelBehavior: async () => {} },
    contextMenus: {
      removeAll: cb => cb?.(),
      create: (_p, cb) => cb?.(),
      update: (_id, _p, cb) => cb?.(),
      remove: async () => {},
      onClicked: { addListener() {}, hasListener: () => false },
    },
    tabGroups: { onRemoved: { addListener() {} }, onUpdated: { addListener() {} } },
  };

  const ctx = {
    console,
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    setInterval: trackedSetInterval,
    clearInterval: trackedClearInterval,
    URL,
    URLSearchParams,
    crypto: globalThis.crypto,
    navigator: { userAgent: 'Chrome/134.0.0.0' },
    chrome,
    importScripts(...files) {
      for (const file of files) {
        const src = fs.readFileSync(new URL(`extension/${file}`, ROOT), 'utf8');
        vm.runInContext(src, ctx, { filename: `extension/${file}` });
      }
    },
  };
  ctx.globalThis = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(swSource, ctx, { filename: 'extension/sw.js' });
  await ctx.getSidePanelState();
  return {
    ctx,
    chrome,
    sessionStore,
    debuggerAttached,
    debuggerCommands,
    emittedPortMessages,
    onMessage,
    cleanup,
    setTabs(next) { tabsList = next; },
    sidePanelSender: { id: extId, documentId: 'doc-sp-1', url: `chrome-extension://${extId}/library.html` },
    untrustedSender: { id: extId, documentId: 'doc-tab-99', url: 'https://evil.example/page', tab: { id: 99 } },
  };
}

async function testSwInteractiveClosure() {
  const sw = await createSwHarness();
  let swRestarted = null;
  try {

  // 1. Untrusted sender MUST be rejected on 'start-recording'
  const untrustedRes = await sw.onMessage({ type: 'start-recording', tabId: 10 }, sw.untrustedSender);
  assert.equal(untrustedRes.ok, false);
  assert.equal(untrustedRes.error, 'UNTRUSTED_SENDER');

  // 2. Protected chrome://settings tab MUST be rejected
  const protectedRes = await sw.onMessage({ type: 'start-recording', tabId: 11 }, sw.sidePanelSender);
  assert.equal(protectedRes.ok, false);
  assert.equal(protectedRes.error, 'INELIGIBLE_TAB');

  // 3. Incognito tab MUST be rejected
  const incognitoRes = await sw.onMessage({ type: 'start-recording', tabId: 12 }, sw.sidePanelSender);
  assert.equal(incognitoRes.ok, false);
  assert.equal(incognitoRes.error, 'INELIGIBLE_TAB');

  // 4. Eligible active https:// tab starts demonstration recording & attaches debugger
  const startRes = await sw.onMessage({ type: 'start-recording' }, sw.sidePanelSender);
  assert.equal(startRes.ok, true, `Expected start-recording to succeed, got ${JSON.stringify(startRes)}`);
  assert.equal(startRes.recording?.origin, 'https://app.example.com');
  assert.ok(startRes.recording?.recordingId);
  assert.equal(sw.debuggerAttached.has(10), true, 'Debugger attached to active eligible tab');

  const livePayload = await sw.onMessage({ type: 'companion-status' }, sw.sidePanelSender);
  assert.equal(livePayload.recording?.origin, 'https://app.example.com');

  // 5. Stop recording detaches & clears recording state
  const stopRes = await sw.onMessage({ type: 'stop-recording' }, sw.sidePanelSender);
  assert.equal(stopRes.recording ?? null, null);
  assert.equal(sw.debuggerAttached.has(10), false);

  // 6. WebMCP tools exposed in buildCompanionPayload() with strict autoInvokeAllowed: false
  vm.runInContext(`
    activeTabId = 10;
    webMcpByTab.set(10, {
      detected: true,
      toolCount: 2,
      toolNames: ['search_orders', 'get_invoice'],
      readOnly: true,
      autoInvokeAllowed: false,
      at: Date.now()
    });
  `, sw.ctx);
  const webMcpPayload = await sw.onMessage({ type: 'companion-status' }, sw.sidePanelSender);
  assert.ok(webMcpPayload.webMcpTools, 'companion-status must expose webMcpTools');
  assert.equal(webMcpPayload.webMcpTools.autoInvokeAllowed, false);
  assert.equal(webMcpPayload.webMcpTools.readOnly, true);
  assert.deepEqual([...webMcpPayload.webMcpTools.toolNames], ['search_orders', 'get_invoice']);
  assert.equal(webMcpPayload.webMcpTools.tools.every(t => t.readOnly === true && t.autoInvokeAllowed === false), true);

  // 7. Circuit breaker sync + chrome.storage.session persistence + SW restart hydration
  assert.equal(webMcpPayload.circuitBreaker.tripped, false);
  for (let i = 0; i < 3; i++) {
    const req = await sw.ctx.dshTabAccess.requestTabBorrow({
      hostSessionId: 'default',
      taskId: `t-${i}`,
      tabs: [{ tabId: 10, access: 'read_only' }],
    });
    await sw.onMessage({ type: 'tab-borrow-deny', requestId: req.requestId }, sw.sidePanelSender);
  }
  const trippedPayload = await sw.onMessage({ type: 'companion-status' }, sw.sidePanelSender);
  assert.equal(trippedPayload.circuitBreaker.tripped, true, '3 consecutive denials trip circuit breaker');
  assert.equal(sw.sessionStore['dsh.sess.circuitBreaker']?.tripped, true, 'Circuit breaker state persisted to chrome.storage.session');
  assert.equal(sw.sessionStore['dsh.sess.denialStates']?.default?.tripped, true, 'Denial states persisted to chrome.storage.session');

  // Simulate SW cold restart from persisted chrome.storage.session -> tripped state survives!
  swRestarted = await createSwHarness({ initialSessionStorage: { ...sw.sessionStore } });
  const hydratedPayload = await swRestarted.onMessage({ type: 'companion-status' }, swRestarted.sidePanelSender);
  assert.equal(hydratedPayload.circuitBreaker.tripped, true, 'Hydrated SW preserves tripped circuit breaker state');

  // Reset circuit breaker clears tripped state & updates chrome.storage.session
  const resetRes = await swRestarted.onMessage({ type: 'policy-reset-circuit-breaker', hostSessionId: 'default' }, swRestarted.sidePanelSender);
  assert.equal(resetRes.ok, true);
  assert.equal(resetRes.circuitBreaker.tripped, false);
  assert.equal(swRestarted.sessionStore['dsh.sess.circuitBreaker']?.tripped, false);

  // 8. Class B confirm_once preserves 6-factor ticketFactors and mints ticket end-to-end
  const factors = {
    taskId: 'task-checkout-1',
    docEpoch: 1,
    targetRecord: 'tab:10:frame-10:btn#checkout-submit',
    actionKind: 'HIGH_RISK_FORM_SUBMIT',
    destination: 'https://app.example.com/checkout',
    summaryHash: 'sha256:intent-submit-order',
  };
  const confirmMsg = buildHandoffActionMessage('confirm_once', { handoffId: 'hf-6f', revision: 1, ticketFactors: factors });
  assert.deepEqual(confirmMsg.ticketFactors, factors);
  const confirmRes = await sw.onMessage(confirmMsg, sw.sidePanelSender);
  assert.equal(confirmRes.ok, true, `confirm_once failed: ${JSON.stringify(confirmRes)}`);
  assert.ok(confirmRes.action?.ticketId, 'sw.js must mint 6-factor confirmation ticket when ticketFactors passed');
  } finally {
    sw.cleanup();
    swRestarted?.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 4. Extension library.js & popup.js interactive UI closure
// ---------------------------------------------------------------------------
class FakeElement {
  constructor(tag, attrs = {}) {
    this.tagName = tag.toUpperCase();
    this.attributes = {};
    this.dataset = {};
    this.children = [];
    this.parentNode = null;
    this.listeners = new Map();
    this.className = '';
    this.id = '';
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.value = '';
    this._text = '';
    this.style = { setProperty() {} };
    for (const [k, v] of Object.entries(attrs)) this.setAttribute(k, v);
  }
  get textContent() {
    if (this.children.length === 0) return this._text;
    return this._text + this.children.map(c => c.textContent).join('');
  }
  set textContent(v) {
    this._text = String(v ?? '');
    this.children = [];
  }
  setAttribute(k, v) {
    const val = v === '' ? '' : String(v);
    this.attributes[k] = val;
    if (k === 'id') this.id = val;
    else if (k === 'class') this.className = val;
    else if (k === 'hidden') this.hidden = true;
    else if (k === 'disabled') this.disabled = true;
    else if (k === 'value') this.value = val;
    else if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[camel] = val;
    }
  }
  getAttribute(k) { return k in this.attributes ? this.attributes[k] : null; }
  get classList() {
    const self = this;
    return {
      toggle(cls, force) {
        const set = new Set(self.className.split(/\s+/).filter(Boolean));
        const has = set.has(cls);
        const want = force === undefined ? !has : Boolean(force);
        if (want) set.add(cls); else set.delete(cls);
        self.className = [...set].join(' ');
        return want;
      },
      contains(cls) { return self.className.split(/\s+/).includes(cls); },
    };
  }
  append(...nodes) {
    for (const n of nodes) {
      if (typeof n === 'string') { this._text += n; continue; }
      if (!n) continue;
      n.parentNode = this;
      this.children.push(n);
    }
  }
  appendChild(n) { this.append(n); return n; }
  replaceChildren(...nodes) { this.children = []; this._text = ''; this.append(...nodes); }
  after(...nodes) {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx < 0) return;
    for (let i = 0; i < nodes.length; i++) {
      nodes[i].parentNode = this.parentNode;
      this.parentNode.children.splice(idx + 1 + i, 0, nodes[i]);
    }
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  async dispatch(type, extra = {}) {
    const ev = { type, target: this, currentTarget: this, isTrusted: true, preventDefault() {}, ...extra };
    for (const fn of [...(this.listeners.get(type) || [])]) await fn(ev);
  }
  focus() { this._focused = true; }
  matches(sel) {
    if (sel.startsWith('#')) return this.id === sel.slice(1);
    if (sel.startsWith('.')) return this.className.split(/\s+/).includes(sel.slice(1));
    const attrM = sel.match(/^([a-z0-9]*)?\[([^\]=]+)(?:="([^"]*)")?\]$/i);
    if (attrM) {
      if (attrM[1] && this.tagName !== attrM[1].toUpperCase()) return false;
      if (!(attrM[2] in this.attributes)) return false;
      return attrM[3] === undefined || this.attributes[attrM[2]] === attrM[3];
    }
    return this.tagName === sel.toUpperCase();
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = node => {
      for (const ch of node.children) {
        if (ch.matches(sel)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

function parseHtml(html) {
  const root = new FakeElement('document');
  const stack = [root];
  const voidTags = new Set(['meta', 'link', 'img', 'input', 'br', 'hr']);
  const tagRe = /<\/?([a-zA-Z0-9-]+)([^>]*)>/g;
  let m;
  while ((m = tagRe.exec(html)) !== null) {
    const raw = m[0];
    const tag = m[1].toLowerCase();
    if (raw.startsWith('</')) {
      while (stack.length > 1 && stack[stack.length - 1].tagName.toLowerCase() !== tag) stack.pop();
      if (stack.length > 1) stack.pop();
      continue;
    }
    const attrs = {};
    for (const am of m[2].matchAll(/([a-zA-Z0-9:-]+)(?:="([^"]*)")?/g)) {
      attrs[am[1]] = am[2] ?? '';
    }
    const el = new FakeElement(tag, attrs);
    stack[stack.length - 1].append(el);
    if (!voidTags.has(tag) && !raw.endsWith('/>')) stack.push(el);
  }
  const byId = id => {
    const walk = node => {
      if (node.id === id) return node;
      for (const ch of node.children) {
        const hit = walk(ch);
        if (hit) return hit;
      }
      return null;
    };
    return walk(root);
  };
  return {
    root,
    head: root.querySelector('head'),
    documentElement: root.querySelector('html') || new FakeElement('html'),
    title: '',
    getElementById: byId,
    querySelector: sel => root.querySelector(sel),
    querySelectorAll: sel => root.querySelectorAll(sel),
    createElement: tag => new FakeElement(tag),
    addEventListener() {},
  };
}

async function testCompanionPanelUi() {
  const doc = parseHtml(libraryHtml);
  const sent = [];
  const factors6 = {
    taskId: 'task-shop-9',
    docEpoch: 2,
    targetRecord: 'tab:101:button[type=submit]',
    actionKind: 'HIGH_RISK_FORM_SUBMIT',
    destination: 'https://shop.example.com/checkout',
    summaryHash: 'sha256:submit-cart',
  };
  const swState = {
    state: 'connected',
    allowed: true,
    version: '0.2.0',
    tabs: [101],
    recording: null,
    userCanceledLock: false,
    policy: { mode: 'balanced', trustedOrigins: {} },
    circuitBreaker: { sessionKey: 'default', consecutiveDenials: 0, tripped: false, effectiveMode: 'balanced' },
    borrowedTabs: [],
    pendingBorrows: [{
      requestId: 'req-borrow-keep',
      hostSessionId: 'default',
      taskId: 'task-keep',
      items: [
        { tabId: 201, origin: 'https://a.example.com', title: 'Tab A', access: 'read_only' },
        { tabId: 202, origin: 'https://b.example.com', title: 'Tab B', access: 'read_write' },
      ],
    }],
    handoff: {
      active: true,
      handoffId: 'hf-class-b',
      revision: 3,
      state: 'awaiting_confirmation',
      privacyCurtain: false,
      reason: 'HIGH_RISK_FORM_SUBMIT',
      summary: 'Submit checkout order',
      tabId: 101,
    },
    pendingConfirmation: {
      handoffId: 'hf-class-b',
      revision: 3,
      state: 'awaiting_confirmation',
      reason: 'HIGH_RISK_FORM_SUBMIT',
      ticketFactors: factors6,
    },
    contextInbox: [
      { id: 'ctx-1', tabId: 101, origin: 'https://docs.example.com', title: 'Doc 1', url: 'https://docs.example.com/1', text: 'Selected snippet', hasSelection: true, truncated: false },
      { id: 'ctx-2', tabId: 101, origin: 'https://docs.example.com', title: 'Doc 2', url: 'https://docs.example.com/2', text: 'Discard snippet', hasSelection: false, truncated: false },
    ],
    downloads: [],
    webMcpTools: {
      tabId: 101,
      detected: true,
      toolCount: 2,
      toolNames: ['read_catalog', 'lookup_sku'],
      tools: [
        { name: 'read_catalog', readOnly: true, autoInvokeAllowed: false },
        { name: 'lookup_sku', readOnly: true, autoInvokeAllowed: false },
      ],
      readOnly: true,
      autoInvokeAllowed: false,
    },
    diagnostics: { windowMs: 30000, truncated: false, droppedCount: 0, network: [], console: [] },
  };

  const api = {
    i18n: { getUILanguage: () => 'en-US', getMessage: () => '' },
    permissions: { contains: async () => false, onAdded: { addListener() {} }, onRemoved: { addListener() {} } },
    downloads: { onCreated: { addListener() {} }, onChanged: { addListener() {} }, search: async () => [] },
    tabs: { query: async () => [{ id: 101, url: 'https://shop.example.com/cart', incognito: false }] },
    runtime: {
      onMessage: { addListener() {} },
      sendMessage: async msg => {
        sent.push(msg);
        if (msg.type === 'companion-status') return structuredClone(swState);
        if (msg.type === 'tab-access-status' || msg.type === 'record-access-status') return { pending: false };
        if (msg.type === 'start-recording') {
          swState.recording = { recordingId: 'rec-ui-abc123', origin: 'https://shop.example.com', deadline: Date.now() + 300000, blockedCount: 0 };
          return { ok: true, recording: { ...swState.recording } };
        }
        if (msg.type === 'stop-recording') {
          swState.recording = null;
          return { ok: true, recording: null };
        }
        if (msg.type === 'handoff-action') {
          return { ok: true, action: { op: msg.op, ticketId: msg.ticketFactors ? 'tkt-6f' : null } };
        }
        if (msg.type === 'policy-reset-circuit-breaker') {
          swState.circuitBreaker = { sessionKey: 'default', consecutiveDenials: 0, tripped: false, effectiveMode: 'balanced' };
          return { ok: true, circuitBreaker: { ...swState.circuitBreaker } };
        }
        if (msg.type === 'context-inbox-send' || msg.type === 'context-inbox-discard') {
          swState.contextInbox = swState.contextInbox.filter(item => item.id !== msg.id);
          return { ok: true };
        }
        return { ok: true };
      },
    },
  };

  const ctrl = createCompanionController({ api, doc, win: { navigator: { platform: 'Win32' } }, lang: 'en', windowId: 1 });
  await ctrl.refresh();

  // A. Tab 2 "Start Demonstration Recording" actually sends 'start-recording' & shows live REC + Stop
  assert.equal(doc.getElementById('workflow-start-btn').hidden, false);
  assert.equal(doc.getElementById('workflow-stop-btn').hidden, true);
  await doc.getElementById('workflow-start-btn').dispatch('click');
  assert.ok(sent.some(m => m.type === 'start-recording' && m.tabId === 101), 'Tab 2 button must send start-recording');
  assert.equal(doc.getElementById('workflow-start-btn').hidden, true, 'Start button hides while recording');
  assert.equal(doc.getElementById('workflow-stop-btn').hidden, false, 'Stop button shows while recording');
  assert.equal(doc.getElementById('workflow-live-summary').hidden, false, 'Live recording summary visible');
  await doc.getElementById('workflow-stop-btn').dispatch('click');
  assert.ok(sent.some(m => m.type === 'stop-recording'));
  assert.equal(doc.getElementById('workflow-start-btn').hidden, false);

  // B. WebMCP Read-Only Tool Card renders discovered tools with read-only badge & autoInvokeAllowed: false
  const webMcpCard = doc.getElementById('settings-webmcp-card');
  const webMcpList = doc.getElementById('webmcp-tools-list');
  assert.equal(webMcpCard.getAttribute('data-auto-invoke-allowed'), 'false');
  assert.equal(webMcpList.hidden, false);
  assert.equal(webMcpList.children.length, 2);
  assert.equal(webMcpList.children[0].getAttribute('data-webmcp-tool'), 'read_catalog');
  assert.equal(webMcpList.children[0].getAttribute('data-auto-invoke-allowed'), 'false');
  assert.ok(webMcpList.children[0].querySelector('[data-webmcp-readonly="true"]'), 'Each WebMCP tool shows read-only badge');
  assert.equal(webMcpCard.querySelectorAll('button').length, 0, 'WebMCP card must have zero invoke buttons');

  // C. Circuit breaker reset button disabled when normal, enabled ONLY when tripped!
  const resetBtn = doc.getElementById('settings-circuit-reset');
  assert.equal(resetBtn.disabled, true, 'Circuit reset button must be disabled when not tripped');
  swState.circuitBreaker = { sessionKey: 'default', consecutiveDenials: 3, tripped: true, effectiveMode: 'strict' };
  await ctrl.refresh();
  assert.equal(resetBtn.disabled, false, 'Circuit reset button must be enabled when tripped');
  await resetBtn.dispatch('click');
  assert.ok(sent.some(m => m.type === 'policy-reset-circuit-breaker'));
  assert.equal(resetBtn.disabled, true, 'Circuit reset button returns to disabled after reset');

  // D. Class B confirm_once preserves 6-factor ticketFactors even when carried on pendingConfirmation
  await doc.getElementById('handoff-btn-confirm').dispatch('click');
  const confirmSent = sent.find(m => m.type === 'handoff-action' && m.op === 'confirm_once');
  assert.ok(confirmSent, 'confirm_once handoff action sent');
  assert.deepEqual(confirmSent.ticketFactors, factors6, '6-factor ticketFactors preserved on confirm_once');

  // E. Pending borrow checkboxes survive background refreshes AND Context Inbox confirm/discard updates immediately
  const borrowBoxes = doc.getElementById('live-borrow-pending-list').querySelectorAll('input');
  assert.equal(borrowBoxes.length, 2);
  borrowBoxes[1].checked = false;
  await borrowBoxes[1].dispatch('change');
  await ctrl.refresh();
  const borrowBoxesAfterRefresh = doc.getElementById('live-borrow-pending-list').querySelectorAll('input');
  assert.equal(borrowBoxesAfterRefresh[1].checked, false, 'Background refresh must not reset user borrow checkbox state');

  assert.equal(doc.getElementById('live-context-list').children.length, 2);
  await doc.getElementById('live-context-list').querySelector('.btn-primary').dispatch('click');
  assert.ok(sent.some(m => m.type === 'context-inbox-send' && m.id === 'ctx-1'));
  assert.equal(doc.getElementById('live-context-list').children.length, 1);
  await doc.getElementById('live-context-list').querySelector('.btn-subtle').dispatch('click');
  assert.ok(sent.some(m => m.type === 'context-inbox-discard' && m.id === 'ctx-2'));
  assert.equal(doc.getElementById('live-context-list').children.length, 0);
  assert.equal(doc.getElementById('live-context-empty').hidden, false);
  ctrl.destroy();
}

async function testPopupReconnectAndHydration() {
  const doc = parseHtml(popupHtml);
  const sent = [];
  let resolveStatus;
  let currentStatus = { state: 'off', allowed: true, version: '0.2.0', tabs: [], userCanceledLock: false };
  const initialStatusPromise = new Promise(resolve => { resolveStatus = resolve; });

  const chrome = {
    runtime: {
      id: 'test-popup-ext',
      getManifest: () => ({ version: '0.2.0' }),
      getURL: p => `chrome-extension://test-popup-ext/${p}`,
      onMessage: { addListener() {} },
      sendMessage: async msg => {
        sent.push(msg);
        if (msg.type === 'companion-status' && sent.filter(m => m.type === 'companion-status').length === 1) {
          return initialStatusPromise;
        }
        if (msg.type === 'reconnect-now') {
          currentStatus = { ...currentStatus, state: 'waiting' };
          return { ...currentStatus };
        }
        if (msg.type === 'companion-status' || msg.type === 'status') return { ...currentStatus };
        return { pending: false };
      },
    },
    i18n: { getMessage: k => k, getUILanguage: () => 'en-US' },
    windows: { getCurrent: async () => ({ id: 1, type: 'normal', incognito: false }) },
    permissions: { contains: async () => false, onAdded: { addListener() {} }, onRemoved: { addListener() {} } },
    downloads: { onCreated: { addListener() {} }, onChanged: { addListener() {} }, search: async () => [] },
    storage: { local: { get: async () => ({}), set: async () => {} } },
    sidePanel: { open: async () => {} },
  };
  const popCtx = {
    console,
    setTimeout,
    clearTimeout,
    document: doc,
    window: { close() {} },
    chrome,
    dshBrowserTools: { openLibrary: async () => true },
  };
  popCtx.globalThis = popCtx;
  vm.createContext(popCtx);
  vm.runInContext(popupSource, popCtx, { filename: 'extension/popup.js' });

  // #allow MUST stay disabled until hydrated!
  assert.equal(doc.getElementById('allow').disabled, true, '#allow must remain disabled before hydration');
  resolveStatus({ ...currentStatus });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(doc.getElementById('allow').disabled, false, '#allow enabled after hydration');

  // Reconnect-Now visible when state='off' and allowed=true
  const reconnectBtn = doc.getElementById('reconnect-now');
  assert.ok(reconnectBtn, 'popup.js must expose #reconnect-now button');
  assert.equal(reconnectBtn.hidden, false, '#reconnect-now visible when off & allowed');

  await reconnectBtn.dispatch('click');
  assert.ok(sent.some(m => m.type === 'reconnect-now'), 'Clicking #reconnect-now sends reconnect-now');
  assert.match(doc.getElementById('hint').textContent, /Reconnect triggered/i);
  assert.equal(reconnectBtn.hidden, false, '#reconnect-now stays visible while waiting');

  // When connected, #reconnect-now hides cleanly
  currentStatus = { state: 'connected', allowed: true, version: '0.2.0', tabs: [], userCanceledLock: false };
  await popCtx.refreshStatus();
  assert.equal(reconnectBtn.hidden, true, '#reconnect-now hidden when connected');
}

await testClientWorkbenchUx();
await testSwInteractiveClosure();
await testCompanionPanelUi();
await testPopupReconnectAndHydration();

console.log(JSON.stringify({
  passed: true,
  suite: 'v7-w6b-workbench-companion-ux',
  localeKeys: Object.keys(zh).length,
  checks: [
    'locale-parity-zero-placeholders-six-section-contract',
    'client-ctrl-shift-k-palette-ime-filter-esc-launch',
    'client-workflow-run-dialog-direct-send-and-copy-fallback',
    'sw-start-recording-trusted-gate-protected-incognito-rejection',
    'sw-webmcp-tools-readonly-circuit-breaker-session-persistence',
    'library-tab2-recording-webmcp-card-circuit-reset-ticket-factors-context-inbox',
    'popup-reconnect-now-and-allow-hydration-guard',
  ],
}));
