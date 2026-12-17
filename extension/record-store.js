// Local mod: IndexedDB-backed storage for the activity dashboard.
// chrome.storage.local only keeps settings; task metadata and screenshots live
// here so the 10MB key-value quota does not apply. A small in-memory backend is
// used only when IndexedDB is unavailable (Node unit tests), never in a browser.
globalThis.dshRecordStore = (() => {
  const DB_NAME = 'dsh-op-records';
  const DB_VERSION = 1;
  const STORE_TASKS = 'tasks';
  const STORE_INDEX = 'index';
  const STORE_META = 'meta';
  const LEGACY_INDEX_KEY = 'wcuTaskIndex';
  const LEGACY_TASK_PREFIX = 'wcuTask:';
  const LEGACY_MIGRATED = 'legacyMigrated';
  const limits = {
    maxRecords: 1024,
    maxBytes: 512 * 1024 * 1024,
    maxAgeMs: 30 * 24 * 60 * 60 * 1000,
  };

  const clone = value => value === undefined ? undefined : structuredClone(value);
  const encoder = typeof TextEncoder === 'function' ? new TextEncoder() : null;
  function byteLength(str) {
    if (encoder) return encoder.encode(str).length;
    return str.length;
  }
  function estimateBytes(task) {
    try { return byteLength(JSON.stringify(task || {})); } catch { return 0; }
  }
  function hasTaskImage(task) {
    if (!task) return false;
    if (task.cover) return true;
    return Array.isArray(task.steps) && task.steps.some(step => step && step.img);
  }
  function indexItemFromTask(task, bytes) {
    const steps = Array.isArray(task.steps) ? task.steps : [];
    const size = Number.isFinite(bytes) ? bytes : estimateBytes(task);
    return {
      id: task.id,
      tabId: task.tabId,
      title: task.title || '',
      url: task.url || '',
      startedAt: task.startedAt || 0,
      endedAt: task.endedAt || 0,
      duration: task.duration || 0,
      running: Boolean(task.running),
      active: Boolean(task.active),
      lastActiveAt: task.lastActiveAt || task.startedAt || 0,
      count: steps.length,
      hasCover: hasTaskImage(task),
      bytes: size,
    };
  }

  function createMemoryBackend() {
    const tasks = new Map();
    const index = new Map();
    const meta = new Map();
    return {
      async getAllIndex() { return [...index.values()].map(clone); },
      async getTask(id) { return tasks.has(id) ? clone(tasks.get(id)) : null; },
      async commit({ putTask = null, putIndex = null, deleteIds = [] } = {}) {
        for (const id of deleteIds) { tasks.delete(id); index.delete(id); }
        if (putTask) tasks.set(putTask.id, clone(putTask));
        if (putIndex) index.set(putIndex.id, clone(putIndex));
      },
      async deleteRecord(id) { tasks.delete(id); index.delete(id); },
      async clearAll() { tasks.clear(); index.clear(); },
      async getMeta(key) { return meta.has(key) ? clone(meta.get(key)) : null; },
      async setMeta(key, value) { meta.set(key, clone(value)); },
    };
  }

  function createIdbBackend() {
    let dbPromise = null;
    function openDb() {
      if (!dbPromise) {
        dbPromise = new Promise((resolve, reject) => {
          let request;
          try { request = indexedDB.open(DB_NAME, DB_VERSION); }
          catch (error) { reject(error); return; }
          request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(STORE_TASKS)) db.createObjectStore(STORE_TASKS, { keyPath: 'id' });
            if (!db.objectStoreNames.contains(STORE_INDEX)) db.createObjectStore(STORE_INDEX, { keyPath: 'id' });
            if (!db.objectStoreNames.contains(STORE_META)) db.createObjectStore(STORE_META, { keyPath: 'key' });
          };
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error || new Error('IDB_OPEN_FAILED'));
        });
      }
      return dbPromise;
    }
    function txDone(tx) {
      return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('IDB_TX_FAILED'));
        tx.onabort = () => reject(tx.error || new Error('IDB_TX_ABORTED'));
      });
    }
    return {
      async getAllIndex() {
        const db = await openDb();
        const tx = db.transaction(STORE_INDEX, 'readonly');
        const req = tx.objectStore(STORE_INDEX).getAll();
        await txDone(tx);
        return (req.result || []).map(clone);
      },
      async getTask(id) {
        const db = await openDb();
        const tx = db.transaction(STORE_TASKS, 'readonly');
        const req = tx.objectStore(STORE_TASKS).get(id);
        await txDone(tx);
        return req.result ? clone(req.result) : null;
      },
      async commit({ putTask = null, putIndex = null, deleteIds = [] } = {}) {
        const db = await openDb();
        const tx = db.transaction([STORE_TASKS, STORE_INDEX], 'readwrite');
        const taskStore = tx.objectStore(STORE_TASKS);
        const indexStore = tx.objectStore(STORE_INDEX);
        for (const id of deleteIds) { taskStore.delete(id); indexStore.delete(id); }
        if (putTask) taskStore.put(putTask);
        if (putIndex) indexStore.put(putIndex);
        await txDone(tx);
      },
      async deleteRecord(id) {
        const db = await openDb();
        const tx = db.transaction([STORE_TASKS, STORE_INDEX], 'readwrite');
        tx.objectStore(STORE_TASKS).delete(id);
        tx.objectStore(STORE_INDEX).delete(id);
        await txDone(tx);
      },
      async clearAll() {
        const db = await openDb();
        const tx = db.transaction([STORE_TASKS, STORE_INDEX], 'readwrite');
        tx.objectStore(STORE_TASKS).clear();
        tx.objectStore(STORE_INDEX).clear();
        await txDone(tx);
      },
      async getMeta(key) {
        const db = await openDb();
        const tx = db.transaction(STORE_META, 'readonly');
        const req = tx.objectStore(STORE_META).get(key);
        await txDone(tx);
        return req.result ? clone(req.result) : null;
      },
      async setMeta(key, value) {
        const db = await openDb();
        const tx = db.transaction(STORE_META, 'readwrite');
        tx.objectStore(STORE_META).put({ key, value });
        await txDone(tx);
      },
    };
  }

  let backend = null;
  let readyPromise = null;
  async function ensureBackend() {
    if (!backend) {
      backend = (typeof indexedDB !== 'undefined' && indexedDB && typeof indexedDB.open === 'function')
        ? createIdbBackend() : createMemoryBackend();
    }
  }

  function stripImages(task) {
    const copy = { ...task };
    if (Array.isArray(copy.steps)) {
      copy.steps = copy.steps.map(step => {
        if (!step || !step.img) return step;
        const { img, ...rest } = step;
        return rest;
      });
    }
    copy.cover = null;
    return copy;
  }

  // Internal save used by both persist() and legacy migration. The caller must
  // already have awaited ready().
  async function putTaskInternal(taskInput, indexInput) {
    let task = clone(taskInput);
    const now = Date.now();
    const cutoff = now - limits.maxAgeMs;
    if (Number.isFinite(Number(task.startedAt)) && Number(task.startedAt) < cutoff) {
      return { skipped: true, evicted: 0 };
    }
    let bytes = estimateBytes(task);
    if (bytes > limits.maxBytes) {
      // A single oversized record keeps its metadata, but drops screenshots so
      // it can never consume the entire budget by itself.
      task = stripImages(task);
      bytes = estimateBytes(task);
    }
    const item = indexItemFromTask(task, bytes);
    const all = await backend.getAllIndex();
    const deleteIds = [];
    const keep = [];
    let total = 0;
    for (const old of all) {
      if (!old || !old.id || old.id === task.id) continue;
      if (!Number.isFinite(Number(old.startedAt)) || Number(old.startedAt) < cutoff) {
        deleteIds.push(old.id);
        continue;
      }
      const oldBytes = Math.max(0, Number(old.bytes) || 0);
      keep.push({ id: old.id, startedAt: Number(old.startedAt) || 0, bytes: oldBytes });
      total += oldBytes;
    }
    keep.sort((a, b) => b.startedAt - a.startedAt);
    while (keep.length >= limits.maxRecords ||
           (keep.length > 0 && total + bytes > limits.maxBytes)) {
      const oldest = keep.pop();
      deleteIds.push(oldest.id);
      total -= oldest.bytes;
      if (keep.length === 0) break;
    }
    await backend.commit({ putTask: task, putIndex: item, deleteIds });
    return { indexItem: item, bytes, evicted: deleteIds.length };
  }

  async function migrateLegacyIfNeeded() {
    try {
      const done = await backend.getMeta(LEGACY_MIGRATED);
      if (done && done.value === true) return;
      const local = globalThis.chrome?.storage?.local;
      if (!local || typeof local.get !== 'function') {
        await backend.setMeta(LEGACY_MIGRATED, { value: true });
        return;
      }
      let all = null;
      try { all = await local.get(null); } catch { all = null; }
      if (all && typeof all === 'object') {
        const oldIndex = Array.isArray(all[LEGACY_INDEX_KEY]) ? all[LEGACY_INDEX_KEY] : [];
        const taskKeys = Object.keys(all).filter(key => key.startsWith(LEGACY_TASK_PREFIX));
        if (oldIndex.length || taskKeys.length) {
          const ids = new Set([
            ...oldIndex.map(item => item && item.id).filter(Boolean),
            ...taskKeys.map(key => key.slice(LEGACY_TASK_PREFIX.length)),
          ]);
          for (const id of ids) {
            const task = all[LEGACY_TASK_PREFIX + id];
            if (!task || typeof task !== 'object') continue;
            const item = oldIndex.find(entry => entry && entry.id === id);
            await putTaskInternal(task, item);
          }
          const removeKeys = [LEGACY_INDEX_KEY, ...taskKeys];
          if (typeof local.remove === 'function') await local.remove(removeKeys).catch(() => { });
        }
      }
      await backend.setMeta(LEGACY_MIGRATED, { value: true });
    } catch {
      // Leave the migration flag unset so a later attempt can finish it.
    }
  }

  async function initialise() {
    await ensureBackend();
    await migrateLegacyIfNeeded();
  }
  function ready() {
    if (!readyPromise) readyPromise = initialise();
    return readyPromise;
  }

  async function listIndex() {
    await ready();
    const all = await backend.getAllIndex();
    return all.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  }
  async function getTask(id) {
    await ready();
    if (typeof id !== 'string' || !id) return null;
    return backend.getTask(id);
  }
  async function putTask(task, indexItem) {
    await ready();
    if (!task || typeof task !== 'object' || typeof task.id !== 'string' || !task.id) {
      throw new Error('INVALID_TASK');
    }
    try {
      return await putTaskInternal(task, indexItem);
    } catch (error) {
      // Quota pressure must never break browser control: drop the oldest half
      // and retry once.
      try {
        const all = (await backend.getAllIndex()).sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
        const drop = all.slice(0, Math.max(1, Math.ceil(all.length / 2))).map(item => item.id).filter(id => id !== task.id);
        if (drop.length) await backend.commit({ deleteIds: drop });
        return await putTaskInternal(task, indexItem);
      } catch {
        throw error;
      }
    }
  }
  async function deleteTask(id) {
    await ready();
    if (typeof id !== 'string' || !id) return;
    await backend.deleteRecord(id);
  }
  async function clearAll() {
    await ready();
    await backend.clearAll();
    // Remove any legacy leftovers too, but keep settings such as the recording switch.
    try {
      const local = globalThis.chrome?.storage?.local;
      if (local && typeof local.get === 'function') {
        const all = await local.get(null);
        const keys = Object.keys(all || {}).filter(key => key === LEGACY_INDEX_KEY || key.startsWith(LEGACY_TASK_PREFIX));
        if (keys.length && typeof local.remove === 'function') await local.remove(keys).catch(() => { });
      }
    } catch { }
    await backend.setMeta(LEGACY_MIGRATED, { value: true });
  }
  async function sweep() {
    await ready();
    const all = await backend.getAllIndex();
    const cutoff = Date.now() - limits.maxAgeMs;
    const deleteIds = all
      .filter(item => item && item.id && (!Number.isFinite(Number(item.startedAt)) || Number(item.startedAt) < cutoff))
      .map(item => item.id);
    if (deleteIds.length) await backend.commit({ deleteIds });
    return { removed: deleteIds.length };
  }

  return Object.freeze({
    limits,
    ready,
    listIndex,
    getTask,
    putTask,
    deleteTask,
    clearAll,
    sweep,
    indexItemFromTask,
    estimateBytes,
  });
})();
