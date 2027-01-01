// Wave 6A Server Hub Regression & Cross-Lane Synergy Verification Suite:
// Covers R3-02, R3-03, R3-08, G1-1, G1-2, G4-2, G4-3, RED-01, RED-06,
// evict-dead-browser.json consumption, focus ack concurrency ordering,
// Wave 6 schema wiring, and 26/12/1 tool-count invariants.
import assert from 'node:assert/strict';
import http from 'node:http';
import { cp, mkdir, mkdtemp, open, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpTestClient } from './mcp-test-client.mjs';
import { copyExtensionFixture, mockUiaEntry } from './copy-extension-fixture.mjs';
import { TOOL_NAMES, LITE_TOOL_NAMES } from '../mcp/catalog.mjs';
import { createArtifactBridge } from '../mcp/artifact-bridge.mjs';
import { mintGrant, signTraceScope } from '../mcp/policy.mjs';
import { BrowserLane } from '../mcp/browser.mjs';

process.env.NODE_ENV = 'test';
process.env.WCU_TEST_NO_TAKEOVER = '1';

const {
  consumeHandoffFocusRequest,
  consumeEvictDeadBrowserRequest,
  summarizeDesktopEffect,
} = await import('../mcp/server.mjs');

const PFX = 'windows_computer_use_';
const PNG_1X1_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';

function parsePrimary(res) {
  return JSON.parse(res.content[0].text);
}

function parseErrorV7(res) {
  assert.equal(res.isError, true, `expected isError=true, got: ${JSON.stringify(res)}`);
  assert.ok(Array.isArray(res.content) && res.content.length >= 2, `expected v7 error block in content[1], got: ${JSON.stringify(res)}`);
  return JSON.parse(res.content[1].text);
}

async function readMockLog(logPath) {
  try {
    const raw = await readFile(logPath, 'utf8');
    return raw
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      .map(line => JSON.parse(line));
  } catch {
    return [];
  }
}

async function stopClient(client) {
  if (!client?.child) return;
  try { client.child.stdin.end(); } catch {}
  const timer = setTimeout(() => {
    try { client.child.kill(); } catch {}
  }, 5000);
  if (client.child.exitCode === null) {
    await new Promise(resolve => client.child.once('exit', resolve));
  }
  clearTimeout(timer);
}

const MOCK_PS1 = `${mockUiaEntry}
Import-Module "$PSHOME/Modules/Microsoft.PowerShell.Utility/Microsoft.PowerShell.Utility.psd1" -ErrorAction Stop
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
$pngBase64 = '${PNG_1X1_BASE64}'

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
    $result.envControlDir = $env:WCU_CONTROL_DIR
  }
  elseif ($action -eq 'disarm_input_hold' -or $action -eq 'release_input') {
    $result.disarmed = $true
  }
  elseif ($action -eq 'input_state') {
    $result.held = $false
    $result.fullscreen = $false
    $result.foreground = 101
  }
  elseif ($action -eq 'list_windows') {
    if ($state -and $state.windows) {
      $result.windows = @($state.windows)
    } else {
      $result.windows = @(
        @{ nativeWindowHandle = 101; processId = 7701; processName = 'notepad.exe'; name = 'Mock Editor'; className = 'Notepad' }
      )
    }
  }
  elseif ($action -eq 'activate_window') {
    if ($state -and $state.activateResult) {
      foreach ($prop in $state.activateResult.PSObject.Properties) {
        $result[$prop.Name] = $prop.Value
      }
    } else {
      $result.activated = $true
      $result.window = @{ nativeWindowHandle = if ($a.nativeWindowHandle) { $a.nativeWindowHandle } else { 101 }; name = 'Mock Editor' }
    }
  }
  elseif ($action -eq 'move_window') {
    $result.moved = $true
    $result.receivedArgs = $a
  }
  elseif ($action -eq 'screenshot') {
    $result.screenshot = @{ mimeType = 'image/png'; base64 = $pngBase64; width = 1; height = 1 }
    $result.receivedArgs = $a
  }
  elseif ($action -eq 'tree' -or $action -eq 'snapshot') {
    $result.nodeCount = 20
    $result.tree = @{
      id = 'w101'
      controlType = 'Window'
      name = 'Mock Editor'
      children = @(
        @{ id = 'btn-save'; controlType = 'Button'; name = 'Save' }
      )
    }
    if ($action -eq 'snapshot' -and $a.includeScreenshot -ne $false) {
      $result.screenshot = @{ mimeType = 'image/png'; base64 = $pngBase64; width = 1; height = 1 }
    }
    $result.receivedArgs = $a
  }
  else {
    $hwnd = if ($a.nativeWindowHandle) { [int]$a.nativeWindowHandle } else { 101 }
    $result.deliveredTo = @{ hwnd = $hwnd; windowTitle = 'Mock Editor'; processName = 'notepad.exe' }
    $result.windowObservation = @{ hwnd = $hwnd; title = 'Mock Editor' }
    $ctrlName = if ($state -and $state.traceControlName) { [string]$state.traceControlName } else { 'Action Control' }
    $ctrlType = if ($state -and $state.traceControlType) { [string]$state.traceControlType } else { 'Button' }
    $result.traceMeta = @{
      processName = 'notepad.exe'
      windowTitle = 'Mock Editor'
      controlType = $ctrlType
      controlName = $ctrlName
      automationId = 'auto_ctrl_1'
    }
    $result.verification = 'observed'
    $result.verified = $true
    if (($action -eq 'click' -or $action -eq 'invoke' -or $action -eq 'keypress') -and $state -and $state.writeSaveTarget) {
      $saveTarget = [string]$state.writeSaveTarget
      $saveContent = if ($state.writeSaveContent) { [string]$state.writeSaveContent } else { 'updated-content' }
      $saveDir = [System.IO.Path]::GetDirectoryName($saveTarget)
      if ($saveDir -and -not [System.IO.Directory]::Exists($saveDir)) {
        [System.IO.Directory]::CreateDirectory($saveDir) | Out-Null
      }
      [System.IO.File]::WriteAllText($saveTarget, $saveContent, $utf8NoBom)
    }
  }

  [Console]::WriteLine(($result | ConvertTo-Json -Depth 20 -Compress))
}
`;

const root = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), 'wcu-w6a06-')));
const sandboxAppRoot = path.join(root, 'app');
const results = {};

const httpServer = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
  if (pathname === '/download') {
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': 'attachment; filename="w6-verified-dl.txt"',
    });
    res.end('wave6-verified-download-payload');
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html>
<html>
<head><meta charset="utf-8"><title>W6 Synergy Fixture</title></head>
<body>
  <h1>W6 Synergy Fixture</h1>
  <a id="dl-link" href="/download" download="w6-verified-dl.txt">Download File</a>
  <input id="file-up" type="file" />
