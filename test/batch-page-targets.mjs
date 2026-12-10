// #136: browser batch steps that name their element by what the page shows
// (target) and check the page (expect), so "read the rows, act only on the
// matching ones, confirm" is one call. First the matcher on fixed
// accessibility trees, then the whole flow in real headless Chromium on a
// list that, like a virtual list, draws its rows again after every change.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { locatePageNodes } from '../mcp/browser.mjs';
import { McpTestClient } from './mcp-test-client.mjs';

let serial = 0;
const node = (role, name, children = [], extra = {}) => ({ role, name, children, extra });
const states = values => ({ properties: Object.entries(values).map(([name, value]) => ({ name, value: { type: 'tristate', value } })) });
function axTree(spec, frame = 'main') {
  const nodes = [];
  const add = item => {
    const id = ++serial, nodeId = `${frame}|${id}`;
    const ax = { nodeId, role: { value: item.role }, ...(item.name !== undefined ? { name: { value: item.name } } : {}), backendDOMNodeId: id, ...item.extra };
    nodes.push(ax);
    ax.childIds = item.children.map(add);
    return nodeId;
  };
  add(spec);
  return nodes;
}
const box = checked => node('checkbox', '', [], states({ checked: String(checked) }));
const page = axTree(node('RootWebArea', 'Fixture title', [
  node('generic', undefined, [node('StaticText', '共 4 项')]),
  node('generic', undefined, [box(false), node('StaticText', '名称')]),
  node('generic', undefined, [
    node('generic', undefined, [box(false), node('StaticText', 'Movie A.mkv'), node('StaticText', '1.2 GB')]),
    node('generic', undefined, [box(false), node('StaticText', 'Show B.mkv')]),
    node('generic', undefined, [box(false), node('generic', undefined, [node('StaticText', 'Movie C.mkv')])]),
    node('generic', undefined, [box(true), node('StaticText', 'Movie D.mkv')])
  ]),
  node('button', '确定', [node('StaticText', '确定')]),
  node('link', 'Movie trailer', [node('StaticText', 'Movie trailer', [node('InlineTextBox', 'Movie trailer')])]),
  node('StaticText', 'ignored text', [], { ignored: true })
]));
const names = found => found.matches.map(hit => hit.node.name?.value);
const rows = found => found.matches.map(hit => hit.row);
const matcher = {};

// A row is the largest part of the tree that holds one element of the type:
// the header checkbox's row is the header, and nested text still belongs.
let found = locatePageNodes(page, { rowText: 'movie', controlType: 'checkbox' });
assert.equal(found.count, 3);
assert.deepEqual(rows(found), ['Movie A.mkv 1.2 GB', 'Movie C.mkv', 'Movie D.mkv']);
assert.equal(locatePageNodes(page, { rowText: 'movie', controlType: 'checkbox', checked: false }).count, 2);
assert.deepEqual(rows(locatePageNodes(page, { rowText: 'MOVIE  d', controlType: 'CheckBox', checked: true })), ['Movie D.mkv'], 'Case and spaces fold as in find');
assert.equal(locatePageNodes(page, { rowText: '名称', controlType: 'checkbox' }).count, 1);
matcher.rows = true;

// A name taken from the contents counts once, as the outer element.
found = locatePageNodes(page, { text: '确定' });
assert.equal(found.count, 1); assert.equal(found.matches[0].node.role.value, 'button');
assert.equal(locatePageNodes(page, { text: '确定', controlType: 'text' }).matches[0].node.role.value, 'StaticText');
assert.deepEqual(names(locatePageNodes(page, { text: 'movie' })), ['Movie A.mkv', 'Movie C.mkv', 'Movie D.mkv', 'Movie trailer']);
assert.equal(locatePageNodes(page, { text: 'movie a.mkv', exact: true }).count, 1);
assert.equal(locatePageNodes(page, { text: 'Movie', exact: true }).count, 0);
matcher.text = true;

// The page itself, ignored nodes and inline text boxes are not targets.
assert.equal(locatePageNodes(page, { text: 'Fixture title' }).count, 0);
assert.equal(locatePageNodes(page, { text: 'Fixture title', controlType: 'document' }).count, 1);
assert.equal(locatePageNodes(page, { text: 'ignored text' }).count, 0);
found = locatePageNodes(page, { text: 'movie' }, 2);
assert.equal(found.count, 4); assert.equal(found.matches.length, 2, 'count covers every match; matches stop at the limit');
matcher.limits = true;

