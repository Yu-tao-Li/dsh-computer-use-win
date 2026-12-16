// Iteration 3 Wave-3A (Iter3-W12) Native C# Takeover Overlay & Clipboard Verification Suite.
// Verifies B14 + B09 fixes without touching scripts/native/ or opening any visible host GUI window:
// 1. Strict C# 5 (.NET Framework 4.x csc.exe) syntax guard + Zero-CJK contract.
// 2. Real csc.exe /warnaserror /target:library compilation into an isolated temp directory (0 errors, 0 warnings).
// 3. Static defense contracts for windows-takeover.cs & windows-clipboard.cs.
// 4. Compiled temp DLL runtime verification inside an isolated private WindowStation (zero visible desktop windows):
//    - Unlocked ProgressFrame header vs PauseZone / Pause disc pixel clearance across 100%-250% DPI
//    - ProgressFrame MinimumSize DPI scaling + WM_DPICHANGED up/down transitions + HostCompact DPI geometry
//    - Controller.HideFrames per-window try/catch isolation when a frame handle is already destroyed
//    - WcuClipboardLease prePasteAuthorizedRendered && pasteSent && !closing && sameSequence gate
//      (truth-table matrix + live Win32 unsent timeout, cancelled-in-grace, preempted-in-grace, and valid delivery).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const takeoverCsPath = path.join(repoRoot, 'scripts', 'windows-takeover.cs');
const clipboardCsPath = path.join(repoRoot, 'scripts', 'windows-clipboard.cs');
const powershell = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';

