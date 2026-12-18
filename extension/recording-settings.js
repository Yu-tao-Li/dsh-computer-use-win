// Chromium-only recording controls. Never read or persist search or library data.
export function bindRecordingSettings(api, byId, copy) {
  if (!byId('live-recording-card')) return;
  byId('live-recording-heading').textContent = copy.recordingHeading;
  byId('live-recording-label').textContent = copy.recordingLabel;
  byId('live-content-label').textContent = copy.contentRedactionLabel;
  byId('live-metadata-label').textContent = copy.metadataRedactionLabel;
  byId('live-recording-note').textContent = copy.recordingNote;
  byId('live-content-note').textContent = copy.contentRedactionNote;
  byId('live-metadata-note').textContent = copy.metadataRedactionNote;
  byId('live-recording-open-dashboard').textContent = copy.recordingOpenDashboard;

  const open = byId('live-recording-open-dashboard');
  const url = api.runtime.getURL('dashboard.html');
  open.title = url;
  open.addEventListener('click', event => {
    if (event.isTrusted) api.tabs.create({ url }).catch(() => {});
  });

  const status = byId('live-recording-status');
  const switches = [
    ['wcuRecordingEnabled', byId('live-recording-toggle')],
    ['wcuContentRedaction', byId('live-content-toggle')],
    ['wcuMetadataRedaction', byId('live-metadata-toggle')],
  ];
  function render(key, input, raw) {
    const value = key === 'wcuRecordingEnabled' ? raw === true : raw !== false;
    input.indeterminate = false;
    input.checked = value;
    if (key === 'wcuRecordingEnabled') {
      status.textContent = value ? copy.recordingStatusOn : copy.recordingStatusOff;
      status.className = value ? 'pill pill-accent' : 'pill';
    }
  }
  const changed = new Set();
  for (const [key, input] of switches) {
    input.disabled = true;
    input.addEventListener('change', async event => {
      const value = input.checked;
      if (!event.isTrusted || input.disabled) { input.checked = !value; return; }
      input.disabled = true;
      try {
        await api.storage.local.set({ [key]: value });
        render(key, input, value);
      } catch {
        render(key, input, !value);
      } finally { input.disabled = false; }
    });
  }
  api.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    for (const [key, input] of switches) {
      if (!Object.hasOwn(changes, key)) continue;
      changed.add(key);
      render(key, input, changes[key].newValue);
    }
  });
  const read = () => api.storage.local.get(switches.map(([key]) => key));
  return read().catch(read).then(values => {
    for (const [key, input] of switches) {
      if (!changed.has(key)) render(key, input, values[key]);
    }
  }).catch(() => {
    for (const [key, input] of switches) {
      if (!changed.has(key)) input.indeterminate = true;
    }
    status.textContent = copy.failed;
  }).finally(() => {
    for (const [, input] of switches) input.disabled = false;
  });
}