// With one checkbox on the page its row is the whole page.
const single = axTree(node('RootWebArea', 'One', [node('generic', undefined, [node('StaticText', 'Agree to the terms')]), box(false)]));
assert.equal(locatePageNodes(single, { rowText: 'agree', controlType: 'checkbox' }).count, 1);
// A frame's tree hangs under its iframe, as BrowserFrames.readAX links it.
const main = axTree(node('RootWebArea', 'Main', [node('Iframe', 'netdisk')]), 'main');
const child = axTree(node('RootWebArea', 'Netdisk', [
  node('generic', undefined, [box(false), node('StaticText', 'Movie E.mkv')]),
  node('generic', undefined, [box(false), node('StaticText', 'Show F.mkv')])
]), 'child');
main.find(item => item.role.value === 'Iframe').childIds.push(child[0].nodeId);
found = locatePageNodes([...main, ...child], { rowText: 'movie e', controlType: 'checkbox' });
assert.equal(found.count, 1); assert.ok(found.matches[0].node.nodeId.startsWith('child|'));
// A malformed tree that points back at its root still ends.
const loop = axTree(node('RootWebArea', 'Loop', [node('generic', undefined, [box(false), node('StaticText', 'Cycle row')])]));
loop[1].childIds.push(loop[0].nodeId);
assert.ok(locatePageNodes(loop, { rowText: 'cycle', controlType: 'checkbox' }).count <= 1);
matcher.frames = true;

