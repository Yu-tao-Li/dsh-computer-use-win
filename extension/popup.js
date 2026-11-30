// The toolbar popup: what the extension is doing, the switch that lets DSH
// control this browser, and Stop while DSH works in it.
const text = (key, ...args) => chrome.i18n.getMessage(key, args) || key;
const $ = id => document.getElementById(id);
for (const node of document.querySelectorAll('[data-text]')) node.textContent = text(node.dataset.text);
document.documentElement.lang = chrome.i18n.getUILanguage();
const [projectName, ...featureWords] = text('name').split(' ');
const feature = document.createElement('span');
feature.textContent = featureWords.join(' ');
$('extension-name').replaceChildren(projectName + ' ', feature);

const DOTS = { working: '--work', connected: '--ok', waiting: '--wait', off: '--warn', paused: '--wait' };
let tabAccessRequest = 0;
let pendingRequestId = null;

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

function show(status) {
  if (!status) return;
  $('version').textContent = 'v' + status.version;
  const working = status.state === 'working';
  $('state').textContent = working ? text('popup_working', String(status.tabs.length)) : text('state_' + status.state);
  $('state').style.setProperty('--dot', `var(${DOTS[status.state] ?? '--wait'})`);
  // "Specified native messaging host not found": DSH has not set this browser up.
  const missing = /not found/i.test(status.error ?? '');
  $('hint').textContent = status.state === 'off' ? text(missing ? 'popup_off_missing' : 'popup_off_hint')
    : status.state === 'waiting' ? text('popup_waiting_hint')
    : status.state === 'paused' ? text('popup_paused_hint') : '';
  $('stop').hidden = !working;
  $('allow').checked = status.allowed;
  void refreshTabAccess();
}

const ask = message => chrome.runtime.sendMessage(message).then(show, () => { });
$('allow').addEventListener('change', event => ask({ type: 'allow', value: event.target.checked }));
$('stop').addEventListener('click', () => ask({ type: 'stop' }));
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
chrome.runtime.onMessage.addListener(message => { if (message?.type === 'changed') ask({ type: 'status' }); });
ask({ type: 'status' });
