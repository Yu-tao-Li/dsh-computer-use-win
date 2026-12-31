// The DSH browser extension end to end, headless. Edge loads a temporary copy
// of extension/; the extension starts the prototype host through native
// messaging (a test-only host name, registered under HKCU and removed at the
// end); the host answers the lane's pipe challenge; the lane then drives the
// tab through chrome.debugger. Only a temporary Edge profile is used.
//
// Covered: connecting with no prompt, the approval for an existing tab, the
// outline of a cross-site (out-of-process) frame and a click in it, trusted
// clicks, typing, a dialog, a screenshot, refusing an unattended file upload, a new tab, letting go of
// the tab after DSH's turn, the state files the settings page reads, a server
// restart, the extension reloading itself when a newer copy arrives, and Stop
// in the popup stopping DSH's turn.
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
import '../extension/debug-policy.js';
import { supportsExtensionPolicy } from '../mcp/browser-extension.mjs';

assert.equal(supportsExtensionPolicy({version: '0.1.1', tabPolicy: 1}), true);
assert.equal(supportsExtensionPolicy({version: '0.1.2'}), true);
for (const hello of [null, {}, {tabPolicy: 1}, {version: '0.1.1'}, {version: '0.1.1', tabPolicy: '1'},
  {version: '0.1.2', tabPolicy: 0}, {version: '1.0'}]) {
  assert.equal(supportsExtensionPolicy(hello), false);
}

const policy = globalThis.dshDebugPolicy;
for (const [method, params] of [
  ['DSH.elementFunction', { operation:'selectOption', objectId:'example', arguments:[{value:'West'},{value:'other'}] }],
  ['DSH.elementFunction', { operation:'selectOption', objectId:'example', arguments:[{value:'West'},{value:'label',objectId:'other'}] }],
  ['DSH.elementFunction', { operation:'setValue', objectId:'example', arguments:[{value:'West'},{value:'label'}] }],
  ['Example.unavailable', {}], ['Runtime.evaluate', { expression: '1' }],
  ['Runtime.callFunctionOn', { functionDeclaration: 'function () { return 1; }' }],
  ['Page.addScriptToEvaluateOnNewDocument', { source: '1' }],
  ['Page.reload', { scriptToEvaluateOnLoad: '1' }], ['Page.navigate', { url: 'about:settings' }],
  ['DSH.expression', { operation: 'unlisted' }], ['DSH.elementFunction', { operation:'isConnected', objectId:'example', arguments:[{value:'extra'}] }]
]) {
  let sent = false;
  await assert.rejects(policy.command(method, params, async () => { sent=true; }), /unavailable/);
  assert.equal(sent, false);
}
assert.deepEqual(policy.event('Network.requestWillBeSent', {
  requestId:'example',type:'Document',request:{headers:{Authorization:'fixture',Cookie:'fixture'},postData:'fixture'}
}), {requestId:'example',type:'Document'});
assert.equal(policy.event('Example.unlistedEvent',{value:'fixture'}), null);
assert.deepEqual(await policy.command('DOM.describeNode',{backendNodeId:1},async()=>({node:{
  nodeType:1,backendNodeId:1,attributes:['type','text','value','fixture','autocomplete','off']
}})),{node:{nodeType:1,backendNodeId:1,attributes:['type','text','autocomplete','off']}});
const protectedTree=await policy.command('Accessibility.getFullAXTree',{},async method=>{
  if(method==='DOM.describeNode') return {node:{attributes:['autocomplete','one-time-code']}};
  return {nodes:[{backendDOMNodeId:1,name:{type:'string',value:'fixture'},value:{type:'string',value:'fixture',sources:['fixture']}}]};
});
assert.ok(!JSON.stringify(protectedTree).includes('fixture'),'Sensitive input values and provenance are removed before native messaging');