</body>
</html>`);
});

async function createSandboxServer(label, extraEnv = {}, { omitControlDir = false } = {}) {
  const dir = path.join(root, label);
  const controlDir = path.join(dir, 'control');
  const allowedDir = path.join(dir, 'artifacts-root');
  const stateFile = path.join(dir, 'mock-state.json');
  const logFile = path.join(dir, 'mock-log.jsonl');
  const activityFile = path.join(controlDir, 'activity.json');
  const handoffFile = path.join(controlDir, 'handoff.json');
  await mkdir(controlDir, { recursive: true });
  await mkdir(allowedDir, { recursive: true });
  await writeFile(stateFile, JSON.stringify({}), 'utf8');
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    WCU_TEST_NO_TAKEOVER: '1',
    WCU_IMAGE_MODE: 'file',
    WCU_STATE_FILE: path.join(controlDir, 'state.json'),
    WCU_ACTIVITY_FILE: activityFile,
    WCU_ALLOWED_FILE_ROOTS: allowedDir,
    WCU_MOCK_STATE_FILE: stateFile,
    WCU_MOCK_LOG_FILE: logFile,
    WCU_HANDOFF_FOCUS_POLL_MS: '60',
    LOCALAPPDATA: path.join(dir, 'local'),
    WCU_BROWSER_PROFILE: path.join(dir, 'browser-profile'),
    WCU_BROWSER_DOWNLOADS: allowedDir,
    WCU_BROWSER_HEADLESS: '1',
    ...extraEnv,
  };
  if (omitControlDir) {
    delete env.WCU_CONTROL_DIR;
  } else if (!Object.hasOwn(extraEnv, 'WCU_CONTROL_DIR')) {
    env.WCU_CONTROL_DIR = controlDir;
  }
  const client = new McpTestClient(process.execPath, [path.join(sandboxAppRoot, 'mcp/server.mjs')], { env });
  await client.init();
  const setMockState = async patch => {
    await writeFile(stateFile, JSON.stringify(patch), 'utf8');
  };
  const call = (tool, args = {}) => client.call(PFX + tool, args);
  return {
    dir,
    controlDir,
    allowedDir,
    stateFile,
    logFile,
    activityFile,
    handoffFile,
    client,
    setMockState,
    call,
    readLog: () => readMockLog(logFile),
    close: () => stopClient(client),
  };
}

try {
  await mkdir(sandboxAppRoot, { recursive: true });
  await copyExtensionFixture(sandboxAppRoot);
  await cp(new URL('../mcp', import.meta.url), path.join(sandboxAppRoot, 'mcp'), {
    recursive: true,
    filter: source => !/^FILE_(LOG|INDEX|HISTORY)\./.test(path.basename(String(source))) && !String(source).endsWith('.file-log.lock'),
  });
  await mkdir(path.join(sandboxAppRoot, 'scripts'), { recursive: true });
  await writeFile(path.join(sandboxAppRoot, 'scripts/windows-uia.ps1'), MOCK_PS1, 'utf8');

  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  const port = httpServer.address().port;
  const fixtureUrl = `http://127.0.0.1:${port}/synergy`;

  // ==========================================================================
  // 1. Tool Count Invariants (26 / 12 / 1) & Wave 6 Schema Wiring
  // ==========================================================================
  {
    assert.equal(TOOL_NAMES.length, 26, 'TOOL_NAMES.length must remain strictly 26');
    assert.equal(LITE_TOOL_NAMES.length, 12, 'LITE_TOOL_NAMES.length must remain strictly 12');

    const sbFull = await createSandboxServer('s1-full', { WCU_TOOL_MODE: 'full' });
    try {
      const fullTools = (await sbFull.client.request('tools/list', {})).tools;
      assert.equal(fullTools.length, 26, 'full tools/list must remain 26');
      const shotProps = fullTools.find(t => t.name === PFX + 'screenshot')?.inputSchema?.properties;
      assert.ok(shotProps?.fullPage && shotProps?.monitor && shotProps?.clip && shotProps?.zoom && shotProps?.clipSpace);
      const moveTool = fullTools.find(t => t.name === PFX + 'move_window');
      const moveProps = moveTool?.inputSchema?.properties;
      assert.ok(moveProps?.state && moveProps?.snap && moveProps?.monitor && moveProps?.width && moveProps?.height);
      const treeProps = fullTools.find(t => t.name === PFX + 'accessibility_tree')?.inputSchema?.properties;
      assert.ok(treeProps?.focusQuery && treeProps?.detailLevel && treeProps?.includeDiagnostics);
      const snapProps = fullTools.find(t => t.name === PFX + 'snapshot')?.inputSchema?.properties;
      assert.ok(snapProps?.focusQuery && snapProps?.detailLevel && snapProps?.includeDiagnostics && snapProps?.monitor);

      // move_window state/snap without x,y succeeds; width-only without x,y/state/snap is rejected.
      const maxRes = parsePrimary(await sbFull.call('move_window', { nativeWindowHandle: 101, state: 'maximize' }));
      assert.equal(maxRes.moved, true);
      assert.equal(maxRes.receivedArgs?.state, 'maximize');
      const snapRes = parsePrimary(await sbFull.call('move_window', { nativeWindowHandle: 101, snap: 'left', monitor: 0 }));
      assert.equal(snapRes.moved, true);
      assert.equal(snapRes.receivedArgs?.snap, 'left');
      const badMove = await sbFull.call('move_window', { nativeWindowHandle: 101, width: 800, height: 600 });
      assert.equal(badMove.isError, true);
      assert.match(badMove.content[0].text, /INVALID_ARGUMENTS/);

      // fullPage on desktop is rejected; monitor on desktop screenshot passes.
      const badFullPage = await sbFull.call('screenshot', { nativeWindowHandle: 101, fullPage: true });
      assert.equal(badFullPage.isError, true);
      assert.match(badFullPage.content[0].text, /INVALID_ARGUMENTS/);
      const monShot = parsePrimary(await sbFull.call('screenshot', { scope: 'desktop', monitor: 1 }));
      assert.equal(monShot.receivedArgs?.monitor, 1);
    } finally {
      await sbFull.close();
    }

    const sbLite = await createSandboxServer('s1-lite', { WCU_TOOL_MODE: 'lite', WCU_BROWSER_LANE: 'off' });
    try {
      const liteTools = (await sbLite.client.request('tools/list', {})).tools;
      assert.equal(liteTools.length, 12, 'lite tools/list must remain 12');
    } finally {
      await sbLite.close();
    }

    const sbLazy = await createSandboxServer('s1-lazy', { WCU_TOOL_MODE: 'lazy', WCU_BROWSER_LANE: 'off' });
    try {
      const lazyTools = (await sbLazy.client.request('tools/list', {})).tools;
      assert.equal(lazyTools.length, 1, 'lazy tools/list must remain 1');
      assert.equal(lazyTools[0].name, PFX + 'tools');
    } finally {
      await sbLazy.close();
    }

    results.invariantsAndSchema = 'passed';
  }

  // ==========================================================================
  // 2. R3-02: Cancel Save / Unchanged File / Dialog Disappear = 0 Artifacts;
  //           Real New Create & Real Overwrite = Success
  // ==========================================================================
  {
    const sb = await createSandboxServer('s2-r3-02', { WCU_BROWSER_LANE: 'off' });
    try {
      const saveDialogWindows = [
        { nativeWindowHandle: 101, processId: 7701, processName: 'notepad.exe', name: 'Mock Editor', className: 'Notepad' },
        { nativeWindowHandle: 505, processId: 7701, processName: 'notepad.exe', name: 'Save As', className: '#32770', dialogMeta: { kind: 'file_save', ownerHwnd: 101 } },
      ];
      const existingPath = path.join(sb.allowedDir, 'preexisting-34bytes.txt');
      await writeFile(existingPath, '0123456789abcdef0123456789abcdef\r\n', 'utf8'); // 34 bytes

      // 2A. Click Cancel on Save As pointing at existing file -> 0 artifacts & clears pending.
      await sb.setMockState({ windows: saveDialogWindows, traceControlName: 'Cancel' });
      await sb.call('list_windows', {});
      const setExisting = await sb.call('set_value', { nativeWindowHandle: 505, elementId: 'filename-edit', value: existingPath });
      assert.equal(setExisting.isError, undefined);
      const cancelClick = parsePrimary(await sb.call('click', { nativeWindowHandle: 505, elementId: 'btn-cancel' }));
      assert.equal(cancelClick.registeredArtifact, undefined, 'R3-02: clicking Cancel must NOT register existing file');
      const lwAfterCancel = parsePrimary(await sb.call('list_windows', {}));
      assert.equal(lwAfterCancel.recentArtifacts, undefined, 'R3-02: recentArtifacts must remain empty after Cancel');

      // Even if the file is later modified externally and Save is clicked without re-entering path, cleared pending must stay 0.
      await writeFile(existingPath, 'modified-externally-after-cancel-0001', 'utf8');
      await sb.setMockState({ windows: saveDialogWindows, traceControlName: 'Save' });
      const postCancelClick = parsePrimary(await sb.call('click', { nativeWindowHandle: 505, elementId: 'btn-save' }));
      assert.equal(postCancelClick.registeredArtifact, undefined, 'R3-02: pending save path must be cleared immediately on Cancel');

      // 2B. Clicking Save when existing file is UNCHANGED (write failed / did not write) -> 0 artifacts.
      await sb.setMockState({ windows: saveDialogWindows, traceControlName: 'Save' });
      await sb.call('list_windows', {});
      await sb.call('set_value', { nativeWindowHandle: 505, elementId: 'filename-edit', value: existingPath });
      const unchangedSave = parsePrimary(await sb.call('click', { nativeWindowHandle: 505, elementId: 'btn-save' }));
      assert.equal(unchangedSave.registeredArtifact, undefined, 'R3-02: unchanged pre-existing file must NOT be registered');

      // 2C. Clicking unrelated non-save control (ComboBox/options) -> 0 artifacts.
      await sb.setMockState({ windows: saveDialogWindows, traceControlName: 'Encoding', traceControlType: 'ComboBox' });
      const comboClick = parsePrimary(await sb.call('click', { nativeWindowHandle: 505, elementId: 'cmb-encoding' }));
      assert.equal(comboClick.registeredArtifact, undefined, 'R3-02: non-save control must NOT register artifact');

      // 2D. Dialog disappears unexpectedly before confirm -> reconciled & cleared, 0 artifacts.
      await sb.setMockState({
        windows: [{ nativeWindowHandle: 101, processId: 7701, processName: 'notepad.exe', name: 'Mock Editor', className: 'Notepad' }],
        traceControlName: 'Save',
      });
      await sb.call('list_windows', {});
      await writeFile(existingPath, 'modified-after-dialog-gone-0002', 'utf8');
      const goneClick = parsePrimary(await sb.call('click', { nativeWindowHandle: 505, elementId: 'btn-save' }));
      assert.equal(goneClick.registeredArtifact, undefined, 'R3-02: disappeared dialog must NOT register artifact');

      // 2E. Escape cancel -> clears pending, 0 artifacts.
      await sb.setMockState({ windows: saveDialogWindows });
      await sb.call('list_windows', {});
      await sb.call('set_value', { nativeWindowHandle: 505, elementId: 'filename-edit', value: existingPath });
      const escCancel = parsePrimary(await sb.call('keypress', { nativeWindowHandle: 505, keys: ['Escape'] }));
      assert.equal(escCancel.registeredArtifact, undefined, 'R3-02: Escape must NOT register artifact');

      // 2F. Positive control: Real NEW file creation on Save click -> registered!
      const freshPath = path.join(sb.allowedDir, 'brand-new-output.txt');
      await sb.setMockState({
        windows: saveDialogWindows,
        traceControlName: 'Save',
        writeSaveTarget: freshPath,
        writeSaveContent: 'freshly-saved-document-v1',
      });
      await sb.call('list_windows', {});
      await sb.call('set_value', { nativeWindowHandle: 505, elementId: 'filename-edit', value: freshPath });
      const freshConfirm = parsePrimary(await sb.call('click', { nativeWindowHandle: 505, elementId: 'btn-save' }));
      assert.ok(freshConfirm.registeredArtifact?.id?.startsWith('art_'), 'R3-02: real new file save must register artifact');
      assert.equal(freshConfirm.registeredArtifact.ref, `$artifact:${freshConfirm.registeredArtifact.id}`);
      assert.equal(freshConfirm.registeredArtifact.basename, 'brand-new-output.txt');

      // 2G. Positive control: Real OVERWRITE (content/size changes) on Save Enter -> registered!
      await sb.setMockState({
        windows: saveDialogWindows,
        traceControlName: 'Save',
        writeSaveTarget: existingPath,
        writeSaveContent: 'real-overwrite-content-with-different-length-and-hash-9999',
      });
      await sb.call('list_windows', {});
      await sb.call('set_value', { nativeWindowHandle: 505, elementId: 'filename-edit', value: existingPath });
      const overwriteConfirm = parsePrimary(await sb.call('keypress', { nativeWindowHandle: 505, keys: ['Enter'] }));
      assert.ok(overwriteConfirm.registeredArtifact?.id?.startsWith('art_'), 'R3-02: real overwrite save must register artifact');
      assert.equal(overwriteConfirm.registeredArtifact.basename, 'preexisting-34bytes.txt');

      const lwFinal = parsePrimary(await sb.call('list_windows', {}));
      assert.equal(lwFinal.recentArtifacts?.length, 2, 'only the 2 genuinely saved artifacts should be listed');
      assert.ok(lwFinal.recentArtifacts.every(a => a.ref === `$artifact:${a.id}`));
      results.r302SaveRegistration = 'passed';
    } finally {
      await sb.close();
    }
  }

  // ==========================================================================
  // 3. R3-03 + R3-08 + G4-2 + Focus Concurrency Ordering
  // ==========================================================================
  {
    const focusDir = path.join(root, 's3-focus-unit');
    await mkdir(focusDir, { recursive: true });
    const focusFile = path.join(focusDir, 'handoff-focus.json');
    const ackFile = path.join(focusDir, 'handoff-focus-result.json');
    const handoffFile = path.join(focusDir, 'handoff.json');

    // 3A. R3-03: requestId compatibility + expired / session_mismatch / handoff_mismatch rejection.
    await writeFile(handoffFile, JSON.stringify({
      v: 1,
      state: 'awaiting_human',
      privacyCurtain: true,
      current: { handoffId: 'ho_sess_a_1', sessionId: 'sess_A' },
    }), 'utf8');

    let browserActivateCount = 0;
    let desktopActivateCount = 0;

    // Expired request (> 60s TTL) -> rejected, 0 activation, requestId echoed in ack.
    await writeFile(focusFile, JSON.stringify({
      requestId: 'req-expired-1',
      handoffId: 'ho_sess_a_1',
      sessionId: 'sess_A',
      requestedAt: Date.now() - 120_000,
      where: { surface: 'browser', browserTab: 't1' },
    }), 'utf8');
    const rExpired = await consumeHandoffFocusRequest({
      controlDir: focusDir,
      focusBrowserTab: async () => { browserActivateCount += 1; return { ok: true, focused: true }; },
    });
    assert.equal(rExpired.ok, false);
    assert.equal(rExpired.focused, false);
    assert.equal(rExpired.reason, 'expired');
    assert.equal(browserActivateCount, 0);
    const ackExpired = JSON.parse(await readFile(ackFile, 'utf8'));
    assert.equal(ackExpired.requestId, 'req-expired-1');
    assert.equal(ackExpired.id, 'req-expired-1');
    assert.equal(ackExpired.reason, 'expired');

    // Handoff mismatch -> rejected, 0 activation.
    await writeFile(focusFile, JSON.stringify({
      requestId: 'req-ho-mismatch-1',
      handoffId: 'ho_wrong_99',
      sessionId: 'sess_A',
      requestedAt: Date.now(),
      where: { surface: 'browser', browserTab: 't1' },
    }), 'utf8');
    const rHoMismatch = await consumeHandoffFocusRequest({
      controlDir: focusDir,
      focusBrowserTab: async () => { browserActivateCount += 1; return { ok: true, focused: true }; },
    });
    assert.equal(rHoMismatch.ok, false);
    assert.equal(rHoMismatch.focused, false);
    assert.equal(rHoMismatch.reason, 'handoff_mismatch');
    assert.equal(browserActivateCount, 0);

    // Session mismatch at handoff.json boundary -> rejected, 0 activation.
    await writeFile(focusFile, JSON.stringify({
      requestId: 'req-sess-mismatch-1',
      handoffId: 'ho_sess_a_1',
      sessionId: 'sess_B',
      requestedAt: Date.now(),
      where: { surface: 'browser', browserTab: 't1' },
    }), 'utf8');
    const rSessMismatch = await consumeHandoffFocusRequest({
      controlDir: focusDir,
      focusBrowserTab: async () => { browserActivateCount += 1; return { ok: true, focused: true }; },
    });
    assert.equal(rSessMismatch.ok, false);
    assert.equal(rSessMismatch.focused, false);
    assert.equal(rSessMismatch.reason, 'session_mismatch');
    assert.equal(browserActivateCount, 0);

    // 3B. R3-03 BrowserLane.focusTabByKey ownership check (cross-session / wrong browserId / same session).
    await rm(handoffFile, { force: true });
    const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
    let bringCalls = 0;
    const fakeBrowser = {
      key: 'b1',
      source: 'agent',
      status: 'connected',
      pid: 4444,
      cdp: {
        closed: false,
        send: async (method) => {
          bringCalls += 1;
          return { method };
        },
      },
    };
    const fakeTab = {
      key: 't1a',
      targetId: 'target-1',
      sessionId: 'cdp-sess-1',
      ownerSessionId: 'sess_A',
      closed: false,
      browser: fakeBrowser,
    };
    lane.browsers.set('ws://127.0.0.1:9222/fake', fakeBrowser);
    lane.tabs.set('t1a', fakeTab);
    lane.probeBrowserLiveness = () => ({ status: 'alive' });
    lane.send = async (_tab, method) => {
      bringCalls += 1;
      return { method };
    };

    const viaLane = (tabKey, _target, opts) => lane.focusTabByKey(tabKey, opts);

    // Cross-session -> session_mismatch, 0 bring calls.
    await writeFile(focusFile, JSON.stringify({
      requestId: 'req-lane-cross-sess',
      sessionId: 'sess_B',
      browserId: 'b1',
      requestedAt: Date.now(),
      where: { surface: 'browser', browserTab: 't1a' },
    }), 'utf8');
    const rLaneCross = await consumeHandoffFocusRequest({ controlDir: focusDir, focusBrowserTab: viaLane });
    assert.equal(rLaneCross.ok, false);
    assert.equal(rLaneCross.focused, false);
    assert.equal(rLaneCross.reason, 'session_mismatch');
    assert.equal(bringCalls, 0);

    // Wrong browserId -> browser_mismatch, 0 bring calls.
    await writeFile(focusFile, JSON.stringify({
      requestId: 'req-lane-wrong-browser',
      sessionId: 'sess_A',
      browserId: 'b99',
      requestedAt: Date.now(),
      where: { surface: 'browser', browserTab: 't1a' },
    }), 'utf8');
    const rLaneBrowser = await consumeHandoffFocusRequest({ controlDir: focusDir, focusBrowserTab: viaLane });
    assert.equal(rLaneBrowser.ok, false);
    assert.equal(rLaneBrowser.focused, false);
    assert.equal(rLaneBrowser.reason, 'browser_mismatch');
    assert.equal(bringCalls, 0);

    // Same session + matching browserId -> ok=true, focused=true.
    await writeFile(focusFile, JSON.stringify({
      requestId: 'req-lane-same-sess',
      sessionId: 'sess_A',
      browserId: 'b1',
      requestedAt: Date.now(),
      where: { surface: 'browser', browserTab: 't1a' },
    }), 'utf8');
    const rLaneOk = await consumeHandoffFocusRequest({ controlDir: focusDir, focusBrowserTab: viaLane });
    assert.equal(rLaneOk.ok, true);
    assert.equal(rLaneOk.focused, true);
    assert.equal(bringCalls, 1);

    // 3C. G4-2: Native modal with BOTH nativeWindowHandle & parentBrowserTab prioritizes modal HWND!
    let modalHwndSeen = null;
    await writeFile(focusFile, JSON.stringify({
      requestId: 'req-modal-priority',
      requestedAt: Date.now(),
      where: {
        surface: 'desktop',
        nativeWindowHandle: 605,
        ownerWindowHandle: 900,
        parentBrowserTab: 't1a',
      },
    }), 'utf8');
    const rModal = await consumeHandoffFocusRequest({
      controlDir: focusDir,
      activateDesktopWindow: async target => {
        desktopActivateCount += 1;
        modalHwndSeen = target.nativeWindowHandle;
        return { ok: true, activated: true };
      },
      focusBrowserTab: async () => {
        browserActivateCount += 1;
        return { ok: false, focused: false, suppressed: true, reason: 'os_modal_dialog_active' };
      },
    });
    assert.equal(rModal.kind, 'desktop');
    assert.equal(rModal.focused, true);
    assert.equal(modalHwndSeen, 605);
    assert.equal(desktopActivateCount, 1);
    assert.equal(browserActivateCount, 0, 'modal with nativeWindowHandle+parentBrowserTab must not misroute to suppressed parent tab');

    // 3D. R3-08: 5 desktop focus positive/negative cases.
    const r308Cases = [
      { id: 'r308-ok', res: { ok: true, activated: true }, wantOk: true, wantFocused: true, wantReason: null },
      { id: 'r308-unresponsive', res: { ok: true, activated: false, unresponsive: true }, wantOk: true, wantFocused: false, wantReason: 'window_unresponsive' },
      { id: 'r308-native-unresponsive', res: { ok: true, activated: false, targetResponsive: false }, wantOk: true, wantFocused: false, wantReason: 'window_unresponsive' },
      { id: 'r308-not-activated', res: { ok: true, activated: false }, wantOk: true, wantFocused: false, wantReason: 'not_activated' },
      { id: 'r308-restore-failed', res: { ok: true, activated: false, restoreFailed: true, minimized: true }, wantOk: true, wantFocused: false, wantReason: 'window_restore_failed' },
      { id: 'r308-native-restore-failed', res: { ok: true, activated: false, restored: false, minimized: true }, wantOk: true, wantFocused: false, wantReason: 'window_restore_failed' },
      { id: 'r308-missing-activated', res: { ok: true }, wantOk: true, wantFocused: false, wantReason: 'not_activated' },
    ];
    for (const tc of r308Cases) {
      await writeFile(focusFile, JSON.stringify({
        requestId: tc.id,
        requestedAt: Date.now(),
        target: { nativeWindowHandle: 707 },
      }), 'utf8');
      const out = await consumeHandoffFocusRequest({
        controlDir: focusDir,
        activateDesktopWindow: async () => tc.res,
      });
      assert.equal(out.ok, tc.wantOk, `${tc.id}: ok mismatch`);
      assert.equal(out.focused, tc.wantFocused, `${tc.id}: focused mismatch`);
      assert.equal(out.reason, tc.wantReason, `${tc.id}: reason mismatch`);
      const ack = JSON.parse(await readFile(ackFile, 'utf8'));
      assert.equal(ack.requestId, tc.id);
      assert.equal(ack.focused, tc.wantFocused);
      assert.equal(ack.reason, tc.wantReason);
    }

    // 3E. Concurrency ordering race: slow request A finishes AFTER fast request B -> ack keeps B!
    let releaseSlowA;
    const slowAPromiseGate = new Promise(resolve => { releaseSlowA = resolve; });
    await writeFile(focusFile, JSON.stringify({
      requestId: 'req-race-slow-A',
      requestedAt: Date.now(),
      target: { nativeWindowHandle: 801 },
    }), 'utf8');
    const pSlowA = consumeHandoffFocusRequest({
      controlDir: focusDir,
      activateDesktopWindow: async () => {
        await slowAPromiseGate;
        return { ok: false, activated: false, unresponsive: true };
      },
    });
    // Wait a tick to ensure slow A has consumed the file and registered its ticket.
    await new Promise(resolve => setTimeout(resolve, 20));
    await writeFile(focusFile, JSON.stringify({
      requestId: 'req-race-fast-B',
      requestedAt: Date.now(),
      target: { nativeWindowHandle: 802 },
    }), 'utf8');
    const rFastB = await consumeHandoffFocusRequest({
      controlDir: focusDir,
      activateDesktopWindow: async () => ({ ok: true, activated: true }),
    });
    assert.equal(rFastB.requestId, 'req-race-fast-B');
    assert.equal(rFastB.focused, true);

    // Now let slow A finish late; it MUST NOT overwrite fast B's ack file!
    releaseSlowA();
    const rSlowA = await pSlowA;
    assert.equal(rSlowA.requestId, 'req-race-slow-A');
    assert.equal(rSlowA.focused, false);

    const finalAck = JSON.parse(await readFile(ackFile, 'utf8'));
    assert.equal(finalAck.requestId, 'req-race-fast-B', 'slow request A must never overwrite fast request B ack');
    assert.equal(finalAck.focused, true);
    assert.equal(finalAck.ok, true);

    // An open reader can prevent Windows from replacing the previous ack.
    // Release it after the first publication attempt. Never repeat the action.
    if (process.platform === 'win32') {
      const reader = await open(ackFile, 'r');
      let focused = 0, pending;
      try {
        await writeFile(focusFile, JSON.stringify({ requestId: 'focus-reader', target: { nativeWindowHandle: 803 } }));
        pending = consumeHandoffFocusRequest({
          controlDir: focusDir,
          activateDesktopWindow: async () => { focused++; return { ok: true, activated: true }; },
        });
        await new Promise(resolve => setImmediate(resolve));
      } finally { await reader.close(); }
      assert.equal((await pending).focused, true);
      assert.equal(focused, 1);
      assert.equal(JSON.parse(await readFile(ackFile, 'utf8')).requestId, 'focus-reader');
      assert.equal((await readdir(focusDir)).some(name => name.startsWith('.handoff-focus-result-')), false);
    }
    results.r303R308G42AndRace = 'passed';
  }

  // ==========================================================================
  // 4. R3-08 E2E activate_window (v7.changed !== true when activated:false & lastWindow guard)
  //    + RED-06 (WCU_CONTROL_DIR forwarded from fallback WCU_STATE_FILE)
  // ==========================================================================
  {
    const sb = await createSandboxServer('s4-red06-r308', { WCU_BROWSER_LANE: 'off' }, { omitControlDir: true });
    try {
      // RED-06: Backend child process MUST receive resolved controlDir via WCU_CONTROL_DIR even when omitted.
      const health = parsePrimary(await sb.call('health', {}));
      assert.equal(
        path.resolve(String(health.envControlDir || '')).toLowerCase(),
        path.resolve(sb.controlDir).toLowerCase(),
        'RED-06: spawnBackend must forward resolved controlDir to WCU_CONTROL_DIR',
      );

      // R3-08 unit check: summarizeDesktopEffect must never report changed:true when activated === false even if title changed.
      const effFail = summarizeDesktopEffect(
        'activate_window',
        { ok: true, activated: false, minimized: true, window: { nativeWindowHandle: 202, name: 'Other Window' } },
        { windowHandle: 101, title: 'Mock Editor', processName: 'notepad.exe' },
        { windowHandle: 202, title: 'Other Window', processName: 'notepad.exe' },
        null,
        null,
      );
      assert.equal(effFail.changed, false, 'R3-08: summarizeDesktopEffect must return changed:false when activated===false');
      assert.equal(effFail.noVisibleEffect, true);

      // R3-08 E2E: Successful activation of 101 sets lastWindow and v7.outcome='confirmed'.
      await sb.setMockState({ activateResult: { ok: true, activated: true, window: { nativeWindowHandle: 101, name: 'Mock Editor' } } });
      const actOk = parsePrimary(await sb.call('activate_window', { nativeWindowHandle: 101 }));
      assert.equal(actOk.activated, true);
      assert.equal(actOk.v7?.outcome, 'confirmed');
      assert.equal(actOk.v7?.noVisibleEffect, undefined);

      // Failed activation of 202 (activated:false) MUST report outcome='unconfirmed', noVisibleEffect=true, and NEVER changed:true!
      await sb.setMockState({ activateResult: { ok: true, activated: false, minimized: true, window: { nativeWindowHandle: 202, name: 'Other Window' } } });
      const actFail = parsePrimary(await sb.call('activate_window', { nativeWindowHandle: 202 }));
      assert.equal(actFail.activated, false);
      assert.equal(actFail.verification, 'unconfirmed');
      assert.equal(actFail.v7?.outcome, 'unconfirmed');
      assert.equal(actFail.v7?.noVisibleEffect, true);
      assert.notEqual(actFail.v7?.changed, true, 'R3-08: v7.changed must never be true when activated === false');

      // Verify failed activate_window(202) did not overwrite lastWindow handle (subsequent untargeted click does not target 202).
      const afterFailClick = parsePrimary(await sb.call('click', { elementId: 'btn-after' }));
      assert.notEqual(afterFailClick.deliveredTo?.hwnd, 202, 'R3-08: failed activate_window must not overwrite lastWindow');

      results.red06AndActivateWindowV7 = 'passed';
    } finally {
      await sb.close();
    }
  }

  // ==========================================================================
  // 5. RED-01 (#32770 keypress Ctrl+V / Shift+Insert / char edit blocked)
  //    + G4-3 (modal handoff where includes ownerWindowHandle & parentBrowserTab)
  //    + evict-dead-browser.json consumption
  // ==========================================================================
  {
    const sb = await createSandboxServer('s5-red01-g43-evict', { WCU_DSH_HOST: '1' });
    try {
      const opened = parsePrimary(await sb.call('set_value', { elementId: 'dsh:new-tab', value: fixtureUrl }));
      const tabKey = opened.opened?.id;
      assert.ok(tabKey, 'must open headless browser tab');
      const lwInit = parsePrimary(await sb.call('list_windows', {}));
      const browserPid = lwInit.browserLane?.browsers?.find(b => Number.isInteger(b.processId) && b.processId > 0)?.processId;
      assert.ok(Number.isInteger(browserPid) && browserPid > 0);

      await sb.setMockState({
        windows: [
          { nativeWindowHandle: 101, processId: 7701, processName: 'notepad.exe', name: 'Mock Editor', className: 'Notepad' },
          { nativeWindowHandle: 611, processId: browserPid, processName: 'msedge.exe', name: '要打开“Zoom Meetings”吗？', className: 'Chrome_WidgetWin_1', controlType: 'Dialog', ownerWindowHandle: 910 },
          { nativeWindowHandle: 612, processId: browserPid, processName: 'msedge.exe', name: 'Save As', className: '#32770', dialogMeta: { kind: 'file_save', ownerHwnd: 910 } },
        ],
      });
      await sb.call('list_windows', {});

      // G4-3: External protocol modal handoff where MUST include ownerWindowHandle and parentBrowserTab.
      const extHandoff = parsePrimary(await sb.call('click', { nativeWindowHandle: 611, elementId: 'btn-open' }));
      assert.equal(extHandoff.handoffSuspend, true);
      assert.equal(extHandoff.handoff?.where?.ownerWindowHandle, '910', 'G4-3: handoff.where must include ownerWindowHandle');
      assert.equal(extHandoff.handoff?.where?.parentBrowserTab, tabKey, 'G4-3: handoff.where must include parentBrowserTab');
      assert.ok(extHandoff.handoff?.fallbackVerifyTarget, 'G4-3: handoff must include fallbackVerifyTarget');

      // RED-01: #32770 file dialog blocks Ctrl+V, Shift+Insert, BackSpace, and printable character keypress (0 dispatch).
      const beforeFence = (await sb.readLog()).length;
      for (const badKeys of [['Ctrl', 'V'], ['Shift', 'Insert'], ['BackSpace'], ['a']]) {
        const res = await sb.call('keypress', { nativeWindowHandle: 612, keys: badKeys });
        const payload = parseErrorV7(res);
        assert.equal(payload.code, 'WCU_NATIVE_DIALOG_PATH_DENIED', `RED-01: keypress ${badKeys.join('+')} must be blocked in #32770`);
        assert.equal(payload.v7.dispatch, 'not_sent');
      }
      assert.equal((await sb.readLog()).length, beforeFence, 'RED-01: blocked keypresses must cause 0 backend dispatches');

      // Safe keys (Tab / Escape) remain allowed in #32770.
      const tabRes = await sb.call('keypress', { nativeWindowHandle: 612, keys: ['Tab'] });
      assert.equal(tabRes.isError, undefined, 'Tab navigation must remain allowed in #32770');

      // evict-dead-browser.json polling consumption + result ack file!
      const evictFile = path.join(sb.controlDir, 'evict-dead-browser.json');
      const evictResultFile = path.join(sb.controlDir, 'evict-dead-browser-result.json');
      const liveBrowserKey = lwInit.browserLane?.browsers?.[0]?.id;
      await writeFile(evictFile, JSON.stringify({
        requestId: 'evict-req-e2e-1',
        action: 'evict_dead_browser',
        browserId: liveBrowserKey,
        requestedAt: Date.now(),
      }), 'utf8');
      const deadline = Date.now() + 4000;
      let evictAck = null;
      while (Date.now() < deadline) {
        if (!existsSync(evictFile) && existsSync(evictResultFile)) {
          try {
            evictAck = JSON.parse(await readFile(evictResultFile, 'utf8'));
            if (evictAck?.requestId === 'evict-req-e2e-1') break;
          } catch {}
        }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.ok(evictAck, 'evict-dead-browser.json must be consumed by server poll loop');
      assert.equal(evictAck.requestId, 'evict-req-e2e-1');
      assert.equal(evictAck.ok, true);
      assert.equal(evictAck.evictedCount, 1);

      // Direct unit check of consumeEvictDeadBrowserRequest dedupe & custom callback.
      const unitEvictDir = path.join(root, 's5-evict-unit');
      await mkdir(unitEvictDir, { recursive: true });
      const unitEvictFile = path.join(unitEvictDir, 'evict-dead-browser.json');
      let evictCallbackCount = 0;
      await writeFile(unitEvictFile, JSON.stringify({ requestId: 'evict-u1', browserId: 'b1' }), 'utf8');
      const eu1 = await consumeEvictDeadBrowserRequest({
        controlDir: unitEvictDir,
        evictBrowser: async ({ browserId }) => {
          evictCallbackCount += 1;
          return { ok: true, evictedCount: 1, evictedIds: [browserId], reason: 'evicted' };
        },
      });
      assert.equal(eu1.consumed, true);
      assert.equal(eu1.evictedCount, 1);
      await writeFile(unitEvictFile, JSON.stringify({ requestId: 'evict-u1', browserId: 'b1' }), 'utf8');
      const euDup = await consumeEvictDeadBrowserRequest({
        controlDir: unitEvictDir,
        evictBrowser: async () => { evictCallbackCount += 1; return { ok: true, evictedCount: 1 }; },
      });
      assert.equal(euDup.duplicate, true);
      assert.equal(evictCallbackCount, 1);

      results.red01G43AndEvict = 'passed';
    } finally {
      await sb.close();
    }
  }

  // ==========================================================================
  // 6. G1-2 (Verified download registers with real sessionId, not null)
  //    + G1-1 ($artifact expansion never bypasses upload approval)
  // ==========================================================================
  {
    const approvalSecret = 'w6-test-secret-0123456789abcdef';
    const sb = await createSandboxServer('s6-g1-1-g1-2', {
      WCU_APPROVAL_SECRET: approvalSecret,
    });
    const ledgerFile = path.join(sb.controlDir, 'approval-grants.json');
    const userTabsFile = path.join(sb.controlDir, 'user-tabs.json');
    await sb.close();

    const sbAuth = await createSandboxServer('s6-g1-auth', {
      WCU_APPROVAL_SECRET: approvalSecret,
      WCU_APPROVAL_LEDGER: ledgerFile,
      WCU_USER_TABS_FILE: userTabsFile,
      WCU_ALLOWED_UPLOAD_ROOTS: '',
    });
    try {
      // G1-2: Active session downloads file in real Chromium -> registered in artifacts.json with real sessionId!
      const sidA = 'sess_w6_download_owner';
      const sidB = 'sess_w6_other_session';
      await writeFile(sbAuth.activityFile, JSON.stringify({
        active: true,
        sessionId: sidA,
        turn: 1,
        expiresAt: Date.now() + 120_000,
      }), 'utf8');
      const makeTraceScope = (sessionId, turn) => ({
        sessionId,
        turn,
        sig: signTraceScope(sessionId, turn, approvalSecret),
      });
      const traceA = makeTraceScope(sidA, 1);
      const traceB = makeTraceScope(sidB, 1);

      const opened = parsePrimary(await sbAuth.call('set_value', {
        elementId: 'dsh:new-tab',
        value: fixtureUrl,
        _wcuTraceScope: traceA,
      }));
      const tabKey = opened.opened?.id;
      assert.ok(tabKey, 'must open tab for G1-2 download test');
      const dlLink = parsePrimary(await sbAuth.call('find', {
        browserTab: tabKey,
        query: 'Download File',
        _wcuTraceScope: traceA,
      })).results?.[0]?.id;
      assert.ok(dlLink, 'must locate download link');
      const startReceipt = performance.now(); const report = await sbAuth.call('click', {
        browserTab: tabKey,
        elementId: dlLink,
        _wcuTraceScope: traceA,
      });

      // Wait briefly for verified download artifact registration.
      const artifactsPath = path.join(sbAuth.controlDir, 'artifacts.json');
      let dlArtifact = null;
      const dlDeadline = Date.now() + 6000;
      while (Date.now() < dlDeadline) {
        if (existsSync(artifactsPath)) {
          try {
            const parsed = JSON.parse(await readFile(artifactsPath, 'utf8'));
            const list = Array.isArray(parsed?.entries) ? parsed.entries : (Array.isArray(parsed) ? parsed : []);
            dlArtifact = list.find(e => String(e.basename || '').includes('w6-verified-dl'));
            if (dlArtifact) break;
          } catch {}
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      const result=report.content?.[0]?.text?.startsWith('{')?parsePrimary(report):{};
      console.log("DOWNLOAD_SAMPLE",JSON.stringify({ms: Math.round(performance.now()-startReceipt),error:!!report.isError,items:result.downloads?.map(x=>[x.state,x.file,!!x.artifactId]),match:(await readdir(sbAuth.allowedDir)).filter(f=>f.startsWith('w6-verified-dl')).length,onDisk:existsSync(artifactsPath),registered:!!dlArtifact}));
      assert.ok(dlArtifact, 'G1-2: verified download must be registered in artifacts.json');
      assert.equal(dlArtifact.sessionId, sidA, 'G1-2: registered download must carry real sessionId (never null)');

      // Same session sees it in list_windows.recentArtifacts; other session does NOT, and cross-session $artifact ref is rejected.
      const lwA = parsePrimary(await sbAuth.call('list_windows', { _wcuTraceScope: traceA }));
      assert.equal(lwA.recentArtifacts?.some(a => a.id === dlArtifact.id), true, 'G1-2: owner session must see recent artifact');
      const lwB = parsePrimary(await sbAuth.call('list_windows', { _wcuTraceScope: traceB }));
      assert.equal(lwB.recentArtifacts?.some(a => a.id === dlArtifact.id) ?? false, false, 'G1-2: other session must not see artifact');
      const crossRefRes = await sbAuth.call('set_value', {
        nativeWindowHandle: 101,
        elementId: 'edit-1',
        value: `$artifact:${dlArtifact.id}`,
        _wcuTraceScope: traceB,
      });
      const crossRefPayload = parseErrorV7(crossRefRes);
      assert.equal(crossRefPayload.code, 'WCU_ARTIFACT_SESSION_MISMATCH', 'G1-2: cross-session $artifact ref must be rejected');

      // G1-1: Verify BOTH strict upload-approval security AND legitimate $artifact grant re-binding:
      //  1) Unapproved $artifact upload fails with WCU_APPROVAL_REQUIRED;
      //  2) Forged userTab-only grant (uploads:[]) or mismatched-value grant fails pre-dispatch (WCU_POLICY_DENIED);
      //  3) Genuine host-minted $artifact upload grant targeting the real <input type="file"> succeeds after real-path re-binding.
      const fileInputFind = parsePrimary(await sbAuth.call('find', {
        browserTab: tabKey,
        query: 'file',
        _wcuTraceScope: traceA,
      }));
      const fileInputHit = (fileInputFind.results ?? []).find(r => r.role !== 'link' && !/download/i.test(String(r.name ?? '')))
        ?? (parsePrimary(await sbAuth.call('find', {
          browserTab: tabKey,
          query: '',
          controlType: 'button',
          _wcuTraceScope: traceA,
        })).results ?? [])[0];
      assert.ok(fileInputHit?.id, 'G1-1: must locate real <input type="file"> element on fixture page');
      const uploadTargetId = fileInputHit.id;
      await writeFile(userTabsFile, JSON.stringify({
        [tabKey]: { requiresApproval: true, approved: false, source: 'user' },
      }), 'utf8');
      const unexpandedArgs = { elementId: uploadTargetId, value: `$artifact:${dlArtifact.id}` };

      // 1) No approval grant -> rejected with WCU_APPROVAL_REQUIRED.
      const unapprovedAttempt = await sbAuth.call('set_value', {
        ...unexpandedArgs,
        _wcuTraceScope: traceA,
      });
      assert.equal(unapprovedAttempt.isError, true, 'G1-1: unapproved $artifact upload must fail');
      assert.match(unapprovedAttempt.content[0].text, /WCU_APPROVAL_REQUIRED/, 'G1-1: unapproved $artifact upload must fail with WCU_APPROVAL_REQUIRED');

      // 2a) Forged userTab-only grant (uploads:[]) MUST NOT bypass upload approval.
      const forgedEmptyUploadsGrant = mintGrant(
        PFX + 'set_value',
        unexpandedArgs,
        approvalSecret,
        Date.now(),
        {
          env: { ...process.env, WCU_USER_TABS_FILE: userTabsFile, WCU_ALLOWED_UPLOAD_ROOTS: '' },
          reqs: { uploadEntries: [], workflowRunEntries: [], workflowActionEntries: [] },
        },
      );
      const forgedAttempt = await sbAuth.call('set_value', {
        ...unexpandedArgs,
        _wcuTraceScope: traceA,
        _wcuApproval: forgedEmptyUploadsGrant,
      });
      assert.equal(forgedAttempt.isError, true, 'G1-1: forged userTab-only grant (uploads:[]) must be rejected');
      assert.match(forgedAttempt.content[0].text, /WCU_POLICY_DENIED|WCU_APPROVAL_REQUIRED/, 'G1-1: forged empty-uploads grant must fail closed');

      // 2b) Mismatched grant minted for a non-artifact value MUST NOT approve $artifact upload.
      const mismatchedGrant = mintGrant(
        PFX + 'set_value',
        { elementId: uploadTargetId, value: 'plain-text-not-artifact' },
        approvalSecret,
        Date.now(),
        { env: { ...process.env, WCU_USER_TABS_FILE: userTabsFile, WCU_ALLOWED_UPLOAD_ROOTS: '' } },
      );
      const mismatchedAttempt = await sbAuth.call('set_value', {
        ...unexpandedArgs,
        _wcuTraceScope: traceA,
        _wcuApproval: mismatchedGrant,
      });
      assert.equal(mismatchedAttempt.isError, true, 'G1-1: mismatched non-artifact grant must be rejected');
      assert.match(mismatchedAttempt.content[0].text, /WCU_POLICY_DENIED/, 'G1-1: mismatched grant must fail with WCU_POLICY_DENIED');

      // 3) Genuine host-minted $artifact upload grant re-binds to verified realPath and succeeds!
      const approvedArtifactGrant = mintGrant(
        PFX + 'set_value',
        unexpandedArgs,
        approvalSecret,
        Date.now(),
        { env: { ...process.env, WCU_USER_TABS_FILE: userTabsFile, WCU_ALLOWED_UPLOAD_ROOTS: '' } },
      );
      const approvedUploadRes = await sbAuth.call('set_value', {
        ...unexpandedArgs,
        _wcuTraceScope: traceA,
        _wcuApproval: approvedArtifactGrant,
      });
      assert.notEqual(approvedUploadRes.isError, true, `G1-1: legitimate approved $artifact upload grant must succeed after real-path re-binding, got: ${approvedUploadRes.content?.[0]?.text}`);
      const approvedUploadMeta = parsePrimary(approvedUploadRes);
      assert.equal(approvedUploadMeta.ok, true, 'G1-1: approved $artifact file upload must return ok:true');

      results.g11AndG12 = 'passed';
    } finally {
      await sbAuth.close();
    }
  }

  console.log(JSON.stringify({ passed: true, results }, null, 2));
} finally {
  httpServer.close();
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
