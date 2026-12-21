// Iteration 4 (I4-W05) Native C# Clipboard Suppression & Storage ACL Verification Suite.
// Strictly headless, deterministic, zero host GUI windows, zero host user clipboard clobbering:
// 1. scripts/native/manifest.json 4/4 DLL SHA-256 binary integrity verification.
// 2. scripts/windows-takeover.cs & scripts/windows-clipboard.cs C# 5 compatibility, Zero-CJK,
//    and clean csc.exe /warnaserror dry-run compilation into os.tmpdir().
// 3. WcuClipboardLease (I4-R3):
//    - Loadable in Windows PowerShell 5.1; exports SetFileDropListWithSuppression(string[])
//      and SetHtmlWithSuppression(string, string) alongside all preserved legacy signatures.
//    - Pure BuildFileDropPayload / FormatCfHtmlPayload / BuildCfHtmlBytes formatting & validation
//      (UTF-16LE DROPFILES header, exact UTF-8 byte offsets for CJK/emoji CF_HTML, NUL/empty guards).
//    - Isolated private-WindowStation runtime lifecycle tests (zero host clipboard touch!):
//      CF_HDROP + CF_HTML + CF_UNICODETEXT delayed rendering, ExcludeClipboardContentFromMonitorProcessing=1,
//      CanIncludeInClipboardHistory=0, CanUploadToCloudClipboard=0, IsStillValidForPaste(),
//      PrePasteReadConfirmed, dual-format HTML+Text read, unauthorized reader rejection, preemption safety,
//      and full original clipboard restoration.
// 4. R1 P2-4 Storage ACL & Unresolved Root Path:
//    - mcp/browser-extension-install.mjs passes unresolved path.resolve(paths.base) (not realpathSync) to -Root.
//    - scripts/check-extension-storage.ps1 preserves UTF-8 BOM, valid PS 5.1 AST, checks root ReparsePoint
//      BEFORE traversing descendants, rejects root junction / trailing-slash junction / dangling junction,
//      preserves Win32 generic mask checks (0xD0000000L) and clean private directories.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBrowserExtensionHandler, installExtensionHost, resetExtensionStorageAcl } from '../mcp/browser-extension-install.mjs';
import { makeRedactor } from '../mcp/redact-core.mjs';
import { makePrivateTemp } from './private-temp.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const takeoverCsPath = path.join(repoRoot, 'scripts', 'windows-takeover.cs');
const clipboardCsPath = path.join(repoRoot, 'scripts', 'windows-clipboard.cs');
const aclScriptPath = path.join(repoRoot, 'scripts', 'check-extension-storage.ps1');
const initAclScriptPath = path.join(repoRoot, 'scripts', 'init-extension-storage.ps1');
const extInstallPath = path.join(repoRoot, 'mcp', 'browser-extension-install.mjs');
const nativeDir = path.join(repoRoot, 'scripts', 'native');
const nativeManifestPath = path.join(nativeDir, 'manifest.json');
const powershell = path.join(
  process.env.SystemRoot || 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe'
);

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
  const csc = probe.stdout.trim();
  assert.ok(csc.toLowerCase().endsWith('csc.exe'), `Unexpected csc.exe path: ${csc}`);
  return csc;
}

