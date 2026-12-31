// Iteration 4 Wave W03 (`I4-W03`) Extension 0.2.0 Hardening & Diagnostics Regression Suite:
//   1. Manifest invariant: exact 7 required permissions, zero host_permissions, zero eval/new Function.
//   2. [R1 P2-5c] DSH.outlinePageMeta URL sanitization (javascript:, data:, blob:, file:, chrome:,
//      webstore, credentials-in-URL, sensitive query/hash tokens) + strict output field allowlist & bounds.
//   3. [R1 P2-1] OOPIF Page.frameAttached whitelisting & forwarding (main frame, auto-attached visible
//      OOPIF, late-visible Target.targetInfoChanged OOPIF, attached & unattached child OOPIF, restricted
//      frame blocking, stack-trace stripping).
//   4. [R1 P2-5a] Cross-session DSH.indicator style/overlay refresh across session detach/re-attach
//      AND via warm 1-RTT Runtime.callFunctionOn (verifying live Shadow DOM CSS vars, SVG fill, tag, and zero favicon mutation).
//   5. [I4-R5] Extension Popup honest reconnect diagnostics (preserving real hostDiag failure reasons
//      across en/zh locales instead of clobbering with generic fallback, plus ARIA live region & busy state).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import vm from 'node:vm';

const ROOT = process.cwd();
const EXT_DIR = join(ROOT, 'extension');
const readExt = name => readFile(join(EXT_DIR, name), 'utf8');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const plain = v => JSON.parse(JSON.stringify(v));

const manifest = JSON.parse(await readExt('manifest.json'));
const extFiles = [
  'session-store.js',
  'access-policy.js',
  'diagnostics-buffer.js',
  'download-tracker.js',
  'page-operations.js',
  'debug-policy.js',
  'tab-access.js',
  'task-tab-groups.js',
  'browser-tools.js',
  'task-downloads.js',
  'library-requests.js',
  'sw.js',
];
const extSources = Object.fromEntries(await Promise.all(extFiles.map(async f => [f, await readExt(f)])));
const [popupHtml, popupJs, enMessagesRaw, zhMessagesRaw] = await Promise.all([
  readExt('popup.html'),
  readExt('popup.js'),
  readExt('_locales/en/messages.json'),
  readExt('_locales/zh_CN/messages.json'),
]);
const enMessages = JSON.parse(enMessagesRaw);
const zhMessages = JSON.parse(zhMessagesRaw);

function createMemoryStorageArea(initial = {}) {
  const data = new Map(Object.entries(initial).map(([k, v]) => [k, structuredClone(v)]));
  return {
    async setAccessLevel() {},
    async get(keys) {
      if (keys == null) return Object.fromEntries([...data.entries()].map(([k, v]) => [k, structuredClone(v)]));
      if (typeof keys === 'string') return data.has(keys) ? { [keys]: structuredClone(data.get(keys)) } : {};
      if (Array.isArray(keys)) {
        const out = {};
        for (const k of keys) if (data.has(k)) out[k] = structuredClone(data.get(k));
        return out;
      }
      const out = {};
      for (const [k, def] of Object.entries(keys)) out[k] = data.has(k) ? structuredClone(data.get(k)) : structuredClone(def);
      return out;
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj || {})) data.set(k, structuredClone(v));
    },
    async remove(keys) {
      for (const k of (Array.isArray(keys) ? keys : [keys])) data.delete(k);
    },
  };
}

