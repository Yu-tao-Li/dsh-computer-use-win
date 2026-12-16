// Wave 6A Security & Reliability regression suite for mcp/handoff-store.mjs:
// - G4-1: Native overlay handoff-inbox.jsonl consumption (partial-line resilience,
//         corrupt-line tolerance, idempotency & cross-restart replay protection,
//         symlink & oversized-file rejection, live watcher consumption, STOP priority)
// - RED-09: applyStop session/handoff authorization (blocks cross-session & bare
//           unauthenticated HTTP stop while preserving same-session & local desktop
//           emergency stop); zero plaintext approvalToken on disk / GET / SSE / HTTP
//           with memory-only single-use consumption; production HTTP boundary guard
//           rejecting forged source:"chat_card" takeovers when resolveSessionId is unset;
//           fail-closed resolveSessionId returning null; completeVerification null-session guard
// - RED-20: Superseding requestHandoff settles orphaned waiters instead of hanging forever
// - W6R-02: Adaptive idle backoff (200ms active -> 800ms idle) + mtime-gated readdir skip
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  HANDOFF_ROUTE,
  HANDOFF_STREAM_ROUTE,
  createHandoffHttpHandler,
  createHandoffStore,
  readPrivacyCurtain,
  writeHandoffInboxAction,
} from '../mcp/handoff-store.mjs';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(predicate, label, timeoutMs = 3000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${label}`);
    await pause(intervalMs);
  }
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

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-w6-handoff-security-'));
const results = {};

try {
  // =========================================================================
  // 1. G4-1: Native overlay handoff-inbox.jsonl consumption, partial-line
  //          resilience, idempotency, restart replay protection, symlink & size caps
  // =========================================================================
  {
    const dir = path.join(root, 'g4-1-jsonl');
    await mkdir(dir, { recursive: true });
    const jsonlPath = path.join(dir, 'handoff-inbox.jsonl');
    const store = createHandoffStore({ controlDir: dir, watchInbox: false });

    try {
      // 1a. Pure handoff-inbox.jsonl (zero files in handoff-inbox/*.json) triggers pause & privacy curtain.
      const pauseLine = JSON.stringify({ op: 'pause', source: 'native_overlay', createdAt: Date.now() }) + '\n';
      await writeFile(jsonlPath, pauseLine, 'utf8');

      const r1 = store.pollInbox();
      assert.equal(r1.length, 1, 'pollInbox must consume native handoff-inbox.jsonl pause');
      assert.equal(r1[0].op, 'pause');
      assert.equal(r1[0].result.ok, true);
      assert.equal(r1[0].result.applied, true);
      assert.equal(store.getSnapshot().state, 'paused_by_user');
      assert.equal(store.getSnapshot().privacyCurtain, true);
      assert.equal(readPrivacyCurtain(dir).privacyCurtain, true);

      // 1b. Repeat pollInbox is strictly idempotent (offset advanced -> 0 items).
      assert.deepEqual(store.pollInbox(), [], 'Second pollInbox must not replay consumed JSONL line');

      // Lift pause cleanly back to idle, confirm old JSONL line is NOT replayed.
      const firstId = store.getSnapshot().handoffId;
      const stopFirst = store.handleAction({ op: 'stop', handoffId: firstId, source: 'native_overlay' });
      assert.equal(stopFirst.ok, true);
      assert.equal(store.getSnapshot().state, 'idle');
      assert.deepEqual(store.pollInbox(), [], 'Idle pollInbox must not replay already-consumed JSONL pause');
      assert.equal(store.getSnapshot().state, 'idle');

      // 1c. Partial-line buffering: incomplete JSON without trailing '\n' is buffered, never crashes,
      //     and parses cleanly once the rest of the line + '\n' is appended.
      const fullLine = JSON.stringify({ id: 'evt-partial-1', op: 'pause', source: 'native_overlay', createdAt: Date.now() }) + '\n';
      const splitAt = Math.floor(fullLine.length / 2);
      await appendFile(jsonlPath, fullLine.slice(0, splitAt), 'utf8');
      assert.deepEqual(store.pollInbox(), [], 'Incomplete half-line must not be prematurely consumed');
      assert.equal(store.getSnapshot().state, 'idle');

      await appendFile(jsonlPath, fullLine.slice(splitAt), 'utf8');
      const rPartial = store.pollInbox();
      assert.equal(rPartial.length, 1, 'Completed line must be consumed once newline arrives');
      assert.equal(rPartial[0].result.applied, true);
      assert.equal(store.getSnapshot().state, 'paused_by_user');

      // Duplicate explicit id appended again must be deduplicated (replay guard).
      store.handleAction({ op: 'stop', handoffId: store.getSnapshot().handoffId, source: 'native_overlay' });
      assert.equal(store.getSnapshot().state, 'idle');
      await appendFile(jsonlPath, fullLine, 'utf8');
      assert.deepEqual(store.pollInbox(), [], 'Duplicate event id in JSONL must be dropped');
      assert.equal(store.getSnapshot().state, 'idle');

      // 1d. Corrupt newline-terminated line is skipped without stalling valid subsequent lines.
      await appendFile(
        jsonlPath,
        '{not-valid-json-truncated\n' +
          JSON.stringify({ id: 'evt-after-corrupt', op: 'pause', source: 'native_overlay', createdAt: Date.now() }) +
          '\n',
        'utf8',
      );
      const rCorrupt = store.pollInbox();
      assert.equal(rCorrupt.length, 1, 'Valid line after corrupt JSONL line must still be consumed');
      assert.equal(rCorrupt[0].result.applied, true);
      assert.equal(store.getSnapshot().state, 'paused_by_user');
      store.handleAction({ op: 'stop', handoffId: store.getSnapshot().handoffId, source: 'native_overlay' });
      assert.equal(store.getSnapshot().state, 'idle');
    } finally {
      store.close();
    }

    // 1e. Cross-restart replay protection: new store hydrated from same controlDir must NOT replay old JSONL lines.
    const restartedStore = createHandoffStore({ controlDir: dir, watchInbox: false });
    try {
      assert.equal(restartedStore.getSnapshot().state, 'idle');
      assert.deepEqual(restartedStore.pollInbox(), [], 'Restarted store must honor persisted inboxJsonlCursor');
      assert.equal(restartedStore.getSnapshot().state, 'idle');

      // Truncating & rewriting JSONL resets cursor cleanly and consumes the new line.
      await truncate(jsonlPath, 0);
      await writeFile(
        jsonlPath,
        JSON.stringify({ id: 'evt-after-truncate', op: 'pause', source: 'native_overlay', createdAt: Date.now() }) + '\n',
        'utf8',
      );
      const rTrunc = restartedStore.pollInbox();
      assert.equal(rTrunc.length, 1, 'Truncated/rotated JSONL must reset offset and consume new line');
      assert.equal(restartedStore.getSnapshot().state, 'paused_by_user');
      restartedStore.handleAction({ op: 'stop', handoffId: restartedStore.getSnapshot().handoffId, source: 'native_overlay' });
    } finally {
      restartedStore.close();
    }

    // 1f. Cross-channel STOP priority: complete in handoff-inbox/*.json + stop in handoff-inbox.jsonl -> STOP wins!
    const prioDir = path.join(root, 'g4-1-stop-prio');
    const prioStore = createHandoffStore({ controlDir: prioDir, watchInbox: false });
    try {
      const rec = prioStore.requestHandoff({ sessionId: 'sess-prio', reason: 'high_risk_confirm' });
      await writeHandoffInboxAction(prioDir, {
        handoffId: rec.handoffId,
        revision: rec.revision,
        op: 'complete',
        source: 'extension_sidebar',
      });
      await writeFile(
        path.join(prioDir, 'handoff-inbox.jsonl'),
        JSON.stringify({
          handoffId: rec.handoffId,
          revision: rec.revision,
          op: 'stop',
          source: 'native_overlay',
          createdAt: Date.now() + 50,
        }) + '\n',
        'utf8',
      );
      const batch = prioStore.pollInbox();
      assert.equal(batch.length, 2);
      assert.equal(batch[0].op, 'stop', 'STOP from handoff-inbox.jsonl must preempt complete from *.json');
      assert.equal(batch[0].result.applied, true);
      assert.equal(batch[1].op, 'complete');
      assert.equal(batch[1].result.applied, false);
      assert.equal(batch[1].result.resolution, 'stop');
      assert.equal(prioStore.getSnapshot().state, 'idle');
    } finally {
      prioStore.close();
    }

    // 1g. Live watcher detects newly appended handoff-inbox.jsonl without manual pollInbox().
    const watchDir = path.join(root, 'g4-1-watch');
    const watchStore = createHandoffStore({ controlDir: watchDir, watchInbox: false });
    watchStore.startWatching({ pollIntervalMs: 40, idlePollIntervalMs: 120 });
    try {
      await appendFile(
        path.join(watchDir, 'handoff-inbox.jsonl'),
        JSON.stringify({ op: 'pause', source: 'native_overlay', createdAt: Date.now() }) + '\n',
        'utf8',
      );
      const paused = await waitUntil(
        () => (watchStore.getSnapshot().state === 'paused_by_user' ? watchStore.getSnapshot() : null),
        'live watcher consumes handoff-inbox.jsonl pause',
      );
      assert.equal(paused.privacyCurtain, true);
    } finally {
      watchStore.close();
    }

    // 1h. Security: symlink handoff-inbox.jsonl & symlink handoff-inbox dir MUST be rejected!
    const symDir = path.join(root, 'g4-1-symlink');
    const outsideDir = path.join(root, 'g4-1-outside');
    await mkdir(symDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    const outsideJsonl = path.join(outsideDir, 'evil.jsonl');
    await writeFile(
      outsideJsonl,
      JSON.stringify({ op: 'pause', source: 'native_overlay', createdAt: Date.now() }) + '\n',
      'utf8',
    );
    let fileSymlinkTested = false;
    try {
      await symlink(outsideJsonl, path.join(symDir, 'handoff-inbox.jsonl'), 'file');
      fileSymlinkTested = true;
    } catch (err) {
      // Fallback on unprivileged Windows hosts without Developer Mode: test directory junction at handoff-inbox.jsonl
      if (err?.code === 'EPERM' || err?.code === 'EACCES') {
        await symlink(outsideDir, path.join(symDir, 'handoff-inbox.jsonl'), 'junction');
      } else {
        throw err;
      }
    }
    const outsideInboxDir = path.join(outsideDir, 'evil-inbox-dir');
    await mkdir(outsideInboxDir, { recursive: true });
    await writeFile(
      path.join(outsideInboxDir, '0001.json'),
      JSON.stringify({ op: 'pause', source: 'native_overlay', createdAt: Date.now() }),
      'utf8',
    );
    await symlink(outsideInboxDir, path.join(symDir, 'handoff-inbox'), 'junction');

    const symStore = createHandoffStore({ controlDir: symDir, watchInbox: false });
    try {
      const symRes = symStore.pollInbox();
      assert.deepEqual(symRes, [], 'Symlinked handoff-inbox.jsonl and symlinked handoff-inbox dir must be rejected');
      assert.equal(symStore.getSnapshot().state, 'idle');
      assert.equal(symStore.getSnapshot().privacyCurtain, false);
    } finally {
      symStore.close();
    }

    // 1i. Security: oversized handoff-inbox.jsonl (> 1 MiB) MUST be rejected safely without OOM or consumption.
    const bigDir = path.join(root, 'g4-1-oversized');
    await mkdir(bigDir, { recursive: true });
    const bigPad = ' '.repeat(1024 * 1024 + 4096);
    await writeFile(
      path.join(bigDir, 'handoff-inbox.jsonl'),
      bigPad + '\n' + JSON.stringify({ op: 'pause', source: 'native_overlay', createdAt: Date.now() }) + '\n',
      'utf8',
    );
    const bigStore = createHandoffStore({ controlDir: bigDir, watchInbox: false });
    try {
      assert.deepEqual(bigStore.pollInbox(), [], 'Oversized handoff-inbox.jsonl (> 1 MiB) must be refused');
      assert.equal(bigStore.getSnapshot().state, 'idle');
    } finally {
      bigStore.close();
    }

    results.g4_1_nativeJsonlInbox = { passed: true, fileSymlinkTested };
  }

  // =========================================================================
  // 2. RED-09A: applyStop session authorization (blocks cross-session & bare
  //             unauthenticated stop, preserves same-session & local desktop stop)
  // =========================================================================
  {
    const dir = path.join(root, 'red-09-stop');
    let stopTurnCalls = 0;
    const store = createHandoffStore({
      controlDir: dir,
      onStopTurn: () => { stopTurnCalls++; },
    });
    const unboundSrv = await startServer(createHandoffHttpHandler(store));
    const otherBoundSrv = await startServer(
      createHandoffHttpHandler(store, { resolveSessionId: () => 'sess-attacker' }),
    );
    const nullBoundSrv = await startServer(
      createHandoffHttpHandler(store, { resolveSessionId: () => null, requireResolvedSession: true }),
    );

    try {
      const rec = store.requestHandoff({
        sessionId: 'sess-victim',
        reason: 'password',
        riskLevel: 'high',
      });
      assert.equal(readPrivacyCurtain(dir).privacyCurtain, true);

      // 2a. Bare unauthenticated HTTP { op: 'stop' } MUST NOT drop global privacy curtain!
      const bareHttpStop = await fetch(`${unboundSrv.baseUrl}${HANDOFF_ROUTE}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({ op: 'stop' }),
      });
      assert.equal(bareHttpStop.status, 403, 'Bare HTTP stop must be rejected with 403');
      assert.equal((await bareHttpStop.json()).error, 'HANDOFF_SESSION_MISMATCH');
      assert.equal(store.getSnapshot().state, 'awaiting_human');
      assert.equal(readPrivacyCurtain(dir).privacyCurtain, true);
      assert.equal(stopTurnCalls, 0);

      // 2b. HTTP spoofing source: 'native_overlay' without handoffId/sessionId MUST be rejected!
      const spoofOverlayHttp = await fetch(`${unboundSrv.baseUrl}${HANDOFF_ROUTE}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({ op: 'stop', source: 'native_overlay' }),
      });
      assert.equal(spoofOverlayHttp.status, 403, 'HTTP spoofing native_overlay stop must be rejected');
      assert.equal(readPrivacyCurtain(dir).privacyCurtain, true);
      assert.equal(stopTurnCalls, 0);

      // 2c. Cross-session stop WITH matching handoffId MUST still be rejected!
      const crossDirect = store.handleAction({
        op: 'stop',
        handoffId: rec.handoffId,
        sessionId: 'sess-attacker',
        source: 'chat_card',
      });
      assert.equal(crossDirect.ok, false);
      assert.equal(crossDirect.error, 'HANDOFF_SESSION_MISMATCH');
      assert.equal(readPrivacyCurtain(dir).privacyCurtain, true);

      const crossHttp = await fetch(`${unboundSrv.baseUrl}${HANDOFF_ROUTE}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({
          op: 'stop',
          handoffId: rec.handoffId,
          sessionId: 'sess-attacker',
          source: 'chat_card',
        }),
      });
      assert.equal(crossHttp.status, 403);
      assert.equal((await crossHttp.json()).error, 'HANDOFF_SESSION_MISMATCH');

      // 2d. Server-bound other session (resolveSessionId -> sess-attacker) cannot stop even with exact handoffId!
      const boundCrossStop = await fetch(`${otherBoundSrv.baseUrl}${HANDOFF_ROUTE}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({
          op: 'stop',
          handoffId: rec.handoffId,
          source: 'chat_card',
        }),
      });
      assert.equal(boundCrossStop.status, 403);
      assert.equal((await boundCrossStop.json()).error, 'HANDOFF_SESSION_MISMATCH');

      // 2e. resolveSessionId returning null MUST fail closed (never fall back to forged body.sessionId!).
      const nullBoundStop = await fetch(`${nullBoundSrv.baseUrl}${HANDOFF_ROUTE}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({
          op: 'stop',
          handoffId: rec.handoffId,
          sessionId: 'sess-victim',
          source: 'chat_card',
        }),
      });
      assert.equal(nullBoundStop.status, 403);
      assert.equal((await nullBoundStop.json()).error, 'HANDOFF_SESSION_MISMATCH');

      // Also verify resolveSessionId returning null does NOT leak victim handoff via GET or ?sessionId= spoofing!
      const nullBoundGet = await fetch(`${nullBoundSrv.baseUrl}${HANDOFF_ROUTE}?sessionId=sess-victim`, {
        headers: { 'x-wcu-request': '1' },
      });
      assert.equal(nullBoundGet.status, 200);
      const nullSnap = await nullBoundGet.json();
      assert.equal(nullSnap.active, null, 'Unauthenticated resolver GET must not leak active handoff');
      assert.equal(nullSnap.handoffId, null);
      assert.equal(nullSnap.sessionId, null);
      assert.equal(nullSnap.privacyCurtain, true);

      // 2f. Untrusted source even with matching handoffId MUST be rejected.
      const rogueStop = store.handleAction({
        op: 'stop',
        handoffId: rec.handoffId,
        source: 'rogue_script',
      });
      assert.equal(rogueStop.ok, false);
      assert.equal(rogueStop.error, 'UNTRUSTED_SOURCE');
      assert.equal(stopTurnCalls, 0);

      // 2g. Same-session stop (even without handoffId) SUCCEEDS.
      const sameSessStop = store.handleAction({
        op: 'stop',
        sessionId: 'sess-victim',
        source: 'slash_command',
      });
      assert.equal(sameSessStop.ok, true);
      assert.equal(sameSessStop.stopped, true);
      assert.equal(store.getSnapshot().state, 'idle');
      assert.equal(stopTurnCalls, 1);

      // 2h. Trusted local desktop emergency stop (native_overlay / hotkey via non-HTTP) SUCCEEDS without sessionId/handoffId!
      store.requestHandoff({ sessionId: 'sess-victim', reason: '2fa_code' });
      assert.equal(readPrivacyCurtain(dir).privacyCurtain, true);
      const overlayEmergency = store.handleAction(
        { op: 'stop', source: 'native_overlay' },
        { channel: 'inbox' },
      );
      assert.equal(overlayEmergency.ok, true);
      assert.equal(overlayEmergency.stopped, true);
      assert.equal(store.getSnapshot().state, 'idle');
      assert.equal(readPrivacyCurtain(dir).privacyCurtain, false);
      assert.equal(stopTurnCalls, 2);

      store.requestHandoff({ sessionId: 'sess-victim', reason: 'captcha' });
      const hotkeyEmergency = store.handleAction({ op: 'stop', source: 'hotkey' });
      assert.equal(hotkeyEmergency.ok, true);
      assert.equal(hotkeyEmergency.stopped, true);
      assert.equal(store.getSnapshot().state, 'idle');
      assert.equal(stopTurnCalls, 3);

      // 2i. Idle state: bare unauthenticated HTTP { op: 'stop' } must NOT invoke global onStopTurn(null)!
      const idleHttpStop = await fetch(`${unboundSrv.baseUrl}${HANDOFF_ROUTE}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({ op: 'stop' }),
      });
      assert.equal(idleHttpStop.status, 403);
      assert.equal(stopTurnCalls, 3, 'Idle bare HTTP stop must not trigger onStopTurn');
    } finally {
      store.close();
      await unboundSrv.close();
      await otherBoundSrv.close();
      await nullBoundSrv.close();
    }

    results.red09_stopAuthorization = true;
  }

  // =========================================================================
  // 3. RED-09B: approvalToken zero plaintext on disk / GET / SSE / HTTP,
  //             single-use memory consumption, TTL expiry, stop invalidation,
  //             and legacy handoff.json scrubbing on hydrate
  // =========================================================================
  {
    const dir = path.join(root, 'red-09-token');
    let clock = 1_760_000_000_000;
    const store = createHandoffStore({ controlDir: dir, now: () => clock });
    const srv = await startServer(
      createHandoffHttpHandler(store, { resolveSessionId: () => 'sess-tok' }),
    );

    try {
      // Open SSE stream to capture all broadcasts.
      const sseRawChunks = [];
      const sseReq = http.get(`${srv.baseUrl}${HANDOFF_STREAM_ROUTE}`, {
        headers: { 'x-wcu-request': '1', accept: 'text/event-stream' },
      });
      const sseRes = await new Promise((resolve, reject) => {
        sseReq.once('response', resolve);
        sseReq.once('error', reject);
      });
      sseRes.on('data', (chunk) => sseRawChunks.push(chunk.toString('utf8')));
      await waitUntil(() => sseRawChunks.join('').includes('event: handoff'), 'initial SSE snapshot');

      const rec = store.requestHandoff({
        sessionId: 'sess-tok',
        reason: 'high_risk_confirm',
        allowApproveOnce: true,
      });

      // In-process approve_once returns plaintext token once on top-level result (unit-test & waiter hook),
      // while NEVER putting plaintext token into handoff record, disk, GET, or SSE.
      const waiterPromise = store.awaitResolution(rec.handoffId);
      const approved = store.handleAction({
        op: 'approve_once',
        handoffId: rec.handoffId,
        revision: rec.revision,
        sessionId: 'sess-tok',
        source: 'extension_sidebar',
      });
      assert.equal(approved.ok, true);
      assert.equal(approved.applied, true);
      const token = approved.approvalToken;
      assert.ok(typeof token === 'string' && token.startsWith('wcu_apv_'));
      assert.equal(approved.hasApprovalToken, true);
      assert.match(String(approved.approvalTokenDigest), /^sha256:[0-9a-f]{16}$/);
      assert.equal(approved.handoff.approvalToken, undefined, 'result.handoff must NOT expose plaintext approvalToken');
      assert.equal(approved.handoff.hasApprovalToken, true);

      const waiterRes = await waiterPromise;
      assert.equal(waiterRes.approvalToken, token);
      assert.equal(waiterRes.handoff.approvalToken, undefined);

      // Verify zero plaintext on disk (handoff.json).
      const diskRaw = await readFile(path.join(dir, 'handoff.json'), 'utf8');
      assert.equal(diskRaw.includes(token), false, 'handoff.json must NEVER contain plaintext approvalToken');
      assert.equal(diskRaw.includes('wcu_apv_'), false, 'handoff.json must NEVER contain any wcu_apv_ secret');
      const diskJson = JSON.parse(diskRaw);
      assert.equal(diskJson.current.hasApprovalToken, true);
      assert.equal(diskJson.current.approvalTokenDigest, approved.approvalTokenDigest);
      assert.equal(diskJson.current.approvalToken, undefined);

      // Verify zero plaintext in getSnapshot() and GET /api/handoff.
      const snapStr = JSON.stringify(store.getSnapshot());
      assert.equal(snapStr.includes(token), false, 'getSnapshot() must NEVER expose plaintext approvalToken');

      const getRes = await fetch(`${srv.baseUrl}${HANDOFF_ROUTE}`, { headers: { 'x-wcu-request': '1' } });
      const getText = await getRes.text();
      assert.equal(getText.includes(token), false, 'GET /api/handoff must NEVER expose plaintext approvalToken');
      const getJson = JSON.parse(getText);
      assert.equal(getJson.current.hasApprovalToken, true);
      assert.equal(getJson.current.approvalToken, undefined);

      // Verify zero plaintext in SSE broadcast!
      await waitUntil(() => sseRawChunks.join('').includes(approved.approvalTokenDigest), 'SSE approve_once broadcast');
      const allSseText = sseRawChunks.join('');
      assert.equal(allSseText.includes(token), false, 'SSE stream must NEVER expose plaintext approvalToken');
      assert.equal(allSseText.includes('wcu_apv_'), false, 'SSE stream must NEVER leak any wcu_apv_ secret');
      sseReq.destroy();

      // Single-use memory consumption verification:
      assert.equal(
        store.consumeApprovalToken(token, { handoffId: rec.handoffId, sessionId: 'sess-other' }).error,
        'HANDOFF_SESSION_MISMATCH',
        'Cross-session consumption must fail without burning token',
      );
      assert.equal(
        store.consumeApprovalToken(token, { handoffId: rec.handoffId }).error,
        'HANDOFF_SESSION_MISMATCH',
        'Missing sessionId on session-bound token must fail',
      );
      assert.equal(
        store.consumeApprovalToken(token, { handoffId: 'hf_wrong', sessionId: 'sess-tok' }).error,
        'APPROVAL_TOKEN_MISMATCH',
        'Wrong handoffId must fail without burning token',
      );
      const consumedOnce = store.consumeApprovalToken(token, { handoffId: rec.handoffId, sessionId: 'sess-tok' });
      assert.equal(consumedOnce.ok, true);
      assert.equal(consumedOnce.consumed, true);
      assert.equal(store.getSnapshot().current.hasApprovalToken, false);
      assert.equal(store.getSnapshot().current.approvalConsumed, true);

      // Replay must be rejected!
      const replay = store.consumeApprovalToken(token, { handoffId: rec.handoffId, sessionId: 'sess-tok' });
      assert.equal(replay.ok, false);
      assert.equal(replay.error, 'APPROVAL_TOKEN_ALREADY_CONSUMED');

      store.completeVerification(rec.handoffId, { sessionId: 'sess-tok', verifiedByTool: 'snapshot' });

      // HTTP POST approve_once must also NEVER echo plaintext approvalToken in HTTP response body!
      const recHttp = store.requestHandoff({
        sessionId: 'sess-tok',
        reason: 'high_risk_confirm',
        allowApproveOnce: true,
      });
      const httpApproveRes = await fetch(`${srv.baseUrl}${HANDOFF_ROUTE}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({
          op: 'approve_once',
          handoffId: recHttp.handoffId,
          revision: recHttp.revision,
          sessionId: 'sess-tok',
          source: 'chat_card',
        }),
      });
      assert.equal(httpApproveRes.status, 200);
      const httpApproveText = await httpApproveRes.text();
      assert.equal(httpApproveText.includes('wcu_apv_'), false, 'HTTP POST approve_once response must NEVER contain plaintext token');
      const httpApproveJson = JSON.parse(httpApproveText);
      assert.equal(httpApproveJson.hasApprovalToken, true);
      assert.equal(httpApproveJson.approvalToken, undefined);

      // STOP invalidates any unused approval token for that handoff!
      const recStopTok = store.requestHandoff({
        sessionId: 'sess-tok',
        reason: 'high_risk_confirm',
        allowApproveOnce: true,
      });
      const apvForStop = store.handleAction({
        op: 'approve_once',
        handoffId: recStopTok.handoffId,
        revision: recStopTok.revision,
        sessionId: 'sess-tok',
        source: 'chat_card',
      });
      store.handleAction({ op: 'stop', handoffId: recStopTok.handoffId, sessionId: 'sess-tok', source: 'chat_card' });
      assert.equal(
        store.consumeApprovalToken(apvForStop.approvalToken, { handoffId: recStopTok.handoffId, sessionId: 'sess-tok' }).error,
        'INVALID_APPROVAL_TOKEN',
        'STOP must invalidate unused approval tokens for that handoff',
      );

      // Expired approval token is rejected!
      const recExp = store.requestHandoff({
        sessionId: 'sess-tok',
        reason: 'high_risk_confirm',
        allowApproveOnce: true,
      });
      const apvExp = store.handleAction({
        op: 'approve_once',
        handoffId: recExp.handoffId,
        revision: recExp.revision,
        sessionId: 'sess-tok',
        source: 'chat_card',
      });
      clock += 3 * 60 * 1000;
      const expRes = store.consumeApprovalToken(apvExp.approvalToken, {
        handoffId: recExp.handoffId,
        sessionId: 'sess-tok',
      });
      assert.equal(expRes.ok, false);
      assert.equal(expRes.error, 'INVALID_APPROVAL_TOKEN', 'Expired token pruned & rejected');
    } finally {
      store.close();
      await srv.close();
    }

    // Legacy handoff.json containing plaintext approvalToken is scrubbed immediately on store startup.
    const legacyDir = path.join(root, 'red-09-legacy-scrub');
    await mkdir(legacyDir, { recursive: true });
    const legacySecret = 'wcu_apv_0123456789abcdef0123456789abcdef';
    await writeFile(
      path.join(legacyDir, 'handoff.json'),
      JSON.stringify({
        v: 1,
        updatedAt: Date.now(),
        state: 'resuming_verify',
        privacyCurtain: false,
        handoffId: 'hf_legacy_1',
        sessionId: 'sess-leg',
        epoch: 1,
        revision: 2,
        active: null,
        current: {
          handoffId: 'hf_legacy_1',
          sessionId: 'sess-leg',
          state: 'resuming_verify',
          approvalToken: legacySecret,
        },
        lastResolved: {
          handoffId: 'hf_legacy_1',
          sessionId: 'sess-leg',
          state: 'resuming_verify',
          approvalToken: legacySecret,
        },
      }),
      'utf8',
    );
    const scrubbedStore = createHandoffStore({ controlDir: legacyDir, watchInbox: false });
    try {
      const scrubbedRaw = await readFile(path.join(legacyDir, 'handoff.json'), 'utf8');
      assert.equal(scrubbedRaw.includes(legacySecret), false, 'Legacy plaintext token must be scrubbed on hydrate');
      assert.equal(scrubbedStore.getSnapshot().current.hasApprovalToken, true);
      assert.equal(scrubbedStore.getSnapshot().current.approvalToken, undefined);
    } finally {
      scrubbedStore.close();
    }

    results.red09_approvalTokenNoLeak = true;
  }

  // =========================================================================
  // 4. RED-09C: Unbound HTTP handler production boundary (forged chat_card
  //             blocked) + completeVerification null-session + RED-20 waiter settle
  // =========================================================================
  {
    const dir = path.join(root, 'red-09-http-boundary');
    const store = createHandoffStore({ controlDir: dir, watchInbox: false });
    const prodUnboundSrv = await startServer(createHandoffHttpHandler(store));
    const testAllowUnboundSrv = await startServer(
      createHandoffHttpHandler(store, { allowUnboundSession: true }),
    );

    try {
      const rec = store.requestHandoff({
        sessionId: 'sess-prod',
        reason: 'high_risk_confirm',
        allowApproveOnce: true,
      });

      // 4a. Non-browser local script forging source: "chat_card" complete WITHOUT resolveSessionId -> 403!
      const forgedComplete = await fetch(`${prodUnboundSrv.baseUrl}${HANDOFF_ROUTE}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({
          op: 'complete',
          handoffId: rec.handoffId,
          revision: rec.revision,
          sessionId: 'sess-prod',
          source: 'chat_card',
        }),
      });
      assert.equal(forgedComplete.status, 403, 'Forged non-browser chat_card complete without resolveSessionId must be rejected');
      assert.equal((await forgedComplete.json()).error, 'UNTRUSTED_SOURCE');
      assert.equal(store.getSnapshot().state, 'awaiting_human');
      assert.equal(readPrivacyCurtain(dir).privacyCurtain, true);

      // 4b. Non-browser local script forging source: "slash_command" or "native_overlay" over HTTP -> 403!
      for (const badSource of ['slash_command', 'native_overlay', 'extension_sidebar']) {
        const forgedOob = await fetch(`${prodUnboundSrv.baseUrl}${HANDOFF_ROUTE}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-wcu-request': '1',
            origin: prodUnboundSrv.baseUrl,
            'sec-fetch-site': 'same-origin',
          },
          body: JSON.stringify({
            op: 'complete',
            handoffId: rec.handoffId,
            revision: rec.revision,
            sessionId: 'sess-prod',
            source: badSource,
          }),
        });
        assert.equal(forgedOob.status, 403, `HTTP complete spoofing ${badSource} must be rejected`);
      }

      // 4c. Same-origin browser frontend with consistent sessionId succeeds; wrong sessionId still fails 403!
      const wrongSessSameOrigin = await fetch(`${prodUnboundSrv.baseUrl}${HANDOFF_ROUTE}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-wcu-request': '1',
          origin: prodUnboundSrv.baseUrl,
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify({
          op: 'complete',
          handoffId: rec.handoffId,
          revision: rec.revision,
          sessionId: 'sess-other',
          source: 'chat_card',
        }),
      });
      assert.equal(wrongSessSameOrigin.status, 403);
      assert.equal((await wrongSessSameOrigin.json()).error, 'HANDOFF_SESSION_MISMATCH');

      const validSameOrigin = await fetch(`${prodUnboundSrv.baseUrl}${HANDOFF_ROUTE}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-wcu-request': '1',
          origin: prodUnboundSrv.baseUrl,
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify({
          op: 'complete',
          handoffId: rec.handoffId,
          revision: rec.revision,
          sessionId: 'sess-prod',
          source: 'chat_card',
        }),
      });
      assert.equal(validSameOrigin.status, 200);
      assert.equal(store.getSnapshot().state, 'resuming_verify');

      // 4d. completeVerification with explicit undefined/null sessionId MUST reject clearing session-bound resuming_verify!
      const badNullVerify = store.completeVerification(rec.handoffId, { sessionId: undefined });
      assert.equal(badNullVerify.ok, false);
      assert.equal(badNullVerify.error, 'HANDOFF_SESSION_MISMATCH');
      assert.equal(store.getSnapshot().state, 'resuming_verify');

      const okVerify = store.completeVerification(rec.handoffId, { sessionId: 'sess-prod', verifiedByTool: 'snapshot' });
      assert.equal(okVerify.ok, true);
      assert.equal(store.getSnapshot().state, 'idle');

      // 4e. Explicit unit-test context (allowUnboundSession: true) with consistent sessionId works.
      const rec2 = store.requestHandoff({ sessionId: 'sess-test-ctx', reason: 'high_risk_confirm' });
      const explicitTestCtx = await fetch(`${testAllowUnboundSrv.baseUrl}${HANDOFF_ROUTE}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({
          op: 'complete',
          handoffId: rec2.handoffId,
          revision: rec2.revision,
          sessionId: 'sess-test-ctx',
          source: 'chat_card',
        }),
      });
      assert.equal(explicitTestCtx.status, 200);
      store.completeVerification(rec2.handoffId, { sessionId: 'sess-test-ctx' });

      // 4f. RED-20: Superseding requestHandoff settles orphaned waiters immediately instead of hanging.
      const h1 = store.requestHandoff({ sessionId: 'sess-sup', reason: 'captcha' });
      const w1 = store.awaitResolution(h1.handoffId);
      const h2 = store.requestHandoff({ sessionId: 'sess-sup', reason: '2fa_code' });
      const settledOld = await Promise.race([
        w1,
        pause(500).then(() => 'HUNG'),
      ]);
      assert.notEqual(settledOld, 'HUNG', 'Superseded waiter must settle instead of hanging');
      assert.equal(settledOld.ok, false);
      assert.equal(settledOld.superseded, true);
      assert.equal(settledOld.supersededBy, h2.handoffId);
      store.handleAction({ op: 'stop', handoffId: h2.handoffId, sessionId: 'sess-sup', source: 'chat_card' });
    } finally {
      store.close();
      await prodUnboundSrv.close();
      await testAllowUnboundSrv.close();
    }

    results.red09_httpBoundaryAndRed20 = true;
  }

  // =========================================================================
  // 5. W6R-02: Adaptive idle polling backoff (200ms active -> 800ms idle) +
  //            mtime-gated readdir skip
  // =========================================================================
  {
    const dir = path.join(root, 'w6r-02-adaptive-poll');
    const store = createHandoffStore({ controlDir: dir, watchInbox: false });
    store.startWatching();
    try {
      const idleStats = store.getWatchStats();
      assert.equal(idleStats.watching, true);
      assert.equal(idleStats.activePollMs, 200, 'Default active poll interval must be 200ms');
      assert.equal(idleStats.idlePollMs, 800, 'Default idle poll interval must back off to 800ms');
      assert.equal(idleStats.currentIntervalMs, 800, 'Idle store must schedule at 800ms');

      // Entering active handoff immediately tightens polling to 200ms.
      const rec = store.requestHandoff({ sessionId: 'sess-poll', reason: 'captcha' });
      const activeStats = store.getWatchStats();
      assert.equal(activeStats.currentIntervalMs, 200, 'Active handoff must reschedule immediately to 200ms');

      // Returning to idle resumes 800ms backoff on next cycle.
      store.handleAction({ op: 'stop', handoffId: rec.handoffId, sessionId: 'sess-poll', source: 'chat_card' });
      store.stopWatching();

      // Verify mtime-gated readdir skip during idle polling ticks (fast custom cadence for deterministic test).
      store.startWatching({ pollIntervalMs: 25, idlePollIntervalMs: 35 });
      await pause(220);
      const statsAfterIdle = store.getWatchStats();
      assert.ok(
        statsAfterIdle.skippedReaddirCount >= 1,
        `Expected mtime-gated readdir skips during idle polling, got ${JSON.stringify(statsAfterIdle)}`,
      );
      assert.ok(
        statsAfterIdle.readdirCount <= statsAfterIdle.pollCount,
        `readdirCount (${statsAfterIdle.readdirCount}) should stay strictly lower than total ticks`,
      );
      results.w6r02_adaptivePolling = {
        activePollMs: idleStats.activePollMs,
        idlePollMs: idleStats.idlePollMs,
        skippedReaddirCount: statsAfterIdle.skippedReaddirCount,
        readdirCount: statsAfterIdle.readdirCount,
      };
    } finally {
      store.close();
    }
  }

  console.log(JSON.stringify({ passed: true, suite: 'v7-w6-handoff-security', ...results }));
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
