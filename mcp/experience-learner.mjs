// Self-learning on the DSH side (自我学习). The tool server knows apps and
// calls (mcp/server.mjs); DSH knows turns. When a turn that used the computer
// ends, the notes it was shown are credited or debited by how it ended, and in
// automatic mode its record is kept. When a review is due, the next turn end
// asks that session's own model, once, to merge the records into notes: the
// same kind of small side request as the overlay summary
// (mcp/progress-summary.mjs), so no DSH scheduler is involved.
import { randomUUID } from 'node:crypto';
import { isDesktopTool } from './activity.mjs';
import { trustedRequest } from './diagnostics.mjs';
import * as learning from './experience.mjs';
import { syncLearnedIndex } from './learned-index.mjs';
import { overlayLocale, systemLocale } from './overlay-strings.mjs';
import { computeWorkflowContentDigest, computeWorkflowRevision, deleteCase, listCaseDetails, updateWorkflowMeta } from './test-cases.mjs';

const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;

export function isTrustedLocalExperienceRequest(request, { trustTransport = false } = {}) {
  if (!trustedRequest(request)) return false;
  const headers = request?.headers ?? {};
  const host = String(headers.host ?? '').trim();
  if (!host || !LOOPBACK_HOST_RE.test(host)) return false;
  if (headers['x-forwarded-for'] !== undefined || headers.forwarded !== undefined) return false;
  const remote = request?.socket?.remoteAddress ?? request?.connection?.remoteAddress;
  if (remote === undefined) return Boolean(trustTransport);
  return LOOPBACK_ADDRS.has(String(remote));
}

function exactKeys(obj, allowed) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  return Object.keys(obj).every((key) => allowed.includes(key));
}

export const EXPERIENCE_ROUTE = '/dsh-computer-use-win/api/experience';
export const REVIEW_TIMEOUT_MS = 120000;
export const REVIEW_MAX_TOKENS = 1500;
// A failed review is not retried at every turn end.
export const REVIEW_RETRY_MS = 3600 * 1000;

const routeOf = (session) => {
  try {
    const config = session?.requestHeader?.()?.config;
    return config?.provider && config?.model ? { provider: config.provider, model: config.model } : null;
  } catch {
    return null;
  }
};

// One request on the session's own route, without tools, screenshots, user
// prompts or the conversation: only the records and the current notes.
export async function reviewWithModel(ctx, route, input, signal, locale = 'zh', { canProceed } = {}) {
  const ensureAllowed = () => {
    signal.throwIfAborted();
    if (typeof canProceed === 'function' && !canProceed()) throw Error('The review was cancelled');
  };
  ensureAllowed();
  const llm = typeof ctx.get === 'function' ? ctx.get('llm') : ctx.llm;
  if (!llm?.prepareCall || !route?.provider || !route?.model) throw Error('The review model is unavailable');
  const call = await llm.prepareCall(
    { provider: route.provider, model: route.model, maxTokens: REVIEW_MAX_TOKENS },
    signal,
    (controls, model) => {
      const effort = model.reasoning?.efforts?.[0]?.id;
      return { ...controls, ...(effort === undefined ? {} : { reasoningEffort: effort }) };
    }
  );
  ensureAllowed();
  const options = {
    ...call.config,
    ...(route.sessionId ? { sessionId: route.sessionId } : {}),
    purpose: 'computer-use-learning',
    signal,
    system: learning.reviewSystemPrompt(locale),
    messages: [
      { id: randomUUID(), role: 'user', source: { kind: 'computer-use-learning' }, content: [{ type: 'text', text: input }] }
    ]
  };
  let text = '',
    finish;
  for await (const chunk of call.stream(options)) {
    ensureAllowed();
    if (chunk.type === 'text-delta') text = (text + String(chunk.text ?? '')).slice(0, 20000);
    if (chunk.type === 'finish') finish = chunk.reason?.kind;
  }
  ensureAllowed();
  if (!text.trim() || !['stop', 'max-tokens'].includes(finish)) throw Error('The review did not produce a usable answer');
  return text;
}

