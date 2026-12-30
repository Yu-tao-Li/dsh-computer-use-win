// Self-learning (自我学习): the note store, the server's batch experience and
// note display, automatic records without typed text, and the adapter's turn
// accounting and review through a stand-in model.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import cluster from 'node:cluster';
import { once } from 'node:events';
import fs, { existsSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import fsp, { mkdir, mkdtemp, readFile, unlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { McpTestClient } from './mcp-test-client.mjs';
import { signTraceScope } from '../mcp/policy.mjs';

if (process.argv[2] === '--cluster-helper') {
  const [, , , clusterDir] = process.argv;
  process.env.WCU_EXPERIENCE_DIR = clusterDir;
  if (cluster.isPrimary) {
    cluster.setupPrimary({ exec: import.meta.filename, args: ['--cluster-helper', clusterDir], silent: true });
    const wA = cluster.fork({ WCU_CLUSTER_ROLE: 'A' });
    const [aMsg] = await once(wA, 'message');
    assert.equal(aMsg, 'held');
    const wB = cluster.fork({ WCU_CLUSTER_ROLE: 'B' });
    const [bMsg] = await once(wB, 'message');
    wA.send('go');
    await Promise.all([once(wA, 'exit'), once(wB, 'exit')]);
    process.send?.({ aMsg, bMsg });
    process.exit(0);
  } else {
    const helperLearning = await import('../mcp/experience.mjs');
    const targetFile = path.join(clusterDir, 'calls.jsonl');
    try {
      await helperLearning.withLock(targetFile, async () => {
        process.send?.('held');
        if (process.env.WCU_CLUSTER_ROLE === 'A') await once(process, 'message');
      });
      process.exit(0);
    } catch (error) {
      process.send?.('error:' + (error?.code || error?.message || error));
      process.exit(2);
    }
  }
}

if (process.argv[2] === '--lock-helper') {
  const [, , , mode, helperDir, extra, appImage] = process.argv;
  process.env.WCU_EXPERIENCE_DIR = helperDir;
  const helperLearning = await import('../mcp/experience.mjs');
  const targetFile = path.join(helperDir, 'calls.jsonl');
  try {
    if (mode === 'saveNote') {
      const app = helperLearning.appForImage(appImage || 'RaceApp.exe');
      const res = await helperLearning.saveNote(app, { text: extra || `Note-${process.pid}` });
      process.send?.({ ok: true, id: res.note.id, text: res.note.text });
      process.exit(0);
    }
    if (mode === 'stallSave') {
      // Simulate a live writer whose event loop freezes for 3.5 s right before
      // atomic rename (longer than LOCK_WAIT_MS = 3 s). Kernel pipe lock must
      // never be stolen by a concurrent writer during the stall.
      const origRename = fsp.rename;
      let stalled = false;
      fsp.rename = async (a, b, ...rest) => {
        if (!stalled && String(b).endsWith('.json')) {
          stalled = true;
          await new Promise((resolve) => process.send('before-rename', resolve));
          const until = Date.now() + 3500;
          while (Date.now() < until) { /* intentional synchronous event-loop stall */ }
        }
        return origRename(a, b, ...rest);
      };
      syncBuiltinESMExports();
      const app = helperLearning.appForImage(appImage || 'StallApp.exe');
      const res = await helperLearning.saveNote(app, { text: extra || 'Writer A' });
      process.send?.({ ok: true, text: res.note.text });
      process.exit(0);
    }
    await helperLearning.withLock(targetFile, async () => {
      process.send('held');
      await once(process, 'message');
      if (mode === 'abrupt') process.exit(0);
    });
    process.send?.('done');
    process.exit(0);
  } catch (error) {
    process.send?.('error:' + (error?.code || error?.message || error));
    process.exit(2);
  }
}

const dir = await mkdtemp(path.join(os.tmpdir(), 'wcu-experience-'));
process.env.WCU_EXPERIENCE_DIR = path.join(dir, 'store');
const learning = await import('../mcp/experience.mjs');
const { installLearner, createExperienceHandler } = await import('../mcp/experience-learner.mjs');
const report = {};

// --- 1. Store --------------------------------------------------------------
const notepad = learning.appForImage('C:\\Windows\\System32\\Notepad.exe');
assert.deepEqual(notepad, { key: 'win:notepad', label: 'Notepad', kind: 'window' });
assert.equal(learning.appForUrl('https://www.github.com/a/b?q=1').key, 'web:github.com');
assert.equal(learning.appForUrl('http://127.0.0.1:8123/x').key, 'web:127.0.0.1:8123');
assert.equal(learning.appForUrl('file:///C:/x.html'), null);
assert.equal(learning.appForUrl('about:blank'), null);

const first = await learning.saveNote(notepad, { text: '  菜单项用 invoke，\n不要用坐标点击。 ' });
assert.equal(first.note.text, '菜单项用 invoke， 不要用坐标点击。');
assert.equal(first.note.source, 'user');
const again = await learning.saveNote(notepad, { text: '菜单项用 invoke， 不要用坐标点击。', kind: 'do' });
assert.equal(again.existed, true);
assert.equal(again.note.id, first.note.id);
await assert.rejects(learning.saveNote(notepad, { text: 'x'.repeat(201) }), /INVALID_EXPERIENCE/);
await assert.rejects(learning.saveNote(notepad, { text: '' }), /INVALID_EXPERIENCE/);
const avoid = await learning.saveNote(notepad, { text: '另存为对话框里别用 type_text 输入路径。', kind: 'avoid' });
const auto = await learning.saveNote(notepad, { text: '保存后标题栏的星号会消失。', source: 'auto' });

// Shown with an observation: user notes first (newest first on a tie), avoid
// notes say so, three at most.
let shown = learning.notesForModel(await learning.readApp(notepad.key));
assert.equal(shown.block.app, 'Notepad');
assert.deepEqual(shown.block.notes, ['Avoid: 另存为对话框里别用 type_text 输入路径。', '菜单项用 invoke， 不要用坐标点击。', '保存后标题栏的星号会消失。']);
assert.equal(shown.notes.length, 3);

// Outcomes: a user stop is a neutral interruption (does not count as a loss or
// turn a note off); three failed turns in a row turn an automatic note off.
await learning.recordOutcome(notepad.key, [auto.note.id], 'stopped');
await learning.recordOutcome(notepad.key, [auto.note.id], 'failed');
await learning.recordOutcome(notepad.key, [auto.note.id], 'failed');
let stored = (await learning.readApp(notepad.key)).notes.find((note) => note.id === auto.note.id);
assert.deepEqual([stored.shown, stored.losses, stored.streak, stored.off], [3, 2, 2, false]);
await learning.recordOutcome(notepad.key, [auto.note.id], 'failed');
stored = (await learning.readApp(notepad.key)).notes.find((note) => note.id === auto.note.id);
assert.equal(stored.off, true);
shown = learning.notesForModel(await learning.readApp(notepad.key));
assert.ok(!shown.notes.some((note) => note.id === auto.note.id));
await learning.recordOutcome(notepad.key, [first.note.id], 'done');
assert.equal((await learning.readApp(notepad.key)).notes.find((note) => note.id === first.note.id).wins, 1);
// Saying it again turns it back on.
await learning.saveNote(notepad, { text: '保存后标题栏的星号会消失。', source: 'auto' });
assert.equal((await learning.readApp(notepad.key)).notes.find((note) => note.id === auto.note.id).off, false);

// Saving more notes does not evict earlier ones or grow the normal prompt.
const crowded = learning.appForImage('crowded.exe');
for (let i = 0; i < 11; i++) await learning.saveNote(crowded, { text: 'user note ' + i });
await learning.saveNote(crowded, { text: 'automatic note', source: 'auto' });
await learning.saveNote(crowded, { text: 'user note 11' });
await learning.saveNote(crowded, { text: 'user note 12' });
await learning.saveNote(crowded, { text: 'USER NOTE 12' });
const storedApp = await learning.readApp(crowded.key);
assert.equal(storedApp.notes.length, 14);
assert.ok(storedApp.notes.some((note) => note.text === 'automatic note'));
assert.equal(learning.notesForModel(storedApp).notes.length, 3);
assert.equal(await learning.forgetNote(storedApp.notes[0].id), 'crowded');
assert.equal((await learning.readApp(crowded.key)).notes.length, 13);
{
  const notes = Array.from({ length: 80 }, (_, i) => ({
    ...storedApp.notes[0], id: 'note' + i, text: '窗口提示'.repeat(45) + i, needsRecheck: i === 79
  }));
  const runs = [{ at: 10, apps: [crowded.key], outcome: 'done', steps: [{ tool: 'recent_action' }] }];
  const review = learning.reviewInput(runs, [{ ...storedApp, notes }]);
  assert.ok(review.length <= 14000);
  assert.match(review, /recent_action/);
  assert.match(review, /\[note79\]/);
  assert.match(review, /68 additional notes omitted/);
}
assert.equal(await learning.forgetNote('deadbeef'), null);

// A damaged file is set aside, not lost.
const site = learning.appForUrl('https://example.com/');
await learning.saveNote(site, { text: 'Search with the top box.' });
const { readdir } = await import('node:fs/promises');
const siteFile = (await readdir(path.join(dir, 'store', 'apps'))).find((name) => name.startsWith('web-example.com-'));
await writeFile(path.join(dir, 'store', 'apps', siteFile), '{broken', 'utf8');
assert.equal(await learning.readApp(site.key), null);
await learning.saveNote(site, { text: 'Search with the top box.' });
assert.ok((await readdir(path.join(dir, 'store', 'apps'))).some((name) => name.startsWith(siteFile + '.damaged-')));
report.store = true;

// --- 2. Channel, records, review helpers ------------------------------------
await learning.appendChannel({ at: 1000, kind: 'shown', turn: 's:1', app: notepad.key, ids: [first.note.id] });
await learning.appendChannel({ at: 1001, kind: 'call', turn: 's:2', app: notepad.key, tool: 'find' });
await learning.appendChannel({ at: 5000, kind: 'call', app: notepad.key, tool: 'invoke' });
assert.deepEqual((await learning.takeChannel({ turn: 's:1', since: 900, until: 1100 })).map((r) => r.kind), ['shown']);
assert.deepEqual((await learning.takeChannel({ turn: 's:9', since: 4000, until: 6000 })).map((r) => r.tool), ['invoke']);
assert.deepEqual((await learning.takeChannel({ turn: 's:2', since: 0, until: 2000 })).map((r) => r.tool), ['find']);

// Concurrent in-process channel appends must serialize in FIFO order without dropping records,
// and an error inside withLock must not wedge queued callers.
await Promise.all(
  Array.from({ length: 20 }, (_, seq) =>
    learning.appendChannel({ at: 6000 + seq, kind: 'call', turn: 's:fifo', app: notepad.key, tool: 'step_' + seq })
  )
);
assert.deepEqual(
  (await learning.takeChannel({ turn: 's:fifo', since: 5000, until: 7000 })).map((r) => r.tool),
  Array.from({ length: 20 }, (_, seq) => 'step_' + seq)
);
const lockTarget = path.join(dir, 'store', 'lock-recovery.json');
const [failedLock, recoveredLock] = await Promise.allSettled([
  learning.withLock(lockTarget, async () => {
    throw new Error('BOOM');
  }),
  learning.withLock(lockTarget, async () => 'ok')
]);
assert.equal(failedLock.status, 'rejected');
assert.equal(recoveredLock.status, 'fulfilled');
assert.equal(recoveredLock.value, 'ok');
await assert.rejects(learning.withLock(null, async () => 'x'), TypeError);

// Batch append skips unserializable records without dropping siblings, and
// createChannelWriter isolates failing records and bounds drain() on hangs.
const writtenBatch = await learning.appendChannelBatch([
  { at: 7001, kind: 'call', turn: 's:batch-iso', app: notepad.key, tool: 'first_ok' },
  { at: 7002, kind: 'call', turn: 's:batch-iso', app: notepad.key, bad: 1n },
  { at: 7003, kind: 'call', turn: 's:batch-iso', app: notepad.key, tool: 'second_ok' }
]);
assert.equal(writtenBatch, 2);
assert.deepEqual(
  (await learning.takeChannel({ turn: 's:batch-iso', since: 6900, until: 7100 })).map((r) => r.tool),
  ['first_ok', 'second_ok']
);
const delivered = [];
let releaseGate;
const gate = new Promise((resolve) => {
  releaseGate = resolve;
});
let batchCalls = 0;
const writer = learning.createChannelWriter({
  pid: 4242,
  async appendBatch(records) {
    batchCalls++;
    if (batchCalls === 1) await gate;
    if (records.some((r) => r.poison)) throw new Error('INJECTED_WRITE_FAILURE');
    delivered.push(...records);
  }
});
const pFirst = writer.enqueue([{ kind: 'call', tool: 'first' }]);
const pSecond = writer.enqueue([{ kind: 'call', tool: 'poison_item', poison: true }, { kind: 'call', tool: 'sibling_ok' }]);
const pThird = writer.enqueue([{ kind: 'call', tool: 'after_poison' }]);
releaseGate();
await Promise.all([pFirst, pSecond, pThird]);
await writer.drain(1000);
assert.deepEqual(
  delivered.map((r) => r.tool),
  ['first', 'sibling_ok', 'after_poison']
);
assert.equal(new Set(delivered.map((r) => r.id)).size, 3);
assert.ok(delivered.every((r) => /^4242:\d+$/.test(r.id)));
const hangingWriter = learning.createChannelWriter({
  async appendBatch() {
    await new Promise(() => {});
  }
});
void hangingWriter.enqueue([{ kind: 'call', tool: 'stuck' }]);
const drainStart = Date.now();
await hangingWriter.drain(80);
assert.ok(Date.now() - drainStart < 1000, 'drain must stop at timeout when a write hangs');

assert.equal(learning.controlLabel({ controlType: 'Button', query: '保存' }), 'Button "保存"');
assert.equal(learning.controlLabel({ query: 'x'.repeat(41) }), undefined);
assert.equal(learning.errorCode('Error: TOOL_DISABLED_IN_SETTINGS: off'), 'TOOL_DISABLED_IN_SETTINGS');
assert.equal(learning.errorCode('something odd'), 'error');
const trace = learning.buildTrace({
  outcome: 'failed',
  at: 10,
  records: [
    { kind: 'shown', app: notepad.key, ids: [] },
    { kind: 'call', app: notepad.key, label: 'Notepad', tool: 'find', control: 'Edit "文件名"', found: 0, ok: true },
    { kind: 'call', app: notepad.key, label: 'Notepad', tool: 'set_value', ok: false, error: 'ELEMENT_NOT_FOUND' }
  ]
});
assert.deepEqual(trace.apps, [notepad.key]);
assert.equal(trace.labels[notepad.key], 'Notepad');
assert.equal(trace.steps.length, 2);
assert.equal(learning.buildTrace({ outcome: 'done', records: [{ kind: 'shown' }] }), null);

const DAY = 86400000;
assert.equal(learning.reviewDue({ frequency: 'weekly', lastRun: 0, pending: 4, now: DAY }), false);
assert.equal(learning.reviewDue({ frequency: 'weekly', lastRun: 0, pending: 5, now: DAY }), true);
assert.equal(learning.reviewDue({ frequency: 'weekly', lastRun: DAY, pending: 9, now: 7 * DAY }), false);
assert.equal(learning.reviewDue({ frequency: 'daily', lastRun: DAY, pending: 5, now: 2 * DAY }), true);
assert.equal(learning.reviewDue({ frequency: 'tasks20', lastRun: 0, pending: 19, now: 99 * DAY }), false);
assert.equal(learning.reviewDue({ frequency: 'tasks20', lastRun: 0, pending: 20, now: 0 }), true);

const apps = [await learning.readApp(notepad.key)];
const parsed = learning.parseReview(
  '```json\n' +
    JSON.stringify({
      notes: [
        { app: notepad.key, kind: 'do', text: '文件名框用 set_value 填写。' },
        { app: notepad.key, kind: 'maybe', text: 'bad kind' },
        { app: 'win:other', kind: 'do', text: 'unknown app' },
        { app: notepad.key, kind: 'do', text: '菜单项用 invoke， 不要用坐标点击。' },
        { app: notepad.key, kind: 'avoid', text: 'y'.repeat(201) },
        { app: notepad.key, kind: 'do', text: 'two' },
        { app: notepad.key, kind: 'do', text: 'three' },
        { app: notepad.key, kind: 'do', text: 'four' }
      ],
      retire: [auto.note.id, first.note.id, 'ffffffff']
    }) +
    '\n```',
  { apps, keys: [notepad.key] }
);
assert.deepEqual(parsed.notes.map((note) => note.text), ['文件名框用 set_value 填写。', 'two', 'three']);
assert.deepEqual(parsed.retire, [auto.note.id]);
assert.throws(() => learning.parseReview('no json here', { apps, keys: [] }));
const input = learning.reviewInput([trace], apps);
assert.ok(input.includes('App win:notepad') && input.includes('set_value FAILED ELEMENT_NOT_FOUND'));
for (const [method, option] of [
  ['sendinput-unicode', 'sendinput'], ['clipboard-paste', 'clipboard'],
  ['postmessage-wmchar', 'background'], ['background:EM_REPLACESEL', 'auto'],
]) {
  const typed = learning.buildTrace({ outcome: 'done', records: [
    { kind: 'call', tool: 'type_text', app: notepad.key, surface: 'desktop', method, ok: true },
  ] });
  const prompt = learning.reviewInput([typed], apps);
  assert.ok(prompt.includes('type_text via ' + option));
  assert.ok(!prompt.includes('via ' + method));
  assert.equal(typed.steps[0].method, method);
}
const other = learning.buildTrace({ outcome: 'done', records: [
  { kind: 'call', tool: 'click', app: notepad.key, method: 'sendinput-unicode', ok: true },
] });
assert.ok(learning.reviewInput([other], apps).includes('click via sendinput-unicode'));
report.helpers = true;

// --- 3. Adapter: turn accounting and the review ------------------------------
function fakeCtx(llm) {
  const handlers = {};
  return {
    handlers,
    on(name, fn) {
      (handlers[name] ??= []).push(fn);
    },
    get: (name) => (name === 'llm' ? llm : undefined),
    logger: { warn() {} },
    effect() {}
  };
}
const session = (id) => ({ id, requestHeader: () => ({ config: { provider: 'test', model: 'm1' } }) });
async function useComputer(ctx, id, turn, isError = false) {
  const exec = { name: 'windows_computer_use_find', arguments: {}, agent: { session: session(id), phase: { kind: 'running', turn } } };
  for (const handler of ctx.handlers['tools/execute']) await handler(exec, async () => ({ isError }));
}
const endTurn = (ctx, id, turn, kind = 'done') => {
  for (const handler of ctx.handlers['session/event']) handler(session(id), { type: 'turn/end', data: { turn, reason: { kind } } });
};

let settings = { learningMode: 'explicit', learningFrequency: 'tasks20' };
const requests = [];
let answer = JSON.stringify({ notes: [{ app: 'web:fixture.test', kind: 'do', text: '搜索框在页面顶部，用 set_value 填写。' }], retire: [] });
const llm = {
  async prepareCall(options, signal, adjust) {
    assert.deepEqual([options.provider, options.model], ['test', 'm1']);
    adjust({}, {});
    return {
      config: { routed: true },
      async *stream(call) {
        requests.push(call);
        yield { type: 'text-delta', text: answer };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
    };
  }
};
const ctx = fakeCtx(llm);
const learner = installLearner(ctx, { getSettings: () => settings, getLocale: () => 'zh-CN' });

// The notes a turn saw are credited by how it ended (a failed last call fails it).
const before = (await learning.readApp(notepad.key)).notes.find((note) => note.id === first.note.id);
await useComputer(ctx, 'a', 1);
await learning.appendChannel({ at: Date.now(), kind: 'shown', turn: 'a:1', app: notepad.key, ids: [first.note.id] });
endTurn(ctx, 'a', 1);
await learner.settled();
let after = (await learning.readApp(notepad.key)).notes.find((note) => note.id === first.note.id);
assert.equal(after.wins, before.wins + 1);
await useComputer(ctx, 'a', 2, true);
await learning.appendChannel({ at: Date.now(), kind: 'shown', turn: 'a:2', app: notepad.key, ids: [first.note.id] });
endTurn(ctx, 'a', 2);
await learner.settled();
after = (await learning.readApp(notepad.key)).notes.find((note) => note.id === first.note.id);
assert.deepEqual([after.losses, after.streak], [before.losses + 1, 1]);
// Explicit mode keeps no records.
assert.equal((await learning.readTraces()).length, 0);

// Automatic: each turn leaves a record; the twentieth runs a review on the
// session's own route, and the notes it returns are saved as automatic ones.
settings = { learningMode: 'auto', learningFrequency: 'tasks20' };
for (let turn = 1; turn <= 20; turn++) {
  await useComputer(ctx, 'b', turn);
  await learning.appendChannel({ at: Date.now(), kind: 'call', turn: 'b:' + turn, app: 'web:fixture.test', label: 'fixture.test', tool: 'find', control: 'textbox "Search"', found: 1, ok: true });
  endTurn(ctx, 'b', turn);
  await learner.settled();
}
assert.equal(requests.length, 1);
assert.equal(requests[0].purpose, 'computer-use-learning');
assert.equal(requests[0].sessionId, 'b');
assert.match(requests[0].system, /Simplified Chinese/);
assert.ok(requests[0].messages[0].content[0].text.includes('App web:fixture.test'));
const fixture = await learning.readApp('web:fixture.test');
assert.equal(fixture.label, 'fixture.test');
assert.deepEqual(fixture.notes.map((note) => [note.source, note.text]), [['auto', '搜索框在页面顶部，用 set_value 填写。']]);
let state = await learning.readLearningState();
assert.deepEqual(state.lastResult.runs, 20);
assert.equal((await learner.status()).pending, 0);

// A failed review waits an hour instead of retrying at every turn end.
answer = 'not json';
await learner.reviewNow();
await useComputer(ctx, 'b', 21);
await learning.appendChannel({ at: Date.now(), kind: 'call', turn: 'b:21', app: 'web:fixture.test', tool: 'find', ok: true });
endTurn(ctx, 'b', 21);
await learner.settled();
const forced = await learner.reviewNow();
assert.equal(forced.started, true);
await learner.settled();
state = await learning.readLearningState();
assert.ok(state.lastResult.error && state.retryAfter > Date.now());
assert.equal((await learner.status()).pending, 1);

// The settings page route: only DSH's own page, GET status, POST actions.
const handler = createExperienceHandler(learner);
const call = (method, body, headers = { host: '127.0.0.1:5000', 'x-wcu-request': '1' }) =>
  new Promise((resolve) => {
    const request = Object.assign(
      (async function* () {
        if (body) yield Buffer.from(JSON.stringify(body));
      })(),
      { method, headers, socket: { remoteAddress: '127.0.0.1' } }
    );
    const response = {
      writeHead(status) {
        this.status = status;
      },
      end(text) {
        resolve({ status: this.status, body: JSON.parse(text) });
      }
    };
    handler(request, response);
  });
assert.equal((await call('GET', null, { host: 'evil.example', 'x-wcu-request': '1' })).status, 403);
const listed = await call('GET');
assert.equal(listed.body.mode, 'auto');
assert.ok(listed.body.apps.some((app) => app.label === 'Notepad'));
const fixtureNote = fixture.notes[0];
assert.equal((await call('POST', { op: 'switch', key: 'web:fixture.test', id: fixtureNote.id, off: true })).body.ok, true);
assert.equal((await learning.readApp('web:fixture.test')).notes[0].off, true);
assert.equal((await call('POST', { op: 'delete', key: 'web:fixture.test', id: fixtureNote.id })).body.ok, true);
assert.equal(await learning.readApp('web:fixture.test').then((app) => app.notes.length), 0);
assert.equal((await call('POST', { op: 'nope' })).status, 400);
// Asked before any turn of a fresh adapter: the next turn end runs it.
const fresh = installLearner(fakeCtx(llm), { getSettings: () => settings });
assert.equal((await fresh.reviewNow()).reason, 'nextTurn');

// Late-arriving records after turn/end: reconciled and deduplicated by record id
// without duplicating traces or double-crediting shown notes.
const lateApp = learning.appForImage('LateApp.exe');
const lateNoteA = (await learning.saveNote(lateApp, { text: 'Late note A.' })).note;
const lateNoteB = (await learning.saveNote(lateApp, { text: 'Late note B.' })).note;
const lateRequests = [];
const lateLlm = {
  async prepareCall() {
    return {
      config: {},
      async *stream(call) {
        lateRequests.push(call);
        yield { type: 'text-delta', text: JSON.stringify({ notes: [], retire: [] }) };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
    };
  }
};
const lateSettings = { learningMode: 'auto', learningFrequency: 'tasks20' };
const lateCtx = fakeCtx(lateLlm);
const lateLearner = installLearner(lateCtx, { getSettings: () => lateSettings });
await useComputer(lateCtx, 'late', 1);
await learning.appendChannelBatch([
  { id: 'p:1', at: Date.now(), kind: 'shown', turn: 'late:1', app: lateApp.key, ids: [lateNoteA.id] },
  { id: 'p:2', at: Date.now(), kind: 'call', turn: 'late:1', app: lateApp.key, label: lateApp.label, tool: 'find', ok: true },
  { id: 'p:3', at: Date.now(), kind: 'call', turn: 'late:1', app: lateApp.key, label: lateApp.label, tool: 'click', ok: true }
]);
endTurn(lateCtx, 'late', 1);
await lateLearner.settled();
// Simulate late arrivals for late:1 (duplicate id p:3, duplicate shown note A, new shown note B, 2 new calls).
await learning.appendChannelBatch([
  { id: 'p:3', at: Date.now(), kind: 'call', turn: 'late:1', app: lateApp.key, label: lateApp.label, tool: 'click', ok: true },
  { id: 'p:4', at: Date.now(), kind: 'shown', turn: 'late:1', app: lateApp.key, ids: [lateNoteA.id, lateNoteB.id] },
  { id: 'p:5', at: Date.now(), kind: 'call', turn: 'late:1', app: lateApp.key, label: lateApp.label, tool: 'set_value', ok: true },
  { id: 'p:6', at: Date.now(), kind: 'call', turn: 'late:1', app: lateApp.key, label: lateApp.label, tool: 'invoke', ok: true }
]);
// Next turn end reconciles late:1 in place without creating a second trace.
await useComputer(lateCtx, 'late', 2);
await learning.appendChannel({ id: 'p:7', at: Date.now(), kind: 'call', turn: 'late:2', app: lateApp.key, label: lateApp.label, tool: 'find', ok: true });
endTurn(lateCtx, 'late', 2);
await lateLearner.settled();
const lateTraces = (await learning.readTraces()).filter((t) => t.turn === 'late:1');
assert.equal(lateTraces.length, 1, 'late reconciliation must update the turn trace in place');
assert.deepEqual(
  lateTraces[0].steps.map((s) => s.tool),
  ['find', 'click', 'set_value', 'invoke']
);
const lateStored = await learning.readApp(lateApp.key);
assert.equal(lateStored.notes.find((n) => n.id === lateNoteA.id).wins, 1, 'shown note A must not be double-credited');
assert.equal(lateStored.notes.find((n) => n.id === lateNoteB.id).wins, 1, 'late shown note B must be credited once');

// Turn whose initial takeChannel saw 0 records is still captured when late records arrive before reviewNow().
await useComputer(lateCtx, 'late', 3);
endTurn(lateCtx, 'late', 3);
await lateLearner.settled();
assert.equal((await learning.readTraces()).filter((t) => t.turn === 'late:3').length, 0);
await learning.appendChannel({ id: 'p:8', at: Date.now(), kind: 'call', turn: 'late:3', app: lateApp.key, label: lateApp.label, tool: 'press_keys', ok: true });
const lateReview = await lateLearner.reviewNow();
assert.equal(lateReview.started, true);
await lateLearner.settled();
assert.equal((await learning.readTraces()).filter((t) => t.turn === 'late:3').length, 1);
assert.ok(lateRequests.at(-1).messages[0].content[0].text.includes('press_keys'));

// --- 3b. R2 regressions: revision stamps, fault isolation, mode/close gating, chronological scoring, torn/null lines, locks ---
{
  const prevDir = process.env.WCU_EXPERIENCE_DIR;
  const injectOnce = async (op, predicate, code, fn) => {
    const orig = fsp[op];
    let hit = 0;
    fsp[op] = async (...args) => {
      if (!hit && predicate(...args)) {
        hit++;
        throw Object.assign(new Error('injected ' + code), { code });
      }
      return orig(...args);
    };
    syncBuiltinESMExports();
    try {
      await fn();
    } finally {
      fsp[op] = orig;
      syncBuiltinESMExports();
    }
    assert.equal(hit, 1, `expected injected ${op}/${code} to trigger`);
  };
  const makeIsoLearner = (sub, reviewFn = async () => {}) => {
    const subDir = path.join(dir, 'iso-' + sub);
    mkdir(subDir, { recursive: true });
    process.env.WCU_EXPERIENCE_DIR = subDir;
    const h = {};
    const warnings = [];
    const prompts = [];
    let currentMode = 'auto';
    let dispose = () => {};
    let clock = Date.now();
    const tick = (ms = 100) => (clock += ms);
    const s = { id: 's', requestHeader: () => ({ config: { provider: 'stub', model: 'local' } }) };
    const l = installLearner(
      {
        on: (k, f) => (h[k] = f),
        effect(fn) {
          dispose = fn();
        },
        logger: { warn: (...p) => warnings.push(String(p.at(-1))) }
      },
      {
        getSettings: () => ({ learningMode: currentMode, learningFrequency: 'tasks20' }),
        now: () => clock,
        review: async (_c, _r, input) => {
          prompts.push(input);
          await reviewFn();
          return '{"notes":[],"retire":[]}';
        }
      }
    );
    const makeRec = (n, tool = 'find', id = `${tool}-${n}`, app = 'web:fixture.test') => ({
      turn: `s:${n}`,
      kind: 'call',
      tool,
      id,
      app,
      at: clock,
      ok: true
    });
    const emitTurn = async (n, rs = [], kind = 'done') => {
      tick();
      await h['tools/execute'](
        { name: 'windows_computer_use_find', arguments: {}, agent: { session: s, phase: { kind: 'running', turn: n } } },
        async () => ({ isError: false })
      );
      if (rs.length) await learning.appendChannelBatch(rs);
      h['session/event'](s, { type: 'turn/end', data: { turn: n, reason: { kind } } });
    };
    const runTurn = async (...args) => {
      await emitTurn(...args);
      await l.settled();
    };
    return {
      subDir,
      learner: l,
      prompts,
      warnings,
      makeRec,
      emitTurn,
      runTurn,
      tick,
      getClock: () => clock,
      setClock: (v) => (clock = v),
      setMode: (m) => (currentMode = m),
      close: () => dispose()
    };
  };
  try {
    // Late step after review, during review (public 20-turn auto trigger), same-ms/clock-rollback, duplicate id no-op.
    for (const variant of ['afterReview', 'publicDuringReview']) {
      let release, started;
      const gate = new Promise((r) => (release = r));
      const ready = new Promise((r) => (started = r));
      const env = makeIsoLearner(variant, async () => {
        started();
        await gate;
      });
      await mkdir(env.subDir, { recursive: true });
      if (variant === 'afterReview') {
        await env.runTurn(1, [env.makeRec(1, 'find')]);
        assert.equal((await env.learner.reviewNow()).started, true);
        await ready;
        release();
        await env.learner.settled();
        // Same-millisecond late arrival (no tick!) must still advance trace revision strictly above reviewedUntil.
        await learning.appendChannel(env.makeRec(1, 'click'));
        const second = await env.learner.reviewNow();
        await env.learner.settled();
        assert.equal(second.started, true);
        assert.ok(env.prompts[0].includes('find') && !env.prompts[0].includes('click'));
        assert.ok(env.prompts[1].includes('click'));
        // Duplicate id must not re-mark pending.
        await learning.appendChannel(env.makeRec(1, 'click'));
        assert.deepEqual(await env.learner.reviewNow(), { started: false, reason: 'nothingNew' });
        // Clock rollback on next turn must still be pending.
        env.setClock(env.getClock() - 500);
        await env.runTurn(2, [env.makeRec(2, 'scroll')]);
        assert.equal((await env.learner.reviewNow()).started, true);
        await env.learner.settled();
      } else {
        for (let i = 1; i < 20; i++) await env.runTurn(i, [env.makeRec(i, 'find')]);
        await env.emitTurn(20, [env.makeRec(20, 'find')]);
        await ready;
        await learning.appendChannel(env.makeRec(20, 'click'));
        await env.emitTurn(21, []);
        for (let i = 0; i < 40; i++) {
          const t20 = (await learning.readTraces()).find((t) => t.turn === 's:20');
          if (t20?.steps.length === 2) break;
          await delay(10);
        }
        release();
        await env.learner.settled();
        const second = await env.learner.reviewNow();
        await env.learner.settled();
        assert.equal(second.started, true);
        assert.ok(env.prompts.some((text) => text.includes('click')));
      }
    }

    // Parallel reviewNow race -> exactly 1 model request; mode=off or close() while waiting on lock -> 0 model requests.
    {
      const env = makeIsoLearner('parallel-race', () => delay(80));
      await mkdir(env.subDir, { recursive: true });
      await env.runTurn(1, [env.makeRec(1)]);
      const res = await Promise.all(Array.from({ length: 5 }, () => env.learner.reviewNow()));
      await env.learner.settled();
      assert.equal(res.filter((r) => r.started).length, 1);
      assert.equal(env.prompts.length, 1);
    }
    const spawnLockHelper = async (mode, folderOrGroup, extra) => {
      const folder = path.isAbsolute(folderOrGroup) ? folderOrGroup : path.join(dir, 'lock-mp-' + folderOrGroup);
      await mkdir(folder, { recursive: true });
      const args = ['--lock-helper', mode, folder, ...(extra !== undefined ? [extra] : [])];
      const child = fork(import.meta.filename, args, { silent: true, windowsHide: true });
      const done = once(child, 'exit');
      const [msg] = await once(child, 'message');
      return {
        child,
        msg,
        done,
        go: () => child.send('go'),
        end: async () => {
          child.send('go');
          return (await done)[0];
        },
        folder
      };
    };
    for (const action of ['off', 'close']) {
      const env = makeIsoLearner('gate-' + action);
      await mkdir(env.subDir, { recursive: true });
      await env.runTurn(1, [env.makeRec(1)]);
      const holder = await spawnLockHelper('normal', env.subDir);
      assert.equal(holder.msg, 'held');
      try {
        const pending = env.learner.reviewNow();
        await delay(60);
        assert.equal(env.prompts.length, 0);
        if (action === 'off') env.setMode('off');
        else env.close();
        await holder.end();
        const out = await pending;
        await env.learner.settled();
        assert.equal(out.started, false);
        assert.equal(env.prompts.length, 0, `${action} during review prep must not invoke model`);
      } finally {
        if (holder.child.exitCode === null) {
          holder.child.kill('SIGKILL');
          await holder.done.catch(() => {});
        }
      }
    }

    // Fault isolation: traceRead EBUSY preserves history; ENOSPC rename & EACCES score isolate buckets and retry cleanly.
    {
      const env = makeIsoLearner('fault-traceRead');
      await mkdir(env.subDir, { recursive: true });
      await env.runTurn(1, [env.makeRec(1)]);
      await env.runTurn(2, [env.makeRec(2)]);
      await injectOnce('readFile', (f) => String(f).endsWith('traces.jsonl'), 'EBUSY', () => env.runTurn(3, [env.makeRec(3)]));
      assert.deepEqual((await learning.readTraces()).map((t) => t.turn), ['s:1', 's:2', 's:3']);
    }
    {
      const env = makeIsoLearner('fault-upsert');
      await mkdir(env.subDir, { recursive: true });
      await env.runTurn(1, [env.makeRec(1)]);
      await env.runTurn(2, [env.makeRec(2)]);
      await learning.appendChannelBatch([env.makeRec(1, 'click'), env.makeRec(2, 'invoke')]);
      await injectOnce('rename', (_a, b) => String(b).endsWith('traces.jsonl'), 'ENOSPC', () => env.runTurn(3, [env.makeRec(3)]));
      await env.runTurn(4, [env.makeRec(4)]);
      const traces = await learning.readTraces();
      assert.deepEqual(traces.map((t) => t.turn).sort(), ['s:1', 's:2', 's:3', 's:4']);
      assert.deepEqual(traces.find((t) => t.turn === 's:1').steps.map((s) => s.tool), ['find', 'click']);
      assert.deepEqual(traces.find((t) => t.turn === 's:2').steps.map((s) => s.tool), ['find', 'invoke']);
    }
    {
      const env = makeIsoLearner('fault-score');
      await mkdir(env.subDir, { recursive: true });
      const app = learning.appForImage('ScoreIso.exe');
      const note = (await learning.saveNote(app, { text: 'Score isolation note.' })).note;
      await env.runTurn(1, [env.makeRec(1)]);
      await learning.appendChannel(env.makeRec(1, 'invoke'));
      const shownRec = { kind: 'shown', app: app.key, turn: 's:2', at: env.getClock(), id: 'sh2', ids: [note.id] };
      await injectOnce('readFile', (f) => String(f).includes(path.sep + 'apps' + path.sep), 'EACCES', () =>
        env.runTurn(2, [shownRec, env.makeRec(2)])
      );
      await env.runTurn(3, [env.makeRec(3)]);
      assert.equal((await learning.readApp(app.key)).notes[0].shown, 1);
      assert.deepEqual((await learning.readTraces()).map((t) => t.turn), ['s:1', 's:2', 's:3']);
      assert.deepEqual((await learning.readTraces()).find((t) => t.turn === 's:1').steps.map((s) => s.tool), ['find', 'invoke']);
    }

    // Chronological scoring: late win in same batch (err, err, done-late, err -> streak=1, off=false)
    // and older late failure after newer win (err x3, err-late@4, done@5 -> streak=0).
    {
      const env = makeIsoLearner('score-lateWin');
      await mkdir(env.subDir, { recursive: true });
      const app = learning.appForImage('ClockWin.exe');
      const note = (await learning.saveNote(app, { text: 'Chronological win.' })).note;
      const shown = (n) => ({ turn: 's:' + n, id: 'w:' + n, at: env.getClock(), kind: 'shown', app: app.key, ids: [note.id] });
      await env.runTurn(1, [shown(1)], 'error');
      await env.runTurn(2, [shown(2)], 'error');
      await env.runTurn(3, [], 'done');
      await learning.appendChannel(shown(3));
      await env.runTurn(4, [shown(4)], 'error');
      const n1 = (await learning.readApp(app.key)).notes[0];
      assert.deepEqual([n1.shown, n1.wins, n1.losses, n1.streak, n1.off], [4, 1, 3, 1, false]);
    }
    {
      const env = makeIsoLearner('score-rollover');
      await mkdir(env.subDir, { recursive: true });
      const app = learning.appForImage('ClockRoll.exe');
      const note = (await learning.saveNote(app, { text: 'No stale streak clobber.' })).note;
      const shown = (n) => ({ turn: 's:' + n, id: 'r:' + n, at: env.getClock(), kind: 'shown', app: app.key, ids: [note.id] });
      for (let n = 1; n <= 3; n++) await env.runTurn(n, [shown(n)], 'error');
      await env.runTurn(4, [], 'error');
      const late4 = shown(4);
      await env.runTurn(5, [shown(5)], 'done');
      await learning.appendChannel(late4);
      await env.runTurn(6, [], 'done');
      const n1 = (await learning.readApp(app.key)).notes[0];
      assert.deepEqual([n1.shown, n1.wins, n1.losses, n1.streak], [5, 1, 4, 0]);
    }

    // >500 records keep tail failure; damaged null/non-object lines & torn tail without trailing newline do not swallow next records.
    {
      const env = makeIsoLearner('tail-and-corrupt');
      await mkdir(env.subDir, { recursive: true });
      const recs = Array.from({ length: 501 }, (_, i) => env.makeRec(1, 'step' + i, 't-' + i));
      recs[500].ok = false;
      await env.runTurn(1, recs);
      const t1 = (await learning.readTraces()).find((t) => t.turn === 's:1');
      assert.equal(t1.steps.at(-1).tool, 'step500');
      assert.equal(t1.steps.at(-1).ok, false);
      writeFileSync(path.join(env.subDir, 'calls.jsonl'), 'null\n123\n{"kind":"torn');
      await env.runTurn(2, [env.makeRec(2, 'find'), env.makeRec(2, 'click')]);
      const t2 = (await learning.readTraces()).find((t) => t.turn === 's:2');
      assert.deepEqual(t2.steps.map((s) => s.tool), ['find', 'click']);
    }

    // Multi-process OS-kernel IPC mutex regressions: normal release, abrupt exit,
    // SIGKILL instant kernel release, 3.5s event-loop stall protection, concurrent
    // multi-process saveNote durability, leftover legacy .lock/.reclaim tolerance,
    // and cross-process release handover.
    for (const mode of ['abrupt', 'normal']) {
      const a = await spawnLockHelper(mode, mode);
      assert.equal(a.msg, 'held');
      await a.end();
      const b = await spawnLockHelper('normal', mode);
      assert.equal(b.msg, 'held', `${mode} exit must release kernel lock immediately`);
      await b.end();
    }
    {
      // SIGKILL instant kernel release (zero stale wait, zero leftover files).
      const a = await spawnLockHelper('normal', 'sigkill-release');
      assert.equal(a.msg, 'held');
      a.child.kill('SIGKILL');
      await a.done;
      const t0 = Date.now();
      const b = await spawnLockHelper('normal', 'sigkill-release');
      assert.equal(b.msg, 'held', 'SIGKILL must release kernel lock immediately');
      assert.ok(Date.now() - t0 < 2000, 'SIGKILL recovery must not wait on stale timeout');
      await b.end();
    }
    {
      // Live holder contention: second process gets EXPERIENCE_BUSY after 3s
      // and never steals or disrupts the live holder.
      const a = await spawnLockHelper('normal', 'live-busy');
      assert.equal(a.msg, 'held');
      const b = await spawnLockHelper('normal', 'live-busy');
      assert.equal(b.msg, 'error:EXPERIENCE_BUSY', 'contended live kernel lock must return EXPERIENCE_BUSY');
      await a.end();
      const c = await spawnLockHelper('normal', 'live-busy');
      assert.equal(c.msg, 'held');
      await c.end();
    }
    {
      // Event-loop stall before rename (3.5s > LOCK_WAIT_MS): kernel handle stays
      // open throughout the synchronous stall, so concurrent saveNote gets
      // EXPERIENCE_BUSY and Writer A's commit is never lost.
      const stallDir = path.join(dir, 'lock-mp-stall');
      await mkdir(stallDir, { recursive: true });
      process.env.WCU_EXPERIENCE_DIR = stallDir;
      const stallApp = learning.appForImage('StallApp.exe');
      await learning.saveNote(stallApp, { text: 'Seed' });
      const aChild = fork(import.meta.filename, ['--lock-helper', 'stallSave', stallDir, 'Writer A', 'StallApp.exe'], { silent: true, windowsHide: true });
      const aDone = once(aChild, 'exit');
      const [aMsg] = await once(aChild, 'message');
      assert.equal(aMsg, 'before-rename');
      const bChild = fork(import.meta.filename, ['--lock-helper', 'saveNote', stallDir, 'Writer B', 'StallApp.exe'], { silent: true, windowsHide: true });
      const bDone = once(bChild, 'exit');
      const [bMsg] = await once(bChild, 'message');
      await Promise.all([aDone, bDone]);
      assert.equal(bMsg, 'error:EXPERIENCE_BUSY', 'concurrent writer during 3.5s event-loop stall must return EXPERIENCE_BUSY');
      const saved = (await learning.readApp(stallApp.key)).notes.map((n) => n.text).sort();
      assert.deepEqual(saved, ['Seed', 'Writer A'], 'Writer A commit must never be overwritten during event-loop stall');
    }
    {
      // 8-process concurrent saveNote stress test + leftover legacy .lock/.reclaim
      // files on disk: every writer that succeeds must appear in final notes.json,
      // and legacy lockfiles on disk must never block kernel-pipe acquisition.
      const stressDir = path.join(dir, 'lock-mp-8proc');
      await mkdir(path.join(stressDir, 'apps'), { recursive: true });
      process.env.WCU_EXPERIENCE_DIR = stressDir;
      const raceApp = learning.appForImage('RaceApp.exe');
      await learning.saveNote(raceApp, { text: 'Seed' });
      const [appJson] = (await fsp.readdir(path.join(stressDir, 'apps'))).filter((f) => f.endsWith('.json'));
      const appJsonPath = path.join(stressDir, 'apps', appJson);
      let myNamespaceId = null;
      await learning.withLock(appJsonPath, async () => {
        myNamespaceId = JSON.parse(await readFile(appJsonPath + '.lock', 'utf8')).host;
      });
      assert.match(myNamespaceId, /^(?:win32|linux):[0-9a-f]{24}$/);
      // Leftover crashed same-namespace v2 lock and abandoned .reclaim file must
      // never block concurrent saveNote writers.
      writeFileSync(
        appJsonPath + '.lock',
        JSON.stringify({ pid: 99999999, token: 'crashed-v2-stress', v: 2, host: myNamespaceId }),
        'utf8'
      );
      writeFileSync(appJsonPath + '.lock.reclaim', 'legacy-reclaim', 'utf8');
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, idx) => new Promise((resolve) => {
          const c = fork(import.meta.filename, ['--lock-helper', 'saveNote', stressDir, `Writer-${idx}`], { silent: true, windowsHide: true });
          let reply = null;
          c.once('message', (m) => { reply = m; });
          c.once('exit', (code) => resolve({ code, reply }));
        }))
      );
      const succeeded = results.filter((r) => r.code === 0 && r.reply?.ok === true).map((r) => r.reply.text);
      assert.equal(succeeded.length, 8, `all 8 concurrent saveNote writers should succeed within 3s lock wait: ${JSON.stringify(results)}`);
      const finalTexts = (await learning.readApp(raceApp.key)).notes.map((n) => n.text);
      assert.ok(finalTexts.includes('Seed'));
      for (const text of succeeded) {
        assert.ok(finalTexts.includes(text), `committed note ${text} must never be lost`);
      }
    }
    {
      // Path casing / separator normalization on Windows maps to the same kernel lock.
      const normDir = path.join(dir, 'lock-mp-norm');
      await mkdir(normDir, { recursive: true });
      const a = await spawnLockHelper('normal', normDir);
      assert.equal(a.msg, 'held');
      const altPath = process.platform === 'win32'
        ? path.join(normDir, 'CALLS.JSONL').replaceAll('\\', '/')
        : path.join(normDir, '.', 'calls.jsonl');
      await assert.rejects(learning.withLock(altPath, async () => 'stole'), (err) => err?.code === 'EXPERIENCE_BUSY');
      await a.end();
    }
    {
      // Node cluster workers: { path, exclusive: true } prevents handle sharing
      // on Linux and setSimultaneousAccepts crashes on Windows.
      const clusterDir = path.join(dir, 'lock-mp-cluster');
      await mkdir(clusterDir, { recursive: true });
      const primary = fork(import.meta.filename, ['--cluster-helper', clusterDir], { silent: true, windowsHide: true });
      const primaryExit = once(primary, 'exit');
      const [clusterResult] = await once(primary, 'message');
      const [exitCode] = await primaryExit;
      assert.equal(exitCode, 0);
      assert.deepEqual(clusterResult, { aMsg: 'held', bMsg: 'error:EXPERIENCE_BUSY' });
      assert.equal(existsSync(path.join(clusterDir, 'calls.jsonl.lock')), false);
    }
    {
      // Fail-closed canonical key: persistent realpath/stat EACCES must throw
      // instead of falling back to an unresolved parent path.
      const failDir = path.join(dir, 'lock-fail-closed');
      await mkdir(failDir, { recursive: true });
      const failFile = path.join(failDir, 'calls.jsonl');
      if (process.platform === 'linux') {
        const origStat = fsp.stat;
        fsp.stat = async (p, ...rest) => {
          if (path.resolve(String(p)) === path.resolve(failDir)) throw Object.assign(new Error('sim EACCES'), { code: 'EACCES' });
          return origStat(p, ...rest);
        };
        syncBuiltinESMExports();
        try {
          await assert.rejects(learning.withLock(failFile, async () => 'never'), (err) => err?.code === 'EACCES');
        } finally {
          fsp.stat = origStat;
          syncBuiltinESMExports();
        }
      } else {
        const origNative = fs.realpathSync.native;
        fs.realpathSync.native = (p, ...rest) => {
          if (path.resolve(String(p)).toLowerCase() === path.resolve(failDir).toLowerCase()) {
            throw Object.assign(new Error('sim EACCES'), { code: 'EACCES' });
          }
          return origNative(p, ...rest);
        };
        syncBuiltinESMExports();
        try {
          await assert.rejects(learning.withLock(failFile, async () => 'never'), (err) => err?.code === 'EACCES');
        } finally {
          fs.realpathSync.native = origNative;
          syncBuiltinESMExports();
        }
      }
    }
    {
      // Disjoint ownership & atomic link() publication:
      // (a) legacy 0-byte locks, v1 locks (even dead/aged), foreign-platform v2
      //     locks, and same-platform foreign-namespace v2 locks (e.g. another
      //     container/netns or machine sharing a folder) are NEVER unlinked;
      // (b) same-namespace crashed v2 locks clear immediately (0 ms) under kernel mutex;
      // (c) active lock file is published atomically with full v2 payload and cleaned on release.
      const coDir = path.join(dir, 'lock-coexist');
      await mkdir(coDir, { recursive: true });
      const coFile = path.join(coDir, 'calls.jsonl');
      const coLock = coFile + '.lock';
      let myNamespaceId = null;
      await learning.withLock(coFile, async () => {
        myNamespaceId = JSON.parse(await readFile(coLock, 'utf8')).host;
      });
      assert.match(myNamespaceId, /^(?:win32|linux):[0-9a-f]{24}$/);
      const oldTime = new Date(Date.now() - 25000);
      const foreignPlatform = process.platform === 'win32' ? 'linux' : 'win32';
      const samePlatformForeignNs = `${process.platform}:${myNamespaceId.endsWith('0') ? '1'.repeat(24) : '0'.repeat(24)}`;
      for (const [label, body] of [
        ['legacy-empty', ''],
        ['v1-dead', JSON.stringify({ pid: 99999999, token: 'dead-v1' })],
        ['foreign-platform-v2', JSON.stringify({ pid: 12345, token: 'foreign-v2', v: 2, host: `${foreignPlatform}:${'a'.repeat(24)}` })],
        ['same-platform-foreign-ns-v2', JSON.stringify({ pid: 12345, token: 'foreign-ns-v2', v: 2, host: samePlatformForeignNs })],
        ['bare-platform-v2', JSON.stringify({ pid: 12345, token: 'bare-platform-v2', v: 2, host: process.platform })],
      ]) {
        writeFileSync(coLock, body, 'utf8');
        utimesSync(coLock, oldTime, oldTime);
        await assert.rejects(learning.withLock(coFile, async () => `stole-${label}`), (err) => err?.code === 'EXPERIENCE_BUSY');
        assert.equal(existsSync(coLock), true, `${label} lock must never be stolen`);
        await unlink(coLock);
      }
      // Same-namespace crashed v2 lock (0 ms old, fresh mtime) clears immediately under kernel mutex.
      writeFileSync(coLock, JSON.stringify({ pid: 99999999, token: 'crashed-v2', v: 2, host: myNamespaceId }), 'utf8');
      const t0 = Date.now();
      let seenPayload = null;
      assert.equal(await learning.withLock(coFile, async () => {
        seenPayload = JSON.parse(await readFile(coLock, 'utf8'));
        return 'instant-v2';
      }), 'instant-v2');
      assert.ok(Date.now() - t0 < 1000, 'crashed same-namespace v2 lock must clear immediately');
      assert.equal(seenPayload?.v, 2);
      assert.equal(seenPayload?.host, myNamespaceId);
      assert.equal(seenPayload?.pid, process.pid);
      assert.equal(existsSync(coLock), false);
    }
    {
      // Filesystems without hard links must fail closed before creating .lock
      // (zero 0-byte crash window) and clean up .tmp; partial ENOSPC during
      // writeFile(tmp) must likewise leave neither .lock nor .tmp behind.
      const nlDir = path.join(dir, 'lock-no-hardlink');
      await mkdir(nlDir, { recursive: true });
      const nlFile = path.join(nlDir, 'calls.jsonl');
      const nlLock = nlFile + '.lock';
      const origLink = fsp.link;
      fsp.link = async (src, dst, ...rest) => {
        if (path.resolve(String(dst)) === path.resolve(nlLock)) {
          throw Object.assign(new Error('sim ENOTSUP'), { code: 'ENOTSUP' });
        }
        return origLink(src, dst, ...rest);
      };
      syncBuiltinESMExports();
      try {
        await assert.rejects(
          learning.withLock(nlFile, async () => 'never'),
          (err) => err?.code === 'ENOTSUP' && /EXPERIENCE_LOCK_UNSUPPORTED/.test(err?.message || '')
        );
      } finally {
        fsp.link = origLink;
        syncBuiltinESMExports();
      }
      assert.equal(existsSync(nlLock), false, 'failed hard link must never create a 0-byte .lock file');
      assert.deepEqual(await fsp.readdir(nlDir), [], 'failed hard link must clean up .tmp file');
      // Directory stays usable once hard links are supported.
      assert.equal(await learning.withLock(nlFile, async () => 'ok'), 'ok');

      const origWriteFile = fsp.writeFile;
      fsp.writeFile = async (p, ...rest) => {
        if (String(p).startsWith(nlLock + '.') && String(p).endsWith('.tmp')) {
          await origWriteFile(p, '{"pid":1', 'utf8');
          throw Object.assign(new Error('sim ENOSPC'), { code: 'ENOSPC' });
        }
        return origWriteFile(p, ...rest);
      };
      syncBuiltinESMExports();
      try {
        await assert.rejects(
          learning.withLock(nlFile, async () => 'never'),
          (err) => err?.code === 'ENOSPC'
        );
      } finally {
        fsp.writeFile = origWriteFile;
        syncBuiltinESMExports();
      }
      assert.equal(existsSync(nlLock), false, 'partial ENOSPC writeFile(tmp) must not create .lock');
      assert.deepEqual(await fsp.readdir(nlDir), [], 'partial ENOSPC writeFile(tmp) must clean up .tmp');
    }
    // Production reviewWithModel gate: switching mode to off/explicit while llm.prepareCall is pending
    // must abort and never invoke call.stream.
    for (const targetMode of ['off', 'explicit', 'auto']) {
      const subDir = path.join(dir, 'iso-prepare-' + targetMode);
      await mkdir(subDir, { recursive: true });
      process.env.WCU_EXPERIENCE_DIR = subDir;
      let currentMode = 'auto';
      let releasePrepare, enteredPrepare;
      const prepareGate = new Promise((r) => (releasePrepare = r));
      const prepareEntered = new Promise((r) => (enteredPrepare = r));
      let streamCalls = 0;
      let lastSignal = null;
      const h = {};
      const stubLlm = {
        async prepareCall(_opts, signal) {
          lastSignal = signal;
          enteredPrepare();
          await prepareGate;
          return {
            config: {},
            async *stream() {
              streamCalls++;
              yield { type: 'text-delta', text: '{"notes":[],"retire":[]}' };
              yield { type: 'finish', reason: { kind: 'stop' } };
            }
          };
        }
      };
      const sessionObj = { id: 'p', requestHeader: () => ({ config: { provider: 'stub', model: 'local' } }) };
      const prodLearner = installLearner(
        { on: (k, f) => (h[k] = f), get: (k) => (k === 'llm' ? stubLlm : undefined), effect() {}, logger: { warn() {} } },
        { getSettings: () => ({ learningMode: currentMode, learningFrequency: 'tasks20' }) }
      );
      await h['tools/execute'](
        { name: 'windows_computer_use_find', arguments: {}, agent: { session: sessionObj, phase: { kind: 'running', turn: 1 } } },
        async () => ({ isError: false })
      );
      await learning.appendChannel({ turn: 'p:1', kind: 'call', tool: 'find', id: 'pm-1', app: 'web:prepare.test', at: Date.now(), ok: true });
      h['session/event'](sessionObj, { type: 'turn/end', data: { turn: 1, reason: { kind: 'done' } } });
      await prodLearner.settled();
      const started = await prodLearner.reviewNow();
      assert.equal(started.started, true);
      await prepareEntered;
      currentMode = targetMode;
      releasePrepare();
      await prodLearner.settled();
      if (targetMode === 'auto') {
        assert.equal(streamCalls, 1);
      } else {
        assert.equal(streamCalls, 0, `switching to ${targetMode} during prepareCall must block call.stream`);
        assert.equal(lastSignal.aborted, true, `switching to ${targetMode} during prepareCall must abort signal`);
      }
    }

    // 16-turn boundary + ENOSPC: s:1 late click must stay retryable even when turn 17 enters,
    // and when 16 prior turns are all dirty, turn 17 must not be prematurely evicted.
    {
      const env = makeIsoLearner('boundary-16');
      await mkdir(env.subDir, { recursive: true });
      for (let i = 1; i <= 16; i++) await env.runTurn(i, [env.makeRec(i, 'find')]);
      await learning.appendChannel(env.makeRec(1, 'click'));
      await injectOnce('rename', (_a, b) => String(b).endsWith('traces.jsonl'), 'ENOSPC', () =>
        env.runTurn(17, [env.makeRec(17, 'find')])
      );
      await env.runTurn(18, [env.makeRec(18, 'find')]);
      const traces = await learning.readTraces();
      assert.equal(traces.length, 18);
      assert.deepEqual(traces.find((t) => t.turn === 's:1').steps.map((s) => s.tool), ['find', 'click']);
    }
    {
      const env = makeIsoLearner('window-all-dirty');
      await mkdir(env.subDir, { recursive: true });
      const origRename = fsp.rename;
      let failAll = true;
      fsp.rename = async (a, b, ...rest) => {
        if (failAll && String(b).endsWith('traces.jsonl')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
        return origRename(a, b, ...rest);
      };
      syncBuiltinESMExports();
      try {
        for (let i = 1; i <= 17; i++) await env.runTurn(i, [env.makeRec(i, 'find')]);
      } finally {
        failAll = false;
        fsp.rename = origRename;
        syncBuiltinESMExports();
      }
      await env.runTurn(18, [env.makeRec(18, 'find')]);
      const traces = await learning.readTraces();
      assert.equal(traces.length, 18, 'all 17 dirty turns + turn 18 must survive disk-full recovery');
    }

    // Revision ordering in reviewInput & appendTrace: late update to an older turn (turn 5 in tasks20,
    // or turn 1 in 13-turn manual review) moves to the latest 12 window and is seen by the model.
    {
      const env = makeIsoLearner('autolate-20');
      await mkdir(env.subDir, { recursive: true });
      for (let i = 1; i <= 19; i++) await env.runTurn(i, [env.makeRec(i, 'find')]);
      await learning.appendChannel(env.makeRec(5, 'click'));
      await env.runTurn(20, [env.makeRec(20, 'find')]);
      assert.equal(env.prompts.length, 1);
      assert.ok(env.prompts[0].includes('click'), 'auto-review on turn 20 must include late click from turn 5');
    }
    {
      const env = makeIsoLearner('manual-13');
      await mkdir(env.subDir, { recursive: true });
      for (let i = 1; i <= 13; i++) await env.runTurn(i, [env.makeRec(i, 'find')]);
      await learning.appendChannel(env.makeRec(1, 'click'));
      assert.equal((await env.learner.reviewNow()).started, true);
      await env.learner.settled();
      assert.ok(env.prompts[0].includes('click'), 'manual review of 13 turns must include late click from turn 1');
    }

    // Cross-batch late win correction: turn 3 done arriving at turn 5 reconciles auto-off back to streak=1/off=false,
    // while never overriding a manual setNoteOff(..., true).
    {
      const env = makeIsoLearner('score-cross-batch');
      await mkdir(env.subDir, { recursive: true });
      const app = learning.appForImage('CrossBatch.exe');
      const autoNote = (await learning.saveNote(app, { text: 'Auto off reversible by late win.', source: 'auto' })).note;
      const manualNote = (await learning.saveNote(app, { text: 'Manual off must stay off.', source: 'auto' })).note;
      const shownBoth = (n, t) => ({ turn: 's:' + n, id: 'cb:' + n, at: t, kind: 'shown', app: app.key, ids: [autoNote.id, manualNote.id] });
      await env.runTurn(1, [shownBoth(1, env.getClock() + 100)], 'error');
      await env.runTurn(2, [shownBoth(2, env.getClock() + 100)], 'error');
      await env.runTurn(3, [], 'done');
      const late3 = shownBoth(3, env.getClock());
      await env.runTurn(4, [shownBoth(4, env.getClock() + 100)], 'error');
      // After turn 4, both hit 3 consecutive failures -> auto-disabled; manually disable manualNote as well.
      assert.equal((await learning.readApp(app.key)).notes.find((n) => n.id === autoNote.id).off, true);
      await learning.setNoteOff(app.key, manualNote.id, true);
      await learning.appendChannel(late3);
      await env.runTurn(5, [], 'done');
      const afterNotes = (await learning.readApp(app.key)).notes;
      const a = afterNotes.find((n) => n.id === autoNote.id);
      const m = afterNotes.find((n) => n.id === manualNote.id);
      assert.deepEqual([a.shown, a.wins, a.losses, a.streak, a.off], [4, 1, 3, 1, false]);
      assert.deepEqual([m.shown, m.wins, m.losses, m.streak, m.off], [4, 1, 3, 1, true]);
    }
  } finally {
    process.env.WCU_EXPERIENCE_DIR = prevDir;
  }
}
report.adapter = true;

// --- 4. Server: batch experience, notes with observations, auto records -----
let page = 0;
const server = http.createServer((req, res) => {
  page++;
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end('<title>Learning fixture</title><main><label>City<input></label><button>Save</button><h2>Ready</h2></main>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = 'http://127.0.0.1:' + server.address().port + '/form';
const siteKey = 'web:127.0.0.1:' + server.address().port;
const activityFile = path.join(dir, 'activity.json');
const setTurn = (turn) => writeFile(activityFile, JSON.stringify({ active: true, sessionId: 'srv', turn }), 'utf8');
const launch = (mode) =>
  new McpTestClient(process.execPath, [path.resolve(import.meta.dirname, '../mcp/server.mjs')], {
    env: {
      ...process.env,
      WCU_TEST_NO_TAKEOVER: '1',
      WCU_EXPERIENCE_DIR: path.join(dir, 'server-store'),
      WCU_ACTIVITY_FILE: activityFile,
      WCU_LEARNING_MODE: mode,
      WCU_BROWSER_HEADLESS: '1',
      WCU_COMPUTER_USE_ENABLED: '0',
      WCU_BROWSER_ENABLED: '1',
      WCU_BROWSER_APP: 'chrome',
      WCU_BROWSER_PROFILE: path.join(dir, 'browser'),
      WCU_TOOL_MODE: 'full'
    }
  });
let client;
async function invoke(name, args = {}, failure = false) {
  const result = await client.call('windows_computer_use_' + name, args);
  const message = result.content[0].text;
  assert.equal(!!result.isError, failure, message);
  return failure ? message : JSON.parse(message);
}
const batchSchema = async () => {
  const listed = await client.request('tools/list');
  return (listed.tools ?? listed.result.tools).find((tool) => tool.name === 'windows_computer_use_batch');
};
const channel = () => readFile(path.join(dir, 'server-store', 'calls.jsonl'), 'utf8').catch(() => '');
try {
  await setTurn(1);
  client = launch('explicit');
  await client.init();
  const explicitSchema = await batchSchema();
  assert.ok(explicitSchema.inputSchema.properties.experience);
  assert.match(explicitSchema.description, /学一下/);
  const tab = (await invoke('set_value', { elementId: 'new-tab', value: url })).opened.id;
  assert.deepEqual((await invoke('batch', { experience: { operation: 'list' } })).apps, []);
  assert.match(await invoke('batch', { experience: { operation: 'save', note: 'no target' } }, true), /INVALID_EXPERIENCE/);
  assert.match(await invoke('batch', { browserTab: tab, steps: [{ action: 'wait', arguments: { ms: 1 } }], experience: { operation: 'list' } }, true), /choose steps, testCase, experience or recipe/);
  const saved = await invoke('batch', { browserTab: tab, experience: { operation: 'save', note: 'City takes set_value; Save is a plain button.' } });
  assert.equal(saved.app, '127.0.0.1:' + server.address().port);
  // The first observation of the site in a turn carries its notes, later ones in that turn do not.
  await setTurn(2);
  const tree = await invoke('accessibility_tree', { browserTab: tab });
  assert.deepEqual(tree.experience.notes, ['City takes set_value; Save is a plain button.']);
  assert.equal((await invoke('find', { browserTab: tab, query: 'Save' })).experience, undefined);
  await setTurn(3);
  assert.ok((await invoke('find', { browserTab: tab, query: 'Save' })).experience);
  const shownLines = (await channel()).trim().split('\n').map((line) => JSON.parse(line)).filter((line) => line.kind === 'shown');
  assert.deepEqual(shownLines.map((line) => line.turn), ['srv:2', 'srv:3']);
  assert.deepEqual(shownLines[0].ids, [saved.saved]);
  // Explicit mode records no calls.
  assert.ok(!(await channel()).includes('"kind":"call"'));
  const listedNotes = await invoke('batch', { browserTab: tab, experience: { operation: 'list' } });
  assert.equal(listedNotes.notes[0].id, saved.saved);
  assert.equal((await invoke('batch', { experience: { operation: 'forget', id: saved.saved } })).forgotten, saved.saved);
  assert.equal((await invoke('batch', { experience: { operation: 'forget', id: saved.saved } }, true)).includes('notFound'), true);
  client.close();

  // Off: no experience in the tool and no notes.
  client = launch('off');
  await client.init();
  const offSchema = await batchSchema();
  assert.equal(offSchema.inputSchema.properties.experience, undefined);
  assert.doesNotMatch(offSchema.description, /学一下/);
  await invoke('batch', { experience: { operation: 'list' } }, true);
  client.close();

  // Auto: each call leaves a line with its site, tool and search, never typed values.
  client = launch('auto');
  await client.init();
  await setTurn(7);
  const tab2 = (await invoke('set_value', { elementId: 'new-tab', value: url })).opened.id;
  const city = (await invoke('find', { browserTab: tab2, query: 'City' })).results[0];
  await invoke('set_value', { elementId: city.id, value: 'private-secret-4711' });
  await invoke('find', { browserTab: tab2, query: 'Save', controlType: 'Button' });
  await invoke('invoke', { elementId: 'b9:t9:e1' }, true);
  // Responses now flush call records before returning, so immediate read sees all 5 with zero torn lines.
  const rawImmediate = (await channel()).trim().split('\n').filter(Boolean);
  const parsedImmediate = rawImmediate.map((line) => JSON.parse(line));
  const calls = parsedImmediate.filter((line) => line.kind === 'call' && line.turn === 'srv:7');
  assert.deepEqual(
    calls.map((line) => line.tool),
    ['set_value', 'find', 'set_value', 'find', 'invoke']
  );
  assert.ok(calls.every((line) => typeof line.id === 'string' && line.id.length > 0));
  const findCall = calls.find((line) => line.tool === 'find' && line.control === 'Button "Save"');
  assert.ok(findCall, 'expected find Button "Save" call record');
  assert.equal(findCall.app, siteKey);
  assert.equal(findCall.found, 1);
  const setCall = calls.find((line) => line.tool === 'set_value' && line.app === siteKey);
  assert.ok(setCall, 'expected set_value call record for site');
  assert.equal(setCall.ok, true);
  assert.ok(calls.some((line) => line.tool === 'invoke' && line.ok === false && line.error));
  assert.ok(!(await channel()).includes('private-secret-4711'));
  client.close();
  client = null;

  // --- 5. Stress: rapid 20 calls -> immediate takeChannel, graceful stdin EOF drain & cancel priority ---
  const launchIsolated = (storeDir, actFile) =>
    new McpTestClient(process.execPath, [path.resolve(import.meta.dirname, '../mcp/server.mjs')], {
      env: {
        ...process.env,
        WCU_TEST_NO_TAKEOVER: '1',
        WCU_INDICATOR: '0',
        WCU_EXPERIENCE_DIR: storeDir,
        WCU_ACTIVITY_FILE: actFile,
        WCU_LEARNING_MODE: 'auto',
        WCU_BROWSER_HEADLESS: '1',
        WCU_BROWSER_VISIBLE: '0',
        WCU_BROWSER_EXTENSION_SETUP: '0',
        WCU_COMPUTER_USE_ENABLED: '0',
        WCU_BROWSER_ENABLED: '1',
        WCU_TOOL_MODE: 'full'
      }
    });
  const prevExpDir = process.env.WCU_EXPERIENCE_DIR;
  try {
    // 5a. 20 rapid sequential calls -> immediate takeChannel sees all 20/20 with 0 late leftovers.
    const rapidStore = path.join(dir, 'rapid-store');
    const rapidAct = path.join(dir, 'rapid-act.json');
    await writeFile(rapidAct, JSON.stringify({ active: true, sessionId: 'rapid', turn: 1 }), 'utf8');
    process.env.WCU_EXPERIENCE_DIR = rapidStore;
    client = launchIsolated(rapidStore, rapidAct);
    await client.init();
    const rapidStart = Date.now();
    for (let i = 0; i < 20; i++) {
      await invoke('invoke', { elementId: 'bad:' + i }, true);
    }
    const rapidImmediate = await learning.takeChannel({ turn: 'rapid:1', since: rapidStart, until: Date.now() });
    assert.equal(rapidImmediate.length, 20, 'all 20 rapid calls must be flushed before turn/end takeChannel');
    assert.equal(new Set(rapidImmediate.map((r) => r.id)).size, 20);
    client.child.stdin.end();
    const rapidExit = await new Promise((resolve) => client.child.once('exit', (code) => resolve(code)));
    client = null;
    assert.equal(rapidExit, 0);
    assert.equal(existsSync(path.join(rapidStore, 'calls.jsonl.lock')), false);
    assert.equal((await learning.takeChannel({ turn: 'rapid:1', since: rapidStart, until: Date.now() })).length, 0);

    // 5b. 5 failed calls followed immediately by stdin EOF -> exits 0, all 5 rows saved, no lock left.
    const exitStore = path.join(dir, 'exit-store');
    const exitAct = path.join(dir, 'exit-act.json');
    await writeFile(exitAct, JSON.stringify({ active: true, sessionId: 'eof', turn: 1 }), 'utf8');
    process.env.WCU_EXPERIENCE_DIR = exitStore;
    client = launchIsolated(exitStore, exitAct);
    await client.init();
    for (let i = 0; i < 5; i++) {
      await invoke('invoke', { elementId: 'eof:' + i }, true);
    }
    client.child.stdin.end();
    const eofExit = await new Promise((resolve) => client.child.once('exit', (code) => resolve(code)));
    client = null;
    assert.equal(eofExit, 0);
    assert.equal(existsSync(path.join(exitStore, 'calls.jsonl.lock')), false, 'graceful exit must not leave calls.jsonl.lock');
    const eofLines = (await readFile(path.join(exitStore, 'calls.jsonl'), 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(eofLines.length, 5);

    // 5c. 20 pipelined (concurrent) calls + immediate stdin EOF -> all 20 rows saved, no lock left.
    const pipeStore = path.join(dir, 'pipe-store');
    const pipeAct = path.join(dir, 'pipe-act.json');
    await writeFile(pipeAct, JSON.stringify({ active: true, sessionId: 'pipe', turn: 1 }), 'utf8');
    process.env.WCU_EXPERIENCE_DIR = pipeStore;
    client = launchIsolated(pipeStore, pipeAct);
    await client.init();
    const pipelined = Array.from({ length: 20 }, (_, i) => invoke('invoke', { elementId: 'pipe:' + i }, true));
    client.child.stdin.end();
    await Promise.all(pipelined);
    const pipeExit = await new Promise((resolve) => client.child.once('exit', (code) => resolve(code)));
    client = null;
    assert.equal(pipeExit, 0);
    assert.equal(existsSync(path.join(pipeStore, 'calls.jsonl.lock')), false);
    const pipeLines = (await readFile(path.join(pipeStore, 'calls.jsonl'), 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(pipeLines.length, 20);

    // 5d. Cancellation wakes flush wait immediately under a contended kernel lock,
    // and graceful exit still drains cleanly once the external lock is released.
    const lockStore = path.join(dir, 'lock-store');
    const lockAct = path.join(dir, 'lock-act.json');
    await writeFile(lockAct, JSON.stringify({ active: true, sessionId: 'lock', turn: 1 }), 'utf8');
    process.env.WCU_EXPERIENCE_DIR = lockStore;
    await mkdir(lockStore, { recursive: true });
    const extHolder = fork(import.meta.filename, ['--lock-helper', 'normal', lockStore], { silent: true, windowsHide: true });
    const extHolderDone = once(extHolder, 'exit');
    assert.equal((await once(extHolder, 'message'))[0], 'held');
    try {
      client = launchIsolated(lockStore, lockAct);
      await client.init();
      const cancelId = client.next;
      const t0 = Date.now();
      const callPromise = client.call('windows_computer_use_invoke', { elementId: 'blocked:1' });
      await delay(80);
      client.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: cancelId } }) + '\n');
      const cancelResult = await callPromise;
      const elapsed = Date.now() - t0;
      assert.equal(cancelResult.isError, true);
      assert.ok(elapsed < 700, `cancellation must wake learning flush wait promptly (took ${elapsed} ms)`);
      // Start graceful EOF while external lock is still held, then release external lock after 120ms.
      client.child.stdin.end();
      await delay(120);
      extHolder.send('go');
      await extHolderDone;
      const lockExit = await new Promise((resolve) => client.child.once('exit', (code) => resolve(code)));
      client = null;
      assert.equal(lockExit, 0);
      const drainedLines = (await readFile(path.join(lockStore, 'calls.jsonl'), 'utf8')).trim().split('\n').filter(Boolean);
      assert.equal(drainedLines.length, 1, 'queued record must still drain cleanly on graceful exit once lock frees');
    } finally {
      if (extHolder.exitCode === null) {
        extHolder.kill('SIGKILL');
        await extHolderDone.catch(() => {});
      }
    }

    // 5e. Signed _wcuTraceScope freezes turn across mid-call activity.json flip, shown+call share one <=1000ms wait cap,
    // and quiet observation (accessibility_tree) still flushes shown before response.
    const mixStore = path.join(dir, 'mix-store');
    const mixAct = path.join(dir, 'mix-act.json');
    const mixKey = 'experience-mix-key';
    await mkdir(mixStore, { recursive: true });
    await writeFile(mixAct, JSON.stringify({ active: true, sessionId: 'sim', turn: 1 }), 'utf8');
    process.env.WCU_EXPERIENCE_DIR = mixStore;
    client = new McpTestClient(process.execPath, [path.resolve(import.meta.dirname, '../mcp/server.mjs')], {
      env: {
        ...process.env,
        WCU_TEST_NO_TAKEOVER: '1',
        WCU_INDICATOR: '0',
        WCU_EXPERIENCE_DIR: mixStore,
        WCU_ACTIVITY_FILE: mixAct,
        WCU_LEARNING_MODE: 'auto',
        WCU_BROWSER_HEADLESS: '1',
        WCU_BROWSER_VISIBLE: '0',
        WCU_BROWSER_EXTENSION_SETUP: '0',
        WCU_BROWSER_APP: 'chrome',
        WCU_BROWSER_PROFILE: path.join(dir, 'mix-browser'),
        WCU_COMPUTER_USE_ENABLED: '0',
        WCU_BROWSER_ENABLED: '1',
        WCU_TOOL_MODE: 'full',
        WCU_APPROVAL_SECRET: mixKey,
        WCU_APPROVAL_LEDGER: path.join(dir, 'mix-ledger.json')
      }
    });
    await client.init();
    const mixTab = (await invoke('set_value', { elementId: 'new-tab', value: url })).opened.id;
    await learning.saveNote(learning.appForUrl(url), { text: 'Use Save button.' });
    await writeFile(mixAct, JSON.stringify({ active: true, sessionId: 'sim', turn: 2 }), 'utf8');
    const mixHolder = fork(import.meta.filename, ['--lock-helper', 'normal', mixStore], { silent: true, windowsHide: true });
    const mixHolderDone = once(mixHolder, 'exit');
    assert.equal((await once(mixHolder, 'message'))[0], 'held');
    let mixMs = 0;
    try {
      const t0 = Date.now();
      const flip = setTimeout(() => writeFileSync(mixAct, JSON.stringify({ active: true, sessionId: 'other', turn: 3 })), 300);
      const found = await invoke('find', {
        browserTab: mixTab,
        query: 'Save',
        _wcuTraceScope: { sessionId: 'sim', turn: 2, sig: signTraceScope('sim', 2, mixKey) }
      });
      clearTimeout(flip);
      mixMs = Date.now() - t0;
      assert.ok(found.experience, 'find must attach saved experience note');
    } finally {
      mixHolder.send('go');
      await mixHolderDone.catch(() => {});
    }
    assert.ok(mixMs < 1700, `shown + call must share one 1000ms flush budget (took ${mixMs} ms)`);
    await writeFile(mixAct, JSON.stringify({ active: true, sessionId: 'snap', turn: 4 }), 'utf8');
    const snapTree = await invoke('accessibility_tree', { browserTab: mixTab });
    assert.ok(snapTree.experience);
    const mixImmediate = (await readFile(path.join(mixStore, 'calls.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.deepEqual(
      mixImmediate.filter((r) => r.turn === 'sim:2').map((r) => r.kind).sort(),
      ['call', 'shown']
    );
    assert.equal(mixImmediate.some((r) => r.turn === 'other:3'), false);
    assert.equal(mixImmediate.some((r) => r.turn === 'snap:4' && r.kind === 'shown'), true);
    client.child.stdin.end();
    const mixExit = await new Promise((resolve) => client.child.once('exit', (code) => resolve(code)));
    client = null;
    assert.equal(mixExit, 0);
  } finally {
    process.env.WCU_EXPERIENCE_DIR = prevExpDir;
  }
  report.server = true;
} finally {
  client?.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
console.log(JSON.stringify({ passed: true, ...report }));
