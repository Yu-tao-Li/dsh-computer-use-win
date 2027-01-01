// One-shot CI diagnostic for Case 1C cold-start (pwsh.exe vs powershell.exe).
// Distinguishes preparation consuming the 1.76s typing window (premise drift)
// from a real cold-start missed interception.
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpTestClient } from './mcp-test-client.mjs';

const powershell = process.env.WINDOWS_CU_POWERSHELL || 'pwsh.exe';
const mode = process.env.DIAG_MODE || 'raw'; // 'raw' or 'anchored'
const runIdx = process.env.DIAG_RUN || '1';
const checkout = fileURLToPath(new URL('../', import.meta.url));
const dir = await mkdtemp(path.join(os.tmpdir(), 'wcu-diag-1c-'));

const fixtureScript = path.join(dir, 'fixture.ps1');
await writeFile(fixtureScript, String.raw`param([string]$Dir)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class Diag1CFixture {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr w);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr w);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w, out uint pid);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint from, uint to, bool attach);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
  public static bool Front(IntPtr window) {
    IntPtr front = GetForegroundWindow(); uint pid;
    uint thread = front == IntPtr.Zero ? 0 : GetWindowThreadProcessId(front, out pid), own = GetCurrentThreadId();
    bool attached = thread != 0 && thread != own && AttachThreadInput(own, thread, true);
    try { BringWindowToTop(window); SetForegroundWindow(window); } finally { if (attached) AttachThreadInput(own, thread, false); }
    return GetForegroundWindow() == window;
  }
}
'@
[void][Diag1CFixture]::SetProcessDpiAwarenessContext([IntPtr](-4))

$script:events = @{
  userAFirstCharAt = $null
  userALastCharAt = $null
  targetBEarliestActivatedAt = $null
  targetBEarliestTextAt = $null
}

function New-Box([string]$Name, [string]$Title, [int]$X, [int]$Y) {
  $form = New-Object System.Windows.Forms.Form
  $form.Text = $Title
  $form.StartPosition = 'Manual'
  $form.Location = New-Object System.Drawing.Point $X, $Y
  $form.Size = New-Object System.Drawing.Size 360, 220
  $edit = New-Object System.Windows.Forms.TextBox
  $edit.Multiline = $true
  $edit.AccessibleName = "$Title Edit"
  $edit.Location = New-Object System.Drawing.Point 10, 10
  $edit.Size = New-Object System.Drawing.Size 320, 120
  if ($Name -eq 'userA') {
    $edit.Add_TextChanged({
      param($s, $e)
      if ($s.Text.Length -gt 0) {
        $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        if ($null -eq $script:events.userAFirstCharAt) { $script:events.userAFirstCharAt = $now }
        $script:events.userALastCharAt = $now
      }
    })
  } elseif ($Name -eq 'targetB') {
    $form.Add_Activated({
      $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
      if ($null -eq $script:events.targetBEarliestActivatedAt) { $script:events.targetBEarliestActivatedAt = $now }
    })
    $edit.Add_TextChanged({
      param($s, $e)
      if ($s.Text.Length -gt 0 -and $null -eq $script:events.targetBEarliestTextAt) {
        $script:events.targetBEarliestTextAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
      }
    })
  }
  $form.Controls.Add($edit)
  return @{ form = $form; edit = $edit }
}

$wins = @{
  userA   = (New-Box 'userA' 'WCU Diag UserA' 40 60)
  targetB = (New-Box 'targetB' 'WCU Diag TargetB' 430 60)
}
$wins.targetB.form.Show()
$wins.userA.form.Show()
$script:last = 0

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 20
$timer.Add_Tick({
  $file = Join-Path $Dir 'command.json'
  if (-not [IO.File]::Exists($file)) { return }
  try { $cmd = [IO.File]::ReadAllText($file) | ConvertFrom-Json } catch { return }
  if ($cmd.id -eq $script:last) { return }
  $script:last = $cmd.id
  $res = @{ id = $cmd.id; ok = $true }
  switch ($cmd.action) {
    'front' {
      $w = $wins[$cmd.name]
      $res.front = [Diag1CFixture]::Front($w.form.Handle)
      [void]$w.edit.Focus()
      $res.foreground = [Diag1CFixture]::GetForegroundWindow().ToInt64()
    }
    'reset_events' {
      $wins.userA.edit.Text = ''
      $wins.targetB.edit.Text = ''
      $script:events.userAFirstCharAt = $null
      $script:events.userALastCharAt = $null
      $script:events.targetBEarliestActivatedAt = $null
      $script:events.targetBEarliestTextAt = $null
    }
    'read' {
      $res.foreground = [Diag1CFixture]::GetForegroundWindow().ToInt64()
      $res.events = $script:events
      $res.userAText = $wins.userA.edit.Text
      $res.targetBText = $wins.targetB.edit.Text
    }
    'exit' {
      $timer.Stop()
      foreach ($k in $wins.Keys) { if (-not $wins[$k].form.IsDisposed) { $wins[$k].form.Close() } }
      [System.Windows.Forms.Application]::ExitThread()
    }
  }
  [Console]::WriteLine(($res | ConvertTo-Json -Depth 6 -Compress))
})
$timer.Start()
[Console]::WriteLine((@{
  ready = $true
  userAHwnd = $wins.userA.form.Handle.ToInt64()
  targetBHwnd = $wins.targetB.form.Handle.ToInt64()
} | ConvertTo-Json -Compress))
[System.Windows.Forms.Application]::Run()
`, 'utf8');

