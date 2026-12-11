// Self-learning (自我学习): the note store, the server's batch experience and
// note display, automatic records without typed text, and the adapter's turn
// accounting and review through a stand-in model.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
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
  const parseChannel = (text) => {
    const rawLines = text.trim().split('\n').filter(Boolean);
    const parsed = [];
    for (const line of rawLines) {
      try {
        parsed.push(JSON.parse(line));
      } catch {
        // Tolerate a mid-write torn line while polling; verified zero after flush below.
      }
    }
    return { parsed, skipped: rawLines.length - parsed.length };
  };
  let snapshot = { parsed: [], skipped: 0 };
  let calls = [];
  for (let i = 0; i < 50 && calls.length < 5; i++) {
    await delay(100);
    snapshot = parseChannel(await channel());
    calls = snapshot.parsed.filter((line) => line.kind === 'call' && line.turn === 'srv:7');
  }
  assert.equal(snapshot.skipped, 0, 'channel file must not contain torn JSON lines');
  // These 5 records correspond strictly to the 5 non-quiet invoke() calls after setTurn(7).
  assert.deepEqual(
    calls.map((line) => line.tool),
    ['set_value', 'find', 'set_value', 'find', 'invoke']
  );
  const findCall = calls.find((line) => line.tool === 'find' && line.control === 'Button "Save"');
  assert.ok(findCall, 'expected find Button "Save" call record');
  assert.equal(findCall.app, siteKey);
  assert.equal(findCall.found, 1);
  const setCall = calls.find((line) => line.tool === 'set_value' && line.app === siteKey);
  assert.ok(setCall, 'expected set_value call record for site');
  assert.equal(setCall.ok, true);
  assert.ok(calls.some((line) => line.tool === 'invoke' && line.ok === false && line.error));
  assert.ok(!(await channel()).includes('private-secret-4711'));
  report.server = true;
} finally {
  client?.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
console.log(JSON.stringify({ passed: true, ...report }));
