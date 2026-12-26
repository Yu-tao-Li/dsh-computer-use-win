import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../extension/tab-access.js', import.meta.url), 'utf8');
const id = 'test-extension';
const popup = 'chrome-extension://' + id + '/popup.html';
const webTab = { id: 6, url: 'https://example.test/page' };
const toolbar = { contextType: 'POPUP', documentId: 'toolbar', documentUrl: popup };
const tabView = { contextType: 'TAB', documentId: 'tab-view', documentUrl: popup };

async function checkGrant(contexts, senderFields, shouldGrant) {
  let receive;
  const chrome = {
    i18n: { getMessage: key => key },
    runtime: {
      id,
      getURL: name => 'chrome-extension://' + id + '/' + name,
      getContexts: async filter => contexts.filter(c =>
        filter.documentUrls.includes(c.documentUrl) && (!filter.documentIds || filter.documentIds.includes(c.documentId))),
      onMessage: { addListener: fn => { receive = fn; } },
      sendMessage: async () => {},
    },
    tabs: {
      get: async () => webTab,
      query: async () => [webTab],
      onUpdated: { addListener() {} },
      onRemoved: { addListener() {} },
    },
  };
  const env = vm.createContext({ chrome, crypto: { randomUUID }, URL });
  vm.runInContext(source, env);
  const access = env.dshTabAccess;
  const fresh = { id: 12, url: '', pendingUrl: 'about:blank' };
  assert.equal(access.ownedTabReady({ ...fresh, url: 'about:blank' }), false);
  access.created(fresh.id);
  assert.equal(access.leasedElsewhere(fresh.id, 'other', 'about:blank'), true);
  assert.equal(access.leasedElsewhere(fresh.id, 'default', 'about:blank'), false);
  assert.equal(access.leasedElsewhere(800, 'other', 'https://example.com'), false);
  assert.equal(access.ownedTabReady(fresh), false, 'A target may exist before its first document does');
  assert.equal(access.ownedTabReady({ ...fresh, url: 'about:blank' }), true);
  assert.equal(access.ownedTabReady({ ...fresh, url: 'about:blank', pendingUrl: 'chrome://settings/' }), false);
  assert.equal(access.ownedTabReady({ ...fresh, url: 'about:blank', incognito: true }), false);
  access.closed(fresh.id);
  assert.equal(access.ownedTabReady({ ...fresh, url: 'about:blank' }), false);
  const sender = { id, url: popup, ...senderFields };
  const message = request => new Promise(resolve => receive(request, sender, resolve));
  await assert.rejects(access.requireTab(webTab.id), /TAB_APPROVAL_REQUIRED/);
  const pending = await message({ type: 'tab-access-status' });
  assert.equal(pending.origin, new URL(webTab.url).origin);
  const grant = await message({ type: 'tab-access-allow', requestId: pending.requestId });
  assert.equal(grant.allowed, shouldGrant);
  if (shouldGrant) await access.requireTab(webTab.id);
  else await assert.rejects(access.requireTab(webTab.id), /TAB_APPROVAL_REQUIRED/);
}

// Some Chrome versions omit MessageSender.documentId on a real toolbar click.
await checkGrant([toolbar], {}, true);
await checkGrant([toolbar, tabView], { documentId: toolbar.documentId }, true);
await checkGrant([tabView], {}, false);
await checkGrant([toolbar, tabView], {}, false);
await checkGrant([toolbar, tabView], { documentId: tabView.documentId }, false);
await checkGrant([toolbar], { tab: { id: 9 } }, false);

