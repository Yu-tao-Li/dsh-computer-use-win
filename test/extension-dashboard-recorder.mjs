// Local mod: regression test for the ported activity dashboard (task-recorder +
// dashboard page wiring). Plain Node, no browser needed.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { bindRecordingSettings } from '../extension/recording-settings.js';

const readExt = name => readFile(new URL('../extension/' + name, import.meta.url), 'utf8');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const tinyJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]).toString('base64');

const storageChangeListeners = [];
function createStorageArea() {
  const data = new Map();
  return {
    data,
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
      const changes = {};
      for (const [k, v] of Object.entries(obj || {})) {
        changes[k] = { oldValue: data.has(k) ? structuredClone(data.get(k)) : undefined, newValue: structuredClone(v) };
        data.set(k, structuredClone(v));
      }
      for (const fn of storageChangeListeners) { try { fn(changes, 'local'); } catch { } }
    },
    async remove(keys) {
      const changes = {};
      for (const k of (Array.isArray(keys) ? keys : [keys])) {
        changes[k] = { oldValue: data.has(k) ? structuredClone(data.get(k)) : undefined };
        data.delete(k);
      }
      for (const fn of storageChangeListeners) { try { fn(changes, 'local'); } catch { } }
    },
  };
}

// The Chromium recorder has no authority over the library or Firefox.
{
  assert.equal(bindRecordingSettings({}, () => null, {}), undefined);
  const nodes = new Map();
  const byId = id => {
    if (!nodes.has(id)) nodes.set(id, { addEventListener(type, fn) { this[type] = fn; } });
    return nodes.get(id);
  };
  const writes = [];
  let changed;
  const api = {
    storage: {
      local: {
        get: async keys => {
          assert.deepEqual(keys, ['wcuRecordingEnabled', 'wcuContentRedaction', 'wcuMetadataRedaction']);
          return { wcuRecordingEnabled: true };
        },
        set: async patch => { writes.push(patch); },
      },
      onChanged: { addListener(fn) { changed = fn; } },
    },
    runtime: { getURL: name => name },
  };
  const loading = bindRecordingSettings(api, byId, {});
  changed({ wcuRecordingEnabled: { newValue: false } }, 'local');
  await loading;
  const toggle = byId('live-recording-toggle');
  assert.equal(toggle.checked, false, 'a stale load must not override a recording stop');
  assert.equal(byId('live-metadata-toggle').checked, true);
  assert.equal(byId('live-content-toggle').checked, true);
  toggle.checked = true;
  await toggle.change({ isTrusted: false });
  assert.deepEqual(writes, []);
  assert.equal(toggle.checked, false);
  toggle.checked = true;
  await toggle.change({ isTrusted: true });
  assert.deepEqual(writes, [{ wcuRecordingEnabled: true }]);
  changed({ wcuRecordingEnabled: { newValue: 'false' }, wcuMetadataRedaction: { newValue: 0 } }, 'local');
  assert.equal(toggle.checked, false);
  assert.equal(byId('live-metadata-toggle').checked, true);
  let attempts = 0;
  api.storage.local.get = async () => {
    if (++attempts === 1) throw new Error('temporary storage error');
    return { wcuRecordingEnabled: false };
  };
  await bindRecordingSettings(api, byId, {});
  assert.equal(attempts, 2);
  assert.equal(toggle.disabled, false);
  assert.equal(toggle.checked, false);
  api.storage.local.get = async () => { throw new Error('unavailable'); };
  await bindRecordingSettings(api, byId, { failed: 'failed' });
  assert.equal(byId('live-recording-status').textContent, 'failed');
  for (const key of ['recording', 'content', 'metadata']) {
    const control = byId('live-' + key + '-toggle');
    assert.equal(control.disabled, false);
    assert.equal(control.indeterminate, true);
  }
}

const local = createStorageArea();
const tabs = new Map([[101, { id: 101, title: 'Inbox - SECRET-TITLE-123', url: 'https://example.com/private/SECRET-PATH?token=SECRET-URL-TOKEN#SECRET-FRAGMENT' }]]);
const tabRemoved = [];
const alarmListeners = [];
const alarmsCreated = [];
const debuggerCalls = [];
let privacySnapshot = { w: 640, h: 400, sx: 0, sy: 0, rects: [] };
let privacyScanFails = false;
const canvasOps = { fillRects: [], fillStyles: [] };

const i18nState = { lang: 'zh-CN', messages: null };
const chrome = {
  i18n: {
    getUILanguage: () => i18nState.lang,
    getMessage: key => i18nState.messages?.[key]?.message || '',
  },
  storage: { local, onChanged: { addListener: fn => storageChangeListeners.push(fn) } },
  tabs: {
    get: async id => {
      const tab = tabs.get(id);
      if (!tab) throw new Error('no tab');
      return tab;
    },
    onRemoved: { addListener: fn => tabRemoved.push(fn) },
  },
  alarms: {
    onAlarm: { addListener: fn => alarmListeners.push(fn) },
    get: async () => true,
    create: (name, opts) => alarmsCreated.push({ name, opts }),
  },
  debugger: {
    sendCommand: async (target, method) => {
      debuggerCalls.push({ target, method });
      if (method === 'Page.captureScreenshot') return { data: tinyJpeg };
      if (method === 'Runtime.evaluate') {
        if (privacyScanFails) return { exceptionDetails: { text: 'scan failed' } };
        return { result: { value: structuredClone(privacySnapshot) } };
      }
      throw new Error('unexpected ' + method);
    },
  },
};

class FakeOffscreenCanvas {
  constructor(w, h) { this.width = w; this.height = h; }
  getContext() {
    return {
      drawImage() { },
      set fillStyle(v) { canvasOps.fillStyles.push(v); },
      fillRect(x, y, w, h) { canvasOps.fillRects.push({ x, y, w, h }); },
    };
  }
  async convertToBlob() {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    return { type: 'image/webp', arrayBuffer: async () => bytes.buffer };
  }
}

const context = vm.createContext({
  chrome,
  console,
  URL,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  atob,
  btoa,
  Blob,
  Uint8Array,
  structuredClone,
  createImageBitmap: async () => ({ width: 640, height: 400, close() {} }),
  OffscreenCanvas: FakeOffscreenCanvas,
});
context.globalThis = context;
const recorderSource = await readExt('task-recorder.js');
const recordStoreSource = await readExt('record-store.js');
vm.runInContext(recordStoreSource, context, { filename: 'extension/record-store.js' });
// Exercise the IndexedDB transaction itself, after both evictions are queued.
{
  const ops = [];
  const tx = {
    objectStore: name => ({
      delete(id) { ops.push('delete ' + name + ':' + id); },
      put() { throw new DOMException('full', 'QuotaExceededError'); },
    }),
    abort() { ops.push('abort'); },
  };
  const indexedDB = { open() {
    const req = { result: { transaction: () => tx } };
    queueMicrotask(() => req.onsuccess());
    return req;
  } };
  const fixture = { indexedDB };
  vm.runInNewContext(recordStoreSource.replace('  let backend = null;', '  globalThis.idb = createIdbBackend(); let backend = null;'), fixture);
  await assert.rejects(fixture.idb.commit({ deleteIds: ['old'], putTask: { id: 'new' } }), { name: 'QuotaExceededError' });
  assert.deepEqual(ops, ['delete tasks:old', 'delete index:old', 'abort']);
}

