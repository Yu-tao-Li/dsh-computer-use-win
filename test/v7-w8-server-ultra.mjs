// Wave 8 Ultra Server Upgrade Verification Suite (v7-w8-server-ultra):
// Covers B6-P0 double-write guard & launchApp waitForSafeMoment dedup,
// D8 T15 download attribution (Codex C-04 strict causal proof & CSP blocked non-pollution & timeoutMs hint),
// A2 batch pre-render pruning + finalObservation('delta'|'none') + focusQuery + readBackIds + shortcuts dedup,
// A4 observeAfter shared observer (incl. disabled-tool refusal & timeout non-replay) + A1 includeBounds,
// B6 desktop batch_window_probe + fallback, C7 desktop expectEffect (same_page_update / probe_inprocess_dialog /
// check_hwnds / control-flyout non-unexpectedDialog), summarizeDesktopEffect (modalDialogDetected / stateAfter /
// closedPopupCount / Codex C-06 weak-evidence barrier), buildDesktopAfterState valueDigest symmetry,
// applyExpectEffectToV7 stale-recovery cleanup, and D12 tool descriptions + step.expect hint.
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { McpTestClient } from './mcp-test-client.mjs';
import { copyExtensionFixture } from './copy-extension-fixture.mjs';
import { TOOL_NAMES, LITE_TOOL_NAMES, isBrowserCall } from '../mcp/catalog.mjs';
import { extractTargetWindowFromTimeline } from '../mcp/dsh-plugin.mjs';
import { prepareApprovalCheck } from '../mcp/policy.mjs';
import { computeDesktopBusinessFingerprint } from '../mcp/cross-lane-guard.mjs';
import { shouldBlockBatchNextWrite } from '../mcp/browser-errors.mjs';

process.env.NODE_ENV = 'test';
process.env.WCU_TEST_NO_TAKEOVER = '1';

const {
  verifyExpectEffect,
  applyExpectEffectToV7,
  buildDesktopAfterState,
  summarizeDesktopEffect,
  evaluateBrowserDownloadAttribution,
  updateRecentUnattributedDownloadTriggers,
  computeDesktopSemanticSubtreeDigest,
  isControlLevelFlyout,
} = await import('../mcp/server.mjs');

const PFX = 'windows_computer_use_';
const results = {};

function parsePrimary(res) {
  return JSON.parse(res.content[0].text);
}

async function readMockLog(logPath) {
  try {
    const raw = await readFile(logPath, 'utf8');
    return raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(l => JSON.parse(l));
  } catch {
    return [];
  }
}

async function stopClient(client) {
  if (!client?.child) return;
  try { client.child.stdin.end(); } catch {}
  const timer = setTimeout(() => { try { client.child.kill(); } catch {} }, 5000);
  if (client.child.exitCode === null) {
    await new Promise(resolve => client.child.once('exit', resolve));
  }
  clearTimeout(timer);
}

