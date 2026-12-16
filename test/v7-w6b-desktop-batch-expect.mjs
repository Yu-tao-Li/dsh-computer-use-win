// Wave 6B W6B-02 Verification Suite:
// Verifies 26/12/1 tool invariants, Wave 6B schema props & origin doc fixes,
// verifyExpectEffect (positive + mismatch/redirect/error modal), desktop declarative
// batch (live target, scroll_until + modal/window hard-stop, onMismatch:'skip'
// read-only allow vs write-step fail-closed rejection, bridge_wait_dialog with
// validateNativeDialogPath, backtrack + BACKTRACK_IRREVERSIBLE_BARRIER),
// RegionFocus history ring + SoM/grid passthrough, clipboardVerified (G2-3),
// recentArtifacts ref (G1-6), error-triggered v7.recovery.learnedHint (0-overhead
// on success), and host-side rolling observation compaction (compactHistoricalObservations).
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McpTestClient } from './mcp-test-client.mjs';
import {
  TOOL_NAMES,
  LITE_TOOL_NAMES,
  BATCH_ACTIONS,
  EXPECT_EFFECT_KINDS,
  ANNOTATE_MODES,
  GRID_MODES,
  WAVE6B_TOOL_SCHEMA_PROPS,
  applyWave6BToolSchema,
  isBrowserCall,
} from '../mcp/catalog.mjs';
import { compactHistoricalObservations } from '../mcp/dsh-plugin.mjs';
import * as learning from '../mcp/experience.mjs';

process.env.NODE_ENV = 'test';
process.env.WCU_TEST_NO_TAKEOVER = '1';

const {
  verifyExpectEffect,
  applyExpectEffectToV7,
  isStepSafeForOnMismatchSkip,
  buildDesktopAfterState,
  recordFailedClickPoint,
  getFailedClickHistory,
  clearFailedClickHistory,
  extractSomBoxesFromTree,
  maybeAttachLearnedHint,
  createFallbackStateGraph,
  getServerStateGraph,
  BACKTRACK_IRREVERSIBLE_BARRIER_CODE,
  LEARNED_HINT_MAX_CHARS,
  MAX_HISTORY_HWNDS,
  MAX_HISTORY_POINTS_PER_HWND,
  MAX_SOM_BOXES,
} = await import('../mcp/server.mjs');

const PFX = 'windows_computer_use_';
const PNG_1X1_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';

function parsePrimary(res) {
  return JSON.parse(res.content[0].text);
}

