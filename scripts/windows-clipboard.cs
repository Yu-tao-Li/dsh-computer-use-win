using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

// A private STA owns CF_UNICODETEXT until the recipient has requested it and
// released the clipboard. Restoring on a fixed delay can paste the user's old
// clipboard into a slow application instead of the requested text.
public sealed class WcuClipboardLease : IDisposable {
  const uint CF_TEXT = 1;
  const uint CF_BITMAP = 2;
  const uint CF_DIB = 8;
  const uint CF_UNICODETEXT = 13;
  const uint CF_HDROP = 15;
  const uint GMEM_INVALID_HANDLE = 0x8000u;

  public const int MaxDibBytes = 16 * 1024 * 1024;
  const int MaxTotalSnapshotBytes = 24 * 1024 * 1024;
  const long OleExtendedSnapshotBudgetMs = 120;
  const int AnonymousRenderGraceMs = 150;
  const int PrePasteAuthorizedGraceMs = 150;
  const int HtmlSecondFormatGraceMs = 60;
  const string CfHtmlFormatName = "HTML Format";
  const string CfHtmlStartMarker = "<!--StartFragment-->";
  const string CfHtmlEndMarker = "<!--EndFragment-->";
  const string CfHtmlHeaderTemplate = "Version:0.9\r\nStartHTML:0000000000\r\nEndHTML:0000000000\r\nStartFragment:0000000000\r\nEndFragment:0000000000\r\n";
  const int DropFilesHeaderBytes = 20;
  const uint GA_ROOT = 2u;
  const int ERROR_INSUFFICIENT_BUFFER = 122;
  static readonly int[] OpenRetryBackoffMs = new int[] { 10, 20, 35, 55, 80 };
  static readonly SemaphoreSlim LeaseTurn = new SemaphoreSlim(1, 1);

