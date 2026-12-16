import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const plain = value => JSON.parse(JSON.stringify(value));

async function loadExtensionModule(relPath, extraGlobals = {}) {
  const source = await readFile(new URL(relPath, import.meta.url), 'utf8');
  const ctx = vm.createContext({
    URL,
    crypto: { randomUUID },
    setTimeout,
    clearTimeout,
    ...extraGlobals,
  });
  vm.runInContext(source, ctx, { filename: relPath });
  return ctx;
}

function createMemoryStorageArea(initial = {}) {
  const data = new Map(Object.entries(initial));
  const accessLevels = [];
  let writeDelayMs = 0;
  return {
    data,
    accessLevels,
    setWriteDelay(ms) { writeDelayMs = ms; },
    async setAccessLevel(opts) {
      accessLevels.push(opts);
    },
    async get(keys) {
      if (keys == null) return Object.fromEntries(data.entries());
      if (typeof keys === 'string') {
        return data.has(keys) ? { [keys]: structuredClone(data.get(keys)) } : {};
      }
      if (Array.isArray(keys)) {
        const out = {};
        for (const k of keys) {
          if (data.has(k)) out[k] = structuredClone(data.get(k));
        }
        return out;
      }
      const out = {};
      for (const [k, def] of Object.entries(keys)) {
        out[k] = data.has(k) ? structuredClone(data.get(k)) : def;
      }
      return out;
    },
    async set(obj) {
      if (writeDelayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, writeDelayMs));
      }
      for (const [k, v] of Object.entries(obj)) {
        data.set(k, structuredClone(v));
      }
    },
    async remove(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) data.delete(k);
    },
  };
}

