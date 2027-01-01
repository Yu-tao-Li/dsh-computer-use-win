// Original Windows UI for DSH. Uses only framework APIs; no input is synthesized.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.Runtime.InteropServices;
using System.Threading;
using System.IO.MemoryMappedFiles;
using System.Security.Principal;
#if WCU_CORE
using System.Text.Json;
#else
using System.Web.Script.Serialization;
#endif
using System.Windows.Forms;

namespace DshTakeover {
  // PowerShell 7 uses modern .NET, where System.Web's serializer is unavailable.
  // Keep the command dictionary's primitive/array shapes identical on both runtimes.
  internal sealed class CommandJson {
#if WCU_CORE
    public string Serialize(object value) { return JsonSerializer.Serialize(value); }
    public T Deserialize<T>(string text) {
      using (var document = JsonDocument.Parse(text)) return (T)ConvertValue(document.RootElement);
    }
    static object ConvertValue(JsonElement value) {
      switch (value.ValueKind) {
        case JsonValueKind.Object:
          var map = new Dictionary<string,object>();
          foreach (var entry in value.EnumerateObject()) map.Add(entry.Name, ConvertValue(entry.Value));
          return map;
        case JsonValueKind.Array:
          var items = new List<object>();
          foreach (var entry in value.EnumerateArray()) items.Add(ConvertValue(entry));
          return items.ToArray();
        case JsonValueKind.String: return value.GetString();
        case JsonValueKind.Number:
          long integer;
          if (value.TryGetInt64(out integer)) return integer;
          return value.GetDouble();
        case JsonValueKind.True: return true;
        case JsonValueKind.False: return false;
        default: return null;
      }
    }
#else
    readonly JavaScriptSerializer inner = new JavaScriptSerializer();
    public string Serialize(object value) { return inner.Serialize(value); }
    public T Deserialize<T>(string text) { return inner.Deserialize<T>(text); }
#endif
  }
  // The words drawn here arrive with each command, in the DSH interface
  // language (mcp/overlay-strings.mjs, #74). A missing key shows as itself.
  internal static class Words {
    static Dictionary<string,object> current = new Dictionary<string,object>();
    internal static void Use(object strings) {
      var table = strings as Dictionary<string,object>;
      if (table == null) return;
      foreach (var entry in table) current[entry.Key] = entry.Value;
    }
    internal static string Get(string key) { object value; return current.TryGetValue(key, out value) && value is string ? (string)value : key; }
    internal static string Get(string key, string fallback) {
      object value;
      return current.TryGetValue(key, out value) && value is string && ((string)value).Length > 0 ? (string)value : fallback;
    }
    internal static string Format(string key, params object[] values) {
      try { return String.Format(System.Globalization.CultureInfo.InvariantCulture, Get(key), values); }
      catch (FormatException) { return Get(key); }
    }
  }
  public static class Host {
    public static void Run(string eventName, bool testMode) {
      try { Native.SetProcessDpiAwarenessContext(new IntPtr(-4)); Native.SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch (EntryPointNotFoundException) { }
      Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
      Application.EnableVisualStyles();
      CursorSkin.Simulated = testMode;
      PowerAwake.TestTracePath = testMode ? Environment.GetEnvironmentVariable("WCU_TEST_POWER_TRACE_FILE") : null;
      if (!testMode) {
        CursorSkin.RecoverLeftover();
        AppDomain.CurrentDomain.ProcessExit += delegate { CursorSkin.Restore(); };
        AppDomain.CurrentDomain.UnhandledException += delegate { CursorSkin.Restore(); };
      }
      try { using (var context = new Controller(eventName, testMode)) Application.Run(context); }
      finally { PowerAwake.Release("finally"); CursorSkin.Restore(); }
    }
    public static Rectangle ClampRectToWorkArea(Rectangle rect, Rectangle[] workAreas) {
      return Native.ClampRectToWorkArea(rect, workAreas);
    }
    public static Rectangle ClampRectToWorkArea(Rectangle rect) {
      return Native.ClampRectToWorkArea(rect);
    }
    public static Rectangle ComputeProgressPresetBounds(Rectangle area, Size size, string position, Rectangle compactBounds, float dpiScale) {
      return ProgressFrame.PresetBounds(area, size, position, compactBounds, dpiScale);
    }
    public static Size ComputeProgressMinimumSize(float dpiScale) {
      return ProgressFrame.ScaledMinimumSize(dpiScale);
    }
    public static Rectangle ComputeProgressHeaderRect(int width, float dpiScale, bool locked) {
      return ProgressFrame.HeaderTextRectFor(width, dpiScale, locked);
    }
    public static Rectangle ComputeProgressPauseZone(int width, float dpiScale) {
      return ProgressFrame.PauseZoneFor(width, dpiScale);
    }
    public static Rectangle ComputeProgressLockedPauseZone(int width, float dpiScale) {
      return ProgressFrame.LockedPauseZoneFor(width, dpiScale);
    }
    public static string ResolveProgressLaneMode(string laneMode, bool? indicator, bool fallbackIndicator) {
      return ProgressFrame.ResolveLaneMode(laneMode, indicator, fallbackIndicator);
    }
    public static bool IsSoftPauseInboxConfigured() {
      return Controller.IsSoftPauseInboxConfigured();
    }
    public static Rectangle ComputeHostCompactBounds(Rectangle work, Size visible, float dpiScale) {
      return HostCompact.CompactBounds(work, visible, dpiScale);
    }
    public static Rectangle ResolveHostRestoreBounds(Rectangle originalBounds, Rectangle[] workAreas) {
      return HostCompact.ResolveRestoreBounds(originalBounds, workAreas);
    }
    public static string[] GetImeCandidateWindowClasses() {
      return (string[])Native.ImeCandidateWindowClasses.Clone();
    }
    public static bool IsImeCandidateWindowClass(string className) {
      return Native.IsImeCandidateClass(className);
    }
    public static bool IsImeCandidateWindow(string className, string processName, int width, int height) {
      return Native.IsImeCandidateWindow(className, processName, width, height);
    }
    public static bool IsVisibleCandidateWindowSize(int width, int height) {
      return Native.IsVisibleCandidateSize(width, height);
    }
    public static bool HasVisibleImeCandidateWindow() {
      return Native.HasVisibleImeCandidateWindow();
    }
    public static string ResolveHandoffInboxJsonlPath() {
      return Controller.ResolveHandoffInboxJsonlPath();
    }
    public static string ResolveHandoffInboxDirPath() {
      return Controller.ResolveHandoffInboxDirPath();
    }
  }

