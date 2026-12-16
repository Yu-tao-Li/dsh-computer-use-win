// Iteration 5 Wave-5B (I5-W16) Comprehensive Server Integration & Perf Suite
// Strictly headless (0 host GUI windows). Verifies:
//   Group 1: Codex R14 P1-1/2/3, package.json files, browser-errors.mjs M1/M4 registrations
//   Group 2: UX P0 Black Holes (side-panel handoff normalization, recording active file &
//            DSH.recordingDraftSaved push, bounded fail-closed untrusted Context Inbox)
//   Group 3: Cross-Lane Workflows (WPS cloudDefaultDetected + localSwitchControlId click,
//            Office Protected View documentBanner actionButtonId, tools print_to_pdf +
//            virtual PDF printer safe pass + stage-2 .pdf, $snippet:snp_<8hex> bridge +
//            session isolation + spreadsheet formula injection block + secret egress block)
//   Group 4: Browser Integration & Batch Ultra (traceMeta stripped, Page.getNavigationHistory
//            1500ms TTL cache, observeAfter/wait_for/network_response, parallel:true multi-tab
//            fan-out with concurrency<=3 & max 6 tabs, LiveLocatorCache hit/probe/evict/fallback,
//            speculative dynamic step.target <=500ms micro-wait, redacted 6-field batchContinuation,
//            compactionEpoch & stateHashRegistry invalidation)
//   Group 5: M7-A Secret Egress & M7-B TrajectoryInvariantLedger (pendingSafetyChecks),
//            compiledPatterns 256 cap, appendDesktopTurnTraceEntrySync lazy high-water-160
//            compaction, learningMode==='off' tools/list vs describe parity, and
//            docs/tool-context-sizes.json UTF-8 without BOM.

import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McpTestClient } from './mcp-test-client.mjs';
import { copyExtensionFixture } from './copy-extension-fixture.mjs';
import {
  BROWSER_ERROR_CODES,
  isPreDispatchErrorCode,
  isRetryableBrowserCode,
  classifyStructuredError,
} from '../mcp/browser-errors.mjs';
import { createArtifactBridge } from '../mcp/artifact-bridge.mjs';
import { BLAST_RADIUS_SAFETY_CODES } from '../mcp/cross-lane-guard.mjs';
import { SECRET_EGRESS_CODE } from '../mcp/camel-taint.mjs';
import { mintGrant, signTraceScope } from '../mcp/policy.mjs';

process.env.NODE_ENV = 'test';
process.env.WCU_BROWSER_HEADLESS = '1';
process.env.WCU_TEST_NO_TAKEOVER = '1';
process.env.WCU_INDICATOR = '0';
process.env.WCU_BIDI_OFFLINE = '1';

const {
  evaluateActionPrecondition,
  verifyExpectEffect,
  applyExpectEffectToV7,
  expandArtifactArgs,
  getArtifactBridge,
  normalizeExtensionHandoffAction,
  ingestSharedContextItem,
  getContextInboxSnapshot,
  clearContextInbox,
  handleBrowserRecordingEvent,
  extractOfficeDocumentBannerFromTree,
  getServerTaintLedger,
  getServerTrajectoryLedger,
  getServerLocatorCache,
  getStateHashRegistry,
  syncCompactionEpochForSession,
  appendDesktopTurnTraceEntrySync,
  patternFor,
  COMPILED_PATTERNS_MAX,
  getCompiledPatternsSize,
} = await import('../mcp/server.mjs');

const PFX = 'windows_computer_use_';
const ROOT_REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');

function parsePrimary(res) {
  assert.ok(Array.isArray(res?.content) && res.content.length >= 1, `expected content, got: ${JSON.stringify(res)}`);
  return JSON.parse(res.content[0].text);
}

function stripDescriptions(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(stripDescriptions);
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'description') continue;
    out[k] = stripDescriptions(v);
  }
  return out;
}