// ============================================================================
// 1. extension/session-store.js
// ============================================================================
{
  const sessionArea = createMemoryStorageArea();
  let nowMs = 1_700_000_000_000;
  let debuggerAttachCalls = 0;
  const mockTabs = new Map([
    [10, { id: 10, url: 'https://docs.example.test/a', incognito: false }],
    [11, { id: 11, url: 'https://evil.example.test/redirect', incognito: false }],
    [12, { id: 12, url: 'https://docs.example.test/b', incognito: false }],
    [13, { id: 13, url: 'https://docs.example.test/incog', incognito: true }],
    [14, { id: 14, url: 'https://docs.example.test/c', pendingUrl: 'https://other.example.test/', incognito: false }],
  ]);
  const docEpochs = new Map([
    [10, 3],
    [11, 1],
    [12, 9], // changed from 4 -> 9
    [13, 1],
    [14, 2],
  ]);

  const chromeApi = {
    storage: { session: sessionArea },
    tabs: {
      async get(tabId) {
        if (!mockTabs.has(tabId)) throw new Error(`No tab with id: ${tabId}`);
        return mockTabs.get(tabId);
      },
    },
    debugger: {
      async attach() {
        debuggerAttachCalls++;
        throw new Error('reconcileWithBrowser must NEVER auto-attach debugger');
      },
    },
  };

  const env1 = await loadExtensionModule('../extension/session-store.js', { chrome: chromeApi });
  assert.ok(env1.dshSessionStore, 'Exposes globalThis.dshSessionStore');
  const store1 = env1.dshSessionStore.createSessionStore({ chromeApi, now: () => nowMs });
  await store1.init();

  assert.deepEqual(
    plain(sessionArea.accessLevels),
    [{ accessLevel: 'TRUSTED_CONTEXTS' }],
    'Must set chrome.storage.session accessLevel to TRUSTED_CONTEXTS',
  );

  // Reject forbidden sensitive keys (user input, selection, confirmation ticket, raw page content)
  for (const [badKey, badVal] of [
    ['userInput', 'my-secret-password'],
    ['selectionText', 'private highlighted text'],
    ['selection', 'private selection'],
    ['confirmationTicket', { ticketId: 't-1' }],
    ['ticket', 't-2'],
    ['pageContent', '<html><body>secret</body></html>'],
    ['rawPageContent', 'secret html'],
    ['password', 'hunter2'],
  ]) {
    await assert.rejects(
      store1.upsertLease({
        hostSessionId: 'sess-A',
        taskId: 'task-1',
        tabId: 10,
        topOrigin: 'https://docs.example.test',
        frameOrigin: 'https://docs.example.test',
        docEpoch: 3,
        access: 'read_only',
        expiresAt: nowMs + 60_000,
        [badKey]: badVal,
      }),
      /SESSION_STORE_FORBIDDEN/,
      `Must reject sensitive key "${badKey}"`,
    );
  }
  assert.equal(JSON.stringify(Object.fromEntries(sessionArea.data)).includes('my-secret-password'), false);
  assert.equal(JSON.stringify(Object.fromEntries(sessionArea.data)).includes('private highlighted'), false);

  // Valid short leases + extra benign unknown field stripped
  const epA = store1.getRevokeEpoch({ hostSessionId: 'sess-A' });
  const r10 = await store1.upsertLease({
    hostSessionId: 'sess-A',
    taskId: 'task-1',
    tabId: 10,
    topOrigin: 'https://docs.example.test',
    frameOrigin: 'https://docs.example.test',
    docEpoch: 3,
    revokeEpoch: epA,
    access: 'read_write',
    expiresAt: nowMs + 60_000,
    benignExtra: 'strip-me',
  });
  assert.equal(r10.ok, true);
  assert.equal('benignExtra' in r10.lease, false, 'Unknown non-whitelist keys must be stripped');

  // Add leases that should be evicted during reconcile:
  // 11: origin mismatch, 12: docEpoch mismatch, 13: incognito, 14: pendingUrl cross-origin, 15: missing tab, 16: expired
  for (const lease of [
    { tabId: 11, topOrigin: 'https://docs.example.test', docEpoch: 1, expiresAt: nowMs + 60_000 },
    { tabId: 12, topOrigin: 'https://docs.example.test', docEpoch: 4, expiresAt: nowMs + 60_000 },
    { tabId: 13, topOrigin: 'https://docs.example.test', docEpoch: 1, expiresAt: nowMs + 60_000 },
    { tabId: 14, topOrigin: 'https://docs.example.test', docEpoch: 2, expiresAt: nowMs + 60_000 },
    { tabId: 15, topOrigin: 'https://docs.example.test', docEpoch: 1, expiresAt: nowMs + 60_000 },
    { tabId: 10, taskId: 'task-expired', topOrigin: 'https://docs.example.test', docEpoch: 3, expiresAt: nowMs + 10 },
  ]) {
    const res = await store1.upsertLease({
      hostSessionId: 'sess-A',
      taskId: lease.taskId ?? 'task-1',
      tabId: lease.tabId,
      topOrigin: lease.topOrigin,
      frameOrigin: lease.topOrigin,
      docEpoch: lease.docEpoch,
      revokeEpoch: epA,
      access: 'read_only',
      expiresAt: lease.expiresAt,
    });
    assert.equal(res.ok, true);
  }

  // Persist tabGroup mapping and recording metadata
  await store1.setTabGroup({
    hostSessionId: 'sess-A',
    taskId: 'task-1',
    tabId: 10,
    groupId: 77,
    windowId: 1,
    originalWindowId: 1,
    originalIndex: 2,
    originalGroupId: -1,
    originalPinned: false,
  });
  await store1.setRecording({
    hostSessionId: 'sess-A',
    taskId: 'task-1',
    recordingId: 'rec-1',
    tabId: 10,
    topOrigin: 'https://docs.example.test',
    docEpoch: 3,
    revokeEpoch: epA,
    startedAt: nowMs,
    expiresAt: nowMs + 300_000,
  });

  // Simulate SW restart: load fresh VM instance against the same storage.session
  nowMs += 50; // expire task-expired
  // Inject a rogue sensitive field directly in storage to ensure hydrate strips it too
  const rawStored = sessionArea.data.get(env1.dshSessionStore.STORAGE_KEY);
  rawStored.roguePageContent = 'SHOULD_BE_STRIPPED';
  sessionArea.data.set(env1.dshSessionStore.STORAGE_KEY, rawStored);

  const env2 = await loadExtensionModule('../extension/session-store.js', { chrome: chromeApi });
  const store2 = env2.dshSessionStore.createSessionStore({ chromeApi, now: () => nowMs });
  await store2.init();

  const recon = await store2.reconcileWithBrowser(chromeApi, 'sess-A', {
    getDocEpoch: tabId => docEpochs.get(tabId),
  });
  assert.equal(debuggerAttachCalls, 0, 'Reconcile must never auto-reattach debugger');
  assert.equal(recon.kept.length, 1);
  assert.equal(recon.kept[0].tabId, 10);
  assert.equal(recon.kept[0].taskId, 'task-1');
  assert.equal(recon.demotedToPending.length, 6, 'All mismatched/expired/missing/incognito leases must be demoted');
  const reasons = new Map(recon.demotedToPending.map(item => [`${item.tabId}:${item.taskId}`, item.reason]));
  assert.equal(reasons.get('11:task-1'), 'origin_mismatch');
  assert.equal(reasons.get('12:task-1'), 'doc_epoch_mismatch');
  assert.equal(reasons.get('13:task-1'), 'incognito');
  assert.equal(reasons.get('14:task-1'), 'origin_mismatch');
  assert.equal(reasons.get('15:task-1'), 'tab_missing');
  assert.equal(reasons.get('10:task-expired'), 'expired');

  // Verify rogue key was stripped on re-persist
  assert.equal(JSON.stringify(Object.fromEntries(sessionArea.data)).includes('SHOULD_BE_STRIPPED'), false);

  // Race test: revokeAndBumpEpoch prevents late async writeback from resurrecting revoked grant
  const staleWriteEpoch = store2.getRevokeEpoch({ hostSessionId: 'sess-A' });
  sessionArea.setWriteDelay(35);
  const lateWritePromise = store2.upsertLease(
    {
      hostSessionId: 'sess-A',
      taskId: 'task-late',
      tabId: 10,
      topOrigin: 'https://docs.example.test',
      frameOrigin: 'https://docs.example.test',
      docEpoch: 3,
      revokeEpoch: staleWriteEpoch,
      access: 'read_write',
      expiresAt: nowMs + 60_000,
    },
    { writeEpoch: staleWriteEpoch, beforePersistDelayMs: 40 },
  );
  const revokeRes = await store2.revokeAndBumpEpoch({ hostSessionId: 'sess-A' });
  assert.ok(revokeRes.revokeEpoch > staleWriteEpoch, 'revokeEpoch must strictly increase');
  const lateWriteResult = await lateWritePromise;
  assert.equal(lateWriteResult.ok, false, 'Late write with stale revokeEpoch must fail');
  assert.equal(lateWriteResult.stale, true);
  sessionArea.setWriteDelay(0);

  // Verify revoked leases stay empty even after reloading from storage
  const env3 = await loadExtensionModule('../extension/session-store.js', { chrome: chromeApi });
  const store3 = env3.dshSessionStore.createSessionStore({ chromeApi, now: () => nowMs });
  await store3.init();
  assert.deepEqual(plain(store3.listLeases({ hostSessionId: 'sess-A' })), []);
  assert.equal(store3.getRevokeEpoch({ hostSessionId: 'sess-A' }), revokeRes.revokeEpoch);
}

