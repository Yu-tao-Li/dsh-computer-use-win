// The page target emits a download GUID but cannot see the final filename on disk.
// Never join those events to the browser's global download history by URL or time.
// Only explicit DSH.startAuthorizedDownload (same-origin GET via chrome.downloads.download)
// binds an authoritative numeric chromeDownloadId tracked across debugger detach.
globalThis.dshTaskDownloads = (() => {
  let enabled = false;
  const intents = new Map();
  const transfers = new Map();
  const expiresMs = 12000;
  let tracker = null;
  let chromeBound = false;
  let updateListener = () => {};

  function ensureTracker() {
    if (!tracker && globalThis.dshDownloadTracker?.createDownloadTracker) {
      tracker = globalThis.dshDownloadTracker.createDownloadTracker();
    }
    return tracker;
  }

  function notifyUpdate(record) {
    if (!record) return;
    try { updateListener(record); } catch {}
  }

  function handleChromeDownloadCreated(item) {
    const tr = ensureTracker();
    if (!tr) return { matched: false, ignored: true, reason: 'tracker_unavailable' };
    const res = tr.onGlobalDownloadCreated(item);
    if (res?.matched && res.record) notifyUpdate(res.record);
    return res;
  }

  function handleChromeDownloadChanged(delta) {
    const tr = ensureTracker();
    if (!tr) return null;
    const updated = tr.updateChromeDownload(delta);
    if (updated) notifyUpdate(updated);
    return updated;
  }

  function bindChromeDownloads() {
    if (chromeBound) return true;
    const api = typeof chrome !== 'undefined' ? chrome : globalThis.chrome;
    if (!api?.downloads) return false;
    if (api.downloads.onCreated && typeof api.downloads.onCreated.addListener === 'function') {
      api.downloads.onCreated.addListener(handleChromeDownloadCreated);
    }
    if (api.downloads.onChanged && typeof api.downloads.onChanged.addListener === 'function') {
      api.downloads.onChanged.addListener(handleChromeDownloadChanged);
    }
    chromeBound = true;
    return true;
  }

  function forget(tabId, emit, reason = 'requested') {
    intents.delete(tabId);
    for (const [guid, transfer] of transfers) {
      if (transfer.tabId !== tabId) continue;
      transfers.delete(guid);
      emit?.('Browser.downloadProgress', {guid, state:'trackingEnded'});
    }
    const tr = ensureTracker();
    if (tr) {
      const detached = tr.onDebuggerDetached(tabId, reason);
      for (const rec of detached?.endedRecords ?? []) notifyUpdate(rec);
    }
  }

  function clear() { intents.clear(); transfers.clear(); }

  function negotiate(config) {
    enabled = config?.behavior === 'default' && config.eventsEnabled === true &&
      Object.keys(config).every(key => key === 'behavior' || key === 'eventsEnabled');
    clear();
  }

  // The isolated document only describes the top-level link or interactive
  // button/control under DSH's pointer. The original click still runs normally.
  function clickedDownloadTarget(x, y) {
    const el = document.elementFromPoint(x, y);
    if (!el) return '';
    const link = el.closest?.('a[href]');
    if (link) {
      if (link.target && link.target.toLowerCase() !== '_self') return '';
      return { kind: 'link', href: link.href, hasDownloadAttr: Boolean(link.hasAttribute?.('download')) };
    }
    const control = el.closest?.('button, [role="button"], input[type="button"], input[type="submit"], [download], [onclick]');
    if (control) return { kind: 'button' };
    return '';
  }

  function isAllowedDownloadBeginUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
    const trimmed = rawUrl.trim();
    if (dshDebugPolicy.urls(trimmed, false)) return true;
    if (/^blob:(?:https?:\/\/|null\/)/i.test(trimmed)) return true;
    if (/^data:[a-z0-9.+-]+\/[a-z0-9.+-]+/i.test(trimmed)) return true;
    return false;
  }

  function isEnterKeyArgs(args) {
    if (!args || typeof args !== 'object') return false;
    if (args.type !== 'rawKeyDown' && args.type !== 'keyDown') return false;
    return args.key === 'Enter' || args.code === 'Enter' || args.windowsVirtualKeyCode === 13;
  }

  async function arm(tabId, method, args, send, live, taskId = 'default', options = {}) {
    const click = method === 'Input.dispatchMouseEvent' && args?.type === 'mouseReleased' &&
      args.button === 'left' && Number.isFinite(args.x) && Number.isFinite(args.y);
    const enterKey = method === 'Input.dispatchKeyEvent' && isEnterKeyArgs(args);
    const navigate = method === 'Page.navigate';
    const authorized = Boolean(
      options && typeof options === 'object' && (
        options.authorized === true ||
        options.access === 'read_write' ||
        options.allowDownload === true
      )
    );
    if (!enabled || (!click && !navigate && !(enterKey && authorized))) return null;
    const previous = intents.get(tabId);
    if (previous && previous.until > Date.now()) {
      // Another candidate in the same tab makes the cause ambiguous.
      intents.delete(tabId);
      return null;
    }
    const ownerSid = typeof options?.hostSessionId === 'string' && options.hostSessionId.trim()
      ? options.hostSessionId.trim().slice(0, 128)
      : undefined;
    const intent = {
      tabId,
      taskId: String(taskId || 'default'),
      ...(ownerSid ? { hostSessionId: ownerSid } : {}),
      until: Date.now() + expiresMs,
      confirmed: false,
      authorized,
      armed: false,
      allowScriptOrRedirect: false,
    };
    intents.set(tabId, intent);
    try {
      const frame = (await send('Page.getFrameTree', {})).frameTree.frame;
      if (!frame?.id || frame.parentId || !dshDebugPolicy.urls(frame.url)) return null;
      const frameOrigin = new URL(frame.url).origin;
      let address = '';
      let allowScriptOrRedirect = false;
      if (enterKey) {
        allowScriptOrRedirect = true;
      } else if (navigate) {
        const navUrl = args?.url;
        if (!dshDebugPolicy.urls(navUrl)) return null;
        const navOrigin = new URL(navUrl).origin;
        if (navOrigin === frameOrigin) {
          address = navUrl;
          allowScriptOrRedirect = authorized;
        } else if (authorized) {
          address = navUrl;
          allowScriptOrRedirect = true;
        } else {
          return null;
        }
      } else if (click) {
        const world = await send('Page.createIsolatedWorld', {frameId: frame.id, worldName: 'dsh-download-link'});
        const reply = await send('Runtime.callFunctionOn', {
          executionContextId: world.executionContextId, functionDeclaration: String(clickedDownloadTarget),
          arguments: [{value: args.x}, {value: args.y}], returnByValue: true
        });
        const val = reply.result?.value;
        if (typeof val === 'string') {
          if (dshDebugPolicy.urls(val) && new URL(val).origin === frameOrigin) {
            address = val;
            allowScriptOrRedirect = authorized;
          } else if (authorized && (val === 'button' || isAllowedDownloadBeginUrl(val))) {
            allowScriptOrRedirect = true;
          } else {
            return null;
          }
        } else if (val && typeof val === 'object') {
          if (val.kind === 'link') {
            const href = typeof val.href === 'string' ? val.href : '';
            if (dshDebugPolicy.urls(href) && new URL(href).origin === frameOrigin) {
              address = href;
              allowScriptOrRedirect = authorized;
            } else if (authorized && (val.hasDownloadAttr === true || isAllowedDownloadBeginUrl(href) || /^javascript:/i.test(href))) {
              allowScriptOrRedirect = true;
            } else {
              return null;
            }
          } else if (val.kind === 'button' && authorized) {
            allowScriptOrRedirect = true;
          } else {
            return null;
          }
        } else {
          return null;
        }
      }
      if (!address && !allowScriptOrRedirect) return null;
      if (!enabled || !live() || intents.get(tabId) !== intent || Date.now() > intent.until) return null;
      Object.assign(intent, {
        address,
        frameId: frame.id,
        origin: frameOrigin,
        allowScriptOrRedirect,
        armed: true,
      });
      return intent;
    } catch { return null; }
    finally { if (!intent.armed && intents.get(tabId) === intent) intents.delete(tabId); }
  }

  function begin(intent, emit) {
    if (!intent.confirmed || !intent.item || intents.get(intent.tabId) !== intent) return;
    intents.delete(intent.tabId);
    const {guid, name, progress, attribution} = intent.item;
    const resolvedAttribution = attribution === 'script_or_redirect' ? 'script_or_redirect' : 'same_origin_link';
    transfers.set(guid, {
      tabId: intent.tabId,
      origin: intent.origin,
      taskId: intent.taskId || 'default',
      attribution: resolvedAttribution,
    });
    const tr = ensureTracker();
    if (tr) {
      try {
        const rec = tr.registerCdpDownload({
          taskId: intent.taskId || 'default',
          tabId: intent.tabId,
          ...(intent.hostSessionId ? { hostSessionId: intent.hostSessionId } : {}),
          cdpGuid: guid,
          suggestedFilename: name,
          attribution: resolvedAttribution,
        });
        notifyUpdate(rec);
      } catch {}
    }
    // Ordinary clicks get a suggested name. No global ID, disk path, URL query or fragment is sent.
    const payload = intent.authorized
      ? {frameId:intent.frameId, guid, suggestedFilename:name, url:'', attribution: resolvedAttribution}
      : {frameId:intent.frameId, guid, suggestedFilename:name, url:''};
    emit('Browser.downloadWillBegin', payload);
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
    const tr = ensureTracker();
    if (tr) {
      const updated = tr.updateCdpProgress({
        cdpGuid: p.guid,
        tabId,
        state: p.state,
        bytesReceived: p.receivedBytes,
        totalBytes: p.totalBytes,
      });
      if (updated) notifyUpdate(updated);
    }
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
    if (method !== 'Page.downloadWillBegin' || !intent || !intent.armed || Date.now() > intent.until ||
        p.frameId !== intent.frameId) return;
    let attribution = '';
    if (intent.address && p.url === intent.address) {
      let addrOrigin = '';
      try { addrOrigin = new URL(intent.address).origin; } catch {}
      attribution = addrOrigin === intent.origin ? 'same_origin_link' : (intent.allowScriptOrRedirect ? 'script_or_redirect' : '');
    } else if (intent.allowScriptOrRedirect && isAllowedDownloadBeginUrl(p.url)) {
      attribution = 'script_or_redirect';
    }
    if (!attribution) return;
    if (intent.item || transfers.has(p.guid)) { intents.delete(tabId); return; }
    const name = p.suggestedFilename;
    if (typeof name !== 'string' || !name || name.length > 255 || /[\\/:\x00-\x1f\x7f]/.test(name)) return;
    intent.item = {guid:p.guid, name, attribution};
    intent.attribution = attribution;
    begin(intent, emit);
  }

  function onUrl(tabId, url, emit) {
    let origin;
    try { origin = new URL(url).origin; } catch { }
    if ((intents.has(tabId) && intents.get(tabId).origin !== origin) ||
        [...transfers.values()].some(item => item.tabId === tabId && item.origin !== origin)) forget(tabId, emit);
  }

  // Explicit same-origin GET download via chrome.downloads.download returning authoritative numeric chromeDownloadId.
  // Continues tracking via chrome.downloads.onChanged even after chrome.debugger detaches.
  async function startAuthorizedDownload({
    taskId = 'default',
    hostSessionId,
    tabId,
    url,
    suggestedFilename,
    expectedOrigin,
    lease,
    access,
    allowDownload,
    leaseTaskId,
  } = {}) {
    const effectiveAccess = access ?? lease?.access;
    const effectiveAllowDownload = allowDownload ?? lease?.allowDownload;
    const effectiveLeaseTaskId = leaseTaskId ?? lease?.taskId;
    if (effectiveAccess !== undefined && effectiveAccess !== 'read_write' && effectiveAllowDownload !== true) {
      const err = new Error('DOWNLOAD_FORBIDDEN_ON_READ_ONLY_LEASE: Authorized downloads require read_write or explicit allowDownload lease.');
      err.code = 'DOWNLOAD_FORBIDDEN_ON_READ_ONLY_LEASE';
      throw err;
    }
    const cleanTaskId = typeof taskId === 'string' && taskId.trim() ? taskId.trim() : '';
    if (typeof effectiveLeaseTaskId === 'string' && effectiveLeaseTaskId.trim()) {
      if (!cleanTaskId || cleanTaskId !== effectiveLeaseTaskId.trim()) {
        const err = new Error('DOWNLOAD_TASK_MISMATCH: Download taskId must strictly match the bound tab lease taskId.');
        err.code = 'DOWNLOAD_TASK_MISMATCH';
        throw err;
      }
    }
    if (typeof url !== 'string' || !dshDebugPolicy.urls(url, false)) {
      throw new Error('INVALID_ARGUMENTS: Download url must be a normal http(s) URL.');
    }
    const targetOrigin = new URL(url).origin;
    if (!expectedOrigin || targetOrigin !== expectedOrigin) {
      throw new Error('DOWNLOAD_ORIGIN_MISMATCH: Authorized download URL must match the tab origin.');
    }
    const api = typeof chrome !== 'undefined' ? chrome : globalThis.chrome;
    const hasPerm = api?.permissions?.contains
      ? await api.permissions.contains({ permissions: ['downloads'] }).catch(() => false)
      : Boolean(api?.downloads?.download);
    if (!hasPerm || typeof api?.downloads?.download !== 'function') {
      const err = new Error('DOWNLOADS_PERMISSION_REQUIRED: Optional downloads permission is required for authorized downloads.');
      err.code = 'DOWNLOADS_PERMISSION_REQUIRED';
      throw err;
    }
    bindChromeDownloads();
    const tr = ensureTracker();
    if (!tr) throw new Error('DOWNLOAD_TRACKER_UNAVAILABLE');
    const cleanName = typeof suggestedFilename === 'string' && suggestedFilename.trim() &&
      suggestedFilename.length <= 255 && !/[\\/:\x00-\x1f\x7f]/.test(suggestedFilename)
      ? suggestedFilename.trim()
      : undefined;
    const chromeDownloadId = await api.downloads.download({
      url,
      method: 'GET',
      conflictAction: 'uniquify',
      saveAs: false,
      ...(cleanName ? { filename: cleanName } : {}),
    });
    if (!Number.isInteger(chromeDownloadId) || chromeDownloadId <= 0) {
      throw new Error('DOWNLOAD_START_FAILED: Browser did not return a valid chromeDownloadId.');
    }
    const ownerSid = typeof hostSessionId === 'string' && hostSessionId.trim()
      ? hostSessionId.trim().slice(0, 128)
      : undefined;
    const record = tr.registerAuthorizedDownload({
      taskId: cleanTaskId || 'default',
      tabId: Number.isInteger(tabId) ? tabId : undefined,
      ...(ownerSid ? { hostSessionId: ownerSid } : {}),
      chromeDownloadId,
      suggestedFilename: cleanName,
    });
    notifyUpdate(record);
    return record;
  }

  function listRecords(filter = {}) {
    const tr = ensureTracker();
    return tr ? tr.listRecords(filter) : [];
  }

  function getRecord(recordId) {
    const tr = ensureTracker();
    return tr ? tr.getRecord(recordId) : null;
  }

  function prune(nowMs = Date.now()) {
    const ts = Number.isFinite(nowMs) ? nowMs : Date.now();
    let prunedIntents = 0;
    for (const [tabId, intent] of [...intents.entries()]) {
      if (!intent || !Number.isFinite(intent.until) || intent.until <= ts) {
        intents.delete(tabId);
        prunedIntents++;
      }
    }
    const tr = ensureTracker();
    let prunedRecords = 0;
    if (tr && typeof tr.prune === 'function') {
      const before = typeof tr.getStats === 'function' ? tr.getStats().recordsById : 0;
      tr.prune(ts);
      const after = typeof tr.getStats === 'function' ? tr.getStats().recordsById : 0;
      prunedRecords = Math.max(0, before - after);
    }
    return { prunedIntents, prunedRecords };
  }

  return Object.freeze({
    ATTRIBUTION_WINDOW_MS: expiresMs,
    negotiate, arm, dispatched, event, forget, clear, onUrl,
    startAuthorizedDownload,
    onGlobalDownloadCreated: handleChromeDownloadCreated,
    onChromeDownloadChanged: handleChromeDownloadChanged,
    bindChromeDownloads,
    listRecords,
    getRecord,
    prune,
    onUpdate: cb => { updateListener = typeof cb === 'function' ? cb : () => {}; },
  });
})();