const repo = fileURLToPath(new URL('..', import.meta.url));
{
  const popupSrc = readFileSync(path.join(repo, 'extension', 'popup.js'), 'utf8');
  const startIdx = popupSrc.indexOf("const BRAND_PREFIX = 'Computer Use Win';");
  const callSnippet = "renderExtensionName($('extension-name'), text('name'));";
  const endIdx = popupSrc.indexOf(callSnippet, startIdx);
  assert.ok(startIdx >= 0 && endIdx > startIdx, 'extension/popup.js must define and invoke renderExtensionName');
  const splitBox = {
    document: {
      createElement: tag => ({ tagName: tag.toUpperCase(), textContent: '' }),
    },
  };
  vm.runInNewContext(popupSrc.slice(startIdx, endIdx), splitBox, { filename: 'extension/popup.js' });
  const runSplit = input => {
    let nodes = [];
    const el = { replaceChildren(...args) { nodes = args; } };
    splitBox.renderExtensionName(el, input);
    return nodes;
  };
  for (const [fullName, expectedSuffix] of [
    ['Computer Use Win 浏览器连接扩展', '浏览器连接扩展'],
    ['Computer Use Win Browser Connector', 'Browser Connector'],
  ]) {
    const nodes = runSplit(fullName);
    assert.equal(nodes.length, 3, `Expected 2 spans + space for "${fullName}"`);
    assert.deepEqual(nodes[0], { tagName: 'SPAN', textContent: 'Computer Use Win' });
    assert.equal(nodes[1], ' ');
    assert.deepEqual(nodes[2], { tagName: 'SPAN', textContent: expectedSuffix });
  }
  for (const unsplit of ['Computer Use Win', 'Custom Brand', 'Computer Use Windows']) {
    assert.deepEqual(runSplit(unsplit), [unsplit], `Must keep "${unsplit}" unsplit as single text node`);
  }
}
const edge = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles].filter(Boolean)
  .map(dir => path.join(dir, 'Microsoft', 'Edge', 'Application', 'msedge.exe')).find(file => existsSync(file));
if (!edge) { console.log(JSON.stringify({ skipped: 'Microsoft Edge is not installed' })); process.exit(0); }

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-extension-'));
const HOST = `com.dsh.computer_use.test${randomBytes(4).toString('hex')}`;
const REG = `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${HOST}`;
const extension = path.join(root, 'extension'), host = path.join(root, 'host'), profile = path.join(root, 'profile');
await mkdir(host, { recursive: true });
await cp(path.join(repo, 'extension'), extension, { recursive: true });
const sw = await readFile(path.join(extension, 'sw.js'), 'utf8');
assert.ok(sw.includes("const HOST = 'com.dsh.computer_use';"));
// After a Stop the copy refuses to attach for 1.5 s instead of 10 s, so the
// test need not wait long before the next part.
assert.ok(sw.includes('const USER_STOP_MS = 10000;'));
await writeFile(path.join(extension, 'sw.js'), sw.replace("const HOST = 'com.dsh.computer_use';", `const HOST = '${HOST}';`).replace('const USER_STOP_MS = 10000;', 'const USER_STOP_MS = 1500;'));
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

