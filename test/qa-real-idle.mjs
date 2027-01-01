// End-to-end live Windows verification for Low disruption guards (#45/#28/#82).
// Runs alongside test/input-hold-live.mjs on CI runners (shard 3/8) or with --live.
// Covers 9 live scenarios:
//  1C. Cold-start continuous typing (before takeover helper starts) -> defers until pause, zero steal/loss.
//  1A. Warm continuous typing short burst -> defers until pause (waitedForUserMs >= 500), zero steal/loss.
//  1B. Sustained continuous typing > budget -> refuses WCU_USER_BUSY, 0 foreground steals.
//  2.  Simulated WeaselCandidate IME window > budget -> refuses WCU_USER_COMPOSING (no force-steal).
//  7.  Negative control: minor mouse jitter does not trigger WCU_USER_BUSY.
//  3.  Batch mid-step user window switch (triggered after real targetB MouseUp) -> stops with WCU_USER_SWITCHED_WINDOW, 0 writes to TargetB/UserC/UserA.
//  4.  Closed recorded work window -> untargeted keypress/type_text refuse INPUT_TARGET_LOST (0 leak).
//  5.  Minimized target in quiet mode -> stays minimized (WCU_TARGET_MINIMIZED), works after explicit activate_window.
//  6.  Negative control: background UIA (invoke/set_value) overlaps and completes while user is still typing.
import assert from 'node:assert/strict';
import { writeFixtureCommand } from './fixture-command.mjs';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpTestClient } from './mcp-test-client.mjs';

if (process.platform !== 'win32') { console.log(JSON.stringify({ skipped: 'Windows only' })); process.exit(0); }
if (!process.env.CI && !process.argv.includes('--live')) {
  console.log(JSON.stringify({ skipped: 'sends real desktop input; runs on CI runners or with --live' }));
  process.exit(0);
}

const powershell = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';
const dir = await mkdtemp(path.join(os.tmpdir(), 'wcu-low-interrupt-live-'));
const checkout = fileURLToPath(new URL('../', import.meta.url));

