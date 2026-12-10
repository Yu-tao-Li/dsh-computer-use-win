// The toolbar popup: what the extension is doing, the switch that lets DSH
// control this browser, and Stop while DSH works in it.
const text = (key, ...args) => chrome.i18n.getMessage(key, args) || key;
const $ = id => document.getElementById(id);
// Edge can install extensions from either store. Only its own store ID needs 0.6.7.
if (chrome.runtime.id === 'jjoeekfcdjepbhjbkfaepdjoaihdnkga') {
  document.querySelector('[data-text="popup_companion_link"]').dataset.text = 'popup_companion_link_edge_store';
}
for (const node of document.querySelectorAll('[data-text]')) node.textContent = text(node.dataset.text);
document.documentElement.lang = chrome.i18n.getUILanguage();
const [projectName, ...featureWords] = text('name').split(' ');
const feature = document.createElement('span');
feature.textContent = featureWords.join(' ');
$('extension-name').replaceChildren(projectName + ' ', feature);

const DOTS = { recording: '--rec', working: '--work', connected: '--ok', waiting: '--wait', off: '--warn', paused: '--wait' };
let tabAccessRequest = 0;
let pendingRequestId = null;
let recordAccessRequest = 0;
let pendingRecordRequestId = null;

async function refreshTabAccess() {
  const request = ++tabAccessRequest;
  let access;
  if ($('allow').checked) {
    try {
      access = await chrome.runtime.sendMessage({ type: 'tab-access-status' });
    } catch { }
  }
  if (request !== tabAccessRequest) return;
  const pending = access?.pending === true && access.allowed !== true && access.requestId && access.origin;
  if (!pending || pendingRequestId !== access.requestId) $('tab-error').hidden = true;
  pendingRequestId = pending ? access.requestId : null;
  $('tab-origin').textContent = pending ? access.origin : '';
  $('tab-access').hidden = !pending;
}

async function refreshRecordAccess() {
  const request = ++recordAccessRequest;
  let access;
  try {
    access = await chrome.runtime.sendMessage({ type: 'record-access-status' });
  } catch { }
  if (request !== recordAccessRequest) return;
  const pending = access?.pending === true && access.allowed !== true && access.requestId && access.origin;
  if (!pending || pendingRecordRequestId !== access.requestId) $('record-error').hidden = true;
  pendingRecordRequestId = pending ? access.requestId : null;
  $('record-origin').textContent = pending ? access.origin : '';
  $('record-access').hidden = !pending;
}

function show(status) {
  if (!status) return;
  $('version').textContent = 'v' + status.version;
  const rec = status.recording ?? null;
  const working = status.state === 'working';
  const effectiveState = rec ? 'recording' : status.state;
  $('state').textContent = rec
    ? text('popup_recording')
    : working ? text('popup_working', String(status.tabs.length)) : text('state_' + status.state);
  $('state').style.setProperty('--dot', `var(${DOTS[effectiveState] ?? '--wait'})`);
  // "Specified native messaging host not found": DSH has not set this browser up.
  const missing = /not found/i.test(status.error ?? '');
  $('hint').textContent = rec
    ? (rec.blockedCount > 0 ? text('popup_recording_blocked') : text('popup_recording_hint', rec.origin || ''))
    : status.state === 'off' ? text(missing ? 'popup_off_missing' : 'popup_off_hint')
    : status.state === 'waiting' ? text('popup_waiting_hint')
    : status.state === 'paused' ? text('popup_paused_hint') : '';
  $('stop-record').hidden = !rec;
  $('stop').hidden = !working || Boolean(rec);
  $('allow').checked = status.allowed;
  void refreshTabAccess();
  void refreshRecordAccess();
}