// localhost is another site than 127.0.0.1, so its frame runs in a renderer of its own.
let otherSite = '';
const originalIcon = 'data:image/svg+xml,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22/%3E';
const route = (request, response) => {
  const pathname = new URL(request.url, 'http://fixture').pathname;
  if (pathname === '/delayed-image') {
    setTimeout(() => {
      response.writeHead(200, { 'content-type': 'image/gif', 'cache-control': 'no-store' });
      response.end(Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==','base64'));
    }, 3200);
    return;
  }
  const pages = {
    '/page': '<!doctype html><meta charset="utf-8"><title>Extension fixture</title><h1 id="state">Waiting</h1>' +
      '<select aria-label="Region"><option value="east">West</option><option value="West">North</option><option value="east">South</option></select>' +
      '<button onclick="document.getElementById(\'state\').textContent=\'Clicked \' + event.isTrusted">Press me</button>' +
      '<label>Name <input oninput="document.getElementById(\'echo\').textContent=\'Typed \' + this.value"></label><p id="echo"></p>' +
      '<button onclick="alert(\'Hello from the page\')">Raise alert</button>' +
      '<label>Attachment <input type="file" onchange="document.getElementById(\'file\').textContent=\'Chose \' + this.files[0].name"></label><p id="file"></p>' +
      `<iframe title="Other site" src="${otherSite}/frame" width="320" height="90"></iframe>`,
    '/frame': '<!doctype html><meta charset="utf-8"><title>Frame</title><button onclick="this.textContent=\'Frame clicked \' + event.isTrusted">Inside frame</button>',
    '/second': `<!doctype html><title>Second page</title><link id="fixture-icon" rel="icon" href="${originalIcon}"><p>Second fixture</p>`,
    '/broken-favicon': '<!doctype html><head><title>Broken favicon</title><link id="broken-icon" rel="shortcut icon" href="/missing.ico">' +
      '<script>window.__headMutations=[];new MutationObserver(l=>{for(const m of l)window.__headMutations.push(m.type+":"+(m.attributeName||""))}).observe(document.head,{childList:true,subtree:true,attributes:true,attributeFilter:["href","rel"]});</script>' +
      '</head><body><p>Broken favicon fixture</p></body>',
    '/ready-before-load': `<!doctype html><title>Early input</title><link id="fixture-icon" rel="icon" href="${originalIcon}">` +
      '<button id="semantic" onclick="this.dataset.clicked=document.readyState + event.isTrusted">First action</button>' +
      '<button id="point" onclick="this.dataset.clicked=document.readyState + event.isTrusted">Second action</button>' +
      '<img src="/delayed-image" alt="Slow fixture image">',
  };
  const body = pages[pathname];
  response.writeHead(body ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' });
  response.end(body ?? 'not found');
};
const site = http.createServer(route), other = http.createServer(route);
await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
await new Promise(resolve => other.listen({ port: 0, host: '::', ipv6Only: false }, resolve));
otherSite = `http://localhost:${other.address().port}`;
const url = `http://127.0.0.1:${site.address().port}/page?token=secret`;
const upload = path.join(root, 'note.txt');
await writeFile(upload, 'extension upload');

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
// The test's own DevTools port reaches the extension's service worker (for
// Stop in the popup); the lane never uses it.
const browserProcess = spawn(edge, ['--headless=new', `--user-data-dir=${profile}`, `--load-extension=${extension}`, '--remote-debugging-port=0',
  '--no-first-run', '--no-default-browser-check', '--disable-sync', url], { stdio: 'ignore', windowsHide: true });
const listed = async () => (await lane.annotateWindows({ windows: [] })).browserLane.browsers.find(item => item.source === 'extension');
const waitFor = async (check, ms = 20000) => {
  for (const until = Date.now() + ms; Date.now() < until; await new Promise(r => setTimeout(r, 200))) { const value = await check(); if (value) return value; }
  throw new Error('timed out waiting');
};
const pageText = result => result.text ?? result.page ?? JSON.stringify(result);
const idOf = (text, pattern) => {
  const found = /\[(t[0-9a-z]+:\d+)\]/.exec(text.split('\n').find(line => pattern.test(line)) ?? '')?.[1];
  assert.ok(found, `no line matches ${pattern} in\n${text}`);
  return found;
};
const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// The test copy refuses to attach for this long after a Stop (USER_STOP_MS above).
const USER_STOP_PAUSE_MS = 1600;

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
  return { send, worker, close: () => socket.close() };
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

// Count changed pixels over a flat patch of a genuine fixture button. The
// human view includes the DSH cursor there and the product screenshot excludes it.
async function verifyCursorIsolation(observer, browserLane, browserTab) {
  await observer.send('Page.bringToFront');
  const point = await observer.evaluate(`(() => {
    const control = document.createElement('button');
    control.id = 'cursor-fixture-control'; control.textContent = 'Fixture action';
    control.style.cssText = 'position:fixed;top:8px;left:50%;transform:translateX(-50%);width:160px;height:52px;z-index:12345;border:0;background:rgb(210,38,109);color:transparent';
    control.addEventListener('click', event => { control.dataset.clicked = String(event.isTrusted); });
    document.body.append(control);
    const r=control.getBoundingClientRect();
    return {x:Math.round(r.left+r.width/2), y:Math.round(r.top+10), viewWidth:document.documentElement.clientWidth};
  })()`);
  const { x, y, viewWidth } = point;
  const countCursorPixels = base64 => observer.evaluate(`(async () => {
    const source=await createImageBitmap(await (await fetch('data:image/png;base64,' + ${JSON.stringify(base64)})).blob());
    const scale=source.width/${viewWidth}, canvas=new OffscreenCanvas(15,18), ctx=canvas.getContext('2d');
    ctx.drawImage(source,Math.round(${x}*scale),Math.round(${y}*scale),15*scale,18*scale,0,0,15,18);
    const data=ctx.getImageData(0,0,15,18).data; let count=0;
    for(let i=0;i<data.length;i+=4) if(Math.abs(data[i]-210)+Math.abs(data[i+1]-38)+Math.abs(data[i+2]-109)>45) count++;
    return count;
  })()`);
  const humanCount = async () => countCursorPixels((await observer.send('Page.captureScreenshot', { format: 'png', fromSurface: true })).data);
  try {
    await browserLane.run('move', { browserTab, x, y }, {});
    await waitFor(async () => (await observer.cursor())?.on);
    assert.equal(await observer.evaluate('document.querySelector("[data-dsh-work-banner]") === null'), true);
    const text = pageText(await browserLane.run('snapshot', { browserTab }, {}));
    assert.match(text, /Fixture action/);
    assert.doesNotMatch(text, /DSH is using this browser|DSH 正在使用此浏览器|button "(?:Stop|停止)"/);
    const human = await waitFor(async () => { const n = await humanCount(); return n >= 8 && n; });
    const image = await browserLane.run('screenshot', { browserTab, maxWidth: viewWidth }, {});
    const model = await countCursorPixels(image.screenshot.base64);
    assert.equal(model, 0, 'Only the page surface appears in the model screenshot');
    const restored = await waitFor(async () => { const n = await humanCount(); return n >= 8 && n; });
    await browserLane.run('click', { browserTab, x, y }, {});
    assert.equal(await observer.evaluate('document.getElementById("cursor-fixture-control").dataset.clicked'), 'true');
    assert.match(pageText(await browserLane.run('snapshot', { browserTab }, {})), /Fixture action/);
    return { human, model, restored, unobstructedTrustedClick: true };
  } finally {
    await observer.evaluate('document.getElementById("cursor-fixture-control")?.remove()');
  }
}

async function clickToolbarControl(tools, id = 'stop') {
  assert.ok(await tools.worker('chrome.action.openPopup().then(() => true)'));
  const context = await waitFor(() => tools.worker(
    "chrome.runtime.getContexts({contextTypes:['POPUP']}).then(items=>items.find(item=>item.documentUrl===chrome.runtime.getURL('popup.html')))"));
  assert.ok(context.documentId);
  const target = await waitFor(async () =>
    (await tools.send('Target.getTargets')).targetInfos.find(item => item.url === context.documentUrl));
  const { sessionId } = await tools.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  try {
    const position = await waitFor(async () => (await tools.send('Runtime.evaluate', {
      expression: `(() => {
        const b=document.getElementById(${JSON.stringify(id)});
        if (!b || b.hidden || b.disabled) return null;
        const r=b.getBoundingClientRect();
        return r.width && {x:r.x+r.width/2,y:r.y+r.height/2,label:b.textContent};
      })()`, returnByValue:true,
    }, sessionId)).result.value);
    if (id === 'stop') assert.match(position.label, /^(Stop all actions|停止全部操作)$/);
    const point = { x:position.x, y:position.y, button:'left', clickCount:1 };
    await tools.send('Input.dispatchMouseEvent', { ...point, type:'mousePressed', buttons:1 }, sessionId);
    await tools.send('Input.dispatchMouseEvent', { ...point, type:'mouseReleased', buttons:0 }, sessionId);
    return { genuineToolbar:true,label:position.label };
  } finally {
    await tools.send('Target.closeTarget', { targetId:target.targetId }).catch(() => {});
  }
}

async function verifyEarlyInput(observer, lane, browserTab, baseUrl) {
  const address = new URL('/ready-before-load', baseUrl).href;
  await observer.send('Page.navigate', { url: address });
  await waitFor(() => observer.evaluate('location.pathname === "/ready-before-load" && document.readyState === "interactive"'));
  const snapshot = pageText(await lane.run('snapshot', { browserTab }, {}));
  await lane.run('click', { browserTab, elementId: idOf(snapshot, /button "First action"/) }, {});
  const point = await observer.evaluate('(()=>{const r=document.getElementById("point").getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()');
  await lane.run('click', { browserTab, ...point }, {});
  const phases = await observer.evaluate('["semantic","point"].map(id=>document.getElementById(id).dataset.clicked)');
  assert.deepEqual(phases, ['interactivetrue', 'interactivetrue'], 'Both trusted clicks occur before the image finishes loading');
  await waitFor(() => observer.evaluate('document.readyState === "complete"'));
  await lane.run('move', { browserTab, x: 160, y: 130 }, {});
  await waitFor(async () => (await observer.cursor())?.on);
  assert.equal(await observer.evaluate('document.querySelector("[data-dsh-work-banner]") === null'), true);
  return { beforeLoad: phases, cursorAfterLoad: true };
}

async function verifyIndicatorRecovery(observer, endWork, maxMs) {
  const iconState = () => observer.evaluate('({ href: document.getElementById("fixture-icon")?.getAttribute("href") ?? null, count: document.querySelectorAll("link[rel~=\\"icon\\"],link[rel=\\"apple-touch-icon\\"]").length })');
  await waitFor(async () => { const s = await observer.cursor(); return Boolean(s?.on && s?.working); });
  assert.deepEqual(await iconState(), { href: originalIcon, count: 1 }, 'Working indicator must never mutate the page favicon');
  const start = Date.now();
  await endWork();
  await waitFor(async () => { const s = await observer.cursor(); return !s || (!s.on && !s.working); }, maxMs);
  assert.deepEqual(await iconState(), { href: originalIcon, count: 1 }, 'Ending work must leave the page favicon untouched');
  return Date.now() - start;
}

const report = { edge, root };
let tools;
try {
  let start = Date.now();
  const entry = await waitFor(async () => { const item = await listed(); return item?.tabs.some(tab => tab.title === 'Extension fixture') && item; });
  report.connectedMs = Date.now() - start;
  assert.equal(entry.status, 'connected');
  assert.equal(entry.connect, undefined, 'An extension browser needs no connect handle');
  const existing = entry.tabs.find(item => item.title === 'Extension fixture');
  assert.deepEqual(entry.library.sources, ['bookmarks','history','sessions','topSites','downloads']);
  const lookupId = entry.id + ':library-bookmarks', collectId = entry.id + ':library-result';
  const createSearch = () => lane.run('set_value', { elementId: lookupId, value: 'fixture lookup' }, {});
  const lookup = await createSearch();
  assert.equal(lookup.meta.status, 'pending');
  assert.match(lookup.meta.requestId, /^[a-f0-9-]{36}$/);
  const duplicate = await createSearch();
  assert.equal(duplicate.meta.status, 'busy');
  assert.equal(duplicate.meta.requestId, undefined);
  const pending = await lane.run('set_value', { elementId: collectId, value: lookup.meta.requestId }, {});
  assert.equal(pending.meta.status, 'pending');
  assert.equal(pending.text, undefined, 'Starting a search never shares a record');
  assert.ok(!existing.url.includes('token='), 'Addresses of the user\'s own tabs are listed without their query');
  assert.equal(readJson(laneEnv.WCU_USER_TABS_FILE).tabs[existing.id].requiresApproval, false, 'The desktop delegates this tab to the browser popup');
  await assert.rejects(lane.run('snapshot', { browserTab: existing.id }, {}), /TAB_APPROVAL_REQUIRED/, 'An existing tab asks in the extension before first access');
  await assert.rejects(lane.run('snapshot', { browserTab: existing.id }, { policyApproved:true }), /TAB_APPROVAL_REQUIRED/, 'The local companion cannot approve a browser tab for the user');
  tools = await devtools();
  const untouchedPage = await fixturePage(tools, url);
  try { assert.equal(await untouchedPage.cursor(), null, 'Nothing is injected into an unapproved page'); }
  finally { await untouchedPage.close(); }
  // A plain new-tab opens in the user's connected browser, not the DSH browser.
  const newPage = await lane.run('set_value', { elementId: 'new-tab', value:url }, {});
  const tab = newPage.meta.opened;
  assert.equal(tab.browser, entry.id, 'A plain new-tab uses the browser the extension connected');
  const lanes = (await lane.annotateWindows({ windows: [] })).browserLane;
  assert.deepEqual(lanes.browsers.filter(item => item.source === 'user'), [], 'The same Edge is not offered again for remote debugging');
  assert.match(lanes.attachUser.instruction, /DSH browser extension/);
  const ours = lanes.browsers.find(b => b.id === entry.id).tabs.find(t => t.id === tab.id);
  assert.equal(ours.leasedElsewhere, undefined);
  const foreignView = await tools.worker("browserCommand('Target.getTargets', {}, 'other-test-host').then(r => r.targetInfos)");
  const otherView = foreignView.find(t => t.targetId === lane.tabs.get(tab.id).targetId);
  assert.equal(otherView?.leasedElsewhere, true, 'listing identifies a tab owned by a different host');
  assert.equal(otherView.hostSessionId, undefined);
  const candidate = await lane.userCandidate();
  assert.equal(candidate?.app, 'edge');
  await assert.rejects(lane.run('set_value', { elementId: `${candidate.key}:connect`, value: 'connect' }, {}), /already connected through the DSH browser extension/, 'No Allow prompt for a browser the extension serves');

  // The settings page's files: connected now, and seen.
  assert.deepEqual(readJson(stateFile)?.browsers.map(item => item.app), ['edge']);
  assert.equal(readJson(seenFile)?.edge?.extensionVersion, shipped);

  let page = await waitFor(async () => {
    const current = pageText(await lane.run('snapshot', { browserTab: tab.id }, {}));
    return current.includes('Inside frame') && current;
  }, 10000);
  assert.match(page, /Press me/);
  assert.match(page, /Inside frame/, 'A cross-site frame is read through its own session');
  await lane.run('click', { browserTab: tab.id, elementId: idOf(page, /button "Press me"/) }, {});
  await lane.run('click', { browserTab: tab.id, elementId: idOf(page, /button "Inside frame"/) }, {});
  page = pageText(await lane.run('snapshot', { browserTab: tab.id }, {}));
  assert.match(page, /Clicked true/, 'The click reaches the page as a trusted event');
  assert.match(page, /Frame clicked true/, 'A click inside the cross-site frame lands');

  const region = idOf(page, /combobox "Region"/);
  const choose = (value, matchBy) => lane.run('set_value', { browserTab: tab.id, elementId: region, value, matchBy }, {});
  await assert.rejects(choose('West'), /BROWSER_OPTION_AMBIGUOUS/);
  assert.equal((await choose('West', 'value')).meta.verifyValue, 'North');
  assert.equal((await choose('South', 'label')).meta.verifyValue, 'South');
  const field = idOf(page, /textbox "Name"/);
  let result = await lane.run('set_value', { browserTab: tab.id, elementId: field, value: 'Li Lei' }, {});
  assert.equal(result.meta.verifyValue, 'Li Lei');
  await lane.run('click', { browserTab: tab.id, elementId: field }, {});
  await lane.run('keypress', { browserTab: tab.id, keys: ['ctrl', 'a'] }, {});
  result = await lane.run('type_text', { browserTab: tab.id, text: '韩梅梅' }, {});
  assert.equal(result.meta.verifyValue, '韩梅梅', 'Typed text lands in the focused field');

  result = await lane.run('click', { browserTab: tab.id, elementId: idOf(page, /button "Raise alert"/) }, {});
  assert.deepEqual(result.meta.dialog, { type: 'alert', message: 'Hello from the page' });
  result = await lane.run('keypress', { browserTab: tab.id, keys: ['Enter'] }, {});
  assert.equal(result.meta.handledDialog, 'accepted');

  result = await lane.run('screenshot', { browserTab: tab.id, maxWidth: 800 }, {});
  const png = Buffer.from(result.screenshot.base64, 'base64');
  assert.equal(png.toString('ascii', 1, 4), 'PNG');
  assert.ok(result.screenshot.width > 100 && result.screenshot.height > 100, 'The screenshot shows the page');

  const fileInput = idOf(page, /Attachment/);
  await assert.rejects(lane.run('set_value', { browserTab: tab.id, elementId: fileInput, value: upload }, {}), /file picker|choose the file/i);
  assert.doesNotMatch(pageText(await lane.run('snapshot', { browserTab: tab.id }, {})), /Chose note\.txt/, 'A path in a native message cannot select a local file');

  // DSH's turn is over (no series is held here): the tab lets go, so the
  // browser's debugging bar can go away; the next call attaches again.
  const laneTab = lane.tabs.get(tab.id);
  start = Date.now();
  await waitFor(() => laneTab.sessionId === null, 10000);
  report.releasedMs = Date.now() - start;
  assert.match(pageText(await lane.run('snapshot', { browserTab: tab.id }, {})), /Clicked true/, 'A released tab attaches again on the next call');
  // A call that starts while the tab is being let go attaches anew rather
  // than using the session on its way out.
  const [, raced] = await Promise.all([lane.releaseExtensionTab(laneTab), lane.run('snapshot', { browserTab: tab.id }, {})]);
  assert.match(pageText(raced), /Clicked true/, 'A call during the release still reads the page');

  const opened = await lane.run('set_value', { elementId: `${entry.id}:new-tab`, value: `http://127.0.0.1:${site.address().port}/second` }, {});
  assert.match(pageText(opened), /Second fixture/);
  const openedId = opened.meta.opened.id;
  const secondUrl = new URL('/second', url).href;
  const observedPage = await fixturePage(tools, secondUrl);
  try {
    lane.seriesActive = () => true;
    await lane.run('snapshot', { browserTab: openedId }, {});
    await verifyCursorIsolation(observedPage, lane, openedId);
    await verifyEarlyInput(observedPage, lane, openedId, url);
    lane.seriesActive = () => false;
    await waitFor(() => lane.tabs.get(openedId).sessionId === null);
    assert.equal((await observedPage.cursor())?.on ?? false, false, 'The cursor disappears when work ends');
  } finally { lane.seriesActive = () => false; await observedPage.close(); }

  const pauseUrl = new URL('/second?toolbar-pause', url).href;
  const pauseTab = (await lane.run('set_value', { elementId: entry.id + ':new-tab', value: pauseUrl }, {})).meta.opened;
  const pausePage = await fixturePage(tools, pauseUrl);
  try {
    lane.seriesActive = () => true;
    await pausePage.send('Page.bringToFront');
    await lane.run('move', { browserTab: pauseTab.id, x: 110, y: 100 }, {});
    await verifyIndicatorRecovery(pausePage, () => clickToolbarControl(tools, 'allow'), 3000);
    await waitFor(() => tools.worker("chrome.storage.local.get('allowed').then(s => s.allowed === false)"));
    await clickToolbarControl(tools, 'allow');
    await waitFor(async () => (await listed())?.status === 'connected');
  } finally { lane.seriesActive = () => false; await pausePage.close(); }

  // Issue #294 regression in real Edge + extension: a 404 favicon must never be
  // rewritten or replaced in <head> (so Edge never persists a DSH badge icon).
  const brokenUrl = new URL('/broken-favicon', url).href;
  const brokenTab = (await lane.run('set_value', { elementId: entry.id + ':new-tab', value: brokenUrl }, {})).meta.opened;
  const brokenPage = await fixturePage(tools, brokenUrl);
  try {
    lane.seriesActive = () => true;
    await brokenPage.send('Page.bringToFront');
    assert.match(pageText(await lane.run('snapshot', { browserTab: brokenTab.id }, {})), /Broken favicon fixture/);
    await lane.run('move', { browserTab: brokenTab.id, x: 110, y: 100 }, {});
    await waitFor(async () => { const s = await brokenPage.cursor(); return Boolean(s?.on && s?.working); });
    assert.deepEqual(
      await brokenPage.evaluate('({ href: document.getElementById("broken-icon")?.getAttribute("href"), count: document.querySelectorAll("link[rel~=\\"icon\\"],link[rel=\\"apple-touch-icon\\"]").length, mutations: window.__headMutations })'),
      { href: '/missing.ico', count: 1, mutations: [] },
      'Working on a 404-favicon page must not mutate <head> or rewrite favicon',
    );
    lane.seriesActive = () => false;
    await waitFor(() => lane.tabs.get(brokenTab.id)?.sessionId === null, 10000);
    await waitFor(async () => { const s = await brokenPage.cursor(); return !s || (!s.on && !s.working); }, 5000);
    assert.deepEqual(
      await brokenPage.evaluate('({ href: document.getElementById("broken-icon")?.getAttribute("href"), count: document.querySelectorAll("link[rel~=\\"icon\\"],link[rel=\\"apple-touch-icon\\"]").length, mutations: window.__headMutations })'),
      { href: '/missing.ico', count: 1, mutations: [] },
      'Idle release on a 404-favicon page must leave <head> untouched',
    );
  } finally { lane.seriesActive = () => false; await brokenPage.close(); }

  // If the debugger is already gone, the page lease must clear its indicator
  // without a final native cleanup message. Perform this only on our own tab.
  const leaseUrl = new URL('/second?lease-expiry', url).href;
  const leaseTab = (await lane.run('set_value', { elementId: entry.id + ':new-tab', value: leaseUrl }, {})).meta.opened;
  const leasePage = await fixturePage(tools, leaseUrl);
  try {
    lane.seriesActive = () => true;
    await leasePage.send('Page.bringToFront');
    await lane.run('move', { browserTab: leaseTab.id, x: 110, y: 100 }, {});
    await verifyIndicatorRecovery(leasePage, () => tools.worker(
      'chrome.tabs.query({}).then(tabs => chrome.debugger.detach({tabId:tabs.find(t=>t.url===' + JSON.stringify(leaseUrl) + ').id})).then(()=>true)'
    ), 9000);
  } finally { lane.seriesActive = () => false; await leasePage.close(); }

  // The server restarts (a settings change, an update): the host reconnects by itself.
  lane.close();
  lane = newLane();
  start = Date.now();
  const again = await waitFor(async () => { const item = await listed(); return item?.tabs.some(item2 => item2.title === 'Extension fixture') && item; });
  report.reconnectMs = Date.now() - start;
  assert.equal(again.id, entry.id, 'The same browser keeps its id across a server restart');
  const after = (await listed()).tabs.find(item => item.title === 'Extension fixture');
  await assert.rejects(lane.run('snapshot', { browserTab: after.id }, { policyApproved: true }), /TAB_APPROVAL_REQUIRED/);

  // A plugin update brings a newer copy of the extension: the unpacked
  // extension reloads itself from it once DSH lets go of its tabs.
  assert.equal(await tools.worker('chrome.management.getSelf().then(self => self.installType)'), 'development');
  const bumped = shipped.replace(/\d+$/, n => String(Number(n) + 1));
  await writeFile(manifestFile, (await readFile(manifestFile, 'utf8')).replace(`"version": "${shipped}"`, `"version": "${bumped}"`));
  lane.close();
  lane = newLane();
  start = Date.now();
  await waitFor(() => readJson(stateFile)?.browsers?.[0]?.extensionVersion === bumped, 30000);
  report.selfUpdateMs = Date.now() - start;
  const updated = await waitFor(async () => { const item = await listed(); return item?.tabs.some(item2 => item2.title === 'Extension fixture') && item; });
  assert.equal(updated.id, entry.id, 'The reloaded extension keeps the browser id');

  // Stop in the popup: the plugin stops the turn, and a call right after is refused.
  const workingUrl = new URL('/second?toolbar-stop', url).href;
  const working = (await lane.run('set_value', { elementId: `${updated.id}:new-tab`, value: workingUrl }, {})).meta.opened;
  assert.ok(lane.tabs.get(working.id).sessionId, 'The tab is attached while DSH works in it');
  const stoppingPage = await fixturePage(tools, workingUrl);
  try {
    lane.seriesActive = () => true;
    await stoppingPage.send('Page.bringToFront');
    await lane.run('move', { browserTab: working.id, x: 100, y: 90 }, {});
    await verifyIndicatorRecovery(stoppingPage, () => clickToolbarControl(tools), 3000);
  } finally { lane.seriesActive = () => false; await stoppingPage.close(); }
  await waitFor(() => stops.includes('popup'), 5000);
  assert.deepEqual(stops, ['popup'], 'Stop in the popup reaches the plugin once');
  await waitFor(() => lane.tabs.get(working.id)?.sessionId === null, 5000);
  await assert.rejects(lane.run('snapshot', { browserTab: working.id }, {}), /USER_STOPPED/, 'A call right after Stop is refused');

  // The toolbar's Stop button interrupts the running MCP tool and the rest of the turn.
  lane.close(); lane = null;
  const { McpTestClient } = await import('./mcp-test-client.mjs');
  const serverEnv = { ...laneEnv, NODE_ENV: 'test', WCU_TEST_NO_TAKEOVER: '1' };
  delete serverEnv.WCU_USER_TABS_FILE;
  const toolText = result => result.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
  const server = new McpTestClient(process.execPath, [path.join(repo, 'mcp', 'server.mjs')], { env: serverEnv });
  try {
    await server.init();
    const browser = await waitFor(async () => {
      const list = await server.call('windows_computer_use_list_windows', {});
      return JSON.parse(toolText(list).split('\n')[0]).browserLane?.browsers?.find(item => item.source === 'extension');
    });
    await sleep(USER_STOP_PAUSE_MS);
    const address = new URL('/second?toolbar-stop', url).href;
    const opened = await server.call('windows_computer_use_set_value', { elementId: browser.id + ':new-tab', value: address });
    assert.ok(!opened.isError, toolText(opened));
    const browserTab = JSON.parse(toolText(opened).split('\n')[0]).opened.id;
    const tree = await server.call('windows_computer_use_accessibility_tree', {browserTab, viewMode:'outline', detailLevel:'outline', maxNodes:400});
    assert.ok(!tree.isError, toolText(tree));
    assert.match(toolText(tree), /Second fixture/);
    let finished = false;
    const waiting = server.call('windows_computer_use_wait_for', {
      browserTab, condition: 'text', query: 'A marker absent from this fixture', timeoutMs: 30000, intervalMs: 100,
    }).then(result => { finished = true; return result; });
    await sleep(800);
    assert.equal(finished, false, 'The real wait is pending before Stop');
    await clickToolbarControl(tools);
    const stopped = await waiting;
    assert.equal(stopped.isError, true);
    assert.match(toolText(stopped), /COMPUTER_USE_STOPPED_BY_USER/, 'Stop interrupts the running wait');
    const refused = await server.call('windows_computer_use_snapshot', { browserTab });
    assert.equal(refused.isError, true);
    assert.match(toolText(refused), /COMPUTER_USE_STOPPED_BY_USER/, 'Stop applies to the rest of the turn');
  } finally {
    const exited = new Promise(resolve => server.child.once('exit', resolve));
    server.close();
    if (server.child.exitCode === null && server.child.signalCode === null) await exited;
  }
  report.serverStop = true;
  report.passed = true;
  console.log(JSON.stringify({ passed: true, host: program, listedWithoutPrompt: true, approvalStillAsked: true, crossSiteFrame: true, trustedClick: true, typing: true, dialog: true,
    screenshot: true, unattendedUploadRefused: true, releasedAfterTurn: true, newTab: true, reconnectAfterServerRestart: true, selfUpdate: true, cursorOnly: true, toolbarStoppedPendingWait: true, userStop: true, serverStop: report.serverStop,
    connectedMs: report.connectedMs, releasedMs: report.releasedMs, reconnectMs: report.reconnectMs, selfUpdateMs: report.selfUpdateMs }));
} finally {
  tools?.close();
  lane?.close();
  spawnSync('taskkill', ['/T', '/F', '/PID', String(browserProcess.pid)], { encoding: 'utf8' });
  reg('delete', REG, '/f');
  assert.notEqual(reg('query', REG).status, 0, 'The test host registration is removed');
  site.close(); other.close();
}
