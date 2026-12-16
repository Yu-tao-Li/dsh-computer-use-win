// Live WinForms adversarial & contract test suite for W5-12 Windows UIA Engine & OCR Super-Upgrade.
// All fixture forms set ShowWithoutActivation = true and run in an isolated temp directory;
// no desktop focus is stolen and no physical keyboard/mouse input is dispatched.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { makePrivateTemp } from './private-temp.mjs';
import { psDotSourceCoreReferences } from './netfx-helpers.mjs';

const ownedTmp = !process.argv[2];
const artifacts = process.argv[2]
  ? path.resolve(process.argv[2])
  : await mkdtemp(path.join(os.tmpdir(), 'wcu-v7-w5-uia-'));
const controlDir = path.join(artifacts, 'control');
await mkdir(controlDir, { recursive: true });
makePrivateTemp(artifacts);

const backendScript = path.resolve(import.meta.dirname, '../scripts/windows-uia.ps1');
const powershell = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';
const env = {
  ...process.env,
  TEMP: artifacts,
  TMP: artifacts,
  WCU_INDICATOR: '0',
  WCU_CONTROL_DIR: controlDir,
  WCU_TEST_NO_TAKEOVER: '1',
};

const fixtureScriptPath = path.join(artifacts, 'w5-live-fixture.ps1');
const commandFilePath = path.join(artifacts, 'w5-command.json');

const fixtureScript = `# Isolated non-activating WinForms fixture for W5-12 live engine verification.
param([string]$CommandPath)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
${psDotSourceCoreReferences()}
Add-Type -ReferencedAssemblies (Get-HelperReferences) -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;
public class W5InactiveForm : Form {
  protected override bool ShowWithoutActivation { get { return true; } }
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] public static extern bool EnableWindow(IntPtr hWnd, bool bEnable);
}
'@
[void][W5InactiveForm]::SetProcessDpiAwarenessContext([IntPtr](-4))

$form = New-Object W5InactiveForm
$form.Text = 'WCU W5 Live Fixture'
# Intentionally odd dimensions to exercise integer centerX/centerY rounding.
$form.Width = 501
$form.Height = 363
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.Location = New-Object System.Drawing.Point 140, 120
$form.BackColor = [System.Drawing.Color]::FromArgb(245, 247, 250)

$plain = New-Object System.Windows.Forms.TextBox
$plain.Name = 'plain-edit'
$plain.AccessibleName = 'Plain input'
$plain.Text = 'initial'
$plain.Left = 20; $plain.Top = 20; $plain.Width = 220

$pwd = New-Object System.Windows.Forms.TextBox
$pwd.Name = 'secret-field'
$pwd.AccessibleName = 'Secret code'
$pwd.UseSystemPasswordChar = $true
$pwd.Text = ''
$pwd.Left = 20; $pwd.Top = 60; $pwd.Width = 220

$btn = New-Object System.Windows.Forms.Button
$btn.Name = 'action-btn'
$btn.Text = 'Run action'
$btn.Left = 20; $btn.Top = 100; $btn.Width = 120; $btn.Height = 32
$btn.Add_Click({
  $form.Text = 'WCU W5 Live Fixture [CLICKED]'
  [Console]::WriteLine((@{ event = 'clicked'; title = $form.Text } | ConvertTo-Json -Compress))
})

$chk = New-Object System.Windows.Forms.CheckBox
$chk.Name = 'sync-check'
$chk.Text = 'Enable sync'
$chk.Left = 160; $chk.Top = 104; $chk.Width = 140

# High-contrast calibration panel for crop-zoom verification.
$panel = New-Object System.Windows.Forms.Panel
$panel.Name = 'calib-panel'
$panel.Left = 20; $panel.Top = 150; $panel.Width = 220; $panel.Height = 140
$panel.BackColor = [System.Drawing.Color]::FromArgb(25, 118, 210)

$form.Controls.Add($plain)
$form.Controls.Add($pwd)
$form.Controls.Add($btn)
$form.Controls.Add($chk)
$form.Controls.Add($panel)

$script:modalForm = $null
$script:lastCmdId = 0

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 50
$timer.Add_Tick({
  if (-not [IO.File]::Exists($CommandPath)) { return }
  try { $cmd = [IO.File]::ReadAllText($CommandPath, [Text.Encoding]::UTF8) | ConvertFrom-Json } catch { return }
  if ($cmd.id -eq $script:lastCmdId) { return }
  $script:lastCmdId = $cmd.id
  switch ($cmd.action) {
    'focus-password' {
      $form.ActiveControl = $pwd
      [void]$pwd.Focus()
      [Console]::WriteLine((@{ cmdId = $cmd.id; focused = $pwd.Focused; pwdHwnd = $pwd.Handle.ToInt64(); pwdLength = $pwd.Text.Length } | ConvertTo-Json -Compress))
    }
    'read-state' {
      [Console]::WriteLine((@{
        cmdId = $cmd.id
        plainText = $plain.Text
        pwdLength = $pwd.Text.Length
        checked = $chk.Checked
        title = $form.Text
      } | ConvertTo-Json -Compress))
    }
    'open-modal' {
      if ($null -eq $script:modalForm) {
        $script:modalForm = New-Object W5InactiveForm
        $script:modalForm.Text = 'WCU W5 Modal Blocker'
        $script:modalForm.Width = 260
        $script:modalForm.Height = 140
        $script:modalForm.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
        $script:modalForm.Location = New-Object System.Drawing.Point ($form.Left + 80), ($form.Top + 80)
        $mLbl = New-Object System.Windows.Forms.Label
        $mLbl.Text = 'Confirm action?'
        $mLbl.Left = 20; $mLbl.Top = 20; $mLbl.Width = 200
        $script:modalForm.Controls.Add($mLbl)
        # Simulate genuine Win32 modal lock without stealing desktop foreground focus:
        # disable owner window and show an owned top-level popup so GetLastActivePopup returns modal.
        [void][W5InactiveForm]::EnableWindow($form.Handle, $false)
        $script:modalForm.Show($form)
      }
      [Console]::WriteLine((@{ cmdId = $cmd.id; modalHwnd = $script:modalForm.Handle.ToInt64() } | ConvertTo-Json -Compress))
    }
    'close-modal' {
      if ($null -ne $script:modalForm) {
        $script:modalForm.Close()
        $script:modalForm.Dispose()
        $script:modalForm = $null
      }
      [void][W5InactiveForm]::EnableWindow($form.Handle, $true)
      [Console]::WriteLine((@{ cmdId = $cmd.id; modalClosed = $true } | ConvertTo-Json -Compress))
    }
    'quit' {
      if ($null -ne $script:modalForm) { $script:modalForm.Close(); $script:modalForm.Dispose(); $script:modalForm = $null }
      [void][W5InactiveForm]::EnableWindow($form.Handle, $true)
      $form.Close()
    }
  }
})

$form.Add_Shown({
  [Console]::WriteLine((@{
    ready = $true
    hwnd = $form.Handle.ToInt64()
    pid = $PID
    left = $form.Left
    top = $form.Top
    width = $form.Width
    height = $form.Height
  } | ConvertTo-Json -Compress))
  $timer.Start()
})
[System.Windows.Forms.Application]::Run($form)
$timer.Dispose()
$form.Dispose()
`;