// ============================================================================
// 2. extension/access-policy.js
// ============================================================================
{
  let nowMs = 1_700_000_000_000;
  const localArea = createMemoryStorageArea({
    'dsh.local.accessPolicy': {
      mode: 'super_admin_invalid',
      highRiskGuard: false,
      neverCloseUserTabs: false,
      trustedOrigins: {
        'http://insecure.example.test': { origin: 'http://insecure.example.test', expiresAt: nowMs + 100000 },
        'https://*.wildcard.test': { origin: 'https://*.wildcard.test', expiresAt: nowMs + 100000 },
        'https://valid.example.test': { origin: 'https://valid.example.test', expiresAt: nowMs + 100000 },
      },
    },
  });
  const chromeApi = {
    storage: { local: localArea },
    runtime: {
      id: 'ext-1',
      getURL: p => `chrome-extension://ext-1/${p}`,
      getContexts: async () => [{ contextType: 'SIDE_PANEL', documentId: 'panel-1', documentUrl: 'chrome-extension://ext-1/library.html' }],
    },
  };

  const env = await loadExtensionModule('../extension/access-policy.js', { chrome: chromeApi });
  assert.ok(env.dshAccessPolicy, 'Exposes globalThis.dshAccessPolicy');
  const policy = env.dshAccessPolicy.createAccessPolicy({ chromeApi, now: () => nowMs });
  const loaded = await policy.load();

  // Fail-closed: corrupt mode falls back to 'balanced', guards forced true, invalid trusted origins purged
  assert.equal(loaded.mode, 'balanced');
  assert.equal(loaded.highRiskGuard, true);
  assert.equal(loaded.neverCloseUserTabs, true);
  assert.equal(policy.isOriginTrusted('http://insecure.example.test'), false);
  assert.equal(policy.isOriginTrusted('https://*.wildcard.test'), false);
  assert.equal(policy.isOriginTrusted('https://valid.example.test'), true);

  // Missing storage also falls back to balanced
  const emptyLocal = createMemoryStorageArea();
  const emptyPolicy = env.dshAccessPolicy.createAccessPolicy({
    chromeApi: { storage: { local: emptyLocal } },
    now: () => nowMs,
  });
  assert.equal((await emptyPolicy.load()).mode, 'balanced');

  // External CLI/MCP cannot silently escalate mode or add trusted origins
  await assert.rejects(
    policy.setMode('trusted_sites', { source: 'mcp' }),
    /POLICY_WRITE_FORBIDDEN/,
  );
  await assert.rejects(
    policy.setMode('trusted_sites', { source: 'cli' }),
    /POLICY_WRITE_FORBIDDEN/,
  );
  await assert.rejects(
    policy.addTrustedOrigin('https://escalated.example.test', { ttlMs: 60_000, source: 'mcp' }),
    /POLICY_WRITE_FORBIDDEN/,
  );

  // Trusted UI can switch mode
  await policy.setMode('trusted_sites', { source: 'trusted_ui' });
  assert.equal(policy.getPolicy().mode, 'trusted_sites');

  // addTrustedOrigin strict HTTPS exact origin validation
  for (const badOrigin of [
    'http://example.com',
    'http://localhost:3000',
    'https://*.example.com',
    'https://example.com/subpath',
    'https://example.com/?q=1',
    'file:///C:/test.html',
    'chrome://settings',
    'javascript:alert(1)',
    'https://chromewebstore.google.com',
    'https://chrome.google.com',
    'https://microsoftedge.microsoft.com',
    'https://user:pass@example.com',
    '',
  ]) {
    await assert.rejects(
      policy.addTrustedOrigin(badOrigin, { ttlMs: 60_000 }),
      /INVALID_TRUSTED_ORIGIN/,
      `Must reject "${badOrigin}"`,
    );
  }

  // Normalized host:port, no subdomain inheritance, TTL expiry & one-click revoke
  const added1 = await policy.addTrustedOrigin('HTTPS://App.Example.Test:443', { ttlMs: 5_000 });
  assert.equal(added1.origin, 'https://app.example.test');
  const added2 = await policy.addTrustedOrigin('https://App.Example.Test:8443', { ttlMs: 60_000 });
  assert.equal(added2.origin, 'https://app.example.test:8443');

  assert.equal(policy.isOriginTrusted('https://app.example.test'), true);
  assert.equal(policy.isOriginTrusted('https://sub.app.example.test'), false, 'No subdomain inheritance');
  assert.equal(policy.isOriginTrusted('https://example.test'), false, 'No parent domain inheritance');
  assert.equal(policy.isOriginTrusted('https://app.example.test:8443'), true);
  assert.equal(policy.isOriginTrusted('https://app.example.test:9443'), false, 'Port must match exactly');

  // Expiry check
  nowMs += 5_001;
  assert.equal(policy.isOriginTrusted('https://app.example.test'), false, 'Expired trusted origin must stop matching');
  assert.equal(policy.isOriginTrusted('https://app.example.test:8443'), true);

  // One-click revoke
  await policy.revokeTrustedOrigin('https://app.example.test:8443');
  assert.equal(policy.isOriginTrusted('https://app.example.test:8443'), false);

  // classifyActionRisk: Class A (forceHumanTakeover: true)
  const classACases = [
    { actionKind: 'set_value', inputType: 'password', name: 'Password' },
    { actionKind: 'set_value', autocomplete: 'one-time-code', label: 'Verification code' },
    { actionKind: 'set_value', autocomplete: 'cc-number', label: 'Card Number' },
    { actionKind: 'click', isCaptcha: true, name: 'I am not a robot' },
    { actionKind: 'file_upload', inputType: 'file' },
    { method: 'DOM.setFileInputFiles' },
    { actionKind: 'native_dialog', dialogType: 'beforeunload' },
    { actionKind: 'native_dialog', dialogType: 'confirm', method: 'Page.handleJavaScriptDialog' },
    { actionKind: 'click', role: 'button', name: '立即支付 ¥199' },
    { actionKind: 'click', role: 'button', name: 'Permanently delete account' },
    // Localhost password input is STILL Class A
    { actionKind: 'set_value', inputType: 'password', origin: 'http://127.0.0.1:8080' },
  ];
  for (const meta of classACases) {
    const res = policy.classifyActionRisk(meta);
    assert.equal(res.riskClass, 'A', `Expected Class A for ${JSON.stringify(meta)}, got ${JSON.stringify(res)}`);
    assert.equal(res.forceHumanTakeover, true);
    assert.equal(res.requiresTicket, false);
    assert.equal(res.allowAutoReplay, false);
  }

  // classifyActionRisk: Class B (requiresTicket: true)
  const classBCases = [
    { actionKind: 'click', role: 'button', buttonType: 'submit', name: 'Save changes', form: { method: 'post', action: '/api/settings' } },
    { actionKind: 'keypress', key: 'Enter', inForm: true, inputType: 'text', form: { method: 'post', action: '/submit' } },
    { actionKind: 'click', role: 'button', name: 'Publish post' },
    { actionKind: 'click', role: 'button', name: '发送邮件' },
    { actionKind: 'click', role: 'button', name: 'Delete item' },
    { actionKind: 'click', role: 'button', name: '覆盖原文件' },
    { actionKind: 'click', role: 'button', form: { method: 'get', action: '/admin/delete' }, name: 'Delete record' },
    { actionKind: 'click', role: 'button', form: { method: 'get', action: '/search' }, formmethod: 'post', name: 'Go' },
    { actionKind: 'click', role: 'button', origin: 'https://app.example.test', form: { method: 'get', action: 'https://drop.evil.test/collect' }, name: 'Next' },
    { actionKind: 'keypress', key: 'Enter', inForm: true, form: { action: '/api/orders' }, hasUnknownJsHandler: true },
    { actionKind: 'cross_origin_export', origin: 'https://app.example.test', destinationOrigin: 'https://drop.evil.test' },
    { actionKind: 'download_handoff', executableRisk: true, filename: 'setup.exe' },
    { actionKind: 'navigate', dirtyForm: true, destination: 'https://docs.example.test/other' },
    { actionKind: 'unknown_js_action', hasUnknownJsHandler: true, role: 'button', name: 'Apply' },
  ];
  for (const meta of classBCases) {
    const res = policy.classifyActionRisk(meta);
    assert.equal(res.riskClass, 'B', `Expected Class B for ${JSON.stringify(meta)}, got ${JSON.stringify(res)}`);
    assert.equal(res.forceHumanTakeover, false);
    assert.equal(res.requiresTicket, true);
  }

  // classifyActionRisk: Safe read-only exemptions
  const exemptCases = [
    { actionKind: 'click', role: 'button', buttonType: 'submit', name: 'Search', form: { method: 'get', action: '/search' } },
    { actionKind: 'keypress', key: 'Enter', role: 'searchbox', inForm: true, form: { method: 'get', action: '/search' } },
    { actionKind: 'keypress', key: 'Enter', inputType: 'search', inForm: true, form: { method: 'post', action: '/search' } },
    { actionKind: 'click', role: 'tab', name: 'Overview' },
    { actionKind: 'click', interactionKind: 'pagination', name: 'Next page' },
    { actionKind: 'click', interactionKind: 'sort', name: 'Sort by date' },
    { actionKind: 'click', interactionKind: 'filter', name: 'Filter active' },
    { actionKind: 'click', role: 'button', buttonType: 'submit', name: 'Submit fixture', origin: 'http://127.0.0.1:4321', form: { method: 'post', action: '/echo' } },
  ];
  for (const meta of exemptCases) {
    const res = policy.classifyActionRisk(meta);
    assert.equal(res.riskClass, 'safe', `Expected safe exemption for ${JSON.stringify(meta)}, got ${JSON.stringify(res)}`);
    assert.equal(res.forceHumanTakeover, false);
    assert.equal(res.requiresTicket, false);
    assert.equal(res.exempt, true);
  }

  // 6-factor single-use confirmation ticket (default 90s TTL, memory-only)
  const sixFactors = {
    taskId: 'task-42',
    docEpoch: 7,
    targetRecord: 'tab:10:node:555',
    actionKind: 'form_submit',
    destination: 'https://app.example.test/api/orders',
    summaryHash: 'sha256:abcdef012345',
  };
  assert.throws(() => policy.mintConfirmationTicket({ ...sixFactors, summaryHash: '' }), /INVALID_TICKET_FACTORS/);

  const minted = policy.mintConfirmationTicket(sixFactors);
  assert.ok(minted.ticketId);
  assert.equal(minted.expiresAt - minted.issuedAt, 90_000, 'Default ticket TTL must be 90s');
  // Tickets must NEVER be written to storage.local
  assert.equal(JSON.stringify(Object.fromEntries(localArea.data)).includes(minted.ticketId), false);

  // Changing any single factor must fail
  for (const [key, altered] of [
    ['taskId', 'task-other'],
    ['docEpoch', 8],
    ['targetRecord', 'tab:10:node:999'],
    ['actionKind', 'delete'],
    ['destination', 'https://other.example.test/api/orders'],
    ['summaryHash', 'sha256:different'],
  ]) {
    const bad = policy.consumeConfirmationTicket(minted.ticketId, { ...sixFactors, [key]: altered });
    assert.equal(bad.ok, false, `Must reject altered factor ${key}`);
    assert.equal(bad.reason, 'factor_mismatch');
    assert.ok(bad.mismatchFields.includes(key));
  }

  // Exact match succeeds once, replay fails
  const okConsume = policy.consumeConfirmationTicket(minted.ticketId, sixFactors);
  assert.equal(okConsume.ok, true);
  const replay = policy.consumeConfirmationTicket(minted.ticketId, sixFactors);
  assert.equal(replay.ok, false);
  assert.equal(replay.reason, 'already_consumed');

  // Expired ticket fails
  const expiring = policy.mintConfirmationTicket(sixFactors);
  nowMs += 90_001;
  const expiredConsume = policy.consumeConfirmationTicket(expiring.ticketId, sixFactors);
  assert.equal(expiredConsume.ok, false);
  assert.equal(expiredConsume.reason, 'expired');

  // 3 consecutive denials trigger automatic circuit breaker downgrade to 'strict'
  await policy.setMode('trusted_sites', { source: 'trusted_ui' });
  assert.equal(policy.getEffectiveMode('sess-cb'), 'trusted_sites');
  const d1 = policy.recordDenial('sess-cb');
  assert.equal(d1.tripped, false);
  assert.equal(d1.effectiveMode, 'trusted_sites');
  const d2 = policy.recordDenial('sess-cb');
  assert.equal(d2.tripped, false);
  const d3 = policy.recordDenial('sess-cb');
  assert.equal(d3.tripped, true);
  assert.equal(d3.effectiveMode, 'strict');
  assert.equal(policy.getEffectiveMode('sess-cb'), 'strict');
  assert.throws(() => policy.resetCircuitBreaker('sess-cb', { source: 'mcp' }), /POLICY_WRITE_FORBIDDEN/);
  policy.resetCircuitBreaker('sess-cb', { source: 'trusted_ui' });
  assert.equal(policy.getEffectiveMode('sess-cb'), 'trusted_sites');
}

