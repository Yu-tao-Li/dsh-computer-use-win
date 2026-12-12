// Self-learning (自我学习): the note store, the server's batch experience and
// note display, automatic records without typed text, and the adapter's turn
// accounting and review through a stand-in model.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import http from 'node:http';
import { mkdtemp, open, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { McpTestClient } from './mcp-test-client.mjs';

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

// Outcomes: a user stop counts against a note but does not turn it off; three
// failed turns in a row do.
await learning.recordOutcome(notepad.key, [auto.note.id], 'stopped');
await learning.recordOutcome(notepad.key, [auto.note.id], 'failed');
await learning.recordOutcome(notepad.key, [auto.note.id], 'failed');
let stored = (await learning.readApp(notepad.key)).notes.find((note) => note.id === auto.note.id);
assert.deepEqual([stored.shown, stored.losses, stored.streak, stored.off], [3, 3, 2, false]);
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

// Twelve notes per app: an automatic note makes room, user notes do not.
const crowded = learning.appForImage('crowded.exe');
for (let i = 0; i < 11; i++) await learning.saveNote(crowded, { text: 'user note ' + i });
await learning.saveNote(crowded, { text: 'automatic note', source: 'auto' });
await learning.saveNote(crowded, { text: 'user note 11' });
let crowdedNotes = (await learning.readApp(crowded.key)).notes;
assert.equal(crowdedNotes.length, 12);
assert.ok(!crowdedNotes.some((note) => note.text === 'automatic note'));
await assert.rejects(learning.saveNote(crowded, { text: 'user note 12' }), /EXPERIENCE_FULL/);
assert.equal(await learning.forgetNote(crowdedNotes[0].id), 'crowded');
assert.equal((await learning.readApp(crowded.key)).notes.length, 11);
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
  assert.match(await invoke('batch', { browserTab: tab, steps: [{ action: 'wait', arguments: { ms: 1 } }], experience: { operation: 'list' } }, true), /choose steps, testCase or experience/);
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

    // 5d. Cancellation wakes flush wait immediately under a contended calls.jsonl.lock,
    // and graceful exit still drains cleanly once the external lock is released.
    const lockStore = path.join(dir, 'lock-store');
    const lockAct = path.join(dir, 'lock-act.json');
    await writeFile(lockAct, JSON.stringify({ active: true, sessionId: 'lock', turn: 1 }), 'utf8');
    process.env.WCU_EXPERIENCE_DIR = lockStore;
    const { mkdir } = await import('node:fs/promises');
    await mkdir(lockStore, { recursive: true });
    const extLock = path.join(lockStore, 'calls.jsonl.lock');
    await (await open(extLock, 'wx')).close();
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
      await unlink(extLock);
      const lockExit = await new Promise((resolve) => client.child.once('exit', (code) => resolve(code)));
      client = null;
      assert.equal(lockExit, 0);
      assert.equal(existsSync(extLock), false);
      const drainedLines = (await readFile(path.join(lockStore, 'calls.jsonl'), 'utf8')).trim().split('\n').filter(Boolean);
      assert.equal(drainedLines.length, 1, 'queued record must still drain cleanly on graceful exit once lock frees');
    } finally {
      await unlink(extLock).catch(() => {});
    }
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