const rawTypistScript = path.join(dir, 'typist-raw.ps1');
await writeFile(rawTypistScript, String.raw`param([string]$Text, [int]$DelayMs)
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class DiagTypistRaw {
  [StructLayout(LayoutKind.Sequential)] struct KeyInput { public ushort vk, scan; public uint flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct MouseInput { public int dx, dy; public uint data, flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] struct Union { [FieldOffset(0)] public MouseInput mouse; [FieldOffset(0)] public KeyInput key; }
  [StructLayout(LayoutKind.Sequential)] struct Input { public uint type; public Union u; }
  [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] inputs, int size);
  public static uint Type(char c) {
    var down = new Input(); down.type = 1; down.u.key.scan = c; down.u.key.flags = 4;
    var up = down; up.u.key.flags = 6;
    return SendInput(2, new Input[] { down, up }, Marshal.SizeOf(typeof(Input)));
  }
}
'@
[Console]::WriteLine((@{ typing = $true; startedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress))
$sent = 0
foreach ($c in $Text.ToCharArray()) {
  $sent += [DiagTypistRaw]::Type($c)
  Start-Sleep -Milliseconds $DelayMs
}
[Console]::WriteLine((@{ done = $true; sent = $sent; text = $Text; finishedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress))
`, 'utf8');

const anchoredTypistScript = path.join(dir, 'typist-anchored.ps1');
await writeFile(anchoredTypistScript, String.raw`param([string]$AnchorFile, [int]$DelayMs, [int]$AfterAnchorChars, [int]$MaxChars)
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class DiagTypistAnc {
  [StructLayout(LayoutKind.Sequential)] struct KeyInput { public ushort vk, scan; public uint flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct MouseInput { public int dx, dy; public uint data, flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] struct Union { [FieldOffset(0)] public MouseInput mouse; [FieldOffset(0)] public KeyInput key; }
  [StructLayout(LayoutKind.Sequential)] struct Input { public uint type; public Union u; }
  [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] inputs, int size);
  public static uint Type(char c) {
    var down = new Input(); down.type = 1; down.u.key.scan = c; down.u.key.flags = 4;
    var up = down; up.u.key.flags = 6;
    return SendInput(2, new Input[] { down, up }, Marshal.SizeOf(typeof(Input)));
  }
}
'@
$alphabet = 'abcdefghijklmnopqrstuvwxyz'
$sb = New-Object System.Text.StringBuilder
$anchorSeenAt = $null
$remaining = -1
[Console]::WriteLine((@{ typing = $true; startedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress))
for ($i = 0; $i -lt $MaxChars; $i++) {
  $ch = $alphabet[$i % $alphabet.Length]
  [void][DiagTypistAnc]::Type($ch)
  [void]$sb.Append($ch)
  if ($null -eq $anchorSeenAt -and [IO.File]::Exists($AnchorFile)) {
    $anchorSeenAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $remaining = $AfterAnchorChars
  } elseif ($remaining -gt 0) {
    $remaining--
    if ($remaining -eq 0) { break }
  }
  Start-Sleep -Milliseconds $DelayMs
}
[Console]::WriteLine((@{ done = $true; text = $sb.ToString(); anchorSeenAt = $anchorSeenAt; finishedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress))
`, 'utf8');

function wireLines(child, list) {
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try { list.push(JSON.parse(line)); } catch {}
    }
  });
}
function waitFor(list, pred, ms, label) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const t = setInterval(() => {
      const hit = list.find(pred);
      if (hit) { clearInterval(t); resolve(hit); }
      else if (Date.now() - start > ms) { clearInterval(t); reject(new Error('Timeout waiting for ' + label)); }
    }, 20);
  });
}

