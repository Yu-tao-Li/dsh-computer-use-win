// Iteration 4 W12 (Client UI, HandoffCard & WorkflowRunDialog UX Polish) regression suite:
// 1. Symmetric zh.json / en.json locale parity (0 missing keys, 0 empty values, copy budgets,
//    0 hardcoded Chinese punctuation in client/src/main.js, plain-language & empty-state audit)
// 2. [I4-R3] HandoffCard one-click sendPromptToHostChat resume (direct host send, graceful
//    clipboard fallback, unavailable fallback, auto-send on complete -> manualResumeRequired,
//    turn_ended_manual_resume inline send, WCAG AA status contrast)
// 3. [I4-R5] Lightweight two-step inline confirmations with blur/Escape/Cancel auto-reset &
//    ZERO window.confirm popups across:
//    (a) Workflow Draft Discard (Learned workbench + TurnDraftReviewDialog)
//    (b) Learned Note Delete (Learned workbench)
//    (c) Trusted / Allowed Sign-In Sites Revoke All (SettingsCard)
// 4. [I4-R5] 1-click WorkflowRunDialog for zero-param & defaults-ready workflows with clear
//    target summary + optional parameter expand toggle + parameterized workflow compatibility
//    + friendly empty states in Learned workbench
// 5. Dry-run client build assembly into os.tmpdir() with node --check + VM verification and
//    strict zero-touch SHA-256 invariant on mcp/client.js
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';
import { buildClient } from '../scripts/build-client.mjs';

const ROOT = new URL('../', import.meta.url);
const readText = (rel) => fs.readFileSync(new URL(rel, ROOT), 'utf8');
const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

const zh = JSON.parse(readText('client/strings/zh.json'));
const en = JSON.parse(readText('client/strings/en.json'));
const mainSource = readText('client/src/main.js');

const flushMicrotasks = async (rounds = 4) => {
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
};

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
// Minimal deterministic recursive React hook runtime for headless Node tests
// =========================================================================
function createMiniReact() {
  let activeInstance = null;
  let activeMount = null;

  function createElement(type, props, ...children) {
    const rawChildren = children;
    const visibleChildren = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false);
    const mergedProps = { ...(props || {}) };
    if (visibleChildren.length === 1) mergedProps.children = visibleChildren[0];
    else if (visibleChildren.length > 1) mergedProps.children = visibleChildren;
    return { type, props: mergedProps, rawChildren, children: visibleChildren };
  }

  const React = {
    Fragment: Symbol('Fragment'),
    createElement,
    useState(init) {
      const inst = activeInstance;
      const mount = activeMount;
      const idx = inst.cursor++;
      if (!(idx in inst.hooks)) {
        inst.hooks[idx] = typeof init === 'function' ? init() : init;
      }
      const setState = (next) => {
        const prev = inst.hooks[idx];
        const value = typeof next === 'function' ? next(prev) : next;
        if (!Object.is(prev, value)) {
          inst.hooks[idx] = value;
          mount.scheduleRender();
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
      React.useEffect(() => subscribe(() => setTick((t) => t + 1)), [subscribe]);
      return getSnapshot();
    },
  };

  function mountComponent(RootComponent, initialProps) {
    let rootProps = { ...initialProps };
    const instances = new Map();
    let rendering = false;
    let dirty = false;
    let unmounted = false;

    const mount = {
      tree: null,
      scheduleRender() {
        if (unmounted) return;
        if (rendering) {
          dirty = true;
          return;
        }
        mount.render();
      },
      render() {
        if (unmounted) return;
        let passes = 0;
        do {
          dirty = false;
          rendering = true;
          const visited = new Set();
          const collectedEffects = [];
          const renderNode = (node, treePath) => {
            if (node === null || node === undefined || typeof node !== 'object') return node;
            if (Array.isArray(node)) {
              return node.map((child, idx) => renderNode(child, `${treePath}[${idx}]`));
            }
            if (node.type === React.Fragment) {
              return {
                ...node,
                children: (node.rawChildren || node.children || [])
                  .map((child, idx) =>
                    child === null || child === undefined || child === false
                      ? null
                      : renderNode(child, `${treePath}.f${child?.props?.key ?? idx}`),
                  )
                  .filter((c) => c !== null && c !== undefined && c !== false),
              };
            }
            if (typeof node.type === 'function') {
              const keyPart = node.props?.key !== undefined ? `k:${String(node.props.key)}` : '';
              const instKey = `${treePath}:${node.type.name || 'anon'}:${keyPart}`;
              let inst = instances.get(instKey);
              if (!inst || inst.type !== node.type) {
                if (inst) {
                  for (const h of inst.hooks) {
                    if (typeof h?.cleanup === 'function') h.cleanup();
                  }
                }
                inst = { type: node.type, hooks: [], cursor: 0, pendingEffects: [] };
                instances.set(instKey, inst);
              }
              visited.add(instKey);
              inst.cursor = 0;
              inst.pendingEffects = [];
              const prevInst = activeInstance;
              const prevMount = activeMount;
              activeInstance = inst;
              activeMount = mount;
              let rendered;
              try {
                rendered = node.type(node.props || {});
              } finally {
                activeInstance = prevInst;
                activeMount = prevMount;
              }
              for (const eff of inst.pendingEffects.splice(0)) {
                collectedEffects.push({ inst, eff });
              }
              return renderNode(rendered, `${instKey}>`);
            }
            if (node.props?.ref && typeof node.props.ref === 'object' && !node.props.ref.current) {
              const listeners = new Map();
              node.props.ref.current = {
                open: false,
                attrs: {},
                isConnected: true,
                getClientRects: () => [{ width: 100, height: 40 }],
                showModal() {
                  this.open = true;
                },
                close() {
                  this.open = false;
                  for (const fn of listeners.get('close') || []) fn();
                },
                setAttribute(k, v) {
                  this.attrs[k] = v;
                  if (k === 'open') this.open = true;
                },
                focus() {
                  this.focused = true;
                },
                addEventListener(type, fn) {
                  if (!listeners.has(type)) listeners.set(type, new Set());
                  listeners.get(type).add(fn);
                },
                removeEventListener(type, fn) {
                  listeners.get(type)?.delete(fn);
                },
                querySelector() {
                  return null;
                },
                querySelectorAll() {
                  return [];
                },
                contains() {
                  return false;
                },
              };
            }
            return {
              ...node,
              children: (node.rawChildren || node.children || [])
                .map((child, idx) =>
                  child === null || child === undefined || child === false
                    ? null
                    : renderNode(child, `${treePath}.${String(node.type)}[${child?.props?.key ?? idx}]`),
                )
                .filter((c) => c !== null && c !== undefined && c !== false),
            };
          };

          try {
            mount.tree = renderNode(createElement(RootComponent, rootProps), 'root');
            for (const [k, inst] of [...instances.entries()]) {
              if (!visited.has(k)) {
                for (const h of inst.hooks) {
                  if (typeof h?.cleanup === 'function') h.cleanup();
                }
                instances.delete(k);
              }
            }
            for (const { inst, eff } of collectedEffects) {
              const prev = inst.hooks[eff.idx];
              if (typeof prev?.cleanup === 'function') prev.cleanup();
              const slot = { deps: eff.deps, cleanup: null };
              inst.hooks[eff.idx] = slot;
              const cleanup = eff.fn();
              if (typeof cleanup === 'function') slot.cleanup = cleanup;
            }
          } finally {
            rendering = false;
          }
          passes++;
        } while (dirty && passes < 15);
      },
      update(nextProps) {
        rootProps = { ...rootProps, ...nextProps };
        mount.render();
      },
      unmount() {
        unmounted = true;
        for (const inst of instances.values()) {
          for (const h of inst.hooks) {
            if (typeof h?.cleanup === 'function') h.cleanup();
          }
        }
        instances.clear();
        mount.tree = null;
      },
    };

    mount.render();
    return mount;
  }

  return { React, mountComponent };
}

function findAll(node, predicate, acc = []) {
  if (!node || typeof node !== 'object') return acc;
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, predicate, acc);
    return acc;
  }
  if (predicate(node)) acc.push(node);
  for (const ch of node.children || []) findAll(ch, predicate, acc);
  return acc;
}

