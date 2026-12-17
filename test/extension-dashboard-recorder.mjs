// Local mod: regression test for the ported activity dashboard (task-recorder +
// dashboard page wiring). Plain Node, no browser needed.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const readExt = name => readFile(new URL('../extension/' + name, import.meta.url), 'utf8');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const tinyJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]).toString('base64');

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
      for (const [k, v] of Object.entries(obj || {})) data.set(k, structuredClone(v));
    },
    async remove(keys) {
      for (const k of (Array.isArray(keys) ? keys : [keys])) data.delete(k);
    },
  };
}

const local = createStorageArea();
const tabs = new Map([[101, { id: 101, title: 'Example Domain', url: 'https://example.com/a' }]]);
const tabRemoved = [];
const alarmListeners = [];
const alarmsCreated = [];
const debuggerCalls = [];

const chrome = {
  storage: { local },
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
      throw new Error('unexpected ' + method);
    },
  },
};

class FakeOffscreenCanvas {
  constructor(w, h) { this.width = w; this.height = h; }
  getContext() { return { drawImage() {} }; }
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
  createImageBitmap: async () => ({ width: 640, height: 400, close() {} }),
  OffscreenCanvas: FakeOffscreenCanvas,
});
context.globalThis = context;
const recorderSource = await readExt('task-recorder.js');
vm.runInContext(recorderSource, context, { filename: 'extension/task-recorder.js' });
const rec = context.dshTaskRecorder;
assert.ok(rec && typeof rec.start === 'function' && typeof rec.note === 'function', 'task-recorder must expose its API');

// ---- start + initial step + screenshot ------------------------------------
rec.start(101);
assert.equal(alarmListeners.length, 1, 'idle sweep alarm listener must be registered');
await sleep(700);
let index = (await local.get('wcuTaskIndex')).wcuTaskIndex;
assert.equal(Array.isArray(index) && index.length, 1, 'start() must create one index entry');
assert.equal(index[0].running, true);
assert.equal(index[0].active, true);
let task = (await local.get('wcuTask:' + index[0].id))['wcuTask:' + index[0].id];
assert.ok(task.steps.length >= 1, 'start() must record an initial step');
assert.match(task.cover || '', /^data:image\/webp;base64,/, 'initial screenshot must be stored as a data URL');
assert.ok(debuggerCalls.some(c => c.method === 'Page.captureScreenshot' && c.target.tabId === 101));

// ---- note() records steps and ignores child frames -------------------------
rec.note(101, 'Page.navigate', { url: 'https://example.com/next' }, false);
rec.note(101, 'Input.insertText', { text: 'do not store typed text' }, false);
rec.note(101, 'Page.navigate', { url: 'https://example.com/child' }, true);
await sleep(600);
index = (await local.get('wcuTaskIndex')).wcuTaskIndex;
task = (await local.get('wcuTask:' + index[0].id))['wcuTask:' + index[0].id];
const labels = task.steps.map(s => s.label);
assert.ok(labels.includes('打开 example.com/next'), 'navigation must add a step');
assert.ok(labels.includes('输入文字'), 'text input must add a step');
assert.equal(labels.includes('打开 example.com/child'), false, 'child frame commands must not add steps');
assert.equal(JSON.stringify(task).includes('do not store typed text'), false, 'typed text must never be persisted');

// ---- dashboard live port receives frames -----------------------------------
const posted = [];
let disconnectCb = null;
const port = {
  name: 'dsh-dashboard',
  onMessage: { addListener() {} },
  onDisconnect: { addListener(fn) { disconnectCb = fn; } },
  postMessage(msg) { posted.push(msg); },
};
rec.addLivePort(port);
await sleep(1000);
assert.ok(posted.some(m => m.type === 'live-frame' && m.taskId === index[0].id && /^data:image\/webp/.test(m.img || '')), 'live port must receive frames');
assert.ok(debuggerCalls.filter(c => c.method === 'Page.captureScreenshot').length >= 3, 'live loop must capture frames');
disconnectCb?.();

// ---- pause() keeps the record live but idle --------------------------------
await rec.pause(101);
index = (await local.get('wcuTaskIndex')).wcuTaskIndex;
task = (await local.get('wcuTask:' + index[0].id))['wcuTask:' + index[0].id];
assert.equal(task.running, true, 'paused record stays live until tab close / idle sweep');
assert.equal(task.active, false, 'paused record must be idle');
assert.equal(index[0].active, false);

