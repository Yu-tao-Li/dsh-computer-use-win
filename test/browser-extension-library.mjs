import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { findPages, forReview, normalWindow, openPage, ordinaryAddress, showDownload } from '../extension/library.js';

const files = name => new URL('../extension/' + name, import.meta.url);
const html = await readFile(files('library.html'), 'utf8');
const source = await readFile(files('library.js'), 'utf8');
const permissions = ['bookmarks', 'history', 'sessions', 'topSites', 'downloads'];
assert.deepEqual([...html.matchAll(/data-source="([^"]+)"/g)].map(hit => hit[1]), permissions);
assert.doesNotMatch(source, /sendNativeMessage|connectNative|sessions\.restore|downloads\.open|\bfetch\(|localStorage|chrome\.storage/);
assert.doesNotMatch(findPages.toString(), /sendMessage|sendNativeMessage|connectNative/);
assert.match(source, /downloads:\s*'任务下载与记录查询'/);
assert.match(source, /downloads:\s*'Task downloads and history search'/);

const urls = ['http://example.test/', 'https://example.test/a?q=1#two'];
for (const address of urls) assert.equal(ordinaryAddress(address), address);
for (const address of [
  'chrome://settings/', 'edge://history/', 'chrome-extension://abc/settings', 'file:///C:/secret',
  'data:text/html,secret', 'javascript:alert(1)', 'https://user:secret@example.test/', 'https://example.test/\r\nabc',
  'https://chromewebstore.google.com./detail/test', 'https://chrome.google.com/%77ebstore/',
  'https://microsoftedge.microsoft.com/addons/detail/test', undefined,
]) assert.equal(ordinaryAddress(address), null);

const ordinaryTab = { incognito: false, windowId: 9 };
const regular = { id: 9, incognito: false, type: 'normal' };
let tab = ordinaryTab, win = regular, allowed = true;
const calls = [];
const rows = [
  { url: urls[0], title: 'One' }, { url: urls[0], title: 'Same' }, { title: 'Bookmark folder' },
  { url: 'chrome://settings/' }, { url: 'https://private.example/', incognito: true },
];
const finalPath = 'C:\\Downloads\\report (1).pdf';
const dl = { id: 8, incognito: false, exists: true, state: 'complete', filename: finalPath };
let current = dl;
const record = (method, data) => { calls.push([method, data]); };
const api = {
  extension: { inIncognitoContext: false },
  permissions: { request: async p => { record('permission', p); return allowed; } },
  tabs: { getCurrent: async () => tab, create: async p => record('create', p) },
  windows: { getCurrent: async () => win },
  bookmarks: { getRecent: async n => { record('recent', n); return rows; }, search: async text => { record('bookmarks', text); return rows; } },
  history: { search: async options => { record('history', options); return rows; } },
  sessions: { getRecentlyClosed: async options => {
    record('sessions', options);
    return [{ tab: rows[0] }, { tab: rows[4] }, { window: { tabs: [rows[1]] } },
      { window: {}, tab: { url: urls[1] } }, { tab: { url: 'chrome://history/' } }];
  } },
  topSites: { get: async () => { record('topSites'); return rows; } },
  downloads: { search: async options => {
    record('downloads', options);
    if ('id' in options) return current ? [current] : [];
    return [dl, { ...dl, id: 9, exists: false }, { ...dl, id: 10, state: 'in_progress' },
      { ...dl, incognito: true, id: 11 }, { ...dl, incognito: undefined, id: 12 }];
  }, show: id => record('show', id) },
};
assert.equal(await normalWindow(api), 9);
tab = undefined;
assert.equal(await normalWindow(api), 9, 'A user-opened side panel has no enclosing tab.');
tab = ordinaryTab;
assert.equal((await findPages(api, 'history', '  ', 9)).state, 'typeSearch');
assert.equal((await findPages(api, 'downloads', ' ', 9)).state, 'typeDownload');
assert.deepEqual(calls, [], 'Blank sensitive searches must not even request access.');
allowed = false;
assert.equal((await findPages(api, 'history', 'example', 9)).state, 'denied');
assert.deepEqual(calls.splice(0), [['permission', { permissions: ['history'] }]]);
allowed = true;
for (const [method, query, expected] of [
  ['history', ' example ', ['history', { text: 'example', startTime: 0, maxResults: 50 }]],
  ['bookmarks', 'One', ['bookmarks', 'One']], ['bookmarks', '', ['recent', 50]],
  ['topSites', '', ['topSites', undefined]], ['sessions', '', ['sessions', { maxResults: 25 }]],
]) {
  const result = await findPages(api, method, query, 9);
  assert.deepEqual(result, { state: 'found', items: [{ title: 'One', url: urls[0] }] });
  assert.deepEqual(calls.splice(0), [['permission', { permissions: [method] }], expected]);
}
const result = await findPages(api, 'downloads', ' report  pdf ', 9);
assert.equal(result.state, 'fileCount');
assert.deepEqual(result.items.map(({ id, canReveal, state }) => [id, canReveal, state]),
  [[8, true, 'complete'], [9, false, 'removed'], [10, false, 'in_progress']]);
const file = result.items[0];
assert.equal(file.title, 'report (1).pdf');
assert.equal(file.filename, finalPath);
assert.deepEqual(calls.splice(0), [['permission', { permissions: ['downloads'] }],
  ['downloads', { query: ['report', 'pdf'], orderBy: ['-startTime'], limit: 50 }]]);
for (current of [null, { ...dl, id: 3 }, { ...dl, filename: 'C:\\different' }, { ...dl, incognito: true },
  { ...dl, state: 'interrupted' }, { ...dl, exists: false }]) {
  assert.equal(await showDownload(api, file, 9), false);
  assert.deepEqual(calls.splice(0), [['downloads', { id: 8 }]]);
}
current = dl;
assert.equal(await showDownload(api, file, 9), true);
assert.deepEqual(calls.splice(0), [['downloads', { id: 8 }], ['show', 8]]);
assert.equal(await openPage(api, 'https://example.test/one', 9), true);
assert.deepEqual(calls.splice(0), [['create', { url: 'https://example.test/one', windowId: 9, active: true }]]);
assert.equal(await openPage(api, 'chrome://newtab/', 9), false);
win = { ...regular, incognito: true };
assert.equal(await normalWindow(api), null);
assert.equal(await openPage(api, urls[0], 9), false);
assert.equal(await showDownload(api, file, 9), false);
win = { ...regular, id: 10 };
assert.equal(await normalWindow(api), null);
api.extension.inIncognitoContext = true;
assert.equal((await findPages(api, 'downloads', 'report', 9)).state, 'privateWindow');
assert.deepEqual(calls, []);
assert.deepEqual(forReview('sessions', [
  { title: 'First public item', url: 'https://example.test/item' }, { title: 'Other', url: 'https://example.test/' },
], 'public first'), [{ title: 'First public item', url: 'https://example.test/item' }]);
assert.deepEqual(forReview('downloads', [file], 'report'), [{ filename: 'report (1).pdf', state: 'complete' }]);

const libUrl = 'chrome-extension://unit/library.html', popupUrl = libUrl.replace('library.html', 'popup.html');
const tabDoc = { contextType: 'TAB', documentId: 'doc', documentUrl: libUrl, tabId: 5, incognito: false };
const popupDoc = { contextType: 'POPUP', documentId: 'popup', documentUrl: popupUrl, incognito: false };
const sender = { id: 'unit', url: libUrl, documentId: 'doc', frameId: 0, tab: { id: 5, incognito: false } };
const popupSender = { id: 'unit', url: popupUrl, documentId: 'popup' };
let contexts = [tabDoc, popupDoc], enabled = true, rx, revokeSource, time = 10000, token = 0;
const signal = [];
const runtime = { id: 'unit', getURL: f => 'chrome-extension://unit/' + f,
  sendMessage: async message => { signal.push(message); },
  getContexts: async f => contexts.filter(item => f.documentUrls.includes(item.documentUrl) &&
    f.contextTypes.includes(item.contextType) && (!f.documentIds || f.documentIds.includes(item.documentId)) &&
    (!f.tabIds || f.tabIds.includes(item.tabId))),
  onMessage: { addListener: fn => { rx = fn; } } };
const env = vm.createContext({ chrome: { runtime, permissions: { contains: async () => enabled, onRemoved: { addListener: fn => { revokeSource = fn; } } } }, URL,
  crypto: { randomUUID: () => 'request-' + (++token) }, Date: { now: () => time } });
vm.runInContext(await readFile(files('library-requests.js'), 'utf8'), env);
const requests = env.dshLibraryRequests;
const native = params => JSON.parse(JSON.stringify(requests.handle(params, () => enabled)));
const ui = (msg, from = sender) => new Promise(resolve => rx(msg, from, value => resolve(JSON.parse(JSON.stringify(value)))));
const seek = { source: 'bookmarks', query: 'report' };
const id = native(seek).requestId;
const anotherChat = params => JSON.parse(JSON.stringify(requests.handle(params, () => true)));
assert.deepEqual(anotherChat(seek), { status: 'busy' });
assert.deepEqual(anotherChat({ requestId: 'guessed-token' }), { status: 'expired' });
assert.equal(native({ ...seek, query: 'another report' }).status, 'busy');
assert.throws(() => native({ ...seek, results: [] }));
assert.throws(() => native({ source: 'history', query: 'x' }));
assert.equal((await ui({ type: 'library-pending' }, popupSender)).pending, true);
assert.equal((await ui({ type: 'library-review-status' }, popupSender)).status, 'unavailable');
assert.equal((await ui({ type: 'library-review-status' }, { ...sender, tab: { id: 5, incognito: true } })).status, 'unavailable');
assert.equal((await ui({ type: 'library-review-status' }, { ...sender, frameId: 1 })).status, 'unavailable');
assert.equal((await ui({ type: 'library-review-status' }, { ...sender, url: 'https://example.test/' })).status, 'unavailable');
assert.equal((await ui({ type: 'library-review-status' })).query, 'report');
const view = await ui({ type: 'library-review-preview', requestId: id, items: [
  { title: 'Report', url: 'https://example.test/docs/report?q=private#fragment' },
  { title: 'Invite', url: 'https://example.test/invite/123456789' },
  { title: 'Bad', url: 'https://alice:pw@example.test/docs' },
  { title: 'Bad store', url: 'https://chromewebstore.google.com/detail/test' },
] });
assert.deepEqual(view.items, [{ title: 'Report', url: 'https://example.test/docs/report' }, { title: 'Invite', url: 'https://example.test/' }]);
assert.equal(native({ requestId: id }).status, 'pending');
const share = { type: 'library-review-share', requestId: id, token: view.token, indices: [0] };
for (const indices of [[], [0, 0], [2], Array.from({ length: 11 }, (_, n) => n)]) assert.equal((await ui({ ...share, indices })).status, 'unavailable');
assert.equal((await ui(share, { ...sender, url: 'https://example.test/' })).status, 'unavailable');
contexts.push({ ...tabDoc, documentId: 'other', tabId: 6 });
assert.equal((await ui(share, { ...sender, documentId: 'other', tab: { id: 6 } })).status, 'unavailable');
assert.equal((await ui(share)).status, 'ready');
assert.deepEqual(anotherChat(seek), { status: 'busy' }, 'A second chat must not acquire the ID of a result ready for delivery.');
assert.deepEqual(anotherChat({ requestId: 'guessed-token' }), { status: 'expired' });
assert.deepEqual(native({ requestId: id }).results, [view.items[0]]);
assert.deepEqual(native({ requestId: id }), { status: 'expired' });
assert.ok(signal.every(message => Object.keys(message).join() === 'type' && message.type === 'library-state-changed'));
const second = native({ source: 'downloads', query: 'report' }).requestId;
const sideDoc = { contextType: 'SIDE_PANEL', documentId: 'panel', documentUrl: libUrl, incognito: false };
contexts = [sideDoc]; const side = { id: 'unit', url: libUrl, documentId: 'panel', frameId: 0 };
const download = await ui({ type: 'library-review-preview', requestId: second, items: [{ filename: finalPath, state: 'complete', id: 8, url: urls[0] }] }, side);
assert.deepEqual(download.items, [{ filename: 'report (1).pdf', state: 'complete' }]);
revokeSource({ permissions: ['history'] });
revokeSource({ permissions: ['downloads'] });
assert.equal((await ui({ type: 'library-review-share', requestId: second, token: download.token, indices: [0] }, side)).status, 'unavailable');
assert.equal((await ui({ type: 'library-review-decline', requestId: second }, side)).status, 'declined');
assert.equal(native({ requestId: second }).status, 'declined');
const third = native(seek).requestId; time += 180001;
assert.equal(native({ requestId: third }).status, 'expired');
const fourth = native(seek).requestId; assert.notEqual(fourth, third); requests.reset(); assert.equal(native({ requestId: fourth }).status, 'expired');
const fifth = native(seek).requestId; enabled = false; assert.equal(native({ requestId: fifth }).status, 'expired');
enabled = true;
const sixth = native(seek).requestId;
const safe = await ui({ type: 'library-review-preview', requestId: sixth, items: [{ title: 'Example', url: urls[0] }] }, side);
revokeSource({ permissions: ['sessions'] });
assert.equal((await ui({ type: 'library-review-share', requestId: sixth, token: safe.token, indices: [0] }, side)).status, 'ready');
revokeSource({ permissions: ['bookmarks'] });
assert.equal(native({ requestId: sixth }).status, 'expired', 'Revocation before collection also discards an approved result.');
console.log('PASS browser library: five optional sources, downloads, regular tabs and side panels, local preview, selective single-use sharing and cleanup.');