const store = context.dshRecordStore;
assert.ok(store && typeof store.putTask === 'function' && typeof store.listIndex === 'function', 'record-store must expose its IndexedDB API');
vm.runInContext(recorderSource, context, { filename: 'extension/task-recorder.js' });
// A late initial read must never undo a stop received during worker startup.
{
  let change, finishLoad;
  const cold = { chrome: { tabs: {}, storage: {
    local: { get: () => new Promise(resolve => { finishLoad = resolve; }) },
    onChanged: { addListener(fn) { change = fn; } },
  } }, URL, setTimeout, clearTimeout };
  vm.runInNewContext(recorderSource, cold);
  change({ wcuRecordingEnabled: { newValue: false } }, 'local');
  finishLoad({ wcuRecordingEnabled: true });
  let attempted = false;
  await cold.dshTaskRecorder.start(81, { isAlive: () => { attempted = true; return false; } });
  assert.equal(attempted, false);
}
const rec = context.dshTaskRecorder;
assert.ok(rec && typeof rec.start === 'function' && typeof rec.note === 'function', 'task-recorder must expose its API');

// ---- recording is off by default and must be opted into --------------------
await rec.start(150);
rec.note(150, 'Input.insertText', { text: 'ignored while off' }, false);
await sleep(400);
assert.equal((await store.listIndex()).length, 0, 'default-off must not create records');
assert.equal(debuggerCalls.length, 0, 'default-off must not capture screenshots');
await local.set({ wcuRecordingEnabled: true });
await sleep(0);

// ---- start + initial step + screenshot ------------------------------------
await rec.start(101);
assert.equal(alarmListeners.length, 1, 'idle sweep alarm listener must be registered');
await sleep(700);
let index = await store.listIndex();
assert.equal(Array.isArray(index) && index.length, 1, 'start() must create one index entry');
assert.equal(index[0].running, true);
assert.equal(index[0].active, true);
let task = await store.getTask(index[0].id);
assert.ok(task.steps.length >= 1, 'start() must record an initial step');
assert.match(task.cover || '', /^data:image\/webp;base64,/, 'initial screenshot must be stored as a data URL');
assert.ok(debuggerCalls.some(c => c.method === 'Page.captureScreenshot' && c.target.tabId === 101));

// ---- note() records sanitized steps and ignores child frames ---------------
rec.note(101, 'Page.navigate', { url: 'https://example.com/next?token=SECRET-NAV-TOKEN#SECRET-HASH' }, false);
rec.note(101, 'Input.insertText', { text: 'do not store typed text' }, false);
rec.note(101, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 's' }, false);
rec.note(101, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter' }, false);
rec.note(101, 'Page.navigate', { url: 'https://example.com/child' }, true);
await sleep(600);
index = await store.listIndex();
task = await store.getTask(index[0].id);
const labels = task.steps.map(s => s.label);
assert.ok(labels.includes('打开 example.com'), 'navigation must add a host-only step');
assert.ok(labels.includes('输入文字'), 'text input must add a step');
assert.ok(labels.includes('按键操作'), 'key events must be stored as a generic action');
assert.equal(labels.some(l => l.includes('child')), false, 'child frame commands must not add steps');
assert.equal(labels.some(l => l === '按回车' || l.includes('按键 s')), false, 'key names must not be stored');
assert.equal(task.title, 'example.com', 'task title must be reduced to the site host');
assert.equal(task.url, 'https://example.com', 'task URL must be reduced to the origin');
assert.ok(task.steps.every(s => !s.url || s.url === 'https://example.com'), 'step URLs must be origin-only');
assert.equal(JSON.stringify(task).includes('do not store typed text'), false, 'typed text must never be persisted');
const persisted = JSON.stringify({ index, task });
for (const secret of ['SECRET-TITLE-123', 'SECRET-PATH', 'SECRET-URL-TOKEN', 'SECRET-FRAGMENT', 'SECRET-NAV-TOKEN', 'SECRET-HASH']) {
  assert.equal(persisted.includes(secret), false, 'sensitive URL/title value must not be persisted: ' + secret);
}

// ---- behavior redaction switch: default on, opt-out stores full details ----
{
  await local.set({ wcuRecordingEnabled: true, wcuMetadataRedaction: false });
  tabs.set(306, { id: 306, title: 'Inbox SECRET FULL TITLE', url: 'https://example.test/private?token=SECRET-FULL#frag' });
  await rec.start(306, { hostSessionId: 'raw', taskId: 'raw' });
  rec.note(306, 'Page.navigate', { url: 'https://example.test/next?token=SECRET-NAV#SECRET-FRAG' }, false);
  rec.note(306, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'z' }, false);
  await sleep(600);
  const rawIdx = await store.listIndex();
  const rawItem = rawIdx.find(item => item.tabId === 306);
  const rawTask = await store.getTask(rawItem.id);
  assert.equal(rawTask.title, 'Inbox SECRET FULL TITLE', 'redaction off stores the full page title');
  assert.equal(rawTask.url, 'https://example.test/private?token=SECRET-FULL#frag', 'redaction off stores the full URL');
  const rawLabels = rawTask.steps.map(s => s.label);
  assert.ok(rawLabels.includes('打开 example.test/next'), 'redaction off keeps the URL path in step labels');
  assert.ok(rawLabels.includes('按键 z'), 'redaction off keeps key names');
  assert.ok(rawTask.steps.some(s => s.url === 'https://example.test/next?token=SECRET-NAV#SECRET-FRAG'), 'redaction off keeps full step URLs');
  await rec.finalize(306);
  await local.set({ wcuMetadataRedaction: true });
  await sleep(80);
}

// ---- dashboard live port receives frames -----------------------------------
const posted = [];
let disconnectCb = null;
let portMessage = null;
const port = {
  name: 'dsh-dashboard',
  onMessage: { addListener(fn) { portMessage = fn; } },
  onDisconnect: { addListener(fn) { disconnectCb = fn; } },
  postMessage(msg) { posted.push(msg); },
};
rec.addLivePort(port);
portMessage?.({ type: 'live-watch', visible: true });
await sleep(1000);
assert.ok(posted.some(m => m.type === 'live-frame' && m.taskId === index[0].id && /^data:image\/webp/.test(m.img || '')), 'live port must receive frames');
assert.ok(debuggerCalls.filter(c => c.method === 'Page.captureScreenshot').length >= 3, 'live loop must capture frames');
const postedBeforeHidden = posted.length;
portMessage?.({ type: 'live-watch', visible: false });
await sleep(900);
assert.equal(posted.length, postedBeforeHidden, 'hidden dashboard must not receive live frames');
disconnectCb?.();