// ---- tab close finalizes ------------------------------------------------
tabRemoved[0](101);
await sleep(300);
index = (await local.get('wcuTaskIndex')).wcuTaskIndex;
task = (await local.get('wcuTask:' + index[0].id))['wcuTask:' + index[0].id];
assert.equal(index[0].running, false, 'closing the tab must finish the record');
assert.equal(task.running, false);
assert.ok(task.endedAt > 0);
assert.equal('cover' in index[0], false, 'the index must not embed full cover data URLs');
assert.equal(typeof index[0].hasCover, 'boolean');

// ---- long history: keep more than the old 8-record cap --------------------
for (let i = 0; i < 12; i++) {
  const id = 200 + i;
  tabs.set(id, { id, title: 'Tab ' + i, url: 'https://example.test/' + i });
  rec.start(id);
  rec.note(id, 'Input.insertText', {}, false);
  await rec.finalize(id);
  await sleep(30);
}
index = (await local.get('wcuTaskIndex')).wcuTaskIndex;
assert.equal(index.length, 13, 'history must retain more than the old 8-record cap');
assert.equal(index.every(item => !('cover' in item) && typeof item.hasCover === 'boolean'), true, 'every index entry must stay metadata-only');
assert.equal(index.every(item => local.data.has('wcuTask:' + item.id)), true, 'every indexed record must keep its task data');

// ---- static wiring checks -------------------------------------------------
const sw = await readExt('sw.js');
assert.match(sw, /'library-requests\.js',\s*'task-recorder\.js'/, 'sw.js must import task-recorder.js');
assert.match(sw, /dshTaskRecorder\.start\(tabId\)/);
assert.match(sw, /dshTaskRecorder\.note\(session\.tabId, method, params \?\? \{\}, Boolean\(session\.child\)\)/);
assert.match(sw, /await dshTaskRecorder\.pause\(tabId\)/);
assert.match(sw, /dshTaskRecorder\.recover\(\)/);
assert.match(sw, /port\.name !== 'dsh-dashboard'/);
assert.match(sw, /message\.type === 'dashboard-stop'/, 'dashboard stop route must exist');
assert.match(sw, /sender\.url === chrome\.runtime\.getURL\('dashboard\.html'\)/, 'dashboard routes must verify the sender URL');
const dashboardJs = await readExt('dashboard.js');
assert.match(dashboardJs, /type: 'dashboard-stop'/, 'dashboard must use the narrow stop message type');
assert.match(dashboardJs, /RECENT_LIMIT = 9/, 'home must show the latest 9 records');
assert.match(dashboardJs, /index\.slice\(0, RECENT_LIMIT\)/, 'home list must be limited to RECENT_LIMIT');
assert.match(dashboardJs, /function renderHistory\(\)/);
assert.match(dashboardJs, /const taskCover = /);
const dashboardHtml = await readExt('dashboard.html');
assert.match(dashboardHtml, /Content-Security-Policy/, 'dashboard page must carry a CSP');
assert.match(dashboardHtml, /id="history-view"/, 'dashboard must have a full-history view');
assert.match(dashboardHtml, /id="history-search"/, 'history view must offer search');
assert.match(dashboardHtml, /dashboard\.html\?view=history/, 'home must link to the full-history view');
const taskRecorderSrc = await readExt('task-recorder.js');
assert.match(taskRecorderSrc, /const MAX_TASKS = 200;/, 'history cap must be raised well beyond 8');
assert.match(taskRecorderSrc, /const THUMB_WIDTH = 1280;/, 'captures must use a sharper 1280px width');
assert.match(taskRecorderSrc, /quality: 85 \}/, 'step screenshots must be captured at high JPEG quality before shrinking');
const popupHtml = await readExt('popup.html');
assert.match(popupHtml, /id="open-dashboard"/, 'popup must offer the dashboard entry');
const popupJs = await readExt('popup.js');
assert.match(popupJs, /chrome\.runtime\.getURL\('dashboard\.html'\)/, 'popup must open the dashboard page');
const manifest = JSON.parse(await readExt('manifest.json'));
assert.ok(manifest.permissions.includes('unlimitedStorage'), 'manifest must grant unlimitedStorage for local thumbnails');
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
