// Local mod: record what DSH does in a tab. One record per tab, kept "live"
// while that tab exists (active while DSH is attached, idle when DSH let go);
// it is finalized when the tab closes. A few meaningful steps with timestamps
// plus a small screenshot after each step go to chrome.storage.local;
// dashboard.html shows a live card for the record and replays it as a slideshow.
globalThis.dshTaskRecorder = (() => {
  const INDEX_KEY = 'wcuTaskIndex';
  const TASK_PREFIX = 'wcuTask:';
  const RECORDING_KEY = 'wcuRecordingEnabled';
  let recordingEnabled = false;
  let settingsLoaded = false;
  let settingsPromise = null;
  function loadRecordingSetting() {
    if (!settingsPromise) {
      settingsPromise = (async () => {
        try {
          const got = await chrome.storage.local.get(RECORDING_KEY);
          recordingEnabled = got[RECORDING_KEY] === true;
        } catch { recordingEnabled = false; }
        settingsLoaded = true;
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
    settingsLoaded = true;
    if (was && !recordingEnabled) stopActiveRecording();
  }
  try {
    chrome.storage.onChanged?.addListener?.((changes, area) => {
      if (area !== 'local' || !changes || !Object.prototype.hasOwnProperty.call(changes, RECORDING_KEY)) return;
      setRecordingEnabled(changes[RECORDING_KEY].newValue === true);
    });
  } catch { }
  // Keep a longer history (dashboard home still shows only the latest 9).
  // The index stays small: covers are loaded from each task record on demand.
  const MAX_TASKS = 200;
  const MAX_STEPS = 30;
  // 1280 px wide so the text in the detail/replay viewer stays sharp (640 was blurry).
  const THUMB_WIDTH = 1280;
  const sessions = new Map();
  let chain = Promise.resolve();

  const hostOf = url => {
    try {
      const u = new URL(url);
      return u.host + (u.pathname && u.pathname !== '/' ? u.pathname : '');
    } catch { return String(url || ''); }
  };

  function addStep(rec, label, delay = 350, url = undefined) {
    if (!recordingEnabled || rec.cancelled) return;
    if (rec.steps.length >= MAX_STEPS) return;
    const prev = rec.steps.length ? rec.steps[rec.steps.length - 1].t : -1;
    const t = Math.max(Date.now() - rec.startedAt, prev + 1);
    rec.steps.push({ t, label, ...(url ? { url } : {}), img: null });
    clearTimeout(rec.timer);
    rec.timer = setTimeout(() => { void captureLatest(rec); }, delay);
    queuePersist(rec);
  }

  // Called when DSH attaches to a tab: start a new record, or resume the one
  // that belongs to this still-open tab (it was idle since the last attach).
  async function start(tabId) {
    try { await loadRecordingSetting(); } catch { }
    if (!recordingEnabled) return;
    const existing = sessions.get(tabId);
    if (existing && !existing.finished) {
      existing.active = true;
      existing.lastActiveAt = Date.now();
      clearTimeout(existing.timer);
      existing.timer = setTimeout(() => { void captureLatest(existing); }, 250);
      queuePersist(existing);
      return;
    }
    const rec = {
      id: 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      tabId, startedAt: Date.now(), active: true, lastActiveAt: Date.now(),
      steps: [], finished: false, cancelled: false, capturing: false, timer: null,
      saveTimer: null, lastReadAt: 0, cover: null, title: '', url: '',
    };
    sessions.set(tabId, rec);
    addStep(rec, '开始操作', 500);
  }

  function b64ToBlob(b64, type) {
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type });
  }

  async function shrink(b64, width, quality = 0.86) {
    const blob = b64ToBlob(b64, 'image/jpeg');
    const bmp = await createImageBitmap(blob);
    const scale = Math.min(1, width / bmp.width);
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const canvas = new OffscreenCanvas(w, h);
    canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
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

  async function captureInto(rec, idx) {
    if (!rec || rec.finished || rec.cancelled || !recordingEnabled) return;
    let res;
    try {
      res = await chrome.debugger.sendCommand({ tabId: rec.tabId }, 'Page.captureScreenshot', { format: 'jpeg', quality: 85 });
    } catch { return; }
    if (!res || !res.data || rec.finished || rec.cancelled || !recordingEnabled) return;
    try {
      const img = await shrink(res.data, THUMB_WIDTH);
      if (rec.finished || rec.cancelled || !recordingEnabled) return;
      rec.cover = img;
      if (rec.steps[idx]) rec.steps[idx].img = img;
      queuePersist(rec);
    } catch { }
  }

  async function captureLatest(rec) {
    if (!rec || rec.finished || rec.cancelled || !recordingEnabled) return;
    if (rec.capturing) {
      rec.timer = setTimeout(() => { void captureLatest(rec); }, 150);
      return;
    }
    rec.capturing = true;
    const idx = rec.steps.length - 1;
    await captureInto(rec, idx);
    rec.capturing = false;
    if (!rec.finished && rec.steps.length - 1 > idx) {
      rec.timer = setTimeout(() => { void captureLatest(rec); }, 100);
    }
  }

  function note(tabId, method, params, child) {
    if (child) return;
    if (!recordingEnabled) return;
    const rec = sessions.get(tabId);
    if (!rec || rec.finished) return;
    rec.active = true;
    rec.lastActiveAt = Date.now();
    const p = params || {};
    if (method === 'Page.navigate') {
      const url = typeof p.url === 'string' ? p.url : '';
      if (url && url !== 'about:blank') addStep(rec, '打开 ' + hostOf(url), 900, url);
    } else if (method === 'Page.reload') {
      addStep(rec, '刷新页面', 700);
    } else if (method === 'Input.insertText') {
      addStep(rec, '输入文字');
    } else if (method === 'Input.dispatchKeyEvent') {
      if (p.type === 'keyDown' || p.type === 'rawKeyDown') {
        const key = String(p.key || '');
        if (key && !['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Escape', 'Dead'].includes(key)) {
          addStep(rec, key === 'Enter' ? '按回车' : '按键 ' + key);
        }
      }
    } else if (method === 'Input.dispatchMouseEvent') {
      if (p.type === 'mousePressed' && p.button === 'left') addStep(rec, '点击页面');
    } else if (method === 'Accessibility.getFullAXTree') {
      const last = rec.steps[rec.steps.length - 1];
      const now = Date.now();
      if (!last || (last.label !== '读取页面' && now - rec.lastReadAt > 1200)) {
        rec.lastReadAt = now;
        addStep(rec, '读取页面');
      } else rec.lastReadAt = now;
    }
  }

  function queuePersist(rec) {
    if (rec.saving) { rec.dirty = true; return; }
    rec.saving = true;
    chain = chain.then(() => persist(rec)).catch(() => { }).then(() => {
      rec.saving = false;
      if (rec.dirty) { rec.dirty = false; queuePersist(rec); }
    });
  }

  async function persist(rec) {
    if (!rec.steps.length) return;
    if (rec.finished && rec.steps.length <= 1) {
      try {
        await chrome.storage.local.remove(TASK_PREFIX + rec.id);
        const got = await chrome.storage.local.get(INDEX_KEY);
        const index = (Array.isArray(got[INDEX_KEY]) ? got[INDEX_KEY] : []).filter(i => i && i.id !== rec.id);
        await chrome.storage.local.set({ [INDEX_KEY]: index });
      } catch { }
      return;
    }
    let title = rec.title, url = rec.url;
    try {
      const tab = await chrome.tabs.get(rec.tabId);
      title = tab.title || title;
      url = tab.url || url;
    } catch { }
    rec.title = title; rec.url = url;
    if (!url) url = rec.steps.find(s => s.url)?.url || '';
    if (!title) title = url ? hostOf(url) : '（未知页面）';
    const now = Date.now();
    const task = {
      id: rec.id, tabId: rec.tabId, title, url, startedAt: rec.startedAt,
      endedAt: rec.finished ? now : 0,
      duration: Math.max(0, now - rec.startedAt),
      running: !rec.finished,
      active: Boolean(rec.active),
      lastActiveAt: rec.lastActiveAt || rec.startedAt,
      cover: rec.cover || rec.steps.slice().reverse().find(s => s.img)?.img || null,
      steps: rec.steps.map(s => ({ t: s.t, label: s.label, ...(s.url ? { url: s.url } : {}), ...(s.img ? { img: s.img } : {}) })),
    };
    await chrome.storage.local.set({ [TASK_PREFIX + task.id]: task });
    const got = await chrome.storage.local.get(INDEX_KEY);
    const oldIndex = Array.isArray(got[INDEX_KEY]) ? got[INDEX_KEY] : [];
    // Migrate older index entries that still carry a full data-URL cover:
    // keep only a hasCover flag so the index stays small.
    const normalizedOld = oldIndex.map(item => {
      if (!item || typeof item !== 'object' || !('cover' in item)) return item;
      const { cover, ...rest } = item;
      return { ...rest, hasCover: Boolean(rest.hasCover || cover) };
    });
    let index = normalizedOld.filter(item => item && item.id !== task.id);
    index.unshift({
      id: task.id, tabId: task.tabId, title: task.title, url: task.url, startedAt: task.startedAt, endedAt: task.endedAt,
      duration: task.duration, running: task.running, active: task.active, lastActiveAt: task.lastActiveAt,
      count: task.steps.length, hasCover: Boolean(task.cover),
    });
    index = index.filter(item => !(item.count <= 1 && !item.hasCover && !item.cover));
    index.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    index = index.slice(0, MAX_TASKS);
    await chrome.storage.local.set({ [INDEX_KEY]: index });
    // Remove records that fell out of the index (cap or single-step drop)
    // without reading all of chrome.storage on every step.
    const keep = new Set(index.map(i => TASK_PREFIX + i.id));
    const stale = new Set(normalizedOld
      .filter(item => item && item.id && !keep.has(TASK_PREFIX + item.id))
      .map(item => TASK_PREFIX + item.id));
    if (!keep.has(TASK_PREFIX + task.id)) stale.add(TASK_PREFIX + task.id);
    if (stale.size) await chrome.storage.local.remove([...stale]);
  }

  // DSH detached (turn over / idle): the record stays live but idle while the
  // tab is still open, so the dashboard keeps showing it like neo's task card.
  async function pause(tabId) {
    const rec = sessions.get(tabId);
    if (!rec || rec.finished) return;
    rec.active = false;
    rec.lastActiveAt = Date.now();
    clearTimeout(rec.timer);
    if (rec.capturing) await new Promise(resolve => setTimeout(resolve, 250));
    try {
      if (recordingEnabled && !rec.cancelled && rec.steps.length && !rec.steps[rec.steps.length - 1].img) await captureInto(rec, rec.steps.length - 1);
    } catch { }
    rec.dirty = true;
    queuePersist(rec);
    try { await chain; } catch { }
  }

  // The tab closed (or was never alive): finish the record for good.
  async function finalize(tabId) {
    const rec = sessions.get(tabId);
    if (!rec || rec.finished) return;
    clearTimeout(rec.timer);
    if (rec.capturing) await new Promise(resolve => setTimeout(resolve, 250));
    rec.finished = true;
    rec.active = false;
    rec.lastActiveAt = rec.lastActiveAt || Date.now();
    sessions.delete(tabId);
    rec.dirty = true;
    queuePersist(rec);
    try { await chain; } catch { }
  }

  // Stop a tab's recording immediately without a final screenshot or waiting
  // for persistence. Used by the single-page user stop path.
  function cancel(tabId) {
    const rec = sessions.get(tabId);
    if (!rec) return false;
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
      const key = TASK_PREFIX + id;
      const got = await chrome.storage.local.get([key, INDEX_KEY]);
      const task = got[key];
      if (task) {
        task.running = false;
        task.active = false;
        task.endedAt = task.endedAt || Date.now();
        task.duration = Math.max(0, task.endedAt - (task.startedAt || task.endedAt));
        await chrome.storage.local.set({ [key]: task });
      }
      let index = Array.isArray(got[INDEX_KEY]) ? got[INDEX_KEY] : [];
      index = index.map(item => item && item.id === id
        ? { ...item, running: false, active: false, endedAt: task?.endedAt || Date.now(), duration: task?.duration ?? item.duration }
        : item);
      await chrome.storage.local.set({ [INDEX_KEY]: index });
    } catch { }
  }

  // Close idle records: a tab that has been idle (no DSH operation) for
  // IDLE_MS leaves the live card and becomes a finished history record, even
  // if the tab is still open. Runs from a 1-minute alarm so it survives a
  // parked service worker.
  async function sweepIdle() {
    try {
      const got = await chrome.storage.local.get(INDEX_KEY);
      const index = Array.isArray(got[INDEX_KEY]) ? got[INDEX_KEY] : [];
      const now = Date.now();
      for (const item of index) {
        if (!item || !item.running || item.active) continue;
        const last = item.lastActiveAt || item.startedAt || 0;
        if (now - last < IDLE_MS) continue;
        const rec = typeof item.tabId === 'number' ? sessions.get(item.tabId) : undefined;
        if (rec && rec.id === item.id && !rec.finished) {
          rec.finished = true;
          rec.active = false;
          rec.lastActiveAt = rec.lastActiveAt || last;
          sessions.delete(item.tabId);
          rec.dirty = true;
          queuePersist(rec);
          try { await chain; } catch { }
        } else {
          await closeStored(item.id);
        }
      }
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

  // A record left running by a previous service-worker life: if its tab is
  // still open it stays on the dashboard as idle; otherwise it is closed.
  async function recover() {
    try {
      const got = await chrome.storage.local.get(INDEX_KEY);
      const index = Array.isArray(got[INDEX_KEY]) ? got[INDEX_KEY] : [];
      let changed = false;
      for (const item of index) {
        if (!item || !item.running) continue;
        const key = TASK_PREFIX + item.id;
        const one = (await chrome.storage.local.get(key))[key];
        const tabId = item.tabId ?? one?.tabId;
        let alive = false;
        if (typeof tabId === 'number') {
          try { const tab = await chrome.tabs.get(tabId); alive = Boolean(tab && tab.id === tabId); } catch { }
        }
        if (alive && one) {
          one.active = false; one.running = true;
          one.lastActiveAt = one.lastActiveAt || one.startedAt || Date.now();
          await chrome.storage.local.set({ [key]: one });
          item.active = false; item.running = true; item.lastActiveAt = one.lastActiveAt;
        } else {
          item.running = false; item.active = false; item.endedAt = item.endedAt || Date.now();
          if (one) {
            one.running = false; one.active = false;
            one.endedAt = one.endedAt || Date.now();
            one.duration = Math.max(0, one.endedAt - (one.startedAt || one.endedAt));
            await chrome.storage.local.set({ [key]: one });
          }
        }
        changed = true;
      }
      if (changed) await chrome.storage.local.set({ [INDEX_KEY]: index });
    } catch { }
    try { await sweepIdle(); } catch { }
  }

  // Live feed for the dashboard: while an operation is attached, push a
  // screenshot about every 0.8 s over the dashboard's runtime port (not saved).
  const livePorts = new Map();
  let liveTimer = null;
  async function pushLiveFrames() {
    if (!recordingEnabled || !livePorts.size) return;
    const visiblePorts = [...livePorts.entries()].filter(([, state]) => state.visible).map(([port]) => port);
    if (!visiblePorts.length) return;
    const active = [...sessions.values()].filter(r => !r.finished && !r.cancelled && r.active);
    for (const rec of active) {
      let res;
      try { res = await chrome.debugger.sendCommand({ tabId: rec.tabId }, 'Page.captureScreenshot', { format: 'jpeg', quality: 70 }); } catch { continue; }
      if (!res || !res.data || !recordingEnabled || rec.finished || rec.cancelled) continue;
      let img;
      try { img = await shrink(res.data, THUMB_WIDTH, 0.80); } catch { continue; }
      if (!recordingEnabled || rec.finished || rec.cancelled) continue;
      for (const port of visiblePorts) {
        try { port.postMessage({ type: 'live-frame', taskId: rec.id, tabId: rec.tabId, img, at: Date.now() }); } catch { }
      }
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
      const got = await chrome.storage.local.get(INDEX_KEY);
      const index = Array.isArray(got[INDEX_KEY]) ? got[INDEX_KEY] : [];
      for (const item of index) {
        if (item && item.running) await closeStored(item.id);
      }
    } catch { }
  }

  void loadRecordingSetting();
  return Object.freeze({ start, note, pause, finalize, cancel, recover, sweepIdle, addLivePort, finalizeAll });
})();