// ---- DSH detach ends the task record (no idle/resume by tab) ----------------
await rec.pause(101);
await sleep(80);
index = await store.listIndex();
task = await store.getTask(index[0].id);
assert.equal(task.running, false, 'DSH detach must finish the task record');
assert.equal(task.active, false, 'finished record must be idle');
assert.equal(index[0].active, false);
assert.ok(task.endedAt > 0, 'finished record must carry endedAt');

// ---- tab close finalizes ------------------------------------------------
tabRemoved[0](101);
await sleep(300);
index = await store.listIndex();
task = await store.getTask(index[0].id);
assert.equal(index[0].running, false, 'closing the tab must finish the record');
assert.equal(task.running, false);
assert.ok(task.endedAt > 0);
assert.equal('cover' in index[0], false, 'the index must not embed full cover data URLs');
assert.equal(typeof index[0].hasCover, 'boolean');

// ---- long history: keep more than the old 8-record cap --------------------
for (let i = 0; i < 12; i++) {
  const id = 200 + i;
  tabs.set(id, { id, title: 'Tab ' + i, url: 'https://example.test/' + i });
  await rec.start(id, { url: tabs.get(id).url, title: tabs.get(id).title });
  rec.note(id, 'Input.insertText', {}, false);
  if (i % 2) await rec.finalize(id);
  else await rec.pause(id);
  tabs.set(id, { id, title: 'New document', url: 'https://other.test/private' });
  await sleep(30);
  const quick = (await store.listIndex()).find(item => item.tabId === id);
  assert.equal(quick?.url, 'https://example.test', 'immediate detach must keep only the approved origin');
  assert.equal(quick.title, 'example.test');
}
index = await store.listIndex();
assert.equal(index.length, 14, 'history must retain more than the old 8-record cap');
assert.equal(index.every(item => !('cover' in item) && typeof item.hasCover === 'boolean'), true, 'every index entry must stay metadata-only');
assert.equal((await Promise.all(index.map(item => store.getTask(item.id)))).every(Boolean), true, 'every indexed record must keep its task data');

// ---- turning recording off stops capture and finalizes active sessions -----
{
  tabs.set(301, { id: 301, title: 'Off Test', url: 'https://example.test/off' });
  await rec.start(301);
  rec.note(301, 'Input.insertText', {}, false);
  await sleep(80);
  const beforeOff = debuggerCalls.length;
  await local.set({ wcuRecordingEnabled: false });
  await sleep(900);
  assert.equal(debuggerCalls.length, beforeOff, 'no screenshots may be captured after recording is turned off');
  const afterOff = await store.listIndex();
  const last = afterOff.find(item => item.tabId === 301);
  assert.ok(!last || last.running === false, 'turning recording off must finalize active records');
}

// ---- cancel() stops a page's recording immediately without a capture ------
{
  await local.set({ wcuRecordingEnabled: true });
  tabs.set(302, { id: 302, title: 'Cancel Test', url: 'https://example.test/cancel' });
  await rec.start(302);
  rec.note(302, 'Input.insertText', {}, false);
  await sleep(60);
  const beforeCancel = debuggerCalls.length;
  const stopId = (await store.listIndex()).find(entry => entry.tabId === 302)?.id;
  assert.ok(stopId);
  assert.equal(rec.cancel(302, 'stale-task'), false);
  assert.equal(rec.cancel(302, stopId), true, 'cancel() must report the active record');
  await sleep(500);
  assert.equal(debuggerCalls.length, beforeCancel, 'cancel() must not capture a final screenshot');
  const afterCancel = await store.listIndex();
  const cancelled = afterCancel.find(item => item.tabId === 302);
  assert.ok(cancelled && cancelled.running === false, 'cancelled record must be finalized');
}

// ---- task/session ownership: different owner or new attach = new record ----
{
  await local.set({ wcuRecordingEnabled: true });
  tabs.set(401, { id: 401, title: 'Owner A', url: 'https://example.test/owner-a' });
  tabs.set(402, { id: 402, title: 'Owner B', url: 'https://example.test/owner-b' });
  await rec.start(401, { hostSessionId: 'client-a', taskId: 'task-1' });
  rec.note(401, 'Input.insertText', {}, false);
  await sleep(420);
  const beforeSwap = debuggerCalls.filter(c => c.method === 'Page.captureScreenshot').length;
  await rec.start(401, { hostSessionId: 'client-b', taskId: 'task-2' });
  await sleep(60);
  assert.equal(debuggerCalls.filter(c => c.method === 'Page.captureScreenshot').length, beforeSwap, 'owner swap must not capture for the old record');
  rec.note(401, 'Input.insertText', {}, false);
  await sleep(520);
  let idx = await store.listIndex();
  const ownerRecords = idx.filter(item => item.tabId === 401);
  assert.equal(ownerRecords.length, 2, 'two owners using the same tab must create two separate records');
  const ownerTasks = [];
  for (const item of ownerRecords) {
    const t = await store.getTask(item.id);
    ownerTasks.push(t);
  }
  assert.ok(ownerTasks.some(t => t.hostSessionId === 'client-a' && t.taskId === 'task-1' && t.running === false), 'old owner record must be finished and attributed to client A');
  assert.ok(ownerTasks.some(t => t.hostSessionId === 'client-b' && t.taskId === 'task-2' && t.running === true), 'new owner record must be active and attributed to client B');
  await rec.pause(401);
  await sleep(80);
  idx = await store.listIndex();
  assert.equal(idx.filter(item => item.tabId === 401).length, 2, 'pause must keep both history records separate');

  // Same session/client, new attach (new turn/task) must not append to old record.
  tabs.set(402, { id: 402, title: 'Owner B', url: 'https://example.test/owner-b' });
  await rec.start(402, { hostSessionId: 'client-a', taskId: 'task-1' });
  rec.note(402, 'Input.insertText', {}, false);
  await sleep(450);
  const firstId = (await store.listIndex()).find(item => item.tabId === 402).id;
  const beforePause = debuggerCalls.filter(c => c.method === 'Page.captureScreenshot').length;
  await rec.pause(402);
  assert.equal(debuggerCalls.filter(c => c.method === 'Page.captureScreenshot').length, beforePause, 'detach must not capture a final screenshot');
  await rec.start(402, { hostSessionId: 'client-a', taskId: 'task-1' });
  rec.note(402, 'Input.insertText', {}, false);
  await sleep(450);
  idx = await store.listIndex();
  const newRecord = idx.find(item => item.tabId === 402);
  assert.notEqual(newRecord.id, firstId, 'a new attach after detach must start a new record even for the same owner/tab');
  await rec.pause(402);
}

// ---- recover(): restart cannot confirm ownership, so finish old running records --
{
  await store.putTask({
    id: 'recover1', tabId: 999, title: 'Recover', url: 'https://example.test/recover',
    startedAt: Date.now() - 5000, endedAt: 0, duration: 0, running: true, active: true,
    lastActiveAt: Date.now() - 1000, steps: [{ t: 0, label: 'a' }, { t: 1, label: 'b' }],
  });
  await rec.recover();
  const idx = await store.listIndex();
  const r = idx.find(item => item.id === 'recover1');
  assert.equal(r.running, false, 'recover must finish previously running records');
  assert.ok(r.endedAt > 0);
  const stored = await store.getTask('recover1');
  assert.equal(stored.running, false);
  assert.equal(stored.active, false);
}

