// W5-09 Native C# Clipboard & Takeover Upgrades verification suite.
// 1. Real .NET Framework 4.x csc.exe /warnaserror compilation of both C# helpers
//    into an isolated temp directory (0 errors, 0 warnings; never touches scripts/native/*).
// 2. Static contracts: 0 hardcoded Chinese in windows-takeover.cs (matching overlay-strings.mjs),
//    all HELPER_KEYS + HANDOFF_HELPER_KEYS intact, clipboard & IME class tables present.
// 3. Direct runtime verification against freshly compiled temp DLLs in private WindowStations:
//    - ClampRectToWorkArea pulling (-3200, 100) and disconnected host windows into primary work area
//    - 200% DPI default preset scaling (360x240 -> 720x480, top 70px -> 140px) + cap
//    - Live EnumWindows Chinese IME candidate window detection (visible & >10px vs hidden/<=10px)
//    - OpenClipboardWithRetry backoff recovery, 3 privacy exclusions on BOTH lease & restore,
//      lossless multi-format restore (CF_UNICODETEXT, CF_HDROP, HTML Format, RTF, CF_DIB <=16MB),
//      dangerous delayed OLE & >16MB CF_DIB skip, and GetClipboardSequenceNumber overwrite guard.
// 4. Live TakeoverControl IPC verification:
//    - ProgressFrame custom off-screen clamping + monitor hot-unplug snap-back
//    - Real WM_DPICHANGED (0x02E0) synchronized window + font scaling
//    - Non-activating soft pause button (WS_EX_NOACTIVATE + MA_NOACTIVATE + handoff-inbox.jsonl)
//    - Modern Chinese IME candidate composing override even when WM_IME_CONTROL returns false.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TakeoverControl } from '../mcp/takeover.mjs';
import { DEFAULT_SETTINGS } from '../mcp/settings.mjs';
import { HANDOFF_HELPER_KEYS, HELPER_KEYS } from '../mcp/overlay-strings.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const clipboardCsPath = path.join(repoRoot, 'scripts', 'windows-clipboard.cs');
const takeoverCsPath = path.join(repoRoot, 'scripts', 'windows-takeover.cs');
const powershell = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const EXPECTED_IME_CLASSES = [
  'SoPY_Comp',
  'WeaselCandidate',
  'WeType.NativeCandidate.Direct2D.v2',
  'Microsoft.IME.UIManager.CandidateWindow.Host',
  'QQPinyinCompWnd',
  'BaiduIME_Comp',
];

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
  const cscPath = probe.stdout.trim();
  assert.ok(cscPath.toLowerCase().endsWith('csc.exe'), `Unexpected csc.exe path: ${cscPath}`);
  return cscPath;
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
  assert.equal(
    res.status,
    0,
    `csc.exe failed for ${path.basename(sourcePath)} (exit=${res.status}):\n${combined}`
  );
  assert.equal(
    combined,
    '',
    `Expected 0 compiler warnings/errors for ${path.basename(sourcePath)}, got:\n${combined}`
  );
}

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-w5-native-csharp-'));
const results = {};

