// The browser can still be running an older worker and its cached translations
// after DSH has replaced an unpacked extension with newer files (0.1.1 -> 0.1.2 -> 0.2.0).
globalThis.dshPopupUpdate = (() => {
  const original = ['debugger', 'nativeMessaging', 'storage', 'tabs'];
  const required = [...original, 'alarms', 'sidePanel', 'tabGroups'];
  const optionalLegacy = ['bookmarks', 'contextMenus', 'downloads', 'history', 'sessions', 'topSites'];
  const optional = [...optionalLegacy, 'notifications'];
  const supportedVersions = ['0.1.1', '0.1.2', '0.2.0'];
  const sameSet = (list = [], wanted) => Array.isArray(list) && list.length === wanted.length && wanted.every(name => list.includes(name));
  function oldManifest(manifest) {
    return manifest?.version === '0.1.1' && manifest.manifest_version === 3 && sameSet(manifest.permissions, original) &&
      !manifest.side_panel && !manifest.optional_permissions?.length && !manifest.host_permissions?.length && !manifest.optional_host_permissions?.length;
  }
  function compatibleStagedVersion(beforeVersion, afterVersion) {
    if (afterVersion === beforeVersion) return supportedVersions.includes(afterVersion);
    if (beforeVersion === '0.1.1' && (afterVersion === '0.1.2' || afterVersion === '0.2.0')) return true;
    if (beforeVersion === '0.1.2' && afterVersion === '0.2.0') return true;
    return false;
  }
  function compatibleOptionalPermissions(version, list) {
    if (version === '0.2.0') return sameSet(list, optional);
    return sameSet(list, optionalLegacy) || sameSet(list, optional);
  }
  function stagedManifest(before, after) {
    return after?.manifest_version === 3 && compatibleStagedVersion(before?.version, after.version) && after.key === before.key &&
      after.background?.service_worker === 'sw.js' && after.action?.default_popup === 'popup.html' &&
      after.side_panel?.default_path === 'library.html' && sameSet(after.permissions, required) &&
      compatibleOptionalPermissions(after.version, after.optional_permissions) &&
      !after.host_permissions?.length && !after.optional_host_permissions?.length;
  }
  // Include the disclosure in the popup script. The running extension still
  // has the old i18n catalogue, where these strings do not exist.
  const labels = {
    en: ['Extension update ready', 'Applying the update enables tab groups, the browser side panel and background reconnection. Bookmarks, history, recently closed tabs, top sites, downloads and notifications still need separate permission when used.', 'Apply extension update', 'Later', 'The client is using this browser. Apply the update when the task finishes.', 'Open the extension menu again to check the update.', 'Applying the update reloads the extension to enable 0.2.0 companion panel, tiered access and workflow features with no new required permissions (notifications remain optional).'],
    zh: ['扩展更新已就绪', '应用后将启用标签分组、浏览器侧栏和后台重连。书签、历史记录、最近关闭的标签页、常用网站、下载记录和系统通知，仍在使用时单独请求权限。', '应用扩展更新', '稍后', '客户端正在使用浏览器。请等当前任务结束后再应用更新。', '请重新打开扩展菜单，再检查更新。', '应用后将重新加载扩展以启用 0.2.0 伴侣侧栏、三档授权与工作流功能，不新增必需权限（系统通知仅在使用时单独申请）。'],
  };
  async function check(api, view, readManifest) {
    const loaded = api.runtime.getManifest();
    // A browser restart may already have registered the seven permissions
    // while its persistent service-worker registration still serves old code.
    if (!supportedVersions.includes(loaded?.version) || (!oldManifest(loaded) && !stagedManifest(loaded, loaded)) || api.extension.inIncognitoContext ||
        !api.extension.getViews({ type: 'popup' }).includes(view)) return null;
    const self = await api.management.getSelf();
    if (!self || self.id !== api.runtime.id || self.installType !== 'development' || self.version !== loaded.version) return null;
    const onDisk = await readManifest();
    let capability;
    try { capability = await api.runtime.sendMessage({ type: 'library-pending' }); }
    catch (error) {
      // Chromium versions differ on an unanswered message. A missing or
      // disconnected service worker is not proof that the old worker is running.
      if (!/message port closed before a response was received/i.test(String(error))) return null;
    }
    const capabilityValid = typeof capability?.pending === 'boolean';
    if (capability != null && !capabilityValid) return null;
    const status = await api.runtime.sendMessage({ type: 'status' }).catch(() => null);
    const stagedUpgrade = Boolean(
      status?.version &&
      onDisk?.version &&
      status.version !== onDisk.version &&
      compatibleStagedVersion(status.version, onDisk.version) &&
      stagedManifest({ ...loaded, version: status.version }, onDisk)
    );
    if (capabilityValid && !stagedUpgrade) return 'current';
    if (!stagedUpgrade && (capability != null || !stagedManifest(loaded, onDisk))) return null;
    const access = await api.runtime.sendMessage({ type: 'tab-access-status' });
    const state = status ?? await api.runtime.sendMessage({ type: 'status' });
    if (typeof access?.pending !== 'boolean' || !supportedVersions.includes(state?.version) || typeof state.allowed !== 'boolean' ||
        !['off', 'waiting', 'connected', 'working', 'paused'].includes(state.state) || !Array.isArray(state.tabs) ||
        (state.state === 'paused') !== !state.allowed) return null;
    return access.pending || state.state === 'working' || state.tabs.length || Boolean(state.recording) ? 'busy' : 'idle';
  }
  function install(api, view, doc, readManifest) {
    const section = doc.getElementById('extension-update'), hint = doc.getElementById('update-state');
    const apply = doc.getElementById('apply-extension-update'), later = doc.getElementById('defer-extension-update');
    const [title, disclosure, action, defer, busy, retry, reloadDisclosure] = labels[/^zh\b/i.test(api.i18n.getUILanguage()) ? 'zh' : 'en'];
    doc.getElementById('update-title').textContent = title;
    const isCodeOnlyReload = !oldManifest(api.runtime.getManifest());
    doc.getElementById('update-permissions').textContent = isCodeOnlyReload ? reloadDisclosure : disclosure;
    apply.textContent = action; later.textContent = defer;
    let sequence = 0, dismissed = false, applying = false, current = false;
    async function refresh() {
      if (dismissed || applying || current) return;
      const seq = ++sequence;
      apply.disabled = true;
      const state = await check(api, view, readManifest).catch(() => null);
      if (seq !== sequence || dismissed || applying) return;
      current = state === 'current';
      section.hidden = state !== 'idle' && state !== 'busy'; apply.disabled = state !== 'idle';
      doc.getElementById('library-controls').hidden = !section.hidden || oldManifest(api.runtime.getManifest());
      hint.textContent = state === 'busy' ? busy : '';
    }
    later.addEventListener('click', event => {
      if (!event.isTrusted) return;
      dismissed = true; ++sequence; section.hidden = true;
    });
    apply.addEventListener('click', async event => {
      if (!event.isTrusted || dismissed || applying || section.hidden || apply.disabled || doc.visibilityState !== 'visible') return;
      applying = true; apply.disabled = true;
      const seq = ++sequence;
      try {
        const state = await check(api, view, readManifest);
        if (seq !== sequence || dismissed || doc.visibilityState !== 'visible') return;
        if (state === 'idle') { api.runtime.reload(); return; }
        hint.textContent = state === 'busy' ? busy : retry;
      } catch { hint.textContent = retry; }
      finally { applying = false; if (seq !== sequence && !dismissed) void refresh(); }
    });
    api.runtime.onMessage.addListener(message => {
      if (message?.type === 'changed') {
        if (applying) ++sequence;
        void refresh();
      }
    });
    void refresh();
  }
  return { oldManifest, install };
})();