async function bootSwHarness({ initialTabs } = {}) {
  const extId = 'iter4-w03-ext';
  const popupUrl = `chrome-extension://${extId}/popup.html`;
  const panelUrl = `chrome-extension://${extId}/library.html`;
  const local = createMemoryStorageArea({ allowed: true, profile: 'prof-iter4-w03' });
  const session = createMemoryStorageArea();
  const tabStore = new Map((initialTabs || [
    { id: 101, windowId: 1, index: 0, groupId: -1, pinned: false, active: true, incognito: false, url: 'https://app.example.test/dashboard', title: 'Dashboard' },
    { id: 102, windowId: 1, index: 1, groupId: -1, pinned: false, active: false, incognito: false, url: 'https://docs.example.test/spec', title: 'Spec' },
  ]).map(t => [t.id, { ...t }]));

  const groups = new Map();
  let nextGroupId = 10;
  let nextWorldId = 500;
  const portSent = [];
  const debuggerCalls = [];
  const debuggerEventListeners = [];
  const debuggerDetachListeners = [];
  const runtimeMsgListeners = [];
  let portMessageCb = null;
  let sendCommandHook = null;

  const chrome = {
    runtime: {
      id: extId,
      lastError: null,
      getManifest: () => ({ ...manifest }),
      getURL: p => `chrome-extension://${extId}/${p}`,
      getContexts: async ({ contextTypes, documentUrls } = {}) => {
        const all = [
          { contextType: 'POPUP', documentId: 'doc-popup', documentUrl: popupUrl, windowId: 1, incognito: false },
          { contextType: 'SIDE_PANEL', documentId: 'doc-panel', documentUrl: panelUrl, windowId: 1, incognito: false },
        ];
        return all.filter(c =>
          (!contextTypes || contextTypes.includes(c.contextType)) &&
          (!documentUrls || documentUrls.includes(c.documentUrl))
        );
      },
      onStartup: { addListener: () => {} },
      onInstalled: { addListener: () => {} },
      onMessage: { addListener: fn => { runtimeMsgListeners.push(fn); } },
      sendMessage: async () => ({}),
      connectNative: () => ({
        postMessage: msg => portSent.push(msg),
        onMessage: { addListener: fn => { portMessageCb = fn; } },
        onDisconnect: { addListener: () => {} },
        disconnect: () => {},
      }),
    },
    storage: { local, session, onChanged: { addListener: () => {} } },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {},
    },
    i18n: { getMessage: k => k, getUILanguage: () => 'en-US' },
    permissions: {
      contains: async () => true,
      onAdded: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
    },
    alarms: { create: () => {}, clear: async () => true, onAlarm: { addListener: () => {} } },
    windows: {
      update: async () => ({}),
      get: async id => ({ id, incognito: false, type: 'normal' }),
      onRemoved: { addListener: () => {} },
      onFocusChanged: { addListener: () => {} },
    },
    sidePanel: { open: async () => {} },
    contextMenus: {
      create: () => {},
      update: () => {},
      onClicked: { addListener: () => {}, hasListener: () => false },
    },
    downloads: {
      download: async () => 5001,
      onCreated: { addListener: () => {} },
      onChanged: { addListener: () => {} },
    },
    tabs: {
      query: async (filter = {}) => [...tabStore.values()].filter(t => {
        if (filter.groupId !== undefined && t.groupId !== filter.groupId) return false;
        if (filter.windowId !== undefined && t.windowId !== filter.windowId) return false;
        if (filter.active !== undefined && t.active !== filter.active) return false;
        return true;
      }).map(t => ({ ...t })),
      get: async id => {
        const t = tabStore.get(id);
        if (!t) throw new Error('No tab with id: ' + id);
        return { ...t };
      },
      update: async (id, patch) => {
        const t = tabStore.get(id);
        if (!t) throw new Error('No tab with id: ' + id);
        Object.assign(t, patch);
        return { ...t };
      },
      create: async ({ url }) => {
        const id = Math.max(100, ...tabStore.keys()) + 1;
        const t = { id, windowId: 1, index: tabStore.size, groupId: -1, pinned: false, active: false, incognito: false, url: url || 'about:blank', title: 'New' };
        tabStore.set(id, t);
        return { ...t };
      },
      remove: async id => { tabStore.delete(id); },
      group: async ({ tabIds, groupId, createProperties } = {}) => {
        const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
        let gid = groupId;
        if (gid === undefined) {
          gid = ++nextGroupId;
          groups.set(gid, { id: gid, windowId: createProperties?.windowId ?? 1, title: '', color: 'grey', shared: false });
        }
        for (const id of ids) {
          const t = tabStore.get(id);
          if (t) t.groupId = gid;
        }
        return gid;
      },
      ungroup: async tabIds => {
        for (const id of (Array.isArray(tabIds) ? tabIds : [tabIds])) {
          const t = tabStore.get(id);
          if (t) t.groupId = -1;
        }
      },
      move: async (tabId, props) => {
        const t = tabStore.get(tabId);
        if (t) {
          if (Number.isInteger(props.windowId)) t.windowId = props.windowId;
          if (Number.isInteger(props.index)) t.index = props.index;
        }
        return t ? { ...t } : {};
      },
      onCreated: { addListener: () => {} },
      onUpdated: { addListener: () => {} },
      onActivated: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
      onDetached: { addListener: () => {} },
      onMoved: { addListener: () => {} },
    },
    tabGroups: {
      get: async gid => {
        const g = groups.get(gid);
        if (!g) throw new Error('No group ' + gid);
        return { ...g };
      },
      update: async (gid, patch) => {
        const g = groups.get(gid);
        if (!g) throw new Error('No group ' + gid);
        Object.assign(g, patch);
        return { ...g };
      },
      query: async () => [...groups.values()].map(g => ({ ...g })),
      onRemoved: { addListener: () => {} },
    },
    debugger: {
      getTargets: async () => [...tabStore.values()].map(t => ({
        id: `target-${t.id}`,
        type: 'page',
        tabId: t.id,
        url: t.url,
        title: t.title,
      })),
      attach: async () => {},
      detach: async () => {},
      sendCommand: async (debuggee, method, params) => {
        debuggerCalls.push({ debuggee: { ...debuggee }, method, params: params ? structuredClone(params) : {} });
        if (sendCommandHook) {
          const hooked = await sendCommandHook(debuggee, method, params);
          if (hooked !== undefined) return hooked;
        }
        if (method === 'Page.getFrameTree') {
          const t = tabStore.get(debuggee.tabId);
          return { frameTree: { frame: { id: `frame-${debuggee.tabId}`, url: t?.url || 'about:blank' }, childFrames: [] } };
        }
        if (method === 'Page.createIsolatedWorld') {
          return { executionContextId: ++nextWorldId };
        }
        if (method === 'Runtime.evaluate' || method === 'Runtime.callFunctionOn') {
          return { result: { type: 'object', value: {} } };
        }
        return {};
      },
      onEvent: { addListener: fn => { debuggerEventListeners.push(fn); } },
      onDetach: { addListener: fn => { debuggerDetachListeners.push(fn); } },
    },
  };

  const ctx = vm.createContext({
    chrome,
    console,
    Date,
    URL,
    URLSearchParams,
    crypto: { randomUUID, getRandomValues: arr => globalThis.crypto.getRandomValues(arr) },
    navigator: { userAgent: 'Mozilla/5.0 Chrome/134.0.0.0' },
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    importScripts: () => {},
  });
  ctx.globalThis = ctx;
  for (const file of extFiles) {
    vm.runInContext(extSources[file], ctx, { filename: file });
  }
  await sleep(25);

  let rpcId = 1;
  const rpc = async (method, params = {}, sessionId, hostSessionId) => {
    const id = rpcId++;
    const before = portSent.length;
    portMessageCb({
      id,
      method,
      params,
      ...(sessionId ? { sessionId } : {}),
      ...(hostSessionId ? { hostSessionId } : {}),
    });
    const deadline = Date.now() + 2500;
    for (let i = 0; Date.now() < deadline; i++) {
      await new Promise(r => (i < 15 ? setImmediate(r) : setTimeout(r, 10)));
      const reply = portSent.slice(before).find(m => m.id === id);
      if (reply) {
        if (reply.error) {
          const err = new Error(reply.error.message);
          err.code = reply.error.code;
          throw err;
        }
        return reply.result;
      }
    }
    throw new Error(`RPC timeout: ${method}`);
  };

  const uiSend = (message, sender) =>
    new Promise(resolve => {
      for (const fn of runtimeMsgListeners) {
        let done = false;
        const ret = fn(message, sender, res => { done = true; resolve(res); });
        if (ret === true || done) return;
      }
      resolve(undefined);
    });

  return {
    ctx,
    popupSender: { id: extId, url: popupUrl, documentId: 'doc-popup', frameId: 0 },
    panelSender: { id: extId, url: panelUrl, documentId: 'doc-panel', frameId: 0 },
    portSent,
    debuggerCalls,
    tabStore,
    rpc,
    uiSend,
    setSendCommandHook: fn => { sendCommandHook = fn; },
    fireDebuggerEvent: (source, method, params) => { for (const fn of debuggerEventListeners) fn(source, method, params); },
  };
}