export function installLearner(
  ctx,
  { getSettings = () => ({}), getLocale = systemLocale, now = Date.now, review = reviewWithModel, timeoutMs = REVIEW_TIMEOUT_MS } = {}
) {
  const turns = new Map(),
    recentTurns = new Map(),
    finishing = new Set();
  const MAX_RECENT_TURNS = 16;
  const MAX_RECENT_RECORDS = 500;
  const MAX_SEEN_IDS = 2000;
  let lastRoute = null,
    reviewing = null,
    activeReviewController = null,
    startingReview = false,
    startPromise = null,
    lastTraceStamp = 0,
    traceStampSeeded = false,
    reconcileChain = Promise.resolve(),
    queued = false,
    closed = false;
  const mode = () => learning.learningMode(getSettings().learningMode);
  const frequency = () =>
    learning.LEARNING_FREQUENCIES.includes(getSettings().learningFrequency) ? getSettings().learningFrequency : 'weekly';
  const locale = () => {
    try {
      return overlayLocale(getLocale());
    } catch {
      return 'zh';
    }
  };
  const warn = (error) => {
    try {
      ctx.logger?.warn?.('dsh-computer-use-win: self-learning: %s', error?.message ?? error);
    } catch {}
  };

  // Only the turn's last result matters: a turn whose final computer-use
  // call failed did not end well, even when the model wrapped up politely.
  ctx.on(
    'tools/execute',
    async (exec, next) => {
      if (!isDesktopTool(exec.name) || mode() === 'off') return next();
      const session = exec.agent?.session;
      const turn = exec.agent?.phase?.kind === 'running' ? exec.agent.phase.turn : undefined;
      if (!session?.id || turn === undefined) return next();
      let entry = turns.get(session.id);
      if (!entry || entry.turn !== turn) {
        entry = { turn, startedAt: now(), failedLast: false };
        turns.set(session.id, entry);
        while (turns.size > 16) turns.delete(turns.keys().next().value);
      }
      try {
        const result = await next();
        entry.failedLast = result?.isError === true;
        return result;
      } catch (error) {
        entry.failedLast = true;
        throw error;
      }
    },
    { global: true }
  );

  ctx.on(
    'session/event',
    (session, event) => {
      if (event?.type !== 'turn/end') return;
      const entry = turns.get(session?.id);
      if (!entry || entry.turn !== event.data?.turn) return;
      turns.delete(session.id);
      const kind = event.data?.reason?.kind;
      const outcome = kind === 'aborted' ? 'stopped' : kind === 'error' || entry.failedLast ? 'failed' : 'done';
      const route = routeOf(session);
      if (route) lastRoute = { ...route, sessionId: session.id };
      const done = finish(session.id, entry, outcome)
        .catch(warn)
        .finally(() => finishing.delete(done));
      finishing.add(done);
    },
    { global: true }
  );

  function ingestTurnRecords(stateEntry, incoming) {
    if (!stateEntry || !Array.isArray(incoming) || !incoming.length) return;
    for (const record of incoming) {
      if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
      if (record.kind === 'shown' && record.app && Array.isArray(record.ids)) {
        for (const id of record.ids) {
          if (typeof id !== 'string' || !id) continue;
          const key = `${record.app}\0${id}`;
          if (stateEntry.creditedShown.has(key)) continue;
          let pending = stateEntry.pendingShown.get(record.app);
          if (!pending) {
            pending = new Set();
            stateEntry.pendingShown.set(record.app, pending);
          }
          pending.add(id);
        }
      } else if (record.kind === 'call') {
        if (typeof record.id === 'string' && record.id) {
          if (stateEntry.seenCallIds.has(record.id)) continue;
          stateEntry.seenCallIds.add(record.id);
          if (stateEntry.seenCallIds.size > MAX_SEEN_IDS) {
            stateEntry.seenCallIds.delete(stateEntry.seenCallIds.values().next().value);
          }
        }
        if (stateEntry.records.length >= MAX_RECENT_RECORDS) {
          const appCounts = new Map();
          for (const item of stateEntry.records) {
            if (item.app) appCounts.set(item.app, (appCounts.get(item.app) ?? 0) + 1);
          }
          let dropAt = 10;
          for (let i = 10; i < stateEntry.records.length - 1; i++) {
            const app = stateEntry.records[i].app;
            if (!app || (appCounts.get(app) ?? 0) > 1) {
              dropAt = i;
              break;
            }
          }
          stateEntry.records.splice(dropAt, 1);
        }
        stateEntry.records.push(record);
        if (stateEntry.allowAutoTrace) stateEntry.traceDirty = true;
      }
    }
  }

  async function flushTurnState(stateEntry) {
    if (!stateEntry) return;
    if (mode() !== 'off' && stateEntry.pendingShown.size) {
      for (const [appKey, idSet] of [...stateEntry.pendingShown.entries()]) {
        const ids = [...idSet].filter((id) => !stateEntry.creditedShown.has(`${appKey}\0${id}`));
        if (!ids.length) {
          stateEntry.pendingShown.delete(appKey);
          continue;
        }
        try {
          await learning.recordOutcome(appKey, ids, stateEntry.outcome, { at: stateEntry.at });
          for (const id of ids) {
            stateEntry.creditedShown.add(`${appKey}\0${id}`);
            idSet.delete(id);
          }
          if (!idSet.size) stateEntry.pendingShown.delete(appKey);
        } catch (error) {
          warn(error);
        }
      }
    }
    if (!stateEntry.traceDirty || !stateEntry.allowAutoTrace || mode() !== 'auto' || closed) return;
    if (!traceStampSeeded) {
      traceStampSeeded = true;
      try {
        const state = await learning.readLearningState();
        if (state.reviewedUntil > lastTraceStamp) lastTraceStamp = state.reviewedUntil;
      } catch {}
    }
    const nextAt = Math.max(now(), stateEntry.at, (stateEntry.traceAt ?? 0) + 1, lastTraceStamp + 1);
    const trace = learning.buildTrace({
      records: stateEntry.records,
      outcome: stateEntry.outcome,
      at: nextAt,
      turn: stateEntry.turnKey
    });
    if (!trace) {
      stateEntry.traceDirty = false;
      return;
    }
    try {
      await learning.appendTrace(trace);
      lastTraceStamp = Math.max(lastTraceStamp, trace.at);
      stateEntry.traceAt = trace.at;
      stateEntry.traceDirty = false;
    } catch (error) {
      warn(error);
    }
  }

  function abortReviewIfInactive() {
    if (activeReviewController && (closed || mode() !== 'auto')) activeReviewController.abort();
  }

  function pruneRecentTurns() {
    while (recentTurns.size > MAX_RECENT_TURNS) {
      let evictKey = null;
      for (const [key, item] of recentTurns) {
        if (!item.traceDirty && !item.pendingShown.size) {
          evictKey = key;
          break;
        }
      }
      if (evictKey !== null) recentTurns.delete(evictKey);
      else if (recentTurns.size > MAX_RECENT_TURNS * 2) recentTurns.delete(recentTurns.keys().next().value);
      else break;
    }
  }

  function reconcileChannel({ currentQuery = null, currentState = null } = {}) {
    const run = reconcileChain.then(async () => {
      abortReviewIfInactive();
      const priorStates = [...recentTurns.values()].filter((item) => item !== currentState);
      if (currentState) {
        recentTurns.delete(currentState.turnKey);
        recentTurns.set(currentState.turnKey, currentState);
      }
      const queries = [];
      const states = [];
      if (currentQuery && currentState) {
        queries.push(currentQuery);
        states.push(currentState);
      }
      for (const item of priorStates) {
        queries.push({ turn: item.turnKey, since: item.startedAt, until: item.at, lateWindow: true });
        states.push(item);
      }
      if (queries.length) {
        try {
          const batches = await learning.takeChannelBatch(queries);
          for (let i = 0; i < states.length; i++) {
            if (batches[i]?.length) ingestTurnRecords(states[i], batches[i]);
          }
        } catch (error) {
          warn(error);
        }
      }
      const flushOrder = currentState ? [...priorStates, currentState] : priorStates;
      for (const item of flushOrder) {
        if (item.traceDirty || item.pendingShown.size) await flushTurnState(item);
      }
      // Prune only AFTER ingest and flush so any dirty/failed entry remains
      // reachable in recentTurns for retry on the next turn or review.
      pruneRecentTurns();
    });
    reconcileChain = run.catch(() => {});
    return run;
  }

  async function finish(sessionId, entry, outcome) {
    const endAt = now();
    const turnKey = `${sessionId}:${entry.turn}`;
    const currentState = {
      turnKey,
      startedAt: entry.startedAt,
      outcome,
      at: endAt,
      traceAt: null,
      allowAutoTrace: mode() === 'auto',
      creditedShown: new Set(),
      pendingShown: new Map(),
      seenCallIds: new Set(),
      records: [],
      traceDirty: false
    };
    await reconcileChannel({
      currentQuery: { turn: turnKey, since: entry.startedAt, until: endAt },
      currentState
    });
    if (mode() !== 'auto' || closed) return;
    await startReview(false, { skipReconcile: true });
  }

  // Starts a review when one is due (or asked for), in the background.
  function startReview(force, { skipReconcile = false } = {}) {
    abortReviewIfInactive();
    if (closed) return Promise.resolve({ started: false, reason: 'closed' });
    if (mode() !== 'auto') return Promise.resolve({ started: false, reason: 'notAuto' });
    if (reviewing || startingReview) return Promise.resolve({ started: false, reason: 'running' });
    startingReview = true;
    let run;
    run = (async () => {
      try {
        if (!skipReconcile && recentTurns.size && !closed) await reconcileChannel().catch(warn);
        if (closed) return { started: false, reason: 'closed' };
        if (mode() !== 'auto') return { started: false, reason: 'notAuto' };
        const state = await learning.readLearningState();
        const traces = await learning.readTraces();
        if (closed) return { started: false, reason: 'closed' };
        if (mode() !== 'auto') return { started: false, reason: 'notAuto' };
        traceStampSeeded = true;
        for (const trace of traces) {
          if (trace.at > lastTraceStamp) lastTraceStamp = trace.at;
        }
        if (state.reviewedUntil > lastTraceStamp) lastTraceStamp = state.reviewedUntil;
        const pending = learning.pendingTraces(traces, state.reviewedUntil);
        if (!pending.length) {
          queued = false;
          return { started: false, reason: 'nothingNew' };
        }
        if (!force && !queued) {
          if (state.retryAfter && now() < state.retryAfter) return { started: false, reason: 'retryLater' };
          if (!learning.reviewDue({ frequency: frequency(), lastRun: state.lastRun, pending: pending.length, now: now() }))
            return { started: false, reason: 'notDue' };
        }
        // Asked from the settings page before any turn this run: the next turn
        // end, which brings a model route, runs it.
        if (!lastRoute) {
          queued = true;
          return { started: false, reason: 'nextTurn' };
        }
        queued = false;
        const job = runReview(pending, lastRoute, state)
          .catch(warn)
          .finally(() => {
            if (reviewing === job) reviewing = null;
          });
        reviewing = job;
        return { started: true, runs: pending.length };
      } finally {
        startingReview = false;
        if (startPromise === run) startPromise = null;
      }
    })();
    startPromise = run;
    return run;
  }

  async function runReview(pending, route, state) {
    if (closed || mode() !== 'auto') return null;
    const controller = new AbortController();
    activeReviewController = controller;
    const canProceed = () => {
      if (closed || mode() !== 'auto' || activeReviewController !== controller) {
        controller.abort();
        return false;
      }
      return true;
    };
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const stored = await learning.listApps();
      if (!canProceed()) return null;
      const labels = Object.assign({}, ...pending.map((trace) => trace.labels ?? {}));
      const keys = [...new Set(pending.flatMap((trace) => trace.apps))];
      const apps = keys.map(
        (key) =>
          stored.find((app) => app.key === key) ?? {
            key,
            label: labels[key] ?? key.slice(4),
            kind: key.startsWith('web:') ? 'site' : 'window',
            notes: []
          }
      );
      if (!canProceed()) return null;
      const text = await review(ctx, route, learning.reviewInput(pending, apps), controller.signal, locale(), { canProceed });
      if (!canProceed()) return null;
      const { notes, retire } = learning.parseReview(text, { apps, keys });
      let added = 0;
      for (const note of notes) {
        const app = apps.find((item) => item.key === note.app);
        try {
          await learning.saveNote(app, { text: note.text, kind: note.kind, source: 'auto' });
          added++;
        } catch (error) {
          warn(error);
        }
      }
      for (const id of retire) {
        const app = apps.find((item) => item.notes.some((note) => note.id === id));
        if (app) await learning.setNoteOff(app.key, id, true);
      }
      const result = { at: now(), runs: pending.length, added, retired: retire.length };
      await learning.writeLearningState({
        lastRun: now(),
        reviewedUntil: Math.max(state.reviewedUntil, ...pending.map((trace) => trace.at)),
        lastResult: result
      });
      return result;
    } catch (error) {
      if (closed || mode() !== 'auto') return null;
      await learning.writeLearningState({
        ...state,
        retryAfter: now() + REVIEW_RETRY_MS,
        lastResult: { at: now(), error: String(error?.message ?? error).slice(0, 200) }
      });
      throw error;
    } finally {
      clearTimeout(timer);
      if (activeReviewController === controller) activeReviewController = null;
    }
  }

  async function status() {
    const [apps, state, traces, { cases }] = await Promise.all([
      learning.listApps(),
      learning.readLearningState(),
      learning.readTraces(),
      listCaseDetails().catch(() => ({ cases: [] }))
    ]);
    const pending = learning.pendingTraces(traces, state.reviewedUntil).length;
    const workflows = cases.map((def) => {
      const origin = def.version === 2 ? String(def.target?.origin ?? '') : '';
      const site = origin && origin !== 'file://' ? learning.appForUrl(origin) : null;
      return {
        name: def.name,
        version: def.version,
        digest: computeWorkflowContentDigest(def),
        revision: computeWorkflowRevision(def),
        appKey: def.version === 2 ? (site?.key ?? '') : String(def.appKey ?? ''),
        appLabel: def.version === 2 ? (site?.label || origin || '') : String(def.appLabel ?? ''),
        origin,
        description: String(def.description ?? ''),
        stepCount: Array.isArray(def.steps) ? def.steps.length : 0,
        aliases: Array.isArray(def.aliases) ? def.aliases : [],
        disabled: def.disabled === true,
        needsRecheck: def.needsRecheck === true,
        lastFailureReason: String(def.lastFailureReason ?? ''),
        lastSuccessAt: String(def.lastSuccessAt ?? ''),
        hasRiskySteps: def.hasRiskySteps === true
      };
    });
    return {
      ok: true,
      mode: mode(),
      frequency: frequency(),
      notes: apps.reduce((sum, app) => sum + app.notes.length, 0),
      apps: apps.map((app) => ({
        key: app.key,
        label: app.label,
        kind: app.kind,
        notes: app.notes.map(({ id, text, kind, source, shown, wins, losses, off }) => ({
          id,
          text,
          kind,
          source,
          shown,
          wins,
          losses,
          off
        }))
      })),
      workflows,
      workflowCount: workflows.length,
      pending,
      lastRun: state.lastRun || null,
      lastResult: state.lastResult,
      reviewing: Boolean(reviewing),
      queued
    };
  }

  ctx.effect?.(() => () => {
    closed = true;
    activeReviewController?.abort();
    turns.clear();
    recentTurns.clear();
  });

  return {
    status: () => {
      abortReviewIfInactive();
      return status();
    },
    // From the settings page: review now, or at the next turn end when no
    // model route is known yet.
    reviewNow: () => {
      abortReviewIfInactive();
      return mode() === 'auto' ? startReview(true) : Promise.resolve({ started: false, reason: 'notAuto' });
    },
    // Resolves when finished turns and a running review are written.
    async settled() {
      while (finishing.size || startPromise || reviewing) {
        if (finishing.size) await Promise.allSettled([...finishing]);
        if (startPromise) await startPromise.catch(() => {});
        await reconcileChain;
        if (reviewing) await reviewing;
      }
      await reconcileChain;
    }
  };
}