// ============================================================================
// 1. Pure Unit Tests: valueDigest symmetry, C7 summarizeDesktopEffect + C-06,
//    applyExpectEffectToV7, clock-immune subtree digest, flyout filter, D8 T15
// ============================================================================
{
  // 1a. buildDesktopAfterState valueDigest symmetry (no fabricated fingerprint diff)
  const afterSetVal = buildDesktopAfterState(
    { windowObservation: { hwnd: 101, title: 'Doc' }, verifyValue: 'Alpha' },
    { windowHandle: 101, title: 'Doc', processName: 'notepad.exe' },
    101,
    null,
  );
  assert.ok(afterSetVal.valueDigest, 'verifyValue must produce valueDigest');
  const afterClickNoVerify = buildDesktopAfterState(
    { windowObservation: { hwnd: 101, title: 'Doc' }, verification: 'sent' },
    afterSetVal,
    101,
    null,
  );
  assert.equal(afterClickNoVerify.valueDigest, afterSetVal.valueDigest, 'missing verifyValue must preserve prev.valueDigest');
  assert.equal(afterClickNoVerify.value, undefined, 'must not carry stale raw value into next call');
  assert.equal(
    computeDesktopBusinessFingerprint(afterSetVal),
    computeDesktopBusinessFingerprint(afterClickNoVerify),
    'fingerprint must stay symmetric when verifyValue is omitted',
  );

  // 1b. summarizeDesktopEffect strong signals: modalDialogDetected, stateAfter, closedPopupCount
  const effModal = summarizeDesktopEffect(
    'close_window',
    { ok: true, closed: false, modalDialogDetected: true },
    { windowHandle: 101, title: 'Doc' },
    { windowHandle: 101, title: 'Doc', dialogOpened: true },
    null,
    null,
  );
  assert.equal(effModal.changed, true);
  assert.equal(effModal.noVisibleEffect, false);
  assert.ok(effModal.evidence?.includes('modal_dialog_detected'));

  const effStateAfter = summarizeDesktopEffect(
    'click',
    { ok: true, verification: 'sent', stateBefore: { checked: false }, stateAfter: { checked: true } },
    { windowHandle: 101, title: 'Settings' },
    { windowHandle: 101, title: 'Settings' },
    null,
    null,
  );
  assert.equal(effStateAfter.changed, true);
  assert.equal(effStateAfter.noVisibleEffect, false);
  assert.ok(effStateAfter.evidence?.includes('state_after_changed'));

  const effClosedPopup = summarizeDesktopEffect(
    'keypress',
    { ok: true, verification: 'sent', closedPopupCount: 1 },
    { windowHandle: 101, title: 'Editor' },
    { windowHandle: 101, title: 'Editor' },
    null,
    null,
  );
  assert.equal(effClosedPopup.changed, true);
  assert.equal(effClosedPopup.noVisibleEffect, false);
  assert.ok(effClosedPopup.evidence?.includes('closed_popup'));

  // 1c. Codex C-06 weak signals: eliminate noVisibleEffect false positive & emit evidence,
  //     but keep changed=undefined so v7.outcome stays 'unconfirmed' and requiresTerminal barrier holds!
  for (const [label, payload, expectedEvidence] of [
    ['caret', { ok: true, verification: 'sent', noVisibleEffect: true, textOrCaretChanged: true }, 'text_or_caret_changed'],
    ['clipboard', { ok: true, verification: 'sent', noVisibleEffect: true, clipboardSeqChanged: true }, 'clipboard_seq_changed'],
    ['canvasDiff', { ok: true, verification: 'sent', noVisibleEffect: true, actionDiff: { changed: true, diffRatio: 0.14 } }, 'action_diff_changed'],
  ]) {
    const effWeak = summarizeDesktopEffect('click', payload, { windowHandle: 101 }, { windowHandle: 101 }, null, null);
    assert.equal(effWeak.noVisibleEffect, false, `${label}: weak evidence must suppress noVisibleEffect false positive`);
    assert.equal(effWeak.changed, undefined, `${label}: weak evidence must NOT set changed=true (Codex C-06)`);
    assert.equal(effWeak.weakEvidenceOnly, true);
    assert.ok(effWeak.evidence?.includes(expectedEvidence), `${label}: must expose ${expectedEvidence}`);
  }

  // 1d. applyExpectEffectToV7 clears resolved recovery on confirmed promotion, preserves hard error/rejected/loop
  const v7Resolved = applyExpectEffectToV7(
    {
      v: 1,
      backend: 'uia',
      dispatch: 'sent',
      outcome: 'unconfirmed',
      reason: 'unconfirmed_desktop_write',
      recovery: { retryable: false, suggestedAction: 'read_only_recheck' },
      transitionDiff: { expected: { kind: 'dialog_open' }, observed: { opened: false } },
    },
    { ok: true, verified: true, expected: { kind: 'dialog_open' }, observed: { opened: true } },
  );
  assert.equal(v7Resolved.outcome, 'confirmed');
  assert.equal(v7Resolved.transitionVerified, true);
  assert.equal(v7Resolved.recovery, undefined, 'resolved expectEffect must clear stale unconfirmed recovery');
  assert.equal(v7Resolved.transitionDiff, undefined);

  const v7Rejected = applyExpectEffectToV7(
    {
      v: 1,
      backend: 'uia',
      dispatch: 'not_sent',
      outcome: 'rejected',
      reason: 'wcu_policy_denied',
      recovery: { retryable: false, suggestedAction: 'human_handoff_required', requiresHumanHandoff: true },
    },
    { ok: true, verified: true, expected: { kind: 'same_page_update' }, observed: { updateObserved: true } },
  );
  assert.equal(v7Rejected.outcome, 'rejected', 'rejected outcome must not be promoted');
  assert.ok(v7Rejected.recovery?.requiresHumanHandoff, 'rejected recovery must be preserved');

  const v7Loop = applyExpectEffectToV7(
    {
      v: 1,
      backend: 'uia',
      dispatch: 'sent',
      outcome: 'unconfirmed',
      reason: 'desktop_loop_circuit_breaker',
      recovery: { retryable: false, loopDetected: true, suggestedAction: 'stop_repeating' },
    },
    { ok: true, verified: true, expected: { kind: 'dialog_open' }, observed: { opened: true } },
  );
  assert.equal(v7Loop.outcome, 'unconfirmed', 'loop recovery must not be wiped');
  assert.equal(v7Loop.recovery?.loopDetected, true);

  // 1e. Clock-immune semantic subtree digest & control-level flyout filtering
  const treeClock1 = {
    id: 'w1', controlType: 'Window', name: 'App',
    children: [
      { id: 'b1', controlType: 'Button', name: 'Run' },
      { id: 'sb', controlType: 'StatusBar', name: 'Status', children: [{ id: 'clk', controlType: 'Text', name: '14:32:01' }] },
      { id: 'pb', controlType: 'ProgressBar', name: 'Spinner 45%' },
    ],
  };
  const treeClock2 = {
    id: 'w1', controlType: 'Window', name: 'App',
    children: [
      { id: 'b1', controlType: 'Button', name: 'Run' },
      { id: 'sb', controlType: 'StatusBar', name: 'Status', children: [{ id: 'clk', controlType: 'Text', name: '14:32:02' }] },
      { id: 'pb', controlType: 'ProgressBar', name: 'Spinner 72%' },
    ],
  };
  const treeRealChange = {
    id: 'w1', controlType: 'Window', name: 'App',
    children: [
      { id: 'b1', controlType: 'Button', name: 'Done', hasKeyboardFocus: true },
      { id: 'sb', controlType: 'StatusBar', name: 'Status', children: [{ id: 'clk', controlType: 'Text', name: '14:32:02' }] },
    ],
  };
  const d1 = computeDesktopSemanticSubtreeDigest(treeClock1);
  const d2 = computeDesktopSemanticSubtreeDigest(treeClock2);
  const d3 = computeDesktopSemanticSubtreeDigest(treeRealChange);
  assert.equal(d1.digest, d2.digest, 'clock/progress animation ticks must not change semantic subtree digest');
  assert.notEqual(d2.digest, d3.digest, 'real control/focus update must change semantic subtree digest');

  assert.equal(isControlLevelFlyout({ controlType: 'Calendar', className: 'CalendarView' }), true);
  assert.equal(isControlLevelFlyout({ controlType: 'ComboBox', className: 'ComboLBox' }), true);
  assert.equal(isControlLevelFlyout({ kind: 'save_confirm', className: '#32770', isModal: true }), false);

  const samePageWithFlyout = verifyExpectEffect(
    { kind: 'same_page_update' },
    { windowHandle: 101 },
    { windowHandle: 101, changed: true, dialog: { type: 'Calendar', className: 'CalendarView', title: 'Date Picker' } },
    { verification: 'observed' },
  );
  assert.equal(samePageWithFlyout.verified, true, 'Calendar/ComboBox flyout must NOT trigger unexpectedDialog');

  // 1f. D8 T15 download attribution (Codex C-04 strict causal proof)
  const navId = 'nav_a1b2c3d4e5f6';
  const now = Date.now();
  // Nav with strong causal proof passes & honors per-record single-field match
  const navOkAttr = evaluateBrowserDownloadAttribution({
    isNavAction: true,
    navActionId: navId,
    sameDownloadTab: true,
    downloadStarts: [{ guid: 'g1', url: 'https://cdn.test/report.pdf', suggestedFilename: 'report.pdf', initiatedByNav: true, navActionId: navId, initiatedAt: now }],
    actionStartedAt: now - 5,
    actionFinishedAt: now + 5,
    match: 'report.pdf',
  });
  assert.equal(navOkAttr.downloadAttributionAmbiguous, false);
  assert.equal(navOkAttr.scopedDownloadStarts.length, 1);
  const navVerdictOk = verifyExpectEffect(
    { kind: 'download_start', match: 'report.pdf' },
    { downloadsCount: 0 },
    { currentDownloadStarts: navOkAttr.scopedDownloadStarts, downloadAttributionAmbiguous: navOkAttr.downloadAttributionAmbiguous },
    { isDownload: true, downloadStarted: true },
  );
  assert.equal(navVerdictOk.verified, true);

  // Codex C-04: Nav WITHOUT initiatedByNav/navActionId MUST NOT pass even when isDownload/downloadStarted are true!
  const navNoProofAttr = evaluateBrowserDownloadAttribution({
    isNavAction: true,
    navActionId: navId,
    sameDownloadTab: false,
    downloadStarts: null,
    metaDownloads: [{ guid: 'g2', url: 'https://cdn.test/report.pdf', suggestedFilename: 'report.pdf' }],
    actionStartedAt: now - 5,
    actionFinishedAt: now + 5,
    match: 'report.pdf',
  });
  assert.deepEqual(navNoProofAttr.scopedDownloadStarts, [], 'unproven nav downloads must not enter currentDownloadStarts');
  const navVerdictNoProof = verifyExpectEffect(
    { kind: 'download_start', match: 'report.pdf' },
    { downloadsCount: 0 },
    { currentDownloadStarts: navNoProofAttr.scopedDownloadStarts, downloadStarted: true, downloadsCount: 1 },
    { isDownload: true, downloadStarted: true, downloads: [{ filename: 'report.pdf' }] },
  );
  assert.equal(navVerdictNoProof.verified, false, 'Codex C-04: isDownload/downloadStarted MUST NOT be a confirmation shortcut');

  // Nav with wrong navActionId or stray click download during nav -> rejected/ambiguous
  const navWrongIdAttr = evaluateBrowserDownloadAttribution({
    isNavAction: true,
    navActionId: navId,
    sameDownloadTab: true,
    downloadStarts: [{ guid: 'g3', url: 'https://cdn.test/other.zip', suggestedFilename: 'other.zip', initiatedByNav: true, navActionId: 'nav_other', initiatedAt: now }],
    actionStartedAt: now - 5,
    actionFinishedAt: now + 5,
    match: 'other.zip',
  });
  assert.equal(navWrongIdAttr.downloadAttributionAmbiguous, true);

  // Regular click without synchronous proof stays strictly ambiguous
  const clickUnproven = evaluateBrowserDownloadAttribution({
    isNavAction: false,
    sameDownloadTab: true,
    downloadStarts: [{ guid: 'g4', url: 'https://cdn.test/timer.zip', suggestedFilename: 'timer.zip', initiatedAt: now }],
    effMeta: { tagName: 'BUTTON', clickDefaultExecuted: false },
    actionStartedAt: now - 5,
    actionFinishedAt: now + 5,
  });
  assert.equal(clickUnproven.downloadAttributionAmbiguous, true, 'ordinary click without sync proof must stay ambiguous');

  // D8 T15: CSP-blocked click (downloadBlockedReason) MUST NOT be appended to _recentUnattributedDownloadTriggers
  // and MUST NOT erase pre-existing triggers; subsequent address-bar nav download passes cleanly!
  const priorTrigger = {
    id: 'prior1',
    at: now - 1000,
    docKey: 'https://sandbox.test/page',
    docInstanceId: 'doc1',
    action: 'click',
    elementId: 'b1:e1',
    tagName: 'A',
    linkHref: 'https://sandbox.test/old.bin',
    consumed: false,
  };
  const afterCspBlockedClick = updateRecentUnattributedDownloadTriggers([priorTrigger], {
    sameDoc: true,
    nowTs: now,
    resultMeta: { ok: true, downloadBlockedReason: 'Download is disallowed by CSP sandbox' },
    isWriteAction: true,
    isNavAction: false,
    actionStartedAt: now - 50,
    actionFinishedAt: now,
    action: 'click',
    args: { elementId: 'b1:e2' },
    effMeta: { tagName: 'A', linkHref: 'https://sandbox.test/blocked.pdf', downloadAttr: 'blocked.pdf', clickDefaultExecuted: true },
    docKey: 'https://sandbox.test/page',
    docInstanceId: 'doc1',
  });
  assert.equal(afterCspBlockedClick.length, 1, 'CSP-blocked click must NOT be added to _recentUnattributedDownloadTriggers');
  assert.equal(afterCspBlockedClick[0].id, 'prior1', 'CSP-blocked click must NOT wipe pre-existing triggers');

  // Normal unblocked download click IS recorded into _recentUnattributedDownloadTriggers
  const afterNormalClick = updateRecentUnattributedDownloadTriggers(afterCspBlockedClick, {
    sameDoc: true,
    nowTs: now + 10,
    resultMeta: { ok: true },
    isWriteAction: true,
    isNavAction: false,
    actionStartedAt: now + 1,
    actionFinishedAt: now + 10,
    action: 'click',
    args: { elementId: 'b1:e3' },
    effMeta: { tagName: 'A', linkHref: 'https://sandbox.test/normal.pdf', downloadAttr: 'normal.pdf', clickDefaultExecuted: true },
    docKey: 'https://sandbox.test/page',
    docInstanceId: 'doc1',
  });
  assert.equal(afterNormalClick.length, 2, 'normal download click must still be recorded');

  // Subsequent address-bar nav download with browser.mjs provenance succeeds cleanly even with prior trigger history
  const navAfterCspAttr = evaluateBrowserDownloadAttribution({
    isNavAction: true,
    navActionId: navId,
    sameDownloadTab: true,
    downloadStarts: [{ guid: 'g5', url: 'https://sandbox.test/blocked.pdf', suggestedFilename: 'blocked.pdf', _provenance: { initiatedByNav: true, navActionId: navId, startedAt: now + 20 } }],
    priorDownloadCandidates: afterCspBlockedClick,
    actionStartedAt: now + 15,
    actionFinishedAt: now + 25,
    match: 'blocked.pdf',
  });
  assert.equal(navAfterCspAttr.downloadAttributionAmbiguous, false);
  assert.equal(navAfterCspAttr.scopedDownloadStarts.length, 1);

  results.pureUnits = 'passed';
}

