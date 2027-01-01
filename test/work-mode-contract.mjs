// What each work mode sends the backend, with a recording fake backend: Low
// disruption borrows real input right away, marks its calls so the backend
// holds and replays the user's own input, waits only while the user holds a
// key or button or is in a full-screen app, and never keeps a window in
// front; Foreground keeps it in front for input; a server without DSH
// settings behaves as before; old desktop choices read as Low disruption.
// No desktop input.
import { copyExtensionFixture } from './copy-extension-fixture.mjs';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { McpTestClient } from './mcp-test-client.mjs';
import { normalizeSettings, repairStaleSettings, toolSelectionKey, vmTargetOf } from '../mcp/settings.mjs';

// Settings: the old choices carry over silently, the mode switch needs no new server.
assert.equal(normalizeSettings({}).desktopTarget, 'quiet');
assert.equal(normalizeSettings({ desktopTarget: 'current' }).desktopTarget, 'quiet');
assert.equal(normalizeSettings({ desktopTarget: 'background' }).desktopTarget, 'quiet');
assert.deepEqual(repairStaleSettings({ desktopTarget: 'background' }), { value: { desktopTarget: 'quiet' }, repaired: [], migrated: true });
assert.equal(repairStaleSettings({ desktopTarget: 'fast' }).migrated, false);
assert.equal(toolSelectionKey({ desktopTarget: 'quiet' }), toolSelectionKey({ desktopTarget: 'fast' }));
assert.notEqual(toolSelectionKey({ desktopTarget: 'quiet' }), toolSelectionKey({ desktopTarget: 'hyperv', vmBackend: 'hyperv', hypervVm: 'vm' }));
assert.notEqual(
  toolSelectionKey({ desktopTarget: 'hyperv', vmBackend: 'hyperv', hypervVm: 'vm' }),
  toolSelectionKey({ desktopTarget: 'hyperv', vmBackend: 'winrm', remoteHost: 'vm' }),
);
assert.notEqual(
  toolSelectionKey({ desktopTarget: 'hyperv', vmBackend: 'winrm', remoteHost: '192.168.56.10' }),
  toolSelectionKey({ desktopTarget: 'hyperv', vmBackend: 'winrm', remoteHost: '192.168.56.11' }),
);
assert.equal(normalizeSettings({ desktopTarget: 'fast', browserAttachUser: true }).browserAttachUser, true);
assert.equal(normalizeSettings({ desktopTarget: 'hyperv', browserAttachUser: true }).browserAttachUser, false);
assert.equal(normalizeSettings({ desktopTarget: 'hyperv', vmBackend: 'wsb', browserAttachUser: true }).browserAttachUser, false);
assert.equal(vmTargetOf({ vmBackend: 'wsb', hypervVm: 'A', remoteHost: '10.0.0.1' }), '');
assert.equal(
  toolSelectionKey({ desktopTarget: 'hyperv', vmBackend: 'wsb', hypervVm: 'A', remoteHost: '10.0.0.1' }),
  toolSelectionKey({ desktopTarget: 'hyperv', vmBackend: 'wsb', hypervVm: 'B', remoteHost: '10.0.0.2' }),
);
assert.notEqual(
  toolSelectionKey({ desktopTarget: 'hyperv', vmBackend: 'wsb' }),
  toolSelectionKey({ desktopTarget: 'hyperv', vmBackend: 'hyperv', hypervVm: '' }),
);

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-work-mode-'));
await copyExtensionFixture(root);
await cp(new URL('../mcp', import.meta.url), path.join(root, 'mcp'), { recursive: true, filter: source => !/^FILE_(LOG|INDEX|HISTORY)\./.test(path.basename(String(source))) && !String(source).endsWith('.file-log.lock') });
await mkdir(path.join(root, 'scripts'));
const log = path.join(root, 'requests.jsonl');
await writeFile(path.join(root, 'scripts/windows-uia.ps1'), `param([switch]$Persistent)
[Console]::WriteLine((@{type='ready';protocol=1;pid=$PID}|ConvertTo-Json -Compress))
while($null -ne ($line=[Console]::In.ReadLine())) {
  [IO.File]::AppendAllText($env:WCU_FAKE_LOG, $line + [char]10)
  $r=$line | ConvertFrom-Json
  if ($r.action -eq 'input_state') {
    if ($env:WCU_FAKE_INPUT_STATE_ERROR) {
      [Console]::WriteLine((@{id=$r.id;ok=$false;error=$env:WCU_FAKE_INPUT_STATE_ERROR} | ConvertTo-Json -Compress)); continue
    }
    $st = @{id=$r.id;ok=$true;action='input_state';held=($env:WCU_FAKE_HELD -eq '1');fullscreen=($env:WCU_FAKE_FULLSCREEN -eq '1');notification=5;foreground=[long]$env:WCU_FAKE_FOREGROUND}
    if ($env:WCU_FAKE_RECENT_KEY_AGE_MS -ne $null -and $env:WCU_FAKE_RECENT_KEY_AGE_MS -ne '') { $st.recentUserKeyAgeMs = [int]$env:WCU_FAKE_RECENT_KEY_AGE_MS }
    if ($env:WCU_FAKE_TARGET_ALIVE -eq '0') { $st.targetAlive = $false }
    if ($env:WCU_FAKE_TARGET_MINIMIZED -eq '1') { $st.targetMinimized = $true }
    if ($env:WCU_FAKE_HELD_ONCE -eq '1') {
      $cnt = if (Test-Path ($env:WCU_FAKE_LOG + '.held')) { [int](Get-Content ($env:WCU_FAKE_LOG + '.held') -Raw) } else { 0 }
      Set-Content ($env:WCU_FAKE_LOG + '.held') ([string]($cnt + 1))
      if ($cnt -eq 0) { $st.held = $true }
    }
    [Console]::WriteLine(($st | ConvertTo-Json -Compress)); continue
  }
  if ($r.action -eq 'list_windows' -and $env:WCU_FAKE_MINIMIZED_HWND) {
    [Console]::WriteLine((@{id=$r.id;ok=$true;action='list_windows';windows=@(@{name='Min Win';className='Notepad';processId=4100;processName='notepad.exe';nativeWindowHandle=[long]$env:WCU_FAKE_MINIMIZED_HWND;minimized=$true})} | ConvertTo-Json -Depth 10 -Compress)); continue
  }
  if ($r.action -eq 'list_windows' -and $env:WCU_FAKE_BATCH_HWND) {
    [Console]::WriteLine((@{id=$r.id;ok=$true;action='list_windows';windows=@(@{name='Batch Win';className='Notepad';processId=4100;processName='notepad.exe';nativeWindowHandle=[long]$env:WCU_FAKE_BATCH_HWND})} | ConvertTo-Json -Depth 10 -Compress)); continue
  }
  if ($r.action -eq 'find' -and $env:WCU_FAKE_BATCH_HWND) {
    [Console]::WriteLine((@{id=$r.id;ok=$true;action='find';results=@(@{id='uia:rt:ok';name='Ready';controlType='Text'})} | ConvertTo-Json -Depth 10 -Compress)); continue
  }
  [Console]::WriteLine((@{id=$r.id;ok=$true;action=$r.action;verification='sent';windows=@()} | ConvertTo-Json -Depth 20 -Compress))
}
`);

