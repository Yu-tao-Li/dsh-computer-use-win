// Seconds, rounded. Use medians of successful Windows CI runs (49887224463,
// 49887241072), then Windows local results with 20% headroom. Small and new
// tests use a common estimate. These are scheduling hints, never a test list.
const seconds = {
  'client-settings-contract': 109,
  'v7-issue136-nas-locators': 66,
  'batch-page-targets': 59,
  'browser-extension': 44,
  'browser-signin-allowlist': 43,
  'experience': 41,
  'v7-w7-zero-adapter-ux-e2e': 40,
  'backend-lifecycle': 36,
  'browser-extension-pipe': 35,
  'v7-issue165-coord-grid': 31,
  'launch-app': 30,
  'browser-visible': 29,
  'v7-w35-browser-wiring': 29,
  'browser-frames': 26,
  'browser-private-transport': 24,
  'browser-crash-recovery': 24,
  'browser-keypress-hold': 24,
  'v7-w5-server-hub-integration': 24,
  'v7-w8-browser-ultra': 24,
  'v7-iter3-w02-browser-core': 23,
  'background-desktop': 22,
  'browser-signin': 22,
  'batch-browser': 21,
  'browser-signin-sso': 21,
  'v7-w5-continuous-e2e-experience': 21,
  'v7-iter6-w12-client-host-ux': 21,
  'v7-w5-browser-synergy': 20,
  'v7-w6b-camel-drag-perf': 20,
  'precompiled-native': 19,
  'progress-reading': 19,
  'browser-lane': 19,
  'takeover-native': 18,
  'browser-attach-user': 18,
  'v7-w6-firefox-bidi-security': 18,
  'v7-w6b-mcp-workflow-run-e2e': 18,
  'work-modes-live': 17,
  'uia-gecko-smoke': 17,
  'v7-iter3-w05-broker-acl': 17,
  'browser-observation': 16,
  'wsl-browser-lane': 16,
  'uia-chromium-smoke': 16,
  'v7-browser-integration': 16,
  'v7-w6-extension-hardening': 16,
  'v7-w6-vm-wsb-hardening': 16,
  'v7-iter6-w15-server-ultra': 16,
  'v7-tierA-standalone-takeover': 16,
  'helper-assembly-concurrency': 15,
  'v7-iter4-w05-native-acl': 15,
  'test-cases': 14,
  'v7-w8-uia-ultra': 14,
  'v7-iter3-w13-server-ultra': 14,
  'input-safety-contract': 13,
  'uia-page-content-benchmark': 13,
  'v7-w5-uia-engine-live': 13,
  'v7-tierA-installer': 13,
  'backend-startup-error': 12,
  'v7-w5-vm-and-bg-desktop': 12,
  'v7-iter3-w11-desktop-ps1': 12,
  'v7-tierA-settings-cli-web': 12,
  'visual-controls': 11,
  'input-mutex': 11,
  'wsb-contract': 11,
  'activity-series': 11,
  'helper-assembly-load': 11,
  'uia-cache-contract': 11,
  'v7-w6-server-r3-and-synergy': 11,
  'v7-iter1-server': 11,
  'v7-tierA-brand-and-paths': 11,
  'input-release-sweep': 10,
  'batch-actions': 10,
  'v7-w5-qa-multimon-acl-noflash': 10,
  'ocr-memory-live': 9,
  'corner-failsafe': 9,
  'mcp-roundtrip': 9,
  'screenshot-output': 9,
  'progress-overlay': 9,
  'uia-native-smoke': 9,
  'browser-reconnect': 9,
  'v7-native-handoff-awake': 9,
  'v7-w5-qa-desktop-security-live': 9,
  'v7-iter3-w04-bidi-lifecycle': 9,
  'browser-policy': 8,
  'v7-w5-qa-dialog-and-ime': 8,
  'v7-w6-uia-ocr-hardening': 8,
  'v7-tierA-multi-harness-extension': 8,
  'native-host-guard': 7,
  'workflow-recording': 7,
  'v7-uia-web-content': 7,
  'input-compose': 6,
  'update-guard': 6,
  'browser-extension-install': 6,
  'activation-cancellation': 6,
  'quiet-native-mcp': 6,
  'uia-chromium-lazy-smoke': 6,
  'v7-w6-native-takeover-clipboard': 6,
  'data-paths': 5,
  'work-mode-contract': 5,
  'vm-backends': 5,
  'protocol-validation': 5,
  'observation-contract': 5,
  'window-capture-contract': 5,
  'v7-w5-extension-quiet-v2': 5,
  'v7-w8-server-ultra': 5,
  'v7-iter3-w12-native-cs': 5,
  'v7-iter5-w05-overlay-events': 5,
  'takeover-cancellation': 4,
  'native-window-contract': 4,
  'coordinate-contract': 4,
  'native-health-contract': 4,
  'sparse-canvas-smoke': 4,
  'v7-w5-tarball-unpack-smoke': 4,
  'v7-w6b-som-grid-ocr': 4,
  'v7-iter1-browser-settle': 4,
};

// Keep stateful sequences together. Each part owns its process, scratch space
// and retry budget. Estimates use local part runs where available.
const parts = {
  'browser-profile-lifecycle': { chrome: 48, edge: 48 },
  'v7-w7-codex-r4-regressions': {
    '1': 23, '2': 8, '3': 15, '4': 14, '5': 14, '6': 14, '7': 34,
    '8a': 60, chrome: 78, firefox: 98,
  },
};

// Longest processing time first. Reserve room for the one-off steps in ci.yml
// (legacy Electron, Firefox, input hold, pack) before assigning regression work.
export function planShards(suites, count) {
  if (!Number.isSafeInteger(count) || count < 1 || count > suites.length)
    throw new Error('Invalid CI shard count: ' + count);
  const tails = [110, 20, 10, 10];
  const bins = Array.from({length:count}, (_, i) => ({seconds: tails[i] ?? 0, tasks: []}));
  const tasks = suites.flatMap(([suite, command, args, timeout]) => {
    const split = parts[suite];
    return Object.entries(split ?? { '': seconds[suite] ?? 2 }).map(([part, weight]) => ({
      suite, name: part ? suite + '-' + part : suite, command,
      args: part ? [...args, part] : args, timeout, weight,
    }));
  });
  if (new Set(tasks.map(t => t.name)).size !== tasks.length) throw new Error('Duplicate CI task name');
  for (const task of tasks.sort((a,b) => b.weight - a.weight)) {
    const bin = bins.reduce((a,b) => a.seconds <= b.seconds ? a : b);
    bin.tasks.push(task);
    bin.seconds += task.weight;
  }
  return bins;
}