function collectText(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join('');
  if (typeof node === 'object') return (node.children || []).map(collectText).join('');
  return '';
}

function loadClientRuntime({ fetchImpl, clipboardImpl, dshDesktop } = {}) {
  const { React, mountComponent } = createMiniReact();
  let definition = null;
  const registeredSlots = [];
  const winListeners = new Map();

  const sandboxWindow = {
    __ModuleLoader__: {
      load: (entry) => {
        definition = entry;
      },
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      for (const fn of winListeners.get(ev.type) || []) fn(ev);
      return true;
    },
    ...(dshDesktop ? { dshDesktop } : {}),
  };

  const sandboxDocument = {
    visibilityState: 'visible',
    activeElement: null,
    body: { appendChild() {}, removeChild() {} },
    head: { appendChild() {} },
    documentElement: { clientWidth: 1024, clientHeight: 768 },
    addEventListener() {},
    removeEventListener() {},
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    getElementById() {
      return null;
    },
    createElement(tag) {
      return {
        tagName: tag.toUpperCase(),
        style: {},
        setAttribute() {},
        select() {},
        remove() {},
        click() {},
      };
    },
    execCommand() {
      return false;
    },
  };

  const sandboxNavigator = clipboardImpl ? { clipboard: clipboardImpl } : {};

  return buildClient({ dryRun: true }).then((built) => {
    const unrefTimeout = (fn, ms, ...args) => {
      const id = setTimeout(fn, ms, ...args);
      id?.unref?.();
      return id;
    };
    const unrefInterval = (fn, ms, ...args) => {
      const id = setInterval(fn, ms, ...args);
      id?.unref?.();
      return id;
    };
    const sandbox = {
      console,
      setTimeout: unrefTimeout,
      clearTimeout,
      setInterval: unrefInterval,
      clearInterval,
      AbortController,
      TextDecoder,
      URL,
      URLSearchParams,
      CustomEvent: class CustomEvent {
        constructor(type, init = {}) {
          this.type = type;
          this.detail = init.detail;
        }
      },
      fetch: fetchImpl || (async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) })),
      window: sandboxWindow,
      document: sandboxDocument,
      navigator: sandboxNavigator,
      __wcuEnableTestHooks: true,
      __wcuUpdateDelayMs: -1,
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(built.source, sandbox, { filename: 'client/src/main.js (dryRun)' });
    assert.ok(definition && typeof definition.factory === 'function', 'Client module must register with __ModuleLoader__');

    const mod = definition.factory((name) => {
      if (name === 'react') return React;
      throw new Error('Stub module unavailable: ' + name);
    });

    const settingsListeners = new Set();
    let settingsSnapshot = {
      value: {
        mode: 'lite',
        computerUseEnabled: true,
        browserEnabled: true,
        browserFirst: true,
        browserVisible: true,
        browserApp: 'default',
        browserSignIn: true,
        browserSignInMode: 'allowlist',
        browserSignInMatch: 'subdomains',
        browserSignInIsolation: 'isolated',
        browserSignInSites: ['github.com', 'docs.notion.so'],
        learningMode: 'explicit',
      },
      revision: 1,
      writable: true,
    };
    const settingsCommits = [];

    const scope = {
      getSnapshot: () => settingsSnapshot,
      subscribe: (fn) => {
        settingsListeners.add(fn);
        return () => settingsListeners.delete(fn);
      },
      load: async () => {},
      mutate: async (ops) => {
        settingsCommits.push(ops);
        const nextVal = { ...settingsSnapshot.value };
        for (const op of ops) {
          if (op.op === 'unset') delete nextVal[op.path[0]];
          else nextVal[op.path[0]] = JSON.parse(JSON.stringify(op.value));
        }
        settingsSnapshot = { ...settingsSnapshot, value: nextVal, revision: settingsSnapshot.revision + 1 };
        for (const fn of [...settingsListeners]) fn();
        return true;
      },
    };

    const ctx = {
      effect: () => {},
      locale: {
        register: () => () => {},
        bind: () => (key) => en[key] ?? key,
      },
      slots: {
        inject: (_name, fn) => fn?.(),
        register: (entry, component) => {
          registeredSlots.push({ entry, component });
          return () => {};
        },
      },
      configForms: {
        get: () => scope,
        describe: () => ({
          acceptView: (view) => {
            settingsSnapshot = view.snapshot;
            for (const fn of [...settingsListeners]) fn();
          },
          load: async () => {},
        }),
      },
      inject: (names, fn) => {
        if (Array.isArray(names) && names.includes('configForms')) fn(ctx);
      },
    };
    mod.apply(ctx);
    assert.ok(sandbox.__wcuTestHooks, 'Test hooks must be exposed');
    return {
      hooks: sandbox.__wcuTestHooks,
      sandbox,
      sandboxWindow,
      mountComponent,
      registeredSlots,
      scope,
      getSettingsSnapshot: () => settingsSnapshot,
      settingsCommits,
      built,
    };
  });
}

