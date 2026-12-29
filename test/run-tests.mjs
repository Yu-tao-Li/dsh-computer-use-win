// Each suite gets a separate process and TEMP/TMP directory. No physical input.
// Live UIA suites open and close only dedicated fixture windows.
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, writeFile, appendFile } from 'node:fs/promises';
import { planShards } from './ci-shards.mjs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makePrivateTemp } from './private-temp.mjs';

if (process.platform !== 'win32') throw new Error('These backend regression tests require Windows.');
const checkout = fileURLToPath(new URL('../', import.meta.url));
const powershell = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';
const listOnly = process.argv.includes('--list');
const root = listOnly ? '' : await realpath(await mkdtemp(path.join(process.env.WCU_TEST_OUTPUT || os.tmpdir(), 'wcu-isolated-tests-')));
const suites = [
  ['data-paths',process.execPath,['test/data-paths.mjs']],
  ['data-dirs-contract',process.execPath,['test/data-dirs-contract.mjs']],
  ['privacy-curtain-and-host-control',process.execPath,['test/privacy-curtain-and-host-control.mjs']],
  ['background-desktop',process.execPath,['test/background-desktop.mjs']],
  ['work-modes-live',process.execPath,['test/work-modes-live.mjs']],
  ['work-mode-contract',process.execPath,['test/work-mode-contract.mjs']],
  ['input-hold',powershell,['-NoProfile','-File','test/input-hold.ps1']],
  ['input-release-sweep',process.execPath,['test/input-release-sweep.mjs']],
  ['input-compose',process.execPath,['test/input-compose.mjs']],
  ['stop-key-release',process.execPath,['test/stop-key-release.mjs']],
  ['restart-route',process.execPath,['test/restart-route.mjs']],
  ['update-guard',process.execPath,['test/update-guard.mjs']],
  ['npm-update',process.execPath,['test/npm-update.mjs']],
  ['npm-update-links',process.execPath,['test/npm-update-links.mjs']],
  ['browser-check',process.execPath,['test/browser-check.mjs']],
  ['visual-controls',process.execPath,['test/visual-controls.mjs']],
  ['observation-budget',process.execPath,['test/observation-budget.mjs']],
  ['input-mutex',process.execPath,['test/input-mutex.mjs']],
  ['shared-stop',process.execPath,['test/shared-stop.mjs']],
  ['native-key-chord',powershell,['-NoProfile','-File','test/native-key-chord.ps1']],
  ['takeover-remote',process.execPath,['test/takeover-remote.mjs']],
  ['activity-unicode',process.execPath,['test/activity-unicode.mjs']],
  ['ocr-memory-live',process.execPath,['test/ocr-memory-live.mjs']],
  ['clipboard-chromium',process.execPath,['test/clipboard-chromium.mjs']],
  ['precompiled-native',process.execPath,['test/precompiled-native.mjs']],
  ['browser-private-transport',process.execPath,['test/browser-private-transport.mjs']],
  ['browser-frames',process.execPath,['test/browser-frames.mjs']],
  ['browser-observation',process.execPath,['test/browser-observation.mjs']],
  ['settings-schema',process.execPath,['test/settings-schema.mjs']],
  ['vm-backends',process.execPath,['test/vm-backends.mjs']],
  ['virtualbox-contract',powershell,['-NoProfile','-File','test/virtualbox-contract.ps1']],
  ['winrm-contract',powershell,['-NoProfile','-File','test/winrm-contract.ps1']],
  ['wsb-contract',powershell,['-NoProfile','-File','test/wsb-contract.ps1']],
  ['backend-ready',process.execPath,['test/backend-ready.mjs']],
  ['rpc-protocol',process.execPath,['test/rpc-protocol.mjs']],
  ['catalog-contract',process.execPath,['test/catalog-contract.mjs']],
  ['printwindow-alignment',powershell,['-NoProfile','-File','test/printwindow-alignment.ps1']],
  ['native-host-guard',process.execPath,['test/native-host-guard.mjs']],
  ['input-safety-contract',powershell,['-NoProfile','-File','test/input-safety-contract.ps1']],
  ['corner-failsafe',process.execPath,['test/corner-failsafe.mjs']],
  ['native-click-packet',powershell,['-NoProfile','-File','test/native-click-packet.ps1']],
  ['policy',process.execPath,['test/policy.mjs']],
  ['security-regressions',process.execPath,['test/security-regressions.mjs']],
  ['protocol-validation',process.execPath,['test/protocol-validation.mjs']],
  ['cancellation-event-mcp',process.execPath,['test/cancellation-event-mcp.mjs']],
  ['capture-isolation',process.execPath,['test/capture-isolation.mjs']],
  ['peer-compatibility',process.execPath,['test/peer-compatibility.mjs']],
  ['takeover-restart',process.execPath,['test/takeover-restart.mjs']],
  ['host-compatibility',process.execPath,['test/host-compatibility.mjs']],
  ['clipboard-requester',powershell,['-NoProfile','-STA','-File','test/clipboard-requester.ps1']],
  ['clipboard-focus-contract',powershell,['-NoProfile','-File','test/clipboard-focus-contract.ps1']],
  ['presentation-failure',process.execPath,['test/presentation-failure.mjs']],
  ['control-dir-recovery',process.execPath,['test/control-dir-recovery.mjs']],
  ['ui-copy',process.execPath,['test/ui-copy.mjs']],
  ['diagnostics',process.execPath,['test/diagnostics.mjs']],
  ['clipboard-delayed',powershell,['-NoProfile','-STA','-File','test/clipboard-delayed.ps1']],
  ['browser-policy',process.execPath,['test/browser-policy.mjs']],
  ['source-encoding', process.execPath, ['test/source-encoding.mjs']],
  ['ci-shards-contract', process.execPath, ['test/ci-shards-contract.mjs']],
  ['tool-context', process.execPath, ['test/tool-context.mjs']],
  ['lazy-tools', process.execPath, ['test/lazy-tools.mjs']],
  ['client-settings-contract', process.execPath, ['test/client-settings-contract.mjs']],
  ['component-decoupling', process.execPath, ['test/component-decoupling.mjs']],
  ['session-tools-contract', process.execPath, ['test/session-tools-contract.mjs']],
  ['schema-compatibility',process.execPath,['test/schema-compatibility.mjs']],
  ['series-results',process.execPath,['test/series-results.mjs']],
  ['chat-task-card',process.execPath,['test/chat-task-card.mjs']],
  ['takeover-native', process.execPath, ['test/takeover-native.mjs']],
  ['wsl-interop', process.execPath, ['test/wsl-interop.mjs']],
  ['wsl-browser-lane', process.execPath, ['test/wsl-browser-lane.mjs']],
  ['wsl-policy-ui', process.execPath, ['test/wsl-policy-ui.mjs']],
  ['activity-series',process.execPath,['test/activity-series.mjs']],
  ['overlay-strings',process.execPath,['test/overlay-strings.mjs']],
  ['atomic-json', process.execPath, ['test/atomic-json.mjs']],
  ['takeover-cancellation', powershell, ['-NoProfile', '-File', 'test/takeover-cancellation.ps1']],
  ['selftest', process.execPath, ['mcp/server.mjs', '--self-test']],
  ['mcp-roundtrip', process.execPath, ['test/mcp-test.mjs', 'mcp/server.mjs', 'windows_computer_use_wait', '{"milliseconds":1}']],
  ['profile-resolution', process.execPath, ['test/profile-resolution.mjs']],
  ['bundle-startup', process.execPath, ['test/bundle-startup.mjs']],
  ['backend-lifecycle', process.execPath, ['test/backend-lifecycle.mjs']],
  ['backend-startup-error', process.execPath, ['test/backend-startup-error.mjs']],
  ['helper-assembly-load', powershell, ['-NoProfile', '-File', 'test/helper-assembly-load.ps1']],
  ['helper-assembly-concurrency', process.execPath, ['test/helper-assembly-concurrency.mjs']],
  ['launch-app', process.execPath, ['test/launch-app.mjs']],
  ['build-trust', process.execPath, ['test/build-trust.mjs']],
  ['observation-contract', process.execPath, ['test/observation-contract.mjs']],
  ['screenshot-output', process.execPath, ['test/screenshot-output.mjs']],
  ['hdr-tonemap-capture', process.execPath, ['test/hdr-tonemap-capture.mjs']],
  ['batch-actions', process.execPath, ['test/batch-actions.mjs']],
  ['batch-browser', process.execPath, ['test/batch-browser.mjs']],
  ['batch-page-targets', process.execPath, ['test/batch-page-targets.mjs']],
  ['test-cases', process.execPath, ['test/test-cases.mjs']],
  ['workflow-recording', process.execPath, ['test/workflow-recording.mjs']],
  ['learned-recall-and-learning', process.execPath, ['test/learned-recall-and-learning.mjs']],
  ['extension-workflow-recording', process.execPath, ['test/extension-workflow-recording.mjs']],
  ['experience', process.execPath, ['test/experience.mjs']],
  ['browser-attach-user', process.execPath, ['test/browser-attach-user.mjs']],
  ['browser-local-first', process.execPath, ['test/browser-local-first.mjs']],
  ['browser-extension', process.execPath, ['test/browser-extension.mjs']],
  ['browser-extension-install', process.execPath, ['test/browser-extension-install.mjs']],
  ['browser-extension-pipe', process.execPath, ['test/browser-extension-pipe.mjs']],
  ['issue-187-pipe-user-dacl', process.execPath, ['test/issue-187-pipe-user-dacl.mjs']],
  ['issue-241-tray-invoke-approval', process.execPath, ['test/issue-241-tray-invoke-approval.mjs']],
  ['issue-242-qq-taint-alias-guidance', process.execPath, ['test/issue-242-qq-taint-alias-guidance.mjs']],
  ['browser-extension-tab-access', process.execPath, ['test/browser-extension-tab-access.mjs']],
  ['browser-extension-downloads', process.execPath, ['test/browser-extension-downloads.mjs']],
  ['browser-extension-groups', process.execPath, ['test/browser-extension-groups.mjs']],
  ['browser-extension-library', process.execPath, ['test/browser-extension-library.mjs']],
  ['browser-firefox-extension', process.execPath, ['test/browser-firefox-extension.mjs', '--offline']],
  ['progress-overlay', process.execPath, ['test/progress-overlay.mjs']],
  ['progress-summary', process.execPath, ['test/progress-summary.mjs']],
  ['progress-reading', process.execPath, ['test/progress-reading.mjs']],
  ['activation-cancellation', process.execPath, ['test/activation-cancellation.mjs']],
  ['native-window-discovery', process.execPath, ['test/native-window-discovery.mjs']],
  ['native-window-contract', powershell, ['-NoProfile', '-File', 'test/native-window-contract.ps1']],
  ['coordinate-contract', process.execPath, ['test/coordinate-contract.mjs']],
  ['native-health-contract', powershell, ['-NoProfile', '-File', 'test/native-health-contract.ps1']],
  ['window-capture-contract', powershell, ['-NoProfile', '-File', 'test/window-capture-contract.ps1']],
  ['uia-cache-contract', powershell, ['-NoProfile', '-File', 'test/uia-cache-contract.ps1']],
  ['uia-native-smoke', process.execPath, ['test/uia-native-smoke.mjs', path.join(root, 'uia-native-smoke')]],
  ['quiet-native-mcp', process.execPath, ['test/quiet-native-mcp.mjs']],
  ['uia-chromium-smoke', process.execPath, ['test/uia-chromium-smoke.mjs', path.join(root, 'uia-chromium-smoke')]],
  ['uia-page-content-benchmark', process.execPath, ['test/uia-page-content-benchmark.mjs', path.join(root, 'uia-page-content-benchmark')]],
  ['uia-chromium-lazy-smoke', process.execPath, ['test/uia-chromium-lazy-smoke.mjs', path.join(root, 'uia-chromium-lazy-smoke')]],
  ['uia-gecko-smoke', process.execPath, ['test/uia-gecko-smoke.mjs', path.join(root, 'uia-gecko-smoke')]],
  ['sparse-canvas-smoke', process.execPath, ['test/sparse-canvas-smoke.mjs', path.join(root, 'sparse-canvas-smoke')]],
  ['browser-namespace', process.execPath, ['test/browser-namespace.mjs']],
  ['browser-transport', process.execPath, ['test/browser-transport.mjs']],
  ['browser-option-intent', process.execPath, ['test/browser-option-intent.mjs']],
  ['browser-bidi-offline', process.execPath, ['test/browser-bidi.mjs']],
  ['browser-lane', process.execPath, ['test/browser-lane.mjs']],
  ['browser-crash-recovery', process.execPath, ['test/browser-crash-recovery.mjs']],
  ['browser-keypress-hold', process.execPath, ['test/browser-keypress-hold.mjs']],
  ['browser-visible', process.execPath, ['test/browser-visible.mjs']],
  ['browser-reconnect', process.execPath, ['test/browser-reconnect.mjs']],
  ['browser-signin', process.execPath, ['test/browser-signin.mjs']],
  ['browser-signin-allowlist', process.execPath, ['test/browser-signin-allowlist.mjs'], 240000],
  ['browser-signin-sso', process.execPath, ['test/browser-signin-sso.mjs'], 180000],
  // 22 real Chrome/Edge restarts: 90-140 s on CI runners, past 180 s on a slow one.
  ['browser-profile-lifecycle', process.execPath, ['test/browser-profile-lifecycle.mjs', path.join(root, 'browser-profile-lifecycle')], 360000],
  ['ocr-query-contract', powershell, ['-NoProfile', '-File', 'test/ocr-query-contract.ps1']],
  ['ocr-reading', powershell, ['-NoProfile', '-File', 'test/ocr-reading.ps1']],
  ['native-input-errors', powershell, ['-NoProfile', '-File', 'test/native-input-errors.ps1']],
  ['input-upgrade-contract', powershell, ['-NoProfile', '-File', 'test/input-upgrade-contract.ps1']],
  ['less-takeover-contract', powershell, ['-NoProfile', '-File', 'test/less-takeover-contract.ps1']],
  ['browser-v7-core', process.execPath, ['test/browser-v7-core.mjs']],
  ['browser-v7-settle-and-budget', process.execPath, ['test/browser-v7-settle-and-budget.mjs']],
  ['extension-v020-modules', process.execPath, ['test/extension-v020-modules.mjs']],
  ['extension-broker', process.execPath, ['test/extension-broker.mjs']],
  ['selector-and-healing', process.execPath, ['test/selector-and-healing.mjs']],
  ['workflow-http-and-recipes', process.execPath, ['test/workflow-http-and-recipes.mjs']],
  ['handoff-store', process.execPath, ['test/handoff-store.mjs']],
  ['doctor-and-report', process.execPath, ['test/doctor-and-report.mjs']],
  ['v7-browser-integration', process.execPath, ['test/v7-browser-integration.mjs']],
  ['extension-v020-wiring', process.execPath, ['test/extension-v020-wiring.mjs']],
  ['v7-host-and-learning-wiring', process.execPath, ['test/v7-host-and-learning-wiring.mjs']],
  ['extension-v020-ui', process.execPath, ['test/extension-v020-ui.mjs']],
  ['extension-dashboard-recorder', process.execPath, ['test/extension-dashboard-recorder.mjs']],
  ['v7-client-workbench', process.execPath, ['test/v7-client-workbench.mjs']],
  ['v7-native-handoff-awake', process.execPath, ['test/v7-native-handoff-awake.mjs']],
  ['v7-loop-and-injection-guard', process.execPath, ['test/v7-loop-and-injection-guard.mjs']],
  ['v7-uia-web-content', process.execPath, ['test/v7-uia-web-content.mjs']],
  ['v7-w35-browser-wiring', process.execPath, ['test/v7-w35-browser-wiring.mjs']],
  ['v7-w35-extension-wiring', process.execPath, ['test/v7-w35-extension-wiring.mjs']],
  ['v7-w35-host-client-wiring', process.execPath, ['test/v7-w35-host-client-wiring.mjs']],
  // Wave 5 Stage 1 suites (15)
  ['v7-w5-artifact-bridge', process.execPath, ['test/v7-w5-artifact-bridge.mjs']],
  ['v7-w5-cross-lane-guard', process.execPath, ['test/v7-w5-cross-lane-guard.mjs']],
  ['v7-w5-os-dialog-relay', process.execPath, ['test/v7-w5-os-dialog-relay.mjs']],
  ['v7-w5-desktop-sanitizer-and-pruner', process.execPath, ['test/v7-w5-desktop-sanitizer-and-pruner.mjs']],
  ['v7-w5-desktop-policy-and-handoff', process.execPath, ['test/v7-w5-desktop-policy-and-handoff.mjs']],
  ['v7-w5-mixed-workflows', process.execPath, ['test/v7-w5-mixed-workflows.mjs']],
  ['v7-w5-activity-and-report', process.execPath, ['test/v7-w5-activity-and-report.mjs']],
  ['v7-w5-extension-quiet-v2', process.execPath, ['test/v7-w5-extension-quiet-v2.mjs']],
  ['v7-w5-native-csharp-upgrades', process.execPath, ['test/v7-w5-native-csharp-upgrades.mjs']],
  ['v7-w5-install-and-visual-region', process.execPath, ['test/v7-w5-install-and-visual-region.mjs']],
  ['v7-w5-doctor-honest-probes', process.execPath, ['test/v7-w5-doctor-honest-probes.mjs']],
  ['v7-w5-uia-engine-live', process.execPath, ['test/v7-w5-uia-engine-live.mjs']],
  ['v7-w5-vm-and-bg-desktop', process.execPath, ['test/v7-w5-vm-and-bg-desktop.mjs']],
  ['v7-w5-client-ux-polish', process.execPath, ['test/v7-w5-client-ux-polish.mjs']],
  ['v7-w5-experience-desktop', process.execPath, ['test/v7-w5-experience-desktop.mjs']],
  // Wave 5 Stage 2 suites (13)
  ['v7-w5-server-hub-integration', process.execPath, ['test/v7-w5-server-hub-integration.mjs']],
  ['v7-w5-browser-synergy', process.execPath, ['test/v7-w5-browser-synergy.mjs']],
  ['v7-w5-dsh-plugin-hub', process.execPath, ['test/v7-w5-dsh-plugin-hub.mjs']],
  ['v7-w5-takeover-handoff-sync', process.execPath, ['test/v7-w5-takeover-handoff-sync.mjs']],
  ['v7-w5-catalog-parity', process.execPath, ['test/v7-w5-catalog-parity.mjs']],
  ['v7-w5-extension-focus-sync', process.execPath, ['test/v7-w5-extension-focus-sync.mjs']],
  ['v7-w5-overlay-strings-parity', process.execPath, ['test/v7-w5-overlay-strings-parity.mjs']],
  ['v7-w5-tarball-unpack-smoke', process.execPath, ['test/v7-w5-tarball-unpack-smoke.mjs']],
  ['v7-w5-qa-desktop-security-live', process.execPath, ['test/v7-w5-qa-desktop-security-live.mjs']],
  ['v7-w5-qa-dialog-and-ime', process.execPath, ['test/v7-w5-qa-dialog-and-ime.mjs']],
  ['v7-w5-qa-multimon-acl-noflash', process.execPath, ['test/v7-w5-qa-multimon-acl-noflash.mjs']],
  ['v7-w5-qa-cross-lane-artifacts', process.execPath, ['test/v7-w5-qa-cross-lane-artifacts.mjs']],
  ['v7-w5-qa-mixed-trace-report', process.execPath, ['test/v7-w5-qa-mixed-trace-report.mjs']],
  // Wave 5 Stage 3 suite (1)
  ['v7-w5-continuous-e2e-experience', process.execPath, ['test/v7-w5-continuous-e2e-experience.mjs']],
  // Wave 6A hardening & Round-3 resolution suites (14)
  ['v7-w6-firefox-bidi-security', process.execPath, ['test/v7-w6-firefox-bidi-security.mjs']],
  ['v7-w6-browser-core-hardening', process.execPath, ['test/v7-w6-browser-core-hardening.mjs']],
  ['v7-w6-security-redteam', process.execPath, ['test/v7-w6-security-redteam.mjs']],
  ['v7-w6-bridge-budget-guard', process.execPath, ['test/v7-w6-bridge-budget-guard.mjs']],
  ['v7-w6-handoff-security', process.execPath, ['test/v7-w6-handoff-security.mjs']],
  ['v7-w6-server-r3-and-synergy', process.execPath, ['test/v7-w6-server-r3-and-synergy.mjs']],
  ['v7-w6-report-activity-visual', process.execPath, ['test/v7-w6-report-activity-visual.mjs']],
  ['v7-w6-workflow-experience-fixes', process.execPath, ['test/v7-w6-workflow-experience-fixes.mjs']],
  ['v7-w6-doctor-host-install', process.execPath, ['test/v7-w6-doctor-host-install.mjs']],
  ['v7-w6-uia-ocr-hardening', process.execPath, ['test/v7-w6-uia-ocr-hardening.mjs']],
  ['v7-w6-native-takeover-clipboard', process.execPath, ['test/v7-w6-native-takeover-clipboard.mjs']],
  ['v7-w6-extension-hardening', process.execPath, ['test/v7-w6-extension-hardening.mjs']],
  ['v7-w6-client-ux-r306', process.execPath, ['test/v7-w6-client-ux-r306.mjs']],
  ['v7-w6-vm-wsb-hardening', process.execPath, ['test/v7-w6-vm-wsb-hardening.mjs']],
  // Wave 6B frontier UX & perf suites (8)
  ['v7-w6b-som-grid-ocr', process.execPath, ['test/v7-w6b-som-grid-ocr.mjs']],
  ['v7-w6b-desktop-batch-expect', process.execPath, ['test/v7-w6b-desktop-batch-expect.mjs']],
  ['v7-w6b-camel-drag-perf', process.execPath, ['test/v7-w6b-camel-drag-perf.mjs']],
  ['v7-w6b-backtrack-and-recovery', process.execPath, ['test/v7-w6b-backtrack-and-recovery.mjs']],
  ['v7-w6b-mixed-workflow-replay', process.execPath, ['test/v7-w6b-mixed-workflow-replay.mjs']],
  ['v7-w6b-workbench-companion-ux', process.execPath, ['test/v7-w6b-workbench-companion-ux.mjs']],
  ['v7-w6b-bench-perf-and-tokens', process.execPath, ['test/wave6/bench-perf-and-tokens.mjs']],
  ['v7-w6b-mcp-workflow-run-e2e', process.execPath, ['test/v7-w6b-mcp-workflow-run-e2e.mjs']],
  // Wave 7 Codex Round-4..Round-12, zero-adapter UX E2E & issue #165/#136/#159 suites (5)
  ['v7-w7-codex-r4-regressions', process.execPath, ['test/v7-w7-codex-r4-regressions.mjs'], 420000],
  ['v7-w7-zero-adapter-ux-e2e', process.execPath, ['test/v7-w7-zero-adapter-ux-e2e.mjs'], 240000],
  ['v7-issue165-coord-grid', process.execPath, ['test/v7-issue165-coord-grid.mjs']],
  ['v7-issue136-nas-locators', process.execPath, ['test/v7-issue136-nas-locators.mjs'], 240000],
  ['v7-issue159-chrome-plus', process.execPath, ['test/v7-issue159-chrome-plus.mjs']],
  // Wave 8 Ultra-Polish E2E suites (3)
  ['v7-w8-uia-ultra', process.execPath, ['test/v7-w8-uia-ultra.mjs']],
  ['v7-w8-browser-ultra', process.execPath, ['test/v7-w8-browser-ultra.mjs'], 240000],
  ['v7-w8-server-ultra', process.execPath, ['test/v7-w8-server-ultra.mjs']],
  // Iteration 1 E2E Polish regression suites (8)
  ['v7-iter1-browser-settle', process.execPath, ['test/v7-iter1-browser-settle.mjs']],
  ['v7-iter1-browser-outline', process.execPath, ['test/v7-iter1-browser-outline.mjs']],
  ['v7-iter1-obs-bidi', process.execPath, ['test/v7-iter1-obs-bidi.mjs']],
  ['v7-iter1-activity', process.execPath, ['test/v7-iter1-activity.mjs']],
  ['v7-iter1-artifact-bridge', process.execPath, ['test/v7-iter1-artifact-bridge.mjs']],
  ['v7-iter1-os-dialog-relay', process.execPath, ['test/v7-iter1-os-dialog-relay.mjs']],
  ['v7-iter1-state-guard', process.execPath, ['test/v7-iter1-state-guard.mjs']],
  ['v7-iter1-server', process.execPath, ['test/v7-iter1-server.mjs']],
  // Iteration 3 Ultra-Upgrade regression suites (13)
  ['v7-iter3-w01-extension', process.execPath, ['test/v7-iter3-w01-extension.mjs']],
  ['v7-iter3-w02-browser-core', process.execPath, ['test/v7-iter3-w02-browser-core.mjs']],
  ['v7-iter3-w03-outline', process.execPath, ['test/v7-iter3-w03-outline.mjs']],
  ['v7-iter3-w04-bidi-lifecycle', process.execPath, ['test/v7-iter3-w04-bidi-lifecycle.mjs']],
  ['v7-iter3-w05-broker-acl', process.execPath, ['test/v7-iter3-w05-broker-acl.mjs']],
  ['v7-iter3-w06-policy-crosslane', process.execPath, ['test/v7-iter3-w06-policy-crosslane.mjs']],
  ['v7-iter3-w07-learning-healing', process.execPath, ['test/v7-iter3-w07-learning-healing.mjs']],
  ['v7-iter3-w08-dsh-plugin', process.execPath, ['test/v7-iter3-w08-dsh-plugin.mjs']],
  ['v7-iter3-w09-visual-grid', process.execPath, ['test/v7-iter3-w09-visual-grid.mjs']],
  ['v7-iter3-w10-ux-doctor-report', process.execPath, ['test/v7-iter3-w10-ux-doctor-report.mjs']],
  ['v7-iter3-w11-desktop-ps1', process.execPath, ['test/v7-iter3-w11-desktop-ps1.mjs']],
  ['v7-iter3-w12-native-cs', process.execPath, ['test/v7-iter3-w12-native-cs.mjs']],
  ['v7-iter3-w13-server-ultra', process.execPath, ['test/v7-iter3-w13-server-ultra.mjs']],
  // Iteration 4 Ultra-Upgrade & Codex R13 P1-1/P1-2 closure regression suites (16)
  ['v7-iter4-w01-browser-core', process.execPath, ['test/v7-iter4-w01-browser-core.mjs']],
  ['v7-iter4-w02-outline-loop', process.execPath, ['test/v7-iter4-w02-outline-loop.mjs']],
  ['v7-iter4-w03-extension', process.execPath, ['test/v7-iter4-w03-extension.mjs']],
  ['v7-iter4-w04-desktop-ps1', process.execPath, ['test/v7-iter4-w04-desktop-ps1.mjs']],
  ['v7-iter4-w05-native-acl', process.execPath, ['test/v7-iter4-w05-native-acl.mjs']],
  ['v7-iter4-w06-policy-taint', process.execPath, ['test/v7-iter4-w06-policy-taint.mjs']],
  ['v7-iter4-w07-observation-budget', process.execPath, ['test/v7-iter4-w07-observation-budget.mjs']],
  ['v7-iter4-w08-stategraph-recipe', process.execPath, ['test/v7-iter4-w08-stategraph-recipe.mjs']],
  ['v7-iter4-w09-artifact-dialog', process.execPath, ['test/v7-iter4-w09-artifact-dialog.mjs']],
  ['v7-iter4-w10-handoff-decouple', process.execPath, ['test/v7-iter4-w10-handoff-decouple.mjs']],
  ['v7-iter4-w11-dsh-host', process.execPath, ['test/v7-iter4-w11-dsh-host.mjs']],
  ['v7-iter4-w12-client-ux', process.execPath, ['test/v7-iter4-w12-client-ux.mjs']],
  ['v7-iter4-w13-catalog-settings', process.execPath, ['test/v7-iter4-w13-catalog-settings.mjs']],
  ['v7-iter4-w14-bidi-report-doctor', process.execPath, ['test/v7-iter4-w14-bidi-report-doctor.mjs']],
  ['v7-iter4-w15-workflow-decouple', process.execPath, ['test/v7-iter4-w15-workflow-decouple.mjs']],
  ['v7-iter4-w16-server-ultra', process.execPath, ['test/v7-iter4-w16-server-ultra.mjs']],
  // Iteration 5 Ultra-Upgrade & Codex R14 closure regression suites (16)
  ['v7-iter5-w01-browser-ultra', process.execPath, ['test/v7-iter5-w01-browser-ultra.mjs']],
  ['v7-iter5-w02-outline-frames', process.execPath, ['test/v7-iter5-w02-outline-frames.mjs']],
  ['v7-iter5-w03-extension', process.execPath, ['test/v7-iter5-w03-extension.mjs']],
  ['v7-iter5-w04-desktop-ps1', process.execPath, ['test/v7-iter5-w04-desktop-ps1.mjs']],
  ['v7-iter5-w05-overlay-events', process.execPath, ['test/v7-iter5-w05-overlay-events.mjs']],
  ['v7-iter5-w06-bgd-security', process.execPath, ['test/v7-iter5-w06-bgd-security.mjs']],
  ['v7-iter5-w07-snippet-dialog', process.execPath, ['test/v7-iter5-w07-snippet-dialog.mjs']],
  ['v7-iter5-w08-locator-cache', process.execPath, ['test/v7-iter5-w08-locator-cache.mjs']],
  ['v7-iter5-w09-handoff-activity', process.execPath, ['test/v7-iter5-w09-handoff-activity.mjs']],
  ['v7-iter5-w10-workflows', process.execPath, ['test/v7-iter5-w10-workflows.mjs']],
  ['v7-iter5-w11-dsh-rolekv', process.execPath, ['test/v7-iter5-w11-dsh-rolekv.mjs']],
  ['v7-iter5-w12-client-ux', process.execPath, ['test/v7-iter5-w12-client-ux.mjs']],
  ['v7-iter5-w13-catalog-slimming', process.execPath, ['test/v7-iter5-w13-catalog-slimming.mjs']],
  ['v7-iter5-w14-bidi-report-doctor', process.execPath, ['test/v7-iter5-w14-bidi-report-doctor.mjs']],
  ['v7-iter5-w15-ext-install', process.execPath, ['test/v7-iter5-w15-ext-install.mjs']],
  ['v7-iter5-w16-server-ultra', process.execPath, ['test/v7-iter5-w16-server-ultra.mjs']],
  // Iteration 6 Ultra-Upgrade, R15 telemetry & Codex R15 closure regression suites (15)
  ['v7-iter6-w01-browser-core', process.execPath, ['test/v7-iter6-w01-browser-core.mjs']],
  ['v7-iter6-w02-outline-folding-recovery', process.execPath, ['test/v7-iter6-w02-outline-folding-recovery.mjs']],
  ['v7-iter6-w03-extension-l4', process.execPath, ['test/v7-iter6-w03-extension-l4.mjs']],
  ['v7-iter6-w04-desktop-ps1', process.execPath, ['test/v7-iter6-w04-desktop-ps1.mjs']],
  ['v7-iter6-w05-security-ifc-decouple', process.execPath, ['test/v7-iter6-w05-security-ifc-decouple.mjs']],
  ['v7-iter6-w06-memory-firewall', process.execPath, ['test/v7-iter6-w06-memory-firewall.mjs']],
  ['v7-iter6-w07-workflow-replay', process.execPath, ['test/v7-iter6-w07-workflow-replay.mjs']],
  ['v7-iter6-w08-sso-handoff-tar', process.execPath, ['test/v7-iter6-w08-sso-handoff-tar.mjs']],
  ['v7-iter6-w09-diagnostics-bidi', process.execPath, ['test/v7-iter6-w09-diagnostics-bidi.mjs']],
  ['v7-iter6-w10-shared-utils-bloat', process.execPath, ['test/v7-iter6-w10-shared-utils-bloat.mjs']],
  ['v7-iter6-w11-catalog-schemas', process.execPath, ['test/v7-iter6-w11-catalog-schemas.mjs']],
  ['v7-iter6-w12-client-host-ux', process.execPath, ['test/v7-iter6-w12-client-host-ux.mjs']],
  ['v7-iter6-w13-locator-cache-semantics', process.execPath, ['test/v7-iter6-w13-locator-cache-semantics.mjs']],
  ['v7-iter6-w14-completion-hygiene', process.execPath, ['test/v7-iter6-w14-completion-hygiene.mjs']],
  ['v7-iter6-w15-server-ultra', process.execPath, ['test/v7-iter6-w15-server-ultra.mjs']],
  ['v7-issue178-tab-continuity', process.execPath, ['test/v7-issue178-tab-continuity.mjs']],
  ['v7-tierA-brand-and-paths', process.execPath, ['test/v7-tierA-brand-and-paths.mjs']],
  ['v7-tierA-standalone-takeover', process.execPath, ['test/v7-tierA-standalone-takeover.mjs']],
  ['v7-tierA-installer', process.execPath, ['test/v7-tierA-installer.mjs']],
  ['v7-tierA-single-pkg-isolation', process.execPath, ['test/v7-tierA-single-pkg-isolation.mjs']],
  ['v7-tierA-settings-cli-web', process.execPath, ['test/v7-tierA-settings-cli-web.mjs']],
  ['v7-tierA-multi-harness-extension', process.execPath, ['test/v7-tierA-multi-harness-extension.mjs']],
  ['storage-acl-toctou-and-classification', process.execPath, ['test/storage-acl-toctou-and-classification.mjs']],
  ['usage-history', process.execPath, ['test/usage-history.mjs']]
];
const results = [];
const selected = process.env.WCU_TEST_SUITES?.split(',').filter(Boolean);
if (selected?.some(name => !suites.some(suite => suite[0] === name))) throw new Error('Unknown WCU_TEST_SUITES selection');
const spec = process.env.WCU_TEST_SHARD;
let tasks = suites.filter(([name]) => !selected || selected.includes(name))
  .map(([name, command, args, timeout]) => ({name, suite:name, command, args, timeout}));
