// Wave 6A (W6A-11) Native C# Takeover + Clipboard + mcp/takeover.mjs Extreme Environment Hardening Suite.
// Verifies:
// 1. Zero-CJK contract on windows-takeover.cs & mcp/takeover.mjs + real csc.exe /warnaserror compile.
// 2. Static source defense contracts across windows-takeover.cs, windows-clipboard.cs, and mcp/takeover.mjs.
// 3. Compiled DLL runtime verification in isolated private WindowStation:
//    - Modern Win11 IME candidate detection (TextInputHost.exe / ChsIME.exe / WeType / Sogou, status bar excluded)
//    - RED-13: WM_RENDERFORMAT checks reader PID authorization BEFORE Render() (foreign process gets null!)
//    - W6R-05: Multi-process tree & app family allowlist (Electron/WebView2/WeChatAppEx, generic roots blocked)
//    - RichEditD2DPT excluded from TryPasteNative
//    - PNG & CF_DIB preserved across delayed OLE containers (0 dangerous OLE renders)
//    - WM_RENDERALLFORMATS prevents plaintext stranding on hidden owner close
// 4. Live TakeoverControl IPC & atomic I/O verification:
//    - Default helperIdleMs = 180000
//    - atomicJson / atomicJsonAsync EPERM/EBUSY retry & orphan .tmp cleanup
//    - G4-1: Soft pause atomically writes handoff-inbox/pause-*.json -> consumed directly by HandoffStore.pollInbox()
//    - IME TrackComposition: '-' (0xBD) / '=' (0xBB) paging keys preserve composing state instead of committing
//    - F-1.2: 0-monitor display topology transition hides overlays cleanly without crashing helper
//    - F-1.4: ProgressFrame WM_DPICHANGED during drag (sizing=true) honors cross-seam suggested rect without bounce.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HELPER_IDLE_MS,
  TakeoverControl,
  atomicJson,
  atomicJsonAsync,
  cleanupOrphanTempFilesAsync,
  cleanupOrphanTempFilesSync,
} from '../mcp/takeover.mjs';
import { createHandoffStore } from '../mcp/handoff-store.mjs';
import { DEFAULT_SETTINGS } from '../mcp/settings.mjs';
import { HANDOFF_HELPER_KEYS, HELPER_KEYS } from '../mcp/overlay-strings.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const clipboardCsPath = path.join(repoRoot, 'scripts', 'windows-clipboard.cs');
const takeoverCsPath = path.join(repoRoot, 'scripts', 'windows-takeover.cs');
const takeoverMjsPath = path.join(repoRoot, 'mcp', 'takeover.mjs');
const powershell = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const stripComments = (source) =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:"'])\/\/.*$/gm, '$1');

function locateCsc() {
  const probe = spawnSync(
    powershell,
    [
      '-NoProfile',
      '-Command',
      '[IO.Path]::Combine([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory(), "csc.exe")',
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 15000 }
  );
  assert.equal(probe.status, 0, `Failed to locate .NET Framework csc.exe: ${probe.stderr}`);
  return probe.stdout.trim();
}

