import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { BrowserLane } from '../mcp/browser.mjs';
import { compileWithCsc, cscPath } from '../mcp/browser-extension-install.mjs';
const repo = fileURLToPath(new URL('..', import.meta.url));
const edge = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles].filter(Boolean)
  .map(dir => path.join(dir, 'Microsoft', 'Edge', 'Application', 'msedge.exe')).find(file => existsSync(file));
if (!edge) { throw Error('Missing Edge'); }

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-extension-'));
const HOST = `com.dsh.computer_use.test${randomBytes(4).toString('hex')}`;
const REG = `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${HOST}`;
const extension = path.join(root, 'extension'), host = path.join(root, 'host'), profile = path.join(root, 'profile');
await mkdir(host, { recursive: true });
await cp(path.join(repo, 'source-copy', 'extension'), extension, { recursive: true });
const sw = await readFile(path.join(extension, 'sw.js'), 'utf8');
assert.ok(sw.includes("const HOST = 'com.dsh.computer_use';"));
await writeFile(path.join(extension, 'sw.js'), sw.replace("const HOST = 'com.dsh.computer_use';", `const HOST = '${HOST}';`));
const manifestFile = path.join(extension, 'manifest.json');
const { key, version: shipped } = JSON.parse(await readFile(manifestFile, 'utf8'));
const id = [...createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 32)].map(c => String.fromCharCode(97 + parseInt(c, 16))).join('');

const pipe = `\\\\.\\pipe\\wcu-extension-test-${randomBytes(6).toString('hex')}`;
const secretFile = path.join(host, 'secret');
await writeFile(secretFile, randomBytes(32));
await cp(path.join(repo, 'extension-host', 'host.mjs'), path.join(host, 'host.mjs'));
await writeFile(path.join(host, 'host-config.json'), JSON.stringify({ pipe, secretFile, extensionDir: extension }));
await writeFile(path.join(host, 'host.cmd'), `@"${process.execPath}" "%~dp0host.mjs" %*\r\n`);
// The host the plugin prefers: compiled from browser-host.cs with the Windows
// csc. Without csc the Node host stands in, as it does for the plugin.
const program = cscPath() ? 'browser-host.exe' : 'host.cmd';
if (program === 'browser-host.exe') await compileWithCsc(path.join(repo, 'extension-host', 'browser-host.cs'), path.join(host, program));
const manifest = path.join(host, `${HOST}.json`);
await writeFile(manifest, JSON.stringify({ name: HOST, description: 'DSH extension test host', path: program, type: 'stdio', allowed_origins: [`chrome-extension://${id}/`] }));
const reg = (...args) => spawnSync('reg', args, { encoding: 'utf8' });
assert.equal(reg('add', REG, '/ve', '/t', 'REG_SZ', '/d', manifest, '/f').status, 0);

import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
const candidate = process.env.REVISION === 'candidate';
const quietMs = ms => new Promise(done => setTimeout(done, ms));
const hits = new Map();
const icons = { broken: '<link rel="shortcut icon" href="/missing.ico">', missing: '', valid: '<link rel="icon" href="/own.svg">' };
const site = http.createServer((req, res) => {
  const route = req.url.slice(1);
  hits.set(route, 1 + (hits.get(route)||0));
  res.setHeader('Cache-Control', 'no-cache');
  if (route==='own.svg') {
    res.setHeader('Content-Type','image/svg+xml');
    return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle fill="red" cx="16" cy="16" r="12"/></svg>');
  }
  if (route==='favicon.ico' || route==='missing.ico') { res.writeHead(404);return res.end(); }
  res.setHeader('Content-Type','text/html');
  res.end('<!doctype html><head>'+(icons[route]||'')+'<title>Icon case '+route+'</title>'+
    '<script>window.writes=[];new MutationObserver(changes=>{for(const c of changes) if(c.target.nodeName==="LINK" || c.type==="childList") writes.push(c.type)}).observe(document.head,{subtree:true,attributes:true,childList:true})</script>'+
    '</head><body><h1>Visible test '+route+'</h1></body>');
});
await new Promise(resolve=>site.listen(0,'127.0.0.1',resolve));
const base = 'http://127.0.0.1:'+site.address().port+'/';
const url = base+'start';
const stateFile = path.join(root, 'control', 'browser-extension.json'), seenFile = path.join(host, 'seen.json');
// Connect browser is on as well, and "the user's Edge" has remote debugging
// on (a DevToolsActivePort in a temporary LOCALAPPDATA): the extension's
// connection must be the only one offered.
const fakeLocal = path.join(root, 'local');
await mkdir(path.join(fakeLocal, 'Microsoft', 'Edge', 'User Data'), { recursive: true });
await writeFile(path.join(fakeLocal, 'Microsoft', 'Edge', 'User Data', 'DevToolsActivePort'), '9\n/devtools/browser/00000000-0000-0000-0000-000000000000\n');
const laneEnv = { ...process.env, WCU_BROWSER_APP: 'edge', WCU_BROWSER_ATTACH_USER: '1', LOCALAPPDATA: fakeLocal, WCU_BROWSER_EXTENSION_PIPE: pipe, WCU_BROWSER_EXTENSION_SECRET_FILE: secretFile,
  WCU_BROWSER_EXTENSION_STATE_FILE: stateFile, WCU_BROWSER_EXTENSION_SEEN_FILE: seenFile,
  WCU_USER_TABS_FILE: path.join(root, 'user-tabs.json'), WCU_ALLOWED_UPLOAD_ROOTS: root };