async function session(env, run) {
  await rm(log, { force: true });
  const client = new McpTestClient(process.execPath, [path.join(root, 'mcp/server.mjs')], {
    env: { ...process.env, NODE_ENV: 'test', WCU_TEST_NO_TAKEOVER: '1', WCU_BROWSER_LANE: 'off', WCU_FAKE_LOG: log, WCU_FAKE_HELD: '0', WCU_FAKE_FULLSCREEN: '0', WCU_FAKE_FOREGROUND: '1', WCU_SETTINGS_JSON: undefined, WCU_WORK_MODE: undefined, ...env },
  });
  try {
    await client.init();
    await run(async (name, args) => client.call('windows_computer_use_' + name, args));
  } finally { client.close(); }
}
const sent = async () => (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
const data = result => JSON.parse(result.content[0].text);

// Low disruption: one look at the user's state (no idle wait), then the click,
// marked so the backend holds the user's input, and not kept in front.
await session({ WCU_SETTINGS_JSON: JSON.stringify({ desktopTarget: 'quiet' }) }, async call => {
  assert.equal(data(await call('health', {})).workMode, 'quiet');
  await rm(log, { force: true });
  const started = Date.now();
  assert.ok(!(await call('click', { x: 5, y: 5, activate: true })).isError);
  assert.ok(Date.now() - started < 1500, 'no pause before real input');
  const requests = await sent();
  assert.deepEqual(requests.map(request => request.action), ['input_state', 'click']);
  assert.equal(requests[1].args.activate, false);
  assert.equal(requests[1].args._wcuLowDisruption, true);
  // A background-first element action checks nothing first; it is marked, so a
  // window its app keeps in front is guarded.
  await rm(log, { force: true });
  assert.ok(!(await call('invoke', { elementId: 'uia:rt:1.2.3' })).isError);
  const background = await sent();
  assert.deepEqual(background.map(request => request.action), ['invoke']);
  assert.equal(background[0].args._wcuLowDisruption, true);
  // activate_window stays an explicit request to bring a window forward.
  await rm(log, { force: true });
  assert.ok(!(await call('activate_window', { nativeWindowHandle: 4242 })).isError);
  assert.deepEqual((await sent()).map(request => request.action), ['input_state', 'activate_window']);
});

// Old saved choices are Low disruption.
for (const desktopTarget of ['current', 'background']) {
  await session({ WCU_SETTINGS_JSON: JSON.stringify({ desktopTarget }) }, async call => {
    assert.equal(data(await call('health', {})).workMode, 'quiet');
  });
}

// A key or button the user keeps holding: nothing is sent, and the agent is told why.
await session({ WCU_SETTINGS_JSON: JSON.stringify({ desktopTarget: 'quiet' }), WCU_FAKE_HELD: '1', WCU_TEST_HELD_LIMIT_MS: '700' }, async call => {
  const result = await call('click', { x: 5, y: 5 });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /WCU_USER_INPUT_HELD/);
  assert.ok(!(await sent()).some(request => request.action === 'click'), 'no input while the user holds a key');
});