function compileTempDll(cscPath, sourcePath, outPath, references) {
  const args = [
    '/nologo',
    '/warnaserror',
    '/codepage:65001',
    '/target:library',
    `/out:${outPath}`,
    ...references.map((r) => `/r:${r}`),
    sourcePath,
  ];
  const res = spawnSync(cscPath, args, { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  const combined = `${res.stdout || ''}${res.stderr || ''}`.trim();
  assert.equal(res.status, 0, `csc.exe failed for ${path.basename(sourcePath)}:\n${combined}`);
  assert.equal(combined, '', `Expected 0 compiler warnings for ${path.basename(sourcePath)}, got:\n${combined}`);
}

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-w6-native-hardening-'));
const summary = {};

try {
  const [takeoverCs, clipboardCs, takeoverMjs] = await Promise.all([
    readFile(takeoverCsPath, 'utf8'),
    readFile(clipboardCsPath, 'utf8'),
    readFile(takeoverMjsPath, 'utf8'),
  ]);

  // =========================================================================
  // 1. Zero-CJK hard redline + real csc.exe /warnaserror compilation
  // =========================================================================
  {
    const cjk = /[\u4e00-\u9fff]/;
    assert.equal(cjk.test(stripComments(takeoverCs)), false, 'windows-takeover.cs must have 0 Chinese characters outside comments');
    assert.equal(cjk.test(stripComments(takeoverMjs)), false, 'mcp/takeover.mjs must have 0 Chinese characters outside comments');
    for (const key of [...HELPER_KEYS, ...HANDOFF_HELPER_KEYS]) {
      assert.ok(takeoverCs.includes(`"${key}"`), `windows-takeover.cs must keep localization key "${key}"`);
    }

    const cscPath = locateCsc();
    const clipboardDll = path.join(root, 'wcu-w6-clipboard.dll');
    const takeoverDll = path.join(root, 'wcu-w6-takeover.dll');
    compileTempDll(cscPath, clipboardCsPath, clipboardDll, [
      'System.Windows.Forms.dll',
      'System.Drawing.dll',
      'System.Core.dll',
    ]);
    compileTempDll(cscPath, takeoverCsPath, takeoverDll, [
      'System.Windows.Forms.dll',
      'System.Drawing.dll',
      'System.Web.Extensions.dll',
      'System.Core.dll',
    ]);
    assert.ok((await stat(clipboardDll)).size > 1024);
    assert.ok((await stat(takeoverDll)).size > 4096);
    summary.zeroCjkAndCscClean = true;

    // =========================================================================
    // 2. Static source defense contracts
    // =========================================================================
    // 2A. windows-takeover.cs: F-1.2 crash isolation, HDC leak fix, PowerModeChanged, DPI, IME, G4-1 atomic pause
    assert.ok(!takeoverCs.includes('Could not enumerate active displays'), 'ActiveDisplays must return empty array instead of throwing Win32Exception');
    assert.ok(!takeoverCs.includes('Could not present takeover overlay'), 'Frame.Present must not throw Win32Exception on UpdateLayeredWindow failure');
    assert.ok(!takeoverCs.includes('Could not present takeover banner'), 'PillWindow.Present must not throw Win32Exception on UpdateLayeredWindow failure');
    assert.ok(!takeoverCs.includes('Could not present pointer indicator'), 'PointerFrame.Update must not throw Win32Exception on UpdateLayeredWindow failure');
    assert.ok(!takeoverCs.includes('Could not present progress overlay'), 'ProgressFrame.Present must not throw Win32Exception on UpdateLayeredWindow failure');

    // ProgressFrame.Present must allocate HDC inside try and always release dc/bitmap in finally
    const progressPresentMatch = /void Present\(\)\s*\{[\s\S]*?presenting\s*=\s*false;\s*\}\s*\}/m.exec(takeoverCs);
    assert.ok(progressPresentMatch, 'ProgressFrame.Present block must exist');
    const presentBody = progressPresentMatch[0];
    assert.ok(presentBody.indexOf('try{') < presentBody.indexOf('CreateCompatibleDC'), 'CreateCompatibleDC must be inside try block');
    assert.ok(presentBody.includes('if(bitmap!=IntPtr.Zero)Native.DeleteObject(bitmap);'), 'ProgressFrame.Present finally must release bitmap safely');
    assert.ok(presentBody.includes('if(dc!=IntPtr.Zero)Native.DeleteDC(dc);'), 'ProgressFrame.Present finally must release HDC safely');

    // PowerModeChanged subscription + unsubscribe + PointerWatch.Reinstall
    assert.ok(takeoverCs.includes('SystemEvents.PowerModeChanged += PowerModeChanged'), 'Must subscribe to SystemEvents.PowerModeChanged');
    assert.ok(takeoverCs.includes('SystemEvents.PowerModeChanged -= PowerModeChanged'), 'Must unsubscribe SystemEvents.PowerModeChanged in Dispose');
    assert.ok(takeoverCs.includes('PowerModes.Suspend') && takeoverCs.includes('PowerModes.Resume'), 'Must handle Suspend and Resume');
    assert.ok(takeoverCs.includes('internal void Reinstall()') && takeoverCs.includes('pointerWatch.Reinstall()'), 'PointerWatch must support Reinstall()');

    // PillWindow freezes targetBounds and intercepts WM_DPICHANGED
    assert.ok(takeoverCs.includes('readonly Rectangle targetBounds;'), 'PillWindow must freeze targetBounds');
    assert.ok(takeoverCs.includes('if (m.Msg == 0x02e0) { m.Result = IntPtr.Zero; return; }'), 'PillWindow must suppress implicit WM_DPICHANGED scaling');

    // TrackComposition excludes '-' (0xBD) and '=' (0xBB) from commit
    const trackMatch = /void TrackComposition\(int vk\)\s*\{[\s\S]*?\n\s*\}/m.exec(takeoverCs);
    assert.ok(trackMatch, 'TrackComposition must exist');
    assert.ok(trackMatch[0].includes('0xBD') && trackMatch[0].includes('0xBB'), 'TrackComposition must handle - (0xBD) and = (0xBB) paging keys');
    assert.ok(!/vk >= 0xBB && vk <= 0xC0/.test(trackMatch[0]), 'TrackComposition must not treat 0xBB..0xBD range as commit');

    // G4-1 atomic pause file in handoff-inbox/ + retry helper
    assert.ok(takeoverCs.includes('pause-{0}-{1}.json'), 'WriteSoftPauseToInbox must write pause-<ts>-<nonce>.json');
    assert.ok(takeoverCs.includes('"handoff-inbox"'), 'WriteSoftPauseToInbox must target handoff-inbox directory');
    assert.ok(takeoverCs.includes('WriteFileAtomicWithRetry'), 'Must use atomic file write with retry');
    assert.ok(takeoverCs.includes('TextInputHost.exe'), 'Must detect Win11 TextInputHost.exe modern IME');
    assert.ok(takeoverCs.includes('WeType.NativeCandidate.'), 'Must support WeType.NativeCandidate.* prefix');

    // 2B. windows-clipboard.cs: RED-13 check-before-Render, multi-process allowlist, RichEditD2DPT, PNG/CF_DIB, WM_RENDERALLFORMATS
    const wndProcMatch = /protected override void WndProc\(ref Message message\)\s*\{[\s\S]*?base\.WndProc\(ref message\);\s*\}/m.exec(clipboardCs);
    assert.ok(wndProcMatch, 'WcuClipboardLease.Owner.WndProc must exist');
    const wndProcBody = wndProcMatch[0];
    const authPos = wndProcBody.indexOf('IsAuthorizedReader(reader)');
    const renderPos = wndProcBody.indexOf('RenderFormat(requestedFormat);') > 0
      ? wndProcBody.indexOf('RenderFormat(requestedFormat);')
      : wndProcBody.indexOf('Render();');
    assert.ok(authPos > 0 && renderPos > 0 && authPos < renderPos, 'RED-13: IsAuthorizedReader(reader) MUST run BEFORE RenderFormat() in WM_RENDERFORMAT');
    assert.ok(wndProcBody.includes('message.Msg==0x306') && wndProcBody.includes('HandleRenderAllFormats()'), 'Owner.WndProc must handle WM_RENDERALLFORMATS (0x0306)');
    assert.ok(clipboardCs.includes('CreateToolhelp32Snapshot'), 'Must support process tree traversal for multi-process hosts');
    assert.ok(clipboardCs.includes('wechatappex.exe'), 'Must include WeChatAppEx.exe in multi-process app family allowlist');
    assert.ok(clipboardCs.includes('(?!RichEditD2DPT$)'), 'TryPasteNative must exclude RichEditD2DPT');
    assert.ok(clipboardCs.includes('"PNG"') && clipboardCs.includes('"image/png"'), 'KnownSafeNamedFormats must preserve PNG');

    // 2C. mcp/takeover.mjs: 180s keep-alive, retry + orphan cleanup, pause forwarding
    assert.equal(HELPER_IDLE_MS, 180000, 'HELPER_IDLE_MS must be extended to 180000ms (180s)');
    assert.ok(takeoverMjs.includes('writeFileSyncWithRetry') && takeoverMjs.includes('writeFileAsyncWithRetry'), 'atomicJson/atomicJsonAsync must retry busy write failures');
    assert.ok(takeoverMjs.includes('cleanupOrphanTempFilesSync') && takeoverMjs.includes('cleanupOrphanTempFilesAsync'), 'Must clean up orphan .tmp files');
    summary.staticDefenseContracts = true;

    // =========================================================================
    // 3. Compiled DLL runtime verification (isolated WindowStation, zero desktop pollution)
    // =========================================================================
    const harnessPath = path.join(root, 'w6-native-dll-harness.ps1');
    const harnessScript = `
param([string]$ClipboardDll, [string]$TakeoverDll)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes($ClipboardDll))
[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes($TakeoverDll))

Add-Type -ReferencedAssemblies @('System.Windows.Forms','System.Drawing',$ClipboardDll,$TakeoverDll) -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

public static class W6NativeHarness {
  [DllImport("user32.dll")] static extern IntPtr GetProcessWindowStation();
  [DllImport("user32.dll")] static extern bool SetProcessWindowStation(IntPtr station);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr CreateWindowStation(string name, uint flags, uint access, IntPtr sec);
  [DllImport("user32.dll")] static extern bool CloseWindowStation(IntPtr station);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr CreateDesktop(string name, IntPtr dev, IntPtr mode, uint flags, uint access, IntPtr sec);
  [DllImport("user32.dll", SetLastError=true)] static extern bool SetThreadDesktop(IntPtr desktop);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32.dll")] static extern bool OpenClipboard(IntPtr owner);
  [DllImport("user32.dll")] static extern bool CloseClipboard();
  [DllImport("user32.dll")] static extern bool EmptyClipboard();
  [DllImport("user32.dll")] static extern IntPtr GetClipboardData(uint format);
  [DllImport("user32.dll")] static extern IntPtr SetClipboardData(uint format, IntPtr data);
  [DllImport("user32.dll")] static extern bool IsClipboardFormatAvailable(uint format);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern uint RegisterClipboardFormat(string name);
  [DllImport("kernel32.dll")] static extern IntPtr GlobalAlloc(uint flags, UIntPtr size);
  [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr mem);
  [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr mem);
  [DllImport("kernel32.dll")] static extern IntPtr GlobalFree(IntPtr mem);
  [DllImport("kernel32.dll")] static extern UIntPtr GlobalSize(IntPtr mem);

  static void AssertTrue(bool cond, string msg) { if (!cond) throw new Exception(msg); }

  static void PutBytes(uint format, byte[] bytes) {
    IntPtr mem = GlobalAlloc(0x42, new UIntPtr((uint)bytes.Length));
    AssertTrue(mem != IntPtr.Zero, "GlobalAlloc failed");
    IntPtr ptr = GlobalLock(mem);
    AssertTrue(ptr != IntPtr.Zero, "GlobalLock failed");
    try { Marshal.Copy(bytes, 0, ptr, bytes.Length); }
    finally { GlobalUnlock(mem); }
    if (SetClipboardData(format, mem) == IntPtr.Zero) { GlobalFree(mem); throw new Exception("SetClipboardData failed for format " + format); }
  }

  static byte[] GetBytes(uint format) {
    IntPtr mem = GetClipboardData(format);
    if (mem == IntPtr.Zero) return null;
    ulong len = GlobalSize(mem).ToUInt64();
    if (len == 0) return new byte[0];
    IntPtr ptr = GlobalLock(mem);
    if (ptr == IntPtr.Zero) return null;
    try {
      byte[] buf = new byte[(int)len];
      Marshal.Copy(ptr, buf, 0, buf.Length);
      return buf;
    } finally { GlobalUnlock(mem); }
  }

  static byte[] BuildSmallDib() {
    byte[] dib = new byte[40 + 48];
    BitConverter.GetBytes(40).CopyTo(dib, 0);
    BitConverter.GetBytes(4).CopyTo(dib, 4);
    BitConverter.GetBytes(4).CopyTo(dib, 8);
    BitConverter.GetBytes((short)1).CopyTo(dib, 12);
    BitConverter.GetBytes((short)24).CopyTo(dib, 14);
    BitConverter.GetBytes(0).CopyTo(dib, 16);
    BitConverter.GetBytes(48).CopyTo(dib, 20);
    for (int i = 40; i < dib.Length; i++) dib[i] = (byte)((i * 29) & 0xFF);
    return dib;
  }

  static byte[] BuildFakePng() {
    return new byte[] { 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52, 0xDE, 0xAD, 0xBE, 0xEF };
  }

  sealed class DelayedOleOwner : Form {
    internal HashSet<uint> DangerousFormats = new HashSet<uint>();
    internal volatile int DangerousRenderCount;
    protected override void WndProc(ref Message m) {
      if (m.Msg == 0x305 && DangerousFormats.Contains((uint)m.WParam.ToInt32())) {
        DangerousRenderCount++;
        m.Result = IntPtr.Zero;
        return;
      }
      base.WndProc(ref m);
    }
  }

  public static void RunPureChecks() {
    // 1. Modern Chinese IME candidate window rules
    AssertTrue(DshTakeover.Host.IsImeCandidateWindow("Windows.UI.Core.CoreWindow", @"C:\\Windows\\SystemApps\\MicrosoftWindows.Client.CBS_cw5n1h2txyewy\\TextInputHost.exe", 280, 64), "Win11 TextInputHost candidate must match");
    AssertTrue(!DshTakeover.Host.IsImeCandidateWindow("Windows.UI.Core.CoreWindow", @"C:\\Windows\\SystemApps\\MicrosoftWindows.Client.CBS_cw5n1h2txyewy\\TextInputHost.exe", 1920, 1080), "Full-screen TextInputHost surface must not match candidate");
    AssertTrue(!DshTakeover.Host.IsImeCandidateWindow("Windows.UI.Core.CoreWindow", @"C:\\Program Files\\WindowsApps\\CalculatorApp.exe", 320, 200), "Ordinary UWP CoreWindow must not match candidate");
    AssertTrue(DshTakeover.Host.IsImeCandidateWindow("Windows.UI.Core.CoreWindow", @"C:\\Windows\\System32\\InputMethod\\CHS\\ChsIME.exe", 300, 56), "ChsIME CoreWindow candidate must match");
    AssertTrue(DshTakeover.Host.IsImeCandidateWindow("WeType.NativeCandidate.Direct2D.v3", "WeType.exe", 260, 52), "WeType prefix candidate must match");
    AssertTrue(DshTakeover.Host.IsImeCandidateWindow("Sogou_Candidate", "SogouImeBroker.exe", 260, 52), "Sogou_Candidate must match");
    AssertTrue(DshTakeover.Host.IsImeCandidateWindow("SoPY_Panel", "SogouImeBroker.exe", 260, 52), "Sogou process SoPY_ candidate must match");
    AssertTrue(!DshTakeover.Host.IsImeCandidateWindow("SoPY_Status", "SogouImeBroker.exe", 180, 32), "SoPY_Status status bar must never match");

    // 2. RichEditD2DPT exclusion from TryPasteNative
    AssertTrue(!WcuClipboardLease.IsNativePasteEditClass("RichEditD2DPT"), "RichEditD2DPT must be excluded");
    AssertTrue(!WcuClipboardLease.IsNativePasteEditClass("richeditd2dpt"), "RichEditD2DPT exclusion must be case-insensitive");
    AssertTrue(WcuClipboardLease.IsNativePasteEditClass("Edit"), "Classic Edit must still match");
    AssertTrue(WcuClipboardLease.IsNativePasteEditClass("RichEdit20W"), "Classic RichEdit20W must still match");
    AssertTrue(WcuClipboardLease.IsNativePasteEditClass("RICHEDIT50W"), "Classic RICHEDIT50W must still match");
    AssertTrue(WcuClipboardLease.IsNativePasteEditClass("WindowsForms10.EDIT.app.0.1"), "WinForms EDIT must still match");

    // 3. Multi-process allowlist & RED-13 isolation
    AssertTrue(WcuClipboardLease.IsAuthorizedProcessRelation(100, 100, "", "", null, null), "Same PID allowed");
    AssertTrue(!WcuClipboardLease.IsAuthorizedProcessRelation(0, 100, "", "", null, null), "Zero reader PID must be rejected");
    AssertTrue(WcuClipboardLease.IsAuthorizedProcessRelation(200, 100, @"C:\\App\\msedgewebview2.exe", @"C:\\App\\Host.exe", new uint[] { 100 }, new uint[0]), "Child WebView2 renderer allowed");
    AssertTrue(WcuClipboardLease.IsAuthorizedProcessRelation(100, 200, @"C:\\App\\Host.exe", @"C:\\App\\msedgewebview2.exe", new uint[0], new uint[] { 100 }), "Parent host allowed when child owns focus");
    AssertTrue(WcuClipboardLease.IsAuthorizedProcessRelation(201, 202, @"C:\\App\\feishu.exe", @"C:\\App\\feishu.exe", new uint[] { 150 }, new uint[] { 150 }), "Sibling renderer sharing non-system root allowed");
    AssertTrue(WcuClipboardLease.IsAuthorizedProcessRelation(301, 302, @"C:\\Program Files\\WeChat\\WeChatAppEx.exe", @"C:\\Program Files\\WeChat\\WeChat.exe", new uint[0], new uint[0]), "WeChatAppEx + WeChat family allowed");
    AssertTrue(WcuClipboardLease.IsAuthorizedProcessRelation(303, 304, @"C:\\Program Files\\Weixin\\WeChatAppEx.exe", @"C:\\Program Files\\Weixin\\Weixin.exe", new uint[0], new uint[0]), "WeChatAppEx + Weixin 4.0 family allowed");
    AssertTrue(WcuClipboardLease.IsAuthorizedProcessRelation(401, 402, @"C:\\Users\\a\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe", @"C:\\Users\\a\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe", new uint[0], new uint[0]), "Same executable image path allowed");
    AssertTrue(!WcuClipboardLease.IsAuthorizedProcessRelation(501, 502, @"C:\\Tools\\Ditto.exe", @"C:\\Windows\\System32\\notepad.exe", new uint[0], new uint[0]), "Unrelated clipboard sniffer MUST be rejected");
    AssertTrue(!WcuClipboardLease.IsAuthorizedProcessRelation(503, 504, @"C:\\Program Files\\Edge\\msedgewebview2.exe", @"C:\\Windows\\System32\\notepad.exe", new uint[] { 999 }, new uint[0]), "Unrelated WebView2 process MUST be rejected");
  }

  public static void RunPrivateStationClipboardTests() {
    IntPtr original = GetProcessWindowStation();
    IntPtr station = CreateWindowStation("WCU-W6-" + Guid.NewGuid().ToString("N"), 0, 0x37f, IntPtr.Zero);
    AssertTrue(station != IntPtr.Zero && SetProcessWindowStation(station), "Private WindowStation unavailable");
    IntPtr desktop = IntPtr.Zero;
    Exception failure = null;
    try {
      desktop = CreateDesktop("Default", IntPtr.Zero, IntPtr.Zero, 0, 0x1ff, IntPtr.Zero);
      AssertTrue(desktop != IntPtr.Zero, "Private desktop unavailable");
      var worker = new Thread(delegate() {
        try {
          AssertTrue(SetThreadDesktop(desktop), "SetThreadDesktop failed");
          RunClipboardStationBody();
        } catch (Exception ex) { failure = ex; }
      });
      worker.IsBackground = true;
      worker.SetApartmentState(ApartmentState.STA);
      worker.Start();
      if (!worker.Join(20000)) throw new TimeoutException("Private station clipboard harness timed out");
      if (failure != null) throw new Exception("Private station clipboard harness failed: " + failure.Message, failure);
    } finally {
      SetProcessWindowStation(original);
      if (desktop != IntPtr.Zero) CloseDesktop(desktop);
      CloseWindowStation(station);
    }
  }

  static string ReadUnicodeOrNull(IntPtr owner) {
    AssertTrue(WcuClipboardLease.OpenClipboardWithRetry(owner, 6), "OpenClipboardWithRetry failed");
    try {
      IntPtr h = GetClipboardData(13);
      if (h == IntPtr.Zero) return null;
      IntPtr p = GlobalLock(h);
      if (p == IntPtr.Zero) return null;
      try { return Marshal.PtrToStringUni(p); }
      finally { GlobalUnlock(h); }
    } finally { CloseClipboard(); }
  }

  static void RunClipboardStationBody() {
    int pid = Process.GetCurrentProcess().Id;
    uint fmtPng = RegisterClipboardFormat("PNG");
    uint fmtEmbed = RegisterClipboardFormat("Embed Source");
    uint fmtObjDesc = RegisterClipboardFormat("Object Descriptor");

    using (var consumer = new Form()) {
      IntPtr hwnd = consumer.Handle;

      // Test A (RED-13): Unauthorized process requesting CF_UNICODETEXT MUST NOT receive plaintext!
      Clipboard.SetText("ORIGINAL_BEFORE_RED13");
      int foreignExpectedPid = pid + 50000;
      using (var lease = new WcuClipboardLease("SECRET_AGENT_PAYLOAD", true, foreignExpectedPid)) {
        string stolen = ReadUnicodeOrNull(hwnd);
        AssertTrue(stolen == null, "RED-13 violation: unauthorized process received plaintext: " + stolen);
        AssertTrue(lease.RejectedRequestCount >= 1, "RejectedRequestCount must increment on unauthorized read");
        AssertTrue(lease.LastRejectedProcessId == (uint)pid, "LastRejectedProcessId must record sniffer PID");

        // Also test OpenClipboard(IntPtr.Zero) zero-window sniffer -> blocked!
        string stolenZero = ReadUnicodeOrNull(IntPtr.Zero);
        AssertTrue(stolenZero == null, "RED-13 violation: zero-window sniffer received plaintext: " + stolenZero);

        // Close lease without target ever reading -> original clipboard must be restored, secret never stranded
        lease.MarkPasteSent(IntPtr.Zero);
        lease.Dispose();
        lease.Complete(2000);
        AssertTrue(lease.Restored, "Original clipboard must be restored when target never read");
      }
      AssertTrue(ReadUnicodeOrNull(hwnd) == "ORIGINAL_BEFORE_RED13", "Original clipboard text must be intact after rejected sniffer");

      // Test B (WM_RENDERALLFORMATS / restore=false without authorized read): plaintext must NOT strand on clipboard!
      Clipboard.SetText("PRE_NO_RESTORE");
      using (var lease = new WcuClipboardLease("NEVER_STRAND_THIS_SECRET", false, foreignExpectedPid)) {
        AssertTrue(ReadUnicodeOrNull(hwnd) == null, "Sniffer must be blocked");
        lease.MarkPasteSent(IntPtr.Zero);
        lease.Dispose();
        lease.Complete(2000);
      }
      string stranded = ReadUnicodeOrNull(hwnd);
      AssertTrue(stranded != "NEVER_STRAND_THIS_SECRET", "Secret plaintext MUST NOT strand on clipboard when owner closes");

      // Test C: PNG & CF_DIB screenshots MUST be preserved even when delayed OLE container formats coexist!
      byte[] origPng = BuildFakePng();
      byte[] origDib = BuildSmallDib();
      using (var oleOwner = new DelayedOleOwner()) {
        oleOwner.DangerousFormats.Add(fmtEmbed);
        oleOwner.DangerousFormats.Add(fmtObjDesc);
        IntPtr oleHwnd = oleOwner.Handle;
        AssertTrue(OpenClipboard(oleHwnd), "OpenClipboard failed for OLE+PNG+DIB test");
        try {
          AssertTrue(EmptyClipboard(), "EmptyClipboard failed");
          PutBytes(13, Encoding.Unicode.GetBytes("EXCEL_CELL_WITH_SCREENSHOT\\0"));
          PutBytes(fmtPng, origPng);
          PutBytes(8, origDib);
          SetClipboardData(fmtEmbed, IntPtr.Zero);   // delayed dangerous OLE
          SetClipboardData(fmtObjDesc, IntPtr.Zero); // delayed dangerous OLE
        } finally { CloseClipboard(); }

        using (var lease = new WcuClipboardLease("AGENT_AUTHORIZED_TEXT", true, pid)) {
          lease.MarkPasteSent(IntPtr.Zero);
          AssertTrue(ReadUnicodeOrNull(hwnd) == "AGENT_AUTHORIZED_TEXT", "Authorized target must receive text");
          AssertTrue(lease.Complete(2000), "Authorized target lease must confirm read");
          AssertTrue(lease.Restored, "Clipboard must restore after authorized paste");
        }
        AssertTrue(oleOwner.DangerousRenderCount == 0, "Dangerous delayed OLE formats must NEVER be rendered");

        AssertTrue(OpenClipboard(hwnd), "OpenClipboard failed after OLE+PNG+DIB restore");
        try {
          byte[] rPng = GetBytes(fmtPng);
          AssertTrue(rPng != null && rPng.Length == origPng.Length, "PNG screenshot lost alongside OLE container!");
          for (int i = 0; i < origPng.Length; i++) AssertTrue(rPng[i] == origPng[i], "PNG byte mismatch at " + i);

          byte[] rDib = GetBytes(8);
          AssertTrue(rDib != null && rDib.Length == origDib.Length, "CF_DIB screenshot lost alongside OLE container!");
          for (int i = 0; i < origDib.Length; i++) AssertTrue(rDib[i] == origDib[i], "CF_DIB byte mismatch at " + i);

          byte[] rUni = GetBytes(13);
          AssertTrue(rUni != null && Encoding.Unicode.GetString(rUni).TrimEnd('\\0') == "EXCEL_CELL_WITH_SCREENSHOT", "Unicode text mismatch");
        } finally { CloseClipboard(); }
      }
    }
  }
}
'@

[W6NativeHarness]::RunPureChecks()
[W6NativeHarness]::RunPrivateStationClipboardTests()
Write-Output 'W6_NATIVE_DLL_OK'
`;
    await writeFile(harnessPath, '\ufeff' + harnessScript, 'utf8');
    const run = spawnSync(
      powershell,
      ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', harnessPath, '-ClipboardDll', clipboardDll, '-TakeoverDll', takeoverDll],
      { encoding: 'utf8', windowsHide: true, timeout: 45000 }
    );
    assert.equal(run.status, 0, `W6 DLL harness failed (exit=${run.status}):\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);
    assert.ok(run.stdout.includes('W6_NATIVE_DLL_OK'), `Unexpected harness output:\n${run.stdout}`);
    summary.privateStationClipboardAndIme = true;
  }

  // =========================================================================
  // 4. mcp/takeover.mjs keep-alive, atomic retry + orphan cleanup, pause forwarding
  // =========================================================================
  {
    const idleDefault = new TakeoverControl({ handoffFile: null, testMode: true });
    try {
      assert.equal(idleDefault.helperIdleMs, 180000, 'Default TakeoverControl helperIdleMs must be 180000');
      const received = [];
      idleDefault.onHandoffAction = (evt) => received.push(evt);
      assert.equal(
        idleDefault.handleHandoffAction({ kind: 'handoff-action', op: 'pause', source: 'native_overlay' }),
        true
      );
      assert.deepEqual(received, [{ kind: 'handoff-action', op: 'pause', source: 'native_overlay' }]);
    } finally {
      await idleDefault.close();
    }

    // Orphan .tmp cleanup & async EPERM/EBUSY retry
    const atomicDir = path.join(root, 'atomic-retry');
    const targetFile = path.join(atomicDir, 'state.json');
    atomicJson(targetFile, { version: 1 });
    const staleOrphan = `${targetFile}.99999.11111111-2222-3333-4444-555555555555.tmp`;
    const freshTmp = `${targetFile}.99999.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.tmp`;
    await writeFile(staleOrphan, '{"stale":true}\n', 'utf8');
    await writeFile(freshTmp, '{"fresh":true}\n', 'utf8');
    const oldTime = new Date(Date.now() - 5 * 60 * 1000);
    await utimes(staleOrphan, oldTime, oldTime);

    assert.equal(cleanupOrphanTempFilesSync(targetFile, 60000), 1, 'Stale orphan .tmp must be removed while fresh .tmp stays');
    const namesAfterSync = await readdir(atomicDir);
    assert.equal(namesAfterSync.includes(path.basename(staleOrphan)), false);
    assert.equal(namesAfterSync.includes(path.basename(freshTmp)), true);

    const staleOrphan2 = `${targetFile}.88888.11111111-2222-3333-4444-666666666666.tmp`;
    await writeFile(staleOrphan2, '{"stale2":true}\n', 'utf8');
    await utimes(staleOrphan2, oldTime, oldTime);
    assert.equal(await cleanupOrphanTempFilesAsync(targetFile, 60000), 1);

    // Real file-lock contention on atomicJsonAsync
    const holdCmd = `$f=[IO.File]::Open('${targetFile.replace(/'/g, "''")}','Open','Read','Read');[Console]::Out.WriteLine('LOCKED');[Console]::Out.Flush();Start-Sleep -Milliseconds 250;$f.Dispose()`;
    const holder = spawn(powershell, ['-NoProfile', '-Command', holdCmd], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const holderDone = new Promise((resolve) => holder.on('exit', resolve));
    await new Promise((resolve, reject) => {
      holder.stdout.on('data', (d) => { if (String(d).includes('LOCKED')) resolve(); });
      holder.on('exit', (code) => reject(new Error('Holder exited early: ' + code)));
    });
    await atomicJsonAsync(targetFile, { version: 2 });
    assert.equal(await holderDone, 0);
    assert.deepEqual(JSON.parse(await readFile(targetFile, 'utf8')), { version: 2 });
    const leftoverTmps = (await readdir(atomicDir)).filter((n) => n.endsWith('.tmp') && n !== path.basename(freshTmp));
    assert.equal(leftoverTmps.length, 0, `No failed .tmp files may remain: ${leftoverTmps}`);
    summary.takeoverMjsKeepAliveAndAtomicRetry = true;
  }

  // =========================================================================
  // 5. Live TakeoverControl IPC: G4-1 atomic pause -> HandoffStore, IME paging keys,
  //    F-1.2 0-display resilience, F-1.4 cross-DPI drag no-bounce
  // =========================================================================
  {
    const controlDir = path.join(root, 'live-control');
    const inboxDir = path.join(controlDir, 'handoff-inbox');
    const inboxJsonl = path.join(controlDir, 'handoff-inbox.jsonl');
    const store = createHandoffStore({ controlDir, watchInbox: false });

    const savedControlDir = process.env.WCU_CONTROL_DIR;
    const savedInboxFile = process.env.WCU_HANDOFF_INBOX_FILE;
    process.env.WCU_CONTROL_DIR = controlDir;
    delete process.env.WCU_HANDOFF_INBOX_FILE;

    const handoffActions = [];
    const ctrl = new TakeoverControl({
      powershell,
      controlDir,
      testMode: true,
      locale: 'en',
      config: {
        ...DEFAULT_SETTINGS,
        progressOverlayEnabled: true,
        progressOverlayLocked: false,
        indicatorEnabled: true,
        cursorIndicatorEnabled: false,
      },
      // Simulate real server.mjs (does NOT call writeHandoffInboxAction for native_overlay pause)
      onHandoffAction: (evt) => handoffActions.push(evt),
    });
    ctrl.disabledForTest = false;

    const press = async (...keys) => {
      for (const vk of keys) await ctrl.command('test_key', { vk, down: true, injected: false });
      for (const vk of [...keys].reverse()) await ctrl.command('test_key', { vk, down: false, injected: false });
    };

    try {
      // 5A. G4-1: Soft pause writes handoff-inbox/pause-*.json -> consumed directly by HandoffStore.pollInbox()
      await ctrl.command('progress', {
        enabled: true,
        settings: {
          ...DEFAULT_SETTINGS,
          progressOverlayEnabled: true,
          progressOverlayLocked: false,
          progressOverlayPosition: 'custom',
          progressOverlayX: 120,
          progressOverlayY: 120,
          progressOverlayWidth: 400,
          progressOverlayHeight: 260,
        },
        progress: { step: 1, status: 'acting', reasoning: 'Testing G4-1 atomic soft pause delivery.' },
      });
      await pause(60);

      const pauseClick = await ctrl.command('test_progress_pause_click');
      assert.equal(pauseClick.click.hit, 1);
      assert.equal(pauseClick.click.mouseActivate, 3);
      assert.ok(
        pauseClick.click.inboxPath.includes('handoff-inbox') && /pause-\d+-[0-9a-f]+\.json$/i.test(pauseClick.click.inboxPath),
        `Expected atomic pause-*.json path, got: ${pauseClick.click.inboxPath}`
      );
      assert.deepEqual(handoffActions[handoffActions.length - 1], {
        kind: 'handoff-action',
        op: 'pause',
        source: 'native_overlay',
      });

      const inboxFiles = (await readdir(inboxDir)).filter((n) => n.endsWith('.json'));
      assert.equal(inboxFiles.length, 1, `Expected 1 atomic pause json file in handoff-inbox/, got ${JSON.stringify(inboxFiles)}`);

      // HandoffStore consumes C#'s atomic pause file directly without any Node re-write!
      const polled = store.pollInbox();
      assert.equal(polled.length, 1, 'HandoffStore.pollInbox() must consume native overlay pause file directly');
      assert.equal(polled[0].op, 'pause');
      assert.equal(polled[0].result.ok, true);
      assert.equal(store.getSnapshot().state, 'paused_by_user');

      // Back-compat handoff-inbox.jsonl is also appended
      const jsonlLines = (await readFile(inboxJsonl, 'utf8')).trim().split(/\r?\n/).filter(Boolean);
      assert.equal(jsonlLines.length, 1);
      assert.equal(JSON.parse(jsonlLines[0]).op, 'pause');
      summary.liveG41AtomicSoftPause = true;

      // 5B. IME TrackComposition: '-' (0xBD) and '=' (0xBB) candidate paging keys must NOT commit composition
      await ctrl.command('test_ime', { native: true, candidateVisible: false });
      await press(0x4E); // 'n'
      await press(0x49); // 'i'
      assert.equal(await ctrl.composing(), true, 'Typing pinyin letters must enter composing state');
      await press(0xBB); // '=' next candidate page
      assert.equal(await ctrl.composing(), true, 'Paging key "=" (0xBB) must NOT commit composition');
      await press(0xBD); // '-' previous candidate page
      assert.equal(await ctrl.composing(), true, 'Paging key "-" (0xBD) must NOT commit composition');
      await press(0x08); // Backspace inside composition
      assert.equal(await ctrl.composing(), true, 'Backspace (0x08) must NOT commit composition');
      await press(0x20); // Space commits
      assert.equal(await ctrl.composing(), false, 'Space (0x20) must commit composition');
      summary.liveImePagingKeysPreserved = true;

      // 5C. F-1.4: ProgressFrame WM_DPICHANGED while dragging (sizing=true) accepts cross-seam rect without bounce
      const dual = [
        { left: -1920, top: 0, width: 1920, height: 1040 },
        { left: 0, top: 0, width: 1920, height: 1040 },
      ];
      await ctrl.command('test_displays', { displays: dual });
      await ctrl.command('test_progress_dpi', { scale: 1.0 });
      await ctrl.command('test_progress_layout', { x: -300, y: 120, width: 360, height: 240 });
      // Cross-seam suggested rect spanning [-180..360] during active drag (sizing: true)
      await ctrl.command('test_progress_wm_dpichanged', { dpi: 192, x: -180, y: 120, width: 540, height: 360, sizing: true });
      const midDrag = await ctrl.command('status');
      assert.equal(midDrag.progressBounds.x, -180, 'WM_DPICHANGED while dragging must honor suggested cross-seam X without clamping bounce');
      assert.equal(midDrag.progressBounds.width, 540);
      assert.equal(midDrag.progressBounds.height, 360);

      // Non-dragging WM_DPICHANGED with completely off-screen rect still clamps cleanly
      await ctrl.command('test_progress_wm_dpichanged', { dpi: 144, x: -5000, y: 120, width: 540, height: 360, sizing: false });
      const nonDrag = await ctrl.command('status');
      assert.ok(nonDrag.progressBounds.x >= -1920 && nonDrag.progressBounds.x < 1920, `Non-drag off-screen rect must clamp cleanly, got x=${nonDrag.progressBounds.x}`);
      summary.liveDpiCrossSeamNoBounce = true;

      // 5D. F-1.2: 0-display topology transition hides frames cleanly and recovers without crashing
      await ctrl.command('test_restore_displays');
      await ctrl.command('begin', { indicatorEnabled: true, cursorIndicatorEnabled: false });
      const beforeZero = await ctrl.command('status');
      assert.ok(beforeZero.windows >= 1, 'Overlay frames should be active before 0-display drop');

      await ctrl.command('test_displays', { displays: [] });
      await pause(80);
      const duringZero = await ctrl.command('status');
      assert.equal(duringZero.ok, true, 'Helper must survive 0-display topology transition');
      assert.equal(duringZero.windows, 0, 'Overlays must hide cleanly on 0 displays');
      assert.equal(duringZero.paused, false, '0-display transition must not pause or abort task');

      await ctrl.command('test_restore_displays');
      let recovered = null;
      const deadline = Date.now() + 2500;
      while (Date.now() < deadline) {
        const s = await ctrl.command('status');
        if (s.windows >= 1) { recovered = s; break; }
        await pause(40);
      }
      assert.ok(recovered, 'Overlays must automatically recover once displays return');
      await ctrl.command('end');
      await ctrl.command('resume');
      summary.liveZeroDisplayCrashResilience = true;
    } finally {
      store.close();
      await ctrl.close();
      if (savedControlDir === undefined) delete process.env.WCU_CONTROL_DIR;
      else process.env.WCU_CONTROL_DIR = savedControlDir;
      if (savedInboxFile === undefined) delete process.env.WCU_HANDOFF_INBOX_FILE;
      else process.env.WCU_HANDOFF_INBOX_FILE = savedInboxFile;
    }
  }

  console.log(JSON.stringify({ passed: true, suite: 'v7-w6-native-takeover-clipboard', ...summary }));
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