delete laneEnv.WCU_BROWSER_CDP_URL;
const stops = [];
const newLane = () => { const lane = new BrowserLane({ env: laneEnv }); lane.onUserStop = reason => stops.push(reason); return lane; };
let lane = newLane();
const listed = async () => (await lane.annotateWindows({ windows: [] })).browserLane.browsers.find(item => item.source === 'extension');
const waitFor = async (check, ms = 20000) => {
  for (const until = Date.now() + ms; Date.now() < until; await new Promise(r => setTimeout(r, 200))) { const value = await check(); if (value) return value; }
  throw new Error('timed out waiting');
};
const pageText = result => result.text ?? result.page ?? JSON.stringify(result);
async function devtools() {
  const [port, target] = (await waitFor(async () => { try { return await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8'); } catch { return null; } })).split('\n');
  const socket = new WebSocket(`ws://127.0.0.1:${port}${target.trim()}`);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let next = 0; const pending = new Map();
  socket.onmessage = event => { const message = JSON.parse(event.data); const waiter = pending.get(message.id); if (!waiter) return; pending.delete(message.id); message.error ? waiter.reject(new Error(message.error.message)) : waiter.resolve(message.result); };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => { const n = ++next; pending.set(n, { resolve, reject }); socket.send(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) })); });
  const worker = async expression => {
    const { targetInfos } = await send('Target.getTargets');
    const sw = targetInfos.find(info => info.type === 'service_worker' && info.url.startsWith(`chrome-extension://${id}/`));
    assert.ok(sw, 'the extension runs its service worker');
    const { sessionId } = await send('Target.attachToTarget', { targetId: sw.targetId, flatten: true });
    try { return (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId)).result.value; }
    finally { await send('Target.detachFromTarget', { sessionId }).catch(() => { }); }
  };
  async function activeIcon(pageUrl){
    const rows=await (await fetch('http://127.0.0.1:'+port+'/json/list',{signal:AbortSignal.timeout(4000)})).json();
    const descriptor=rows.find(t=>t.type==='page'&&t.url===pageUrl);
    assert.ok(descriptor,'Edge must report the active tab');
    return classify(descriptor.faviconUrl);
  }
  return { send, worker, activeIcon, close: () => socket.close() };
}

