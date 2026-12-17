// Local mod: the activity dashboard page. A live card for a record whose tab is
// still open (active while DSH is operating, idle otherwise), the latest nine
// records on the home view, a full history view (all retained records,
// searchable), and a session view: running records are live-only (LIVE frames
// while active, last frame while idle); finished records are a slideshow replay.
(() => {
  const $ = id => document.getElementById(id);
  const RECENT_LIMIT = 9;
  const RECORDING_KEY = 'wcuRecordingEnabled';
  let toastTimer = null;
  function showToast(text) {
    const el = $('action-toast');
    if (!el) return;
    el.textContent = text;
    el.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; toastTimer = null; }, 3200);
  }
  const params = new URLSearchParams(location.search);
  const historyMode = params.get('view') === 'history';
  let recordingEnabled = false;
  let liveWanted = false;
  let index = [];
  let currentView = historyMode ? 'history' : 'home';
  let detailOrigin = 'home';
  let task = null;
  let cursor = 0;
  let total = 1;
  let playing = false;
  let speed = 1;
  let raf = 0;
  let lastTick = 0;
  let livePort = null;
  let liveImg = null;
  let liveTaskId = null;
  let coverObserver = null;

  const clock = ms => {
    const s = Math.max(0, Math.floor(ms / 1000));
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  };
  const hostOf = url => {
    try {
      const u = new URL(url);
      return u.host + (u.pathname && u.pathname !== '/' ? u.pathname : '');
    } catch { return String(url || ''); }
  };
  const ago = ts => {
    const d = Date.now() - ts;
    if (d < 60000) return '刚刚';
    if (d < 3600000) return Math.floor(d / 60000) + ' 分钟前';
    if (d < 86400000) return Math.floor(d / 3600000) + ' 小时前';
    const t = new Date(ts);
    return (t.getMonth() + 1) + '-' + t.getDate() + ' ' + String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0');
  };
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const taskCover = t => {
    if (!t) return null;
    if (t.cover) return t.cover;
    const steps = Array.isArray(t.steps) ? t.steps : [];
    for (let i = steps.length - 1; i >= 0; i--) if (steps[i] && steps[i].img) return steps[i].img;
    return null;
  };

  // ---- live frame port from the service worker ----
  function sendLiveWatch() {
    try { livePort?.postMessage({ type: 'live-watch', visible: document.visibilityState === 'visible' }); } catch { }
  }
  function connectLive() {
    if (!liveWanted || livePort) return;
    try {
      const port = chrome.runtime.connect({ name: 'dsh-dashboard' });
      livePort = port;
      port.onMessage.addListener(onPortMessage);
      port.onDisconnect.addListener(() => {
        if (livePort !== port) return;
        livePort = null; liveImg = null; liveTaskId = null;
        if (liveWanted) setTimeout(connectLive, 1200);
      });
      sendLiveWatch();
    } catch { if (liveWanted) setTimeout(connectLive, 2000); }
  }
  function disconnectLive() {
    liveWanted = false;
    if (livePort) { try { livePort.disconnect(); } catch { } livePort = null; }
    liveImg = null; liveTaskId = null;
  }
  function syncLive() {
    // Only the plain home URL is accepted by the service-worker live port;
    // any other query (e.g. ?view=home) must not start a reconnect loop.
    liveWanted = recordingEnabled && !historyMode && params.toString() === '';
    if (liveWanted) connectLive(); else disconnectLive();
  }
  function onPortMessage(message) {
    if (!message || message.type !== 'live-frame') return;
    if (!recordingEnabled) return;
    liveImg = message.img;
    liveTaskId = message.taskId;
    if (task && task.id === message.taskId && !$('detail-view').hidden) renderFrame();
    if (!$('list-view').hidden) updateLiveThumb(message.taskId, message.img);
  }
  function updateLiveThumb(taskId, img) {
    for (const card of document.querySelectorAll('.live-card')) {
      if (card.dataset.id !== taskId) continue;
      const box = card.querySelector('.live-thumb');
      if (!box) continue;
      let target = box.querySelector('img');
      if (!target) { box.replaceChildren(); target = document.createElement('img'); target.alt = ''; box.append(target); }
      target.src = img;
    }
  }

  function tickElapsed() {
    const now = Date.now();
    for (const n of document.querySelectorAll('.elapsed[data-start]')) {
      const start = Number(n.dataset.start) || now;
      n.textContent = (n.dataset.prefix || '已进行 ') + clock(Math.max(0, now - start)) + (n.dataset.suffix || '');
    }
    if (task && task.running && $('d-duration')) {
      $('d-duration').textContent = (task.active ? '进行中 · 已用 ' : '空闲 · 已用 ') + clock(now - task.startedAt);
    }
  }
  setInterval(tickElapsed, 500);

  async function loadIndex() {
    try {
      index = globalThis.dshRecordStore ? await globalThis.dshRecordStore.listIndex() : [];
    } catch { index = []; }
    $('clear-all').hidden = index.length === 0;
    renderLive();
    if (currentView === 'history') renderHistory();
    else if (currentView === 'home') renderList();
  }

  function elapsedSpan(item, prefixForActive, suffixForIdle) {
    const sp = el('span', 'elapsed');
    if (item.active) {
      sp.dataset.start = String(item.startedAt || Date.now());
      sp.dataset.prefix = prefixForActive || '已进行 ';
    } else {
      sp.dataset.start = String(item.lastActiveAt || item.startedAt || Date.now());
      sp.dataset.prefix = '上次操作 ';
      sp.dataset.suffix = suffixForIdle || ' 前';
    }
    return sp;
  }

  function watchTab(tabId) {
    if (typeof tabId !== 'number') return;
    chrome.tabs.update(tabId, { active: true }).then(() => chrome.tabs.get(tabId)).then(tab => chrome.windows.update(tab.windowId, { focused: true })).catch(() => { });
  }
  function doStop(tabId) {
    const message = (Number.isInteger(tabId) && tabId > 0)
      ? { type: 'dashboard-stop-tab', tabId }
      : { type: 'dashboard-stop' };
    chrome.runtime.sendMessage(message).then(res => {
      if (res && res.ok === false) showToast('停止此页失败：' + (res.error || '未知错误'));
    }).catch(err => showToast('停止此页失败：' + (err?.message || '扩展后台无响应')));
  }

  async function renderLive() {
    const running = index.filter(item => item.running);
    const box = $('live-cards');
    box.replaceChildren();
    if (!recordingEnabled || currentView !== 'home' || running.length === 0) { $('live-view').hidden = true; return; }
    $('live-view').hidden = false;
    const actives = running.filter(i => i.active).length;
    $('live-count').textContent = running.length > 1 ? running.length + ' 个任务' : (actives ? '' : '（空闲）');
    const taskMap = new Map();
    await Promise.all(running.map(async item => {
      try { taskMap.set(item.id, await globalThis.dshRecordStore.getTask(item.id)); } catch { }
    }));
    for (const item of running) {
      const t = taskMap.get(item.id);
      const steps = Array.isArray(t?.steps) ? t.steps : [];
      const lastStep = steps[steps.length - 1];
      const active = Boolean(item.active);
      const card = el('div', 'live-card');
      card.dataset.id = item.id;
      const thumb = el('div', 'live-thumb');
      const cover = (active && liveTaskId === item.id && liveImg) ? liveImg : (taskCover(t) || item.cover || null);
      if (cover) {
        const img = document.createElement('img');
        img.src = cover;
        img.alt = '';
        thumb.append(img);
      } else {
        thumb.append(el('span', 'none', '无截图'));
      }
      const info = el('div', 'live-info');
      const head = el('div', 'live-status');
      if (active) head.append(el('i', 'pulse'), document.createTextNode('正在操作'));
      else head.append(el('i', 'idle-dot'), document.createTextNode('空闲'));
      info.append(head);
      info.append(el('div', 'title', item.title || hostOf(item.url) || '(未命名)'));
      info.append(el('div', 'step', (lastStep
        ? (active ? '第 ' + steps.length + ' 步 · ' : '停留在「') + (lastStep.label || '') + (active ? '' : '」')
        : '准备中…')));
      const foot = el('div', 'live-foot');
      foot.append(elapsedSpan(item));
      const watch = el('button', '', 'Watch');
      watch.title = '切到这个网页看实时操作';
      watch.addEventListener('click', e => { e.stopPropagation(); watchTab(item.tabId); });
      foot.append(watch);
      const stopBtn = el('button', '', '停止此页');
      stopBtn.title = '停止 DSH 对此页面的控制（本轮停止；其他页权限保留，下一轮自动恢复）';
      stopBtn.addEventListener('click', e => { e.stopPropagation(); doStop(item.tabId); });
      foot.append(stopBtn);
      info.append(foot);
      card.append(thumb, info);
      card.addEventListener('click', () => { void openTask(item.id); });
      box.append(card);
    }
    tickElapsed();
  }

  // Shared card for the home list and the full history list. A record's
  // screenshot lives in its own wcuTask:<id> entry (the index only carries a
  // hasCover flag); legacy entries may still have item.cover inline.
  function buildCard(item) {
    const card = el('div', 'card');
    card.dataset.taskId = item.id;
    card._item = item;
    const thumb = el('div', 'thumb');
    if (item.cover) {
      const img = document.createElement('img');
      img.src = item.cover;
      img.alt = '';
      thumb.append(img);
    } else {
      thumb.append(el('span', 'none', '无截图'));
    }
    const info = el('div', 'info');
    info.append(el('div', 'title', item.title || hostOf(item.url) || '(未命名)'));
    info.append(el('div', 'host', hostOf(item.url) || ''));
    const foot = el('div', 'foot');
    if (item.running) {
      const run = el('span', 'run');
      if (item.active) run.append(el('i', 'pulse'), document.createTextNode('进行中'));
      else { run.classList.add('idle'); run.append(el('i', 'idle-dot'), document.createTextNode('空闲')); }
      foot.append(run);
      foot.append(elapsedSpan(item, '已用 '));
    } else {
      foot.append(el('span', '', ago(item.startedAt)));
      foot.append(el('span', '', item.count + ' 步'));
    }
    info.append(foot);
    card.append(thumb, info);
    card.addEventListener('click', () => { void openTask(item.id); });
    return card;
  }

  function applyCardCover(card, src) {
    if (!src || !card) return;
    const thumb = card.querySelector('.thumb');
    if (!thumb) return;
    thumb.replaceChildren();
    const img = document.createElement('img');
    img.src = src;
    img.alt = '';
    thumb.append(img);
  }

  async function loadCardCover(card, item) {
    if (!card || !item || item.cover) return;
    try {
      const t = await globalThis.dshRecordStore.getTask(item.id);
      const img = taskCover(t);
      if (img) applyCardCover(card, img);
    } catch { }
  }

  function hydrateCovers(container, { lazy = false } = {}) {
    if (coverObserver) { coverObserver.disconnect(); coverObserver = null; }
    const cards = [...container.querySelectorAll('.card[data-task-id]')];
    if (!lazy || typeof IntersectionObserver !== 'function') {
      for (const card of cards) {
        const item = card._item;
        if (item && !item.cover) void loadCardCover(card, item);
      }
      return;
    }
    coverObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const card = entry.target;
        coverObserver?.unobserve(card);
        const item = card._item;
        if (item && !item.cover) void loadCardCover(card, item);
      }
    }, { rootMargin: '240px 0px' });
    for (const card of cards) {
      const item = card._item;
      if (item && !item.cover) coverObserver.observe(card);
    }
  }

  function renderList() {
    const cards = $('cards');
    cards.replaceChildren();
    const recent = index.slice(0, RECENT_LIMIT);
    $('empty').hidden = recent.length > 0;
    $('recent-title').hidden = recent.length === 0;
    for (const item of recent) cards.append(buildCard(item));
    hydrateCovers(cards);
    tickElapsed();
  }

  function renderHistory() {
    const cards = $('history-cards');
    if (!cards) return;
    cards.replaceChildren();
    if (coverObserver) { coverObserver.disconnect(); coverObserver = null; }
    const q = String($('history-search')?.value || '').trim().toLowerCase();
    const all = index;
    const list = q
      ? all.filter(item => `${item.title || ''} ${item.url || ''}`.toLowerCase().includes(q))
      : all;
    $('history-count').textContent = q ? `${list.length} / ${all.length} 条` : `${all.length} 条`;
    $('history-empty').hidden = list.length > 0;
    for (const item of list) cards.append(buildCard(item));
    hydrateCovers(cards, { lazy: true });
    tickElapsed();
  }

  function setView(mode) {
    // mode: 'home' | 'history' | 'detail'
    currentView = mode;
    $('detail-view').hidden = mode !== 'detail';
    $('history-view').hidden = mode !== 'history';
    $('list-view').hidden = mode !== 'home';
    $('open-history').hidden = mode === 'history';
    if (mode !== 'home') $('live-view').hidden = true;
  }

  function updateRecordingUI() {
    const banner = $('recording-banner');
    if (!banner) return;
    banner.hidden = false;
    banner.classList.toggle('on', recordingEnabled);
    $('recording-banner-text').textContent = recordingEnabled
      ? '● 正在记录操作记录（仅保存在本机）'
      : '操作记录未开启：不会记录或截图。开启后会保存步骤与截图到本机（最多保留 1024 条、30 天、约 512MB，任一超限自动清理最旧）；输入框与嵌入内容会先在本机涂黑，隐私遮挡或无法确认时跳过该帧。';
    const btn = $('recording-toggle');
    if (btn) btn.textContent = recordingEnabled ? '停止录制' : '开启录制';
  }
  async function loadRecordingState() {
    try {
      const got = await chrome.storage.local.get(RECORDING_KEY);
      recordingEnabled = got[RECORDING_KEY] === true;
    } catch { recordingEnabled = false; }
    updateRecordingUI();
    syncLive();
    renderLive();
  }

  function updateDetailButtons() {
    if (!task) return;
    $('delete-btn').hidden = false;
    $('watch-btn').hidden = !(typeof task.tabId === 'number');
    $('stop-btn').hidden = !task.running;
    for (const id of ['play', 'progress', 'speeds']) $(id).hidden = Boolean(task.running);
  }

  function fillDetail(steps) {
    const t = task;
    $('d-title').textContent = t.title || hostOf(t.url) || '(未命名)';
    $('d-url').textContent = t.url || '';
    const t0 = new Date(t.startedAt);
    $('d-time').textContent = (t0.getMonth() + 1) + '-' + t0.getDate() + ' ' + String(t0.getHours()).padStart(2, '0') + ':' + String(t0.getMinutes()).padStart(2, '0');
    $('d-duration').textContent = t.running
      ? ((t.active ? '进行中 · 已用 ' : '空闲 · 已用 ') + clock(Date.now() - t.startedAt))
      : '用时 ' + clock(t.duration);
    $('d-count').textContent = steps.length + ' 步';
    total = Math.max(1, steps.length ? steps[steps.length - 1].t : 1);
    const slider = $('progress');
    slider.max = String(total);
    const list = $('steps');
    const scrollTop = list.scrollTop;
    list.replaceChildren();
    steps.forEach((step, i) => {
      const li = el('li');
      li.dataset.idx = String(i);
      li.append(el('span', 'st', clock(step.t)));
      li.append(el('span', 'lb', step.label || ''));
      li.addEventListener('click', () => {
        if (task && task.running) return;
        stop();
        cursor = step.t;
        renderFrame();
      });
      list.append(li);
    });
    list.scrollTop = scrollTop;
    updateDetailButtons();
  }

  async function openTask(id) {
    let t = null;
    try { t = await globalThis.dshRecordStore.getTask(id); } catch { }
    if (!t) return;
    detailOrigin = currentView === 'history' ? 'history' : 'home';
    task = t;
    stop();
    setView('detail');
    const steps = task.steps || [];
    fillDetail(steps);
    cursor = task.running ? total : 0;
    $('progress').value = String(cursor);
    renderFrame();
  }

  async function refreshCurrent() {
    if (!task) return;
    let t = null;
    try { t = await globalThis.dshRecordStore.getTask(task.id); } catch { }
    if (!t) {
      task = null;
      stop();
      setView(detailOrigin);
      void loadIndex();
      return;
    }
    const wasRunning = Boolean(task.running);
    task = t;
    const steps = task.steps || [];
    fillDetail(steps);
    if (task.running) cursor = total;
    else if (wasRunning && !task.running) cursor = 0; // just finished: switch to replay from the start
    cursor = Math.min(cursor, total);
    renderFrame();
  }

  function frameIndex() {
    const steps = task?.steps || [];
    let idx = 0;
    for (let i = 0; i < steps.length; i++) if (steps[i].t <= cursor) idx = i;
    return idx;
  }

  function renderFrame() {
    if (!task) return;
    const steps = task.steps || [];
    const frame = $('frame');
    if (task.running) {
      // Live view only: no replay here until the record has finished.
      let img = null;
      if (task.active && liveImg && liveTaskId === task.id) img = liveImg;
      if (!img) for (let i = steps.length - 1; i >= 0; i--) if (steps[i].img) { img = steps[i].img; break; }
      if (!img) img = task.cover || null;
      if (img) { frame.src = img; frame.style.visibility = 'visible'; $('frame-empty').hidden = true; }
      else { frame.removeAttribute('src'); frame.style.visibility = 'hidden'; $('frame-empty').hidden = false; }
      $('clock').textContent = task.active && liveWanted ? '● LIVE' : (task.active ? '历史记录 · 无实时通道' : '空闲 · 等待操作继续');
      const lastIdx = String(Math.max(0, steps.length - 1));
      for (const li of $('steps').children) li.classList.toggle('active', li.dataset.idx === lastIdx);
      return;
    }
    const idx = frameIndex();
    let img = steps[idx]?.img || null;
    if (!img) for (let i = idx; i >= 0; i--) if (steps[i].img) { img = steps[i].img; break; }
    if (!img) for (let i = idx + 1; i < steps.length; i++) if (steps[i].img) { img = steps[i].img; break; }
    if (img) { frame.src = img; frame.style.visibility = 'visible'; $('frame-empty').hidden = true; }
    else { frame.removeAttribute('src'); frame.style.visibility = 'hidden'; $('frame-empty').hidden = false; }
    $('progress').value = String(cursor);
    $('clock').textContent = clock(cursor) + ' / ' + clock(total);
    for (const li of $('steps').children) li.classList.toggle('active', li.dataset.idx === String(idx));
  }

  function tick(now) {
    if (!playing) return;
    const dt = Math.min(200, now - lastTick);
    lastTick = now;
    cursor = Math.min(total, cursor + dt * speed);
    renderFrame();
    if (cursor >= total) { stop(); return; }
    raf = requestAnimationFrame(tick);
  }

  function play() {
    if (!task || task.running) return;
    if (cursor >= total) cursor = 0;
    playing = true;
    $('play').textContent = '⏸';
    lastTick = performance.now();
    raf = requestAnimationFrame(tick);
  }
  function stop() {
    playing = false;
    cancelAnimationFrame(raf);
    $('play').textContent = '▶';
  }

  $('play').addEventListener('click', () => { if (playing) stop(); else play(); });
  $('progress').addEventListener('input', e => { if (task && task.running) return; cursor = Number(e.target.value); renderFrame(); });
  $('watch-btn').addEventListener('click', () => { watchTab(task && task.tabId); });
  $('stop-btn').addEventListener('click', () => { doStop(task && task.tabId); });
  $('back').addEventListener('click', () => {
    stop();
    task = null;
    cursor = 0;
    setView(detailOrigin);
    void loadIndex();
  });
  $('refresh').addEventListener('click', () => { if (task) { void refreshCurrent(); } else void loadIndex(); });
  $('history-search')?.addEventListener('input', () => { renderHistory(); });
  $('speeds').addEventListener('click', e => {
    const btn = e.target.closest('button[data-speed]');
    if (!btn) return;
    speed = Number(btn.dataset.speed) || 1;
    for (const b of $('speeds').children) b.classList.toggle('on', b === btn);
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes[RECORDING_KEY]) {
      recordingEnabled = changes[RECORDING_KEY].newValue === true;
      updateRecordingUI();
      syncLive();
      renderLive();
    }
  });
  chrome.runtime.onMessage.addListener(message => {
    if (!message || message.type !== 'dashboard-records-changed') return;
    void loadIndex();
    if (task && currentView === 'detail') void refreshCurrent();
  });
  $('delete-btn')?.addEventListener('click', async () => {
    if (!task || !window.confirm('删除这条操作记录？删除后不可恢复。')) return;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'dashboard-delete-record', id: task.id });
      if (!res || !res.ok) throw new Error(res?.error || 'DELETE_FAILED');
      task = null;
      stop();
      setView(detailOrigin);
      void loadIndex();
      showToast('已删除记录');
    } catch (error) {
      showToast('删除失败：' + (error?.message || '未知错误'));
    }
  });
  $('clear-all')?.addEventListener('click', async () => {
    if (!window.confirm('清空全部操作记录？删除后不可恢复。')) return;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'dashboard-clear-records' });
      if (!res || !res.ok) throw new Error(res?.error || 'CLEAR_FAILED');
      const target = currentView === 'history' ? 'history' : 'home';
      task = null;
      stop();
      setView(target);
      void loadIndex();
      showToast('已清空全部操作记录');
    } catch (error) {
      showToast('清空失败：' + (error?.message || '未知错误'));
    }
  });
  $('recording-toggle')?.addEventListener('click', async () => {
    const want = !recordingEnabled;
    recordingEnabled = want;
    updateRecordingUI();
    syncLive();
    renderLive();
    try {
      await chrome.storage.local.set({ [RECORDING_KEY]: want });
    } catch {
      recordingEnabled = !want;
      updateRecordingUI();
      syncLive();
      renderLive();
    }
  });
  setView(currentView);
  document.addEventListener('visibilitychange', () => sendLiveWatch());
  void loadRecordingState();
  void loadIndex();
})();
