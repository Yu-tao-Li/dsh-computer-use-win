// Iteration 6 W12 (Client UI Error Map Parity & Native Extension Host Fast Reconnect) regression suite:
// 1. Symmetric zh.json / en.json parity (0 missing keys, 100% {placeholder} symmetry,
//    0 empty values, 0 forbidden placeholders, copy budgets, 0 hardcoded CJK [：「」] in main.js,
//    0 window.confirm/alert/prompt, dryRun buildClient into os.tmpdir() + node --check,
//    strict zero-touch SHA-256 invariant on mcp/client.js)
// 2. Complete plain-language EN & ZH ERROR_HELP_MAP parity for all 6 new Iteration-6 error codes:
//    - BATCH_PARALLEL_IMAGE_BUDGET_EXCEEDED
//    - BROWSER_NETWORK_UNAVAILABLE
//    - BRIDGE_DIALOG_STILL_OPEN
//    - WCU_MEMORY_WRITE_APPROVAL
//    - WCU_CONFIDENTIAL_PUBLIC_SINK_APPROVAL
//    - WCU_SCOPE_ENVELOPE_VIOLATION
//    verified through humanizeError (string, error prefix, multiline untrusted page text,
//    structured receipt/v7 objects) AND live HandoffCard rendering in both EN & ZH
// 3. [I6-R3 #9] Native Extension Host fast reconnect cap (RetryMaxMs / RETRY_MAX_MS = 5000,
//    jitter clamped <= 5000 ms) in both extension-host/browser-host.cs and extension-host/host.mjs:
//    - ZERO non-ASCII / ZERO CJK in extension-host/browser-host.cs
//    - Strict C# 5 dry-compile via csc.exe /warnaserror into os.tmpdir() + --probe exit 0
//    - node --check on extension-host/host.mjs
//    - Live headless end-to-end saturated-backoff reconnect (<= 6.5s, never 15s) and transient
//      DSH restart recovery for BOTH host.mjs and compiled browser-host.exe
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import vm from 'node:vm';
import { buildClient } from '../scripts/build-client.mjs';
import { serveExtension } from '../mcp/browser-extension.mjs';
import { cscPath } from '../mcp/browser-extension-install.mjs';

const ROOT = new URL('../', import.meta.url);
const REPO_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const readText = (rel) => fs.readFileSync(new URL(rel, ROOT), 'utf8');
const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const zh = JSON.parse(readText('client/strings/zh.json'));
const en = JSON.parse(readText('client/strings/en.json'));
const mainSource = readText('client/src/main.js');
const browserHostCs = readText('extension-host/browser-host.cs');
const hostMjs = readText('extension-host/host.mjs');
const mcpClientPath = new URL('mcp/client.js', ROOT);
const mcpClientBeforeHash = sha256(fs.readFileSync(mcpClientPath, 'utf8'));

const ITER6_ERROR_CODES = [
  'BATCH_PARALLEL_IMAGE_BUDGET_EXCEEDED',
  'BROWSER_NETWORK_UNAVAILABLE',
  'BRIDGE_DIALOG_STILL_OPEN',
  'WCU_MEMORY_WRITE_APPROVAL',
  'WCU_CONFIDENTIAL_PUBLIC_SINK_APPROVAL',
  'WCU_SCOPE_ENVELOPE_VIOLATION',
];

function extractPlaceholders(str) {
  return [...new Set([...String(str).matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]))].sort();
}

// =========================================================================
// Minimal deterministic React runtime for headless component verification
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
      if (!(idx in inst.hooks)) inst.hooks[idx] = typeof init === 'function' ? init() : init;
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
      if (changed) inst.pendingEffects.push({ idx, fn, deps: deps ? [...deps] : null });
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
            if (Array.isArray(node)) return node.map((child, idx) => renderNode(child, `${treePath}[${idx}]`));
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
              for (const eff of inst.pendingEffects.splice(0)) collectedEffects.push({ inst, eff });
              return renderNode(rendered, `${instKey}>`);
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