async function readJson(request, limit = 8192) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw Error('Request too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

// The settings page: GET lists notes, saved workflows and review state; POST
// updates notes or workflow metadata (never executable workflow steps) or
// triggers a learning review.
export function createExperienceHandler(learner, { trustTransport = false } = {}) {
  return async (request, response) => {
    const send = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify(body));
    };
    if (!isTrustedLocalExperienceRequest(request, { trustTransport })) return send(403, { ok: false, error: 'FORBIDDEN' });
    try {
      if (request.method === 'GET') return send(200, await learner.status());
      if (request.method !== 'POST') return send(405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
      const body = await readJson(request);
      if (!body || typeof body !== 'object' || Array.isArray(body)) return send(400, { ok: false, error: 'INVALID_BODY' });
      if (body.op === 'delete') {
        if (!exactKeys(body, ['op', 'id', 'key']) || typeof body.id !== 'string' || (body.key !== undefined && typeof body.key !== 'string')) {
          return send(400, { ok: false, error: 'INVALID_EXPERIENCE' });
        }
        const deleted = Boolean(await learning.forgetNote(body.id, body.key));
        if (deleted) await syncLearnedIndex().catch(() => {});
        return send(200, { ok: deleted });
      }
      if (body.op === 'switch') {
        if (!exactKeys(body, ['op', 'key', 'id', 'off']) || typeof body.key !== 'string' || typeof body.id !== 'string' || typeof body.off !== 'boolean') {
          return send(400, { ok: false, error: 'INVALID_EXPERIENCE' });
        }
        const changed = await learning.setNoteOff(body.key, body.id, body.off);
        if (changed) await syncLearnedIndex().catch(() => {});
        return send(200, { ok: changed });
      }
      if (body.op === 'review') {
        if (!exactKeys(body, ['op'])) return send(400, { ok: false, error: 'INVALID_BODY' });
        return send(200, { ok: true, ...(await learner.reviewNow()) });
      }
      if (body.op === 'workflow-switch') {
        if (!exactKeys(body, ['op', 'name', 'disabled', 'revision', 'digest']) ||
            typeof body.name !== 'string' || typeof body.disabled !== 'boolean' ||
            typeof body.revision !== 'string' || !body.revision || typeof body.digest !== 'string' || !body.digest) {
          return send(400, { ok: false, error: 'INVALID_TEST_CASE' });
        }
        await updateWorkflowMeta(body.name, {
          disabled: body.disabled,
          expectedRevision: body.revision,
          expectedDigest: body.digest,
          requireExpectedVersion: true
        });
        await syncLearnedIndex().catch(() => {});
        return send(200, { ok: true });
      }
      if (body.op === 'workflow-alias') {
        if (!exactKeys(body, ['op', 'name', 'aliases', 'revision', 'digest']) ||
            typeof body.name !== 'string' || !Array.isArray(body.aliases) ||
            typeof body.revision !== 'string' || !body.revision || typeof body.digest !== 'string' || !body.digest) {
          return send(400, { ok: false, error: 'INVALID_TEST_CASE' });
        }
        await updateWorkflowMeta(body.name, {
          aliases: body.aliases,
          expectedRevision: body.revision,
          expectedDigest: body.digest,
          requireExpectedVersion: true
        });
        await syncLearnedIndex().catch(() => {});
        return send(200, { ok: true });
      }
      if (body.op === 'workflow-recheck') {
        if (!exactKeys(body, ['op', 'name', 'revision', 'digest']) ||
            typeof body.name !== 'string' ||
            typeof body.revision !== 'string' || !body.revision || typeof body.digest !== 'string' || !body.digest) {
          return send(400, { ok: false, error: 'INVALID_TEST_CASE' });
        }
        await updateWorkflowMeta(body.name, {
          needsRecheck: false,
          expectedRevision: body.revision,
          expectedDigest: body.digest,
          requireExpectedVersion: true
        });
        await syncLearnedIndex().catch(() => {});
        return send(200, { ok: true });
      }
      if (body.op === 'workflow-delete') {
        if (!exactKeys(body, ['op', 'name', 'revision', 'digest']) ||
            typeof body.name !== 'string' ||
            typeof body.revision !== 'string' || !body.revision || typeof body.digest !== 'string' || !body.digest) {
          return send(400, { ok: false, error: 'INVALID_TEST_CASE' });
        }
        const removed = await deleteCase(body.name, {
          expectedRevision: body.revision,
          expectedDigest: body.digest,
          requireExpectedVersion: true
        });
        if (removed) await syncLearnedIndex().catch(() => {});
        return send(200, { ok: removed });
      }
      return send(400, { ok: false, error: 'UNSUPPORTED_OP' });
    } catch (error) {
      const raw = String(error?.message ?? error);
      const code = /^[A-Z][A-Z0-9_]+/.exec(raw)?.[0] || (/SyntaxError|Request too large/i.test(raw) ? 'INVALID_BODY' : 'INTERNAL_ERROR');
      if (code === 'INVALID_TEST_CASE' || code === 'INVALID_EXPERIENCE' || code === 'INVALID_BODY') {
        return send(400, { ok: false, error: code });
      }
      if (code === 'TEST_CASE_NOT_FOUND') return send(404, { ok: false, error: code });
      if (code === 'WORKFLOW_CONFLICT') return send(409, { ok: false, error: code });
      return send(500, { ok: false, error: 'INTERNAL_ERROR' });
    }
  };
}