// A full-screen app or presentation in front: real input waits, then gives up;
// in the full-screen window DSH works in itself, it goes ahead.
await session({ WCU_SETTINGS_JSON: JSON.stringify({ desktopTarget: 'quiet' }), WCU_FAKE_FULLSCREEN: '1', WCU_FAKE_FOREGROUND: '4242', WCU_TEST_FULLSCREEN_LIMIT_MS: '700' }, async call => {
  const result = await call('click', { x: 5, y: 5 });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /WCU_USER_FULLSCREEN/);
  assert.ok(!(await sent()).some(request => request.action === 'click'), 'no input over the user\'s full-screen app');
  await rm(log, { force: true });
  assert.ok(!(await call('click', { x: 5, y: 5, nativeWindowHandle: 4242 })).isError);
  assert.deepEqual((await sent()).map(request => request.action), ['input_state', 'click']);
});

// Continuous user typing (#45): foreground borrow defers and refuses with
// WCU_USER_BUSY instead of stealing focus, while background invoke still runs.
await session({
  WCU_SETTINGS_JSON: JSON.stringify({ desktopTarget: 'quiet' }),
  WCU_FAKE_RECENT_KEY_AGE_MS: '100',
  WCU_TEST_ACTIVE_KEY_GAP_MS: '700',
  WCU_TEST_BUSY_LIMIT_MS: '500',
}, async call => {
  const blocked = await call('click', { x: 5, y: 5 });
  assert.equal(blocked.isError, true);
  assert.match(blocked.content[0].text, /WCU_USER_BUSY/);
  assert.ok(!(await sent()).some(request => request.action === 'click'), 'no foreground click during continuous typing');
  await rm(log, { force: true });
  assert.ok(!(await call('invoke', { elementId: 'uia:rt:1.2.3' })).isError, 'background invoke is unaffected while user types');
  assert.deepEqual((await sent()).map(request => request.action), ['invoke']);
});

