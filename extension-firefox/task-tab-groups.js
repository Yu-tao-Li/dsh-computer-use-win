// A visual marker for tabs opened or borrowed by this worker. A matching title
// alone never makes an existing group or tab ours, and tab-group membership is
// strictly visual — NEVER an authorization credential.
globalThis.dshTaskTabGroups = (() => {
  const owned = new Map();
  const borrowed = new Map(); // tabId -> { id, hostSessionId, taskId, windowId, groupId, groupKey, groupTitle, groupColor, originalWindowId, originalIndex, originalGroupId, originalPinned, changing }
  const windowGroups = new Map(); // `${windowId}\0${groupKey}` -> groupId
  let pending = Promise.resolve();
  const getSessionStore = () => globalThis.dshSessionStore ?? null;

  function resolveGroupStyle(hostSessionId = 'default') {
    const resolved = globalThis.dshSessionIdentity?.resolveTabGroupStyle?.(hostSessionId);
    if (resolved && typeof resolved.title === 'string' && resolved.title.trim() && typeof resolved.color === 'string') {
      return {
        groupKey: String(resolved.groupKey || 'dsh'),
        title: resolved.title.trim().slice(0, 24),
        color: resolved.color,
      };
    }
    return { groupKey: 'dsh', title: 'Computer Use Win', color: 'blue' };
  }

  function windowGroupSlot(windowId, groupKey) {
    return `${windowId}\0${groupKey || 'dsh'}`;
  }

  function enqueue(work) {
    // Chrome can reject tab strip edits while the user is dragging or closing
    // a tab. That must not interrupt the browser task or block later cleanup.
    pending = pending.then(work).catch(() => {});
    return pending;
  }

  async function stillOurGroup(groupId, windowId, expectedTitle = 'Computer Use Win', expectedColor = 'blue') {
    if (groupId === undefined) return false;
    const group = await chrome.tabGroups.get(groupId).catch(() => null);
    return group?.windowId === windowId && group.title === expectedTitle && group.color === expectedColor && !group.shared;
  }

  function suitable(tab) {
    const address = tab?.pendingUrl || tab?.url;
    return tab && !tab.incognito && !tab.pinned && !(tab.splitViewId >= 0) &&
      (!address || dshDebugPolicy.urls(address, true));
  }

  function working(id, hostSessionId) {
    const record = owned.get(id);
    if (!record) return Promise.resolve();
    if (typeof hostSessionId === 'string' && hostSessionId.trim()) {
      record.hostSessionId = hostSessionId.trim();
    }
    return enqueue(async () => {
      if (owned.get(id) !== record) return;
      const style = resolveGroupStyle(record.hostSessionId);
      const slot = windowGroupSlot(record.windowId, style.groupKey);
      const groupId = windowGroups.get(slot);
      let reuse = await stillOurGroup(groupId, record.windowId, style.title, style.color);
      if (reuse) {
        const members = await chrome.tabs.query({ groupId, windowId: record.windowId });
        reuse = members.some(tab => owned.get(tab.id)?.groupId === groupId || borrowed.get(tab.id)?.groupId === groupId);
      }
      // Check the user's current choice immediately before the tab-strip edit.
      const tab = await chrome.tabs.get(id);
      if (owned.get(id) !== record) return;
      if (!suitable(tab) || tab.windowId !== record.windowId || tab.groupId !== record.groupId) {
        owned.delete(id);
        return;
      }
      if (record.groupId !== -1) return;
      record.changing = true;
      try {
        if (reuse) {
          record.groupId = await chrome.tabs.group({ tabIds: id, groupId });
          record.groupKey = style.groupKey;
          record.groupTitle = style.title;
          record.groupColor = style.color;
        } else {
          record.groupId = await chrome.tabs.group({ tabIds: id, createProperties: { windowId: tab.windowId } });
          const fresh = await chrome.tabGroups.get(record.groupId);
          if (fresh.title || fresh.shared || fresh.windowId !== tab.windowId) return;
          try {
            await chrome.tabGroups.update(record.groupId, { title: style.title, color: style.color });
          } catch (error) {
            if ((await chrome.tabs.get(id)).groupId === record.groupId) await chrome.tabs.ungroup(id);
            record.groupId = -1;
            throw error;
          }
          record.groupKey = style.groupKey;
          record.groupTitle = style.title;
          record.groupColor = style.color;
          windowGroups.set(windowGroupSlot(tab.windowId, style.groupKey), record.groupId);
        }
      } finally {
        record.changing = false;
      }
    });
  }

  async function leave(record) {
    const groupId = record.groupId;
    if (groupId === -1) return;
    if (!await stillOurGroup(groupId, record.windowId, record.groupTitle || 'Computer Use Win', record.groupColor || 'blue')) {
      if (owned.get(record.id) === record) owned.delete(record.id);
      return;
    }
    const tab = await chrome.tabs.get(record.id).catch(() => null);
    if (tab?.groupId !== groupId || tab.windowId !== record.windowId) {
      if (owned.get(record.id) === record) owned.delete(record.id);
      return;
    }
    record.changing = true;
    try {
      await chrome.tabs.ungroup(record.id);
      record.groupId = -1;
    } finally {
      record.changing = false;
    }
  }

  async function returnBorrowedRecord(record) {
    if (!record) return { returned: false, tabId: null, closed: false };
    const tab = await chrome.tabs.get(record.id).catch(() => null);
    if (!tab) return { returned: false, tabId: record.id, closed: false };
    // Never overwrite a tab the extension never moved/grouped or that the user manually regrouped/moved.
    if (!record.movedByExtension || record.userModified) {
      return { returned: true, tabId: record.id, closed: false };
    }
    const stillInOurGroup = record.groupId !== -1
      && tab.groupId === record.groupId
      && await stillOurGroup(record.groupId, tab.windowId, record.groupTitle || 'Computer Use Win', record.groupColor || 'blue');
    if (!stillInOurGroup) {
      return { returned: true, tabId: record.id, closed: false };
    }
    record.changing = true;
    try {
      await chrome.tabs.ungroup(record.id).catch(() => {});
      record.groupId = -1;
      // Anchor back to original window & index if possible; NEVER close the user's tab.
      if (Number.isInteger(record.originalWindowId) && record.originalWindowId >= 0) {
        const moveProps = { index: Number.isInteger(record.originalIndex) && record.originalIndex >= 0 ? record.originalIndex : -1 };
        if (tab.windowId !== record.originalWindowId) moveProps.windowId = record.originalWindowId;
        if (typeof chrome.tabs.move === 'function' && (tab.windowId !== record.originalWindowId || tab.index !== record.originalIndex)) {
          await chrome.tabs.move(record.id, moveProps).catch(() => {});
        }
      }
      if (Number.isInteger(record.originalGroupId) && record.originalGroupId >= 0 && typeof chrome.tabs.group === 'function') {
        const origGroup = await chrome.tabGroups?.get?.(record.originalGroupId).catch(() => null);
        if (origGroup && origGroup.windowId === record.originalWindowId) {
          await chrome.tabs.group({ tabIds: record.id, groupId: record.originalGroupId }).catch(() => {});
        }
      }
      return { returned: true, tabId: record.id, closed: false };
    } finally {
      record.changing = false;
    }
  }

  function borrow(tab, { hostSessionId = 'default', taskId = 'default' } = {}) {
    if (!tab || !Number.isInteger(tab.id) || !Number.isInteger(tab.windowId) || tab.incognito) {
      return Promise.resolve({ grouped: false });
    }
    const existing = borrowed.get(tab.id);
    const record = existing ?? {
      id: tab.id,
      hostSessionId: String(hostSessionId || 'default'),
      taskId: String(taskId || 'default'),
      windowId: tab.windowId,
      groupId: -1,
      originalWindowId: tab.windowId,
      originalIndex: Number.isInteger(tab.index) ? tab.index : 0,
      originalGroupId: Number.isInteger(tab.groupId) ? tab.groupId : -1,
      originalPinned: Boolean(tab.pinned),
      movedByExtension: false,
      userModified: false,
      changing: false,
    };
    record.hostSessionId = String(hostSessionId || 'default');
    record.taskId = String(taskId || 'default');
    borrowed.set(tab.id, record);
    return enqueue(async () => {
      if (borrowed.get(tab.id) !== record) return { grouped: false };
      const live = await chrome.tabs.get(tab.id).catch(() => null);
      if (!live || !suitable(live) || live.windowId !== record.windowId) return { grouped: false };
      // Only place ungrouped non-pinned tabs into our visual group; never steal a tab from a user's group.
      if (chrome.tabGroups && live.groupId === -1 && record.groupId === -1) {
        const style = resolveGroupStyle(record.hostSessionId);
        const slot = windowGroupSlot(record.windowId, style.groupKey);
        const groupId = windowGroups.get(slot);
        let reuse = await stillOurGroup(groupId, record.windowId, style.title, style.color);
        if (reuse) {
          const members = await chrome.tabs.query({ groupId, windowId: record.windowId });
          reuse = members.some(t => owned.get(t.id)?.groupId === groupId || borrowed.get(t.id)?.groupId === groupId);
        }
        record.changing = true;
        try {
          if (reuse) {
            record.groupId = await chrome.tabs.group({ tabIds: tab.id, groupId });
            record.groupKey = style.groupKey;
            record.groupTitle = style.title;
            record.groupColor = style.color;
            record.movedByExtension = true;
          } else {
            record.groupId = await chrome.tabs.group({ tabIds: tab.id, createProperties: { windowId: live.windowId } });
            const fresh = await chrome.tabGroups.get(record.groupId);
            if (!fresh.title && !fresh.shared && fresh.windowId === live.windowId) {
              await chrome.tabGroups.update(record.groupId, { title: style.title, color: style.color });
              record.groupKey = style.groupKey;
              record.groupTitle = style.title;
              record.groupColor = style.color;
              record.movedByExtension = true;
              windowGroups.set(windowGroupSlot(live.windowId, style.groupKey), record.groupId);
            }
          }
        } catch {
          record.groupId = -1;
        } finally {
          record.changing = false;
        }
      }
      const store = getSessionStore();
      if (store && typeof store.setTabGroup === 'function') {
        await store.setTabGroup({
          hostSessionId: record.hostSessionId,
          taskId: record.taskId,
          tabId: record.id,
          groupId: record.groupId,
          windowId: record.windowId,
          originalWindowId: record.originalWindowId,
          originalIndex: record.originalIndex,
          originalGroupId: record.originalGroupId,
          originalPinned: record.originalPinned,
        }).catch(() => {});
      }
      return { grouped: record.groupId !== -1, groupId: record.groupId };
    });
  }

  function returnBorrowed(id) {
    const record = borrowed.get(id);
    if (!record) return Promise.resolve({ returned: false, tabId: id, closed: false });
    borrowed.delete(id);
    return enqueue(() => returnBorrowedRecord(record));
  }

  function returnTask({ hostSessionId, taskId, tabIds } = {}) {
    const filterSet = Array.isArray(tabIds) ? new Set(tabIds) : null;
    const targets = [];
    for (const [id, record] of borrowed.entries()) {
      if (hostSessionId !== undefined && record.hostSessionId !== hostSessionId) continue;
      if (taskId !== undefined && record.taskId !== taskId) continue;
      if (filterSet && !filterSet.has(id)) continue;
      borrowed.delete(id);
      targets.push(record);
    }
    return enqueue(async () => {
      const results = [];
      for (const record of targets) {
        results.push(await returnBorrowedRecord(record).catch(() => ({ returned: false, tabId: record.id, closed: false })));
      }
      return results;
    });
  }

  chrome.tabs.onUpdated.addListener((id, change) => {
    const record = owned.get(id);
    if (record && !record.changing && change.groupId !== undefined && change.groupId !== record.groupId) owned.delete(id);
    const b = borrowed.get(id);
    if (b && !b.changing && change.groupId !== undefined && change.groupId !== b.groupId) {
      b.groupId = -1;
      b.userModified = true;
    }
  });
  chrome.tabs.onDetached.addListener(id => { owned.delete(id); borrowed.delete(id); });
  chrome.tabs.onMoved.addListener(id => {
    const record = owned.get(id);
    if (record && !record.changing && record.groupId === -1) owned.delete(id);
    const b = borrowed.get(id);
    if (b && !b.changing) b.userModified = true;
  });
  chrome.tabs.onRemoved.addListener(id => { owned.delete(id); borrowed.delete(id); });
  chrome.windows.onRemoved.addListener(id => {
    const prefix = `${id}\0`;
    for (const key of [...windowGroups.keys()]) {
      if (key.startsWith(prefix)) windowGroups.delete(key);
    }
  });

  return {
    created(tab, hostSessionId = 'default') {
      if (!chrome.tabGroups || !suitable(tab) || tab.groupId !== -1 ||
          !Number.isInteger(tab.id) || !Number.isInteger(tab.windowId)) return Promise.resolve();
      const sid = String(hostSessionId || 'default');
      if (!owned.has(tab.id)) {
        owned.set(tab.id, {
          id: tab.id,
          hostSessionId: sid,
          windowId: tab.windowId,
          groupId: -1,
          groupKey: 'dsh',
          groupTitle: 'Computer Use Win',
          groupColor: 'blue',
          changing: false,
        });
      }
      return working(tab.id, sid);
    },
    working,
    borrow,
    returnBorrowed,
    returnTask,
    getAnchor(id) {
      const r = borrowed.get(id);
      return r ? {
        tabId: r.id,
        hostSessionId: r.hostSessionId,
        taskId: r.taskId,
        originalWindowId: r.originalWindowId,
        originalIndex: r.originalIndex,
        originalGroupId: r.originalGroupId,
        originalPinned: r.originalPinned,
        groupId: r.groupId,
      } : null;
    },
    release(id) {
      const record = owned.get(id);
      return record ? enqueue(() => leave(record)) : Promise.resolve();
    },
    reset() {
      const previous = [...owned.values()];
      const previousBorrowed = [...borrowed.values()];
      owned.clear();
      borrowed.clear();
      return enqueue(async () => {
        for (const record of previous) await leave(record).catch(() => {});
        for (const record of previousBorrowed) await returnBorrowedRecord(record).catch(() => {});
        windowGroups.clear();
      });
    }
  };
})();