// Toolbar and right-click entries open the library only on a user action.
const entrySource = await readFile(new URL('../extension/browser-tools.js', import.meta.url), 'utf8');
let alarmListener, addedListener, storageChange, menuListener, wakeups = 0;
const calls = [];
const optional = new Set();
const event = capture => ({ addListener: capture, hasListener: () => false });
const entryApi = {
  alarms: {
    create: (name, schedule) => calls.push([name, schedule.periodInMinutes]),
    clear: name => calls.push(['clear', name]),
    onAlarm: event(fn => { alarmListener = fn; })
  },
  contextMenus: {
    update(id, options, done) { calls.push([id, options.contexts[0]]); done(); },
    onClicked: event(fn => { menuListener = fn; })
  },
  permissions: { contains: async ({ permissions }) => optional.has(permissions[0]),
    onAdded: event(fn => { addedListener = fn; }) },
  storage: { local: { get: async () => ({}) }, onChanged: event(fn => { storageChange = fn; }) },
  runtime: { getURL: name => 'chrome-extension://test/' + name },
  i18n: { getMessage: key => key },
  windows: { get: async id => ({ id, type: 'normal', incognito: id === 2 }) },
  sidePanel: { open: async ({ windowId }) => { calls.push(['panel', windowId]); }, setOptions: async () => {} },
  tabs: { create: async ({ windowId }) => calls.push(['tab', windowId]) }
};
const entryEnv = vm.createContext({ chrome: entryApi, dshDebugPolicy: { urls: url => url === 'https://fixture.test/' } });
vm.runInContext(entrySource, entryEnv);
const entry = entryEnv.dshBrowserTools;
entry.installReconnect(() => { wakeups++; });
await new Promise(resolve => setImmediate(resolve));
assert.deepEqual(calls, []);
optional.add('contextMenus');
storageChange({librarySidePanel: {newValue: true}}, 'local');
addedListener({ permissions: [...optional] });
await new Promise(resolve => setImmediate(resolve));
menuListener({ menuItemId: 'dsh-find-pages' }, { windowId: 2, incognito: true, url: 'https://fixture.test/' });
menuListener({ menuItemId: 'dsh-find-pages' }, { windowId: 1, incognito: false, url: 'chrome://settings/' });
menuListener({ menuItemId: 'dsh-find-pages' }, { windowId: 1, incognito: false, url: 'https://fixture.test/' });
assert.deepEqual(calls.splice(0), [['dsh-find-pages', 'page'], ['panel', 1]]);
storageChange({librarySidePanel: {newValue: false}}, 'local');
entryApi.sidePanel.open = async () => { throw new Error('Unavailable'); };
assert.equal(await entry.openLibrary(2), false);
assert.equal(await entry.openLibrary(1), true);
assert.deepEqual(calls.splice(0), [['tab', 1]]);
entry.reconnectWhen(true);
entry.reconnectWhen(false);
assert.deepEqual(calls, [['dsh-native-reconnect', 0.5], ['clear', 'dsh-native-reconnect']]);
alarmListener({ name: 'other' });
alarmListener({ name: 'dsh-native-reconnect' });
assert.equal(wakeups, 1);

