// Wave 8 (W8) UIA Ultra Upgrade Contract Suite:
// - UTF-8 with BOM & PowerShell 5.1 AST zero-error & precompiled manifest integrity
// - A1: compact CacheRequest 4 state properties + Convert-ElementInfo GetCachedPropertyValue + password fail-closed + nativeDialog.controls
// - B6-P0: set_value 40ms read-only recheck + strict commit gate (0 Enter/Tab when unverified/mismatch/no-readback/focus-drift)
// - B5: Complete-BorrowedInput modal owner-disabled fast break + _wcuHasExpectEffect 150ms cap (no GetQueueStatus)
// - B6/C7: MSPaintApp hardcode removal + windowObservation.title + batch_window_probe / check_hwnds / probe_inprocess_dialog
// - C7: Add-ActionMicroProbe (closedPopups, stateAfter, inProcessOverlayOpened, textOrCaretChanged, clipboardSeqChanged)
//       + drag micro-probe & ROI diff + Select-TargetWindow post-launch short retry & CJK/EN alias ranking with ambiguity fail-closed
// Runs fully headless without touching live desktop input.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const uiaPath = path.join(repoRoot, 'scripts', 'windows-uia.ps1');
const manifestPath = path.join(repoRoot, 'scripts', 'native', 'manifest.json');
const powershell = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';

const summary = {};

