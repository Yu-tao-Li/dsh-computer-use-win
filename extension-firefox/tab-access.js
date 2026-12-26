// A desktop command cannot grant itself access to an existing browser tab.
// The toolbar popup or companion side panel approves the request the user saw,
// bound to exact origin + hostSessionId + revokeEpoch. Demonstration recording
// consent is completely separate from normal tab control consent.
// Tab-group membership is strictly visual and NEVER acts as an auth credential.
globalThis.dshTabAccess = (() => {
  const MAX_BORROW_TABS = 20;
  const MAX_ORIGIN_GRANTS = 64;
  const MAX_ORIGIN_ATTACHED = 256;
  const MAX_DOC_EPOCHS = 512;
  const MAX_PENDING = 128;
  const MAX_BORROW_PENDING = 64;
  const MAX_OWNED_RESTRICTED = 256;
  const owned = new Map();           // tabId -> hostSessionId
  const ownedRestricted = new Map(); // tabId -> hostSessionId (restricted-page close-only tracking)
  const granted = new Map();         // tabId -> { origin, hostSessionId, taskId, access, allowDownload, docEpoch, revokeEpoch, expiresAt, source }
  const borrowed = new Map();        // tabId -> { origin, hostSessionId, taskId, access, allowDownload, docEpoch, revokeEpoch, expiresAt, originalWindowId, originalIndex, originalGroupId, originalPinned }
  const originGrants = new Map();    // "${hostSessionId}\0${origin}" -> { origin, hostSessionId, access, allowDownload, expiresAt, source } (in-memory only, never persisted across disconnect/SW restart)
  const originAttached = new Map();  // tabId -> { origin, hostSessionId } (tracks tabs attached via originGrants for immediate cross-origin/expiry/revoke detach)
  const pending = new Map();         // tabId -> { origin, hostSessionId, requestId, expires }
  const borrowPending = new Map();   // requestId -> { requestId, hostSessionId, taskId, items, expires }
  const inFlightBorrowWatchers = new Set(); // active approveTabBorrow candidate watchers
  const docEpochs = new Map();       // tabId -> monotonic document epoch
  // Separate demonstration-recording consent (never implies normal tab control).
  const recordGranted = new Map();   // tabId -> { origin, epoch, recordingId }
  const recordPending = new Map();   // tabId -> { origin, requestId, expires, recordingId }
  const popup = chrome.runtime.getURL('popup.html');
  const panel = chrome.runtime.getURL('library.html');
  const requestLifetime = 5 * 60 * 1000;
  const leaseLifetime = 30 * 60 * 1000;
  let epoch = 0;
  let canceledByUserLock = false;
  let revoke = () => {};
  let revokeRecordCb = () => {};

  const getSessionStore = () => globalThis.dshSessionStore ?? null;
  const getAccessPolicy = () => globalThis.dshAccessPolicy ?? null;
  const getTabGroups = () => globalThis.dshTaskTabGroups ?? null;
  const normalizeSessionId = raw => (typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 128) : 'default');
  function capMap(map, maxEntries) {
    while (map.size > maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  const getDocEpoch = tabId => docEpochs.get(tabId) ?? 0;
  const bumpDocEpoch = tabId => {
    const next = (docEpochs.get(tabId) ?? 0) + 1;
    docEpochs.delete(tabId);
    docEpochs.set(tabId, next);
    capMap(docEpochs, MAX_DOC_EPOCHS);
    return next;
  };
  const syncDocEpoch = (tabId, minEpoch) => {
    if (!Number.isInteger(tabId) || !Number.isInteger(minEpoch) || minEpoch < 0) return getDocEpoch(tabId);
    const cur = docEpochs.get(tabId) ?? 0;
    const next = Math.max(cur, minEpoch);
    docEpochs.delete(tabId);
    docEpochs.set(tabId, next);
    capMap(docEpochs, MAX_DOC_EPOCHS);
    return next;
  };

  function notify() {
    chrome.runtime.sendMessage({ type: 'changed' }).catch(() => {});
  }

  function site(url) {
    try {
      const target = new URL(url);
      if (target.protocol !== 'http:' && target.protocol !== 'https:') return null;
      if (target.username || target.password) return null;
      if (target.hostname === 'chromewebstore.google.com' ||
          (target.hostname === 'chrome.google.com' && target.pathname.startsWith('/webstore')) ||
          (target.hostname === 'microsoftedge.microsoft.com' && target.pathname.startsWith('/addons'))) return null;
      return target.origin;
    } catch { return null; }
  }

  function issued(tab) {
    const origin = site(tab.url);
    // Chrome can announce a navigation before the displayed document changes.
    if (!origin || tab.incognito || (tab.pendingUrl && site(tab.pendingUrl) !== origin)) return null;
    return origin;
  }

  function clearRecord(tabId) {
    const had = recordGranted.has(tabId) || recordPending.has(tabId);
    recordGranted.delete(tabId);
    recordPending.delete(tabId);
    return had;
  }

  function taintInFlightBorrows(tabId) {
    for (const watcher of inFlightBorrowWatchers) {
      if (watcher.tabIds.has(tabId)) watcher.tainted = true;
    }
  }

  function closed(tabId) {
    taintInFlightBorrows(tabId);
    owned.delete(tabId);
    ownedRestricted.delete(tabId);
    granted.delete(tabId);
    borrowed.delete(tabId);
    originAttached.delete(tabId);
    pending.delete(tabId);
    docEpochs.delete(tabId);
    clearRecord(tabId);
  }

  function originGrantKey(hostSessionId, origin) {
    return `${normalizeSessionId(hostSessionId)}\0${origin}`;
  }

  function isOriginGrantAllowedForSession(hostSessionId) {
    const policy = getAccessPolicy();
    if (!policy || typeof policy.getEffectiveMode !== 'function') return true;
    return policy.getEffectiveMode(normalizeSessionId(hostSessionId)) !== 'strict';
  }

  function hasIndependentTabAuth(tabId, hostSessionId, origin, now = Date.now()) {
    if (owned.has(tabId) && owned.get(tabId) === hostSessionId) return true;
    const b = borrowed.get(tabId);
    if (b && b.hostSessionId === hostSessionId && b.expiresAt > now && (!origin || b.origin === origin)) return true;
    const g = granted.get(tabId);
    if (g && g.hostSessionId === hostSessionId && g.expiresAt > now && (!origin || g.origin === origin)) return true;
    return false;
  }

  function pruneExpiredOriginGrants(now = Date.now()) {
    let removedGrant = false;
    for (const [k, entry] of [...originGrants.entries()]) {
      if (!entry || entry.expiresAt <= now || !isOriginGrantAllowedForSession(entry.hostSessionId)) {
        originGrants.delete(k);
        removedGrant = true;
      }
    }
    const detachedTabIds = [];
    let removedAttachment = false;
    for (const [tabId, oa] of [...originAttached.entries()]) {
      if (!oa || !originGrants.has(originGrantKey(oa.hostSessionId, oa.origin))) {
        originAttached.delete(tabId);
        removedAttachment = true;
        if (oa && !hasIndependentTabAuth(tabId, oa.hostSessionId, oa.origin, now)) {
          detachedTabIds.push(tabId);
        }
      }
    }
    if (removedGrant || removedAttachment) {
      epoch++;
      for (const tabId of detachedTabIds) revoke(tabId);
      notify();
    }
    return { removedGrant, detachedTabIds };
  }

  // Strictly read-only foreign session conflict check (never mutates maps or bumps epoch).
  function findForeignSessionConflict(tabId, sid, origin, now = Date.now()) {
    if (owned.has(tabId) && owned.get(tabId) !== sid) return 'TAB_LEASED_BY_OTHER_SESSION';
    if (ownedRestricted.has(tabId) && ownedRestricted.get(tabId) !== sid) return 'TAB_LEASED_BY_OTHER_SESSION';
    const existingBorrow = borrowed.get(tabId);
    if (existingBorrow && existingBorrow.expiresAt > now && existingBorrow.origin === origin && existingBorrow.hostSessionId !== sid) {
      return 'TAB_LEASED_BY_OTHER_SESSION';
    }
    const existingGrant = granted.get(tabId);
    if (existingGrant && existingGrant.expiresAt > now && existingGrant.origin === origin && existingGrant.hostSessionId !== sid) {
      return 'TAB_LEASED_BY_OTHER_SESSION';
    }
    const existingOriginAttach = originAttached.get(tabId);
    if (existingOriginAttach && existingOriginAttach.origin === origin && existingOriginAttach.hostSessionId !== sid) {
      const og = originGrants.get(originGrantKey(existingOriginAttach.hostSessionId, origin));
      if (og && og.expiresAt > now && isOriginGrantAllowedForSession(og.hostSessionId)) {
        return 'TAB_LEASED_BY_OTHER_SESSION';
      }
    }
    const store = getSessionStore();
    if (store && typeof store.listLeases === 'function') {
      const persistedForTab = store.listLeases({ tabId }) ?? [];
      const foreignLease = persistedForTab.find(item =>
        item && item.hostSessionId !== sid && item.topOrigin === origin && item.expiresAt > now,
      );
      if (foreignLease) return 'TAB_LEASED_BY_OTHER_SESSION';
    }
    return null;
  }

  function listOriginGrants(hostSessionId) {
    const now = Date.now();
    pruneExpiredOriginGrants(now);
    const sid = hostSessionId !== undefined ? normalizeSessionId(hostSessionId) : undefined;
    const out = [];
    for (const entry of originGrants.values()) {
      if (entry.expiresAt <= now) continue;
      if (sid !== undefined && entry.hostSessionId !== sid) continue;
      out.push({
        origin: entry.origin,
        hostSessionId: entry.hostSessionId,
        access: entry.access,
        allowDownload: Boolean(entry.allowDownload),
        expiresAt: entry.expiresAt,
        source: entry.source,
      });
    }
    return out;
  }

  function revokeOriginGrant({ origin, hostSessionId } = {}) {
    const targetOrigin = typeof origin === 'string' && origin.trim() ? site(origin.trim()) : undefined;
    if (origin !== undefined && !targetOrigin) return { revoked: false, detachedTabIds: [], revokedSessions: [] };
    const sid = (typeof hostSessionId === 'string' && hostSessionId.trim())
      ? normalizeSessionId(hostSessionId)
      : undefined;
    const now = Date.now();
    const revokedSessionSet = new Set();
    let removed = false;
    for (const [k, entry] of [...originGrants.entries()]) {
      if (targetOrigin !== undefined && entry.origin !== targetOrigin) continue;
      if (sid !== undefined && entry.hostSessionId !== sid) continue;
      originGrants.delete(k);
      revokedSessionSet.add(entry.hostSessionId);
      removed = true;
    }
    const detachedTabIds = [];
    let removedAttachment = false;
    for (const [tabId, oa] of [...originAttached.entries()]) {
      if (targetOrigin !== undefined && oa.origin !== targetOrigin) continue;
      if (sid !== undefined && oa.hostSessionId !== sid) continue;
      originAttached.delete(tabId);
      removedAttachment = true;
      if (!hasIndependentTabAuth(tabId, oa.hostSessionId, oa.origin, now)) {
        detachedTabIds.push(tabId);
      }
    }
    if (removed || removedAttachment) {
      epoch++;
      for (const tabId of detachedTabIds) revoke(tabId);
      notify();
    }
    return { revoked: removed, detachedTabIds, revokedSessions: [...revokedSessionSet] };
  }

  function isOwnedTab(tabId, hostSessionId) {
    if (!owned.has(tabId)) return false;
    if (hostSessionId === undefined) return true;
    return owned.get(tabId) === normalizeSessionId(hostSessionId);
  }

  function isClosableOwnedTab(tabId, hostSessionId) {
    if (isOwnedTab(tabId, hostSessionId)) return true;
    if (!ownedRestricted.has(tabId)) return false;
    if (hostSessionId === undefined) return true;
    return ownedRestricted.get(tabId) === normalizeSessionId(hostSessionId);
  }

  function ownedTabReady(tab, hostSessionId) {
    if (!isOwnedTab(tab.id, hostSessionId)) return false;
    if (issued(tab)) return true;
    return !tab.incognito && tab.url === 'about:blank' &&
      (!tab.pendingUrl || tab.pendingUrl === 'about:blank');
  }

  function persistLeaseAsync(lease) {
    const store = getSessionStore();
    if (!store || typeof store.upsertLease !== 'function') return;
    const revokeEpoch = typeof store.getRevokeEpoch === 'function'
      ? store.getRevokeEpoch({ hostSessionId: lease.hostSessionId, taskId: lease.taskId, tabId: lease.tabId })
      : 0;
    void store.upsertLease({ ...lease, revokeEpoch }, { writeEpoch: revokeEpoch }).catch(() => {});
  }

  function pruneExpiredPending() {
    const now = Date.now();
    for (const [id, entry] of pending.entries()) {
      if (entry.expires <= now) pending.delete(id);
    }
    for (const [reqId, entry] of borrowPending.entries()) {
      if (entry.expires <= now) borrowPending.delete(reqId);
    }
  }

  async function requireTab(tabId, opts = {}) {
    if (canceledByUserLock) {
      const err = new Error('USER_CANCELED_LOCKED: User canceled debugging in this browser; re-enable explicitly in the extension.');
      err.code = 'USER_CANCELED_LOCKED';
      throw err;
    }
    const generation = epoch;
    const hostSessionId = normalizeSessionId(opts?.hostSessionId);
    const isWrite = Boolean(opts?.isWrite);
    const isDownload = Boolean(opts?.isDownload);
    const tab = (opts?.tab && typeof opts.tab === 'object' && opts.tab.id === tabId)
      ? opts.tab
      : await chrome.tabs.get(tabId);
    if (generation !== epoch) throw new Error('Browser access changed. Start a new request.');
    const tabUrl = tab.pendingUrl || tab.url || '';
    const origin = issued(tab);
    const currentDocEpoch = getDocEpoch(tabId);
    if (ownedTabReady(tab, hostSessionId)) {
      return { grantedBy: 'owned', hostSessionId, access: 'read_write', allowDownload: true, docEpoch: currentDocEpoch, currentDocEpoch, origin, tabUrl, tab };
    }
    if ((owned.has(tabId) && owned.get(tabId) !== hostSessionId) ||
        (ownedRestricted.has(tabId) && ownedRestricted.get(tabId) !== hostSessionId)) {
      const err = new Error('TAB_LEASED_BY_OTHER_SESSION: Tab belongs to another client session.');
      err.code = 'TAB_LEASED_BY_OTHER_SESSION';
      throw err;
    }
    if (!origin) throw new Error('The client cannot operate this browser page.');

    const now = Date.now();
    let docEpochMismatch = false;
    const borrow = borrowed.get(tabId);
    if (borrow) {
      if (borrow.expiresAt <= now || borrow.origin !== origin) {
        borrowed.delete(tabId);
      } else if (borrow.hostSessionId !== hostSessionId) {
        const err = new Error('TAB_LEASED_BY_OTHER_SESSION: Tab is borrowed by another client session.');
        err.code = 'TAB_LEASED_BY_OTHER_SESSION';
        throw err;
      } else if (isDownload && borrow.access !== 'read_write' && borrow.allowDownload !== true) {
        const err = new Error('DOWNLOAD_FORBIDDEN_ON_READ_ONLY_LEASE: Authorized downloads require read_write or explicit allowDownload lease.');
        err.code = 'DOWNLOAD_FORBIDDEN_ON_READ_ONLY_LEASE';
        throw err;
      } else if (isWrite && borrow.access !== 'read_write') {
        const err = new Error('TAB_READ_ONLY_BORROW: Tab is borrowed read-only; write operations require read_write access.');
        err.code = 'TAB_READ_ONLY_BORROW';
        throw err;
      } else if (borrow.docEpoch !== currentDocEpoch) {
        if (borrow.access === 'read_write' || isWrite || isDownload || opts?.strictDocEpoch === true) {
          borrowed.delete(tabId);
          docEpochMismatch = true;
          const store = getSessionStore();
          if (store && typeof store.revokeAndBumpEpoch === 'function') {
            void store.revokeAndBumpEpoch({ hostSessionId, taskId: borrow.taskId, tabId }).catch(() => {});
          }
        } else {
          // Same-origin read_only borrow may renew read-only across same-origin navigation.
          return {
            grantedBy: 'task_borrow',
            hostSessionId,
            taskId: borrow.taskId,
            access: 'read_only',
            allowDownload: false,
            docEpoch: borrow.docEpoch,
            currentDocEpoch,
            sameOriginRenewed: true,
            origin,
            tabUrl,
            tab,
          };
        }
      } else {
        return {
          grantedBy: 'task_borrow',
          hostSessionId,
          taskId: borrow.taskId,
          access: borrow.access,
          allowDownload: Boolean(borrow.allowDownload),
          docEpoch: borrow.docEpoch,
          currentDocEpoch,
          origin,
          tabUrl,
          tab,
        };
      }
    }

    const grant = granted.get(tabId);
    if (grant) {
      if (grant.expiresAt <= now || grant.origin !== origin) {
        granted.delete(tabId);
      } else if (grant.hostSessionId !== hostSessionId) {
        const err = new Error('TAB_LEASED_BY_OTHER_SESSION: Tab is authorized for another client session.');
        err.code = 'TAB_LEASED_BY_OTHER_SESSION';
        throw err;
      } else if (isDownload && grant.access !== 'read_write' && grant.allowDownload !== true) {
        const err = new Error('DOWNLOAD_FORBIDDEN_ON_READ_ONLY_LEASE: Authorized downloads require read_write or explicit allowDownload lease.');
        err.code = 'DOWNLOAD_FORBIDDEN_ON_READ_ONLY_LEASE';
        throw err;
      } else if (isWrite && grant.access !== 'read_write') {
        const err = new Error('TAB_READ_ONLY_BORROW: Tab grant is read-only; write operations require read_write access.');
        err.code = 'TAB_READ_ONLY_BORROW';
        throw err;
      } else if (grant.docEpoch !== undefined && grant.docEpoch !== currentDocEpoch && opts?.legacyDocGrantCompat !== true) {
        if (grant.access === 'read_write' || isWrite || isDownload || opts?.strictDocEpoch === true) {
          granted.delete(tabId);
          const store = getSessionStore();
          if (store && typeof store.revokeAndBumpEpoch === 'function') {
            void store.revokeAndBumpEpoch({ hostSessionId, taskId: grant.taskId, tabId }).catch(() => {});
          }
          const activeOriginGrant = originGrants.get(originGrantKey(hostSessionId, origin));
          const coveredByOriginGrant = grant.access === 'read_write' &&
            opts?.strictDocEpoch !== true &&
            Boolean(activeOriginGrant && activeOriginGrant.expiresAt > now && isOriginGrantAllowedForSession(hostSessionId));
          if (!coveredByOriginGrant) {
            docEpochMismatch = true;
          }
        } else {
          return {
            grantedBy: 'tab_grant',
            hostSessionId,
            taskId: grant.taskId,
            access: 'read_only',
            allowDownload: false,
            docEpoch: grant.docEpoch,
            currentDocEpoch,
            sameOriginRenewed: true,
            origin,
            tabUrl,
            tab,
          };
        }
      } else {
        return {
          grantedBy: 'tab_grant',
          hostSessionId,
          taskId: grant.taskId,
          access: grant.access,
          allowDownload: Boolean(grant.allowDownload),
          docEpoch: grant.docEpoch,
          currentDocEpoch,
          origin,
          tabUrl,
          tab,
        };
      }
    }

    // Prevent another hostSessionId from hijacking a tab whose persisted lease belongs to
    // an unreconciled session after a Service Worker restart.
    const store = getSessionStore();
    if (store && typeof store.listLeases === 'function') {
      const persistedForTab = store.listLeases({ tabId }) ?? [];
      const foreignLease = persistedForTab.find(item =>
        item && item.hostSessionId !== hostSessionId && item.topOrigin === origin && item.expiresAt > now,
      );
      if (foreignLease) {
        const err = new Error('TAB_LEASED_BY_OTHER_SESSION: Tab is leased by another client session.');
        err.code = 'TAB_LEASED_BY_OTHER_SESSION';
        throw err;
      }
    }

    // Explicit same-origin session lease (user clicked "Allow this site (session)" in popup/panel).
    // Bound strictly to exact origin + hostSessionId + TTL (in-memory only, never persisted across
    // disconnect or SW restart, never makes user tabs closable, never bypasses high-risk guards,
    // never authorizes subframes or cross-origin targets, never escalates read_only borrows).
    pruneExpiredOriginGrants(now);
    const existingOriginAttach = originAttached.get(tabId);
    if (existingOriginAttach) {
      if (existingOriginAttach.origin !== origin || !originGrants.has(originGrantKey(existingOriginAttach.hostSessionId, origin))) {
        originAttached.delete(tabId);
      } else if (existingOriginAttach.hostSessionId !== hostSessionId) {
        const err = new Error('TAB_LEASED_BY_OTHER_SESSION: Tab is leased by another client session.');
        err.code = 'TAB_LEASED_BY_OTHER_SESSION';
        throw err;
      }
    }
    const originGrant = originGrants.get(originGrantKey(hostSessionId, origin));
    if (!docEpochMismatch && originGrant && originGrant.expiresAt > now && isOriginGrantAllowedForSession(hostSessionId)) {
      if (opts?.isCrossOrigin === true || opts?.isSubframe === true) {
        const err = new Error('ORIGIN_GRANT_SUBFRAME_FORBIDDEN: Same-origin site session grants do not authorize cross-origin or subframe targets.');
        err.code = 'ORIGIN_GRANT_SUBFRAME_FORBIDDEN';
        throw err;
      }
      if (isDownload && originGrant.access !== 'read_write' && originGrant.allowDownload !== true) {
        const err = new Error('DOWNLOAD_FORBIDDEN_ON_READ_ONLY_LEASE: Authorized downloads require read_write or explicit allowDownload lease.');
        err.code = 'DOWNLOAD_FORBIDDEN_ON_READ_ONLY_LEASE';
        throw err;
      }
      if ((opts?.trackOriginAttachment === true || opts?.checkOriginAttachCap === true) &&
          !originAttached.has(tabId) &&
          originAttached.size >= MAX_ORIGIN_ATTACHED) {
        const err = new Error('ORIGIN_ATTACHED_CAP_REACHED: Maximum active tabs attached via site session grants reached.');
        err.code = 'ORIGIN_ATTACHED_CAP_REACHED';
        throw err;
      }
      if (opts?.trackOriginAttachment === true) {
        originAttached.delete(tabId);
        originAttached.set(tabId, { origin, hostSessionId });
      }
      return {
        grantedBy: 'origin_session_grant',
        hostSessionId,
        taskId: 'origin-grant',
        access: originGrant.access,
        allowDownload: Boolean(originGrant.allowDownload),
        docEpoch: currentDocEpoch,
        currentDocEpoch,
        sameOriginRenewed: true,
        origin,
        tabUrl,
        tab,
      };
    }

    // Trusted-sites tier: exact HTTPS origin only, reduces low-risk read prompts only,
    // never bypasses high-risk Class A/B guards, downloads, or cross-origin/subframe transitions.
    const policy = getAccessPolicy();
    if (policy &&
        typeof policy.getEffectiveMode === 'function' &&
        typeof policy.isOriginTrusted === 'function' &&
        policy.getEffectiveMode(hostSessionId) === 'trusted_sites' &&
        policy.isOriginTrusted(origin)) {
      if (isDownload) {
        const err = new Error('DOWNLOAD_FORBIDDEN_ON_READ_ONLY_LEASE: Trusted-sites tier is read-only and cannot authorize downloads.');
        err.code = 'DOWNLOAD_FORBIDDEN_ON_READ_ONLY_LEASE';
        throw err;
      }
      if (!isWrite && !opts?.isCrossOrigin && !opts?.isSubframe) {
        return { grantedBy: 'trusted_site', hostSessionId, access: 'read_only', allowDownload: false, docEpoch: currentDocEpoch, currentDocEpoch, origin, tabUrl, tab };
      }
    }

    const entry = pending.get(tabId);
    if (!entry || entry.origin !== origin || entry.hostSessionId !== hostSessionId || entry.expires <= now) {
      pending.delete(tabId);
      pending.set(tabId, { origin, hostSessionId, requestId: crypto.randomUUID(), expires: now + requestLifetime });
      capMap(pending, MAX_PENDING);
      notify();
    }
    const hint = chrome.i18n.getMessage('tab_approval_hint', [
      chrome.i18n.getMessage('name'), chrome.i18n.getMessage('popup_allow_tab')
    ]);
    const err = new Error(docEpochMismatch ? `TAB_APPROVAL_REQUIRED: DOC_EPOCH_MISMATCH: ${hint}` : 'TAB_APPROVAL_REQUIRED: ' + hint);
    err.code = docEpochMismatch ? 'DOC_EPOCH_MISMATCH' : 'TAB_APPROVAL_REQUIRED';
    throw err;
  }

  // Task-level multi-tab explicit borrow request (approved via user checkbox in popup/side panel).
  async function requestTabBorrow({ hostSessionId = 'default', taskId, tabs: requestedTabs } = {}) {
    if (canceledByUserLock) {
      const err = new Error('USER_CANCELED_LOCKED: User canceled debugging in this browser; re-enable explicitly in the extension.');
      err.code = 'USER_CANCELED_LOCKED';
      throw err;
    }
    const sid = normalizeSessionId(hostSessionId);
    const tid = typeof taskId === 'string' && taskId.trim() ? taskId.trim().slice(0, 128) : '';
    if (!tid) {
      const err = new Error('INVALID_ARGUMENTS: taskId is required.');
      err.code = 'INVALID_ARGUMENTS';
      throw err;
    }
    if (!Array.isArray(requestedTabs) || !requestedTabs.length || requestedTabs.length > MAX_BORROW_TABS) {
      const err = new Error(`INVALID_ARGUMENTS: tabs must be a non-empty array of at most ${MAX_BORROW_TABS} tab descriptors.`);
      err.code = 'INVALID_ARGUMENTS';
      throw err;
    }
    const policy = getAccessPolicy();
    const mode = policy?.getEffectiveMode?.(sid) ?? 'balanced';
    if (mode === 'strict' && requestedTabs.length > 1) {
      const err = new Error('POLICY_STRICT_SINGLE_TAB: Strict mode allows single-tab authorization only.');
      err.code = 'POLICY_STRICT_SINGLE_TAB';
      throw err;
    }

    pruneExpiredPending();
    const now = Date.now();
    pruneExpiredOriginGrants(now);
    const pendingItems = [];
    const grantedTabs = [];
    const deniedTabs = [];
    const seen = new Set();

    for (const item of requestedTabs) {
      const tabId = item?.tabId;
      const targetId = typeof item?.targetId === 'string' && item.targetId.trim() ? item.targetId.trim() : undefined;
      const access = item?.access === 'read_write' ? 'read_write' : 'read_only';
      const allowDownload = item?.allowDownload === true;
      if (item?._invalidReason) {
        deniedTabs.push({
          tabId: item.tabId ?? null,
          ...(targetId ? { targetId } : {}),
          reason: String(item._invalidReason),
        });
        continue;
      }
      if (!Number.isInteger(tabId) || tabId <= 0) {
        deniedTabs.push({
          tabId: tabId ?? null,
          ...(targetId ? { targetId } : {}),
          reason: 'invalid_tab_id',
        });
        continue;
      }
      if (seen.has(tabId)) continue;
      seen.add(tabId);
      let tab;
      try { tab = await chrome.tabs.get(tabId); } catch { tab = null; }
      const origin = tab ? issued(tab) : null;
      if (!tab || !origin) {
        deniedTabs.push({ tabId, ...(targetId ? { targetId } : {}), reason: 'ineligible_page' });
        continue;
      }
      const currentDocEpoch = getDocEpoch(tabId);
      const foreignConflict = findForeignSessionConflict(tabId, sid, origin, now);
      if (foreignConflict) {
        deniedTabs.push({ tabId, ...(targetId ? { targetId } : {}), reason: foreignConflict });
        continue;
      }
      const existingBorrow = borrowed.get(tabId);
      if (existingBorrow && existingBorrow.expiresAt > now && existingBorrow.origin === origin) {
        const docMatches = existingBorrow.docEpoch === currentDocEpoch || (existingBorrow.access === 'read_only' && access === 'read_only');
        if (docMatches && existingBorrow.taskId === tid && (existingBorrow.access === 'read_write' || access === 'read_only')) {
          grantedTabs.push({ tabId, ...(targetId ? { targetId } : {}), origin, access: existingBorrow.access });
          continue;
        }
      }
      pendingItems.push({
        tabId,
        ...(targetId ? { targetId } : {}),
        origin,
        title: String(tab.title ?? '').slice(0, 120),
        access,
        allowDownload,
        originalWindowId: Number.isInteger(tab.windowId) ? tab.windowId : -1,
        originalIndex: Number.isInteger(tab.index) ? tab.index : 0,
        originalGroupId: Number.isInteger(tab.groupId) ? tab.groupId : -1,
        originalPinned: Boolean(tab.pinned),
      });
    }

    if (!pendingItems.length) {
      if (!grantedTabs.length) {
        return {
          ok: false,
          status: 'denied',
          reason: deniedTabs.length === 1 ? deniedTabs[0].reason : 'all_tabs_denied',
          taskId: tid,
          hostSessionId: sid,
          grantedTabs: [],
          pendingTabs: [],
          deniedTabs,
          denied: deniedTabs,
        };
      }
      return {
        ok: true,
        status: 'granted',
        taskId: tid,
        hostSessionId: sid,
        grantedTabs,
        pendingTabs: [],
        deniedTabs,
        denied: deniedTabs,
      };
    }

    const requestId = crypto.randomUUID();
    borrowPending.set(requestId, {
      requestId,
      hostSessionId: sid,
      taskId: tid,
      items: pendingItems,
      expires: now + requestLifetime,
    });
    capMap(borrowPending, MAX_BORROW_PENDING);
    notify();
    return {
      ok: true,
      status: 'pending',
      requestId,
      taskId: tid,
      hostSessionId: sid,
      grantedTabs,
      pendingTabs: pendingItems.map(({ tabId, targetId, origin, title, access }) => ({
        tabId,
        ...(targetId ? { targetId } : {}),
        origin,
        title,
        access,
      })),
      deniedTabs,
      denied: deniedTabs,
    };
  }

  async function approveTabBorrow({ requestId, tabIds } = {}, sender) {
    if (!(await verifyTrustedUiSender(sender, ['POPUP', 'SIDE_PANEL']))) {
      return { ok: false, reason: 'untrusted_sender' };
    }
    const now = Date.now();
    pruneExpiredPending();
    pruneExpiredOriginGrants(now);
    if (typeof requestId !== 'string' || !borrowPending.has(requestId)) {
      return { ok: false, reason: 'request_not_found' };
    }
    const req = borrowPending.get(requestId);
    const chosenSet = Array.isArray(tabIds)
      ? new Set(tabIds.filter(id => Number.isInteger(id) && id > 0))
      : new Set(req.items.map(item => item.tabId));
    if (!chosenSet.size) return { ok: false, reason: 'no_tabs_selected' };

    const generation = epoch;
    const store = getSessionStore();
    const tabGroups = getTabGroups();
    const stagedApprovals = [];
    const rejectedTabIds = [];
    const watcher = { tabIds: chosenSet, tainted: false };
    inFlightBorrowWatchers.add(watcher);
    try {
      // Phase 1: async inspection and read-only validation (zero mutations before commit).
      for (const item of req.items) {
        if (!chosenSet.has(item.tabId)) continue;
        let liveTab;
        try { liveTab = await chrome.tabs.get(item.tabId); } catch { liveTab = null; }
        if (generation !== epoch || borrowPending.get(requestId) !== req || watcher.tainted) {
          return { ok: false, reason: 'access_changed' };
        }
        const liveOrigin = liveTab ? issued(liveTab) : null;
        if (!liveTab || liveOrigin !== item.origin) {
          rejectedTabIds.push({ tabId: item.tabId, reason: 'origin_changed' });
          continue;
        }
        const foreignConflict = findForeignSessionConflict(item.tabId, req.hostSessionId, liveOrigin, now);
        if (foreignConflict) {
          rejectedTabIds.push({ tabId: item.tabId, reason: foreignConflict });
          continue;
        }
        stagedApprovals.push({ item, liveTab, liveOrigin });
      }

      // Phase 2: synchronous pre-commit verification + atomic commit (no partial borrows on failure).
      if (generation !== epoch || borrowPending.get(requestId) !== req || watcher.tainted) {
        return { ok: false, reason: 'access_changed' };
      }
      const commitNow = Date.now();
      const finalApprovals = [];
      for (const candidate of stagedApprovals) {
        const conflictNow = findForeignSessionConflict(candidate.item.tabId, req.hostSessionId, candidate.liveOrigin, commitNow);
        if (conflictNow) {
          rejectedTabIds.push({ tabId: candidate.item.tabId, reason: conflictNow });
          continue;
        }
        finalApprovals.push(candidate);
      }

      const approvedTabIds = [];
      for (const { item, liveTab, liveOrigin } of finalApprovals) {
        const revokeEpoch = store?.getRevokeEpoch?.({ hostSessionId: req.hostSessionId, taskId: req.taskId, tabId: item.tabId }) ?? 0;
        const currentDocEpoch = getDocEpoch(item.tabId);
        const entry = {
          origin: liveOrigin,
          hostSessionId: req.hostSessionId,
          taskId: req.taskId,
          access: item.access,
          allowDownload: Boolean(item.allowDownload),
          docEpoch: currentDocEpoch,
          revokeEpoch,
          expiresAt: commitNow + leaseLifetime,
          originalWindowId: Number.isInteger(liveTab.windowId) ? liveTab.windowId : item.originalWindowId,
          originalIndex: Number.isInteger(liveTab.index) ? liveTab.index : item.originalIndex,
          originalGroupId: Number.isInteger(liveTab.groupId) ? liveTab.groupId : item.originalGroupId,
          originalPinned: Boolean(liveTab.pinned),
        };
        borrowed.set(item.tabId, entry);
        approvedTabIds.push(item.tabId);
        persistLeaseAsync({
          hostSessionId: entry.hostSessionId,
          taskId: entry.taskId,
          tabId: item.tabId,
          topOrigin: liveOrigin,
          frameOrigin: liveOrigin,
          docEpoch: entry.docEpoch,
          access: entry.access,
          expiresAt: entry.expiresAt,
          source: 'task_borrow',
          owned: false,
        });
        if (tabGroups && typeof tabGroups.borrow === 'function') {
          void tabGroups.borrow(liveTab, { hostSessionId: req.hostSessionId, taskId: req.taskId });
        }
      }

      borrowPending.delete(requestId);
      if (approvedTabIds.length) {
        getAccessPolicy()?.recordApproval?.(req.hostSessionId);
      }
      notify();
      return { ok: approvedTabIds.length > 0, approvedTabIds, rejectedTabIds, taskId: req.taskId, hostSessionId: req.hostSessionId };
    } finally {
      inFlightBorrowWatchers.delete(watcher);
    }
  }

  async function denyTabBorrow({ requestId } = {}, sender) {
    if (!(await verifyTrustedUiSender(sender, ['POPUP', 'SIDE_PANEL']))) {
      return { ok: false, reason: 'untrusted_sender' };
    }
    if (typeof requestId !== 'string' || !borrowPending.has(requestId)) {
      return { ok: false, reason: 'request_not_found' };
    }
    const req = borrowPending.get(requestId);
    borrowPending.delete(requestId);
    const circuit = getAccessPolicy()?.recordDenial?.(req.hostSessionId) ?? null;
    if (circuit?.tripped === true || circuit?.effectiveMode === 'strict') {
      revokeOriginGrant({ hostSessionId: req.hostSessionId });
    }
    notify();
    return { ok: true, denied: true, taskId: req.taskId, hostSessionId: req.hostSessionId, circuitBreaker: circuit };
  }

  async function returnTaskTabs({ hostSessionId, taskId, tabIds } = {}) {
    const sid = (typeof hostSessionId === 'string' && hostSessionId.trim())
      ? normalizeSessionId(hostSessionId)
      : undefined;
    const filterSet = Array.isArray(tabIds) ? new Set(tabIds.filter(id => Number.isInteger(id))) : null;
    const returnedTabIds = [];
    const affectedSessions = new Set();
    for (const [tabId, entry] of [...borrowed.entries()]) {
      if (sid !== undefined && entry.hostSessionId !== sid) continue;
      if (taskId !== undefined && entry.taskId !== taskId) continue;
      if (filterSet && !filterSet.has(tabId)) continue;
      borrowed.delete(tabId);
      returnedTabIds.push(tabId);
      affectedSessions.add(entry.hostSessionId);
    }
    epoch++;
    const store = getSessionStore();
    if (store && typeof store.revokeAndBumpEpoch === 'function') {
      if (sid !== undefined) {
        const scope = taskId !== undefined ? { hostSessionId: sid, taskId } : { hostSessionId: sid };
        await store.revokeAndBumpEpoch(scope).catch(() => {});
      } else {
        for (const ownerSid of affectedSessions) {
          const scope = taskId !== undefined ? { hostSessionId: ownerSid, taskId } : { hostSessionId: ownerSid };
          await store.revokeAndBumpEpoch(scope).catch(() => {});
        }
      }
    }
    const tabGroups = getTabGroups();
    if (tabGroups && typeof tabGroups.returnTask === 'function') {
      if (sid !== undefined) {
        await tabGroups.returnTask({ hostSessionId: sid, taskId, tabIds: returnedTabIds }).catch(() => {});
      } else if (affectedSessions.size > 0) {
        for (const ownerSid of affectedSessions) {
          await tabGroups.returnTask({ hostSessionId: ownerSid, taskId, tabIds: returnedTabIds }).catch(() => {});
        }
      } else {
        await tabGroups.returnTask({
          hostSessionId: undefined,
          taskId,
          tabIds: filterSet ? [...filterSet] : undefined,
        }).catch(() => {});
      }
    }
    for (const tabId of returnedTabIds) revoke(tabId);
    if (filterSet === null && taskId === undefined) {
      revokeOriginGrant(sid !== undefined ? { hostSessionId: sid } : {});
    }
    if (returnedTabIds.length) notify();
    return { ok: true, returnedTabIds, closedCount: 0 };
  }

  // Separate consent for single-tab workflow demonstration recording.
  // Never grants or reads normal tab control permission; each popup approval
  // is bound to one recordingId + origin + epoch and consumed at most once.
  async function requireRecordTab(tabId, recordingId = '') {
    if (canceledByUserLock) {
      const err = new Error('USER_CANCELED_LOCKED: User canceled debugging in this browser; re-enable explicitly in the extension.');
      err.code = 'USER_CANCELED_LOCKED';
      throw err;
    }
    const generation = epoch;
    const recId = String(recordingId || '');
    if (!recId) throw new Error('INVALID_ARGUMENTS: recordingId is required.');
    const tab = await chrome.tabs.get(tabId);
    if (generation !== epoch) throw new Error('Browser access changed. Start a new request.');
    const origin = issued(tab);
    if (!origin) throw new Error('The client can only record normal http(s) web pages.');
    const grant = recordGranted.get(tabId);
    if (grant && grant.expires <= Date.now()) recordGranted.delete(tabId);
    const liveGrant = recordGranted.get(tabId);
    if (liveGrant && !liveGrant.active && liveGrant.origin === origin && liveGrant.epoch === generation && liveGrant.recordingId === recId) {
      liveGrant.active = true;
      return { origin, epoch: generation };
    }
    const entry = recordPending.get(tabId);
    if (!entry || entry.origin !== origin || entry.recordingId !== recId || entry.expires <= Date.now()) {
      recordPending.set(tabId, { origin, requestId: crypto.randomUUID(), expires: Date.now() + requestLifetime, recordingId: recId });
      notify();
    }
    const hint = chrome.i18n.getMessage('record_approval_hint', [
      chrome.i18n.getMessage('name'), chrome.i18n.getMessage('popup_allow_record')
    ]);
    throw new Error('RECORD_APPROVAL_REQUIRED: ' + hint);
  }

  function hasRecordGrant(tabId, origin, recordingId = '') {
    const grant = recordGranted.get(tabId);
    if (!grant || grant.epoch !== epoch) return false;
    if (origin && grant.origin !== origin) return false;
    if (recordingId && grant.recordingId !== recordingId) return false;
    if (!grant.active && grant.expires <= Date.now()) return false;
    return true;
  }

  function revokeRecord(tabId) {
    if (clearRecord(tabId)) notify();
  }

  // Strictly verifies: extension ID + exact popup.html/library.html URL +
  // no page tab sender + chrome.runtime.getContexts contextType (POPUP or SIDE_PANEL).
  // When sender.documentId is omitted in a multi-window session, all matching contexts
  // for sender.url must strictly match expectedType and be non-incognito (preventing TAB spoofing).
  async function resolveTrustedUiContext(sender, allowedContextTypes = ['POPUP', 'SIDE_PANEL']) {
    if (!sender || sender.id !== chrome.runtime.id || sender.tab || (sender.frameId ?? 0) !== 0) return null;
    let expectedType = null;
    if (sender.url === popup && allowedContextTypes.includes('POPUP')) expectedType = 'POPUP';
    else if (sender.url === panel && allowedContextTypes.includes('SIDE_PANEL')) expectedType = 'SIDE_PANEL';
    if (!expectedType) return null;
    const filter = { documentUrls: [sender.url] };
    if (sender.documentId) filter.documentIds = [sender.documentId];
    const contexts = await chrome.runtime.getContexts(filter);
    if (!Array.isArray(contexts) || contexts.length === 0) return null;
    if (sender.documentId && contexts.length !== 1) return null;
    const allTrusted = contexts.every(
      c => c && c.contextType === expectedType && c.documentUrl === sender.url && c.incognito !== true,
    );
    if (!allTrusted) return null;
    const matched = contexts.length === 1 ? contexts[0] : null;
    return {
      contextType: expectedType,
      documentId: matched?.documentId ?? sender.documentId ?? null,
      windowId: Number.isInteger(matched?.windowId) && matched.windowId >= 0 ? matched.windowId : null,
      multiWindow: contexts.length > 1,
    };
  }

  async function verifyTrustedUiSender(sender, allowedContextTypes = ['POPUP', 'SIDE_PANEL']) {
    return Boolean(await resolveTrustedUiContext(sender, allowedContextTypes));
  }

  async function verifyPopupSender(sender) {
    return verifyTrustedUiSender(sender, ['POPUP']);
  }

  async function queryActiveTabForRequest(request, trustedContext) {
    const reqWinId = Number.isInteger(request?.windowId) && request.windowId >= 0
      ? request.windowId
      : (Number.isInteger(trustedContext?.windowId) && trustedContext.windowId >= 0 ? trustedContext.windowId : null);
    if (reqWinId !== null) {
      const byWin = await chrome.tabs.query({ active: true, windowId: reqWinId }).catch(() => []);
      if (Array.isArray(byWin) && byWin[0]) return byWin[0];
    }
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return tab ?? null;
  }

  async function popupAccess(request, sender) {
    const generation = epoch;
    const trustedCtx = await resolveTrustedUiContext(sender, ['POPUP', 'SIDE_PANEL']);
    if ((request.type === 'tab-access-allow' || request.type === 'tab-access-revoke-origin') && !trustedCtx) {
      return { pending: false, allowed: false };
    }
    if (request.type === 'tab-access-revoke-origin') {
      const reqOrigin = typeof request.origin === 'string' && request.origin.trim() ? site(request.origin.trim()) : null;
      if (!reqOrigin) {
        return { pending: false, allowed: false, originGranted: false, revoked: false, reason: 'origin_required' };
      }
      const reqWinId = Number.isInteger(request?.windowId) && request.windowId >= 0 ? request.windowId : null;
      const ctxWinId = Number.isInteger(trustedCtx?.windowId) && trustedCtx.windowId >= 0 ? trustedCtx.windowId : null;
      if (reqWinId !== null && ctxWinId !== null && reqWinId !== ctxWinId) {
        return { pending: false, allowed: false, originGranted: false, revoked: false, reason: 'window_mismatch' };
      }
      if (trustedCtx.contextType === 'POPUP') {
        const boundWinId = reqWinId !== null ? reqWinId : ctxWinId;
        let tab = null;
        if (boundWinId !== null) {
          const byWin = await chrome.tabs.query({ active: true, windowId: boundWinId }).catch(() => []);
          tab = Array.isArray(byWin) && byWin[0] ? byWin[0] : null;
        } else {
          const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
          tab = activeTab ?? null;
        }
        const tabOrigin = tab && issued(tab);
        if (!tabOrigin || tabOrigin !== reqOrigin || generation !== epoch) {
          return { pending: false, allowed: false, originGranted: false, revoked: false, reason: 'origin_mismatch' };
        }
      } else if (generation !== epoch) {
        return { pending: false, allowed: false, originGranted: false, revoked: false, reason: 'access_changed' };
      }
      const res = revokeOriginGrant({ origin: reqOrigin });
      return {
        pending: false,
        allowed: false,
        originGranted: false,
        revoked: res.revoked,
        detachedCount: res.detachedTabIds.length,
        revokedSessions: res.revokedSessions,
        origin: reqOrigin,
        ...(res.revoked ? {} : { reason: 'not_found' }),
      };
    }
    const tab = await queryActiveTabForRequest(request, trustedCtx);
    const origin = tab && issued(tab);
    if (!origin || generation !== epoch) return { pending: false, allowed: false };
    if (pending.get(tab.id)?.expires <= Date.now()) pending.delete(tab.id);
    const entry = pending.get(tab.id);
    if (request.type === 'tab-access-allow') {
      const scope = request.scope === undefined ? 'tab' : request.scope;
      if (scope !== 'tab' && scope !== 'origin') return { pending: false, allowed: false };
      if (!entry || entry.requestId !== request.requestId || entry.origin !== origin)
        return { pending: false, allowed: false };
      const now = Date.now();
      const hostSessionId = entry.hostSessionId || 'default';
      if (scope === 'origin') {
        pruneExpiredOriginGrants(now);
        if (!isOriginGrantAllowedForSession(hostSessionId)) {
          return { pending: false, allowed: false, reason: 'strict_mode_single_tab_only' };
        }
        const key = originGrantKey(hostSessionId, origin);
        if (!originGrants.has(key) && originGrants.size >= MAX_ORIGIN_GRANTS) {
          return { pending: false, allowed: false, reason: 'origin_grant_cap_reached' };
        }
        pending.delete(tab.id);
        originGrants.delete(key);
        originGrants.set(key, {
          origin,
          hostSessionId,
          access: 'read_write',
          allowDownload: true,
          expiresAt: now + leaseLifetime,
          source: sender.url === panel ? 'panel' : 'popup',
        });
        for (const [otherTabId, pEntry] of [...pending.entries()]) {
          if (pEntry.origin === origin && (pEntry.hostSessionId || 'default') === hostSessionId) {
            pending.delete(otherTabId);
          }
        }
        getAccessPolicy()?.recordApproval?.(hostSessionId);
        notify();
        const originGrantSessions = listOriginGrants().filter(g => g.origin === origin).length;
        return { pending: false, allowed: true, scope: 'origin', origin, originGranted: true, originGrantSessions };
      }
      pending.delete(tab.id);
      const currentDocEpoch = getDocEpoch(tab.id);
      granted.set(tab.id, {
        origin,
        hostSessionId,
        taskId: 'tab-grant',
        access: 'read_write',
        allowDownload: false,
        docEpoch: currentDocEpoch,
        revokeEpoch: getSessionStore()?.getRevokeEpoch?.({ hostSessionId, tabId: tab.id }) ?? 0,
        expiresAt: now + leaseLifetime,
        source: sender.url === panel ? 'panel' : 'popup',
      });
      persistLeaseAsync({
        hostSessionId,
        taskId: 'tab-grant',
        tabId: tab.id,
        topOrigin: origin,
        frameOrigin: origin,
        docEpoch: currentDocEpoch,
        access: 'read_write',
        expiresAt: now + leaseLifetime,
        source: sender.url === panel ? 'panel' : 'popup',
        owned: false,
      });
      getAccessPolicy()?.recordApproval?.(hostSessionId);
      notify();
      return { pending: false, allowed: true, scope: 'tab' };
    }
    const activeGrantsForOrigin = listOriginGrants().filter(g => g.origin === origin);
    const originGranted = activeGrantsForOrigin.length > 0;
    const originGrantSessions = activeGrantsForOrigin.length;
    if (entry?.origin === origin) {
      const hostSessionId = entry.hostSessionId || 'default';
      const allowSiteScope = isOriginGrantAllowedForSession(hostSessionId);
      if (!trustedCtx) return { pending: true, allowed: false, origin, hostSessionId, originGranted, originGrantSessions, allowSiteScope, untrustedContext: true };
      return { pending: true, allowed: false, requestId: entry.requestId, origin, hostSessionId, originGranted, originGrantSessions, allowSiteScope };
    }
    const existingGrant = granted.get(tab.id);
    const existingBorrow = borrowed.get(tab.id);
    return {
      pending: false,
      allowed: owned.has(tab.id) || existingGrant?.origin === origin || existingBorrow?.origin === origin || originGranted,
      originGranted,
      originGrantSessions,
      ...(originGranted ? { origin } : {}),
    };
  }

  async function popupRecordAccess(request, sender) {
    const generation = epoch;
    const trustedCtx = await resolveTrustedUiContext(sender, ['POPUP', 'SIDE_PANEL']);
    if (request.type === 'record-access-allow' && !trustedCtx) {
      return { pending: false, allowed: false };
    }
    const tab = await queryActiveTabForRequest(request, trustedCtx);
    const origin = tab && issued(tab);
    if (!origin || generation !== epoch) return { pending: false, allowed: false };
    if (recordPending.get(tab.id)?.expires <= Date.now()) recordPending.delete(tab.id);
    const entry = recordPending.get(tab.id);
    if (request.type === 'record-access-allow') {
      if (!entry || entry.requestId !== request.requestId || entry.origin !== origin)
        return { pending: false, allowed: false };
      recordPending.delete(tab.id);
      recordGranted.set(tab.id, {
        origin,
        epoch: generation,
        recordingId: entry.recordingId,
        expires: Date.now() + requestLifetime,
        active: false
      });
      notify();
      return { pending: false, allowed: true };
    }
    if (entry?.origin === origin) {
      if (!trustedCtx) return { pending: true, allowed: false, origin, untrustedContext: true };
      return { pending: true, allowed: false, requestId: entry.requestId, origin };
    }
    return { pending: false, allowed: hasRecordGrant(tab.id, origin) };
  }

  function hydrateReconciled(recon, opts = {}) {
    if (!recon || typeof recon !== 'object') return { kept: [], demotedWrites: [] };
    const now = Date.now();
    const afterRestart = Boolean(opts?.afterRestart);
    const kept = [];
    const demotedWrites = [];
    for (const lease of recon.kept ?? []) {
      if (!lease || !Number.isInteger(lease.tabId) || lease.expiresAt <= now) continue;
      if (lease.owned === true) {
        owned.set(lease.tabId, lease.hostSessionId || 'default');
        kept.push({ ...lease });
      } else if (afterRestart && lease.access === 'read_write') {
        // After a Service Worker restart, we cannot prove the document was unchanged while
        // the worker slept: every old write lease MUST demote to pending authorization.
        pending.set(lease.tabId, {
          origin: lease.topOrigin,
          hostSessionId: lease.hostSessionId || 'default',
          requestId: crypto.randomUUID(),
          expires: now + requestLifetime,
        });
        demotedWrites.push({ ...lease, reason: 'restart_write_unverified' });
      } else if (lease.source === 'task_borrow') {
        const liveDocEpoch = afterRestart
          ? getDocEpoch(lease.tabId)
          : syncDocEpoch(lease.tabId, Number.isInteger(lease.docEpoch) ? lease.docEpoch : getDocEpoch(lease.tabId));
        borrowed.set(lease.tabId, {
          origin: lease.topOrigin,
          hostSessionId: lease.hostSessionId || 'default',
          taskId: lease.taskId || 'default',
          access: lease.access === 'read_write' ? 'read_write' : 'read_only',
          allowDownload: false,
          docEpoch: liveDocEpoch,
          revokeEpoch: lease.revokeEpoch ?? 0,
          expiresAt: lease.expiresAt,
          originalWindowId: -1,
          originalIndex: 0,
          originalGroupId: -1,
          originalPinned: false,
        });
        kept.push({ ...lease, docEpoch: liveDocEpoch });
      } else {
        const liveDocEpoch = afterRestart
          ? getDocEpoch(lease.tabId)
          : syncDocEpoch(lease.tabId, Number.isInteger(lease.docEpoch) ? lease.docEpoch : getDocEpoch(lease.tabId));
        granted.set(lease.tabId, {
          origin: lease.topOrigin,
          hostSessionId: lease.hostSessionId || 'default',
          taskId: lease.taskId || 'tab-grant',
          access: lease.access === 'read_write' ? 'read_write' : 'read_only',
          allowDownload: false,
          docEpoch: liveDocEpoch,
          revokeEpoch: lease.revokeEpoch ?? 0,
          expiresAt: lease.expiresAt,
          source: lease.source || 'popup',
        });
        kept.push({ ...lease, docEpoch: liveDocEpoch });
      }
    }
    // Mismatched or expired leases demote cleanly to pending authorization (NEVER auto-attached).
    for (const item of recon.demotedToPending ?? []) {
      if (!item || !Number.isInteger(item.tabId) || !item.topOrigin) continue;
      if (item.reason === 'tab_missing' || item.reason === 'incognito') continue;
      pending.set(item.tabId, {
        origin: item.topOrigin,
        hostSessionId: item.hostSessionId || 'default',
        requestId: crypto.randomUUID(),
        expires: now + requestLifetime,
      });
    }
    notify();
    return { kept, demotedWrites };
  }

  function listBorrowedTabs(hostSessionId) {
    const now = Date.now();
    const out = [];
    for (const [tabId, entry] of borrowed.entries()) {
      if (entry.expiresAt <= now) continue;
      if (hostSessionId !== undefined && entry.hostSessionId !== hostSessionId) continue;
      out.push({ tabId, hostSessionId: entry.hostSessionId, taskId: entry.taskId, origin: entry.origin, access: entry.access, expiresAt: entry.expiresAt });
    }
    return out;
  }

  function listPendingBorrows() {
    pruneExpiredPending();
    return [...borrowPending.values()].map(req => ({
      requestId: req.requestId,
      hostSessionId: req.hostSessionId,
      taskId: req.taskId,
      expires: req.expires,
      items: req.items.map(({ tabId, origin, title, access }) => ({ tabId, origin, title, access })),
    }));
  }

  chrome.runtime.onMessage.addListener((request, sender, reply) => {
    if (!sender || sender.id !== chrome.runtime.id || (sender.url !== popup && sender.url !== panel)) return;
    if (['tab-access-status', 'tab-access-allow', 'tab-access-revoke-origin'].includes(request?.type)) {
      popupAccess(request, sender).then(reply, () => reply({ pending: false, allowed: false }));
      return true;
    }
    if (['record-access-status', 'record-access-allow'].includes(request?.type)) {
      popupRecordAccess(request, sender).then(reply, () => reply({ pending: false, allowed: false }));
      return true;
    }
  });

  chrome.tabs.onUpdated.addListener((id, change, tab) => {
    const docChanged = Boolean(change && (change.url !== undefined || change.status === 'loading'));
    if (docChanged) {
      bumpDocEpoch(id);
    }
    const url = change?.url || tab?.pendingUrl;
    if (docChanged || url) {
      taintInFlightBorrows(id);
    }
    if (!url) return;
    const origin = site(url);
    let changed = false;
    const g = granted.get(id);
    const b = borrowed.get(id);
    const oa = originAttached.get(id);
    const p = pending.get(id);
    const ownedRedirectedToRestricted = owned.has(id) && !origin && url !== 'about:blank';
    if (origin && ownedRestricted.has(id)) {
      ownedRestricted.delete(id);
    }
    if ((g && g.origin !== origin) ||
        (b && b.origin !== origin) ||
        (oa && oa.origin !== origin) ||
        (p && p.origin !== origin) ||
        ownedRedirectedToRestricted) {
      if (ownedRedirectedToRestricted) {
        ownedRestricted.delete(id);
        ownedRestricted.set(id, owned.get(id));
        capMap(ownedRestricted, MAX_OWNED_RESTRICTED);
      }
      owned.delete(id);
      granted.delete(id);
      borrowed.delete(id);
      originAttached.delete(id);
      pending.delete(id);
      const store = getSessionStore();
      if (store && typeof store.revokeAndBumpEpoch === 'function') {
        void store.revokeAndBumpEpoch({ tabId: id }).catch(() => {});
      }
      revoke(id);
      changed = true;
    }
    if ((recordGranted.has(id) && recordGranted.get(id).origin !== origin) ||
        (recordPending.has(id) && recordPending.get(id).origin !== origin)) {
      clearRecord(id);
      revokeRecordCb(id, 'cross_origin');
      changed = true;
    }
    if (changed) notify();
  });
  chrome.tabs.onRemoved.addListener((id) => {
    const hadRec = clearRecord(id);
    closed(id);
    if (hadRec) revokeRecordCb(id, 'tab_closed');
  });

  return Object.freeze({
    MAX_BORROW_TABS,
    MAX_ORIGIN_GRANTS,
    MAX_ORIGIN_ATTACHED,
    // Advisory only. Never request or transfer a grant while listing targets.
    leasedElsewhere: (tabId, sid, url) => Boolean(findForeignSessionConflict(tabId, normalizeSessionId(sid), site(url))),
    requireTab, requireRecordTab, hasRecordGrant, revokeRecord, ownedTabReady, isOwnedTab, isClosableOwnedTab, closed, site,
    listOriginGrants, revokeOriginGrant, prune: pruneExpiredOriginGrants,
    detached: tabId => { originAttached.delete(tabId); },
    getDocEpoch, bumpDocEpoch, syncDocEpoch,
    requestTabBorrow, approveTabBorrow, denyTabBorrow, returnTaskTabs,
    hydrateReconciled, listBorrowedTabs, listPendingBorrows, verifyTrustedUiSender, resolveTrustedUiContext,
    setCanceledByUserLock: locked => { canceledByUserLock = Boolean(locked); notify(); },
    isCanceledByUserLocked: () => canceledByUserLock,
    created: (id, hostSessionId = 'default') => {
      ownedRestricted.delete(id);
      owned.set(id, normalizeSessionId(hostSessionId));
    },
    onRevoke: callback => { revoke = callback; },
    onRecordRevoke: callback => { revokeRecordCb = callback; },
    reset(scope) {
      epoch++;
      if (!scope || scope.all === true) {
        owned.clear(); ownedRestricted.clear(); granted.clear(); borrowed.clear();
        originGrants.clear(); originAttached.clear();
        pending.clear(); borrowPending.clear();
        docEpochs.clear();
        recordGranted.clear(); recordPending.clear();
      } else if (scope.volatileOnly === true) {
        originGrants.clear(); originAttached.clear();
        pending.clear(); borrowPending.clear();
        recordGranted.clear(); recordPending.clear();
      } else if (scope.hostSessionId) {
        const sid = normalizeSessionId(scope.hostSessionId);
        for (const [id, owner] of [...owned.entries()]) if (owner === sid) owned.delete(id);
        for (const [id, owner] of [...ownedRestricted.entries()]) if (owner === sid) ownedRestricted.delete(id);
        for (const [id, g] of [...granted.entries()]) if (g.hostSessionId === sid) granted.delete(id);
        for (const [id, b] of [...borrowed.entries()]) if (b.hostSessionId === sid) borrowed.delete(id);
        for (const [k, og] of [...originGrants.entries()]) if (og.hostSessionId === sid) originGrants.delete(k);
        for (const [id, oa] of [...originAttached.entries()]) if (oa.hostSessionId === sid) originAttached.delete(id);
        for (const [id, p] of [...pending.entries()]) if (p.hostSessionId === sid) pending.delete(id);
        for (const [reqId, r] of [...borrowPending.entries()]) if (r.hostSessionId === sid) borrowPending.delete(reqId);
      }
      notify();
    }
  });
})();
