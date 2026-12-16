// Live end-to-end test for scripts/windows-uia.ps1 scope: 'web_content'.
// Opens disposable Chromium (Electron) and native WinForms fixtures (no user windows touched).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import electron from 'electron';

const ownedTmp = !process.argv[2];
const artifacts = process.argv[2]
  ? path.resolve(process.argv[2])
  : await mkdtemp(path.join(os.tmpdir(), 'wcu-v7-web-content-'));
await mkdir(artifacts, { recursive: true });

const backendScript = path.resolve(import.meta.dirname, '../scripts/windows-uia.ps1');
const powershell = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';
const env = { ...process.env, WCU_INDICATOR: '0' };
delete env.ELECTRON_RUN_AS_NODE;

function collectNodes(node, out = []) {
  if (!node) return out;
  out.push(node);
  for (const child of node.children || []) collectNodes(child, out);
  return out;
}

function createPersistentUiaClient() {
  const child = spawn(
    powershell,
    ['-NoProfile', '-STA', '-File', backendScript, '-Persistent'],
    { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let buf = '';
  let stderr = '';
  let readyResolve;
  const ready = new Promise((resolve, reject) => {
    readyResolve = { resolve, reject };
  });
  const pending = new Map();
  let nextId = 1;

  child.stderr.on('data', chunk => {
    stderr += chunk.toString('utf8');
  });
  child.stdout.on('data', chunk => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.type === 'ready') {
        readyResolve.resolve(msg);
        continue;
      }
      if (msg.id && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        entry.resolve(msg);
      }
    }
  });
  child.on('exit', code => {
    const err = new Error(`windows-uia.ps1 exited early (code=${code}): ${stderr}`);
    readyResolve.reject(err);
    for (const entry of pending.values()) entry.reject(err);
    pending.clear();
  });

  async function call(action, args = {}) {
    await ready;
    const id = nextId++;
    const p = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
    });
    child.stdin.write(JSON.stringify({ id, action, args }) + '\n');
    const res = await p;
    assert.equal(res.ok, true, `Action ${action} failed: ${JSON.stringify(res)}`);
    return res;
  }

  async function close() {
    try {
      child.stdin.end();
    } catch {}
    for (let i = 0; i < 40 && child.exitCode === null; i++) await delay(50);
    if (child.exitCode === null) child.kill();
  }

  return { ready, call, close, getStderr: () => stderr };
}

async function writeJsonRetry(file, body) {
  for (let attempt = 1; ; attempt++) {
    try {
      await writeFile(file, JSON.stringify(body));
      return;
    } catch (error) {
      if (!['EBUSY', 'EPERM'].includes(error.code) || attempt >= 20) throw error;
      await delay(25);
    }
  }
}

const chromiumDir = path.join(artifacts, 'chromium');
const nativeDir = path.join(artifacts, 'native');
await mkdir(chromiumDir, { recursive: true });
await mkdir(nativeDir, { recursive: true });
await rm(path.join(nativeDir, 'native-command.json'), { force: true });

