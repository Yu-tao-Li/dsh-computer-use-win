const messages = {
  en: {
    title: 'Find pages and downloads', sources: 'Sources', bookmarks: 'Bookmarks', history: 'History', downloads: 'Downloads',
    sessions: 'Recently closed', topSites: 'Most visited', search: 'Search', show: 'Show',
    bookmarkLabel: 'Search bookmarks, or leave this blank for recent bookmarks.',
    historyLabel: 'Search history by page title or web address.',
    privacy: 'Results stay here. A page you open is a new tab. DSH needs your approval to operate it.',
    privateWindow: 'Open this in a regular browser window to use your browsing data.',
    typeSearch: 'Enter a title or web address to search your history.',
    working: 'Finding pages…', empty: 'No matching web pages.', denied: 'Access was not granted. You can try again.',
    failed: 'Could not read this source. Please try again.', openFailed: 'Could not open this page in your browser window.',
    found: count => count === 1 ? '1 page. Select it to open a new tab.' : count + ' pages. Select one to open a new tab.',
    downloadLabel: 'Search downloads by filename or web address.', typeDownload: 'Enter a filename or web address to search downloads.',
    noFiles: 'No matching downloads.', fileCount: n => n === 1 ? '1 download.' : n + ' downloads.',
    reveal: 'Show in folder', notAvailable: 'The file is no longer available at that location. Search again to refresh the list.',
    complete: 'Completed', in_progress: 'In progress', interrupted: 'Interrupted', removed: 'File missing', unknown: 'Status unavailable',
    changed: 'The download records changed. Search again for the current filenames and status.',
    request: 'Search request from DSH', preview: 'Search and preview', decline: 'Decline', share: 'Share selected',
    disclosure: 'Review the matches and select up to 10. Only the items you share go to DSH and may be sent to its model.',
    localNotice: 'Find pages for yourself below. These searches stay here.',
    choose: 'Select the items you want DSH to receive.', shared: 'Selected items shared with DSH.', declined: 'Request declined.',
    expired: 'This request is no longer available.', noMatches: 'No matching items to share.',
    revoke: label => 'Revoke access to ' + label, revoked: label => 'Access to ' + label + ' was revoked.',
  },
  zh: {
    title: '查找网页和下载', sources: '数据来源', bookmarks: '书签', history: '历史记录', downloads: '下载的文件',
    sessions: '最近关闭', topSites: '常用网站', search: '搜索', show: '查看',
    bookmarkLabel: '输入标题或网址搜索书签，留空可查看最近添加的书签。',
    historyLabel: '输入网页标题或网址搜索历史记录。',
    privacy: '查找结果只在这里显示。选中的网页会在新标签页打开，DSH 需要你同意才能操控它。',
    privateWindow: '请在普通浏览器窗口打开此页，以使用你的浏览数据。',
    typeSearch: '请输入标题或网址，再搜索历史记录。',
    working: '正在查找…', empty: '没有找到符合条件的网页。', denied: '尚未获得访问许可。需要时可以重试。',
    failed: '暂时无法读取，请重试。', openFailed: '无法在当前浏览器窗口打开此页。',
    found: count => '找到 ' + count + ' 个网页。点选一项即可在新标签页打开。',
    downloadLabel: '输入文件名或网址搜索下载记录。', typeDownload: '请输入文件名或网址，再搜索下载记录。',
    noFiles: '没有找到符合条件的下载记录。', fileCount: n => '找到 ' + n + ' 条下载记录。',
    reveal: '在文件夹中显示', notAvailable: '原位置已无法显示这个文件。请重新搜索，查看最新记录。',
    complete: '已完成', in_progress: '下载中', interrupted: '已中断', removed: '文件已不存在', unknown: '状态未知',
    changed: '下载记录已变化，请重新搜索以查看当前文件名和状态。',
    request: 'DSH 的搜索请求', preview: '搜索并预览', decline: '拒绝', share: '分享所选结果',
    disclosure: '先查看结果，再勾选最多 10 项。只有你分享的项目才会交给 DSH，并可能发送给它使用的模型。',
    localNotice: '下方可自行查找网页和下载，这些搜索的结果只在这里显示。',
    choose: '勾选你愿意交给 DSH 的项目。', shared: '所选项目已分享给 DSH。', declined: '已拒绝这次请求。',
    expired: '这个请求已失效。', noMatches: '没有可分享的匹配结果。',
    revoke: label => '撤销「' + label + '」权限', revoked: label => '已撤销「' + label + '」权限。',
  },
};