// Target closing while waiting for user input to pause (#45/#82): refuse INPUT_TARGET_LOST.
await rm(log + '.held', { force: true });
await session({
  WCU_SETTINGS_JSON: JSON.stringify({ desktopTarget: 'quiet' }),
  WCU_FAKE_HELD_ONCE: '1',
  WCU_FAKE_TARGET_ALIVE: '0',
}, async call => {
  const lost = await call('click', { x: 5, y: 5, nativeWindowHandle: 7777 });
  assert.equal(lost.isError, true);
  assert.match(lost.content[0].text, /INPUT_TARGET_LOST/);
  assert.ok(!(await sent()).some(request => request.action === 'click'), 'no click after target closed during wait');
});

// Minimized window in quiet mode (#82): activate:true must NOT trigger server autoRestoredMinimized.
await session({
  WCU_SETTINGS_JSON: JSON.stringify({ desktopTarget: 'quiet' }),
  WCU_FAKE_MINIMIZED_HWND: '4040',
}, async call => {
  assert.ok(!(await call('list_windows', {})).isError);
  await rm(log, { force: true });
  const res = await call('keypress', { nativeWindowHandle: 4040, keys: ['a'], activate: true });
  assert.ok(!res.isError);
  const reqs = await sent();
  assert.equal(reqs.filter(r => r.action === 'activate_window').length, 0, 'quiet mode must not auto-restore minimized window before Start-Input');
  assert.notEqual(data(res).autoRestored, true);
});

// input_state failure fails closed without leaking raw backend diagnostics (#45).
await session({
  WCU_SETTINGS_JSON: JSON.stringify({ desktopTarget: 'quiet' }),
  WCU_FAKE_INPUT_STATE_ERROR: 'C:\\secret\\internal\\diag.ps1 failed',
}, async call => {
  const res = await call('click', { x: 5, y: 5 });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /WCU_USER_STATE_UNAVAILABLE/);
  assert.doesNotMatch(res.content[0].text, /secret|diag\.ps1/i, 'must not leak raw backend error path');
  assert.ok(!(await sent()).some(r => r.action === 'click'), 'must not dispatch click when input_state fails');
});

// Target closed or minimized even at 0ms wait (#45/#82): refuse immediately without sending input.
await session({
  WCU_SETTINGS_JSON: JSON.stringify({ desktopTarget: 'quiet' }),
  WCU_FAKE_TARGET_ALIVE: '0',
}, async call => {
  const lost = await call('click', { x: 5, y: 5, nativeWindowHandle: 7778 });
  assert.equal(lost.isError, true);
  assert.match(lost.content[0].text, /INPUT_TARGET_LOST/);
  assert.ok(!(await sent()).some(request => request.action === 'click'), 'no click when target is already gone at 0ms wait');
});
await session({
  WCU_SETTINGS_JSON: JSON.stringify({ desktopTarget: 'quiet' }),
  WCU_FAKE_TARGET_MINIMIZED: '1',
}, async call => {
  const minBlocked = await call('keypress', { keys: ['a'], nativeWindowHandle: 7779 });
  assert.equal(minBlocked.isError, true);
  assert.match(minBlocked.content[0].text, /WCU_TARGET_MINIMIZED/);
  assert.ok(!(await sent()).some(request => request.action === 'keypress'), 'no keypress when target is minimized at 0ms wait');
  await rm(log, { force: true });
  assert.ok(!(await call('activate_window', { nativeWindowHandle: 7779 })).isError, 'activate_window remains allowed on minimized target');
  assert.deepEqual((await sent()).map(r => r.action), ['input_state', 'activate_window']);
});