const fixLines = [];
const fixture = spawn(powershell, ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', fixtureScript, '-Dir', dir], { windowsHide: false });
wireLines(fixture, fixLines);
let cmdId = 0;
async function ask(action, extra = {}) {
  const id = ++cmdId;
  await writeFile(path.join(dir, 'command.json'), JSON.stringify({ id, action, ...extra }));
  return waitFor(fixLines, m => m.id === id, 10000, action);
}

const anchorFile = path.join(dir, 'first-input-state.flag');
let client;
const traceEvents = [];
try {
  const ready = await waitFor(fixLines, m => m.ready, 60000, 'fixture ready');
  const f0 = await ask('front', { name: 'userA' });
  if (!f0.front) throw new Error('failed to front userA');

  client = new McpTestClient(process.execPath, [path.join(checkout, 'mcp/server.mjs')], {
    cwd: checkout,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      WCU_TEST_NO_TAKEOVER: '0',
      WCU_BROWSER_LANE: 'off',
      WCU_WORK_MODE: 'quiet',
      WCU_SETTINGS_JSON: undefined,
      WCU_INDICATOR: '0',
      WCU_HOST_COMPACT: '0',
      WCU_TEST_ACTIVE_KEY_GAP_MS: '700',
      WCU_TEST_BUSY_LIMIT_MS: '2400',
      WCU_TEST_COMPOSING_LIMIT_MS: '1800',
      WCU_DIAG_TRACE: '1',
      WCU_DIAG_ANCHOR_FILE: anchorFile,
    },
  });
  let errBuf = '';
  client.child.stderr.on('data', chunk => {
    errBuf += String(chunk);
    let idx;
    while ((idx = errBuf.indexOf('\n')) >= 0) {
      const ln = errBuf.slice(0, idx).trim();
      errBuf = errBuf.slice(idx + 1);
      if (ln.startsWith('WCU_DIAG ')) {
        try { traceEvents.push(JSON.parse(ln.slice(9))); } catch {}
      }
    }
  });
  await client.init();
  await client.call('windows_computer_use_health', {});

  await ask('front', { name: 'userA' });
  await ask('reset_events');

  const tLines = [];
  const typist = mode === 'anchored'
    ? spawn(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', anchoredTypistScript, '-AnchorFile', anchorFile, '-DelayMs', '110', '-AfterAnchorChars', '10', '-MaxChars', '60'], { windowsHide: true })
    : spawn(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', rawTypistScript, '-Text', 'cold start burst', '-DelayMs', '110'], { windowsHide: true });
  wireLines(typist, tLines);
  const tStart = await waitFor(tLines, m => m.typing, 20000, 'typist start');
  await new Promise(r => setTimeout(r, 250));
  const callSentAt = Date.now();
  const res = await client.call('windows_computer_use_type_text', {
    nativeWindowHandle: ready.targetBHwnd,
    text: 'COLD_OK',
    method: 'sendinput',
    focusMode: 'main',
  });
  const callEndedAt = Date.now();
  const done = await waitFor(tLines, m => m.done, 25000, 'typist done');
  await new Promise(r => setTimeout(r, 250));
  const snap = await ask('read');
  const rawText = res.content?.find(c => c.type === 'text')?.text ?? '';
  let data = null;
  try { data = JSON.parse(rawText); } catch {}

  const ensureStart = traceEvents.find(e => e.ev === 'ensure_start');
  const ensureEnd = traceEvents.find(e => e.ev === 'ensure_end');
  const firstPoll = traceEvents.find(e => e.ev === 'poll' && e.iter === 1);
  const secondPoll = traceEvents.find(e => e.ev === 'poll' && e.iter === 2);
  const lastPoll = [...traceEvents].reverse().find(e => e.ev === 'poll');
  const waitDone = traceEvents.find(e => e.ev === 'wait_done');

  console.log(JSON.stringify({
    shell: powershell,
    mode,
    runIdx,
    isError: Boolean(res.isError),
    waitedForUserMs: data?.waitedForUserMs ?? null,
    userTextMatch: snap.userAText === done.text,
    userTextLen: snap.userAText?.length ?? 0,
    expectedLen: done.text?.length ?? 0,
    targetBText: snap.targetBText,
    timings: {
      typistDurationMs: done.finishedAt - tStart.startedAt,
      callAfterTypistStartMs: callSentAt - tStart.startedAt,
      ensureDurationMs: ensureStart && ensureEnd ? ensureEnd.ts - ensureStart.ts : null,
      firstPollAfterCallMs: firstPoll ? firstPoll.ts - callSentAt : null,
      firstPollMinusTypistFinishMs: firstPoll ? firstPoll.ts - done.finishedAt : null,
      firstPollMinusUserLastCharMs: firstPoll && snap.events.userALastCharAt ? firstPoll.ts - snap.events.userALastCharAt : null,
      earliestBorrowMinusUserLastCharMs: snap.events.targetBEarliestActivatedAt && snap.events.userALastCharAt
        ? snap.events.targetBEarliestActivatedAt - snap.events.userALastCharAt : null,
      earliestBorrowMinusTypistFinishMs: snap.events.targetBEarliestActivatedAt
        ? snap.events.targetBEarliestActivatedAt - done.finishedAt : null,
      callEndMinusTypistFinishMs: callEndedAt - done.finishedAt,
      waitDoneWaitedMs: waitDone?.waited ?? null,
      pollCount: traceEvents.filter(e => e.ev === 'poll').length,
    },
    firstPoll,
    secondPoll,
    lastPoll,
  }));
} finally {
  try { client?.close(); } catch {}
  try { await ask('exit'); } catch {}
  try { fixture.kill(); } catch {}
}