if (spec !== undefined) {
  if (selected || !/^[1-9]\d*\/[1-9]\d*$/.test(spec))
    throw new Error('WCU_TEST_SHARD requires k/n and cannot be combined with WCU_TEST_SUITES');
  const [index, count] = spec.split('/').map(Number);
  const hostSuite = process.env.WCU_HOST_SUITE;
  if (hostSuite && !suites.some(([name]) => name === hostSuite)) throw new Error('Unknown WCU_HOST_SUITE');
  const bin = planShards(suites.filter(([name]) => name !== hostSuite), count, powershell)[index - 1];
  if (!bin?.tasks.length) throw new Error('Invalid or empty shard ' + spec);
  tasks = bin.tasks;
  console.error('Shard ' + spec + ': ' + tasks.length + ' tasks, estimated ' + bin.seconds + 's including post-tests');
}
if (listOnly) {
  console.log(JSON.stringify(tasks.map(t => t.name)));
  process.exit(0);
}
// Let each PowerShell rebuild its own module path. Inheriting pwsh's modules
// can break Windows PowerShell 5.1 Get-Acl even inside a nested child.
if (process.env.GITHUB_ACTIONS === 'true') delete process.env.PSModulePath;
makePrivateTemp(root);
if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `artifactRoot=${root}\n`);
console.log(`Isolated test artifacts: ${root}`);
// CI runners differ a lot in speed, and the live suites drive real browsers
// and UIA providers. On CI a failed suite runs once more in a fresh directory;
// both attempts keep their diagnostics, and only a repeated failure fails the
// run. Local runs never retry.
const attempts = process.env.CI ? 2 : 1;
for (const {name, suite, command, args, timeout = 180000} of tasks) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const temp = path.join(root, attempt === 1 ? name : `${name}-retry`);
    await mkdir(temp);
    const start = Date.now();
    const result = spawnSync(command, args.map(arg => arg === path.join(root, suite) ? temp : arg), {
      cwd: checkout,
      // Many suites run PowerShell scripts (-File or dot-sourced). Windows
      // client editions default to the Restricted execution policy, which
      // refuses them. Like the plugin's own -ExecutionPolicy Bypass launches,
      // the suites bypass it in their own processes only. A policy set by
      // Group Policy still wins.
      env: { ...process.env, TEMP: temp, TMP: temp, NODE_ENV: 'test', WCU_BROWSER_HEADLESS: '1', WCU_TEST_NO_TAKEOVER: '1', WCU_INDICATOR: '0', WINDOWS_CU_POWERSHELL: powershell, PSExecutionPolicyPreference: process.env.PSExecutionPolicyPreference || 'Bypass' },
      windowsHide: true,
      encoding: 'utf8',
      timeout,
      maxBuffer: 4 * 1024 * 1024
    });
    await writeFile(path.join(temp, 'stdout.log'), result.stdout || '');
    await writeFile(path.join(temp, 'stderr.log'), (result.stderr || '') + (result.error ? '\n' + result.error.message : ''));
    // Keep stage timings visible in successful CI jobs as well as failures.
    if (['bundle-startup','uia-native-smoke','uia-chromium-smoke','uia-page-content-benchmark','uia-chromium-lazy-smoke','uia-gecko-smoke','browser-lane','v7-w6-firefox-bidi-security'].includes(name) && result.stdout) console.log(result.stdout.trimEnd());
    const passed = result.status === 0 && !result.error;
    results.push({ name, attempt, passed, exitCode: result.status, durationMs: Date.now() - start });
    await writeFile(path.join(root, 'results.json'), JSON.stringify({ powershell, node: process.version, results }, null, 2) + '\n');
    console.log(`${passed ? 'PASS' : 'FAIL'} ${name}${attempt > 1 ? ' (retry)' : ''} (${Date.now() - start} ms)`);
    if (passed) {
      if (attempt > 1) console.log(`::warning title=${name} passed on retry::${name} failed once on this runner; the first attempt's diagnostics are in the ${name} folder of the regression artifact`);
      break;
    }
    if (result.stderr) console.error(result.stderr);
    if (result.error) console.error(result.error.message);
    console.error(`Diagnostics retained in ${temp}`);
    // Continue independent suites so one failure does not hide later results.
    if (attempt === attempts) process.exitCode = 1;
  }
}