export function ordinaryAddress(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || /[\u0000-\u0020\u007f\\]/.test(value)) return null;
  try {
    const url = new URL(value);
    const hostname = url.hostname.replace(/\.$/, '');
    if (url.username || url.password || hostname === 'chromewebstore.google.com') return null;
    if (hostname === 'chrome.google.com' && decodeURIComponent(url.pathname).toLowerCase().startsWith('/webstore')) return null;
    if (hostname === 'microsoftedge.microsoft.com' && decodeURIComponent(url.pathname).toLowerCase().startsWith('/addons')) return null;
    return url.href;
  } catch { return null; }
}

export async function normalWindow(api) {
  if (api.extension.inIncognitoContext) return null;
  const [tab, win] = await Promise.all([api.tabs.getCurrent(), api.windows.getCurrent()]);
  if (!win || !Number.isInteger(win.id) || win.id < 0 || win.incognito !== false || win.type !== 'normal') return null;
  if (tab && (tab.incognito !== false || tab.windowId !== win.id)) return null;
  return win.id;
}

function fileResult(row) {
  if (!Number.isSafeInteger(row.id) || row.id < 0 || row.incognito !== false || typeof row.filename !== 'string' || !row.filename) return null;
  const filename = row.filename;
  const state = row.state === 'complete' && row.exists === false ? 'removed' : row.state;
  return { id: row.id, filename, title: filename.split(/[\\/]/).pop() || filename, state,
    canReveal: row.state === 'complete' && row.exists === true };
}

const sources = ['bookmarks', 'history', 'sessions', 'topSites', 'downloads'];
export async function findPages(api, source, query, windowId) {
  const text = query.trim();
  if (!sources.includes(source) || !Number.isInteger(windowId) || windowId < 0 || api.extension.inIncognitoContext) return { state: 'privateWindow' };
  if (source === 'history' && !text) return { state: 'typeSearch' };
  if (source === 'downloads' && !text) return { state: 'typeDownload' };
  // Chrome requires the permission request to start in the user's button event.
  if (!await api.permissions.request({ permissions: [source] })) return { state: 'denied' };
  if (await normalWindow(api) !== windowId) return { state: 'privateWindow' };
  let rows;
  switch (source) {
    case 'downloads': {
      const records = await api.downloads.search({ query: text.split(/\s+/), orderBy: ['-startTime'], limit: 50 });
      const items = records.slice(0, 50).map(fileResult).filter(Boolean);
      return { state: items.length ? 'fileCount' : 'noFiles', items };
    }
    case 'bookmarks':
      rows = text ? await api.bookmarks.search(text) : await api.bookmarks.getRecent(50);
      break;
    case 'history':
      rows = await api.history.search({ text, startTime: 0, maxResults: 50 });
      break;
    case 'sessions': {
      const sessions = await api.sessions.getRecentlyClosed({ maxResults: 25 });
      // A closed window may include unrelated tabs and form state. Only use single-tab URLs.
      rows = sessions.filter(entry => entry.tab && !entry.window).map(entry => entry.tab);
      break;
    }
    case 'topSites':
      rows = await api.topSites.get();
      break;
  }
  const items = [], seen = new Set();
  for (const row of rows) {
    const url = ordinaryAddress(row.url);
    if (!url || row.incognito || seen.has(url)) continue;
    seen.add(url);
    items.push({ title: row.title || new URL(url).hostname, url });
    if (items.length >= 50) break;
  }
  return { state: items.length ? 'found' : 'empty', items };
}

export async function openPage(api, value, windowId) {
  const url = ordinaryAddress(value);
  if (!url || !Number.isInteger(windowId) || windowId < 0 || await normalWindow(api) !== windowId) return false;
  await api.tabs.create({ url, windowId, active: true });
  return true;
}

export async function showDownload(api, item, windowId) {
  if (!Number.isInteger(windowId) || windowId < 0 || !Number.isSafeInteger(item.id) || item.id < 0 || await normalWindow(api) !== windowId) return false;
  const [record] = await api.downloads.search({ id: item.id });
  const current = record && fileResult(record);
  if (!current?.canReveal || current.id !== item.id || current.filename !== item.filename) return false;
  api.downloads.show(current.id);
  return true;
}

export function forReview(source, items, query) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  return items.filter(item => {
    const text = (source === 'downloads' ? item.title : item.title + ' ' + item.url).toLowerCase();
    return terms.every(term => text.includes(term));
  }).map(item => source === 'downloads' ? { filename: item.title, state: item.state } : { title: item.title, url: item.url });
}

