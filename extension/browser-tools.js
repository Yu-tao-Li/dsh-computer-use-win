// Called from an extension UI gesture. Opening a side panel must be the first
// browser action inside the gesture; the popup resolves the window beforehand.
globalThis.dshBrowserTools = (() => {
  const menuId = 'dsh-find-pages';
  const alarmName = 'dsh-native-reconnect';
  let panelEnabled = false;

  async function openLibrary(windowId, usePanel = panelEnabled) {
    if (!Number.isInteger(windowId) || windowId < 0) return false;
    if (usePanel) {
      try { await chrome.sidePanel.open({ windowId }); return true; } catch { }
    }
    const current = await chrome.windows.get(windowId);
    if (current.incognito || current.type !== 'normal') return false;
    await chrome.tabs.create({ windowId, url: chrome.runtime.getURL('library.html') });
    return true;
  }

  function registerMenu() {
    if (!chrome.contextMenus) return;
    if (!chrome.contextMenus.onClicked.hasListener(openFromMenu))
      chrome.contextMenus.onClicked.addListener(openFromMenu);
  }

  function openFromMenu(info, tab) {
    if (info.menuItemId !== menuId || !tab || tab.incognito || !dshDebugPolicy.urls(tab.url)) return;
    void openLibrary(tab.windowId).catch(() => {});
  }

  async function configureEntries() {
    if (await chrome.permissions.contains({ permissions: ['contextMenus'] })) {
      registerMenu();
      const properties = {
        title: chrome.i18n.getMessage('library_context'),
        contexts: ['page'],
        documentUrlPatterns: ['http://*/*', 'https://*/*']
      };
      chrome.contextMenus.update(menuId, properties, () => {
        if (chrome.runtime.lastError) chrome.contextMenus.create({ id: menuId, ...properties });
      });
    }
  }

  function installReconnect(start) {
    chrome.alarms.onAlarm.addListener(alarm => {
      if (alarm.name === alarmName) void start();
    });
    registerMenu();
    const preference = chrome.storage.local.get('librarySidePanel');
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.librarySidePanel) panelEnabled = changes.librarySidePanel.newValue === true;
    });
    void preference.then(stored => { panelEnabled = stored.librarySidePanel === true; });
    void configureEntries().catch(() => {});
    chrome.permissions.onAdded.addListener(grant => {
      if (grant.permissions?.includes('contextMenus'))
        void configureEntries().catch(() => {});
    });
  }

  function reconnectWhen(disconnected) {
    if (disconnected) {
      // MV3 may suspend the worker and discard its in-memory retry timer.
      // Prefer 30s keepalive (Chrome 120+ allows >= 0.5 min); gracefully fall back to 1 min.
      try {
        const res = chrome.alarms.create(alarmName, { delayInMinutes: 0.5, periodInMinutes: 0.5 });
        if (res && typeof res.catch === 'function') {
          void res.catch(() => {
            try { void chrome.alarms.create(alarmName, { delayInMinutes: 1, periodInMinutes: 1 }); } catch {}
          });
        }
      } catch {
        try { void chrome.alarms.create(alarmName, { delayInMinutes: 1, periodInMinutes: 1 }); } catch {}
      }
    } else {
      void chrome.alarms.clear(alarmName);
    }
  }

  return Object.freeze({ openLibrary, installReconnect, reconnectWhen });
})();