// Tests use the isolated browser's DevTools connection to see the same rendered
// page as the user. The plugin talks to the browser only through its native host.
async function fixturePage(tools, url) {
  const target = await waitFor(async () =>
    (await tools.send('Target.getTargets')).targetInfos.find(info => info.type === 'page' && info.url === url));
  const { sessionId } = await tools.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  const send = (method, params = {}) => tools.send(method, params, sessionId);
  const evaluate = async expression => {
    const value = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    assert.ok(!value.exceptionDetails, value.exceptionDetails?.exception?.description);
    return value.result.value;
  };
  async function cursor() {
    const { root } = await send('DOM.getDocument');
    const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: '[data-dsh-browser-status]' });
    if (!nodeId) return null;
    const { node } = await send('DOM.describeNode', { nodeId, depth: -1, pierce: true });
    const shadow = node.shadowRoots?.find(item => item.shadowRootType === 'closed');
    assert.ok(shadow, 'The visual cursor has its own closed shadow');
    const descendants = item => [item, ...(item.children ?? []).flatMap(descendants)];
    const children = descendants(shadow);
    assert.ok(!children.some(item => ['BUTTON', 'INPUT', 'A'].includes(item.nodeName)), 'The page indicator has no interactive controls');
    assert.ok(!children.some(item => item.nodeType === 3 && /DSH 正在使用|DSH is using|^Stop$|^停止$/.test(item.nodeValue)), 'The indicator has no work or stop copy');
    const layer = children.find(item => item.attributes?.some((key, index, attrs) =>
      key === 'class' && attrs[index + 1]?.split(' ').includes('layer')));
    assert.ok(layer, 'There is an indicator layer');
    const pointer = children.find(item => item.attributes?.some((key, index, attrs) =>
      key === 'class' && attrs[index + 1]?.split(' ').includes('pointer')));
    assert.ok(pointer, 'There is a visual cursor');
    return {
      on: pointer.attributes[pointer.attributes.indexOf('class') + 1].split(' ').includes('on'),
      working: layer.attributes[layer.attributes.indexOf('class') + 1].split(' ').includes('working'),
    };
  }
  return { send, evaluate, cursor, close: () => tools.send('Target.detachFromTarget', { sessionId }) };
}
let child, tools;
const activePort = path.join(profile,'DevToolsActivePort');
async function open(first) {
  const last = existsSync(activePort) ? readFileSync(activePort,'utf8') : '';
  child = spawn(edge,[`--user-data-dir=${profile}`,`--load-extension=${extension}`,'--remote-debugging-port=0',
    '--no-first-run','--no-default-browser-check','--disable-sync','--disable-background-mode',
    ...(first ? [url] : Object.keys(icons).map(k=>base+k))],{stdio:'ignore',windowsHide:true});
  await waitFor(async()=>{try{const marker=await readFile(activePort,'utf8');return marker!==last && marker.includes('/devtools/browser/');}catch{return false;}});
  tools=await devtools();
  console.log('EDGE',process.env.REVISION,shipped,(await tools.send('Browser.getVersion')).product,first?'first':'restart');
}
async function end() {
  const done=once(child,'exit');
  await tools.send('Browser.close').catch(()=>{});
  await done;
  tools.close(); tools=null; child=null;
}
const classify = uri => !uri?'none':uri.startsWith('data:image/svg+xml,')?'badge':uri===base+'own.svg'?'own':'other';
function reportStore(phase) {
  const db=new DatabaseSync(path.join(profile,'Default','Favicons'),{readOnly:true});
  const rows={};
  try {
    for (const key of Object.keys(icons)) {
      rows[key]=db.prepare('SELECT f.url FROM icon_mapping m JOIN favicons f ON f.id=m.icon_id WHERE m.page_url=?').all(base+key).map(r=>classify(r.url));
    }
  } finally { db.close(); }
  console.log('DATABASE',phase,JSON.stringify(rows));
  return rows;
}
async function currentIcon(k) {
  return classify(await tools.worker('chrome.tabs.query({}).then(rows=>rows.find(r=>r.url==='+JSON.stringify(base+k)+')?.favIconUrl || "")'));
}
const seen=[];
try {
  await open(true);
  const entry = await waitFor(async()=>{ const e=await listed(); return e?.tabs.some(t=>t.title==='Icon case start') && e; });
  assert.equal(entry.status,'connected');
  for(const k of Object.keys(icons)){
    const currentUrl=base+k;
    const tab=(await lane.run('set_value',{elementId:entry.id+':new-tab',value:currentUrl},{})).meta.opened;
    await waitFor(()=>lane.tabs.get(tab.id)?.sessionId===null,19000);
    const page=await fixturePage(tools,currentUrl);
    try {
      lane.seriesActive=()=>true;
      await page.send('Page.bringToFront');
      const reading = await lane.run('tree',{browserTab:tab.id},{});
      assert.ok(pageText(reading).includes('Visible test '+k));
      const initial=await page.cursor();
      console.log('READ',k,'indicator',initial?.working,'writes',await page.evaluate('writes.length'));
      if (!initial?.working) await lane.run('move',{browserTab:tab.id,x:110,y:100},{});
      await waitFor(async()=>Boolean((await page.cursor())?.working));
      const during = await page.evaluate('({href:document.querySelector("link[rel~=icon]")?.href || "", title:document.title, changes:writes.length})');
      assert.equal(during.title,'Icon case '+k);
      await quietMs(1300);
      const whileActive=await currentIcon(k);
      lane.seriesActive=()=>false;
      await waitFor(()=>lane.tabs.get(tab.id)?.sessionId===null,19000);
      await waitFor(async()=>!(await page.cursor())?.working);
      await quietMs(550);
      const after = await page.evaluate('({href:document.querySelector("link[rel~=icon]")?.href || "", title:document.title, changes:writes.length})');
      assert.equal(after.title,'Icon case '+k);
      const idle=await currentIcon(k);
      const readback=[];
      for (const ignoreCache of [false,true]) {
        const count=hits.get(k);
        await page.send('Page.reload',{ignoreCache});
        await waitFor(async()=>hits.get(k)>count && await page.evaluate('document.readyState==="complete"').catch(()=>false));
        await quietMs(900);
        readback.push(await currentIcon(k));
      }
      console.log('ICON',k,JSON.stringify({writes:[during.changes,after.changes],link:classify(during.href),whileActive,idle,readback}));
      seen.push([k,during,after,whileActive,idle,...readback]);
    } finally {lane.seriesActive=()=>false;await page.close().catch(()=>{});}
  }
  const verifyIcons={};
  for(const key of Object.keys(icons)){
    const fromTabs=await currentIcon(key);
    const fromEdge=await tools.activeIcon(base+key);
    verifyIcons[key]={fromTabs,fromEdge};
  }
  console.log('CROSS_CHECK',JSON.stringify(verifyIcons));
  await end();
  const first=reportStore('closed');
  await open(false);
  const restart={};
  // Cross-check the browser's own active tab metadata without re-awakening the extension.
  for (const k of Object.keys(icons)){
    const page=await fixturePage(tools,base+k);
    await page.send('Page.bringToFront');
    await waitFor(()=>page.evaluate('document.readyState==="complete"').catch(()=>false));
    await quietMs(1100);
    restart[k]=await tools.activeIcon(base+k);
    await page.close();
  }
  console.log('RELOADED',JSON.stringify(restart));
  await end();
  const last=reportStore('restarted-then-closed');
  for(const {fromTabs,fromEdge} of Object.values(verifyIcons))assert.equal(fromEdge,fromTabs);
  assert.equal(verifyIcons.valid.fromEdge,'own');
  assert.equal(restart.valid,'own');
  if(!candidate) assert.equal(restart.missing,'badge');
  assert.ok(hits.get('missing.ico')>0);
  assert.ok(hits.get('own.svg')>0);
  assert.ok(last.valid.includes('own'),'valid control must persist');
  for (const [k,during,after,...indicators] of seen){
    if(candidate){
      assert.equal(during.changes,0); assert.equal(after.changes,0);
      assert.ok(![...indicators,...first[k],...last[k],restart[k]].includes('badge'));
      if(k==='valid') assert.equal(restart.valid,'own');
    }else{
      assert.equal(classify(during.href),'badge');
      assert.ok(after.changes>0);
      if(k==='broken') {
        assert.ok(first.broken.includes('badge'));
        assert.ok(last.broken.includes('badge'));
        assert.equal(restart.broken,'badge');
      }
    }
  }
  console.log('PERSISTED',process.env.REVISION, 'brokenBadge', last.broken.includes('badge'), 'missingBadge',last.missing.includes('badge'));
} finally {
  tools?.close();lane?.close();
  if(child && child.exitCode===null) child.kill();
  reg('delete', REG, '/f');
  site.close();
}