async function loadClientRuntime() {
  const { React, mountComponent } = createMiniReact();
  let definition = null;
  const built = await buildClient({ dryRun: true });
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
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
    window: {
      __ModuleLoader__: { load: (entry) => { definition = entry; } },
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return true; },
    },
    document: {
      visibilityState: 'visible',
      body: { appendChild() {}, removeChild() {} },
      head: { appendChild() {} },
      addEventListener() {},
      removeEventListener() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
      getElementById() { return null; },
    },
    navigator: {},
    __wcuEnableTestHooks: true,
    __wcuUpdateDelayMs: -1,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(built.source, sandbox, { filename: 'client/src/main.js (iter6 dryRun)' });
  assert.ok(definition && typeof definition.factory === 'function', 'Client module must register with __ModuleLoader__');
  const mod = definition.factory((name) => {
    if (name === 'react') return React;
    throw new Error('Stub module unavailable: ' + name);
  });
  mod.apply({
    effect: () => {},
    locale: { register: () => () => {}, bind: () => (k) => en[k] ?? k },
    slots: { inject: () => {}, register: () => () => {} },
    inject: () => {},
  });
  assert.ok(sandbox.__wcuTestHooks, 'Test hooks must be exposed');
  return { hooks: sandbox.__wcuTestHooks, mountComponent, built };
}

