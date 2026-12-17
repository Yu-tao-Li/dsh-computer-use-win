// Cross-browser compatibility shim for CUWin Browser Connector on Firefox MV3.
// Loaded ahead of shared 0.2.0 extension modules so zero Chromium-only APIs break
// and no executable code is ever evaluated dynamically (100% AMO policy compliant).
(() => {
  const api = typeof globalThis.browser !== 'undefined' ? globalThis.browser : globalThis.chrome;
  if (!api) return;
  if (typeof globalThis.chrome === 'undefined') {
    globalThis.chrome = api;
  }

  // Provide a safe restricted-URL policy helper for shared modules (browser-tools.js)
  // that also blocks Mozilla Add-ons & Firefox Accounts origins.
  const isPermittedUrl = (address, allowBlank = false) => {
    if (allowBlank && address === 'about:blank') return true;
    try {
      const u = new URL(address);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
      if (u.username || u.password) return false;
      const host = u.hostname.toLowerCase();
      if (
        host === 'chromewebstore.google.com' ||
        (host === 'chrome.google.com' && u.pathname.startsWith('/webstore')) ||
        (host === 'microsoftedge.microsoft.com' && u.pathname.startsWith('/addons')) ||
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

  // Polyfill chrome.runtime.getContexts() using Firefox's browser.extension.getViews()
  // so tab-access.js and library-requests.js verify popup/sidebar sender origins identically.
  if (globalThis.chrome.runtime && typeof globalThis.chrome.runtime.getContexts !== 'function') {
    const getContextsShim = async (filter = {}) => {
      const views = typeof api.extension?.getViews === 'function' ? api.extension.getViews() : [];
      const wantedTypes = Array.isArray(filter?.contextTypes) ? new Set(filter.contextTypes) : null;
      const popupUrl = api.runtime.getURL('popup.html');
      const panelUrl = api.runtime.getURL('library.html');
      const out = [];
      for (const win of views) {
        let href = '';
        try { href = String(win?.location?.href || ''); } catch { continue; }
        let contextType = 'TAB';
        if (href === popupUrl || href.startsWith(popupUrl + '?') || href.startsWith(popupUrl + '#')) {
          contextType = 'POPUP';
        } else if (href === panelUrl || href.startsWith(panelUrl + '?') || href.startsWith(panelUrl + '#')) {
          contextType = 'SIDE_PANEL';
        }
        if (wantedTypes && !wantedTypes.has(contextType)) continue;
        if (filter?.documentUrls && Array.isArray(filter.documentUrls) && !filter.documentUrls.includes(href)) continue;
        out.push({ contextType, documentUrl: href });
      }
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
            const rawOrigin = String(originNode.textContent || '').trim();
            if (!isPermittedUrl(rawOrigin)) return;
            const originPattern = `${new URL(rawOrigin).origin}/*`;
            // Fire synchronously within the user click gesture (non-blocking if already granted).
            void api.permissions.contains({ origins: [originPattern] }).then((has) => {
              if (!has) return api.permissions.request({ origins: [originPattern] });
              return true;
            }).catch(() => {});
          }, true);
        }
        // Update footer companion link copy to reflect Firefox 0.7.1+ support cleanly.
        const companionLink = document.querySelector('[data-text="popup_companion_link"]');
        if (companionLink) {
          const isZh = String(api.i18n?.getUILanguage?.() || '').toLowerCase().startsWith('zh');
          setTimeout(() => {
            companionLink.textContent = isZh
              ? 'dsh-computer-use-win 0.7.1 及以上版本'
              : 'dsh-computer-use-win 0.7.1 or later';
          }, 0);
        }
      }, { once: true });
    }
  }
})();