// ============================================================================
// 2. Live MCP Server E2E Sandbox Tests against Ultra Mock PowerShell Backend
// ============================================================================
const ULTRA_MOCK_PS1 = `param([switch]$Persistent)
Import-Module "$PSHOME/Modules/Microsoft.PowerShell.Utility/Microsoft.PowerShell.Utility.psd1" -ErrorAction Stop
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
$script:treeReadCount = 0
$script:closePollCount = 0
$script:inProcPollCount = 0

function Read-MockState {
  $p = $env:WCU_MOCK_STATE_FILE
  if ($p -and [System.IO.File]::Exists($p)) {
    try {
      $txt = [System.IO.File]::ReadAllText($p, $utf8NoBom)
      if ($txt.Trim()) { return ($txt | ConvertFrom-Json) }
    } catch {}
  }
  return $null
}

function Append-MockLog($action, $argsObj) {
  $lp = $env:WCU_MOCK_LOG_FILE
  if (-not $lp) { return }
  $entry = @{ action = $action; args = $argsObj; ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() } | ConvertTo-Json -Depth 12 -Compress
  [System.IO.File]::AppendAllText($lp, $entry + [Environment]::NewLine, $utf8NoBom)
}

[Console]::WriteLine((@{
  type = 'ready'; protocol = 1; pid = $PID;
  capabilities = @{ batch_window_probe = $true; probe_inprocess_dialog = $true; check_hwnds = $true }
} | ConvertTo-Json -Compress))

while ($null -ne ($line = [Console]::In.ReadLine())) {
  if (-not $line.Trim()) { continue }
  $req = $line | ConvertFrom-Json
  $action = [string]$req.action
  $a = $req.args
  Append-MockLog $action $a
  $state = Read-MockState
  $result = @{ id = $req.id; ok = $true; action = $action }

  if ($action -eq 'health') {
    $result.inputDesktopAvailable = $true; $result.pid = $PID
  }
  elseif ($action -eq 'disarm_input_hold' -or $action -eq 'release_input') {
    $result.disarmed = $true
  }
  elseif ($action -eq 'input_state') {
    $result.held = $false; $result.fullscreen = $false; $result.foreground = 101
  }
  elseif ($action -eq 'batch_window_probe') {
    if ($state -and $state.failBatchProbe -eq $true) {
      $result.ok = $false; $result.error = 'UNSUPPORTED_PROBE'
    } else {
      $title = if ($state -and $state.winTitle) { [string]$state.winTitle } else { 'Ultra Editor' }
      $result.probe = $true
      $result.targetAlive = $true
      $result.targetWindow = @{ nativeWindowHandle = 101; processId = 7701; processName = 'notepad.exe'; name = $title; className = 'Notepad' }
      $result.dialog = ($state -and $state.probeDialog -eq $true)
      if ($state -and $state.probeModalDialog) {
        $result.modalDialog = $state.probeModalDialog
      }
      if ($state -and $state.probeNewWindows -and $a.knownHwnds) {
        $result.newWindows = @($state.probeNewWindows)
      } else {
        $result.newWindows = @()
      }
    }
  }
  elseif ($action -eq 'check_hwnds') {
    $script:closePollCount++
    $stillAlive = ($state -and $state.dialogAlivePolls -and $script:closePollCount -lt [int]$state.dialogAlivePolls)
    $arr = @($a.hwnds | ForEach-Object { @{ hwnd = [int64]$_; alive = [bool]$stillAlive; visible = [bool]$stillAlive; title = 'Save As' } })
    $result.hwnds = $arr
    $result.results = $arr
  }
  elseif ($action -eq 'probe_inprocess_dialog') {
    $script:inProcPollCount++
    if ($state -and $state.inProcessOverlay) {
      $result.probe = $true
      $result.inProcessOverlayOpened = $state.inProcessOverlay
    } else {
      $result.probe = $true
      $result.inProcessOverlayOpened = $false
    }
  }
  elseif ($action -eq 'list_windows') {
    if ($state -and $state.windows) {
      $result.windows = @($state.windows)
    } else {
      $title = if ($state -and $state.winTitle) { [string]$state.winTitle } else { 'Ultra Editor' }
      $result.windows = @(@{ nativeWindowHandle = 101; processId = 7701; processName = 'notepad.exe'; name = $title; className = 'Notepad' })
    }
  }
  elseif ($action -eq 'tree' -or $action -eq 'snapshot') {
    if ($state -and $state.hangTreeMs -and [int]$state.hangTreeMs -gt 0) {
      Start-Sleep -Milliseconds ([int]$state.hangTreeMs)
    }
    $script:treeReadCount++
    $hwnd = if ($a.nativeWindowHandle) { [int]$a.nativeWindowHandle } else { 101 }
    $pidVal = if ($hwnd -eq 202) { 8802 } elseif ($state -and $state.treePid) { [int]$state.treePid } else { 7701 }
    $title = if ($hwnd -eq 202) { 'Second App' } elseif ($state -and $state.treeTitle) { [string]$state.treeTitle } else { 'Ultra Editor' }
    $btnName = if ($state -and $state.treeButtonName) { [string]$state.treeButtonName } else { 'Save' }
    if ($state -and $state.samePageUpdateOnPoll -and $script:treeReadCount -ge [int]$state.samePageUpdateOnPoll) {
      $btnName = 'Saved Successfully'
    }
    $clockText = if ($state -and $state.tickClock -eq $true) { "14:32:0$($script:treeReadCount % 9)" } else { '14:32:00' }
    $result.nodeCount = 25
    $result.scope = if ($a.scope) { [string]$a.scope } else { 'active_window' }
    $result.viewMode = if ($a.viewMode) { [string]$a.viewMode } else { 'control' }
    $result.includeOffscreen = [bool]$a.includeOffscreen
    $result.windowObservation = @{ hwnd = $hwnd; processId = $pidVal; processName = 'notepad.exe'; title = $title }
    if ($state -and $state.emitShortcuts -eq $true) {
      $result.shortcuts = @(
        @{ name = 'Save'; acceleratorKey = 'Ctrl+S'; id = 'uia:rt:save' },
        @{ name = 'Find'; acceleratorKey = 'Ctrl+F'; id = 'uia:rt:find' }
      )
    }
    $result.tree = @{
      id = "w$hwnd"; controlType = 'Window'; name = $title; nativeWindowHandle = $hwnd; processId = $pidVal;
      children = @(
        @{ id = 'uia:rt:btn-save'; controlType = 'Button'; name = $btnName; boundingBox = @{ x = 20; y = 30; width = 80; height = 28 } },
        @{ id = 'uia:rt:btn-extra'; controlType = 'Button'; name = 'Export Report'; boundingBox = @{ x = 110; y = 30; width = 90; height = 28 } },
        @{ id = 'uia:rt:status'; controlType = 'StatusBar'; name = 'Status'; children = @(
            @{ id = 'uia:rt:clock'; controlType = 'Text'; name = $clockText }
          )
        }
      )
    }
    if ($state -and $state.treeClass) { $result.tree.className = $state.treeClass }
    $result.receivedArgs = $a
  }
  elseif ($action -eq 'element_info') {
    $eid = [string]$a.elementId
    $result.windowObservation = @{ hwnd = 101; processId = 7701; title = 'Ultra Editor' }
    if ($eid -eq 'uia:rt:pwd') {
      $result.element = @{ id = $eid; name = 'Password'; controlType = 'Edit'; isPassword = $true; value = 'SuperSecret123!'; isEnabled = $true; nativeWindowHandle = 101 }
    } elseif ($eid -eq 'uia:rt:long') {
      $result.element = @{ id = $eid; name = 'Notes'; controlType = 'Edit'; value = ('X' * 260); isEnabled = $true; nativeWindowHandle = 101 }
    } else {
      $result.element = @{ id = $eid; name = 'StatusField'; controlType = 'Edit'; value = 'Ready'; isEnabled = $true; hasKeyboardFocus = $true; nativeWindowHandle = 101 }
    }
  }
  elseif ($action -eq 'launch_app') {
    $result.launched = $true
    $result.observedNewWindows = @(@{ nativeWindowHandle = 101; processId = 7701; title = 'Ultra Editor'; processName = 'notepad.exe' })
  }
  elseif ($action -eq 'close_window') {
    if ($state -and $state.closeTriggersModal -eq $true) {
      $result.closed = $false
      $result.modalDialogDetected = $true
      $result.windowObservation = @{ hwnd = 101; processId = 7701; title = 'Ultra Editor' }
    } else {
      $result.closed = $true
    }
  }
  elseif ($action -eq 'set_value') {
    if ($state -and $state.needsInputOnQuiet -eq $true -and $a._wcuQuiet -eq $true) {
      $result.ok = $false
      $result.error = 'WCU_NEEDS_INPUT: foreground focus required'
    } elseif ($state -and $state.dispatchedErrorOnQuiet -eq $true -and $a._wcuQuiet -eq $true) {
      $result.ok = $false
      $result.dispatched = $true
      $result.error = 'WCU_NEEDS_INPUT: already sent partial write'
    } else {
      $result.verification = 'observed'
      $result.verified = $true
      $result.verifyValue = [string]$a.value
      $result.windowObservation = @{ hwnd = 101; processId = 7701; title = 'Ultra Editor' }
    }
  }
  else {
    $hwnd = if ($a.nativeWindowHandle) { [int]$a.nativeWindowHandle } else { 101 }
    $result.windowObservation = @{ hwnd = $hwnd; processId = 7701; title = 'Ultra Editor' }
    $result.deliveredTo = @{ hwnd = $hwnd; processId = 7701; windowTitle = 'Ultra Editor'; processName = 'notepad.exe' }
    if ($state -and $state.weakCaretOnly -eq $true) {
      $result.verification = 'sent'
      $result.noVisibleEffect = $true
      $result.textOrCaretChanged = $true
    } elseif ($state -and $state.plainSentOnly -eq $true) {
      $result.verification = 'sent'
      $result.noVisibleEffect = $true
    } elseif ($state -and $state.resetTreeCounter -eq $true) {
      $script:treeReadCount = 0
      $result.verification = 'sent'
    } else {
      $result.verification = 'observed'
      $result.verified = $true
      $result.changesSummary = 'valueChanged'
    }
  }

  [Console]::WriteLine(($result | ConvertTo-Json -Depth 20 -Compress))
}
`;