// ---- privacy scan masks sensitive fields locally before saving/live ------
{
  await local.set({ wcuRecordingEnabled: true });
  const shotsBefore = debuggerCalls.filter(c => c.method === 'Page.captureScreenshot').length;
  privacySnapshot = { w: 640, h: 400, sx: 0, sy: 0, rects: [{ x: 0.25, y: 0.25, w: 0.5, h: 0.25 }] };
  canvasOps.fillRects.length = 0;
  canvasOps.fillStyles.length = 0;
  tabs.set(303, { id: 303, title: 'Mask Test', url: 'https://example.test/mask' });
  await rec.start(303);
  await sleep(750);
  assert.ok(debuggerCalls.filter(c => c.method === 'Runtime.evaluate').length >= 2, 'capture must run local privacy scans');
  assert.ok(canvasOps.fillRects.length >= 1, 'sensitive field rectangles must be blacked out');
  assert.equal(canvasOps.fillStyles.includes('#000'), true, 'mask fill must be black');
  const fr = canvasOps.fillRects[canvasOps.fillRects.length - 1];
  assert.ok(Math.abs(fr.x - 160) <= 1 && Math.abs(fr.y - 100) <= 1, 'mask x/y must follow the normalized field position');
  assert.ok(Math.abs(fr.w - 321) <= 2 && Math.abs(fr.h - 101) <= 2, 'mask size must cover the normalized field');
  const maskedIdx = await store.listIndex();
  const maskedRec = maskedIdx.find(item => item.tabId === 303);
  const maskedTask = await store.getTask(maskedRec.id);
  assert.match(maskedTask.cover || '', /^data:image\/webp;base64,/, 'masked capture must still be saved');
  await rec.finalize(303);
  privacySnapshot = { w: 640, h: 400, sx: 0, sy: 0, rects: [] };
  await sleep(30);

  // A failed scan means safety cannot be confirmed: skip the frame entirely.
  privacyScanFails = true;
  const beforeFail = debuggerCalls.filter(c => c.method === 'Page.captureScreenshot').length;
  tabs.set(304, { id: 304, title: 'Skip Test', url: 'https://example.test/skip' });
  await rec.start(304);
  await sleep(650);
  assert.equal(debuggerCalls.filter(c => c.method === 'Page.captureScreenshot').length, beforeFail, 'failed privacy scan must skip the screenshot');
  await rec.finalize(304);
  privacyScanFails = false;
  await sleep(30);

  // Privacy curtain / handoff blocks every capture path.
  rec.setPrivacyCurtain(true);
  const beforeCurtain = debuggerCalls.filter(c => c.method === 'Page.captureScreenshot').length;
  tabs.set(305, { id: 305, title: 'Curtain Test', url: 'https://example.test/curtain' });
  await rec.start(305);
  await sleep(650);
  assert.equal(debuggerCalls.filter(c => c.method === 'Page.captureScreenshot').length, beforeCurtain, 'privacy curtain must skip the frame');
  rec.setPrivacyCurtain(false);
  await rec.finalize(305);
  await sleep(30);
}

// ---- IndexedDB store limits, delete and clear ------------------------------
{
  const savedLimits = { ...store.limits };
  try {
    await store.clearAll();
    store.limits.maxRecords = 3;
    const now = Date.now();
    for (let i = 0; i < 4; i++) {
      const id = 'evict' + i;
      await store.putTask({
        id, tabId: 600 + i, title: id, url: 'https://example.test/' + i,
        startedAt: now + i * 1000, endedAt: now + i * 1000 + 10, duration: 10,
        running: false, active: false, steps: [{ t: 0, label: 'a' }, { t: 1, label: 'b' }],
      });
    }
    let list = await store.listIndex();
    assert.equal(list.length, 3, 'count limit must evict the oldest record');
    assert.equal(list.some(item => item.id === 'evict0'), false);
    assert.equal(list.some(item => item.id === 'evict3'), true);

    await store.clearAll();
    store.limits.maxRecords = 1024;
    store.limits.maxBytes = 4096;
    await store.putTask({
      id: 'big', tabId: 700, title: 'Big', url: 'https://example.test/big',
      startedAt: now + 10000, endedAt: now + 10010, duration: 10, running: false, active: false,
      cover: 'data:image/webp;base64,' + 'x'.repeat(20000),
      steps: [{ t: 0, label: 'a', img: 'data:image/webp;base64,' + 'y'.repeat(20000) }],
    });
    const big = await store.getTask('big');
    assert.equal(big.cover, null, 'oversized screenshots must be dropped to respect the byte budget');
    assert.equal((await store.listIndex()).find(item => item.id === 'big').hasCover, false);

    await store.clearAll();
    store.limits.maxBytes = 512 * 1024 * 1024;
    await store.putTask({
      id: 'old', tabId: 701, title: 'Old', url: 'https://example.test/old',
      startedAt: now - store.limits.maxAgeMs - 5000, endedAt: now - 1000, duration: 10,
      running: false, active: false, steps: [{ t: 0, label: 'a' }, { t: 1, label: 'b' }],
    });
    assert.equal((await store.listIndex()).some(item => item.id === 'old'), false, 'records older than 30 days must not be kept');

    await store.putTask({
      id: 'keep', tabId: 702, title: 'Keep', url: 'https://example.test/keep',
      startedAt: now, endedAt: now + 10, duration: 10, running: false, active: false,
      steps: [{ t: 0, label: 'a' }, { t: 1, label: 'b' }],
    });
    // A failed write must never evict unrelated records.
    await assert.rejects(store.putTask({ id: 'bad', startedAt: now, value: () => {} }), { name: 'DataCloneError' });
    assert.ok(await store.getTask('keep'), 'unrelated task lost on failed write');
    await store.deleteTask('keep');
    assert.equal(await store.getTask('keep'), null, 'single delete must remove the task');
    assert.equal((await store.listIndex()).length, 0, 'single delete must remove the index entry');

    // A pending save plus a second dirty write may not resurrect a deleted card.
    const { promise: pending, resolve: started } = Promise.withResolvers();
    const { promise: delay, resolve: resume } = Promise.withResolvers();
    context.dshRecordStore = {
      ...store,
      async putTask(task) { started(task.id); await delay; await store.putTask(task); },
    };
    try {
      tabs.set(702, { id: 702, title: 'Delete Test', url: 'https://example.test/delete' });
      await rec.start(702);
      const id = await pending;
      rec.note(702, 'Input.insertText', {}, false);
      await rec.pause(702);
      const deletion = rec.deleteRecord(id);
      resume();
      assert.equal((await deletion).ok, true);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(await store.getTask(id), null, 'queued save resurrected a deleted task');
    } finally {
      resume();
      context.dshRecordStore = store;
    }

    tabs.set(703, { id: 703, title: 'Clear Test', url: 'https://example.test/clear' });
    await rec.start(703, { hostSessionId: 'clear', taskId: 'clear' });
    rec.note(703, 'Input.insertText', {}, false);
    await sleep(50);
    const clearRes = await rec.clearAllRecords();
    assert.equal(clearRes.ok, true);
    await sleep(180);
    assert.equal((await store.listIndex()).length, 0, 'clear all must remove every record');
    assert.equal(await store.getTask('recover1'), null);
  } finally {
    Object.assign(store.limits, savedLimits);
    await store.clearAll();
  }
}