const chromiumFixture = spawn(
  electron,
  [path.join(import.meta.dirname, 'uia-chromium-fixture.cjs'), path.join(chromiumDir, 'chromium-profile')],
  { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
);
let chromiumReady = null;
let chromiumBuf = '';
let chromiumErr = '';
chromiumFixture.stderr.on('data', b => (chromiumErr += b));
chromiumFixture.stdout.on('data', b => {
  chromiumBuf += b;
  let nl;
  while ((nl = chromiumBuf.indexOf('\n')) >= 0) {
    const line = chromiumBuf.slice(0, nl);
    chromiumBuf = chromiumBuf.slice(nl + 1);
    try {
      const msg = JSON.parse(line);
      if (msg.ready) chromiumReady = msg;
    } catch {}
  }
});

const nativeFixture = spawn(
  'powershell.exe',
  ['-NoProfile', '-Sta', '-File', path.join(import.meta.dirname, 'uia-native-fixture.ps1'), nativeDir],
  { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
);
const nativeState = {};
let nativeBuf = '';
let nativeErr = '';
nativeFixture.stderr.on('data', b => (nativeErr += b));
nativeFixture.stdout.on('data', b => {
  nativeBuf += b;
  let nl;
  while ((nl = nativeBuf.indexOf('\n')) >= 0) {
    const line = nativeBuf.slice(0, nl);
    nativeBuf = nativeBuf.slice(nl + 1);
    try {
      Object.assign(nativeState, JSON.parse(line));
    } catch {}
  }
});

const uia = createPersistentUiaClient();

try {
  await uia.ready;
  for (let i = 0; i < 300 && !chromiumReady; i++) {
    assert.equal(chromiumFixture.exitCode, null, `Chromium fixture exited early: ${chromiumErr}`);
    await delay(100);
  }
  assert.ok(chromiumReady, `Chromium fixture did not start: ${chromiumErr}`);

  for (let i = 0; i < 300 && !nativeState.ready; i++) {
    assert.equal(nativeFixture.exitCode, null, `Native fixture exited early: ${nativeErr}`);
    await delay(100);
  }
  assert.ok(nativeState.ready, `Native fixture did not start: ${nativeErr}`);

  // --------------------------------------------------------------------------
  // 1. Chromium window: scope='web_content' focuses directly on page content
  //    and strips browser window chrome (TitleBar / MenuBar / frame panes).
  // --------------------------------------------------------------------------
  const chromiumFull = await uia.call('tree', {
    scope: 'active_window',
    nativeWindowHandle: chromiumReady.hwnd,
    maxDepth: 6,
    maxNodes: 300,
    includeOffscreen: true,
  });
  assert.equal(chromiumFull.scope, 'active_window');
  assert.equal(chromiumFull.tree.controlType, 'Window');
  assert.equal(chromiumFull.webContentFallback, undefined);
  const fullNodes = collectNodes(chromiumFull.tree);
  assert.ok(fullNodes.some(n => n.name === 'Fixture action'), 'Baseline active_window tree should reach Fixture action');

  const chromiumWeb = await uia.call('tree', {
    scope: 'web_content',
    nativeWindowHandle: chromiumReady.hwnd,
    maxDepth: 6,
    maxNodes: 300,
    includeOffscreen: true,
  });
  assert.equal(chromiumWeb.scope, 'web_content');
  assert.equal(chromiumWeb.webContentFallback, undefined, 'Chromium window must NOT trigger webContentFallback');
  assert.equal(chromiumWeb.targetResponsive, true);
  assert.equal(chromiumWeb.webContent?.state, 'ready');
  assert.ok(
    chromiumWeb.tree.controlType === 'Document' || chromiumWeb.tree.className === 'Chrome_RenderWidgetHostHWND',
    `Expected Document or renderer root, got ${JSON.stringify({ controlType: chromiumWeb.tree.controlType, className: chromiumWeb.tree.className })}`,
  );
  const webNodes = collectNodes(chromiumWeb.tree);
  assert.ok(webNodes.some(n => n.name === 'Fixture action'), 'web_content tree must contain page button Fixture action');
  assert.ok(webNodes.some(n => n.name === 'Cached UIA fixture'), 'web_content tree must contain page heading');
  assert.ok(
    !webNodes.some(n => n.controlType === 'TitleBar' || n.controlType === 'MenuBar'),
    'web_content tree must filter out browser frame chrome (TitleBar/MenuBar)',
  );
  assert.ok(
    chromiumWeb.structuralDepth < chromiumFull.structuralDepth,
    `web_content structuralDepth (${chromiumWeb.structuralDepth}) should be shallower than full window (${chromiumFull.structuralDepth})`,
  );

  // snapshot & find with scope='web_content' also work and return resolvable runtime IDs
  const chromiumSnap = await uia.call('snapshot', {
    scope: 'web_content',
    nativeWindowHandle: chromiumReady.hwnd,
    includeScreenshot: false,
    maxDepth: 5,
    maxNodes: 80,
    includeOffscreen: true,
  });
  assert.equal(chromiumSnap.scope, 'web_content');
  assert.equal(chromiumSnap.webContentFallback, undefined);
  assert.equal(chromiumSnap.tree.controlType, 'Document');

  const chromiumFind = await uia.call('find', {
    scope: 'web_content',
    nativeWindowHandle: chromiumReady.hwnd,
    query: 'needle value',
    maxDepth: 6,
    maxNodes: 300,
    includeOffscreen: true,
  });
  assert.equal(chromiumFind.webContentFallback, undefined);
  assert.ok(chromiumFind.results.length > 0, 'find with scope=web_content must locate page input');
  assert.match(chromiumFind.results[0].id, /^uia:rt:/);

  const info = await uia.call('element_info', {
    nativeWindowHandle: chromiumReady.hwnd,
    elementId: chromiumFind.results[0].id,
    detailLevel: 'full',
  });
  assert.equal(info.element.value, 'needle value');

  // --------------------------------------------------------------------------
  // 2. Native WinForms desktop window: scope='web_content' gracefully falls
  //    back to the whole window and marks webContentFallback: true.
  // --------------------------------------------------------------------------
  const nativeDefault = await uia.call('tree', {
    scope: 'active_window',
    nativeWindowHandle: nativeState.hwnd,
    maxDepth: 5,
  });
  assert.equal(nativeDefault.scope, 'active_window');
  assert.equal(nativeDefault.webContentFallback, undefined);

  const nativeWeb = await uia.call('tree', {
    scope: 'web_content',
    nativeWindowHandle: nativeState.hwnd,
    maxDepth: 5,
  });
  assert.equal(nativeWeb.scope, 'web_content');
  assert.equal(nativeWeb.webContentFallback, true, 'Non-browser WinForms window must set webContentFallback: true');
  assert.equal(nativeWeb.targetResponsive, true);
  assert.equal(nativeWeb.tree.name, 'WCU issue18 isolated native fixture');
  assert.ok(nativeWeb.nodeCount >= 3, `Expected fallback tree nodes >= 3, got ${nativeWeb.nodeCount}`);
  const nativeNodes = collectNodes(nativeWeb.tree);
  assert.ok(nativeNodes.some(n => n.name === 'Fixture button'), 'Fallback tree must still expose native window controls');

  const nativeSnap = await uia.call('snapshot', {
    scope: 'web_content',
    nativeWindowHandle: nativeState.hwnd,
    includeScreenshot: false,
    maxDepth: 5,
  });
  assert.equal(nativeSnap.webContentFallback, true);
  assert.equal(nativeSnap.tree.name, 'WCU issue18 isolated native fixture');

  const nativeFind = await uia.call('find', {
    scope: 'web_content',
    nativeWindowHandle: nativeState.hwnd,
    query: 'native needle',
    maxDepth: 5,
  });
  assert.equal(nativeFind.webContentFallback, true);
  assert.ok(nativeFind.results.length > 0, 'find with webContentFallback must still find native controls');

  console.log(
    `PASS v7-uia-web-content (${powershell}): Chromium root=${chromiumWeb.tree.controlType} depth ${chromiumWeb.structuralDepth} (vs full ${chromiumFull.structuralDepth}) chrome stripped & rt id resolvable; WinForms graceful fallback webContentFallback=true (${nativeWeb.nodeCount} nodes)`,
  );
} finally {
  await writeJsonRetry(path.join(chromiumDir, 'command.json'), { action: 'quit', id: 100 }).catch(() => {});
  await writeJsonRetry(path.join(nativeDir, 'native-command.json'), { action: 'quit', id: 100 }).catch(() => {});
  try {
    chromiumFixture.stdin.end();
  } catch {}
  await uia.close();
  for (let i = 0; i < 50 && (chromiumFixture.exitCode === null || nativeFixture.exitCode === null); i++) {
    await delay(100);
  }
  if (chromiumFixture.exitCode === null) chromiumFixture.kill();
  if (nativeFixture.exitCode === null) nativeFixture.kill();
  if (ownedTmp) {
    await rm(artifacts, { recursive: true, force: true }).catch(() => {});
  }
}