// ============================================================================
// 1. UTF-8 with BOM, Static Redlines, and Native Manifest Integrity
// ============================================================================
{
  const raw = readFileSync(uiaPath);
  assert.deepEqual(
    [...raw.subarray(0, 3)],
    [0xef, 0xbb, 0xbf],
    'scripts/windows-uia.ps1 must keep UTF-8 with BOM (EF BB BF) for Windows PowerShell 5.1',
  );
  const src = new TextDecoder('utf-8', { fatal: true }).decode(raw);

  // MSPaintApp hardcoded skips removed completely
  assert.doesNotMatch(src, /MSPaintApp/, 'All MSPaintApp hardcoded skips must be removed');
  // Codex ruling: never use GetQueueStatus
  assert.doesNotMatch(src, /\bGetQueueStatus\b/, 'GetQueueStatus must NOT be used (Codex architectural ruling)');
  // Iteration 1 Group 1: dead-code Is-ModernXamlWindow replaced by Test-IsXamlOrWinUiWindow
  assert.doesNotMatch(src, /\bIs-ModernXamlWindow\b/, 'Dead-code Is-ModernXamlWindow must be completely replaced by Test-IsXamlOrWinUiWindow');

  // Drag branch hooks micro-probe & lightweight ROI diff
  const dragStart = src.indexOf('"drag" {');
  const dragEnd = src.indexOf('"scroll" {', dragStart);
  assert.ok(dragStart > 0 && dragEnd > dragStart, 'drag branch must exist');
  const dragBody = src.slice(dragStart, dragEnd);
  assert.match(dragBody, /Capture-ActionBaseline/);
  assert.match(dragBody, /Add-ActionMicroProbe/);
  assert.match(dragBody, /Capture-DragRoiSample/);
  assert.match(dragBody, /Compare-DragRoiSamples/);
  assert.match(dragBody, /\$result\['actionDiff'\]/);

  // New read-only actions exist in switch and nativeOnlyActions
  assert.match(src, /"batch_window_probe"\s*\{/);
  assert.match(src, /"check_hwnds"\s*\{/);
  assert.match(src, /"probe_inprocess_dialog"\s*\{/);
  assert.match(src, /\$nativeOnlyActions\s*=.*'batch_window_probe'.*'check_hwnds'/);

  summary.bomAndStaticRedlines = true;
}

// ============================================================================
// 2. Headless PowerShell 5.1 AST + Isolated Behavioral Contract Harness
// ============================================================================
const scratch = mkdtempSync(path.join(os.tmpdir(), 'wcu-w8-uia-ultra-'));
try {
  const harnessPath = path.join(scratch, 'w8-uia-ultra-harness.ps1');
  const controlDir = path.join(scratch, 'control');

  const psHarness = String.raw`
param(
  [string]$UiaPath,
  [string]$ManifestPath,
  [string]$ControlDir
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
[void][IO.Directory]::CreateDirectory($ControlDir)

$uiaSource = [IO.File]::ReadAllText($UiaPath, [Text.Encoding]::UTF8)
$tokens = $null; $parseErrors = $null
$uiaAst = [System.Management.Automation.Language.Parser]::ParseInput($uiaSource, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count -gt 0) {
  $msgs = ($parseErrors | ForEach-Object { "L$($_.Extent.StartLineNumber): $($_.Message)" }) -join '; '
  throw "windows-uia.ps1 PS 5.1 AST errors: $msgs"
}

# Verify WcuCs sourceHash still matches precompiled scripts/native/manifest.json
$manifestOk = $true
if ([IO.File]::Exists($ManifestPath)) {
  $manifest = [IO.File]::ReadAllText($ManifestPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
  $assign = $uiaAst.Find({ param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] -and $n.Left.VariablePath.UserPath -eq 'script:WcuCs' }, $true)
  $wcuCsText = ([string]$assign.Right.Expression.Value).Replace(([string][char]13 + [char]10), [string][char]10).Replace([string][char]13, [string][char]10)
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    $actualHash = ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($wcuCsText))).Replace('-', '').Substring(0, 16)).ToLowerInvariant()
  } finally { $sha.Dispose() }
  if ($manifest.helpers.native.sourceHash -cne $actualHash) {
    throw "WcuCs sourceHash drifted from precompiled manifest! manifest=$($manifest.helpers.native.sourceHash) actual=$actualHash"
  }
}

# Build rich deterministic UIA + Win32 Fixture (NO live desktop input)
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Text;

namespace W8Fix {
  public struct Rect {
    public double X, Y, Width, Height;
    public bool IsEmpty { get { return Width <= 0 || Height <= 0; } }
  }
}

namespace W8Fix.Automation {
  public class AutomationProperty {
    public string Name;
    public AutomationProperty(string n) { Name = n; }
  }
  public class AutomationPattern {
    public string Name;
    public AutomationPattern(string n) { Name = n; }
  }
  public enum TreeScope { Element = 1, Children = 2, Descendants = 4, Subtree = 7 }
  public enum AutomationElementMode { Full, None }
  public enum ToggleState { Off = 0, On = 1, Indeterminate = 2 }
  public enum ExpandCollapseState { Collapsed = 0, Expanded = 1, PartiallyExpanded = 2, LeafNode = 3 }

  public class Condition { public static Condition TrueCondition = new Condition(); }
  public class Automation {
    public static Condition RawViewCondition = new Condition();
    public static Condition ControlViewCondition = new Condition();
    public static Condition ContentViewCondition = new Condition();
    public static bool Compare(AutomationElement a, AutomationElement b) {
      if (a == null || b == null) return false;
      return object.ReferenceEquals(a, b) || a.Key == b.Key;
    }
  }
  public class PropertyCondition : Condition { public PropertyCondition(AutomationProperty p, object v) {} }
  public class AndCondition : Condition { public AndCondition(Condition a, Condition b) {} }

  public class ControlType {
    public string ProgrammaticName;
    public ControlType(string name = "ControlType.Button") { ProgrammaticName = name; }
    public static ControlType Edit = new ControlType("ControlType.Edit");
  }

  public class CacheRequest {
    public TreeScope TreeScope;
    public Condition TreeFilter;
    public AutomationElementMode AutomationElementMode;
    public List<string> Properties = new List<string>();
    public List<string> Patterns = new List<string>();
    public void Add(AutomationProperty p) { if (p != null) Properties.Add(p.Name); }
    public void Add(AutomationPattern p) { if (p != null) Patterns.Add(p.Name); }
  }

  public class WindowPattern {
    public static AutomationPattern Pattern = new AutomationPattern("Window");
    public static AutomationProperty IsModalProperty = new AutomationProperty("Window.IsModal");
    public class Info { public bool IsModal = false; }
    public Info Current = new Info();
    public Info Cached = new Info();
  }
  public class InvokePattern { public static AutomationPattern Pattern = new AutomationPattern("Invoke"); }
  public class ScrollItemPattern { public static AutomationPattern Pattern = new AutomationPattern("ScrollItem"); }
  public class RangeValuePattern {
    public static AutomationPattern Pattern = new AutomationPattern("RangeValue");
    public static AutomationProperty ValueProperty = new AutomationProperty("RangeValue.Value");
    public static AutomationProperty MinimumProperty = new AutomationProperty("RangeValue.Minimum");
    public static AutomationProperty MaximumProperty = new AutomationProperty("RangeValue.Maximum");
    public static AutomationProperty SmallChangeProperty = new AutomationProperty("RangeValue.SmallChange");
    public static AutomationProperty LargeChangeProperty = new AutomationProperty("RangeValue.LargeChange");
    public static AutomationProperty IsReadOnlyProperty = new AutomationProperty("RangeValue.IsReadOnly");
  }
  public class ValuePattern {
    public static AutomationPattern Pattern = new AutomationPattern("Value");
    public static AutomationProperty ValueProperty = new AutomationProperty("Value.Value");
    public static AutomationProperty IsReadOnlyProperty = new AutomationProperty("Value.IsReadOnly");
    public class Info { public string Value = ""; public bool IsReadOnly = false; }
    public Info Cached = new Info();
    public Info Current = new Info();
  }
  public class TogglePattern {
    public static AutomationPattern Pattern = new AutomationPattern("Toggle");
    public static AutomationProperty ToggleStateProperty = new AutomationProperty("Toggle.ToggleState");
    public class Info { public ToggleState ToggleState = ToggleState.Off; }
    public Info Cached = new Info();
    public Info Current = new Info();
  }
  public class SelectionItemPattern {
    public static AutomationPattern Pattern = new AutomationPattern("SelectionItem");
    public static AutomationProperty IsSelectedProperty = new AutomationProperty("SelectionItem.IsSelected");
    public class Info { public bool IsSelected = false; public AutomationElement SelectionContainer = null; }
    public Info Cached = new Info();
    public Info Current = new Info();
  }
  public class ExpandCollapsePattern {
    public static AutomationPattern Pattern = new AutomationPattern("ExpandCollapse");
    public static AutomationProperty ExpandCollapseStateProperty = new AutomationProperty("ExpandCollapse.ExpandCollapseState");
    public class Info { public ExpandCollapseState ExpandCollapseState = ExpandCollapseState.Collapsed; }
    public Info Cached = new Info();
    public Info Current = new Info();
  }
  public class SelectionPattern {
    public static AutomationPattern Pattern = new AutomationPattern("Selection");
    public class Info {
      public AutomationElement[] Items = new AutomationElement[0];
      public AutomationElement[] GetSelection() { return Items; }
    }
    public Info Current = new Info();
  }

  public class AutomationElement {
    public static readonly object NotSupported = new object();
    public static AutomationElement RootElement = new AutomationElement(0) { NameVal = "DesktopRoot" };
    public static AutomationElement FocusedElement = null;
    public static Dictionary<long, AutomationElement> Handles = new Dictionary<long, AutomationElement>();

    public static AutomationProperty NameProperty = new AutomationProperty("Name");
    public static AutomationProperty AutomationIdProperty = new AutomationProperty("AutomationId");
    public static AutomationProperty ClassNameProperty = new AutomationProperty("ClassName");
    public static AutomationProperty ControlTypeProperty = new AutomationProperty("ControlType");
    public static AutomationProperty BoundingRectangleProperty = new AutomationProperty("BoundingRectangle");
    public static AutomationProperty IsEnabledProperty = new AutomationProperty("IsEnabled");
    public static AutomationProperty IsOffscreenProperty = new AutomationProperty("IsOffscreen");
    public static AutomationProperty HasKeyboardFocusProperty = new AutomationProperty("HasKeyboardFocus");
    public static AutomationProperty ProcessIdProperty = new AutomationProperty("ProcessId");
    public static AutomationProperty NativeWindowHandleProperty = new AutomationProperty("NativeWindowHandle");
    public static AutomationProperty RuntimeIdProperty = new AutomationProperty("RuntimeId");
    public static AutomationProperty LocalizedControlTypeProperty = new AutomationProperty("LocalizedControlType");
    public static AutomationProperty FrameworkIdProperty = new AutomationProperty("FrameworkId");
    public static AutomationProperty IsPasswordProperty = new AutomationProperty("IsPassword");
    public static AutomationProperty AcceleratorKeyProperty = new AutomationProperty("AcceleratorKey");
    public static AutomationProperty AccessKeyProperty = new AutomationProperty("AccessKey");
    public static AutomationProperty HelpTextProperty = new AutomationProperty("HelpText");
    public static AutomationProperty ItemStatusProperty = new AutomationProperty("ItemStatus");

    public class Info {
      public AutomationElement Owner;
      public string Name = "Node";
      public string AutomationId = "";
      public string ClassName = "";
      public string LocalizedControlType = "";
      public string FrameworkId = "Win32";
      public string AcceleratorKey = "";
      public string AccessKey = "";
      public string HelpText = "";
      public string ItemStatus = "";
      public ControlType ControlType = new ControlType("ControlType.Edit");
      public int ProcessId = 1000;
      public int NativeWindowHandle = 0;
      public bool IsEnabled = true;
      public bool IsOffscreen = false;
      public bool HasKeyboardFocus = false;
      public bool ThrowIsPassword = false;
      private bool _isPassword = false;
      public bool IsPassword {
        get { if (ThrowIsPassword) throw new Exception("IsPassword unavailable"); return _isPassword; }
        set { _isPassword = value; }
      }
      public W8Fix.Rect BoundingRectangle = new W8Fix.Rect { X = 10, Y = 10, Width = 120, Height = 28 };
    }

    public int Key;
    public string NameVal { get { return Cached.Name; } set { Cached.Name = value; } }
    public Info Cached = new Info();
    public Info Current { get { return Cached; } }
    public AutomationElement Parent;
    public List<AutomationElement> Children = new List<AutomationElement>();
    public CacheRequest LastRequest;
    public Dictionary<string, object> CachedProps = new Dictionary<string, object>();
    public List<string> CachedPropReads = new List<string>();
    public Queue<string> ValueReadQueue = new Queue<string>();
    public Queue<ToggleState> ToggleReadQueue = new Queue<ToggleState>();
    public Queue<ExpandCollapseState> ExpandReadQueue = new Queue<ExpandCollapseState>();
    public bool HasValuePattern = false;
    public string ValuePatternText = null;
    public TogglePattern TogglePat = null;
    public SelectionItemPattern SelectionItemPat = null;
    public ExpandCollapsePattern ExpandCollapsePat = null;
    public SelectionPattern SelectionPat = null;
    public WindowPattern WindowPat = null;
    public int SetFocusCalls = 0;
    public bool FocusSucceeds = true;

    public AutomationElement(int key = 1) { Key = key; Cached.Owner = this; }
    public void AddChild(AutomationElement child) { child.Parent = this; Children.Add(child); }
    public int[] GetRuntimeId() { return new[] { 99, Key }; }
    public void SetFocus() { SetFocusCalls++; Cached.HasKeyboardFocus = FocusSucceeds; }
    public AutomationElement GetUpdatedCache(CacheRequest req) { LastRequest = req; return this; }
    public object GetCachedPropertyValue(AutomationProperty prop) {
      if (prop.Name == "RuntimeId") return GetRuntimeId();
      object v; return CachedProps.TryGetValue(prop.Name, out v) ? v : NotSupported;
    }
    public object GetCachedPropertyValue(AutomationProperty prop, bool ignoreDefaultValue) {
      CachedPropReads.Add(prop.Name);
      if (prop.Name == "RuntimeId") return GetRuntimeId();
      if (prop.Name == "Toggle.ToggleState" && ToggleReadQueue.Count > 0) return ToggleReadQueue.Dequeue();
      if (prop.Name == "ExpandCollapse.ExpandCollapseState" && ExpandReadQueue.Count > 0) return ExpandReadQueue.Dequeue();
      object v;
      if (CachedProps.TryGetValue(prop.Name, out v)) return v;
      return NotSupported;
    }
    public bool TryGetCurrentPattern(AutomationPattern p, out object pat) {
      if (p.Name == "Value" && HasValuePattern) {
        var vp = new ValuePattern();
        vp.Current.Value = ValueReadQueue.Count > 0 ? ValueReadQueue.Dequeue() : ValuePatternText;
        vp.Cached.Value = vp.Current.Value;
        pat = vp;
        return true;
      }
      if (p.Name == "Toggle" && TogglePat != null) { pat = TogglePat; return true; }
      if (p.Name == "SelectionItem" && SelectionItemPat != null) { pat = SelectionItemPat; return true; }
      if (p.Name == "ExpandCollapse" && ExpandCollapsePat != null) { pat = ExpandCollapsePat; return true; }
      if (p.Name == "Selection" && SelectionPat != null) { pat = SelectionPat; return true; }
      if (p.Name == "Window" && WindowPat != null) { pat = WindowPat; return true; }
      pat = null;
      return false;
    }
    public object GetCachedPattern(AutomationPattern p) {
      object pat;
      if (TryGetCurrentPattern(p, out pat)) return pat;
      return null;
    }
    public static AutomationElement FromHandle(IntPtr h) {
      AutomationElement el;
      return Handles.TryGetValue(h.ToInt64(), out el) ? el : null;
    }
  }

  public class TreeWalker {
    public static TreeWalker RawViewWalker = new TreeWalker();
    public static TreeWalker ControlViewWalker = new TreeWalker();
    public AutomationElement GetParent(AutomationElement e) { return e == null ? null : e.Parent; }
    public AutomationElement GetParent(AutomationElement e, CacheRequest c) { return e == null ? null : (e.Parent == null ? null : e.Parent.GetUpdatedCache(c)); }
    public AutomationElement GetFirstChild(AutomationElement e) { return (e == null || e.Children.Count == 0) ? null : e.Children[0]; }
    public AutomationElement GetFirstChild(AutomationElement e, CacheRequest c) { return (e == null || e.Children.Count == 0) ? null : e.Children[0].GetUpdatedCache(c); }
    public AutomationElement GetNextSibling(AutomationElement e) {
      if (e == null || e.Parent == null) return null;
      int idx = e.Parent.Children.IndexOf(e);
      return (idx >= 0 && idx + 1 < e.Parent.Children.Count) ? e.Parent.Children[idx + 1] : null;
    }
    public AutomationElement GetNextSibling(AutomationElement e, CacheRequest c) {
      var nxt = GetNextSibling(e);
      return nxt == null ? null : nxt.GetUpdatedCache(c);
    }
  }
}

public static class WindowsComputerUseNative {
  public struct POINT { public int x, y; }
  public struct RECT { public int left, top, right, bottom; }
  public sealed class WinRec {
    public long Hwnd;
    public uint Pid;
    public string Title = "";
    public string ClassName = "";
    public bool Visible = true;
    public bool Enabled = true;
    public bool Iconic = false;
    public int Cloaked = 0;
    public long Owner = 0;
    public RECT Rect = new RECT { left = 10, top = 10, right = 810, bottom = 610 };
  }
  public sealed class DialogInspection {
    public string Kind;
    public long OwnerHwnd;
    public bool BlocksOwner;
    public long FileNameEditHwnd;
    public long ConfirmButtonHwnd;
    public long CancelButtonHwnd;
    public long YesButtonHwnd;
    public long NoButtonHwnd;
    public long FileTypeComboHwnd;
    public long AddressToolbarHwnd;
  }
  public sealed class ProcessIdentity { public bool Gone, TokenAccessDenied; public string ImagePath = @"C:\fixture\app.exe"; public uint? Integrity = 8192; }

  public const uint WM_CLOSE = 0x0010;
  public static Dictionary<long, WinRec> Wins = new Dictionary<long, WinRec>();
  public static Dictionary<long, DialogInspection> Dialogs = new Dictionary<long, DialogInspection>();
  public static Dictionary<long, string> ComboTexts = new Dictionary<long, string>();
  public static Dictionary<long, uint> UwpCorePids = new Dictionary<long, uint>();
  public static Dictionary<uint, List<long>> PopupsByPid = new Dictionary<uint, List<long>>();
  public static Dictionary<long, long> RootOf = new Dictionary<long, long>();
  public static HashSet<long> ZeroAlphaHwnds = new HashSet<long>();
  public static Dictionary<long, int> ExStyles = new Dictionary<long, int>();
  public static Dictionary<long, int> Styles = new Dictionary<long, int>();
  public static int TopLevelPolls = 0;
  public static Action<int> OnTopLevelPoll = null;
  public static long Front = 0;
  public static int GiveCalls = 0;
  public static List<long> Popups = new List<long>();
  public static List<string> SentChords = new List<string>();
  public static bool PaintSignal = true;
  public static bool AlwaysPaintPending = false;
  public static int PaintPolls = 0;
  public static int ReadInputProcessCalls = 0;
  public static int ProbeWindowStatusCalls = 0;
  public static long FocusedEditHwnd = 0;
  public static Queue<long> FocusedEditQueue = new Queue<long>();
  public static int EditTextLength = 0;
  public static int[] EditSelection = new int[] { 0, 0 };
  public static uint ClipboardSeq = 100;

  public static void Reset() {
    Wins.Clear(); Dialogs.Clear(); ComboTexts.Clear(); UwpCorePids.Clear(); PopupsByPid.Clear(); RootOf.Clear();
    ZeroAlphaHwnds.Clear(); ExStyles.Clear(); Styles.Clear(); Popups.Clear(); SentChords.Clear(); FocusedEditQueue.Clear();
    Front = 0; GiveCalls = 0; PaintSignal = true; AlwaysPaintPending = false; PaintPolls = 0;
    ReadInputProcessCalls = 0; ProbeWindowStatusCalls = 0; TopLevelPolls = 0; OnTopLevelPoll = null;
    FocusedEditHwnd = 0; EditTextLength = 0; EditSelection = new int[] { 0, 0 };
    ClipboardSeq = 100;
  }
  public static uint StartBackgroundProgram(string exe, string args, string dir) {
    if (OnLaunchCallback != null) OnLaunchCallback();
    return 1700u;
  }
  public static Action OnLaunchCallback = null;
  public static uint FindUwpCoreWindowPid(IntPtr h) { uint p; return UwpCorePids.TryGetValue(h.ToInt64(), out p) ? p : 0u; }
  public static bool PostMessageW(IntPtr h, uint msg, IntPtr w, IntPtr l) { return true; }
  public static uint GetClipboardSequenceNumber() { return ClipboardSeq; }
  public static ProcessIdentity ReadInputProcess(uint pid, bool checkImage) { ReadInputProcessCalls++; return new ProcessIdentity(); }
  public static uint? ReadCurrentIntegrity() { return 8192; }
  public static bool IsInputDesktopAvailable() { return true; }
  public static bool IsWindow(IntPtr h) { return Wins.ContainsKey(h.ToInt64()); }
  public static bool IsWindowVisible(IntPtr h) { WinRec w; return Wins.TryGetValue(h.ToInt64(), out w) && w.Visible; }
  public static bool IsWindowEnabled(IntPtr h) { WinRec w; return Wins.TryGetValue(h.ToInt64(), out w) && w.Enabled; }
  public static bool IsIconic(IntPtr h) { WinRec w; return Wins.TryGetValue(h.ToInt64(), out w) && w.Iconic; }
  public static int GetWindowCloakState(IntPtr h) { WinRec w; return Wins.TryGetValue(h.ToInt64(), out w) ? w.Cloaked : 0; }
  public static bool IsZeroAlphaLayered(IntPtr h) { return ZeroAlphaHwnds.Contains(h.ToInt64()); }
  public static int GetWindowLong(IntPtr h, int idx) {
    int v;
    if (idx == -20 && ExStyles.TryGetValue(h.ToInt64(), out v)) return v;
    if (idx == -16 && Styles.TryGetValue(h.ToInt64(), out v)) return v;
    return 0;
  }
  public static IntPtr GetForegroundWindow() { return new IntPtr(Front); }
  public static IntPtr GetAncestor(IntPtr h, uint flags) { long r; return RootOf.TryGetValue(h.ToInt64(), out r) ? new IntPtr(r) : h; }
  public static IntPtr GetWindow(IntPtr h, uint cmd) { WinRec w; return (cmd == 4 && Wins.TryGetValue(h.ToInt64(), out w)) ? new IntPtr(w.Owner) : IntPtr.Zero; }
  public static IntPtr GetLastActivePopup(IntPtr h) {
    foreach (var kv in Wins) { if (kv.Value.Owner == h.ToInt64() && kv.Value.Visible && kv.Value.Enabled) return new IntPtr(kv.Key); }
    return h;
  }
  public static IntPtr FindModalBlocker(IntPtr h) {
    WinRec tw;
    if (!Wins.TryGetValue(h.ToInt64(), out tw) || tw.Enabled) return IntPtr.Zero;
    foreach (var kv in Wins) { if (kv.Value.Owner == h.ToInt64() && kv.Value.Visible && kv.Value.Enabled) return new IntPtr(kv.Key); }
    return IntPtr.Zero;
  }
  public static uint GetWindowThreadProcessId(IntPtr h, out uint pid) {
    WinRec w;
    if (Wins.TryGetValue(h.ToInt64(), out w)) { pid = w.Pid; return 1; }
    pid = 0; return 0;
  }
  public static int GetWindowText(IntPtr h, StringBuilder sb, int cap) {
    WinRec w; if (!Wins.TryGetValue(h.ToInt64(), out w) || string.IsNullOrEmpty(w.Title)) return 0;
    sb.Append(w.Title); return w.Title.Length;
  }
  public static int GetClassName(IntPtr h, StringBuilder sb, int cap) {
    WinRec w; if (!Wins.TryGetValue(h.ToInt64(), out w) || string.IsNullOrEmpty(w.ClassName)) return 0;
    sb.Append(w.ClassName); return w.ClassName.Length;
  }
  public static bool GetWindowRect(IntPtr h, out RECT r) {
    WinRec w;
    if (Wins.TryGetValue(h.ToInt64(), out w)) { r = w.Rect; return true; }
    r = new RECT(); return false;
  }
  public static IntPtr[] TopLevelWindows() {
    TopLevelPolls++;
    if (OnTopLevelPoll != null) OnTopLevelPoll(TopLevelPolls);
    var list = new List<IntPtr>();
    foreach (var k in Wins.Keys) list.Add(new IntPtr(k));
    return list.ToArray();
  }
  public static long[] VisiblePopups(uint pid) {
    List<long> byPid;
    if (PopupsByPid.TryGetValue(pid, out byPid)) return byPid.ToArray();
    return Popups.ToArray();
  }
  public static bool InMenuMode(IntPtr h) { return false; }
  public static bool GetCursorPos(ref POINT p) { p.x = 100; p.y = 100; return true; }
  public static bool SetCursorPos(int x, int y) { return true; }
  public static bool GiveForeground(IntPtr h) { GiveCalls++; Front = h.ToInt64(); return true; }
  public static bool RequestPaint(IntPtr h) { return PaintSignal; }
  public static bool PaintPending(IntPtr h) { PaintPolls++; return AlwaysPaintPending; }
  public static bool SendKeyChord(string[] keys) { SentChords.Add(string.Join("+", keys)); return true; }
  public static string ProbeWindowStatus(IntPtr h, uint ms) { ProbeWindowStatusCalls++; return Wins.ContainsKey(h.ToInt64()) ? "responsive" : "gone"; }
  public static bool IsResponsive(IntPtr h) { return Wins.ContainsKey(h.ToInt64()); }
  public static IntPtr FocusedWindow(IntPtr h) {
    if (FocusedEditQueue.Count > 0) FocusedEditHwnd = FocusedEditQueue.Dequeue();
    return new IntPtr(FocusedEditHwnd);
  }
  public static int[] ReadEditSelection(IntPtr h) { return EditSelection; }
  public static string ReadComboBoxText(IntPtr h) { string v; return ComboTexts.TryGetValue(h.ToInt64(), out v) ? v : null; }
  public static DialogInspection InspectDialog(IntPtr h) { DialogInspection d; return Dialogs.TryGetValue(h.ToInt64(), out d) ? d : null; }
  public static IntPtr SendMessageTimeout(IntPtr h, uint msg, UIntPtr w, IntPtr l, uint f, uint t, out UIntPtr res) {
    if (msg == 0x000E) { res = new UIntPtr((uint)EditTextLength); return new IntPtr(1); }
    res = UIntPtr.Zero; return new IntPtr(1);
  }
}
public static class WcuInputHold {
  public const string GuardNote = "This window stays in front for now; if the user types before your next step, the foreground goes back to their window first.";
  public static int ArmGuardCalls = 0;
  public static long[] LastGuardWindows = null;
  public static long[] LastGuardProcesses = null;
  public static void ResetGuard() { ArmGuardCalls = 0; LastGuardWindows = null; LastGuardProcesses = null; }
  public static bool Begin(long t) { return false; }
  public static void Snapshot() {}
  public static bool ArmGuard(long[] windows, long[] processes) { ArmGuardCalls++; LastGuardWindows = windows; LastGuardProcesses = processes; return true; }
}
'@

function Load-UiaFunc([string]$Name) {
  $fn = $uiaAst.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $Name }, $true)
  if ($null -eq $fn) { throw "Missing function $Name in windows-uia.ps1" }
  $txt = $fn.Extent.Text.Replace('System.Windows.Automation', 'W8Fix.Automation').Replace('System.Windows.Point', 'W8Fix.Point')
  $txt = [regex]::Replace($txt, '^\s*function\s+' + [regex]::Escape($Name) + '\b', "function script:$Name")
  . ([scriptblock]::Create($txt))
}

foreach ($fnName in @(
  'Get-Prop','Invoke-Safe','Convert-Rect','Get-ControlTypeName',
  'Remove-BenignBidiMarks','Test-IsXamlOrWinUiWindow',
  'New-ElementCacheRequest','Convert-ElementInfo','Get-ElementValueAndSelection','Resolve-NativeDialogControls',
  'Get-WindowProcessId','Get-RootWindow','Test-IsShellChromeWindow','Get-WorkWindow','Set-WorkWindow','Resolve-InputWindow','Get-KeyDestination',
  'Test-InputWindow','Test-SameWindowFamily','Assert-InFront','Assert-ElementFocus','Assert-InputProcess','Get-ModalBlockingDialog',
  'Get-WindowProbeStatus','Test-IsPasswordElement','Test-Win32PasswordHwnd','Test-PrivacyCurtainActive',
  'Get-InProcessDialogCacheRequest','Get-InProcessWindowAncestor','Find-InProcessDialogOrOverlay','Get-InProcessDialogButtonLabels',
  'Get-MicroProbeCacheRequest','Get-ClipboardSequenceNumberSafe','Test-IsClipboardCopyCutKeys',
  'Get-ElementStateSnapshot','Get-TextCaretSignature','Compare-DragRoiSamples','Capture-DragRoiSample',
  'Update-ActionBaselinePostSwitch','Capture-PostFocusMicroSnapshot',
  'Capture-ActionBaseline','Add-ActionMicroProbe','Start-Input','Complete-BorrowedInput','Complete-Input','Invoke-Guarded',
  'Get-OcrWordBounds','Find-OcrWordRun','Test-IsEditableFocusTarget','Wait-InlineEditFocusReady',
  'Get-FreshWindowRect','Update-WindowCache','Test-TargetMatch','Select-TargetWindow','Get-SingleWindowInfo','Invoke-LaunchApp','Invoke-Action'
)) {
  Load-UiaFunc $fnName
}

# Lightweight stubs for unrelated helpers used inside Invoke-Action
function Enter-DesktopInput { return $null }
function Exit-DesktopInput { param($Lease) }
function Test-Failsafe { param([switch]$Corner) return $true }
function Has-WindowTarget { param($InputObject) return ($null -ne (Get-Prop $InputObject 'nativeWindowHandle' $null)) -or (-not [string]::IsNullOrWhiteSpace([string](Get-Prop $InputObject 'windowTitle' ''))) -or ($null -ne (Get-Prop $InputObject 'processId' $null)) }
function Assert-InputAllowed { param($What) }
function Assert-NativeInputTarget { param($Hwnd) }
function Assert-NotModalBlocked { param($Hwnd) }
function Add-BackgroundReport { param($Result) }
function Register-ObservedElement { param($Id,$Element,$Owner,$Meta=$null) }
function Get-ElementWindow { param($Element) return [int64]200 }
function Set-WindowForeground { param($Element) [WindowsComputerUseNative]::Front = [int64]$Element.nativeWindowHandle; return $true }
function Get-ProcessImageBaseName { param([int]$ProcessId, [string]$ImagePath='') return 'fixture.exe' }
function Assert-Equal { param($Actual, $Expected, [string]$Msg) if ($Actual -ne $Expected) { throw ($Msg + ": expected='$Expected' actual='$Actual'") } }

$out = [ordered]@{}

# ============================================================================
# TEST A1: Compact CacheRequest + Convert-ElementInfo + Password Redlines + NativeDialog
# ============================================================================
$script:ElementCacheRequests = @{}
$compactReq = New-ElementCacheRequest 'compact'
foreach ($pName in @('Value.Value','Toggle.ToggleState','SelectionItem.IsSelected','ExpandCollapse.ExpandCollapseState')) {
  if ($compactReq.Properties -notcontains $pName) { throw "A1 compact CacheRequest missing $pName" }
}
Assert-Equal $compactReq.Patterns.Count 0 'A1 compact CacheRequest must pull 0 COM patterns'

# Non-password Edit with empty string "" vs NotSupported
$editEmpty = New-Object W8Fix.Automation.AutomationElement 11
$editEmpty.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Edit'
$editEmpty.Cached.Name = 'Search Box'
$editEmpty.CachedProps['Value.Value'] = ''
$infoEmpty = Convert-ElementInfo -Element $editEmpty -DetailLevel 'compact'
Assert-Equal ($infoEmpty.Contains('value')) $true 'A1 Edit with empty ValueProperty must retain value key'
Assert-Equal $infoEmpty['value'] '' 'A1 Edit with empty ValueProperty must keep empty string'

$editVal = New-Object W8Fix.Automation.AutomationElement 12
$editVal.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Edit'
$editVal.Cached.Name = 'Filename'
$editVal.CachedProps['Value.Value'] = 'report.txt'
$infoVal = Convert-ElementInfo -Element $editVal -DetailLevel 'compact'
Assert-Equal $infoVal['value'] 'report.txt' 'A1 Edit real string value'

$editNotSup = New-Object W8Fix.Automation.AutomationElement 13
$editNotSup.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Edit'
$editNotSup.Cached.Name = 'CanvasHost'
$infoNotSup = Convert-ElementInfo -Element $editNotSup -DetailLevel 'compact'
Assert-Equal ($infoNotSup.Contains('value')) $false 'A1 NotSupported ValueProperty must be omitted'

# Toggle / SelectionItem / ExpandCollapse on interactive controls
$chk = New-Object W8Fix.Automation.AutomationElement 14
$chk.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.CheckBox'
$chk.Cached.Name = 'Word Wrap'
$chk.CachedProps['Toggle.ToggleState'] = [W8Fix.Automation.ToggleState]::On
$infoChk = Convert-ElementInfo -Element $chk -DetailLevel 'compact'
Assert-Equal $infoChk['toggleState'] 'On' 'A1 CheckBox toggleState'

$tab = New-Object W8Fix.Automation.AutomationElement 15
$tab.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.TabItem'
$tab.Cached.Name = 'General'
$tab.CachedProps['SelectionItem.IsSelected'] = $true
$infoTab = Convert-ElementInfo -Element $tab -DetailLevel 'compact'
Assert-Equal $infoTab['isSelected'] $true 'A1 TabItem isSelected'

$combo = New-Object W8Fix.Automation.AutomationElement 16
$combo.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.ComboBox'
$combo.Cached.Name = 'Save as type'
$combo.CachedProps['ExpandCollapse.ExpandCollapseState'] = [W8Fix.Automation.ExpandCollapseState]::Collapsed
$combo.CachedProps['Value.Value'] = 'PNG (*.png)'
$infoCombo = Convert-ElementInfo -Element $combo -DetailLevel 'compact'
Assert-Equal $infoCombo['expandCollapseState'] 'Collapsed' 'A1 ComboBox expandCollapseState'
Assert-Equal $infoCombo['value'] 'PNG (*.png)' 'A1 ComboBox value'

# Non-interactive Text must not emit ValueProperty
$txtEl = New-Object W8Fix.Automation.AutomationElement 17
$txtEl.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Text'
$txtEl.Cached.Name = 'Label'
$txtEl.CachedProps['Value.Value'] = 'should-not-emit'
$infoTxt = Convert-ElementInfo -Element $txtEl -DetailLevel 'compact'
Assert-Equal ($infoTxt.Contains('value')) $false 'A1 non-interactive Text must not emit value'

# Password redlines: IsPassword=true, IsPassword throws (fail-closed), and sensitive OTP/credential name
$pwdEl = New-Object W8Fix.Automation.AutomationElement 18
$pwdEl.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Edit'
$pwdEl.Cached.Name = 'Input'
$pwdEl.Cached.IsPassword = $true
$pwdEl.CachedProps['Value.Value'] = 'TOP_SECRET_123'
$infoPwd = Convert-ElementInfo -Element $pwdEl -DetailLevel 'compact'
Assert-Equal ($infoPwd.Contains('value')) $false 'A1 IsPassword=true must never emit value'
Assert-Equal ($pwdEl.CachedPropReads -contains 'Value.Value') $false 'A1 IsPassword=true must never even read ValueProperty'

$pwdThrow = New-Object W8Fix.Automation.AutomationElement 19
$pwdThrow.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Edit'
$pwdThrow.Cached.Name = 'NormalName'
$pwdThrow.Cached.ThrowIsPassword = $true
$pwdThrow.CachedProps['Value.Value'] = 'SHOULD_FAIL_CLOSED'
$infoPwdThrow = Convert-ElementInfo -Element $pwdThrow -DetailLevel 'compact'
Assert-Equal ($infoPwdThrow.Contains('value')) $false 'A1 failing IsPassword check must fail-closed and never emit value'
Assert-Equal ($pwdThrow.CachedPropReads -contains 'Value.Value') $false 'A1 failing IsPassword check must never read ValueProperty'

$otpEl = New-Object W8Fix.Automation.AutomationElement 20
$otpEl.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Edit'
$otpEl.Cached.Name = 'OTP Verification Code'
$otpEl.CachedProps['Value.Value'] = '654321'
$infoOtp = Convert-ElementInfo -Element $otpEl -DetailLevel 'compact'
Assert-Equal ($infoOtp.Contains('value')) $false 'A1 OTP sensitive edit must never emit value'
Assert-Equal ($otpEl.CachedPropReads -contains 'Value.Value') $false 'A1 OTP sensitive edit must never read ValueProperty'

# nativeDialog.controls reuses safe state for fileNameInput and fileTypeCombo
[WindowsComputerUseNative]::Reset()
$dlgWin = New-Object WindowsComputerUseNative+WinRec
$dlgWin.Hwnd = 900; $dlgWin.Pid = 1000; $dlgWin.ClassName = '#32770'; $dlgWin.Title = 'Save As'
[WindowsComputerUseNative]::Wins[900] = $dlgWin
$dlgInsp = New-Object WindowsComputerUseNative+DialogInspection
$dlgInsp.Kind = 'file_save'; $dlgInsp.OwnerHwnd = 200; $dlgInsp.BlocksOwner = $true
$dlgInsp.FileNameEditHwnd = 901; $dlgInsp.FileTypeComboHwnd = 902; $dlgInsp.ConfirmButtonHwnd = 903
[WindowsComputerUseNative]::Dialogs[900] = $dlgInsp
[WindowsComputerUseNative]::ComboTexts[902] = 'Text Documents (*.txt)'

$fnEl = New-Object W8Fix.Automation.AutomationElement 901
$fnEl.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Edit'
$fnEl.Cached.Name = 'File name:'; $fnEl.Cached.AutomationId = '1001'; $fnEl.Cached.NativeWindowHandle = 901
$fnEl.CachedProps['Value.Value'] = 'draft.txt'
$ftEl = New-Object W8Fix.Automation.AutomationElement 902
$ftEl.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.ComboBox'
$ftEl.Cached.Name = 'Save as type:'; $ftEl.Cached.AutomationId = 'FileTypeControlHost'; $ftEl.Cached.NativeWindowHandle = 902
$ftEl.CachedProps['ExpandCollapse.ExpandCollapseState'] = [W8Fix.Automation.ExpandCollapseState]::Collapsed
$okBtn = New-Object W8Fix.Automation.AutomationElement 903
$okBtn.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Button'
$okBtn.Cached.Name = 'Save'; $okBtn.Cached.AutomationId = '1'
[W8Fix.Automation.AutomationElement]::Handles[901] = $fnEl
[W8Fix.Automation.AutomationElement]::Handles[902] = $ftEl
[W8Fix.Automation.AutomationElement]::Handles[903] = $okBtn
$nd = Resolve-NativeDialogControls -Window @{ nativeWindowHandle = 900; className = '#32770' } -WindowRoot $null
Assert-Equal $nd.controls.fileNameInput.value 'draft.txt' 'A1 nativeDialog fileNameInput.value'
Assert-Equal $nd.controls.fileTypeCombo.selectedText 'Text Documents (*.txt)' 'A1 nativeDialog fileTypeCombo.selectedText'
Assert-Equal $nd.controls.fileTypeCombo.expandCollapseState 'Collapsed' 'A1 nativeDialog fileTypeCombo.expandCollapseState'
$out['a1CachedStateAndRedlines'] = $true

# ============================================================================
# TEST B6-P0: set_value 40ms read-only recheck + strict commit gate
# ============================================================================
[WindowsComputerUseNative]::Reset()
$wMain = New-Object WindowsComputerUseNative+WinRec
$wMain.Hwnd = 200; $wMain.Pid = 1000; $wMain.Title = 'Editor'; $wMain.ClassName = 'AppWin'
[WindowsComputerUseNative]::Wins[200] = $wMain
[WindowsComputerUseNative]::Front = 200

$script:TestEl = $null
$script:SetValMethod = 'ValuePattern'
function Resolve-Element { param($Id,$InputObject) return $script:TestEl }
function Set-ElementValue { param($Element,$Value) return $script:SetValMethod }
function Type-Text { param($Text,$RestoreClipboard) }
function Get-ElementReadbackText { param($Element,$Hwnd)
  $vp = $null
  if ($Element.TryGetCurrentPattern([W8Fix.Automation.ValuePattern]::Pattern, [ref]$vp)) { return $vp.Current.Value }
  return $null
}

# Case 1: ValuePattern mismatch stays mismatched after 40ms pure read-only recheck -> 0 Enter/Tab, 0 SetFocus retry
$e1 = New-Object W8Fix.Automation.AutomationElement 31
$e1.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Edit'
$e1.HasValuePattern = $true
$e1.ValueReadQueue.Enqueue('OLD_VALUE')
$e1.ValueReadQueue.Enqueue('OLD_VALUE')
$script:TestEl = $e1; $script:SetValMethod = 'ValuePattern'
[WindowsComputerUseNative]::SentChords.Clear()
$r1 = Invoke-Action 'set_value' ([pscustomobject]@{ elementId = 'uia:rt:99-31'; value = 'NEW_VALUE'; commit = 'enter' })
Assert-Equal $r1.verified $false 'B6-P0 mismatch verified=false'
Assert-Equal $r1.committed $false 'B6-P0 mismatch committed=false'
Assert-Equal $r1.commitSkippedReason 'value_unverified' 'B6-P0 mismatch commitSkippedReason'
Assert-Equal ([WindowsComputerUseNative]::SentChords.Count) 0 'B6-P0 mismatch MUST send 0 Enter keys'
Assert-Equal $e1.SetFocusCalls 0 'B6-P0 40ms recheck MUST be pure read-only (0 SetFocus calls)'

# Case 2: ValuePattern mismatch with commit='blur' -> 0 Tab keys
$e1b = New-Object W8Fix.Automation.AutomationElement 32
$e1b.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Edit'
$e1b.HasValuePattern = $true
$e1b.ValueReadQueue.Enqueue('STALE')
$e1b.ValueReadQueue.Enqueue('STALE')
$script:TestEl = $e1b
[WindowsComputerUseNative]::SentChords.Clear()
$r1b = Invoke-Action 'set_value' ([pscustomobject]@{ elementId = 'uia:rt:99-32'; value = 'TARGET'; commit = 'blur' })
Assert-Equal $r1b.committed $false 'B6-P0 blur mismatch committed=false'
Assert-Equal $r1b.commitSkippedReason 'value_unverified' 'B6-P0 blur mismatch reason'
Assert-Equal ([WindowsComputerUseNative]::SentChords.Count) 0 'B6-P0 blur mismatch MUST send 0 Tab keys'

# Case 3: ValuePattern first readback stale, 40ms read-only recheck matches -> commits Enter cleanly
$e2 = New-Object W8Fix.Automation.AutomationElement 33
$e2.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Edit'
$e2.HasValuePattern = $true; $e2.FocusSucceeds = $true
$e2.ValueReadQueue.Enqueue('OLD_BEFORE_SETTLE')
$e2.ValueReadQueue.Enqueue('TARGET_SETTLED')
$script:TestEl = $e2
[WindowsComputerUseNative]::SentChords.Clear()
$r2 = Invoke-Action 'set_value' ([pscustomobject]@{ elementId = 'uia:rt:99-33'; value = 'TARGET_SETTLED'; commit = 'enter' })
Assert-Equal $r2.verified $true 'B6-P0 40ms recheck recovery verified=true'
Assert-Equal $r2.committed 'enter' 'B6-P0 recovered value commits enter'
Assert-Equal ([WindowsComputerUseNative]::SentChords -join ',') 'enter' 'B6-P0 exactly 1 enter sent'

# Case 4: No readback available -> MUST NOT send Enter
$e3 = New-Object W8Fix.Automation.AutomationElement 34
$e3.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Edit'
$e3.HasValuePattern = $false
$script:TestEl = $e3
[WindowsComputerUseNative]::SentChords.Clear()
$r3 = Invoke-Action 'set_value' ([pscustomobject]@{ elementId = 'uia:rt:99-34'; value = 'ABC'; commit = 'enter' })
Assert-Equal $r3.committed $false 'B6-P0 no-readback committed=false'
Assert-Equal $r3.commitSkippedReason 'value_unverified' 'B6-P0 no-readback reason'
Assert-Equal ([WindowsComputerUseNative]::SentChords.Count) 0 'B6-P0 no-readback MUST send 0 Enter keys'

# Case 5: ValuePattern verified, but focus drifted before commit -> MUST NOT send Enter
$e4 = New-Object W8Fix.Automation.AutomationElement 35
$e4.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Edit'
$e4.HasValuePattern = $true; $e4.FocusSucceeds = $false
$e4.ValuePatternText = 'OK_VAL'
$script:TestEl = $e4
[W8Fix.Automation.AutomationElement]::FocusedElement = New-Object W8Fix.Automation.AutomationElement 999
[WindowsComputerUseNative]::SentChords.Clear()
$r4 = Invoke-Action 'set_value' ([pscustomobject]@{ elementId = 'uia:rt:99-35'; value = 'OK_VAL'; commit = 'enter' })
Assert-Equal $r4.committed $false 'B6-P0 focus-drift committed=false'
Assert-Equal $r4.commitSkippedReason 'value_unverified' 'B6-P0 focus-drift reason'
Assert-Equal ([WindowsComputerUseNative]::SentChords.Count) 0 'B6-P0 focus-drift MUST send 0 Enter keys'

# Case 6: Fallback path (FocusSelectAllTypeFallback) mismatch -> 0 Enter/Tab commits
$e5 = New-Object W8Fix.Automation.AutomationElement 36
$e5.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Edit'
$e5.HasValuePattern = $true; $e5.FocusSucceeds = $true
$e5.ValueReadQueue.Enqueue('OLD_FALLBACK')
$e5.ValueReadQueue.Enqueue('OLD_FALLBACK')
$script:TestEl = $e5; $script:SetValMethod = $null
[WindowsComputerUseNative]::SentChords.Clear()
$r5 = Invoke-Action 'set_value' ([pscustomobject]@{ elementId = 'uia:rt:99-36'; value = 'NEW_FALLBACK'; commit = 'enter' })
Assert-Equal $r5.method 'FocusSelectAllTypeFallback' 'B6-P0 fallback path ran'
Assert-Equal $r5.verified $false 'B6-P0 fallback mismatch verified=false'
Assert-Equal $r5.committed $false 'B6-P0 fallback mismatch committed=false'
Assert-Equal $r5.commitSkippedReason 'value_unverified' 'B6-P0 fallback mismatch reason'
$commitKeysSent = @([WindowsComputerUseNative]::SentChords | Where-Object { $_ -in @('enter','tab') })
Assert-Equal $commitKeysSent.Count 0 'B6-P0 fallback mismatch MUST send 0 Enter/Tab keys'
$out['b6SetValueCommitGuard'] = $true

# ============================================================================
# TEST B5: Complete-BorrowedInput modal fast break + _wcuHasExpectEffect 150ms cap
# ============================================================================
[WindowsComputerUseNative]::Reset()
$wUser = New-Object WindowsComputerUseNative+WinRec; $wUser.Hwnd = 100; $wUser.Pid = 1
$wTarget = New-Object WindowsComputerUseNative+WinRec; $wTarget.Hwnd = 200; $wTarget.Pid = 2; $wTarget.Enabled = $false
[WindowsComputerUseNative]::Wins[100] = $wUser
[WindowsComputerUseNative]::Wins[200] = $wTarget
[WindowsComputerUseNative]::Front = 200
[WindowsComputerUseNative]::AlwaysPaintPending = $true
$stateModal = @{ user = [int64]100; target = [int64]200; borrowed = $true; keep = $false; drain = $true; procId = [uint32]2; popups = @(); cursor = (New-Object WindowsComputerUseNative+POINT); moved = $null }
$resModal = [ordered]@{}
$swModal = [Diagnostics.Stopwatch]::StartNew()
Complete-BorrowedInput $stateModal $resModal
$swModal.Stop()
Assert-Equal $resModal['ownerDisabledByModal'] $true 'B5 disabled front window sets ownerDisabledByModal=true'
Assert-Equal $resModal['inputQueue'] 'unconfirmed' 'B5 must not pretend inputQueue drained when disabled by modal'
if ($swModal.ElapsedMilliseconds -ge 400) { throw "B5 ownerDisabledByModal did not break immediately ($($swModal.ElapsedMilliseconds)ms)" }
Assert-Equal ([WindowsComputerUseNative]::Front) 200 'B5 keeps target in front when disabled by modal'

# _wcuHasExpectEffect = true tightens drain cap from 1200ms to 150ms
$wTarget.Enabled = $true
[WindowsComputerUseNative]::Front = 200
$stateExpect = Start-Input -InputObject ([pscustomobject]@{ nativeWindowHandle = 200; _wcuHasExpectEffect = $true }) -Hwnd 200
$stateExpect.drain = $true
$resExpect = [ordered]@{}
$swExpect = [Diagnostics.Stopwatch]::StartNew()
Complete-BorrowedInput $stateExpect $resExpect
$swExpect.Stop()
if ($swExpect.ElapsedMilliseconds -ge 500) { throw "B5 _wcuHasExpectEffect cap failed to tighten from 1200ms to 150ms (took $($swExpect.ElapsedMilliseconds)ms)" }
Assert-Equal $resExpect['inputQueue'] 'unconfirmed' 'B5 timed-out drain marks inputQueue=unconfirmed'
$out['b5CompleteBorrowedInput'] = $true

# ============================================================================
# TEST B6/C7: Update-WindowCache title, batch_window_probe, check_hwnds, probe_inprocess_dialog
# ============================================================================
[WindowsComputerUseNative]::Reset()
$w1 = New-Object WindowsComputerUseNative+WinRec; $w1.Hwnd = 500; $w1.Pid = 50; $w1.Title = 'Main App'; $w1.ClassName = 'MainCls'; $w1.Enabled = $false
$w2 = New-Object WindowsComputerUseNative+WinRec; $w2.Hwnd = 501; $w2.Pid = 99; $w2.Title = 'Open File'; $w2.ClassName = '#32770'; $w2.Owner = 500; $w2.Enabled = $true
$w3 = New-Object WindowsComputerUseNative+WinRec; $w3.Hwnd = 502; $w3.Pid = 60; $w3.Title = 'Cloaked App'; $w3.ClassName = 'CloakCls'; $w3.Cloaked = 2
$w4 = New-Object WindowsComputerUseNative+WinRec; $w4.Hwnd = 503; $w4.Pid = 61; $w4.Title = 'Hidden Win'; $w4.ClassName = 'HiddenCls'; $w4.Visible = $false
[WindowsComputerUseNative]::Wins[500] = $w1
[WindowsComputerUseNative]::Wins[501] = $w2
[WindowsComputerUseNative]::Wins[502] = $w3
[WindowsComputerUseNative]::Wins[503] = $w4
[WindowsComputerUseNative]::Front = 501
$d501 = New-Object WindowsComputerUseNative+DialogInspection; $d501.Kind = 'file_open'; $d501.OwnerHwnd = 500; $d501.BlocksOwner = $true
[WindowsComputerUseNative]::Dialogs[501] = $d501

# Update-WindowCache always populates title (both from Win32 GetWindowText and from dictionary name)
$script:WindowCache = @{}; $script:WindowObservations = @{}
Update-WindowCache @{ nativeWindowHandle = 500; processId = 50; boundingBox = @{ x = 10; y = 10; width = 800; height = 600 } }
Assert-Equal $script:WindowCache['500'].title 'Main App' 'windowObservation must always carry title from Win32 fallback'
Update-WindowCache @{ nativeWindowHandle = 501; processId = 99; name = 'Open File'; boundingBox = @{ x = 20; y = 20; width = 500; height = 400 } }
Assert-Equal $script:WindowCache['501'].title 'Open File' 'windowObservation must carry title from window name'

# batch_window_probe: O(1) target + visible non-cloaked windows + cross-process modal, 0 UIPI/ReadInputProcess
$bwp = Invoke-Action 'batch_window_probe' ([pscustomobject]@{ nativeWindowHandle = 500; processId = 50 })
Assert-Equal $bwp.ok $true 'batch_window_probe ok'
Assert-Equal $bwp.target.alive $true 'batch_window_probe target.alive'
Assert-Equal $bwp.target.enabled $false 'batch_window_probe target.enabled=false'
Assert-Equal $bwp.target.title 'Main App' 'batch_window_probe target.title'
Assert-Equal $bwp.foregroundHwnd 501 'batch_window_probe foregroundHwnd'
$winHwnds = @($bwp.windows | ForEach-Object { [int64]$_.hwnd })
Assert-Equal ($winHwnds -contains 500) $true 'batch_window_probe includes visible main window'
Assert-Equal ($winHwnds -contains 501) $true 'batch_window_probe includes visible modal'
Assert-Equal ($winHwnds -contains 502) $false 'batch_window_probe skips cloaked window'
Assert-Equal ($winHwnds -contains 503) $false 'batch_window_probe skips invisible window'
Assert-Equal $bwp.modalDialog.hwnd 501 'batch_window_probe detects cross-process blocking modal'
Assert-Equal $bwp.modalDialog.dialogKind 'file_open' 'batch_window_probe identifies dialogKind'
Assert-Equal ([WindowsComputerUseNative]::ReadInputProcessCalls) 0 'batch_window_probe must never scan UIPI/ReadInputProcess'

# Round-7 micro-fix: non-blocking owned WinUI3 PopupWindowSiteBridge while owner is enabled must NOT flag modalDialog
$w1.Enabled = $true
[WindowsComputerUseNative]::Wins.Remove(501) | Out-Null
[WindowsComputerUseNative]::Dialogs.Remove(501) | Out-Null
$wPopup = New-Object WindowsComputerUseNative+WinRec; $wPopup.Hwnd = 505; $wPopup.Pid = 50; $wPopup.Title = 'Host Popup'; $wPopup.ClassName = 'Microsoft.UI.Content.PopupWindowSiteBridge'; $wPopup.Owner = 500; $wPopup.Enabled = $true
[WindowsComputerUseNative]::Wins[505] = $wPopup
[WindowsComputerUseNative]::Front = 500
$bwpPopup = Invoke-Action 'batch_window_probe' ([pscustomobject]@{ nativeWindowHandle = 500; processId = 50 })
Assert-Equal $bwpPopup.ok $true 'batch_window_probe ok with non-blocking WinUI3 popup'
Assert-Equal ($null -eq $bwpPopup.modalDialog) $true 'non-blocking owned WinUI3 PopupWindowSiteBridge must NOT trigger modalDialog'
[WindowsComputerUseNative]::Wins.Remove(505) | Out-Null
[WindowsComputerUseNative]::Wins[501] = $w2
[WindowsComputerUseNative]::Dialogs[501] = $d501
$w1.Enabled = $false; [WindowsComputerUseNative]::Front = 501

# check_hwnds
$chkRes = Invoke-Action 'check_hwnds' ([pscustomobject]@{ hwnds = @(500, 503, 9999) })
Assert-Equal $chkRes.ok $true 'check_hwnds ok'
Assert-Equal $chkRes.hwnds.Count 3 'check_hwnds returns 3 entries'
Assert-Equal $chkRes.hwnds[0].alive $true 'check_hwnds alive=true'
Assert-Equal $chkRes.hwnds[0].visible $true 'check_hwnds visible=true'
Assert-Equal $chkRes.hwnds[0].title 'Main App' 'check_hwnds title'
Assert-Equal $chkRes.hwnds[1].alive $true 'check_hwnds hidden alive=true'
Assert-Equal $chkRes.hwnds[1].visible $false 'check_hwnds hidden visible=false'
Assert-Equal $chkRes.hwnds[2].alive $false 'check_hwnds dead alive=false'

# probe_inprocess_dialog: ContentDialog within 5 hops + Find overlay
$w1.Enabled = $true; [WindowsComputerUseNative]::Front = 500
$rootWinEl = New-Object W8Fix.Automation.AutomationElement 600
$rootWinEl.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Window'
$rootWinEl.Cached.Name = 'Main App'; $rootWinEl.Cached.NativeWindowHandle = 500; $rootWinEl.Cached.ProcessId = 50

$cdEl = New-Object W8Fix.Automation.AutomationElement 601
$cdEl.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Pane'
$cdEl.Cached.ClassName = 'ContentDialog'; $cdEl.Cached.Name = 'Save changes?'; $cdEl.Cached.ProcessId = 50
$cdEl.Parent = $rootWinEl

$cdBtn = New-Object W8Fix.Automation.AutomationElement 602
$cdBtn.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Button'
$cdBtn.Cached.Name = 'Save'; $cdBtn.Cached.ProcessId = 50
$cdBtn.Parent = $cdEl
[W8Fix.Automation.AutomationElement]::FocusedElement = $cdBtn

$pidRes = Invoke-Action 'probe_inprocess_dialog' ([pscustomobject]@{ nativeWindowHandle = 500 })
Assert-Equal $pidRes.ok $true 'probe_inprocess_dialog ok'
Assert-Equal $pidRes.inProcessDialog.name 'Save changes?' 'probe_inprocess_dialog detects ContentDialog'
Assert-Equal $pidRes.inProcessDialog.className 'ContentDialog' 'probe_inprocess_dialog className'

# Bounded 5-hop check: 7 hops away must NOT be traversed
$deepTop = New-Object W8Fix.Automation.AutomationElement 650
$deepTop.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Pane'
$deepTop.Cached.ClassName = 'ContentDialog'; $deepTop.Cached.Name = 'TooDeepDialog'; $deepTop.Cached.ProcessId = 50
$curDeep = $deepTop
for ($d = 1; $d -le 7; $d++) {
  $nxt = New-Object W8Fix.Automation.AutomationElement (650 + $d)
  $nxt.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Group'
  $nxt.Cached.Name = "Layer$d"; $nxt.Cached.ProcessId = 50
  $nxt.Parent = $curDeep
  $curDeep = $nxt
}
[W8Fix.Automation.AutomationElement]::FocusedElement = $curDeep
$pidDeep = Invoke-Action 'probe_inprocess_dialog' ([pscustomobject]@{ nativeWindowHandle = 500 })
Assert-Equal $pidDeep.inProcessDialog $null 'probe_inprocess_dialog must stay strictly bounded to 5 hops'
$out['b6c7LightProbes'] = $true

# ============================================================================
# TEST C7: Add-ActionMicroProbe (closedPopups, stateAfter, inProcessOverlayOpened, textOrCaretChanged, clipboardSeqChanged)
# ============================================================================
[WindowsComputerUseNative]::Reset()
$wEd = New-Object WindowsComputerUseNative+WinRec; $wEd.Hwnd = 700; $wEd.Pid = 70; $wEd.Title = 'Untitled - Notepad'; $wEd.ClassName = 'Notepad'
$wEditChild = New-Object WindowsComputerUseNative+WinRec; $wEditChild.Hwnd = 701; $wEditChild.Pid = 70; $wEditChild.ClassName = 'Edit'
[WindowsComputerUseNative]::Wins[700] = $wEd
[WindowsComputerUseNative]::Wins[701] = $wEditChild
[WindowsComputerUseNative]::Front = 700
[WindowsComputerUseNative]::Popups.Add(710)
[WindowsComputerUseNative]::Popups.Add(711)
[WindowsComputerUseNative]::FocusedEditHwnd = 701
[WindowsComputerUseNative]::EditTextLength = 5
[WindowsComputerUseNative]::EditSelection = @(5, 5)
[WindowsComputerUseNative]::ClipboardSeq = 200

$docPane = New-Object W8Fix.Automation.AutomationElement 720
$docPane.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Pane'
$docPane.Cached.Name = 'EditorPane'; $docPane.Cached.ProcessId = 70
$docEl = New-Object W8Fix.Automation.AutomationElement 721
$docEl.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Document'
$docEl.Cached.Name = 'Text Editor'; $docEl.Cached.ProcessId = 70; $docEl.Cached.NativeWindowHandle = 701
$docEl.Parent = $docPane

$togEl = New-Object W8Fix.Automation.AutomationElement 722
$togEl.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.CheckBox'
$togEl.Cached.Name = 'Match case'; $togEl.Cached.ProcessId = 70
$togEl.CachedProps['Toggle.ToggleState'] = [W8Fix.Automation.ToggleState]::Off

[W8Fix.Automation.AutomationElement]::FocusedElement = $docEl
$baseC7 = Capture-ActionBaseline -Hwnd 700 -Element $togEl -FocusedElement $docEl -CaptureTextCaret -CaptureClipboardSeq

# Simulate action effects:
# 1) Popup 711 closed
[WindowsComputerUseNative]::Popups.Remove(711) | Out-Null
# 2) Toggle changed Off -> On
$togEl.CachedProps['Toggle.ToggleState'] = [W8Fix.Automation.ToggleState]::On
# 3) Focus jumped from Document to FindBar ToolBar -> Edit
$findBar = New-Object W8Fix.Automation.AutomationElement 730
$findBar.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.ToolBar'
$findBar.Cached.Name = 'Find'; $findBar.Cached.AutomationId = 'FindBar'; $findBar.Cached.ProcessId = 70
$findEdit = New-Object W8Fix.Automation.AutomationElement 731
$findEdit.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Edit'
$findEdit.Cached.Name = 'Find what'; $findEdit.Cached.ProcessId = 70; $findEdit.Cached.NativeWindowHandle = 701
$findEdit.Parent = $findBar
[W8Fix.Automation.AutomationElement]::FocusedElement = $findEdit
# 4) Text/caret changed (length 5 -> 8, caret 5 -> 8)
[WindowsComputerUseNative]::EditTextLength = 8
[WindowsComputerUseNative]::EditSelection = @(8, 8)
# 5) Clipboard sequence incremented (200 -> 201)
[WindowsComputerUseNative]::ClipboardSeq = 201

$resC7 = [ordered]@{ ok = $true; action = 'keypress' }
Add-ActionMicroProbe -Baseline $baseC7 -Result $resC7 -Hwnd 700 -Element $togEl
Assert-Equal $resC7['closedPopupCount'] 1 'C7 closedPopupCount=1'
if ($resC7['changesSummary'] -notmatch 'popupClosed') { throw "C7 changesSummary missing popupClosed: $($resC7['changesSummary'])" }
Assert-Equal $resC7['stateAfter']['toggleState'] 'On' 'C7 stateAfter.toggleState=On'
if ($resC7['changesSummary'] -notmatch 'toggleState: Off -> On') { throw "C7 changesSummary missing toggleState transition: $($resC7['changesSummary'])" }
Assert-Equal $resC7['inProcessOverlayOpened']['controlType'] 'ToolBar' 'C7 inProcessOverlayOpened.controlType'
Assert-Equal $resC7['inProcessOverlayOpened']['name'] 'Find' 'C7 inProcessOverlayOpened.name'
Assert-Equal $resC7['inProcessOverlayOpened']['runtimeId'] '99-730' 'C7 inProcessOverlayOpened.runtimeId'
Assert-Equal $resC7['textOrCaretChanged'] $true 'C7 textOrCaretChanged=true'
Assert-Equal $resC7['clipboardSeqChanged'] $true 'C7 clipboardSeqChanged=true'

# Verify password element never leaks stateAfter.value or textOrCaretChanged
$pwdProbeEl = New-Object W8Fix.Automation.AutomationElement 740
$pwdProbeEl.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Edit'
$pwdProbeEl.Cached.Name = 'Password'
$pwdProbeEl.Cached.IsPassword = $true
$pwdProbeEl.CachedProps['Value.Value'] = 'SECRET_999'
$basePwdProbe = Capture-ActionBaseline -Hwnd 700 -Element $pwdProbeEl -FocusedElement $pwdProbeEl -CaptureTextCaret
Assert-Equal $basePwdProbe.textCaretBefore $null 'C7 password element must not capture textCaretBefore'
$resPwdProbe = [ordered]@{ ok = $true; action = 'keypress' }
Add-ActionMicroProbe -Baseline $basePwdProbe -Result $resPwdProbe -Hwnd 700 -Element $pwdProbeEl
Assert-Equal ($resPwdProbe.Contains('stateAfter')) $false 'C7 password element must never emit stateAfter'
Assert-Equal ($resPwdProbe.Contains('textOrCaretChanged')) $false 'C7 password element must never emit textOrCaretChanged'

# Verify Drag ROI sample diff metadata (zero base64) & privacy curtain skip
$dSame = Compare-DragRoiSamples -Before @{ hash = [uint64]42; samples = [int[]]@(0x112233, 0x445566) } -After @{ hash = [uint64]42; samples = [int[]]@(0x112233, 0x445566) }
Assert-Equal $dSame.changed $false 'C7 Compare-DragRoiSamples identical'
Assert-Equal $dSame.diffRatio 0.0 'C7 Compare-DragRoiSamples identical ratio=0'
$dDiff = Compare-DragRoiSamples -Before @{ hash = [uint64]1; samples = [int[]]@(0x000000, 0x000000, 0x000000, 0x000000) } -After @{ hash = [uint64]2; samples = [int[]]@(0xFFFFFF, 0x000000, 0x000000, 0x000000) }
Assert-Equal $dDiff.changed $true 'C7 Compare-DragRoiSamples changed=true'
Assert-Equal $dDiff.diffRatio 0.25 'C7 Compare-DragRoiSamples diffRatio=0.25'
Assert-Equal ($dDiff.Contains('base64')) $false 'C7 actionDiff must NEVER emit base64'

$env:WCU_CONTROL_DIR = $ControlDir
[IO.File]::WriteAllText((Join-Path $ControlDir 'handoff.json'), '{"privacyCurtain":true}', [Text.Encoding]::UTF8)
$script:PrivacyCurtainCache = @{ ts = [long]0; active = $false; mtime = [long]0; exists = $false }
$curtainSample = Capture-DragRoiSample -Path @([pscustomobject]@{x=10;y=10}, [pscustomobject]@{x=50;y=50}) -Hwnd 700
Assert-Equal $curtainSample $null 'C7 Capture-DragRoiSample must skip under active privacy curtain'
[IO.File]::Delete((Join-Path $ControlDir 'handoff.json'))
$script:PrivacyCurtainCache = @{ ts = [long]0; active = $false; mtime = [long]0; exists = $false }
$out['c7MicroProbeAndDragDiff'] = $true

# ============================================================================
# TEST C7-SelectTarget: Post-launch short retry + CJK/EN alias ranking with multi-instance fail-closed
# ============================================================================
$script:WinListCalls = 0
$script:MockWinResponses = @()
function Get-NativeWindowList {
  param([bool]$IncludeInvisible = $false, [int]$MaxWindows = 50, [switch]$RecordObservation, [bool]$IncludeMinimized = $false, [uint32]$FilterProcessId = 0)
  $idx = [Math]::Min($script:WinListCalls, $script:MockWinResponses.Count - 1)
  $script:WinListCalls++
  return ,$script:MockWinResponses[$idx]
}

# 1) Recent launch_app (<= 5000ms): empty on call 0, appears on call 2 (Chinese alias '无标题 - 记事本' matched via 'Notepad')
$script:LastLaunchMeta = @{ ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); pids = @(888); hwnd = [int64]0; target = 'notepad.exe' }
$script:WinListCalls = 0
$script:MockWinResponses = @(
  @(),
  @(),
  @(@{ name = '无标题 - 记事本'; nativeWindowHandle = 801; processId = 888; isOffscreen = $false; cloaked = $false; boundingBox = @{ width = 800; height = 600 } })
)
$sel1 = Select-TargetWindow ([pscustomobject]@{ windowTitle = 'Notepad' })
Assert-Equal $sel1.nativeWindowHandle 801 'Select-TargetWindow short retry + Notepad/记事本 alias'
Assert-Equal $script:WinListCalls 3 'Select-TargetWindow retried until found (3 calls)'

# 2) Stale launch_app (> 5000ms): 0 retries, immediate throw
$script:LastLaunchMeta = @{ ts = ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - 10000); pids = @(888); hwnd = [int64]0; target = 'notepad.exe' }
$script:WinListCalls = 0
$script:MockWinResponses = @(@())
$threwStale = $false
try { [void](Select-TargetWindow ([pscustomobject]@{ windowTitle = 'Notepad' })) } catch { $threwStale = $true }
Assert-Equal $threwStale $true 'Select-TargetWindow stale launch must fail immediately'
Assert-Equal $script:WinListCalls 1 'Select-TargetWindow stale launch must perform 0 retries'

# 3) Same-process multi-instance ambiguity via alias MUST throw WINDOW_TARGET_AMBIGUOUS (never blind pick!)
$script:LastLaunchMeta = $null
$script:WinListCalls = 0
$script:MockWinResponses = @(
  ,@(
    @{ name = 'a.txt - 记事本'; nativeWindowHandle = 811; processId = 888; isOffscreen = $false; cloaked = $false; boundingBox = @{ width = 800; height = 600 } },
    @{ name = '记事本'; nativeWindowHandle = 812; processId = 888; isOffscreen = $false; cloaked = $false; boundingBox = @{ width = 800; height = 600 } }
  )
)
$ambigMsg = ''
try { [void](Select-TargetWindow ([pscustomobject]@{ windowTitle = 'Notepad' })) } catch { $ambigMsg = $_.Exception.Message }
if ($ambigMsg -notmatch 'WINDOW_TARGET_AMBIGUOUS') { throw "Alias multi-instance MUST throw WINDOW_TARGET_AMBIGUOUS, got: $ambigMsg" }
# Verify alias ranking placed exact alias '记事本' (812) ahead of substring 'a.txt - 记事本' (811) in candidates list
$idx812 = $ambigMsg.IndexOf('812')
$idx811 = $ambigMsg.IndexOf('811')
if ($idx812 -lt 0 -or $idx811 -lt 0 -or $idx812 -gt $idx811) { throw "Alias candidate ranking did not prioritize exact alias match: $ambigMsg" }
$out['c7SelectTargetWindow'] = $true

# ============================================================================
# TEST ITER1: All 6 Iteration 1 Fix Groups
# ============================================================================

# --- Group 1A: Complete-BorrowedInput + Invoke-Guarded XAML popup guard (Test-IsXamlOrWinUiWindow) ---
[WindowsComputerUseNative]::Reset()
$wUser1 = New-Object WindowsComputerUseNative+WinRec; $wUser1.Hwnd = 100; $wUser1.Pid = 10; $wUser1.Title = 'IDE'; $wUser1.ClassName = 'IDEWin'
$wXaml = New-Object WindowsComputerUseNative+WinRec; $wXaml.Hwnd = 200; $wXaml.Pid = 20; $wXaml.Title = 'Paint'; $wXaml.ClassName = 'WinUIDesktopWin32WindowClass'
[WindowsComputerUseNative]::Wins[100] = $wUser1
[WindowsComputerUseNative]::Wins[200] = $wXaml
[WindowsComputerUseNative]::Front = 200
$xamlRoot = New-Object W8Fix.Automation.AutomationElement 1100
$xamlRoot.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Window'; $xamlRoot.Cached.Name = 'Paint'; $xamlRoot.Cached.NativeWindowHandle = 200; $xamlRoot.Cached.ProcessId = 20
$xamlDlg = New-Object W8Fix.Automation.AutomationElement 1101
$xamlDlg.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Pane'; $xamlDlg.Cached.ClassName = 'ContentDialog'; $xamlDlg.Cached.Name = 'Resize'; $xamlDlg.Cached.ProcessId = 20
$xamlRoot.AddChild($xamlDlg)
$xamlOk = New-Object W8Fix.Automation.AutomationElement 1102
$xamlOk.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Button'; $xamlOk.Cached.Name = 'OK'; $xamlOk.Cached.ProcessId = 20
$xamlDlg.AddChild($xamlOk)
[W8Fix.Automation.AutomationElement]::FocusedElement = $xamlOk
$stXaml = @{ user = [int64]100; target = [int64]200; borrowed = $true; keep = $false; drain = $false; procId = [uint32]20; popups = @(); cursor = (New-Object WindowsComputerUseNative+POINT); moved = $null }
$resXaml = [ordered]@{}
Complete-BorrowedInput $stXaml $resXaml
Assert-Equal ([WindowsComputerUseNative]::Front) 200 'Group1 Complete-BorrowedInput keeps XAML window with ContentDialog in front'
if ($resXaml['foreground'] -notmatch 'in-process popup') { throw "Group1 expected in-process popup keep reason, got: $($resXaml['foreground'])" }

# Invoke-Guarded keeps XAML window in front when Invoke opens ContentDialog
[WindowsComputerUseNative]::Front = 100
$xamlBtnEl = New-Object W8Fix.Automation.AutomationElement 1103
$xamlBtnEl.Cached.ProcessId = 20
$script:WcuLowDisruption = $false
$igRet = Invoke-Guarded { [WindowsComputerUseNative]::Front = 200; [W8Fix.Automation.AutomationElement]::FocusedElement = $xamlOk; 'Invoke' } $xamlBtnEl 200
Assert-Equal $igRet 'Invoke' 'Group1 Invoke-Guarded returns pattern result'
Assert-Equal ([WindowsComputerUseNative]::Front) 200 'Group1 Invoke-Guarded keeps XAML dialog in front'
if ($script:BackgroundReport['foreground'] -notmatch 'kept:') { throw "Group1 Invoke-Guarded should report kept, got: $($script:BackgroundReport['foreground'])" }

# --- Group 1B: Batch foreground continuity (intermediate keeps, final restores, error restores) ---
[WindowsComputerUseNative]::Reset()
[WindowsComputerUseNative]::Wins[100] = $wUser1
[WindowsComputerUseNative]::Wins[200] = $wXaml
[WindowsComputerUseNative]::Front = 100
[W8Fix.Automation.AutomationElement]::FocusedElement = $null
$script:WcuSeries = '["iter1",1]'
$script:BatchBorrowedForeground = $null
$stB1 = Start-Input -InputObject ([pscustomobject]@{ nativeWindowHandle = 200; _wcuBatchStep = $true; _wcuBatchIntermediate = $true }) -Hwnd 200
Assert-Equal ([WindowsComputerUseNative]::Front) 200 'Group1 batch step 1 brings target forward'
$resB1 = [ordered]@{}
Complete-BorrowedInput $stB1 $resB1
Assert-Equal ([WindowsComputerUseNative]::Front) 200 'Group1 batch intermediate keeps target in front'
Assert-Equal ([WindowsComputerUseNative]::GiveCalls) 0 'Group1 batch intermediate performs 0 GiveForeground bounces'
Assert-Equal $resB1['foreground'] 'kept in front (batch intermediate step)' 'Group1 batch intermediate foreground note'
# Step 2 (final step): inherits borrowed user window 100 and restores on completion
$stB2 = Start-Input -InputObject ([pscustomobject]@{ nativeWindowHandle = 200; _wcuBatchStep = $true; _wcuBatchIntermediate = $false }) -Hwnd 200
Assert-Equal $stB2.borrowed $true 'Group1 final batch step inherits borrowed=true'
Assert-Equal $stB2.user 100 'Group1 final batch step inherits original user window 100'
$resB2 = [ordered]@{}
Complete-BorrowedInput $stB2 $resB2
Assert-Equal ([WindowsComputerUseNative]::Front) 100 'Group1 final batch step restores user foreground 100'
Assert-Equal $resB2['foreground'] 'returned' 'Group1 final batch step reports returned'
# Error during intermediate step MUST restore immediately
[WindowsComputerUseNative]::Front = 100
$stBErr = Start-Input -InputObject ([pscustomobject]@{ nativeWindowHandle = 200; _wcuBatchStep = $true; _wcuBatchIntermediate = $true }) -Hwnd 200
$stBErr.failed = $true
$resBErr = [ordered]@{}
Complete-BorrowedInput $stBErr $resBErr
Assert-Equal ([WindowsComputerUseNative]::Front) 100 'Group1 failed intermediate step restores user foreground immediately'

# --- Group 1C: Add-ActionMicroProbe 50ms XAML settle on unchanged Toggle ---
[WindowsComputerUseNative]::Reset()
[WindowsComputerUseNative]::Wins[200] = $wXaml
[WindowsComputerUseNative]::Front = 200
$xTog = New-Object W8Fix.Automation.AutomationElement 1110
$xTog.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Button'; $xTog.Cached.Name = 'Gridlines'; $xTog.Cached.ProcessId = 20
$xTog.ToggleReadQueue.Enqueue([W8Fix.Automation.ToggleState]::Off) # baseline
$xTog.ToggleReadQueue.Enqueue([W8Fix.Automation.ToggleState]::Off) # 0ms stale read
$xTog.ToggleReadQueue.Enqueue([W8Fix.Automation.ToggleState]::On)  # 50ms settle re-poll
$baseXTog = Capture-ActionBaseline -Hwnd 200 -Element $xTog
$resXTog = [ordered]@{ ok = $true; action = 'invoke'; method = 'Toggle' }
Add-ActionMicroProbe -Baseline $baseXTog -Result $resXTog -Hwnd 200 -Element $xTog
Assert-Equal $resXTog['stateAfter']['toggleState'] 'On' 'Group1 XAML Toggle 50ms settle captures delayed On state'
Assert-Equal $resXTog['stateChanged'] $true 'Group1 XAML Toggle sets stateChanged=true after settle'

# --- Group 2: Find-OcrWordRun benign bidi marks + spoofing safety ---
$lrmChar = [string][char]0x200E
$rloChar = [string][char]0x202E
$ocrWords = @(
  @{ text = ($lrmChar + '2026' + $lrmChar + '年'); x = 10; y = 10; width = 40; height = 20 },
  @{ text = '12月'; x = 55; y = 10; width = 30; height = 20 }
)
$ocrHit = Find-OcrWordRun -Words $ocrWords -Query '2026年12月'
Assert-Equal ($null -ne $ocrHit) $true 'Group2 Find-OcrWordRun matches across embedded U+200E marks'
Assert-Equal $ocrHit.text ($lrmChar + '2026' + $lrmChar + '年 12月') 'Group2 Find-OcrWordRun preserves original unmutated word text'
Assert-Equal (Find-OcrWordRun -Words $ocrWords -Query $lrmChar) $null 'Group2 Find-OcrWordRun rejects bidi-only query'
$spoofWords = @(@{ text = ('pay' + $rloChar + 'ment'); x = 10; y = 10; width = 60; height = 20 })
Assert-Equal (Find-OcrWordRun -Words $spoofWords -Query 'payment') $null 'Group2 Find-OcrWordRun never strips U+202E'

# --- Group 3: Explorer type_text(method:clipboard) double-paste prevention & Wait-InlineEditFocusReady & EM_REPLACESEL verification ---
[WindowsComputerUseNative]::Reset()
$wExp = New-Object WindowsComputerUseNative+WinRec; $wExp.Hwnd = 1200; $wExp.Pid = 120; $wExp.Title = 'Temp'; $wExp.ClassName = 'CabinetWClass'
$wDui = New-Object WindowsComputerUseNative+WinRec; $wDui.Hwnd = 1201; $wDui.Pid = 120; $wDui.ClassName = 'DirectUIHWND'
$wInlineEdit = New-Object WindowsComputerUseNative+WinRec; $wInlineEdit.Hwnd = 1202; $wInlineEdit.Pid = 120; $wInlineEdit.ClassName = 'Edit'
[WindowsComputerUseNative]::Wins[1200] = $wExp
[WindowsComputerUseNative]::Wins[1201] = $wDui
[WindowsComputerUseNative]::Wins[1202] = $wInlineEdit
[WindowsComputerUseNative]::RootOf[1201] = 1200
[WindowsComputerUseNative]::RootOf[1202] = 1200
[WindowsComputerUseNative]::Front = 1200

# Wait-InlineEditFocusReady: 0ms fast-path on Edit, polls & switches on DirectUIHWND -> Edit
[WindowsComputerUseNative]::FocusedEditHwnd = 1202
$wFast = Wait-InlineEditFocusReady -FrontHwnd ([IntPtr]1200) -CurrentFocusHwnd 1202 -IsBatchStep $false
Assert-Equal $wFast.switched $false 'Group3 Wait-InlineEditFocusReady 0ms fast-path on Edit'
[WindowsComputerUseNative]::FocusedEditQueue.Enqueue(1201)
[WindowsComputerUseNative]::FocusedEditQueue.Enqueue(1202)
$wSwitch = Wait-InlineEditFocusReady -FrontHwnd ([IntPtr]1200) -CurrentFocusHwnd 1201 -IsBatchStep $true
Assert-Equal $wSwitch.switched $true 'Group3 Wait-InlineEditFocusReady detects delayed inline Edit'
Assert-Equal $wSwitch.hwnd 1202 'Group3 Wait-InlineEditFocusReady returns Edit HWND 1202'

# Explorer clipboard paste: starts on DirectUIHWND/ListItem, Type-Text pastes into newly spawned Edit 1202 ONCE -> verified=true, 0 double-paste!
$expListItem = New-Object W8Fix.Automation.AutomationElement 1201
$expListItem.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.ListItem'
$expListItem.Cached.Name = '新建文件夹'; $expListItem.Cached.NativeWindowHandle = 1201; $expListItem.Cached.ProcessId = 120
$expListItem.HasValuePattern = $true; $expListItem.ValuePatternText = '新建文件夹'
$expEditEl = New-Object W8Fix.Automation.AutomationElement 1202
$expEditEl.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Edit'
$expEditEl.Cached.Name = '编辑'; $expEditEl.Cached.ClassName = 'Edit'; $expEditEl.Cached.NativeWindowHandle = 1202; $expEditEl.Cached.ProcessId = 120
$expEditEl.HasValuePattern = $true; $expEditEl.ValuePatternText = ''
[W8Fix.Automation.AutomationElement]::Handles[1201] = $expListItem
[W8Fix.Automation.AutomationElement]::Handles[1202] = $expEditEl
[W8Fix.Automation.AutomationElement]::FocusedElement = $expListItem
[WindowsComputerUseNative]::FocusedEditHwnd = 1201
$script:TypeTextCalls = 0
$script:EditBuffer = ''
function Type-Text {
  param([string]$Text, [bool]$RestoreClipboard = $true)
  $script:TypeTextCalls++
  # Simulate Explorer spawning Edit 1202 right as Type-Text dispatches paste
  [WindowsComputerUseNative]::FocusedEditHwnd = 1202
  [W8Fix.Automation.AutomationElement]::FocusedElement = $expEditEl
  $script:EditBuffer += $Text
  $expEditEl.ValuePatternText = $script:EditBuffer
  $script:LastPasteTargetHwnd = [int64]1202
  $script:LastPasteAnonymousRendered = $false
  $script:LastPasteTextRendered = $true
  $script:LastPasteInfo = @{ clipboardRequested = $true; clipboardPasteCompleted = $false; clipboardAnonymousRendered = $false; clipboardTextRendered = $true; clipboardRestored = $true; clipboardRestoreFailed = $false; clipboardRequestWindow = [int64]1202; clipboardRequestProcessId = [uint32]120 }
}
function Get-ObservationWindow { param($InputObject, $Scope='active_window') return @{ nativeWindowHandle = [int64]1200; processId = [uint32]120; name = 'Temp'; className = 'CabinetWClass' } }
function Assert-WindowIdentity { param($InputObject, $Target) }
function Get-ElementReadbackText {
  param($Element, $Hwnd = 0)
  if ($Hwnd -eq 1202) { return $expEditEl.ValuePatternText }
  if ($null -ne $Element) {
    $vp = $null
    if ($Element.TryGetCurrentPattern([W8Fix.Automation.ValuePattern]::Pattern, [ref]$vp)) { return $vp.Current.Value }
  }
  return $null
}
$ttRes = Invoke-Action 'type_text' ([pscustomobject]@{ nativeWindowHandle = 1200; text = 'Data'; method = 'clipboard' })
Assert-Equal $script:TypeTextCalls 1 'Group3 Explorer clipboard type_text MUST call Type-Text exactly ONCE (no DataData double-paste)'
Assert-Equal $script:EditBuffer 'Data' 'Group3 Explorer Edit holds Data, not DataData'
Assert-Equal $ttRes.verified $true 'Group3 Explorer clipboard type_text returns verified=true'
Assert-Equal $ttRes.verification 'observed' 'Group3 Explorer clipboard type_text returns verification=observed'

# Anonymous render with no readback -> verification='sent' (not unconfirmed)
$noReadEdit = New-Object W8Fix.Automation.AutomationElement 1205
$noReadEdit.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Edit'; $noReadEdit.Cached.ProcessId = 120; $noReadEdit.HasValuePattern = $false
[W8Fix.Automation.AutomationElement]::FocusedElement = $noReadEdit
[WindowsComputerUseNative]::FocusedEditHwnd = 0
function Type-Text {
  param([string]$Text, [bool]$RestoreClipboard = $true)
  $script:LastPasteTargetHwnd = [int64]0
  $script:LastPasteAnonymousRendered = $true
  $script:LastPasteTextRendered = $true
  $script:LastPasteInfo = @{ clipboardRequested = $false; clipboardPasteCompleted = $false; clipboardAnonymousRendered = $true; clipboardTextRendered = $true; clipboardRestored = $true; clipboardRestoreFailed = $false; clipboardRequestWindow = [int64]0; clipboardRequestProcessId = [uint32]0 }
}
$anonRes = Invoke-Action 'type_text' ([pscustomobject]@{ nativeWindowHandle = 1200; text = 'Hello'; method = 'clipboard' })
Assert-Equal $anonRes.verification 'sent' 'Group3 anonymous clipboard render reports verification=sent'
Assert-Equal ($anonRes.Contains('verified')) $false 'Group3 anonymous render must not set verified=false'

# --- Group 4: Test-IsShellChromeWindow (XamlExplorerHostIslandWindow) + Noise Popup Filtering ---
[WindowsComputerUseNative]::Reset()
$wIsland = New-Object WindowsComputerUseNative+WinRec; $wIsland.Hwnd = 1300; $wIsland.Pid = 130; $wIsland.ClassName = 'XamlExplorerHostIslandWindow'
$wMain4 = New-Object WindowsComputerUseNative+WinRec; $wMain4.Hwnd = 1301; $wMain4.Pid = 131; $wMain4.Title = 'App4'; $wMain4.ClassName = 'App4Cls'
$wUser4 = New-Object WindowsComputerUseNative+WinRec; $wUser4.Hwnd = 1302; $wUser4.Pid = 132; $wUser4.Title = 'User4'; $wUser4.ClassName = 'User4Cls'
$wIme = New-Object WindowsComputerUseNative+WinRec; $wIme.Hwnd = 1303; $wIme.Pid = 131; $wIme.Title = ''; $wIme.ClassName = 'SoPY_Status'
$wCef = New-Object WindowsComputerUseNative+WinRec; $wCef.Hwnd = 1304; $wCef.Pid = 131; $wCef.Title = ''; $wCef.ClassName = 'CEF-OSC-WIDGET'
[WindowsComputerUseNative]::Wins[1300] = $wIsland
[WindowsComputerUseNative]::Wins[1301] = $wMain4
[WindowsComputerUseNative]::Wins[1302] = $wUser4
[WindowsComputerUseNative]::Wins[1303] = $wIme
[WindowsComputerUseNative]::Wins[1304] = $wCef
Assert-Equal (Test-IsShellChromeWindow 1300) $true 'Group4 XamlExplorerHostIslandWindow treated as shell chrome'
# Noise popups must NOT keep foreground in Complete-BorrowedInput and must NOT emit popupOpened in Add-ActionMicroProbe
[WindowsComputerUseNative]::Front = 1301
$baseNoise = Capture-ActionBaseline -Hwnd 1301
[WindowsComputerUseNative]::Popups.Add(1303)
[WindowsComputerUseNative]::Popups.Add(1304)
$stNoise = @{ user = [int64]1302; target = [int64]1301; borrowed = $true; keep = $false; drain = $false; procId = [uint32]131; popups = @(); cursor = (New-Object WindowsComputerUseNative+POINT); moved = $null }
$resNoise = [ordered]@{ ok = $true; action = 'click' }
Complete-BorrowedInput $stNoise $resNoise
Assert-Equal ([WindowsComputerUseNative]::Front) 1302 'Group4 SoPY_Status/CEF-OSC-WIDGET noise popups do NOT block foreground restore'
Add-ActionMicroProbe -Baseline $baseNoise -Result $resNoise -Hwnd 1301
Assert-Equal ($resNoise.Contains('popupOpened')) $false 'Group4 noise popups do NOT trigger popupOpened'
Assert-Equal ($resNoise.Contains('openedPopups')) $false 'Group4 noise popups do NOT populate openedPopups'

# --- Group 5: v7 Confirmation Signals (stateChanged, windowClosed, popupOpened, openedPopups, focusChanged, UWP CoreWindow PID, modalButtons, borrowed timing) ---
[WindowsComputerUseNative]::Reset()
$wUwp = New-Object WindowsComputerUseNative+WinRec; $wUwp.Hwnd = 1400; $wUwp.Pid = 140; $wUwp.Title = 'Calculator'; $wUwp.ClassName = 'ApplicationFrameWindow'
$wUwpPop = New-Object WindowsComputerUseNative+WinRec; $wUwpPop.Hwnd = 1401; $wUwpPop.Pid = 149; $wUwpPop.Title = 'Menu'; $wUwpPop.ClassName = 'PopupMenu'
$wBgUser = New-Object WindowsComputerUseNative+WinRec; $wBgUser.Hwnd = 1410; $wBgUser.Pid = 141; $wBgUser.Title = 'UserIDE'; $wBgUser.ClassName = 'IDEWin'
[WindowsComputerUseNative]::Wins[1400] = $wUwp
[WindowsComputerUseNative]::Wins[1401] = $wUwpPop
[WindowsComputerUseNative]::Wins[1410] = $wBgUser
[WindowsComputerUseNative]::UwpCorePids[1400] = [uint32]149
[WindowsComputerUseNative]::PopupsByPid[[uint32]140] = New-Object 'System.Collections.Generic.List[long]'
[WindowsComputerUseNative]::PopupsByPid[[uint32]149] = New-Object 'System.Collections.Generic.List[long]'
[WindowsComputerUseNative]::Front = 1400

# UWP CoreWindow PID popupOpened + openedPopups + stateChanged=$false when unchanged
$uwpTog = New-Object W8Fix.Automation.AutomationElement 1420
$uwpTog.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.CheckBox'; $uwpTog.Cached.Name = 'Keep on top'; $uwpTog.Cached.ProcessId = 149
$uwpTog.CachedProps['Toggle.ToggleState'] = [W8Fix.Automation.ToggleState]::Off
$baseUwp = Capture-ActionBaseline -Hwnd 1400 -Element $uwpTog
[WindowsComputerUseNative]::PopupsByPid[[uint32]149].Add(1401)
$resUwp = [ordered]@{ ok = $true; action = 'click' }
Add-ActionMicroProbe -Baseline $baseUwp -Result $resUwp -Hwnd 1400 -Element $uwpTog
Assert-Equal $resUwp['popupOpened'] $true 'Group5 structured popupOpened=true emitted for UWP CoreWindow PID popup'
Assert-Equal $resUwp['openedPopups'].Count 1 'Group5 structured openedPopups array populated'
Assert-Equal $resUwp['openedPopups'][0].hwnd 1401 'Group5 openedPopups[0].hwnd matches UWP popup'
Assert-Equal $resUwp['stateChanged'] $false 'Group5 stateChanged explicitly false when toggleState unchanged'

# windowClosed=true when visible window closes
$baseClose = Capture-ActionBaseline -Hwnd 1400
[WindowsComputerUseNative]::Wins.Remove(1400) | Out-Null
$resClosed = [ordered]@{ ok = $true; action = 'click' }
Add-ActionMicroProbe -Baseline $baseClose -Result $resClosed -Hwnd 1400
Assert-Equal $resClosed['windowClosed'] $true 'Group5 windowClosed=true emitted when visible window disappears'

# Borrowed foreground timing: starts in background -> Start-Input updates baseline -> Complete-BorrowedInput snapshots focus + inProcessDialogOpened + modalButtons before restore
[WindowsComputerUseNative]::Wins[1400] = $wUwp
[WindowsComputerUseNative]::PopupsByPid[[uint32]149].Clear()
[WindowsComputerUseNative]::Front = 1410 # Target 1400 is in background!
$docEl5 = New-Object W8Fix.Automation.AutomationElement 1430
$docEl5.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Document'; $docEl5.Cached.Name = 'Canvas'; $docEl5.Cached.ProcessId = 149
$dlgWin5 = New-Object W8Fix.Automation.AutomationElement 1431
$dlgWin5.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Window'; $dlgWin5.Cached.Name = '是否要保存?'; $dlgWin5.Cached.ProcessId = 149
$btnSave5 = New-Object W8Fix.Automation.AutomationElement 1432; $btnSave5.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Button'; $btnSave5.Cached.Name = '保存'; $btnSave5.Cached.ProcessId = 149
$btnDont5 = New-Object W8Fix.Automation.AutomationElement 1433; $btnDont5.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Button'; $btnDont5.Cached.Name = '不保存'; $btnDont5.Cached.ProcessId = 149
$btnCan5 = New-Object W8Fix.Automation.AutomationElement 1434; $btnCan5.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Button'; $btnCan5.Cached.Name = '取消'; $btnCan5.Cached.ProcessId = 149
$dlgWin5.AddChild($btnSave5); $dlgWin5.AddChild($btnDont5); $dlgWin5.AddChild($btnCan5)
$baseBor = Capture-ActionBaseline -Hwnd 1400
Assert-Equal $baseBor.capturedInBackground $true 'Group5 baseline records capturedInBackground=true'
[W8Fix.Automation.AutomationElement]::FocusedElement = $docEl5
$stBor = Start-Input -InputObject ([pscustomobject]@{ nativeWindowHandle = 1400 }) -Hwnd 1400 -Baseline $baseBor
Assert-Equal $baseBor.capturedInBackground $false 'Group5 Start-Input refreshed focus baseline after foreground switch'
Assert-Equal ($baseBor.beforeFocusSig -match 'Document') $true 'Group5 post-switch baseline captured Document focus'
# Simulate action opening in-process save dialog
[W8Fix.Automation.AutomationElement]::FocusedElement = $btnSave5
$resBor = [ordered]@{ ok = $true; action = 'keypress' }
Complete-BorrowedInput $stBor $resBor
Assert-Equal ([WindowsComputerUseNative]::Front) 1400 'Group5 Complete-BorrowedInput keeps target in front when pre-restore snapshot finds inProcessDialogOpened'
# Simulate foreground already returned to 1410 to also verify Add-ActionMicroProbe consumes preRestoreFocusSnapshot
[WindowsComputerUseNative]::Front = 1410
Add-ActionMicroProbe -Baseline $baseBor -Result $resBor -Hwnd 1400
Assert-Equal $resBor['focusChanged'] $true 'Group5 focusChanged=true surfaced from preRestoreFocusSnapshot'
Assert-Equal $resBor['inProcessDialogOpened']['name'] '是否要保存?' 'Group5 inProcessDialogOpened surfaced'
Assert-Equal ($resBor['modalButtons'] -join ',') '保存,不保存,取消' 'Group5 modalButtons attached for inProcessDialogOpened'

# --- Group 6A: Convert-ElementInfo compact ComboBox uses ReadComboBoxText ---
[WindowsComputerUseNative]::ComboTexts[1501] = 'UTF-8'
$cbCompact = New-Object W8Fix.Automation.AutomationElement 1501
$cbCompact.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.ComboBox'
$cbCompact.Cached.Name = '编码:'; $cbCompact.Cached.NativeWindowHandle = 1501
$cbCompactInfo = Convert-ElementInfo -Element $cbCompact -DetailLevel 'compact'
Assert-Equal $cbCompactInfo['value'] 'UTF-8' 'Group6 compact ComboBox reads ReadComboBoxText without ValuePattern'

# --- Group 6B: close_window skips empty shell '弹出窗口' and returns real '是否要保存?' with buttons ---
[WindowsComputerUseNative]::Reset()
$wCw = New-Object WindowsComputerUseNative+WinRec; $wCw.Hwnd = 1600; $wCw.Pid = 160; $wCw.Title = '无标题 - 记事本'; $wCw.ClassName = 'Notepad'
[WindowsComputerUseNative]::Wins[1600] = $wCw
$cwRoot = New-Object W8Fix.Automation.AutomationElement 1600
$cwRoot.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Window'; $cwRoot.Cached.Name = '无标题 - 记事本'; $cwRoot.Cached.NativeWindowHandle = 1600
$cwEmptyPopup = New-Object W8Fix.Automation.AutomationElement 1601
$cwEmptyPopup.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Window'; $cwEmptyPopup.Cached.Name = '弹出窗口'
$cwZeroBtnWin = New-Object W8Fix.Automation.AutomationElement 1602
$cwZeroBtnWin.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Window'; $cwZeroBtnWin.Cached.Name = 'EmptyHelperWindow'
$cwRealDlg = New-Object W8Fix.Automation.AutomationElement 1603
$cwRealDlg.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Window'; $cwRealDlg.Cached.Name = '是否要保存?'
$cwBtn1 = New-Object W8Fix.Automation.AutomationElement 1604; $cwBtn1.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Button'; $cwBtn1.Cached.Name = '保存'; $cwBtn1.Cached.AutomationId = 'PrimaryButton'
$cwBtn2 = New-Object W8Fix.Automation.AutomationElement 1605; $cwBtn2.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Button'; $cwBtn2.Cached.Name = '不保存'; $cwBtn2.Cached.AutomationId = 'SecondaryButton'
$cwRealDlg.AddChild($cwBtn1); $cwRealDlg.AddChild($cwBtn2)
$cwRoot.AddChild($cwEmptyPopup); $cwRoot.AddChild($cwZeroBtnWin); $cwRoot.AddChild($cwRealDlg)
[W8Fix.Automation.AutomationElement]::Handles[1600] = $cwRoot
function Resolve-TargetHwnd { param($InputObject) return [int64](Get-Prop $InputObject 'nativeWindowHandle' 0) }
$cwRes = Invoke-Action 'close_window' ([pscustomobject]@{ nativeWindowHandle = 1600 })
Assert-Equal $cwRes.modalDialogDetected $true 'Group6 close_window detects real save dialog'
Assert-Equal $cwRes.modalDialogTitle '是否要保存?' 'Group6 close_window skips 弹出窗口 and 0-button windows'
Assert-Equal (($cwRes.modalButtons | ForEach-Object { $_.name }) -join ',') '保存,不保存' 'Group6 close_window returns real dialog buttons'

# --- Group 6C: wait_for(condition:text, scope:desktop) exits cleanly instead of overshooting slow OCR ---
$script:SlowOcrCalls = 0
$origInvokeAction = Get-Item function:script:Invoke-Action
$waitAst = $uiaAst.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Invoke-Action' }, $true)
# Intercept inner 'ocr' call inside wait_for by wrapping Invoke-Action
$innerInvokeScript = [scriptblock]::Create($waitAst.Extent.Text.Replace('System.Windows.Automation', 'W8Fix.Automation').Replace('System.Windows.Point', 'W8Fix.Point').Replace('function Invoke-Action', 'function script:Invoke-Action-Real'))
. $innerInvokeScript
function script:Invoke-Action {
  param([string]$Action, [object]$inputObject = $null)
  if ($Action -eq 'ocr') {
    $script:SlowOcrCalls++
    Start-Sleep -Milliseconds 250
    return [ordered]@{ ok = $true; action = 'ocr'; matched = @(); occludedPossible = $false }
  }
  return (Invoke-Action-Real $Action $inputObject)
}
$wfRes = Invoke-Action 'wait_for' ([pscustomobject]@{ condition = 'text'; scope = 'desktop'; query = 'NeverFound'; timeoutMs = 350; intervalMs = 50 })
Assert-Equal $script:SlowOcrCalls 1 'Group6 wait_for(text) exits after 1 slow OCR attempt instead of starting doomed 2nd attempt'
Assert-Equal $wfRes.timedOut $true 'Group6 wait_for(text) reports timedOut=true'
if ($wfRes.waitedMs -gt 480) { throw "Group6 wait_for(text) overshot budget: waited=$($wfRes.waitedMs)ms" }

# --- Group 6D: launch_app behavioral contract (symmetric cloak/zero-alpha, ignore SoPY_Status/disabled/empty-title, existingMatchingWindows) ---
[WindowsComputerUseNative]::Reset()
$wPreCloaked = New-Object WindowsComputerUseNative+WinRec; $wPreCloaked.Hwnd = 1701; $wPreCloaked.Pid = 1700; $wPreCloaked.Title = 'Notepad'; $wPreCloaked.ClassName = 'Notepad'; $wPreCloaked.Cloaked = 1
$wSopyNoise = New-Object WindowsComputerUseNative+WinRec; $wSopyNoise.Hwnd = 1702; $wSopyNoise.Pid = 1700; $wSopyNoise.Title = 'IME'; $wSopyNoise.ClassName = 'SoPY_Status'; $wSopyNoise.Visible = $false
$wEmptyNoise = New-Object WindowsComputerUseNative+WinRec; $wEmptyNoise.Hwnd = 1703; $wEmptyNoise.Pid = 1700; $wEmptyNoise.Title = ''; $wEmptyNoise.ClassName = 'HelperWin'; $wEmptyNoise.Visible = $false
$wDisabledNoise = New-Object WindowsComputerUseNative+WinRec; $wDisabledNoise.Hwnd = 1704; $wDisabledNoise.Pid = 1700; $wDisabledNoise.Title = 'DisabledSplash'; $wDisabledNoise.ClassName = 'SplashCls'; $wDisabledNoise.Visible = $false; $wDisabledNoise.Enabled = $false
[WindowsComputerUseNative]::Wins[1701] = $wPreCloaked
[WindowsComputerUseNative]::Wins[1702] = $wSopyNoise
[WindowsComputerUseNative]::Wins[1703] = $wEmptyNoise
[WindowsComputerUseNative]::Wins[1704] = $wDisabledNoise
function Resolve-LaunchTarget { param($Raw) return @{ target = 'C:\Windows\System32\notepad.exe'; kind = 'file' } }
$prevBgDesk = $env:WCU_BACKGROUND_DESKTOP
try {
  $env:WCU_BACKGROUND_DESKTOP = '1'
  # Case 1: Noise windows appear + pre-existing cloaked window 1701 uncloaks -> ONLY 1701 observed (noise ignored, symmetric cloak snapshot works!)
  [WindowsComputerUseNative]::OnLaunchCallback = [Action]{
    [WindowsComputerUseNative]::Wins[1702].Visible = $true
    [WindowsComputerUseNative]::Wins[1703].Visible = $true
    [WindowsComputerUseNative]::Wins[1704].Visible = $true
    [WindowsComputerUseNative]::Wins[1701].Cloaked = 0
  }
  $lRes1 = Invoke-LaunchApp ([pscustomobject]@{ target = 'notepad.exe'; waitMs = 300 })
  Assert-Equal $lRes1.verification 'observed' 'Group6 launch_app observes uncloaked pre-existing window'
  Assert-Equal $lRes1.observedNewWindows.Count 1 'Group6 launch_app filters out SoPY_Status/empty-title/disabled windows'
  Assert-Equal $lRes1.nativeWindowHandle 1701 'Group6 launch_app returns uncloaked window 1701'

  # Case 2: 0 newly visible windows -> surfaces existingMatchingWindows (reused or newly cloaked)
  [WindowsComputerUseNative]::Wins[1701].Cloaked = 0 # already visible before launch
  [WindowsComputerUseNative]::Wins[1702].Visible = $false
  [WindowsComputerUseNative]::Wins[1703].Visible = $false
  [WindowsComputerUseNative]::Wins[1704].Visible = $false
  [WindowsComputerUseNative]::OnLaunchCallback = $null
  $script:WinListCalls = 0
  $script:MockWinResponses = @(
    ,@(@{ name = '无标题 - 记事本'; className = 'Notepad'; processName = 'notepad.exe'; nativeWindowHandle = 1701; processId = 1700; cloaked = $false; boundingBox = @{ width = 800; height = 600 } })
  )
  $lRes2 = Invoke-LaunchApp ([pscustomobject]@{ target = 'notepad.exe'; waitMs = 50 })
  Assert-Equal $lRes2.verification 'dispatched' 'Group6 launch_app with reused window keeps verification=dispatched'
  Assert-Equal $lRes2.observedNewWindows.Count 0 'Group6 launch_app has 0 newly visible windows'
  Assert-Equal ($lRes2.Contains('existingMatchingWindows')) $true 'Group6 launch_app surfaces existingMatchingWindows when observed=0'
  Assert-Equal $lRes2.existingMatchingWindows[0].nativeWindowHandle 1701 'Group6 existingMatchingWindows includes reused notepad window'
} finally {
  [WindowsComputerUseNative]::OnLaunchCallback = $null
  $env:WCU_BACKGROUND_DESKTOP = $prevBgDesk
}
$out['iter1Fixes'] = $true

# ============================================================================
# TEST ITER2-W3: Surgical Fixes 3A, 3B, 3C, 3D
# ============================================================================

# --- Fix 3A.1: Plain XAML Button click skips 50ms sleep + 2nd probe pass; $didFocusChange skips 2nd pass; stateful expand/toggle keeps 50ms settle ---
[WindowsComputerUseNative]::Reset()
$wCalcXaml = New-Object WindowsComputerUseNative+WinRec; $wCalcXaml.Hwnd = 2100; $wCalcXaml.Pid = 210; $wCalcXaml.Title = 'Calculator'; $wCalcXaml.ClassName = 'ApplicationFrameWindow'
$wUser3A = New-Object WindowsComputerUseNative+WinRec; $wUser3A.Hwnd = 2199; $wUser3A.Pid = 219; $wUser3A.Title = 'UserIDE'; $wUser3A.ClassName = 'IDEWin'
[WindowsComputerUseNative]::Wins[2100] = $wCalcXaml
[WindowsComputerUseNative]::Wins[2199] = $wUser3A
[WindowsComputerUseNative]::Front = 2100

$plainBtn = New-Object W8Fix.Automation.AutomationElement 2101
$plainBtn.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Button'
$plainBtn.Cached.Name = 'Five'; $plainBtn.Cached.AutomationId = 'num5Button'; $plainBtn.Cached.ProcessId = 210
[W8Fix.Automation.AutomationElement]::FocusedElement = $plainBtn
$basePlain = Capture-ActionBaseline -Hwnd 2100 -Element $plainBtn
$script:RecordedSleeps3A = New-Object System.Collections.Generic.List[int]
try {
  Set-Item function:script:Start-Sleep -Value { param([int]$Milliseconds) $script:RecordedSleeps3A.Add($Milliseconds) }
  # 1) Plain Button background:Invoke click -> 0 sleeps, 1 probe pass
  $script:RecordedSleeps3A.Clear()
  [WindowsComputerUseNative]::ProbeWindowStatusCalls = 0
  $resPlain = [ordered]@{ ok = $true; action = 'click'; method = 'background:Invoke' }
  Add-ActionMicroProbe -Baseline $basePlain -Result $resPlain -Hwnd 2100 -Element $plainBtn
  Assert-Equal $script:RecordedSleeps3A.Count 0 '3A.1 plain XAML Button click must NOT sleep 50ms'
  Assert-Equal ([WindowsComputerUseNative]::ProbeWindowStatusCalls) 1 '3A.1 plain XAML Button click must run only 1 probe pass'

  # 2) Stateful CheckBox click where focus ALREADY changed -> $sawXamlChange includes $didFocusChange -> 0 sleeps
  $chkBtnA = New-Object W8Fix.Automation.AutomationElement 2102
  $chkBtnA.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.CheckBox'
  $chkBtnA.Cached.Name = 'OptA'; $chkBtnA.Cached.ProcessId = 210
  $chkBtnA.CachedProps['Toggle.ToggleState'] = [W8Fix.Automation.ToggleState]::Off
  $chkBtnB = New-Object W8Fix.Automation.AutomationElement 2103
  $chkBtnB.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Button'
  $chkBtnB.Cached.Name = 'Other'; $chkBtnB.Cached.ProcessId = 210
  [W8Fix.Automation.AutomationElement]::FocusedElement = $chkBtnB
  $baseChkFoc = Capture-ActionBaseline -Hwnd 2100 -Element $chkBtnA
  [W8Fix.Automation.AutomationElement]::FocusedElement = $chkBtnA
  $script:RecordedSleeps3A.Clear()
  $resChkFoc = [ordered]@{ ok = $true; action = 'click'; method = 'background:Toggle' }
  Add-ActionMicroProbe -Baseline $baseChkFoc -Result $resChkFoc -Hwnd 2100 -Element $chkBtnA
  Assert-Equal $resChkFoc['focusChanged'] $true '3A.1 CheckBox focusChanged detected'
  Assert-Equal $script:RecordedSleeps3A.Count 0 '3A.1 $didFocusChange in $sawXamlChange must skip 50ms settle sleep'

  # 3) Stateful invoke(action:expand) with unchanged 0ms read -> runs 50ms settle pass and captures Expanded
  $expCombo = New-Object W8Fix.Automation.AutomationElement 2104
  $expCombo.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.ComboBox'
  $expCombo.Cached.Name = 'Mode'; $expCombo.Cached.ProcessId = 210
  $expCombo.ExpandReadQueue.Enqueue([W8Fix.Automation.ExpandCollapseState]::Collapsed) # baseline
  $expCombo.ExpandReadQueue.Enqueue([W8Fix.Automation.ExpandCollapseState]::Collapsed) # pass 0
  $expCombo.ExpandReadQueue.Enqueue([W8Fix.Automation.ExpandCollapseState]::Expanded)  # pass 1
  [W8Fix.Automation.AutomationElement]::FocusedElement = $expCombo
  $baseExp = Capture-ActionBaseline -Hwnd 2100 -Element $expCombo
  $script:RecordedSleeps3A.Clear()
  $resExp = [ordered]@{ ok = $true; action = 'invoke'; elementAction = 'expand'; method = 'ExpandCollapse' }
  Add-ActionMicroProbe -Baseline $baseExp -Result $resExp -Hwnd 2100 -Element $expCombo
  Assert-Equal ($script:RecordedSleeps3A -contains 50) $true '3A.1 stateful expand with unchanged 0ms read performs 50ms settle'
  Assert-Equal $resExp['stateAfter']['expandCollapseState'] 'Expanded' '3A.1 stateful expand captures delayed Expanded state'
  Assert-Equal $resExp['stateChanged'] $true '3A.1 stateful expand sets stateChanged=true'
} finally {
  Remove-Item function:script:Start-Sleep -ErrorAction SilentlyContinue
}

# --- Fix 3A.2: Zero Get-InProcessDialogButtonLabels BFS on ordinary focus moves (including XAML host bridge & already-open dialog); tightened Invoke-Guarded ---
$script:OrigBtnLabelsFn = (Get-Item function:Get-InProcessDialogButtonLabels).ScriptBlock
$script:BtnLabelsCalls3A = 0
$script:OrigFindOvFn = (Get-Item function:Find-InProcessDialogOrOverlay).ScriptBlock
$script:FindOvCalls3A = 0
$script:FindOvBudgets3A = New-Object System.Collections.Generic.List[int]
try {
  Set-Item function:script:Get-InProcessDialogButtonLabels -Value {
    param([object]$DialogNode, [int]$BudgetMs = 80, [int]$MaxNodes = 32, [int]$MaxButtons = 8)
    $script:BtnLabelsCalls3A++
    return (& $script:OrigBtnLabelsFn -DialogNode $DialogNode -BudgetMs $BudgetMs -MaxNodes $MaxNodes -MaxButtons $MaxButtons)
  }
  Set-Item function:script:Find-InProcessDialogOrOverlay -Value {
    param([object]$Element, [long]$RootHwnd = 0, [string]$WinClass = '', [string]$RootTitle = '', [string]$AltRootTitle = '', [string]$BaselineFocusType = '', [string]$BaselineContainerSig = '', [int]$MaxHops = 5, [int]$BudgetMs = 20)
    $script:FindOvCalls3A++
    $script:FindOvBudgets3A.Add($BudgetMs)
    return (& $script:OrigFindOvFn -Element $Element -RootHwnd $RootHwnd -WinClass $WinClass -RootTitle $RootTitle -AltRootTitle $AltRootTitle -BaselineFocusType $BaselineFocusType -BaselineContainerSig $BaselineContainerSig -MaxHops $MaxHops -BudgetMs $BudgetMs)
  }
  # Ordinary focus move between buttons under DesktopWindowXamlSource (WinUI 3 host bridge) -> 0 dialog button BFS calls!
  $xamlBridge = New-Object W8Fix.Automation.AutomationElement 2110
  $xamlBridge.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Window'
  $xamlBridge.Cached.ClassName = 'Microsoft.UI.Content.DesktopChildSiteBridge'
  $xamlBridge.Cached.Name = 'DesktopWindowXamlSource'; $xamlBridge.Cached.ProcessId = 210
  $bA = New-Object W8Fix.Automation.AutomationElement 2111
  $bA.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Button'; $bA.Cached.Name = 'BtnA'; $bA.Cached.ProcessId = 210
  $bB = New-Object W8Fix.Automation.AutomationElement 2112
  $bB.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Button'; $bB.Cached.Name = 'BtnB'; $bB.Cached.ProcessId = 210
  $xamlBridge.AddChild($bA); $xamlBridge.AddChild($bB)
  [W8Fix.Automation.AutomationElement]::FocusedElement = $bA
  $baseOrd = Capture-ActionBaseline -Hwnd 2100 -Element $bB
  [W8Fix.Automation.AutomationElement]::FocusedElement = $bB
  $script:BtnLabelsCalls3A = 0
  $resOrd = [ordered]@{ ok = $true; action = 'click'; method = 'background:Invoke' }
  Add-ActionMicroProbe -Baseline $baseOrd -Result $resOrd -Hwnd 2100 -Element $bB
  Assert-Equal $resOrd['focusChanged'] $true '3A.2 ordinary focus move still reports focusChanged=true'
  Assert-Equal ($resOrd.Contains('inProcessDialogOpened')) $false '3A.2 XAML host bridge must NOT false-trigger inProcessDialogOpened'
  Assert-Equal $script:BtnLabelsCalls3A 0 '3A.2 ordinary focus move must perform 0 Get-InProcessDialogButtonLabels BFS calls'

  # Ordinary focus move inside an ALREADY-OPEN ContentDialog -> 0 dialog button BFS calls!
  $existingCd = New-Object W8Fix.Automation.AutomationElement 2115
  $existingCd.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Pane'
  $existingCd.Cached.ClassName = 'ContentDialog'; $existingCd.Cached.Name = 'Resize'; $existingCd.Cached.ProcessId = 210
  $cdField1 = New-Object W8Fix.Automation.AutomationElement 2116; $cdField1.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Edit'; $cdField1.Cached.Name = 'Width'; $cdField1.Cached.ProcessId = 210
  $cdField2 = New-Object W8Fix.Automation.AutomationElement 2117; $cdField2.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Edit'; $cdField2.Cached.Name = 'Height'; $cdField2.Cached.ProcessId = 210
  $existingCd.AddChild($cdField1); $existingCd.AddChild($cdField2)
  [W8Fix.Automation.AutomationElement]::FocusedElement = $cdField1
  $baseSameDlg = Capture-ActionBaseline -Hwnd 2100 -Element $cdField2
  [W8Fix.Automation.AutomationElement]::FocusedElement = $cdField2
  $script:BtnLabelsCalls3A = 0
  $resSameDlg = [ordered]@{ ok = $true; action = 'click'; method = 'sendinput' }
  Add-ActionMicroProbe -Baseline $baseSameDlg -Result $resSameDlg -Hwnd 2100 -Element $cdField2
  Assert-Equal ($resSameDlg.Contains('inProcessDialogOpened')) $false '3A.2 focus move inside pre-existing ContentDialog must NOT re-trigger inProcessDialogOpened'
  Assert-Equal $script:BtnLabelsCalls3A 0 '3A.2 focus move inside pre-existing ContentDialog must perform 0 Get-InProcessDialogButtonLabels calls'

  # Genuine NEW ContentDialog opened -> DOES call Get-InProcessDialogButtonLabels once!
  $newCd = New-Object W8Fix.Automation.AutomationElement 2120
  $newCd.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Pane'
  $newCd.Cached.ClassName = 'ContentDialog'; $newCd.Cached.Name = 'Confirm'; $newCd.Cached.ProcessId = 210
  $newCdBtn = New-Object W8Fix.Automation.AutomationElement 2121; $newCdBtn.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Button'; $newCdBtn.Cached.Name = 'OK'; $newCdBtn.Cached.ProcessId = 210
  $newCd.AddChild($newCdBtn)
  [W8Fix.Automation.AutomationElement]::FocusedElement = $bA
  $baseNewDlg = Capture-ActionBaseline -Hwnd 2100 -Element $bA
  [W8Fix.Automation.AutomationElement]::FocusedElement = $newCdBtn
  $script:BtnLabelsCalls3A = 0
  $resNewDlg = [ordered]@{ ok = $true; action = 'click'; method = 'background:Invoke' }
  Add-ActionMicroProbe -Baseline $baseNewDlg -Result $resNewDlg -Hwnd 2100 -Element $bA
  Assert-Equal $resNewDlg['inProcessDialogOpened']['name'] 'Confirm' '3A.2 genuine new ContentDialog triggers inProcessDialogOpened'
  Assert-Equal $script:BtnLabelsCalls3A 1 '3A.2 genuine new ContentDialog calls Get-InProcessDialogButtonLabels once'
  Assert-Equal ($resNewDlg['modalButtons'] -join ',') 'OK' '3A.2 genuine new ContentDialog populates modalButtons'

  # Invoke-Guarded: (a) stayed in background -> 0 Find-InProcessDialogOrOverlay calls;
  # (b) came forward with focus still on invoked element -> fast early exit (0 Find-InProcessDialogOrOverlay calls) & restores foreground;
  # (c) came forward into new ContentDialog -> calls Find-InProcessDialogOrOverlay with BudgetMs=20 & keeps foreground!
  $script:WcuLowDisruption = $false
  [WindowsComputerUseNative]::Front = 2199
  $script:FindOvCalls3A = 0
  $null = Invoke-Guarded { 'Invoke' } $bA 2100
  Assert-Equal $script:FindOvCalls3A 0 '3A.2 Invoke-Guarded skips Find-InProcessDialogOrOverlay when window did not come forward'

  [WindowsComputerUseNative]::Front = 2199
  $script:FindOvCalls3A = 0
  $null = Invoke-Guarded { [WindowsComputerUseNative]::Front = 2100; [W8Fix.Automation.AutomationElement]::FocusedElement = $bA; 'Invoke' } $bA 2100
  Assert-Equal $script:FindOvCalls3A 0 '3A.2 Invoke-Guarded fast early-exits when focus remained on invoked element'
  Assert-Equal ([WindowsComputerUseNative]::Front) 2199 '3A.2 Invoke-Guarded returns foreground to user when no dialog opened'

  [WindowsComputerUseNative]::Front = 2199
  $script:FindOvCalls3A = 0; $script:FindOvBudgets3A.Clear()
  $null = Invoke-Guarded { [WindowsComputerUseNative]::Front = 2100; [W8Fix.Automation.AutomationElement]::FocusedElement = $newCdBtn; 'Invoke' } $bA 2100
  Assert-Equal $script:FindOvCalls3A 1 '3A.2 Invoke-Guarded runs Find-InProcessDialogOrOverlay once when window came forward onto different element'
  Assert-Equal $script:FindOvBudgets3A[0] 20 '3A.2 Invoke-Guarded tightens Find-InProcessDialogOrOverlay budget to 20ms'
  Assert-Equal ([WindowsComputerUseNative]::Front) 2100 '3A.2 Invoke-Guarded keeps foreground when new ContentDialog opened'
} finally {
  Set-Item function:script:Get-InProcessDialogButtonLabels -Value $script:OrigBtnLabelsFn
  Set-Item function:script:Find-InProcessDialogOrOverlay -Value $script:OrigFindOvFn
}

# --- Fix 3B: UWP CoreWindow GA_ROOT family & target canonicalization ---
[WindowsComputerUseNative]::Reset()
$wFrame1 = New-Object WindowsComputerUseNative+WinRec; $wFrame1.Hwnd = 12264102; $wFrame1.Pid = 1200; $wFrame1.Title = '计算器'; $wFrame1.ClassName = 'ApplicationFrameWindow'
$wCore1  = New-Object WindowsComputerUseNative+WinRec; $wCore1.Hwnd = 271408; $wCore1.Pid = 5000; $wCore1.Title = '计算器'; $wCore1.ClassName = 'Windows.UI.Core.CoreWindow'
$wSink1  = New-Object WindowsComputerUseNative+WinRec; $wSink1.Hwnd = 271409; $wSink1.Pid = 1200; $wSink1.Title = ''; $wSink1.ClassName = 'ApplicationFrameInputSinkWindow'
$wCoreSib = New-Object WindowsComputerUseNative+WinRec; $wCoreSib.Hwnd = 271999; $wCoreSib.Pid = 5000; $wCoreSib.Title = 'Popup'; $wCoreSib.ClassName = 'PopupCls'
$wFrame2 = New-Object WindowsComputerUseNative+WinRec; $wFrame2.Hwnd = 22264102; $wFrame2.Pid = 1200; $wFrame2.Title = '设置'; $wFrame2.ClassName = 'ApplicationFrameWindow'
[WindowsComputerUseNative]::Wins[12264102] = $wFrame1
[WindowsComputerUseNative]::Wins[271408] = $wCore1
[WindowsComputerUseNative]::Wins[271409] = $wSink1
[WindowsComputerUseNative]::Wins[271999] = $wCoreSib
[WindowsComputerUseNative]::Wins[22264102] = $wFrame2
[WindowsComputerUseNative]::RootOf[271408] = 12264102
[WindowsComputerUseNative]::RootOf[271409] = 12264102
[WindowsComputerUseNative]::Styles[271408] = 0x40000000
[WindowsComputerUseNative]::Styles[271409] = 0x40000000
[WindowsComputerUseNative]::UwpCorePids[12264102] = [uint32]5000
[WindowsComputerUseNative]::UwpCorePids[22264102] = [uint32]6000

Assert-Equal (Test-SameWindowFamily -ElementHwnd 271408 -TargetHwnd 12264102) $true '3B child CoreWindow 271408 belongs to host ApplicationFrameWindow 12264102 family'
Assert-Equal (Test-SameWindowFamily -ElementHwnd 12264102 -TargetHwnd 271408) $true '3B symmetric ApplicationFrameWindow <-> child CoreWindow family match'
Assert-Equal (Test-SameWindowFamily -ElementHwnd 271999 -TargetHwnd 12264102) $false '3B unowned sibling window of calculatorapp.exe PID 5000 must NOT bypass ApplicationFrameWindow isolation'
Assert-Equal (Test-SameWindowFamily -ElementHwnd 12264102 -TargetHwnd 22264102) $false '3B two distinct ApplicationFrameWindow instances are NOT same family'
Assert-Equal (Test-SameWindowFamily -ElementHwnd 271408 -TargetHwnd 22264102) $false '3B Calculator CoreWindow is NOT in Settings ApplicationFrameWindow family'

$selUwpA = Select-TargetWindow ([pscustomobject]@{ nativeWindowHandle = 271408 })
Assert-Equal $selUwpA.nativeWindowHandle 12264102 '3B Select-TargetWindow canonicalizes child CoreWindow 271408 -> 12264102'
$selUwpB = Select-TargetWindow ([pscustomobject]@{ nativeWindowHandle = 271408; processId = 5000 })
Assert-Equal $selUwpB.nativeWindowHandle 12264102 '3B Select-TargetWindow canonicalizes child CoreWindow + child PID 5000 -> 12264102'
$selUwpC = Select-TargetWindow ([pscustomobject]@{ nativeWindowHandle = 271409 })
Assert-Equal $selUwpC.nativeWindowHandle 12264102 '3B Select-TargetWindow canonicalizes WS_CHILD 271409 under ApplicationFrameWindow -> 12264102'

# --- Fix 3C: Explorer (CabinetWClass) inline rename F2 focus retention in quiet mode ---
[WindowsComputerUseNative]::Reset()
[WcuInputHold]::ResetGuard()
$wIde3C = New-Object WindowsComputerUseNative+WinRec; $wIde3C.Hwnd = 3100; $wIde3C.Pid = 310; $wIde3C.Title = 'IDE'; $wIde3C.ClassName = 'IDEWin'
$wCab3C = New-Object WindowsComputerUseNative+WinRec; $wCab3C.Hwnd = 3200; $wCab3C.Pid = 320; $wCab3C.Title = 'Projects'; $wCab3C.ClassName = 'CabinetWClass'
$wDui3C = New-Object WindowsComputerUseNative+WinRec; $wDui3C.Hwnd = 3201; $wDui3C.Pid = 320; $wDui3C.ClassName = 'DirectUIHWND'
$wEdt3C = New-Object WindowsComputerUseNative+WinRec; $wEdt3C.Hwnd = 3202; $wEdt3C.Pid = 320; $wEdt3C.ClassName = 'Edit'
[WindowsComputerUseNative]::Wins[3100] = $wIde3C
[WindowsComputerUseNative]::Wins[3200] = $wCab3C
[WindowsComputerUseNative]::Wins[3201] = $wDui3C
[WindowsComputerUseNative]::Wins[3202] = $wEdt3C
[WindowsComputerUseNative]::RootOf[3201] = 3200
[WindowsComputerUseNative]::RootOf[3202] = 3200
[WindowsComputerUseNative]::Front = 3100 # Explorer starts in background!
[WindowsComputerUseNative]::FocusedEditHwnd = 3201

$li3C = New-Object W8Fix.Automation.AutomationElement 3211
$li3C.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.ListItem'; $li3C.Cached.Name = 'old.txt'; $li3C.Cached.NativeWindowHandle = 3201; $li3C.Cached.ProcessId = 320
$li3C2 = New-Object W8Fix.Automation.AutomationElement 3213
$li3C2.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.ListItem'; $li3C2.Cached.Name = 'other.txt'; $li3C2.Cached.NativeWindowHandle = 3201; $li3C2.Cached.ProcessId = 320
$ed3C = New-Object W8Fix.Automation.AutomationElement 3212
$ed3C.Cached.ControlType = New-Object W8Fix.Automation.ControlType 'ControlType.Edit'; $ed3C.Cached.Name = '编辑'; $ed3C.Cached.ClassName = 'Edit'; $ed3C.Cached.NativeWindowHandle = 3202; $ed3C.Cached.ProcessId = 320
[W8Fix.Automation.AutomationElement]::Handles[3201] = $li3C
[W8Fix.Automation.AutomationElement]::Handles[3202] = $ed3C

$script:WcuLowDisruption = $true
$script:WcuHolding = $false
$baseF2 = Capture-ActionBaseline -Hwnd 3200
[W8Fix.Automation.AutomationElement]::FocusedElement = $li3C
$stF2 = Start-Input -InputObject ([pscustomobject]@{ nativeWindowHandle = 3200 }) -Hwnd 3200 -Baseline $baseF2
# Simulate F2 opening inline Win32 Edit 3202
[WindowsComputerUseNative]::FocusedEditHwnd = 3202
[W8Fix.Automation.AutomationElement]::FocusedElement = $ed3C
$resF2 = [ordered]@{ ok = $true; action = 'keypress' }
Complete-BorrowedInput $stF2 $resF2
Assert-Equal ([WindowsComputerUseNative]::Front) 3200 '3C Explorer F2 inline rename keeps foreground on CabinetWClass instead of dismissing edit box'
Assert-Equal ([WindowsComputerUseNative]::GiveCalls) 0 '3C Explorer F2 inline rename does not bounce foreground back to IDE'
if ($resF2['foreground'] -notmatch 'inline rename') { throw "3C expected inline rename foreground note, got: $($resF2['foreground'])" }
Assert-Equal ([WcuInputHold]::ArmGuardCalls) 1 '3C Explorer F2 arms WcuInputHold guard so user typing still yields immediately'
if ([string]::IsNullOrWhiteSpace([string]$resF2['userInput'])) { throw '3C Explorer F2 must attach WcuInputHold GuardNote to userInput' }

# Ordinary ListItem -> ListItem focus move in Explorer MUST still restore foreground to user IDE 3100
[WindowsComputerUseNative]::Front = 3100
[WindowsComputerUseNative]::FocusedEditHwnd = 3201
[WcuInputHold]::ResetGuard()
$baseArrow = Capture-ActionBaseline -Hwnd 3200
[W8Fix.Automation.AutomationElement]::FocusedElement = $li3C
$stArrow = Start-Input -InputObject ([pscustomobject]@{ nativeWindowHandle = 3200 }) -Hwnd 3200 -Baseline $baseArrow
[W8Fix.Automation.AutomationElement]::FocusedElement = $li3C2
$resArrow = [ordered]@{ ok = $true; action = 'keypress' }
Complete-BorrowedInput $stArrow $resArrow
Assert-Equal ([WindowsComputerUseNative]::Front) 3100 '3C ordinary ListItem move in Explorer still restores foreground to user'
Assert-Equal $resArrow['foreground'] 'returned' '3C ordinary ListItem move reports foreground=returned'

# Enter committing rename (Edit -> ListItem) MUST restore foreground to user IDE 3100
[WindowsComputerUseNative]::Front = 3100
[WindowsComputerUseNative]::FocusedEditHwnd = 3202
$baseCommit = Capture-ActionBaseline -Hwnd 3200
[W8Fix.Automation.AutomationElement]::FocusedElement = $ed3C
$stCommit = Start-Input -InputObject ([pscustomobject]@{ nativeWindowHandle = 3200 }) -Hwnd 3200 -Baseline $baseCommit
[WindowsComputerUseNative]::FocusedEditHwnd = 3201
[W8Fix.Automation.AutomationElement]::FocusedElement = $li3C
$resCommit = [ordered]@{ ok = $true; action = 'keypress' }
Complete-BorrowedInput $stCommit $resCommit
Assert-Equal ([WindowsComputerUseNative]::Front) 3100 '3C committing Explorer rename (Edit -> ListItem) restores foreground to user'
Assert-Equal $resCommit['foreground'] 'returned' '3C committing rename reports foreground=returned'
$script:WcuLowDisruption = $false

# --- Fix 3D: Invoke-LaunchApp ApplicationFrameWindow transient empty title & 50ms initial poll ---
[WindowsComputerUseNative]::Reset()
$wUwpTransient = New-Object WindowsComputerUseNative+WinRec; $wUwpTransient.Hwnd = 1750; $wUwpTransient.Pid = 1700; $wUwpTransient.Title = ''; $wUwpTransient.ClassName = 'ApplicationFrameWindow'; $wUwpTransient.Visible = $false
$wNonUwpEmpty  = New-Object WindowsComputerUseNative+WinRec; $wNonUwpEmpty.Hwnd  = 1751; $wNonUwpEmpty.Pid  = 1700; $wNonUwpEmpty.Title  = ''; $wNonUwpEmpty.ClassName  = 'HelperWindow'; $wNonUwpEmpty.Visible  = $false
[WindowsComputerUseNative]::Wins[1750] = $wUwpTransient
[WindowsComputerUseNative]::Wins[1751] = $wNonUwpEmpty
function Resolve-LaunchTarget { param($Raw) return @{ target = 'C:\Windows\System32\calc.exe'; kind = 'file' } }
$prevBg3D = $env:WCU_BACKGROUND_DESKTOP
$script:LaunchSleeps3D = New-Object System.Collections.Generic.List[int]
try {
  $env:WCU_BACKGROUND_DESKTOP = '1'
  # Window appears on the 3rd TopLevelWindows poll (initial snapshot=1, poll1=2, poll2=3 -> appears on poll 3)
  [WindowsComputerUseNative]::OnTopLevelPoll = [Action[int]]{
    param($n)
    if ($n -eq 3) {
      [WindowsComputerUseNative]::Wins[1750].Visible = $true
      [WindowsComputerUseNative]::Wins[1751].Visible = $true
    }
  }
  Set-Item function:script:Start-Sleep -Value {
    param([int]$Milliseconds)
    $script:LaunchSleeps3D.Add($Milliseconds)
    [System.Threading.Thread]::Sleep([Math]::Min($Milliseconds, 5))
  }
  $lRes3D = Invoke-LaunchApp ([pscustomobject]@{ target = 'calc.exe'; waitMs = 1500 })
  Assert-Equal $lRes3D.verification 'observed' '3D Invoke-LaunchApp observes ApplicationFrameWindow with transiently empty title'
  Assert-Equal $lRes3D.observedNewWindows.Count 1 '3D Invoke-LaunchApp includes empty-title ApplicationFrameWindow while still dropping non-UWP untitled helper'
  Assert-Equal $lRes3D.nativeWindowHandle 1750 '3D Invoke-LaunchApp returns ApplicationFrameWindow HWND 1750'
  Assert-Equal ($script:LaunchSleeps3D.Count -ge 1) $true '3D Invoke-LaunchApp performed at least 1 initial poll sleep'
  Assert-Equal $script:LaunchSleeps3D[0] 50 '3D Invoke-LaunchApp uses tighter 50ms poll interval during first 500ms'
} finally {
  Remove-Item function:script:Start-Sleep -ErrorAction SilentlyContinue
  [WindowsComputerUseNative]::OnTopLevelPoll = $null
  $env:WCU_BACKGROUND_DESKTOP = $prevBg3D
}

$out['iter2W3Fixes'] = $true
$out['astZeroErrors'] = $true
$out['manifestHashIntact'] = $manifestOk

Write-Output ($out | ConvertTo-Json -Compress)
`;

  writeFileSync(harnessPath, '\uFEFF' + psHarness, 'utf8');
  const run = spawnSync(
    powershell,
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      harnessPath,
      '-UiaPath',
      uiaPath,
      '-ManifestPath',
      manifestPath,
      '-ControlDir',
      controlDir,
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 },
  );
  if (run.status !== 0) {
    throw new Error(
      `w8-uia-ultra-harness.ps1 failed (exit=${run.status}):\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`,
    );
  }
  const lines = run.stdout.trim().split(/\r?\n/).filter(Boolean);
  const parsed = JSON.parse(lines[lines.length - 1]);
  assert.equal(parsed.astZeroErrors, true);
  assert.equal(parsed.manifestHashIntact, true);
  assert.equal(parsed.a1CachedStateAndRedlines, true);
  assert.equal(parsed.b6SetValueCommitGuard, true);
  assert.equal(parsed.b5CompleteBorrowedInput, true);
  assert.equal(parsed.b6c7LightProbes, true);
  assert.equal(parsed.c7MicroProbeAndDragDiff, true);
  assert.equal(parsed.c7SelectTargetWindow, true);
  assert.equal(parsed.iter1Fixes, true);
  assert.equal(parsed.iter2W3Fixes, true);
  summary.powershellHarness = parsed;

  // ============================================================================
  // 3. Real Persistent Backend Read-Only JSON-RPC Roundtrip for New Probe Actions
  // ============================================================================
  const rpcInput = [
    JSON.stringify({ id: 1, action: 'batch_window_probe', args: { nativeWindowHandle: 0, processId: 0 } }),
    JSON.stringify({ id: 2, action: 'check_hwnds', args: { hwnds: [0, 999999999] } }),
    JSON.stringify({ id: 3, action: 'probe_inprocess_dialog', args: { nativeWindowHandle: 0 } }),
  ].join('\n') + '\n';
  const liveRun = spawnSync(
    powershell,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-STA',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      uiaPath,
      '-Persistent',
    ],
    {
      input: rpcInput,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
    },
  );
  assert.equal(
    liveRun.status,
    0,
    `Persistent probe roundtrip failed (exit=${liveRun.status}):\nSTDOUT:\n${liveRun.stdout}\nSTDERR:\n${liveRun.stderr}`,
  );
  assert.doesNotMatch(
    liveRun.stderr || '',
    /Helper source changed|Falling back to source/,
    `Precompiled native helper should load cleanly without recompilation fallback:\n${liveRun.stderr}`,
  );
  const rpcLines = liveRun.stdout.trim().split(/\r?\n/).filter(Boolean);
  assert.equal(rpcLines.length, 4, `Expected 4 clean JSON lines (ready + 3 probes), got ${rpcLines.length}: ${liveRun.stdout}`);
  const readyMsg = JSON.parse(rpcLines[0]);
  const rProbe = JSON.parse(rpcLines[1]);
  const rCheck = JSON.parse(rpcLines[2]);
  const rInProc = JSON.parse(rpcLines[3]);
  assert.equal(readyMsg.type, 'ready');
  assert.equal(rProbe.id, 1);
  assert.equal(rProbe.ok, true);
  assert.equal(rProbe.action, 'batch_window_probe');
  assert.ok(Array.isArray(rProbe.windows));
  assert.equal(typeof rProbe.foregroundHwnd, 'number');
  assert.equal(rCheck.id, 2);
  assert.equal(rCheck.ok, true);
  assert.equal(rCheck.action, 'check_hwnds');
  assert.equal(rCheck.hwnds.length, 2);
  assert.equal(rCheck.hwnds[0].alive, false);
  assert.equal(rCheck.hwnds[1].alive, false);
  assert.equal(rInProc.id, 3);
  assert.equal(rInProc.ok, true);
  assert.equal(rInProc.action, 'probe_inprocess_dialog');
  summary.persistentLiveProbes = {
    visibleWindowCount: rProbe.windows.length,
    foregroundHwnd: rProbe.foregroundHwnd,
    checkHwndsCount: rCheck.hwnds.length,
    inProcessProbeOk: rInProc.ok,
  };
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log(JSON.stringify({ passed: true, ...summary }));