// ---- content redaction switch: default on, opt-out saves raw screenshots ----
{
  await local.set({ wcuRecordingEnabled: true, wcuContentRedaction: false, wcuMetadataRedaction: true });
  privacySnapshot = { w: 640, h: 400, sx: 0, sy: 0, rects: [{ x: 0.2, y: 0.2, w: 0.3, h: 0.3 }] };
  canvasOps.fillRects.length = 0;
  const scansBefore = debuggerCalls.filter(c => c.method === 'Runtime.evaluate').length;
  tabs.set(307, { id: 307, title: 'Raw Shot', url: 'https://example.test/raw' });
  await rec.start(307, { hostSessionId: 'raw-content', taskId: 'raw' });
  await sleep(600);
  assert.equal(debuggerCalls.filter(c => c.method === 'Runtime.evaluate').length, scansBefore, 'content redaction off must skip privacy scans');
  assert.equal(canvasOps.fillRects.length, 0, 'content redaction off must not black out screenshots');
  let rawIdx = await store.listIndex();
  const rawTask = await store.getTask(rawIdx.find(item => item.tabId === 307).id);
  assert.match(rawTask.cover || '', /^data:image\/webp;base64,/, 'raw capture must still be saved');

  // Handoff and the privacy curtain override both redaction preferences.
  rec.setPrivacyCurtain(true);
  tabs.set(308, { id: 308, title: 'Raw Curtain', url: 'https://example.test/raw2' });
  const shotsBefore = debuggerCalls.filter(c => c.method === 'Page.captureScreenshot').length;
  await rec.start(308, { hostSessionId: 'raw-content', taskId: 'raw2' });
  await sleep(600);
  assert.equal(debuggerCalls.filter(c => c.method === 'Page.captureScreenshot').length, shotsBefore, 'privacy curtain must also block unmasked screenshots');
  assert.ok(!(await store.listIndex()).some(item => item.tabId === 308));
  rec.setPrivacyCurtain(false);
  await rec.finalize(307);
  await rec.finalize(308);

  // A screenshot requested before handoff must be discarded even if handoff ends before the reply.
  const send = chrome.debugger.sendCommand;
  let release, started;
  const pending = new Promise(resolve => { started = resolve; });
  chrome.debugger.sendCommand = async (target, method, params) => {
    if (method !== 'Page.captureScreenshot' || target.tabId !== 310) return send(target, method, params);
    return new Promise(resolve => { release = resolve; started(); });
  };
  try {
    tabs.set(310, { id: 310, title: 'Before', url: 'https://before.test' });
    await rec.start(310);
    await Promise.race([pending, sleep(1500)]);
    assert.equal(typeof release, 'function');
    rec.setPrivacyCurtain(true);
    rec.setPrivacyCurtain(false);
    release({ data: tinyJpeg });
    await sleep(100);
    const item = (await store.listIndex()).find(entry => entry.tabId === 310);
    assert.equal((await store.getTask(item.id)).cover, null, 'discard frames crossing handoff');
  } finally {
    chrome.debugger.sendCommand = send;
    await rec.finalize(310);
  }
  await local.set({ wcuContentRedaction: true });
  await sleep(80);

  // With content redaction back on, masking and privacy-curtain skipping apply again.
  const scansOn = debuggerCalls.filter(c => c.method === 'Runtime.evaluate').length;
  tabs.set(309, { id: 309, title: 'Mask Again', url: 'https://example.test/mask-again' });
  await rec.start(309, { hostSessionId: 'mask-again', taskId: 'mask' });
  await sleep(600);
  assert.ok(debuggerCalls.filter(c => c.method === 'Runtime.evaluate').length > scansOn, 'content redaction on must run privacy scans again');
  await rec.finalize(309);
  privacySnapshot = { w: 640, h: 400, sx: 0, sy: 0, rects: [] };
  await sleep(80);
}

// ---- i18n: locale packs cover dashboard/recorder and labels follow UI language ----
{
  const zhMsgs = JSON.parse(await readExt('_locales/zh_CN/messages.json'));
  const enMsgs = JSON.parse(await readExt('_locales/en/messages.json'));
  const requiredKeys = [
    'task_step_start', 'task_step_open', 'task_step_reload', 'task_step_input', 'task_step_key',
    'task_step_key_enter', 'task_step_key_named', 'task_step_click', 'task_step_read', 'task_unknown_page',
    'dash_doc_title', 'dash_h1', 'dash_sub', 'dash_view_history', 'dash_clear_all', 'dash_refresh',
    'dash_live_heading', 'dash_recent', 'dash_empty', 'dash_history_back', 'dash_history_heading',
    'dash_search_placeholder', 'dash_delete', 'dash_stop_page', 'dash_stop_page_title', 'dash_frame_empty',
    'dash_recording_on', 'dash_recording_off', 'dash_stop_recording', 'dash_start_recording',
    'dash_confirm_delete', 'dash_deleted', 'dash_confirm_clear', 'dash_cleared',
    'dash_watch', 'dash_watch_stale', 'dash_watch_failed',
  ];
  for (const key of requiredKeys) {
    assert.ok(zhMsgs[key] && zhMsgs[key].message, 'zh_CN locale must define ' + key);
    assert.ok(enMsgs[key] && enMsgs[key].message, 'en locale must define ' + key);
  }

  i18nState.lang = 'en-US';
  i18nState.messages = enMsgs;
  tabs.set(310, { id: 310, title: 'English Test', url: 'https://example.test/i18n' });
  await rec.start(310, { hostSessionId: 'i18n', taskId: 'en' });
  rec.note(310, 'Page.navigate', { url: 'https://example.test/next' }, false);
  rec.note(310, 'Input.insertText', { text: 'secret' }, false);
  rec.note(310, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a' }, false);
  rec.note(310, 'Page.reload', {}, false);
  rec.note(310, 'Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left' }, false);
  rec.note(310, 'Accessibility.getFullAXTree', {}, false);
  await sleep(600);
  const enIdx = await store.listIndex();
  const enTask = await store.getTask(enIdx.find(item => item.tabId === 310).id);
  const enLabels = enTask.steps.map(s => s.label);
  for (const expected of ['Start', 'Open example.test', 'Type text', 'Key press', 'Reload page', 'Click page', 'Read page']) {
    assert.ok(enLabels.includes(expected), 'English UI label missing: ' + expected);
  }
  await rec.finalize(310);
  i18nState.lang = 'zh-CN';
  i18nState.messages = null;
  await sleep(80);
}

