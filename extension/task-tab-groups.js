// A visual marker for tabs opened by this worker. A matching title alone never
// makes an existing group or tab ours.
globalThis.dshTaskTabGroups = (() => {
  const owned = new Map();
  const windowGroups = new Map();
  let pending = Promise.resolve();

  function enqueue(work) {
    // Chrome can reject tab strip edits while the user is dragging or closing
    // a tab. That must not interrupt the browser task or block later cleanup.
    pending = pending.then(work).catch(() => {});
    return pending;
  }

  async function stillOurGroup(groupId, windowId) {
    if (groupId === undefined) return false;
    const group = await chrome.tabGroups.get(groupId).catch(() => null);
    return group?.windowId === windowId && group.title === 'DSH' && group.color === 'blue' && !group.shared;
  }

  function suitable(tab) {
    const address = tab?.pendingUrl || tab?.url;
    return tab && !tab.incognito && !tab.pinned && !(tab.splitViewId >= 0) &&
      (!address || dshDebugPolicy.urls(address, true));
  }

  function working(id) {
    const record = owned.get(id);
    if (!record) return Promise.resolve();
    return enqueue(async () => {
      if (owned.get(id) !== record) return;
      const groupId = windowGroups.get(record.windowId);
      let reuse = await stillOurGroup(groupId, record.windowId);
      if (reuse) {
        const members = await chrome.tabs.query({ groupId, windowId: record.windowId });
        reuse = members.some(tab => owned.get(tab.id)?.groupId === groupId);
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
        } else {
          record.groupId = await chrome.tabs.group({ tabIds: id, createProperties: { windowId: tab.windowId } });
          const fresh = await chrome.tabGroups.get(record.groupId);
          if (fresh.title || fresh.shared || fresh.windowId !== tab.windowId) return;
          try {
            await chrome.tabGroups.update(record.groupId, { title: 'DSH', color: 'blue' });
          } catch (error) {
            if ((await chrome.tabs.get(id)).groupId === record.groupId) await chrome.tabs.ungroup(id);
            record.groupId = -1;
            throw error;
          }
          windowGroups.set(tab.windowId, record.groupId);
        }
      } finally {
        record.changing = false;
      }
    });
  }

  async function leave(record) {
    const groupId = record.groupId;
    if (groupId === -1) return;
    if (!await stillOurGroup(groupId, record.windowId)) {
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

  chrome.tabs.onUpdated.addListener((id, change) => {
    const record = owned.get(id);
    if (record && !record.changing && change.groupId !== undefined && change.groupId !== record.groupId) owned.delete(id);
  });
  chrome.tabs.onDetached.addListener(id => owned.delete(id));
  chrome.tabs.onMoved.addListener(id => {
    const record = owned.get(id);
    if (record && !record.changing && record.groupId === -1) owned.delete(id);
  });
  chrome.tabs.onRemoved.addListener(id => owned.delete(id));
  chrome.windows.onRemoved.addListener(id => windowGroups.delete(id));

  return {
    created(tab) {
      if (!chrome.tabGroups || !suitable(tab) || tab.groupId !== -1 ||
          !Number.isInteger(tab.id) || !Number.isInteger(tab.windowId)) return Promise.resolve();
      if (!owned.has(tab.id)) owned.set(tab.id, { id: tab.id, windowId: tab.windowId, groupId: -1, changing: false });
      return working(tab.id);
    },
    working,
    release(id) {
      const record = owned.get(id);
      return record ? enqueue(() => leave(record)) : Promise.resolve();
    },
    reset() {
      const previous = [...owned.values()];
      owned.clear();
      return enqueue(async () => {
        for (const record of previous) await leave(record).catch(() => {});
        windowGroups.clear();
      });
    }
  };
})();