await writeFile(fixtureScriptPath, '\ufeff' + fixtureScript, 'utf8');

function createPersistentUiaClient() {
  const child = spawn(
    powershell,
    ['-NoProfile', '-STA', '-File', backendScript, '-Persistent'],
    { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let buf = '';
  let stderr = '';
  let readyResolve;
  const ready = new Promise((resolve, reject) => {
    readyResolve = { resolve, reject };
  });
  const pending = new Map();
  let nextId = 1;

  child.stderr.on('data', chunk => {
    stderr += chunk.toString('utf8');
  });
  child.stdout.on('data', chunk => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.type === 'ready') {
        readyResolve.resolve(msg);
        continue;
      }
      if (msg.id && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        entry.resolve(msg);
      }
    }
  });
  child.on('exit', code => {
    const err = new Error(`windows-uia.ps1 exited early (code=${code}): ${stderr}`);
    readyResolve.reject(err);
    for (const entry of pending.values()) entry.reject(err);
    pending.clear();
  });

  async function callRaw(action, args = {}) {
    await ready;
    const id = nextId++;
    const p = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
    });
    child.stdin.write(JSON.stringify({ id, action, args }) + '\n');
    return await p;
  }

  async function call(action, args = {}) {
    const res = await callRaw(action, args);
    assert.equal(res.ok, true, `Action ${action} failed: ${JSON.stringify(res)}`);
    return res;
  }

  async function close() {
    try {
      child.stdin.end();
    } catch {}
    for (let i = 0; i < 40 && child.exitCode === null; i++) await delay(50);
    if (child.exitCode === null) child.kill();
  }

  return { ready, call, callRaw, close, getStderr: () => stderr };
}

function collectNodes(node, out = []) {
  if (!node) return out;
  out.push(node);
  for (const child of node.children || []) collectNodes(child, out);
  return out;
}

