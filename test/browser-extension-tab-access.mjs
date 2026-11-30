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
console.log(JSON.stringify({ passed: true, toolbarSenderCases: 6 }));