// =========================================================================
// Suite 1: 100% symmetric zh.json & en.json parity, 0 empty values, copy budgets & jargon audit
// =========================================================================
{
  const zhKeys = Object.keys(zh).sort();
  const enKeys = Object.keys(en).sort();
  assert.deepEqual(zhKeys, enKeys, 'zh.json and en.json must have 100% identical key sets');

  for (const [locale, dict] of Object.entries({ zh, en })) {
    for (const [key, val] of Object.entries(dict)) {
      assert.equal(typeof val, 'string', `${locale}.${key} must be a string`);
      assert.ok(val.trim().length > 0, `${locale}.${key} must not be empty`);
    }
  }

  for (const m of mainSource.matchAll(/\b(?:t|tr)\('([^']+)'\)/g)) {
    assert.ok(m[1] in zh, `Missing zh.json key referenced in main.js: ${m[1]}`);
    assert.ok(m[1] in en, `Missing en.json key referenced in main.js: ${m[1]}`);
  }

  // Zero hardcoded Chinese punctuation in client/src/main.js
  assert.equal(/[：「」]/.test(mainSource), false, 'client/src/main.js must contain zero hardcoded ： or 「」');

  // Zero blocking native window.confirm / alert / prompt calls
  assert.equal(/\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/.test(mainSource), false, 'client/src/main.js must contain ZERO window.confirm/alert/prompt calls');

  // Plain-language & jargon cleanup checks
  assert.equal(/fail-closed/i.test(en.errReason_workflowArtifactAmbiguous), false);
  assert.equal(/circuit breaker/i.test(en.errReason_desktopLoop), false);
  assert.equal(/native pipe/i.test(en.doctorLayer2), false);
  assert.equal(/4-layer/i.test(en.composerDoctorTitle), false);
  assert.equal(/4 层/.test(zh.composerDoctorTitle), false);
  assert.equal(/trigger prompt/i.test(en.wfRunSendFallbackFailed), false);
  assert.equal(/->/.test(en.turnDraftLoadFailed), false);
  assert.equal(/->/.test(en.turnDraftSettingsHint), false);
  assert.ok(en.wfWorkbenchEmpty.includes('Create workflow draft'));
  assert.ok(zh.wfWorkbenchEmpty.includes('生成工作流草稿'));
  assert.ok(en.notesTabEmpty.includes('New note'));
  assert.ok(zh.notesTabEmpty.includes('新建经验'));

  // Copy budgets (identical to test/ui-copy.mjs)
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
        assert.ok([...value].length <= limit, `${locale}.${key} exceeded budget: ${[...value].length} > ${limit}`);
      }
    }
  }
}

// =========================================================================
// Suite 2: [I4-R3] HandoffCard one-click sendPromptToHostChat resume + fallback + inline feedback
// =========================================================================
{
  const hostSent = [];
  const clipboardWrites = [];
  const handoffPosts = [];
  let nextCompleteManual = false;

  const rt = await loadClientRuntime({
    dshDesktop: {
      chat: {
        async sendPrompt(text) {
          hostSent.push(text);
          return { ok: true };
        },
      },
    },
    clipboardImpl: {
      async writeText(text) {
        clipboardWrites.push(text);
      },
    },
    fetchImpl: async (url, init = {}) => {
      const u = String(url);
      if (u === '/dsh-computer-use-win/api/handoff' && init.method === 'POST') {
        const body = JSON.parse(init.body);
        handoffPosts.push(body);
        if (body.op === 'complete' && nextCompleteManual) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              state: 'idle',
              revision: 12,
              manualResumeRequired: true,
              manualResumePrompt: 'Manual step complete. Inspect page read-only then continue.',
              handoff: { handoffId: body.handoffId, state: 'completed' },
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, state: 'idle', revision: 12 }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, state: 'idle', active: null, revision: 12 }) };
    },
  });

  const store = rt.hooks.createHandoffClientStore();
  const tEn = (k) => en[k] ?? k;

  // 2a) Manual-resume card with host chat bridge -> 1-click send + inline success confirmation
  const manualPrompt = 'Resume now: verify checkout state read-only first.';
  const cardManual = rt.mountComponent(rt.hooks.HandoffCard, {
    record: null,
    manualResume: { prompt: manualPrompt, handoffId: 'hf-m1', sendKind: '' },
    t: tEn,
    store,
  });
  const sendBtn = findAll(cardManual.tree, (n) => n.props?.['data-wincu-handoff-send-resume'] === true)[0];
  const copyBtn = findAll(cardManual.tree, (n) => n.props?.['data-wincu-handoff-copy-resume'] === true)[0];
  assert.ok(sendBtn, 'HandoffCard manual-resume renders primary Send continue to chat button');
  assert.equal(sendBtn.props['data-primary'], true, 'Send continue button is the primary action');
  assert.ok(copyBtn, 'HandoffCard keeps secondary Copy continue prompt button');

  await sendBtn.props.onClick();
  await flushMicrotasks();
  assert.deepEqual(hostSent, [manualPrompt], 'Clicking Send continue dispatches manualResumePrompt via sendPromptToHostChat');
  assert.equal(clipboardWrites.length, 0, 'Clipboard is untouched when host chat bridge succeeds');
  const sentStatus = findAll(cardManual.tree, (n) => n.props?.['data-wincu-handoff-resume-status'] === 'sent')[0];
  assert.ok(sentStatus, 'Inline confirmation feedback renders with data-wincu-handoff-resume-status="sent"');
  assert.equal(sentStatus.props.role, 'status');
  assert.equal(sentStatus.props['data-tone'], 'success');
  assert.equal(collectText(sentStatus), en.handoffResumeSent);
  cardManual.unmount();

  // 2b) Manual-resume card WITHOUT host chat bridge -> graceful clipboard fallback + warning notice
  delete rt.sandboxWindow.dshDesktop;
  hostSent.length = 0;
  clipboardWrites.length = 0;
  const cardFallback = rt.mountComponent(rt.hooks.HandoffCard, {
    record: null,
    manualResume: { prompt: manualPrompt, handoffId: 'hf-m2', sendKind: '' },
    t: tEn,
    store,
  });
  const sendFallbackBtn = findAll(cardFallback.tree, (n) => n.props?.['data-wincu-handoff-send-resume'] === true)[0];
  await sendFallbackBtn.props.onClick();
  await flushMicrotasks();
  assert.deepEqual(clipboardWrites, [manualPrompt], 'Falls back to copying manualResumePrompt when host bridge unavailable');
  const fbStatus = findAll(cardFallback.tree, (n) => n.props?.['data-wincu-handoff-resume-status'] === 'fallback-copied')[0];
  assert.ok(fbStatus, 'Inline clipboard-fallback feedback renders cleanly');
  assert.equal(fbStatus.props['data-tone'], 'warning');
  assert.equal(collectText(fbStatus), en.handoffResumeFallbackCopied);
  cardFallback.unmount();

  // 2c) Manual-resume card WITHOUT host bridge AND WITHOUT clipboard -> graceful error notice
  rt.sandbox.navigator = {};
  const cardNoClip = rt.mountComponent(rt.hooks.HandoffCard, {
    record: null,
    manualResume: { prompt: manualPrompt, handoffId: 'hf-m3', sendKind: '' },
    t: tEn,
    store,
  });
  await findAll(cardNoClip.tree, (n) => n.props?.['data-wincu-handoff-send-resume'] === true)[0].props.onClick();
  await flushMicrotasks();
  const failStatus = findAll(cardNoClip.tree, (n) => n.props?.['data-wincu-handoff-resume-status'] === 'fallback-failed')[0];
  assert.ok(failStatus, 'Graceful fallback-failed inline status renders when both bridge & clipboard unavailable');
  assert.equal(failStatus.props['data-tone'], 'error');
  cardNoClip.unmount();

  // 2d) Active handoff card: clicking primary Resume ("I'm done, continue") when server returns
  //     manualResumeRequired / manualResumePrompt auto-invokes sendPromptToHostChat and records sent status!
  const callbackSent = [];
  nextCompleteManual = true;
  const activeRec = {
    handoffId: 'hf-active-1',
    state: 'awaiting_human',
    privacyCurtain: true,
    outcomeState: 'not_dispatched',
    riskLevel: 'high',
    revision: 11,
    sessionId: 'sess-r3',
    where: { domain: 'bank.example.com' },
    whatToDo: { headline: 'Finish 2FA', instruction: 'Complete OTP verification' },
  };
  store.applySnapshot({ state: 'awaiting_human', active: activeRec, current: activeRec, revision: 11 });
  const cardActive = rt.mountComponent(rt.hooks.HandoffCard, {
    record: activeRec,
    manualResume: null,
    t: tEn,
    store,
    onRunPrompt: async (promptText) => {
      callbackSent.push(promptText);
      return true;
    },
  });
  const completeBtn = findAll(cardActive.tree, (n) => n.props?.['data-wincu-handoff-action'] === 'complete')[0];
  assert.ok(completeBtn, 'Active HandoffCard renders primary complete/resume button');
  await completeBtn.props.onClick();
  await flushMicrotasks();
  assert.equal(handoffPosts.some((p) => p.op === 'complete' && p.handoffId === 'hf-active-1'), true);
  assert.deepEqual(
    callbackSent,
    ['Manual step complete. Inspect page read-only then continue.'],
    'Completing handoff with manualResumeRequired automatically sends manualResumePrompt via sendPromptToHostChat',
  );
  assert.equal(store.getSnapshot().manualResume?.sendKind, 'sent', 'Store records inline sent confirmation for HandoffDock');
  cardActive.unmount();

  // 2e) Active handoff card with turn_ended_manual_resume inline send button
  const turnEndedSent = [];
  const turnEndedRec = {
    ...activeRec,
    handoffId: 'hf-turn-end',
    suspendMode: 'turn_ended_manual_resume',
    manualResumePrompt: 'Turn ended prompt: verify then continue.',
  };
  const cardTurnEnded = rt.mountComponent(rt.hooks.HandoffCard, {
    record: turnEndedRec,
    manualResume: null,
    t: tEn,
    store,
    onRunPrompt: async (p) => {
      turnEndedSent.push(p);
      return true;
    },
  });
  const inlineSendBtn = findAll(cardTurnEnded.tree, (n) => n.props?.['data-wincu-handoff-send-resume'] === true)[0];
  assert.ok(inlineSendBtn, 'turn_ended_manual_resume renders inline one-click Send button');
  await inlineSendBtn.props.onClick();
  await flushMicrotasks();
  assert.deepEqual(turnEndedSent, ['Turn ended prompt: verify then continue.']);
  assert.ok(findAll(cardTurnEnded.tree, (n) => n.props?.['data-wincu-handoff-resume-status'] === 'sent')[0]);
  cardTurnEnded.unmount();

  // 2f) WCAG AA contrast verification for HandoffCard success token in light & dark themes
  assert.ok(mainSource.includes('--wcu-hf-ok:var(--dsw-alias-state-success-primary,#156f40)'));
  assert.ok(mainSource.includes('--wcu-hf-ok:var(--dsw-alias-state-success-primary,#4ade80)'));
  assert.ok(contrastRatio('#156f40', '#ffffff') >= 4.5, 'Light success token meets WCAG AA');
  assert.ok(contrastRatio('#4ade80', '#232324') >= 4.5, 'Dark success token meets WCAG AA');
}