function installReview(copy, windowId) {
  const get = id => document.getElementById(id);
  const box = get('review'), choices = get('choices'), share = get('share'), preview = get('preview'), status = get('review-state');
  const send = (type, extra = {}) => chrome.runtime.sendMessage({ type: 'library-review-' + type, ...extra });
  let pending, token, timer, refreshSequence = 0, actionSequence = 0;
  get('request-heading').textContent = copy.request;
  get('request-disclosure').textContent = copy.disclosure;
  get('decline').textContent = copy.decline;
  preview.textContent = copy.preview;
  share.textContent = copy.share;
  function clearPreview() {
    actionSequence++; token = undefined; choices.replaceChildren(); status.textContent = '';
    share.hidden = share.disabled = true; preview.disabled = false;
  }
  async function refresh() {
    const run = ++refreshSequence;
    const next = await send('status').catch(() => null);
    if (run !== refreshSequence) return;
    if (next?.status === 'pending' && next.requestId === pending?.requestId && next.expiresAt > Date.now()) return;
    const wasPending = Boolean(pending);
    clearTimeout(timer); clearPreview();
    pending = next?.status === 'pending' && next.expiresAt > Date.now() ? next : null;
    box.hidden = !pending;
    get('privacy').textContent = pending ? copy.localNotice : copy.privacy;
    if (!pending) {
      if (wasPending && !get('review-result').textContent) get('review-result').textContent = copy.expired;
      return;
    }
    get('review-result').textContent = '';
    get('request-details').textContent = copy[pending.source] + ' · ' + pending.query;
    timer = setTimeout(() => void refresh(), Math.max(1, pending.expiresAt - Date.now() + 5));
  }
  function selected() { return [...choices.querySelectorAll('input:checked')].map(input => Number(input.value)); }
  function choice(item, index) {
    const row = document.createElement('li'), label = document.createElement('label'), input = document.createElement('input');
    const text = document.createElement('span'), detail = document.createElement('small');
    input.type = 'checkbox'; input.value = String(index);
    text.dir = 'auto'; text.textContent = item.title || item.filename;
    detail.textContent = item.url || copy[item.state] || copy.unknown;
    text.append(detail); label.append(input, text); row.append(label); return row;
  }
  choices.addEventListener('change', () => {
    const count = selected().length;
    share.disabled = count === 0;
    for (const entry of choices.querySelectorAll('input')) entry.disabled = !entry.checked && count >= 10;
  });
  preview.addEventListener('click', async event => {
    if (!event.isTrusted || !pending || preview.disabled) return;
    const { source, query, requestId } = pending;
    clearPreview(); const count = actionSequence; preview.disabled = true; status.textContent = copy.working;
    try {
      const result = await findPages(chrome, source, query, windowId);
      if (count !== actionSequence) return;
      if (!result.items) { status.textContent = copy[result.state] || copy.failed; return; }
      const shown = await send('preview', { requestId, items: forReview(source, result.items, query) });
      if (count !== actionSequence) return;
      if (shown?.status !== 'preview') { await refresh(); return; }
      token = shown.token;
      choices.replaceChildren(...shown.items.map(choice));
      status.textContent = shown.items.length ? copy.choose : copy.noMatches;
      share.hidden = shown.items.length === 0;
    } catch { if (count === actionSequence) status.textContent = copy.failed; }
    finally { if (count === actionSequence) preview.disabled = false; }
  });
  async function finish(mode) {
    if (!pending) return;
    const requestId = pending.requestId;
    const indices = selected();
    if (mode === 'share' && (!token || !indices.length || indices.length > 10)) return;
    try {
      if (await normalWindow(chrome) !== windowId || pending?.requestId !== requestId) return;
      const answer = await send(mode, { requestId, ...(mode === 'share' ? { token, indices } : {}) });
      get('review-result').textContent = answer?.status === 'ready' ? copy.shared : answer?.status === 'declined' ? copy.declined : copy.expired;
    } catch { get('review-result').textContent = copy.failed; }
    await refresh();
  }
  share.addEventListener('click', event => { if (event.isTrusted && !share.disabled) void finish('share'); });
  get('decline').addEventListener('click', event => { if (event.isTrusted) void finish('decline'); });
  chrome.runtime.onMessage.addListener(message => { if (message?.type === 'library-state-changed') void refresh(); });
  chrome.permissions.onRemoved.addListener(change => { if (pending && change.permissions?.includes(pending.source)) clearPreview(); });
  void refresh();
}

