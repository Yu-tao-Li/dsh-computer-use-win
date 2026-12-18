// Local opt-in history. Each attachment records steps and thumbnails in IndexedDB.
globalThis.dshTaskRecorder = (() => {
  const RECORDING_KEY = 'wcuRecordingEnabled';
  const METADATA_REDACTION_KEY = 'wcuMetadataRedaction';
  const CONTENT_REDACTION_KEY = 'wcuContentRedaction';
  const tMsg = (key, fallback, args) => {
    let text = '';
    try { text = chrome.i18n?.getMessage?.(key) || ''; } catch { }
    if (!text) text = fallback;
    if (args) text = text.replace(/\$(\d+)|\{(\d+)\}/g, (_, a, b) => String(args[Number(a || b) - 1] ?? ''));
    return text;
  };
  const getStore = () => globalThis.dshRecordStore || null;
  let storeEpoch = 0;
  function notifyRecordsChanged() {
    try {
      const pending = chrome.runtime?.sendMessage?.({ type: 'dashboard-records-changed' });
      if (pending && typeof pending.catch === 'function') pending.catch(() => { });
    } catch { }
  }
  let recordingEnabled = false;
  let metadataRedaction = true;
  let contentRedaction = true;
  let privacyBlocked = false;
  let privacyEpoch = 0;
  function setPrivacyCurtain(active) {
    if (active && !privacyBlocked) {
      privacyEpoch++;
      for (const rec of sessions.values()) clearTimeout(rec.timer);
    }
    privacyBlocked = active === true;
  }
  const changedDuringLoad = new Set();
  let settingsPromise = null;
  function loadRecordingSetting() {
    if (!settingsPromise) {
      settingsPromise = (async () => {
        try {
          const got = await chrome.storage.local.get([RECORDING_KEY, METADATA_REDACTION_KEY, CONTENT_REDACTION_KEY]);
          if (!changedDuringLoad.has(RECORDING_KEY)) recordingEnabled = got[RECORDING_KEY] === true;
          if (!changedDuringLoad.has(METADATA_REDACTION_KEY)) metadataRedaction = got[METADATA_REDACTION_KEY] !== false;
          if (!changedDuringLoad.has(CONTENT_REDACTION_KEY)) contentRedaction = got[CONTENT_REDACTION_KEY] !== false;
        } catch { /* Keep safe defaults and any newer storage events. */ }
      })();
    }
    return settingsPromise;
  }
  function stopActiveRecording() {
    for (const [tabId, rec] of [...sessions.entries()]) {
      clearTimeout(rec.timer);
      rec.cancelled = true;
      rec.active = false;
      rec.finished = true;
      rec.lastActiveAt = Date.now();
      sessions.delete(tabId);
      if (rec.steps.length) queuePersist(rec);
    }
  }
  function setRecordingEnabled(enabled) {
    const was = recordingEnabled;
    recordingEnabled = enabled === true;
    if (was && !recordingEnabled) stopActiveRecording();
  }
  try {
    chrome.storage.onChanged?.addListener?.((changes, area) => {
      if (area !== 'local' || !changes) return;
      for (const key of [RECORDING_KEY, METADATA_REDACTION_KEY, CONTENT_REDACTION_KEY]) {
        if (Object.hasOwn(changes, key)) changedDuringLoad.add(key);
      }
      if (Object.prototype.hasOwnProperty.call(changes, RECORDING_KEY)) {
        setRecordingEnabled(changes[RECORDING_KEY].newValue === true);
      }
      if (Object.prototype.hasOwnProperty.call(changes, METADATA_REDACTION_KEY)) {
        metadataRedaction = changes[METADATA_REDACTION_KEY].newValue !== false;
      }
      if (Object.prototype.hasOwnProperty.call(changes, CONTENT_REDACTION_KEY)) {
        privacyEpoch++;
        contentRedaction = changes[CONTENT_REDACTION_KEY].newValue !== false;
      }
    });
  } catch { }
  const MAX_STEPS = 30;
  // 1280 px wide so the text in the detail/replay viewer stays sharp (640 was blurry).
  const THUMB_WIDTH = 1280;
  const sessions = new Map();
  let chain = Promise.resolve();

  const hostOf = url => {
    try {
      const u = new URL(url);
      return u.host || '';
    } catch { return String(url || ''); }
  };
  const hostPathOf = url => {
    try {
      const u = new URL(url);
      return u.host + (u.pathname && u.pathname !== '/' ? u.pathname : '');
    } catch { return String(url || ''); }
  };
  const siteOf = url => {
    try {
      const u = new URL(url);
      return (u.protocol === 'http:' || u.protocol === 'https:') ? u.origin : '';
    } catch { return ''; }
  };

  function addStep(rec, label, delay = 350, url = undefined) {
    if (!recordingEnabled || privacyBlocked || rec.cancelled) return;
    if (rec.steps.length >= MAX_STEPS) return;
    const prev = rec.steps.length ? rec.steps[rec.steps.length - 1].t : -1;
    const t = Math.max(Date.now() - rec.startedAt, prev + 1);
    rec.steps.push({ t, label, ...(url ? { url } : {}), img: null });
    clearTimeout(rec.timer);
    rec.timer = setTimeout(() => { void captureLatest(rec); }, delay);
    queuePersist(rec);
  }

  // Called when DSH attaches to a tab. A record is owned by the DSH
  // session/task that attached it; a different owner starts a new record.
  async function start(tabId, owner = {}) {
    try { await loadRecordingSetting(); } catch { }
    if (!recordingEnabled || privacyBlocked) return;
    if (typeof owner?.isAlive === 'function') {
      try { if (!owner.isAlive()) return; } catch { return; }
    }
    const ownerSession = typeof owner?.hostSessionId === 'string' && owner.hostSessionId.trim()
      ? owner.hostSessionId.trim().slice(0, 128) : 'default';
    const ownerTask = typeof owner?.taskId === 'string' && owner.taskId.trim()
      ? owner.taskId.trim().slice(0, 128) : 'default';
    const ownerKey = ownerSession + '\u0000' + ownerTask;
    const existing = sessions.get(tabId);
    if (existing && !existing.finished) {
      if (existing.ownerKey !== ownerKey) {
        // Another DSH session/task took this tab: end the old record first.
        clearTimeout(existing.timer);
        existing.cancelled = true;
        existing.finished = true;
        existing.active = false;
        existing.lastActiveAt = Date.now();
        existing.dirty = true;
        sessions.delete(tabId);
        if (existing.steps.length) queuePersist(existing);
      } else {
      existing.active = true;
      existing.lastActiveAt = Date.now();
      clearTimeout(existing.timer);
      existing.timer = setTimeout(() => { void captureLatest(existing); }, 250);
      queuePersist(existing);
      return;
      }
    }
    const rec = {
      id: 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      tabId, ownerKey, hostSessionId: ownerSession, taskId: ownerTask, storeEpoch,
      startedAt: Date.now(), active: true, lastActiveAt: Date.now(),
      steps: [], finished: false, cancelled: false, capturing: false, timer: null,
      lastReadAt: 0, cover: null,
      // Use the approved attachment, never read a different page after detach.
      title: !metadataRedaction && typeof owner.title === 'string' ? owner.title : '',
      url: metadataRedaction ? siteOf(owner.url) : (owner.url || ''),
    };
    sessions.set(tabId, rec);
    addStep(rec, tMsg('task_step_start', '开始操作'), 500);
  }

  function b64ToBlob(b64, type) {
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type });
  }

  // Runs locally inside the page through the extension's debugger. Collects
  // normalized viewport rectangles for every editable field and every embedded
  // area whose content we cannot inspect, so the screenshot can be blacked out
  // before it is stored or displayed. No network/AI involvement.
  function scanPagePrivacy() {
    const vv = window.visualViewport;
    const offX = vv && Number.isFinite(vv.offsetLeft) ? Number(vv.offsetLeft) : 0;
    const offY = vv && Number.isFinite(vv.offsetTop) ? Number(vv.offsetTop) : 0;
    const vw = Math.max(1, Number(vv && vv.width > 0 ? vv.width : window.innerWidth) || 1);
    const vh = Math.max(1, Number(vv && vv.height > 0 ? vv.height : window.innerHeight) || 1);
    const rects = [];
    const EMBED_TAGS = new Set(['iframe', 'frame', 'canvas', 'video', 'embed', 'object']);
    const fields = new Set(['input', 'textarea', 'select']);
    const push = (rect, pad) => {
      const left = Math.max(0, Math.min(vw, rect.left - offX - pad));
      const top = Math.max(0, Math.min(vh, rect.top - offY - pad));
      const right = Math.max(0, Math.min(vw, rect.right - offX + pad));
      const bottom = Math.max(0, Math.min(vh, rect.bottom - offY + pad));
      const w = right - left, h = bottom - top;
      if (w <= 0 || h <= 0) return true;
      if (rects.length >= 300) return false;
      rects.push({ x: left / vw, y: top / vh, w: w / vw, h: h / vh });
      return true;
    };
    const roots = [document];
    const seenRoots = new Set();
    let seenEls = 0;
    while (roots.length) {
      const root = roots.shift();
      if (!root || seenRoots.has(root)) continue;
      seenRoots.add(root);
      let els;
      try { els = root.querySelectorAll('*'); } catch { return null; }
      for (const el of els) {
        if (!el || el.nodeType !== 1) continue;
        if (++seenEls > 12000) return null;
        if (el.shadowRoot) roots.push(el.shadowRoot);
        const tag = (el.tagName || '').toLowerCase();
        const embed = EMBED_TAGS.has(tag);
        if (!embed && !fields.has(tag) && !el.isContentEditable) continue;
        // Scan errors reject the whole frame. Include file names and custom input types.
        const rect = el.getBoundingClientRect();
        if (![rect.left, rect.top, rect.right, rect.bottom].every(Number.isFinite)) return null;
        if (rect.width <= 0 || rect.height <= 0) continue;
        if (!push(rect, embed ? 0 : 6)) return null;
      }
    }
    return { w: vw, h: vh, sx: (Number(window.scrollX) || 0) + offX, sy: (Number(window.scrollY) || 0) + offY, rects };
  }
  const PRIVACY_SCAN = '(' + scanPagePrivacy.toString() + ')()';
  function normalizeScan(v) {
    if (!v || typeof v !== 'object' || !Array.isArray(v.rects)) return null;
    const w = Number(v.w), h = Number(v.h), sx = Number(v.sx), sy = Number(v.sy);
    if (![w, h, sx, sy].every(Number.isFinite) || w <= 0 || h <= 0) return null;
    const rects = [];
    for (const r of v.rects) {
      if (rects.length >= 400) return null;
      if (!r || typeof r !== 'object') return null;
      const x = Number(r.x), y = Number(r.y), rw = Number(r.w), rh = Number(r.h);
      if (![x, y, rw, rh].every(Number.isFinite)) return null;
      if (rw <= 0 || rh <= 0 || x >= 1 || y >= 1 || x + rw <= 0 || y + rh <= 0) continue;
      const nx = Math.max(0, Math.min(1, x));
      const ny = Math.max(0, Math.min(1, y));
      const nw = Math.max(0, Math.min(1 - nx, rw));
      const nh = Math.max(0, Math.min(1 - ny, rh));
      if (nw > 0 && nh > 0) rects.push({ x: nx, y: ny, w: nw, h: nh });
    }
    return { w, h, sx, sy, rects };
  }
  async function scanPrivacy(tabId) {
    let timer = null;
    try {
      const res = await Promise.race([
        chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
          expression: PRIVACY_SCAN, returnByValue: true, awaitPromise: false,
        }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('PRIVACY_SCAN_TIMEOUT')), 1500);
        }),
      ]);
      if (!res || res.exceptionDetails) return null;
      return normalizeScan(res.result && res.result.value);
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  async function captureMasked(rec, shotOpts, epoch) {
    const { tabId } = rec;
    if (!canCapture(rec, epoch)) return null;
    if (!contentRedaction) {
      // Content redaction (masking + skip-frame) is explicitly off: capture raw.
      let res;
      try {
        res = await chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot', shotOpts);
      } catch { return null; }
      if (!res || !res.data || !canCapture(rec, epoch)) return null;
      return { data: res.data, masks: [] };
    }
    const before = await scanPrivacy(tabId);
    if (!before || !canCapture(rec, epoch)) return null;
    let res;
    try {
      res = await chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot', shotOpts);
    } catch { return null; }
    if (!res || !res.data || !canCapture(rec, epoch)) return null;
    const after = await scanPrivacy(tabId);
    if (!after) return null;
    if (before.w !== after.w || before.h !== after.h || before.sx !== after.sx || before.sy !== after.sy) return null;
    if (!canCapture(rec, epoch)) return null;
    return { data: res.data, masks: before.rects.concat(after.rects) };
  }

  async function shrink(b64, width, quality = 0.86, masks = []) {
    const blob = b64ToBlob(b64, 'image/jpeg');
    const bmp = await createImageBitmap(blob);
    const scale = Math.min(1, width / bmp.width);
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bmp, 0, 0, w, h);
    if (Array.isArray(masks) && masks.length) {
      ctx.fillStyle = '#000';
      for (const m of masks) {
        if (!m || !(m.w > 0) || !(m.h > 0)) continue;
        const x = Math.max(0, Math.floor(m.x * w));
        const y = Math.max(0, Math.floor(m.y * h));
        const rw = Math.min(w - x, Math.ceil(m.w * w) + 1);
        const rh = Math.min(h - y, Math.ceil(m.h * h) + 1);
        if (rw > 0 && rh > 0) ctx.fillRect(x, y, rw, rh);
      }
    }
    bmp.close?.();
    let out;
    try { out = await canvas.convertToBlob({ type: 'image/webp', quality }); } catch { out = null; }
    if (!out || out.type !== 'image/webp') {
      try { out = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.82 }); } catch { out = await canvas.convertToBlob(); }
    }
    const mime = out.type || 'image/jpeg';
    const buf = new Uint8Array(await out.arrayBuffer());
    let bin = '';
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return 'data:' + mime + ';base64,' + btoa(bin);
  }

  function canCapture(rec, epoch) {
    return epoch === privacyEpoch && recordingEnabled && !privacyBlocked && !rec.finished && !rec.cancelled && sessions.get(rec.tabId) === rec;
  }

  async function captureInto(rec, idx) {
    const epoch = privacyEpoch;
    if (!canCapture(rec, epoch)) return;
    let cap;
    try {
      cap = await captureMasked(rec, { format: 'jpeg', quality: 85 }, epoch);
    } catch { return; }
    if (!cap || !canCapture(rec, epoch)) return;
    try {
      const img = await shrink(cap.data, THUMB_WIDTH, 0.86, cap.masks);
      if (!canCapture(rec, epoch)) return;
      rec.cover = img;
      if (rec.steps[idx]) rec.steps[idx].img = img;
      queuePersist(rec);
    } catch { }
  }

  async function captureLatest(rec) {
    if (!rec || !canCapture(rec, privacyEpoch)) return;
    if (rec.capturing) {
      rec.timer = setTimeout(() => { void captureLatest(rec); }, 150);
      return;
    }
    rec.capturing = true;
    try {
      const idx = rec.steps.length - 1;
      await captureInto(rec, idx);
      if (!rec.finished && rec.steps.length - 1 > idx) {
        rec.timer = setTimeout(() => { void captureLatest(rec); }, 100);
      }
    } finally {
      rec.capturing = false;
    }
  }

  function note(tabId, method, params, child) {
    if (child) return;
    if (!recordingEnabled || privacyBlocked) return;
    const rec = sessions.get(tabId);
    if (!rec || rec.finished) return;
    rec.active = true;
    rec.lastActiveAt = Date.now();
    const p = params || {};
    if (method === 'Page.navigate') {
      const url = typeof p.url === 'string' ? p.url : '';
      if (url && url !== 'about:blank') {
        const label = metadataRedaction ? hostOf(url) : hostPathOf(url);
        if (label) addStep(rec, tMsg('task_step_open', '打开 $1', [label]), 900, metadataRedaction ? (siteOf(url) || undefined) : url);
      }
    } else if (method === 'Page.reload') {
      addStep(rec, tMsg('task_step_reload', '刷新页面'), 700);
    } else if (method === 'Input.insertText') {
      addStep(rec, tMsg('task_step_input', '输入文字'));
    } else if (method === 'Input.dispatchKeyEvent') {
      if (p.type === 'keyDown' || p.type === 'rawKeyDown') {
        if (metadataRedaction) {
          addStep(rec, tMsg('task_step_key', '按键操作'));
        } else {
          const key = String(p.key || '');
          if (key && !['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Escape', 'Dead'].includes(key)) {
            addStep(rec, key === 'Enter'
              ? tMsg('task_step_key_enter', '按回车')
              : tMsg('task_step_key_named', '按键 $1', [key]));
          }
        }
      }
    } else if (method === 'Input.dispatchMouseEvent') {
      if (p.type === 'mousePressed' && p.button === 'left') addStep(rec, tMsg('task_step_click', '点击页面'));
    } else if (method === 'Accessibility.getFullAXTree') {
      const last = rec.steps[rec.steps.length - 1];
      const now = Date.now();
      const readLabel = tMsg('task_step_read', '读取页面');
      if (!last || (last.label !== readLabel && now - rec.lastReadAt > 1200)) {
        rec.lastReadAt = now;
        addStep(rec, readLabel);
      } else rec.lastReadAt = now;
    }
  }

  function queuePersist(rec) {
    if (rec.saving) { rec.dirty = true; return; }
    rec.saving = true;
    // Drain coalesced writes in this queue slot. A delete waiting on chain
    // must also wait for the last dirty write, even after a fast detach.
    chain = chain.then(async () => {
      try {
        do {
          rec.dirty = false;
          await persist(rec);
        } while (rec.dirty && rec.storeEpoch === storeEpoch);
      } finally { rec.saving = false; }
    }).catch(() => {});
  }

  async function persist(rec) {
    if (rec.storeEpoch !== storeEpoch) return;
    const store = getStore();
    if (!store) return;
    if (!rec.steps.length) return;
    if (rec.finished && rec.steps.length <= 1) {
      try {
        await store.deleteTask(rec.id);
        notifyRecordsChanged();
      } catch { }
      return;
    }
    let url = rec.url, title = rec.title;
    const epoch = privacyEpoch;
    try {
      const tab = canCapture(rec, epoch) ? await chrome.tabs.get(rec.tabId) : null;
      if (tab && canCapture(rec, epoch)) {
        if (metadataRedaction) {
          const site = siteOf(tab.url);
          if (site) url = site;
        } else {
          if (tab.url) url = tab.url;
          if (tab.title) title = tab.title;
        }
      }
    } catch { }
    if (!url) url = rec.steps.find(s => s.url)?.url || '';
    if (metadataRedaction) {
      url = siteOf(url);
      title = url ? (hostOf(url) || tMsg('task_unknown_page', '（未知页面）')) : tMsg('task_unknown_page', '（未知页面）');
    } else if (!title) {
      title = url ? hostPathOf(url) : tMsg('task_unknown_page', '（未知页面）');
    }
    rec.title = title; rec.url = url;
    const now = Date.now();
    const task = {
      id: rec.id, tabId: rec.tabId, title, url, startedAt: rec.startedAt,
      hostSessionId: rec.hostSessionId || 'default', taskId: rec.taskId || 'default',
      endedAt: rec.finished ? now : 0,
      duration: Math.max(0, now - rec.startedAt),
      running: !rec.finished,
      active: Boolean(rec.active),
      lastActiveAt: rec.lastActiveAt || rec.startedAt,
      cover: rec.cover || rec.steps.slice().reverse().find(s => s.img)?.img || null,
      steps: rec.steps.map(s => ({ t: s.t, label: s.label, ...(s.url ? { url: s.url } : {}), ...(s.img ? { img: s.img } : {}) })),
    };
    try {
      await store.putTask(task);
      notifyRecordsChanged();
    } catch { }
  }

  // DSH detached (turn over): the task record ends here. The next attach
  // starts a fresh record even for the same tab/session; no final capture.
  async function pause(tabId) {
    const rec = sessions.get(tabId);
    if (!rec || rec.finished) return;
    rec.active = false;
    rec.finished = true;
    rec.lastActiveAt = Date.now();
    clearTimeout(rec.timer);
    sessions.delete(tabId);
    rec.dirty = true;
    if (rec.steps.length) queuePersist(rec);
  }

  // The tab closed (or was never alive): finish the record for good.
  async function finalize(tabId) {
    const rec = sessions.get(tabId);
    if (!rec || rec.finished) return;
    clearTimeout(rec.timer);
    rec.finished = true;
    rec.active = false;
    rec.lastActiveAt = rec.lastActiveAt || Date.now();
    sessions.delete(tabId);
    rec.dirty = true;
    queuePersist(rec);
    try { await chain; } catch { }
  }

  function hasLiveRecord(tabId, recordId) {
    const rec = sessions.get(tabId);
    return Boolean(rec && !rec.finished && !rec.cancelled && rec.id === recordId);
  }

  // Stop a tab's recording immediately without a final screenshot or waiting
  // for persistence. Used by the single-page user stop path.
  function cancel(tabId, recordId) {
    const rec = sessions.get(tabId);
    if (!rec || rec.id !== recordId) return false;
    clearTimeout(rec.timer);
    rec.cancelled = true;
    rec.active = false;
    rec.finished = true;
    rec.lastActiveAt = Date.now();
    sessions.delete(tabId);
    if (rec.steps.length) queuePersist(rec);
    return true;
  }

  chrome.tabs.onRemoved?.addListener?.(tabId => { void finalize(tabId); });

  const IDLE_MS = 5 * 60 * 1000;
  const IDLE_ALARM = 'wcu-idle-sweep';

  // Finalize a stored record without a live session (after a service-worker
  // restart): same shape as persist() writes for a finished record.
  async function closeStored(id) {
    try {
      const store = getStore();
      if (!store) return;
      const task = await store.getTask(id);
      if (!task) {
        await store.deleteTask(id);
        return;
      }
      task.running = false;
      task.active = false;
      task.endedAt = task.endedAt || Date.now();
      task.duration = Math.max(0, task.endedAt - (task.startedAt || task.endedAt));
      await store.putTask(task);
      notifyRecordsChanged();
    } catch { }
  }

  // Close idle records: a tab that has been idle (no DSH operation) for
  // IDLE_MS leaves the live card and becomes a finished history record, even
  // if the tab is still open. Runs from a 1-minute alarm so it survives a
  // parked service worker.
  async function sweepIdle() {
    try {
      const store = getStore();
      if (!store) return;
      const index = await store.listIndex();
      const now = Date.now();
      for (const item of index) {
        if (!item || !item.running) continue;
        const rec = typeof item.tabId === 'number' ? sessions.get(item.tabId) : undefined;
        const live = Boolean(rec && rec.id === item.id && !rec.finished);
        if (!live) {
          // Orphan running record (no live recorder session): close it.
          await closeStored(item.id);
          continue;
        }
        if (item.active) continue;
        const last = item.lastActiveAt || item.startedAt || 0;
        if (now - last < IDLE_MS) continue;
        {
          rec.finished = true;
          rec.active = false;
          rec.lastActiveAt = rec.lastActiveAt || last;
          sessions.delete(item.tabId);
          rec.dirty = true;
          queuePersist(rec);
          try { await chain; } catch { }
        }
      }
      await store.sweep();
    } catch { }
  }

  chrome.alarms?.onAlarm?.addListener?.(alarm => { if (alarm && alarm.name === IDLE_ALARM) void sweepIdle(); });
  try {
    if (chrome.alarms?.get && chrome.alarms?.create) {
      chrome.alarms.get(IDLE_ALARM).then(exists => {
        if (!exists) chrome.alarms.create(IDLE_ALARM, { periodInMinutes: 1 });
      }).catch(() => { });
    }
  } catch { }

  // After a service-worker restart ownership cannot be confirmed: close every
  // previously running record instead of resuming it by tabId.
  async function recover() {
    try {
      const store = getStore();
      if (!store) return;
      await store.ready();
      const index = await store.listIndex();
      for (const item of index) {
        if (!item || !item.running) continue;
        await closeStored(item.id);
      }
      await store.sweep();
    } catch { }
    try { await sweepIdle(); } catch { }
  }

  // Live feed for the dashboard: while an operation is attached, push a
  // screenshot about every 0.8 s over the dashboard's runtime port (not saved).
  const livePorts = new Map();
  let liveTimer = null;
  let liveBusy = false;
  async function pushLiveFrames() {
    if (liveBusy) return;
    if (!recordingEnabled || privacyBlocked || !livePorts.size) return;
    const visiblePorts = [...livePorts.entries()].filter(([, state]) => state.visible).map(([port]) => port);
    if (!visiblePorts.length) return;
    liveBusy = true;
    try {
      const active = [...sessions.values()].filter(r => !r.finished && !r.cancelled && r.active && !r.capturing);
      const epoch = privacyEpoch;
      for (const rec of active) {
        if (!canCapture(rec, epoch)) continue;
        let cap;
        try { cap = await captureMasked(rec, { format: 'jpeg', quality: 70 }, epoch); } catch { continue; }
        if (!cap || !canCapture(rec, epoch)) continue;
        let img;
        try { img = await shrink(cap.data, THUMB_WIDTH, 0.80, cap.masks); } catch { continue; }
        if (!canCapture(rec, epoch)) continue;
        for (const port of visiblePorts) {
          try { port.postMessage({ type: 'live-frame', taskId: rec.id, tabId: rec.tabId, img, at: Date.now() }); } catch { }
        }
      }
    } finally {
      liveBusy = false;
    }
  }
  function stopLiveTimerIfIdle() {
    if (!livePorts.size && liveTimer) { clearInterval(liveTimer); liveTimer = null; }
  }
  function addLivePort(port) {
    const state = { visible: false };
    livePorts.set(port, state);
    try {
      port.onDisconnect.addListener(() => { livePorts.delete(port); stopLiveTimerIfIdle(); });
      port.onMessage.addListener(message => {
        if (message && message.type === 'live-watch') state.visible = message.visible === true;
      });
    } catch { }
    if (!liveTimer) liveTimer = setInterval(() => { void pushLiveFrames(); }, 800);
    void pushLiveFrames();
  }
  async function finalizeAll() {
    for (const tabId of [...sessions.keys()]) {
      try { await finalize(tabId); } catch { }
    }
    try {
      const store = getStore();
      if (!store) return;
      const index = await store.listIndex();
      for (const item of index) {
        if (item && item.running) await closeStored(item.id);
      }
    } catch { }
  }

  async function deleteRecord(id) {
    if (typeof id !== 'string' || !id) return { ok: false, error: 'INVALID_ID' };
    let removedLive = false;
    for (const [tabId, rec] of [...sessions.entries()]) {
      if (rec.id !== id) continue;
      clearTimeout(rec.timer);
      rec.cancelled = true;
      rec.active = false;
      rec.finished = true;
      rec.lastActiveAt = Date.now();
      sessions.delete(tabId);
      rec.dirty = false;
      removedLive = true;
    }
    try { await chain; } catch { }
    try {
      const store = getStore();
      if (!store) return { ok: false, error: 'STORE_UNAVAILABLE' };
      await store.deleteTask(id);
      notifyRecordsChanged();
      return { ok: true, removedLive };
    } catch (error) {
      return { ok: false, error: error?.code || error?.message || 'DELETE_FAILED' };
    }
  }

  async function clearAllRecords() {
    storeEpoch++;
    let removedLive = 0;
    for (const [tabId, rec] of [...sessions.entries()]) {
      clearTimeout(rec.timer);
      rec.cancelled = true;
      rec.active = false;
      rec.finished = true;
      rec.lastActiveAt = Date.now();
      sessions.delete(tabId);
      removedLive++;
    }
    try { await chain; } catch { }
    try {
      const store = getStore();
      if (!store) return { ok: false, error: 'STORE_UNAVAILABLE' };
      await store.clearAll();
      notifyRecordsChanged();
      return { ok: true, removedLive };
    } catch (error) {
      return { ok: false, error: error?.code || error?.message || 'CLEAR_FAILED' };
    }
  }

  void loadRecordingSetting();
  return Object.freeze({
    start, note, pause, finalize, cancel, hasLiveRecord, setPrivacyCurtain, recover, sweepIdle, addLivePort, finalizeAll,
    deleteRecord, clearAllRecords,
  });
})();