// ============================================================================
// 1. Manifest Exact 7 Required Permissions & Zero Dynamic Eval Invariants
// ============================================================================
{
  assert.deepEqual(
    [...manifest.permissions].sort(),
    ['alarms', 'debugger', 'nativeMessaging', 'sidePanel', 'storage', 'tabGroups', 'tabs'],
    'manifest.json must preserve the required permissions',
  );
  assert.equal(manifest.permissions.length, 7);
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.optional_host_permissions, undefined);
  assert.equal(manifest.externally_connectable, undefined);
  for (const [name, src] of [
    ['debug-policy.js', extSources['debug-policy.js']],
    ['sw.js', extSources['sw.js']],
    ['popup.js', popupJs],
  ]) {
    assert.equal(/\beval\s*\(/.test(src), false, `${name} must not contain eval()`);
    assert.equal(/\bnew\s+Function\s*\(/.test(src), false, `${name} must not contain new Function()`);
  }
}

// ============================================================================
// 2. [R1 P2-5c] DSH.outlinePageMeta URL Sanitization & Strict Output Allowlist
// ============================================================================
{
  const h = await bootSwHarness();
  const policy = h.ctx.dshDebugPolicy;

  const borrow = await h.rpc('DSH.requestTabBorrow', { taskId: 't-p25c', tabs: [{ tabId: 101, access: 'read_only' }] }, undefined, 'sess-p25c');
  await h.uiSend({ type: 'tab-borrow-approve', requestId: borrow.requestId, tabIds: [101] }, h.panelSender);
  const { sessionId } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-p25c');

  // 2a: Dangerous schemes & credentials-in-URL sanitized; non-allowlisted fields & CDP objectId/preview stripped
  const dangerousUrlCases = [
    ['javascript:alert(1)', ''],
    ['JAVASCRIPT:void(0)', ''],
    ['data:text/html,<script>alert(1)</script>', ''],
    ['blob:https://app.example.test/550e8400-e29b-41d4-a716-446655440000', ''],
    ['file:///C:/secret/passwords.txt', ''],
    ['chrome://settings/', ''],
    ['https://chromewebstore.google.com/detail/fake-ext/abcdef', ''],
    ['https://alice:s3cr3t@app.example.test/board?token=SECRET_TOK&api_key=K99&page=2#access_token=JWT_LEAK&view=grid', 'https://app.example.test/board?page=2#view=grid'],
    ['https://app.example.test/clean?q=docs#section-1', 'https://app.example.test/clean?q=docs#section-1'],
    ['about:blank', 'about:blank'],
  ];

  for (const [rawHref, expectedHref] of dangerousUrlCases) {
    h.setSendCommandHook(async (_d, method) => {
      if (method === 'Runtime.evaluate') {
        return {
          result: {
            type: 'object',
            objectId: 'leaked-object-id',
            className: 'LeakedClass',
            preview: { secret: 'PREVIEW_LEAK' },
            value: {
              href: rawHref,
              url: rawHref,
              canonicalUrl: rawHref,
              dpr: 2,
              viewportCounts: { above: 1, inView: 4, below: 2, extraCount: 99 },
              scrollableContainers: Array.from({ length: 20 }, (_, i) => ({
                tag: i === 0 ? 'DIV' : 'section',
                role: i === 0 ? 'list' : 'bad<script>',
                scrollTop: 120.4,
                scrollHeight: 2000,
                clientHeight: 400,
                scrollLeft: 0,
                scrollWidth: 400,
                clientWidth: 400,
                canScrollY: true,
                canScrollX: false,
                atTop: false,
                atBottom: false,
                atRight: false,
                scrollable: true,
                virtualized: i === 0,
                leakedInnerHtml: '<b>SECRET_HTML</b>',
              })),
              domHints: { scrollableCount: 25, draggableCount: 3, dropzoneCount: 1, hasVirtualized: true, secretHint: 'LEAK' },
              hiddenElementCount: 7,
              hiddenCount: 7,
              cookies: 'sid=COOKIE_SECRET',
              localStorage: { auth: 'LS_SECRET' },
              rawBodyText: 'PRIVATE_PAGE_TEXT',
            },
          },
        };
      }
      return undefined;
    });
    const res = await h.rpc('DSH.outlinePageMeta', {}, sessionId, 'sess-p25c');
    assert.equal(Object.hasOwn(res.result, 'objectId'), false, 'CDP objectId must be stripped');
    assert.equal(Object.hasOwn(res.result, 'preview'), false, 'CDP preview must be stripped');
    const val = res.result.value;
    assert.equal(val.href, expectedHref, `href sanitization failed for ${rawHref}`);
    assert.equal(val.url, expectedHref, `url sanitization failed for ${rawHref}`);
    assert.equal(val.canonicalUrl, expectedHref, `canonicalUrl sanitization failed for ${rawHref}`);
    assert.equal(val.dpr, 2);
    assert.deepEqual(plain(val.viewportCounts), { above: 1, inView: 4, below: 2 });
    assert.equal(val.scrollableContainers.length, 12, 'scrollableContainers must be capped at 12');
    assert.equal(val.scrollableContainers[0].tag, 'div');
    assert.equal(val.scrollableContainers[0].role, 'list');
    assert.equal(val.scrollableContainers[0].virtualized, true);
    assert.equal(Object.hasOwn(val.scrollableContainers[0], 'leakedInnerHtml'), false);
    assert.equal(Object.hasOwn(val.scrollableContainers[1], 'role'), false, 'Invalid role token must be stripped');
    assert.deepEqual(plain(val.domHints), { scrollableCount: 12, draggableCount: 3, dropzoneCount: 1, hasVirtualized: true });
    assert.equal(val.hiddenElementCount, 7);
    assert.equal(val.hiddenCount, 7);
    for (const forbidden of ['cookies', 'localStorage', 'rawBodyText']) {
      assert.equal(Object.hasOwn(val, forbidden), false, `Non-allowlisted field ${forbidden} must be stripped`);
    }
    const dumped = JSON.stringify(res);
    for (const leak of ['COOKIE_SECRET', 'LS_SECRET', 'PRIVATE_PAGE_TEXT', 'SECRET_HTML', 'PREVIEW_LEAK', 's3cr3t', 'SECRET_TOK', 'JWT_LEAK']) {
      assert.equal(dumped.includes(leak), false, `Sanitized outlinePageMeta must never contain ${leak}`);
    }
  }

  // 2b: [R1 P1-3] Explicit contextId MUST enforce permittedFrame + worldCache (docVersion + readWorldContextId)
  {
    const overlongUrl = 'https://app.example.test/' + 'a'.repeat(3000);
    let evalCalls = 0;
    const makeEvalSend = () => async method => {
      if (method === 'Runtime.evaluate') {
        evalCalls++;
        return {
          result: {
            type: 'object',
            value: {
              href: overlongUrl,
              canonicalUrl: 'javascript:evil()',
              dpr: 999, // out of allowed range (0, 16]
              arbitraryLeak: { nested: true },
            },
          },
        };
      }
      return {};
    };

    // Unverified explicit contextId with NO worldCache MUST be denied without calling Runtime.evaluate
    evalCalls = 0;
    await assert.rejects(
      () => policy.command('DSH.outlinePageMeta', { contextId: 88 }, makeEvalSend()),
      /unavailable/i,
      'Explicit contextId without worldCache must be denied',
    );
    assert.equal(evalCalls, 0, 'Unverified explicit contextId without worldCache must never call Runtime.evaluate');

    // Arbitrary/mismatched explicit contextId (not matching worldCache.readWorldContextId) MUST be denied
    evalCalls = 0;
    const validCache = {
      getDocVersion: () => 5,
      get: () => ({
        docVersion: 5,
        mainFrameId: 'frame-101',
        mainFrameUrl: 'https://app.example.test/dashboard',
        readWorldContextId: 88,
        indicatorContextId: 77,
      }),
      invalidate() {},
    };
    await assert.rejects(
      () => policy.command('DSH.outlinePageMeta', { contextId: 999 }, makeEvalSend(), null, () => 5, { worldCache: validCache }),
      /unavailable/i,
      'Mismatched explicit contextId must be denied',
    );
    await assert.rejects(
      () => policy.command('DSH.outlinePageMeta', { contextId: 77 }, makeEvalSend(), null, () => 5, { worldCache: validCache }),
      /unavailable/i,
      'indicatorContextId must not be accepted as readWorldContextId for DSH.outlinePageMeta',
    );
    await assert.rejects(
      () => policy.command('DSH.outlinePageMeta', { contextId: 0 }, makeEvalSend(), null, () => 5, { worldCache: validCache }),
      /unavailable/i,
      'Non-positive contextId must be denied',
    );
    assert.equal(evalCalls, 0, 'Unmatched/invalid explicit contextIds must never call Runtime.evaluate');

    // Explicit contextId matching cached readWorldContextId on RESTRICTED mainFrameUrl MUST be denied!
    for (const restrictedUrl of ['chrome://settings/', 'https://chromewebstore.google.com/detail/fake/abc', 'file:///C:/secret.txt']) {
      evalCalls = 0;
      const restrictedCache = {
        getDocVersion: () => 5,
        get: () => ({
          docVersion: 5,
          mainFrameId: 'frame-101',
          mainFrameUrl: restrictedUrl,
          readWorldContextId: 88,
        }),
        invalidate() {},
      };
      await assert.rejects(
        () => policy.command('DSH.outlinePageMeta', { contextId: 88 }, makeEvalSend(), null, () => 5, { worldCache: restrictedCache }),
        /unavailable/i,
        `Explicit contextId on restricted frame (${restrictedUrl}) must be denied`,
      );
      assert.equal(evalCalls, 0, `Restricted frame (${restrictedUrl}) must never reach Runtime.evaluate`);
    }

    // Stale docVersion on explicit contextId MUST be denied!
    evalCalls = 0;
    const staleCache = {
      getDocVersion: () => 6,
      get: () => ({
        docVersion: 5,
        mainFrameId: 'frame-101',
        mainFrameUrl: 'https://app.example.test/dashboard',
        readWorldContextId: 88,
      }),
      invalidate() {},
    };
    await assert.rejects(
      () => policy.command('DSH.outlinePageMeta', { contextId: 88 }, makeEvalSend(), null, () => 6, { worldCache: staleCache }),
      /unavailable/i,
      'Stale docVersion explicit contextId must be denied',
    );
    assert.equal(evalCalls, 0, 'Stale docVersion explicit contextId must never reach Runtime.evaluate');

    // Verified explicit contextId (matching permittedFrame + docVersion + readWorldContextId) IS allowed + sanitized!
    evalCalls = 0;
    const directRes = await policy.command('DSH.outlinePageMeta', { contextId: 88 }, makeEvalSend(), null, () => 5, { worldCache: validCache });
    assert.equal(evalCalls, 1, 'Verified explicit contextId should run Runtime.evaluate once');
    assert.equal(directRes.result.value.href.length, 2048, 'URL length must be bounded to <= 2048 chars');
    assert.equal(directRes.result.value.canonicalUrl, '');
    assert.equal(Object.hasOwn(directRes.result.value, 'dpr'), false, 'Out-of-range dpr must be dropped');
    assert.equal(Object.hasOwn(directRes.result.value, 'arbitraryLeak'), false);

    // End-to-end SW RPC verification: unverified explicit contextId denied, warm cached readWorldContextId allowed
    h.setSendCommandHook(async (_d, method) => {
      if (method === 'Runtime.evaluate') return { result: { type: 'object', value: { href: 'https://app.example.test/dashboard' } } };
      return undefined;
    });
    const beforeWarm = h.debuggerCalls.length;
    await h.rpc('DSH.outlinePageMeta', {}, sessionId, 'sess-p25c');
    const warmEval = h.debuggerCalls.slice(beforeWarm).find(c => c.method === 'Runtime.evaluate');
    const verifiedCtxId = warmEval?.params?.contextId;
    assert.ok(Number.isInteger(verifiedCtxId) && verifiedCtxId > 0, 'Expected cached readWorldContextId from SW');

    const beforeBadRpc = h.debuggerCalls.length;
    await assert.rejects(
      () => h.rpc('DSH.outlinePageMeta', { contextId: verifiedCtxId + 777 }, sessionId, 'sess-p25c'),
      /unavailable/i,
      'SW RPC DSH.outlinePageMeta with unverified explicit contextId must be denied',
    );
    assert.equal(
      h.debuggerCalls.slice(beforeBadRpc).filter(c => c.method === 'Runtime.evaluate').length,
      0,
      'Denied SW RPC explicit contextId must not invoke Runtime.evaluate',
    );

    const okRpcRes = await h.rpc('DSH.outlinePageMeta', { contextId: verifiedCtxId }, sessionId, 'sess-p25c');
    assert.equal(okRpcRes.result.value.href, 'https://app.example.test/dashboard');
  }

  // 2c: [R1 P2-6] sanitizeNavigatedUrl camelCase sensitive query/hash param scrubbing
  {
    const camelUrl =
      'https://app.example.test/callback' +
      '?authToken=AT_LEAK_1&sessionId=SID_LEAK_2&csrfToken=CSRF_LEAK_3&bearerToken=BR_LEAK_4&secretKey=SK_LEAK_5&resetToken=RT_LEAK_6' +
      '&userAuthToken=UAT_LEAK_7&appSessionId=ASID_LEAK_8&myCSRFToken=MCSRF_LEAK_9' +
      '&page=2&sortBy=date&authorId=42' +
      '#authToken=HAT_LEAK_1&sessionId=HSID_LEAK_2&csrfToken=HCSRF_LEAK_3&bearerToken=HBR_LEAK_4&secretKey=HSK_LEAK_5&resetToken=HRT_LEAK_6&view=grid';

    const navEv = policy.event('Page.navigatedWithinDocument', { frameId: 'frame-101', url: camelUrl });
    assert.equal(
      navEv?.url,
      'https://app.example.test/callback?page=2&sortBy=date&authorId=42#view=grid',
      'Page.navigatedWithinDocument must strip camelCase sensitive query & #key=val hash params while preserving benign params',
    );
    for (const leak of [
      'AT_LEAK_1', 'SID_LEAK_2', 'CSRF_LEAK_3', 'BR_LEAK_4', 'SK_LEAK_5', 'RT_LEAK_6',
      'UAT_LEAK_7', 'ASID_LEAK_8', 'MCSRF_LEAK_9',
      'HAT_LEAK_1', 'HSID_LEAK_2', 'HCSRF_LEAK_3', 'HBR_LEAK_4', 'HSK_LEAK_5', 'HRT_LEAK_6',
    ]) {
      assert.equal(navEv.url.includes(leak), false, `Sanitized navigated URL must never leak ${leak}`);
    }

    // Hash-route query syntax (#/route?...) and lowercase/uppercase variants must also be scrubbed
    const hashRouteUrl =
      'https://app.example.test/app#/reset?resetToken=HR_LEAK&sessionid=LC_SID&AUTHTOKEN=UC_AT&secretKey=HR_SK&tab=security';
    const hashRouteEv = policy.event('Page.navigatedWithinDocument', { frameId: 'frame-101', url: hashRouteUrl });
    assert.equal(
      hashRouteEv?.url,
      'https://app.example.test/app#/reset?tab=security',
      'Hash-route query params with camelCase/lowercase/uppercase sensitive names must be scrubbed',
    );

    // Also verify through DSH.outlinePageMeta sanitization
    h.setSendCommandHook(async (_d, method) => {
      if (method === 'Runtime.evaluate') {
        return { result: { type: 'object', value: { href: camelUrl, url: hashRouteUrl, canonicalUrl: camelUrl } } };
      }
      return undefined;
    });
    const metaCamelRes = await h.rpc('DSH.outlinePageMeta', {}, sessionId, 'sess-p25c');
    assert.equal(metaCamelRes.result.value.href, 'https://app.example.test/callback?page=2&sortBy=date&authorId=42#view=grid');
    assert.equal(metaCamelRes.result.value.url, 'https://app.example.test/app#/reset?tab=security');
    assert.equal(metaCamelRes.result.value.canonicalUrl, 'https://app.example.test/callback?page=2&sortBy=date&authorId=42#view=grid');
  }

  h.setSendCommandHook(null);
}

// ============================================================================
// 3. [R1 P2-1] OOPIF Page.frameAttached Whitelisting & Forwarding
// ============================================================================
{
  const h = await bootSwHarness();
  const policy = h.ctx.dshDebugPolicy;

  // 3a: debug-policy.js event() unit verification
  assert.deepEqual(
    plain(policy.event('Page.frameAttached', {
      frameId: 'child-f1',
      parentFrameId: 'main-f0',
      stack: { callFrames: [{ url: 'https://secret.internal/bundle.js', lineNumber: 42 }] },
      extra: 'strip-me',
    })),
    { frameId: 'child-f1', parentFrameId: 'main-f0' },
    'Page.frameAttached must keep only frameId and parentFrameId and strip stack/extra fields',
  );
  assert.equal(policy.event('Page.frameAttached', { parentFrameId: 'main-f0' }), null, 'Missing frameId must be dropped');
  assert.equal(policy.event('Page.frameAttached', { frameId: 123 }), null, 'Non-string frameId must be dropped');

  // Attach tab 101
  const borrow = await h.rpc('DSH.requestTabBorrow', { taskId: 't-p21', tabs: [{ tabId: 101, access: 'read_write' }] }, undefined, 'sess-p21');
  await h.uiSend({ type: 'tab-borrow-approve', requestId: borrow.requestId, tabIds: [101] }, h.panelSender);
  const { sessionId: mainSid } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-p21');
  await h.rpc('Page.getFrameTree', {}, mainSid, 'sess-p21');

  // 3b: Main-frame Page.frameAttached forwards on mainSid without stack
  const beforeMain = h.portSent.length;
  h.fireDebuggerEvent({ tabId: 101 }, 'Page.frameAttached', {
    frameId: 'same-proc-sub-1',
    parentFrameId: 'frame-101',
    stack: { description: 'LEAK_STACK' },
  });
  const mainAttachEv = h.portSent.slice(beforeMain).find(m => m.method === 'Page.frameAttached');
  assert.ok(mainAttachEv, 'Main-frame Page.frameAttached must be forwarded');
  assert.equal(mainAttachEv.sessionId, mainSid);
  assert.deepEqual(plain(mainAttachEv.params), { frameId: 'same-proc-sub-1', parentFrameId: 'frame-101' });
  assert.equal(JSON.stringify(mainAttachEv).includes('LEAK_STACK'), false);

  // 3c: Auto-attached visible OOPIF (Target.attachedToTarget) emits Page.frameAttached immediately on mainSid
  const beforeOopif = h.portSent.length;
  h.fireDebuggerEvent({ tabId: 101 }, 'Target.attachedToTarget', {
    sessionId: 'cdp-oopif-vis',
    targetInfo: { targetId: 'oopif-vis-1', type: 'iframe', url: 'https://widget.example.test/embed', parentFrameId: 'frame-101' },
  });
  const oopifAutoEv = h.portSent.slice(beforeOopif).find(m => m.method === 'Page.frameAttached');
  assert.ok(oopifAutoEv, 'Visible OOPIF Target.attachedToTarget must emit Page.frameAttached on main session');
  assert.equal(oopifAutoEv.sessionId, mainSid);
  assert.deepEqual(plain(oopifAutoEv.params), { frameId: 'oopif-vis-1', parentFrameId: 'frame-101' });

  // 3d: Unattached visible OOPIF firing nested Page.frameAttached falls back to mainSid (stripping stack)
  const beforeNestedUnattached = h.portSent.length;
  h.fireDebuggerEvent({ tabId: 101, sessionId: 'cdp-oopif-vis' }, 'Page.frameAttached', {
    frameId: 'nested-in-oopif-1',
    parentFrameId: 'oopif-vis-1',
    stack: { callFrames: [{ functionName: 'SECRET_FN' }] },
  });
  const nestedUnattachedEv = h.portSent.slice(beforeNestedUnattached).find(m => m.method === 'Page.frameAttached');
  assert.ok(nestedUnattachedEv, 'Unattached visible OOPIF Page.frameAttached must forward via main session');
  assert.equal(nestedUnattachedEv.sessionId, mainSid);
  assert.deepEqual(plain(nestedUnattachedEv.params), { frameId: 'nested-in-oopif-1', parentFrameId: 'oopif-vis-1' });
  assert.equal(JSON.stringify(nestedUnattachedEv).includes('SECRET_FN'), false);

  // 3e: Attached visible OOPIF firing nested Page.frameAttached forwards on its child plugin session
  const { sessionId: childSid } = await h.rpc('Target.attachToTarget', { targetId: 'oopif-vis-1' }, undefined, 'sess-p21');
  const beforeNestedAttached = h.portSent.length;
  h.fireDebuggerEvent({ tabId: 101, sessionId: 'cdp-oopif-vis' }, 'Page.frameAttached', {
    frameId: 'nested-in-oopif-2',
    parentFrameId: 'oopif-vis-1',
    stack: { callFrames: [{ url: 'https://secret.stack/x.js' }] },
  });
  const nestedAttachedEv = h.portSent.slice(beforeNestedAttached).find(m => m.method === 'Page.frameAttached');
  assert.ok(nestedAttachedEv, 'Attached visible OOPIF Page.frameAttached must forward on child plugin session');
  assert.equal(nestedAttachedEv.sessionId, childSid);
  assert.deepEqual(plain(nestedAttachedEv.params), { frameId: 'nested-in-oopif-2', parentFrameId: 'oopif-vis-1' });

  // 3f: Restricted OOPIF (chrome://) NEVER emits Page.frameAttached; late transition to https:// emits ONCE
  const beforeRestricted = h.portSent.length;
  h.fireDebuggerEvent({ tabId: 101 }, 'Target.attachedToTarget', {
    sessionId: 'cdp-oopif-res',
    targetInfo: { targetId: 'oopif-res-1', type: 'iframe', url: 'chrome://settings/', parentFrameId: 'frame-101' },
  });
  h.fireDebuggerEvent({ tabId: 101, sessionId: 'cdp-oopif-res' }, 'Page.frameAttached', {
    frameId: 'restricted-child-1',
    parentFrameId: 'oopif-res-1',
  });
  assert.equal(
    h.portSent.slice(beforeRestricted).filter(m => m.method === 'Page.frameAttached').length,
    0,
    'Restricted chrome:// OOPIF must never emit Page.frameAttached',
  );

  // Transition oopif-res-1 to https:// via Target.targetInfoChanged -> emits ONCE
  const beforeTransition = h.portSent.length;
  h.fireDebuggerEvent({ tabId: 101 }, 'Target.targetInfoChanged', {
    targetInfo: { targetId: 'oopif-res-1', type: 'iframe', url: 'https://safe.example.test/frame', parentFrameId: 'frame-101' },
  });
  h.fireDebuggerEvent({ tabId: 101 }, 'Target.targetInfoChanged', {
    targetInfo: { targetId: 'oopif-res-1', type: 'iframe', url: 'https://safe.example.test/frame#hash', parentFrameId: 'frame-101' },
  });
  const transEvents = h.portSent.slice(beforeTransition).filter(m => m.method === 'Page.frameAttached');
  assert.equal(transEvents.length, 1, 'Late-visible OOPIF transition must emit Page.frameAttached exactly once');
  assert.deepEqual(plain(transEvents[0].params), { frameId: 'oopif-res-1', parentFrameId: 'frame-101' });
}

// ============================================================================
// 4. [R1 P2-5a] Cross-Session DSH.indicator Style Refresh (Re-attach + Warm callFunctionOn)
// ============================================================================
{
  // Build a persistent isolated-world DOM sandbox that executes real INDICATOR_SCRIPT & updateWorkIndicator
  function createPersistentIndicatorWorld({ withFavicon = true } = {}) {
    const styleProps = new Map();
    const makeNode = tag => {
      const attrs = new Map();
      const classes = new Set();
      const node = {
        tagName: tag.toUpperCase(),
        isConnected: false,
        children: [],
        textContent: '',
        offsetWidth: 0,
        style: {
          cssText: '',
          pointerEvents: 'none',
          setProperty(k, v) { styleProps.set(k, v); this[k] = v; },
          getPropertyValue(k) { return styleProps.get(k) || this[k] || ''; },
        },
        classList: {
          add(c) { classes.add(c); },
          remove(c) { classes.delete(c); },
          toggle(c, force) {
            if (force === undefined) { if (classes.has(c)) classes.delete(c); else classes.add(c); }
            else if (force) classes.add(c); else classes.delete(c);
          },
          contains(c) { return classes.has(c); },
        },
        set className(val) {
          classes.clear();
          for (const part of String(val || '').split(/\s+/).filter(Boolean)) classes.add(part);
        },
        get className() { return [...classes].join(' '); },
        setAttribute(k, v) {
          attrs.set(k, String(v));
          if (k === 'href') this._href = String(v);
        },
        getAttribute(k) {
          if (k === 'href') return this._href ?? attrs.get('href') ?? null;
          return attrs.has(k) ? attrs.get(k) : null;
        },
        removeAttribute(k) {
          attrs.delete(k);
          if (k === 'href') this._href = null;
        },
        set href(v) { this._href = String(v); attrs.set('href', String(v)); },
        get href() { return this._href || ''; },
        append(...items) {
          for (const it of items) {
            if (it && typeof it === 'object') { it.isConnected = true; this.children.push(it); }
          }
        },
        appendChild(it) { this.append(it); return it; },
        remove() { this.isConnected = false; },
        querySelectorAll: () => [],
        attachShadow() {
          const sr = makeNode('shadow-root');
          this._shadow = sr;
          return sr;
        },
      };
      return node;
    };

    const head = makeNode('head');
    const faviconLink = withFavicon ? makeNode('link') : null;
    if (faviconLink) {
      faviconLink.rel = 'icon';
      faviconLink.setAttribute('href', '/original-favicon.ico');
      head.append(faviconLink);
    }
    const docEl = makeNode('html');
    const document = {
      head,
      documentElement: docEl,
      createElement: tag => makeNode(tag),
      createElementNS: (_ns, tag) => makeNode(tag),
      querySelectorAll: sel => (sel === 'link[rel~="icon"]' && faviconLink ? [faviconLink] : []),
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const world = {
      document,
      setTimeout,
      clearTimeout,
      Date,
      encodeURIComponent,
      parseFloat,
      parseInt,
      Math,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    world.window = world;
    world.top = world;
    world.globalThis = world;
    vm.createContext(world);

    const findByClass = (root, cls) => {
      if (!root) return null;
      if (root.classList?.contains?.(cls)) return root;
      for (const ch of root.children || []) {
        const hit = findByClass(ch, cls);
        if (hit) return hit;
      }
      if (root._shadow) return findByClass(root._shadow, cls);
      return null;
    };
    const findByTag = (root, tag) => {
      if (!root) return null;
      if (root.tagName === tag.toUpperCase()) return root;
      for (const ch of root.children || []) {
        const hit = findByTag(ch, tag);
        if (hit) return hit;
      }
      if (root._shadow) return findByTag(root._shadow, tag);
      return null;
    };

    return {
      world,
      head,
      styleProps,
      faviconLink,
      inspectDom: () => {
        const ind = world.__dshIndicator?.();
        const host = docEl.children[0] || null;
        const tagEl = findByClass(host, 'session-tag');
        const pathEl = findByTag(host, 'path');
        return {
          indicator: ind,
          cssAccent: styleProps.get('--dsh-accent'),
          cssRgb: styleProps.get('--dsh-accent-rgb'),
          tagText: tagEl?.textContent || '',
          arrowFill: pathEl?.getAttribute('fill') || '',
          faviconHref: faviconLink?.getAttribute('href') || '',
          headChildCount: head.children.length,
        };
      },
      runEval: expr => {
        const value = vm.runInContext(expr, world);
        return { result: { type: typeof value, value } };
      },
      runCallFn: (fnDecl, args = []) => {
        const fn = vm.runInContext(`(${fnDecl})`, world);
        const value = fn(...args.map(a => a?.value));
        return { result: { type: typeof value, value } };
      },
    };
  }

  // 4a: Full SW cross-session detach & re-attach against persistent browser isolated world
  const h = await bootSwHarness();
  const iso = createPersistentIndicatorWorld();
  h.setSendCommandHook(async (_d, method, params) => {
    if (method === 'Runtime.evaluate') return iso.runEval(params.expression);
    if (method === 'Runtime.callFunctionOn') return iso.runCallFn(params.functionDeclaration, params.arguments);
    return undefined;
  });

  const idA = h.ctx.dshSessionIdentity.resolve('sess-alpha-color');
  const idB = h.ctx.dshSessionIdentity.resolve('sess-beta-different');
  assert.notEqual(idA.sessionTag, idB.sessionTag);

  // Session A borrows, attaches, and renders indicator
  const borrowA = await h.rpc('DSH.requestTabBorrow', { taskId: 't-ind-a', tabs: [{ tabId: 101, access: 'read_write' }] }, undefined, 'sess-alpha-color');
  await h.uiSend({ type: 'tab-borrow-approve', requestId: borrowA.requestId, tabIds: [101] }, h.panelSender);
  const { sessionId: sidA } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-alpha-color');
  await h.rpc('DSH.indicator', { frameId: 'frame-101', status: 'working', point: { x: 80, y: 90, click: false } }, sidA, 'sess-alpha-color');

  const domA = iso.inspectDom();
  assert.equal(domA.indicator.state, 'working');
  assert.equal(domA.indicator.accentColor, idA.accentColor);
  assert.equal(domA.indicator.sessionTag, idA.sessionTag);
  assert.equal(domA.cssAccent, idA.accentColor);
  assert.equal(domA.tagText, idA.sessionTag);
  assert.equal(domA.arrowFill, idA.accentColor);
  assert.equal(domA.faviconHref, '/original-favicon.ico', 'Indicator must never overwrite page favicon');
  assert.equal(domA.headChildCount, 1, 'Indicator must never append extra head link elements');

  // Session A returns & detaches (isolated world stays alive in same page document, just like Chromium!)
  await h.rpc('DSH.returnTaskTabs', { taskId: 't-ind-a' }, undefined, 'sess-alpha-color');
  assert.equal(iso.inspectDom().indicator.state, 'idle', 'Detach must end prior cursor lease');

  // Session B borrows, re-attaches to same tab, and invokes DSH.indicator -> style MUST refresh to Session B!
  const borrowB = await h.rpc('DSH.requestTabBorrow', { taskId: 't-ind-b', tabs: [{ tabId: 101, access: 'read_write' }] }, undefined, 'sess-beta-different');
  await h.uiSend({ type: 'tab-borrow-approve', requestId: borrowB.requestId, tabIds: [101] }, h.panelSender);
  const { sessionId: sidB } = await h.rpc('Target.attachToTarget', { targetId: 'target-101' }, undefined, 'sess-beta-different');
  await h.rpc('DSH.indicator', { frameId: 'frame-101', status: 'working', point: { x: 160, y: 200, click: true } }, sidB, 'sess-beta-different');

  const domB = iso.inspectDom();
  assert.equal(domB.indicator.state, 'working');
  assert.equal(domB.indicator.accentColor, idB.accentColor, 'Re-attached Session B must refresh accentColor');
  assert.equal(domB.indicator.sessionTag, idB.sessionTag, 'Re-attached Session B must refresh sessionTag');
  assert.equal(domB.cssAccent, idB.accentColor, 'Shadow DOM --dsh-accent CSS var must refresh to Session B');
  assert.equal(domB.tagText, idB.sessionTag, 'Session badge text must refresh to Session B');
  assert.equal(domB.arrowFill, idB.accentColor, 'Cursor SVG fill must refresh to Session B');
  assert.equal(domB.faviconHref, '/original-favicon.ico', 'Cross-session refresh must leave page favicon untouched');
  assert.equal(domB.headChildCount, 1, 'Cross-session refresh must never append extra head link elements');

  // 4b: Warm Runtime.callFunctionOn-only cross-session style refresh (ZERO Runtime.evaluate RTTs!)
  const policy = h.ctx.dshDebugPolicy;
  const isoWarm = createPersistentIndicatorWorld();
  const warmCache = {
    docVersion: 1,
    mainFrameId: 'frame-101',
    mainFrameUrl: 'https://app.example.test/dashboard',
    indicatorContextId: 901,
    indicatorBootstrapped: false,
    readWorldContextId: null,
  };
  const worldCacheApi = {
    getDocVersion: () => 1,
    get: () => ({ ...warmCache }),
    setMainFrame(id, url) { warmCache.mainFrameId = id; warmCache.mainFrameUrl = url; },
    setIndicatorContext(id, boot) { warmCache.indicatorContextId = id; warmCache.indicatorBootstrapped = boot; },
    invalidate() { warmCache.indicatorContextId = null; warmCache.indicatorBootstrapped = false; },
  };
  const warmCalls = [];
  const warmSend = async (method, params) => {
    warmCalls.push({ method, params });
    if (method === 'Runtime.evaluate') return isoWarm.runEval(params.expression);
    if (method === 'Runtime.callFunctionOn') return isoWarm.runCallFn(params.functionDeclaration, params.arguments);
    return {};
  };

  // Cold bootstrap with Session A
  await policy.command(
    'DSH.indicator',
    { frameId: 'frame-101', status: 'working', point: { x: 10, y: 20, click: false } },
    warmSend,
    null,
    () => 1,
    { worldCache: worldCacheApi, sessionIdentity: { accentColor: '#3b82f6', sessionTag: 'DSH · #1111' } },
  );
  assert.equal(isoWarm.inspectDom().cssAccent, '#3b82f6');
  assert.equal(isoWarm.inspectDom().tagText, 'DSH · #1111');

  // Now warmCache.indicatorBootstrapped === true: switch to Session C -> MUST refresh via Runtime.callFunctionOn in 1 RTT!
  const beforeWarmSwitch = warmCalls.length;
  await policy.command(
    'DSH.indicator',
    { frameId: 'frame-101', status: 'working', point: { x: 40, y: 50, click: true } },
    warmSend,
    null,
    () => 1,
    { worldCache: worldCacheApi, sessionIdentity: { accentColor: '#16a34a', sessionTag: 'DSH · #9999' } },
  );
  const switchCalls = warmCalls.slice(beforeWarmSwitch);
  assert.equal(switchCalls.length, 1, 'Warm cross-session indicator style refresh must take exactly 1 CDP RTT');
  assert.equal(switchCalls[0].method, 'Runtime.callFunctionOn');
  const domWarmC = isoWarm.inspectDom();
  assert.equal(domWarmC.indicator.accentColor, '#16a34a');
  assert.equal(domWarmC.indicator.sessionTag, 'DSH · #9999');
  assert.equal(domWarmC.cssAccent, '#16a34a');
  assert.equal(domWarmC.tagText, 'DSH · #9999');
  assert.equal(domWarmC.arrowFill, '#16a34a');
  assert.equal(domWarmC.faviconHref, '/original-favicon.ico', 'Warm 1-RTT refresh must leave page favicon untouched');
  assert.equal(domWarmC.headChildCount, 1, 'Warm 1-RTT refresh must never append extra head link elements');

  // 4c: Page with NO favicon link keeps head.children empty across working/meta/capture/idle
  const isoNoIcon = createPersistentIndicatorWorld({ withFavicon: false });
  isoNoIcon.runEval(h.ctx.dshPageOperations.INDICATOR_SCRIPT);
  isoNoIcon.runEval("globalThis.__dshStatus('working', { x: 20, y: 30, click: true }, { accentColor: '#0891b2', sessionTag: 'DSH · #0001' })");
  assert.equal(isoNoIcon.inspectDom().headChildCount, 0, 'Working on a no-favicon page must not inject a <link>');
  isoNoIcon.runEval("globalThis.__dshStatus('capture')");
  isoNoIcon.runEval("globalThis.__dshStatus('captured')");
  isoNoIcon.runEval("globalThis.__dshStatus('idle')");
  assert.equal(isoNoIcon.inspectDom().headChildCount, 0, 'Idle on a no-favicon page must leave <head> untouched');

  // Clean up timers from lease
  await policy.command('DSH.indicator', { frameId: 'frame-101', status: 'idle', point: null }, warmSend, null, () => 1, { worldCache: worldCacheApi });
  await h.rpc('DSH.returnTaskTabs', { taskId: 't-ind-b' }, undefined, 'sess-beta-different');
}

// ============================================================================
// 5. [I4-R5] Extension Popup Honest Reconnect Diagnostics & Accessibility
// ============================================================================
{
  // 5a: Static HTML CSP + ARIA live region / describedby checks
  assert.match(
    popupHtml,
    /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'">/,
    'popup.html must preserve strict MV3 CSP',
  );
  assert.match(popupHtml, /id="hint"[^>]*role="status"[^>]*aria-live="polite"[^>]*aria-atomic="true"/, '#hint must be an accessible polite status live region');
  assert.match(popupHtml, /id="reconnect-now"[^>]*aria-describedby="state hint"/, '#reconnect-now must reference #state and #hint via aria-describedby');

  function parsePopupHtml(html) {
    const byId = new Map();
    const makeEl = (tag, attrs = {}) => {
      const listeners = new Map();
      const attrMap = new Map();
      const dataset = {};
      const el = {
        tagName: tag.toUpperCase(),
        id: '',
        hidden: false,
        disabled: false,
        checked: false,
        type: '',
        textContent: '',
        children: [],
        parentNode: null,
        dataset,
        style: { setProperty() {} },
        setAttribute(k, v) {
          attrMap.set(k, String(v));
          if (k === 'id') this.id = String(v);
          else if (k === 'hidden') this.hidden = true;
          else if (k === 'disabled') this.disabled = true;
          else if (k === 'type') this.type = String(v);
          else if (k.startsWith('data-')) {
            const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
            dataset[camel] = String(v);
          }
        },
        removeAttribute(k) {
          attrMap.delete(k);
          if (k === 'hidden') this.hidden = false;
          else if (k === 'disabled') this.disabled = false;
        },
        getAttribute(k) {
          if (k === 'id') return this.id || null;
          return attrMap.has(k) ? attrMap.get(k) : null;
        },
        append(...nodes) {
          for (const n of nodes) {
            if (typeof n === 'string') this.textContent += n;
            else if (n) { n.parentNode = this; this.children.push(n); }
          }
        },
        replaceChildren(...nodes) { this.children = []; this.textContent = ''; this.append(...nodes); },
        addEventListener(ev, fn) {
          if (!listeners.has(ev)) listeners.set(ev, []);
          listeners.get(ev).push(fn);
        },
        async dispatch(ev, extra = {}) {
          const eventObj = { isTrusted: true, currentTarget: this, target: this, ...extra };
          for (const fn of [...(listeners.get(ev) || [])]) {
            const r = fn(eventObj);
            if (r && typeof r.then === 'function') await r;
          }
        },
        querySelectorAll(sel) {
          const out = [];
          const walk = node => {
            for (const ch of node.children) {
              if (
                (sel.startsWith('#') && ch.id === sel.slice(1)) ||
                (sel.startsWith('.') && (ch.getAttribute('class') || '').split(/\s+/).includes(sel.slice(1))) ||
                (sel === '[data-text]' && ch.getAttribute('data-text') !== null) ||
                (sel === '[data-entry]' && ch.getAttribute('data-entry') !== null) ||
                (sel.startsWith('[data-text="') && ch.getAttribute('data-text') === sel.slice(12, -2)) ||
                (sel.startsWith('[data-entry="') && ch.getAttribute('data-entry') === sel.slice(13, -2)) ||
                (sel === 'link[href="popup.css"]' && ch.tagName === 'LINK' && ch.getAttribute('href') === 'popup.css') ||
                (ch.tagName === sel.toUpperCase())
              ) out.push(ch);
              walk(ch);
            }
          };
          walk(this);
          return out;
        },
        querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      };
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      return el;
    };

    const root = makeEl('document');
    const stack = [root];
    const voidTags = new Set(['meta', 'link', 'img', 'input', 'br', 'hr']);
    const tagRe = /<\/?([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g;
    let m;
    while ((m = tagRe.exec(html))) {
      const raw = m[0];
      const tag = m[1].toLowerCase();
      const attrStr = m[2] || '';
      if (raw.startsWith('</')) {
        while (stack.length > 1 && stack[stack.length - 1].tagName !== tag.toUpperCase()) stack.pop();
        if (stack.length > 1) stack.pop();
        continue;
      }
      const attrs = {};
      const attrRe = /([a-zA-Z0-9:-]+)(?:="([^"]*)")?/g;
      let a;
      while ((a = attrRe.exec(attrStr))) attrs[a[1]] = a[2] ?? '';
      const el = makeEl(tag, attrs);
      if (el.id) byId.set(el.id, el);
      stack[stack.length - 1].append(el);
      if (!voidTags.has(tag) && !raw.endsWith('/>')) stack.push(el);
    }
    return {
      documentElement: makeEl('html'),
      head: root.querySelector('head'),
      getElementById: id => byId.get(id) || null,
      querySelectorAll: sel => root.querySelectorAll(sel),
      querySelector: sel => root.querySelector(sel),
      createElement: tag => makeEl(tag),
    };
  }

  async function runPopupScenario({ lang = 'en-US', initialStatus, reconnectHandler }) {
    const catalog = lang.startsWith('zh') ? zhMessages : enMessages;
    const doc = parsePopupHtml(popupHtml);
    let currentStatus = structuredClone(initialStatus);
    const popupChrome = {
      runtime: {
        id: 'iter4-w03-popup',
        getManifest: () => ({ ...manifest }),
        getURL: p => `chrome-extension://iter4-w03-popup/${p}`,
        onMessage: { addListener() {} },
        sendMessage: async msg => {
          if (msg.type === 'companion-status' || msg.type === 'status') return structuredClone(currentStatus);
          if (msg.type === 'reconnect-now') {
            const out = await reconnectHandler(currentStatus);
            if (out && typeof out.state === 'string') currentStatus = structuredClone(out);
            return out;
          }
          if (msg.type === 'library-pending') return { pending: false };
          return { pending: false, allowed: false };
        },
      },
      i18n: {
        getUILanguage: () => lang,
        getMessage: (key, args = []) => {
          const entry = catalog[key];
          if (!entry) return '';
          let out = entry.message;
          const arr = Array.isArray(args) ? args : [args];
          if (entry.placeholders) {
            for (const [pKey, pDef] of Object.entries(entry.placeholders)) {
              const idx = Number(String(pDef.content).replace('$', '')) - 1;
              out = out.replace(new RegExp(`\\$${pKey}\\$`, 'gi'), arr[idx] ?? '');
            }
          }
          return out;
        },
      },
      windows: { getCurrent: async () => ({ id: 1, type: 'normal', incognito: false }) },
      storage: { local: { get: async () => ({}), set: async () => {} } },
      permissions: { contains: async () => false, request: async () => true, remove: async () => true },
      contextMenus: { remove: async () => {} },
      sidePanel: { open: async () => {} },
    };
    const popCtx = vm.createContext({
      console,
      setTimeout,
      clearTimeout,
      document: doc,
      window: { close() {} },
      chrome: popupChrome,
      dshPopupUpdate: { oldManifest: () => false, install: () => {} },
      dshBrowserTools: { openLibrary: async () => true },
    });
    popCtx.globalThis = popCtx;
    vm.runInContext(popupJs, popCtx, { filename: 'extension/popup.js' });
    await sleep(15);
    return { doc, popCtx };
  }

  // 5b: Reconnect fails with native_host_missing -> preserves REAL hostDiag reason (NOT "Reconnect triggered")
  {
    const { doc } = await runPopupScenario({
      lang: 'en-US',
      initialStatus: { state: 'off', allowed: true, version: '0.2.0', tabs: [], userCanceledLock: false },
      reconnectHandler: async () => ({
        state: 'off',
        allowed: true,
        version: '0.2.0',
        tabs: [],
        userCanceledLock: false,
        error: 'Specified native messaging host not found.',
        hostDiag: { state: 'off', stage: 'connect', reason: 'native_host_missing' },
      }),
    });
    const btn = doc.getElementById('reconnect-now');
    assert.equal(btn.hidden, false);
    await btn.dispatch('click');
    const hint = doc.getElementById('hint');
    assert.match(hint.textContent, /native_host_missing/i);
    assert.doesNotMatch(hint.textContent, /Reconnect triggered/i, 'Must NOT clobber native_host_missing with generic triggered text');
    assert.equal(hint.getAttribute('data-diag-reason'), 'native_host_missing');
    assert.equal(btn.disabled, false);
    assert.equal(btn.getAttribute('aria-busy'), null);
  }

  // 5c: Reconnect returns state='waiting' with structured access_denied (EACCES/Win32=5) -> preserves REAL reason in zh-CN!
  {
    const { doc } = await runPopupScenario({
      lang: 'zh-CN',
      initialStatus: { state: 'off', allowed: true, version: '0.2.0', tabs: [], userCanceledLock: false },
      reconnectHandler: async () => ({
        state: 'waiting',
        allowed: true,
        version: '0.2.0',
        tabs: [],
        userCanceledLock: false,
        hostDiag: { state: 'waiting', stage: 'connect', reason: 'access_denied', errorCode: 'EACCES', win32Error: 5 },
      }),
    });
    await doc.getElementById('reconnect-now').dispatch('click');
    const hint = doc.getElementById('hint');
    assert.equal(hint.textContent, zhMessages.popup_diag_access_denied.message);
    assert.match(hint.textContent, /本地连接被拒绝.*同一普通用户账号/);
    assert.doesNotMatch(hint.textContent, /已触发立即重连/, 'Must NOT clobber access_denied with generic triggered text');
    assert.equal(hint.getAttribute('data-diag-reason'), 'access_denied');
  }

  // 5d: Reconnect returns wrong_manifest -> preserves wrong_manifest reason!
  {
    const { doc } = await runPopupScenario({
      lang: 'en-US',
      initialStatus: { state: 'off', allowed: true, version: '0.2.0', tabs: [], userCanceledLock: false },
      reconnectHandler: async () => ({
        state: 'off',
        allowed: true,
        version: '0.2.0',
        tabs: [],
        userCanceledLock: false,
        hostDiag: { state: 'off', stage: 'connect', reason: 'wrong_manifest' },
      }),
    });
    await doc.getElementById('reconnect-now').dispatch('click');
    const hint = doc.getElementById('hint');
    assert.match(hint.textContent, /wrong_manifest/i);
    assert.equal(hint.getAttribute('data-diag-reason'), 'wrong_manifest');
  }

  // 5e: Reconnect returns port_disconnected + EPIPE -> preserves port_disconnected/EPIPE reason!
  {
    const { doc } = await runPopupScenario({
      lang: 'en-US',
      initialStatus: { state: 'off', allowed: true, version: '0.2.0', tabs: [], userCanceledLock: false },
      reconnectHandler: async () => ({
        state: 'off',
        allowed: true,
        version: '0.2.0',
        tabs: [],
        userCanceledLock: false,
        hostDiag: { state: 'off', stage: 'runtime', reason: 'port_disconnected', errorCode: 'EPIPE' },
      }),
    });
    await doc.getElementById('reconnect-now').dispatch('click');
    const hint = doc.getElementById('hint');
    assert.match(hint.textContent, /port_disconnected\/EPIPE/i);
    assert.equal(hint.getAttribute('data-diag-reason'), 'port_disconnected');
  }

  // 5f: Reconnect returns { ok: false, error: 'host_forbidden' } OR throws -> preserves honest reason & resets busy state!
  {
    const { doc } = await runPopupScenario({
      lang: 'en-US',
      initialStatus: { state: 'off', allowed: true, version: '0.2.0', tabs: [], userCanceledLock: false },
      reconnectHandler: async () => ({ ok: false, error: 'host_forbidden' }),
    });
    await doc.getElementById('reconnect-now').dispatch('click');
    const hint = doc.getElementById('hint');
    assert.match(hint.textContent, /host_forbidden/i);
    assert.equal(hint.getAttribute('data-diag-reason'), 'host_forbidden');
  }

  // 5g: Benign waiting response (no error hostDiag) still shows "Reconnect triggered", then clears when connected
  {
    const { doc, popCtx } = await runPopupScenario({
      lang: 'en-US',
      initialStatus: { state: 'off', allowed: true, version: '0.2.0', tabs: [], userCanceledLock: false },
      reconnectHandler: async () => ({
        state: 'waiting',
        allowed: true,
        version: '0.2.0',
        tabs: [],
        userCanceledLock: false,
        hostDiag: { state: 'waiting', stage: 'connect', reason: 'waiting_for_dsh' },
      }),
    });
    await doc.getElementById('reconnect-now').dispatch('click');
    assert.match(doc.getElementById('hint').textContent, /Reconnect triggered/i);
    assert.equal(doc.getElementById('reconnect-now').hidden, false);

    popCtx.show({ state: 'connected', allowed: true, version: '0.2.0', tabs: [], userCanceledLock: false, hostDiag: { state: 'connected', stage: 'connected' } });
    assert.equal(doc.getElementById('hint').textContent, '');
    assert.equal(doc.getElementById('hint').getAttribute('data-diag-reason'), null);
    assert.equal(doc.getElementById('reconnect-now').hidden, true);
  }
}

console.log(JSON.stringify({
  passed: true,
  suite: 'v7-iter4-w03-extension',
  checks: [
    'manifest_exact_7_permissions_zero_eval',
    'r1_p2_5c_outline_page_meta_url_sanitization_and_strict_allowlist',
    'r1_p1_3_outline_page_meta_explicit_context_id_permitted_frame_enforcement',
    'r1_p2_6_camelcase_sensitive_query_and_hash_param_scrubbing',
    'r1_p2_1_oopif_frame_attached_whitelist_and_forwarding',
    'r1_p2_5a_cross_session_indicator_style_refresh_reattach_and_warm_call',
    'i4_r5_popup_honest_reconnect_diagnostics_and_aria',
  ],
}));