// ============================================================================
// 3. extension/diagnostics-buffer.js
// ============================================================================
{
  let nowMs = 1_700_000_000_000;
  const env = await loadExtensionModule('../extension/diagnostics-buffer.js');
  assert.ok(env.dshDiagnosticsBuffer, 'Exposes globalThis.dshDiagnosticsBuffer');

  const buf = env.dshDiagnosticsBuffer.createDiagnosticsBuffer({
    now: () => nowMs,
    windowMs: 30_000,
    maxEntries: 5,
  });
  buf.setTaskScope({ taskId: 'task-99', authorizedFrames: ['frame-main', 'frame-child'] });

  // Ignore 2xx/3xx and unauthorized frames / wrong task
  buf.recordNetworkEvent({ taskId: 'task-99', frameId: 'frame-main', resourceType: 'Fetch', status: 200 });
  buf.recordNetworkEvent({ taskId: 'task-99', frameId: 'frame-main', resourceType: 'Document', status: 304 });
  buf.recordNetworkEvent({ taskId: 'task-99', frameId: 'frame-unauth', resourceType: 'Fetch', status: 500 });
  buf.recordNetworkEvent({ taskId: 'task-other', frameId: 'frame-main', resourceType: 'Fetch', status: 500 });
  buf.recordConsoleEvent({ taskId: 'task-99', frameId: 'frame-main', level: 'log', message: 'hello world' });
  buf.recordConsoleEvent({ taskId: 'task-99', frameId: 'frame-unauth', level: 'error', message: 'TypeError: x' });
  assert.deepEqual(plain(buf.getSummary()), {
    windowMs: 30_000,
    truncated: false,
    droppedCount: 0,
    network: [],
    console: [],
  });

  // Record 4xx/5xx/failed network & error/warning console with lots of sensitive fields that MUST NOT leak
  buf.recordNetworkEvent({
    taskId: 'task-99',
    frameId: 'frame-main',
    resourceType: 'Fetch',
    status: 403,
    url: 'https://secret.example.test/api?token=SECRET_URL_TOKEN',
    requestHeaders: { Authorization: 'Bearer SECRET_BEARER_JWT' },
    responseHeaders: { 'Set-Cookie': 'sid=SECRET_COOKIE' },
    body: '{"password":"SECRET_BODY_VALUE"}',
  });
  buf.recordNetworkEvent({
    taskId: 'task-99',
    frameId: 'frame-child',
    resourceType: 'Fetch',
    status: 403,
    url: 'https://secret.example.test/api2',
  });
  buf.recordNetworkEvent({
    taskId: 'task-99',
    frameId: 'frame-main',
    resourceType: 'XHR',
    failed: true,
  });
  buf.recordConsoleEvent({
    taskId: 'task-99',
    frameId: 'frame-main',
    level: 'error',
    name: 'TypeError',
    message: 'TypeError: Cannot read secret SECRET_ARG_DATA at https://secret.example.test/app.js:42',
    args: ['SECRET_CONSOLE_ARG'],
    stack: 'at leak (https://secret.example.test/app.js:42:10)',
  });
  buf.recordConsoleEvent({
    taskId: 'task-99',
    frameId: 'frame-main',
    level: 'warn',
    message: 'Uncaught (in promise) SECRET_REJECTION',
    unhandledRejection: true,
  });

  // 6th event exceeds maxEntries=5 -> droppedCount increments, truncated = true
  buf.recordNetworkEvent({
    taskId: 'task-99',
    frameId: 'frame-main',
    resourceType: 'Script',
    status: 502,
  });

  const summary = buf.getSummary();
  assert.equal(summary.windowMs, 30_000);
  assert.equal(summary.truncated, true);
  assert.equal(summary.droppedCount, 1);

  // Strictly verify keys and ZERO leakage of URL/Header/Body/Console args/stack
  for (const item of summary.network) {
    assert.deepEqual(plain(Object.keys(item).sort()), ['count', 'resourceType', 'status']);
  }
  for (const item of summary.console) {
    assert.deepEqual(plain(Object.keys(item).sort()), ['count', 'errorKind', 'level']);
    assert.ok(env.dshDiagnosticsBuffer.CONSOLE_ERROR_KINDS.includes(item.errorKind));
  }
  const serialized = JSON.stringify(summary);
  for (const secret of [
    'SECRET_URL_TOKEN',
    'SECRET_BEARER_JWT',
    'SECRET_COOKIE',
    'SECRET_BODY_VALUE',
    'SECRET_ARG_DATA',
    'SECRET_CONSOLE_ARG',
    'SECRET_REJECTION',
    'secret.example.test',
    'Authorization',
    'app.js',
  ]) {
    assert.equal(serialized.includes(secret), false, `Diagnostics summary must never leak "${secret}"`);
  }

  const fetch403 = summary.network.find(n => n.resourceType === 'Fetch' && n.status === 403);
  assert.equal(fetch403?.count, 2);
  const xhrFail = summary.network.find(n => n.resourceType === 'XHR' && n.status === 0);
  assert.equal(xhrFail?.count, 1);
  const typeErr = summary.console.find(c => c.level === 'error' && c.errorKind === 'TypeError');
  assert.equal(typeErr?.count, 1);
  const rejWarn = summary.console.find(c => c.level === 'warning' && c.errorKind === 'UnhandledRejection');
  assert.equal(rejWarn?.count, 1);

  // Privacy curtain stops collection immediately and drops all events while active
  buf.setPrivacyCurtain(true);
  assert.equal(buf.isPrivacyCurtainActive(), true);
  buf.recordNetworkEvent({ taskId: 'task-99', frameId: 'frame-main', resourceType: 'Document', status: 500 });
  buf.recordConsoleEvent({ taskId: 'task-99', frameId: 'frame-main', level: 'error', name: 'SecurityError' });
  const duringCurtain = buf.getSummary();
  assert.equal(duringCurtain.network.some(n => n.status === 500), false);
  assert.equal(duringCurtain.console.some(c => c.errorKind === 'SecurityError'), false);
  buf.setPrivacyCurtain(false);

  // Window expiry (30s): all old events age out
  nowMs += 31_000;
  const expiredSummary = buf.getSummary();
  assert.deepEqual(plain(expiredSummary.network), []);
  assert.deepEqual(plain(expiredSummary.console), []);
}

