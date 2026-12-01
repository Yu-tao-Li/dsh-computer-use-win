// Exercise the actual Chromium tab strip in a new headless browser profile.
// The fixture uses no native host, registry registration, or production profile.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const browser = process.env.WCU_GROUP_TEST_BROWSER || [process.env['ProgramFiles(x86)'], process.env.ProgramFiles]
  .filter(Boolean).map(root => path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe')).find(existsSync);
if (!browser) { console.log(JSON.stringify({ skipped: 'Microsoft Edge is not installed' })); process.exit(0); }
assert.ok(existsSync(browser), 'The selected test browser must exist');

async function checkGroups() {
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const groups = globalThis.dshTaskTabGroups;
  const first = await chrome.windows.create({ url: 'about:blank', focused: false });
  const second = await chrome.windows.create({ url: 'about:blank', focused: false });
  const newTab = windowId => chrome.tabs.create({ url: 'about:blank', active: false, windowId });
  const groupOf = async id => (await chrome.tabs.get(id)).groupId;
  const idsIn = async windowId => (await chrome.tabs.query({ windowId })).map(tab => tab.id);
  const existing = await newTab(first.id), userTab = await newTab(first.id);
  await chrome.tabs.update(first.tabs[0].id, { pinned: true });
  const userGroup = await chrome.tabs.group({ tabIds: userTab.id, createProperties: { windowId: first.id } });
  await chrome.tabGroups.update(userGroup, { title: 'DSH', color: 'blue' });
  const before = await idsIn(first.id);
  const a = await newTab(first.id), b = await newTab(first.id), c = await newTab(second.id);
  await Promise.all([groups.created(a), groups.created(b), groups.created(c), groups.working(existing.id)]);
  const firstGroup = await groupOf(a.id), otherWindowGroup = await groupOf(c.id);
  check(firstGroup >= 0 && firstGroup !== userGroup && firstGroup === await groupOf(b.id), 'Own tabs form a separate group per window');
  check(otherWindowGroup >= 0 && firstGroup !== otherWindowGroup, 'Windows have independent groups');
  const style = await chrome.tabGroups.get(firstGroup);
  check(style.title === 'DSH' && style.color === 'blue', 'The new group has the DSH label and color');
  check(await groupOf(existing.id) === -1 && await groupOf(userTab.id) === userGroup, 'An existing tab and an identically named user group are untouched');
  check(same((await idsIn(first.id)).filter(id => before.includes(id)), before), 'Original tab order is unchanged');
  check((await chrome.tabs.get(first.tabs[0].id)).pinned, 'Pinned tab remains pinned');

  await chrome.tabs.group({ groupId: userGroup, tabIds: a.id });
  await chrome.tabs.ungroup(b.id);
  await Promise.all([groups.working(a.id), groups.working(b.id), groups.release(a.id)]);
  check(await groupOf(a.id) === userGroup && await groupOf(b.id) === -1, 'A user regroup or ungroup takes priority');
  const moved = await newTab(first.id);
  await groups.created(moved);
  await chrome.tabs.move(moved.id, { windowId: second.id, index: -1 });
  await groups.working(moved.id);
  const afterMove = await chrome.tabs.get(moved.id);
  check(afterMove.windowId === second.id && afterMove.groupId === -1, 'A user move to another window is retained');

  const adopted = await newTab(first.id);
  await groups.created(adopted);
  const renamed = await groupOf(adopted.id);
  await chrome.tabGroups.update(renamed, { title: 'My research' });
  const task = await newTab(first.id);
  await groups.created(task);
  const replacement = await groupOf(task.id);
  check(replacement >= 0 && replacement !== renamed, 'A renamed group is left to the user');
  await groups.release(task.id);
  check(await groupOf(task.id) === -1, 'Normal end ungroups without closing');
  await groups.working(task.id);
  check(await groupOf(task.id) >= 0, 'A later task can mark its own idle tab again');
  const userAdded = await newTab(first.id);
  await chrome.tabs.group({ groupId: await groupOf(task.id), tabIds: userAdded.id });
  const manuallyJoinedGroup = await groupOf(userAdded.id);
  await groups.reset();
  check(await groupOf(userAdded.id) === manuallyJoinedGroup, 'Reset keeps a user-added tab in its group');
  check(await groupOf(adopted.id) === renamed && (await chrome.tabGroups.get(renamed)).title === 'My research', 'Reset preserves the renamed group');
  check(await groupOf(task.id) === -1 && await groupOf(c.id) === -1, 'Reset ungroups active owned tabs and leaves them open');
  check(await groupOf(a.id) === userGroup && await groupOf(userTab.id) === userGroup, 'Stop leaves the preexisting user group intact');
  const simultaneous = await newTab(second.id);
  await Promise.all([groups.created(simultaneous), groups.reset()]);
  check(await groupOf(simultaneous.id) === -1, 'Reset also clears queued tab creation');
  return { passed: true, browser: navigator.userAgent, windows: 2, ownGroups: true,
    existingOrderPreserved: true, manualGroupPreserved: true, resetKeepsTabs: true, concurrentReset: true };
}

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-tab-groups-'));
const extension = path.join(root, 'extension');
await mkdir(extension);
for (const file of ['task-tab-groups.js', 'debug-policy.js']) {
  await copyFile(new URL('../extension/' + file, import.meta.url), path.join(extension, file));
}
const token = '/' + randomUUID();
const { promise: completed, resolve, reject } = Promise.withResolvers();
const server = http.createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== token) { res.writeHead(404).end(); return; }
  try {
    let body = '';
    for await (const chunk of req) body += chunk;
    const result = JSON.parse(body);
    res.writeHead(200).end();
    if (result.passed) resolve(result); else reject(new Error(result.error));
  } catch (error) { res.writeHead(400).end(); reject(error); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const callback = 'http://127.0.0.1:' + server.address().port + token;
let child;
const timeout = setTimeout(() => reject(new Error('Timed out waiting for the isolated tab group fixture')), 35000);
try {
  await writeFile(path.join(extension, 'manifest.json'), JSON.stringify({
    manifest_version: 3, name: 'DSH tab grouping test', version: '1.0', permissions: ['tabGroups'],
    host_permissions: ['http://127.0.0.1/*'], background: { service_worker: 'worker.js' }
  }));
  await writeFile(path.join(extension, 'worker.js'), [
    "importScripts('debug-policy.js', 'task-tab-groups.js');",
    checkGroups.toString(),
    'chrome.runtime.onInstalled.addListener(async () => {',
    '  let result; try { result = await checkGroups(); } catch (error) { result = {error: error.stack}; }',
    '  await fetch(' + JSON.stringify(callback) + ', {method:"POST",body:JSON.stringify(result)});',
    '});'
  ].join('\n'));
  child = spawn(browser, ['--headless=new', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync', '--disable-component-update',
    '--disable-extensions-except=' + extension, '--load-extension=' + extension,
    '--user-data-dir=' + path.join(root, 'profile'), 'about:blank'], { windowsHide: true, stdio: 'ignore' });
  child.once('error', reject);
  child.once('exit', (code, signal) => reject(new Error('Test browser exited early: ' + (signal || code))));
  const result = await completed;
  await writeFile(path.join(root, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify({ ...result, root }));
} finally {
  clearTimeout(timeout);
  server.close();
  child?.kill();
}