const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-w8-ultra-'));
const stateFile = path.join(tmpRoot, 'state.json');
const logFile = path.join(tmpRoot, 'log.jsonl');
const setState = async obj => writeFile(stateFile, JSON.stringify(obj ?? {}), 'utf8');
const clearLog = async () => writeFile(logFile, '', 'utf8');

try {
  await copyExtensionFixture(tmpRoot);
  await cp(new URL('../mcp', import.meta.url), path.join(tmpRoot, 'mcp'), {
    recursive: true,
    filter: source => !/^FILE_(LOG|INDEX|HISTORY)\./.test(path.basename(String(source))) && !String(source).endsWith('.file-log.lock'),
  });
  await mkdir(path.join(tmpRoot, 'scripts'), { recursive: true });
  await writeFile(path.join(tmpRoot, 'scripts/windows-uia.ps1'), ULTRA_MOCK_PS1, 'utf8');

  const withUltraServer = async (extraEnv, fn) => {
    const env = {
      ...process.env,
      NODE_ENV: 'test',
      WCU_TEST_NO_TAKEOVER: '1',
      WCU_MOCK_STATE_FILE: stateFile,
      WCU_MOCK_LOG_FILE: logFile,
      WCU_WORK_MODE: 'quiet',
      WCU_TOOL_MODE: 'full',
      ...extraEnv,
    };
    if (!Object.hasOwn(extraEnv ?? {}, 'WCU_ENABLED_TOOLS')) delete env.WCU_ENABLED_TOOLS;
    const client = new McpTestClient(process.execPath, [path.join(tmpRoot, 'mcp/server.mjs')], { env });
    try {
      await client.init();
      await fn(client);
    } finally {
      await stopClient(client);
    }
  };

  // 2A. Tool counts (26/12/1), D12 descriptions, step.expect hint, expectEffect.timeoutMs > 15000 hint
  await withUltraServer({}, async client => {
    const listed = (await client.request('tools/list')).tools;
    assert.equal(listed.length, TOOL_NAMES.length, 'must remain strictly 26 tools');
    assert.equal(TOOL_NAMES.length, 26);
    assert.equal(LITE_TOOL_NAMES.length, 12);

    const byName = new Map(listed.map(t => [t.name, t]));
    assert.match(byName.get(`${PFX}health`).description, /Skip on routine tasks/i);
    assert.match(byName.get(`${PFX}element_info`).description, /outline|find/i);
    assert.match(byName.get(`${PFX}keypress`).description, /Ctrl\+C\/V\/X/i);
    assert.match(byName.get(`${PFX}keypress`).description, /element_info\(detailLevel:"full"\)/i);
    assert.match(byName.get(`${PFX}batch`).description, /nativeWindowHandle/i);
    assert.match(byName.get(`${PFX}batch`).description, /step\.expectEffect/i);
    assert.ok(byName.get(`${PFX}accessibility_tree`).inputSchema.properties.includeBounds);
    assert.ok(byName.get(`${PFX}click`).inputSchema.properties.observeAfter);
    assert.ok(byName.get(`${PFX}click`).inputSchema.properties.focusQuery);
    assert.ok(byName.get(`${PFX}double_click`).inputSchema.properties.observeAfter);
    assert.ok(byName.get(`${PFX}double_click`).inputSchema.properties.focusQuery);
    assert.ok(byName.get(`${PFX}invoke`).inputSchema.properties.observeAfter);
    assert.ok(byName.get(`${PFX}invoke`).inputSchema.properties.focusQuery);
    assert.ok(byName.get(`${PFX}keypress`).inputSchema.properties.observeAfter);
    assert.ok(byName.get(`${PFX}keypress`).inputSchema.properties.focusQuery);
    assert.ok(byName.get(`${PFX}launch_app`).inputSchema.properties.observeAfter);
    assert.ok(byName.get(`${PFX}launch_app`).inputSchema.properties.focusQuery);
    assert.deepEqual(
      byName.get(`${PFX}batch`).inputSchema.properties.finalObservation.enum,
      ['auto', 'outline', 'tree', 'screenshot', 'ocr', 'delta', 'none'],
    );
    assert.ok(byName.get(`${PFX}batch`).inputSchema.properties.focusQuery);
    assert.ok(byName.get(`${PFX}batch`).inputSchema.properties.readBackIds);

    // step.expect exact correction hint
    const badStepExpect = await client.call(`${PFX}batch`, {
      nativeWindowHandle: 101,
      steps: [{ action: 'click', arguments: { elementId: 'uia:rt:btn-save' }, expect: { kind: 'same_page_update' } }],
    });
    assert.equal(badStepExpect.isError, true);
    assert.match(
      badStepExpect.content[0].text,
      /Use step\.expectEffect for post-action checks, or \{ action: "expect", arguments: \.\.\. \} as a standalone step\./,
    );

    // expectEffect.timeoutMs > 15000 hint (no silent truncation)
    const badTimeout = await client.call(`${PFX}click`, {
      nativeWindowHandle: 101,
      elementId: 'uia:rt:btn-save',
      expectEffect: { kind: 'download_start', timeoutMs: 25000 },
    });
    assert.equal(badTimeout.isError, true);
    assert.match(
      badTimeout.content[0].text,
      /expectEffect\.timeoutMs must be <= 15000 \(for slow downloads, use timeoutMs: 15000 or check downloads via read-only observation\)/,
    );

    // B6-P0: set_value with commit:'enter' must NOT quiet-probe + retry (strictly 1 dispatch with _wcuQuiet:false)
    await setState({ needsInputOnQuiet: true });
    await clearLog();
    const svCommit = await client.call(`${PFX}set_value`, {
      nativeWindowHandle: 101,
      elementId: 'uia:rt:edit-1',
      value: 'HelloCommit',
      commit: 'enter',
    });
    assert.notEqual(svCommit.isError, true, JSON.stringify(svCommit));
    const svCommitLog = (await readMockLog(logFile)).filter(e => e.action === 'set_value');
    assert.equal(svCommitLog.length, 1, 'set_value(commit:enter) must dispatch exactly once (no double-write)');
    assert.equal(svCommitLog[0].args._wcuQuiet, false);

    // B6-P0: quiet error marking dispatched=true must NOT replay
    await setState({ dispatchedErrorOnQuiet: true });
    await clearLog();
    const svDispatchedErr = await client.call(`${PFX}set_value`, {
      nativeWindowHandle: 101,
      elementId: 'uia:rt:edit-1',
      value: 'NoReplay',
      commit: 'none',
    });
    assert.equal(svDispatchedErr.isError, true);
    const svErrLog = (await readMockLog(logFile)).filter(e => e.action === 'set_value');
    assert.equal(svErrLog.length, 1, 'dispatched error must never replay a second write');

    // B6-P0: launchApp _safeMomentChecked dedup (1 input_state per launch_app, not 2; next launch still rechecks)
    await setState({});
    await clearLog();
    const launch1 = await client.call(`${PFX}launch_app`, { target: 'notepad.exe', desktop: 'current', arguments: 'a.txt' });
    // Note: without WCU_ALLOW_LAUNCH_ARGUMENTS this may require approval; test no-arg launch with activate:true (forces non-quiet in runBackendOnce)
    assert.equal(launch1.isError, true);
    await clearLog();
    const launchA = await client.call(`${PFX}launch_app`, { target: 'notepad.exe', desktop: 'current', activate: true });
    assert.notEqual(launchA.isError, true, JSON.stringify(launchA));
    const stateChecksA = (await readMockLog(logFile)).filter(e => e.action === 'input_state');
    assert.equal(stateChecksA.length, 1, 'single launch_app must call waitForSafeMoment exactly once');
    const launchB = await client.call(`${PFX}launch_app`, { target: 'notepad.exe', desktop: 'current', activate: true });
    assert.notEqual(launchB.isError, true);
    const stateChecksAB = (await readMockLog(logFile)).filter(e => e.action === 'input_state');
    assert.equal(stateChecksAB.length, 2, 'second launch_app must still check waitForSafeMoment');

    // A2: shortcuts session-level deduplication by (hwnd, pid, mode/titleVersion)
    await setState({ emitShortcuts: true, treeTitle: 'Ultra Editor' });
    const t1 = parsePrimary(await client.call(`${PFX}accessibility_tree`, { nativeWindowHandle: 101, detailLevel: 'outline', includeBounds: true }));
    assert.ok(Array.isArray(t1.shortcuts) && t1.shortcuts.length === 2, 'first read returns full shortcuts');
    assert.equal(t1.shortcutsUnchanged, undefined);
    const t2 = parsePrimary(await client.call(`${PFX}accessibility_tree`, { nativeWindowHandle: 101, detailLevel: 'outline' }));
    assert.equal(t2.shortcuts, undefined, 'second unchanged read omits duplicate shortcuts');
    assert.equal(t2.shortcutsUnchanged, true, 'second unchanged read sets shortcutsUnchanged:true');
    // Switch to another window (202), then switch back to 101 -> must resend full shortcuts
    await client.call(`${PFX}accessibility_tree`, { nativeWindowHandle: 202, detailLevel: 'outline' });
    const t3 = parsePrimary(await client.call(`${PFX}accessibility_tree`, { nativeWindowHandle: 101, detailLevel: 'outline' }));
    assert.ok(Array.isArray(t3.shortcuts) && t3.shortcuts.length === 2, 'window switch must resend full shortcuts');
    // Recreated window (new PID) -> must resend full shortcuts
    await setState({ emitShortcuts: true, treeTitle: 'Ultra Editor', treePid: 9999 });
    const t4 = parsePrimary(await client.call(`${PFX}accessibility_tree`, { nativeWindowHandle: 101, detailLevel: 'outline' }));
    assert.ok(Array.isArray(t4.shortcuts) && t4.shortcuts.length === 2, 'window recreation (new PID) must resend full shortcuts');

    // A2: batch finalObservation:'none' & readBackIds (with password redaction & >200-char truncation)
    await setState({});
    await clearLog();
    // The probe goes back to PID 7701 after the synthetic recreation above.
    // Neither the requested write nor a trailing read may follow a recycled HWND.
    const stale = await client.call(`${PFX}batch`, {
      nativeWindowHandle: 101, readBackIds: ['uia:rt:status'],
      steps: [{ action: 'click', arguments: { elementId: 'uia:rt:btn-save' } }],
    });
    assert.equal(stale.isError, true);
    assert.match(parsePrimary(stale).message, /BATCH_TARGET_CHANGED/);
    assert.equal(parsePrimary(stale).readBack, undefined);
    assert.equal((await readMockLog(logFile)).some(e => ['click', 'element_info', 'tree'].includes(e.action)), false);
    await client.call(`${PFX}list_windows`, {});
    // A UIA root can be a different class from its Win32 host.
    await setState({treeClass: 'TextEditorRoot'});
    const fresh = await client.call(`${PFX}accessibility_tree`, {nativeWindowHandle: 101});
    assert.notEqual(fresh.isError, true);
    await setState({});
    await clearLog();
    const bNone = await client.call(`${PFX}batch`, {
      nativeWindowHandle: 101,
      finalObservation: 'none',
      readBackIds: ['uia:rt:status', 'uia:rt:pwd', 'uia:rt:long'],
      steps: [{ action: 'click', arguments: { elementId: 'uia:rt:btn-save' } }],
    });
    assert.notEqual(bNone.isError, true, JSON.stringify(bNone));
    const bNoneData = parsePrimary(bNone);
    assert.equal(bNoneData.finalObservation, 'none');
    assert.equal(bNone.content.some(b => b.text === 'Final observation:'), false, 'finalObservation:none skips full tree block');
    assert.equal(bNoneData.steps.length, 1);
    assert.equal(bNoneData.steps[0].ok, true);
    assert.equal(bNoneData.readBack.length, 3);
    assert.equal(bNoneData.readBack[0].value, 'Ready');
    assert.equal(bNoneData.readBack[0].truncated, false);
    assert.equal(bNoneData.readBack[1].value, '[redacted]', 'password readBack MUST be redacted');
    assert.equal(bNoneData.readBack[1].sensitive, true);
    assert.equal(bNoneData.readBack[2].value.length, 200);
    assert.equal(bNoneData.readBack[2].truncated, true);
    const bNoneLog = await readMockLog(logFile);
    assert.equal(bNoneLog.filter(e => e.action === 'tree').length, 0, 'finalObservation:none must not call tree');
    assert.ok(bNoneLog.some(e => e.action === 'batch_window_probe'), 'desktop batch prefers lightweight batch_window_probe');

    // A2: batch finalObservation:'delta' with baseline -> returns true delta; with focusQuery -> pre-render passthrough
    await setState({ treeTitle: 'Ultra Editor', treeButtonName: 'Save' });
    await client.call(`${PFX}accessibility_tree`, { nativeWindowHandle: 101, detailLevel: 'outline' });
    await setState({ treeTitle: 'Ultra Editor', treeButtonName: 'Save Now' });
    const bDelta = await client.call(`${PFX}batch`, {
      nativeWindowHandle: 101,
      finalObservation: 'delta',
      steps: [{ action: 'click', arguments: { elementId: 'uia:rt:btn-save' } }],
    });
    assert.notEqual(bDelta.isError, true, JSON.stringify(bDelta));
    const obsBlockIdx = bDelta.content.findIndex(b => b.text === 'Final observation:');
    assert.ok(obsBlockIdx >= 0);
    const finalObsJson = JSON.parse(bDelta.content[obsBlockIdx + 1].text);
    assert.equal(finalObsJson.outlineStats?.isDelta, true, 'finalObservation:delta with valid baseline must emit delta');

    // A2: batch focusQuery passed before rendering; fallback when batch_window_probe fails
    await setState({ failBatchProbe: true });
    await clearLog();
    const bFocus = await client.call(`${PFX}batch`, {
      nativeWindowHandle: 101,
      finalObservation: 'auto',
      focusQuery: 'Export',
      steps: [{ action: 'click', arguments: { elementId: 'uia:rt:btn-save' } }],
    });
    assert.notEqual(bFocus.isError, true, JSON.stringify(bFocus));
    const bFocusLog = await readMockLog(logFile);
    assert.ok(bFocusLog.some(e => e.action === 'list_windows'), 'failed batch_window_probe must seamlessly fall back to list_windows');
    const bFocusObsIdx = bFocus.content.findIndex(b => b.text === 'Final observation:');
    const bFocusObsJson = JSON.parse(bFocus.content[bFocusObsIdx + 1].text);
    assert.equal(bFocusObsJson.outlineStats?.focus?.focusQuery, 'Export', 'focusQuery must apply before rendering outline');

    // C7 + Codex C-06: weak caret evidence suppresses noVisibleEffect, writes v7.evidence,
    //                  but MUST NOT release requiresTerminal:true write barrier!
    await setState({ weakCaretOnly: true });
    const weakBatch = await client.call(`${PFX}batch`, {
      nativeWindowHandle: 101,
      finalObservation: 'none',
      steps: [
        { action: 'click', arguments: { elementId: 'uia:rt:btn-save' }, requiresTerminal: true },
        { action: 'click', arguments: { elementId: 'uia:rt:btn-extra' } },
      ],
    });
    assert.equal(weakBatch.isError, true, 'Codex C-06: weak caret evidence must NOT release requiresTerminal barrier');
    const weakData = parsePrimary(weakBatch);
    assert.equal(weakData.stopReason, 'unconfirmed');
    assert.equal(weakData.steps.length, 1);
    assert.equal(weakData.steps[0].blockedNextWrite, true);
    assert.equal(weakData.steps[0].v7?.noVisibleEffect, undefined, 'weak evidence suppresses noVisibleEffect false positive');
    assert.deepEqual(weakData.steps[0].v7?.evidence, ['text_or_caret_changed']);
    assert.equal(shouldBlockBatchNextWrite(weakData.steps[0].v7, true), true);

    // C7: close_window with modalDialogDetected -> confirmed change + save-prompt verificationNote (not closed!)
    await setState({ closeTriggersModal: true });
    const closeModalRes = parsePrimary(await client.call(`${PFX}close_window`, { nativeWindowHandle: 101 }));
    assert.equal(closeModalRes.closed, false);
    assert.equal(closeModalRes.modalDialogDetected, true);
    assert.equal(closeModalRes.v7?.outcome, 'confirmed');
    assert.ok(closeModalRes.v7?.evidence?.includes('modal_dialog_detected'));
    assert.match(closeModalRes.verificationNote, /modal dialog|save confirmation/i);

    // C7: desktop expectEffect dialog_open uses probe_inprocess_dialog for inProcessOverlayOpened + _wcuHasExpectEffect:true
    await setState({
      plainSentOnly: true,
      inProcessOverlay: { title: 'Replace', kind: 'find_replace_bar', isModal: false },
    });
    await clearLog();
    const inProcRes = parsePrimary(await client.call(`${PFX}keypress`, {
      nativeWindowHandle: 101,
      keys: ['ctrl', 'h'],
      expectEffect: { kind: 'dialog_open', match: 'Replace', timeoutMs: 800 },
    }));
    assert.equal(inProcRes.v7?.outcome, 'confirmed');
    assert.equal(inProcRes.v7?.transitionVerified, true);
    assert.equal(inProcRes.v7?.recovery, undefined, 'confirmed expectEffect must clear resolved recovery');
    assert.equal(inProcRes.inProcessOverlayOpened?.title, 'Replace');
    assert.equal(inProcRes.blockedByModalDialog, undefined, 'non-modal in-process bar must not set blockedByModalDialog');
    const inProcLog = await readMockLog(logFile);
    assert.equal(inProcLog.find(e => e.action === 'keypress')?.args?._wcuHasExpectEffect, true);
    assert.ok(inProcLog.some(e => e.action === 'probe_inprocess_dialog'));

    // C7: desktop expectEffect dialog_close prefers fast check_hwnds when preModalHwndKeys known
    await setState({
      windows: [
        { nativeWindowHandle: 101, processId: 7701, processName: 'notepad.exe', name: 'Ultra Editor', className: 'Notepad' },
        { nativeWindowHandle: 509, processId: 7701, processName: 'notepad.exe', name: 'Save As', className: '#32770' },
      ],
    });
    await client.call(`${PFX}list_windows`, {});
    await setState({ plainSentOnly: true, dialogAlivePolls: 1 });
    await clearLog();
    const closeDlgRes = parsePrimary(await client.call(`${PFX}keypress`, {
      nativeWindowHandle: 101,
      keys: ['Escape'],
      expectEffect: { kind: 'dialog_close', timeoutMs: 800 },
    }));
    assert.equal(closeDlgRes.v7?.outcome, 'confirmed');
    assert.equal(closeDlgRes.v7?.transitionVerified, true);
    const closeDlgLog = await readMockLog(logFile);
    assert.ok(closeDlgLog.some(e => e.action === 'check_hwnds'), 'dialog_close must prefer fast check_hwnds');
    assert.equal(closeDlgLog.filter(e => e.action === 'list_windows').length, 0, 'check_hwnds avoids full list_windows');

    // C7: desktop expectEffect same_page_update polling detects real subtree update & ignores clock ticks
    await setState({ tickClock: true, treeButtonName: 'Save' });
    await client.call(`${PFX}accessibility_tree`, { nativeWindowHandle: 101, detailLevel: 'outline' });
    await setState({ plainSentOnly: true, tickClock: true, treeButtonName: 'Save' });
    const samePageClockOnly = parsePrimary(await client.call(`${PFX}click`, {
      nativeWindowHandle: 101,
      elementId: 'uia:rt:btn-save',
      expectEffect: { kind: 'same_page_update', timeoutMs: 350 },
    }));
    assert.equal(samePageClockOnly.v7?.transitionVerified, false, 'clock tick alone must NOT verify same_page_update');

    await setState({ resetTreeCounter: true, samePageUpdateOnPoll: 1, treeButtonName: 'Save' });
    const samePageReal = parsePrimary(await client.call(`${PFX}click`, {
      nativeWindowHandle: 101,
      elementId: 'uia:rt:btn-save',
      expectEffect: { kind: 'same_page_update', timeoutMs: 800 },
    }));
    assert.equal(samePageReal.v7?.transitionVerified, true, 'real subtree change must verify desktop same_page_update');
    assert.equal(samePageReal.v7?.outcome, 'confirmed');

    // A4: observeAfter:'outline' attaches bounded outline; timeout reports separately without replaying click!
    await setState({ treeButtonName: 'AfterClick' });
    const clickObs = parsePrimary(await client.call(`${PFX}click`, {
      nativeWindowHandle: 101,
      elementId: 'uia:rt:btn-save',
      observeAfter: 'outline',
    }));
    assert.equal(clickObs.observationAfter?.ok, true);
    assert.equal(clickObs.observationAfter?.mode, 'outline');
    assert.match(clickObs.observationAfter?.outline ?? '', /AfterClick/);

    results.e2eCore = 'passed';
  });

  // 2B. A4 observeAfter timeout: MUST report timeout separately and NEVER replay action!
  await withUltraServer({ WCU_TEST_OBSERVE_AFTER_TIMEOUT_MS: '250' }, async client => {
    await setState({ hangTreeMs: 2000 });
    await clearLog();
    const clickTimedOut = parsePrimary(await client.call(`${PFX}click`, {
      nativeWindowHandle: 101,
      elementId: 'uia:rt:btn-save',
      observeAfter: 'outline',
    }));
    assert.equal(clickTimedOut.ok, true, 'completed action must remain ok even if observeAfter times out');
    assert.equal(clickTimedOut.observationAfter?.ok, false);
    assert.equal(clickTimedOut.observationAfter?.timedOut, true);
    const logAfterTimeout = await readMockLog(logFile);
    assert.equal(logAfterTimeout.filter(e => e.action === 'click').length, 1, 'observeAfter timeout must NEVER replay click');
    results.observeAfterTimeoutNoReplay = 'passed';
  });

  // 2C. Policy enforcement: disabled accessibility_tree refuses observeAfter; disabled element_info refuses readBackIds
  await withUltraServer({ WCU_ENABLED_TOOLS: JSON.stringify(['click', 'invoke', 'batch', 'list_windows']) }, async client => {
    await setState({});
    await clearLog();
    const deniedObs = await client.call(`${PFX}click`, {
      nativeWindowHandle: 101,
      elementId: 'uia:rt:btn-save',
      observeAfter: 'outline',
    });
    assert.equal(deniedObs.isError, true);
    assert.match(deniedObs.content[0].text, /TOOL_DISABLED_IN_SETTINGS:.*accessibility_tree/);

    const deniedRb = await client.call(`${PFX}batch`, {
      nativeWindowHandle: 101,
      finalObservation: 'none',
      readBackIds: ['uia:rt:status'],
      steps: [{ action: 'click', arguments: { elementId: 'uia:rt:btn-save' } }],
    });
    assert.equal(deniedRb.isError, true);
    assert.match(deniedRb.content[0].text, /TOOL_DISABLED_IN_SETTINGS:.*element_info/);

    const deniedLog = await readMockLog(logFile);
    assert.equal(deniedLog.filter(e => e.action === 'click').length, 0, 'policy refusal must happen before any action dispatch');
    results.policyRefusals = 'passed';
  });

  // 2D. A2 batch finalObservation:'delta' without prior baseline -> safe fallback with no_baseline reason
  await withUltraServer({}, async client => {
    await setState({});
    const freshDelta = await client.call(`${PFX}batch`, {
      nativeWindowHandle: 101,
      finalObservation: 'delta',
      steps: [{ action: 'click', arguments: { elementId: 'uia:rt:btn-save' } }],
    });
    assert.notEqual(freshDelta.isError, true, JSON.stringify(freshDelta));
    const freshData = parsePrimary(freshDelta);
    assert.equal(freshData.finalObservationFallback, 'no_baseline');
    const obsIdx = freshDelta.content.findIndex(b => b.text === 'Final observation:');
    const obsObj = JSON.parse(freshDelta.content[obsIdx + 1].text);
    assert.equal(obsObj.delta?.fallback, 'no_baseline');
    assert.ok(typeof obsObj.outline === 'string' && obsObj.outline.length > 0);
    results.deltaNoBaselineFallback = 'passed';
  });

  // 2E. Round-7 micro-fixes regression suite:
  // (1) Non-blocking WinUI3 PopupWindowSiteBridge modalDialog must NOT abort desktop batch
  // (2) double_click supports observeAfter:'outline'
  // (3) empty browserTab:"" + nativeWindowHandle cleanly routes to desktop (while browserTab:"" alone still rejects)
  // (4) launch_app explorer.exe target never leaks into timeline elementName to falsely fire explorer_executable_launch
  await withUltraServer({}, async client => {
    await setState({
      probeModalDialog: {
        hwnd: 909,
        className: 'Microsoft.UI.Content.PopupWindowSiteBridge',
        title: '主机弹出窗口',
        blocksOwner: false,
      },
      treeButtonName: 'AfterDoubleClick',
    });
    const batchNonBlockingPopup = await client.call(`${PFX}batch`, {
      nativeWindowHandle: 101,
      finalObservation: 'none',
      steps: [{ action: 'click', arguments: { elementId: 'uia:rt:btn-save' } }],
    });
    assert.notEqual(batchNonBlockingPopup.isError, true, JSON.stringify(batchNonBlockingPopup));
    const batchNbData = parsePrimary(batchNonBlockingPopup);
    assert.equal(batchNbData.stopReason, 'completed', 'non-blocking WinUI3 popup must not abort batch with stopReason:dialog');

    const dblObs = parsePrimary(await client.call(`${PFX}double_click`, {
      nativeWindowHandle: 101,
      elementId: 'uia:rt:btn-save',
      observeAfter: 'outline',
    }));
    assert.equal(dblObs.observationAfter?.ok, true, 'double_click must support observeAfter');
    assert.match(dblObs.observationAfter?.outline ?? '', /AfterDoubleClick/);

    assert.equal(isBrowserCall({ browserTab: '', nativeWindowHandle: 101 }), false, 'empty browserTab is not a browser call');
    const emptyTabWithHwnd = await client.call(`${PFX}accessibility_tree`, {
      browserTab: '',
      nativeWindowHandle: 101,
      detailLevel: 'outline',
    });
    assert.notEqual(emptyTabWithHwnd.isError, true, 'empty browserTab with nativeWindowHandle should cleanly route to desktop');

    const emptyTabAlone = await client.call(`${PFX}accessibility_tree`, {
      browserTab: '',
    });
    assert.equal(emptyTabAlone.isError, true, 'empty browserTab without Windows target must still fail');
    assert.match(emptyTabAlone.content[0].text, /browserTab is empty/i);

    // Explorer launch_app elementName leak guard vs real payload.bat guard
    const tlAfterLaunch = {
      steps: [
        {
          tool: 'launch_app',
          lane: 'desktop',
          processName: 'explorer.exe',
          windowTitle: 'T12 - 文件资源管理器',
          nativeWindowHandle: '3409690',
          windowClass: 'CabinetWClass',
          elementName: 'C:\\WINDOWS\\explorer.exe',
        },
      ],
    };
    const twLaunch = extractTargetWindowFromTimeline(tlAfterLaunch, { nativeWindowHandle: 3409690 });
    assert.equal(twLaunch?.elementName, undefined, 'launch_app executable target must NOT leak as elementName');
    const batchAfterExplorerLaunch = prepareApprovalCheck(
      'windows_computer_use_batch',
      {
        nativeWindowHandle: 3409690,
        steps: [
          { action: 'keypress', arguments: { keys: ['ctrl', 'shift', 'n'] } },
          { action: 'type_text', arguments: { text: 'Docs' } },
          { action: 'keypress', arguments: { keys: ['Return'] } },
        ],
      },
      { env: process.env, targetWindow: twLaunch },
    );
    assert.equal(batchAfterExplorerLaunch.decision.kind, 'allow', 'creating folders in freshly launched Explorer must not trigger explorer_executable_launch');

    const tlSelectedBat = {
      steps: [
        {
          tool: 'click',
          lane: 'desktop',
          processName: 'explorer.exe',
          windowTitle: 'T12 - 文件资源管理器',
          nativeWindowHandle: '3409690',
          windowClass: 'CabinetWClass',
          elementName: 'payload.bat',
        },
      ],
    };
    const twSelectedBat = extractTargetWindowFromTimeline(tlSelectedBat, { nativeWindowHandle: 3409690 });
    assert.equal(twSelectedBat?.elementName, 'payload.bat');
    const enterOnBat = prepareApprovalCheck(
      'windows_computer_use_batch',
      {
        nativeWindowHandle: 3409690,
        steps: [{ action: 'keypress', arguments: { keys: ['Return'] } }],
      },
      { env: process.env, targetWindow: twSelectedBat },
    );
    assert.equal(enterOnBat.decision.kind, 'ask', 'pressing Enter on selected payload.bat in Explorer must STILL require approval');
    assert.equal(enterOnBat.hardGate, true);
    results.round7MicroFixes = 'passed';
  });

  // 2F. Round-9 E2E log-driven fixes regression suite:
  // (1) Desktop batch ignores Sogou IME / Listary / unfocused empty-title background windows (even when hasKeyboardFocus is omitted),
  //     while still aborting on genuine new titled windows
  // (2) batch accepts finalObservation:'outline' as lossless alias
  // (3) keypress supports observeAfter:'outline' + focusQuery without leaking them to desktop PS backend;
  //     browser-only schema strips observeAfter & focusQuery from click/double_click/invoke/keypress
  await withUltraServer({}, async client => {
    await setState({
      probeNewWindows: [
        { nativeWindowHandle: 9101, processId: 9910, className: 'SoPY_Status', title: '', isForeground: false },
        { nativeWindowHandle: 9102, processId: 9911, className: 'HwndWrapper[Listary.exe;;8c12]', title: 'Listary', isForeground: false },
        { nativeWindowHandle: 9103, processId: 9912, className: 'Chrome_WidgetWin_1', title: '', isForeground: false },
      ],
      treeButtonName: 'Export Report',
    });
    const batchNoiseRes = await client.call(`${PFX}batch`, {
      nativeWindowHandle: 101,
      finalObservation: 'outline',
      focusQuery: 'Export',
      steps: [
        { action: 'click', arguments: { elementId: 'uia:rt:btn-save' } },
        { action: 'keypress', arguments: { keys: ['Enter'] } },
      ],
    });
    assert.notEqual(batchNoiseRes.isError, true, `IME/Listary/empty-title noise must not abort batch: ${JSON.stringify(batchNoiseRes)}`);
    const batchNoiseData = parsePrimary(batchNoiseRes);
    assert.equal(batchNoiseData.stopReason, 'completed', 'batch must complete despite Sogou IME / Listary / empty-title background windows');
    const obsLabelIdx = batchNoiseRes.content.findIndex(b => b.text === 'Final observation:');
    assert.ok(obsLabelIdx >= 0, 'finalObservation:"outline" must produce Final observation');
    const outlineObs = JSON.parse(batchNoiseRes.content[obsLabelIdx + 1].text);
    assert.match(outlineObs.outline ?? '', /Export Report/, 'finalObservation:"outline" must preserve matching control');

    // Genuine titled new window must STILL trigger stopReason:'newWindow'
    await setState({
      probeNewWindows: [
        { nativeWindowHandle: 9201, processId: 7701, className: 'Notepad', title: 'Untitled - Notepad', isForeground: true },
      ],
    });
    const batchRealNewWin = await client.call(`${PFX}batch`, {
      nativeWindowHandle: 101,
      finalObservation: 'none',
      steps: [
        { action: 'click', arguments: { elementId: 'uia:rt:btn-save' } },
        { action: 'keypress', arguments: { keys: ['Enter'] } },
      ],
    });
    assert.equal(batchRealNewWin.isError, true);
    const batchRealData = parsePrimary(batchRealNewWin);
    assert.equal(batchRealData.stopReason, 'newWindow', 'genuine new titled window must still stop batch');

    // keypress supports observeAfter:'outline' + focusQuery without forwarding them to PS backend
    await setState({ treeButtonName: 'Save Target' });
    const kpRes = await client.call(`${PFX}keypress`, {
      nativeWindowHandle: 101,
      keys: ['Enter'],
      observeAfter: 'outline',
      focusQuery: 'Save',
    });
    assert.notEqual(kpRes.isError, true, JSON.stringify(kpRes));
    const kpData = parsePrimary(kpRes);
    assert.equal(kpData.observationAfter?.ok, true, 'keypress must support observeAfter:"outline"');
    assert.match(kpData.observationAfter?.outline ?? '', /Save Target/);
    const mockLog = await readMockLog(logFile);
    const lastKpLog = [...mockLog].reverse().find(e => e.action === 'keypress');
    assert.ok(lastKpLog, 'keypress must reach desktop backend');
    assert.equal(lastKpLog.args?.observeAfter, undefined, 'observeAfter must be stripped before PS dispatch');
    assert.equal(lastKpLog.args?.focusQuery, undefined, 'focusQuery must be stripped before PS dispatch');

    results.round9Fixes = 'passed';
  });

  // Browser-only mode strips desktop-only observeAfter & focusQuery from click/double_click/invoke/keypress
  await withUltraServer({ WCU_COMPUTER_USE_ENABLED: '0', WCU_BROWSER_ENABLED: '1' }, async client => {
    const listed = await client.request('tools/list', {});
    for (const short of ['click', 'double_click', 'invoke', 'keypress']) {
      const def = listed.tools.find(t => t.name === `${PFX}${short}`);
      assert.ok(def, `browser-only mode must expose ${short}`);
      assert.equal(Object.hasOwn(def.inputSchema.properties, 'observeAfter'), false, `${short} must strip observeAfter in browser-only mode`);
      assert.equal(Object.hasOwn(def.inputSchema.properties, 'focusQuery'), false, `${short} must strip focusQuery in browser-only mode`);
    }
    results.browserOnlyObserveAfterPruned = 'passed';
  });

  console.log(JSON.stringify({ passed: true, results }));
} finally {
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}