function parseErrorV7(res) {
  assert.equal(res.isError, true, `expected isError=true, got: ${JSON.stringify(res)}`);
  assert.ok(Array.isArray(res.content) && res.content.length >= 2, `expected v7 error payload in content[1]`);
  return JSON.parse(res.content[1].text);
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

const MOCK_PS1 = `param([switch]$Persistent)
Import-Module "$PSHOME/Modules/Microsoft.PowerShell.Utility/Microsoft.PowerShell.Utility.psd1" -ErrorAction Stop
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
$pngBase64 = '${PNG_1X1_BASE64}'
$script:scrollCount = 0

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

[Console]::WriteLine((@{ type = 'ready'; protocol = 1; pid = $PID } | ConvertTo-Json -Compress))

while ($null -ne ($line = [Console]::In.ReadLine())) {
  if (-not $line.Trim()) { continue }
  $req = $line | ConvertFrom-Json
  $action = [string]$req.action
  $a = $req.args
  Append-MockLog $action $a
  $state = Read-MockState
  $result = @{ id = $req.id; ok = $true; action = $action }

  if ($action -eq 'health') {
    $result.inputDesktopAvailable = $true
    $result.pid = $PID
  }
  elseif ($action -eq 'disarm_input_hold' -or $action -eq 'release_input') {
    $result.disarmed = $true
  }
  elseif ($action -eq 'input_state') {
    $result.held = $false; $result.fullscreen = $false; $result.foreground = 101
  }
  elseif ($action -eq 'list_windows') {
    if ($state -and $state.modalAfterScrolls -and $script:scrollCount -ge [int]$state.modalAfterScrolls) {
      $result.windows = @(
        @{ nativeWindowHandle = 101; processId = 7701; processName = 'notepad.exe'; name = 'Mock Editor'; className = 'Notepad' },
        @{ nativeWindowHandle = 509; processId = 7701; processName = 'notepad.exe'; name = 'Confirm'; className = '#32770' }
      )
    } elseif ($state -and $state.titleChangeAfterScrolls -and $script:scrollCount -ge [int]$state.titleChangeAfterScrolls) {
      $result.windows = @(
        @{ nativeWindowHandle = 101; processId = 7701; processName = 'notepad.exe'; name = 'Jumped Window'; className = 'Notepad' }
      )
    } elseif ($state -and $state.windows) {
      $result.windows = @($state.windows)
    } else {
      $result.windows = @(
        @{ nativeWindowHandle = 101; processId = 7701; processName = 'notepad.exe'; name = 'Mock Editor'; className = 'Notepad' }
      )
    }
  }
  elseif ($action -eq 'find') {
    $q = [string]$a.query
    $limit = if ($null -ne $a.maxResults -and [int]$a.maxResults -gt 0) { [int]$a.maxResults } else { 25 }
    if ($state -and $state.findCapMax -and [int]$state.findCapMax -gt 0 -and $limit -gt [int]$state.findCapMax) {
      $limit = [int]$state.findCapMax
    }
    if ($state -and $state.resetScrolls -eq $true) { $script:scrollCount = 0 }
    if ($state -and $state.findMatchAfterScrolls) {
      if ($script:scrollCount -ge [int]$state.findMatchAfterScrolls) {
        $result.results = @(@{ id = 'uia:rt:item-42'; name = 'Row 42 Target'; controlType = 'ListItem'; automationId = 'row_42' })
      } else {
        $result.results = @()
      }
      $result.nodeCount = 40
    } elseif ($state -and $state.findResults) {
      $allHits = @($state.findResults)
      $sliced = @($allHits | Select-Object -First $limit)
      $result.results = $sliced
      $result.nodeCount = if ($state.findNodeCount) { [int]$state.findNodeCount } else { 30 }
      if ($state.emitTruncationFlags -eq $true) {
        $truncByMax = ($allHits.Count -gt $limit)
        $truncByDepth = ($state.findTruncatedByDepth -eq $true)
        $truncByBudget = ($state.findTruncatedByBudget -eq $true) -or $truncByDepth
        $isTrunc = $truncByMax -or $truncByBudget
        $result.truncatedByMaxResults = $truncByMax
        if ($null -ne $state.findTruncatedByDepth) { $result.truncatedByDepth = $truncByDepth }
        if ($state.emitExtendedTruncationFlags -eq $true) {
          $result.truncatedByDepth = ($truncByDepth -or ($truncByBudget -and $state.findTruncationReason -eq 'maxDepth'))
          $result.truncatedByBudget = $truncByBudget
          $result.prefixComplete = (-not $isTrunc) -or ($truncByMax -and -not $truncByBudget -and -not $truncByDepth)
        }
        $result.truncated = $isTrunc
        $result.exhausted = (-not $isTrunc)
        if ($isTrunc) {
          $result.truncationReason = if ($truncByBudget -and $state.findTruncationReason) { [string]$state.findTruncationReason } elseif ($truncByDepth) { 'maxDepth' } elseif ($truncByBudget) { 'maxNodes' } else { 'maxResults' }
        }
      }
    } elseif ($q -match 'Save') {
      $result.results = @(@{ id = 'uia:rt:btn-save'; name = 'Save'; controlType = 'Button'; automationId = 'btn_save' })
      $result.nodeCount = 30
    } else {
      $result.results = @()
      $result.nodeCount = 30
    }
  }
  elseif ($action -eq 'scroll') {
    $script:scrollCount++
    $result.scrollPercentBefore = ($script:scrollCount - 1) * 20
    $result.scrollPercentAfter = $script:scrollCount * 20
    $result.verification = 'observed'
    $result.verified = $true
  }
  elseif ($action -eq 'screenshot') {
    $result.screenshot = @{ mimeType = 'image/png'; base64 = $pngBase64; width = 800; height = 600 }
    $result.receivedArgs = $a
  }
  elseif ($action -eq 'tree' -or $action -eq 'snapshot') {
    $result.nodeCount = 25
    $result.windowObservation = @{ hwnd = 101; processId = 7701; processName = 'notepad.exe'; title = 'Mock Editor' }
    $result.tree = @{
      id = 'w101'; controlType = 'Window'; name = 'Mock Editor'; nativeWindowHandle = 101;
      children = @(
        @{ id = 'uia:rt:btn-save'; controlType = 'Button'; name = 'Save'; boundingBox = @{ x = 20; y = 30; width = 80; height = 28 } },
        @{ id = 'uia:rt:pwd'; controlType = 'Edit'; name = 'Password'; isPassword = $true; boundingBox = @{ x = 20; y = 70; width = 120; height = 24 } }
      )
    }
    if ($action -eq 'snapshot' -and $a.includeScreenshot -ne $false) {
      $result.screenshot = @{ mimeType = 'image/png'; base64 = $pngBase64; width = 800; height = 600 }
    }
    $result.receivedArgs = $a
  }
  elseif ($action -eq 'type_text') {
    $result.deliveredTo = @{ hwnd = 101; windowTitle = 'Mock Editor'; processName = 'notepad.exe' }
    $result.clipboardPasteCompleted = $true
    $result.verification = 'observed'
    $result.verified = $true
    $result.verifyValue = [string]$a.text
  }
  else {
    $hwnd = if ($a.nativeWindowHandle) { [int]$a.nativeWindowHandle } else { 101 }
    if ($state -and $state.forceError) {
      $result.ok = $false
      $result.error = [string]$state.forceError
    } else {
      $result.deliveredTo = @{ hwnd = $hwnd; windowTitle = 'Mock Editor'; processName = 'notepad.exe' }
      $result.windowObservation = @{ hwnd = $hwnd; title = 'Mock Editor' }
      $result.traceMeta = @{
        processName = 'notepad.exe'
        windowTitle = 'Mock Editor'
        controlType = 'Button'
        controlName = if ($state -and $state.traceControlName) { [string]$state.traceControlName } else { 'Action Button' }
      }
      if ($state -and $state.forceNoEffect -eq $true) {
        $result.verification = 'sent'
        $result.noVisibleEffect = $true
        if ($a.x -ne $null -and $a.y -ne $null) { $result.at = @{ x = [int]$a.x; y = [int]$a.y } }
        else { $result.at = @{ x = 144; y = 266 } }
      } else {
        $result.verification = 'observed'
        $result.verified = $true
        $result.changesSummary = 'valueChanged'
        if ($action -eq 'set_value') {
          $result.verifyValue = if ($state -and $state.overrideVerifyValue) { [string]$state.overrideVerifyValue } else { [string]$a.value }
        }
      }
      if (($action -eq 'click' -or $action -eq 'keypress') -and $state -and $state.writeSaveTarget) {
        $saveTarget = [string]$state.writeSaveTarget
        $saveDir = [System.IO.Path]::GetDirectoryName($saveTarget)
        if ($saveDir -and -not [System.IO.Directory]::Exists($saveDir)) { [System.IO.Directory]::CreateDirectory($saveDir) | Out-Null }
        [System.IO.File]::WriteAllText($saveTarget, 'saved-from-bridge-wait-dialog', $utf8NoBom)
      }
    }
  }

  [Console]::WriteLine(($result | ConvertTo-Json -Depth 20 -Compress))
}
`;

const results = {};

// ============================================================================
// 1. Catalog Invariants (26 / 12 / 1) & Wave 6B Schema Exports
// ============================================================================
{
  assert.equal(TOOL_NAMES.length, 26, 'TOOL_NAMES.length must remain strictly 26');
  assert.equal(new Set(TOOL_NAMES).size, 26);
  assert.equal(LITE_TOOL_NAMES.length, 12, 'LITE_TOOL_NAMES.length must remain strictly 12');
  assert.ok(BATCH_ACTIONS.includes('backtrack'));
  assert.ok(BATCH_ACTIONS.includes('bridge_wait_dialog'));
  assert.ok(BATCH_ACTIONS.includes('scroll_until'));
  assert.deepEqual(ANNOTATE_MODES, ['none', 'som', 'history', 'som+history']);
  assert.deepEqual(GRID_MODES, ['none', '3x3', '4x3', 'coords']);
  assert.deepEqual(EXPECT_EFFECT_KINDS, [
    'same_page_update', 'url_prefix', 'url_contains', 'url_change', 'text_appear', 'text_disappear',
    'dialog_open', 'dialog_close', 'download_start', 'tab_open', 'value_equals', 'window_change',
    'network_response',
  ]);
  assert.ok(WAVE6B_TOOL_SCHEMA_PROPS.screenshot.skipIfUnchanged);
  assert.equal(WAVE6B_TOOL_SCHEMA_PROPS.snapshot.skipIfUnchanged, undefined);
  assert.ok(WAVE6B_TOOL_SCHEMA_PROPS.snapshot.includeStructuredExcerpt);
  assert.ok(WAVE6B_TOOL_SCHEMA_PROPS.element_info.includeStructuredExcerpt);
  assert.ok(WAVE6B_TOOL_SCHEMA_PROPS.drag.fromElementId && WAVE6B_TOOL_SCHEMA_PROPS.drag.toElementId && WAVE6B_TOOL_SCHEMA_PROPS.drag.modifiers);
  assert.ok(WAVE6B_TOOL_SCHEMA_PROPS.click.expectDialog && WAVE6B_TOOL_SCHEMA_PROPS.batch.expectDialog);
  assert.equal(isBrowserCall({ fromElementId: 't1:5', toElementId: 't1:9' }), true);
  assert.equal(isBrowserCall({ fromElementId: 'uia:rt:1', toElementId: 'uia:rt:2' }), false);

  const patchedDrag = applyWave6BToolSchema({ type: 'object', properties: {} }, 'drag');
  assert.ok(patchedDrag.properties.fromElementId && patchedDrag.properties.toElementId && patchedDrag.properties.modifiers);
  results.catalogInvariants = 'passed';
}

// ============================================================================
// 2. Pure Unit: verifyExpectEffect Positive & Mismatch + applyExpectEffectToV7
// ============================================================================
{
  // Positive cases across all 9 kinds
  const pSame = verifyExpectEffect(
    { kind: 'same_page_update' },
    { url: 'https://app.test/orders', docVersion: 1 },
    { url: 'https://app.test/orders', docVersion: 2 },
    { verification: 'observed' },
  );
  assert.equal(pSame.ok, true);
  assert.equal(pSame.verified, true);

  assert.equal(
    verifyExpectEffect({ kind: 'url_prefix', match: 'https://app.test/checkout' }, { url: 'https://app.test/cart' }, { url: 'https://app.test/checkout?step=2' }).verified,
    true,
  );
  assert.equal(
    verifyExpectEffect({ kind: 'text_appear', match: 'Order Confirmed' }, {}, { outlineText: 'Banner: Order Confirmed #42' }).verified,
    true,
  );
  assert.equal(
    verifyExpectEffect({ kind: 'text_disappear', match: 'Loading...' }, {}, { outlineText: 'Dashboard Ready' }).verified,
    true,
  );
  assert.equal(
    verifyExpectEffect({ kind: 'dialog_open', match: 'Save' }, {}, { dialog: { type: 'confirm', title: 'Save Changes?' } }).verified,
    true,
  );
  assert.equal(
    verifyExpectEffect({ kind: 'dialog_close' }, { dialog: { type: 'alert' } }, { dialog: null }).verified,
    true,
  );
  assert.equal(
    verifyExpectEffect({ kind: 'download_start', match: 'report.pdf' }, { downloadsCount: 0 }, { downloadsCount: 1 }, { downloads: [{ filename: 'Q4_report.pdf' }] }).verified,
    true,
  );
  // R12-01 & per-record/per-field download_start matching invariants:
  // 1) Never concatenate across separate download records or across fields of one record.
  assert.equal(
    verifyExpectEffect(
      { kind: 'download_start', match: 'annual  report.csv' },
      { downloadsCount: 0 },
      {
        currentDownloadStarts: [
          { suggestedFilename: 'data.csv', name: 'data.csv', url: 'https://example.org/annual' },
          { suggestedFilename: 'report.csv', name: 'report.csv', url: 'https://example.org/new' },
        ],
      },
      {},
    ).verified,
    false,
  );
  assert.equal(
    verifyExpectEffect(
      { kind: 'download_start', match: 'data.csv https://example.org' },
      { downloadsCount: 0 },
      { currentDownloadStarts: [{ suggestedFilename: 'data.csv', name: 'data.csv', url: 'https://example.org/annual' }] },
      {},
    ).verified,
    false,
  );
  // 2) Never guess-strip numeric suffixes without authoritative protocol originalFilename proof.
  assert.equal(
    verifyExpectEffect(
      { kind: 'download_start', match: 'invoice.csv' },
      { downloadsCount: 0 },
      { currentDownloadStarts: [{ suggestedFilename: 'invoice(42).csv', name: 'invoice(42).csv', url: 'https://example.org/export' }] },
      {},
    ).verified,
    false,
  );
  // 3) Authoritative originalFilename (e.g. HTTP Content-Disposition) matches renamed Firefox disk copy.
  assert.equal(
    verifyExpectEffect(
      { kind: 'download_start', match: 'sales.csv' },
      { downloadsCount: 0 },
      { currentDownloadStarts: [{ suggestedFilename: 'sales(1).csv', name: 'sales(1).csv', originalFilename: 'sales.csv', url: 'https://example.org/export' }] },
      {},
    ).verified,
    true,
  );
  // 4) Unparseable server Content-Disposition filename* param (hasContentDispositionFilename=true, no decoded originalFilename)
  //    must NOT falsely match base name without proof.
  assert.equal(
    verifyExpectEffect(
      { kind: 'download_start', match: 'report.csv' },
      { downloadsCount: 0 },
      { currentDownloadStarts: [{ suggestedFilename: 'report(1).csv', name: 'report(1).csv', hasContentDispositionFilename: true, url: 'https://example.org/export' }] },
      {},
    ).verified,
    false,
  );
  assert.equal(
    verifyExpectEffect({ kind: 'tab_open', match: 'billing' }, { tabCount: 1 }, { tabCount: 2 }, { openedTabs: [{ id: 't2', url: 'https://app.test/billing' }] }).verified,
    true,
  );
  assert.equal(
    verifyExpectEffect({ kind: 'value_equals', match: 'hello world' }, {}, {}, { verifyValue: 'hello world' }).verified,
    true,
  );

  // Mismatch cases: unexpected redirect, error modal, no effect, missing text, still present, wrong value
  const mRedirect = verifyExpectEffect(
    { kind: 'same_page_update' },
    { url: 'https://app.test/orders', docVersion: 1 },
    { url: 'https://app.test/login', docVersion: 2 },
    { verification: 'observed' },
  );
  assert.equal(mRedirect.ok, false);
  assert.equal(mRedirect.reason, 'transition_mismatch');
  assert.equal(mRedirect.transitionDiff.observed.unexpectedRedirect, true);

  const mErrorModal = verifyExpectEffect(
    { kind: 'same_page_update' },
    { url: 'https://app.test/orders', docVersion: 1 },
    { url: 'https://app.test/orders', docVersion: 2, errorModal: true, dialog: { type: 'alert', message: 'Server 500' } },
    {},
  );
  assert.equal(mErrorModal.ok, false);
  assert.equal(mErrorModal.reason, 'transition_mismatch');
  assert.equal(mErrorModal.transitionDiff.observed.unexpectedDialog, true);

  const mNoEffect = verifyExpectEffect(
    { kind: 'same_page_update' },
    { url: 'https://app.test/orders', docVersion: 1 },
    { url: 'https://app.test/orders', docVersion: 1, noVisibleEffect: true },
    { noVisibleEffect: true },
  );
  assert.equal(mNoEffect.ok, false);
  assert.equal(mNoEffect.reason, 'transition_mismatch');

  const mUrl = verifyExpectEffect({ kind: 'url_prefix', match: 'https://app.test/ok' }, {}, { url: 'https://app.test/error' });
  assert.equal(mUrl.ok, false);
  assert.equal(mUrl.transitionDiff.expected.match, 'https://app.test/ok');
  assert.equal(mUrl.transitionDiff.observed.url, 'https://app.test/error');

  const mDisappearNoText = verifyExpectEffect({ kind: 'text_disappear', match: 'Spinner' }, {}, {});
  assert.equal(mDisappearNoText.ok, false, 'text_disappear must fail closed when no text was observed');

  // Strict browser page-text contract (Firefox BiDi / CDP): never confirm disappear on failed/truncated/dialog outline
  const mDisappearFailedPageRead = verifyExpectEffect(
    { kind: 'text_disappear', match: 'KEEP_VISIBLE_891' },
    {},
    { expectPageText: true, textObserved: false, outlineText: undefined, title: 'Unrelated Title' },
    { text: 'Clicked button (diff summary)' },
  );
  assert.equal(mDisappearFailedPageRead.verified, false, 'expectPageText must NOT confirm disappear from title/diff when fresh outline is missing');
  const mDisappearFreshFullPage = verifyExpectEffect(
    { kind: 'text_disappear', match: 'APPEARED_549' },
    {},
    { expectPageText: true, textObserved: true, outlineText: 'button "Reset"\ntext "Done"' },
    { text: 'removed: APPEARED_549' },
  );
  assert.equal(mDisappearFreshFullPage.verified, true, 'expectPageText must read fresh outlineText instead of diff summary mentioning removed text');
  const mAppearIgnoresDiffText = verifyExpectEffect(
    { kind: 'text_appear', match: 'GHOST_DIFF_123' },
    {},
    { expectPageText: true, textObserved: true, outlineText: 'button "OK"' },
    { text: 'diff: GHOST_DIFF_123' },
  );
  assert.equal(mAppearIgnoresDiffText.verified, false, 'expectPageText text_appear must check fresh outlineText, not diff summary');

  const mValue = verifyExpectEffect({ kind: 'value_equals', match: 'expected' }, {}, {}, { verifyValue: 'actual' });
  assert.equal(mValue.ok, false);
  assert.equal(mValue.transitionDiff.observed.value, 'actual');

  // applyExpectEffectToV7
  const v7Pass = applyExpectEffectToV7({ v: 1, backend: 'cdp', dispatch: 'sent', outcome: 'unconfirmed' }, pSame);
  assert.equal(v7Pass.transitionVerified, true);
  assert.equal(v7Pass.outcome, 'confirmed');

  const v7Fail = applyExpectEffectToV7({ v: 1, backend: 'cdp', dispatch: 'sent', outcome: 'confirmed' }, mRedirect);
  assert.equal(v7Fail.outcome, 'unconfirmed');
  assert.equal(v7Fail.reason, 'transition_mismatch');
  assert.equal(v7Fail.transitionVerified, false);
  assert.ok(v7Fail.transitionDiff?.expected && v7Fail.transitionDiff?.observed);
  assert.equal(v7Fail.recovery?.retryable, false);

  results.verifyExpectEffectUnit = 'passed';
}

// ============================================================================
// 3. Pure Unit: onMismatch:'skip' Read-Only Allow vs Write Fail-Closed Reject
// ============================================================================
{
  for (const safeStep of [
    { action: 'wait', arguments: { milliseconds: 50 } },
    { action: 'expect', arguments: { target: { name: 'Done' } } },
    { action: 'scroll_until', find: { name: 'Item' } },
    { action: 'focus', arguments: { elementId: 'uia:1' } },
    { action: 'move', arguments: { x: 10, y: 10 } },
    { action: 'scroll', arguments: { deltaY: 200 } },
    { action: 'invoke', arguments: { elementId: 'uia:1', action: 'scroll_into_view' } },
  ]) {
    assert.equal(isStepSafeForOnMismatchSkip(safeStep), true, `read-only/idempotent ${safeStep.action} should allow onMismatch:'skip'`);
  }

  for (const unsafeStep of [
    { action: 'click', arguments: { elementId: 'uia:1' } },
    { action: 'double_click', arguments: { elementId: 'uia:1' } },
    { action: 'drag', arguments: { path: [{ x: 0, y: 0 }, { x: 10, y: 10 }] } },
    { action: 'type_text', arguments: { text: 'abc' } },
    { action: 'keypress', arguments: { keys: ['Enter'] } },
    { action: 'set_value', arguments: { elementId: 'uia:1', value: 'x' } },
    { action: 'invoke', arguments: { elementId: 'uia:1', action: 'default' } },
    { action: 'close_window', arguments: {} },
    { action: 'launch_app', arguments: { target: 'notepad.exe' } },
    { action: 'bridge_wait_dialog', arguments: {} },
    { action: 'backtrack', arguments: { steps: 1 } },
    { action: 'focus', arguments: { elementId: 'uia:1' }, requiresTerminal: true },
    { action: 'focus', arguments: { elementId: 'uia:1', activate: true } },
  ]) {
    assert.equal(isStepSafeForOnMismatchSkip(unsafeStep), false, `write/destructive/unsafe ${unsafeStep.action} MUST reject onMismatch:'skip'`);
  }

  results.onMismatchSafetyUnit = 'passed';
}

// ============================================================================
// 4. Pure Unit: RegionFocus History Ring, SoM Boxes, clipboardVerified (G2-3),
//               State-Graph Irreversible Barrier, & learnedHint 0-Overhead
// ============================================================================
{
  // RegionFocus bounded ring: max 3 points per HWND, max 32 HWNDs
  clearFailedClickHistory();
  for (let i = 1; i <= 5; i++) {
    recordFailedClickPoint('101', { x: i * 10, y: i * 20 });
  }
  const h101 = getFailedClickHistory('101');
  assert.equal(h101.length, MAX_HISTORY_POINTS_PER_HWND);
  assert.deepEqual(h101.map(p => p.x), [30, 40, 50]);

  for (let w = 200; w < 200 + MAX_HISTORY_HWNDS + 5; w++) {
    recordFailedClickPoint(String(w), { x: w, y: 1 });
  }
  assert.equal(getFailedClickHistory('101').length, 0, 'LRU eviction must cap history map at 32 HWNDs');
  assert.equal(getFailedClickHistory(String(200 + MAX_HISTORY_HWNDS + 4)).length, 1);
  clearFailedClickHistory();

  // SoM extraction: max 60 boxes & strips password fields
  const mockTree = {
    controlType: 'Window',
    name: 'App',
    children: [
      { id: 'pwd-1', controlType: 'Edit', name: 'Password', isPassword: true, boundingBox: { x: 10, y: 10, width: 100, height: 24 } },
      { id: 'pwd-2', controlType: 'Edit', name: '输入登录密码', boundingBox: { x: 10, y: 40, width: 100, height: 24 } },
      ...Array.from({ length: 75 }, (_, i) => ({
        id: `btn-${i}`,
        controlType: 'Button',
        name: `Action ${i}`,
        boundingBox: { x: 10, y: 80 + i * 20, width: 80, height: 18 },
      })),
    ],
  };
  const somBoxes = extractSomBoxesFromTree(mockTree);
  assert.equal(somBoxes.length, MAX_SOM_BOXES);
  assert.equal(somBoxes.some(b => b.id === 'pwd-1' || b.id === 'pwd-2'), false, 'SoM extraction must redact password fields');

  // G2-3: clipboardRequested || clipboardPasteCompleted -> afterState.clipboardVerified = true
  const stReq = buildDesktopAfterState({ clipboardRequested: true }, {}, 101, null);
  assert.equal(stReq.clipboardVerified, true);
  const stPaste = buildDesktopAfterState({ clipboardPasteCompleted: true }, {}, 101, null);
  assert.equal(stPaste.clipboardVerified, true);
  const stNone = buildDesktopAfterState({ verification: 'sent' }, {}, 101, null);
  assert.equal(stNone.clipboardVerified, undefined);

  // State-graph irreversible barrier unit check
  const g = createFallbackStateGraph({ maxNodesPerSession: 40 });
  const s1 = g.recordTransition('sess-bt', { lane: 'desktop', fingerprint: 'fp1', windowHandle: 101, irreversible: false });
  g.recordTransition('sess-bt', { lane: 'desktop', fingerprint: 'fp2', windowHandle: 101, irreversible: true });
  g.recordTransition('sess-bt', { lane: 'desktop', fingerprint: 'fp3', windowHandle: 101, irreversible: false });
  const blocked = g.planBacktrack('sess-bt', { toStateId: s1.stateId });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.blockedReason, BACKTRACK_IRREVERSIBLE_BARRIER_CODE);
  const safe1 = g.planBacktrack('sess-bt', { steps: 1 });
  assert.equal(safe1.ok, true);

  // Error-triggered v7.recovery.learnedHint: 0 overhead on success + <= 140 chars on error/unconfirmed
  const expTmp = await mkdtemp(path.join(os.tmpdir(), 'wcu-w6b-hint-'));
  try {
    const longNote = 'Avoid clicking the obscured toolbar button directly in Notepad; focus the edit control first and press Ctrl+S or use invoke with fallbackClick disabled so dialogs never steal focus twice in a row.';
    await learning.saveNote(
      { key: 'win:notepad', label: 'notepad', kind: 'window' },
      { text: longNote, kind: 'avoid', source: 'user' },
      { ...process.env, WCU_EXPERIENCE_DIR: expTmp },
    );

    const v7Success = { v: 1, backend: 'uia', dispatch: 'sent', outcome: 'confirmed' };
    const successHint = await maybeAttachLearnedHint(v7Success, { app: 'notepad.exe', action: 'click', dataDir: expTmp });
    assert.equal(successHint, null, 'normal confirmed success must have 0 learnedHint overhead');
    assert.equal(v7Success.recovery, undefined);

    const v7Fail = { v: 1, backend: 'uia', dispatch: 'sent', outcome: 'unconfirmed', reason: 'no_visible_effect' };
    const failHint = await maybeAttachLearnedHint(v7Fail, { app: 'notepad.exe', action: 'click', errorCode: 'NO_VISIBLE_EFFECT', dataDir: expTmp });
    assert.ok(typeof failHint === 'string' && failHint.length > 0, 'failure/unconfirmed must inject learnedHint');
    assert.ok(failHint.length <= LEARNED_HINT_MAX_CHARS, `learnedHint must be <= 140 chars, got ${failHint.length}`);
    assert.equal(v7Fail.recovery?.learnedHint, failHint);
  } finally {
    await rm(expTmp, { recursive: true, force: true });
  }

  results.regionFocusClipboardAndHintUnit = 'passed';
}