const fixtureScript = path.join(dir, 'fixture.ps1');
await writeFile(fixtureScript, String.raw`param([string]$Dir)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class LiveGuardFixture {
  [StructLayout(LayoutKind.Sequential)] struct MouseInput { public int dx, dy; public uint data, flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct KeyInput { public ushort vk, scan; public uint flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] struct Union { [FieldOffset(0)] public MouseInput mouse; [FieldOffset(0)] public KeyInput key; }
  [StructLayout(LayoutKind.Sequential)] struct Input { public uint type; public Union u; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr w);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr w);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr w);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr w, int cmd);
  [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] inputs, int size);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w, out uint pid);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint from, uint to, bool attach);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern ushort RegisterClassW(ref WNDCLASS wc);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateWindowExW(uint ex, string cls, string title, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
  [DllImport("user32.dll")] public static extern bool DestroyWindow(IntPtr w);
  [DllImport("user32.dll")] static extern IntPtr DefWindowProcW(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandleW(string name);
  delegate IntPtr WndProc(IntPtr h, uint m, IntPtr w, IntPtr l);
  static readonly WndProc defProc = (h, m, w, l) => DefWindowProcW(h, m, w, l);
  static bool registered;
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct WNDCLASS {
    public uint style; public WndProc lpfnWndProc; public int cbClsExtra, cbWndExtra;
    public IntPtr hInstance, hIcon, hCursor, hbrBackground;
    public string lpszMenuName, lpszClassName;
  }
  public static bool Front(IntPtr window) {
    IntPtr front = GetForegroundWindow(); uint pid;
    uint thread = front == IntPtr.Zero ? 0 : GetWindowThreadProcessId(front, out pid), own = GetCurrentThreadId();
    bool attached = thread != 0 && thread != own && AttachThreadInput(own, thread, true);
    try { BringWindowToTop(window); SetForegroundWindow(window); } finally { if (attached) AttachThreadInput(own, thread, false); }
    return GetForegroundWindow() == window;
  }
  public static IntPtr OpenCandidate() {
    IntPtr inst = GetModuleHandleW(null);
    if (!registered) {
      var wc = new WNDCLASS { lpfnWndProc = defProc, hInstance = inst, lpszClassName = "WeaselCandidate" };
      RegisterClassW(ref wc);
      registered = true;
    }
    IntPtr h = CreateWindowExW(0x08000008u, "WeaselCandidate", "", 0x90000000u, 80, 380, 200, 48, IntPtr.Zero, IntPtr.Zero, inst, IntPtr.Zero);
    if (h != IntPtr.Zero) ShowWindow(h, 4);
    return h;
  }
  public static void NudgeMouse(int dx, int dy) {
    var m = new Input(); m.type = 0; m.u.mouse.dx = dx; m.u.mouse.dy = dy; m.u.mouse.flags = 0x0001;
    SendInput(1, new Input[] { m }, Marshal.SizeOf(typeof(Input)));
  }
}
'@
[void][LiveGuardFixture]::SetProcessDpiAwarenessContext([IntPtr](-4))

$script:bgClickCount = 0
$script:events = @{
  userAFirstCharAt = $null
  userALastCharAt = $null
  targetBEarliestActivatedAt = $null
  targetBEarliestTextAt = $null
}
function New-Box([string]$Name, [string]$Title, [int]$X, [int]$Y, [switch]$WithButton) {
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
  $edit.Tag = $Name
  $edit.Add_MouseUp({
    param($s, $e)
    [Console]::WriteLine((@{ event = 'mouse_up'; name = [string]$s.Tag; foreground = [LiveGuardFixture]::GetForegroundWindow().ToInt64(); at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress))
  })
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
  $btn = $null
  if ($WithButton) {
    $btn = New-Object System.Windows.Forms.Button
    $btn.Text = 'Bg Action'
    $btn.Location = New-Object System.Drawing.Point 10, 140
    $btn.Size = New-Object System.Drawing.Size 120, 32
    $btn.Add_Click({ $script:bgClickCount++ })
    $form.Controls.Add($btn)
  }
  return @{ form = $form; edit = $edit; button = $btn }
}

$wins = @{
  userA   = (New-Box 'userA' 'WCU Live UserA' 40 60)
  targetB = (New-Box 'targetB' 'WCU Live TargetB' 430 60)
  userC   = (New-Box 'userC' 'WCU Live UserC' 820 60)
  targetM = (New-Box 'targetM' 'WCU Live TargetMin' 430 310)
  targetG = (New-Box 'targetG' 'WCU Live TargetBg' 820 310 -WithButton)
}
foreach ($k in @('targetG','targetM','userC','targetB','userA')) { $wins[$k].form.Show() }
$script:candHwnd = [IntPtr]::Zero
$script:last = 0

function Box-Point($w) {
  $r = $w.edit.RectangleToScreen($w.edit.ClientRectangle)
  return @{ x = [int]($r.Left + $r.Width / 2); y = [int]($r.Top + $r.Height / 2) }
}

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 25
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
      $res.front = [LiveGuardFixture]::Front($w.form.Handle)
      [void]$w.edit.Focus()
      $res.foreground = [LiveGuardFixture]::GetForegroundWindow().ToInt64()
    }
    'clear' { $wins[$cmd.name].edit.Text = '' }
    'reset_events' {
      $script:events.userAFirstCharAt = $null
      $script:events.userALastCharAt = $null
      $script:events.targetBEarliestActivatedAt = $null
      $script:events.targetBEarliestTextAt = $null
    }
    'minimize' {
      $w = $wins[$cmd.name]
      [void][LiveGuardFixture]::ShowWindow($w.form.Handle, 6)
      Start-Sleep -Milliseconds 120
      $res.iconic = [LiveGuardFixture]::IsIconic($w.form.Handle)
    }
    'close' {
      $w = $wins[$cmd.name]
      if (-not $w.form.IsDisposed) { $w.form.Close() }
    }
    'open_candidate' {
      if ($script:candHwnd -eq [IntPtr]::Zero) { $script:candHwnd = [LiveGuardFixture]::OpenCandidate() }
      $res.candidateHwnd = $script:candHwnd.ToInt64()
    }
    'close_candidate' {
      if ($script:candHwnd -ne [IntPtr]::Zero) { [void][LiveGuardFixture]::DestroyWindow($script:candHwnd); $script:candHwnd = [IntPtr]::Zero }
    }
    'nudge_mouse' {
      [LiveGuardFixture]::NudgeMouse(3, 2)
      [LiveGuardFixture]::NudgeMouse(-2, -1)
    }
    'read' {
      $res.foreground = [LiveGuardFixture]::GetForegroundWindow().ToInt64()
      $res.bgClicks = $script:bgClickCount
      $res.events = $script:events
      $snap = @{}
      foreach ($k in $wins.Keys) {
        $f = $wins[$k].form
        if ($f.IsDisposed) {
          $snap[$k] = @{ disposed = $true }
        } else {
          $pt = Box-Point $wins[$k]
          $snap[$k] = @{
            hwnd = $f.Handle.ToInt64()
            text = $wins[$k].edit.Text
            iconic = [LiveGuardFixture]::IsIconic($f.Handle)
            x = $pt.x; y = $pt.y
          }
        }
      }
      $res.windows = $snap
    }
    'exit' {
      if ($script:candHwnd -ne [IntPtr]::Zero) { [void][LiveGuardFixture]::DestroyWindow($script:candHwnd) }
      $timer.Stop()
      foreach ($k in $wins.Keys) { if (-not $wins[$k].form.IsDisposed) { $wins[$k].form.Close() } }
      [System.Windows.Forms.Application]::ExitThread()
    }
  }
  [Console]::WriteLine(($res | ConvertTo-Json -Depth 6 -Compress))
})
$timer.Start()
$init = @{ ready = $true; windows = @{} }
foreach ($k in $wins.Keys) {
  $pt = Box-Point $wins[$k]
  $init.windows[$k] = @{ hwnd = $wins[$k].form.Handle.ToInt64(); x = $pt.x; y = $pt.y }
}
[Console]::WriteLine(($init | ConvertTo-Json -Depth 6 -Compress))
[System.Windows.Forms.Application]::Run()
`, 'utf8');