// ---- history direct link + dashboard sender gates (behavior) ----------------
{
  const gatesSource = await readExt('dashboard-gates.js');
  const gateCtx = vm.createContext({});
  vm.runInContext(gatesSource, gateCtx);
  const liveGate = gateCtx.dshDashboardGates.liveChannelWanted;
  assert.equal(liveGate(true, false, ''), true, 'plain home URL with recording on may connect live');
  assert.equal(liveGate(false, false, ''), false, 'recording off must not connect live');
  assert.equal(liveGate(true, true, ''), false, 'history mode must not connect live');
  assert.equal(liveGate(true, false, '?view=history'), false, 'history direct link must not connect live');
  assert.equal(liveGate(true, false, '?foo=1'), false, 'unknown query must not connect live');
  assert.equal(liveGate(true, false, '?view=home'), false, 'unknown view must not connect live');

  const swForRoutes = await readExt('sw.js');
  const guardMatch = swForRoutes.match(/function isTrustedDashboardSender\(sender\) \{[\s\S]*?\n\}/);
  assert.ok(guardMatch, 'isTrustedDashboardSender must be a standalone function');
  const guardCtx = vm.createContext({
    chrome: { runtime: { id: 'extid', getURL: path => 'chrome-extension://extid/' + path } },
  });
  vm.runInContext(guardMatch[0], guardCtx);
  const trusted = vm.runInContext('isTrustedDashboardSender', guardCtx);
  const base = 'chrome-extension://extid/dashboard.html';
  const goodSender = { id: 'extid', tab: { id: 1 }, frameId: 0, url: base };
  assert.equal(trusted(goodSender), true, 'dashboard home sender must be trusted');
  assert.equal(trusted({ ...goodSender, url: base + '?view=history' }), true, 'history sender must be trusted');
  assert.equal(trusted({ ...goodSender, url: base + '?foo=1' }), false, 'unknown query sender must be rejected');
  assert.equal(trusted({ ...goodSender, url: base + '?view=history&x=1' }), false, 'extra query sender must be rejected');
  assert.equal(trusted({ ...goodSender, url: 'chrome-extension://extid/dashboard.js' }), false, 'other extension page must be rejected');
  assert.equal(trusted({ ...goodSender, id: 'other' }), false, 'other extension id must be rejected');
  assert.equal(trusted({ ...goodSender, tab: null }), false, 'non-tab sender must be rejected');
  assert.equal(trusted({ ...goodSender, frameId: 1 }), false, 'subframe sender must be rejected');
  assert.equal(trusted({ id: 'extid', frameId: 0, url: base }), false, 'sender without tab must be rejected');

  // Execute the real dashboard route block from sw.js with stubbed handlers.
  const startMarker = 'chrome.runtime.onMessage.addListener((message, sender, reply) => {';
  const endMarker = '  if (!TRUSTED_UI_TYPES.has(message.type)) return;';
  const startIdx = swForRoutes.indexOf(startMarker);
  const endIdx = swForRoutes.indexOf(endMarker, startIdx);
  assert.ok(startIdx >= 0 && endIdx > startIdx, 'dashboard message route block must exist');
  const routeSrc = swForRoutes.slice(startIdx, endIdx) + '});';
  const calls = [];
  const routeChrome = {
    runtime: {
      id: 'extid',
      getURL: path => 'chrome-extension://extid/' + path,
      onMessage: { addListener(fn) { routeChrome._listener = fn; } },
    },
  };
  const routeCtx = vm.createContext({
    chrome: routeChrome,
    TRUSTED_UI_TYPES: new Set(),
    handleTrustedUiMessage: async () => ({ ok: false }),
    userStop: source => { calls.push(['userStop', source]); return Promise.resolve(); },
    stopTabByUser: (tabId, source) => { calls.push(['stopTabByUser', tabId, source]); return Promise.resolve({ ok: true, tabId }); },
    dshTaskRecorder: {
      deleteRecord: id => { calls.push(['deleteRecord', id]); return Promise.resolve({ ok: true }); },
      clearAllRecords: () => { calls.push(['clearAllRecords']); return Promise.resolve({ ok: true }); },
    },
  });
  vm.runInContext(guardMatch[0], routeCtx);
  vm.runInContext(routeSrc, routeCtx);
  const listener = routeChrome._listener;
  assert.equal(typeof listener, 'function', 'dashboard route block must register a message listener');
  const fire = async (type, extra, sender) => {
    const replies = [];
    const ret = listener({ type, ...extra }, sender, reply => replies.push(reply));
    await new Promise(resolve => setTimeout(resolve, 5));
    return { ret, replies };
  };
  const badSenders = [
    { id: 'other', tab: { id: 1 }, frameId: 0, url: base },
    { id: 'extid', tab: { id: 1 }, frameId: 0, url: base + '?foo=1' },
    { id: 'extid', tab: { id: 1 }, frameId: 1, url: base },
    { id: 'extid', frameId: 0, url: base },
  ];
  const routeMessages = [
    ['dashboard-stop', {}],
    ['dashboard-stop-tab', { tabId: 2 }],
    ['dashboard-delete-record', { id: 'task-1' }],
    ['dashboard-clear-records', {}],
  ];
  for (const sender of badSenders) {
    for (const [type, extra] of routeMessages) {
      const res = await fire(type, extra, sender);
      assert.equal(res.ret, undefined, 'untrusted sender must not be handled: ' + type);
      assert.equal(res.replies.length, 0, 'untrusted sender must not receive a reply: ' + type);
    }
  }
  assert.equal(calls.length, 0, 'untrusted messages must not reach stop/delete/clear handlers');

  const stopRes = await fire('dashboard-stop', {}, goodSender);
  assert.equal(stopRes.ret, undefined);
  assert.equal(calls.length, 0, 'dashboard must not support global stop');
  const stopTabRes = await fire('dashboard-stop-tab', { tabId: 7, recordId: 'current' }, goodSender);
  assert.equal(stopTabRes.replies[0]?.ok, true);
  assert.equal(stopTabRes.replies[0]?.tabId, 7);
  assert.ok(calls.some(c => c[0] === 'stopTabByUser' && c[1] === 7 && c[2] === 'current'));
  const deleteRes = await fire('dashboard-delete-record', { id: 'task-1' }, { ...goodSender, url: base + '?view=history' });
  assert.equal(deleteRes.replies[0]?.ok, true);
  assert.ok(calls.some(c => c[0] === 'deleteRecord' && c[1] === 'task-1'));
  const clearRes = await fire('dashboard-clear-records', {}, goodSender);
  assert.equal(clearRes.replies[0]?.ok, true);
  const badId = await fire('dashboard-delete-record', { id: '   ' }, goodSender);
  assert.equal(badId.replies[0]?.ok, false);
  assert.equal(badId.replies[0]?.error, 'INVALID_ID');
}