try {
  // 1. Real csc.exe /warnaserror compilation in isolated temp directory (0 errors, 0 warnings)
  const cscPath = locateCsc();
  const clipboardDll = path.join(root, 'wcu-clipboard-temp.dll');
  const takeoverDll = path.join(root, 'wcu-takeover-temp.dll');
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
  assert.ok((await stat(clipboardDll)).size > 1024, 'Compiled clipboard DLL must be non-empty');
  assert.ok((await stat(takeoverDll)).size > 4096, 'Compiled takeover DLL must be non-empty');
  results.cscZeroErrorsZeroWarnings = true;

  // 2. Static source contracts (0 hardcoded Chinese + required keys + required classes/helpers)
  {
    const takeoverSrc = await readFile(takeoverCsPath, 'utf8');
    const clipboardSrc = await readFile(clipboardCsPath, 'utf8');
    const stripComments = (source) =>
      source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:"'])\/\/.*$/gm, '$1');
    assert.equal(
      /[\u4e00-\u9fff]/.test(stripComments(takeoverSrc)),
      false,
      'windows-takeover.cs must contain zero hardcoded Chinese characters outside comments'
    );
    for (const key of [...HELPER_KEYS, ...HANDOFF_HELPER_KEYS]) {
      assert.ok(takeoverSrc.includes(`"${key}"`), `windows-takeover.cs must reference "${key}"`);
    }
    for (const cls of EXPECTED_IME_CLASSES) {
      assert.ok(takeoverSrc.includes(`"${cls}"`), `windows-takeover.cs must include IME class "${cls}"`);
    }
    assert.ok(takeoverSrc.includes('ClampRectToWorkArea'), 'windows-takeover.cs must define ClampRectToWorkArea');
    assert.ok(takeoverSrc.includes('handoff-inbox.jsonl'), 'windows-takeover.cs must write soft pause to handoff-inbox.jsonl');
    assert.ok(clipboardSrc.includes('OpenClipboardWithRetry'), 'windows-clipboard.cs must define OpenClipboardWithRetry');
    assert.ok(clipboardSrc.includes('WritePrivacyExclusions'), 'windows-clipboard.cs must define WritePrivacyExclusions');
    assert.ok(clipboardSrc.includes('ExcludeClipboardContentFromMonitorProcessing'));
    assert.ok(clipboardSrc.includes('CanIncludeInClipboardHistory'));
    assert.ok(clipboardSrc.includes('CanUploadToCloudClipboard'));
    assert.ok(clipboardSrc.includes('GetClipboardSequenceNumber'));
    assert.ok(clipboardSrc.includes('HTML Format'));
    assert.ok(clipboardSrc.includes('Rich Text Format'));
    results.staticContracts = true;
  }

  // 3. Direct runtime verification against freshly compiled temp DLLs in private WindowStations
  {
    const sampleFileA = path.join(root, 'sample-a.txt');
    const sampleFileB = path.join(root, 'sample-b.png');
    await writeFile(sampleFileA, 'alpha', 'utf8');
    await writeFile(sampleFileB, 'beta', 'utf8');

    const harnessPath = path.join(root, 'native-dll-harness.ps1');
    const harnessScript = `
param([string]$ClipboardDll, [string]$TakeoverDll, [string]$FileA, [string]$FileB)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes($ClipboardDll))
[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes($TakeoverDll))

Add-Type -ReferencedAssemblies @('System.Windows.Forms','System.Drawing',$ClipboardDll,$TakeoverDll) -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

public static class W5NativeHarness {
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

  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  struct WNDCLASSEX {
    public uint cbSize;
    public uint style;
    public IntPtr lpfnWndProc;
    public int cbClsExtra;
    public int cbWndExtra;
    public IntPtr hInstance;
    public IntPtr hIcon;
    public IntPtr hCursor;
    public IntPtr hbrBackground;
    public string lpszMenuName;
    public string lpszClassName;
    public IntPtr hIconSm;
  }
  delegate IntPtr WndProcDelegate(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern ushort RegisterClassEx(ref WNDCLASSEX wc);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool UnregisterClass(string className, IntPtr hInstance);
  [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateWindowEx(uint exStyle, string className, string windowName, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
  [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int cmd);
  [DllImport("user32.dll")] static extern bool MoveWindow(IntPtr hwnd, int x, int y, int w, int h, bool repaint);
  [DllImport("user32.dll")] static extern IntPtr DefWindowProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);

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

  static int ReadPrivacyDword(string name) {
    uint fmt = RegisterClipboardFormat(name);
    AssertTrue(fmt != 0, "RegisterClipboardFormat failed: " + name);
    AssertTrue(IsClipboardFormatAvailable(fmt), "Missing privacy exclusion format: " + name);
    byte[] bytes = GetBytes(fmt);
    AssertTrue(bytes != null && bytes.Length >= 4, "Invalid privacy format payload: " + name);
    return BitConverter.ToInt32(bytes, 0);
  }

  static void AssertAllThreePrivacyFormats(IntPtr owner) {
    AssertTrue(OpenClipboard(owner), "OpenClipboard failed during privacy check");
    try {
      AssertTrue(ReadPrivacyDword("ExcludeClipboardContentFromMonitorProcessing") == 1, "ExcludeClipboardContentFromMonitorProcessing must equal 1");
      AssertTrue(ReadPrivacyDword("CanIncludeInClipboardHistory") == 0, "CanIncludeInClipboardHistory must equal 0");
      AssertTrue(ReadPrivacyDword("CanUploadToCloudClipboard") == 0, "CanUploadToCloudClipboard must equal 0");
    } finally { CloseClipboard(); }
  }

  static byte[] BuildDropFiles(string[] paths) {
    var payload = new List<byte>();
    // DROPFILES header (20 bytes): pFiles=20, pt=(0,0), fNC=0, fWide=1
    payload.AddRange(BitConverter.GetBytes(20));
    payload.AddRange(BitConverter.GetBytes(0));
    payload.AddRange(BitConverter.GetBytes(0));
    payload.AddRange(BitConverter.GetBytes(0));
    payload.AddRange(BitConverter.GetBytes(1));
    foreach (string p in paths) {
      payload.AddRange(Encoding.Unicode.GetBytes(p + "\\0"));
    }
    payload.AddRange(Encoding.Unicode.GetBytes("\\0"));
    return payload.ToArray();
  }

  static byte[] BuildSmallDib() {
    // 4x4 24bpp BI_RGB DIB: 40-byte BITMAPINFOHEADER + 4 rows * 12 bytes = 88 bytes
    byte[] dib = new byte[40 + 48];
    BitConverter.GetBytes(40).CopyTo(dib, 0);   // biSize
    BitConverter.GetBytes(4).CopyTo(dib, 4);    // biWidth
    BitConverter.GetBytes(4).CopyTo(dib, 8);    // biHeight
    BitConverter.GetBytes((short)1).CopyTo(dib, 12);  // biPlanes
    BitConverter.GetBytes((short)24).CopyTo(dib, 14); // biBitCount
    BitConverter.GetBytes(0).CopyTo(dib, 16);   // biCompression = BI_RGB
    BitConverter.GetBytes(48).CopyTo(dib, 20);  // biSizeImage
    for (int i = 40; i < dib.Length; i++) dib[i] = (byte)((i * 37) & 0xFF);
    return dib;
  }

  static string ReadUnicode(IntPtr owner) {
    AssertTrue(WcuClipboardLease.OpenClipboardWithRetry(owner, 6), "OpenClipboardWithRetry failed for reader");
    try {
      IntPtr h = GetClipboardData(13);
      AssertTrue(h != IntPtr.Zero, "CF_UNICODETEXT missing");
      IntPtr p = GlobalLock(h);
      try { return Marshal.PtrToStringUni(p); }
      finally { GlobalUnlock(h); }
    } finally { CloseClipboard(); }
  }

  sealed class DelayedOleOwner : Form {
    internal uint EmbedFormat;
    internal volatile bool EmbedRendered;
    protected override void WndProc(ref Message m) {
      if (m.Msg == 0x305 && (uint)m.WParam.ToInt32() == EmbedFormat) {
        EmbedRendered = true;
        m.Result = IntPtr.Zero;
        return;
      }
      base.WndProc(ref m);
    }
  }

  public static void RunTakeoverUnitTests() {
    var primary = new Rectangle[] { new Rectangle(0, 0, 1920, 1040) };
    // 1. Disconnected left monitor (-3200, 100) clamped back onto primary work area
    var pulledLeft = DshTakeover.Host.ClampRectToWorkArea(new Rectangle(-3200, 100, 360, 240), primary);
    AssertTrue(pulledLeft == new Rectangle(0, 100, 360, 240), "Disconnected left rect not clamped: " + pulledLeft);

    // 2. Disconnected far-right/bottom monitor clamped inside primary work area
    var pulledRight = DshTakeover.Host.ClampRectToWorkArea(new Rectangle(5000, 2200, 360, 240), primary);
    AssertTrue(pulledRight == new Rectangle(1560, 800, 360, 240), "Disconnected right rect not clamped: " + pulledRight);

    // 3. Multi-monitor active left screen keeps negative coordinates untouched
    var dual = new Rectangle[] { new Rectangle(-1920, 0, 1920, 1040), new Rectangle(0, 0, 1920, 1040) };
    var onLeft = DshTakeover.Host.ClampRectToWorkArea(new Rectangle(-1500, 100, 360, 240), dual);
    AssertTrue(onLeft == new Rectangle(-1500, 100, 360, 240), "Active left monitor rect was moved unexpectedly: " + onLeft);

    // 4. L-shaped virtual screen hole pulled to nearest real display
    var lShaped = new Rectangle[] { new Rectangle(-1920, 360, 1920, 1040), new Rectangle(0, 0, 1920, 1040) };
    var fromHole = DshTakeover.Host.ClampRectToWorkArea(new Rectangle(-1800, 0, 360, 240), lShaped);
    AssertTrue(fromHole == new Rectangle(-1800, 360, 360, 240), "L-shaped hole rect not pulled into left work area: " + fromHole);

    // 5. HostCompact restore bounds: disconnected pulled back, valid DWM -7px border kept
    var hostPulled = DshTakeover.Host.ResolveHostRestoreBounds(new Rectangle(-3200, 100, 1000, 700), primary);
    AssertTrue(hostPulled == new Rectangle(0, 100, 1000, 700), "Disconnected HostCompact restore not clamped: " + hostPulled);
    var hostDwmEdge = DshTakeover.Host.ResolveHostRestoreBounds(new Rectangle(-7, 0, 1000, 700), primary);
    AssertTrue(hostDwmEdge == new Rectangle(-7, 0, 1000, 700), "Valid on-screen HostCompact DWM border shifted: " + hostDwmEdge);

    // 6. High DPI preset scaling: 100% -> 360x240 top 70, 200% -> 720x480 top 140, 400% -> capped at 2.5x (900x600 top 175)
    var p100 = DshTakeover.Host.ComputeProgressPresetBounds(new Rectangle(0, 0, 1920, 1040), new Size(360, 240), "top-right", Rectangle.Empty, 1.0f);
    AssertTrue(p100 == new Rectangle(1540, 70, 360, 240), "100% preset mismatch: " + p100);
    var p200 = DshTakeover.Host.ComputeProgressPresetBounds(new Rectangle(0, 0, 3840, 2080), new Size(360, 240), "top-right", Rectangle.Empty, 2.0f);
    AssertTrue(p200 == new Rectangle(3080, 140, 720, 480), "200% 4K preset mismatch: " + p200);
    var p400 = DshTakeover.Host.ComputeProgressPresetBounds(new Rectangle(0, 0, 3840, 2080), new Size(360, 240), "top-right", Rectangle.Empty, 4.0f);
    AssertTrue(p400.Width == 900 && p400.Height == 600 && p400.Y == 175, "400% cap mismatch: " + p400);

    // 7. IME candidate class table & size thresholds
    string[] expected = new string[] {
      "SoPY_Comp", "WeaselCandidate", "WeType.NativeCandidate.Direct2D.v2",
      "Microsoft.IME.UIManager.CandidateWindow.Host", "QQPinyinCompWnd", "BaiduIME_Comp"
    };
    string[] actual = DshTakeover.Host.GetImeCandidateWindowClasses();
    AssertTrue(actual.Length >= expected.Length, "IME class table too short");
    foreach (string cls in expected) {
      AssertTrue(DshTakeover.Host.IsImeCandidateWindowClass(cls), "Missing IME class: " + cls);
      AssertTrue(DshTakeover.Host.IsImeCandidateWindowClass(cls.ToUpperInvariant()), "Case-insensitive check failed: " + cls);
    }
    AssertTrue(!DshTakeover.Host.IsImeCandidateWindowClass("SoPY_Status"), "Status bar must not match candidate table");
    AssertTrue(!DshTakeover.Host.IsImeCandidateWindowClass("Notepad"), "Ordinary app must not match candidate table");
    AssertTrue(!DshTakeover.Host.IsVisibleCandidateWindowSize(0, 0), "0x0 must be ignored");
    AssertTrue(!DshTakeover.Host.IsVisibleCandidateWindowSize(10, 10), "10x10 must be ignored");
    AssertTrue(!DshTakeover.Host.IsVisibleCandidateWindowSize(10, 40), "width 10 must be ignored");
    AssertTrue(DshTakeover.Host.IsVisibleCandidateWindowSize(11, 11), "11x11 must pass");
  }

  public static void RunPrivateStationTests(string fileA, string fileB) {
    // 1. Live EnumWindows IME candidate window test on a hidden desktop inside WinSta0
    //    (invisible to the user, while preserving real WinSta0 desktop visibility semantics).
    IntPtr imeDesk = CreateDesktop("WCU-W5-IME-" + Guid.NewGuid().ToString("N"), IntPtr.Zero, IntPtr.Zero, 0, 0x1ff, IntPtr.Zero);
    AssertTrue(imeDesk != IntPtr.Zero, "Hidden IME test desktop unavailable");
    Exception imeFailure = null;
    try {
      var imeWorker = new Thread(delegate() {
        try {
          AssertTrue(SetThreadDesktop(imeDesk), "SetThreadDesktop(imeDesk) failed");
          RunImeWindowDetectionInStation();
        } catch (Exception ex) { imeFailure = ex; }
      });
      imeWorker.IsBackground = true;
      imeWorker.SetApartmentState(ApartmentState.STA);
      imeWorker.Start();
      if (!imeWorker.Join(10000)) throw new TimeoutException("Hidden IME desktop harness timed out");
      if (imeFailure != null) throw new Exception("IME desktop harness failed: " + imeFailure.Message, imeFailure);
    } finally {
      CloseDesktop(imeDesk);
    }

    // 2. Live clipboard tests inside a private WindowStation (100% isolated clipboard).
    IntPtr original = GetProcessWindowStation();
    IntPtr station = CreateWindowStation("WCU-W5-" + Guid.NewGuid().ToString("N"), 0, 0x37f, IntPtr.Zero);
    AssertTrue(station != IntPtr.Zero && SetProcessWindowStation(station), "Private WindowStation unavailable");
    IntPtr desktop = IntPtr.Zero;
    Exception failure = null;
    try {
      desktop = CreateDesktop("Default", IntPtr.Zero, IntPtr.Zero, 0, 0x1ff, IntPtr.Zero);
      AssertTrue(desktop != IntPtr.Zero, "Private desktop unavailable");
      var worker = new Thread(delegate() {
        try {
          AssertTrue(SetThreadDesktop(desktop), "SetThreadDesktop failed");
          RunClipboardTestsInStation(fileA, fileB);
        } catch (Exception ex) { failure = ex; }
      });
      worker.IsBackground = true;
      worker.SetApartmentState(ApartmentState.STA);
      worker.Start();
      if (!worker.Join(15000)) throw new TimeoutException("Private station harness timed out");
      if (failure != null) throw new Exception("Private station harness failed: " + failure.Message, failure);
    } finally {
      SetProcessWindowStation(original);
      if (desktop != IntPtr.Zero) CloseDesktop(desktop);
      CloseWindowStation(station);
    }
  }

  static void RunImeWindowDetectionInStation() {
    // Baseline: no IME candidate windows exist in our fresh private desktop.
    AssertTrue(!DshTakeover.Host.HasVisibleImeCandidateWindow(), "Fresh private desktop must report no IME candidate window");
    WndProcDelegate proc = delegate(IntPtr h, uint m, IntPtr w, IntPtr l) { return DefWindowProc(h, m, w, l); };
    IntPtr hInst = GetModuleHandle(null);
    var wc = new WNDCLASSEX {
      cbSize = (uint)Marshal.SizeOf(typeof(WNDCLASSEX)),
      lpfnWndProc = Marshal.GetFunctionPointerForDelegate(proc),
      hInstance = hInst,
      lpszClassName = "WeaselCandidate"
    };
    ushort atom = RegisterClassEx(ref wc);
    AssertTrue(atom != 0, "RegisterClassEx(WeaselCandidate) failed");
    IntPtr hwnd = IntPtr.Zero;
    try {
      // 1. Created hidden -> false
      hwnd = CreateWindowEx(0x08000088u, "WeaselCandidate", "", 0x80000000u, 100, 100, 220, 48, IntPtr.Zero, IntPtr.Zero, hInst, IntPtr.Zero);
      AssertTrue(hwnd != IntPtr.Zero, "CreateWindowEx(WeaselCandidate) failed");
      AssertTrue(!DshTakeover.Host.HasVisibleImeCandidateWindow(), "Hidden candidate window must not trigger composing");
      // 2. Visible but 8x8 (<= 10px dormant shell) -> false
      // Note: First ShowWindow in a windowsHide=true process obeys STARTUPINFO.wShowWindow (SW_HIDE),
      // so call ShowWindow twice to actually show the test window on the private desktop.
      MoveWindow(hwnd, 100, 100, 8, 8, false);
      ShowWindow(hwnd, 4); // consume STARTUPINFO.wShowWindow
      ShowWindow(hwnd, 4); // SW_SHOWNOACTIVATE
      AssertTrue(!DshTakeover.Host.HasVisibleImeCandidateWindow(), "Tiny <=10px candidate window must not trigger composing");
      // 3. Visible and 220x48 (> 10px active candidate popup) -> true!
      MoveWindow(hwnd, 100, 100, 220, 48, false);
      ShowWindow(hwnd, 4);
      AssertTrue(DshTakeover.Host.HasVisibleImeCandidateWindow(), "Visible >10px WeaselCandidate window MUST trigger composing");
      // 4. Hidden again -> false
      ShowWindow(hwnd, 0); // SW_HIDE
      AssertTrue(!DshTakeover.Host.HasVisibleImeCandidateWindow(), "Re-hidden candidate window must stop triggering composing");
    } finally {
      if (hwnd != IntPtr.Zero) DestroyWindow(hwnd);
      UnregisterClass("WeaselCandidate", hInst);
      GC.KeepAlive(proc);
    }
  }

  static void RunClipboardTestsInStation(string fileA, string fileB) {
    int pid = System.Diagnostics.Process.GetCurrentProcess().Id;
    uint fmtHtml = RegisterClipboardFormat("HTML Format");
    uint fmtRtf = RegisterClipboardFormat("Rich Text Format");
    uint fmtEmbed = RegisterClipboardFormat("Embed Source");

    using (var consumer = new Form()) {
      IntPtr hwnd = consumer.Handle;

      // A. OpenClipboardWithRetry backoff recovery while another thread holds clipboard for 55ms
      var lockedEvt = new ManualResetEvent(false);
      var holder = new Thread(delegate() {
        if (OpenClipboard(IntPtr.Zero)) {
          lockedEvt.Set();
          Thread.Sleep(55);
          CloseClipboard();
        } else {
          lockedEvt.Set();
        }
      });
      holder.IsBackground = true;
      holder.Start();
      AssertTrue(lockedEvt.WaitOne(1000), "Clipboard lock holder did not start");
      var sw = System.Diagnostics.Stopwatch.StartNew();
      bool acquired = WcuClipboardLease.OpenClipboardWithRetry(hwnd, 6);
      sw.Stop();
      holder.Join(1000);
      AssertTrue(acquired, "OpenClipboardWithRetry must recover after brief contention");
      CloseClipboard();
      AssertTrue(sw.ElapsedMilliseconds >= 20, "OpenClipboardWithRetry should back off while clipboard is busy");

      // B. Lossless multi-format snapshot & restore + 3 privacy exclusions on BOTH lease and restore!
      string origText = "Original Unicode Text 2026";
      byte[] origHtml = Encoding.UTF8.GetBytes("Version:0.9\\r\\nStartHTML:00000000\\r\\nEndHTML:00000040\\r\\n<b>Hello</b>\\0");
      byte[] origRtf = Encoding.ASCII.GetBytes("{\\\\rtf1\\\\ansi Hello RTF}\\0");
      byte[] origDrop = BuildDropFiles(new string[] { fileA, fileB });
      byte[] origDib = BuildSmallDib();

      AssertTrue(OpenClipboard(hwnd), "OpenClipboard failed to seed multi-format clipboard");
      try {
        AssertTrue(EmptyClipboard(), "EmptyClipboard failed");
        PutBytes(13, Encoding.Unicode.GetBytes(origText + "\\0"));
        PutBytes(fmtHtml, origHtml);
        PutBytes(fmtRtf, origRtf);
        PutBytes(15, origDrop);
        PutBytes(8, origDib);
      } finally { CloseClipboard(); }

      using (var lease = new WcuClipboardLease("Leased Paste Payload", true, pid)) {
        // Privacy exclusions must be present while lease is active
        AssertAllThreePrivacyFormats(hwnd);
        lease.MarkPasteSent(IntPtr.Zero);
        AssertTrue(ReadUnicode(hwnd) == "Leased Paste Payload", "Consumer did not receive leased text");
        AssertTrue(lease.Complete(2000), "Lease did not confirm target read");
        AssertTrue(lease.Restored, "Lease did not restore original multi-format clipboard");
        AssertTrue(lease.RestoredWithPrivacyExclusions, "RestoredWithPrivacyExclusions must be true");
        AssertTrue(lease.PreservedFormatCount >= 5, "Expected >=5 preserved formats, got " + lease.PreservedFormatCount);
      }

      // Privacy exclusions MUST ALSO BE PRESENT on restored clipboard (prevents Win+V duplicate entry!)
      AssertAllThreePrivacyFormats(hwnd);

      // Verify every single restored format byte-for-byte!
      AssertTrue(OpenClipboard(hwnd), "OpenClipboard failed after restore");
      try {
        byte[] rUni = GetBytes(13);
        AssertTrue(rUni != null && Encoding.Unicode.GetString(rUni).TrimEnd('\\0') == origText, "CF_UNICODETEXT mismatch after restore");
        byte[] rHtml = GetBytes(fmtHtml);
        AssertTrue(rHtml != null && rHtml.Length == origHtml.Length, "HTML Format missing/corrupt after restore");
        for (int i = 0; i < origHtml.Length; i++) AssertTrue(rHtml[i] == origHtml[i], "HTML byte mismatch at " + i);
        byte[] rRtf = GetBytes(fmtRtf);
        AssertTrue(rRtf != null && rRtf.Length == origRtf.Length, "Rich Text Format missing/corrupt after restore");
        for (int i = 0; i < origRtf.Length; i++) AssertTrue(rRtf[i] == origRtf[i], "RTF byte mismatch at " + i);
        byte[] rDrop = GetBytes(15);
        AssertTrue(rDrop != null && rDrop.Length == origDrop.Length, "CF_HDROP missing/corrupt after restore");
        for (int i = 0; i < origDrop.Length; i++) AssertTrue(rDrop[i] == origDrop[i], "CF_HDROP byte mismatch at " + i);
        byte[] rDib = GetBytes(8);
        AssertTrue(rDib != null && rDib.Length == origDib.Length, "CF_DIB missing/corrupt after restore");
        for (int i = 0; i < origDib.Length; i++) AssertTrue(rDib[i] == origDib[i], "CF_DIB byte mismatch at " + i);
      } finally { CloseClipboard(); }

      // C. Oversized CF_DIB (> 16MB) safely skipped while preserving CF_UNICODETEXT
      byte[] hugeDib = new byte[WcuClipboardLease.MaxDibBytes + 4096];
      BitConverter.GetBytes(40).CopyTo(hugeDib, 0);
      AssertTrue(OpenClipboard(hwnd), "OpenClipboard failed for oversized DIB test");
      try {
        EmptyClipboard();
        PutBytes(13, Encoding.Unicode.GetBytes("Keep Text Skip Huge DIB\\0"));
        PutBytes(8, hugeDib);
      } finally { CloseClipboard(); }
      using (var lease = new WcuClipboardLease("Temp Over Huge DIB", true, pid)) {
        lease.Dispose();
        lease.Complete(2000);
        AssertTrue(lease.Restored, "Cancelled lease over huge DIB must still restore text");
      }
      AssertTrue(OpenClipboard(hwnd), "OpenClipboard failed after huge DIB restore");
      try {
        byte[] rUni = GetBytes(13);
        AssertTrue(rUni != null && Encoding.Unicode.GetString(rUni).TrimEnd('\\0') == "Keep Text Skip Huge DIB", "Text not restored when huge DIB skipped");
        AssertTrue(!IsClipboardFormatAvailable(8), "Oversized >16MB CF_DIB must be skipped, not copied");
      } finally { CloseClipboard(); }

      // D. Dangerous delayed OLE format (Embed Source) must NEVER be rendered
      using (var oleOwner = new DelayedOleOwner { EmbedFormat = fmtEmbed }) {
        IntPtr oleHwnd = oleOwner.Handle;
        AssertTrue(OpenClipboard(oleHwnd), "OpenClipboard failed for delayed OLE test");
        try {
          EmptyClipboard();
          PutBytes(13, Encoding.Unicode.GetBytes("Safe Text Next To Delayed OLE\\0"));
          SetClipboardData(fmtEmbed, IntPtr.Zero); // delayed OLE format!
        } finally { CloseClipboard(); }
        using (var lease = new WcuClipboardLease("Temp Over Delayed OLE", true, pid)) {
          lease.Dispose();
          lease.Complete(2000);
          AssertTrue(lease.Restored, "Cancelled lease over delayed OLE must restore safe text");
        }
        AssertTrue(!oleOwner.EmbedRendered, "Delayed OLE Embed Source MUST NEVER be rendered during snapshot!");
        AssertTrue(ReadUnicode(hwnd) == "Safe Text Next To Delayed OLE", "Safe text next to OLE not restored");
      }

      // E. Sequence-number overwrite guard: user copies new text mid-lease -> MUST NOT overwrite!
      Clipboard.SetText("Before Lease Text");
      using (var lease = new WcuClipboardLease("Mid Lease Temp", true, pid)) {
        uint seqBeforeUser = lease.LeaseSequenceNumber;
        AssertTrue(seqBeforeUser > 0, "LeaseSequenceNumber must be recorded");
        Clipboard.SetText("User Copied Fresh Content");
        lease.Dispose();
        lease.Complete(2000);
        AssertTrue(!lease.Restored, "Lease must abandon restore when sequence number / owner changed");
      }
      AssertTrue(ReadUnicode(hwnd) == "User Copied Fresh Content", "User new clipboard copy was overwritten!");
    }
  }
}
'@

[W5NativeHarness]::RunTakeoverUnitTests()
[W5NativeHarness]::RunPrivateStationTests($FileA, $FileB)
Write-Output 'W5_DLL_HARNESS_OK'
`;
    await writeFile(harnessPath, harnessScript, 'utf8');
    const run = spawnSync(
      powershell,
      [
        '-NoProfile',
        '-STA',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        harnessPath,
        '-ClipboardDll',
        clipboardDll,
        '-TakeoverDll',
        takeoverDll,
        '-FileA',
        sampleFileA,
        '-FileB',
        sampleFileB,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 45000 }
    );
    assert.equal(
      run.status,
      0,
      `Native DLL harness failed (exit=${run.status}):\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`
    );
    assert.ok(run.stdout.includes('W5_DLL_HARNESS_OK'), `Unexpected harness output: ${run.stdout}`);
    results.directDllGeometryDpiImeAndClipboard = true;
  }

  // 4. Live TakeoverControl IPC end-to-end verification
  {
    const inboxDir = path.join(root, 'control');
    const inboxFile = path.join(inboxDir, 'handoff-inbox.jsonl');
    const savedControlDir = process.env.WCU_CONTROL_DIR;
    const savedInboxFile = process.env.WCU_HANDOFF_INBOX_FILE;
    process.env.WCU_CONTROL_DIR = inboxDir;
    delete process.env.WCU_HANDOFF_INBOX_FILE;

    const handoffActions = [];
    const ctrl = new TakeoverControl({
      powershell,
      testMode: true,
      locale: 'en',
      config: {
        ...DEFAULT_SETTINGS,
        progressOverlayEnabled: true,
        progressOverlayLocked: false,
        indicatorEnabled: false,
        cursorIndicatorEnabled: false,
      },
      onHandoffAction: (msg) => handoffActions.push(msg),
    });
    ctrl.disabledForTest = false;

    try {
      // 4A. ClampRectToWorkArea via IPC + ProgressFrame custom off-screen coordinate recovery & hot-unplug snap-back
      const primaryOnly = [{ left: 0, top: 0, width: 1920, height: 1040 }];
      const clampedRpc = await ctrl.command('test_clamp_rect', {
        x: -3200,
        y: 100,
        width: 360,
        height: 240,
        workAreas: primaryOnly,
      });
      assert.deepEqual(
        { x: clampedRpc.x, y: clampedRpc.y, width: clampedRpc.width, height: clampedRpc.height },
        { x: 0, y: 100, width: 360, height: 240 },
        'IPC ClampRectToWorkArea must pull (-3200, 100) into primary work area'
      );

      await ctrl.command('test_displays', { displays: primaryOnly });
      await ctrl.command('progress', {
        enabled: true,
        settings: {
          ...DEFAULT_SETTINGS,
          progressOverlayEnabled: true,
          progressOverlayLocked: false,
          progressOverlayPosition: 'custom',
          progressOverlayX: -3200,
          progressOverlayY: 100,
          progressOverlayWidth: 360,
          progressOverlayHeight: 240,
        },
        progress: {
          step: 1,
          status: 'acting',
          reasoning: Array.from({ length: 12 }, (_, i) => `Line ${i + 1}: verifying high-DPI layout and clamping.`).join('\n'),
        },
      });
      await pause(60);

      const clampedStatus = await ctrl.command('status');
      assert.equal(clampedStatus.progressVisible, true);
      assert.equal(clampedStatus.progressBounds.x, 0, 'Disconnected (-3200, 100) ProgressFrame must clamp X to 0');
      assert.equal(clampedStatus.progressBounds.y, 100, 'Disconnected (-3200, 100) ProgressFrame must keep Y=100');
      assert.equal(clampedStatus.progressNoActivate, true, 'ProgressFrame must always set WS_EX_NOACTIVATE');

      // Hot-unplug simulation: place on secondary left monitor, then unplug it
      const dualDisplays = [
        { left: -1920, top: 0, width: 1920, height: 1040 },
        { left: 0, top: 0, width: 1920, height: 1040 },
      ];
      await ctrl.command('test_displays', { displays: dualDisplays });
      await ctrl.command('progress', {
        enabled: true,
        settings: {
          ...DEFAULT_SETTINGS,
          progressOverlayEnabled: true,
          progressOverlayLocked: false,
          progressOverlayPosition: 'custom',
          progressOverlayX: -1500,
          progressOverlayY: 120,
          progressOverlayWidth: 360,
          progressOverlayHeight: 240,
        },
        progress: { step: 2, status: 'working', reasoning: 'Placed on secondary left monitor.' },
      });
      await pause(60);
      assert.equal((await ctrl.command('status')).progressBounds.x, -1500, 'Window stays on active left monitor');

      // Unplug left monitor -> RefreshDisplays must automatically snap ProgressFrame back to primary!
      await ctrl.command('test_displays', { displays: primaryOnly });
      await ctrl.command('begin', { indicatorEnabled: false, cursorIndicatorEnabled: false });
      let snapped = null;
      const snapDeadline = Date.now() + 2500;
      while (Date.now() < snapDeadline) {
        const s = await ctrl.command('status');
        if (s.progressBounds && s.progressBounds.x >= 0 && s.progressBounds.x < 1920) {
          snapped = s;
          break;
        }
        await pause(40);
      }
      await ctrl.command('end');
      await ctrl.command('resume');
      assert.ok(snapped, 'ProgressFrame must snap back onto primary monitor after left monitor unplug');
      assert.equal(snapped.progressBounds.x, 0);
      results.liveOffscreenClampAndHotUnplug = true;

      // 4B. 200% DPI preset scaling + real Win32 WM_DPICHANGED (0x02E0) synchronized resize
      const geom200 = await ctrl.command('test_compact_geometry', {
        primaryWidth: 3840,
        primaryHeight: 2080,
        overlayWidth: 360,
        overlayHeight: 240,
        position: 'top-right',
        overlayDpiScale: 2.0,
      });
      assert.deepEqual(
        geom200.resting,
        [3080, 140, 720, 480],
        '200% DPI preset must scale 360x240 -> 720x480 and top 70px -> 140px'
      );

      // Start at 100% DPI (360x240), then dispatch real Win32 WM_DPICHANGED to 192 DPI (200%)
      await ctrl.command('test_progress_dpi', { scale: 1.0 });
      await ctrl.command('test_progress_layout', { x: 80, y: 100, width: 360, height: 240 });
      await ctrl.command('test_progress_wm_dpichanged', { dpi: 192 });
      const after200 = await ctrl.command('status');
      assert.equal(after200.progressReading.dpiScale, 2, 'WM_DPICHANGED 192 DPI must set dpiScale=2');
      assert.ok(
        Math.abs(after200.progressReading.emPixels - 14.667 * 2) < 0.2,
        `WM_DPICHANGED 192 DPI must scale font pixels, got ${after200.progressReading.emPixels}`
      );
      assert.equal(after200.progressBounds.width, 720, 'WM_DPICHANGED 100%->200% must scale window width 360->720');
      assert.equal(after200.progressBounds.height, 480, 'WM_DPICHANGED 100%->200% must scale window height 240->480');
      const visibleLinesAt200 = Math.floor(after200.progressReading.viewport.height / after200.progressReading.lineHeight);
      assert.ok(
        visibleLinesAt200 >= 5,
        `200% DPI scaled ProgressFrame must show >=5 body lines instead of 2, got ${visibleLinesAt200}`
      );

      // Also verify WM_DPICHANGED honors lParam suggested RECT when provided
      await ctrl.command('test_progress_wm_dpichanged', { dpi: 144, x: 120, y: 140, width: 540, height: 360 });
      const afterSuggested = await ctrl.command('status');
      assert.equal(afterSuggested.progressReading.dpiScale, 1.5);
      assert.equal(afterSuggested.progressBounds.width, 540);
      assert.equal(afterSuggested.progressBounds.height, 360);
      results.liveHighDpiAndWmDpiChanged = true;

      // 4C. Non-activating Soft Pause button (WS_EX_NOACTIVATE + MA_NOACTIVATE + handoff-inbox.jsonl + zero stray blue)
      const hoverStatus = afterSuggested.progressHover;
      assert.ok(hoverStatus.pauseZone && hoverStatus.pauseZone.width >= 20 && hoverStatus.pauseZone.height >= 20);
      assert.ok(hoverStatus.pauseLabel === 'Pause' || hoverStatus.pauseLabel === '||', `Unexpected pauseLabel: ${hoverStatus.pauseLabel}`);
      assert.ok(
        hoverStatus.pauseZone.x + hoverStatus.pauseZone.width <= hoverStatus.lockZone.x,
        'PauseZone must not overlap LockZone'
      );

      const renderCheck = await ctrl.command('test_render_progress', { path: path.join(root, 'soft-pause.png') });
      assert.equal(renderCheck.capture.strayHeaderPixels, 0, 'Soft pause button must keep header stray blue pixels at 0');

      const actionsBefore = handoffActions.length;
      const pauseClick = await ctrl.command('test_progress_pause_click');
      assert.equal(pauseClick.click.hit, 1, 'Pause button WM_NCHITTEST must return HTCLIENT (1)');
      assert.equal(pauseClick.click.mouseActivate, 3, 'Pause button WM_MOUSEACTIVATE must return MA_NOACTIVATE (3)');
      assert.equal(pauseClick.click.noActivate, true, 'ProgressFrame must retain WS_EX_NOACTIVATE');
      assert.notEqual(pauseClick.foreground, afterSuggested.progressWindow, 'Clicking soft pause must never steal focus');
      assert.equal(handoffActions.length, actionsBefore + 1, 'Soft pause must emit handoff-action event');
      assert.deepEqual(handoffActions[handoffActions.length - 1], {
        kind: 'handoff-action',
        op: 'pause',
        source: 'native_overlay',
      });

      const inboxLines = (await readFile(inboxFile, 'utf8'))
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      assert.equal(inboxLines.length, 1, 'Soft pause must append 1 JSONL record to handoff-inbox.jsonl');
      assert.equal(inboxLines[0].op, 'pause');
      assert.equal(inboxLines[0].source, 'native_overlay');
      results.liveNonActivatingSoftPause = true;

      // 4D. Modern Chinese IME candidate class table & composing override via IPC
      const imeMeta = await ctrl.command('test_ime_candidates');
      assert.deepEqual(imeMeta.classes, EXPECTED_IME_CLASSES, 'Runtime IME candidate class table must match spec');
      await ctrl.command('test_ime', { native: false, candidateVisible: true });
      assert.equal(
        await ctrl.composing(),
        true,
        'Visible IME candidate window must report composing=true even when WM_IME_CONTROL returns false'
      );
      await ctrl.command('test_ime', { native: false, candidateVisible: false });
      assert.equal(await ctrl.composing(), false);
      results.liveImeCandidateDetection = true;
    } finally {
      await ctrl.close();
      if (savedControlDir === undefined) delete process.env.WCU_CONTROL_DIR;
      else process.env.WCU_CONTROL_DIR = savedControlDir;
      if (savedInboxFile === undefined) delete process.env.WCU_HANDOFF_INBOX_FILE;
      else process.env.WCU_HANDOFF_INBOX_FILE = savedInboxFile;
    }
  }

  console.log(JSON.stringify({ passed: true, suite: 'v7-w5-native-csharp-upgrades', ...results }));
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