const typistScript = path.join(dir, 'typist.ps1');
await writeFile(typistScript, String.raw`param([string]$Text = '', [int]$DelayMs = 110, [string]$AnchorFile = '', [int]$AfterAnchorChars = 0, [int]$MaxChars = 120)
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class LiveGuardTypist {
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
if ([string]::IsNullOrEmpty($AnchorFile)) {
  foreach ($c in $Text.ToCharArray()) {
    $sent += [LiveGuardTypist]::Type($c)
    Start-Sleep -Milliseconds $DelayMs
  }
  [Console]::WriteLine((@{ done = $true; sent = $sent; text = $Text; finishedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress))
} else {
  $alphabet = 'abcdefghijklmnopqrstuvwxyz'
  $sb = New-Object System.Text.StringBuilder
  $anchorSeenAt = $null
  $remaining = -1
  for ($i = 0; $i -lt $MaxChars; $i++) {
    $ch = $alphabet[$i % $alphabet.Length]
    $sent += [LiveGuardTypist]::Type($ch)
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
  [Console]::WriteLine((@{ done = $true; sent = $sent; text = $sb.ToString(); anchorSeenAt = $anchorSeenAt; finishedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress))
}
`, 'utf8');

const anchorWatcherScript = path.join(dir, 'anchor-watcher.ps1');
await writeFile(anchorWatcherScript, String.raw`param([int]$ServerPid, [string]$OutFile)
$ErrorActionPreference = 'Stop'
# Pre-warm CIM before reporting ready so Case 1C polling has low overhead.
[void](Get-CimInstance -ClassName Win32_Process -Filter "ParentProcessId=$ServerPid" -ErrorAction SilentlyContinue)
[Console]::WriteLine('{"watching":true}')
$eventName = $null
$deadline = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + 25000
while ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -lt $deadline) {
  if ($null -eq $eventName) {
    $procs = Get-CimInstance -ClassName Win32_Process -Filter "ParentProcessId=$ServerPid" -ErrorAction SilentlyContinue
    foreach ($p in $procs) {
      if ($p.CommandLine -and $p.CommandLine -match 'windows-takeover\.ps1' -and $p.CommandLine -match '-CancelEvent\s+"?([^\s"]+)"?') {
        $eventName = $Matches[1]
        break
      }
    }
  }
  if ($null -ne $eventName) {
    $ev = $null
    try { $ev = [System.Threading.EventWaitHandle]::OpenExisting($eventName + '-ready') } catch { $ev = $null }
    if ($null -ne $ev) {
      try {
        if ($ev.WaitOne(0)) {
          $ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
          [IO.File]::WriteAllText($OutFile, [string]$ts)
          [Console]::WriteLine((@{ anchored = $true; anchorAt = $ts } | ConvertTo-Json -Compress))
          exit 0
        }
      } finally {
        $ev.Dispose()
      }
    }
  }
  Start-Sleep -Milliseconds 30
}
[Console]::WriteLine('{"anchored":false}')
exit 1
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
function waitFor(list, pred, ms, label, fromIndex = 0) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const t = setInterval(() => {
      for (let i = fromIndex; i < list.length; i++) {
        if (pred(list[i])) { clearInterval(t); resolve(list[i]); return; }
      }
      if (Date.now() - start > ms) { clearInterval(t); reject(new Error('Timeout waiting for ' + label)); }
    }, 20);
  });
}

const fixLines = [];
const fixture = spawn(powershell, ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', fixtureScript, '-Dir', dir], { windowsHide: false });
wireLines(fixture, fixLines);
let fixErr = '';
fixture.stderr.setEncoding('utf8');
fixture.stderr.on('data', d => { fixErr += d; });

let cmdId = 0;
async function ask(action, extra = {}) {
  const id = ++cmdId;
  await writeFixtureCommand(path.join(dir, 'command.json'), { id, action, ...extra });
  return waitFor(fixLines, m => m.id === id, 10000, action);
}

let client;
const summary = {};
try {
  const ready = await waitFor(fixLines, m => m.ready, 60000, 'fixture ready: ' + fixErr);
  const f0 = await ask('front', { name: 'userA' });
  if (!f0.front) {
    if (process.env.CI) {
      throw new Error('CI runner failed to bring fixture window userA to the foreground');
    }
    console.log(JSON.stringify({ skipped: 'this machine did not bring a fixture window to the foreground' }));
    process.exit(0);
  }

  client = new McpTestClient(process.execPath, [path.join(checkout, 'mcp/server.mjs')], {
    cwd: checkout,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      WCU_TEST_NO_TAKEOVER: '0',
      WCU_BROWSER_LANE: 'off',
      WCU_WORK_MODE: 'quiet',
      WCU_SETTINGS_JSON: undefined,
      WCU_INDICATOR: '0',
      WCU_HOST_COMPACT: '0',

    },
  });
  await client.init();
  await client.call('windows_computer_use_health', {});

  const call = async (name, args = {}) => {
    const t0 = Date.now();
    const res = await client.call('windows_computer_use_' + name, args);
    const elapsedMs = Date.now() - t0;
    const raw = res.content?.find(c => c.type === 'text')?.text ?? '';
    let data = null;
    try { data = JSON.parse(raw); } catch {}
    return { isError: Boolean(res.isError), raw, data, elapsedMs };
  };

  // --- Case 1C (#45): Cold-start continuous typing (BEFORE takeover helper has started) ---
  // Anchor typing stop to the real takeover-ready / pre-borrow check handshake so slow
  // helper cold startup (e.g. pwsh.exe) never exhausts the typing burst before waitForSafeMoment runs.
  await ask('clear', { name: 'userA' });
  await ask('clear', { name: 'targetB' });
  await ask('front', { name: 'userA' });
  await ask('reset_events');
  {
    const anchorFile = path.join(dir, 'case1c-anchor.flag');
    const wLines = [];
    const watcher = spawn(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', anchorWatcherScript, '-ServerPid', String(client.child.pid), '-OutFile', anchorFile], { windowsHide: true });
    wireLines(watcher, wLines);
    let typist;
    try {
      await waitFor(wLines, m => m.watching, 20000, 'case1c anchor watcher ready');
      const tLines = [];
      typist = spawn(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', typistScript, '-AnchorFile', anchorFile, '-DelayMs', '110', '-AfterAnchorChars', '8', '-MaxChars', '120'], { windowsHide: true });
      wireLines(typist, tLines);
      await waitFor(tLines, m => m.typing, 20000, 'case1c cold typist');
      await new Promise(r => setTimeout(r, 250));
      const r = await call('type_text', { nativeWindowHandle: ready.windows.targetB.hwnd, text: 'COLD_OK', method: 'sendinput', focusMode: 'main' });
      const callEnded = Date.now();
      const done = await waitFor(tLines, m => m.done, 25000, 'case1c cold typist done');
      await new Promise(r => setTimeout(r, 250));
      const snap = await ask('read');
      assert.equal(r.isError, false, 'cold-start burst must succeed after pause: ' + r.raw);
      assert.ok(Number(done.anchorSeenAt) > 0, 'cold-start typist must observe pre-borrow helper-ready anchor before stopping');
      assert.ok(
        Number(snap.events?.userAFirstCharAt) > 0 && Number(snap.events?.userALastCharAt) > Number(done.anchorSeenAt) + 500,
        `cold-start typing must continue >500ms past pre-borrow anchor (events=${JSON.stringify(snap.events)}, anchor=${done.anchorSeenAt})`,
      );
      assert.ok((r.data?.waitedForUserMs ?? 0) >= 500, 'cold-start must wait for typing pause: ' + JSON.stringify(r.data));
      assert.ok(
        Number(snap.events?.targetBEarliestActivatedAt) > 0 && Number(snap.events.targetBEarliestActivatedAt) >= Number(snap.events.userALastCharAt),
        `earliest foreground borrow of TargetB must not occur before user final character (events=${JSON.stringify(snap.events)})`,
      );
      assert.ok(callEnded >= done.finishedAt - 100, `cold-start must not borrow before typist finished (delta=${callEnded - done.finishedAt}ms)`);
      assert.equal(snap.windows.userA.text, done.text, 'cold-start user text must stay 100% intact');
      assert.equal(snap.windows.targetB.text, 'COLD_OK', 'cold-start DSH text lands only in TargetB');
      summary.case1c_cold_start_defer = {
        waitedForUserMs: r.data?.waitedForUserMs,
        userChars: done.text.length,
        userTailPastAnchorMs: snap.events.userALastCharAt - done.anchorSeenAt,
        earliestBorrowMinusLastCharMs: snap.events.targetBEarliestActivatedAt - snap.events.userALastCharAt,
        deltaMs: callEnded - done.finishedAt,
      };
    } finally {
      try { typist?.kill(); } catch {}
      try { watcher.kill(); } catch {}
    }
  }

  // --- Case 1A (#45): Warm-helper continuous typing short burst -> defers until pause ---
  await ask('clear', { name: 'userA' });
  await ask('clear', { name: 'targetB' });
  await ask('front', { name: 'userA' });
  await ask('reset_events');
  await new Promise(r => setTimeout(r, 850));
  {
    const text = 'hello pause'; // 11 chars * 130ms ~ 1.43s (< 2.4s budget)
    const tLines = [];
    const typist = spawn(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', typistScript, '-Text', text, '-DelayMs', '130'], { windowsHide: true });
    wireLines(typist, tLines);
    try {
      await waitFor(tLines, m => m.typing, 20000, 'case1a typist');
      await new Promise(r => setTimeout(r, 350));
      const r = await call('type_text', { nativeWindowHandle: ready.windows.targetB.hwnd, text: 'AFTER', method: 'sendinput', focusMode: 'main' });
      const callEnded = Date.now();
      const done = await waitFor(tLines, m => m.done, 20000, 'case1a typist done');
      await new Promise(r => setTimeout(r, 250));
      const snap = await ask('read');
      assert.equal(r.isError, false, 'short burst must succeed after pause: ' + r.raw);
      assert.ok((r.data?.waitedForUserMs ?? 0) >= 500, 'must wait for typing pause: ' + JSON.stringify(r.data));
      assert.ok(
        Number(snap.events?.targetBEarliestActivatedAt) > 0 && Number(snap.events.targetBEarliestActivatedAt) >= Number(snap.events.userALastCharAt),
        `warm burst earliest foreground borrow of TargetB must not occur before user final character (events=${JSON.stringify(snap.events)})`,
      );
      assert.ok(callEnded >= done.finishedAt - 100, `must not borrow before typist finished (delta=${callEnded - done.finishedAt}ms)`);
      assert.equal(snap.windows.userA.text, text, 'user text must stay 100% intact');
      assert.equal(snap.windows.targetB.text, 'AFTER', 'DSH text lands only in TargetB after pause');
      summary.case1a_defer_then_borrow = {
        waitedForUserMs: r.data?.waitedForUserMs,
        earliestBorrowMinusLastCharMs: snap.events.targetBEarliestActivatedAt - snap.events.userALastCharAt,
        deltaMs: callEnded - done.finishedAt,
      };
    } finally {
      try { typist.kill(); } catch {}
    }
  }

  // --- Case 1B (#45): Sustained continuous typing > budget -> refuses WCU_USER_BUSY ---
  await ask('clear', { name: 'userA' });
  await ask('clear', { name: 'targetB' });
  await ask('front', { name: 'userA' });
  await new Promise(r => setTimeout(r, 850));
  {
    const text = 'sustained typing beyond busy budget 123456'.repeat(3);
    const tLines = [];
    const typist = spawn(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', typistScript, '-Text', text, '-DelayMs', '120'], { windowsHide: true });
    wireLines(typist, tLines);
    try {
      await waitFor(tLines, m => m.typing, 20000, 'case1b typist');
      await new Promise(r => setTimeout(r, 400));
      const r = await call('type_text', { nativeWindowHandle: ready.windows.targetB.hwnd, text: 'MUST_NOT_WRITE', method: 'sendinput', focusMode: 'main' });
      await waitFor(tLines, m => m.done, 30000, 'case1b typist done');
      await new Promise(r => setTimeout(r, 250));
      const snap = await ask('read');
      assert.equal(r.isError, true, 'sustained typing must refuse');
      assert.match(r.raw, /WCU_USER_BUSY/, 'must report WCU_USER_BUSY: ' + r.raw);
      assert.equal(snap.windows.targetB.text, '', '0 chars written when WCU_USER_BUSY refused');
      assert.equal(snap.windows.userA.text, text, 'user text 100% intact during sustained typing');
      assert.ok(r.elapsedMs >= 8000, 'Use the real eight second waiting budget');
      summary.case1b_sustained_typing_refused = { elapsedMs: r.elapsedMs, characters: text.length, writes: snap.windows.targetB.text.length };
    } finally {
      try { typist.kill(); } catch {}
    }
  }

  // --- Case 2 (#45): IME composing > budget -> refuses WCU_USER_COMPOSING ---
  await new Promise(r => setTimeout(r, 850));
  await ask('clear', { name: 'targetB' });
  await ask('front', { name: 'userA' });
  await ask('open_candidate');
  try {
    const r = await call('type_text', { nativeWindowHandle: ready.windows.targetB.hwnd, text: 'IME_NO', method: 'sendinput', focusMode: 'main' });
    const snap = await ask('read');
    assert.equal(r.isError, true, 'IME composing timeout must refuse, never force-steal');
    assert.match(r.raw, /WCU_USER_COMPOSING/, 'must report WCU_USER_COMPOSING: ' + r.raw);
    assert.equal(snap.windows.targetB.text, '', '0 chars written while IME composing');
    assert.ok(r.elapsedMs >= 5000,'Use the real composition waiting budget');
    summary.case2_composing_refused = { elapsedMs: r.elapsedMs, writes: snap.windows.targetB.text.length };
  } finally {
    await ask('close_candidate');
  }

  // A brief candidate window must defer a single pending action, then resume it.
  await ask('clear', { name: 'targetB' });
  await ask('front', { name: 'userA' });
  await ask('reset_events');
  await ask('open_candidate');
  {
    const pending = call('type_text', { nativeWindowHandle: ready.windows.targetB.hwnd, text: 'ONCE', method: 'sendinput', focusMode: 'main' });
    const [r, before] = await Promise.all([pending, (async () => {
      await new Promise(resolve => setTimeout(resolve, 2000));
      const blocked = await ask('read');
      const closing = Date.now();
      await ask('close_candidate');
      return { blocked, closing };
    })()]);
    const after = await ask('read');
    assert.equal(before.blocked.windows.targetB.text, '');
    assert.equal(before.blocked.events.targetBEarliestActivatedAt, null);
    assert.equal(r.isError, false, 'Resume one pending action when composition ends: ' + r.raw);
    assert.equal(after.windows.targetB.text, 'ONCE');
    assert.ok(after.events.targetBEarliestActivatedAt >= before.closing);
    assert.ok(after.events.targetBEarliestTextAt >= before.closing);
    summary.case2b_resume_without_retry = { elapsedMs: r.elapsedMs, afterCloseMs: after.events.targetBEarliestTextAt - before.closing, characters: after.windows.targetB.text.length };
    await ask('clear', { name: 'targetB' });
  }

  // --- Case 7 (Negative control): Minor mouse jitter does NOT trigger WCU_USER_BUSY ---
  await new Promise(r => setTimeout(r, 850));
  await ask('front', { name: 'userA' });
  await ask('nudge_mouse');
  {
    const r = await call('click', { nativeWindowHandle: ready.windows.targetB.hwnd, x: ready.windows.targetB.x, y: ready.windows.targetB.y });
    assert.equal(r.isError, false, 'minor mouse jitter must not trigger WCU_USER_BUSY: ' + r.raw);
    summary.case7_mouse_jitter_allowed = { elapsedMs: r.elapsedMs, waitedForUserMs: r.data?.waitedForUserMs ?? 0 };
  }

  // --- Case 3 (#28): Batch step 2/3 respects user switching to UserC ---
  await ask('clear', { name: 'userA' });
  await ask('clear', { name: 'targetB' });
  await ask('clear', { name: 'userC' });
  await ask('front', { name: 'userA' });
  {
    const markIdx = fixLines.length;
    const case3Start = Date.now();
    const batchPromise = call('batch', {
      nativeWindowHandle: ready.windows.targetB.hwnd,
      finalObservation: 'none',
      steps: [
        { action: 'click', arguments: { x: ready.windows.targetB.x, y: ready.windows.targetB.y } },
        { action: 'wait', arguments: { milliseconds: 1800 } },
        { action: 'type_text', arguments: { text: 'STOLEN_BATCH', method: 'sendinput' } },
      ],
    });
    const clickEvt = await waitFor(
      fixLines,
      m => m.event === 'mouse_up' && m.name === 'targetB' && m.foreground === ready.windows.targetB.hwnd,
      15000,
      'case3 targetB foreground mouse_up',
      markIdx,
    );
    await new Promise(r => setTimeout(r, 150));
    const sw = await ask('front', { name: 'userC' });
    assert.equal(sw.front, true, 'fixture switched to UserC');
    const bRes = await batchPromise;
    await new Promise(r => setTimeout(r, 200));
    const snap = await ask('read');
    assert.equal(bRes.isError, true, 'batch must stop after user switched windows');
    const step1 = (bRes.data?.steps ?? []).find(s => s.index === 1);
    const step3 = (bRes.data?.steps ?? []).find(s => s.index === 3);
    assert.ok(step1 && step1.ok === true, 'step 1 click must have completed before switch: ' + JSON.stringify(bRes.data));
    assert.ok(step3 && step3.ok === false, 'step 3 must fail: ' + JSON.stringify(bRes.data));
    assert.match(String(step3.error ?? ''), /WCU_USER_SWITCHED_WINDOW/, 'must report WCU_USER_SWITCHED_WINDOW: ' + JSON.stringify(step3));
    assert.equal(snap.windows.targetB.text, '', '0 stolen batch writes to TargetB after user switch');
    assert.equal(snap.windows.userC.text, '', '0 leaked batch writes to UserC after user switch');
    assert.equal(snap.windows.userA.text, '', '0 leaked batch writes to UserA after user switch');
    assert.equal(snap.foreground, ready.windows.userC.hwnd, 'UserC must remain in front');
    summary.case3_batch_user_switch_respected = { stopReason: bRes.data?.stopReason, clickSignalMs: clickEvt.at - case3Start };
  }

  // --- Case 4 (#82): Closed recorded work window -> untargeted input refuses INPUT_TARGET_LOST ---
  await ask('clear', { name: 'userA' });
  await ask('front', { name: 'userA' });
  {
    const bind = await call('click', { nativeWindowHandle: ready.windows.targetB.hwnd, x: ready.windows.targetB.x, y: ready.windows.targetB.y });
    assert.equal(bind.isError, false, bind.raw);
    await ask('close', { name: 'targetB' });
    await new Promise(r => setTimeout(r, 200));
    await ask('front', { name: 'userA' });
    const kRes = await call('keypress', { keys: ['z'] });
    const tRes = await call('type_text', { text: 'LEAK', method: 'sendinput' });
    await new Promise(r => setTimeout(r, 200));
    const snap = await ask('read');
    assert.equal(kRes.isError, true, 'untargeted keypress after work window closed must fail');
    assert.match(kRes.raw, /INPUT_TARGET_LOST/, kRes.raw);
    assert.equal(tRes.isError, true, 'untargeted type_text after work window closed must fail');
    assert.match(tRes.raw, /INPUT_TARGET_LOST/, tRes.raw);
    assert.equal(snap.windows.userA.text, '', '0 leaked characters into UserA');
    summary.case4_closed_target_refused = { leakedChars: snap.windows.userA.text.length };
  }

  // --- Case 5 (#82): Minimized window stays minimized in quiet mode, succeeds after explicit activate_window ---
  await ask('clear', { name: 'targetM' });
  await ask('minimize', { name: 'targetM' });
  await ask('front', { name: 'userA' });
  {
    await call('list_windows', {});
    const withAct = await call('keypress', { nativeWindowHandle: ready.windows.targetM.hwnd, keys: ['m'], activate: true });
    const snapA = await ask('read');
    assert.equal(withAct.isError, true, 'minimized + activate:true in quiet must refuse');
    assert.match(withAct.raw, /WCU_TARGET_MINIMIZED/, withAct.raw);
    assert.equal(snapA.windows.targetM.iconic, true, 'TargetM must stay minimized (no autoRestoredMinimized)');

    const withoutAct = await call('keypress', { nativeWindowHandle: ready.windows.targetM.hwnd, keys: ['n'] });
    const snapB = await ask('read');
    assert.equal(withoutAct.isError, true, 'minimized without activate in quiet must refuse');
    assert.match(withoutAct.raw, /WCU_TARGET_MINIMIZED/, withoutAct.raw);
    assert.equal(snapB.windows.targetM.iconic, true, 'TargetM must stay minimized');
    assert.equal(snapB.windows.targetM.text, '', '0 blind keys sent to minimized window');

    const restored = await call('activate_window', { nativeWindowHandle: ready.windows.targetM.hwnd });
    assert.equal(restored.isError, false, restored.raw);
    assert.equal(restored.data?.activated, true);
    assert.equal(restored.data?.restored, true);
    const typed = await call('type_text', { nativeWindowHandle: ready.windows.targetM.hwnd, text: 'OK', method: 'sendinput', focusMode: 'main' });
    assert.equal(typed.isError, false, typed.raw);
    const snapC = await ask('read');
    assert.equal(snapC.windows.targetM.iconic, false);
    assert.equal(snapC.windows.targetM.text, 'OK');
    summary.case5_minimized_guarded_then_restored = { restored: restored.data?.restored };
  }

  // --- Case 6 (Negative control): Background UIA runs uninterrupted while user types ---
  await ask('clear', { name: 'userA' });
  await ask('clear', { name: 'targetG' });
  await ask('front', { name: 'userA' });
  {
    const text = 'bg uia never pauses typing live 9988'; // 36 chars * 125ms ~ 4.5s
    const tLines = [];
    const typist = spawn(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', typistScript, '-Text', text, '-DelayMs', '125'], { windowsHide: true });
    wireLines(typist, tLines);
    try {
      await waitFor(tLines, m => m.typing, 20000, 'case6 typist');
      await new Promise(r => setTimeout(r, 350));
      let snapStart = await ask('read');
      for (let tries = 0; tries < 10 && snapStart.windows.userA.text.length < 1; tries++) {
        await new Promise(r => setTimeout(r, 80));
        snapStart = await ask('read');
      }
      const userCharsBeforeBg = snapStart.windows.userA.text.length;
      assert.ok(userCharsBeforeBg >= 1 && userCharsBeforeBg < text.length, `typist must be mid-sentence before background UIA starts (chars=${userCharsBeforeBg}/${text.length})`);
      const foundBtn = await call('find', { nativeWindowHandle: ready.windows.targetG.hwnd, query: 'Bg Action', ocrFallback: false });
      const btnId = foundBtn.data?.results?.[0]?.id;
      assert.ok(btnId, 'found Bg Action button');
      const inv = await call('invoke', { nativeWindowHandle: ready.windows.targetG.hwnd, elementId: btnId });
      assert.equal(inv.isError, false, 'background invoke must succeed during typing: ' + inv.raw);
      assert.equal(inv.data?.method, 'BM_CLICK');
      const foundEdit = await call('find', { nativeWindowHandle: ready.windows.targetG.hwnd, query: 'WCU Live TargetBg Edit', ocrFallback: false });
      const editId = foundEdit.data?.results?.[0]?.id;
      assert.ok(editId, 'found TargetBg Edit');
      const sv = await call('set_value', { nativeWindowHandle: ready.windows.targetG.hwnd, elementId: editId, value: 'bg ok' });
      assert.equal(sv.isError, false, 'background set_value must succeed during typing: ' + sv.raw);
      const bgDoneAt = Date.now();
      const snapMid = await ask('read');
      const userCharsAfterBg = snapMid.windows.userA.text.length;
      const done = await waitFor(tLines, m => m.done, 30000, 'case6 typist done');
      await new Promise(r => setTimeout(r, 250));
      const snap = await ask('read');
      assert.ok(userCharsAfterBg >= userCharsBeforeBg && userCharsAfterBg < text.length, `background UIA must overlap active typing instead of waiting for completion (before=${userCharsBeforeBg}, after=${userCharsAfterBg}/${text.length})`);
      assert.ok(bgDoneAt < done.finishedAt, `background UIA must complete before typist finishes (delta=${done.finishedAt - bgDoneAt}ms)`);
      assert.equal(snapMid.bgClicks, 1, 'background BM_CLICK executed while typing was still in progress');
      assert.equal(snapMid.windows.targetG.text, 'bg ok', 'background set_value applied while typing was still in progress');
      assert.equal(snap.bgClicks, 1, 'background BM_CLICK executed');
      assert.equal(snap.windows.targetG.text, 'bg ok', 'background set_value applied');
      assert.equal(snap.windows.userA.text, text, 'user typing 100% intact during background UIA');
      summary.case6_bg_uia_uninterrupted = {
        invokeMs: inv.elapsedMs,
        setValueMs: sv.elapsedMs,
        method: inv.data?.method,
        userCharsBeforeBg,
        userCharsAfterBg,
        totalUserChars: text.length,
        overlapBeforeTypistDoneMs: done.finishedAt - bgDoneAt,
      };
    } finally {
      try { typist.kill(); } catch {}
    }
  }

  console.log(JSON.stringify({ passed: true, powershell, ...summary }));
} finally {
  try { client?.close(); } catch {}
  try { await ask('exit'); } catch {}
  try { fixture.kill(); } catch {}
}
