// TDD test suite for mcp/handoff-store.mjs:
// - Global state machine (idle <-> awaiting_human / paused_by_user -> resuming_verify -> idle + turn_ended_manual_resume)
// - Atomic handoff.json persistence & readPrivacyCurtain()
// - Reverse inbox (writeHandoffInboxAction + pollInbox + fs.watch)
// - Concurrency & security invariants: First-Write-Wins, stale revision rejection,
//   stop ALWAYS beats complete/resume, no 90s timeout on awaitResolution, AbortSignal support,
//   buildHandoffResumePayload() read-only verification rule (never replay previous write)
// - Hardened loopback HTTP + SSE API (/api/handoff, /api/handoff/stream)
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  HANDOFF_ROUTE,
  HANDOFF_STREAM_ROUTE,
  createHandoffStore,
  readPrivacyCurtain,
  writeHandoffInboxAction,
  buildHandoffResumePayload,
  createHandoffHttpHandler,
} from '../mcp/handoff-store.mjs';

assert.equal(HANDOFF_ROUTE, '/dsh-computer-use-win/api/handoff');
assert.equal(HANDOFF_STREAM_ROUTE, '/dsh-computer-use-win/api/handoff/stream');

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-handoff-store-test-'));

try {
  // 1. Missing control file defaults to inactive privacy curtain.
  const emptyDir = path.join(root, 'empty');
  const initialCurtain = readPrivacyCurtain(emptyDir);
  assert.equal(initialCurtain.privacyCurtain, false);
  assert.equal(initialCurtain.active, false);
  assert.equal(initialCurtain.state, 'idle');

  // 2. Full state machine lifecycle + atomic handoff.json + focus + complete -> resuming_verify -> idle.
  const dir1 = path.join(root, 's1');
  const transitions = [];
  let focusCalls = 0;
  let stopCalls = 0;
  const store1 = createHandoffStore({
    controlDir: dir1,
    onStateChange: (snap) => transitions.push({ state: snap.state, privacyCurtain: snap.privacyCurtain, revision: snap.revision }),
    onFocusTarget: () => { focusCalls++; },
    onStopTurn: () => { stopCalls++; },
  });

  assert.equal(store1.getSnapshot().state, 'idle');
  assert.equal(readPrivacyCurtain(dir1).privacyCurtain, false);

  const rec1 = store1.requestHandoff({
    sessionId: 'sess-1',
    turn: 2,
    reason: 'login_required',
    riskLevel: 'high',
    outcomeState: 'not_dispatched',
    where: {
      surface: 'extension_tab',
      origin: 'https://pay.example.com',
      title: 'Sign in',
      browserTab: 't1',
    },
    whatToDo: {
      headline: 'Please sign in manually',
      instruction: 'Finish sign-in and click Continue.',
    },
  });
  assert.equal(rec1.state, 'awaiting_human');
  assert.equal(rec1.privacyCurtain, true);
  assert.ok(rec1.handoffId.startsWith('hf_'));
  assert.ok(rec1.revision >= 1);

  // Privacy curtain file must be written atomically with no lingering .tmp files.
  const curtainOn = readPrivacyCurtain(dir1);
  assert.equal(curtainOn.privacyCurtain, true);
  assert.equal(curtainOn.active, true);
  assert.equal(curtainOn.handoffId, rec1.handoffId);
  const filesAfterWrite = await readdir(dir1);
  assert.ok(filesAfterWrite.includes('handoff.json'));
  assert.equal(filesAfterWrite.some((name) => name.endsWith('.tmp')), false, 'No temp files left after atomic rename');

  // Focus keeps state & privacy curtain active without bumping revision.
  const focusRes = store1.handleAction({
    handoffId: rec1.handoffId,
    revision: rec1.revision,
    sessionId: 'sess-1',
    op: 'focus',
    source: 'chat_card',
  });
  assert.equal(focusRes.ok, true);
  assert.equal(focusRes.applied, true);
  assert.equal(focusCalls, 1);
  assert.equal(store1.getSnapshot().state, 'awaiting_human');
  assert.equal(readPrivacyCurtain(dir1).privacyCurtain, true);

  // Scoped snapshot for another session must NOT leak sess-1's handoffId/current.
  const otherScopedSnap = store1.getSnapshot('sess-other');
  assert.equal(otherScopedSnap.active, null);
  assert.equal(otherScopedSnap.current, null);
  assert.equal(otherScopedSnap.handoffId, null);
  assert.equal(otherScopedSnap.privacyCurtain, true);

  // Missing revision must be rejected for complete / approve_once (REVISION_REQUIRED).
  const noRevRes = store1.handleAction({
    handoffId: rec1.handoffId,
    sessionId: 'sess-1',
    op: 'complete',
    source: 'chat_card',
  });
  assert.equal(noRevRes.ok, false);
  assert.equal(noRevRes.applied, false);
  assert.equal(noRevRes.error, 'REVISION_REQUIRED');
  assert.equal(store1.getSnapshot().state, 'awaiting_human');

  // Cross-session complete MUST be rejected (HANDOFF_SESSION_MISMATCH), even with forged input.sessionId.
  const wrongSessRes = store1.handleAction({
    handoffId: rec1.handoffId,
    revision: rec1.revision,
    sessionId: 'sess-other',
    op: 'complete',
    source: 'chat_card',
  });
  assert.equal(wrongSessRes.ok, false);
  assert.equal(wrongSessRes.applied, false);
  assert.equal(wrongSessRes.error, 'HANDOFF_SESSION_MISMATCH');
  assert.equal(wrongSessRes.handoff, undefined, 'Cross-session mismatch must not leak handoff record');

  const spoofedSessRes = store1.handleAction(
    {
      handoffId: rec1.handoffId,
      revision: rec1.revision,
      sessionId: 'sess-1', // forged client body claiming owner session
      op: 'complete',
      source: 'slash_command',
    },
    { trustedSessionId: 'sess-other', requireTrustedSession: true, channel: 'slash_command' },
  );
  assert.equal(spoofedSessRes.ok, false);
  assert.equal(spoofedSessRes.applied, false);
  assert.equal(spoofedSessRes.error, 'HANDOFF_SESSION_MISMATCH');
  assert.equal(store1.getSnapshot().state, 'awaiting_human');
  assert.equal(readPrivacyCurtain(dir1).privacyCurtain, true);

  // Missing sessionId on session-bound handoff (non-inbox) must be rejected.
  const missingSessRes = store1.handleAction({
    handoffId: rec1.handoffId,
    revision: rec1.revision,
    op: 'complete',
    source: 'chat_card',
  });
  assert.equal(missingSessRes.ok, false);
  assert.equal(missingSessRes.error, 'HANDOFF_SESSION_MISMATCH');

  // Untrusted source must be rejected for complete / approve_once.
  const untrustedSourceRes = store1.handleAction({
    handoffId: rec1.handoffId,
    revision: rec1.revision,
    sessionId: 'sess-1',
    op: 'complete',
    source: 'rogue_script',
  });
  assert.equal(untrustedSourceRes.ok, false);
  assert.equal(untrustedSourceRes.error, 'UNTRUSTED_SOURCE');

  // Stale revision must be rejected for complete / focus / approve_once.
  const staleRes = store1.handleAction({
    handoffId: rec1.handoffId,
    revision: rec1.revision - 1,
    sessionId: 'sess-1',
    op: 'complete',
    source: 'desktop_overlay',
  });
  assert.equal(staleRes.ok, false);
  assert.equal(staleRes.applied, false);
  assert.equal(staleRes.error, 'STALE_REVISION');
  assert.equal(store1.getSnapshot().state, 'awaiting_human');

  // awaitResolution must wait indefinitely (no 90s timeout) and resolve on complete.
  const waitPromise = store1.awaitResolution(rec1.handoffId);
  await new Promise((r) => setTimeout(r, 40));

  // Complete transitions awaiting_human -> resuming_verify, disables privacy curtain, and records verifyTarget.
  const complete1 = store1.handleAction({
    handoffId: rec1.handoffId,
    revision: rec1.revision,
    sessionId: 'sess-1',
    op: 'complete',
    source: 'chat_card',
  });
  assert.equal(complete1.ok, true);
  assert.equal(complete1.applied, true);
  assert.equal(store1.getSnapshot().state, 'resuming_verify');
  assert.deepEqual(store1.getSnapshot().current.verifyTarget, rec1.where);
  assert.equal(readPrivacyCurtain(dir1).privacyCurtain, false);

  const resolved = await waitPromise;
  assert.equal(resolved.op, 'complete');
  assert.equal(resolved.resumePayload.code, 'USER_HANDOFF_COMPLETED');
  assert.equal(resolved.resumePayload.replayPreviousWrite, false);
  assert.equal(resolved.resumePayload.readOnlyVerifyRequired, true);
  assert.match(resolved.resumePayload.nextStepRule, /USER_HANDOFF_COMPLETED/);
  assert.match(resolved.resumePayload.nextStepRule, /Do NOT replay/i);

  // First-Write-Wins: duplicate complete from another end (same session) is idempotent and consumed only once.
  const dupComplete = store1.handleAction({
    handoffId: rec1.handoffId,
    revision: rec1.revision,
    sessionId: 'sess-1',
    op: 'complete',
    source: 'extension_sidebar',
  });
  assert.equal(dupComplete.ok, true);
  assert.equal(dupComplete.applied, false);
  assert.equal(dupComplete.alreadyResolvedBy, 'chat_card');

  // Cross-session duplicate confirmation MUST still be rejected without leaking record.
  const crossSessDup = store1.handleAction({
    handoffId: rec1.handoffId,
    revision: rec1.revision,
    sessionId: 'sess-other',
    op: 'complete',
    source: 'chat_card',
  });
  assert.equal(crossSessDup.ok, false);
  assert.equal(crossSessDup.applied, false);
  assert.equal(crossSessDup.error, 'HANDOFF_SESSION_MISMATCH');

  // completeVerification rejects another session and settles resuming_verify -> idle for owning session.
  const badVerify = store1.completeVerification(rec1.handoffId, { sessionId: 'sess-other' });
  assert.equal(badVerify.ok, false);
  assert.equal(badVerify.error, 'HANDOFF_SESSION_MISMATCH');
  assert.equal(store1.getSnapshot().state, 'resuming_verify');

  const settled = store1.completeVerification(rec1.handoffId, { sessionId: 'sess-1', verifiedByTool: 'snapshot' });
  assert.equal(settled.ok, true);
  assert.equal(store1.getSnapshot().state, 'idle');
  assert.equal(readPrivacyCurtain(dir1).privacyCurtain, false);
  assert.equal(stopCalls, 0);
  assert.ok(transitions.some((t) => t.state === 'awaiting_human'));
  assert.ok(transitions.some((t) => t.state === 'resuming_verify'));
  assert.equal(transitions.at(-1).state, 'idle');

  // Direct buildHandoffResumePayload contract check.
  const payloadDispatched = buildHandoffResumePayload({
    handoffId: 'hf_test123',
    outcomeState: 'dispatched_unverified',
    suspendMode: 'in_turn_middleware',
  });
  assert.equal(payloadDispatched.ok, true);
  assert.equal(payloadDispatched.handoffCompleted, true);
  assert.equal(payloadDispatched.code, 'USER_HANDOFF_COMPLETED');
  assert.equal(payloadDispatched.previousActionState, 'dispatched_unverified');
  assert.equal(payloadDispatched.replayPreviousWrite, false);
  assert.equal(payloadDispatched.readOnlyVerifyRequired, true);

  // 3. Concurrency invariant: STOP ALWAYS WINS over complete/resume!
  const dir2 = path.join(root, 's2');
  let stop2 = 0;
  const store2 = createHandoffStore({
    controlDir: dir2,
    onStopTurn: () => { stop2++; },
  });

  // 3a. Complete fires first -> state enters resuming_verify -> racing stop with old revision still WINS!
  const rec2 = store2.requestHandoff({
    sessionId: 'sess-2',
    reason: 'high_risk_confirm',
    riskLevel: 'high',
  });
  const revBefore = rec2.revision;
  const comp2 = store2.handleAction({
    handoffId: rec2.handoffId,
    revision: revBefore,
    sessionId: 'sess-2',
    op: 'complete',
    source: 'chat_card',
  });
  assert.equal(comp2.applied, true);
  assert.equal(store2.getSnapshot().state, 'resuming_verify');

  const raceStop = store2.handleAction({
    handoffId: rec2.handoffId,
    revision: revBefore, // older revision held by desktop overlay during race
    op: 'stop',
    source: 'desktop_overlay',
  });
  assert.equal(raceStop.ok, true);
  assert.equal(raceStop.applied, true);
  assert.equal(raceStop.stopped, true);
  assert.equal(stop2, 1);
  assert.equal(store2.getSnapshot().state, 'idle');
  assert.equal(store2.getSnapshot().lastResolved.resolvedOp, 'stop');

  // 3b. Stop fires first -> subsequent complete cannot override stop.
  const rec3 = store2.requestHandoff({ sessionId: 'sess-2', reason: 'captcha' });
  const stopFirst = store2.handleAction({
    handoffId: rec3.handoffId,
    revision: rec3.revision,
    op: 'stop',
    source: 'desktop_overlay',
  });
  assert.equal(stopFirst.ok, true);
  assert.equal(stopFirst.applied, true);
  assert.equal(stop2, 2);

  const lateComplete = store2.handleAction({
    handoffId: rec3.handoffId,
    revision: rec3.revision,
    sessionId: 'sess-2',
    op: 'complete',
    source: 'chat_card',
  });
  assert.equal(lateComplete.ok, true);
  assert.equal(lateComplete.applied, false);
  assert.equal(lateComplete.resolution, 'stop');
  assert.equal(store2.getSnapshot().state, 'idle');

  // 3c. Reverse inbox batch: complete file written first, stop file written second -> pollInbox prioritizes STOP!
  const rec4 = store2.requestHandoff({ sessionId: 'sess-2', reason: 'high_risk_confirm' });
  const wait4 = store2.awaitResolution(rec4.handoffId);
  await writeHandoffInboxAction(dir2, {
    handoffId: rec4.handoffId,
    revision: rec4.revision,
    op: 'complete',
    source: 'extension_sidebar',
  });
  await writeHandoffInboxAction(dir2, {
    handoffId: rec4.handoffId,
    revision: rec4.revision,
    op: 'stop',
    source: 'desktop_overlay',
  });
  const processed = store2.pollInbox();
  assert.equal(processed.length, 2);
  assert.equal(processed[0].op, 'stop');
  assert.equal(processed[0].result.applied, true);
  assert.equal(processed[1].op, 'complete');
  assert.equal(processed[1].result.applied, false);
  assert.equal(processed[1].result.resolution, 'stop');
  const res4 = await wait4;
  assert.equal(res4.op, 'stop');
  assert.equal(res4.stopped, true);
  assert.equal(stop2, 3);

  // 4. Class A vs Class B approve_once enforcement.
  const recClassA = store2.requestHandoff({
    sessionId: 'sess-2',
    reason: 'password',
    allowApproveOnce: false,
  });
  const badApprove = store2.handleAction({
    handoffId: recClassA.handoffId,
    revision: recClassA.revision,
    sessionId: 'sess-2',
    op: 'approve_once',
    source: 'chat_card',
  });
  assert.equal(badApprove.ok, false);
  assert.equal(badApprove.error, 'APPROVE_ONCE_NOT_ALLOWED');
  store2.handleAction({ handoffId: recClassA.handoffId, op: 'stop', source: 'chat_card' });

  const recClassB = store2.requestHandoff({
    sessionId: 'sess-2',
    reason: 'high_risk_confirm',
    allowApproveOnce: true,
  });
  // approve_once also enforces revision & session ownership.
  assert.equal(
    store2.handleAction({ handoffId: recClassB.handoffId, sessionId: 'sess-2', op: 'approve_once', source: 'chat_card' }).error,
    'REVISION_REQUIRED',
  );
  assert.equal(
    store2.handleAction({ handoffId: recClassB.handoffId, revision: recClassB.revision, sessionId: 'sess-other', op: 'approve_once', source: 'chat_card' }).error,
    'HANDOFF_SESSION_MISMATCH',
  );
  const okApprove = store2.handleAction({
    handoffId: recClassB.handoffId,
    revision: recClassB.revision,
    sessionId: 'sess-2',
    op: 'approve_once',
    source: 'extension_sidebar',
  });
  assert.equal(okApprove.ok, true);
  assert.equal(okApprove.applied, true);
  assert.equal(okApprove.op, 'approve_once');
  assert.ok(typeof okApprove.approvalToken === 'string' && okApprove.approvalToken.length >= 16);
  store2.completeVerification(recClassB.handoffId);

  // 5. AbortSignal cancellation & turn_ended_manual_resume degraded mode.
  const rec5 = store2.requestHandoff({ sessionId: 'sess-5', reason: '2fa_code' });
  const ac = new AbortController();
  const wait5 = store2.awaitResolution(rec5.handoffId, ac.signal);
  setTimeout(() => ac.abort(new Error('host turn ended')), 25);
  await assert.rejects(wait5, (err) => err?.name === 'AbortError' || /host turn ended/.test(String(err?.message)));
  // Active handoff & privacy curtain must NOT be silently destroyed on abort!
  assert.equal(store2.getSnapshot().state, 'awaiting_human');
  assert.equal(readPrivacyCurtain(dir2).privacyCurtain, true);

  const degraded = store2.markTurnEnded(rec5.handoffId);
  assert.equal(degraded.suspendMode, 'turn_ended_manual_resume');
  assert.equal(degraded.privacyCurtain, true);
  const manualDone = store2.handleAction({
    handoffId: rec5.handoffId,
    revision: degraded.revision,
    sessionId: 'sess-5',
    op: 'complete',
    source: 'global_dock',
  });
  assert.equal(manualDone.ok, true);
  assert.equal(manualDone.applied, true);
  assert.equal(manualDone.manualResumeRequired, true);
  assert.ok(typeof manualDone.manualResumePrompt === 'string' && manualDone.manualResumePrompt.length > 10);
  assert.equal(store2.getSnapshot().state, 'resuming_verify');
  assert.equal(readPrivacyCurtain(dir2).privacyCurtain, false);
  const verified5 = store2.completeVerification(rec5.handoffId, { sessionId: 'sess-5' });
  assert.equal(verified5.ok, true);
  assert.equal(verified5.applied, true);
  assert.equal(store2.getSnapshot().state, 'idle');

  // 6. Pause flow (idle -> paused_by_user) & inbox file watcher.
  const dir3 = path.join(root, 's3');
  const store3 = createHandoffStore({ controlDir: dir3 });
  const paused = store3.handleAction({ op: 'pause', sessionId: 'sess-3', source: 'slash_command', reason: 'user typing password' });
  assert.equal(paused.ok, true);
  assert.equal(paused.applied, true);
  assert.equal(store3.getSnapshot().state, 'paused_by_user');
  assert.equal(readPrivacyCurtain(dir3).privacyCurtain, true);

  const watchResolved = store3.awaitResolution(paused.handoff.handoffId);
  store3.startWatching({ pollIntervalMs: 30 });
  try {
    await writeHandoffInboxAction(dir3, {
      handoffId: paused.handoff.handoffId,
      revision: paused.handoff.revision,
      op: 'complete',
      source: 'desktop_overlay',
    });
    const resWatch = await watchResolved;
    assert.equal(resWatch.op, 'complete');
    assert.equal(store3.getSnapshot().state, 'resuming_verify');
  } finally {
    store3.close();
  }
  store3.completeVerification();

  // 7. Hardened HTTP + SSE handler tests.
  const dir4 = path.join(root, 's4');
  const verificationStops = [];
  const store4 = createHandoffStore({ controlDir: dir4, onStopTurn: (record, opts) => {
    if (opts.verificationOnly) verificationStops.push(record.turn);
  } });
  const handler = createHandoffHttpHandler(store4);

  // 7a. Security negatives (must fail closed with 403).
  const invokeDirect = (reqObj) =>
    new Promise((resolve) => {
      const req = Object.assign(
        (async function* () {
          if (reqObj.body !== undefined) yield Buffer.from(JSON.stringify(reqObj.body));
        })(),
        { url: HANDOFF_ROUTE, ...reqObj },
      );
      const res = {
        status: 0,
        headers: {},
        writeHead(status, headers = {}) { this.status = status; this.headers = headers; },
        end(text = '') { resolve({ status: this.status, headers: this.headers, body: text ? JSON.parse(text) : null }); },
      };
      handler(req, res);
    });

  assert.equal((await invokeDirect({ method: 'GET', headers: { host: '127.0.0.1:9999', 'x-wcu-request': '1' } })).status, 403, 'Missing remoteAddress');
  assert.equal((await invokeDirect({ method: 'GET', headers: { host: '127.0.0.1:9999', 'x-wcu-request': '1' }, socket: { remoteAddress: '10.0.0.2' } })).status, 403, 'Non-loopback IP');
  assert.equal((await invokeDirect({ method: 'GET', headers: { host: '127.0.0.1:9999', 'x-wcu-request': '1', 'x-forwarded-for': '127.0.0.1' }, socket: { remoteAddress: '127.0.0.1' } })).status, 403, 'x-forwarded-for rejected');
  assert.equal((await invokeDirect({ method: 'GET', headers: { host: '127.0.0.1:9999', 'x-wcu-request': '1', forwarded: 'for=127.0.0.1' }, socket: { remoteAddress: '127.0.0.1' } })).status, 403, 'forwarded rejected');
  assert.equal((await invokeDirect({ method: 'GET', headers: { host: '127.0.0.1:9999' }, socket: { remoteAddress: '127.0.0.1' } })).status, 403, 'Missing x-wcu-request header');
  assert.equal((await invokeDirect({ method: 'GET', headers: { host: '127.0.0.1:9999', 'x-wcu-request': '1', 'sec-fetch-site': 'cross-site' }, socket: { remoteAddress: '127.0.0.1' } })).status, 403, 'Cross-site rejected');

  // Stopping verification must never upgrade history or cancel the wrong turn.
  const verification = turn => {
    const args = { sessionId: 'verify', source: 'chat_card', turn };
    const rec = store4.requestHandoff({ ...args, reason: 'confirm_choice' });
    const done = store4.handleAction({ ...args, op: 'complete', handoffId: rec.handoffId, revision: rec.revision });
    assert.equal(done.applied, true);
    return { ...args, op: 'stop_verify', handoffId: rec.handoffId, revision: store4.getSnapshot().current.revision };
  };
  const stopVerify = body => invokeDirect({ method: 'POST', body,
    headers: { host: '127.0.0.1:9999', 'x-wcu-request': '1' }, socket: { remoteAddress: '127.0.0.1' } });
  const unknown = verification(null);
  assert.equal((await stopVerify(unknown)).status, 409);
  assert.equal(store4.getSnapshot().state, 'resuming_verify');
  assert.equal(store4.completeVerification(unknown.handoffId, { sessionId: 'verify' }).applied, true);
  const previous = verification(4);
  assert.equal(store4.completeVerification(previous.handoffId, { sessionId: 'verify' }).applied, true);
  assert.equal((await stopVerify(previous)).status, 409);
  const current = verification(5);
  for (const patch of [previous, { turn: 4 }, { sessionId: 'other' }, { revision: current.revision - 1 }, { handoffId: undefined }]) {
    assert.equal((await stopVerify({ ...current, ...patch })).status, 409);
    assert.equal(store4.getSnapshot().state, 'resuming_verify');
  }
  assert.deepEqual(verificationStops, []);
  const pair = await Promise.all([stopVerify(current), stopVerify(current)]);
  assert.deepEqual(pair.map(r => r.status).sort(), [200, 409]);
  assert.deepEqual(verificationStops, [5]);
  assert.equal(store4.getSnapshot().state, 'idle');

  // 7b. Real HTTP server for GET, POST, and SSE stream.
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const getRes = await fetch(`${baseUrl}${HANDOFF_ROUTE}`, { headers: { 'x-wcu-request': '1' } });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get('cache-control'), 'no-store');
    const getJson = await getRes.json();
    assert.equal(getJson.ok, true);
    assert.equal(getJson.state, 'idle');

    // Open SSE stream and verify initial snapshot + live push on POST pause.
    const sseEvents = [];
    const sseReq = http.get(`${baseUrl}${HANDOFF_STREAM_ROUTE}`, { headers: { 'x-wcu-request': '1', accept: 'text/event-stream' } });
    const sseRes = await new Promise((resolve, reject) => {
      sseReq.once('response', resolve);
      sseReq.once('error', reject);
    });
    assert.equal(sseRes.statusCode, 200);
    assert.match(String(sseRes.headers['content-type']), /text\/event-stream/);
    assert.equal(sseRes.headers['cache-control'], 'no-store');

    let sseBuf = '';
    const waitForEvents = (count) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${count} SSE events; got ${sseEvents.length}`)), 3000);
        const check = () => {
          if (sseEvents.length >= count) {
            clearTimeout(timer);
            resolve();
          }
        };
        sseRes.on('data', (chunk) => {
          sseBuf += chunk.toString('utf8');
          const frames = sseBuf.split('\n\n');
          sseBuf = frames.pop();
          for (const frame of frames) {
            const dataLine = frame.split('\n').find((line) => line.startsWith('data: '));
            if (dataLine) sseEvents.push(JSON.parse(dataLine.slice(6)));
          }
          check();
        });
        check();
      });

    await waitForEvents(1);
    assert.equal(sseEvents[0].state, 'idle');

    // Trigger POST pause and confirm SSE receives live update.
    const postPause = await fetch(`${baseUrl}${HANDOFF_ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: JSON.stringify({ op: 'pause', sessionId: 'http-sess', source: 'chat_card', reason: 'manual' }),
    });
    assert.equal(postPause.status, 200);
    const pauseJson = await postPause.json();
    assert.equal(pauseJson.ok, true);
    assert.equal(pauseJson.handoff.state, 'paused_by_user');

    await waitForEvents(2);
    assert.equal(sseEvents[1].state, 'paused_by_user');
    assert.equal(sseEvents[1].privacyCurtain, true);

    sseReq.destroy();

    // Extra unexpected keys must be rejected with 400.
    const badExtra = await fetch(`${baseUrl}${HANDOFF_ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: JSON.stringify({ op: 'stop', handoffId: pauseJson.handoff.handoffId, injected: true }),
    });
    assert.equal(badExtra.status, 400);

    // Missing revision on POST complete must return 400 REVISION_REQUIRED.
    const noRevHttp = await fetch(`${baseUrl}${HANDOFF_ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: JSON.stringify({ op: 'complete', handoffId: pauseJson.handoff.handoffId, sessionId: 'http-sess', source: 'chat_card' }),
    });
    assert.equal(noRevHttp.status, 400);
    assert.equal((await noRevHttp.json()).error, 'REVISION_REQUIRED');

    // Cross-session or omitted sessionId on POST complete must return 403 HANDOFF_SESSION_MISMATCH.
    const crossSessHttp = await fetch(`${baseUrl}${HANDOFF_ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: JSON.stringify({ op: 'complete', handoffId: pauseJson.handoff.handoffId, revision: pauseJson.handoff.revision, sessionId: 'other-sess', source: 'chat_card' }),
    });
    assert.equal(crossSessHttp.status, 403);
    assert.equal((await crossSessHttp.json()).error, 'HANDOFF_SESSION_MISMATCH');

    const omitSessHttp = await fetch(`${baseUrl}${HANDOFF_ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: JSON.stringify({ op: 'complete', handoffId: pauseJson.handoff.handoffId, revision: pauseJson.handoff.revision, source: 'extension' }),
    });
    assert.equal(omitSessHttp.status, 403);
    assert.equal((await omitSessHttp.json()).error, 'HANDOFF_SESSION_MISMATCH');

    // Server-bound HTTP session (resolveSessionId) must reject forged body.sessionId with 403.
    const boundHandler = createHandoffHttpHandler(store4, { resolveSessionId: () => 'bound-other-sess' });
    const boundRes = await new Promise((resolve) => {
      const req = Object.assign(
        (async function* () {
          yield Buffer.from(JSON.stringify({
            op: 'complete',
            handoffId: pauseJson.handoff.handoffId,
            revision: pauseJson.handoff.revision,
            sessionId: 'http-sess', // forged client body!
            source: 'chat_card',
          }));
        })(),
        { method: 'POST', url: HANDOFF_ROUTE, headers: { host: '127.0.0.1:9999', 'x-wcu-request': '1' }, socket: { remoteAddress: '127.0.0.1' } },
      );
      const res = {
        status: 0,
        headers: {},
        writeHead(status, headers = {}) { this.status = status; this.headers = headers; },
        end(text = '') { resolve({ status: this.status, body: text ? JSON.parse(text) : null }); },
      };
      boundHandler(req, res);
    });
    assert.equal(boundRes.status, 403);
    assert.equal(boundRes.body.error, 'HANDOFF_SESSION_MISMATCH');

    // Stale revision on POST complete must return 409.
    const staleHttp = await fetch(`${baseUrl}${HANDOFF_ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: JSON.stringify({ op: 'complete', handoffId: pauseJson.handoff.handoffId, revision: 0, sessionId: 'http-sess', source: 'chat_card' }),
    });
    assert.equal(staleHttp.status, 409);

    // Unsupported method returns 405.
    const delRes = await fetch(`${baseUrl}${HANDOFF_ROUTE}`, { method: 'DELETE', headers: { 'x-wcu-request': '1' } });
    assert.equal(delRes.status, 405);

    // Clean stop over HTTP.
    const stopHttp = await fetch(`${baseUrl}${HANDOFF_ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: JSON.stringify({ op: 'stop', handoffId: pauseJson.handoff.handoffId, source: 'chat_card' }),
    });
    assert.equal(stopHttp.status, 200);
    assert.equal((await stopHttp.json()).stopped, true);
  } finally {
    store4.close();
    await new Promise((resolve) => server.close(resolve));
  }

  // Verify persisted handoff.json is readable JSON after close.
  const persisted = JSON.parse(await readFile(path.join(dir4, 'handoff.json'), 'utf8'));
  assert.equal(persisted.state, 'idle');
  assert.equal(persisted.privacyCurtain, false);

  // 8. Persistence across bridge/store restart & fail-closed corrupt handoff.json.
  const dir5 = path.join(root, 's5');
  const store5a = createHandoffStore({ controlDir: dir5 });
  const rec5a = store5a.requestHandoff({ sessionId: 'sess-persist', reason: 'captcha', riskLevel: 'high' });
  store5a.close();
  const store5b = createHandoffStore({ controlDir: dir5 });
  assert.equal(store5b.getSnapshot().state, 'awaiting_human');
  assert.equal(store5b.getSnapshot().privacyCurtain, true);
  assert.equal(store5b.getSnapshot().handoffId, rec5a.handoffId);
  assert.equal(store5b.getSnapshot().revision, rec5a.revision);
  store5b.close();

  const corruptDir = path.join(root, 'corrupt');
  await rm(corruptDir, { recursive: true, force: true });
  const storeCorrupt = createHandoffStore({ controlDir: corruptDir });
  storeCorrupt.close();
  await writeFile(path.join(corruptDir, 'handoff.json'), '{not-valid-json', 'utf8');
  const corruptCurtain = readPrivacyCurtain(corruptDir);
  assert.equal(corruptCurtain.privacyCurtain, true, 'Corrupt handoff.json must fail closed');
  assert.equal(corruptCurtain.error, 'WCU_PRIVACY_CURTAIN_ACTIVE');

  console.log(JSON.stringify({ passed: true, suite: 'handoff-store' }));
} finally {
  await rm(root, { recursive: true, force: true });
}
