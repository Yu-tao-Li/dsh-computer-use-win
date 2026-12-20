// Local mod: the activity dashboard page. A live card for a record whose tab is
// still open (active while DSH is operating, idle otherwise), the latest nine
// records on the home view, a full history view (all retained records,
// searchable), and a session view: running records are live-only (LIVE frames
// while active, last frame while idle); finished records are a slideshow replay.
(() => {
  const $ = id => document.getElementById(id);
  const RECENT_LIMIT = 9;
  const RECORDING_KEY = 'wcuRecordingEnabled';
  const uiLang = /^zh\b/i.test(String(chrome.i18n?.getUILanguage?.() || '')) ? 'zh' : 'en';
  const T = (key, fallback, args) => {
    let text = '';
    try { text = chrome.i18n?.getMessage?.(key) || ''; } catch { }
    if (!text) text = fallback;
    if (args) text = text.replace(/\$(\d+)|\{(\d+)\}/g, (_, a, b) => String(args[Number(a || b) - 1] ?? ''));
    return text;
  };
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
  let indexSeq = 0;
  let liveRenderSeq = 0;
  let detailSeq = 0;

  function captureFocusIn(container, readKey) {
    const active = document.activeElement;
    if (!container || !active || !container.contains(active)) return null;
    return readKey(active);
  }
  function restoreFocus(target) {
    if (target && !target.disabled && typeof target.focus === 'function') {
      try { target.focus({ preventScroll: true }); } catch { target.focus(); }
    }
  }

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
    if (d < 60000) return T('dash_just_now', '刚刚');
    if (d < 3600000) return T('dash_minutes_ago', '$1 分钟前', [Math.floor(d / 60000)]);
    if (d < 86400000) return T('dash_hours_ago', '$1 小时前', [Math.floor(d / 3600000)]);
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
    liveWanted = globalThis.dshDashboardGates
      ? globalThis.dshDashboardGates.liveChannelWanted(recordingEnabled, historyMode, params.toString())
      : (recordingEnabled && !historyMode && params.toString() === '');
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
      n.textContent = T(n.dataset.tkey || 'dash_elapsed_elapsed', n.dataset.tfallback || '已进行 $1', [clock(Math.max(0, now - start))]);
    }
    if (task && task.running && $('d-duration')) {
      const elapsed = clock(now - task.startedAt);
      $('d-duration').textContent = task.active
        ? T('dash_running_duration', '进行中 · 已用 $1', [elapsed])
        : T('dash_idle_duration', '空闲 · 已用 $1', [elapsed]);
    }
  }
  setInterval(tickElapsed, 500);

  async function loadIndex() {
    const seq = ++indexSeq;
    let next = [];
    try {
      next = globalThis.dshRecordStore ? await globalThis.dshRecordStore.listIndex() : [];
    } catch { next = []; }
    if (seq !== indexSeq) return;
    index = next;
    $('clear-all').hidden = index.length === 0;
    void renderLive();
    if (currentView === 'history') renderHistory();
    else if (currentView === 'home') renderList();
  }

  function elapsedSpan(item, mode) {
    const sp = el('span', 'elapsed');
    if (item.active) {
      sp.dataset.start = String(item.startedAt || Date.now());
      sp.dataset.tkey = mode === 'used' ? 'dash_used' : 'dash_elapsed_elapsed';
      sp.dataset.tfallback = mode === 'used' ? '已用 $1' : '已进行 $1';
    } else {
      sp.dataset.start = String(item.lastActiveAt || item.startedAt || Date.now());
      sp.dataset.tkey = 'dash_last_active';
      sp.dataset.tfallback = '上次操作 $1 前';
    }
    return sp;
  }

  function canWatchRecord(item) {
    return Boolean(item?.running && item?.id && Number.isInteger(item.tabId) && item.tabId > 0);
  }
  function watchTab(item) {
    if (!canWatchRecord(item)) {
      showToast(T('dash_watch_stale', '该任务已结束或标签页已关闭'));
      return;
    }
    chrome.runtime.sendMessage({ type: 'dashboard-watch-tab', tabId: item.tabId, recordId: item.id }).then(res => {
      if (res && res.ok) return;
      if (res?.error === 'STALE_TASK' || res?.error === 'TAB_UNAVAILABLE') {
        showToast(T('dash_watch_stale', '该任务已结束或标签页已关闭'));
        return;
      }
      showToast(T('dash_watch_failed', '无法切换到标签页：$1', [res?.error || T('dash_unknown_error', '未知错误')]));
    }).catch(err => showToast(T('dash_watch_failed', '无法切换到标签页：$1', [err?.message || T('dash_bg_no_response', '扩展后台无响应')])));
  }
  function doStop(item) {
    if (!item?.id || !Number.isInteger(item.tabId) || item.tabId <= 0) return;
    chrome.runtime.sendMessage({ type: 'dashboard-stop-tab', tabId: item.tabId, recordId: item.id }).then(res => {
      if (res && res.ok === false) showToast(T('dash_stop_failed', '停止此页失败：$1', [res.error || T('dash_unknown_error', '未知错误')]));
    }).catch(err => showToast(T('dash_stop_failed', '停止此页失败：$1', [err?.message || T('dash_bg_no_response', '扩展后台无响应')])));
  }

  async function renderLive() {
    const seq = ++liveRenderSeq;
    const running = index.filter(item => item.running);
    const box = $('live-cards');
    if (!recordingEnabled || currentView !== 'home' || running.length === 0) {
      $('live-view').hidden = true;
      box.replaceChildren();
      return;
    }
    const taskMap = new Map();
    await Promise.all(running.map(async item => {
      try { taskMap.set(item.id, await globalThis.dshRecordStore.getTask(item.id)); } catch { }
    }));
    if (seq !== liveRenderSeq || !recordingEnabled || currentView !== 'home') return;
    const focusKey = captureFocusIn(box, active => {
      const card = active.closest?.('.live-card');
      const action = active.dataset?.action;
      return card?.dataset?.id && action ? { id: card.dataset.id, action } : null;
    });
    $('live-view').hidden = false;
    const actives = running.filter(i => i.active).length;
    $('live-count').textContent = running.length > 1
      ? T('dash_tasks_count', '$1 个任务', [running.length])
      : (actives ? '' : T('dash_idle_paren', '（空闲）'));
    const frag = document.createDocumentFragment();
    for (const item of running) {
      const t = taskMap.get(item.id);
      const steps = Array.isArray(t?.steps) ? t.steps : [];
      const lastStep = steps[steps.length - 1];
      const active = Boolean(item.active);
      const card = el('article', 'live-card');
      card.dataset.id = item.id;
      const openBtn = el('button', 'live-open');
      openBtn.type = 'button';
      openBtn.dataset.action = 'open';
      const thumb = el('div', 'live-thumb');
      const cover = (active && liveTaskId === item.id && liveImg) ? liveImg : (taskCover(t) || item.cover || null);
      if (cover) {
        const img = document.createElement('img');
        img.src = cover;
        img.alt = '';
        thumb.append(img);
      } else {
        thumb.append(el('span', 'none', T('dash_no_screenshot', '无截图')));
      }
      const info = el('div', 'live-info');
      const head = el('div', active ? 'live-status' : 'live-status idle');
      if (active) head.append(el('i', 'pulse'), document.createTextNode(T('dash_operating', '正在操作')));
      else head.append(el('i', 'idle-dot'), document.createTextNode(T('dash_idle', '空闲')));
      info.append(head);
      info.append(el('div', 'title', item.title || hostOf(item.url) || T('dash_unnamed', '(未命名)')));
      info.append(el('div', 'step', (lastStep
        ? (active
          ? T('dash_step_progress', '第 $1 步 · $2', [steps.length, lastStep.label || ''])
          : T('dash_stopped_at', '停留在「$1」', [lastStep.label || '']))
        : T('dash_preparing', '准备中…'))));
      openBtn.append(thumb, info);
      openBtn.addEventListener('click', () => { void openTask(item.id); });
      const foot = el('div', 'live-foot');
      foot.append(elapsedSpan(item));
      const footActions = el('div', 'live-foot-actions');
      const watch = el('button', '', T('dash_watch', '查看标签页'));
      watch.type = 'button';
      watch.dataset.action = 'watch';
      watch.title = T('dash_watch_title', '切到这个网页看实时操作');
      watch.addEventListener('click', () => { watchTab(item); });
      footActions.append(watch);
      const stopBtn = el('button', 'danger', T('dash_stop_page', '停止此页'));
      stopBtn.type = 'button';
      stopBtn.dataset.action = 'stop';
      stopBtn.title = T('dash_stop_page_title', '断开此页并暂停连接 10 秒，其他页面不受影响');
      stopBtn.addEventListener('click', () => { doStop(item); });
      footActions.append(stopBtn);
      foot.append(footActions);
      card.append(openBtn, foot);
      frag.append(card);
    }
    box.replaceChildren(frag);
    if (focusKey) {
      for (const card of box.querySelectorAll('.live-card')) {
        if (card.dataset.id === focusKey.id) {
          restoreFocus(card.querySelector(`button[data-action="${focusKey.action}"]`));
          break;
        }
      }
    }
    tickElapsed();
  }

  // Shared card for the home list and the full history list. A record's
  // screenshot lives in its own wcuTask:<id> entry (the index only carries a
  // hasCover flag); legacy entries may still have item.cover inline.
  function buildCard(item) {
    const card = el('article', 'card');
    card.dataset.taskId = item.id;
    card._item = item;
    const cardBtn = el('button', 'card-btn');
    cardBtn.type = 'button';
    const thumb = el('div', 'thumb');
    if (item.cover) {
      const img = document.createElement('img');
      img.src = item.cover;
      img.alt = '';
      thumb.append(img);
    } else {
      thumb.append(el('span', 'none', T('dash_no_screenshot', '无截图')));
    }
    const info = el('div', 'info');
    info.append(el('div', 'title', item.title || hostOf(item.url) || T('dash_unnamed', '(未命名)')));
    info.append(el('div', 'host', hostOf(item.url) || ''));
    const foot = el('div', 'foot');
    if (item.running) {
      const run = el('span', 'run');
      if (item.active) run.append(el('i', 'pulse'), document.createTextNode(T('dash_running', '进行中')));
      else { run.classList.add('idle'); run.append(el('i', 'idle-dot'), document.createTextNode(T('dash_idle', '空闲'))); }
      foot.append(run);
      foot.append(elapsedSpan(item, 'used'));
    } else {
      foot.append(el('span', '', ago(item.startedAt)));
      foot.append(el('span', '', T('dash_steps', '$1 步', [item.count])));
    }
    info.append(foot);
    cardBtn.append(thumb, info);
    cardBtn.addEventListener('click', () => { void openTask(item.id); });
    card.append(cardBtn);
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
    const focusedTaskId = captureFocusIn(cards, active => active.closest?.('.card')?.dataset?.taskId || null);
    cards.replaceChildren();
    const recent = index.slice(0, RECENT_LIMIT);
    $('empty').hidden = recent.length > 0;
    $('recent-title').hidden = recent.length === 0;
    for (const item of recent) cards.append(buildCard(item));
    if (focusedTaskId) {
      for (const card of cards.querySelectorAll('.card')) {
        if (card.dataset.taskId === focusedTaskId) { restoreFocus(card.querySelector('.card-btn')); break; }
      }
    }
    hydrateCovers(cards);
    tickElapsed();
  }

  function renderHistory() {
    const cards = $('history-cards');
    if (!cards) return;
    const focusedTaskId = captureFocusIn(cards, active => active.closest?.('.card')?.dataset?.taskId || null);
    cards.replaceChildren();
    if (coverObserver) { coverObserver.disconnect(); coverObserver = null; }
    const q = String($('history-search')?.value || '').trim().toLowerCase();
    const all = index;
    const list = q
      ? all.filter(item => `${item.title || ''} ${item.url || ''}`.toLowerCase().includes(q))
      : all;
    $('history-count').textContent = q
      ? T('dash_history_count_q', '$1 / $2 条', [list.length, all.length])
      : T('dash_history_count', '$1 条', [all.length]);
    $('history-empty').hidden = list.length > 0;
    for (const item of list) cards.append(buildCard(item));
    if (focusedTaskId) {
      for (const card of cards.querySelectorAll('.card')) {
        if (card.dataset.taskId === focusedTaskId) { restoreFocus(card.querySelector('.card-btn')); break; }
      }
    }
    hydrateCovers(cards, { lazy: true });
    tickElapsed();
  }

  function setView(mode) {
    // mode: 'home' | 'history' | 'detail'
    if (mode !== 'detail') detailSeq++;
    if (mode !== 'home') liveRenderSeq++;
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
      ? T('dash_recording_on', '操作记录已开启 · 仅保存在本机')
      : T('dash_recording_off', '操作记录已关闭。开启后会在本机保存步骤和截图，最多 1024 条、30 天或约 512 MB。请先在侧栏确认脱敏设置。人工接管、隐私幕布或示教期间暂停记录。');
    const btn = $('recording-toggle');
    if (btn) {
      btn.textContent = recordingEnabled
        ? T('dash_stop_recording', '关闭操作记录')
        : T('dash_start_recording', '开启操作记录');
      btn.classList.toggle('primary', !recordingEnabled);
    }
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
    $('watch-btn').hidden = !canWatchRecord(task);
    $('stop-btn').hidden = !task.running;
    for (const id of ['play', 'progress', 'speeds']) $(id).hidden = Boolean(task.running);
  }

  function fillDetail(steps) {
    const t = task;
    $('d-title').textContent = t.title || hostOf(t.url) || T('dash_unnamed', '(未命名)');
    $('d-url').textContent = t.url || '';
    const t0 = new Date(t.startedAt);
    $('d-time').textContent = (t0.getMonth() + 1) + '-' + t0.getDate() + ' ' + String(t0.getHours()).padStart(2, '0') + ':' + String(t0.getMinutes()).padStart(2, '0');
    if (t.running) {
      const elapsed = clock(Date.now() - t.startedAt);
      $('d-duration').textContent = t.active
        ? T('dash_running_duration', '进行中 · 已用 $1', [elapsed])
        : T('dash_idle_duration', '空闲 · 已用 $1', [elapsed]);
    } else {
      $('d-duration').textContent = T('dash_duration_used', '用时 $1', [clock(t.duration)]);
    }
    $('d-count').textContent = T('dash_steps', '$1 步', [steps.length]);
    total = Math.max(1, steps.length ? steps[steps.length - 1].t : 1);
    const slider = $('progress');
    slider.max = String(total);
    const list = $('steps');
    const focusedStepIdx = captureFocusIn(list, active => active.closest?.('li')?.dataset?.idx ?? null);
    const scrollTop = list.scrollTop;
    list.replaceChildren();
    steps.forEach((step, i) => {
      const li = el('li');
      li.dataset.idx = String(i);
      const stepBtn = el('button', 'step-btn');
      stepBtn.type = 'button';
      stepBtn.disabled = Boolean(t.running);
      stepBtn.append(el('span', 'st', clock(step.t)));
      stepBtn.append(el('span', 'lb', step.label || ''));
      stepBtn.addEventListener('click', () => {
        if (task && task.running) return;
        stop();
        cursor = step.t;
        renderFrame();
      });
      li.append(stepBtn);
      list.append(li);
    });
    list.scrollTop = scrollTop;
    if (focusedStepIdx !== null && !t.running) {
      for (const li of list.children) {
        if (li.dataset.idx === focusedStepIdx) { restoreFocus(li.querySelector('.step-btn')); break; }
      }
    }
    updateDetailButtons();
  }

  async function openTask(id) {
    const origin = currentView === 'history' ? 'history' : (currentView === 'detail' ? detailOrigin : 'home');
    const seq = ++detailSeq;
    let t = null;
    try { t = await globalThis.dshRecordStore.getTask(id); } catch { }
    if (seq !== detailSeq || !t) return;
    detailOrigin = origin;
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
    if (!task || currentView !== 'detail') return;
    const expectedId = task.id;
    const seq = ++detailSeq;
    let t = null;
    try { t = await globalThis.dshRecordStore.getTask(expectedId); } catch { }
    if (seq !== detailSeq || currentView !== 'detail' || !task || task.id !== expectedId) return;
    if (!t) {
      detailSeq++;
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
      $('clock').textContent = task.active && liveWanted
        ? '● LIVE'
        : (task.active ? T('dash_history_no_live', '历史记录 · 无实时通道') : T('dash_idle_wait', '空闲 · 等待操作继续'));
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
  $('watch-btn').addEventListener('click', () => { watchTab(task); });
  $('stop-btn').addEventListener('click', () => { doStop(task); });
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
    const targetId = task?.id;
    if (!targetId || !window.confirm(T('dash_confirm_delete', '删除这条操作记录？删除后不可恢复。'))) return;
    detailSeq++;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'dashboard-delete-record', id: targetId });
      if (!res || !res.ok) throw new Error(res?.error || 'DELETE_FAILED');
      if (task?.id === targetId) {
        task = null;
        stop();
        setView(detailOrigin);
      }
      void loadIndex();
      showToast(T('dash_deleted', '已删除记录'));
    } catch (error) {
      showToast(T('dash_delete_failed', '删除失败：$1', [error?.message || T('dash_unknown_error', '未知错误')]));
    }
  });
  $('clear-all')?.addEventListener('click', async () => {
    if (!window.confirm(T('dash_confirm_clear', '清空全部操作记录？删除后不可恢复。'))) return;
    detailSeq++;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'dashboard-clear-records' });
      if (!res || !res.ok) throw new Error(res?.error || 'CLEAR_FAILED');
      const target = currentView === 'history' ? 'history' : 'home';
      task = null;
      stop();
      setView(target);
      void loadIndex();
      showToast(T('dash_cleared', '已清空全部操作记录'));
    } catch (error) {
      showToast(T('dash_clear_failed', '清空失败：$1', [error?.message || T('dash_unknown_error', '未知错误')]));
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
  function applyStaticI18n() {
    document.documentElement.lang = uiLang === 'zh' ? 'zh-CN' : 'en';
    document.title = T('dash_doc_title', 'DSH 操作记录');
    const h1 = document.querySelector('header.top h1');
    if (h1) h1.textContent = T('dash_h1', '操作记录');
    const sub = document.querySelector('header.top .sub');
    if (sub) sub.textContent = T('dash_sub', 'DSH 在浏览器里的操作 · 只在本地保存');
    const openHistory = $('open-history');
    if (openHistory) {
      openHistory.textContent = T('dash_view_history', '查看全部历史 →');
      openHistory.title = T('dash_view_history_title', '查看全部操作历史');
    }
    const clearAll = $('clear-all');
    if (clearAll) {
      clearAll.textContent = T('dash_clear_all', '清空全部');
      clearAll.title = T('dash_clear_all_title', '清空全部操作记录');
    }
    const refresh = $('refresh');
    if (refresh) {
      refresh.textContent = T('dash_refresh', '刷新');
      refresh.title = T('dash_refresh', '刷新');
    }
    const liveHeading = $('live-heading');
    if (liveHeading) liveHeading.textContent = T('dash_live_heading', '正在进行');
    const recent = $('recent-title');
    if (recent) recent.textContent = T('dash_recent', '最近操作');
    const empty = $('empty');
    if (empty) empty.textContent = T('dash_empty', '还没有操作记录。让 DSH 操作一下网页，再回来看看。');
    const historyEmpty = $('history-empty');
    if (historyEmpty) historyEmpty.textContent = T('dash_empty', '还没有操作记录。让 DSH 操作一下网页，再回来看看。');
    const historyBack = $('history-back');
    if (historyBack) historyBack.textContent = T('dash_history_back', '← 返回');
    const historyHeading = $('history-heading');
    if (historyHeading) historyHeading.textContent = T('dash_history_heading', '全部操作历史');
    const search = $('history-search');
    if (search) {
      search.placeholder = T('dash_search_placeholder', '搜索标题或网址');
      search.setAttribute('aria-label', T('dash_search_aria', '搜索操作历史'));
    }
    const del = $('delete-btn');
    if (del) {
      del.textContent = T('dash_delete', '删除记录');
      del.title = T('dash_delete_title', '删除这条操作记录');
    }
    const watchBtn = $('watch-btn');
    if (watchBtn) {
      watchBtn.textContent = T('dash_watch', '查看标签页');
      watchBtn.title = T('dash_watch_title', '切到这个网页看实时操作');
    }
    const stopBtn = $('stop-btn');
    if (stopBtn) {
      stopBtn.textContent = T('dash_stop_page', '停止此页');
      stopBtn.title = T('dash_stop_page_title', '断开此页并暂停连接 10 秒，其他页面不受影响');
    }
    const back = $('back');
    if (back) back.textContent = T('dash_history_back', '← 返回');
    const frameEmpty = $('frame-empty');
    if (frameEmpty) frameEmpty.textContent = T('dash_frame_empty', '（这一步没有截图）');
    const play = $('play');
    if (play) play.title = T('dash_play_title', '播放/暂停');
    const progress = $('progress');
    if (progress) progress.setAttribute('aria-label', T('dash_progress_aria', '进度'));
  }
  applyStaticI18n();
  setView(currentView);
  document.addEventListener('visibilitychange', () => sendLiveWatch());
  void loadRecordingState();
  void loadIndex();
})();