// ============================================================================
// 5. Pure Unit: compactHistoricalObservations (Host Rolling Compaction)
// ============================================================================
{
  const bigTree = JSON.stringify({
    nodes: Array.from({ length: 80 }, (_, i) => ({
      id: `uia:rt:${i}`,
      controlType: 'Button',
      name: `Very Verbose Desktop Control Item Number ${i} With Extra Metadata`,
    })),
  });
  const bigOutline = Array.from({ length: 120 }, (_, i) => `[t1:${i}] button "Submit Row ${i} Details & Actions"`).join('\n');
  const fakeImg = 'A'.repeat(4000);

  const rawMessages = [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Complete the workflow' }] },
    // Obs 1 (should be compacted): browser snapshot with spilled fullResultPath + image
    {
      role: 'tool',
      toolName: 'mcp__wincu__windows_computer_use_snapshot',
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: true,
            action: 'snapshot',
            tab: { url: 'https://portal.example.test/orders?secret=123', title: 'Orders List' },
            v7: { v: 1, backend: 'cdp', dispatch: 'not_sent', outcome: 'confirmed' },
            budget: { fullResultPath: 'C:\\Temp\\obs-snap-1.json' },
            outline: bigOutline,
          }),
        },
        { type: 'image', data: fakeImg, mimeType: 'image/png' },
      ],
    },
    // Non-observation wincu click (must NEVER be compacted)
    {
      role: 'tool',
      toolName: 'mcp__wincu__windows_computer_use_click',
      content: JSON.stringify({ ok: true, action: 'click', verification: 'observed', v7: { outcome: 'confirmed' } }),
    },
    // Obs 2 (should be compacted): desktop accessibility_tree inside tool-result block
    {
      role: 'user',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'call_obs_2',
          toolName: 'mcp__wincu__windows_computer_use_accessibility_tree',
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                action: 'tree',
                windowObservation: { hwnd: 101, title: 'Budget.xlsx - Excel' },
                v7: { v: 1, backend: 'uia', dispatch: 'not_sent', outcome: 'confirmed' },
                tree: JSON.parse(bigTree),
              }),
            },
          ],
        },
      ],
    },
    // Non-wincu tool (must NEVER be compacted)
    {
      role: 'tool',
      toolName: 'read_file',
      content: 'X'.repeat(500),
    },
    // Obs 3 (should be compacted): desktop ocr
    {
      role: 'tool',
      toolName: 'mcp__wincu__windows_computer_use_ocr',
      content: JSON.stringify({
        ok: true,
        action: 'ocr',
        windowObservation: { hwnd: 102, title: 'Invoice Viewer' },
        v7: { v: 1, backend: 'uia', dispatch: 'not_sent', outcome: 'unconfirmed' },
        text: 'LINE '.repeat(600),
        lines: Array.from({ length: 60 }, (_, i) => ({ text: `OCR line ${i}` })),
      }),
    },
    // Obs 4 (KEEP verbatim - 3rd from end)
    {
      role: 'tool',
      toolName: 'mcp__wincu__windows_computer_use_screenshot',
      content: [
        { type: 'text', text: JSON.stringify({ ok: true, action: 'screenshot', windowObservation: { title: 'Recent Shot 4' }, v7: { outcome: 'confirmed' } }) },
        { type: 'image', data: 'KEEP_IMG_4', mimeType: 'image/png' },
      ],
    },
    // Obs 5 (KEEP verbatim - 2nd from end)
    {
      role: 'tool',
      toolName: 'mcp__wincu__windows_computer_use_snapshot',
      content: JSON.stringify({ ok: true, action: 'snapshot', tab: { url: 'https://portal.example.test/step5', title: 'Step 5' }, outline: 'KEEP_OUTLINE_5' }),
    },
    // Obs 6 (KEEP verbatim - latest)
    {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'tu_6',
          name: 'mcp__wincu__windows_computer_use_accessibility_tree',
          content: [{ type: 'text', text: JSON.stringify({ ok: true, action: 'tree', windowObservation: { title: 'Latest Tree 6' }, tree: { id: 'KEEP_TREE_6' } }) }],
        },
      ],
    },
  ];

  const deepCopyBefore = structuredClone(rawMessages);
  const compacted = compactHistoricalObservations(rawMessages, { keepRecent: 3, maxSummaryChars: 220 });

  // Strict non-mutation guarantee
  assert.deepEqual(rawMessages, deepCopyBefore, 'compactHistoricalObservations must NEVER mutate input messages');
  assert.equal(compacted.length, rawMessages.length);

  // Older 3 observations (indices 1, 3, 5) compacted to <= 220 chars
  const c1Text = compacted[1].content[0].text;
  assert.equal(compacted[1].content.length, 1, 'compacted snapshot must drop inline image block');
  assert.ok(c1Text.length <= 220, `compacted obs 1 exceeded 220 chars: ${c1Text.length}`);
  assert.match(c1Text, /\[compacted snapshot\]/);
  assert.match(c1Text, /origin=https:\/\/portal\.example\.test/);
  assert.equal(c1Text.includes('secret=123'), false, 'compacted origin must strip query parameters');
  assert.match(c1Text, /Orders List/);
  assert.match(c1Text, /v7=confirmed/);
  assert.match(c1Text, /fullResultPath=C:\\Temp\\obs-snap-1\.json/);

  const c2Text = compacted[3].content[0].content[0].text;
  assert.ok(c2Text.length <= 220, `compacted obs 2 exceeded 220 chars: ${c2Text.length}`);
  assert.match(c2Text, /\[compacted accessibility_tree\]/);
  assert.match(c2Text, /Budget\.xlsx - Excel/);
  assert.match(c2Text, /v7=confirmed/);

  // Obs 3 (desktop ocr) is classified as TIER_EVIDENCE under Iteration 5 RoleKV compaction and folds to <= 560 chars with an evidence digest.
  const c3Text = compacted[5].content;
  assert.ok(typeof c3Text === 'string' && c3Text.length <= 560, `compacted TIER_EVIDENCE ocr exceeded 560 chars: ${c3Text.length}`);
  assert.match(c3Text, /\[compacted ocr\]/);
  assert.match(c3Text, /Invoice Viewer/);
  assert.match(c3Text, /v7=unconfirmed/);
  assert.match(c3Text, /\| evidence:/);

  // Non-observation wincu click (index 2) and non-wincu tool (index 4) kept verbatim
  assert.equal(compacted[2].content, rawMessages[2].content);
  assert.equal(compacted[4].content, rawMessages[4].content);

  // Most recent 3 observations (indices 6, 7, 8) kept 100% verbatim
  assert.deepEqual(compacted[6], rawMessages[6]);
  assert.deepEqual(compacted[7], rawMessages[7]);
  assert.deepEqual(compacted[8], rawMessages[8]);

  // Verify > 60% char savings on compacted observation slice
  const beforeObsChars = JSON.stringify([rawMessages[1], rawMessages[3], rawMessages[5]]).length;
  const afterObsChars = JSON.stringify([compacted[1], compacted[3], compacted[5]]).length;
  const savingsRatio = 1 - afterObsChars / beforeObsChars;
  assert.ok(savingsRatio > 0.6, `expected > 60% char savings on compacted observations, got ${(savingsRatio * 100).toFixed(1)}%`);

  results.rollingCompactionUnit = { passed: true, savingsPct: Number((savingsRatio * 100).toFixed(1)) };
}

