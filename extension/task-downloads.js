// The page target emits a download GUID but cannot see the final filename on disk.
// Never join those events to the browser's global download history by URL or time.
globalThis.dshTaskDownloads = (() => {
  let enabled = false;
  const intents = new Map();
  const transfers = new Map();
  const expiresMs = 1800;

  function forget(tabId, emit) {
    intents.delete(tabId);
    for (const [guid, transfer] of transfers) {
      if (transfer.tabId !== tabId) continue;
      transfers.delete(guid);
      emit?.('Browser.downloadProgress', {guid, state:'trackingEnded'});
    }
  }

  function clear() { intents.clear(); transfers.clear(); }

  function negotiate(config) {
    enabled = config?.behavior === 'default' && config.eventsEnabled === true &&
      Object.keys(config).every(key => key === 'behavior' || key === 'eventsEnabled');
    clear();
  }

  // The isolated document only describes the ordinary top-level link under DSH's
  // pointer. The original click still runs, including the page's normal handlers.
  function clickedHref(x, y) {
    const link = document.elementFromPoint(x, y)?.closest('a[href]');
    if (!link || (link.target && link.target.toLowerCase() !== '_self')) return '';
    return link.href;
  }

  async function arm(tabId, method, args, send, live) {
    const click = method === 'Input.dispatchMouseEvent' && args.type === 'mouseReleased' &&
      args.button === 'left' && Number.isFinite(args.x) && Number.isFinite(args.y);
    const navigate = method === 'Page.navigate';
    if (!enabled || (!click && !navigate)) return null;
    const previous = intents.get(tabId);
    if (previous && previous.until > Date.now()) {
      // Another candidate in the same tab makes the cause ambiguous.
      intents.delete(tabId);
      return null;
    }
    const intent = {tabId, until: Date.now() + expiresMs, confirmed: false};
    intents.set(tabId, intent);
    try {
      const frame = (await send('Page.getFrameTree', {})).frameTree.frame;
      if (!frame?.id || frame.parentId || !dshDebugPolicy.urls(frame.url)) return null;
      let address = args.url;
      if (click) {
        const world = await send('Page.createIsolatedWorld', {frameId: frame.id, worldName: 'dsh-download-link'});
        const reply = await send('Runtime.callFunctionOn', {
          executionContextId: world.executionContextId, functionDeclaration: String(clickedHref),
          arguments: [{value: args.x}, {value: args.y}], returnByValue: true
        });
        address = reply.result?.value;
      }
      if (!dshDebugPolicy.urls(address) || new URL(address).origin !== new URL(frame.url).origin ||
          !enabled || !live() || intents.get(tabId) !== intent || Date.now() > intent.until) return null;
      Object.assign(intent, {address, frameId: frame.id, origin: new URL(frame.url).origin});
      return intent;
    } catch { return null; }
    finally { if (!intent.address && intents.get(tabId) === intent) intents.delete(tabId); }
  }

  function begin(intent, emit) {
    if (!intent.confirmed || !intent.item || intents.get(intent.tabId) !== intent) return;
    intents.delete(intent.tabId);
    const {guid, name, progress} = intent.item;
    transfers.set(guid, {tabId: intent.tabId, origin: intent.origin});
    // Ordinary clicks get a suggested name. No global ID, disk path, URL query or fragment is sent.
    emit('Browser.downloadWillBegin', {frameId:intent.frameId, guid, suggestedFilename:name, url:''});
    if (progress) deliverProgress(intent.tabId, progress, emit);
  }

  function dispatched(intent, result, isNavigation, emit) {
    if (!intent || intents.get(intent.tabId) !== intent) return;
    if (!result || (isNavigation && (result.isDownload !== true || result.frameId !== intent.frameId))) {
      intents.delete(intent.tabId); return;
    }
    intent.confirmed = true;
    begin(intent, emit);
  }

  function deliverProgress(tabId, p, emit) {
    const item = transfers.get(p.guid);
    if (item?.tabId !== tabId || !['inProgress','completed','canceled'].includes(p.state)) return;
    const progress = {guid:p.guid,state:p.state};
    if (Number.isFinite(p.receivedBytes) && p.receivedBytes >= 0) progress.receivedBytes = p.receivedBytes;
    if (p.state !== 'inProgress') transfers.delete(p.guid);
    emit('Browser.downloadProgress', progress);
  }

  function event(tabId, method, p, emit) {
    if (!enabled || !p || typeof p.guid !== 'string' || !p.guid || p.guid.length > 100) return;
    const intent = intents.get(tabId);
    if (method === 'Page.downloadProgress') {
      if (intent?.item?.guid === p.guid) intent.item.progress = p;
      else deliverProgress(tabId, p, emit);
      return;
    }
    if (method !== 'Page.downloadWillBegin' || !intent || Date.now() > intent.until ||
        p.frameId !== intent.frameId || p.url !== intent.address) return;
    if (intent.item || transfers.has(p.guid)) { intents.delete(tabId); return; }
    const name = p.suggestedFilename;
    if (typeof name !== 'string' || !name || name.length > 255 || /[\\/:\x00-\x1f\x7f]/.test(name)) return;
    intent.item = {guid:p.guid,name};
    begin(intent, emit);
  }

  function onUrl(tabId, url, emit) {
    let origin;
    try { origin = new URL(url).origin; } catch { }
    if ((intents.has(tabId) && intents.get(tabId).origin !== origin) ||
        [...transfers.values()].some(item => item.tabId === tabId && item.origin !== origin)) forget(tabId, emit);
  }

  return Object.freeze({negotiate, arm, dispatched, event, forget, clear, onUrl});
})();