function compileTempDll(csc, sourcePath, outPath, references) {
  const args = [
    '/nologo',
    '/warnaserror',
    '/codepage:65001',
    '/target:library',
    `/out:${outPath}`,
    ...references.map((r) => `/r:${r}`),
    sourcePath,
  ];
  const res = spawnSync(csc, args, { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  const combined = `${res.stdout || ''}${res.stderr || ''}`.trim();
  assert.equal(res.status, 0, `csc.exe failed for ${path.basename(sourcePath)} (exit=${res.status}):\n${combined}`);
  assert.equal(combined, '', `Expected 0 errors/warnings for ${path.basename(sourcePath)}, got:\n${combined}`);
}

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-iter4-w05-'));
const summary = {};

try {
  // ===========================================================================
  // 1. Native Manifest 4/4 DLL Binary SHA-256 Integrity Check
  // ===========================================================================
  {
    const manifest = JSON.parse(await readFile(nativeManifestPath, 'utf8'));
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.runtime, 'netfx-clr4');
    const expectedHelpers = ['native', 'ocr', 'clipboard', 'takeover'];
    assert.deepEqual(Object.keys(manifest.helpers).sort(), [...expectedHelpers].sort());
    const dllHashes = {};
    for (const name of expectedHelpers) {
      const entry = manifest.helpers[name];
      assert.equal(entry.file, `wcu-${name}-netfx.dll`);
      const dllPath = path.join(nativeDir, entry.file);
      assert.equal(existsSync(dllPath), true, `Missing packaged DLL: ${entry.file}`);
      const actualSha256 = createHash('sha256').update(readFileSync(dllPath)).digest('hex');
      assert.equal(actualSha256, entry.sha256, `SHA-256 mismatch for ${entry.file}`);
      dllHashes[name] = actualSha256;
    }
    summary.nativeManifestBinaryIntegrity = '4/4';
    summary.packagedDllSha256 = dllHashes;
  }

  // ===========================================================================
  // 2. C# 5 Syntax, Zero-CJK & csc.exe /warnaserror Dry-Run Compilation
  // ===========================================================================
  const [takeoverCs, clipboardCs, extInstallSrc, aclPsRaw] = await Promise.all([
    readFile(takeoverCsPath, 'utf8'),
    readFile(clipboardCsPath, 'utf8'),
    readFile(extInstallPath, 'utf8'),
    readFile(aclScriptPath),
  ]);

  assertCSharp5Compatible('scripts/windows-takeover.cs', takeoverCs);
  assertCSharp5Compatible('scripts/windows-clipboard.cs', clipboardCs);
  assert.equal(
    /[\u4e00-\u9fff\u3400-\u4dbf\u3000-\u303f\uff00-\uffef]/.test(takeoverCs),
    false,
    'scripts/windows-takeover.cs must contain ZERO CJK characters'
  );
  assert.equal(
    /[\u4e00-\u9fff\u3400-\u4dbf\u3000-\u303f\uff00-\uffef]/.test(clipboardCs),
    false,
    'scripts/windows-clipboard.cs must contain ZERO CJK characters'
  );

  const csc = locateCsc();
  const clipboardDll = path.join(root, 'wcu-iter4-w05-clipboard.dll');
  const takeoverDll = path.join(root, 'wcu-iter4-w05-takeover.dll');
  compileTempDll(csc, clipboardCsPath, clipboardDll, [
    'System.Windows.Forms.dll',
    'System.Drawing.dll',
    'System.Core.dll',
  ]);
  compileTempDll(csc, takeoverCsPath, takeoverDll, [
    'System.Windows.Forms.dll',
    'System.Drawing.dll',
    'System.Web.Extensions.dll',
    'System.Core.dll',
  ]);
  assert.ok((await stat(clipboardDll)).size > 1024);
  assert.ok((await stat(takeoverDll)).size > 4096);
  summary.cscWarnAsErrorZeroWarnings = true;
  summary.takeoverZeroCjk = true;

  // ===========================================================================
  // 3. WcuClipboardLease (I4-R3) PS 5.1 Load, Pure Formatting/Validation &
  //    Private-WindowStation Zero-Pollution CF_HDROP / CF_HTML Lifecycle Tests
  // ===========================================================================
  const harnessPath = path.join(root, 'iter4-w05-clipboard-harness.ps1');
  const harnessScript = `
param([string]$ClipboardDll)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes($ClipboardDll))

# Verify PS 5.1 reflection surface (unambiguous single overloads + backward compatibility)
$leaseType = [WcuClipboardLease]
$mDrop = $leaseType.GetMethod('SetFileDropListWithSuppression')
if ($null -eq $mDrop) { throw 'Missing SetFileDropListWithSuppression' }
$dropParams = $mDrop.GetParameters()
if ($dropParams.Length -ne 1 -or $dropParams[0].ParameterType -ne [string[]]) {
  throw 'SetFileDropListWithSuppression must take (string[])'
}
$mHtml = $leaseType.GetMethod('SetHtmlWithSuppression')
if ($null -eq $mHtml) { throw 'Missing SetHtmlWithSuppression' }
$htmlParams = $mHtml.GetParameters()
if ($htmlParams.Length -ne 2 -or $htmlParams[0].ParameterType -ne [string] -or $htmlParams[1].ParameterType -ne [string]) {
  throw 'SetHtmlWithSuppression must take (string, string)'
}
foreach ($requiredMethod in @('IsStillValidForPaste','WritePrivacyExclusions','ShouldConfirmPrePasteRead','IsSafeNamedClipboardFormat','IsNativePasteEditClass','ResolveApplicationFrameCoreWindowPids','MarkPasteDispatching','MarkPasteSent','TryPasteNative','Complete','Dispose','BuildFileDropPayload','FormatCfHtmlPayload','BuildCfHtmlBytes','CreateFileDropLease','CreateHtmlLease')) {
  if ($null -eq $leaseType.GetMethod($requiredMethod)) { throw ("Missing required method: " + $requiredMethod) }
}
foreach ($requiredProp in @('PrePasteReadConfirmed','PrePasteAuthorizedRendered','Restored','RestoredWithPrivacyExclusions','PrivacyExclusionsWritten','HtmlRendered','FileDropRendered','LeaseSequenceNumber','IsCompleted')) {
  if ($null -eq $leaseType.GetProperty($requiredProp)) { throw ("Missing required property: " + $requiredProp) }
}

Add-Type -ReferencedAssemblies @('System.Windows.Forms','System.Drawing',$ClipboardDll) -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Collections.Specialized;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

public static class Iter4W05ClipboardHarness {
  const uint CF_UNICODETEXT = 13;
  const uint CF_HDROP = 15;

  [DllImport("user32.dll")] static extern IntPtr GetProcessWindowStation();
  [DllImport("user32.dll")] static extern bool SetProcessWindowStation(IntPtr station);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr CreateWindowStation(string name, uint flags, uint access, IntPtr sec);
  [DllImport("user32.dll")] static extern bool CloseWindowStation(IntPtr station);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr CreateDesktop(string name, IntPtr dev, IntPtr mode, uint flags, uint access, IntPtr sec);
  [DllImport("user32.dll", SetLastError=true)] static extern bool SetThreadDesktop(IntPtr desktop);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32.dll")] static extern bool CloseClipboard();
  [DllImport("user32.dll")] static extern bool IsClipboardFormatAvailable(uint format);
  [DllImport("user32.dll")] static extern IntPtr GetClipboardData(uint format);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern uint RegisterClipboardFormat(string name);
  [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr mem);
  [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr mem);
  [DllImport("kernel32.dll")] static extern UIntPtr GlobalSize(IntPtr mem);
  [DllImport("shell32.dll", CharSet=CharSet.Unicode)] static extern uint DragQueryFile(IntPtr hDrop, uint iFile, StringBuilder lpszFile, uint cch);

  static void AssertTrue(bool cond, string msg) {
    if (!cond) throw new Exception("ASSERT_FAILED: " + msg);
  }

  static void AssertThrowsArg(Action action, string msg) {
    bool threw = false;
    try { action(); }
    catch (ArgumentException) { threw = true; }
    AssertTrue(threw, msg);
  }

  static int? ReadDwordFormat(IntPtr owner, string formatName) {
    uint fmt = RegisterClipboardFormat(formatName);
    AssertTrue(fmt != 0, "RegisterClipboardFormat failed for " + formatName);
    AssertTrue(WcuClipboardLease.OpenClipboardWithRetry(owner, 6), "OpenClipboardWithRetry failed");
    try {
      IntPtr h = GetClipboardData(fmt);
      if (h == IntPtr.Zero) return null;
      IntPtr p = GlobalLock(h);
      if (p == IntPtr.Zero) return null;
      try { return Marshal.ReadInt32(p); }
      finally { GlobalUnlock(h); }
    } finally { CloseClipboard(); }
  }

  static string ReadUnicode(IntPtr owner) {
    AssertTrue(WcuClipboardLease.OpenClipboardWithRetry(owner, 6), "OpenClipboardWithRetry failed");
    try {
      IntPtr h = GetClipboardData(CF_UNICODETEXT);
      if (h == IntPtr.Zero) return null;
      IntPtr p = GlobalLock(h);
      if (p == IntPtr.Zero) return null;
      try { return Marshal.PtrToStringUni(p); }
      finally { GlobalUnlock(h); }
    } finally { CloseClipboard(); }
  }

  static string[] ReadFileDrop(IntPtr owner) {
    AssertTrue(WcuClipboardLease.OpenClipboardWithRetry(owner, 6), "OpenClipboardWithRetry failed");
    try {
      IntPtr h = GetClipboardData(CF_HDROP);
      if (h == IntPtr.Zero) return null;
      uint count = DragQueryFile(h, 0xFFFFFFFFu, null, 0);
      var list = new string[count];
      for (uint i = 0; i < count; i++) {
        uint len = DragQueryFile(h, i, null, 0);
        var sb = new StringBuilder((int)len + 1);
        DragQueryFile(h, i, sb, (uint)sb.Capacity);
        list[i] = sb.ToString();
      }
      return list;
    } finally { CloseClipboard(); }
  }

  static string ReadHtmlFormat(IntPtr owner) {
    uint fmt = RegisterClipboardFormat("HTML Format");
    AssertTrue(fmt != 0, "RegisterClipboardFormat(HTML Format) failed");
    AssertTrue(WcuClipboardLease.OpenClipboardWithRetry(owner, 6), "OpenClipboardWithRetry failed");
    try {
      IntPtr h = GetClipboardData(fmt);
      if (h == IntPtr.Zero) return null;
      ulong sz = GlobalSize(h).ToUInt64();
      IntPtr p = GlobalLock(h);
      if (p == IntPtr.Zero) return null;
      try {
        byte[] raw = new byte[(int)sz];
        Marshal.Copy(p, raw, 0, raw.Length);
        int nul = Array.IndexOf(raw, (byte)0);
        int validLen = nul >= 0 ? nul : raw.Length;
        return Encoding.UTF8.GetString(raw, 0, validLen);
      } finally { GlobalUnlock(h); }
    } finally { CloseClipboard(); }
  }

  static void VerifyCfHtmlOffsets(string cfHtml, string expectedFragment) {
    AssertTrue(cfHtml.StartsWith("Version:0.9\\r\\n", StringComparison.Ordinal), "CF_HTML must start with Version:0.9");
    Match mSH = Regex.Match(cfHtml, @"StartHTML:(\\d{10})");
    Match mEH = Regex.Match(cfHtml, @"EndHTML:(\\d{10})");
    Match mSF = Regex.Match(cfHtml, @"StartFragment:(\\d{10})");
    Match mEF = Regex.Match(cfHtml, @"EndFragment:(\\d{10})");
    AssertTrue(mSH.Success && mEH.Success && mSF.Success && mEF.Success, "Missing 10-digit CF_HTML headers");
    int startHtml = int.Parse(mSH.Groups[1].Value, System.Globalization.CultureInfo.InvariantCulture);
    int endHtml = int.Parse(mEH.Groups[1].Value, System.Globalization.CultureInfo.InvariantCulture);
    int startFrag = int.Parse(mSF.Groups[1].Value, System.Globalization.CultureInfo.InvariantCulture);
    int endFrag = int.Parse(mEF.Groups[1].Value, System.Globalization.CultureInfo.InvariantCulture);
    byte[] utf8 = Encoding.UTF8.GetBytes(cfHtml);
    AssertTrue(startHtml > 0 && startHtml < startFrag && startFrag <= endFrag && endFrag < endHtml && endHtml == utf8.Length,
      "Invalid CF_HTML byte offset ordering");
    string slicedFrag = Encoding.UTF8.GetString(utf8, startFrag, endFrag - startFrag);
    AssertTrue(slicedFrag == expectedFragment, "CF_HTML byte-offset fragment mismatch: got=" + slicedFrag);
    string slicedHtml = Encoding.UTF8.GetString(utf8, startHtml, endHtml - startHtml);
    AssertTrue(slicedHtml.Contains("<!--StartFragment-->") && slicedHtml.Contains("<!--EndFragment-->"),
      "CF_HTML document slice missing fragment markers");
  }

  public static void RunPureChecks() {
    // 1. BuildFileDropPayload header + Unicode paths + validation
    string[] samplePaths = new string[] {
      "C:/Temp/wcu-drop/report final.pdf",
      "C:\\\\Temp\\\\wcu-drop\\\\\\u6d4b\\u8bd5\\u6587\\u4ef6.png"
    };
    byte[] drop = WcuClipboardLease.BuildFileDropPayload(samplePaths);
    AssertTrue(BitConverter.ToInt32(drop, 0) == 20, "DROPFILES.pFiles must be 20");
    AssertTrue(BitConverter.ToInt32(drop, 4) == 0 && BitConverter.ToInt32(drop, 8) == 0, "DROPFILES.pt must be (0,0)");
    AssertTrue(BitConverter.ToInt32(drop, 12) == 0, "DROPFILES.fNC must be 0");
    AssertTrue(BitConverter.ToInt32(drop, 16) == 1, "DROPFILES.fWide must be 1");
    string decoded = Encoding.Unicode.GetString(drop, 20, drop.Length - 20);
    AssertTrue(decoded.EndsWith("\\0\\0", StringComparison.Ordinal), "DROPFILES must end with UTF-16LE double NUL");
    string[] parts = decoded.TrimEnd('\\0').Split('\\0');
    AssertTrue(parts.Length == 2, "Expected 2 file paths in DROPFILES");
    AssertTrue(parts[0] == "C:\\\\Temp\\\\wcu-drop\\\\report final.pdf", "Forward slash path must normalize to backslash");
    AssertTrue(parts[1] == "C:\\\\Temp\\\\wcu-drop\\\\\\u6d4b\\u8bd5\\u6587\\u4ef6.png", "Unicode path must survive roundtrip");

    AssertThrowsArg(delegate { WcuClipboardLease.BuildFileDropPayload(null); }, "null paths must throw");
    AssertThrowsArg(delegate { WcuClipboardLease.BuildFileDropPayload(new string[0]); }, "empty paths must throw");
    AssertThrowsArg(delegate { WcuClipboardLease.BuildFileDropPayload(new string[] { "   " }); }, "whitespace path must throw");
    AssertThrowsArg(delegate { WcuClipboardLease.BuildFileDropPayload(new string[] { "C:\\\\a.txt\\0C:\\\\evil.exe" }); }, "embedded NUL path must throw");

    // 2. FormatCfHtmlPayload + BuildCfHtmlBytes with CJK + surrogate-pair emoji
    string richFrag = "<p>Hello <b>\\u4e16\\u754c \\ud83d\\ude80</b> &amp; WCU</p>";
    string cfHtml = WcuClipboardLease.FormatCfHtmlPayload(richFrag);
    VerifyCfHtmlOffsets(cfHtml, richFrag);
    byte[] cfHtmlBytes = WcuClipboardLease.BuildCfHtmlBytes(richFrag);
    AssertTrue(cfHtmlBytes.Length == Encoding.UTF8.GetByteCount(cfHtml) + 1, "BuildCfHtmlBytes must add 1 NUL terminator byte");
    AssertTrue(cfHtmlBytes[cfHtmlBytes.Length - 1] == 0, "BuildCfHtmlBytes must end with NUL byte");
    AssertTrue(!(cfHtmlBytes.Length >= 3 && cfHtmlBytes[0] == 0xEF && cfHtmlBytes[1] == 0xBB && cfHtmlBytes[2] == 0xBF),
      "CF_HTML bytes must NOT contain UTF-8 BOM");

    // Pre-marked fragment preserves exact inner fragment offsets without double-wrapping
    string preMarked = "<html><body><!--StartFragment--><em>\\u4f60\\u597d</em><!--EndFragment--></body></html>";
    VerifyCfHtmlOffsets(WcuClipboardLease.FormatCfHtmlPayload(preMarked), "<em>\\u4f60\\u597d</em>");

    AssertThrowsArg(delegate { WcuClipboardLease.FormatCfHtmlPayload(null); }, "null html must throw");
    AssertThrowsArg(delegate { WcuClipboardLease.FormatCfHtmlPayload(""); }, "empty html must throw");
    AssertThrowsArg(delegate { WcuClipboardLease.FormatCfHtmlPayload("<b>bad\\0html</b>"); }, "NUL in html must throw");
  }

  public static void RunPrivateStationChecks() {
    IntPtr original = GetProcessWindowStation();
    IntPtr station = CreateWindowStation("WCU-I4W05-" + Guid.NewGuid().ToString("N"), 0, 0x37f, IntPtr.Zero);
    AssertTrue(station != IntPtr.Zero && SetProcessWindowStation(station), "Private WindowStation unavailable");
    IntPtr desktop = IntPtr.Zero;
    Exception failure = null;
    try {
      desktop = CreateDesktop("Default", IntPtr.Zero, IntPtr.Zero, 0, 0x1ff, IntPtr.Zero);
      AssertTrue(desktop != IntPtr.Zero, "Private desktop unavailable");
      var worker = new Thread(delegate() {
        try {
          AssertTrue(SetThreadDesktop(desktop), "SetThreadDesktop failed");
          RunClipboardLifecycleInStation();
        } catch (Exception ex) { failure = ex; }
      });
      worker.IsBackground = true;
      worker.SetApartmentState(ApartmentState.STA);
      worker.Start();
      if (!worker.Join(30000)) throw new TimeoutException("Private station clipboard harness timed out");
      if (failure != null) throw new Exception("Private station clipboard harness failed: " + failure.Message, failure);
    } finally {
      SetProcessWindowStation(original);
      if (desktop != IntPtr.Zero) CloseDesktop(desktop);
      CloseWindowStation(station);
    }
  }

  static void RunClipboardLifecycleInStation() {
    int pid = Process.GetCurrentProcess().Id;
    uint cfHtmlFmt = RegisterClipboardFormat("HTML Format");
    AssertTrue(cfHtmlFmt != 0, "HTML Format registration failed");

    using (var consumer = new Form()) {
      IntPtr hwnd = consumer.Handle;

      // Case 1: SetFileDropListWithSuppression full lifecycle + privacy flags + restore
      Clipboard.SetText("ORIG_USER_CLIPBOARD_HDROP");
      string[] dropPaths = new string[] {
        "C:\\\\Temp\\\\wcu-iter4\\\\alpha.txt",
        "C:\\\\Temp\\\\wcu-iter4\\\\\\u6d4b\\u8bd5.png"
      };
      using (var lease = new WcuClipboardLease("", true, pid)) {
        AssertTrue(lease.SetFileDropListWithSuppression(dropPaths), "SetFileDropListWithSuppression must succeed");
        AssertTrue(lease.IsStillValidForPaste(), "IsStillValidForPaste must remain true after SetFileDropListWithSuppression");
        AssertTrue(lease.PrivacyExclusionsWritten, "PrivacyExclusionsWritten must be true");
        AssertTrue(IsClipboardFormatAvailable(CF_HDROP), "CF_HDROP must be advertised on clipboard");
        AssertTrue(ReadDwordFormat(hwnd, "ExcludeClipboardContentFromMonitorProcessing") == 1,
          "ExcludeClipboardContentFromMonitorProcessing must be DWORD(1)");
        AssertTrue(ReadDwordFormat(hwnd, "CanIncludeInClipboardHistory") == 0,
          "CanIncludeInClipboardHistory must be DWORD(0)");
        AssertTrue(ReadDwordFormat(hwnd, "CanUploadToCloudClipboard") == 0,
          "CanUploadToCloudClipboard must be DWORD(0)");

        // Anonymous reader before dispatch must be rejected without rendering CF_HDROP
        string[] blockedAnon = ReadFileDrop(IntPtr.Zero);
        AssertTrue(blockedAnon == null, "Anonymous pre-dispatch CF_HDROP read must be rejected");
        AssertTrue(!lease.FileDropRendered, "FileDropRendered must stay false after rejected read");
        AssertTrue(lease.RejectedRequestCount >= 1, "RejectedRequestCount must increment");

        // Authorized paste delivery
        lease.MarkPasteDispatching(hwnd);
        AssertTrue(lease.IsStillValidForPaste(), "IsStillValidForPaste must stay true during dispatch");
        lease.MarkPasteSent(hwnd);
        string[] gotPaths = ReadFileDrop(hwnd);
        AssertTrue(gotPaths != null && gotPaths.Length == 2, "Authorized reader must receive 2 CF_HDROP paths");
        AssertTrue(gotPaths[0] == dropPaths[0] && gotPaths[1] == dropPaths[1], "CF_HDROP paths mismatch");

        bool completed = lease.Complete(2000);
        AssertTrue(completed, "CF_HDROP lease Complete() must return true");
        AssertTrue(lease.FileDropRendered, "FileDropRendered must be true");
        AssertTrue(lease.Restored && lease.RestoredWithPrivacyExclusions, "Original clipboard must be restored with privacy exclusions");
      }
      AssertTrue(ReadUnicode(hwnd) == "ORIG_USER_CLIPBOARD_HDROP", "Original clipboard text must be restored after CF_HDROP");
      AssertTrue(ReadDwordFormat(hwnd, "CanIncludeInClipboardHistory") == 0, "Restored clipboard must also suppress Clipboard History");

      // Case 2: SetHtmlWithSuppression dual-format (CF_HTML + CF_UNICODETEXT) + privacy flags + restore
      Clipboard.SetText("ORIG_USER_CLIPBOARD_HTML");
      string htmlFrag = "<p>Rich <b>\\u4e2d\\u6587</b></p>";
      string plainText = "Rich \\u4e2d\\u6587";
      using (var lease = new WcuClipboardLease("", true, pid)) {
        AssertTrue(lease.SetHtmlWithSuppression(htmlFrag, plainText), "SetHtmlWithSuppression must succeed");
        AssertTrue(lease.IsStillValidForPaste(), "IsStillValidForPaste must remain true after SetHtmlWithSuppression");
        AssertTrue(IsClipboardFormatAvailable(cfHtmlFmt), "CF_HTML must be advertised");
        AssertTrue(IsClipboardFormatAvailable(CF_UNICODETEXT), "CF_UNICODETEXT fallback must be advertised");
        AssertTrue(ReadDwordFormat(hwnd, "ExcludeClipboardContentFromMonitorProcessing") == 1,
          "HTML lease must set ExcludeClipboardContentFromMonitorProcessing=1");
        AssertTrue(ReadDwordFormat(hwnd, "CanIncludeInClipboardHistory") == 0,
          "HTML lease must set CanIncludeInClipboardHistory=0");

        lease.MarkPasteDispatching(hwnd);
        lease.MarkPasteSent(hwnd);
        // Simulate multi-format reader reading CF_HTML first and CF_UNICODETEXT 15ms later
        string gotHtml = ReadHtmlFormat(hwnd);
        AssertTrue(!String.IsNullOrEmpty(gotHtml), "Authorized reader must receive CF_HTML");
        VerifyCfHtmlOffsets(gotHtml, htmlFrag);
        Thread.Sleep(15);
        string gotPlain = ReadUnicode(hwnd);
        AssertTrue(gotPlain == plainText, "Authorized reader must also receive CF_UNICODETEXT fallback");

        bool completed = lease.Complete(2000);
        AssertTrue(completed, "CF_HTML lease Complete() must return true");
        AssertTrue(lease.HtmlRendered, "HtmlRendered must be true");
        AssertTrue(lease.Restored, "Original clipboard must be restored after CF_HTML");
      }
      AssertTrue(ReadUnicode(hwnd) == "ORIG_USER_CLIPBOARD_HTML", "Original clipboard text must be restored after CF_HTML");

      // Case 3: CreateHtmlLease with null plainFallback derives plain text & preserves PrePasteReadConfirmed
      Clipboard.SetText("ORIG_USER_PREPASTE_HTML");
      using (var lease = WcuClipboardLease.CreateHtmlLease("<div>Alpha &amp; <b>Beta</b></div>", null, true, pid)) {
        AssertTrue(lease.IsStillValidForPaste(), "CreateHtmlLease must start valid for paste");
        string earlyPlain = ReadUnicode(hwnd);
        AssertTrue(earlyPlain == "Alpha & Beta", "Null plainFallback must derive decoded plain text, got: " + earlyPlain);
        AssertTrue(lease.PrePasteAuthorizedRendered, "PrePasteAuthorizedRendered must be true");
        AssertTrue(!lease.PrePasteReadConfirmed, "PrePasteReadConfirmed must wait for MarkPasteSent");
        lease.MarkPasteSent(hwnd);
        bool confirmed = lease.Complete(2000);
        AssertTrue(confirmed, "Pre-paste HTML lease must confirm after MarkPasteSent + grace");
        AssertTrue(lease.PrePasteReadConfirmed, "PrePasteReadConfirmed must be true");
        AssertTrue(lease.Restored, "Original clipboard must be restored");
      }
      AssertTrue(ReadUnicode(hwnd) == "ORIG_USER_PREPASTE_HTML", "Original clipboard restored after PrePaste HTML");

      // Case 4: Preempted clipboard refuses SetFileDropListWithSuppression without overwriting user content
      Clipboard.SetText("ORIG_BEFORE_PREEMPT_HDROP");
      using (var lease = new WcuClipboardLease("", true, pid)) {
        Clipboard.SetText("USER_PREEMPTED_TEXT");
        Thread.Sleep(30);
        AssertTrue(!lease.IsStillValidForPaste(), "Preempted lease must report IsStillValidForPaste=false");
        AssertTrue(!lease.SetFileDropListWithSuppression(dropPaths), "Preempted lease must reject SetFileDropListWithSuppression");
      }
      AssertTrue(ReadUnicode(hwnd) == "USER_PREEMPTED_TEXT", "Preempted user clipboard must remain untouched");
    }
  }
}
'@

[Iter4W05ClipboardHarness]::RunPureChecks()
[Iter4W05ClipboardHarness]::RunPrivateStationChecks()
Write-Output 'ITER4_W05_CLIPBOARD_OK'
`;
  await writeFile(harnessPath, '\ufeff' + harnessScript, 'utf8');
  const clipRun = spawnSync(
    powershell,
    ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', harnessPath, '-ClipboardDll', clipboardDll],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 }
  );
  assert.equal(
    clipRun.status,
    0,
    `Clipboard harness failed (exit=${clipRun.status}):\nSTDOUT:\n${clipRun.stdout}\nSTDERR:\n${clipRun.stderr}`
  );
  assert.ok(clipRun.stdout.includes('ITER4_W05_CLIPBOARD_OK'), `Unexpected clipboard harness output:\n${clipRun.stdout}`);
  summary.clipboardSuppressionVerified = true;

  // ===========================================================================
  // 4. R1 P2-4 — Unresolved Root Path & Root ReparsePoint ACL Enforcement
  // ===========================================================================
  {
    // 4a. Static contract on mcp/browser-extension-install.mjs
    assert.equal(
      extInstallSrc.includes("'-Root', realpathSync.native(paths.base)"),
      false,
      'mcp/browser-extension-install.mjs must NOT pass realpathSync.native(paths.base) to check-extension-storage.ps1 -Root'
    );
    assert.ok(
      extInstallSrc.includes("'-Root', path.resolve(paths.base)"),
      'mcp/browser-extension-install.mjs must pass unresolved path.resolve(paths.base) to check-extension-storage.ps1 -Root'
    );

    // 4b. UTF-8 BOM, PS 5.1 syntax, and ancestor + root ReparsePoint check BEFORE descendant traversal
    assert.deepEqual([...aclPsRaw.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'scripts/check-extension-storage.ps1 must keep UTF-8 BOM');
    const aclSrc = aclPsRaw.toString('utf8');
    const ancestorReparseCheckIdx = aclSrc.indexOf('$ancEntry.Attributes -band [IO.FileAttributes]::ReparsePoint');
    const rootReparseCheckIdx = aclSrc.indexOf('$rootEntry.Attributes -band [IO.FileAttributes]::ReparsePoint');
    const subtreeTraversalIdx = aclSrc.indexOf('Get-ChildItem -LiteralPath');
    assert.ok(
      ancestorReparseCheckIdx > 0 && rootReparseCheckIdx > ancestorReparseCheckIdx && subtreeTraversalIdx > rootReparseCheckIdx,
      'check-extension-storage.ps1 must check ancestor & root ReparsePoint attributes BEFORE traversing descendants'
    );
    assert.ok(aclSrc.includes('0xD0000000L'), 'check-extension-storage.ps1 must preserve Win32 generic mask 0xD0000000L');

    const parseCount = execFileSync(
      powershell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '$e=$null; [Management.Automation.Language.Parser]::ParseFile($env:WCU_PS_FILE,[ref]$null,[ref]$e)|Out-Null; Write-Output $e.Count',
      ],
      { windowsHide: true, encoding: 'utf8', env: { ...process.env, WCU_PS_FILE: aclScriptPath } }
    ).trim();
    assert.equal(parseCount, '0', 'scripts/check-extension-storage.ps1 must have 0 PS 5.1 syntax errors');

    const runAclCheck = (targetRoot) => {
      try {
        execFileSync(
          powershell,
          [
            '-NoProfile',
            '-NonInteractive',
            '-WindowStyle',
            'Hidden',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            aclScriptPath,
            '-Root',
            targetRoot,
          ],
          { windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
        );
        return { ok: true, stderr: '' };
      } catch (err) {
        return { ok: false, stderr: String(err.stderr || err.message || '') };
      }
    };

    // 4c. Live NTFS junction AT the root directory itself (pointing to a completely clean private target!)
    const realTarget = path.join(root, 'clean-target');
    const realHost = path.join(realTarget, 'browser-host');
    mkdirSync(realHost, { recursive: true });
    mkdirSync(path.join(realTarget, 'browser-extension'), { recursive: true });
    makePrivateTemp(realTarget);
    writeFileSync(path.join(realHost, 'secret'), 'x'.repeat(32));
    writeFileSync(path.join(realHost, 'browser-host-0123456789ab.exe'), 'fixture');

    // Verify clean target itself PASSES
    const cleanRes = runAclCheck(realTarget);
    assert.equal(cleanRes.ok, true, `Clean private target directory must pass: ${cleanRes.stderr}`);

    // Now create a directory junction at rootJunction -> realTarget
    const rootJunction = path.join(root, 'root-junction');
    symlinkSync(realTarget, rootJunction, 'junction');
    const juncRes = runAclCheck(rootJunction);
    assert.equal(juncRes.ok, false, 'Directory junction at -Root MUST be rejected');
    assert.match(juncRes.stderr, /Reparse point is not allowed on root/i);

    // Trailing slash on junction root must also be rejected
    const juncSlashRes = runAclCheck(rootJunction + '\\');
    assert.equal(juncSlashRes.ok, false, 'Trailing-slash junction at -Root MUST be rejected');
    assert.match(juncSlashRes.stderr, /Reparse point is not allowed on root/i);

    // Dangling junction at root must also be rejected
    const danglingTarget = path.join(root, 'dangling-target');
    const danglingJunction = path.join(root, 'dangling-root-junction');
    mkdirSync(danglingTarget, { recursive: true });
    symlinkSync(danglingTarget, danglingJunction, 'junction');
    await rm(danglingTarget, { recursive: true, force: true });
    const danglingRes = runAclCheck(danglingJunction);
    assert.equal(danglingRes.ok, false, 'Dangling junction at -Root MUST be rejected');
    assert.match(danglingRes.stderr, /Reparse point is not allowed on root/i);

    // Win32 generic mask InheritOnly ACE (0xD0000000L) on root still rejected & includes well-known SID label
    const genericRoot = path.join(root, 'generic-ace-root');
    mkdirSync(genericRoot, { recursive: true });
    makePrivateTemp(genericRoot);
    execFileSync('icacls.exe', [genericRoot, '/grant', '*S-1-1-0:(OI)(CI)(IO)(GR)'], { windowsHide: true });
    const genericRes = runAclCheck(genericRoot);
    assert.equal(genericRes.ok, false, 'InheritOnly GenericRead ACE on root must still be rejected');
    assert.match(genericRes.stderr, /private NTFS/i);
    assert.match(genericRes.stderr, /explicit Allow rule on root for S-1-1-0 \(Everyone\)/i);
    assert.match(genericRes.stderr, /\[WCU-ACL\]/);

    // Issue #180: Orphan / unresolved SID inherited from parent (.dsh) MUST still fail closed,
    // pinpoint the exact SID + [unresolved/orphan SID], and pass after documented .NET Access-only removal.
    const orphanParent = path.join(root, 'orphan-sid-parent');
    const orphanChild = path.join(orphanParent, 'dsh-computer-use-win');
    mkdirSync(orphanChild, { recursive: true });
    makePrivateTemp(orphanParent);
    const orphanSid = 'S-1-5-21-1111111111-2222222222-3333333333-99999';
    const entraSid = 'S-1-12-1-1111111111-2222222222-3333333333-4444444444';
    execFileSync(
      powershell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        [
          '$ErrorActionPreference = "Stop"',
          '$di = [IO.DirectoryInfo]::new($env:WCU_ORPHAN_PARENT)',
          '$sec = $di.GetAccessControl([Security.AccessControl.AccessControlSections]::Access)',
          '$sid = [Security.Principal.SecurityIdentifier]::new($env:WCU_ORPHAN_SID)',
          '$allowRule = [Security.AccessControl.FileSystemAccessRule]::new($sid, "ReadAndExecute", "ContainerInherit,ObjectInherit", "None", "Allow")',
          '$denyRule = [Security.AccessControl.FileSystemAccessRule]::new($sid, "Write", "None", "None", "Deny")',
          '$sec.AddAccessRule($allowRule)',
          '$sec.AddAccessRule($denyRule)',
          '$di.SetAccessControl($sec)',
        ].join('; '),
      ],
      { windowsHide: true, env: { ...process.env, WCU_ORPHAN_PARENT: orphanParent, WCU_ORPHAN_SID: orphanSid } }
    );
    const orphanRes = runAclCheck(orphanChild);
    assert.equal(orphanRes.ok, false, 'Unresolved SID inherited from parent MUST fail closed');
    assert.match(orphanRes.stderr, /inherited Allow rule on root/i);
    assert.ok(orphanRes.stderr.includes(`${orphanSid} [unresolved SID]`), `Expected exact unresolved SID marker, got: ${orphanRes.stderr}`);
    assert.match(orphanRes.stderr, /\[WCU-ACL\]/);

    // Verify makeRedactor redacts machine/domain & Entra account SIDs before sharing while preserving built-ins & [WCU-ACL]
    const redactor = makeRedactor();
    const redactedOrphan = redactor(orphanRes.stderr);
    assert.equal(redactedOrphan.includes(orphanSid), false, 'makeRedactor must redact S-1-5-21-* account SIDs');
    assert.ok(redactedOrphan.includes('<sid> [unresolved SID]'), `Expected redacted <sid> marker, got: ${redactedOrphan}`);
    assert.match(redactedOrphan, /\[WCU-ACL\]/);
    const redactedEntra = redactor(`Check explicit Allow rule on root for ${entraSid} [unresolved SID] and S-1-1-0 (Everyone) / S-1-5-32-545 (BUILTIN\\Users). See README [WCU-ACL].`);
    assert.equal(redactedEntra.includes(entraSid), false, 'makeRedactor must redact S-1-12-1-* Entra SIDs');
    assert.ok(redactedEntra.includes('<sid> [unresolved SID]'));
    assert.ok(redactedEntra.includes('S-1-1-0 (Everyone)'), 'Well-known S-1-1-0 must remain readable');
    assert.ok(redactedEntra.includes('S-1-5-32-545 (BUILTIN\\Users)'), 'Well-known S-1-5-32-545 must remain readable');

    // Exact-match RemoveAccessRuleSpecific removes ONLY the explicit Allow rule and MUST preserve the Deny rule on the same SID
    const remainingDenyCount = execFileSync(
      powershell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        [
          '$ErrorActionPreference = "Stop"',
          '$di = [IO.DirectoryInfo]::new($env:WCU_ORPHAN_PARENT)',
          '$sec = $di.GetAccessControl([Security.AccessControl.AccessControlSections]::Access)',
          '$matches = @($sec.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]) | Where-Object { $_.IdentityReference.Value -eq $env:WCU_ORPHAN_SID -and $_.AccessControlType -eq "Allow" -and $_.FileSystemRights -eq [Security.AccessControl.FileSystemRights]"ReadAndExecute, Synchronize" -and $_.InheritanceFlags -eq [Security.AccessControl.InheritanceFlags]"ContainerInherit, ObjectInherit" -and $_.PropagationFlags -eq [Security.AccessControl.PropagationFlags]"None" })',
          'if ($matches.Count -ne 1) { throw "Expected exactly 1 matching Allow ACE, got $($matches.Count)" }',
          '[void]$sec.RemoveAccessRuleSpecific($matches[0])',
          '$di.SetAccessControl($sec)',
          '$after = $di.GetAccessControl([Security.AccessControl.AccessControlSections]::Access)',
          '@($after.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]) | Where-Object { $_.IdentityReference.Value -eq $env:WCU_ORPHAN_SID -and $_.AccessControlType -eq "Deny" }).Count',
        ].join('\n'),
      ],
      { windowsHide: true, encoding: 'utf8', env: { ...process.env, WCU_ORPHAN_PARENT: orphanParent, WCU_ORPHAN_SID: orphanSid } }
    ).trim();
    assert.equal(remainingDenyCount, '1', 'Exact-match RemoveAccessRuleSpecific MUST preserve the explicit Deny ACE on the same SID');
    const orphanFixedRes = runAclCheck(orphanChild);
    assert.equal(orphanFixedRes.ok, true, `After removing only the explicit Allow ACE, ACL check must pass: ${orphanFixedRes.stderr}`);

    // BUILTIN\Users (S-1-5-32-545) well-known SID reporting
    const usersRoot = path.join(root, 'users-ace-root');
    mkdirSync(usersRoot, { recursive: true });
    makePrivateTemp(usersRoot);
    execFileSync('icacls.exe', [usersRoot, '/grant', '*S-1-5-32-545:(OI)(CI)(RX)'], { windowsHide: true });
    const usersRes = runAclCheck(usersRoot);
    assert.equal(usersRes.ok, false, 'BUILTIN\\Users ACE must be rejected');
    assert.match(usersRes.stderr, /S-1-5-32-545 \(BUILTIN\\Users\)/);

    // Issue #219: check-extension-storage.ps1 must stay zero-csc (no Add-Type -TypeDefinition),
    // never leak third-party local usernames (RID 501 Guest -> [account SID]), and classify
    // public local sandbox group CodexSandboxUsers when present on the host.
    const aclPsText = aclPsRaw.toString('utf8');
    assert.equal(/Add-Type\b[^\r\n]*-TypeDefinition/i.test(aclPsText), false, 'check-extension-storage.ps1 must not invoke Add-Type -TypeDefinition (csc.exe)');
    const guestInfo = execFileSync(
      powershell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        [
          '$cur = [Security.Principal.WindowsIdentity]::GetCurrent()',
          '$domSid = $cur.User.AccountDomainSid',
          '$cur.Dispose()',
          'if ($null -eq $domSid) { exit 0 }',
          '$guestSid = "$($domSid.Value)-501"',
          'try { $nt = ([Security.Principal.SecurityIdentifier]$guestSid).Translate([Security.Principal.NTAccount]).Value } catch { $nt = "" }',
          '@{ sid = $guestSid; nt = $nt } | ConvertTo-Json -Compress',
        ].join('; '),
      ],
      { windowsHide: true, encoding: 'utf8' }
    ).trim();
    if (guestInfo) {
      const { sid: guestSid, nt: guestNt } = JSON.parse(guestInfo);
      if (guestSid && guestNt && guestNt.includes('\\')) {
        const guestName = guestNt.split('\\')[1];
        const guestParent = path.join(root, 'guest-rx-parent');
        const guestChild = path.join(guestParent, 'dsh-computer-use-win');
        mkdirSync(guestChild, { recursive: true });
        makePrivateTemp(guestParent);
        execFileSync('icacls.exe', [guestParent, '/grant', `*${guestSid}:(OI)(CI)(RX)`], { windowsHide: true });
        const guestRes = runAclCheck(guestChild);
        assert.equal(guestRes.ok, false, 'Inherited RX for local account RID 501 must fail closed');
        assert.match(guestRes.stderr, /Check inherited Allow rule on root for S-1-5-21-[0-9-]+-501 \[account SID\] \(ReadAndExecute, Synchronize\)/i);
        assert.equal(guestRes.stderr.includes(guestName), false, 'Third-party local username must never leak into ACL stderr');
      }
    }
    const codexSid = execFileSync(
      powershell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'try { ([Security.Principal.NTAccount]"CodexSandboxUsers").Translate([Security.Principal.SecurityIdentifier]).Value } catch { "" }',
      ],
      { windowsHide: true, encoding: 'utf8' }
    ).trim();
    if (codexSid && /^S-1-5-21-[0-9-]+$/.test(codexSid)) {
      const codexParent = path.join(root, 'codex-rx-parent');
      const codexChild = path.join(codexParent, 'dsh-computer-use-win');
      mkdirSync(codexChild, { recursive: true });
      makePrivateTemp(codexParent);
      execFileSync('icacls.exe', [codexParent, '/grant', `*${codexSid}:(OI)(CI)(RX)`], { windowsHide: true });
      const codexRes = runAclCheck(codexChild);
      assert.equal(codexRes.ok, false, 'Inherited CodexSandboxUsers RX must remain rejected');
      assert.ok(codexRes.stderr.includes(`${codexSid} [local group: CodexSandboxUsers]`), `Expected CodexSandboxUsers local group tag, got: ${codexRes.stderr}`);
      assert.match(codexRes.stderr, /Check inherited Allow rule on root/i);
    }

    // 4d. End-to-end installExtensionHost (localAppData === undefined) exercises check-extension-storage.ps1 -Root path.resolve(paths.base)
    const prevDshHome = process.env.DSH_HOME;
    const prevLocalAppData = process.env.LOCALAPPDATA;
    try {
      const e2eBase = path.join(root, 'e2e-dsh-install');
      const e2ePrivateTarget = path.join(e2eBase, 'private-target');
      const e2eParentJunction = path.join(e2eBase, 'dsh-home-junction');
      const e2eFakeLocal = path.join(e2eBase, 'fake-local');
      mkdirSync(e2ePrivateTarget, { recursive: true });
      mkdirSync(e2eFakeLocal, { recursive: true });
      makePrivateTemp(e2eBase);
      makePrivateTemp(e2ePrivateTarget);
      symlinkSync(e2ePrivateTarget, e2eParentJunction, 'junction');
      process.env.LOCALAPPDATA = e2eFakeLocal;

      // Legitimate DSH_HOME parent junction -> private directory passes installExtensionHost ACL check
      process.env.DSH_HOME = e2eParentJunction;
      const okInstall = await installExtensionHost({ pluginRoot: repoRoot, native: false, browsers: [] });
      assert.equal(existsSync(okInstall.secretFile), true, 'Legitimate private DSH_HOME must pass ACL check and create secret');

      // Shared Everyone-readable plugin data folder is rejected by installExtensionHost ACL check
      const sharedDshHome = path.join(e2eBase, 'shared-dsh-home');
      const sharedPluginDir = path.join(sharedDshHome, 'dsh-computer-use-win');
      mkdirSync(sharedPluginDir, { recursive: true });
      execFileSync('icacls.exe', [sharedPluginDir, '/grant', '*S-1-1-0:(OI)(CI)(RX)'], { windowsHide: true });
      process.env.DSH_HOME = sharedDshHome;
      await assert.rejects(
        installExtensionHost({ pluginRoot: repoRoot, native: false, browsers: [] }),
        /private NTFS/i,
        'Shared DSH_HOME plugin folder must be rejected by installExtensionHost'
      );

      // 4e. [R1 P0-1] Ancestor NTFS junction BEFORE mkdir MUST fail closed without creating subdirectories!
      const ancRealTarget = path.join(e2eBase, 'anc-real-target');
      const ancJunction = path.join(e2eBase, 'anc-junction');
      mkdirSync(ancRealTarget, { recursive: true });
      makePrivateTemp(ancRealTarget);
      symlinkSync(ancRealTarget, ancJunction, 'junction');

      // Direct check-extension-storage.ps1 on path underneath an ancestor junction MUST reject
      const ancNestedExisting = path.join(ancRealTarget, 'nested-root');
      mkdirSync(ancNestedExisting, { recursive: true });
      const ancPsRes = runAclCheck(path.join(ancJunction, 'nested-root'));
      assert.equal(ancPsRes.ok, false, 'check-extension-storage.ps1 MUST reject ancestor NTFS junction');
      assert.match(ancPsRes.stderr, /Reparse point is not allowed on ancestor/i);

      // installExtensionHost with ancestor junction in localAppData MUST reject BEFORE mkdir
      const ancSubThroughJunc = path.join(ancJunction, 'never-created-dir');
      await assert.rejects(
        installExtensionHost({ pluginRoot: repoRoot, localAppData: ancSubThroughJunc, native: false, browsers: [] }),
        err => err.code === 'ELOOP',
        'installExtensionHost MUST fail closed on ancestor NTFS junction BEFORE mkdir'
      );
      assert.equal(
        existsSync(path.join(ancRealTarget, 'never-created-dir')),
        false,
        'installExtensionHost MUST NOT call mkdir through an ancestor junction'
      );

      // installExtensionHost when DSH_HOME\dsh-computer-use-win itself is a junction MUST reject BEFORE mkdir
      const rootJuncHome = path.join(e2eBase, 'root-junc-dsh-home');
      const rootJuncTarget = path.join(e2eBase, 'root-junc-target');
      mkdirSync(rootJuncHome, { recursive: true });
      mkdirSync(rootJuncTarget, { recursive: true });
      makePrivateTemp(rootJuncHome);
      makePrivateTemp(rootJuncTarget);
      symlinkSync(rootJuncTarget, path.join(rootJuncHome, 'dsh-computer-use-win'), 'junction');
      process.env.DSH_HOME = rootJuncHome;
      await assert.rejects(
        installExtensionHost({ pluginRoot: repoRoot, native: false, browsers: [] }),
        err => err.code === 'ELOOP',
        'installExtensionHost MUST reject a live junction at DSH_HOME\\dsh-computer-use-win'
      );
      assert.equal(existsSync(path.join(rootJuncTarget, 'browser-host')), false);

      // installExtensionHost when DSH_HOME is a dangling junction MUST reject BEFORE mkdir
      const danglingDshTarget = path.join(e2eBase, 'dangling-dsh-target');
      const danglingDshHome = path.join(e2eBase, 'dangling-dsh-home');
      mkdirSync(danglingDshTarget, { recursive: true });
      symlinkSync(danglingDshTarget, danglingDshHome, 'junction');
      await rm(danglingDshTarget, { recursive: true, force: true });
      process.env.DSH_HOME = danglingDshHome;
      await assert.rejects(
        installExtensionHost({ pluginRoot: repoRoot, native: false, browsers: [] }),
        err => err.code === 'ELOOP',
        'installExtensionHost MUST reject a dangling ancestor junction at DSH_HOME'
      );

      // 4f. [R1 P0-1] Recursive browser-extension\* & browser-host\* symlink/junction & ACL checks
      const childBase = path.join(e2eBase, 'child-security');
      mkdirSync(childBase, { recursive: true });
      makePrivateTemp(childBase);
      process.env.DSH_HOME = childBase;
      await installExtensionHost({ pluginRoot: repoRoot, native: false, browsers: [] });
      const childDataRoot = path.join(childBase, 'dsh-computer-use-win');
      const childExtDir = path.join(childDataRoot, 'browser-extension');
      const childHostDir = path.join(childDataRoot, 'browser-host');
      assert.equal(runAclCheck(childDataRoot).ok, true, 'Fresh installed tree must pass recursive ACL check');

      const outsideTargetFile = path.join(e2eBase, 'outside-victim.txt');
      writeFileSync(outsideTargetFile, 'DO_NOT_OVERWRITE_VICTIM');
      const outsideTargetDir = path.join(e2eBase, 'outside-dir');
      mkdirSync(outsideTargetDir, { recursive: true });
      makePrivateTemp(outsideTargetDir);

      const createFileSymlinkOrJunction = (targetFile, linkPath) => {
        try {
          symlinkSync(targetFile, linkPath, 'file');
          return 'file';
        } catch (err) {
          if (err?.code === 'EPERM' || err?.code === 'EACCES') {
            symlinkSync(outsideTargetDir, linkPath, 'junction');
            return 'junction';
          }
          throw err;
        }
      };

      // (1) Symlink at browser-extension\sw.js -> rejected by BOTH check-extension-storage.ps1 and installExtensionHost
      const swPath = path.join(childExtDir, 'sw.js');
      const swBackup = readFileSync(swPath);
      await rm(swPath, { force: true });
      createFileSymlinkOrJunction(outsideTargetFile, swPath);
      const swAclRes = runAclCheck(childDataRoot);
      assert.equal(swAclRes.ok, false, 'Symlink at browser-extension\\sw.js MUST be rejected by ACL script');
      assert.match(swAclRes.stderr, /Reparse point is not allowed on browser-extension\\sw\.js/i);
      await assert.rejects(
        installExtensionHost({ pluginRoot: repoRoot, localAppData: childBase, native: false, browsers: [] }),
        err => err.code === 'ELOOP',
        'installExtensionHost MUST reject symlink at browser-extension\\sw.js without following it'
      );
      assert.equal(readFileSync(outsideTargetFile, 'utf8'), 'DO_NOT_OVERWRITE_VICTIM', 'Victim file outside browser-extension must never be modified');
      await rm(swPath, { recursive: true, force: true });
      writeFileSync(swPath, swBackup);

      // (2) Symlink at browser-host\extension-copy.json -> rejected by BOTH check-extension-storage.ps1 and installExtensionHost
      const stampPath = path.join(childHostDir, 'extension-copy.json');
      const stampBackup = readFileSync(stampPath);
      await rm(stampPath, { force: true });
      createFileSymlinkOrJunction(outsideTargetFile, stampPath);
      const stampAclRes = runAclCheck(childDataRoot);
      assert.equal(stampAclRes.ok, false, 'Symlink at browser-host\\extension-copy.json MUST be rejected by ACL script');
      assert.match(stampAclRes.stderr, /Reparse point is not allowed on browser-host\\extension-copy\.json/i);
      await assert.rejects(
        installExtensionHost({ pluginRoot: repoRoot, localAppData: childBase, native: false, browsers: [] }),
        err => err.code === 'ELOOP',
        'installExtensionHost MUST reject symlink at browser-host\\extension-copy.json without following it'
      );
      assert.equal(readFileSync(outsideTargetFile, 'utf8'), 'DO_NOT_OVERWRITE_VICTIM', 'Victim file outside browser-host must never be modified');
      await rm(stampPath, { recursive: true, force: true });
      writeFileSync(stampPath, stampBackup);

      // (3) Subdirectory junction inside browser-extension\icons -> rejected recursively
      const iconsDir = path.join(childExtDir, 'icons');
      const iconsTempMove = path.join(e2eBase, 'icons-saved');
      await rename(iconsDir, iconsTempMove);
      symlinkSync(outsideTargetDir, iconsDir, 'junction');
      const iconsAclRes = runAclCheck(childDataRoot);
      assert.equal(iconsAclRes.ok, false, 'Subdirectory junction at browser-extension\\icons MUST be rejected');
      assert.match(iconsAclRes.stderr, /Reparse point is not allowed on browser-extension\\icons/i);
      await rm(iconsDir, { recursive: true, force: true });
      await rename(iconsTempMove, iconsDir);

      // (4) Broad/non-inherited write & generic ACLs on nested browser-extension\_locales\en\messages.json & browser-host\seen.json
      const nestedLocaleFile = path.join(childExtDir, '_locales', 'en', 'messages.json');
      assert.equal(existsSync(nestedLocaleFile), true);
      execFileSync('icacls.exe', [nestedLocaleFile, '/grant', '*S-1-1-0:(W)'], { windowsHide: true });
      const localeAclRes = runAclCheck(childDataRoot);
      assert.equal(localeAclRes.ok, false, 'Broad write ACL on nested browser-extension\\_locales\\en\\messages.json MUST be rejected');
      assert.match(localeAclRes.stderr, /browser-extension\\_locales\\en\\messages\.json/i);
      execFileSync('icacls.exe', [nestedLocaleFile, '/remove:g', '*S-1-1-0'], { windowsHide: true });

      const seenFile = path.join(childHostDir, 'seen.json');
      writeFileSync(seenFile, '{}\n');
      execFileSync('icacls.exe', [seenFile, '/grant', '*S-1-1-0:(GW)'], { windowsHide: true });
      const seenAclRes = runAclCheck(childDataRoot);
      assert.equal(seenAclRes.ok, false, 'Broad GenericWrite ACL on browser-host\\seen.json MUST be rejected');
      assert.match(seenAclRes.stderr, /browser-host\\seen\.json/i);
      execFileSync('icacls.exe', [seenFile, '/remove:g', '*S-1-1-0'], { windowsHide: true });
      assert.equal(runAclCheck(childDataRoot).ok, true, 'Cleaned tree must pass recursive ACL check again');

      // 4g. [R1 P0-1] Atomic extension-copy.json write via unique same-dir temp file + rename
      const atomicLocal = path.join(e2eBase, 'atomic-stamp-local');
      mkdirSync(atomicLocal, { recursive: true });
      makePrivateTemp(atomicLocal);
      const renameLog = [];
      await installExtensionHost({
        pluginRoot: repoRoot,
        localAppData: atomicLocal,
        native: false,
        browsers: [],
        renameFn: async (src, dest) => {
          renameLog.push({ src, dest });
          return rename(src, dest);
        },
      });
      const expectedStampDest = path.join(atomicLocal, 'dsh-computer-use-win', 'browser-host', 'extension-copy.json');
      const stampRename = renameLog.find(r => path.resolve(r.dest).toLowerCase() === path.resolve(expectedStampDest).toLowerCase());
      assert.ok(stampRename, 'extension-copy.json MUST be written via atomic rename');
      assert.equal(
        path.resolve(path.dirname(stampRename.src)).toLowerCase(),
        path.resolve(path.dirname(stampRename.dest)).toLowerCase(),
        'extension-copy.json temp file MUST be created in the same directory for atomic rename'
      );
      assert.match(path.basename(stampRename.src), /^extension-copy\.json\.\d+\.[0-9a-f]{8}\.tmp$/);
      const hostLeftovers = readdirSync(path.dirname(expectedStampDest)).filter(f => f.endsWith('.tmp'));
      assert.deepEqual(hostLeftovers, [], 'No temp files may remain in browser-host after atomic write');
      const extLeftovers = readdirSync(path.join(atomicLocal, 'dsh-computer-use-win', 'browser-extension')).filter(f => f.endsWith('.tmp'));
      assert.deepEqual(extLeftovers, [], 'No temp files may remain in browser-extension after refreshFolder');

      // Failed atomic rename cleans up temp file and preserves existing extension-copy.json intact
      const prevStampContent = readFileSync(expectedStampDest, 'utf8');
      writeFileSync(expectedStampDest, '{"version":"0.0.0","hash":"stale"}\n');
      await assert.rejects(
        installExtensionHost({
          pluginRoot: repoRoot,
          localAppData: atomicLocal,
          native: false,
          browsers: [],
          retryDelaysMs: [1],
          renameFn: async (src, dest) => {
            if (path.resolve(dest).toLowerCase() === path.resolve(expectedStampDest).toLowerCase()) {
              const err = new Error('Simulated fatal rename failure');
              err.code = 'EXDEV';
              throw err;
            }
            return rename(src, dest);
          },
        }),
        err => err.code === 'EXDEV'
      );
      assert.equal(
        readFileSync(expectedStampDest, 'utf8'),
        '{"version":"0.0.0","hash":"stale"}\n',
        'Pre-existing extension-copy.json must remain intact if atomic rename fails'
      );
      assert.deepEqual(
        readdirSync(path.dirname(expectedStampDest)).filter(f => f.endsWith('.tmp')),
        [],
        'Failed atomic rename must clean up temp file in finally'
      );
      writeFileSync(expectedStampDest, prevStampContent);

      // 4h. [Issue #219 Item 1] scripts/init-extension-storage.ps1 static checks, atomic private creation
      //     under broad-ACL missing intermediate parents, fail-closed on pre-existing broad folders, and
      //     explicit confirmed resetExtensionStorageAcl with controlled-subtree scoping.
      const initAclRaw = await readFile(initAclScriptPath);
      assert.deepEqual([...initAclRaw.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'scripts/init-extension-storage.ps1 must keep UTF-8 BOM');
      const initAclSrc = initAclRaw.toString('utf8');
      assert.equal(/Add-Type\b[^\r\n]*-TypeDefinition/i.test(initAclSrc), false, 'scripts/init-extension-storage.ps1 must have zero Add-Type -TypeDefinition');
      assert.ok(initAclSrc.includes('FileSystemAclExtensions'), 'scripts/init-extension-storage.ps1 must include PowerShell 7 FileSystemAclExtensions branch');
      assert.ok(initAclSrc.includes('[System.IO.Directory]::CreateDirectory($TargetPath, $Security)'), 'scripts/init-extension-storage.ps1 must include PowerShell 5.1 CreateDirectory(path, security) branch');
      assert.ok(initAclSrc.includes('$di.GetAccessControl($Sections)') && initAclSrc.includes('$di.SetAccessControl($dirSec)'), 'scripts/init-extension-storage.ps1 must include PowerShell 5.1 DirectoryInfo ACL branches');
      assert.equal(initAclSrc.includes('win-computer-use'), false, 'scripts/init-extension-storage.ps1 must not allowlist unused win-computer-use\\harnesses leaf paths');
      assert.ok(extInstallSrc.includes('timeout: 45000'), 'resetExtensionStorageAcl must use 45000 ms timeout');
      assert.ok(aclSrc.includes('browser-extension-firefox'), 'scripts/check-extension-storage.ps1 must cover browser-extension-firefox');
      const initParseCount = execFileSync(
        powershell,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '$e=$null; [Management.Automation.Language.Parser]::ParseFile($env:WCU_PS_FILE,[ref]$null,[ref]$e)|Out-Null; Write-Output $e.Count',
        ],
        { windowsHide: true, encoding: 'utf8', env: { ...process.env, WCU_PS_FILE: initAclScriptPath } }
      ).trim();
      assert.equal(initParseCount, '0', 'scripts/init-extension-storage.ps1 must have 0 PS 5.1 syntax errors');

      const inspectDirAcl = (dirPath) => JSON.parse(execFileSync(
        powershell,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          [
            '$ErrorActionPreference = "Stop"',
            '$di = [IO.DirectoryInfo]::new($env:WCU_INSPECT_DIR)',
            '$sec = $di.GetAccessControl([Security.AccessControl.AccessControlSections]::Access)',
            '$rules = @($sec.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { @{ sid = $_.IdentityReference.Value; inherited = [bool]$_.IsInherited; type = $_.AccessControlType.ToString(); rights = $_.FileSystemRights.ToString() } })',
            '@{ protected = [bool]$sec.AreAccessRulesProtected; rules = $rules } | ConvertTo-Json -Depth 4 -Compress',
          ].join('; '),
        ],
        { windowsHide: true, encoding: 'utf8', env: { ...process.env, WCU_INSPECT_DIR: dirPath } }
      ).trim());

      // (1) Broad-ACL parent (BUILTIN\Users inherited Read + CodexSandboxUsers if present) with missing intermediate parents:
      //     installExtensionHost({ createPrivateAcl: true }) atomically creates private leaf & passes check-extension-storage.ps1,
      //     while intermediate parents keep normal inheritance (AreAccessRulesProtected === false) without private DACL.
      const broadRootParent = path.join(e2eBase, 'item1-broad-parent');
      mkdirSync(broadRootParent, { recursive: true });
      makePrivateTemp(broadRootParent);
      execFileSync('icacls.exe', [broadRootParent, '/grant', '*S-1-5-32-545:(OI)(CI)(R)'], { windowsHide: true });
      if (codexSid && /^S-1-5-21-[0-9-]+$/.test(codexSid)) {
        execFileSync('icacls.exe', [broadRootParent, '/grant', `*${codexSid}:(OI)(CI)(RX)`], { windowsHide: true });
      }
      const missingMidDir = path.join(broadRootParent, 'missing-mid');
      const missingDshHome = path.join(missingMidDir, 'dsh-home');
      const createdPrivateLeaf = path.join(missingDshHome, 'dsh-computer-use-win');
      assert.equal(existsSync(missingMidDir), false);
      process.env.DSH_HOME = missingDshHome;
      process.env.LOCALAPPDATA = e2eFakeLocal;
      const privateInitInstall = await installExtensionHost({
        pluginRoot: repoRoot,
        native: false,
        browsers: [],
        createPrivateAcl: true,
      });
      assert.equal(existsSync(createdPrivateLeaf), true, 'Leaf private directory must be created');
      assert.equal(existsSync(privateInitInstall.secretFile), true, 'Secret file must be created inside private leaf');
      assert.equal(runAclCheck(createdPrivateLeaf).ok, true, 'Atomically created private leaf must pass check-extension-storage.ps1');
      const leafAclState = inspectDirAcl(createdPrivateLeaf);
      assert.equal(leafAclState.protected, true, 'Private leaf directory must have protected DACL');
      assert.equal(leafAclState.rules.some(r => r.sid === 'S-1-5-32-545'), false, 'Private leaf must not inherit BUILTIN\\Users');
      if (codexSid && /^S-1-5-21-[0-9-]+$/.test(codexSid)) {
        assert.equal(leafAclState.rules.some(r => r.sid === codexSid), false, 'Private leaf must not inherit CodexSandboxUsers');
      }
      for (const interDir of [missingMidDir, missingDshHome]) {
        const interAcl = inspectDirAcl(interDir);
        assert.equal(interAcl.protected, false, `Intermediate parent ${path.basename(interDir)} must keep normal inheritance`);
        assert.equal(
          interAcl.rules.some(r => r.sid === 'S-1-5-32-545' && r.inherited && r.type === 'Allow'),
          true,
          `Intermediate parent ${path.basename(interDir)} must still inherit BUILTIN\\Users from parent`,
        );
      }

      // (2) Pre-existing broad-permission directory MUST still fail closed even with createPrivateAcl: true (never silent ACL mutation)
      const existingBroadHome = path.join(e2eBase, 'item1-existing-broad');
      const existingBroadLeaf = path.join(existingBroadHome, 'dsh-computer-use-win');
      mkdirSync(existingBroadLeaf, { recursive: true });
      makePrivateTemp(existingBroadHome);
      execFileSync('icacls.exe', [existingBroadHome, '/grant', '*S-1-5-32-545:(OI)(CI)(R)'], { windowsHide: true });
      if (codexSid && /^S-1-5-21-[0-9-]+$/.test(codexSid)) {
        execFileSync('icacls.exe', [existingBroadHome, '/grant', `*${codexSid}:(OI)(CI)(RX)`], { windowsHide: true });
      }
      assert.equal(runAclCheck(existingBroadLeaf).ok, false, 'Pre-existing broad leaf must fail ACL check beforehand');
      process.env.DSH_HOME = existingBroadHome;
      await assert.rejects(
        installExtensionHost({ pluginRoot: repoRoot, native: false, browsers: [], createPrivateAcl: true }),
        /private NTFS/i,
        'Pre-existing broad directory must remain fail-closed even when createPrivateAcl: true',
      );
      const existingAfter = inspectDirAcl(existingBroadLeaf);
      assert.equal(existingAfter.protected, false, 'installExtensionHost must never silently mutate pre-existing directory protection');
      assert.equal(
        existingAfter.rules.some(r => r.sid === 'S-1-5-32-545' && r.inherited && r.type === 'Allow'),
        true,
        'Pre-existing directory inherited BUILTIN\\Users ACE must stay untouched',
      );
      assert.equal(runAclCheck(existingBroadLeaf).ok, false, 'Pre-existing broad directory must still fail ACL check after rejected install');

      // (3) resetExtensionStorageAcl: guardrails + scoped controlled-subtree reset + post-reset installExtensionHost pass
      await assert.rejects(
        resetExtensionStorageAcl({ pluginRoot: repoRoot, localAppData: existingBroadHome }),
        err => err.code === 'WCU_ACL_RESET_CONFIRMATION_REQUIRED',
        'Omitting confirmExplicit must throw WCU_ACL_RESET_CONFIRMATION_REQUIRED',
      );
      await assert.rejects(
        resetExtensionStorageAcl({ pluginRoot: repoRoot, localAppData: existingBroadHome, confirmExplicit: false }),
        err => err.code === 'WCU_ACL_RESET_CONFIRMATION_REQUIRED',
        'confirmExplicit: false must throw WCU_ACL_RESET_CONFIRMATION_REQUIRED',
      );

      // Target root is a junction -> throws ELOOP
      const resetJuncHome = path.join(e2eBase, 'item1-reset-junc-home');
      const resetJuncTarget = path.join(e2eBase, 'item1-reset-junc-target');
      mkdirSync(resetJuncHome, { recursive: true });
      mkdirSync(resetJuncTarget, { recursive: true });
      makePrivateTemp(resetJuncHome);
      makePrivateTemp(resetJuncTarget);
      symlinkSync(resetJuncTarget, path.join(resetJuncHome, 'dsh-computer-use-win'), 'junction');
      await assert.rejects(
        resetExtensionStorageAcl({
          pluginRoot: repoRoot,
          confirmExplicit: true,
          env: { ...process.env, DSH_HOME: resetJuncHome, LOCALAPPDATA: e2eFakeLocal },
        }),
        err => err.code === 'ELOOP',
        'resetExtensionStorageAcl must throw ELOOP when root is a junction (DSH_HOME)',
      );
      await assert.rejects(
        resetExtensionStorageAcl({
          pluginRoot: repoRoot,
          localAppData: resetJuncHome,
          confirmExplicit: true,
        }),
        err => err.code === 'ELOOP',
        'resetExtensionStorageAcl must throw ELOOP when root is a junction (localAppData)',
      );

      // Sensitive directory (LOCALAPPDATA itself, isolated via synthetic env so real LOCALAPPDATA is untouched) -> WCU_ACL_RESET_UNSAFE_PATH
      const syntheticProtectedParent = path.join(e2eBase, 'item1-synthetic-protected');
      const syntheticLocalAppData = path.join(syntheticProtectedParent, 'dsh-computer-use-win');
      mkdirSync(syntheticLocalAppData, { recursive: true });
      makePrivateTemp(syntheticProtectedParent);
      await assert.rejects(
        resetExtensionStorageAcl({
          pluginRoot: repoRoot,
          confirmExplicit: true,
          env: { ...process.env, DSH_HOME: syntheticProtectedParent, LOCALAPPDATA: syntheticLocalAppData },
        }),
        err => err.code === 'WCU_ACL_RESET_UNSAFE_PATH',
        'resetExtensionStorageAcl must refuse LOCALAPPDATA itself with WCU_ACL_RESET_UNSAFE_PATH',
      );
      const psUnsafeRes = spawnSync(
        powershell,
        [
          '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
          '-File', initAclScriptPath, '-Mode', 'ResetExisting', '-ConfirmExplicit', '-Root', syntheticLocalAppData,
        ],
        { windowsHide: true, encoding: 'utf8', env: { ...process.env, LOCALAPPDATA: syntheticLocalAppData } },
      );
      assert.notEqual(psUnsafeRes.status, 0, 'init-extension-storage.ps1 must also reject LOCALAPPDATA itself');
      assert.match(String(psUnsafeRes.stderr || ''), /\[WCU-ACL-UNSAFE-PATH\]/);

      // Red-team P1-2: Temporary Desktop directory must be refused with [WCU-ACL-UNSAFE-PATH] without altering DACL
      const tmpDesktopDir = path.join(e2eBase, 'Desktop');
      mkdirSync(tmpDesktopDir, { recursive: true });
      makePrivateTemp(tmpDesktopDir);
      execFileSync('icacls.exe', [tmpDesktopDir, '/grant', '*S-1-5-32-545:(OI)(CI)(R)'], { windowsHide: true });
      const desktopAclBefore = inspectDirAcl(tmpDesktopDir);
      const psDesktopRes = spawnSync(
        powershell,
        [
          '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
          '-File', initAclScriptPath, '-Mode', 'ResetExisting', '-ConfirmExplicit', '-Root', tmpDesktopDir,
        ],
        { windowsHide: true, encoding: 'utf8', env: { ...process.env, USERPROFILE: e2eBase } },
      );
      assert.notEqual(psDesktopRes.status, 0, 'init-extension-storage.ps1 MUST refuse temporary Desktop directory');
      assert.match(String(psDesktopRes.stderr || ''), /\[WCU-ACL-UNSAFE-PATH\]/);
      assert.deepEqual(inspectDirAcl(tmpDesktopDir), desktopAclBefore, 'Refused Desktop directory DACL must remain completely unchanged');

      // P3-9: Unused win-computer-use\harnesses\<id> path must be rejected with [WCU-ACL-UNSAFE-PATH] (parity with Node)
      const harnessesDir = path.join(e2eBase, 'win-computer-use', 'harnesses', 'codex');
      mkdirSync(harnessesDir, { recursive: true });
      makePrivateTemp(harnessesDir);
      execFileSync('icacls.exe', [harnessesDir, '/grant', '*S-1-5-32-545:(OI)(CI)(R)'], { windowsHide: true });
      const harnessesAclBefore = inspectDirAcl(harnessesDir);
      for (const modeArgs of [
        ['-Mode', 'CreatePrivate', '-Root', path.join(e2eBase, 'win-computer-use', 'harnesses', 'fresh-harness')],
        ['-Mode', 'ResetExisting', '-ConfirmExplicit', '-Root', harnessesDir],
      ]) {
        const psHarnessRes = spawnSync(
          powershell,
          [
            '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
            '-File', initAclScriptPath, ...modeArgs,
          ],
          { windowsHide: true, encoding: 'utf8' },
        );
        assert.notEqual(psHarnessRes.status, 0, `init-extension-storage.ps1 MUST reject win-computer-use\\harnesses path (${modeArgs.join(' ')})`);
        assert.match(String(psHarnessRes.stderr || ''), /\[WCU-ACL-UNSAFE-PATH\]/);
      }
      assert.deepEqual(inspectDirAcl(harnessesDir), harnessesAclBefore, 'Refused win-computer-use\\harnesses directory DACL must remain unchanged');

      // Red-team P1-3: Ancestor junction rejection stderr must NOT leak username or raw drive paths
      const initAncTarget = path.join(e2eBase, 'item1-init-anc-target');
      const initAncJunc = path.join(e2eBase, 'item1-init-anc-junc');
      mkdirSync(initAncTarget, { recursive: true });
      makePrivateTemp(initAncTarget);
      symlinkSync(initAncTarget, initAncJunc, 'junction');
      const psAncRes = spawnSync(
        powershell,
        [
          '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
          '-File', initAclScriptPath, '-Mode', 'CreatePrivate', '-Root', path.join(initAncJunc, 'dsh-computer-use-win'),
        ],
        { windowsHide: true, encoding: 'utf8' },
      );
      assert.notEqual(psAncRes.status, 0, 'init-extension-storage.ps1 MUST reject ancestor junction');
      const psAncStderr = String(psAncRes.stderr || '');
      assert.match(psAncStderr, /Reparse point is not allowed on ancestor \[WCU-ACL-REPARSE-DENIED\]\./);
      assert.equal(/[A-Za-z]:\\/.test(psAncStderr), false, `Ancestor rejection stderr must not leak raw drive path: ${psAncStderr}`);
      assert.equal(psAncStderr.includes('item1-init-anc-junc'), false, `Ancestor rejection stderr must not leak folder names: ${psAncStderr}`);
      const curUsername = os.userInfo().username;
      if (curUsername && curUsername.length >= 3) {
        assert.equal(psAncStderr.toLowerCase().includes(curUsername.toLowerCase()), false, `Ancestor rejection stderr must not leak username: ${psAncStderr}`);
      }

      // Red-team P3: ResetExisting on missing directory must report [WCU-ACL-UNSAFE-PATH] (not [WCU-ACL-REPARSE-DENIED])
      const missingResetRoot = path.join(e2eBase, 'item1-missing-reset-parent', 'dsh-computer-use-win');
      const psMissingRes = spawnSync(
        powershell,
        [
          '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
          '-File', initAclScriptPath, '-Mode', 'ResetExisting', '-ConfirmExplicit', '-Root', missingResetRoot,
        ],
        { windowsHide: true, encoding: 'utf8' },
      );
      assert.notEqual(psMissingRes.status, 0, 'ResetExisting on missing directory must fail');
      assert.match(String(psMissingRes.stderr || ''), /\[WCU-ACL-UNSAFE-PATH\]/);
      assert.doesNotMatch(String(psMissingRes.stderr || ''), /\[WCU-ACL-REPARSE-DENIED\]/);

      // Red-team P1-3: createBrowserExtensionHandler POST setupError must be redacted (zero raw path/username/SID)
      {
        const handler = createBrowserExtensionHandler({
          allowed: () => true,
          stateFile: path.join(e2eBase, 'no-such-state.json'),
          localAppData: e2eFakeLocal,
          browsers: () => [],
          reg: async () => ({ stdout: '' }),
          inWsl: false,
          setup: async () => {
            throw new Error('Blocked on C:\\Users\\SecretBob\\AppData\\Local\\dsh-computer-use-win owned by S-1-5-21-111222333-444555666-777888999-1009 [WCU-ACL].');
          },
        });
        let capturedStatus = 0;
        let capturedBody = '';
        await handler(
          { method: 'POST', url: '/dsh-computer-use-win/api/browser-extension', headers: { 'x-wcu-request': '1', host: '127.0.0.1:8080' }, socket: { remoteAddress: '127.0.0.1' } },
          {
            writeHead(status) { capturedStatus = status; },
            end(chunk) { capturedBody += String(chunk || ''); },
          },
        );
        assert.equal(capturedStatus, 200);
        const parsedSetupResp = JSON.parse(capturedBody);
        assert.ok(typeof parsedSetupResp.setupError === 'string' && parsedSetupResp.setupError.length > 0);
        assert.equal(parsedSetupResp.setupError.includes('SecretBob'), false, `setupError must redact username/path: ${parsedSetupResp.setupError}`);
        assert.equal(parsedSetupResp.setupError.includes('S-1-5-21-111222333'), false, `setupError must redact account SID: ${parsedSetupResp.setupError}`);
      }

      // Red-team P2-5: Child junction inside browser-host must fail BEFORE mutating root ACL (AreAccessRulesProtected unchanged)
      const hostSubJuncParent = path.join(e2eBase, 'item1-host-subjunc-parent');
      const hostSubJuncRoot = path.join(hostSubJuncParent, 'dsh-computer-use-win');
      const hostSubDir = path.join(hostSubJuncRoot, 'browser-host');
      mkdirSync(hostSubDir, { recursive: true });
      makePrivateTemp(hostSubJuncParent);
      execFileSync('icacls.exe', [hostSubJuncParent, '/grant', '*S-1-5-32-545:(OI)(CI)(R)'], { windowsHide: true });
      symlinkSync(outsideTargetDir, path.join(hostSubDir, 'nested-host-link'), 'junction');
      const hostSubRootAclBefore = inspectDirAcl(hostSubJuncRoot);
      assert.equal(hostSubRootAclBefore.protected, false, 'Pre-condition: root must start with AreAccessRulesProtected === false');
      const psHostSubJuncRes = spawnSync(
        powershell,
        [
          '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
          '-File', initAclScriptPath, '-Mode', 'ResetExisting', '-ConfirmExplicit', '-Root', hostSubJuncRoot,
        ],
        { windowsHide: true, encoding: 'utf8' },
      );
      assert.notEqual(psHostSubJuncRes.status, 0, 'ResetExisting must reject child junction inside browser-host');
      assert.match(String(psHostSubJuncRes.stderr || ''), /\[WCU-ACL-REPARSE-DENIED\]/);
      const hostSubRootAclAfter = inspectDirAcl(hostSubJuncRoot);
      assert.equal(hostSubRootAclAfter.protected, false, 'Root AreAccessRulesProtected must NOT be mutated when browser-host preflight rejects a child junction');

      // P2 Hard-link escape defense: browser-host\hl.txt -> external file owned by current user
      // MUST throw ELOOP, leave root AreAccessRulesProtected unchanged, and leave external file SDDL identical!
      const hlOutsideDir = path.join(e2eBase, 'item1-hl-outside');
      const hlOutsideFile = path.join(hlOutsideDir, 'outside-secret.txt');
      mkdirSync(hlOutsideDir, { recursive: true });
      makePrivateTemp(hlOutsideDir);
      writeFileSync(hlOutsideFile, 'OUTSIDE_USER_FILE_DO_NOT_TOUCH\n');
      execFileSync('icacls.exe', [hlOutsideFile, '/grant', '*S-1-1-0:(R)'], { windowsHide: true });
      const readFileSddl = (filePath) => execFileSync(
        powershell,
        [
          '-NoProfile', '-NonInteractive', '-Command',
          '(Get-Acl -LiteralPath $env:WCU_SDDL_FILE).Sddl',
        ],
        { windowsHide: true, encoding: 'utf8', env: { ...process.env, WCU_SDDL_FILE: filePath } },
      ).trim();
      const outsideSddlBefore = readFileSddl(hlOutsideFile);
      assert.ok(outsideSddlBefore.length > 0, 'Pre-condition: outside target file SDDL must be readable');

      const hlHome = path.join(e2eBase, 'item1-hl-home');
      const hlRoot = path.join(hlHome, 'dsh-computer-use-win');
      const hlHostDir = path.join(hlRoot, 'browser-host');
      mkdirSync(hlHostDir, { recursive: true });
      makePrivateTemp(hlHome);
      execFileSync('icacls.exe', [hlHome, '/grant', '*S-1-5-32-545:(OI)(CI)(R)'], { windowsHide: true });
      const hlInHost = path.join(hlHostDir, 'hl.txt');
      linkSync(hlOutsideFile, hlInHost);

      const hlRootAclBefore = inspectDirAcl(hlRoot);
      assert.equal(hlRootAclBefore.protected, false, 'Pre-condition: hard-link test root must start with AreAccessRulesProtected === false');

      await assert.rejects(
        resetExtensionStorageAcl({
          pluginRoot: repoRoot,
          localAppData: hlHome,
          confirmExplicit: true,
        }),
        err => err.code === 'ELOOP',
        'resetExtensionStorageAcl MUST reject hard link inside browser-host with ELOOP',
      );
      const psHlRes = spawnSync(
        powershell,
        [
          '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
          '-File', initAclScriptPath, '-Mode', 'ResetExisting', '-ConfirmExplicit', '-Root', hlRoot,
        ],
        { windowsHide: true, encoding: 'utf8' },
      );
      assert.notEqual(psHlRes.status, 0, 'init-extension-storage.ps1 MUST reject hard link inside managed subtree');
      const psHlStderr = String(psHlRes.stderr || '');
      assert.match(psHlStderr, /Hard link is not allowed inside managed subtree \[WCU-ACL-HARDLINK-DENIED\]\./);
      assert.equal(/[A-Za-z]:\\/.test(psHlStderr), false, `Hard-link rejection stderr must not leak raw drive path: ${psHlStderr}`);
      assert.equal(psHlStderr.includes('hl.txt'), false, `Hard-link rejection stderr must not leak file path/name: ${psHlStderr}`);
      if (curUsername && curUsername.length >= 3) {
        assert.equal(psHlStderr.toLowerCase().includes(curUsername.toLowerCase()), false, `Hard-link rejection stderr must not leak username: ${psHlStderr}`);
      }
      const hlRootAclAfter = inspectDirAcl(hlRoot);
      assert.equal(hlRootAclAfter.protected, false, 'CUWin root AreAccessRulesProtected must NOT change when hard-link preflight rejects');
      const outsideSddlAfter = readFileSddl(hlOutsideFile);
      assert.equal(outsideSddlAfter, outsideSddlBefore, 'External hard-link target file SDDL must remain 100% identical');

      // Child junction inside browser-extension-firefox -> throws ELOOP
      const fxSubJuncHome = path.join(e2eBase, 'item1-fx-subjunc-home');
      const fxSubJuncRoot = path.join(fxSubJuncHome, 'dsh-computer-use-win');
      const fxSubDir = path.join(fxSubJuncRoot, 'browser-extension-firefox');
      mkdirSync(fxSubDir, { recursive: true });
      makePrivateTemp(fxSubJuncHome);
      symlinkSync(outsideTargetDir, path.join(fxSubDir, 'nested-link'), 'junction');
      await assert.rejects(
        resetExtensionStorageAcl({
          pluginRoot: repoRoot,
          localAppData: fxSubJuncHome,
          confirmExplicit: true,
        }),
        err => err.code === 'ELOOP',
        'resetExtensionStorageAcl must throw ELOOP when browser-extension-firefox contains a child junction',
      );

      // Dirty root + dirty controlled subtrees (browser-host / browser-extension / browser-extension-firefox)
      // + unknown sibling directory -> reset succeeds, controlled subtrees pass check-extension-storage.ps1,
      // unknown sibling ACL & parent ACL stay untouched, and subsequent installExtensionHost succeeds.
      const dirtyResetHome = path.join(e2eBase, 'item1-dirty-reset-home');
      const dirtyResetRoot = path.join(dirtyResetHome, 'dsh-computer-use-win');
      const dirtyHostDir = path.join(dirtyResetRoot, 'browser-host');
      const dirtyExtDir = path.join(dirtyResetRoot, 'browser-extension');
      const dirtyFxDir = path.join(dirtyResetRoot, 'browser-extension-firefox');
      const unknownSiblingDir = path.join(dirtyResetRoot, 'custom-user-sibling');
      for (const dir of [dirtyHostDir, dirtyExtDir, dirtyFxDir, unknownSiblingDir]) {
        mkdirSync(dir, { recursive: true });
      }
      writeFileSync(path.join(dirtyHostDir, 'stale-host.txt'), 'host\n');
      writeFileSync(path.join(dirtyExtDir, 'stale-ext.txt'), 'ext\n');
      writeFileSync(path.join(dirtyFxDir, 'stale-fx.txt'), 'fx\n');
      writeFileSync(path.join(unknownSiblingDir, 'keep.txt'), 'sibling\n');

      makePrivateTemp(dirtyResetHome);
      execFileSync('icacls.exe', [dirtyResetHome, '/grant', '*S-1-5-32-545:(OI)(CI)(R)'], { windowsHide: true });
      if (codexSid && /^S-1-5-21-[0-9-]+$/.test(codexSid)) {
        execFileSync('icacls.exe', [dirtyResetHome, '/grant', `*${codexSid}:(OI)(CI)(RX)`], { windowsHide: true });
      }
      for (const dirtyTarget of [
        dirtyResetRoot,
        dirtyHostDir,
        path.join(dirtyHostDir, 'stale-host.txt'),
        dirtyExtDir,
        path.join(dirtyExtDir, 'stale-ext.txt'),
        dirtyFxDir,
        path.join(dirtyFxDir, 'stale-fx.txt'),
      ]) {
        execFileSync('icacls.exe', [dirtyTarget, '/grant', '*S-1-1-0:(RX)'], { windowsHide: true });
      }
      // Give unknown sibling directory a distinct protected + explicit Everyone Read ACL so we can prove it is never touched
      execFileSync('icacls.exe', [unknownSiblingDir, '/inheritance:d'], { windowsHide: true });
      execFileSync('icacls.exe', [unknownSiblingDir, '/grant', '*S-1-1-0:(OI)(CI)(R)'], { windowsHide: true });
      const siblingAclBefore = inspectDirAcl(unknownSiblingDir);
      const parentAclBefore = inspectDirAcl(dirtyResetHome);

      assert.equal(runAclCheck(dirtyResetRoot).ok, false, 'Dirty root & controlled subtrees must fail ACL check before reset');
      process.env.DSH_HOME = dirtyResetHome;
      process.env.LOCALAPPDATA = e2eFakeLocal;
      const resetRes = await resetExtensionStorageAcl({ pluginRoot: repoRoot, confirmExplicit: true });
      assert.equal(resetRes.ok, true);
      assert.equal(resetRes.reset, true);
      assert.equal(runAclCheck(dirtyResetRoot).ok, true, 'All controlled subtrees must pass check-extension-storage.ps1 after confirmed reset');

      const siblingAclAfter = inspectDirAcl(unknownSiblingDir);
      assert.deepEqual(siblingAclAfter, siblingAclBefore, 'Unknown sibling subdirectory ACL must remain completely untouched');
      const parentAclAfter = inspectDirAcl(dirtyResetHome);
      assert.deepEqual(parentAclAfter, parentAclBefore, 'Parent directory ACL must remain completely untouched');

      const postResetInstall = await installExtensionHost({ pluginRoot: repoRoot, native: false, browsers: [] });
      assert.equal(existsSync(postResetInstall.secretFile), true, 'installExtensionHost must pass immediately after confirmed reset');
      assert.equal(runAclCheck(dirtyResetRoot).ok, true, 'Post-install tree must remain clean under check-extension-storage.ps1');
    } finally {
      if (prevDshHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevDshHome;
      if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prevLocalAppData;
    }

    summary.rootReparsePointAndAclVerified = true;
    summary.r1P01AncestorJunctionRecursiveAclAtomicStampVerified = true;
    summary.issue219PrivateInitAndResetVerified = true;
  }

  console.log(JSON.stringify({ passed: true, suite: 'v7-iter4-w05-native-acl', ...summary }));
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
