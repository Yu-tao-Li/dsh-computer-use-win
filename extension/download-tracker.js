// Orthogonal 3-axis download tracker (transfer x tracking x file) + UI projection
// and injectable local download file verification.
// Hard rule: NEVER stitch global chrome.downloads events by time window, filename, or URL.
// Only explicit CDP guid correlations and explicit authorized numeric chromeDownloadId are tracked.
globalThis.dshDownloadTracker = (() => {
  const TRANSFER_STATES = Object.freeze(['started', 'completed', 'interrupted', 'canceled', 'unknown']);
  const TRACKING_STATES = Object.freeze(['active', 'ended', 'lost']);
  const FILE_STATES = Object.freeze(['unverified', 'verified', 'unavailable']);
  const UI_PROJECTIONS = Object.freeze(['started', 'completed', 'tracking_interrupted', 'file_verified']);

  const TEMP_EXTENSIONS = Object.freeze(['.crdownload', '.tmp', '.part']);
  const VERIFY_RETRY_DELAYS_MS = Object.freeze([40, 80, 150, 250, 400]);
  const TRANSIENT_VERIFY_FAILURE_REASONS = Object.freeze([
    'file_missing_on_disk',
    'temp_extension_incomplete',
    'stat_identity_changed',
    'size_mismatch',
  ]);
  const TRANSIENT_VERIFY_FAILURE_SET = new Set(TRANSIENT_VERIFY_FAILURE_REASONS);
  const EXECUTABLE_EXTENSIONS = Object.freeze([
    '.exe', '.bat', '.cmd', '.ps1', '.vbs', '.msi', '.scr',
    '.com', '.pif', '.hta', '.js', '.jse', '.wsf', '.reg', '.lnk', '.docm', '.xlsm',
  ]);
  const EXECUTABLE_EXT_SET = new Set(EXECUTABLE_EXTENSIONS);

  function makeRecordId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `dl-${crypto.randomUUID()}`;
    }
    return `dl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function computeUiProjection({ transfer, tracking, file }) {
    if (file === 'verified') return 'file_verified';
    if (transfer === 'interrupted' || transfer === 'canceled') return 'tracking_interrupted';
    if (tracking === 'lost') return 'tracking_interrupted';
    if (transfer === 'completed') {
      if (file === 'unavailable') return 'tracking_interrupted';
      return 'completed';
    }
    if (transfer === 'started' && tracking === 'ended') return 'tracking_interrupted';
    return 'started';
  }

  function hasTempExtension(filePath) {
    const lowered = String(filePath ?? '').trim().replace(/[\s.]+$/, '').toLowerCase();
    return TEMP_EXTENSIONS.some(ext => lowered.endsWith(ext));
  }

  function hasExecutableExtension(filePath) {
    const lowered = String(filePath ?? '').trim().replace(/[\s.]+$/, '').toLowerCase();
    const lastSep = Math.max(lowered.lastIndexOf('/'), lowered.lastIndexOf('\\'));
    const base = lastSep >= 0 ? lowered.slice(lastSep + 1) : lowered;
    const dot = base.lastIndexOf('.');
    if (dot < 0) return false;
    return EXECUTABLE_EXT_SET.has(base.slice(dot));
  }

  function parseAbsolutePath(rawPath) {
    if (typeof rawPath !== 'string') return null;
    const trimmed = rawPath.trim();
    if (!trimmed || trimmed.includes('\0')) return null;

    const winMatch = /^([a-zA-Z]):([\\/])(.*)$/.exec(trimmed);
    if (winMatch) {
      const drive = winMatch[1].toUpperCase();
      const rest = winMatch[3];
      const rawSegments = rest.split(/[\\/]+/);
      for (const seg of rawSegments) {
        if (seg === '..') return { traversal: true };
      }
      const cleanSegments = rawSegments.filter(seg => seg !== '' && seg !== '.');
      return {
        kind: 'win32',
        traversal: false,
        root: `${drive}:`,
        segments: cleanSegments,
        normalized: `${drive}:\\${cleanSegments.join('\\')}`,
        compareKey: `${drive}:\\${cleanSegments.join('\\')}`.toLowerCase(),
      };
    }

    if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
      const rawSegments = trimmed.slice(1).split(/\/+/);
      for (const seg of rawSegments) {
        if (seg === '..') return { traversal: true };
      }
      const cleanSegments = rawSegments.filter(seg => seg !== '' && seg !== '.');
      return {
        kind: 'posix',
        traversal: false,
        root: '/',
        segments: cleanSegments,
        normalized: `/${cleanSegments.join('/')}`,
        compareKey: `/${cleanSegments.join('/')}`,
      };
    }

    return null;
  }

  function isPathInsideDir(targetParsed, dirParsed) {
    if (!targetParsed || !dirParsed || targetParsed.traversal || dirParsed.traversal) return false;
    if (targetParsed.kind !== dirParsed.kind || targetParsed.root !== dirParsed.root) return false;
    const sep = dirParsed.kind === 'win32' ? '\\' : '/';
    const dirPrefix = dirParsed.compareKey.endsWith(sep) ? dirParsed.compareKey : `${dirParsed.compareKey}${sep}`;
    return targetParsed.compareKey.startsWith(dirPrefix) && targetParsed.segments.length > dirParsed.segments.length;
  }

  function sameStatIdentity(s1, s2) {
    if (!s1 || !s2) return false;
    if (s1.size !== s2.size) return false;
    if (s1.mtimeMs !== s2.mtimeMs) return false;
    if (s1.ino !== undefined || s2.ino !== undefined) {
      if (s1.ino !== s2.ino) return false;
    }
    if (s1.dev !== undefined || s2.dev !== undefined) {
      if (s1.dev !== s2.dev) return false;
    }
    if (s1.birthtimeMs !== undefined || s2.birthtimeMs !== undefined) {
      if (s1.birthtimeMs !== s2.birthtimeMs) return false;
    }
    return true;
  }

  async function verifyLocalDownloadFileOnce(record, fsOps, expectedDir) {
    const base = { ...(record && typeof record === 'object' ? record : {}) };
    const fail = (fileState, reason, extra = {}) => {
      const next = {
        ...base,
        ...extra,
        file: fileState,
        verifiedPath: undefined,
        failureReason: reason,
      };
      next.uiProjection = computeUiProjection(next);
      return next;
    };

    if (!record || typeof record !== 'object') {
      return fail('unavailable', 'missing_record');
    }
    if (record.transfer !== 'completed') {
      return fail('unverified', 'transfer_not_completed');
    }
    const candidatePath = record.filename ?? record.candidatePath ?? record.targetPath;
    if (typeof candidatePath !== 'string' || !candidatePath.trim()) {
      return fail('unavailable', 'missing_filename');
    }
    if (!fsOps || typeof fsOps.lstat !== 'function') {
      return fail('unavailable', 'missing_fs_ops');
    }

    const targetParsed = parseAbsolutePath(candidatePath);
    const dirParsed = parseAbsolutePath(expectedDir);
    if (!targetParsed) return fail('unavailable', 'invalid_path');
    if (targetParsed.traversal) return fail('unavailable', 'path_traversal');
    if (!dirParsed || dirParsed.traversal) return fail('unavailable', 'invalid_expected_dir');
    if (!isPathInsideDir(targetParsed, dirParsed)) return fail('unavailable', 'outside_expected_dir');

    if (hasTempExtension(candidatePath)) {
      return fail('unavailable', 'temp_extension_incomplete');
    }

    if (hasExecutableExtension(candidatePath)) {
      return fail('unverified', 'executable_risk', { executableRisk: true });
    }

    let stat1;
    try {
      stat1 = await fsOps.lstat(candidatePath);
    } catch {
      return fail('unavailable', 'file_missing_on_disk');
    }
    if (!stat1 || stat1.isSymbolicLink?.() === true || stat1.isReparsePoint === true) {
      return fail('unavailable', 'symlink_or_reparse_point');
    }
    if (stat1.isFile?.() !== true) {
      return fail('unavailable', 'not_regular_file');
    }
    if (Number.isFinite(record.totalBytes) && record.totalBytes > 0 && stat1.size !== record.totalBytes) {
      return fail('unavailable', 'size_mismatch');
    }

    if (typeof fsOps.realpath === 'function') {
      let realTarget;
      let realDir;
      try {
        realTarget = await fsOps.realpath(candidatePath);
        realDir = await fsOps.realpath(expectedDir);
      } catch {
        return fail('unavailable', 'realpath_failed');
      }
      const realTargetParsed = parseAbsolutePath(realTarget);
      const realDirParsed = parseAbsolutePath(realDir);
      if (!realTargetParsed || !realDirParsed || !isPathInsideDir(realTargetParsed, realDirParsed)) {
        return fail('unavailable', 'outside_expected_dir');
      }
      if (hasTempExtension(realTarget)) {
        return fail('unavailable', 'temp_extension_incomplete');
      }
      if (hasExecutableExtension(realTarget)) {
        return fail('unverified', 'executable_risk', { executableRisk: true });
      }
    }

    let stat2;
    try {
      stat2 = await (typeof fsOps.lstatAfter === 'function' ? fsOps.lstatAfter(candidatePath) : fsOps.lstat(candidatePath));
    } catch {
      return fail('unavailable', 'file_missing_on_disk');
    }
    if (!stat2 || stat2.isSymbolicLink?.() === true || stat2.isReparsePoint === true || stat2.isFile?.() !== true) {
      return fail('unavailable', 'symlink_or_reparse_point');
    }
    if (!sameStatIdentity(stat1, stat2)) {
      return fail('unavailable', 'stat_identity_changed');
    }

    const verified = {
      ...base,
      file: 'verified',
      verifiedPath: targetParsed.normalized,
      executableRisk: false,
      failureReason: undefined,
      bytesReceived: Number.isFinite(stat2.size) ? stat2.size : base.bytesReceived,
    };
    verified.uiProjection = computeUiProjection(verified);
    return verified;
  }

  async function verifyLocalDownloadFile(record, fsOps, expectedDir, options = {}) {
    const delays = Array.isArray(options?.retryDelaysMs)
      ? options.retryDelaysMs.filter(ms => typeof ms === 'number' && Number.isFinite(ms) && ms >= 0).slice(0, 8)
      : VERIFY_RETRY_DELAYS_MS;
    const waitMs = typeof options?.sleep === 'function'
      ? options.sleep
      : (typeof setTimeout === 'function'
        ? (ms => new Promise(resolve => setTimeout(resolve, ms)))
        : (() => Promise.resolve()));

    let last = await verifyLocalDownloadFileOnce(record, fsOps, expectedDir);
    if (last.file === 'verified' || !TRANSIENT_VERIFY_FAILURE_SET.has(last.failureReason)) {
      return last;
    }
    for (let i = 0; i < delays.length; i++) {
      await waitMs(delays[i]);
      last = await verifyLocalDownloadFileOnce(record, fsOps, expectedDir);
      if (last.file === 'verified' || !TRANSIENT_VERIFY_FAILURE_SET.has(last.failureReason)) {
        return last;
      }
    }
    return last;
  }

  const DEFAULT_MAX_RECORDS = 256;
  const DEFAULT_RECORD_TTL_MS = 4 * 60 * 60 * 1000;

  function createDownloadTracker(options = {}) {
    const now = typeof options.now === 'function' ? options.now : () => Date.now();
    const maxRecords = Number.isInteger(options.maxRecords) && options.maxRecords > 0
      ? options.maxRecords
      : DEFAULT_MAX_RECORDS;
    const recordTtlMs = Number.isFinite(options.recordTtlMs) && options.recordTtlMs > 0
      ? options.recordTtlMs
      : DEFAULT_RECORD_TTL_MS;
    const recordsById = new Map();
    const byCdpGuid = new Map();
    const byChromeId = new Map();

    function deleteRecord(recordId) {
      const rec = recordsById.get(recordId);
      if (!rec) return false;
      recordsById.delete(recordId);
      if (rec.cdpGuid !== undefined && byCdpGuid.get(rec.cdpGuid) === recordId) {
        byCdpGuid.delete(rec.cdpGuid);
      }
      if (Number.isInteger(rec.chromeDownloadId) && byChromeId.get(rec.chromeDownloadId) === recordId) {
        byChromeId.delete(rec.chromeDownloadId);
      }
      return true;
    }

    function prune(nowMs = now()) {
      for (const [recordId, rec] of [...recordsById.entries()]) {
        const ts = Number.isFinite(rec.updatedAt) ? rec.updatedAt : (rec.startedAt ?? 0);
        if (rec.tracking !== 'active' && (nowMs - ts) >= recordTtlMs) {
          deleteRecord(recordId);
        }
      }
      if (recordsById.size > maxRecords) {
        for (const [recordId, rec] of [...recordsById.entries()]) {
          if (recordsById.size <= maxRecords) break;
          if (rec.tracking !== 'active') deleteRecord(recordId);
        }
      }
      while (recordsById.size > maxRecords) {
        const oldest = recordsById.keys().next().value;
        if (oldest === undefined) break;
        deleteRecord(oldest);
      }
      // Reconcile index maps against recordsById to prevent any dangling references.
      for (const [guid, id] of [...byCdpGuid.entries()]) {
        if (!recordsById.has(id)) byCdpGuid.delete(guid);
      }
      for (const [cid, id] of [...byChromeId.entries()]) {
        if (!recordsById.has(id)) byChromeId.delete(cid);
      }
    }

    function snapshot(rec) {
      return { ...rec };
    }

    function normalizeOwnerSessionId(raw) {
      return typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 128) : undefined;
    }

    function registerCdpDownload({ taskId, tabId, cdpGuid, suggestedFilename, totalBytes, attribution, hostSessionId } = {}) {
      if (typeof taskId !== 'string' || !taskId.trim()) {
        throw new Error('INVALID_DOWNLOAD_RECORD: taskId is required.');
      }
      if (typeof cdpGuid !== 'string' || !cdpGuid.trim() || cdpGuid.length > 100) {
        throw new Error('INVALID_DOWNLOAD_RECORD: valid cdpGuid is required.');
      }
      const nowMs = now();
      prune(nowMs);
      if (byCdpGuid.has(cdpGuid)) {
        throw new Error('DUPLICATE_CDP_GUID: cdpGuid is already tracked.');
      }
      const cleanAttribution = (attribution === 'same_origin_link' || attribution === 'script_or_redirect')
        ? attribution
        : undefined;
      const ownerSid = normalizeOwnerSessionId(hostSessionId);
      const record = {
        recordId: makeRecordId(),
        taskId: taskId.trim(),
        tabId: Number.isInteger(tabId) ? tabId : undefined,
        ...(ownerSid ? { hostSessionId: ownerSid } : {}),
        source: 'cdp',
        cdpGuid,
        chromeDownloadId: undefined,
        suggestedFilename: typeof suggestedFilename === 'string' ? suggestedFilename : undefined,
        ...(cleanAttribution ? { attribution: cleanAttribution } : {}),
        transfer: 'started',
        tracking: 'active',
        file: 'unverified',
        uiProjection: 'started',
        failureReason: undefined,
        verifiedPath: undefined,
        bytesReceived: 0,
        totalBytes: Number.isFinite(totalBytes) ? totalBytes : undefined,
        executableRisk: hasExecutableExtension(suggestedFilename),
        startedAt: nowMs,
        updatedAt: nowMs,
      };
      record.uiProjection = computeUiProjection(record);
      recordsById.set(record.recordId, record);
      byCdpGuid.set(cdpGuid, record.recordId);
      if (recordsById.size > maxRecords) prune(nowMs);
      return snapshot(record);
    }

    function registerAuthorizedDownload({ taskId, tabId, chromeDownloadId, suggestedFilename, totalBytes, hostSessionId } = {}) {
      if (typeof taskId !== 'string' || !taskId.trim()) {
        throw new Error('INVALID_DOWNLOAD_RECORD: taskId is required.');
      }
      if (!Number.isInteger(chromeDownloadId) || chromeDownloadId <= 0) {
        throw new Error('INVALID_DOWNLOAD_RECORD: numeric chromeDownloadId is required.');
      }
      const nowMs = now();
      prune(nowMs);
      if (byChromeId.has(chromeDownloadId)) {
        throw new Error('DUPLICATE_CHROME_DOWNLOAD_ID: chromeDownloadId is already tracked.');
      }
      const ownerSid = normalizeOwnerSessionId(hostSessionId);
      const record = {
        recordId: makeRecordId(),
        taskId: taskId.trim(),
        tabId: Number.isInteger(tabId) ? tabId : undefined,
        ...(ownerSid ? { hostSessionId: ownerSid } : {}),
        source: 'extension',
        cdpGuid: undefined,
        chromeDownloadId,
        suggestedFilename: typeof suggestedFilename === 'string' ? suggestedFilename : undefined,
        transfer: 'started',
        tracking: 'active',
        file: 'unverified',
        uiProjection: 'started',
        failureReason: undefined,
        verifiedPath: undefined,
        bytesReceived: 0,
        totalBytes: Number.isFinite(totalBytes) ? totalBytes : undefined,
        executableRisk: hasExecutableExtension(suggestedFilename),
        startedAt: nowMs,
        updatedAt: nowMs,
      };
      record.uiProjection = computeUiProjection(record);
      recordsById.set(record.recordId, record);
      byChromeId.set(chromeDownloadId, record.recordId);
      if (recordsById.size > maxRecords) prune(nowMs);
      return snapshot(record);
    }

    // Explicitly refuses heuristic stitching of global chrome.downloads.onCreated events.
    function onGlobalDownloadCreated(item) {
      if (item && Number.isInteger(item.id) && byChromeId.has(item.id)) {
        const rec = recordsById.get(byChromeId.get(item.id));
        if (typeof item.filename === 'string' && item.filename) {
          rec.filename = item.filename;
          rec.executableRisk = hasExecutableExtension(item.filename);
        }
        return { matched: true, ignored: false, record: snapshot(rec) };
      }
      return { matched: false, ignored: true, reason: 'uncorrelated_global_download' };
    }

    function updateCdpProgress({ cdpGuid, tabId, state, bytesReceived, totalBytes, failureReason } = {}) {
      if (typeof cdpGuid !== 'string' || !byCdpGuid.has(cdpGuid)) return null;
      const rec = recordsById.get(byCdpGuid.get(cdpGuid));
      if (!rec) return null;
      if (tabId !== undefined && rec.tabId !== undefined && rec.tabId !== tabId) return null;
      if (rec.tracking !== 'active') return snapshot(rec);

      if (Number.isFinite(bytesReceived) && bytesReceived >= 0) rec.bytesReceived = bytesReceived;
      if (Number.isFinite(totalBytes) && totalBytes >= 0) rec.totalBytes = totalBytes;

      if (state === 'inProgress' || state === 'started') {
        rec.transfer = 'started';
      } else if (state === 'completed' || state === 'complete') {
        rec.transfer = 'completed';
        rec.tracking = 'ended';
      } else if (state === 'canceled') {
        rec.transfer = 'canceled';
        rec.tracking = 'ended';
        rec.failureReason = failureReason ?? 'user_canceled';
      } else if (state === 'interrupted') {
        rec.transfer = 'interrupted';
        rec.tracking = 'ended';
        rec.failureReason = failureReason ?? 'download_interrupted';
      }
      rec.updatedAt = now();
      rec.uiProjection = computeUiProjection(rec);
      return snapshot(rec);
    }

    function updateChromeDownload(delta) {
      if (!delta || !Number.isInteger(delta.id) || !byChromeId.has(delta.id)) return null;
      const rec = recordsById.get(byChromeId.get(delta.id));
      if (!rec) return null;

      const filename = typeof delta.filename === 'string' ? delta.filename : delta.filename?.current;
      if (typeof filename === 'string' && filename) {
        rec.filename = filename;
        rec.executableRisk = hasExecutableExtension(filename);
      }
      const bytesReceived = typeof delta.bytesReceived === 'number' ? delta.bytesReceived : delta.bytesReceived?.current;
      if (Number.isFinite(bytesReceived) && bytesReceived >= 0) rec.bytesReceived = bytesReceived;
      const totalBytes = typeof delta.totalBytes === 'number' ? delta.totalBytes : delta.totalBytes?.current;
      if (Number.isFinite(totalBytes) && totalBytes >= 0) rec.totalBytes = totalBytes;

      const state = typeof delta.state === 'string' ? delta.state : delta.state?.current;
      const error = typeof delta.error === 'string' ? delta.error : delta.error?.current;
      if (state === 'complete' || state === 'completed') {
        rec.transfer = 'completed';
        rec.tracking = 'ended';
      } else if (state === 'interrupted') {
        const isCanceled = error === 'USER_CANCELED';
        rec.transfer = isCanceled ? 'canceled' : 'interrupted';
        rec.tracking = 'ended';
        rec.failureReason = isCanceled ? 'user_canceled' : (error || 'download_interrupted');
      } else if (state === 'in_progress') {
        rec.transfer = 'started';
      }
      rec.updatedAt = now();
      rec.uiProjection = computeUiProjection(rec);
      return snapshot(rec);
    }

    function onDebuggerDetached(tabId, reason = 'requested') {
      const nowMs = now();
      const endedRecords = [];
      const continuingRecords = [];
      for (const rec of recordsById.values()) {
        if (rec.tabId !== tabId) continue;
        // Explicit chromeDownloadId downloads are independent of debugger attachment.
        if (Number.isInteger(rec.chromeDownloadId)) {
          if (rec.tracking === 'active') continuingRecords.push(snapshot(rec));
          continue;
        }
        // CDP-backed in-flight downloads end tracking without marking transfer failed.
        if (rec.transfer === 'started' && rec.tracking === 'active') {
          rec.tracking = 'ended';
          rec.updatedAt = nowMs;
          rec.failureReason = reason === 'revoked' ? 'permission_revoked' : 'debugger_detached';
          rec.uiProjection = computeUiProjection(rec);
          endedRecords.push(snapshot(rec));
        }
      }
      prune(nowMs);
      return { tabId, reason, endedRecords, continuingRecords };
    }

    async function verifyRecord(recordId, fsOps, expectedDir, options = {}) {
      const rec = recordsById.get(recordId);
      if (!rec) return null;
      const updated = await verifyLocalDownloadFile(rec, fsOps, expectedDir, options);
      updated.updatedAt = now();
      recordsById.set(recordId, updated);
      return snapshot(updated);
    }

    function getRecord(recordId) {
      const rec = recordsById.get(recordId);
      return rec ? snapshot(rec) : null;
    }

    function listRecords(filter = {}) {
      prune(now());
      const out = [];
      for (const rec of recordsById.values()) {
        if (filter.taskId !== undefined && rec.taskId !== filter.taskId) continue;
        if (filter.tabId !== undefined && rec.tabId !== filter.tabId) continue;
        out.push(snapshot(rec));
      }
      return out;
    }

    function getStats() {
      return {
        recordsById: recordsById.size,
        byCdpGuid: byCdpGuid.size,
        byChromeId: byChromeId.size,
      };
    }

    return Object.freeze({
      registerCdpDownload,
      registerAuthorizedDownload,
      onGlobalDownloadCreated,
      updateCdpProgress,
      updateChromeDownload,
      onDebuggerDetached,
      verifyRecord,
      getRecord,
      listRecords,
      prune,
      getStats,
    });
  }

  const defaultTracker = createDownloadTracker();

  return Object.freeze({
    TRANSFER_STATES,
    TRACKING_STATES,
    FILE_STATES,
    UI_PROJECTIONS,
    TEMP_EXTENSIONS,
    VERIFY_RETRY_DELAYS_MS,
    TRANSIENT_VERIFY_FAILURE_REASONS,
    EXECUTABLE_EXTENSIONS,
    computeUiProjection,
    verifyLocalDownloadFile,
    createDownloadTracker,
    registerCdpDownload: (...args) => defaultTracker.registerCdpDownload(...args),
    registerAuthorizedDownload: (...args) => defaultTracker.registerAuthorizedDownload(...args),
    onGlobalDownloadCreated: (...args) => defaultTracker.onGlobalDownloadCreated(...args),
    updateCdpProgress: (...args) => defaultTracker.updateCdpProgress(...args),
    updateChromeDownload: (...args) => defaultTracker.updateChromeDownload(...args),
    onDebuggerDetached: (...args) => defaultTracker.onDebuggerDetached(...args),
    verifyRecord: (...args) => defaultTracker.verifyRecord(...args),
    getRecord: (...args) => defaultTracker.getRecord(...args),
    listRecords: (...args) => defaultTracker.listRecords(...args),
    prune: (...args) => defaultTracker.prune(...args),
    getStats: (...args) => defaultTracker.getStats(...args),
  });
})();