// ============================================================================
// 6. Live MCP Stdio Sandbox Verification (Zero Real GUI Side Effects)
// ============================================================================
const root = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), 'wcu-w6b02-')));
const sandboxAppRoot = path.join(root, 'app');

try {
  await mkdir(sandboxAppRoot, { recursive: true });
  await cp(new URL('../mcp', import.meta.url), path.join(sandboxAppRoot, 'mcp'), {
    recursive: true,
    filter: src => !/^FILE_(LOG|INDEX|HISTORY)\./.test(path.basename(String(src))) && !String(src).endsWith('.file-log.lock'),
  });
  await mkdir(path.join(sandboxAppRoot, 'scripts'), { recursive: true });
  await writeFile(path.join(sandboxAppRoot, 'scripts/windows-uia.ps1'), MOCK_PS1, 'utf8');

  const controlDir = path.join(root, 'control');
  const allowedDir = path.join(root, 'allowed');
  const expDir = path.join(root, 'experience');
  const stateFile = path.join(root, 'mock-state.json');
  const logFile = path.join(root, 'mock-log.jsonl');
  await mkdir(controlDir, { recursive: true });
  await mkdir(allowedDir, { recursive: true });
  await mkdir(expDir, { recursive: true });
  await writeFile(stateFile, JSON.stringify({}), 'utf8');

  // Seed one experience note for notepad so failure/unconfirmed triggers learnedHint
  await learning.saveNote(
    { key: 'win:notepad', label: 'notepad', kind: 'window' },
    { text: 'Use UIA invoke instead of raw coordinates on Notepad toolbar buttons.', kind: 'avoid', source: 'user' },
    { ...process.env, WCU_EXPERIENCE_DIR: expDir },
  );

  const startSandbox = async (extraEnv = {}) => {
    const env = {
      ...process.env,
      NODE_ENV: 'test',
      WCU_TEST_NO_TAKEOVER: '1',
      WCU_IMAGE_MODE: 'file',
      WCU_BROWSER_LANE: 'off',
      WCU_CONTROL_DIR: controlDir,
      WCU_STATE_FILE: path.join(controlDir, 'state.json'),
      WCU_ALLOWED_FILE_ROOTS: allowedDir,
      WCU_EXPERIENCE_DIR: expDir,
      WCU_LEARNING_MODE: 'explicit',
      WCU_MOCK_STATE_FILE: stateFile,
      WCU_MOCK_LOG_FILE: logFile,
      ...extraEnv,
    };
    delete env.WCU_ENABLED_TOOLS;
    const client = new McpTestClient(process.execPath, [path.join(sandboxAppRoot, 'mcp/server.mjs')], { env });
    await client.init();
    return {
      client,
      call: (tool, a = {}) => client.call(PFX + tool, a),
      close: () => stopClient(client),
    };
  };

  // 6A. Live tool count invariants (26 / 12 / 1) & schema wiring
  const sb = await startSandbox({ WCU_TOOL_MODE: 'full' });
  try {
    const listed = (await sb.client.request('tools/list', {})).tools;
    assert.equal(listed.length, 26);
    const shotTool = listed.find(t => t.name === PFX + 'screenshot');
    assert.ok(shotTool.inputSchema.properties.annotate);
    assert.ok(shotTool.inputSchema.properties.grid);
    assert.ok(shotTool.inputSchema.properties.gridCell);
    assert.ok(shotTool.inputSchema.properties.gridStep && shotTool.inputSchema.properties.gridMajorStep && shotTool.inputSchema.properties.gridLabels);
    assert.ok(shotTool.inputSchema.properties.skipIfUnchanged);
    assert.doesNotMatch(shotTool.description, /bounds\.origin|bounds origin/i, 'screenshot description must use origin, not bounds.origin');

    const snapTool = listed.find(t => t.name === PFX + 'snapshot');
    assert.ok(snapTool.inputSchema.properties.annotate && snapTool.inputSchema.properties.grid && snapTool.inputSchema.properties.gridCell && snapTool.inputSchema.properties.gridStep && snapTool.inputSchema.properties.gridMajorStep && snapTool.inputSchema.properties.gridLabels && snapTool.inputSchema.properties.includeStructuredExcerpt);
    assert.equal(snapTool.inputSchema.properties.skipIfUnchanged, undefined);

    const elInfoTool = listed.find(t => t.name === PFX + 'element_info');
    assert.ok(elInfoTool.inputSchema.properties.includeStructuredExcerpt);

    for (const actionTool of ['click', 'invoke', 'set_value', 'keypress', 'type_text']) {
      assert.ok(listed.find(t => t.name === PFX + actionTool)?.inputSchema?.properties?.expectEffect, `${actionTool} must expose expectEffect`);
    }
    const dragTool = listed.find(t => t.name === PFX + 'drag');
    assert.ok(dragTool.inputSchema.properties.fromElementId && dragTool.inputSchema.properties.toElementId && dragTool.inputSchema.properties.modifiers);
    assert.equal(dragTool.inputSchema.required, undefined, 'drag must not force path when semantic fromElementId/toElementId is used');

    const clickTool = listed.find(t => t.name === PFX + 'click');
    assert.ok(clickTool.inputSchema.properties.expectDialog);
    const batchTool = listed.find(t => t.name === PFX + 'batch');
    assert.ok(batchTool.inputSchema.properties.expectDialog);
    const stepProps = batchTool.inputSchema.properties.steps.items.properties;
    assert.ok(stepProps.target && stepProps.onMismatch && stepProps.expectEffect && stepProps.backtrack && stepProps.expectDialog);
    assert.ok(stepProps.action.enum.includes('backtrack') && stepProps.action.enum.includes('bridge_wait_dialog'));

    // 6B. Inline expectEffect positive vs mismatch + learnedHint 0-overhead on success
    const okClick = parsePrimary(await sb.call('click', {
      nativeWindowHandle: 101,
      elementId: 'uia:rt:btn-save',
      expectEffect: { kind: 'same_page_update' },
    }));
    assert.equal(okClick.v7?.outcome, 'confirmed');
    assert.equal(okClick.v7?.transitionVerified, true);
    assert.equal(okClick.v7?.recovery?.learnedHint, undefined, 'confirmed success must have 0 learnedHint overhead');

    await writeFile(stateFile, JSON.stringify({ overrideVerifyValue: 'wrong_val' }), 'utf8');
    const badVal = parsePrimary(await sb.call('set_value', {
      nativeWindowHandle: 101,
      elementId: 'uia:rt:edit-1',
      value: 'expected_val',
      expectEffect: { kind: 'value_equals', match: 'expected_val' },
    }));
    assert.equal(badVal.v7?.outcome, 'unconfirmed');
    assert.equal(badVal.v7?.reason, 'transition_mismatch');
    assert.equal(badVal.v7?.transitionVerified, false);
    assert.equal(badVal.v7?.transitionDiff?.expected?.match, 'expected_val');
    assert.equal(badVal.v7?.transitionDiff?.observed?.value, 'wrong_val');
    assert.ok(typeof badVal.v7?.recovery?.learnedHint === 'string' && badVal.v7.recovery.learnedHint.length <= 140, 'transition_mismatch must trigger concise learnedHint');

    // 6C. RegionFocus history ring + SoM/grid passthrough to desktop screenshot
    await writeFile(stateFile, JSON.stringify({}), 'utf8');
    await sb.call('snapshot', { nativeWindowHandle: 101 });
    await writeFile(stateFile, JSON.stringify({ forceNoEffect: true }), 'utf8');
    const noopClick = parsePrimary(await sb.call('click', { nativeWindowHandle: 101, x: 144, y: 266 }));
    assert.equal(noopClick.v7?.noVisibleEffect, true);
    assert.ok(typeof noopClick.v7?.recovery?.learnedHint === 'string' && noopClick.v7.recovery.learnedHint.length <= 140);

    await writeFile(stateFile, JSON.stringify({}), 'utf8');
    const annShot = parsePrimary(await sb.call('screenshot', {
      nativeWindowHandle: 101,
      annotate: 'som+history',
      grid: '4x3',
      gridCell: 'D2',
      skipIfUnchanged: true,
    }));
    assert.equal(annShot.receivedArgs?.annotate, 'som+history');
    assert.equal(annShot.receivedArgs?.grid, '4x3');
    assert.equal(annShot.receivedArgs?.gridCell, 'D2');
    assert.equal(annShot.receivedArgs?.skipIfUnchanged, true);
    assert.equal(annShot.receivedArgs?.historyPoints?.length, 1);
    assert.equal(annShot.receivedArgs?.historyPoints?.[0]?.x, 144);
    assert.equal(annShot.receivedArgs?.somBoxes?.length, 1, 'password control must be excluded from SoM boxes');
    assert.equal(annShot.receivedArgs?.somBoxes?.[0]?.id, 'uia:rt:btn-save');

    // Reject D column on 3x3 grid
    const badGridCell = await sb.call('screenshot', { nativeWindowHandle: 101, grid: '3x3', gridCell: 'D1' });
    assert.equal(badGridCell.isError, true);
    assert.match(badGridCell.content[0].text, /INVALID_ARGUMENTS/);

    // #165: grid:"coords" validation & passthrough
    const badCoordsCell = await sb.call('screenshot', { nativeWindowHandle: 101, grid: 'coords', gridCell: 'A1' });
    assert.equal(badCoordsCell.isError, true);
    assert.match(badCoordsCell.content[0].text, /INVALID_ARGUMENTS/);

    const badStepWithoutCoords = await sb.call('screenshot', { nativeWindowHandle: 101, grid: '3x3', gridStep: 50 });
    assert.equal(badStepWithoutCoords.isError, true);
    assert.match(badStepWithoutCoords.content[0].text, /INVALID_ARGUMENTS/);

    const badMajorSmaller = await sb.call('screenshot', { nativeWindowHandle: 101, grid: 'coords', gridStep: 100, gridMajorStep: 50 });
    assert.equal(badMajorSmaller.isError, true);
    assert.match(badMajorSmaller.content[0].text, /INVALID_ARGUMENTS/);

    const coordsShot = parsePrimary(await sb.call('screenshot', {
      nativeWindowHandle: 101,
      grid: 'coords',
      gridStep: 50,
      gridMajorStep: 200,
      gridLabels: false,
      skipIfUnchanged: true,
    }));
    assert.equal(coordsShot.receivedArgs?.grid, 'coords');
    assert.equal(coordsShot.receivedArgs?.gridStep, 50);
    assert.equal(coordsShot.receivedArgs?.gridMajorStep, 200);
    assert.equal(coordsShot.receivedArgs?.gridLabels, false);

    // 6D. Desktop declarative batch: live target + onMismatch:'skip' (read-only allow vs write reject)
    const beforeRejectLogs = (await readMockLog(logFile)).length;
    const rejectWriteSkip = await sb.call('batch', {
      nativeWindowHandle: 101,
      steps: [
        { action: 'click', target: { name: 'Save', controlType: 'Button' }, onMismatch: 'skip' },
      ],
    });
    assert.equal(rejectWriteSkip.isError, true);
    assert.match(rejectWriteSkip.content[0].text, /INVALID_ARGUMENTS/);
    assert.equal((await readMockLog(logFile)).length, beforeRejectLogs, 'rejected write onMismatch:skip must execute 0 backend dispatches');

    // Read-only expect with onMismatch:'skip' continues to declarative live target click!
    const deskBatch = parsePrimary(await sb.call('batch', {
      nativeWindowHandle: 101,
      steps: [
        { action: 'expect', onMismatch: 'skip', arguments: { target: { name: 'Nonexistent Banner' }, count: 1 } },
        { action: 'click', target: { name: 'Save', controlType: 'Button' } },
      ],
    }));
    assert.equal(deskBatch.ok, true);
    assert.equal(deskBatch.steps[0].skipped, true);
    assert.equal(deskBatch.steps[0].onMismatch, 'skip');
    assert.equal(deskBatch.steps[1].ok, true);
    assert.equal(deskBatch.steps[1].resolvedTarget?.id, 'uia:rt:btn-save');

    // #136: Desktop declarative batch match:"last" and 1-based nth (plus validation)
    const badDesktopNthMatch = await sb.call('batch', {
      nativeWindowHandle: 101,
      steps: [{ action: 'click', target: { name: 'Choose File', controlType: 'Button', match: 'first', nth: 2 } }],
    });
    assert.equal(badDesktopNthMatch.isError, true);
    assert.match(badDesktopNthMatch.content[0].text, /INVALID_ARGUMENTS/);

    await writeFile(stateFile, JSON.stringify({
      findResults: [
        { id: 'uia:rt:choose-1', name: 'Choose File', controlType: 'Button', x: 100, y: 120 },
        { id: 'uia:rt:choose-2', name: 'Choose File', controlType: 'Button', x: 100, y: 180 },
        { id: 'uia:rt:choose-3', name: 'Choose File', controlType: 'Button', x: 100, y: 240 },
      ],
    }), 'utf8');
    const deskNthAndLast = parsePrimary(await sb.call('batch', {
      nativeWindowHandle: 101,
      steps: [
        { action: 'click', target: { name: 'Choose File', controlType: 'Button', nth: 2 } },
        { action: 'click', target: { name: 'Choose File', controlType: 'Button', match: 'last' } },
      ],
    }));
    assert.equal(deskNthAndLast.ok, true);
    assert.equal(deskNthAndLast.steps[0].resolvedTarget?.id, 'uia:rt:choose-2');
    assert.equal(deskNthAndLast.steps[1].resolvedTarget?.id, 'uia:rt:choose-3');

    const deskNthOob = parsePrimary(await sb.call('batch', {
      nativeWindowHandle: 101,
      steps: [{ action: 'click', target: { name: 'Choose File', controlType: 'Button', nth: 4 } }],
    }));
    assert.equal(deskNthOob.ok, false);
    assert.equal(deskNthOob.stopReason, 'notFound');
    assert.match(deskNthOob.steps[0].error, /nth=4/);

    // #136 P1-3: Desktop find truncation fail-closed for match:"last" (199/200 hit vs 201/220 reject,
    // both with and without explicit backend truncation flags) + node-budget truncation + nth filtering/truncation.
    const countMockClicks = async () => (await readMockLog(logFile)).filter(e => e.action === 'click').length;
    for (const emitTruncationFlags of [false, true]) {
      for (const n of [199, 200, 201, 220]) {
        const clicksBefore = await countMockClicks();
        await writeFile(stateFile, JSON.stringify({
          emitTruncationFlags,
          findResults: Array.from({ length: n }, (_, idx) => ({
            id: `uia:rt:row-${idx + 1}`,
            name: 'Choose File',
            controlType: 'Button',
            x: 100,
            y: 110 + idx,
          })),
        }), 'utf8');
        const resLast = parsePrimary(await sb.call('batch', {
          nativeWindowHandle: 101,
          steps: [{ action: 'click', target: { name: 'Choose File', controlType: 'Button', match: 'last' } }],
        }));
        const clicksAfter = await countMockClicks();
        if (n <= 200) {
          assert.equal(resLast.ok, true, `emitFlags=${emitTruncationFlags} n=${n} should succeed`);
          assert.equal(resLast.completed, 1);
          assert.equal(resLast.steps[0].resolvedTarget?.id, `uia:rt:row-${n}`);
          assert.equal(clicksAfter - clicksBefore, 1, `emitFlags=${emitTruncationFlags} n=${n} must dispatch 1 click`);
        } else {
          assert.equal(resLast.ok, false, `emitFlags=${emitTruncationFlags} n=${n} must fail-closed`);
          assert.equal(resLast.completed, 0, `emitFlags=${emitTruncationFlags} n=${n} must have completed=0`);
          assert.equal(resLast.stopReason, 'truncated');
          assert.match(resLast.steps[0].error, /BATCH_TARGET_TRUNCATED/);
          assert.equal(clicksAfter - clicksBefore, 0, `emitFlags=${emitTruncationFlags} n=${n} must dispatch 0 clicks`);
        }
      }
    }

    // Explicit truncatedByMaxResults=true from a backend capped at 200 (201 candidates) must also fail-closed with 0 clicks.
    {
      const clicksBefore = await countMockClicks();
      await writeFile(stateFile, JSON.stringify({
        emitTruncationFlags: true,
        findCapMax: 200,
        findResults: Array.from({ length: 201 }, (_, idx) => ({
          id: `uia:rt:cap-${idx + 1}`,
          name: 'Choose File',
          controlType: 'Button',
          x: 100,
          y: 110 + idx,
        })),
      }), 'utf8');
      const resCap200 = parsePrimary(await sb.call('batch', {
        nativeWindowHandle: 101,
        steps: [{ action: 'click', target: { name: 'Choose File', controlType: 'Button', match: 'last' } }],
      }));
      assert.equal(resCap200.ok, false);
      assert.equal(resCap200.completed, 0);
      assert.equal(resCap200.stopReason, 'truncated');
      assert.match(resCap200.steps[0].error, /BATCH_TARGET_TRUNCATED/);
      assert.equal((await countMockClicks()) - clicksBefore, 0);
    }

    // Traversal/node-budget truncation on small match count must fail-closed for match:"last" (0 clicks).
    {
      const clicksBefore = await countMockClicks();
      await writeFile(stateFile, JSON.stringify({
        emitTruncationFlags: true,
        findTruncatedByBudget: true,
        findTruncationReason: 'maxNodes',
        findResults: Array.from({ length: 5 }, (_, idx) => ({
          id: `uia:rt:budget-${idx + 1}`,
          name: 'Choose File',
          controlType: 'Button',
          x: 100,
          y: 110 + idx * 20,
        })),
      }), 'utf8');
      const resBudgetLast = parsePrimary(await sb.call('batch', {
        nativeWindowHandle: 101,
        steps: [{ action: 'click', target: { name: 'Choose File', controlType: 'Button', match: 'last' } }],
      }));
      assert.equal(resBudgetLast.ok, false);
      assert.equal(resBudgetLast.completed, 0);
      assert.equal(resBudgetLast.stopReason, 'truncated');
      assert.equal(resBudgetLast.steps[0].truncationReason, 'maxNodes');
      assert.match(resBudgetLast.steps[0].error, /BATCH_TARGET_TRUNCATED/);
      assert.equal((await countMockClicks()) - clicksBefore, 0);
    }

    // nth counting after client-side exact/role filtering + prefix-safe hit vs truncation fail-closed.
    {
      await writeFile(stateFile, JSON.stringify({
        emitTruncationFlags: true,
        findResults: [
          { id: 'uia:rt:noise-1', name: 'Choose File (disabled)', controlType: 'Button', x: 100, y: 100 },
          { id: 'uia:rt:exact-1', name: 'Choose File', controlType: 'Button', x: 100, y: 130 },
          { id: 'uia:rt:noise-2', name: 'Choose File', controlType: 'Text', x: 100, y: 160 },
          { id: 'uia:rt:noise-3', name: 'Choose File Extra', controlType: 'Button', x: 100, y: 190 },
          { id: 'uia:rt:exact-2', name: 'Choose File', controlType: 'Button', x: 100, y: 220 },
          { id: 'uia:rt:exact-3', name: 'Choose File', controlType: 'Button', x: 100, y: 250 },
        ],
      }), 'utf8');
      const resFilteredNth = parsePrimary(await sb.call('batch', {
        nativeWindowHandle: 101,
        steps: [
          { action: 'click', target: { name: 'Choose File', controlType: 'Button', exact: true, nth: 2 } },
          { action: 'click', target: { name: 'Choose File', controlType: 'Button', exact: true, nth: 3 } },
        ],
      }));
      assert.equal(resFilteredNth.ok, true);
      assert.equal(resFilteredNth.steps[0].resolvedTarget?.id, 'uia:rt:exact-2');
      assert.equal(resFilteredNth.steps[1].resolvedTarget?.id, 'uia:rt:exact-3');

      // nth within deterministic prefix succeeds even when later matches are truncated by maxResults.
      await writeFile(stateFile, JSON.stringify({
        emitTruncationFlags: true,
        findResults: Array.from({ length: 80 }, (_, idx) => ({
          id: `uia:rt:pref-${idx + 1}`,
          name: 'Choose File',
          controlType: 'Button',
          x: 100,
          y: 100 + idx * 10,
        })),
      }), 'utf8');
      const resPrefixNth = parsePrimary(await sb.call('batch', {
        nativeWindowHandle: 101,
        steps: [{ action: 'click', target: { name: 'Choose File', controlType: 'Button', nth: 3 } }],
      }));
      assert.equal(resPrefixNth.ok, true);
      assert.equal(resPrefixNth.steps[0].resolvedTarget?.id, 'uia:rt:pref-3');

      // nth beyond found count when truncated by node budget -> BATCH_TARGET_TRUNCATED with 0 clicks.
      const clicksBeforeNthBudget = await countMockClicks();
      await writeFile(stateFile, JSON.stringify({
        emitTruncationFlags: true,
        findTruncatedByBudget: true,
        findTruncationReason: 'maxNodes',
        findResults: [
          { id: 'uia:rt:nb-1', name: 'Choose File', controlType: 'Button', x: 100, y: 100 },
          { id: 'uia:rt:nb-2', name: 'Choose File', controlType: 'Button', x: 100, y: 130 },
        ],
      }), 'utf8');
      const resNthBudgetTrunc = parsePrimary(await sb.call('batch', {
        nativeWindowHandle: 101,
        steps: [{ action: 'click', target: { name: 'Choose File', controlType: 'Button', nth: 3 } }],
      }));
      assert.equal(resNthBudgetTrunc.ok, false);
      assert.equal(resNthBudgetTrunc.completed, 0);
      assert.equal(resNthBudgetTrunc.stopReason, 'truncated');
      assert.match(resNthBudgetTrunc.steps[0].error, /BATCH_TARGET_TRUNCATED/);
      assert.match(resNthBudgetTrunc.steps[0].error, /nth=3/);
      assert.equal((await countMockClicks()) - clicksBeforeNthBudget, 0);

      // nth beyond filtered matches when client-side filtering exhausts maxResults sentinel (even without flags) -> BATCH_TARGET_TRUNCATED with 0 clicks.
      const clicksBeforeNthFilterTrunc = await countMockClicks();
      await writeFile(stateFile, JSON.stringify({
        emitTruncationFlags: false,
        findResults: [
          { id: 'uia:rt:ft-1', name: 'Choose File', controlType: 'Button', x: 100, y: 100 },
          ...Array.from({ length: 219 }, (_, idx) => ({
            id: `uia:rt:ft-noise-${idx + 1}`,
            name: 'Choose File Extra',
            controlType: 'Button',
            x: 100,
            y: 120 + idx,
          })),
        ],
      }), 'utf8');
      const resNthFilterTrunc = parsePrimary(await sb.call('batch', {
        nativeWindowHandle: 101,
        steps: [{ action: 'click', target: { name: 'Choose File', controlType: 'Button', exact: true, nth: 2 } }],
      }));
      assert.equal(resNthFilterTrunc.ok, false);
      assert.equal(resNthFilterTrunc.completed, 0);
      assert.equal(resNthFilterTrunc.stopReason, 'truncated');
      assert.match(resNthFilterTrunc.steps[0].error, /BATCH_TARGET_TRUNCATED/);
      assert.match(resNthFilterTrunc.steps[0].error, /nth=2/);
      assert.equal((await countMockClicks()) - clicksBeforeNthFilterTrunc, 0);

      // R2 P1 (#136): Desktop uniqueness (match:"one") and prefix safety (nth:1/nth:2) must fail-closed
      // with 0 clicks whenever traversal is truncated by maxDepth or maxNodes (1 visible result).
      for (const emitExtendedTruncationFlags of [false, true]) {
        for (const reason of ['maxDepth', 'maxNodes']) {
          await writeFile(stateFile, JSON.stringify({
            emitTruncationFlags: true,
            emitExtendedTruncationFlags,
            findTruncatedByBudget: true,
            findTruncationReason: reason,
            findResults: [
              { id: `uia:rt:${reason}-only-1`, name: 'Choose File', controlType: 'Button', x: 100, y: 100 },
            ],
          }), 'utf8');
          for (const targetExtra of [{ match: 'first' }, { match: 'last' }, { match: 'one' }, { nth: 1 }, { nth: 2 }]) {
            const clicksBefore = await countMockClicks();
            const res = parsePrimary(await sb.call('batch', {
              nativeWindowHandle: 101,
              steps: [{ action: 'click', target: { name: 'Choose File', controlType: 'Button', ...targetExtra } }],
            }));
            assert.equal(res.ok, false, `ext=${emitExtendedTruncationFlags} reason=${reason} target=${JSON.stringify(targetExtra)} must fail-closed`);
            assert.equal(res.completed, 0, `ext=${emitExtendedTruncationFlags} reason=${reason} target=${JSON.stringify(targetExtra)} must complete 0 steps`);
            assert.equal(res.stopReason, 'truncated', `ext=${emitExtendedTruncationFlags} reason=${reason} target=${JSON.stringify(targetExtra)} must stopReason=truncated`);
            assert.equal(res.steps[0].truncationReason, reason);
            assert.match(res.steps[0].error, /BATCH_TARGET_TRUNCATED/);
            assert.equal((await countMockClicks()) - clicksBefore, 0, `ext=${emitExtendedTruncationFlags} reason=${reason} target=${JSON.stringify(targetExtra)} must dispatch 0 clicks`);
          }
        }
      }

      // R2 P1 (#136): Pure maxResults truncation with extended flags keeps prefixComplete=true -> nth:3 succeeds.
      await writeFile(stateFile, JSON.stringify({
        emitTruncationFlags: true,
        emitExtendedTruncationFlags: true,
        findResults: Array.from({ length: 80 }, (_, idx) => ({
          id: `uia:rt:pref-ext-${idx + 1}`,
          name: 'Choose File',
          controlType: 'Button',
          x: 100,
          y: 100 + idx * 10,
        })),
      }), 'utf8');
      const resPrefixExtNth = parsePrimary(await sb.call('batch', {
        nativeWindowHandle: 101,
        steps: [{ action: 'click', target: { name: 'Choose File', controlType: 'Button', nth: 3 } }],
      }));
      assert.equal(resPrefixExtNth.ok, true);
      assert.equal(resPrefixExtNth.steps[0].resolvedTarget?.id, 'uia:rt:pref-ext-3');

      // R2 P1 (#136): truncatedByDepth=true combined with truncatedByMaxResults=true -> prefixComplete=false
      // so both nth:1 and match:"one" reject with BATCH_TARGET_TRUNCATED and 0 clicks (even if truncationReason='maxResults').
      for (const reasonOverride of ['maxDepth', 'maxResults']) {
        const clicksBeforeDepthMaxNth = await countMockClicks();
        await writeFile(stateFile, JSON.stringify({
          emitTruncationFlags: true,
          emitExtendedTruncationFlags: true,
          findTruncatedByDepth: true,
          findTruncationReason: reasonOverride,
          findResults: Array.from({ length: 80 }, (_, idx) => ({
            id: `uia:rt:depth-max-${idx + 1}`,
            name: 'Choose File',
            controlType: 'Button',
            x: 100,
            y: 100 + idx * 10,
          })),
        }), 'utf8');
        const resDepthMaxNth = parsePrimary(await sb.call('batch', {
          nativeWindowHandle: 101,
          steps: [{ action: 'click', target: { name: 'Choose File', controlType: 'Button', nth: 1 } }],
        }));
        assert.equal(resDepthMaxNth.ok, false, `reasonOverride=${reasonOverride} nth:1 must fail-closed when truncatedByDepth=true`);
        assert.equal(resDepthMaxNth.completed, 0);
        assert.equal(resDepthMaxNth.stopReason, 'truncated');
        assert.match(resDepthMaxNth.steps[0].error, /BATCH_TARGET_TRUNCATED/);
        assert.equal((await countMockClicks()) - clicksBeforeDepthMaxNth, 0);

        const clicksBeforeDepthMaxOne = await countMockClicks();
        await writeFile(stateFile, JSON.stringify({
          emitTruncationFlags: true,
          emitExtendedTruncationFlags: true,
          findTruncatedByDepth: true,
          findTruncationReason: reasonOverride,
          findResults: [
            { id: 'uia:rt:depth-one-1', name: 'Choose File', controlType: 'Button', x: 100, y: 100 },
            ...Array.from({ length: 79 }, (_, idx) => ({
              id: `uia:rt:depth-one-noise-${idx + 1}`,
              name: 'Choose File Extra',
              controlType: 'Button',
              x: 100,
              y: 120 + idx * 10,
            })),
          ],
        }), 'utf8');
        const resDepthMaxOne = parsePrimary(await sb.call('batch', {
          nativeWindowHandle: 101,
          steps: [{ action: 'click', target: { name: 'Choose File', controlType: 'Button', exact: true, match: 'one' } }],
        }));
        assert.equal(resDepthMaxOne.ok, false, `reasonOverride=${reasonOverride} match:one must fail-closed when truncatedByDepth=true`);
        assert.equal(resDepthMaxOne.completed, 0);
        assert.equal(resDepthMaxOne.stopReason, 'truncated');
        assert.match(resDepthMaxOne.steps[0].error, /BATCH_TARGET_TRUNCATED/);
        assert.equal((await countMockClicks()) - clicksBeforeDepthMaxOne, 0);
      }
    }
    await writeFile(stateFile, JSON.stringify({}), 'utf8');

    // 6E. Desktop scroll_until: positive match + hard-stop on modal popup
    await writeFile(stateFile, JSON.stringify({ findMatchAfterScrolls: 2, resetScrolls: false }), 'utf8');
    const scrollOk = parsePrimary(await sb.call('batch', {
      nativeWindowHandle: 101,
      steps: [
        { action: 'scroll_until', find: { name: 'Row 42 Target', controlType: 'ListItem' }, maxScrolls: 5, deltaY: 360 },
      ],
    }));
    assert.equal(scrollOk.ok, true);
    assert.equal(scrollOk.steps[0].matched, true);
    assert.equal(scrollOk.steps[0].elementId, 'uia:rt:item-42');
    assert.ok(scrollOk.steps[0].scrollsPerformed >= 1);

    // Reset mock scroll counter, then trigger modal popup after 1 scroll -> hard stop!
    await writeFile(stateFile, JSON.stringify({ resetScrolls: true, findResults: [] }), 'utf8');
    await sb.call('find', { nativeWindowHandle: 101, query: 'reset' });
    await writeFile(stateFile, JSON.stringify({ findMatchAfterScrolls: 9, modalAfterScrolls: 1 }), 'utf8');
    const scrollModalStop = parsePrimary(await sb.call('batch', {
      nativeWindowHandle: 101,
      steps: [
        { action: 'scroll_until', find: { name: 'Missing Row' }, maxScrolls: 5, deltaY: 360 },
      ],
    }));
    assert.equal(scrollModalStop.ok, false);
    assert.equal(scrollModalStop.stopReason, 'dialog');

    // 6F. bridge_wait_dialog: path fence denial + valid save registration + recentArtifacts ref (G1-6)
    const saveOutPath = path.join(allowedDir, 'bridge-exported.txt');
    await writeFile(stateFile, JSON.stringify({
      windows: [
        { nativeWindowHandle: 101, processId: 7701, processName: 'notepad.exe', name: 'Mock Editor', className: 'Notepad' },
        { nativeWindowHandle: 505, processId: 7701, processName: 'notepad.exe', name: 'Save As', className: '#32770', dialogMeta: { kind: 'file_save', ownerHwnd: 101 } },
      ],
      traceControlName: 'Save',
      writeSaveTarget: saveOutPath,
    }), 'utf8');
    await sb.call('list_windows', {});

    // Unsafe executable path denied BEFORE dispatch
    const badBridge = parsePrimary(await sb.call('batch', {
      nativeWindowHandle: 101,
      steps: [
        { action: 'bridge_wait_dialog', arguments: { expectedKind: 'file_save', path: path.join(allowedDir, 'drop.exe'), confirm: true } },
      ],
    }));
    assert.equal(badBridge.ok, false);
    assert.match(badBridge.steps[0].error, /WCU_NATIVE_DIALOG_PATH_DENIED/);

    // Valid safe path succeeds & registers artifact with $artifact: ref
    const okBridge = parsePrimary(await sb.call('batch', {
      nativeWindowHandle: 101,
      steps: [
        { action: 'bridge_wait_dialog', arguments: { expectedKind: 'file_save', path: saveOutPath, confirm: true } },
      ],
    }));
    assert.equal(okBridge.ok, true);
    assert.equal(okBridge.steps[0].pathValidated, true);
    assert.ok(okBridge.steps[0].registeredArtifact?.ref?.startsWith('$artifact:art_'));

    const lwArtifacts = parsePrimary(await sb.call('list_windows', {}));
    assert.ok(Array.isArray(lwArtifacts.recentArtifacts) && lwArtifacts.recentArtifacts.length >= 1);
    assert.equal(lwArtifacts.recentArtifacts[0].ref, `$artifact:${lwArtifacts.recentArtifacts[0].id}`);

    // 6G. Desktop backtrack: safe Escape succeeds, and crossing irreversible Save click is blocked!
    await writeFile(stateFile, JSON.stringify({
      windows: [{ nativeWindowHandle: 101, processId: 7701, processName: 'notepad.exe', name: 'Mock Editor', className: 'Notepad' }],
      traceControlName: 'Save',
    }), 'utf8');
    // Execute an irreversible 'Save' click so state-graph records an irreversible barrier node.
    await sb.call('click', { nativeWindowHandle: 101, elementId: 'uia:rt:btn-save' });
    // Now attempt to backtrack across that irreversible barrier -> BACKTRACK_IRREVERSIBLE_BARRIER!
    const btBlocked = parsePrimary(await sb.call('batch', {
      nativeWindowHandle: 101,
      steps: [
        { action: 'backtrack', backtrack: { steps: 1 } },
      ],
    }));
    assert.equal(btBlocked.ok, false);
    assert.equal(btBlocked.stopReason, 'backtrackBarrier');
    assert.match(btBlocked.steps[0].error, /BACKTRACK_IRREVERSIBLE_BARRIER/);
    assert.equal(btBlocked.steps[0].v7?.dispatch, 'not_sent');
    assert.equal(btBlocked.steps[0].v7?.outcome, 'rejected');

    results.liveMcpSandbox = 'passed';
  } finally {
    await sb.close();
  }

  // Verify lite=12 and lazy=1 invariants live
  const sbLite = await startSandbox({ WCU_TOOL_MODE: 'lite' });
  try {
    const liteListed = (await sbLite.client.request('tools/list', {})).tools;
    assert.equal(liteListed.length, 12);
  } finally {
    await sbLite.close();
  }
  const sbLazy = await startSandbox({ WCU_TOOL_MODE: 'lazy' });
  try {
    const lazyListed = (await sbLazy.client.request('tools/list', {})).tools;
    assert.equal(lazyListed.length, 1);
    assert.equal(lazyListed[0].name, PFX + 'tools');
  } finally {
    await sbLazy.close();
  }
  results.liteAndLazyInvariants = 'passed';
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {});
}

console.log(JSON.stringify({ passed: true, suite: 'v7-w6b-desktop-batch-expect', results }));
