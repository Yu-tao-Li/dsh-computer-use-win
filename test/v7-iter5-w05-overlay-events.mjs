// Iteration 5 Wave-5A (I5-W05) Native Overlay laneMode Badge, Direct Soft-Pause & Overlay Strings Suite.
// Strictly headless (isolated private WindowStation, 0 visible host GUI windows, never modifies scripts/native/):
// 1. Strict C# 5 syntax guard + Zero-CJK verification across the entire scripts/windows-takeover.cs (code + comments).
// 2. Real .NET Framework 4.x csc.exe /warnaserror dry-compile into os.tmpdir() (0 Errors, 0 Warnings).
// 3. Symmetric overlay-strings.mjs contract across zh/en/ru (laneBadgeQuiet, laneBadgeForeground, hintLockedPause,
//    updated Pause hints, zero CJK/Cyrillic cross-leakage, compact length budgets, bidirectional C# parity).
// 4. Compiled temp DLL pure + private-WindowStation runtime verification:
//    - laneMode normalization & backward-compatible fallback matrix (quiet_browser / quiet_background / foreground_desktop / indicator)
//    - ProgressFrame laneMode badge pill rendering (cool cyan/teal vs warm amber pixel checks, 0 stray blue pixels,
//      high-DPI 100%-250% scaling, default-width header placement & narrow-width row-2 fallback with zero clipping)
//    - Direct non-destructive soft-pause via VK_PAUSE (0x13) in Controller.HandleKey (inbox configured vs unconfigured,
//      locked overlay without aborting turn, repeat suppression, own-input & modifier rejection, stopShortcut precedence)
//    - Direct non-destructive soft-pause via locked 28x34 px pause zone: 300 ms hover-trigger & click-once-hovered
//      via PointerWatch WH_MOUSE_LL parser (without unlocking, anti-bounce pauseBlocked, injected input ignored).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WINDOWS_POWERSHELL_EXE, locateNetFxCsc } from './netfx-helpers.mjs';
import {
  HANDOFF_HELPER_KEYS,
  HELPER_KEYS,
  OVERLAY_STRINGS,
  helperStrings,
  overlayLocale,
} from '../mcp/overlay-strings.mjs';
import { TakeoverControl } from '../mcp/takeover.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const takeoverCsPath = path.join(repoRoot, 'scripts', 'windows-takeover.cs');
const powershell = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';