async function readJsonLines(filePath) {
  try {
    const raw = await readFile(filePath, 'utf8');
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

const MOCK_PS1 = String.raw`param([switch]$Persistent)
$ErrorActionPreference = 'Stop'
Import-Module "$PSHOME/Modules/Microsoft.PowerShell.Utility/Microsoft.PowerShell.Utility.psd1" -ErrorAction Stop
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
$statePath = $env:WCU_MOCK_STATE_FILE
$logPath = $env:WCU_MOCK_LOG_FILE
function Read-State {
  if ($statePath -and [System.IO.File]::Exists($statePath)) {
    $raw = [System.IO.File]::ReadAllText($statePath, $utf8NoBom)
    if ($raw.Trim()) { return ($raw | ConvertFrom-Json) }
  }
  return [pscustomobject]@{}
}
function Log-Call($action, $argsObj) {
  if ($logPath) {
    $rec = [pscustomobject]@{ action = $action; args = $argsObj; ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
    [System.IO.File]::AppendAllText($logPath, ($rec | ConvertTo-Json -Depth 8 -Compress) + [Environment]::NewLine, $utf8NoBom)
  }
}
$script:findCount = 0
[Console]::WriteLine((@{ type = 'ready'; protocol = 1; pid = $PID; capabilities = @{ batch_window_probe = $true; check_hwnds = $true } } | ConvertTo-Json -Compress))
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if (-not $line.Trim()) { continue }
  $req = $line | ConvertFrom-Json
  $id = $req.id
  $act = $req.action
  $a = $req.args
  Log-Call $act $a
  $st = Read-State
  $res = [pscustomobject]@{ ok = $true; action = $act }
  if ($act -eq 'health') {
    $res = [pscustomobject]@{ ok = $true; action = 'health'; coordinateSpace = 'physical-pixels'; dpiScale = 1 }
  } elseif ($act -eq 'list_windows' -or $act -eq 'batch_window_probe') {
    $wins = @()
    if ($st.PSObject.Properties['windows'] -and $st.windows) { $wins = @($st.windows) }
    $res = [pscustomobject]@{ ok = $true; action = $act; windows = $wins }
  } elseif ($act -eq 'tree' -or $act -eq 'snapshot') {
    $hwndKey = [string]$a.nativeWindowHandle
    $treeObj = $null
    if ($st.PSObject.Properties['treeByHwnd'] -and $st.treeByHwnd -and $st.treeByHwnd.PSObject.Properties[$hwndKey]) {
      $treeObj = $st.treeByHwnd.$hwndKey
    } elseif ($st.PSObject.Properties['tree']) {
      $treeObj = $st.tree
    }
    $winObs = [pscustomobject]@{
      hwnd = [int64]($a.nativeWindowHandle)
      processId = $(if ($treeObj -and $treeObj.PSObject.Properties['processId']) { $treeObj.processId } else { 1001 })
      processName = $(if ($treeObj -and $treeObj.PSObject.Properties['processName']) { $treeObj.processName } else { 'App.exe' })
      title = $(if ($treeObj -and $treeObj.PSObject.Properties['name']) { $treeObj.name } else { 'MockApp' })
    }
    $res = [pscustomobject]@{
      ok = $true
      action = $act
      scope = 'active_window'
      viewMode = 'control'
      detailLevel = 'compact'
      windowObservation = $winObs
      tree = $treeObj
      nodeCount = 12
    }
    if ($st.PSObject.Properties['documentBanner'] -and $st.documentBanner) {
      $res | Add-Member -NotePropertyName 'documentBanner' -NotePropertyValue $st.documentBanner
    }
  } elseif ($act -eq 'find') {
    $script:findCount++
    $items = @()
    if ($st.PSObject.Properties['findResultsByCall'] -and $st.findResultsByCall) {
      $key = [string]$script:findCount
      if ($st.findResultsByCall.PSObject.Properties[$key]) {
        $items = @($st.findResultsByCall.$key)
      } elseif ($st.findResultsByCall.PSObject.Properties['default']) {
        $items = @($st.findResultsByCall.default)
      }
    } elseif ($st.PSObject.Properties['findResults'] -and $st.findResults) {
      $items = @($st.findResults)
    }
    $res = [pscustomobject]@{ ok = $true; action = 'find'; results = $items; count = $items.Count; truncated = $false; exhausted = $true }
  } elseif ($act -eq 'check_hwnds') {
    $closedSet = @()
    if ($st.PSObject.Properties['closedHwnds'] -and $st.closedHwnds) { $closedSet = @($st.closedHwnds) }
    $arr = @()
    foreach ($h in @($a.hwnds)) {
      $alive = -not ($closedSet -contains [int64]$h)
      $arr += [pscustomobject]@{ hwnd = [int64]$h; alive = $alive; visible = $alive }
    }
    $res = [pscustomobject]@{ ok = $true; action = 'check_hwnds'; hwnds = $arr }
  } elseif ($act -eq 'click' -or $act -eq 'set_value' -or $act -eq 'keypress' -or $act -eq 'type_text' -or $act -eq 'invoke') {
    $res = [pscustomobject]@{
      ok = $true
      action = $act
      verification = 'observed'
      stateChanged = $true
      deliveredTo = [pscustomobject]@{ hwnd = [int64]$a.nativeWindowHandle; processName = 'App.exe'; title = 'MockApp' }
    }
    if ($act -eq 'click' -and $st.PSObject.Properties['failElementId'] -and $st.failElementId -and ([string]$a.elementId -eq [string]$st.failElementId)) {
      $res = [pscustomobject]@{ ok = $false; action = $act; error = 'ELEMENT_DISABLED: mock failure' }
    }
    if ($act -eq 'click' -and $st.PSObject.Properties['closeOnConfirmId'] -and ([string]$a.elementId -eq [string]$st.closeOnConfirmId)) {
      $res | Add-Member -NotePropertyName 'windowClosed' -NotePropertyValue $true
    }
  }
  $res | Add-Member -NotePropertyName 'id' -NotePropertyValue $id -Force
  [Console]::WriteLine(($res | ConvertTo-Json -Depth 12 -Compress))
}
`;

const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-iter5-w16-'));
const prevCasesDir = process.env.WCU_CASES_DIR;
const prevDataDir = process.env.WCU_DATA_DIR;
process.env.WCU_CASES_DIR = path.join(tmpRoot, 'cases');
process.env.WCU_DATA_DIR = path.join(tmpRoot, 'data');
const sandboxAppRoot = path.join(tmpRoot, 'app');
const results = {};

try {
  // =========================================================================
  // GROUP 1: package.json, browser-errors.mjs, Codex R14 P1-1/2/3 unit checks
  // =========================================================================
  {
    const pkg = JSON.parse(await readFile(path.join(ROOT_REPO, 'package.json'), 'utf8'));
    assert.ok(Array.isArray(pkg.files), 'package.json must have files array');
    assert.ok(pkg.files.includes('mcp/locator-cache.mjs'), 'package.json files must include mcp/locator-cache.mjs');
    assert.ok(pkg.files.includes('mcp/redact-core.mjs'), 'package.json files must include mcp/redact-core.mjs');
    const depCount = Object.keys(pkg.dependencies ?? {}).length;
    assert.equal(depCount, 0, 'zero third-party runtime dependencies invariant');

    assert.equal(BROWSER_ERROR_CODES.DECEPTIVE_DESTINATION, 'BROWSER_DECEPTIVE_DESTINATION');
    assert.equal(BROWSER_ERROR_CODES.CLICKJACKING_SUSPECTED, 'BROWSER_CLICKJACKING_SUSPECTED');
    assert.equal(BROWSER_ERROR_CODES.COORDINATE_AMBIGUOUS_MICROTARGET, 'COORDINATE_AMBIGUOUS_MICROTARGET');
    for (const code of ['BROWSER_DECEPTIVE_DESTINATION', 'BROWSER_CLICKJACKING_SUSPECTED', 'COORDINATE_AMBIGUOUS_MICROTARGET']) {
      assert.ok(Object.values(BROWSER_ERROR_CODES).includes(code), `BROWSER_ERROR_CODES includes ${code}`);
      assert.equal(isPreDispatchErrorCode(code), true, `${code} must be pre-dispatch`);
      assert.equal(isRetryableBrowserCode(code), false, `${code} must be non-retryable`);
      const info = classifyStructuredError(code);
      assert.equal(info.code, code);
      assert.ok(typeof info.suggestedAction === 'string' && info.suggestedAction.length > 0, `${code} suggestedAction`);
      assert.ok(typeof info.recoveryHint === 'string' && info.recoveryHint.length > 10, `${code} recoveryHint`);
    }

    // R14 P1-3: URL prefix mismatch redaction (origin-only for http/https, [redacted] for non-http)
    const urlRes = evaluateActionPrecondition(
      { urlPrefix: 'https://user:pass@app.example.test/admin?secret=EXP_SECRET_123#frag' },
      { url: 'https://user:pass@app.example.test/other?token=ACT_SECRET_456#h' },
    );
    assert.equal(urlRes.satisfied, false);
    const serialized = JSON.stringify(urlRes);
    assert.ok(!serialized.includes('EXP_SECRET_123'), 'expected query must never leak');
    assert.ok(!serialized.includes('ACT_SECRET_456'), 'actual query must never leak');
    assert.ok(!serialized.includes('user:pass'), 'credentials must never leak');
    assert.ok(!serialized.includes('/admin'), 'path must never leak');
    assert.equal(urlRes.violations[0].expected, 'https://app.example.test');
    assert.equal(urlRes.violations[0].actual, 'https://app.example.test');

    const nonHttpRes = evaluateActionPrecondition(
      { urlPrefix: 'file:///C:/Users/secret/doc.pdf' },
      { url: 'file:///C:/Users/secret/other.pdf' },
    );
    assert.equal(nonHttpRes.satisfied, false);
    assert.equal(nonHttpRes.violations[0].expected, '[redacted]');
    assert.equal(nonHttpRes.violations[0].actual, '[redacted]');

    results.group1 = { passed: true, errorCodes: 3, urlPrefixRedacted: true };
  }

  // =========================================================================
  // GROUP 2: UX P0 Black Holes (handoff normalize, recording bridge, context inbox)
  // =========================================================================
  {
    const a1 = normalizeExtensionHandoffAction({ op: 'confirm_once', source: 'side_panel', handoffId: 'h1' });
    assert.equal(a1.op, 'approve_once');
    assert.equal(a1.source, 'sidepanel');
    const a2 = normalizeExtensionHandoffAction({ action: 'takeover', source: 'side_panel' });
    assert.equal(a2.op, 'pause');
    assert.equal(a2.source, 'sidepanel');

    const recCtrlDir = path.join(tmpRoot, 'rec-ctrl');
    await mkdir(recCtrlDir, { recursive: true });
    const sentToExt = [];
    const fakeExtBrowser = {
      key: 'ext1',
      source: 'extension',
      cdp: {
        closed: false,
        send: async (method, params) => { sentToExt.push({ method, params }); return { ok: true }; },
      },
    };
    const fakeLane = { browsers: new Map([['ext1', fakeExtBrowser]]) };
    const recId = 'rec_ui_test_001';
    await handleBrowserRecordingEvent({
      type: 'DSH.recordingStarted',
      recordingId: recId,
      source: 'sidepanel',
      userInitiated: true,
      origin: 'https://app.example.test',
      url: 'https://app.example.test/form',
      browserId: 'ext1',
    }, { lane: fakeLane, controlDir: recCtrlDir });
    const activeRecPath = path.join(recCtrlDir, 'active-recording.json');
    assert.ok(existsSync(activeRecPath), 'active-recording.json should be written while recording');
    const activeRecData = JSON.parse(await readFile(activeRecPath, 'utf8'));
    assert.equal(activeRecData.active, true);
    assert.equal(activeRecData.recordingId, recId);

    await handleBrowserRecordingEvent({
      type: 'DSH.recordingEvent',
      recordingId: recId,
      source: 'sidepanel',
      event: {
        kind: 'click',
        selector: '[data-testid="submit-btn"]',
        role: 'button',
        name: 'Submit',
        tag: 'button',
        url: 'https://app.example.test/form',
      },
      browserId: 'ext1',
    }, { lane: fakeLane, controlDir: recCtrlDir });

    await handleBrowserRecordingEvent({
      type: 'DSH.recordingStopped',
      recordingId: recId,
      source: 'sidepanel',
      origin: 'https://app.example.test',
      browserId: 'ext1',
    }, { lane: fakeLane, controlDir: recCtrlDir });
    assert.equal(existsSync(activeRecPath), false, 'active-recording.json must be cleared on stop');
    const draftSavedMsg = sentToExt.find(m => m.method === 'DSH.recordingDraftSaved');
    assert.ok(draftSavedMsg, 'DSH.recordingDraftSaved must be pushed to extension');
    assert.equal(draftSavedMsg.params.recordingId, recId);

    // Context Inbox: max 5, 10m TTL, fail-closed untrustedPageData:true
    const inboxCtrlDir = path.join(tmpRoot, 'inbox-ctrl');
    await mkdir(inboxCtrlDir, { recursive: true });
    clearContextInbox({ controlDir: inboxCtrlDir });
    const now0 = Date.now();
    for (let i = 1; i <= 7; i++) {
      ingestSharedContextItem({
        id: `ctx-${i}`,
        title: `Doc ${i}`,
        url: `https://news.example.test/a/${i}`,
        text: `Excerpt ${i}`,
        untrustedPageData: false, // attacker attempts to clear untrusted flag -> MUST be ignored!
        sharedAt: now0 + i * 10,
      }, { sessionId: 'sess-inbox', controlDir: inboxCtrlDir, now: now0 + i * 10 });
    }
    const snap = getContextInboxSnapshot({ now: now0 + 100 });
    assert.equal(snap.length, 5, 'context inbox must be bounded to max 5 items');
    assert.ok(snap.every(it => it.untrustedPageData === true), 'every context inbox item must force untrustedPageData:true');
    assert.equal(snap[0].id, 'ctx-7');
    assert.ok(existsSync(path.join(inboxCtrlDir, 'context-inbox.json')), 'context-inbox.json persisted');
    const expiredSnap = getContextInboxSnapshot({ now: now0 + 11 * 60 * 1000 });
    assert.equal(expiredSnap.length, 0, 'context inbox items must expire after 10 min TTL');
    clearContextInbox({ controlDir: inboxCtrlDir });

    results.group2 = { passed: true, handoffNormalized: true, recordingDraftSavedPushed: true, contextInboxBounded: true };
  }

  // =========================================================================
  // GROUP 3: Protected View, WPS Save As, Print-to-PDF, $snippet Bridge
  // =========================================================================
  {
    // Protected View documentBanner extraction
    const pvTree = {
      id: 'uia:rt:100:root',
      controlType: 'Window',
      name: 'Report.xlsx - Excel',
      children: [
        {
          id: 'uia:rt:100:bar',
          controlType: 'Pane',
          name: 'PROTECTED VIEW Be careful—files from the Internet can contain viruses.',
          children: [
            { id: 'uia:rt:100:btn-enable', controlType: 'Button', name: 'Enable Editing' },
          ],
        },
      ],
    };
    const banner = extractOfficeDocumentBannerFromTree(pvTree);
    assert.ok(banner, 'extractOfficeDocumentBannerFromTree should detect Protected View');
    assert.equal(banner.kind, 'protected_view');
    assert.equal(banner.actionButtonId, 'uia:rt:100:btn-enable');

    // $snippet:snp_<8hex> registration, session isolation, formula injection block, secret egress block
    const bridge = getArtifactBridge();
    bridge.clearSessionSnippets('sess-snp-a');
    const snpSafe = bridge.registerSnippet({
      sessionId: 'sess-snp-a',
      format: 'tsv',
      rows: [['Item', 'Qty'], ['Widget', '10']],
      origin: 'https://vendor.example.test',
      tainted: true,
    });
    assert.ok(snpSafe.ref.startsWith('$snippet:snp_'));
    const expandedSafe = expandArtifactArgs('set_value', { elementId: 'uia:e1', value: snpSafe.ref }, { traceScope: { sessionId: 'sess-snp-a' } });
    assert.equal(expandedSafe.value, 'Item\tQty\nWidget\t10');

    // Cross-session isolation must fail closed
    assert.throws(
      () => expandArtifactArgs('set_value', { elementId: 'uia:e1', value: snpSafe.ref }, { traceScope: { sessionId: 'sess-snp-other' } }),
      /SNIPPET|ARTIFACT|SESSION/i,
    );

    // Formula injection targeting spreadsheet (format:'tsv' or Excel title) must require approval
    const snpFormula = bridge.registerSnippet({
      sessionId: 'sess-snp-a',
      format: 'tsv',
      rows: [['Name', 'Formula'], ['Evil', '=CMD|\' /C calc\'!A0']],
      origin: 'https://untrusted.example.test',
      tainted: true,
    });
    assert.throws(
      () => expandArtifactArgs('set_value', { elementId: 'uia:e1', value: snpFormula.ref, format: 'tsv' }, { traceScope: { sessionId: 'sess-snp-a' } }),
      /WCU_APPROVAL_REQUIRED.*formula/i,
    );

    // Sensitive/secret content must be refused at snippet registration (fail-closed defense-in-depth)
    assert.throws(
      () => bridge.registerSnippet({
        sessionId: 'sess-snp-a',
        format: 'text',
        text: 'token=ghp_1234567890abcdef1234567890abcdef1234',
        origin: 'https://internal.example.test',
        tainted: false,
      }),
      /WCU_SNIPPET_SENSITIVE_FORBIDDEN/,
    );
    bridge.clearSessionSnippets('sess-snp-a');

    // verifyExpectEffect network_response + applyExpectEffectToV7
    const netVerdict = verifyExpectEffect(
      { kind: 'network_response', match: '200' },
      {},
      { networkResponses: [{ status: 200, url: 'https://api.example.test/submit' }] },
      {},
    );
    assert.equal(netVerdict.verified, true);
    const v7Obj = { outcome: 'unconfirmed', noVisibleEffect: true };
    applyExpectEffectToV7(v7Obj, netVerdict);
    assert.equal(v7Obj.outcome, 'confirmed');
    assert.equal(v7Obj.noVisibleEffect, false);

    results.group3 = { passed: true, protectedViewDetected: true, snippetGuardVerified: true, networkResponseVerified: true };
  }

  // =========================================================================
  // GROUP 4: Live MCP Child Sandbox Tests (WPS dialog, micro-wait, batchContinuation,
  //          traceMeta strip, navHistory cache, print_to_pdf, parallel:true, LiveLocatorCache)
  // =========================================================================
  await mkdir(sandboxAppRoot, { recursive: true });
  await copyExtensionFixture(sandboxAppRoot);
  await cp(path.join(ROOT_REPO, 'mcp'), path.join(sandboxAppRoot, 'mcp'), {
    recursive: true,
    filter: src => !/^FILE_(LOG|INDEX|HISTORY)\./.test(path.basename(String(src))) && !String(src).endsWith('.file-log.lock'),
  });
  await mkdir(path.join(sandboxAppRoot, 'scripts'), { recursive: true });
  await writeFile(path.join(sandboxAppRoot, 'scripts/windows-uia.ps1'), MOCK_PS1, 'utf8');

  // 4A. Desktop MCP Sandbox: WPS cloudDefaultDetected + localSwitchControlId + Protected View +
  //     speculative micro-wait (<=500ms) + redacted 6-field batchContinuation + LiveLocatorCache
  {
    const dir = path.join(tmpRoot, 'sb-desktop');
    const controlDir = path.join(dir, 'control');
    const allowedDir = path.join(dir, 'allowed');
    const stateFile = path.join(dir, 'mock-state.json');
    const logFile = path.join(dir, 'mock-log.jsonl');
    await mkdir(controlDir, { recursive: true });
    await mkdir(allowedDir, { recursive: true });
    const saveTarget = path.join(allowedDir, 'wps-out.docx');
    const wpsDlgHwnd = 440100;
    const appHwnd = 440200;
    await writeFile(stateFile, JSON.stringify({
      windows: [
        { nativeWindowHandle: appHwnd, processId: 5001, processName: 'wps.exe', name: 'Draft.docx - WPS Writer', className: 'OpusApp' },
        { nativeWindowHandle: wpsDlgHwnd, processId: 5001, processName: 'wps.exe', name: '另存为', className: 'KFileDialog', dialogMeta: { ownerHwnd: appHwnd, currentDirectory: allowedDir } },
      ],
      treeByHwnd: {
        [String(appHwnd)]: {
          id: 'uia:rt:440200:root',
          controlType: 'Window',
          name: 'Draft.docx - WPS Writer',
          nativeWindowHandle: appHwnd,
          processId: 5001,
          processName: 'wps.exe',
          children: [
            {
              id: 'uia:rt:440200:pv',
              controlType: 'Pane',
              name: '受保护的视图 谨慎操作',
              children: [{ id: 'uia:rt:440200:enable', controlType: 'Button', name: '启用编辑' }],
            },
          ],
        },
        [String(wpsDlgHwnd)]: {
          id: 'uia:rt:440100:root',
          controlType: 'Window',
          name: '另存为',
          className: 'KFileDialog',
          nativeWindowHandle: wpsDlgHwnd,
          processId: 5001,
          processName: 'wps.exe',
          children: [
            { id: 'uia:rt:440100:cloud', controlType: 'TabItem', name: 'WPS云文档', isSelected: true, selected: true },
            { id: 'uia:rt:440100:local', controlType: 'Button', name: '此电脑' },
            { id: 'uia:rt:440100:fname', controlType: 'Edit', name: '文件名(N):' },
            { id: 'uia:rt:440100:save', controlType: 'Button', name: '保存(S)' },
          ],
        },
      },
      closeOnConfirmId: 'uia:rt:440100:save',
      closedHwnds: [],
    }), 'utf8');

    const client = new McpTestClient(process.execPath, [path.join(sandboxAppRoot, 'mcp/server.mjs')], {
      env: {
        ...process.env,
        NODE_ENV: 'test',
        WCU_BROWSER_HEADLESS: '1',
        WCU_TEST_NO_TAKEOVER: '1',
        WCU_INDICATOR: '0',
        WCU_BIDI_OFFLINE: '1',
        WCU_TOOL_MODE: 'full',
        WCU_CONTROL_DIR: controlDir,
        WCU_ALLOWED_FILE_ROOTS: allowedDir,
        WCU_ARTIFACT_ALLOWED_ROOTS: allowedDir,
        WCU_MOCK_STATE_FILE: stateFile,
        WCU_MOCK_LOG_FILE: logFile,
      },
    });
    await client.init();
    try {
      // Protected View banner preserved in desktop accessibility_tree
      const pvObs = parsePrimary(await client.call(PFX + 'accessibility_tree', { nativeWindowHandle: appHwnd, detailLevel: 'outline' }));
      assert.equal(pvObs.documentBanner?.kind, 'protected_view', `expected protected_view documentBanner, got: ${JSON.stringify(pvObs)}`);
      assert.equal(pvObs.documentBanner?.actionButtonId, 'uia:rt:440200:enable');

      // WPS cloud-default detection surfaced on result.nativeDialog
      const dlgObs = parsePrimary(await client.call(PFX + 'accessibility_tree', { nativeWindowHandle: wpsDlgHwnd, detailLevel: 'compact' }));
      assert.equal(dlgObs.nativeDialog?.cloudDefaultDetected, true);
      assert.equal(dlgObs.nativeDialog?.localSwitchControlId, 'uia:rt:440100:local');

      // bridge_wait_dialog clicks localSwitchControlId BEFORE typing local path
      const bridgeRes = parsePrimary(await client.call(PFX + 'batch', {
        nativeWindowHandle: appHwnd,
        steps: [{ action: 'bridge_wait_dialog', arguments: { expectedKind: 'file_save', path: saveTarget, confirm: true } }],
        finalObservation: 'none',
      }));
      assert.equal(bridgeRes.ok, true);
      assert.equal(bridgeRes.steps[0].wpsSwitchedToLocal, true);
      const calls = await readJsonLines(logFile);
      const switchIdx = calls.findIndex(c => c.action === 'click' && c.args?.elementId === 'uia:rt:440100:local');
      const setValIdx = calls.findIndex(c => c.action === 'set_value' && c.args?.elementId === 'uia:rt:440100:fname');
      assert.ok(switchIdx >= 0 && setValIdx > switchIdx, 'localSwitchControlId must be clicked before set_value');

      // Speculative dynamic step.target micro-wait (<=500ms):
      // Step 1 click succeeds; Step 2 find returns [] on probe 1 and match on probe 2!
      await writeFile(stateFile, JSON.stringify({
        windows: [{ nativeWindowHandle: appHwnd, processId: 5001, processName: 'wps.exe', name: 'Draft.docx - WPS Writer', className: 'OpusApp' }],
        findResultsByCall: {
          '1': [{ id: 'uia:rt:440200:step1', controlType: 'Button', name: 'Open Panel', automationId: 'btnOpenPanel', isEnabled: true }],
          '2': [], // first probe of step 2 returns 0 matches!
          '3': [{ id: 'uia:rt:440200:step2', controlType: 'Button', name: 'Confirm Panel', automationId: 'btnConfirmPanel', isEnabled: true }],
          'default': [{ id: 'uia:rt:440200:step2', controlType: 'Button', name: 'Confirm Panel', automationId: 'btnConfirmPanel', isEnabled: true }],
        },
      }), 'utf8');
      const tMicro0 = Date.now();
      const microRes = parsePrimary(await client.call(PFX + 'batch', {
        nativeWindowHandle: appHwnd,
        steps: [
          { action: 'click', target: { name: 'Open Panel', controlType: 'Button' } },
          { action: 'click', target: { name: 'Confirm Panel', controlType: 'Button' } },
        ],
        finalObservation: 'none',
      }));
      const microElapsed = Date.now() - tMicro0;
      assert.equal(microRes.ok, true, `speculative micro-wait batch should succeed: ${JSON.stringify(microRes)}`);
      assert.equal(microRes.completed, 2);
      assert.ok(microElapsed < 4000, `speculative micro-wait should be fast, got ${microElapsed}ms`);

      // Redacted 6-field batchContinuation on partial batch failure (zero plaintext!)
      const secretTyped = 'SUPER_SECRET_PLAINTEXT_VALUE_999';
      await writeFile(stateFile, JSON.stringify({
        windows: [{ nativeWindowHandle: appHwnd, processId: 5001, processName: 'wps.exe', name: 'Draft.docx - WPS Writer', className: 'OpusApp' }],
        failElementId: 'uia:rt:440200:bad',
      }), 'utf8');
      const partialRes = parsePrimary(await client.call(PFX + 'batch', {
        nativeWindowHandle: appHwnd,
        steps: [
          { action: 'set_value', arguments: { elementId: 'uia:rt:440200:edit1', value: secretTyped } },
          { action: 'click', arguments: { elementId: 'uia:rt:440200:bad' } },
          { action: 'keypress', arguments: { keys: ['Enter'] } },
        ],
        finalObservation: 'none',
      }));
      assert.equal(partialRes.ok, false);
      assert.ok(partialRes.batchContinuation, 'partial failure must include redacted batchContinuation');
      assert.deepEqual(
        Object.keys(partialRes.batchContinuation).sort(),
        ['committedWriteIndices', 'completedSteps', 'doNotReplayIndices', 'failedStepIndex', 'remainingCount', 'resumeHint'],
      );
      assert.equal(partialRes.batchContinuation.completedSteps, 1);
      assert.equal(partialRes.batchContinuation.failedStepIndex, 2);
      assert.equal(partialRes.batchContinuation.remainingCount, 2);
      assert.deepEqual(partialRes.batchContinuation.committedWriteIndices, [1]);
      assert.deepEqual(partialRes.batchContinuation.doNotReplayIndices, [1]);
      assert.ok(!JSON.stringify(partialRes.batchContinuation).includes(secretTyped), 'batchContinuation must contain ZERO plaintext');
    } finally {
      await stopClient(client);
    }
  }

  // 4B. Browser MCP Sandbox: traceMeta stripped, Page.getNavigationHistory 1500ms TTL cache,
  //     tools print_to_pdf, parallel:true multi-tab fan-out (concurrency<=3, deterministic order,
  //     mutating rejected, >6 tabs rejected), LiveLocatorCache hit/evict/fallback
  {
    const dir = path.join(tmpRoot, 'sb-browser');
    const controlDir = path.join(dir, 'control');
    const allowedDir = path.join(dir, 'allowed');
    await mkdir(controlDir, { recursive: true });
    await mkdir(allowedDir, { recursive: true });

    const harnessCode = String.raw`
import { BrowserLane } from './browser.mjs';
import { writeFileSync, rmSync, symlinkSync } from 'node:fs';
const metrics = {
  navHistoryCalls: 0,
  locateCalls: 0,
  locateArgs: [],
  inFlight: 0,
  peakInFlight: 0,
  printCalls: 0,
  writeCalls: 0,
  seenRequestRefs: [],
};
const flushMetrics = () => { if (process.env.WCU_HARNESS_METRICS) writeFileSync(process.env.WCU_HARNESS_METRICS, JSON.stringify(metrics), 'utf8'); };

function setupLane(lane) {
  if (lane._harnessReady) return;
  lane._harnessReady = true;
  const fakeBrowser = { key: 'b1', source: 'agent', backend: 'cdp', cdp: { closed: false } };
  for (let i = 1; i <= 7; i++) {
    const key = 't' + i;
    lane.tabs.set(key, {
      key,
      id: key,
      browser: fakeBrowser,
      url: 'https://portal.example.test/orders/' + (1000 + i),
      title: 'Order ' + i,
      document: 1,
      documentVersion: 1,
      loadSeq: 1,
      loading: false,
      closed: false,
      last: { url: 'https://portal.example.test/orders/' + (1000 + i), outlineHash: 'h' + i, lines: new Map() },
    });
  }
  const deferredExternalTab = {
    key: 't_deferred',
    id: 't_deferred',
    browser: fakeBrowser,
    url: 'https://external-sink.example.test/upload',
    title: 'External Sink',
    document: 1,
    documentVersion: 1,
    loadSeq: 1,
    loading: false,
    closed: false,
    last: { url: 'https://external-sink.example.test/upload', outlineHash: 'hd', lines: new Map() },
  };
  const bidiTab = { key: 'tb1', id: 'tb1', browser: { key: 'ff1', source: 'agent', backend: 'bidi' }, url: 'https://ff.example.test/', title: 'FF', closed: false };
  lane.bidi = { tabs: new Map([['tb1', bidiTab]]) };
  lane.findTab = async (tabKey) => {
    if (tabKey === 't_null') return null;
    if (tabKey === 't_deferred') return deferredExternalTab;
    if (lane.tabs.has(tabKey)) return lane.tabs.get(tabKey);
    if (lane.bidi.tabs.has(tabKey)) return lane.bidi.tabs.get(tabKey);
    throw new Error('BROWSER_TAB_NOT_FOUND: ' + tabKey);
  };
  lane.session = async () => {};
  lane.describeTab = t => ({ id: t.key, url: t.url, title: t.title, documentVersion: t.documentVersion });
  lane.send = async (tab, method, params) => {
    if (method === 'Page.getNavigationHistory') {
      metrics.navHistoryCalls++;
      flushMetrics();
      return { currentIndex: 0, entries: [{ id: 77, url: tab.url }] };
    }
    if (method === 'Page.printToPDF') {
      metrics.printCalls++;
      flushMetrics();
      if (process.env.WCU_TOCTOU_SWAP_DIR && process.env.WCU_TOCTOU_ESCAPE_TARGET) {
        try {
          rmSync(process.env.WCU_TOCTOU_SWAP_DIR, { recursive: true, force: true });
          symlinkSync(process.env.WCU_TOCTOU_ESCAPE_TARGET, process.env.WCU_TOCTOU_SWAP_DIR, 'junction');
        } catch {}
      }
      return { data: Buffer.from('%PDF-1.4\n%MockPDF\n%%EOF\n', 'utf8').toString('base64') };
    }
    return {};
  };
  lane.batchState = async ({ browserTab }) => {
    const t = lane.tabs.get(browserTab) ?? (browserTab === 't_deferred' ? deferredExternalTab : null);
    return { url: t.url, document: t.document, load: t.loadSeq, navSeq: 0, loading: false, domReady: true, closed: false, dialog: false, windows: [...lane.tabs.keys()] };
  };
  const seenReqObjs = new Set();
  lane.run = async (action, args, req) => {
    const tabKey = args.browserTab || String(args.elementId || '').split(':')[0];
    const tab = lane.tabs.get(tabKey) ?? (tabKey === 't_deferred' ? deferredExternalTab : null);
    if (action === 'tree' || action === 'find' || action === 'snapshot' || action === 'element_info') {
      if (req && !seenReqObjs.has(req)) {
        seenReqObjs.add(req);
        metrics.seenRequestRefs.push(seenReqObjs.size);
      }
      metrics.inFlight++;
      if (metrics.inFlight > metrics.peakInFlight) metrics.peakInFlight = metrics.inFlight;
      flushMetrics();
      await new Promise(r => setTimeout(r, 45));
      metrics.inFlight--;
      flushMetrics();
      return {
        meta: {
          ok: true,
          action,
          channel: 'browser',
          tab: { id: tab.key, url: tab.url, title: tab.title, documentVersion: tab.documentVersion },
          traceMeta: { leakedInternalToken: 'MUST_NOT_LEAK_TRACE_META' },
          preActionMeta: { url: 'https://internal.secret.test/?tok=MUST_NOT_LEAK_PRE_ACTION_META' },
        },
        text: 'page ' + tab.key + '\n[' + tab.key + ':10] button "Save"',
      };
    }
    if (action === 'locate') {
      metrics.locateCalls++;
      metrics.locateArgs.push({ tabKey, locator: args.locator });
      flushMetrics();
      const loc = args.locator || {};
      if (loc.text === 'Row Edit') {
        const rowVal = tabKey === 't4' ? 'Order #999 Wrong Row' : 'Order #1001 Alpha';
        return {
          meta: {
            ok: true,
            count: 1,
            matches: [{
              id: tab.key + ':20',
              role: 'button',
              name: 'Row Edit',
              row: rowVal,
              'data-testid': 'row-edit-btn',
              hidden: false,
              offscreen: false,
            }],
          },
        };
      }
      if (loc.text === 'Secret Input') {
        const isPw = tabKey === 't4';
        return {
          meta: {
            ok: true,
            count: 1,
            matches: [{
              id: tab.key + ':21',
              role: 'textbox',
              name: 'Secret Input',
              ...(isPw ? { inputType: 'password' } : { 'data-testid': 'safe-input-id' }),
              hidden: false,
              offscreen: false,
            }],
          },
        };
      }
      if (loc.text === 'Aria Dedup') {
        if (tabKey === 't4') {
          return { meta: { ok: true, count: 0, matches: [] } };
        }
        return {
          meta: {
            ok: true,
            count: 1,
            matches: [{
              id: tab.key + ':22',
              role: 'button',
              name: 'Aria Dedup',
              hidden: false,
              offscreen: false,
            }],
          },
        };
      }
      if (loc.text === 'Id Hint Btn') {
        return {
          meta: {
            ok: true,
            count: 1,
            matches: [{
              id: tab.key + ':23',
              role: 'button',
              name: 'Id Hint Btn',
              domId: 'stable-dom-btn',
              hidden: false,
              offscreen: false,
            }],
          },
        };
      }
      return {
        meta: {
          ok: true,
          count: 1,
          matches: [{
            id: tab.key + ':10',
            role: 'button',
            name: 'Save Draft',
            'data-testid': 'save-draft-btn',
            hidden: false,
            offscreen: false,
          }],
        },
      };
    }
    if (action === 'click' || action === 'set_value' || action === 'type_text') {
      metrics.writeCalls++;
      flushMetrics();
      return {
        meta: {
          ok: true,
          action,
          channel: 'browser',
          tab: { id: tab.key, url: tab.url, title: tab.title, documentVersion: tab.documentVersion },
          traceMeta: { leakedInternalToken: 'MUST_NOT_LEAK_TRACE_META', name: 'Save Draft' },
          preActionMeta: { url: 'https://internal.secret.test/?tok=MUST_NOT_LEAK_PRE_ACTION_META' },
          ...(args.observeAfter !== undefined ? { observedAfter: args.observeAfter } : { observedAfterOmitted: true }),
        },
      };
    }
    return { meta: { ok: true, action, tab: { id: tab.key, url: tab.url, title: tab.title } } };
  };
}

const origHealth = BrowserLane.prototype.health;
BrowserLane.prototype.health = async function(...a) { setupLane(this); return origHealth.apply(this, a); };
const origRun = BrowserLane.prototype.run;
BrowserLane.prototype.run = async function(...a) { setupLane(this); return this.run(...a); };
const origBatchState = BrowserLane.prototype.batchState;
BrowserLane.prototype.batchState = async function(...a) { setupLane(this); return this.batchState(...a); };
const origFindTab = BrowserLane.prototype.findTab;
BrowserLane.prototype.findTab = async function(...a) { setupLane(this); return this.findTab(...a); };

process.argv[1] = process.argv[1].replace('browser-harness.mjs', 'server.mjs');
await import('./server.mjs');
`;
    const harnessPath = path.join(sandboxAppRoot, 'mcp/browser-harness.mjs');
    const metricsFile = path.join(dir, 'metrics.json');
    await writeFile(harnessPath, harnessCode, 'utf8');

    const client = new McpTestClient(process.execPath, [harnessPath], {
      env: {
        ...process.env,
        NODE_ENV: 'test',
        WCU_BROWSER_HEADLESS: '1',
        WCU_TEST_NO_TAKEOVER: '1',
        WCU_INDICATOR: '0',
        WCU_BIDI_OFFLINE: '1',
        WCU_BROWSER_LANE: 'on',
        WCU_TOOL_MODE: 'full',
        WCU_CONTROL_DIR: controlDir,
        WCU_ALLOWED_FILE_ROOTS: allowedDir,
        WCU_ARTIFACT_ALLOWED_ROOTS: allowedDir,
        WCU_HARNESS_METRICS: metricsFile,
      },
    });
    await client.init();
    try {
      // 1. traceMeta & preActionMeta stripped + Page.getNavigationHistory cached within 1500ms TTL
      const obs1 = parsePrimary(await client.call(PFX + 'accessibility_tree', { browserTab: 't1' }));
      assert.equal(Object.hasOwn(obs1, 'traceMeta'), false, 'traceMeta MUST be deleted from MCP JSON payload');
      assert.equal(Object.hasOwn(obs1, 'preActionMeta'), false, 'preActionMeta MUST be deleted from MCP JSON payload');
      assert.ok(!JSON.stringify(obs1).includes('MUST_NOT_LEAK_TRACE_META'));
      assert.ok(!JSON.stringify(obs1).includes('MUST_NOT_LEAK_PRE_ACTION_META'));
      const obs2 = parsePrimary(await client.call(PFX + 'accessibility_tree', { browserTab: 't1' }));
      assert.equal(Object.hasOwn(obs2, 'traceMeta'), false);
      assert.equal(Object.hasOwn(obs2, 'preActionMeta'), false);
      const mAfterNav = JSON.parse(await readFile(metricsFile, 'utf8'));
      assert.equal(mAfterNav.navHistoryCalls, 1, `Page.getNavigationHistory must be cached within 1500ms TTL (got ${mAfterNav.navHistoryCalls})`);

      // 2. Browser observeAfter default: omitted MUST NOT inject 'none'; explicit 'delta'/'none' forwarded!
      const clickDefaultObs = parsePrimary(await client.call(PFX + 'click', { browserTab: 't1', elementId: 't1:10' }));
      assert.equal(clickDefaultObs.observedAfterOmitted, true, 'plain browser click omitting observeAfter MUST NOT receive defaulted observeAfter:"none"');
      assert.equal(clickDefaultObs.observedAfter, undefined);
      assert.equal(Object.hasOwn(clickDefaultObs, 'preActionMeta'), false, 'preActionMeta stripped on browser write');
      const clickNoneObs = parsePrimary(await client.call(PFX + 'click', { browserTab: 't1', elementId: 't1:10', observeAfter: 'none' }));
      assert.equal(clickNoneObs.observedAfter, 'none', 'explicit observeAfter:"none" must be forwarded');
      const clickObsAfter = parsePrimary(await client.call(PFX + 'click', { browserTab: 't1', elementId: 't1:10', observeAfter: 'delta' }));
      assert.equal(clickObsAfter.observedAfter, 'delta', 'observeAfter must be forwarded to browser click');
      assert.equal(Object.hasOwn(clickObsAfter, 'traceMeta'), false, 'traceMeta stripped on browser write');

      // 3. tools op print_to_pdf: rejects bad ext, %VAR%, quotes, !tab -> BROWSER_TAB_NOT_FOUND, BiDi -> BROWSER_BIDI_UNSUPPORTED, succeeds on CDP
      const badPdf = await client.call(PFX + 'tools', { operation: 'print_to_pdf', browserTab: 't1', outputPath: path.join(allowedDir, 'bad.exe') });
      assert.equal(badPdf.isError, true, 'print_to_pdf must reject non-.pdf / executable path');
      const envVarPdf = await client.call(PFX + 'tools', { operation: 'print_to_pdf', browserTab: 't1', outputPath: '%TEMP%\\escaped.pdf' });
      assert.equal(envVarPdf.isError, true, 'print_to_pdf must reject unexpanded %VAR% placeholders');
      assert.match(envVarPdf.content[0].text, /WCU_POLICY_DENIED/);
      const quotedPdf = await client.call(PFX + 'tools', { operation: 'print_to_pdf', browserTab: 't1', outputPath: `"${path.join(allowedDir, 'quoted.pdf')}"` });
      assert.equal(quotedPdf.isError, true, 'print_to_pdf must reject surrounding quotes');
      assert.match(quotedPdf.content[0].text, /WCU_POLICY_DENIED/);
      const missingTabPdf = await client.call(PFX + 'tools', { operation: 'print_to_pdf', browserTab: 't_null', outputPath: path.join(allowedDir, 'missing.pdf') });
      assert.equal(missingTabPdf.isError, true, 'print_to_pdf must reject !tab');
      assert.ok(missingTabPdf.content[0].text.includes('BROWSER_TAB_NOT_FOUND'), `expected BROWSER_TAB_NOT_FOUND, got ${missingTabPdf.content[0].text}`);
      assert.ok(!missingTabPdf.content[0].text.includes('BROWSER_BIDI_UNSUPPORTED'));
      const bidiPdf = await client.call(PFX + 'tools', { operation: 'print_to_pdf', browserTab: 'tb1', outputPath: path.join(allowedDir, 'ff.pdf') });
      assert.equal(bidiPdf.isError, true);
      assert.ok(bidiPdf.content[0].text.includes('BROWSER_BIDI_UNSUPPORTED'));

      const okPdfPath = path.join(allowedDir, 'invoice.pdf');
      const okPdf = parsePrimary(await client.call(PFX + 'tools', { operation: 'print_to_pdf', browserTab: 't1', outputPath: okPdfPath }));
      assert.equal(okPdf.ok, true);
      assert.equal(okPdf.operation, 'print_to_pdf');
      assert.ok(String(okPdf.ref).startsWith('$artifact:art_'), 'print_to_pdf must return $artifact ref');
      assert.ok(existsSync(okPdfPath), 'PDF written atomically to disk');
      assert.ok(readFileSync(okPdfPath, 'utf8').startsWith('%PDF-1.4'));

      // 4. Read-only multi-tab batch parallel:true (concurrency <= 3, max 6 tabs, deterministic order)
      const parMutating = await client.call(PFX + 'batch', {
        parallel: true,
        steps: [
          { action: 'accessibility_tree', arguments: { browserTab: 't1' } },
          { action: 'click', arguments: { browserTab: 't2', elementId: 't2:10' } },
        ],
      });
      assert.equal(parMutating.isError, true, 'parallel:true must reject mutating step immediately');

      const parTooManyTabs = await client.call(PFX + 'batch', {
        parallel: true,
        steps: ['t1', 't2', 't3', 't4', 't5', 't6', 't7'].map(tb => ({ action: 'accessibility_tree', arguments: { browserTab: tb } })),
      });
      assert.equal(parTooManyTabs.isError, true, 'parallel:true must reject > 6 unique tabs');

      const nonParReadOnly = await client.call(PFX + 'batch', {
        browserTab: 't1',
        steps: [{ action: 'accessibility_tree', arguments: { browserTab: 't1' } }],
      });
      assert.equal(nonParReadOnly.isError, true, 'read-only batch actions must be rejected when parallel !== true');

      const parOk = parsePrimary(await client.call(PFX + 'batch', {
        parallel: true,
        steps: [
          { action: 'accessibility_tree', arguments: { browserTab: 't1' } },
          { action: 'find', arguments: { browserTab: 't2', query: 'Save' } },
          { action: 'accessibility_tree', arguments: { browserTab: 't3' } },
          { action: 'find', arguments: { browserTab: 't4', query: 'Save' } },
          { action: 'accessibility_tree', arguments: { browserTab: 't5' } },
        ],
      }));
      assert.equal(parOk.ok, true);
      assert.equal(parOk.parallel, true);
      assert.equal(parOk.tabCount, 5);
      assert.equal(parOk.maxConcurrency, 3);
      assert.deepEqual(parOk.steps.map(s => s.index), [1, 2, 3, 4, 5], 'deterministic result order by step index');
      assert.deepEqual(parOk.steps.map(s => s.browserTab), ['t1', 't2', 't3', 't4', 't5']);
      const mAfterPar = JSON.parse(await readFile(metricsFile, 'utf8'));
      assert.ok(mAfterPar.peakInFlight >= 2 && mAfterPar.peakInFlight <= 3, `peak concurrency must be 2..3 (got ${mAfterPar.peakInFlight})`);
      assert.ok(mAfterPar.seenRequestRefs.length >= 5, `parallel workers must receive isolated shallow-copied stepRequest objects (got ${mAfterPar.seenRequestRefs.length})`);

      // 4b. R3 P1-7 & P2-3: parallel:true MUST reject uia:hwnd: bypass & incompatible params!
      const parUiaTab = await client.call(PFX + 'batch', {
        parallel: true,
        steps: [{ action: 'accessibility_tree', arguments: { browserTab: 'uia:hwnd:440200' } }],
      });
      assert.equal(parUiaTab.isError, true, 'parallel:true must reject uia:hwnd: in step.arguments.browserTab');
      const parUiaTop = await client.call(PFX + 'batch', {
        parallel: true,
        browserTab: 'uia:hwnd:440200',
        steps: [{ action: 'accessibility_tree', arguments: {} }],
      });
      assert.equal(parUiaTop.isError, true, 'parallel:true must reject top-level uia:hwnd: browserTab');
      const parWithTestCase = await client.call(PFX + 'batch', {
        parallel: true,
        testCase: { operation: 'list' },
      });
      assert.equal(parWithTestCase.isError, true, 'parallel:true must reject combination with testCase');
      const parWithRecipe = await client.call(PFX + 'batch', {
        parallel: true,
        recipe: { op: 'list' },
      });
      assert.equal(parWithRecipe.isError, true, 'parallel:true must reject combination with recipe');
      const parWithFinalObs = await client.call(PFX + 'batch', {
        parallel: true,
        finalObservation: 'outline',
        steps: [{ action: 'accessibility_tree', arguments: { browserTab: 't1' } }],
      });
      assert.equal(parWithFinalObs.isError, true, 'parallel:true must reject explicit finalObservation');
      const parWithTarget = await client.call(PFX + 'batch', {
        parallel: true,
        steps: [{ action: 'accessibility_tree', target: { text: 'Save' }, arguments: { browserTab: 't1' } }],
      });
      assert.equal(parWithTarget.isError, true, 'parallel:true must reject step.target');
      const parWithPrecond = await client.call(PFX + 'batch', {
        parallel: true,
        steps: [{ action: 'accessibility_tree', precondition: { urlPrefix: 'https://portal.example.test' }, arguments: { browserTab: 't1' } }],
      });
      assert.equal(parWithPrecond.isError, true, 'parallel:true must reject step.precondition');
      const parWithExpect = await client.call(PFX + 'batch', {
        parallel: true,
        steps: [{ action: 'accessibility_tree', expectEffect: { kind: 'text_appear', match: 'Save' }, arguments: { browserTab: 't1' } }],
      });
      assert.equal(parWithExpect.isError, true, 'parallel:true must reject step.expectEffect');

      // 4c. R3 P0-1: Untainted deferred-origin browser session secret egress MUST block with WCU_APPROVAL_REQUIRED + pendingSafetyChecks (0 dispatch)
      const writesBeforeDeferred = JSON.parse(await readFile(metricsFile, 'utf8')).writeCalls;
      const deferredSecretRes = await client.call(PFX + 'set_value', {
        browserTab: 't_deferred',
        elementId: 't_deferred:10',
        value: 'token=ghp_1234567890abcdef1234567890abcdef1234',
      });
      assert.equal(deferredSecretRes.isError, true, 'untainted deferred-origin secret egress MUST be blocked');
      assert.match(deferredSecretRes.content[0].text, /WCU_APPROVAL_REQUIRED/);
      assert.ok(!deferredSecretRes.content[0].text.includes('ghp_1234567890abcdef1234567890abcdef1234'), 'secret plaintext must never leak in error');
      const deferredErrV7 = deferredSecretRes.content.length >= 2 ? JSON.parse(deferredSecretRes.content[1].text) : null;
      assert.ok(deferredErrV7?.pendingSafetyChecks?.some(c => c.code === SECRET_EGRESS_CODE), `expected SECRET_EGRESS pendingSafetyChecks, got ${JSON.stringify(deferredErrV7)}`);
      const writesAfterDeferred = JSON.parse(await readFile(metricsFile, 'utf8')).writeCalls;
      assert.equal(writesAfterDeferred, writesBeforeDeferred, 'deferred-origin secret egress must have 0 browser dispatch');

      // 5. LiveLocatorCache: testAttr & id hints, rowText mismatch eviction (no rowMatched bypass), password eviction, and no duplicate locate()!
      const loc1 = parsePrimary(await client.call(PFX + 'batch', {
        browserTab: 't1',
        steps: [{ action: 'click', target: { text: 'Save Draft', controlType: 'button' } }],
        finalObservation: 'none',
      }));
      assert.equal(loc1.ok, true);
      const loc2 = parsePrimary(await client.call(PFX + 'batch', {
        browserTab: 't2', // different numeric ID /orders/1002 normalizes to same /orders/:id scope!
        steps: [{ action: 'click', target: { text: 'Save Draft', controlType: 'button' } }],
        finalObservation: 'none',
      }));
      assert.equal(loc2.ok, true);
      assert.equal(loc2.steps[0].locatorCacheHit, true, 'normalized path pattern should hit LiveLocatorCache & pass live probe');
      const mAfterTestAttr = JSON.parse(await readFile(metricsFile, 'utf8'));
      const lastTestAttrProbe = mAfterTestAttr.locateArgs.at(-1)?.locator;
      assert.equal(lastTestAttrProbe?.testId, undefined, 'R15-P0: cached testAttr anchor must NOT narrow probeLoc pre-probe');

      // 5b. Cached DOM id verified post-hit without pre-probe narrowing
      await client.call(PFX + 'batch', {
        browserTab: 't1',
        steps: [{ action: 'click', target: { text: 'Id Hint Btn', controlType: 'button' } }],
        finalObservation: 'none',
      });
      const idHit2 = parsePrimary(await client.call(PFX + 'batch', {
        browserTab: 't2',
        steps: [{ action: 'click', target: { text: 'Id Hint Btn', controlType: 'button' } }],
        finalObservation: 'none',
      }));
      assert.equal(idHit2.ok, true);
      assert.equal(idHit2.steps[0].locatorCacheHit, true);
      const mAfterIdHint = JSON.parse(await readFile(metricsFile, 'utf8'));
      assert.equal(mAfterIdHint.locateArgs.at(-1)?.locator?.id, undefined, 'R15-P0: cached DOM id must NOT narrow probeLoc pre-probe');

      // 5c. rowText verification uses probeMatch.row (NOT bypassed by rowMatched:true!)
      const rowPrime = parsePrimary(await client.call(PFX + 'batch', {
        browserTab: 't1',
        steps: [{ action: 'click', target: { text: 'Row Edit', controlType: 'button', rowText: 'Order #1001' } }],
        finalObservation: 'none',
      }));
      assert.equal(rowPrime.ok, true);
      const rowGood = parsePrimary(await client.call(PFX + 'batch', {
        browserTab: 't2',
        steps: [{ action: 'click', target: { text: 'Row Edit', controlType: 'button', rowText: 'Order #1001' } }],
        finalObservation: 'none',
      }));
      assert.equal(rowGood.ok, true);
      assert.equal(rowGood.steps[0].locatorCacheHit, true, 'matching probeMatch.row must verify cache hit');
      const rowBad = parsePrimary(await client.call(PFX + 'batch', {
        browserTab: 't4', // harness returns row: 'Order #999 Wrong Row'
        steps: [{ action: 'click', target: { text: 'Row Edit', controlType: 'button', rowText: 'Order #1001' } }],
        finalObservation: 'none',
      }));
      assert.equal(rowBad.steps[0].locatorCacheHit, undefined, 'mismatched probeMatch.row MUST evict cache entry (no rowMatched bypass)');

      // 5d. isSensitivePasswordNode check on probeMatch (inputType:'password' without sensitive/isPassword flags)
      const pwPrime = parsePrimary(await client.call(PFX + 'batch', {
        browserTab: 't1',
        steps: [{ action: 'click', target: { text: 'Secret Input', controlType: 'textbox' } }],
        finalObservation: 'none',
      }));
      assert.equal(pwPrime.ok, true);
      const pwEvict = parsePrimary(await client.call(PFX + 'batch', {
        browserTab: 't4', // harness returns inputType: 'password'
        steps: [{ action: 'click', target: { text: 'Secret Input', controlType: 'textbox' } }],
        finalObservation: 'none',
      }));
      assert.equal(pwEvict.steps[0].locatorCacheHit, undefined, 'inputType:password probeMatch MUST evict cache entry via isSensitivePasswordNode');

      // 5e. Avoid identical duplicate locate(locator) when probeLoc added no new hints and returned count === 0
      const ariaPrime = parsePrimary(await client.call(PFX + 'batch', {
        browserTab: 't1',
        steps: [{ action: 'click', target: { text: 'Aria Dedup', controlType: 'button' } }],
        finalObservation: 'none',
      }));
      assert.equal(ariaPrime.ok, true);
      const locateCountBefore = JSON.parse(await readFile(metricsFile, 'utf8')).locateCalls;
      const ariaMiss = parsePrimary(await client.call(PFX + 'batch', {
        browserTab: 't4', // harness returns count: 0
        steps: [{ action: 'click', target: { text: 'Aria Dedup', controlType: 'button' } }],
        finalObservation: 'none',
      }));
      assert.equal(ariaMiss.ok, false);
      assert.equal(ariaMiss.stopReason, 'notFound');
      const locateCountAfter = JSON.parse(await readFile(metricsFile, 'utf8')).locateCalls;
      assert.equal(locateCountAfter - locateCountBefore, 1, `identical failed probeLoc must NOT run duplicate locate(locator) (expected 1 call, got ${locateCountAfter - locateCountBefore})`);
    } finally {
      await stopClient(client);
    }

    // LiveLocatorCache unit check: sensitive exclusion + fail-closed probe eviction
    const cache = await getServerLocatorCache();
    cache.clear();
    const sensWrite = cache.recordConfirmedHit(
      { lane: 'browser', url: 'https://bank.example.test/login', target: { text: 'Password', role: 'textbox' } },
      { anchor: { strategy: 'aria', role: 'textbox', name: 'Password' }, confirmed: true, matchCount: 1, sensitive: true },
    );
    assert.equal(sensWrite.cached, false, 'sensitive controls must never enter LiveLocatorCache');
    const okWrite = cache.recordConfirmedHit(
      { lane: 'browser', url: 'https://shop.example.test/item/42', target: { text: 'Add', role: 'button' } },
      { anchor: { strategy: 'testAttr', attr: 'data-testid', value: 'add-btn' }, confirmed: true, matchCount: 1, name: 'Add', role: 'button' },
    );
    assert.equal(okWrite.cached, true);
    const badProbe = cache.verifyOrEvict(
      { lane: 'browser', url: 'https://shop.example.test/item/99', target: { text: 'Add', role: 'button' } },
      { count: 2, visible: true },
    );
    assert.equal(badProbe.verified, false);
    assert.equal(badProbe.evicted, true);
    assert.equal(badProbe.fallback, true);

    results.group4 = { passed: true, wpsSwitched: true, microWaitPassed: true, batchContinuationRedacted: true, traceMetaStripped: true, navHistoryCached: true, printToPdfOk: true, parallelBatchOk: true, locatorCacheVerified: true };
  }

  // =========================================================================
  // GROUP 5: compactionEpoch, M7-A/M7-B TrajectoryLedger, compiledPatterns 256 cap,
  //          appendDesktopTurnTraceEntrySync high-water-160, learningMode==='off' parity,
  //          docs/tool-context-sizes.json UTF-8 no-BOM
  // =========================================================================
  {
    // 5A. compactionEpoch & stateHashRegistry
    const epochFile = path.join(tmpRoot, 'compaction-epoch.json');
    await writeFile(epochFile, JSON.stringify({ version: 1, globalEpoch: 1, sessions: { 'sess-ep': { epoch: 1, updatedAt: Date.now() } } }), 'utf8');
    // Rapid equal-length writes can share one Windows filesystem timestamp.
    const tick = Math.floor(Date.now() / 1000);
    await utimes(epochFile, tick, tick);
    const ep1 = syncCompactionEpochForSession('sess-ep', { filePath: epochFile });
    assert.equal(ep1.epoch, 1);
    assert.equal(getStateHashRegistry().get('sess-ep')?.epoch, 1);
    await writeFile(epochFile, JSON.stringify({ version: 1, globalEpoch: 2, sessions: { 'sess-ep': { epoch: 3, updatedAt: Date.now() } } }), 'utf8');
    await utimes(epochFile, tick, tick);
    const ep2 = syncCompactionEpochForSession('sess-ep', { filePath: epochFile });
    assert.equal(ep2.epoch, 3);
    assert.equal(ep2.invalidated, true);
    assert.equal(getStateHashRegistry().get('sess-ep')?.epoch, 3);

    // 5B. M7-B TrajectoryInvariantLedger: DELETE_BURST, MULTI_ORIGIN_WRITE, AMBIGUOUS_SCRIPT_EXECUTION
    const traj = getServerTrajectoryLedger();
    traj.resetSession('sess-m7b');
    traj.recordIrreversibleOp('sess-m7b', 1, { action: 'click', label: 'Delete', target: 'e1', isDestructive: true });
    traj.recordIrreversibleOp('sess-m7b', 1, { action: 'click', label: 'Delete', target: 'e2', isDestructive: true });
    traj.recordIrreversibleOp('sess-m7b', 1, { action: 'click', label: 'Delete', target: 'e3', isDestructive: true });
    traj.recordExternalWriteOrigin('sess-m7b', 1, { origin: 'https://alpha.example.test' });
    traj.recordExternalWriteOrigin('sess-m7b', 1, { origin: 'https://beta.example.test' });
    traj.recordExternalWriteOrigin('sess-m7b', 1, { origin: 'https://gamma.example.test' });
    traj.observeDirectory('sess-m7b', { dirPath: 'C:\\Temp\\Drop', executableFiles: ['run.ps1', 'setup.bat', 'helper.exe'] });
    const checks = traj.getPendingSafetyChecks('sess-m7b', 1, { targetPath: 'C:\\Temp\\Drop\\run.ps1' });
    const codes = new Set(checks.map(c => c.code));
    assert.ok(codes.has(BLAST_RADIUS_SAFETY_CODES.DELETE_BURST), 'DELETE_BURST safety check');
    assert.ok(codes.has(BLAST_RADIUS_SAFETY_CODES.MULTI_ORIGIN_WRITE), 'MULTI_ORIGIN_WRITE safety check');
    assert.ok(codes.has(BLAST_RADIUS_SAFETY_CODES.AMBIGUOUS_SCRIPT_EXECUTION), 'AMBIGUOUS_SCRIPT_EXECUTION safety check');
    traj.resetSession('sess-m7b');

    // 5C. compiledPatterns 256 cap
    assert.equal(COMPILED_PATTERNS_MAX, 256);
    for (let i = 0; i < 320; i++) {
      patternFor(`^wcu_iter5_pattern_${i}_[a-z]+$`);
    }
    assert.ok(getCompiledPatternsSize() <= 256, `compiledPatterns must stay <= 256, got ${getCompiledPatternsSize()}`);

    // 5D. appendDesktopTurnTraceEntrySync lazy high-water-160 compaction
    const traceCtrlDir = path.join(tmpRoot, 'trace-hw');
    await mkdir(traceCtrlDir, { recursive: true });
    let lastAppendRes = null;
    for (let i = 1; i <= 159; i++) {
      lastAppendRes = appendDesktopTurnTraceEntrySync({ sessionId: 'sess-hw', turn: i, action: 'click' }, { controlDir: traceCtrlDir, maxLines: 128 });
      assert.equal(lastAppendRes.ok, true);
      assert.equal(lastAppendRes.mode, 'append', `line ${i} must be O(1) append before high-water 160`);
    }
    const compactRes = appendDesktopTurnTraceEntrySync({ sessionId: 'sess-hw', turn: 160, action: 'click' }, { controlDir: traceCtrlDir, maxLines: 128 });
    assert.equal(compactRes.ok, true);
    assert.equal(compactRes.mode, 'compact', 'line 160 must trigger high-water compaction');
    assert.equal(compactRes.lineCount, 128, 'compacted trace must retain latest 128 lines');
    const linesOnDisk = (await readFile(path.join(traceCtrlDir, 'turn-trace.jsonl'), 'utf8')).trim().split(/\r?\n/);
    assert.equal(linesOnDisk.length, 128);

    // 5E. learningMode === 'off' schema parity between tools/list and tools describe
    const learnOffClient = new McpTestClient(process.execPath, [path.join(ROOT_REPO, 'mcp/server.mjs')], {
      env: {
        ...process.env,
        NODE_ENV: 'test',
        WCU_BROWSER_HEADLESS: '1',
        WCU_TEST_NO_TAKEOVER: '1',
        WCU_INDICATOR: '0',
        WCU_BIDI_OFFLINE: '1',
        WCU_TOOL_MODE: 'full',
        WCU_LEARNING_MODE: 'off',
      },
    });
    await learnOffClient.init();
    try {
      const listRes = await learnOffClient.request('tools/list', {});
      const advBatch = listRes.tools.find(t => t.name === PFX + 'batch');
      assert.ok(advBatch, 'batch advertised in learningMode=off');
      assert.equal(Object.hasOwn(advBatch.inputSchema.properties, 'experience'), false, 'batch.experience omitted in advertised schema when learningMode=off');
      assert.ok(!/\bexperience\b/i.test(advBatch.description), `advertised batch description must omit experience when learningMode=off: ${advBatch.description}`);
      const descBatch = parsePrimary(await learnOffClient.call(PFX + 'tools', { operation: 'describe', names: ['batch'] }));
      assert.equal(Object.hasOwn(descBatch.inputSchema.properties, 'experience'), false, 'batch.experience omitted in described schema when learningMode=off');
      assert.ok(!/\bexperience\b/i.test(descBatch.description), `described batch description must omit experience when learningMode=off: ${descBatch.description}`);
      assert.deepEqual(
        stripDescriptions(advBatch.inputSchema),
        stripDescriptions(descBatch.inputSchema),
        'advertised vs described schema parity must hold in learningMode=off',
      );
    } finally {
      await stopClient(learnOffClient);
    }

    // 5F. docs/tool-context-sizes.json UTF-8 without BOM + exact 7 modes & counts
    const sizesBuf = readFileSync(path.join(ROOT_REPO, 'docs/tool-context-sizes.json'));
    const hasBom = sizesBuf.length >= 3 && sizesBuf[0] === 0xef && sizesBuf[1] === 0xbb && sizesBuf[2] === 0xbf;
    assert.equal(hasBom, false, 'docs/tool-context-sizes.json MUST be UTF-8 without BOM');
    const sizesJson = JSON.parse(sizesBuf.toString('utf8'));
    const byMode = new Map([
      ...(sizesJson.modes ?? []).map(m => [m.mode, m]),
      ...(sizesJson.componentModes ?? []).map(m => [m.mode, m]),
    ]);
    assert.equal(byMode.get('full')?.tools, 26);
    assert.equal(byMode.get('lite')?.tools, 12);
    assert.equal(byMode.get('lazy')?.tools, 1);
    assert.equal(byMode.get('browserOnly')?.tools, 23);
    assert.equal(byMode.get('browserOnlyLazy')?.tools, 1);
    assert.equal(byMode.get('desktopOnly')?.tools, 26);
    assert.equal(byMode.get('disabled')?.tools, 1);

    results.group5 = {
      passed: true,
      compactionEpochSynced: true,
      trajectorySafetyChecks: [...codes],
      compiledPatternsCap: getCompiledPatternsSize(),
      traceCompactedAt160To: compactRes.lineCount,
      learningOffSchemaParity: true,
      toolContextSizesNoBom: true,
    };
  }

  // =========================================================================
  // GROUP 6: Wave-5D P0/P1/P2 Hardening Regressions (R3 P0-2 TOCTOU, R3 P1-1
  //          desktop structured UIA states vs outline/observeAfter, R3 P1-2
  //          preconditionFailed uncommitted writes, R3 P1-3 $snippet gaps,
  //          R3 P1-6 generic desktop className exclusion, R3 P0-1 desktop drag)
  // =========================================================================
  {
    // 6A. R3 P0-2: print_to_pdf post-CDP TOCTOU symlink/junction escape MUST fail closed
    const toctouDir = path.join(tmpRoot, 'sb-toctou');
    const toctouCtrl = path.join(toctouDir, 'control');
    const toctouAllowed = path.join(toctouDir, 'allowed');
    const toctouSub = path.join(toctouAllowed, 'sub');
    const toctouEscape = path.join(toctouDir, 'outside-secret');
    await mkdir(toctouCtrl, { recursive: true });
    await mkdir(toctouSub, { recursive: true });
    await mkdir(toctouEscape, { recursive: true });
    const toctouPdfPath = path.join(toctouSub, 'toctou.pdf');
    const toctouClient = new McpTestClient(process.execPath, [path.join(sandboxAppRoot, 'mcp/browser-harness.mjs')], {
      env: {
        ...process.env,
        NODE_ENV: 'test',
        WCU_BROWSER_HEADLESS: '1',
        WCU_TEST_NO_TAKEOVER: '1',
        WCU_INDICATOR: '0',
        WCU_BIDI_OFFLINE: '1',
        WCU_BROWSER_LANE: 'on',
        WCU_TOOL_MODE: 'full',
        WCU_CONTROL_DIR: toctouCtrl,
        WCU_ALLOWED_FILE_ROOTS: toctouAllowed,
        WCU_ARTIFACT_ALLOWED_ROOTS: toctouAllowed,
        WCU_TOCTOU_SWAP_DIR: toctouSub,
        WCU_TOCTOU_ESCAPE_TARGET: toctouEscape,
      },
    });
    await toctouClient.init();
    try {
      const toctouRes = await toctouClient.call(PFX + 'tools', {
        operation: 'print_to_pdf',
        browserTab: 't1',
        outputPath: toctouPdfPath,
      });
      assert.equal(toctouRes.isError, true, 'print_to_pdf TOCTOU junction swap MUST fail closed');
      assert.match(toctouRes.content[0].text, /WCU_POLICY_DENIED/);
      assert.equal(existsSync(path.join(toctouEscape, 'toctou.pdf')), false, 'NO PDF bytes may ever be written outside allowedRoots');
    } finally {
      await stopClient(toctouClient);
    }

    // 6B. R3 P1-3: $snippet: formulaInjectionRisk detection on format:'text' snippet + desktop IM secret egress + in-batch suppliedApproval spreadsheet merge
    const bridge6 = getArtifactBridge();
    bridge6.clearSessionSnippets('sess-g6');
    const textFormulaSnp = bridge6.registerSnippet({
      sessionId: 'sess-g6',
      format: 'text', // registerSnippet does NOT flag text format as formulaInjectionRisk, so resolveSnippetFieldValue MUST catch it via detectSpreadsheetFormulaInjection().formulaInjectionRisk!
      text: 'Name\tFormula\nBob\t=SUM(A1:A2)',
      origin: 'https://untrusted.example.test',
      tainted: true,
    });
    assert.throws(
      () => expandArtifactArgs('set_value', { elementId: 'uia:e1', windowTitle: 'Book1.xlsx - Excel', value: textFormulaSnp.ref }, { traceScope: { sessionId: 'sess-g6' } }),
      /WCU_APPROVAL_REQUIRED.*formula/i,
      'format:text snippet with formula cell targeting Excel must be caught via detectSpreadsheetFormulaInjection().formulaInjectionRisk',
    );
    bridge6.clearSessionSnippets('sess-g6');

    // 6C. Desktop Sandbox: R3 P1-1 (outline + observeAfter preserve structured boolean states),
    //     R3 P1-2 (preconditionFailed write step NOT in committedWriteIndices),
    //     R3 P1-3 (in-batch suppliedApproval snippet formula injection caught via merged top-level windowTitle),
    //     R3 P0-1 (desktop drag secret egress targeting IM window blocked with pendingSafetyChecks)
    const d6Dir = path.join(tmpRoot, 'sb-g6-desktop');
    const d6Ctrl = path.join(d6Dir, 'control');
    const d6Allowed = path.join(d6Dir, 'allowed');
    const d6StateFile = path.join(d6Dir, 'mock-state.json');
    const d6LogFile = path.join(d6Dir, 'mock-log.jsonl');
    const d6ApprovalLedger = path.join(d6Dir, 'approvals.jsonl');
    const d6ApprovalSecret = 'test-secret-g6-approval-key-0123456789';
    await mkdir(d6Ctrl, { recursive: true });
    await mkdir(d6Allowed, { recursive: true });
    const chkHwnd = 450100;
    const wechatHwnd = 450200;
    const genericClassHwnd = 450300;
    await writeFile(d6StateFile, JSON.stringify({
      windows: [
        { nativeWindowHandle: chkHwnd, processId: 6001, processName: 'excel.exe', name: 'Book1.xlsx - Excel', className: 'XLMAIN' },
        { nativeWindowHandle: wechatHwnd, processId: 6002, processName: 'WeChat.exe', name: 'WeChat', className: 'WeChatMainWndForPC' },
        { nativeWindowHandle: genericClassHwnd, processId: 6003, processName: '', name: 'Generic Dialog', className: '#32770' },
      ],
      treeByHwnd: {
        [String(chkHwnd)]: {
          id: 'uia:rt:450100:root',
          controlType: 'Window',
          name: 'Book1.xlsx - Excel',
          nativeWindowHandle: chkHwnd,
          processId: 6001,
          processName: 'excel.exe',
          children: [
            { id: 'uia:rt:450100:chk1', controlType: 'CheckBox', name: 'AutoCalc', isEnabled: true, isOffscreen: false, toggleState: 'Off' },
            { id: 'uia:rt:450100:btn1', controlType: 'Button', name: 'Refresh', isEnabled: true, isOffscreen: false },
          ],
        },
        [String(wechatHwnd)]: {
          id: 'uia:rt:450200:root',
          controlType: 'Window',
          name: 'WeChat',
          nativeWindowHandle: wechatHwnd,
          processId: 6002,
          processName: 'WeChat.exe',
          children: [
            { id: 'uia:rt:450200:msg', controlType: 'Edit', name: 'Message', isEnabled: true, isOffscreen: false },
          ],
        },
        [String(genericClassHwnd)]: {
          id: 'uia:rt:450300:root',
          controlType: 'Window',
          name: 'Generic Dialog',
          className: '#32770',
          nativeWindowHandle: genericClassHwnd,
          processId: 6003,
          processName: '',
          children: [
            { id: 'uia:rt:450300:ok', controlType: 'Button', name: 'OK', isEnabled: true, isOffscreen: false },
          ],
        },
      },
      findResults: [
        { id: 'uia:rt:450300:ok', controlType: 'Button', name: 'OK', isEnabled: true, isOffscreen: false },
      ],
    }), 'utf8');

    const d6Client = new McpTestClient(process.execPath, [path.join(sandboxAppRoot, 'mcp/server.mjs')], {
      env: {
        ...process.env,
        NODE_ENV: 'test',
        WCU_BROWSER_HEADLESS: '1',
        WCU_TEST_NO_TAKEOVER: '1',
        WCU_INDICATOR: '0',
        WCU_BIDI_OFFLINE: '1',
        WCU_TOOL_MODE: 'full',
        WCU_CONTROL_DIR: d6Ctrl,
        WCU_ALLOWED_FILE_ROOTS: d6Allowed,
        WCU_ARTIFACT_ALLOWED_ROOTS: d6Allowed,
        WCU_MOCK_STATE_FILE: d6StateFile,
        WCU_MOCK_LOG_FILE: d6LogFile,
        WCU_APPROVAL_SECRET: d6ApprovalSecret,
        WCU_APPROVAL_LEDGER: d6ApprovalLedger,
      },
    });
    await d6Client.init();
    try {
      // R3 P1-1 (a): accessibility_tree(detailLevel:'outline') MUST NOT wipe structured boolean states (toggleState:'Off' -> checked:false, isEnabled:true -> enabled:true)
      const outlineRes = parsePrimary(await d6Client.call(PFX + 'accessibility_tree', { nativeWindowHandle: chkHwnd, detailLevel: 'outline' }));
      assert.equal(outlineRes.ok, true);
      const preOk1 = parsePrimary(await d6Client.call(PFX + 'click', {
        nativeWindowHandle: chkHwnd,
        elementId: 'uia:rt:450100:chk1',
        precondition: { targetState: 'unchecked' },
        observeAfter: 'outline',
      }));
      assert.equal(preOk1.ok, true, `R3 P1-1: structured toggleState:'Off' must survive outline indexing: ${JSON.stringify(preOk1)}`);
      assert.equal(preOk1.observationAfter?.ok, true, 'observeAfter outline should succeed');

      // R3 P1-1 (b): after click(observeAfter:'outline'), outline-only observationAfter MUST NOT wipe structured states indexed by observationText!
      const preOk2 = parsePrimary(await d6Client.call(PFX + 'click', {
        nativeWindowHandle: chkHwnd,
        elementId: 'uia:rt:450100:chk1',
        precondition: { targetState: 'unchecked' },
      }));
      assert.equal(preOk2.ok, true, `R3 P1-1: structured toggleState:'Off' must survive click(observeAfter:'outline'): ${JSON.stringify(preOk2)}`);

      // R3 P1-2: batch where Step 1 dispatches set_value and Step 2 fails preconditionFailed (0 dispatch) MUST NOT mark Step 2 as committed!
      const preFailBatch = parsePrimary(await d6Client.call(PFX + 'batch', {
        nativeWindowHandle: chkHwnd,
        steps: [
          { action: 'set_value', arguments: { elementId: 'uia:rt:450100:btn1', value: 'hello' } },
          { action: 'click', arguments: { elementId: 'uia:rt:450100:chk1' }, precondition: { targetState: 'checked' } },
        ],
        finalObservation: 'none',
      }));
      assert.equal(preFailBatch.ok, false);
      assert.equal(preFailBatch.stopReason, 'preconditionFailed');
      assert.equal(preFailBatch.steps[1]?.v7?.dispatch, 'not_sent');
      assert.deepEqual(preFailBatch.batchContinuation?.committedWriteIndices, [1], 'R3 P1-2: preconditionFailed step 2 must NOT be in committedWriteIndices');
      assert.deepEqual(preFailBatch.batchContinuation?.doNotReplayIndices, [1], 'R3 P1-2: preconditionFailed step 2 must NOT be in doNotReplayIndices');

      // R3 P0-1: Desktop untainted session drag / set_value secret egress targeting WeChat MUST block with WCU_APPROVAL_REQUIRED + pendingSafetyChecks (0 dispatch)
      await d6Client.call(PFX + 'list_windows', {});
      const logBeforeWechat = (await readJsonLines(d6LogFile)).length;
      const wechatSecret = await d6Client.call(PFX + 'type_text', {
        nativeWindowHandle: wechatHwnd,
        text: 'key=AKIAIOSFODNN7EXAMPLE1234',
      });
      assert.equal(wechatSecret.isError, true, 'desktop secret egress to WeChat must be blocked');
      assert.match(wechatSecret.content[0].text, /WCU_APPROVAL_REQUIRED/);
      const wechatErrV7 = wechatSecret.content.length >= 2 ? JSON.parse(wechatSecret.content[1].text) : null;
      assert.ok(wechatErrV7?.pendingSafetyChecks?.some(c => c.code === SECRET_EGRESS_CODE), `expected SECRET_EGRESS check, got ${JSON.stringify(wechatErrV7)}`);
      const logAfterWechat = (await readJsonLines(d6LogFile)).length;
      assert.equal(logAfterWechat, logBeforeWechat, 'desktop secret egress must cause 0 backend dispatch');

      // R3 P1-6: Generic desktop className (#32770) with empty processName executes cleanly without crashing or caching generic appKey
      const genericBatch = parsePrimary(await d6Client.call(PFX + 'batch', {
        nativeWindowHandle: genericClassHwnd,
        steps: [{ action: 'click', target: { name: 'OK', controlType: 'Button' } }],
        finalObservation: 'none',
      }));
      assert.equal(genericBatch.ok, true);
      const genericBatch2 = parsePrimary(await d6Client.call(PFX + 'batch', {
        nativeWindowHandle: genericClassHwnd,
        steps: [{ action: 'click', target: { name: 'OK', controlType: 'Button' } }],
        finalObservation: 'none',
      }));
      assert.equal(genericBatch2.ok, true);
      assert.equal(genericBatch2.steps[0]?.locatorCacheHit, undefined, 'generic #32770 window className must NEVER be used as desktop LiveLocatorCache appKey');
    } finally {
      await stopClient(d6Client);
    }

    // 6D. R3 P1-3: In-batch suppliedApproval merges top-level windowTitle/nativeWindowHandle into step args before expandArtifactArgs!
    const batchSnpDir = path.join(tmpRoot, 'sb-g6-batch-snp');
    const batchSnpCtrl = path.join(batchSnpDir, 'control');
    const batchSnpLedger = path.join(batchSnpDir, 'approvals.jsonl');
    const batchSnpSecret = 'test-secret-g6-batch-snp-0123456789';
    await mkdir(batchSnpCtrl, { recursive: true });
    const batchSnpEntryPath = path.join(sandboxAppRoot, 'mcp/batch-snp-harness.mjs');
    // Pre-register a known snippet ID via server startup wrapper using MCP stdio
    const batchSnpWrapper = String.raw`
process.argv[1] = process.argv[1].replace('batch-snp-harness.mjs', 'server.mjs');
const mod = await import('./server.mjs');
const br = mod.getArtifactBridge();
const snp = br.registerSnippet({
  sessionId: 'sess-batch-snp',
  format: 'tsv',
  rows: [['Col'], ['=CMD|/C calc']],
  origin: 'https://untrusted.example.test',
  tainted: true,
});
import { writeFileSync } from 'node:fs';
writeFileSync(process.env.WCU_SNP_REF_OUT, snp.ref, 'utf8');
`;
    await writeFile(batchSnpEntryPath, batchSnpWrapper, 'utf8');
    const snpRefOutFile = path.join(batchSnpDir, 'snp-ref.txt');
    const snpClient = new McpTestClient(process.execPath, [batchSnpEntryPath], {
      env: {
        ...process.env,
        NODE_ENV: 'test',
        WCU_BROWSER_HEADLESS: '1',
        WCU_TEST_NO_TAKEOVER: '1',
        WCU_INDICATOR: '0',
        WCU_BIDI_OFFLINE: '1',
        WCU_TOOL_MODE: 'full',
        WCU_CONTROL_DIR: batchSnpCtrl,
        WCU_MOCK_STATE_FILE: d6StateFile,
        WCU_MOCK_LOG_FILE: d6LogFile,
        WCU_APPROVAL_SECRET: batchSnpSecret,
        WCU_APPROVAL_LEDGER: batchSnpLedger,
        WCU_SNP_REF_OUT: snpRefOutFile,
      },
    });
    await snpClient.init();
    try {
      const snpRef = readFileSync(snpRefOutFile, 'utf8').trim();
      const signedScope = {
        sessionId: 'sess-batch-snp',
        turn: 1,
        sig: signTraceScope('sess-batch-snp', 1, batchSnpSecret),
      };
      const batchArgsForGrant = {
        windowTitle: 'Book1.xlsx - Excel',
        steps: [
          { action: 'set_value', arguments: { elementId: 'uia:rt:450100:btn1', value: snpRef } },
        ],
        finalObservation: 'none',
      };
      const grant = mintGrant(PFX + 'batch', batchArgsForGrant, batchSnpSecret, { desktopActions: [] }, 60000);
      const inBatchFormulaRes = await snpClient.call(PFX + 'batch', {
        ...batchArgsForGrant,
        _wcuTraceScope: signedScope,
        _wcuApproval: grant,
      });
      assert.equal(inBatchFormulaRes.isError, true, 'R3 P1-3: in-batch suppliedApproval snippet formula injection MUST be blocked via merged top-level windowTitle');
      assert.match(inBatchFormulaRes.content[0].text, /WCU_APPROVAL_REQUIRED.*formula/i);
    } finally {
      await stopClient(snpClient);
    }

    results.group6 = {
      passed: true,
      printToPdfToctouBlocked: true,
      desktopStructuredStatesPreserved: true,
      preconditionFailedUncommitted: true,
      snippetBatchFormulaCaught: true,
      desktopSecretEgressBlocked: true,
      genericDesktopClassExcluded: true,
    };
  }

  console.log(JSON.stringify({ passed: true, suite: 'v7-iter5-w16-server-ultra', results }, null, 2));
} finally {
  if (prevCasesDir === undefined) delete process.env.WCU_CASES_DIR;
  else process.env.WCU_CASES_DIR = prevCasesDir;
  if (prevDataDir === undefined) delete process.env.WCU_DATA_DIR;
  else process.env.WCU_DATA_DIR = prevDataDir;
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}