  static readonly HashSet<string> PrivacyExclusionFormats = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
    "ExcludeClipboardContentFromMonitorProcessing",
    "CanIncludeInClipboardHistory",
    "CanUploadToCloudClipboard"
  };

  // Strict allowlist of named clipboard formats known to store plain HGLOBAL byte blocks.
  // Never blindly call GlobalLock/Marshal.Copy on unknown custom formats (>= 0xC000)
  // whose handles may be GDI objects or opaque pointers that trigger uncatchable CSEs.
  static readonly HashSet<string> KnownSafeNamedFormats = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
    "HTML Format",
    "Rich Text Format",
    "Rich Text Format Without Objects",
    "RTF As Text",
    "Preferred DropEffect",
    "Performed DropEffect",
    "Logical Performed DropEffect",
    "UniformResourceLocator",
    "UniformResourceLocatorW",
    "text/html",
    "text/plain",
    "text/unicode",
    "text/x-moz-url",
    "Csv",
    "PNG",
    "image/png",
    "JFIF",
    "image/jpeg",
    "GIF",
    "image/gif",
    "image/webp",
    "Chromium Web Custom MIME Data Format",
    "FixtureData"
  };

  // Generic OS shell / service roots must never bridge two unrelated desktop apps as "same process tree".
  static readonly HashSet<string> GenericSystemRootProcesses = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
    "explorer.exe",
    "svchost.exe",
    "services.exe",
    "wininit.exe",
    "winlogon.exe",
    "csrss.exe",
    "smss.exe",
    "sihost.exe",
    "runtimebroker.exe",
    "dwm.exe",
    "cmd.exe",
    "powershell.exe",
    "pwsh.exe",
    "conhost.exe",
    "system",
    "idle",
    "taskhostw.exe",
    "applicationframehost.exe",
    "dllhost.exe",
    "wmiprvse.exe"
  };

  // Multi-process desktop app families whose helper/renderer executables have distinct names from the main window host.
  static readonly Dictionary<string, string> KnownAppFamilies = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase) {
    { "wechat.exe", "wechat" },
    { "weixin.exe", "wechat" },
    { "wechatappex.exe", "wechat" },
    { "wechatbrowser.exe", "wechat" },
    { "wechatplayer.exe", "wechat" },
    { "wxwork.exe", "wxwork" },
    { "wxworkweb.exe", "wxwork" },
    { "dingtalk.exe", "dingtalk" },
    { "dingtalklauncher.exe", "dingtalk" },
    { "dingtalkcef.exe", "dingtalk" },
    { "feishu.exe", "feishu" },
    { "lark.exe", "feishu" },
    { "wps.exe", "wps" },
    { "wpsoffice.exe", "wps" },
    { "et.exe", "wps" },
    { "wpp.exe", "wps" },
    { "wpspdf.exe", "wps" },
    { "ksolaunch.exe", "wps" },
    { "wpscloudsvr.exe", "wps" },
    { "qq.exe", "qq" },
    { "qqnt.exe", "qq" },
    { "code.exe", "vscode" },
    { "code - insiders.exe", "vscode" },
    { "cursor.exe", "cursor" },
    { "windowsterminal.exe", "terminal" },
    { "openconsole.exe", "terminal" }
  };

  static readonly HashSet<string> OleDelayedContainerFormats = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
    "Object Descriptor",
    "Embed Source",
    "Embedded Object",
    "Link Source",
    "Link Source Descriptor",
    "Native",
    "OwnerLink",
    "Ole Private Data",
    "DataObject",
    "FileContents",
    "FileGroupDescriptor",
    "FileGroupDescriptorW",
    "Shell IDList Array"
  };

  static readonly HashSet<string> UnsafeDelayedFormats = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
    DataFormats.Bitmap,
    "Format17",
    DataFormats.MetafilePict,
    DataFormats.EnhancedMetafile,
    DataFormats.WaveAudio,
    DataFormats.Riff,
    "FileName",
    "FileNameW",
    DataFormats.Locale,
    DataFormats.Palette,
    DataFormats.PenData,
    DataFormats.SymbolicLink,
    DataFormats.Dif,
    DataFormats.Tiff,
    DataFormats.Serializable,
    "Object Descriptor",
    "Embed Source",
    "Embedded Object",
    "Link Source",
    "Link Source Descriptor",
    "Native",
    "OwnerLink",
    "Ole Private Data",
    "DataObject",
    "FileContents",
    "FileGroupDescriptor",
    "FileGroupDescriptorW",
    "Shell IDList Array",
    "EnterpriseDataProtectionId",
    "CloudClipboardIsTransferNeeded"
  };

  enum PayloadKind {
    UnicodeText = 0,
    FileDropList = 1,
    Html = 2
  }

  sealed class SnapshotEntry {
    internal uint Format;
    internal byte[] Bytes;
  }

  readonly object payloadGate = new object();
  PayloadKind payloadKind = PayloadKind.UnicodeText;
  string text;
  byte[] fileDropBytes;
  byte[] htmlBytes;
  uint cfHtmlFormat;
  readonly bool restore;
  readonly uint expectedProcessId;
  readonly string expectedProcessImage;
  readonly object authGate = new object();
  readonly HashSet<uint> authorizedExtraPids = new HashSet<uint>();
  readonly Dictionary<uint, string> authorizedExtraImages = new Dictionary<uint, string>();
  readonly Thread staThread;
  readonly object eventGate = new object();
  readonly object seqGate = new object();
  readonly ManualResetEvent ready = new ManualResetEvent(false), finished = new ManualResetEvent(false);
  bool callerDisposed, threadExited;
  int activeWaiters;
  volatile Owner owner;
  IntPtr ownerHwnd;
  Exception failure;
  volatile bool read, textRendered, htmlRendered, fileDropRendered, prePasteAuthorizedRendered, prePasteReadConfirmed, anonymousRendered, renderingClipboard, closing, pasteDispatching, pasteSent, pasteBarrierDone, nativePasteStarted, nativePasteCompleted, completed, handlesDisposed;
  volatile uint leaseSequenceNumber;
  long prePasteAuthorizedRenderedAtTicks, anonymousRenderedAtTicks, pasteSentAtTicks, firstHtmlFormatRenderedAtTicks;
  IntPtr pasteTarget;
  public bool Restored {get;private set;}
  public bool RestoredWithPrivacyExclusions {get;private set;}
  public bool RestorationFailed {get;private set;}
  public bool PrivacyExclusionsWritten {get;private set;}
  public bool HtmlRendered {get{return htmlRendered;}}
  public bool FileDropRendered {get{return fileDropRendered;}}
  public bool NativePasteCompleted {get{return nativePasteCompleted;}}
  public bool AnonymousRendered {get{return anonymousRendered;}}
  public bool PrePasteAuthorizedRendered {get{return prePasteAuthorizedRendered;}}
  public bool PrePasteReadConfirmed {get{return prePasteReadConfirmed;}}
  public long RequestWindow {get;private set;}
  public uint RequestProcessId {get;private set;}
  public uint LastRejectedProcessId {get;private set;}
  public int RejectedRequestCount {get;private set;}
  public uint LeaseSequenceNumber {get{return leaseSequenceNumber;}private set{leaseSequenceNumber=value;}}
  public int PreservedFormatCount {get;private set;}
  public bool IsCompleted {get{return completed;}}

  public bool IsStillValidForPaste() {
    lock (seqGate) {
      if (completed || closing) return false;
      IntPtr hOwner = ownerHwnd;
      bool ownsClipboard = (hOwner != IntPtr.Zero && GetClipboardOwner() == hOwner);
      bool rendering = renderingClipboard;
      uint expectedSeq = leaseSequenceNumber;
      bool sameSequence = (hOwner != IntPtr.Zero && expectedSeq > 0u && GetClipboardSequenceNumber() == expectedSeq);
      return ownsClipboard || rendering || sameSequence;
    }
  }

  void MarkReady() {
    lock (eventGate) {
      if (!handlesDisposed) ready.Set();
    }
  }
  void MarkFinished() {
    lock (eventGate) {
      completed = true;
      if (!handlesDisposed) finished.Set();
    }
  }
  void ReleaseWaitHandlesIfDoneLocked() {
    if (handlesDisposed || !callerDisposed || !threadExited || activeWaiters > 0) return;
    handlesDisposed = true;
    ready.Dispose();
    finished.Dispose();
  }
  void MarkCallerDisposed() {
    lock (eventGate) {
      callerDisposed = true;
      ReleaseWaitHandlesIfDoneLocked();
    }
  }
  void MarkThreadExited() {
    lock (eventGate) {
      completed = true;
      if (!handlesDisposed) {
        ready.Set();
        finished.Set();
      }
      threadExited = true;
      ReleaseWaitHandlesIfDoneLocked();
    }
  }

  public static bool IsSafeNamedClipboardFormat(string formatName) {
    if (String.IsNullOrEmpty(formatName)) return false;
    if (PrivacyExclusionFormats.Contains(formatName) || UnsafeDelayedFormats.Contains(formatName) || OleDelayedContainerFormats.Contains(formatName)) return false;
    return KnownSafeNamedFormats.Contains(formatName);
  }

  public static bool IsNativePasteEditClass(string className) {
    if (String.IsNullOrEmpty(className)) return false;
    // Exclude Win11 Notepad's Direct2D RichEditD2DPT where synchronous WM_PASTE can silently drop text.
    return System.Text.RegularExpressions.Regex.IsMatch(
      className,
      @"^(?!RichEditD2DPT$)(Edit|RichEdit\w*|WindowsForms10\.EDIT\..*|WindowsForms10\.RichEdit\w*\..*)$",
      System.Text.RegularExpressions.RegexOptions.IgnoreCase);
  }

  public static bool ShouldConfirmPrePasteRead(
    bool prePasteAuthorizedRendered,
    bool pasteSent,
    bool closing,
    bool ownsClipboard,
    bool sameSequence,
    bool graceElapsed,
    bool timeout) {
    if (!prePasteAuthorizedRendered || !pasteSent || closing || !ownsClipboard || !sameSequence) return false;
    return graceElapsed || timeout;
  }

  static string QueryProcessImagePath(uint pid) {
    if (pid == 0) return "";
    IntPtr handle = OpenProcess(0x1000u, false, pid);
    if (handle == IntPtr.Zero) return "";
    try {
      int capacity = 1024;
      while (capacity <= 32768) {
        var sb = new StringBuilder(capacity);
        uint size = (uint)sb.Capacity;
        if (QueryFullProcessImageName(handle, 0, sb, ref size)) {
          return sb.ToString(0, (int)Math.Min((ulong)size, (ulong)sb.Length));
        }
        int err = Marshal.GetLastWin32Error();
        if (err != ERROR_INSUFFICIENT_BUFFER || capacity >= 32768) return "";
        capacity = Math.Min(32768, capacity * 4);
      }
      return "";
    } finally {
      CloseHandle(handle);
    }
  }

  static string GetWindowClassName(IntPtr hwnd) {
    if (hwnd == IntPtr.Zero) return "";
    var sb = new StringBuilder(256);
    int len = GetClassName(hwnd, sb, sb.Capacity);
    return len > 0 ? sb.ToString(0, len) : "";
  }

  // Resolves visible UWP/WinUI CoreWindow child process PIDs hosted inside an ApplicationFrameWindow.
  public static uint[] ResolveApplicationFrameCoreWindowPids(IntPtr frameWindow) {
    if (frameWindow == IntPtr.Zero) return new uint[0];
    IntPtr root = GetAncestor(frameWindow, GA_ROOT);
    if (root == IntPtr.Zero) root = frameWindow;
    if (!String.Equals(GetWindowClassName(root), "ApplicationFrameWindow", StringComparison.OrdinalIgnoreCase)) {
      return new uint[0];
    }
    uint hostPid = 0;
    GetWindowThreadProcessId(root, out hostPid);
    var visiblePids = new HashSet<uint>();
    var allPids = new HashSet<uint>();
    EnumWindowsProc callback = delegate(IntPtr child, IntPtr lParam) {
      if (!String.Equals(GetWindowClassName(child), "Windows.UI.Core.CoreWindow", StringComparison.OrdinalIgnoreCase)) {
        return true;
      }
      uint childPid = 0;
      GetWindowThreadProcessId(child, out childPid);
      if (childPid != 0 && childPid != hostPid) {
        allPids.Add(childPid);
        if (IsWindowVisible(child)) visiblePids.Add(childPid);
      }
      return true;
    };
    EnumChildWindows(root, callback, IntPtr.Zero);
    GC.KeepAlive(callback);
    HashSet<uint> chosen = visiblePids.Count > 0 ? visiblePids : (allPids.Count == 1 ? allPids : visiblePids);
    var result = new uint[chosen.Count];
    chosen.CopyTo(result);
    return result;
  }

  static string ExtractExeName(string imagePath) {
    if (String.IsNullOrEmpty(imagePath)) return "";
    int slash = imagePath.LastIndexOfAny(new char[] { '\\', '/' });
    return slash >= 0 ? imagePath.Substring(slash + 1) : imagePath;
  }

  static Dictionary<uint, uint> SnapshotParentProcessMap() {
    var map = new Dictionary<uint, uint>();
    IntPtr snap = CreateToolhelp32Snapshot(0x00000002u, 0u);
    if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return map;
    try {
      var entry = new PROCESSENTRY32();
      entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
      if (Process32First(snap, ref entry)) {
        do {
          map[entry.th32ProcessID] = entry.th32ParentProcessID;
          entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
        } while (Process32Next(snap, ref entry));
      }
    } finally {
      CloseHandle(snap);
    }
    return map;
  }

  static uint[] CollectAncestors(uint pid, Dictionary<uint, uint> parentMap) {
    var chain = new List<uint>();
    if (pid == 0 || parentMap == null) return chain.ToArray();
    var visited = new HashSet<uint>();
    uint cur = pid;
    visited.Add(cur);
    for (int depth = 0; depth < 8; depth++) {
      uint parent;
      if (!parentMap.TryGetValue(cur, out parent) || parent == 0 || visited.Contains(parent)) break;
      string parentExe = ExtractExeName(QueryProcessImagePath(parent));
      if (parentExe.Length > 0 && GenericSystemRootProcesses.Contains(parentExe)) break;
      chain.Add(parent);
      visited.Add(parent);
      cur = parent;
    }
    return chain.ToArray();
  }

  // Pure relation predicate exposed for deterministic testing alongside live Win32 checks.
  public static bool IsAuthorizedProcessRelation(
    uint readerPid,
    uint expectedPid,
    string readerImagePath,
    string expectedImagePath,
    uint[] readerAncestors,
    uint[] expectedAncestors) {
    return IsAuthorizedProcessRelation(readerPid, expectedPid, readerImagePath, expectedImagePath, readerAncestors, expectedAncestors, null);
  }

  public static bool IsAuthorizedProcessRelation(
    uint readerPid,
    uint expectedPid,
    string readerImagePath,
    string expectedImagePath,
    uint[] readerAncestors,
    uint[] expectedAncestors,
    uint[] additionalAuthorizedPids) {
    if (readerPid == 0) return false;
    if (additionalAuthorizedPids != null) {
      for (int i = 0; i < additionalAuthorizedPids.Length; i++) {
        if (additionalAuthorizedPids[i] != 0 && additionalAuthorizedPids[i] == readerPid) return true;
      }
    }
    if (expectedPid == 0) return true;
    if (readerPid == expectedPid) return true;

    if (readerAncestors != null) {
      for (int i = 0; i < readerAncestors.Length; i++) {
        if (readerAncestors[i] == expectedPid) return true;
      }
    }
    if (expectedAncestors != null) {
      for (int i = 0; i < expectedAncestors.Length; i++) {
        if (expectedAncestors[i] == readerPid) return true;
      }
    }
    if (readerAncestors != null && expectedAncestors != null && readerAncestors.Length > 0 && expectedAncestors.Length > 0) {
      var expectedSet = new HashSet<uint>(expectedAncestors);
      for (int i = 0; i < readerAncestors.Length; i++) {
        if (expectedSet.Contains(readerAncestors[i])) return true;
      }
    }

    if (!String.IsNullOrEmpty(readerImagePath) && !String.IsNullOrEmpty(expectedImagePath)) {
      if (String.Equals(readerImagePath, expectedImagePath, StringComparison.OrdinalIgnoreCase)) return true;
      string readerExe = ExtractExeName(readerImagePath);
      string expectedExe = ExtractExeName(expectedImagePath);
      string readerFamily, expectedFamily;
      if (KnownAppFamilies.TryGetValue(readerExe, out readerFamily)
        && KnownAppFamilies.TryGetValue(expectedExe, out expectedFamily)
        && String.Equals(readerFamily, expectedFamily, StringComparison.OrdinalIgnoreCase)) {
        return true;
      }
    }

    return false;
  }

  public void AddAuthorizedProcessId(int processId) {
    if (processId <= 0) return;
    AddAuthorizedProcessIdInternal((uint)processId);
  }

  void AddAuthorizedProcessIdInternal(uint pid) {
    if (pid == 0 || pid == expectedProcessId) return;
    lock (authGate) {
      if (!authorizedExtraPids.Add(pid)) return;
    }
    string img = QueryProcessImagePath(pid);
    if (!String.IsNullOrEmpty(img)) {
      lock (authGate) {
        authorizedExtraImages[pid] = img;
      }
    }
  }

  void AugmentApplicationFrameHostPids(IntPtr hintWindow) {
    string expectedExe = ExtractExeName(!String.IsNullOrEmpty(expectedProcessImage) ? expectedProcessImage : QueryProcessImagePath(expectedProcessId));
    if (!String.Equals(expectedExe, "applicationframehost.exe", StringComparison.OrdinalIgnoreCase)) return;
    IntPtr candidate = hintWindow;
    if (candidate == IntPtr.Zero) candidate = GetForegroundWindow();
    if (candidate == IntPtr.Zero) return;
    uint winPid = 0;
    GetWindowThreadProcessId(candidate, out winPid);
    if (expectedProcessId != 0 && winPid != expectedProcessId) {
      IntPtr root = GetAncestor(candidate, GA_ROOT);
      if (root != IntPtr.Zero) {
        candidate = root;
        GetWindowThreadProcessId(candidate, out winPid);
      }
    }
    if (expectedProcessId != 0 && winPid != expectedProcessId) return;
    uint[] childPids = ResolveApplicationFrameCoreWindowPids(candidate);
    for (int i = 0; i < childPids.Length; i++) {
      AddAuthorizedProcessIdInternal(childPids[i]);
    }
  }

  bool IsAuthorizedReader(uint readerPid) {
    if (readerPid == 0) return false;
    if (expectedProcessId != 0 && readerPid == expectedProcessId) return true;

    uint[] extraPids;
    lock (authGate) {
      if (authorizedExtraPids.Contains(readerPid)) return true;
      extraPids = new uint[authorizedExtraPids.Count];
      authorizedExtraPids.CopyTo(extraPids);
    }

    if (expectedProcessId == 0 && extraPids.Length == 0) return true;

    AugmentApplicationFrameHostPids(pasteTarget != IntPtr.Zero ? pasteTarget : GetForegroundWindow());
    Dictionary<uint, string> extraImagesSnapshot = null;
    lock (authGate) {
      if (authorizedExtraPids.Contains(readerPid)) return true;
      extraPids = new uint[authorizedExtraPids.Count];
      authorizedExtraPids.CopyTo(extraPids);
      if (authorizedExtraImages.Count > 0) {
        extraImagesSnapshot = new Dictionary<uint, string>(authorizedExtraImages);
      }
    }

    string readerImage = QueryProcessImagePath(readerPid);
    string expectedImage = !String.IsNullOrEmpty(expectedProcessImage) ? expectedProcessImage : QueryProcessImagePath(expectedProcessId);
    if (expectedProcessId != 0 && IsAuthorizedProcessRelation(readerPid, expectedProcessId, readerImage, expectedImage, null, null, extraPids)) {
      return true;
    }
    for (int i = 0; i < extraPids.Length; i++) {
      uint ep = extraPids[i];
      string epImg = "";
      if (extraImagesSnapshot != null) extraImagesSnapshot.TryGetValue(ep, out epImg);
      if (String.IsNullOrEmpty(epImg)) epImg = QueryProcessImagePath(ep);
      if (IsAuthorizedProcessRelation(readerPid, ep, readerImage, epImg, null, null, null)) return true;
    }

    var parentMap = SnapshotParentProcessMap();
    uint[] readerAncestors = CollectAncestors(readerPid, parentMap);
    if (expectedProcessId != 0) {
      uint[] expectedAncestors = CollectAncestors(expectedProcessId, parentMap);
      if (IsAuthorizedProcessRelation(readerPid, expectedProcessId, readerImage, expectedImage, readerAncestors, expectedAncestors, extraPids)) {
        return true;
      }
    }
    for (int i = 0; i < extraPids.Length; i++) {
      uint ep = extraPids[i];
      string epImg = "";
      if (extraImagesSnapshot != null) extraImagesSnapshot.TryGetValue(ep, out epImg);
      uint[] epAncestors = CollectAncestors(ep, parentMap);
      if (IsAuthorizedProcessRelation(readerPid, ep, readerImage, epImg, readerAncestors, epAncestors, null)) return true;
    }
    return false;
  }

  static bool IsClipboardOwnerResponsive(IntPtr ownerWindow) {
    if (ownerWindow == IntPtr.Zero) return true;
    IntPtr dummy;
    return SendMessageTimeout(ownerWindow, 0x0000u, IntPtr.Zero, IntPtr.Zero, 0x0002u, 150u, out dummy) != IntPtr.Zero;
  }

  public static bool OpenClipboardWithRetry(IntPtr ownerWindow, int maxAttempts = 6) {
    return OpenClipboardWithRetry(ownerWindow, maxAttempts, null);
  }

  static bool OpenClipboardWithRetry(IntPtr ownerWindow, int maxAttempts, Func<bool> shouldCancel) {
    int attempts = Math.Max(1, maxAttempts);
    for (int attempt = 0; attempt < attempts; attempt++) {
      if (shouldCancel != null && shouldCancel()) return false;
      if (OpenClipboard(ownerWindow)) return true;
      if (attempt + 1 < attempts) {
        int delay = attempt < OpenRetryBackoffMs.Length
          ? OpenRetryBackoffMs[attempt]
          : OpenRetryBackoffMs[OpenRetryBackoffMs.Length - 1];
        Thread.Sleep(delay);
      }
    }
    return false;
  }

  // Must be called while the current thread holds the clipboard open.
  public static void WritePrivacyExclusions() {
    SetPrivacyFormat("ExcludeClipboardContentFromMonitorProcessing", 1);
    SetPrivacyFormat("CanIncludeInClipboardHistory", 0);
    SetPrivacyFormat("CanUploadToCloudClipboard", 0);
  }

  // Builds a Win32 CF_HDROP payload (DROPFILES header with fWide=1 followed by
  // double-NUL-terminated UTF-16LE absolute paths). Pure helper: never touches clipboard.
  public static byte[] BuildFileDropPayload(string[] paths) {
    if (paths == null || paths.Length == 0) {
      throw new ArgumentException("At least one file path is required for CF_HDROP.", "paths");
    }
    var normalized = new string[paths.Length];
    long totalChars = 1; // trailing NUL of double-NUL terminator
    for (int i = 0; i < paths.Length; i++) {
      string raw = paths[i];
      if (String.IsNullOrWhiteSpace(raw)) {
        throw new ArgumentException("File path entries must not be null or whitespace.", "paths");
      }
      if (raw.IndexOf('\0') >= 0) {
        throw new ArgumentException("File path entries must not contain NUL characters.", "paths");
      }
      string fullPath = System.IO.Path.GetFullPath(raw);
      if (String.IsNullOrEmpty(fullPath)) {
        throw new ArgumentException("Resolved file path is empty.", "paths");
      }
      normalized[i] = fullPath;
      totalChars = checked(totalChars + fullPath.Length + 1);
    }
    long totalBytesLong = checked((long)DropFilesHeaderBytes + totalChars * 2L);
    if (totalBytesLong > MaxDibBytes) {
      throw new ArgumentException("CF_HDROP payload exceeds maximum allowed clipboard size.", "paths");
    }
    byte[] payload = new byte[checked((int)totalBytesLong)];
    // DROPFILES: DWORD pFiles = 20, POINT pt = (0,0), BOOL fNC = 0, BOOL fWide = 1
    payload[0] = (byte)DropFilesHeaderBytes;
    payload[16] = 1;
    int offset = DropFilesHeaderBytes;
    for (int i = 0; i < normalized.Length; i++) {
      string p = normalized[i];
      offset += Encoding.Unicode.GetBytes(p, 0, p.Length, payload, offset);
      offset += 2; // UTF-16LE NUL terminator (buffer is zero-initialized)
    }
    return payload;
  }

  // Formats an HTML fragment into a spec-compliant Microsoft CF_HTML (v0.9) UTF-8 payload
  // with exact 10-digit UTF-8 byte offsets. Pure helper: never touches clipboard.
  public static string FormatCfHtmlPayload(string htmlFragment) {
    if (String.IsNullOrEmpty(htmlFragment)) {
      throw new ArgumentException("HTML fragment must not be null or empty.", "htmlFragment");
    }
    if (htmlFragment.IndexOf('\0') >= 0) {
      throw new ArgumentException("HTML fragment must not contain NUL characters.", "htmlFragment");
    }
    string source = htmlFragment;
    if (source.StartsWith("Version:", StringComparison.OrdinalIgnoreCase)
      && source.IndexOf("StartHTML:", StringComparison.OrdinalIgnoreCase) >= 0) {
      int firstTag = source.IndexOf('<');
      if (firstTag > 0) source = source.Substring(firstTag);
    }
    int headerBytes = Encoding.UTF8.GetByteCount(CfHtmlHeaderTemplate);
    string htmlDoc;
    int startHtml = headerBytes;
    int startFragment;
    int endFragment;
    int endHtml;

    int existingStart = source.IndexOf(CfHtmlStartMarker, StringComparison.Ordinal);
    int existingEnd = existingStart >= 0
      ? source.IndexOf(CfHtmlEndMarker, existingStart + CfHtmlStartMarker.Length, StringComparison.Ordinal)
      : -1;
    if (existingStart >= 0 && existingEnd >= existingStart + CfHtmlStartMarker.Length) {
      if (source.IndexOf("<html", StringComparison.OrdinalIgnoreCase) >= 0) {
        htmlDoc = source;
      } else {
        htmlDoc = "<!DOCTYPE html>\r\n<html>\r\n<body>\r\n" + source + "\r\n</body>\r\n</html>";
      }
      int markerStart = htmlDoc.IndexOf(CfHtmlStartMarker, StringComparison.Ordinal);
      int markerEnd = htmlDoc.IndexOf(CfHtmlEndMarker, markerStart + CfHtmlStartMarker.Length, StringComparison.Ordinal);
      int fragStartChar = markerStart + CfHtmlStartMarker.Length;
      startFragment = checked(startHtml + Encoding.UTF8.GetByteCount(htmlDoc.Substring(0, fragStartChar)));
      endFragment = checked(startHtml + Encoding.UTF8.GetByteCount(htmlDoc.Substring(0, markerEnd)));
      endHtml = checked(startHtml + Encoding.UTF8.GetByteCount(htmlDoc));
    } else {
      const string prefix = "<!DOCTYPE html>\r\n<html>\r\n<body>\r\n" + CfHtmlStartMarker;
      const string suffix = CfHtmlEndMarker + "\r\n</body>\r\n</html>";
      int prefixBytes = Encoding.UTF8.GetByteCount(prefix);
      int fragBytes = Encoding.UTF8.GetByteCount(source);
      int suffixBytes = Encoding.UTF8.GetByteCount(suffix);
      startFragment = checked(startHtml + prefixBytes);
      endFragment = checked(startFragment + fragBytes);
      endHtml = checked(endFragment + suffixBytes);
      htmlDoc = prefix + source + suffix;
    }

    if (endHtml >= MaxDibBytes) {
      throw new ArgumentException("CF_HTML payload exceeds maximum allowed clipboard size.", "htmlFragment");
    }
    string header = String.Format(
      System.Globalization.CultureInfo.InvariantCulture,
      "Version:0.9\r\nStartHTML:{0:D10}\r\nEndHTML:{1:D10}\r\nStartFragment:{2:D10}\r\nEndFragment:{3:D10}\r\n",
      startHtml, endHtml, startFragment, endFragment);
    return header + htmlDoc;
  }

  // Returns NUL-terminated UTF-8 bytes for the registered "HTML Format" (CF_HTML) clipboard format.
  public static byte[] BuildCfHtmlBytes(string htmlFragment) {
    string formatted = FormatCfHtmlPayload(htmlFragment);
    int byteCount = Encoding.UTF8.GetByteCount(formatted);
    if (byteCount <= 0 || byteCount >= MaxDibBytes) {
      throw new ArgumentException("CF_HTML payload exceeds maximum allowed clipboard size.", "htmlFragment");
    }
    byte[] bytes = new byte[checked(byteCount + 1)];
    Encoding.UTF8.GetBytes(formatted, 0, formatted.Length, bytes, 0);
    return bytes;
  }

  static string DerivePlainTextFallback(string htmlFragment) {
    if (String.IsNullOrEmpty(htmlFragment)) return "";
    var sb = new StringBuilder(htmlFragment.Length);
    int i = 0;
    int len = htmlFragment.Length;
    while (i < len) {
      char ch = htmlFragment[i];
      if (ch == '<') {
        int close = htmlFragment.IndexOf('>', i + 1);
        if (close < 0) break;
        string tag = htmlFragment.Substring(i + 1, close - i - 1).Trim();
        if (tag.StartsWith("br", StringComparison.OrdinalIgnoreCase)
          || String.Equals(tag, "/p", StringComparison.OrdinalIgnoreCase)
          || String.Equals(tag, "/div", StringComparison.OrdinalIgnoreCase)
          || String.Equals(tag, "/li", StringComparison.OrdinalIgnoreCase)
          || String.Equals(tag, "/tr", StringComparison.OrdinalIgnoreCase)) {
          if (sb.Length > 0 && sb[sb.Length - 1] != '\n') sb.Append("\r\n");
        }
        i = close + 1;
        continue;
      }
      if (ch == '&') {
        int semi = htmlFragment.IndexOf(';', i + 1);
        if (semi > i + 1 && semi - i <= 8) {
          string entity = htmlFragment.Substring(i + 1, semi - i - 1);
          if (String.Equals(entity, "amp", StringComparison.OrdinalIgnoreCase)) { sb.Append('&'); i = semi + 1; continue; }
          if (String.Equals(entity, "lt", StringComparison.OrdinalIgnoreCase)) { sb.Append('<'); i = semi + 1; continue; }
          if (String.Equals(entity, "gt", StringComparison.OrdinalIgnoreCase)) { sb.Append('>'); i = semi + 1; continue; }
          if (String.Equals(entity, "quot", StringComparison.OrdinalIgnoreCase)) { sb.Append('"'); i = semi + 1; continue; }
          if (String.Equals(entity, "#39", StringComparison.OrdinalIgnoreCase) || String.Equals(entity, "apos", StringComparison.OrdinalIgnoreCase)) { sb.Append('\''); i = semi + 1; continue; }
          if (String.Equals(entity, "nbsp", StringComparison.OrdinalIgnoreCase)) { sb.Append(' '); i = semi + 1; continue; }
        }
      }
      sb.Append(ch);
      i++;
    }
    return sb.ToString().TrimEnd('\r', '\n');
  }

  static IntPtr AllocHGlobalFromBytes(byte[] bytes) {
    if (bytes == null || bytes.Length == 0) throw new ArgumentException("Clipboard payload bytes cannot be empty.", "bytes");
    UIntPtr allocSize = IntPtr.Size == 4
      ? new UIntPtr(checked((uint)bytes.Length))
      : new UIntPtr(checked((ulong)bytes.Length));
    IntPtr shared = GlobalAlloc(0x42, allocSize);
    if (shared == IntPtr.Zero) throw new OutOfMemoryException();
    IntPtr destination = GlobalLock(shared);
    if (destination == IntPtr.Zero) { GlobalFree(shared); throw new OutOfMemoryException(); }
    try { Marshal.Copy(bytes, 0, destination, bytes.Length); }
    finally { GlobalUnlock(shared); }
    return shared;
  }

  static void SetPrivacyFormat(string name, int dwordValue) {
    uint format = RegisterClipboardFormat(name);
    if (format == 0) return;
    IntPtr data = GlobalAlloc(0x42, new UIntPtr(4));
    if (data == IntPtr.Zero) return;
    IntPtr ptr = GlobalLock(data);
    if (ptr == IntPtr.Zero) { GlobalFree(data); return; }
    try { Marshal.WriteInt32(ptr, dwordValue); }
    finally { GlobalUnlock(data); }
    if (SetClipboardData(format, data) == IntPtr.Zero) GlobalFree(data);
  }

  static string GetFormatName(uint format) {
    if (format < 0xC000u) return "";
    var name = new StringBuilder(256);
    int len = GetClipboardFormatName(format, name, name.Capacity);
    return len > 0 ? name.ToString(0, len) : "";
  }

  static bool IsUnsafeStandardOrGdiFormat(uint format) {
    if (format == CF_UNICODETEXT || format == CF_HDROP || format == CF_DIB || format == CF_TEXT) return false;
    // Skip GDI handles (CF_BITMAP, CF_METAFILEPICT, CF_PALETTE, CF_ENHMETAFILE),
    // owner-display / private / GDI object ranges, and auto-synthesized text/locale formats.
    if (format < 0xC000u) return true;
    return false;
  }

  static bool TryReadClipboardHGlobal(uint format, int maxBytes, long currentTotalBytes, out byte[] bytes) {
    bytes = null;
    if (maxBytes <= 0 || currentTotalBytes < 0 || currentTotalBytes >= MaxTotalSnapshotBytes) return false;
    IntPtr hMem = GetClipboardData(format);
    if (hMem == IntPtr.Zero) return false;
    // Reject GDI objects (HBITMAP, HENHMETAFILE, HPALETTE, HRGN, etc.) before touching heap APIs.
    if (GetObjectType(hMem) != 0) return false;
    if (GlobalFlags(hMem) == GMEM_INVALID_HANDLE) return false;
    ulong rawSize = GlobalSize(hMem).ToUInt64();
    if (rawSize == 0 || rawSize > (ulong)maxBytes) return false;
    ulong remainingBudget = (ulong)(MaxTotalSnapshotBytes - currentTotalBytes);
    if (rawSize > remainingBudget) return false;
    IntPtr ptr = GlobalLock(hMem);
    if (ptr == IntPtr.Zero) return false;
    try {
      bytes = new byte[checked((int)rawSize)];
      Marshal.Copy(ptr, bytes, 0, bytes.Length);
      return true;
    } catch {
      bytes = null;
      return false;
    } finally {
      GlobalUnlock(hMem);
    }
  }

  static List<SnapshotEntry> CaptureSnapshotLocked(IntPtr originalOwner) {
    var enumerated = new List<KeyValuePair<uint, string>>();
    bool hasUnicodeText = false;
    bool sawBitmap = false;
    bool sawDib = false;
    bool hasOleContainer = false;

    uint fmt = 0;
    while ((fmt = EnumClipboardFormats(fmt)) != 0) {
      if (fmt == CF_UNICODETEXT) hasUnicodeText = true;
      else if (fmt == CF_BITMAP) sawBitmap = true;
      else if (fmt == CF_DIB) sawDib = true;
      string name = fmt >= 0xC000u ? GetFormatName(fmt) : "";
      if (name.Length > 0 && OleDelayedContainerFormats.Contains(name)) hasOleContainer = true;
      enumerated.Add(new KeyValuePair<uint, string>(fmt, name));
    }

    bool ownerResponsive = IsClipboardOwnerResponsive(originalOwner);
    var snapshotClock = Stopwatch.StartNew();
    var entries = new List<SnapshotEntry>();
    var seen = new HashSet<uint>();
    long totalBytes = 0;

    for (int i = 0; i < enumerated.Count; i++) {
      uint format = enumerated[i].Key;
      string name = enumerated[i].Value;
      if (seen.Contains(format)) continue;
      if (IsUnsafeStandardOrGdiFormat(format)) continue;
      if (format == CF_TEXT && hasUnicodeText) continue;

      int maxBytes = 0;
      if (format == CF_UNICODETEXT || format == CF_HDROP || format == CF_TEXT) {
        maxBytes = MaxDibBytes;
      } else if (format == CF_DIB) {
        // Protect user screenshots (CF_DIB) even alongside OLE container formats as long as the owner is responsive.
        if (!ownerResponsive) continue;
        maxBytes = MaxDibBytes;
      } else if (format >= 0xC000u) {
        // Strictly allowlist named formats known to carry HGLOBAL byte payloads;
        // never probe unknown custom formats that may hold GDI handles or non-HGLOBAL pointers.
        if (!IsSafeNamedClipboardFormat(name)) continue;
        if (!ownerResponsive) continue;
        if (hasOleContainer && originalOwner != IntPtr.Zero && snapshotClock.ElapsedMilliseconds > OleExtendedSnapshotBudgetMs
          && !String.Equals(name, "PNG", StringComparison.OrdinalIgnoreCase)
          && !String.Equals(name, "image/png", StringComparison.OrdinalIgnoreCase)) {
          continue;
        }
        maxBytes = MaxDibBytes;
      } else {
        continue;
      }

      byte[] bytes;
      if (TryReadClipboardHGlobal(format, maxBytes, totalBytes, out bytes)) {
        entries.Add(new SnapshotEntry { Format = format, Bytes = bytes });
        seen.Add(format);
        totalBytes += bytes.Length;
      }
    }

    // Preserve screenshots placed via CF_BITMAP without touching GDI HBITMAP handles directly:
    // Windows synthesizes CF_DIB on demand when the owner is responsive.
    if (sawBitmap && !sawDib && ownerResponsive && !seen.Contains(CF_DIB) && IsClipboardFormatAvailable(CF_DIB)) {
      byte[] dibBytes;
      if (TryReadClipboardHGlobal(CF_DIB, MaxDibBytes, totalBytes, out dibBytes)) {
        entries.Add(new SnapshotEntry { Format = CF_DIB, Bytes = dibBytes });
        seen.Add(CF_DIB);
      }
    }

    return entries;
  }

  static bool RestoreSnapshotLocked(List<SnapshotEntry> entries) {
    if (!EmptyClipboard()) return false;
    if (entries != null) {
      for (int i = 0; i < entries.Count; i++) {
        SnapshotEntry entry = entries[i];
        if (entry == null || entry.Bytes == null || entry.Bytes.Length == 0) continue;
        IntPtr hMem = GlobalAlloc(0x42, new UIntPtr((uint)entry.Bytes.Length));
        if (hMem == IntPtr.Zero) continue;
        IntPtr ptr = GlobalLock(hMem);
        if (ptr == IntPtr.Zero) { GlobalFree(hMem); continue; }
        try { Marshal.Copy(entry.Bytes, 0, ptr, entry.Bytes.Length); }
        finally { GlobalUnlock(hMem); }
        if (SetClipboardData(entry.Format, hMem) == IntPtr.Zero) GlobalFree(hMem);
      }
    }
    WritePrivacyExclusions();
    return true;
  }

  public WcuClipboardLease(string value, bool restoreClipboard, int targetProcessId)
    : this(value, restoreClipboard, targetProcessId, null) {
  }

  public WcuClipboardLease(string value, bool restoreClipboard, int targetProcessId, int[] additionalAuthorizedProcessIds) {
    text = value ?? "";
    restore = restoreClipboard;
    expectedProcessId = targetProcessId > 0 ? (uint)targetProcessId : 0u;
    expectedProcessImage = expectedProcessId != 0 ? QueryProcessImagePath(expectedProcessId) : "";
    if (additionalAuthorizedProcessIds != null) {
      for (int i = 0; i < additionalAuthorizedProcessIds.Length; i++) {
        if (additionalAuthorizedProcessIds[i] > 0) AddAuthorizedProcessIdInternal((uint)additionalAuthorizedProcessIds[i]);
      }
    }
    if (expectedProcessId != 0) AugmentApplicationFrameHostPids(IntPtr.Zero);
    staThread = new Thread(Run) { IsBackground = true, Name = "WCU delayed clipboard" };
    staThread.SetApartmentState(ApartmentState.STA);
    staThread.Start();
    bool started = false;
    lock (eventGate) {
      if (!handlesDisposed) activeWaiters++;
    }
    try {
      started = ready.WaitOne(3000);
    } finally {
      lock (eventGate) {
        if (activeWaiters > 0) activeWaiters--;
        ReleaseWaitHandlesIfDoneLocked();
      }
    }
    if (!started) {
      closing = true;
      var form = owner;
      if (form != null) form.Poke();
      if (Thread.CurrentThread != staThread) staThread.Join(1500);
      MarkCallerDisposed();
      throw new TimeoutException("Clipboard owner did not start");
    }
    if (failure != null) {
      closing = true;
      var form = owner;
      if (form != null) form.Poke();
      if (Thread.CurrentThread != staThread) staThread.Join(1500);
      MarkCallerDisposed();
      throw new InvalidOperationException("Clipboard unavailable", failure);
    }
  }
  public static WcuClipboardLease CreateFileDropLease(string[] paths, bool restoreClipboard, int targetProcessId) {
    BuildFileDropPayload(paths);
    var lease = new WcuClipboardLease("", restoreClipboard, targetProcessId, null);
    try {
      if (!lease.SetFileDropListWithSuppression(paths)) {
        throw new InvalidOperationException("Could not set suppressed CF_HDROP clipboard payload.");
      }
      return lease;
    } catch {
      lease.Dispose();
      throw;
    }
  }

  public static WcuClipboardLease CreateHtmlLease(string htmlFragment, string plainFallback, bool restoreClipboard, int targetProcessId) {
    BuildCfHtmlBytes(htmlFragment);
    var lease = new WcuClipboardLease(plainFallback ?? "", restoreClipboard, targetProcessId, null);
    try {
      if (!lease.SetHtmlWithSuppression(htmlFragment, plainFallback)) {
        throw new InvalidOperationException("Could not set suppressed CF_HTML clipboard payload.");
      }
      return lease;
    } catch {
      lease.Dispose();
      throw;
    }
  }

  public bool SetFileDropListWithSuppression(string[] paths) {
    byte[] dropBytes = BuildFileDropPayload(paths);
    if (closing || completed) return false;
    var form = owner;
    if (form == null) return false;
    return form.ApplySuppressedPayloadOnSta(PayloadKind.FileDropList, dropBytes, null, null);
  }

  public bool SetHtmlWithSuppression(string htmlFragment, string plainFallback) {
    byte[] cfHtmlBytes = BuildCfHtmlBytes(htmlFragment);
    string fallbackText = plainFallback != null ? plainFallback : DerivePlainTextFallback(htmlFragment);
    if (closing || completed) return false;
    var form = owner;
    if (form == null) return false;
    return form.ApplySuppressedPayloadOnSta(PayloadKind.Html, null, cfHtmlBytes, fallbackText);
  }

  public void MarkPasteDispatching(IntPtr targetHwnd){
    if (targetHwnd != IntPtr.Zero) {
      pasteTarget = targetHwnd;
      if (expectedProcessId != 0) AugmentApplicationFrameHostPids(targetHwnd);
    }
    pasteDispatching = true;
  }
  public void MarkPasteSent(IntPtr targetWindowHandle){
    if (targetWindowHandle != IntPtr.Zero) {
      pasteTarget = targetWindowHandle;
      if (expectedProcessId != 0) AugmentApplicationFrameHostPids(targetWindowHandle);
    }
    Interlocked.Exchange(ref pasteSentAtTicks, DateTime.UtcNow.Ticks);
    pasteSent=true;
    var form=owner;if(form!=null&&(read||prePasteAuthorizedRendered||anonymousRendered))form.Poke();
  }
  public bool TryPasteNative(IntPtr targetWindowHandle){
    lock (payloadGate) {
      if (payloadKind == PayloadKind.FileDropList) return false;
    }
    var name=new StringBuilder(128);
    GetClassName(targetWindowHandle,name,name.Capacity);
    if(!IsNativePasteEditClass(name.ToString()))return false;
    uint pid;GetWindowThreadProcessId(targetWindowHandle,out pid);
    if(pid==0||!IsAuthorizedReader(pid))return false;
    // Native edit controls finish WM_PASTE synchronously. If a third-party clipboard
    // monitor (e.g. remote desktop or clipboard manager) briefly holds OpenClipboard
    // right after WM_CLIPBOARDUPDATE, Win32 Edit silently drops WM_PASTE without
    // reading CF_UNICODETEXT. Because delayed rendering is used, !read && !anyRendered
    // proves zero payload was materialized yet, making bounded retry safe with zero
    // risk of double-pasting.
    pasteTarget=targetWindowHandle;
    // A timed-out synchronous message can still reach the edit. Keep this
    // lease's text available just as for a dispatched keyboard paste.
    nativePasteStarted=true;
    int[] retryDelaysMs = new int[] { 20, 35, 50 };
    for (int attempt = 0; attempt <= retryDelaysMs.Length; attempt++) {
      for (int waitIdx = 0; waitIdx < 15 && GetOpenClipboardWindow() != IntPtr.Zero; waitIdx++) {
        Thread.Sleep(10);
      }
      IntPtr result;
      if (SendMessageTimeout(targetWindowHandle, 0x0302, IntPtr.Zero, IntPtr.Zero, 0x0002, 1500, out result) == IntPtr.Zero)
        throw new TimeoutException("COMPUTER_USE_PASTE_UNCONFIRMED: the native paste did not finish within 1.5 s and was not sent again; check the field before retrying.");
      if (read || textRendered || htmlRendered || completed || closing) {
        break;
      }
      if (attempt < retryDelaysMs.Length) {
        Thread.Sleep(retryDelaysMs[attempt]);
      }
    }
    if (!read && !textRendered && !htmlRendered) {
      nativePasteStarted = false;
      return false;
    }
    if (prePasteAuthorizedRendered) { prePasteReadConfirmed = true; read = true; }
    Interlocked.Exchange(ref pasteSentAtTicks, DateTime.UtcNow.Ticks);
    nativePasteCompleted=true;pasteSent=true;
    var form=owner;if(form!=null)form.Poke();
    return true;
  }
  public bool Complete(int timeoutMs){
    if(!completed){
      bool signaled=false;
      bool entered=false;
      lock (eventGate) {
        if (!completed && !handlesDisposed) {
          activeWaiters++;
          entered = true;
        } else {
          signaled = completed;
        }
      }
      if (entered) {
        try { signaled = finished.WaitOne(timeoutMs); }
        catch (ObjectDisposedException) { signaled = completed; }
        finally {
          lock (eventGate) {
            activeWaiters--;
            ReleaseWaitHandlesIfDoneLocked();
          }
        }
      }
      if(!signaled&&!completed)return false;
    }
    if(failure!=null)throw new InvalidOperationException("Clipboard paste failed",failure);
    return read;
  }
  public void Dispose(){
    closing=true;
    var form=owner;if(form!=null)form.Poke();
    if(staThread!=null&&Thread.CurrentThread!=staThread){
      staThread.Join(2000);
    }
    MarkCallerDisposed();
  }
  void Run(){
    bool acquiredTurn = false;
    try {
      acquiredTurn = LeaseTurn.Wait(1500);
      if (!acquiredTurn) throw new InvalidOperationException("Clipboard is busy; previous lease still closing");
      if (closing) throw new OperationCanceledException("Clipboard preparation cancelled");
      using (var form = new Owner(this)) Application.Run(form);
    } catch (Exception error) {
      failure = error;
    } finally {
      if (acquiredTurn) {
        try { LeaseTurn.Release(); } catch (Exception) { }
      }
      MarkThreadExited();
    }
  }
  sealed class Owner:Form {
    readonly WcuClipboardLease lease;
    readonly System.Windows.Forms.Timer timer=new System.Windows.Forms.Timer();
    readonly IntPtr hwnd;
    List<SnapshotEntry> previous;
    DateTime expires, closeDeadline;
    bool rendered, htmlRendered, fileDropRendered;
    uint sequence;
    internal Owner(WcuClipboardLease value){
      lease=value;
      try {
        ShowInTaskbar=false;FormBorderStyle=FormBorderStyle.None;Opacity=0;
        var handle=Handle;
        hwnd=handle;
        if(!OpenClipboardWithRetry(handle,6,()=>lease.closing))
          throw new InvalidOperationException(lease.closing?"Clipboard preparation cancelled":"Clipboard is busy; no input sent");
        try{
          if(lease.closing)throw new OperationCanceledException("Clipboard preparation cancelled");
          IntPtr originalOwner=GetClipboardOwner();
          previous=CaptureSnapshotLocked(originalOwner);
          lease.PreservedFormatCount=previous.Count;
          if(lease.closing)throw new OperationCanceledException("Clipboard preparation cancelled");
          if(!EmptyClipboard())throw new InvalidOperationException("Could not acquire clipboard ownership; no input sent");
          SetClipboardData(CF_UNICODETEXT,IntPtr.Zero);
          WritePrivacyExclusions();
          lease.PrivacyExclusionsWritten=true;
        }finally{CloseClipboard();}
        lock (lease.seqGate) {
          lease.ownerHwnd=handle;
          sequence=GetClipboardSequenceNumber();
          lease.LeaseSequenceNumber=sequence;
        }
        expires=DateTime.UtcNow.AddSeconds(2);timer.Interval=10;timer.Tick+=Tick;timer.Start();
        lease.owner=this;lease.MarkReady();
        if(lease.closing)Poke();
      } catch {
        Dispose();
        throw;
      }
    }
    internal bool ApplySuppressedPayloadOnSta(PayloadKind kind, byte[] dropBytes, byte[] cfHtmlBytes, string fallbackText) {
      if (IsDisposed || !IsHandleCreated || lease.closing || lease.completed) return false;
      if (InvokeRequired) {
        try {
          return (bool)Invoke((Func<bool>)(() => ApplySuppressedPayloadCore(kind, dropBytes, cfHtmlBytes, fallbackText)));
        } catch (ObjectDisposedException) {
          return false;
        } catch (InvalidOperationException) {
          return false;
        }
      }
      return ApplySuppressedPayloadCore(kind, dropBytes, cfHtmlBytes, fallbackText);
    }
    bool ApplySuppressedPayloadCore(PayloadKind kind, byte[] dropBytes, byte[] cfHtmlBytes, string fallbackText) {
      if (IsDisposed || !IsHandleCreated || lease.closing || lease.completed) return false;
      if (!OpenClipboardWithRetry(Handle, 6, () => lease.closing)) return false;
      try {
        if (lease.closing || lease.completed) return false;
        if (GetClipboardOwner() != Handle || GetClipboardSequenceNumber() != sequence) return false;
        uint htmlFmt = 0u;
        if (kind == PayloadKind.Html) {
          htmlFmt = RegisterClipboardFormat(CfHtmlFormatName);
          if (htmlFmt == 0u) return false;
        }
        lock (lease.seqGate) {
          lease.renderingClipboard = true;
          try {
            if (!EmptyClipboard()) return false;
            rendered = false;
            htmlRendered = false;
            fileDropRendered = false;
            lease.textRendered = false;
            lease.htmlRendered = false;
            lease.fileDropRendered = false;
            lease.read = false;
            lease.prePasteAuthorizedRendered = false;
            lease.prePasteReadConfirmed = false;
            lease.anonymousRendered = false;
            lease.pasteBarrierDone = false;
            Interlocked.Exchange(ref lease.prePasteAuthorizedRenderedAtTicks, 0L);
            Interlocked.Exchange(ref lease.anonymousRenderedAtTicks, 0L);
            Interlocked.Exchange(ref lease.firstHtmlFormatRenderedAtTicks, 0L);
            lock (lease.payloadGate) {
              lease.payloadKind = kind;
              lease.fileDropBytes = dropBytes;
              lease.htmlBytes = cfHtmlBytes;
              lease.cfHtmlFormat = htmlFmt;
              if (kind == PayloadKind.Html) lease.text = fallbackText ?? "";
            }
            if (kind == PayloadKind.FileDropList) {
              SetClipboardData(CF_HDROP, IntPtr.Zero);
            } else if (kind == PayloadKind.Html) {
              SetClipboardData(htmlFmt, IntPtr.Zero);
              SetClipboardData(CF_UNICODETEXT, IntPtr.Zero);
            } else {
              SetClipboardData(CF_UNICODETEXT, IntPtr.Zero);
            }
            WritePrivacyExclusions();
            lease.PrivacyExclusionsWritten = true;
            sequence = GetClipboardSequenceNumber();
            lease.LeaseSequenceNumber = sequence;
            expires = DateTime.UtcNow.AddSeconds(2);
            return true;
          } finally {
            lease.renderingClipboard = false;
          }
        }
      } finally {
        CloseClipboard();
      }
    }
    protected override bool ShowWithoutActivation{get{return true;}}
    protected override void SetVisibleCore(bool value){base.SetVisibleCore(false);}
    protected override void OnFormClosed(FormClosedEventArgs e){
      lock (lease.seqGate) {
        if(lease.owner==this)lease.owner=null;
        if(lease.ownerHwnd==hwnd)lease.ownerHwnd=IntPtr.Zero;
      }
      base.OnFormClosed(e);
    }
    bool IsActiveDelayedFormat(uint format) {
      lock (lease.payloadGate) {
        if (lease.payloadKind == PayloadKind.UnicodeText) return format == CF_UNICODETEXT;
        if (lease.payloadKind == PayloadKind.FileDropList) return format == CF_HDROP;
        if (lease.payloadKind == PayloadKind.Html) {
          return (lease.cfHtmlFormat != 0u && format == lease.cfHtmlFormat) || format == CF_UNICODETEXT;
        }
        return false;
      }
    }
    bool HasAnyPayloadRendered() {
      PayloadKind kind;
      lock (lease.payloadGate) { kind = lease.payloadKind; }
      if (kind == PayloadKind.FileDropList) return fileDropRendered;
      if (kind == PayloadKind.Html) return htmlRendered || rendered;
      return rendered;
    }
    bool HasAllActiveFormatsRendered() {
      PayloadKind kind;
      lock (lease.payloadGate) { kind = lease.payloadKind; }
      if (kind == PayloadKind.FileDropList) return fileDropRendered;
      if (kind == PayloadKind.Html) return htmlRendered && rendered;
      return rendered;
    }
    void RenderUnicodeText(){
      if(rendered)return;
      string payload;
      lock (lease.payloadGate) { payload = lease.text ?? ""; }
      int charCount = payload.Length;
      int byteLength = checked((charCount + 1) * 2);
      byte[] bytes = new byte[byteLength];
      if (charCount > 0) Encoding.Unicode.GetBytes(payload, 0, charCount, bytes, 0);
      IntPtr shared = AllocHGlobalFromBytes(bytes);
      lock (lease.seqGate) {
        lease.renderingClipboard=true;
        try {
          if(SetClipboardData(CF_UNICODETEXT,shared)==IntPtr.Zero){GlobalFree(shared);throw new InvalidOperationException("Could not render clipboard text");}
          rendered=true;lease.textRendered=true;sequence=GetClipboardSequenceNumber();lease.LeaseSequenceNumber=sequence;
        } finally {
          lease.renderingClipboard=false;
        }
      }
    }
    void RenderFileDrop(){
      if(fileDropRendered)return;
      byte[] bytes;
      lock (lease.payloadGate) { bytes = lease.fileDropBytes; }
      if (bytes == null || bytes.Length < DropFilesHeaderBytes) throw new InvalidOperationException("Missing clipboard file drop payload");
      IntPtr shared = AllocHGlobalFromBytes(bytes);
      lock (lease.seqGate) {
        lease.renderingClipboard=true;
        try {
          if(SetClipboardData(CF_HDROP,shared)==IntPtr.Zero){GlobalFree(shared);throw new InvalidOperationException("Could not render clipboard file drop list");}
          fileDropRendered=true;lease.fileDropRendered=true;sequence=GetClipboardSequenceNumber();lease.LeaseSequenceNumber=sequence;
        } finally {
          lease.renderingClipboard=false;
        }
      }
    }
    void RenderHtml(){
      if(htmlRendered)return;
      byte[] bytes;
      uint htmlFmt;
      lock (lease.payloadGate) {
        bytes = lease.htmlBytes;
        htmlFmt = lease.cfHtmlFormat;
      }
      if (htmlFmt == 0u || bytes == null || bytes.Length == 0) throw new InvalidOperationException("Missing clipboard HTML payload");
      IntPtr shared = AllocHGlobalFromBytes(bytes);
      lock (lease.seqGate) {
        lease.renderingClipboard=true;
        try {
          if(SetClipboardData(htmlFmt,shared)==IntPtr.Zero){GlobalFree(shared);throw new InvalidOperationException("Could not render clipboard HTML");}
          htmlRendered=true;lease.htmlRendered=true;sequence=GetClipboardSequenceNumber();lease.LeaseSequenceNumber=sequence;
        } finally {
          lease.renderingClipboard=false;
        }
      }
    }
    void RenderFormat(uint format) {
      if (format == CF_UNICODETEXT) { RenderUnicodeText(); return; }
      if (format == CF_HDROP) { RenderFileDrop(); return; }
      uint htmlFmt;
      lock (lease.payloadGate) { htmlFmt = lease.cfHtmlFormat; }
      if (htmlFmt != 0u && format == htmlFmt) { RenderHtml(); return; }
    }
    void RenderAllActiveFormats() {
      PayloadKind kind;
      uint htmlFmt;
      lock (lease.payloadGate) {
        kind = lease.payloadKind;
        htmlFmt = lease.cfHtmlFormat;
      }
      if (kind == PayloadKind.FileDropList) {
        if (!fileDropRendered) RenderFileDrop();
      } else if (kind == PayloadKind.Html) {
        if (!htmlRendered && htmlFmt != 0u) RenderHtml();
        if (!rendered) RenderUnicodeText();
      } else {
        if (!rendered) RenderUnicodeText();
      }
    }
    void HandleRenderAllFormats(){
      // Closing the hidden clipboard owner must never materialize undelivered plaintext onto the clipboard.
      if(lease.Restored||(!lease.restore&&HasAllActiveFormatsRendered()&&(lease.read||lease.nativePasteCompleted||lease.anonymousRendered||(lease.prePasteAuthorizedRendered&&lease.pasteSent))))return;
      if(!OpenClipboard(Handle))return;
      try{
        if(GetClipboardOwner()!=Handle)return;
        if(GetClipboardSequenceNumber()!=sequence)return;
        if(lease.restore&&(CancelledBeforeDispatch||lease.closing||lease.read||lease.prePasteAuthorizedRendered||lease.nativePasteCompleted||lease.anonymousRendered||!HasAnyPayloadRendered())){
          if(RestoreSnapshotLocked(previous)){lease.Restored=true;lease.RestoredWithPrivacyExclusions=true;}
        }else if(!lease.restore&&(lease.read||lease.nativePasteCompleted||lease.anonymousRendered||(lease.prePasteAuthorizedRendered&&lease.pasteSent))){
          if(!HasAllActiveFormatsRendered())RenderAllActiveFormats();
        }else{
          EmptyClipboard();
          WritePrivacyExclusions();
        }
      }catch(Exception){
      }finally{CloseClipboard();}
    }
    protected override void WndProc(ref Message message){
      if(message.Msg==0x305){
        uint requestedFormat=unchecked((uint)message.WParam.ToInt32());
        if(IsActiveDelayedFormat(requestedFormat)){
          if(CancelledBeforeDispatch){message.Result=IntPtr.Zero;return;}
          // WM_RENDERFORMAT is sent with the reader's clipboard still open.
          // Do not call OpenClipboard here.
          IntPtr requester=GetOpenClipboardWindow();
          uint reader=0;
          if(requester!=IntPtr.Zero)GetWindowThreadProcessId(requester,out reader);
          bool authorized=lease.IsAuthorizedReader(reader);
          bool allowAnonymousAfterDispatch=(reader==0&&(lease.pasteSent||lease.pasteDispatching||lease.nativePasteStarted));
          // Verify reader authorization BEFORE rendering payload into shared clipboard memory.
          // Reject all unauthorized known PIDs always, and reject anonymous (reader==0) monitors before paste dispatch (RED-13).
          // After paste dispatch (including during SendKeyChord via MarkPasteDispatching), allow anonymous
          // OpenClipboard(NULL) reads (used by WinUI 3 / offscreen Chromium/Electron) to materialize payload
          // and start a bounded grace period before restoring the previous clipboard and closing the lease.
          if(!authorized&&!allowAnonymousAfterDispatch){
            lease.RejectedRequestCount++;
            lease.LastRejectedProcessId=reader;
            message.Result=IntPtr.Zero;
            return;
          }
          lease.RequestWindow=requester.ToInt64();lease.RequestProcessId=reader;
          try{RenderFormat(requestedFormat);}catch(Exception error){lease.failure=error;lease.MarkFinished();BeginInvoke((Action)(()=>Close()));message.Result=IntPtr.Zero;return;}
          PayloadKind currentKind;
          lock (lease.payloadGate) { currentKind = lease.payloadKind; }
          if(authorized){
            if(lease.pasteSent||lease.nativePasteStarted){
              lease.read=true;
              if(currentKind==PayloadKind.Html){
                Interlocked.CompareExchange(ref lease.firstHtmlFormatRenderedAtTicks,DateTime.UtcNow.Ticks,0L);
                if(lease.pasteSent&&htmlRendered&&rendered)Poke();
              }else if(lease.pasteSent){
                Poke();
              }
            }else{
              // Target read payload before Ctrl+V finished dispatching (e.g. WM_CLIPBOARDUPDATE listener).
              // Keep rendered payload alive through a post-pasteSent grace window so the real Ctrl+V does not read
              // the prematurely restored old clipboard.
              if(!lease.prePasteAuthorizedRendered){
                Interlocked.CompareExchange(ref lease.prePasteAuthorizedRenderedAtTicks,DateTime.UtcNow.Ticks,0L);
                lease.prePasteAuthorizedRendered=true;
              }
            }
          }else if(allowAnonymousAfterDispatch){
            if(!lease.anonymousRendered){
              Interlocked.CompareExchange(ref lease.anonymousRenderedAtTicks,DateTime.UtcNow.Ticks,0L);
              lease.anonymousRendered=true;
            }
          }
          message.Result=IntPtr.Zero;return;
        }
      }
      if(message.Msg==0x306){
        HandleRenderAllFormats();
        message.Result=IntPtr.Zero;return;
      }
      base.WndProc(ref message);
    }
    internal void Poke(){if(IsHandleCreated&&!IsDisposed)try{BeginInvoke((Action)(()=>Tick(this,EventArgs.Empty)));}catch(InvalidOperationException){}}
    bool CancelledBeforeDispatch {
      get{return (lease.closing||DateTime.UtcNow>=expires)&&!lease.pasteSent&&!lease.pasteDispatching&&!lease.nativePasteStarted;}
    }
    void Tick(object sender,EventArgs e){
      try{
        bool own=GetClipboardOwner()==Handle;
        if(!own){Close();return;}
        bool sameLeaseSequence=GetClipboardSequenceNumber()==sequence;
        var now=DateTime.UtcNow;
        long nowTicks=now.Ticks;
        bool timeout=lease.closing||now>=expires;
        long sentTicks=Interlocked.Read(ref lease.pasteSentAtTicks);
        long prePasteTicks=Interlocked.Read(ref lease.prePasteAuthorizedRenderedAtTicks);
        bool prePasteAuthorizedAndSent=!lease.closing&&sameLeaseSequence&&lease.prePasteAuthorizedRendered&&lease.pasteSent;
        bool prePasteGraceElapsed=prePasteAuthorizedAndSent
          &&sentTicks>0
          &&(nowTicks-Math.Max(prePasteTicks,sentTicks))>=PrePasteAuthorizedGraceMs*TimeSpan.TicksPerMillisecond;
        long anonTicks=Interlocked.Read(ref lease.anonymousRenderedAtTicks);
        bool anonymousGraceElapsed=!lease.closing
          &&sameLeaseSequence
          &&lease.anonymousRendered
          &&lease.pasteSent
          &&sentTicks>0
          &&anonTicks>0
          &&(nowTicks-Math.Max(anonTicks,sentTicks))>=AnonymousRenderGraceMs*TimeSpan.TicksPerMillisecond;
        PayloadKind activeKind;
        lock (lease.payloadGate) { activeKind = lease.payloadKind; }
        bool htmlSecondFormatPending=false;
        if(activeKind==PayloadKind.Html&&!timeout&&!lease.closing&&!lease.nativePasteCompleted&&lease.read&&lease.pasteSent&&!(htmlRendered&&rendered)){
          long firstHtmlTicks=Interlocked.Read(ref lease.firstHtmlFormatRenderedAtTicks);
          if(firstHtmlTicks>0&&(nowTicks-firstHtmlTicks)<HtmlSecondFormatGraceMs*TimeSpan.TicksPerMillisecond){
            htmlSecondFormatPending=true;
          }
        }
        if(htmlSecondFormatPending)return;
        if(!timeout&&!lease.nativePasteCompleted&&!(lease.read&&lease.pasteSent)&&!prePasteGraceElapsed&&!anonymousGraceElapsed)return;
        if(ShouldConfirmPrePasteRead(lease.prePasteAuthorizedRendered,lease.pasteSent,lease.closing,own,sameLeaseSequence,prePasteGraceElapsed,timeout)){
          lease.prePasteReadConfirmed=true;
          lease.read=true;
        }
        if(timeout&&closeDeadline==default(DateTime))closeDeadline=now.AddMilliseconds(500);
        if(lease.read&&lease.pasteSent&&!lease.nativePasteCompleted&&!lease.pasteBarrierDone&&!timeout){
          lease.pasteBarrierDone=true;
          if(lease.pasteTarget!=IntPtr.Zero){
            IntPtr dummy;
            SendMessageTimeout(lease.pasteTarget,0x0000,IntPtr.Zero,IntPtr.Zero,0x0002,250,out dummy);
            SendMessageTimeout(lease.pasteTarget,0x0000,IntPtr.Zero,IntPtr.Zero,0x0002,250,out dummy);
          }
        }
        // Taking the lock proves a slow reader has closed its clipboard.
        // Avoid blocking the STA message pump with Thread.Sleep; let the 10ms timer retry.
        if(!OpenClipboard(Handle)){
          if(timeout&&now>=closeDeadline){lease.RestorationFailed=true;Close();}
          return;
        }
        try{
          if(GetClipboardOwner()==Handle){
            bool sameSeq=GetClipboardSequenceNumber()==sequence;
            if(CancelledBeforeDispatch){
              if(sameSeq){
                if(RestoreSnapshotLocked(previous)){lease.Restored=true;lease.RestoredWithPrivacyExclusions=true;}
              }
            }else if(lease.read||lease.nativePasteCompleted||lease.anonymousRendered){
              if(!lease.restore&&!HasAllActiveFormatsRendered()&&sameSeq)RenderAllActiveFormats();
              if(lease.restore&&sameSeq){
                if(RestoreSnapshotLocked(previous)){lease.Restored=true;lease.RestoredWithPrivacyExclusions=true;}
              }
            }else if(sameSeq){
              // Lease timed out or closed without an authorized target read:
              // never leave undelivered plaintext stranded on the global clipboard.
              if(lease.restore){
                if(RestoreSnapshotLocked(previous)){lease.Restored=true;lease.RestoredWithPrivacyExclusions=true;}
              }else{
                EmptyClipboard();
                WritePrivacyExclusions();
              }
            }
          }
        }finally{CloseClipboard();}
        Close();
      }catch(Exception error){if(lease.read||lease.nativePasteCompleted||lease.anonymousRendered)lease.RestorationFailed=true;else lease.failure=error;Close();}
    }
    protected override void Dispose(bool disposing){if(disposing){try{timer.Stop();}catch(Exception){}try{timer.Dispose();}catch(Exception){}}base.Dispose(disposing);}
  }
  delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool OpenClipboard(IntPtr owner);
  [DllImport("user32.dll")] static extern bool CloseClipboard();
  [DllImport("user32.dll")] static extern bool EmptyClipboard();
  [DllImport("user32.dll")] static extern uint EnumClipboardFormats(uint format);
  [DllImport("user32.dll")] static extern bool IsClipboardFormatAvailable(uint format);
  [DllImport("user32.dll")] static extern IntPtr GetClipboardData(uint format);
  [DllImport("user32.dll")] static extern IntPtr SetClipboardData(uint format,IntPtr data);
  [DllImport("user32.dll")] static extern IntPtr GetClipboardOwner();
  [DllImport("user32.dll")] static extern IntPtr GetOpenClipboardWindow();
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint gaFlags);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr hWndParent, EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window,out uint processId);
  [DllImport("user32.dll")] static extern uint GetClipboardSequenceNumber();
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr window,StringBuilder name,int count);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern uint RegisterClipboardFormat(string name);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClipboardFormatName(uint format,StringBuilder name,int maxCount);
  [DllImport("user32.dll",SetLastError=true)] static extern IntPtr SendMessageTimeout(IntPtr hWnd,uint Msg,IntPtr wParam,IntPtr lParam,uint fuFlags,uint uTimeout,out IntPtr lpdwResult);
  [DllImport("gdi32.dll")] static extern uint GetObjectType(IntPtr hgdiobj);
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct PROCESSENTRY32 {
    public uint dwSize;
    public uint cntUsage;
    public uint th32ProcessID;
    public IntPtr th32DefaultHeapID;
    public uint th32ModuleID;
    public uint cntThreads;
    public uint th32ParentProcessID;
    public int pcPriClassBase;
    public uint dwFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
    public string szExeFile;
  }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint processId);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", EntryPoint = "QueryFullProcessImageNameW", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder name, ref uint size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);
  [DllImport("kernel32.dll", EntryPoint = "Process32FirstW", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool Process32First(IntPtr snapshot, ref PROCESSENTRY32 entry);
  [DllImport("kernel32.dll", EntryPoint = "Process32NextW", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool Process32Next(IntPtr snapshot, ref PROCESSENTRY32 entry);
  [DllImport("kernel32.dll")] static extern IntPtr GlobalAlloc(uint flags,UIntPtr size);
  [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr memory);
  [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr memory);
  [DllImport("kernel32.dll")] static extern IntPtr GlobalFree(IntPtr memory);
  [DllImport("kernel32.dll")] static extern UIntPtr GlobalSize(IntPtr memory);
  [DllImport("kernel32.dll")] static extern uint GlobalFlags(IntPtr memory);
}