const fixture = spawn(
  powershell,
  ['-NoProfile', '-STA', '-File', fixtureScriptPath, commandFilePath],
  { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
);
let fixtureReady = null;
const fixtureEvents = [];
let fixtureBuf = '';
let fixtureErr = '';
fixture.stderr.on('data', b => (fixtureErr += b.toString('utf8')));
fixture.stdout.on('data', b => {
  fixtureBuf += b.toString('utf8');
  let nl;
  while ((nl = fixtureBuf.indexOf('\n')) >= 0) {
    const line = fixtureBuf.slice(0, nl).trim();
    fixtureBuf = fixtureBuf.slice(nl + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.ready) fixtureReady = msg;
      else fixtureEvents.push(msg);
    } catch {}
  }
});

let cmdSeq = 1;
async function sendFixtureCommand(action) {
  const id = cmdSeq++;
  for (let attempt = 1; ; attempt++) {
    try {
      await writeFile(commandFilePath, JSON.stringify({ id, action }), 'utf8');
      break;
    } catch (error) {
      if (!['EBUSY', 'EPERM'].includes(error.code) || attempt >= 20) throw error;
      await delay(25);
    }
  }
  for (let i = 0; i < 80; i++) {
    const hit = fixtureEvents.find(e => e.cmdId === id);
    if (hit) return hit;
    await delay(50);
  }
  throw new Error(`Fixture command '${action}' timed out (stderr=${fixtureErr})`);
}

const uia = createPersistentUiaClient();

