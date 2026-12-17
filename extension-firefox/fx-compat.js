// Cross-browser compatibility shim for Computer Use Win Browser Connector on Firefox MV3.
// Loaded ahead of shared 0.2.0 extension modules so zero Chromium-only APIs break
// and no executable code is ever evaluated dynamically (100% AMO policy compliant).
(() => {
  const api = typeof globalThis.browser !== 'undefined' ? globalThis.browser : globalThis.chrome;
  if (!api) return;
  if (typeof globalThis.chrome === 'undefined') {
    globalThis.chrome = api;
  }

  // Bind optional Firefox built-in data collection consent (AMO §6) to the matching
  // optional API permission so shared library.js / library-requests.js automatically
  // request, verify, and react to revocation of data_collection: ['bookmarksInfo'].
  const DATA_COLLECTION_BY_PERMISSION = Object.freeze({
    bookmarks: 'bookmarksInfo',
  });
  const PERMISSION_BY_DATA_COLLECTION = Object.freeze({
    bookmarksInfo: 'bookmarks',
  });

  function augmentPermissionRequest(opts) {
    if (!opts || typeof opts !== 'object') return opts;
    const perms = Array.isArray(opts.permissions) ? opts.permissions : [];
    const needed = new Set(Array.isArray(opts.data_collection) ? opts.data_collection : []);
    for (const p of perms) {
      const dc = DATA_COLLECTION_BY_PERMISSION[p];
      if (dc) needed.add(dc);
    }
    if (needed.size === 0) return opts;
    return { ...opts, data_collection: [...needed] };
  }

  if (api.permissions && typeof api.permissions.contains === 'function') {
    const rawPerms = api.permissions;
    const removedListenerMap = new WeakMap();
    const addedListenerMap = new WeakMap();

    const augmentPermissionChange = (change) => {
      if (!change || typeof change !== 'object') return change;
      const dcs = Array.isArray(change.data_collection) ? change.data_collection : [];
      if (!dcs.length) return change;
      const perms = new Set(Array.isArray(change.permissions) ? change.permissions : []);
      let added = false;
      for (const dc of dcs) {
        const mapped = PERMISSION_BY_DATA_COLLECTION[dc];
        if (mapped && !perms.has(mapped)) {
          perms.add(mapped);
          added = true;
        }
      }
      return added ? { ...change, permissions: [...perms] } : change;
    };

    const wrapEvent = (ev, map) => {
      if (!ev || typeof ev.addListener !== 'function') return ev;
      return Object.freeze({
        addListener(fn) {
          if (typeof fn !== 'function') return;
          const wrapped = (change) => fn(augmentPermissionChange(change));
          map.set(fn, wrapped);
          return ev.addListener(wrapped);
        },
        removeListener(fn) {
          const wrapped = map.get(fn) || fn;
          map.delete(fn);
          return ev.removeListener?.(wrapped);
        },
        hasListener(fn) {
          return Boolean(ev.hasListener?.(map.get(fn) || fn));
        },
      });
    };

    const wrappedPerms = Object.freeze({
      async contains(opts) {
        const aug = augmentPermissionRequest(opts);
        try {
          return Boolean(await rawPerms.contains(aug));
        } catch {
          return false;
        }
      },
      async request(opts) {
        const aug = augmentPermissionRequest(opts);
        return Boolean(await rawPerms.request(aug));
      },
      async remove(opts) {
        const aug = augmentPermissionRequest(opts);
        return Boolean(await rawPerms.remove(aug));
      },
      async getAll() {
        return rawPerms.getAll ? rawPerms.getAll() : { permissions: [], origins: [], data_collection: [] };
      },
      onRemoved: wrapEvent(rawPerms.onRemoved, removedListenerMap),
      onAdded: wrapEvent(rawPerms.onAdded, addedListenerMap),
    });

    globalThis.cuwinFirefoxPermissions = wrappedPerms;
    let attached = false;
    try {
      if (globalThis.chrome !== api) {
        Object.defineProperty(globalThis.chrome, 'permissions', {
          value: wrappedPerms,
          configurable: true,
          writable: true,
        });
        attached = globalThis.chrome.permissions === wrappedPerms;
      }
    } catch {}
    if (!attached) {
      try {
        const chromeBase = globalThis.chrome;
        globalThis.chrome = new Proxy(chromeBase, {
          get(target, prop, receiver) {
            if (prop === 'permissions') return wrappedPerms;
            return Reflect.get(target, prop, receiver);
          },
        });
      } catch {}
    }
  }

  // Provide a safe restricted-URL policy helper for shared modules (browser-tools.js)
  // that also blocks Mozilla Add-ons & Firefox Accounts origins.
  const isPermittedUrl = (address, allowBlank = false) => {
    if (allowBlank && address === 'about:blank') return true;
    try {
      const u = new URL(address);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
      if (u.username || u.password) return false;
      const host = u.hostname.toLowerCase().replace(/\.+$/, '');
      const pathname = u.pathname.toLowerCase();
      if (
        host === 'chromewebstore.google.com' ||
        (host === 'chrome.google.com' && pathname.startsWith('/webstore')) ||
        (host === 'microsoftedge.microsoft.com' && pathname.startsWith('/addons')) ||
        host === 'addons.mozilla.org' ||
        host === 'addons.allizom.org' ||
        host === 'accounts.firefox.com' ||
        host === 'accounts.stage.mozaws.net'
      ) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  };
  globalThis.cuwinFirefoxPermittedUrl = isPermittedUrl;
  if (!globalThis.dshDebugPolicy) {
    globalThis.dshDebugPolicy = Object.freeze({ urls: isPermittedUrl });
  }

  // Map chrome.sidePanel.open() to Firefox's native browser.sidebarAction.open().
  if (!globalThis.chrome.sidePanel && api.sidebarAction && typeof api.sidebarAction.open === 'function') {
    const sidePanelShim = Object.freeze({
      open(_opts) {
        try {
          const res = api.sidebarAction.open();
          return Promise.resolve(res);
        } catch (err) {
          return Promise.reject(err);
        }
      },
      setPanelBehavior() {
        return Promise.resolve();
      },
      setOptions() {
        return Promise.resolve();
      },
    });
    try {
      Object.defineProperty(globalThis.chrome, 'sidePanel', {
        value: sidePanelShim,
        configurable: true,
        writable: true,
      });
    } catch {
      try { globalThis.chrome.sidePanel = sidePanelShim; } catch {}
    }
  }

  // Polyfill chrome.runtime.getContexts() using Firefox's typed browser.extension.getViews()
  // so tab-access.js and library-requests.js verify popup/sidebar senders with documentId & incognito.
  if (globalThis.chrome.runtime && typeof globalThis.chrome.runtime.getContexts !== 'function') {
    const viewDocIds = new WeakMap();
    let docIdSeq = 0;
    const docIdFor = (win) => {
      if (!win || typeof win !== 'object') return `fx-doc-${++docIdSeq}`;
      let id = viewDocIds.get(win);
      if (!id) {
        id = `fx-doc-${(++docIdSeq).toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
        viewDocIds.set(win, id);
      }
      return id;
    };
    const getContextsShim = async (filter = {}) => {
      if (typeof api.extension?.getViews !== 'function') return [];
      const wantedTypes = Array.isArray(filter?.contextTypes) ? new Set(filter.contextTypes) : null;
      const wantedUrls = Array.isArray(filter?.documentUrls) ? new Set(filter.documentUrls) : null;
      const wantedDocIds = Array.isArray(filter?.documentIds) ? new Set(filter.documentIds) : null;
      const wantedTabIds = Array.isArray(filter?.tabIds) ? new Set(filter.tabIds) : null;
      const wantedWindowIds = Array.isArray(filter?.windowIds) ? new Set(filter.windowIds) : null;
      const seen = new Set();
      const usedTabIds = new Set();
      const out = [];
      let cachedTabs = null;
      const listAllTabs = async () => {
        if (cachedTabs !== null) return cachedTabs;
        try {
          cachedTabs = (await api.tabs?.query?.({})) || [];
        } catch {
          cachedTabs = [];
        }
        return cachedTabs;
      };
      const resolveTabMeta = async (win, href) => {
        try {
          const cur = await win.browser?.tabs?.getCurrent?.();
          if (cur && Number.isInteger(cur.id)) {
            usedTabIds.add(cur.id);
            return {
              tabId: cur.id,
              windowId: Number.isInteger(cur.windowId) ? cur.windowId : -1,
            };
          }
        } catch {}
        try {
          const cur = await win.chrome?.tabs?.getCurrent?.();
          if (cur && Number.isInteger(cur.id)) {
            usedTabIds.add(cur.id);
            return {
              tabId: cur.id,
              windowId: Number.isInteger(cur.windowId) ? cur.windowId : -1,
            };
          }
        } catch {}
        const tabs = await listAllTabs();
        const match = tabs.find(t => t && Number.isInteger(t.id) && t.url === href && !usedTabIds.has(t.id));
        if (match) {
          usedTabIds.add(match.id);
          return {
            tabId: match.id,
            windowId: Number.isInteger(match.windowId) ? match.windowId : -1,
          };
        }
        return { tabId: -1, windowId: -1 };
      };
      const collect = async (fxType, contextType) => {
        if (wantedTypes && !wantedTypes.has(contextType)) return;
        let views = [];
        try { views = api.extension.getViews({ type: fxType }) || []; } catch { views = []; }
        for (const win of views) {
          if (!win || seen.has(win)) continue;
          seen.add(win);
          let href = '';
          try { href = String(win.location?.href || ''); } catch { continue; }
          const documentId = docIdFor(win);
          if (wantedUrls && !wantedUrls.has(href)) continue;
          if (wantedDocIds && !wantedDocIds.has(documentId)) continue;
          const incognito = Boolean(win.browser?.extension?.inIncognitoContext);
          if (typeof filter?.incognito === 'boolean' && filter.incognito !== incognito) continue;
          const { tabId, windowId } = fxType === 'tab'
            ? await resolveTabMeta(win, href)
            : { tabId: -1, windowId: -1 };
          if (wantedTabIds && !wantedTabIds.has(tabId)) continue;
          if (wantedWindowIds && !wantedWindowIds.has(windowId)) continue;
          out.push({
            contextType,
            documentUrl: href,
            documentId,
            incognito,
            tabId,
            windowId,
          });
        }
      };
      await collect('popup', 'POPUP');
      await collect('sidebar', 'SIDE_PANEL');
      await collect('tab', 'TAB');
      return out;
    };
    try {
      Object.defineProperty(globalThis.chrome.runtime, 'getContexts', {
        value: getContextsShim,
        configurable: true,
        writable: true,
      });
    } catch {
      try { globalThis.chrome.runtime.getContexts = getContextsShim; } catch {}
    }
  }

  // In Firefox MV3, if the user revoked broad host access in about:addons, requesting
  // per-origin permission during the user's "Allow this site" click gesture ensures
  // same-origin session approval still works smoothly across tabs and navigations.
  if (typeof document !== 'undefined' && typeof window !== 'undefined') {
    const isPopup = (() => {
      try { return location.href.startsWith(api.runtime.getURL('popup.html')); } catch { return false; }
    })();
    if (isPopup) {
      window.addEventListener('DOMContentLoaded', () => {
        const allowSiteBtn = document.getElementById('allow-site');
        const originNode = document.getElementById('tab-origin');
        if (allowSiteBtn && originNode && typeof api.permissions?.request === 'function') {
          allowSiteBtn.addEventListener('click', (event) => {
            if (event && event.isTrusted === false) return;
            const rawText = String(originNode.textContent || '').trim();
            // Multi-host popup formats label as "<HostName> · https://origin".
            const parts = rawText.split('·').map(p => p.trim()).filter(Boolean);
            const rawOrigin = parts.length ? parts[parts.length - 1] : rawText;
            if (!isPermittedUrl(rawOrigin)) return;
            const originPattern = `${new URL(rawOrigin).origin}/*`;
            // Call permissions.request directly inside the synchronous user input handler
            // so Firefox preserves the click gesture; already-granted origins resolve immediately.
            try {
              void Promise.resolve(api.permissions.request({ origins: [originPattern] })).catch(() => {});
            } catch {}
          }, true);
        }
        // Update footer companion link copy to reflect Firefox 0.7.1+ support cleanly.
        const companionLink = document.querySelector('[data-text="popup_companion_link"]');
        if (companionLink) {
          const isZh = String(api.i18n?.getUILanguage?.() || '').toLowerCase().startsWith('zh');
          setTimeout(() => {
            companionLink.textContent = isZh
              ? 'Computer Use Win 0.7.1 及以上版本'
              : 'Computer Use Win 0.7.1 or later';
          }, 0);
        }
      }, { once: true });
    }
  }
})();
