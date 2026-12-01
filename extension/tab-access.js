// A desktop command cannot grant itself access to an existing browser tab.
// The toolbar popup approves the request the user saw, in the active tab,
// for its current site. No grants or pending requests survive a disconnect.
globalThis.dshTabAccess = (() => {
  const owned = new Set();
  const granted = new Map();
  const pending = new Map();
  const popup = chrome.runtime.getURL('popup.html');
  const requestLifetime = 5 * 60 * 1000;
  let epoch = 0;
  let revoke = () => {};

  function notify() {
    chrome.runtime.sendMessage({ type: 'changed' }).catch(() => {});
  }

  function site(url) {
    try {
      const target = new URL(url);
      if (target.protocol !== 'http:' && target.protocol !== 'https:') return null;
      if (target.hostname === 'chromewebstore.google.com' ||
          (target.hostname === 'chrome.google.com' && target.pathname.startsWith('/webstore')) ||
          (target.hostname === 'microsoftedge.microsoft.com' && target.pathname.startsWith('/addons'))) return null;
      return target.origin;
    } catch { return null; }
  }

  function issued(tab) {
    const origin = site(tab.url);
    // Chrome can announce a navigation before the displayed document changes.
    if (!origin || tab.incognito || (tab.pendingUrl && site(tab.pendingUrl) !== origin)) return null;
    return origin;
  }

  function closed(tabId) {
    owned.delete(tabId);
    granted.delete(tabId);
    pending.delete(tabId);
  }

  function ownedTabReady(tab) {
    if (!owned.has(tab.id)) return false;
    if (issued(tab)) return true;
    return !tab.incognito && tab.url === 'about:blank' &&
      (!tab.pendingUrl || tab.pendingUrl === 'about:blank');
  }

  async function requireTab(tabId) {
    const generation = epoch;
    const tab = await chrome.tabs.get(tabId);
    if (generation !== epoch) throw new Error('DSH browser access changed. Start a new request.');
    const origin = issued(tab);
    if (ownedTabReady(tab)) return;
    if (!origin) throw new Error('DSH cannot operate this browser page.');
    if (granted.get(tabId) === origin) return;
    const entry = pending.get(tabId);
    if (!entry || entry.origin !== origin || entry.expires <= Date.now()) {
      pending.set(tabId, { origin, requestId: crypto.randomUUID(), expires: Date.now() + requestLifetime });
      notify();
    }
    const hint = chrome.i18n.getMessage('tab_approval_hint', [
      chrome.i18n.getMessage('name'), chrome.i18n.getMessage('popup_allow_tab')
    ]);
    throw new Error('TAB_APPROVAL_REQUIRED: ' + hint);
  }

  async function popupAccess(request, sender) {
    const generation = epoch;
    if (request.type === 'tab-access-allow') {
      if (sender.tab) return { pending: false, allowed: false };
      // Chrome can omit documentId on messages from the actual toolbar popup.
      // In that case refuse ambiguous senders, including a second popup.html in a tab.
      const filter = { documentUrls: [popup] };
      if (sender.documentId) filter.documentIds = [sender.documentId];
      const contexts = await chrome.runtime.getContexts(filter);
      if (contexts.length !== 1 || contexts[0].contextType !== 'POPUP')
        return { pending: false, allowed: false };
    }
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const origin = tab && issued(tab);
    if (!origin || generation !== epoch) return { pending: false, allowed: false };
    if (pending.get(tab.id)?.expires <= Date.now()) pending.delete(tab.id);
    const entry = pending.get(tab.id);
    if (request.type === 'tab-access-allow') {
      if (!entry || entry.requestId !== request.requestId || entry.origin !== origin)
        return { pending: false, allowed: false };
      pending.delete(tab.id);
      granted.set(tab.id, origin);
      notify();
      return { pending: false, allowed: true };
    }
    if (entry?.origin === origin)
      return { pending: true, allowed: false, requestId: entry.requestId, origin };
    return { pending: false, allowed: owned.has(tab.id) || granted.get(tab.id) === origin };
  }

  chrome.runtime.onMessage.addListener((request, sender, reply) => {
    if (sender.id !== chrome.runtime.id || sender.url !== popup ||
        !['tab-access-status', 'tab-access-allow'].includes(request?.type)) return;
    popupAccess(request, sender).then(reply, () => reply({ pending: false, allowed: false }));
    return true;
  });

  chrome.tabs.onUpdated.addListener((id, change, tab) => {
    const url = change.url || tab.pendingUrl;
    if (!url) return;
    const origin = site(url);
    if ((granted.has(id) && granted.get(id) !== origin) ||
        (pending.has(id) && pending.get(id).origin !== origin) ||
        (owned.has(id) && !origin && url !== 'about:blank')) {
      closed(id);
      revoke(id);
      notify();
    }
  });
  chrome.tabs.onRemoved.addListener(closed);

  return Object.freeze({
    requireTab, ownedTabReady, closed, created: id => owned.add(id), onRevoke: callback => { revoke = callback; },
    reset() { epoch++; owned.clear(); granted.clear(); pending.clear(); notify(); }
  });
})();
