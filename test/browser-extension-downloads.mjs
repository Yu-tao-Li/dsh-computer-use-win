import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BrowserLane, reportDownloads } from '../mcp/browser.mjs';
import '../extension/debug-policy.js';
import '../extension/task-downloads.js';

// A previous transfer finishes during a new download with the same name.
// The action only reports the new one, and a tab read still gets the first.
for (const id of [{ cdpGuid: 'g1' }, { recordId: 'r1' }, { chromeDownloadId: 11 }]) {
  const browser = {}, tab = { key: 't', browser, extensionTabId: 9, downloads: [] };
  const lane = { tabs: new Map([[tab.key, tab]]) };
  const sync = fields => BrowserLane.prototype.syncDownloadLedgerToTab.call(lane, browser,
    { tabId: 9, suggestedFilename: 'report.txt', transfer: 'completed', ...fields });
  sync({ ...id, transfer: 'started' });
  const before = tab.downloads.slice();
  sync({ ...id, recordId: 'r1' });
  assert.notEqual(tab.downloads[0], before[0]);
  sync({ recordId: 'r2', cdpGuid: 'g2', chromeDownloadId: 12 });
  assert.deepEqual(reportDownloads(tab, before).map(d => d.recordId), ['r2']);
  assert.deepEqual(reportDownloads(tab).map(d => d.recordId), ['r1']);
  assert.deepEqual(reportDownloads(tab), []);
}

const d = globalThis.dshTaskDownloads;
const optIn = { behavior: 'default', eventsEnabled: true };
const page = 'https://files.example.test/page';
const target = 'https://files.example.test/notes?token=fixture';
const release = { type: 'mouseReleased', button: 'left', x: 32, y: 32 };
const events = [];
const emit = (method, params) => events.push({method, params});
const begin = (guid, overrides = {}) => ({frameId: 'root', guid, url: target, suggestedFilename: 'notes.txt', ...overrides});
const progress = (guid, state) => ({guid, state, receivedBytes: 14, filePath: 'unverified', privateField: 'irrelevant'});

function commands(href = target, doc = page) {
  return async (method, params) => {
    if (method === 'Page.getFrameTree') return {frameTree: {frame: {id:'root', url:doc}}};
    if (method === 'Page.createIsolatedWorld') { assert.equal(params.frameId,'root'); return {executionContextId:3}; }
    assert.equal(method, 'Runtime.callFunctionOn');
    assert.equal(params.executionContextId, 3);
    assert.deepEqual(params.arguments, [{value:32}, {value:32}]);
    return {result:{value:href}};
  };
}
const armClick = (href, live = () => true) => d.arm(9,'Input.dispatchMouseEvent',release,commands(href),live);
const fire = (id, p) => d.event(id,'Page.downloadWillBegin',p,emit);
const advance = (id, p) => d.event(id,'Page.downloadProgress',p,emit);

for (const handshake of [null, {behavior:'allow', eventsEnabled:true}, {...optIn, downloadPath:'ignored'}, {behavior:'default'}]) {
  d.negotiate(handshake);
  assert.equal(await armClick(), null);
  fire(9,begin('unnegotiated'));
}
assert.deepEqual(events, []);
d.negotiate(optIn);
for (const address of ['https://other.example.test/download','file:///test.txt','about:blank','data:text/plain,example','']) {
  assert.equal(await armClick(address), null);
}
assert.equal(await armClick(target, () => false), null);
assert.equal(await d.arm(9,'Input.dispatchMouseEvent',{...release,button:'right'},commands(),()=>true),null);
assert.equal(await d.arm(9,'Input.dispatchMouseEvent',{...release,type:'mouseMoved'},commands(),()=>true),null);
let intent = await armClick();
assert.ok(intent);
fire(8,begin('another-tab'));
fire(9,begin('child',{frameId:'iframe'}));
fire(9,begin('wrong-url',{url:'https://files.example.test/unrelated'}));
fire(9,begin('invalid-name',{suggestedFilename:'other/private.txt'}));
advance(9,progress('no-begin','completed'));
assert.deepEqual(events, []);
fire(9,begin('ordinary'));
advance(9,progress('ordinary','completed'));
assert.deepEqual(events, [], 'No events leave a tab before its actual click succeeds');
d.dispatched(intent,{},false,emit);
assert.deepEqual(events.splice(0), [
  {method:'Browser.downloadWillBegin',params:{frameId:'root',guid:'ordinary',suggestedFilename:'notes.txt',url:''}},
  {method:'Browser.downloadProgress',params:{guid:'ordinary',state:'completed',receivedBytes:14}}
]);
advance(9,progress('ordinary','completed'));
assert.deepEqual(events, []);

intent = await armClick();
d.dispatched(intent,{},false,emit);
fire(9,begin('interrupted'));
advance(8,progress('interrupted','completed'));
advance(9,progress('interrupted','canceled'));
assert.deepEqual(events.map(e=>e.params.state).filter(Boolean),['canceled']);
events.length=0;

for (const loseAccess of [()=>d.forget(9), ()=>d.clear(), ()=>d.onUrl(9,'https://new.example.test/'), ()=>d.negotiate(null)]) {
  d.negotiate(optIn);
  intent=await armClick(); d.dispatched(intent,{},false,emit); fire(9,begin('old')); events.length=0;
  loseAccess(); advance(9,progress('old','completed')); assert.deepEqual(events,[]);
}
d.negotiate(optIn);
intent=await armClick(); d.dispatched(intent,{},false,emit); fire(9,begin('old-document'));
events.length=0;
d.forget(9,emit);
advance(9,progress('old-document','completed'));
assert.deepEqual(events.splice(0), [
  {method:'Browser.downloadProgress',params:{guid:'old-document',state:'trackingEnded'}}
]);
d.negotiate(optIn);
intent=await armClick(); assert.equal(await armClick(),null);
d.dispatched(intent,{},false,emit); fire(9,begin('overlap')); assert.deepEqual(events,[]);
intent=await armClick();fire(9,begin('first'));fire(9,begin('second'));
d.dispatched(intent,{},false,emit);assert.deepEqual(events,[]);

for (const reply of [{isDownload:false,frameId:'root'},{isDownload:true,frameId:'other'},null]) {
  const nav=await d.arm(9,'Page.navigate',{url:target},commands(),()=>true);
  fire(9,begin('not-navigation'));d.dispatched(nav,reply,true,emit);assert.deepEqual(events,[]);
}
intent=await d.arm(9,'Page.navigate',{url:target},commands(),()=>true);
d.dispatched(intent,{frameId:'root',isDownload:true},true,emit);fire(9,begin('navigation'));
advance(9,progress('navigation','completed'));assert.equal(events.at(-1).params.state,'completed');
for (const dir of ['../extension', '../extension-firefox']) {
  const zh = JSON.parse(readFileSync(new URL(`${dir}/_locales/zh_CN/messages.json`, import.meta.url), 'utf8'));
  const en = JSON.parse(readFileSync(new URL(`${dir}/_locales/en/messages.json`, import.meta.url), 'utf8'));
  assert.equal(zh.settings_perm_downloads?.message, '任务下载与记录查询');
  assert.equal(en.settings_perm_downloads?.message, 'Task downloads and history search');
}
console.log('Task downloads: negotiated, scoped top-level clicks and navigations; progress, revocation and ambiguity checked.');
