// One short-lived request per connection. Only the extension's own visible review
// page can prepare a preview or share selected items. Native commands can only ask or poll.
globalThis.dshLibraryRequests = (() => {
  const sources = ['bookmarks', 'history', 'sessions', 'topSites', 'downloads'];
  const library = chrome.runtime.getURL('library.html'), popup = chrome.runtime.getURL('popup.html');
  let request;
  function notify() { chrome.runtime.sendMessage({ type: 'library-state-changed' }).catch(() => {}); }
  function reset() { if (request) { request = undefined; notify(); } }
  function current() {
    if (request && (Date.now() >= request.deadline || !request.live())) reset();
    return request;
  }
  function safeUrl(raw) {
    if (typeof raw !== 'string' || !/^https?:\/\//i.test(raw) || /[\u0000-\u0020\u007f\\]/.test(raw)) return null;
    try {
      const u = new URL(raw), host = u.hostname.replace(/\.$/, ''), path = decodeURIComponent(u.pathname);
      if (u.username || u.password || host === 'chromewebstore.google.com' ||
          (host === 'chrome.google.com' && path.toLowerCase().startsWith('/webstore')) ||
          (host === 'microsoftedge.microsoft.com' && path.toLowerCase().startsWith('/addons'))) return null;
      // Share ordinary paths, but never credentials, URL queries or fragments.
      // A path resembling a signed link, email address or private identifier reduces to the site.
      if (!/^\/[a-zA-Z0-9._\-/]*$/.test(path) || /(?:token|secret|session|password|reset|invite|oauth|auth|verify|login|sign[-_]?in|share[-_]?key)/i.test(path) ||
          /[a-zA-Z0-9_-]{24,}|\d{5,}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}/i.test(path)) return u.origin + '/';
      return u.origin + u.pathname;
    } catch { return null; }
  }
  function safeTitle(raw) {
    return String(raw ?? '').replace(/https?:\/\/[^\s<>]+/gi, url => safeUrl(url) || '')
      .replace(/\b(?:token|password|access_token|api_key|secret)=[^\s&]+/gi, '…')
      .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, 200);
  }
  function shareable(source, row) {
    if (!row || typeof row !== 'object') return null;
    if (source === 'downloads') {
      const filename = safeTitle(String(row.filename ?? '').split(/[\\/]/).pop());
      const state = ['complete', 'interrupted', 'removed', 'in_progress'].includes(row.state) ? row.state : 'unknown';
      return filename ? { filename, state } : null;
    }
    const url = safeUrl(row.url);
    return url ? { title: safeTitle(row.title) || new URL(url).hostname, url } : null;
  }
  function handle(params, live) {
    const isLive = typeof live === 'function' ? live : () => live === true;
    if (!isLive()) { reset(); return { status: 'expired' }; }
    const active = current(), keys = Object.keys(params ?? {}).sort().join(',');
    if (keys === 'requestId') {
      if (!active || active.id !== params.requestId) return { status: 'expired' };
      const result = { status: active.status, requestId: active.id };
      if (active.status === 'ready') { result.results = active.results; reset(); }
      return result;
    }
    const query = typeof params?.query === 'string' ? params.query.trim() : '';
    if (keys !== 'query,source' || !sources.includes(params.source) || query.length < 2 || query.length > 160 || /[\u0000-\u001f\u007f]/.test(query))
      throw new Error('Expected one source and a search term of 2 to 160 characters, or a requestId to poll.');
    if (active && active.status !== 'declined') return { status: 'busy' };
    request = { id: crypto.randomUUID(), source: params.source, query, status: 'pending', deadline: Date.now() + 180000, live: isLive };
    notify();
    return { status: 'pending', requestId: request.id };
  }
  async function documentFor(sender, url, types) {
    if (sender.id !== chrome.runtime.id || sender.url !== url || sender.tab?.incognito || (sender.frameId ?? 0) !== 0) return null;
    const filter = { documentUrls: [url], contextTypes: types };
    if (sender.documentId) filter.documentIds = [sender.documentId];
    if (sender.tab?.id != null) filter.tabIds = [sender.tab.id];
    const matches = (await chrome.runtime.getContexts(filter)).filter(ctx => ctx.documentUrl === url && ctx.incognito === false &&
      types.includes(ctx.contextType) && (!sender.documentId || sender.documentId === ctx.documentId) &&
      (sender.tab?.id == null || sender.tab.id === ctx.tabId));
    return matches.length === 1 && matches[0].documentId ? matches[0].documentId : null;
  }
  async function ui(message, sender) {
    if (message.type === 'library-pending') {
      const ok = await documentFor(sender, popup, ['POPUP']);
      return { pending: Boolean(ok && current()?.status === 'pending') };
    }
    const doc = await documentFor(sender, library, ['TAB', 'SIDE_PANEL']);
    const active = current();
    if (!doc || !active || active.status !== 'pending') return { status: 'unavailable' };
    if (message.type === 'library-review-status') return { status: 'pending', requestId: active.id, source: active.source, query: active.query, expiresAt: active.deadline };
    if (message.requestId !== active.id) return { status: 'unavailable' };
    if (message.type === 'library-review-decline') {
      active.status = 'declined'; delete active.preview; notify();
      return { status: 'declined' };
    }
    const permitted = await chrome.permissions.contains({ permissions: [active.source] });
    if (!permitted || current() !== active || active.status !== 'pending') return { status: 'unavailable' };
    if (message.type === 'library-review-preview') {
      if (!Array.isArray(message.items) || message.items.length > 50) return { status: 'unavailable' };
      const items = [], seen = new Set();
      for (const item of message.items) {
        const safe = shareable(active.source, item);
        const key = JSON.stringify(safe);
        if (safe && !seen.has(key)) { items.push(safe); seen.add(key); }
      }
      active.preview = { token: crypto.randomUUID(), doc, items };
      return { status: 'preview', token: active.preview.token, items };
    }
    const preview = active.preview, indices = message.indices;
    if (!preview || preview.doc !== doc || preview.token !== message.token || !Array.isArray(indices) ||
        !indices.length || indices.length > 10 || new Set(indices).size !== indices.length ||
        !indices.every(i => Number.isInteger(i) && i >= 0 && i < preview.items.length)) return { status: 'unavailable' };
    active.results = indices.map(i => preview.items[i]);
    active.status = 'ready'; delete active.preview; notify();
    return { status: 'ready' };
  }
  const types = ['library-pending', 'library-review-status', 'library-review-decline', 'library-review-preview', 'library-review-share'];
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (!types.includes(message?.type)) return;
    ui(message, sender).then(reply, () => reply({ status: 'unavailable' }));
    return true;
  });
  chrome.permissions.onRemoved.addListener(change => {
    const active = current();
    if (!active || !change.permissions?.includes(active.source)) return;
    if (active.status === 'ready') reset();
    else delete active.preview;
  });
  return { handle, reset };
})();