// =========================================================================
// Suite 3: [I4-R5] Destructive Action Two-Step Inline Confirmations (Zero window.confirm)
//          (a) Draft Discard (Learned + TurnDraftReviewDialog)
//          (b) Learned Note Delete
//          (c) Trusted / Allowed Sign-In Sites Revoke All
// =========================================================================
{
  const apiPosts = [];
  let experienceState = {
    ok: true,
    mode: 'explicit',
    frequency: 'weekly',
    notes: 1,
    apps: [
      {
        key: 'win:notepad',
        label: 'Notepad',
        kind: 'window',
        notes: [
          { id: 'note-1', text: 'Press Ctrl+S before closing.', kind: 'do', source: 'user', shown: 3, wins: 3, losses: 0, off: false },
        ],
      },
    ],
    workflows: [],
    workflowCount: 0,
    pending: 0,
    lastResult: null,
    reviewing: false,
    queued: false,
  };
  let draftsState = [
    { draftId: 'draft-1', title: 'Export Q4 report', expectedOrigin: 'https://bi.example.com', stepCount: 4, draftDigest: 'sha256:draft1' },
  ];

  const rt = await loadClientRuntime({
    fetchImpl: async (url, init = {}) => {
      const u = String(url);
      const method = String(init.method || 'GET').toUpperCase();
      const body = init.body ? JSON.parse(init.body) : undefined;
      if (method === 'POST') apiPosts.push({ url: u, body });

      if (u === '/dsh-computer-use-win/api/experience') {
        if (method === 'POST' && body?.op === 'delete') {
          experienceState.apps[0].notes = experienceState.apps[0].notes.filter((n) => n.id !== body.id);
          experienceState.notes = experienceState.apps[0].notes.length;
          experienceState.apps = experienceState.apps.filter((a) => a.notes.length > 0);
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(experienceState)) };
      }
      if (u.startsWith('/dsh-computer-use-win/api/workflows?op=list')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, workflows: [], drafts: draftsState, pendingDriftTotal: 0 }) };
      }
      if (u.startsWith('/dsh-computer-use-win/api/workflows?op=draft-detail')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            draftDigest: 'sha256:draft1',
            draft: { draftId: 'draft-1', title: 'Export Q4 report', expectedOrigin: 'https://bi.example.com', steps: [{ type: 'click', textHint: 'Export' }] },
          }),
        };
      }
      if (u === '/dsh-computer-use-win/api/workflows' && method === 'POST' && body?.op === 'draft-discard') {
        draftsState = draftsState.filter((d) => d.draftId !== body.draftId);
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      if (u.startsWith('/dsh-computer-use-win/api/recipes?op=list')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, recipes: [], rejected: [] }) };
      }
      if (u.startsWith('/dsh-computer-use-win/api/browser-signin')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, profiles: [] }) };
      }
      if (u.startsWith('/dsh-computer-use-win/api/browser-extension')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, available: true, browsers: [] }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });

  const tEn = (k) => en[k] ?? k;

  // 3a) Learned workbench: Workflow Draft Discard inline confirmation (auto-reset on blur / Escape / Cancel)
  const learnedInst = rt.mountComponent(rt.hooks.Learned, { t: tEn, mode: 'explicit' });
  await flushMicrotasks();
  const viewBtn = findAll(learnedInst.tree, (n) => n.props?.['data-wincu-learned-view'] === true)[0];
  assert.ok(viewBtn, 'Learned View button renders');
  viewBtn.props.onClick();
  await flushMicrotasks();

  // First click on Draft Discard must NOT discard immediately
  const discardBtn1 = findAll(learnedInst.tree, (n) => n.props?.['data-wincu-draft-discard'] === 'draft-1')[0];
  assert.ok(discardBtn1, 'Draft Discard button renders');
  discardBtn1.props.onClick();
  assert.equal(apiPosts.filter((p) => p.body?.op === 'draft-discard').length, 0, 'First click on Draft Discard must not POST draft-discard');
  let draftConfirmBar = findAll(learnedInst.tree, (n) => n.props?.['data-wincu-draft-discard-confirm'] === 'draft-1')[0];
  assert.ok(draftConfirmBar, 'Inline draft discard confirmation renders after first click');

  // Auto-reset on blur outside container
  draftConfirmBar.props.onBlur({ currentTarget: { contains: () => false }, relatedTarget: null });
  assert.equal(findAll(learnedInst.tree, (n) => n.props?.['data-wincu-draft-discard-confirm'] === 'draft-1').length, 0, 'Draft discard confirm auto-resets on blur');

  // Re-open -> Escape auto-resets
  findAll(learnedInst.tree, (n) => n.props?.['data-wincu-draft-discard'] === 'draft-1')[0].props.onClick();
  draftConfirmBar = findAll(learnedInst.tree, (n) => n.props?.['data-wincu-draft-discard-confirm'] === 'draft-1')[0];
  draftConfirmBar.props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(findAll(learnedInst.tree, (n) => n.props?.['data-wincu-draft-discard-confirm'] === 'draft-1').length, 0, 'Draft discard confirm auto-resets on Escape');

  // Re-open -> Cancel button auto-resets
  findAll(learnedInst.tree, (n) => n.props?.['data-wincu-draft-discard'] === 'draft-1')[0].props.onClick();
  findAll(learnedInst.tree, (n) => n.props?.['data-wincu-draft-discard-no'] === 'draft-1')[0].props.onClick();
  assert.equal(findAll(learnedInst.tree, (n) => n.props?.['data-wincu-draft-discard-confirm'] === 'draft-1').length, 0, 'Draft discard confirm resets on Cancel');
  assert.equal(apiPosts.filter((p) => p.body?.op === 'draft-discard').length, 0);

  // Re-open -> Confirm executes draft-discard!
  findAll(learnedInst.tree, (n) => n.props?.['data-wincu-draft-discard'] === 'draft-1')[0].props.onClick();
  await findAll(learnedInst.tree, (n) => n.props?.['data-wincu-draft-discard-yes'] === 'draft-1')[0].props.onClick();
  await flushMicrotasks();
  assert.equal(apiPosts.filter((p) => p.body?.op === 'draft-discard' && p.body?.draftId === 'draft-1').length, 1, 'Confirm discard fires POST draft-discard');

  // Empty workflows workbench now renders plain-language empty state!
  const wfEmptyNode = findAll(learnedInst.tree, (n) => n.props?.['data-wincu-wf-empty'] === 'true')[0];
  assert.ok(wfEmptyNode, 'Workflows tab shows friendly empty state when workflows, drafts, and recipes are empty');
  assert.equal(collectText(wfEmptyNode), en.wfWorkbenchEmpty);

  // Verify wfSearchEmpty when workflows exist but filter has zero matches
  const searchRt = await loadClientRuntime({
    fetchImpl: async (url) => {
      const u = String(url);
      if (u === '/dsh-computer-use-win/api/experience') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            mode: 'explicit',
            notes: 0,
            apps: [],
            workflows: [{ name: 'monthly-report', origin: 'https://erp.example.com', stepCount: 3, aliases: ['report'] }],
            workflowCount: 1,
            pending: 0,
          }),
        };
      }
      if (u.startsWith('/dsh-computer-use-win/api/workflows?op=list')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, workflows: [], drafts: [], pendingDriftTotal: 0 }) };
      }
      if (u.startsWith('/dsh-computer-use-win/api/recipes?op=list')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, recipes: [], rejected: [] }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  const searchInst = searchRt.mountComponent(searchRt.hooks.Learned, { t: (k) => zh[k] ?? k, mode: 'explicit' });
  await flushMicrotasks();
  findAll(searchInst.tree, (n) => n.props?.['data-wincu-learned-view'] === true)[0].props.onClick();
  await flushMicrotasks();
  const searchInput = findAll(searchInst.tree, (n) => n.props?.['data-wincu-wf-search'] === true)[0];
  searchInput.props.onChange({ target: { value: 'zzzz-no-match' } });
  const searchEmptyNode = findAll(searchInst.tree, (n) => n.props?.['data-wincu-wf-search-empty'] === 'true')[0];
  assert.ok(searchEmptyNode, 'Non-matching workflow search renders plain-language empty state');
  assert.match(collectText(searchEmptyNode), /zzzz-no-match/, 'Search empty state names the query');
  searchInst.unmount();

  // 3b) Learned Note Delete inline confirmation (auto-reset on blur / Escape / Cancel)
  findAll(learnedInst.tree, (n) => n.props?.['data-wincu-learned-tab'] === 'notes')[0].props.onClick();
  const noteDelBtn = findAll(learnedInst.tree, (n) => n.props?.['data-wincu-note-delete'] === 'note-1')[0];
  assert.ok(noteDelBtn, 'Learned Note Delete button renders');
  noteDelBtn.props.onClick();
  assert.equal(apiPosts.filter((p) => p.body?.op === 'delete').length, 0, 'First click on Note Delete must not POST delete');
  let noteConfirm = findAll(learnedInst.tree, (n) => n.props?.['data-wincu-note-delete-confirm'] === 'note-1')[0];
  assert.ok(noteConfirm, 'Inline note delete confirmation renders after first click');

  // Focusing inside the container must NOT reset confirmation
  const fakeInsideTarget = {};
  noteConfirm.props.onBlur({ currentTarget: { contains: (el) => el === fakeInsideTarget }, relatedTarget: fakeInsideTarget });
  assert.equal(findAll(learnedInst.tree, (n) => n.props?.['data-wincu-note-delete-confirm'] === 'note-1').length, 1, 'Focus moving within confirm group keeps confirmation open');

  // Blur outside resets confirmation
  noteConfirm.props.onBlur({ currentTarget: { contains: () => false }, relatedTarget: null });
  assert.equal(findAll(learnedInst.tree, (n) => n.props?.['data-wincu-note-delete-confirm'] === 'note-1').length, 0, 'Note delete confirm auto-resets on blur outside');

  // Re-open -> Cancel resets -> Re-open -> Confirm deletes note!
  findAll(learnedInst.tree, (n) => n.props?.['data-wincu-note-delete'] === 'note-1')[0].props.onClick();
  findAll(learnedInst.tree, (n) => n.props?.['data-wincu-note-delete-no'] === 'note-1')[0].props.onClick();
  assert.equal(apiPosts.filter((p) => p.body?.op === 'delete').length, 0);

  findAll(learnedInst.tree, (n) => n.props?.['data-wincu-note-delete'] === 'note-1')[0].props.onClick();
  await findAll(learnedInst.tree, (n) => n.props?.['data-wincu-note-delete-yes'] === 'note-1')[0].props.onClick();
  await flushMicrotasks();
  assert.equal(apiPosts.filter((p) => p.body?.op === 'delete' && p.body?.id === 'note-1').length, 1, 'Confirm note delete fires POST delete');
  const notesEmptyNode = findAll(learnedInst.tree, (n) => n.props?.['data-wincu-notes-empty'] === 'true')[0];
  assert.ok(notesEmptyNode, 'Notes tab shows friendly empty state once all notes are deleted');
  assert.equal(collectText(notesEmptyNode), en.notesTabEmpty);
  learnedInst.unmount();

  // 3b-ii) TurnDraftReviewDialog Draft Discard inline confirmation
  let discardedCallbackFired = false;
  let turnDialogClosed = false;
  const turnDraftInst = rt.mountComponent(rt.hooks.TurnDraftReviewDialog, {
    draftId: 'draft-1',
    initialDraft: { title: 'Export Q4 report' },
    t: tEn,
    onClose: () => {
      turnDialogClosed = true;
    },
    onDiscarded: () => {
      discardedCallbackFired = true;
    },
  });
  await flushMicrotasks();
  const tdDiscardBtn = findAll(turnDraftInst.tree, (n) => n.props?.['data-wincu-turn-draft-discard'] === true)[0];
  assert.ok(tdDiscardBtn, 'TurnDraftReviewDialog renders Discard button');
  const beforeTdCount = apiPosts.filter((p) => p.body?.op === 'draft-discard').length;
  tdDiscardBtn.props.onClick();
  assert.equal(apiPosts.filter((p) => p.body?.op === 'draft-discard').length, beforeTdCount, 'First click in TurnDraftReviewDialog opens inline confirm without discarding');
  const tdConfirmBar = findAll(turnDraftInst.tree, (n) => n.props?.['data-wincu-turn-draft-discard-confirm'] === true)[0];
  assert.ok(tdConfirmBar, 'TurnDraftReviewDialog renders inline discard confirmation');
  tdConfirmBar.props.onBlur({ currentTarget: { contains: () => false }, relatedTarget: null });
  assert.equal(findAll(turnDraftInst.tree, (n) => n.props?.['data-wincu-turn-draft-discard-confirm'] === true).length, 0, 'TurnDraftReviewDialog discard confirm auto-resets on blur');

  findAll(turnDraftInst.tree, (n) => n.props?.['data-wincu-turn-draft-discard'] === true)[0].props.onClick();
  await findAll(turnDraftInst.tree, (n) => n.props?.['data-wincu-turn-draft-discard-yes'] === true)[0].props.onClick();
  await flushMicrotasks();
  assert.equal(apiPosts.filter((p) => p.body?.op === 'draft-discard').length, beforeTdCount + 1);
  assert.equal(discardedCallbackFired, true);
  assert.equal(turnDialogClosed, true);
  turnDraftInst.unmount();

  // 3c) Trusted / Allowed Sign-In Sites Revoke All inline confirmation in SettingsCard
  const settingsSlot = rt.registeredSlots.find((s) => s.entry.name === 'settings.section');
  assert.ok(settingsSlot, 'SettingsCard slot registered');
  const settingsInst = rt.mountComponent(settingsSlot.component, {
    ...settingsSlot.entry.inject(),
    t: tEn,
  });
  await flushMicrotasks();

  // Open Keep scope details panel so allowlist is interactive
  const signInPanel = findAll(settingsInst.tree, (n) => n.props?.['data-wincu-signin-panel'] === true)[0];
  assert.ok(signInPanel, 'Sign-in scope panel renders');
  signInPanel.props.onToggle({ currentTarget: { open: true } });
  await flushMicrotasks();

  const revokeAllBtn = findAll(settingsInst.tree, (n) => n.props?.['data-wincu-signin-revoke-all'] === true)[0];
  assert.ok(revokeAllBtn, 'Trusted/Allowed Sites Revoke All button renders when sites exist');
  assert.equal(rt.getSettingsSnapshot().value.browserSignInSites.length, 2);

  // First click shows inline confirmation without modifying browserSignInSites
  revokeAllBtn.props.onClick();
  assert.deepEqual(rt.getSettingsSnapshot().value.browserSignInSites, ['github.com', 'docs.notion.so'], 'First click on Revoke All must not mutate browserSignInSites');
  let revokeBar = findAll(settingsInst.tree, (n) => n.props?.['data-wincu-signin-revoke-all-confirm-bar'] === true)[0];
  assert.ok(revokeBar, 'Inline Revoke All confirmation bar renders');
  assert.match(collectText(revokeBar), /2/, 'Revoke All confirmation prompt names site count');

  // Auto-reset on blur
  revokeBar.props.onBlur({ currentTarget: { contains: () => false }, relatedTarget: null });
  assert.equal(findAll(settingsInst.tree, (n) => n.props?.['data-wincu-signin-revoke-all-confirm-bar'] === true).length, 0, 'Revoke All confirmation auto-resets on blur');

  // Re-open -> Escape auto-resets
  findAll(settingsInst.tree, (n) => n.props?.['data-wincu-signin-revoke-all'] === true)[0].props.onClick();
  revokeBar = findAll(settingsInst.tree, (n) => n.props?.['data-wincu-signin-revoke-all-confirm-bar'] === true)[0];
  revokeBar.props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(findAll(settingsInst.tree, (n) => n.props?.['data-wincu-signin-revoke-all-confirm-bar'] === true).length, 0, 'Revoke All confirmation auto-resets on Escape');

  // Re-open -> Cancel resets
  findAll(settingsInst.tree, (n) => n.props?.['data-wincu-signin-revoke-all'] === true)[0].props.onClick();
  findAll(settingsInst.tree, (n) => n.props?.['data-wincu-signin-revoke-all-cancel'] === true)[0].props.onClick();
  assert.equal(findAll(settingsInst.tree, (n) => n.props?.['data-wincu-signin-revoke-all-confirm-bar'] === true).length, 0);
  assert.deepEqual(rt.getSettingsSnapshot().value.browserSignInSites, ['github.com', 'docs.notion.so']);

  // Re-open -> Confirm revokes all trusted/allowed sites cleanly!
  findAll(settingsInst.tree, (n) => n.props?.['data-wincu-signin-revoke-all'] === true)[0].props.onClick();
  findAll(settingsInst.tree, (n) => n.props?.['data-wincu-signin-revoke-all-confirm'] === true)[0].props.onClick();
  await flushMicrotasks(8);
  assert.deepEqual(rt.getSettingsSnapshot().value.browserSignInSites, [], 'Confirm Revoke All clears browserSignInSites');
  const revokedBanner = findAll(settingsInst.tree, (n) => n.props?.['data-wincu-signin-clear-status'] === 'success')[0];
  assert.ok(revokedBanner && collectText(revokedBanner).includes(en.signInSitesRevokedAll), 'Shows inline confirmation alert after revoking all sites');
  settingsInst.unmount();
}