const fixture = `<!doctype html><meta charset="utf-8"><title>Targets fixture</title>
<p id="status">共 0 项</p>
<div class="head"><input type="checkbox" id="all"> <span>名称</span></div>
<div id="list"></div>
<button onclick="document.querySelector('#folders').hidden=false">下一步</button>
<div role="listbox" id="folders" hidden><div role="option" aria-selected="false" onclick="pick(this)">Movie</div><div role="option" aria-selected="false" onclick="pick(this)">TV</div></div>
<button onclick="confirmAdd()">确定</button>
<button onclick="location.href='/destination'">Navigate</button>
<button onclick="document.querySelector('#out').textContent='MUST_NOT_RUN'">Forbidden later step</button>
<p id="out">Ready</p><div id="toast" role="status"></div>
<script>
const rows=[['Movie A.mkv','1.2 GB',false],['Show B.mkv','700 MB',false],['Movie C.mkv','2.0 GB',false],['Movie D.mkv','1.5 GB',true]];
let folder='';
// Like a virtual list, every change draws the rows again in new elements.
function draw(){
  const list=document.querySelector('#list');list.replaceChildren();
  rows.forEach((row,index)=>{
    const line=document.createElement('div'),check=document.createElement('input'),name=document.createElement('span'),size=document.createElement('span');
    check.type='checkbox';check.checked=row[2];check.onchange=()=>{rows[index][2]=check.checked;draw();};
    name.textContent=row[0];size.textContent=row[1];line.append(check,name,size);list.append(line);
  });
  document.querySelector('#status').textContent='共 '+rows.length+' 项';
}
setTimeout(draw,400);
function pick(item){for(const option of document.querySelectorAll('[role=option]'))option.setAttribute('aria-selected',String(option===item));folder=item.textContent;}
function confirmAdd(){setTimeout(()=>{document.querySelector('#out').textContent='ADDED:'+rows.filter(row=>row[2]).map(row=>row[0]).join(',')+'>'+folder;document.querySelector('#toast').textContent='下载任务添加成功';},200);}
</script>`;
const site = http.createServer((request, response) => { response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); response.end(request.url.startsWith('/destination') ? '<!doctype html><title>Destination</title><h1>Destination</h1>' : fixture); });
await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-batch-targets-'));
await mkdir(path.join(root, 'local'));
const client = new McpTestClient(process.execPath, [fileURLToPath(new URL('../mcp/server.mjs', import.meta.url))], { env: { ...process.env, NODE_ENV: 'test', WCU_TEST_NO_TAKEOVER: '1', WCU_BROWSER_HEADLESS: '1', WCU_IMAGE_MODE: 'file', LOCALAPPDATA: path.join(root, 'local'), WCU_BROWSER_PROFILE: path.join(root, 'agent') } });
const call = (name, args = {}) => client.call('windows_computer_use_' + name, args);
const data = result => JSON.parse(result.content[0].text);
const good = result => { assert.equal(result.isError, undefined, JSON.stringify(result)); return data(result); };
const open = async () => good(await call('set_value', { elementId: 'new-tab', value: `http://127.0.0.1:${site.address().port}/` })).opened.id;
const shows = async (tab, query) => good(await call('find', { browserTab: tab, query, maxResults: 20 })).results.length > 0;
const batch = (tab, steps) => call('batch', { browserTab: tab, steps });
const loaded = { action: 'expect', arguments: { target: { text: '共 0 项' }, count: 0, timeoutMs: 5000 } };
const movieBoxes = extra => ({ rowText: 'Movie', controlType: 'checkbox', ...extra });
const checkedMovies = count => ({ action: 'expect', arguments: { target: movieBoxes({ checked: true }), count } });
const report = { matcher };
try {
  await client.init();

  // The #136 flow in one call: wait for the list, tick only the matching rows
  // that are not ticked yet, confirm none is left, then choose the folder,
  // confirm and wait for the toast. The rows are drawn again after each tick.
  let tab = await open();
  const flow = [
    loaded,
    { action: 'click', arguments: { target: movieBoxes({ checked: false, match: 'all' }) } },
    { action: 'expect', arguments: { target: movieBoxes({ checked: false }), count: 0 } },
    checkedMovies(3),
    { action: 'click', arguments: { target: { text: '下一步', controlType: 'button' } } },
    { action: 'click', arguments: { target: { text: 'Movie', exact: true, controlType: 'listitem' } } },
    { action: 'expect', arguments: { target: { text: 'Movie', exact: true, controlType: 'listitem', selected: true } } },
    { action: 'click', arguments: { target: { text: '确定', controlType: 'button' } } },
    { action: 'expect', arguments: { target: { text: '下载任务添加成功' }, timeoutMs: 5000 } }
  ];
  const started = performance.now();
  let result = await batch(tab, flow);
  const outcome = good(result);
  assert.equal(outcome.ok, true); assert.equal(outcome.stopReason, 'completed');
  assert.equal(outcome.planned, flow.length); assert.equal(outcome.completed, flow.length);
  const ticks = outcome.steps.filter(step => step.index === 2);
  assert.deepEqual(ticks.map(step => step.element.row.replace(/ [\d.]+ GB$/, '')), ['Movie A.mkv', 'Movie C.mkv'], 'Each unticked matching row is ticked once; the ticked one is left alone');
  assert.ok(ticks.every(step => step.ok && /^t[0-9a-z]+:\d+$/.test(step.element.id)));
  assert.equal(outcome.steps.find(step => step.index === 4).count, 3);
  assert.ok(await shows(tab, 'ADDED:Movie A.mkv,Movie C.mkv,Movie D.mkv>Movie'), 'The page received the ticks, the folder and the confirmation');
  report.flow = { toolCalls: 1, steps: flow.length, actions: outcome.steps.filter(step => step.action !== 'expect').length, responseBytes: Buffer.byteLength(JSON.stringify(result)), durationMs: Math.round(performance.now() - started) };
  await call('close_window', { browserTab: tab });

  // Nothing is ticked when the plan does not hold: several rows for match
  // "one", more rows than max, an element the page does not have.
  tab = await open();
  result = await batch(tab, [loaded, { action: 'click', arguments: { target: movieBoxes() } }]);
  assert.equal(result.isError, true); assert.equal(data(result).stopReason, 'ambiguous'); assert.equal(data(result).completed, 1);
  assert.equal(data(result).steps.at(-1).candidates.length, 3);
  result = await batch(tab, [{ action: 'click', arguments: { target: movieBoxes({ checked: false, match: 'all', max: 1 }) } }]);
  assert.equal(data(result).stopReason, 'tooMany'); assert.equal(data(result).completed, 0);
  result = await batch(tab, [{ action: 'click', arguments: { target: { text: 'No such button', controlType: 'button' } } }]);
  assert.equal(data(result).stopReason, 'notFound');
  good(await batch(tab, [checkedMovies(1)]));
  // match "first" takes the first match in page order.
  result = good(await batch(tab, [{ action: 'click', arguments: { target: movieBoxes({ checked: false, match: 'first' }) } }, checkedMovies(2)]));
  assert.match(result.steps[0].element.row, /^Movie A\.mkv/);
  // A failed expect stops the plan before the next action.
  result = await batch(tab, [{ action: 'expect', arguments: { target: { text: 'Never shown' }, timeoutMs: 300 } }, { action: 'click', arguments: { target: { text: 'Forbidden later step' } } }]);
  assert.equal(result.isError, true); assert.equal(data(result).stopReason, 'expectation');
  assert.equal(data(result).steps.length, 1); assert.equal(data(result).steps[0].count, 0);
  assert.equal(await shows(tab, 'MUST_NOT_RUN'), false);
  report.stops = ['ambiguous', 'tooMany', 'notFound', 'expectation'];

  // An expect may follow a navigation: it reads the new page. Another action
  // still stops at the navigation, as with element ids.
  result = good(await batch(tab, [{ action: 'click', arguments: { target: { text: 'Navigate', controlType: 'button' } } }, { action: 'expect', arguments: { target: { text: 'Destination', controlType: 'heading' }, timeoutMs: 5000 } }]));
  assert.equal(result.completed, 2); assert.equal(result.stopReason, 'completed');
  await call('close_window', { browserTab: tab });
  tab = await open();
  result = await batch(tab, [{ action: 'click', arguments: { target: { text: 'Navigate', controlType: 'button' } } }, { action: 'click', arguments: { target: { text: 'Destination' } } }]);
  assert.equal(data(result).stopReason, 'navigation'); assert.equal(data(result).completed, 1);
  report.navigation = true;

  // The plan is checked before its first read or action.
  const refused = async (args, pattern) => {
    const answer = await call('batch', args);
    assert.equal(answer.isError, true, JSON.stringify(answer));
    assert.match(answer.content.map(part => part.text ?? '').join('\n'), pattern);
  };
  await refused({ browserTab: tab, steps: [{ action: 'click', arguments: { target: { text: 'A' }, elementId: `${tab}:1` } }] }, /INVALID_ARGUMENTS: .*not both/);
  await refused({ browserTab: tab, steps: [{ action: 'click', arguments: { target: { rowText: 'A' } } }] }, /INVALID_ARGUMENTS: .*rowText needs controlType/);
  await refused({ browserTab: tab, steps: [{ action: 'click', arguments: { target: { text: 'A', script: 'x' } } }] }, /INVALID_ARGUMENTS: .*no property script/);
  await refused({ browserTab: tab, steps: [{ action: 'click', arguments: { target: { text: 'A', match: 'all', max: 21 } } }] }, /INVALID_ARGUMENTS: .*max/);
  await refused({ browserTab: tab, steps: [{ action: 'keypress', arguments: { target: { text: 'A' }, keys: ['Enter'] } }] }, /INVALID_ARGUMENTS: .*does not take a target/);
  await refused({ browserTab: tab, steps: [{ action: 'expect', arguments: { target: { text: 'A' }, count: 51 } }] }, /INVALID_ARGUMENTS: .*count/);
  await refused({ browserTab: tab, steps: [{ action: 'expect', arguments: { target: { text: 'A', match: 'all' } } }] }, /INVALID_ARGUMENTS: .*no property match/);
  await refused({ nativeWindowHandle: 1, steps: [{ action: 'expect', arguments: { target: { text: 'A' } } }] }, /INVALID_ARGUMENTS: .*browserTab batch/);
  report.validation = true;
  await call('close_window', { browserTab: tab });

  const artifact = path.join(root, 'results.json');
  await writeFile(artifact, JSON.stringify({ passed: true, report, scope: 'fixed accessibility trees, then real headless Chromium on a local list that redraws its rows; no model inference', root }, null, 2));
  console.log(JSON.stringify({ passed: true, report, artifact }));
} finally {
  client.child.stdin.end(); const timer = setTimeout(() => client.child.kill(), 6000);
  if (client.child.exitCode === null) await new Promise(resolve => client.child.once('exit', resolve)); clearTimeout(timer);
  await new Promise(resolve => site.close(resolve));
}