const ask = message => chrome.runtime.sendMessage(message).then(show, () => { });
const legacy = globalThis.dshPopupUpdate?.oldManifest(chrome.runtime.getManifest());
$('library-controls').hidden = legacy !== false;
if (legacy !== undefined && ['0.1.1', '0.1.2'].includes(chrome.runtime.getManifest().version)) dshPopupUpdate.install(chrome, window, document, async () => {
  const response = await fetch(chrome.runtime.getURL('manifest.json'), { cache: 'no-store' });
  if (!response.ok) throw new Error('Could not read the installed manifest');
  return response.json();
});
const library = $('library');
async function refreshLibraryRequest() {
  const state = await chrome.runtime.sendMessage({ type: 'library-pending' }).catch(() => null);
  library.textContent = text(state?.pending ? 'library_pending' : 'library_open');
}
chrome.runtime.onMessage.addListener(message => { if (message?.type === 'library-state-changed') void refreshLibraryRequest(); });
void refreshLibraryRequest();
chrome.windows.getCurrent().then(current => {
  if (current.type !== 'normal' || current.incognito) return;
  for (const toggle of document.querySelectorAll('[data-entry]')) {
    const name = toggle.dataset.entry;
    if (name === 'sidePanel') {
      chrome.storage.local.get('librarySidePanel').then(stored => {
        toggle.checked = stored.librarySidePanel === true;
        toggle.disabled = false;
      });
      toggle.addEventListener('change', () => {
        chrome.storage.local.set({ librarySidePanel: toggle.checked }).catch(() => { toggle.checked = !toggle.checked; });
      });
      continue;
    }
    const permission = { permissions: [name] };
    chrome.permissions.contains(permission).then(granted => {
      toggle.checked = granted;
      toggle.disabled = false;
    });
    toggle.addEventListener('change', async () => {
      toggle.disabled = true;
      try {
        if (toggle.checked) {
          await chrome.permissions.request(permission);
        } else {
          await chrome.contextMenus.remove('dsh-find-pages').catch(() => {});
          await chrome.permissions.remove(permission);
        }
      } finally {
        toggle.checked = await chrome.permissions.contains(permission);
        toggle.disabled = false;
      }
    });
  }
  library.disabled = false;
  library.addEventListener('click', () => {
    dshBrowserTools.openLibrary(current.id, document.querySelector('[data-entry="sidePanel"]').checked).then(opened => {
      if (opened) window.close();
      else $('library-error').hidden = false;
    }).catch(() => { $('library-error').hidden = false; });
  });
}).catch(() => { $('library-error').hidden = false; });
$('allow').addEventListener('change', event => ask({ type: 'allow', value: event.target.checked }));
$('stop').addEventListener('click', () => ask({ type: 'stop' }));
$('stop-record').addEventListener('click', () => ask({ type: 'stop-recording' }));
$('allow-tab').addEventListener('click', async event => {
  const button = event.currentTarget;
  const requestId = pendingRequestId;
  if (!requestId) return;
  button.disabled = true;
  let granted = false;
  try {
    const result = await chrome.runtime.sendMessage({ type: 'tab-access-allow', requestId });
    granted = result?.allowed === true;
  } catch { }
  if (granted && pendingRequestId === requestId) {
    ++tabAccessRequest;
    pendingRequestId = null;
    $('tab-access').hidden = true;
    $('tab-error').hidden = true;
  } else if (!granted && pendingRequestId === requestId) {
    $('tab-error').textContent = text('popup_tab_error');
    $('tab-error').hidden = false;
  }
  await refreshTabAccess();
  button.disabled = false;
});
$('allow-record').addEventListener('click', async event => {
  const button = event.currentTarget;
  const requestId = pendingRecordRequestId;
  if (!requestId) return;
  button.disabled = true;
  let granted = false;
  try {
    const result = await chrome.runtime.sendMessage({ type: 'record-access-allow', requestId });
    granted = result?.allowed === true;
  } catch { }
  if (granted && pendingRecordRequestId === requestId) {
    ++recordAccessRequest;
    pendingRecordRequestId = null;
    $('record-access').hidden = true;
    $('record-error').hidden = true;
  } else if (!granted && pendingRecordRequestId === requestId) {
    $('record-error').textContent = text('popup_tab_error');
    $('record-error').hidden = false;
  }
  await refreshRecordAccess();
  button.disabled = false;
});
chrome.runtime.onMessage.addListener(message => { if (message?.type === 'changed') ask({ type: 'status' }); });
ask({ type: 'status' });