// =========================================================================
// Suite 4: [I4-R5] 1-Click WorkflowRunDialog (zero-param & defaults-ready) + Target Summary
// =========================================================================
{
  const hostSent = [];
  const clipboardWrites = [];
  const mintedBodies = [];

  const rt = await loadClientRuntime({
    dshDesktop: {
      chat: {
        async sendPrompt(text) {
          hostSent.push(text);
          return { ok: true };
        },
      },
    },
    clipboardImpl: {
      async writeText(text) {
        clipboardWrites.push(text);
      },
    },
    fetchImpl: async (url, init = {}) => {
      const u = String(url);
      if (u === '/dsh-computer-use-win/api/workflows' && init.method === 'POST') {
        const body = JSON.parse(init.body);
        mintedBodies.push(body);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            valuesRef: 'wval_oneclick_42',
            triggerPrompt: `Run workflow "${body.name}" with valuesRef=wval_oneclick_42`,
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });

  const tEn = (k) => en[k] ?? k;

  // 4a) Zero-param workflow: direct 1-click Run with target summary, zero empty form fields
  let zeroClosed = false;
  const zeroInst = rt.mountComponent(rt.hooks.WorkflowRunDialog, {
    t: tEn,
    workflow: { name: 'daily-standup', origin: 'https://ops.example.com', stepCount: 4 },
    initialDetail: {
      ok: true,
      digest: 'sha256:zero1',
      workflow: {
        name: 'daily-standup',
        target: { origin: 'https://ops.example.com' },
        steps: [{ type: 'navigate' }, { type: 'click' }, { type: 'click' }, { type: 'verify' }],
        parameters: [],
      },
    },
    onClose: () => {
      zeroClosed = true;
    },
  });
  const zeroDialog = findAll(zeroInst.tree, (n) => n.props?.['data-wincu-wf-run-dialog'] === 'daily-standup')[0];
  assert.equal(zeroDialog.props['data-one-click'], 'true', 'Zero-param workflow enables 1-click mode');
  const targetSummary = findAll(zeroInst.tree, (n) => n.props?.['data-wincu-wf-target-summary'] === 'true')[0];
  assert.ok(targetSummary, 'Target summary box is shown');
  assert.match(collectText(targetSummary), /https:\/\/ops\.example\.com/, 'Target summary names workflow origin');
  assert.match(collectText(targetSummary), /4 steps/, 'Target summary includes step count');
  assert.equal(findAll(zeroInst.tree, (n) => Boolean(n.props?.['data-wincu-wf-param'])).length, 0, 'No empty parameter form inputs shown');

  const quickRunBtn = findAll(zeroInst.tree, (n) => n.props?.['data-wincu-wf-quick-run'] === true)[0];
  assert.ok(quickRunBtn, 'Primary 1-click Run now button renders');
  await quickRunBtn.props.onClick();
  await flushMicrotasks();
  assert.equal(mintedBodies.length, 1);
  assert.deepEqual(mintedBodies[0].values, {});
  assert.equal(hostSent.length, 1);
  assert.match(hostSent[0], /daily-standup.*wval_oneclick_42/, '1-click Run immediately dispatches triggerPrompt to host chat');
  assert.equal(zeroClosed, true, '1-click Run closes dialog cleanly after direct host send');
  zeroInst.unmount();

  // 4b) Defaults-prefilled workflow: direct 1-click Run with pre-filled values + collapsible customize toggle
  hostSent.length = 0;
  mintedBodies.length = 0;
  let defaultsClosed = false;
  const defInst = rt.mountComponent(rt.hooks.WorkflowRunDialog, {
    t: tEn,
    workflow: { name: 'sync-staging', origin: 'https://deploy.example.com', stepCount: 3 },
    initialDetail: {
      ok: true,
      digest: 'sha256:def1',
      workflow: {
        name: 'sync-staging',
        target: { origin: 'https://deploy.example.com' },
        parameters: [
          { key: 'env', displayLabel: 'Environment', required: true, default: 'staging' },
          { key: 'note', displayLabel: 'Note', required: false },
        ],
      },
    },
    onClose: () => {
      defaultsClosed = true;
    },
  });
  const defDialog = findAll(defInst.tree, (n) => n.props?.['data-wincu-wf-run-dialog'] === 'sync-staging')[0];
  assert.equal(defDialog.props['data-one-click'], 'true', 'All-defaults-prefilled workflow enables 1-click mode');
  const defSummary = findAll(defInst.tree, (n) => n.props?.['data-wincu-wf-defaults-summary'] === 'true')[0];
  assert.ok(defSummary && collectText(defSummary).includes('staging'), 'Pre-filled defaults shown in target summary');
  assert.equal(findAll(defInst.tree, (n) => Boolean(n.props?.['data-wincu-wf-param'])).length, 0, 'Parameter inputs collapsed by default for 1-click UX');
  const toggleBtn = findAll(defInst.tree, (n) => n.props?.['data-wincu-wf-toggle-params'] === true)[0];
  assert.ok(toggleBtn, 'Customize parameters toggle available when defaults/optional fields exist');
  toggleBtn.props.onClick();
  assert.equal(findAll(defInst.tree, (n) => n.props?.['data-wincu-wf-param'] === 'env').length, 1, 'Expanding toggle reveals editable parameter input');

  await findAll(defInst.tree, (n) => n.props?.['data-wincu-wf-quick-run'] === true)[0].props.onClick();
  await flushMicrotasks();
  assert.equal(mintedBodies.length, 1);
  assert.deepEqual(mintedBodies[0].values, { env: 'staging' }, '1-click Run submits pre-filled default values');
  assert.equal(hostSent.length, 1);
  assert.equal(defaultsClosed, true);
  defInst.unmount();

  // 4c) Zero-param workflow WITHOUT host bridge -> graceful clipboard fallback keeps dialog open with status notice
  delete rt.sandboxWindow.dshDesktop;
  clipboardWrites.length = 0;
  let fbClosed = false;
  const fbInst = rt.mountComponent(rt.hooks.WorkflowRunDialog, {
    t: tEn,
    workflow: { name: 'daily-standup', origin: 'https://ops.example.com', stepCount: 2 },
    initialDetail: {
      ok: true,
      digest: 'sha256:zero2',
      workflow: { name: 'daily-standup', target: { origin: 'https://ops.example.com' }, parameters: [] },
    },
    onClose: () => {
      fbClosed = true;
    },
  });
  await findAll(fbInst.tree, (n) => n.props?.['data-wincu-wf-quick-run'] === true)[0].props.onClick();
  await flushMicrotasks();
  assert.equal(clipboardWrites.length, 1);
  assert.match(clipboardWrites[0], /wval_oneclick_42/);
  assert.ok(findAll(fbInst.tree, (n) => n.props?.['data-wincu-wf-send-status'] === 'fallback-copied')[0]);
  assert.equal(fbClosed, false, 'Dialog stays open on clipboard fallback so user sees confirmation notice');
  fbInst.unmount();

  // 4d) Workflow with required param lacking default preserves expanded form & standard mint flow
  const reqInst = rt.mountComponent(rt.hooks.WorkflowRunDialog, {
    t: tEn,
    workflow: { name: 'submit-expense', origin: 'https://erp.example.com' },
    initialDetail: {
      ok: true,
      digest: 'sha256:req1',
      workflow: {
        name: 'submit-expense',
        target: { origin: 'https://erp.example.com' },
        parameters: [
          { key: 'orderCode', displayLabel: 'Order Code', required: true },
          { key: 'otpCode', displayLabel: 'OTP', required: true, sensitive: true },
        ],
      },
    },
    onClose: () => {},
  });
  const reqDialog = findAll(reqInst.tree, (n) => n.props?.['data-wincu-wf-run-dialog'] === 'submit-expense')[0];
  assert.equal(reqDialog.props['data-one-click'], undefined, 'Unfilled required parameter disables 1-click shortcut');
  assert.equal(findAll(reqInst.tree, (n) => n.props?.['data-wincu-wf-param'] === 'orderCode').length, 1);
  assert.equal(findAll(reqInst.tree, (n) => n.props?.['data-wincu-wf-param-sensitive'] === 'otpCode').length, 1);
  assert.equal(findAll(reqInst.tree, (n) => n.props?.['data-wincu-wf-quick-run'] === true).length, 0);
  assert.equal(findAll(reqInst.tree, (n) => n.props?.['data-wincu-wf-mint'] === true).length, 1);
  reqInst.unmount();

  // 4e) [R3 P2-7] Required enum parameter without default renders leading disabled "" placeholder
  //     so browser never visually pre-selects enumOpts[0] while state is empty, and picking enumOpts[0] works cleanly.
  mintedBodies.length = 0;
  const enumInst = rt.mountComponent(rt.hooks.WorkflowRunDialog, {
    t: tEn,
    workflow: { name: 'deploy-env', origin: 'https://deploy.example.com' },
    initialDetail: {
      ok: true,
      digest: 'sha256:enum1',
      workflow: {
        name: 'deploy-env',
        target: { origin: 'https://deploy.example.com' },
        parameters: [
          { key: 'env', displayLabel: 'Environment', required: true, enum: ['prod', 'staging'] },
          { key: 'region', displayLabel: 'Region', required: false, enum: ['us-east', 'eu-west'] },
          { key: 'tier', displayLabel: 'Tier', required: true, default: 'standard', enum: ['standard', 'canary'] },
        ],
      },
    },
    onClose: () => {},
  });
  const envSelect = findAll(enumInst.tree, (n) => n.type === 'select' && n.props?.['data-wincu-wf-param'] === 'env')[0];
  assert.ok(envSelect, 'Required enum param renders a <select>');
  assert.equal(envSelect.props.value, '', 'Required enum without default keeps empty value initially');
  assert.equal(envSelect.props.required, true);
  const envOptsBefore = findAll(envSelect, (n) => n.type === 'option');
  assert.equal(envOptsBefore.length, 3, 'Required empty enum renders leading placeholder + 2 enum options');
  assert.equal(envOptsBefore[0].props.value, '', 'Leading option has empty value');
  assert.equal(envOptsBefore[0].props.disabled, true, 'Leading placeholder option for required enum is disabled');
  assert.equal(collectText(envOptsBefore[0]), '—', 'Leading placeholder uses plain em-dash');
  assert.deepEqual(envOptsBefore.slice(1).map((o) => o.props.value), ['prod', 'staging']);

  // Optional enum keeps selectable (non-disabled) empty option; required enum with default omits placeholder
  const regionSelect = findAll(enumInst.tree, (n) => n.type === 'select' && n.props?.['data-wincu-wf-param'] === 'region')[0];
  const regionOpts = findAll(regionSelect, (n) => n.type === 'option');
  assert.equal(regionOpts[0].props.value, '');
  assert.notEqual(regionOpts[0].props.disabled, true, 'Optional enum empty option remains selectable');
  const tierSelect = findAll(enumInst.tree, (n) => n.type === 'select' && n.props?.['data-wincu-wf-param'] === 'tier')[0];
  assert.equal(tierSelect.props.value, 'standard');
  assert.deepEqual(findAll(tierSelect, (n) => n.type === 'option').map((o) => o.props.value), ['standard', 'canary'], 'Required enum with default does not render empty placeholder');

  // Clicking Mint before selecting shows required-missing error and does not POST
  await findAll(enumInst.tree, (n) => n.props?.['data-wincu-wf-mint'] === true)[0].props.onClick();
  await flushMicrotasks();
  assert.equal(mintedBodies.length, 0, 'Empty required enum blocks minting until chosen');
  const errEl = findAll(enumInst.tree, (n) => n.props?.className === 'wcu-wf-err')[0];
  assert.ok(errEl && collectText(errEl).includes('Environment'), 'Required-missing error names Environment');

  // Selecting enumOpts[0] ("prod") fires onChange cleanly, removes placeholder, clears error, and mints { env: 'prod', tier: 'standard' }
  findAll(enumInst.tree, (n) => n.type === 'select' && n.props?.['data-wincu-wf-param'] === 'env')[0].props.onChange({ target: { value: 'prod' } });
  const envSelectAfter = findAll(enumInst.tree, (n) => n.type === 'select' && n.props?.['data-wincu-wf-param'] === 'env')[0];
  assert.equal(envSelectAfter.props.value, 'prod');
  assert.deepEqual(findAll(envSelectAfter, (n) => n.type === 'option').map((o) => o.props.value), ['prod', 'staging']);
  assert.equal(findAll(enumInst.tree, (n) => n.props?.className === 'wcu-wf-err').length, 0, 'Selecting enumOpts[0] clears error');
  await findAll(enumInst.tree, (n) => n.props?.['data-wincu-wf-mint'] === true)[0].props.onClick();
  await flushMicrotasks();
  assert.equal(mintedBodies.length, 1);
  assert.deepEqual(mintedBodies[0].values, { env: 'prod', tier: 'standard' });
  enumInst.unmount();
}

// =========================================================================
// Suite 5: Dry-run build verification into os.tmpdir() (ZERO touch to mcp/client.js)
// =========================================================================
{
  const clientPath = new URL('../mcp/client.js', import.meta.url);
  const hashBefore = sha256(fs.readFileSync(clientPath, 'utf8'));
  const built = await buildClient({ dryRun: true });
  assert.equal(built.dryRun, true);
  assert.equal(built.localeKeys, Object.keys(zh).length);
  assert.equal(built.localeKeys, Object.keys(en).length);

  // Verify compiled output parses cleanly in V8 AND via `node --check` in os.tmpdir()
  new vm.Script(built.source, { filename: 'wcu-dryrun-client.js' });
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'wcu-i4-w12-build-'));
  try {
    const tmpFile = path.join(tmpDir, 'client.dryrun.js');
    await writeFile(tmpFile, built.source, 'utf8');
    const syntaxRes = spawnSync(process.execPath, ['--check', tmpFile], { encoding: 'utf8', windowsHide: true });
    assert.ifError(syntaxRes.error);
    assert.equal(syntaxRes.status, 0, syntaxRes.stderr || 'node --check failed on dry-run client bundle');
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }

  const hashAfter = sha256(fs.readFileSync(clientPath, 'utf8'));
  assert.equal(hashAfter, hashBefore, 'Dry-run client build must NOT modify mcp/client.js on disk');
}

console.log(
  JSON.stringify({
    passed: true,
    suite: 'v7-iter4-w12-client-ux',
    localeKeys: Object.keys(zh).length,
    checks: [
      'locale-parity-zero-empty-copy-budgets-plain-language',
      'handoff-card-one-click-sendPromptToHostChat-and-clipboard-fallback',
      'inline-confirm-draft-discard-note-delete-trusted-sites-revoke-all-zero-window-confirm',
      'workflow-run-dialog-1-click-zero-param-and-defaults-with-target-summary',
      'dry-run-client-build-tmpdir-syntax-check-zero-mcp-client-touch',
    ],
  }),
);