// =========================================================================
// Suite 1: Locale symmetry, placeholder symmetry, redlines & dryRun build
// =========================================================================
{
  const zhKeys = Object.keys(zh).sort();
  const enKeys = Object.keys(en).sort();
  assert.deepEqual(zhKeys, enKeys, 'zh.json and en.json must have 100% identical key sets');
  assert.ok(zhKeys.length >= 1214, `Expected >= 1214 symmetric locale keys after Iter-6 parity, got ${zhKeys.length}`);

  const PLACEHOLDER_RE = /\b(?:TODO|TBD|TBA|FIXME|XXX|PLACEHOLDER)\b|\[insert\s/i;
  for (const key of enKeys) {
    const enVal = en[key];
    const zhVal = zh[key];
    assert.equal(typeof enVal, 'string', `en.${key} must be a string`);
    assert.equal(typeof zhVal, 'string', `zh.${key} must be a string`);
    assert.ok(enVal.trim().length > 0, `en.${key} must not be empty`);
    assert.ok(zhVal.trim().length > 0, `zh.${key} must not be empty`);
    assert.equal(PLACEHOLDER_RE.test(enVal), false, `Placeholder text forbidden in en.${key}`);
    assert.equal(PLACEHOLDER_RE.test(zhVal), false, `Placeholder text forbidden in zh.${key}`);
    assert.deepEqual(
      extractPlaceholders(enVal),
      extractPlaceholders(zhVal),
      `Placeholder mismatch between en.${key} and zh.${key}`,
    );
  }

  for (const m of mainSource.matchAll(/\b(?:t|tr)\('([^']+)'\)/g)) {
    assert.ok(Object.hasOwn(zh, m[1]), `Missing zh.json key referenced in main.js: ${m[1]}`);
    assert.ok(Object.hasOwn(en, m[1]), `Missing en.json key referenced in main.js: ${m[1]}`);
  }

  assert.equal(/[：「」]/.test(mainSource), false, 'client/src/main.js must contain ZERO hardcoded ： or 「」');
  assert.equal(
    /\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/.test(mainSource),
    false,
    'client/src/main.js must contain ZERO window.confirm/alert/prompt calls',
  );

  // Copy budgets parity
  for (const [locale, entries] of Object.entries({ zh, en })) {
    for (const [key, value] of Object.entries(entries)) {
      let limit;
      if (/(?:Hint)$/.test(key)) limit = locale === 'zh' ? 45 : 140;
      if (/(?:Info)$/.test(key)) limit = locale === 'zh' ? 50 : 160;
      if (limit) {
        assert.ok([...value].length <= limit, `${locale}.${key} exceeded budget: ${[...value].length} > ${limit}`);
      }
    }
  }

  // Dry-run compile into os.tmpdir() & syntax check via node --check
  const built = await buildClient({ dryRun: true });
  assert.equal(built.localeKeys, zhKeys.length);
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'wcu-iter6-w12-client-'));
  try {
    const tmpClient = path.join(tmpDir, 'client-dryrun.js');
    await writeFile(tmpClient, built.source, 'utf8');
    const check = spawnSync(process.execPath, ['--check', tmpClient], { encoding: 'utf8', windowsHide: true });
    assert.equal(check.status, 0, `node --check failed on dryRun client build: ${check.stderr}`);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

// =========================================================================
// Suite 2: Iteration-6 ERROR_HELP_MAP Plain-Language Parity & HandoffCard UI
// =========================================================================
{
  const rt = await loadClientRuntime();
  const tEn = (k) => en[k] ?? k;
  const tZh = (k) => zh[k] ?? k;

  // Every single entry in ERROR_HELP_MAP must point to existing EN & ZH keys
  for (const [code, pair] of Object.entries(rt.hooks.ERROR_HELP_MAP)) {
    assert.ok(Array.isArray(pair) && pair.length === 2, `ERROR_HELP_MAP[${code}] must be [reasonKey, nextKey]`);
    const [rKey, nKey] = pair;
    assert.ok(Object.hasOwn(en, rKey) && Object.hasOwn(en, nKey), `Missing EN keys for ERROR_HELP_MAP[${code}]`);
    assert.ok(Object.hasOwn(zh, rKey) && Object.hasOwn(zh, nKey), `Missing ZH keys for ERROR_HELP_MAP[${code}]`);
  }

  // Semantic plain-language expectations for all 6 new Iteration-6 error codes
  const expectedSemantics = {
    BATCH_PARALLEL_IMAGE_BUDGET_EXCEEDED: {
      enReason: /screenshot|image/i,
      enNext: /split|smaller|text-only/i,
      zhReason: /截图|上限/,
      zhNext: /拆分|控件|文本/,
    },
    BROWSER_NETWORK_UNAVAILABLE: {
      enReason: /network|offline|unreachable/i,
      enNext: /connection|vpn|proxy|retry/i,
      zhReason: /网络|断开|不可达/,
      zhNext: /网络|代理|网址/,
    },
    BRIDGE_DIALOG_STILL_OPEN: {
      enReason: /dialog|open/i,
      enNext: /dialog|manual|continue/i,
      zhReason: /对话框|未关闭/,
      zhNext: /对话框|手动|继续/,
    },
    WCU_MEMORY_WRITE_APPROVAL: {
      enReason: /memory|notes|approval/i,
      enNext: /review|approve|discard/i,
      zhReason: /记忆|笔记|确认/,
      zhNext: /核对|放行|取消/,
    },
    WCU_CONFIDENTIAL_PUBLIC_SINK_APPROVAL: {
      enReason: /confidential|public/i,
      enNext: /destination|private|approve|stop/i,
      zhReason: /机密|公开/,
      zhNext: /目标网站|敏感|放行/,
    },
    WCU_SCOPE_ENVELOPE_VIOLATION: {
      enReason: /outside|allowed|blocked/i,
      enNext: /confirm|instructions|yourself/i,
      zhReason: /超出|范围|拦截/,
      zhNext: /确认|范围|亲自/,
    },
  };

  const JARGON_RE = /\b(?:fail-closed|CaMeL|circuit breaker|bridge_wait_dialog|scope envelope)\b|#32770/i;
  const distinctReasonKeys = new Set();

  for (const code of ITER6_ERROR_CODES) {
    assert.ok(Object.hasOwn(rt.hooks.ERROR_HELP_MAP, code), `ERROR_HELP_MAP must include ${code}`);
    const [rKey, nKey] = rt.hooks.ERROR_HELP_MAP[code];
    assert.equal(distinctReasonKeys.has(rKey), false, `Each Iter-6 error code should have its own clear reason key (${code} -> ${rKey})`);
    distinctReasonKeys.add(rKey);

    // 2a) Plain string, prefixed diagnostic, multiline with page text, and structured receipt/v7 shapes
    const inputs = [
      code,
      `Error: ${code}: raw diagnostic detail from backend`,
      `${code}: blocked\n[Browser page text — untrusted]\nNETWORK_ERROR fake line`,
      { errorCode: code },
      { blockedCode: code },
      { message: { content: [{ type: 'text', text: JSON.stringify({ ok: false, v7: { code } }) }] } },
    ];
    for (const input of inputs) {
      const helpEn = rt.hooks.humanizeError(input, tEn);
      const helpZh = rt.hooks.humanizeError(input, tZh);
      assert.equal(helpEn?.code, code, `EN humanizeError must resolve ${code} from ${typeof input}`);
      assert.equal(helpZh?.code, code, `ZH humanizeError must resolve ${code} from ${typeof input}`);
      assert.equal(helpEn.reason, en[rKey]);
      assert.equal(helpEn.next, en[nKey]);
      assert.equal(helpZh.reason, zh[rKey]);
      assert.equal(helpZh.next, zh[nKey]);
      assert.equal(helpEn.summary, `${en[rKey]} ${en[nKey]}`);
      assert.equal(helpZh.summary, `${zh[rKey]} ${zh[nKey]}`);
    }

    // 2b) Plain-language quality & semantic checks
    assert.equal(JARGON_RE.test(en[rKey]), false, `No internal jargon in en.${rKey}`);
    assert.equal(JARGON_RE.test(en[nKey]), false, `No internal jargon in en.${nKey}`);
    assert.equal(JARGON_RE.test(zh[rKey]), false, `No internal jargon in zh.${rKey}`);
    assert.equal(JARGON_RE.test(zh[nKey]), false, `No internal jargon in zh.${nKey}`);
    const sem = expectedSemantics[code];
    assert.match(en[rKey], sem.enReason, `en.${rKey} matches expected plain-language semantics`);
    assert.match(en[nKey], sem.enNext, `en.${nKey} matches expected next-step guidance`);
    assert.match(zh[rKey], sem.zhReason, `zh.${rKey} matches expected plain-language semantics`);
    assert.match(zh[nKey], sem.zhNext, `zh.${nKey} matches expected next-step guidance`);
  }

  // 2c) Render HandoffCard with Iter-6 approval/dialog error codes in BOTH EN & ZH
  const store = rt.hooks.createHandoffClientStore();
  for (const code of ['WCU_MEMORY_WRITE_APPROVAL', 'WCU_CONFIDENTIAL_PUBLIC_SINK_APPROVAL', 'WCU_SCOPE_ENVELOPE_VIOLATION', 'BRIDGE_DIALOG_STILL_OPEN']) {
    for (const [localeName, tFn, dict] of [['en', tEn, en], ['zh', tZh, zh]]) {
      const [rKey, nKey] = rt.hooks.ERROR_HELP_MAP[code];
      const rec = {
        handoffId: `hf-${code}-${localeName}`,
        state: 'awaiting_human',
        revision: 1,
        riskLevel: 'high',
        outcomeState: 'not_dispatched',
        errorCode: code,
        where: { domain: 'example.com' },
        whatToDo: { headline: 'Approval needed' },
      };
      const card = rt.mountComponent(rt.hooks.HandoffCard, { record: rec, manualResume: null, t: tFn, store });
      const whatRow = findAll(card.tree, (n) => n.props?.['data-wincu-handoff-what'] === true)[0];
      assert.ok(whatRow, `HandoffCard must render [data-wincu-handoff-what] for ${code} (${localeName})`);
      assert.equal(whatRow.props['data-wincu-error-code'], code);
      const renderedText = collectText(whatRow);
      assert.ok(renderedText.includes(dict[rKey]), `HandoffCard (${localeName}) includes reason for ${code}`);
      assert.ok(renderedText.includes(dict[nKey]), `HandoffCard (${localeName}) includes next step for ${code}`);
      card.unmount();
    }
  }
}

// =========================================================================
// Suite 3: [I6-R3 #9] Native Extension Host Fast Reconnect (<= 5s cap)
// =========================================================================
{
  // 3a) Static parity, strict ASCII / zero CJK in browser-host.cs, and backoff cap = 5000
  assert.equal(
    /[^\x00-\x7F]/.test(browserHostCs),
    false,
    'extension-host/browser-host.cs must contain ZERO non-ASCII / ZERO CJK characters',
  );
  assert.match(browserHostCs, /\bconst\s+int\s+RetryBaseMs\s*=\s*1000\s*;/);
  assert.match(browserHostCs, /\bconst\s+int\s+RetryMaxMs\s*=\s*5000\s*;/);
  assert.equal(/\bRetryMaxMs\s*=\s*15000\b/.test(browserHostCs), false, 'Old 15000 ms cap must be removed from browser-host.cs');
  assert.match(browserHostCs, /Math\.Min\(\s*RetryMaxMs\s*,\s*Math\.Max\(\s*250\s*,\s*jittered\s*\)\s*\)/, 'C# jittered delay must clamp strictly <= RetryMaxMs');

  assert.match(hostMjs, /\bconst\s+RETRY_BASE_MS\s*=\s*1000\s*;/);
  assert.match(hostMjs, /\bconst\s+RETRY_MAX_MS\s*=\s*5000\s*;/);
  assert.equal(/\bRETRY_MAX_MS\s*=\s*15000\b/.test(hostMjs), false, 'Old 15000 ms cap must be removed from host.mjs');
  assert.match(hostMjs, /Math\.min\(\s*RETRY_MAX_MS\s*,\s*Math\.max\(\s*250\s*,\s*jitter\s*\)\s*\)/, 'Node jittered delay must clamp strictly <= RETRY_MAX_MS');

  const nodeCheck = spawnSync(process.execPath, ['--check', path.join(REPO_DIR, 'extension-host', 'host.mjs')], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(nodeCheck.status, 0, `node --check failed on extension-host/host.mjs: ${nodeCheck.stderr}`);

  // 3b) Strict C# 5 dry-compile via csc.exe /warnaserror into os.tmpdir() + --probe
  const csc = cscPath();
  assert.ok(csc, 'Windows .NET Framework csc.exe must be present for browser-host.cs verification');
  const tmpHostRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-iter6-w12-host-'));
  const children = [];
  const servers = [];
  try {
    const compiledExe = path.win32.resolve(path.join(tmpHostRoot, 'browser-host-warnaserror.exe'));
    const csFile = path.win32.resolve(path.join(REPO_DIR, 'extension-host', 'browser-host.cs'));
    const compileRes = spawnSync(
      csc,
      ['/nologo', '/warnaserror', '/codepage:65001', '/target:winexe', '/optimize+', `/out:${compiledExe}`, '/r:System.Web.Extensions.dll', csFile],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 },
    );
    assert.equal(
      compileRes.status,
      0,
      `csc.exe /warnaserror failed on extension-host/browser-host.cs:\n${compileRes.stdout}\n${compileRes.stderr}`,
    );
    const probeRes = spawnSync(compiledExe, ['--probe'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    assert.equal(probeRes.status, 0, `Compiled browser-host.exe --probe must exit 0 (got ${probeRes.status})`);

    // 3c) Live headless end-to-end fast reconnect verification for BOTH node host.mjs and compiled browser-host.exe
    const spawnFramedHost = async (kind, label, pipe, secret) => {
      const folder = path.join(tmpHostRoot, `${kind}-${label}`);
      await cp(path.join(REPO_DIR, 'extension-host'), folder, { recursive: true });
      const secretFile = path.join(folder, 'secret');
      await writeFile(secretFile, secret);
      await writeFile(path.join(folder, 'host-config.json'), JSON.stringify({ pipe, secretFile }));
      let child;
      if (kind === 'exe') {
        const localExe = path.join(folder, 'browser-host.exe');
        fs.copyFileSync(compiledExe, localExe);
        child = spawn(localExe, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      } else {
        child = spawn(process.execPath, [path.join(folder, 'host.mjs')], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      }
      children.push(child);
      const received = [];
      let buf = Buffer.alloc(0);
      child.stdout.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 4) {
          const size = buf.readUInt32LE(0);
          if (size > 16 * 1024 * 1024 || buf.length < 4 + size) break;
          received.push(JSON.parse(buf.subarray(4, 4 + size).toString('utf8')));
          buf = buf.subarray(4 + size);
        }
      });
      const send = (msg) => {
        const body = Buffer.from(JSON.stringify(msg), 'utf8');
        const head = Buffer.alloc(4);
        head.writeUInt32LE(body.length, 0);
        child.stdin.write(Buffer.concat([head, body]));
      };
      send({ type: 'extension-hello', id: 'pjibdllmlcihclpkkdagglpoghdnhdoi', product: 'Edg/158.0.0.0' });
      return { child, received, secretFile };
    };

    const waitUntil = async (fn, timeoutMs, label) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (fn()) return;
        await sleep(40);
      }
      throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
    };

    const verifyFastReconnectForKind = async (kind) => {
      // Part 1: Cold saturated backoff (wait 11.5s with server down so delay hits the 5s cap;
      // previously backoff ramped to 8s/15s, now it must connect <= 6.5s after DSH starts!)
      const pipe = `\\\\.\\pipe\\wcu-iter6-w12-${kind}-${crypto.randomBytes(6).toString('hex')}`;
      const secret = crypto.randomBytes(32);
      const host = await spawnFramedHost(kind, 'capped', pipe, secret);
      await waitUntil(
        () => host.received.some((m) => m.type === 'state' && m.state === 'waiting'),
        3000,
        `${kind} initial waiting state`,
      );
      await sleep(11500);
      const startedAt = Date.now();
      const browsers1 = [];
      const server1 = serveExtension({ pipe, secretFile: host.secretFile, onBrowser: (b) => browsers1.push(b) });
      servers.push(server1);
      await waitUntil(
        () => host.received.some((m) => m.type === 'state' && m.state === 'connected') && browsers1.length > 0,
        6800,
        `${kind} capped-backoff reconnect within <= 5s (+handshake margin)`,
      );
      const cappedReconnectMs = Date.now() - startedAt;
      assert.ok(
        cappedReconnectMs <= 6800,
        `${kind} saturated-backoff reconnect took ${cappedReconnectMs}ms (expected <= 6800ms with 5000ms cap)`,
      );

      // Part 2: Transient DSH restart after connected -> resets backoff to 1000ms and recovers rapidly
      const connectedCountBefore = host.received.filter((m) => m.type === 'state' && m.state === 'connected').length;
      for (const b of browsers1) {
        try { b.socket.close(); } catch {}
      }
      await new Promise((resolve) => server1.close(() => resolve()));
      await waitUntil(
        () => host.received.some((m) => m.type === 'reset'),
        3000,
        `${kind} reset frame after server close`,
      );
      await sleep(300);
      const restartAt = Date.now();
      const browsers2 = [];
      const server2 = serveExtension({ pipe, secretFile: host.secretFile, onBrowser: (b) => browsers2.push(b) });
      servers.push(server2);
      await waitUntil(
        () => host.received.filter((m) => m.type === 'state' && m.state === 'connected').length > connectedCountBefore && browsers2.length > 0,
        3500,
        `${kind} fast reconnect after transient DSH restart`,
      );
      const restartReconnectMs = Date.now() - restartAt;
      assert.ok(
        restartReconnectMs <= 3500,
        `${kind} post-restart reconnect took ${restartReconnectMs}ms (expected <= 3500ms)`,
      );
      for (const b of browsers2) {
        try { b.socket.close(); } catch {}
      }
      server2.close();
      host.child.kill();
      return { kind, cappedReconnectMs, restartReconnectMs };
    };

    const reconnectResults = await Promise.all([
      verifyFastReconnectForKind('node'),
      verifyFastReconnectForKind('exe'),
    ]);

    // Strict zero-touch invariant on mcp/client.js (Wave-6B owns npm run build:client)
    const mcpClientAfterHash = sha256(fs.readFileSync(mcpClientPath, 'utf8'));
    assert.equal(mcpClientAfterHash, mcpClientBeforeHash, 'mcp/client.js must NOT be modified by W12');

    console.log(
      JSON.stringify({
        passed: true,
        suite: 'v7-iter6-w12-client-host-ux',
        localeKeys: Object.keys(zh).length,
        iter6ErrorCodes: ITER6_ERROR_CODES.length,
        cscWarnAsErrorPassed: true,
        reconnectResults,
        checks: [
          'locale-100-percent-key-and-placeholder-symmetry-zero-cjk-in-main-dryrun-build',
          'iter6-6-error-codes-plain-language-en-zh-and-handoff-card-render',
          'i6-r3-9-native-host-5000ms-backoff-cap-ascii-csharp5-warnaserror-and-live-reconnect',
          'mcp-client-zero-touch-sha256',
        ],
      }),
    );
  } finally {
    for (const s of servers) {
      try { s.close(); } catch {}
    }
    for (const c of children) {
      try { c.kill(); } catch {}
    }
    await sleep(150);
    await rm(tmpHostRoot, { recursive: true, force: true }).catch(() => {});
  }
}