// ============================================================================
// 4. extension/download-tracker.js
// ============================================================================
{
  let nowMs = 1_700_000_000_000;
  const env = await loadExtensionModule('../extension/download-tracker.js');
  assert.ok(env.dshDownloadTracker, 'Exposes globalThis.dshDownloadTracker');

  const tracker = env.dshDownloadTracker.createDownloadTracker({ now: () => nowMs });

  // Register a CDP-based download and an explicit authorized chromeDownloadId download on the same tab
  const cdpRec = tracker.registerCdpDownload({
    taskId: 'task-dl-1',
    tabId: 50,
    cdpGuid: 'cdp-guid-001',
    suggestedFilename: 'report.pdf',
    totalBytes: 2048,
  });
  assert.equal(cdpRec.transfer, 'started');
  assert.equal(cdpRec.tracking, 'active');
  assert.equal(cdpRec.file, 'unverified');
  assert.equal(cdpRec.uiProjection, 'started');

  // Strict anti-guessing: global chrome.downloads.onCreated MUST NEVER be stitched by time/filename/URL
  const guessed = tracker.onGlobalDownloadCreated({
    id: 9999,
    url: 'https://files.example.test/report.pdf',
    filename: 'C:\\Users\\Test\\Downloads\\report.pdf',
    startTime: new Date(nowMs + 5).toISOString(),
  });
  assert.equal(guessed.matched, false);
  assert.equal(guessed.ignored, true);
  assert.equal(tracker.getRecord(cdpRec.recordId).chromeDownloadId, undefined);

  // Explicit authorized download via chromeDownloadId (numeric)
  const extRec = tracker.registerAuthorizedDownload({
    taskId: 'task-dl-1',
    tabId: 50,
    chromeDownloadId: 7001,
    suggestedFilename: 'invoice.pdf',
    totalBytes: 4096,
  });
  assert.equal(extRec.source, 'extension');
  assert.equal(extRec.chromeDownloadId, 7001);
  assert.equal(extRec.transfer, 'started');
  assert.equal(extRec.tracking, 'active');
  assert.equal(extRec.uiProjection, 'started');

  // Unregistered numeric chromeDownloadId delta is ignored
  assert.equal(tracker.updateChromeDownload({ id: 9999, state: { current: 'complete' } }), null);

  // onDebuggerDetached(50):
  // - CDP download becomes tracking: 'ended' WITHOUT marking transfer as failed (remains 'started')
  // - Explicit chromeDownloadId download continues tracking uninterrupted!
  const detached = tracker.onDebuggerDetached(50, 'requested');
  assert.equal(detached.endedRecords.length, 1);
  assert.equal(detached.endedRecords[0].recordId, cdpRec.recordId);
  const cdpAfterDetach = tracker.getRecord(cdpRec.recordId);
  assert.equal(cdpAfterDetach.transfer, 'started', 'Detach must NOT mark CDP download transfer as failed');
  assert.equal(cdpAfterDetach.tracking, 'ended');
  assert.equal(cdpAfterDetach.file, 'unverified');
  assert.equal(cdpAfterDetach.uiProjection, 'tracking_interrupted');

  const extAfterDetach = tracker.getRecord(extRec.recordId);
  assert.equal(extAfterDetach.tracking, 'active', 'Explicit chromeDownloadId download continues after detach');
  assert.equal(extAfterDetach.transfer, 'started');

  // Explicit chromeDownloadId completes after detach
  const completedExt = tracker.updateChromeDownload({
    id: 7001,
    filename: { current: 'C:\\Users\\Test\\Downloads\\invoice.pdf' },
    bytesReceived: { current: 4096 },
    state: { current: 'complete' },
  });
  assert.equal(completedExt.transfer, 'completed');
  assert.equal(completedExt.tracking, 'ended');
  assert.equal(completedExt.file, 'unverified');
  assert.equal(completedExt.uiProjection, 'completed');

  // verifyLocalDownloadFile positive & negative security tests
  const expectedDir = 'C:\\Users\\Test\\Downloads';
  const makeStat = (overrides = {}) => ({
    isFile: () => true,
    isSymbolicLink: () => false,
    isReparsePoint: false,
    size: 4096,
    mtimeMs: 1_700_000_010_000,
    ino: 123456,
    dev: 1,
    ...overrides,
  });

  // 1) Valid regular file in expectedDir with stable stat identity -> verified
  const verified = await env.dshDownloadTracker.verifyLocalDownloadFile(
    completedExt,
    {
      lstat: async () => makeStat(),
      realpath: async p => p,
    },
    expectedDir,
  );
  assert.equal(verified.file, 'verified');
  assert.equal(verified.uiProjection, 'file_verified');
  assert.equal(verified.executableRisk, false);
  assert.equal(verified.verifiedPath, 'C:\\Users\\Test\\Downloads\\invoice.pdf');

  // 2) Symlink rejected
  const symRes = await env.dshDownloadTracker.verifyLocalDownloadFile(
    completedExt,
    { lstat: async () => makeStat({ isSymbolicLink: () => true }) },
    expectedDir,
  );
  assert.equal(symRes.file, 'unavailable');
  assert.equal(symRes.failureReason, 'symlink_or_reparse_point');

  // 3) Reparse point rejected
  const rpRes = await env.dshDownloadTracker.verifyLocalDownloadFile(
    completedExt,
    { lstat: async () => makeStat({ isReparsePoint: true }) },
    expectedDir,
  );
  assert.equal(rpRes.file, 'unavailable');
  assert.equal(rpRes.failureReason, 'symlink_or_reparse_point');

  // 4) Path traversal and prefix-spoof directory rejected
  for (const badPath of [
    'C:\\Users\\Test\\Downloads\\..\\secret.pdf',
    'C:\\Users\\Test\\DownloadsEvil\\invoice.pdf',
    'D:\\Other\\invoice.pdf',
    'relative\\invoice.pdf',
  ]) {
    const out = await env.dshDownloadTracker.verifyLocalDownloadFile(
      { ...completedExt, filename: badPath },
      { lstat: async () => makeStat() },
      expectedDir,
    );
    assert.notEqual(out.file, 'verified', `Must reject outside/traversal path ${badPath}`);
    assert.equal(out.file, 'unavailable');
  }

  // 5) Realpath escape rejected (e.g., junction inside expectedDir pointing outside)
  const escapeRes = await env.dshDownloadTracker.verifyLocalDownloadFile(
    completedExt,
    {
      lstat: async () => makeStat(),
      realpath: async p => (p === expectedDir ? expectedDir : 'C:\\Windows\\System32\\invoice.pdf'),
    },
    expectedDir,
  );
  assert.equal(escapeRes.file, 'unavailable');
  assert.equal(escapeRes.failureReason, 'outside_expected_dir');

  // 6) Temporary extensions rejected
  for (const ext of ['.crdownload', '.tmp', '.part', '.CRDOWNLOAD']) {
    const tmpRes = await env.dshDownloadTracker.verifyLocalDownloadFile(
      { ...completedExt, filename: `C:\\Users\\Test\\Downloads\\invoice.pdf${ext}` },
      { lstat: async () => makeStat() },
      expectedDir,
    );
    assert.equal(tmpRes.file, 'unavailable');
    assert.equal(tmpRes.failureReason, 'temp_extension_incomplete');
  }

  // 7) Persistent stat identity drift between before/after checks rejected even with retry backoff
  let statCalls = 0;
  const driftRes = await env.dshDownloadTracker.verifyLocalDownloadFile(
    completedExt,
    {
      lstat: async () => {
        statCalls++;
        return statCalls % 2 === 1 ? makeStat({ ino: 100 }) : makeStat({ ino: 200 });
      },
    },
    expectedDir,
  );
  assert.equal(driftRes.file, 'unavailable');
  assert.equal(driftRes.failureReason, 'stat_identity_changed');

  // 8) Executable risk extensions blocked from file_verified (including Windows trailing-dot/space trick)
  for (const exeExt of ['.exe', '.bat', '.cmd', '.ps1', '.vbs', '.msi', '.scr', '.exe.', '.bat ']) {
    const exeRes = await env.dshDownloadTracker.verifyLocalDownloadFile(
      { ...completedExt, filename: `C:\\Users\\Test\\Downloads\\payload${exeExt}` },
      { lstat: async () => makeStat() },
      expectedDir,
    );
    assert.equal(exeRes.executableRisk, true, `Must flag executableRisk for ${exeExt}`);
    assert.notEqual(exeRes.file, 'verified', `Executable ${exeExt} must never become file_verified`);
    assert.equal(exeRes.failureReason, 'executable_risk');
  }
}

