// Local mod: small pure gates shared by the dashboard and its tests.
// The live port is only allowed on the plain home URL while recording is on.
globalThis.dshDashboardGates = Object.freeze({
  liveChannelWanted(recordingEnabled, historyMode, search) {
    return recordingEnabled === true && historyMode !== true && String(search || '') === '';
  },
});
