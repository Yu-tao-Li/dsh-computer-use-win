// Baseline & candidate live Windows desktop verification for #45 / #28 / #82.
// Sends real Win32 window focus / SendInput on disposable CI runners only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpTestClient } from './mcp-test-client.mjs';

if (process.platform !== 'win32') { console.log(JSON.stringify({ skipped: 'Windows only' })); process.exit(0); }
if (!process.env.CI && !process.argv.includes('--live')) {
  console.log(JSON.stringify({ skipped: 'CI or --live only' }));
  process.exit(0);
}

const powershell = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';
const dir = await mkdtemp(path.join(os.tmpdir(), 'wcu-low-interrupt-repro-'));
const checkout = fileURLToPath(new URL('../', import.meta.url));
const observeOnly = process.argv.includes('--observe');

const fixtureScript = path.join(dir, 'fixture.ps1');
await writeFile(fixtureScript, String.raw`param([string]$Dir)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ReproNative {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr w);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr w);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr w);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr w, int cmd);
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
    if (h != IntPtr.Zero) ShowWindow(h, 4); // SW_SHOWNOACTIVATE
    return h;
  }
}
'@
[void][ReproNative]::SetProcessDpiAwarenessContext([IntPtr](-4))

function New-Box([string]$Title, [int]$X, [int]$Y, [switch]$WithButton) {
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
  $form.Controls.Add($edit)
  $btn = $null
  $clicks = [ref]0
  if ($WithButton) {
    $btn = New-Object System.Windows.Forms.Button
    $btn.Text = 'Bg Action'
    $btn.Location = New-Object System.Drawing.Point 10, 140
    $btn.Size = New-Object System.Drawing.Size 120, 32
    $btn.Add_Click({ $clicks.Value++ })
    $form.Controls.Add($btn)
  }
  return @{ form = $form; edit = $edit; button = $btn; clicks = $clicks }
}

$wins = @{
  userA   = (New-Box 'WCU Repro UserA' 40 60)
  targetB = (New-Box 'WCU Repro TargetB' 430 60)
  userC   = (New-Box 'WCU Repro UserC' 820 60)
  targetM = (New-Box 'WCU Repro TargetMin' 430 310)
  targetG = (New-Box 'WCU Repro TargetBg' 820 310 -WithButton)
}
foreach ($k in @('targetG','targetM','userC','targetB','userA')) { $wins[$k].form.Show() }
$script:candHwnd = [IntPtr]::Zero
$script:last = 0

function Box-Point($w) {
  $r = $w.edit.RectangleToScreen($w.edit.ClientRectangle)
  return @{ x = [int]($r.Left + $r.Width / 2); y = [int]($r.Top + $r.Height / 2) }
}

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 30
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
      $res.front = [ReproNative]::Front($w.form.Handle)
      [void]$w.edit.Focus()
      $res.foreground = [ReproNative]::GetForegroundWindow().ToInt64()
    }
    'clear' {
      $wins[$cmd.name].edit.Text = ''
    }
    'minimize' {
      $w = $wins[$cmd.name]
      [void][ReproNative]::ShowWindow($w.form.Handle, 6) # SW_MINIMIZE
      Start-Sleep -Milliseconds 120
      $res.iconic = [ReproNative]::IsIconic($w.form.Handle)
    }
    'close' {
      $w = $wins[$cmd.name]
      if (-not $w.form.IsDisposed) { $w.form.Close() }
    }
    'open_candidate' {
      if ($script:candHwnd -eq [IntPtr]::Zero) { $script:candHwnd = [ReproNative]::OpenCandidate() }
      $res.candidateHwnd = $script:candHwnd.ToInt64()
    }
    'close_candidate' {
      if ($script:candHwnd -ne [IntPtr]::Zero) { [void][ReproNative]::DestroyWindow($script:candHwnd); $script:candHwnd = [IntPtr]::Zero }
    }
    'read' {
      $res.foreground = [ReproNative]::GetForegroundWindow().ToInt64()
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
            iconic = [ReproNative]::IsIconic($f.Handle)
            clicks = $wins[$k].clicks.Value
            x = $pt.x; y = $pt.y
          }
        }
      }
      $res.windows = $snap
    }
    'exit' {
      if ($script:candHwnd -ne [IntPtr]::Zero) { [void][ReproNative]::DestroyWindow($script:candHwnd) }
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
await writeFile(typistScript, String.raw`param([string]$Text, [int]$DelayMs)
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class ReproTypist {
  [StructLayout(LayoutKind.Sequential)] struct KeyInput { public ushort vk, scan; public uint flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct MouseInput { public int dx, dy; public uint data, flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] struct Union { [FieldOffset(0)] public MouseInput mouse; [FieldOffset(0)] public KeyInput key; }
  [StructLayout(LayoutKind.Sequential)] struct Input { public uint type; public Union u; }
  [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] inputs, int size);
  [DllImport("user32.dll")] static extern short VkKeyScanW(char ch);
  public static uint TypeKey(char c) {
    short v = VkKeyScanW(c);
    ushort vk = (ushort)(v & 0xFF);
    if (vk != 0 && ((v >> 8) & 0xFF) == 0) {
      var d = new Input(); d.type = 1; d.u.key.vk = vk; d.u.key.flags = 0;
      var u = d; u.u.key.flags = 2;
      return SendInput(2, new Input[] { d, u }, Marshal.SizeOf(typeof(Input)));
    }
    var down = new Input(); down.type = 1; down.u.key.scan = c; down.u.key.flags = 4;
    var up = down; up.u.key.flags = 6;
    return SendInput(2, new Input[] { down, up }, Marshal.SizeOf(typeof(Input)));
  }
}
'@
[Console]::WriteLine('{"typing":true}')
$sent = 0
foreach ($c in $Text.ToCharArray()) {
  $sent += [ReproTypist]::TypeKey($c)
  Start-Sleep -Milliseconds $DelayMs
}
[Console]::WriteLine((@{ done = $true; sent = $sent; finishedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress))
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
let fixErr = '';
fixture.stderr.setEncoding('utf8');
fixture.stderr.on('data', d => { fixErr += d; });

let cmdId = 0;
async function ask(action, extra = {}) {
  const id = ++cmdId;
  await writeFile(path.join(dir, 'command.json'), JSON.stringify({ id, action, ...extra }));
  return waitFor(fixLines, m => m.id === id, 10000, action);
}

let client;
const report = { observeOnly, powershell, scenarios: {} };
try {
  const ready = await waitFor(fixLines, m => m.ready, 60000, 'fixture ready: ' + fixErr);
  const f0 = await ask('front', { name: 'userA' });
  if (!f0.front) {
    console.log(JSON.stringify({ skipped: 'cannot activate fixture window on this host' }));
    process.exit(0);
  }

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
    return { isError: Boolean(res.isError), raw: raw.slice(0, 400), data, elapsedMs };
  };

  // --- Scenario 1 (#45): Continuous typing gap (180ms/char) ---
  await ask('clear', { name: 'userA' });
  await ask('clear', { name: 'targetB' });
  await ask('front', { name: 'userA' });
  {
    const text = 'hello world typing continuously 12345'; // 37 chars * 180ms ~ 6.7s
    const tLines = [];
    const typist = spawn(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', typistScript, '-Text', text, '-DelayMs', '180'], { windowsHide: true });
    wireLines(typist, tLines);
    await waitFor(tLines, m => m.typing, 20000, 'typist start');
    await new Promise(r => setTimeout(r, 900)); // mid-sentence!
    const callStarted = Date.now();
    const r = await call('click', { nativeWindowHandle: ready.windows.targetB.hwnd, x: ready.windows.targetB.x, y: ready.windows.targetB.y });
    const callEnded = Date.now();
    const done = await waitFor(tLines, m => m.done, 30000, 'typist done');
    await new Promise(r => setTimeout(r, 300));
    const snap = await ask('read');
    report.scenarios.s1_continuous_typing_gap = {
      isError: r.isError,
      error: r.isError ? r.raw : null,
      elapsedMs: r.elapsedMs,
      waitedForUserMs: r.data?.waitedForUserMs ?? 0,
      returnedBeforeTypistFinished: callEnded < done.finishedAt,
      deltaFromTypistFinishMs: callEnded - done.finishedAt,
      userTextExact: snap.windows.userA.text === text,
      userTextLen: snap.windows.userA.text.length,
      expectedLen: text.length,
      userInputNote: r.data?.userInput ?? null,
    };
  }

  // --- Scenario 2 (#45): IME composing timeout (>5s) ---
  await ask('front', { name: 'userA' });
  await ask('open_candidate');
  try {
    const r = await call('click', { nativeWindowHandle: ready.windows.targetB.hwnd, x: ready.windows.targetB.x, y: ready.windows.targetB.y });
    report.scenarios.s2_composing_timeout = {
      isError: r.isError,
      error: r.isError ? r.raw : null,
      elapsedMs: r.elapsedMs,
      waitedForUserMs: r.data?.waitedForUserMs ?? 0,
      forceStoleForegroundAfterTimeout: !r.isError,
    };
  } finally {
    await ask('close_candidate');
  }

  // --- Scenario 3 (#28): Batch step 2 yanks foreground back after user switches to UserC ---
  await ask('clear', { name: 'targetB' });
  await ask('clear', { name: 'userC' });
  await ask('front', { name: 'userA' });
  {
    const batchPromise = call('batch', {
      nativeWindowHandle: ready.windows.targetB.hwnd,
      finalObservation: 'none',
      steps: [
        { action: 'click', arguments: { x: ready.windows.targetB.x, y: ready.windows.targetB.y } },
        { action: 'wait', arguments: { milliseconds: 1200 } },
        { action: 'type_text', arguments: { text: 'STOLEN_BATCH', method: 'sendinput' } },
      ],
    });
    // Wait until TargetB is in front (or 500ms), then simulate user switching to UserC during the wait step
    await new Promise(r => setTimeout(r, 700));
    const switched = await ask('front', { name: 'userC' });
    const bRes = await batchPromise;
    await new Promise(r => setTimeout(r, 200));
    const snap = await ask('read');
    report.scenarios.s3_batch_user_switch = {
      switchedToUserCOk: switched.front,
      batchIsError: bRes.isError,
      stopReason: bRes.data?.stopReason ?? null,
      steps: (bRes.data?.steps ?? []).map(s => ({ index: s.index, action: s.action, ok: s.ok, error: s.error?.slice(0, 180) })),
      targetBText: snap.windows.targetB.text,
      finalForegroundIsUserC: snap.foreground === ready.windows.userC.hwnd,
      yankedBackAndWrote: snap.windows.targetB.text.includes('STOLEN_BATCH'),
    };
  }

  // --- Scenario 4 (#82): Closed work window -> untargeted keypress/type_text leaks into UserA ---
  await ask('clear', { name: 'userA' });
  await ask('clear', { name: 'targetB' });
  await ask('front', { name: 'userA' });
  {
    const bindRes = await call('click', { nativeWindowHandle: ready.windows.targetB.hwnd, x: ready.windows.targetB.x, y: ready.windows.targetB.y });
    await ask('close', { name: 'targetB' });
    await new Promise(r => setTimeout(r, 200));
    await ask('front', { name: 'userA' });
    const kRes = await call('keypress', { keys: ['z'] });
    const tRes = await call('type_text', { text: 'LEAK', method: 'sendinput' });
    await new Promise(r => setTimeout(r, 200));
    const snap = await ask('read');
    report.scenarios.s4_closed_work_window_leak = {
      boundOk: !bindRes.isError,
      keypressIsError: kRes.isError,
      keypressError: kRes.isError ? kRes.raw : null,
      keypressVia: kRes.data?.deliveredTo?.via ?? null,
      typeIsError: tRes.isError,
      typeError: tRes.isError ? tRes.raw : null,
      userATextAfterUntargeted: snap.windows.userA.text,
      leakedToUserChat: snap.windows.userA.text.length > 0,
    };
  }

  // --- Scenario 5 (#82): Minimized window in quiet mode ---
  await ask('clear', { name: 'targetM' });
  await ask('minimize', { name: 'targetM' });
  await ask('front', { name: 'userA' });
  {
    await call('list_windows', {});
    const withAct = await call('keypress', { nativeWindowHandle: ready.windows.targetM.hwnd, keys: ['m'], activate: true });
    const snapA = await ask('read');
    await ask('minimize', { name: 'targetM' });
    await ask('front', { name: 'userA' });
    await call('list_windows', {});
    const withoutAct = await call('keypress', { nativeWindowHandle: ready.windows.targetM.hwnd, keys: ['n'] });
    const snapB = await ask('read');
    report.scenarios.s5_minimized_quiet_restore = {
      withActivateIsError: withAct.isError,
      withActivateError: withAct.isError ? withAct.raw : null,
      withActivateAutoRestored: withAct.data?.autoRestored ?? false,
      withActivateRemainedMinimized: snapA.windows.targetM.iconic,
      withoutActivateIsError: withoutAct.isError,
      withoutActivateError: withoutAct.isError ? withoutAct.raw : null,
      withoutActivateRemainedMinimized: snapB.windows.targetM.iconic,
      targetMText: snapB.windows.targetM.text,
    };
  }

  // --- Scenario 6 (Negative control): Background UIA while user continuously types ---
  await ask('clear', { name: 'userA' });
  await ask('front', { name: 'userA' });
  {
    const text = 'background uia must not pause typing';
    const tLines = [];
    const typist = spawn(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', typistScript, '-Text', text, '-DelayMs', '120'], { windowsHide: true });
    wireLines(typist, tLines);
    await waitFor(tLines, m => m.typing, 20000, 'bg typist');
    await new Promise(r => setTimeout(r, 400));
    const found = await call('find', { nativeWindowHandle: ready.windows.targetG.hwnd, query: 'Bg Action', ocrFallback: false });
    const btnId = found.data?.results?.[0]?.id;
    const inv = btnId ? await call('invoke', { nativeWindowHandle: ready.windows.targetG.hwnd, elementId: btnId }) : { isError: true, raw: 'no button' };
    await waitFor(tLines, m => m.done, 30000, 'bg typist done');
    await new Promise(r => setTimeout(r, 250));
    const snap = await ask('read');
    report.scenarios.s6_bg_uia_during_typing = {
      invokeIsError: inv.isError,
      invokeElapsedMs: inv.elapsedMs,
      invokeMethod: inv.data?.method ?? null,
      bgClicks: snap.windows.targetG.clicks,
      userTextExact: snap.windows.userA.text === text,
    };
  }

  console.log(JSON.stringify(report, null, 2));
} finally {
  try { client?.close(); } catch {}
  try { await ask('exit'); } catch {}
  try { fixture.kill(); } catch {}
}