const LOCALES = ['zh', 'en', 'ru'];
const CJK_OR_FULLWIDTH_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/;
const CYRILLIC_RE = /[\u0400-\u04ff]/;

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
    if (ch === '$' && next === '"') {
      out += '$"';
      inString = true;
      i += 2;
      continue;
    }
    if (
      (ch === '$' && next === '@' && source[i + 2] === '"') ||
      (ch === '@' && next === '$' && source[i + 2] === '"')
    ) {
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
  assert.equal(/\$@?"/.test(code), false, `${fileName} must not use C# 6+ interpolated strings`);
  assert.equal(/\?\./.test(code), false, `${fileName} must not use C# 6+ null-conditional operator`);
  assert.equal(/\?\[/.test(code), false, `${fileName} must not use C# 6+ null-conditional indexer`);
  assert.equal(/\bnameof\s*\(/.test(code), false, `${fileName} must not use C# 6+ nameof(...)`);
  const exprBodyMember =
    /(?:^|[{;])\s*(?:(?:public|internal|private|protected|static|override|virtual|sealed|readonly|new)\s+)+[A-Za-z0-9_<>,.\[\]\s]+\s+[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?\s*=>/m;
  assert.equal(exprBodyMember.test(code), false, `${fileName} must not use C# 6+ expression-bodied members`);
}

function locateCsc() {
  return locateNetFxCsc();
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
  assert.equal(combined, '', `Expected 0 warnings/errors for ${path.basename(sourcePath)}, got:\n${combined}`);
}

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-iter5-w05-overlay-'));
const summary = {};

try {
  const takeoverCs = await readFile(takeoverCsPath, 'utf8');

  // =========================================================================
  // 1. C# 5 compatibility & strict Zero-CJK / Pure-ASCII across ENTIRE windows-takeover.cs
  // =========================================================================
  assertCSharp5Compatible('scripts/windows-takeover.cs', takeoverCs);
  assert.equal(
    CJK_OR_FULLWIDTH_RE.test(takeoverCs),
    false,
    'scripts/windows-takeover.cs must contain ZERO CJK/fullwidth characters anywhere (code or comments)'
  );
  assert.equal(
    /[^\x00-\x7F]/.test(takeoverCs),
    false,
    'scripts/windows-takeover.cs must contain ZERO non-ASCII characters anywhere (code or comments)'
  );
  summary.csharp5AndZeroCjk = true;

  // =========================================================================
  // 2. Symmetric overlay-strings.mjs contract across zh/en/ru
  // =========================================================================
  const newKeys = ['laneBadgeQuiet', 'laneBadgeForeground', 'hintLockedPause'];
  for (const key of newKeys) {
    assert.ok(HELPER_KEYS.includes(key), `HELPER_KEYS must include ${key}`);
    assert.ok(!HANDOFF_HELPER_KEYS.includes(key), `HANDOFF_HELPER_KEYS must not include ${key}`);
    assert.ok(takeoverCs.includes(`"${key}"`), `scripts/windows-takeover.cs must reference "${key}"`);
  }

  const badgeBudgets = {
    laneBadgeQuiet: { zh: 6, en: 12, ru: 12 },
    laneBadgeForeground: { zh: 6, en: 14, ru: 12 },
    hintLockedPause: { zh: 26, en: 52, ru: 56 },
  };
  const zhKeys = Object.keys(OVERLAY_STRINGS.zh).sort();
  for (const lang of LOCALES) {
    const tbl = OVERLAY_STRINGS[lang];
    assert.deepEqual(Object.keys(tbl).sort(), zhKeys, `${lang} keys must match zh`);
    const hs = helperStrings(lang);
    assert.deepEqual(Object.keys(hs), [...HELPER_KEYS]);
    for (const key of newKeys) {
      const val = tbl[key];
      assert.equal(typeof val, 'string');
      assert.ok(val.trim().length > 0, `${lang}.${key} must be non-empty`);
      assert.equal(hs[key], val, `helperStrings(${lang}).${key} must match OVERLAY_STRINGS`);
      assert.ok(
        [...val].length <= badgeBudgets[key][lang],
        `${lang}.${key} exceeds compact budget (${[...val].length} > ${badgeBudgets[key][lang]}): ${val}`
      );
      if (lang === 'en' || lang === 'ru') {
        assert.equal(CJK_OR_FULLWIDTH_RE.test(val), false, `${lang}.${key} must have zero CJK`);
      }
      if (lang === 'zh' || lang === 'en') {
        assert.equal(CYRILLIC_RE.test(val), false, `${lang}.${key} must have zero Cyrillic`);
      }
    }
    // Updated hints mention Pause across all locales symmetrically
    assert.ok(tbl.hintUnlocked.includes('Pause'), `${lang}.hintUnlocked must mention Pause`);
    assert.ok(tbl.hintAdjust.includes('Pause'), `${lang}.hintAdjust must mention Pause`);
    assert.ok(tbl.hintLockedPause.includes('Pause'), `${lang}.hintLockedPause must mention Pause`);

    // TakeoverControl.withWords() delivers all new helper keys to progress commands
    const fakeCtrl = {
      locale: overlayLocale(lang),
      config: { cursorIndicatorEnabled: true, desktopTarget: 'less' },
      compactWindowWanted: false,
    };
    const progressCmd = TakeoverControl.prototype.withWords.call(fakeCtrl, 'progress', { enabled: true });
    for (const key of newKeys) {
      assert.equal(progressCmd.strings[key], tbl[key], `withWords(progress) must carry ${lang}.${key}`);
    }
  }
  summary.overlayStringsSymmetry = {
    locales: LOCALES.length,
    newKeys,
    helperKeyCount: HELPER_KEYS.length,
  };

  // =========================================================================
  // 3. Dry-compile scripts/windows-takeover.cs with csc.exe /warnaserror
  // =========================================================================
  const cscPath = locateCsc();
  const takeoverDll = path.join(root, 'wcu-iter5-w05-takeover.dll');
  compileTempDll(cscPath, takeoverCsPath, takeoverDll, [
    'System.Windows.Forms.dll',
    'System.Drawing.dll',
    'System.Web.Extensions.dll',
    'System.Core.dll',
  ]);
  assert.ok((await stat(takeoverDll)).size > 4096);
  summary.cscWarnAsErrorClean = true;

  // =========================================================================
  // 4. Isolated private-WindowStation runtime verification (0 host GUI windows)
  // =========================================================================
  const stringsPayload = JSON.stringify(
    Object.fromEntries(LOCALES.map((lang) => [lang, helperStrings(lang)]))
  );
  const inboxRoot = path.join(root, 'control-dir');
  const harnessPath = path.join(root, 'iter5-w05-runtime-harness.ps1');
  const harnessScript = String.raw`
param([string]$TakeoverDll, [string]$ControlDir)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing, System.Web.Extensions
[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes($TakeoverDll))

Add-Type -ReferencedAssemblies @('System.Windows.Forms','System.Drawing','System.Web.Extensions',$TakeoverDll) -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.Serialization;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

public static class Iter5W05Harness {
  [DllImport("user32.dll")] static extern IntPtr GetProcessWindowStation();
  [DllImport("user32.dll")] static extern bool SetProcessWindowStation(IntPtr station);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr CreateWindowStation(string name, uint flags, uint access, IntPtr sec);
  [DllImport("user32.dll")] static extern bool CloseWindowStation(IntPtr station);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr CreateDesktop(string name, IntPtr dev, IntPtr mode, uint flags, uint access, IntPtr sec);
  [DllImport("user32.dll", SetLastError=true)] static extern bool SetThreadDesktop(IntPtr desktop);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);

  static void AssertTrue(bool cond, string msg) {
    if (!cond) throw new Exception("ASSERT_FAILED: " + msg);
  }

  static int CountStrayBlueHeaderPixels(Bitmap bmp, int width, float scale) {
    int stray = 0;
    int y0 = (int)Math.Round(8 * scale);
    int y1 = Math.Min((int)Math.Round(34 * scale), bmp.Height);
    int x0 = (int)Math.Round(12 * scale);
    int x1 = Math.Max(x0, width - (int)Math.Round(55 * scale));
    for (int y = y0; y < y1; y++) {
      for (int x = x0; x < x1; x++) {
        Color c = bmp.GetPixel(x, y);
        if (c.B - c.R > 65 && c.B - c.G > 20) stray++;
      }
    }
    return stray;
  }

  static void MeasureBadgeColors(Bitmap bmp, Rectangle rect, out int tealPixels, out int amberPixels) {
    tealPixels = 0;
    amberPixels = 0;
    int x0 = Math.Max(0, rect.Left);
    int y0 = Math.Max(0, rect.Top);
    int x1 = Math.Min(bmp.Width, rect.Right);
    int y1 = Math.Min(bmp.Height, rect.Bottom);
    for (int y = y0; y < y1; y++) {
      for (int x = x0; x < x1; x++) {
        Color c = bmp.GetPixel(x, y);
        if (c.G > c.R + 25 && c.B > c.R + 25 && c.G >= 80) tealPixels++;
        if (c.R > c.B + 45 && c.G > c.B + 15 && c.R >= 100) amberPixels++;
      }
    }
  }

  public static void RunPureChecks() {
    // 1. laneMode normalization & indicator backward-compatible fallback matrix
    AssertTrue(DshTakeover.Host.ResolveProgressLaneMode("quiet_browser", null, false) == "quiet_browser", "explicit quiet_browser");
    AssertTrue(DshTakeover.Host.ResolveProgressLaneMode("quiet_background", null, true) == "quiet_background", "explicit quiet_background overrides fallback");
    AssertTrue(DshTakeover.Host.ResolveProgressLaneMode("foreground_desktop", false, false) == "foreground_desktop", "explicit foreground_desktop overrides indicator=false");
    AssertTrue(DshTakeover.Host.ResolveProgressLaneMode("  QUIET_BROWSER ", true, true) == "quiet_browser", "trimmed case-insensitive laneMode");
    AssertTrue(DshTakeover.Host.ResolveProgressLaneMode("invalid_mode", true, false) == "foreground_desktop", "invalid laneMode falls back to indicator=true");
    AssertTrue(DshTakeover.Host.ResolveProgressLaneMode("invalid_mode", false, true) == "quiet_background", "invalid laneMode falls back to indicator=false");
    AssertTrue(DshTakeover.Host.ResolveProgressLaneMode("", true, false) == "foreground_desktop", "omitted laneMode + indicator=true -> foreground_desktop");
    AssertTrue(DshTakeover.Host.ResolveProgressLaneMode("", false, true) == "quiet_background", "omitted laneMode + indicator=false -> quiet_background");
    AssertTrue(DshTakeover.Host.ResolveProgressLaneMode(null, null, true) == "foreground_desktop", "omitted both + fallbackIndicator=true -> foreground_desktop");
    AssertTrue(DshTakeover.Host.ResolveProgressLaneMode(null, null, false) == "quiet_background", "omitted both + fallbackIndicator=false -> quiet_background");

    // 2. Locked 28x34 px pause zone & header clearance across 100%-250% DPI
    float[] scales = new float[] { 1.0f, 1.25f, 1.5f, 2.0f, 2.5f };
    for (int i = 0; i < scales.Length; i++) {
      float s = scales[i];
      Size minSz = DshTakeover.Host.ComputeProgressMinimumSize(s);
      int[] widths = new int[] { minSz.Width, (int)Math.Round(360 * s), (int)Math.Round(520 * s) };
      for (int j = 0; j < widths.Length; j++) {
        int w = widths[j];
        Rectangle lpz = DshTakeover.Host.ComputeProgressLockedPauseZone(w, s);
        Rectangle upz = DshTakeover.Host.ComputeProgressPauseZone(w, s);
        Rectangle lh = DshTakeover.Host.ComputeProgressHeaderRect(w, s, true);
        Rectangle uh = DshTakeover.Host.ComputeProgressHeaderRect(w, s, false);
        int lockLeft = w - (int)Math.Round(32 * s);
        AssertTrue(lpz.Width == (int)Math.Round(28 * s) && lpz.Height == (int)Math.Round(34 * s),
          "LockedPauseZone must be 28x34 scaled at s=" + s + ", got " + lpz);
        AssertTrue(lpz.Right == lockLeft,
          "LockedPauseZone must sit directly beside LockZone at s=" + s + " w=" + w);
        AssertTrue(lh.Right <= lpz.Left - (int)Math.Round(8 * s),
          "Locked HeaderTextRect must leave >= 8*s gutter before LockedPauseZone at s=" + s);
        AssertTrue(lh.Width > uh.Width,
          "Locked HeaderTextRect must remain wider than unlocked HeaderTextRect at s=" + s);
        AssertTrue(upz.Right <= lpz.Right,
          "Unlocked PauseZone sits left of LockedPauseZone");
      }
    }
  }

  public static void RunPrivateStationChecks(string stringsJson, string controlDir) {
    IntPtr original = GetProcessWindowStation();
    IntPtr station = CreateWindowStation("WCU-I5W05-" + Guid.NewGuid().ToString("N"), 0, 0x37f, IntPtr.Zero);
    AssertTrue(station != IntPtr.Zero && SetProcessWindowStation(station), "Private WindowStation unavailable");
    IntPtr desktop = IntPtr.Zero;
    Exception failure = null;
    try {
      desktop = CreateDesktop("Default", IntPtr.Zero, IntPtr.Zero, 0, 0x1ff, IntPtr.Zero);
      AssertTrue(desktop != IntPtr.Zero, "Private desktop unavailable");
      var worker = new Thread(delegate() {
        try {
          AssertTrue(SetThreadDesktop(desktop), "SetThreadDesktop failed");
          RunOverlayAndEventChecksInStation(stringsJson, controlDir);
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

  static void ClearControlEnv() {
    Environment.SetEnvironmentVariable("WCU_CONTROL_DIR", null);
    Environment.SetEnvironmentVariable("WCU_STATE_FILE", null);
    Environment.SetEnvironmentVariable("WCU_CONFIG_FILE", null);
    Environment.SetEnvironmentVariable("WCU_ACTIVITY_FILE", null);
    Environment.SetEnvironmentVariable("WCU_HANDOFF_INBOX_FILE", null);
  }

  static void RunOverlayAndEventChecksInStation(string stringsJson, string controlDir) {
    Assembly asm = typeof(DshTakeover.Host).Assembly;
    Type wordsType = asm.GetType("DshTakeover.Words", true);
    Type progressType = asm.GetType("DshTakeover.ProgressFrame", true);
    Type controllerType = asm.GetType("DshTakeover.Controller", true);
    Type pointerWatchType = asm.GetType("DshTakeover.PointerWatch", true);
    Type keyboardWatchType = asm.GetType("DshTakeover.KeyboardWatch", true);
    Type nativePointType = asm.GetType("DshTakeover.Native+Point", true);

    var serializer = new JavaScriptSerializer();
    var localesMap = serializer.Deserialize<Dictionary<string, object>>(stringsJson);
    MethodInfo mWordsUse = wordsType.GetMethod("Use", BindingFlags.Static | BindingFlags.NonPublic);

    // =========================================================================
    // A. ProgressFrame laneMode Badge Rendering, Color Coding, High-DPI & Narrow-Window Fit
    // =========================================================================
    int softPauseInvocations = 0;
    string lastPauseWritten = "";
    Action<Dictionary<string, object>, Dictionary<string, object>> onChanged = delegate(Dictionary<string, object> a, Dictionary<string, object> b) {};
    Action onClose = delegate() {};
    Action<string, long, string, string> onHandoff = delegate(string a, long b, string c, string d) {};
    Func<Rectangle[]> getAreas = delegate() { return new Rectangle[] { new Rectangle(0, 0, 3840, 2080) }; };
    Func<string> onPause = delegate() {
      softPauseInvocations++;
      string p = Path.Combine(controlDir, "handoff-inbox", "pause-test-" + softPauseInvocations + ".json");
      Directory.CreateDirectory(Path.GetDirectoryName(p));
      File.WriteAllText(p, "{\"op\":\"pause\",\"source\":\"native_overlay\"}\n");
      lastPauseWritten = p;
      return p;
    };

    Form progress = (Form)Activator.CreateInstance(
      progressType,
      BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public,
      null,
      new object[] { onChanged, onClose, onHandoff, getAreas, onPause },
      null);

    try {
      MethodInfo mTestDpi = progressType.GetMethod("TestDpi", BindingFlags.Instance | BindingFlags.NonPublic);
      MethodInfo mSetLocked = progressType.GetMethod("SetLocked", BindingFlags.Instance | BindingFlags.NonPublic);
      MethodInfo mSetLaneContext = progressType.GetMethod("SetLaneContext", BindingFlags.Instance | BindingFlags.NonPublic);
      MethodInfo mUpdateProgress = progressType.GetMethod("UpdateProgress", BindingFlags.Instance | BindingFlags.NonPublic);
      MethodInfo mDrawSurface = progressType.GetMethod("DrawSurface", BindingFlags.Instance | BindingFlags.NonPublic);
      MethodInfo mTrackPointer = progressType.GetMethod("TrackPointer", BindingFlags.Instance | BindingFlags.NonPublic);
      MethodInfo mTriggerLockedPauseClick = progressType.GetMethod("TriggerLockedPauseClick", BindingFlags.Instance | BindingFlags.NonPublic);
      MethodInfo mSetActiveRun = progressType.GetMethod("SetActiveRun", BindingFlags.Instance | BindingFlags.NonPublic);
      MethodInfo mHoverStatus = progressType.GetMethod("HoverStatus", BindingFlags.Instance | BindingFlags.NonPublic);
      PropertyInfo pLaneMode = progressType.GetProperty("LaneMode", BindingFlags.Instance | BindingFlags.NonPublic);
      PropertyInfo pLaneBadgeLabel = progressType.GetProperty("LaneBadgeLabel", BindingFlags.Instance | BindingFlags.NonPublic);
      PropertyInfo pHeaderFinished = progressType.GetProperty("HeaderFinished", BindingFlags.Instance | BindingFlags.NonPublic);
      PropertyInfo pCanLockedPause = progressType.GetProperty("CanLockedPause", BindingFlags.Instance | BindingFlags.NonPublic);
      PropertyInfo pIsLockedPauseHoverActive = progressType.GetProperty("IsLockedPauseHoverActive", BindingFlags.Instance | BindingFlags.NonPublic);
      PropertyInfo pLockedPauseScreenRect = progressType.GetProperty("LockedPauseScreenRect", BindingFlags.Instance | BindingFlags.NonPublic);
      FieldInfo fLocked = progressType.GetField("Locked", BindingFlags.Instance | BindingFlags.NonPublic);
      FieldInfo fBadgeOnSecondRow = progressType.GetField("badgeOnSecondRow", BindingFlags.Instance | BindingFlags.NonPublic);
      FieldInfo fLastBadgeRect = progressType.GetField("lastBadgeRect", BindingFlags.Instance | BindingFlags.NonPublic);
      FieldInfo fLastDrawnHeader = progressType.GetField("lastDrawnHeader", BindingFlags.Instance | BindingFlags.NonPublic);
      FieldInfo fViewport = progressType.GetField("viewport", BindingFlags.Instance | BindingFlags.NonPublic);
      FieldInfo fPauseHoverBlocked = progressType.GetField("pauseHoverBlocked", BindingFlags.Instance | BindingFlags.NonPublic);
      FieldInfo fPauseHoverFraction = progressType.GetField("pauseHoverFraction", BindingFlags.Instance | BindingFlags.NonPublic);

      progress.Bounds = new Rectangle(100, 100, 360, 240);
      progress.CreateControl();

      string[] langs = new string[] { "zh", "en", "ru" };
      string[] laneModes = new string[] { "quiet_browser", "quiet_background", "foreground_desktop" };
      float[] scales = new float[] { 1.0f, 1.5f, 2.0f };

      for (int li = 0; li < langs.Length; li++) {
        string lang = langs[li];
        var dict = (Dictionary<string, object>)localesMap[lang];
        mWordsUse.Invoke(null, new object[] { dict });
        string expectedQuiet = (string)dict["laneBadgeQuiet"];
        string expectedFg = (string)dict["laneBadgeForeground"];
        string expectedStatus = (string)dict["statusActing"];

        for (int mi = 0; mi < laneModes.Length; mi++) {
          string lm = laneModes[mi];
          bool expectFg = lm == "foreground_desktop";

          var cmd = new Dictionary<string, object>();
          var data = new Dictionary<string, object>();
          data["step"] = "12";
          data["status"] = "acting";
          data["brief"] = "Inspect settings page and confirm layout";
          data["laneMode"] = lm;
          mSetLaneContext.Invoke(progress, new object[] { cmd, false });
          mUpdateProgress.Invoke(progress, new object[] { data });
          AssertTrue((string)pLaneMode.GetValue(progress, null) == lm, "LaneMode mismatch for " + lm);
          AssertTrue((string)pLaneBadgeLabel.GetValue(progress, null) == (expectFg ? expectedFg : expectedQuiet),
            "Badge label mismatch for " + lang + "/" + lm);

          for (int si = 0; si < scales.Length; si++) {
            float sc = scales[si];
            mTestDpi.Invoke(progress, new object[] { sc });

            // Default 360x240 scaled (both locked & unlocked): badge fits inside header row 1 with crisp teal/amber color
            for (int lockedIdx = 0; lockedIdx < 2; lockedIdx++) {
              bool isLocked = lockedIdx == 0;
              mSetLocked.Invoke(progress, new object[] { isLocked, false });
              progress.Bounds = new Rectangle(100, 100, (int)Math.Round(360 * sc), (int)Math.Round(240 * sc));
              using (Bitmap bmp = (Bitmap)mDrawSurface.Invoke(progress, null)) {
                bool onRow2 = (bool)fBadgeOnSecondRow.GetValue(progress);
                Rectangle bRect = (Rectangle)fLastBadgeRect.GetValue(progress);
                string drawn = (string)fLastDrawnHeader.GetValue(progress);
                AssertTrue(!onRow2, "Badge should fit in header row at 360*s for " + lang + "/" + lm + " s=" + sc + " locked=" + isLocked);
                AssertTrue(drawn.Contains(expectedStatus), "Status word must never be clipped at 360*s: " + drawn);
                Rectangle hRect = DshTakeover.Host.ComputeProgressHeaderRect(progress.Width, sc, isLocked);
                AssertTrue(bRect.Right <= hRect.Right + 1, "Badge must stay within HeaderTextRect at 360*s");
                int stray = CountStrayBlueHeaderPixels(bmp, progress.Width, sc);
                AssertTrue(stray == 0, "Expected 0 stray blue header pixels for " + lang + "/" + lm + " s=" + sc + ", got " + stray);
                int tealPx, amberPx;
                MeasureBadgeColors(bmp, bRect, out tealPx, out amberPx);
                if (expectFg) {
                  AssertTrue(amberPx > 20 && tealPx == 0,
                    "foreground_desktop badge must render warm amber for " + lang + " s=" + sc + " (amber=" + amberPx + ", teal=" + tealPx + ")");
                } else {
                  AssertTrue(tealPx > 20 && amberPx == 0,
                    lm + " badge must render cool cyan/teal for " + lang + " s=" + sc + " (teal=" + tealPx + ", amber=" + amberPx + ")");
                }
              }
            }

            // Narrow minimum width (240x160 scaled, unlocked): badge drops cleanly to row 2, zero clipping of badge or status word
            mSetLocked.Invoke(progress, new object[] { false, false });
            Size minSz = DshTakeover.Host.ComputeProgressMinimumSize(sc);
            progress.Bounds = new Rectangle(100, 100, minSz.Width, minSz.Height);
            using (Bitmap bmp = (Bitmap)mDrawSurface.Invoke(progress, null)) {
              Rectangle bRect = (Rectangle)fLastBadgeRect.GetValue(progress);
              Rectangle vp = (Rectangle)fViewport.GetValue(progress);
              string drawn = (string)fLastDrawnHeader.GetValue(progress);
              AssertTrue(drawn.Contains(expectedStatus),
                "Narrow window header must preserve full status word (" + expectedStatus + ") for " + lang + " s=" + sc + ", got: " + drawn);
              AssertTrue(bRect.Width >= (int)Math.Round(36 * sc) && bRect.Right <= progress.Width - (int)Math.Round(10 * sc),
                "Narrow window badge must not clip horizontally: " + bRect);
              bool onRow2 = (bool)fBadgeOnSecondRow.GetValue(progress);
              if (onRow2) {
                AssertTrue(bRect.Bottom <= vp.Top, "Row-2 badge must sit strictly above body viewport: badge=" + bRect + " vp=" + vp);
              }
              int stray = CountStrayBlueHeaderPixels(bmp, progress.Width, sc);
              AssertTrue(stray == 0, "Narrow window must maintain 0 stray blue pixels, got " + stray);
            }
          }
        }
      }

      // Verify indicator fallback inside UpdateProgress (when laneMode is omitted)
      mWordsUse.Invoke(null, new object[] { (Dictionary<string, object>)localesMap["en"] });
      var indTrueData = new Dictionary<string, object>();
      indTrueData["step"] = "3";
      indTrueData["status"] = "acting";
      indTrueData["indicator"] = true;
      mSetLaneContext.Invoke(progress, new object[] { new Dictionary<string, object>(), false });
      mUpdateProgress.Invoke(progress, new object[] { indTrueData });
      AssertTrue((string)pLaneMode.GetValue(progress, null) == "foreground_desktop", "data.indicator=true -> foreground_desktop");

      var indFalseData = new Dictionary<string, object>();
      indFalseData["step"] = "3";
      indFalseData["status"] = "acting";
      indFalseData["indicator"] = false;
      mUpdateProgress.Invoke(progress, new object[] { indFalseData });
      AssertTrue((string)pLaneMode.GetValue(progress, null) == "quiet_background", "data.indicator=false -> quiet_background");

      var cmdFallback = new Dictionary<string, object>();
      cmdFallback["indicator"] = true;
      mSetLaneContext.Invoke(progress, new object[] { cmdFallback, false });
      var bareData = new Dictionary<string, object>();
      bareData["step"] = "4";
      bareData["status"] = "working";
      mUpdateProgress.Invoke(progress, new object[] { bareData });
      AssertTrue((string)pLaneMode.GetValue(progress, null) == "foreground_desktop", "command.indicator=true -> foreground_desktop");

      // =========================================================================
      // B. Locked 28x34 px Pause Zone: 300 ms Hover-Trigger & Click-Once-Hovered
      // =========================================================================
      mTestDpi.Invoke(progress, new object[] { 1.0f });
      progress.Bounds = new Rectangle(100, 100, 360, 240);
      mSetLocked.Invoke(progress, new object[] { true, false });
      AssertTrue((bool)fLocked.GetValue(progress) == true, "Overlay must start locked");

      Rectangle lpz = DshTakeover.Host.ComputeProgressLockedPauseZone(progress.Width, 1.0f);
      int screenPauseX = progress.Left + lpz.X + lpz.Width / 2;
      int screenPauseY = progress.Top + lpz.Y + lpz.Height / 2;
      object ptPause = Activator.CreateInstance(nativePointType, new object[] { screenPauseX, screenPauseY });
      object ptAway = Activator.CreateInstance(nativePointType, new object[] { progress.Left + 20, progress.Top + 120 });

      // B1. Own injected pointer (userPointer=false) MUST NOT start dwell or trigger pause
      int countBefore = softPauseInvocations;
      mTrackPointer.Invoke(progress, new object[] { ptPause, false });
      Thread.Sleep(340);
      mTrackPointer.Invoke(progress, new object[] { ptPause, false });
      AssertTrue(softPauseInvocations == countBefore, "Injected pointer over locked pause zone must never trigger soft pause");
      AssertTrue((bool)pIsLockedPauseHoverActive.GetValue(progress, null) == false, "Injected pointer must not arm locked pause hover");

      // B2. Real user pointer hover >= 300 ms triggers soft pause WITHOUT unlocking!
      mTrackPointer.Invoke(progress, new object[] { ptPause, true });
      AssertTrue((bool)pIsLockedPauseHoverActive.GetValue(progress, null) == true, "User hover over locked pause zone must arm pause hover");
      AssertTrue((float)fPauseHoverFraction.GetValue(progress) > 0f, "Pause hover fraction must start > 0 immediately");
      // Verify dwelling bitmap draws amber progress ring and 0 stray blue pixels
      using (Bitmap dwellBmp = (Bitmap)mDrawSurface.Invoke(progress, null)) {
        AssertTrue(CountStrayBlueHeaderPixels(dwellBmp, progress.Width, 1.0f) == 0, "Dwelling locked pause must keep 0 stray blue pixels");
      }
      Thread.Sleep(330);
      mTrackPointer.Invoke(progress, new object[] { ptPause, true });
      AssertTrue(softPauseInvocations == countBefore + 1, "300 ms hover on locked pause zone must invoke soft pause");
      AssertTrue((bool)fLocked.GetValue(progress) == true, "Locked hover soft-pause must NOT unlock the overlay!");
      AssertTrue((bool)fPauseHoverBlocked.GetValue(progress) == true, "pauseHoverBlocked must prevent repeat firing while cursor stays parked");
      AssertTrue(File.Exists(lastPauseWritten), "Soft pause inbox artifact must exist");

      // Staying parked another 350 ms must NOT re-trigger
      Thread.Sleep(350);
      mTrackPointer.Invoke(progress, new object[] { ptPause, true });
      AssertTrue(softPauseInvocations == countBefore + 1, "Parked cursor after trigger must not fire a second pause");

      // Leaving pause zone clears pauseHoverBlocked
      mTrackPointer.Invoke(progress, new object[] { ptAway, true });
      AssertTrue((bool)fPauseHoverBlocked.GetValue(progress) == false, "Leaving pause zone must clear pauseHoverBlocked");

      // B3. Click-once-hovered via PointerWatch WH_MOUSE_LL parser (well before 300 ms!)
      int clickTriggered = 0;
      Action onWatchClick = delegate() {
        clickTriggered++;
        mTriggerLockedPauseClick.Invoke(progress, null);
      };
      IDisposable watch = (IDisposable)Activator.CreateInstance(
        pointerWatchType,
        BindingFlags.Instance | BindingFlags.NonPublic,
        null,
        new object[] { onWatchClick },
        null);
      try {
        MethodInfo mSetTarget = pointerWatchType.GetMethod("SetLockedPauseTarget", BindingFlags.Instance | BindingFlags.NonPublic);
        MethodInfo mTestFeedMsg = pointerWatchType.GetMethod("TestFeedMessage", BindingFlags.Instance | BindingFlags.NonPublic);
        uint inputMarker = (uint)keyboardWatchType.GetField("InputMarker", BindingFlags.Static | BindingFlags.NonPublic).GetValue(null);

        // Hover onto locked pause zone (only ~10 ms elapsed, NOT 300 ms)
        mTrackPointer.Invoke(progress, new object[] { ptPause, true });
        AssertTrue((bool)pIsLockedPauseHoverActive.GetValue(progress, null) == true, "Hover must arm locked pause target");
        Rectangle screenRect = (Rectangle)pLockedPauseScreenRect.GetValue(progress, null);
        mSetTarget.Invoke(watch, new object[] { true, screenRect });

        // Own injected click (flags=1, extra=InputMarker) must be IGNORED
        bool injectedConsumed = (bool)mTestFeedMsg.Invoke(watch, new object[] { 0x201, screenPauseX, screenPauseY, 1, (ulong)inputMarker });
        AssertTrue(!injectedConsumed, "Injected click with DSH InputMarker must not be consumed");
        AssertTrue(clickTriggered == 0 && softPauseInvocations == countBefore + 1, "Injected click must not trigger soft pause");

        // Real user click (flags=0, extra=0) once hovered triggers soft pause immediately & swallows down+up!
        bool downConsumed = (bool)mTestFeedMsg.Invoke(watch, new object[] { 0x201, screenPauseX, screenPauseY, 0, 0UL });
        bool upConsumed = (bool)mTestFeedMsg.Invoke(watch, new object[] { 0x202, screenPauseX, screenPauseY, 0, 0UL });
        AssertTrue(downConsumed && upConsumed, "Real user click once hovered must consume WM_LBUTTONDOWN and WM_LBUTTONUP");
        AssertTrue(clickTriggered == 1 && softPauseInvocations == countBefore + 2, "Click-once-hovered must invoke soft pause immediately");
        AssertTrue((bool)fLocked.GetValue(progress) == true, "Click-once-hovered soft pause must keep overlay locked!");
      } finally {
        watch.Dispose();
      }

      // B3b. Pointer-leave race in TriggerLockedPauseClick: swallowed click must NOT be silently dropped
      // if cursor leaves the pause zone 1 ms before the UI-thread BeginInvoke delegate runs!
      mTrackPointer.Invoke(progress, new object[] { ptAway, true });
      AssertTrue((bool)fPauseHoverBlocked.GetValue(progress) == false, "pauseHoverBlocked must clear before race check");
      int racePendingCallbacks = 0;
      Action onDeferredWatchClick = delegate() {
        racePendingCallbacks++;
        // Simulate async BeginInvoke queued from PointerWatch hook thread without running immediately.
      };
      IDisposable raceWatch = (IDisposable)Activator.CreateInstance(
        pointerWatchType,
        BindingFlags.Instance | BindingFlags.NonPublic,
        null,
        new object[] { onDeferredWatchClick },
        null);
      try {
        MethodInfo mSetTarget = pointerWatchType.GetMethod("SetLockedPauseTarget", BindingFlags.Instance | BindingFlags.NonPublic);
        MethodInfo mTestFeedMsg = pointerWatchType.GetMethod("TestFeedMessage", BindingFlags.Instance | BindingFlags.NonPublic);
        mTrackPointer.Invoke(progress, new object[] { ptPause, true });
        AssertTrue((bool)pIsLockedPauseHoverActive.GetValue(progress, null) == true, "Hover must arm locked pause target before race test");
        mSetTarget.Invoke(raceWatch, new object[] { true, (Rectangle)pLockedPauseScreenRect.GetValue(progress, null) });
        bool raceDown = (bool)mTestFeedMsg.Invoke(raceWatch, new object[] { 0x201, screenPauseX, screenPauseY, 0, 0UL });
        bool raceUp = (bool)mTestFeedMsg.Invoke(raceWatch, new object[] { 0x202, screenPauseX, screenPauseY, 0, 0UL });
        AssertTrue(raceDown && raceUp && racePendingCallbacks == 1, "PointerWatch must swallow the click and queue callback");
        mSetTarget.Invoke(raceWatch, new object[] { false, Rectangle.Empty });

        // Cursor moves away BEFORE the queued UI delegate invokes TriggerLockedPauseClick!
        mTrackPointer.Invoke(progress, new object[] { ptAway, true });
        AssertTrue((bool)pIsLockedPauseHoverActive.GetValue(progress, null) == false,
          "Pointer leaving pause zone clears IsLockedPauseHoverActive before UI delegate runs");
        int countBeforeRaceTrigger = softPauseInvocations;
        bool raceTriggered = (bool)mTriggerLockedPauseClick.Invoke(progress, null);
        AssertTrue(raceTriggered, "Swallowed click must NOT be silently dropped when cursor left 1 ms earlier");
        AssertTrue(softPauseInvocations == countBeforeRaceTrigger + 1, "Swallowed click race must still invoke soft pause once");
        AssertTrue((bool)fLocked.GetValue(progress) == true, "Race soft-pause must keep overlay locked");
        // Duplicate invocation while pauseHoverBlocked=true must be suppressed
        bool dupBlocked = (bool)mTriggerLockedPauseClick.Invoke(progress, null);
        AssertTrue(!dupBlocked && softPauseInvocations == countBeforeRaceTrigger + 1,
          "Duplicate TriggerLockedPauseClick while pauseHoverBlocked must not fire twice");
        // Subsequent TrackPointer away clears pauseHoverBlocked cleanly
        mTrackPointer.Invoke(progress, new object[] { ptAway, true });
        AssertTrue((bool)fPauseHoverBlocked.GetValue(progress) == false, "Subsequent away tick must clear pauseHoverBlocked");
      } finally {
        raceWatch.Dispose();
      }

      // HoverStatus exposes the new fields cleanly
      object hoverSnap = mHoverStatus.Invoke(progress, null);
      string hoverJson = serializer.Serialize(hoverSnap);
      AssertTrue(hoverJson.Contains("\"hoverPauseMs\":300"), "HoverStatus must report hoverPauseMs=300");
      AssertTrue(hoverJson.Contains("\"lockedPauseZone\""), "HoverStatus must report lockedPauseZone");
      AssertTrue(hoverJson.Contains("\"laneMode\""), "HoverStatus must report laneMode");
      AssertTrue(hoverJson.Contains("\"laneBadgeLabel\""), "HoverStatus must report laneBadgeLabel");
      AssertTrue(hoverJson.Contains("\"headerFinished\":false"), "HoverStatus must report headerFinished=false during active turn");
      AssertTrue(hoverJson.Contains("\"lockedPauseActive\":true"), "HoverStatus must report lockedPauseActive=true during active turn");

      // B4. LockZone (400 ms hover-unlock) remains completely independent from LockedPauseZone
      mTrackPointer.Invoke(progress, new object[] { ptAway, true });
      int lockX = progress.Left + progress.Width - 16;
      int lockY = progress.Top + 17;
      object ptLock = Activator.CreateInstance(nativePointType, new object[] { lockX, lockY });
      int pausesBeforeUnlock = softPauseInvocations;
      mTrackPointer.Invoke(progress, new object[] { ptLock, true });
      AssertTrue((bool)fLocked.GetValue(progress) == true, "Brief hover on LockZone must not unlock immediately");
      Thread.Sleep(430);
      mTrackPointer.Invoke(progress, new object[] { ptLock, true });
      AssertTrue((bool)fLocked.GetValue(progress) == false, "400 ms hover on LockZone must still unlock overlay");
      AssertTrue(softPauseInvocations == pausesBeforeUnlock, "Unlocking via LockZone must never trigger soft pause");

      // B5. Finished turn (headerFinished == true) disables locked-pause hover & TriggerLockedPauseClick
      // while the completed progress window remains visible (and LockZone unlock still works!).
      mSetLocked.Invoke(progress, new object[] { true, false });
      mTrackPointer.Invoke(progress, new object[] { ptAway, true });
      // Start an active hover dwell right before the turn finishes
      mTrackPointer.Invoke(progress, new object[] { ptPause, true });
      AssertTrue((bool)pIsLockedPauseHoverActive.GetValue(progress, null) == true, "In-flight hover must arm pause before finish");
      AssertTrue((float)fPauseHoverFraction.GetValue(progress) > 0f, "In-flight hover must raise pauseHoverFraction > 0");

      var finishedDone = new Dictionary<string, object>();
      finishedDone["step"] = "4";
      finishedDone["status"] = "done";
      finishedDone["startedAt"] = 1000L;
      finishedDone["endedAt"] = 5000L;
      mUpdateProgress.Invoke(progress, new object[] { finishedDone });
      AssertTrue((bool)pHeaderFinished.GetValue(progress, null) == true, "done + endedAt>0 must set HeaderFinished=true");
      AssertTrue((bool)pCanLockedPause.GetValue(progress, null) == false, "Finished turn must set CanLockedPause=false");
      AssertTrue((bool)pIsLockedPauseHoverActive.GetValue(progress, null) == false, "Finishing turn must immediately disarm active pause hover");
      AssertTrue((float)fPauseHoverFraction.GetValue(progress) == 0f, "Finishing turn must reset pauseHoverFraction to 0");

      int pausesWhenFinished = softPauseInvocations;
      mTrackPointer.Invoke(progress, new object[] { ptPause, true });
      AssertTrue((bool)pIsLockedPauseHoverActive.GetValue(progress, null) == false, "Hovering locked pause zone after finish must not arm hover");
      AssertTrue((float)fPauseHoverFraction.GetValue(progress) == 0f, "Hovering locked pause zone after finish must keep pauseHoverFraction=0");
      Thread.Sleep(340);
      mTrackPointer.Invoke(progress, new object[] { ptPause, true });
      AssertTrue(softPauseInvocations == pausesWhenFinished, "300+ ms hover on completed progress window must NEVER write stale soft-pause");
      bool finishedClickRes = (bool)mTriggerLockedPauseClick.Invoke(progress, null);
      AssertTrue(!finishedClickRes && softPauseInvocations == pausesWhenFinished,
        "TriggerLockedPauseClick must return false and not write stale pause when headerFinished=true");

      string finishedHoverJson = serializer.Serialize(mHoverStatus.Invoke(progress, null));
      AssertTrue(finishedHoverJson.Contains("\"headerFinished\":true"), "HoverStatus must report headerFinished=true");
      AssertTrue(finishedHoverJson.Contains("\"lockedPauseActive\":false"), "HoverStatus must report lockedPauseActive=false after finish");

      // Finished card still allows LockZone 400 ms hover-unlock so user can scroll/read result
      mTrackPointer.Invoke(progress, new object[] { ptAway, true });
      mTrackPointer.Invoke(progress, new object[] { ptLock, true });
      Thread.Sleep(430);
      mTrackPointer.Invoke(progress, new object[] { ptLock, true });
      AssertTrue((bool)fLocked.GetValue(progress) == false, "Finished card must still support LockZone hover-unlock");
      mSetLocked.Invoke(progress, new object[] { true, false });

      // Failed & stopped terminal payloads also disable locked-pause hover
      var finishedFailed = new Dictionary<string, object>();
      finishedFailed["step"] = "4";
      finishedFailed["status"] = "failed";
      finishedFailed["startedAt"] = 1000L;
      finishedFailed["endedAt"] = 6000L;
      mUpdateProgress.Invoke(progress, new object[] { finishedFailed });
      AssertTrue((bool)pHeaderFinished.GetValue(progress, null) == true && (bool)pCanLockedPause.GetValue(progress, null) == false,
        "failed + endedAt>0 must keep locked pause inactive");

      var finishedStopped = new Dictionary<string, object>();
      finishedStopped["step"] = "4";
      finishedStopped["status"] = "stopped";
      finishedStopped["startedAt"] = 1000L;
      finishedStopped["endedAt"] = 7000L;
      mUpdateProgress.Invoke(progress, new object[] { finishedStopped });
      AssertTrue((bool)pHeaderFinished.GetValue(progress, null) == true && (bool)pCanLockedPause.GetValue(progress, null) == false,
        "stopped + endedAt>0 must keep locked pause inactive");

      // Next in-flight turn re-enables locked-pause hover cleanly; SetActiveRun(false) gates it too
      var nextInFlight = new Dictionary<string, object>();
      nextInFlight["step"] = "1";
      nextInFlight["status"] = "acting";
      nextInFlight["endedAt"] = 0L;
      mUpdateProgress.Invoke(progress, new object[] { nextInFlight });
      AssertTrue((bool)pHeaderFinished.GetValue(progress, null) == false && (bool)pCanLockedPause.GetValue(progress, null) == true,
        "New in-flight turn must re-enable CanLockedPause");
      mTrackPointer.Invoke(progress, new object[] { ptPause, true });
      AssertTrue((bool)pIsLockedPauseHoverActive.GetValue(progress, null) == true, "New in-flight turn must allow locked-pause hover again");

      mSetActiveRun.Invoke(progress, new object[] { false });
      AssertTrue((bool)pIsLockedPauseHoverActive.GetValue(progress, null) == false && (bool)pCanLockedPause.GetValue(progress, null) == false,
        "SetActiveRun(false) must immediately disarm locked-pause hover");
      AssertTrue(!(bool)mTriggerLockedPauseClick.Invoke(progress, null), "TriggerLockedPauseClick must reject when activeRun=false");
      mSetActiveRun.Invoke(progress, new object[] { true });
      AssertTrue((bool)pCanLockedPause.GetValue(progress, null) == true, "SetActiveRun(true) must restore CanLockedPause during in-flight turn");
    } finally {
      progress.Dispose();
    }

    // =========================================================================
    // C. Keyboard VK_PAUSE (0x13) Direct Non-Destructive Soft-Pause in Controller.HandleKey
    // =========================================================================
    object ctrl = FormatterServices.GetUninitializedObject(controllerType);
    var disp = new Control();
    IntPtr dispHandle = disp.Handle;
    AssertTrue(dispHandle != IntPtr.Zero, "Dispatcher handle must exist");
    var cancelEvt = new EventWaitHandle(false, EventResetMode.ManualReset);
    Type stopBusType = asm.GetType("DshTakeover.StopBus", true);
    IDisposable stopBus = (IDisposable)Activator.CreateInstance(
      stopBusType,
      BindingFlags.Instance | BindingFlags.NonPublic,
      null,
      new object[] { "Local\\DSH-WCU-I5W05-" + Guid.NewGuid().ToString("N"), (Action)delegate { } },
      null);
    var timer = new System.Windows.Forms.Timer();
    Form ctrlProgress = (Form)Activator.CreateInstance(
      progressType,
      BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public,
      null,
      new object[] { onChanged, onClose, onHandoff, getAreas, (Func<string>)delegate { return ""; } },
      null);
    try {
      MethodInfo mCtrlUpdateProgress = progressType.GetMethod("UpdateProgress", BindingFlags.Instance | BindingFlags.NonPublic);
      PropertyInfo pCtrlHeaderFinished = progressType.GetProperty("HeaderFinished", BindingFlags.Instance | BindingFlags.NonPublic);
      PropertyInfo pCtrlCanLockedPause = progressType.GetProperty("CanLockedPause", BindingFlags.Instance | BindingFlags.NonPublic);
      ctrlProgress.Bounds = new Rectangle(100, 100, 360, 240);
      ctrlProgress.CreateControl();
      var ctrlInFlight = new Dictionary<string, object>();
      ctrlInFlight["step"] = "2";
      ctrlInFlight["status"] = "acting";
      ctrlInFlight["endedAt"] = 0L;
      mCtrlUpdateProgress.Invoke(ctrlProgress, new object[] { ctrlInFlight });

      controllerType.GetField("dispatcher", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(ctrl, disp);
      controllerType.GetField("cancel", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(ctrl, cancelEvt);
      controllerType.GetField("stopBus", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(ctrl, stopBus);
      controllerType.GetField("timer", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(ctrl, timer);
      controllerType.GetField("frameWake", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(ctrl, new ManualResetEvent(false));
      controllerType.GetField("frames", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(ctrl, Activator.CreateInstance(controllerType.GetField("frames", BindingFlags.Instance | BindingFlags.NonPublic).FieldType));
      controllerType.GetField("pills", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(ctrl, Activator.CreateInstance(controllerType.GetField("pills", BindingFlags.Instance | BindingFlags.NonPublic).FieldType));
      controllerType.GetField("compact", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(ctrl, Activator.CreateInstance(asm.GetType("DshTakeover.HostCompact", true), true));
      controllerType.GetField("keyState", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(ctrl, new object());
      controllerType.GetField("composeClock", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(ctrl, System.Diagnostics.Stopwatch.StartNew());
      controllerType.GetField("json", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(ctrl, Activator.CreateInstance(asm.GetType("DshTakeover.CommandJson", true)));
      controllerType.GetField("physicalDown", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(ctrl, new HashSet<int>());
      controllerType.GetField("swallowed", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(ctrl, new HashSet<int>());
      controllerType.GetField("testMode", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(ctrl, true);
      controllerType.GetField("testSystemDown", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(ctrl, (bool?)false);
      controllerType.GetField("progress", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(ctrl, ctrlProgress);
      controllerType.GetField("progressAvailable", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(ctrl, true);
      controllerType.GetField("progressContentActive", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(ctrl, true);
      controllerType.GetField("armed", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(ctrl, false);
      controllerType.GetField("paused", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(ctrl, false);

      MethodInfo mHandleKey = controllerType.GetMethod("HandleKey", BindingFlags.Instance | BindingFlags.NonPublic);
      Type keySourceType = controllerType.Assembly.GetType("DshTakeover.KeyboardWatch+Source", true);
      object srcPhysical = Enum.Parse(keySourceType, "Physical");
      object srcOwn = Enum.Parse(keySourceType, "Own");
      MethodInfo mConfigShortcut = controllerType.GetMethod("ConfigureShortcut", BindingFlags.Instance | BindingFlags.NonPublic);
      MethodInfo mSyncActiveRun = controllerType.GetMethod("SyncActiveRun", BindingFlags.Instance | BindingFlags.NonPublic);
      PropertyInfo pActiveRun = controllerType.GetProperty("ActiveRun", BindingFlags.Instance | BindingFlags.NonPublic);
      FieldInfo fPaused = controllerType.GetField("paused", BindingFlags.Instance | BindingFlags.NonPublic);
      FieldInfo fArmed = controllerType.GetField("armed", BindingFlags.Instance | BindingFlags.NonPublic);
      FieldInfo fPreviewOnly = controllerType.GetField("previewOnly", BindingFlags.Instance | BindingFlags.NonPublic);
      FieldInfo fProgressContentActive = controllerType.GetField("progressContentActive", BindingFlags.Instance | BindingFlags.NonPublic);

      mSyncActiveRun.Invoke(ctrl, null);
      AssertTrue((bool)pActiveRun.GetValue(ctrl, null) == true, "In-flight progress turn must set Controller.ActiveRun=true");

      // C1. When soft-pause inbox is NOT configured, VK_PAUSE must NOT be swallowed
      ClearControlEnv();
      AssertTrue(!DshTakeover.Host.IsSoftPauseInboxConfigured(), "Inbox must report unconfigured when env vars cleared");
      bool unconfDown = (bool)mHandleKey.Invoke(ctrl, new object[] { 0x13, srcPhysical, true });
      mHandleKey.Invoke(ctrl, new object[] { 0x13, srcPhysical, false });
      AssertTrue(!unconfDown, "VK_PAUSE must not be swallowed when soft-pause inbox is unconfigured");

      // C2. When WCU_CONTROL_DIR is configured, VK_PAUSE writes soft-pause cleanly without aborting turn!
      string vkDir = Path.Combine(controlDir, "vk-pause-test");
      Directory.CreateDirectory(vkDir);
      Environment.SetEnvironmentVariable("WCU_CONTROL_DIR", vkDir);
      AssertTrue(DshTakeover.Host.IsSoftPauseInboxConfigured(), "Inbox must report configured when WCU_CONTROL_DIR is set");

      // Own injected VK_PAUSE must be ignored
      bool ownPause = (bool)mHandleKey.Invoke(ctrl, new object[] { 0x13, srcOwn, true });
      AssertTrue(!ownPause, "Own injected VK_PAUSE must be ignored");

      // Ctrl+Pause (modifiers != 0) must be ignored
      mHandleKey.Invoke(ctrl, new object[] { 0x11, srcPhysical, true });
      bool ctrlPause = (bool)mHandleKey.Invoke(ctrl, new object[] { 0x13, srcPhysical, true });
      mHandleKey.Invoke(ctrl, new object[] { 0x13, srcPhysical, false });
      mHandleKey.Invoke(ctrl, new object[] { 0x11, srcPhysical, false });
      AssertTrue(!ctrlPause, "Ctrl+Pause must not trigger bare VK_PAUSE soft-pause");

      // Bare VK_PAUSE on locked/quiet overlay during in-flight turn (armed=false, headerFinished=false)
      bool pauseConsumed = (bool)mHandleKey.Invoke(ctrl, new object[] { 0x13, srcPhysical, true });
      // Repeat while held must be swallowed without creating a second file
      bool repeatConsumed = (bool)mHandleKey.Invoke(ctrl, new object[] { 0x13, srcPhysical, true });
      bool upReleased = (bool)mHandleKey.Invoke(ctrl, new object[] { 0x13, srcPhysical, false });
      AssertTrue(pauseConsumed && repeatConsumed && upReleased, "VK_PAUSE down/repeat/up handling failed");
      AssertTrue(!cancelEvt.WaitOne(0), "VK_PAUSE soft-pause must NEVER signal hard cancel event!");
      AssertTrue((bool)fPaused.GetValue(ctrl) == false, "VK_PAUSE soft-pause must NEVER set hard-stopped paused=true!");

      string inboxDir = Path.Combine(vkDir, "handoff-inbox");
      string jsonlPath = Path.Combine(vkDir, "handoff-inbox.jsonl");
      string[] atomicFiles = Directory.GetFiles(inboxDir, "pause-*.json");
      AssertTrue(atomicFiles.Length == 1, "Expected exactly 1 atomic pause-*.json file (repeat suppressed), got " + atomicFiles.Length);
      string atomicBody = File.ReadAllText(atomicFiles[0]);
      AssertTrue(atomicBody.Contains("\"op\":\"pause\"") && atomicBody.Contains("\"source\":\"native_overlay\""),
        "Unexpected atomic pause payload: " + atomicBody);
      string[] jsonlLines = File.ReadAllLines(jsonlPath);
      AssertTrue(jsonlLines.Length == 1 && jsonlLines[0].Contains("\"op\":\"pause\""),
        "Expected 1 JSONL pause record, got " + jsonlLines.Length);

      // C2b. Once the turn finishes (headerFinished == true and !armed) while the completed progress window
      // remains visible, ActiveRun becomes false and VK_PAUSE must NOT be swallowed or write stale pause-*.json!
      var ctrlFinished = new Dictionary<string, object>();
      ctrlFinished["step"] = "2";
      ctrlFinished["status"] = "done";
      ctrlFinished["startedAt"] = 1000L;
      ctrlFinished["endedAt"] = 5000L;
      mCtrlUpdateProgress.Invoke(ctrlProgress, new object[] { ctrlFinished });
      mSyncActiveRun.Invoke(ctrl, null);
      AssertTrue((bool)pCtrlHeaderFinished.GetValue(ctrlProgress, null) == true, "ctrlProgress must report HeaderFinished=true");
      AssertTrue((bool)pActiveRun.GetValue(ctrl, null) == false, "Finished turn with !armed must set Controller.ActiveRun=false");
      AssertTrue((bool)pCtrlCanLockedPause.GetValue(ctrlProgress, null) == false, "Finished turn must disable locked pause on ctrlProgress");

      bool finPauseDown = (bool)mHandleKey.Invoke(ctrl, new object[] { 0x13, srcPhysical, true });
      bool finPauseUp = (bool)mHandleKey.Invoke(ctrl, new object[] { 0x13, srcPhysical, false });
      AssertTrue(!finPauseDown && !finPauseUp, "VK_PAUSE must NOT be swallowed after turn finishes (headerFinished=true, !armed)");
      AssertTrue(Directory.GetFiles(inboxDir, "pause-*.json").Length == 1,
        "VK_PAUSE after turn finishes must NOT write stale pause-*.json into handoff-inbox");
      AssertTrue(File.ReadAllLines(jsonlPath).Length == 1,
        "VK_PAUSE after turn finishes must NOT append stale record to handoff-inbox.jsonl");

      // Preview overlay (progressContentActive=false, headerFinished=false, !armed) must also keep VK_PAUSE inactive
      mCtrlUpdateProgress.Invoke(ctrlProgress, new object[] { ctrlInFlight });
      fProgressContentActive.SetValue(ctrl, false);
      mSyncActiveRun.Invoke(ctrl, null);
      AssertTrue((bool)pActiveRun.GetValue(ctrl, null) == false, "Preview progress window must keep ActiveRun=false");
      bool previewPauseDown = (bool)mHandleKey.Invoke(ctrl, new object[] { 0x13, srcPhysical, true });
      mHandleKey.Invoke(ctrl, new object[] { 0x13, srcPhysical, false });
      AssertTrue(!previewPauseDown, "VK_PAUSE must NOT be swallowed during overlay preview");
      AssertTrue(Directory.GetFiles(inboxDir, "pause-*.json").Length == 1, "Preview VK_PAUSE must not write pause-*.json");

      // Preview-only indicator (armed=true, previewOnly=true, headerFinished=true) must keep VK_PAUSE inactive
      mCtrlUpdateProgress.Invoke(ctrlProgress, new object[] { ctrlFinished });
      fProgressContentActive.SetValue(ctrl, true);
      fArmed.SetValue(ctrl, true);
      fPreviewOnly.SetValue(ctrl, true);
      mSyncActiveRun.Invoke(ctrl, null);
      AssertTrue((bool)pActiveRun.GetValue(ctrl, null) == false, "Indicator previewOnly must keep ActiveRun=false");
      bool indPreviewPause = (bool)mHandleKey.Invoke(ctrl, new object[] { 0x13, srcPhysical, true });
      mHandleKey.Invoke(ctrl, new object[] { 0x13, srcPhysical, false });
      AssertTrue(!indPreviewPause && Directory.GetFiles(inboxDir, "pause-*.json").Length == 1,
        "Indicator previewOnly must not swallow VK_PAUSE or write pause-*.json");
      fPreviewOnly.SetValue(ctrl, false);
      fArmed.SetValue(ctrl, false);

      // Starting a new in-flight turn re-enables VK_PAUSE cleanly (even when !armed)
      mCtrlUpdateProgress.Invoke(ctrlProgress, new object[] { ctrlInFlight });
      mSyncActiveRun.Invoke(ctrl, null);
      AssertTrue((bool)pActiveRun.GetValue(ctrl, null) == true, "Next in-flight turn must restore Controller.ActiveRun=true");
      bool nextTurnPause = (bool)mHandleKey.Invoke(ctrl, new object[] { 0x13, srcPhysical, true });
      mHandleKey.Invoke(ctrl, new object[] { 0x13, srcPhysical, false });
      AssertTrue(nextTurnPause && Directory.GetFiles(inboxDir, "pause-*.json").Length == 2,
        "VK_PAUSE must trigger soft-pause again once a new turn is in-flight");

      // C3. VK_PAUSE while armed with default stopShortcut="" triggers soft-pause, not hard-stop!
      // Verify armed=true keeps ActiveRun=true even while progress headerFinished=true, and dropping armed clears it.
      mCtrlUpdateProgress.Invoke(ctrlProgress, new object[] { ctrlFinished });
      fArmed.SetValue(ctrl, true);
      mSyncActiveRun.Invoke(ctrl, null);
      AssertTrue((bool)pActiveRun.GetValue(ctrl, null) == true, "armed=true must keep ActiveRun=true");
      mConfigShortcut.Invoke(ctrl, new object[] { "" });
      bool armedSoftPause = (bool)mHandleKey.Invoke(ctrl, new object[] { 0x13, srcPhysical, true });
      mHandleKey.Invoke(ctrl, new object[] { 0x13, srcPhysical, false });
      AssertTrue(armedSoftPause, "VK_PAUSE while armed (default stopShortcut) must trigger soft-pause");
      AssertTrue(!cancelEvt.WaitOne(0) && (bool)fPaused.GetValue(ctrl) == false,
        "VK_PAUSE while armed must remain non-destructive (no cancel/hard-stop)");
      AssertTrue(Directory.GetFiles(inboxDir, "pause-*.json").Length == 3,
        "Expected 3rd atomic pause file after armed VK_PAUSE");

      // Disarming while headerFinished=true immediately deactivates ActiveRun & VK_PAUSE
      fArmed.SetValue(ctrl, false);
      mSyncActiveRun.Invoke(ctrl, null);
      AssertTrue((bool)pActiveRun.GetValue(ctrl, null) == false, "Disarming with headerFinished=true must clear ActiveRun");
      bool postDisarmPause = (bool)mHandleKey.Invoke(ctrl, new object[] { 0x13, srcPhysical, true });
      mHandleKey.Invoke(ctrl, new object[] { 0x13, srcPhysical, false });
      AssertTrue(!postDisarmPause && Directory.GetFiles(inboxDir, "pause-*.json").Length == 3,
        "After disarming with headerFinished=true, VK_PAUSE must not swallow or write stale pause-*.json");

      // C4. User-configured stopShortcut="Pause" while armed still wins as hard-stop (no soft-pause hijack!)
      fArmed.SetValue(ctrl, true);
      mSyncActiveRun.Invoke(ctrl, null);
      mConfigShortcut.Invoke(ctrl, new object[] { "Pause" });
      bool hardStopPause = (bool)mHandleKey.Invoke(ctrl, new object[] { 0x13, srcPhysical, true });
      mHandleKey.Invoke(ctrl, new object[] { 0x13, srcPhysical, false });
      AssertTrue(hardStopPause, "Explicit stopShortcut=Pause must be consumed");
      AssertTrue(cancelEvt.WaitOne(0) && (bool)fPaused.GetValue(ctrl) == true,
        "Explicit stopShortcut=Pause must take precedence as hard stop");
      AssertTrue((bool)pActiveRun.GetValue(ctrl, null) == false,
        "Hard stop must immediately clear ActiveRun");
      AssertTrue(Directory.GetFiles(inboxDir, "pause-*.json").Length == 3,
        "Explicit stopShortcut=Pause must not write a soft-pause inbox file");
    } finally {
      ClearControlEnv();
      ctrlProgress.Dispose();
      timer.Dispose();
      stopBus.Dispose();
      cancelEvt.Dispose();
      disp.Dispose();
    }
  }
}
'@

[Iter5W05Harness]::RunPureChecks()
[Iter5W05Harness]::RunPrivateStationChecks($env:WCU_I5W05_STRINGS_JSON, $ControlDir)
Write-Output 'ITER5_W05_RUNTIME_OK'
`;

  await writeFile(harnessPath, '\ufeff' + harnessScript, 'utf8');
  // takeoverDll is compiled with .NET Framework 4.x csc.exe (/r:System.Web.Extensions.dll); run the DLL harness on Windows PowerShell 5.1.
  const run = spawnSync(
    WINDOWS_POWERSHELL_EXE,
    [
      '-NoProfile',
      '-STA',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      harnessPath,
      '-TakeoverDll',
      takeoverDll,
      '-ControlDir',
      inboxRoot,
    ],
    {
      env: { ...process.env, WCU_I5W05_STRINGS_JSON: stringsPayload },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 60000,
    }
  );
  assert.equal(
    run.status,
    0,
    `Iter5-W05 runtime harness failed (exit=${run.status}):\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`
  );
  assert.ok(run.stdout.includes('ITER5_W05_RUNTIME_OK'), `Unexpected harness output:\n${run.stdout}`);
  summary.privateStationRuntimeVerified = true;

  console.log(JSON.stringify({ passed: true, suite: 'v7-iter5-w05-overlay-events', ...summary }));
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