  internal static class Native {
    internal delegate IntPtr Hook(int code, IntPtr message, IntPtr data);
    [StructLayout(LayoutKind.Sequential)] internal struct Key { public uint vk, scan, flags, time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Sequential)] internal struct Point { public int x, y; public Point(int a,int b) {x=a;y=b;} }
    [StructLayout(LayoutKind.Sequential)] internal struct Size { public int cx, cy; public Size(int a,int b) {cx=a;cy=b;} }
    [StructLayout(LayoutKind.Sequential)] internal struct Rect { public int left,top,right,bottom; internal Rectangle Bounds { get { return Rectangle.FromLTRB(left,top,right,bottom); } } }
    [StructLayout(LayoutKind.Sequential)] internal struct MonitorInfo { public uint size; public Rect bounds,work; public uint flags; }
    internal delegate bool MonitorCallback(IntPtr monitor,IntPtr dc,IntPtr rectangle,IntPtr data);
    [StructLayout(LayoutKind.Sequential, Pack=1)] internal struct Blend { public byte op, flags, alpha, format; }
    [StructLayout(LayoutKind.Sequential)] internal struct IconInfo { public bool icon; public int hotX, hotY; public IntPtr mask, color; }
    [DllImport("user32.dll", SetLastError=true)] internal static extern bool GetIconInfo(IntPtr icon, out IconInfo info);
    [DllImport("user32.dll")] internal static extern IntPtr LoadCursor(IntPtr instance, IntPtr name);
    [DllImport("user32.dll")] internal static extern uint GetDpiForSystem();
    [DllImport("user32.dll")] internal static extern uint GetDpiForWindow(IntPtr window);
    [DllImport("user32.dll")] internal static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll", SetLastError=true)] internal static extern bool SystemParametersInfo(uint action, uint param, out int value, uint ini);
    [DllImport("user32.dll")] internal static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll", SetLastError=true)] internal static extern IntPtr SetWindowsHookEx(int id, Hook callback, IntPtr module, uint thread);
    [DllImport("user32.dll")] internal static extern bool UnhookWindowsHookEx(IntPtr hook);
    [DllImport("user32.dll")] internal static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr message, IntPtr data);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] internal static extern IntPtr GetModuleHandle(string name);
    [DllImport("user32.dll")] internal static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] internal static extern short GetAsyncKeyState(int vk);
    [DllImport("imm32.dll")] internal static extern IntPtr ImmGetDefaultIMEWnd(IntPtr window);
    [DllImport("user32.dll")] internal static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out IntPtr result);
    // The input method of the window in front is open in native (non-Latin)
    // conversion mode: WM_IME_CONTROL to its thread's default IME window
    // (IMC_GETOPENSTATUS, IMC_GETCONVERSIONMODE). Null when it does not answer.
    internal static bool? ImeNative() {
      IntPtr front = GetForegroundWindow();
      if (front == IntPtr.Zero) return null;
      IntPtr ime = ImmGetDefaultIMEWnd(front);
      if (ime == IntPtr.Zero) return false;
      IntPtr open, mode;
      if (SendMessageTimeout(ime, 0x283, new IntPtr(5), IntPtr.Zero, 2, 100, out open) == IntPtr.Zero) return null;
      if (open == IntPtr.Zero) return false;
      if (SendMessageTimeout(ime, 0x283, new IntPtr(1), IntPtr.Zero, 2, 100, out mode) == IntPtr.Zero) return null;
      return (mode.ToInt64() & 1) != 0;
    }
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] internal static extern int GetClassName(IntPtr window, System.Text.StringBuilder name, int count);
    [DllImport("dwmapi.dll", EntryPoint="DwmGetWindowAttribute")] internal static extern int DwmGetWindowCloaked(IntPtr window, int attribute, out int value, int size);
    [DllImport("user32.dll")] internal static extern bool GetLayeredWindowAttributes(IntPtr window, out uint key, out byte alpha, out uint flags);
    // Modern TSF and third-party Chinese IME candidate window class names.
    internal static readonly string[] ImeCandidateWindowClasses = new string[] {
      "SoPY_Comp",
      "WeaselCandidate",
      "WeType.NativeCandidate.Direct2D.v2",
      "Microsoft.IME.UIManager.CandidateWindow.Host",
      "QQPinyinCompWnd",
      "BaiduIME_Comp"
    };
    static readonly HashSet<string> ImeCandidateClassSet = new HashSet<string>(ImeCandidateWindowClasses, StringComparer.OrdinalIgnoreCase) {
      "Sogou_Candidate",
      "SG_Candidate",
      "Sogou_Comp",
      "QQPinyin_Comp"
    };
    static readonly string[] ImeCandidateClassPrefixes = new string[] {
      "WeType.NativeCandidate.",
      "Sogou_Candidate",
      "SG_Candidate",
      "Sogou_Comp",
      "iFlyIME",
      "BaiduIME_Comp",
      "QQPinyinComp"
    };
    static readonly HashSet<string> ModernMsImeProcesses = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
      "TextInputHost.exe",
      "ChsIME.exe"
    };
    static readonly HashSet<string> SogouImeProcesses = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
      "SogouImeBroker.exe",
      "SogouCloud.exe",
      "SGTool.exe"
    };
    internal static bool IsImeCandidateClass(string className) {
      if (String.IsNullOrEmpty(className)) return false;
      if (ImeCandidateClassSet.Contains(className)) return true;
      for (int i = 0; i < ImeCandidateClassPrefixes.Length; i++) {
        if (className.StartsWith(ImeCandidateClassPrefixes[i], StringComparison.OrdinalIgnoreCase)) return true;
      }
      return false;
    }
    internal static bool IsVisibleCandidateSize(int width, int height) {
      return width > 10 && height > 10;
    }
    internal static bool IsBoundedCandidateSize(int width, int height) {
      return width > 10 && height > 10 && width <= 1200 && height <= 450;
    }
    internal static bool IsImeCandidateWindow(string className, string processName, int width, int height) {
      if (!IsVisibleCandidateSize(width, height)) return false;
      if (IsImeCandidateClass(className)) return true;
      if (String.IsNullOrEmpty(className) || String.IsNullOrEmpty(processName)) return false;
      string exeName = System.IO.Path.GetFileName(processName);
      if (String.IsNullOrEmpty(exeName)) return false;
      // Win11 modern Microsoft Pinyin candidate popups run inside TextInputHost.exe / ChsIME.exe
      // as Windows.UI.Core.CoreWindow; bound dimensions to avoid matching full-screen UWP surfaces.
      if (String.Equals(className, "Windows.UI.Core.CoreWindow", StringComparison.OrdinalIgnoreCase)) {
        return ModernMsImeProcesses.Contains(exeName) && IsBoundedCandidateSize(width, height);
      }
      // Sogou IME candidate variants hosted by Sogou processes (never match SoPY_Status / status bars).
      if (SogouImeProcesses.Contains(exeName)) {
        if (className.IndexOf("Status", StringComparison.OrdinalIgnoreCase) >= 0) return false;
        if ((className.StartsWith("SoPY_", StringComparison.OrdinalIgnoreCase) || className.StartsWith("Sogou", StringComparison.OrdinalIgnoreCase))
          && IsBoundedCandidateSize(width, height)) {
          return true;
        }
      }
      // WeType candidate variants across engine upgrades.
      if (exeName.StartsWith("WeType", StringComparison.OrdinalIgnoreCase)
        && className.IndexOf("Candidate", StringComparison.OrdinalIgnoreCase) >= 0
        && IsBoundedCandidateSize(width, height)) {
        return true;
      }
      return false;
    }
    internal static bool HasVisibleImeCandidateWindow() {
      bool found = false;
      var classBuf = new System.Text.StringBuilder(128);
      try {
        EnumWindows(delegate(IntPtr hwnd, IntPtr data) {
          if (!IsWindowVisible(hwnd) || IsIconic(hwnd)) return true;
          Rect r;
          if (!GetWindowRect(hwnd, out r)) return true;
          int width = r.right - r.left, height = r.bottom - r.top;
          if (!IsVisibleCandidateSize(width, height)) return true;
          classBuf.Length = 0;
          int len = GetClassName(hwnd, classBuf, classBuf.Capacity);
          if (len <= 0) return true;
          string cls = classBuf.ToString();
          bool matched = IsImeCandidateClass(cls);
          if (!matched && IsBoundedCandidateSize(width, height)) {
            bool maybeProcessCandidate = String.Equals(cls, "Windows.UI.Core.CoreWindow", StringComparison.OrdinalIgnoreCase)
              || cls.StartsWith("SoPY_", StringComparison.OrdinalIgnoreCase)
              || cls.StartsWith("Sogou", StringComparison.OrdinalIgnoreCase)
              || cls.IndexOf("Candidate", StringComparison.OrdinalIgnoreCase) >= 0;
            if (maybeProcessCandidate) {
              uint pid;
              GetWindowThreadProcessId(hwnd, out pid);
              if (pid != 0) {
                string image = ProcessImage(pid);
                if (!String.IsNullOrEmpty(image)) matched = IsImeCandidateWindow(cls, image, width, height);
              }
            }
          }
          if (!matched) return true;
          int cloaked;
          if (DwmGetWindowCloaked(hwnd, 14, out cloaked, sizeof(int)) == 0 && cloaked != 0) return true;
          int exStyle = GetWindowLong(hwnd, -20);
          if ((exStyle & 0x80000) != 0) {
            uint key, lwaFlags; byte alpha;
            if (GetLayeredWindowAttributes(hwnd, out key, out alpha, out lwaFlags) && (lwaFlags & 0x2u) != 0 && alpha == 0) return true;
          }
          found = true;
          return false;
        }, IntPtr.Zero);
      } catch (System.ComponentModel.Win32Exception) {
        return false;
      } catch (ExternalException) {
        return false;
      }
      return found;
    }
    [DllImport("user32.dll",SetLastError=true)] internal static extern bool GetCursorPos(out Point point);
    [DllImport("user32.dll")] internal static extern IntPtr MonitorFromPoint(Point point, uint flags);
    [DllImport("user32.dll",SetLastError=true)] internal static extern bool EnumDisplayMonitors(IntPtr dc,IntPtr clip,MonitorCallback callback,IntPtr data);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] internal static extern bool GetMonitorInfo(IntPtr monitor,ref MonitorInfo info);
    [DllImport("shcore.dll")] internal static extern int GetDpiForMonitor(IntPtr monitor, int type, out uint x, out uint y);
    [DllImport("user32.dll")] internal static extern int GetWindowLong(IntPtr window, int index);
    [DllImport("user32.dll")] internal static extern int SetWindowLong(IntPtr window,int index,int value);
    [DllImport("user32.dll")] internal static extern bool SetWindowDisplayAffinity(IntPtr window, uint affinity);
    internal static bool ApplyDisplayAffinity(Form window, bool visible){if(window==null||!window.IsHandleCreated)return true;bool ok=SetWindowDisplayAffinity(window.Handle,visible?0u:0x11u);if(!ok&&!visible&&window.Visible)window.Hide();return ok;}
    [DllImport("dwmapi.dll")] internal static extern int DwmFlush();
    [DllImport("user32.dll")] internal static extern bool GetWindowDisplayAffinity(IntPtr window, out uint affinity);
    [DllImport("user32.dll")] internal static extern bool SetWindowPos(IntPtr window,IntPtr after,int x,int y,int width,int height,uint flags);
    [StructLayout(LayoutKind.Sequential)] internal struct ScrollInfo {public uint size,mask;public int minimum,maximum;public uint page;public int position,track;}
    [StructLayout(LayoutKind.Sequential,Pack=4)] internal struct ParagraphFormat {
      public uint size,mask;public short numbering,reserved;public int startIndent,rightIndent,offset;public short alignment,tabCount;
      [MarshalAs(UnmanagedType.ByValArray,SizeConst=32)] public int[] tabs;
      public int spaceBefore,spaceAfter,lineSpacing;public short style;public byte lineRule,outline;
      public short shadingWeight,shadingStyle,numberingStart,numberingStyle,numberingTab,borderSpace,borderWidth,borders;
    }
    [DllImport("user32.dll")] internal static extern bool GetScrollInfo(IntPtr window,int bar,ref ScrollInfo info);
    [DllImport("user32.dll")] internal static extern IntPtr SendMessage(IntPtr window,uint message,IntPtr wParam,IntPtr lParam);
    [DllImport("user32.dll",EntryPoint="SendMessageW")] internal static extern IntPtr SendPointMessage(IntPtr window,uint message,IntPtr wParam,ref Point point);
    [DllImport("user32.dll",EntryPoint="SendMessageW")] internal static extern IntPtr SendParagraphMessage(IntPtr window,uint message,IntPtr wParam,ref ParagraphFormat format);
    [DllImport("user32.dll")] internal static extern bool PrintWindow(IntPtr window,IntPtr dc,uint flags);
    [DllImport("user32.dll")] internal static extern IntPtr GetDC(IntPtr window);
    [DllImport("user32.dll")] internal static extern int ReleaseDC(IntPtr window, IntPtr dc);
    [DllImport("gdi32.dll")] internal static extern IntPtr CreateCompatibleDC(IntPtr dc);
    [DllImport("gdi32.dll")] internal static extern IntPtr SelectObject(IntPtr dc, IntPtr value);
    [DllImport("gdi32.dll")] internal static extern bool DeleteObject(IntPtr value);
    [DllImport("gdi32.dll")] internal static extern bool DeleteDC(IntPtr dc);
    [DllImport("user32.dll", SetLastError=true)] internal static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr screenDc, ref Point destination, ref Size size, IntPtr sourceDc, ref Point source, uint key, ref Blend blend, uint flags);
    // Only the window's opacity changes: no new surface, position or size.
    [DllImport("user32.dll", EntryPoint="UpdateLayeredWindow", SetLastError=true)] internal static extern bool UpdateLayeredOpacity(IntPtr hwnd, IntPtr screenDc, IntPtr destination, IntPtr size, IntPtr sourceDc, IntPtr source, uint key, ref Blend blend, uint flags);
    [DllImport("user32.dll", SetLastError=true)] internal static extern bool SetSystemCursor(IntPtr cursor, uint id);
    [DllImport("user32.dll")] internal static extern IntPtr CopyIcon(IntPtr icon);
    [DllImport("user32.dll", SetLastError=true)] internal static extern IntPtr CreateIconIndirect(ref IconInfo info);
    [DllImport("user32.dll")] internal static extern bool DestroyIcon(IntPtr icon);
    [DllImport("user32.dll", EntryPoint="SystemParametersInfoW", SetLastError=true)] internal static extern bool SystemParametersInfoPointer(uint action, uint param, IntPtr value, uint ini);
    [StructLayout(LayoutKind.Sequential)] internal struct Msg { public IntPtr window; public uint message; public IntPtr wParam, lParam; public uint time; public Point point; public uint extra; }
    [DllImport("user32.dll")] internal static extern int GetMessage(out Msg message, IntPtr window, uint first, uint last);
    [DllImport("user32.dll")] internal static extern bool PeekMessage(out Msg message, IntPtr window, uint first, uint last, uint remove);
    [DllImport("user32.dll")] internal static extern bool PostThreadMessage(uint thread, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("kernel32.dll")] internal static extern uint GetCurrentThreadId();
    internal static int LastDisplayError;
    internal static Rectangle[] ActiveDisplays() {
      var result = new List<Rectangle>();
      try {
        if (!EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate(IntPtr monitor, IntPtr dc, IntPtr rect, IntPtr data) {
          var info = new MonitorInfo { size = (uint)Marshal.SizeOf(typeof(MonitorInfo)) };
          if (GetMonitorInfo(monitor, ref info) && info.bounds.right > info.bounds.left && info.bounds.bottom > info.bounds.top) result.Add(info.bounds.Bounds);
          return true;
        }, IntPtr.Zero)) {
          LastDisplayError = Marshal.GetLastWin32Error();
          return new Rectangle[0];
        }
      } catch (System.ComponentModel.Win32Exception ex) {
        LastDisplayError = ex.NativeErrorCode;
        return new Rectangle[0];
      } catch (ExternalException) {
        return new Rectangle[0];
      }
      LastDisplayError = 0;
      result.Sort(delegate(Rectangle a, Rectangle b) { int x = a.Left.CompareTo(b.Left); return x != 0 ? x : a.Top.CompareTo(b.Top); });
      return result.ToArray();
    }
    internal static Rectangle DisplayFromPoint(Point point) {
      try {
        var info = new MonitorInfo { size = (uint)Marshal.SizeOf(typeof(MonitorInfo)) };
        IntPtr monitor = MonitorFromPoint(point, 2);
        if (monitor == IntPtr.Zero || !GetMonitorInfo(monitor, ref info)) return Rectangle.Empty;
        return info.bounds.Bounds;
      } catch (System.ComponentModel.Win32Exception) {
        return Rectangle.Empty;
      } catch (ExternalException) {
        return Rectangle.Empty;
      }
    }
    internal static string DisplayIdentity(Rectangle bounds) {
      IntPtr monitor=MonitorFromPoint(new Point(bounds.Left+bounds.Width/2,bounds.Top+bounds.Height/2),2);
      uint x=96,y=96;try{if(GetDpiForMonitor(monitor,0,out x,out y)!=0)x=y=96;}catch(EntryPointNotFoundException){}
      return bounds.ToString()+"/"+monitor.ToInt64()+"/"+x+"/"+y;
    }
    internal static float ScaleForDisplay(Rectangle bounds) {
      IntPtr monitor = MonitorFromPoint(new Point(bounds.Left + bounds.Width / 2, bounds.Top + bounds.Height / 2), 2);
      uint x = 96, y = 96;
      try { if (GetDpiForMonitor(monitor, 0, out x, out y) == 0 && x > 0) return Math.Max(1f, Math.Min(3f, x / 96f)); }
      catch (EntryPointNotFoundException) { }
      return Math.Max(1f, Math.Min(2f, bounds.Width / 1920f));
    }
    internal static float ScaleForWindowMonitor(IntPtr window, Rectangle work) {
      try {
        IntPtr monitor = window != IntPtr.Zero ? MonitorFromWindow(window, 2) : IntPtr.Zero;
        if (monitor != IntPtr.Zero) {
          uint x = 96, y = 96;
          if (GetDpiForMonitor(monitor, 0, out x, out y) == 0 && x > 0) return Math.Max(1f, Math.Min(3f, x / 96f));
        }
      } catch (EntryPointNotFoundException) { }
      if (window != IntPtr.Zero) {
        try {
          uint dpi = GetDpiForWindow(window);
          if (dpi > 0) return Math.Max(1f, Math.Min(3f, dpi / 96f));
        } catch (EntryPointNotFoundException) { }
      }
      return !work.IsEmpty ? ScaleForDisplay(work) : 1f;
    }
    internal static void KeepOnTop(IntPtr window) { SetWindowPos(window,new IntPtr(-1),0,0,0,0,0x213); }
    [StructLayout(LayoutKind.Sequential)] internal struct Placement { public uint length, flags, showCmd; public Point minPosition, maxPosition; public Rect normal; }
    [DllImport("user32.dll")] internal static extern bool GetWindowPlacement(IntPtr window, ref Placement placement);
    [DllImport("user32.dll")] internal static extern bool SetWindowPlacement(IntPtr window, ref Placement placement);
    [DllImport("user32.dll")] internal static extern bool ShowWindow(IntPtr window, int command);
    [DllImport("user32.dll")] internal static extern bool ShowWindowAsync(IntPtr window, int command);
    [DllImport("user32.dll")] internal static extern bool GetWindowRect(IntPtr window, out Rect rect);
    [DllImport("user32.dll")] internal static extern bool IsWindow(IntPtr window);
    [DllImport("user32.dll")] internal static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] internal static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] internal static extern bool IsZoomed(IntPtr window);
    [DllImport("user32.dll")] internal static extern IntPtr GetWindow(IntPtr window, uint command);
    [DllImport("user32.dll")] internal static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    internal delegate bool WindowCallback(IntPtr window, IntPtr data);
    [DllImport("user32.dll")] internal static extern bool EnumWindows(WindowCallback callback, IntPtr data);
    [DllImport("user32.dll")] internal static extern IntPtr MonitorFromWindow(IntPtr window, uint flags);
    [DllImport("dwmapi.dll")] internal static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out Rect value, int size);
    [DllImport("kernel32.dll", SetLastError=true)] internal static extern IntPtr OpenProcess(uint access, bool inherit, uint id);
    [DllImport("kernel32.dll")] internal static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] internal static extern bool QueryFullProcessImageName(IntPtr process, uint flags, System.Text.StringBuilder name, ref uint size);
    internal static string ProcessImage(uint id) {
      IntPtr process = OpenProcess(0x1000, false, id);
      if (process == IntPtr.Zero) return null;
      try { var name = new System.Text.StringBuilder(1024); uint size = 1024; return QueryFullProcessImageName(process, 0, name, ref size) ? name.ToString() : null; }
      finally { CloseHandle(process); }
    }
    internal static Rectangle WorkArea(IntPtr window) {
      var info = new MonitorInfo { size = (uint)Marshal.SizeOf(typeof(MonitorInfo)) };
      return GetMonitorInfo(MonitorFromWindow(window, 2), ref info) ? info.work.Bounds : Rectangle.Empty;
    }
    internal const uint ES_SYSTEM_REQUIRED = 0x00000001u;
    internal const uint ES_DISPLAY_REQUIRED = 0x00000002u;
    internal const uint ES_CONTINUOUS = 0x80000000u;
    [DllImport("kernel32.dll", SetLastError=true)] internal static extern uint SetThreadExecutionState(uint esFlags);
    internal static readonly string CurrentUserSid = ReadCurrentUserSid();
    static string ReadCurrentUserSid() {
      try {
        using (var id = WindowsIdentity.GetCurrent()) {
          return id != null && id.User != null ? id.User.Value : "default";
        }
      } catch (Exception) {
        return "default";
      }
    }
    static readonly int[] FileRetryBackoffMs = new int[] { 15, 30, 60, 120, 200 };
    static bool IsTransientFileError(Exception ex) {
      if (ex is UnauthorizedAccessException) return true;
      var io = ex as System.IO.IOException;
      if (io == null) return false;
      int code = io.HResult & 0xFFFF;
      return code == 32 || code == 33 || code == 5 || code == 183;
    }
    internal static bool WriteFileAtomicWithRetry(string targetPath, string content) {
      if (String.IsNullOrEmpty(targetPath)) return false;
      string dir = System.IO.Path.GetDirectoryName(targetPath);
      string fileName = System.IO.Path.GetFileName(targetPath);
      if (String.IsNullOrEmpty(fileName)) return false;
      var utf8 = new System.Text.UTF8Encoding(false);
      string tempPath = System.IO.Path.Combine(
        String.IsNullOrEmpty(dir) ? "." : dir,
        "." + fileName + "." + System.Diagnostics.Process.GetCurrentProcess().Id + "." + Guid.NewGuid().ToString("N").Substring(0, 8) + ".tmp");
      bool moved = false;
      try {
        if (!String.IsNullOrEmpty(dir)) System.IO.Directory.CreateDirectory(dir);
        for (int attempt = 0; ; attempt++) {
          try {
            System.IO.File.WriteAllText(tempPath, content, utf8);
            break;
          } catch (Exception ex) {
            if (!IsTransientFileError(ex) || attempt >= FileRetryBackoffMs.Length) return false;
            Thread.Sleep(FileRetryBackoffMs[attempt]);
          }
        }
        for (int attempt = 0; ; attempt++) {
          try {
            if (System.IO.File.Exists(targetPath)) {
              System.IO.File.Replace(tempPath, targetPath, null, true);
            } else {
              System.IO.File.Move(tempPath, targetPath);
            }
            moved = true;
            return true;
          } catch (Exception ex) {
            if (!IsTransientFileError(ex) || attempt >= FileRetryBackoffMs.Length) return false;
            Thread.Sleep(FileRetryBackoffMs[attempt]);
          }
        }
      } catch (Exception) {
        return false;
      } finally {
        if (!moved) {
          try { if (System.IO.File.Exists(tempPath)) System.IO.File.Delete(tempPath); } catch (Exception) { }
        }
      }
    }
    internal static bool AppendFileWithRetry(string targetPath, string content) {
      if (String.IsNullOrEmpty(targetPath)) return false;
      try {
        string dir = System.IO.Path.GetDirectoryName(targetPath);
        if (!String.IsNullOrEmpty(dir)) System.IO.Directory.CreateDirectory(dir);
        byte[] data = new System.Text.UTF8Encoding(false).GetBytes(content);
        for (int attempt = 0; ; attempt++) {
          try {
            using (var stream = new System.IO.FileStream(targetPath, System.IO.FileMode.Append, System.IO.FileAccess.Write, System.IO.FileShare.ReadWrite)) {
              stream.Write(data, 0, data.Length);
              stream.Flush();
            }
            return true;
          } catch (Exception ex) {
            if (!IsTransientFileError(ex) || attempt >= FileRetryBackoffMs.Length) return false;
            Thread.Sleep(FileRetryBackoffMs[attempt]);
          }
        }
      } catch (Exception) {
        return false;
      }
    }
    internal static Rectangle PrimaryWorkArea() {
      try {
        var info = new MonitorInfo { size = (uint)Marshal.SizeOf(typeof(MonitorInfo)) };
        IntPtr monitor = MonitorFromPoint(new Point(0, 0), 1);
        if (monitor != IntPtr.Zero && GetMonitorInfo(monitor, ref info)) return info.work.Bounds;
        var primary = Screen.PrimaryScreen;
        return primary != null ? primary.WorkingArea : Rectangle.Empty;
      } catch (System.ComponentModel.Win32Exception) {
        return Rectangle.Empty;
      } catch (ExternalException) {
        return Rectangle.Empty;
      }
    }
    internal static Rectangle PrimaryMonitorBounds() {
      try {
        var info = new MonitorInfo { size = (uint)Marshal.SizeOf(typeof(MonitorInfo)) };
        IntPtr monitor = MonitorFromPoint(new Point(0, 0), 1);
        if (monitor != IntPtr.Zero && GetMonitorInfo(monitor, ref info)) return info.bounds.Bounds;
        var primary = Screen.PrimaryScreen;
        return primary != null ? primary.Bounds : Rectangle.Empty;
      } catch (System.ComponentModel.Win32Exception) {
        return Rectangle.Empty;
      } catch (ExternalException) {
        return Rectangle.Empty;
      }
    }
    internal static Rectangle[] ActiveWorkAreas() {
      var result = new List<Rectangle>();
      try {
        if (!EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate(IntPtr monitor, IntPtr dc, IntPtr rect, IntPtr data) {
          var info = new MonitorInfo { size = (uint)Marshal.SizeOf(typeof(MonitorInfo)) };
          if (GetMonitorInfo(monitor, ref info) && info.work.right > info.work.left && info.work.bottom > info.work.top) result.Add(info.work.Bounds);
          return true;
        }, IntPtr.Zero)) {
          Rectangle primary = PrimaryWorkArea();
          return primary.IsEmpty ? new Rectangle[0] : new Rectangle[] { primary };
        }
      } catch (System.ComponentModel.Win32Exception) {
        Rectangle primary = PrimaryWorkArea();
        return primary.IsEmpty ? new Rectangle[0] : new Rectangle[] { primary };
      } catch (ExternalException) {
        Rectangle primary = PrimaryWorkArea();
        return primary.IsEmpty ? new Rectangle[0] : new Rectangle[] { primary };
      }
      result.Sort(delegate(Rectangle a, Rectangle b) { int x = a.Left.CompareTo(b.Left); return x != 0 ? x : a.Top.CompareTo(b.Top); });
      return result.ToArray();
    }
    internal static bool HasUsableWorkAreaIntersection(Rectangle rect, Rectangle[] workAreas) {
      if (workAreas == null || workAreas.Length == 0 || rect.Width <= 0 || rect.Height <= 0) return true;
      int minW = Math.Min(80, Math.Max(1, rect.Width / 2));
      int minH = Math.Min(40, Math.Max(1, rect.Height / 2));
      for (int i = 0; i < workAreas.Length; i++) {
        Rectangle wa = workAreas[i];
        if (wa.Width <= 0 || wa.Height <= 0) continue;
        Rectangle inter = Rectangle.Intersect(rect, wa);
        if (inter.Width >= minW && inter.Height >= minH) return true;
      }
      return false;
    }
    internal static Rectangle ClampRectToWorkArea(Rectangle rect) {
      Rectangle[] areas = ActiveWorkAreas();
      if (areas.Length == 0) {
        Rectangle primary = PrimaryWorkArea();
        if (!primary.IsEmpty) areas = new Rectangle[] { primary };
      }
      return ClampRectToWorkArea(rect, areas);
    }
    internal static Rectangle ClampRectToWorkArea(Rectangle rect, Rectangle[] workAreas) {
      if (workAreas == null || workAreas.Length == 0) return rect;
      Rectangle best = Rectangle.Empty;
      long bestInterArea = 0;
      for (int i = 0; i < workAreas.Length; i++) {
        Rectangle wa = workAreas[i];
        if (wa.Width <= 0 || wa.Height <= 0) continue;
        Rectangle inter = Rectangle.Intersect(rect, wa);
        if (inter.Width > 0 && inter.Height > 0) {
          long area = (long)inter.Width * inter.Height;
          if (area > bestInterArea) { bestInterArea = area; best = wa; }
        }
      }
      if (best.IsEmpty) {
        double cx = rect.Left + rect.Width * 0.5;
        double cy = rect.Top + rect.Height * 0.5;
        double bestDist2 = Double.MaxValue;
        for (int i = 0; i < workAreas.Length; i++) {
          Rectangle wa = workAreas[i];
          if (wa.Width <= 0 || wa.Height <= 0) continue;
          double dx = cx < wa.Left ? wa.Left - cx : (cx > wa.Right ? cx - wa.Right : 0.0);
          double dy = cy < wa.Top ? wa.Top - cy : (cy > wa.Bottom ? cy - wa.Bottom : 0.0);
          double dist2 = dx * dx + dy * dy;
          if (dist2 < bestDist2) { bestDist2 = dist2; best = wa; }
        }
      }
      if (best.IsEmpty) return rect;
      int w = Math.Max(1, Math.Min(Math.Max(1, rect.Width), best.Width));
      int h = Math.Max(1, Math.Min(Math.Max(1, rect.Height), best.Height));
      int x = Math.Max(best.Left, Math.Min(best.Right - w, rect.X));
      int y = Math.Max(best.Top, Math.Min(best.Bottom - h, rect.Y));
      return new Rectangle(x, y, w, h);
    }
  }

  // Prevents system idle sleep during long tasks while allowing the monitor to
  // turn off per user power policy (ES_CONTINUOUS | ES_SYSTEM_REQUIRED only;
  // never ES_DISPLAY_REQUIRED). Must run on the UI thread (per-thread API).
  internal static class PowerAwake {
    internal static bool Enabled { get; private set; }
    internal static uint AppliedFlags { get; private set; }
    internal static uint LastPreviousState { get; private set; }
    internal static int SetCount { get; private set; }
    internal static int ReleaseCount { get; private set; }
    internal static string TestTracePath;
    static void RecordTrace(string kind, bool enabled, uint flags, uint prev, uint after) {
      if (String.IsNullOrEmpty(TestTracePath)) return;
      try {
        string line = String.Format(
          System.Globalization.CultureInfo.InvariantCulture,
          "{{\"event\":\"{0}\",\"enabled\":{1},\"flags\":{2},\"previousState\":{3},\"threadState\":{4},\"threadId\":{5}}}\n",
          kind, enabled ? "true" : "false", flags, prev, after, Native.GetCurrentThreadId());
        System.IO.File.AppendAllText(TestTracePath, line, System.Text.Encoding.UTF8);
      } catch (Exception) { }
    }
    internal static uint QueryThreadState() {
      return Native.SetThreadExecutionState(0u);
    }
    internal static bool Set(bool enabled) {
      if (enabled) {
        const uint flags = Native.ES_CONTINUOUS | Native.ES_SYSTEM_REQUIRED;
        uint prev = Native.SetThreadExecutionState(flags);
        uint after = Native.SetThreadExecutionState(0u);
        LastPreviousState = prev;
        if (prev == 0u) {
          RecordTrace("set_failed", false, flags, prev, after);
          return false;
        }
        Enabled = true;
        AppliedFlags = flags;
        SetCount++;
        RecordTrace("set", true, flags, prev, after);
        return true;
      }
      return Release("command");
    }
    internal static bool Release(string reason) {
      bool wasEnabled = Enabled;
      uint prev = Native.SetThreadExecutionState(Native.ES_CONTINUOUS);
      uint after = Native.SetThreadExecutionState(0u);
      LastPreviousState = prev;
      Enabled = false;
      AppliedFlags = Native.ES_CONTINUOUS;
      if (wasEnabled) ReleaseCount++;
      if (wasEnabled || reason == "command") RecordTrace("release_" + reason, false, Native.ES_CONTINUOUS, prev, after);
      return prev != 0u;
    }
  }

  internal sealed class HandoffState {
    internal bool Active;
    internal string HandoffId = "";
    internal long Revision;
    internal string State = "idle";
    internal string Headline = "";
    internal string Instruction = "";
    internal string Domain = "";
    internal string SessionId = "";
    internal string RiskLevel = "medium";
    internal string SuspendMode = "";
    internal bool PrivacyCurtain;
    internal bool AllowApproveOnce;
  }

  internal sealed class HandoffButton {
    internal string Op;
    internal string Label;
    internal string Kind;
    internal Rectangle Bounds;
    internal HandoffButton(string op, string label, string kind) { Op = op; Label = label; Kind = kind; }
  }

  // Where the user's own mouse last moved, for the overlay's lock button. A
  // low-level hook records local and remote-desktop mouse movement. Only
  // injected movement bearing DSH's input marker is skipped; remote tools
  // also set LLMHF_INJECTED. SetCursorPos never reaches the hook.
  // The hook stores one number, so system input never waits on the overlay.
  internal sealed class PointerWatch : IDisposable {
    readonly Native.Hook callback;
    readonly ManualResetEvent ready = new ManualResetEvent(false);
    readonly Thread thread;
    readonly Action onLockedPauseClick;
    IntPtr hook; volatile uint threadId; long packed; volatile bool seen, testFed, disposed;
    volatile int pauseTargetActive, pauseLeft, pauseTop, pauseRight, pauseBottom;
    bool swallowedPauseDown;
    internal PointerWatch() : this(null) { }
    internal PointerWatch(Action onPauseClick) {
      onLockedPauseClick = onPauseClick;
      callback = OnMouse;
      thread = new Thread(Run) { IsBackground = true, Name = "DSH overlay pointer" };
      thread.Start();
      ready.WaitOne(2000);
    }
    internal bool Active { get { return hook != IntPtr.Zero && !disposed; } }
    internal void SetLockedPauseTarget(bool active, Rectangle rect) {
      if (!active || rect.Width <= 0 || rect.Height <= 0) {
        pauseTargetActive = 0;
        return;
      }
      pauseLeft = rect.Left;
      pauseTop = rect.Top;
      pauseRight = rect.Right;
      pauseBottom = rect.Bottom;
      Thread.MemoryBarrier();
      pauseTargetActive = 1;
    }
    void ReplaceHook() {
      IntPtr next = Native.SetWindowsHookEx(14, callback, Native.GetModuleHandle(null), 0);
      if (next == IntPtr.Zero) return;
      IntPtr old = hook;
      hook = next;
      if (old != IntPtr.Zero) Native.UnhookWindowsHookEx(old);
    }
    void Run() {
      Native.Msg message; Native.PeekMessage(out message, IntPtr.Zero, 0, 0, 0);
      threadId = Native.GetCurrentThreadId();
      if (disposed) { try { ready.Set(); } catch (ObjectDisposedException) { } return; }
      hook = Native.SetWindowsHookEx(14, callback, Native.GetModuleHandle(null), 0);
      try { ready.Set(); } catch (ObjectDisposedException) { }
      try {
        while (!disposed && Native.GetMessage(out message, IntPtr.Zero, 0, 0) > 0) {
          if (message.message == 0x8001) ReplaceHook();
        }
      } finally {
        if (hook != IntPtr.Zero) { Native.UnhookWindowsHookEx(hook); hook = IntPtr.Zero; }
      }
    }
    internal void Reinstall() {
      if (threadId != 0 && !disposed) Native.PostThreadMessage(threadId, 0x8001, IntPtr.Zero, IntPtr.Zero);
    }
    IntPtr OnMouse(int code, IntPtr message, IntPtr data) {
      if (code >= 0 && !testFed && Record(message.ToInt32(), data)) return new IntPtr(1);
      return Native.CallNextHookEx(hook, code, message, data);
    }
    // MSLLHOOKSTRUCT: pt.x at 0, pt.y at 4, flags at 12 (1 = injected, 2 = injected from a lower integrity level).
    bool Record(int kind, IntPtr data) {
      if (kind != 0x200 && kind != 0x201 && kind != 0x202) return false;
      int flags=Marshal.ReadInt32(data,12);
      ulong extra=IntPtr.Size==8?unchecked((ulong)Marshal.ReadInt64(data,24)):unchecked((uint)Marshal.ReadInt32(data,20));
      if((flags&0x03)==1&&extra==(ulong)KeyboardWatch.InputMarker){if(kind==0x200)seen=false;return false;}
      int x = Marshal.ReadInt32(data, 0), y = Marshal.ReadInt32(data, 4);
      if (kind == 0x200) {
        Interlocked.Exchange(ref packed, ((long)x << 32) | (uint)y);
        seen = true;
        return false;
      }
      if (kind == 0x201) {
        if (pauseTargetActive != 0 && x >= pauseLeft && x < pauseRight && y >= pauseTop && y < pauseBottom) {
          swallowedPauseDown = true;
          Action cb = onLockedPauseClick;
          if (cb != null) cb();
          return true;
        }
        return false;
      }
      if (kind == 0x202 && swallowedPauseDown) {
        swallowedPauseDown = false;
        return true;
      }
      return false;
    }
    // Tests feed the same parser a hook record built in memory, so no real input is needed.
    internal bool TestFeedMessage(int kind, int x, int y, int flags, ulong extra) {
      testFed = true; IntPtr data = Marshal.AllocHGlobal(32);
      try { for (int offset = 0; offset < 32; offset += 4) Marshal.WriteInt32(data, offset, 0); Marshal.WriteInt32(data, 0, x); Marshal.WriteInt32(data, 4, y); Marshal.WriteInt32(data, 12, flags); if(IntPtr.Size==8)Marshal.WriteInt64(data,24,unchecked((long)extra));else Marshal.WriteInt32(data,20,unchecked((int)extra)); return Record(kind, data); }
      finally { Marshal.FreeHGlobal(data); }
    }
    internal void TestFeed(int x, int y, int flags, ulong extra) {
      TestFeedMessage(0x200, x, y, flags, extra);
    }
    internal bool Latest(out Native.Point point) {
      long value = Interlocked.Read(ref packed); point = new Native.Point((int)(value >> 32), (int)value);
      return seen;
    }
    public void Dispose() {
      disposed = true;
      if (threadId != 0) Native.PostThreadMessage(threadId, 0x12, IntPtr.Zero, IntPtr.Zero);
      if (thread != null && Thread.CurrentThread != thread) thread.Join(500);
      if (thread == null || !thread.IsAlive) {
        try { ready.Dispose(); } catch (ObjectDisposedException) { }
      }
    }
  }


  // The keyboard callback owns a dedicated message pump. Drawing and pipe
  // writes never run on this thread. Session changes reinstall the hook via
  // Reinstall(); readiness is cleared if replacement fails.
  internal sealed class KeyboardWatch : IDisposable {
    internal static readonly uint InputMarker = ParseInputMarker();
    static uint ParseInputMarker() {
      string raw = Environment.GetEnvironmentVariable("WCU_INPUT_MARKER");
      if (!String.IsNullOrEmpty(raw)) {
        string s = raw.Trim();
        uint parsed;
        if (s.StartsWith("0x", StringComparison.OrdinalIgnoreCase)) {
          if (uint.TryParse(s.Substring(2), System.Globalization.NumberStyles.HexNumber, System.Globalization.CultureInfo.InvariantCulture, out parsed) && parsed != 0u) return parsed;
        } else if (uint.TryParse(s, System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out parsed) && parsed != 0u) return parsed;
      }
      return 0x44534857u;
    }
    internal enum Source { Physical, Injected, Own }
    internal static Source Classify(uint flags, UIntPtr extra) {
      if (OwnInput(flags, extra)) return Source.Own;
      return (flags & (0x10u | 0x02u)) != 0 ? Source.Injected : Source.Physical;
    }
    internal static bool OwnInput(uint flags, UIntPtr extra){return (flags&0x10u)!=0&&(flags&0x02u)==0&&extra.ToUInt64()==(ulong)InputMarker;}
    readonly Native.Hook callback;
    readonly EventWaitHandle available;
    readonly ManualResetEvent started = new ManualResetEvent(false);
    readonly Func<int,Source,bool,bool> handle;
    readonly Thread thread;
    IntPtr hook; uint threadId; volatile bool disposed;
    volatile int installs;
    internal int Installs {get{return installs;}}
    internal KeyboardWatch(string eventName, Func<int,Source,bool,bool> onKey) {
      handle=onKey;callback=OnKey;
      available=new EventWaitHandle(false,EventResetMode.ManualReset,eventName+"-ready");
      thread=new Thread(Run){IsBackground=true,Name="DSH stop keyboard"};
      thread.Start();
      if(!started.WaitOne(3000)||!Active){Dispose();throw new InvalidOperationException("Could not start the stop keyboard listener");}
    }
    internal bool Active {get{return hook!=IntPtr.Zero&&!disposed;}}
    void ReplaceHook(){
      var next=Native.SetWindowsHookEx(13,callback,Native.GetModuleHandle(null),0);
      if(next==IntPtr.Zero){try{available.Reset();}catch(ObjectDisposedException){}return;}
      var old=hook;hook=next;try{available.Set();}catch(ObjectDisposedException){}installs++;
      if(old!=IntPtr.Zero)Native.UnhookWindowsHookEx(old);
    }
    void Run(){
      Native.Msg message;Native.PeekMessage(out message,IntPtr.Zero,0,0,0);threadId=Native.GetCurrentThreadId();
      try{
        ReplaceHook();try{started.Set();}catch(ObjectDisposedException){}
        while(!disposed&&Native.GetMessage(out message,IntPtr.Zero,0,0)>0){if(message.message==0x8001)ReplaceHook();else if(message.message==0x8002)handle(0x1B,Source.Physical,true);}
      }finally{try{available.Reset();}catch(ObjectDisposedException){}if(hook!=IntPtr.Zero)Native.UnhookWindowsHookEx(hook);hook=IntPtr.Zero;}
    }
    IntPtr OnKey(int code,IntPtr message,IntPtr data){
      if(code>=0){int kind=message.ToInt32();if(kind==0x100||kind==0x104||kind==0x101||kind==0x105){
        var key=(Native.Key)Marshal.PtrToStructure(data,typeof(Native.Key));
        if(handle((int)key.vk,Classify(key.flags,key.extra),kind==0x100||kind==0x104))return new IntPtr(1);
      }}
      return Native.CallNextHookEx(hook,code,message,data);
    }
    internal void Reinstall(){if(threadId!=0&&!disposed)Native.PostThreadMessage(threadId,0x8001,IntPtr.Zero,IntPtr.Zero);}
    internal void TestStop(){Native.PostThreadMessage(threadId,0x8002,IntPtr.Zero,IntPtr.Zero);}
    public void Dispose(){
      disposed=true;
      try{available.Reset();}catch(ObjectDisposedException){}
      if(threadId!=0)Native.PostThreadMessage(threadId,0x12,IntPtr.Zero,IntPtr.Zero);
      if(thread!=null&&Thread.CurrentThread!=thread)thread.Join(500);
      if(thread==null||!thread.IsAlive){
        try{available.Dispose();}catch(ObjectDisposedException){}
        try{started.Dispose();}catch(ObjectDisposedException){}
      }
    }
  }

  // A generation counter cannot be cleared by another helper starting a new
  // operation. Every live helper retains the mapping and polls on its own thread.
  // Local keyboard cancellation never waits for this cross-process publication.
  internal sealed class StopBus : IDisposable {
    readonly Mutex mutex;
    readonly MemoryMappedFile mapping;
    readonly MemoryMappedViewAccessor view;
    readonly ManualResetEvent closing = new ManualResetEvent(false);
    readonly object gate = new object();
    readonly Thread thread;
    readonly Action stopped;
    long seen;
    bool disposed;
    internal StopBus(string name, Action onStop) {
      stopped=onStop;
      try {
        mutex=new Mutex(false,name+"-lock");
        mapping=MemoryMappedFile.CreateOrOpen(name,8);
        view=mapping.CreateViewAccessor(0,8);
        if(!Read(false))throw new InvalidOperationException("Could not initialize shared stop listener");
        thread=new Thread(Run){IsBackground=true,Name="DSH shared stop"};thread.Start();
      } catch {
        Dispose();
        throw;
      }
    }
    bool Acquire(int timeout) {
      try{return mutex.WaitOne(timeout);}catch(AbandonedMutexException){return true;}
    }
    bool Read(bool notify) {
      bool changed=false;
      lock(gate){
        if(disposed||!Acquire(250))return false;
        try{long next=view.ReadInt64(0);changed=next!=seen;seen=next;}
        finally{mutex.ReleaseMutex();}
      }
      if(changed&&notify)stopped();
      return true;
    }
    void Run(){
      while(!closing.WaitOne(40)){
        try{if(!Read(true))stopped();}catch{stopped();return;}
      }
    }
    internal void Publish(){
      ThreadPool.QueueUserWorkItem(_=>{
        try{
          lock(gate){
            if(disposed)return;
            if(!Acquire(250)){stopped();return;}
            try{seen=unchecked(view.ReadInt64(0)+1);view.Write(0,seen);}
            finally{mutex.ReleaseMutex();}
          }
        }catch{stopped();}
      });
    }
    public void Dispose(){
      closing.Set();
      if(thread!=null&&thread.IsAlive&&Thread.CurrentThread!=thread)thread.Join(2000);
      lock(gate){
        disposed=true;
        if(view!=null)view.Dispose();
        if(mapping!=null)mapping.Dispose();
        if(mutex!=null)mutex.Dispose();
      }
      closing.Dispose();
    }
  }

  internal sealed class Controller : ApplicationContext {
    readonly Control dispatcher = new Control();
    readonly EventWaitHandle cancel;
    readonly KeyboardWatch keyboard;
    readonly StopBus stopBus;
    readonly object keyState=new object();
    // The user's last letter (pinyin and other input-method text) and last key
    // that commits or cancels it (space, Enter, a digit, punctuation, Esc,
    // Tab), as positions in the stream of their keys; when that letter came,
    // in milliseconds of composeClock.
    readonly System.Diagnostics.Stopwatch composeClock = System.Diagnostics.Stopwatch.StartNew();
    long keyCount, letterAt = -1, letterIndex = -1, commitIndex = -1, lastUserKeyAt = -1;
    bool? testIme, testImeCandidate, testSystemDown;
    readonly bool testMode;
    readonly CommandJson json = new CommandJson();
    readonly List<Frame> frames = new List<Frame>();
    readonly List<PillWindow> pills = new List<PillWindow>();
    PointerFrame pointer;
    ProgressFrame progress;
    PointerWatch pointerWatch;
    HandoffState activeHandoff = new HandoffState();
    bool progressContentActive, progressOpenedForHandoff;
    Dictionary<string,object> lastProgressSettings;
    Native.Point? testOverlayCursor;
    DateTime progressPreviewUntil=DateTime.MinValue;
    bool progressCloseWhenIdle;
    string lastTurnKey="",dismissedTurnKey;
    bool progressSettingEnabled=true;
    volatile bool progressAvailable;
    volatile bool activeRun;
    volatile bool standaloneControl;
    int progressKey,progressModifiers;
    Native.Point? testPointerPoint;
    Rectangle[] displays=new Rectangle[0],testDisplays;
    string displaySignature="";
    long nextDisplayPollMs;
    int displayRevision;
    readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
    volatile bool armed, paused, shuttingDown, desktopSuspended, previewOnly;
    bool resumeKeepAwakeAfterWake;
    readonly HashSet<int> physicalDown = new HashSet<int>(), swallowed = new HashSet<int>();
    string stopShortcut = "";
    int stopKey, stopModifiers;
    DateTime hideAt = DateTime.MaxValue;
    bool indicator = true, cursorIndicator = true, remoteVisible = true;
    int captureDepth;
    bool darkBanner;
    int cursorError;
    string text = "", position = "top";
    StopLabel hint;
    // Whether the banner names the stop keys after its text ("Esc to stop").
    bool stopHintOn = true;
    // "Esc", or "Esc / F8" with a stop key of the user's, in the overlay's words.
    StopLabel StopHint() {
      if (!stopHintOn) return default(StopLabel);
      string keys = stopShortcut == "" ? "Esc" : "Esc / " + stopShortcut.Replace("+", " + ");
      return new StopLabel(keys, Words.Format("stopHint", "").Trim());
    }
    int idleMs = 800;
    // DSH's pointer: where DSH last pointed, the glide there and a click's
    // ring. It shows once DSH has pointed in this series.
    PointerInbox inbox;
    Native.Point? agentTarget;
    PointF agentFrom, agentShown;
    DateTime glideAt = DateTime.MinValue, rippleAt = DateTime.MinValue, pointerActiveAt = DateTime.MinValue;
    const double GlideMs = 260, RippleMs = 420, PointerIdleHideMs = 1200;
    readonly System.Diagnostics.Stopwatch breatheClock = System.Diagnostics.Stopwatch.StartNew();
    // DSH's own window, made small in a corner while DSH controls the computer.
    readonly HostCompact compact = new HostCompact();
    int hostPid; string hostImage = ""; bool compactWindow;
    // Under Foreground DSH moves the real pointer: the Windows pointer itself
    // wears DSH's triangle, and the glow and a click's ring follow it.
    bool replaceCursor;
    bool SkinWanted { get { return armed && !paused && cursorIndicator && replaceCursor; } }

    internal Controller(string eventName, bool tests) {
      testMode = tests;
      try {
        cancel = new EventWaitHandle(false, EventResetMode.ManualReset, eventName);
        var handle = dispatcher.Handle;
        cancel.Reset();
        string group=tests?(Environment.GetEnvironmentVariable("WCU_TEST_STOP_GROUP")??eventName+"-test-stop"):
          "Local\\DSH-WCU-AllStop-v1-"+Native.CurrentUserSid;
        stopBus=new StopBus(group,()=>{if(armed&&!paused&&!shuttingDown)Stop("shared-stop",false);});
        keyboard=new KeyboardWatch(eventName,HandleKey);
        inbox=new PointerInbox(Reported, HidePointerForIdle);
        // DSH's window as it was before a helper that was killed shrank it.
        string marker=Environment.GetEnvironmentVariable("WCU_HOST_WINDOW_MARKER");
        HostCompact.MarkerPath=!String.IsNullOrEmpty(marker)?marker:tests?null:System.IO.Path.Combine(System.IO.Path.GetTempPath(),"dsh-wcu-host-window-"+Native.CurrentUserSid+".txt");
        HostCompact.RecoverLeftover();
        timer.Interval = 35;
        timer.Tick += delegate { Tick(); };
        SyncTimer();
        SystemEventsSubscribe();
        new Thread(ReadCommands) { IsBackground = true, Name = "DSH takeover control" }.Start();
        RefreshDisplays(true);
        // The Windows process id: under WSL the server sees only the id of the
        // interop process that started this one (#79).
        Emit(new { kind = "ready", hookActive = keyboard.Active, monitors = displays.Length, pid = System.Diagnostics.Process.GetCurrentProcess().Id });
      } catch {
        Dispose();
        throw;
      }
    }
    void Tick() {
      if (shuttingDown) return;
      try {
        compact.Step();
        if (progress != null) progress.ReserveCompactWindow(compact.ReservedBounds);
        if (compact.Keep(PointerQueued())) RaiseOverlaysSoon();
        // A window the user is moving or resizing goes once they are done.
        if (progress != null && progressPreviewUntil != DateTime.MaxValue && DateTime.UtcNow > progressPreviewUntil && !progress.Adjusting) { progressPreviewUntil = DateTime.MinValue; CloseProgress(); }
        if (progressCloseWhenIdle && progress != null && !progress.Adjusting) CloseProgress();
        if (!desktopSuspended) TrackProgressPointer();

        double elapsed = hideAt == DateTime.MaxValue ? -1 : (DateTime.UtcNow - hideAt).TotalMilliseconds;
        if (elapsed >= 160) { HideFrames(); HidePointer(); ForgetAgentPointer(); compact.Restore(); armed = false; previewOnly = false; if (progress != null) progress.SyncFallbackIndicator(false); SyncActiveRun(); CursorSkin.Restore(); hideAt = DateTime.MaxValue; SyncTimer(); return; }
        byte alpha = elapsed >= 0 ? (byte)Math.Max(0, 255 * (1 - elapsed / 160)) : (byte)255;
        if (desktopSuspended) {
          if (frames.Count > 0 || pills.Count > 0) HideFrames();
          if (pointer != null) HidePointer();
          SyncTimer();
          return;
        }
        if (armed && !paused) RefreshDisplays(false);
        UpdatePointer(alpha);
        PresentBanner(alpha);
        SyncTimer();
      } catch (System.ComponentModel.Win32Exception) {
      } catch (ExternalException) {
      } catch (ObjectDisposedException) {
      }
    }
    // While something moves, frames follow the screen's own beat: one thread
    // waits for each DWM composition, another asks the UI thread for one frame
    // at each, so the glow keeps pace with the pointer (a WinForms timer ticks
    // at 15.6 ms at best, out of step with the screen). DWM may compose
    // nothing for a long while (a still or locked screen); the frame thread
    // then waits at most a frame's time.
    Thread framePump, beat; int framePending, pumpedFrames; volatile bool framesWanted;
    readonly ManualResetEvent frameWake = new ManualResetEvent(false);
    readonly AutoResetEvent composed = new AutoResetEvent(false);
    void Beat() {
      while (!shuttingDown) {
        if (!framesWanted) { frameWake.WaitOne(500); continue; }
        if (Native.DwmFlush() != 0) Thread.Sleep(8);
        composed.Set();
      }
    }
    void PumpFrames() {
      while (!shuttingDown) {
        if (!framesWanted) { frameWake.WaitOne(500); continue; }
        composed.WaitOne(12);
        if (!framesWanted || Interlocked.CompareExchange(ref framePending, 1, 0) != 0) continue;
        try { dispatcher.BeginInvoke(new Action(FrameTick)); }
        catch (InvalidOperationException) { Interlocked.Exchange(ref framePending, 0); return; }
      }
    }
    void FrameTick() { Interlocked.Exchange(ref framePending, 0); if (!shuttingDown && framesWanted) { pumpedFrames++; Tick(); } }
    void SyncTimer() {
      bool active = !shuttingDown && (armed || hideAt != DateTime.MaxValue || frames.Count > 0 || (pointer != null && pointer.Visible) || progress != null || compact.Animating);
      // Faster frames while something moves: the pointer's glide or ring, the
      // banner sliding in, DSH's window.
      bool moving = active && (compact.Animating || Moving() || pills.Exists(pill => pill.Sliding));
      if (moving && !framesWanted) {
        if (framePump == null) {
          framePump = new Thread(PumpFrames) { IsBackground = true, Name = "DSH takeover frames" }; framePump.Start();
          beat = new Thread(Beat) { IsBackground = true, Name = "DSH takeover beat" }; beat.Start();
        }
      }
      framesWanted = moving;
      if (moving) frameWake.Set(); else frameWake.Reset();
      if (timer.Interval != 35) timer.Interval = 35;
      if (active && !timer.Enabled) timer.Start();
      else if (!active && timer.Enabled) timer.Stop();
    }

    void SystemEventsSubscribe() {
      Microsoft.Win32.SystemEvents.DisplaySettingsChanged += DisplaysChanged;
      Microsoft.Win32.SystemEvents.SessionSwitch += SessionChanged;
      Microsoft.Win32.SystemEvents.UserPreferenceChanged += PreferencesChanged;
      Microsoft.Win32.SystemEvents.PowerModeChanged += PowerModeChanged;
    }
    // A pointer size or scheme change arrives as a preference change; measure the arrow again.
    void PreferencesChanged(object sender, Microsoft.Win32.UserPreferenceChangedEventArgs args) {
      if (shuttingDown) return;
      // Nothing to measure: DSH's pointer does not depend on the user's arrow.
    }
    void ScheduleDesktopRecovery(bool restoreKeepAwake) {
      if (shuttingDown) return;
      ThreadPool.QueueUserWorkItem(delegate {
        Thread.Sleep(300);
        if (shuttingDown) return;
        try {
          dispatcher.BeginInvoke((Action)delegate {
            if (shuttingDown) return;
            try {
              desktopSuspended = false;
              if (keyboard != null) keyboard.Reinstall();
              if (pointerWatch != null) pointerWatch.Reinstall();
              if (restoreKeepAwake && resumeKeepAwakeAfterWake && !paused) {
                resumeKeepAwakeAfterWake = false;
                PowerAwake.Set(true);
              }
              RefreshDisplays(true);
              UpdatePointer(255);
              SyncTimer();
            } catch (System.ComponentModel.Win32Exception) {
            } catch (ExternalException) {
            } catch (ObjectDisposedException) { }
          });
        } catch (InvalidOperationException) { }
      });
    }
    void PowerModeChanged(object sender, Microsoft.Win32.PowerModeChangedEventArgs args) {
      if (shuttingDown || args == null) return;
      if (args.Mode == Microsoft.Win32.PowerModes.Suspend) {
        desktopSuspended = true;
        try {
          dispatcher.BeginInvoke((Action)delegate {
            if (shuttingDown) return;
            try {
              resumeKeepAwakeAfterWake = PowerAwake.Enabled;
              HideFrames();
              HidePointer();
              if (PowerAwake.Enabled) PowerAwake.Release("suspend");
              SyncTimer();
            } catch (System.ComponentModel.Win32Exception) {
            } catch (ExternalException) { }
          });
        } catch (InvalidOperationException) { }
      } else if (args.Mode == Microsoft.Win32.PowerModes.Resume) {
        lock (keyState) { physicalDown.Clear(); swallowed.Clear(); injectedEscSwallowed = false; }
        ScheduleDesktopRecovery(true);
      }
    }
    void SessionChanged(object sender, Microsoft.Win32.SessionSwitchEventArgs args) {
      if (shuttingDown) return;
      lock (keyState) { physicalDown.Clear(); swallowed.Clear(); injectedEscSwallowed = false; }
      var reason = args != null ? args.Reason : Microsoft.Win32.SessionSwitchReason.SessionUnlock;
      if (reason == Microsoft.Win32.SessionSwitchReason.SessionLock
        || reason == Microsoft.Win32.SessionSwitchReason.RemoteDisconnect
        || reason == Microsoft.Win32.SessionSwitchReason.ConsoleDisconnect) {
        desktopSuspended = true;
        try {
          dispatcher.BeginInvoke((Action)delegate {
            if (shuttingDown) return;
            try {
              HideFrames();
              HidePointer();
              SyncTimer();
            } catch (System.ComponentModel.Win32Exception) {
            } catch (ExternalException) { }
          });
        } catch (InvalidOperationException) { }
        return;
      }
      if (reason == Microsoft.Win32.SessionSwitchReason.SessionUnlock
        || reason == Microsoft.Win32.SessionSwitchReason.RemoteConnect
        || reason == Microsoft.Win32.SessionSwitchReason.ConsoleConnect) {
        ScheduleDesktopRecovery(true);
        return;
      }
      if (keyboard != null) keyboard.Reinstall();
      if (pointerWatch != null) pointerWatch.Reinstall();
      DisplaysChanged(sender, EventArgs.Empty);
    }
    void DisplaysChanged(object sender, EventArgs args) {
      if (shuttingDown) return;
      try {
        dispatcher.BeginInvoke((Action)delegate {
          if (shuttingDown || desktopSuspended) return;
          try {
            RefreshDisplays(true);
            UpdatePointer(255);
            SyncTimer();
          } catch (System.ComponentModel.Win32Exception) {
          } catch (ExternalException) {
          } catch (ObjectDisposedException) { }
        });
      } catch (InvalidOperationException) { }
    }
    bool RefreshDisplays(bool force) {
      long nowMs = breatheClock.ElapsedMilliseconds;
      if (!force && nowMs < nextDisplayPollMs) return false;
      nextDisplayPollMs = nowMs + 500;
      if (desktopSuspended) return false;
      try {
        bool nextDark = Pill.WindowsAppUsesDarkTheme();
        if (nextDark != darkBanner) {
          darkBanner = nextDark;
          foreach (var pill in pills) pill.SetDarkTheme(darkBanner);
        }
        Rectangle[] next = testMode && testDisplays != null ? testDisplays : Native.ActiveDisplays();
        string signature = String.Join(";", Array.ConvertAll(next, delegate(Rectangle r) { return Native.DisplayIdentity(r); }));
        if (signature == displaySignature) {
          if (next.Length == 0) {
            if (frames.Count > 0 || pills.Count > 0) HideFrames();
            if (pointer != null) HidePointer();
            return false;
          }
          foreach (var frame in frames) Native.KeepOnTop(frame.Handle);
          foreach (var pill in pills) Native.KeepOnTop(pill.Handle);
          if (pointer != null && pointer.Visible) Native.KeepOnTop(pointer.Handle);
          return false;
        }
        displays = next; displaySignature = signature; displayRevision++;
        HideFrames(); HidePointer();
        if (displays.Length == 0) return true;
        if (armed && !paused && indicator) ShowFrames();
        if (progress != null && displays.Length > 0) progress.EnsureVisibleOnDisplays(ActiveWorkAreas());
        return true;
      } catch (System.ComponentModel.Win32Exception) {
        HideFrames();
        HidePointer();
        return false;
      } catch (ExternalException) {
        HideFrames();
        HidePointer();
        return false;
      }
    }
    Rectangle[] ActiveWorkAreas() {
      return testMode && testDisplays != null ? testDisplays : Native.ActiveWorkAreas();
    }
    internal static string ResolveControlDirPath() {
      string controlDir = Environment.GetEnvironmentVariable("WCU_CONTROL_DIR");
      if (!String.IsNullOrEmpty(controlDir)) return controlDir.Trim();
      foreach (string envName in new string[] { "WCU_STATE_FILE", "WCU_CONFIG_FILE", "WCU_ACTIVITY_FILE" }) {
        string filePath = Environment.GetEnvironmentVariable(envName);
        if (!String.IsNullOrEmpty(filePath)) {
          string dir = System.IO.Path.GetDirectoryName(filePath.Trim());
          if (!String.IsNullOrEmpty(dir)) return dir;
        }
      }
      string explicitPath = Environment.GetEnvironmentVariable("WCU_HANDOFF_INBOX_FILE");
      if (!String.IsNullOrEmpty(explicitPath)) {
        string dir = System.IO.Path.GetDirectoryName(explicitPath.Trim());
        if (!String.IsNullOrEmpty(dir)) return dir;
      }
      return "";
    }
    internal static string ResolveHandoffInboxDirPath() {
      string controlDir = ResolveControlDirPath();
      return String.IsNullOrEmpty(controlDir) ? "" : System.IO.Path.Combine(controlDir, "handoff-inbox");
    }
    internal static string ResolveHandoffInboxJsonlPath() {
      string explicitPath = Environment.GetEnvironmentVariable("WCU_HANDOFF_INBOX_FILE");
      if (!String.IsNullOrEmpty(explicitPath)) return explicitPath.Trim();
      string controlDir = ResolveControlDirPath();
      return String.IsNullOrEmpty(controlDir) ? "" : System.IO.Path.Combine(controlDir, "handoff-inbox.jsonl");
    }
    internal static bool IsSoftPauseInboxConfigured() {
      return !String.IsNullOrEmpty(ResolveHandoffInboxDirPath()) || !String.IsNullOrEmpty(ResolveHandoffInboxJsonlPath());
    }
    internal bool ActiveRun { get { return activeRun; } }
    internal void SyncActiveRun() {
      bool progressRunning = progressAvailable && progressContentActive && progress != null && !progress.IsDisposed && !progress.HeaderFinished;
      bool armedRunning = armed && !previewOnly;
      bool next = !paused && (armedRunning || progressRunning);
      activeRun = next;
      if (progress != null && !progress.IsDisposed) {
        progress.SetActiveRun(next);
        if ((!next || !progress.IsLockedPauseHoverActive) && pointerWatch != null) {
          pointerWatch.SetLockedPauseTarget(false, Rectangle.Empty);
        }
      } else if (!next && pointerWatch != null) {
        pointerWatch.SetLockedPauseTarget(false, Rectangle.Empty);
      }
    }
    void TriggerSoftPauseFromHook() {
      if (dispatcher.InvokeRequired) {
        ThreadPool.QueueUserWorkItem(delegate {
          try {
            WriteSoftPauseToInbox();
            Emit(new { kind = "handoff-action", op = "pause", source = "native_overlay" });
          } catch (Exception) { }
        });
      } else {
        string writtenPath = WriteSoftPauseToInbox();
        if (progress != null && !progress.IsDisposed) progress.NoteSoftPauseInboxPath(writtenPath);
        Emit(new { kind = "handoff-action", op = "pause", source = "native_overlay" });
      }
    }
    void OnLockedPausePointerClick() {
      if (shuttingDown) return;
      if (pointerWatch != null) pointerWatch.SetLockedPauseTarget(false, Rectangle.Empty);
      if (dispatcher.InvokeRequired) {
        try {
          dispatcher.BeginInvoke((Action)delegate {
            if (!shuttingDown && progress != null && !progress.IsDisposed) progress.TriggerLockedPauseClick();
          });
        } catch (InvalidOperationException) { }
      } else {
        if (progress != null && !progress.IsDisposed) progress.TriggerLockedPauseClick();
      }
    }
    string WriteSoftPauseToInbox() {
      long ts = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
      string payload = String.Format(
        System.Globalization.CultureInfo.InvariantCulture,
        "{{\"op\":\"pause\",\"source\":\"native_overlay\",\"createdAt\":{0}}}\n",
        ts);
      string writtenAtomic = "";
      string inboxDir = ResolveHandoffInboxDirPath();
      if (!String.IsNullOrEmpty(inboxDir)) {
        string nonce = Guid.NewGuid().ToString("N").Substring(0, 12);
        string atomicPath = System.IO.Path.Combine(inboxDir, String.Format(System.Globalization.CultureInfo.InvariantCulture, "pause-{0}-{1}.json", ts, nonce));
        if (Native.WriteFileAtomicWithRetry(atomicPath, payload)) {
          writtenAtomic = atomicPath;
        }
      }
      string jsonlPath = ResolveHandoffInboxJsonlPath();
      bool appendedJsonl = !String.IsNullOrEmpty(jsonlPath) && Native.AppendFileWithRetry(jsonlPath, payload);
      if (!String.IsNullOrEmpty(writtenAtomic)) return writtenAtomic;
      return appendedJsonl ? jsonlPath : "";
    }
    void ConfigureVisibility(bool visible) {
      remoteVisible=visible;
      ApplyCaptureVisibility();
    }
    void ApplyCaptureVisibility() {
      bool visible=remoteVisible&&captureDepth==0;
      foreach(var frame in frames)frame.SetRemoteVisible(visible);
      foreach(var pill in pills)pill.SetRemoteVisible(visible);
      if(pointer!=null)pointer.SetRemoteVisible(visible);
      if(progress!=null)Native.ApplyDisplayAffinity(progress,visible);
    }
    void Emit(object value) { lock (json) { Console.Out.WriteLine(json.Serialize(value)); Console.Out.Flush(); } }
    void ReadCommands() {
      try {
        string line;
        while ((line = Console.ReadLine()) != null) {
          var command = new CommandJson().Deserialize<Dictionary<string,object>>(line);
          if(Get(command,"command","")=="cancel_input"){
            cancel.Set();object id;command.TryGetValue("id",out id);if(id!=null)Emit(new {id=id,ok=true});continue;
          }
          if(Get(command,"command","")=="input_state"){
            object id;command.TryGetValue("id",out id);Emit(new {id=id,ok=true,composing=Composing(),lastUserKeyAgeMs=LastUserKeyAgeMs(),helperUptimeMs=composeClock.ElapsedMilliseconds});continue;
          }
          dispatcher.BeginInvoke((Action)(() => Dispatch(command)));
        }
      } catch (Exception error) { Console.Error.WriteLine(error.Message); }
      finally { try { cancel.Set(); } catch (ObjectDisposedException) { } try { dispatcher.BeginInvoke((Action)(() => ExitThread())); } catch (InvalidOperationException) { } }
    }
    static T Get<T>(Dictionary<string,object> command, string name, T fallback) {
      object value; return command.TryGetValue(name, out value) ? (T)Convert.ChangeType(value, typeof(T)) : fallback;
    }
    static string DictString(Dictionary<string,object> dict, string key) {
      object v;
      if (dict == null || !dict.TryGetValue(key, out v) || v == null) return "";
      return Convert.ToString(v) ?? "";
    }
    static Dictionary<string,object> DictChild(Dictionary<string,object> dict, string key) {
      object v;
      return dict != null && dict.TryGetValue(key, out v) ? v as Dictionary<string,object> : null;
    }
    static bool DictBool(Dictionary<string,object> dict, string key, bool fallback, out bool found) {
      object v;
      if (dict != null && dict.TryGetValue(key, out v) && v != null && !(v is Dictionary<string,object>)) {
        found = true;
        try { return Convert.ToBoolean(v); } catch (Exception) { return fallback; }
      }
      found = false;
      return fallback;
    }
    static long DictLong(Dictionary<string,object> dict, string key, long fallback) {
      object v;
      if (dict == null || !dict.TryGetValue(key, out v) || v == null) return fallback;
      try { return Convert.ToInt64(v); } catch (Exception) { return fallback; }
    }
    static string ExtractDomain(string rawOrigin) {
      if (String.IsNullOrEmpty(rawOrigin)) return "";
      Uri uri;
      if (Uri.TryCreate(rawOrigin.Trim(), UriKind.Absolute, out uri) && !String.IsNullOrEmpty(uri.Host)) return uri.Host;
      return rawOrigin.Trim();
    }
    static HandoffState ParseHandoff(Dictionary<string,object> command) {
      var info = new HandoffState();
      object activeObj;
      bool hasActiveKey = command.TryGetValue("active", out activeObj) && activeObj != null;
      var activeDict = activeObj as Dictionary<string,object>;
      var currentDict = DictChild(command, "current");
      var src = activeDict ?? currentDict ?? command;

      string state = DictString(command, "state");
      if (state == "") state = DictString(src, "state");
      string handoffId = DictString(command, "handoffId");
      if (handoffId == "") handoffId = DictString(src, "handoffId");

      bool activeFlag;
      if (activeDict != null) activeFlag = true;
      else if (hasActiveKey) {
        try { activeFlag = Convert.ToBoolean(activeObj); } catch (Exception) { activeFlag = false; }
      } else {
        activeFlag = true;
      }
      bool terminal = state == "idle" || state == "resolved";
      bool isActive = activeFlag && !terminal && (hasActiveKey || state != "" || handoffId != "");

      info.Active = isActive;
      info.HandoffId = handoffId;
      info.State = state != "" ? state : (isActive ? "awaiting_human" : "idle");
      info.Revision = command.ContainsKey("revision") ? DictLong(command, "revision", 0) : DictLong(src, "revision", 0);
      info.SessionId = DictString(command, "sessionId");
      if (info.SessionId == "") info.SessionId = DictString(src, "sessionId");
      info.RiskLevel = DictString(command, "riskLevel");
      if (info.RiskLevel == "") info.RiskLevel = DictString(src, "riskLevel");
      if (info.RiskLevel == "") info.RiskLevel = "medium";
      info.SuspendMode = DictString(command, "suspendMode");
      if (info.SuspendMode == "") info.SuspendMode = DictString(src, "suspendMode");

      bool found;
      bool curtain = DictBool(command, "privacyCurtain", true, out found);
      if (!found) curtain = DictBool(src, "privacyCurtain", info.State != "resuming_verify", out found);
      info.PrivacyCurtain = isActive && curtain;

      bool allowApprove = DictBool(command, "allowApproveOnce", false, out found);
      if (!found) allowApprove = DictBool(src, "allowApproveOnce", false, out found);
      info.AllowApproveOnce = isActive && allowApprove;

      var where = DictChild(command, "where") ?? DictChild(src, "where");
      var what = DictChild(command, "whatToDo") ?? DictChild(src, "whatToDo");

      string headline = DictString(command, "headline");
      if (headline == "" && what != null) headline = DictString(what, "headline");
      if (headline == "") headline = DictString(src, "headline");
      if (headline == "") {
        headline = info.State == "paused_by_user"
          ? Words.Get("handoffPausedTitle", "Task paused")
          : Words.Get("handoffTitle", "Your turn");
      }
      info.Headline = headline;

      string instruction = DictString(command, "instruction");
      if (instruction == "" && what != null) instruction = DictString(what, "instruction");
      if (instruction == "") instruction = DictString(src, "instruction");
      if (info.State == "resuming_verify") {
        instruction = Words.Get("handoffResuming", "Re-checking the page before continuing...");
      } else if (info.SuspendMode == "turn_ended_manual_resume") {
        string hintText = Words.Get("handoffTurnEndedHint", "This turn has ended; the handoff is no longer active.");
        instruction = instruction == "" ? hintText : instruction + "\n" + hintText;
      }
      info.Instruction = instruction;

      string domain = DictString(command, "domain");
      if (domain == "" && where != null) domain = DictString(where, "domain");
      if (domain == "") domain = ExtractDomain(DictString(command, "origin"));
      if (domain == "" && where != null) domain = ExtractDomain(DictString(where, "origin"));
      if (domain == "") domain = DictString(command, "windowTitle");
      if (domain == "" && where != null) domain = DictString(where, "windowTitle");
      if (domain == "" && where != null) domain = DictString(where, "title");
      info.Domain = domain;

      return info;
    }
    ProgressFrame EnsureProgressFrame() {
      if (progress != null) return progress;
      progress = new ProgressFrame(
        delegate(Dictionary<string,object> patch, Dictionary<string,object> baseline) {
          Emit(new { kind = "progress-layout", patch = patch, @base = baseline });
        },
        delegate {
          bool wasPreview = (progressPreviewUntil != DateTime.MinValue && progressPreviewUntil != DateTime.MaxValue && DateTime.UtcNow < progressPreviewUntil) || (progress != null && progress.IsPreview);
          progressPreviewUntil = DateTime.MinValue;
          if (!wasPreview && lastTurnKey != "") dismissedTurnKey = lastTurnKey;
          CloseProgress();
        },
        delegate(string handoffId, long revision, string op, string sessionId) {
          if (String.IsNullOrEmpty(sessionId)) {
            Emit(new { kind = "handoff-action", handoffId = handoffId, revision = revision, op = op, source = "native_overlay" });
          } else {
            Emit(new { kind = "handoff-action", handoffId = handoffId, revision = revision, op = op, source = "native_overlay", sessionId = sessionId });
          }
        },
        delegate { return ActiveWorkAreas(); },
        delegate {
          if (standaloneControl) {
            if (paused || !activeRun || (progress != null && progress.HeaderFinished)) return "";
            Stop("standalone-button", false);
            return "";
          }
          string writtenPath = WriteSoftPauseToInbox();
          Emit(new { kind = "handoff-action", op = "pause", source = "native_overlay" });
          return writtenPath;
        }
      );
      progressAvailable = true;
      return progress;
    }
    void Dispatch(Dictionary<string,object> command) {
      object id; command.TryGetValue("id", out id);
      try {
        bool consumed = false;
        string action = Get(command, "command", "");
        object strings; if (command.TryGetValue("strings", out strings)) Words.Use(strings);
        if(action=="capture_begin"){
          captureDepth++;ApplyCaptureVisibility();
          // DSH's corner window goes to the back for the picture too.
          bool held = captureDepth == 1 && compact.Hold();
          if (captureDepth == 1 && (held || remoteVisible && (frames.Count > 0 || pills.Count > 0 || pointer != null || progress != null))) Native.DwmFlush();
        } else if(action=="capture_end"){
          int depth=captureDepth;captureDepth=Math.Max(0,captureDepth-1);ApplyCaptureVisibility();
          if (depth == 1 && compact.Release()) RaiseOverlaysSoon();
        } else if (action == "begin" || action == "preview") {
          if (paused) throw new InvalidOperationException("COMPUTER_USE_STOPPED_BY_USER");
          string prevShortcut;
          lock (keyState) {
            prevShortcut = stopShortcut;
            bool nextPhysicalEscOnly = Get(command, "physicalEscOnly", physicalEscOnly);
            ConfigureShortcut(Get(command, "stopShortcut", stopShortcut));
            physicalEscOnly = nextPhysicalEscOnly;
          }
          bool nextIndicator = Get(command, "indicatorEnabled", true);
          ConfigureVisibility(Get(command,"remoteIndicatorVisible",true));
          cursorIndicator = Get(command, "cursorIndicatorEnabled", true);
          stopHintOn = Get(command, "indicatorStopHint", true);
          string nextText = Get(command, "indicatorText", Words.Get("indicatorDefault")), nextPosition = Get(command, "indicatorPosition", "top");
          StopLabel nextHint = StopHint();
          bool rebuild = nextIndicator != indicator || nextText != text || !nextHint.Equals(hint) || nextPosition != position || prevShortcut != stopShortcut || frames.Count == 0;
          indicator = nextIndicator; text = nextText; hint = nextHint; position = nextPosition;
          idleMs = Math.Max(200, Math.Min(3000, Get(command, "indicatorIdleMs", 800)));
          hostPid=Get(command,"hostWindowPid",0);hostImage=Get(command,"hostWindowImage","");compactWindow=Get(command,"compactWindow",false);
          replaceCursor=Get(command,"replaceCursor",false);
          bool alreadyArmed=armed;
          // Microsoft documents that Windows may remove a low-level hook that
          // overruns its timeout, without telling the owner; Esc would then stop
          // nothing. Install a fresh hook each time a series arms the listener.
          if(!alreadyArmed&&keyboard!=null)keyboard.Reinstall();
          armed=true;previewOnly=action=="preview"&&!alreadyArmed;
          hideAt=previewOnly?DateTime.UtcNow.AddMilliseconds(1800):DateTime.MaxValue;
          bool displaysRebuilt=RefreshDisplays(true);
          if (!indicator) HideFrames();
          else if (rebuild&&!displaysRebuilt) { HideFrames(); ShowFrames(); }
          else foreach (var frame in frames) frame.Present(255);
          // A preview shows DSH's pointer gliding beside the user's own.
          if(previewOnly&&cursorIndicator&&!agentTarget.HasValue){Native.Point here;if(Native.GetCursorPos(out here)){PointTo(here.x+40,here.y+30,false);PointTo(here.x+150,here.y+90,true);}}
          if(action=="begin"&&compactWindow){compact.Start(hostPid,hostImage);RaiseOverlaysSoon();}else if(!compactWindow)compact.Restore();
          if (cursorIndicator) pointerActiveAt = DateTime.UtcNow;
          if (progress != null) progress.SyncFallbackIndicator(armed && !paused && indicator);
          UpdatePointer(255);
        } else if (action == "progress") {
          bool enabled=Get(command,"enabled",false),preview=Get(command,"preview",false);
          if(command.ContainsKey("standaloneControl"))standaloneControl=Get(command,"standaloneControl",false);
          object supplied;
          var data=command.TryGetValue("progress",out supplied)?supplied as Dictionary<string,object>:null;
          var settings=command.TryGetValue("settings",out supplied)?supplied as Dictionary<string,object>:null;
          if(settings!=null)lastProgressSettings=settings;
          bool settingEnabled=settings==null||Get(settings,"progressOverlayEnabled",true);
          if(progressSettingEnabled&&!settingEnabled){progressPreviewUntil=DateTime.MinValue;dismissedTurnKey=null;}
          progressSettingEnabled=settingEnabled;
          progressContentActive=enabled&&!preview;
          if(preview){dismissedTurnKey=null;progressPreviewUntil=DateTime.UtcNow.AddSeconds(60);}
          if(!enabled){lastTurnKey="";dismissedTurnKey=null;}
          else if(!preview){
            string explicitKey=Get(command,"turnKey","");
            long startedAt=ProgressFrame.Whole(data,"startedAt");
            string currentTurnKey=explicitKey!=""?explicitKey:(startedAt>0?startedAt.ToString():"active");
            lastTurnKey=currentTurnKey;
            if(dismissedTurnKey!=null&&currentTurnKey!=dismissedTurnKey)dismissedTurnKey=null;
            if(dismissedTurnKey!=null){SyncActiveRun();Emit(new {id=id,ok=true,progressVisible=false});return;}
          }
          bool leavingPreview=enabled&&!preview&&progressPreviewUntil!=DateTime.MaxValue&&progressPreviewUntil!=DateTime.MinValue;
          if(enabled&&!preview)progressPreviewUntil=DateTime.MaxValue;
          if(!enabled&&(progressPreviewUntil==DateTime.MaxValue||DateTime.UtcNow>=progressPreviewUntil)){
            if(!settingEnabled){progressOpenedForHandoff=false;CloseProgress();}
            else if(activeHandoff.Active&&progress!=null){progressOpenedForHandoff=true;}
            else if(progress!=null&&progress.Adjusting)progressCloseWhenIdle=true;
            else CloseProgress();
          } else {
            progressCloseWhenIdle=false;
            progressOpenedForHandoff=false;
            bool fresh=progress==null;
            if(fresh)EnsureProgressFrame();
            progress.Configure(settings,Get(command,"remoteIndicatorVisible",true));
            lock(keyState){int savedKey=stopKey,savedModifiers=stopModifiers;string savedShortcut=stopShortcut;
            ConfigureShortcut(settings!=null?Get(settings,"progressLockShortcut",""):"");progressKey=stopKey;progressModifiers=stopModifiers;
            stopKey=savedKey;stopModifiers=savedModifiers;stopShortcut=savedShortcut;}
            progress.SetStandaloneControl(standaloneControl);
            if(enabled){progress.SetLaneContext(command,armed&&!paused&&indicator);progress.UpdateProgress(data);}
            SyncActiveRun();
            if(fresh&&activeHandoff.Active&&settingEnabled)progress.SetHandoff(activeHandoff);
            if(fresh)progress.Show();
            // The adjustment preview unlocks only while it lasts; the saved lock
            // state is untouched unless the user toggles it themselves.
            if(preview)progress.BeginPreview();else if(leavingPreview)progress.EndPreview();
          }
        } else if (action == "handoff") {
          object supplied;
          var settings=command.TryGetValue("settings",out supplied)?supplied as Dictionary<string,object>:null;
          if(settings!=null)lastProgressSettings=settings;
          bool settingEnabled=settings!=null?Get(settings,"progressOverlayEnabled",true):progressSettingEnabled;
          bool overlayAllowed=Get(command,"overlayEnabled",settingEnabled)&&settingEnabled;
          if(command.ContainsKey("overlayEnabled"))progressSettingEnabled=overlayAllowed;
          var nextHandoff=ParseHandoff(command);
          activeHandoff=nextHandoff;
          if(!nextHandoff.Active||!overlayAllowed){
            if(progress!=null){
              progress.ClearHandoff();
              if(!overlayAllowed||(progressOpenedForHandoff&&!progressContentActive)){
                if(progress.Adjusting&&overlayAllowed)progressCloseWhenIdle=true;
                else CloseProgress();
              }
            }
            progressOpenedForHandoff=false;
          } else {
            progressCloseWhenIdle=false;
            bool fresh=progress==null;
            if(fresh){
              EnsureProgressFrame();
              progressOpenedForHandoff=!progressContentActive;
              progress.Configure(settings??lastProgressSettings,Get(command,"remoteIndicatorVisible",remoteVisible));
            } else if(settings!=null){
              progress.Configure(settings,Get(command,"remoteIndicatorVisible",remoteVisible));
            }
            progress.SetHandoff(nextHandoff);
            if(fresh)progress.Show();
          }
        } else if (action == "power_keep_awake") {
          bool enabled=Get(command,"enabled",false);
          if(!PowerAwake.Set(enabled))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(),"SetThreadExecutionState failed");
        } else if (action == "test_handoff_click" && testMode) {
          if(progress==null)throw new InvalidOperationException("No progress window");
          Emit(new {id=id,ok=true,click=progress.TestHandoffClick(Get(command,"op",""),Get(command,"x",-1),Get(command,"y",-1)),foreground=Native.GetForegroundWindow().ToInt64()});return;
        } else if (action == "test_crash_exit" && testMode) {
          Emit(new {id=id,ok=true,crashing=true});
          dispatcher.BeginInvoke((Action)(()=>{throw new InvalidOperationException("Simulated fatal takeover helper exception");}));
          return;
        } else if(action=="test_progress_close"&&testMode){
          if(progress!=null)progress.RequestClose();
        } else if(action=="test_progress_layout"&&testMode){
          if(progress==null)throw new InvalidOperationException("No progress window");
          progress.Bounds=new Rectangle(Get(command,"x",100),Get(command,"y",100),Get(command,"width",500),Get(command,"height",350));progress.EmitLayout();
        } else if (action == "test_render_progress" && testMode) {
          if(progress==null)throw new InvalidOperationException("No progress window");
          Emit(new {id=id,ok=true,capture=progress.CaptureProgress(Get(command,"path",""),Get(command,"screen",false))});return;
        } else if(action=="test_progress_scroll"&&testMode){
          if(progress!=null){if(Get(command,"wheel",false))progress.ScrollWheel(Get(command,"delta",120));else progress.ScrollLines(Get(command,"lines",0));}
        } else if(action=="test_progress_dpi"&&testMode){
          if(progress!=null)progress.TestDpi((float)Get(command,"scale",1.0));
        } else if(action=="test_progress_wm_dpichanged"&&testMode){
          if(progress==null)throw new InvalidOperationException("No progress window");
          int dpi=Get(command,"dpi",192);
          bool hasRect=command.ContainsKey("width")&&command.ContainsKey("height");
          Rectangle? suggested=hasRect?(Rectangle?)new Rectangle(Get(command,"x",progress.Left),Get(command,"y",progress.Top),Get(command,"width",progress.Width),Get(command,"height",progress.Height)):null;
          bool whileSizing=Get(command,"sizing",false);
          progress.TestWmDpiChanged(dpi,suggested,whileSizing);
        } else if(action=="test_progress_pause_click"&&testMode){
          if(progress==null)throw new InvalidOperationException("No progress window");
          Emit(new {id=id,ok=true,click=progress.TestPauseClick(),foreground=Native.GetForegroundWindow().ToInt64()});return;
        } else if(action=="test_clamp_rect"&&testMode){
          var rect=new Rectangle(Get(command,"x",0),Get(command,"y",0),Get(command,"width",360),Get(command,"height",240));
          Rectangle[] areas=ActiveWorkAreas();
          object supplied;
          if(command.TryGetValue("workAreas",out supplied)&&supplied is System.Collections.IEnumerable){
            var list=new List<Rectangle>();
            foreach(var item in (System.Collections.IEnumerable)supplied){
              var r=item as Dictionary<string,object>;
              if(r!=null)list.Add(new Rectangle(Get(r,"left",0),Get(r,"top",0),Get(r,"width",1920),Get(r,"height",1040)));
            }
            areas=list.ToArray();
          }
          var clamped=Native.ClampRectToWorkArea(rect,areas);
          Emit(new {id=id,ok=true,x=clamped.X,y=clamped.Y,width=clamped.Width,height=clamped.Height});return;
        } else if(action=="test_ime_candidates"&&testMode){
          Emit(new {id=id,ok=true,classes=Native.ImeCandidateWindowClasses,visible=Native.HasVisibleImeCandidateWindow()});return;
        } else if(action=="test_progress_scrollbar"&&testMode){
          if(progress!=null)progress.TestScrollbar(Get(command,"x",0),Get(command,"y",0),Get(command,"endY",0));
        } else if(action=="test_progress_hittest"&&testMode){
          if(progress==null)throw new InvalidOperationException("No progress window");
          Emit(new {id=id,ok=true,hit=progress.TestHitAt(Get(command,"x",20),Get(command,"y",20))});return;
        } else if(action=="test_progress_close_click"&&testMode){
          if(progress!=null)progress.TestCloseClick();
        } else if(action=="test_progress_lock_click"&&testMode){
          if(progress!=null)progress.TestLockClick();
        } else if(action=="test_progress_pointer"&&testMode){
          // Feed actual hook flags and extra-info through the real parser.
          // Existing injected test records default to the plugin's marker.
          int px=Get(command,"x",0),py=Get(command,"y",0);
          testOverlayCursor=new Native.Point(px,py);
          int flags=Get(command,"hookFlags",-1);
          ulong extra=(ulong)Get<long>(command,"extra",(flags>=0&&(flags&1)!=0)?(long)(ulong)KeyboardWatch.InputMarker:0L);
          if(flags>=0){if(pointerWatch==null)pointerWatch=new PointerWatch(OnLockedPausePointerClick);pointerWatch.TestFeed(px,py,flags,extra);}
          TrackProgressPointer();
          if(Get(command,"click",false)){
            if(pointerWatch==null)pointerWatch=new PointerWatch(OnLockedPausePointerClick);
            int cflags=flags>=0?flags:0;
            ulong cextra=(ulong)Get<long>(command,"extra",(cflags&1)!=0?(long)(ulong)KeyboardWatch.InputMarker:0L);
            consumed=pointerWatch.TestFeedMessage(0x201,px,py,cflags,cextra);
            pointerWatch.TestFeedMessage(0x202,px,py,cflags,cextra);
          }
        } else if(action=="test_progress_backdrop"&&testMode){
          if(progress!=null)progress.ShowTestBackdrop();
        } else if(action=="test_progress_resize_redraw"&&testMode){
          if(progress!=null)progress.TestResizeRedraw(Get(command,"enabled",true));
        } else if(action=="test_block_ui_stop"&&testMode){
          new Thread(()=>{Thread.Sleep(80);keyboard.TestStop();}){IsBackground=true}.Start();
          Thread.Sleep(Get(command,"milliseconds",500));
        } else if (action == "configure") {
          string prevShortcut;
          lock (keyState) {
            prevShortcut = stopShortcut;
            bool nextPhysicalEscOnly = Get(command, "physicalEscOnly", physicalEscOnly);
            ConfigureShortcut(Get(command, "stopShortcut", stopShortcut));
            physicalEscOnly = nextPhysicalEscOnly;
          }
          stopHintOn = Get(command, "indicatorStopHint", stopHintOn);
          ConfigureVisibility(Get(command,"remoteIndicatorVisible",remoteVisible));
          cursorIndicator = Get(command, "cursorIndicatorEnabled", cursorIndicator); replaceCursor = Get(command, "replaceCursor", replaceCursor); if (cursorIndicator) pointerActiveAt = DateTime.UtcNow; UpdatePointer(255);
          compactWindow = Get(command, "compactWindow", compactWindow); if (!compactWindow) compact.Restore();
          StopLabel nextHint = StopHint();
          bool hintChanged = !nextHint.Equals(hint); hint = nextHint;
          if ((prevShortcut != stopShortcut || hintChanged) && armed && !paused && indicator && frames.Count > 0) { HideFrames(); ShowFrames(); }
        } else if (action == "end") {
          bool immediateDisarm = Get(command, "immediateDisarm", false);
          if (immediateDisarm) {
            armed = false; previewOnly = false;
            HideFrames(); HidePointer(); ForgetAgentPointer(); compact.Restore(); CursorSkin.Restore();
            hideAt = DateTime.MaxValue;
            if (progress != null) progress.SyncFallbackIndicator(false);
            SyncActiveRun();
            SyncTimer();
          } else {
            hideAt = DateTime.UtcNow.AddMilliseconds(idleMs);
            if (progress != null) progress.SyncFallbackIndicator(false);
          }
        } else if (action == "stop") {
          bool broadcast = Get(command, "broadcast", true);
          string stopReason = Get(command, "reason", "user");
          Stop(stopReason, broadcast);
        } else if (action == "resume") {
          paused = false; armed = false; previewOnly = false; cancel.Reset(); HideFrames(); HidePointer(); ForgetAgentPointer(); compact.Restore(); CursorSkin.Restore(); hideAt = DateTime.MaxValue;
          if (progress != null) progress.SyncFallbackIndicator(false);
        } else if (action == "close") {
          cancel.Set(); PowerAwake.Release("close"); CursorSkin.Restore(); compact.Restore(); FinishCompact(); ExitThread();
        } else if (action == "test_key" && testMode) {
          bool injected=Get(command,"injected",false);
          uint flags=(uint)Get<long>(command,"flags",injected?0x10L:0L);
          ulong extra=(ulong)Get<long>(command,"extra",injected?(long)(ulong)KeyboardWatch.InputMarker:0L);
          object systemDown; testSystemDown = command.TryGetValue("systemDown", out systemDown) && systemDown != null ? (bool?)Convert.ToBoolean(systemDown) : null;
          consumed = HandleKey(Get(command, "vk", 0), KeyboardWatch.Classify(flags,new UIntPtr(extra)), Get(command, "down", true));
        } else if (action == "test_ime" && testMode) {
          object native; testIme = command.TryGetValue("native", out native) && native != null ? (bool?)Convert.ToBoolean(native) : null;
          object cand; if (command.TryGetValue("candidateVisible", out cand)) testImeCandidate = cand != null ? (bool?)Convert.ToBoolean(cand) : null;
        } else if (action == "test_render" && testMode) {
          using (var image = Frame.Draw(1200, 675, Get(command, "indicatorText", text), Get(command, "indicatorPosition", "top"), (float)Get(command, "scale", 0.0), new StopLabel(Get(command, "stopKeys", ""), Get(command, "stopHint", "")), Get(command, "darkTheme", false))) image.Save(Get(command, "path", ""), ImageFormat.Png);
        } else if (action == "test_render_pointer" && testMode) {
          float zoom=(float)Get(command,"scale",2.0);
          using (var image = Get(command,"skin",false) ? CursorSkin.DrawArrow(zoom) : PointerFrame.Draw(zoom, (float)Get(command,"ripple",-1.0), 0f, Get(command,"arrow",true))) image.Save(Get(command, "path", ""), ImageFormat.Png);
        } else if (action == "test_pointer_source" && testMode) {
          testPointerPoint=new Native.Point(Get(command,"x",200),Get(command,"y",200)); agentTarget=null; pointerActiveAt=DateTime.UtcNow; UpdatePointer(255);
        } else if (action == "test_point_to" && testMode) {
          Reported(Get(command,"x",200),Get(command,"y",200),Get(command,"click",false));
        } else if (action == "test_window" && testMode) {
          IntPtr window = new IntPtr(Get(command,"hwnd",0)); Native.Rect r;
          if (!Native.GetWindowRect(window, out r)) { Emit(new { id=id,ok=false,error="no such window" }); return; }
          IntPtr front = Native.GetForegroundWindow(); bool above = false;
          for (IntPtr x = front == IntPtr.Zero ? IntPtr.Zero : Native.GetWindow(front, 3); x != IntPtr.Zero; x = Native.GetWindow(x, 3)) if (x == window) { above = true; break; }
          Emit(new { id=id,ok=true,topmost=(Native.GetWindowLong(window,-20)&0x8)!=0,zoomed=Native.IsZoomed(window),foreground=front.ToInt64(),foregroundTopmost=front!=IntPtr.Zero&&(Native.GetWindowLong(front,-20)&0x8)!=0,aboveForeground=above,x=r.left,y=r.top,width=r.right-r.left,height=r.bottom-r.top }); return;
        } else if (action == "test_frames" && testMode) {
          int counted = pumpedFrames; pumpedFrames = 0;
          Emit(new { id=id,ok=true,frames=counted }); return;
        } else if (action == "test_pill_scale" && testMode) {
          Emit(new { id=id,ok=true,scale=Pill.ScreenScale(Get(command,"width",1920),(float)Get(command,"scale",1.0)) }); return;
        } else if (action == "test_pointer_layout" && testMode) {
          var bounds = PointerFrame.LayoutForPoint(new Native.Point(Get(command,"x",0),Get(command,"y",0)), new Rectangle(Get(command,"left",0),Get(command,"top",0),Get(command,"width",1920),Get(command,"height",1080)), (float)Get(command,"scale",1.0));
          Emit(new { id=id,ok=true,left=bounds.X,top=bounds.Y,width=bounds.Width,height=bounds.Height }); return;
        } else if (action == "test_compact_geometry" && testMode) {
          var work=new Rectangle(Get(command,"left",0),Get(command,"top",0),Get(command,"width",1920),Get(command,"height",1040));
          var primary=new Rectangle(0,0,Get(command,"primaryWidth",1920),Get(command,"primaryHeight",1040));
          var compactBounds=HostCompact.CompactBounds(work,work.Size,(float)Get(command,"scale",1.0));
          var presetSize=new Size(Get(command,"overlayWidth",360),Get(command,"overlayHeight",240));
          var position=Get(command,"position","top-right");
          float overlayScale=(float)Get(command,"overlayDpiScale",1.0);
          var resting=ProgressFrame.PresetBounds(primary,presetSize,position,Rectangle.Empty,overlayScale);
          var reserved=ProgressFrame.PresetBounds(primary,presetSize,position,compactBounds,overlayScale);
          Emit(new { id=id,ok=true,compact=new[]{compactBounds.X,compactBounds.Y,compactBounds.Width,compactBounds.Height},
            resting=new[]{resting.X,resting.Y,resting.Width,resting.Height},reserved=new[]{reserved.X,reserved.Y,reserved.Width,reserved.Height} }); return;
        } else if(action=="test_displays"&&testMode) {
          object supplied;if(!command.TryGetValue("displays",out supplied)||!(supplied is System.Collections.IEnumerable))throw new ArgumentException("Displays array required");
          var next=new List<Rectangle>();
          foreach(var item in (System.Collections.IEnumerable)supplied){var r=item as Dictionary<string,object>;if(r==null)throw new ArgumentException("Display object required");int width=Get(r,"width",0),height=Get(r,"height",0);if(width<64||height<64||width>8192||height>8192)throw new ArgumentException("Invalid test display size");next.Add(new Rectangle(Get(r,"left",0),Get(r,"top",0),width,height));}
          testDisplays=next.ToArray();nextDisplayPollMs=0;
        } else if(action=="test_restore_displays"&&testMode) {
          testDisplays=null;nextDisplayPollMs=0;
        } else if (action != "status") throw new InvalidOperationException("Unknown takeover command");
        SyncActiveRun();
        ApplyCaptureVisibility();
        SyncTimer();
        if (testMode || action == "status") {
          Native.Point livePoint; bool liveCursorAvailable=Native.GetCursorPos(out livePoint);
          uint threadExecState=PowerAwake.QueryThreadState();
          object handoffStatus=progress!=null?progress.HandoffStatus():new {active=activeHandoff.Active,handoffId=activeHandoff.HandoffId,revision=activeHandoff.Revision,state=activeHandoff.State,headline=activeHandoff.Headline,instruction=activeHandoff.Instruction,domain=activeHandoff.Domain,privacyCurtain=activeHandoff.PrivacyCurtain,riskLevel=activeHandoff.RiskLevel,allowApproveOnce=activeHandoff.AllowApproveOnce,buttons=new object[0]};
          Emit(new { id = id, ok = true, armed = armed, paused = paused, activeRun = activeRun, cancelled = cancel.WaitOne(0), consumed = consumed, keyboardInstalls = keyboard != null ? keyboard.Installs : 0, uiWindowCount=Application.OpenForms.Count, stopShortcut = stopShortcut, windows = frames.Count, progressVisible=progress!=null, progressWindow=progress!=null?progress.Handle.ToInt64():0, progressClickThrough=progress!=null&&progress.ClickThrough, progressNoActivate=progress!=null&&progress.NoActivate, progressTransparent=progress!=null&&progress.TransparentStyle, progressEffectiveLocked=progress!=null&&progress.EffectiveLocked, progressContent=progress!=null?progress.Content:null, progressLocked=progress!=null&&progress.Locked, progressLaneMode=progress!=null?progress.LaneMode:"", progressLaneBadge=progress!=null?progress.LaneBadgeLabel:"", softPauseInboxConfigured=IsSoftPauseInboxConfigured(), progressHover=progress!=null?progress.HoverStatus():null, pointerWatchActive=pointerWatch!=null&&pointerWatch.Active, progressReading=progress!=null?progress.ReadingStatus():null, progressOpacity=progress!=null?progress.BackgroundOpacity:0, progressBounds=progress!=null?new {x=progress.Left,y=progress.Top,width=progress.Width,height=progress.Height}:null, handoff=handoffStatus, keepAwake=PowerAwake.Enabled, keepAwakeFlags=PowerAwake.AppliedFlags, keepAwakeThreadState=threadExecState, keepAwakeSystemRequired=(threadExecState&Native.ES_SYSTEM_REQUIRED)!=0, keepAwakeDisplayRequired=(threadExecState&Native.ES_DISPLAY_REQUIRED)!=0, keepAwakeSetCount=PowerAwake.SetCount, keepAwakeReleaseCount=PowerAwake.ReleaseCount, remoteIndicatorVisible=remoteVisible, overlayCaptureExcluded=frames.Count>0&&frames.TrueForAll(frame=>frame.CaptureExcluded)&&pills.TrueForAll(pill=>pill.CaptureExcluded), overlayClickThrough=frames.Count>0&&frames.TrueForAll(frame=>frame.ClickThrough)&&pills.TrueForAll(pill=>pill.ClickThrough), banners=pills.Count, cursorSkin=CursorSkin.Applied, replaceCursor=replaceCursor, displayRevision=displayRevision, displays=Array.ConvertAll(displays,r=>new {left=r.Left,top=r.Top,width=r.Width,height=r.Height}), overlayBounds=frames.ConvertAll(frame=>new {left=frame.DisplayBounds.Left,top=frame.DisplayBounds.Top,width=frame.DisplayBounds.Width,height=frame.DisplayBounds.Height}), cursorError = cursorError, liveCursorAvailable = liveCursorAvailable, pointerSource = testPointerPoint.HasValue ? "test-seam" : "windows", pointerVisible = pointer != null && pointer.Visible, pointerClickThrough = pointer != null && pointer.ClickThrough, pointerCaptureExcluded = pointer != null && pointer.CaptureExcluded, agentPointer = agentTarget.HasValue ? new { x = agentTarget.Value.x, y = agentTarget.Value.y, shownX = (int)Math.Round(agentShown.X), shownY = (int)Math.Round(agentShown.Y) } : null, hostCompact = compact.Active, hostCompactWindow = compact.Window.ToInt64(), hostCompactOnTop = compact.OnTop, hostCompactRaises = compact.Raises, hostCompactHeld = compact.Held, foreground = Native.GetForegroundWindow().ToInt64() });
        } else {
          Emit(new { id = id, ok = true, armed = armed, paused = paused, activeRun = activeRun, cancelled = cancel.WaitOne(0), keepAwake = PowerAwake.Enabled, handoffActive = activeHandoff.Active });
        }
      } catch (Exception error) { Emit(new { id = id, ok = false, error = error.Message }); }
    }
    // Under keyState. Shortcuts (Ctrl, Alt, Win) and Shift+letter (Latin
    // capitals) neither start nor end input-method text.
    void TrackComposition(int vk) {
      int held = 0; foreach (int key in physicalDown) if (key != vk) held |= Modifier(key);
      if ((held & 11) != 0) return;
      keyCount++;
      bool letter = (vk >= 0x41 && vk <= 0x5A) || vk == 0xDE || vk == 0xBA;
      if (letter) { if ((held & 4) == 0) { letterIndex = keyCount; letterAt = composeClock.ElapsedMilliseconds; } return; }
      // Candidate paging (- / =) and in-composition navigation keys keep an active composition alive instead of committing it.
      bool pagingOrEdit = vk == 0xBD || vk == 0xBB || vk == 0x08 || (vk >= 0x25 && vk <= 0x28);
      if (pagingOrEdit) {
        long now = composeClock.ElapsedMilliseconds;
        if (letterIndex >= 0 && letterIndex > commitIndex && now - letterAt <= 4000) letterAt = now;
        return;
      }
      bool commit = vk == 0x20 || vk == 0x0D || vk == 0x1B || vk == 0x09 || (vk >= 0x30 && vk <= 0x39) || (vk >= 0x60 && vk <= 0x69) || vk == 0xBC || (vk >= 0xBE && vk <= 0xC0) || (vk >= 0xDB && vk <= 0xDD);
      if (commit) commitIndex = keyCount;
    }
    // The user is in the middle of input-method text: a letter came last,
    // within 4 s, and the window in front has its input method in native mode
    // (or does not say). Low disruption waits for it before borrowing input.
    bool Composing() {
      bool candidateVisible = testMode && testImeCandidate.HasValue
        ? testImeCandidate.Value
        : (testMode && testIme.HasValue ? false : Native.HasVisibleImeCandidateWindow());
      if (candidateVisible) return true;
      long letter, commit, at, now = composeClock.ElapsedMilliseconds;
      lock (keyState) { letter = letterIndex; commit = commitIndex; at = letterAt; }
      if (letter < 0 || letter < commit || now - at > 4000) return false;
      bool? native = testMode && testIme.HasValue ? testIme : Native.ImeNative();
      return native != false;
    }
    // Milliseconds since the last non-plugin keyboard event observed by this
    // helper (timing only, no key content). -1 before any user key is seen.
    long LastUserKeyAgeMs() {
      long at, now = composeClock.ElapsedMilliseconds;
      lock (keyState) { at = lastUserKeyAt; }
      return at < 0 ? -1L : Math.Max(0L, now - at);
    }
    static int Modifier(int vk) {
      if (vk == 0x11 || vk == 0xA2 || vk == 0xA3) return 1;
      if (vk == 0x12 || vk == 0xA4 || vk == 0xA5) return 2;
      if (vk == 0x10 || vk == 0xA0 || vk == 0xA1) return 4;
      if (vk == 0x5B || vk == 0x5C) return 8;
      return 0;
    }
    void ConfigureShortcut(string shortcut) {
      int nextKey = 0, nextModifiers = 0;
      if (shortcut.Length > 0) {
        string[] parts = shortcut.Split('+');
        for (int i = 0; i < parts.Length - 1; i++) {
          int flag = parts[i] == "Ctrl" ? 1 : parts[i] == "Alt" ? 2 : parts[i] == "Shift" ? 4 : parts[i] == "Win" ? 8 : 0;
          if (flag == 0 || (nextModifiers & flag) != 0) throw new ArgumentException("Invalid stop shortcut modifiers");
          nextModifiers |= flag;
        }
        string key = parts[parts.Length - 1]; int number;
        if (key.Length == 1 && ((key[0] >= 'A' && key[0] <= 'Z') || (key[0] >= '0' && key[0] <= '9'))) nextKey = key[0];
        else if (key.StartsWith("F") && int.TryParse(key.Substring(1), out number) && number >= 1 && number <= 24) nextKey = 0x6F + number;
        else {
          var common = new Dictionary<string,int> { {"Space",0x20},{"Enter",0x0D},{"Tab",0x09},{"Backspace",0x08},{"Delete",0x2E},{"Insert",0x2D},{"Home",0x24},{"End",0x23},{"PageUp",0x21},{"PageDown",0x22},{"Up",0x26},{"Down",0x28},{"Left",0x25},{"Right",0x27},{"Pause",0x13},{"CapsLock",0x14},{"NumLock",0x90},{"ScrollLock",0x91} };
          if (!common.TryGetValue(key, out nextKey)) throw new ArgumentException("Invalid stop shortcut key");
        }
      }
      lock(keyState){stopShortcut = shortcut; stopKey = nextKey; stopModifiers = nextModifiers;}
    }
    bool physicalEscOnly;
    // Track only swallowed injected Esc presses so repeats and releases stay
    // paired across hot settings changes without mixing with physical Esc.
    bool injectedEscSwallowed;
    bool HandleKey(int vk, KeyboardWatch.Source source, bool down) { lock(keyState) {
      if (source == KeyboardWatch.Source.Own) return false;
      if (vk == 0x1B && source == KeyboardWatch.Source.Injected) {
        if (!down) {
          bool consumed = injectedEscSwallowed;
          injectedEscSwallowed = false;
          return consumed && !SystemKeyDown(vk); // #99
        }
        if (injectedEscSwallowed) {
          if (armed && !paused && !physicalEscOnly) {
            TrackComposition(vk);
            Stop("escape");
          }
          return true;
        }
        if (physicalEscOnly) return false;
        TrackComposition(vk);
        if (!armed || paused) return false;
        injectedEscSwallowed = true;
        Stop("escape"); return true;
      }
      // Swallow a release only when its press was swallowed and Windows has the
      // key up as well. A press can reach Windows anyway: a hook call that runs
      // past LowLevelHooksTimeout is passed on. Swallowing its release would then
      // leave the key down for every app, and a stuck Esc cancels every drag and
      // drop until it is pressed again (#99). The hook runs before Windows updates
      // the key's asynchronous state, so GetAsyncKeyState still shows the press.
      if (!down) {
        if (physicalDown.Remove(vk)) lastUserKeyAt = composeClock.ElapsedMilliseconds;
        return swallowed.Remove(vk) && !SystemKeyDown(vk);
      }
      physicalDown.Add(vk);
      lastUserKeyAt = composeClock.ElapsedMilliseconds;
      TrackComposition(vk);
      if (swallowed.Contains(vk)) return true;
      int modifiers = 0; foreach (int key in physicalDown) modifiers |= Modifier(key);
      bool isHardStopKey = armed && !paused && (vk == 0x1B || (stopKey != 0 && vk == stopKey && modifiers == stopModifiers));
      if(progressAvailable&&progressKey!=0&&vk==progressKey&&modifiers==progressModifiers&&!isHardStopKey){
        swallowed.Add(vk);if(dispatcher.InvokeRequired)dispatcher.BeginInvoke((Action)(()=>{if(progress!=null)progress.SetLocked(!progress.Locked,true);}));else if(progress!=null)progress.SetLocked(!progress.Locked,true);return true;
      }
      // Dedicated VK_PAUSE (0x13) triggers a clean non-destructive soft pause in DSH host mode,
      // or a local-only per-instance stop in standalone mode (never broadcasting StopBus).
      if(vk==0x13&&modifiers==0&&!isHardStopKey&&!paused&&(activeRun||(armed&&!previewOnly))){
        if(standaloneControl){
          swallowed.Add(vk);
          cancel.Set();
          Stop("standalone-pause-key",false);
          return true;
        }
        if(IsSoftPauseInboxConfigured()){
          swallowed.Add(vk);
          TriggerSoftPauseFromHook();
          return true;
        }
      }
      if (!armed || paused) return false;
      if (vk != 0x1B && (stopKey == 0 || vk != stopKey || modifiers != stopModifiers)) return false;
      swallowed.Add(vk);
      // Signal the worker first, before any rendering or pipe activity.
      cancel.Set(); Stop(vk == 0x1B ? "escape" : "shortcut"); return true;
    }}
    bool SystemKeyDown(int vk) {
      return testMode && testSystemDown.HasValue ? testSystemDown.Value : (Native.GetAsyncKeyState(vk) & 0x8000) != 0;
    }
    void Stop(string reason, bool broadcast=true) {
      cancel.Set();paused=true;armed=false;previewOnly=false;activeRun=false;
      if(broadcast)stopBus.Publish();
      Action draw=()=>{hideAt=DateTime.MaxValue;HideFrames();HidePointer();ForgetAgentPointer();CursorSkin.Restore();compact.Restore();PowerAwake.Release("stop");if(progress!=null)progress.SyncFallbackIndicator(false);SyncActiveRun();SyncTimer();};
      if(dispatcher.InvokeRequired){
        try{dispatcher.BeginInvoke(draw);}catch(InvalidOperationException){}
        ThreadPool.QueueUserWorkItem(_=>Emit(new {kind="stopped",reason=reason,localOnly=!broadcast}));
      }else{draw();Emit(new {kind="stopped",reason=reason,localOnly=!broadcast});}
    }
    void ShowFrames() {
      if (desktopSuspended || displays == null || displays.Length == 0) return;
      foreach (var bounds in displays) {
        if (bounds.Width < 1 || bounds.Height < 1) continue;
        try {
          float scale = Native.ScaleForDisplay(bounds); bool visible = remoteVisible && captureDepth == 0;
          var frame = new Frame(bounds, visible, scale); frames.Add(frame); frame.Show(); frame.Present(255);
          var pill = new PillWindow(bounds, text, hint, position, visible, scale, darkBanner); pills.Add(pill); pill.Show(); pill.Present(255, breatheClock.ElapsedMilliseconds);
        } catch (System.ComponentModel.Win32Exception) {
        } catch (ExternalException) { }
      }
    }
    void HideFrames() {
      foreach (var frame in frames) {
        if (frame == null) continue;
        try { frame.Dispose(); } catch (Exception) { }
      }
      frames.Clear();
      foreach (var pill in pills) {
        if (pill == null) continue;
        try { pill.Dispose(); } catch (Exception) { }
      }
      pills.Clear();
    }
    // The edge glow breathes (its opacity only) and the pill slides in, fades
    // in and pulses its dot; both fade out together when the series ends.
    const double BreatheMs = 2600;
    long glowAt = -1000;
    void PresentBanner(byte alpha) {
      if (frames.Count == 0 && pills.Count == 0) return;
      long clock = breatheClock.ElapsedMilliseconds;
      double breathe = .5 - .5 * Math.Cos(2 * Math.PI * (clock % (long)BreatheMs) / BreatheMs);
      byte glow = (byte)Math.Round(alpha * (1 - .12 * breathe));
      // Each change of the full-screen glow recomposes the whole screen, so
      // breathing changes it about 15 times a second; fading out is not held back.
      if (alpha < 255 || clock - glowAt >= 66) { glowAt = clock; foreach (var frame in frames) frame.Fade(glow); }
      foreach (var pill in pills) pill.Present(alpha, clock);
    }
    // A move or click DSH reports (or a test sends): glide from where the
    // pointer shows now; a click's ring spreads once it arrives.
    void PointTo(int x, int y, bool click) {
      if (shuttingDown) return;
      var now = DateTime.UtcNow;
      pointerActiveAt = now;
      if (SkinWanted) {
        // The real pointer has already glided there (the backend reports a
        // click just before it presses): the ring spreads at once.
        agentTarget = new Native.Point(x, y); agentFrom = agentShown = new PointF(x, y); glideAt = now.AddMilliseconds(-GlideMs);
        if (click) rippleAt = now;
        UpdatePointer(255); SyncTimer(); return;
      }
      if (!agentTarget.HasValue) agentShown = new PointF(x, y);
      agentFrom = agentShown; agentTarget = new Native.Point(x, y); glideAt = now;
      bool still = Math.Abs(agentFrom.X - x) < 1 && Math.Abs(agentFrom.Y - y) < 1;
      if (click) rippleAt = still ? now : now.AddMilliseconds(GlideMs);
      UpdatePointer(255); SyncTimer();
    }
    void ForgetAgentPointer() { agentTarget = null; rippleAt = DateTime.MinValue; pointerActiveAt = DateTime.MinValue; }
    void HidePointerForIdle() {
      pointerActiveAt = DateTime.MinValue;
      if (pointer != null && pointer.Visible) pointer.HideWindow();
    }
    // Every point the backend reports. DSH's corner window comes forward again
    // once DSH works outside it; the overlays then go back above it soon.
    void Reported(int x, int y, bool click) {
      if (shuttingDown) return;
      if (compact.Reach(x, y, PointerQueued())) RaiseOverlaysSoon();
      PointTo(x, y, click);
    }
    bool PointerQueued() { Native.Msg message; return inbox != null && Native.PeekMessage(out message, inbox.Handle, PointerInbox.Move, PointerInbox.Click, 0); }
    void RaiseOverlaysSoon() { long soon = breatheClock.ElapsedMilliseconds + 80; if (soon < nextDisplayPollMs) nextDisplayPollMs = soon; }
    // Where the real pointer was last seen while it wears DSH's shape, and when it last moved.
    Native.Point skinSeen; DateTime skinMovedAt = DateTime.MinValue;
    bool Moving() {
      var now = DateTime.UtcNow;
      bool ripple = rippleAt != DateTime.MinValue && (now - rippleAt).TotalMilliseconds < RippleMs;
      if (SkinWanted) {
        // The glow follows the real pointer closely while it moves; a still
        // pointer needs no frames at the screen's rate.
        Native.Point point;
        if (testMode && testPointerPoint.HasValue) point = testPointerPoint.Value;
        else if (!Native.GetCursorPos(out point)) return ripple;
        if (point.x != skinSeen.x || point.y != skinSeen.y) { skinSeen = point; skinMovedAt = now; }
        return ripple || (now - skinMovedAt).TotalMilliseconds < 200;
      }
      if (!agentTarget.HasValue) return false;
      return (now - glideAt).TotalMilliseconds < GlideMs || ripple;
    }
    void UpdatePointer(byte alpha) {
      bool skin = SkinWanted;
      if (skin) CursorSkin.Apply(); else CursorSkin.Restore();
      if (!armed || paused || !cursorIndicator) { HidePointer(); return; }
      var now = DateTime.UtcNow;
      Native.Point point;
      if (skin) {
        if (testMode && testPointerPoint.HasValue) point = testPointerPoint.Value;
        else if (!Native.GetCursorPos(out point)) { HidePointer(); return; }
        if (point.x != skinSeen.x || point.y != skinSeen.y) { skinSeen = point; skinMovedAt = now; pointerActiveAt = now; }
      } else {
        if (!agentTarget.HasValue && testMode && testPointerPoint.HasValue) PointTo(testPointerPoint.Value.x, testPointerPoint.Value.y, false);
        if (!agentTarget.HasValue) { HidePointer(); return; }
        var target = agentTarget.Value;
        double t = Math.Min(1, (now - glideAt).TotalMilliseconds / GlideMs), e = 1 - Math.Pow(1 - t, 3);
        agentShown = new PointF((float)(agentFrom.X + (target.x - agentFrom.X) * e), (float)(agentFrom.Y + (target.y - agentFrom.Y) * e));
        point = new Native.Point((int)Math.Round(agentShown.X), (int)Math.Round(agentShown.Y));
      }
      float ripple = -1;
      if (rippleAt != DateTime.MinValue) {
        double r = (now - rippleAt).TotalMilliseconds / RippleMs;
        if (r > 1) rippleAt = DateTime.MinValue; else if (r >= 0) ripple = (float)r;
      }
      if (ripple >= 0) pointerActiveAt = now;
      bool pointerActive = Moving() || ripple >= 0;
      if (!pointerActive && (pointerActiveAt == DateTime.MinValue || (now - pointerActiveAt).TotalMilliseconds > PointerIdleHideMs)) {
        if (pointer != null && pointer.Visible) pointer.HideWindow();
        return;
      }
      float breathe = (float)(.5 - .5 * Math.Cos(2 * Math.PI * (breatheClock.ElapsedMilliseconds % 2400) / 2400.0));
      cursorError = 0;
      if (desktopSuspended) { HidePointer(); return; }
      try {
        if (pointer == null) { pointer = new PointerFrame(remoteVisible&&captureDepth==0); pointer.Update(point, alpha, ripple, breathe, !skin); pointer.Show(); }
        else {
          pointer.Update(point, alpha, ripple, breathe, !skin);
          if (!pointer.Visible) pointer.ShowWindowNoActivate();
        }
      } catch (System.ComponentModel.Win32Exception) {
        HidePointer();
      } catch (ExternalException) {
        HidePointer();
      }
    }
    // Before the process ends: the restore runs to its end at once.
    void FinishCompact() { for (int i = 0; i < 40 && compact.Animating; i++) { Thread.Sleep(10); compact.Step(); } }
    void HidePointer() { if (pointer != null) { pointer.Dispose(); pointer = null; } }
    void CloseProgress() {
      progressAvailable=false;
      progressCloseWhenIdle=false;
      progressOpenedForHandoff=false;
      if(progress!=null){progress.Dispose();progress=null;}
      if(pointerWatch!=null){pointerWatch.Dispose();pointerWatch=null;}
      SyncActiveRun();
      SyncTimer();
    }
    // The overlay's lock button answers the user's own pointer only. The hook
    // runs only while a locked (or hover-unlocked) overlay is on screen.
    void TrackProgressPointer() {
      if(progress==null||progress.IsDisposed||!progress.IsHandleCreated)return;
      bool watching=progress.WantsPointer;
      if(watching&&pointerWatch==null)pointerWatch=new PointerWatch(OnLockedPausePointerClick);
      else if(!watching&&pointerWatch!=null){pointerWatch.Dispose();pointerWatch=null;}
      if(!watching)return;
      Native.Point cursor,moved;
      if(testMode&&testOverlayCursor.HasValue)cursor=testOverlayCursor.Value;
      else if(!Native.GetCursorPos(out cursor))return;
      // The cursor must still be where the user's last local/remote move left it;
      // DSH moving it elsewhere (SetCursorPos) breaks the match.
      bool userPointer=pointerWatch.Latest(out moved)&&Math.Abs(moved.x-cursor.x)<=2&&Math.Abs(moved.y-cursor.y)<=2;
      progress.TrackPointer(cursor,userPointer);
      bool armedPauseClick=progress.IsLockedPauseHoverActive;
      pointerWatch.SetLockedPauseTarget(armedPauseClick,armedPauseClick?progress.LockedPauseScreenRect:Rectangle.Empty);
    }
    protected override void Dispose(bool disposing) {
      if (disposing && !shuttingDown) {
        shuttingDown = true; activeRun = false; framesWanted = false;
        try { frameWake.Set(); } catch (ObjectDisposedException) { }
        if (cancel != null) { try { cancel.Set(); } catch (ObjectDisposedException) { } }
        timer.Stop(); timer.Dispose(); HideFrames(); HidePointer(); PowerAwake.Release("dispose"); CursorSkin.Restore(); CloseProgress();
        compact.Restore(); FinishCompact(); if (inbox != null) inbox.Dispose();
        Microsoft.Win32.SystemEvents.DisplaySettingsChanged -= DisplaysChanged;
        Microsoft.Win32.SystemEvents.SessionSwitch -= SessionChanged;
        Microsoft.Win32.SystemEvents.UserPreferenceChanged -= PreferencesChanged;
        Microsoft.Win32.SystemEvents.PowerModeChanged -= PowerModeChanged;
        if (beat != null && Thread.CurrentThread != beat) beat.Join(500);
        if (framePump != null && Thread.CurrentThread != framePump) framePump.Join(500);
        if ((beat == null || !beat.IsAlive) && (framePump == null || !framePump.IsAlive)) {
          try { frameWake.Dispose(); } catch (ObjectDisposedException) { }
          try { composed.Dispose(); } catch (ObjectDisposedException) { }
        }
        if (stopBus != null) stopBus.Dispose();
        if (keyboard != null) keyboard.Dispose();
        dispatcher.Dispose();
        if (cancel != null) cancel.Dispose();
      }
      base.Dispose(disposing);
    }
  }

  // Independent progress window: never activates, captures input or arms Esc.
  // Per-pixel composition: the background can be translucent without fading text.
  // One physical-resolution surface also avoids opaque system scrollbars and DPI stretching.
  internal sealed class ProgressFrame : Form {
    sealed class ReadingLine { internal string text; internal bool heading; internal ReadingLine(string s,bool h){text=s;heading=h;} }
    readonly List<ReadingLine> lines=new List<ReadingLine>();
    internal string Content="";
    internal bool Locked=true;
    internal double BackgroundOpacity=.6;
    Font bodyFont,headingFont,titleFont,footerFont,badgeFont;
    string header="",subheader="",bodyText="";
    string headerStep="",headerBrief="",headerStatusText="";
    bool headerFinished=false,activeRun=true,standaloneControl=false;
    string laneMode="quiet_background",commandLaneMode="";
    bool laneModeExplicit,fallbackIndicator,badgeOnSecondRow;
    bool? commandIndicator;
    Rectangle lastBadgeRect;
    string lastDrawnHeader="";
    string[] headings=new string[0];
    bool followOutput=true,remoteVisible=true,configuredLocked=true,configured,presenting,draggingThumb,revealedResult,previewUnlocked,hoverUnlocked,hoverBlocked=true,pauseHoverBlocked,sizing,hoveredPauseButton,handlingDpiChange,clampPendingAfterSizeMove;
    string lastSoftPauseInboxPath="";
    internal const float MaxLayoutDpiScale=2.5f;
    HandoffState handoff=new HandoffState();
    readonly List<HandoffButton> handoffButtons=new List<HandoffButton>();
    int hoveredHandoffButton=-1;
    // Resting the pointer on the lock button unlocks the window; resting on
    // the adjacent pause target triggers a direct soft pause without unlocking;
    // leaving an unlocked window relocks it.
    internal const int HoverUnlockMs=400,HoverPauseMs=300,HoverRelockMs=1500;
    DateTime hoverSince=DateTime.MinValue,awaySince=DateTime.MinValue,pauseHoverSince=DateTime.MinValue;
    float hoverFraction,pauseHoverFraction;
    // Sizes and positions this window reported itself, with when, so that their
    // echo from the settings never moves the window back (see Configure).
    readonly List<KeyValuePair<string,DateTime>> emitted=new List<KeyValuePair<string,DateTime>>();
    string geometry="",presetPosition="";
    Size presetSize;
    Rectangle compactBounds;
    int paints,scrollY,wheelRemainder,dragOffset;
    float scale=1,testScale;
    Rectangle viewport,track,thumb;
    Form testBackdrop;
    Dictionary<string,object> baseline=new Dictionary<string,object>();
    readonly Action<Dictionary<string,object>,Dictionary<string,object>> changed;
    readonly Action closeRequested;
    readonly Action<string,long,string,string> handoffAction;
    readonly Func<Rectangle[]> getWorkAreas;
    readonly Func<string> softPauseAction;
    internal const int BaseMinWidth=240,BaseMinHeight=160,MaxDimension=1600;
    static int ScalePx(float n,float s){return (int)Math.Round(n*s);}
    int Px(float n){return ScalePx(n,scale);}
    int LineHeight {get{return Math.Max(Px(20),(int)Math.Ceiling(bodyFont.GetHeight())+Px(2));}}
    int TotalHeight {get{return lines.Count*LineHeight;}}
    int MaxScroll {get{return Math.Max(0,TotalHeight-viewport.Height);}}
    internal static float ClampLayoutScale(float dpiScale){return Math.Max(1f,Math.Min(MaxLayoutDpiScale,dpiScale>0f&&!Single.IsNaN(dpiScale)&&!Single.IsInfinity(dpiScale)?dpiScale:1f));}
    internal static Size ScaledMinimumSize(float dpiScale){
      float s=ClampLayoutScale(dpiScale);
      return new Size(Math.Min(MaxDimension,(int)Math.Round(BaseMinWidth*s)),Math.Min(MaxDimension,(int)Math.Round(BaseMinHeight*s)));
    }
    void UpdateMinimumSize(float dpiScale){
      Size nextMin=ScaledMinimumSize(dpiScale);
      if(MinimumSize!=nextMin)MinimumSize=nextMin;
    }
    internal ProgressFrame(Action<Dictionary<string,object>,Dictionary<string,object>> callback,Action onClose,Action<string,long,string,string> onHandoffAction,Func<Rectangle[]> workAreasProvider,Func<string> onSoftPause){
      changed=callback;closeRequested=onClose;handoffAction=onHandoffAction;getWorkAreas=workAreasProvider;softPauseAction=onSoftPause;AutoScaleMode=AutoScaleMode.None;FormBorderStyle=FormBorderStyle.None;
      ShowInTaskbar=false;TopMost=true;StartPosition=FormStartPosition.Manual;
      MinimumSize=ScaledMinimumSize(1f);MaximumSize=new Size(MaxDimension,MaxDimension);
      SetStyle(ControlStyles.UserPaint|ControlStyles.AllPaintingInWmPaint|ControlStyles.OptimizedDoubleBuffer|ControlStyles.ResizeRedraw,true);
      SetFonts(1f);LayoutBody();
    }
    void SetFonts(float next){
      next=ClampLayoutScale(next);
      Font nextBody=null,nextHeading=null,nextTitle=null,nextFooter=null,nextBadge=null;
      try {
        nextBody=new Font("Microsoft YaHei UI",14.667f*next,FontStyle.Regular,GraphicsUnit.Pixel);
        nextHeading=new Font("Microsoft YaHei UI",14.667f*next,FontStyle.Bold,GraphicsUnit.Pixel);
        nextTitle=new Font("Microsoft YaHei UI",14*next,FontStyle.Bold,GraphicsUnit.Pixel);
        nextFooter=new Font("Microsoft YaHei UI",11.5f*next,FontStyle.Regular,GraphicsUnit.Pixel);
        nextBadge=new Font("Microsoft YaHei UI",10.5f*next,FontStyle.Bold,GraphicsUnit.Pixel);
      } catch {
        if(nextBody!=null)nextBody.Dispose();
        if(nextHeading!=null)nextHeading.Dispose();
        if(nextTitle!=null)nextTitle.Dispose();
        if(nextFooter!=null)nextFooter.Dispose();
        if(nextBadge!=null)nextBadge.Dispose();
        throw;
      }
      Font oldBody=bodyFont,oldHeading=headingFont,oldTitle=titleFont,oldFooter=footerFont,oldBadge=badgeFont;
      scale=next;bodyFont=nextBody;headingFont=nextHeading;titleFont=nextTitle;footerFont=nextFooter;badgeFont=nextBadge;
      UpdateMinimumSize(next);
      if(oldBody!=null)oldBody.Dispose();
      if(oldHeading!=null)oldHeading.Dispose();
      if(oldTitle!=null)oldTitle.Dispose();
      if(oldFooter!=null)oldFooter.Dispose();
      if(oldBadge!=null)oldBadge.Dispose();
    }
    void RefreshDpi(){
      float next=1;try{next=Native.GetDpiForWindow(Handle)/96f;}catch(EntryPointNotFoundException){}
      if(testScale>0)next=testScale;next=ClampLayoutScale(next);
      if(Math.Abs(next-scale)>.01f){SetFonts(next);LayoutBody();LayoutHandoffButtons();}
      else UpdateMinimumSize(scale);
    }
    internal bool HandoffActive {get{return handoff!=null&&handoff.Active;}}
    internal bool EffectiveLocked {get{return Locked&&!HandoffActive;}}
    protected override bool ShowWithoutActivation {get{return true;}}
    protected override CreateParams CreateParams {get{var p=base.CreateParams;p.ExStyle|=0x80000|0x80|0x08000000;if(EffectiveLocked)p.ExStyle|=0x20;return p;}}
    protected override void OnHandleCreated(EventArgs e){base.OnHandleCreated(e);RefreshDpi();ApplyInputStyle();Native.ApplyDisplayAffinity(this,remoteVisible);}
    protected override void OnShown(EventArgs e){base.OnShown(e);Present();}
    internal bool ClickThrough {get{return IsHandleCreated&&(Native.GetWindowLong(Handle,-20)&0x08000020)==0x08000020;}}
    internal bool NoActivate {get{return IsHandleCreated&&(Native.GetWindowLong(Handle,-20)&0x08000000)==0x08000000;}}
    internal bool TransparentStyle {get{return IsHandleCreated&&(Native.GetWindowLong(Handle,-20)&0x20)==0x20;}}
    static string TextValue(Dictionary<string,object> data,string key){object v;if(data==null||!data.TryGetValue(key,out v)||v==null)return "";string s=Convert.ToString(v);if(s.Length<=1200)return s;int start=s.Length-1200;if(start<s.Length&&Char.IsLowSurrogate(s[start]))start++;return s.Substring(start);}
    static int NumberValue(Dictionary<string,object> data,string key,int fallback){object v;return data!=null&&data.TryGetValue(key,out v)?Convert.ToInt32(v):fallback;}
    Rectangle[] ActiveWorkAreasForLayout() {
      Rectangle[] areas = getWorkAreas != null ? getWorkAreas() : null;
      if (areas != null && areas.Length > 0) return areas;
      return Native.ActiveWorkAreas();
    }
    Rectangle ClampToActiveWorkAreas(Rectangle rect) {
      return Native.ClampRectToWorkArea(rect, ActiveWorkAreasForLayout());
    }
    internal void EnsureVisibleOnDisplays(Rectangle[] workAreas) {
      if (IsDisposed || !IsHandleCreated || workAreas == null || workAreas.Length == 0) return;
      Rectangle next = Native.ClampRectToWorkArea(Bounds, workAreas);
      if (Bounds != next) { Bounds = next; Present(); }
    }
    Rectangle PresetBounds() {
      Rectangle area = Native.PrimaryWorkArea();
      float monitorScale = testScale > 0f ? testScale : Native.ScaleForDisplay(area);
      return PresetBounds(area, presetSize, presetPosition, compactBounds, monitorScale);
    }
    internal static Rectangle PresetBounds(Rectangle area, Size size, string position, Rectangle compactBounds) {
      return PresetBounds(area, size, position, compactBounds, 1f);
    }
    internal static Rectangle PresetBounds(Rectangle area, Size size, string position, Rectangle compactBounds, float dpiScale) {
      float s = ClampLayoutScale(dpiScale);
      Size minSize = ScaledMinimumSize(s);
      int scaledW = Math.Max(minSize.Width, Math.Min(MaxDimension, (int)Math.Round(size.Width * s)));
      int scaledH = Math.Max(minSize.Height, Math.Min(MaxDimension, (int)Math.Round(size.Height * s)));
      int width = Math.Min(scaledW, area.Width), height = Math.Min(scaledH, area.Height);
      int xMargin = Math.Min((int)Math.Round(20 * s), Math.Max(0, (area.Width - width) / 2));
      int yMargin = Math.Min((int)Math.Round(20 * s), Math.Max(0, area.Height - height));
      int topGap = (int)Math.Round(70 * s);
      int x = position.EndsWith("right") ? area.Right - width - xMargin : area.Left + xMargin;
      int y = position.StartsWith("bottom") ? area.Bottom - height - yMargin : area.Top + Math.Min(topGap, Math.Max(0, area.Height - height));
      var preferred = new Rectangle(x, y, width, height);
      if (!preferred.IntersectsWith(compactBounds)) return preferred;
      var below = new Rectangle(x, compactBounds.Bottom + (int)Math.Round(20 * s), width, height);
      if (area.Contains(below) && below.Bottom <= area.Bottom - yMargin) return below;
      int otherX = position.EndsWith("right") ? area.Left + xMargin : area.Right - width - xMargin;
      var other = new Rectangle(otherX, area.Bottom - height - yMargin, width, height);
      return area.Contains(other) && !other.IntersectsWith(compactBounds) ? other : preferred;
    }
    internal void ReserveCompactWindow(Rectangle bounds) {
      if(compactBounds==bounds||Adjusting||previewUnlocked)return;
      compactBounds=bounds;
      if(presetPosition==""||presetPosition=="custom")return;
      var next=PresetBounds();if(Bounds!=next)Bounds=next;
    }
    internal void Configure(Dictionary<string,object> settings,bool visible){
      int width=Math.Max(240,Math.Min(1600,NumberValue(settings,"progressOverlayWidth",360))),height=Math.Max(160,Math.Min(1600,NumberValue(settings,"progressOverlayHeight",240)));
      int x=NumberValue(settings,"progressOverlayX",80),y=NumberValue(settings,"progressOverlayY",80),opacity=NumberValue(settings,"progressOverlayOpacity",60);
      string position=TextValue(settings,"progressOverlayPosition");if(position=="")position="top-right";
      string prevPosition=presetPosition;Size prevPresetSize=presetSize;
      presetPosition=position; presetSize=new Size(width,height);
      object v;bool locked=settings==null||!settings.TryGetValue("progressOverlayLocked",out v)||Convert.ToBoolean(v);
      string signature=width+","+height+","+x+","+y+","+position;
      baseline=new Dictionary<string,object>{{"progressOverlayWidth",width},{"progressOverlayHeight",height},{"progressOverlayX",x},{"progressOverlayY",y},{"progressOverlayPosition",position},{"progressOverlayLocked",locked}};
      if(signature!=geometry){
        // The settings echo each size or position this window reports, about
        // half a second later. An echo of an older report would move the window
        // back if the user has moved or resized it again since (the settings
        // keep the first of two quick reports); keep the window where it is and
        // report its current layout against the settings that just arrived.
        if(position=="custom"&&emitted.Exists(entry=>entry.Key==signature&&(DateTime.UtcNow-entry.Value).TotalSeconds<=10)){
          geometry=signature;if(!sizing&&Bounds!=ClampToActiveWorkAreas(new Rectangle(x,y,width,height)))EmitLayout();
        } else {
          Rectangle next;
          if(position=="custom"){
            int targetW=width,targetH=height;
            if(prevPosition!=""&&prevPosition!="custom"&&width==prevPresetSize.Width&&height==prevPresetSize.Height&&Bounds.Width>0&&Bounds.Height>0){
              targetW=Bounds.Width;targetH=Bounds.Height;
            }
            next=ClampToActiveWorkAreas(new Rectangle(x,y,targetW,targetH));
          } else {
            next=PresetBounds();
          }
          if(Bounds!=next)Bounds=next;geometry=signature;
        }
      }
      if(!configured||configuredLocked!=locked){SetLocked(locked,false);configuredLocked=locked;}
      configured=true;remoteVisible=visible;BackgroundOpacity=Math.Max(.2,Math.Min(1,opacity/100.0));
      if(IsHandleCreated){Native.ApplyDisplayAffinity(this,visible);RefreshDpi();}Present();
    }
    internal bool IsPreview {get{return previewUnlocked;}}
    internal void BeginPreview(){previewUnlocked=true;SetLocked(false,false);}
    internal void EndPreview(){if(!previewUnlocked)return;previewUnlocked=false;SetLocked(configuredLocked,false);}
    // After any lock the pointer must leave the button before resting on it
    // unlocks again, so clicking the open padlock (or the shortcut) holds.
    internal void SetLocked(bool locked,bool notify){if(notify)previewUnlocked=false;hoverUnlocked=false;hoverBlocked=locked;pauseHoverBlocked=false;hoverSince=awaySince=pauseHoverSince=DateTime.MinValue;hoverFraction=pauseHoverFraction=0;ApplyLock(locked);if(notify)changed(new Dictionary<string,object>{{"progressOverlayLocked",locked}},new Dictionary<string,object>{{"progressOverlayLocked",configuredLocked}});}
    void ApplyInputStyle(){
      bool transparent=EffectiveLocked;
      if(transparent){draggingThumb=false;Capture=false;}
      if(IsHandleCreated){
        int style=Native.GetWindowLong(Handle,-20);
        int next=(style|0x08000000)&~0x20;
        if(transparent)next|=0x20;
        if(next!=style){Native.SetWindowLong(Handle,-20,next);Native.SetWindowPos(Handle,IntPtr.Zero,0,0,0,0,0x37);}
      }
    }
    void ApplyLock(bool locked){Locked=locked;ApplyInputStyle();LayoutBody();Present();}
    internal void SetHandoff(HandoffState next){
      if(next==null||!next.Active){ClearHandoff();return;}
      bool entering=!HandoffActive;
      handoff=next;
      hoveredHandoffButton=-1;
      if(entering){
        if(hoverUnlocked){hoverUnlocked=false;if(!previewUnlocked)Locked=configuredLocked;}
        hoverBlocked=Locked;pauseHoverBlocked=false;hoverSince=awaySince=pauseHoverSince=DateTime.MinValue;hoverFraction=pauseHoverFraction=0;
      }
      ApplyInputStyle();
      LayoutHandoffButtons();
      Present();
    }
    internal void ClearHandoff(){
      if(!HandoffActive)return;
      handoff=new HandoffState();
      handoffButtons.Clear();
      hoveredHandoffButton=-1;
      ApplyInputStyle();
      LayoutBody();
      Present();
    }
    // Clicking the open padlock locks the window now. A temporary unlock (hover
    // or preview) just ends; a window unlocked in the settings saves the locked
    // state, as the lock shortcut does.
    void LockNow(){bool save=!configuredLocked;previewUnlocked=false;SetLocked(true,save);}
    internal bool WantsPointer {get{return !HandoffActive&&(Locked||hoverUnlocked);}}
    // True while the user is adjusting the window, which then stays until they are done.
    internal bool Adjusting {get{return hoverUnlocked||sizing||draggingThumb;}}
    internal string LaneMode {get{return laneMode;}}
    internal bool IsForegroundLane {get{return laneMode=="foreground_desktop";}}
    internal string LaneBadgeLabel {get{return Words.Get(IsForegroundLane?"laneBadgeForeground":"laneBadgeQuiet",IsForegroundLane?"Foreground":"Quiet");}}
    internal bool HeaderFinished {get{return headerFinished;}}
    internal bool ActiveRun {get{return activeRun;}}
    internal bool StandaloneControl {get{return standaloneControl;}}
    internal bool CanPauseOrStop {get{return !IsDisposed&&!HandoffActive&&!headerFinished&&activeRun;}}
    internal void SetStandaloneControl(bool enabled){
      if(standaloneControl==enabled)return;
      standaloneControl=enabled;
      if(enabled){pauseHoverSince=DateTime.MinValue;pauseHoverFraction=0;pauseHoverBlocked=false;}
      Present();
    }
    internal bool CanLockedPause {get{return !IsDisposed&&Locked&&!HandoffActive&&!headerFinished&&activeRun;}}
    internal bool IsLockedPauseHoverActive {get{return CanLockedPause&&!pauseHoverBlocked&&pauseHoverSince!=DateTime.MinValue;}}
    internal void SetActiveRun(bool active){
      if(activeRun==active)return;
      activeRun=active;
      if(!active){pauseHoverSince=DateTime.MinValue;pauseHoverFraction=0;pauseHoverBlocked=false;}
      Present();
    }
    internal Rectangle LockedPauseScreenRect {get{Rectangle z=LockedPauseZoneFor(Width,scale);return new Rectangle(Left+z.X,Top+z.Y,z.Width,z.Height);}}
    internal void NoteSoftPauseInboxPath(string path){lastSoftPauseInboxPath=path??"";}
    internal static string NormalizeLaneMode(string raw){
      if(String.IsNullOrEmpty(raw))return "";
      string norm=raw.Trim().ToLowerInvariant();
      if(norm=="quiet_browser"||norm=="quiet_background"||norm=="foreground_desktop")return norm;
      return "";
    }
    internal static bool TryBoolValue(Dictionary<string,object> data,string key,out bool found){
      object v;
      if(data!=null&&data.TryGetValue(key,out v)&&v!=null&&!(v is Dictionary<string,object>)){
        found=true;
        try{return Convert.ToBoolean(v);}catch(Exception){return false;}
      }
      found=false;
      return false;
    }
    internal static string ResolveLaneMode(string explicitLaneMode,bool? explicitIndicator,bool fallbackIndicatorValue){
      string norm=NormalizeLaneMode(explicitLaneMode);
      if(norm!="")return norm;
      if(explicitIndicator.HasValue)return explicitIndicator.Value?"foreground_desktop":"quiet_background";
      return fallbackIndicatorValue?"foreground_desktop":"quiet_background";
    }
    internal void SetLaneContext(Dictionary<string,object> command,bool activeForegroundIndicator){
      commandLaneMode=NormalizeLaneMode(TextValue(command,"laneMode"));
      bool found;
      bool ind=TryBoolValue(command,"indicator",out found);
      commandIndicator=found?(bool?)ind:null;
      fallbackIndicator=activeForegroundIndicator;
    }
    internal void SyncFallbackIndicator(bool activeForegroundIndicator){
      fallbackIndicator=activeForegroundIndicator;
      if(!laneModeExplicit&&commandLaneMode==""&&!commandIndicator.HasValue){
        string next=activeForegroundIndicator?"foreground_desktop":"quiet_background";
        if(next!=laneMode){laneMode=next;LayoutBody();Present();}
      }
    }
    internal static Rectangle LockZoneFor(int width, float dpiScale){
      float s=ClampLayoutScale(dpiScale);
      return new Rectangle(width-ScalePx(32,s),0,ScalePx(32,s),ScalePx(34,s));
    }
    internal static Rectangle CloseZoneFor(int width, float dpiScale){
      float s=ClampLayoutScale(dpiScale);
      return new Rectangle(width-ScalePx(60,s),0,ScalePx(28,s),ScalePx(34,s));
    }
    internal static Rectangle PauseZoneFor(int width, float dpiScale){
      float s=ClampLayoutScale(dpiScale);
      return new Rectangle(width-ScalePx(88,s),0,ScalePx(28,s),ScalePx(34,s));
    }
    internal static Rectangle LockedPauseZoneFor(int width, float dpiScale){
      float s=ClampLayoutScale(dpiScale);
      return new Rectangle(width-ScalePx(60,s),0,ScalePx(28,s),ScalePx(34,s));
    }
    internal static Rectangle HeaderTextRectFor(int width, float dpiScale, bool locked){
      float s=ClampLayoutScale(dpiScale);
      int left=ScalePx(12,s);
      int top=ScalePx(10,s);
      int height=ScalePx(24,s);
      int rightPad=ScalePx(8,s);
      int buttonLeft=locked?LockedPauseZoneFor(width,s).Left:PauseZoneFor(width,s).Left;
      int maxW=Math.Max(10,buttonLeft-rightPad-left);
      return new Rectangle(left,top,maxW,height);
    }
    Rectangle LockZone {get{return LockZoneFor(Width,scale);}}
    Rectangle CloseZone {get{return CloseZoneFor(Width,scale);}}
    Rectangle PauseZone {get{return Locked?LockedPauseZoneFor(Width,scale):PauseZoneFor(Width,scale);}}
    Rectangle HeaderTextRect {get{return HeaderTextRectFor(Width,scale,Locked);}}
    // The padlock in the top-right corner is the lock button; right beside it
    // sits a direct soft-pause target when locked. Resting the user's own
    // pointer on the padlock unlocks the window (400 ms), while resting on the
    // pause target (300 ms) or clicking once hovered triggers a non-destructive
    // soft pause without unlocking. DSH's own pointer moves never count.
    internal void TrackPointer(Native.Point cursor,bool userPointer){
      if(IsDisposed)return;
      var now=DateTime.UtcNow;var at=new Point(cursor.x-Left,cursor.y-Top);
      if(Locked){
        bool overLock=LockZone.Contains(at);
        bool overPause=CanLockedPause&&PauseZone.Contains(at);
        bool dirty=false;
        if(hoverBlocked){
          if(!overLock)hoverBlocked=false;
        } else if(userPointer&&overLock){
          if(hoverSince==DateTime.MinValue)hoverSince=now;
          float fraction=(float)Math.Min(1,(now-hoverSince).TotalMilliseconds/HoverUnlockMs);
          if(fraction>=1){hoverSince=awaySince=pauseHoverSince=DateTime.MinValue;hoverFraction=pauseHoverFraction=0;hoverUnlocked=true;ApplyLock(false);return;}
          if(fraction-hoverFraction>=.04f||hoverFraction==0){hoverFraction=Math.Max(.01f,fraction);dirty=true;}
        } else if(hoverSince!=DateTime.MinValue||hoverFraction>0){
          hoverSince=DateTime.MinValue;hoverFraction=0;dirty=true;
        }
        if(pauseHoverBlocked){
          if(!overPause)pauseHoverBlocked=false;
        } else if(userPointer&&overPause){
          if(pauseHoverSince==DateTime.MinValue)pauseHoverSince=now;
          if(standaloneControl){
            // Standalone stop button requires an explicit click (never accidental 300ms hover dwell).
            if(pauseHoverFraction!=1f){pauseHoverFraction=1f;dirty=true;}
          } else {
            float pFraction=(float)Math.Min(1,(now-pauseHoverSince).TotalMilliseconds/HoverPauseMs);
            if(pFraction>=1){pauseHoverSince=DateTime.MinValue;pauseHoverFraction=0;pauseHoverBlocked=true;RequestSoftPause();Present();return;}
            if(pFraction-pauseHoverFraction>=.04f||pauseHoverFraction==0){pauseHoverFraction=Math.Max(.01f,pFraction);dirty=true;}
          }
        } else if(pauseHoverSince!=DateTime.MinValue||pauseHoverFraction>0){
          pauseHoverSince=DateTime.MinValue;pauseHoverFraction=0;dirty=true;
        }
        if(dirty)Present();
      } else if(hoverUnlocked){
        var near=new Rectangle(-Px(8),-Px(8),Width+Px(16),Height+Px(16));
        if(near.Contains(at)||sizing||draggingThumb){awaySince=DateTime.MinValue;return;}
        if(awaySince==DateTime.MinValue)awaySince=now;
        else if((now-awaySince).TotalMilliseconds>=HoverRelockMs)SetLocked(true,false);
      }
    }
    internal bool TriggerLockedPauseClick(){
      if(IsDisposed||!Locked||HandoffActive||pauseHoverBlocked||headerFinished||!activeRun)return false;
      pauseHoverSince=DateTime.MinValue;pauseHoverFraction=0;pauseHoverBlocked=true;
      RequestSoftPause();
      Present();
      return true;
    }
    internal object HoverStatus(){var zone=LockZone;var cZone=CloseZone;var pZone=PauseZone;var lpZone=LockedPauseZoneFor(Width,scale);var hRect=HeaderTextRect;return new {unlocked=hoverUnlocked,preview=previewUnlocked,configuredLocked=configuredLocked,blocked=hoverBlocked,dwelling=hoverSince!=DateTime.MinValue,fraction=hoverFraction,pauseDwelling=pauseHoverSince!=DateTime.MinValue,pauseFraction=pauseHoverFraction,pauseBlocked=pauseHoverBlocked,headerFinished=headerFinished,activeRun=activeRun,standaloneControl=standaloneControl,actionableStop=CanPauseOrStop,lockedPauseActive=CanLockedPause,hoverPauseMs=HoverPauseMs,away=awaySince!=DateTime.MinValue,sizing=sizing,lockZone=new{x=zone.X,y=zone.Y,width=zone.Width,height=zone.Height},closeZone=new{x=cZone.X,y=cZone.Y,width=cZone.Width,height=cZone.Height},pauseZone=new{x=pZone.X,y=pZone.Y,width=pZone.Width,height=pZone.Height},lockedPauseZone=new{x=lpZone.X,y=lpZone.Y,width=lpZone.Width,height=lpZone.Height},headerRect=new{x=hRect.X,y=hRect.Y,width=hRect.Width,height=hRect.Height},pauseLabel=standaloneControl?Words.Get("progressStopLocalBtn","Stop this instance"):Words.Get("progressPauseBtn","||"),laneMode=laneMode,laneBadgeLabel=LaneBadgeLabel,laneBadgeInHeader=!badgeOnSecondRow,laneBadgeRect=new{x=lastBadgeRect.X,y=lastBadgeRect.Y,width=lastBadgeRect.Width,height=lastBadgeRect.Height},headerDrawn=lastDrawnHeader,lastSoftPauseInboxPath=lastSoftPauseInboxPath};}
    internal void RequestSoftPause(){lastSoftPauseInboxPath=softPauseAction!=null?(softPauseAction()??""):"";}
    internal void RequestClose(){closeRequested();}
    internal void EmitLayout(){
      var now=DateTime.UtcNow;string signature=Width+","+Height+","+Left+","+Top+",custom";
      emitted.RemoveAll(entry=>entry.Key==signature||(now-entry.Value).TotalSeconds>10);emitted.Add(new KeyValuePair<string,DateTime>(signature,now));
      changed(new Dictionary<string,object>{{"progressOverlayWidth",Width},{"progressOverlayHeight",Height},{"progressOverlayPosition","custom"},{"progressOverlayX",Left},{"progressOverlayY",Top},{"progressOverlayLocked",previewUnlocked||hoverUnlocked?configuredLocked:Locked}},baseline);
    }
    float MeasureBadgeWidth(Graphics g,string label,StringFormat format){
      int dotD=Math.Max(4,Px(5));
      float textW=g.MeasureString(label,badgeFont,int.MaxValue,format).Width;
      return (float)Math.Ceiling(textW)+dotD+Px(13);
    }
    string BaseHeaderText(){
      if(headerFinished)return header;
      if(headerStep==""&&headerStatusText=="")return header;
      return Words.Format("headerWorking",headerStep,headerStatusText);
    }
    void ComputeHeaderBadgePlan(Graphics g,StringFormat format,out bool inHeader,out float badgeW,out float textMaxW){
      string label=LaneBadgeLabel;
      badgeW=Math.Min(Math.Max(Px(36),Width-Px(24)),MeasureBadgeWidth(g,label,format));
      Rectangle hRect=HeaderTextRect;
      int gap=Px(5);
      string baseHeader=BaseHeaderText();
      float baseW=String.IsNullOrEmpty(baseHeader)?0f:g.MeasureString(baseHeader,titleFont,int.MaxValue,format).Width;
      if(baseW*.88f+gap+badgeW<=hRect.Width){
        inHeader=true;
        textMaxW=Math.Max(10f,hRect.Width-badgeW-gap);
      } else {
        inHeader=false;
        textMaxW=Math.Max(10f,hRect.Width);
      }
    }
    // The reading area holds whole lines only, so no line is ever cut in half
    // at its top or bottom edge. A locked window has no footer line.
    void LayoutBody(){
      if(bodyFont==null||badgeFont==null||titleFont==null)return;
      int lineHeight=LineHeight;
      lines.Clear();
      using(var image=new Bitmap(1,1))using(var g=Graphics.FromImage(image))using(var format=(StringFormat)StringFormat.GenericTypographic.Clone()){
        format.FormatFlags|=StringFormatFlags.MeasureTrailingSpaces;
        using(var hFmt=(StringFormat)StringFormat.GenericTypographic.Clone()){
          hFmt.FormatFlags|=StringFormatFlags.NoWrap|StringFormatFlags.MeasureTrailingSpaces;
          bool inHeader;float bw,tw;
          ComputeHeaderBadgePlan(g,hFmt,out inHeader,out bw,out tw);
          badgeOnSecondRow=!inHeader;
        }
        int top=Px((subheader.Length==0&&!badgeOnSecondRow)?39:60);
        int available=Math.Max(lineHeight,ClientSize.Height-top-(Locked?Px(8):Px(26)));
        viewport=new Rectangle(Px(12),top,Math.Max(24,ClientSize.Width-Px(36)),Math.Max(1,available/lineHeight)*lineHeight);
        int widest=Math.Max(8,(int)(viewport.Width/Math.Max(1f,bodyFont.Size*.2f)));
        foreach(string paragraph in bodyText.Replace("\r","").Split('\n')){
          bool heading=Array.IndexOf(headings,paragraph)>=0;Font font=heading?headingFont:bodyFont;
          if(paragraph.Length==0){lines.Add(new ReadingLine("",false));continue;}
          int at=0;while(at<paragraph.Length){
            int lo=1,hi=Math.Min(paragraph.Length-at,widest),best=1;
            while(lo<=hi){int mid=(lo+hi)/2;float width=g.MeasureString(paragraph.Substring(at,mid),font,Int32.MaxValue,format).Width;if(width<=viewport.Width){best=mid;lo=mid+1;}else hi=mid-1;}
            // Keep surrogate pairs and ordinary Latin words together when wrapping.
            if(at+best<paragraph.Length&&best>1&&Char.IsHighSurrogate(paragraph[at+best-1]))best--;
            if(at+best<paragraph.Length&&best>1&&"\uFF0C\u3002\uFF01\uFF1F\uFF1B\uFF1A\u3001\uFF09\u3011\u300B\u2026,.!?;:)".IndexOf(paragraph[at+best])>=0)best--;
            if(at+best<paragraph.Length&&Char.IsLetterOrDigit(paragraph[at+best])&&paragraph[at+best]<128){int space=paragraph.LastIndexOf(' ',at+best-1,best);if(space>at+best/2)best=space-at+1;}
            lines.Add(new ReadingLine(paragraph.Substring(at,best),heading));at+=best;
          }
        }
      }
      scrollY=followOutput?MaxScroll:Snap(Math.Min(scrollY,MaxScroll));LayoutScrollbar();
    }
    int Snap(int y){int lineHeight=Math.Max(1,LineHeight);return (int)Math.Round(y/(double)lineHeight)*lineHeight;}
    void LayoutScrollbar(){track=new Rectangle(Width-Px(16),viewport.Y,Px(6),viewport.Height);int height=Math.Min(track.Height,Math.Max(Px(26),(int)((long)track.Height*viewport.Height/Math.Max(1,TotalHeight))));thumb=new Rectangle(track.X,track.Y+(MaxScroll==0?0:(int)((long)(track.Height-height)*scrollY/MaxScroll)),track.Width,height);}
    void ScrollTo(int y){scrollY=Math.Max(0,Math.Min(MaxScroll,Snap(y)));followOutput=scrollY>=MaxScroll-2;LayoutScrollbar();Present();}
    protected override void OnResize(EventArgs e){base.OnResize(e);if(!handlingDpiChange){LayoutBody();LayoutHandoffButtons();Present();}}
    protected override void OnLocationChanged(EventArgs e){base.OnLocationChanged(e);if(IsHandleCreated&&!handlingDpiChange){RefreshDpi();Present();}}
    protected override void OnResizeEnd(EventArgs e){
      base.OnResizeEnd(e);
      if(clampPendingAfterSizeMove){
        clampPendingAfterSizeMove=false;
        Rectangle clamped=ClampToActiveWorkAreas(Bounds);
        if(Bounds!=clamped){Bounds=clamped;Present();}
      }
      if(!EffectiveLocked)EmitLayout();
    }
    void HandleWmDpiChanged(IntPtr wParam, IntPtr lParam) {
      if (handlingDpiChange || IsDisposed) return;
      handlingDpiChange = true;
      try {
        int dpi = (int)(wParam.ToInt64() & 0xffff);
        float oldScale = scale;
        float nextScale = dpi > 0 ? ClampLayoutScale(dpi / 96f) : oldScale;
        if (testScale > 0f && dpi <= 0) nextScale = ClampLayoutScale(testScale);
        Size nextMinSize = ScaledMinimumSize(nextScale);
        Rectangle target = Bounds;
        bool usedSuggested = false;
        if (lParam != IntPtr.Zero) {
          var suggested = (Native.Rect)Marshal.PtrToStructure(lParam, typeof(Native.Rect));
          Rectangle sb = suggested.Bounds;
          if (sb.Width > 0 && sb.Height > 0) {
            int w = Math.Max(nextMinSize.Width, Math.Min(MaximumSize.Width, sb.Width));
            int h = Math.Max(nextMinSize.Height, Math.Min(MaximumSize.Height, sb.Height));
            var nextRect = new Rectangle(sb.X, sb.Y, w, h);
            // Defer clamping while the user actively drags across a mixed-DPI seam
            // so Windows does not bounce the frame back to the source monitor.
            if (sizing) {
              target = nextRect;
              clampPendingAfterSizeMove = true;
            } else {
              target = ClampToActiveWorkAreas(nextRect);
            }
            usedSuggested = true;
          }
        }
        if (!usedSuggested && Math.Abs(nextScale - oldScale) > 0.01f) {
          float ratio = ClampLayoutScale(nextScale) / ClampLayoutScale(oldScale);
          int w = Math.Max(nextMinSize.Width, Math.Min(MaximumSize.Width, (int)Math.Round(Width * ratio)));
          int h = Math.Max(nextMinSize.Height, Math.Min(MaximumSize.Height, (int)Math.Round(Height * ratio)));
          var nextRect = new Rectangle(Left, Top, w, h);
          if (sizing) {
            target = nextRect;
            clampPendingAfterSizeMove = true;
          } else {
            target = ClampToActiveWorkAreas(nextRect);
          }
        }
        if (Math.Abs(nextScale - scale) > 0.01f) SetFonts(nextScale);
        else UpdateMinimumSize(nextScale);
        if (IsHandleCreated && Bounds != target) {
          Native.SetWindowPos(Handle, IntPtr.Zero, target.X, target.Y, target.Width, target.Height, 0x0004 | 0x0010 | 0x0200);
        }
        LayoutBody();
        LayoutHandoffButtons();
        Present();
      } finally {
        handlingDpiChange = false;
      }
    }
    int FindHandoffButton(int x,int y){
      for(int i=0;i<handoffButtons.Count;i++){if(handoffButtons[i].Bounds.Contains(x,y))return i;}
      return -1;
    }
    protected override void OnMouseDown(MouseEventArgs e){
      if(e.Button==MouseButtons.Left&&HandoffActive){
        int idx=FindHandoffButton(e.X,e.Y);
        if(idx>=0&&handoffAction!=null){
          var btn=handoffButtons[idx];
          handoffAction(handoff.HandoffId,handoff.Revision,btn.Op,handoff.SessionId);
        }
        return;
      }
      if(!Locked&&e.Button==MouseButtons.Left){if(LockZone.Contains(e.Location)){LockNow();return;}if(CloseZone.Contains(e.Location)){closeRequested();return;}if(PauseZone.Contains(e.Location)){if(!standaloneControl||CanPauseOrStop)RequestSoftPause();return;}if(e.X>=track.X-Px(6)&&e.Y>=track.Top&&e.Y<track.Bottom&&MaxScroll>0){if(thumb.Contains(e.Location)){draggingThumb=true;dragOffset=e.Y-thumb.Top;Capture=true;}else ScrollTo(scrollY+(e.Y<thumb.Top?-viewport.Height:viewport.Height));return;}}
      base.OnMouseDown(e);
    }
    protected override void OnMouseMove(MouseEventArgs e){
      if(HandoffActive){
        int next=FindHandoffButton(e.X,e.Y);
        if(next!=hoveredHandoffButton){hoveredHandoffButton=next;Present();}
        base.OnMouseMove(e);
        return;
      }
      bool nextPause=!Locked&&PauseZone.Contains(e.Location);
      if(nextPause!=hoveredPauseButton){hoveredPauseButton=nextPause;Present();}
      if(draggingThumb&&!Locked)ScrollTo((int)((long)(e.Y-dragOffset-track.Top)*MaxScroll/Math.Max(1,track.Height-thumb.Height)));
      base.OnMouseMove(e);
    }
    protected override void OnMouseLeave(EventArgs e){
      bool redraw=false;
      if(hoveredHandoffButton!=-1){hoveredHandoffButton=-1;redraw=true;}
      if(hoveredPauseButton){hoveredPauseButton=false;redraw=true;}
      if(redraw)Present();
      base.OnMouseLeave(e);
    }
    protected override void OnMouseUp(MouseEventArgs e){draggingThumb=false;Capture=false;base.OnMouseUp(e);}
    protected override void OnMouseCaptureChanged(EventArgs e){if(!Capture)draggingThumb=false;base.OnMouseCaptureChanged(e);}
    protected override void WndProc(ref Message m){
      if(m.Msg==0x21){m.Result=new IntPtr(3);return;}
      if(m.Msg==0x020a){if(!EffectiveLocked&&!HandoffActive)ScrollWheel((short)(m.WParam.ToInt64()>>16));m.Result=IntPtr.Zero;return;}
      if(m.Msg==0x02e0){HandleWmDpiChanged(m.WParam,m.LParam);m.Result=IntPtr.Zero;return;}
      if(m.Msg==0x0231)sizing=true;else if(m.Msg==0x0232){
        sizing=false;
        if(clampPendingAfterSizeMove){
          clampPendingAfterSizeMove=false;
          Rectangle clamped=ClampToActiveWorkAreas(Bounds);
          if(Bounds!=clamped){Bounds=clamped;Present();}
        }
      }
      if(m.Msg==0x84){
        if(EffectiveLocked){m.Result=new IntPtr(-1);return;}
        long value=m.LParam.ToInt64();int x=(short)(value&0xffff)-Left,y=(short)((value>>16)&0xffff)-Top;
        if(HandoffActive&&FindHandoffButton(x,y)>=0){m.Result=new IntPtr(1);return;}
        int edge=Px(6);
        if(!HandoffActive&&x>=PauseZone.Left&&y<Px(34)){m.Result=new IntPtr(1);return;}
        int hit=y<edge?(x<edge?13:x>=Width-edge?14:12):y>=Height-edge?(x<edge?16:x>=Width-edge?17:15):x<edge?10:x>=Width-edge?11:y<Px(35)?2:1;
        m.Result=new IntPtr(hit);return;
      }
      base.WndProc(ref m);
    }
    static List<Dictionary<string,object>> Items(Dictionary<string,object> data,string key){
      var items=new List<Dictionary<string,object>>();object value;
      if(data==null||!data.TryGetValue(key,out value)||value==null||value is string)return items;
      var list=value as System.Collections.IEnumerable;if(list==null)return items;
      foreach(object item in list){var entry=item as Dictionary<string,object>;if(entry!=null)items.Add(entry);}
      return items;
    }
    static bool Flag(Dictionary<string,object> data,string key){object v;if(data==null||!data.TryGetValue(key,out v)||v==null)return false;try{return Convert.ToBoolean(v);}catch(FormatException){return false;}}
    internal static long Whole(Dictionary<string,object> data,string key){object v;if(data==null||!data.TryGetValue(key,out v)||v==null)return 0;try{return Convert.ToInt64(v);}catch(FormatException){return 0;}catch(InvalidCastException){return 0;}catch(OverflowException){return 0;}}
    static string Shorten(string text,int limit){text=text.Trim();if(text.Length<=limit)return text;int keep=Math.Max(1,limit-1);int start=Math.Max(0,text.Length-keep);if(start<text.Length&&Char.IsLowSurrogate(text[start]))start++;return "\u2026"+text.Substring(start);}
    // DSH renders Markdown, so plain text shows the same words without the
    // marks; paragraphs follow each other without blank lines in a small window.
    static readonly System.Text.RegularExpressions.Regex RxCodeFence=new System.Text.RegularExpressions.Regex(@"(?m)^[ \t]*```[^\n]*\n?",System.Text.RegularExpressions.RegexOptions.Compiled);
    static readonly System.Text.RegularExpressions.Regex RxImage=new System.Text.RegularExpressions.Regex(@"!\[([^\]\n]*)\]\([^)\n]*\)",System.Text.RegularExpressions.RegexOptions.Compiled);
    static readonly System.Text.RegularExpressions.Regex RxLink=new System.Text.RegularExpressions.Regex(@"\[([^\]\n]+)\]\([^)\n]*\)",System.Text.RegularExpressions.RegexOptions.Compiled);
    static readonly System.Text.RegularExpressions.Regex RxBold=new System.Text.RegularExpressions.Regex(@"(\*\*|__)(?=\S)(.+?)(?<=\S)\1",System.Text.RegularExpressions.RegexOptions.Compiled);
    static readonly System.Text.RegularExpressions.Regex RxCode=new System.Text.RegularExpressions.Regex(@"`([^`\n]+)`",System.Text.RegularExpressions.RegexOptions.Compiled);
    static readonly System.Text.RegularExpressions.Regex RxHeading=new System.Text.RegularExpressions.Regex(@"(?m)^[ \t]{0,3}#{1,6}[ \t]+",System.Text.RegularExpressions.RegexOptions.Compiled);
    static readonly System.Text.RegularExpressions.Regex RxBullet=new System.Text.RegularExpressions.Regex(@"(?m)^([ \t]*)[-*+][ \t]+",System.Text.RegularExpressions.RegexOptions.Compiled);
    static readonly System.Text.RegularExpressions.Regex RxBlankLines=new System.Text.RegularExpressions.Regex(@"\n[ \t]*(?:\n[ \t]*)+",System.Text.RegularExpressions.RegexOptions.Compiled);
    static string Readable(string text){
      text=(text??"").Replace("\r","");
      text=RxCodeFence.Replace(text,"");
      text=RxImage.Replace(text,match=>match.Groups[1].Value.Trim()==""?Words.Get("image"):Words.Format("imageNamed",match.Groups[1].Value.Trim()));
      text=RxLink.Replace(text,"$1");
      text=RxBold.Replace(text,"$2");
      text=RxCode.Replace(text,"$1");
      text=RxHeading.Replace(text,"");
      text=RxBullet.Replace(text,"$1\u2022 ");
      text=RxBlankLines.Replace(text,"\n");
      return text.Trim();
    }
    // When a task ends with a reply longer than the window, show the reply from
    // its first line (the result) rather than its last; a reader who scrolled
    // away keeps their place. The reply heading is kept from the update that
    // wrote it, so a language switch cannot hide it.
    string replyHeading="";
    void RevealResult(bool finished){
      if(!finished){revealedResult=false;return;}
      if(revealedResult||!followOutput)return;
      int at=-1;for(int i=lines.Count-1;i>=0;i--)if(lines[i].heading&&lines[i].text==replyHeading){at=i;break;}
      if(at<0)return;
      revealedResult=true;
      if(TotalHeight-at*LineHeight>viewport.Height){scrollY=Math.Min(MaxScroll,at*LineHeight);followOutput=false;LayoutScrollbar();}
    }
    // One heading per model step ("Step 3 - Scroll the page"), then the text DSH
    // showed for that step. Older steps keep only their last lines; the current
    // step and the reply are shown in full.
    static string StepHeading(Dictionary<string,object> entry){
      var labels=new List<string>();
      foreach(var action in Items(entry,"actions")){string label=TextValue(action,"label");if(label!="")labels.Add(TextValue(action,"state")=="error"?Words.Format("actionError",label):label);}
      string step=TextValue(entry,"step");
      return labels.Count>0?Words.Format("stepActions",step,String.Join(Words.Get("listSeparator"),labels.ToArray())):Words.Format("stepHeading",step);
    }
    static string DoneHeaderKey(string step){long n;if(!long.TryParse(step,out n))return "headerDone";long a=Math.Abs(n),m10=a%10,m100=a%100;if(n==1)return "headerDoneOne";if(m10>=2&&m10<=4&&(m100<12||m100>14))return "headerDoneFew";return "headerDone";}
    internal void UpdateProgress(Dictionary<string,object> data){
      string dataLane=NormalizeLaneMode(TextValue(data,"laneMode"));
      bool foundDataInd;
      bool dataInd=TryBoolValue(data,"indicator",out foundDataInd);
      if(dataLane!=""){laneMode=dataLane;laneModeExplicit=true;}
      else if(commandLaneMode!=""){laneMode=commandLaneMode;laneModeExplicit=true;}
      else if(foundDataInd){laneMode=dataInd?"foreground_desktop":"quiet_background";laneModeExplicit=true;}
      else if(commandIndicator.HasValue){laneMode=commandIndicator.Value?"foreground_desktop":"quiet_background";laneModeExplicit=true;}
      else {laneMode=fallbackIndicator?"foreground_desktop":"quiet_background";laneModeExplicit=false;}
      string status=TextValue(data,"status");
      string step=TextValue(data,"step");if(step==""||step=="0")step="1";
      long started=Whole(data,"startedAt"),ended=Whole(data,"endedAt");
      bool finished=ended>0&&(status=="done"||status=="failed"||status=="stopped");
      string took=started>0&&ended>=started?Words.Format("took",Math.Max(1,(long)Math.Round((ended-started)/1000.0))):"";
      string brief=Readable(TextValue(data,"brief")).Replace("\r"," ").Replace("\n"," ").Trim();
      string statusText=Words.Get(status=="thinking"?"statusThinking":status=="acting"?"statusActing":status=="replying"?"statusReplying":status=="stopped"?"statusStopped":"statusWorking");
      headerFinished=finished;
      if(finished){pauseHoverSince=DateTime.MinValue;pauseHoverFraction=0;pauseHoverBlocked=false;}
      headerStep=step;
      headerBrief=finished?"":brief;
      headerStatusText=statusText;
      if(finished)header=status=="done"?Words.Format(DoneHeaderKey(step),step,took):Words.Format(status=="failed"?"headerFailed":"headerStopped",step);
      else if(brief!="")header=Words.Format("headerWorkingBrief",step,brief,statusText);
      else header=Words.Format("headerWorking",step,statusText);
      // The plugin names each action; a bare tool name stands in for one it did not name.
      string action=TextValue(data,"action");if(action=="")action=TextValue(data,"tool");
      subheader=(finished||(brief!=""&&action==brief))?"":action;
      replyHeading=Words.Get("replyHeading");
      var steps=Items(data,"steps");var text=new List<string>();var heads=new List<string>();
      Action<string> head=delegate(string value){text.Add(value);heads.Add(value);};
      if(TextValue(data,"displayMode")=="summary"){
        // Summary mode: the AI summaries in order, newest last. Until the first
        // one arrives (or when the model is unavailable) the step names stand in.
        var summaries=Items(data,"summaries");string latest="";
        foreach(var item in summaries){string value=Readable(TextValue(item,"text"));if(value==""||value==latest)continue;head(Flag(item,"final")?Words.Get("summaryResult"):Words.Format("summaryStep",TextValue(item,"step")));text.Add(value);latest=value;}
        bool finalSummary=summaries.Count>0&&Flag(summaries[summaries.Count-1],"final");
        if(latest==""){
          foreach(var entry in steps)head(StepHeading(entry));
          string summaryStatus=TextValue(data,"summaryStatus");
          text.Add(Words.Get(summaryStatus=="unavailable"?"summaryUnavailable":finished?"summarizingResult":"summarizing"));
        }
        string reply=Readable(steps.Count>0?TextValue(steps[steps.Count-1],"reply"):TextValue(data,"reply"));
        if(finished&&!finalSummary&&reply!=""&&TextValue(data,"summaryStatus")!="working"){head(replyHeading);text.Add(reply);}
      } else if(steps.Count>0){
        int shown=Math.Max(0,steps.Count-12);
        for(int i=shown;i<steps.Count;i++){
          var entry=steps[i];bool current=i==steps.Count-1;head(StepHeading(entry));
          string reasoning=Readable(TextValue(entry,"reasoning")),reply=Readable(TextValue(entry,"reply"));
          if(reasoning!="")text.Add(current?reasoning:Shorten(reasoning,240));
          if(reply!=""){head(replyHeading);text.Add(reply);}
        }
      } else {
        string reasoning=Readable(TextValue(data,"reasoning")),reply=Readable(TextValue(data,"reply"));
        if(reasoning!=""){head(Words.Get("thinkingHeading"));text.Add(reasoning);}
        if(reply!=""){head(replyHeading);text.Add(reply);}
      }
      bodyText=text.Count>0?String.Join("\n",text.ToArray()):Words.Get("waiting");headings=heads.ToArray();
      Content=header+"\n"+subheader+"\n\n"+bodyText;LayoutBody();RevealResult(finished);Present();
    }
    // A dark halo under light text keeps it readable when a bright page shows
    // through the translucent background.
    static void Shadowed(Graphics g,string text,Font font,Brush brush,Brush shadow,RectangleF where,StringFormat format,float offset){
      g.DrawString(text,font,shadow,new RectangleF(where.X+offset,where.Y+offset,where.Width,where.Height),format);g.DrawString(text,font,brush,where,format);
    }
    // The lock button stays in the top-right corner: a closed padlock while
    // the mouse passes through (a ring fills while the pointer rests on it),
    // an open one (click to lock) with Close beside it while unlocked.
    void DrawButtons(Graphics g,Pen closePen){
      float cx=Width-scale*19,cy=scale*18,r=scale*12;var disc=new RectangleF(cx-r,cy-r,2*r,2*r);
      using(var brush=new SolidBrush(Color.FromArgb(Locked?(hoverFraction>0?76:34):52,220,229,242)))g.FillEllipse(brush,disc);
      if(Locked&&hoverFraction>0)using(var ring=new Pen(Color.FromArgb(245,122,180,255),Math.Max(1.5f,scale*2))){g.DrawArc(ring,disc.X+scale,disc.Y+scale,disc.Width-2*scale,disc.Height-2*scale,-90,360*hoverFraction);}
      Color ink=Locked?Color.FromArgb(220,196,208,224):Color.FromArgb(245,238,242,248);
      float lift=Locked?0:scale*3;
      using(var pen=new Pen(ink,Math.Max(1f,scale*1.3f)))using(var fill=new SolidBrush(ink)){
        g.DrawArc(pen,cx-scale*3.5f,cy-scale*7-lift,scale*7,scale*9,180,180);
        if(lift>0)g.DrawLine(pen,cx-scale*3.5f,cy-scale*2.5f-lift,cx-scale*3.5f,cy-scale*2);
        using(var body=Frame.Rounded(new RectangleF(cx-scale*5.5f,cy-scale*2,scale*11,scale*8),Math.Max(1,scale*1.5f)))g.FillPath(fill,body);
      }
      if(Locked){
        if(!headerFinished&&activeRun){
          float px=Width-scale*46,py=scale*18,pr=scale*11;
          var pDisc=new RectangleF(px-pr,py-pr,2*pr,2*pr);
          using(var pBg=new SolidBrush(Color.FromArgb(pauseHoverFraction>0?88:34,standaloneControl?240:220,standaloneControl?118:229,standaloneControl?118:242)))g.FillEllipse(pBg,pDisc);
          if(pauseHoverFraction>0)using(var pRing=new Pen(standaloneControl?Color.FromArgb(245,244,122,122):Color.FromArgb(245,245,188,88),Math.Max(1.5f,scale*2))){g.DrawArc(pRing,pDisc.X+scale,pDisc.Y+scale,pDisc.Width-2*scale,pDisc.Height-2*scale,-90,360*pauseHoverFraction);}
          if(standaloneControl){
            float sq=scale*7.8f;
            Color sInkColor=pauseHoverFraction>0?Color.FromArgb(255,255,222,222):Color.FromArgb(230,248,176,176);
            using(var sInk=new SolidBrush(sInkColor))g.FillRectangle(sInk,px-sq/2f,py-sq/2f,sq,sq);
          } else {
            float barW=Math.Max(1.8f,scale*2.2f),barH=scale*9f,barGap=scale*1.9f;
            Color pInkColor=pauseHoverFraction>0?Color.FromArgb(255,255,232,176):Color.FromArgb(220,196,208,224);
            using(var pInk=new SolidBrush(pInkColor)){
              g.FillRectangle(pInk,px-barGap-barW,py-barH/2f,barW,barH);
              g.FillRectangle(pInk,px+barGap,py-barH/2f,barW,barH);
            }
          }
        }
      } else {
        float x=Width-scale*46,y=scale*17.5f,d=scale*4.5f;g.DrawLine(closePen,x-d,y-d,x+d,y+d);g.DrawLine(closePen,x-d,y+d,x+d,y-d);
        if(!standaloneControl||(!headerFinished&&activeRun)){
          float px=Width-scale*74,py=scale*17.5f,pr=scale*11;
          var pDisc=new RectangleF(px-pr,py-pr,2*pr,2*pr);
          using(var pBg=new SolidBrush(Color.FromArgb(hoveredPauseButton?88:42,standaloneControl?240:220,standaloneControl?118:229,standaloneControl?118:242)))g.FillEllipse(pBg,pDisc);
          if(standaloneControl){
            float sq=scale*8.2f;
            using(var sInk=new SolidBrush(Color.FromArgb(250,255,212,212)))g.FillRectangle(sInk,px-sq/2f,py-sq/2f,sq,sq);
          } else {
            float barW=Math.Max(1.8f,scale*2.4f),barH=scale*9.5f,barGap=scale*2.0f;
            using(var pInk=new SolidBrush(Color.FromArgb(245,238,242,248))){
              g.FillRectangle(pInk,px-barGap-barW,py-barH/2f,barW,barH);
              g.FillRectangle(pInk,px+barGap,py-barH/2f,barW,barH);
            }
          }
        }
      }
    }
    float HandoffScale {
      get {
        float fitW = ClientSize.Width / 340f;
        float fitH = ClientSize.Height / 220f;
        return Math.Max(.72f, Math.Min(scale, Math.Min(fitW, fitH)));
      }
    }
    int HPx(float n) { return (int)Math.Round(n * HandoffScale); }
    void LayoutHandoffButtons(){
      handoffButtons.Clear();
      if(!HandoffActive)return;
      if(handoff.State=="resuming_verify"){
        handoffButtons.Add(new HandoffButton("stop",Words.Get("handoffStopBtn","Stop task"),"danger"));
      } else {
        handoffButtons.Add(new HandoffButton("focus",Words.Get("handoffFocusBtn","Focus window"),"secondary"));
        if(handoff.AllowApproveOnce){
          handoffButtons.Add(new HandoffButton("approve_once",Words.Get("handoffApproveOnceBtn","Approve once"),"approve"));
        }
        handoffButtons.Add(new HandoffButton("complete",Words.Get("handoffCompleteBtn","Done, continue"),"primary"));
        handoffButtons.Add(new HandoffButton("stop",Words.Get("handoffStopBtn","Stop task"),"danger"));
      }
      float hs=HandoffScale;
      int padX=HPx(12),padBottom=HPx(10),gap=HPx(6);
      int innerW=Math.Max(HPx(120),ClientSize.Width-2*padX);
      int btnH=HPx(28),count=handoffButtons.Count;
      bool singleRow=count==1;
      int[] measured=new int[count];
      using(var btnFont=new Font("Microsoft YaHei UI",12f*hs,FontStyle.Bold,GraphicsUnit.Pixel))
      using(var probe=new Bitmap(1,1))using(var g=Graphics.FromImage(probe))using(var fmt=(StringFormat)StringFormat.GenericTypographic.Clone()){
        fmt.FormatFlags|=StringFormatFlags.NoWrap|StringFormatFlags.MeasureTrailingSpaces;
        int totalNeed=gap*Math.Max(0,count-1);
        for(int i=0;i<count;i++){
          int w=(int)Math.Ceiling(g.MeasureString(handoffButtons[i].Label,btnFont,2000,fmt).Width)+HPx(16);
          measured[i]=Math.Max(HPx(54),w);
          totalNeed+=measured[i];
        }
        if(count<=3&&totalNeed<=innerW)singleRow=true;
      }
      if(singleRow){
        int y=Math.Max(HPx(40),ClientSize.Height-padBottom-btnH);
        if(count==1){
          int w=Math.Min(innerW,Math.Max(HPx(110),measured[0]));
          handoffButtons[0].Bounds=new Rectangle(padX+(innerW-w)/2,y,w,btnH);
        } else {
          int sumNeed=0;for(int i=0;i<count;i++)sumNeed+=measured[i];
          int avail=Math.Max(count*HPx(40),innerW-gap*(count-1));
          int x=padX;
          for(int i=0;i<count;i++){
            int w=(i==count-1)?(padX+innerW-x):Math.Max(HPx(44),(int)Math.Round((double)avail*measured[i]/Math.Max(1,sumNeed)));
            handoffButtons[i].Bounds=new Rectangle(x,y,Math.Max(HPx(36),w),btnH);
            x+=w+gap;
          }
        }
      } else {
        btnH=HPx(26);
        int row2Y=Math.Max(HPx(68),ClientSize.Height-padBottom-btnH);
        int row1Y=Math.Max(HPx(38),row2Y-gap-btnH);
        int topCount=(count+1)/2,botCount=count-topCount;
        int topW=Math.Max(HPx(44),(innerW-gap*Math.Max(0,topCount-1))/Math.Max(1,topCount));
        for(int i=0;i<topCount;i++){
          int x=padX+i*(topW+gap);
          int w=(i==topCount-1)?(padX+innerW-x):topW;
          handoffButtons[i].Bounds=new Rectangle(x,row1Y,Math.Max(HPx(36),w),btnH);
        }
        int botW=Math.Max(HPx(44),(innerW-gap*Math.Max(0,botCount-1))/Math.Max(1,botCount));
        for(int i=0;i<botCount;i++){
          int x=padX+i*(botW+gap);
          int w=(i==botCount-1)?(padX+innerW-x):botW;
          handoffButtons[topCount+i].Bounds=new Rectangle(x,row2Y,Math.Max(HPx(36),w),btnH);
        }
      }
    }
    void DrawHandoffSurface(Graphics g){
      float hs=HandoffScale;
      int bgAlpha=(int)Math.Round(Math.Max(BackgroundOpacity,.9)*255);
      Color borderColor=handoff.RiskLevel=="high"?Color.FromArgb(225,232,93,93):handoff.RiskLevel=="low"?Color.FromArgb(210,102,152,245):Color.FromArgb(220,240,173,78);
      using(var shape=Frame.Rounded(new RectangleF(.5f,.5f,Width-1,Height-1),HPx(8)))using(var bg=new SolidBrush(Color.FromArgb(bgAlpha,22,26,36)))using(var border=new Pen(borderColor,Math.Max(1f,hs*1.2f))){g.FillPath(bg,shape);g.DrawPath(border,shape);}
      int padX=HPx(12),innerW=Math.Max(HPx(80),Width-2*padX);
      float halo=Math.Max(1f,hs*.75f);
      int buttonsTop=Height-HPx(10);
      for(int i=0;i<handoffButtons.Count;i++){if(handoffButtons[i].Bounds.Top<buttonsTop)buttonsTop=handoffButtons[i].Bounds.Top;}
      using(var hTitleFont=new Font("Microsoft YaHei UI",13.5f*hs,FontStyle.Bold,GraphicsUnit.Pixel))
      using(var hHeadFont=new Font("Microsoft YaHei UI",13f*hs,FontStyle.Bold,GraphicsUnit.Pixel))
      using(var hBodyFont=new Font("Microsoft YaHei UI",11.5f*hs,FontStyle.Regular,GraphicsUnit.Pixel))
      using(var hBadgeFont=new Font("Microsoft YaHei UI",10.5f*hs,FontStyle.Bold,GraphicsUnit.Pixel))
      using(var hBtnFont=new Font("Microsoft YaHei UI",12f*hs,FontStyle.Bold,GraphicsUnit.Pixel))
      using(var fg=new SolidBrush(Color.FromArgb(255,246,247,250)))
      using(var muted=new SolidBrush(Color.FromArgb(240,192,205,224)))
      using(var shadow=new SolidBrush(Color.FromArgb(150,0,0,0)))
      using(var singleLine=(StringFormat)StringFormat.GenericTypographic.Clone())
      using(var wrapped=(StringFormat)StringFormat.GenericTypographic.Clone()){
        singleLine.FormatFlags|=StringFormatFlags.NoWrap|StringFormatFlags.MeasureTrailingSpaces;
        singleLine.Trimming=StringTrimming.EllipsisCharacter;
        wrapped.Trimming=StringTrimming.EllipsisCharacter;

        // Top row: status dot + localized title (left) + optional domain pill (right)
        int dotD=HPx(8);
        using(var dotBrush=new SolidBrush(borderColor))g.FillEllipse(dotBrush,padX,HPx(14),dotD,dotD);
        string topTitle=handoff.State=="paused_by_user"?Words.Get("handoffPausedTitle","Task paused"):Words.Get("handoffTitle","Your turn");
        float domainW=0;
        bool domainInHeader=false;
        if(!String.IsNullOrEmpty(handoff.Domain)){
          float titleNeed=g.MeasureString(topTitle,hTitleFont,innerW,singleLine).Width+dotD+HPx(14);
          float maxDomain=Math.Max(0,innerW-titleNeed-HPx(6));
          if(maxDomain>=HPx(76)){
            float rawDomainW=g.MeasureString(handoff.Domain,hBadgeFont,(int)Math.Ceiling(maxDomain),singleLine).Width+HPx(14);
            domainW=Math.Min(maxDomain,Math.Max(HPx(64),rawDomainW));
            domainInHeader=true;
            var pillRect=new RectangleF(padX+innerW-domainW,HPx(9),domainW,HPx(19));
            using(var path=Frame.Rounded(pillRect,HPx(4)))using(var fill=new SolidBrush(Color.FromArgb(72,77,107,254)))using(var pen=new Pen(Color.FromArgb(150,132,165,255),1)){g.FillPath(fill,path);g.DrawPath(pen,path);}
            using(var domainInk=new SolidBrush(Color.FromArgb(255,222,232,255))){
              var dfmt=(StringFormat)singleLine.Clone();
              try{dfmt.LineAlignment=StringAlignment.Center;g.DrawString(handoff.Domain,hBadgeFont,domainInk,new RectangleF(pillRect.X+HPx(6),pillRect.Y,Math.Max(10,pillRect.Width-HPx(12)),pillRect.Height),dfmt);}
              finally{dfmt.Dispose();}
            }
          }
        }
        float titleMaxW=Math.Max(20,innerW-dotD-HPx(7)-(domainInHeader?domainW+HPx(6):0));
        Shadowed(g,topTitle,hTitleFont,fg,shadow,new RectangleF(padX+dotD+HPx(7),HPx(9),titleMaxW,HPx(22)),singleLine,halo);

        int y=HPx(34);
        int contentBottom=Math.Max(y+HPx(14),buttonsTop-HPx(7));

        // Privacy curtain banner (wraps to 2 lines if needed so full message stays legible)
        if(handoff.PrivacyCurtain&&y+HPx(20)<=contentBottom){
          string privacyText=Words.Get("handoffPrivacyBanner","Privacy protection active: screenshots and page reads are paused");
          int textInnerW=Math.Max(20,innerW-HPx(14));
          int measuredH=(int)Math.Ceiling(g.MeasureString(privacyText,hBadgeFont,textInnerW,wrapped).Height);
          int bannerH=Math.Min(contentBottom-y,Math.Max(HPx(20),Math.Min(HPx(34),measuredH+HPx(6))));
          var bannerRect=new RectangleF(padX,y,innerW,bannerH);
          using(var path=Frame.Rounded(bannerRect,HPx(5)))using(var fill=new SolidBrush(Color.FromArgb(52,245,178,72)))using(var pen=new Pen(Color.FromArgb(150,245,178,72),1)){g.FillPath(fill,path);g.DrawPath(pen,path);}
          using(var bannerInk=new SolidBrush(Color.FromArgb(255,254,236,195))){
            var textRect=new RectangleF(bannerRect.X+HPx(7),bannerRect.Y+HPx(3),textInnerW,Math.Max(HPx(12),bannerRect.Height-HPx(4)));
            g.DrawString(privacyText,hBadgeFont,bannerInk,textRect,wrapped);
          }
          y+=bannerH+HPx(6);
        }

        // Fallback domain pill on its own row if header was too narrow
        if(!domainInHeader&&!String.IsNullOrEmpty(handoff.Domain)&&y+HPx(18)<=contentBottom){
          int pillH=HPx(18);
          float measuredW=g.MeasureString(handoff.Domain,hBadgeFont,innerW,singleLine).Width+HPx(12);
          float pillW=Math.Min(innerW,Math.Max(HPx(54),measuredW));
          var pillRect=new RectangleF(padX,y,pillW,pillH);
          using(var path=Frame.Rounded(pillRect,HPx(4)))using(var fill=new SolidBrush(Color.FromArgb(72,77,107,254)))using(var pen=new Pen(Color.FromArgb(150,132,165,255),1)){g.FillPath(fill,path);g.DrawPath(pen,path);}
          using(var domainInk=new SolidBrush(Color.FromArgb(255,222,232,255))){
            g.DrawString(handoff.Domain,hBadgeFont,domainInk,new RectangleF(pillRect.X+HPx(6),pillRect.Y+HPx(2),Math.Max(10,pillRect.Width-HPx(12)),pillRect.Height-HPx(3)),singleLine);
          }
          y+=pillH+HPx(5);
        }

        // Headline + brief instruction
        if(y<contentBottom){
          string infoHeadline=handoff.Headline;
          if(!String.IsNullOrEmpty(infoHeadline)&&infoHeadline!=topTitle){
            int used=(int)Math.Ceiling(g.MeasureString(infoHeadline,hHeadFont,innerW,wrapped).Height);
            int headH=Math.Min(contentBottom-y,Math.Min(HPx(36),Math.Max(HPx(16),used+HPx(2))));
            g.DrawString(infoHeadline,hHeadFont,shadow,new RectangleF(padX+halo,y+halo,innerW,headH),wrapped);
            g.DrawString(infoHeadline,hHeadFont,fg,new RectangleF(padX,y,innerW,headH),wrapped);
            y+=headH+HPx(3);
          }
          if(!String.IsNullOrEmpty(handoff.Instruction)&&y+HPx(12)<=contentBottom){
            var instRect=new RectangleF(padX,y,innerW,contentBottom-y);
            g.DrawString(handoff.Instruction,hBodyFont,muted,instRect,wrapped);
          }
        }

        // Interactive action buttons
        using(var btnFmt=(StringFormat)StringFormat.GenericTypographic.Clone()){
          btnFmt.Alignment=StringAlignment.Center;
          btnFmt.LineAlignment=StringAlignment.Center;
          btnFmt.FormatFlags|=StringFormatFlags.NoWrap;
          btnFmt.Trimming=StringTrimming.EllipsisCharacter;
          for(int i=0;i<handoffButtons.Count;i++){
            var btn=handoffButtons[i];
            bool hovered=i==hoveredHandoffButton;
            Color fillColor,outlineColor,textColor;
            if(btn.Kind=="primary"){
              fillColor=Color.FromArgb(hovered?255:235,34,154,104);
              outlineColor=Color.FromArgb(230,82,206,152);
              textColor=Color.White;
            } else if(btn.Kind=="approve"){
              fillColor=Color.FromArgb(hovered?255:235,77,107,254);
              outlineColor=Color.FromArgb(230,134,162,255);
              textColor=Color.White;
            } else if(btn.Kind=="danger"){
              fillColor=Color.FromArgb(hovered?250:215,196,54,54);
              outlineColor=Color.FromArgb(230,242,118,118);
              textColor=Color.White;
            } else {
              fillColor=Color.FromArgb(hovered?130:82,130,152,192);
              outlineColor=Color.FromArgb(180,168,190,226);
              textColor=Color.FromArgb(255,242,246,252);
            }
            var rect=new RectangleF(btn.Bounds.X+.5f,btn.Bounds.Y+.5f,Math.Max(1,btn.Bounds.Width-1),Math.Max(1,btn.Bounds.Height-1));
            using(var path=Frame.Rounded(rect,HPx(6)))using(var fill=new SolidBrush(fillColor))using(var outline=new Pen(outlineColor,1))using(var ink=new SolidBrush(textColor)){
              g.FillPath(fill,path);
              g.DrawPath(outline,path);
              g.DrawString(btn.Label,hBtnFont,ink,new RectangleF(rect.X+HPx(4),rect.Y,Math.Max(4,rect.Width-HPx(8)),rect.Height),btnFmt);
            }
          }
        }
      }
    }
    internal object HandoffStatus(){
      var btns=new List<object>();
      for(int i=0;i<handoffButtons.Count;i++){
        var b=handoffButtons[i];
        btns.Add(new {op=b.Op,label=b.Label,kind=b.Kind,x=b.Bounds.X,y=b.Bounds.Y,width=b.Bounds.Width,height=b.Bounds.Height});
      }
      return new {
        active=HandoffActive,
        handoffId=handoff.HandoffId,
        revision=handoff.Revision,
        state=handoff.State,
        headline=handoff.Headline,
        instruction=handoff.Instruction,
        domain=handoff.Domain,
        privacyCurtain=handoff.PrivacyCurtain,
        riskLevel=handoff.RiskLevel,
        allowApproveOnce=handoff.AllowApproveOnce,
        buttons=btns.ToArray()
      };
    }
    internal object TestHandoffClick(string op,int x,int y){
      if(!HandoffActive)throw new InvalidOperationException("Handoff is not active");
      HandoffButton target=null;
      if(!String.IsNullOrEmpty(op)){
        for(int i=0;i<handoffButtons.Count;i++){if(handoffButtons[i].Op==op){target=handoffButtons[i];break;}}
        if(target==null)throw new InvalidOperationException("Handoff button not found: "+op);
        x=target.Bounds.X+target.Bounds.Width/2;
        y=target.Bounds.Y+target.Bounds.Height/2;
      } else {
        int idx=FindHandoffButton(x,y);
        if(idx>=0)target=handoffButtons[idx];
      }
      int hit=TestHitAt(x,y);
      int ma=Native.SendMessage(Handle,0x0021,IntPtr.Zero,new IntPtr((0x0201<<16)|(hit&0xffff))).ToInt32();
      IntPtr lParam=new IntPtr(((y&0xffff)<<16)|(x&0xffff));
      Native.SendMessage(Handle,0x0201,new IntPtr(1),lParam);
      Native.SendMessage(Handle,0x0202,IntPtr.Zero,lParam);
      return new {x=x,y=y,hit=hit,mouseActivate=ma,op=target!=null?target.Op:"",label=target!=null?target.Label:""};
    }
    string FitHeaderText(Graphics g,float maxWidth,StringFormat format){
      if(headerFinished||headerBrief=="")return header;
      if(g.MeasureString(header,titleFont,int.MaxValue,format).Width<=maxWidth)return header;
      int lo=1,hi=headerBrief.Length,best=0;
      while(lo<=hi){
        int mid=(lo+hi)/2;
        int cut=mid;
        if(cut>0&&cut<headerBrief.Length&&Char.IsHighSurrogate(headerBrief[cut-1]))cut--;
        if(cut<=0){lo=mid+1;continue;}
        string part=headerBrief.Substring(0,cut).TrimEnd();
        if(part.Length==0){lo=mid+1;continue;}
        string candidate=Words.Format("headerWorkingBrief",headerStep,part+"\u2026",headerStatusText);
        if(g.MeasureString(candidate,titleFont,int.MaxValue,format).Width<=maxWidth){best=cut;lo=mid+1;}
        else hi=mid-1;
      }
      if(best>0){
        string part=headerBrief.Substring(0,best).TrimEnd();
        if(part.Length>0)return Words.Format("headerWorkingBrief",headerStep,part+"\u2026",headerStatusText);
      }
      return Words.Format("headerWorking",headerStep,headerStatusText);
    }
    void DrawLaneBadge(Graphics g,RectangleF rect,string label,StringFormat format){
      bool fgLane=IsForegroundLane;
      Color fillColor=fgLane?Color.FromArgb(56,240,158,42):Color.FromArgb(44,24,178,170);
      Color borderColor=fgLane?Color.FromArgb(175,248,184,72):Color.FromArgb(155,68,212,202);
      Color dotColor=fgLane?Color.FromArgb(250,255,198,84):Color.FromArgb(245,76,226,214);
      Color inkColor=fgLane?Color.FromArgb(255,255,230,168):Color.FromArgb(255,176,246,238);
      float radius=rect.Height/2f;
      using(var path=Frame.Rounded(rect,radius))
      using(var fill=new SolidBrush(fillColor))
      using(var border=new Pen(borderColor,Math.Max(1f,scale*.9f)))
      using(var dotBrush=new SolidBrush(dotColor))
      using(var ink=new SolidBrush(inkColor))
      using(var bfmt=(StringFormat)format.Clone()){
        bfmt.LineAlignment=StringAlignment.Center;
        g.FillPath(fill,path);
        g.DrawPath(border,path);
        float dotD=Math.Max(4f,scale*5f);
        float dotX=rect.X+scale*5f;
        float dotY=rect.Y+(rect.Height-dotD)/2f;
        g.FillEllipse(dotBrush,dotX,dotY,dotD,dotD);
        float textX=dotX+dotD+scale*3f;
        float textW=Math.Max(4f,rect.Right-textX-scale*3f);
        g.DrawString(label,badgeFont,ink,new RectangleF(textX,rect.Y,textW,rect.Height),bfmt);
      }
    }
    Bitmap DrawSurface(){
      var image=new Bitmap(Math.Max(1,Width),Math.Max(1,Height),PixelFormat.Format32bppPArgb);
      try {
        using(var g=Graphics.FromImage(image)){
          g.Clear(Color.Transparent);g.SmoothingMode=SmoothingMode.AntiAlias;g.TextRenderingHint=TextRenderingHint.AntiAliasGridFit;
          if(HandoffActive){DrawHandoffSurface(g);return image;}
          using(var shape=Frame.Rounded(new RectangleF(.5f,.5f,Width-1,Height-1),Px(8)))using(var bg=new SolidBrush(Color.FromArgb((int)Math.Round(BackgroundOpacity*255),25,29,38)))using(var border=new Pen(Color.FromArgb(140,117,161,218),1)){g.FillPath(bg,shape);g.DrawPath(border,shape);}
          using(var fg=new SolidBrush(Color.FromArgb(255,246,247,250)))using(var muted=new SolidBrush(Color.FromArgb(245,185,198,216)))using(var shadow=new SolidBrush(Color.FromArgb(150,0,0,0)))using(var pen=new Pen(Color.FromArgb(235,203,216,232),Px(1.3f)))using(var format=(StringFormat)StringFormat.GenericTypographic.Clone()){
            format.FormatFlags|=StringFormatFlags.NoWrap|StringFormatFlags.MeasureTrailingSpaces;format.Trimming=StringTrimming.EllipsisCharacter;
            float halo=Math.Max(1f,scale*.75f);
            Rectangle headerRect=HeaderTextRect;
            bool badgeInHeader;float badgeW,textMaxW;
            ComputeHeaderBadgePlan(g,format,out badgeInHeader,out badgeW,out textMaxW);
            string drawnHeader=FitHeaderText(g,textMaxW,format);
            lastDrawnHeader=drawnHeader;
            Font activeTitleFont=titleFont;
            Font fittedTitleFont=null;
            try {
              float drawnW=String.IsNullOrEmpty(drawnHeader)?0f:g.MeasureString(drawnHeader,titleFont,int.MaxValue,format).Width;
              if(drawnW>textMaxW&&textMaxW>10f){
                float minPx=9.0f*scale;
                float shrunk=Math.Max(minPx,(float)Math.Floor(titleFont.Size*(textMaxW/drawnW)*2f)/2f);
                for(int step=0;step<5&&shrunk<titleFont.Size-.1f;step++){
                  Font candidate=new Font("Microsoft YaHei UI",shrunk,FontStyle.Bold,GraphicsUnit.Pixel);
                  if(fittedTitleFont!=null)fittedTitleFont.Dispose();
                  fittedTitleFont=candidate;
                  activeTitleFont=fittedTitleFont;
                  if(g.MeasureString(drawnHeader,activeTitleFont,int.MaxValue,format).Width<=textMaxW||shrunk<=minPx)break;
                  shrunk=Math.Max(minPx,shrunk-.5f*scale);
                }
              }
              float titleY=headerRect.Y+Math.Max(0f,(titleFont.GetHeight()-activeTitleFont.GetHeight())*.5f);
              Shadowed(g,drawnHeader,activeTitleFont,fg,shadow,new RectangleF(headerRect.X,titleY,textMaxW,headerRect.Height),format,halo);
            } finally {
              if(fittedTitleFont!=null)fittedTitleFont.Dispose();
            }
            string badgeLabel=LaneBadgeLabel;
            RectangleF badgeRect=badgeInHeader
              ?new RectangleF(headerRect.Right-badgeW,Px(9),badgeW,Px(18))
              :new RectangleF(Px(12),Px(35),badgeW,Px(18));
            lastBadgeRect=Rectangle.Round(badgeRect);
            DrawLaneBadge(g,badgeRect,badgeLabel,format);
            DrawButtons(g,pen);
            if(subheader!=""){
              if(badgeInHeader){
                Shadowed(g,subheader,footerFont,muted,shadow,new RectangleF(Px(12),Px(36),Math.Max(10,Width-Px(24)),Px(21)),format,halo);
              } else {
                float sx=badgeRect.Right+Px(6);
                float sw=Width-Px(12)-sx;
                if(sw>Px(24))Shadowed(g,subheader,footerFont,muted,shadow,new RectangleF(sx,Px(36),sw,Px(21)),format,halo);
              }
            }
            var clip=g.Save();g.SetClip(viewport);int first=scrollY/LineHeight,last=Math.Min(lines.Count,(scrollY+viewport.Height)/LineHeight+1);
            for(int i=first;i<last;i++){var line=lines[i];Font font=line.heading?headingFont:bodyFont;Brush brush=line.heading?muted:fg;float x=viewport.X,y=viewport.Y+i*LineHeight-scrollY;g.DrawString(line.text,font,shadow,new PointF(x+halo,y+halo),format);g.DrawString(line.text,font,brush,new PointF(x,y),format);}
            g.Restore(clip);
            if(!Locked){
              Shadowed(g,Words.Get(previewUnlocked?"hintPreview":(standaloneControl?(hoverUnlocked?"hintUnlockedStandalone":"hintAdjustStandalone"):(hoverUnlocked?"hintUnlocked":"hintAdjust"))),footerFont,muted,shadow,new RectangleF(Px(12),Height-Px(22),Math.Max(10,Width-Px(24)),Px(20)),format,halo);
            } else if(pauseHoverFraction>0&&CanLockedPause){
              var hintRect=new RectangleF(Px(8),Height-Px(24),Math.Max(20,Width-Px(16)),Px(20));
              using(var hPath=Frame.Rounded(hintRect,Px(5)))using(var hBg=new SolidBrush(Color.FromArgb(228,22,26,36)))using(var hBorder=new Pen(standaloneControl?Color.FromArgb(190,244,122,122):Color.FromArgb(180,248,184,72),1))using(var hInk=new SolidBrush(standaloneControl?Color.FromArgb(255,255,222,222):Color.FromArgb(255,255,232,176)))using(var hFmt=(StringFormat)format.Clone()){
                hFmt.LineAlignment=StringAlignment.Center;
                g.FillPath(hBg,hPath);
                g.DrawPath(hBorder,hPath);
                g.DrawString(standaloneControl?Words.Get("hintLockedStopStandalone","Click to stop this instance (or press Pause)"):Words.Get("hintLockedPause","Hold or click to pause (or press Pause)"),footerFont,hInk,new RectangleF(hintRect.X+Px(6),hintRect.Y,Math.Max(10,hintRect.Width-Px(12)),hintRect.Height),hFmt);
              }
            }
          }
          // The translucent scrollbar appears only when there is more to read.
          if(MaxScroll>0){
            using(var shape=Frame.Rounded(track,Math.Max(1,Px(3))))using(var brush=new SolidBrush(Color.FromArgb(32,220,229,242)))g.FillPath(brush,shape);
            using(var shape=Frame.Rounded(thumb,Math.Max(1,Px(3))))using(var brush=new SolidBrush(Color.FromArgb(112,220,229,242)))g.FillPath(brush,shape);
          }
        }
        return image;
      } catch {
        image.Dispose();
        throw;
      }
    }
    void Present(){
      if(presenting||!IsHandleCreated||IsDisposed||Width<1||Height<1)return;
      presenting=true;
      IntPtr dc=IntPtr.Zero,bitmap=IntPtr.Zero,previous=IntPtr.Zero;
      try{
        using(var image=DrawSurface()){
          dc=Native.CreateCompatibleDC(IntPtr.Zero);
          if(dc==IntPtr.Zero)return;
          bitmap=image.GetHbitmap(Color.FromArgb(0));
          if(bitmap==IntPtr.Zero)return;
          previous=Native.SelectObject(dc,bitmap);
          var dest=new Native.Point(Left,Top);
          var origin=new Native.Point(0,0);
          var size=new Native.Size(Width,Height);
          var blend=new Native.Blend{op=0,flags=0,alpha=255,format=1};
          if(Native.UpdateLayeredWindow(Handle,IntPtr.Zero,ref dest,ref size,dc,ref origin,0,ref blend,2)){
            paints++;
          }
        }
      } catch (System.ComponentModel.Win32Exception) {
      } catch (ExternalException) {
      } catch (ArgumentException) {
      } finally {
        if(dc!=IntPtr.Zero&&previous!=IntPtr.Zero)Native.SelectObject(dc,previous);
        if(bitmap!=IntPtr.Zero)Native.DeleteObject(bitmap);
        if(dc!=IntPtr.Zero)Native.DeleteDC(dc);
        presenting=false;
      }
    }
    protected override void OnPaint(PaintEventArgs e){Present();}
    internal object ReadingStatus(){return new {scrollbar=true,position=scrollY,maximum=Math.Max(0,TotalHeight-1),page=viewport.Height,atBottom=scrollY>=MaxScroll-2,following=followOutput,text=bodyText,lineHeight=LineHeight,emPixels=bodyFont.Size,viewport=new{x=viewport.X,y=viewport.Y,width=viewport.Width,height=viewport.Height},minimumSize=new{width=MinimumSize.Width,height=MinimumSize.Height},resizeRedraw=GetStyle(ControlStyles.ResizeRedraw),paints=paints,dpiScale=scale,textAlpha=255,backgroundAlpha=(int)Math.Round(BackgroundOpacity*255),scrollbarTrackAlpha=MaxScroll>0?32:0,scrollbarThumbAlpha=MaxScroll>0?112:0,thumb=new{x=thumb.X,y=thumb.Y,width=thumb.Width,height=thumb.Height},wrappedLines=lines.Count};}
    internal void ScrollLines(int count){ScrollTo(scrollY+count*LineHeight);}
    internal void ScrollWheel(int delta){wheelRemainder+=delta;int notches=wheelRemainder/120;wheelRemainder%=120;if(notches!=0){int n=SystemInformation.MouseWheelScrollLines;ScrollTo(scrollY-notches*(n<0?viewport.Height:Math.Max(1,n)*LineHeight));}}
    internal int TestHitAt(int x,int y){return Native.SendMessage(Handle,0x0084,IntPtr.Zero,new IntPtr(((Top+y)&0xffff)<<16|((Left+x)&0xffff))).ToInt32();}
    internal void TestCloseClick(){Native.SendMessage(Handle,0x0201,new IntPtr(1),new IntPtr((Px(18)<<16)|(Width-Px(46))));}
    internal void TestLockClick(){Native.SendMessage(Handle,0x0201,new IntPtr(1),new IntPtr((Px(18)<<16)|(Width-Px(18))));}
    internal object TestPauseClick(){
      var zone=PauseZone;
      int x=zone.X+zone.Width/2,y=zone.Y+zone.Height/2;
      lastSoftPauseInboxPath="";
      bool wasActionable=CanPauseOrStop;
      int hit=TestHitAt(x,y);
      int ma=Native.SendMessage(Handle,0x0021,IntPtr.Zero,new IntPtr((0x0201<<16)|(hit&0xffff))).ToInt32();
      IntPtr lParam=new IntPtr(((y&0xffff)<<16)|(x&0xffff));
      Native.SendMessage(Handle,0x0201,new IntPtr(1),lParam);
      Native.SendMessage(Handle,0x0202,IntPtr.Zero,lParam);
      return new {x=x,y=y,hit=hit,mouseActivate=ma,op=standaloneControl?"stop_local":"pause",source="native_overlay",label=standaloneControl?Words.Get("progressStopLocalBtn","Stop this instance"):Words.Get("progressPauseBtn","||"),standaloneControl=standaloneControl,actionable=wasActionable,actionableAfter=CanPauseOrStop,noActivate=NoActivate,inboxPath=lastSoftPauseInboxPath};
    }
    internal void TestResizeRedraw(bool enabled){SetStyle(ControlStyles.ResizeRedraw,enabled);}
    internal void TestDpi(float next){testScale=next;RefreshDpi();Present();}
    internal void TestWmDpiChanged(int dpi,Rectangle? suggested,bool whileSizing=false){
      testScale=ClampLayoutScale(dpi/96f);
      IntPtr wParam=new IntPtr(((dpi&0xffff)<<16)|(dpi&0xffff));
      bool prevSizing=sizing;
      if(whileSizing)sizing=true;
      try{
        if(suggested.HasValue){
          var r=new Native.Rect{left=suggested.Value.Left,top=suggested.Value.Top,right=suggested.Value.Right,bottom=suggested.Value.Bottom};
          IntPtr lParam=Marshal.AllocHGlobal(Marshal.SizeOf(typeof(Native.Rect)));
          try{Marshal.StructureToPtr(r,lParam,false);Native.SendMessage(Handle,0x02e0,wParam,lParam);}
          finally{Marshal.FreeHGlobal(lParam);}
        } else {
          Native.SendMessage(Handle,0x02e0,wParam,IntPtr.Zero);
        }
      } finally {
        sizing=prevSizing;
      }
    }
    internal void TestScrollbar(int x,int y,int endY){OnMouseDown(new MouseEventArgs(MouseButtons.Left,1,x,y,0));OnMouseMove(new MouseEventArgs(MouseButtons.Left,0,x,endY,0));OnMouseUp(new MouseEventArgs(MouseButtons.Left,1,x,endY,0));}
    sealed class TestBackdrop : Form {protected override bool ShowWithoutActivation {get{return true;}}}
    internal void ShowTestBackdrop(){if(testBackdrop==null){testBackdrop=new TestBackdrop{FormBorderStyle=FormBorderStyle.None,ShowInTaskbar=false,TopMost=true,BackColor=Color.FromArgb(40,40,40),StartPosition=FormStartPosition.Manual,Bounds=new Rectangle(Left-4,Top-4,1000,900)};testBackdrop.Show();Native.KeepOnTop(Handle);}}
    internal object CaptureProgress(string path,bool screen){
      if(screen&&testBackdrop==null)throw new InvalidOperationException("Screen capture requires a synthetic backdrop");
      using(var bitmap=DrawSurface()){if(screen)using(var g=Graphics.FromImage(bitmap)){g.CompositingMode=CompositingMode.SourceCopy;g.CopyFromScreen(Left,Top,0,0,new Size(Width,Height));}int stray=0;for(int y=Px(8);y<Math.Min(Px(34),Height);y++)for(int x=Px(12);x<Width-Px(55);x++){Color c=bitmap.GetPixel(x,y);if(c.B-c.R>65&&c.B-c.G>20)stray++;}bitmap.Save(path,ImageFormat.Png);return new {strayHeaderPixels=stray,width=Width,height=Height};}
    }
    protected override void Dispose(bool disposing){if(disposing){if(testBackdrop!=null)testBackdrop.Dispose();if(bodyFont!=null){bodyFont.Dispose();headingFont.Dispose();titleFont.Dispose();footerFont.Dispose();badgeFont.Dispose();}}base.Dispose(disposing);}
  }


  // DSH's own pointer: a soft dark triangle with a white edge in a blue glow,
  // drawn where DSH last pointed (the backend reports each move and click).
  // DSH's pointer: the glow (and, unless the Windows pointer wears DSH's
  // shape, the triangle) drawn in a click-through window.
  internal sealed class PointerFrame : Form {
    IntPtr dc, bitmap, previous;
    bool remoteVisible;
    // Geometry in 96-DPI units: the canvas holds the glow, with the tip (the
    // point DSH works on) at Hot.
    internal const float Canvas = 96f, HotX = 46f, HotY = 44f;
    internal PointerFrame(bool visible) {
      remoteVisible=visible;
      AutoScaleMode = AutoScaleMode.None; FormBorderStyle = FormBorderStyle.None;
      ShowInTaskbar = false; TopMost = true; StartPosition = FormStartPosition.Manual;
      Bounds = new Rectangle(0,0,1,1);
      dc = Native.CreateCompatibleDC(IntPtr.Zero);
    }
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams {
      get { var value=base.CreateParams; value.ExStyle|=0x80000|0x20|0x80|0x08000000; return value; }
    }
    protected override void OnHandleCreated(EventArgs e) { base.OnHandleCreated(e); SetRemoteVisible(remoteVisible); }
    internal void SetRemoteVisible(bool visible) {remoteVisible=visible;Native.ApplyDisplayAffinity(this,visible);}
    internal void HideWindow() {
      if (IsDisposed) return;
      try {
        if (IsHandleCreated) Native.ShowWindow(Handle, 0);
        if (Visible) Hide();
      } catch (System.ComponentModel.Win32Exception) {
      } catch (ExternalException) { }
    }
    internal void ShowWindowNoActivate() {
      if (IsDisposed) return;
      try {
        if (!Visible) Show();
        if (IsHandleCreated) Native.ShowWindow(Handle, 4);
      } catch (System.ComponentModel.Win32Exception) {
      } catch (ExternalException) { }
    }
    internal bool ClickThrough { get { return (Native.GetWindowLong(Handle,-20)&0x08080020)==0x08080020; } }
    internal bool CaptureExcluded { get { uint affinity; return Native.GetWindowDisplayAffinity(Handle,out affinity)&&affinity==0x11; } }
    internal static Rectangle LayoutForPoint(Native.Point point, Rectangle screen, float zoom) {
      int size=(int)Math.Ceiling(Canvas*zoom);
      return new Rectangle(point.x-(int)Math.Round(HotX*zoom),point.y-(int)Math.Round(HotY*zoom),size,size);
    }
    static float Zoom(Native.Point point) {
      uint dpiX=96,dpiY=96; try { if(Native.GetDpiForMonitor(Native.MonitorFromPoint(point,2),0,out dpiX,out dpiY)!=0)dpiX=96; } catch(EntryPointNotFoundException) { }
      return Math.Max(1f,Math.Min(3f,dpiX/96f));
    }
    // ripple: 0..1 while a click ring spreads, otherwise negative. breathe:
    // 0..1, the glow's slow pulse.
    // The picture is drawn again only when it changes; a move alone reuses it.
    string drawn=""; Native.Point placed; byte placedAlpha;
    internal bool Update(Native.Point point, byte alpha, float ripple, float breathe, bool arrow) {
      if (IsDisposed || dc == IntPtr.Zero) return false;
      float zoom=Zoom(point);
      string key=zoom+"|"+(ripple<0?-1:(int)(ripple*40))+"|"+(int)(breathe*24)+"|"+arrow;
      if(key==drawn&&bitmap!=IntPtr.Zero&&point.x==placed.x&&point.y==placed.y&&alpha==placedAlpha)return true;
      try {
        if(key!=drawn||bitmap==IntPtr.Zero)using(var image=Draw(zoom,ripple,breathe,arrow)) {
          IntPtr next=image.GetHbitmap(Color.FromArgb(0));
          if (next == IntPtr.Zero) return false;
          IntPtr selected=Native.SelectObject(dc,next);
          if (selected == IntPtr.Zero) { Native.DeleteObject(next); return false; }
          if(bitmap==IntPtr.Zero)previous=selected; else Native.DeleteObject(bitmap);
          bitmap=next;drawn=key;
        }
        var bounds=LayoutForPoint(point,Rectangle.Empty,zoom);
        var destination=new Native.Point(bounds.X,bounds.Y);var origin=new Native.Point(0,0);var size=new Native.Size(bounds.Width,bounds.Height);
        var blend=new Native.Blend { op=0,flags=0,alpha=alpha,format=1 };
        if(!Native.UpdateLayeredWindow(Handle,IntPtr.Zero,ref destination,ref size,dc,ref origin,0,ref blend,2)) return false;
        placed=point;placedAlpha=alpha;
        return true;
      } catch (System.ComponentModel.Win32Exception) {
        return false;
      } catch (ExternalException) {
        return false;
      }
    }
    // The triangle in 96-DPI units from the tip: the left edge straight down
    // and the head leaning right like the Windows arrow, with a notched back.
    static readonly PointF[] Shape = { new PointF(1.2f,1.2f), new PointF(13.2f,11.6f), new PointF(5.7f,11.8f), new PointF(1.2f,17f) };
    internal static Bitmap Draw(float zoom, float ripple, float breathe, bool arrow = true) {
      int size=(int)Math.Ceiling(Canvas*zoom);
      var image=new Bitmap(size,size,PixelFormat.Format32bppPArgb);
      try {
        using(var g=Graphics.FromImage(image)) {
          g.Clear(Color.Transparent);g.SmoothingMode=SmoothingMode.AntiAlias;g.ScaleTransform(zoom,zoom);
          // The glow centres on the triangle's body, not its tip.
          float cx=HotX+6,cy=HotY+8,radius=26+2*breathe;
          using(var spot=new GraphicsPath()) {
            spot.AddEllipse(cx-radius,cy-radius,radius*2,radius*2);
            int core=(int)(88-14*breathe);
            using(var glow=new PathGradientBrush(spot)) {
              glow.InterpolationColors=new ColorBlend { Colors=new[] { Color.FromArgb(0,77,107,254), Color.FromArgb(core/2,77,107,254), Color.FromArgb(core,77,130,254) }, Positions=new[] { 0f, .5f, 1f } };
              g.FillPath(glow,spot);
            }
          }
          if(ripple>=0&&ripple<=1) {
            float r=5+20*ripple;
            using(var ring=new Pen(Color.FromArgb((int)(220*(1-ripple)),77,107,254),2f)) g.DrawEllipse(ring,HotX-r,HotY-r,r*2,r*2);
          }
          if(arrow)DrawTriangle(g,HotX,HotY);
        }
        return image;
      } catch {
        image.Dispose();
        throw;
      }
    }
    // The triangle with its tip at (x, y), in 96-DPI units.
    internal static void DrawTriangle(Graphics g, float x, float y) {
      var points=Array.ConvertAll(Shape,p=>new PointF(x+p.X,y+p.Y));
      using(var path=new GraphicsPath()) {
        path.AddPolygon(points);
        using(var edge=new Pen(Color.White,4.4f) { LineJoin=LineJoin.Round }) g.DrawPath(edge,path);
        using(var fill=new SolidBrush(Color.FromArgb(255,21,23,28))) g.FillPath(fill,path);
        using(var soft=new Pen(Color.FromArgb(255,21,23,28),2.2f) { LineJoin=LineJoin.Round }) g.DrawPath(soft,path);
      }
    }
    protected override void Dispose(bool disposing) {
      if (dc != IntPtr.Zero) {
        if (bitmap != IntPtr.Zero && previous != IntPtr.Zero) Native.SelectObject(dc, previous);
        if (bitmap != IntPtr.Zero) { Native.DeleteObject(bitmap); bitmap = IntPtr.Zero; }
        Native.DeleteDC(dc); dc = IntPtr.Zero;
      } else if (bitmap != IntPtr.Zero) {
        Native.DeleteObject(bitmap); bitmap = IntPtr.Zero;
      }
      base.Dispose(disposing);
    }
  }

  // Under Foreground the Windows pointer itself becomes DSH's triangle while
  // DSH works: every standard cursor takes that shape. SPI_SETCURSORS gives
  // the user's own scheme back. A marker file lets the next helper undo a
  // skin left by a process that was killed before it could.
  internal static class CursorSkin {
    static readonly uint[] Ids = { 32512, 32513, 32514, 32515, 32516, 32642, 32643, 32644, 32645, 32646, 32648, 32649, 32650, 32651 };
    internal static bool Simulated;
    internal static bool Applied { get; private set; }
    static string Marker { get { return System.IO.Path.Combine(System.IO.Path.GetTempPath(), "dsh-wcu-cursor-skin-" + Native.CurrentUserSid + ".flag"); } }
    internal const float Canvas = 32f, Tip = 2f;
    internal static Bitmap DrawArrow(float zoom) {
      int size = (int)Math.Ceiling(Canvas * zoom);
      var image = new Bitmap(size, size, PixelFormat.Format32bppArgb);
      try {
        using (var g = Graphics.FromImage(image)) { g.Clear(Color.Transparent); g.SmoothingMode = SmoothingMode.AntiAlias; g.ScaleTransform(zoom, zoom); PointerFrame.DrawTriangle(g, Tip, Tip); }
        return image;
      } catch {
        image.Dispose();
        throw;
      }
    }
    static IntPtr Create(float zoom) {
      using (var image = DrawArrow(zoom)) {
        IntPtr icon = IntPtr.Zero;
        Native.IconInfo info = default(Native.IconInfo);
        try {
          icon = image.GetHicon();
          if (icon == IntPtr.Zero) return IntPtr.Zero;
          bool read = Native.GetIconInfo(icon, out info);
          if (!read) return IntPtr.Zero;
          int hot = (int)Math.Round((Tip + 1.2f) * zoom);
          info.icon = false; info.hotX = hot; info.hotY = hot;
          return Native.CreateIconIndirect(ref info);
        } finally {
          if (icon != IntPtr.Zero) Native.DestroyIcon(icon);
          if (info.mask != IntPtr.Zero) Native.DeleteObject(info.mask);
          if (info.color != IntPtr.Zero) Native.DeleteObject(info.color);
        }
      }
    }
    internal static void Apply() {
      if (Applied) return;
      if (Simulated) { Applied = true; return; }
      float zoom = 1f; try { zoom = Math.Max(1f, Math.Min(3f, Native.GetDpiForSystem() / 96f)); } catch (EntryPointNotFoundException) { }
      IntPtr cursor = Create(zoom);
      if (cursor == IntPtr.Zero) return;
      try {
        try { System.IO.File.WriteAllText(Marker, System.Diagnostics.Process.GetCurrentProcess().Id.ToString()); } catch (Exception) { }
        Applied = true;
        foreach (var id in Ids) { IntPtr copy = Native.CopyIcon(cursor); if (copy != IntPtr.Zero && !Native.SetSystemCursor(copy, id)) Native.DestroyIcon(copy); }
      } finally {
        Native.DestroyIcon(cursor);
      }
    }
    internal static void Restore() {
      if (!Applied) return;
      Applied = false;
      if (!Simulated) Reset();
    }
    static void Reset() {
      Native.SystemParametersInfoPointer(0x0057, 0, IntPtr.Zero, 0);
      try { System.IO.File.Delete(Marker); } catch (Exception) { }
    }
    internal static void RecoverLeftover() { try { if (System.IO.File.Exists(Marker)) Reset(); } catch (Exception) { } }
  }

  // The backend's pointer reports: a message-only window named after this
  // process. The backend posts each move and click to it, with the point in
  // screen pixels; posting never waits on this process.
  internal sealed class PointerInbox : NativeWindow, IDisposable {
    internal const int Move = 0x8051, Click = 0x8052, Hide = 0x8053;
    readonly Action<int,int,bool> report;
    readonly Action hide;
    internal PointerInbox(Action<int,int,bool> report, Action hide = null) {
      this.report = report;
      this.hide = hide;
      CreateHandle(new CreateParams { Caption = "DSH-WCU-Pointer-" + System.Diagnostics.Process.GetCurrentProcess().Id, Parent = new IntPtr(-3) });
    }
    protected override void WndProc(ref Message message) {
      if (message.Msg == Move || message.Msg == Click) { report((int)message.WParam.ToInt64(), (int)message.LParam.ToInt64(), message.Msg == Click); return; }
      if (message.Msg == Hide) { if (hide != null) hide(); return; }
      base.WndProc(ref message);
    }
    public void Dispose() { if (Handle != IntPtr.Zero) DestroyHandle(); }
  }

  // DSH's own window while it controls the computer: smaller, in the top
  // right corner of its screen and on top of other windows, then back where
  // and how it was. It is never activated or hidden. When DSH must work on a
  // point the window covers, the backend sends it to the back for that
  // (Step-AsideHostWindow); it comes forward again once DSH works elsewhere.
  internal sealed class HostCompact {
    IntPtr window;
    Native.Placement saved;
    Rectangle original, from, to;
    bool maximized, returning, wasTopmost;
    // Z-order only, no activation, posted so a busy DSH never blocks this thread.
    const uint ZOnly = 0x0001 | 0x0002 | 0x0010 | 0x4000;
    static readonly IntPtr Topmost = new IntPtr(-1), NotTopmost = new IntPtr(-2);
    internal bool OnTop { get { return window != IntPtr.Zero && (Native.GetWindowLong(window, -20) & 0x8) != 0; } }
    // Windows may ignore the request while the user works in another program;
    // it is asked again a few times, not forever.
    int raiseTries;
    internal int Raises { get; private set; }
    void Raise() { Raises++; Native.SetWindowPos(window, Topmost, 0, 0, 0, 0, ZOnly); }
    // The last point DSH moved to or clicked. While it lies inside the window
    // the window stays back (the backend reports it before sending it back);
    // otherwise the window is kept on top, asked again if a request was lost.
    Native.Point? lastPoint; DateTime nextRaise;
    // Whether the window was on top when last looked at: a window that left
    // the top without this helper was sent back by the backend.
    bool seenOnTop;
    bool Covers(Native.Point point) { Native.Rect r; return Native.GetWindowRect(window, out r) && r.Bounds.Contains(point.x, point.y); }
    // more: further points are already waiting; the last one decides.
    internal bool Reach(int x, int y, bool more) {
      lastPoint = new Native.Point(x, y); nextRaise = DateTime.MinValue; raiseTries = 0;
      return Keep(more);
    }
    // True when it asked for the window to come on top. pending: a point the
    // backend reported has not been read yet.
    internal bool Keep(bool pending) {
      if (window == IntPtr.Zero || returning || held > 0) return false;
      if (OnTop) { seenOnTop = true; return false; }
      // The backend reports the point before it sends the window back, but
      // this thread may look before it reads that point: the window stays
      // back a moment, so it is never raised again over the point it left.
      if (seenOnTop) { seenOnTop = false; DateTime grace = DateTime.UtcNow.AddMilliseconds(300); if (grace > nextRaise) nextRaise = grace; return false; }
      if (pending || DateTime.UtcNow < nextRaise || raiseTries >= 8) return false;
      if (!Native.IsWindow(window) || (lastPoint.HasValue && Covers(lastPoint.Value))) return false;
      nextRaise = DateTime.UtcNow.AddMilliseconds(250); raiseTries++; Raise(); return true;
    }
    // While a screenshot is taken the window goes to the back, so the picture
    // shows what lies under it; afterwards it comes forward again as before.
    int held;
    bool IsAboveForeground() {
      IntPtr front = Native.GetForegroundWindow();
      if (front == IntPtr.Zero || front == window) return false;
      IntPtr cur = Native.GetWindow(front, 3);
      for (int hops = 0; cur != IntPtr.Zero && hops < 256; hops++) {
        if (cur == window) return true;
        cur = Native.GetWindow(cur, 3);
      }
      return false;
    }
    // The change is posted to DSH's own thread (a busy DSH never blocks this
    // one), so it waits a little for the window to leave the top, asking again
    // if the request was lost; the picture is taken only after that.
    internal bool Hold() {
      if (window == IntPtr.Zero || returning || !Native.IsWindow(window) || held++ > 0) return false;
      for (int i = 0; i < 30; i++) {
        if (i % 10 == 0) Native.SetWindowPos(window, new IntPtr(1), 0, 0, 0, 0, ZOnly);
        if (!OnTop && !IsAboveForeground()) break;
        Thread.Sleep(10);
      }
      seenOnTop = false; return true;
    }
    internal bool Release() {
      if (held == 0 || --held > 0) return false;
      nextRaise = DateTime.MinValue; raiseTries = 0; seenOnTop = false;
      return Keep(false);
    }
    internal bool Held { get { return held > 0; } }
    DateTime started;
    const double Ms = 240;
    internal bool Active { get { return window != IntPtr.Zero; } }
    internal bool Animating { get { return window != IntPtr.Zero && started != DateTime.MinValue; } }
    internal IntPtr Window { get { return window; } }
    internal Rectangle ReservedBounds { get { return window!=IntPtr.Zero&&!returning&&!Native.IsIconic(window)?to:Rectangle.Empty; } }
    // The largest visible, unowned, non-tool top-level window of the process,
    // when that process runs the expected program.
    internal static IntPtr Find(int pid, string image) {
      if (pid <= 0) return IntPtr.Zero;
      string actual = Native.ProcessImage((uint)pid);
      if (actual == null || (!String.IsNullOrEmpty(image) && !String.Equals(actual, image, StringComparison.OrdinalIgnoreCase))) return IntPtr.Zero;
      IntPtr best = IntPtr.Zero; long bestArea = 0;
      Native.EnumWindows(delegate(IntPtr candidate, IntPtr data) {
        uint owner; Native.GetWindowThreadProcessId(candidate, out owner);
        if (owner != (uint)pid || !Native.IsWindowVisible(candidate) || Native.GetWindow(candidate, 4) != IntPtr.Zero) return true;
        if ((Native.GetWindowLong(candidate, -20) & 0x80) != 0) return true;
        Native.Rect r; if (!Native.GetWindowRect(candidate, out r)) return true;
        long area = (long)(r.right - r.left) * (r.bottom - r.top);
        if (area > bestArea) { bestArea = area; best = candidate; }
        return true;
      }, IntPtr.Zero);
      return best;
    }
    internal static float ClampCompactScale(float dpiScale) {
      if (Single.IsNaN(dpiScale) || Single.IsInfinity(dpiScale) || dpiScale <= 0f) return 1f;
      return Math.Max(1f, Math.Min(3f, dpiScale));
    }
    // The window rectangle whose visible frame (without the invisible resize
    // border) fills target.
    static Rectangle Outer(IntPtr window, Rectangle target, float scale) {
      Native.Rect outer, frame;
      if (!Native.GetWindowRect(window, out outer) || Native.DwmGetWindowAttribute(window, 9, out frame, Marshal.SizeOf(typeof(Native.Rect))) != 0) return target;
      int left = frame.left - outer.left, top = frame.top - outer.top, right = outer.right - frame.right, bottom = outer.bottom - frame.bottom;
      int maxBorder = Math.Max(32, (int)Math.Round(32f * ClampCompactScale(scale)));
      if (left < 0 || top < 0 || right < 0 || bottom < 0 || left > maxBorder || right > maxBorder || bottom > maxBorder || top > maxBorder) return target;
      return Rectangle.FromLTRB(target.Left - left, target.Top - top, target.Right + right, target.Bottom + bottom);
    }
    internal static Rectangle CompactBounds(Rectangle work,Size visible,float scale) {
      float s=ClampCompactScale(scale);
      int margin=Math.Min((int)Math.Round(16f*s),Math.Min(work.Width,work.Height)/4);
      int availW=Math.Max(1,work.Width-2*margin);
      int availH=Math.Max(1,work.Height-2*margin);
      int capW=visible.Width>0?Math.Min(visible.Width,availW):availW;
      int capH=visible.Height>0?Math.Min(visible.Height,availH):availH;
      int minW=(int)Math.Round(380f*s),maxW=(int)Math.Round(560f*s);
      int minH=(int)Math.Round(480f*s),maxH=(int)Math.Round(760f*s);
      int width=Math.Min(capW,Math.Max(minW,Math.Min(maxW,(int)(work.Width*.3))));
      int height=Math.Min(capH,Math.Max(minH,Math.Min(maxH,(int)(work.Height*.66))));
      return new Rectangle(work.Right-width-margin,work.Top+margin,width,height);
    }
    internal void Start(int pid, string image) {
      if (window != IntPtr.Zero && !returning) return;
      if (window != IntPtr.Zero && returning) { returning = false; held = 0; Begin(Current(), to); Raise(); return; }
      IntPtr found = Find(pid, image);
      if (found == IntPtr.Zero || Native.IsIconic(found)) return;
      var placement = new Native.Placement { length = (uint)Marshal.SizeOf(typeof(Native.Placement)) };
      if (!Native.GetWindowPlacement(found, ref placement)) return;
      Rectangle work = Native.WorkArea(found);
      Native.Rect rect; if (work.IsEmpty || !Native.GetWindowRect(found, out rect)) return;
      window = found; saved = placement; maximized = Native.IsZoomed(found); wasTopmost = (Native.GetWindowLong(found, -20) & 0x8) != 0; lastPoint = null; raiseTries = 0; seenOnTop = false; held = 0;
      original = rect.Bounds;
      WriteMarker(pid);
      float scale = Native.ScaleForWindowMonitor(found, work);
      var corner = CompactBounds(work,(maximized?work:original).Size,scale);
      // A maximized window first returns to normal (without activation) and
      // shrinks from the full work area.
      if (maximized) { Native.ShowWindowAsync(found, 4); from = work; }
      else from = original;
      to = maximized ? corner : Outer(found, corner, scale);
      Begin(from, to); Raise();
    }
    Rectangle Current() { Native.Rect r; return Native.GetWindowRect(window, out r) ? r.Bounds : to; }
    void Begin(Rectangle start, Rectangle end) { from = start; to = end; started = DateTime.UtcNow; Step(); }
    internal static Rectangle ResolveRestoreBounds(Rectangle originalBounds, Rectangle[] workAreas) {
      if (workAreas == null || workAreas.Length == 0) return originalBounds;
      return Native.HasUsableWorkAreaIntersection(originalBounds, workAreas)
        ? originalBounds
        : Native.ClampRectToWorkArea(originalBounds, workAreas);
    }
    internal void Restore() {
      if (window == IntPtr.Zero || returning) return;
      if (!Native.IsWindow(window)) { window = IntPtr.Zero; DeleteMarker(); return; }
      returning = true; held = 0;
      Settle(window, wasTopmost);
      if (Native.IsIconic(window)) {
        // Minimized meanwhile: it stays minimized and opens where it was.
        var placement = saved; placement.showCmd = 7; if (maximized) placement.flags |= 2;
        Native.SetWindowPlacement(window, ref placement); window = IntPtr.Zero; started = DateTime.MinValue; DeleteMarker(); return;
      }
      Rectangle target;
      if (maximized) {
        target = Native.WorkArea(window);
        if (target.IsEmpty) target = Native.PrimaryWorkArea();
      } else {
        target = ResolveRestoreBounds(original, Native.ActiveWorkAreas());
      }
      Begin(Current(), target);
    }
    // On top only if it was before (DSH's own always-on-top). Otherwise it
    // leaves the top and goes just under the window in front, as it was
    // while DSH worked there, so a window the user works in stays above it.
    static void Settle(IntPtr window, bool topmost) {
      if (topmost) { Native.SetWindowPos(window, Topmost, 0, 0, 0, 0, ZOnly); return; }
      Native.SetWindowPos(window, NotTopmost, 0, 0, 0, 0, ZOnly);
      IntPtr front = Native.GetForegroundWindow();
      if (front != IntPtr.Zero && front != window && (Native.GetWindowLong(front, -20) & 0x8) == 0) Native.SetWindowPos(window, front, 0, 0, 0, 0, ZOnly);
    }
    // Maximized again with its own restore size kept. This does not take the
    // focus from a helper in the background, but it does bring the window
    // above the others, so it then goes back where Settle puts it.
    static void Maximize(IntPtr window, Native.Placement placement, bool topmost) {
      placement.showCmd = 3; Native.SetWindowPlacement(window, ref placement); Settle(window, topmost);
    }
    // How the window was, on disk while it is small: a helper that is killed
    // never restores it, so the next one does, before it takes anything for
    // the window's own state.
    internal static string MarkerPath;
    void WriteMarker(int pid) {
      if (String.IsNullOrEmpty(MarkerPath)) return;
      var p = saved; var values = new long[] { window.ToInt64(), pid, p.flags, p.showCmd, p.minPosition.x, p.minPosition.y, p.maxPosition.x, p.maxPosition.y, p.normal.left, p.normal.top, p.normal.right, p.normal.bottom, maximized ? 1 : 0, wasTopmost ? 1 : 0 };
      Native.WriteFileAtomicWithRetry(MarkerPath, String.Join(" ", Array.ConvertAll(values, v => v.ToString(System.Globalization.CultureInfo.InvariantCulture))));
    }
    static void DeleteMarker() { if (String.IsNullOrEmpty(MarkerPath)) return; try { System.IO.File.Delete(MarkerPath); } catch (Exception) { } }
    // True when it put a window back.
    internal static bool RecoverLeftover() {
      if (String.IsNullOrEmpty(MarkerPath)) return false;
      long[] v;
      try {
        if (!System.IO.File.Exists(MarkerPath)) return false;
        v = Array.ConvertAll(System.IO.File.ReadAllText(MarkerPath).Trim().Split(' '), part => Int64.Parse(part, System.Globalization.CultureInfo.InvariantCulture));
      } catch (Exception) { DeleteMarker(); return false; }
      DeleteMarker();
      if (v.Length != 14) return false;
      var window = new IntPtr(v[0]); uint owner;
      // The same window of the same process, not a new one with a reused handle.
      if (!Native.IsWindow(window) || Native.GetWindowThreadProcessId(window, out owner) == 0 || owner != (uint)v[1]) return false;
      var p = new Native.Placement { length = (uint)Marshal.SizeOf(typeof(Native.Placement)), flags = (uint)v[2], showCmd = (uint)v[3] };
      p.minPosition = new Native.Point((int)v[4], (int)v[5]); p.maxPosition = new Native.Point((int)v[6], (int)v[7]);
      p.normal = new Native.Rect { left = (int)v[8], top = (int)v[9], right = (int)v[10], bottom = (int)v[11] };
      bool maximized = v[12] != 0, topmost = v[13] != 0;
      if (!maximized) {
        // rcNormalPosition uses workspace coordinates offset from the primary monitor bounds.
        Rectangle primaryWork = Native.PrimaryWorkArea();
        Rectangle primaryBounds = Native.PrimaryMonitorBounds();
        int offX = !primaryWork.IsEmpty && !primaryBounds.IsEmpty ? primaryWork.Left - primaryBounds.Left : 0;
        int offY = !primaryWork.IsEmpty && !primaryBounds.IsEmpty ? primaryWork.Top - primaryBounds.Top : 0;
        Rectangle screenNormal = p.normal.Bounds;
        screenNormal.Offset(offX, offY);
        Rectangle restored = ResolveRestoreBounds(screenNormal, Native.ActiveWorkAreas());
        restored.Offset(-offX, -offY);
        p.normal = new Native.Rect { left = restored.Left, top = restored.Top, right = restored.Right, bottom = restored.Bottom };
      }
      if (Native.IsIconic(window)) { p.showCmd = 7; if (maximized) p.flags |= 2; Native.SetWindowPlacement(window, ref p); }
      else if (maximized) Maximize(window, p, topmost);
      else { p.showCmd = 4; Native.SetWindowPlacement(window, ref p); Settle(window, topmost); }
      return true;
    }
    // One frame of the move; true while it lasts.
    internal bool Step() {
      if (window == IntPtr.Zero || started == DateTime.MinValue) return false;
      if (!Native.IsWindow(window)) { window = IntPtr.Zero; started = DateTime.MinValue; DeleteMarker(); return false; }
      double t = Math.Min(1, (DateTime.UtcNow - started).TotalMilliseconds / Ms), e = 1 - Math.Pow(1 - t, 3);
      int x = (int)Math.Round(from.X + (to.X - from.X) * e), y = (int)Math.Round(from.Y + (to.Y - from.Y) * e);
      int w = (int)Math.Round(from.Width + (to.Width - from.Width) * e), h = (int)Math.Round(from.Height + (to.Height - from.Height) * e);
      // No z-order change, no activation, and posted so a busy DSH never blocks this thread.
      Native.SetWindowPos(window, IntPtr.Zero, x, y, w, h, 0x0004 | 0x0010 | 0x0200 | 0x4000);
      if (t < 1) return true;
      started = DateTime.MinValue;
      if (returning) {
        if (maximized) Maximize(window, saved, wasTopmost);
        window = IntPtr.Zero; returning = false; DeleteMarker();
      }
      return false;
    }
  }

  // A distinct hairline plus a short falloff keeps nearby content legible.
  internal sealed class Frame : Form {
    internal static readonly Color BrandBlue = Color.FromArgb(77, 107, 254);
    readonly Rectangle rectangle;
    bool remoteVisible;
    IntPtr dc, bitmap, previous;
    internal Frame(Rectangle bounds, bool visible, float dpiScale) {
      remoteVisible=visible;rectangle = bounds; AutoScaleMode=AutoScaleMode.None;FormBorderStyle = FormBorderStyle.None;
      ShowInTaskbar = false; TopMost = true; StartPosition = FormStartPosition.Manual;
      try {
        Bounds=bounds;
        dc = Native.CreateCompatibleDC(IntPtr.Zero);
        if (dc != IntPtr.Zero) {
          using (var image = DrawGlow(bounds.Width, bounds.Height, dpiScale)) bitmap = image.GetHbitmap(Color.FromArgb(0));
          if (bitmap != IntPtr.Zero) {
            previous = Native.SelectObject(dc, bitmap);
            if (previous == IntPtr.Zero) {
              Native.DeleteObject(bitmap);
              bitmap = IntPtr.Zero;
            }
          }
        }
      } catch {
        Dispose();
        throw;
      }
    }
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams {
      get { var value = base.CreateParams; value.ExStyle |= 0x80000 | 0x20 | 0x80 | 0x08000000; return value; }
    }
    protected override void OnHandleCreated(EventArgs e) { base.OnHandleCreated(e); SetRemoteVisible(remoteVisible); }
    internal void SetRemoteVisible(bool visible) {remoteVisible=visible;Native.ApplyDisplayAffinity(this,visible);}
    internal Rectangle DisplayBounds {get{return rectangle;}}
    internal bool CaptureExcluded { get { uint affinity;return Native.GetWindowDisplayAffinity(Handle,out affinity)&&affinity==0x11; } }
    internal bool ClickThrough {get{return (Native.GetWindowLong(Handle,-20)&0x08080020)==0x08080020;}}
    internal bool Present(byte alpha) {
      if (IsDisposed || !IsHandleCreated || dc == IntPtr.Zero || bitmap == IntPtr.Zero) return false;
      try {
        var destination = new Native.Point(rectangle.X, rectangle.Y); var origin = new Native.Point(0,0);
        var size = new Native.Size(rectangle.Width,rectangle.Height);
        var blend = new Native.Blend { op=0, flags=0, alpha=alpha, format=1 };
        if (!Native.UpdateLayeredWindow(Handle, IntPtr.Zero, ref destination, ref size, dc, ref origin, 0, ref blend, 2)) return false;
        shown = alpha;
        return true;
      } catch (System.ComponentModel.Win32Exception) {
        return false;
      } catch (ExternalException) {
        return false;
      }
    }
    // Breathing changes the opacity only; the full-screen picture stays.
    byte shown = 255;
    internal void Fade(byte alpha) {
      if (IsDisposed || !IsHandleCreated || alpha == shown) return;
      try {
        var blend = new Native.Blend { op=0, flags=0, alpha=alpha, format=1 };
        if (Native.UpdateLayeredOpacity(Handle, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, 0, ref blend, 2)) {
          shown = alpha;
        } else {
          Present(alpha);
        }
      } catch (System.ComponentModel.Win32Exception) {
      } catch (ExternalException) { }
    }
    // The standard normal distribution function (Abramowitz and Stegun 7.1.26).
    static double Normal(double x) {
      double z = Math.Abs(x) / Math.Sqrt(2), t = 1 / (1 + .3275911 * z);
      double erf = 1 - t * (.254829592 + t * (-.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))) * Math.Exp(-z * z);
      return x >= 0 ? .5 * (1 + erf) : .5 * (1 - erf);
    }
    static float Scale(int width, float dpiScale) { return dpiScale > 0f ? dpiScale : Math.Max(1f, Math.Min(2f, width/1920f)); }
    internal static Bitmap DrawGlow(int width, int height, float dpiScale) {
      var image = new Bitmap(width,height,PixelFormat.Format32bppPArgb);
      try {
        using (var g = Graphics.FromImage(image)) { g.Clear(Color.Transparent); DrawGlow(g, width, height, Scale(width, dpiScale)); }
        return image;
      } catch {
        image.Dispose();
        throw;
      }
    }
    static void DrawGlow(Graphics g, int width, int height, float scale) {
      g.CompositingMode = CompositingMode.SourceCopy;
      int limit = Math.Min(width, height) / 2;
      for (int i = 0; i < limit; i++) {
        double d = (i + .5) / scale;
        double soft = .10 * Normal((5 - d) / 22), sharp = .30 * Normal((3 - d) / 9);
        double blue = sharp + soft * (1 - sharp), line = d < 1.2 ? .65 : 0;
        double alpha = line + blue * (1 - line);
        if (alpha * 255 < 1) break;
        double r = (120 * line + BrandBlue.R * blue * (1 - line)) / alpha, gr = (150 * line + BrandBlue.G * blue * (1 - line)) / alpha, b = (255 * line + BrandBlue.B * blue * (1 - line)) / alpha;
        var color = Color.FromArgb((int)Math.Round(alpha * 255), (int)Math.Round(r), (int)Math.Round(gr), (int)Math.Round(b));
        using (var pen = new Pen(color,1)) g.DrawRectangle(pen,i,i,width-2*i-1,height-2*i-1);
      }
      g.CompositingMode = CompositingMode.SourceOver;
    }
    // Glow and banner together, as a still picture for tests and checks.
    internal static Bitmap Draw(int width, int height, string text, string position, float dpiScale = 0f, StopLabel hint = default(StopLabel), bool dark = false) {
      var image = new Bitmap(width,height,PixelFormat.Format32bppPArgb);
      try {
        float scale = Scale(width, dpiScale);
        using (var g = Graphics.FromImage(image))
        using (var font = Pill.NewFont(scale))
        using (var hintFont = Pill.NewHintFont(scale)) {
          g.Clear(Color.Transparent); DrawGlow(g, width, height, scale);
          g.SmoothingMode = SmoothingMode.AntiAlias; g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
          float pillWidth = Pill.Width(g, text, hint, font, hintFont, scale, width - 48 * scale), pillHeight = Pill.Height(font, scale);
          float x = (float)Math.Round((width - pillWidth) / 2), y = position == "bottom" ? height - pillHeight - Pill.Top * scale : Pill.Top * scale;
          Pill.Draw(g, text, hint, font, hintFont, x, y, pillWidth, scale, 1f, dark);
        }
        return image;
      } catch {
        image.Dispose();
        throw;
      }
    }
    internal static GraphicsPath Rounded(RectangleF r,float radius) {
      var p=new GraphicsPath();
      try {
        float maxRadius = Math.Min(r.Width, r.Height) / 2f;
        float clamped = Math.Min(radius, maxRadius);
        if (clamped <= 0f) { p.AddRectangle(r); return p; }
        float d=clamped*2;
        p.AddArc(r.X,r.Y,d,d,180,90);p.AddArc(r.Right-d,r.Y,d,d,270,90);p.AddArc(r.Right-d,r.Bottom-d,d,d,0,90);p.AddArc(r.X,r.Bottom-d,d,d,90,90);p.CloseFigure();return p;
      } catch {
        p.Dispose();
        throw;
      }
    }
    protected override void Dispose(bool disposing) {
      if (dc != IntPtr.Zero) {
        if (bitmap != IntPtr.Zero && previous != IntPtr.Zero) Native.SelectObject(dc, previous);
        if (bitmap != IntPtr.Zero) { Native.DeleteObject(bitmap); bitmap = IntPtr.Zero; }
        Native.DeleteDC(dc); dc = IntPtr.Zero;
      } else if (bitmap != IntPtr.Zero) {
        Native.DeleteObject(bitmap); bitmap = IntPtr.Zero;
      }
      base.Dispose(disposing);
    }
  }

  internal struct StopLabel {
    internal readonly string Keys, Text;
    internal StopLabel(string keys, string text) { Keys = keys; Text = text; }
  }

  // Both palettes use DeepSeek blues and share the same banner geometry.
  internal static class Pill {
    internal static bool WindowsAppUsesDarkTheme() {
      const string personalize = @"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize";
      try {
        object value = Microsoft.Win32.Registry.GetValue(personalize, "AppsUseLightTheme", 1);
        return value is int && (int)value == 0;
      } catch (UnauthorizedAccessException) { return false; }
      catch (System.Security.SecurityException) { return false; }
      catch (System.IO.IOException) { return false; }
    }
    // Compact logical pixels shared by every host. Reserve the stop key before trimming the title.
    internal const float Top = 9f, PadY = 5f, PadLeft = 12f, PadRight = 14f, Dot = 6f, Gap = 7f, FontPx = 14f, Spacing = .1f;
    // In pixels: a bitmap made in this DPI-aware process takes the screen's
    // DPI, so a size in points would be scaled for DPI twice.
    // Follow Windows text sizing once, independent of the monitor's width.
    internal static float ScreenScale(int screenWidth, float dpiScale) {
      return dpiScale > 0f ? dpiScale : 1f;
    }
    // Letters are drawn one at a time (for letter spacing). Grid fitting
    // moves each run up or down by what it holds: a lone "k" in Microsoft
    // YaHei UI Bold lands two pixels above the "e" beside it. Plain
    // anti-aliasing keeps every letter on one baseline, as a browser does.
    internal const TextRenderingHint Hinting = TextRenderingHint.AntiAlias;
    internal static Font NewFont(float scale) { return new Font("Microsoft YaHei UI", FontPx * scale, FontStyle.Bold, GraphicsUnit.Pixel); }
    // The shortcut is drawn in a keycap, followed by the localized stop label.
    internal const float HintFontPx = 12.5f, SepHeight = 13f, SepWidth = 1f, SepMargin = 2f;
    const float KeyHeight = 19f, KeyPad = 5f, KeyGap = 5f, KeyRadius = 4f;
    internal static Font NewHintFont(float scale) { return new Font("Microsoft YaHei UI", HintFontPx * scale, FontStyle.Regular, GraphicsUnit.Pixel); }
    static float KeyWidth(Graphics g, string keys, Font font, float scale, StringFormat format) {
      return g.MeasureString(keys, font, PointF.Empty, format).Width + 2 * KeyPad * scale;
    }
    static float HintWidth(Graphics g, StopLabel hint, Font hintFont, float scale) {
      if (String.IsNullOrEmpty(hint.Keys)) return 0f;
      using (var format = Typographic())
        return (2 * Gap + 2 * SepMargin + SepWidth + KeyGap) * scale
          + KeyWidth(g, hint.Keys, hintFont, scale, format)
          + g.MeasureString(hint.Text, hintFont, PointF.Empty, format).Width;
    }
    // A 1px CSS border is one device pixel below 200% (as Chromium draws it).
    internal static float Border(float scale) { return Math.Max(1f, (float)Math.Floor(scale)); }
    // Chromium's "line-height: normal": the font's ascent and descent, each
    // rounded to device pixels, with the baseline one ascent below the top.
    static float Ascent(Font font) { return font.Size * font.FontFamily.GetCellAscent(font.Style) / font.FontFamily.GetEmHeight(font.Style); }
    static float LineBox(Font font) { return (float)(Math.Round(Ascent(font)) + Math.Round(font.Size * font.FontFamily.GetCellDescent(font.Style) / font.FontFamily.GetEmHeight(font.Style))); }
    internal static float Height(Font font, float scale) { return (float)Math.Round(2 * PadY * scale + LineBox(font) + 2 * Border(scale)); }
    internal static float Width(Graphics g, string text, StopLabel hint, Font font, Font hintFont, float scale, float limit) {
      g.TextRenderingHint = Hinting;
      float fixedWidth = (PadLeft + Dot + Gap + PadRight) * scale + 2 * Border(scale) + HintWidth(g, hint, hintFont, scale);
      return (float)Math.Ceiling(fixedWidth + Math.Min(TextWidth(g, text, font, scale), Math.Max(48 * scale, limit - fixedWidth)));
    }
    static StringFormat Typographic() {
      return new StringFormat(StringFormat.GenericTypographic) { FormatFlags = StringFormatFlags.NoWrap | StringFormatFlags.NoClip | StringFormatFlags.MeasureTrailingSpaces };
    }
    // Each character (text element) with its advance.
    static List<KeyValuePair<string, float>> Glyphs(Graphics g, string text, Font font, StringFormat format) {
      var glyphs = new List<KeyValuePair<string, float>>();
      var each = System.Globalization.StringInfo.GetTextElementEnumerator(text);
      while (each.MoveNext()) { string element = each.GetTextElement(); glyphs.Add(new KeyValuePair<string, float>(element, g.MeasureString(element, font, PointF.Empty, format).Width)); }
      return glyphs;
    }
    // Right-to-left and joined scripts (Hebrew, Arabic, Indic, Thai and the
    // like) need the whole run shaped at once: drawn one character at a time
    // they come out reversed or unjoined. Such text is drawn whole, without
    // letter spacing.
    internal static bool Shaped(string text) {
      foreach (char c in text)
        if ((c >= 0x0590 && c <= 0x08FF) || (c >= 0x0900 && c <= 0x0DFF) || (c >= 0x0E00 && c <= 0x0EFF) || (c >= 0x0F00 && c <= 0x109F) ||
            (c >= 0x1780 && c <= 0x18AF) || (c >= 0xFB1D && c <= 0xFDFF) || (c >= 0xFE70 && c <= 0xFEFF) || c == 0x200D || c == 0x200F) return true;
      return false;
    }
    // CSS letter spacing goes after every character, the last one too.
    static float TextWidth(Graphics g, string text, Font font, float scale) {
      float total = 0;
      using (var format = Typographic()) {
        if (Shaped(text)) return g.MeasureString(text, font, PointF.Empty, format).Width;
        foreach (var glyph in Glyphs(g, text, font, format)) total += glyph.Value + Spacing * scale;
      }
      return total;
    }
    // dot: the dot's opacity, 0..1.
    // The dot pulses independently of the banner artwork.
    internal static void DrawDot(Graphics g, Font font, float x, float y, float scale, float dot) {
      float border = Border(scale), middle = y + Height(font, scale) / 2, size = Dot * scale;
      int alpha = (int)Math.Round(255 * Math.Max(0f, Math.Min(1f, dot)));
      if (alpha == 0) return;
      using (var fill = new SolidBrush(Color.FromArgb(alpha, 143, 166, 255)))
        g.FillEllipse(fill, x + border + PadLeft * scale, middle - size / 2, size, size);
    }
    internal static void Draw(Graphics g, string text, StopLabel hint, Font font, Font hintFont, float x, float y, float width, float scale, float dot, bool dark) {
      g.TextRenderingHint = Hinting;
      float border = Border(scale), height = Height(font, scale), middle = y + height / 2;
      using (var shape = Frame.Rounded(new RectangleF(x + border / 2, y + border / 2, width - border, height - border), (height - border) / 2)) {
        using (var fill = new SolidBrush(dark ? Color.FromArgb(29, 36, 55) : Color.FromArgb(242, 245, 255))) g.FillPath(fill, shape);
        using (var outline = new Pen(dark ? Color.FromArgb(68, 89, 148) : Color.FromArgb(211, 221, 255), border)) g.DrawPath(outline, shape);
      }
      DrawDot(g, font, x, y, scale, dot);
      float left = x + border + PadLeft * scale + Dot * scale + Gap * scale;
      // GDI+ puts the baseline one (unrounded) ascent below the box's top.
      float baseline = y + border + PadY * scale + (float)Math.Round(Ascent(font)), right = x + width - border - PadRight * scale;
      float hintWidth = HintWidth(g, hint, hintFont, scale);
      if (hintWidth > 0) {
        float sepX = right - hintWidth + (Gap + SepMargin) * scale, sepH = SepHeight * scale;
        using (var line = new SolidBrush(dark ? Color.FromArgb(69, 87, 136) : Color.FromArgb(201, 212, 251))) g.FillRectangle(line, (float)Math.Round(sepX), (float)Math.Round(middle - sepH / 2), Math.Max(1f, (float)Math.Round(SepWidth * scale)), (float)Math.Round(sepH));
        float hintX = sepX + (SepWidth + SepMargin + Gap) * scale;
        using (var format = Typographic()) {
          format.LineAlignment = StringAlignment.Center;
          float keyWidth = KeyWidth(g, hint.Keys, hintFont, scale, format);
          float keyHeight = KeyHeight * scale;
          var key = new RectangleF(hintX, middle - keyHeight / 2, keyWidth, keyHeight);
          using (var keyShape = Frame.Rounded(key, KeyRadius * scale))
          using (var fill = new SolidBrush(dark ? Color.FromArgb(40, 52, 82) : Color.FromArgb(229, 235, 255)))
          using (var outline = new Pen(dark ? Color.FromArgb(84, 106, 169) : Color.FromArgb(190, 204, 249), border))
          using (var ink = new SolidBrush(dark ? Color.FromArgb(209, 220, 255) : Color.FromArgb(48, 69, 151))) {
            g.FillPath(fill, keyShape);
            g.DrawPath(outline, keyShape);
            g.DrawString(hint.Keys, hintFont, ink, new RectangleF(key.X + KeyPad * scale, key.Y, key.Width, key.Height), format);
          }
          float labelX = key.Right + KeyGap * scale;
          using (var brush = new SolidBrush(dark ? Color.FromArgb(196, 210, 250) : Color.FromArgb(69, 90, 159)))
            g.DrawString(hint.Text, hintFont, brush, new RectangleF(labelX, y, right - labelX + hintFont.Size, height), format);
        }
        right -= hintWidth;
      }
      var box = new RectangleF(left, baseline - Ascent(font), Math.Max(1f, right - left + 1), LineBox(font) + 2);
      using (var brush = new SolidBrush(dark ? Color.FromArgb(139, 177, 255) : Color.FromArgb(57, 84, 205)))
      using (var format = Typographic()) {
        bool shaped = Shaped(text);
        var glyphs = shaped ? null : Glyphs(g, text, font, format);
        float total = 0;
        if (shaped) total = g.MeasureString(text, font, PointF.Empty, format).Width;
        else foreach (var glyph in glyphs) total += glyph.Value + Spacing * scale;
        // Shape the whole run or trim long text with an ellipsis.
        if (shaped || total > box.Width + .5f) { format.Trimming = StringTrimming.EllipsisCharacter; format.FormatFlags &= ~StringFormatFlags.NoClip; g.DrawString(text, font, brush, box, format); return; }
        float at = left;
        foreach (var glyph in glyphs) { g.DrawString(glyph.Key, font, brush, new RectangleF(at, box.Y, glyph.Value + font.Size, box.Height), format); at += glyph.Value + Spacing * scale; }
      }
    }
  }

  // The pill in its own small window: it slides in from the screen edge and
  // fades in, then its dot pulses. Redrawing it never touches the glow.
  internal sealed class PillWindow : Form {
    internal const double SlideMs = 450, FadeMs = 350, PulseMs = 1800;
    readonly string text; readonly StopLabel hint;
    readonly bool bottom; readonly float scale;
    readonly int pillWidth, pillHeight;
    readonly Rectangle targetBounds;
    readonly DateTime shownAt = DateTime.UtcNow;
    readonly Font font, hintFont;
    bool remoteVisible, dark;
    IntPtr dc, bitmap, previous;
    internal PillWindow(Rectangle display, string text, StopLabel hint, string position, bool visible, float dpiScale, bool dark) {
      this.text = text; this.hint = hint; this.dark = dark; bottom = position == "bottom"; remoteVisible = visible;
      try {
        scale = Pill.ScreenScale(display.Width, dpiScale);
        font = Pill.NewFont(scale); hintFont = Pill.NewHintFont(scale);
        using (var probe = new Bitmap(1, 1)) using (var g = Graphics.FromImage(probe)) pillWidth = (int)Pill.Width(g, text, this.hint, font, hintFont, scale, display.Width - 48 * scale);
        pillHeight = (int)Pill.Height(font, scale);
        // From the screen edge to the pill's far side, so the slide never
        // reaches past this screen.
        int reach = (int)Math.Ceiling(Pill.Top * scale) + pillHeight + 2;
        AutoScaleMode = AutoScaleMode.None; FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false; TopMost = true; StartPosition = FormStartPosition.Manual;
        targetBounds = new Rectangle(display.X + (display.Width - pillWidth) / 2 - 2, bottom ? display.Bottom - reach : display.Y, pillWidth + 4, reach);
        Bounds = targetBounds;
        dc = Native.CreateCompatibleDC(IntPtr.Zero);
      } catch {
        Dispose();
        throw;
      }
    }
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams {
      get { var value = base.CreateParams; value.ExStyle |= 0x80000 | 0x20 | 0x80 | 0x08000000; return value; }
    }
    protected override void WndProc(ref Message m) {
      // Suppress WinForms implicit scaling on WM_DPICHANGED; RefreshDisplays rebuilds per-monitor pills.
      if (m.Msg == 0x02e0) { m.Result = IntPtr.Zero; return; }
      base.WndProc(ref m);
    }
    protected override void OnHandleCreated(EventArgs e) { base.OnHandleCreated(e); SetRemoteVisible(remoteVisible); }
    internal void SetRemoteVisible(bool visible) { remoteVisible = visible; Native.ApplyDisplayAffinity(this, visible); }
    internal bool CaptureExcluded { get { uint affinity; return Native.GetWindowDisplayAffinity(Handle, out affinity) && affinity == 0x11; } }
    internal bool ClickThrough { get { return (Native.GetWindowLong(Handle, -20) & 0x08080020) == 0x08080020; } }
    internal bool Sliding { get { return (DateTime.UtcNow - shownAt).TotalMilliseconds < SlideMs; } }
    // Frames come as often as the screen shows them, so nothing is drawn
    // again that would look the same: the dot's shade moves in 32 steps, and
    // once the pill rests its text is drawn once and only the dot after.
    const int DotSteps = 32;
    Bitmap still; string drawn = ""; byte presented;
    internal void SetDarkTheme(bool next) {
      if (dark == next) return;
      dark = next;
      if (still != null) { still.Dispose(); still = null; }
      drawn = ""; // The next frame uses the new palette, with no new slide-in.
    }
    internal bool Present(byte alpha, long clockMs) {
      if (IsDisposed || !IsHandleCreated || dc == IntPtr.Zero || targetBounds.Width < 1 || targetBounds.Height < 1) return false;
      double age = (DateTime.UtcNow - shownAt).TotalMilliseconds;
      double slide = Math.Min(1, age / SlideMs), eased = 1 - Math.Pow(1 - slide, 4), fade = Math.Min(1, age / FadeMs);
      int dot = (int)Math.Round(DotSteps * (1 - .65 * (.5 - .5 * Math.Cos(2 * Math.PI * (clockMs % (long)PulseMs) / PulseMs))));
      byte shown = (byte)Math.Round(alpha * fade);
      string key = (slide >= 1 ? "rest" : eased.ToString("R")) + "|" + dot;
      if (key == drawn && shown == presented && bitmap != IntPtr.Zero) return true;
      try {
        if (key != drawn || bitmap == IntPtr.Zero) using (var image = Draw(eased, dot / (float)DotSteps, slide >= 1)) {
          IntPtr next = image.GetHbitmap(Color.FromArgb(0));
          if (next == IntPtr.Zero) return false;
          IntPtr selected = Native.SelectObject(dc, next);
          if (selected == IntPtr.Zero) { Native.DeleteObject(next); return false; }
          if (bitmap == IntPtr.Zero) previous = selected; else Native.DeleteObject(bitmap);
          bitmap = next; drawn = key;
        }
        var destination = new Native.Point(targetBounds.X, targetBounds.Y); var origin = new Native.Point(0, 0); var size = new Native.Size(targetBounds.Width, targetBounds.Height);
        var blend = new Native.Blend { op = 0, flags = 0, alpha = shown, format = 1 };
        if (!Native.UpdateLayeredWindow(Handle, IntPtr.Zero, ref destination, ref size, dc, ref origin, 0, ref blend, 2)) return false;
        presented = shown;
        return true;
      } catch (System.ComponentModel.Win32Exception) {
        return false;
      } catch (ExternalException) {
        return false;
      }
    }
    Bitmap Draw(double eased, float dot, bool resting) {
      int w = targetBounds.Width, h = targetBounds.Height;
      float rest = bottom ? h - Pill.Top * scale - pillHeight : Pill.Top * scale;
      float hidden = bottom ? h + 2 : -pillHeight - 2, y = (float)(hidden + (rest - hidden) * eased);
      var image = new Bitmap(w, h, PixelFormat.Format32bppPArgb);
      try {
        using (var g = Graphics.FromImage(image)) {
          g.Clear(Color.Transparent); g.SmoothingMode = SmoothingMode.AntiAlias; g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
          if (!resting) { Pill.Draw(g, text, hint, font, hintFont, 2, y, pillWidth, scale, dot, dark); return image; }
          if (still == null) {
            var nextStill = new Bitmap(w, h, PixelFormat.Format32bppPArgb);
            try {
              using (var s = Graphics.FromImage(nextStill)) {
                s.Clear(Color.Transparent); s.SmoothingMode = SmoothingMode.AntiAlias; s.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                Pill.Draw(s, text, hint, font, hintFont, 2, rest, pillWidth, scale, 0f, dark);
              }
              still = nextStill;
            } catch {
              nextStill.Dispose();
              throw;
            }
          }
          g.CompositingMode = CompositingMode.SourceCopy; g.DrawImageUnscaled(still, 0, 0);
          g.CompositingMode = CompositingMode.SourceOver; Pill.DrawDot(g, font, 2, rest, scale, dot);
        }
        return image;
      } catch {
        image.Dispose();
        throw;
      }
    }
    protected override void Dispose(bool disposing) {
      if (dc != IntPtr.Zero) {
        if (bitmap != IntPtr.Zero && previous != IntPtr.Zero) Native.SelectObject(dc, previous);
        if (bitmap != IntPtr.Zero) { Native.DeleteObject(bitmap); bitmap = IntPtr.Zero; }
        Native.DeleteDC(dc); dc = IntPtr.Zero;
      } else if (bitmap != IntPtr.Zero) {
        Native.DeleteObject(bitmap); bitmap = IntPtr.Zero;
      }
      if (disposing) {
        if (font != null) font.Dispose();
        if (hintFont != null) hintFont.Dispose();
        if (still != null) { still.Dispose(); still = null; }
      }
      base.Dispose(disposing);
    }
  }
}