try {
  await uia.ready;
  for (let i = 0; i < 200 && !fixtureReady; i++) {
    assert.equal(fixture.exitCode, null, `Fixture exited early: ${fixtureErr}`);
    await delay(100);
  }
  assert.ok(fixtureReady, `Fixture did not become ready: ${fixtureErr}`);
  const target = { nativeWindowHandle: fixtureReady.hwnd };

  // --------------------------------------------------------------------------
  // 1. health.privilege + list_windows integer centerX/centerY + move_window cache & clamp
  // --------------------------------------------------------------------------
  const health = await uia.call('health', {});
  assert.ok(health.privilege, `health must expose privilege: ${JSON.stringify(health)}`);
  assert.equal(typeof health.privilege.elevated, 'boolean');
  assert.ok(
    typeof health.privilege.integrityLevel === 'string' && health.privilege.integrityLevel !== 'unknown',
    `health.privilege.integrityLevel must resolve: ${JSON.stringify(health.privilege)}`,
  );

  const list = await uia.call('list_windows', { includeInvisible: false, maxWindows: 100 });
  assert.ok(Array.isArray(list.windows) && list.windows.length > 0);
  for (const w of list.windows) {
    if (w.boundingBox) {
      assert.ok(Number.isInteger(w.boundingBox.centerX), `centerX must be integer: ${JSON.stringify(w.boundingBox)}`);
      assert.ok(Number.isInteger(w.boundingBox.centerY), `centerY must be integer: ${JSON.stringify(w.boundingBox)}`);
    }
  }
  const listedFixture = list.windows.find(w => w.nativeWindowHandle === fixtureReady.hwnd);
  assert.ok(listedFixture, 'Fixture window must appear in list_windows');
  assert.ok(Number.isInteger(listedFixture.boundingBox.centerX));
  assert.ok(Number.isInteger(listedFixture.boundingBox.centerY));

  const newX = listedFixture.boundingBox.x + 35;
  const newY = listedFixture.boundingBox.y + 25;
  const moved = await uia.call('move_window', { ...target, x: newX, y: newY, width: 521, height: 373 });
  assert.equal(moved.moved, true);
  assert.equal(moved.boundingBox.x, newX);
  assert.equal(moved.boundingBox.y, newY);
  assert.ok(moved.windowObservation, 'move_window must refresh window cache observation');
  assert.equal(moved.windowObservation.x, newX, 'Updated cache X must match moved position');
  assert.equal(moved.windowObservation.y, newY, 'Updated cache Y must match moved position');

  const clampedMove = await uia.call('move_window', { ...target, x: -99999, y: -99999 });
  assert.equal(clampedMove.moved, true);
  assert.equal(clampedMove.clamped, true, 'Out-of-monitor coordinates must be clamped to valid work area');
  assert.ok(clampedMove.x > -20000 && clampedMove.y > -20000);
  // Move back to a clean on-screen position for subsequent tests.
  await uia.call('move_window', { ...target, x: 160, y: 120, width: 501, height: 363 });

  // --------------------------------------------------------------------------
  // 2. Real WinForms UseSystemPasswordChar password field: 0-char Class A hard block
  // --------------------------------------------------------------------------
  const fullTree = await uia.call('tree', { ...target, detailLevel: 'full', maxDepth: 5 });
  const nodes = collectNodes(fullTree.tree);
  const pwdNode = nodes.find(n => n.automationId === 'secret-field');
  const plainNode = nodes.find(n => n.automationId === 'plain-edit');
  const btnNode = nodes.find(n => n.automationId === 'action-btn');
  const chkNode = nodes.find(n => n.automationId === 'sync-check');
  assert.ok(pwdNode, 'Password TextBox must be found in UIA tree');
  assert.equal(pwdNode.isPassword, true, 'Convert-ElementInfo must mark password field with isPassword=true');
  assert.equal(pwdNode.value, null, 'Password field value must stay redacted');
  assert.ok(plainNode && btnNode && chkNode, 'Plain edit, button, and checkbox must be present');
  assert.equal(chkNode.toggleState, 'Off', 'Full mode must report cached ToggleState');

  const secretPayload = 'TopSecret_Pass#9876';
  const blockedSetValue = await uia.callRaw('set_value', {
    ...target,
    elementId: pwdNode.id,
    value: secretPayload,
  });
  assert.equal(blockedSetValue.ok, false, 'set_value on password field must be blocked');
  assert.match(blockedSetValue.error, /DESKTOP_PASSWORD_FIELD_BLOCKED/);
  assert.match(blockedSetValue.error, /HIGH_RISK_CLASS_A/);
  assert.ok(!blockedSetValue.error.includes(secretPayload), 'Blocked error must never leak input plaintext');

  // Focus the password field inside the WinForms thread and verify all write paths block with 0 chars.
  const focusInfo = await sendFixtureCommand('focus-password');
  for (const method of ['auto', 'clipboard', 'sendinput']) {
    await sendFixtureCommand('focus-password');
    const blockedType = await uia.callRaw('type_text', {
      ...target,
      text: secretPayload,
      method,
    });
    assert.equal(blockedType.ok, false, `type_text(${method}) on focused password field must be blocked`);
    assert.match(blockedType.error, /DESKTOP_PASSWORD_FIELD_BLOCKED/);
    assert.match(blockedType.error, /HIGH_RISK_CLASS_A/);
    assert.ok(!blockedType.error.includes(secretPayload), `type_text(${method}) error must never leak plaintext`);
  }

  // Background WM_CHAR paths: if the inactive thread holds focus, assert password block directly;
  // if another user foreground window prevented inactive SetFocus, background_unavailable also writes 0 chars
  // and deterministic check #7 asserts Assert-NotPasswordOrCredentialTarget directly on the live pwdHwnd.
  const bgFocus = await sendFixtureCommand('focus-password');
  const blockedBgType = await uia.callRaw('type_text', { ...target, text: secretPayload, method: 'background' });
  assert.equal(blockedBgType.ok, false, 'type_text(background) on password field must never succeed');
  if (bgFocus.focused) {
    assert.match(blockedBgType.error, /DESKTOP_PASSWORD_FIELD_BLOCKED/);
    assert.match(blockedBgType.error, /HIGH_RISK_CLASS_A/);
  } else {
    assert.match(blockedBgType.error, /DESKTOP_PASSWORD_FIELD_BLOCKED|background_unavailable/);
  }

  const blockedBgKey = await uia.callRaw('keypress', { ...target, keys: ['a'], dispatch: 'background' });
  assert.equal(blockedBgKey.ok, false, 'keypress(background) on password field must never succeed');
  if (bgFocus.focused) {
    assert.match(blockedBgKey.error, /DESKTOP_PASSWORD_FIELD_BLOCKED/);
    assert.match(blockedBgKey.error, /HIGH_RISK_CLASS_A/);
  } else {
    assert.match(blockedBgKey.error, /DESKTOP_PASSWORD_FIELD_BLOCKED|background_unavailable/);
  }

  for (const kpArgs of [
    { ...target, keys: ['enter'], dispatch: 'foreground' },
    { ...target, keys: ['ctrl', 'v'], dispatch: 'foreground' },
  ]) {
    await sendFixtureCommand('focus-password');
    const blockedKey = await uia.callRaw('keypress', kpArgs);
    assert.equal(blockedKey.ok, false, `keypress(${JSON.stringify(kpArgs.keys)}) on password field must be blocked`);
    assert.match(blockedKey.error, /DESKTOP_PASSWORD_FIELD_BLOCKED/);
    assert.match(blockedKey.error, /HIGH_RISK_CLASS_A/);
  }

  const stateAfterPwd = await sendFixtureCommand('read-state');
  assert.equal(stateAfterPwd.pwdLength, 0, 'Password field must contain strictly 0 characters after all blocked attempts');

  // --------------------------------------------------------------------------
  // 3. Real WinForms changesSummary & redacted traceMeta (0 plaintext) + ToggleState readback
  // --------------------------------------------------------------------------
  const sentinelPlainValue = 'SENTINEL_PLAIN_VALUE_44918';
  const setPlain = await uia.call('set_value', {
    ...target,
    elementId: plainNode.id,
    value: sentinelPlainValue,
  });
  assert.equal(setPlain.method, 'EM_REPLACESEL');
  assert.equal(typeof setPlain.changesSummary, 'string');
  assert.ok(setPlain.changesSummary.length > 0);
  assert.ok(setPlain.traceMeta, 'set_value must attach traceMeta');
  assert.equal(setPlain.traceMeta.automationId, 'plain-edit');
  assert.equal(setPlain.traceMeta.controlType, 'Edit');
  assert.equal(setPlain.traceMeta.isPassword, false);
  assert.ok(setPlain.traceMeta.processName.endsWith('.exe'), `Expected processName, got ${setPlain.traceMeta.processName}`);
  const traceSerialized = JSON.stringify({
    changesSummary: setPlain.changesSummary,
    traceMeta: setPlain.traceMeta,
  });
  assert.ok(!traceSerialized.includes(sentinelPlainValue), 'changesSummary and traceMeta must contain 0 input plaintext');

  const invoked = await uia.call('invoke', { ...target, elementId: btnNode.id });
  assert.equal(invoked.method, 'BM_CLICK');
  assert.match(invoked.changesSummary, /title changed/i, `Expected title change in changesSummary: ${invoked.changesSummary}`);
  assert.equal(invoked.traceMeta.controlType, 'Button');
  assert.equal(invoked.traceMeta.name, 'Run action');

  await uia.call('click', { ...target, elementId: chkNode.id });
  const chkAfter = await uia.call('element_info', { ...target, elementId: chkNode.id, detailLevel: 'full' });
  assert.equal(chkAfter.element.toggleState, 'On', 'ToggleState readback must reflect On after BM_CLICK');

  // --------------------------------------------------------------------------
  // 4. Real desktop screenshot clip + zoom: 2 coordinate mapping invariant
  // --------------------------------------------------------------------------
  const fullShot = await uia.call('screenshot', { ...target, maxWidth: 0 });
  const srcBounds = fullShot.screenshot.bounds;
  assert.ok(srcBounds.width >= 300 && srcBounds.height >= 200);

  const clipWin = { x: 24, y: 120, width: 180, height: 110 };
  const zoomed = await uia.call('screenshot', {
    ...target,
    clip: clipWin,
    clipSpace: 'window',
    zoom: 2,
  });
  const zs = zoomed.screenshot;
  assert.equal(zs.clipApplied, true);
  assert.equal(zs.zoom, 2);
  assert.equal(zs.imageScale, 2);
  assert.equal(zs.bounds.x, srcBounds.x + clipWin.x);
  assert.equal(zs.bounds.y, srcBounds.y + clipWin.y);
  assert.equal(zs.bounds.width, clipWin.width);
  assert.equal(zs.bounds.height, clipWin.height);
  assert.equal(zs.width, clipWin.width * 2);
  assert.equal(zs.height, clipWin.height * 2);

  // Independently verify real PNG IHDR dimensions on disk.
  const pngBuf = await readFile(zs.path);
  const ihdrW = pngBuf.readUInt32BE(16);
  const ihdrH = pngBuf.readUInt32BE(20);
  assert.equal(ihdrW, clipWin.width * 2, 'Actual PNG width must match 2x zoom');
  assert.equal(ihdrH, clipWin.height * 2, 'Actual PNG height must match 2x zoom');

  // Invariant: screen = bounds.origin + img / imageScale
  const imgCenterX = ihdrW / 2;
  const imgCenterY = ihdrH / 2;
  const mappedX = zs.bounds.x + imgCenterX / zs.imageScale;
  const mappedY = zs.bounds.y + imgCenterY / zs.imageScale;
  assert.equal(mappedX, srcBounds.x + clipWin.x + clipWin.width / 2);
  assert.equal(mappedY, srcBounds.y + clipWin.y + clipWin.height / 2);

  // Same ROI via clipSpace: 'screen'
  const zoomedScreen = await uia.call('screenshot', {
    ...target,
    clip: { x: srcBounds.x + clipWin.x, y: srcBounds.y + clipWin.y, width: clipWin.width, height: clipWin.height },
    clipSpace: 'screen',
    zoom: 2,
  });
  assert.deepEqual(zoomedScreen.screenshot.bounds, zs.bounds);
  assert.equal(zoomedScreen.screenshot.imageScale, 2);
  assert.equal(zoomedScreen.screenshot.clipApplied, true);

  const badZoom = await uia.callRaw('screenshot', { ...target, clip: clipWin, zoom: 5 });
  assert.equal(badZoom.ok, false);
  assert.match(badZoom.error, /INVALID_ARGUMENTS/);

  // --------------------------------------------------------------------------
  // 5. Real WinForms modal dialog blocking parent -> WCU_TARGET_MODAL_BLOCKED
  // --------------------------------------------------------------------------
  const modalOpened = await sendFixtureCommand('open-modal');
  assert.ok(modalOpened.modalHwnd > 0);

  const treeWhileModal = await uia.call('tree', { ...target, maxDepth: 2 });
  assert.ok(treeWhileModal.blockedByModalDialog, 'tree on modal-blocked parent must expose blockedByModalDialog');
  assert.equal(treeWhileModal.blockedByModalDialog.hwnd, modalOpened.modalHwnd);

  const blockedClick = await uia.callRaw('click', {
    ...target,
    x: srcBounds.x + 120,
    y: srcBounds.y + 120,
    dispatch: 'foreground',
  });
  assert.equal(blockedClick.ok, false, 'Clicking modal-blocked parent must be rejected');
  assert.match(blockedClick.error, /WCU_TARGET_MODAL_BLOCKED/);
  assert.ok(
    blockedClick.error.includes(String(modalOpened.modalHwnd)),
    `WCU_TARGET_MODAL_BLOCKED must include modal HWND ${modalOpened.modalHwnd}: ${blockedClick.error}`,
  );
  await sendFixtureCommand('close-modal');

  // --------------------------------------------------------------------------
  // 6. Privacy curtain handoff.json blocks screenshot/ocr/tree/wait_for + disarm_input_hold
  // --------------------------------------------------------------------------
  const handoffFile = path.join(controlDir, 'handoff.json');
  await writeFile(handoffFile, JSON.stringify({ privacyCurtain: true, state: 'awaiting_human' }), 'utf8');

  const curtainShot = await uia.callRaw('screenshot', { ...target });
  assert.equal(curtainShot.ok, false);
  assert.match(curtainShot.error, /WCU_PRIVACY_CURTAIN_ACTIVE/);

  const curtainOcr = await uia.callRaw('ocr', { ...target, query: 'Run' });
  assert.equal(curtainOcr.ok, false);
  assert.match(curtainOcr.error, /WCU_PRIVACY_CURTAIN_ACTIVE/);

  const curtainTree = await uia.callRaw('tree', { ...target, maxDepth: 2 });
  assert.equal(curtainTree.ok, false);
  assert.match(curtainTree.error, /WCU_PRIVACY_CURTAIN_ACTIVE/);

  const waitStart = performance.now();
  const curtainWait = await uia.callRaw('wait_for', { ...target, condition: 'text', query: 'Run', timeoutMs: 5000 });
  assert.equal(curtainWait.ok, false);
  assert.match(curtainWait.error, /WCU_PRIVACY_CURTAIN_ACTIVE/);
  assert.ok(performance.now() - waitStart < 1500, 'wait_for must abort immediately when privacy curtain activates');

  const curtainHealth = await uia.call('health', {});
  assert.equal(curtainHealth.privacyCurtain, true);
  assert.equal(curtainHealth.activeWindow?.redacted, true);

  const disarmed = await uia.call('disarm_input_hold', {});
  assert.equal(disarmed.disarmed, true);
  assert.equal(disarmed.hooksActive, false);

  // Release curtain and confirm capture resumes cleanly.
  await writeFile(handoffFile, JSON.stringify({ privacyCurtain: false, state: 'idle' }), 'utf8');
  const resumedShot = await uia.call('screenshot', { ...target, maxWidth: 400 });
  assert.equal(resumedShot.ok, true);

  // --------------------------------------------------------------------------
  // 7. Deterministic native/OCR micro-suite: Dark-mode OCR + LRU cache +
  //    ProbeWindowStatus + WcuInputHold.Disarm + PrintWindow 36px titlebar guard
  // --------------------------------------------------------------------------
  const psCheck = `
$ErrorActionPreference = 'Stop'
$source = [IO.File]::ReadAllText(${JSON.stringify(backendScript)}, [Text.Encoding]::UTF8)
$tokens = $null; $errs = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$errs)
if ($errs.Count) { throw 'Backend parse failed' }
$env:WCU_DISABLE_PRECOMPILED = '1'
. ${JSON.stringify(path.resolve(import.meta.dirname, '../scripts/native-loader.ps1'))}
$wcuDef = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -eq '$script:WcuCs' }, $true)
Invoke-Expression $wcuDef.Extent.Text
Add-Type -TypeDefinition $script:WcuCs
if ([WindowsComputerUseNative]::ProbeWindowStatus([IntPtr]::Zero, [uint32]100) -ne 'gone') { throw 'Zero HWND must probe as gone' }
if ([WindowsComputerUseNative]::ProbeWindowStatus([IntPtr]([int64]${fixtureReady.hwnd}), [uint32]200) -ne 'responsive') { throw 'Live fixture HWND must probe as responsive' }
# Direct Win32 password HWND detection (ES_PASSWORD / EM_GETPASSWORDCHAR) on live UseSystemPasswordChar TextBox
$pwdHwndPtr = [IntPtr]([int64]${focusInfo.pwdHwnd})
$pwdReply = [UIntPtr]::Zero
$hasPwdStyle = (([WindowsComputerUseNative]::GetWindowLong($pwdHwndPtr, -16) -band 0x0020) -ne 0)
$hasPwdChar = ([WindowsComputerUseNative]::SendMessageTimeout($pwdHwndPtr, 0x00D2, [UIntPtr]::Zero, [IntPtr]::Zero, 3, 100, [ref]$pwdReply) -ne [IntPtr]::Zero -and $pwdReply.ToUInt64() -ne 0)
if (-not ($hasPwdStyle -or $hasPwdChar)) { throw 'Live UseSystemPasswordChar HWND was not detected by Win32 ES_PASSWORD/EM_GETPASSWORDCHAR' }
$cl = [WindowsComputerUseNative]::ClampWindowPosition(-99999, -99999, 400, 300)
if ($cl[2] -ne 1) { throw 'ClampWindowPosition must report clamped=1 for extreme offscreen coords' }
$begun = [WcuInputHold]::Begin(0)
if (-not $begun -or -not [WcuInputHold]::IsHookActive()) { throw 'Hook did not arm' }
$off = [WcuInputHold]::Disarm()
if (-not $off -or [WcuInputHold]::IsHookActive() -or [WcuInputHold]::CurrentState() -ne 0) { throw 'Disarm did not uninstall hooks' }

# Dark-mode OCR preprocessing & 15s frame LRU cache test (Windows PowerShell 5.1)
$ocrStats = @{ tested = $false }
if ($PSVersionTable.PSEdition -ne 'Core') {
  $ocrDef = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -eq '$script:WcuOcrCs' }, $true)
  Invoke-Expression $ocrDef.Extent.Text
  foreach ($fn in @('Remove-TempFile', 'Get-OcrHelper', 'Invoke-Ocr')) {
    $f = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $fn }, $true)
    Invoke-Expression $f.Extent.Text
  }
  Get-OcrHelper
  Add-Type -AssemblyName System.Drawing
  $darkPng = Join-Path $env:TEMP 'w5-dark-mode.png'
  $bmp = New-Object System.Drawing.Bitmap 520, 120
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  try {
    $g.Clear([System.Drawing.Color]::FromArgb(26, 26, 28))
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::ClearTypeGridFit
    $font = New-Object System.Drawing.Font 'Segoe UI', 22, ([System.Drawing.FontStyle]::Regular), ([System.Drawing.GraphicsUnit]::Pixel)
    $brush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(215, 215, 220))
    $g.DrawString('DARK MODE OCR 2026', $font, $brush, 24, 40)
    $font.Dispose(); $brush.Dispose()
    $bmp.Save($darkPng, [System.Drawing.Imaging.ImageFormat]::Png)
  } finally { $g.Dispose(); $bmp.Dispose() }
  $bytes = [IO.File]::ReadAllBytes($darkPng)
  $sw1 = [Diagnostics.Stopwatch]::StartNew()
  $r1 = Invoke-Ocr -PngBytes $bytes
  $sw1.Stop()
  $sw2 = [Diagnostics.Stopwatch]::StartNew()
  $r2 = Invoke-Ocr -PngBytes $bytes
  $sw2.Stop()
  if (($r1.text -replace '\\s','') -notmatch 'DARKMODEOCR2026|DARK') { throw "Dark-mode OCR failed: $($r1.text)" }
  if ($r1.text -cne $r2.text) { throw 'LRU cached OCR output diverged' }

  # Low-contrast dark-mode image (#1E1E1E bg + #64646C text) to verify invert/stretch preprocessing
  $lowDarkPng = Join-Path $env:TEMP 'w5-low-dark.png'
  $bmp2 = New-Object System.Drawing.Bitmap 480, 110
  $g2 = [System.Drawing.Graphics]::FromImage($bmp2)
  try {
    $g2.Clear([System.Drawing.Color]::FromArgb(30, 30, 32))
    $g2.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::ClearTypeGridFit
    $font2 = New-Object System.Drawing.Font 'Segoe UI', 18, ([System.Drawing.FontStyle]::Regular), ([System.Drawing.GraphicsUnit]::Pixel)
    $brush2 = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(95, 95, 102))
    $g2.DrawString('DARK INVERT TEST', $font2, $brush2, 24, 38)
    $font2.Dispose(); $brush2.Dispose()
    $bmp2.Save($lowDarkPng, [System.Drawing.Imaging.ImageFormat]::Png)
  } finally { $g2.Dispose(); $bmp2.Dispose() }
  $rLow = Invoke-Ocr -PngBytes ([IO.File]::ReadAllBytes($lowDarkPng))
  if (($rLow.text -replace '\\s','') -notmatch 'DARK|INVERT|TEST') { throw "Low-contrast dark-mode OCR failed: $($rLow.text)" }
  $ocrStats = @{ tested = $true; text = $r1.text; lowDarkText = $rLow.text; lowDarkPreprocess = $rLow.preprocess; coldMs = $sw1.ElapsedMilliseconds; cachedMs = $sw2.ElapsedMilliseconds }
}

# Verify Try-PrintWindowCapture skips top 36px titlebar and rejects all-black & all-white client areas
Add-Type -AssemblyName System.Drawing
$drawRefs = @([Drawing.Graphics].Assembly.Location, [Drawing.Size].Assembly.Location) | Select-Object -Unique
Add-Type -ReferencedAssemblies $drawRefs -TypeDefinition @'
using System; using System.Drawing;
public static class W5PrintFixture {
  public struct RECT { public int left, top, right, bottom; }
  public static bool AllWhiteClient = false;
  public static bool GetWindowRect(IntPtr h, out RECT r) { r = new RECT { left=0, top=0, right=300, bottom=200 }; return true; }
  public static int DwmGetWindowAttribute(IntPtr h, int attr, out RECT r, int size) { r = new RECT { left=0, top=0, right=300, bottom=200 }; return 0; }
  public static RECT PrintWindowRect(IntPtr h, RECT outer) { return outer; }
  public static bool PrintWindow(IntPtr h, IntPtr hdc, uint flags) {
    using (var g = Graphics.FromHdc(hdc)) {
      g.Clear(AllWhiteClient ? Color.White : Color.Black);
      // Paint a colorful 34px titlebar that previously fooled y=0 sampling!
      g.FillRectangle(Brushes.DodgerBlue, 0, 0, 300, 34);
    }
    return true;
  }
}
'@
foreach ($fn in @('Invoke-Safe', 'Get-ExtendedFrameBounds', 'Try-PrintWindowCapture')) {
  $f = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $fn }, $true)
  . ([scriptblock]::Create($f.Extent.Text.Replace('WindowsComputerUseNative', 'W5PrintFixture')))
}
[W5PrintFixture]::AllWhiteClient = $false
if ($null -ne (Try-PrintWindowCapture 42 300 200)) { throw 'Try-PrintWindowCapture must reject all-black client below 36px titlebar' }
[W5PrintFixture]::AllWhiteClient = $true
if ($null -ne (Try-PrintWindowCapture 42 300 200)) { throw 'Try-PrintWindowCapture must reject all-white client below 36px titlebar' }

@{ ok = $true; hookDisarmed = $true; printWindow36pxGuarded = $true; ocr = $ocrStats } | ConvertTo-Json -Depth 6 -Compress
`;
  const psRes = spawnSync(powershell, ['-NoProfile', '-STA', '-Command', psCheck], {
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60000,
  });
  assert.equal(psRes.status, 0, `Deterministic W5 check failed: ${psRes.stderr || psRes.stdout}`);
  const det = JSON.parse(psRes.stdout.trim().split(/\r?\n/).pop());
  assert.equal(det.ok, true);
  assert.equal(det.hookDisarmed, true);
  if (det.ocr.tested) {
    assert.ok(
      det.ocr.cachedMs <= det.ocr.coldMs + 15 && det.ocr.cachedMs < 60,
      `Expected LRU cache speedup: ${JSON.stringify(det.ocr)}`,
    );
  }

  console.log(
    `PASS v7-w5-uia-engine-live: password 0-char Class A block (set_value/type_text/keypress), crop-zoom 2x PNG+coord invariant, modal WCU_TARGET_MODAL_BLOCKED, changesSummary+redacted traceMeta, integer centerX/centerY & move_window cache/clamp, privacy curtain instant block & disarm_input_hold, dark-mode OCR & LRU cache (${JSON.stringify(det.ocr)})`,
  );
} finally {
  await sendFixtureCommand('quit').catch(() => {});
  await uia.close();
  for (let i = 0; i < 40 && fixture.exitCode === null; i++) await delay(50);
  if (fixture.exitCode === null) fixture.kill();
  if (ownedTmp) {
    await rm(artifacts, { recursive: true, force: true }).catch(() => {});
  }
}