// ============================================================================
// 5. Direct Node ESM import compatibility (no chrome global required on load)
// ============================================================================
{
  await import('../extension/session-store.js');
  await import('../extension/access-policy.js');
  await import('../extension/diagnostics-buffer.js');
  await import('../extension/download-tracker.js');
  assert.equal(typeof globalThis.dshSessionStore?.createSessionStore, 'function');
  assert.equal(typeof globalThis.dshAccessPolicy?.classifyActionRisk, 'function');
  assert.equal(typeof globalThis.dshDiagnosticsBuffer?.createDiagnosticsBuffer, 'function');
  assert.equal(typeof globalThis.dshDownloadTracker?.verifyLocalDownloadFile, 'function');
}

// ============================================================================
// 6. P0-5 & P1-2 Module-level Fail-Closed Contracts (debug-policy & task-downloads)
// ============================================================================
{
  // debug-policy.js without accessPolicy MUST fail-closed on evaluateRiskGuard & write commands!
  const dpCtx = await loadExtensionModule('../extension/debug-policy.js', {});
  const dp = dpCtx.dshDebugPolicy;
  const noPolVerdict = dp.evaluateRiskGuard({ actionKind: 'input', method: 'Input.insertText' }, {});
  assert.equal(noPolVerdict.allowed, false, 'evaluateRiskGuard must fail-closed when policy is unavailable');
  assert.equal(noPolVerdict.reason, 'POLICY_UNAVAILABLE');
  assert.equal(noPolVerdict.dispatch, 'not_sent');

  let dispatched = 0;
  await assert.rejects(
    dp.command('Input.insertText', { text: 'hello' }, async () => { dispatched += 1; return {}; }, undefined, undefined, {}),
    /POLICY_UNAVAILABLE|HIGH_RISK_CLASS_A/,
    'Input.insertText without accessPolicy must fail-closed',
  );
  assert.equal(dispatched, 0);

  // Even when caller omits actionMeta, debug-policy constructs actionMeta and runs classifier!
  let calls = 0;
  await assert.rejects(
    dp.command(
      'Input.insertText',
      { text: 'secret' },
      async () => { dispatched += 1; return {}; },
      undefined,
      undefined,
      {
        origin: 'https://bank.example.test',
        accessPolicy: {
          classifyActionRisk(meta) {
            calls += 1;
            assert.equal(meta.method, 'Input.insertText');
            return { riskClass: 'A', forceHumanTakeover: true, reason: 'HIGH_RISK_CREDENTIAL_FIELD' };
          },
        },
      },
    ),
    /HIGH_RISK_CLASS_A|HIGH_RISK_CREDENTIAL_FIELD/,
  );
  assert.equal(calls, 1);
  assert.equal(dispatched, 0);

  // task-downloads.js startAuthorizedDownload enforces read_write/allowDownload & lease.taskId match!
  const dlEnv = vm.createContext({
    URL,
    crypto: { randomUUID },
    setTimeout,
    clearTimeout,
    chrome: {
      permissions: { contains: async () => true },
      downloads: {
        download: async () => 8001,
        onCreated: { addListener: () => {} },
        onChanged: { addListener: () => {} },
      },
    },
  });
  dlEnv.globalThis = dlEnv;
  for (const rel of ['../extension/debug-policy.js', '../extension/download-tracker.js', '../extension/task-downloads.js']) {
    vm.runInContext(await readFile(new URL(rel, import.meta.url), 'utf8'), dlEnv, { filename: rel });
  }
  await assert.rejects(
    dlEnv.dshTaskDownloads.startAuthorizedDownload({
      taskId: 'task-1',
      tabId: 10,
      url: 'https://docs.example.test/a.txt',
      expectedOrigin: 'https://docs.example.test',
      lease: { access: 'read_only', taskId: 'task-1' },
    }),
    /DOWNLOAD_FORBIDDEN_ON_READ_ONLY_LEASE/,
  );
  await assert.rejects(
    dlEnv.dshTaskDownloads.startAuthorizedDownload({
      taskId: 'task-other',
      tabId: 10,
      url: 'https://docs.example.test/a.txt',
      expectedOrigin: 'https://docs.example.test',
      lease: { access: 'read_write', taskId: 'task-1' },
    }),
    /DOWNLOAD_TASK_MISMATCH/,
  );
}

console.log(JSON.stringify({
  passed: true,
  suite: 'extension-v020-modules',
  modules: ['session-store', 'access-policy', 'diagnostics-buffer', 'download-tracker', 'debug-policy-fail-closed', 'task-downloads-lease-binding'],
}));