async function start() {
  const lang = /^zh\b/i.test(chrome.i18n.getUILanguage()) ? 'zh' : 'en';
  const copy = messages[lang];
  const byId = id => document.getElementById(id);
  const nav = byId('sources'), form = byId('search'), input = byId('query'), submit = byId('submit');
  const buttons = [...nav.querySelectorAll('button')], status = byId('status'), list = byId('results');
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  document.title = byId('heading').textContent = copy.title;
  byId('privacy').textContent = copy.privacy;
  nav.setAttribute('aria-label', copy.sources);
  for (const button of buttons) button.textContent = copy[button.dataset.source];
  const windowId = await normalWindow(chrome).catch(() => null);
  if (windowId === null) { status.textContent = copy.privateWindow; return; }
  installReview(copy, windowId);
  let source = 'bookmarks', sequence = 0, downloadListener, grantCheck = 0;
  const revoke = byId('revoke');
  async function showGrant() {
    const check = ++grantCheck, key = source;
    revoke.hidden = true;
    const granted = await chrome.permissions.contains({ permissions: [key] }).catch(() => false);
    if (grantCheck === check) {
      revoke.textContent = copy.revoke(copy[key]);
      revoke.hidden = !granted;
    }
  }
  function clear() {
    sequence++;
    if (downloadListener) chrome.downloads?.onChanged?.removeListener(downloadListener);
    downloadListener = undefined;
    list.replaceChildren();
    status.textContent = '';
  }
  function showForm() {
    form.hidden = !['history', 'bookmarks', 'downloads'].includes(source);
    byId('label').textContent = ({ history: copy.historyLabel, downloads: copy.downloadLabel })[source] || copy.bookmarkLabel;
    submit.textContent = source === 'bookmarks' && !input.value.trim() ? copy.show : copy.search;
  }
  function renderItem(item) {
    const row = document.createElement('li'), button = document.createElement('button');
    const title = document.createElement('strong'), address = document.createElement('small');
    button.type = 'button';
    button.className = 'result';
    title.dir = 'auto';
    title.textContent = item.title;
    address.textContent = item.url;
    button.append(title, address);
    button.addEventListener('click', async event => {
      if (!event.isTrusted || button.disabled) return;
      button.disabled = true;
      try {
        if (!await openPage(chrome, item.url, windowId)) status.textContent = copy.openFailed;
      } catch { status.textContent = copy.openFailed; }
      finally { button.disabled = false; }
    });
    row.append(button);
    return row;
  }
  function renderFile(item) {
    const row = document.createElement('li'), title = document.createElement('strong');
    const path = document.createElement('small'), state = document.createElement('small');
    row.className = 'file';
    title.dir = 'auto';
    title.textContent = item.title;
    path.dir = 'ltr';
    path.textContent = item.filename;
    state.textContent = ['complete', 'in_progress', 'interrupted', 'removed'].includes(item.state) ? copy[item.state] : copy.unknown;
    row.append(title, path, state);
    if (item.canReveal) {
      const reveal = document.createElement('button');
      reveal.type = 'button';
      reveal.textContent = copy.reveal;
      reveal.addEventListener('click', async event => {
        if (!event.isTrusted || reveal.disabled) return;
        reveal.disabled = true;
        try {
          if (!await showDownload(chrome, item, windowId)) status.textContent = copy.notAvailable;
        } catch { status.textContent = copy.notAvailable; }
        finally { reveal.disabled = false; }
      });
      row.append(reveal);
    }
    return row;
  }
  async function load() {
    clear();
    const request = sequence;
    status.textContent = copy.working;
    try {
      const { state, items = [] } = await findPages(chrome, source, input.value, windowId);
      if (request !== sequence) return;
      list.replaceChildren(...items.map(source === 'downloads' ? renderFile : renderItem));
      status.textContent = typeof copy[state] === 'function' ? copy[state](items.length) : copy[state];
      if (source === 'downloads' && items.length) {
        const listed = new Set(items.map(item => item.id));
        downloadListener = delta => {
          if (listed.has(delta.id) && (delta.state || delta.exists || delta.filename)) {
            clear();
            status.textContent = copy.changed;
          }
        };
        chrome.downloads.onChanged.addListener(downloadListener);
      }
    } catch { if (request === sequence) status.textContent = copy.failed; }
  }
  for (const button of buttons) button.addEventListener('click', event => {
    if (!event.isTrusted) return;
    clear();
    source = button.dataset.source;
    for (const other of buttons) other.setAttribute('aria-pressed', String(other === button));
    input.value = '';
    showForm(); void showGrant();
    if (form.hidden) void load();
    else input.focus();
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (event.isTrusted) void load();
  });
  input.addEventListener('input', () => { clear(); showForm(); });
  revoke.addEventListener('click', async event => {
    if (!event.isTrusted || revoke.disabled) return;
    const key = source;
    revoke.disabled = true;
    try {
      if (await normalWindow(chrome) === windowId && await chrome.permissions.remove({ permissions: [key] }) && source === key) {
        clear(); status.textContent = copy.revoked(copy[key]);
      }
    } catch { if (source === key) status.textContent = copy.failed; }
    finally { revoke.disabled = false; void showGrant(); }
  });
  chrome.permissions.onAdded.addListener(change => { if (change.permissions?.includes(source)) void showGrant(); });
  chrome.permissions.onRemoved.addListener(change => { if (change.permissions?.includes(source)) { clear(); void showGrant(); } });
  document.addEventListener('visibilitychange', () => { if (document.hidden && source === 'downloads') clear(); });
  showForm(); void showGrant();
  nav.hidden = false;
}

if (typeof document !== 'undefined') void start();