// The 0.6.6 and 0.6.7 development extensions used manifest version 0.1.1, 0.6.9
// shipped 0.1.2, and 0.7.0 ships 0.2.0 (adding optional notifications only).
// Exercise legacy 0.1.1 -> 0.2.0 and 0.1.2 -> 0.2.0 staged worker upgrades.
const updateSource = await readFile(new URL('../extension/popup-update.js', import.meta.url), 'utf8');
const staged = JSON.parse(await readFile(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
assert.equal(staged.version, '0.2.1');
assert.ok(staged.optional_permissions.includes('notifications'), '0.2.0 manifest includes optional notifications permission');
const staged011 = { ...staged, version: '0.1.1', optional_permissions: staged.optional_permissions.filter(p => p !== 'notifications') };
const staged012 = { ...staged, version: '0.1.2', optional_permissions: staged.optional_permissions.filter(p => p !== 'notifications') };
const old = { ...staged011, permissions: ['debugger', 'storage', 'nativeMessaging', 'tabs'] };
delete old.side_panel; delete old.optional_permissions;
const settle = () => new Promise(resolve => setImmediate(resolve));
async function updateFixture(options = {}) {
  const loaded = options.loaded ?? old, worker = { state: 'connected', allowed: true, version: options.workerVersion ?? '0.1.1', tabs: [] };
  const fixture = { worker, capability: options.capability, access: { pending: false }, reloads: 0 };
  const view = {};
  const api = {
    i18n: { getUILanguage: () => options.lang ?? 'en' },
    extension: { inIncognitoContext: Boolean(options.private), getViews: () => options.realPopup === false ? [] : [view] },
    management: { getSelf: async () => ({ id: 'unit', version: loaded.version, installType: options.installType ?? 'development' }) },
    runtime: { id: 'unit', getManifest: () => loaded, reload: () => ++fixture.reloads,
      onMessage: { addListener: fn => { fixture.notify = fn; } },
      sendMessage: async ({ type }) => {
        if (type === 'status') return fixture.worker;
        if (type === 'tab-access-status') return fixture.access;
        if (type === 'library-pending') {
          if (options.noReceiver) throw new Error('Could not establish connection. Receiving end does not exist.');
          return fixture.capability;
        }
        throw Error('Unexpected message ' + type);
      }
    }
  };
  const elements = new Map(), doc = { visibilityState: 'visible', getElementById(id) {
    if (!elements.has(id)) elements.set(id, { hidden: true, disabled: true, addEventListener(_, fn) { this.click = fn; } });
    return elements.get(id);
  } };
  const context = vm.createContext({});
  vm.runInContext(updateSource, context);
  fixture.readManifest = async () => options.staged ?? staged;
  context.dshPopupUpdate.install(api, view, doc, () => fixture.readManifest());
  await settle();
  return Object.assign(fixture, { doc, section: elements.get('extension-update'), button: elements.get('apply-extension-update'),
    defer: elements.get('defer-extension-update'), explanation: elements.get('update-permissions'), hint: elements.get('update-state') });
}
for (const loaded of [old, staged011, staged012, staged]) {
  const f = await updateFixture({ loaded });
  assert.equal(f.section.hidden, false);
  assert.equal(f.button.disabled, false);
  assert.equal(f.reloads, 0, 'Seeing the disclosure alone does nothing');
  await f.button.click({ isTrusted: false }); assert.equal(f.reloads, 0);
  await f.button.click({ isTrusted: true }); assert.equal(f.reloads, 1);
  await f.button.click({ isTrusted: true }); assert.equal(f.reloads, 1);
}
// Cached workers, including 0.2.0, can reload 0.2.1 after explicit consent.
for (const [loaded, workerVersion] of [[staged011, '0.1.1'], [staged012, '0.1.2'], [{ ...staged, version:'0.2.0' }, '0.2.0']]) {
  const f = await updateFixture({ loaded, workerVersion, capability: { pending: false }, staged });
  assert.equal(f.section.hidden, false, `Cached ${workerVersion} worker with 0.2.1 on disk must offer update`);
  await f.button.click({ isTrusted: true }); assert.equal(f.reloads, 1);
}
for (const unsupported of [{ loaded: staged, workerVersion: staged.version, capability: { pending: false } }, { loaded: staged011, staged: staged011, capability: { pending: true } },
  { loaded: staged, staged: { ...staged, version:'0.2.0' }, workerVersion:staged.version, capability:{ pending:false } },
  { installType: 'normal' }, { realPopup: false }, { private: true }, { noReceiver: true }, { capability: { unknown: 1 } },
  { staged: old }, { staged: { ...staged, permissions: [...staged.permissions, 'management'] } },
  { staged: { ...staged, host_permissions: ['<all_urls>'] } }]) {
  const f = await updateFixture(unsupported);
  assert.equal(f.section.hidden, true);
  await f.button.click({ isTrusted: true }); assert.equal(f.reloads, 0);
}
{
  const f = await updateFixture({ lang: 'zh-CN' });
  assert.equal(f.button.textContent, '应用扩展更新');
  assert.match(f.explanation.textContent, /标签分组、浏览器侧栏和后台重连/);
  assert.match(f.explanation.textContent, /使用时单独请求权限/);
  f.worker.state = 'working'; f.worker.tabs = [12];
  await f.button.click({ isTrusted: true }); assert.equal(f.reloads, 0, 'A task started between rendering and clicking');
  assert.equal(f.button.disabled, true); assert.match(f.hint.textContent, /任务结束/);
  f.worker.state = 'paused'; f.worker.allowed = false; f.worker.tabs = [];
  f.notify({ type: 'changed' }); await settle();
  assert.equal(f.button.disabled, false);
  await f.button.click({ isTrusted: true }); assert.equal(f.reloads, 1);
  assert.equal(f.worker.allowed, false, 'Applying leaves the control switch alone');
}
for (const interrupt of ['later', 'close', 'pending tab', 'invalid status']) {
  const f = await updateFixture();
  if (interrupt === 'later') {
    await f.defer.click({ isTrusted: true }); f.notify({ type: 'changed' }); await settle(); assert.equal(f.section.hidden, true);
  } else if (interrupt === 'close') f.doc.visibilityState = 'hidden';
  else if (interrupt === 'pending tab') f.access.pending = true;
  else f.worker = null;
  await f.button.click({ isTrusted: true }); assert.equal(f.reloads, 0, interrupt);
}
{
  const f = await updateFixture();
  let finish;
  f.readManifest = () => new Promise(resolve => { finish = resolve; });
  const pending = f.button.click({ isTrusted: true });
  await settle(); await f.defer.click({ isTrusted: true }); finish(staged);
  await pending; assert.equal(f.reloads, 0, 'Deferring while the click is being checked cancels it');
}
console.log(JSON.stringify({ passed: true, toolbarSenderCases: 6, explicitUnpackedUpdate: true }));