// Desktop batch wait -> expect -> foreground write rechecks safe moment before the write (#45).
await session({
  WCU_SETTINGS_JSON: JSON.stringify({ desktopTarget: 'quiet' }),
  WCU_FAKE_BATCH_HWND: '5050',
}, async call => {
  await rm(log, { force: true });
  const res = await call('batch', {
    nativeWindowHandle: 5050,
    finalObservation: 'none',
    steps: [
      { action: 'click', arguments: { x: 5, y: 5 } },
      { action: 'wait', arguments: { milliseconds: 20 } },
      { action: 'expect', target: { name: 'Ready' }, arguments: { count: 1 } },
      { action: 'keypress', arguments: { keys: ['a'] } },
    ],
  });
  assert.ok(!res.isError, res.content[0].text);
  const actions = (await sent()).map(r => r.action);
  const keyIdx = actions.lastIndexOf('keypress');
  const findIdx = actions.lastIndexOf('find');
  const recheckIdx = actions.lastIndexOf('input_state');
  assert.ok(keyIdx > findIdx && recheckIdx > findIdx && recheckIdx < keyIdx, `expected input_state recheck between expect(find) and keypress: ${JSON.stringify(actions)}`);
});

// Standalone desktop batch timed expect (without wait) -> foreground write must also recheck safe moment (#45).
await session({
  WCU_SETTINGS_JSON: JSON.stringify({ desktopTarget: 'quiet' }),
  WCU_FAKE_BATCH_HWND: '5050',
}, async call => {
  await rm(log, { force: true });
  const res = await call('batch', {
    nativeWindowHandle: 5050,
    finalObservation: 'none',
    steps: [
      { action: 'click', arguments: { x: 5, y: 5 } },
      { action: 'expect', arguments: { target: { name: 'Ready' }, count: 1, timeoutMs: 1000 } },
      { action: 'keypress', arguments: { keys: ['a'] } },
    ],
  });
  assert.ok(!res.isError, res.content[0].text);
  const actions = (await sent()).map(r => r.action);
  const keyIdx = actions.lastIndexOf('keypress');
  const findIdx = actions.lastIndexOf('find');
  const recheckIdx = actions.lastIndexOf('input_state');
  assert.ok(keyIdx > findIdx && recheckIdx > findIdx && recheckIdx < keyIdx, `expected input_state recheck after standalone timed desktop expect(find) and before keypress: ${JSON.stringify(actions)}`);
});

// Foreground: input keeps its window in front; reads do not; nothing is checked first.
await session({ WCU_SETTINGS_JSON: JSON.stringify({ desktopTarget: 'fast' }) }, async call => {
  assert.equal(data(await call('health', {})).workMode, 'fast');
  await rm(log, { force: true });
  assert.ok(!(await call('click', { x: 5, y: 5 })).isError);
  assert.ok(!(await call('invoke', { elementId: 'uia:rt:1.2.3', nativeWindowHandle: 4242 })).isError);
  assert.ok(!(await call('find', { query: 'Save', nativeWindowHandle: 4242, ocrFallback: false })).isError);
  const requests = await sent();
  assert.deepEqual(requests.map(request => request.action), ['click', 'invoke', 'find']);
  assert.equal(requests[0].args.activate, true);
  assert.equal(requests[1].args.activate, true);
  assert.equal(requests[2].args.activate, false);
  assert.ok(requests.every(request => request.args._wcuLowDisruption === undefined));
});

// Without DSH settings the server behaves as before.
await session({}, async call => {
  assert.equal(data(await call('health', {})).workMode, 'direct');
  await rm(log, { force: true });
  assert.ok(!(await call('click', { x: 5, y: 5, activate: true })).isError);
  assert.ok(!(await call('click', { x: 5, y: 5 })).isError);
  const requests = await sent();
  assert.deepEqual(requests.map(request => request.action), ['click', 'click']);
  assert.equal(requests[0].args.activate, true);
  assert.equal(requests[1].args.activate, false);
  assert.ok(requests.every(request => request.args._wcuLowDisruption === undefined));
});

console.log(JSON.stringify({ passed: true, quietBorrowsAtOnce: true, quietMarksHold: true, heldKeyRefused: true, fullscreenRefused: true, activeTypingRefused: true, targetLostAfterWaitRefused: true, zeroWaitTargetGuard: true, quietNoAutoRestoreMinimized: true, standaloneTimedExpectRechecked: true, foregroundKeepsFront: true, directUnchanged: true, legacyChoicesMigrated: true }));
