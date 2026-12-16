// MV3 Service Worker session persistence for short-lived tab leases,
// task tab-group mappings, and recording metadata.
// Strictly excludes user input, selections, confirmation tickets, and raw page content.
globalThis.dshSessionStore = (() => {
  const STORAGE_KEY = 'dsh.sess.store.v2';
  const SCHEMA_VERSION = 2;
  const DEFAULT_TTL_MS = 30 * 60 * 1000;
  const DEFAULT_MAX_REVOKE_EPOCHS = 256;
  const DEFAULT_MAX_LEASES = 512;
  const DEFAULT_MAX_TAB_GROUPS = 512;
  const DEFAULT_MAX_RECORDINGS = 64;
  const VALID_ACCESS = new Set(['read_only', 'read_write']);
  const VALID_SOURCES = new Set(['popup', 'panel', 'task_borrow', 'trusted_site', 'owned']);

  const LEASE_FIELDS = Object.freeze([
    'hostSessionId',
    'taskId',
    'tabId',
    'topOrigin',
    'frameOrigin',
    'docEpoch',
    'revokeEpoch',
    'access',
    'expiresAt',
    'createdAt',
    'updatedAt',
    'source',
    'owned',
  ]);

  const TAB_GROUP_FIELDS = Object.freeze([
    'hostSessionId',
    'taskId',
    'tabId',
    'groupId',
    'windowId',
    'originalWindowId',
    'originalIndex',
    'originalGroupId',
    'originalPinned',
    'updatedAt',
  ]);

  const RECORDING_FIELDS = Object.freeze([
    'hostSessionId',
    'taskId',
    'recordingId',
    'tabId',
    'topOrigin',
    'docEpoch',
    'revokeEpoch',
    'startedAt',
    'expiresAt',
    'mainFrameId',
    'stepCount',
    'blockedCount',
  ]);

  const FORBIDDEN_KEYS = Object.freeze([
    'userinput',
    'input',
    'value',
    'values',
    'text',
    'selection',
    'selectiontext',
    'ticket',
    'tickets',
    'confirmationticket',
    'approvalticket',
    'pagecontent',
    'rawpagecontent',
    'rawcontent',
    'content',
    'html',
    'dom',
    'body',
    'cookie',
    'cookies',
    'authorization',
    'password',
    'passwd',
    'secret',
    'token',
    'headers',
    'requestheaders',
    'responseheaders',
    'payload',
    'prompt',
    'screenshot',
    'formdata',
  ]);
  const FORBIDDEN_KEY_SET = new Set(FORBIDDEN_KEYS);

  function normalizeOrigin(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl) return null;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      if (parsed.username || parsed.password) return null;
      if (
        parsed.hostname === 'chromewebstore.google.com' ||
        (parsed.hostname === 'chrome.google.com' && parsed.pathname.startsWith('/webstore')) ||
        (parsed.hostname === 'microsoftedge.microsoft.com' && parsed.pathname.startsWith('/addons'))
      ) {
        return null;
      }
      return parsed.origin;
    } catch {
      return null;
    }
  }

  function findForbiddenKey(value, depth = 0) {
    if (!value || typeof value !== 'object' || depth > 4) return null;
    if (Array.isArray(value)) {
      for (const item of value) {
        const hit = findForbiddenKey(item, depth + 1);
        if (hit) return hit;
      }
      return null;
    }
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEY_SET.has(key.toLowerCase())) return key;
      const nested = findForbiddenKey(value[key], depth + 1);
      if (nested) return nested;
    }
    return null;
  }

  function assertNoForbiddenKeys(record) {
    const hit = findForbiddenKey(record);
    if (hit) {
      const err = new Error(`SESSION_STORE_FORBIDDEN_KEY: Refusing to store sensitive key "${hit}" in session metadata.`);
      err.code = 'SESSION_STORE_FORBIDDEN_KEY';
      throw err;
    }
  }

  function sanitizeLease(raw, nowMs) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const hostSessionId = typeof raw.hostSessionId === 'string' && raw.hostSessionId.trim()
      ? raw.hostSessionId.trim().slice(0, 128)
      : 'default';
    const taskId = typeof raw.taskId === 'string' && raw.taskId.trim()
      ? raw.taskId.trim().slice(0, 128)
      : '';
    const tabId = Number.isInteger(raw.tabId) && raw.tabId > 0 ? raw.tabId : null;
    const topOrigin = normalizeOrigin(raw.topOrigin);
    const frameOrigin = raw.frameOrigin === undefined ? topOrigin : normalizeOrigin(raw.frameOrigin);
    const docEpoch = Number.isInteger(raw.docEpoch) && raw.docEpoch >= 0 ? raw.docEpoch : 0;
    const revokeEpoch = Number.isInteger(raw.revokeEpoch) && raw.revokeEpoch >= 0 ? raw.revokeEpoch : 0;
    const access = VALID_ACCESS.has(raw.access) ? raw.access : 'read_only';
    const expiresAt = Number.isFinite(raw.expiresAt) ? raw.expiresAt : (nowMs + DEFAULT_TTL_MS);
    if (!taskId || tabId === null || !topOrigin || !frameOrigin) return null;

    const clean = {
      hostSessionId,
      taskId,
      tabId,
      topOrigin,
      frameOrigin,
      docEpoch,
      revokeEpoch,
      access,
      expiresAt,
      createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : nowMs,
      updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : nowMs,
    };
    if (typeof raw.source === 'string' && VALID_SOURCES.has(raw.source)) clean.source = raw.source;
    if (typeof raw.owned === 'boolean') clean.owned = raw.owned;
    return clean;
  }

  function sanitizeTabGroup(raw, nowMs) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const tabId = Number.isInteger(raw.tabId) && raw.tabId > 0 ? raw.tabId : null;
    if (tabId === null) return null;
    const hostSessionId = typeof raw.hostSessionId === 'string' && raw.hostSessionId.trim()
      ? raw.hostSessionId.trim().slice(0, 128)
      : 'default';
    const taskId = typeof raw.taskId === 'string' && raw.taskId.trim()
      ? raw.taskId.trim().slice(0, 128)
      : 'default';
    const clean = {
      hostSessionId,
      taskId,
      tabId,
      groupId: Number.isInteger(raw.groupId) ? raw.groupId : -1,
      windowId: Number.isInteger(raw.windowId) ? raw.windowId : -1,
      originalWindowId: Number.isInteger(raw.originalWindowId) ? raw.originalWindowId : -1,
      originalIndex: Number.isInteger(raw.originalIndex) ? raw.originalIndex : 0,
      originalGroupId: Number.isInteger(raw.originalGroupId) ? raw.originalGroupId : -1,
      originalPinned: Boolean(raw.originalPinned),
      updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : nowMs,
    };
    return clean;
  }

  function sanitizeRecording(raw, nowMs) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const tabId = Number.isInteger(raw.tabId) && raw.tabId > 0 ? raw.tabId : null;
    const recordingId = typeof raw.recordingId === 'string' && raw.recordingId.trim()
      ? raw.recordingId.trim().slice(0, 128)
      : '';
    const topOrigin = normalizeOrigin(raw.topOrigin);
    if (tabId === null || !recordingId || !topOrigin) return null;
    const hostSessionId = typeof raw.hostSessionId === 'string' && raw.hostSessionId.trim()
      ? raw.hostSessionId.trim().slice(0, 128)
      : 'default';
    const taskId = typeof raw.taskId === 'string' && raw.taskId.trim()
      ? raw.taskId.trim().slice(0, 128)
      : '';
    return {
      hostSessionId,
      taskId,
      recordingId,
      tabId,
      topOrigin,
      docEpoch: Number.isInteger(raw.docEpoch) && raw.docEpoch >= 0 ? raw.docEpoch : 0,
      revokeEpoch: Number.isInteger(raw.revokeEpoch) && raw.revokeEpoch >= 0 ? raw.revokeEpoch : 0,
      startedAt: Number.isFinite(raw.startedAt) ? raw.startedAt : nowMs,
      expiresAt: Number.isFinite(raw.expiresAt) ? raw.expiresAt : (nowMs + DEFAULT_TTL_MS),
      mainFrameId: typeof raw.mainFrameId === 'string' ? raw.mainFrameId.slice(0, 128) : '',
      stepCount: Number.isInteger(raw.stepCount) && raw.stepCount >= 0 ? raw.stepCount : 0,
      blockedCount: Number.isInteger(raw.blockedCount) && raw.blockedCount >= 0 ? raw.blockedCount : 0,
    };
  }

  function leaseKey(hostSessionId, taskId, tabId) {
    return `${hostSessionId}::${taskId}::${tabId}`;
  }

  function groupKey(hostSessionId, tabId) {
    return `${hostSessionId}::${tabId}`;
  }

  function recordingKey(hostSessionId, recordingId) {
    return `${hostSessionId}::${recordingId}`;
  }

  function matchesScope(record, scope) {
    if (!scope || scope === 'all' || scope.all === true) return true;
    if (scope.hostSessionId !== undefined && record.hostSessionId !== scope.hostSessionId) return false;
    if (scope.taskId !== undefined && record.taskId !== scope.taskId) return false;
    if (scope.tabId !== undefined && record.tabId !== scope.tabId) return false;
    return true;
  }

  function createSessionStore(options = {}) {
    const getChrome = () => options.chromeApi ?? (typeof chrome !== 'undefined' ? chrome : globalThis.chrome);
    const now = typeof options.now === 'function' ? options.now : () => Date.now();
    const maxRevokeEpochs = Number.isInteger(options.maxRevokeEpochs) && options.maxRevokeEpochs > 0
      ? options.maxRevokeEpochs
      : DEFAULT_MAX_REVOKE_EPOCHS;
    const maxLeases = Number.isInteger(options.maxLeases) && options.maxLeases > 0
      ? options.maxLeases
      : DEFAULT_MAX_LEASES;
    const maxTabGroups = Number.isInteger(options.maxTabGroups) && options.maxTabGroups > 0
      ? options.maxTabGroups
      : DEFAULT_MAX_TAB_GROUPS;
    const maxRecordings = Number.isInteger(options.maxRecordings) && options.maxRecordings > 0
      ? options.maxRecordings
      : DEFAULT_MAX_RECORDINGS;

    let initialized = false;
    let accessLevelConfigured = false;
    let epochCounter = 0;
    let globalRevokeEpoch = 0;
    const sessionRevokeEpochs = new Map();
    const taskRevokeEpochs = new Map();
    const tabRevokeEpochs = new Map();

    const leases = new Map();
    const tabGroups = new Map();
    const recordings = new Map();

    let writeQueue = Promise.resolve();

    function enqueueWrite(fn) {
      const next = writeQueue.then(fn, fn);
      writeQueue = next.catch(() => {});
      return next;
    }

    function pruneBoundedState(nowMs = now()) {
      // 1. Prune expired leases/recordings when over capacity or stale.
      if (leases.size > maxLeases) {
        for (const [key, item] of leases.entries()) {
          if (item.expiresAt <= nowMs) leases.delete(key);
        }
        while (leases.size > maxLeases) {
          const oldest = leases.keys().next().value;
          if (oldest === undefined) break;
          leases.delete(oldest);
        }
      }
      while (tabGroups.size > maxTabGroups) {
        const oldest = tabGroups.keys().next().value;
        if (oldest === undefined) break;
        tabGroups.delete(oldest);
      }
      if (recordings.size > maxRecordings) {
        for (const [key, item] of recordings.entries()) {
          if (item.expiresAt <= nowMs) recordings.delete(key);
        }
        while (recordings.size > maxRecordings) {
          const oldest = recordings.keys().next().value;
          if (oldest === undefined) break;
          recordings.delete(oldest);
        }
      }

      // 2. Collect live referenced keys so active leases/groups/recordings never lose their epoch.
      const liveSessions = new Set();
      const liveTasks = new Set();
      const liveTabs = new Set();
      for (const item of leases.values()) {
        liveSessions.add(item.hostSessionId);
        liveTasks.add(`${item.hostSessionId}::${item.taskId}`);
        liveTabs.add(String(item.tabId));
      }
      for (const item of tabGroups.values()) {
        liveSessions.add(item.hostSessionId);
        liveTasks.add(`${item.hostSessionId}::${item.taskId}`);
        liveTabs.add(String(item.tabId));
      }
      for (const item of recordings.values()) {
        liveSessions.add(item.hostSessionId);
        if (item.taskId) liveTasks.add(`${item.hostSessionId}::${item.taskId}`);
        liveTabs.add(String(item.tabId));
      }

      const pruneEpochMap = (map, liveKeys) => {
        // Any entry <= globalRevokeEpoch is strictly redundant because getRevokeEpoch starts at globalRevokeEpoch.
        for (const [k, v] of map.entries()) {
          if (v <= globalRevokeEpoch) map.delete(k);
        }
        if (map.size <= maxRevokeEpochs) return;
        for (const k of [...map.keys()]) {
          if (map.size <= maxRevokeEpochs) break;
          if (!liveKeys.has(k)) map.delete(k);
        }
        const hardCap = maxRevokeEpochs * 2;
        while (map.size > hardCap) {
          const oldest = map.keys().next().value;
          if (oldest === undefined) break;
          map.delete(oldest);
        }
      };

      pruneEpochMap(sessionRevokeEpochs, liveSessions);
      pruneEpochMap(taskRevokeEpochs, liveTasks);
      pruneEpochMap(tabRevokeEpochs, liveTabs);
    }

    function getRevokeEpoch(scope = {}) {
      let current = globalRevokeEpoch;
      if (scope && typeof scope === 'object') {
        if (typeof scope.hostSessionId === 'string') {
          const se = sessionRevokeEpochs.get(scope.hostSessionId) ?? 0;
          if (se > current) current = se;
          if (typeof scope.taskId === 'string') {
            const te = taskRevokeEpochs.get(`${scope.hostSessionId}::${scope.taskId}`) ?? 0;
            if (te > current) current = te;
          }
        }
        if (Number.isInteger(scope.tabId)) {
          const tabe = tabRevokeEpochs.get(String(scope.tabId)) ?? 0;
          if (tabe > current) current = tabe;
        }
      }
      return current;
    }

    function serializeState() {
      return {
        schemaVersion: SCHEMA_VERSION,
        epochCounter,
        globalRevokeEpoch,
        sessionRevokeEpochs: Object.fromEntries(sessionRevokeEpochs.entries()),
        taskRevokeEpochs: Object.fromEntries(taskRevokeEpochs.entries()),
        tabRevokeEpochs: Object.fromEntries(tabRevokeEpochs.entries()),
        leases: [...leases.values()].map(item => {
          const out = {};
          for (const field of LEASE_FIELDS) {
            if (Object.hasOwn(item, field)) out[field] = item[field];
          }
          return out;
        }),
        tabGroups: [...tabGroups.values()].map(item => {
          const out = {};
          for (const field of TAB_GROUP_FIELDS) {
            if (Object.hasOwn(item, field)) out[field] = item[field];
          }
          return out;
        }),
        recordings: [...recordings.values()].map(item => {
          const out = {};
          for (const field of RECORDING_FIELDS) {
            if (Object.hasOwn(item, field)) out[field] = item[field];
          }
          return out;
        }),
        updatedAt: now(),
      };
    }

    async function persistNow() {
      pruneBoundedState(now());
      const api = getChrome();
      const area = api?.storage?.session;
      if (!area || typeof area.set !== 'function') return;
      await area.set({ [STORAGE_KEY]: serializeState() });
    }

    function hydrateFromRaw(raw) {
      leases.clear();
      tabGroups.clear();
      recordings.clear();
      sessionRevokeEpochs.clear();
      taskRevokeEpochs.clear();
      tabRevokeEpochs.clear();
      epochCounter = 0;
      globalRevokeEpoch = 0;

      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      const nowMs = now();
      if (Number.isInteger(raw.globalRevokeEpoch) && raw.globalRevokeEpoch >= 0) {
        globalRevokeEpoch = raw.globalRevokeEpoch;
      }
      if (Number.isInteger(raw.epochCounter) && raw.epochCounter >= globalRevokeEpoch) {
        epochCounter = raw.epochCounter;
      } else {
        epochCounter = globalRevokeEpoch;
      }
      const hydrateEpochMap = (src, target) => {
        if (!src || typeof src !== 'object' || Array.isArray(src)) return;
        for (const [k, v] of Object.entries(src)) {
          if (Number.isInteger(v) && v >= 0) {
            target.set(k, v);
            if (v > epochCounter) epochCounter = v;
          }
        }
      };
      hydrateEpochMap(raw.sessionRevokeEpochs, sessionRevokeEpochs);
      hydrateEpochMap(raw.taskRevokeEpochs, taskRevokeEpochs);
      hydrateEpochMap(raw.tabRevokeEpochs, tabRevokeEpochs);

      if (Array.isArray(raw.leases)) {
        for (const entry of raw.leases) {
          const clean = sanitizeLease(entry, nowMs);
          if (!clean) continue;
          leases.set(leaseKey(clean.hostSessionId, clean.taskId, clean.tabId), clean);
        }
      }
      if (Array.isArray(raw.tabGroups)) {
        for (const entry of raw.tabGroups) {
          const clean = sanitizeTabGroup(entry, nowMs);
          if (!clean) continue;
          tabGroups.set(groupKey(clean.hostSessionId, clean.tabId), clean);
        }
      }
      if (Array.isArray(raw.recordings)) {
        for (const entry of raw.recordings) {
          const clean = sanitizeRecording(entry, nowMs);
          if (!clean) continue;
          recordings.set(recordingKey(clean.hostSessionId, clean.recordingId), clean);
        }
      }
      pruneBoundedState(nowMs);
    }

    async function ensureAccessLevel() {
      if (accessLevelConfigured) return true;
      const api = getChrome();
      const area = api?.storage?.session;
      if (area && typeof area.setAccessLevel === 'function') {
        await area.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
        accessLevelConfigured = true;
        return true;
      }
      return false;
    }

    async function init() {
      await ensureAccessLevel();
      const api = getChrome();
      const area = api?.storage?.session;
      if (area && typeof area.get === 'function') {
        const stored = await area.get(STORAGE_KEY);
        hydrateFromRaw(stored?.[STORAGE_KEY]);
      }
      initialized = true;
      return {
        initialized: true,
        accessLevelConfigured,
        leaseCount: leases.size,
        globalRevokeEpoch,
      };
    }

    async function upsertLease(rawLease, writeOptions = {}) {
      assertNoForbiddenKeys(rawLease);
      const nowMs = now();
      const scope = {
        hostSessionId: typeof rawLease?.hostSessionId === 'string' && rawLease.hostSessionId.trim()
          ? rawLease.hostSessionId.trim()
          : 'default',
        taskId: typeof rawLease?.taskId === 'string' ? rawLease.taskId.trim() : '',
        tabId: rawLease?.tabId,
      };
      const expectedWriteEpoch = Number.isInteger(writeOptions.writeEpoch)
        ? writeOptions.writeEpoch
        : (Number.isInteger(rawLease?.revokeEpoch) ? rawLease.revokeEpoch : getRevokeEpoch(scope));

      const clean = sanitizeLease({ ...rawLease, revokeEpoch: expectedWriteEpoch }, nowMs);
      if (!clean) {
        const err = new Error('SESSION_STORE_INVALID_LEASE: Missing or invalid short-lease metadata.');
        err.code = 'SESSION_STORE_INVALID_LEASE';
        throw err;
      }

      const checkEpoch = () => getRevokeEpoch({
        hostSessionId: clean.hostSessionId,
        taskId: clean.taskId,
        tabId: clean.tabId,
      });

      if (expectedWriteEpoch !== checkEpoch()) {
        return { ok: false, stale: true, reason: 'REVOKE_EPOCH_MISMATCH', currentRevokeEpoch: checkEpoch() };
      }

      if (Number.isFinite(writeOptions.beforePersistDelayMs) && writeOptions.beforePersistDelayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, writeOptions.beforePersistDelayMs));
      }

      return enqueueWrite(async () => {
        if (expectedWriteEpoch !== checkEpoch()) {
          return { ok: false, stale: true, reason: 'REVOKE_EPOCH_MISMATCH', currentRevokeEpoch: checkEpoch() };
        }
        const key = leaseKey(clean.hostSessionId, clean.taskId, clean.tabId);
        leases.set(key, clean);
        await persistNow();
        if (expectedWriteEpoch !== checkEpoch()) {
          leases.delete(key);
          return { ok: false, stale: true, reason: 'REVOKE_EPOCH_MISMATCH', currentRevokeEpoch: checkEpoch() };
        }
        return { ok: true, stale: false, lease: { ...clean } };
      });
    }

    async function setTabGroup(rawGroup, writeOptions = {}) {
      assertNoForbiddenKeys(rawGroup);
      const clean = sanitizeTabGroup(rawGroup, now());
      if (!clean) {
        const err = new Error('SESSION_STORE_INVALID_TAB_GROUP: Invalid tab group mapping.');
        err.code = 'SESSION_STORE_INVALID_TAB_GROUP';
        throw err;
      }
      const expectedWriteEpoch = Number.isInteger(writeOptions.writeEpoch)
        ? writeOptions.writeEpoch
        : getRevokeEpoch({ hostSessionId: clean.hostSessionId, taskId: clean.taskId, tabId: clean.tabId });

      return enqueueWrite(async () => {
        const current = getRevokeEpoch({ hostSessionId: clean.hostSessionId, taskId: clean.taskId, tabId: clean.tabId });
        if (expectedWriteEpoch !== current) {
          return { ok: false, stale: true, reason: 'REVOKE_EPOCH_MISMATCH', currentRevokeEpoch: current };
        }
        tabGroups.set(groupKey(clean.hostSessionId, clean.tabId), clean);
        await persistNow();
        return { ok: true, stale: false, tabGroup: { ...clean } };
      });
    }

    async function setRecording(rawRecording, writeOptions = {}) {
      assertNoForbiddenKeys(rawRecording);
      const clean = sanitizeRecording(rawRecording, now());
      if (!clean) {
        const err = new Error('SESSION_STORE_INVALID_RECORDING: Invalid recording metadata.');
        err.code = 'SESSION_STORE_INVALID_RECORDING';
        throw err;
      }
      const expectedWriteEpoch = Number.isInteger(writeOptions.writeEpoch)
        ? writeOptions.writeEpoch
        : (Number.isInteger(rawRecording?.revokeEpoch)
          ? rawRecording.revokeEpoch
          : getRevokeEpoch({ hostSessionId: clean.hostSessionId, taskId: clean.taskId || undefined, tabId: clean.tabId }));
      clean.revokeEpoch = expectedWriteEpoch;

      return enqueueWrite(async () => {
        const current = getRevokeEpoch({
          hostSessionId: clean.hostSessionId,
          taskId: clean.taskId || undefined,
          tabId: clean.tabId,
        });
        if (expectedWriteEpoch !== current) {
          return { ok: false, stale: true, reason: 'REVOKE_EPOCH_MISMATCH', currentRevokeEpoch: current };
        }
        recordings.set(recordingKey(clean.hostSessionId, clean.recordingId), clean);
        await persistNow();
        return { ok: true, stale: false, recording: { ...clean } };
      });
    }

    async function revokeAndBumpEpoch(scope = { all: true }) {
      // Bump epoch synchronously FIRST so any in-flight async writeback sees the newer epoch immediately.
      epochCounter += 1;
      const nextEpoch = epochCounter;
      const isGlobal = !scope || scope === 'all' || scope.all === true ||
        (scope.hostSessionId === undefined && scope.taskId === undefined && scope.tabId === undefined);

      if (isGlobal) {
        globalRevokeEpoch = nextEpoch;
      } else if (scope.hostSessionId !== undefined && scope.taskId !== undefined && scope.tabId === undefined) {
        const k = `${scope.hostSessionId}::${scope.taskId}`;
        taskRevokeEpochs.delete(k);
        taskRevokeEpochs.set(k, nextEpoch);
      } else if (scope.hostSessionId !== undefined && scope.tabId === undefined) {
        sessionRevokeEpochs.delete(scope.hostSessionId);
        sessionRevokeEpochs.set(scope.hostSessionId, nextEpoch);
      }
      if (scope && typeof scope === 'object' && Number.isInteger(scope.tabId)) {
        const k = String(scope.tabId);
        tabRevokeEpochs.delete(k);
        tabRevokeEpochs.set(k, nextEpoch);
      }

      const removedLeases = [];
      for (const [key, item] of leases.entries()) {
        if (matchesScope(item, scope)) {
          leases.delete(key);
          removedLeases.push({ ...item });
        }
      }
      for (const [key, item] of tabGroups.entries()) {
        if (matchesScope(item, scope)) tabGroups.delete(key);
      }
      for (const [key, item] of recordings.entries()) {
        if (matchesScope(item, scope)) recordings.delete(key);
      }
      pruneBoundedState(now());

      await enqueueWrite(async () => {
        await persistNow();
      });

      return {
        revokeEpoch: nextEpoch,
        removedCount: removedLeases.length,
        removedLeases,
      };
    }

    async function reconcileWithBrowser(chromeApiArg, hostSessionId, reconOptions = {}) {
      const api = chromeApiArg ?? getChrome();
      if (!initialized) await init();
      const nowMs = now();
      const kept = [];
      const removed = [];
      const demotedToPending = [];
      const tabCache = new Map();

      async function fetchTab(tabId) {
        if (tabCache.has(tabId)) return tabCache.get(tabId);
        let tab = null;
        try {
          if (api?.tabs && typeof api.tabs.get === 'function') {
            tab = await api.tabs.get(tabId);
          }
        } catch {
          tab = null;
        }
        tabCache.set(tabId, tab);
        return tab;
      }

      const targetEntries = [...leases.entries()].filter(([, lease]) =>
        hostSessionId === undefined || lease.hostSessionId === hostSessionId,
      );

      for (const [key, lease] of targetEntries) {
        let evictReason = null;
        const currentEpoch = getRevokeEpoch({
          hostSessionId: lease.hostSessionId,
          taskId: lease.taskId,
          tabId: lease.tabId,
        });

        if (lease.revokeEpoch !== currentEpoch) {
          evictReason = 'revoke_epoch_mismatch';
        } else if (lease.expiresAt <= nowMs) {
          evictReason = 'expired';
        } else {
          const tab = await fetchTab(lease.tabId);
          if (!tab) {
            evictReason = 'tab_missing';
          } else if (tab.incognito === true) {
            evictReason = 'incognito';
          } else {
            const liveOrigin = normalizeOrigin(tab.url);
            const pendingOrigin = tab.pendingUrl ? normalizeOrigin(tab.pendingUrl) : null;
            if (!liveOrigin || liveOrigin !== lease.topOrigin || (tab.pendingUrl && pendingOrigin !== lease.topOrigin)) {
              evictReason = 'origin_mismatch';
            } else {
              let liveDocEpoch;
              if (typeof reconOptions.getDocEpoch === 'function') {
                liveDocEpoch = await reconOptions.getDocEpoch(lease.tabId, tab);
              } else if (Number.isInteger(tab.docEpoch)) {
                liveDocEpoch = tab.docEpoch;
              }
              const coldReadOnlyZeroEpoch =
                reconOptions.coldRestart === true &&
                lease.access === 'read_only' &&
                liveDocEpoch === 0 &&
                lease.docEpoch > 0;
              if (liveDocEpoch !== undefined && liveDocEpoch !== lease.docEpoch && !coldReadOnlyZeroEpoch) {
                evictReason = 'doc_epoch_mismatch';
              }
            }
          }
        }

        if (evictReason) {
          leases.delete(key);
          removed.push({ ...lease, reason: evictReason });
          demotedToPending.push({
            hostSessionId: lease.hostSessionId,
            taskId: lease.taskId,
            tabId: lease.tabId,
            topOrigin: lease.topOrigin,
            access: lease.access,
            status: 'pending_authorization',
            reason: evictReason,
          });
        } else {
          kept.push({ ...lease });
        }
      }

      // Also evict expired recordings and tab groups whose tabs no longer exist
      for (const [key, rec] of [...recordings.entries()]) {
        if (hostSessionId !== undefined && rec.hostSessionId !== hostSessionId) continue;
        const tab = await fetchTab(rec.tabId);
        const liveOrigin = tab ? normalizeOrigin(tab.url) : null;
        if (!tab || tab.incognito || rec.expiresAt <= nowMs || liveOrigin !== rec.topOrigin) {
          recordings.delete(key);
        }
      }
      for (const [key, grp] of [...tabGroups.entries()]) {
        if (hostSessionId !== undefined && grp.hostSessionId !== hostSessionId) continue;
        const tab = await fetchTab(grp.tabId);
        if (!tab) tabGroups.delete(key);
      }

      await enqueueWrite(async () => {
        await persistNow();
      });

      return {
        hostSessionId: hostSessionId ?? null,
        revokeEpoch: getRevokeEpoch(hostSessionId !== undefined ? { hostSessionId } : {}),
        kept,
        removed,
        demotedToPending,
      };
    }

    function listLeases(filter = {}) {
      const nowMs = now();
      const out = [];
      for (const lease of leases.values()) {
        if (!matchesScope(lease, filter)) continue;
        if (filter.includeExpired !== true && lease.expiresAt <= nowMs) continue;
        out.push({ ...lease });
      }
      return out;
    }

    function listTabGroups(filter = {}) {
      return [...tabGroups.values()].filter(item => matchesScope(item, filter)).map(item => ({ ...item }));
    }

    function listRecordings(filter = {}) {
      return [...recordings.values()].filter(item => matchesScope(item, filter)).map(item => ({ ...item }));
    }

    async function removeRecording(hostSessionId, recordingId) {
      const sid = typeof hostSessionId === 'string' && hostSessionId.trim() ? hostSessionId.trim() : 'default';
      const rid = typeof recordingId === 'string' ? recordingId.trim() : '';
      if (!rid) return { removed: false };
      return enqueueWrite(async () => {
        const removed = recordings.delete(recordingKey(sid, rid));
        if (removed) await persistNow();
        return { removed };
      });
    }

    function getStats() {
      return {
        leases: leases.size,
        tabGroups: tabGroups.size,
        recordings: recordings.size,
        sessionRevokeEpochs: sessionRevokeEpochs.size,
        taskRevokeEpochs: taskRevokeEpochs.size,
        tabRevokeEpochs: tabRevokeEpochs.size,
        globalRevokeEpoch,
      };
    }

    return Object.freeze({
      STORAGE_KEY,
      init,
      ensureAccessLevel,
      getRevokeEpoch,
      upsertLease,
      setTabGroup,
      setRecording,
      removeRecording,
      revokeAndBumpEpoch,
      reconcileWithBrowser,
      listLeases,
      listTabGroups,
      listRecordings,
      getStats,
    });
  }

  const defaultStore = createSessionStore();

  return Object.freeze({
    STORAGE_KEY,
    LEASE_FIELDS,
    TAB_GROUP_FIELDS,
    RECORDING_FIELDS,
    FORBIDDEN_KEYS,
    normalizeOrigin,
    assertNoForbiddenKeys,
    createSessionStore,
    init: (...args) => defaultStore.init(...args),
    ensureAccessLevel: (...args) => defaultStore.ensureAccessLevel(...args),
    getRevokeEpoch: (...args) => defaultStore.getRevokeEpoch(...args),
    upsertLease: (...args) => defaultStore.upsertLease(...args),
    setTabGroup: (...args) => defaultStore.setTabGroup(...args),
    setRecording: (...args) => defaultStore.setRecording(...args),
    removeRecording: (...args) => defaultStore.removeRecording(...args),
    revokeAndBumpEpoch: (...args) => defaultStore.revokeAndBumpEpoch(...args),
    reconcileWithBrowser: (...args) => defaultStore.reconcileWithBrowser(...args),
    listLeases: (...args) => defaultStore.listLeases(...args),
    listTabGroups: (...args) => defaultStore.listTabGroups(...args),
    listRecordings: (...args) => defaultStore.listRecordings(...args),
    getStats: (...args) => defaultStore.getStats(...args),
  });
})();