// ---- static wiring checks -------------------------------------------------
const sw = await readExt('sw.js');
assert.match(sw, /'library-requests\.js',\s*'record-store\.js',\s*'task-recorder\.js'/, 'sw.js must import record-store.js before task-recorder.js');
assert.match(sw, /dshTaskRecorder\.start\(tabId, \{/);
assert.match(sw, /isAlive: \(\) => tabs\.has\(tabId\)/);
assert.match(sw, /dshTaskRecorder\.note\(session\.tabId, method, params \?\? \{\}, Boolean\(session\.child\)\)/);
assert.match(sw, /await dshTaskRecorder\.pause\(tabId\)/);
assert.match(sw, /dshTaskRecorder\.recover\(\)/);
assert.match(sw, /port\.name !== 'dsh-dashboard'/);
assert.doesNotMatch(sw, /message\.type === 'dashboard-stop'/, 'dashboard must never trigger global stop');
assert.match(sw, /message\.type === 'dashboard-stop-tab'/, 'single-page stop route must exist');
assert.match(sw, /message\.type === 'dashboard-delete-record'/, 'single-record delete route must exist');
assert.match(sw, /message\.type === 'dashboard-clear-records'/, 'clear-all records route must exist');
assert.match(sw, /async function stopTabByUser\(/, 'single-page stop handler must exist');
assert.match(sw, /function refuseAfterPageStop\(/, 'per-tab stop guard must exist');
assert.match(sw, /dshTaskRecorder\.setPrivacyCurtain/, 'sw.js must sync handoff/privacy state into the recorder');
assert.match(sw, /function isTrustedDashboardSender\(/, 'dashboard routes must share one strict sender check');
assert.match(sw, /base \+ '\?view=history'/, 'dashboard sender check must allow only the history query');
const dashboardJs = await readExt('dashboard.js');
assert.doesNotMatch(dashboardJs, /type: 'dashboard-stop'/, 'a missing tab must not trigger a global stop');
assert.match(dashboardJs, /recordId: item\.id/);
const stopSource = sw.match(/async function stopTabByUser\([\s\S]*?\n\}/)[0];
assert.doesNotMatch(stopSource, /DSH\.userStopped/);
{
  const stopped = [];
  const ctx = vm.createContext({
    tabs: new Map([[7, { session: 'this' }], [8, { session: 'other' }]]),
    sessions: new Map([['this', {}], ['other', {}]]), pageStoppedAt: new Map(), handoffState: {},
    dshTaskRecorder: { cancel: (id, key) => id === 7 && key === 'current' },
    detach: async sid => stopped.push(sid),
  });
  vm.runInContext(stopSource, ctx);
  assert.equal((await ctx.stopTabByUser(7, 'previous')).ok, false);
  assert.deepEqual(stopped, []);
  assert.equal((await ctx.stopTabByUser(7, 'current')).ok, true);
  assert.deepEqual(stopped, ['this']);
  assert.equal(ctx.pageStoppedAt.has(8), false);
}
// Read-only watchTabByUser must verify live recordId + tabId without cancelling
// or focusing a stale/reused history tabId.
{
  const watchMatch = sw.match(/async function watchTabByUser\(tabId, recordId\) \{[\s\S]*?\n\}/);
  assert.ok(watchMatch, 'sw.js must define watchTabByUser');
  const activated = [], focused = [];
  let cancelCalled = 0;
  const ctx = vm.createContext({
    tabs: new Map([[7, { session: 'this' }]]),
    dshTaskRecorder: {
      hasLiveRecord: (tabId, recordId) => tabId === 7 && recordId === 'current',
      cancel: () => { cancelCalled++; return true; },
    },
    chrome: {
      tabs: {
        update: async (tabId, opts) => { activated.push({ tabId, opts }); },
        get: async tabId => ({ id: tabId, windowId: 42 }),
      },
      windows: {
        update: async (windowId, opts) => { focused.push({ windowId, opts }); },
      },
    },
  });
  vm.runInContext(watchMatch[0], ctx);
  assert.deepEqual({ ...(await ctx.watchTabByUser(7, 'previous')) }, { ok: false, error: 'STALE_TASK' });
  assert.deepEqual({ ...(await ctx.watchTabByUser(8, 'current')) }, { ok: false, error: 'STALE_TASK' });
  assert.deepEqual(activated, [], 'stale history watch must never activate a reused tab');
  assert.deepEqual(focused, [], 'stale history watch must never steal window focus');
  assert.deepEqual({ ...(await ctx.watchTabByUser(7, 'current')) }, { ok: true, tabId: 7 });
  assert.deepEqual(JSON.parse(JSON.stringify(activated)), [{ tabId: 7, opts: { active: true } }]);
  assert.deepEqual(JSON.parse(JSON.stringify(focused)), [{ windowId: 42, opts: { focused: true } }]);
  assert.equal(cancelCalled, 0, 'watchTabByUser must stay strictly read-only');
}
assert.match(sw, /message\.type === 'dashboard-watch-tab' && isTrustedDashboardSender\(sender\)/, 'sw.js must gate dashboard-watch-tab to trusted dashboard senders');
assert.match(dashboardJs, /type: 'dashboard-watch-tab'/, 'dashboard watch must validate tabId and recordId through sw.js');
assert.match(dashboardJs, /function canWatchRecord\(item\)/, 'dashboard must guard watch visibility to running records');
assert.match(dashboardJs, /refresh\.textContent = T\('dash_refresh'/, 'dashboard refresh button text must be localized');
assert.match(dashboardJs, /el\('button', 'card-btn'\)/, 'history/recent cards must use native buttons for keyboard reachability');
assert.match(dashboardJs, /el\('button', 'live-open'\)/, 'live cards must use native buttons without nested buttons');
assert.match(dashboardJs, /el\('button', 'step-btn'\)/, 'replay steps must use native buttons for keyboard navigation');
assert.match(dashboardJs, /let detailSeq = 0;/, 'dashboard detail navigation must guard against stale async getTask races');
assert.match(dashboardJs, /if \(seq !== detailSeq \|\| currentView !== 'detail' \|\| !task \|\| task\.id !== expectedId\) return;/, 'refreshCurrent must verify generation, view and task identity after await');
assert.match(dashboardJs, /if \(seq !== liveRenderSeq \|\| !recordingEnabled \|\| currentView !== 'home'\) return;/, 'renderLive must drop stale async passes before replacing cards');
assert.match(dashboardJs, /function captureFocusIn\(container, readKey\)/, 'dashboard refresh must preserve keyboard focus within replaced regions without stealing focus');
assert.match(dashboardJs, /type: 'dashboard-stop-tab'/, 'dashboard must send the tab-scoped stop message');
assert.match(dashboardJs, /type: 'dashboard-delete-record'/, 'dashboard must send the delete-record message');
assert.match(dashboardJs, /type: 'dashboard-clear-records'/, 'dashboard must send the clear-records message');
assert.match(dashboardJs, /dshRecordStore\.listIndex\(\)/, 'dashboard index must come from IndexedDB');
assert.match(dashboardJs, /chrome\.i18n\?\.getUILanguage/, 'dashboard must select its language from chrome.i18n');
assert.match(dashboardJs, /T\('dash_stop_page'/, 'dashboard buttons must go through the locale helper');
assert.match(dashboardJs, /dshDashboardGates/, 'dashboard live gating must use the shared gate');
assert.match(dashboardJs, /停止此页/, 'dashboard card stop must be labelled as a single-page stop');
assert.match(dashboardJs, /RECENT_LIMIT = 9/, 'home must show the latest 9 records');
assert.match(dashboardJs, /index\.slice\(0, RECENT_LIMIT\)/, 'home list must be limited to RECENT_LIMIT');
assert.match(dashboardJs, /function renderHistory\(\)/);
assert.match(dashboardJs, /const taskCover = /);
assert.match(dashboardJs, /RECORDING_KEY = 'wcuRecordingEnabled'/);
assert.match(dashboardJs, /type: 'live-watch'/);
assert.ok(dashboardJs.includes(JSON.parse(await readExt('_locales/zh_CN/messages.json')).dash_recording_off.message), 'dashboard fallback must match the localized recording disclosure');
const dashboardHtml = await readExt('dashboard.html');
assert.match(dashboardHtml, /Content-Security-Policy/, 'dashboard page must carry a CSP');
assert.match(dashboardHtml, /@media \(prefers-color-scheme: dark\)/, 'dashboard must support dark mode');
assert.match(dashboardHtml, /@media \(forced-colors: active\)/, 'dashboard must support Windows forced colors');
assert.match(dashboardHtml, /@media \(prefers-reduced-motion: reduce\)/, 'dashboard must honor reduced motion');
assert.match(dashboardHtml, /id="history-view"/, 'dashboard must have a full-history view');
assert.match(dashboardHtml, /id="history-search"/, 'history view must offer search');
assert.match(dashboardHtml, /dashboard\.html\?view=history/, 'home must link to the full-history view');
assert.match(dashboardHtml, /id="recording-banner"/, 'dashboard must show the recording opt-in banner');
assert.match(dashboardHtml, /id="recording-toggle"/, 'dashboard must offer the recording toggle');
assert.match(dashboardHtml, /id="stop-btn"[^>]*>停止此页</, 'detail stop must be labelled as a single-page stop');
assert.match(dashboardHtml, /id="delete-btn"/, 'detail view must offer single-record delete');
assert.match(dashboardHtml, /id="clear-all"/, 'dashboard must offer clear-all');
assert.match(dashboardHtml, /src="record-store\.js"/, 'dashboard must load the IndexedDB store');
assert.match(dashboardHtml, /src="dashboard-gates\.js"/, 'dashboard must load the shared live gate');
const libraryHtml = await readExt('library.html');
assert.match(libraryHtml, /id="live-recording-card"/, 'side panel must carry the recording card');
assert.match(libraryHtml, /id="live-recording-toggle"/, 'side panel must carry the recording switch');
assert.match(libraryHtml, /id="live-content-toggle"/, 'side panel must offer the content-redaction switch');
assert.match(libraryHtml, /id="live-content-note"/, 'side panel must explain content-redaction masking/skipping');
assert.match(libraryHtml, /id="live-metadata-toggle"/, 'side panel must offer the behavior-redaction switch');
assert.match(libraryHtml, /id="live-metadata-note"/, 'side panel must explain the behavior-redaction switch');
const taskRecorderSrc = await readExt('task-recorder.js');
assert.match(recordStoreSource, /maxRecords:\s*1024/, 'record limit must be 1024');
assert.match(recordStoreSource, /maxBytes:\s*512 \* 1024 \* 1024/, 'byte limit must be 512MB');
assert.match(recordStoreSource, /maxAgeMs:\s*30 \* 24 \* 60 \* 60 \* 1000/, 'retention must be 30 days');
assert.match(recordStoreSource, /indexedDB\.open\(/, 'record-store must use IndexedDB');
assert.match(taskRecorderSrc, /const THUMB_WIDTH = 1280;/, 'captures must use a sharper 1280px width');
assert.match(taskRecorderSrc, /quality: 85 \}/, 'step screenshots must be captured at high JPEG quality before shrinking');
assert.match(taskRecorderSrc, /RECORDING_KEY = 'wcuRecordingEnabled'/);
assert.match(taskRecorderSrc, /function cancel\(tabId, recordId\)/, 'recorder must expose immediate per-tab cancel');
assert.match(taskRecorderSrc, /Runtime\.evaluate/, 'recorder must run a local privacy scan');
assert.match(taskRecorderSrc, /function setPrivacyCurtain/, 'recorder must accept privacy curtain state');
assert.match(taskRecorderSrc, /ctx\.fillRect/, 'recorder must black out sensitive rectangles before encoding');
assert.match(taskRecorderSrc, /async function deleteRecord\(/, 'recorder must expose record deletion');
assert.match(taskRecorderSrc, /async function clearAllRecords\(/, 'recorder must expose clear-all');
assert.match(taskRecorderSrc, /const siteOf = url =>/, 'recorder must reduce URLs to the site origin');
assert.match(taskRecorderSrc, /'按键操作'/, 'recorder must summarize key events');
assert.match(taskRecorderSrc, /chrome\.i18n\?\.getMessage/, 'recorder action labels must come from the locale pack');
assert.match(taskRecorderSrc, /task_step_start/, 'recorder must use localized step keys');
assert.match(taskRecorderSrc, /let metadataRedaction = true;/, 'behavior redaction must default to on');
assert.match(taskRecorderSrc, /metadataRedaction \? hostOf\(url\) : hostPathOf\(url\)/, 'redaction switch must choose safe vs full URL labels');
assert.match(taskRecorderSrc, /let contentRedaction = true;/, 'content redaction must default to on');

assert.doesNotMatch(taskRecorderSrc, /wcuTaskIndex/, 'task metadata must not be stored in chrome.storage.local');
const libraryJs = await readExt('library.js');
assert.match(libraryJs, /liveStopTask: '停止此浏览器的全部操作'/, 'the author stop button must be labelled as a global stop');
assert.match(libraryJs, /contentRedactionLabel:/, 'content redaction switch must be localized');
assert.match(libraryJs, /contentRedactionNote:/, 'content redaction note must be localized');
assert.match(libraryJs, /metadataRedactionLabel:/, 'behavior redaction switch must be localized');
assert.match(libraryJs, /metadataRedactionNote:/, 'behavior redaction note must be localized');
const popupHtml = await readExt('popup.html');
assert.match(popupHtml, /id="open-dashboard"/, 'popup must offer the dashboard entry');
const popupJs = await readExt('popup.js');
assert.match(popupJs, /chrome\.runtime\.getURL\('dashboard\.html'\)/, 'popup must open the dashboard page');
const manifest = JSON.parse(await readExt('manifest.json'));
assert.equal(manifest.permissions.includes('unlimitedStorage'), false, 'manifest must not request unlimitedStorage');
assert.equal([...manifest.permissions].sort().join(','), 'alarms,debugger,nativeMessaging,sidePanel,storage,tabGroups,tabs');
const zh = JSON.parse(await readExt('_locales/zh_CN/messages.json'));
const en = JSON.parse(await readExt('_locales/en/messages.json'));
assert.ok(zh.popup_dashboard?.message && en.popup_dashboard?.message, 'dashboard entry must be localized in both locales');

console.log(JSON.stringify({
  passed: true,
  suite: 'extension-dashboard-recorder',
  recorderLifecycle: true,
  liveFrames: true,
  staticWiring: true,
}));