function stripCommentsAndStringsForSyntaxCheck(source) {
  let out = '';
  let i = 0;
  let inLineComment = false;
  let inBlockComment = false;
  let inString = false;
  let inVerbatimString = false;
  let inChar = false;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        out += '\n';
      }
      i++;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 2;
      } else {
        if (ch === '\n') out += '\n';
        i++;
      }
      continue;
    }
    if (inVerbatimString) {
      if (ch === '"' && next === '"') {
        i += 2;
      } else if (ch === '"') {
        inVerbatimString = false;
        out += '""';
        i++;
      } else {
        if (ch === '\n') out += '\n';
        i++;
      }
      continue;
    }
    if (inString) {
      if (ch === '\\') {
        i += 2;
      } else if (ch === '"') {
        inString = false;
        out += '""';
        i++;
      } else {
        i++;
      }
      continue;
    }
    if (inChar) {
      if (ch === '\\') {
        i += 2;
      } else if (ch === "'") {
        inChar = false;
        out += "''";
        i++;
      } else {
        i++;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 2;
      continue;
    }
    // Preserve interpolation prefixes ($", $@", @$") BEFORE consuming string literals so C# 6+ checks catch them.
    if (ch === '$' && next === '"') {
      out += '$"';
      inString = true;
      i += 2;
      continue;
    }
    if ((ch === '$' && next === '@' && source[i + 2] === '"') || (ch === '@' && next === '$' && source[i + 2] === '"')) {
      out += '$@"';
      inVerbatimString = true;
      i += 3;
      continue;
    }
    if (ch === '@' && next === '"') {
      inVerbatimString = true;
      i += 2;
      continue;
    }
    if (ch === '"') {
      inString = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inChar = true;
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function assertCSharp5Compatible(fileName, source) {
  const code = stripCommentsAndStringsForSyntaxCheck(source);
  assert.equal(/\$@?"/.test(code), false, `${fileName} must not use C# 6+ interpolated strings ($"...")`);
  assert.equal(/\?\./.test(code), false, `${fileName} must not use C# 6+ null-conditional operator (?.)`);
  assert.equal(/\?\[/.test(code), false, `${fileName} must not use C# 6+ null-conditional indexer (?[)`);
  assert.equal(/\bnameof\s*\(/.test(code), false, `${fileName} must not use C# 6+ nameof(...)`);
  // Expression-bodied property/method declarations (C# 6+): e.g. "int Foo => bar;" or "void Foo() => bar();"
  // Note: lambdas inside call arguments or assignments like "x => ..." remain valid C# 3+.
  const exprBodyMember = /(?:^|[{;])\s*(?:(?:public|internal|private|protected|static|override|virtual|sealed|readonly|new)\s+)+[A-Za-z0-9_<>,.\[\]\s]+\s+[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?\s*=>/m;
  assert.equal(exprBodyMember.test(code), false, `${fileName} must not use C# 6+ expression-bodied members`);
}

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
    `Expected 0 warnings/errors for ${path.basename(sourcePath)}, got:\n${combined}`
  );
}

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-iter3-w12-native-'));
const summary = {};

try {
  const [takeoverCs, clipboardCs] = await Promise.all([
    readFile(takeoverCsPath, 'utf8'),
    readFile(clipboardCsPath, 'utf8'),
  ]);

  // =========================================================================
  // 1. C# 5 compatibility & Zero-CJK static guard
  // =========================================================================
  assertCSharp5Compatible('scripts/windows-takeover.cs', takeoverCs);
  assertCSharp5Compatible('scripts/windows-clipboard.cs', clipboardCs);
  const stripComments = (source) =>
    source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:"'])\/\/.*$/gm, '$1');
  assert.equal(/[\u4e00-\u9fff]/.test(stripComments(takeoverCs)), false, 'windows-takeover.cs must contain 0 CJK chars outside comments');
  summary.csharp5AndZeroCjk = true;

  // =========================================================================
  // 2. Static source contracts for B14 + B09 fixes
  // =========================================================================
  // 2A. ProgressFrame unlocked header vs Pause button clearance
  assert.ok(!takeoverCs.includes('Width-Px(Locked?52:96)'), 'Old overlapping unlocked header width formula must be removed');
  assert.ok(takeoverCs.includes('HeaderTextRectFor'), 'ProgressFrame must compute header text bounds via HeaderTextRectFor');
  assert.ok(takeoverCs.includes('PauseZoneFor(width,s).Left'), 'HeaderTextRectFor must reserve full PauseZone left edge when unlocked');

  // 2B. ProgressFrame MinimumSize DPI scaling & HostCompact DPI geometry
  assert.ok(takeoverCs.includes('ScaledMinimumSize'), 'ProgressFrame must scale MinimumSize with DPI');
  assert.ok(takeoverCs.includes('UpdateMinimumSize'), 'ProgressFrame must refresh MinimumSize on DPI updates');
  assert.ok(takeoverCs.includes('ScaleForWindowMonitor'), 'HostCompact.Start must resolve monitor DPI scale reliably');
  assert.ok(takeoverCs.includes('ClampCompactScale'), 'HostCompact must sanitize/clamp DPI scale');

  // 2C. HideFrames per-window try/catch isolation
  const hideFramesMatch = /^    void HideFrames\(\)\s*\{[\s\S]*?^    \}/m.exec(takeoverCs);
  assert.ok(hideFramesMatch, 'Controller.HideFrames method must exist');
  const hideFramesBody = hideFramesMatch[0];
  assert.ok(
    /foreach\s*\(var frame in frames\)[\s\S]*?try\s*\{\s*frame\.Dispose\(\);\s*\}\s*catch/.test(hideFramesBody),
    'HideFrames must wrap each frame.Dispose() in its own try/catch'
  );
  assert.ok(
    /foreach\s*\(var pill in pills\)[\s\S]*?try\s*\{\s*pill\.Dispose\(\);\s*\}\s*catch/.test(hideFramesBody),
    'HideFrames must wrap each pill.Dispose() in its own try/catch'
  );
  assert.ok(hideFramesBody.includes('frames.Clear();') && hideFramesBody.includes('pills.Clear();'), 'HideFrames must always clear both lists');

  // 2D. windows-clipboard.cs:996 prePasteAuthorizedRendered && pasteSent && !closing && sameSequence
  assert.ok(
    !clipboardCs.includes('timeout&&!lease.closing&&lease.prePasteAuthorizedRendered)'),
    'Old buggy prePasteAuthorizedRendered timeout promotion without lease.pasteSent must be removed'
  );
  assert.ok(clipboardCs.includes('ShouldConfirmPrePasteRead'), 'windows-clipboard.cs must expose ShouldConfirmPrePasteRead gate');
  assert.ok(
    clipboardCs.includes('!lease.closing&&sameLeaseSequence&&lease.prePasteAuthorizedRendered&&lease.pasteSent'),
    'Tick() must require !lease.closing, sameLeaseSequence, prePasteAuthorizedRendered, and pasteSent together'
  );
  summary.staticFixContracts = true;

  // =========================================================================
  // 3. Dry-run csc.exe /warnaserror compilation in %TEMP% (never touches scripts/native/)
  // =========================================================================
  const cscPath = locateCsc();
  const clipboardDll = path.join(root, 'wcu-iter3-w12-clipboard.dll');
  const takeoverDll = path.join(root, 'wcu-iter3-w12-takeover.dll');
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
  summary.cscDryRunClean = true;

  // =========================================================================
  // 4. Isolated private-WindowStation runtime verification (0 visible host windows)
  // =========================================================================
  const harnessPath = path.join(root, 'iter3-w12-runtime-harness.ps1');
  const harnessScript = `
param([string]$ClipboardDll, [string]$TakeoverDll)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes($ClipboardDll))
[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes($TakeoverDll))

Add-Type -ReferencedAssemblies @('System.Windows.Forms','System.Drawing',$ClipboardDll,$TakeoverDll) -TypeDefinition @'
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.Serialization;
using System.Threading;
using System.Windows.Forms;

public static class Iter3W12Harness {
  [DllImport("user32.dll")] static extern IntPtr GetProcessWindowStation();
  [DllImport("user32.dll")] static extern bool SetProcessWindowStation(IntPtr station);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr CreateWindowStation(string name, uint flags, uint access, IntPtr sec);
  [DllImport("user32.dll")] static extern bool CloseWindowStation(IntPtr station);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr CreateDesktop(string name, IntPtr dev, IntPtr mode, uint flags, uint access, IntPtr sec);
  [DllImport("user32.dll", SetLastError=true)] static extern bool SetThreadDesktop(IntPtr desktop);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool CloseClipboard();
  [DllImport("user32.dll")] static extern IntPtr GetClipboardData(uint format);
  [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr mem);
  [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr mem);

  static void AssertTrue(bool cond, string msg) {
    if (!cond) throw new Exception("ASSERT_FAILED: " + msg);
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

  public static void RunPureChecks() {
    // 1. Unlocked header text rect vs PauseZone & Pause disc clearance across DPIs
    float[] scales = new float[] { 1.0f, 1.25f, 1.5f, 2.0f, 2.5f };
    for (int i = 0; i < scales.Length; i++) {
      float s = scales[i];
      Size minSz = DshTakeover.Host.ComputeProgressMinimumSize(s);
      int[] widths = new int[] { minSz.Width, (int)Math.Round(360 * s), (int)Math.Round(520 * s) };
      for (int j = 0; j < widths.Length; j++) {
        int w = widths[j];
        Rectangle unlockedHeader = DshTakeover.Host.ComputeProgressHeaderRect(w, s, false);
        Rectangle lockedHeader = DshTakeover.Host.ComputeProgressHeaderRect(w, s, true);
        Rectangle pauseZone = DshTakeover.Host.ComputeProgressPauseZone(w, s);
        float pauseDiscLeft = w - 85f * s;
        float halo = Math.Max(1f, s * 0.75f);
        int expectedRightPad = (int)Math.Round(8f * s);
        AssertTrue(unlockedHeader.Right <= pauseZone.Left - expectedRightPad,
          "Unlocked header encroaches on PauseZone at scale=" + s + " w=" + w + ": headerRight=" + unlockedHeader.Right + " pauseLeft=" + pauseZone.Left);
        AssertTrue(unlockedHeader.Right + halo < pauseDiscLeft,
          "Unlocked header shadow overlaps Pause disc at scale=" + s + " w=" + w);
        AssertTrue(lockedHeader.Width > unlockedHeader.Width,
          "Locked header should have more horizontal space than unlocked header at scale=" + s);
      }
    }

    // 2. ProgressFrame MinimumSize DPI scaling
    AssertTrue(DshTakeover.Host.ComputeProgressMinimumSize(1.0f) == new Size(240, 160), "100% min size must be 240x160");
    AssertTrue(DshTakeover.Host.ComputeProgressMinimumSize(1.25f) == new Size(300, 200), "125% min size must be 300x200");
    AssertTrue(DshTakeover.Host.ComputeProgressMinimumSize(1.5f) == new Size(360, 240), "150% min size must be 360x240");
    AssertTrue(DshTakeover.Host.ComputeProgressMinimumSize(2.0f) == new Size(480, 320), "200% min size must be 480x320");
    AssertTrue(DshTakeover.Host.ComputeProgressMinimumSize(2.5f) == new Size(600, 400), "250% min size must be 600x400");
    AssertTrue(DshTakeover.Host.ComputeProgressMinimumSize(4.0f) == new Size(600, 400), "400% min size must clamp to MaxLayoutDpiScale (2.5x)");
    AssertTrue(DshTakeover.Host.ComputeProgressMinimumSize(0f) == new Size(240, 160), "0 scale fallback must be 240x160");
    AssertTrue(DshTakeover.Host.ComputeProgressMinimumSize(Single.NaN) == new Size(240, 160), "NaN scale fallback must be 240x160");

    // 3. HostCompact DPI geometry (preserving existing 100/125/150 contracts + verifying 200% & invalid scale)
    AssertTrue(
      DshTakeover.Host.ComputeHostCompactBounds(new Rectangle(0, 0, 1920, 1040), new Size(1920, 1040), 1.0f) == new Rectangle(1344, 16, 560, 686),
      "100% HostCompact mismatch");
    AssertTrue(
      DshTakeover.Host.ComputeHostCompactBounds(new Rectangle(320, -900, 1600, 900), new Size(1600, 900), 1.25f) == new Rectangle(1420, -880, 480, 600),
      "125% HostCompact mismatch");
    AssertTrue(
      DshTakeover.Host.ComputeHostCompactBounds(new Rectangle(-2560, -120, 2560, 1400), new Size(2560, 1400), 1.5f) == new Rectangle(-792, -96, 768, 924),
      "150% HostCompact mismatch");
    AssertTrue(
      DshTakeover.Host.ComputeHostCompactBounds(new Rectangle(0, 0, 3840, 2080), new Size(3840, 2080), 2.0f) == new Rectangle(2688, 32, 1120, 1372),
      "200% HostCompact must scale margin/width/height cleanly by 2x");
    AssertTrue(
      DshTakeover.Host.ComputeHostCompactBounds(new Rectangle(0, 0, 1920, 1040), new Size(1920, 1040), 0f) == new Rectangle(1344, 16, 560, 686),
      "Invalid 0 scale must fall back to 1.0x HostCompact");
    AssertTrue(
      DshTakeover.Host.ComputeHostCompactBounds(new Rectangle(0, 0, 1920, 1040), new Size(1920, 1040), Single.NaN) == new Rectangle(1344, 16, 560, 686),
      "NaN scale must fall back to 1.0x HostCompact");

    // 4. WcuClipboardLease.ShouldConfirmPrePasteRead matrix
    AssertTrue(!WcuClipboardLease.ShouldConfirmPrePasteRead(true, false, false, true, true, false, true),
      "B09 regression: prePasteAuthorizedRendered without pasteSent MUST NOT confirm on timeout");
    AssertTrue(!WcuClipboardLease.ShouldConfirmPrePasteRead(true, false, false, true, true, true, false),
      "prePasteAuthorizedRendered without pasteSent MUST NOT confirm on grace");
    AssertTrue(!WcuClipboardLease.ShouldConfirmPrePasteRead(true, true, true, true, true, true, true),
      "Cancelled lease (closing=true) MUST NOT confirm pre-paste read");
    AssertTrue(!WcuClipboardLease.ShouldConfirmPrePasteRead(true, true, false, false, true, true, true),
      "Preempted owner (ownsClipboard=false) MUST NOT confirm pre-paste read");
    AssertTrue(!WcuClipboardLease.ShouldConfirmPrePasteRead(true, true, false, true, false, true, true),
      "Changed clipboard sequence (sameSequence=false) MUST NOT confirm pre-paste read");
    AssertTrue(!WcuClipboardLease.ShouldConfirmPrePasteRead(true, true, false, true, true, false, false),
      "Active lease inside grace window MUST NOT confirm prematurely");
    AssertTrue(WcuClipboardLease.ShouldConfirmPrePasteRead(true, true, false, true, true, true, false),
      "Valid pre-paste read + pasteSent after grace MUST confirm");
    AssertTrue(WcuClipboardLease.ShouldConfirmPrePasteRead(true, true, false, true, true, false, true),
      "Valid pre-paste read + pasteSent at timeout (not closing, intact lease) MUST confirm");
  }

  public static void RunPrivateStationChecks() {
    IntPtr original = GetProcessWindowStation();
    IntPtr station = CreateWindowStation("WCU-W12-" + Guid.NewGuid().ToString("N"), 0, 0x37f, IntPtr.Zero);
    AssertTrue(station != IntPtr.Zero && SetProcessWindowStation(station), "Private WindowStation unavailable");
    IntPtr desktop = IntPtr.Zero;
    Exception failure = null;
    try {
      desktop = CreateDesktop("Default", IntPtr.Zero, IntPtr.Zero, 0, 0x1ff, IntPtr.Zero);
      AssertTrue(desktop != IntPtr.Zero, "Private desktop unavailable");
      var worker = new Thread(delegate() {
        try {
          AssertTrue(SetThreadDesktop(desktop), "SetThreadDesktop failed");
          RunProgressFrameAndHideFramesInStation();
          RunClipboardPrePasteTestsInStation();
        } catch (Exception ex) { failure = ex; }
      });
      worker.IsBackground = true;
      worker.SetApartmentState(ApartmentState.STA);
      worker.Start();
      if (!worker.Join(30000)) throw new TimeoutException("Private station harness timed out");
      if (failure != null) throw new Exception("Private station harness failed: " + failure.Message, failure);
    } finally {
      SetProcessWindowStation(original);
      if (desktop != IntPtr.Zero) CloseDesktop(desktop);
      CloseWindowStation(station);
    }
  }

  static void RunProgressFrameAndHideFramesInStation() {
    Assembly asm = typeof(DshTakeover.Host).Assembly;
    Type progressType = asm.GetType("DshTakeover.ProgressFrame", true);
    Type controllerType = asm.GetType("DshTakeover.Controller", true);
    Type frameType = asm.GetType("DshTakeover.Frame", true);
    Type pillWindowType = asm.GetType("DshTakeover.PillWindow", true);
    Type stopLabelType = asm.GetType("DshTakeover.StopLabel", true);

    // A. Real ProgressFrame MinimumSize DPI scaling + WM_DPICHANGED + unlocked header pixel separation
    Action<Dictionary<string,object>, Dictionary<string,object>> onChanged = delegate(Dictionary<string,object> a, Dictionary<string,object> b) {};
    Action onClose = delegate() {};
    Action<string, long, string, string> onHandoff = delegate(string a, long b, string c, string d) {};
    Func<Rectangle[]> getAreas = delegate() { return new Rectangle[] { new Rectangle(0, 0, 3840, 2080) }; };
    Func<string> onPause = delegate() { return ""; };

    Form progress = (Form)Activator.CreateInstance(
      progressType,
      BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public,
      null,
      new object[] { onChanged, onClose, onHandoff, getAreas, onPause },
      null);
    try {
      MethodInfo mTestDpi = progressType.GetMethod("TestDpi", BindingFlags.Instance | BindingFlags.NonPublic);
      MethodInfo mTestWmDpi = progressType.GetMethod("TestWmDpiChanged", BindingFlags.Instance | BindingFlags.NonPublic);
      MethodInfo mSetLocked = progressType.GetMethod("SetLocked", BindingFlags.Instance | BindingFlags.NonPublic);
      MethodInfo mUpdateProgress = progressType.GetMethod("UpdateProgress", BindingFlags.Instance | BindingFlags.NonPublic);
      MethodInfo mDrawSurface = progressType.GetMethod("DrawSurface", BindingFlags.Instance | BindingFlags.NonPublic);
      PropertyInfo pPauseZone = progressType.GetProperty("PauseZone", BindingFlags.Instance | BindingFlags.NonPublic);
      PropertyInfo pHeaderRect = progressType.GetProperty("HeaderTextRect", BindingFlags.Instance | BindingFlags.NonPublic);

      progress.Bounds = new Rectangle(80, 80, 360, 240);
      progress.CreateControl();
      mSetLocked.Invoke(progress, new object[] { false, false });

      // 100% -> 150% -> 200% MinimumSize scaling
      mTestDpi.Invoke(progress, new object[] { 1.0f });
      AssertTrue(progress.MinimumSize == new Size(240, 160), "Live ProgressFrame 100% MinimumSize mismatch: " + progress.MinimumSize);
      mTestDpi.Invoke(progress, new object[] { 1.5f });
      AssertTrue(progress.MinimumSize == new Size(360, 240), "Live ProgressFrame 150% MinimumSize mismatch: " + progress.MinimumSize);
      mTestDpi.Invoke(progress, new object[] { 2.0f });
      AssertTrue(progress.MinimumSize == new Size(480, 320), "Live ProgressFrame 200% MinimumSize mismatch: " + progress.MinimumSize);
      progress.Bounds = new Rectangle(80, 80, 240, 160);
      AssertTrue(progress.Width >= 480 && progress.Height >= 320,
        "200% DPI ProgressFrame must enforce scaled MinimumSize 480x320, got " + progress.Size);

      // WM_DPICHANGED down from 200% -> 100% with 360x240 suggested rect must shrink cleanly
      mTestWmDpi.Invoke(progress, new object[] { 96, (Rectangle?)new Rectangle(80, 80, 360, 240), false });
      AssertTrue(progress.MinimumSize == new Size(240, 160), "WM_DPICHANGED 96 DPI must lower MinimumSize to 240x160");
      AssertTrue(progress.Width == 360 && progress.Height == 240,
        "WM_DPICHANGED 200%->100% must allow shrinking to 360x240, got " + progress.Size);

      // WM_DPICHANGED up to 200% with undersized suggested rect 300x200 must clamp up to 480x320
      mTestWmDpi.Invoke(progress, new object[] { 192, (Rectangle?)new Rectangle(80, 80, 300, 200), false });
      AssertTrue(progress.MinimumSize == new Size(480, 320), "WM_DPICHANGED 192 DPI must raise MinimumSize to 480x320");
      AssertTrue(progress.Width == 480 && progress.Height == 320,
        "WM_DPICHANGED 192 DPI must clamp undersized suggested rect to 480x320, got " + progress.Size);

      // Render long unlocked header at 100% (min width 240) and 200% (min width 480) and verify clean gap before Pause button
      var data = new Dictionary<string, object>();
      data["step"] = "12";
      data["status"] = "acting";
      data["brief"] = "WWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWW";
      mUpdateProgress.Invoke(progress, new object[] { data });

      float[] checkScales = new float[] { 1.0f, 1.5f, 2.0f };
      for (int si = 0; si < checkScales.Length; si++) {
        float sc = checkScales[si];
        mTestDpi.Invoke(progress, new object[] { sc });
        Size msz = DshTakeover.Host.ComputeProgressMinimumSize(sc);
        progress.Bounds = new Rectangle(80, 80, msz.Width, msz.Height);
        Rectangle hRect = (Rectangle)pHeaderRect.GetValue(progress, null);
        Rectangle pZone = (Rectangle)pPauseZone.GetValue(progress, null);
        AssertTrue(hRect.Right < pZone.Left, "Live HeaderTextRect must end strictly left of PauseZone at scale=" + sc);
        using (Bitmap bmp = (Bitmap)mDrawSurface.Invoke(progress, null)) {
          // Verify a clear gutter column strictly between header text right+halo and PauseZone left has no bright white header glyphs
          int gutterX = Math.Min(pZone.Left - 1, hRect.Right + (int)Math.Ceiling(Math.Max(1f, sc * 0.75f)) + 1);
          AssertTrue(gutterX < pZone.Left, "Expected non-empty gutter between header and PauseZone at scale=" + sc);
          int brightPixels = 0;
          int yStart = (int)Math.Round(10 * sc);
          int yEnd = Math.Min(bmp.Height, (int)Math.Round(30 * sc));
          for (int y = yStart; y < yEnd; y++) {
            Color c = bmp.GetPixel(gutterX, y);
            if (c.R > 180 && c.G > 180 && c.B > 180) brightPixels++;
          }
          AssertTrue(brightPixels == 0, "Header text leaked into Pause button gutter at scale=" + sc + " (gutterX=" + gutterX + ", brightPixels=" + brightPixels + ")");
        }
      }
    } finally {
      progress.Dispose();
    }

    // B. Controller.HideFrames per-window try/catch resilience with already-destroyed Win32 HWND
    object controller = FormatterServices.GetUninitializedObject(controllerType);
    FieldInfo fFrames = controllerType.GetField("frames", BindingFlags.Instance | BindingFlags.NonPublic);
    FieldInfo fPills = controllerType.GetField("pills", BindingFlags.Instance | BindingFlags.NonPublic);
    MethodInfo mHideFrames = controllerType.GetMethod("HideFrames", BindingFlags.Instance | BindingFlags.NonPublic);

    IList framesList = (IList)Activator.CreateInstance(fFrames.FieldType);
    IList pillsList = (IList)Activator.CreateInstance(fPills.FieldType);
    fFrames.SetValue(controller, framesList);
    fPills.SetValue(controller, pillsList);

    Form frame1 = (Form)Activator.CreateInstance(frameType, BindingFlags.Instance | BindingFlags.NonPublic, null, new object[] { new Rectangle(0, 0, 200, 120), false, 1.0f }, null);
    Form frame2 = (Form)Activator.CreateInstance(frameType, BindingFlags.Instance | BindingFlags.NonPublic, null, new object[] { new Rectangle(200, 0, 200, 120), false, 1.0f }, null);
    object emptyHint = Activator.CreateInstance(stopLabelType, BindingFlags.Instance | BindingFlags.NonPublic, null, new object[] { "", "" }, null);
    Form pill1 = (Form)Activator.CreateInstance(pillWindowType, BindingFlags.Instance | BindingFlags.NonPublic, null, new object[] { new Rectangle(0, 0, 400, 240), "Working", emptyHint, "top", false, 1.0f, false }, null);
    Form pill2 = (Form)Activator.CreateInstance(pillWindowType, BindingFlags.Instance | BindingFlags.NonPublic, null, new object[] { new Rectangle(400, 0, 400, 240), "Working", emptyHint, "top", false, 1.0f, false }, null);

    // Create native handles, then externally destroy frame1's and pill1's handles before HideFrames runs
    IntPtr h1 = frame1.Handle;
    IntPtr h2 = frame2.Handle;
    IntPtr hp1 = pill1.Handle;
    IntPtr hp2 = pill2.Handle;
    AssertTrue(h1 != IntPtr.Zero && h2 != IntPtr.Zero && hp1 != IntPtr.Zero && hp2 != IntPtr.Zero, "Handles must be created");
    DestroyWindow(h1);
    DestroyWindow(hp1);

    framesList.Add(frame1);
    framesList.Add(null);
    framesList.Add(frame2);
    pillsList.Add(pill1);
    pillsList.Add(null);
    pillsList.Add(pill2);

    mHideFrames.Invoke(controller, null);
    AssertTrue(framesList.Count == 0, "HideFrames must clear frames list even after destroyed handle / null entry");
    AssertTrue(pillsList.Count == 0, "HideFrames must clear pills list even after destroyed handle / null entry");
    AssertTrue(frame2.IsDisposed, "Second Frame must still be disposed when first Frame handle was externally destroyed");
    AssertTrue(pill2.IsDisposed, "Second PillWindow must still be disposed when first PillWindow handle was externally destroyed");
  }

  static void RunClipboardPrePasteTestsInStation() {
    int pid = Process.GetCurrentProcess().Id;
    using (var consumer = new Form()) {
      IntPtr hwnd = consumer.Handle;

      // Case 1 (Core B09 fix): prePasteAuthorizedRendered=true, MarkPasteSent NEVER called -> timeout MUST return false & restore original
      Clipboard.SetText("ORIG_BEFORE_UNSENT_PREPASTE");
      using (var lease = new WcuClipboardLease("SECRET_UNSENT_PASTE", true, pid)) {
        string earlyRead = ReadUnicodeOrNull(hwnd);
        AssertTrue(earlyRead == "SECRET_UNSENT_PASTE", "Authorized early reader should materialize text");
        AssertTrue(lease.PrePasteAuthorizedRendered, "PrePasteAuthorizedRendered must be true before MarkPasteSent");
        // Do NOT call MarkPasteSent! Let 2s timeout elapse.
        bool confirmed = lease.Complete(2800);
        AssertTrue(!confirmed, "B09 violation: lease without MarkPasteSent was falsely confirmed as read=true on timeout!");
        AssertTrue(lease.Restored, "Original clipboard must be restored after unsent timeout");
      }
      AssertTrue(ReadUnicodeOrNull(hwnd) == "ORIG_BEFORE_UNSENT_PREPASTE", "Original clipboard text must remain intact after unsent timeout");

      // Case 2: restore=false + MarkPasteDispatching (no MarkPasteSent) + early authorized render -> must return false & clear clipboard
      Clipboard.SetText("ORIG_BEFORE_DISPATCH_FAIL");
      using (var lease = new WcuClipboardLease("SECRET_DISPATCH_FAILED", false, pid)) {
        AssertTrue(ReadUnicodeOrNull(hwnd) == "SECRET_DISPATCH_FAILED", "Authorized early read expected");
        AssertTrue(lease.PrePasteAuthorizedRendered, "PrePasteAuthorizedRendered expected");
        lease.MarkPasteDispatching(hwnd);
        // Simulate SendKeyChord failing before MarkPasteSent -> caller disposes lease
        lease.Dispose();
        bool confirmed = lease.Complete(2000);
        AssertTrue(!confirmed, "Failed dispatch without MarkPasteSent must never confirm read=true");
      }
      string afterFailedDispatch = ReadUnicodeOrNull(hwnd);
      AssertTrue(afterFailedDispatch != "SECRET_DISPATCH_FAILED", "Undelivered plaintext must not strand on clipboard when restore=false");

      // Case 3: prePasteAuthorizedRendered=true + MarkPasteSent + cancelled via Dispose during grace window -> must return false & restore
      Clipboard.SetText("ORIG_BEFORE_CANCEL_IN_GRACE");
      using (var lease = new WcuClipboardLease("SECRET_CANCEL_GRACE", true, pid)) {
        AssertTrue(ReadUnicodeOrNull(hwnd) == "SECRET_CANCEL_GRACE", "Authorized early read expected");
        AssertTrue(lease.PrePasteAuthorizedRendered, "PrePasteAuthorizedRendered expected");
        lease.MarkPasteSent(hwnd);
        lease.Dispose();
        bool confirmed = lease.Complete(2000);
        AssertTrue(!confirmed, "Lease cancelled during pre-paste grace window must not confirm read=true");
        AssertTrue(lease.Restored, "Original clipboard must be restored on cancel");
      }
      AssertTrue(ReadUnicodeOrNull(hwnd) == "ORIG_BEFORE_CANCEL_IN_GRACE", "Original clipboard text must be restored after cancel");

      // Case 4: prePasteAuthorizedRendered=true + MarkPasteSent + user preempts clipboard during grace -> must return false & keep user text
      Clipboard.SetText("ORIG_BEFORE_PREEMPT");
      using (var lease = new WcuClipboardLease("SECRET_PREEMPTED", true, pid)) {
        AssertTrue(ReadUnicodeOrNull(hwnd) == "SECRET_PREEMPTED", "Authorized early read expected");
        AssertTrue(lease.PrePasteAuthorizedRendered, "PrePasteAuthorizedRendered expected");
        lease.MarkPasteSent(hwnd);
        Thread.Sleep(20);
        Clipboard.SetText("USER_COPIED_DURING_GRACE");
        bool confirmed = lease.Complete(2000);
        AssertTrue(!confirmed, "Preempted lease during pre-paste grace must not confirm read=true");
        AssertTrue(!lease.Restored, "Preempted lease must not overwrite user's new clipboard");
      }
      AssertTrue(ReadUnicodeOrNull(hwnd) == "USER_COPIED_DURING_GRACE", "User clipboard copied during grace must remain intact");

      // Case 5: Happy path — prePasteAuthorizedRendered=true + MarkPasteSent + intact grace window -> MUST confirm true & restore
      Clipboard.SetText("ORIG_BEFORE_VALID_PREPASTE");
      using (var lease = new WcuClipboardLease("VALID_PREPASTE_TEXT", true, pid)) {
        AssertTrue(ReadUnicodeOrNull(hwnd) == "VALID_PREPASTE_TEXT", "Authorized early read expected");
        AssertTrue(lease.PrePasteAuthorizedRendered, "PrePasteAuthorizedRendered expected");
        lease.MarkPasteSent(hwnd);
        bool confirmed = lease.Complete(2000);
        AssertTrue(confirmed, "Valid pre-paste authorized render + MarkPasteSent must confirm read=true after grace window");
        AssertTrue(lease.Restored, "Original clipboard must be restored after confirmed pre-paste delivery");
      }
      AssertTrue(ReadUnicodeOrNull(hwnd) == "ORIG_BEFORE_VALID_PREPASTE", "Original clipboard must be restored after valid pre-paste delivery");
    }
  }
}
'@

[Iter3W12Harness]::RunPureChecks()
[Iter3W12Harness]::RunPrivateStationChecks()
Write-Output 'ITER3_W12_RUNTIME_OK'
`;
  await writeFile(harnessPath, '\ufeff' + harnessScript, 'utf8');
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
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 }
  );
  assert.equal(
    run.status,
    0,
    `Iter3-W12 runtime harness failed (exit=${run.status}):\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`
  );
  assert.ok(run.stdout.includes('ITER3_W12_RUNTIME_OK'), `Unexpected harness output:\n${run.stdout}`);
  summary.privateStationRuntimeVerified = true;

  console.log(JSON.stringify({ passed: true, suite: 'v7-iter3-w12-native-cs', ...summary }));
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
